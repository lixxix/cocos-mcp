import { realpathSync } from 'fs';
import { join, resolve } from 'path';
import { log } from './logger';
import { mcpServerStatus, stopMcpServer } from './mcp-process';

let scheduled = false;
// Only this project's own package can be reloaded. No path, command or
// script is accepted from the caller. Return before disconnecting the bridge.
export async function scheduleReload() {
    if (scheduled) throw Error('重载已经排队');
    const api = Editor.Package;
    const location = api.getPath('cocos-mcp');
    if (
        !location ||
        realpathSync(location) !== realpathSync(resolve(__dirname, '..')) ||
        realpathSync(location) !== realpathSync(join(Editor.Project.path, 'extensions', 'cocos-mcp'))
    )
        throw Error('仅允许重载当前工程的 cocos-mcp');
    if (await Editor.Message.request('scene', 'query-dirty')) throw Error('当前场景有未保存修改，请先保存');
    const status = await mcpServerStatus();
    const restart = status.owned && status.running ? status.port : null;
    scheduled = true;
    setTimeout(async () => {
        try {
            if (restart) await stopMcpServer();
            await api.disable(location);
            await api.enable(location);
            if (restart) {
                for (let attempt = 0; attempt < 10; attempt++) {
                    await new Promise((r) => setTimeout(r, 400));
                    try {
                        const result = await (Editor.Message.request as any)('cocos-mcp', 'mcp-start', {
                            port: restart,
                        });
                        if (result?.ok) return;
                    } catch {
                        /* Wait for the replacement main module. */
                    }
                }
                throw Error('插件已重载，请在面板检查服务状态');
            }
        } catch (err) {
            log('reload', String(err), 'error');
        } finally {
            scheduled = false;
        }
    }, 500);
    return { scheduled: true, restartPort: restart, notice: '请重新连接并核对 editor_info 和工具清单' };
}
