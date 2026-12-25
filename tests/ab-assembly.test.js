'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, rm, mkdir, writeFile } = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { runOperation: invoke } = require('../dist/operations');
const { location, verifyDisk } = require('../dist/assembly');

const matrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

test('packed Prefab roots keep identity through source and instance IDs, never a duplicate name', async (t) => {
    const f = await fixture(t);
    const file = path.join(f.project, 'assets', 'Spatial.scene');
    const doc = [
        { __type__: 'cc.SceneAsset', scene: { __id__: 1 } },
        { __type__: 'cc.Scene', _id: 'scene', _children: [{ __id__: 2 }] },
        { __type__: 'cc.Node', _id: 'normal', _name: 'Group', _parent: { __id__: 1 } },
    ];
    const tree = { uuid: 'scene', children: [{ uuid: 'normal', name: 'Group' }] };
    for (const instance of ['a', 'b']) {
        const i = doc.length;
        doc[1]._children.push({ __id__: i });
        doc.push(
            { __type__: 'cc.Node', _prefab: { __id__: i + 1 }, _parent: { __id__: 1 } },
            {
                __type__: 'cc.PrefabInfo',
                fileId: 'shared',
                asset: { __uuid__: 'group-source' },
                root: { __id__: i },
                instance: { __id__: i + 2 },
            },
            { __type__: 'cc.PrefabInstance', fileId: instance, propertyOverrides: [{ __id__: i + 3 }] },
            {
                __type__: 'CCPropertyOverrideInfo',
                targetInfo: { __id__: i + 4 },
                propertyPath: ['_name'],
                value: 'Group',
            },
            { __type__: 'cc.TargetInfo', localID: ['shared'] }
        );
        tree.children.push({ name: 'Group', uuid: 'live-' + instance });
    }
    await writeFile(file, JSON.stringify(doc));
    const lookup = async (uuid) => ({
        root: uuid,
        instanceFileId: uuid.slice(-1),
        assetUuid: 'group-source',
        fileId: 'shared',
    });
    const expect = [{ uuid: 'live-b', parent: '@root', properties: { name: 'Group' } }];
    const result = await verifyDisk(file, 'scene', tree, expect, lookup);
    assert.equal(result.verified, true);
    assert.equal(result.prefabInstances.length, 2);
    assert.deepEqual(
        result.prefabInstances.map((v) => v.instanceFileId),
        ['a', 'b']
    );
    const ambiguous = async (uuid) => ({ ...(await lookup(uuid)), instanceFileId: null });
    await assert.rejects(verifyDisk(file, 'scene', tree, expect, ambiguous), /未确认根节点/);
    const unrelated = async (uuid) => ({ ...(await lookup(uuid)), assetUuid: 'another-prefab' });
    await assert.rejects(verifyDisk(file, 'scene', tree, expect, unrelated), /未确认根节点/);
    doc[1]._children.pop();
    tree.children.pop();
    await writeFile(file, JSON.stringify(doc));
    assert.ok((await verifyDisk(file, 'scene', tree, [], ambiguous)).verified);
});
const base = {
    name: 'World',
    uuid: 'scene',
    children: [
        {
            uuid: 'hero',
            name: 'Warden',
            children: [],
            components: [{ isCustom: true, type: 'Hero', value: 'hero-component' }],
        },
        {
            uuid: 'camera',
            name: 'Main Camera',
            children: [],
            components: [{ type: 'cc.Camera', value: 'camera-component' }],
        },
    ],
};
async function fixture(t) {
    const project = await mkdtemp(path.join(os.tmpdir(), 'cocos-mcp-assembly-'));
    await mkdir(path.join(project, 'assets'));
    let original = global.Editor;
    const tree = structuredClone(base);
    const calls = [];
    const classes = [
        { name: 'Hero', cid: 'hero-cid', assetUuid: 'hero-ts' },
        { name: 'cc.Camera', cid: 'cc.Camera' },
    ];
    const state = { tree, project, calls, classes, refs: {}, wrongParent: false, failedNode: null };
    const file = path.join(project, 'assets', 'World.scene');
    const node = (id) => location(tree, id)?.node;
    let counter = 0;
    state.handle = async function (channel, method, p, ...args) {
        calls.push([method, p]);
        switch (method) {
            case 'query-node-tree':
                return tree;
            case 'query-is-ready':
                return true;
            case 'query-components':
                return classes;
            case 'query-dirty':
                return false;
            case 'query-current-scene':
                return tree.uuid;
            case 'query-path':
                return file;
            case 'save-scene': {
                const doc = [
                    { __type__: 'cc.SceneAsset', scene: { __id__: 1 } },
                    { __type__: 'cc.Scene', _id: 'scene', _children: [] },
                ];
                for (const child of tree.children) {
                    const n = {
                        __type__: 'cc.Node',
                        _id: child.uuid,
                        _name: child.name,
                        _parent: { __id__: 1 },
                        _components: [],
                    };
                    doc[1]._children.push({ __id__: doc.push(n) - 1 });
                    for (const c of child.components)
                        n._components.push({ __id__: doc.push({ _id: c.value, __type__: c.type }) - 1 });
                }
                if (state.corrupt) doc[2]._id = 'wrong';
                await writeFile(file, JSON.stringify(doc));
                return tree.uuid;
            }
            case 'open-scene':
                if (state.breakOnReopen) tree.children[0].name = 'changed';
                return true;
            case 'load-empty-scene':
                return true;
            case 'create-node': {
                const uuid = 'n' + ++counter;
                node(state.wrongParent ? 'hero' : p.parent).children.push({
                    uuid,
                    name: p.name,
                    components: [],
                    children: [],
                });
                return uuid;
            }
            case 'create-component': {
                node(p.uuid).components.push({ type: p.component, value: 'c' + ++counter });
                return true;
            }
            case 'set-parent': {
                const current = location(tree, p.uuids[0]);
                current.parent.children = current.parent.children.filter((n) => n !== current.node);
                node(p.parent).children.push(current.node);
                return p.uuids;
            }
            case 'set-property': {
                if (p.uuid === state.failedNode) {
                    state.beforeFailure?.();
                    return false;
                }
                const target = node(p.uuid);
                if (p.path.startsWith('__comps__.')) state.refs[p.path] = p.dump.value?.uuid ?? null;
                else if (!state.ignore) target[p.path] = p.dump.value;
                return true;
            }
            case 'execute-scene-script': {
                const [uuid, component, prop, expected] = p.args;
                if (p.method === 'inspectSceneNode')
                    return { parent: location(tree, uuid).parent.uuid, local: matrix, world: matrix };
                if (p.method === 'scriptRegistration') return 'generation';
                if (p.method === 'inspectPrefabInstance')
                    return { root: 'hero', assetUuid: 'prefab', overrideCount: 1 };
                if (p.method === 'probePrefab') return { ok: true, uuid };
                if (p.method === 'addComponentToNode') {
                    const cls = classes.find((c) => c.name === component || c.cid === component);
                    if (!cls) return { ok: false };
                    node(uuid).components.push({ type: cls.name, isCustom: true, value: 'c' + ++counter });
                    return { ok: true };
                }
                if (p.method === 'readComponentProperty') {
                    if (component === 'node')
                        return expected === undefined
                            ? { ok: true, ref: { kind: 'raw', value: node(uuid)[prop] } }
                            : { ok: true, matches: JSON.stringify(node(uuid)[prop]) === JSON.stringify(expected) };
                    const val = state.refs['__comps__.' + component + '.' + prop];
                    if (expected !== undefined) return { ok: true, matches: val === expected.uuid };
                    return { ok: true, ref: val ? { uuid: val } : null };
                }
                break;
            }
            case 'query-asset-info':
                return (
                    {
                        'hero-ts': { uuid: 'hero-ts', url: 'db://assets/Hero.ts', importer: 'typescript' },
                        glb: {
                            uuid: 'glb',
                            url: 'db://assets/Hero.glb',
                            subAssets: { prefab: { type: 'cc.Prefab', uuid: 'prefab' } },
                        },
                        prefab: {
                            uuid: 'prefab',
                            type: 'cc.Prefab',
                            importer: 'gltf-scene',
                            url: 'db://assets/Hero.glb/Hero.prefab',
                        },
                        material: { uuid: 'material', type: 'cc.Material', url: 'db://assets/Hero.mtl' },
                    }[p] ?? null
                );
            case 'query-asset-dependencies':
                return p === 'glb' ? ['material', 'missing'] : ['glb'];
            case 'query-assets':
                return [];
        }
        throw Error(
            'Unexpected call ' + channel + ' ' + method + ' ' + JSON.stringify(p) + ' ' + JSON.stringify(args)
        );
    };
    global.Editor = {
        Project: { path: project },
        App: { version: '3.8.8' },
        Selection: { getSelected: () => ['hero'] },
        Message: { request: (...args) => state.handle(...args) },
    };
    t.after(async () => {
        global.Editor = original;
        await rm(project, { recursive: true, force: true });
    });
    return state;
}

