'use strict';
const fs = require('node:fs');
const path = require('node:path');

function clean(value) {
    return String(value)
        .slice(0, 4000)
        .replace(/(bearer\s+)[^\s,"']+/gi, '$1[redacted]')
        .replace(
            /(["']?(?:authorization|access[_-]?token|token|secret|password|cookie|pairingKey)["']?\s*[:=]\s*["']?)[^\s"',;&]+/gi,
            '$1[redacted]'
        )
        .replace(/(https?:\/\/[^\s?]+)\?[^\s]*/gi, '$1?[redacted]');
}
function select(entries, p) {
    return entries.filter((e) => (!p.level || p.level === e.level) && (!p.contains || e.text.includes(p.contains)));
}
function readEditorLogs(root, p) {
    const file = path.join(root, 'temp', 'logs', 'project.log');
    const source = p.source || 'editor',
        limit = Math.min(500, Math.max(1, Number(p.limit) || 100));
    const empty = { entries: [], nextCursor: 0, unavailable: [source] };
    if (!['editor', 'compile', 'all'].includes(source)) return empty;
    if (!fs.existsSync(file) || !fs.realpathSync(file).startsWith(root + path.sep)) return empty;
    const fd = fs.openSync(file, 'r');
    try {
        const size = fs.fstatSync(fd).size;
        const cursor = Math.max(0, Math.floor(Number(p.after) || 0));
        const start = cursor && cursor <= size ? cursor : Math.max(0, size - 262144);
        const data = Buffer.alloc(Math.min(262144, size - start));
        fs.readSync(fd, data, 0, data.length, start);
        let off = 0;
        const entries = [];
        while (off < data.length && entries.length < limit) {
            let end = data.indexOf(10, off);
            if (end < 0) {
                if (start + data.length < size && off > 0) break;
                end = data.length;
            }
            const text = data.toString('utf8', off, end).trim();
            off = Math.min(data.length, end + 1);
            if (!text) continue;
            const compile = /compil|typescript|TS\d{3,6}|babel|\.ts[(:]|shader|构建|编译/i.test(text);
            if (source === 'compile' && !compile) continue;
            const time = text.match(/^\d{4}[-/]\d\d?[-/]\d\d? \d\d:\d\d:\d\d/)?.[0] || null;
            const level = /\berror\b|失败|错误/i.test(text)
                ? 'error'
                : /\bwarn(?:ing)?\b/i.test(text)
                ? 'warn'
                : 'info';
            const row = { seq: start + off, time, source: compile ? 'compile' : 'editor', level, text: clean(text) };
            if (select([row], p).length) entries.push(row);
        }
        return {
            entries,
            nextCursor: start + off,
            hasMore: start + off < size,
            truncated: cursor > size || (!cursor && start > 0),
            unavailable: source === 'all' ? ['browser', 'pageerror', 'resource'] : [],
            cursorUnit: 'byte',
            classification: 'project.log text',
        };
    } finally {
        fs.closeSync(fd);
    }
}
module.exports = { clean, select, readEditorLogs };
