// Geometry calculations shared by the scene worker and regression tests.
// Distances use Creator world units. Orthographic height is a half-height.
export type Axis = 'x' | 'y' | 'z';
export type V3 = { x: number; y: number; z: number };
export type Box = { min: V3; max: V3; size: V3; center: V3 };
export const axes: Axis[] = ['x', 'y', 'z'];
export const xyz = (v: V3): V3 => ({ x: v.x, y: v.y, z: v.z });
export function finite(v: unknown, label: string): number {
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(label + ' 必须是有限数值');
    return v;
}
export function vec(v: any, label: string): V3 {
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(label + ' 需要 {x,y,z}');
    for (const key of axes) finite(v[key], label + '.' + key);
    return xyz(v);
}
export const close = (a: number, b: number) =>
    Math.abs(a - b) <= 1e-5 + Math.max(Math.abs(a), Math.abs(b)) * 2e-6;
export function union(points: V3[]): Box {
    if (!points.length) throw new Error('没有可计算的点');
    const min = xyz(points[0]),
        max = xyz(min);
    for (const p of points)
        for (const key of axes) {
            finite(p[key], '包围盒 ' + key);
            min[key] = Math.min(min[key], p[key]);
            max[key] = Math.max(max[key], p[key]);
        }
    const size = xyz(min),
        center = xyz(min);
    for (const key of axes) {
        size[key] = max[key] - min[key];
        center[key] = (max[key] + min[key]) / 2;
    }
    return { min, max, center, size };
}
export function corners(min: V3, max: V3) {
    const out: V3[] = [];
    for (const x of [min.x, max.x])
        for (const y of [min.y, max.y]) for (const z of [min.z, max.z]) out.push({ x, y, z });
    return out;
}
export function alignOffsets(boxes: Box[], axis: Axis, mode: string, gap = 0): number[] {
    if (boxes.length < 2 || !axes.includes(axis)) throw new Error('排列需要两个以上节点及 x、y 或 z 轴');
    if (!['min', 'center', 'max', 'distribute'].includes(mode))
        throw new Error('mode 必须为 min、center、max 或 distribute');
    if (mode === 'distribute') {
        finite(gap, 'gap');
        let cursor = boxes[0].min[axis];
        return boxes.map((b) => {
            const delta = cursor - b.min[axis];
            cursor += b.size[axis] + gap;
            return delta;
        });
    }
    const edge = mode as 'min' | 'center' | 'max';
    return boxes.map((b) => boxes[0][edge][axis] - b[edge][axis]);
}

// points are offsets from the target centre, rotated into camera axes.
// A Cocos camera looks down its local -Z. Fit each corner at its own depth.
export function frame(points: V3[], aspect: number, padding: number, fov: number, axis: number, ortho: boolean) {
    if (
        !points.length ||
        finite(aspect, 'aspect') <= 0 ||
        aspect > 100 ||
        finite(padding, 'padding') < 0 ||
        padding >= 0.5
    )
        throw new Error('需要有效画幅比例和 [0,0.5) 的单侧留白');
    if (!ortho && (finite(fov, 'fov') <= 0 || fov >= 180)) throw new Error('无效的透视 FOV');
    const ty = ortho ? 1 : Math.tan((fov * Math.PI) / 360) / (axis === 1 ? aspect : 1);
    const span = 1 - padding * 2;
    let extent = 0,
        minZ = Infinity,
        maxZ = -Infinity,
        distance = 0;
    for (const p of points) {
        vec(p, '相机空间角点');
        minZ = Math.min(minZ, p.z);
        maxZ = Math.max(maxZ, p.z);
        const r = Math.max(Math.abs(p.x) / aspect, Math.abs(p.y));
        extent = Math.max(extent, r);
        distance = Math.max(distance, p.z + r / (ty * span));
    }
    if (ortho) distance = maxZ + Math.max(1, extent * 2);
    const margin = Math.max(0.01, extent * 0.01);
    distance = Math.max(distance, maxZ + margin);
    const orthoHeight = ortho ? Math.max(0.01, extent / span) : null;
    const near = Math.max(0.001, (distance - maxZ) * 0.5);
    const far = Math.max(near + 1, (distance - minZ) * 1.25);
    const occupancy = Math.max(
        ...points.map(
            (p) => Math.max(Math.abs(p.y), Math.abs(p.x) / aspect) / (orthoHeight ?? (distance - p.z) * ty)
        )
    );
    if (![near, far, distance, occupancy].every(Number.isFinite)) throw new Error('相机参数不可表示');
    return { distance, orthoHeight, near, far, occupancy, aspect, padding };
}
