"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.methods = exports.RESULT_EVENT = void 0;
exports.load = load;
exports.unload = unload;
exports.ensureBridge = ensureBridge;
// @ts-ignore
const package_json_1 = __importDefault(require("../package.json"));
const operations_1 = require("./operations");
const logger_1 = require("./logger");
const build_info_1 = require("./build-info");
const build_ops_1 = require("./build-ops");
const preview_ops_1 = require("./preview-ops");
const bridge_1 = require("./bridge");
const mcp_process_1 = require("./mcp-process");
const updater_1 = require("./updater");
/**
 * 扩展主进程。
 *
 * 这里是自研 MCP 服务的唯一可信执行端：
 *  - 面板通过消息管理 MCP 服务和工具预设。
 *  - MCP Server 把 tool 调用翻译成 { op, params }，经本地 HTTP 桥（bridge.ts）
 *    在本进程内直接执行 operations（不经过 run-operation 消息）；
 *  - run-operation / list-operations 消息保留给外部脚本与调试；
 *  - 场景操作一律通过 Editor.Message 转发给 scene / asset-db 包，
 *    扩展自己不去直接改 .scene / .prefab / .anim / .meta 文件。
 */
/** run-operation 执行结果的广播事件名（订阅方自行监听） */
exports.RESULT_EVENT = 'cocos-mcp:operation-result';
exports.methods = {
    /**
     * 打开扩展面板
     */
    openPanel() {
        Editor.Panel.open(package_json_1.default.name);
    },
    // Panel-only configuration. Deliberately excluded from the MCP operation registry.
    presetState() { return (0, bridge_1.presetMessage)('state'); },
    presetSave(input) { return (0, bridge_1.presetMessage)('save', input); },
    presetDelete(input) { return (0, bridge_1.presetMessage)('delete', input); },
    presetApply(input) { return (0, bridge_1.presetMessage)('apply', input); },
    /**
     * 统一操作入口：执行任意 op（MCP 工具默认走 HTTP 桥，不经过本消息）
     * @param payload { op: string, params?: object }
     */
    async runOperation(payload) {
        const request = payload || { op: '' };
        const op = request.op || '';
        const params = request.params || {};
        const start = Date.now();
        let result;
        try {
            const data = await (0, operations_1.runOperation)(op, params);
            result = { ok: true, op, data, cost: Date.now() - start, ts: Date.now() };
            (0, logger_1.log)('run-operation', result);
        }
        catch (e) {
            const message = e && e.message ? e.message : String(e);
            result = { ok: false, op, error: message, data: e === null || e === void 0 ? void 0 : e.data, cost: Date.now() - start, ts: Date.now() };
            (0, logger_1.log)('run-operation', result, 'error');
        }
        // 把结果广播出去：面板可以订阅，未来的 MCP Server 也可以订阅
        try {
            Editor.Message.broadcast(exports.RESULT_EVENT, result);
        }
        catch (e) {
            // 广播失败不影响返回值
        }
        return result;
    },
    /**
     * 列出所有可用操作（MCP tools/list 的数据源）
     */
    listOperations() {
        const list = (0, operations_1.listOperations)();
        (0, logger_1.log)('list-operations', list);
        return list;
    },
    /**
     * 查询本进程持有的 HTTP 桥状态和端口文件位置
     */
    bridgeStatus() {
        const bridge = (0, bridge_1.getBridge)();
        return {
            running: !!bridge,
            port: bridge ? bridge.port : null,
            file: bridge ? bridge.file : null,
            projectPath: bridge ? bridge.projectPath : null,
            build: bridge ? bridge.build : MAIN_BUILD_STAMP,
        };
    },
    /**
     * 启动 mcp-server 子进程（Streamable HTTP）
     * @param payload { port?: number }
     */
    async mcpStart(payload) {
        const port = Number(payload && payload.port) || 3002;
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
            return { ok: false, error: `非法端口：${port}（允许 1 - 65535）` };
        }
        try {
            const state = await (0, mcp_process_1.startMcpServer)(port);
            return { ok: true, state };
        }
        catch (e) {
            const message = e && e.message ? e.message : String(e);
            (0, logger_1.log)('mcp-start', { ok: false, port, error: message }, 'error');
            return { ok: false, error: message };
        }
    },
    /**
     * 停止 mcp-server 子进程
     */
    async mcpStop() {
        try {
            const state = await (0, mcp_process_1.stopMcpServer)();
            return { ok: true, state };
        }
        catch (e) {
            const message = e && e.message ? e.message : String(e);
            (0, logger_1.log)('mcp-stop', { ok: false, error: message }, 'error');
            return { ok: false, error: message };
        }
    },
    /**
     * 查询 mcp-server 运行状态
     */
    async mcpStatus() {
        return (0, mcp_process_1.mcpServerStatus)();
    },
    /**
     * 检查扩展更新（对比 GitHub 更新源的 package.json 版本）
     * @param payload { force?: boolean } force=true 跳过 1 小时缓存强制联网
     */
    async checkUpdate(payload) {
        try {
            return await (0, updater_1.checkForUpdate)(payload);
        }
        catch (e) {
            const message = e && e.message ? e.message : String(e);
            (0, logger_1.log)('check-update', { error: message }, 'error');
            return { ok: false, current: String(package_json_1.default.version || ''), hasUpdate: false, error: message };
        }
    },
    /**
     * 执行扩展更新：下载 zip 覆盖扩展目录（先自动停 MCP Server）。
     * 重载扩展由面板在拿到成功结果后触发，主进程不自己 disable 自己。
     */
    async applyUpdate() {
        try {
            const result = await (0, updater_1.applyUpdate)();
            (0, logger_1.log)('apply-update', result);
            return result;
        }
        catch (e) {
            const message = e && e.message ? e.message : String(e);
            (0, logger_1.log)('apply-update', { error: message }, 'error');
            return { ok: false, from: String(package_json_1.default.version || ''), error: message };
        }
    },
};
/** 主进程代码版本戳：写进日志，用来确认编辑器里跑的是哪一份代码 */
const MAIN_BUILD_STAMP = build_info_1.MAIN_BUILD;
/**
 * 扩展启动
 */
