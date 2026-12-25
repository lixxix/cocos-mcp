'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once, EventEmitter } = require('node:events');
const { createInterface } = require('node:readline');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');
const { createCatalog, ToolSession } = require('../mcp-server/tool-updates');
const { connect } = require('../scripts/lib/client');

const script = path.join(__dirname, '../mcp-server/index.js');
const notification = { jsonrpc: '2.0', method: 'notifications/tools/list_changed' };
const auth = { Authorization: 'Bearer fixture-client-token' };
const names = tools => tools.map(t => t.name);
const ops = (...names) => names.map(name => ({ name, title: name, description: name }));

async function until(check, detail) {
    const deadline = Date.now() + 5000;
    while (!check()) {
        if (Date.now() > deadline) assert.fail(detail);
        await delay(10);
    }
}

test('one invalidation per session, with cleanup on disconnect and expiry', () => {
    const session = new ToolSession(1);
    const frames = [];
    function subscribe() {
        const stream = Object.assign(new EventEmitter(), {
            writeHead() {},
            write(message) { if (message.startsWith('event:')) frames.push(message); },
            end() { this.emit('close'); },
        });
        session.subscribe(stream, 1);
        return stream;
    }
    const first = subscribe();
    subscribe();
    session.notify(2);
    session.notify(2);
    assert.equal(frames.length, 1);
    first.end();
    assert.equal(session.streams.size, 1);
    assert.equal(session.expired(session.lastUsedAt + 3600001), true);
    assert.equal(session.streams.size, 0);
    session.notify(3);
    assert.equal(frames.length, 1);
});

// Ignore the response of a bridge that ceased to be current during the read.
test('catalog rejects stale responses, foreign projects and incomplete permissions', async () => {
    let bridge = null;
    let data;
    const project = process.cwd();
    const catalog = createCatalog({
        project, readBridge: () => bridge, request: async () => data,
        onChange() {}, warn() {},
    });
    assert.deepEqual((await catalog.refresh()).tools, []);
    bridge = { port: 100, pid: 1, token: 'first', projectPath: project };
    data = { ops: ops('scene.tree') }; // Legacy bridge.
    assert.deepEqual(names((await catalog.refresh()).tools), ['bridge_status', 'conventions', 'scene_tree']);
    let finish;
    data = new Promise(resolve => { finish = resolve; });
    const oldRequest = catalog.refresh();
    bridge = { ...bridge, port: 101, token: 'second' };
    data = { ok: true, ops: ops('asset.list'), builtins: [], version: 'new' };
    const latest = await catalog.refresh();
    finish({ ops: ops('node.delete') });
    assert.deepEqual(names((await oldRequest).tools), ['asset_list']);
    assert.equal((await catalog.refresh()).generation, latest.generation);
    data = { version: 'bad', ops: ops('node.delete') };
    assert.deepEqual((await catalog.refresh()).tools, []);
    bridge.projectPath = path.dirname(project);
    data = { ops: ops('node.delete') };
    assert.deepEqual((await catalog.refresh()).tools, []);
});

