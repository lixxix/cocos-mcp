import { randomUUID } from 'crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { dirname, join } from 'path';

export interface Preset {
    id: string;
    name: string;
    tools: string[];
    revision: number;
    builtin: boolean;
}

type Selection = Pick<Preset, 'id' | 'revision'>;
type Edit = Pick<Preset, 'name' | 'tools'> & Partial<Selection>;

const copy = (preset: Preset): Preset => ({ ...preset, tools: [...preset.tools] });

function read(file: string): { version: number; presets?: Preset[]; active?: Preset } | undefined {
    let raw: string;
    try {
        raw = readFileSync(file, 'utf8');
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
    }
    const doc = JSON.parse(raw);
    if (doc?.version !== 1) throw new Error('不支持的预设文件版本');
    return doc;
}

// Serialize the read/check/write sequence across Creator processes. Never take over
// another writer's lock on a timeout, which could let an old revision overwrite a new one.
function locked<T>(file: string, action: () => T): T {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const lock = file + '.lock';
    let fd: number;
    try {
        fd = openSync(lock, 'wx', 0o600);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST')
            throw new Error('预设配置正被占用，请刷新后重试。若持续出现，请检查锁文件 ' + lock);
        throw error;
    }
    try {
        writeFileSync(fd, String(process.pid));
        return action();
    } finally {
        closeSync(fd);
        unlinkSync(lock);
    }
}

function publish(file: string, data: { presets: Preset[] } | { active: Preset }) {
    const temp = file + '.' + randomUUID() + '.tmp';
    const serialized = JSON.stringify({ version: 1, ...data }, null, 2) + '\n';
    const fd = openSync(temp, 'wx', 0o600);
    try {
        try {
            writeFileSync(fd, serialized);
            fsyncSync(fd);
        } finally {
            closeSync(fd);
        }
        renameSync(temp, file);
    } catch (error) {
        try { unlinkSync(temp); } catch { /* Preserve the original write failure. */ }
        throw error;
    }
    if (readFileSync(file, 'utf8') !== serialized)
        throw new Error('预设写入后回读不一致，请检查配置文件');
}

function cleanName(value: string): string {
    if (typeof value !== 'string' || !value.trim() || /[\u0000-\u001f\u007f]/.test(value))
        throw new Error('预设名称不能为空或包含控制字符');
    if (value.trim().length > 64) throw new Error('预设名称不能超过 64 个 UTF-16 单位');
    return value.trim();
}

function validate(preset: Preset | undefined): asserts preset is Preset {
    if (!preset || typeof preset.id !== 'string' || !preset.id ||
        typeof preset.builtin !== 'boolean' || (!preset.builtin && !preset.id.startsWith('custom-')) ||
        !Number.isSafeInteger(preset.revision) || preset.revision < 1 || cleanName(preset.name) !== preset.name ||
        !Array.isArray(preset.tools) || preset.tools.some(name => typeof name !== 'string' || !name) ||
        new Set(preset.tools).size !== preset.tools.length) throw new Error('预设格式无效');
}

function atRevision(presets: Preset[], input: Selection): Preset {
    const preset = presets.find(p => p.id === input.id);
    if (!preset) throw new Error('预设不存在或已删除，请刷新后重试');
    if (preset.revision !== input.revision) throw new Error('预设版本冲突，请刷新后重试');
    return preset;
}

/** The shared library is editable. Only a separately confirmed, project-local
 * snapshot may grant tools to MCP. Reading the library never changes that snapshot. */
export class PresetStore {
    private readonly library: string;
    private readonly project: string;
    private readonly builtins: Preset[];
    private readonly all: Preset;
    private readonly known: Set<string>;
    private current: Preset;
    private projectWarning?: string;

    constructor(projectPath: string, builtins: Preset[], globalDir = join(homedir(), '.cocos-mcp')) {
        this.library = join(globalDir, 'presets.json');
        this.project = join(projectPath, 'profiles', 'cocos-mcp', 'active.json');
        this.builtins = builtins.map(copy);
        this.all = atRevision(this.builtins, { id: 'all', revision: 1 });
        this.known = new Set(this.all.tools);
        for (const preset of this.builtins) {
            validate(preset);
            if (!preset.builtin || preset.revision !== 1 || preset.tools.some(name => !this.known.has(name)))
                throw new Error('内置预设无效：' + preset.name);
        }
        try {
            this.current = this.loadSnapshot();
        } catch {
            this.current = { id: 'unavailable', name: '配置异常', builtin: false, tools: [], revision: 0 };
            this.projectWarning = '项目预设读取失败，已停用所有工具，请重新应用预设';
        }
    }

