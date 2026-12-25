'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { listOperations } = require('../dist/operations');
const { PresetRuntime, builtinPresets } = require('../dist/preset-runtime');
const { buildTools, authorizeBatch } = require('../mcp-server/tool-catalog');
const { connect } = require('../scripts/lib/client');

function isolatedProject(t) {
    const parent = fs.realpathSync(os.tmpdir());
    const root = fs.mkdtempSync(path.join(parent, 'cocos-presets-'));
    t.after(() => {
        assert.equal(path.dirname(fs.realpathSync(root)), parent);
        fs.rmSync(root, { recursive: true, force: true });
    });
    return root;
}

test('all six presets have the same definitions and byte counts in the panel and MCP', t => {
    const root = isolatedProject(t);
    const rt = new PresetRuntime(root, listOperations(), root);
    const baseline = {
        all: [63, 61837], inspect: [12, 7760], '2d': [30, 32694],
        '3d': [36, 41264], debug: [15, 7935], build: [7, 4452],
    };
    const original = buildTools(listOperations());
    const state = rt.panel('state').state;
    assert.equal(state.presets.length, 6);
    assert.deepEqual(state.catalog.map(t => t.name).sort(), require('../mcp-server/tools.json').map(t => t.name).sort());
    for (const selected of state.presets) {
        const { active, catalog } = rt.panel('apply', selected).state;
        assert.equal(active.id, selected.id);
        const { ops, builtins } = rt.directory;
        const tools = buildTools(ops, builtins);
        assert.deepEqual(tools, original.filter(t => active.tools.includes(t.name)));
        const bytes = Buffer.byteLength(JSON.stringify(tools));
        assert.deepEqual([tools.length, bytes], baseline[active.id]);
        assert.equal(bytes, 2 + tools.length - 1 + catalog.reduce((sum, item) =>
            active.tools.includes(item.name) ? sum + item.bytes : sum, 0));
        assert.equal(rt.panel('state').state.version, rt.directory.version);
    }
    assert.throws(() => builtinPresets(['editor_info']), /未知/);
    assert.throws(() => buildTools([{ name: 'node.move' }, { name: 'nodeMove' }]), /重复/);
    for (const op of ['node_delete', 'batch.run', 'node.Delete', 'unknown', 'constructor']) {
        assert.throws(() => authorizeBatch([{ op }], listOperations()), e => e.data.code === 'TOOL_NOT_ENABLED');
    }
});

test('changes are project-specific, including built-ins, and only a definition change notifies', t => {
    const root = isolatedProject(t);
    const project = name => new PresetRuntime(path.join(root, name), listOperations(), root);
    const a = project('A');
    const b = project('B');
    let changed = 0;
    b.subscribe(() => changed++);
    const first = a.panel('save', { name: '同一个预设', tools: ['bridge_status', 'editor_info'] }).saved;
    assert.equal(b.panel('apply', first).ok, true);
    assert.deepEqual(b.directory.builtins, ['bridge_status']);
    assert.equal(changed, 1);
    const updated = a.panel('save', { ...first, tools: ['editor_info'] }).saved;
    a.panel('apply', updated);
    assert.match(b.panel('state').state.warning, /新版|更新/);
    assert.deepEqual(project('B').directory.builtins, ['bridge_status']);
    assert.equal(b.panel('apply', first).ok, false);
    assert.equal(changed, 1);
    b.panel('apply', updated);
    assert.equal(changed, 2);
    const renamed = b.panel('save', { ...updated, name: '已改名' }).saved;
    b.panel('apply', renamed);
    b.refresh(listOperations());
    assert.equal(changed, 2);
    const changedOps = listOperations().map(op => op.name === 'editor.info' ? { ...op, description: '变更' } : op);
    b.refresh(changedOps);
    assert.equal(changed, 3);
    b.panel('delete', renamed);
    assert.deepEqual(b.directory.ops.map(op => op.name), ['editor.info']);
    assert.equal(changed, 3);
});

test('real bridge, panel messages and stdio share one live policy, including batch preflight', { timeout: 18000 }, async t => {
    const root = isolatedProject(t);
    // PresetStore uses os.homedir() for the real library. Never touch a developer's settings.
    t.mock.method(os, 'homedir', () => root);
    const changes = [];
    let duringStep;
    const previous = global.Editor;
    global.Editor = {
        Project: { path: root }, App: { version: '3.8.8' },
        Message: { request: async (_, method, args) => {
            if (method === 'remove-node') {
                changes.push(args.uuid);
                duringStep?.();
                return true;
            }
            throw Error('unexpected editor call ' + method);
        } },
    };
    const bridge = require('../dist/bridge');
    const { methods } = require('../dist/main');
    let client;
    t.after(() => {
        client?.close();
        bridge.stopBridge();
        global.Editor = previous;
    });
    bridge.startBridge();
    while (!bridge.getBridge()) await new Promise(resolve => setTimeout(resolve, 5));
    const { port, token } = bridge.getBridge();
    const url = 'http://127.0.0.1:' + port;
    const rpc = async (op, params = {}) => (await fetch(url + '/op', {
        method: 'POST', headers: { Authorization: 'Bearer ' + token },
        body: JSON.stringify({ op, params }), signal: AbortSignal.timeout(4000),
    })).json();
    assert.equal((await fetch(url + '/tools-version')).status, 401);
    assert.equal(methods.presetState().state.active.id, 'all');
    client = connect(root);
    assert.equal((await client.ready()).length, 63);
    const restrict = methods.presetSave({ name: '允许批处理', tools: ['batch_run', 'node_move', 'conventions'] }).saved;
    assert.ok(fs.existsSync(path.join(root, '.cocos-mcp', 'presets.json')));
    const notified = once(client.events, 'toolsChanged', { signal: AbortSignal.timeout(6000) });
    assert.equal(methods.presetApply(restrict).ok, true);
    await notified;
    assert.deepEqual((await client.listTools()).map(t => t.name), ['conventions', 'node_move', 'batch_run']);
    await assert.rejects(client.call('bridge_status'), e => e.data?.code === 'TOOL_NOT_ENABLED');
    assert.match(await client.call('conventions', { section: '核心原则' }), /核心原则/);
    const denied = await rpc('node.delete', { uuid: 'test' });
    assert.equal(denied.data.code, 'TOOL_NOT_ENABLED');
    const mixed = [{ op: 'node.move', params: { uuid: 'one' } }, { op: ' node.delete ', params: { uuid: 'two' } }];
    for (const option of [{}, { stopOnError: false }, { dryRun: true }, { rollbackOnError: true }, { operationId: 'blocked' }]) {
        const rejected = await rpc('batch.run', { items: mixed, ...option });
        assert.deepEqual(rejected.data, { code: 'TOOL_NOT_ENABLED', index: 1 });
    }
    assert.deepEqual(changes, []);
    assert.equal(methods.presetApply({ id: 'all', revision: 1 }).ok, true);
    duringStep = () => { methods.presetApply(restrict); };
    const batch = await rpc('batch.run', { stopOnError: false, items: ['a', 'b', 'c'].map(uuid =>
        ({ op: 'node.delete', params: { uuid } })) });
    assert.equal(batch.ok, false);
    assert.deepEqual(changes, ['a']);
    assert.deepEqual(batch.data.completed, [0]);
    assert.deepEqual(batch.data.notExecuted, [2]);
    assert.equal(batch.data.results[1].data.code, 'TOOL_NOT_ENABLED');
    assert.equal(methods.presetDelete(restrict).ok, true);
    assert.equal(methods.presetState().state.active.id, restrict.id);
});
