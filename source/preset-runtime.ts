import { createHash } from 'crypto';
import { Preset, PresetStore } from './preset-store';
import type { JsonSchema, OperationInfo } from './types';

interface Tool {
    name: string;
    description: string;
    inputSchema: JsonSchema;
}
const { BUILTIN_TOOLS, buildTools, toToolName, authorizeBatch, disabled }: {
    BUILTIN_TOOLS: Tool[];
    buildTools(ops: OperationInfo[]): Tool[];
    toToolName(name: string): string;
    authorizeBatch(items: unknown, ops: OperationInfo[]): void;
    disabled(index?: number): Error;
} = require('../mcp-server/tool-catalog.js');
const definitions: {
    groups: Record<string, string[]>;
    presets: { id: string; name: string; groups: string[] }[];
} = require('../mcp-server/presets.json');

function digest(value: unknown): string {
    return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function builtinPresets(names: string[]): Preset[] {
    const known = new Set(names);
    const ids = new Set<string>();
    return definitions.presets.map(({ id, name, groups }) => {
        if (ids.has(id)) throw Error('内置预设 ID 重复：' + id);
        ids.add(id);
        const selected = new Set<string>();
        for (const group of groups) {
            const tools = definitions.groups[group];
            if (!tools) throw Error('缺少工具组：' + group);
            for (const tool of tools) {
                if (!known.has(tool) || selected.has(tool)) throw Error('工具名称未知或重复：' + tool);
                selected.add(tool);
            }
        }
        return { id, name, builtin: true, revision: 1, tools: names.filter(n => id === 'all' || selected.has(n)) };
    });
}

function describe(ops: OperationInfo[], tools: Tool[]) {
    const titles = new Map(ops.map(op => [toToolName(op.name), op.title]));
    titles.set('bridge_status', '桥接状态');
    titles.set('conventions', '开发规范');
    return tools.map(tool => ({
        name: tool.name, title: titles.get(tool.name) || tool.name, description: tool.description,
        bytes: Buffer.byteLength(JSON.stringify(tool), 'utf8'),
    }));
}

export type PresetCommand = 'state' | 'save' | 'delete' | 'apply';
interface View {
    ops: OperationInfo[];
    builtins: string[];
    version: string;
}

// Singleton per editor, separate from the operations module that the bridge hot-reloads.
// Never take the active policy from the shared library without a project-level apply.
export class PresetRuntime {
    private store: PresetStore;
    private tools: Tool[];
    private catalog: ReturnType<typeof describe>;
    private names = new Set<string>();
    private listeners = new Set<() => void>();
    private view!: View;
    private fullVersion: string;
    private closed = false;

    constructor(private project: string, private operations: OperationInfo[], private globalDir?: string) {
        this.tools = buildTools(operations);
        this.fullVersion = digest(this.tools);
        this.catalog = describe(operations, this.tools);
        this.store = new PresetStore(project, builtinPresets(this.tools.map(t => t.name)), globalDir);
        this.publish(this.store.active());
    }

    // Only the definition, never a reordered list of checkbox selections, changes the version.
    private publish(active: Preset) {
        const enabled = new Set(active.tools);
        const ops = this.operations.filter(op => enabled.has(toToolName(op.name)));
        const builtins = BUILTIN_TOOLS.map(t => t.name).filter(n => enabled.has(n));
        const version = digest(this.tools.filter(t => enabled.has(t.name)));
        if (version === this.view?.version) return;
        this.names = new Set(ops.map(op => op.name));
        this.view = { ops, builtins, version };
        for (const notify of [...this.listeners]) notify();
    }

    refresh(ops: OperationInfo[]) {
        const tools = buildTools(ops);
        const version = digest(tools);
        if (this.fullVersion === version) return;
        const store = new PresetStore(this.project, builtinPresets(tools.map(t => t.name)), this.globalDir);
        const active = store.active();
        this.store = store;
        this.tools = tools;
        this.operations = ops;
        this.catalog = describe(ops, tools);
        this.fullVersion = version;
        this.publish(active);
    }

    get directory(): View { return this.view; }

    // Only Editor messages reach this method. Neither the HTTP bridge nor MCP can change a preset.
    panel(command: PresetCommand, input?: any) {
        if (this.closed) return { ok: false, error: '扩展正在重载' };
        let saved: Preset | undefined;
        let error: string | undefined;
        try {
            if (command === 'save') saved = this.store.save(input);
            if (command === 'delete') this.store.remove(input);
            if (command === 'apply') this.publish(this.store.apply(input));
        } catch (e) {
            error = e instanceof Error ? e.message : String(e);
        }
        const state = this.store.state();
        return { ok: !error, error, saved, state: { ...state, catalog: this.catalog, version: this.view.version } };
    }

    authorize(op: string, params: { items?: unknown }) {
        if (this.closed || !this.names.has(op)) throw disabled();
        if (op === 'batch.run') authorizeBatch(params?.items, this.view.ops);
    }

    checkStep = (name: string, index: number) => {
        if (this.closed || !this.names.has('batch.run') || !this.names.has(name)) throw disabled(index);
    };

    subscribe(notify: () => void) {
        this.listeners.add(notify);
        return () => this.listeners.delete(notify);
    }

    close() {
        this.closed = true;
        for (const notify of [...this.listeners]) notify();
        this.listeners.clear();
    }
}
