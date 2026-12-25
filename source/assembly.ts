import { readFile, writeFile, rename, mkdir } from 'fs/promises';
import { join } from 'path';
import { withAssetWrite } from './asset-overwrite';

// Stable creation keys are scoped to the current project and active document.
// Do not persist on nodes, since changing the engine's serialised fields
// would otherwise mark a scene dirty and leak editor metadata into builds.
export type ManagedNode = { uuid: string; signature: string };
const inMemory = new Map<string, ManagedNode>();

export async function withManagedNode<T>(
    project: string,
    scene: string,
    key: string | undefined,
    run: (entry?: ManagedNode, save?: (entry: ManagedNode) => Promise<void>) => Promise<T>
): Promise<T> {
    if (key === undefined) return run();
    if (typeof key !== 'string' || !key.trim() || key.length > 160) throw new Error('key 须为 1–160 字符的稳定标识');
    if (!scene) throw new Error('缺少场景标识，不能使用 key');
    const index = JSON.stringify([scene, key]);
    const folder = join(project, 'temp', 'cocos-mcp');
    const file = join(folder, 'assembly.json');
    return withAssetWrite(file, async () => {
        if (!project)
            return run(inMemory.get(index), async (e) => {
                inMemory.set(index, e);
            });
        const data: Record<string, ManagedNode> = await readFile(file, 'utf8')
            .then((text) => JSON.parse(text))
            .catch((err) => {
                if (err.code !== 'ENOENT') throw err;
                return {};
            });
        return run(data[index], async (entry) => {
            data[index] = entry;
            await mkdir(folder, { recursive: true });
            const staging = file + '.' + process.pid + '.tmp';
            await writeFile(staging, JSON.stringify(data, null, 2));
            await rename(staging, file);
        });
    });
}

export const unwrap = (p: any): any => (p && typeof p === 'object' && 'value' in p ? p.value : p);
export function location(tree: any, uuid: string, parent: any = null): { node: any; parent: any } | null {
    if (!tree) return null;
    if (unwrap(tree.uuid) === uuid) return { node: tree, parent };
    for (const child of tree.children || []) {
        const match = location(child, uuid, tree);
        if (match) return match;
    }
    return null;
}
export function rootOf(tree: any) {
    const wrapper = tree?.children?.[0];
    const inPrefab = /-scene$/.test(unwrap(tree?.name)) && unwrap(wrapper?.name) === 'should_hide_in_hierarchy';
    const root = inPrefab ? wrapper.children?.[0] : tree;
    if (!unwrap(root?.uuid)) throw new Error('当前没有已就绪的场景或预制体根');
    return root;
}
export function parentTarget(tree: any, raw: string, getSelected: () => string[]) {
    const root = rootOf(tree);
    const id = unwrap(root.uuid);
    let parent = raw || '@root',
        parentSource = 'params';
    if (parent === '@selection') {
        const ids = getSelected();
        if (ids.length !== 1) throw new Error('parent=@selection 时必须恰好选中一个节点');
        parent = ids[0];
        parentSource = 'selection';
    } else if (parent === '@root' || parent === id) {
        parent = id;
        parentSource = root === tree ? 'scene-root' : 'prefab-root';
    }
    const match = location(root, parent);
    if (!match) throw new Error('父节点不存在或不属于当前编辑文档：' + parent);
    return { parent, parentSource, node: match.node };
}

export function nestedPrefab(document: any) {
    return (
        Array.isArray(document) &&
        document.some(
            (item) =>
                item?.__type__ === 'cc.PrefabInstance' ||
                item?.nestedPrefabInstanceRoots?.length ||
                item?.targetOverrides?.length ||
                item?.instance?.__id__ !== undefined
        )
    );
}

export function safePath(path: string) {
    return (
        typeof path === 'string' &&
        !!path &&
        !path.split('.').some((k) => !k || ['__proto__', 'constructor', 'prototype'].includes(k))
    );
}
export function sameValue(a: any, b: any, tolerance = 1e-5): boolean {
    if (a === b) return true;
    if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) <= tolerance;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b))
        return false;
    if (Array.isArray(a) && a.length !== b.length) return false;
    return Object.keys(b).every((k) => safePath(k) && k in a && sameValue(a[k], b[k], tolerance));
}

