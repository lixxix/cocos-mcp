import { spawn, ChildProcess } from 'child_process';
import { randomUUID } from 'crypto';
import { join } from 'path';
import { realpathSync, readFileSync, writeFileSync, mkdirSync, existsSync, renameSync } from 'fs';
import type { OperationDefinition } from './operations';
import { creator388, projectId } from './creator388';

type Params = Record<string, any>;
type Status = 'queued' | 'running' | 'complete' | 'failed' | 'interrupted';
interface Job {
    buildId: string;
    projectId: string;
    status: Status;
    createdAt: number;
    phase: string;
    progress: number;
    sequence: number;
    logs: { seq: number; time: number; text: string }[];
    result?: any;
    error?: string;
}
const jobs = new Map<string, Job>();
const children = new Set<ChildProcess>();
const worker = join(__dirname, '..', 'scripts', 'web-mobile.js');
const { safePath } = require('../scripts/lib/artifacts');
const valid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const idField = { type: 'string', pattern: valid.source, description: 'build_web_mobile 返回的任务 ID' };
function root() {
    return realpathSync(Editor.Project.path);
}
function recordPath(id: string) {
    if (!valid.test(id)) throw Error('无效构建 ID');
    return safePath(root(), 'temp/cocos-mcp/jobs/' + id + '.json');
}
function persist(job: Job) {
    const target = recordPath(job.buildId);
    mkdirSync(join(target, '..'), { recursive: true });
    const pending = target + '.' + randomUUID();
    writeFileSync(pending, JSON.stringify(job), { flag: 'wx' });
    renameSync(pending, target);
}
function record(job: Job, message: string) {
    const text = message
        .replace(/(token|password|authorization|secret)\s*[:=]\s*\S+/gi, '$1=[omitted]')
        .slice(0, 450);
    job.logs.push({ time: Date.now(), seq: ++job.sequence, text });
    if (job.logs.length > 200) job.logs.shift();
}
function callWorker(args: Params, progress?: (data: any) => void) {
    return new Promise<any>((resolve, reject) => {
        const env = { ...process.env };
        delete env.COCOS_MCP_TOKEN;
        delete env.COCOS_MCP_BRIDGE;
        delete env.ELECTRON_RUN_AS_NODE;
        const child = spawn(process.env.COCOS_MCP_NODE || 'node', [worker], {
            env,
            cwd: args.project,
            windowsHide: true,
            stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        });
        children.add(child);
        let message = '',
            value: any,
            error = '';
        child.stderr?.on('data', (b: Buffer) => {
            message = (message + b.toString()).slice(-900);
        });
        child.on('message', (data: any) => {
            if (data.error) error = data.error;
            else if (data.result) value = data.result;
            else progress?.(data);
        });
        child.on('error', reject);
        child.on('close', (code) => {
            children.delete(child);
            if (error || !value || code !== 0) reject(Error(error || message || '构建进程已停止'));
            else resolve(value);
        });
        if (child.connected) child.send(args);
    });
}
export function stopBuilds() {
    for (const p of children) if (p.connected) p.disconnect();
}
function get(id: string) {
    const f = recordPath(id);
    const j: Job = jobs.get(id) || JSON.parse(readFileSync(f, 'utf8'));
    if (j.buildId !== id || j.projectId !== projectId(root())) throw Error('任务不属于当前项目');
    if (!jobs.has(id) && ['queued', 'running'].includes(j.status)) j.status = 'interrupted';
    return j;
}
function status(job: Job, after = 0) {
    return { ...job, logs: job.logs.filter((l) => l.seq > after), nextCursor: job.sequence };
}

function launch(args: Params) {
    if (args.mode !== undefined && !['release', 'both'].includes(args.mode))
        throw Error('mode 仅可为 release 或 both');
    if (args.fromBuild !== undefined && (typeof args.fromBuild !== 'string' || !args.fromBuild.trim()))
        throw Error('现有构建路径无效');
    const project = root();
    const id = projectId(project);
    const running = [...jobs.values()].find((j) => j.projectId === id && ['queued', 'running'].includes(j.status));
    if (running) throw Object.assign(Error('本项目已有构建任务'), { data: { buildId: running.buildId } });
    const j: Job = {
        buildId: randomUUID(),
        projectId: id,
        status: 'queued',
        createdAt: Date.now(),
        phase: 'queued',
        progress: 0,
        sequence: 0,
        logs: [],
    };
    const creator = process.env.COCOS_CREATOR_BIN || creator388.executable();
    const params = {
        project,
        creator,
        buildId: j.buildId,
        mode: args.mode || 'release',
        orientation: args.orientation,
        scene: args.scene,
        fromBuild: args.fromBuild,
    };
    persist(j);
    jobs.set(j.buildId, j);
    j.status = 'running';
    callWorker(params, (d) => {
        j.phase = d.phase;
        j.progress = Math.max(j.progress, Number(d.progress) || 0);
        if (d.message) record(j, d.message);
    })
        .then(
            (result) => {
                j.result = result;
                j.status = 'complete';
                j.progress = 100;
            },
            (err) => {
                j.error = err.message;
                j.status = 'failed';
                record(j, err.message);
            }
        )
        .finally(() => {
            try {
                persist(j);
            } catch (e) {
                console.warn('[cocos-mcp] 未能保存构建日志', String(e));
            }
            if (jobs.size > 40) jobs.delete(jobs.keys().next().value!);
        });
    return status(j);
}

