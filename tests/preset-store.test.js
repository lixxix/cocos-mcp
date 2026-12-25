'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const { join } = require('node:path');
const { PresetStore } = require('../dist/preset-store');

const all = { id: 'all', name: '完整模式', revision: 1, builtin: true, tools: ['bridge_status', 'scene_tree', 'node_delete'] };
const inspect = { id: 'inspect', name: '基础检查', revision: 1, builtin: true, tools: ['scene_tree'] };

function fixture(t) {
    const dir = fs.mkdtempSync(join(__dirname, '.presets-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const globalDir = join(dir, 'shared');
    const make = (project = 'A', builtins = [all, inspect]) => new PresetStore(join(dir, project), builtins, globalDir);
    return {
        dir, globalDir, make,
        projectFile: join(dir, 'A/profiles/cocos-mcp/active.json'),
        libraryFile: join(globalDir, 'presets.json'),
    };
}

test('first use returns all without writing configuration, and active() only returns defensive memory copies', t => {
    const { make, dir } = fixture(t);
    const store = make();
    assert.deepEqual(store.state(), { active: all, presets: [all, inspect] });
    assert.deepEqual(fs.readdirSync(dir), []);
    store.state().presets[0].tools.length = 0;
    store.apply(inspect).tools.push('node_delete');
    store.state().active.name = 'mutated';
    const read = t.mock.method(fs, 'readFileSync', () => assert.fail('active should not read any files'));
    store.active().tools.push('node_delete');
    assert.deepEqual(store.active(), inspect);
    read.mock.restore();
    assert.deepEqual(store.state().presets[0], all);
    assert.deepEqual(make().active(), inspect);
    assert.deepEqual(make('B').active(), all);
});

test('custom presets are shared, while each project keeps its own confirmed revision across reload and deletion', t => {
    const { make } = fixture(t);
    const a = make(), b = make('B');
    const first = a.save({ name: ' 战斗调试 ', tools: ['scene_tree', 'scene_tree'] });
    assert.equal(first.name, '战斗调试');
    assert.deepEqual(first.tools, ['scene_tree']);
    assert.equal(first.revision, 1);
    assert.equal(first.builtin, false);
    assert.deepEqual(a.active(), all);
    assert.deepEqual(b.state().presets.at(-1), first);
    a.apply(first);
    b.apply(first);
    const next = a.save({ ...first, name: '战斗调试新版', tools: ['scene_tree', 'node_delete'] });
    assert.equal(next.id, first.id);
    assert.equal(next.revision, 2);
    assert.deepEqual(a.active(), first);
    a.apply(next);
    assert.deepEqual(make().active(), next);
    assert.deepEqual(b.active(), first);
    assert.deepEqual(make('B').active(), first);
    assert.match(b.state().warning, /新版/);
    assert.throws(() => b.apply(first), /冲突/);
    assert.throws(() => b.save({ ...first, name: '过期修改' }), /冲突/);
    assert.throws(() => b.remove(first), /冲突/);
    assert.deepEqual(b.apply(next), next);
    assert.equal(b.state().warning, undefined);
    a.remove(next);
    assert.deepEqual(make('B').active(), next);
    assert.match(b.state().warning, /已删除/);
    assert.throws(() => b.apply(next), /不存在|已删除/);
    const replacement = a.save({ name: next.name, tools: [] });
    assert.notEqual(replacement.id, next.id);
    assert.deepEqual(b.active(), next);
    b.apply(replacement);
    assert.deepEqual(make('B').active().tools, []);
});

test('another process sees the same shared library and cannot overwrite an intervening save', t => {
    const { make, dir, globalDir } = fixture(t);
    const a = make();
    const first = a.save({ name: 'Initial', tools: ['scene_tree'] });
    const script = `
        const { PresetStore } = require(process.argv[1]);
        const args = JSON.parse(process.argv[2]);
        const other = new PresetStore(args.project, args.builtins, args.globalDir);
        const snapshot = other.state().presets.at(-1);
        other.save({ ...snapshot, name: 'Changed elsewhere' });
    `;
    execFileSync(process.execPath, ['-e', script, require.resolve('../dist/preset-store'),
        JSON.stringify({ project: join(dir, 'B'), builtins: [all, inspect], globalDir })], { windowsHide: true });
    assert.throws(() => a.save(first), /冲突/);
    assert.equal(a.state().presets.at(-1).name, 'Changed elsewhere');
});

test('validate names, tool membership, builtins and revisions before persisting', t => {
    const { make } = fixture(t);
    const store = make();
    const custom = store.save({ name: 'Players', tools: ['bridge_status'] });
    for (const name of [' ', 'a\nb', '🧊'.repeat(33), ' players ', '完整模式']) {
        assert.throws(() => store.save({ name, tools: [] }));
    }
    assert.throws(() => store.save({ name: 'bad', tools: ['__proto__'] }), /未知/);
    assert.throws(() => store.save({ ...custom, revision: undefined }), /冲突/);
    assert.throws(() => store.save({ ...all, tools: [] }));
    assert.throws(() => store.remove(inspect));
    assert.throws(() => store.apply({ id: 'all', revision: 0 }), /冲突/);
    assert.deepEqual(store.state().presets, [all, inspect, custom]);
    assert.equal(store.save({ name: '🧊'.repeat(32), tools: [] }).name.length, 64);
});

test('malformed shared settings cannot widen a project snapshot or be overwritten; damaged project fails closed', t => {
    const { make, projectFile, libraryFile } = fixture(t);
    const a = make();
    const custom = a.save({ name: 'debug', tools: ['scene_tree'] });
    a.apply(custom);
    for (const corrupted of ['{', '{"version":2,"presets":[]}', JSON.stringify({ version: 1, presets: [all] })]) {
        fs.writeFileSync(libraryFile, corrupted);
        const state = make().state();
        assert.match(state.warning, /共享预设库/);
        assert.deepEqual(state.active, custom);
        assert.throws(() => a.save({ name: 'New', tools: [] }));
        assert.equal(fs.readFileSync(libraryFile, 'utf8'), corrupted);
    }
    for (const corrupted of ['{', '{"version":1}', '{"version":1,"active":{}}', '{"version":2}']) {
        fs.writeFileSync(projectFile, corrupted);
        assert.deepEqual(a.active(), custom);
        const invalid = make();
        assert.equal(invalid.active().id, 'unavailable');
        assert.deepEqual(invalid.active().tools, []);
        assert.match(invalid.state().warning, /停用/);
        invalid.apply(inspect);
        assert.deepEqual(make().active(), inspect);
    }
});

test('unsupported tools stay inactive on a different version and remain intact in the library', t => {
    const { make } = fixture(t);
    const a = make();
    const preset = a.save({ name: 'future', tools: ['scene_tree', 'node_delete'] });
    a.apply(preset);
    const older = make('A', [{ ...all, tools: ['scene_tree'] }, inspect]);
    assert.deepEqual(older.active().tools, ['scene_tree']);
    assert.match(older.state().warning, /不支持/);
    assert.throws(() => older.apply(preset), /不支持/);
    older.save({ name: 'other', tools: [] });
    assert.deepEqual(make().state().presets[2], preset);
});

test('only a valid full-mode snapshot follows catalog additions, while restricted presets do not gain new tools', t => {
    const { make, projectFile } = fixture(t);
    const a = make();
    a.apply(all);
    const newer = { ...all, tools: [...all.tools, 'asset_delete'] };
    const expandedInspect = { ...inspect, tools: [...inspect.tools, 'bridge_status'] };
    assert.deepEqual(make('A', [newer, expandedInspect]).active(), newer);
    a.apply(inspect);
    const restricted = make('A', [newer, expandedInspect]);
    assert.deepEqual(restricted.active(), inspect);
    assert.match(restricted.state().warning, /新版/);
    for (const change of [{ revision: 0 }, { builtin: false }, { name: inspect.name }, { tools: [] }]) {
        fs.writeFileSync(projectFile, JSON.stringify({ version: 1, active: { ...all, ...change } }));
        assert.deepEqual(make().active().tools, []);
    }
});

test('a failed project readback never enables new tools in the running process', t => {
    const { make, projectFile } = fixture(t);
    const store = make();
    store.apply(inspect);
    const original = fs.readFileSync;
    const read = t.mock.method(fs, 'readFileSync', (file, ...args) =>
        file === projectFile ? '{"version":1}' : original(file, ...args));
    assert.throws(() => store.apply(all), /回读/);
    read.mock.restore();
    assert.deepEqual(store.active(), inspect);
});

test('writer contention and interrupted atomic replacement preserve active grants, original files and unrelated locks', t => {
    const { make, globalDir, projectFile, libraryFile } = fixture(t);
    const a = make();
    a.apply(inspect);
    const custom = a.save({ name: 'My preset', tools: ['node_delete'] });
    const previous = [projectFile, libraryFile].map(f => fs.readFileSync(f, 'utf8'));
    fs.writeFileSync(libraryFile + '.lock', 'another writer');
    assert.throws(() => a.remove(custom), /占用/);
    assert.equal(fs.readFileSync(libraryFile + '.lock', 'utf8'), 'another writer');
    fs.unlinkSync(libraryFile + '.lock');
    const rename = t.mock.method(fs, 'renameSync', () => { throw Error('replace failed'); });
    assert.throws(() => a.apply(custom), /replace failed/);
    assert.throws(() => a.save({ ...custom, name: 'Interrupted' }), /replace failed/);
    rename.mock.restore();
    assert.deepEqual(a.active(), inspect);
    assert.deepEqual([projectFile, libraryFile].map(f => fs.readFileSync(f, 'utf8')), previous);
    assert.deepEqual(fs.readdirSync(globalDir), ['presets.json']);
    assert.deepEqual(fs.readdirSync(join(projectFile, '..')), ['active.json']);
    assert.deepEqual(a.apply(custom), custom);
});
