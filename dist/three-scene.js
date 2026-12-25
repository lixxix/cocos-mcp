"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.threeMethods = void 0;
exports.disposeThree = disposeThree;
exports.sceneCommand = sceneCommand;
const path_1 = require("path");
const three_math_1 = require("./three-math");
let engine;
function ccEngine() {
    if (!engine) {
        const dir = (0, path_1.join)(Editor.App.path, 'node_modules');
        if (module.paths && !module.paths.includes(dir))
            module.paths.push(dir);
        engine = require('cc');
    }
    return engine;
}
function walk(n, visitor) {
    visitor(n);
    for (const child of n.children || [])
        walk(child, visitor);
}
function nodePath(n) {
    const path = [];
    for (let x = n; x === null || x === void 0 ? void 0 : x.parent; x = x.parent)
        path.unshift(x.name);
    return path.join('/');
}
function resolveNode(scene, id, allowComponent = false) {
    if (typeof id !== 'string' || !id.trim())
        throw new Error('需要节点 UUID 或完整路径');
    const p = id.trim().replace(/^\/+|\/+$/g, '');
    const paths = [];
    let exact;
    walk(scene, (n) => {
        var _a;
        if (n.uuid === id || (allowComponent && ((_a = n.components) === null || _a === void 0 ? void 0 : _a.some((c) => c.uuid === id))))
            exact = n;
        else if (n !== scene && (nodePath(n) === p || scene.name + '/' + nodePath(n) === p))
            paths.push(n);
    });
    if (!exact && paths.length > 1)
        throw new Error('同名路径不唯一，请用 UUID：' + id);
    const found = exact || paths[0];
    if (!found || found === scene)
        throw new Error('找不到目标节点：' + id);
    return found;
}
function cameraOf(cc, scene, id) {
    const node = resolveNode(scene, id, true);
    const comps = node.getComponents(cc.Camera);
    const cam = comps.find((c) => c.uuid === id) || (comps.length === 1 ? comps[0] : null);
    if (!cam)
        throw new Error('未找到唯一的相机组件');
    return cam;
}
function inverse(cc, n) {
    const matrix = n.worldMatrix;
    const det = cc.Mat4.determinant(matrix);
    if (!Number.isFinite(det) || Math.abs(det) < 1e-12)
        throw new Error('不可逆的节点变换：' + nodePath(n));
    return cc.Mat4.invert(new cc.Mat4(), matrix);
}
function point(cc, p, m) {
    return (0, three_math_1.xyz)(cc.Vec3.transformMat4(new cc.Vec3(), p, m));
}
function cornersOfAabb(box) {
    const c = box.center, e = box.halfExtents;
    if (!c || !e || three_math_1.axes.some((k) => !Number.isFinite(c[k]) || !Number.isFinite(e[k]) || e[k] < 0))
        return [];
    return (0, three_math_1.corners)({ x: c.x - e.x, y: c.y - e.y, z: c.z - e.z }, { x: c.x + e.x, y: c.y + e.y, z: c.z + e.z });
}
function renderers(cc, node, p) {
    return (p.recursive === false
        ? node.getComponents(cc.MeshRenderer)
        : node.getComponentsInChildren(cc.MeshRenderer)).filter((r) => p.includeInactive === true || r.enabledInHierarchy !== false);
}
function getBounds(cc, node, p, strict = false) {
    var _a, _b, _c, _d;
    const space = p.space || 'world';
    if (!['world', 'local'].includes(space))
        throw new Error('space 必须是 world 或 local');
    const inv = space === 'local' ? inverse(cc, node) : null;
    const sampleFrame = (_c = (_b = (_a = cc.director).getTotalFrames) === null || _b === void 0 ? void 0 : _b.call(_a)) !== null && _c !== void 0 ? _c : null;
    const points = [], sources = [], missing = [];
    for (const renderer of renderers(cc, node, p)) {
        const model = renderer.model, mesh = renderer.mesh;
        const skinned = !!(cc.SkinnedMeshRenderer && renderer instanceof cc.SkinnedMeshRenderer);
        const id = { node: renderer.node.uuid, path: nodePath(renderer.node), renderer: renderer.uuid, skinned };
        let pts = [], source = '';
        if (skinned) {
            // Animated model bounds are pose-specific. Never use the bind mesh as a substitute.
            if (model && renderer.enabledInHierarchy !== false) {
                try {
                    (_d = model.updateTransform) === null || _d === void 0 ? void 0 : _d.call(model, sampleFrame !== null && sampleFrame !== void 0 ? sampleFrame : 0);
                    pts = model.worldBounds ? cornersOfAabb(model.worldBounds) : [];
                    source = inv ? 'pose-world-aabb-projected' : 'pose-world-aabb';
                }
                catch (_e) {
                    pts = [];
                }
            }
        }
        else {
            const min = mesh === null || mesh === void 0 ? void 0 : mesh.minPosition, max = mesh === null || mesh === void 0 ? void 0 : mesh.maxPosition;
            let raw = [];
            if (min && max) {
                raw = (0, three_math_1.corners)(min, max);
                source = 'mesh';
            }
            else if (model === null || model === void 0 ? void 0 : model.modelBounds) {
                raw = cornersOfAabb(model.modelBounds);
                source = 'model';
            }
            // Transform the original eight corners. Transforming the world AABB back to
            // local space would inflate the result under rotated parents.
            if (raw.length)
                pts = raw.map((v) => point(cc, v, renderer.node.worldMatrix));
        }
        if (!pts.length) {
            missing.push(Object.assign(Object.assign({}, id), { reason: skinned ? 'pose-not-ready' : 'mesh-not-ready' }));
            continue;
        }
        if (inv)
            pts = pts.map((v) => point(cc, v, inv));
        points.push(...pts);
        sources.push(Object.assign(Object.assign({}, id), { source }));
    }
    const ready = !!points.length && !missing.length;
    if (strict && !ready)
        throw new Error('包围盒未就绪，取消写入：' + nodePath(node) + ' ' + JSON.stringify(missing.slice(0, 5)));
    return Object.assign({ node: node.uuid, path: nodePath(node), space, pose: 'current', sampleFrame,
        ready,
        sources,
        missing, reason: ready ? null : missing.length ? 'incomplete' : 'no-renderers' }, (points.length ? (0, three_math_1.union)(points) : {}));
}
const q4 = (v) => (Object.assign(Object.assign({}, (0, three_math_1.xyz)(v)), { w: v.w }));
function pose(node) {
    var _a;
    return {
        uuid: node.uuid,
        parent: ((_a = node.parent) === null || _a === void 0 ? void 0 : _a.uuid) || null,
        position: (0, three_math_1.xyz)(node.position),
        rotation: (0, three_math_1.xyz)(node.eulerAngles),
        quaternion: q4(node.rotation),
        scale: (0, three_math_1.xyz)(node.scale),
        worldPosition: (0, three_math_1.xyz)(node.worldPosition),
        worldRotation: q4(node.worldRotation),
        worldScale: (0, three_math_1.xyz)(node.worldScale),
    };
}
function near(a, b) {
    return typeof a === 'number'
        ? typeof b === 'number' && (0, three_math_1.close)(a, b)
        : !!a && !!b && three_math_1.axes.every((k) => typeof b[k] === 'number' && (0, three_math_1.close)(a[k], b[k]));
}
function sameRotation(a, b) {
    const dot = a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w;
    const sign = dot < 0 ? -1 : 1;
    return ['x', 'y', 'z', 'w'].every((k) => (0, three_math_1.close)(a[k], sign * b[k]));
}
function parentPoint(cc, n, desired) {
    return n.parent ? point(cc, desired, inverse(cc, n.parent)) : desired;
}
function write(n, path, before, value) {
    return { uuid: n.uuid, path, type: typeof value === 'number' ? 'Number' : 'cc.Vec3', before, value };
}
function translate(cc, n, world) {
    return write(n, 'position', (0, three_math_1.xyz)(n.position), (0, three_math_1.vec)(parentPoint(cc, n, world), 'localPosition'));
}
function transformPlan(cc, n, p) {
    var _a;
    const { Vec3, Quat, Mat4 } = cc;
    if (!['world', 'local'].includes((_a = p.space) !== null && _a !== void 0 ? _a : 'local'))
        throw new Error('space 需要 local 或 world');
    const world = p.space === 'world';
    if (p.quaternion !== undefined && p.rotation !== undefined)
        throw new Error('欧拉角和四元数不能同时指定');
    const changes = [];
    const before = pose(n);
    let q, scale;
    if (p.rotation !== undefined) {
        const e = (0, three_math_1.vec)(p.rotation, 'rotation');
        q = Quat.fromEuler(new Quat(), e.x, e.y, e.z);
    }
    else if (p.quaternion !== undefined) {
        const v = (0, three_math_1.vec)(p.quaternion, 'quaternion'), w = (0, three_math_1.finite)(p.quaternion.w, 'quaternion.w');
        if (Math.hypot(v.x, v.y, v.z, w) < 1e-8)
            throw new Error('零四元数无效');
        q = Quat.normalize(new Quat(), new Quat(v.x, v.y, v.z, w));
    }
    if (p.position !== undefined) {
        const pos = (0, three_math_1.vec)(p.position, 'position');
        changes.push(world ? translate(cc, n, pos) : write(n, 'position', before.position, pos));
    }
    if (p.scale !== undefined)
        scale = (0, three_math_1.vec)(p.scale, 'scale');
    const goal = {};
    if (q)
        goal[world ? 'worldRotation' : 'quaternion'] = q4(q);
    if (scale)
        goal[world ? 'worldScale' : 'scale'] = scale;
    if (p.position !== undefined)
        goal[world ? 'worldPosition' : 'position'] = (0, three_math_1.xyz)(p.position);
    if (world && n.parent && (scale || q)) {
        const parentInverse = inverse(cc, n.parent);
        const localRot = q
            ? Quat.multiply(new Quat(), Quat.invert(new Quat(), n.parent.worldRotation), q)
            : n.rotation;
        if (scale) {
            // A rotated child under a nonuniform parent can require a shear. Creator
            // only persists TRS: reject an unrepresentable request before changing it.
            if (three_math_1.axes.some((k) => scale[k] <= 0))
                throw new Error('世界缩放需要正数。镜像或零缩放请显式用局部空间。');
            const m = Mat4.fromRTS(new Mat4(), q || n.worldRotation, new Vec3(), scale);
            const local = Mat4.multiply(new Mat4(), parentInverse, m);
            const s = new Vec3(), tr = new Vec3();
            Mat4.toRTS(local, null, tr, s);
            const reconstructed = Mat4.fromRTS(new Mat4(), localRot, tr, s);
            if (!Mat4.equals(reconstructed, local, 1e-5))
                throw new Error('父级缩放导致剪切或镜像，目标世界变换无法无损表达');
            scale = (0, three_math_1.vec)(s, 'localScale');
        }
        if (q)
            q = localRot;
    }
    if (q) {
        const e = Quat.toEuler(new Vec3(), q);
        if (!sameRotation(Quat.fromEuler(new Quat(), e.x, e.y, e.z), q))
            throw new Error('当前欧拉角转换存在精度损失，取消写入');
        changes.push(write(n, 'eulerAngles', before.rotation, (0, three_math_1.vec)(e, 'rotation')));
    }
    if (scale)
        changes.push(write(n, 'scale', before.scale, scale));
    if (!changes.length)
        throw new Error('至少指定 position、rotation、quaternion、scale 之一');
    return { changes, targets: [{ before, goal }] };
}
function plan(cc, scene, op, p) {
    var _a, _b, _c, _d, _e, _f, _g, _h, _j;
    if (op === 'node.setTransform')
        return transformPlan(cc, resolveNode(scene, p.node), p);
    const bounds = (node) => getBounds(cc, node, Object.assign(Object.assign({}, p), { space: 'world' }), true);
    const changes = [], targets = [];
    function shift(n, axis, distance) {
        const world = (0, three_math_1.xyz)(n.worldPosition);
        world[axis] += distance;
        changes.push(translate(cc, n, world));
        targets.push({ before: pose(n), goal: { worldPosition: world } });
    }
    if (op === 'node.snapGround') {
        const n = resolveNode(scene, p.node), b = bounds(n);
        const ground = (0, three_math_1.finite)((_a = p.groundY) !== null && _a !== void 0 ? _a : 0, 'groundY') + (0, three_math_1.finite)((_b = p.offset) !== null && _b !== void 0 ? _b : 0, 'offset');
        shift(n, 'y', ground - b.min.y);
        return { changes, targets, ground, previousBottom: b.min.y };
    }
    if (op === 'node.align') {
        if (!Array.isArray(p.nodes) || p.nodes.length < 2 || p.nodes.length > 128)
            throw new Error('nodes 需要 2 到 128 个目标');
        const ns = p.nodes.map((id) => resolveNode(scene, id));
        const set = new Set(ns);
        if (ns.length !== set.size)
            throw new Error('排列目标重复');
        for (const n of ns)
            for (let x = n.parent; x; x = x.parent)
                if (set.has(x))
                    throw new Error('不能同时排列祖先和后代');
        const offsets = (0, three_math_1.alignOffsets)(ns.map(bounds), (_c = p.axis) !== null && _c !== void 0 ? _c : 'x', (_d = p.mode) !== null && _d !== void 0 ? _d : 'center', (_e = p.gap) !== null && _e !== void 0 ? _e : 0);
        ns.forEach((n, i) => { var _a; return shift(n, (_a = p.axis) !== null && _a !== void 0 ? _a : 'x', offsets[i]); });
        return { changes, targets, offsets };
    }
    if (op !== 'camera.frameTarget')
        throw new Error('未知 3D 操作');
    const cam = cameraOf(cc, scene, p.camera), n = cam.node, target = resolveNode(scene, p.node);
    for (let x = target; x; x = x.parent)
        if (x === n)
            throw new Error('相机不能取景其自身或其子节点');
    const b = bounds(target), rot = n.worldRotation, inv = cc.Quat.invert(new cc.Quat(), rot);
    const local = (0, three_math_1.corners)(b.min, b.max).map((v) => cc.Vec3.transformQuat(new cc.Vec3(), cc.Vec3.subtract(new cc.Vec3(), v, b.center), inv));
    const aspect = (_h = (_f = p.aspect) !== null && _f !== void 0 ? _f : (_g = cam.camera) === null || _g === void 0 ? void 0 : _g.aspect) !== null && _h !== void 0 ? _h : 16 / 9;
    const fit = (0, three_math_1.frame)(local, aspect, (_j = p.padding) !== null && _j !== void 0 ? _j : 0.1, cam.fov, cam.fovAxis, cam.projection === 0);
    const v = cc.Vec3.transformQuat(new cc.Vec3(), new cc.Vec3(0, 0, fit.distance), rot);
    const worldPosition = (0, three_math_1.xyz)(cc.Vec3.add(v, v, b.center));
    targets.push({ before: pose(n), goal: { worldPosition } });
    changes.push(translate(cc, n, worldPosition));
    const idx = n.components.indexOf(cam);
    if (idx < 0)
        throw new Error('相机已失效');
    const update = (k, value) => changes.push(write(n, 'components.' + idx + '.' + k, cam[k], value));
    if (fit.orthoHeight !== null)
        update('orthoHeight', fit.orthoHeight);
    if (cam.far < fit.far)
        update('far', fit.far);
    if (cam.near > fit.near)
        update('near', fit.near);
    return { changes, targets, camera: cam.uuid, target: target.uuid, fit };
}
function inspect(cc, scene, node, p, model) {
    var _a, _b, _c, _d, _e, _f, _g;
    const renderersOut = [], materials = new Map(), textures = new Map(), animations = [], sockets = [];
    const asset = (a) => { var _a, _b; return !a ? null : { uuid: a.uuid || a._uuid || null, name: a.name || '', type: ((_b = (_a = cc.js) === null || _a === void 0 ? void 0 : _a.getClassName) === null || _b === void 0 ? void 0 : _b.call(_a, a)) || '' }; };
    const identity = (a) => a.uuid || a._uuid || a;
    const serialize = (v) => {
        var _a, _b;
        if (v === undefined || v === null)
            return null;
        if (['string', 'boolean', 'number'].includes(typeof v))
            return v;
        if ((cc.TextureBase && v instanceof cc.TextureBase) || (v === null || v === void 0 ? void 0 : v.uuid) || (v === null || v === void 0 ? void 0 : v._uuid)) {
            if (Number.isFinite(v.width) && Number.isFinite(v.height))
                textures.set(identity(v), Object.assign(Object.assign({}, asset(v)), { width: v.width, height: v.height }));
            return asset(v);
        }
        if (Array.isArray(v) || ArrayBuffer.isView(v))
            return Array.from(v)
                .slice(0, 32)
                .map(serialize);
        const out = {};
        for (const k of ['x', 'y', 'z', 'w', 'r', 'g', 'b', 'a', 'width', 'height'])
            if (typeof v[k] === 'number')
                out[k] = v[k];
        return Object.keys(out).length ? out : { type: ((_b = (_a = cc.js) === null || _a === void 0 ? void 0 : _a.getClassName) === null || _b === void 0 ? void 0 : _b.call(_a, v)) || 'unknown' };
    };
    const sharing = new Map();
    for (const r of scene.getComponentsInChildren(cc.MeshRenderer)) {
        for (const m of r.sharedMaterials || [])
            if (m)
                sharing.set(m, (sharing.get(m) || 0) + 1);
    }
    for (const r of renderers(cc, node, Object.assign(Object.assign({}, p), { includeInactive: true }))) {
        if (p.renderer && p.renderer !== r.uuid)
            continue;
        const slots = [];
        const shared = r.sharedMaterials || [];
        for (let i = 0; i < shared.length; i++) {
            if (p.slot !== undefined && p.slot !== i)
                continue;
            // Accessing renderer.material(s) would allocate a local instance.
            const base = r.getSharedMaterial(i), m = r.getRenderMaterial(i);
            slots.push({
                index: i,
                shared: asset(base),
                material: asset(m),
                instance: !!m && m !== base,
                sharedSlots: sharing.get(base) || 0,
            });
            if (!m || materials.has(identity(m)))
                continue;
            const properties = (m.passes || []).map((pass, idx) => {
                const values = Object.create(null);
                for (const key of Object.keys(pass.properties || {})) {
                    try {
                        values[key] = serialize(m.getProperty(key, idx));
                    }
                    catch (_a) {
                        values[key] = { unavailable: true };
                    }
                }
                return values;
            });
            materials.set(identity(m), Object.assign(Object.assign({}, asset(m)), { effect: m.effectName, technique: m.technique, properties }));
        }
        if (p.slot !== undefined && !slots.length)
            continue;
        renderersOut.push({
            uuid: r.uuid,
            node: r.node.uuid,
            path: nodePath(r.node),
            mesh: asset(r.mesh),
            primitives: (_d = (_c = (_b = (_a = r.mesh) === null || _a === void 0 ? void 0 : _a.struct) === null || _b === void 0 ? void 0 : _b.primitives) === null || _c === void 0 ? void 0 : _c.length) !== null && _d !== void 0 ? _d : 0,
            skeleton: asset(r.skeleton),
            joints: (_f = (_e = r.skeleton) === null || _e === void 0 ? void 0 : _e.joints) === null || _f === void 0 ? void 0 : _f.slice(0, 1024),
            slots,
        });
    }
    if (!renderersOut.length && !model)
        throw new Error('没有匹配的渲染器或材质槽');
    if (model) {
        for (const a of node.getComponentsInChildren(cc.Animation)) {
            for (const c of a.clips || [])
                if (c)
                    animations.push(Object.assign(Object.assign({}, asset(c)), { node: a.node.uuid, duration: c.duration, sample: c.sample }));
            for (const s of a.sockets || [])
                sockets.push({ path: s.path, target: ((_g = s.target) === null || _g === void 0 ? void 0 : _g.uuid) || null });
        }
    }
    return Object.assign({ source: 'editor-instance', node: node.uuid, renderers: renderersOut, materials: [...materials.values()], textures: [...textures.values()] }, (model
        ? {
            animations,
            sockets,
            meshCount: renderersOut.filter((r) => r.mesh).length,
            bounds: getBounds(cc, node, p),
        }
        : {}));
}
function validatePlan(cc, scene, plan, before) {
    if (!plan || plan.scene !== scene.uuid)
        throw new Error('编辑文档已切换');
    const mismatch = [], actual = [];
    for (const target of plan.targets) {
        const n = resolveNode(scene, target.before.uuid), now = pose(n), expected = before ? target.before : target.goal;
        if (now.parent !== target.before.parent)
            mismatch.push(n.uuid + ':parent');
        for (const key of ['position', 'quaternion', 'scale', 'worldPosition', 'worldRotation', 'worldScale']) {
            if (!expected[key])
                continue;
            const eq = key === 'quaternion' || key === 'worldRotation' ? sameRotation : near;
            if (!eq(now[key], expected[key]))
                mismatch.push(n.uuid + ':' + key);
        }
        actual.push(now);
    }
    for (const w of plan.changes) {
        const m = /^components\.(\d+)\.(near|far|orthoHeight)$/.exec(w.path);
        if (!m)
            continue;
        const c = resolveNode(scene, w.uuid).components[Number(m[1])];
        if ((c === null || c === void 0 ? void 0 : c.uuid) !== plan.camera || !near(before ? w.before : w.value, c === null || c === void 0 ? void 0 : c[m[2]]))
            mismatch.push(w.uuid + ':' + w.path);
    }
    let groundError;
    if (plan.ground !== undefined && !before) {
        const n = resolveNode(scene, plan.targets[0].before.uuid);
        const box = getBounds(cc, n, plan.options, true);
        groundError = box.min.y - plan.ground;
        if (!(0, three_math_1.close)(box.min.y, plan.ground))
            mismatch.push(n.uuid + ':bottom');
    }
    return { verified: mismatch.length === 0, mismatch, actual, groundError };
}
function repaint(cc) {
    var _a, _b, _c;
    const engine = (_a = globalThis.cce) === null || _a === void 0 ? void 0 : _a.Engine;
    if (engine === null || engine === void 0 ? void 0 : engine.repaintInEditMode)
        engine.repaintInEditMode();
    else
        (_c = (_b = cc.game) === null || _b === void 0 ? void 0 : _b.step) === null || _c === void 0 ? void 0 : _c.call(_b);
}
let current;
function isLive(cc, p) {
    return p.scene === cc.director.getScene() && cc.isValid(p.original, true) && cc.isValid(p.clone, true);
}
function disposeThree() {
    var _a;
    const item = current;
    current = undefined;
    if (item === null || item === void 0 ? void 0 : item.timer)
        clearInterval(item.timer);
    if (((_a = item === null || item === void 0 ? void 0 : item.clone) === null || _a === void 0 ? void 0 : _a.isValid) !== false && (item === null || item === void 0 ? void 0 : item.clone)) {
        item.clone.active = false;
        item.clone.removeFromParent();
        item.clone.destroy();
    }
}
function sample(cc, item) {
    // A direct clip evaluator writes the clone's TRS immediately. In the editor
    // an AnimationState would enqueue a pose in a global blend buffer which
    // need not be applied on a repaint, and baked playback needs onPlay hooks.
    if (item.state.evaluate)
        item.state.evaluate(item.time);
    else {
        item.state.setTime(item.time);
        item.state.sample();
    }
    repaint(cc);
}
function preview(cc, scene, p) {
    var _a, _b, _c, _d, _e, _f, _g;
    if (current && !isLive(cc, current))
        disposeThree();
    const action = (_a = p.action) !== null && _a !== void 0 ? _a : 'sample';
    if (action === 'stop' && !current)
        return { stopped: true };
    const n = resolveNode(scene, p.node);
    if (!['stop', 'pause', 'sample', 'play', 'status'].includes(action))
        throw new Error('未知动画操作');
    if (['pause', 'stop', 'status'].includes(action)) {
        if (!current || current.original !== n)
            throw new Error('该节点没有活动预览');
        if (action === 'stop') {
            disposeThree();
            repaint(cc);
            return { node: n.uuid, stopped: true };
        }
        if (action === 'pause')
            current.playing = false;
    }
    else {
        const matches = [];
        for (const a of n.getComponentsInChildren(cc.Animation)) {
            for (const c of a.clips || [])
                if (c && (c.name === p.clip || c.uuid === p.clip))
                    matches.push({ a, c });
        }
        if (matches.length !== 1)
            throw new Error('动作不存在或不唯一，请指定动画根节点和单个 clip');
        const { a, c } = matches[0];
        if ((_b = c.containsAnyEmbeddedPlayer) === null || _b === void 0 ? void 0 : _b.call(c))
            throw new Error('带嵌入播放器的动作不允许在编辑场景采样');
        if (!Number.isFinite(c.duration) || c.duration <= 0)
            throw new Error('动画时长无效');
        const resume = action === 'play' && (current === null || current === void 0 ? void 0 : current.original) === n && (current === null || current === void 0 ? void 0 : current.name) === c.name;
        const t = (0, three_math_1.finite)((_c = p.time) !== null && _c !== void 0 ? _c : (resume ? current.time : 0), 'time');
        if (t < 0 || t > c.duration)
            throw new Error('time 必须位于动作有效时长内');
        if (!current || current.original !== n || current.name !== c.name) {
            // Only allow engine model components. This keeps cloned scripts, audio
            // players and custom editor callbacks out of the preview.
            walk(n, (v) => {
                for (const comp of v.components)
                    if (!(comp instanceof cc.MeshRenderer || comp instanceof cc.Animation))
                        throw new Error('预览要求独立模型子树（仅 MeshRenderer 和 Animation）：' + nodePath(v));
            });
            disposeThree();
            const clone = cc.instantiate(n);
            try {
                const flags = cc.CCObjectFlags || ((_d = cc.CCObject) === null || _d === void 0 ? void 0 : _d.Flags) || ((_e = cc.Object) === null || _e === void 0 ? void 0 : _e.Flags);
                if (!(flags === null || flags === void 0 ? void 0 : flags.DontSave))
                    throw new Error('无法隔离预览对象，未修改场景');
                clone.hideFlags |= flags.DontSave | flags.EditorOnly | flags.HideInHierarchy;
                clone.name = '__mcp_animation_preview__';
                const actors = n.getComponentsInChildren(cc.Animation);
                const copied = clone.getComponentsInChildren(cc.Animation);
                for (const component of copied) {
                    component.playOnLoad = false;
                    if (cc.SkeletalAnimation && component instanceof cc.SkeletalAnimation) {
                        for (const socket of component.sockets || []) {
                            if (socket.target && socket.target !== clone && !socket.target.isChildOf(clone))
                                throw new Error('挂点引用模型之外的对象，无法隔离预览');
                        }
                        component.useBakedAnimation = false;
                    }
                }
                const actor = copied[actors.indexOf(a)];
                clone.active = true;
                n.parent.addChild(clone);
                const width = ((_f = getBounds(cc, n, {}).size) === null || _f === void 0 ? void 0 : _f.x) || 1;
                const position = (0, three_math_1.xyz)(n.worldPosition);
                position.x += width * 1.2;
                clone.setWorldPosition(position.x, position.y, position.z);
                const state = ((_g = c.createEvaluator) === null || _g === void 0 ? void 0 : _g.call(c, { target: actor.node })) ||
                    actor.getState(c.name) ||
                    actor.createState(c, c.name);
                current = {
                    scene,
                    original: n,
                    clone,
                    state,
                    name: c.name,
                    time: t,
                    duration: c.duration,
                    playing: false,
                    updated: Date.now(),
                    expires: 0,
                };
                const item = current;
                item.timer = setInterval(() => {
                    try {
                        const now = Date.now();
                        if (!isLive(cc, item) || now > item.expires) {
                            disposeThree();
                            return;
                        }
                        if (item.playing) {
                            item.time = (item.time + (now - item.updated) / 1000) % item.duration;
                            sample(cc, item);
                        }
                        item.updated = now;
                    }
                    catch (_a) {
                        disposeThree();
                    }
                }, 40);
            }
            catch (e) {
                if (current)
                    disposeThree();
                else {
                    clone.removeFromParent();
                    clone.destroy();
                }
                throw e;
            }
        }
        current.time = t;
        current.playing = action === 'play';
        current.updated = Date.now();
        try {
            sample(cc, current);
        }
        catch (e) {
            disposeThree();
            throw e;
        }
    }
    const item = current;
    item.expires = Date.now() + 60000;
    return {
        node: n.uuid,
        previewNode: item.clone.uuid,
        clip: item.name,
        time: item.time,
        duration: item.duration,
        playing: item.playing,
        temporary: true,
        expiresAfterSeconds: 60,
        position: (0, three_math_1.xyz)(item.clone.worldPosition),
    };
}
const capturing = new Set();
async function capture(cc, scene, p) {
    var _a, _b, _c;
    const cam = cameraOf(cc, scene, p.camera);
    if (!cam.enabledInHierarchy)
        throw new Error('相机未激活，不能截图');
    if (capturing.has(cam.uuid))
        throw new Error('该相机已有离屏截图任务');
    const width = (0, three_math_1.finite)((_a = p.width) !== null && _a !== void 0 ? _a : 720, 'width'), height = (0, three_math_1.finite)((_b = p.height) !== null && _b !== void 0 ? _b : 1280, 'height'), maxW = (0, three_math_1.finite)((_c = p.maxW) !== null && _c !== void 0 ? _c : width, 'maxW');
    if ([width, height, maxW].some((n) => !Number.isInteger(n) || n < 1 || n > 4096) || width * height > 8388608)
        throw new Error('分辨率限制 1..4096，总计 8388608 像素以内');
    const rt = new cc.RenderTexture(), original = cam.targetTexture;
    const timers = [];
    let handler = null;
    const syncCamera = () => {
        var _a, _b, _c;
        // In edit mode the transform dirty flag may already have been consumed by
        // the Scene View. Request an unconditional view/projection refresh for this
        // specific game camera before the render texture is drawn.
        (_b = (_a = cam.node).updateWorldTransform) === null || _b === void 0 ? void 0 : _b.call(_a);
        (_c = cam.camera) === null || _c === void 0 ? void 0 : _c.update(true);
    };
    capturing.add(cam.uuid);
    try {
        rt.reset({ width, height });
        cam.targetTexture = rt;
        syncCamera();
        const pixels = await new Promise((resolve, reject) => {
            let frames = 0;
            handler = () => {
                if (++frames < 2)
                    return;
                cc.director.off(cc.Director.EVENT_AFTER_DRAW, handler);
                handler = null;
                if (cam.targetTexture !== rt || scene !== cc.director.getScene())
                    return reject(new Error('截图时相机或场景发生变化'));
                try {
                    resolve(rt.readPixels(0, 0, width, height));
                }
                catch (e) {
                    reject(e);
                }
            };
            cc.director.on(cc.Director.EVENT_AFTER_DRAW, handler);
            timers.push(setTimeout(() => reject(new Error('等待相机渲染超时')), 3500));
            const render = () => {
                try {
                    syncCamera();
                    repaint(cc);
                }
                catch (e) {
                    reject(e);
                }
            };
            for (const ms of [0, 80, 250, 650])
                timers.push(setTimeout(render, ms));
        });
        if (!pixels || pixels.length !== width * height * 4)
            throw new Error('相机像素数据长度异常');
        const full = document.createElement('canvas');
        full.width = width;
        full.height = height;
        const ctx = full.getContext('2d'), image = ctx.createImageData(width, height);
        for (let y = 0; y < height; y++) {
            const pos = (height - y - 1) * width * 4;
            image.data.set(pixels.subarray(pos, pos + width * 4), y * width * 4);
        }
        ctx.putImageData(image, 0, 0);
        const output = document.createElement('canvas');
        output.width = Math.min(width, maxW);
        output.height = Math.max(1, Math.round((height * output.width) / width));
        output.getContext('2d').drawImage(full, 0, 0, output.width, output.height);
        const base64 = output.toDataURL('image/jpeg', 0.88).split(',')[1];
        if (!base64)
            throw new Error('截图编码失败');
        return {
            ok: true,
            source: 'camera',
            camera: cam.node.name,
            cameraUuid: cam.uuid,
            view: cam.camera ? {
                position: (0, three_math_1.xyz)(cam.camera.position),
                forward: (0, three_math_1.xyz)(cam.camera.forward),
                aspect: cam.camera.aspect,
                fov: cam.fov,
                near: cam.near,
                far: cam.far,
                projection: cam.projection,
            } : null,
            canvasWidth: width,
            canvasHeight: height,
            outputWidth: output.width,
            outputHeight: output.height,
            format: 'image/jpeg',
            bytes: Math.round((base64.length * 3) / 4),
            base64,
        };
    }
    finally {
        for (const timer of timers)
            clearTimeout(timer);
        if (handler)
            cc.director.off(cc.Director.EVENT_AFTER_DRAW, handler);
        capturing.delete(cam.uuid);
        try {
            if (cam.targetTexture === rt) {
                cam.targetTexture = original;
                syncCamera();
            }
        }
        finally {
            rt.destroy();
        }
    }
}
// One scene-process entry, with fixed read, plan and verify actions only.
// Persistent writes are always dispatched by three-ops via scene/set-property.
async function sceneCommand(cc, op, p) {
    const scene = cc.director.getScene();
    if (!scene)
        throw new Error('当前场景未就绪');
    if (current && !isLive(cc, current))
        disposeThree();
    switch (op) {
        case 'node.getBounds':
            return getBounds(cc, resolveNode(scene, p.node), p);
        case 'material.inspect':
        case 'model.inspect':
            return inspect(cc, scene, resolveNode(scene, p.node), p, op === 'model.inspect');
        case 'animation.preview':
            return preview(cc, scene, p);
        case 'scene.capture':
            return capture(cc, scene, p);
        case 'before':
        case 'verify':
            return validatePlan(cc, scene, p, op === 'before');
        default: {
            const data = plan(cc, scene, op, p);
            data.changes = data.changes.filter((w) => !near(w.before, w.value));
            return Object.assign(Object.assign({}, data), { scene: scene.uuid, options: { recursive: p.recursive, includeInactive: p.includeInactive } });
        }
    }
}
exports.threeMethods = {
    async threeD(op, p) {
        try {
            return { ok: true, data: await sceneCommand(ccEngine(), op, p) };
        }
        catch (e) {
            return { ok: false, error: (e === null || e === void 0 ? void 0 : e.message) || String(e) };
        }
    },
};
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoidGhyZWUtc2NlbmUuanMiLCJzb3VyY2VSb290IjoiIiwic291cmNlcyI6WyIuLi9zb3VyY2UvdGhyZWUtc2NlbmUudHMiXSwibmFtZXMiOltdLCJtYXBwaW5ncyI6Ijs7O0FBK2FBLG9DQVNDO0FBd1BELG9DQTJCQztBQTNzQkQsK0JBQTRCO0FBQzVCLDZDQUFpSDtBQUlqSCxJQUFJLE1BQVcsQ0FBQztBQUNoQixTQUFTLFFBQVE7SUFDYixJQUFJLENBQUMsTUFBTSxFQUFFLENBQUM7UUFDVixNQUFNLEdBQUcsR0FBRyxJQUFBLFdBQUksRUFBQyxNQUFNLENBQUMsR0FBRyxDQUFDLElBQUksRUFBRSxjQUFjLENBQUMsQ0FBQztRQUNsRCxJQUFJLE1BQU0sQ0FBQyxLQUFLLElBQUksQ0FBQyxNQUFNLENBQUMsS0FBSyxDQUFDLFFBQVEsQ0FBQyxHQUFHLENBQUM7WUFBRSxNQUFNLENBQUMsS0FBSyxDQUFDLElBQUksQ0FBQyxHQUFHLENBQUMsQ0FBQztRQUN4RSxNQUFNLEdBQUcsT0FBTyxDQUFDLElBQUksQ0FBQyxDQUFDO0lBQzNCLENBQUM7SUFDRCxPQUFPLE1BQU0sQ0FBQztBQUNsQixDQUFDO0FBQ0QsU0FBUyxJQUFJLENBQUMsQ0FBTSxFQUFFLE9BQTRCO0lBQzlDLE9BQU8sQ0FBQyxDQUFDLENBQUMsQ0FBQztJQUNYLEtBQUssTUFBTSxLQUFLLElBQUksQ0FBQyxDQUFDLFFBQVEsSUFBSSxFQUFFO1FBQUUsSUFBSSxDQUFDLEtBQUssRUFBRSxPQUFPLENBQUMsQ0FBQztBQUMvRCxDQUFDO0FBQ0QsU0FBUyxRQUFRLENBQUMsQ0FBTTtJQUNwQixNQUFNLElBQUksR0FBYSxFQUFFLENBQUM7SUFDMUIsS0FBSyxJQUFJLENBQUMsR0FBRyxDQUFDLEVBQUUsQ0FBQyxhQUFELENBQUMsdUJBQUQsQ0FBQyxDQUFFLE1BQU0sRUFBRSxDQUFDLEdBQUcsQ0FBQyxDQUFDLE1BQU07UUFBRSxJQUFJLENBQUMsT0FBTyxDQUFDLENBQUMsQ0FBQyxJQUFJLENBQUMsQ0FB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QUFDLEdBQUcsQ0FBQyxFQUFFLENBQUMsR0FBRyxNQUFNLEVBQUUsQ0FBQyxFQUFFLEVBQUUsQ0FBQztZQUM5QixNQUFNLEdBQUcsR0FBRyxDQUFDLE1BQU0sR0FBRyxDQUFDLEdBQUcsQ0FBQyxDQUFDLEdBQUcsS0FBSyxHQUFHLENBQUMsQ0FBQztZQUN6QyxLQUFLLENBQUMsSUFBSSxDQUFDLEdBQUcsQ0FBQyxNQUFNLENBQUMsUUFBUSxDQUFDLEdBQUcsRUFBRSxHQUFHLEdBQUcsS0FBSyxHQUFHLENBQUMsQ0FBQyxFQUFFLENBQUMsR0FBRyxLQUFLLEdBQUcsQ0FBQyxDQUFDLENBQUM7UUFDekUsQ0FBQztRQUNELEdBQUcsQ0FBQyxZQUFZLENBQUMsS0FBSyxFQUFFLENBQUMsRUFBRSxDQUFDLENBQUMsQ0FBQztRQUM5QixNQUFNLE1BQU0sR0FBRyxRQUFRLENBQUMsYUFBYSxDQUFDLFFBQVEsQ0FBQyxDQUFDO1FBQ2hELE1BQU0sQ0FBQyxLQUFLLEdBQUcsSUFBSSxDQUFDLEdBQUcsQ0FBQyxLQUFLLEVBQUUsSUFBSSxDQUFDLENBQUM7UUFDckMsTUFBTSxDQUFDLE1BQU0sR0FBRyxJQUFJLENBQUMsR0FBRyxDQUFDLENBQUMsRUFBRSxJQUFJLENBQUMsS0FBSyxDQUFDLENBQUMsTUFBTSxHQUFHLE1BQU0sQ0FBQyxLQUFLLENBQUMsR0FBRyxLQUFLLENBQUMsQ0FBQyxDQUFDO1FBQ3pFLE1BQU0sQ0FBQyxVQUFVLENBQUMsSUFBSSxDQUFFLENBQUMsU0FBUyxDQUFDLElBQUksRUFBRSxDQUFDLEVBQUUsQ0FBQyxFQUFFLE1BQU0sQ0FBQyxLQUFLLEVBQUUsTUFBTSxDQUFDLE1BQU0sQ0FBQyxDQUFDO1FBQzVFLE1BQU0sTUFBTSxHQUFHLE1BQU0sQ0FBQyxTQUFTLENBQUMsWUFBWSxFQUFFLElBQUksQ0FBQyxDQUFDLEtBQUssQ0FBQyxHQUFHLENBQUMsQ0FBQyxDQUFDLENBQUMsQ0FBQztRQUNsRSxJQUFJLENBQUMsTUFBTTtZQUFFLE1BQU0sSUFBSSxLQUFLLENBQUMsUUFBUSxDQUFDLENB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QUksTUFBTSxDQUFDLENBQUMsQ0FBQyxFQUFFLENBQUM7UUFDekQsQ0FBQztJQUNMLENBQUM7Q0FDSixDQUFDIiwic291cmNlc0NvbnRlbnQiOlsiaW1wb3J0IHsgam9pbiB9IGZyb20gJ3BhdGgnO1xuaW1wb3J0IHsgQXhpcywgVjMsIGF4ZXMsIEJveCwgYWxpZ25PZmZzZXRzLCBjbG9zZSwgY29ybmVycywgZmluaXRlLCBmcmFtZSwgdW5pb24sIHZlYywgeHl6IH0gZnJvbSAnLi90aHJlZS1tYXRoJztcblxudHlwZSBQYXJhbXMgPSBSZWNvcmQ8c3RyaW5nLCBhbnk+O1xudHlwZSBXcml0ZSA9IHsgdXVpZDogc3RyaW5nOyBwYXRoOiBzdHJpbmc7IHR5cGU6IHN0cmluZzsgYmVmb3JlOiBWMyB8IG51bWJlcjsgdmFsdWU6IFYzIHwgbnVtYmVyIH07XG5sZXQgZW5naW5lOiBhbnk7XG5mdW5jdGlvbiBjY0VuZ2luZSgpOiBhbnkge1xuICAgIGlmICghZW5naW5lKSB7XG4gICAgICAgIGNvbnN0IGRpciA9IGpvaW4oRWRpdG9yLkFwcC5wYXRoLCAnbm9kZV9tb2R1bGVzJyk7XG4gICAgICAgIGlmIChtb2R1bGUucGF0aHMgJiYgIW1vZHVsZS5wYXRocy5pbmNsdWRlcyhkaXIpKSBtb2R1bGUucGF0aHMucHVzaChkaXIpO1xuICAgICAgICBlbmdpbmUgPSByZXF1aXJlKCdjYycpO1xuICAgIH1cbiAgICByZXR1cm4gZW5naW5lO1xufVxuZnVuY3Rpb24gd2FsayhuOiBhbnksIHZpc2l0b3I6IChub2RlOiBhbnkpID0+IHZvaWQpIHtcbiAgICB2aXNpdG9yKG4pO1xuICAgIGZvciAoY29uc3QgY2hpbGQgb2Ygbi5jaGlsZHJlbiB8fCBbXSkgd2FsayhjaGlsZCwgdmlzaXRvcik7XG59XG5mdW5jdGlvbiBub2RlUGF0aChuOiBhbnkpIHtcbiAgICBjb25zdCBwYXRoOiBzdHJpbmdbXSA9IFtdO1xuICAgIGZvciAobGV0IHggPSBuOyB4Py5wYXJlbnQ7IHggPSB4LnBhcmVudCkgcGF0aC51bnNoaWZ0KHgubmFtZSk7XG4gICAgcmV0dXJuIHBhdGguam9pbignLycpO1xufVxuZnVuY3Rpb24gcmVzb2x2ZU5vZGUoc2NlbmU6IGFueSwgaWQ6IHVua25vd24sIGFsbG93Q29tcG9uZW50ID0gZmFsc2UpOiBhbnkge1xuICAgIGlmICh0eXBlb2YgaWQgIT09ICdzdHJpbmcnIHx8ICFpZC50cmltKCkpIHRocm93IG5ldyBFcnJvcign6ZyA6KaB6IqC54K5IFVVSUQg5oiW5a6M5pW06Lev5b6EJyk7XG4gICAgY29uc3QgcCA9IGlkLnRyaW0oKS5yZXBsYWNlKC9eXFwvK3xcXC8rJC9nLCAnJyk7XG4gICAgY29uc3QgcGF0aHM6IGFueVtdID0gW107XG4gICAgbGV0IGV4YWN0OiBhbnk7XG4gICAgd2FsayhzY2VuZSwgKG4pID0+IHtcbiAgICAgICAgaWYgKG4udXVpZCA9PT0gaWQgfHwgKGFsbG93Q29tcG9uZW50ICYmIG4uY29tcG9uZW50cz8uc29tZSgoYzogYW55KSA9PiBjLnV1aWQgPT09IGlkKSkpIGV4YWN0ID0gbjtcbiAgICAgICAgZWxzZSBpZiAobiAhPT0gc2NlbmUgJiYgKG5vZGVQYXRoKG4pID09PSBwIHx8IHNjZW5lLm5hbWUgKyAnLycgKyBub2RlUGF0aChuKSA9PT0gcCkpIHBhdGhzLnB1c2gobik7XG4gICAgfSk7XG4gICAgaWYgKCFleGFjdCAmJiBwYXRocy5sZW5ndGggPiAxKSB0aHJvdyBuZXcgRXJyb3IoJ+WQjOWQjei3r+W+hOS4jeWUr+S4gO+8jOivt+eUqCBVVUlE77yaJyArIGlkKTtcbiAgICBjb25zdCBmb3VuZCA9IGV4YWN0IHx8IHBhdGhzWzBdO1xuICAgIGlmICghZm91bmQgfHwgZm91bmQgPT09IHNjZW5lKSB0aHJvdyBuZXcgRXJyb3IoJ+aJvuS4jeWIsOebruagh+iKgueCue+8micgKyBpZCk7XG4gICAgcmV0dXJuIGZvdW5kO1xufVxuZnVuY3Rpb24gY2FtZXJhT2YoY2M6IGFueSwgc2NlbmU6IGFueSwgaWQ6IHN0cmluZykge1xuICAgIGNvbnN0IG5vZGUgPSByZXNvbHZlTm9kZShzY2VuZSwgaWQsIHRydWUpO1xuICAgIGNvbnN0IGNvbXBzID0gbm9kZS5nZXRDb21wb25lbnRzKGNjLkNhbWVyYSk7XG4gICAgY29uc3QgY2FtID0gY29tcHMuZmluZCgoYzogYW55KSA9PiBjLnV1aWQgPT09IGlkKSB8fCAoY29tcHMubGVuZ3RoID09PSAxID8gY29tcHNbMF0gOiBudWxsKTtcbiAgICBpZiAoIWNhbSkgdGhyb3cgbmV3IEVycm9yKCfmnKrmib7liLDllK/kuIDnmoTnm7jmnLrnu4Tku7YnKTtcbiAgICByZXR1cm4gY2FtO1xufVxuZnVuY3Rpb24gaW52ZXJzZShjYzogYW55LCBuOiBhbnkpIHtcbiAgICBjb25zdCBtYXRyaXggPSBuLndvcmxkTWF0cml4O1xuICAgIGNvbnN0IGRldCA9IGNjLk1hdDQuZGV0ZXJtaW5hbnQobWF0cml4KTtcbiAgICBpZiAoIU51bWJlci5pc0Zpbml0ZShkZXQpIHx8IE1hdGguYWJzKGRldCkgPCAxZS0xMikgdGhyb3cgbmV3IEVycm9yKCfkuI3lj6/pgIbnmoToioLngrnlj5jmjaLvvJonICsgbm9kZVBhdGgobikpO1xuICAgIHJldHVybiBjYy5NYXQ0LmludmVydChuZXcgY2MuTWF0NCgpLCBtYXRyaXgpO1xufVxuZnVuY3Rpb24gcG9pbnQoY2M6IGFueSwgcDogVjMsIG06IGFueSkge1xuICAgIHJldHVybiB4eXooY2MuVmVjMy50cmFuc2Zvcm1NYXQ0KG5ldyBjYy5WZWMzKCksIHAsIG0pKTtcbn1cbmZ1bmN0aW9uIGNvcm5lcnNPZkFhYmIoYm94OiBhbnkpIHtcbiAgICBjb25zdCBjID0gYm94LmNlbnRlcixcbiAgICAgICAgZSA9IGJveC5oYWxmRXh0ZW50cztcbiAgICBpZiAoIWMgfHwgIWUgfHwgYXhlcy5zb21lKChrKSA9PiAhTnVtYmVyLmlzRmluaXRlKGNba10pIHx8ICFOdW1iZXIuaXNGaW5pdGUoZVtrXSkgfHwgZVtrXSA8IDApKSByZXR1cm4gW107XG4gICAgcmV0dXJuIGNvcm5lcnMoeyB4OiBjLnggLSBlLngsIHk6IGMueSAtIGUueSwgejogYy56IC0gZS56IH0sIHsgeDogYy54ICsgZS54LCB5OiBjLnkgKyBlLnksIHo6IGMueiArIGUueiB9KTtcbn1cbmZ1bmN0aW9uIHJlbmRlcmVycyhjYzogYW55LCBub2RlOiBhbnksIHA6IFBhcmFtcykge1xuICAgIHJldHVybiAoXG4gICAgICAgIHAucmVjdXJzaXZlID09PSBmYWxzZVxuICAgICAgICAgICAgPyBub2RlLmdldENvbXBvbmVudHMoY2MuTWVzaFJlbmRlcmVyKVxuICAgICAgICAgICAgOiBub2RlLmdldENvbXBvbmVudHNJbkNoaWxkcmVuKGNjLk1lc2hSZW5kZXJlcilcbiAgICApLmZpbHRlcigocjogYW55KSA9PiBwLmluY2x1ZGVJbmFjdGl2ZSA9PT0gdHJ1ZSB8fCByLmVuYWJsZWRJbkhpZXJhcmNoeSAhPT0gZmFsc2UpO1xufVxuZnVuY3Rpb24gZ2V0Qm91bmRzKGNjOiBhbnksIG5vZGU6IGFueSwgcDogUGFyYW1zLCBzdHJpY3QgPSBmYWxzZSkge1xuICAgIGNvbnN0IHNwYWNlID0gcC5zcGFjZSB8fCAnd29ybGQnO1xuICAgIGlmICghWyd3b3JsZCcsICdsb2NhbCddLmluY2x1ZGVzKHNwYWNlKSkgdGhyb3cgbmV3IEVycm9yKCdzcGFjZSDlv4XpobvmmK8gd29ybGQg5oiWIGxvY2FsJyk7XG4gICAgY29uc3QgaW52ID0gc3BhY2UgPT09ICdsb2NhbCcgPyBpbnZlcnNlKGNjLCBub2RlKSA6IG51bGw7XG4gICAgY29uc3Qgc2FtcGxlRnJhbWUgPSBjYy5kaXJlY3Rvci5nZXRUb3RhbEZyYW1lcz8uKCkgPz8gbnVsbDtcbiAgICBjb25zdCBwb2ludHM6IFYzW10gPSBbXSxcbiAgICAgICAgc291cmNlczogYW55W10gPSBbXSxcbiAgICAgICAgbWlzc2luZzogYW55W10gPSBbXTtcbiAgICBmb3IgKGNvbnN0IHJlbmRlcmVyIG9mIHJlbmRlcmVycyhjYywgbm9kZSwgcCkpIHtcbiAgICAgICAgY29uc3QgbW9kZWwgPSByZW5kZXJlci5tb2RlbCxcbiAgICAgICAgICAgIG1lc2ggPSByZW5kZXJlci5tZXNoO1xuICAgICAgICBjb25zdCBza2lubmVkID0gISEoY2MuU2tpbm5lZE1lc2hSZW5kZXJlciAmJiByZW5kZXJlciBpbnN0YW5jZW9mIGNjLlNraW5uZWRNZXNoUmVuZGVyZXIpO1xuICAgICAgICBjb25zdCBpZCA9IHsgbm9kZTogcmVuZGVyZXIubm9kZS51dWlkLCBwYXRoOiBub2RlUGF0aChyZW5kZXJlci5ub2RlKSwgcmVuZGVyZXI6IHJlbmRlcmVyLnV1aWQsIHNraW5uZWQgfTtcbiAgICAgICAgbGV0IHB0czogVjNbXSA9IFtdLFxuICAgICAgICAgICAgc291cmNlID0gJyc7XG4gICAgICAgIGlmIChza2lubmVkKSB7XG4gICAgICAgICAgICAvLyBBbmltYXRlZCBtb2RlbCBib3VuZHMgYXJlIHBvc2Utc3BlY2lmaWMuIE5ldmVyIHVzZSB0aGUgYmluZCBtZXNoIGFzIGEgc3Vic3RpdHV0ZS5cbiAgICAgICAgICAgIGlmIChtb2RlbCAmJiByZW5kZXJlci5lbmFibGVkSW5IaWVyYXJjaHkgIT09IGZhbHNlKSB7XG4gICAgICAgICAgICAgICAgdHJ5IHtcbiAgICAgICAgICAgICAgICAgICAgbW9kZWwudXBkYXRlVHJhbnNmb3JtPy4oc2FtcGxlRnJhbWUgPz8gMCk7XG4gICAgICAgICAgICAgICAgICAgIHB0cyA9IG1vZGVsLndvcmxkQm91bmRzID8gY29ybmVyc09mQWFiYihtb2RlbC53b3JsZEJvdW5kcykgOiBbXTtcbiAgICAgICAgICAgICAgICAgICAgc291cmNlID0gaW52ID8gJ3Bvc2Utd29ybGQtYWFiYi1wcm9qZWN0ZWQnIDogJ3Bvc2Utd29ybGQtYWFiYic7XG4gICAgICAgICAgICAgICAgfSBjYXRjaCB7XG4gICAgICAgICAgICAgICAgICAgIHB0cyA9IFtdO1xuICAgICAgICAgICAgICAgIH1cbiAgICAgICAgICAgIH1cbiAgICAgICAgfSBlbHNlIHtcbiAgICAgICAgICAgIGNvbnN0IG1pbiA9IG1lc2g/Lm1pblBvc2l0aW9uLFxuICAgICAgICAgICAgICAgIG1heCA9IG1lc2g/Lm1heFBvc2l0aW9uO1xuICAgICAgICAgICAgbGV0IHJhdzogVjNbXSA9IFtdO1xuICAgICAgICAgICAgaWYgKG1pbiAmJiBtYXgpIHtcbiAgICAgICAgICAgICAgICByYXcgPSBjb3JuZXJzKG1pbiwgbWF4KTtcbiAgICAgICAgICAgICAgICBzb3VyY2UgPSAnbWVzaCc7XG4gICAgICAgICAgICB9IGVsc2UgaWYgKG1vZGVsPy5tb2RlbEJvdW5kcykge1xuICAgICAgICAgICAgICAgIHJhdyA9IGNvcm5lcnNPZkFhYmIobW9kZWwubW9kZWxCb3VuZHMpO1xuICAgICAgICAgICAgICAgIHNvdXJjZSA9ICdtb2RlbCc7XG4gICAgICAgICAgICB9XG4gICAgICAgICAgICAvLyBUcmFuc2Zvcm0gdGhlIG9yaWdpbmFsIGVpZ2h0IGNvcm5lcnMuIFRyYW5zZm9ybWluZyB0aGUgd29ybGQgQUFCQiBiYWNrIHRvXG4gICAgICAgICAgICAvLyBsb2NhbCBzcGFjZSB3b3VsZCBpbmZsYXRlIHRoZSByZXN1bHQgdW5kZXIgcm90YXRlZCBwYXJlbnRzLlxuICAgICAgICAgICAgaWYgKHJhdy5sZW5ndGgpIHB0cyA9IHJhdy5tYXAoKHYpID0+IHBvaW50KGNjLCB2LCByZW5kZXJlci5ub2RlLndvcmxkTWF0cml4KSk7XG4gICAgICAgIH1cbiAgICAgICAgaWYgKCFwdHMubGVuZ3RoKSB7XG4gICAgICAgICAgICBtaXNzaW5nLnB1c2goeyAuLi5pZCwgcmVhc29uOiBza2lubmVkID8gJ3Bvc2Utbm90LXJlYWR5JyA6ICdtZXNoLW5vdC1yZWFkeScgfSk7XG4gICAgICAgICAgICBjb250aW51ZTtcbiAgICAgICAgfVxuICAgICAgICBpZiAoaW52KSBwdHMgPSBwdHMubWFwKCh2KSA9PiBwb2ludChjYywgdiwgaW52KSk7XG4gICAgICAgIHBvaW50cy5wdXNoKC4uLnB0cyk7XG4gICAgICAgIHNvdXJjZXMucHVzaCh7IC4uLmlkLCBzb3VyY2UgfSk7XG4gICAgfVxuICAgIGNvbnN0IHJlYWR5ID0gISFwb2ludHMubGVuZ3RoICYmICFtaXNzaW5nLmxlbmd0aDtcbiAgICBpZiAoc3RyaWN0ICYmICFyZWFkeSlcbiAgICAgICAgdGhyb3cgbmV3IEVycm9yKCfljIXlm7Tnm5LmnKrlsLHnu6rvvIzlj5bmtojlhpnlhaXvvJonICsgbm9kZVBhdGgobm9kZSkgKyAnICcgKyBKU09OLnN0cmluZ2lmeShtaXNzaW5nLnNsaWNlKDAsIDUpKSk7XG4gICAgcmV0dXJuIHtcbiAgICAgICAgbm9kZTogbm9kZS51dWlkLFxuICAgICAgICBwYXRoOiBub2RlUGF0aChub2RlKSxcbiAgICAgICAgc3BhY2UsXG4gICAgICAgIHBvc2U6ICdjdXJyZW50JyxcbiAgICAgICAgc2FtcGxlRnJhbWUsXG4gICAgICAgIHJlYWR5LFxuICAgICAgICBzb3VyY2VzLFxuICAgICAgICBtaXNzaW5nLFxuICAgICAgICByZWFzb246IHJlYWR5ID8gbnVsbCA6IG1pc3NpbmcubGVuZ3RoID8gJ2luY29tcGxldGUnIDogJ25vLXJlbmRlcmVycycsXG4gICAgICAgIC4uLihwb2ludHMubGVuZ3RoID8gdW5pb24ocG9pbnRzKSA6IHt9KSxcbiAgICB9O1xufVxuY29uc3QgcTQgPSAodjogYW55KSA9PiAoeyAuLi54eXoodiksIHc6IHYudyB9KTtcbmZ1bmN0aW9uIHBvc2Uobm9kZTogYW55KSB7XG4gICAgcmV0dXJuIHtcbiAgICAgICAgdXVpZDogbm9kZS51dWlkLFxuICAgICAgICBwYXJlbnQ6IG5vZGUucGFyZW50Py51dWlkIHx8IG51bGwsXG4gICAgICAgIHBvc2l0aW9uOiB4eXoobm9kZS5wb3NpdGlvbiksXG4gICAgICAgIHJvdGF0aW9uOiB4eXoobm9kZS5ldWxlckFuZ2xlcyksXG4gICAgICAgIHF1YXRlcm5pb246IHE0KG5vZGUucm90YXRpb24pLFxuICAgICAgICBzY2FsZTogeHl6KG5vZGUuc2NhbGUpLFxuICAgICAgICB3b3JsZFBvc2l0aW9uOiB4eXoobm9kZS53b3JsZFBvc2l0aW9uKSxcbiAgICAgICAgd29ybGRSb3RhdGlvbjogcTQobm9kZS53b3JsZFJvdGF0aW9uKSxcbiAgICAgICAgd29ybGRTY2FsZTogeHl6KG5vZGUud29ybGRTY2FsZSksXG4gICAgfTtcbn1cbmZ1bmN0aW9uIG5lYXIoYTogYW55LCBiOiBhbnkpIHtcbiAgICByZXR1cm4gdHlwZW9mIGEgPT09ICdudW1iZXInXG4gICAgICAgID8gdHlwZW9mIGIgPT09ICdudW1iZXInICYmIGNsb3NlKGEsIGIpXG4gICAgICAgIDogISFhICYmICEhYiAmJiBheGVzLmV2ZXJ5KChrKSA9PiB0eXBlb2YgYltrXSA9PT0gJ251bWJlcicgJiYgY2xvc2UoYVtrXSwgYltrXSkpO1xufVxuZnVuY3Rpb24gc2FtZVJvdGF0aW9uKGE6IGFueSwgYjogYW55KSB7XG4gICAgY29uc3QgZG90ID0gYS54ICogYi54ICsgYS55ICogYi55ICsgYS56ICogYi56ICsgYS53ICogYi53O1xuICAgIGNvbnN0IHNpZ24gPSBkb3QgPCAwID8gLTEgOiAxO1xuICAgIHJldHVybiBbJ3gnLCAneScsICd6JywgJ3cnXS5ldmVyeSgoaykgPT4gY2xvc2UoYVtrXSwgc2lnbiAqIGJba10pKTtcbn1cbmZ1bmN0aW9uIHBhcmVudFBvaW50KGNjOiBhbnksIG46IGFueSwgZGVzaXJlZDogVjMpIHtcbiAgICByZXR1cm4gbi5wYXJlbnQgPyBwb2ludChjYywgZGVzaXJlZCwgaW52ZXJzZShjYywgbi5wYXJlbnQpKSA6IGRlc2lyZWQ7XG59XG5mdW5jdGlvbiB3cml0ZShuOiBhbnksIHBhdGg6IHN0cmluZywgYmVmb3JlOiBhbnksIHZhbHVlOiBhbnkpOiBXcml0ZSB7XG4gICAgcmV0dXJuIHsgdXVpZDogbi51dWlkLCBwYXRoLCB0eXBlOiB0eXBlb2YgdmFsdWUgPT09ICdudW1iZXInID8gJ051bWJlcicgOiAnY2MuVmVjMycsIGJlZm9yZSwgdmFsdWUgfTtcbn1cbmZ1bmN0aW9uIHRyYW5zbGF0ZShjYzogYW55LCBuOiBhbnksIHdvcmxkOiBWMykge1xuICAgIHJldHVybiB3cml0ZShuLCAncG9zaXRpb24nLCB4eXoobi5wb3NpdGlvbiksIHZlYyhwYXJlbnRQb2ludChjYywgbiwgd29ybGQpLCAnbG9jYWxQb3NpdGlvbicpKTtcbn1cbmZ1bmN0aW9uIHRyYW5zZm9ybVBsYW4oY2M6IGFueSwgbjogYW55LCBwOiBQYXJhbXMpOiBQYXJhbXMge1xuICAgIGNvbnN0IHsgVmVjMywgUXVhdCwgTWF0NCB9ID0gY2M7XG4gICAgaWYgKCFbJ3dvcmxkJywgJ2xvY2FsJ10uaW5jbHVkZXMocC5zcGFjZSA/PyAnbG9jYWwnKSkgdGhyb3cgbmV3IEVycm9yKCdzcGFjZSDpnIDopoEgbG9jYWwg5oiWIHdvcmxkJyk7XG4gICAgY29uc3Qgd29ybGQgPSBwLnNwYWNlID09PSAnd29ybGQnO1xuICAgIGlmIChwLnF1YXRlcm5pb24gIT09IHVuZGVmaW5lZCAmJiBwLnJvdGF0aW9uICE9PSB1bmRlZmluZWQpIHRocm93IG5ldyBFcnJvcign5qyn5ouJ6KeS5ZKM5Zub5YWD5pWw5LiN6IO95ZCM5pe25oyH5a6aJyk7XG4gICAgY29uc3QgY2hhbmdlczogV3JpdGVbXSA9IFtdO1xuICAgIGNvbnN0IGJlZm9yZSA9IHBvc2Uobik7XG4gICAgbGV0IHE6IGFueSwgc2NhbGU6IGFueTtcbiAgICBpZiAocC5yb3RhdGlvbiAhPT0gdW5kZWZpbmVkKSB7XG4gICAgICAgIGNvbnN0IGUgPSB2ZWMocC5yb3RhdGlvbiwgJ3JvdGF0aW9uJyk7XG4gICAgICAgIHEgPSBRdWF0LmZyb21FdWxlcihuZXcgUXVhdCgpLCBlLngsIGUueSwgZS56KTtcbiAgICB9IGVsc2UgaWYgKHAucXVhdGVybmlvbiAhPT0gdW5kZWZpbmVkKSB7XG4gICAgICAgIGNvbnN0IHYgPSB2ZWMocC5xdWF0ZXJuaW9uLCAncXVhdGVybmlvbicpLFxuICAgICAgICAgICAgdyA9IGZpbml0ZShwLnF1YXRlcm5pb24udywgJ3F1YXRlcm5pb24udycpO1xuICAgICAgICBpZiAoTWF0aC5oeXBvdCh2LngsIHYueSwgdi56LCB3KSA8IDFlLTgpIHRocm93IG5ldyBFcnJvcign6Zu25Zub5YWD5pWw5peg5pWIJyk7XG4gICAgICAgIHEgPSBRdWF0Lm5vcm1hbGl6ZShuZXcgUXVhdCgpLCBuZXcgUXVhdCh2LngsIHYueSwgdi56LCB3KSk7XG4gICAgfVxuICAgIGlmIChwLnBvc2l0aW9uICE9PSB1bmRlZmluZWQpIHtcbiAgICAgICAgY29uc3QgcG9zID0gdmVjKHAucG9zaXRpb24sICdwb3NpdGlvbicpO1xuICAgICAgICBjaGFuZ2VzLnB1c2god29ybGQgPyB0cmFuc2xhdGUoY2MsIG4sIHBvcykgOiB3cml0ZShuLCAncG9zaXRpb24nLCBiZWZvcmUucG9zaXRpb24sIHBvcykpO1xuICAgIH1cbiAgICBpZiAocC5zY2FsZSAhPT0gdW5kZWZpbmVkKSBzY2FsZSA9IHZlYyhwLnNjYWxlLCAnc2NhbGUnKTtcbiAgICBjb25zdCBnb2FsOiBQYXJhbXMgPSB7fTtcbiAgICBpZiAocSkgZ29hbFt3b3JsZCA/ICd3b3JsZFJvdGF0aW9uJyA6ICdxdWF0ZXJuaW9uJ10gPSBxNChxKTtcbiAgICBpZiAoc2NhbGUpIGdvYWxbd29ybGQgPyAnd29ybGRTY2FsZScgOiAnc2NhbGUnXSA9IHNjYWxlO1xuICAgIGlmIChwLnBvc2l0aW9uICE9PSB1bmRlZmluZWQpIGdvYWxbd29ybGQgPyAnd29ybGRQb3NpdGlvbicgOiAncG9zaXRpb24nXSA9IHh5eihwLnBvc2l0aW9uKTtcbiAgICBpZiAod29ybGQgJiYgbi5wYXJlbnQgJiYgKHNjYWxlIHx8IHEpKSB7XG4gICAgICAgIGNvbnN0IHBhcmVudEludmVyc2UgPSBpbnZlcnNlKGNjLCBuLnBhcmVudCk7XG4gICAgICAgIGNvbnN0IGxvY2FsUm90ID0gcVxuICAgICAgICAgICAgPyBRdWF0Lm11bHRpcGx5KG5ldyBRdWF0KCksIFF1YXQuaW52ZXJ0KG5ldyBRdWF0KCksIG4ucGFyZW50LndvcmxkUm90YXRpb24pLCBxKVxuICAgICAgICAgICAgOiBuLnJvdGF0aW9uO1xuICAgICAgICBpZiAoc2NhbGUpIHtcbiAgICAgICAgICAgIC8vIEEgcm90YXRlZCBjaGlsZCB1bmRlciBhIG5vbnVuaWZvcm0gcGFyZW50IGNhbiByZXF1aXJlIGEgc2hlYXIuIENyZWF0b3JcbiAgICAgICAgICAgIC8vIG9ubHkgcGVyc2lzdHMgVFJTOiByZWplY3QgYW4gdW5yZXByZXNlbnRhYmxlIHJlcXVlc3QgYmVmb3JlIGNoYW5naW5nIGl0LlxuICAgICAgICAgICAgaWYgKGF4ZXMuc29tZSgoaykgPT4gc2NhbGVba10gPD0gMCkpXG4gICAgICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKCfkuJbnlYznvKnmlL7pnIDopoHmraPmlbDjgILplZzlg4/miJbpm7bnvKnmlL7or7fmmL7lvI/nlKjlsYDpg6jnqbrpl7TjgIInKTtcbiAgICAgICAgICAgIGNvbnN0IG0gPSBNYXQ0LmZyb21SVFMobmV3IE1hdDQoKSwgcSB8fCBuLndvcmxkUm90YXRpb24sIG5ldyBWZWMzKCksIHNjYWxlKTtcbiAgICAgICAgICAgIGNvbnN0IGxvY2FsID0gTWF0NC5tdWx0aXBseShuZXcgTWF0NCgpLCBwYXJlbnRJbnZlcnNlLCBtKTtcbiAgICAgICAgICAgIGNvbnN0IHMgPSBuZXcgVmVjMygpLFxuICAgICAgICAgICAgICAgIHRyID0gbmV3IFZlYzMoKTtcbiAgICAgICAgICAgIE1hdDQudG9SVFMobG9jYWwsIG51bGwsIHRyLCBzKTtcbiAgICAgICAgICAgIGNvbnN0IHJlY29uc3RydWN0ZWQgPSBNYXQ0LmZyb21SVFMobmV3IE1hdDQoKSwgbG9jYWxSb3QsIHRyLCBzKTtcbiAgICAgICAgICAgIGlmICghTWF0NC5lcXVhbHMocmVjb25zdHJ1Y3RlZCwgbG9jYWwsIDFlLTUpKVxuICAgICAgICAgICAgICAgIHRocm93IG5ldyBFcnJvcign54i257qn57yp5pS+5a+86Ie05Ymq5YiH5oiW6ZWc5YOP77yM55uu5qCH5LiW55WM5Y+Y5o2i5peg5rOV5peg5o2f6KGo6L6+Jyk7XG4gICAgICAgICAgICBzY2FsZSA9IHZlYyhzLCAnbG9jYWxTY2FsZScpO1xuICAgICAgICB9XG4gICAgICAgIGlmIChxKSBxID0gbG9jYWxSb3Q7XG4gICAgfVxuICAgIGlmIChxKSB7XG4gICAgICAgIGNvbnN0IGUgPSBRdWF0LnRvRXVsZXIobmV3IFZlYzMoKSwgcSk7XG4gICAgICAgIGlmICghc2FtZVJvdGF0aW9uKFF1YXQuZnJvbUV1bGVyKG5ldyBRdWF0KCksIGUueCwgZS55LCBlLnopLCBxKSlcbiAgICAgICAgICAgIHRocm93IG5ldyBFcnJvcign5b2T5YmN5qyn5ouJ6KeS6L2s5o2i5a2Y5Zyo57K+5bqm5o2f5aSx77yM5Y+W5raI5YaZ5YWlJyk7XG4gICAgICAgIGNoYW5nZXMucHVzaCh3cml0ZShuLCAnZXVsZXJBbmdsZXMnLCBiZWZvcmUucm90YXRpb24sIHZlYyhlLCAncm90YXRpb24nKSkpO1xuICAgIH1cbiAgICBpZiAoc2NhbGUpIGNoYW5nZXMucHVzaCh3cml0ZShuLCAnc2NhbGUnLCBiZWZvcmUuc2NhbGUsIHNjYWxlKSk7XG4gICAgaWYgKCFjaGFuZ2VzLmxlbmd0aCkgdGhyb3cgbmV3IEVycm9yKCfoh7PlsJHmjIflrpogcG9zaXRpb27jgIFyb3RhdGlvbuOAgXF1YXRlcm5pb27jgIFzY2FsZSDkuYvkuIAnKTtcbiAgICByZXR1cm4geyBjaGFuZ2VzLCB0YXJnZXRzOiBbeyBiZWZvcmUsIGdvYWwgfV0gfTtcbn1cbmZ1bmN0aW9uIHBsYW4oY2M6IGFueSwgc2NlbmU6IGFueSwgb3A6IHN0cmluZywgcDogUGFyYW1zKTogUGFyYW1zIHtcbiAgICBpZiAob3AgPT09ICdub2RlLnNldFRyYW5zZm9ybScpIHJldHVybiB0cmFuc2Zvcm1QbGFuKGNjLCByZXNvbHZlTm9kZShzY2VuZSwgcC5ub2RlKSwgcCk7XG4gICAgY29uc3QgYm91bmRzID0gKG5vZGU6IGFueSk6IEJveCA9PiBnZXRCb3VuZHMoY2MsIG5vZGUsIHsgLi4ucCwgc3BhY2U6ICd3b3JsZCcgfSwgdHJ1ZSkgYXMgQm94O1xuICAgIGNvbnN0IGNoYW5nZXM6IFdyaXRlW10gPSBbXSxcbiAgICAgICAgdGFyZ2V0czogYW55W10gPSBbXTtcbiAgICBmdW5jdGlvbiBzaGlmdChuOiBhbnksIGF4aXM6IEF4aXMsIGRpc3RhbmNlOiBudW1iZXIpIHtcbiAgICAgICAgY29uc3Qgd29ybGQgPSB4eXoobi53b3JsZFBvc2l0aW9uKTtcbiAgICAgICAgd29ybGRbYXhpc10gKz0gZGlzdGFuY2U7XG4gICAgICAgIGNoYW5nZXMucHVzaCh0cmFuc2xhdGUoY2MsIG4sIHdvcmxkKSk7XG4gICAgICAgIHRhcmdldHMucHVzaCh7IGJlZm9yZTogcG9zZShuKSwgZ29hbDogeyB3b3JsZFBvc2l0aW9uOiB3b3JsZCB9IH0pO1xuICAgIH1cbiAgICBpZiAob3AgPT09ICdub2RlLnNuYXBHcm91bmQnKSB7XG4gICAgICAgIGNvbnN0IG4gPSByZXNvbHZlTm9kZShzY2VuZSwgcC5ub2RlKSxcbiAgICAgICAgICAgIGIgPSBib3VuZHMobik7XG4gICAgICAgIGNvbnN0IGdyb3VuZCA9IGZpbml0ZShwLmdyb3VuZFkgPz8gMCwgJ2dyb3VuZFknKSArIGZpbml0ZShwLm9mZnNldCA/PyAwLCAnb2Zmc2V0Jyk7XG4gICAgICAgIHNoaWZ0KG4sICd5JywgZ3JvdW5kIC0gYi5taW4ueSk7XG4gICAgICAgIHJldHVybiB7IGNoYW5nZXMsIHRhcmdldHMsIGdyb3VuZCwgcHJldmlvdXNCb3R0b206IGIubWluLnkgfTtcbiAgICB9XG4gICAgaWYgKG9wID09PSAnbm9kZS5hbGlnbicpIHtcbiAgICAgICAgaWYgKCFBcnJheS5pc0FycmF5KHAubm9kZXMpIHx8IHAubm9kZXMubGVuZ3RoIDwgMiB8fCBwLm5vZGVzLmxlbmd0aCA+IDEyOClcbiAgICAgICAgICAgIHRocm93IG5ldyBFcnJvcignbm9kZXMg6ZyA6KaBIDIg5YiwIDEyOCDkuKrnm67moIcnKTtcbiAgICAgICAgY29uc3QgbnMgPSBwLm5vZGVzLm1hcCgoaWQ6IHN0cmluZykgPT4gcmVzb2x2ZU5vZGUoc2NlbmUsIGlkKSk7XG4gICAgICAgIGNvbnN0IHNldCA9IG5ldyBTZXQobnMpO1xuICAgICAgICBpZiAobnMubGVuZ3RoICE9PSBzZXQuc2l6ZSkgdGhyb3cgbmV3IEVycm9yKCfmjpLliJfnm67moIfph43lpI0nKTtcbiAgICAgICAgZm9yIChjb25zdCBuIG9mIG5zKVxuICAgICAgICAgICAgZm9yIChsZXQgeCA9IG4ucGFyZW50OyB4OyB4ID0geC5wYXJlbnQpIGlmIChzZXQuaGFzKHgpKSB0aHJvdyBuZXcgRXJyb3IoJ+S4jeiDveWQjOaXtuaOkuWIl+elluWFiOWSjOWQjuS7oycpO1xuICAgICAgICBjb25zdCBvZmZzZXRzID0gYWxpZ25PZmZzZXRzKG5zLm1hcChib3VuZHMpLCBwLmF4aXMgPz8gJ3gnLCBwLm1vZGUgPz8gJ2NlbnRlcicsIHAuZ2FwID8/IDApO1xuICAgICAgICBucy5mb3JFYWNoKChuOiBhbnksIGk6IG51bWJlcikgPT4gc2hpZnQobiwgcC5heGlzID8/ICd4Jywgb2Zmc2V0c1tpXSkpO1xuICAgICAgICByZXR1cm4geyBjaGFuZ2VzLCB0YXJnZXRzLCBvZmZzZXRzIH07XG4gICAgfVxuICAgIGlmIChvcCAhPT0gJ2NhbWVyYS5mcmFtZVRhcmdldCcpIHRocm93IG5ldyBFcnJvcign5pyq55+lIDNEIOaTjeS9nCcpO1xuICAgIGNvbnN0IGNhbSA9IGNhbWVyYU9mKGNjLCBzY2VuZSwgcC5jYW1lcmEpLFxuICAgICAgICBuID0gY2FtLm5vZGUsXG4gICAgICAgIHRhcmdldCA9IHJlc29sdmVOb2RlKHNjZW5lLCBwLm5vZGUpO1xuICAgIGZvciAobGV0IHggPSB0YXJnZXQ7IHg7IHggPSB4LnBhcmVudCkgaWYgKHggPT09IG4pIHRocm93IG5ldyBFcnJvcign55u45py65LiN6IO95Y+W5pmv5YW26Ieq6Lqr5oiW5YW25a2Q6IqC54K5Jyk7XG4gICAgY29uc3QgYiA9IGJvdW5kcyh0YXJnZXQpLFxuICAgICAgICByb3QgPSBuLndvcmxkUm90YXRpb24sXG4gICAgICAgIGludiA9IGNjLlF1YXQuaW52ZXJ0KG5ldyBjYy5RdWF0KCksIHJvdCk7XG4gICAgY29uc3QgbG9jYWwgPSBjb3JuZXJzKGIubWluLCBiLm1heCkubWFwKCh2KSA9PlxuICAgICAgICBjYy5WZWMzLnRyYW5zZm9ybVF1YXQobmV3IGNjLlZlYzMoKSwgY2MuVmVjMy5zdWJ0cmFjdChuZXcgY2MuVmVjMygpLCB2LCBiLmNlbnRlciksIGludilcbiAgICApO1xuICAgIGNvbnN0IGFzcGVjdCA9IHAuYXNwZWN0ID8/IGNhbS5jYW1lcmE/LmFzcGVjdCA/PyAxNiAvIDk7XG4gICAgY29uc3QgZml0ID0gZnJhbWUobG9jYWwsIGFzcGVjdCwgcC5wYWRkaW5nID8/IDAuMSwgY2FtLmZvdiwgY2FtLmZvdkF4aXMsIGNhbS5wcm9qZWN0aW9uID09PSAwKTtcbiAgICBjb25zdCB2ID0gY2MuVmVjMy50cmFuc2Zvcm1RdWF0KG5ldyBjYy5WZWMzKCksIG5ldyBjYy5WZWMzKDAsIDAsIGZpdC5kaXN0YW5jZSksIHJvdCk7XG4gICAgY29uc3Qgd29ybGRQb3NpdGlvbiA9IHh5eihjYy5WZWMzLmFkZCh2LCB2LCBiLmNlbnRlcikpO1xuICAgIHRhcmdldHMucHVzaCh7IGJlZm9yZTogcG9zZShuKSwgZ29hbDogeyB3b3JsZFBvc2l0aW9uIH0gfSk7XG4gICAgY2hhbmdlcy5wdXNoKHRyYW5zbGF0ZShjYywgbiwgd29ybGRQb3NpdGlvbikpO1xuICAgIGNvbnN0IGlkeCA9IG4uY29tcG9uZW50cy5pbmRleE9mKGNhbSk7XG4gICAgaWYgKGlkeCA8IDApIHRocm93IG5ldyBFcnJvcign55u45py65bey5aSx5pWIJyk7XG4gICAgY29uc3QgdXBkYXRlID0gKGs6IHN0cmluZywgdmFsdWU6IG51bWJlcikgPT5cbiAgICAgICAgY2hhbmdlcy5wdXNoKHdyaXRlKG4sICdjb21wb25lbnRzLicgKyBpZHggKyAnLicgKyBrLCBjYW1ba10sIHZhbHVlKSk7XG4gICAgaWYgKGZpdC5vcnRob0hlaWdodCAhPT0gbnVsbCkgdXBkYXRlKCdvcnRob0hlaWdodCcsIGZpdC5vcnRob0hlaWdodCk7XG4gICAgaWYgKGNhbS5mYXIgPCBmaXQuZmFyKSB1cGRhdGUoJ2ZhcicsIGZpdC5mYXIpO1xuICAgIGlmIChjYW0ubmVhciA+IGZpdC5uZWFyKSB1cGRhdGUoJ25lYXInLCBmaXQubmVhcik7XG4gICAgcmV0dXJuIHsgY2hhbmdlcywgdGFyZ2V0cywgY2FtZXJhOiBjYW0udXVpZCwgdGFyZ2V0OiB0YXJnZXQudXVpZCwgZml0IH07XG59XG5mdW5jdGlvbiBpbnNwZWN0KGNjOiBhbnksIHNjZW5lOiBhbnksIG5vZGU6IGFueSwgcDogUGFyYW1zLCBtb2RlbDogYm9vbGVhbikge1xuICAgIGNvbnN0IHJlbmRlcmVyc091dDogYW55W10gPSBbXSxcbiAgICAgICAgbWF0ZXJpYWxzID0gbmV3IE1hcDxzdHJpbmcsIGFueT4oKSxcbiAgICAgICAgdGV4dHVyZXMgPSBuZXcgTWFwPHN0cmluZywgYW55PigpLFxuICAgICAgICBhbmltYXRpb25zOiBhbnlbXSA9IFtdLFxuICAgICAgICBzb2NrZXRzOiBhbnlbXSA9IFtdO1xuICAgIGNvbnN0IGFzc2V0ID0gKGE6IGFueSkgPT5cbiAgICAgICAgIWEgPyBudWxsIDogeyB1dWlkOiBhLnV1aWQgfHwgYS5fdXVpZCB8fCBudWxsLCBuYW1lOiBhLm5hbWUgfHwgJycsIHR5cGU6IGNjLmpzPy5nZXRDbGFzc05hbWU/LihhKSB8fCAnJyB9O1xuICAgIGNvbnN0IGlkZW50aXR5ID0gKGE6IGFueSkgPT4gYS51dWlkIHx8IGEuX3V1aWQgfHwgYTtcbiAgICBjb25zdCBzZXJpYWxpemUgPSAodjogYW55KTogYW55ID0+IHtcbiAgICAgICAgaWYgKHYgPT09IHVuZGVmaW5lZCB8fCB2ID09PSBudWxsKSByZXR1cm4gbnVsbDtcbiAgICAgICAgaWYgKFsnc3RyaW5nJywgJ2Jvb2xlYW4nLCAnbnVtYmVyJ10uaW5jbHVkZXModHlwZW9mIHYpKSByZXR1cm4gdjtcbiAgICAgICAgaWYgKChjYy5UZXh0dXJlQmFzZSAmJiB2IGluc3RhbmNlb2YgY2MuVGV4dHVyZUJhc2UpIHx8IHY/LnV1aWQgfHwgdj8uX3V1aWQpIHtcbiAgICAgICAgICAgIGlmIChOdW1iZXIuaXNGaW5pdGUodi53aWR0aCkgJiYgTnVtYmVyLmlzRmluaXRlKHYuaGVpZ2h0KSlcbiAgICAgICAgICAgICAgICB0ZXh0dXJlcy5zZXQoaWRlbnRpdHkodiksIHsgLi4uYXNzZXQodiksIHdpZHRoOiB2LndpZHRoLCBoZWlnaHQ6IHYuaGVpZ2h0IH0pO1xuICAgICAgICAgICAgcmV0dXJuIGFzc2V0KHYpO1xuICAgICAgICB9XG4gICAgICAgIGlmIChBcnJheS5pc0FycmF5KHYpIHx8IEFycmF5QnVmZmVyLmlzVmlldyh2KSlcbiAgICAgICAgICAgIHJldHVybiBBcnJheS5mcm9tKHYgYXMgYW55KVxuICAgICAgICAgICAgICAgIC5zbGljZSgwLCAzMilcbiAgICAgICAgICAgICAgICAubWFwKHNlcmlhbGl6ZSk7XG4gICAgICAgIGNvbnN0IG91dDogUGFyYW1zID0ge307XG4gICAgICAgIGZvciAoY29uc3QgayBvZiBbJ3gnLCAneScsICd6JywgJ3cnLCAncicsICdnJywgJ2InLCAnYScsICd3aWR0aCcsICdoZWlnaHQnXSlcbiAgICAgICAgICAgIGlmICh0eXBlb2YgdltrXSA9PT0gJ251bWJlcicpIG91dFtrXSA9IHZba107XG4gICAgICAgIHJldHVybiBPYmplY3Qua2V5cyhvdXQpLmxlbmd0aCA/IG91dCA6IHsgdHlwZTogY2MuanM/LmdldENsYXNzTmFtZT8uKHYpIHx8ICd1bmtub3duJyB9O1xuICAgIH07XG4gICAgY29uc3Qgc2hhcmluZyA9IG5ldyBNYXA8YW55LCBudW1iZXI+KCk7XG4gICAgZm9yIChjb25zdCByIG9mIHNjZW5lLmdldENvbXBvbmVudHNJbkNoaWxkcmVuKGNjLk1lc2hSZW5kZXJlcikpIHtcbiAgICAgICAgZm9yIChjb25zdCBtIG9mIHIuc2hhcmVkTWF0ZXJpYWxzIHx8IFtdKSBpZiAobSkgc2hhcmluZy5zZXQobSwgKHNoYXJpbmcuZ2V0KG0pIHx8IDApICsgMSk7XG4gICAgfVxuICAgIGZvciAoY29uc3QgciBvZiByZW5kZXJlcnMoY2MsIG5vZGUsIHsgLi4ucCwgaW5jbHVkZUluYWN0aXZlOiB0cnVlIH0pKSB7XG4gICAgICAgIGlmIChwLnJlbmRlcmVyICYmIHAucmVuZGVyZXIgIT09IHIudXVpZCkgY29udGludWU7XG4gICAgICAgIGNvbnN0IHNsb3RzOiBhbnlbXSA9IFtdO1xuICAgICAgICBjb25zdCBzaGFyZWQgPSByLnNoYXJlZE1hdGVyaWFscyB8fCBbXTtcbiAgICAgICAgZm9yIChsZXQgaSA9IDA7IGkgPCBzaGFyZWQubGVuZ3RoOyBpKyspIHtcbiAgICAgICAgICAgIGlmIChwLnNsb3QgIT09IHVuZGVmaW5lZCAmJiBwLnNsb3QgIT09IGkpIGNvbnRpbnVlO1xuICAgICAgICAgICAgLy8gQWNjZXNzaW5nIHJlbmRlcmVyLm1hdGVyaWFsKHMpIHdvdWxkIGFsbG9jYXRlIGEgbG9jYWwgaW5zdGFuY2UuXG4gICAgICAgICAgICBjb25zdCBiYXNlID0gci5nZXRTaGFyZWRNYXRlcmlhbChpKSxcbiAgICAgICAgICAgICAgICBtID0gci5nZXRSZW5kZXJNYXRlcmlhbChpKTtcbiAgICAgICAgICAgIHNsb3RzLnB1c2goe1xuICAgICAgICAgICAgICAgIGluZGV4OiBpLFxuICAgICAgICAgICAgICAgIHNoYXJlZDogYXNzZXQoYmFzZSksXG4gICAgICAgICAgICAgICAgbWF0ZXJpYWw6IGFzc2V0KG0pLFxuICAgICAgICAgICAgICAgIGluc3RhbmNlOiAhIW0gJiYgbSAhPT0gYmFzZSxcbiAgICAgICAgICAgICAgICBzaGFyZWRTbG90czogc2hhcmluZy5nZXQoYmFzZSkgfHwgMCxcbiAgICAgICAgICAgIH0pO1xuICAgICAgICAgICAgaWYgKCFtIHx8IG1hdGVyaWFscy5oYXMoaWRlbnRpdHkobSkpKSBjb250aW51ZTtcbiAgICAgICAgICAgIGNvbnN0IHByb3BlcnRpZXMgPSAobS5wYXNzZXMgfHwgW10pLm1hcCgocGFzczogYW55LCBpZHg6IG51bWJlcikgPT4ge1xuICAgICAgICAgICAgICAgIGNvbnN0IHZhbHVlczogUGFyYW1zID0gT2JqZWN0LmNyZWF0ZShudWxsKTtcbiAgICAgICAgICAgICAgICBmb3IgKGNvbnN0IGtleSBvZiBPYmplY3Qua2V5cyhwYXNzLnByb3BlcnRpZXMgfHwge30pKSB7XG4gICAgICAgICAgICAgICAgICAgIHRyeSB7XG4gICAgICAgICAgICAgICAgICAgICAgICB2YWx1ZXNba2V5XSA9IHNlcmlhbGl6ZShtLmdldFByb3BlcnR5KGtleSwgaWR4KSk7XG4gICAgICAgICAgICAgICAgICAgIH0gY2F0Y2gge1xuICAgICAgICAgICAgICAgICAgICAgICAgdmFsdWVzW2tleV0gPSB7IHVuYXZhaWxhYmxlOiB0cnVlIH07XG4gICAgICAgICAgICAgICAgICAgIH1cbiAgICAgICAgICAgICAgICB9XG4gICAgICAgICAgICAgICAgcmV0dXJuIHZhbHVlcztcbiAgICAgICAgICAgIH0pO1xuICAgICAgICAgICAgbWF0ZXJpYWxzLnNldChpZGVudGl0eShtKSwgeyAuLi5hc3NldChtKSwgZWZmZWN0OiBtLmVmZmVjdE5hbWUsIHRlY2huaXF1ZTogbS50ZWNobmlxdWUsIHByb3BlcnRpZXMgfSk7XG4gICAgICAgIH1cbiAgICAgICAgaWYgKHAuc2xvdCAhPT0gdW5kZWZpbmVkICYmICFzbG90cy5sZW5ndGgpIGNvbnRpbnVlO1xuICAgICAgICByZW5kZXJlcnNPdXQucHVzaCh7XG4gICAgICAgICAgICB1dWlkOiByLnV1aWQsXG4gICAgICAgICAgICBub2RlOiByLm5vZGUudXVpZCxcbiAgICAgICAgICAgIHBhdGg6IG5vZGVQYXRoKHIubm9kZSksXG4gICAgICAgICAgICBtZXNoOiBhc3NldChyLm1lc2gpLFxuICAgICAgICAgICAgcHJpbWl0aXZlczogci5tZXNoPy5zdHJ1Y3Q/LnByaW1pdGl2ZXM/Lmxlbmd0aCA/PyAwLFxuICAgICAgICAgICAgc2tlbGV0b246IGFzc2V0KHIuc2tlbGV0b24pLFxuICAgICAgICAgICAgam9pbnRzOiByLnNrZWxldG9uPy5qb2ludHM/LnNsaWNlKDAsIDEwMjQpLFxuICAgICAgICAgICAgc2xvdHMsXG4gICAgICAgIH0pO1xuICAgIH1cbiAgICBpZiAoIXJlbmRlcmVyc091dC5sZW5ndGggJiYgIW1vZGVsKSB0aHJvdyBuZXcgRXJyb3IoJ+ayoeacieWMuemFjeeahOa4suafk+WZqOaIluadkOi0qOanvScpO1xuICAgIGlmIChtb2RlbCkge1xuICAgICAgICBmb3IgKGNvbnN0IGEgb2Ygbm9kZS5nZXRDb21wb25lbnRzSW5DaGlsZHJlbihjYy5BbmltYXRpb24pKSB7XG4gICAgICAgICAgICBmb3IgKGNvbnN0IGMgb2YgYS5jbGlwcyB8fCBbXSlcbiAgICAgICAgICAgICAgICBpZiAoYylcbiAgICAgICAgICAgICAgICAgICAgYW5pbWF0aW9ucy5wdXNoKHsgLi4uYXNzZXQoYyksIG5vZGU6IGEubm9kZS51dWlkLCBkdXJhdGlvbjogYy5kdXJhdGlvbiwgc2FtcGxlOiBjLnNhbXBsZSB9KTtcbiAgICAgICAgICAgIGZvciAoY29uc3QgcyBvZiBhLnNvY2tldHMgfHwgW10pIHNvY2tldHMucHVzaCh7IHBhdGg6IHMucGF0aCwgdGFyZ2V0OiBzLnRhcmdldD8udXVpZCB8fCBudWxsIH0pO1xuICAgICAgICB9XG4gICAgfVxuICAgIHJldHVybiB7XG4gICAgICAgIHNvdXJjZTogJ2VkaXRvci1pbnN0YW5jZScsXG4gICAgICAgIG5vZGU6IG5vZGUudXVpZCxcbiAgICAgICAgcmVuZGVyZXJzOiByZW5kZXJlcnNPdXQsXG4gICAgICAgIG1hdGVyaWFsczogWy4uLm1hdGVyaWFscy52YWx1ZXMoKV0sXG4gICAgICAgIHRleHR1cmVzOiBbLi4udGV4dHVyZXMudmFsdWVzKCldLFxuICAgICAgICAuLi4obW9kZWxcbiAgICAgICAgICAgID8ge1xuICAgICAgICAgICAgICAgICAgYW5pbWF0aW9ucyxcbiAgICAgICAgICAgICAgICAgIHNvY2tldHMsXG4gICAgICAgICAgICAgICAgICBtZXNoQ291bnQ6IHJlbmRlcmVyc091dC5maWx0ZXIoKHIpID0+IHIubWVzaCkubGVuZ3RoLFxuICAgICAgICAgICAgICAgICAgYm91bmRzOiBnZXRCb3VuZHMoY2MsIG5vZGUsIHApLFxuICAgICAgICAgICAgICB9XG4gICAgICAgICAgICA6IHt9KSxcbiAgICB9O1xufVxuXG5mdW5jdGlvbiB2YWxpZGF0ZVBsYW4oY2M6IGFueSwgc2NlbmU6IGFueSwgcGxhbjogUGFyYW1zLCBiZWZvcmU6IGJvb2xlYW4pIHtcbiAgICBpZiAoIXBsYW4gfHwgcGxhbi5zY2VuZSAhPT0gc2NlbmUudXVpZCkgdGhyb3cgbmV3IEVycm9yKCfnvJbovpHmlofmoaPlt7LliIfmjaInKTtcbiAgICBjb25zdCBtaXNtYXRjaDogc3RyaW5nW10gPSBbXSxcbiAgICAgICAgYWN0dWFsOiBhbnlbXSA9IFtdO1xuICAgIGZvciAoY29uc3QgdGFyZ2V0IG9mIHBsYW4udGFyZ2V0cykge1xuICAgICAgICBjb25zdCBuID0gcmVzb2x2ZU5vZGUoc2NlbmUsIHRhcmdldC5iZWZvcmUudXVpZCksXG4gICAgICAgICAgICBub3c6IFBhcmFtcyA9IHBvc2UobiksXG4gICAgICAgICAgICBleHBlY3RlZCA9IGJlZm9yZSA/IHRhcmdldC5iZWZvcmUgOiB0YXJnZXQuZ29hbDtcbiAgICAgICAgaWYgKG5vdy5wYXJlbnQgIT09IHRhcmdldC5iZWZvcmUucGFyZW50KSBtaXNtYXRjaC5wdXNoKG4udXVpZCArICc6cGFyZW50Jyk7XG4gICAgICAgIGZvciAoY29uc3Qga2V5IG9mIFsncG9zaXRpb24nLCAncXVhdGVybmlvbicsICdzY2FsZScsICd3b3JsZFBvc2l0aW9uJywgJ3dvcmxkUm90YXRpb24nLCAnd29ybGRTY2FsZSddKSB7XG4gICAgICAgICAgICBpZiAoIWV4cGVjdGVkW2tleV0pIGNvbnRpbnVlO1xuICAgICAgICAgICAgY29uc3QgZXEgPSBrZXkgPT09ICdxdWF0ZXJuaW9uJyB8fCBrZXkgPT09ICd3b3JsZFJvdGF0aW9uJyA/IHNhbWVSb3RhdGlvbiA6IG5lYXI7XG4gICAgICAgICAgICBpZiAoIWVxKG5vd1trZXldLCBleHBlY3RlZFtrZXldKSkgbWlzbWF0Y2gucHVzaChuLnV1aWQgKyAnOicgKyBrZXkpO1xuICAgICAgICB9XG4gICAgICAgIGFjdHVhbC5wdXNoKG5vdyk7XG4gICAgfVxuICAgIGZvciAoY29uc3QgdyBvZiBwbGFuLmNoYW5nZXMpIHtcbiAgICAgICAgY29uc3QgbSA9IC9eY29tcG9uZW50c1xcLihcXGQrKVxcLihuZWFyfGZhcnxvcnRob0hlaWdodCkkLy5leGVjKHcucGF0aCk7XG4gICAgICAgIGlmICghbSkgY29udGludWU7XG4gICAgICAgIGNvbnN0IGMgPSByZXNvbHZlTm9kZShzY2VuZSwgdy51dWlkKS5jb21wb25lbnRzW051bWJlcihtWzFdKV07XG4gICAgICAgIGlmIChjPy51dWlkICE9PSBwbGFuLmNhbWVyYSB8fCAhbmVhcihiZWZvcmUgPyB3LmJlZm9yZSA6IHcudmFsdWUsIGM/LlttWzJdXSkpXG4gICAgICAgICAgICBtaXNtYXRjaC5wdXNoKHcudXVpZCArICc6JyArIHcucGF0aCk7XG4gICAgfVxuICAgIGxldCBncm91bmRFcnJvcjogbnVtYmVyIHwgdW5kZWZpbmVkO1xuICAgIGlmIChwbGFuLmdyb3VuZCAhPT0gdW5kZWZpbmVkICYmICFiZWZvcmUpIHtcbiAgICAgICAgY29uc3QgbiA9IHJlc29sdmVOb2RlKHNjZW5lLCBwbGFuLnRhcmdldHNbMF0uYmVmb3JlLnV1aWQpO1xuICAgICAgICBjb25zdCBib3ggPSBnZXRCb3VuZHMoY2MsIG4sIHBsYW4ub3B0aW9ucywgdHJ1ZSkgYXMgQm94O1xuICAgICAgICBncm91bmRFcnJvciA9IGJveC5taW4ueSAtIHBsYW4uZ3JvdW5kO1xuICAgICAgICBpZiAoIWNsb3NlKGJveC5taW4ueSwgcGxhbi5ncm91bmQpKSBtaXNtYXRjaC5wdXNoKG4udXVpZCArICc6Ym90dG9tJyk7XG4gICAgfVxuICAgIHJldHVybiB7IHZlcmlmaWVkOiBtaXNtYXRjaC5sZW5ndGggPT09IDAsIG1pc21hdGNoLCBhY3R1YWwsIGdyb3VuZEVycm9yIH07XG59XG5cbmZ1bmN0aW9uIHJlcGFpbnQoY2M6IGFueSkge1xuICAgIGNvbnN0IGVuZ2luZSA9IChnbG9iYWxUaGlzIGFzIGFueSkuY2NlPy5FbmdpbmU7XG4gICAgaWYgKGVuZ2luZT8ucmVwYWludEluRWRpdE1vZGUpIGVuZ2luZS5yZXBhaW50SW5FZGl0TW9kZSgpO1xuICAgIGVsc2UgY2MuZ2FtZT8uc3RlcD8uKCk7XG59XG5pbnRlcmZhY2UgUHJldmlldyB7XG4gICAgc2NlbmU6IGFueTtcbiAgICBvcmlnaW5hbDogYW55O1xuICAgIGNsb25lOiBhbnk7XG4gICAgc3RhdGU6IGFueTtcbiAgICBuYW1lOiBzdHJpbmc7XG4gICAgdGltZTogbnVtYmVyO1xuICAgIGR1cmF0aW9uOiBudW1iZXI7XG4gICAgcGxheWluZzogYm9vbGVhbjtcbiAgICB1cGRhdGVkOiBudW1iZXI7XG4gICAgZXhwaXJlczogbnVtYmVyO1xuICAgIHRpbWVyPzogTm9kZUpTLlRpbWVvdXQ7XG59XG5sZXQgY3VycmVudDogUHJldmlldyB8IHVuZGVmaW5lZDtcbmZ1bmN0aW9uIGlzTGl2ZShjYzogYW55LCBwOiBQcmV2aWV3KSB7XG4gICAgcmV0dXJuIHAuc2NlbmUgPT09IGNjLmRpcmVjdG9yLmdldFNjZW5lKCkgJiYgY2MuaXNWYWxpZChwLm9yaWdpbmFsLCB0cnVlKSAmJiBjYy5pc1ZhbGlkKHAuY2xvbmUsIHRydWUpO1xufVxuZXhwb3J0IGZ1bmN0aW9uIGRpc3Bvc2VUaHJlZSgpIHtcbiAgICBjb25zdCBpdGVtID0gY3VycmVudDtcbiAgICBjdXJyZW50ID0gdW5kZWZpbmVkO1xuICAgIGlmIChpdGVtPy50aW1lcikgY2xlYXJJbnRlcnZhbChpdGVtLnRpbWVyKTtcbiAgICBpZiAoaXRlbT8uY2xvbmU/LmlzVmFsaWQgIT09IGZhbHNlICYmIGl0ZW0/LmNsb25lKSB7XG4gICAgICAgIGl0ZW0uY2xvbmUuYWN0aXZlID0gZmFsc2U7XG4gICAgICAgIGl0ZW0uY2xvbmUucmVtb3ZlRnJvbVBhcmVudCgpO1xuICAgICAgICBpdGVtLmNsb25lLmRlc3Ryb3koKTtcbiAgICB9XG59XG5mdW5jdGlvbiBzYW1wbGUoY2M6IGFueSwgaXRlbTogUHJldmlldykge1xuICAgIC8vIEEgZGlyZWN0IGNsaXAgZXZhbHVhdG9yIHdyaXRlcyB0aGUgY2xvbmUncyBUUlMgaW1tZWRpYXRlbHkuIEluIHRoZSBlZGl0b3JcbiAgICAvLyBhbiBBbmltYXRpb25TdGF0ZSB3b3VsZCBlbnF1ZXVlIGEgcG9zZSBpbiBhIGdsb2JhbCBibGVuZCBidWZmZXIgd2hpY2hcbiAgICAvLyBuZWVkIG5vdCBiZSBhcHBsaWVkIG9uIGEgcmVwYWludCwgYW5kIGJha2VkIHBsYXliYWNrIG5lZWRzIG9uUGxheSBob29rcy5cbiAgICBpZiAoaXRlbS5zdGF0ZS5ldmFsdWF0ZSkgaXRlbS5zdGF0ZS5ldmFsdWF0ZShpdGVtLnRpbWUpO1xuICAgIGVsc2Uge1xuICAgICAgICBpdGVtLnN0YXRlLnNldFRpbWUoaXRlbS50aW1lKTtcbiAgICAgICAgaXRlbS5zdGF0ZS5zYW1wbGUoKTtcbiAgICB9XG4gICAgcmVwYWludChjYyk7XG59XG5mdW5jdGlvbiBwcmV2aWV3KGNjOiBhbnksIHNjZW5lOiBhbnksIHA6IFBhcmFtcykge1xuICAgIGlmIChjdXJyZW50ICYmICFpc0xpdmUoY2MsIGN1cnJlbnQpKSBkaXNwb3NlVGhyZWUoKTtcbiAgICBjb25zdCBhY3Rpb24gPSBwLmFjdGlvbiA/PyAnc2FtcGxlJztcbiAgICBpZiAoYWN0aW9uID09PSAnc3RvcCcgJiYgIWN1cnJlbnQpIHJldHVybiB7IHN0b3BwZWQ6IHRydWUgfTtcbiAgICBjb25zdCBuID0gcmVzb2x2ZU5vZGUoc2NlbmUsIHAubm9kZSk7XG4gICAgaWYgKCFbJ3N0b3AnLCAncGF1c2UnLCAnc2FtcGxlJywgJ3BsYXknLCAnc3RhdHVzJ10uaW5jbHVkZXMoYWN0aW9uKSkgdGhyb3cgbmV3IEVycm9yKCfmnKrnn6XliqjnlLvmk43kvZwnKTtcbiAgICBpZiAoWydwYXVzZScsICdzdG9wJywgJ3N0YXR1cyddLmluY2x1ZGVzKGFjdGlvbikpIHtcbiAgICAgICAgaWYgKCFjdXJyZW50IHx8IGN1cnJlbnQub3JpZ2luYWwgIT09IG4pIHRocm93IG5ldyBFcnJvcign6K+l6IqC54K55rKh5pyJ5rS75Yqo6aKE6KeIJyk7XG4gICAgICAgIGlmIChhY3Rpb24gPT09ICdzdG9wJykge1xuICAgICAgICAgICAgZGlzcG9zZVRocmVlKCk7XG4gICAgICAgICAgICByZXBhaW50KGNjKTtcbiAgICAgICAgICAgIHJldHVybiB7IG5vZGU6IG4udXVpZCwgc3RvcHBlZDogdHJ1ZSB9O1xuICAgICAgICB9XG4gICAgICAgIGlmIChhY3Rpb24gPT09ICdwYXVzZScpIGN1cnJlbnQucGxheWluZyA9IGZhbHNlO1xuICAgIH0gZWxzZSB7XG4gICAgICAgIGNvbnN0IG1hdGNoZXM6IGFueVtdID0gW107XG4gICAgICAgIGZvciAoY29uc3QgYSBvZiBuLmdldENvbXBvbmVudHNJbkNoaWxkcmVuKGNjLkFuaW1hdGlvbikpIHtcbiAgICAgICAgICAgIGZvciAoY29uc3QgYyBvZiBhLmNsaXBzIHx8IFtdKVxuICAgICAgICAgICAgICAgIGlmIChjICYmIChjLm5hbWUgPT09IHAuY2xpcCB8fCBjLnV1aWQgPT09IHAuY2xpcCkpIG1hdGNoZXMucHVzaCh7IGEsIGMgfSk7XG4gICAgICAgIH1cbiAgICAgICAgaWYgKG1hdGNoZXMubGVuZ3RoICE9PSAxKSB0aHJvdyBuZXcgRXJyb3IoJ+WKqOS9nOS4jeWtmOWcqOaIluS4jeWUr+S4gO+8jOivt+aMh+WumuWKqOeUu+agueiKgueCueWSjOWNleS4qiBjbGlwJyk7XG4gICAgICAgIGNvbnN0IHsgYSwgYyB9ID0gbWF0Y2hlc1swXTtcbiAgICAgICAgaWYgKGMuY29udGFpbnNBbnlFbWJlZGRlZFBsYXllcj8uKCkpIHRocm93IG5ldyBFcnJvcign5bim5bWM5YWl5pKt5pS+5Zmo55qE5Yqo5L2c5LiN5YWB6K645Zyo57yW6L6R5Zy65pmv6YeH5qC3Jyk7XG4gICAgICAgIGlmICghTnVtYmVyLmlzRmluaXRlKGMuZHVyYXRpb24pIHx8IGMuZHVyYXRpb24gPD0gMCkgdGhyb3cgbmV3IEVycm9yKCfliqjnlLvml7bplb/ml6DmlYgnKTtcbiAgICAgICAgY29uc3QgcmVzdW1lID0gYWN0aW9uID09PSAncGxheScgJiYgY3VycmVudD8ub3JpZ2luYWwgPT09IG4gJiYgY3VycmVudD8ubmFtZSA9PT0gYy5uYW1lO1xuICAgICAgICBjb25zdCB0ID0gZmluaXRlKHAudGltZSA/PyAocmVzdW1lID8gY3VycmVudCEudGltZSA6IDApLCAndGltZScpO1xuICAgICAgICBpZiAodCA8IDAgfHwgdCA+IGMuZHVyYXRpb24pIHRocm93IG5ldyBFcnJvcigndGltZSDlv4XpobvkvY3kuo7liqjkvZzmnInmlYjml7bplb/lhoUnKTtcbiAgICAgICAgaWYgKCFjdXJyZW50IHx8IGN1cnJlbnQub3JpZ2luYWwgIT09IG4gfHwgY3VycmVudC5uYW1lICE9PSBjLm5hbWUpIHtcbiAgICAgICAgICAgIC8vIE9ubHkgYWxsb3cgZW5naW5lIG1vZGVsIGNvbXBvbmVudHMuIFRoaXMga2VlcHMgY2xvbmVkIHNjcmlwdHMsIGF1ZGlvXG4gICAgICAgICAgICAvLyBwbGF5ZXJzIGFuZCBjdXN0b20gZWRpdG9yIGNhbGxiYWNrcyBvdXQgb2YgdGhlIHByZXZpZXcuXG4gICAgICAgICAgICB3YWxrKG4sICh2KSA9PiB7XG4gICAgICAgICAgICAgICAgZm9yIChjb25zdCBjb21wIG9mIHYuY29tcG9uZW50cylcbiAgICAgICAgICAgICAgICAgICAgaWYgKCEoY29tcCBpbnN0YW5jZW9mIGNjLk1lc2hSZW5kZXJlciB8fCBjb21wIGluc3RhbmNlb2YgY2MuQW5pbWF0aW9uKSlcbiAgICAgICAgICAgICAgICAgICAgICAgIHRocm93IG5ldyBFcnJvcign6aKE6KeI6KaB5rGC54us56uL5qih5Z6L5a2Q5qCR77yI5LuFIE1lc2hSZW5kZXJlciDlkowgQW5pbWF0aW9u77yJ77yaJyArIG5vZGVQYXRoKHYpKTtcbiAgICAgICAgICAgIH0pO1xuICAgICAgICAgICAgZGlzcG9zZVRocmVlKCk7XG4gICAgICAgICAgICBjb25zdCBjbG9uZSA9IGNjLmluc3RhbnRpYXRlKG4pO1xuICAgICAgICAgICAgdHJ5IHtcbiAgICAgICAgICAgICAgICBjb25zdCBmbGFncyA9IGNjLkNDT2JqZWN0RmxhZ3MgfHwgY2MuQ0NPYmplY3Q/LkZsYWdzIHx8IGNjLk9iamVjdD8uRmxhZ3M7XG4gICAgICAgICAgICAgICAgaWYgKCFmbGFncz8uRG9udFNhdmUpIHRocm93IG5ldyBFcnJvcign5peg5rOV6ZqU56a76aKE6KeI5a+56LGh77yM5pyq5L+u5pS55Zy65pmvJyk7XG4gICAgICAgICAgICAgICAgY2xvbmUuaGlkZUZsYWdzIHw9IGZsYWdzLkRvbnRTYXZlIHwgZmxhZ3MuRWRpdG9yT25seSB8IGZsYWdzLkhpZGVJbkhpZXJhcmNoeTtcbiAgICAgICAgICAgICAgICBjbG9uZS5uYW1lID0gJ19fbWNwX2FuaW1hdGlvbl9wcmV2aWV3X18nO1xuICAgICAgICAgICAgICAgIGNvbnN0IGFjdG9ycyA9IG4uZ2V0Q29tcG9uZW50c0luQ2hpbGRyZW4oY2MuQW5pbWF0aW9uKTtcbiAgICAgICAgICAgICAgICBjb25zdCBjb3BpZWQgPSBjbG9uZS5nZXRDb21wb25lbnRzSW5DaGlsZHJlbihjYy5BbmltYXRpb24pO1xuICAgICAgICAgICAgICAgIGZvciAoY29uc3QgY29tcG9uZW50IG9mIGNvcGllZCkge1xuICAgICAgICAgICAgICAgICAgICBjb21wb25lbnQucGxheU9uTG9hZCA9IGZhbHNlO1xuICAgICAgICAgICAgICAgICAgICBpZiAoY2MuU2tlbGV0YWxBbmltYXRpb24gJiYgY29tcG9uZW50IGluc3RhbmNlb2YgY2MuU2tlbGV0YWxBbmltYXRpb24pIHtcbiAgICAgICAgICAgICAgICAgICAgICAgIGZvciAoY29uc3Qgc29ja2V0IG9mIGNvbXBvbmVudC5zb2NrZXRzIHx8IFtdKSB7XG4gICAgICAgICAgICAgICAgICAgICAgICAgICAgaWYgKHNvY2tldC50YXJnZXQgJiYgc29ja2V0LnRhcmdldCAhPT0gY2xvbmUgJiYgIXNvY2tldC50YXJnZXQuaXNDaGlsZE9mKGNsb25lKSlcbiAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKCfmjILngrnlvJXnlKjmqKHlnovkuYvlpJbnmoTlr7nosaHvvIzml6Dms5XpmpTnprvpooTop4gnKTtcbiAgICAgICAgICAgICAgICAgICAgICAgIH1cbiAgICAgICAgICAgICAgICAgICAgICAgIGNvbXBvbmVudC51c2VCYWtlZEFuaW1hdGlvbiA9IGZhbHNlO1xuICAgICAgICAgICAgICAgICAgICB9XG4gICAgICAgICAgICAgICAgfVxuICAgICAgICAgICAgICAgIGNvbnN0IGFjdG9yID0gY29waWVkW2FjdG9ycy5pbmRleE9mKGEpXTtcbiAgICAgICAgICAgICAgICBjbG9uZS5hY3RpdmUgPSB0cnVlO1xuICAgICAgICAgICAgICAgIG4ucGFyZW50LmFkZENoaWxkKGNsb25lKTtcbiAgICAgICAgICAgICAgICBjb25zdCB3aWR0aCA9IGdldEJvdW5kcyhjYywgbiwge30pLnNpemU/LnggfHwgMTtcbiAgICAgICAgICAgICAgICBjb25zdCBwb3NpdGlvbiA9IHh5eihuLndvcmxkUG9zaXRpb24pO1xuICAgICAgICAgICAgICAgIHBvc2l0aW9uLnggKz0gd2lkdGggKiAxLjI7XG4gICAgICAgICAgICAgICAgY2xvbmUuc2V0V29ybGRQb3NpdGlvbihwb3NpdGlvbi54LCBwb3NpdGlvbi55LCBwb3NpdGlvbi56KTtcbiAgICAgICAgICAgICAgICBjb25zdCBzdGF0ZSA9XG4gICAgICAgICAgICAgICAgICAgIGMuY3JlYXRlRXZhbHVhdG9yPy4oeyB0YXJnZXQ6IGFjdG9yLm5vZGUgfSkgfHxcbiAgICAgICAgICAgICAgICAgICAgYWN0b3IuZ2V0U3RhdGUoYy5uYW1lKSB8fFxuICAgICAgICAgICAgICAgICAgICBhY3Rvci5jcmVhdGVTdGF0ZShjLCBjLm5hbWUpO1xuICAgICAgICAgICAgICAgIGN1cnJlbnQgPSB7XG4gICAgICAgICAgICAgICAgICAgIHNjZW5lLFxuICAgICAgICAgICAgICAgICAgICBvcmlnaW5hbDogbixcbiAgICAgICAgICAgICAgICAgICAgY2xvbmUsXG4gICAgICAgICAgICAgICAgICAgIHN0YXRlLFxuICAgICAgICAgICAgICAgICAgICBuYW1lOiBjLm5hbWUsXG4gICAgICAgICAgICAgICAgICAgIHRpbWU6IHQsXG4gICAgICAgICAgICAgICAgICAgIGR1cmF0aW9uOiBjLmR1cmF0aW9uLFxuICAgICAgICAgICAgICAgICAgICBwbGF5aW5nOiBmYWxzZSxcbiAgICAgICAgICAgICAgICAgICAgdXBkYXRlZDogRGF0ZS5ub3coKSxcbiAgICAgICAgICAgICAgICAgICAgZXhwaXJlczogMCxcbiAgICAgICAgICAgICAgICB9O1xuICAgICAgICAgICAgICAgIGNvbnN0IGl0ZW0gPSBjdXJyZW50O1xuICAgICAgICAgICAgICAgIGl0ZW0udGltZXIgPSBzZXRJbnRlcnZhbCgoKSA9PiB7XG4gICAgICAgICAgICAgICAgICAgIHRyeSB7XG4gICAgICAgICAgICAgICAgICAgICAgICBjb25zdCBub3cgPSBEYXRlLm5vdygpO1xuICAgICAgICAgICAgICAgICAgICAgICAgaWYgKCFpc0xpdmUoY2MsIGl0ZW0pIHx8IG5vdyA+IGl0ZW0uZXhwaXJlcykge1xuICAgICAgICAgICAgICAgICAgICAgICAgICAgIGRpc3Bvc2VUaHJlZSgpO1xuICAgICAgICAgICAgICAgICAgICAgICAgICAgIHJldHVybjtcbiAgICAgICAgICAgICAgICAgICAgICAgIH1cbiAgICAgICAgICAgICAgICAgICAgICAgIGlmIChpdGVtLnBsYXlpbmcpIHtcbiAgICAgICAgICAgICAgICAgICAgICAgICAgICBpdGVtLnRpbWUgPSAoaXRlbS50aW1lICsgKG5vdyAtIGl0ZW0udXBkYXRlZCkgLyAxMDAwKSAlIGl0ZW0uZHVyYXRpb247XG4gICAgICAgICAgICAgICAgICAgICAgICAgICAgc2FtcGxlKGNjLCBpdGVtKTtcbiAgICAgICAgICAgICAgICAgICAgICAgIH1cbiAgICAgICAgICAgICAgICAgICAgICAgIGl0ZW0udXBkYXRlZCA9IG5vdztcbiAgICAgICAgICAgICAgICAgICAgfSBjYXRjaCB7XG4gICAgICAgICAgICAgICAgICAgICAgICBkaXNwb3NlVGhyZWUoKTtcbiAgICAgICAgICAgICAgICAgICAgfVxuICAgICAgICAgICAgICAgIH0sIDQwKTtcbiAgICAgICAgICAgIH0gY2F0Y2ggKGUpIHtcbiAgICAgICAgICAgICAgICBpZiAoY3VycmVudCkgZGlzcG9zZVRocmVlKCk7XG4gICAgICAgICAgICAgICAgZWxzZSB7XG4gICAgICAgICAgICAgICAgICAgIGNsb25lLnJlbW92ZUZyb21QYXJlbnQoKTtcbiAgICAgICAgICAgICAgICAgICAgY2xvbmUuZGVzdHJveSgpO1xuICAgICAgICAgICAgICAgIH1cbiAgICAgICAgICAgICAgICB0aHJvdyBlO1xuICAgICAgICAgICAgfVxuICAgICAgICB9XG4gICAgICAgIGN1cnJlbnQudGltZSA9IHQ7XG4gICAgICAgIGN1cnJlbnQucGxheWluZyA9IGFjdGlvbiA9PT0gJ3BsYXknO1xuICAgICAgICBjdXJyZW50LnVwZGF0ZWQgPSBEYXRlLm5vdygpO1xuICAgICAgICB0cnkge1xuICAgICAgICAgICAgc2FtcGxlKGNjLCBjdXJyZW50KTtcbiAgICAgICAgfSBjYXRjaCAoZSkge1xuICAgICAgICAgICAgZGlzcG9zZVRocmVlKCk7XG4gICAgICAgICAgICB0aHJvdyBlO1xuICAgICAgICB9XG4gICAgfVxuICAgIGNvbnN0IGl0ZW0gPSBjdXJyZW50ITtcbiAgICBpdGVtLmV4cGlyZXMgPSBEYXRlLm5vdygpICsgNjAwMDA7XG4gICAgcmV0dXJuIHtcbiAgICAgICAgbm9kZTogbi51dWlkLFxuICAgICAgICBwcmV2aWV3Tm9kZTogaXRlbS5jbG9uZS51dWlkLFxuICAgICAgICBjbGlwOiBpdGVtLm5hbWUsXG4gICAgICAgIHRpbWU6IGl0ZW0udGltZSxcbiAgICAgICAgZHVyYXRpb246IGl0ZW0uZHVyYXRpb24sXG4gICAgICAgIHBsYXlpbmc6IGl0ZW0ucGxheWluZyxcbiAgICAgICAgdGVtcG9yYXJ5OiB0cnVlLFxuICAgICAgICBleHBpcmVzQWZ0ZXJTZWNvbmRzOiA2MCxcbiAgICAgICAgcG9zaXRpb246IHh5eihpdGVtLmNsb25lLndvcmxkUG9zaXRpb24pLFxuICAgIH07XG59XG5cbmNvbnN0IGNhcHR1cmluZyA9IG5ldyBTZXQ8c3RyaW5nPigpO1xuYXN5bmMgZnVuY3Rpb24gY2FwdHVyZShjYzogYW55LCBzY2VuZTogYW55LCBwOiBQYXJhbXMpIHtcbiAgICBjb25zdCBjYW0gPSBjYW1lcmFPZihjYywgc2NlbmUsIHAuY2FtZXJhKTtcbiAgICBpZiAoIWNhbS5lbmFibGVkSW5IaWVyYXJjaHkpIHRocm93IG5ldyBFcnJvcign55u45py65pyq5r+A5rS777yM5LiN6IO95oiq5Zu+Jyk7XG4gICAgaWYgKGNhcHR1cmluZy5oYXMoY2FtLnV1aWQpKSB0aHJvdyBuZXcgRXJyb3IoJ+ivpeebuOacuuW3suacieemu+Wxj+aIquWbvuS7u+WKoScpO1xuICAgIGNvbnN0IHdpZHRoID0gZmluaXRlKHAud2lkdGggPz8gNzIwLCAnd2lkdGgnKSxcbiAgICAgICAgaGVpZ2h0ID0gZmluaXRlKHAuaGVpZ2h0ID8/IDEyODAsICdoZWlnaHQnKSxcbiAgICAgICAgbWF4VyA9IGZpbml0ZShwLm1heFcgPz8gd2lkdGgsICdtYXhXJyk7XG4gICAgaWYgKFt3aWR0aCwgaGVpZ2h0LCBtYXhXXS5zb21lKChuKSA9PiAhTnVtYmVyLmlzSW50ZWdlcihuKSB8fCBuIDwgMSB8fCBuID4gNDA5NikgfHwgd2lkdGggKiBoZWlnaHQgPiA4Mzg4NjA4KVxuICAgICAgICB0aHJvdyBuZXcgRXJyb3IoJ+WIhui+qOeOh+mZkOWItiAxLi40MDk277yM5oC76K6hIDgzODg2MDgg5YOP57Sg5Lul5YaFJyk7XG4gICAgY29uc3QgcnQgPSBuZXcgY2MuUmVuZGVyVGV4dHVyZSgpLFxuICAgICAgICBvcmlnaW5hbCA9IGNhbS50YXJnZXRUZXh0dXJlO1xuICAgIGNvbnN0IHRpbWVyczogTm9kZUpTLlRpbWVvdXRbXSA9IFtdO1xuICAgIGxldCBoYW5kbGVyOiAoKCkgPT4gdm9pZCkgfCBudWxsID0gbnVsbDtcbiAgICBjb25zdCBzeW5jQ2FtZXJhID0gKCkgPT4ge1xuICAgICAgICAvLyBJbiBlZGl0IG1vZGUgdGhlIHRyYW5zZm9ybSBkaXJ0eSBmbGFnIG1heSBhbHJlYWR5IGhhdmUgYmVlbiBjb25zdW1lZCBieVxuICAgICAgICAvLyB0aGUgU2NlbmUgVmlldy4gUmVxdWVzdCBhbiB1bmNvbmRpdGlvbmFsIHZpZXcvcHJvamVjdGlvbiByZWZyZXNoIGZvciB0aGlzXG4gICAgICAgIC8vIHNwZWNpZmljIGdhbWUgY2FtZXJhIGJlZm9yZSB0aGUgcmVuZGVyIHRleHR1cmUgaXMgZHJhd24uXG4gICAgICAgIGNhbS5ub2RlLnVwZGF0ZVdvcmxkVHJhbnNmb3JtPy4oKTtcbiAgICAgICAgY2FtLmNhbWVyYT8udXBkYXRlKHRydWUpO1xuICAgIH07XG4gICAgY2FwdHVyaW5nLmFkZChjYW0udXVpZCk7XG4gICAgdHJ5IHtcbiAgICAgICAgcnQucmVzZXQoeyB3aWR0aCwgaGVpZ2h0IH0pO1xuICAgICAgICBjYW0udGFyZ2V0VGV4dHVyZSA9IHJ0O1xuICAgICAgICBzeW5jQ2FtZXJhKCk7XG4gICAgICAgIGNvbnN0IHBpeGVscyA9IGF3YWl0IG5ldyBQcm9taXNlPFVpbnQ4QXJyYXk+KChyZXNvbHZlLCByZWplY3QpID0+IHtcbiAgICAgICAgICAgIGxldCBmcmFtZXMgPSAwO1xuICAgICAgICAgICAgaGFuZGxlciA9ICgpID0+IHtcbiAgICAgICAgICAgICAgICBpZiAoKytmcmFtZXMgPCAyKSByZXR1cm47XG4gICAgICAgICAgICAgICAgY2MuZGlyZWN0b3Iub2ZmKGNjLkRpcmVjdG9yLkVWRU5UX0FGVEVSX0RSQVcsIGhhbmRsZXIpO1xuICAgICAgICAgICAgICAgIGhhbmRsZXIgPSBudWxsO1xuICAgICAgICAgICAgICAgIGlmIChjYW0udGFyZ2V0VGV4dHVyZSAhPT0gcnQgfHwgc2NlbmUgIT09IGNjLmRpcmVjdG9yLmdldFNjZW5lKCkpXG4gICAgICAgICAgICAgICAgICAgIHJldHVybiByZWplY3QobmV3IEVycm9yKCfmiKrlm77ml7bnm7jmnLrmiJblnLrmma/lj5HnlJ/lj5jljJYnKSk7XG4gICAgICAgICAgICAgICAgdHJ5IHtcbiAgICAgICAgICAgICAgICAgICAgcmVzb2x2ZShydC5yZWFkUGl4ZWxzKDAsIDAsIHdpZHRoLCBoZWlnaHQpKTtcbiAgICAgICAgICAgICAgICB9IGNhdGNoIChlKSB7XG4gICAgICAgICAgICAgICAgICAgIHJlamVjdChlKTtcbiAgICAgICAgICAgICAgICB9XG4gICAgICAgICAgICB9O1xuICAgICAgICAgICAgY2MuZGlyZWN0b3Iub24oY2MuRGlyZWN0b3IuRVZFTlRfQUZURVJfRFJBVywgaGFuZGxlcik7XG4gICAgICAgICAgICB0aW1lcnMucHVzaChzZXRUaW1lb3V0KCgpID0+IHJlamVjdChuZXcgRXJyb3IoJ+etieW+heebuOacuua4suafk+i2heaXticpKSwgMzUwMCkpO1xuICAgICAgICAgICAgY29uc3QgcmVuZGVyID0gKCkgPT4ge1xuICAgICAgICAgICAgICAgIHRyeSB7XG4gICAgICAgICAgICAgICAgICAgIHN5bmNDYW1lcmEoKTtcbiAgICAgICAgICAgICAgICAgICAgcmVwYWludChjYyk7XG4gICAgICAgICAgICAgICAgfSBjYXRjaCAoZSkge1xuICAgICAgICAgICAgICAgICAgICByZWplY3QoZSk7XG4gICAgICAgICAgICAgICAgfVxuICAgICAgICAgICAgfTtcbiAgICAgICAgICAgIGZvciAoY29uc3QgbXMgb2YgWzAsIDgwLCAyNTAsIDY1MF0pIHRpbWVycy5wdXNoKHNldFRpbWVvdXQocmVuZGVyLCBtcykpO1xuICAgICAgICB9KTtcbiAgICAgICAgaWYgKCFwaXhlbHMgfHwgcGl4ZWxzLmxlbmd0aCAhPT0gd2lkdGggKiBoZWlnaHQgKiA0KSB0aHJvdyBuZXcgRXJyb3IoJ+ebuOacuuWDj+e0oOaVsOaNrumVv+W6puW8guW4uCcpO1xuICAgICAgICBjb25zdCBmdWxsID0gZG9jdW1lbnQuY3JlYXRlRWxlbWVudCgnY2FudmFzJyk7XG4gICAgICAgIGZ1bGwud2lkdGggPSB3aWR0aDtcbiAgICAgICAgZnVsbC5oZWlnaHQgPSBoZWlnaHQ7XG4gICAgICAgIGNvbnN0IGN0eCA9IGZ1bGwuZ2V0Q29udGV4dCgnMmQnKSEsXG4gICAgICAgICAgICBpbWFnZSA9IGN0eC5jcmVhdGVJbWFnZURhdGEod2lkdGgsIGhlaWdodCk7XG4gICAgICAgIGZvciAobGV0IHkgPSAwOyB5IDwgaGVpZ2h0OyB5KyspIHtcbiAgICAgICAgICAgIGNvbnN0IHBvcyA9IChoZWlnaHQgLSB5IC0gMSkgKiB3aWR0aCAqIDQ7XG4gICAgICAgICAgICBpbWFnZS5kYXRhLnNldChwaXhlbHMuc3ViYXJyYXkocG9zLCBwb3MgKyB3aWR0aCAqIDQpLCB5ICogd2lkdGggKiA0KTtcbiAgICAgICAgfVxuICAgICAgICBjdHgucHV0SW1hZ2VEYXRhKGltYWdlLCAwLCAwKTtcbiAgICAgICAgY29uc3Qgb3V0cHV0ID0gZG9jdW1lbnQuY3JlYXRlRWxlbWVudCgnY2FudmFzJyk7XG4gICAgICAgIG91dHB1dC53aWR0aCA9IE1hdGgubWluKHdpZHRoLCBtYXhXKTtcbiAgICAgICAgb3V0cHV0LmhlaWdodCA9IE1hdGgubWF4KDEsIE1hdGgucm91bmQoKGhlaWdodCAqIG91dHB1dC53aWR0aCkgLyB3aWR0aCkpO1xuICAgICAgICBvdXRwdXQuZ2V0Q29udGV4dCgnMmQnKSEuZHJhd0ltYWdlKGZ1bGwsIDAsIDAsIG91dHB1dC53aWR0aCwgb3V0cHV0LmhlaWdodCk7XG4gICAgICAgIGNvbnN0IGJhc2U2NCA9IG91dHB1dC50b0RhdGFVUkwoJ2ltYWdlL2pwZWcnLCAwLjg4KS5zcGxpdCgnLCcpWzFdO1xuICAgICAgICBpZiAoIWJhc2U2NCkgdGhyb3cgbmV3IEVycm9yKCfmiKrlm77nvJbnoIHlpLHotKUnKTtcbiAgICAgICAgcmV0dXJuIHtcbiAgICAgICAgICAgIG9rOiB0cnVlLFxuICAgICAgICAgICAgc291cmNlOiAnY2FtZXJhJyxcbiAgICAgICAgICAgIGNhbWVyYTogY2FtLm5vZGUubmFtZSxcbiAgICAgICAgICAgIGNhbWVyYVV1aWQ6IGNhbS51dWlkLFxuICAgICAgICAgICAgdmlldzogY2FtLmNhbWVyYSA/IHtcbiAgICAgICAgICAgICAgICBwb3NpdGlvbjogeHl6KGNhbS5jYW1lcmEucG9zaXRpb24pLFxuICAgICAgICAgICAgICAgIGZvcndhcmQ6IHh5eihjYW0uY2FtZXJhLmZvcndhcmQpLFxuICAgICAgICAgICAgICAgIGFzcGVjdDogY2FtLmNhbWVyYS5hc3BlY3QsXG4gICAgICAgICAgICAgICAgZm92OiBjYW0uZm92LFxuICAgICAgICAgICAgICAgIG5lYXI6IGNhbS5uZWFyLFxuICAgICAgICAgICAgICAgIGZhcjogY2FtLmZhcixcbiAgICAgICAgICAgICAgICBwcm9qZWN0aW9uOiBjYW0ucHJvamVjdGlvbixcbiAgICAgICAgICAgIH0gOiBudWxsLFxuICAgICAgICAgICAgY2FudmFzV2lkdGg6IHdpZHRoLFxuICAgICAgICAgICAgY2FudmFzSGVpZ2h0OiBoZWlnaHQsXG4gICAgICAgICAgICBvdXRwdXRXaWR0aDogb3V0cHV0LndpZHRoLFxuICAgICAgICAgICAgb3V0cHV0SGVpZ2h0OiBvdXRwdXQuaGVpZ2h0LFxuICAgICAgICAgICAgZm9ybWF0OiAnaW1hZ2UvanBlZycsXG4gICAgICAgICAgICBieXRlczogTWF0aC5yb3VuZCgoYmFzZTY0Lmxlbmd0aCAqIDMpIC8gNCksXG4gICAgICAgICAgICBiYXNlNjQsXG4gICAgICAgIH07XG4gICAgfSBmaW5hbGx5IHtcbiAgICAgICAgZm9yIChjb25zdCB0aW1lciBvZiB0aW1lcnMpIGNsZWFyVGltZW91dCh0aW1lcik7XG4gICAgICAgIGlmIChoYW5kbGVyKSBjYy5kaXJlY3Rvci5vZmYoY2MuRGlyZWN0b3IuRVZFTlRfQUZURVJfRFJBVywgaGFuZGxlcik7XG4gICAgICAgIGNhcHR1cmluZy5kZWxldGUoY2FtLnV1aWQpO1xuICAgICAgICB0cnkge1xuICAgICAgICAgICAgaWYgKGNhbS50YXJnZXRUZXh0dXJlID09PSBydCkge1xuICAgICAgICAgICAgICAgIGNhbS50YXJnZXRUZXh0dXJlID0gb3JpZ2luYWw7XG4gICAgICAgICAgICAgICAgc3luY0NhbWVyYSgpO1xuICAgICAgICAgICAgfVxuICAgICAgICB9IGZpbmFsbHkge1xuICAgICAgICAgICAgcnQuZGVzdHJveSgpO1xuICAgICAgICB9XG4gICAgfVxufVxuXG4vLyBPbmUgc2NlbmUtcHJvY2VzcyBlbnRyeSwgd2l0aCBmaXhlZCByZWFkLCBwbGFuIGFuZCB2ZXJpZnkgYWN0aW9ucyBvbmx5LlxuLy8gUGVyc2lzdGVudCB3cml0ZXMgYXJlIGFsd2F5cyBkaXNwYXRjaGVkIGJ5IHRocmVlLW9wcyB2aWEgc2NlbmUvc2V0LXByb3BlcnR5LlxuZXhwb3J0IGFzeW5jIGZ1bmN0aW9uIHNjZW5lQ29tbWFuZChjYzogYW55LCBvcDogc3RyaW5nLCBwOiBQYXJhbXMpIHtcbiAgICBjb25zdCBzY2VuZSA9IGNjLmRpcmVjdG9yLmdldFNjZW5lKCk7XG4gICAgaWYgKCFzY2VuZSkgdGhyb3cgbmV3IEVycm9yKCflvZPliY3lnLrmma/mnKrlsLHnu6onKTtcbiAgICBpZiAoY3VycmVudCAmJiAhaXNMaXZlKGNjLCBjdXJyZW50KSkgZGlzcG9zZVRocmVlKCk7XG4gICAgc3dpdGNoIChvcCkge1xuICAgICAgICBjYXNlICdub2RlLmdldEJvdW5kcyc6XG4gICAgICAgICAgICByZXR1cm4gZ2V0Qm91bmRzKGNjLCByZXNvbHZlTm9kZShzY2VuZSwgcC5ub2RlKSwgcCk7XG4gICAgICAgIGNhc2UgJ21hdGVyaWFsLmluc3BlY3QnOlxuICAgICAgICBjYXNlICdtb2RlbC5pbnNwZWN0JzpcbiAgICAgICAgICAgIHJldHVybiBpbnNwZWN0KGNjLCBzY2VuZSwgcmVzb2x2ZU5vZGUoc2NlbmUsIHAubm9kZSksIHAsIG9wID09PSAnbW9kZWwuaW5zcGVjdCcpO1xuICAgICAgICBjYXNlICdhbmltYXRpb24ucHJldmlldyc6XG4gICAgICAgICAgICByZXR1cm4gcHJldmlldyhjYywgc2NlbmUsIHApO1xuICAgICAgICBjYXNlICdzY2VuZS5jYXB0dXJlJzpcbiAgICAgICAgICAgIHJldHVybiBjYXB0dXJlKGNjLCBzY2VuZSwgcCk7XG4gICAgICAgIGNhc2UgJ2JlZm9yZSc6XG4gICAgICAgIGNhc2UgJ3ZlcmlmeSc6XG4gICAgICAgICAgICByZXR1cm4gdmFsaWRhdGVQbGFuKGNjLCBzY2VuZSwgcCwgb3AgPT09ICdiZWZvcmUnKTtcbiAgICAgICAgZGVmYXVsdDoge1xuICAgICAgICAgICAgY29uc3QgZGF0YSA9IHBsYW4oY2MsIHNjZW5lLCBvcCwgcCk7XG4gICAgICAgICAgICBkYXRhLmNoYW5nZXMgPSBkYXRhLmNoYW5nZXMuZmlsdGVyKCh3OiBXcml0ZSkgPT4gIW5lYXIody5iZWZvcmUsIHcudmFsdWUpKTtcbiAgICAgICAgICAgIHJldHVybiB7XG4gICAgICAgICAgICAgICAgLi4uZGF0YSxcbiAgICAgICAgICAgICAgICBzY2VuZTogc2NlbmUudXVpZCxcbiAgICAgICAgICAgICAgICBvcHRpb25zOiB7IHJlY3Vyc2l2ZTogcC5yZWN1cnNpdmUsIGluY2x1ZGVJbmFjdGl2ZTogcC5pbmNsdWRlSW5hY3RpdmUgfSxcbiAgICAgICAgICAgIH07XG4gICAgICAgIH1cbiAgICB9XG59XG5cbmV4cG9ydCBjb25zdCB0aHJlZU1ldGhvZHMgPSB7XG4gICAgYXN5bmMgdGhyZWVEKG9wOiBzdHJpbmcsIHA6IFBhcmFtcykge1xuICAgICAgICB0cnkge1xuICAgICAgICAgICAgcmV0dXJuIHsgb2s6IHRydWUsIGRhdGE6IGF3YWl0IHNjZW5lQ29tbWFuZChjY0VuZ2luZSgpLCBvcCwgcCkgfTtcbiAgICAgICAgfSBjYXRjaCAoZTogYW55KSB7XG4gICAgICAgICAgICByZXR1cm4geyBvazogZmFsc2UsIGVycm9yOiBlPy5tZXNzYWdlIHx8IFN0cmluZyhlKSB9O1xuICAgICAgICB9XG4gICAgfSxcbn07XG4iXX0=