async function mockEditor(project, token) {
    let directory = {
        ok: true, version: 'v1', builtins: ['bridge_status', 'conventions'],
        ops: ops('scene.tree', 'node.delete', 'batch.run'),
    };
    const waiting = new Set();
    const calls = [];
    const server = http.createServer(async (req, res) => {
        if (req.headers.authorization !== 'Bearer ' + token) return res.writeHead(401).end();
        const url = new URL(req.url, 'http://127.0.0.1');
        const reply = data => res.end(JSON.stringify(data));
        if (url.pathname === '/health') return reply({ ok: true, pid: process.pid });
        if (url.pathname === '/ops') return reply(directory);
        if (url.pathname === '/tools-version') {
            if (url.searchParams.get('since') !== directory.version) return reply({ ok: true, version: directory.version });
            waiting.add(res);
            res.on('close', () => waiting.delete(res));
            return;
        }
        if (url.pathname === '/op') {
            let body = '';
            for await (const chunk of req) body += chunk;
            const payload = JSON.parse(body);
            calls.push(payload);
            return reply({ ok: true, op: payload.op, data: { accepted: true } });
        }
        res.writeHead(404).end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return {
        calls, waiting,
        info: { token, pid: process.pid, projectPath: project, port: server.address().port },
        apply(change) {
            directory = { ...directory, ...change };
            for (const response of waiting) response.end(JSON.stringify({ ok: true, version: directory.version }));
            waiting.clear();
        },
        async close() {
            const closed = once(server, 'close');
            server.close();
            server.closeAllConnections();
            await closed;
        },
    };
}

function exchange(url, method, headers, body) {
    return new Promise((resolve, reject) => {
        const req = http.request(url, { method, headers, timeout: 3000 }, res => {
            let data = '';
            res.setEncoding('utf8').on('data', chunk => { data += chunk; });
            res.on('error', reject).on('end', () => resolve({ status: res.statusCode, headers: res.headers, data }));
        });
        req.on('error', reject).on('timeout', () => req.destroy(Error(method + ' timed out')));
        req.end(body);
    });
}

async function connectHttp(url) {
    const headers = { ...auth, 'Content-Type': 'application/json' };
    let id = 0;
    async function rpc(method, params) {
        const res = await exchange(url, 'POST', headers, JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }));
        assert.equal(res.status, 200);
        if (method === 'initialize') headers['Mcp-Session-Id'] = res.headers['mcp-session-id'];
        const parsed = JSON.parse(res.data);
        assert.equal(parsed.error, undefined);
        return parsed.result;
    }
    const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    assert.equal(init.capabilities.tools.listChanged, true);
    const events = [];
    async function subscribe() {
        const req = http.get(url, { headers: { ...headers, Accept: 'application/json, text/event-stream' } });
        const [res] = await once(req, 'response');
        assert.equal(res.statusCode, 200);
        assert.equal(res.headers['content-type'], 'text/event-stream');
        const lines = createInterface({ input: res });
        lines.on('line', line => {
            if (line.startsWith('data: ')) events.push(JSON.parse(line.slice(6)));
        });
        return res;
    }
    return {
        headers, events, subscribe,
        list: async () => names((await rpc('tools/list', {})).tools),
        call: (name, args = {}) => rpc('tools/call', { name, arguments: args }),
        close: () => exchange(url, 'DELETE', headers),
    };
}

