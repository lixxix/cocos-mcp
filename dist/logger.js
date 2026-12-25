"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.setLogDir = setLogDir;
exports.getLogDir = getLogDir;
exports.getLogFile = getLogFile;
exports.log = log;
const fs_1 = require("fs");
const path_1 = require("path");
/**
 * 日志工具：同时输出到编辑器控制台与本地文件。
 * 文件落在 <项目>/temp/cocos-mcp/ipc.log，方便用命令行核对每一步的结果。
 */
let cachedLogFile = '';
let logDirOverride = '';
/** 强制指定日志目录（面板进程用，因为面板拿到的 Editor API 可能不含 Project） */
function setLogDir(dir) {
    if (dir && dir !== logDirOverride) {
        logDirOverride = dir;
        cachedLogFile = '';
    }
}
function stringify(payload) {
    if (payload === undefined)
        return '';
    if (typeof payload === 'string')
        return payload;
    try {
        return JSON.stringify(payload, (key, value) => {
            if (/^(?:token|authorization|cookie|password|secret|base64|pairingKey)$/i.test(key))
                return '[omitted]';
            return value;
        }, 2);
    }
    catch (e) {
        return String(payload);
    }
}
/**
 * 日志目录：<项目>/temp/cocos-mcp/
 *
 * 优先用 Editor.Project.path；拿不到时（例如面板进程、刚被重新 require 的模块副本）
 * 就从本模块自身位置往上数：<扩展>/dist/logger.js -> <项目>。
 * 保证主进程、面板进程、直连模式新加载的模块副本都写到同一个文件。
 */
function getLogDir() {
    var _a;
    if (logDirOverride)
        return logDirOverride;
    const editor = typeof Editor !== 'undefined' ? Editor : null;
    if ((_a = editor === null || editor === void 0 ? void 0 : editor.Project) === null || _a === void 0 ? void 0 : _a.path) {
        return (0, path_1.join)(editor.Project.path, 'temp', 'cocos-mcp');
    }
    return (0, path_1.join)(__dirname, '..', '..', '..', 'temp', 'cocos-mcp');
}
/** 日志文件路径 */
function getLogFile() {
    if (!cachedLogFile) {
        const dir = getLogDir();
        try {
            (0, fs_1.mkdirSync)(dir, { recursive: true });
        }
        catch (e) {
            // 目录创建失败不影响主流程
        }
        cachedLogFile = (0, path_1.join)(dir, 'ipc.log');
    }
    return cachedLogFile;
}
/**
 * 打印一条日志。
 * @param scope 作用域，例如 operations / scene-script
 * @param payload 附带数据（会被 JSON 序列化）
 * @param level info | warn | error
 */
