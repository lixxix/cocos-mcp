import { spawn, ChildProcess } from 'child_process';
import { randomUUID } from 'crypto';
import { readFileSync, realpathSync } from 'fs';
import { join } from 'path';
import type { OperationDefinition } from './operations';
import { creator388, projectId } from './creator388';

type Params = Record<string, any>;
interface Session {
    id: string;
    root: string;
    project: string;
    child: ChildProcess;
    pending: Map<string, { timer: NodeJS.Timeout; finish(error?: Error, value?: any): void }>;
    expired: boolean;
    diagnostic: string;
    idle?: NodeJS.Timeout;
}
const sessions = new Map<string, Session>();
const string = { type: 'string', minLength: 1 };
const integer = (minimum: number, maximum: number) => ({ type: 'integer', minimum, maximum });
const choices = (...values: string[]) => ({ type: 'string', enum: values });
const flag = { type: 'boolean' };
const timeoutMs = integer(50, 90000);
const number = { type: 'number' };

function errorWith(message: string, code: string, details?: Params) {
    return Object.assign(new Error(message), { data: { ...details, code } });
}

function expire(s: Session, reason: string) {
    if (s.expired) return;
    s.expired = true;
    sessions.delete(s.id);
    clearTimeout(s.idle);
    for (const task of s.pending.values()) task.finish(errorWith(reason, 'SESSION_EXPIRED'));
    if (s.child.connected) s.child.disconnect();
    if (s.child.pid && s.child.exitCode === null && !s.child.signalCode) {
        setTimeout(() => {
            if (s.child.exitCode === null && !s.child.signalCode) s.child.kill();
        }, 4000).unref();
    }
}

export function stopPreviews() {
    for (const s of sessions.values()) expire(s, '插件已卸载');
}

function launch(root: string, project: string): Session {
    if (sessions.size >= 4) throw new Error('最多同时开启 4 个预览，请先结束不需要的会话');
    const worker = join(__dirname, '..', 'browser', 'driver.cjs');
    const env = { ...process.env };
    delete env.COCOS_MCP_TOKEN;
    delete env.COCOS_MCP_BRIDGE;
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(env.COCOS_MCP_NODE || 'node', [worker], {
        cwd: join(__dirname, '..'),
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        env,
    });
    const s: Session = { id: randomUUID(), child, root, project, expired: false, diagnostic: '', pending: new Map() };
    sessions.set(s.id, s);
    child.stderr?.on('data', (chunk) => {
        s.diagnostic = (s.diagnostic + String(chunk)).slice(-500);
    });
    child.on('error', (e) => expire(s, '浏览器驱动启动失败，请检查 COCOS_MCP_NODE：' + e.message));
    child.on('exit', (code) => expire(s, '浏览器驱动已退出 (' + code + ') ' + s.diagnostic));
    child.on('message', (m: any) => {
        if (m.closed) return expire(s, m.closed);
        const request = s.pending.get(m.id);
        if (!request) return;
        if (m.error) request.finish(errorWith(m.error, m.code || 'PREVIEW_ERROR', m.details));
        else request.finish(undefined, m.result);
    });
    return s;
}

function call(s: Session, name: string, params: Params, info?: Params) {
    if (s.expired) throw errorWith('预览会话已失效', 'SESSION_EXPIRED');
    if (s.pending.size >= 10) throw new Error('会话请求过多，请等待正在执行的操作完成');
    clearTimeout(s.idle);
    s.idle = setTimeout(() => expire(s, '闲置超过 15 分钟，已关闭预览'), 15 * 60 * 1000);
    s.idle.unref();
    const id = randomUUID();
    return new Promise<any>((resolve, reject) => {
        const timer = setTimeout(() => {
            finish(errorWith('驱动没有响应。操作结果未知，请核实后再执行。', 'OUTCOME_UNKNOWN'));
            expire(s, '请求超时');
        }, 105000);
        function finish(error?: Error, result?: any) {
            clearTimeout(timer);
            s.pending.delete(id);
            if (error) reject(error);
            else resolve(result);
        }
        s.pending.set(id, { finish, timer });
        try {
            s.child.send({ id, name, params, info }, (error) => {
                if (error) finish(errorWith('驱动通信失败', 'DRIVER_UNAVAILABLE'));
            });
        } catch (e: any) {
            finish(e);
        }
    });
}