test('explicit root, mode, key and creation verification ignore editor selection', async (t) => {
    const f = await fixture(t);
    const request = { name: 'HUD', parent: '@root', mode: '2d', key: 'hud' };
    const hud = await invoke('node.create', request);
    assert.equal(hud.actualParent, 'scene');
    assert.equal(hud.hasUITransform, true);
    const reused = await invoke('node.create', request);
    assert.equal(reused.uuid, hud.uuid);
    assert.equal(reused.reused, true);
    assert.equal((await invoke('node.create', { name: 'Other' })).parent, 'scene');
    assert.equal((await invoke('node.create', { name: 'Child', parent: '@selection' })).parent, 'hero');
    await assert.rejects(invoke('node.create', { parent: 'not-found' }), /父节点不存在/);
    await assert.rejects(invoke('node.create', { ...request, key: 'different' }), /同名/);
    assert.equal(f.calls.filter((c) => c[0] === 'create-node').length, 3);
    f.wrongParent = true;
    await assert.rejects(
        invoke('node.create', { name: 'Bad' }),
        (e) => e.data.actualParent === 'hero' && !e.data.verified
    );
});

test('moving nodes verifies the actual parent and preserves the world matrix', async (t) => {
    const f = await fixture(t);
    const args = { uuid: 'camera', parent: 'hero' };
    assert.equal((await invoke('node.reparent', { ...args, dryRun: true })).applied, false);
    const actual = await invoke('node.reparent', args);
    assert.equal(actual.keepWorldTransform, true);
    assert.equal(actual.verified, true);
    await assert.rejects(invoke('node.reparent', { uuid: 'hero', parent: 'camera' }), /循环/);
    const checked = await invoke('scene.validate', {
        expect: [
            { uuid: 'camera', parent: 'hero', components: ['cc.Camera'] },
            { uuid: 'hero', components: ['hero-cid'] },
        ],
    });
    assert.ok(checked.verified);
    const wrong = await invoke('scene.validate', { expect: [{ uuid: 'camera', parent: '@root' }] });
    assert.equal(wrong.verified, false);
    assert.equal(wrong.issues[0].actual, 'hero');
    const list = await invoke('scene.tree', { root: 'hero', structured: true, depth: 0 });
    assert.equal(list.truncated, true);
    assert.equal(list.nodes.length, 1);
    assert.equal(f.calls.filter((c) => c[0] === 'set-parent').length, 1);
});

