'use strict';
// Deliberately refuses all projects except the disposable test fixture.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { connect } = require('./lib/client');
const root = fs.realpathSync(process.argv[2] || '.');
const subject = process.argv[3] || 'probe';
const expected = '9cd59039-15e4-40f6-874d-e9a211c70303';
assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).uuid, expected);
const client = connect(root);
const { call } = client;
const report = path.join(root, 'temp/mcp-tests');
fs.mkdirSync(report, { recursive: true });
const save = (name, data) => fs.writeFileSync(path.join(report, name + '.json'), JSON.stringify(data, null, 2));
const photo = async (name, op, args) => {
    const out = await call(op, args);
    if (!out.jpeg) throw Error('Missing image ' + name);
    fs.writeFileSync(path.join(report, name + '.jpg'), out.jpeg);
    delete out.jpeg;
    console.log(name, out.outputWidth, out.outputHeight);
    return out;
};
async function main() {
    const tools = await client.ready();
    console.log('MCP tools', tools.length);
    const info = await call('editor_info');
    assert.equal(fs.realpathSync(info.projectPath), root);
    assert.equal(info.extensionVersion, require('../package.json').version);
    const scene = await call('scene_status');
    console.log(scene.sceneName, scene.nodeCount, scene.isDirty);
    save('status', scene);
    if (subject === 'reload') {
        console.log(await call('mcp_restart', { reloadExtension: true }));
        return;
    }
    if (subject === 'probe') {
        save('tools', tools);
        const asset = await call('asset_inspect', { asset: 'db://assets/Knight.glb', probe: true });
        console.log(asset.prefab, asset.instantiate, asset.issues);
        save('asset', asset);
        const model = await call('model_inspect', { url: 'db://assets/Knight.glb' });
        console.log('model', Object.keys(model));
        save('model', model);
        const script = await call('asset_inspect', { asset: 'db://assets/LabDemo.ts' });
        console.log('script', script.registration);
        save('script', script);
        const response = await call('scene_tree', { structured: true, depth: 2 });
        console.log(JSON.stringify(response).slice(0, 750));
        save('tree', response);
        return;
    }
    if (subject === 'status') {
        const tree = await call('scene_tree', { structured: true, depth: 1 });
        console.log(tree.tree);
        for (const n of tree.nodes.filter((n) => n.name === 'Group' || n.name === 'Unit')) {
            const prefab = await call('prefab_inspect', { node: n.uuid });
            save('prefab-unit', prefab);
            console.log('Instance', prefab.instance);
        }
        return;
    }
    if (subject === 'assemble') {
        const url = 'db://assets/Mixed.scene';
        if (!fs.existsSync(path.join(root, 'assets', 'Mixed.scene'))) {
            const created = await call('scene_create', { url, template: '3d', open: true, openTimeout: 9000 });
            assert.ok(created.opened, JSON.stringify(created));
        } else if (scene.sceneName !== 'Mixed') await call('scene_open', { url });
        const { guard } = await call('scene_status');
        const tree = await call('scene_tree', { structured: true });
        const camera = tree.nodes.find((n) => n.name === 'Main Camera').uuid;
        await assert.rejects(call('node_create', { parent: 'missing-ua', name: 'Invalid' }));
        await assert.rejects(
            call('node_create', { parent: '@root', name: 'Invalid', guard: { ...guard, documentId: 'old' } })
        );
        const make = async (name, opts = {}) => {
            const data = await call('node_create', {
                name,
                key: 'lab-' + name,
                parent: '@root',
                mode: '3d',
                guard,
                ...opts,
            });
            assert.ok(data.verified);
            console.log('Created', name, data.uuid, 'reused', data.reused);
            return data.uuid;
        };
        const world = await make('World');
        const actor = await make('Knight', { parent: world, prefab: 'db://assets/Knight.glb/Knight.prefab' });
        const pose = await call('node_set_transform', {
            node: camera,
            position: { x: 0, y: 1.5, z: 5.5 },
            rotation: { x: -3, y: 0, z: 0 },
            guard,
        });
        console.log('pose', pose.verified);
        const box = await call('node_get_bounds', { node: actor, space: 'world' });
        console.log('bounds', JSON.stringify(box).slice(0, 260));
        save('bounds', box);
        const model = await call('model_inspect', { node: actor });
        save('character', model);
        save('materials', await call('material_inspect', { node: actor }));
        save(
            'fit',
            await call('camera_frame_target', {
                node: actor,
                camera,
                aspect: 720 / 1280,
                padding: 0.2,
                dryRun: true,
            })
        );
        const sample = await call('animation_preview', { node: actor, action: 'sample', clip: 'Run', time: 0.25 });
        console.log('clip', sample);
        try {
            await photo('3d-camera', 'scene_capture', { camera, width: 432, height: 768 });
        } finally {
            await call('animation_preview', { node: actor, action: 'stop' });
        }
        const hud = await make('HUD', { mode: 'auto', builtin: 'ui/Canvas' });
        const registration = (await call('asset_inspect', { asset: 'db://assets/LabDemo.ts' })).registration;
        assert.ok(registration.registered);
        const cid = registration.components[0].cid;
        const now = await call('scene_tree', { structured: true });
        if (!now.nodes.find((n) => n.uuid === world).components.includes('LabDemo'))
            await call('node_add_component', { node: world, component: cid, guard });
        const bindings = [
            ['camera', { node: camera, component: 'cc.Camera' }],
            ['actor', { node: actor }],
            ['hud', { node: hud }],
        ].map(([property, target]) => ({ uuid: world, component: cid, property, target }));
        const bind = await call('node_bind_property', { bindings, guard });
        assert.equal(bind.verifiedCount, 3);
        const expect = [
            {
                uuid: world,
                parent: '@root',
                components: ['LabDemo'],
                properties: { 'components.0.actor': { uuid: actor }, 'components.0.hud': { uuid: hud } },
            },
            { uuid: actor, parent: world },
            { uuid: hud, parent: '@root', components: ['cc.Canvas'] },
            { uuid: camera, parent: '@root', components: ['cc.Camera'] },
        ];
        const v = await call('scene_validate', { expect });
        save('mixed-validation', v);
        console.log(v);
        assert.ok(v.verified);
        const invalid = await call('scene_validate', { expect: [{ uuid: hud, parent: actor }] });
        assert(!invalid.verified);
        const saved = await call('scene_save', { verify: true, expect, guard });
        save('saved', saved);
        const reopened = await call('scene_reopen', { verify: true, expect });
        save('reopened', reopened);
        const final = await call('scene_validate', { expect });
        assert.ok(final.verified);
        assert.equal(await make('World'), world);
        assert.equal(await make('HUD', { mode: 'auto', builtin: 'ui/Canvas' }), hud);
        assert.equal((await call('scene_validate', { expect })).checkedNodes, v.checkedNodes);
        console.log('OK: assembly, replay, references, save and reopen');
        return;
    }
    if (subject === 'spatial') {
        const open = async (name, template) => {
            const url = 'db://assets/' + name + '.scene';
            if (!fs.existsSync(path.join(root, 'assets', name + '.scene'))) {
                const created = await call('scene_create', { url, template, open: true });
                assert(created.opened);
            } else if ((await call('scene_status')).sceneName !== name) await call('scene_open', { url });
            return (await call('scene_status')).guard;
        };
        const guard = await open('Spatial', '3d');
        const at = await call('scene_tree', { structured: true });
        const cam = at.nodes.find((n) => n.name === 'Main Camera').uuid;
        const assemble = {
            guard,
            operationId: 'spatial-v1',
            items: [
                { op: 'node.create', params: { name: 'Group', parent: '@root', mode: '3d' } },
                ...[0, 1, 2].map((i) => ({
                    op: 'node.create',
                    params: { name: 'Cube' + i, parent: '$0.uuid', builtin: '3d/Cube' },
                })),
            ],
        };
        const pre = await call('batch_run', { ...assemble, dryRun: true });
        save('preflight', pre);
        assert.equal((await call('scene_status')).nodeCount, at.nodeCount);
        const data = await call('batch_run', assemble);
        const [group, ...nodes] = data.results.map((r) => r.data.uuid);
        console.log('group', group, nodes);
        const retry = await call('batch_run', assemble);
        save('retry', retry);
        assert.deepEqual(
            retry.results.map((r) => r.data.uuid),
            [group, ...nodes]
        );
        const groupPose = {
            position: { x: 0, y: 0.6, z: 0 },
            rotation: { x: 0, y: 23, z: 0 },
            scale: { x: 1.1, y: 0.9, z: 1.1 },
        };
        await call('node_set_transform', { node: group, ...groupPose });
        const projected = await call('node_snap_ground', { node: nodes[0], groundY: 0 });
        assert(!projected.applied);
        for (const node of nodes) {
            const snap = await call('node_snap_ground', { node, groundY: 0, dryRun: false });
            assert(snap.verified);
            const next = await call('node_snap_ground', { node, groundY: 0 });
            assert(Math.abs(next.previousBottom) < 1e-4);
        }
        const alignment = await call('node_align', {
            nodes,
            mode: 'distribute',
            axis: 'x',
            gap: 0.25,
            dryRun: false,
        });
        assert(alignment.verified);
        save('alignment', alignment);
        const changed = await call('node_reparent', { uuid: nodes[1], parent: '@root', keepWorldTransform: true });
        assert(changed.verified);
        const restored = await call('node_reparent', { uuid: nodes[1], parent: group, keepWorldTransform: true });
        assert(restored.verified);
        save('reparent', restored);
        const transform = await call('node_set_transform', {
            node: cam,
            position: { x: 0, y: 1.3, z: 7 },
            rotation: { x: -6, y: 0, z: 0 },
        });
        assert(transform.verified);
        const now = await photo('fresh-camera', 'scene_capture', { camera: cam, width: 432, height: 768 });
        console.log('camera', now.view);
        save('camera-view', now);
        assert.ok(now.view && Math.abs(now.view.position.x) < 0.001 && Math.abs(now.view.position.z - 7) < 0.001);
        const fit = await call('camera_frame_target', {
            camera: cam,
            node: group,
            aspect: 432 / 768,
            padding: 0.1,
            dryRun: false,
        });
        assert(fit.verified);
        save('framed', fit);
        await photo('framed', 'scene_capture', { camera: cam, width: 432, height: 768 });
        const prefabUrl = 'db://assets/Group.prefab';
        if (!fs.existsSync(path.join(root, 'assets', 'Group.prefab'))) {
            const node = await call('node_create', {
                name: 'Unit',
                parent: '@root',
                mode: '3d',
                key: 'unit-source',
            });
            console.log('create prefab', await call('node_create_prefab', { node: node.uuid, url: prefabUrl }));
        }
        const prefab = await call('prefab_inspect', { asset: prefabUrl, probe: true });
        save('prefab', prefab);
        const expect = [{ uuid: group, parent: '@root' }, ...nodes.map((uuid) => ({ uuid, parent: group }))];
        // Second operation deliberately fails on a read-only, absent renderer target.
        // The preceding simple property is the only one that may be restored.
        let failure;
        try {
            await call('batch_run', {
                rollbackOnError: true,
                items: [
                    { op: 'node.setProperty', params: { uuid: nodes[0], path: 'name', value: 'ProbeRename' } },
                    { op: 'node.getBounds', params: { node: 'missing-renderer-for-test' } },
                ],
            });
        } catch (e) {
            failure = e.data;
        }
        console.log('conditional restore', failure?.recovered, failure?.unrecovered);
        assert.deepEqual(failure?.recovered, [0]);
        assert.equal(
            (await call('scene_tree', { structured: true })).nodes.find((n) => n.uuid === nodes[0]).name,
            'Cube0'
        );
        save('rollback', failure);
        save('spatial-saved', await call('scene_save', { verify: true, expect }));
        await call('scene_reopen', { verify: true, expect });
        await open('Overlay', '2d');
        const ui = await call('scene_tree', { structured: true });
        console.log('UI', ui.tree);
        await assert.rejects(call('node_create', { guard, mode: '3d', name: 'Obsolete' }));
        const canvas = ui.nodes.find((n) => n.components.includes('cc.Canvas')).uuid;
        const textNode = await call('node_create', {
            mode: 'auto',
            builtin: 'ui/Label',
            name: 'Sample',
            parent: canvas,
            key: 'overlay-label',
        });
        const labelIndex = textNode.components.findIndex((c) => c.type === 'cc.Label');
        assert.ok(labelIndex >= 0);
        for (const [prop, value] of Object.entries({
            string: 'MCP  /  UI   ·   3.8.8',
            fontSize: 42,
            lineHeight: 56,
            color: { r: 254, g: 210, b: 134, a: 255 },
        })) {
            await call('node_set_property', {
                uuid: textNode.uuid,
                path: 'components.' + labelIndex + '.' + prop,
                value,
                verify: true,
            });
        }
        await call('scene_save', { verify: true, expect: [{ uuid: canvas, components: ['cc.Canvas'] }] });
        await photo('overlay', 'scene_capture', { maxW: 390 });
        await open('Mixed', '3d');
        return;
    }
    if (subject === 'preview' || subject === 'package') {
        const packed = subject === 'package';
        const dir = process.argv[4];
        if (!packed)
            await photo('reopened-camera', 'scene_capture', { camera: 'Main Camera', width: 432, height: 768 });
        const s = await call(
            'preview_start',
            packed
                ? { mode: 'debug', dir, mobile: true, width: 390, height: 844 }
                : { mode: 'creator', width: 840, height: 1330, adapter: true }
        );
        const sessionId = s.sessionId;
        const run = (name, args = {}) => call(name, { sessionId, ...args });
        try {
            console.log('session', s);
            const check = await run('debug_capabilities');
            console.log('connected', check.connected);
            assert.ok(check.connected);
            const first = await run('debug_query', { name: 'state' });
            console.log('initial', first);
            await photo(subject + '-idle', 'preview_capture', { sessionId, maxW: 430 });
            await run('preview_input', {
                space: 'normalized',
                steps: [{ type: packed ? 'tap' : 'click', x: 0.5, y: 0.825 }],
            });
            await run('preview_wait', {
                condition: 'query',
                name: 'state',
                path: 'clip',
                equals: 'Run',
                timeoutMs: 4000,
            });
            await photo(subject + '-run', 'preview_capture', { sessionId, maxW: 430 });
            const metrics = await run('preview_metrics', { durationMs: 420 });
            console.log('metrics', metrics);
            const logs = await run('console_logs', { limit: 10, level: 'error' });
            console.log('errors', logs.entries);
            assert.equal(logs.entries.length, 0);
            const tree = await run('preview_tree', { depth: 2, limit: 70 });
            save(subject + '-nodes', tree);
            console.log('tree', tree.nodes.length);
            const model = tree.nodes.find((n) => n.name === 'Knight');
            assert(model);
            save(subject + '-object', await run('preview_inspect', { objectId: model.objectId }));
            console.log('toggle', await run('debug_action', { name: 'toggle', requestId: 'demo-toggle' }));
            const replay = await run('debug_action', { name: 'toggle', requestId: 'demo-toggle' });
            assert(replay.replayed);
            await assert.rejects(run('debug_action', { name: 'unsupported' }));
        } finally {
            await run('preview_stop');
        }
        await assert.rejects(run('debug_capabilities'));
        return;
    }
    if (subject === 'build') {
        const { buildId } = await call('build_web_mobile', { mode: 'both', scene: 'db://assets/Mixed.scene' });
        console.log(buildId);
        let progress;
        for (let i = 0; i < 160; i++) {
            const b = await call('build_status', { buildId });
            if (progress !== b.progress) console.log(b.phase, b.progress);
            progress = b.progress;
            save('last-build', b);
            if (b.status === 'failed' || b.status === 'interrupted') throw Error(b.error || b.status);
            if (b.status === 'complete') break;
            await new Promise((r) => setTimeout(r, 1600));
        }
        const result = await call('build_verify', { buildId, runtime: true });
        console.log(result);
        save('build-verified', result);
        return;
    }
    throw Error('Unknown test');
}
main()
    .catch((err) => {
        console.error(err);
        process.exitCode = 1;
    })
    .finally(() => client.close());
