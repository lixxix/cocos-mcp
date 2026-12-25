/** 面板仅编辑草稿。共享库、各工程已应用的副本和实际执行权限由扩展主进程管理。 */
import type { Preset } from '../../preset-store';

interface Tool {
    name: string;
    title: string;
    description: string;
    bytes: number;
}

interface State {
    presets: Preset[];
    active: Preset;
    catalog: Tool[];
    warning?: string;
    version: string;
}

type Request = (method: string, args?: object) => Promise<{
    ok: boolean;
    state?: State;
    saved?: Preset;
    error?: string;
}>;

const groups: Record<string, string> = {
    bridge: '服务与规范', conventions: '服务与规范', editor: '服务与规范', mcp: '服务与规范',
    project: '项目与批处理', batch: '项目与批处理', scene: '场景', node: '节点与组件',
    asset: '资源', script: '脚本', prefab: '预制体', camera: '3D 编辑', animation: '3D 编辑',
    model: '3D 编辑', material: '3D 编辑', preview: '运行预览', console: '运行预览',
    debug: '游戏调试', build: '构建验收',
};

function groupName(name: string) {
    if (['node_get_bounds', 'node_align', 'node_snap_ground', 'node_set_transform'].includes(name)) return '3D 编辑';
    if (name === 'node_create_prefab') return '预制体';
    return groups[name.split('_')[0]] || '其他';
}

// 旧工程可能保存了同一内置版本的工具子集，不能只比较 ID 和修订号。
function samePreset(a: Preset, b: Preset) {
    return a.id === b.id && a.revision === b.revision && a.name === b.name
        && a.tools.length === b.tools.length && a.tools.every((name) => b.tools.includes(name));
}

/** bytes 是紧凑 JSON 中单条工具定义的字节数，还需要计入方括号及逗号。 */
export function measureTools(catalog: Tool[], enabled: Set<string>) {
    const measure = (tools: Tool[]) => 2 + tools.reduce((sum, t) => sum + t.bytes, 0) + Math.max(0, tools.length - 1);
    const visible = catalog.filter((tool) => enabled.has(tool.name));
    const full = measure(catalog);
    const bytes = measure(visible);
    return { count: visible.length, full, bytes, reduction: Math.round((1 - bytes / full) * 100) };
}

function dependencies(tools: Set<string>, active: Preset) {
    const warnings = [];
    if (!tools.size) warnings.push('未选择任何工具，应用后本项目将关闭全部 MCP 工具。');
    if (tools.has('preview_start') && !tools.has('preview_stop')) warnings.push('建议勾选 preview_stop，以便停止新开的预览。');
    if (tools.has('preview_inspect') && !tools.has('preview_tree')) warnings.push('建议勾选 preview_tree 获取运行时对象 ID。');
    if (active.tools.includes('preview_stop') && !tools.has('preview_stop')) {
        warnings.push('若有预览正在运行，请先停止预览，或在需要时切回含 preview_stop 的预设。');
    }
    return warnings.join(' ');
}

function describeUpdate(active: Preset, latest: Preset) {
    const added = latest.tools.filter((n) => !active.tools.includes(n));
    const removed = active.tools.filter((n) => !latest.tools.includes(n));
    const diff = [
        latest.name !== active.name && '新名称：' + latest.name,
        added.length && '新增：' + added.join('、'),
        removed.length && '移除：' + removed.join('、'),
    ].filter(Boolean).join('\n');
    return '「' + active.name + '」有新版\n' + (diff || '工具列表未变化。');
}

export class PresetPanel {
    private state?: State;
    private selected?: Preset;
    private tools = new Set<string>();
    private message = '';
    private busy = false;
    private refreshing = false;
    private generation = 0;
    private disposed = false;
    private disconnected = true;
    private readonly select: HTMLSelectElement;
    private readonly name: HTMLInputElement;
    private readonly search: HTMLInputElement;
    private readonly onlySelected: HTMLInputElement;
    private readonly manager: HTMLElement;

