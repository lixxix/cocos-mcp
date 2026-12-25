#!/usr/bin/env node
'use strict';
// Run under the user's Node.js, outside the Creator UI thread. No assets,
// editor preferences, or plug-ins in the open project are rewritten.
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { safePath, inside, files, copyTree, packageWeb, verifyWeb } = require('./lib/artifacts');
const read = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const idPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

function jobInfo(project, buildId) {
    if (!idPattern.test(buildId)) throw Error('无效构建 ID');
    const packageFile = safePath(project, 'package.json');
    const pkg = read(packageFile);
    if (pkg.creator?.version !== '3.8.8') throw Error('仅支持 Creator 3.8.8 的项目副本');
    return {
        buildId,
        project,
        projectId: String(pkg.uuid || project),
        folder: safePath(project, 'build/cocos-mcp/' + buildId),
    };
}

function sceneList(project, chosen) {
    const root = safePath(project, 'assets');
    const names = files(root).filter((x) => x.endsWith('.scene'));
    if (!names.length) throw Error('项目中找不到 .scene');
    const scenes = names.map((n) => ({ url: 'db://assets/' + n, uuid: read(path.join(root, n + '.meta')).uuid }));
    if (!chosen && scenes.length > 1) throw Error('工程有多个场景，请用 scene 指定入口 URL 或 UUID');
    const start = chosen ? scenes.find((s) => s.uuid === chosen || s.url === chosen) : scenes[0];
    if (!start?.uuid) throw Error('入口场景不存在或尚未导入');
    return { scenes, startScene: start.uuid };
}