test('binding resolves uuid and cid, rejects ambiguous components and duplicate names before writing', async (t) => {
    const f = await fixture(t);
    const spec = {
        uuid: 'hero',
        component: 'hero-cid',
        property: 'camera',
        target: { node: 'camera', component: 'Camera' },
        verify: true,
    };
    assert.equal((await invoke('node.bindProperty', spec)).verifiedCount, 1);
    f.tree.children[0].components.push({ type: 'Hero', isCustom: true, value: 'another-hero' });
    await assert.rejects(
        invoke('node.bindProperty', { bindings: [{ ...spec, component: 'hero-component' }, spec] }),
        /多个组件/
    );
    const result = await invoke('node.bindProperty', { ...spec, component: 'another-hero' });
    assert.equal(result.submitted[0].path, '__comps__.1.camera');
    f.tree.children.push({ uuid: 'hero2', name: 'Warden', children: [], components: [] });
    await assert.rejects(invoke('node.bindProperty', { ...spec, uuid: 'Warden' }), /不唯一/);
    await assert.rejects(invoke('node.bindProperty', { ...spec, target: undefined }), /缺少/);
    assert.equal(f.calls.filter((c) => c[0] === 'set-property').length, 2);
});

test('scene save checks disk identity; reopen re-validates engine state', async (t) => {
    const f = await fixture(t);
    const args = { verify: true, expect: [{ uuid: 'hero', parent: '@root', properties: { name: 'Warden' } }] };
    const actual = await invoke('scene.reopen', args);
    assert.ok(actual.verified && actual.disk.verified && actual.validation.verified);
    f.corrupt = true;
    await assert.rejects(invoke('scene.save', args), (e) => !e.data.verified && e.data.disk.issues.length > 0);
    f.corrupt = false;
    f.breakOnReopen = true;
    await assert.rejects(
        invoke('scene.reopen', args),
        (e) => e.data.disk.verified && e.data.validation.errors === 1
    );
});

test('asset and prefab inspection distinguish registration, dependencies and instantiation', async (t) => {
    await fixture(t);
    const glb = await invoke('asset.inspect', { asset: 'glb', depth: 4, probe: true });
    assert.deepEqual(glb.missing, ['missing']);
    assert.deepEqual(
        glb.dependencies.map((d) => d.uuid),
        ['material']
    );
    assert.equal(glb.instantiate.uuid, 'prefab');
    assert.ok((await invoke('asset.inspect', { asset: 'hero-ts' })).registration.registered);
    const prefab = await invoke('prefab.inspect', { node: 'hero' });
    assert.equal(prefab.instance.overrideCount, 1);
    assert.equal(prefab.readOnly, true);
    const script = await invoke('script.list', { match: 'hero-cid', verify: true });
    assert.ok(script.components[0].registered);
});

