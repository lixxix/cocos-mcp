'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { runOperation } = require('../dist/operations');

// Use the real scene readback method against a small in-memory node hierarchy.
function editorFixture(t, accept) {
    const component = { contentSize: { width: 120, height: 48 } };
    const node = { uuid: 'button', name: 'Button', components: [{}, component], children: [] };
    const reads = [];
    const writes = [];
    global.Editor = {
        App: { path: __dirname },
        Message: { request: async (_channel, method, payload) => {
            if (method === 'query-node-tree') return node;
            if (method === 'set-property') {
                writes.push(payload);
                return accept;
            }
            if (method === 'execute-scene-script') {
                reads.push(payload.args);
                return scene.methods[payload.method](...payload.args);
            }
            throw new Error('Unexpected message ' + method);
        } },
    };
    const scene = require('../dist/scene');
    const sceneModule = require.cache[require.resolve('../dist/scene')];
    const originalRequire = sceneModule.require;
    sceneModule.require = function(name) {
        if (name === 'cc') return { director: { getScene: () => node } };
        return originalRequire.call(this, name);
    };
    t.after(() => {
        scene.unload();
        sceneModule.require = originalRequire;
        delete global.Editor;
    });
    return { reads, writes };
}

test('an editor refusal stops the batch with the index of the rejected property', async (t) => {
    const { writes, reads } = editorFixture(t, false);
    const item = { op: 'node.setProperty', params: { uuid: 'button', path: 'name', value: 'New name' } };
    await assert.rejects(runOperation('batch.run', { items: [item, item] }), (error) => {
        assert.deepEqual(error.data.failedIndices, [0]);
        assert.match(error.data.results[0].error, /拒绝写入/);
        return true;
    });
    assert.equal(writes.length, 1);
    assert.equal(reads.length, 0);
});

test('contentSize is checked at its actual component index even after positive acknowledgement', async (t) => {
    const { reads } = editorFixture(t, true);
    const params = { uuid: 'button', path: 'components.1.contentSize', value: { width: 120, height: 48 } };
    const result = await runOperation('node.setProperty', params);
    assert.equal(result.verified, true);
    assert.deepEqual(reads[0], ['button', '1', 'contentSize', params.value]);
    await assert.rejects(runOperation('node.setProperty', { ...params, value: { width: 121, height: 48 } }), /实际值/);
    await runOperation('node.setProperty', { ...params, path: '__comps__.1.contentSize.width', value: 120 });
});

test('a missing node is rejected before set-property and missing acknowledgement requires readback', async (t) => {
    const { writes } = editorFixture(t, undefined);
    const params = { uuid: 'Canvas/Button', path: 'name', value: 'Button' };
    await assert.rejects(runOperation('node.setProperty', params), /找不到节点/);
    assert.equal(writes.length, 0);
    const result = await runOperation('node.setProperty', { ...params, uuid: 'button' });
    assert.equal(result.verified, true);
    await assert.rejects(runOperation('node.setProperty', { ...params, uuid: 'button', value: 'Changed' }), /实际值/);
});
