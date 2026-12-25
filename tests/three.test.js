'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { frame, alignOffsets, corners, union } = require('../dist/three-math');
const { sceneCommand, disposeThree } = require('../dist/three-scene');
const { threeOps, sceneCapture3D } = require('../dist/three-ops');
const { inspectAsset } = require('../dist/three-model');

const v = (x = 0, y = 0, z = 0) => ({ x, y, z });
const unit = v(1, 1, 1),
    identity = { ...v(), w: 1 };
const box = (lo, hi) => union(corners(lo, hi));

// A small deterministic affine fixture: a 90 degree parent rotation and scale
// 2,3,1. Coordinates are intentionally not symmetric around the mesh origin.
function fixture() {
    class MeshRenderer {}
    class Skin extends MeshRenderer {}
    class Animation {}
    class Camera {}
    class Vec3 {
        constructor(x = 0, y = 0, z = 0) {
            Object.assign(this, v(x, y, z));
        }
        static transformMat4(out, p, m) {
            return m.apply(p);
        }
        static transformQuat(out, p) {
            return p;
        }
        static subtract(out, a, b) {
            return v(a.x - b.x, a.y - b.y, a.z - b.z);
        }
        static add(out, a, b) {
            return v(a.x + b.x, a.y + b.y, a.z + b.z);
        }
    }
    class Mat4 {
        static determinant(m) {
            return m.det;
        }
        static invert(out, m) {
            return { apply: m.inv };
        }
    }
    const scene = { uuid: 'scene', name: 'Room', children: [], worldMatrix: { det: 1, inv: (p) => p } };
    function node(parent, name, uuid) {
        const n = {
            parent,
            name,
            uuid,
            children: [],
            components: [],
            position: v(),
            worldPosition: v(),
            rotation: identity,
            worldRotation: identity,
            eulerAngles: v(),
            worldScale: unit,
            scale: unit,
            worldMatrix: { det: 1, apply: (p) => p, inv: (p) => p },
            getComponents(cls) {
                return this.components.filter((r) => r instanceof cls);
            },
            getComponentsInChildren(cls) {
                return [
                    ...this.getComponents(cls),
                    ...this.children.flatMap((child) => child.getComponentsInChildren(cls)),
                ];
            },
        };
        parent.children.push(n);
        return n;
    }
    const group = node(scene, 'Root', 'grp');
    const a = node(group, 'A', 'a');
    const b = node(group, 'B', 'b');
    group.worldMatrix = {
        det: 6,
        apply: (p) => v(9 - 3 * p.y, 12 + 2 * p.x, p.z),
        inv: (p) => v((p.y - 12) / 2, (9 - p.x) / 3, p.z),
    };
    a.worldMatrix = group.worldMatrix;
    a.worldPosition = group.worldMatrix.apply(v());
    const mesh = Object.assign(new MeshRenderer(), {
        node: a,
        enabledInHierarchy: true,
        uuid: 'renderer',
        mesh: { minPosition: v(1, -1, -1), maxPosition: v(3, 1, 1) },
    });
    a.components.push(mesh);
    class Quat {
        static invert() {
            return identity;
        }
    }
    const cc = {
        MeshRenderer,
        Animation,
        Camera,
        SkinnedMeshRenderer: Skin,
        Vec3,
        Mat4,
        Quat,
        director: { getScene: () => scene, getTotalFrames: () => 117 },
    };
    return { cc, scene, group, a, b, mesh };
}

