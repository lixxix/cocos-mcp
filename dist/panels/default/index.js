"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const fs_extra_1 = require("fs-extra");
const path_1 = require("path");
const logger_1 = require("../../logger");
const build_info_1 = require("../../build-info");
const preset_panel_1 = require("./preset-panel");
/**
 * Cocos MCP 控制面板
 *
 * 面板功能：
 *  1. 启动 / 停止 MCP Server（状态每 2.5 秒自动刷新）；
 *  2. 预览、管理和应用工具预设（只通过主进程消息调用）。
 *  3. 检查更新 / 一键更新（更新后自动重载扩展）。
 *  4. 重载扩展。
 *
 * 除预设管理以外，消息通道不通（主进程尚未重载）时
 * 自动兜底直连最新的 dist/main.js，改完代码不重启编辑器也能用。
 */
const EXTENSION_NAME = 'cocos-mcp';
/** dist 目录：<扩展>/dist */
const DIST_DIR = (0, path_1.join)(__dirname, '..', '..');
/** MCP Server 状态轮询定时器 */
let mcpTimer = null;
let presets;
async function confirmPresetChange(message, action) {
    const result = await Editor.Dialog.warn(message, {
        title: '工具预设', buttons: ['取消', action], default: 0, cancel: 0,
    });
    return result.response === 1;
}
/** 临时桥和旧版主进程可能持有不同的配置，不允许绕过主进程写入。 */
async function requestPreset(method, args) {
    const file = (0, path_1.join)((0, logger_1.getLogDir)(), 'bridge.json');
    const unavailable = '主进程与活动桥尚未同步，工具预设暂不可用。请重载扩展。';
    let bridge;
    try {
        bridge = JSON.parse((0, fs_extra_1.readFileSync)(file, 'utf8'));
    }
    catch (_a) {
        throw new Error(unavailable);
    }
    if ((bridge === null || bridge === void 0 ? void 0 : bridge.build) !== build_info_1.MAIN_BUILD || !bridge.port)
        throw new Error(unavailable);
    if (method !== 'preset-state') {
        const status = await Editor.Message.request(EXTENSION_NAME, 'bridge-status');
        if (!(status === null || status === void 0 ? void 0 : status.running) || status.build !== build_info_1.MAIN_BUILD || status.port !== bridge.port)
            throw new Error(unavailable);
    }
    return Editor.Message.request(EXTENSION_NAME, method, args);
}
/** 顶部提示条（操作结果反馈） */
function showHint(elements, text) {
    const hint = elements.hint;
    if (hint) {
        hint.textContent = text;
        hint.style.display = 'block';
    }
    (0, logger_1.log)('panel-hint', { text });
}
/**
 * 加载 dist 下最新的模块（清掉模块缓存）。
 * 这样扩展主进程还没重载时，面板也能直连最新代码。
 */
function loadDistModuleFresh(file) {
    const selfDir = (0, path_1.join)(__dirname);
    for (const key of Object.keys(require.cache)) {
        if (key.startsWith(DIST_DIR) && !key.startsWith(selfDir)) {
            delete require.cache[key];
        }
    }
    return require(file);
}
/** 直连模式：加载最新的 dist/main.js，并顺手把本地 HTTP 桥拉起来（幂等） */
function loadMainFresh() {
    const main = loadDistModuleFresh((0, path_1.join)(DIST_DIR, 'main.js'));
    try {
        if (typeof main.ensureBridge === 'function') {
            main.ensureBridge();
        }
    }
    catch (e) {
        (0, logger_1.log)('panel-bridge', { error: String(e) }, 'warn');
    }
    return main;
}
/**
 * 桥自愈：
 * 桥正常应该跑在扩展主进程里（生命周期 = 编辑器）。
 * 如果扩展主进程还没重载，端口文件里的 build 会比当前代码旧，
 * 这时在面板进程内临时起一个新桥（带 operations 热加载），让 MCP 立刻可用。
 * 代价：面板关掉桥就断，所以会提示用户去重载扩展。
 */
