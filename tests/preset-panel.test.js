'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { listOperations } = require('../dist/operations');
const { PresetRuntime } = require('../dist/preset-runtime');
const { measureTools } = require('../dist/panels/default/preset-panel');
const { buildTools } = require('../mcp-server/tool-catalog');

test('panel keeps MCP controls and presets without an AGENTS.md writer; conventions remains available', () => {
    const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    const template = read('static/template/default/index.html');
    assert.doesNotMatch(template, /AI\s*协作规范|btn-agents-md|AGENTS\.md/i);
    assert.doesNotMatch(read('dist/panels/default/index.js'), /agents-md-write|btn-agents-md/);
    assert.ok(!Object.hasOwn(require('../package.json').contributions.messages, 'agents-md-write'));
    assert.ok(!Object.hasOwn(require('../dist/main').methods, 'agentsMdWrite'));
    for (const id of ['btn-mcp-start', 'btn-mcp-stop', 'preset-select', 'preset-apply', 'preset-manage'])
        assert.ok(template.includes('id="' + id + '"'), id);
    assert.ok(buildTools([]).some(tool => tool.name === 'conventions'));
    assert.ok(read('mcp-server/conventions.md').trim());
});

function fixture(t) {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cocos-preset-panel-'));
    const ops = listOperations();
    const a = new PresetRuntime(path.join(temp, 'a'), ops, path.join(temp, 'shared'));
    const b = new PresetRuntime(path.join(temp, 'b'), ops, path.join(temp, 'shared'));
    t.after(() => {
        a.close();
        b.close();
        fs.rmSync(temp, { recursive: true, force: true });
    });
    return { ops, a, b };
}

test('panel measures the exact UTF-8 tools/list array, including delimiters and an empty selection', (t) => {
    const { a, ops } = fixture(t);
    const { presets, catalog } = a.panel('state').state;
    const tools = buildTools(ops);
    const full = Buffer.byteLength(JSON.stringify(tools));
    assert.equal(presets.length, 6);
    for (const p of [...presets, { tools: [] }, { tools: ['conventions'] }]) {
        const active = new Set(p.tools);
        const bytes = Buffer.byteLength(JSON.stringify(tools.filter(tool => active.has(tool.name))));
        assert.deepEqual(measureTools(catalog, active), {
            bytes, count: active.size, full, reduction: Math.round((1 - bytes / full) * 100),
        });
    }
});

