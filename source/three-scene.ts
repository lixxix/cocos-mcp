import { join } from 'path';
import { Axis, V3, axes, Box, alignOffsets, close, corners, finite, frame, union, vec, xyz } from './three-math';

type Params = Record<string, any>;
type Write = { uuid: string; path: string; type: string; before: V3 | number; value: V3 | number };
let engine: any;
function ccEngine(): any {
    if (!engine) {
        const dir = join(Editor.App.path, 'node_modules');
        if (module.paths && !module.paths.includes(dir)) module.paths.push(dir);
        engine = require('cc');
    }
    return engine;
}
function walk(n: any, visitor: (node: any) => void) {
    visitor(n);
    for (const child of n.children || []) walk(child, visitor);
}
function nodePath(n: any) {
    const path: string[] = [];
    for (let x = n; x?.parent; x = x.parent) path.unshift(x.name);
    return path.join('/');
}
function resolveNode(scene: any, id: unknown, allowComponent = false): any {
    if (typeof id !== 'string' || !id.trim()) throw new Error('需要节点 UUID 或完整路径');
    const p = id.trim().replace(/^\/+|\/+$/g, '');
    const paths: any[] = [];
    let exact: any;
    walk(scene, (n) => {
        if (n.uuid === id || (allowComponent && n.components?.some((c: any) => c.uuid === id))) exact = n;
        else if (n !== scene && (nodePath(n) === p || scene.name + '/' + nodePath(n) === p)) paths.push(n);
    });
    if (!exact && paths.length > 1) throw new Error('同名路径不唯一，请用 UUID：' + id);
    const found = exact || paths[0];
    if (!found || found === scene) throw new Error('找不到目标节点：' + id);
    return found;
}
function cameraOf(cc: any, scene: any, id: string) {
    const node = resolveNode(scene, id, true);
    const comps = node.getComponents(cc.Camera);
    const cam = comps.find((c: any) => c.uuid === id) || (comps.length === 1 ? comps[0] : null);
    if (!cam) throw new Error('未找到唯一的相机组件');
    return cam;
}
function inverse(cc: any, n: any) {
    const matrix = n.worldMatrix;
    const det = cc.Mat4.determinant(matrix);
    if (!Number.isFinite(det) || Math.abs(det) < 1e-12) throw new Error('不可逆的节点变换：' + nodePath(n));
    return cc.Mat4.invert(new cc.Mat4(), matrix);
}
function point(cc: any, p: V3, m: any) {
    return xyz(cc.Vec3.transformMat4(new cc.Vec3(), p, m));
}
function cornersOfAabb(box: any) {
    const c = box.center,
        e = box.halfExtents;
    if (!c || !e || axes.some((k) => !Number.isFinite(c[k]) || !Number.isFinite(e[k]) || e[k] < 0)) return [];
    return corners({ x: c.x - e.x, y: c.y - e.y, z: c.z - e.z }, { x: c.x + e.x, y: c.y + e.y, z: c.z + e.z });
}
function renderers(cc: any, node: any, p: Params) {
    return (
        p.recursive === false
            ? node.getComponents(cc.MeshRenderer)
            : node.getComponentsInChildren(cc.MeshRenderer)
    ).filter((r: any) => p.includeInactive === true || r.enabledInHierarchy !== false);
}
function getBounds(cc: any, node: any, p: Params, strict = false) {
    const space = p.space || 'world';
    if (!['world', 'local'].includes(space)) throw new Error('space 必须是 world 或 local');
    const inv = space === 'local' ? inverse(cc, node) : null;
    const sampleFrame = cc.director.getTotalFrames?.() ?? null;
    const points: V3[] = [],
        sources: any[] = [],
        missing: any[] = [];
    for (const renderer of renderers(cc, node, p)) {
        const model = renderer.model,
            mesh = renderer.mesh;
        const skinned = !!(cc.SkinnedMeshRenderer && renderer instanceof cc.SkinnedMeshRenderer);
        const id = { node: renderer.node.uuid, path: nodePath(renderer.node), renderer: renderer.uuid, skinned };
        let pts: V3[] = [],
            source = '';
        if (skinned) {
            // Animated model bounds are pose-specific. Never use the bind mesh as a substitute.
            if (model && renderer.enabledInHierarchy !== false) {
                try {
                    model.updateTransform?.(sampleFrame ?? 0);
                    pts = model.worldBounds ? cornersOfAabb(model.worldBounds) : [];
                    source = inv ? 'pose-world-aabb-projected' : 'pose-world-aabb';
                } catch {
                    pts = [];
                }
            }
        } else {
            const min = mesh?.minPosition,
                max = mesh?.maxPosition;
            let raw: V3[] = [];
            if (min && max) {
                raw = corners(min, max);
                source = 'mesh';
            } else if (model?.modelBounds) {
                raw = cornersOfAabb(model.modelBounds);
                source = 'model';
            }
            // Transform the original eight corners. Transforming the world AABB back to
            // local space would inflate the result under rotated parents.
            if (raw.length) pts = raw.map((v) => point(cc, v, renderer.node.worldMatrix));
        }
        if (!pts.length) {
            missing.push({ ...id, reason: skinned ? 'pose-not-ready' : 'mesh-not-ready' });
            continue;
        }
        if (inv) pts = pts.map((v) => point(cc, v, inv));
        points.push(...pts);
        sources.push({ ...id, source });
    }
    const ready = !!points.length && !missing.length;
    if (strict && !ready)
        throw new Error('包围盒未就绪，取消写入：' + nodePath(node) + ' ' + JSON.stringify(missing.slice(0, 5)));
    return {
        node: node.uuid,
        path: nodePath(node),
        space,
        pose: 'current',
        sampleFrame,
        ready,
        sources,
        missing,
        reason: ready ? null : missing.length ? 'incomplete' : 'no-renderers',
        ...(points.length ? union(points) : {}),
    };
}
const q4 = (v: any) => ({ ...xyz(v), w: v.w });
function pose(node: any) {
    return {
        uuid: node.uuid,
        parent: node.parent?.uuid || null,
        position: xyz(node.position),
        rotation: xyz(node.eulerAngles),
        quaternion: q4(node.rotation),
        scale: xyz(node.scale),
        worldPosition: xyz(node.worldPosition),
        worldRotation: q4(node.worldRotation),
        worldScale: xyz(node.worldScale),
    };
}
function near(a: any, b: any) {
    return typeof a === 'number'
        ? typeof b === 'number' && close(a, b)
        : !!a && !!b && axes.every((k) => typeof b[k] === 'number' && close(a[k], b[k]));
}
function sameRotation(a: any, b: any) {
    const dot = a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w;
    const sign = dot < 0 ? -1 : 1;
    return ['x', 'y', 'z', 'w'].every((k) => close(a[k], sign * b[k]));
}
function parentPoint(cc: any, n: any, desired: V3) {
    return n.parent ? point(cc, desired, inverse(cc, n.parent)) : desired;
}
function write(n: any, path: string, before: any, value: any): Write {
    return { uuid: n.uuid, path, type: typeof value === 'number' ? 'Number' : 'cc.Vec3', before, value };
}
function translate(cc: any, n: any, world: V3) {
    return write(n, 'position', xyz(n.position), vec(parentPoint(cc, n, world), 'localPosition'));
}
function transformPlan(cc: any, n: any, p: Params): Params {
    const { Vec3, Quat, Mat4 } = cc;
    if (!['world', 'local'].includes(p.space ?? 'local')) throw new Error('space 需要 local 或 world');
    const world = p.space === 'world';
    if (p.quaternion !== undefined && p.rotation !== undefined) throw new Error('欧拉角和四元数不能同时指定');
    const changes: Write[] = [];
    const before = pose(n);
    let q: any, scale: any;
    if (p.rotation !== undefined) {
        const e = vec(p.rotation, 'rotation');
        q = Quat.fromEuler(new Quat(), e.x, e.y, e.z);
    } else if (p.quaternion !== undefined) {
        const v = vec(p.quaternion, 'quaternion'),
            w = finite(p.quaternion.w, 'quaternion.w');
        if (Math.hypot(v.x, v.y, v.z, w) < 1e-8) throw new Error('零四元数无效');
        q = Quat.normalize(new Quat(), new Quat(v.x, v.y, v.z, w));
    }
    if (p.position !== undefined) {
        const pos = vec(p.position, 'position');
        changes.push(world ? translate(cc, n, pos) : write(n, 'position', before.position, pos));
    }
    if (p.scale !== undefined) scale = vec(p.scale, 'scale');
    const goal: Params = {};
    if (q) goal[world ? 'worldRotation' : 'quaternion'] = q4(q);
    if (scale) goal[world ? 'worldScale' : 'scale'] = scale;
    if (p.position !== undefined) goal[world ? 'worldPosition' : 'position'] = xyz(p.position);
    if (world && n.parent && (scale || q)) {
        const parentInverse = inverse(cc, n.parent);
        const localRot = q
            ? Quat.multiply(new Quat(), Quat.invert(new Quat(), n.parent.worldRotation), q)
            : n.rotation;
        if (scale) {
            // A rotated child under a nonuniform parent can require a shear. Creator
            // only persists TRS: reject an unrepresentable request before changing it.
            if (axes.some((k) => scale[k] <= 0))
                throw new Error('世界缩放需要正数。镜像或零缩放请显式用局部空间。');
            const m = Mat4.fromRTS(new Mat4(), q || n.worldRotation, new Vec3(), scale);
            const local = Mat4.multiply(new Mat4(), parentInverse, m);
            const s = new Vec3(),
                tr = new Vec3();
            Mat4.toRTS(local, null, tr, s);
            const reconstructed = Mat4.fromRTS(new Mat4(), localRot, tr, s);
            if (!Mat4.equals(reconstructed, local, 1e-5))
                throw new Error('父级缩放导致剪切或镜像，目标世界变换无法无损表达');
            scale = vec(s, 'localScale');
        }
        if (q) q = localRot;
    }
    if (q) {
        const e = Quat.toEuler(new Vec3(), q);
        if (!sameRotation(Quat.fromEuler(new Quat(), e.x, e.y, e.z), q))
            throw new Error('当前欧拉角转换存在精度损失，取消写入');
        changes.push(write(n, 'eulerAngles', before.rotation, vec(e, 'rotation')));
    }
    if (scale) changes.push(write(n, 'scale', before.scale, scale));
    if (!changes.length) throw new Error('至少指定 position、rotation、quaternion、scale 之一');
    return { changes, targets: [{ before, goal }] };
}
function plan(cc: any, scene: any, op: string, p: Params): Params {
    if (op === 'node.setTransform') return transformPlan(cc, resolveNode(scene, p.node), p);
    const bounds = (node: any): Box => getBounds(cc, node, { ...p, space: 'world' }, true) as Box;
    const changes: Write[] = [],
        targets: any[] = [];
    function shift(n: any, axis: Axis, distance: number) {
        const world = xyz(n.worldPosition);
        world[axis] += distance;
        changes.push(translate(cc, n, world));
        targets.push({ before: pose(n), goal: { worldPosition: world } });
    }
    if (op === 'node.snapGround') {
        const n = resolveNode(scene, p.node),
            b = bounds(n);
        const ground = finite(p.groundY ?? 0, 'groundY') + finite(p.offset ?? 0, 'offset');
        shift(n, 'y', ground - b.min.y);
        return { changes, targets, ground, previousBottom: b.min.y };
    }
    if (op === 'node.align') {
        if (!Array.isArray(p.nodes) || p.nodes.length < 2 || p.nodes.length > 128)
            throw new Error('nodes 需要 2 到 128 个目标');
        const ns = p.nodes.map((id: string) => resolveNode(scene, id));
        const set = new Set(ns);
        if (ns.length !== set.size) throw new Error('排列目标重复');
        for (const n of ns)
            for (let x = n.parent; x; x = x.parent) if (set.has(x)) throw new Error('不能同时排列祖先和后代');
        const offsets = alignOffsets(ns.map(bounds), p.axis ?? 'x', p.mode ?? 'center', p.gap ?? 0);
        ns.forEach((n: any, i: number) => shift(n, p.axis ?? 'x', offsets[i]));
        return { changes, targets, offsets };
    }
    if (op !== 'camera.frameTarget') throw new Error('未知 3D 操作');
    const cam = cameraOf(cc, scene, p.camera),
        n = cam.node,
        target = resolveNode(scene, p.node);
    for (let x = target; x; x = x.parent) if (x === n) throw new Error('相机不能取景其自身或其子节点');
    const b = bounds(target),
        rot = n.worldRotation,
        inv = cc.Quat.invert(new cc.Quat(), rot);
    const local = corners(b.min, b.max).map((v) =>
        cc.Vec3.transformQuat(new cc.Vec3(), cc.Vec3.subtract(new cc.Vec3(), v, b.center), inv)
    );
    const aspect = p.aspect ?? cam.camera?.aspect ?? 16 / 9;
    const fit = frame(local, aspect, p.padding ?? 0.1, cam.fov, cam.fovAxis, cam.projection === 0);
    const v = cc.Vec3.transformQuat(new cc.Vec3(), new cc.Vec3(0, 0, fit.distance), rot);
    const worldPosition = xyz(cc.Vec3.add(v, v, b.center));
    targets.push({ before: pose(n), goal: { worldPosition } });
    changes.push(translate(cc, n, worldPosition));
    const idx = n.components.indexOf(cam);
    if (idx < 0) throw new Error('相机已失效');
    const update = (k: string, value: number) =>
        changes.push(write(n, 'components.' + idx + '.' + k, cam[k], value));
    if (fit.orthoHeight !== null) update('orthoHeight', fit.orthoHeight);
    if (cam.far < fit.far) update('far', fit.far);
    if (cam.near > fit.near) update('near', fit.near);
    return { changes, targets, camera: cam.uuid, target: target.uuid, fit };
}
function inspect(cc: any, scene: any, node: any, p: Params, model: boolean) {
    const renderersOut: any[] = [],
        materials = new Map<string, any>(),
        textures = new Map<string, any>(),
        animations: any[] = [],
        sockets: any[] = [];
    const asset = (a: any) =>
        !a ? null : { uuid: a.uuid || a._uuid || null, name: a.name || '', type: cc.js?.getClassName?.(a) || '' };
    const identity = (a: any) => a.uuid || a._uuid || a;
    const serialize = (v: any): any => {
        if (v === undefined || v === null) return null;
        if (['string', 'boolean', 'number'].includes(typeof v)) return v;
        if ((cc.TextureBase && v instanceof cc.TextureBase) || v?.uuid || v?._uuid) {
            if (Number.isFinite(v.width) && Number.isFinite(v.height))
                textures.set(identity(v), { ...asset(v), width: v.width, height: v.height });
            return asset(v);
        }
        if (Array.isArray(v) || ArrayBuffer.isView(v))
            return Array.from(v as any)
                .slice(0, 32)
                .map(serialize);
        const out: Params = {};
        for (const k of ['x', 'y', 'z', 'w', 'r', 'g', 'b', 'a', 'width', 'height'])
            if (typeof v[k] === 'number') out[k] = v[k];
        return Object.keys(out).length ? out : { type: cc.js?.getClassName?.(v) || 'unknown' };
    };
    const sharing = new Map<any, number>();
    for (const r of scene.getComponentsInChildren(cc.MeshRenderer)) {
        for (const m of r.sharedMaterials || []) if (m) sharing.set(m, (sharing.get(m) || 0) + 1);
    }
    for (const r of renderers(cc, node, { ...p, includeInactive: true })) {
        if (p.renderer && p.renderer !== r.uuid) continue;
        const slots: any[] = [];
        const shared = r.sharedMaterials || [];
        for (let i = 0; i < shared.length; i++) {
            if (p.slot !== undefined && p.slot !== i) continue;
            // Accessing renderer.material(s) would allocate a local instance.
            const base = r.getSharedMaterial(i),
                m = r.getRenderMaterial(i);
            slots.push({
                index: i,
                shared: asset(base),
                material: asset(m),
                instance: !!m && m !== base,
                sharedSlots: sharing.get(base) || 0,
            });
            if (!m || materials.has(identity(m))) continue;
            const properties = (m.passes || []).map((pass: any, idx: number) => {
                const values: Params = Object.create(null);
                for (const key of Object.keys(pass.properties || {})) {
                    try {
                        values[key] = serialize(m.getProperty(key, idx));
                    } catch {
                        values[key] = { unavailable: true };
                    }
                }
                return values;
            });
            materials.set(identity(m), { ...asset(m), effect: m.effectName, technique: m.technique, properties });
        }
        if (p.slot !== undefined && !slots.length) continue;
        renderersOut.push({
            uuid: r.uuid,
            node: r.node.uuid,
            path: nodePath(r.node),
            mesh: asset(r.mesh),
            primitives: r.mesh?.struct?.primitives?.length ?? 0,
            skeleton: asset(r.skeleton),
            joints: r.skeleton?.joints?.slice(0, 1024),
            slots,
        });
    }
    if (!renderersOut.length && !model) throw new Error('没有匹配的渲染器或材质槽');
    if (model) {
        for (const a of node.getComponentsInChildren(cc.Animation)) {
            for (const c of a.clips || [])
                if (c)
                    animations.push({ ...asset(c), node: a.node.uuid, duration: c.duration, sample: c.sample });
            for (const s of a.sockets || []) sockets.push({ path: s.path, target: s.target?.uuid || null });
        }
    }
    return {
        source: 'editor-instance',
        node: node.uuid,
        renderers: renderersOut,
        materials: [...materials.values()],
        textures: [...textures.values()],
        ...(model
            ? {
                  animations,
                  sockets,
                  meshCount: renderersOut.filter((r) => r.mesh).length,
                  bounds: getBounds(cc, node, p),
              }
            : {}),
    };
}

