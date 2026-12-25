'use strict';
const { spawn } = require('node:child_process');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { EventEmitter } = require('node:events');

function connect(project) {
    const child = spawn(process.execPath, [path.join(__dirname, '../../mcp-server/index.js'), '--stdio'], {
        env: {
            ...process.env,
            COCOS_MCP_PROJECT: path.resolve(project),
            COCOS_MCP_BRIDGE: path.join(path.resolve(project), 'temp/cocos-mcp/bridge.json'),
        },
        stdio: ['pipe', 'pipe', 'inherit'],
        windowsHide: true,
    });
    const input = createInterface({ input: child.stdout });
    let next = 0;
    const pending = new Map();
    const events = new EventEmitter();
    let tools = [];
    let closed = false;
    input.on('line', (line) => {
        const reply = JSON.parse(line);
        if (reply.method === 'notifications/tools/list_changed' && reply.id === undefined) {
            if (!closed) {
                events.emit('toolsChanged', reply);
                if (!closed) listTools().catch(error => events.emit('refreshError', error));
            }
            return;
        }
        const op = pending.get(reply.id);
        if (!op) return;
        pending.delete(reply.id);
        clearTimeout(op.timer);
        if (reply.error) op.reject(Error(reply.error.message));
        else op.resolve(reply.result);
    });
    child.on('exit', () => {
        closed = true;
        for (const o of pending.values()) {
            clearTimeout(o.timer);
            o.reject(Error('MCP exited'));
        }
    });
    function request(method, params) {
        if (closed) return Promise.reject(Error('MCP exited'));
        const id = ++next;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                pending.delete(id);
                reject(Error('Timed out: ' + method));
            }, 125000);
            pending.set(id, { resolve, reject, timer });
            child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
        });
    }
    async function call(name, params = {}) {
        const result = await request('tools/call', { name, arguments: params });
        const text = result.content[0].text;
        if (result.isError) {
            let data;
            try {
                data = JSON.parse(text).data;
            } catch {}
            throw Object.assign(Error(name + ' ' + text.slice(0, 1500)), { data });
        }
        if (name === 'conventions') return text;
        const details = JSON.parse(text);
        const data = details.data ?? details;
        if (result.content[1]?.type === 'image') data.jpeg = Buffer.from(result.content[1].data, 'base64');
        return data;
    }
    async function listTools() {
        const result = await request('tools/list', {});
        tools = result.tools;
        return tools;
    }
    async function ready() {
        await request('initialize', {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'mcp-local-acceptance', version: require('../../package.json').version },
        });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
        return listTools();
    }
    return {
        call, ready, listTools, events,
        get tools() { return tools; },
        close() {
            closed = true;
            child.stdin.end();
        },
    };
}
module.exports = { connect };