test('shared updates reach two HTTP sessions and stdio, with reconnect and offline fallback',
    { timeout: 24000 }, async t => {
        const project = await fs.mkdtemp(path.join(os.tmpdir(), 'cocos-presets-'));
        const file = path.join(project, 'temp/cocos-mcp/bridge.json');
        await fs.mkdir(path.dirname(file), { recursive: true });
        const editor = await mockEditor(project, 'primary');
        const editors = [editor];
        await fs.writeFile(file, JSON.stringify(editor.info));
        const env = { ...process.env, COCOS_MCP_PROJECT: project, COCOS_MCP_BRIDGE: file,
            COCOS_MCP_PATH: '/mcp', COCOS_MCP_TOKEN: 'fixture-client-token', COCOS_MCP_ALLOWED_ORIGINS: '' };
        const child = spawn(process.execPath, [script, '--http', '--host', '127.0.0.1', '--port', '0'], {
            env, stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true,
        });
        const stdio = connect(project);
        const messages = [];
        stdio.events.on('toolsChanged', msg => messages.push(msg));
        t.after(async () => {
            stdio.close();
            if (child.exitCode === null && child.signalCode === null) {
                const closed = once(child, 'close');
                child.kill();
                await closed;
            }
            for (const bridge of editors) await bridge.close();
            await fs.rm(file, { force: true });
            await fs.rmdir(path.dirname(file));
            await fs.rmdir(path.join(project, 'temp'));
            await fs.rmdir(project);
        });
        const lines = createInterface({ input: child.stdout });
        const [ready] = await once(lines, 'line');
        const url = new URL(ready.match(/http:\/\/127\.0\.0\.1:\d+\/mcp/)[0]);
        const [a, b, idle] = await Promise.all([connectHttp(url), connectHttp(url), connectHttp(url)]);
        const initial = ['bridge_status', 'conventions', 'scene_tree', 'node_delete', 'batch_run'];
        for (const tools of await Promise.all([a.list(), b.list(), idle.list(), stdio.ready().then(names)])) {
            assert.deepEqual(tools, initial);
        }
        const sse = { ...a.headers, Accept: 'text/event-stream' };
        assert.equal((await exchange(url, 'GET', auth)).status, 405);
        assert.equal((await exchange(url, 'HEAD', sse)).status, 405);
        assert.equal((await exchange(url, 'GET', { ...sse, Authorization: '' })).status, 401);
        assert.equal((await exchange(url, 'GET', { ...sse, Origin: 'https://unknown.example' })).status, 403);
        assert.equal((await exchange(url, 'GET', { ...sse, 'Mcp-Session-Id': 'invalid' })).status, 404);
        const [streamA, streamB] = await Promise.all([a.subscribe(), b.subscribe()]);
        await until(() => editor.waiting.size === 2, 'one long poll per process');
        editor.apply({ version: 'unchanged content' });
        await until(() => editor.waiting.size === 2, 'long polls re-armed');
        assert.deepEqual([a.events.length, b.events.length, messages.length], [0, 0, 0]);

        editor.apply({ version: 'version + / ? 2', ops: ops('scene.tree', 'batch.run'), builtins: ['conventions'] });
        const limited = ['conventions', 'scene_tree', 'batch_run'];
        await until(() => a.events.length && b.events.length && messages.length && stdio.tools.length === 3,
            'tool change not pushed to all three subscribers');
        for (const events of [a.events, b.events, messages]) assert.deepEqual(events, [notification]);
        assert.deepEqual(names(stdio.tools), limited);
        const check = await promisify(execFile)(process.execPath, [script, '--check'], { env, timeout: 3500, windowsHide: true });
        assert.ok(check.stdout.includes(Buffer.byteLength(JSON.stringify(stdio.tools)) + ' 字节'));
        assert.ok(check.stdout.includes('工具列表（3 个）'));
        assert.ok(!check.stdout.includes('node_delete'));
        assert.deepEqual(await a.list(), limited);
        assert.deepEqual(await b.list(), limited);
        for (const name of ['bridge_status', 'node_delete', 'unknown']) {
            const result = await idle.call(name);
            assert.equal(result.isError, true);
            assert.equal(JSON.parse(result.content[0].text).data.code, 'TOOL_NOT_ENABLED');
            assert.ok(!result.content[0].text.includes('scene_tree'));
        }
        await assert.rejects(stdio.call('node_delete'), e => e.data.code === 'TOOL_NOT_ENABLED');
        for (const invalid of [' node.delete ', 'unknown', 'batch.run', 'scene_tree']) {
            const result = await a.call('batch_run', {
                items: [{ op: 'scene.tree' }, { op: invalid }], stopOnError: false,
            });
            assert.equal(result.isError, true);
            assert.deepEqual(JSON.parse(result.content[0].text).data, { code: 'TOOL_NOT_ENABLED', index: 1 });
        }
        assert.equal(editor.calls.length, 0);
        assert.equal((await a.call('batch_run', { items: [{ op: ' scene.tree ' }] })).isError, false);
        assert.equal(editor.calls.length, 1);
        const late = await idle.subscribe();
        await until(() => idle.events.length === 1, 'missed late subscription');
        assert.deepEqual(await idle.list(), limited);
        const lateEnded = once(late, 'end');
        await idle.close();
        await lateEnded;

        // Reconnect B after it missed a change. A second listing is not required to wake it up.
        streamB.destroy();
        editor.apply({ version: 'v3', ops: ops('scene.tree') });
        await until(() => a.events.length === 2 && messages.length === 2, 'missing v3 notification');
        const reconnected = await b.subscribe();
        await until(() => b.events.length === 2, 'missed HTTP catch-up');
        assert.deepEqual(await b.list(), ['conventions', 'scene_tree']);
        assert.equal((await a.call('batch_run', { items: [{ op: 'scene.tree' }] })).isError, true);

        await fs.unlink(file);
        await until(() => a.events.length === 3 && b.events.length === 3 && stdio.tools.length === 1,
            'did not enter the offline state');
        assert.deepEqual(await a.list(), ['conventions']);
        assert.equal((await a.call('conventions', { section: 'layout' })).isError, false);
        assert.equal((await b.call('bridge_status')).isError, true);
        assert.equal((await b.call('scene_tree')).isError, true);
        assert.deepEqual(await b.list(), ['conventions']);

        const replacement = await mockEditor(project, 'replacement');
        editors.push(replacement);
        await fs.writeFile(file, JSON.stringify(replacement.info));
        await until(() => a.events.length === 4 && b.events.length === 4 && stdio.tools.length === initial.length,
            'did not recover from a port and token change');
        assert.deepEqual(await a.list(), initial);
        assert.deepEqual(names(await stdio.listTools()), initial);
        assert.equal((await b.call('scene_tree')).isError, false);
        assert.equal(replacement.calls.length, 1);
        assert.equal(editor.calls.length, 1);
        assert.deepEqual([a.events.length, b.events.length, messages.length, idle.events.length], [4, 4, 4, 1]);
        const ended = Promise.all([once(streamA, 'end'), once(reconnected, 'end')]);
        await Promise.all([a.close(), b.close(), ended]);
        assert.equal((await exchange(url, 'GET', sse)).status, 404);
    });
