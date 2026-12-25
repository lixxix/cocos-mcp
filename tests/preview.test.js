'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { validate } = require('../browser/adapter.cjs');
const { loopback, infoFor, requireLocal } = require('../browser/driver.cjs');
const { readEditorLogs, clean } = require('../browser/logs.cjs');
const { point, checkInput } = require('../browser/page.cjs');
const { previewOps, runPreview, stopPreviews } = require('../dist/preview-ops');

function fixture(t) {
    const root = fs.mkdtempSync(path.join(__dirname, '.preview-'));
    t.after(async () => {
        if (
            path.dirname(root) === __dirname &&
            /^\.preview-[a-zA-Z0-9]+$/.test(path.basename(root)) &&
            fs.realpathSync(root) === root
        )
            await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    });
    fs.mkdirSync(path.join(root, 'build/debug'), { recursive: true });
    fs.mkdirSync(path.join(root, 'build/release'), { recursive: true });
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ uuid: 'test-game' }));
    const marker = { version: 1, projectId: 'test-game', buildId: 'fixture', adapter: 'mcp-adapter.js' };
    const html =
        '<!doctype html><meta charset=utf-8><meta name="viewport" content="width=device-width,initial-scale=1"><link rel=icon href="data:,">' +
        '<style>*{margin:0}canvas{width:200px;height:200px;position:absolute;top:20px;left:30px}</style>' +
        '<canvas tabindex="0" id="GameCanvas" width="400" height="400"></canvas>' +
        '<script>const hero={name:"Knight",activeInHierarchy:true,position:{x:1,y:2,z:3},children:[]};' +
        'let scene={name:"Main",children:[hero]};hero.parent=scene;' +
        'window.cc={director:{getScene:()=>scene,root:{device:{numDrawCalls:38}}}};' +
        'for(const key of ["click","keydown","wheel","touchstart"]) GameCanvas.addEventListener(key,()=>console.log(key));' +
        'GameCanvas.addEventListener("dblclick",()=>location.reload());' +
        'window.addEventListener("keydown",e=>{if(e.key==="z")scene={name:"Main",children:[]};' +
        'if(e.key==="r")setTimeout(()=>location.reload(),30);if(e.key==="e")new Image().src="/missing.png"});' +
        'console.warn("loaded token=do-not-emit");</script>';
    fs.writeFileSync(path.join(root, 'build/release/index.html'), html);
    fs.writeFileSync(path.join(root, 'build/debug/index.html'), html + '<script src="./mcp-adapter.js"></script>');
    fs.writeFileSync(path.join(root, 'build/debug/mcp-debug.json'), JSON.stringify(marker));
    fs.writeFileSync(
        path.join(root, 'build/debug/mcp-adapter.js'),
        'if(window.__COCOS_MCP_PAIRED__){let hp=10; window.__COCOS_MCP_ADAPTER__={version:1,' +
            'queries:{state:{run:()=>({hp})}},events:{hit:{run:()=>hp<10}},' +
            'actions:{delayed:{run:()=>new Promise(resolve=>setTimeout(()=>resolve(hp-=1),240))},' +
            'hurt:{schema:{type:"object",required:["n"],properties:{n:{type:"integer",minimum:1,maximum:5}}},run:({n})=>hp-=n}}};}'
    );
    return { root, project: 'test-game' };
}

test('runtime tools are listed with unique names and serializable schemas', () => {
    assert.deepEqual(previewOps.map((o) => o.name).sort(), [
        'console.logs',
        'debug.action',
        'debug.capabilities',
        'debug.query',
        'preview.capture',
        'preview.input',
        'preview.inspect',
        'preview.metrics',
        'preview.start',
        'preview.stop',
        'preview.tree',
        'preview.wait',
    ]);
    for (const op of previewOps) {
        assert.deepEqual(JSON.parse(JSON.stringify(op.schema)), op.schema);
        if (!['preview.start', 'console.logs'].includes(op.name)) assert.ok(op.schema.required.includes('sessionId'));
    }
});

