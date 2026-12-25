import { AsyncLocalStorage } from 'async_hooks';
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { dirname, join, resolve } from 'path';
import type { OperationDefinition } from './operations';

export interface TargetGuard {
    projectId: string;
    sceneUuid: string;
    editorSession: string;
    documentId: string;
}
const editorSession = randomUUID();
const batchContext = new AsyncLocalStorage<TargetGuard>();
// The bridge can re-require operations.ts after a rebuild. Imported operation
// objects may survive that reload and must not be wrapped a second time.
const protectedOps = new WeakSet<OperationDefinition>();
const unpack = (value: any): string => String(value?.value ?? value ?? '');

export function versionInfo() {
    const raw = String(Editor.App?.version || '');
    return { version: raw, adapter: raw === '3.8.8' ? 'creator-3.8.8' : null, supported: raw === '3.8.8' };
}
export function projectId(root: string) {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    return String(pkg.uuid || resolve(root));
}

export const creator388 = {
    async tree() {
        return Editor.Message.request('scene', 'query-node-tree');
    },
    async previewUrl() {
        try {
            return await (Editor.Message.request as any)('preview', 'query-preview-url');
        } catch {
            return null;
        }
    },
    executable() {
        const app = Editor.App.path;
        if (process.platform === 'win32') return join(dirname(dirname(app)), 'CocosCreator.exe');
        return process.execPath;
    },
    async context() {
        const root = Editor.Project.path;
        const project = projectId(root);
        const t: any = await this.tree();
        const first = t?.children?.[0];
        const uuid = unpack(t?.uuid);
        const prefab = /-scene$/.test(unpack(t?.name)) && unpack(first?.name) === 'should_hide_in_hierarchy';
        if (!uuid) throw new Error('场景文档未就绪');
        const doc = prefab ? 'prefab' : 'scene';
        const guard: TargetGuard = {
            projectId: project,
            sceneUuid: uuid,
            editorSession,
            documentId: doc + '/' + uuid + (prefab ? '/' + unpack(first?.children?.[0]?.uuid) : ''),
        };
        return { guard, documentKind: doc };
    },
};

const guardSchema = {
    type: 'object',
    additionalProperties: false,
    required: ['projectId', 'sceneUuid', 'editorSession', 'documentId'],
    properties: Object.fromEntries(
        ['projectId', 'sceneUuid', 'editorSession', 'documentId'].map((k) => [k, { type: 'string', minLength: 1 }])
    ),
    description: '复制 scene_status 返回的 guard；编辑器重载或文档切换时拒绝旧目标。',
};

async function check(expected: TargetGuard) {
    if (
        !expected ||
        typeof expected !== 'object' ||
        !guardSchema.required.every((k) => typeof (expected as any)[k] === 'string' && (expected as any)[k])
    )
        throw new Error('guard 必须完整复制 scene_status 的目标标识');
    const { guard } = await creator388.context();
    const changed = (Object.keys(guard) as (keyof TargetGuard)[]).filter((k) => expected[k] !== guard[k]);
    if (changed.length)
        throw Object.assign(new Error('编辑目标已改变，请重新查询 scene_status'), {
            data: { code: 'STALE_TARGET', changed },
        });
}

export function protectOperations(ops: OperationDefinition[]) {
    for (const op of ops) {
        if (protectedOps.has(op)) continue;
        protectedOps.add(op);
        const original = op.run.bind(op);
        if (['editor.info', 'scene.status'].includes(op.name)) {
            op.run = async (args) => {
                const result = await original(args);
                let ctx;
                try {
                    ctx = await creator388.context();
                } catch {
                    ctx = { guard: null, documentKind: 'unavailable' };
                }
                return {
                    ...result,
                    ...ctx,
                    versionSupport: versionInfo(),
                    capabilities: {
                        editorOperations: ops.length,
                        browserDriver: 'on-demand',
                        debug: 'opt-in',
                        previewAddress: 'probe-or-explicit',
                        build: 'isolated-cli',
                        atomicMultiAssetUndo: false,
                    },
                };
            };
            continue;
        }
        if (
            !/^(node|scene|asset|script|prefab|material|model|camera|animation|project|batch|build)\./.test(op.name)
        )
            continue;
        // New features require the tested adapter. Older calls retain their existing behavior.
        const feature =
            /^(model|camera|material|animation|build)\.|^node\.(reparent|getBounds|setTransform|align|snapGround)$|^(asset|prefab)\.inspect$|^scene\.validate$/.test(
                op.name
            );
        op.schema = { ...op.schema, properties: { ...op.schema.properties, guard: guardSchema } };
        op.params = { ...op.params, guard: guardSchema.description };
        op.run = async (args) => {
            const inherited = batchContext.getStore();
            const { guard, ...rest } = args;
            const explicit = Object.prototype.hasOwnProperty.call(args, 'guard');
            if (
                (feature || explicit || inherited) &&
                typeof Editor !== 'undefined' &&
                Editor.App?.version &&
                !versionInfo().supported
            )
                throw new Error('此操作需要 Creator 3.8.8 适配层');
            if (inherited) await check(inherited);
            if (explicit) await check(guard);
            if (op.name === 'batch.run' && explicit) return batchContext.run(guard, () => original(rest));
            return original(rest);
        };
    }
}