    constructor(
        private readonly root: HTMLElement,
        private readonly request: Request,
        private readonly confirm: (message: string, action: string) => Promise<boolean>
    ) {
        this.select = this.el('select');
        this.name = this.el('name');
        this.search = this.el('search');
        this.onlySelected = this.el('selected');
        this.manager = this.el('manager');
        this.select.onchange = () => {
            const next = this.find(this.select.value);
            this.select.value = this.selected!.id;
            if (next) void this.run(async () => {
                if (await this.canDiscard()) this.choose(next);
            });
        };
        this.el('manage').onclick = () => {
            this.manager.hidden = !this.manager.hidden;
            this.el('manage').textContent = this.manager.hidden ? '管理' : '收起';
            this.el('manage').setAttribute('aria-expanded', String(!this.manager.hidden));
            if (!this.manager.hidden) this.renderTools();
            this.renderSummary();
        };
        this.name.oninput = () => this.edited();
        this.search.oninput = this.onlySelected.onchange = () => this.renderTools();
        this.el('reset').onclick = () => this.discard();
        this.el('save').onclick = () => void this.save(false);
        this.el('copy').onclick = () => void this.save(true);
        this.el('delete').onclick = () => void this.remove();
        this.el('apply').onclick = () => void this.apply();
    }

    private el<T extends HTMLElement = HTMLElement>(key: string) {
        return this.root.querySelector<T>('#preset-' + key)!;
    }

    private notice(key: string, text = '') {
        const element = this.el(key);
        element.textContent = text;
        element.hidden = !text;
    }

    private find(id: string) { return this.state?.presets.find((p) => p.id === id); }

    private get dirty() {
        const p = this.selected;
        return !!p && (this.name.value.trim() !== (p.builtin ? '' : p.name)
            || p.tools.length !== this.tools.size || p.tools.some((name) => !this.tools.has(name)));
    }

    private edited() {
        this.message = '';
        this.notice('error');
        this.renderSummary();
    }

    private choose(p: Preset, message = '') {
        this.selected = p;
        this.tools = new Set(p.tools);
        this.name.value = p.builtin ? '' : p.name;
        this.search.value = '';
        this.onlySelected.checked = false;
        this.message = message;
        this.notice('error');
        this.renderOptions();
        this.renderTools();
        this.renderSummary();
    }

    private renderOptions() {
        const state = this.state!;
        const selected = this.selected!;
        this.select.textContent = '';
        const option = (parent: HTMLElement, p: Preset, suffix = '') => {
            const item = document.createElement('option');
            item.textContent = p.name + suffix;
            item.value = p.id;
            parent.appendChild(item);
        };
        for (const builtin of [true, false]) {
            const entries = state.presets.filter((p) => p.builtin === builtin);
            if (!entries.length) continue;
            const group = document.createElement('optgroup');
            group.label = builtin ? '内置预设' : '自定义预设 · 本机共享';
            for (const p of entries) {
                const updated = p.id === state.active.id && !samePreset(p, state.active);
                option(group, p, updated ? ' · 有新版' : '');
            }
            this.select.appendChild(group);
        }
        if (!this.find(selected.id)) option(this.select, selected, ' · 本地副本');
        this.select.value = selected.id;
    }

