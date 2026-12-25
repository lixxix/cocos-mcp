import { readFile } from 'fs/promises';
import type { OperationDefinition } from './operations';
import { nestedPrefab } from './assembly';

export function sceneMethod(method: string, ...args: any[]): Promise<any> {
    return Editor.Message.request('scene', 'execute-scene-script', { name: 'cocos-mcp', method, args });
}
const request = (method: string, ...params: any[]): Promise<any> =>
    (Editor.Message.request as any)('asset-db', method, ...params);
const summary = (info: any) => ({
    uuid: info.uuid,
    url: info.url || null,
    name: info.name || info.displayName || '',
    type: info.type || null,
    importer: info.importer || null,
});

export async function subAssetsOf(info: any): Promise<any[]> {
    const subs = Object.values(info.subAssets || {}).filter((v: any) => v?.uuid);
    if (subs.length) return subs.map(summary);
    if (!info.url || info.isDirectory || info.isSubAsset) return [];
    const children = await request('query-assets', { pattern: info.url + '/*' });
    return (children || []).filter((x: any) => x?.uuid && x.url?.startsWith(info.url + '/')).map(summary);
}

export async function inspectAsset(asset: string, depth = 1, probe = false, limit = 128) {
    if (typeof asset !== 'string' || !asset.trim()) throw new Error('asset 必须是资源 UUID 或 db:// 路径');
    if (
        !Number.isSafeInteger(depth) ||
        depth < 0 ||
        depth > 8 ||
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > 1024
    )
        throw new Error('depth 为 0–8 的整数，limit 为 1–1024 的整数');
    const info = await request('query-asset-info', asset);
    if (!info?.uuid) throw new Error('找不到已导入资源：' + asset);
    const issues: any[] = [];
    let subs: any[] = [];
    try {
        subs = await subAssetsOf(info);
    } catch (e) {
        issues.push({ stage: 'subAssets', error: String(e) });
    }
    const prefab = [info, ...subs].find(
        (x) => x.type === 'cc.Prefab' || x.importer === 'prefab' || x.importer === 'gltf-scene'
    );
    let registration: any = null,
        instance: any = null;
    if (info.importer === 'typescript' || /\.ts$/i.test(info.url || '')) {
        try {
            const all: any[] = await Editor.Message.request('scene', 'query-components');
            const components = all
                .filter((c) => c.assetUuid === info.uuid)
                .map((c) => ({ name: c.name, cid: c.cid }));
            let verified: boolean | null = null;
            if (probe && components.length) {
                const status = await Promise.all(components.map((c) => sceneMethod('scriptRegistration', c.cid)));
                verified = status.every(Boolean);
                if (!verified) issues.push({ stage: 'registration', error: '组件已入库但场景脚本尚未就绪' });
            }
            registration = { registered: !!components.length, verified, components };
        } catch (e) {
            issues.push({ stage: 'registration', error: String(e) });
        }
    }
    if (probe && prefab) {
        try {
            instance = await sceneMethod('probePrefab', prefab.uuid);
            if (instance?.ok !== true)
                issues.push({ stage: 'instantiate', error: instance?.error || '未确认实例化' });
        } catch (e) {
            issues.push({ stage: 'instantiate', error: String(e) });
        }
    }
    const known = new Set<string>([info.uuid]);
    const queue = [{ uuid: info.uuid, level: 0 }];
    const dependencies: any[] = [],
        missing: string[] = [];
    let truncated = false;
    for (let i = 0; i < queue.length; i++) {
        const parent = queue[i];
        if (parent.level >= depth) continue;
        let edges: string[];
        try {
            edges = await request('query-asset-dependencies', parent.uuid, 'all');
            if (!Array.isArray(edges)) throw new Error('编辑器未返回依赖清单');
        } catch (e) {
            issues.push({ stage: 'dependencies', uuid: parent.uuid, error: String(e) });
            continue;
        }
        for (const id of edges) {
            if (typeof id !== 'string' || known.has(id)) continue;
            if (known.size > limit) {
                truncated = true;
                break;
            }
            known.add(id);
            const level = parent.level + 1;
            try {
                const child = await request('query-asset-info', id);
                if (!child?.uuid) {
                    missing.push(id);
                    continue;
                }
                queue.push({ uuid: child.uuid, level });
                dependencies.push({ ...summary(child), level, via: parent.uuid });
            } catch (e) {
                issues.push({ stage: 'dependency', uuid: id, error: String(e) });
            }
        }
        if (truncated) break;
    }
    return {
        ...summary(info),
        imported: info.imported !== false,
        subAssets: subs.slice(0, limit),
        totalSubAssets: subs.length,
        dependencies,
        missing,
        truncated: truncated || subs.length > limit,
        registration,
        prefab: prefab ? summary(prefab) : null,
        instantiate: instance,
        issues,
    };
}

