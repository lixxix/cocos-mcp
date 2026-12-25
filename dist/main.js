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
const agents_md_1 = require("./agents-md");
const updater_1 = require("./updater");
/**
 * 扩展主进程。
 *
 * 这里是自研 MCP 服务的唯一可信执行端：
 *  - 面板按钮通过消息调用这里的 mcp-start / mcp-stop / mcp-status / agents-md-write；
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
     * 把扩展内 mcp-server/conventions.md 设计规范写入项目根 AGENTS.md（幂等）
     */
    agentsMdWrite() {
        return (0, agents_md_1.writeAgentsMd)();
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
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoibWFpbi5qcyIsInNvdXJjZVJvb3QiOiIiLCJzb3VyY2VzIjpbIi4uL3NvdXJjZS9tYWluLnRzIl0sIm5hbWVzIjpbXSwibWFwcGluZ3MiOiI7Ozs7OztBQTZLQSxvQkFRQztBQUtELHdCQU1DO0FBTUQsb0NBRUM7QUF4TUQsYUFBYTtBQUNiLG1FQUEwQztBQUMxQyw2Q0FBNEQ7QUFDNUQscUNBQStCO0FBQy9CLDZDQUEwQztBQUMxQywyQ0FBeUM7QUFDekMsK0NBQTZDO0FBQzdDLHFDQUE4RDtBQUM5RCwrQ0FBK0Y7QUFDL0YsMkNBQTREO0FBQzVELHVDQUErRztBQUcvRzs7Ozs7Ozs7OztHQVVHO0FBRUgsd0NBQXdDO0FBQzNCLFFBQUEsWUFBWSxHQUFHLDRCQUE0QixDQUFDO0FBRTVDLFFBQUEsT0FBTyxHQUE0QztJQUM1RDs7T0FFRztJQUNILFNBQVM7UUFDTCxNQUFNLENBQUMsS0FBSyxDQUFDLElBQUksQ0FBQyxzQkFBVyxDQUFDLElBQUksQ0FBQyxDQUFDO0lBQ3hDLENBQUM7SUFFRDs7O09BR0c7SUFDSCxLQUFLLENBQUMsWUFBWSxDQUFDLE9BQXlCO1FBQ3hDLE1BQU0sT0FBTyxHQUFHLE9BQU8sSUFBSyxFQUFFLEVBQUUsRUFBRSxFQUFFLEVBQXVCLENBQUM7UUFDNUQsTUFBTSxFQUFFLEdBQUcsT0FBTyxDQUFDLEVBQUUsSUFBSSxFQUFFLENBQUM7UUFDNUIsTUFBTSxNQUFNLEdBQUcsT0FBTyxDQUFDLE1BQU0sSUFBSSxFQUFFLENBQUM7UUFDcEMsTUFBTSxLQUFLLEdBQUcsSUFBSSxDQUFDLEdBQUcsRUFBRSxDQUFDO1FBRXpCLElBQUksTUFBdUIsQ0FBQztRQUM1QixJQUFJLENBQUM7WUFDRCxNQUFNLElBQUksR0FBRyxNQUFNLElBQUEseUJBQVksRUFBQyxFQUFFLEVBQUUsTUFBTSxDQUFDLENBQUM7WUFDNUMsTUFBTSxHQUFHLEVBQUUsRUFBRSxFQUFFLElBQUksRUFBRSxFQUFFLEVBQUUsSUFBSSxFQUFFLElBQUksRUFBRSxJQUFJLENBQUMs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QUFFLEtBQUssRUFBRSxPQUFPLEVBQUUsQ0FBQztRQUMzRixDQUFDO0lBQ0wsQ0FBQztDQUNKLENBQUM7QUFFRixxQ0FBcUM7QUFDckMsTUFBTSxnQkFBZ0IsR0FBRyx1QkFBVSxDQUFDO0FBRXBDOztHQUVHO0FBQ0gsU0FBZ0IsSUFBSTtJQUNoQixJQUFBLFlBQUcsRUFBQyxnQkFBZ0IsRUFBRTtRQUNsQixLQUFLLEVBQUUsZ0JBQWdCO1FBQ3ZCLElBQUksRUFBRSxzQkFBVyxDQUFDLElBQUk7UUFDdEIsT0FBTyxFQUFFLHNCQUFXLENBQUMsT0FBTztRQUM1QixJQUFJLEVBQUUsT0FBTyxDQUFDLE9BQU87S0FDeEIsQ0FBQyxDQUFDO0lBQ0gsWUFBWSxFQUFFLENBQUM7QUFDbkIsQ0FBQztBQUVEOztHQUVHO0FBQ0gsU0FBZ0IsTUFBTTtJQUNsQixJQUFBLDBCQUFZLEdBQUUsQ0FBQztJQUNmLElBQUEsc0JBQVUsR0FBRSxDQUFDO0lBQ2IsS0FBSyxJQUFBLDJCQUFhLEdBQUUsQ0FBQztJQUNyQixJQUFBLG1CQUFVLEdBQUUsQ0FBQztJQUNiLElBQUEsWUFBRyxFQUFDLGtCQUFrQixFQUFFLEVBQUUsSUFBSSxFQUFFLHNCQUFXLENBQUMsSUFBSSxFQUFFLENBQUMsQ0FBQztBQUN4RCxDQUFDO0FBRUQ7OztHQUdHO0FBQ0gsU0FBZ0IsWUFBWTtJQUN4QixPQUFPLElBQUEsb0JBQVcsR0FBRSxDQUFDO0FBQ3pCLENBQUMiLCJzb3VyY2VzQ29udGVudCI6WyIvLyBAdHMtaWdub3JlXG5pbXBvcnQgcGFja2FnZUpTT04gZnJvbSAnLi4vcGFja2FnZS5qc29uJztcbmltcG9ydCB7IGxpc3RPcGVyYXRpb25zLCBydW5PcGVyYXRpb24gfSBmcm9tICcuL29wZXJhdGlvbnMnO1xuaW1wb3J0IHsgbG9nIH0gZnJvbSAnLi9sb2dnZXInO1xuaW1wb3J0IHsgTUFJTl9CVUlMRCB9IGZyb20gJy4vYnVpbGQtaW5mbyc7XG5pbXBvcnQgeyBzdG9wQnVpbGRzIH0gZnJvbSAnLi9idWlsZC1vcHMnO1xuaW1wb3J0IHsgc3RvcFByZXZpZXdzIH0gZnJvbSAnLi9wcmV2aWV3LW9wcyc7XG5pbXBvcnQgeyBzdGFydEJyaWRnZSwgc3RvcEJyaWRnZSwgZ2V0QnJpZGdlIH0gZnJvbSAnLi9icmlkZ2UnO1xuaW1wb3J0IHsgc3RhcnRNY3BTZXJ2ZXIsIHN0b3BNY3BTZXJ2ZXIsIG1jcFNlcnZlclN0YXR1cywgTWNwU2VydmVyU3RhdGUgfSBmcm9tICcuL21jcC1wcm9jZXNzJztcbmltcG9ydCB7IHdyaXRlQWdlbnRzTWQsIEFnZW50c01kUmVzdWx0IH0gZnJvbSAnLi9hZ2VudHMtbWQnO1xuaW1wb3J0IHsgY2hlY2tGb3JVcGRhdGUsIGFwcGx5VXBkYXRlIGFzIGFwcGx5VXBkYXRlT3AsIFVwZGF0ZUNoZWNrUmVzdWx0LCBVcGRhdGVBcHBseVJlc3VsdCB9IGZyb20gJy4vdXBkYXRlcic7XG5pbXBvcnQgeyBPcGVyYXRpb25SZXF1ZXN0LCBPcGVyYXRpb25SZXN1bHQgfSBmcm9tICcuL3R5cGVzJztcblxuLyoqXG4gKiDmianlsZXkuLvov5vnqIvjgIJcbiAqXG4gKiDov5nph4zmmK/oh6rnoJQgTUNQIOacjeWKoeeahOWUr+S4gOWPr+S/oeaJp+ihjOerr++8mlxuICogIC0g6Z2i5p2/5oyJ6ZKu6YCa6L+H5raI5oGv6LCD55So6L+Z6YeM55qEIG1jcC1zdGFydCAvIG1jcC1zdG9wIC8gbWNwLXN0YXR1cyAvIGFnZW50cy1tZC13cml0Ze+8m1xuICogIC0gTUNQIFNlcnZlciDmioogdG9vbCDosIPnlKjnv7vor5HmiJAgeyBvcCwgcGFyYW1zIH3vvIznu4/mnKzlnLAgSFRUUCDmoaXvvIhicmlkZ2UudHPvvIlcbiAqICAgIOWcqOacrOi/m+eoi+WGheebtOaOpeaJp+ihjCBvcGVyYXRpb25z77yI5LiN57uP6L+HIHJ1bi1vcGVyYXRpb24g5raI5oGv77yJ77ybXG4gKiAgLSBydW4tb3BlcmF0aW9uIC8gbGlzdC1vcGVyYXRpb25zIOa2iOaBr+S/neeVmee7meWklumDqOiEmuacrOS4juiwg+ivle+8m1xuICogIC0g5Zy65pmv5pON5L2c5LiA5b6L6YCa6L+HIEVkaXRvci5NZXNzYWdlIOi9rOWPkee7mSBzY2VuZSAvIGFzc2V0LWRiIOWMhe+8jFxuICogICAg5omp5bGV6Ieq5bex5LiN5Y6755u05o6l5pS5IC5zY2VuZSAvIC5wcmVmYWIgLyAuYW5pbSAvIC5tZXRhIOaWh+S7tuOAglxuICovXG5cbi8qKiBydW4tb3BlcmF0aW9uIOaJp+ihjOe7k+aenOeahOW5v+aSreS6i+S7tuWQje+8iOiuoumYheaWueiHquihjOebkeWQrO+8iSAqL1xuZXhwb3J0IGNvbnN0IFJFU1VMVF9FVkVOVCA9ICdjb2Nvcy1tY3A6b3BlcmF0aW9uLXJlc3VsdCc7XG5cbmV4cG9ydCBjb25zdCBtZXRob2RzOiB7IFtrZXk6IHN0cmluZ106ICguLi5hbnk6IGFueSkgPT4gYW55IH0gPSB7XG4gICAgLyoqXG4gICAgICog5omT5byA5omp5bGV6Z2i5p2/XG4gICAgICovXG4gICAgb3BlblBhbmVsKCkge1xuICAgICAgICBFZGl0b3IuUGFuZWwub3BlbihwYWNrYWdlSlNPTi5uYW1lKTtcbiAgICB9LFxuXG4gICAgLyoqXG4gICAgICog57uf5LiA5pON5L2c5YWl5Y+j77ya5omn6KGM5Lu75oSPIG9w77yITUNQIOW3peWFt+m7mOiupOi1sCBIVFRQIOahpe+8jOS4jee7j+i/h+acrOa2iOaBr++8iVxuICAgICAqIEBwYXJhbSBwYXlsb2FkIHsgb3A6IHN0cmluZywgcGFyYW1zPzogb2JqZWN0IH1cbiAgICAgKi9cbiAgICBhc3luYyBydW5PcGVyYXRpb24ocGF5bG9hZDogT3BlcmF0aW9uUmVxdWVzdCk6IFByb21pc2U8T3BlcmF0aW9uUmVzdWx0PiB7XG4gICAgICAgIGNvbnN0IHJlcXVlc3QgPSBwYXlsb2FkIHx8ICh7IG9wOiAnJyB9IGFzIE9wZXJhdGlvblJlcXVlc3QpO1xuICAgICAgICBjb25zdCBvcCA9IHJlcXVlc3Qub3AgfHwgJyc7XG4gICAgICAgIGNvbnN0IHBhcmFtcyA9IHJlcXVlc3QucGFyYW1zIHx8IHt9O1xuICAgICAgICBjb25zdCBzdGFydCA9IERhdGUubm93KCk7XG5cbiAgICAgICAgbGV0IHJlc3VsdDogT3BlcmF0aW9uUmVzdWx0O1xuICAgICAgICB0cnkge1xuICAgICAgICAgICAgY29uc3QgZGF0YSA9IGF3YWl0IHJ1bk9wZXJhdGlvbihvcCwgcGFyYW1zKTtcbiAgICAgICAgICAgIHJlc3VsdCA9IHsgb2s6IHRydWUsIG9wLCBkYXRhLCBjb3N0OiBEYXRlLm5vdygpIC0gc3RhcnQsIHRzOiBEYXRlLm5vdygpIH07XG4gICAgICAgICAgICBsb2coJ3J1bi1vcGVyYXRpb24nLCByZXN1bHQpO1xuICAgICAgICB9IGNhdGNoIChlOiBhbnkpIHtcbiAgICAgICAgICAgIGNvbnN0IG1lc3NhZ2UgPSBlICYmIGUubWVzc2FnZSA/IGUubWVzc2FnZSA6IFN0cmluZyhlKTtcbiAgICAgICAgICAgIHJlc3VsdCA9IHsgb2s6IGZhbHNlLCBvcCwgZXJyb3I6IG1lc3NhZ2UsIGRhdGE6IGU/LmRhdGEsIGNvc3Q6IERhdGUubm93KCkgLSBzdGFydCwgdHM6IERhdGUubm93KCkgfTtcbiAgICAgICAgICAgIGxvZygncnVuLW9wZXJhdGlvbicsIHJlc3VsdCwgJ2Vycm9yJyk7XG4gICAgICAgIH1cblxuICAgICAgICAvLyDmiornu5Pmnpzlub/mkq3lh7rljrvvvJrpnaLmnb/lj6/ku6XorqLpmIXvvIzmnKrmnaXnmoQgTUNQIFNlcnZlciDkuZ/lj6/ku6XorqLpmIVcbiAgICAgICAgdHJ5IHtcbiAgICAgICAgICAgIEVkaXRvci5NZXNzYWdlLmJyb2FkY2FzdChSRVNVTFRfRVZFTlQsIHJlc3VsdCBhcyBhbnkpO1xuICAgICAgICB9IGNhdGNoIChlKSB7XG4gICAgICAgICAgICAvLyDlub/mkq3lpLHotKXkuI3lvbHlk43ov5Tlm57lgLxcbiAgICAgICAgfVxuICAgICAgICByZXR1cm4gcmVzdWx0O1xuICAgIH0sXG5cbiAgICAvKipcbiAgICAgKiDliJflh7rmiYDmnInlj6/nlKjmk43kvZzvvIhNQ1AgdG9vbHMvbGlzdCDnmoTmlbDmja7mupDvvIlcbiAgICAgKi9cbiAgICBsaXN0T3BlcmF0aW9ucygpIHtcbiAgICAgICAgY29uc3QgbGlzdCA9IGxpc3RPcGVyYXRpb25zKCk7XG4gICAgICAgIGxvZygnbGlzdC1vcGVyYXRpb25zJywgbGlzdCk7XG4gICAgICAgIHJldHVybiBsaXN0O1xuICAgIH0sXG5cbiAgICAvKipcbiAgICAgKiDmn6Xor6LmnKzov5vnqIvmjIHmnInnmoQgSFRUUCDmoaXnirbmgIHlkoznq6/lj6Pmlofku7bkvY3nva5cbiAgICAgKi9cbiAgICBicmlkZ2VTdGF0dXMoKSB7XG4gICAgICAgIGNvbnN0IGJyaWRnZSA9IGdldEJyaWRnZSgpO1xuICAgICAgICByZXR1cm4ge1xuICAgICAgICAgICAgcnVubmluZzogISFicmlkZ2UsXG4gICAgICAgICAgICBwb3J0OiBicmlkZ2UgPyBicmlkZ2UucG9ydCA6IG51bGwsXG4gICAgICAgICAgICBmaWxlOiBicmlkZ2UgPyBicmlkZ2UuZmlsZSA6IG51bGwsXG4gICAgICAgICAgICBwcm9qZWN0UGF0aDogYnJpZGdlID8gYnJpZGdlLnByb2plY3RQYXRoIDogbnVsbCxcbiAgICAgICAgICAgIGJ1aWxkOiBicmlkZ2UgPyBicmlkZ2UuYnVpbGQgOiBNQUlOX0JVSUxEX1NUQU1QLFxuICAgICAgICB9O1xuICAgIH0sXG5cbiAgICAvKipcbiAgICAgKiDlkK/liqggbWNwLXNlcnZlciDlrZDov5vnqIvvvIhTdHJlYW1hYmxlIEhUVFDvvIlcbiAgICAgKiBAcGFyYW0gcGF5bG9hZCB7IHBvcnQ/OiBudW1iZXIgfVxuICAgICAqL1xuICAgIGFzeW5jIG1jcFN0YXJ0KHBheWxvYWQ6IHsgcG9ydD86IG51bWJlciB9KTogUHJvbWlzZTx7IG9rOiBib29sZWFuOyBzdGF0ZT86IE1jcFNlcnZlclN0YXRlOyBlcnJvcj86IHN0cmluZyB9PiB7XG4gICAgICAgIGNvbnN0IHBvcnQgPSBOdW1iZXIocGF5bG9hZCAmJiBwYXlsb2FkLnBvcnQpIHx8IDMwMDI7XG4gICAgICAgIGlmICghTnVtYmVyLmlzSW50ZWdlcihwb3J0KSB8fCBwb3J0IDwgMSB8fCBwb3J0ID4gNjU1MzUpIHtcbiAgICAgICAgICAgIHJldHVybiB7IG9rOiBmYWxzZSwgZXJyb3I6IGDpnZ7ms5Xnq6/lj6PvvJoke3BvcnR977yI5YWB6K64IDEgLSA2NTUzNe+8iWAgfTtcbiAgICAgICAgfVxuICAgICAgICB0cnkge1xuICAgICAgICAgICAgY29uc3Qgc3RhdGUgPSBhd2FpdCBzdGFydE1jcFNlcnZlcihwb3J0KTtcbiAgICAgICAgICAgIHJldHVybiB7IG9rOiB0cnVlLCBzdGF0ZSB9O1xuICAgICAgICB9IGNhdGNoIChlOiBhbnkpIHtcbiAgICAgICAgICAgIGNvbnN0IG1lc3NhZ2UgPSBlICYmIGUubWVzc2FnZSA/IGUubWVzc2FnZSA6IFN0cmluZyhlKTtcbiAgICAgICAgICAgIGxvZygnbWNwLXN0YXJ0JywgeyBvazogZmFsc2UsIHBvcnQsIGVycm9yOiBtZXNzYWdlIH0sICdlcnJvcicpO1xuICAgICAgICAgICAgcmV0dXJuIHsgb2s6IGZhbHNlLCBlcnJvcjogbWVzc2FnZSB9O1xuICAgICAgICB9XG4gICAgfSxcblxuICAgIC8qKlxuICAgICAqIOWBnOatoiBtY3Atc2VydmVyIOWtkOi/m+eoi1xuICAgICAqL1xuICAgIGFzeW5jIG1jcFN0b3AoKTogUHJvbWlzZTx7IG9rOiBib29sZWFuOyBzdGF0ZT86IE1jcFNlcnZlclN0YXRlOyBlcnJvcj86IHN0cmluZyB9PiB7XG4gICAgICAgIHRyeSB7XG4gICAgICAgICAgICBjb25zdCBzdGF0ZSA9IGF3YWl0IHN0b3BNY3BTZXJ2ZXIoKTtcbiAgICAgICAgICAgIHJldHVybiB7IG9rOiB0cnVlLCBzdGF0ZSB9O1xuICAgICAgICB9IGNhdGNoIChlOiBhbnkpIHtcbiAgICAgICAgICAgIGNvbnN0IG1lc3NhZ2UgPSBlICYmIGUubWVzc2FnZSA/IGUubWVzc2FnZSA6IFN0cmluZyhlKTtcbiAgICAgICAgICAgIGxvZygnbWNwLXN0b3AnLCB7IG9rOiBmYWxzZSwgZXJyb3I6IG1lc3NhZ2UgfSwgJ2Vycm9yJyk7XG4gICAgICAgICAgICByZXR1cm4geyBvazogZmFsc2UsIGVycm9yOiBtZXNzYWdlIH07XG4gICAgICAgIH1cbiAgICB9LFxuXG4gICAgLyoqXG4gICAgICog5p+l6K+iIG1jcC1zZXJ2ZXIg6L+Q6KGM54q25oCBXG4gICAgICovXG4gICAgYXN5bmMgbWNwU3RhdHVzKCk6IFByb21pc2U8TWNwU2VydmVyU3RhdGU+IHtcbiAgICAgICAgcmV0dXJuIG1jcFNlcnZlclN0YXR1cygpO1xuICAgIH0sXG5cbiAgICAvKipcbiAgICAgKiDmiormianlsZXlhoUgbWNwLXNlcnZlci9jb252ZW50aW9ucy5tZCDorr7orqHop4TojIPlhpnlhaXpobnnm67moLkgQUdFTlRTLm1k77yI5bmC562J77yJXG4gICAgICovXG4gICAgYWdlbnRzTWRXcml0ZSgpOiBBZ2VudHNNZFJlc3VsdCB7XG4gICAgICAgIHJldHVybiB3cml0ZUFnZW50c01kKCk7XG4gICAgfSxcblxuICAgIC8qKlxuICAgICAqIOajgOafpeaJqeWxleabtOaWsO+8iOWvueavlCBHaXRIdWIg5pu05paw5rqQ55qEIHBhY2thZ2UuanNvbiDniYjmnKzvvIlcbiAgICAgKiBAcGFyYW0gcGF5bG9hZCB7IGZvcmNlPzogYm9vbGVhbiB9IGZvcmNlPXRydWUg6Lez6L+HIDEg5bCP5pe257yT5a2Y5by65Yi26IGU572RXG4gICAgICovXG4gICAgYXN5bmMgY2hlY2tVcGRhdGUocGF5bG9hZD86IHsgZm9yY2U/OiBib29sZWFuIH0pOiBQcm9taXNlPFVwZGF0ZUNoZWNrUmVzdWx0PiB7XG4gICAgICAgIHRyeSB7XG4gICAgICAgICAgICByZXR1cm4gYXdhaXQgY2hlY2tGb3JVcGRhdGUocGF5bG9hZCk7XG4gICAgICAgIH0gY2F0Y2ggKGU6IGFueSkge1xuICAgICAgICAgICAgY29uc3QgbWVzc2FnZSA9IGUgJiYgZS5tZXNzYWdlID8gZS5tZXNzYWdlIDogU3RyaW5nKGUpO1xuICAgICAgICAgICAgbG9nKCdjaGVjay11cGRhdGUnLCB7IGVycm9yOiBtZXNzYWdlIH0sICdlcnJvcicpO1xuICAgICAgICAgICAgcmV0dXJuIHsgb2s6IGZhbHNlLCBjdXJyZW50OiBTdHJpbmcoKHBhY2thZ2VKU09OIGFzIGFueSkudmVyc2lvbiB8fCAnJyksIGhhc1VwZGF0ZTogZmFsc2UsIGVycm9yOiBtZXNzYWdlIH07XG4gICAgICAgIH1cbiAgICB9LFxuXG4gICAgLyoqXG4gICAgICog5omn6KGM5omp5bGV5pu05paw77ya5LiL6L29IHppcCDopobnm5bmianlsZXnm67lvZXvvIjlhYjoh6rliqjlgZwgTUNQIFNlcnZlcu+8ieOAglxuICAgICAqIOmHjei9veaJqeWxleeUsemdouadv+WcqOaLv+WIsOaIkOWKn+e7k+aenOWQjuinpuWPke+8jOS4u+i/m+eoi+S4jeiHquW3sSBkaXNhYmxlIOiHquW3seOAglxuICAgICAqL1xuICAgIGFzeW5jIGFwcGx5VXBkYXRlKCk6IFByb21pc2U8VXBkYXRlQXBwbHlSZXN1bHQ+IHtcbiAgICAgICAgdHJ5IHtcbiAgICAgICAgICAgIGNvbnN0IHJlc3VsdCA9IGF3YWl0IGFwcGx5VXBkYXRlT3AoKTtcbiAgICAgICAgICAgIGxvZygnYXBwbHktdXBkYXRlJywgcmVzdWx0KTtcbiAgICAgICAgICAgIHJldHVybiByZXN1bHQ7XG4gICAgICAgIH0gY2F0Y2ggKGU6IGFueSkge1xuICAgICAgICAgICAgY29uc3QgbWVzc2FnZSA9IGUgJiYgZS5tZXNzYWdlID8gZS5tZXNzYWdlIDogU3RyaW5nKGUpO1xuICAgICAgICAgICAgbG9nKCdhcHBseS11cGRhdGUnLCB7IGVycm9yOiBtZXNzYWdlIH0sICdlcnJvcicpO1xuICAgICAgICAgICAgcmV0dXJuIHsgb2s6IGZhbHNlLCBmcm9tOiBTdHJpbmcoKHBhY2thZ2VKU09OIGFzIGFueSkudmVyc2lvbiB8fCAnJyksIGVycm9yOiBtZXNzYWdlIH07XG4gICAgICAgIH1cbiAgICB9LFxufTtcblxuLyoqIOS4u+i/m+eoi+S7o+eggeeJiOacrOaIs++8muWGmei/m+aXpeW/l++8jOeUqOadpeehruiupOe8lui+keWZqOmHjOi3keeahOaYr+WTquS4gOS7veS7o+eggSAqL1xuY29uc3QgTUFJTl9CVUlMRF9TVEFNUCA9IE1BSU5fQlVJTEQ7XG5cbi8qKlxuICog5omp5bGV5ZCv5YqoXG4gKi9cbmV4cG9ydCBmdW5jdGlvbiBsb2FkKCkge1xuICAgIGxvZygnZXh0ZW5zaW9uLWxvYWQnLCB7XG4gICAgICAgIGJ1aWxkOiBNQUlOX0JVSUxEX1NUQU1QLFxuICAgICAgICBuYW1lOiBwYWNrYWdlSlNPTi5uYW1lLFxuICAgICAgICB2ZXJzaW9uOiBwYWNrYWdlSlNPTi52ZXJzaW9uLFxuICAgICAgICBub2RlOiBwcm9jZXNzLnZlcnNpb24sXG4gICAgfSk7XG4gICAgZW5zdXJlQnJpZGdlKCk7XG59XG5cbi8qKlxuICog5omp5bGV5Y246L29XG4gKi9cbmV4cG9ydCBmdW5jdGlvbiB1bmxvYWQoKSB7XG4gICAgc3RvcFByZXZpZXdzKCk7XG4gICAgc3RvcEJ1aWxkcygpO1xuICAgIHZvaWQgc3RvcE1jcFNlcnZlcigpO1xuICAgIHN0b3BCcmlkZ2UoKTtcbiAgICBsb2coJ2V4dGVuc2lvbi11bmxvYWQnLCB7IG5hbWU6IHBhY2thZ2VKU09OLm5hbWUgfSk7XG59XG5cbi8qKlxuICog56Gu5L+d5pys5ZywIEhUVFAg5qGl5bey5ZCv5Yqo77yI5bmC562J77yJ44CCXG4gKiDpnaLmnb/nmoTjgIznm7Tov57mqKHlvI/jgI3kuZ/kvJrosIPnlKjlroPvvIzov5nmoLfkuI3ph43ovb3mianlsZXkuZ/og73otbfmoaXjgIJcbiAqL1xuZXhwb3J0IGZ1bmN0aW9uIGVuc3VyZUJyaWRnZSgpIHtcbiAgICByZXR1cm4gc3RhcnRCcmlkZ2UoKTtcbn1cbiJdfQ==