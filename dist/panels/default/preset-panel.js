"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.PresetPanel = void 0;
exports.measureTools = measureTools;
const groups = {
    bridge: '服务与规范', conventions: '服务与规范', editor: '服务与规范', mcp: '服务与规范',
    project: '项目与批处理', batch: '项目与批处理', scene: '场景', node: '节点与组件',
    asset: '资源', script: '脚本', prefab: '预制体', camera: '3D 编辑', animation: '3D 编辑',
    model: '3D 编辑', material: '3D 编辑', preview: '运行预览', console: '运行预览',
    debug: '游戏调试', build: '构建验收',
};
function groupName(name) {
    if (['node_get_bounds', 'node_align', 'node_snap_ground', 'node_set_transform'].includes(name))
        return '3D 编辑';
    if (name === 'node_create_prefab')
        return '预制体';
    return groups[name.split('_')[0]] || '其他';
}
// 旧工程可能保存了同一内置版本的工具子集，不能只比较 ID 和修订号。
function samePreset(a, b) {
    return a.id === b.id && a.revision === b.revision && a.name === b.name
        && a.tools.length === b.tools.length && a.tools.every((name) => b.tools.includes(name));
}
/** bytes 是紧凑 JSON 中单条工具定义的字节数，还需要计入方括号及逗号。 */
function measureTools(catalog, enabled) {
    const measure = (tools) => 2 + tools.reduce((sum, t) => sum + t.bytes, 0) + Math.max(0, tools.length - 1);
    const visible = catalog.filter((tool) => enabled.has(tool.name));
    const full = measure(catalog);
    const bytes = measure(visible);
    return { count: visible.length, full, bytes, reduction: Math.round((1 - bytes / full) * 100) };
}
function dependencies(tools, active) {
    const warnings = [];
    if (!tools.size)
        warnings.push('未选择任何工具，应用后本项目将关闭全部 MCP 工具。');
    if (tools.has('preview_start') && !tools.has('preview_stop'))
        warnings.push('建议勾选 preview_stop，以便停止新开的预览。');
    if (tools.has('preview_inspect') && !tools.has('preview_tree'))
        warnings.push('建议勾选 preview_tree 获取运行时对象 ID。');
    if (active.tools.includes('preview_stop') && !tools.has('preview_stop')) {
        warnings.push('若有预览正在运行，请先停止预览，或在需要时切回含 preview_stop 的预设。');
    }
    return warnings.join(' ');
}
function describeUpdate(active, latest) {
    const added = latest.tools.filter((n) => !active.tools.includes(n));
    const removed = active.tools.filter((n) => !latest.tools.includes(n));
    const diff = [
        latest.name !== active.name && '新名称：' + latest.name,
        added.length && '新增：' + added.join('、'),
        removed.length && '移除：' + removed.join('、'),
    ].filter(Boolean).join('\n');
    return '「' + active.name + '」有新版\n' + (diff || '工具列表未变化。');
}
class PresetPanel {
    constructor(root, request, confirm) {
        this.root = root;
        this.request = request;
        this.confirm = confirm;
        this.tools = new Set();
        this.message = '';
        this.busy = false;
        this.refreshing = false;
        this.generation = 0;
        this.disposed = false;
        this.disconnected = true;
        this.select = this.el('select');
        this.name = this.el('name');
        this.search = this.el('search');
        this.onlySelected = this.el('selected');
        this.manager = this.el('manager');
        this.select.onchange = () => {
            const next = this.find(this.select.value);
            this.select.value = this.selected.id;
            if (next)
                void this.run(async () => {
                    if (await this.canDiscard())
                        this.choose(next);
                });
        };
        this.el('manage').onclick = () => {
            this.manager.hidden = !this.manager.hidden;
            this.el('manage').textContent = this.manager.hidden ? '管理' : '收起';
            this.el('manage').setAttribute('aria-expanded', String(!this.manager.hidden));
            if (!this.manager.hidden)
                this.renderTools();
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
    el(key) {
        return this.root.querySelector('#preset-' + key);
    }
    notice(key, text = '') {
        const element = this.el(key);
        element.textContent = text;
        element.hidden = !text;
    }
    find(id) { var _a; return (_a = this.state) === null || _a === void 0 ? void 0 : _a.presets.find((p) => p.id === id); }
    get dirty() {
        const p = this.selected;
        return !!p && (this.name.value.trim() !== (p.builtin ? '' : p.name)
            || p.tools.length !== this.tools.size || p.tools.some((name) => !this.tools.has(name)));
    }
    edited() {
        this.message = '';
        this.notice('error');
        this.renderSummary();
    }
    choose(p, message = '') {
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
    renderOptions() {
        const state = this.state;
        const selected = this.selected;
        this.select.textContent = '';
        const option = (parent, p, suffix = '') => {
            const item = document.createElement('option');
            item.textContent = p.name + suffix;
            item.value = p.id;
            parent.appendChild(item);
        };
        for (const builtin of [true, false]) {
            const entries = state.presets.filter((p) => p.builtin === builtin);
            if (!entries.length)
                continue;
            const group = document.createElement('optgroup');
            group.label = builtin ? '内置预设' : '自定义预设 · 本机共享';
            for (const p of entries) {
                const updated = p.id === state.active.id && !samePreset(p, state.active);
                option(group, p, updated ? ' · 有新版' : '');
            }
            this.select.appendChild(group);
        }
        if (!this.find(selected.id))
            option(this.select, selected, ' · 本地副本');
        this.select.value = selected.id;
    }
    renderSummary() {
        if (!this.state || !this.selected)
            return;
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
        const apply = this.el('apply');
        apply.disabled = isActive || dirty || outdated;
        apply.textContent = isUpdate ? '应用新版' : '应用';
        const save = this.el('save');
        save.hidden = p.builtin;
        save.disabled = !dirty || outdated;
        save.textContent = this.name.value.trim() !== p.name ? '保存并重命名' : '保存';
        const remove = this.el('delete');
        remove.hidden = p.builtin;
        remove.disabled = outdated;
        this.el('reset').disabled = !dirty && !outdated;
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
    renderTools() {
        if (this.manager.hidden || !this.state)
            return;
        const list = this.el('tools');
        const search = this.search.value.trim().toLowerCase();
        const sections = new Map();
        for (const tool of this.state.catalog) {
            const key = groupName(tool.name);
            if (this.onlySelected.checked && !this.tools.has(tool.name))
                continue;
            if (search && !(key + ' ' + tool.name + ' ' + tool.title).toLowerCase().includes(search))
                continue;
            if (!sections.has(key))
                sections.set(key, []);
            sections.get(key).push(tool);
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
                    if (input.checked)
                        this.tools.add(tool.name);
                    else
                        this.tools.delete(tool.name);
                    this.edited();
                    if (this.onlySelected.checked)
                        this.renderTools();
                    else
                        updateCount();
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
        if (this.selected && this.state)
            this.choose(this.find(this.selected.id) || this.state.active);
    }
    async run(action) {
        if (this.busy || this.disposed)
            return;
        this.generation++;
        this.busy = true;
        const controls = this.el('controls');
        controls.disabled = true;
        this.notice('error');
        try {
            await action();
        }
        catch (e) {
            this.notice('error', (e === null || e === void 0 ? void 0 : e.message) || String(e));
        }
        finally {
            this.busy = false;
            controls.disabled = this.disconnected;
        }
    }
    async write(method, args) {
        const result = await this.request(method, args);
        if (!result.ok || !result.state)
            throw new Error(result.error || '未能确认预设状态，请刷新后核对。');
        this.state = result.state;
        return result;
    }
    save(copy) {
        return this.run(async () => {
            const preset = this.selected;
            const name = this.name.value.trim();
            if (!name)
                throw new Error('请输入自定义预设名称。');
            if (this.state.presets.some((p) => p.name.toLowerCase() === name.toLowerCase() && (copy || preset.id !== p.id)))
                throw new Error('预设名称已存在，请输入不同的名称。');
            const id = copy ? {} : { id: preset.id, revision: preset.revision };
            const { saved } = await this.write('preset-save', Object.assign(Object.assign({}, id), { name, tools: [...this.tools] }));
            if (!saved)
                throw new Error('未返回保存的预设，请刷新后核对。');
            this.choose(saved, '已保存「' + saved.name + '」。点击「应用」更新本项目。');
        });
    }
    remove() {
        return this.run(async () => {
            const { name, id, revision } = this.selected;
            const draft = this.dirty ? '此操作也将丢弃未保存的编辑。' : '';
            if (!await this.confirm('从本机共享库删除「' + name + '」？已应用该预设的项目保留本地副本。' + draft, '删除'))
                return;
            await this.write('preset-delete', { id, revision });
            const active = this.state.active;
            this.choose(this.find(active.id) || active, '已从共享库删除，当前项目的工具列表未改变。');
        });
    }
    apply() {
        return this.run(async () => {
            const { id, revision } = this.selected;
            if (!this.tools.size && !await this.confirm('将关闭本项目所有 MCP 工具。', '应用'))
                return;
            const previous = this.state.version;
            await this.write('preset-apply', { id, revision });
            const note = this.state.version !== previous
                ? '已生效。若客户端仍显示旧工具，请刷新工具列表或重新连接。'
                : '已应用，工具列表未变化。';
            this.choose(this.state.active, note);
        });
    }
    /** 轮询既不覆盖用户草稿，也不允许迟到的查询结果覆盖新写入。 */
    async refresh() {
        if (this.busy || this.refreshing || this.disposed)
            return;
        const generation = this.generation;
        this.refreshing = true;
        try {
            const { state, ok, error } = await this.request('preset-state');
            if (this.disposed || generation !== this.generation)
                return;
            if (!ok || !state)
                throw new Error(error || '无法读取工具预设。');
            const reconnect = this.disconnected;
            if (reconnect)
                this.notice('error');
            this.disconnected = false;
            this.el('controls').disabled = false;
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
                    tool.bytes === state.catalog[i].bytes && tool.description === state.catalog[i].description))
                return;
            if (latest && !samePreset(latest, this.selected) && !this.dirty) {
                this.choose(latest);
            }
            else {
                this.message = '';
                this.renderOptions();
                this.renderSummary();
                this.renderTools();
            }
        }
        catch (e) {
            if (this.disposed || generation !== this.generation)
                return;
            this.disconnected = true;
            this.el('controls').disabled = true;
            this.el('active').textContent = '未连接 · 生效状态待核对';
            this.el('status').textContent = this.state ? '仅显示断开前的配置。' : '';
            this.notice('error', (e === null || e === void 0 ? void 0 : e.message) || String(e));
        }
        finally {
            this.refreshing = false;
        }
    }
    dispose() { this.disposed = true; }
}
exports.PresetPanel = PresetPanel;
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoicHJlc2V0LXBhbmVsLmpzIiwic291cmNlUm9vdCI6IiIsInNvdXJjZXMiOlsiLi4vLi4vLi4vc291cmNlL3BhbmVscy9kZWZhdWx0L3ByZXNldC1wYW5lbC50cyJdLCJuYW1lcyI6W10sIm1hcHBpbmdzIjoiOzs7QUE4Q0Esb0NBTUM7QUEzQkQsTUFBTSxNQUFNLEdBQTJCO0lBQ25DLE1BQU0sRUFBRSxPQUFPLEVBQUUsV0FBVyxFQUFFLE9BQU8sRUFBRSxNQUFNLEVBQUUsT0FBTyxFQUFFLEdBQUcsRUFBRSxPQUFPO0lBQ3BFLE9BQU8sRUFBRSxRQUFRLEVBQUUsS0FBSyxFQUFFLFFBQVEsRUFBRSxLQUFLLEVBQUUsSUFBSSxFQUFFLElBQUksRUFBRSxPQUFPO0lBQzlELEtBQUssRUFBRSxJQUFJLEVBQUUsTUFBTSxFQUFFLElBQUksRUFBRSxNQUFNLEVBQUUsS0FBSyxFQUFFLE1BQU0sRUFBRSxPQUFPLEVBQUUsU0FBUyxFQUFFLE9BQU87SUFDN0UsS0FBSyxFQUFFLE9BQU8sRUFBRSxRQUFRLEVBQUUsT0FBTyxFQUFFLE9BQU8sRUFBRSxNQUFNLEVBQUUsT0FBTyxFQUFFLE1BQU07SUFDbkUsS0FBSyxFQUFFLE1BQU0sRUFBRSxLQUFLLEVBQUUsTUFBTTtDQUMvQixDQUFDO0FBRUYsU0FBUyxTQUFTLENBQUMsSUFBWTtJQUMzQixJQUFJLENBQUMsaUJBQWlCLEVBQUUsWUFBWSxFQUFFLGtCQUFrQixFQUFFLG9CQUFvQixDQUFDLENBQUMsUUFBUSxDQUFDLElBQUksQ0FBQztRQUFFLE9BQU8sT0FBTyxDQUFDO0lBQy9HLElBQUksSUFBSSxLQUFLLG9CQUFvQjtRQUFFLE9BQU8sS0FBSyxDQUFDO0lBQ2hELE9BQU8sTUFBTSxDQUFDLElBQUksQ0FBQyxLQUFLLENBQUMsR0FBRyxDQUFDLENBQUMsQ0FBQyxDQUFDLENBQUMsSUFBSSxJQUFJLENBQUM7QUFDOUMsQ0FBQztBQUVELHFDQUFxQztBQUNyQyxTQUFTLFVBQVUsQ0FBQyxDQUFTLEVBQUUsQ0FBUztJQUNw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geWQhOW3peeoi+W3suW6lOeUqOeahOWJr+acrOWSjOWunumZheaJp+ihjOadg+mZkOeUseaJqeWxleS4u+i/m+eoi+euoeeQhuOAgiAqL1xuaW1wb3J0IHR5cGUgeyBQcmVzZXQgfSBmcm9tICcuLi8uLi9wcmVzZXQtc3RvcmUnO1xuXG5pbnRlcmZhY2UgVG9vbCB7XG4gICAgbmFtZTogc3RyaW5nO1xuICAgIHRpdGxlOiBzdHJpbmc7XG4gICAgZGVzY3JpcHRpb246IHN0cmluZztcbiAgICBieXRlczogbnVtYmVyO1xufVxuXG5pbnRlcmZhY2UgU3RhdGUge1xuICAgIHByZXNldHM6IFByZXNldFtdO1xuICAgIGFjdGl2ZTogUHJlc2V0O1xuICAgIGNhdGFsb2c6IFRvb2xbXTtcbiAgICB3YXJuaW5nPzogc3RyaW5nO1xuICAgIHZlcnNpb246IHN0cmluZztcbn1cblxudHlwZSBSZXF1ZXN0ID0gKG1ldGhvZDogc3RyaW5nLCBhcmdzPzogb2JqZWN0KSA9PiBQcm9taXNlPHtcbiAgICBvazogYm9vbGVhbjtcbiAgICBzdGF0ZT86IFN0YXRlO1xuICAgIHNhdmVkPzogUHJlc2V0O1xuICAgIGVycm9yPzogc3RyaW5nO1xufT47XG5cbmNvbnN0IGdyb3VwczogUmVjb3JkPHN0cmluZywgc3RyaW5nPiA9IHtcbiAgICBicmlkZ2U6ICfmnI3liqHkuI7op4TojIMnLCBjb252ZW50aW9uczogJ+acjeWKoeS4juinhOiMgycsIGVkaXRvcjogJ+acjeWKoeS4juinhOiMgycsIG1jcDogJ+acjeWKoeS4juinhOiMgycsXG4gICAgcHJvamVjdDogJ+mhueebruS4juaJueWkhOeQhicsIGJhdGNoOiAn6aG555uu5LiO5om55aSE55CGJywgc2NlbmU6ICflnLrmma8nLCBub2RlOiAn6IqC54K55LiO57uE5Lu2JyxcbiAgICBhc3NldDogJ+i1hOa6kCcsIHNjcmlwdDogJ+iEmuacrCcsIHByZWZhYjogJ+mihOWItuS9kycsIGNhbWVyYTogJzNEIOe8lui+kScsIGFuaW1hdGlvbjogJzNEIOe8lui+kScsXG4gICAgbW9kZWw6ICczRCDnvJbovpEnLCBtYXRlcmlhbDogJzNEIOe8lui+kScsIHByZXZpZXc6ICfov5DooYzpooTop4gnLCBjb25zb2xlOiAn6L+Q6KGM6aKE6KeIJyxcbiAgICBkZWJ1ZzogJ+a4uOaIj+iwg+ivlScsIGJ1aWxkOiAn5p6E5bu66aqM5pS2Jyxcbn07XG5cbmZ1bmN0aW9uIGdyb3VwTmFtZShuYW1lOiBzdHJpbmcpIHtcbiAgICBpZiAoWydub2RlX2dldF9ib3VuZHMnLCAnbm9kZV9hbGlnbicsICdub2RlX3NuYXBfZ3JvdW5kJywgJ25vZGVfc2V0X3RyYW5zZm9ybSddLmluY2x1ZGVzKG5hbWUpKSByZXR1cm4gJzNEIOe8lui+kSc7XG4gICAgaWYgKG5hbWUgPT09ICdub2RlX2NyZWF0ZV9wcmVmYWInKSByZXR1cm4gJ+mihOWItuS9kyc7XG4gICAgcmV0dXJuIGdyb3Vwc1tuYW1lLnNwbGl0KCdfJylbMF1dIHx8ICflhbbku5YnO1xufVxuXG4vLyDml6flt6XnqIvlj6/og73kv53lrZjkuoblkIzkuIDlhoXnva7niYjmnKznmoTlt6XlhbflrZDpm4bvvIzkuI3og73lj6rmr5TovoMgSUQg5ZKM5L+u6K6i5Y+344CCXG5mdW5jdGlvbiBzYW1lUHJlc2V0KGE6IFByZXNldCwgYjogUHJlc2V0KSB7XG4gICAgcmV0dXJuIGEuaWQgPT09IGIuaWQgJiYgYS5yZXZpc2lvbiA9PT0gYi5yZXZpc2lvbiAmJiBhLm5hbWUgPT09IGIubmFtZVxuICAgICAgICAmJiBhLnRvb2xzLmxlbmd0aCA9PT0gYi50b29scy5sZW5ndGggJiYgYS50b29scy5ldmVyeSgobmFtZSkgPT4gYi50b29scy5pbmNsdWRlcyhuYW1lKSk7XG59XG5cbi8qKiBieXRlcyDmmK/ntKflh5EgSlNPTiDkuK3ljZXmnaHlt6XlhbflrprkuYnnmoTlrZfoioLmlbDvvIzov5jpnIDopoHorqHlhaXmlrnmi6zlj7flj4rpgJflj7fjgIIgKi9cbmV4cG9ydCBmdW5jdGlvbiBtZWFzdXJlVG9vbHMoY2F0YWxvZzogVG9vbFtdLCBlbmFibGVkOiBTZXQ8c3RyaW5nPikge1xuICAgIGNvbnN0IG1lYXN1cmUgPSAodG9vbHM6IFRvb2xbXSkgPT4gMiArIHRvb2xzLnJlZHVjZSgoc3VtLCB0KSA9PiBzdW0gKyB0LmJ5dGVzLCAwKSArIE1hdGgubWF4KDAsIHRvb2xzLmxlbmd0aCAtIDEpO1xuICAgIGNvbnN0IHZpc2libGUgPSBjYXRhbG9nLmZpbHRlcigodG9vbCkgPT4gZW5hYmxlZC5oYXModG9vbC5uYW1lKSk7XG4gICAgY29uc3QgZnVsbCA9IG1lYXN1cmUoY2F0YWxvZyk7XG4gICAgY29uc3QgYnl0ZXMgPSBtZWFzdXJlKHZpc2libGUpO1xuICAgIHJldHVybiB7IGNvdW50OiB2aXNpYmxlLmxlbmd0aCwgZnVsbCwgYnl0ZXMsIHJlZHVjdGlvbjogTWF0aC5yb3VuZCgoMSAtIGJ5dGVzIC8gZnVsbCkgKiAxMDApIH07XG59XG5cbmZ1bmN0aW9uIGRlcGVuZGVuY2llcyh0b29sczogU2V0PHN0cmluZz4sIGFjdGl2ZTogUHJlc2V0KSB7XG4gICAgY29uc3Qgd2FybmluZ3MgPSBbXTtcbiAgICBpZiAoIXRvb2xzLnNpemUpIHdhcm5pbmdzLnB1c2goJ+acqumAieaLqeS7u+S9leW3peWFt++8jOW6lOeUqOWQjuacrOmhueebruWwhuWFs+mXreWFqOmDqCBNQ1Ag5bel5YW344CCJyk7XG4gICAgaWYgKHRvb2xzLmhhcygncHJldmlld19zdGFydCcpICYmICF0b29scy5oYXMoJ3ByZXZpZXdfc3RvcCcpKSB3YXJuaW5ncy5wdXNoKCflu7rorq7li77pgIkgcHJldmlld19zdG9w77yM5Lul5L6/5YGc5q2i5paw5byA55qE6aKE6KeI44CCJyk7XG4gICAgaWYgKHRvb2xzLmhhcygncHJldmlld19pbnNwZWN0JykgJiYgIXRvb2xzLmhhcygncHJldmlld190cmVlJykpIHdhcm5pbmdzLnB1c2goJ+W7uuiuruWLvumAiSBwcmV2aWV3X3RyZWUg6I635Y+W6L+Q6KGM5pe25a+56LGhIElE44CCJyk7XG4gICAgaWYgKGFjdGl2ZS50b29scy5pbmNsdWRlcygncHJldmlld19zdG9wJykgJiYgIXRvb2xzLmhhcygncHJldmlld19zdG9wJykpIHtcbiAgICAgICAgd2FybmluZ3MucHVzaCgn6Iul5pyJ6aKE6KeI5q2j5Zyo6L+Q6KGM77yM6K+35YWI5YGc5q2i6aKE6KeI77yM5oiW5Zyo6ZyA6KaB5pe25YiH5Zue5ZCrIHByZXZpZXdfc3RvcCDnmoTpooTorr7jgIInKTtcbiAgICB9XG4gICAgcmV0dXJuIHdhcm5pbmdzLmpvaW4oJyAnKTtcbn1cblxuZnVuY3Rpb24gZGVzY3JpYmVVcGRhdGUoYWN0aXZlOiBQcmVzZXQsIGxhdGVzdDogUHJlc2V0KSB7XG4gICAgY29uc3QgYWRkZWQgPSBsYXRlc3QudG9vbHMuZmlsdGVyKChuKSA9PiAhYWN0aXZlLnRvb2xzLmluY2x1ZGVzKG4pKTtcbiAgICBjb25zdCByZW1vdmVkID0gYWN0aXZlLnRvb2xzLmZpbHRlcigobikgPT4gIWxhdGVzdC50b29scy5pbmNsdWRlcyhuKSk7XG4gICAgY29uc3QgZGlmZiA9IFtcbiAgICAgICAgbGF0ZXN0Lm5hbWUgIT09IGFjdGl2ZS5uYW1lICYmICfmlrDlkI3np7DvvJonICsgbGF0ZXN0Lm5hbWUsXG4gICAgICAgIGFkZGVkLmxlbmd0aCAmJiAn5paw5aKe77yaJyArIGFkZGVkLmpvaW4oJ+OAgScpLFxuICAgICAgICByZW1vdmVkLmxlbmd0aCAmJiAn56e76Zmk77yaJyArIHJlbW92ZWQuam9pbign44CBJyksXG4gICAgXS5maWx0ZXIoQm9vbGVhbikuam9pbignXFxuJyk7XG4gICAgcmV0dXJuICfjgIwnICsgYWN0aXZlLm5hbWUgKyAn44CN5pyJ5paw54mIXFxuJyArIChkaWZmIHx8ICflt6XlhbfliJfooajmnKrlj5jljJbjgIInKTtcbn1cblxuZXhwb3J0IGNsYXNzIFByZXNldFBhbmVsIHtcbiAgICBwcml2YXRlIHN0YXRlPzogU3RhdGU7XG4gICAgcHJpdmF0ZSBzZWxlY3RlZD86IFByZXNldDtcbiAgICBwcml2YXRlIHRvb2xzID0gbmV3IFNldDxzdHJpbmc+KCk7XG4gICAgcHJpdmF0ZSBtZXNzYWdlID0gJyc7XG4gICAgcHJpdmF0ZSBidXN5ID0gZmFsc2U7XG4gICAgcHJpdmF0ZSByZWZyZXNoaW5nID0gZmFsc2U7XG4gICAgcHJpdmF0ZSBnZW5lcmF0aW9uID0gMDtcbiAgICBwcml2YXRlIGRpc3Bvc2VkID0gZmFsc2U7XG4gICAgcHJpdmF0ZSBkaXNjb25uZWN0ZWQgPSB0cnVlO1xuICAgIHByaXZhdGUgcmVhZG9ubHkgc2VsZWN0OiBIVE1MU2VsZWN0RWxlbWVudDtcbiAgICBwcml2YXRlIHJlYWRvbmx5IG5hbWU6IEhUTUxJbnB1dEVsZW1lbnQ7XG4gICAgcHJpdmF0ZSByZWFkb25seSBzZWFyY2g6IEhUTUxJbnB1dEVsZW1lbnQ7XG4gICAgcHJpdmF0ZSByZWFkb25seSBvbmx5U2VsZWN0ZWQ6IEhUTUxJbnB1dEVsZW1lbnQ7XG4gICAgcHJpdmF0ZSByZWFkb25seSBtYW5hZ2VyOiBIVE1MRWxlbWVudDtcblxuICAgIGNvbnN0cnVjdG9yKFxuICAgICAgICBwcml2YXRlIHJlYWRvbmx5IHJvb3Q6IEhUTUxFbGVtZW50LFxuICAgICAgICBwcml2YXRlIHJlYWRvbmx5IHJlcXVlc3Q6IFJlcXVlc3QsXG4gICAgICAgIHByaXZhdGUgcmVhZG9ubHkgY29uZmlybTogKG1lc3NhZ2U6IHN0cmluZywgYWN0aW9uOiBzdHJpbmcpID0+IFByb21pc2U8Ym9vbGVhbj5cbiAgICApIHtcbiAgICAgICAgdGhpcy5zZWxlY3QgPSB0aGlzLmVsKCdzZWxlY3QnKTtcbiAgICAgICAgdGhpcy5uYW1lID0gdGhpcy5lbCgnbmFtZScpO1xuICAgICAgICB0aGlzLnNlYXJjaCA9IHRoaXMuZWwoJ3NlYXJjaCcpO1xuICAgICAgICB0aGlzLm9ubHlTZWxlY3RlZCA9IHRoaXMuZWwoJ3NlbGVjdGVkJyk7XG4gICAgICAgIHRoaXMubWFuYWdlciA9IHRoaXMuZWwoJ21hbmFnZXInKTtcbiAgICAgICAgdGhpcy5zZWxlY3Qub25jaGFuZ2UgPSAoKSA9PiB7XG4gICAgICAgICAgICBjb25zdCBuZXh0ID0gdGhpcy5maW5kKHRoaXMuc2VsZWN0LnZhbHVlKTtcbiAgICAgICAgICAgIHRoaXMuc2VsZWN0LnZhbHVlID0gdGhpcy5zZWxlY3RlZCEuaWQ7XG4gICAgICAgICAgICBpZiAobmV4dCkgdm9pZCB0aGlzLnJ1bihhc3luYyAoKSA9PiB7XG4gICAgICAgICAgICAgICAgaWYgKGF3YWl0IHRoaXMuY2FuRGlzY2FyZCgpKSB0aGlzLmNob29zZShuZXh0KTtcbiAgICAgICAgICAgIH0pO1xuICAgICAgICB9O1xuICAgICAgICB0aGlzLmVsKCdtYW5hZ2UnKS5vbmNsaWNrID0gKCkgPT4ge1xuICAgICAgICAgICAgdGhpcy5tYW5hZ2VyLmhpZGRlbiA9ICF0aGlzLm1hbmFnZXIuaGlkZGVuO1xuICAgICAgICAgICAgdGhpcy5lbCgnbWFuYWdlJykudGV4dENvbnRlbnQgPSB0aGlzLm1hbmFnZXIuaGlkZGVuID8gJ+euoeeQhicgOiAn5pS26LW3JztcbiAgICAgICAgICAgIHRoaXMuZWwoJ21hbmFnZScpLnNldEF0dHJpYnV0ZSgnYXJpYS1leHBhbmRlZCcsIFN0cmluZyghdGhpcy5tYW5hZ2VyLmhpZGRlbikpO1xuICAgICAgICAgICAgaWYgKCF0aGlzLm1hbmFnZXIuaGlkZGVuKSB0aGlzLnJlbmRlclRvb2xzKCk7XG4gICAgICAgICAgICB0aGlzLnJlbmRlclN1bW1hcnkoKTtcbiAgICAgICAgfTtcbiAgICAgICAgdGhpcy5uYW1lLm9uaW5wdXQgPSAoKSA9PiB0aGlzLmVkaXRlZCgpO1xuICAgICAgICB0aGlzLnNlYXJjaC5vbmlucHV0ID0gdGhpcy5vbmx5U2VsZWN0ZWQub25jaGFuZ2UgPSAoKSA9PiB0aGlzLnJlbmRlclRvb2xzKCk7XG4gICAgICAgIHRoaXMuZWwoJ3Jlc2V0Jykub25jbGljayA9ICgpID0+IHRoaXMuZGlzY2FyZCgpO1xuICAgICAgICB0aGlzLmVsKCdzYXZlJykub25jbGljayA9ICgpID0+IHZvaWQgdGhpcy5zYXZlKGZhbHNlKTtcbiAgICAgICAgdGhpcy5lbCgnY29weScpLm9uY2xpY2sgPSAoKSA9PiB2b2lkIHRoaXMuc2F2ZSh0cnVlKTtcbiAgICAgICAgdGhpcy5lbCgnZGVsZXRlJykub25jbGljayA9ICgpID0+IHZvaWQgdGhpcy5yZW1vdmUoKTtcbiAgICAgICAgdGhpcy5lbCgnYXBwbHknKS5vbmNsaWNrID0gKCkgPT4gdm9pZCB0aGlzLmFwcGx5KCk7XG4gICAgfVxuXG4gICAgcHJpdmF0ZSBlbDxUIGV4dGVuZHMgSFRNTEVsZW1lbnQgPSBIVE1MRWxlbWVudD4oa2V5OiBzdHJpbmcpIHtcbiAgICAgICAgcmV0dXJuIHRoaXMucm9vdC5xdWVyeVNlbGVjdG9yPFQ+KCcjcHJlc2V0LScgKyBrZXkpITtcbiAgICB9XG5cbiAgICBwcml2YXRlIG5vdGljZShrZXk6IHN0cmluZywgdGV4dCA9ICcnKSB7XG4gICAgICAgIGNvbnN0IGVsZW1lbnQgPSB0aGlzLmVsKGtleSk7XG4gICAgICAgIGVsZW1lbnQudGV4dENvbnRlbnQgPSB0ZXh0O1xuICAgICAgICBlbGVtZW50LmhpZGRlbiA9ICF0ZXh0O1xuICAgIH1cblxuICAgIHByaXZhdGUgZmluZChpZDogc3RyaW5nKSB7IHJldHVybiB0aGlzLnN0YXRlPy5wcmVzZXRzLmZpbmQoKHApID0+IHAuaWQgPT09IGlkKTsgfVxuXG4gICAgcHJpdmF0ZSBnZXQgZGlydHkoKSB7XG4gICAgICAgIGNvbnN0IHAgPSB0aGlzLnNlbGVjdGVkO1xuICAgICAgICByZXR1cm4gISFwICYmICh0aGlzLm5hbWUudmFsdWUudHJpbSgpICE9PSAocC5idWlsdGluID8gJycgOiBwLm5hbWUpXG4gICAgICAgICAgICB8fCBwLnRvb2xzLmxlbmd0aCAhPT0gdGhpcy50b29scy5zaXplIHx8IHAudG9vbHMuc29tZSgobmFtZSkgPT4gIXRoaXMudG9vbHMuaGFzKG5hbWUpKSk7XG4gICAgfVxuXG4gICAgcHJpdmF0ZSBlZGl0ZWQoKSB7XG4gICAgICAgIHRoaXMubWVzc2FnZSA9ICcnO1xuICAgICAgICB0aGlzLm5vdGljZSgnZXJyb3InKTtcbiAgICAgICAgdGhpcy5yZW5kZXJTdW1tYXJ5KCk7XG4gICAgfVxuXG4gICAgcHJpdmF0ZSBjaG9vc2UocDogUHJlc2V0LCBtZXNzYWdlID0gJycpIHtcbiAgICAgICAgdGhpcy5zZWxlY3RlZCA9IHA7XG4gICAgICAgIHRoaXMudG9vbHMgPSBuZXcgU2V0KHAudG9vbHMpO1xuICAgICAgICB0aGlzLm5hbWUudmFsdWUgPSBwLmJ1aWx0aW4gPyAnJyA6IHAubmFtZTtcbiAgICAgICAgdGhpcy5zZWFyY2gudmFsdWUgPSAnJztcbiAgICAgICAgdGhpcy5vbmx5U2VsZWN0ZWQuY2hlY2tlZCA9IGZhbHNlO1xuICAgICAgICB0aGlzLm1lc3NhZ2UgPSBtZXNzYWdlO1xuICAgICAgICB0aGlzLm5vdGljZSgnZXJyb3InKTtcbiAgICAgICAgdGhpcy5yZW5kZXJPcHRpb25zKCk7XG4gICAgICAgIHRoaXMucmVuZGVyVG9vbHMoKTtcbiAgICAgICAgdGhpcy5yZW5kZXJTdW1tYXJ5KCk7XG4gICAgfVxuXG4gICAgcHJpdmF0ZSByZW5kZXJPcHRpb25zKCkge1xuICAgICAgICBjb25zdCBzdGF0ZSA9IHRoaXMuc3RhdGUhO1xuICAgICAgICBjb25zdCBzZWxlY3RlZCA9IHRoaXMuc2VsZWN0ZWQhO1xuICAgICAgICB0aGlzLnNlbGVjdC50ZXh0Q29udGVudCA9ICcnO1xuICAgICAgICBjb25zdCBvcHRpb24gPSAocGFyZW50OiBIVE1MRWxlbWVudCwgcDogUHJlc2V0LCBzdWZmaXggPSAnJykgPT4ge1xuICAgICAgICAgICAgY29uc3QgaXRlbSA9IGRvY3VtZW50LmNyZWF0ZUVsZW1lbnQoJ29wdGlvbicpO1xuICAgICAgICAgICAgaXRlbS50ZXh0Q29udGVudCA9IHAubmFtZSArIHN1ZmZpeDtcbiAgICAgICAgICAgIGl0ZW0udmFsdWUgPSBwLmlkO1xuICAgICAgICAgICAgcGFyZW50LmFwcGVuZENoaWxkKGl0ZW0pO1xuICAgICAgICB9O1xuICAgICAgICBmb3IgKGNvbnN0IGJ1aWx0aW4gb2YgW3RydWUsIGZhbHNlXSkge1xuICAgICAgICAgICAgY29uc3QgZW50cmllcyA9IHN0YXRlLnByZXNldHMuZmlsdGVyKChwKSA9PiBwLmJ1aWx0aW4gPT09IGJ1aWx0aW4pO1xuICAgICAgICAgICAgaWYgKCFlbnRyaWVzLmxlbmd0aCkgY29udGludWU7XG4gICAgICAgICAgICBjb25zdCBncm91cCA9IGRvY3VtZW50LmNyZWF0ZUVsZW1lbnQoJ29wdGdyb3VwJyk7XG4gICAgICAgICAgICBncm91cC5sYWJlbCA9IGJ1aWx0aW4gPyAn5YaF572u6aKE6K6+JyA6ICfoh6rlrprkuYnpooTorr4gwrcg5pys5py65YWx5LqrJztcbiAgICAgICAgICAgIGZvciAoY29uc3QgcCBvZiBlbnRyaWVzKSB7XG4gICAgICAgICAgICAgICAgY29uc3QgdXBkYXRlZCA9IHAuaWQgPT09IHN0YXRlLmFjdGl2ZS5pZCAmJiAhc2FtZVByZXNldChwLCBzdGF0ZS5hY3RpdmUpO1xuICAgICAgICAgICAgICAgIG9wdGlvbihncm91cCwgcCwgdXBkYXRlZCA/ICcgwrcg5pyJ5paw54mIJyA6ICcnKTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIHRoaXMuc2VsZWN0LmFwcGVuZENoaWxkKGdyb3VwKTtcbiAgICAgICAgfVxuICAgICAgICBpZiAoIXRoaXMuZmluZChzZWxlY3RlZC5pZCkpIG9wdGlvbih0aGlzLnNlbGVjdCwgc2VsZWN0ZWQsICcgwrcg5pys5Zyw5Ymv5pysJyk7XG4gICAgICAgIHRoaXMuc2VsZWN0LnZhbHVlID0gc2VsZWN0ZWQuaWQ7XG4gICAgfVxuXG4gICAgcHJpdmF0ZSByZW5kZXJTdW1tYXJ5KCkge1xuICAgICAgICBpZiAoIXRoaXMuc3RhdGUgfHwgIXRoaXMuc2VsZWN0ZWQpIHJldHVybjtcbiAgICAgICAgY29uc3QgeyBhY3RpdmUsIGNhdGFsb2csIHdhcm5pbmcgfSA9IHRoaXMuc3RhdGU7XG4gICAgICAgIGNvbnN0IHAgPSB0aGlzLnNlbGVjdGVkO1xuICAgICAgICBjb25zdCBjdXJyZW50ID0gdGhpcy5maW5kKHAuaWQpO1xuICAgICAgICBjb25zdCBsYXRlc3QgPSB0aGlzLmZpbmQoYWN0aXZlLmlkKTtcbiAgICAgICAgY29uc3Qgb3V0ZGF0ZWQgPSAhY3VycmVudCB8fCAhc2FtZVByZXNldChjdXJyZW50LCBwKTtcbiAgICAgICAgY29uc3QgaXNBY3RpdmUgPSBzYW1lUHJlc2V0KHAsIGFjdGl2ZSk7XG4gICAgICAgIGNvbnN0IGlzVXBkYXRlID0gcC5pZCA9PT0gYWN0aXZlLmlkICYmICFpc0FjdGl2ZTtcbiAgICAgICAgY29uc3QgbWV0cmljcyA9IG1lYXN1cmVUb29scyhjYXRhbG9nLCB0aGlzLnRvb2xzKTtcbiAgICAgICAgY29uc3QgZGlydHkgPSB0aGlzLmRpcnR5O1xuICAgICAgICB0aGlzLmVsKCdhY3RpdmUnKS50ZXh0Q29udGVudCA9IGFjdGl2ZS5pZCA9PT0gJ3VuYXZhaWxhYmxlJyA/ICflsJrmnKrmgaLlpI3lt6XlhbfmuIXljZUnXG4gICAgICAgICAgICA6ICfnlJ/mlYjkuK3jgIAnICsgYWN0aXZlLm5hbWUgKyAnIMK3ICcgKyBhY3RpdmUudG9vbHMubGVuZ3RoICsgJyDpobknO1xuICAgICAgICB0aGlzLmVsKCdjb3VudCcpLnRleHRDb250ZW50ID0gbWV0cmljcy5jb3VudCArICcgLyAnICsgY2F0YWxvZy5sZW5ndGg7XG4gICAgICAgIHRoaXMuZWwoJ3NpemUnKS50ZXh0Q29udGVudCA9ICflt6XlhbflrprkuYkgJyArIChtZXRyaWNzLmJ5dGVzIC8gMTAwMCkudG9GaXhlZCgxKSArICcgS0IgLyAnICsgKG1ldHJpY3MuZnVsbCAvIDEwMDApLnRvRml4ZWQoMSkgKyAnIEtCJztcbiAgICAgICAgdGhpcy5lbCgnc2F2aW5nJykudGV4dENvbnRlbnQgPSAn5a6a5LmJ5L2T56ev5YeP5bCRICcgKyBtZXRyaWNzLnJlZHVjdGlvbiArICclJztcbiAgICAgICAgdGhpcy5lbCgnbWV0ZXInKS5zdHlsZS53aWR0aCA9IChtZXRyaWNzLmJ5dGVzIC8gbWV0cmljcy5mdWxsICogMTAwKSArICclJztcbiAgICAgICAgY29uc3QgYXBwbHkgPSB0aGlzLmVsPEhUTUxCdXR0b25FbGVtZW50PignYXBwbHknKTtcbiAgICAgICAgYXBwbHkuZGlzYWJsZWQgPSBpc0FjdGl2ZSB8fCBkaXJ0eSB8fCBvdXRkYXRlZDtcbiAgICAgICAgYXBwbHkudGV4dENvbnRlbnQgPSBpc1VwZGF0ZSA/ICflupTnlKjmlrDniYgnIDogJ+W6lOeUqCc7XG4gICAgICAgIGNvbnN0IHNhdmUgPSB0aGlzLmVsPEhUTUxCdXR0b25FbGVtZW50Pignc2F2ZScpO1xuICAgICAgICBzYXZlLmhpZGRlbiA9IHAuYnVpbHRpbjtcbiAgICAgICAgc2F2ZS5kaXNhYmxlZCA9ICFkaXJ0eSB8fCBvdXRkYXRlZDtcbiAgICAgICAgc2F2ZS50ZXh0Q29udGVudCA9IHRoaXMubmFtZS52YWx1ZS50cmltKCkgIT09IHAubmFtZSA/ICfkv53lrZjlubbph43lkb3lkI0nIDogJ+S/neWtmCc7XG4gICAgICAgIGNvbnN0IHJlbW92ZSA9IHRoaXMuZWw8SFRNTEJ1dHRvbkVsZW1lbnQ+KCdkZWxldGUnKTtcbiAgICAgICAgcmVtb3ZlLmhpZGRlbiA9IHAuYnVpbHRpbjtcbiAgICAgICAgcmVtb3ZlLmRpc2FibGVkID0gb3V0ZGF0ZWQ7XG4gICAgICAgIHRoaXMuZWw8SFRNTEJ1dHRvbkVsZW1lbnQ+KCdyZXNldCcpLmRpc2FibGVkID0gIWRpcnR5ICYmICFvdXRkYXRlZDtcbiAgICAgICAgdGhpcy5lbCgnaGVscCcpLnRleHRDb250ZW50ID0gcC5idWlsdGluID8gJ+WGhee9rumihOiuvuS4jeWPr+imhuebluOAguWLvumAieW3peWFt+W5tuWhq+WGmeWQjeensOWQju+8jOWPr+WPpuWtmOS4uuWFseS6q+mihOiuvuOAgidcbiAgICAgICAgICAgIDogJ+e8lui+keWQjeensOWQjuS/neWtmOWNs+WPr+mHjeWRveWQjeOAguS/neWtmOS8muabtOaWsOacrOacuuWFseS6q+W6k++8jOeCueWHu+OAjOW6lOeUqOOAjeaJjeabtOaWsOacrOmhueebruOAgic7XG4gICAgICAgIGNvbnN0IHBlbmRpbmcgPSBkaXJ0eSA/ICfojYnnqL/mnKrkv53lrZjvvIwnICsgKHRoaXMubWFuYWdlci5oaWRkZW4gPyAn5bGV5byA44CM566h55CG44CN5Y+v5L+d5a2Y5oiW5pKk6ZSA44CCJyA6ICfkv53lrZjlkI7lj6/lupTnlKjjgIInKVxuICAgICAgICAgICAgOiBhY3RpdmUuaWQgPT09ICd1bmF2YWlsYWJsZScgJiYgaXNBY3RpdmUgPyAn6K+35Zyo5LiL5ouJ5qGG6YCJ5oup6aKE6K6+77yM54K55Ye744CM5bqU55So44CN5oGi5aSN44CCJ1xuICAgICAgICAgICAgOiAhY3VycmVudCA/ICfmnKzlnLDlia/mnKzlj6/lnKjjgIznrqHnkIbjgI3kuK3lj6blrZjkuLrmlrDpooTorr7jgIInXG4gICAgICAgICAgICA6IGlzQWN0aXZlID8gJ+W3suaYr+W9k+WJjemhueebrueahOmihOiuvuOAgicgOiAn6aKE6KeI5Lit77yM54K55Ye744CM5bqU55So44CN5YiH5o2i5pys6aG555uu55qE5bel5YW35YiX6KGo44CCJztcbiAgICAgICAgdGhpcy5lbCgnc3RhdHVzJykudGV4dENvbnRlbnQgPSB0aGlzLm1lc3NhZ2UgfHwgcGVuZGluZztcbiAgICAgICAgdGhpcy5ub3RpY2UoJ2RlcGVuZGVuY2llcycsIGRlcGVuZGVuY2llcyh0aGlzLnRvb2xzLCBhY3RpdmUpKTtcbiAgICAgICAgdGhpcy5ub3RpY2UoJ3VwZGF0ZScsIGxhdGVzdCAmJiAhc2FtZVByZXNldChhY3RpdmUsIGxhdGVzdCkgPyBkZXNjcmliZVVwZGF0ZShhY3RpdmUsIGxhdGVzdCkgOiAnJyk7XG4gICAgICAgIGNvbnN0IGNvbmZsaWN0ID0gb3V0ZGF0ZWQgJiYgZGlydHkgPyAn5YWx5Lqr6aKE6K6+5bey5Y+Y5pu044CC6K+35Y+m5a2Y6I2J56i/5oiW5pKk6ZSA57yW6L6R5Lul6L295YWl5pyA5paw54mI44CCJyA6ICcnO1xuICAgICAgICB0aGlzLm5vdGljZSgnd2FybmluZycsIFt3YXJuaW5nLCBjb25mbGljdF0uZmlsdGVyKEJvb2xlYW4pLmpvaW4oJ1xcbicpKTtcbiAgICB9XG5cbiAgICBwcml2YXRlIHJlbmRlclRvb2xzKCkge1xuICAgICAgICBpZiAodGhpcy5tYW5hZ2VyLmhpZGRlbiB8fCAhdGhpcy5zdGF0ZSkgcmV0dXJuO1xuICAgICAgICBjb25zdCBsaXN0ID0gdGhpcy5lbCgndG9vbHMnKTtcbiAgICAgICAgY29uc3Qgc2VhcmNoID0gdGhpcy5zZWFyY2gudmFsdWUudHJpbSgpLnRvTG93ZXJDYXNlKCk7XG4gICAgICAgIGNvbnN0IHNlY3Rpb25zID0gbmV3IE1hcDxzdHJpbmcsIFRvb2xbXT4oKTtcbiAgICAgICAgZm9yIChjb25zdCB0b29sIG9mIHRoaXMuc3RhdGUuY2F0YWxvZykge1xuICAgICAgICAgICAgY29uc3Qga2V5ID0gZ3JvdXBOYW1lKHRvb2wubmFtZSk7XG4gICAgICAgICAgICBpZiAodGhpcy5vbmx5U2VsZWN0ZWQuY2hlY2tlZCAmJiAhdGhpcy50b29scy5oYXModG9vbC5uYW1lKSkgY29udGludWU7XG4gICAgICAgICAgICBpZiAoc2VhcmNoICYmICEoa2V5ICsgJyAnICsgdG9vbC5uYW1lICsgJyAnICsgdG9vbC50aXRsZSkudG9Mb3dlckNhc2UoKS5pbmNsdWRlcyhzZWFyY2gpKSBjb250aW51ZTtcbiAgICAgICAgICAgIGlmICghc2VjdGlvbnMuaGFzKGtleSkpIHNlY3Rpb25zLnNldChrZXksIFtdKTtcbiAgICAgICAgICAgIHNlY3Rpb25zLmdldChrZXkpIS5wdXNoKHRvb2wpO1xuICAgICAgICB9XG4gICAgICAgIGxpc3QudGV4dENvbnRlbnQgPSAnJztcbiAgICAgICAgZm9yIChjb25zdCBba2V5LCByb3dzXSBvZiBzZWN0aW9ucykge1xuICAgICAgICAgICAgY29uc3Qgc2VjdGlvbiA9IGRvY3VtZW50LmNyZWF0ZUVsZW1lbnQoJ2RldGFpbHMnKTtcbiAgICAgICAgICAgIHNlY3Rpb24ub3BlbiA9IHRydWU7XG4gICAgICAgICAgICBjb25zdCBoZWFkaW5nID0gZG9jdW1lbnQuY3JlYXRlRWxlbWVudCgnc3VtbWFyeScpO1xuICAgICAgICAgICAgY29uc3QgY291bnQgPSBkb2N1bWVudC5jcmVhdGVFbGVtZW50KCdzcGFuJyk7XG4gICAgICAgICAgICBjb25zdCB1cGRhdGVDb3VudCA9ICgpID0+IHtcbiAgICAgICAgICAgICAgICBjb3VudC50ZXh0Q29udGVudCA9IHJvd3MuZmlsdGVyKCh0KSA9PiB0aGlzLnRvb2xzLmhhcyh0Lm5hbWUpKS5sZW5ndGggKyAnIC8gJyArIHJvd3MubGVuZ3RoO1xuICAgICAgICAgICAgfTtcbiAgICAgICAgICAgIHVwZGF0ZUNvdW50KCk7XG4gICAgICAgICAgICBoZWFkaW5nLnRleHRDb250ZW50ID0ga2V5O1xuICAgICAgICAgICAgaGVhZGluZy5hcHBlbmRDaGlsZChjb3VudCk7XG4gICAgICAgICAgICBjb25zdCBpdGVtcyA9IGRvY3VtZW50LmNyZWF0ZUVsZW1lbnQoJ2RpdicpO1xuICAgICAgICAgICAgaXRlbXMuY2xhc3NOYW1lID0gJ3ByZXNldC1pdGVtcyc7XG4gICAgICAgICAgICBmb3IgKGNvbnN0IHRvb2wgb2Ygcm93cykge1xuICAgICAgICAgICAgICAgIGNvbnN0IGxhYmVsID0gZG9jdW1lbnQuY3JlYXRlRWxlbWVudCgnbGFiZWwnKTtcbiAgICAgICAgICAgICAgICBsYWJlbC50aXRsZSA9IHRvb2wuZGVzY3JpcHRpb247XG4gICAgICAgICAgICAgICAgY29uc3QgaW5wdXQgPSBkb2N1bWVudC5jcmVhdGVFbGVtZW50KCdpbnB1dCcpO1xuICAgICAgICAgICAgICAgIGlucHV0LnR5cGUgPSAnY2hlY2tib3gnO1xuICAgICAgICAgICAgICAgIGlucHV0LnZhbHVlID0gdG9vbC5uYW1lO1xuICAgICAgICAgICAgICAgIGlucHV0LmNoZWNrZWQgPSB0aGlzLnRvb2xzLmhhcyh0b29sLm5hbWUpO1xuICAgICAgICAgICAgICAgIGlucHV0Lm9uY2hhbmdlID0gKCkgPT4ge1xuICAgICAgICAgICAgICAgICAgICBpZiAoaW5wdXQuY2hlY2tlZCkgdGhpcy50b29scy5hZGQodG9vbC5uYW1lKTtcbiAgICAgICAgICAgICAgICAgICAgZWxzZSB0aGlzLnRvb2xzLmRlbGV0ZSh0b29sLm5hbWUpO1xuICAgICAgICAgICAgICAgICAgICB0aGlzLmVkaXRlZCgpO1xuICAgICAgICAgICAgICAgICAgICBpZiAodGhpcy5vbmx5U2VsZWN0ZWQuY2hlY2tlZCkgdGhpcy5yZW5kZXJUb29scygpO1xuICAgICAgICAgICAgICAgICAgICBlbHNlIHVwZGF0ZUNvdW50KCk7XG4gICAgICAgICAgICAgICAgfTtcbiAgICAgICAgICAgICAgICBjb25zdCB0aXRsZSA9IGRvY3VtZW50LmNyZWF0ZUVsZW1lbnQoJ3NwYW4nKTtcbiAgICAgICAgICAgICAgICB0aXRsZS50ZXh0Q29udGVudCA9IHRvb2wudGl0bGU7XG4gICAgICAgICAgICAgICAgY29uc3QgY29kZSA9IGRvY3VtZW50LmNyZWF0ZUVsZW1lbnQoJ2NvZGUnKTtcbiAgICAgICAgICAgICAgICBjb2RlLnRleHRDb250ZW50ID0gdG9vbC5uYW1lO1xuICAgICAgICAgICAgICAgIGxhYmVsLmFwcGVuZChpbnB1dCwgdGl0bGUsIGNvZGUpO1xuICAgICAgICAgICAgICAgIGl0ZW1zLmFwcGVuZENoaWxkKGxhYmVsKTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIHNlY3Rpb24uYXBwZW5kKGhlYWRpbmcsIGl0ZW1zKTtcbiAgICAgICAgICAgIGxpc3QuYXBwZW5kQ2hpbGQoc2VjdGlvbik7XG4gICAgICAgIH1cbiAgICAgICAgaWYgKCFzZWN0aW9ucy5zaXplKSB7XG4gICAgICAgICAgICBjb25zdCBlbXB0eSA9IGRvY3VtZW50LmNyZWF0ZUVsZW1lbnQoJ3AnKTtcbiAgICAgICAgICAgIGVtcHR5LmNsYXNzTmFtZSA9ICd0aXAnO1xuICAgICAgICAgICAgZW1wdHkudGV4dENvbnRlbnQgPSAn5rKh5pyJ5Yy56YWN55qE5bel5YW344CCJztcbiAgICAgICAgICAgIGxpc3QuYXBwZW5kQ2hpbGQoZW1wdHkpO1xuICAgICAgICB9XG4gICAgfVxuXG4gICAgYXN5bmMgY2FuRGlzY2FyZCgpIHtcbiAgICAgICAgcmV0dXJuICF0aGlzLmRpcnR5IHx8IHRoaXMuY29uZmlybSgn5b2T5YmN5bel5YW36aKE6K6+6L+Y5pyJ5pyq5L+d5a2Y55qE57yW6L6R44CC5piv5ZCm5pS+5byD6I2J56i/77yfJywgJ+aUvuW8g+iNieeovycpO1xuICAgIH1cblxuICAgIGRpc2NhcmQoKSB7XG4gICAgICAgIGlmICh0aGlzLnNlbGVjdGVkICYmIHRoaXMuc3RhdGUpIHRoaXMuY2hvb3NlKHRoaXMuZmluZCh0aGlzLnNlbGVjdGVkLmlkKSB8fCB0aGlzLnN0YXRlLmFjdGl2ZSk7XG4gICAgfVxuXG4gICAgcHJpdmF0ZSBhc3luYyBydW4oYWN0aW9uOiAoKSA9PiBQcm9taXNlPHZvaWQ+KSB7XG4gICAgICAgIGlmICh0aGlzLmJ1c3kgfHwgdGhpcy5kaXNwb3NlZCkgcmV0dXJuO1xuICAgICAgICB0aGlzLmdlbmVyYXRpb24rKztcbiAgICAgICAgdGhpcy5idXN5ID0gdHJ1ZTtcbiAgICAgICAgY29uc3QgY29udHJvbHMgPSB0aGlzLmVsPEhUTUxGaWVsZFNldEVsZW1lbnQ+KCdjb250cm9scycpO1xuICAgICAgICBjb250cm9scy5kaXNhYmxlZCA9IHRydWU7XG4gICAgICAgIHRoaXMubm90aWNlKCdlcnJvcicpO1xuICAgICAgICB0cnkge1xuICAgICAgICAgICAgYXdhaXQgYWN0aW9uKCk7XG4gICAgICAgIH0gY2F0Y2ggKGU6IGFueSkge1xuICAgICAgICAgICAgdGhpcy5ub3RpY2UoJ2Vycm9yJywgZT8ubWVzc2FnZSB8fCBTdHJpbmcoZSkpO1xuICAgICAgICB9IGZpbmFsbHkge1xuICAgICAgICAgICAgdGhpcy5idXN5ID0gZmFsc2U7XG4gICAgICAgICAgICBjb250cm9scy5kaXNhYmxlZCA9IHRoaXMuZGlzY29ubmVjdGVkO1xuICAgICAgICB9XG4gICAgfVxuXG4gICAgcHJpdmF0ZSBhc3luYyB3cml0ZShtZXRob2Q6IHN0cmluZywgYXJnczogb2JqZWN0KSB7XG4gICAgICAgIGNvbnN0IHJlc3VsdCA9IGF3YWl0IHRoaXMucmVxdWVzdChtZXRob2QsIGFyZ3MpO1xuICAgICAgICBpZiAoIXJlc3VsdC5vayB8fCAhcmVzdWx0LnN0YXRlKSB0aHJvdyBuZXcgRXJyb3IocmVzdWx0LmVycm9yIHx8ICfmnKrog73noa7orqTpooTorr7nirbmgIHvvIzor7fliLfmlrDlkI7moLjlr7njgIInKTtcbiAgICAgICAgdGhpcy5zdGF0ZSA9IHJlc3VsdC5zdGF0ZTtcbiAgICAgICAgcmV0dXJuIHJlc3VsdDtcbiAgICB9XG5cbiAgICBwcml2YXRlIHNhdmUoY29weTogYm9vbGVhbikge1xuICAgICAgICByZXR1cm4gdGhpcy5ydW4oYXN5bmMgKCkgPT4ge1xuICAgICAgICAgICAgY29uc3QgcHJlc2V0ID0gdGhpcy5zZWxlY3RlZCE7XG4gICAgICAgICAgICBjb25zdCBuYW1lID0gdGhpcy5uYW1lLnZhbHVlLnRyaW0oKTtcbiAgICAgICAgICAgIGlmICghbmFtZSkgdGhyb3cgbmV3IEVycm9yKCfor7fovpPlhaXoh6rlrprkuYnpooTorr7lkI3np7DjgIInKTtcbiAgICAgICAgICAgIGlmICh0aGlzLnN0YXRlIS5wcmVzZXRzLnNvbWUoKHApID0+IHAubmFtZS50b0xvd2VyQ2FzZSgpID09PSBuYW1lLnRvTG93ZXJDYXNlKCkgJiYgKGNvcHkgfHwgcHJlc2V0LmlkICE9PSBwLmlkKSkpXG4gICAgICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKCfpooTorr7lkI3np7Dlt7LlrZjlnKjvvIzor7fovpPlhaXkuI3lkIznmoTlkI3np7DjgIInKTtcbiAgICAgICAgICAgIGNvbnN0IGlkID0gY29weSA/IHt9IDogeyBpZDogcHJlc2V0LmlkLCByZXZpc2lvbjogcHJlc2V0LnJldmlzaW9uIH07XG4gICAgICAgICAgICBjb25zdCB7IHNhdmVkIH0gPSBhd2FpdCB0aGlzLndyaXRlKCdwcmVzZXQtc2F2ZScsIHsgLi4uaWQsIG5hbWUsIHRvb2xzOiBbLi4udGhpcy50b29sc10gfSk7XG4gICAgICAgICAgICBpZiAoIXNhdmVkKSB0aHJvdyBuZXcgRXJyb3IoJ+acqui/lOWbnuS/neWtmOeahOmihOiuvu+8jOivt+WIt+aWsOWQjuaguOWvueOAgicpO1xuICAgICAgICAgICAgdGhpcy5jaG9vc2Uoc2F2ZWQsICflt7Lkv53lrZjjgIwnICsgc2F2ZWQubmFtZSArICfjgI3jgILngrnlh7vjgIzlupTnlKjjgI3mm7TmlrDmnKzpobnnm67jgIInKTtcbiAgICAgICAgfSk7XG4gICAgfVxuXG4gICAgcHJpdmF0ZSByZW1vdmUoKSB7XG4gICAgICAgIHJldHVybiB0aGlzLnJ1bihhc3luYyAoKSA9PiB7XG4gICAgICAgICAgICBjb25zdCB7IG5hbWUsIGlkLCByZXZpc2lvbiB9ID0gdGhpcy5zZWxlY3RlZCE7XG4gICAgICAgICAgICBjb25zdCBkcmFmdCA9IHRoaXMuZGlydHkgPyAn5q2k5pON5L2c5Lmf5bCG5Lii5byD5pyq5L+d5a2Y55qE57yW6L6R44CCJyA6ICcnO1xuICAgICAgICAgICAgaWYgKCFhd2FpdCB0aGlzLmNvbmZpcm0oJ+S7juacrOacuuWFseS6q+W6k+WIoOmZpOOAjCcgKyBuYW1lICsgJ+OAje+8n+W3suW6lOeUqOivpemihOiuvueahOmhueebruS/neeVmeacrOWcsOWJr+acrOOAgicgKyBkcmFmdCwgJ+WIoOmZpCcpKSByZXR1cm47XG4gICAgICAgICAgICBhd2FpdCB0aGlzLndyaXRlKCdwcmVzZXQtZGVsZXRlJywgeyBpZCwgcmV2aXNpb24gfSk7XG4gICAgICAgICAgICBjb25zdCBhY3RpdmUgPSB0aGlzLnN0YXRlIS5hY3RpdmU7XG4gICAgICAgICAgICB0aGlzLmNob29zZSh0aGlzLmZpbmQoYWN0aXZlLmlkKSB8fCBhY3RpdmUsICflt7Lku47lhbHkuqvlupPliKDpmaTvvIzlvZPliY3pobnnm67nmoTlt6XlhbfliJfooajmnKrmlLnlj5jjgIInKTtcbiAgICAgICAgfSk7XG4gICAgfVxuXG4gICAgcHJpdmF0ZSBhcHBseSgpIHtcbiAgICAgICAgcmV0dXJuIHRoaXMucnVuKGFzeW5jICgpID0+IHtcbiAgICAgICAgICAgIGNvbnN0IHsgaWQsIHJldmlzaW9uIH0gPSB0aGlzLnNlbGVjdGVkITtcbiAgICAgICAgICAgIGlmICghdGhpcy50b29scy5zaXplICYmICFhd2FpdCB0aGlzLmNvbmZpcm0oJ+WwhuWFs+mXreacrOmhueebruaJgOaciSBNQ1Ag5bel5YW344CCJywgJ+W6lOeUqCcpKSByZXR1cm47XG4gICAgICAgICAgICBjb25zdCBwcmV2aW91cyA9IHRoaXMuc3RhdGUhLnZlcnNpb247XG4gICAgICAgICAgICBhd2FpdCB0aGlzLndyaXRlKCdwcmVzZXQtYXBwbHknLCB7IGlkLCByZXZpc2lvbiB9KTtcbiAgICAgICAgICAgIGNvbnN0IG5vdGUgPSB0aGlzLnN0YXRlIS52ZXJzaW9uICE9PSBwcmV2aW91c1xuICAgICAgICAgICAgICAgID8gJ+W3sueUn+aViOOAguiLpeWuouaIt+err+S7jeaYvuekuuaXp+W3peWFt++8jOivt+WIt+aWsOW3peWFt+WIl+ihqOaIlumHjeaWsOi/nuaOpeOAgidcbiAgICAgICAgICAgICAgICA6ICflt7LlupTnlKjvvIzlt6XlhbfliJfooajmnKrlj5jljJbjgIInO1xuICAgICAgICAgICAgdGhpcy5jaG9vc2UodGhpcy5zdGF0ZSEuYWN0aXZlLCBub3RlKTtcbiAgICAgICAgfSk7XG4gICAgfVxuXG4gICAgLyoqIOi9ruivouaXouS4jeimhueblueUqOaIt+iNieeov++8jOS5n+S4jeWFgeiuuOi/n+WIsOeahOafpeivoue7k+aenOimhuebluaWsOWGmeWFpeOAgiAqL1xuICAgIGFzeW5jIHJlZnJlc2goKSB7XG4gICAgICAgIGlmICh0aGlzLmJ1c3kgfHwgdGhpcy5yZWZyZXNoaW5nIHx8IHRoaXMuZGlzcG9zZWQpIHJldHVybjtcbiAgICAgICAgY29uc3QgZ2VuZXJhdGlvbiA9IHRoaXMuZ2VuZXJhdGlvbjtcbiAgICAgICAgdGhpcy5yZWZyZXNoaW5nID0gdHJ1ZTtcbiAgICAgICAgdHJ5IHtcbiAgICAgICAgICAgIGNvbnN0IHsgc3RhdGUsIG9rLCBlcnJvciB9ID0gYXdhaXQgdGhpcy5yZXF1ZXN0KCdwcmVzZXQtc3RhdGUnKTtcbiAgICAgICAgICAgIGlmICh0aGlzLmRpc3Bvc2VkIHx8IGdlbmVyYXRpb24gIT09IHRoaXMuZ2VuZXJhdGlvbikgcmV0dXJuO1xuICAgICAgICAgICAgaWYgKCFvayB8fCAhc3RhdGUpIHRocm93IG5ldyBFcnJvcihlcnJvciB8fCAn5peg5rOV6K+75Y+W5bel5YW36aKE6K6+44CCJyk7XG4gICAgICAgICAgICBjb25zdCByZWNvbm5lY3QgPSB0aGlzLmRpc2Nvbm5lY3RlZDtcbiAgICAgICAgICAgIGlmIChyZWNvbm5lY3QpIHRoaXMubm90aWNlKCdlcnJvcicpO1xuICAgICAgICAgICAgdGhpcy5kaXNjb25uZWN0ZWQgPSBmYWxzZTtcbiAgICAgICAgICAgIHRoaXMuZWw8SFRNTEZpZWxkU2V0RWxlbWVudD4oJ2NvbnRyb2xzJykuZGlzYWJsZWQgPSBmYWxzZTtcbiAgICAgICAgICAgIGNvbnN0IG9sZCA9IHRoaXMuc3RhdGU7XG4gICAgICAgICAgICB0aGlzLnN0YXRlID0gc3RhdGU7XG4gICAgICAgICAgICBpZiAoIXRoaXMuc2VsZWN0ZWQpIHtcbiAgICAgICAgICAgICAgICB0aGlzLmNob29zZSh0aGlzLmZpbmQoc3RhdGUuYWN0aXZlLmlkKSB8fCBzdGF0ZS5hY3RpdmUpO1xuICAgICAgICAgICAgICAgIHJldHVybjtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIGNvbnN0IGxhdGVzdCA9IHRoaXMuZmluZCh0aGlzLnNlbGVjdGVkLmlkKTtcbiAgICAgICAgICAgIGlmICghcmVjb25uZWN0ICYmIG9sZCAmJiBvbGQudmVyc2lvbiA9PT0gc3RhdGUudmVyc2lvbiAmJiBvbGQud2FybmluZyA9PT0gc3RhdGUud2FybmluZyAmJlxuICAgICAgICAgICAgICAgIEpTT04uc3RyaW5naWZ5KG9sZC5wcmVzZXRzKSA9PT0gSlNPTi5zdHJpbmdpZnkoc3RhdGUucHJlc2V0cykgJiZcbiAgICAgICAgICAgICAgICBKU09OLnN0cmluZ2lmeShvbGQuYWN0aXZlKSA9PT0gSlNPTi5zdHJpbmdpZnkoc3RhdGUuYWN0aXZlKSAmJlxuICAgICAgICAgICAgICAgIG9sZC5jYXRhbG9nLmxlbmd0aCA9PT0gc3RhdGUuY2F0YWxvZy5sZW5ndGggJiZcbiAgICAgICAgICAgICAgICBvbGQuY2F0YWxvZy5ldmVyeSgodG9vbCwgaSkgPT4gdG9vbC5uYW1lID09PSBzdGF0ZS5jYXRhbG9nW2ldLm5hbWUgJiZcbiAgICAgICAgICAgICAgICAgICAgdG9vbC5ieXRlcyA9PT0gc3RhdGUuY2F0YWxvZ1tpXS5ieXRlcyAmJiB0b29sLmRlc2NyaXB0aW9uID09PSBzdGF0ZS5jYXRhbG9nW2ldLmRlc2NyaXB0aW9uKSkgcmV0dXJuO1xuICAgICAgICAgICAgaWYgKGxhdGVzdCAmJiAhc2FtZVByZXNldChsYXRlc3QsIHRoaXMuc2VsZWN0ZWQpICYmICF0aGlzLmRpcnR5KSB7XG4gICAgICAgICAgICAgICAgdGhpcy5jaG9vc2UobGF0ZXN0KTtcbiAgICAgICAgICAgIH0gZWxzZSB7XG4gICAgICAgICAgICAgICAgdGhpcy5tZXNzYWdlID0gJyc7XG4gICAgICAgICAgICAgICAgdGhpcy5yZW5kZXJPcHRpb25zKCk7XG4gICAgICAgICAgICAgICAgdGhpcy5yZW5kZXJTdW1tYXJ5KCk7XG4gICAgICAgICAgICAgICAgdGhpcy5yZW5kZXJUb29scygpO1xuICAgICAgICAgICAgfVxuICAgICAgICB9IGNhdGNoIChlOiBhbnkpIHtcbiAgICAgICAgICAgIGlmICh0aGlzLmRpc3Bvc2VkIHx8IGdlbmVyYXRpb24gIT09IHRoaXMuZ2VuZXJhdGlvbikgcmV0dXJuO1xuICAgICAgICAgICAgdGhpcy5kaXNjb25uZWN0ZWQgPSB0cnVlO1xuICAgICAgICAgICAgdGhpcy5lbDxIVE1MRmllbGRTZXRFbGVtZW50PignY29udHJvbHMnKS5kaXNhYmxlZCA9IHRydWU7XG4gICAgICAgICAgICB0aGlzLmVsKCdhY3RpdmUnKS50ZXh0Q29udGVudCA9ICfmnKrov57mjqUgwrcg55Sf5pWI54q25oCB5b6F5qC45a+5JztcbiAgICAgICAgICAgIHRoaXMuZWwoJ3N0YXR1cycpLnRleHRDb250ZW50ID0gdGhpcy5zdGF0ZSA/ICfku4XmmL7npLrmlq3lvIDliY3nmoTphY3nva7jgIInIDogJyc7XG4gICAgICAgICAgICB0aGlzLm5vdGljZSgnZXJyb3InLCBlPy5tZXNzYWdlIHx8IFN0cmluZyhlKSk7XG4gICAgICAgIH0gZmluYWxseSB7XG4gICAgICAgICAgICB0aGlzLnJlZnJlc2hpbmcgPSBmYWxzZTtcbiAgICAgICAgfVxuICAgIH1cblxuICAgIGRpc3Bvc2UoKSB7IHRoaXMuZGlzcG9zZWQgPSB0cnVlOyB9XG59XG4iXX0=