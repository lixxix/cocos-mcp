#!/usr/bin/env node
'use strict';
// Install only this known extension in a Creator project. The preview is
// side-effect free and the reviewed file set must be unchanged at apply time.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { files, safePath, inside } = require('./lib/artifacts');
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const current = (f) => (fs.existsSync(f) ? digest(fs.readFileSync(f)) : null);
// Only retire unmodified copies of the former writer inside the extension.
// The user's project-level AGENTS.md is never an installation target.
const retired = {
    'source/agents-md.ts': '1e12515a83a929101d3edc1730562ed2aeffa6186af595f06dd071478dceb473',
    'dist/agents-md.js': '3c86eddabfc5fb32dc180a53bb179287d5063680c4174334e23e80a887a95e42',
};
function paths(project) {
    project = fs.realpathSync(project);
    const pkg = JSON.parse(fs.readFileSync(safePath(project, 'package.json'), 'utf8'));
    if (pkg.creator?.version !== '3.8.8') throw Error('目标不是 Creator 3.8.8 工程');
    const target = safePath(project, 'extensions/cocos-mcp');
    if (
        fs.existsSync(target) &&
        JSON.parse(fs.readFileSync(safePath(target, 'package.json'), 'utf8')).name !== 'cocos-mcp'
    )
        throw Error('项目扩展名称不匹配');
    return { project, target };
}
function review(project, source = path.join(__dirname, '..')) {
    const { target } = paths(project);
    source = fs.realpathSync(source);
    if (source === target || inside(target, source)) throw Error('请从工程扩展目录之外运行安装包');
    const pkg = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'));
    if (
        pkg.name !== 'cocos-mcp' ||
        pkg.update?.channel !== 'local' ||
        !fs.existsSync(path.join(source, 'dist/main.js'))
    )
        throw Error('无效的本地安装包');
    const names = files(source).filter((n) => !/^(\.git|release|coverage|temp)(\/|$)/.test(n));
    const changes = [];
    for (const name of names) {
        const before = current(safePath(target, name)),
            after = current(safePath(source, name));
        if (before !== after) changes.push({ name, before, after });
    }
    for (const [name, original] of Object.entries(retired)) {
        const file = safePath(target, name);
        if (names.includes(name) || !fs.existsSync(file)) continue;
        const bytes = fs.readFileSync(file);
        if (digest(bytes.toString('utf8').replace(/\r\n/g, '\n')) === original)
            changes.push({ name, before: digest(bytes), after: null });
    }
    changes.sort((a, b) => Number(a.name === 'package.json') - Number(b.name === 'package.json'));
    return {
        source,
        target,
        version: pkg.version,
        changes,
        fingerprint: digest(JSON.stringify([target, changes])),
    };
}
function put(dest, src, before, after) {
    if (current(dest) !== before) throw Error('检测到外部修改：' + dest);
    if (after === null) {
        fs.unlinkSync(dest);
        return;
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const temp = dest + '.' + randomUUID() + '.new';
    fs.copyFileSync(src, temp, fs.constants.COPYFILE_EXCL);
    try {
        if (current(temp) !== after || current(dest) !== before) throw Error('写入前文件发生变化：' + dest);
        fs.renameSync(temp, dest);
    } finally {
        if (fs.existsSync(temp)) fs.unlinkSync(temp);
    }
}
function revert(target, backup, edits) {
    const failures = [];
    for (const entry of [...edits].reverse()) {
        try {
            const file = safePath(target, entry.name);
            if (current(file) !== entry.before)
                put(file, safePath(backup, 'files/' + entry.name), entry.after, entry.before);
        } catch (e) {
            failures.push(e.message);
        }
    }
    if (failures.length) throw Error('未恢复项：' + failures.join(', '));
}
function apply(project, expected, source, hook) {
    const plan = review(project, source);
    if (expected !== plan.fingerprint) throw Error('文件清单已变化，请重新检查');
    if (!plan.changes.length) return { changed: 0 };
    const p = paths(project);
    const id = randomUUID();
    const backup = safePath(p.project, 'build/mcp-backup/' + id);
    fs.mkdirSync(path.dirname(backup), { recursive: true });
    fs.mkdirSync(backup);
    for (const item of plan.changes) {
        if (!item.before) continue;
        const f = safePath(backup, 'files/' + item.name);
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.copyFileSync(safePath(p.target, item.name), f, fs.constants.COPYFILE_EXCL);
        if (current(f) !== item.before) throw Error('备份核对失败，停止安装');
    }
    fs.writeFileSync(path.join(backup, 'changes.json'), JSON.stringify(plan, null, 2), { flag: 'wx' });
    const done = [];
    try {
        for (const item of plan.changes) {
            hook?.(item, done.length);
            const f = safePath(p.target, item.name);
            put(f, safePath(plan.source, item.name), item.before, item.after);
            done.push(item);
            if (current(f) !== item.after) throw Error('写后内容不符：' + item.name);
        }
    } catch (e) {
        revert(p.target, backup, done);
        throw e;
    }
    return { changed: done.length, version: plan.version, backupId: id, backup };
}
function restore(project, id) {
    const p = paths(project);
    if (!/^[a-f0-9-]{36}$/.test(id)) throw Error('无效的备份标识');
    const backup = safePath(p.project, 'build/mcp-backup/' + id);
    const plan = JSON.parse(fs.readFileSync(safePath(backup, 'changes.json'), 'utf8'));
    if (plan.target !== p.target || plan.fingerprint !== digest(JSON.stringify([p.target, plan.changes])))
        throw Error('备份清单不一致');
    for (const item of plan.changes) {
        const now = current(safePath(p.target, item.name));
        if (now !== item.before && now !== item.after) throw Error('文件已有人工改动，停止恢复：' + item.name);
        if (item.before && current(safePath(backup, 'files/' + item.name)) !== item.before)
            throw Error('备份已损坏：' + item.name);
    }
    revert(p.target, backup, plan.changes);
    return { restored: true, backupId: id };
}
module.exports = { review, apply, restore };
if (require.main === module) {
    const [project, command = '--check'] = process.argv.slice(2);
    if (!project)
        throw Error(
            '用法：node scripts/local-install.js <项目目录> [--check | --apply=清单指纹 | --restore=备份ID]'
        );
    if (command === '--check') {
        const { version, target, fingerprint, changes } = review(project);
        console.log({ version, target, count: changes.length, files: changes.map((x) => x.name), fingerprint });
    } else if (command.startsWith('--apply=')) console.log(apply(project, command.slice(8)));
    else if (command.startsWith('--restore=')) console.log(restore(project, command.slice(10)));
    else throw Error('无效的安装参数');
}