let running;
function runCreator(exe, project, config, stage) {
    if (!path.isAbsolute(exe) || !fs.existsSync(exe) || !/^CocosCreator(?:\.exe)?$/i.test(path.basename(exe)))
        throw Error('未找到 Creator 3.8.8 可执行文件，请检查 COCOS_CREATOR_BIN');
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.COCOS_MCP_TOKEN;
    delete env.COCOS_MCP_BRIDGE;
    return new Promise((resolve, reject) => {
        let timedOut = false;
        const cli = spawn(exe, ['--project', project, '--build', 'configPath=' + config.replace(/\\/g, '/')], {
            env,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        running = cli;
        const timer = setTimeout(() => {
            timedOut = true;
            cli.kill();
        }, 15 * 60 * 1000);
        function progress(chunk) {
            const lines = chunk.toString().split(/\r?\n/);
            for (const line of lines) {
                const p = line.match(/progress:\s*(\d+)%/i);
                if (p) stage('compiling', Math.min(77, 15 + Math.round(Number(p[1]) * 0.62)), line);
                else if (/ - error:|build failed|build task.*finished|^\s*error:/i.test(line))
                    stage('compiling', null, line);
            }
        }
        cli.stdout.on('data', progress);
        cli.stderr.on('data', progress);
        cli.on('error', reject);
        cli.on('close', (code, signal) => {
            clearTimeout(timer);
            running = null;
            if (!timedOut && [0, 36].includes(code)) resolve();
            else reject(Error(timedOut ? 'Creator 构建超时' : 'Creator 构建失败，退出码 ' + (code ?? signal)));
        });
    });
}

async function execute(args, stage = () => {}) {
    const project = fs.realpathSync(args.project);
    const job = jobInfo(project, args.buildId || randomUUID());
    if (args.verify) return verifyWeb(job);
    const mode = args.mode || 'release';
    if (!['both', 'release'].includes(mode)) throw Error('mode 仅支持 release 或 both');
    if (mode === 'both' && !fs.existsSync(safePath(project, 'mcp-debug/adapter.js')))
        throw Error('双包需要 mcp-debug/adapter.js');
    const root = path.dirname(job.folder);
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(job.folder);
    const release = path.join(job.folder, 'release');
    if (args.fromBuild) {
        const src = safePath(project, args.fromBuild);
        if (!inside(path.join(project, 'build'), src) || inside(src, job.folder))
            throw Error('现有包必须为 build 下独立的 Web Mobile 目录');
        stage('copying', 10, '核对现有构建包');
        copyTree(src, release);
    } else {
        const orientation = args.orientation || 'auto';
        if (!['portrait', 'landscape', 'auto'].includes(orientation)) throw Error('orientation 无效');
        const entry = sceneList(project, args.scene);
        const staging = safePath(project, 'temp/cocos-mcp/build-' + job.buildId);
        fs.mkdirSync(path.dirname(staging), { recursive: true });
        fs.mkdirSync(staging);
        const config = path.join(staging, 'build.json');
        const snapshot = path.join(staging, 'project');
        stage('copying', 4, '建立仅包含游戏源文件的临时工程');
        fs.mkdirSync(snapshot);
        const marker = randomUUID();
        fs.writeFileSync(path.join(staging, '.mcp-owner'), marker, { flag: 'wx' });
        const pkg = read(path.join(project, 'package.json'));
        fs.writeFileSync(
            path.join(snapshot, 'package.json'),
            JSON.stringify({ name: pkg.name || 'Game', uuid: marker, creator: pkg.creator })
        );
        for (const name of ['assets', 'settings', 'build-templates']) {
            const src = safePath(project, name);
            if (fs.existsSync(src)) copyTree(src, path.join(snapshot, name));
        }
        const ts = safePath(project, 'tsconfig.json');
        if (fs.existsSync(ts)) fs.copyFileSync(ts, path.join(snapshot, 'tsconfig.json'));
        const options = {
            platform: 'web-mobile',
            name: pkg.name || 'Game',
            outputName: 'release',
            buildPath: job.folder.replace(/\\/g, '/'),
            ...entry,
            debug: false,
            sourceMaps: false,
            md5Cache: false,
            mainBundleCompressionType: 'merge_dep',
            packages: { 'web-mobile': { orientation, embedWebDebugger: false } },
        };
        fs.writeFileSync(config, JSON.stringify(options, null, 2));
        stage('compiling', 15, '启动 3.8.8 命令行构建');
        await runCreator(args.creator || process.env.COCOS_CREATOR_BIN || '', snapshot, config, stage);
        if (!fs.existsSync(path.join(release, 'index.html')))
            throw Error('缺少构建结果，临时工程保留在 ' + staging);
        if (
            inside(path.join(project, 'temp', 'cocos-mcp'), staging) &&
            fs.realpathSync(staging) === staging &&
            fs.readFileSync(path.join(staging, '.mcp-owner'), 'utf8') === marker
        ) {
            try {
                fs.rmSync(staging, { recursive: true, force: false });
            } catch {
                stage('packaging', 79, '临时副本仍在：' + staging);
            }
        }
    }
    stage('packaging', 81, '核对正式包并生成独立压缩包');
    packageWeb({ ...job, mode });
    stage('checking', 94, '核对目录、ZIP 和入口差异');
    const result = verifyWeb(job);
    stage('complete', 100, '静态检查通过，运行验证待执行');
    return { ...result, dir: path.relative(project, job.folder).replace(/\\/g, '/'), runtime: 'not-run' };
}
module.exports = { jobInfo, execute };

if (require.main === module) {
    if (process.send) {
        process.once('message', async (args) => {
            try {
                const result = await execute(args, (phase, progress, message) =>
                    process.send?.({ phase, progress, message })
                );
                process.send?.({ result });
            } catch (e) {
                process.send?.({ error: e.message });
            } finally {
                if (process.connected) process.disconnect();
            }
        });
        process.on('disconnect', () => {
            if (running) running.kill();
        });
    } else {
        const args = { project: process.cwd() };
        for (const arg of process.argv.slice(2)) {
            const match = arg.match(/^--(project|creator|fromBuild|mode|scene|orientation|verify)=(.+)$/);
            if (!match)
                throw Error(
                    '使用 --project=路径 --mode=both|release [--creator=路径 | --fromBuild=build/web-mobile] [--scene=db://assets/Start.scene] 或 --verify=任务ID'
                );
            if (match[1] === 'verify') {
                args.buildId = match[2];
                args.verify = true;
            } else args[match[1]] = match[2];
        }
        execute(args, (phase, pct, line) => console.error(phase, pct ?? '', line))
            .then((result) => console.log(JSON.stringify(result, null, 2)))
            .catch((e) => {
                console.error(e.message);
                process.exitCode = 1;
            });
    }
}
