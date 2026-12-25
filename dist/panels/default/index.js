"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const fs_extra_1 = require("fs-extra");
const path_1 = require("path");
const logger_1 = require("../../logger");
const build_info_1 = require("../../build-info");
/**
 * Cocos MCP 控制面板
 *
 * 面板不含业务逻辑，只提供四件事：
 *  1. 启动 / 停止 MCP Server（状态每 2.5 秒自动刷新）；
 *  2. 把设计规范写入项目根 AGENTS.md；
 *  3. 检查更新 / 一键更新（更新后自动重载扩展）；
 *  4. 重载扩展。
 *
 * 全部通过消息调用扩展主进程；消息通道不通（主进程尚未重载）时
 * 自动兜底直连最新的 dist/main.js，改完代码不重启编辑器也能用。
 */
const EXTENSION_NAME = 'cocos-mcp';
/** dist 目录：<扩展>/dist */
const DIST_DIR = (0, path_1.join)(__dirname, '..', '..');
/** MCP Server 状态轮询定时器 */
let mcpTimer = null;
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
    'agents-md-write': 'agentsMdWrite',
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
    const btnApply = elements.btnApplyUpdate;
    if (!text)
        return;
    if (result === null || result === void 0 ? void 0 : result.localOnly) {
        text.textContent = 'v' + result.current + ' · 本地定制版，使用本地安装包升级';
        if (btnApply)
            btnApply.disabled = true;
        return;
    }
    const suffix = result && result.cached ? '（1 小时内缓存）' : '';
    if (result && result.ok) {
        if (result.hasUpdate) {
            text.textContent = `当前 v${result.current} · 最新 v${result.latest}${suffix}，发现新版本！`;
            text.classList.add('update-available');
            if (btnApply)
                btnApply.disabled = false;
        }
        else {
            text.textContent = `当前 v${result.current} · 已是最新${suffix}`;
            text.classList.remove('update-available');
            if (btnApply)
                btnApply.disabled = true;
        }
    }
    else {
        text.classList.remove('update-available');
        const error = result && result.error ? `：${result.error}` : '';
        text.textContent = `当前 v${result && result.current ? result.current : '?'} · 检查失败${error}`;
        if (btnApply)
            btnApply.disabled = true;
    }
}
/** 请求检查更新并刷新「版本与更新」区块；force=true 跳过缓存强制联网 */
async function refreshUpdateState(elements, force) {
    const btnCheck = elements.btnCheckUpdate;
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
        btnAgentsMd: '#btn-agents-md',
        updateStatusText: '#update-status-text',
        btnCheckUpdate: '#btn-check-update',
        btnApplyUpdate: '#btn-apply-update',
        btnReload: '#btn-reload',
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
        mcpTimer = setInterval(() => {
            void refreshMcpStatus(elements);
        }, 2500);
        // ---- AGENTS.md 规范注入 ----
        const agentsMdButton = elements.btnAgentsMd;
        if (agentsMdButton) {
            agentsMdButton.addEventListener('click', () => {
                void callMcpMethod('agents-md-write').then((result) => {
                    if (result && result.ok) {
                        const actionText = result.action === 'created' ? '已创建' : result.action === 'updated' ? '已更新' : '已追加';
                        showHint(elements, `${actionText} ${result.file}（${result.bytes} 字节）。AI 助手下次会话会自动读取。`);
                    }
                    else {
                        showHint(elements, `写入失败：${result && result.error ? result.error : '未知错误'}`);
                    }
                }).catch((e) => {
                    showHint(elements, `写入失败：${e && e.message ? e.message : String(e)}`);
                });
            });
        }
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
                const statusText = elements.updateStatusText;
                if (statusText) {
                    statusText.classList.remove('update-available');
                    statusText.textContent = '正在更新：下载 → 解压 → 覆盖扩展目录…（可能需要几十秒）';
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
            reloadButton.addEventListener('click', () => {
                reloadExtension(elements);
            });
        }
        // 桥自愈：主进程未重载时在面板进程内临时起桥，保证 MCP 可用
        ensureFreshBridge(elements);
    },
    close() {
        if (mcpTimer) {
            clearInterval(mcpTimer);
            mcpTimer = null;
        }
    },
});
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoiaW5kZXguanMiLCJzb3VyY2VSb290IjoiIiwic291cmNlcyI6WyIuLi8uLi8uLi9zb3VyY2UvcGFuZWxzL2RlZmF1bHQvaW5kZXgudHMiXSwibmFtZXMiOltdLCJtYXBwaW5ncyI6Ijs7QUFBQSx1Q0FBb0Q7QUFDcEQsK0JBQTRCO0FBQzVCLHlDQUE4QztBQUM5QyxpREFBMkQ7QUFFM0Q7Ozs7Ozs7Ozs7O0dBV0c7QUFFSCxNQUFNLGNBQWMsR0FBRyxXQUFXLENBQUM7QUFFbkMsd0JBQXdCO0FBQ3hCLE1BQU0sUUFBUSxHQUFHLElBQUEsV0FBSSxFQUFDLFNBQVMsRUFBRSxJQUFJLEVBQUUsSUFBSSxDQUFDLENBQUM7QUFNN0MseUJBQXlCO0FBQ3pCLElBQUksUUFBUSxHQUFRLElBQUksQ0FBQztBQUV6QixvQkFBb0I7QUFDcEIsU0FBUyxRQUFRLENBQUMsUUFBdUIsRUFBRSxJQUFZO0lBQ25ELE1BQU0sSUFBSSxHQUFHLFFBQVEsQ0FBQyxJQUFJLENBQUM7SUFDM0IsSUFBSSxJQUFJLEVBQUUsQ0FBQztRQUNQLElBQUksQ0FBQyxXQUFXLEdBQUcsSUFBSSxDQUFDO1FBQ3hCLElBQUksQ0FBQyxLQUFLLENBQUMsT0FBTyxHQUFHLE9BQU8sQ0FBQztJQUNqQyxDQUFDO0lBQ0QsSUFBQSxZQUFHLEVBQUMsWUFBWSxFQUFFLEVBQUUsSUFBSSxFQUFFLENBQUMsQ0FBQztBQUNoQyxDQUFDO0FBRUQ7OztHQUdHO0FBQ0gsU0FBUyxtQkFBbUIsQ0FBQyxJQUFZO0lBQ3JDLE1BQU0sT0FBTyxHQUFHLElBQUEsV0FBSSxFQUFDLFNBQVMsQ0FBQyxDQUFDO0lBQ2hDLEtBQUssTUFBTSxHQUFHLElBQUksTUFBTSxDQUFDLElBQUksQ0FBQyxPQUFPLENBQUMsS0FBSyxDQUFDLEVBQUUsQ0FBQztRQUMzQyxJQUFJLEdBQUcsQ0FBQyxVQUFVLENBQUMsUUFBUSxDQUFDLElBQUksQ0FBQyxHQUFHLENBQUMsVUFBVSxDQUFDLE9BQU8sQ0FBQyxFQUFFLENBQUM7WUFDdkQsT0FBTyxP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QzdFLEtBQUssa0JBQWtCLENBQUMsUUFBUSxFQUFFLElBQUksQ0FBQyxDQUFDO29CQUM1QyxDQUFDO2dCQUNMLENBQUMsQ0FBQyxDQUFDLEtBQUssQ0FBQyxDQUFDLENBQU0sRUFBRSxFQUFFO29CQUNoQixRQUFRLENBQUMsUUFBUSxFQUFFLFFBQVEsQ0FBQyxJQUFJLENBQUMsQ0FBQyxPQUFPLENBQUMsQ0FBQyxDQUFDLENBQUMsQ0FBQyxPQUFPLENBQUMsQ0FBQyxDQUFDLE1BQU0sQ0FBQyxDQUFDLENBQUMsRUFBRSxDQUFDLENBQUM7b0JBQ3JFLEtBQUssa0JBQWtCLENBQUMsUUFBUSxFQUFFLElBQUksQ0FBQyxDQUFDO2dCQUM1QyxDQUFDLENBQUMsQ0FBQztZQUNQLENBQUMsQ0FBQyxDQUFDO1FBQ1AsQ0FBQztRQUVELEtBQUssa0JBQWtCLENBQUMsUUFBUSxFQUFFLEtBQUssQ0FBQyxDQUFDO1FBRXpDLGlCQUFpQjtRQUNqQixNQUFNLFlBQVksR0FBRyxRQUFRLENBQUMsU0FBUyxDQUFDO1FBQ3hDLElBQUksWUFBWSxFQUFFLENBQUM7WUFDZixZQUFZLENBQUMsZ0JBQWdCLENBQUMsT0FBTyxFQUFFLEdBQUcsRUFBRTtnQkFDeEMsZUFBZSxDQUFDLFFBQVEsQ0FBQyxDQUFDO1lBQzlCLENBQUMsQ0FBQyxDQUFDO1FBQ1AsQ0FBQztRQUVELGtDQUFrQztRQUNsQyxpQkFBaUIsQ0FBQyxRQUFRLENBQUMsQ0FBQztJQUNoQyxDQUFDO0lBQ0QsS0FBSztRQUNELElBQUksUUFBUSxFQUFFLENBQUM7WUFDWCxhQUFhLENBQUMsUUFBUSxDQUFDLENBQUM7WUFDeEIsUUFBUSxHQUFHLElBQUksQ0FBQztRQUNwQixDQUFDO0lBQ0wsQ0FBQztDQUNKLENBQUMsQ0FBQyIsInNvdXJjZXNDb250ZW50IjpbImltcG9ydCB7IHJlYWRGaWxlU3luYywgZXhpc3RzU3luYyB9IGZyb20gJ2ZzLWV4dHJhJztcbmltcG9ydCB7IGpvaW4gfSBmcm9tICdwYXRoJztcbmltcG9ydCB7IGxvZywgZ2V0TG9nRGlyIH0gZnJvbSAnLi4vLi4vbG9nZ2VyJztcbmltcG9ydCB7IE1BSU5fQlVJTEQsIFBBTkVMX0JVSUxEIH0gZnJvbSAnLi4vLi4vYnVpbGQtaW5mbyc7XG5cbi8qKlxuICogQ29jb3MgTUNQIOaOp+WItumdouadv1xuICpcbiAqIOmdouadv+S4jeWQq+S4muWKoemAu+i+ke+8jOWPquaPkOS+m+Wbm+S7tuS6i++8mlxuICogIDEuIOWQr+WKqCAvIOWBnOatoiBNQ1AgU2VydmVy77yI54q25oCB5q+PIDIuNSDnp5Loh6rliqjliLfmlrDvvInvvJtcbiAqICAyLiDmiororr7orqHop4TojIPlhpnlhaXpobnnm67moLkgQUdFTlRTLm1k77ybXG4gKiAgMy4g5qOA5p+l5pu05pawIC8g5LiA6ZSu5pu05paw77yI5pu05paw5ZCO6Ieq5Yqo6YeN6L295omp5bGV77yJ77ybXG4gKiAgNC4g6YeN6L295omp5bGV44CCXG4gKlxuICog5YWo6YOo6YCa6L+H5raI5oGv6LCD55So5omp5bGV5Li76L+b56iL77yb5raI5oGv6YCa6YGT5LiN6YCa77yI5Li76L+b56iL5bCa5pyq6YeN6L2977yJ5pe2XG4gKiDoh6rliqjlhZzlupXnm7Tov57mnIDmlrDnmoQgZGlzdC9tYWluLmpz77yM5pS55a6M5Luj56CB5LiN6YeN5ZCv57yW6L6R5Zmo5Lmf6IO955So44CCXG4gKi9cblxuY29uc3QgRVhURU5TSU9OX05BTUUgPSAnY29jb3MtbWNwJztcblxuLyoqIGRpc3Qg55uu5b2V77yaPOaJqeWxlT4vZGlzdCAqL1xuY29uc3QgRElTVF9ESVIgPSBqb2luKF9fZGlybmFtZSwgJy4uJywgJy4uJyk7XG5cbmludGVyZmFjZSBQYW5lbEVsZW1lbnRzIHtcbiAgICBba2V5OiBzdHJpbmddOiBIVE1MRWxlbWVudCB8IG51bGw7XG59XG5cbi8qKiBNQ1AgU2VydmVyIOeKtuaAgei9ruivouWumuaXtuWZqCAqL1xubGV0IG1jcFRpbWVyOiBhbnkgPSBudWxsO1xuXG4vKiog6aG26YOo5o+Q56S65p2h77yI5pON5L2c57uT5p6c5Y+N6aaI77yJICovXG5mdW5jdGlvbiBzaG93SGludChlbGVtZW50czogUGFuZWxFbGVtZW50cywgdGV4dDogc3RyaW5nKTogdm9pZCB7XG4gICAgY29uc3QgaGludCA9IGVsZW1lbnRzLmhpbnQ7XG4gICAgaWYgKGhpbnQpIHtcbiAgICAgICAgaGludC50ZXh0Q29udGVudCA9IHRleHQ7XG4gICAgICAgIGhpbnQuc3R5bGUuZGlzcGxheSA9ICdibG9jayc7XG4gICAgfVxuICAgIGxvZygncGFuZWwtaGludCcsIHsgdGV4dCB9KTtcbn1cblxuLyoqXG4gKiDliqDovb0gZGlzdCDkuIvmnIDmlrDnmoTmqKHlnZfvvIjmuIXmjonmqKHlnZfnvJPlrZjvvInjgIJcbiAqIOi/meagt+aJqeWxleS4u+i/m+eoi+i/mOayoemHjei9veaXtu+8jOmdouadv+S5n+iDveebtOi/nuacgOaWsOS7o+eggeOAglxuICovXG5mdW5jdGlvbiBsb2FkRGlzdE1vZHVsZUZyZXNoKGZpbGU6IHN0cmluZyk6IGFueSB7XG4gICAgY29uc3Qgc2VsZkRpciA9IGpvaW4oX19kaXJuYW1lKTtcbiAgICBmb3IgKGNvbnN0IGtleSBvZiBPYmplY3Qua2V5cyhyZXF1aXJlLmNhY2hlKSkge1xuICAgICAgICBpZiAoa2V5LnN0YXJ0c1dpdGgoRElTVF9ESVIpICYmICFrZXkuc3RhcnRzV2l0aChzZWxmRGlyKSkge1xuICAgICAgICAgICAgZGVsZXRlIHJlcXVpcmUuY2FjaGVba2V5XTtcbiAgICAgICAgfVxuICAgIH1cbiAgICByZXR1cm4gcmVxdWlyZShmaWxlKTtcbn1cblxuLyoqIOebtOi/nuaooeW8j++8muWKoOi9veacgOaWsOeahCBkaXN0L21haW4uanPvvIzlubbpobrmiYvmiormnKzlnLAgSFRUUCDmoaXmi4notbfmnaXvvIjluYLnrYnvvIkgKi9cbmZ1bmN0aW9uIGxvYWRNYWluRnJlc2goKTogYW55IHtcbiAgICBjb25zdCBtYWluID0gbG9hZERpc3RNb2R1bGVGcmVzaChqb2luKERJU1RfRElSLCAnbWFpbi5qcycpKTtcbiAgICB0cnkge1xuICAgICAgICBpZiAodHlwZW9mIG1haW4uZW5zdXJlQnJpZGdlID09PSAnZnVuY3Rpb24nKSB7XG4gICAgICAgICAgICBtYWluLmVuc3VyZUJyaWRnZSgpO1xuICAgICAgICB9XG4gICAgfSBjYXRjaCAoZSkge1xuICAgICAgICBsb2coJ3BhbmVsLWJyaWRnZScsIHsgZXJyb3I6IFN0cmluZyhlKSB9LCAnd2FybicpO1xuICAgIH1cbiAgICByZXR1cm4gbWFpbjtcbn1cblxuLyoqXG4gKiDmoaXoh6rmhIjvvJpcbiAqIOahpeato+W4uOW6lOivpei3keWcqOaJqeWxleS4u+i/m+eoi+mHjO+8iOeUn+WRveWRqOacnyA9IOe8lui+keWZqO+8ieOAglxuICog5aaC5p6c5omp5bGV5Li76L+b56iL6L+Y5rKh6YeN6L2977yM56uv5Y+j5paH5Lu26YeM55qEIGJ1aWxkIOS8muavlOW9k+WJjeS7o+eggeaXp++8jFxuICog6L+Z5pe25Zyo6Z2i5p2/6L+b56iL5YaF5Li05pe26LW35LiA5Liq5paw5qGl77yI5bimIG9wZXJhdGlvbnMg54Ot5Yqg6L2977yJ77yM6K6pIE1DUCDnq4vliLvlj6/nlKjjgIJcbiAqIOS7o+S7t++8mumdouadv+WFs+aOieahpeWwseaWre+8jOaJgOS7peS8muaPkOekuueUqOaIt+WOu+mHjei9veaJqeWxleOAglxuICovXG5mdW5jdGlvbiBlbnN1cmVGcmVzaEJyaWRnZShlbGVtZW50czogUGFuZWxFbGVtZW50cyk6IHZvaWQge1xuICAgIGNvbnN0IGZpbGUgPSBqb2luKGdldExvZ0RpcigpLCAnYnJpZGdlLmpzb24nKTtcbiAgICBsZXQgc3RhbGUgPSB0cnVlO1xuICAgIGxldCBjdXJyZW50ID0gJyc7XG4gICAgdHJ5IHtcbiAgICAgICAgaWYgKGV4aXN0c1N5bmMoZmlsZSkpIHtcbiAgICAgICAgICAgIGNvbnN0IHBhcnNlZCA9IEpTT04ucGFyc2UocmVhZEZpbGVTeW5jKGZpbGUsICd1dGY4JykpO1xuICAgICAgICAgICAgY3VycmVudCA9IHBhcnNlZC5idWlsZCB8fCAnJztcbiAgICAgICAgICAgIHN0YWxlID0gY3VycmVudCAhPT0gTUFJTl9CVUlMRDtcbiAgICAgICAgfVxuICAgIH0gY2F0Y2ggKGUpIHtcbiAgICAgICAgc3RhbGUgPSB0cnVlO1xuICAgIH1cblxuICAgIGlmICghc3RhbGUpIHtcbiAgICAgICAgbG9nKCdwYW5lbC1icmlkZ2UnLCB7IHN0YXR1czogJ+S4u+i/m+eoi+ahpeS4uuacgOaWsCcsIGJ1aWxkOiBjdXJyZW50IH0pO1xuICAgICAgICByZXR1cm47XG4gICAgfVxuXG4gICAgdHJ5IHtcbiAgICAgICAgY29uc3QgYnJpZGdlID0gbG9hZERpc3RNb2R1bGVGcmVzaChqb2luKERJU1RfRElSLCAnYnJpZGdlLmpzJykpO1xuICAgICAgICBicmlkZ2Uuc3RhcnRCcmlkZ2UoKTtcbiAgICAgICAgY29uc3QgaW5mbyA9IGJyaWRnZS5nZXRCcmlkZ2UgPyBicmlkZ2UuZ2V0QnJpZGdlKCkgOiBudWxsO1xuICAgICAgICBsb2coJ3BhbmVsLWJyaWRnZScsIHsgc3RhdHVzOiAn5bey5Li05pe25ZCv5Yqo5paw5qGlJywgcG9ydDogaW5mbyAmJiBpbmZvLnBvcnQsIGJ1aWxkOiBNQUlOX0JVSUxEIH0pO1xuICAgICAgICBzaG93SGludChlbGVtZW50cyxcbiAgICAgICAgICAgICfmianlsZXkuLvov5vnqIvlsJrmnKrph43ovb3vvIjmoaXmmK/ml6fniYggJyArIChjdXJyZW50IHx8ICfml6AnKSArICfvvInjgIInICtcbiAgICAgICAgICAgICflt7LlnKjpnaLmnb/ov5vnqIvlhoXkuLTml7blkK/liqjmlrDmoaXvvIxNQ1Ag546w5Zyo5bCx6IO955So77ybJyArXG4gICAgICAgICAgICAn5L2G6Z2i5p2/5LiA5YWz5qGl5bCx5pat4oCU4oCU6KaB6ZW/5pyf5Y+v55So77yM6K+354K544CM6YeN6L295omp5bGV44CN5oiW5Zyo44CM5byA5Y+R6ICFIOKGkiDmianlsZXnrqHnkIblmajjgI3ph4zlgZznlKgv5ZCv55SoIGNvY29zLW1jcOOAgicpO1xuICAgIH0gY2F0Y2ggKGU6IGFueSkge1xuICAgICAgICBsb2coJ3BhbmVsLWJyaWRnZScsIHsgZXJyb3I6IGUgJiYgZS5tZXNzYWdlID8gZS5tZXNzYWdlIDogU3RyaW5nKGUpIH0sICdlcnJvcicpO1xuICAgICAgICBzaG93SGludChlbGVtZW50cywgJ+S4tOaXtuahpeWQr+WKqOWksei0pe+8micgKyAoZSAmJiBlLm1lc3NhZ2UgPyBlLm1lc3NhZ2UgOiBTdHJpbmcoZSkpKTtcbiAgICB9XG59XG5cbi8qKiDmtojmga/lkI0gLT4g55u06L+e5qih5byP5LiL55qEIG1ldGhvZHMg5pa55rOV5ZCNICovXG5jb25zdCBESVJFQ1RfTUVUSE9EX01BUDogeyBba2V5OiBzdHJpbmddOiBzdHJpbmcgfSA9IHtcbiAgICAnbWNwLXN0YXJ0JzogJ21jcFN0YXJ0JyxcbiAgICAnbWNwLXN0b3AnOiAnbWNwU3RvcCcsXG4gICAgJ21jcC1zdGF0dXMnOiAnbWNwU3RhdHVzJyxcbiAgICAnYWdlbnRzLW1kLXdyaXRlJzogJ2FnZW50c01kV3JpdGUnLFxuICAgICdjaGVjay11cGRhdGUnOiAnY2hlY2tVcGRhdGUnLFxuICAgICdhcHBseS11cGRhdGUnOiAnYXBwbHlVcGRhdGUnLFxufTtcblxuLyoqIOiwg+eUqOaJqeWxleS4u+i/m+eoi+eahOaWueazle+8jOa2iOaBr+mAmumBk+S4jemAmuaXtuiHquWKqOWFnOW6leebtOi/niAqL1xuYXN5bmMgZnVuY3Rpb24gY2FsbE1jcE1ldGhvZChtZXRob2Q6IHN0cmluZywgYXJncz86IGFueSk6IFByb21pc2U8YW55PiB7XG4gICAgdHJ5IHtcbiAgICAgICAgcmV0dXJuIGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoRVhURU5TSU9OX05BTUUsIG1ldGhvZCwgYXJncyk7XG4gICAgfSBjYXRjaCAoZTogYW55KSB7XG4gICAgICAgIGNvbnN0IG1lc3NhZ2UgPSBlICYmIGUubWVzc2FnZSA/IGUubWVzc2FnZSA6IFN0cmluZyhlKTtcbiAgICAgICAgaWYgKCEvZG9lcyBub3QgZXhpc3QvaS50ZXN0KG1lc3NhZ2UpKSB0aHJvdyBlO1xuICAgICAgICBjb25zdCBtYWluID0gbG9hZE1haW5GcmVzaCgpO1xuICAgICAgICBjb25zdCBmbiA9IG1haW4gJiYgbWFpbi5tZXRob2RzICYmIG1haW4ubWV0aG9kc1tESVJFQ1RfTUVUSE9EX01BUFttZXRob2RdXTtcbiAgICAgICAgaWYgKHR5cGVvZiBmbiAhPT0gJ2Z1bmN0aW9uJykge1xuICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKGDnm7Tov57mqKHlvI/mib7kuI3liLDmlrnms5UgJHtESVJFQ1RfTUVUSE9EX01BUFttZXRob2Rdfe+8iOaJqeWxleS4u+i/m+eoi+WwmuacqumHjei9ve+8iWApO1xuICAgICAgICB9XG4gICAgICAgIHJldHVybiBmbihhcmdzKTtcbiAgICB9XG59XG5cbi8qKiDmioogbWNwLXN0YXR1cyDnmoTov5Tlm57muLLmn5PliLAgTUNQIFNlcnZlciDljaHniYcgKi9cbmZ1bmN0aW9uIHJlbmRlck1jcFN0YXRlKGVsZW1lbnRzOiBQYW5lbEVsZW1lbnRzLCBzdGF0ZTogYW55KTogdm9pZCB7XG4gICAgY29uc3QgZG90ID0gZWxlbWVudHMubWNwRG90O1xuICAgIGNvbnN0IHRleHQgPSBlbGVtZW50cy5tY3BTdGF0dXNUZXh0O1xuICAgIGNvbnN0IGJ0blN0YXJ0ID0gZWxlbWVudHMuYnRuTWNwU3RhcnQgYXMgSFRNTEJ1dHRvbkVsZW1lbnQgfCBudWxsO1xuICAgIGNvbnN0IGJ0blN0b3AgPSBlbGVtZW50cy5idG5NY3BTdG9wIGFzIEhUTUxCdXR0b25FbGVtZW50IHwgbnVsbDtcbiAgICBjb25zdCBpbnB1dCA9IGVsZW1lbnRzLmlucHV0TWNwUG9ydCBhcyBIVE1MSW5wdXRFbGVtZW50IHwgbnVsbDtcbiAgICBpZiAoIWRvdCB8fCAhdGV4dCkgcmV0dXJuO1xuXG4gICAgaWYgKHN0YXRlICYmIHN0YXRlLnJ1bm5pbmcpIHtcbiAgICAgICAgZG90LmNsYXNzTmFtZSA9ICdzdGF0dXMtZG90IHJ1bm5pbmcnO1xuICAgICAgICBjb25zdCBwYXJ0cyA9IFtg6L+Q6KGM5LitIMK3ICR7c3RhdGUudXJsfWBdO1xuICAgICAgICBpZiAoc3RhdGUucGlkKSBwYXJ0cy5wdXNoKGBwaWQgJHtzdGF0ZS5waWR9YCk7XG4gICAgICAgIGlmIChzdGF0ZS5vd25lZCA9PT0gZmFsc2UpIHBhcnRzLnB1c2goJ+WklumDqOWunuS+iycpO1xuICAgICAgICBpZiAoc3RhdGUuZW5kcG9pbnRBbGl2ZSA9PT0gZmFsc2UpIHBhcnRzLnB1c2goJ+err+eCueaXoOWTjeW6lCcpO1xuICAgICAgICB0ZXh0LnRleHRDb250ZW50ID0gcGFydHMuam9pbignIMK3ICcpO1xuICAgICAgICBpZiAoYnRuU3RhcnQpIGJ0blN0YXJ0LmRpc2FibGVkID0gdHJ1ZTtcbiAgICAgICAgaWYgKGJ0blN0b3ApIGJ0blN0b3AuZGlzYWJsZWQgPSBmYWxzZTtcbiAgICB9IGVsc2Uge1xuICAgICAgICBkb3QuY2xhc3NOYW1lID0gJ3N0YXR1cy1kb3Qgc3RvcHBlZCc7XG4gICAgICAgIGlmIChzdGF0ZSAmJiBzdGF0ZS5sYXN0RXhpdCkge1xuICAgICAgICAgICAgY29uc3QgZXhpdCA9IHN0YXRlLmxhc3RFeGl0O1xuICAgICAgICAgICAgdGV4dC50ZXh0Q29udGVudCA9IGDmnKrlkK/liqjvvIjkuIrmrKHpgIDlh7ogY29kZT0ke2V4aXQuY29kZSA9PT0gbnVsbCA/ICfmnKrnn6UnIDogZXhpdC5jb2RlfWBcbiAgICAgICAgICAgICAgICArIGAke2V4aXQuc2lnbmFsID8gYCBzaWduYWw9JHtleGl0LnNpZ25hbH1gIDogJyd977yJYDtcbiAgICAgICAgfSBlbHNlIHtcbiAgICAgICAgICAgIHRleHQudGV4dENvbnRlbnQgPSAn5pyq5ZCv5YqoJztcbiAgICAgICAgfVxuICAgICAgICBpZiAoYnRuU3RhcnQpIGJ0blN0YXJ0LmRpc2FibGVkID0gZmFsc2U7XG4gICAgICAgIGlmIChidG5TdG9wKSBidG5TdG9wLmRpc2FibGVkID0gdHJ1ZTtcbiAgICB9XG5cbiAgICAvLyDnq6/lj6PovpPlhaXmoYbvvJrnlKjmiLfmsqHmlLnov4flsLHnlKjigJzkuIrmrKHkvb/nlKjnmoTnq6/lj6PigJ3kvZzkuLrpu5jorqTlgLxcbiAgICBpZiAoaW5wdXQgJiYgIWlucHV0LmRhdGFzZXQudG91Y2hlZCAmJiBzdGF0ZSAmJiBzdGF0ZS5sYXN0UG9ydCkge1xuICAgICAgICBpbnB1dC52YWx1ZSA9IFN0cmluZyhzdGF0ZS5sYXN0UG9ydCk7XG4gICAgfVxuICAgIGlmIChzdGF0ZSAmJiBzdGF0ZS5ub3RpY2UpIHtcbiAgICAgICAgc2hvd0hpbnQoZWxlbWVudHMsIFN0cmluZyhzdGF0ZS5ub3RpY2UpKTtcbiAgICB9XG59XG5cbi8qKiDmi4nlj5blubbmuLLmn5MgTUNQIFNlcnZlciDnirbmgIEgKi9cbmFzeW5jIGZ1bmN0aW9uIHJlZnJlc2hNY3BTdGF0dXMoZWxlbWVudHM6IFBhbmVsRWxlbWVudHMpOiBQcm9taXNlPHZvaWQ+IHtcbiAgICB0cnkge1xuICAgICAgICBjb25zdCBzdGF0ZSA9IGF3YWl0IGNhbGxNY3BNZXRob2QoJ21jcC1zdGF0dXMnKTtcbiAgICAgICAgcmVuZGVyTWNwU3RhdGUoZWxlbWVudHMsIHN0YXRlKTtcbiAgICB9IGNhdGNoIChlOiBhbnkpIHtcbiAgICAgICAgY29uc3QgdGV4dCA9IGVsZW1lbnRzLm1jcFN0YXR1c1RleHQ7XG4gICAgICAgIGlmICh0ZXh0KSB0ZXh0LnRleHRDb250ZW50ID0gYOeKtuaAgeiOt+WPluWksei0pe+8miR7ZSAmJiBlLm1lc3NhZ2UgPyBlLm1lc3NhZ2UgOiBTdHJpbmcoZSl9YDtcbiAgICB9XG59XG5cbi8qKiDmioogY2hlY2stdXBkYXRlIOeahOi/lOWbnua4suafk+WIsOOAjOeJiOacrOS4juabtOaWsOOAjeWMuuWdlyAqL1xuZnVuY3Rpb24gcmVuZGVyVXBkYXRlU3RhdGUoZWxlbWVudHM6IFBhbmVsRWxlbWVudHMsIHJlc3VsdDogYW55KTogdm9pZCB7XG4gICAgY29uc3QgdGV4dCA9IGVsZW1lbnRzLnVwZGF0ZVN0YXR1c1RleHQ7XG4gICAgY29uc3QgYnRuQXBwbHkgPSBlbGVtZW50cy5idG5BcHBseVVwZGF0ZSBhcyBIVE1MQnV0dG9uRWxlbWVudCB8IG51bGw7XG4gICAgaWYgKCF0ZXh0KSByZXR1cm47XG4gICAgaWYgKHJlc3VsdD8ubG9jYWxPbmx5KSB7XG4gICAgICAgIHRleHQudGV4dENvbnRlbnQgPSAndicgKyByZXN1bHQuY3VycmVudCArICcgwrcg5pys5Zyw5a6a5Yi254mI77yM5L2/55So5pys5Zyw5a6J6KOF5YyF5Y2H57qnJztcbiAgICAgICAgaWYgKGJ0bkFwcGx5KSBidG5BcHBseS5kaXNhYmxlZCA9IHRydWU7XG4gICAgICAgIHJldHVybjtcbiAgICB9XG5cbiAgICBjb25zdCBzdWZmaXggPSByZXN1bHQgJiYgcmVzdWx0LmNhY2hlZCA/ICfvvIgxIOWwj+aXtuWGhee8k+WtmO+8iScgOiAnJztcbiAgICBpZiAocmVzdWx0ICYmIHJlc3VsdC5vaykge1xuICAgICAgICBpZiAocmVzdWx0Lmhhc1VwZGF0ZSkge1xuICAgICAgICAgICAgdGV4dC50ZXh0Q29udGVudCA9IGDlvZPliY0gdiR7cmVzdWx0LmN1cnJlbnR9IMK3IOacgOaWsCB2JHtyZXN1bHQubGF0ZXN0fSR7c3VmZml4fe+8jOWPkeeOsOaWsOeJiOacrO+8gWA7XG4gICAgICAgICAgICB0ZXh0LmNsYXNzTGlzdC5hZGQoJ3VwZGF0ZS1hdmFpbGFibGUnKTtcbiAgICAgICAgICAgIGlmIChidG5BcHBseSkgYnRuQXBwbHkuZGlzYWJsZWQgPSBmYWxzZTtcbiAgICAgICAgfSBlbHNlIHtcbiAgICAgICAgICAgIHRleHQudGV4dENvbnRlbnQgPSBg5b2T5YmNIHYke3Jlc3VsdC5jdXJyZW50fSDCtyDlt7LmmK/mnIDmlrAke3N1ZmZpeH1gO1xuICAgICAgICAgICAgdGV4dC5jbGFzc0xpc3QucmVtb3ZlKCd1cGRhdGUtYXZhaWxhYmxlJyk7XG4gICAgICAgICAgICBpZiAoYnRuQXBwbHkpIGJ0bkFwcGx5LmRpc2FibGVkID0gdHJ1ZTtcbiAgICAgICAgfVxuICAgIH0gZWxzZSB7XG4gICAgICAgIHRleHQuY2xhc3NMaXN0LnJlbW92ZSgndXBkYXRlLWF2YWlsYWJsZScpO1xuICAgICAgICBjb25zdCBlcnJvciA9IHJlc3VsdCAmJiByZXN1bHQuZXJyb3IgPyBg77yaJHtyZXN1bHQuZXJyb3J9YCA6ICcnO1xuICAgICAgICB0ZXh0LnRleHRDb250ZW50ID0gYOW9k+WJjSB2JHtyZXN1bHQgJiYgcmVzdWx0LmN1cnJlbnQgPyByZXN1bHQuY3VycmVudCA6ICc/J30gwrcg5qOA5p+l5aSx6LSlJHtlcnJvcn1gO1xuICAgICAgICBpZiAoYnRuQXBwbHkpIGJ0bkFwcGx5LmRpc2FibGVkID0gdHJ1ZTtcbiAgICB9XG59XG5cbi8qKiDor7fmsYLmo4Dmn6Xmm7TmlrDlubbliLfmlrDjgIzniYjmnKzkuI7mm7TmlrDjgI3ljLrlnZfvvJtmb3JjZT10cnVlIOi3s+i/h+e8k+WtmOW8uuWItuiBlOe9kSAqL1xuYXN5bmMgZnVuY3Rpb24gcmVmcmVzaFVwZGF0ZVN0YXRlKGVsZW1lbnRzOiBQYW5lbEVsZW1lbnRzLCBmb3JjZTogYm9vbGVhbik6IFByb21pc2U8dm9pZD4ge1xuICAgIGNvbnN0IGJ0bkNoZWNrID0gZWxlbWVudHMuYnRuQ2hlY2tVcGRhdGUgYXMgSFRNTEJ1dHRvbkVsZW1lbnQgfCBudWxsO1xuICAgIGlmIChidG5DaGVjaykgYnRuQ2hlY2suZGlzYWJsZWQgPSB0cnVlO1xuICAgIHRyeSB7XG4gICAgICAgIGNvbnN0IHJlc3VsdCA9IGF3YWl0IGNhbGxNY3BNZXRob2QoJ2NoZWNrLXVwZGF0ZScsIHsgZm9yY2UgfSk7XG4gICAgICAgIHJlbmRlclVwZGF0ZVN0YXRlKGVsZW1lbnRzLCByZXN1bHQpO1xuICAgICAgICBpZiAoIXJlc3VsdCB8fCAhcmVzdWx0Lm9rKSB7XG4gICAgICAgICAgICBjb25zdCBtZXNzYWdlID0gcmVzdWx0ICYmIHJlc3VsdC5lcnJvciA/IHJlc3VsdC5lcnJvciA6ICfmnKrnn6XplJnor68nO1xuICAgICAgICAgICAgbG9nKCdwYW5lbC11cGRhdGUtY2hlY2snLCB7IGVycm9yOiBtZXNzYWdlIH0sICd3YXJuJyk7XG4gICAgICAgICAgICBpZiAoZm9yY2UpIHNob3dIaW50KGVsZW1lbnRzLCBg5qOA5p+l5pu05paw5aSx6LSl77yaJHttZXNzYWdlfWApO1xuICAgICAgICB9XG4gICAgfSBjYXRjaCAoZTogYW55KSB7XG4gICAgICAgIHJlbmRlclVwZGF0ZVN0YXRlKGVsZW1lbnRzLCBudWxsKTtcbiAgICAgICAgaWYgKGZvcmNlKSBzaG93SGludChlbGVtZW50cywgYOajgOafpeabtOaWsOWksei0pe+8miR7ZSAmJiBlLm1lc3NhZ2UgPyBlLm1lc3NhZ2UgOiBTdHJpbmcoZSl9YCk7XG4gICAgfSBmaW5hbGx5IHtcbiAgICAgICAgaWYgKGJ0bkNoZWNrKSBidG5DaGVjay5kaXNhYmxlZCA9IGZhbHNlO1xuICAgIH1cbn1cblxuLyoqIOmHjei9veaJqeWxle+8muiDveaLv+WIsCBFZGl0b3IuUGFja2FnZSDlsLHoh6rliqjlgZrvvIzmi7/kuI3liLDlsLHnu5nlh7rkurrlt6XmraXpqqQgKi9cbmZ1bmN0aW9uIHJlbG9hZEV4dGVuc2lvbihlbGVtZW50czogUGFuZWxFbGVtZW50cyk6IHZvaWQge1xuICAgIGNvbnN0IHBrZyA9IChFZGl0b3IgYXMgYW55KT8uUGFja2FnZTtcbiAgICBsZXQgcGtnUGF0aCA9ICcnO1xuICAgIHRyeSB7XG4gICAgICAgIHBrZ1BhdGggPSBwa2c/LmdldFBhdGg/LihFWFRFTlNJT05fTkFNRSkgfHwgJyc7XG4gICAgfSBjYXRjaCAoZSkge1xuICAgICAgICBwa2dQYXRoID0gJyc7XG4gICAgfVxuICAgIGlmICghcGtnIHx8ICFwa2dQYXRoKSB7XG4gICAgICAgIHNob3dIaW50KGVsZW1lbnRzLFxuICAgICAgICAgICAgJ+W9k+WJjemdouadv+aLv+S4jeWIsCBFZGl0b3IuUGFja2FnZe+8jOaXoOazleiHquWKqOmHjei9veOAguivt+aJi+WKqOaTjeS9nO+8micgK1xuICAgICAgICAgICAgJ+OAjOW8gOWPkeiAhSDihpIg5omp5bGV566h55CG5Zmo44CN4oaSIOWBnOeUqCBjb2Nvcy1tY3Ag4oaSIOWGjeWQr+eUqO+8m+aIluebtOaOpemHjeWQr+e8lui+keWZqOOAgicpO1xuICAgICAgICByZXR1cm47XG4gICAgfVxuICAgIGxvZygncGFuZWwtcmVsb2FkJywgeyBwYXRoOiBwa2dQYXRoIH0pO1xuICAgIHRyeSB7XG4gICAgICAgIHBrZy5kaXNhYmxlKHBrZ1BhdGgpO1xuICAgICAgICAvLyBkaXNhYmxlIOS8muaKiuaJqeWxleS4u+i/m+eoi+W5suaOie+8jGVuYWJsZSDotbDnmoTmmK/nvJbovpHlmajkuLvov5vnqIvnmoTmtojmga/pmJ/liJdcbiAgICAgICAgcGtnLmVuYWJsZShwa2dQYXRoKTtcbiAgICAgICAgc2hvd0hpbnQoZWxlbWVudHMsIGDlt7Lph43ovb3mianlsZUgJHtwa2dQYXRofeOAguiLpemdouadv+iiq+WFs+mXre+8jOivt+mHjeaWsOaJk+W8gOOAjENvY29zIE1DUCDmjqfliLblj7DjgI3jgIJgKTtcbiAgICB9IGNhdGNoIChlOiBhbnkpIHtcbiAgICAgICAgc2hvd0hpbnQoZWxlbWVudHMsIGDph43ovb3lpLHotKXvvJoke2UgJiYgZS5tZXNzYWdlID8gZS5tZXNzYWdlIDogU3RyaW5nKGUpfWApO1xuICAgIH1cbn1cblxubW9kdWxlLmV4cG9ydHMgPSBFZGl0b3IuUGFuZWwuZGVmaW5lKHtcbiAgICBsaXN0ZW5lcnM6IHtcbiAgICAgICAgc2hvdygpIHtcbiAgICAgICAgICAgIGNvbnNvbGUubG9nKCdbY29jb3MtbWNwXSDpnaLmnb/lt7LmmL7npLonKTtcbiAgICAgICAgfSxcbiAgICAgICAgaGlkZSgpIHtcbiAgICAgICAgICAgIGNvbnNvbGUubG9nKCdbY29jb3MtbWNwXSDpnaLmnb/lt7LpmpDol48nKTtcbiAgICAgICAgfSxcbiAgICB9LFxuICAgIHRlbXBsYXRlOiByZWFkRmlsZVN5bmMoam9pbihfX2Rpcm5hbWUsICcuLi8uLi8uLi9zdGF0aWMvdGVtcGxhdGUvZGVmYXVsdC9pbmRleC5odG1sJyksICd1dGYtOCcpLFxuICAgIHN0eWxlOiByZWFkRmlsZVN5bmMoam9pbihfX2Rpcm5hbWUsICcuLi8uLi8uLi9zdGF0aWMvc3R5bGUvZGVmYXVsdC9pbmRleC5jc3MnKSwgJ3V0Zi04JyksXG4gICAgJDoge1xuICAgICAgICBhcHA6ICcjYXBwJyxcbiAgICAgICAgaGludDogJyNoaW50JyxcbiAgICAgICAgbWNwRG90OiAnI21jcC1kb3QnLFxuICAgICAgICBtY3BTdGF0dXNUZXh0OiAnI21jcC1zdGF0dXMtdGV4dCcsXG4gICAgICAgIGJ0bk1jcFN0YXJ0OiAnI2J0bi1tY3Atc3RhcnQnLFxuICAgICAgICBidG5NY3BTdG9wOiAnI2J0bi1tY3Atc3RvcCcsXG4gICAgICAgIGlucHV0TWNwUG9ydDogJyNpbnB1dC1tY3AtcG9ydCcsXG4gICAgICAgIGJ0bkFnZW50c01kOiAnI2J0bi1hZ2VudHMtbWQnLFxuICAgICAgICB1cGRhdGVTdGF0dXNUZXh0OiAnI3VwZGF0ZS1zdGF0dXMtdGV4dCcsXG4gICAgICAgIGJ0bkNoZWNrVXBkYXRlOiAnI2J0bi1jaGVjay11cGRhdGUnLFxuICAgICAgICBidG5BcHBseVVwZGF0ZTogJyNidG4tYXBwbHktdXBkYXRlJyxcbiAgICAgICAgYnRuUmVsb2FkOiAnI2J0bi1yZWxvYWQnLFxuICAgIH0sXG4gICAgcmVhZHkoKSB7XG4gICAgICAgIGNvbnN0IGVsZW1lbnRzID0gdGhpcy4kIGFzIHVua25vd24gYXMgUGFuZWxFbGVtZW50cztcblxuICAgICAgICB0cnkge1xuICAgICAgICAgICAgbG9nKCdwYW5lbC1yZWFkeScsIHsgYnVpbGQ6IFBBTkVMX0JVSUxELCBkaXI6IGdldExvZ0RpcigpIH0pO1xuICAgICAgICB9IGNhdGNoIChlKSB7XG4gICAgICAgICAgICBjb25zb2xlLndhcm4oJ1tjb2Nvcy1tY3BdIOmdouadv+aXpeW/l+WIneWni+WMluWksei0pTonLCBlKTtcbiAgICAgICAgfVxuXG4gICAgICAgIC8vIC0tLS0gTUNQIFNlcnZlcu+8muerr+WPo+i+k+WFpSArIOWQr+WKqCAvIOWBnOatoiArIOi9ruivouWIt+aWsCAtLS0tXG4gICAgICAgIGNvbnN0IG1jcFBvcnRJbnB1dCA9IGVsZW1lbnRzLmlucHV0TWNwUG9ydCBhcyBIVE1MSW5wdXRFbGVtZW50IHwgbnVsbDtcbiAgICAgICAgaWYgKG1jcFBvcnRJbnB1dCkge1xuICAgICAgICAgICAgLy8g55So5oi35omL5Yqo5pS56L+H56uv5Y+j5ZCO77yM5LiN5YaN6KKr4oCc5LiK5qyh5L2/55So55qE56uv5Y+j4oCd6KaG55uWXG4gICAgICAgICAgICBtY3BQb3J0SW5wdXQuYWRkRXZlbnRMaXN0ZW5lcignaW5wdXQnLCAoKSA9PiB7XG4gICAgICAgICAgICAgICAgbWNwUG9ydElucHV0LmRhdGFzZXQudG91Y2hlZCA9ICcxJztcbiAgICAgICAgICAgIH0pO1xuICAgICAgICB9XG5cbiAgICAgICAgY29uc3QgbWNwU3RhcnRCdXR0b24gPSBlbGVtZW50cy5idG5NY3BTdGFydDtcbiAgICAgICAgaWYgKG1jcFN0YXJ0QnV0dG9uKSB7XG4gICAgICAgICAgICBtY3BTdGFydEJ1dHRvbi5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgICAgICAgICAgICBjb25zdCBwb3J0ID0gcGFyc2VJbnQoKG1jcFBvcnRJbnB1dCAmJiBtY3BQb3J0SW5wdXQudmFsdWUpIHx8ICczMDAyJywgMTApIHx8IDMwMDI7XG4gICAgICAgICAgICAgICAgdm9pZCBjYWxsTWNwTWV0aG9kKCdtY3Atc3RhcnQnLCB7IHBvcnQgfSkudGhlbigocmVzdWx0OiBhbnkpID0+IHtcbiAgICAgICAgICAgICAgICAgICAgaWYgKHJlc3VsdCAmJiByZXN1bHQuc3RhdGUpIHJlbmRlck1jcFN0YXRlKGVsZW1lbnRzLCByZXN1bHQuc3RhdGUpO1xuICAgICAgICAgICAgICAgICAgICBpZiAocmVzdWx0ICYmICFyZXN1bHQub2sgJiYgcmVzdWx0LmVycm9yKSBzaG93SGludChlbGVtZW50cywgYOWQr+WKqOWksei0pe+8miR7cmVzdWx0LmVycm9yfWApO1xuICAgICAgICAgICAgICAgIH0pLmNhdGNoKChlOiBhbnkpID0+IHtcbiAgICAgICAgICAgICAgICAgICAgc2hvd0hpbnQoZWxlbWVudHMsIGDlkK/liqjlpLHotKXvvJoke2UgJiYgZS5tZXNzYWdlID8gZS5tZXNzYWdlIDogU3RyaW5nKGUpfWApO1xuICAgICAgICAgICAgICAgIH0pO1xuICAgICAgICAgICAgfSk7XG4gICAgICAgIH1cblxuICAgICAgICBjb25zdCBtY3BTdG9wQnV0dG9uID0gZWxlbWVudHMuYnRuTWNwU3RvcDtcbiAgICAgICAgaWYgKG1jcFN0b3BCdXR0b24pIHtcbiAgICAgICAgICAgIG1jcFN0b3BCdXR0b24uYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCAoKSA9PiB7XG4gICAgICAgICAgICAgICAgdm9pZCBjYWxsTWNwTWV0aG9kKCdtY3Atc3RvcCcsIHt9KS50aGVuKChyZXN1bHQ6IGFueSkgPT4ge1xuICAgICAgICAgICAgICAgICAgICBpZiAocmVzdWx0ICYmIHJlc3VsdC5zdGF0ZSkgcmVuZGVyTWNwU3RhdGUoZWxlbWVudHMsIHJlc3VsdC5zdGF0ZSk7XG4gICAgICAgICAgICAgICAgICAgIGlmIChyZXN1bHQgJiYgIXJlc3VsdC5vayAmJiByZXN1bHQuZXJyb3IpIHNob3dIaW50KGVsZW1lbnRzLCBg5YGc5q2i5aSx6LSl77yaJHtyZXN1bHQuZXJyb3J9YCk7XG4gICAgICAgICAgICAgICAgfSkuY2F0Y2goKGU6IGFueSkgPT4ge1xuICAgICAgICAgICAgICAgICAgICBzaG93SGludChlbGVtZW50cywgYOWBnOatouWksei0pe+8miR7ZSAmJiBlLm1lc3NhZ2UgPyBlLm1lc3NhZ2UgOiBTdHJpbmcoZSl9YCk7XG4gICAgICAgICAgICAgICAgfSk7XG4gICAgICAgICAgICB9KTtcbiAgICAgICAgfVxuXG4gICAgICAgIHZvaWQgcmVmcmVzaE1jcFN0YXR1cyhlbGVtZW50cyk7XG4gICAgICAgIG1jcFRpbWVyID0gc2V0SW50ZXJ2YWwoKCkgPT4ge1xuICAgICAgICAgICAgdm9pZCByZWZyZXNoTWNwU3RhdHVzKGVsZW1lbnRzKTtcbiAgICAgICAgfSwgMjUwMCk7XG5cbiAgICAgICAgLy8gLS0tLSBBR0VOVFMubWQg6KeE6IyD5rOo5YWlIC0tLS1cbiAgICAgICAgY29uc3QgYWdlbnRzTWRCdXR0b24gPSBlbGVtZW50cy5idG5BZ2VudHNNZDtcbiAgICAgICAgaWYgKGFnZW50c01kQnV0dG9uKSB7XG4gICAgICAgICAgICBhZ2VudHNNZEJ1dHRvbi5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgICAgICAgICAgICB2b2lkIGNhbGxNY3BNZXRob2QoJ2FnZW50cy1tZC13cml0ZScpLnRoZW4oKHJlc3VsdDogYW55KSA9PiB7XG4gICAgICAgICAgICAgICAgICAgIGlmIChyZXN1bHQgJiYgcmVzdWx0Lm9rKSB7XG4gICAgICAgICAgICAgICAgICAgICAgICBjb25zdCBhY3Rpb25UZXh0ID0gcmVzdWx0LmFjdGlvbiA9PT0gJ2NyZWF0ZWQnID8gJ+W3suWIm+W7uicgOiByZXN1bHQuYWN0aW9uID09PSAndXBkYXRlZCcgPyAn5bey5pu05pawJyA6ICflt7Lov73liqAnO1xuICAgICAgICAgICAgICAgICAgICAgICAgc2hvd0hpbnQoZWxlbWVudHMsIGAke2FjdGlvblRleHR9ICR7cmVzdWx0LmZpbGV977yIJHtyZXN1bHQuYnl0ZXN9IOWtl+iKgu+8ieOAgkFJIOWKqeaJi+S4i+asoeS8muivneS8muiHquWKqOivu+WPluOAgmApO1xuICAgICAgICAgICAgICAgICAgICB9IGVsc2Uge1xuICAgICAgICAgICAgICAgICAgICAgICAgc2hvd0hpbnQoZWxlbWVudHMsIGDlhpnlhaXlpLHotKXvvJoke3Jlc3VsdCAmJiByZXN1bHQuZXJyb3IgPyByZXN1bHQuZXJyb3IgOiAn5pyq55+l6ZSZ6K+vJ31gKTtcbiAgICAgICAgICAgICAgICAgICAgfVxuICAgICAgICAgICAgICAgIH0pLmNhdGNoKChlOiBhbnkpID0+IHtcbiAgICAgICAgICAgICAgICAgICAgc2hvd0hpbnQoZWxlbWVudHMsIGDlhpnlhaXlpLHotKXvvJoke2UgJiYgZS5tZXNzYWdlID8gZS5tZXNzYWdlIDogU3RyaW5nKGUpfWApO1xuICAgICAgICAgICAgICAgIH0pO1xuICAgICAgICAgICAgfSk7XG4gICAgICAgIH1cblxuICAgICAgICAvLyAtLS0tIOeJiOacrOS4juabtOaWsO+8muaJk+W8gOmdouadv+iHquWKqOajgOafpe+8iOi1sOe8k+WtmO+8ie+8jOaMiemSruWPr+W8uuWItuWIt+aWsC/kuIDplK7mm7TmlrAgLS0tLVxuICAgICAgICBjb25zdCBidG5DaGVja1VwZGF0ZSA9IGVsZW1lbnRzLmJ0bkNoZWNrVXBkYXRlIGFzIEhUTUxCdXR0b25FbGVtZW50IHwgbnVsbDtcbiAgICAgICAgaWYgKGJ0bkNoZWNrVXBkYXRlKSB7XG4gICAgICAgICAgICBidG5DaGVja1VwZGF0ZS5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgICAgICAgICAgICB2b2lkIHJlZnJlc2hVcGRhdGVTdGF0ZShlbGVtZW50cywgdHJ1ZSk7XG4gICAgICAgICAgICB9KTtcbiAgICAgICAgfVxuXG4gICAgICAgIGNvbnN0IGJ0bkFwcGx5VXBkYXRlID0gZWxlbWVudHMuYnRuQXBwbHlVcGRhdGUgYXMgSFRNTEJ1dHRvbkVsZW1lbnQgfCBudWxsO1xuICAgICAgICBpZiAoYnRuQXBwbHlVcGRhdGUpIHtcbiAgICAgICAgICAgIGJ0bkFwcGx5VXBkYXRlLmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJywgKCkgPT4ge1xuICAgICAgICAgICAgICAgIGlmIChidG5DaGVja1VwZGF0ZSkgYnRuQ2hlY2tVcGRhdGUuZGlzYWJsZWQgPSB0cnVlO1xuICAgICAgICAgICAgICAgIGJ0bkFwcGx5VXBkYXRlLmRpc2FibGVkID0gdHJ1ZTtcbiAgICAgICAgICAgICAgICBjb25zdCBzdGF0dXNUZXh0ID0gZWxlbWVudHMudXBkYXRlU3RhdHVzVGV4dDtcbiAgICAgICAgICAgICAgICBpZiAoc3RhdHVzVGV4dCkge1xuICAgICAgICAgICAgICAgICAgICBzdGF0dXNUZXh0LmNsYXNzTGlzdC5yZW1vdmUoJ3VwZGF0ZS1hdmFpbGFibGUnKTtcbiAgICAgICAgICAgICAgICAgICAgc3RhdHVzVGV4dC50ZXh0Q29udGVudCA9ICfmraPlnKjmm7TmlrDvvJrkuIvovb0g4oaSIOino+WOiyDihpIg6KaG55uW5omp5bGV55uu5b2V4oCm77yI5Y+v6IO96ZyA6KaB5Yeg5Y2B56eS77yJJztcbiAgICAgICAgICAgICAgICB9XG4gICAgICAgICAgICAgICAgdm9pZCBjYWxsTWNwTWV0aG9kKCdhcHBseS11cGRhdGUnKS50aGVuKChyZXN1bHQ6IGFueSkgPT4ge1xuICAgICAgICAgICAgICAgICAgICBpZiAocmVzdWx0ICYmIHJlc3VsdC5vaykge1xuICAgICAgICAgICAgICAgICAgICAgICAgcmVuZGVyVXBkYXRlU3RhdGUoZWxlbWVudHMsIHsgb2s6IHRydWUsIGN1cnJlbnQ6IHJlc3VsdC50bywgaGFzVXBkYXRlOiBmYWxzZSB9KTtcbiAgICAgICAgICAgICAgICAgICAgICAgIHNob3dIaW50KGVsZW1lbnRzLCBg5bey5pu05paw5YiwIHYke3Jlc3VsdC50b33vvIzmraPlnKjph43ovb3mianlsZXigKYke3Jlc3VsdC5ub3RpY2UgfHwgJyd9YCk7XG4gICAgICAgICAgICAgICAgICAgICAgICByZWxvYWRFeHRlbnNpb24oZWxlbWVudHMpO1xuICAgICAgICAgICAgICAgICAgICB9IGVsc2Uge1xuICAgICAgICAgICAgICAgICAgICAgICAgc2hvd0hpbnQoZWxlbWVudHMsIGDmm7TmlrDlpLHotKXvvJoke3Jlc3VsdCAmJiByZXN1bHQuZXJyb3IgPyByZXN1bHQuZXJyb3IgOiAn5pyq55+l6ZSZ6K+vJ31gKTtcbiAgICAgICAgICAgICAgICAgICAgICAgIHZvaWQgcmVmcmVzaFVwZGF0ZVN0YXRlKGVsZW1lbnRzLCB0cnVlKTtcbiAgICAgICAgICAgICAgICAgICAgfVxuICAgICAgICAgICAgICAgIH0pLmNhdGNoKChlOiBhbnkpID0+IHtcbiAgICAgICAgICAgICAgICAgICAgc2hvd0hpbnQoZWxlbWVudHMsIGDmm7TmlrDlpLHotKXvvJoke2UgJiYgZS5tZXNzYWdlID8gZS5tZXNzYWdlIDogU3RyaW5nKGUpfWApO1xuICAgICAgICAgICAgICAgICAgICB2b2lkIHJlZnJlc2hVcGRhdGVTdGF0ZShlbGVtZW50cywgdHJ1ZSk7XG4gICAgICAgICAgICAgICAgfSk7XG4gICAgICAgICAgICB9KTtcbiAgICAgICAgfVxuXG4gICAgICAgIHZvaWQgcmVmcmVzaFVwZGF0ZVN0YXRlKGVsZW1lbnRzLCBmYWxzZSk7XG5cbiAgICAgICAgLy8gLS0tLSDph43ovb3mianlsZUgLS0tLVxuICAgICAgICBjb25zdCByZWxvYWRCdXR0b24gPSBlbGVtZW50cy5idG5SZWxvYWQ7XG4gICAgICAgIGlmIChyZWxvYWRCdXR0b24pIHtcbiAgICAgICAgICAgIHJlbG9hZEJ1dHRvbi5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgICAgICAgICAgICByZWxvYWRFeHRlbnNpb24oZWxlbWVudHMpO1xuICAgICAgICAgICAgfSk7XG4gICAgICAgIH1cblxuICAgICAgICAvLyDmoaXoh6rmhIjvvJrkuLvov5vnqIvmnKrph43ovb3ml7blnKjpnaLmnb/ov5vnqIvlhoXkuLTml7botbfmoaXvvIzkv53or4EgTUNQIOWPr+eUqFxuICAgICAgICBlbnN1cmVGcmVzaEJyaWRnZShlbGVtZW50cyk7XG4gICAgfSxcbiAgICBjbG9zZSgpIHtcbiAgICAgICAgaWYgKG1jcFRpbWVyKSB7XG4gICAgICAgICAgICBjbGVhckludGVydmFsKG1jcFRpbWVyKTtcbiAgICAgICAgICAgIG1jcFRpbWVyID0gbnVsbDtcbiAgICAgICAgfVxuICAgIH0sXG59KTtcbiJdfQ==