test('only loopback previews and project-owned builds can be opened', (t) => {
    const info = fixture(t);
    for (const bad of [
        'file:///etc/passwd',
        'https://127.0.0.1:1234',
        'http://example.invalid:1234',
        'http://127.0.0.1:3002/?token=oops',
        'http://x:y@localhost:2345/',
    ])
        assert.throws(() => loopback(bad));
    assert.equal(loopback('http://127.0.0.1:7456').port, '7456');
    assert.throws(() => requireLocal(info.root, '../preview.test.js'));
    assert.throws(() => infoFor(info, { mode: 'release', dir: 'build/debug' }));
    assert.throws(() => infoFor({ ...info, project: 'another-game' }, { mode: 'debug', dir: 'build/debug' }));
    assert.throws(() => infoFor(info, { mode: 'release', dir: 'build/release', adapter: true }));
    assert.throws(() => infoFor({ ...info, url: 'http://127.0.0.1:7456/' }, { mode: 'creator', adapter: true }));
    assert.equal(infoFor(info, { mode: 'debug', dir: 'build/debug' }).buildId, 'fixture');
    assert.ok(infoFor(info, { mode: 'release', dir: 'build/release' }).base);
});

test('input mapping handles canvas margins, buffer pixels and viewports', () => {
    const s = {
        canvas: { x: 10, y: 20, width: 200, height: 400, bufferWidth: 400, bufferHeight: 800 },
        viewport: { width: 500, height: 600 },
    };
    for (const [x, y, space] of [
        [0.5, 0.5, 'normalized'],
        [200, 400, 'buffer'],
        [100, 200, 'canvas'],
        [110, 220, 'viewport'],
    ])
        assert.deepEqual(point(x, y, space, s), { x: 110, y: 220 });
    assert.throws(() => point(-2, 0, 'canvas', s));
    assert.throws(() => point(1.3, 0.5, 'normalized', s));
    assert.throws(() => point(Infinity, 0, 'viewport', s));
    assert.throws(() => checkInput({ steps: [{ type: 'eval' }] }));
    assert.throws(() => checkInput({ steps: [{ type: 'sleep', ms: 10001 }] }));
});

test('debug arguments match the advertised schema before invocation', () => {
    const schema = {
        type: 'object',
        properties: { n: { type: 'integer', minimum: 1, maximum: 10 }, name: { type: 'string', enum: ['fire'] } },
        required: ['n'],
        additionalProperties: false,
    };
    validate({ n: 3, name: 'fire' }, schema);
    for (const args of [
        { n: 0 },
        { n: 1.5 },
        { n: 11 },
        { name: 'fire' },
        { n: 1, name: 'other' },
        { n: 2, unknown: 1 },
        JSON.parse('{"n":1,"__proto__":1}'),
    ])
        assert.throws(() => validate(args, schema));
});

test('editor and compilation cursors read UTF-8 incrementally and redact tokens', (t) => {
    const info = fixture(t);
    assert.deepEqual(readEditorLogs(info.root, { source: 'compile' }).unavailable, ['compile']);
    fs.mkdirSync(path.join(info.root, 'temp/logs'), { recursive: true });
    const file = path.join(info.root, 'temp/logs/project.log');
    fs.writeFileSync(file, '编辑器启动\n2026-01-01 03:04:05 - error: TS2250 编译错误 token=sensitive\n');
    const c = readEditorLogs(info.root, { source: 'compile' });
    assert.equal(c.entries.length, 1);
    assert.ok(!JSON.stringify(c).includes('sensitive'));
    fs.appendFileSync(file, 'shader error #1\n');
    assert.equal(
        readEditorLogs(info.root, { after: c.nextCursor, source: 'compile' }).entries[0].text,
        'shader error #1'
    );
    assert.ok(!clean('bearer abcde').includes('abcde'));
});

