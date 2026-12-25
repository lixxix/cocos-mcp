'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { deflateRawSync } = require('node:zlib');
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const ADAPTER = 'mcp-adapter.js',
    MARKER = 'mcp-debug.json';
const debugPattern =
    /__COCOS_MCP_|mcp-adapter\.js|mcp-debug\.json|mcp-debug\/adapter\.js|COCOS_MCP_(?:TOKEN|BRIDGE)/i;

function inside(root, target) {
    const rel = path.relative(root, target);
    return rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}
function safePath(project, relative) {
    if (typeof relative !== 'string' || !relative || path.isAbsolute(relative) || /[:\0]/.test(relative))
        throw new Error('需要项目内相对路径');
    const resolved = path.resolve(project, relative);
    if (!inside(project, resolved)) throw new Error('路径越出项目');
    let cur = project;
    for (const part of path.relative(project, resolved).split(path.sep)) {
        cur = path.join(cur, part);
        try {
            if (fs.lstatSync(cur).isSymbolicLink()) throw new Error('拒绝符号链接或目录联接：' + cur);
        } catch (e) {
            if (e.code === 'ENOENT') break;
            throw e;
        }
    }
    return resolved;
}
function files(root, sub = '') {
    const names = [];
    if (fs.lstatSync(root).isSymbolicLink()) throw new Error('无效根目录');
    for (const d of fs.readdirSync(path.join(root, sub), { withFileTypes: true })) {
        const name = sub ? sub + '/' + d.name : d.name;
        if (d.isDirectory() && !d.isSymbolicLink()) names.push(...files(root, name));
        else if (d.isFile()) names.push(name);
        else throw new Error('目录包含链接或特殊文件：' + name);
    }
    return names.sort();
}
function copyTree(src, dest) {
    if (fs.existsSync(dest)) throw new Error('目标已存在：' + dest);
    if (inside(src, dest)) throw new Error('不能将目录复制到自身内部');
    const all = files(src);
    fs.mkdirSync(dest, { recursive: true });
    for (const name of all) {
        fs.mkdirSync(path.dirname(path.join(dest, name)), { recursive: true });
        fs.copyFileSync(path.join(src, name), path.join(dest, name), fs.constants.COPYFILE_EXCL);
    }
}
// Stream sorted ZIP32 entries, UTF-8 names, fixed date. The exact archive can
// be re-created in memory one file at a time to check for changes or extra entries.
const table = Array.from({ length: 256 }, (_, n) => {
    for (let i = 0; i < 8; i++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
    return n >>> 0;
});
function crc32(data) {
    let value = 0xffffffff;
    for (let j = 0; j < data.length; j++) value = table[(value ^ data[j]) & 255] ^ (value >>> 8);
    return (value ^ 0xffffffff) >>> 0;
}
function zip(dir, names, dest) {
    let offset = 0;
    const central = [],
        digest = createHash('sha256');
    const fd = dest ? fs.openSync(dest, 'wx') : null;
    function push(b) {
        if (offset + b.length >= 0xffffffff) throw new Error('ZIP 大于 4 GiB，请拆分资源');
        if (fd !== null) for (let i = 0; i < b.length; ) i += fs.writeSync(fd, b, i, b.length - i);
        offset += b.length;
        digest.update(b);
    }
    try {
        if (names.length >= 65535) throw new Error('文件数超过 ZIP 限制');
        for (const name of names) {
            const data = fs.readFileSync(path.join(dir, name));
            const out = deflateRawSync(data, { level: 6 });
            const n = Buffer.from(name, 'utf8'),
                h = Buffer.alloc(30);
            h.writeUInt32LE(0x04034b50);
            h.writeUInt16LE(20, 4);
            h.writeUInt16LE(0x800, 6);
            h.writeUInt16LE(8, 8);
            h.writeUInt16LE(33, 12);
            h.writeUInt32LE(crc32(data), 14);
            h.writeUInt32LE(out.length, 18);
            h.writeUInt32LE(data.length, 22);
            h.writeUInt16LE(n.length, 26);
            const c = Buffer.alloc(46);
            c.writeUInt32LE(0x02014b50);
            c.writeUInt16LE(20, 4);
            h.copy(c, 6, 4, 30);
            c.writeUInt32LE(offset, 42);
            central.push(c, n);
            push(h);
            push(n);
            push(out);
        }
        const start = offset;
        central.forEach(push);
        const e = Buffer.alloc(22);
        e.writeUInt32LE(0x06054b50);
        e.writeUInt16LE(names.length, 8);
        e.writeUInt16LE(names.length, 10);
        e.writeUInt32LE(offset - start, 12);
        e.writeUInt32LE(start, 16);
        push(e);
        return digest.digest('hex');
    } finally {
        if (fd !== null) fs.closeSync(fd);
    }
}
function inspect(dir, release) {
    const names = files(dir),
        map = Object.create(null);
    if (!names.includes('index.html') || !names.includes('src/settings.json'))
        throw new Error('缺少 Web Mobile 入口或设置');
    const settings = JSON.parse(fs.readFileSync(path.join(dir, 'src/settings.json'), 'utf8'));
    if (settings.engine?.platform !== 'web-mobile') throw new Error('构建平台不是 web-mobile');
    if (release && settings.engine.debug !== false) throw new Error('正式包要求 engine.debug=false');
    for (const name of names) {
        const data = fs.readFileSync(path.join(dir, name));
        if (
            release &&
            (debugPattern.test(name) ||
                /\.(map|pem|key)$/i.test(name) ||
                /(^|\/)(\.env|bridge\.json)(\/|$)/i.test(name) ||
                (/\.(m?js|html|json|txt|css)$/i.test(name) && debugPattern.test(data.toString('utf8'))))
        )
            throw new Error('正式包隔离检查失败：' + name);
        map[name] = sha(data);
    }
    return {
        map,
        scene: settings.launch?.launchScene,
        profile: settings.engine.debug ? 'development' : 'optimized',
    };
}
function debugIndex(html) {
    if (!/<\/body\s*>/i.test(html)) throw new Error('Web 入口缺少 body');
    return html.replace(/<\/body\s*>/i, '<script src="./mcp-adapter.js"></script>\n</body>');
}
function packageWeb({ project, folder, projectId, buildId, mode }) {
    const release = path.join(folder, 'release');
    const base = inspect(release, true);
    const bundles = { release: base };
    if (mode === 'both') {
        const adapter = safePath(project, 'mcp-debug/adapter.js');
        if (!fs.existsSync(adapter) || !fs.statSync(adapter).isFile())
            throw new Error('双包需要项目提供 mcp-debug/adapter.js，未接入时使用 release 模式');
        const debug = path.join(folder, 'debug');
        copyTree(release, debug);
        fs.copyFileSync(adapter, path.join(debug, ADAPTER), fs.constants.COPYFILE_EXCL);
        fs.writeFileSync(
            path.join(debug, MARKER),
            JSON.stringify({ version: 1, projectId, buildId, adapter: ADAPTER }, null, 2),
            { flag: 'wx' }
        );
        fs.writeFileSync(
            path.join(debug, 'index.html'),
            debugIndex(fs.readFileSync(path.join(release, 'index.html'), 'utf8'))
        );
        bundles.debug = inspect(debug, false);
    }
    for (const [key, b] of Object.entries(bundles)) {
        b.zipSha256 = zip(path.join(folder, key), Object.keys(b.map), path.join(folder, key + '.zip'));
    }
    const manifest = { version: 1, buildId, projectId, mode, bundles };
    fs.writeFileSync(path.join(folder, 'manifest.json'), JSON.stringify(manifest, null, 2), { flag: 'wx' });
    return manifest;
}
function verifyWeb({ folder, projectId, buildId }) {
    const manifest = JSON.parse(fs.readFileSync(safePath(folder, 'manifest.json'), 'utf8'));
    const modes = manifest.mode === 'both' ? ['release', 'debug'] : ['release'];
    if (
        manifest.projectId !== projectId ||
        manifest.buildId !== buildId ||
        !['release', 'both'].includes(manifest.mode) ||
        Object.keys(manifest.bundles).length !== modes.length
    )
        throw new Error('构建身份或目录不匹配');
    const result = { buildId, projectId, mode: manifest.mode, staticPassed: true, bundles: {}, differences: [] };
    let base;
    for (const key of modes) {
        const dir = safePath(folder, key),
            info = inspect(dir, key === 'release');
        const known = manifest.bundles[key];
        const names = Object.keys(info.map);
        if (
            !known ||
            names.length !== Object.keys(known.map).length ||
            names.some((name) => known.map[name] !== info.map[name])
        )
            throw new Error(key + ' 文件清单或内容已改变');
        const actual = sha(fs.readFileSync(safePath(folder, key + '.zip')));
        if (actual !== known.zipSha256 || actual !== zip(dir, names))
            throw new Error(key + ' ZIP 与已核对目录不一致');
        result.bundles[key] = {
            fileCount: names.length,
            zipSha256: actual,
            scene: info.scene,
            profile: info.profile,
        };
        if (key === 'release') {
            base = info.map;
            continue;
        }
        const diff = [...new Set([...Object.keys(base), ...names])].filter((n) => base[n] !== info.map[n]).sort();
        if (diff.join() !== ['index.html', MARKER, ADAPTER].sort().join()) throw new Error('调试包包含非预期差异');
        if (
            debugIndex(fs.readFileSync(path.join(folder, 'release/index.html'), 'utf8')) !==
            fs.readFileSync(path.join(dir, 'index.html'), 'utf8')
        )
            throw new Error('调试入口有额外变更');
        const marker = JSON.parse(fs.readFileSync(path.join(dir, MARKER), 'utf8'));
        if (
            marker.projectId !== projectId ||
            marker.buildId !== buildId ||
            marker.adapter !== ADAPTER ||
            marker.version !== 1
        )
            throw new Error('调试包标识无效');
        result.differences = diff;
    }
    return result;
}
module.exports = { files, safePath, inside, copyTree, packageWeb, verifyWeb, inspect };