    private renderSummary() {
        if (!this.state || !this.selected) return;
        const { active, catalog, warning } = this.state;
        const p = this.selected;
        const current = this.find(p.id);
        const latest = this.find(active.id);
        const outdated = !current || !samePreset(current, p);
        const isActive = samePreset(p, active);
        const isUpdate = p.id === active.id && !isActive;
        const metrics = measureTools(catalog, this.tools);
        const dirty = this.dirty;
        this.el('active').textContent = active.id === 'unavailable' ? '尚未恢复工具清单'
            : '生效中　' + active.name + ' · ' + active.tools.length + ' 项';
        this.el('count').textContent = metrics.count + ' / ' + catalog.length;
        this.el('size').textContent = '工具定义 ' + (metrics.bytes / 1000).toFixed(1) + ' KB / ' + (metrics.full / 1000).toFixed(1) + ' KB';
        this.el('saving').textContent = '定义体积减少 ' + metrics.reduction + '%';
        this.el('meter').style.width = (metrics.bytes / metrics.full * 100) + '%';
        const apply = this.el<HTMLButtonElement>('apply');
        apply.disabled = isActive || dirty || outdated;
        apply.textContent = isUpdate ? '应用新版' : '应用';
        const save = this.el<HTMLButtonElement>('save');
        save.hidden = p.builtin;
        save.disabled = !dirty || outdated;
        save.textContent = this.name.value.trim() !== p.name ? '保存并重命名' : '保存';
        const remove = this.el<HTMLButtonElement>('delete');
        remove.hidden = p.builtin;
        remove.disabled = outdated;
        this.el<HTMLButtonElement>('reset').disabled = !dirty && !outdated;
        this.el('help').textContent = p.builtin ? '内置预设不可覆盖。勾选工具并填写名称后，可另存为共享预设。'
            : '编辑名称后保存即可重命名。保存会更新本机共享库，点击「应用」才更新本项目。';
        const pending = dirty ? '草稿未保存，' + (this.manager.hidden ? '展开「管理」可保存或撤销。' : '保存后可应用。')
            : active.id === 'unavailable' && isActive ? '请在下拉框选择预设，点击「应用」恢复。'
            : !current ? '本地副本可在「管理」中另存为新预设。'
            : isActive ? '已是当前项目的预设。' : '预览中，点击「应用」切换本项目的工具列表。';
        this.el('status').textContent = this.message || pending;
        this.notice('dependencies', dependencies(this.tools, active));
        this.notice('update', latest && !samePreset(active, latest) ? describeUpdate(active, latest) : '');
        const conflict = outdated && dirty ? '共享预设已变更。请另存草稿或撤销编辑以载入最新版。' : '';
        this.notice('warning', [warning, conflict].filter(Boolean).join('\n'));
    }

    private renderTools() {
        if (this.manager.hidden || !this.state) return;
        const list = this.el('tools');
        const search = this.search.value.trim().toLowerCase();
        const sections = new Map<string, Tool[]>();
        for (const tool of this.state.catalog) {
            const key = groupName(tool.name);
            if (this.onlySelected.checked && !this.tools.has(tool.name)) continue;
            if (search && !(key + ' ' + tool.name + ' ' + tool.title).toLowerCase().includes(search)) continue;
            if (!sections.has(key)) sections.set(key, []);
            sections.get(key)!.push(tool);
        }
        list.textContent = '';
        for (const [key, rows] of sections) {
            const section = document.createElement('details');
            section.open = true;
            const heading = document.createElement('summary');
            const count = document.createElement('span');
            const updateCount = () => {
                count.textContent = rows.filter((t) => this.tools.has(t.name)).length + ' / ' + rows.length;
            };
            updateCount();
            heading.textContent = key;
            heading.appendChild(count);
            const items = document.createElement('div');
            items.className = 'preset-items';
            for (const tool of rows) {
                const label = document.createElement('label');
                label.title = tool.description;
                const input = document.createElement('input');
                input.type = 'checkbox';
                input.value = tool.name;
                input.checked = this.tools.has(tool.name);
                input.onchange = () => {
                    if (input.checked) this.tools.add(tool.name);
                    else this.tools.delete(tool.name);
                    this.edited();
                    if (this.onlySelected.checked) this.renderTools();
                    else updateCount();
                };
                const title = document.createElement('span');
                title.textContent = tool.title;
                const code = document.createElement('code');
                code.textContent = tool.name;
                label.append(input, title, code);
                items.appendChild(label);
            }
            section.append(heading, items);
            list.appendChild(section);
        }
        if (!sections.size) {
            const empty = document.createElement('p');
            empty.className = 'tip';
            empty.textContent = '没有匹配的工具。';
            list.appendChild(empty);
        }
    }

    async canDiscard() {
        return !this.dirty || this.confirm('当前工具预设还有未保存的编辑。是否放弃草稿？', '放弃草稿');
    }

    discard() {
        if (this.selected && this.state) this.choose(this.find(this.selected.id) || this.state.active);
    }

    private async run(action: () => Promise<void>) {
        if (this.busy || this.disposed) return;
        this.generation++;
        this.busy = true;
        const controls = this.el<HTMLFieldSetElement>('controls');
        controls.disabled = true;
        this.notice('error');
        try {
            await action();
        } catch (e: any) {
            this.notice('error', e?.message || String(e));
        } finally {
            this.busy = false;
            controls.disabled = this.disconnected;
        }
    }