test('3D registry contains all eight operations and legacy scene.capture', () => {
    assert.deepEqual(threeOps.map((o) => o.name).sort(), [
        'animation.preview',
        'camera.frameTarget',
        'material.inspect',
        'model.inspect',
        'node.align',
        'node.getBounds',
        'node.setTransform',
        'node.snapGround',
    ]);
    assert.equal(sceneCapture3D.name, 'scene.capture');
});
test('align uses unequal widths and ordered gaps; clips are fitted in camera axes', () => {
    const boxes = [box(v(3), v(5)), box(v(11), v(16)), box(v(25), v(29))];
    assert.deepEqual(alignOffsets(boxes, 'x', 'min'), [0, -8, -22]);
    assert.deepEqual(alignOffsets(boxes, 'x', 'distribute', 2), [0, -4, -11]);
    const points = corners(v(-2, -1, -1), v(2, 1, 1));
    const portrait = frame(points, 0.5, 0.1, 90, 0, false);
    assert.ok(Math.abs(portrait.distance - 6) < 1e-5);
    assert.ok(Math.abs(portrait.occupancy - 0.8) < 1e-5);
    assert.ok(portrait.near < 5 && portrait.far > 7);
    assert.equal(frame(points, 0.5, 0.1, 90, 1, true).orthoHeight, 5);
    assert.throws(() => frame(points, 0.5, 0.5, 90, 1, false));
});
test('rotated nonuniform parent: local and world boxes, ground offset and no-op reset', async () => {
    const { cc, group, a } = fixture();
    const world = await sceneCommand(cc, 'node.getBounds', { node: 'Room/Root/A' });
    assert.deepEqual(world.min, v(6, 14, -1));
    assert.deepEqual(world.max, v(12, 18, 1));
    assert.equal(world.sampleFrame, 117);
    assert.deepEqual(
        (await sceneCommand(cc, 'node.getBounds', { node: 'grp', space: 'local' })).min,
        v(1, -1, -1)
    );
    const snap = await sceneCommand(cc, 'node.snapGround', { node: 'a', groundY: 2, offset: 1 });
    assert.equal(snap.ground, 3);
    assert.deepEqual(snap.changes[0].value, v(-5.5, 0, 0));
    assert.deepEqual(a.position, v());
    assert.equal((await sceneCommand(cc, 'node.snapGround', { node: 'a', groundY: 14 })).changes.length, 0);
    group.worldMatrix.det = 0;
    await assert.rejects(sceneCommand(cc, 'node.snapGround', { node: 'a' }), /不可逆/);
});
test('refuse incomplete pose, ambiguous paths and simultaneous ancestor alignment', async () => {
    const { cc, group, a, b } = fixture();
    const skin = Object.assign(new cc.SkinnedMeshRenderer(), { node: b, uuid: 'skin', model: null });
    b.components.push(skin);
    const bounds = await sceneCommand(cc, 'node.getBounds', { node: 'grp' });
    assert.equal(bounds.ready, false);
    assert.equal(bounds.missing[0].reason, 'pose-not-ready');
    await assert.rejects(sceneCommand(cc, 'node.snapGround', { node: 'grp' }), /未就绪/);
    await assert.rejects(sceneCommand(cc, 'node.align', { nodes: [group.uuid, a.uuid] }), /祖先/);
    b.name = 'A';
    await assert.rejects(sceneCommand(cc, 'node.getBounds', { node: 'Root/A' }), /不唯一/);
});
test('camera target fit does not mutate transform during planning', async () => {
    const { cc, scene, a, b } = fixture();
    const camera = Object.assign(new cc.Camera(), {
        uuid: 'lens',
        node: b,
        fovAxis: 0,
        fov: 60,
        near: 50,
        far: 5,
        projection: 1,
    });
    b.components.push(camera);
    const fit = await sceneCommand(cc, 'camera.frameTarget', { node: a.uuid, camera: 'lens', aspect: 1 });
    assert.ok(Math.abs(fit.fit.occupancy - 0.8) < 1e-5);
    assert.deepEqual(b.position, v());
    assert.deepEqual(
        fit.changes.map((c) => c.path),
        ['position', 'components.0.far', 'components.0.near']
    );
    const pre = await sceneCommand(cc, 'before', fit);
    assert.equal(pre.verified, true);
    b.parent = scene;
    assert.equal((await sceneCommand(cc, 'before', fit)).verified, false);
});
test('material inspection never instantiates a material', async () => {
    const { cc, scene, mesh } = fixture();
    const shared = {
        name: 'stone',
        uuid: 'base',
        passes: [{ properties: { roughness: {} } }],
        getProperty: () => 0.4,
    };
    scene.getComponentsInChildren = () => [mesh];
    mesh.sharedMaterials = [shared];
    mesh.getSharedMaterial = () => shared;
    mesh.getRenderMaterial = () => shared;
    Object.defineProperty(mesh, 'material', {
        get() {
            throw new Error('must not create a material instance');
        },
    });
    const out = await sceneCommand(cc, 'material.inspect', { node: 'a' });
    assert.equal(out.materials[0].properties[0].roughness, 0.4);
    assert.equal(out.renderers[0].slots[0].instance, false);
});
test('transform dry-run sends no edits and verifies actual values on commit', async (t) => {
    const { cc, a } = fixture();
    const old = global.Editor;
    t.after(() => (global.Editor = old));
    let writes = 0,
        ignore = false;
    global.Editor = {
        Message: {
            async request(channel, method, args) {
                assert.equal(channel, 'scene');
                if (method === 'execute-scene-script')
                    return { ok: true, data: await sceneCommand(cc, ...args.args) };
                assert.equal(method, 'set-property');
                writes++;
                if (!ignore) a.position = args.dump.value;
                return true;
            },
        },
    };
    const op = threeOps.find((o) => o.name === 'node.setTransform');
    assert.equal((await op.run({ node: 'a', position: v(2), dryRun: true })).applied, false);
    assert.equal(writes, 0);
    assert.equal((await op.run({ node: 'a', position: v(2) })).verified, true);
    assert.equal(writes, 1);
    ignore = true;
    await assert.rejects(
        op.run({ node: 'a', position: v(3) }),
        (e) => e.data.submitted.length === 1 && e.data.verified === false
    );
});
test('camera capture needs no Canvas; GPU failure releases target and listeners', async () => {
    const { cc, b } = fixture();
    const prev = {};
    const targets = [];
    let listener,
        freed = false;
    const camera = Object.assign(new cc.Camera(), {
        uuid: 'lens',
        node: b,
        enabledInHierarchy: true,
        targetTexture: prev,
        camera: {
            update(force) {
                assert.equal(force, true);
                targets.push(camera.targetTexture);
            },
        },
    });
    b.components.push(camera);
    cc.RenderTexture = class {
        reset() {}
        readPixels() {
            throw new Error('gpu');
        }
        destroy() {
            freed = true;
        }
    };
    cc.Director = { EVENT_AFTER_DRAW: 'after' };
    cc.director.on = (_, cb) => (listener = cb);
    cc.director.off = () => (listener = null);
    cc.game = {
        step() {
            if (listener) {
                listener();
                listener();
            }
        },
    };
    await assert.rejects(sceneCommand(cc, 'scene.capture', { camera: 'lens' }), /gpu/);
    assert.equal(listener, null);
    assert.equal(camera.targetTexture, prev);
    assert.equal(freed, true);
    assert.ok(targets.length >= 3, 'refresh camera after binding, before frame, and on restore');
    assert.notEqual(targets[0], prev);
    assert.equal(targets[targets.length - 1], prev);
});
test('animation sample and pause use a disposable model clone', async () => {
    const { cc, group, a } = fixture();
    const clip = {
        name: 'Run',
        duration: 2,
        createEvaluator() {
            return {
                evaluate(t) {
                    time = t;
                },
            };
        },
    };
    let time,
        removed = false;
    a.components.push(Object.assign(new cc.Animation(), { clips: [clip] }));
    cc.Object = { Flags: { DontSave: 8, EditorOnly: 16, HideInHierarchy: 1024 } };
    cc.isValid = () => true;
    cc.instantiate = () => ({
        uuid: 'clone',
        isValid: true,
        worldPosition: v(),
        removeFromParent() {
            removed = true;
        },
        destroy() {},
        setWorldPosition() {},
        getComponentsInChildren: () => [
            {
                getState() {
                    throw new Error('direct evaluator expected');
                },
            },
        ],
    });
    group.addChild = () => {};
    try {
        const result = await sceneCommand(cc, 'animation.preview', {
            node: 'a',
            action: 'sample',
            clip: 'Run',
            time: 0.66,
        });
        assert.equal(result.previewNode, 'clone');
        assert.equal(time, 0.66);
        assert.equal(
            (await sceneCommand(cc, 'animation.preview', { node: 'a', action: 'pause' })).playing,
            false
        );
        const resumed = await sceneCommand(cc, 'animation.preview', { node: 'a', action: 'play', clip: 'Run' });
        assert.equal(resumed.time, 0.66);
        assert.equal(resumed.playing, true);
        await sceneCommand(cc, 'animation.preview', { node: 'a', action: 'stop' });
        assert.equal(removed, true);
        assert.deepEqual(a.position, v());
    } finally {
        disposeThree();
    }
});
test('model inspect reads GLB metadata and explicit attachments, without instantiation', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cocos-mcp-three-'));
    const old = global.Editor;
    const file = path.join(tmp, 'assets', 'sample.glb');
    t.after(() => {
        global.Editor = old;
        fs.rmSync(file, { force: true });
        fs.rmdirSync(path.dirname(file));
        fs.rmdirSync(tmp);
    });
    fs.mkdirSync(path.dirname(file));
    const raw = Buffer.from(
        JSON.stringify({
            asset: { version: '2.0' },
            nodes: [{ name: 'arm', children: [1] }, { name: 'socket' }],
            skins: [{ joints: [0] }],
            animations: [{ name: 'Run' }],
            meshes: [{ primitives: [{ indices: 0 }] }],
            accessors: [{ count: 6 }],
        })
    );
    const header = Buffer.alloc(20);
    header.write('glTF');
    header.writeUInt32LE(2, 4);
    header.writeUInt32LE(20 + raw.length, 8);
    header.writeUInt32LE(raw.length, 12);
    header.write('JSON', 16);
    fs.writeFileSync(file, Buffer.concat([header, raw]));
    global.Editor = {
        Project: { path: tmp },
        Message: {
            request: async (_, kind, url) =>
                kind === 'query-asset-info'
                    ? { url }
                    : { subMetas: { test: { uuid: 'p', importer: 'gltf-scene' } } },
        },
    };
    const result = await inspectAsset('db://assets/sample.glb');
    assert.equal(result.prefabUuid, 'p');
    assert.equal(result.meshes[0].triangles, 2);
    assert.equal(result.attachments[0].node, 'socket');
    assert.equal(result.animations[0].name, 'Run');
    await assert.rejects(inspectAsset('db://assets/../other.glb'));
});