test('preflight is read-only, detects bad references and retries preserve independent edits', async (t) => {
    const f = await fixture(t);
    const items = [
        { op: 'node.create', params: { name: 'Lab', mode: '3d' } },
        { op: 'node.addComponent', params: { node: '$0.uuid', component: 'hero-cid' } },
        { op: 'node.setProperty', params: { uuid: '$0.uuid', path: 'active', value: true } },
        {
            op: 'node.bindProperty',
            params: { uuid: '$0.uuid', component: 'Hero', property: 'camera', target: { node: 'camera' } },
        },
    ];
    const params = { operationId: 'lab', items };
    const report = await invoke('batch.run', { ...params, dryRun: true });
    assert.deepEqual(report.results[1].deferred, ['$0.uuid']);
    assert.equal(f.tree.children.length, 2);
    await assert.rejects(
        invoke('batch.run', { dryRun: true, items: [items[1]] }),
        (e) => e.data.failedIndices[0] === 0
    );
    const first = await invoke('batch.run', params);
    const again = await invoke('batch.run', params);
    assert.equal(first.results[0].data.uuid, again.results[0].data.uuid);
    assert.equal(again.results[0].data.reused, true);
    assert.equal(f.tree.children.length, 3);
    assert.equal(f.calls.filter((c) => c[0] === 'set-property').length, 2);
    f.tree.children[2].active = false;
    await assert.rejects(
        invoke('batch.run', params),
        (e) => e.data.failedIndices[0] === 2 && e.data.notExecuted[0] === 3
    );
    assert.equal(f.tree.children[2].active, false);
});

test('conditional recovery restores only values still owned by this batch', async (t) => {
    const f = await fixture(t);
    f.failedNode = 'camera';
    const params = {
        rollbackOnError: true,
        items: [
            { op: 'node.setProperty', params: { uuid: 'hero', path: 'name', value: 'Knight' } },
            { op: 'node.setProperty', params: { uuid: 'camera', path: 'name', value: 'Stop' } },
        ],
    };
    await assert.rejects(invoke('batch.run', params), (e) => e.data.recovered.includes(0));
    assert.equal(f.tree.children[0].name, 'Warden');
    f.beforeFailure = () => (f.tree.children[0].name = 'Changed outside');
    await assert.rejects(invoke('batch.run', params), (e) => e.data.unrecovered.some((c) => c.index === 0));
    assert.equal(f.tree.children[0].name, 'Changed outside');
});

test('batch preflight resolves direct binding targets and does not mutate selection', async (t) => {
    const f = await fixture(t);
    const binding = {
        op: 'node.bindProperty',
        params: { uuid: 'hero', component: 'hero-cid', property: 'camera', target: { node: 'camera' } },
    };
    const dry = await invoke('batch.run', { items: [binding], dryRun: true });
    assert.equal(dry.ok, 1);
    assert.equal(f.calls.filter(([m]) => m === 'set-property').length, 0);
    binding.params.target.node = 'absent';
    await assert.rejects(
        invoke('batch.run', { items: [binding], dryRun: true }),
        (e) => e.data.failedIndices[0] === 0
    );
    assert.equal(f.calls.filter(([m]) => m === 'set-property').length, 0);
});

test('disk verification checks every expected reference, including asset subresources', async (t) => {
    const f = await fixture(t);
    const pathToScene = path.join(f.project, 'assets', 'World.scene');
    const doc = [
        { __type__: 'cc.SceneAsset', scene: { __id__: 1 } },
        { __type__: 'cc.Scene', _id: 'scene', _children: [{ __id__: 2 }, { __id__: 3 }] },
        { __type__: 'cc.Node', _id: 'hero', _parent: { __id__: 1 }, _components: [{ __id__: 4 }] },
        { __type__: 'cc.Node', _id: 'camera', _parent: { __id__: 1 } },
        { __type__: 'hero-cid', _id: 'hero-component', camera: { __id__: 3 }, model: { __uuid__: 'mesh@a11' } },
    ];
    await writeFile(pathToScene, JSON.stringify(doc));
    const expected = [
        {
            uuid: 'hero',
            parent: '@root',
            components: ['Hero'],
            properties: {
                'components.0.model': { uuid: 'mesh@a11' },
                'components.0.camera': { uuid: 'camera' },
            },
        },
    ];
    assert.ok((await verifyDisk(pathToScene, 'scene', f.tree, expected)).verified);
    doc[4].model.__uuid__ = 'mesh@other';
    await writeFile(pathToScene, JSON.stringify(doc));
    await assert.rejects(verifyDisk(pathToScene, 'scene', f.tree, expected), (e) =>
        e.data.issues.some((i) => i.includes('model'))
    );
});