test(
    'real browser sessions isolate release and debug, including retry, object lifetime and timeout evidence',
    { skip: process.env.COCOS_MCP_BROWSER_TEST !== '1', timeout: 80000 },
    async (t) => {
        const previous = global.Editor;
        t.after(() => {
            stopPreviews();
            global.Editor = previous;
        });
        const { root } = fixture(t);
        global.Editor = { Project: { path: root } };
        const call = (name, sessionId, p = {}) => runPreview(name, { sessionId, ...p });
        const s = await runPreview('preview.start', {
            mode: 'release',
            dir: 'build/release',
            width: 320,
            height: 568,
            dpr: 2,
            mobile: true,
        });
        assert.equal(s.paired, false);
        const id = s.sessionId;
        const caps = await call('debug.capabilities', id);
        assert.equal(caps.connected, false);
        assert.equal(caps.adapterLoaded, false);
        await assert.rejects(call('debug.action', id, { name: 'hurt', args: { n: 1 } }), /配对/);
        const capture = await call('preview.capture', id, { maxW: 180 });
        assert.equal(capture.outputWidth, 180);
        assert.equal(Buffer.from(capture.base64, 'base64').readUInt16BE(0), 0xffd8);
        const tree = await call('preview.tree', id);
        const obj = tree.nodes.find((n) => n.name === 'Knight').objectId;
        const record = await call('preview.inspect', id, { objectId: obj, fields: ['position', 'name'] });
        assert.equal(record.fields.position.y, 2);
        await assert.rejects(call('preview.inspect', id, { objectId: obj, fields: ['constructor'] }), /字段/);
        const p = await call('preview.input', id, {
            space: 'normalized',
            steps: [
                { type: 'tap', x: 0.5, y: 0.5 },
                { type: 'drag', x: 0.05, y: 0.05, toX: 0.25, toY: 0.25, touch: true },
                { type: 'key', key: 'z' },
                { type: 'wheel', x: 0.5, y: 0.5, deltaY: 20 },
            ],
        });
        assert.equal(p.executed, 4);
        assert.deepEqual(p.steps[0].point, { x: 130, y: 120 });
        await call('preview.wait', id, { condition: 'log', name: 'keydown' });
        await assert.rejects(call('preview.inspect', id, { objectId: obj }), /过期/);
        const logs = await call('console.logs', id);
        assert.ok(!JSON.stringify(logs).includes('do-not-emit'));
        assert.ok(logs.entries.some((x) => x.text === 'touchstart'));
        const perf = await call('preview.metrics', id, { durationMs: 300 });
        assert.ok(perf.samples > 0);
        assert.equal(perf.drawCalls.mean, 38);
        await assert.rejects(
            call('preview.wait', id, { condition: 'node', name: 'Missing', timeoutMs: 110 }),
            (e) => e.data.code === 'WAIT_TIMEOUT' && !!e.data.capture.base64
        );
        await call('preview.input', id, { steps: [{ type: 'key', key: 'e' }] });
        await call('preview.wait', id, { condition: 'log', name: 'missing.png' });
        assert.ok(
            (await call('console.logs', id, { source: 'resource', level: 'error' })).entries.some((e) =>
                e.text.includes('404')
            )
        );
        assert.equal((await call('preview.stop', id)).serverClosed, true);
        await assert.rejects(call('preview.tree', id), /会话/);
        const d = await runPreview('preview.start', { mode: 'debug', dir: 'build/debug' });
        const debug = (method, p) => call(method, d.sessionId, p);
        assert.equal((await debug('debug.capabilities')).connected, true);
        const action = { name: 'hurt', args: { n: 3 }, requestId: 'one' };
        assert.equal((await debug('debug.action', action)).value, 7);
        assert.equal((await debug('debug.action', action)).replayed, true);
        await assert.rejects(debug('debug.action', { ...action, args: { n: 4 } }), /requestId/);
        await assert.rejects(debug('debug.action', { name: 'hurt', args: { n: 21 } }), /参数/);
        assert.equal((await debug('debug.query', { name: 'state' })).value.hp, 7);
        assert.equal((await debug('preview.wait', { condition: 'event', name: 'hit' })).matched, true);
        assert.equal(
            (await debug('preview.wait', { condition: 'query', name: 'state', path: 'hp', equals: 7 })).matched,
            true
        );
        const delayed = { name: 'delayed', requestId: 'slow', timeoutMs: 80 };
        await assert.rejects(debug('debug.action', delayed), /超时/);
        await assert.rejects(debug('debug.action', delayed), /超时/);
        await debug('preview.input', { steps: [{ type: 'sleep', ms: 310 }] });
        assert.equal((await debug('debug.query', { name: 'state' })).value.hp, 6);
        await debug('preview.input', {
            steps: [
                { type: 'key', key: 'r' },
                { type: 'sleep', ms: 350 },
            ],
        });
        await assert.rejects(debug('debug.capabilities'), (e) => e.data.code === 'SESSION_EXPIRED');
        assert.equal((await debug('preview.stop')).browserClosed, true);
    }
);
