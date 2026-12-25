"use strict";
var __rest = (this && this.__rest) || function (s, e) {
    var t = {};
    for (var p in s) if (Object.prototype.hasOwnProperty.call(s, p) && e.indexOf(p) < 0)
        t[p] = s[p];
    if (s != null && typeof Object.getOwnPropertySymbols === "function")
        for (var i = 0, p = Object.getOwnPropertySymbols(s); i < p.length; i++) {
            if (e.indexOf(p[i]) < 0 && Object.prototype.propertyIsEnumerable.call(s, p[i]))
                t[p[i]] = s[p[i]];
        }
    return t;
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.creator388 = void 0;
exports.versionInfo = versionInfo;
exports.projectId = projectId;
exports.protectOperations = protectOperations;
const async_hooks_1 = require("async_hooks");
const crypto_1 = require("crypto");
const fs_1 = require("fs");
const path_1 = require("path");
const editorSession = (0, crypto_1.randomUUID)();
const batchContext = new async_hooks_1.AsyncLocalStorage();
// The bridge can re-require operations.ts after a rebuild. Imported operation
// objects may survive that reload and must not be wrapped a second time.
const protectedOps = new WeakSet();
const unpack = (value) => { var _a, _b; return String((_b = (_a = value === null || value === void 0 ? void 0 : value.value) !== null && _a !== void 0 ? _a : value) !== null && _b !== void 0 ? _b : ''); };
function versionInfo() {
    var _a;
    const raw = String(((_a = Editor.App) === null || _a === void 0 ? void 0 : _a.version) || '');
    return { version: raw, adapter: raw === '3.8.8' ? 'creator-3.8.8' : null, supported: raw === '3.8.8' };
}
function projectId(root) {
    const pkg = JSON.parse((0, fs_1.readFileSync)((0, path_1.join)(root, 'package.json'), 'utf8'));
    return String(pkg.uuid || (0, path_1.resolve)(root));
}
exports.creator388 = {
    async tree() {
        return Editor.Message.request('scene', 'query-node-tree');
    },
    async previewUrl() {
        try {
            return await Editor.Message.request('preview', 'query-preview-url');
        }
        catch (_a) {
            return null;
        }
    },
    executable() {
        const app = Editor.App.path;
        if (process.platform === 'win32')
            return (0, path_1.join)((0, path_1.dirname)((0, path_1.dirname)(app)), 'CocosCreator.exe');
        return process.execPath;
    },
    async context() {
        var _a, _b, _c;
        const root = Editor.Project.path;
        const project = projectId(root);
        const t = await this.tree();
        const first = (_a = t === null || t === void 0 ? void 0 : t.children) === null || _a === void 0 ? void 0 : _a[0];
        const uuid = unpack(t === null || t === void 0 ? void 0 : t.uuid);
        const prefab = /-scene$/.test(unpack(t === null || t === void 0 ? void 0 : t.name)) && unpack(first === null || first === void 0 ? void 0 : first.name) === 'should_hide_in_hierarchy';
        if (!uuid)
            throw new Error('场景文档未就绪');
        const doc = prefab ? 'prefab' : 'scene';
        const guard = {
            projectId: project,
            sceneUuid: uuid,
            editorSession,
            documentId: doc + '/' + uuid + (prefab ? '/' + unpack((_c = (_b = first === null || first === void 0 ? void 0 : first.children) === null || _b === void 0 ? void 0 : _b[0]) === null || _c === void 0 ? void 0 : _c.uuid) : ''),
        };
        return { guard, documentKind: doc };
    },
};
const guardSchema = {
    type: 'object',
    additionalProperties: false,
    required: ['projectId', 'sceneUuid', 'editorSession', 'documentId'],
    properties: Object.fromEntries(['projectId', 'sceneUuid', 'editorSession', 'documentId'].map((k) => [k, { type: 'string', minLength: 1 }])),
    description: '复制 scene_status 返回的 guard；编辑器重载或文档切换时拒绝旧目标。',
};
async function check(expected) {
    if (!expected ||
        typeof expected !== 'object' ||
        !guardSchema.required.every((k) => typeof expected[k] === 'string' && expected[k]))
        throw new Error('guard 必须完整复制 scene_status 的目标标识');
    const { guard } = await exports.creator388.context();
    const changed = Object.keys(guard).filter((k) => expected[k] !== guard[k]);
    if (changed.length)
        throw Object.assign(new Error('编辑目标已改变，请重新查询 scene_status'), {
            data: { code: 'STALE_TARGET', changed },
        });
}
function protectOperations(ops) {
    for (const op of ops) {
        if (protectedOps.has(op))
            continue;
        protectedOps.add(op);
        const original = op.run.bind(op);
        if (['editor.info', 'scene.status'].includes(op.name)) {
            op.run = async (args) => {
                const result = await original(args);
                let ctx;
                try {
                    ctx = await exports.creator388.context();
                }
                catch (_a) {
                    ctx = { guard: null, documentKind: 'unavailable' };
                }
                return Object.assign(Object.assign(Object.assign({}, result), ctx), { versionSupport: versionInfo(), capabilities: {
                        editorOperations: ops.length,
                        browserDriver: 'on-demand',
                        debug: 'opt-in',
                        previewAddress: 'probe-or-explicit',
                        build: 'isolated-cli',
                        atomicMultiAssetUndo: false,
                    } });
            };
            continue;
        }
        if (!/^(node|scene|asset|script|prefab|material|model|camera|animation|project|batch|build)\./.test(op.name))
            continue;
        // New features require the tested adapter. Older calls retain their existing behavior.
        const feature = /^(model|camera|material|animation|build)\.|^node\.(reparent|getBounds|setTransform|align|snapGround)$|^(asset|prefab)\.inspect$|^scene\.validate$/.test(op.name);
        op.schema = Object.assign(Object.assign({}, op.schema), { properties: Object.assign(Object.assign({}, op.schema.properties), { guard: guardSchema }) });
        op.params = Object.assign(Object.assign({}, op.params), { guard: guardSchema.description });
        op.run = async (args) => {
            var _a;
            const inherited = batchContext.getStore();
            const { guard } = args, rest = __rest(args, ["guard"]);
            const explicit = Object.prototype.hasOwnProperty.call(args, 'guard');
            if ((feature || explicit || inherited) &&
                typeof Editor !== 'undefined' &&
                ((_a = Editor.App) === null || _a === void 0 ? void 0 : _a.version) &&
                !versionInfo().supported)
                throw new Error('此操作需要 Creator 3.8.8 适配层');
            if (inherited)
                await check(inherited);
            if (explicit)
                await check(guard);
            if (op.name === 'batch.run' && explicit)
                return batchContext.run(guard, () => original(rest));
            return original(rest);
        };
    }
}
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoiY3JlYXRvcjM4OC5qcyIsInNvdXJjZVJvb3QiOiIiLCJzb3VyY2VzIjpbIi4uL3NvdXJjZS9jcmVhdG9yMzg4LnRzIl0sIm5hbWVzIjpbXSwibWFwcGluZ3MiOiI7Ozs7Ozs7Ozs7Ozs7O0FBbUJBLGtDQUdDO0FBQ0QsOEJBR0M7QUE4REQsOENBMERDO0FBbEpELDZDQUFnRDtBQUNoRCxtQ0FBb0M7QUFDcEMsMkJBQWtDO0FBQ2xDLCtCQUE4QztBQVM5QyxNQUFNLGFBQWEsR0FBRyxJQUFBLG1CQUFVLEdBQUUsQ0FBQztBQUNuQyxNQUFNLFlBQVksR0FBRyxJQUFJLCtCQUFpQixFQUFlLENBQUM7QUFDMUQsOEVBQThFO0FBQzlFLHlFQUF5RTtBQUN6RSxNQUFNLFlBQVksR0FBRyxJQUFJLE9BQU8sRUFBdUIsQ0FBQztBQUN4RCxNQUFNLE1BQU0sR0FBRyxDQUFDLEtBQVUsRUFBVSxFQUFFLGVBQUMsT0FBQSxNQUFNLENBQUMsTUFBQSxNQUFBLEtBQUssYUFBTCxLQUFLLHVCQUFMLEtBQUssQ0FBRSxLQUFLLG1DQUFJLEtBQUssbUNBQUksRUFBRSxDQUFDLENBQUEsRUFBQSxDQUFDO0FBRTNFLFNBQWdCLFdBQVc7O0lBQ3ZCLE1BQU0sR0FBRyxHQUFHLE1BQU0sQ0FBQyxDQUFBLE1BQUEsTUFBTSxDQUFDLEdBQUcsMENBQUUsT0FBTyxLQUFJLEVBQUUsQ0FBQyxDQUFDO0lBQzlDLE9BQU8sRUFBRSxPQUFPLEVBQUUsR0FBRyxFQUFFLE9BQU8sRUFBRSxHQUFHLEtBQUssT0FBTyxDQUFDLENBQUMsQ0FBQyxlQUFlLENBQUMsQ0FBQyxDQUFDLElBQUksRUFBRSxTQUFTLEVBQUUsR0FBRyxLQUFLLE9BQU8sRUFBRSxDQUFDO0FBQzNHLENBQUM7QUFDRCxTQUFnQixTQUFTLENBQUMsSUFBWTtJQUNsQyxNQUFNLEdBQUcsR0FBRyxJQUFJLENBQUMsS0FBSyxDQUFDLElBQUEsaUJBQVksRUFBQyxJQUFBLFdBQUksRUFBQyxJQUFJLEVBQUUsY0FBYyxDQUFDLEVBQUUsTUFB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LElBQUksQ0FBQyxDQUFDO1FBQzFCLENBQUMsQ0FBQztJQUNOLENBQUM7QUFDTCxDQUFDIiwic291cmNlc0NvbnRlbnQiOlsiaW1wb3J0IHsgQXN5bmNMb2NhbFN0b3JhZ2UgfSBmcm9tICdhc3luY19ob29rcyc7XG5pbXBvcnQgeyByYW5kb21VVUlEIH0gZnJvbSAnY3J5cHRvJztcbmltcG9ydCB7IHJlYWRGaWxlU3luYyB9IGZyb20gJ2ZzJztcbmltcG9ydCB7IGRpcm5hbWUsIGpvaW4sIHJlc29sdmUgfSBmcm9tICdwYXRoJztcbmltcG9ydCB0eXBlIHsgT3BlcmF0aW9uRGVmaW5pdGlvbiB9IGZyb20gJy4vb3BlcmF0aW9ucyc7XG5cbmV4cG9ydCBpbnRlcmZhY2UgVGFyZ2V0R3VhcmQge1xuICAgIHByb2plY3RJZDogc3RyaW5nO1xuICAgIHNjZW5lVXVpZDogc3RyaW5nO1xuICAgIGVkaXRvclNlc3Npb246IHN0cmluZztcbiAgICBkb2N1bWVudElkOiBzdHJpbmc7XG59XG5jb25zdCBlZGl0b3JTZXNzaW9uID0gcmFuZG9tVVVJRCgpO1xuY29uc3QgYmF0Y2hDb250ZXh0ID0gbmV3IEFzeW5jTG9jYWxTdG9yYWdlPFRhcmdldEd1YXJkPigpO1xuLy8gVGhlIGJyaWRnZSBjYW4gcmUtcmVxdWlyZSBvcGVyYXRpb25zLnRzIGFmdGVyIGEgcmVidWlsZC4gSW1wb3J0ZWQgb3BlcmF0aW9uXG4vLyBvYmplY3RzIG1heSBzdXJ2aXZlIHRoYXQgcmVsb2FkIGFuZCBtdXN0IG5vdCBiZSB3cmFwcGVkIGEgc2Vjb25kIHRpbWUuXG5jb25zdCBwcm90ZWN0ZWRPcHMgPSBuZXcgV2Vha1NldDxPcGVyYXRpb25EZWZpbml0aW9uPigpO1xuY29uc3QgdW5wYWNrID0gKHZhbHVlOiBhbnkpOiBzdHJpbmcgPT4gU3RyaW5nKHZhbHVlPy52YWx1ZSA/PyB2YWx1ZSA/PyAnJyk7XG5cbmV4cG9ydCBmdW5jdGlvbiB2ZXJzaW9uSW5mbygpIHtcbiAgICBjb25zdCByYXcgPSBTdHJpbmcoRWRpdG9yLkFwcD8udmVyc2lvbiB8fCAnJyk7XG4gICAgcmV0dXJuIHsgdmVyc2lvbjogcmF3LCBhZGFwdGVyOiByYXcgPT09ICczLjguOCcgPyAnY3JlYXRvci0zLjguOCcgOiBudWxsLCBzdXBwb3J0ZWQ6IHJhdyA9PT0gJzMuOC44JyB9O1xufVxuZXhwb3J0IGZ1bmN0aW9uIHByb2plY3RJZChyb290OiBzdHJpbmcpIHtcbiAgICBjb25zdCBwa2cgPSBKU09OLnBhcnNlKHJlYWRGaWxlU3luYyhqb2luKHJvb3QsICdwYWNrYWdlLmpzb24nKSwgJ3V0ZjgnKSk7XG4gICAgcmV0dXJuIFN0cmluZyhwa2cudXVpZCB8fCByZXNvbHZlKHJvb3QpKTtcbn1cblxuZXhwb3J0IGNvbnN0IGNyZWF0b3IzODggPSB7XG4gICAgYXN5bmMgdHJlZSgpIHtcbiAgICAgICAgcmV0dXJuIEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoJ3NjZW5lJywgJ3F1ZXJ5LW5vZGUtdHJlZScpO1xuICAgIH0sXG4gICAgYXN5bmMgcHJldmlld1VybCgpIHtcbiAgICAgICAgdHJ5IHtcbiAgICAgICAgICAgIHJldHVybiBhd2FpdCAoRWRpdG9yLk1lc3NhZ2UucmVxdWVzdCBhcyBhbnkpKCdwcmV2aWV3JywgJ3F1ZXJ5LXByZXZpZXctdXJsJyk7XG4gICAgICAgIH0gY2F0Y2gge1xuICAgICAgICAgICAgcmV0dXJuIG51bGw7XG4gICAgICAgIH1cbiAgICB9LFxuICAgIGV4ZWN1dGFibGUoKSB7XG4gICAgICAgIGNvbnN0IGFwcCA9IEVkaXRvci5BcHAucGF0aDtcbiAgICAgICAgaWYgKHByb2Nlc3MucGxhdGZvcm0gPT09ICd3aW4zMicpIHJldHVybiBqb2luKGRpcm5hbWUoZGlybmFtZShhcHApKSwgJ0NvY29zQ3JlYXRvci5leGUnKTtcbiAgICAgICAgcmV0dXJuIHByb2Nlc3MuZXhlY1BhdGg7XG4gICAgfSxcbiAgICBhc3luYyBjb250ZXh0KCkge1xuICAgICAgICBjb25zdCByb290ID0gRWRpdG9yLlByb2plY3QucGF0aDtcbiAgICAgICAgY29uc3QgcHJvamVjdCA9IHByb2plY3RJZChyb290KTtcbiAgICAgICAgY29uc3QgdDogYW55ID0gYXdhaXQgdGhpcy50cmVlKCk7XG4gICAgICAgIGNvbnN0IGZpcnN0ID0gdD8uY2hpbGRyZW4/LlswXTtcbiAgICAgICAgY29uc3QgdXVpZCA9IHVucGFjayh0Py51dWlkKTtcbiAgICAgICAgY29uc3QgcHJlZmFiID0gLy1zY2VuZSQvLnRlc3QodW5wYWNrKHQ/Lm5hbWUpKSAmJiB1bnBhY2soZmlyc3Q/Lm5hbWUpID09PSAnc2hvdWxkX2hpZGVfaW5faGllcmFyY2h5JztcbiAgICAgICAgaWYgKCF1dWlkKSB0aHJvdyBuZXcgRXJyb3IoJ+WcuuaZr+aWh+aho+acquWwsee7qicpO1xuICAgICAgICBjb25zdCBkb2MgPSBwcmVmYWIgPyAncHJlZmFiJyA6ICdzY2VuZSc7XG4gICAgICAgIGNvbnN0IGd1YXJkOiBUYXJnZXRHdWFyZCA9IHtcbiAgICAgICAgICAgIHByb2plY3RJZDogcHJvamVjdCxcbiAgICAgICAgICAgIHNjZW5lVXVpZDogdXVpZCxcbiAgICAgICAgICAgIGVkaXRvclNlc3Npb24sXG4gICAgICAgICAgICBkb2N1bWVudElkOiBkb2MgKyAnLycgKyB1dWlkICsgKHByZWZhYiA/ICcvJyArIHVucGFjayhmaXJzdD8uY2hpbGRyZW4/LlswXT8udXVpZCkgOiAnJyksXG4gICAgICAgIH07XG4gICAgICAgIHJldHVybiB7IGd1YXJkLCBkb2N1bWVudEtpbmQ6IGRvYyB9O1xuICAgIH0sXG59O1xuXG5jb25zdCBndWFyZFNjaGVtYSA9IHtcbiAgICB0eXBlOiAnb2JqZWN0JyxcbiAgICBhZGRpdGlvbmFsUHJvcGVydGllczogZmFsc2UsXG4gICAgcmVxdWlyZWQ6IFsncHJvamVjdElkJywgJ3NjZW5lVXVpZCcsICdlZGl0b3JTZXNzaW9uJywgJ2RvY3VtZW50SWQnXSxcbiAgICBwcm9wZXJ0aWVzOiBPYmplY3QuZnJvbUVudHJpZXMoXG4gICAgICAgIFsncHJvamVjdElkJywgJ3NjZW5lVXVpZCcsICdlZGl0b3JTZXNzaW9uJywgJ2RvY3VtZW50SWQnXS5tYXAoKGspID0+IFtrLCB7IHR5cGU6ICdzdHJpbmcnLCBtaW5MZW5ndGg6IDEgfV0pXG4gICAgKSxcbiAgICBkZXNjcmlwdGlvbjogJ+WkjeWItiBzY2VuZV9zdGF0dXMg6L+U5Zue55qEIGd1YXJk77yb57yW6L6R5Zmo6YeN6L295oiW5paH5qGj5YiH5o2i5pe25ouS57ud5pen55uu5qCH44CCJyxcbn07XG5cbmFzeW5jIGZ1bmN0aW9uIGNoZWNrKGV4cGVjdGVkOiBUYXJnZXRHdWFyZCkge1xuICAgIGlmIChcbiAgICAgICAgIWV4cGVjdGVkIHx8XG4gICAgICAgIHR5cGVvZiBleHBlY3RlZCAhPT0gJ29iamVjdCcgfHxcbiAgICAgICAgIWd1YXJkU2NoZW1hLnJlcXVpcmVkLmV2ZXJ5KChrKSA9PiB0eXBlb2YgKGV4cGVjdGVkIGFzIGFueSlba10gPT09ICdzdHJpbmcnICYmIChleHBlY3RlZCBhcyBhbnkpW2tdKVxuICAgIClcbiAgICAgICAgdGhyb3cgbmV3IEVycm9yKCdndWFyZCDlv4XpobvlrozmlbTlpI3liLYgc2NlbmVfc3RhdHVzIOeahOebruagh+agh+ivhicpO1xuICAgIGNvbnN0IHsgZ3VhcmQgfSA9IGF3YWl0IGNyZWF0b3IzODguY29udGV4dCgpO1xuICAgIGNvbnN0IGNoYW5nZWQgPSAoT2JqZWN0LmtleXMoZ3VhcmQpIGFzIChrZXlvZiBUYXJnZXRHdWFyZClbXSkuZmlsdGVyKChrKSA9PiBleHBlY3RlZFtrXSAhPT0gZ3VhcmRba10pO1xuICAgIGlmIChjaGFuZ2VkLmxlbmd0aClcbiAgICAgICAgdGhyb3cgT2JqZWN0LmFzc2lnbihuZXcgRXJyb3IoJ+e8lui+keebruagh+W3suaUueWPmO+8jOivt+mHjeaWsOafpeivoiBzY2VuZV9zdGF0dXMnKSwge1xuICAgICAgICAgICAgZGF0YTogeyBjb2RlOiAnU1RBTEVfVEFSR0VUJywgY2hhbmdlZCB9LFxuICAgICAgICB9KTtcbn1cblxuZXhwb3J0IGZ1bmN0aW9uIHByb3RlY3RPcGVyYXRpb25zKG9wczogT3BlcmF0aW9uRGVmaW5pdGlvbltdKSB7XG4gICAgZm9yIChjb25zdCBvcCBvZiBvcHMpIHtcbiAgICAgICAgaWYgKHByb3RlY3RlZE9wcy5oYXMob3ApKSBjb250aW51ZTtcbiAgICAgICAgcHJvdGVjdGVkT3BzLmFkZChvcCk7XG4gICAgICAgIGNvbnN0IG9yaWdpbmFsID0gb3AucnVuLmJpbmQob3ApO1xuICAgICAgICBpZiAoWydlZGl0b3IuaW5mbycsICdzY2VuZS5zdGF0dXMnXS5pbmNsdWRlcyhvcC5uYW1lKSkge1xuICAgICAgICAgICAgb3AucnVuID0gYXN5bmMgKGFyZ3MpID0+IHtcbiAgICAgICAgICAgICAgICBjb25zdCByZXN1bHQgPSBhd2FpdCBvcmlnaW5hbChhcmdzKTtcbiAgICAgICAgICAgICAgICBsZXQgY3R4O1xuICAgICAgICAgICAgICAgIHRyeSB7XG4gICAgICAgICAgICAgICAgICAgIGN0eCA9IGF3YWl0IGNyZWF0b3IzODguY29udGV4dCgpO1xuICAgICAgICAgICAgICAgIH0gY2F0Y2gge1xuICAgICAgICAgICAgICAgICAgICBjdHggPSB7IGd1YXJkOiBudWxsLCBkb2N1bWVudEtpbmQ6ICd1bmF2YWlsYWJsZScgfTtcbiAgICAgICAgICAgICAgICB9XG4gICAgICAgICAgICAgICAgcmV0dXJuIHtcbiAgICAgICAgICAgICAgICAgICAgLi4ucmVzdWx0LFxuICAgICAgICAgICAgICAgICAgICAuLi5jdHgsXG4gICAgICAgICAgICAgICAgICAgIHZlcnNpb25TdXBwb3J0OiB2ZXJzaW9uSW5mbygpLFxuICAgICAgICAgICAgICAgICAgICBjYXBhYmlsaXRpZXM6IHtcbiAgICAgICAgICAgICAgICAgICAgICAgIGVkaXRvck9wZXJhdGlvbnM6IG9wcy5sZW5ndGgsXG4gICAgICAgICAgICAgICAgICAgICAgICBicm93c2VyRHJpdmVyOiAnb24tZGVtYW5kJyxcbiAgICAgICAgICAgICAgICAgICAgICAgIGRlYnVnOiAnb3B0LWluJyxcbiAgICAgICAgICAgICAgICAgICAgICAgIHByZXZpZXdBZGRyZXNzOiAncHJvYmUtb3ItZXhwbGljaXQnLFxuICAgICAgICAgICAgICAgICAgICAgICAgYnVpbGQ6ICdpc29sYXRlZC1jbGknLFxuICAgICAgICAgICAgICAgICAgICAgICAgYXRvbWljTXVsdGlBc3NldFVuZG86IGZhbHNlLFxuICAgICAgICAgICAgICAgICAgICB9LFxuICAgICAgICAgICAgICAgIH07XG4gICAgICAgICAgICB9O1xuICAgICAgICAgICAgY29udGludWU7XG4gICAgICAgIH1cbiAgICAgICAgaWYgKFxuICAgICAgICAgICAgIS9eKG5vZGV8c2NlbmV8YXNzZXR8c2NyaXB0fHByZWZhYnxtYXRlcmlhbHxtb2RlbHxjYW1lcmF8YW5pbWF0aW9ufHByb2plY3R8YmF0Y2h8YnVpbGQpXFwuLy50ZXN0KG9wLm5hbWUpXG4gICAgICAgIClcbiAgICAgICAgICAgIGNvbnRpbnVlO1xuICAgICAgICAvLyBOZXcgZmVhdHVyZXMgcmVxdWlyZSB0aGUgdGVzdGVkIGFkYXB0ZXIuIE9sZGVyIGNhbGxzIHJldGFpbiB0aGVpciBleGlzdGluZyBiZWhhdmlvci5cbiAgICAgICAgY29uc3QgZmVhdHVyZSA9XG4gICAgICAgICAgICAvXihtb2RlbHxjYW1lcmF8bWF0ZXJpYWx8YW5pbWF0aW9ufGJ1aWxkKVxcLnxebm9kZVxcLihyZXBhcmVudHxnZXRCb3VuZHN8c2V0VHJhbnNmb3JtfGFsaWdufHNuYXBHcm91bmQpJHxeKGFzc2V0fHByZWZhYilcXC5pbnNwZWN0JHxec2NlbmVcXC52YWxpZGF0ZSQvLnRlc3QoXG4gICAgICAgICAgICAgICAgb3AubmFtZVxuICAgICAgICAgICAgKTtcbiAgICAgICAgb3Auc2NoZW1hID0geyAuLi5vcC5zY2hlbWEsIHByb3BlcnRpZXM6IHsgLi4ub3Auc2NoZW1hLnByb3BlcnRpZXMsIGd1YXJkOiBndWFyZFNjaGVtYSB9IH07XG4gICAgICAgIG9wLnBhcmFtcyA9IHsgLi4ub3AucGFyYW1zLCBndWFyZDogZ3VhcmRTY2hlbWEuZGVzY3JpcHRpb24gfTtcbiAgICAgICAgb3AucnVuID0gYXN5bmMgKGFyZ3MpID0+IHtcbiAgICAgICAgICAgIGNvbnN0IGluaGVyaXRlZCA9IGJhdGNoQ29udGV4dC5nZXRTdG9yZSgpO1xuICAgICAgICAgICAgY29uc3QgeyBndWFyZCwgLi4ucmVzdCB9ID0gYXJncztcbiAgICAgICAgICAgIGNvbnN0IGV4cGxpY2l0ID0gT2JqZWN0LnByb3RvdHlwZS5oYXNPd25Qcm9wZXJ0eS5jYWxsKGFyZ3MsICdndWFyZCcpO1xuICAgICAgICAgICAgaWYgKFxuICAgICAgICAgICAgICAgIChmZWF0dXJlIHx8IGV4cGxpY2l0IHx8IGluaGVyaXRlZCkgJiZcbiAgICAgICAgICAgICAgICB0eXBlb2YgRWRpdG9yICE9PSAndW5kZWZpbmVkJyAmJlxuICAgICAgICAgICAgICAgIEVkaXRvci5BcHA/LnZlcnNpb24gJiZcbiAgICAgICAgICAgICAgICAhdmVyc2lvbkluZm8oKS5zdXBwb3J0ZWRcbiAgICAgICAgICAgIClcbiAgICAgICAgICAgICAgICB0aHJvdyBuZXcgRXJyb3IoJ+atpOaTjeS9nOmcgOimgSBDcmVhdG9yIDMuOC44IOmAgumFjeWxgicpO1xuICAgICAgICAgICAgaWYgKGluaGVyaXRlZCkgYXdhaXQgY2hlY2soaW5oZXJpdGVkKTtcbiAgICAgICAgICAgIGlmIChleHBsaWNpdCkgYXdhaXQgY2hlY2soZ3VhcmQpO1xuICAgICAgICAgICAgaWYgKG9wLm5hbWUgPT09ICdiYXRjaC5ydW4nICYmIGV4cGxpY2l0KSByZXR1cm4gYmF0Y2hDb250ZXh0LnJ1bihndWFyZCwgKCkgPT4gb3JpZ2luYWwocmVzdCkpO1xuICAgICAgICAgICAgcmV0dXJuIG9yaWdpbmFsKHJlc3QpO1xuICAgICAgICB9O1xuICAgIH1cbn1cbiJdfQ==