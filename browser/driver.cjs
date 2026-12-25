'use strict';
// One project, one disposable browser profile, one IPC pipe to the Creator extension.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { clean, select, readEditorLogs } = require('./logs.cjs');
const { makeAdapter } = require('./adapter.cjs');
const { readTree, metrics, readSurface, interact, screenshot } = require('./page.cjs');

function requireLocal(base, relative) {
    if (typeof relative !== 'string' || !relative || path.isAbsolute(relative) || relative.includes(':'))
        throw new Error('只支持项目内相对路径');
    const target = path.resolve(base, relative);
    if (!target.startsWith(base + path.sep) || !fs.realpathSync(target).startsWith(base + path.sep))
        throw new Error('文件超出本项目目录');
    let node = base;
    for (const part of path.relative(base, target).split(path.sep)) {
        node = path.join(node, part);
        if (fs.lstatSync(node).isSymbolicLink()) throw new Error('预览禁止目录跳转');
    }
    return target;
}

function loopback(url) {
    const u = new URL(url);
    if (
        u.protocol !== 'http:' ||
        !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) ||
        !u.port ||
        u.username ||
        u.password ||
        u.search ||
        u.hash
    )
        throw new Error('仅接受本机 HTTP 预览地址和明确端口，禁止凭据与 URL 参数');
    return u;
}

function integer(v, def, min, max) {
    const value = v ?? def;
    if (!Number.isInteger(value) || value < min || value > max)
        throw new Error('参数应是范围内的整数 ' + min + '..' + max);
    return value;
}
const types = {
    '.js': 'application/javascript',
    '.mjs': 'application/javascript',
    '.css': 'text/css',
    '.html': 'text/html',
    '.json': 'application/json',
    '.wasm': 'application/wasm',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
    '.woff2': 'font/woff2',
    '.svg': 'image/svg+xml',
    '.mp3': 'audio/mpeg',
    '.ogg': 'audio/ogg',
};
function serverFor(root) {
    const server = http.createServer((req, res) => {
        if (req.headers.host !== '127.0.0.1:' + server.address().port || !['GET', 'HEAD'].includes(req.method))
            return res.writeHead(403).end();
        try {
            const requested = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
            const file = requireLocal(root, requested === '/' ? 'index.html' : requested.slice(1));
            if (!fs.statSync(file).isFile()) throw new Error('not file');
            res.writeHead(200, {
                'Content-Type': types[path.extname(file).toLowerCase()] || 'application/octet-stream',
                'X-Content-Type-Options': 'nosniff',
                'Cache-Control': 'no-store',
            });
            if (req.method === 'HEAD') res.end();
            else
                fs.createReadStream(file)
                    .on('error', () => res.destroy())
                    .pipe(res);
        } catch {
            res.writeHead(404).end();
        }
    });
    return server;
}
function fail(code, message, details = {}) {
    return Object.assign(new Error(message), { code, details });
}
function infoFor(info, p) {
    const packed = p.mode !== 'creator';
    if (p.mode === 'release' && p.adapter) throw new Error('正式包禁止调试');
    for (const key of ['adapter', 'mobile'])
        if (p[key] !== undefined && typeof p[key] !== 'boolean') throw new Error(key + ' 只能是布尔值');
    if (!packed) {
        const url = loopback(info.url);
        if (p.adapter && (!info.trustedPort || Number(url.port) !== info.trustedPort || url.pathname !== '/'))
            throw new Error('调试脚本仅可接入当前项目已发现的 Creator 预览首页');
        const adapter = p.adapter ? requireLocal(info.root, 'mcp-debug/adapter.js') : undefined;
        if (adapter && fs.statSync(adapter).size > 1024 * 1024) throw new Error('预览适配脚本上限 1 MiB');
        return { url, adapter };
    }
    const base = requireLocal(info.root, p.dir || 'build/web-mobile');
    if (!base.startsWith(path.join(info.root, 'build') + path.sep)) throw new Error('目录应位于本项目 build/ 下');
    requireLocal(base, 'index.html');
    const marker = path.join(base, 'mcp-debug.json');
    if (p.mode === 'debug') {
        const meta = JSON.parse(fs.readFileSync(requireLocal(base, 'mcp-debug.json'), 'utf8'));
        if (
            meta.version !== 1 ||
            meta.projectId !== info.project ||
            meta.adapter !== 'mcp-adapter.js' ||
            typeof meta.buildId !== 'string' ||
            !meta.buildId
        )
            throw new Error('调试包身份或协议与当前项目不符');
        requireLocal(base, 'mcp-adapter.js');
        return { base, buildId: meta.buildId };
    }
    if (p.mode !== 'release' || fs.existsSync(marker) || fs.existsSync(path.join(base, 'mcp-adapter.js')))
        throw new Error('正式包目录中发现调试入口或不支持的模式');
    return { base };
}
function playwright() {
    if (Number(process.versions.node.split('.')[0]) < 20)
        throw new Error('浏览器驱动需要 Node 20+，请配置 COCOS_MCP_NODE');
    try {
        return require(process.env.COCOS_MCP_PLAYWRIGHT || 'playwright-core');
    } catch {
        throw new Error('未安装 playwright-core，请安装到插件或设置 COCOS_MCP_PLAYWRIGHT。其他编辑器工具不受影响。');
    }
}

