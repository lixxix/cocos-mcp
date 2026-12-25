import { dirname, resolve } from 'path';
import { mkdir, writeFile } from 'fs/promises';
import type { OperationDefinition } from './operations';
import { inspectAsset } from './three-model';

type Params = Record<string, any>;
const str = (description: string) => ({ type: 'string', minLength: 1, description });
const num = (description: string) => ({ type: 'number', description });
const bool = (description: string) => ({ type: 'boolean', description });
const choice = (description: string, ...values: string[]) => ({ ...str(description), enum: values });
const vector = (description: string, quaternion = false) => ({
    type: 'object',
    description,
    additionalProperties: false,
    required: quaternion ? ['x', 'y', 'z', 'w'] : ['x', 'y', 'z'],
    properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        z: { type: 'number' },
        ...(quaternion ? { w: { type: 'number' } } : {}),
    },
});
const node = str('节点 UUID 或从场景根开始的唯一路径');
const camera = str('相机节点 UUID、唯一路径或相机组件 UUID');
const dryRun = bool('true 只返回变更建议，false 经编辑器消息写入并回读');
const space = choice('坐标系', 'local', 'world');
const children = {
    recursive: bool('包含子节点，默认 true'),
    includeInactive: bool('包括未激活的网格，默认 false'),
};
const idProps = { node, uuid: str('node 的 UUID 别名') };

async function scene(method: string, p: Params) {
    const reply: any = await Editor.Message.request('scene', 'execute-scene-script', {
        name: 'cocos-mcp',
        method: 'threeD',
        args: [method, p],
    });
    if (!reply?.ok) throw new Error(reply?.error || '场景脚本 threeD 未就绪，请重载扩展');
    return reply.data;
}
function validate(p: Params, properties: Params) {
    for (const [k, v] of Object.entries(p)) {
        const rule = properties[k];
        if (!rule) throw new Error('未知参数 ' + k);
        if (typeof v !== rule.type && !(rule.type === 'array' && Array.isArray(v)))
            throw new Error(k + ' 类型应为 ' + rule.type);
        if (rule.type === 'number' && !Number.isFinite(v)) throw new Error(k + ' 必须是有限数值');
        if (rule.type === 'string' && !v.trim()) throw new Error(k + ' 不能为空');
        if (rule.enum && !rule.enum.includes(v)) throw new Error(k + ' 必须为 ' + rule.enum.join('/'));
    }
}

async function edit(op: string, p: Params) {
    const plan = await scene(op, p);
    if (p.dryRun ?? op !== 'node.setTransform') return { ...plan, dryRun: true, applied: false };
    const pre = await scene('before', plan);
    if (!pre.verified) throw new Error('场景已变化，请重新获取建议：' + pre.mismatch.join(','));
    const submitted: any[] = [];
    try {
        for (const change of plan.changes) {
            const { uuid, path, type, value } = change;
            const dump = type === 'Number' ? { value } : { type, value };
            const accepted = await Editor.Message.request('scene', 'set-property', { uuid, path, dump } as any);
            if (accepted === false) throw new Error('编辑器拒绝写入 ' + uuid + ' / ' + path);
            submitted.push({ uuid, path });
        }
        const result = await scene('verify', plan);
        if (!result.verified) throw new Error('写后核对失败：' + result.mismatch.join(','));
        return { ...plan, ...result, dryRun: false, applied: true, submitted };
    } catch (e: any) {
        const err: any = new Error(e.message || String(e));
        err.data = { ...plan, submitted, verified: false, actual: await scene('verify', plan).catch(() => null) };
        throw err;
    }
}

// Serialize transform commits, including when the HTTP bridge reloads operations.ts.
let edits: Promise<any> = Promise.resolve();
function tool(
    name: string,
    title: string,
    description: string,
    properties: Params,
    required: string[] = [],
    write = false
): OperationDefinition {
    const params: Record<string, string> = {};
    for (const k of Object.keys(properties)) params[k] = properties[k].description;
    return {
        name,
        title,
        description,
        params,
        schema: { type: 'object', properties, required, additionalProperties: false },
        async run(raw) {
            validate(raw, properties);
            const p = { ...raw };
            if (p.node && p.uuid && p.node !== p.uuid) throw new Error('node 和 uuid 不能指向不同目标');
            p.node = p.node || p.uuid;
            if (name === 'model.inspect' && p.url) {
                if (p.node) throw new Error('node 与 url 只能指定一个');
                return inspectAsset(p.url);
            }
            if (properties.node && !p.node) throw new Error('需要 node 或 uuid');
            if (p.slot !== undefined && (!Number.isInteger(p.slot) || p.slot < 0))
                throw new Error('slot 需要非负整数');
            if (!write) return scene(name, p);
            const task = edits.then(() => edit(name, p));
            edits = task.catch(() => undefined);
            return task;
        },
    };
}