function validatePlan(cc: any, scene: any, plan: Params, before: boolean) {
    if (!plan || plan.scene !== scene.uuid) throw new Error('编辑文档已切换');
    const mismatch: string[] = [],
        actual: any[] = [];
    for (const target of plan.targets) {
        const n = resolveNode(scene, target.before.uuid),
            now: Params = pose(n),
            expected = before ? target.before : target.goal;
        if (now.parent !== target.before.parent) mismatch.push(n.uuid + ':parent');
        for (const key of ['position', 'quaternion', 'scale', 'worldPosition', 'worldRotation', 'worldScale']) {
            if (!expected[key]) continue;
            const eq = key === 'quaternion' || key === 'worldRotation' ? sameRotation : near;
            if (!eq(now[key], expected[key])) mismatch.push(n.uuid + ':' + key);
        }
        actual.push(now);
    }
    for (const w of plan.changes) {
        const m = /^components\.(\d+)\.(near|far|orthoHeight)$/.exec(w.path);
        if (!m) continue;
        const c = resolveNode(scene, w.uuid).components[Number(m[1])];
        if (c?.uuid !== plan.camera || !near(before ? w.before : w.value, c?.[m[2]]))
            mismatch.push(w.uuid + ':' + w.path);
    }
    let groundError: number | undefined;
    if (plan.ground !== undefined && !before) {
        const n = resolveNode(scene, plan.targets[0].before.uuid);
        const box = getBounds(cc, n, plan.options, true) as Box;
        groundError = box.min.y - plan.ground;
        if (!close(box.min.y, plan.ground)) mismatch.push(n.uuid + ':bottom');
    }
    return { verified: mismatch.length === 0, mismatch, actual, groundError };
}