async function creatorUrl(root: string, explicit?: string) {
    let discovered: any;
    try {
        let timer: NodeJS.Timeout | undefined;
        try {
            discovered = await Promise.race([
                creator388.previewUrl(),
                new Promise((resolve) => {
                    timer = setTimeout(resolve, 1800);
                }),
            ]);
        } finally {
            clearTimeout(timer);
        }
    } catch {
        /* Fallback to this project's Creator server profile. */
    }
    let port: number | undefined;
    if (typeof discovered === 'string') {
        try {
            port = Number(new URL(discovered).port);
        } catch {
            /* No discovery API. */
        }
    }
    if (!port) {
        try {
            port = Number(
                JSON.parse(readFileSync(join(root, 'profiles/v2/packages/server.json'), 'utf8')).server_port
            );
        } catch {
            /* An explicit URL is still supported without project integration. */
        }
    }
    const trustedPort = Number.isInteger(port) && port! > 0 && port! <= 65535 ? port : undefined;
    if (!explicit && !trustedPort) throw new Error('未发现本项目的预览端口，请指定本机 url');
    const url = new URL(explicit || 'http://127.0.0.1:' + trustedPort + '/');
    if (trustedPort && Number(url.port) !== trustedPort) throw new Error('预览地址端口与本项目不符');
    return { url: url.href, trustedPort };
}

export async function runPreview(name: string, params: Params) {
    const root = realpathSync(Editor.Project.path);
    const project = projectId(root);
    if (name === 'preview.start') {
        const mode = params.mode || 'creator';
        if (!['creator', 'release', 'debug'].includes(mode)) throw new Error('不支持的预览模式');
        if (mode === 'release' && params.adapter) throw new Error('正式包禁止注入调试脚本');
        if (mode !== 'creator' && params.url) throw new Error('构建包使用 dir 指定项目内构建目录');
        const endpoint = mode === 'creator' ? await creatorUrl(root, params.url) : {};
        const session = launch(root, project);
        try {
            const result = await call(
                session,
                name,
                { ...params, mode },
                { root, project, sessionId: session.id, ...endpoint }
            );
            return { sessionId: session.id, projectId: project, ...result };
        } catch (e) {
            expire(session, '预览未启动');
            throw e;
        }
    }
    if (name === 'console.logs' && !params.sessionId) {
        const { readEditorLogs } = require('../browser/logs.cjs');
        return readEditorLogs(root, params);
    }
    const session = sessions.get(params.sessionId);
    if (!session) throw errorWith('未知或已结束的会话，请重新启动预览', 'SESSION_EXPIRED');
    if (session.root !== root || session.project !== project) {
        expire(session, '项目已切换');
        throw errorWith('会话不属于当前工程', 'PROJECT_CHANGED');
    }
    if (name === 'preview.stop') {
        try {
            return await call(session, name, params);
        } finally {
            expire(session, '预览已结束');
        }
    }
    return call(session, name, params);
}

function operation(
    name: string,
    title: string,
    description: string,
    fields: Params,
    required: string[] = []
): OperationDefinition {
    const properties = name === 'preview.start' ? fields : { sessionId: string, ...fields };
    return {
        name,
        title,
        description,
        params: Object.fromEntries(Object.keys(properties).map((k) => [k, properties[k].description || k])),
        schema: {
            type: 'object',
            properties,
            additionalProperties: false,
            required: name === 'preview.start' || name === 'console.logs' ? required : ['sessionId', ...required],
        },
        run: (params) => runPreview(name, params),
    };
}
const args = { type: 'object', description: '只接受游戏声明的 JSON 参数' };
const maxW = integer(64, 4096);
const entry = {
    type: 'object',
    additionalProperties: false,
    required: ['type'],
    properties: {
        type: choices('click', 'tap', 'move', 'drag', 'wheel', 'key', 'sleep', 'down', 'up'),
        x: number,
        y: number,
        toX: number,
        toY: number,
        touch: flag,
        key: string,
        action: choices('press', 'down', 'up'),
        deltaX: number,
        deltaY: number,
        ms: integer(0, 10000),
        steps: integer(1, 120),
    },
};

