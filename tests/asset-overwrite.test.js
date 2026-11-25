'use strict';

const assert = require('node:assert/strict');
const { mkdtemp, mkdir, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { runOperation } = require('../dist/operations');

async function setup(t, filename, initial, handle) {
    const root = await mkdtemp(join(tmpdir(), 'creator-asset-test-'));
    const assets = join(root, 'assets');
    const file = join(assets, filename);
    const url = 'db://assets/' + filename;
    const info = { uuid: 'old-uuid', file, url, importer: filename.endsWith('.ts') ? 'typescript' : 'prefab' };
    const saved = [];
    const oldEditor = global.Editor;
    t.after(async () => {
        global.Editor = oldEditor;
        await rm(root, { recursive: true, force: true });
    });
    await mkdir(assets);
    if (initial !== null) await writeFile(file, initial);
    global.Editor = {
        Project: { path: root },
        Message: { request: async (channel, method, ...args) => {
            if (method === 'query-asset-info') return initial !== null && args[0] === url ? info : null;
            if (method === 'save-asset') {
                assert.equal(args[0], info.uuid);
                await writeFile(file, args[1]);
                saved.push(args[1]);
                return info;
            }
            if (method === 'query-node-tree') return { uuid: 'scene', children: [{ uuid: 'node', name: 'Badge' }] };
            return handle(method, args, { saved, file });
        } },
    };
    return { file, url, saved };
}

const registration = { name: 'Player', assetUuid: 'old-uuid', cid: 'comp-id', path: 'Player' };

test('new scripts report the saved asset identity when compilation times out', async (t) => {
    const { url, file } = await setup(t, 'Player.ts', null, async (method, args, ctx) => {
        if (method === 'create-asset') {
            await writeFile(ctx.file, args[1]);
            return { uuid: 'new-uuid', url: args[0] };
        }
        if (method === 'query-components') {
            t.mock.method(Date, 'now', () => Number.MAX_SAFE_INTEGER);
            return [];
        }
        assert.fail(method);
    });
    await assert.rejects(runOperation('script.create', { path: url }), (error) => {
        assert.deepEqual(error.data, { uuid: 'new-uuid', path: url, url, className: 'Player', compiled: false });
        return true;
    });
    assert.match(await readFile(file, 'utf8'), /class Player/);
});

test('script overwrite preserves UUID and waits for the new constructor; retry is a no-op', async (t) => {
    const { url, file, saved } = await setup(t, 'Player.ts', 'original', (method, args, ctx) => {
        if (method === 'query-components') return [registration];
        if (method === 'execute-scene-script' && args[0].method === 'scriptRegistration') {
            return ctx.saved.length ? 'new-constructor' : 'old-constructor';
        }
        assert.fail(method);
    });
    const params = { path: url, overwrite: true };
    assert.equal((await runOperation('script.create', params)).uuid, 'old-uuid');
    assert.match(await readFile(file, 'utf8'), /class Player/);
    assert.equal((await runOperation('script.create', params)).compiled, true);
    assert.equal(saved.length, 1);
});

test('a stale registration after a failed compilation restores the exact script bytes', async (t) => {
    const original = '\uFEFF// existing\r\n';
    const { url, file, saved } = await setup(t, 'Player.ts', original, (method, args, ctx) => {
        if (method === 'query-components') return [registration];
        if (method === 'execute-scene-script') {
            if (ctx.saved.length) t.mock.method(Date, 'now', () => Number.MAX_SAFE_INTEGER);
            return 'old-constructor';
        }
        assert.fail(method);
    });
    await assert.rejects(runOperation('script.create', { path: url, overwrite: true }), /未确认覆盖后的脚本/);
    assert.equal(saved.length, 2);
    assert.equal(await readFile(file, 'utf8'), original);
});

test('an external edit during compilation survives failure', async (t) => {
    const { url, file, saved } = await setup(t, 'Player.ts', 'original', async (method, args, ctx) => {
        if (method === 'query-components') return [registration];
        if (method === 'execute-scene-script') {
            if (!ctx.saved.length) return 'old';
            await writeFile(ctx.file, 'independent edit');
            throw new Error('compilation unavailable');
        }
        assert.fail(method);
    });
    await assert.rejects(runOperation('script.create', { path: url, overwrite: true }), /其他位置修改/);
    assert.equal(saved.length, 1);
    assert.equal(await readFile(file, 'utf8'), 'independent edit');
});

test('overlapping writes to one script run sequentially, including after operations hot reload', async (t) => {
    let release;
    let signal;
    const firstSaved = new Promise((done) => { signal = done; });
    const checkFirst = new Promise((done) => { release = done; });
    const { url, file } = await setup(t, 'Player.ts', 'original', async (method, args, ctx) => {
        if (method === 'query-components') return [registration];
        if (method === 'execute-scene-script') {
            if (ctx.saved.length === 1) {
                signal();
                await checkFirst;
            }
            return 'constructor-' + ctx.saved.length;
        }
        assert.fail(method);
    });
    const first = runOperation('script.create', { path: url, overwrite: true, body: 'first() {}' });
    await firstSaved;
    delete require.cache[require.resolve('../dist/operations')];
    const second = require('../dist/operations').runOperation('script.create', {
        path: url, overwrite: true, body: 'second() {}',
    });
    release();
    const results = await Promise.all([first, second]);
    assert.deepEqual(results.map(r => r.uuid), ['old-uuid', 'old-uuid']);
    assert.match(await readFile(file, 'utf8'), /second\(\)/);
});

const prefab = [{ __type__: 'cc.Prefab', data: { __id__: 1 } }, { __type__: 'cc.Node', _name: 'Badge' }];

test('prefab overwrite saves to the old UUID and confirms the source node now links to it', async (t) => {
    let linked = false;
    const { url, file } = await setup(t, 'Badge.prefab', 'original', (method, args) => {
        if (method === 'execute-scene-script') return { root: linked, assetUuid: linked ? 'old-uuid' : null };
        if (method === 'getdata-prefab') return { prefabData: JSON.stringify(prefab), clearedReference: {} };
        if (method === 'link-prefab') {
            assert.deepEqual(args, ['node', 'old-uuid']);
            linked = true;
            return true;
        }
        assert.fail(method);
    });
    const result = await runOperation('node.createPrefab', { node: 'node', url, overwrite: true });
    assert.equal(result.prefabUuid, 'old-uuid');
    assert.equal(linked, true);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), prefab);
});

