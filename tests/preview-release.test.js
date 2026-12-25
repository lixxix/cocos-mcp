'use strict';
// Opt-in CryptWarden acceptance example. No cc globals, game controller, adapter or injected pilot.
// Supply COCOS_MCP_CRYPTWARDEN_PROJECT and a project-relative COCOS_MCP_CRYPTWARDEN_RELEASE.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const test = require('node:test');
const { runPreview, stopPreviews } = require('../dist/preview-ops');

const project = process.env.COCOS_MCP_CRYPTWARDEN_PROJECT;
const dir = process.env.COCOS_MCP_CRYPTWARDEN_RELEASE;
test(
    'CryptWarden public Web Mobile game responds to touch and provides black-box evidence',
    { skip: !project || !dir, timeout: 65000 },
    async (t) => {
        const old = global.Editor;
        const root = fs.realpathSync(project);
        global.Editor = { Project: { path: root } };
        t.after(() => {
            stopPreviews();
            global.Editor = old;
        });
        const out = path.join(root, 'temp', 'mcp-blackbox');
        fs.mkdirSync(out, { recursive: true });
        assert.equal(fs.realpathSync(out), out);
        const report = [];
        const save = () => fs.writeFileSync(path.join(out, 'steps.json'), JSON.stringify(report, null, 2));
        const start = await runPreview('preview.start', {
            mode: 'release',
            dir,
            width: 390,
            height: 844,
            mobile: true,
            dpr: 2,
            waitFor: 'canvas',
        });
        const sessionId = start.sessionId;
        const call = async (name, p = {}) => {
            const data = await runPreview(name, { sessionId, ...p });
            const { base64, ...metadata } = data;
            report.push({ name, ...metadata });
            return data;
        };
        report.push({ name: 'preview.start', ...start });
        const tap = (x, y) => ({ type: 'tap', x, y });
        const sleep = (ms) => ({ type: 'sleep', ms });
        const input = (...steps) => call('preview.input', { steps, space: 'canvas' });
        async function capture(file) {
            const image = await call('preview.capture', { target: 'canvas', maxW: 390 });
            assert.equal(image.outputWidth, 390);
            assert.equal(image.outputHeight, 844);
            const jpg = Buffer.from(image.base64, 'base64');
            assert.equal(jpg.readUInt16BE(0), 0xffd8);
            assert.ok(jpg.length > 5000);
            fs.writeFileSync(path.join(out, file + '.jpg'), jpg);
            report.at(-1).file = file + '.jpg';
            save();
        }
        try {
            assert.equal(start.sceneReady, null);
            assert.equal(start.adapterLoaded, false);
            assert.equal(start.paired, false);
            await input(sleep(3900));
            await capture('01-menu');
            await input(tap(155, 702), sleep(930));
            await capture('02-selected');
            await input(tap(195, 792), sleep(1750), tap(314, 809), sleep(600));
            await capture('03-playing');
            await input(tap(354, 37), sleep(300));
            await capture('04-paused');
            await input(
                tap(195, 470),
                sleep(560),
                { type: 'drag', x: 160, y: 550, toX: 294, toY: 618, ms: 560, steps: 16, touch: true },
                sleep(350)
            );
            await capture('05-resumed');
            await input(tap(354, 37), sleep(260), tap(195, 525), sleep(540));
            await capture('06-returned');
            const caps = await call('debug.capabilities');
            assert.deepEqual(caps.adapterRequests, []);
            assert.deepEqual(caps.connections, []);
            assert.equal(caps.connected, false);
            const log = await call('console.logs', { level: 'error' });
            assert.deepEqual(log.entries, []);
            console.log('Screenshot evidence:', out);
        } finally {
            await call('preview.stop');
            save();
        }
    }
);
