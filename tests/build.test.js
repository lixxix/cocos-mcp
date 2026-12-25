'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execute } = require('../scripts/web-mobile');
const { safePath } = require('../scripts/lib/artifacts');
const { protectOperations } = require('../dist/creator388');
const { listOperations } = require('../dist/operations');
const { BUILTIN_TOOLS, toToolName } = require('../mcp-server');

function mock(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-388-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const write = (name, data) => {
        const f = path.join(root, name);
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(f, data);
    };
    write('package.json', JSON.stringify({ uuid: randomUUID(), creator: { version: '3.8.8' } }));
    write('build/test/src/settings.json', JSON.stringify({ engine: { platform: 'web-mobile', debug: false } }));
    write('build/test/index.html', '<!DOCTYPE html><html><body><canvas></canvas></body></html>');
    write('build/test/子目录/data.txt', '按入口回归');
    write(
        'mcp-debug/adapter.js',
        'if(window.__COCOS_MCP_PAIRED__===true) window.__COCOS_MCP_ADAPTER__={version:1};'
    );
    return { root, write, args: { project: root, fromBuild: 'build/test', mode: 'both' } };
}

test('1.0.4 baseline keeps 36 names, required inputs, optional properties and their types', () => {
    const old = require('./baseline-1.0.4.json');
    assert.equal(old.length, 36);
    const current = new Map(BUILTIN_TOOLS.map((t) => [t.name, t.inputSchema]));
    for (const o of listOperations()) {
        const name = toToolName(o.name);
        assert(!current.has(name), name);
        current.set(name, o.schema);
    }
    for (const { name, schema } of old) {
        assert(current.has(name), name);
        const now = current.get(name);
        assert.deepEqual(now.required || [], schema.required || [], name);
        for (const [key, v] of Object.entries(schema.properties || {})) {
            assert(key in now.properties, name + '.' + key);
            assert.equal(now.properties[key].type, v.type, name + '.' + key);
        }
    }
});

test('old document or editor guard cannot edit a switched target', async (t) => {
    const { root } = mock(t);
    const old = global.Editor;
    t.after(() => {
        global.Editor = old;
    });
    const scene = { name: 'Test', uuid: 'first', children: [] };
    global.Editor = { App: { version: '3.8.8' }, Project: { path: root }, Message: { request: async () => scene } };
    let writes = 0;
    const a = [
        { name: 'scene.status', run: async () => ({}) },
        { name: 'node.move', schema: { properties: {} }, run: async () => ++writes },
    ];
    protectOperations(a);
    const { guard } = await a[0].run({});
    await a[1].run({ guard });
    await assert.rejects(a[1].run({ guard: { ...guard, editorSession: 'old' } }), /编辑目标/);
    scene.uuid = 'second';
    await assert.rejects(a[1].run({ guard }), /编辑目标/);
    assert.equal(writes, 1);
});

test('same optimized web build, isolated debug entry, ZIP and directory changes rejected', async (t) => {
    const { args, root, write } = mock(t);
    const result = await execute(args);
    assert.deepEqual(result.differences, ['index.html', 'mcp-adapter.js', 'mcp-debug.json']);
    const where = path.join(root, result.dir);
    assert(!fs.existsSync(path.join(where, 'release/mcp-debug.json')));
    assert(fs.existsSync(path.join(where, 'debug/mcp-adapter.js')));
    const check = () => execute({ project: root, buildId: result.buildId, verify: true });
    assert.equal((await check()).staticPassed, true);
    fs.appendFileSync(path.join(where, 'debug.zip'), 'changed');
    await assert.rejects(check(), /ZIP/);
    write(result.dir + '/release/debug.js', 'window.__COCOS_MCP_ADAPTER__={}');
    await assert.rejects(check(), /隔离检查失败/);
});
test('source directory traversal and missing adapter never create a debug package', async (t) => {
    const { args, root } = mock(t);
    assert.throws(() => safePath(root, '../sibling'), /越出/);
    await assert.rejects(execute({ ...args, fromBuild: 'assets' }), /build/);
    fs.unlinkSync(path.join(root, 'mcp-debug/adapter.js'));
    await assert.rejects(execute(args), /adapter/);
    const prod = await execute({ ...args, mode: 'release' });
    assert.deepEqual(Object.keys(prod.bundles), ['release']);
});
test('scripts in the release and Creator debug mode both fail isolation checks', async (t) => {
    const { args, write } = mock(t);
    write('build/test/index.html', '<script src="mcp-adapter.js"></script>');
    await assert.rejects(execute(args), /隔离检查失败/);
    write('build/test/src/settings.json', JSON.stringify({ engine: { platform: 'web-mobile', debug: true } }));
    await assert.rejects(execute(args), /debug=false/);
});
test('local update policy never starts an upstream replacement', async () => {
    const updater = require('../dist/updater');
    assert.equal((await updater.checkForUpdate({ force: true })).localOnly, true);
    const attempt = await updater.applyUpdate();
    assert(!attempt.ok);
    assert.match(attempt.error, /本地定制版/);
});