    private async write(method: string, args: object) {
        const result = await this.request(method, args);
        if (!result.ok || !result.state) throw new Error(result.error || '未能确认预设状态，请刷新后核对。');
        this.state = result.state;
        return result;
    }

    private save(copy: boolean) {
        return this.run(async () => {
            const preset = this.selected!;
            const name = this.name.value.trim();
            if (!name) throw new Error('请输入自定义预设名称。');
            if (this.state!.presets.some((p) => p.name.toLowerCase() === name.toLowerCase() && (copy || preset.id !== p.id)))
                throw new Error('预设名称已存在，请输入不同的名称。');
            const id = copy ? {} : { id: preset.id, revision: preset.revision };
            const { saved } = await this.write('preset-save', { ...id, name, tools: [...this.tools] });
            if (!saved) throw new Error('未返回保存的预设，请刷新后核对。');
            this.choose(saved, '已保存「' + saved.name + '」。点击「应用」更新本项目。');
        });
    }

    private remove() {
        return this.run(async () => {
            const { name, id, revision } = this.selected!;
            const draft = this.dirty ? '此操作也将丢弃未保存的编辑。' : '';
            if (!await this.confirm('从本机共享库删除「' + name + '」？已应用该预设的项目保留本地副本。' + draft, '删除')) return;
            await this.write('preset-delete', { id, revision });
            const active = this.state!.active;
            this.choose(this.find(active.id) || active, '已从共享库删除，当前项目的工具列表未改变。');
        });
    }

    private apply() {
        return this.run(async () => {
            const { id, revision } = this.selected!;
            if (!this.tools.size && !await this.confirm('将关闭本项目所有 MCP 工具。', '应用')) return;
            const previous = this.state!.version;
            await this.write('preset-apply', { id, revision });
            const note = this.state!.version !== previous
                ? '已生效。若客户端仍显示旧工具，请刷新工具列表或重新连接。'
                : '已应用，工具列表未变化。';
            this.choose(this.state!.active, note);
        });
    }

    /** 轮询既不覆盖用户草稿，也不允许迟到的查询结果覆盖新写入。 */
    async refresh() {
        if (this.busy || this.refreshing || this.disposed) return;
        const generation = this.generation;
        this.refreshing = true;
        try {
            const { state, ok, error } = await this.request('preset-state');
            if (this.disposed || generation !== this.generation) return;
            if (!ok || !state) throw new Error(error || '无法读取工具预设。');
            const reconnect = this.disconnected;
            if (reconnect) this.notice('error');
            this.disconnected = false;
            this.el<HTMLFieldSetElement>('controls').disabled = false;
            const old = this.state;
            this.state = state;
            if (!this.selected) {
                this.choose(this.find(state.active.id) || state.active);
                return;
            }
            const latest = this.find(this.selected.id);
            if (!reconnect && old && old.version === state.version && old.warning === state.warning &&
                JSON.stringify(old.presets) === JSON.stringify(state.presets) &&
                JSON.stringify(old.active) === JSON.stringify(state.active) &&
                old.catalog.length === state.catalog.length &&
                old.catalog.every((tool, i) => tool.name === state.catalog[i].name &&
                    tool.bytes === state.catalog[i].bytes && tool.description === state.catalog[i].description)) return;
            if (latest && !samePreset(latest, this.selected) && !this.dirty) {
                this.choose(latest);
            } else {
                this.message = '';
                this.renderOptions();
                this.renderSummary();
                this.renderTools();
            }
        } catch (e: any) {
            if (this.disposed || generation !== this.generation) return;
            this.disconnected = true;
            this.el<HTMLFieldSetElement>('controls').disabled = true;
            this.el('active').textContent = '未连接 · 生效状态待核对';
            this.el('status').textContent = this.state ? '仅显示断开前的配置。' : '';
            this.notice('error', e?.message || String(e));
        } finally {
            this.refreshing = false;
        }
    }

    dispose() { this.disposed = true; }
}
