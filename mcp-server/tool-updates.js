'use strict';

const fs = require('fs');
const path = require('path');
const { setTimeout: delay } = require('timers/promises');
const { BUILTIN_TOOLS, buildTools, toToolName } = require('./tool-catalog');

const builtins = BUILTIN_TOOLS.map(t => t.name);
const changed = { jsonrpc: '2.0', method: 'notifications/tools/list_changed' };
const SESSION_IDLE_MS = 60 * 60 * 1000;

function sameBridge(a, b) {
    return a?.port === b?.port && a?.token === b?.token && a?.pid === b?.pid &&
        a?.startedAt === b?.startedAt && a?.projectPath === b?.projectPath;
}

// Legacy bridges returned only ops. An incomplete *new* response must never
// turn into an unrestricted catalog, even when a previous request succeeded.
function parseCatalog(data, bridge) {
    if (!data || data.ok === false || !Array.isArray(data.ops)) throw Error('无效的操作目录');
    const legacy = data.version === undefined && data.builtins === undefined;
    const allowed = legacy ? builtins : data.builtins;
    if (!Array.isArray(allowed) || !allowed.every(name => builtins.includes(name)) ||
        (!legacy && (typeof data.version !== 'string' || !data.version)) ||
        data.ops.some(op => !op?.name || builtins.includes(toToolName(op.name)))) {
        throw Error('无效的权限清单');
    }
    return { bridge, version: data.version, ops: data.ops, builtins: allowed, tools: buildTools(data.ops, allowed) };
}

/**
 * One observer per MCP process, shared by all its sessions. The long poll is
 * only a wake-up signal. Lists and calls always request a fresh decision.
 */
function createCatalog({ file, project, readBridge, request, onChange, warn }) {
    let generation = 0, committed = 0, serial = 0;
    let current, previousDefinitions;
    let stopped = false, waiting;

    async function refresh() {
        const order = ++serial;
        let next;
        for (let attempt = 0; attempt < 2; ++attempt) {
            const bridge = readBridge();
            if (!bridge) break;
            // Bind an explicitly provided bridge path to its first editor project too.
            if (bridge.projectPath && !project) project = bridge.projectPath;
            if (project && bridge.projectPath && path.relative(project, bridge.projectPath)) {
                next = { ops: [], builtins: [], tools: [] };
                break;
            }
            const data = await request('GET', '/ops', undefined, bridge).catch(() => null);
            if (stopped || order < committed) return current;
            if (!sameBridge(bridge, readBridge())) continue; // New editor, port or credentials.
            if (!data) break;
            try {
                next = parseCatalog(data, bridge);
            } catch (error) {
                warn(error.message);
                next = { ops: [], builtins: [], tools: [] };
            }
            break;
        }
        if (order < committed) return current;
        committed = order;
        if (!next) {
            // The only safe offline capabilities are previously approved built-ins.
            const allowed = current?.builtins || [];
            next = { ops: [], builtins: allowed, tools: buildTools([], allowed) };
        }
        const definitions = JSON.stringify(next.tools);
        const notify = definitions !== previousDefinitions;
        previousDefinitions = definitions;
        if (notify) generation++;
        current = { ...next, generation };
        if (notify) onChange(generation);
        return current;
    }

    // A replacement bridge can appear while the old one still has an open
    // waiter. Wake immediately instead of waiting out that request's timeout.
    function wake() {
        waiting?.abort();
    }

    async function watch() {
        let backoff = 200;
        await refresh();
        while (!stopped) {
            const { bridge, version } = current;
            waiting = new AbortController();
            const { signal } = waiting;
            try {
                if (version && sameBridge(bridge, readBridge())) {
                    const start = Date.now();
                    const result = await request('GET', '/tools-version?since=' + encodeURIComponent(version),
                        undefined, bridge, signal);
                    if (!result?.ok || !result.version) throw Error('无效的工具清单版本');
                    backoff = 200;
                    if (result.version === version && sameBridge(bridge, readBridge())) {
                        // Guard against a misconfigured bridge responding in a tight loop.
                        if (Date.now() - start < 250) await delay(250, undefined, { signal });
                        continue;
                    }
                } else if (!version) {
                    await delay(bridge ? 3000 : backoff, undefined, { signal });
                    backoff = Math.min(backoff * 2, 3000);
                }
            } catch {
                if (!signal.aborted) {
                    await delay(backoff, undefined, { signal }).catch(() => {});
                    backoff = Math.min(backoff * 2, 3000);
                }
            }
            if (!stopped) await refresh();
        }
    }
    return {
        refresh,
        get generation() { return generation; },
        start() {
            fs.watchFile(file, { persistent: false, interval: 400 }, wake);
            void watch().catch(e => warn(e.message));
        },
        stop() {
            stopped = true;
            fs.unwatchFile(file, wake);
            wake();
        },
    };
}

// Each session gets one invalidation per observed change. A new stream may
// need a catch-up even if the last stream dropped after the server wrote to it.
class ToolSession {
    constructor(generation) {
        this.listed = generation;
        this.lastUsedAt = Date.now();
        this.streams = new Set();
    }

    expired(now = Date.now()) {
        if (now - this.lastUsedAt <= SESSION_IDLE_MS) return false;
        this.close();
        return true;
    }

    notify(generation) {
        if (!this.listed) this.listed = generation;
        if (this.listed === generation || this.sent === generation) return;
        if (this.send) this.send(changed);
        else {
            const stream = [...this.streams].find(res => !res.destroyed && !res.writableEnded);
            if (!stream) return;
            stream.write('event: message\ndata: ' + JSON.stringify(changed) + '\n\n');
        }
        this.sent = generation;
    }

    subscribe(res, generation) {
        if (!this.streams.size) this.sent = undefined;
        this.streams.add(res);
        res.once('close', () => this.streams.delete(res));
        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache, no-transform',
            'X-Accel-Buffering': 'no',
        });
        res.write(': connected\n\n');
        this.notify(generation);
    }

    close() {
        for (const stream of this.streams) stream.end();
        this.streams.clear();
    }
}

module.exports = { createCatalog, ToolSession };
