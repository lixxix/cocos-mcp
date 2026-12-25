"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.scheduleReload = scheduleReload;
const fs_1 = require("fs");
const path_1 = require("path");
const logger_1 = require("./logger");
const mcp_process_1 = require("./mcp-process");
let scheduled = false;
// Only this project's own package can be reloaded. No path, command or
// script is accepted from the caller. Return before disconnecting the bridge.
async function scheduleReload() {
    if (scheduled)
        throw Error('重载已经排队');
    const api = Editor.Package;
    const location = api.getPath('cocos-mcp');
    if (!location ||
        (0, fs_1.realpathSync)(location) !== (0, fs_1.realpathSync)((0, path_1.resolve)(__dirname, '..')) ||
        (0, fs_1.realpathSync)(location) !== (0, fs_1.realpathSync)((0, path_1.join)(Editor.Project.path, 'extensions', 'cocos-mcp')))
        throw Error('仅允许重载当前工程的 cocos-mcp');
    if (await Editor.Message.request('scene', 'query-dirty'))
        throw Error('当前场景有未保存修改，请先保存');
    const status = await (0, mcp_process_1.mcpServerStatus)();
    const restart = status.owned && status.running ? status.port : null;
    scheduled = true;
    setTimeout(async () => {
        try {
            if (restart)
                await (0, mcp_process_1.stopMcpServer)();
            await api.disable(location);
            await api.enable(location);
            if (restart) {
                for (let attempt = 0; attempt < 10; attempt++) {
                    await new Promise((r) => setTimeout(r, 400));
                    try {
                        const result = await Editor.Message.request('cocos-mcp', 'mcp-start', {
                            port: restart,
                        });
                        if (result === null || result === void 0 ? void 0 : result.ok)
                            return;
                    }
                    catch (_a) {
                        /* Wait for the replacement main module. */
                    }
                }
                throw Error('插件已重载，请在面板检查服务状态');
            }
        }
        catch (err) {
            (0, logger_1.log)('reload', String(err), 'error');
        }
        finally {
            scheduled = false;
        }
    }, 500);
    return { scheduled: true, restartPort: restart, notice: '请重新连接并核对 editor_info 和工具清单' };
}
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoicmVsb2FkLmpzIiwic291cmNlUm9vdCI6IiIsInNvdXJjZXMiOlsiLi4vc291cmNlL3JlbG9hZC50cyJdLCJuYW1lcyI6W10sIm1hcHBpbmdzIjoiOztBQVFBLHdDQXdDQztBQWhERCwyQkFBa0M7QUFDbEMsK0JBQXFDO0FBQ3JDLHFDQUErQjtBQUMvQiwrQ0FBK0Q7QUFFL0QsSUFBSSxTQUFTLEdBQUcsS0FBSyxDQUFDO0FBQ3RCLHVFQUF1RTtBQUN2RSw4RUFBOEU7QUFDdkUsS0FBSyxVQUFVLGNBQWM7SUFDaEMsSUFBSSxTQUFTO1FBQUUsTUFBTSxLQUFLLENBQUMsUUFBUSxDQUFDLENBQUM7SUFDckMsTUFBTSxHQUFHLEdBQUcsTUFBTSxDQUFDLE9BQU8sQ0FBQztJQUMzQixNQUFNLFFBQVEsR0FBRyxHQUFHLENBQUMsT0FBTyxDQUFDLFdBQVcsQ0FBQyxDQUFDO0lBQzFDLElBQ0ksQ0FBQyxRQUFRO1FBQ1QsSUFBQSxpQkFBWSxFQUFDLFFBQVEsQ0FBQyxLQUFLLElBQUEsaUJBQVksRUFBQyxJQUFBLGNBQU8sRUFBQyxTQUFTLEVBQUUsSUFBSSxDQUFDLENBQUM7UUFDakUsSUFBQSxpQkFBWSxFQUFDLFFBQVEsQ0FBQyxLQUFLLElBQUEsaUJBQVksRUFBQyxJQUFBLFdBQUksRUFBQyxNQUFNLENBQUMsT0FBTyxDQUFDLElBQUksRUFBRSxZQUFZLEVBQUUsV0FBVyxDQUFDLENBQUM7UUFFN0YsTUFBTSxLQUFLLENBQUMsc0JBQXNCLENBQUMsQ0FBQztJQUN4QyxJQUFJLE1BQU0sTUFBTSxDQUFDLE9BQU8sQ0FBQyxPQUFPLENBQUMsT0FBTyxFQUFFLGFBQWEsQ0FBQztRQUFFLE1BQU0sS0FBSyxDQUFDLGlCQUFpQixDQUFDLENBQUM7SUFDekYsTUFBTSxNQUFNLEdBQUcsTUFBTSxJQUFBLDZCQUFlLEdBQUUsQ0FBQztJQUN2QyxNQUFNLE9BQU8sR0FBRyxNQUFNLENBQUMsS0FBSyxJQUFJLE1BQU0sQ0FBQyxPQUFPLENBQUMsQ0FBQyxDQUFDLE1BQU0sQ0FBQyxJQUFJLENBQUMsQ0FBQyxDQUFDLElBQUksQ0FBQztJQUNwRSxTQUFTLEdBQUcsSUFBSSxDQUFDO0lBQ2pCLFVBQVUsQ0FBQyxLQUFLLElBQUksRUFBRTtRQUNsQixJQUFJLENBQUM7WUFDRCxJQUFJLE9BQU87Z0JBQUUsTUFBTSxJQUFBLDJCQUFhLEdBQUUsQ0FBQztZQUNuQyxNQUFNLEdBQUcsQ0FBQyxPQUFPLENBQUMsUUFBUSxDQUFDLENBQUM7WUFDNUIsTUFBTSxHQUFHLENBQUMsTUFBTSxDQUFDLFFBQVEsQ0FBQyxDQUFDO1lBQzNCLElBQUksT0FBTyxFQUFFLENBQUM7Z0JBQ1YsS0FBSyxJQUFJLE9BQU8sR0FBRyxDQUFDLEVBQUUsT0FBTyxHQUFHLEVBQUUsRUFBRSxPQUFPLEVBQUUsRUFBRSxDQUFDO29CQUM1QyxNQUFNLElBQUksT0FBTyxDQUFDLENBQUMsQ0FBQyxFQUFFLEVBQUUsQ0FBQyxVQUFVLENBQUMsQ0FBQyxFQUFFLEdBQUcsQ0FBQyxDQUFDLENBQUM7b0JBQzdDLElBQUksQ0FBQzt3QkFDRCxNQUFNLE1BQU0sR0FBRyxNQUFPLE1BQU0sQ0FBQyxPQUFPLENBQUMsT0FBZSxDQUFDLFdBQVcsRUFBRSxXQUFXLEVBQUU7NEJBQzNFLElBQUksRUFBRSxPQUFPO3lCQUNoQixDQUFDLENBQUM7d0JBQ0gsSUFBSSxNQUFNLGFBQU4sTUFBTSx1QkFBTixNQUFNLENBQUUsRUFBRTs0QkFBRSxPQUFPO29CQUMzQixDQUFDO29CQUFDLFdBQU0sQ0FBQzt3QkFDTCwyQ0FBMkM7b0JBQy9DLENBQUM7Z0JBQ0wsQ0FBQztnQkFDRCxNQUFNLEtBQUssQ0FBQyxrQkFBa0IsQ0FBQyxDQUFDO1lBQ3BDLENBQUM7UUFDTCxDQUFDO1FBQUMsT0FBTyxHQUFHLEVBQUUsQ0FBQztZQUNYLElBQUEsWUFBRyxFQUFDLFFBQVEsRUFBRSxNQUFNLENBQUMsR0FBRyxDQUFDLEVBQUUsT0FBTyxDQUFDLENBQUM7UUFDeEMsQ0FBQztnQkFBUyxDQUFDO1lBQ1AsU0FBUyxHQUFHLEtBQUssQ0FBQztRQUN0QixDQUFDO0lBQ0wsQ0FBQyxFQUFFLEdBQUcsQ0FBQyxDQUFDO0lBQ1IsT0FBTyxFQUFFLFNBQVMsRUFBRSxJQUFJLEVBQUUsV0FBVyxFQUFFLE9BQU8sRUFBRSxNQUFNLEVBQUUsNEJBQTRCLEVBQUUsQ0FBQztBQUMzRixDQUFDIiwic291cmNlc0NvbnRlbnQiOlsiaW1wb3J0IHsgcmVhbHBhdGhTeW5jIH0gZnJvbSAnZnMnO1xuaW1wb3J0IHsgam9pbiwgcmVzb2x2ZSB9IGZyb20gJ3BhdGgnO1xuaW1wb3J0IHsgbG9nIH0gZnJvbSAnLi9sb2dnZXInO1xuaW1wb3J0IHsgbWNwU2VydmVyU3RhdHVzLCBzdG9wTWNwU2VydmVyIH0gZnJvbSAnLi9tY3AtcHJvY2Vzcyc7XG5cbmxldCBzY2hlZHVsZWQgPSBmYWxzZTtcbi8vIE9ubHkgdGhpcyBwcm9qZWN0J3Mgb3duIHBhY2thZ2UgY2FuIGJlIHJlbG9hZGVkLiBObyBwYXRoLCBjb21tYW5kIG9yXG4vLyBzY3JpcHQgaXMgYWNjZXB0ZWQgZnJvbSB0aGUgY2FsbGVyLiBSZXR1cm4gYmVmb3JlIGRpc2Nvbm5lY3RpbmcgdGhlIGJyaWRnZS5cbmV4cG9ydCBhc3luYyBmdW5jdGlvbiBzY2hlZHVsZVJlbG9hZCgpIHtcbiAgICBpZiAoc2NoZWR1bGVkKSB0aHJvdyBFcnJvcign6YeN6L295bey57uP5o6S6ZifJyk7XG4gICAgY29uc3QgYXBpID0gRWRpdG9yLlBhY2thZ2U7XG4gICAgY29uc3QgbG9jYXRpb24gPSBhcGkuZ2V0UGF0aCgnY29jb3MtbWNwJyk7XG4gICAgaWYgKFxuICAgICAgICAhbG9jYXRpb24gfHxcbiAgICAgICAgcmVhbHBhdGhTeW5jKGxvY2F0aW9uKSAhPT0gcmVhbHBhdGhTeW5jKHJlc29sdmUoX19kaXJuYW1lLCAnLi4nKSkgfHxcbiAgICAgICAgcmVhbHBhdGhTeW5jKGxvY2F0aW9uKSAhPT0gcmVhbHBhdGhTeW5jKGpvaW4oRWRpdG9yLlByb2plY3QucGF0aCwgJ2V4dGVuc2lvbnMnLCAnY29jb3MtbWNwJykpXG4gICAgKVxuICAgICAgICB0aHJvdyBFcnJvcign5LuF5YWB6K646YeN6L295b2T5YmN5bel56iL55qEIGNvY29zLW1jcCcpO1xuICAgIGlmIChhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KCdzY2VuZScsICdxdWVyeS1kaXJ0eScpKSB0aHJvdyBFcnJvcign5b2T5YmN5Zy65pmv5pyJ5pyq5L+d5a2Y5L+u5pS577yM6K+35YWI5L+d5a2YJyk7XG4gICAgY29uc3Qgc3RhdHVzID0gYXdhaXQgbWNwU2VydmVyU3RhdHVzKCk7XG4gICAgY29uc3QgcmVzdGFydCA9IHN0YXR1cy5vd25lZCAmJiBzdGF0dXMucnVubmluZyA/IHN0YXR1cy5wb3J0IDogbnVsbDtcbiAgICBzY2hlZHVsZWQgPSB0cnVlO1xuICAgIHNldFRpbWVvdXQoYXN5bmMgKCkgPT4ge1xuICAgICAgICB0cnkge1xuICAgICAgICAgICAgaWYgKHJlc3RhcnQpIGF3YWl0IHN0b3BNY3BTZXJ2ZXIoKTtcbiAgICAgICAgICAgIGF3YWl0IGFwaS5kaXNhYmxlKGxvY2F0aW9uKTtcbiAgICAgICAgICAgIGF3YWl0IGFwaS5lbmFibGUobG9jYXRpb24pO1xuICAgICAgICAgICAgaWYgKHJlc3RhcnQpIHtcbiAgICAgICAgICAgICAgICBmb3IgKGxldCBhdHRlbXB0ID0gMDsgYXR0ZW1wdCA8IDEwOyBhdHRlbXB0KyspIHtcbiAgICAgICAgICAgICAgICAgICAgYXdhaXQgbmV3IFByb21pc2UoKHIpID0+IHNldFRpbWVvdXQociwgNDAwKSk7XG4gICAgICAgICAgICAgICAgICAgIHRyeSB7XG4gICAgICAgICAgICAgICAgICAgICAgICBjb25zdCByZXN1bHQgPSBhd2FpdCAoRWRpdG9yLk1lc3NhZ2UucmVxdWVzdCBhcyBhbnkpKCdjb2Nvcy1tY3AnLCAnbWNwLXN0YXJ0Jywge1xuICAgICAgICAgICAgICAgICAgICAgICAgICAgIHBvcnQ6IHJlc3RhcnQsXG4gICAgICAgICAgICAgICAgICAgICAgICB9KTtcbiAgICAgICAgICAgICAgICAgICAgICAgIGlmIChyZXN1bHQ/Lm9rKSByZXR1cm47XG4gICAgICAgICAgICAgICAgICAgIH0gY2F0Y2gge1xuICAgICAgICAgICAgICAgICAgICAgICAgLyogV2FpdCBmb3IgdGhlIHJlcGxhY2VtZW50IG1haW4gbW9kdWxlLiAqL1xuICAgICAgICAgICAgICAgICAgICB9XG4gICAgICAgICAgICAgICAgfVxuICAgICAgICAgICAgICAgIHRocm93IEVycm9yKCfmj5Lku7blt7Lph43ovb3vvIzor7flnKjpnaLmnb/mo4Dmn6XmnI3liqHnirbmgIEnKTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgfSBjYXRjaCAoZXJyKSB7XG4gICAgICAgICAgICBsb2coJ3JlbG9hZCcsIFN0cmluZyhlcnIpLCAnZXJyb3InKTtcbiAgICAgICAgfSBmaW5hbGx5IHtcbiAgICAgICAgICAgIHNjaGVkdWxlZCA9IGZhbHNlO1xuICAgICAgICB9XG4gICAgfSwgNTAwKTtcbiAgICByZXR1cm4geyBzY2hlZHVsZWQ6IHRydWUsIHJlc3RhcnRQb3J0OiByZXN0YXJ0LCBub3RpY2U6ICfor7fph43mlrDov57mjqXlubbmoLjlr7kgZWRpdG9yX2luZm8g5ZKM5bel5YW35riF5Y2VJyB9O1xufVxuIl19