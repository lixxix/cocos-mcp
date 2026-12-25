import { createHash } from 'crypto';
import { join } from 'path';
import { mkdir, readFile, rename, writeFile } from 'fs/promises';
import { location, parentTarget, rootOf, safePath, unwrap } from './assembly';
import { sceneMethod } from './inspection';
import { reparentPlan } from './scene-checks';
import { withAssetWrite } from './asset-overwrite';
import type { OperationDefinition } from './operations';

const reads =
    /^(?:editor\.info|scene\.(?:status|tree|validate)|node\.(?:listComponents|getBounds|debug)|asset\.(?:list|inspect)|prefab\.inspect|script\.list|model\.inspect|material\.inspect)$/;
const manageable = /^node\.(?:create|addComponent|move|setProperty|bindProperty|reparent)$/;
const idPattern = /^\$(\d+)((?:\.\w+|\[\d+\])*)$/;
export const mutates = (name: string) => !reads.test(name);

function refs(value: any, index: number, missing: Set<string>) {
    if (typeof value === 'string' && /^\$\d+(?:$|[.\[])/.test(value)) {
        const m = idPattern.exec(value);
        if (!m || Number(m[1]) >= index) throw new Error('无效或前向引用：' + value);
        missing.add(value);
    } else if (value && typeof value === 'object') {
        for (const v of Object.values(value)) refs(v, index, missing);
    }
}

export async function preflight(
    items: any[],
    registry: Record<string, OperationDefinition>,
    managed: boolean,
    inspect: (name: string, params: any) => Promise<void>
) {
    const results: any[] = [],
        failedIndices: number[] = [];
    let tree: any,
        switched = false;
    for (const [index, raw] of items.entries()) {
        const name = String(raw?.op || '').trim();
        const def = registry[name];
        const params = raw?.params === undefined ? {} : raw.params;
        const deferred = new Set<string>();
        try {
            if (!def || name === 'batch.run') throw new Error('未知操作或嵌套批处理：' + name);
            if (
                Object.keys(raw).some((k) => !['op', 'params'].includes(k)) ||
                !params ||
                typeof params !== 'object' ||
                Array.isArray(params)
            )
                throw new Error('操作必须为 {op, params}，params 为对象');
            if (managed && !reads.test(name) && !manageable.test(name))
                throw new Error('该操作尚不支持稳定标识重试，请单独执行：' + name);
            if (
                managed &&
                manageable.test(name) &&
                name !== 'node.create' &&
                !params.uuid &&
                !params.node &&
                !(
                    name === 'node.bindProperty' &&
                    params.bindings?.length &&
                    params.bindings.every((v: any) => v?.uuid)
                )
            )
                throw new Error('可重试写入必须明确指定目标');
            if (
                managed &&
                ([params.uuid, params.node, params.parent].includes('@selection') ||
                    params.bindings?.some((entry: any) => !entry?.uuid || entry.uuid === '@selection'))
            )
                throw new Error('可重试写入不允许依赖选中项');
            refs(params, index, deferred);
            for (const key of def.schema.required || []) if (!(key in params)) throw new Error('缺少参数 ' + key);
            for (const [key, v] of Object.entries(params)) {
                const schema = def.schema.properties[key];
                if (!Object.prototype.hasOwnProperty.call(def.schema.properties, key)) {
                    if (def.schema.additionalProperties === false) throw new Error('未知参数 ' + key);
                    continue;
                }
                if (typeof v === 'string' && deferred.has(v)) continue;
                if (schema.enum && !schema.enum.includes(v)) throw new Error('非法枚举值 ' + key);
                if (
                    schema.type &&
                    typeof schema.type === 'string' &&
                    !(schema.type === 'integer'
                        ? Number.isInteger(v)
                        : schema.type === 'array'
                        ? Array.isArray(v)
                        : schema.type === 'object'
                        ? v && typeof v === 'object' && !Array.isArray(v)
                        : typeof v === schema.type)
                )
                    throw new Error('参数类型错误 ' + key);
            }
            if (
                name === 'node.setProperty' &&
                (!safePath(params.path) || (!('value' in params) && !('value' in (params.dump || {}))))
            )
                throw new Error('无效的属性路径或缺少 value');
            if (name === 'node.create' && params.builtin && params.prefab)
                throw new Error('模板与预制体不能同时传入');
            if (name === 'node.bindProperty') {
                const bindings = params.bindings || [params];
                if (
                    !bindings.length ||
                    bindings.some((spec: any) => !spec || !('target' in spec) || (!spec.path && !spec.property))
                )
                    throw new Error('缺少绑定目标或属性');
            }
            if (switched) deferred.add('document');
            else if (name.startsWith('node.')) {
                if (!tree) tree = await Editor.Message.request('scene', 'query-node-tree');
                if (name === 'node.create' && !deferred.has(params.parent))
                    parentTarget(tree, params.parent || '@root', () => Editor.Selection.getSelected('node'));
                if (name === 'node.reparent' && !deferred.size) await reparentPlan(tree, params);
                if (manageable.test(name) && name !== 'node.bindProperty') {
                    const id = params.node ?? params.uuid;
                    if (id && !deferred.has(id) && !location(rootOf(tree), id))
                        throw new Error('目标节点不存在：' + id);
                }
            }
            if (!deferred.size) await inspect(name, params);
            if (/^scene\.(?:open|create|close|reopen)$|^prefab\.open$/.test(name)) switched = true;
            results.push({
                index,
                op: name,
                ok: true,
                write: mutates(name),
                deferred: [...deferred],
                target: params.uuid || params.node || params.dbPath || params.url || params.parent || null,
                applied: false,
            });
        } catch (e) {
            failedIndices.push(index);
            results.push({
                index,
                op: name,
                ok: false,
                error: e instanceof Error ? e.message : String(e),
                applied: false,
            });
        }
    }
    const summary = {
        total: items.length,
        dryRun: true,
        ok: items.length - failedIndices.length,
        failed: failedIndices.length,
        failedIndices,
        results,
        aborted: !!failedIndices.length,
        notExecuted: items.map((_, i) => i),
    };
    if (failedIndices.length)
        throw Object.assign(new Error('预检失败，未执行写入，索引：' + failedIndices.join(',')), { data: summary });
    return summary;
}

// Field ordering from different JSON-RPC clients must not change a request's identity.
const signature = (v: any) =>
    createHash('sha256')
        .update(
            JSON.stringify(v, (_, x) =>
                x && typeof x === 'object' && !Array.isArray(x)
                    ? Object.fromEntries(
                          Object.keys(x)
                              .sort()
                              .map((k) => [k, x[k]])
                      )
                    : x
            )
        )
        .digest('hex');
type Receipt = { request: string; steps: Record<number, { input: string; status: 'pending' | 'done' }> };
export async function managedBatch<T>(
    operationId: string,
    items: any[],
    run: (
        enter: (i: number, name: string, p: any) => Promise<boolean>,
        done: (i: number) => Promise<void>
    ) => Promise<T>
) {
    if (typeof operationId !== 'string' || !operationId.trim() || operationId.length > 100)
        throw new Error('operationId 必须为 1–100 个字符');
    const doc = unwrap((await Editor.Message.request('scene', 'query-node-tree'))?.uuid);
    if (!doc || !Editor.Project?.path) throw new Error('批次缺少项目或场景标识');
    const folder = join(Editor.Project.path, 'temp', 'cocos-mcp', 'batches');
    const file = join(folder, signature([doc, operationId]) + '.json');
    return withAssetWrite(file, async () => {
        const request = signature(items);
        const receipt: Receipt = await readFile(file, 'utf8')
            .then((text) => JSON.parse(text))
            .catch((err) => {
                if (err.code !== 'ENOENT') throw err;
                return { request, steps: {} };
            });
        if (receipt.request !== request) throw new Error('operationId 已关联不同请求');
        const persist = async () => {
            await mkdir(folder, { recursive: true });
            const tmp = file + '.' + process.pid + '.tmp';
            await writeFile(tmp, JSON.stringify(receipt));
            await rename(tmp, file);
        };
        return run(
            async (i, name, p) => {
                if (!manageable.test(name)) return false;
                if (unwrap((await Editor.Message.request('scene', 'query-node-tree'))?.uuid) !== doc)
                    throw new Error('批次执行期间已切换文档');
                if (name === 'node.create' && p.key === undefined) p.key = 'batch:' + operationId + ':' + i;
                if (name === 'node.setProperty' || name === 'node.bindProperty') p.verify = true;
                const input = signature(p);
                const previous = receipt.steps[i];
                if (previous && previous.input !== input) throw new Error('重试目标或参数已改变');
                if (previous?.status === 'pending') throw new Error('上次写入结果未知，先核对现场再提交其他批次');
                if (previous?.status === 'done') return true;
                receipt.steps[i] = { input, status: 'pending' };
                await persist();
                return false;
            },
            async (i) => {
                if (receipt.steps[i]?.status === 'pending') {
                    receipt.steps[i].status = 'done';
                    await persist();
                }
            }
        );
    });
}

function property(p: any) {
    const m = /^(?:components|__comps__)\.(\d+)\.(.+)$/.exec(p.path || '');
    return [p.uuid, m ? m[1] : 'node', m ? m[2] : p.path];
}
export async function checkedProperty(p: any) {
    const result = await sceneMethod('readComponentProperty', ...property(p), p.dump ? p.dump.value : p.value);
    if (result?.ok !== true || result.matches !== true)
        throw new Error('属性已被修改或无法验证，拒绝重复写入：' + p.path);
}
export async function snapshotProperty(p: any) {
    if (!p.uuid || !safePath(p.path)) throw new Error('可恢复写入需要明确目标及属性');
    const expected = p.dump ? p.dump.value : p.value;
    if (expected === null || (typeof expected === 'object' && ('uuid' in expected || Array.isArray(expected))))
        throw new Error('仅支持普通标量和向量属性的条件恢复');
    const result = await sceneMethod('readComponentProperty', ...property(p));
    if (!result?.ok || result.ref?.kind !== 'raw') throw new Error('无法读取原值，已拒绝写入');
    const value = result.ref.value;
    if (
        !['number', 'boolean', 'string'].includes(typeof value) &&
        !(
            value &&
            typeof value === 'object' &&
            Object.keys(expected || {}).length > 0 &&
            Object.keys(expected || {}).every((k) => typeof value[k] === 'number')
        )
    )
        throw new Error('不能可靠恢复原值');
    return value;
}