function load() {
    (0, logger_1.log)('extension-load', {
        build: MAIN_BUILD_STAMP,
        name: package_json_1.default.name,
        version: package_json_1.default.version,
        node: process.version,
    });
    ensureBridge();
}
/**
 * 扩展卸载
 */
function unload() {
    (0, preview_ops_1.stopPreviews)();
    (0, build_ops_1.stopBuilds)();
    void (0, mcp_process_1.stopMcpServer)();
    (0, bridge_1.stopBridge)();
    (0, logger_1.log)('extension-unload', { name: package_json_1.default.name });
}
/**
 * 确保本地 HTTP 桥已启动（幂等）。
 * 面板的「直连模式」也会调用它，这样不重载扩展也能起桥。
 */
function ensureBridge() {
    return (0, bridge_1.startBridge)();
}
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoibWFpbi5qcyIsInNvdXJjZVJvb3QiOiIiLCJzb3VyY2VzIjpbIi4uL3NvdXJjZS9tYWluLnRzIl0sIm5hbWVzIjpbXSwibWFwcGluZ3MiOiI7Ozs7OztBQTJLQSxvQkFRQztBQUtELHdCQU1DO0FBTUQsb0NBRUM7QUF0TUQsYUFBYTtBQUNiLG1FQUEwQztBQUMxQyw2Q0FBNEQ7QUFDNUQscUNBQStCO0FBQy9CLDZDQUEwQztBQUMxQywyQ0FBeUM7QUFDekMsK0NBQTZDO0FBQzdDLHFDQUE2RTtBQUM3RSwrQ0FBK0Y7QUFDL0YsdUNBQStHO0FBRy9HOzs7Ozs7Ozs7O0dBVUc7QUFFSCx3Q0FBd0M7QUFDM0IsUUFBQSxZQUFZLEdBQUcsNEJBQTRCLENBQUM7QUFFNUMsUUFBQSxPQUFPLEdBQTRDO0lBQzVEOztPQUVHO0lBQ0gsU0FBUztRQUNMLE1BQU0sQ0FBQyxLQUFLLENBQUMsSUFBSSxDQUFDLHNCQUFXLENBQUMsSUFBSSxDQUFDLENBQUM7SUFDeEMsQ0FBQztJQUVELG1GQUFtRjtJQUNuRixXQUFXLEtBQUssT0FBTyxJQUFBLHNCQUFhLEVBQUMsT0FBTyxDQUFDLENBQUMsQ0FBQyxDQUFDO0lBQ2hELFVBQVUsQ0FBQyxLQUFjLElBQUksT0FBTyxJQUFBLHNCQUFhLEVBQUMsTUFBTSxFQUFFLEtBQUssQ0FBQyxDQUFDLENBQUMsQ0FBQztJQUNuRSxZQUFZLENBQUMsS0FBYyxJQUFJLE9BQU8sSUFBQSxzQkFBYSxFQUFDLFFBQVEsRUFBRSxLQUFLLENBQUMsQ0FBQyxDQUFDLENBQUM7SUFDdkUsV0FBVyxDQUFDLEtBQWMsSUFBSSxPQUFPLElBQUEsc0JBQWEsRUFBQyxPQUFPLEVBQUUsS0FBSyxDQUFDLENBQUMsQ0FBQyxDQUFDO0lBRXJFOzs7T0FHRztJQUNILEtBQUssQ0FBQyxZQUFZLENBQUMsT0FBeUI7UUFDeEMsTUFBTSxPQUFPLEdBQUcsT0FBTyxJQUFLLEVBQUUsRUFBRSxFQUFFLEVBQUUsRUFBdUIsQ0FBQztRQUM1RCxNQUFNLEVBQUUsR0FBRyxPQUFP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cy1pZ25vcmVcbmltcG9ydCBwYWNrYWdlSlNPTiBmcm9tICcuLi9wYWNrYWdlLmpzb24nO1xuaW1wb3J0IHsgbGlzdE9wZXJhdGlvbnMsIHJ1bk9wZXJhdGlvbiB9IGZyb20gJy4vb3BlcmF0aW9ucyc7XG5pbXBvcnQgeyBsb2cgfSBmcm9tICcuL2xvZ2dlcic7XG5pbXBvcnQgeyBNQUlOX0JVSUxEIH0gZnJvbSAnLi9idWlsZC1pbmZvJztcbmltcG9ydCB7IHN0b3BCdWlsZHMgfSBmcm9tICcuL2J1aWxkLW9wcyc7XG5pbXBvcnQgeyBzdG9wUHJldmlld3MgfSBmcm9tICcuL3ByZXZpZXctb3BzJztcbmltcG9ydCB7IHN0YXJ0QnJpZGdlLCBzdG9wQnJpZGdlLCBnZXRCcmlkZ2UsIHByZXNldE1lc3NhZ2UgfSBmcm9tICcuL2JyaWRnZSc7XG5pbXBvcnQgeyBzdGFydE1jcFNlcnZlciwgc3RvcE1jcFNlcnZlciwgbWNwU2VydmVyU3RhdHVzLCBNY3BTZXJ2ZXJTdGF0ZSB9IGZyb20gJy4vbWNwLXByb2Nlc3MnO1xuaW1wb3J0IHsgY2hlY2tGb3JVcGRhdGUsIGFwcGx5VXBkYXRlIGFzIGFwcGx5VXBkYXRlT3AsIFVwZGF0ZUNoZWNrUmVzdWx0LCBVcGRhdGVBcHBseVJlc3VsdCB9IGZyb20gJy4vdXBkYXRlcic7XG5pbXBvcnQgeyBPcGVyYXRpb25SZXF1ZXN0LCBPcGVyYXRpb25SZXN1bHQgfSBmcm9tICcuL3R5cGVzJztcblxuLyoqXG4gKiDmianlsZXkuLvov5vnqIvjgIJcbiAqXG4gKiDov5nph4zmmK/oh6rnoJQgTUNQIOacjeWKoeeahOWUr+S4gOWPr+S/oeaJp+ihjOerr++8mlxuICogIC0g6Z2i5p2/6YCa6L+H5raI5oGv566h55CGIE1DUCDmnI3liqHlkozlt6XlhbfpooTorr7jgIJcbiAqICAtIE1DUCBTZXJ2ZXIg5oqKIHRvb2wg6LCD55So57+76K+R5oiQIHsgb3AsIHBhcmFtcyB977yM57uP5pys5ZywIEhUVFAg5qGl77yIYnJpZGdlLnRz77yJXG4gKiAgICDlnKjmnKzov5vnqIvlhoXnm7TmjqXmiafooYwgb3BlcmF0aW9uc++8iOS4jee7j+i/hyBydW4tb3BlcmF0aW9uIOa2iOaBr++8ie+8m1xuICogIC0gcnVuLW9wZXJhdGlvbiAvIGxpc3Qtb3BlcmF0aW9ucyDmtojmga/kv53nlZnnu5nlpJbpg6johJrmnKzkuI7osIPor5XvvJtcbiAqICAtIOWcuuaZr+aTjeS9nOS4gOW+i+mAmui/hyBFZGl0b3IuTWVzc2FnZSDovazlj5Hnu5kgc2NlbmUgLyBhc3NldC1kYiDljIXvvIxcbiAqICAgIOaJqeWxleiHquW3seS4jeWOu+ebtOaOpeaUuSAuc2NlbmUgLyAucHJlZmFiIC8gLmFuaW0gLyAubWV0YSDmlofku7bjgIJcbiAqL1xuXG4vKiogcnVuLW9wZXJhdGlvbiDmiafooYznu5PmnpznmoTlub/mkq3kuovku7blkI3vvIjorqLpmIXmlrnoh6rooYznm5HlkKzvvIkgKi9cbmV4cG9ydCBjb25zdCBSRVNVTFRfRVZFTlQgPSAnY29jb3MtbWNwOm9wZXJhdGlvbi1yZXN1bHQnO1xuXG5leHBvcnQgY29uc3QgbWV0aG9kczogeyBba2V5OiBzdHJpbmddOiAoLi4uYW55OiBhbnkpID0+IGFueSB9ID0ge1xuICAgIC8qKlxuICAgICAqIOaJk+W8gOaJqeWxlemdouadv1xuICAgICAqL1xuICAgIG9wZW5QYW5lbCgpIHtcbiAgICAgICAgRWRpdG9yLlBhbmVsLm9wZW4ocGFja2FnZUpTT04ubmFtZSk7XG4gICAgfSxcblxuICAgIC8vIFBhbmVsLW9ubHkgY29uZmlndXJhdGlvbi4gRGVsaWJlcmF0ZWx5IGV4Y2x1ZGVkIGZyb20gdGhlIE1DUCBvcGVyYXRpb24gcmVnaXN0cnkuXG4gICAgcHJlc2V0U3RhdGUoKSB7IHJldHVybiBwcmVzZXRNZXNzYWdlKCdzdGF0ZScpOyB9LFxuICAgIHByZXNldFNhdmUoaW5wdXQ6IHVua25vd24pIHsgcmV0dXJuIHByZXNldE1lc3NhZ2UoJ3NhdmUnLCBpbnB1dCk7IH0sXG4gICAgcHJlc2V0RGVsZXRlKGlucHV0OiB1bmtub3duKSB7IHJldHVybiBwcmVzZXRNZXNzYWdlKCdkZWxldGUnLCBpbnB1dCk7IH0sXG4gICAgcHJlc2V0QXBwbHkoaW5wdXQ6IHVua25vd24pIHsgcmV0dXJuIHByZXNldE1lc3NhZ2UoJ2FwcGx5JywgaW5wdXQpOyB9LFxuXG4gICAgLyoqXG4gICAgICog57uf5LiA5pON5L2c5YWl5Y+j77ya5omn6KGM5Lu75oSPIG9w77yITUNQIOW3peWFt+m7mOiupOi1sCBIVFRQIOahpe+8jOS4jee7j+i/h+acrOa2iOaBr++8iVxuICAgICAqIEBwYXJhbSBwYXlsb2FkIHsgb3A6IHN0cmluZywgcGFyYW1zPzogb2JqZWN0IH1cbiAgICAgKi9cbiAgICBhc3luYyBydW5PcGVyYXRpb24ocGF5bG9hZDogT3BlcmF0aW9uUmVxdWVzdCk6IFByb21pc2U8T3BlcmF0aW9uUmVzdWx0PiB7XG4gICAgICAgIGNvbnN0IHJlcXVlc3QgPSBwYXlsb2FkIHx8ICh7IG9wOiAnJyB9IGFzIE9wZXJhdGlvblJlcXVlc3QpO1xuICAgICAgICBjb25zdCBvcCA9IHJlcXVlc3Qub3AgfHwgJyc7XG4gICAgICAgIGNvbnN0IHBhcmFtcyA9IHJlcXVlc3QucGFyYW1zIHx8IHt9O1xuICAgICAgICBjb25zdCBzdGFydCA9IERhdGUubm93KCk7XG5cbiAgICAgICAgbGV0IHJlc3VsdDogT3BlcmF0aW9uUmVzdWx0O1xuICAgICAgICB0cnkge1xuICAgICAgICAgICAgY29uc3QgZGF0YSA9IGF3YWl0IHJ1bk9wZXJhdGlvbihvcCwgcGFyYW1zKTtcbiAgICAgICAgICAgIHJlc3VsdCA9IHsgb2s6IHRydWUsIG9wLCBkYXRhLCBjb3N0OiBEYXRlLm5vdygpIC0gc3RhcnQsIHRzOiBEYXRlLm5vdygpIH07XG4gICAgICAgICAgICBsb2coJ3J1bi1vcGVyYXRpb24nLCByZXN1bHQpO1xuICAgICAgICB9IGNhdGNoIChlOiBhbnkpIHtcbiAgICAgICAgICAgIGNvbnN0IG1lc3NhZ2UgPSBlICYmIGUubWVzc2FnZSA/IGUubWVzc2FnZSA6IFN0cmluZyhlKTtcbiAgICAgICAgICAgIHJlc3VsdCA9IHsgb2s6IGZhbHNlLCBvcCwgZXJyb3I6IG1lc3NhZ2UsIGRhdGE6IGU/LmRhdGEsIGNvc3Q6IERhdGUubm93KCkgLSBzdGFydCwgdHM6IERhdGUubm93KCkgfTtcbiAgICAgICAgICAgIGxvZygncnVuLW9wZXJhdGlvbicsIHJlc3VsdCwgJ2Vycm9yJyk7XG4gICAgICAgIH1cblxuICAgICAgICAvLyDmiornu5Pmnpzlub/mkq3lh7rljrvvvJrpnaLmnb/lj6/ku6XorqLpmIXvvIzmnKrmnaXnmoQgTUNQIFNlcnZlciDkuZ/lj6/ku6XorqLpmIVcbiAgICAgICAgdHJ5IHtcbiAgICAgICAgICAgIEVkaXRvci5NZXNzYWdlLmJyb2FkY2FzdChSRVNVTFRfRVZFTlQsIHJlc3VsdCBhcyBhbnkpO1xuICAgICAgICB9IGNhdGNoIChlKSB7XG4gICAgICAgICAgICAvLyDlub/mkq3lpLHotKXkuI3lvbHlk43ov5Tlm57lgLxcbiAgICAgICAgfVxuICAgICAgICByZXR1cm4gcmVzdWx0O1xuICAgIH0sXG5cbiAgICAvKipcbiAgICAgKiDliJflh7rmiYDmnInlj6/nlKjmk43kvZzvvIhNQ1AgdG9vbHMvbGlzdCDnmoTmlbDmja7mupDvvIlcbiAgICAgKi9cbiAgICBsaXN0T3BlcmF0aW9ucygpIHtcbiAgICAgICAgY29uc3QgbGlzdCA9IGxpc3RPcGVyYXRpb25zKCk7XG4gICAgICAgIGxvZygnbGlzdC1vcGVyYXRpb25zJywgbGlzdCk7XG4gICAgICAgIHJldHVybiBsaXN0O1xuICAgIH0sXG5cbiAgICAvKipcbiAgICAgKiDmn6Xor6LmnKzov5vnqIvmjIHmnInnmoQgSFRUUCDmoaXnirbmgIHlkoznq6/lj6Pmlofku7bkvY3nva5cbiAgICAgKi9cbiAgICBicmlkZ2VTdGF0dXMoKSB7XG4gICAgICAgIGNvbnN0IGJyaWRnZSA9IGdldEJyaWRnZSgpO1xuICAgICAgICByZXR1cm4ge1xuICAgICAgICAgICAgcnVubmluZzogISFicmlkZ2UsXG4gICAgICAgICAgICBwb3J0OiBicmlkZ2UgPyBicmlkZ2UucG9ydCA6IG51bGwsXG4gICAgICAgICAgICBmaWxlOiBicmlkZ2UgPyBicmlkZ2UuZmlsZSA6IG51bGwsXG4gICAgICAgICAgICBwcm9qZWN0UGF0aDogYnJpZGdlID8gYnJpZGdlLnByb2plY3RQYXRoIDogbnVsbCxcbiAgICAgICAgICAgIGJ1aWxkOiBicmlkZ2UgPyBicmlkZ2UuYnVpbGQgOiBNQUlOX0JVSUxEX1NUQU1QLFxuICAgICAgICB9O1xuICAgIH0sXG5cbiAgICAvKipcbiAgICAgKiDlkK/liqggbWNwLXNlcnZlciDlrZDov5vnqIvvvIhTdHJlYW1hYmxlIEhUVFDvvIlcbiAgICAgKiBAcGFyYW0gcGF5bG9hZCB7IHBvcnQ/OiBudW1iZXIgfVxuICAgICAqL1xuICAgIGFzeW5jIG1jcFN0YXJ0KHBheWxvYWQ6IHsgcG9ydD86IG51bWJlciB9KTogUHJvbWlzZTx7IG9rOiBib29sZWFuOyBzdGF0ZT86IE1jcFNlcnZlclN0YXRlOyBlcnJvcj86IHN0cmluZyB9PiB7XG4gICAgICAgIGNvbnN0IHBvcnQgPSBOdW1iZXIocGF5bG9hZCAmJiBwYXlsb2FkLnBvcnQpIHx8IDMwMDI7XG4gICAgICAgIGlmICghTnVtYmVyLmlzSW50ZWdlcihwb3J0KSB8fCBwb3J0IDwgMSB8fCBwb3J0ID4gNjU1MzUpIHtcbiAgICAgICAgICAgIHJldHVybiB7IG9rOiBmYWxzZSwgZXJyb3I6IGDpnZ7ms5Xnq6/lj6PvvJoke3BvcnR977yI5YWB6K64IDEgLSA2NTUzNe+8iWAgfTtcbiAgICAgICAgfVxuICAgICAgICB0cnkge1xuICAgICAgICAgICAgY29uc3Qgc3RhdGUgPSBhd2FpdCBzdGFydE1jcFNlcnZlcihwb3J0KTtcbiAgICAgICAgICAgIHJldHVybiB7IG9rOiB0cnVlLCBzdGF0ZSB9O1xuICAgICAgICB9IGNhdGNoIChlOiBhbnkpIHtcbiAgICAgICAgICAgIGNvbnN0IG1lc3NhZ2UgPSBlICYmIGUubWVzc2FnZSA/IGUubWVzc2FnZSA6IFN0cmluZyhlKTtcbiAgICAgICAgICAgIGxvZygnbWNwLXN0YXJ0JywgeyBvazogZmFsc2UsIHBvcnQsIGVycm9yOiBtZXNzYWdlIH0sICdlcnJvcicpO1xuICAgICAgICAgICAgcmV0dXJuIHsgb2s6IGZhbHNlLCBlcnJvcjogbWVzc2FnZSB9O1xuICAgICAgICB9XG4gICAgfSxcblxuICAgIC8qKlxuICAgICAqIOWBnOatoiBtY3Atc2VydmVyIOWtkOi/m+eoi1xuICAgICAqL1xuICAgIGFzeW5jIG1jcFN0b3AoKTogUHJvbWlzZTx7IG9rOiBib29sZWFuOyBzdGF0ZT86IE1jcFNlcnZlclN0YXRlOyBlcnJvcj86IHN0cmluZyB9PiB7XG4gICAgICAgIHRyeSB7XG4gICAgICAgICAgICBjb25zdCBzdGF0ZSA9IGF3YWl0IHN0b3BNY3BTZXJ2ZXIoKTtcbiAgICAgICAgICAgIHJldHVybiB7IG9rOiB0cnVlLCBzdGF0ZSB9O1xuICAgICAgICB9IGNhdGNoIChlOiBhbnkpIHtcbiAgICAgICAgICAgIGNvbnN0IG1lc3NhZ2UgPSBlICYmIGUubWVzc2FnZSA/IGUubWVzc2FnZSA6IFN0cmluZyhlKTtcbiAgICAgICAgICAgIGxvZygnbWNwLXN0b3AnLCB7IG9rOiBmYWxzZSwgZXJyb3I6IG1lc3NhZ2UgfSwgJ2Vycm9yJyk7XG4gICAgICAgICAgICByZXR1cm4geyBvazogZmFsc2UsIGVycm9yOiBtZXNzYWdlIH07XG4gICAgICAgIH1cbiAgICB9LFxuXG4gICAgLyoqXG4gICAgICog5p+l6K+iIG1jcC1zZXJ2ZXIg6L+Q6KGM54q25oCBXG4gICAgICovXG4gICAgYXN5bmMgbWNwU3RhdHVzKCk6IFByb21pc2U8TWNwU2VydmVyU3RhdGU+IHtcbiAgICAgICAgcmV0dXJuIG1jcFNlcnZlclN0YXR1cygpO1xuICAgIH0sXG5cbiAgICAvKipcbiAgICAgKiDmo4Dmn6XmianlsZXmm7TmlrDvvIjlr7nmr5QgR2l0SHViIOabtOaWsOa6kOeahCBwYWNrYWdlLmpzb24g54mI5pys77yJXG4gICAgICogQHBhcmFtIHBheWxvYWQgeyBmb3JjZT86IGJvb2xlYW4gfSBmb3JjZT10cnVlIOi3s+i/hyAxIOWwj+aXtue8k+WtmOW8uuWItuiBlOe9kVxuICAgICAqL1xuICAgIGFzeW5jIGNoZWNrVXBkYXRlKHBheWxvYWQ/OiB7IGZvcmNlPzogYm9vbGVhbiB9KTogUHJvbWlzZTxVcGRhdGVDaGVja1Jlc3VsdD4ge1xuICAgICAgICB0cnkge1xuICAgICAgICAgICAgcmV0dXJuIGF3YWl0IGNoZWNrRm9yVXBkYXRlKHBheWxvYWQpO1xuICAgICAgICB9IGNhdGNoIChlOiBhbnkpIHtcbiAgICAgICAgICAgIGNvbnN0IG1lc3NhZ2UgPSBlICYmIGUubWVzc2FnZSA/IGUubWVzc2FnZSA6IFN0cmluZyhlKTtcbiAgICAgICAgICAgIGxvZygnY2hlY2stdXBkYXRlJywgeyBlcnJvcjogbWVzc2FnZSB9LCAnZXJyb3InKTtcbiAgICAgICAgICAgIHJldHVybiB7IG9rOiBmYWxzZSwgY3VycmVudDogU3RyaW5nKChwYWNrYWdlSlNPTiBhcyBhbnkpLnZlcnNpb24gfHwgJycpLCBoYXNVcGRhdGU6IGZhbHNlLCBlcnJvcjogbWVzc2FnZSB9O1xuICAgICAgICB9XG4gICAgfSxcblxuICAgIC8qKlxuICAgICAqIOaJp+ihjOaJqeWxleabtOaWsO+8muS4i+i9vSB6aXAg6KaG55uW5omp5bGV55uu5b2V77yI5YWI6Ieq5Yqo5YGcIE1DUCBTZXJ2ZXLvvInjgIJcbiAgICAgKiDph43ovb3mianlsZXnlLHpnaLmnb/lnKjmi7/liLDmiJDlip/nu5PmnpzlkI7op6blj5HvvIzkuLvov5vnqIvkuI3oh6rlt7EgZGlzYWJsZSDoh6rlt7HjgIJcbiAgICAgKi9cbiAgICBhc3luYyBhcHBseVVwZGF0ZSgpOiBQcm9taXNlPFVwZGF0ZUFwcGx5UmVzdWx0PiB7XG4gICAgICAgIHRyeSB7XG4gICAgICAgICAgICBjb25zdCByZXN1bHQgPSBhd2FpdCBhcHBseVVwZGF0ZU9wKCk7XG4gICAgICAgICAgICBsb2coJ2FwcGx5LXVwZGF0ZScsIHJlc3VsdCk7XG4gICAgICAgICAgICByZXR1cm4gcmVzdWx0O1xuICAgICAgICB9IGNhdGNoIChlOiBhbnkpIHtcbiAgICAgICAgICAgIGNvbnN0IG1lc3NhZ2UgPSBlICYmIGUubWVzc2FnZSA/IGUubWVzc2FnZSA6IFN0cmluZyhlKTtcbiAgICAgICAgICAgIGxvZygnYXBwbHktdXBkYXRlJywgeyBlcnJvcjogbWVzc2FnZSB9LCAnZXJyb3InKTtcbiAgICAgICAgICAgIHJldHVybiB7IG9rOiBmYWxzZSwgZnJvbTogU3RyaW5nKChwYWNrYWdlSlNPTiBhcyBhbnkpLnZlcnNpb24gfHwgJycpLCBlcnJvcjogbWVzc2FnZSB9O1xuICAgICAgICB9XG4gICAgfSxcbn07XG5cbi8qKiDkuLvov5vnqIvku6PnoIHniYjmnKzmiLPvvJrlhpnov5vml6Xlv5fvvIznlKjmnaXnoa7orqTnvJbovpHlmajph4zot5HnmoTmmK/lk6rkuIDku73ku6PnoIEgKi9cbmNvbnN0IE1BSU5fQlVJTERfU1RBTVAgPSBNQUlOX0JVSUxEO1xuXG4vKipcbiAqIOaJqeWxleWQr+WKqFxuICovXG5leHBvcnQgZnVuY3Rpb24gbG9hZCgpIHtcbiAgICBsb2coJ2V4dGVuc2lvbi1sb2FkJywge1xuICAgICAgICBidWlsZDogTUFJTl9CVUlMRF9TVEFNUCxcbiAgICAgICAgbmFtZTogcGFja2FnZUpTT04ubmFtZSxcbiAgICAgICAgdmVyc2lvbjogcGFja2FnZUpTT04udmVyc2lvbixcbiAgICAgICAgbm9kZTogcHJvY2Vzcy52ZXJzaW9uLFxuICAgIH0pO1xuICAgIGVuc3VyZUJyaWRnZSgpO1xufVxuXG4vKipcbiAqIOaJqeWxleWNuOi9vVxuICovXG5leHBvcnQgZnVuY3Rpb24gdW5sb2FkKCkge1xuICAgIHN0b3BQcmV2aWV3cygpO1xuICAgIHN0b3BCdWlsZHMoKTtcbiAgICB2b2lkIHN0b3BNY3BTZXJ2ZXIoKTtcbiAgICBzdG9wQnJpZGdlKCk7XG4gICAgbG9nKCdleHRlbnNpb24tdW5sb2FkJywgeyBuYW1lOiBwYWNrYWdlSlNPTi5uYW1lIH0pO1xufVxuXG4vKipcbiAqIOehruS/neacrOWcsCBIVFRQIOahpeW3suWQr+WKqO+8iOW5guetie+8ieOAglxuICog6Z2i5p2/55qE44CM55u06L+e5qih5byP44CN5Lmf5Lya6LCD55So5a6D77yM6L+Z5qC35LiN6YeN6L295omp5bGV5Lmf6IO96LW35qGl44CCXG4gKi9cbmV4cG9ydCBmdW5jdGlvbiBlbnN1cmVCcmlkZ2UoKSB7XG4gICAgcmV0dXJuIHN0YXJ0QnJpZGdlKCk7XG59XG4iXX0=