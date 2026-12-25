'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');

function httpRequest(url, method, headers = {}, body) {
    return new Promise((resolve, reject) => {
        const req = http.request(url, { method, headers, timeout: 3000 }, res => {
            let data = '';
            res.setEncoding('utf8').on('data', chunk => { data += chunk; });
            res.on('error', reject).on('end', () => resolve({ status: res.statusCode, headers: res.headers, data }));
        });
        req.on('error', reject).on('timeout', () => req.destroy(new Error('HTTP fixture timed out')));
        req.end(body);
    });
}

test('HTTP transport returns diagnostic metadata and native screenshot content', { timeout: 15000 }, async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cocos-mcp-transport-'));
    const bridgeFile = path.join(dir, 'bridge.json');
    const token = 'fixture-bridge-token';
    const jpeg = '/9j/2Q==';
    const capture = { op: 'scene.capture', ok: true, data: { outputWidth: 32, format: 'image/jpeg', base64: jpeg } };
    const failedCapture = { op: 'scene.capture', ok: false, error: 'Camera unavailable' };
    let healthy = true;
    let healthPid = process.pid;
    const mock = http.createServer(async (req, res) => {
        res.setHeader('Content-Type', 'application/json');
        if (req.headers.authorization !== 'Bearer ' + token) {
            res.writeHead(401).end('{}');
        } else if (req.url === '/health') {
            res.writeHead(healthy ? 200 : 503).end(JSON.stringify({ ok: healthy, pid: healthPid }));
        } else if (req.url === '/ops') {
            res.end(JSON.stringify({ ops: ['scene.capture', 'batch.run', 'preview.capture', 'preview.wait'].map(name => ({ name, title: name, description: name })) }));
        } else if (req.url === '/op') {
            let body = '';
            for await (const chunk of req) body += chunk;
            const { op, params } = JSON.parse(body);
            if (op === 'preview.capture') {
                res.end(JSON.stringify({ ...capture, op }));
            } else if (op === 'preview.wait') {
                res.end(JSON.stringify({op,ok:false,error:'timeout',data:{code:'WAIT_TIMEOUT',capture:capture.data}}));
            } else if (op === 'batch.run') {
                res.end(JSON.stringify({ op, ok: false, data: { results: [capture, failedCapture, capture], failed: 1 } }));
            } else if (params.outPath) {
                res.end(JSON.stringify({ op, ok: true, data: { outputWidth: 32, savedTo: params.outPath } }));
            } else if (params.fail) {
                res.end(JSON.stringify(failedCapture));
            } else {
                res.end(JSON.stringify(capture));
            }
        } else {
            res.writeHead(404).end('{}');
        }
    });
    let server;
    t.after(async () => {
        if (server && server.exitCode === null && server.signalCode === null) {
            const closed = once(server, 'close');
            server.kill();
            await closed;
        }
        if (mock.listening) await new Promise(resolve => mock.close(resolve));
        await fs.rm(bridgeFile, { force: true });
        await fs.rmdir(dir);
    });
    await new Promise(resolve => mock.listen(0, '127.0.0.1', resolve));
    await fs.writeFile(bridgeFile, JSON.stringify({ pid: process.pid, port: mock.address().port, token }));
    const browserOrigin = 'https://preview.example';
    server = spawn(process.execPath, [path.join(__dirname, '..', 'mcp-server', 'index.js'), '--http', '--host', '127.0.0.1', '--port', '0'], {
        env: { ...process.env, COCOS_MCP_BRIDGE: bridgeFile, COCOS_MCP_ALLOWED_ORIGINS: browserOrigin,
            COCOS_MCP_PATH: '/mcp', COCOS_MCP_TOKEN: 'fixture-client-token' },
        stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true,
    });
    const lines = createInterface({ input: server.stdout });
    const [ready] = await once(lines, 'line');
    const url = new URL(ready.match(/http:\/\/127\.0\.0\.1:\d+\/mcp/)[0]);
    const request = (method, headers, body) => httpRequest(url, method, headers, body);
    const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer fixture-client-token' };
    const init = await request('POST', headers, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } } }));
    assert.equal(init.status, 200);
    assert.equal(init.headers['access-control-allow-origin'], undefined);
    const session = init.headers['mcp-session-id'];
    assert.ok(session);
    async function call(name, args = {}) {
        const res = await request('POST', { ...headers, 'Mcp-Session-Id': session },
            JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }));
        assert.equal(res.status, 200);
        return JSON.parse(res.data).result;
    }

    await t.test('allowed origins receive scoped CORS headers', async () => {
        const preflight = await request('OPTIONS', { Origin: browserOrigin, 'Access-Control-Request-Method': 'POST' });
        assert.equal(preflight.status, 204);
        assert.equal(preflight.headers['access-control-allow-origin'], browserOrigin);
        assert.equal(preflight.headers['access-control-expose-headers'], 'Mcp-Session-Id');
        const local = await request('OPTIONS', { Origin: url.origin });
        assert.equal(local.headers['access-control-allow-origin'], url.origin);
        const denied = await request('OPTIONS', { Origin: 'https://unlisted.example' });
        assert.equal(denied.status, 403);
        assert.equal(denied.headers['access-control-allow-origin'], undefined);
    });

    await t.test('bridge_status reports health without returning bridge credentials', async () => {
        const status = await call('bridge_status');
        assert.equal(status.isError, false);
        assert.equal(JSON.parse(status.content[0].text).running, true);
        assert.ok(!status.content[0].text.includes(token));
        healthy = false;
        const unavailable = await call('bridge_status');
        assert.equal(unavailable.isError, true);
        assert.equal(JSON.parse(unavailable.content[0].text).running, false);
        healthy = true;
        healthPid = process.pid + 1;
        const stale = await call('bridge_status');
        assert.equal(stale.isError, true);
        assert.equal(JSON.parse(stale.content[0].text).running, false);
        healthPid = process.pid;
    });

    await t.test('scene_capture sends JPEG as image content and retains disk-only and error results', async () => {
        const result = await call('scene_capture');
        assert.deepEqual(result.content[1], { type: 'image', mimeType: 'image/jpeg', data: jpeg });
        const data = JSON.parse(result.content[0].text).data;
        assert.equal(data.outputWidth, 32);
        assert.equal(data.imageContentIndex, 1);
        assert.equal(data.base64, undefined);
        const outPath = path.join(dir, 'output.jpg');
        const saved = await call('scene_capture', { outPath });
        assert.equal(saved.content.length, 1);
        assert.equal(JSON.parse(saved.content[0].text).data.savedTo, outPath);
        const failure = await call('scene_capture', { fail: true });
        assert.equal(failure.isError, true);
        assert.deepEqual(JSON.parse(failure.content[0].text), failedCapture);
    });

    await t.test('preview captures and timeout evidence use separate MCP image blocks', async () => {
        for (const name of ['preview_capture','preview_wait']) {
            const result=await call(name,{});
            const body=JSON.parse(result.content[0].text);
            assert.equal(result.isError,name==='preview_wait');
            assert.equal(result.content[1].type,'image');
            assert.equal(result.content[1].data,jpeg);
            assert.equal((body.data.capture||body.data).imageContentIndex,1);
            assert.equal((body.data.capture||body.data).base64,undefined);
        }
    });

    await t.test('a partially failed batch retains the images from successful steps', async () => {
        const result = await call('batch_run', { items: [
            { op: 'scene.capture' }, { op: 'scene.capture', params: { fail: true } }, { op: 'scene.capture' },
        ], stopOnError: false });
        assert.equal(result.isError, true);
        const { results } = JSON.parse(result.content[0].text).data;
        assert.deepEqual(results[1], failedCapture);
        assert.equal(results[0].data.imageContentIndex, 1);
        assert.equal(results[2].data.imageContentIndex, 2);
        assert.ok(!result.content[0].text.includes(jpeg));
        assert.deepEqual(result.content.slice(1), Array(2).fill({ type: 'image', mimeType: 'image/jpeg', data: jpeg }));
    });
});