function repaint(cc: any) {
    const engine = (globalThis as any).cce?.Engine;
    if (engine?.repaintInEditMode) engine.repaintInEditMode();
    else cc.game?.step?.();
}
interface Preview {
    scene: any;
    original: any;
    clone: any;
    state: any;
    name: string;
    time: number;
    duration: number;
    playing: boolean;
    updated: number;
    expires: number;
    timer?: NodeJS.Timeout;
}
let current: Preview | undefined;
function isLive(cc: any, p: Preview) {
    return p.scene === cc.director.getScene() && cc.isValid(p.original, true) && cc.isValid(p.clone, true);
}
export function disposeThree() {
    const item = current;
    current = undefined;
    if (item?.timer) clearInterval(item.timer);
    if (item?.clone?.isValid !== false && item?.clone) {
        item.clone.active = false;
        item.clone.removeFromParent();
        item.clone.destroy();
    }
}
function sample(cc: any, item: Preview) {
    // A direct clip evaluator writes the clone's TRS immediately. In the editor
    // an AnimationState would enqueue a pose in a global blend buffer which
    // need not be applied on a repaint, and baked playback needs onPlay hooks.
    if (item.state.evaluate) item.state.evaluate(item.time);
    else {
        item.state.setTime(item.time);
        item.state.sample();
    }
    repaint(cc);
}
function preview(cc: any, scene: any, p: Params) {
    if (current && !isLive(cc, current)) disposeThree();
    const action = p.action ?? 'sample';
    if (action === 'stop' && !current) return { stopped: true };
    const n = resolveNode(scene, p.node);
    if (!['stop', 'pause', 'sample', 'play', 'status'].includes(action)) throw new Error('未知动画操作');
    if (['pause', 'stop', 'status'].includes(action)) {
        if (!current || current.original !== n) throw new Error('该节点没有活动预览');
        if (action === 'stop') {
            disposeThree();
            repaint(cc);
            return { node: n.uuid, stopped: true };
        }
        if (action === 'pause') current.playing = false;
    } else {
        const matches: any[] = [];
        for (const a of n.getComponentsInChildren(cc.Animation)) {
            for (const c of a.clips || [])
                if (c && (c.name === p.clip || c.uuid === p.clip)) matches.push({ a, c });
        }
        if (matches.length !== 1) throw new Error('动作不存在或不唯一，请指定动画根节点和单个 clip');
        const { a, c } = matches[0];
        if (c.containsAnyEmbeddedPlayer?.()) throw new Error('带嵌入播放器的动作不允许在编辑场景采样');
        if (!Number.isFinite(c.duration) || c.duration <= 0) throw new Error('动画时长无效');
        const resume = action === 'play' && current?.original === n && current?.name === c.name;
        const t = finite(p.time ?? (resume ? current!.time : 0), 'time');
        if (t < 0 || t > c.duration) throw new Error('time 必须位于动作有效时长内');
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
                const flags = cc.CCObjectFlags || cc.CCObject?.Flags || cc.Object?.Flags;
                if (!flags?.DontSave) throw new Error('无法隔离预览对象，未修改场景');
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
                const width = getBounds(cc, n, {}).size?.x || 1;
                const position = xyz(n.worldPosition);
                position.x += width * 1.2;
                clone.setWorldPosition(position.x, position.y, position.z);
                const state =
                    c.createEvaluator?.({ target: actor.node }) ||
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
                    } catch {
                        disposeThree();
                    }
                }, 40);
            } catch (e) {
                if (current) disposeThree();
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
        } catch (e) {
            disposeThree();
            throw e;
        }
    }
    const item = current!;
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
        position: xyz(item.clone.worldPosition),
    };
}