function log(scope, payload, level = 'info') {
    const time = new Date().toLocaleString('zh-CN', { hour12: false });
    const body = payload === undefined ? '' : `\n${stringify(payload)}`;
    const line = `[${time}] [${level.toUpperCase()}] [${scope}]${body}\n`;
    if (level === 'error') {
        console.error(line);
    }
    else if (level === 'warn') {
        console.warn(line);
    }
    else {
        console.log(line);
    }
    try {
        (0, fs_1.appendFileSync)(getLogFile(), line, 'utf8');
    }
    catch (e) {
        // 写文件失败不影响主流程
    }
}
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoibG9nZ2VyLmpzIiwic291cmNlUm9vdCI6IiIsInNvdXJjZXMiOlsiLi4vc291cmNlL2xvZ2dlci50cyJdLCJuYW1lcyI6W10sIm1hcHBpbmdzIjoiOztBQVlBLDhCQUtDO0FBc0JELDhCQU9DO0FBR0QsZ0NBV0M7QUFRRCxrQkFrQkM7QUF0RkQsMkJBQStDO0FBQy9DLCtCQUE0QjtBQUU1Qjs7O0dBR0c7QUFFSCxJQUFJLGFBQWEsR0FBRyxFQUFFLENBQUM7QUFDdkIsSUFBSSxjQUFjLEdBQUcsRUFBRSxDQUFDO0FBRXhCLHNEQUFzRDtBQUN0RCxTQUFnQixTQUFTLENBQUMsR0FBVztJQUNqQyxJQUFJLEdBQUcsSUFBSSxHQUFHLEtBQUssY0FBYyxFQUFFLENBQUM7UUFDaEMsY0FBYyxHQUFHLEdBQUcsQ0FBQztRQUNyQixhQUFhLEdBQUcsRUFBRSxDQUFDO0lBQ3ZCLENBQUM7QUFDTCxDQUFDO0FBRUQsU0FBUyxTQUFTLENBQUMsT0FBWTtJQUMzQixJQUFJLE9BQU8sS0FBSyxTQUFTO1FBQUUsT0FBTyxFQUFFLENBQUM7SUFDckMsSUFBSSxPQUFPLE9BQU8sS0FBSyxRQUFRO1FBQUUsT0FBTyxPQUFPLENBQUM7SUFDaEQsSUFBSSxDQUFDO1FBQ0QsT0FBTyxJQUFJLENBQUMsU0FBUyxDQUFDLE9BQU8sRUFBRSxDQUFDLEdBQUcsRUFBRSxLQUFLLEVBQUUsRUFBRTtZQUMxQyxJQUFJLHFFQUFxRSxDQUFDLElBQUksQ0FBQyxHQUFHLENBQUM7Z0JBQUUsT0FBTyxXQUFXLENBQUM7WUFDeEcsT0FBTyxLQUFLLENBQUM7UUFDakIsQ0FBQyxFQUFFLENBQUMsQ0FBQyxDQUFDO0lBQ1YsQ0FBQztJQUFDLE9BQU8sQ0FBQyxFQUFFLENBQUM7UUFDVCxPQUFPLE1BQU0sQ0FBQyxPQUFPLENBQUMsQ0FBQztJQUMzQixDQUFDO0FBQ0wsQ0FBQztBQUVEOzs7Ozs7R0FNRztBQUNILFNBQWdCLFNBQVM7O0lBQ3JCLElBQUksY0FBYztRQUFFLE9BQU8sY0FBYyxDQUFDO0lBQzFDLE1BQU0sTUFBTSxHQUFHLE9BQU8sTUFBTSxLQUFLLFdBQVcsQ0FBQyxDQUFDLENBQUUsTUFBYyxDQUFDLENBQUMsQ0FBQyxJQUFJLENBQUM7SUFDdEUsSUFBSSxNQUFBLE1BQU0sYUFBTixNQUFNLHVCQUFOLE1BQU0sQ0FBRSxPQUFPLDBDQUFFLElBQUksRUFBRSxDQUFDO1FBQ3hCLE9BQU8sSUFBQSxXQUFJLEVBQUMsTUFBTSxDQUFDLE9BQU8sQ0FBQyxJQUFJLEVBQUUsTUFBTSxFQUFFLFdBQVcsQ0FBQyxDQUFDO0lBQzFELENBQUM7SUFDRCxPQUFPLElBQUEsV0FBSSxFQUFDLFNBQVMsRUFBRSxJQUFJLEVBQUUsSUFBSSxFQUFFLElBQUksRUFBRSxNQUFNLEVBQUUsV0FBVyxDQUFDLENBQUM7QUFDbEUsQ0FBQztBQUVELGFBQWE7QUFDYixTQUFnQixVQUFVO0lBQ3RCLElBQUksQ0FBQyxhQUFhLEVBQUUsQ0FBQztRQUNqQixNQUFNLEdBQUcsR0FBRyxTQUFTLEVBQUUsQ0FBQztRQUN4QixJQUFJLENBQUM7WUFDRCxJQUFBLGNBQVMsRUFBQyxHQUFHLEVBQUUsRUFBRSxTQUFTLEVBQUUsSUFBSSxFQUFFLENBQUMsQ0FBQztRQUN4QyxDQUFDO1FBQUMsT0FBTyxDQUFDLEVBQUUsQ0FBQztZQUNULGVBQWU7UUFDbkIsQ0FBQztRQUNELGFBQWEsR0FBRyxJQUFBLFdBQUksRUFBQyxHQUFHLEVBQUUsU0FBUyxDQUFDLENBQUM7SUFDekMsQ0FBQztJQUNELE9BQU8sYUFBYSxDQUFDO0FBQ3pCLENBQUM7QUFFRDs7Ozs7R0FLRztBQUNILFNBQWdCLEdBQUcsQ0FBQyxLQUFhLEVBQUUsT0FBYSxFQUFFLFFBQW1DLE1BQU07SUFDdkYsTUFBTSxJQUFJLEdBQUcsSUFBSSxJQUFJLEVBQUUsQ0FBQyxjQUFjLENBQUMsT0FBTyxFQUFFLEVBQUUsTUFBTSxFQUFFLEtBQUssRUFBRSxDQUFDLENBQUM7SUFDbkUsTUFBTSxJQUFJLEdBQUcsT0FBTyxLQUFLLFNBQVMsQ0FBQyxDQUFDLENBQUMsRUFBRSxDQUFDLENBQUMsQ0FBQyxLQUFLLFNBQVMsQ0FBQyxPQUFPLENBQUMsRUFBRSxDQUFDO0lBQ3BFLE1BQU0sSUFBSSxHQUFHLElBQUksSUFBSSxNQUFNLEtBQUssQ0FBQyxXQUFXLEVBQUUsTUFBTSxLQUFLLElBQUksSUFBSSxJQUFJLENBQUM7SUFFdEUsSUFBSSxLQUFLLEtBQUssT0FBTyxFQUFFLENBQUM7UUFDcEIsT0FBTyxDQUFDLEtBQUssQ0FBQyxJQUFJLENBQUMsQ0FBQztJQUN4QixDQUFDO1NBQU0sSUFBSSxLQUFLLEtBQUssTUFBTSxFQUFFLENBQUM7UUFDMUIsT0FBTyxDQUFDLElBQUksQ0FBQyxJQUFJLENBQUMsQ0FBQztJQUN2QixDQUFDO1NBQU0sQ0FBQztRQUNKLE9BQU8sQ0FBQyxHQUFHLENBQUMsSUFBSSxDQUFDLENBQUM7SUFDdEIsQ0FBQztJQUVELElBQUksQ0FBQztRQUNELElBQUEsbUJBQWMsRUFBQyxVQUFVLEVBQUUsRUFBRSxJQUFJLEVBQUUsTUFBTSxDQUFDLENBQUM7SUFDL0MsQ0FBQztJQUFDLE9BQU8sQ0FBQyxFQUFFLENBQUM7UUFDVCxjQUFjO0lBQ2xCLENBQUM7QUFDTCxDQUFDIiwic291cmNlc0NvbnRlbnQiOlsiaW1wb3J0IHsgYXBwZW5kRmlsZVN5bmMsIG1rZGlyU3luYyB9IGZyb20gJ2ZzJztcbmltcG9ydCB7IGpvaW4gfSBmcm9tICdwYXRoJztcblxuLyoqXG4gKiDml6Xlv5flt6XlhbfvvJrlkIzml7bovpPlh7rliLDnvJbovpHlmajmjqfliLblj7DkuI7mnKzlnLDmlofku7bjgIJcbiAqIOaWh+S7tuiQveWcqCA86aG555uuPi90ZW1wL2NvY29zLW1jcC9pcGMubG9n77yM5pa55L6/55So5ZG95Luk6KGM5qC45a+55q+P5LiA5q2l55qE57uT5p6c44CCXG4gKi9cblxubGV0IGNhY2hlZExvZ0ZpbGUgPSAnJztcbmxldCBsb2dEaXJPdmVycmlkZSA9ICcnO1xuXG4vKiog5by65Yi25oyH5a6a5pel5b+X55uu5b2V77yI6Z2i5p2/6L+b56iL55So77yM5Zug5Li66Z2i5p2/5ou/5Yiw55qEIEVkaXRvciBBUEkg5Y+v6IO95LiN5ZCrIFByb2plY3TvvIkgKi9cbmV4cG9ydCBmdW5jdGlvbiBzZXRMb2dEaXIoZGlyOiBzdHJpbmcpOiB2b2lkIHtcbiAgICBpZiAoZGlyICYmIGRpciAhPT0gbG9nRGlyT3ZlcnJpZGUpIHtcbiAgICAgICAgbG9nRGlyT3ZlcnJpZGUgPSBkaXI7XG4gICAgICAgIGNhY2hlZExvZ0ZpbGUgPSAnJztcbiAgICB9XG59XG5cbmZ1bmN0aW9uIHN0cmluZ2lmeShwYXlsb2FkOiBhbnkpOiBzdHJpbmcge1xuICAgIGlmIChwYXlsb2FkID09PSB1bmRlZmluZWQpIHJldHVybiAnJztcbiAgICBpZiAodHlwZW9mIHBheWxvYWQgPT09ICdzdHJpbmcnKSByZXR1cm4gcGF5bG9hZDtcbiAgICB0cnkge1xuICAgICAgICByZXR1cm4gSlNPTi5zdHJpbmdpZnkocGF5bG9hZCwgKGtleSwgdmFsdWUpID0+IHtcbiAgICAgICAgICAgIGlmICgvXig/OnRva2VufGF1dGhvcml6YXRpb258Y29va2llfHBhc3N3b3JkfHNlY3JldHxiYXNlNjR8cGFpcmluZ0tleSkkL2kudGVzdChrZXkpKSByZXR1cm4gJ1tvbWl0dGVkXSc7XG4gICAgICAgICAgICByZXR1cm4gdmFsdWU7XG4gICAgICAgIH0sIDIpO1xuICAgIH0gY2F0Y2ggKGUpIHtcbiAgICAgICAgcmV0dXJuIFN0cmluZyhwYXlsb2FkKTtcbiAgICB9XG59XG5cbi8qKlxuICog5pel5b+X55uu5b2V77yaPOmhueebrj4vdGVtcC9jb2Nvcy1tY3AvXG4gKlxuICog5LyY5YWI55SoIEVkaXRvci5Qcm9qZWN0LnBhdGjvvJvmi7/kuI3liLDml7bvvIjkvovlpoLpnaLmnb/ov5vnqIvjgIHliJrooqvph43mlrAgcmVxdWlyZSDnmoTmqKHlnZflia/mnKzvvIlcbiAqIOWwseS7juacrOaooeWdl+iHqui6q+S9jee9ruW+gOS4iuaVsO+8mjzmianlsZU+L2Rpc3QvbG9nZ2VyLmpzIC0+IDzpobnnm64+44CCXG4gKiDkv53or4HkuLvov5vnqIvjgIHpnaLmnb/ov5vnqIvjgIHnm7Tov57mqKHlvI/mlrDliqDovb3nmoTmqKHlnZflia/mnKzpg73lhpnliLDlkIzkuIDkuKrmlofku7bjgIJcbiAqL1xuZXhwb3J0IGZ1bmN0aW9uIGdldExvZ0RpcigpOiBzdHJpbmcge1xuICAgIGlmIChsb2dEaXJPdmVycmlkZSkgcmV0dXJuIGxvZ0Rpck92ZXJyaWRlO1xuICAgIGNvbnN0IGVkaXRvciA9IHR5cGVvZiBFZGl0b3IgIT09ICd1bmRlZmluZWQnID8gKEVkaXRvciBhcyBhbnkpIDogbnVsbDtcbiAgICBpZiAoZWRpdG9yPy5Qcm9qZWN0Py5wYXRoKSB7XG4gICAgICAgIHJldHVybiBqb2luKGVkaXRvci5Qcm9qZWN0LnBhdGgsICd0ZW1wJywgJ2NvY29zLW1jcCcpO1xuICAgIH1cbiAgICByZXR1cm4gam9pbihfX2Rpcm5hbWUsICcuLicsICcuLicsICcuLicsICd0ZW1wJywgJ2NvY29zLW1jcCcpO1xufVxuXG4vKiog5pel5b+X5paH5Lu26Lev5b6EICovXG5leHBvcnQgZnVuY3Rpb24gZ2V0TG9nRmlsZSgpOiBzdHJpbmcge1xuICAgIGlmICghY2FjaGVkTG9nRmlsZSkge1xuICAgICAgICBjb25zdCBkaXIgPSBnZXRMb2dEaXIoKTtcbiAgICAgICAgdHJ5IHtcbiAgICAgICAgICAgIG1rZGlyU3luYyhkaXIsIHsgcmVjdXJzaXZlOiB0cnVlIH0pO1xuICAgICAgICB9IGNhdGNoIChlKSB7XG4gICAgICAgICAgICAvLyDnm67lvZXliJvlu7rlpLHotKXkuI3lvbHlk43kuLvmtYHnqItcbiAgICAgICAgfVxuICAgICAgICBjYWNoZWRMb2dGaWxlID0gam9pbihkaXIsICdpcGMubG9nJyk7XG4gICAgfVxuICAgIHJldHVybiBjYWNoZWRMb2dGaWxlO1xufVxuXG4vKipcbiAqIOaJk+WNsOS4gOadoeaXpeW/l+OAglxuICogQHBhcmFtIHNjb3BlIOS9nOeUqOWfn++8jOS+i+WmgiBvcGVyYXRpb25zIC8gc2NlbmUtc2NyaXB0XG4gKiBAcGFyYW0gcGF5bG9hZCDpmYTluKbmlbDmja7vvIjkvJrooqsgSlNPTiDluo/liJfljJbvvIlcbiAqIEBwYXJhbSBsZXZlbCBpbmZvIHwgd2FybiB8IGVycm9yXG4gKi9cbmV4cG9ydCBmdW5jdGlvbiBsb2coc2NvcGU6IHN0cmluZywgcGF5bG9hZD86IGFueSwgbGV2ZWw6ICdpbmZvJyB8ICd3YXJuJyB8ICdlcnJvcicgPSAnaW5mbycpOiB2b2lkIHtcbiAgICBjb25zdCB0aW1lID0gbmV3IERhdGUoKS50b0xvY2FsZVN0cmluZygnemgtQ04nLCB7IGhvdXIxMjogZmFsc2UgfSk7XG4gICAgY29uc3QgYm9keSA9IHBheWxvYWQgPT09IHVuZGVmaW5lZCA/ICcnIDogYFxcbiR7c3RyaW5naWZ5KHBheWxvYWQpfWA7XG4gICAgY29uc3QgbGluZSA9IGBbJHt0aW1lfV0gWyR7bGV2ZWwudG9VcHBlckNhc2UoKX1dIFske3Njb3BlfV0ke2JvZHl9XFxuYDtcblxuICAgIGlmIChsZXZlbCA9PT0gJ2Vycm9yJykge1xuICAgICAgICBjb25zb2xlLmVycm9yKGxpbmUpO1xuICAgIH0gZWxzZSBpZiAobGV2ZWwgPT09ICd3YXJuJykge1xuICAgICAgICBjb25zb2xlLndhcm4obGluZSk7XG4gICAgfSBlbHNlIHtcbiAgICAgICAgY29uc29sZS5sb2cobGluZSk7XG4gICAgfVxuXG4gICAgdHJ5IHtcbiAgICAgICAgYXBwZW5kRmlsZVN5bmMoZ2V0TG9nRmlsZSgpLCBsaW5lLCAndXRmOCcpO1xuICAgIH0gY2F0Y2ggKGUpIHtcbiAgICAgICAgLy8g5YaZ5paH5Lu25aSx6LSl5LiN5b2x5ZON5Li75rWB56iLXG4gICAgfVxufVxuIl19