function ensureFreshBridge(elements) {
    const file = (0, path_1.join)((0, logger_1.getLogDir)(), 'bridge.json');
    let stale = true;
    let current = '';
    try {
        if ((0, fs_extra_1.existsSync)(file)) {
            const parsed = JSON.parse((0, fs_extra_1.readFileSync)(file, 'utf8'));
            current = parsed.build || '';
            stale = current !== build_info_1.MAIN_BUILD;
        }
    }
    catch (e) {
        stale = true;
    }
    if (!stale) {
        (0, logger_1.log)('panel-bridge', { status: '主进程桥为最新', build: current });
        return;
    }
    try {
        const bridge = loadDistModuleFresh((0, path_1.join)(DIST_DIR, 'bridge.js'));
        bridge.startBridge();
        const info = bridge.getBridge ? bridge.getBridge() : null;
        (0, logger_1.log)('panel-bridge', { status: '已临时启动新桥', port: info && info.port, build: build_info_1.MAIN_BUILD });
        showHint(elements, '扩展主进程尚未重载（桥是旧版 ' + (current || '无') + '）。' +
            '已在面板进程内临时启动新桥，MCP 现在就能用；' +
            '但面板一关桥就断——要长期可用，请点「重载扩展」或在「开发者 → 扩展管理器」里停用/启用 cocos-mcp。');
    }
    catch (e) {
        (0, logger_1.log)('panel-bridge', { error: e && e.message ? e.message : String(e) }, 'error');
        showHint(elements, '临时桥启动失败：' + (e && e.message ? e.message : String(e)));
    }
}
/** 消息名 -> 直连模式下的 methods 方法名 */
const DIRECT_METHOD_MAP = {
    'mcp-start': 'mcpStart',
    'mcp-stop': 'mcpStop',
    'mcp-status': 'mcpStatus',
    'check-update': 'checkUpdate',
    'apply-update': 'applyUpdate',
};
/** 调用扩展主进程的方法，消息通道不通时自动兜底直连 */
async function callMcpMethod(method, args) {
    try {
        return await Editor.Message.request(EXTENSION_NAME, method, args);
    }
    catch (e) {
        const message = e && e.message ? e.message : String(e);
        if (!/does not exist/i.test(message))
            throw e;
        const main = loadMainFresh();
        const fn = main && main.methods && main.methods[DIRECT_METHOD_MAP[method]];
        if (typeof fn !== 'function') {
            throw new Error(`直连模式找不到方法 ${DIRECT_METHOD_MAP[method]}（扩展主进程尚未重载）`);
        }
        return fn(args);
    }
}
/** 把 mcp-status 的返回渲染到 MCP Server 卡片 */
function renderMcpState(elements, state) {
    const dot = elements.mcpDot;
    const text = elements.mcpStatusText;
    const btnStart = elements.btnMcpStart;
    const btnStop = elements.btnMcpStop;
    const input = elements.inputMcpPort;
    if (!dot || !text)
        return;
    if (state && state.running) {
        dot.className = 'status-dot running';
        const parts = [`运行中 · ${state.url}`];
        if (state.pid)
            parts.push(`pid ${state.pid}`);
        if (state.owned === false)
            parts.push('外部实例');
        if (state.endpointAlive === false)
            parts.push('端点无响应');
        text.textContent = parts.join(' · ');
        if (btnStart)
            btnStart.disabled = true;
        if (btnStop)
            btnStop.disabled = false;
    }
    else {
        dot.className = 'status-dot stopped';
        if (state && state.lastExit) {
            const exit = state.lastExit;
            text.textContent = `未启动（上次退出 code=${exit.code === null ? '未知' : exit.code}`
                + `${exit.signal ? ` signal=${exit.signal}` : ''}）`;
        }
        else {
            text.textContent = '未启动';
        }
        if (btnStart)
            btnStart.disabled = false;
        if (btnStop)
            btnStop.disabled = true;
    }
    // 端口输入框：用户没改过就用“上次使用的端口”作为默认值
    if (input && !input.dataset.touched && state && state.lastPort) {
        input.value = String(state.lastPort);
    }
    if (state && state.notice) {
        showHint(elements, String(state.notice));
    }
}
/** 拉取并渲染 MCP Server 状态 */
async function refreshMcpStatus(elements) {
    try {
        const state = await callMcpMethod('mcp-status');
        renderMcpState(elements, state);
    }
    catch (e) {
        const text = elements.mcpStatusText;
        if (text)
            text.textContent = `状态获取失败：${e && e.message ? e.message : String(e)}`;
    }
}
/** 把 check-update 的返回渲染到「版本与更新」区块 */
function renderUpdateState(elements, result) {
    const text = elements.updateStatusText;
    const badge = elements.updateBadge;
    const tip = elements.updateTip;
    const btnApply = elements.btnApplyUpdate;
    if (!text || !badge || !tip)
        return;
    const current = (result === null || result === void 0 ? void 0 : result.current) ? '当前 v' + result.current : '版本未知';
    text.textContent = current;
    if (btnApply)
        btnApply.disabled = true;
    if (result === null || result === void 0 ? void 0 : result.localOnly) {
        badge.dataset.state = 'local';
        badge.textContent = '本地版';
        tip.textContent = '未启用在线检查，请使用本地安装包升级。';
    }
    else if (result === null || result === void 0 ? void 0 : result.ok) {
        badge.dataset.state = result.hasUpdate ? 'available' : 'current';
        badge.textContent = result.hasUpdate ? '有更新' : '已是最新';
        if (result.hasUpdate) {
            text.textContent = current + ' → 新版 v' + result.latest;
            if (btnApply)
                btnApply.disabled = false;
        }
        tip.textContent = (result.cached ? '结果缓存于 1 小时内。' : '') +
            (result.hasUpdate ? '更新会停止 MCP 服务并重载扩展，完成后请重新启动服务。' : '点击「检查更新」可立即刷新。');
    }
    else {
        badge.dataset.state = 'error';
        badge.textContent = '检查失败';
        tip.textContent = (result === null || result === void 0 ? void 0 : result.error) || '请稍后重试。';
    }
}
/** 请求检查更新并刷新「版本与更新」区块；force=true 跳过缓存强制联网 */
async function refreshUpdateState(elements, force) {
    const btnCheck = elements.btnCheckUpdate;
    const btnApply = elements.btnApplyUpdate;
    if (btnApply)
        btnApply.disabled = true;
    if (elements.updateBadge) {
        elements.updateBadge.dataset.state = 'checking';
        elements.updateBadge.textContent = '检查中…';
    }
    if (btnCheck)
        btnCheck.disabled = true;
    try {
        const result = await callMcpMethod('check-update', { force });
        renderUpdateState(elements, result);
        if (!result || !result.ok) {
            const message = result && result.error ? result.error : '未知错误';
            (0, logger_1.log)('panel-update-check', { error: message }, 'warn');
            if (force)
                showHint(elements, `检查更新失败：${message}`);
        }
    }
    catch (e) {
        renderUpdateState(elements, null);
        if (force)
            showHint(elements, `检查更新失败：${e && e.message ? e.message : String(e)}`);
    }
    finally {
        if (btnCheck)
            btnCheck.disabled = false;
    }
}
/** 重载扩展：能拿到 Editor.Package 就自动做，拿不到就给出人工步骤 */
function reloadExtension(elements) {
    var _a;
    const pkg = Editor === null || Editor === void 0 ? void 0 : Editor.Package;
    let pkgPath = '';
    try {
        pkgPath = ((_a = pkg === null || pkg === void 0 ? void 0 : pkg.getPath) === null || _a === void 0 ? void 0 : _a.call(pkg, EXTENSION_NAME)) || '';
    }
    catch (e) {
        pkgPath = '';
    }
    if (!pkg || !pkgPath) {
        showHint(elements, '当前面板拿不到 Editor.Package，无法自动重载。请手动操作：' +
            '「开发者 → 扩展管理器」→ 停用 cocos-mcp → 再启用；或直接重启编辑器。');
        return;
    }
    (0, logger_1.log)('panel-reload', { path: pkgPath });
    try {
        pkg.disable(pkgPath);
        // disable 会把扩展主进程干掉，enable 走的是编辑器主进程的消息队列
        pkg.enable(pkgPath);
        showHint(elements, `已重载扩展 ${pkgPath}。若面板被关闭，请重新打开「Cocos MCP 控制台」。`);
    }
    catch (e) {
        showHint(elements, `重载失败：${e && e.message ? e.message : String(e)}`);
    }
}
module.exports = Editor.Panel.define({
    listeners: {
        show() {
            console.log('[cocos-mcp] 面板已显示');
        },
        hide() {
            console.log('[cocos-mcp] 面板已隐藏');
        },
    },
    template: (0, fs_extra_1.readFileSync)((0, path_1.join)(__dirname, '../../../static/template/default/index.html'), 'utf-8'),
    style: (0, fs_extra_1.readFileSync)((0, path_1.join)(__dirname, '../../../static/style/default/index.css'), 'utf-8'),
    $: {
        app: '#app',
        hint: '#hint',
        mcpDot: '#mcp-dot',
        mcpStatusText: '#mcp-status-text',
        btnMcpStart: '#btn-mcp-start',
        btnMcpStop: '#btn-mcp-stop',
        inputMcpPort: '#input-mcp-port',
        updateStatusText: '#update-status-text',
        updateBadge: '#update-badge',
        updateTip: '#update-tip',
        btnCheckUpdate: '#btn-check-update',
        btnApplyUpdate: '#btn-apply-update',
        btnReload: '#btn-reload',
        presets: '#presets',
    },
    ready() {
        const elements = this.$;
        try {
            (0, logger_1.log)('panel-ready', { build: build_info_1.PANEL_BUILD, dir: (0, logger_1.getLogDir)() });
        }
        catch (e) {
            console.warn('[cocos-mcp] 面板日志初始化失败:', e);
        }
        // ---- MCP Server：端口输入 + 启动 / 停止 + 轮询刷新 ----
        const mcpPortInput = elements.inputMcpPort;
        if (mcpPortInput) {
            // 用户手动改过端口后，不再被“上次使用的端口”覆盖
            mcpPortInput.addEventListener('input', () => {
                mcpPortInput.dataset.touched = '1';
            });
        }
        const mcpStartButton = elements.btnMcpStart;
        if (mcpStartButton) {
            mcpStartButton.addEventListener('click', () => {
                const port = parseInt((mcpPortInput && mcpPortInput.value) || '3002', 10) || 3002;
                void callMcpMethod('mcp-start', { port }).then((result) => {
                    if (result && result.state)
                        renderMcpState(elements, result.state);
                    if (result && !result.ok && result.error)
                        showHint(elements, `启动失败：${result.error}`);
                }).catch((e) => {
                    showHint(elements, `启动失败：${e && e.message ? e.message : String(e)}`);
                });
            });
        }
        const mcpStopButton = elements.btnMcpStop;
        if (mcpStopButton) {
            mcpStopButton.addEventListener('click', () => {
                void callMcpMethod('mcp-stop', {}).then((result) => {
                    if (result && result.state)
                        renderMcpState(elements, result.state);
                    if (result && !result.ok && result.error)
                        showHint(elements, `停止失败：${result.error}`);
                }).catch((e) => {
                    showHint(elements, `停止失败：${e && e.message ? e.message : String(e)}`);
                });
            });
        }
        void refreshMcpStatus(elements);
        if (elements.presets) {
            presets = new preset_panel_1.PresetPanel(elements.presets, requestPreset, confirmPresetChange);
            void presets.refresh();
        }
        mcpTimer = setInterval(() => {
            void refreshMcpStatus(elements);
            void (presets === null || presets === void 0 ? void 0 : presets.refresh());
        }, 2500);
        // ---- 版本与更新：打开面板自动检查（走缓存），按钮可强制刷新/一键更新 ----
        const btnCheckUpdate = elements.btnCheckUpdate;
        if (btnCheckUpdate) {
            btnCheckUpdate.addEventListener('click', () => {
                void refreshUpdateState(elements, true);
            });
        }
        const btnApplyUpdate = elements.btnApplyUpdate;
        if (btnApplyUpdate) {
            btnApplyUpdate.addEventListener('click', () => {
                if (btnCheckUpdate)
                    btnCheckUpdate.disabled = true;
                btnApplyUpdate.disabled = true;
                if (elements.updateBadge) {
                    elements.updateBadge.dataset.state = 'installing';
                    elements.updateBadge.textContent = '更新中…';
                }
                void callMcpMethod('apply-update').then((result) => {
                    if (result && result.ok) {
                        renderUpdateState(elements, { ok: true, current: result.to, hasUpdate: false });
                        showHint(elements, `已更新到 v${result.to}，正在重载扩展…${result.notice || ''}`);
                        reloadExtension(elements);
                    }
                    else {
                        showHint(elements, `更新失败：${result && result.error ? result.error : '未知错误'}`);
                        void refreshUpdateState(elements, true);
                    }
                }).catch((e) => {
                    showHint(elements, `更新失败：${e && e.message ? e.message : String(e)}`);
                    void refreshUpdateState(elements, true);
                });
            });
        }
        void refreshUpdateState(elements, false);
        // ---- 重载扩展 ----
        const reloadButton = elements.btnReload;
        if (reloadButton) {
            reloadButton.addEventListener('click', async () => {
                if (presets && !await presets.canDiscard())
                    return;
                presets === null || presets === void 0 ? void 0 : presets.discard();
                reloadExtension(elements);
            });
        }
        // 桥自愈：主进程未重载时在面板进程内临时起桥，保证 MCP 可用
        ensureFreshBridge(elements);
    },
    beforeClose() {
        return presets === null || presets === void 0 ? void 0 : presets.canDiscard();
    },
    close() {
        presets === null || presets === void 0 ? void 0 : presets.dispose();
        presets = undefined;
        if (mcpTimer) {
            clearInterval(mcpTimer);
            mcpTimer = null;
        }
    },
});
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoiaW5kZXguanMiLCJzb3VyY2VSb290IjoiIiwic291cmNlcyI6WyIuLi8uLi8uLi9zb3VyY2UvcGFuZWxzL2RlZmF1bHQvaW5kZXgudHMiXSwibmFtZXMiOltdLCJtYXBwaW5ncyI6Ijs7QUFBQSx1Q0FBb0Q7QUFDcEQsK0JBQTRCO0FBQzVCLHlDQUE4QztBQUM5QyxpREFBMkQ7QUFDM0QsaURBQTZDO0FBRTdDOzs7Ozs7Ozs7OztHQVdHO0FBRUgsTUFBTSxjQUFjLEdBQUcsV0FBVyxDQUFDO0FBRW5DLHdCQUF3QjtBQUN4QixNQUFNLFFBQVEsR0FBRyxJQUFBLFdBQUksRUFBQyxTQUFTLEVBQUUsSUFBSSxFQUFFLElBQUksQ0FBQyxDQUFDO0FBTTdDLHlCQUF5QjtBQUN6QixJQUFJLFFBQVEsR0FBUSxJQUFJLENBQUM7QUFDekIsSUFBSSxPQUFnQyxDQUFDO0FBRXJDLEtBQUssVUFBVSxtQkFBbUIsQ0FBQyxPQUFlLEVBQUUsTUFBYztJQUM5RCxNQUFNLE1BQU0sR0FBRyxNQUFNLE1BQU0sQ0FBQyxNQUFNLENBQUMsSUFBSSxDQUFDLE9BQU8sRUFBRTtRQUM3QyxLQUFLLEVBQUUsTUFBTSxFQUFFLE9BQU8sRUFBRSxDQUFDLElBQUksRUFBRSxNQUFNLENBQUMsRUFBRSxPQUFPLEVBQUUsQ0FBQyxFQUFFLE1BQU0sRUFBRSxDQUFDO0tBQ2hFLENBQUMsQ0FBQztJQUNILE9BQU8sTUFBTSxDQUFDLFFBQVEsS0FBSyxDQUFDLENBQUM7QUFDakMsQ0FBQztBQUVELHFDQUFxQztBQUNyQyxLQUFLLFVBQVUsYUFBYSxDQUFDLE1BQWMsRUFBRSxJQUFhO0lBQ3RELE1BQU0sSUFBSSxHQUFHLElBQUEsV0FBSSxFQUFDLElBQUEsa0JBQVMsR0FBRSxFQUFFLGFBQWEsQ0FBQyxDQUFDO0lBQzlDLE1BQU0sV0FBVyxHQUFHLDZCQUE2QixDQUFDO0lBQ2xELElBQUksTUFBTSxDQUFDO0lBQ1gsSUFBSSxDQUFDO1FBQ0QsTUFBTSxHQUFHLElBQUksQ0FBQyxLQUFLLENBQUMsSUFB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QUFDO1FBQ25CLE9BQU8sR0FBRyxTQUFTLENBQUM7UUFDcEIsSUFBSSxRQUFRLEVBQUUsQ0FBQztZQUNYLGFBQWEsQ0FBQyxRQUFRLENBQUMsQ0FBQztZQUN4QixRQUFRLEdBQUcsSUFBSSxDQUFDO1FBQ3BCLENBQUM7SUFDTCxDQUFDO0NBQ0osQ0FBQyxDQUFDIiwic291cmNlc0NvbnRlbnQiOlsiaW1wb3J0IHsgcmVhZEZpbGVTeW5jLCBleGlzdHNTeW5jIH0gZnJvbSAnZnMtZXh0cmEnO1xuaW1wb3J0IHsgam9pbiB9IGZyb20gJ3BhdGgnO1xuaW1wb3J0IHsgbG9nLCBnZXRMb2dEaXIgfSBmcm9tICcuLi8uLi9sb2dnZXInO1xuaW1wb3J0IHsgTUFJTl9CVUlMRCwgUEFORUxfQlVJTEQgfSBmcm9tICcuLi8uLi9idWlsZC1pbmZvJztcbmltcG9ydCB7IFByZXNldFBhbmVsIH0gZnJvbSAnLi9wcmVzZXQtcGFuZWwnO1xuXG4vKipcbiAqIENvY29zIE1DUCDmjqfliLbpnaLmnb9cbiAqXG4gKiDpnaLmnb/lip/og73vvJpcbiAqICAxLiDlkK/liqggLyDlgZzmraIgTUNQIFNlcnZlcu+8iOeKtuaAgeavjyAyLjUg56eS6Ieq5Yqo5Yi35paw77yJ77ybXG4gKiAgMi4g6aKE6KeI44CB566h55CG5ZKM5bqU55So5bel5YW36aKE6K6+77yI5Y+q6YCa6L+H5Li76L+b56iL5raI5oGv6LCD55So77yJ44CCXG4gKiAgMy4g5qOA5p+l5pu05pawIC8g5LiA6ZSu5pu05paw77yI5pu05paw5ZCO6Ieq5Yqo6YeN6L295omp5bGV77yJ44CCXG4gKiAgNC4g6YeN6L295omp5bGV44CCXG4gKlxuICog6Zmk6aKE6K6+566h55CG5Lul5aSW77yM5raI5oGv6YCa6YGT5LiN6YCa77yI5Li76L+b56iL5bCa5pyq6YeN6L2977yJ5pe2XG4gKiDoh6rliqjlhZzlupXnm7Tov57mnIDmlrDnmoQgZGlzdC9tYWluLmpz77yM5pS55a6M5Luj56CB5LiN6YeN5ZCv57yW6L6R5Zmo5Lmf6IO955So44CCXG4gKi9cblxuY29uc3QgRVhURU5TSU9OX05BTUUgPSAnY29jb3MtbWNwJztcblxuLyoqIGRpc3Qg55uu5b2V77yaPOaJqeWxlT4vZGlzdCAqL1xuY29uc3QgRElTVF9ESVIgPSBqb2luKF9fZGlybmFtZSwgJy4uJywgJy4uJyk7XG5cbmludGVyZmFjZSBQYW5lbEVsZW1lbnRzIHtcbiAgICBba2V5OiBzdHJpbmddOiBIVE1MRWxlbWVudCB8IG51bGw7XG59XG5cbi8qKiBNQ1AgU2VydmVyIOeKtuaAgei9ruivouWumuaXtuWZqCAqL1xubGV0IG1jcFRpbWVyOiBhbnkgPSBudWxsO1xubGV0IHByZXNldHM6IFByZXNldFBhbmVsIHwgdW5kZWZpbmVkO1xuXG5hc3luYyBmdW5jdGlvbiBjb25maXJtUHJlc2V0Q2hhbmdlKG1lc3NhZ2U6IHN0cmluZywgYWN0aW9uOiBzdHJpbmcpOiBQcm9taXNlPGJvb2xlYW4+IHtcbiAgICBjb25zdCByZXN1bHQgPSBhd2FpdCBFZGl0b3IuRGlhbG9nLndhcm4obWVzc2FnZSwge1xuICAgICAgICB0aXRsZTogJ+W3peWFt+mihOiuvicsIGJ1dHRvbnM6IFsn5Y+W5raIJywgYWN0aW9uXSwgZGVmYXVsdDogMCwgY2FuY2VsOiAwLFxuICAgIH0pO1xuICAgIHJldHVybiByZXN1bHQucmVzcG9uc2UgPT09IDE7XG59XG5cbi8qKiDkuLTml7bmoaXlkozml6fniYjkuLvov5vnqIvlj6/og73mjIHmnInkuI3lkIznmoTphY3nva7vvIzkuI3lhYHorrjnu5Xov4fkuLvov5vnqIvlhpnlhaXjgIIgKi9cbmFzeW5jIGZ1bmN0aW9uIHJlcXVlc3RQcmVzZXQobWV0aG9kOiBzdHJpbmcsIGFyZ3M/OiBvYmplY3QpIHtcbiAgICBjb25zdCBmaWxlID0gam9pbihnZXRMb2dEaXIoKSwgJ2JyaWRnZS5qc29uJyk7XG4gICAgY29uc3QgdW5hdmFpbGFibGUgPSAn5Li76L+b56iL5LiO5rS75Yqo5qGl5bCa5pyq5ZCM5q2l77yM5bel5YW36aKE6K6+5pqC5LiN5Y+v55So44CC6K+36YeN6L295omp5bGV44CCJztcbiAgICBsZXQgYnJpZGdlO1xuICAgIHRyeSB7XG4gICAgICAgIGJyaWRnZSA9IEpTT04ucGFyc2UocmVhZEZpbGVTeW5jKGZpbGUsICd1dGY4JykpO1xuICAgIH0gY2F0Y2gge1xuICAgICAgICB0aHJvdyBuZXcgRXJyb3IodW5hdmFpbGFibGUpO1xuICAgIH1cbiAgICBpZiAoYnJpZGdlPy5idWlsZCAhPT0gTUFJTl9CVUlMRCB8fCAhYnJpZGdlLnBvcnQpIHRocm93IG5ldyBFcnJvcih1bmF2YWlsYWJsZSk7XG4gICAgaWYgKG1ldGhvZCAhPT0gJ3ByZXNldC1zdGF0ZScpIHtcbiAgICAgICAgY29uc3Qgc3RhdHVzOiBhbnkgPSBhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KEVYVEVOU0lPTl9OQU1FLCAnYnJpZGdlLXN0YXR1cycpO1xuICAgICAgICBpZiAoIXN0YXR1cz8ucnVubmluZyB8fCBzdGF0dXMuYnVpbGQgIT09IE1BSU5fQlVJTEQgfHwgc3RhdHVzLnBvcnQgIT09IGJyaWRnZS5wb3J0KSB0aHJvdyBuZXcgRXJyb3IodW5hdmFpbGFibGUpO1xuICAgIH1cbiAgICByZXR1cm4gRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChFWFRFTlNJT05fTkFNRSwgbWV0aG9kLCBhcmdzKTtcbn1cblxuLyoqIOmhtumDqOaPkOekuuadoe+8iOaTjeS9nOe7k+aenOWPjemmiO+8iSAqL1xuZnVuY3Rpb24gc2hvd0hpbnQoZWxlbWVudHM6IFBhbmVsRWxlbWVudHMsIHRleHQ6IHN0cmluZyk6IHZvaWQge1xuICAgIGNvbnN0IGhpbnQgPSBlbGVtZW50cy5oaW50O1xuICAgIGlmIChoaW50KSB7XG4gICAgICAgIGhpbnQudGV4dENvbnRlbnQgPSB0ZXh0O1xuICAgICAgICBoaW50LnN0eWxlLmRpc3BsYXkgPSAnYmxvY2snO1xuICAgIH1cbiAgICBsb2coJ3BhbmVsLWhpbnQnLCB7IHRleHQgfSk7XG59XG5cbi8qKlxuICog5Yqg6L29IGRpc3Qg5LiL5pyA5paw55qE5qih5Z2X77yI5riF5o6J5qih5Z2X57yT5a2Y77yJ44CCXG4gKiDov5nmoLfmianlsZXkuLvov5vnqIvov5jmsqHph43ovb3ml7bvvIzpnaLmnb/kuZ/og73nm7Tov57mnIDmlrDku6PnoIHjgIJcbiAqL1xuZnVuY3Rpb24gbG9hZERpc3RNb2R1bGVGcmVzaChmaWxlOiBzdHJpbmcpOiBhbnkge1xuICAgIGNvbnN0IHNlbGZEaXIgPSBqb2luKF9fZGlybmFtZSk7XG4gICAgZm9yIChjb25zdCBrZXkgb2YgT2JqZWN0LmtleXMocmVxdWlyZS5jYWNoZSkpIHtcbiAgICAgICAgaWYgKGtleS5zdGFydHNXaXRoKERJU1RfRElSKSAmJiAha2V5LnN0YXJ0c1dpdGgoc2VsZkRpcikpIHtcbiAgICAgICAgICAgIGRlbGV0ZSByZXF1aXJlLmNhY2hlW2tleV07XG4gICAgICAgIH1cbiAgICB9XG4gICAgcmV0dXJuIHJlcXVpcmUoZmlsZSk7XG59XG5cbi8qKiDnm7Tov57mqKHlvI/vvJrliqDovb3mnIDmlrDnmoQgZGlzdC9tYWluLmpz77yM5bm26aG65omL5oqK5pys5ZywIEhUVFAg5qGl5ouJ6LW35p2l77yI5bmC562J77yJICovXG5mdW5jdGlvbiBsb2FkTWFpbkZyZXNoKCk6IGFueSB7XG4gICAgY29uc3QgbWFpbiA9IGxvYWREaXN0TW9kdWxlRnJlc2goam9pbihESVNUX0RJUiwgJ21haW4uanMnKSk7XG4gICAgdHJ5IHtcbiAgICAgICAgaWYgKHR5cGVvZiBtYWluLmVuc3VyZUJyaWRnZSA9PT0gJ2Z1bmN0aW9uJykge1xuICAgICAgICAgICAgbWFpbi5lbnN1cmVCcmlkZ2UoKTtcbiAgICAgICAgfVxuICAgIH0gY2F0Y2ggKGUpIHtcbiAgICAgICAgbG9nKCdwYW5lbC1icmlkZ2UnLCB7IGVycm9yOiBTdHJpbmcoZSkgfSwgJ3dhcm4nKTtcbiAgICB9XG4gICAgcmV0dXJuIG1haW47XG59XG5cbi8qKlxuICog5qGl6Ieq5oSI77yaXG4gKiDmoaXmraPluLjlupTor6Xot5HlnKjmianlsZXkuLvov5vnqIvph4zvvIjnlJ/lkb3lkajmnJ8gPSDnvJbovpHlmajvvInjgIJcbiAqIOWmguaenOaJqeWxleS4u+i/m+eoi+i/mOayoemHjei9ve+8jOerr+WPo+aWh+S7tumHjOeahCBidWlsZCDkvJrmr5TlvZPliY3ku6PnoIHml6fvvIxcbiAqIOi/meaXtuWcqOmdouadv+i/m+eoi+WGheS4tOaXtui1t+S4gOS4quaWsOahpe+8iOW4piBvcGVyYXRpb25zIOeDreWKoOi9ve+8ie+8jOiuqSBNQ1Ag56uL5Yi75Y+v55So44CCXG4gKiDku6Pku7fvvJrpnaLmnb/lhbPmjonmoaXlsLHmlq3vvIzmiYDku6XkvJrmj5DnpLrnlKjmiLfljrvph43ovb3mianlsZXjgIJcbiAqL1xuZnVuY3Rpb24gZW5zdXJlRnJlc2hCcmlkZ2UoZWxlbWVudHM6IFBhbmVsRWxlbWVudHMpOiB2b2lkIHtcbiAgICBjb25zdCBmaWxlID0gam9pbihnZXRMb2dEaXIoKSwgJ2JyaWRnZS5qc29uJyk7XG4gICAgbGV0IHN0YWxlID0gdHJ1ZTtcbiAgICBsZXQgY3VycmVudCA9ICcnO1xuICAgIHRyeSB7XG4gICAgICAgIGlmIChleGlzdHNTeW5jKGZpbGUpKSB7XG4gICAgICAgICAgICBjb25zdCBwYXJzZWQgPSBKU09OLnBhcnNlKHJlYWRGaWxlU3luYyhmaWxlLCAndXRmOCcpKTtcbiAgICAgICAgICAgIGN1cnJlbnQgPSBwYXJzZWQuYnVpbGQgfHwgJyc7XG4gICAgICAgICAgICBzdGFsZSA9IGN1cnJlbnQgIT09IE1BSU5fQlVJTEQ7XG4gICAgICAgIH1cbiAgICB9IGNhdGNoIChlKSB7XG4gICAgICAgIHN0YWxlID0gdHJ1ZTtcbiAgICB9XG5cbiAgICBpZiAoIXN0YWxlKSB7XG4gICAgICAgIGxvZygncGFuZWwtYnJpZGdlJywgeyBzdGF0dXM6ICfkuLvov5vnqIvmoaXkuLrmnIDmlrAnLCBidWlsZDogY3VycmVudCB9KTtcbiAgICAgICAgcmV0dXJuO1xuICAgIH1cblxuICAgIHRyeSB7XG4gICAgICAgIGNvbnN0IGJyaWRnZSA9IGxvYWREaXN0TW9kdWxlRnJlc2goam9pbihESVNUX0RJUiwgJ2JyaWRnZS5qcycpKTtcbiAgICAgICAgYnJpZGdlLnN0YXJ0QnJpZGdlKCk7XG4gICAgICAgIGNvbnN0IGluZm8gPSBicmlkZ2UuZ2V0QnJpZGdlID8gYnJpZGdlLmdldEJyaWRnZSgpIDogbnVsbDtcbiAgICAgICAgbG9nKCdwYW5lbC1icmlkZ2UnLCB7IHN0YXR1czogJ+W3suS4tOaXtuWQr+WKqOaWsOahpScsIHBvcnQ6IGluZm8gJiYgaW5mby5wb3J0LCBidWlsZDogTUFJTl9CVUlMRCB9KTtcbiAgICAgICAgc2hvd0hpbnQoZWxlbWVudHMsXG4gICAgICAgICAgICAn5omp5bGV5Li76L+b56iL5bCa5pyq6YeN6L2977yI5qGl5piv5pen54mIICcgKyAoY3VycmVudCB8fCAn5pegJykgKyAn77yJ44CCJyArXG4gICAgICAgICAgICAn5bey5Zyo6Z2i5p2/6L+b56iL5YaF5Li05pe25ZCv5Yqo5paw5qGl77yMTUNQIOeOsOWcqOWwseiDveeUqO+8mycgK1xuICAgICAgICAgICAgJ+S9humdouadv+S4gOWFs+ahpeWwseaWreKAlOKAlOimgemVv+acn+WPr+eUqO+8jOivt+eCueOAjOmHjei9veaJqeWxleOAjeaIluWcqOOAjOW8gOWPkeiAhSDihpIg5omp5bGV566h55CG5Zmo44CN6YeM5YGc55SoL+WQr+eUqCBjb2Nvcy1tY3DjgIInKTtcbiAgICB9IGNhdGNoIChlOiBhbnkpIHtcbiAgICAgICAgbG9nKCdwYW5lbC1icmlkZ2UnLCB7IGVycm9yOiBlICYmIGUubWVzc2FnZSA/IGUubWVzc2FnZSA6IFN0cmluZyhlKSB9LCAnZXJyb3InKTtcbiAgICAgICAgc2hvd0hpbnQoZWxlbWVudHMsICfkuLTml7bmoaXlkK/liqjlpLHotKXvvJonICsgKGUgJiYgZS5tZXNzYWdlID8gZS5tZXNzYWdlIDogU3RyaW5nKGUpKSk7XG4gICAgfVxufVxuXG4vKiog5raI5oGv5ZCNIC0+IOebtOi/nuaooeW8j+S4i+eahCBtZXRob2RzIOaWueazleWQjSAqL1xuY29uc3QgRElSRUNUX01FVEhPRF9NQVA6IHsgW2tleTogc3RyaW5nXTogc3RyaW5nIH0gPSB7XG4gICAgJ21jcC1zdGFydCc6ICdtY3BTdGFydCcsXG4gICAgJ21jcC1zdG9wJzogJ21jcFN0b3AnLFxuICAgICdtY3Atc3RhdHVzJzogJ21jcFN0YXR1cycsXG4gICAgJ2NoZWNrLXVwZGF0ZSc6ICdjaGVja1VwZGF0ZScsXG4gICAgJ2FwcGx5LXVwZGF0ZSc6ICdhcHBseVVwZGF0ZScsXG59O1xuXG4vKiog6LCD55So5omp5bGV5Li76L+b56iL55qE5pa55rOV77yM5raI5oGv6YCa6YGT5LiN6YCa5pe26Ieq5Yqo5YWc5bqV55u06L+eICovXG5hc3luYyBmdW5jdGlvbiBjYWxsTWNwTWV0aG9kKG1ldGhvZDogc3RyaW5nLCBhcmdzPzogYW55KTogUHJvbWlzZTxhbnk+IHtcbiAgICB0cnkge1xuICAgICAgICByZXR1cm4gYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChFWFRFTlNJT05fTkFNRSwgbWV0aG9kLCBhcmdzKTtcbiAgICB9IGNhdGNoIChlOiBhbnkpIHtcbiAgICAgICAgY29uc3QgbWVzc2FnZSA9IGUgJiYgZS5tZXNzYWdlID8gZS5tZXNzYWdlIDogU3RyaW5nKGUpO1xuICAgICAgICBpZiAoIS9kb2VzIG5vdCBleGlzdC9pLnRlc3QobWVzc2FnZSkpIHRocm93IGU7XG4gICAgICAgIGNvbnN0IG1haW4gPSBsb2FkTWFpbkZyZXNoKCk7XG4gICAgICAgIGNvbnN0IGZuID0gbWFpbiAmJiBtYWluLm1ldGhvZHMgJiYgbWFpbi5tZXRob2RzW0RJUkVDVF9NRVRIT0RfTUFQW21ldGhvZF1dO1xuICAgICAgICBpZiAodHlwZW9mIGZuICE9PSAnZnVuY3Rpb24nKSB7XG4gICAgICAgICAgICB0aHJvdyBuZXcgRXJyb3IoYOebtOi/nuaooeW8j+aJvuS4jeWIsOaWueazlSAke0RJUkVDVF9NRVRIT0RfTUFQW21ldGhvZF1977yI5omp5bGV5Li76L+b56iL5bCa5pyq6YeN6L2977yJYCk7XG4gICAgICAgIH1cbiAgICAgICAgcmV0dXJuIGZuKGFyZ3MpO1xuICAgIH1cbn1cblxuLyoqIOaKiiBtY3Atc3RhdHVzIOeahOi/lOWbnua4suafk+WIsCBNQ1AgU2VydmVyIOWNoeeJhyAqL1xuZnVuY3Rpb24gcmVuZGVyTWNwU3RhdGUoZWxlbWVudHM6IFBhbmVsRWxlbWVudHMsIHN0YXRlOiBhbnkpOiB2b2lkIHtcbiAgICBjb25zdCBkb3QgPSBlbGVtZW50cy5tY3BEb3Q7XG4gICAgY29uc3QgdGV4dCA9IGVsZW1lbnRzLm1jcFN0YXR1c1RleHQ7XG4gICAgY29uc3QgYnRuU3RhcnQgPSBlbGVtZW50cy5idG5NY3BTdGFydCBhcyBIVE1MQnV0dG9uRWxlbWVudCB8IG51bGw7XG4gICAgY29uc3QgYnRuU3RvcCA9IGVsZW1lbnRzLmJ0bk1jcFN0b3AgYXMgSFRNTEJ1dHRvbkVsZW1lbnQgfCBudWxsO1xuICAgIGNvbnN0IGlucHV0ID0gZWxlbWVudHMuaW5wdXRNY3BQb3J0IGFzIEhUTUxJbnB1dEVsZW1lbnQgfCBudWxsO1xuICAgIGlmICghZG90IHx8ICF0ZXh0KSByZXR1cm47XG5cbiAgICBpZiAoc3RhdGUgJiYgc3RhdGUucnVubmluZykge1xuICAgICAgICBkb3QuY2xhc3NOYW1lID0gJ3N0YXR1cy1kb3QgcnVubmluZyc7XG4gICAgICAgIGNvbnN0IHBhcnRzID0gW2Dov5DooYzkuK0gwrcgJHtzdGF0ZS51cmx9YF07XG4gICAgICAgIGlmIChzdGF0ZS5waWQpIHBhcnRzLnB1c2goYHBpZCAke3N0YXRlLnBpZH1gKTtcbiAgICAgICAgaWYgKHN0YXRlLm93bmVkID09PSBmYWxzZSkgcGFydHMucHVzaCgn5aSW6YOo5a6e5L6LJyk7XG4gICAgICAgIGlmIChzdGF0ZS5lbmRwb2ludEFsaXZlID09PSBmYWxzZSkgcGFydHMucHVzaCgn56uv54K55peg5ZON5bqUJyk7XG4gICAgICAgIHRleHQudGV4dENvbnRlbnQgPSBwYXJ0cy5qb2luKCcgwrcgJyk7XG4gICAgICAgIGlmIChidG5TdGFydCkgYnRuU3RhcnQuZGlzYWJsZWQgPSB0cnVlO1xuICAgICAgICBpZiAoYnRuU3RvcCkgYnRuU3RvcC5kaXNhYmxlZCA9IGZhbHNlO1xuICAgIH0gZWxzZSB7XG4gICAgICAgIGRvdC5jbGFzc05hbWUgPSAnc3RhdHVzLWRvdCBzdG9wcGVkJztcbiAgICAgICAgaWYgKHN0YXRlICYmIHN0YXRlLmxhc3RFeGl0KSB7XG4gICAgICAgICAgICBjb25zdCBleGl0ID0gc3RhdGUubGFzdEV4aXQ7XG4gICAgICAgICAgICB0ZXh0LnRleHRDb250ZW50ID0gYOacquWQr+WKqO+8iOS4iuasoemAgOWHuiBjb2RlPSR7ZXhpdC5jb2RlID09PSBudWxsID8gJ+acquefpScgOiBleGl0LmNvZGV9YFxuICAgICAgICAgICAgICAgICsgYCR7ZXhpdC5zaWduYWwgPyBgIHNpZ25hbD0ke2V4aXQuc2lnbmFsfWAgOiAnJ33vvIlgO1xuICAgICAgICB9IGVsc2Uge1xuICAgICAgICAgICAgdGV4dC50ZXh0Q29udGVudCA9ICfmnKrlkK/liqgnO1xuICAgICAgICB9XG4gICAgICAgIGlmIChidG5TdGFydCkgYnRuU3RhcnQuZGlzYWJsZWQgPSBmYWxzZTtcbiAgICAgICAgaWYgKGJ0blN0b3ApIGJ0blN0b3AuZGlzYWJsZWQgPSB0cnVlO1xuICAgIH1cblxuICAgIC8vIOerr+WPo+i+k+WFpeahhu+8mueUqOaIt+ayoeaUuei/h+WwseeUqOKAnOS4iuasoeS9v+eUqOeahOerr+WPo+KAneS9nOS4uum7mOiupOWAvFxuICAgIGlmIChpbnB1dCAmJiAhaW5wdXQuZGF0YXNldC50b3VjaGVkICYmIHN0YXRlICYmIHN0YXRlLmxhc3RQb3J0KSB7XG4gICAgICAgIGlucHV0LnZhbHVlID0gU3RyaW5nKHN0YXRlLmxhc3RQb3J0KTtcbiAgICB9XG4gICAgaWYgKHN0YXRlICYmIHN0YXRlLm5vdGljZSkge1xuICAgICAgICBzaG93SGludChlbGVtZW50cywgU3RyaW5nKHN0YXRlLm5vdGljZSkpO1xuICAgIH1cbn1cblxuLyoqIOaLieWPluW5tua4suafkyBNQ1AgU2VydmVyIOeKtuaAgSAqL1xuYXN5bmMgZnVuY3Rpb24gcmVmcmVzaE1jcFN0YXR1cyhlbGVtZW50czogUGFuZWxFbGVtZW50cyk6IFByb21pc2U8dm9pZD4ge1xuICAgIHRyeSB7XG4gICAgICAgIGNvbnN0IHN0YXRlID0gYXdhaXQgY2FsbE1jcE1ldGhvZCgnbWNwLXN0YXR1cycpO1xuICAgICAgICByZW5kZXJNY3BTdGF0ZShlbGVtZW50cywgc3RhdGUpO1xuICAgIH0gY2F0Y2ggKGU6IGFueSkge1xuICAgICAgICBjb25zdCB0ZXh0ID0gZWxlbWVudHMubWNwU3RhdHVzVGV4dDtcbiAgICAgICAgaWYgKHRleHQpIHRleHQudGV4dENvbnRlbnQgPSBg54q25oCB6I635Y+W5aSx6LSl77yaJHtlICYmIGUubWVzc2FnZSA/IGUubWVzc2FnZSA6IFN0cmluZyhlKX1gO1xuICAgIH1cbn1cblxuLyoqIOaKiiBjaGVjay11cGRhdGUg55qE6L+U5Zue5riy5p+T5Yiw44CM54mI5pys5LiO5pu05paw44CN5Yy65Z2XICovXG5mdW5jdGlvbiByZW5kZXJVcGRhdGVTdGF0ZShlbGVtZW50czogUGFuZWxFbGVtZW50cywgcmVzdWx0OiBhbnkpOiB2b2lkIHtcbiAgICBjb25zdCB0ZXh0ID0gZWxlbWVudHMudXBkYXRlU3RhdHVzVGV4dDtcbiAgICBjb25zdCBiYWRnZSA9IGVsZW1lbnRzLnVwZGF0ZUJhZGdlO1xuICAgIGNvbnN0IHRpcCA9IGVsZW1lbnRzLnVwZGF0ZVRpcDtcbiAgICBjb25zdCBidG5BcHBseSA9IGVsZW1lbnRzLmJ0bkFwcGx5VXBkYXRlIGFzIEhUTUxCdXR0b25FbGVtZW50IHwgbnVsbDtcbiAgICBpZiAoIXRleHQgfHwgIWJhZGdlIHx8ICF0aXApIHJldHVybjtcbiAgICBjb25zdCBjdXJyZW50ID0gcmVzdWx0Py5jdXJyZW50ID8gJ+W9k+WJjSB2JyArIHJlc3VsdC5jdXJyZW50IDogJ+eJiOacrOacquefpSc7XG4gICAgdGV4dC50ZXh0Q29udGVudCA9IGN1cnJlbnQ7XG4gICAgaWYgKGJ0bkFwcGx5KSBidG5BcHBseS5kaXNhYmxlZCA9IHRydWU7XG4gICAgaWYgKHJlc3VsdD8ubG9jYWxPbmx5KSB7XG4gICAgICAgIGJhZGdlLmRhdGFzZXQuc3RhdGUgPSAnbG9jYWwnO1xuICAgICAgICBiYWRnZS50ZXh0Q29udGVudCA9ICfmnKzlnLDniYgnO1xuICAgICAgICB0aXAudGV4dENvbnRlbnQgPSAn5pyq5ZCv55So5Zyo57q/5qOA5p+l77yM6K+35L2/55So5pys5Zyw5a6J6KOF5YyF5Y2H57qn44CCJztcbiAgICB9IGVsc2UgaWYgKHJlc3VsdD8ub2spIHtcbiAgICAgICAgYmFkZ2UuZGF0YXNldC5zdGF0ZSA9IHJlc3VsdC5oYXNVcGRhdGUgPyAnYXZhaWxhYmxlJyA6ICdjdXJyZW50JztcbiAgICAgICAgYmFkZ2UudGV4dENvbnRlbnQgPSByZXN1bHQuaGFzVXBkYXRlID8gJ+acieabtOaWsCcgOiAn5bey5piv5pyA5pawJztcbiAgICAgICAgaWYgKHJlc3VsdC5oYXNVcGRhdGUpIHtcbiAgICAgICAgICAgIHRleHQudGV4dENvbnRlbnQgPSBjdXJyZW50ICsgJyDihpIg5paw54mIIHYnICsgcmVzdWx0LmxhdGVzdDtcbiAgICAgICAgICAgIGlmIChidG5BcHBseSkgYnRuQXBwbHkuZGlzYWJsZWQgPSBmYWxzZTtcbiAgICAgICAgfVxuICAgICAgICB0aXAudGV4dENvbnRlbnQgPSAocmVzdWx0LmNhY2hlZCA/ICfnu5PmnpznvJPlrZjkuo4gMSDlsI/ml7blhoXjgIInIDogJycpICtcbiAgICAgICAgICAgIChyZXN1bHQuaGFzVXBkYXRlID8gJ+abtOaWsOS8muWBnOatoiBNQ1Ag5pyN5Yqh5bm26YeN6L295omp5bGV77yM5a6M5oiQ5ZCO6K+36YeN5paw5ZCv5Yqo5pyN5Yqh44CCJyA6ICfngrnlh7vjgIzmo4Dmn6Xmm7TmlrDjgI3lj6/nq4vljbPliLfmlrDjgIInKTtcbiAgICB9IGVsc2Uge1xuICAgICAgICBiYWRnZS5kYXRhc2V0LnN0YXRlID0gJ2Vycm9yJztcbiAgICAgICAgYmFkZ2UudGV4dENvbnRlbnQgPSAn5qOA5p+l5aSx6LSlJztcbiAgICAgICAgdGlwLnRleHRDb250ZW50ID0gcmVzdWx0Py5lcnJvciB8fCAn6K+356iN5ZCO6YeN6K+V44CCJztcbiAgICB9XG59XG5cbi8qKiDor7fmsYLmo4Dmn6Xmm7TmlrDlubbliLfmlrDjgIzniYjmnKzkuI7mm7TmlrDjgI3ljLrlnZfvvJtmb3JjZT10cnVlIOi3s+i/h+e8k+WtmOW8uuWItuiBlOe9kSAqL1xuYXN5bmMgZnVuY3Rpb24gcmVmcmVzaFVwZGF0ZVN0YXRlKGVsZW1lbnRzOiBQYW5lbEVsZW1lbnRzLCBmb3JjZTogYm9vbGVhbik6IFByb21pc2U8dm9pZD4ge1xuICAgIGNvbnN0IGJ0bkNoZWNrID0gZWxlbWVudHMuYnRuQ2hlY2tVcGRhdGUgYXMgSFRNTEJ1dHRvbkVsZW1lbnQgfCBudWxsO1xuICAgIGNvbnN0IGJ0bkFwcGx5ID0gZWxlbWVudHMuYnRuQXBwbHlVcGRhdGUgYXMgSFRNTEJ1dHRvbkVsZW1lbnQgfCBudWxsO1xuICAgIGlmIChidG5BcHBseSkgYnRuQXBwbHkuZGlzYWJsZWQgPSB0cnVlO1xuICAgIGlmIChlbGVtZW50cy51cGRhdGVCYWRnZSkge1xuICAgICAgICBlbGVtZW50cy51cGRhdGVCYWRnZS5kYXRhc2V0LnN0YXRlID0gJ2NoZWNraW5nJztcbiAgICAgICAgZWxlbWVudHMudXBkYXRlQmFkZ2UudGV4dENvbnRlbnQgPSAn5qOA5p+l5Lit4oCmJztcbiAgICB9XG4gICAgaWYgKGJ0bkNoZWNrKSBidG5DaGVjay5kaXNhYmxlZCA9IHRydWU7XG4gICAgdHJ5IHtcbiAgICAgICAgY29uc3QgcmVzdWx0ID0gYXdhaXQgY2FsbE1jcE1ldGhvZCgnY2hlY2stdXBkYXRlJywgeyBmb3JjZSB9KTtcbiAgICAgICAgcmVuZGVyVXBkYXRlU3RhdGUoZWxlbWVudHMsIHJlc3VsdCk7XG4gICAgICAgIGlmICghcmVzdWx0IHx8ICFyZXN1bHQub2spIHtcbiAgICAgICAgICAgIGNvbnN0IG1lc3NhZ2UgPSByZXN1bHQgJiYgcmVzdWx0LmVycm9yID8gcmVzdWx0LmVycm9yIDogJ+acquefpemUmeivryc7XG4gICAgICAgICAgICBsb2coJ3BhbmVsLXVwZGF0ZS1jaGVjaycsIHsgZXJyb3I6IG1lc3NhZ2UgfSwgJ3dhcm4nKTtcbiAgICAgICAgICAgIGlmIChmb3JjZSkgc2hvd0hpbnQoZWxlbWVudHMsIGDmo4Dmn6Xmm7TmlrDlpLHotKXvvJoke21lc3NhZ2V9YCk7XG4gICAgICAgIH1cbiAgICB9IGNhdGNoIChlOiBhbnkpIHtcbiAgICAgICAgcmVuZGVyVXBkYXRlU3RhdGUoZWxlbWVudHMsIG51bGwpO1xuICAgICAgICBpZiAoZm9yY2UpIHNob3dIaW50KGVsZW1lbnRzLCBg5qOA5p+l5pu05paw5aSx6LSl77yaJHtlICYmIGUubWVzc2FnZSA/IGUubWVzc2FnZSA6IFN0cmluZyhlKX1gKTtcbiAgICB9IGZpbmFsbHkge1xuICAgICAgICBpZiAoYnRuQ2hlY2spIGJ0bkNoZWNrLmRpc2FibGVkID0gZmFsc2U7XG4gICAgfVxufVxuXG4vKiog6YeN6L295omp5bGV77ya6IO95ou/5YiwIEVkaXRvci5QYWNrYWdlIOWwseiHquWKqOWBmu+8jOaLv+S4jeWIsOWwsee7meWHuuS6uuW3peatpemqpCAqL1xuZnVuY3Rpb24gcmVsb2FkRXh0ZW5zaW9uKGVsZW1lbnRzOiBQYW5lbEVsZW1lbnRzKTogdm9pZCB7XG4gICAgY29uc3QgcGtnID0gKEVkaXRvciBhcyBhbnkpPy5QYWNrYWdlO1xuICAgIGxldCBwa2dQYXRoID0gJyc7XG4gICAgdHJ5IHtcbiAgICAgICAgcGtnUGF0aCA9IHBrZz8uZ2V0UGF0aD8uKEVYVEVOU0lPTl9OQU1FKSB8fCAnJztcbiAgICB9IGNhdGNoIChlKSB7XG4gICAgICAgIHBrZ1BhdGggPSAnJztcbiAgICB9XG4gICAgaWYgKCFwa2cgfHwgIXBrZ1BhdGgpIHtcbiAgICAgICAgc2hvd0hpbnQoZWxlbWVudHMsXG4gICAgICAgICAgICAn5b2T5YmN6Z2i5p2/5ou/5LiN5YiwIEVkaXRvci5QYWNrYWdl77yM5peg5rOV6Ieq5Yqo6YeN6L2944CC6K+35omL5Yqo5pON5L2c77yaJyArXG4gICAgICAgICAgICAn44CM5byA5Y+R6ICFIOKGkiDmianlsZXnrqHnkIblmajjgI3ihpIg5YGc55SoIGNvY29zLW1jcCDihpIg5YaN5ZCv55So77yb5oiW55u05o6l6YeN5ZCv57yW6L6R5Zmo44CCJyk7XG4gICAgICAgIHJldHVybjtcbiAgICB9XG4gICAgbG9nKCdwYW5lbC1yZWxvYWQnLCB7IHBhdGg6IHBrZ1BhdGggfSk7XG4gICAgdHJ5IHtcbiAgICAgICAgcGtnLmRpc2FibGUocGtnUGF0aCk7XG4gICAgICAgIC8vIGRpc2FibGUg5Lya5oqK5omp5bGV5Li76L+b56iL5bmy5o6J77yMZW5hYmxlIOi1sOeahOaYr+e8lui+keWZqOS4u+i/m+eoi+eahOa2iOaBr+mYn+WIl1xuICAgICAgICBwa2cuZW5hYmxlKHBrZ1BhdGgpO1xuICAgICAgICBzaG93SGludChlbGVtZW50cywgYOW3sumHjei9veaJqeWxlSAke3BrZ1BhdGh944CC6Iul6Z2i5p2/6KKr5YWz6Zet77yM6K+36YeN5paw5omT5byA44CMQ29jb3MgTUNQIOaOp+WItuWPsOOAjeOAgmApO1xuICAgIH0gY2F0Y2ggKGU6IGFueSkge1xuICAgICAgICBzaG93SGludChlbGVtZW50cywgYOmHjei9veWksei0pe+8miR7ZSAmJiBlLm1lc3NhZ2UgPyBlLm1lc3NhZ2UgOiBTdHJpbmcoZSl9YCk7XG4gICAgfVxufVxuXG5tb2R1bGUuZXhwb3J0cyA9IEVkaXRvci5QYW5lbC5kZWZpbmUoe1xuICAgIGxpc3RlbmVyczoge1xuICAgICAgICBzaG93KCkge1xuICAgICAgICAgICAgY29uc29sZS5sb2coJ1tjb2Nvcy1tY3BdIOmdouadv+W3suaYvuekuicpO1xuICAgICAgICB9LFxuICAgICAgICBoaWRlKCkge1xuICAgICAgICAgICAgY29uc29sZS5sb2coJ1tjb2Nvcy1tY3BdIOmdouadv+W3sumakOiXjycpO1xuICAgICAgICB9LFxuICAgIH0sXG4gICAgdGVtcGxhdGU6IHJlYWRGaWxlU3luYyhqb2luKF9fZGlybmFtZSwgJy4uLy4uLy4uL3N0YXRpYy90ZW1wbGF0ZS9kZWZhdWx0L2luZGV4Lmh0bWwnKSwgJ3V0Zi04JyksXG4gICAgc3R5bGU6IHJlYWRGaWxlU3luYyhqb2luKF9fZGlybmFtZSwgJy4uLy4uLy4uL3N0YXRpYy9zdHlsZS9kZWZhdWx0L2luZGV4LmNzcycpLCAndXRmLTgnKSxcbiAgICAkOiB7XG4gICAgICAgIGFwcDogJyNhcHAnLFxuICAgICAgICBoaW50OiAnI2hpbnQnLFxuICAgICAgICBtY3BEb3Q6ICcjbWNwLWRvdCcsXG4gICAgICAgIG1jcFN0YXR1c1RleHQ6ICcjbWNwLXN0YXR1cy10ZXh0JyxcbiAgICAgICAgYnRuTWNwU3RhcnQ6ICcjYnRuLW1jcC1zdGFydCcsXG4gICAgICAgIGJ0bk1jcFN0b3A6ICcjYnRuLW1jcC1zdG9wJyxcbiAgICAgICAgaW5wdXRNY3BQb3J0OiAnI2lucHV0LW1jcC1wb3J0JyxcbiAgICAgICAgdXBkYXRlU3RhdHVzVGV4dDogJyN1cGRhdGUtc3RhdHVzLXRleHQnLFxuICAgICAgICB1cGRhdGVCYWRnZTogJyN1cGRhdGUtYmFkZ2UnLFxuICAgICAgICB1cGRhdGVUaXA6ICcjdXBkYXRlLXRpcCcsXG4gICAgICAgIGJ0bkNoZWNrVXBkYXRlOiAnI2J0bi1jaGVjay11cGRhdGUnLFxuICAgICAgICBidG5BcHBseVVwZGF0ZTogJyNidG4tYXBwbHktdXBkYXRlJyxcbiAgICAgICAgYnRuUmVsb2FkOiAnI2J0bi1yZWxvYWQnLFxuICAgICAgICBwcmVzZXRzOiAnI3ByZXNldHMnLFxuICAgIH0sXG4gICAgcmVhZHkoKSB7XG4gICAgICAgIGNvbnN0IGVsZW1lbnRzID0gdGhpcy4kIGFzIHVua25vd24gYXMgUGFuZWxFbGVtZW50cztcblxuICAgICAgICB0cnkge1xuICAgICAgICAgICAgbG9nKCdwYW5lbC1yZWFkeScsIHsgYnVpbGQ6IFBBTkVMX0JVSUxELCBkaXI6IGdldExvZ0RpcigpIH0pO1xuICAgICAgICB9IGNhdGNoIChlKSB7XG4gICAgICAgICAgICBjb25zb2xlLndhcm4oJ1tjb2Nvcy1tY3BdIOmdouadv+aXpeW/l+WIneWni+WMluWksei0pTonLCBlKTtcbiAgICAgICAgfVxuXG4gICAgICAgIC8vIC0tLS0gTUNQIFNlcnZlcu+8muerr+WPo+i+k+WFpSArIOWQr+WKqCAvIOWBnOatoiArIOi9ruivouWIt+aWsCAtLS0tXG4gICAgICAgIGNvbnN0IG1jcFBvcnRJbnB1dCA9IGVsZW1lbnRzLmlucHV0TWNwUG9ydCBhcyBIVE1MSW5wdXRFbGVtZW50IHwgbnVsbDtcbiAgICAgICAgaWYgKG1jcFBvcnRJbnB1dCkge1xuICAgICAgICAgICAgLy8g55So5oi35omL5Yqo5pS56L+H56uv5Y+j5ZCO77yM5LiN5YaN6KKr4oCc5LiK5qyh5L2/55So55qE56uv5Y+j4oCd6KaG55uWXG4gICAgICAgICAgICBtY3BQb3J0SW5wdXQuYWRkRXZlbnRMaXN0ZW5lcignaW5wdXQnLCAoKSA9PiB7XG4gICAgICAgICAgICAgICAgbWNwUG9ydElucHV0LmRhdGFzZXQudG91Y2hlZCA9ICcxJztcbiAgICAgICAgICAgIH0pO1xuICAgICAgICB9XG5cbiAgICAgICAgY29uc3QgbWNwU3RhcnRCdXR0b24gPSBlbGVtZW50cy5idG5NY3BTdGFydDtcbiAgICAgICAgaWYgKG1jcFN0YXJ0QnV0dG9uKSB7XG4gICAgICAgICAgICBtY3BTdGFydEJ1dHRvbi5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgICAgICAgICAgICBjb25zdCBwb3J0ID0gcGFyc2VJbnQoKG1jcFBvcnRJbnB1dCAmJiBtY3BQb3J0SW5wdXQudmFsdWUpIHx8ICczMDAyJywgMTApIHx8IDMwMDI7XG4gICAgICAgICAgICAgICAgdm9pZCBjYWxsTWNwTWV0aG9kKCdtY3Atc3RhcnQnLCB7IHBvcnQgfSkudGhlbigocmVzdWx0OiBhbnkpID0+IHtcbiAgICAgICAgICAgICAgICAgICAgaWYgKHJlc3VsdCAmJiByZXN1bHQuc3RhdGUpIHJlbmRlck1jcFN0YXRlKGVsZW1lbnRzLCByZXN1bHQuc3RhdGUpO1xuICAgICAgICAgICAgICAgICAgICBpZiAocmVzdWx0ICYmICFyZXN1bHQub2sgJiYgcmVzdWx0LmVycm9yKSBzaG93SGludChlbGVtZW50cywgYOWQr+WKqOWksei0pe+8miR7cmVzdWx0LmVycm9yfWApO1xuICAgICAgICAgICAgICAgIH0pLmNhdGNoKChlOiBhbnkpID0+IHtcbiAgICAgICAgICAgICAgICAgICAgc2hvd0hpbnQoZWxlbWVudHMsIGDlkK/liqjlpLHotKXvvJoke2UgJiYgZS5tZXNzYWdlID8gZS5tZXNzYWdlIDogU3RyaW5nKGUpfWApO1xuICAgICAgICAgICAgICAgIH0pO1xuICAgICAgICAgICAgfSk7XG4gICAgICAgIH1cblxuICAgICAgICBjb25zdCBtY3BTdG9wQnV0dG9uID0gZWxlbWVudHMuYnRuTWNwU3RvcDtcbiAgICAgICAgaWYgKG1jcFN0b3BCdXR0b24pIHtcbiAgICAgICAgICAgIG1jcFN0b3BCdXR0b24uYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCAoKSA9PiB7XG4gICAgICAgICAgICAgICAgdm9pZCBjYWxsTWNwTWV0aG9kKCdtY3Atc3RvcCcsIHt9KS50aGVuKChyZXN1bHQ6IGFueSkgPT4ge1xuICAgICAgICAgICAgICAgICAgICBpZiAocmVzdWx0ICYmIHJlc3VsdC5zdGF0ZSkgcmVuZGVyTWNwU3RhdGUoZWxlbWVudHMsIHJlc3VsdC5zdGF0ZSk7XG4gICAgICAgICAgICAgICAgICAgIGlmIChyZXN1bHQgJiYgIXJlc3VsdC5vayAmJiByZXN1bHQuZXJyb3IpIHNob3dIaW50KGVsZW1lbnRzLCBg5YGc5q2i5aSx6LSl77yaJHtyZXN1bHQuZXJyb3J9YCk7XG4gICAgICAgICAgICAgICAgfSkuY2F0Y2goKGU6IGFueSkgPT4ge1xuICAgICAgICAgICAgICAgICAgICBzaG93SGludChlbGVtZW50cywgYOWBnOatouWksei0pe+8miR7ZSAmJiBlLm1lc3NhZ2UgPyBlLm1lc3NhZ2UgOiBTdHJpbmcoZSl9YCk7XG4gICAgICAgICAgICAgICAgfSk7XG4gICAgICAgICAgICB9KTtcbiAgICAgICAgfVxuXG4gICAgICAgIHZvaWQgcmVmcmVzaE1jcFN0YXR1cyhlbGVtZW50cyk7XG4gICAgICAgIGlmIChlbGVtZW50cy5wcmVzZXRzKSB7XG4gICAgICAgICAgICBwcmVzZXRzID0gbmV3IFByZXNldFBhbmVsKGVsZW1lbnRzLnByZXNldHMsIHJlcXVlc3RQcmVzZXQsIGNvbmZpcm1QcmVzZXRDaGFuZ2UpO1xuICAgICAgICAgICAgdm9pZCBwcmVzZXRzLnJlZnJlc2goKTtcbiAgICAgICAgfVxuICAgICAgICBtY3BUaW1lciA9IHNldEludGVydmFsKCgpID0+IHtcbiAgICAgICAgICAgIHZvaWQgcmVmcmVzaE1jcFN0YXR1cyhlbGVtZW50cyk7XG4gICAgICAgICAgICB2b2lkIHByZXNldHM/LnJlZnJlc2goKTtcbiAgICAgICAgfSwgMjUwMCk7XG5cbiAgICAgICAgLy8gLS0tLSDniYjmnKzkuI7mm7TmlrDvvJrmiZPlvIDpnaLmnb/oh6rliqjmo4Dmn6XvvIjotbDnvJPlrZjvvInvvIzmjInpkq7lj6/lvLrliLbliLfmlrAv5LiA6ZSu5pu05pawIC0tLS1cbiAgICAgICAgY29uc3QgYnRuQ2hlY2tVcGRhdGUgPSBlbGVtZW50cy5idG5DaGVja1VwZGF0ZSBhcyBIVE1MQnV0dG9uRWxlbWVudCB8IG51bGw7XG4gICAgICAgIGlmIChidG5DaGVja1VwZGF0ZSkge1xuICAgICAgICAgICAgYnRuQ2hlY2tVcGRhdGUuYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCAoKSA9PiB7XG4gICAgICAgICAgICAgICAgdm9pZCByZWZyZXNoVXBkYXRlU3RhdGUoZWxlbWVudHMsIHRydWUpO1xuICAgICAgICAgICAgfSk7XG4gICAgICAgIH1cblxuICAgICAgICBjb25zdCBidG5BcHBseVVwZGF0ZSA9IGVsZW1lbnRzLmJ0bkFwcGx5VXBkYXRlIGFzIEhUTUxCdXR0b25FbGVtZW50IHwgbnVsbDtcbiAgICAgICAgaWYgKGJ0bkFwcGx5VXBkYXRlKSB7XG4gICAgICAgICAgICBidG5BcHBseVVwZGF0ZS5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgICAgICAgICAgICBpZiAoYnRuQ2hlY2tVcGRhdGUpIGJ0bkNoZWNrVXBkYXRlLmRpc2FibGVkID0gdHJ1ZTtcbiAgICAgICAgICAgICAgICBidG5BcHBseVVwZGF0ZS5kaXNhYmxlZCA9IHRydWU7XG4gICAgICAgICAgICAgICAgaWYgKGVsZW1lbnRzLnVwZGF0ZUJhZGdlKSB7XG4gICAgICAgICAgICAgICAgICAgIGVsZW1lbnRzLnVwZGF0ZUJhZGdlLmRhdGFzZXQuc3RhdGUgPSAnaW5zdGFsbGluZyc7XG4gICAgICAgICAgICAgICAgICAgIGVsZW1lbnRzLnVwZGF0ZUJhZGdlLnRleHRDb250ZW50ID0gJ+abtOaWsOS4reKApic7XG4gICAgICAgICAgICAgICAgfVxuICAgICAgICAgICAgICAgIHZvaWQgY2FsbE1jcE1ldGhvZCgnYXBwbHktdXBkYXRlJykudGhlbigocmVzdWx0OiBhbnkpID0+IHtcbiAgICAgICAgICAgICAgICAgICAgaWYgKHJlc3VsdCAmJiByZXN1bHQub2spIHtcbiAgICAgICAgICAgICAgICAgICAgICAgIHJlbmRlclVwZGF0ZVN0YXRlKGVsZW1lbnRzLCB7IG9rOiB0cnVlLCBjdXJyZW50OiByZXN1bHQudG8sIGhhc1VwZGF0ZTogZmFsc2UgfSk7XG4gICAgICAgICAgICAgICAgICAgICAgICBzaG93SGludChlbGVtZW50cywgYOW3suabtOaWsOWIsCB2JHtyZXN1bHQudG9977yM5q2j5Zyo6YeN6L295omp5bGV4oCmJHtyZXN1bHQubm90aWNlIHx8ICcnfWApO1xuICAgICAgICAgICAgICAgICAgICAgICAgcmVsb2FkRXh0ZW5zaW9uKGVsZW1lbnRzKTtcbiAgICAgICAgICAgICAgICAgICAgfSBlbHNlIHtcbiAgICAgICAgICAgICAgICAgICAgICAgIHNob3dIaW50KGVsZW1lbnRzLCBg5pu05paw5aSx6LSl77yaJHtyZXN1bHQgJiYgcmVzdWx0LmVycm9yID8gcmVzdWx0LmVycm9yIDogJ+acquefpemUmeivryd9YCk7XG4gICAgICAgICAgICAgICAgICAgICAgICB2b2lkIHJlZnJlc2hVcGRhdGVTdGF0ZShlbGVtZW50cywgdHJ1ZSk7XG4gICAgICAgICAgICAgICAgICAgIH1cbiAgICAgICAgICAgICAgICB9KS5jYXRjaCgoZTogYW55KSA9PiB7XG4gICAgICAgICAgICAgICAgICAgIHNob3dIaW50KGVsZW1lbnRzLCBg5pu05paw5aSx6LSl77yaJHtlICYmIGUubWVzc2FnZSA/IGUubWVzc2FnZSA6IFN0cmluZyhlKX1gKTtcbiAgICAgICAgICAgICAgICAgICAgdm9pZCByZWZyZXNoVXBkYXRlU3RhdGUoZWxlbWVudHMsIHRydWUpO1xuICAgICAgICAgICAgICAgIH0pO1xuICAgICAgICAgICAgfSk7XG4gICAgICAgIH1cblxuICAgICAgICB2b2lkIHJlZnJlc2hVcGRhdGVTdGF0ZShlbGVtZW50cywgZmFsc2UpO1xuXG4gICAgICAgIC8vIC0tLS0g6YeN6L295omp5bGVIC0tLS1cbiAgICAgICAgY29uc3QgcmVsb2FkQnV0dG9uID0gZWxlbWVudHMuYnRuUmVsb2FkO1xuICAgICAgICBpZiAocmVsb2FkQnV0dG9uKSB7XG4gICAgICAgICAgICByZWxvYWRCdXR0b24uYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCBhc3luYyAoKSA9PiB7XG4gICAgICAgICAgICAgICAgaWYgKHByZXNldHMgJiYgIWF3YWl0IHByZXNldHMuY2FuRGlzY2FyZCgpKSByZXR1cm47XG4gICAgICAgICAgICAgICAgcHJlc2V0cz8uZGlzY2FyZCgpO1xuICAgICAgICAgICAgICAgIHJlbG9hZEV4dGVuc2lvbihlbGVtZW50cyk7XG4gICAgICAgICAgICB9KTtcbiAgICAgICAgfVxuXG4gICAgICAgIC8vIOahpeiHquaEiO+8muS4u+i/m+eoi+acqumHjei9veaXtuWcqOmdouadv+i/m+eoi+WGheS4tOaXtui1t+ahpe+8jOS/neivgSBNQ1Ag5Y+v55SoXG4gICAgICAgIGVuc3VyZUZyZXNoQnJpZGdlKGVsZW1lbnRzKTtcbiAgICB9LFxuICAgIGJlZm9yZUNsb3NlKCkge1xuICAgICAgICByZXR1cm4gcHJlc2V0cz8uY2FuRGlzY2FyZCgpO1xuICAgIH0sXG4gICAgY2xvc2UoKSB7XG4gICAgICAgIHByZXNldHM/LmRpc3Bvc2UoKTtcbiAgICAgICAgcHJlc2V0cyA9IHVuZGVmaW5lZDtcbiAgICAgICAgaWYgKG1jcFRpbWVyKSB7XG4gICAgICAgICAgICBjbGVhckludGVydmFsKG1jcFRpbWVyKTtcbiAgICAgICAgICAgIG1jcFRpbWVyID0gbnVsbDtcbiAgICAgICAgfVxuICAgIH0sXG59KTtcbiJdfQ==