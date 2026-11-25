import { mkdir, mkdtemp, readFile, writeFile } from 'fs/promises';
import { basename, join, resolve } from 'path';

// bridge 会热重载 operations；相同文件的写入队列需要由独立模块持有。
const pending = new Map<string, Promise<void>>();

export async function withAssetWrite<T>(file: string, action: () => Promise<T>): Promise<T> {
    const key = process.platform === 'win32' ? resolve(file).toLowerCase() : resolve(file);
    const previous = pending.get(key) || Promise.resolve();
    let unlock!: () => void;
    const current = new Promise<void>((done) => { unlock = done; });
    pending.set(key, current);
    await previous;
    try {
        return await action();
    } finally {
        unlock();
        if (pending.get(key) === current) pending.delete(key);
    }
}

export async function saveExistingAsset(file: string, uuid: string, contents: Buffer): Promise<void> {
    const saved = await Editor.Message.request('asset-db', 'save-asset', uuid, contents.toString('utf8'));
    if (!saved || saved.uuid !== uuid) throw new Error(`保存资源失败，未确认原 UUID: ${uuid}`);
    if (!(await readFile(file)).equals(contents)) throw new Error(`保存后文件内容与提交内容不一致: ${file}`);
}

/** 到场景验证完成为止均可回滚，同时保护编辑器外部在此期间写入的内容。 */
export async function withAssetRollback<T>(
    file: string, uuid: string, original: Buffer, next: Buffer, action: () => Promise<T>,
): Promise<T> {
    if (!Buffer.from(original.toString('utf8')).equals(original)) throw new Error('原资源不是有效的 UTF-8 文本，无法无损覆盖');
    if (!(await readFile(file)).equals(original)) throw new Error('资源已在其他位置修改，请重新读取后重试');
    try {
        return await action();
    } catch (error) {
        try {
            const current = await readFile(file);
            if (!current.equals(original)) {
                if (!current.equals(next)) throw new Error('资源内容与本次写入不符，可能已在其他位置修改');
                await saveExistingAsset(file, uuid, original);
            }
        } catch (rollback) {
            const directory = join(Editor.Project.path, 'temp', 'cocos-mcp', 'recovery');
            await mkdir(directory, { recursive: true });
            const backup = join(await mkdtemp(join(directory, 'asset-')), basename(file));
            await writeFile(backup, original, { flag: 'wx' });
            throw Object.assign(new Error(`${String(error)}；自动恢复未完成: ${String(rollback)}。原文件副本: ${backup}`), {
                data: { uuid, file, backup, restored: false },
            });
        }
        throw error;
    }
}