// Check the persisted JSON, not just Creator's successful save response. IDs in
// a serialized cc.Scene refer to array offsets. Compare stable object IDs.
export async function verifyDisk(
    file: string,
    sceneId: string,
    tree: any,
    expect: any[] = [],
    lookup?: (uuid: string) => Promise<any>
) {
    if (!file || !file.endsWith('.scene')) throw new Error('没有可验证的 .scene 文件');
    const doc = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
    if (!Array.isArray(doc)) throw new Error('未识别的场景序列化格式');
    const scene = doc[doc[0]?.scene?.__id__];
    if (scene?.__type__ !== 'cc.Scene' || scene._id !== sceneId) throw new Error('磁盘场景 UUID 与当前文档不一致');
    const issues: string[] = [];
    const byId = new Map<string, any>();
    for (const item of doc) if (typeof item?._id === 'string' && item._id) byId.set(item._id, item);
    const unref = (v: any) => (Number.isInteger(v?.__id__) ? doc[v.__id__] : v);
    const uid = (v: any) => v?.__uuid__ || unref(v)?._id || null;
    // A packed prefab root has no _id on disk. Reconcile it with the live
    // instance by its stable instance ID and source link, never by node name.
    const prefabInstances: any[] = [];
    const packed = doc.filter(
        (v) =>
            v?.__type__ === 'cc.Node' &&
            !v._id &&
            v._prefab &&
            unref(v._prefab)?.root &&
            unref(unref(v._prefab).root) === v &&
            unref(unref(v._prefab).instance)?.fileId
    );
    if (packed.length && lookup) {
        const reconcile = async (live: any): Promise<void> => {
            const id = unwrap(live?.uuid);
            const parent = byId.get(id);
            if (!parent) return;
            const candidates = (parent._children || []).map(unref).filter((n: any) => packed.includes(n));
            for (const child of live.children || []) {
                const key = unwrap(child.uuid);
                if (key && !byId.has(key) && candidates.length) {
                    const link = await lookup(key);
                    const matches = candidates.filter((n: any) => {
                        const info = unref(n._prefab);
                        const instance = unref(info.instance);
                        return (
                            link?.root === key &&
                            link?.assetUuid &&
                            info.asset?.__uuid__ === link.assetUuid &&
                            info.fileId === link.fileId &&
                            (!link.instanceFileId || link.instanceFileId === instance.fileId)
                        );
                    });
                    if (matches.length === 1 && !matches[0]._id) {
                        const diskNode = matches[0],
                            info = unref(diskNode._prefab),
                            instance = unref(info.instance);
                        // Fill the local read model only; the .scene file is never rewritten.
                        diskNode._id = key;
                        for (const item of instance.propertyOverrides || []) {
                            const change = unref(item),
                                target = unref(change?.targetInfo);
                            const prop = change?.propertyPath?.[0];
                            if (
                                target?.localID?.length === 1 &&
                                target.localID[0] === info.fileId &&
                                change.propertyPath.length === 1 &&
                                ['_name', '_lpos', '_lrot', '_lscale', '_euler', '_active', '_layer'].includes(prop)
                            )
                                diskNode[prop] = change.value;
                        }
                        byId.set(key, diskNode);
                        prefabInstances.push({
                            uuid: key,
                            assetUuid: link.assetUuid,
                            fileId: info.fileId,
                            instanceFileId: instance.fileId,
                        });
                    }
                }
                await reconcile(child);
            }
        };
        await reconcile(tree);
    }
    const children = (scene._children || []).map(uid);
    for (const c of tree?.children || [])
        if (!children.includes(unwrap(c.uuid))) issues.push('未确认根节点 ' + unwrap(c.uuid));
    for (const item of expect) {
        const node = byId.get(item.uuid);
        if (!node) {
            issues.push('未找到节点 ' + item.uuid);
            continue;
        }
        if (item.parent !== undefined && uid(node._parent) !== (item.parent === '@root' ? sceneId : item.parent))
            issues.push(item.uuid + ' 父级不一致');
        const components = (node._components || []).map(unref);
        for (const component of item.components || []) {
            if (!components.some((c: any) => c?.__type__ === component || c?._id === component)) {
                const key = location(tree, item.uuid)?.node;
                const index = key?.components?.findIndex((c: any) => c.type === component);
                if (
                    index == null ||
                    index < 0 ||
                    !components[index]?._id ||
                    uid(node._components[index]) !== unwrap(key.components[index])
                )
                    issues.push(item.uuid + ' 组件不一致 ' + component);
            }
        }
        for (const [path, expected] of Object.entries(item.properties || {})) {
            if (!safePath(path)) throw new Error('无效属性路径');
            const parts = path.split('.');
            let value: any = node;
            const alias: Record<string, string> = {
                components: '_components',
                __comps__: '_components',
                position: '_lpos',
                scale: '_lscale',
                rotation: '_euler',
                eulerAngles: '_euler',
                name: '_name',
                active: '_active',
                layer: '_layer',
            };
            parts[0] = alias[parts[0]] || parts[0];
            for (const k of parts) {
                value = unref(value);
                value = value && Object.prototype.hasOwnProperty.call(value, k) ? value[k] : value?.['_' + k];
            }
            if (expected && typeof expected === 'object' && 'uuid' in expected) value = { uuid: uid(value) };
            if (!sameValue(value, expected)) issues.push(item.uuid + ' 属性不一致 ' + path);
        }
    }
    const result = {
        file,
        sceneId,
        checked: expect.length,
        rootCount: children.length,
        prefabInstances,
        issues,
        verified: issues.length === 0,
    };
    if (issues.length) throw Object.assign(new Error('磁盘校验失败：' + issues.join('；')), { data: result });
    return result;
}