export const previewOps: OperationDefinition[] = [
    operation(
        'preview.start',
        '启动本机预览',
        'mode 默认 creator，自动查预览端口或指定 url。release/debug 用项目内 build 子目录 dir。creator 的 adapter 默认关闭，debug 自动配对。默认等场景就绪，普通网页可用 waitFor=canvas/page。',
        {
            mode: choices('creator', 'release', 'debug'),
            url: string,
            dir: string,
            adapter: flag,
            width: integer(240, 4096),
            height: integer(240, 4096),
            dpr: { type: 'number', minimum: 0.5, maximum: 4 },
            mobile: flag,
            waitFor: choices('scene', 'canvas', 'page'),
            timeoutMs,
        }
    ),
    operation('preview.stop', '停止本次预览', '关闭指定会话创建的浏览器和临时静态服务。', {}),
    operation('preview.capture', '截取运行画面', '截取游戏画布或可见整页，包括 3D 画面和 HUD，以 JPEG 图像块返回。', {
        target: choices('canvas', 'page'),
        maxW,
    }),
    operation(
        'preview.input',
        '模拟玩家操作',
        '坐标原点均在左上。canvas 用画布 CSS 像素，normalized 为 [0,1)，buffer 用渲染缓冲区像素，viewport 用窗口 CSS 像素。按顺序报告实际注入步骤。',
        {
            steps: { type: 'array', minItems: 1, maxItems: 100, items: entry },
            space: choices('canvas', 'normalized', 'viewport', 'buffer'),
            requestId: string,
        },
        ['steps']
    ),
    operation(
        'preview.wait',
        '等待运行条件',
        'condition 可为画布、场景、节点名、日志、项目查询或事件。query 可指定点分字段 path、equals，log 用 name 做文本匹配，event 采用适配器声明。',
        {
            condition: choices('canvas', 'scene', 'node', 'log', 'query', 'event'),
            name: string,
            args,
            path: string,
            equals: {},
            after: integer(0, 2147483647),
            timeoutMs,
        },
        ['condition']
    ),
    operation(
        'preview.tree',
        '读取运行时节点树',
        'objectId 或 path 指定子树，受深度和数量限制。记录短期对象 ID，页面或场景切换后失效。',
        {
            objectId: string,
            path: string,
            depth: integer(0, 20),
            limit: integer(1, 1000),
        }
    ),
    operation(
        'preview.inspect',
        '检查运行时对象',
        '按短期 objectId 读取允许的属性、变换、组件名称与场景路径。',
        {
            objectId: string,
            fields: {
                type: 'array',
                items: choices(
                    'name',
                    'path',
                    'active',
                    'activeInHierarchy',
                    'layer',
                    'position',
                    'worldPosition',
                    'scale',
                    'eulerAngles',
                    'components',
                    'childCount'
                ),
            },
        },
        ['objectId']
    ),
    operation('preview.metrics', '采样运行性能', '基于浏览器帧时间和可读的 Cocos 设备指标。缺失指标不填零。', {
        durationMs: integer(100, 15000),
    }),
    operation(
        'console.logs',
        '读取分来源日志',
        '使用 sessionId 读取浏览器日志。编辑器和编译日志使用 source 和文件偏移 after，不要求会话。',
        {
            source: choices('all', 'browser', 'pageerror', 'resource', 'editor', 'compile'),
            level: choices('debug', 'info', 'warn', 'error'),
            after: integer(0, Number.MAX_SAFE_INTEGER),
            limit: integer(1, 500),
            contains: { type: 'string' },
        }
    ),
    operation(
        'debug.capabilities',
        '查询项目声明的调试能力',
        '列出已配对项目的查询、动作、事件和参数约束，未接入也可用普通输入。',
        {}
    ),
    operation(
        'debug.query',
        '查询项目调试状态',
        '执行项目声明的只读查询，返回 value、采样时间及会话标识。',
        { name: string, args, timeoutMs },
        ['name']
    ),
    operation(
        'debug.action',
        '执行项目调试动作',
        '仅限已配对的开发预览或独立调试包。相同 requestId 与参数只执行一次，超时后请先查询状态。',
        { name: string, args, requestId: string, timeoutMs },
        ['name']
    ),
];