function createDriver() {
    let server, browser, page, info, cdp, adapter, mode, url, buildId;
    let seq = 0,
        step = 0,
        loaded = false,
        stale = false,
        stopping = false;
    const logs = [],
        connections = [],
        adapterRequests = [];
    const requests = new Map();
    function record(source, level, text) {
        logs.push({ seq: ++seq, time: new Date().toISOString(), source, level, text: clean(text), step });
        if (logs.length > 900) logs.shift();
    }
    function queryLogs(p) {
        if (p.source === 'editor' || p.source === 'compile') return readEditorLogs(info.root, p);
        const after = Number(p.after) || 0,
            limit = integer(p.limit, 100, 1, 500);
        const filtered = select(
            logs.filter((e) => e.seq > after && (!p.source || p.source === 'all' || e.source === p.source)),
            p
        );
        const entries = filtered.slice(0, limit),
            hasMore = filtered.length > limit;
        return {
            entries,
            nextCursor: hasMore ? entries[entries.length - 1].seq : seq,
            hasMore,
            truncated: !!logs.length && logs[0].seq > after + 1,
            unavailable: [],
            cursorUnit: 'sequence',
            separateSources: ['editor', 'compile'],
        };
    }
    async function stop() {
        stopping = true;
        if (browser) await browser.close().catch(() => {});
        if (server?.listening)
            await new Promise((done) => {
                server.close(done);
                server.closeAllConnections?.();
            });
        return {
            stopped: true,
            sessionId: info?.sessionId,
            browserClosed: !browser?.isConnected(),
            serverClosed: !server?.listening,
            remaining: [],
        };
    }

    async function start(p, ctx) {
        if (info) throw new Error('不可重复启动同一会话');
        info = ctx;
        mode = p.mode;
        const input = infoFor(info, p);
        const paired = mode === 'debug' || (mode === 'creator' && p.adapter === true);
        buildId = input.buildId;
        const { chromium } = playwright();
        const timeout = integer(p.timeoutMs, 30000, 50, 90000);
        const width = integer(p.width, p.mobile ? 390 : 840, 240, 4096),
            height = integer(p.height, p.mobile ? 844 : 1330, 240, 4096);
        const dpr = p.dpr ?? 1;
        if (
            typeof dpr !== 'number' ||
            !Number.isFinite(dpr) ||
            dpr < 0.5 ||
            dpr > 4 ||
            width * height * dpr * dpr > 18000000
        )
            throw new Error('无效 DPR 或视口超出 1800 万像素');
        if (input.base) {
            server = serverFor(input.base);
            await new Promise((ok, bad) => {
                server.once('error', bad);
                server.listen(0, '127.0.0.1', ok);
            });
            url = loopback('http://127.0.0.1:' + server.address().port + '/');
        } else url = input.url;
        const opt = process.env.COCOS_MCP_CHROME
            ? { executablePath: process.env.COCOS_MCP_CHROME }
            : { channel: 'chrome' };
        try {
            browser = await chromium.launch({
                ...opt,
                headless: true,
                timeout: 20000,
                args: ['--enable-unsafe-swiftshader', '--no-first-run'],
            });
        } catch (e) {
            throw new Error(
                '浏览器无法启动。请安装 Chrome 或配置 COCOS_MCP_CHROME。' + clean(e.message).slice(0, 220)
            );
        }
        if (stopping) {
            await browser.close();
            throw new Error('启动已取消');
        }
        browser.once('disconnected', () => {
            stale = true;
        });
        const context = await browser.newContext({
            viewport: { width, height },
            deviceScaleFactor: dpr,
            hasTouch: true,
            isMobile: !!p.mobile,
            ...(p.mobile
                ? {
                      userAgent:
                          'Mozilla/5.0 (Linux; Android 14; Android) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Mobile Safari/537.36',
                  }
                : {}),
            acceptDownloads: false,
            serviceWorkers: 'block',
        });
        // Block requests to other origins, including other local applications.
        await context.route('**/*', (route) => {
            const u = new URL(route.request().url());
            if (['data:', 'blob:'].includes(u.protocol) || u.origin === url.origin) return route.continue();
            record('resource', 'warn', '阻止跨源请求 ' + u.origin);
            return route.abort('blockedbyclient');
        });
        if (context.routeWebSocket)
            await context.routeWebSocket('**/*', (socket) => {
                const u = new URL(socket.url());
                const endpoint = u.protocol + '//' + u.host + u.pathname;
                if (connections.length < 100) connections.push(clean(endpoint));
                if (mode === 'creator' && u.protocol === 'ws:' && u.host === url.host) socket.connectToServer();
                else {
                    record('resource', 'warn', '阻止 WebSocket ' + endpoint);
                    socket.close();
                }
            });
        page = await context.newPage();
        page.setDefaultTimeout(5000);
        page.on('popup', (pop) => pop.close().catch(() => {}));
        page.on('console', (m) =>
            record('browser', { error: 'error', warning: 'warn', debug: 'debug' }[m.type()] || 'info', m.text())
        );
        page.on('pageerror', (e) => record('pageerror', 'error', e.stack || e.message));
        page.on('response', (r) => {
            if (r.status() >= 400) record('resource', 'error', r.status() + ' ' + new URL(r.url()).pathname);
        });
        page.on('request', (r) => {
            const u = new URL(r.url());
            if (/mcp-(adapter|debug)/i.test(u.pathname) && adapterRequests.length < 100)
                adapterRequests.push(u.pathname);
        });
        page.on('requestfailed', (r) =>
            record('resource', 'error', clean(r.failure()?.errorText) + ' ' + new URL(r.url()).pathname)
        );
        page.on('framenavigated', (f) => {
            if (loaded && f === page.mainFrame()) stale = true;
        });
        page.on('dialog', (d) => d.dismiss().catch(() => {}));
        page.on('close', () => {
            stale = true;
        });
        page.on('crash', () => {
            stale = true;
        });
        cdp = await context.newCDPSession(page);
        if (paired) {
            await page.addInitScript((expected) => {
                if (
                    window.top === window &&
                    location.href === expected &&
                    !sessionStorage.getItem('__mcp_session_started__')
                ) {
                    sessionStorage.setItem('__mcp_session_started__', '1');
                    Object.defineProperty(window, '__COCOS_MCP_PAIRED__', { value: true, configurable: false });
                }
            }, url.href);
        }
        const response = await page.goto(url.href, { timeout, waitUntil: 'domcontentloaded' });
        loaded = true;
        if (!response?.ok() || new URL(page.url()).origin !== url.origin)
            throw new Error('预览页加载失败或目标发生跳转');
        const target = p.waitFor ?? 'scene';
        if (!['page', 'canvas', 'scene'].includes(target)) throw new Error('无效 waitFor');
        const deadline = Date.now() + timeout;
        let surface;
        do {
            surface = await readSurface(page, target === 'scene' || !!input.adapter);
            if (target === 'page' || (target === 'canvas' ? surface.canvas : surface.sceneReady)) break;
            await page.waitForTimeout(100);
        } while (Date.now() < deadline);
        if (input.adapter) {
            if (stale || page.url() !== url.href || !surface.sceneReady)
                throw new Error('Creator 场景未就绪，未接入调试脚本');
            await page.addScriptTag({ path: input.adapter });
        }
        adapter = makeAdapter(page, paired);
        const capabilities = await adapter.capabilities();
        const common = {
            sessionId: info.sessionId,
            mode,
            buildId,
            url: url.href,
            projectId: info.project,
            pageLoaded: true,
            ...surface,
            adapterLoaded: capabilities.adapterLoaded,
            paired,
            debugConnected: capabilities.connected,
        };
        if (target !== 'page' && !(target === 'canvas' ? surface.canvas : surface.sceneReady)) {
            throw fail('NOT_READY', '已加载页面，未等到 ' + target + ' 就绪。可用 waitFor=page 启动以诊断。', {
                ...common,
                logs: logs.slice(-12),
                capture: await captureFailure(),
            });
        }
        return common;
    }
    async function captureFailure() {
        try {
            return await screenshot(page, cdp, { target: 'page', maxW: 768 });
        } catch {
            return null;
        }
    }
    async function wait(p) {
        const begin = Date.now(),
            limit = integer(p.timeoutMs, 8000, 50, 90000);
        if (['node', 'log', 'event', 'query'].includes(p.condition) && (!p.name || typeof p.name !== 'string'))
            throw new Error('此等待条件需要 name 参数');
        let last = null;
        do {
            if (stale) throw fail('SESSION_EXPIRED', '页面已经变化，请重新启动预览');
            if (p.condition === 'canvas' || p.condition === 'scene') {
                const s = await readSurface(page, p.condition === 'scene');
                last = s;
                if (p.condition === 'scene' ? s.sceneReady : s.canvas) break;
            } else if (p.condition === 'node') {
                const tree = await readTree(page, { path: p.name, depth: 0 }, info.sessionId);
                if (tree.nodes.length) {
                    last = tree.nodes[0];
                    break;
                }
            } else if (p.condition === 'log') {
                last = queryLogs({ after: p.after, contains: p.name, limit: 1 }).entries[0];
                if (last) break;
            } else if (p.condition === 'query' || p.condition === 'event') {
                const kind = p.condition === 'query' ? 'queries' : 'events';
                const value = await adapter.call(
                    kind,
                    p.name,
                    p.args || {},
                    Math.min(3000, Math.max(50, limit - (Date.now() - begin)))
                );
                last = p.path
                    ? String(p.path)
                          .split('.')
                          .reduce((a, k) => (a != null && Object.hasOwn(a, k) ? a[k] : undefined), value)
                    : value;
                if (Object.hasOwn(p, 'equals') ? require('node:util').isDeepStrictEqual(last, p.equals) : !!last)
                    break;
            } else throw new Error('无效等待条件');
            if (Date.now() - begin >= limit)
                throw fail('WAIT_TIMEOUT', '等待条件超时', {
                    last: last ?? null,
                    elapsedMs: Date.now() - begin,
                    logs: logs.slice(-12),
                    capture: await captureFailure(),
                });
            await page.waitForTimeout(65);
        } while (true);
        return { matched: true, value: last, elapsedMs: Date.now() - begin };
    }
    async function dispatch(name, p = {}, ctx) {
        if (name === 'preview.start') return start(p, ctx);
        if (name === 'preview.stop') return stop();
        if (!loaded || p.sessionId !== info.sessionId) throw fail('SESSION_EXPIRED', '未绑定当前项目会话');
        if (name === 'console.logs') return queryLogs(p);
        if (stale || page.isClosed() || new URL(page.url()).origin !== url.origin)
            throw fail('SESSION_EXPIRED', '页面已刷新或会话已结束');
        if (name === 'debug.capabilities')
            return { ...(await adapter.capabilities()), adapterRequests, connections, buildId, mode };
        if (name === 'preview.tree' || name === 'preview.inspect')
            return readTree(page, p, info.sessionId, name === 'preview.inspect');
        if (name === 'preview.capture')
            return { ...(await screenshot(page, cdp, p)), buildId, mode, time: new Date().toISOString(), step };
        if (name === 'preview.wait') return wait(p);
        if (name === 'preview.metrics') return metrics(page, integer(p.durationMs, 1000, 100, 15000));
        if (name === 'debug.query' || name === 'debug.action' || name === 'preview.input') {
            if (
                p.requestId !== undefined &&
                (typeof p.requestId !== 'string' || !p.requestId.trim() || p.requestId.length > 200)
            )
                throw new Error('requestId 应为长度 1～200 的字符串');
            const action = name !== 'debug.query';
            const key = action ? p.requestId : null;
            const fingerprint = key && JSON.stringify([name, p.steps, p.space, p.name, p.args]);
            if (key && requests.has(key)) {
                const prior = requests.get(key);
                if (prior.fingerprint !== fingerprint)
                    throw fail('REQUEST_CONFLICT', '相同 requestId 的参数发生变化');
                if (prior.error) throw prior.error;
                return { ...prior.result, replayed: true };
            }
            if (key && requests.size >= 500) throw new Error('本会话已达到 500 个受保护请求，请重开会话');
            try {
                if (action) step++;
                const result =
                    name === 'preview.input'
                        ? await interact(page, cdp, p)
                        : {
                              name: p.name,
                              value: await adapter.call(
                                  action ? 'actions' : 'queries',
                                  p.name,
                                  p.args || {},
                                  integer(p.timeoutMs, 10000, 50, 90000)
                              ),
                          };
                const entry = {
                    ...result,
                    time: new Date().toISOString(),
                    sessionId: info.sessionId,
                    step,
                    requestId: key || undefined,
                };
                if (key) requests.set(key, { fingerprint, result: entry });
                return entry;
            } catch (e) {
                if (key) requests.set(key, { fingerprint, error: e });
                throw e;
            }
        }
        throw new Error('未知浏览器操作');
    }
    return { dispatch, stop };
}
module.exports = { createDriver, infoFor, loopback, requireLocal };
if (require.main === module && process.send) {
    const driver = createDriver();
    let queue = Promise.resolve();
    const post = (msg) => {
        if (process.connected) process.send(msg, () => {});
    };
    process.on('message', ({ id, name, params, info }) => {
        async function handle() {
            try {
                post({ id, result: await driver.dispatch(name, params, info) });
            } catch (e) {
                post({ id, error: clean(e.message), code: e.code, details: e.details });
            }
        }
        if (name === 'preview.stop') handle();
        else queue = queue.then(handle, handle);
    });
    process.on('disconnect', async () => {
        await driver.stop().catch(() => {});
        process.exit(0);
    });
}