test('panel preserves drafts and applies shared revisions explicitly in a narrow Creator panel',
    { skip: process.env.COCOS_MCP_BROWSER_TEST !== '1', timeout: 40000 }, async t => {
    const { a, b } = fixture(t);
    const { chromium } = require(process.env.COCOS_MCP_PLAYWRIGHT || '../browser/node_modules/playwright-core');
    const browser = await chromium.launch(process.env.COCOS_MCP_CHROME
        ? { executablePath: process.env.COCOS_MCP_CHROME } : { channel: 'chrome' });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 400, height: 300 } });
    page.setDefaultTimeout(3000);
    const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    await page.setContent(read('static/template/default/index.html'));
    await page.addStyleTag({ content: 'body{margin:0;height:100vh;font-family:sans-serif}' +
        read('static/style/default/index.css') });
    await page.addScriptTag({ content: 'window.exports={};\n' + read('dist/panels/default/preset-panel.js') });
    let fail = false;
    let olderProject = true;
    await page.exposeFunction('sendPreset', (method, args) => {
        if (fail) return { ok: false, error: '模拟写入失败' };
        const reply = a.panel(method.slice('preset-'.length), args);
        if (olderProject) reply.state.active = { ...reply.state.active, tools: ['editor_info'] };
        return reply;
    });
    await page.evaluate(async version => {
        document.querySelector('#mcp-status-text').textContent = '运行中 · http://127.0.0.1:3002/mcp · pid 37542';
        document.querySelector('#update-status-text').textContent = '当前 v' + version;
        document.querySelector('#update-badge').textContent = '本地版';
        document.querySelector('#update-tip').textContent = '未启用在线检查，请使用本地安装包升级。';
        window.panel = new window.exports.PresetPanel(document.querySelector('#presets'),
            window.sendPreset, async () => !!window.allowDiscard);
        await window.panel.refresh();
    }, require('../package.json').version);
    const ui = id => page.locator('#preset-' + id);
    const idle = () => page.waitForFunction(() => !document.querySelector('#preset-controls').disabled);
    const refresh = () => page.evaluate(() => window.panel.refresh());
    const click = async id => { await ui(id).click(); await idle(); };
    const select = async id => { await ui('select').selectOption(id); await idle(); };
    const fits = () => page.evaluate(() =>
        ['#app', '#server-section', '#updates-section', '#presets', '#preset-tools'].every(s => {
            const el = document.querySelector(s);
            return el.scrollWidth <= el.clientWidth + 1;
        }));
    const checkHeader = async () => {
        await page.locator('#app').evaluate(el => { el.scrollTop = 0; });
        const [server, updates, status, presets] = await Promise.all(
            ['#server-section', '#updates-section', '#updates-section #update-status-text', '#presets']
                .map(selector => page.locator(selector).boundingBox()));
        assert(server && updates && status && presets, 'both header sections, update status and presets must be visible');
        assert(Math.abs(server.y - updates.y) <= 1 && server.x + server.width <= updates.x + 1,
            'MCP and updates should share the top row without overlapping');
        assert(status.height > 0 && status.y >= 0 && status.y + status.height <= page.viewportSize().height,
            'update status should be visible without scrolling');
        assert(presets.y >= Math.max(server.y + server.height, updates.y + updates.height) - 1,
            'presets must start below both header sections');
        assert(await fits(), 'panel must not scroll horizontally');
    };
    await checkHeader();
    assert.equal(await ui('apply').textContent(), '应用新版');
    assert(await ui('apply').isEnabled());
    olderProject = false;
    await click('apply');
    assert(await ui('apply').isDisabled());
    for (const preset of a.panel('state').state.presets) {
        await select(preset.id);
        assert.equal(await ui('count').textContent(), preset.tools.length + ' / 63');
        assert.equal(a.panel('state').state.active.id, 'all');
    }
    await select('debug');
    await click('manage');
    assert(await fits());
    await ui('search').fill('preview_stop');
    const stop = page.locator('input[value=preview_stop]');
    await stop.press('Space');
    assert.match(await ui('dependencies').textContent(), /preview_stop/);
    await stop.press('Space');
    assert(await ui('dependencies').isHidden());
    await ui('search').fill('删除节点');
    const nodeDelete = page.locator('input[value=node_delete]');
    await nodeDelete.check();
    await ui('name').fill('战斗调试 <test>');
    await refresh();
    await select('all');
    assert.equal(await ui('select').inputValue(), 'debug');
    assert(await nodeDelete.isChecked());
    assert.equal(await ui('count').textContent(), '16 / 63');
    assert(await ui('apply').isDisabled());
    fail = true;
    await click('copy');
    assert.match(await ui('error').textContent(), /模拟写入失败/);
    assert.equal(await ui('name').inputValue(), '战斗调试 <test>');
    await refresh();
    assert(await ui('copy').isDisabled());
    assert.match(await ui('active').textContent(), /未连接/);
    fail = false;
    await refresh();
    assert(await ui('copy').isEnabled());
    assert.equal(await ui('name').inputValue(), '战斗调试 <test>');
    assert(await nodeDelete.isChecked());
    await click('copy');
    assert.equal(a.panel('state').state.active.id, 'all');
    await click('apply');
    const current = a.panel('state').state.active;
    assert.equal(current.name, '战斗调试 <test>');
    assert.equal(await page.locator('#presets test').count(), 0);
    assert(current.tools.includes('node_delete'));
    await ui('search').fill('node_delete');
    await nodeDelete.uncheck();
    const changed = b.panel('save', { ...current, tools: ['editor_info'] });
    assert(changed.ok);
    await refresh();
    assert.equal(await ui('count').textContent(), '15 / 63');
    assert(await ui('save').isDisabled());
    assert.match(await ui('update').textContent(), /移除.*node_delete/);
    await click('reset');
    assert.equal(await ui('count').textContent(), '1 / 63');
    assert.equal(a.panel('state').state.active.revision, current.revision);
    await click('apply');
    assert.deepEqual(a.panel('state').state.active.tools, ['editor_info']);
    await ui('name').fill('项目检查');
    await click('save');
    assert.equal(a.panel('state').state.active.name, '战斗调试 <test>');
    await click('apply');
    assert.equal(a.panel('state').state.active.name, '项目检查');
    await click('delete');
    assert.equal(a.panel('state').state.presets.length, 7);
    await page.evaluate(() => { window.allowDiscard = true; });
    await click('delete');
    assert.equal(a.panel('state').state.presets.length, 6);
    assert.equal(a.panel('state').state.active.name, '项目检查');
    assert(await fits());
    await ui('name').fill('从本地副本恢复');
    await click('copy');
    const recovered = a.panel('state').state.presets.find(p => p.name === '从本地副本恢复');
    assert.deepEqual(recovered.tools, ['editor_info']);
    assert.equal(a.panel('state').state.active.name, '项目检查');
    await page.setViewportSize({ width: 1024, height: 600 });
    await checkHeader();
    await select('all');
    assert(await fits());
    await click('apply');
    assert.equal(a.panel('state').state.active.id, 'all');
});
