import type { OperationDefinition } from './operations';
import { location, parentTarget, rootOf, safePath, sameValue, unwrap } from './assembly';
import { inspectAsset, sceneMethod } from './inspection';

const treeNow = () => Editor.Message.request('scene', 'query-node-tree');
const selected = () => Editor.Selection.getSelected('node');
const idOf = (n: any): string => unwrap(n?.uuid);

export async function reparentPlan(tree: any, params: any) {
    const uuid = String(params.uuid || '').trim();
    const hit = location(rootOf(tree), uuid);
    if (!hit?.parent) throw new Error('找不到可移动节点或指定了根节点：' + uuid);
    if (typeof params.parent !== 'string' || !params.parent.trim()) throw new Error('请明确指定父级 UUID 或 @root');
    const { parent } = parentTarget(tree, params.parent.trim(), selected);
    if (location(hit.node, parent)) throw new Error('改父级会形成循环引用');
    return {
        uuid,
        parent,
        previousParent: idOf(hit.parent),
        keepWorldTransform: params.keepWorldTransform !== false,
    };
}

export const nodeReparent: OperationDefinition = {
    name: 'node.reparent',
    title: '更改节点父级',
    description:
        '更改父级并回读层级、变换。默认保持世界变换；拒绝循环、丢失目标和不可表达的变换。dryRun=true 仅预检。',
    params: {
        uuid: '节点 UUID',
        parent: '目标父级 UUID、@root 或 @selection',
        keepWorldTransform: '是否保留世界变换',
        dryRun: '只预检',
    },
    schema: {
        type: 'object',
        additionalProperties: false,
        required: ['uuid', 'parent'],
        properties: {
            uuid: { type: 'string' },
            parent: { type: 'string' },
            keepWorldTransform: { type: 'boolean' },
            dryRun: { type: 'boolean' },
        },
    },
    async run(params) {
        const tree = await treeNow();
        const plan = await reparentPlan(tree, params);
        const { uuid, parent, previousParent, keepWorldTransform } = plan;
        const before = await sceneMethod('inspectSceneNode', uuid, keepWorldTransform ? parent : undefined);
        const space = keepWorldTransform ? 'world' : 'local';
        if (before?.parent !== previousParent || !Array.isArray(before[space]) || before[space].length !== 16)
            throw new Error('未能确认原始父级和变换，停止操作');
        if (params.dryRun) return { ...plan, before, dryRun: true, applied: false };
        if (previousParent !== parent) {
            const refreshed = await treeNow();
            const latest = await reparentPlan(refreshed, plan);
            if (idOf(refreshed) !== idOf(tree) || latest.previousParent !== previousParent)
                throw new Error('操作前文档或父级已变化');
            await Editor.Message.request('scene', 'set-parent', { parent, uuids: [uuid], keepWorldTransform });
        }
        const finalTree = await treeNow();
        const actualParent = idOf(location(finalTree, uuid)?.parent);
        const after = await sceneMethod('inspectSceneNode', uuid);
        const verified =
            idOf(finalTree) === idOf(tree) &&
            actualParent === parent &&
            after?.parent === parent &&
            sameValue(after[space], before[space], 1e-4);
        const data = { ...plan, before, after, actualParent, verified, applied: previousParent !== parent };
        if (!verified) throw Object.assign(new Error('改父级后层级或变换校验失败，请检查现场'), { data });
        return data;
    },
};

export const expectSchema = {
    type: 'array',
    description:
        '预期节点，例如 [{uuid,parent:"@root",components:["cc.Camera"],properties:{"components.0.fov":60}}]',
    items: {
        type: 'object',
        required: ['uuid'],
        additionalProperties: false,
        properties: {
            uuid: { type: 'string' },
            parent: { type: 'string' },
            components: { type: 'array', items: { type: 'string' } },
            properties: { type: 'object' },
        },
    },
};

export function expectations(input: any) {
    if (input === undefined) return [];
    if (!Array.isArray(input)) throw new Error('expect 必须为数组');
    for (const e of input) {
        if (
            !e ||
            typeof e.uuid !== 'string' ||
            !e.uuid.trim() ||
            (e.parent !== undefined && typeof e.parent !== 'string') ||
            (e.components !== undefined &&
                (!Array.isArray(e.components) || e.components.some((c: any) => typeof c !== 'string'))) ||
            (e.properties !== undefined &&
                (!e.properties ||
                    typeof e.properties !== 'object' ||
                    Array.isArray(e.properties) ||
                    Object.keys(e.properties).some((p) => !safePath(p)))) ||
            Object.keys(e).some((k) => !['uuid', 'parent', 'components', 'properties'].includes(k))
        )
            throw new Error('expect 项格式错误');
    }
    return input;
}