export const assetInspect: OperationDefinition = {
    name: 'asset.inspect',
    title: '检查资源与依赖',
    description:
        '读取资源导入、子资源和脚本注册状态。依赖按深度去重；probe=true 时尝试在脱离场景的临时副本验证 Prefab 实例化。',
    params: {
        asset: '资源 UUID 或 db:// 路径',
        depth: '依赖深度，默认 1',
        limit: '每类最多返回数量',
        probe: '验证能否实例化',
    },
    schema: {
        type: 'object',
        additionalProperties: false,
        required: ['asset'],
        properties: {
            asset: { type: 'string' },
            depth: { type: 'integer', minimum: 0, maximum: 8 },
            limit: { type: 'integer', minimum: 1, maximum: 1024 },
            probe: { type: 'boolean' },
        },
    },
    async run(p) {
        return inspectAsset(p.asset, p.depth, p.probe === true, p.limit);
    },
};

export const prefabInspect: OperationDefinition = {
    name: 'prefab.inspect',
    title: '检查预制体',
    description:
        '读取 Prefab 资产或指定场景实例的来源、根节点、嵌套链接和可识别的覆盖。不会保存、应用覆盖或切换文档。',
    params: {
        asset: '源资源 UUID 或 db:// 路径，与 node 二选一',
        node: '场景节点 UUID',
        probe: '验证源资产能否实例化',
    },
    schema: {
        type: 'object',
        additionalProperties: false,
        properties: { asset: { type: 'string' }, node: { type: 'string' }, probe: { type: 'boolean' } },
    },
    async run(p) {
        if (!!p.node === !!p.asset) throw new Error('请指定 asset 或 node 其中一项');
        const instance = p.node ? await sceneMethod('inspectPrefabInstance', p.node) : null;
        if (p.node && !instance?.assetUuid) return { instance, linked: false, source: null };
        const source = await inspectAsset(p.asset || instance.assetUuid, 0, p.probe === true);
        if (!source.prefab) throw new Error('指定的资源不含 Prefab');
        const info = await request('query-asset-info', source.prefab.uuid);
        let serialized: any = null;
        if (info?.importer === 'prefab' && info.file?.endsWith('.prefab')) {
            const doc = JSON.parse((await readFile(info.file, 'utf8')).replace(/^\uFEFF/, ''));
            const entries = Array.isArray(doc) ? doc : [];
            serialized = {
                name: entries[entries[0]?.data?.__id__]?._name || '',
                nested: nestedPrefab(entries),
                nodes: entries.filter((x) => x?.__type__ === 'cc.Node').length,
                fileIds: entries
                    .filter((x) => x?.fileId)
                    .map((x) => x.fileId)
                    .slice(0, 128),
                overrideCount: entries.reduce(
                    (n, x) => n + (x?.targetOverrides?.length || 0) + (x?.propertyOverrides?.length || 0),
                    0
                ),
            };
        }
        return {
            source,
            instance,
            serialized,
            linked: instance ? true : null,
            readOnly: !!info?.readonly || String(info?.importer || '').startsWith('gltf'),
        };
    },
};