export const threeOps: OperationDefinition[] = [
    tool(
        'model.inspect',
        '模型检查',
        '指定 url (db://assets/...glb、其 Prefab 子资源或 .prefab) 检查文件及子资源，或用 node 检查场景实例。返回网格、骨骼、动作、挂点、材质和贴图。',
        { ...idProps, url: str('资源 URL 或 UUID'), ...children }
    ),
    tool(
        'node.getBounds',
        '3D 包围盒',
        '合并指定节点下网格的包围盒，默认 world。按当前姿态采样，结果含 ready、missing、sources、sampleFrame 和 min/max/center/size。',
        { ...idProps, space, ...children }
    ),
    tool(
        'node.setTransform',
        '3D 变换',
        '指定位置、欧拉角（度）或四元数及缩放。默认 local，默认提交并回读，dryRun:true 预演。不可表达的世界缩放会拒绝。',
        {
            ...idProps,
            space,
            position: vector('位置'),
            rotation: vector('欧拉角，度'),
            quaternion: vector('四元数，与 rotation 互斥', true),
            scale: vector('缩放'),
            dryRun,
        },
        [],
        true
    ),
    tool(
        'node.snapGround',
        '贴合世界地面',
        '将世界包围盒最低点对齐水平面 groundY + offset。默认预演，dryRun:false 写入。',
        { ...idProps, ...children, groundY: num('地面世界 Y，默认 0'), offset: num('附加高度，默认 0'), dryRun },
        [],
        true
    ),
    tool(
        'node.align',
        '3D 对齐或等距排列',
        '按世界包围盒对齐首个目标，distribute 按输入顺序等间距排列。默认预演，dryRun:false 写入。',
        {
            nodes: {
                type: 'array',
                items: node,
                minItems: 2,
                maxItems: 128,
                description: '目标 UUID 或唯一路径数组',
            },
            axis: choice('排列轴，默认 x', 'x', 'y', 'z'),
            mode: choice('模式，默认 center', 'min', 'center', 'max', 'distribute'),
            gap: num('distribute 相邻边界间距，默认 0'),
            ...children,
            dryRun,
        },
        ['nodes'],
        true
    ),
    tool(
        'camera.frameTarget',
        '相机取景',
        '保持朝向，按给定宽高比和单侧留白将目标置中，调整透视机位或正交高度及必要裁剪面。默认预演，dryRun:false 写入；遮挡另用截图验证。',
        {
            ...idProps,
            camera,
            ...children,
            aspect: num('画面宽度/高度'),
            padding: num('四周单侧留白比例 [0,0.5)，默认 0.1'),
            dryRun,
        },
        ['camera'],
        true
    ),
    tool('material.inspect', '材质检查', '只读场景内渲染器，列出材质来源、实例覆盖、材质参数、贴图和共享关系。', {
        ...idProps,
        renderer: str('限定 MeshRenderer 组件 UUID'),
        slot: num('限定材质槽，从 0 开始'),
        recursive: children.recursive,
    }),
    tool(
        'animation.preview',
        '模型动画预览',
        '仅在纯模型子树的临时副本上预览，无操作 60 秒回收。play/sample 需 clip，pause/status/stop 用原 node。放置于原模型右侧。',
        {
            ...idProps,
            clip: str('动作名或 clip UUID'),
            time: num('采样时间，秒'),
            action: choice('动作，默认 sample', 'sample', 'play', 'pause', 'status', 'stop'),
        }
    ),
];

const captureProps = {
    camera,
    width: num('相机输出宽度，默认 720'),
    height: num('相机输出高度，默认 1280'),
    maxW: num('输出图宽上限，原 Canvas 模式默认 768'),
    outPath: str('可选 JPEG 保存路径'),
};
export const sceneCapture3D: OperationDefinition = {
    name: 'scene.capture',
    title: '场景截图',
    description:
        '默认沿用 Canvas 相机截图；指定 camera 时可在纯 3D 场景离屏截图。指定相机支持 width、height。返回 JPEG 图像块及尺寸，outPath 时只保存到磁盘。',
    params: Object.fromEntries(Object.entries(captureProps).map(([k, v]) => [k, v.description])),
    schema: { type: 'object', properties: captureProps, additionalProperties: false },
    async run(p) {
        validate(p, captureProps);
        if (!p.camera && (p.width !== undefined || p.height !== undefined))
            throw new Error('指定分辨率时请同时提供 camera');
        const result: any = p.camera
            ? await scene('scene.capture', p)
            : await Editor.Message.request('scene', 'execute-scene-script', {
                  name: 'cocos-mcp',
                  method: 'captureScene',
                  args: [p.maxW || 768],
              });
        if (!result || result.ok === false) throw new Error(result?.error || '场景截图失败');
        if (p.outPath && result.base64) {
            const file = resolve(p.outPath);
            await mkdir(dirname(file), { recursive: true });
            await writeFile(file, Buffer.from(result.base64, 'base64'));
            return { ...result, base64: undefined, savedTo: file };
        }
        return result;
    },
};