test('editor bridge authenticates its health endpoint and serves server-to-server requests', { timeout: 5000 }, async t => {
    const bridge = require('../dist/bridge');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cocos-mcp-editor-bridge-'));
    const previous = global.Editor;
    global.Editor = { Project: { path: dir }, App: { version: 'test' } };
    const logDir = path.join(dir, 'temp', 'cocos-mcp');
    t.after(async () => {
        bridge.stopBridge();
        global.Editor = previous;
        await fs.rm(path.join(logDir, 'ipc.log'), { force: true });
        await fs.rmdir(logDir);
        await fs.rmdir(path.join(dir, 'temp'));
        await fs.rmdir(dir);
    });
    bridge.startBridge();
    while (!bridge.getBridge()) await new Promise(resolve => setTimeout(resolve, 10));
    const { port, token } = bridge.getBridge();
    const url = new URL(`http://127.0.0.1:${port}/health`);
    const denied = await httpRequest(url, 'OPTIONS', { Origin: 'https://preview.example' });
    assert.equal(denied.status, 403);
    assert.equal(denied.headers['access-control-allow-origin'], undefined);
    assert.equal((await httpRequest(url, 'GET')).status, 401);
    const healthy = await httpRequest(url, 'GET', { Authorization: 'Bearer ' + token });
    assert.equal(healthy.status, 200);
    assert.equal(JSON.parse(healthy.data).pid, process.pid);

    const failedBatch = await httpRequest(new URL('/op', url), 'POST', {
        Authorization: 'Bearer ' + token, 'Content-Type': 'application/json',
    }, JSON.stringify({
        op: 'batch.run', params: { items: [{ op: 'node.delete', params: {} }] },
    }));
    assert.equal(failedBatch.status, 200);
    const result = JSON.parse(failedBatch.data);
    assert.equal(result.ok, false);
    assert.deepEqual(result.data.failedIndices, [0]);
    assert.equal(result.data.results[0].ok, false);
});
