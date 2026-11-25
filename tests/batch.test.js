'use strict';

const assert = require('node:assert/strict');
const { afterEach, beforeEach, test } = require('node:test');
const { listOperations, runOperation } = require('../dist/operations');

const previousEditor = global.Editor;
let changes;
let selected;

beforeEach(() => {
    changes = [];
    selected = ['selected-a', 'selected-b'];
    global.Editor = {
        Selection: { getSelected: () => selected },
        Message: {
            async request(channel, method, payload) {
                switch (method) {
                    case 'query-node-tree':
                        return { uuid: 'given', children: [] };
                    case 'remove-node':
                    case 'set-property':
                        changes.push({ method, payload });
                        return true;
                    case 'query-assets':
                        return [{ uuid: 'asset-0', url: null }];
                    default:
                        throw new Error('测试未模拟 ' + channel + '/' + method);
                }
            },
        },
    };
});

afterEach(() => {
    if (previousEditor === undefined) delete global.Editor;
    else global.Editor = previousEditor;
});

test('node.delete requires a target and never implicitly uses current selection', async () => {
    const schema = listOperations().find((op) => op.name === 'node.delete').schema;
    assert.deepEqual(schema.required, ['uuid']);
    for (const params of [{}, { node: 'other' }, { uuid: null }, { uuid: ' ' }, { uuid: ',' }]) {
        await assert.rejects(runOperation('node.delete', params));
    }
    assert.deepEqual(changes, []);
    await runOperation('node.delete', { uuid: 'given-a,given-b' });
    await runOperation('node.delete', { uuid: '@selection' });
    assert.deepEqual(changes.map((entry) => entry.payload.uuid), [['given-a', 'given-b'], selected]);
    selected = [];
    await assert.rejects(runOperation('node.delete', { uuid: '@selection' }), /没有选中/);
    assert.equal(changes.length, 2);
});

test('a forward reference in step zero stops before contacting the editor', async () => {
    await assert.rejects(runOperation('batch.run', { items: [
        { op: 'node.setProperty', params: { uuid: 'given', path: 'position', value: { x: '$1.total' } } },
        { op: 'asset.list' },
    ] }), (error) => {
        assert.deepEqual(error.data.failedIndices, [0]);
        assert.equal(error.data.results.length, 1);
        assert.match(error.data.results[0].error, /\$1\.total/);
        return true;
    });
    assert.deepEqual(changes, []);
});

test('missing and out-of-bounds references prevent deletion and retain preceding results', async () => {
    for (const uuid of ['$0.assets[0].missing', '$0.data.assets[5].uuid', '$0.assets[0].file']) {
        await assert.rejects(runOperation('batch.run', { items: [
            { op: 'asset.list' },
            { op: 'node.delete', params: { uuid } },
            { op: 'node.delete', params: { uuid: 'later' } },
        ] }), (error) => {
            const summary = error.data;
            assert.deepEqual(summary.failedIndices, [1]);
            assert.equal(summary.aborted, true);
            assert.equal(summary.total, 3);
            assert.equal(summary.ok, 1);
            assert.equal(summary.failed, 1);
            assert.deepEqual(summary.results.map((r) => r.index), [0, 1]);
            assert.equal(summary.results[0].data.assets[0].uuid, 'asset-0');
            assert.ok(summary.results[1].error.includes(uuid));
            return true;
        });
    }
    assert.deepEqual(changes, []);
});

test('continue-on-error preserves all failed indices and executes independent later steps', async () => {
    await assert.rejects(runOperation('batch.run', { stopOnError: false, items: [
        { op: 'node.delete', params: { node: 'typo' } },
        { op: 'node.delete', params: { uuid: '$0.removed[0]' } },
        { op: 'node.delete', params: { uuid: 'explicit' } },
    ] }), (error) => {
        const summary = error.data;
        assert.deepEqual(summary.failedIndices, [0, 1]);
        assert.equal(summary.aborted, false);
        assert.equal(summary.failed, 2);
        assert.equal(summary.ok, 1);
        assert.deepEqual(summary.results.map((r) => r.ok), [false, false, true]);
        assert.deepEqual(summary.results[2].data.removed, ['explicit']);
        return true;
    });
    assert.deepEqual(changes.map((entry) => entry.payload.uuid), ['explicit']);
});

test('both documented path syntaxes work in nested values and preserve null', async () => {
    const summary = await runOperation('batch.run', { items: [
        { op: 'asset.list' },
        { op: 'node.setProperty', params: {
            uuid: 'given', path: 'test', value: ['$0.data.assets[0].uuid', { url: '$0.assets[0].url' }],
        } },
    ] });
    assert.deepEqual(summary.failedIndices, []);
    assert.equal(summary.ok, 2);
    assert.equal(changes[0].payload.dump.value[0], 'asset-0');
    assert.equal(changes[0].payload.dump.value[1].url, null);
});

test('a nullable result cannot become an implicit selection for a write', async () => {
    await assert.rejects(runOperation('batch.run', { items: [
        { op: 'asset.list' },
        { op: 'node.move', params: { uuid: '$0.assets[0].url', x: 1 } },
    ] }), error => {
        assert.deepEqual(error.data.failedIndices, [1]);
        assert.match(error.data.results[1].error, /uuid/);
        return true;
    });
    assert.deepEqual(changes, []);
});