test('a rejected prefab link restores the original asset; malformed snapshots cannot overwrite it', async (t) => {
    let valid = true;
    const { url, file, saved } = await setup(t, 'Badge.prefab', 'existing prefab', (method) => {
        if (method === 'execute-scene-script') return { root: false, assetUuid: null };
        if (method === 'getdata-prefab') return valid ? prefab : {};
        if (method === 'link-prefab') return false;
        assert.fail(method);
    });
    const params = { node: 'node', url, overwrite: true };
    await assert.rejects(runOperation('node.createPrefab', params), /拒绝.*关联/);
    valid = false;
    await assert.rejects(runOperation('node.createPrefab', params), /完整的 cc.Prefab/);
    assert.equal(saved.length, 2);
    assert.equal(await readFile(file, 'utf8'), 'existing prefab');
});

test('overwriting from the linked instance uses native apply and leaves independent edits intact on failure', async (t) => {
    let mode = 'success';
    let backup;
    const { url, file, saved } = await setup(t, 'Badge.prefab', 'old', async (method, args, ctx) => {
        if (method === 'execute-scene-script') return { root: true, assetUuid: 'old-uuid' };
        if (method === 'getdata-prefab') return JSON.stringify(prefab);
        if (method === 'apply-prefab') {
            assert.deepEqual(args, ['node']);
            await writeFile(ctx.file, mode === 'external' ? 'external' : JSON.stringify(prefab));
            return mode === 'success';
        }
        assert.fail(method);
    });
    const params = { node: 'node', url, overwrite: true };
    assert.equal((await runOperation('node.createPrefab', params)).prefabUuid, 'old-uuid');
    await writeFile(file, 'asset before failed apply');
    mode = 'failed';
    await assert.rejects(runOperation('node.createPrefab', params), /编辑器未能应用/);
    assert.equal(await readFile(file, 'utf8'), 'asset before failed apply');
    mode = 'external';
    await assert.rejects(runOperation('node.createPrefab', params), (error) => {
        assert.equal(error.data.uuid, 'old-uuid');
        assert.match(error.message, /自动恢复未完成/);
        backup = error.data.backup;
        return true;
    });
    assert.equal(saved.length, 1);
    assert.equal(await readFile(backup, 'utf8'), 'asset before failed apply');
    assert.equal(await readFile(file, 'utf8'), 'external');
});