export const sceneValidate: OperationDefinition = {
    name: 'scene.validate',
    title: '校验场景及引用',
    description:
        '只读扫描节点、组件标识、重复名称及预期的层级、组件和属性（引用值用 {uuid}，未指定的业务引用不作推断）。',
    params: {
        root: '子树根 UUID',
        expect: expectSchema.description,
        limit: '最大明细数量，默认 100',
        scanAssets: '核查上次保存的场景直接依赖，未保存改动仍以期望字段检查为准',
    },
    schema: {
        type: 'object',
        properties: {
            root: { type: 'string' },
            expect: expectSchema,
            limit: { type: 'integer', minimum: 1, maximum: 1000 },
            scanAssets: { type: 'boolean' },
        },
        additionalProperties: false,
    },
    async run(params) {
        const expect = expectations(params.expect);
        const tree = await treeNow(),
            doc = rootOf(tree);
        const root = params.root ? location(doc, params.root)?.node : doc;
        if (!root) throw new Error('找不到场景子树：' + params.root);
        const ids = new Set<string>(),
            issues: any[] = [];
        const limit = Math.min(1000, Math.max(1, params.limit || 100));
        let errors = 0,
            warnings = 0,
            unverified = 0,
            total = 0,
            checkedProperties = 0;
        function note(level: 'error' | 'warning' | 'unverified', code: string, uuid: string, detail: any = {}) {
            if (level === 'error') errors++;
            else if (level === 'warning') warnings++;
            else unverified++;
            if (issues.length < limit) issues.push({ level, code, uuid, ...detail });
        }
        const comps = (node: any): any[] => node?.components || node?.__comps__ || [];
        const scan = (node: any, path: string) => {
            total++;
            const id = idOf(node);
            if (!id || ids.has(id)) note('error', 'invalid-node-id', id, { path });
            ids.add(id);
            const names = new Set<string>();
            for (const [index, c] of comps(node).entries()) {
                if (!c || (!c.type && !c.value?.type) || /MissingScript/.test(c.type))
                    note('error', 'missing-component', id, { path, index });
            }
            for (const child of node.children || []) {
                const name = unwrap(child.name);
                if (names.has(name)) note('warning', 'duplicate-sibling-name', idOf(child), { path, name });
                names.add(name);
                scan(child, path + '/' + name);
            }
        };
        scan(root, unwrap(root.name));
        let classes: any[] = [];
        if (expect.some((e) => e.components?.length)) {
            try {
                classes = (await Editor.Message.request('scene', 'query-components')) || [];
            } catch {
                /* UUID and exact class names still work */
            }
        }
        for (const e of expect) {
            const { uuid } = e;
            const found = location(doc, uuid);
            if (!found || !ids.has(uuid)) {
                note('error', 'missing-node', uuid);
                continue;
            }
            if (e.parent !== undefined && idOf(found.parent) !== (e.parent === '@root' ? idOf(doc) : e.parent))
                note('error', 'wrong-parent', uuid, { expected: e.parent, actual: idOf(found.parent) });
            for (const name of e.components || []) {
                const aliases = new Set([name]);
                for (const cls of classes)
                    if (cls.cid === name || cls.name === name) {
                        aliases.add(cls.cid);
                        aliases.add(cls.name);
                    }
                if (
                    !comps(found.node).some(
                        (c) =>
                            c &&
                            [c.type, c.uuid, c.value?.type, c.value?.uuid, c.value].some((v) => v && aliases.has(v))
                    )
                )
                    note('error', 'missing-expected-component', uuid, { component: name });
            }
            for (const [path, expected] of Object.entries(e.properties || {})) {
                const m = /^(?:components|__comps__)\.(\d+)\.(.+)$/.exec(path);
                try {
                    const result = await sceneMethod(
                        'readComponentProperty',
                        uuid,
                        m ? m[1] : 'node',
                        m ? m[2] : path,
                        expected
                    );
                    if (result?.ok !== true || typeof result.matches !== 'boolean')
                        note('unverified', 'readback-unavailable', uuid, { path, error: result?.error });
                    else {
                        checkedProperties++;
                        if (!result.matches) note('error', 'property-mismatch', uuid, { path, expected });
                    }
                } catch (err) {
                    note('unverified', 'readback-failed', uuid, { path, error: String(err) });
                }
            }
        }
        let checkedAssets: number | undefined;
        if (params.scanAssets) {
            const scope = idOf(tree);
            try {
                const assets = await inspectAsset(scope, 1, false, limit);
                checkedAssets = assets.dependencies.length + assets.missing.length;
                for (const asset of assets.missing) note('error', 'missing-saved-asset', scope, { asset });
                for (const detail of assets.issues) note('unverified', 'asset-read-failed', scope, { detail });
                if (assets.truncated) note('unverified', 'asset-count-limited', scope, { limit });
            } catch (e) {
                note('unverified', 'saved-scene-not-available', scope, { error: String(e) });
            }
        }
        return {
            sceneUuid: idOf(tree),
            root: idOf(root),
            checkedNodes: total,
            checkedProperties,
            checkedAssets,
            errors,
            warnings,
            unverified,
            verified: !errors && !unverified,
            issues,
            truncated: errors + warnings + unverified > issues.length,
        };
    },
};