    private custom(): Preset[] {
        const doc = read(this.library);
        if (!doc) return [];
        if (!Array.isArray(doc.presets)) throw new Error('共享预设库格式无效');
        const ids = new Set(this.builtins.map(p => p.id));
        for (const preset of doc.presets) {
            validate(preset);
            if (preset.builtin || ids.has(preset.id)) throw new Error('共享预设标识无效');
            ids.add(preset.id);
        }
        return doc.presets;
    }

    private loadSnapshot(): Preset {
        const doc = read(this.project);
        if (!doc) return this.all;
        const active = doc.active;
        validate(active);
        if (active.builtin) {
            const source = atRevision(this.builtins, active);
            // Only the explicit "all" selection follows additions to the catalog.
            if (source.id === 'all') {
                if (active.name !== source.name || !active.tools.length) throw new Error('完整模式配置异常');
                return source;
            }
            active.tools = active.tools.filter(name => source.tools.includes(name));
        }
        // Different extension versions may share a library. Do not activate
        // unsupported tools or remove them from the original shared preset.
        if (active.tools.some(name => !this.known.has(name))) {
            active.tools = active.tools.filter(name => this.known.has(name));
            this.projectWarning = '当前版本不支持部分已选工具，已跳过这些工具';
        }
        return active;
    }

    /** MCP hot path. No disk I/O, including when the global library is unavailable. */
    active(): Preset {
        return copy(this.current);
    }

    state(): { active: Preset; presets: Preset[]; warning?: string } {
        const warnings = this.projectWarning ? [this.projectWarning] : [];
        const presets = this.builtins.map(copy);
        const active = this.active();
        try {
            presets.push(...this.custom());
            const source = presets.find(p => p.id === active.id);
            if (!source && active.id !== 'unavailable') warnings.push('共享预设已删除，当前项目保留已确认的副本');
            if (source && (source.revision !== active.revision || source.name !== active.name ||
                source.tools.length !== active.tools.length || source.tools.some(tool => !active.tools.includes(tool))))
                warnings.push('预设有新版，请确认更新后应用。当前项目仍使用已确认的副本');
        } catch {
            warnings.push('共享预设库读取失败，无法加载自定义预设');
        }
        return { active, presets, ...(warnings.length ? { warning: warnings.join('。') } : {}) };
    }

    save(input: Edit): Preset {
        const name = cleanName(input.name);
        if (!Array.isArray(input.tools) || input.tools.some(tool => !this.known.has(tool)))
            throw new Error('工具列表无效或包含未知工具');
        return locked(this.library, () => {
            const presets = this.custom();
            const existing = input.id === undefined ? undefined :
                atRevision(presets, { id: input.id, revision: input.revision ?? 0 });
            if ([...this.builtins, ...presets].some(p => p !== existing && p.name.toLowerCase() === name.toLowerCase()))
                throw new Error('已存在同名预设');
            const next: Preset = {
                id: existing?.id ?? 'custom-' + randomUUID(),
                revision: (existing?.revision ?? 0) + 1,
                builtin: false,
                name,
                tools: [...new Set(input.tools)],
            };
            validate(next);
            if (existing) presets[presets.indexOf(existing)] = next;
            else presets.push(next);
            publish(this.library, { presets });
            return next;
        });
    }

    remove(input: Selection): void {
        locked(this.library, () => {
            const presets = this.custom();
            const target = atRevision(presets, input);
            publish(this.library, { presets: presets.filter(p => p !== target) });
        });
    }

    apply(input: Selection): Preset {
        const apply = (source: Preset[]) => locked(this.project, () => {
            const preset = atRevision(source, input);
            if (preset.tools.some(name => !this.known.has(name)))
                throw new Error('此预设包含当前版本不支持的工具，请先检查工具列表');
            publish(this.project, { active: preset });
            this.current = copy(preset);
            this.projectWarning = undefined;
            return copy(preset);
        });
        if (this.builtins.some(p => p.id === input.id)) return apply(this.builtins);
        return locked(this.library, () => apply(this.custom()));
    }
}