const capturing = new Set<string>();
async function capture(cc: any, scene: any, p: Params) {
    const cam = cameraOf(cc, scene, p.camera);
    if (!cam.enabledInHierarchy) throw new Error('相机未激活，不能截图');
    if (capturing.has(cam.uuid)) throw new Error('该相机已有离屏截图任务');
    const width = finite(p.width ?? 720, 'width'),
        height = finite(p.height ?? 1280, 'height'),
        maxW = finite(p.maxW ?? width, 'maxW');
    if ([width, height, maxW].some((n) => !Number.isInteger(n) || n < 1 || n > 4096) || width * height > 8388608)
        throw new Error('分辨率限制 1..4096，总计 8388608 像素以内');
    const rt = new cc.RenderTexture(),
        original = cam.targetTexture;
    const timers: NodeJS.Timeout[] = [];
    let handler: (() => void) | null = null;
    const syncCamera = () => {
        // In edit mode the transform dirty flag may already have been consumed by
        // the Scene View. Request an unconditional view/projection refresh for this
        // specific game camera before the render texture is drawn.
        cam.node.updateWorldTransform?.();
        cam.camera?.update(true);
    };
    capturing.add(cam.uuid);
    try {
        rt.reset({ width, height });
        cam.targetTexture = rt;
        syncCamera();
        const pixels = await new Promise<Uint8Array>((resolve, reject) => {
            let frames = 0;
            handler = () => {
                if (++frames < 2) return;
                cc.director.off(cc.Director.EVENT_AFTER_DRAW, handler);
                handler = null;
                if (cam.targetTexture !== rt || scene !== cc.director.getScene())
                    return reject(new Error('截图时相机或场景发生变化'));
                try {
                    resolve(rt.readPixels(0, 0, width, height));
                } catch (e) {
                    reject(e);
                }
            };
            cc.director.on(cc.Director.EVENT_AFTER_DRAW, handler);
            timers.push(setTimeout(() => reject(new Error('等待相机渲染超时')), 3500));
            const render = () => {
                try {
                    syncCamera();
                    repaint(cc);
                } catch (e) {
                    reject(e);
                }
            };
            for (const ms of [0, 80, 250, 650]) timers.push(setTimeout(render, ms));
        });
        if (!pixels || pixels.length !== width * height * 4) throw new Error('相机像素数据长度异常');
        const full = document.createElement('canvas');
        full.width = width;
        full.height = height;
        const ctx = full.getContext('2d')!,
            image = ctx.createImageData(width, height);
        for (let y = 0; y < height; y++) {
            const pos = (height - y - 1) * width * 4;
            image.data.set(pixels.subarray(pos, pos + width * 4), y * width * 4);
        }
        ctx.putImageData(image, 0, 0);
        const output = document.createElement('canvas');
        output.width = Math.min(width, maxW);
        output.height = Math.max(1, Math.round((height * output.width) / width));
        output.getContext('2d')!.drawImage(full, 0, 0, output.width, output.height);
        const base64 = output.toDataURL('image/jpeg', 0.88).split(',')[1];
        if (!base64) throw new Error('截图编码失败');
        return {
            ok: true,
            source: 'camera',
            camera: cam.node.name,
            cameraUuid: cam.uuid,
            view: cam.camera ? {
                position: xyz(cam.camera.position),
                forward: xyz(cam.camera.forward),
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
    } finally {
        for (const timer of timers) clearTimeout(timer);
        if (handler) cc.director.off(cc.Director.EVENT_AFTER_DRAW, handler);
        capturing.delete(cam.uuid);
        try {
            if (cam.targetTexture === rt) {
                cam.targetTexture = original;
                syncCamera();
            }
        } finally {
            rt.destroy();
        }
    }
}

// One scene-process entry, with fixed read, plan and verify actions only.
// Persistent writes are always dispatched by three-ops via scene/set-property.
export async function sceneCommand(cc: any, op: string, p: Params) {
    const scene = cc.director.getScene();
    if (!scene) throw new Error('当前场景未就绪');
    if (current && !isLive(cc, current)) disposeThree();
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
            data.changes = data.changes.filter((w: Write) => !near(w.before, w.value));
            return {
                ...data,
                scene: scene.uuid,
                options: { recursive: p.recursive, includeInactive: p.includeInactive },
            };
        }
    }
}

export const threeMethods = {
    async threeD(op: string, p: Params) {
        try {
            return { ok: true, data: await sceneCommand(ccEngine(), op, p) };
        } catch (e: any) {
            return { ok: false, error: e?.message || String(e) };
        }
    },
};