async function checkRuntime(dir: string, mode: 'release' | 'debug') {
    const ops: OperationDefinition[] = require('./preview-ops').previewOps;
    const invoke = (op: string, args: Params) => ops.find((x) => x.name === op)!.run(args);
    const s = await invoke('preview.start', {
        mode,
        dir,
        waitFor: 'scene',
        width: 390,
        height: 844,
        dpr: 1,
        mobile: true,
    });
    const { sessionId } = s;
    try {
        const shot = await invoke('preview.capture', { sessionId, target: 'canvas', maxW: 390 });
        const caps = await invoke('debug.capabilities', { sessionId });
        const logs = await invoke('console.logs', { sessionId, limit: 100, level: 'error' });
        const errors = logs.entries.filter(
            (e: any) => ['browser', 'resource', 'pageerror'].includes(e.source) && e.level === 'error'
        );
        const connections = [...(caps.connections || [])].filter((url: string) =>
            /cocos[-_]mcp|mcp[-_]debug|\/mcp\b/i.test(url)
        );
        const linked =
            mode === 'debug'
                ? caps.connected &&
                  caps.paired &&
                  caps.adapterLoaded &&
                  Object.keys(caps.actions || {}).length + Object.keys(caps.queries || {}).length > 0
                : !caps.connected &&
                  !caps.paired &&
                  !caps.adapterLoaded &&
                  !(caps.adapterRequests || []).length &&
                  !connections.length;
        return {
            passed: !!(linked && shot.base64 && s.sceneReady && !errors.length),
            sceneReady: s.sceneReady,
            adapter: !!caps.connected,
            connections: connections.length,
            errors: errors.slice(0, 10),
        };
    } finally {
        await invoke('preview.stop', { sessionId });
    }
}

async function verify(args: Params) {
    if (!valid.test(args.buildId)) throw Error('无效构建 ID');
    const project = root();
    const folder = safePath(project, 'build/cocos-mcp/' + args.buildId);
    if (!existsSync(folder)) throw Error('该项目不存在此构建');
    const result = await callWorker({ project, buildId: args.buildId, verify: true });
    const runtime: Params = {};
    if (args.runtime === true) {
        for (const key of Object.keys(result.bundles) as ('debug' | 'release')[]) {
            try {
                runtime[key] = await checkRuntime('build/cocos-mcp/' + args.buildId + '/' + key, key);
            } catch (e: any) {
                runtime[key] = { passed: false, error: e.message };
            }
        }
    }
    const passed = args.runtime === true && Object.values(runtime).every((v) => v.passed === true);
    const report = {
        ...result,
        runtime: args.runtime === true ? runtime : 'not-run',
        isolationPassed: passed,
        checkedAt: Date.now(),
    };
    writeFileSync(safePath(folder, 'verification-' + randomUUID() + '.json'), JSON.stringify(report, null, 2), {
        flag: 'wx',
    });
    if (args.runtime === true && !passed)
        throw Object.assign(Error('Web Mobile 运行隔离检查未通过'), { data: report });
    return report;
}

export const buildOps: OperationDefinition[] = [
    {
        name: 'build.webMobile',
        title: '启动 Web Mobile 构建',
        description:
            '用 3.8.8 CLI 在临时副本构建。默认 release，both 需项目 mcp-debug/adapter.js。异步返回 buildId；输出到 build/cocos-mcp/<buildId>，不覆盖用户已有目录。仅打包已保存文件。',
        params: {
            mode: 'release 或 both',
            scene: '入口场景 URL 或 UUID，多场景必填',
            orientation: '屏幕方向',
            fromBuild: '可选，使用项目 build/ 下现有正式构建，跳过 CLI',
        },
        schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
                mode: { type: 'string', enum: ['release', 'both'] },
                scene: { type: 'string' },
                orientation: { type: 'string', enum: ['auto', 'portrait', 'landscape'] },
                fromBuild: { type: 'string' },
            },
        },
        async run(params) {
            return launch(params);
        },
    },
    {
        name: 'build.status',
        title: '查询构建进度',
        description: '读取任务状态、分阶段进度、增量日志、输出目录和静态检查结果。',
        params: { buildId: '构建任务 ID', after: '上次的 nextCursor' },
        schema: {
            type: 'object',
            additionalProperties: false,
            required: ['buildId'],
            properties: { buildId: idField, after: { type: 'integer', minimum: 0 } },
        },
        async run(args) {
            return status(get(args.buildId), args.after);
        },
    },
    {
        name: 'build.verify',
        title: '核验 Web Mobile 产物',
        description:
            '重新核对文件、ZIP、调试入口白名单。runtime=true 还启动本机浏览器验证正式包及调试包隔离；未进行运行检查时不标记通过。',
        params: { buildId: '构建任务 ID', runtime: '是否同时运行浏览器冒烟测试' },
        schema: {
            type: 'object',
            additionalProperties: false,
            required: ['buildId'],
            properties: { buildId: idField, runtime: { type: 'boolean' } },
        },
        run: verify,
    },
];
