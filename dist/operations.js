"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.listOperations = listOperations;
exports.runOperation = runOperation;
// @ts-ignore
const package_json_1 = __importDefault(require("../package.json"));
const promises_1 = require("fs/promises");
const path_1 = require("path");
const scene_checks_1 = require("./scene-checks");
const inspection_1 = require("./inspection");
const batch_safety_1 = require("./batch-safety");
const build_info_1 = require("./build-info");
const creator388_1 = require("./creator388");
const reload_1 = require("./reload");
const three_ops_1 = require("./three-ops");
const preview_ops_1 = require("./preview-ops");
const build_ops_1 = require("./build-ops");
const assembly_1 = require("./assembly");
const asset_overwrite_1 = require("./asset-overwrite");
const mcp_process_1 = require("./mcp-process");
/**
 * 操作层：自研 MCP 服务的全部能力都收敛在这里。
 *
 * 设计要点：
 * 1. 每个操作都是纯函数式的 async，参数与返回值都必须是纯 JSON（IPC 限制）。
 * 2. 扩展主进程、本地 HTTP 桥与 MCP Server 走的是同一套 operations，
 *    MCP Server 只需要把 tool 调用翻译成 { op, params } 即可。
 * 3. 两条通道都保留：
 *    - 编辑器消息通道：Editor.Message.request('scene', ...) / ('asset-db', ...)
 *      走编辑器 undo / dirty 体系，保存最可靠。
 *    - 场景脚本通道：Editor.Message.request('scene', 'execute-scene-script', ...)
 *      进入场景进程，可以直接用引擎 API。
 * 4. 每个操作都带一份 JSON Schema，MCP 侧直接拿它当 tool 的 inputSchema，
 *    这样工具的参数类型是真实声明的，不是猜出来的。
 */
const SCENE = 'scene';
const ASSET_DB = 'asset-db';
const retryOnly = Symbol('only-verify-previous-write');
const inspectOnly = Symbol('only-plan-write');
// This callback can only be supplied by the local bridge. It cannot be set in JSON.
const batchPolicy = Symbol('batch-policy');
// ---------------------------------------------------------------- 工具函数
/** 从 dump 数据里取出真实值：dump 形如 { value: xxx } */
function dumpValue(prop, fallback) {
    if (prop === null || prop === undefined)
        return fallback;
    if (typeof prop === 'object' && 'value' in prop) {
        return prop.value;
    }
    return prop;
}
function pickString(params, key, fallback = '') {
    const value = params === null || params === void 0 ? void 0 : params[key];
    return typeof value === 'string' ? value : fallback;
}
function pickNumber(params, key, fallback = 0) {
    const value = Number(params === null || params === void 0 ? void 0 : params[key]);
    return Number.isFinite(value) ? value : fallback;
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** 项目根目录（Editor.Project.path，直连模式下从 dist 位置推导） */
function projectRoot() {
    var _a;
    const editor = typeof Editor !== 'undefined' ? Editor : null;
    if ((_a = editor === null || editor === void 0 ? void 0 : editor.Project) === null || _a === void 0 ? void 0 : _a.path)
        return editor.Project.path;
    return (0, path_1.join)(__dirname, '..', '..', '..');
}
/** db://assets/... 路径转磁盘绝对路径 */
function dbUrlToAbs(dbUrl) {
    if (!/^db:\/\/assets(?:\/|$)/.test(dbUrl) || /[\\\0:]/.test(dbUrl.slice('db://'.length)) ||
        dbUrl.split('/').some(part => part === '..' || part === '.' || part.trim() === '..'))
        throw new Error('路径必须位于 db://assets');
    return (0, path_1.join)(projectRoot(), dbUrl.replace(/^db:\/\//, ''));
}
async function checkImportDestination(file) {
    let cursor = file;
    const stop = (0, path_1.resolve)(projectRoot());
    while (!isSamePath(cursor, stop)) {
        const meta = await (0, promises_1.lstat)(cursor).catch(err => {
            if (err.code !== 'ENOENT')
                throw err;
            return null;
        });
        if (meta === null || meta === void 0 ? void 0 : meta.isSymbolicLink())
            throw new Error('目标不能经过链接：' + cursor);
        const up = (0, path_1.dirname)(cursor);
        if (up === cursor)
            throw new Error('资源目标越界');
        cursor = up;
    }
}
/** 同一磁盘路径判定（Windows 下大小写与分隔符不敏感） */
function isSamePath(a, b) {
    const ra = (0, path_1.resolve)(a);
    const rb = (0, path_1.resolve)(b);
    return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}
/** 层级管理器里当前选中的节点 uuid 列表 */
function getSelectedNodeUuids() {
    try {
        return Editor.Selection.getSelected('node') || [];
    }
    catch (e) {
        return [];
    }
}
/** 从节点 dump 里取组件列表（3.8.8 的字段是 components，不是 __comps__） */
function readNodeComponents(node) {
    if (!node)
        return [];
    const raw = node.components || node.__comps__ || [];
    return raw.map((comp) => {
        if (comp && typeof comp === 'object' && 'value' in comp && comp.value && typeof comp.value === 'object') {
            // 老格式：{ value: { uuid, name, enabled } }
            const value = comp.value;
            return { uuid: value.uuid || '', name: value.name || '', type: value.type || '', enabled: value.enabled, isCustom: !!comp.isCustom };
        }
        // 3.8.8 格式：{ isCustom, type, value: <组件uuid> }
        return {
            uuid: typeof (comp === null || comp === void 0 ? void 0 : comp.value) === 'string' ? comp.value : ((comp === null || comp === void 0 ? void 0 : comp.uuid) || ''),
            name: (comp === null || comp === void 0 ? void 0 : comp.name) || '',
            type: (comp === null || comp === void 0 ? void 0 : comp.type) || '',
            enabled: comp === null || comp === void 0 ? void 0 : comp.enabled,
            isCustom: !!(comp === null || comp === void 0 ? void 0 : comp.isCustom),
        };
    });
}
/** 在场景树里按 uuid 找节点 */
function findNodeInTree(tree, uuid) {
    if (!tree)
        return null;
    if (dumpValue(tree.uuid, '') === uuid)
        return tree;
    for (const child of (tree.children || [])) {
        const hit = findNodeInTree(child, uuid);
        if (hit)
            return hit;
    }
    return null;
}
/** 读取某节点当前的组件列表（走 query-node-tree，3.8.8 的 query-node 返回 null） */
async function queryNodeComponents(nodeUuid) {
    const tree = await Editor.Message.request(SCENE, 'query-node-tree');
    const found = findNodeInTree(tree, nodeUuid);
    return readNodeComponents(found);
}
/**
 * 把组件标识（cc.Xxx / Xxx / 用户脚本 cid）展开成可与场景树组件列表比对的候选名。
 * 场景树里 3.8.8 的 components[].type：内置组件是 "cc.UITransform"，用户脚本是类名 "ScreenFill"。
 */
async function resolveComponentCandidates(component) {
    const raw = String(component || '').trim();
    if (!raw)
        return [];
    const candidates = [raw];
    let list = [];
    try {
        list = (await Editor.Message.request(SCENE, 'query-components')) || [];
    }
    catch (e) {
        list = [];
    }
    // 用户脚本按 cid 反查类名
    const byCid = list.find((item) => item && item.cid === raw);
    if (byCid && byCid.name)
        candidates.push(String(byCid.name));
    // 按类名反查 cid
    const byName = list.find((item) => item && item.name === raw);
    if (byName) {
        if (byName.name)
            candidates.push(String(byName.name));
        if (byName.cid)
            candidates.push(String(byName.cid));
    }
    if (raw.startsWith('cc.'))
        candidates.push(raw.slice(3));
    else if (!raw.includes('.'))
        candidates.push(`cc.${raw}`);
    return Array.from(new Set(candidates.filter(Boolean)));
}
/**
 * 在组件列表里找已存在的目标组件。
 * Cocos 不允许同一节点挂同类型组件，重复 add 会被编辑器拒绝并打印
 * "[Scene] Can't add component 'cc.UITransform' because X already contains the same component."
 */
function matchExistingComponent(comps, candidates) {
    if (!comps || !comps.length || !candidates || !candidates.length)
        return null;
    const matches = comps.filter((comp) => {
        const type = String((comp === null || comp === void 0 ? void 0 : comp.type) || '');
        const name = String((comp === null || comp === void 0 ? void 0 : comp.name) || '');
        const uuid = String((comp === null || comp === void 0 ? void 0 : comp.uuid) || '');
        return candidates.some((c) => c === type || c === name || c === uuid);
    });
    if (matches.length > 1)
        throw Object.assign(new Error('多个组件匹配，请使用组件实例 UUID'), { data: { candidates: matches } });
    return matches[0] || null;
}
/** 把 query-node-tree 返回的节点树转成可读文本 */
function formatNodeTree(node, depth = 0) {
    var _a, _b, _c;
    if (!node)
        return '';
    const name = dumpValue(node.name, '(未命名)');
    const uuid = dumpValue(node.uuid, '');
    const active = dumpValue(node.active, true);
    const comps = readNodeComponents(node).map((comp) => comp.type || comp.name).filter(Boolean);
    const indent = '  '.repeat(depth);
    let line = `${indent}- ${name}${active ? '' : ' [inactive]'}`;
    if (uuid)
        line += `  <${uuid}>`;
    if (comps.length)
        line += `  [${comps.join(', ')}]`;
    const position = dumpValue(node.position, null);
    if (position && typeof position === 'object') {
        line += `  (${(_a = position.x) !== null && _a !== void 0 ? _a : 0}, ${(_b = position.y) !== null && _b !== void 0 ? _b : 0}, ${(_c = position.z) !== null && _c !== void 0 ? _c : 0})`;
    }
    const children = Array.isArray(node.children) ? node.children : [];
    for (const child of children) {
        const text = formatNodeTree(child, depth + 1);
        if (text)
            line += `\n${text}`;
    }
    return line;
}
/** 统计节点数量（含根） */
function countNodes(node) {
    if (!node)
        return 0;
    const children = Array.isArray(node.children) ? node.children : [];
    return 1 + children.reduce((sum, child) => sum + countNodes(child), 0);
}
/**
 * 把 query-node-tree 的子树摊平成结构化数组（父在前），供 batch.run 的 "$N.nodes[i].uuid" 引用，
 * 替代对 subtree 文本树的正则解析。
 */
function collectNodes(node, parentUuid, out = []) {
    if (!node)
        return out;
    const uuid = dumpValue(node.uuid, '');
    out.push({
        name: dumpValue(node.name, '(未命名)'),
        uuid,
        parent: uuid ? parentUuid : null,
        components: readNodeComponents(node)
            .map((comp) => comp.type || comp.name)
            .filter(Boolean),
    });
    const children = Array.isArray(node.children) ? node.children : [];
    for (const child of children)
        collectNodes(child, uuid || null, out);
    return out;
}
/**
 * 判断当前是否处于预制体编辑模式（3.8.8 实测结构）：
 * 预制体模式下 query-node-tree 的根是包了一层的临时场景「<预制体名>-scene」，
 * 其首个子节点是名为 should_hide_in_hierarchy 的挂载节点，再往下才是预制体真正的根节点；
 * 普通场景的根名就是场景文件名、没有这层包裹。
 * 该模式下还有一连串盲区：query-current-scene 返回场景页签 uuid、query-dirty 恒 false、
 * save-scene 对预制体文档无效（返回 null，还可能被「是否保存」对话框堵住）。
 */
async function detectPrefabMode() {
    let tree = null;
    try {
        tree = await Editor.Message.request(SCENE, 'query-node-tree');
    }
    catch (e) {
        return { inPrefabMode: false, prefabName: '', sceneName: '' };
    }
    const sceneName = dumpValue(tree && tree.name, '');
    const children = Array.isArray(tree && tree.children) ? tree.children : [];
    const firstChildName = dumpValue(children[0] && children[0].name, '');
    const inPrefabMode = /-scene$/.test(sceneName) && firstChildName === 'should_hide_in_hierarchy';
    return {
        inPrefabMode,
        prefabName: inPrefabMode ? sceneName.replace(/-scene$/, '') : '',
        sceneName,
    };
}
/** 预制体编辑模式下拒绝保存/切换的统一报错（fail fast，避免静默堵在编辑器弹框上） */
function prefabModeBlockedError(prefabName, action) {
    return new Error(`当前处于预制体编辑模式（${prefabName}），无法${action}。` +
        '该模式下 query-dirty 恒 false、scene/save-scene 对预制体文档无效，切换文档可能弹「是否保存」对话框且无法自动处理。' +
        '请先在编辑器里保存并关闭预制体页签回到普通场景后重试；确认预制体无未保存修改时可传 assumeClean=true 跳过本检查。');
}
/**
 * 用 asset-db/open-asset 切换编辑文档并轮询确认（等价资源管理器双击）。
 * 这是「普通场景 → 预制体编辑模式」的可靠通道（scene/open-scene 对 prefab uuid 无效）。
 * 成功判定靠 query-node-tree 根 uuid 相对打开前变化（连续两次读到才算稳定）：
 * 包裹场景 uuid 每次打开都会重新生成，不能用「等于某个固定值」判断。
 */
async function openAssetAndPoll(uuid, timeout) {
    const beforeTree = await Editor.Message.request(SCENE, 'query-node-tree');
    const from = dumpValue(beforeTree && beforeTree.uuid, '');
    await Editor.Message.request(ASSET_DB, 'open-asset', uuid);
    const deadline = Date.now() + timeout;
    let current = from;
    let stable = 0;
    while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 300));
        try {
            const tree = await Editor.Message.request(SCENE, 'query-node-tree');
            current = dumpValue(tree && tree.uuid, '');
        }
        catch (e) {
            current = '';
        }
        if (current && current !== from) {
            stable += 1;
            if (stable >= 2)
                break;
        }
        else {
            stable = 0;
        }
    }
    return { opened: !!(current && current !== from), from, current };
}
/** 空的参数 schema */
function noParams() {
    return { type: 'object', properties: {}, additionalProperties: false };
}
// ---------------------------------------------------------------- 操作定义
const editorInfo = {
    name: 'editor.info',
    title: '编辑器 / 项目信息',
    description: '打印当前 Creator 版本、项目路径、扩展自身信息',
    params: {},
    schema: noParams(),
    async run() {
        return {
            build: build_info_1.MAIN_BUILD,
            editorName: Editor.App.name,
            editorVersion: Editor.App.version,
            editorPath: Editor.App.path,
            projectPath: Editor.Project.path,
            extensionName: package_json_1.default.name,
            extensionVersion: package_json_1.default.version,
            nodeVersion: process.version,
            platform: `${process.platform} ${process.arch}`,
        };
    },
};
const sceneStatus = {
    name: 'scene.status',
    title: '当前场景状态',
    description: '场景是否就绪 / 是否有未保存改动 / 根节点 / 选中节点',
    params: {},
    schema: noParams(),
    async run() {
        const isReady = await Editor.Message.request(SCENE, 'query-is-ready');
        const isDirty = await Editor.Message.request(SCENE, 'query-dirty');
        const tree = await Editor.Message.request(SCENE, 'query-node-tree');
        return {
            isReady,
            isDirty,
            sceneName: dumpValue(tree === null || tree === void 0 ? void 0 : tree.name, '(未命名场景)'),
            sceneUuid: dumpValue(tree === null || tree === void 0 ? void 0 : tree.uuid, ''),
            nodeCount: Math.max(0, countNodes(tree) - 1),
            selectedNodes: getSelectedNodeUuids(),
        };
    },
};
const sceneTree = {
    name: 'scene.tree',
    title: '场景节点树',
    description: '读取当前场景的完整节点树（节点名 / uuid / 组件 / 坐标）',
    params: { root: '子树根 UUID', depth: '最大深度', limit: '最大节点数', structured: '同时返回结构化列表' },
    schema: { type: 'object', additionalProperties: false, properties: {
            root: { type: 'string' }, depth: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1 }, structured: { type: 'boolean' }
        } },
    async run(params) {
        var _a, _b;
        const tree = await Editor.Message.request(SCENE, 'query-node-tree');
        const root = params.root ? findNodeInTree(tree, params.root) : tree;
        if (!root && params.root)
            throw new Error('找不到子树：' + params.root);
        let n = 0;
        const crop = (node, d) => {
            if (!node || d > params.depth || n >= params.limit)
                return null;
            n++;
            return Object.assign(Object.assign({}, node), { children: (node.children || []).map((child) => crop(child, d + 1)).filter(Boolean) });
        };
        const partial = crop(root, 0);
        return Object.assign({ sceneName: dumpValue(tree === null || tree === void 0 ? void 0 : tree.name, '(未命名场景)'), sceneUuid: dumpValue(tree === null || tree === void 0 ? void 0 : tree.uuid, ''), nodeCount: Math.max(0, countNodes(tree) - 1), tree: formatNodeTree(partial), truncated: n < countNodes(root) }, (params.structured ? { nodes: collectNodes(partial, params.root ? (0, assembly_1.unwrap)((_b = (_a = (0, assembly_1.location)(tree, params.root)) === null || _a === void 0 ? void 0 : _a.parent) === null || _b === void 0 ? void 0 : _b.uuid) || null : null) } : {}));
    },
};
/**
 * 把 builtin 短名 / prefab 引用统一解析成可实例化的 prefab 资产。
 * - builtin：db://internal/default_prefab/<短名>.prefab，即编辑器「创建」菜单同款内置模板
 * - prefab：db:// url 或 uuid，任意 prefab 资产（含项目自己的预制体）
 * 两者都为空返回 null（= 普通空节点模式）。
 */
async function resolvePrefabAsset(builtin, prefab) {
    if (builtin && prefab) {
        throw new Error('builtin 与 prefab 只能二选一');
    }
    let target = '';
    if (builtin) {
        const short = builtin.trim().replace(/\.prefab$/i, '').replace(/^\/+|\/+$/g, '');
        target = `db://internal/default_prefab/${short}.prefab`;
    }
    else if (prefab) {
        target = prefab.trim();
    }
    else {
        return null;
    }
    let info = null;
    try {
        info = await Editor.Message.request(ASSET_DB, 'query-asset-info', target);
    }
    catch (e) {
        info = null;
    }
    if (!info || !info.uuid) {
        let hint = builtin ? '；可用 asset_list(pattern="db://internal/default_prefab/**/*.prefab") 查看全部内置模板' : '';
        if (builtin) {
            // 3.8 内置模板绝大多数在 ui/、3d/、light/ 子目录下，裸短名基本不存在；探测命中时直接给出正确写法
            const short = builtin.trim().replace(/^ui\//i, '');
            for (const dir of ['ui', '3d', 'light']) {
                try {
                    const alt = await Editor.Message.request(ASSET_DB, 'query-asset-info', `db://internal/default_prefab/${dir}/${short}.prefab`);
                    if (alt && alt.uuid) {
                        hint = `；该模板在 ${dir}/ 子目录下，正确写法是 builtin="${dir}/${short}"`;
                        break;
                    }
                }
                catch (e) {
                    // 探测失败不影响原本的报错
                }
            }
        }
        throw new Error(`找不到 prefab 资产: ${target}${hint}`);
    }
    if (info.type && info.type !== 'cc.Prefab') {
        throw new Error(`目标资产不是 prefab（${info.type}）: ${info.url || target}`);
    }
    const url = info.url || target;
    return { uuid: info.uuid, url, name: (0, path_1.basename)(url).replace(/\.prefab$/i, '') };
}
const nodeCreate = {
    name: 'node.create',
    title: '创建节点',
    description: '通过 scene/create-node 创建节点，走编辑器 undo 体系。三种用法：1) 默认建空节点（mode=2d 保证含 UITransform、3d 保证不含，auto 跟随编辑器）；2) builtin=内置模板短名，映射到 db://internal/default_prefab/<短名>.prefab，一步实例化完整模板（含子节点与默认资源引用）；常用模板都带子目录前缀——UI 用 ui/Button、ui/Label、ui/Sprite、ui/Canvas、ui/Layout、ui/ScrollView 等（要求场景已有 Canvas），3D 用 3d/Cube、3d/Sphere，灯光用 light/Point Light；裸短名 Button、Label、Sprite 不存在，会报「找不到 prefab 资产」；全量列表用 asset_list(pattern="db://internal/default_prefab/**/*.prefab") 查询；3) prefab=任意预制体（db:// url 或 uuid），把已有 prefab 实例化进场景。注意：parent=节点 UUID、@root（默认）或 @selection，目标无效时拒绝。写后回读实际父级；key 可在同一文档重复装配。模板模式返回值含 nodes:[{name,uuid,parent,components}] 结构化子树（父在前、components 是类型名），batch.run 里用 "$N.nodes[i].uuid" 引用子节点，无需解析 subtree 文本',
    params: {
        name: '节点名，缺省时空节点用 MCP_Node、模板模式用模板名（并按父节点生成不重名名字）',
        parent: '父节点 UUID、@root（默认）或 @selection',
        key: '文档内稳定标识，可重复运行，冲突时停止',
        mode: '空节点自动、2d 或 3d 模式',
        builtin: '内置模板短名，映射到 db://internal/default_prefab/<builtin>.prefab；常用模板都带子目录前缀：ui/Button、ui/Label、ui/Sprite、ui/Canvas、ui/Layout、ui/ScrollView、3d/Cube、3d/Sphere、light/Point Light；裸短名 Button、Label、Sprite 不存在（须写 ui/Button 等）；与 prefab 二选一；全集用 asset_list(pattern="db://internal/default_prefab/**/*.prefab") 查',
        prefab: '任意 prefab 资产（db:// url 或 uuid），实例化进场景，与 builtin 二选一',
    },
    schema: {
        type: 'object',
        properties: {
            name: { type: 'string', description: '节点名' },
            parent: {
                type: 'string',
                description: '父节点 UUID、@root（默认）或 @selection。无效时停止。',
            },
            key: { type: 'string', minLength: 1, maxLength: 160 },
            mode: { type: 'string', enum: ['auto', '2d', '3d'], description: '空节点明确设置 UITransform 的有无；模板保持自身组件。' },
            builtin: {
                type: 'string',
                description: '内置模板短名，映射到 db://internal/default_prefab/<builtin>.prefab，常用模板都带子目录前缀：ui/Button、ui/Label、ui/Sprite、ui/Canvas、ui/Layout、3d/Cube、light/Point Light；裸短名 Button、Label、Sprite 不存在（须写 ui/Button 等）；与 prefab 二选一',
            },
            prefab: {
                type: 'string',
                description: '任意 prefab 资产（db:// url 或 uuid），实例化进场景，与 builtin 二选一',
            },
        },
        additionalProperties: false,
    },
    async run(params) {
        var _a, _b;
        const builtin = pickString(params, 'builtin', '').trim();
        const prefab = pickString(params, 'prefab', '').trim();
        const rawParent = pickString(params, 'parent', '').trim();
        const template = await resolvePrefabAsset(builtin, prefab);
        const mode = (_a = params.mode) !== null && _a !== void 0 ? _a : 'auto';
        if (!['auto', '2d', '3d'].includes(mode))
            throw new Error('mode 必须为 auto、2d 或 3d');
        const initial = await Editor.Message.request(SCENE, 'query-node-tree');
        const documentId = (0, assembly_1.unwrap)(initial === null || initial === void 0 ? void 0 : initial.uuid);
        return (0, assembly_1.withManagedNode)(((_b = Editor.Project) === null || _b === void 0 ? void 0 : _b.path) || '', documentId, params.key, async (existing, save) => {
            if (params[retryOnly] && !existing)
                throw new Error('重试时未找到上次装配的节点标识');
            const before = params.key ? await Editor.Message.request(SCENE, 'query-node-tree') : initial;
            if ((0, assembly_1.unwrap)(before === null || before === void 0 ? void 0 : before.uuid) !== documentId)
                throw new Error('等待节点写入期间文档已切换');
            const { parent, parentSource, node: parentNode } = (0, assembly_1.parentTarget)(before, rawParent, getSelectedNodeUuids);
            const rawName = pickString(params, 'name', '');
            let name = rawName || (template ? template.name : '') || 'MCP_Node';
            // 与编辑器菜单一致：模板模式下按父节点生成不重名的名字
            if (template && !rawName && parent && !params.key) {
                try {
                    const available = await Editor.Message.request(SCENE, 'generate-available-name', name, parent);
                    if (typeof available === 'string' && available)
                        name = available;
                }
                catch (e) {
                    // 该消息不可用时保持原名，重名不影响创建
                }
            }
            const signature = JSON.stringify([parent, name, mode, (template === null || template === void 0 ? void 0 : template.uuid) || '']);
            if (existing && existing.signature !== signature)
                throw new Error('稳定标识已关联不同参数，拒绝重用');
            if (params.key && !existing && (parentNode.children || []).some((c) => (0, assembly_1.unwrap)(c.name) === name))
                throw new Error('已存在同名节点且无法确认归属，拒绝重复创建：' + name);
            const options = { name, parent };
            if (mode !== 'auto')
                options.autoAdaptToCreate = false;
            if (template) {
                options.assetUuid = template.uuid;
                options.snapshot = true;
                // 与编辑器菜单一致：UI 模板要求场景里有 Canvas（Canvas 模板本身除外）
                if (builtin.toLowerCase().startsWith('ui/') && template.name.toLowerCase() !== 'canvas') {
                    options.canvasRequired = true;
                }
            }
            let uuid = (existing === null || existing === void 0 ? void 0 : existing.uuid) || '';
            try {
                if (!uuid)
                    uuid = await Editor.Message.request(SCENE, 'create-node', options);
            }
            catch (e) {
                const hint = options.canvasRequired
                    ? '；ui/* 模板要求场景先有 Canvas，可先 node_create(builtin="Canvas")'
                    : '';
                throw new Error(`create-node 失败: ${(e === null || e === void 0 ? void 0 : e.message) || e}${hint}`);
            }
            if (!uuid)
                throw new Error('创建未返回节点标识，请核对场景后重试');
            const confirm = async () => {
                var _a, _b;
                const tree = await Editor.Message.request(SCENE, 'query-node-tree');
                const hit = (0, assembly_1.location)(tree, uuid);
                if (!hit || (0, assembly_1.unwrap)(tree === null || tree === void 0 ? void 0 : tree.uuid) !== documentId || (0, assembly_1.unwrap)((_a = hit.parent) === null || _a === void 0 ? void 0 : _a.uuid) !== parent ||
                    (params.key && (0, assembly_1.unwrap)(hit.node.name) !== name)) {
                    throw Object.assign(new Error('节点、实际父级或文档与请求不符，请核对场景'), {
                        data: { uuid, expectedParent: parent, actualParent: (0, assembly_1.unwrap)((_b = hit === null || hit === void 0 ? void 0 : hit.parent) === null || _b === void 0 ? void 0 : _b.uuid) || null, verified: false }
                    });
                }
                return hit.node;
            };
            let found = await confirm();
            let comps = readNodeComponents(found);
            const ui = comps.find(c => c.type === 'cc.UITransform');
            if (!template && mode !== 'auto' && !!ui !== (mode === '2d')) {
                if (existing)
                    throw new Error('托管节点组件已被修改，拒绝重用');
                if (ui)
                    await Editor.Message.request(SCENE, 'remove-component', { uuid: ui.uuid });
                else
                    await Editor.Message.request(SCENE, 'create-component', { uuid, component: 'cc.UITransform' });
                found = await confirm();
                comps = readNodeComponents(found);
                if (comps.some(c => c.type === 'cc.UITransform') !== (mode === '2d'))
                    throw Object.assign(new Error('节点已创建但模式校验失败'), { data: { uuid, mode, verified: false } });
            }
            const hasUITransform = comps.some((c) => c.type === 'cc.UITransform');
            if (!existing && save)
                await save({ uuid, signature });
            const result = { uuid, name: (0, assembly_1.unwrap)(found.name) || name, parent, actualParent: parent,
                reused: !!existing, verified: true, parentSource, components: comps, hasUITransform };
            if (template) {
                result.source = builtin ? 'builtin-template' : 'prefab';
                result.template = template.url;
                result.templateUuid = template.uuid;
                result.nodeCount = countNodes(found);
                result.subtree = formatNodeTree(found);
                // 结构化子树（父在前）：batch.run 里用 "$N.nodes[i].uuid" 直接引用子节点，不必正则解析 subtree 文本
                result.nodes = collectNodes(found, parent || null);
            }
            return result;
        });
    },
};
const nodeDelete = {
    name: 'node.delete',
    title: '删除节点',
    description: '通过 scene/remove-node 删除指定节点。删除层级管理器中当前选中的节点须显式传 uuid="@selection"',
    params: {
        uuid: '节点 uuid（多个用逗号分隔），或 @selection 删除当前选中节点',
    },
    schema: {
        type: 'object',
        properties: {
            uuid: { type: 'string', minLength: 1, description: '节点 uuid（多个用逗号分隔），或 @selection 删除当前选中节点' },
        },
        required: ['uuid'],
        additionalProperties: false,
    },
    async run(params) {
        const raw = pickString(params, 'uuid', '').trim();
        const source = raw === '@selection' ? 'selection' : 'params';
        const list = source === 'selection' ? getSelectedNodeUuids() : raw.split(',').map((id) => id.trim());
        if (!list.length)
            throw new Error('uuid 指定为 @selection，但当前没有选中任何节点');
        if (list.some((id) => !id || id === '@selection')) {
            throw new Error('uuid 须为非空节点 uuid、逗号分隔的 uuid 列表或单独的 @selection');
        }
        await Editor.Message.request(SCENE, 'remove-node', { uuid: list.length === 1 ? list[0] : list });
        return { removed: list, source };
    },
};
async function submitProperty(item) {
    const accepted = await Editor.Message.request(SCENE, 'set-property', item);
    if (accepted === false) {
        throw new Error(`编辑器拒绝写入属性 ${item.uuid} / ${item.path}`);
    }
    return accepted === true;
}
/** 沿编辑器外的引擎通道核对实际值；没有确认的写入不得当成成功。 */
async function verifyPropertyWrite(uuid, path, value) {
    const match = /^(?:components|__comps__)\.(\d+)\.(.+)$/.exec(path);
    const reply = await Editor.Message.request(SCENE, 'execute-scene-script', {
        name: package_json_1.default.name,
        method: 'readComponentProperty',
        args: [uuid, match ? match[1] : 'node', match ? match[2] : path, value],
    });
    if ((reply === null || reply === void 0 ? void 0 : reply.ok) !== true || typeof reply.matches !== 'boolean') {
        throw new Error(`已提交 ${uuid} / ${path}，无法回读确认：${(reply === null || reply === void 0 ? void 0 : reply.error) || '请重载扩展以加载最新场景脚本'}`);
    }
    if (!reply.matches)
        throw new Error(`已提交 ${uuid} / ${path}，场景实际值与写入值不一致`);
}
const nodeMove = {
    name: 'node.move',
    title: '移动节点（消息通道）',
    description: '通过 scene/set-property 修改节点 position（走编辑器 undo 体系）',
    params: {
        uuid: '节点 uuid，留空则用当前选中节点',
        x: 'x 坐标',
        y: 'y 坐标',
        z: 'z 坐标',
    },
    schema: {
        type: 'object',
        properties: {
            uuid: { type: 'string', description: '节点 uuid，留空则用当前选中节点' },
            x: { type: 'number', description: 'x 坐标' },
            y: { type: 'number', description: 'y 坐标' },
            z: { type: 'number', description: 'z 坐标' },
        },
        additionalProperties: false,
    },
    async run(params) {
        let uuid = pickString(params, 'uuid', '');
        let source = 'params';
        if (!uuid) {
            const selected = getSelectedNodeUuids();
            uuid = selected[0] || '';
            source = 'selection';
        }
        if (!uuid) {
            throw new Error('没有指定节点，也没有选中任何节点');
        }
        const position = {
            x: pickNumber(params, 'x', 0),
            y: pickNumber(params, 'y', 0),
            z: pickNumber(params, 'z', 0),
        };
        const accepted = await submitProperty({ uuid, path: 'position', dump: { value: position } });
        if (!accepted)
            await verifyPropertyWrite(uuid, 'position', position);
        return { uuid, source, path: 'position', position, applied: true };
    },
};
const nodeMoveEngine = {
    name: 'node.move.engine',
    title: '移动节点（引擎通道）',
    description: '通过场景脚本直接调用引擎 API 设置 position（不进 undo 体系）',
    params: {
        uuid: '节点 uuid，留空则用当前选中节点',
        x: 'x 坐标',
        y: 'y 坐标',
        z: 'z 坐标',
    },
    schema: {
        type: 'object',
        properties: {
            uuid: { type: 'string', description: '节点 uuid，留空则用当前选中节点' },
            x: { type: 'number', description: 'x 坐标' },
            y: { type: 'number', description: 'y 坐标' },
            z: { type: 'number', description: 'z 坐标' },
        },
        additionalProperties: false,
    },
    async run(params) {
        let uuid = pickString(params, 'uuid', '');
        let source = 'params';
        if (!uuid) {
            const selected = getSelectedNodeUuids();
            uuid = selected[0] || '';
            source = 'selection';
        }
        if (!uuid) {
            throw new Error('没有指定节点，也没有选中任何节点');
        }
        const position = {
            x: pickNumber(params, 'x', 0),
            y: pickNumber(params, 'y', 0),
            z: pickNumber(params, 'z', 0),
        };
        const result = await Editor.Message.request(SCENE, 'execute-scene-script', {
            name: package_json_1.default.name,
            method: 'moveNode',
            args: [uuid, position],
        });
        return { uuid, source, position, scriptResult: result };
    },
};
const nodeSetProperty = {
    name: 'node.setProperty',
    title: '设置属性（消息通道）',
    description: '通过 scene/set-property 设置节点或组件属性（走编辑器 undo 体系）。' +
        'uuid 必须是当前场景中的节点 uuid。组件 contentSize 会在写入后回读，实际尺寸不一致时返回错误。' +
        'path 写法：节点属性直接写名字（position / name / active）；组件属性写 components.<索引>.<属性>，' +
        '索引用 node_list_components 查（如 components.0.string、components.2.contentSize）。' +
        'value 是纯 JSON；结构化值（{x,y,z}/{width,height}/{r,g,b,a}）会自动识别成 cc.Vec3/cc.Size/cc.Color。' +
        '引用类型属性（@property(Label) 之类）传 type=cc.Label、value={"uuid":"目标组件或节点uuid"}；' +
        '引用绑定优先用 node_bind_property（自动定位组件/解析目标/批量/回读验证）。',
    params: {
        uuid: '节点 uuid（不支持路径），留空则用当前选中节点',
        path: '属性路径，如 position、components.0.string',
        value: '属性值（纯 JSON）',
        type: '可选。dump 类型名（cc.Vec3/cc.Size/cc.Color/cc.Label/cc.Node…），不传时按 value 形状自动识别',
        dump: '可选。完整 dump 对象；传入后忽略 value/type，用于兜底特殊格式',
        verify: '即使编辑器确认写入也强制回读',
    },
    schema: {
        type: 'object',
        properties: {
            uuid: { type: 'string', description: '节点 uuid（不支持路径），留空则用当前选中节点' },
            path: { type: 'string', description: '属性路径，如 position、components.0.string' },
            value: { description: '属性值' },
            type: { type: 'string', description: 'dump 类型名（可选）' },
            dump: { type: 'object', description: '完整 dump 对象（可选，兜底用）' },
            verify: { type: 'boolean' },
        },
        required: ['path'],
        additionalProperties: false,
    },
    async run(params) {
        let uuid = pickString(params, 'uuid', '');
        let source = 'params';
        if (!uuid) {
            const selected = getSelectedNodeUuids();
            uuid = selected[0] || '';
            source = 'selection';
        }
        if (!uuid) {
            throw new Error('没有指定节点，也没有选中任何节点');
        }
        const path = pickString(params, 'path', '').trim();
        if (!(0, assembly_1.safePath)(path)) {
            throw new Error('必须指定 path，如 position 或 components.0.string');
        }
        let dump;
        if ((params === null || params === void 0 ? void 0 : params.dump) && typeof params.dump === 'object') {
            dump = params.dump;
        }
        else {
            const explicitType = pickString(params, 'type', '').trim();
            const value = params === null || params === void 0 ? void 0 : params.value;
            const type = explicitType || guessDumpType(value);
            dump = type ? { type, value } : { value };
        }
        if (!Object.prototype.hasOwnProperty.call(dump, 'value') || dump.value === undefined) {
            throw new Error('必须指定 value 或含 value 的 dump');
        }
        const tree = await Editor.Message.request(SCENE, 'query-node-tree');
        if (!findNodeInTree(tree, uuid))
            throw new Error(`在当前场景中找不到节点 uuid：${uuid}`);
        const accepted = await submitProperty({ uuid, path, dump });
        const verify = params.verify === true || !accepted ||
            /^(?:components|__comps__)\.\d+\.(?:contentSize|fov|near|far|orthoHeight|clearColor|illuminance|luminousFlux|luminance|color|intensity|enabled)(?:\.|$)/.test(path);
        if (verify)
            await verifyPropertyWrite(uuid, path, dump.value);
        return { uuid, source, path, dump, applied: true, verified: verify };
    },
};
/** 按 value 的形状猜测 dump 类型（只认最典型的三种，识别不了就返回空走裸 {value}） */
function guessDumpType(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return '';
    const keys = Object.keys(value).sort();
    const allNumber = keys.length > 0 && keys.every((key) => typeof value[key] === 'number');
    if (!allNumber)
        return '';
    if (keys.join(',') === 'x,y,z')
        return 'cc.Vec3';
    if (keys.join(',') === 'x,y')
        return 'cc.Vec2';
    if (keys.join(',') === 'height,width')
        return 'cc.Size';
    if (keys.join(',') === 'a,b,g,r')
        return 'cc.Color';
    return '';
}
const nodeSetPropertyEngine = {
    name: 'node.setProperty.engine',
    title: '设置属性（引擎通道）',
    description: '通过场景脚本用引擎 API 直接给节点或组件赋值（不进 undo 体系，保存场景后生效）。' +
        'component 留空表示节点本身；否则传组件类名或 cid。' +
        'value 支持：普通 JSON 值；{"__uuid":"xxx"} 绑定节点/组件引用；' +
        '{"__vec":[x,y,z]} 向量；{"__size":[w,h]} 尺寸；{"__color":[r,g,b,a]} 颜色。',
    params: {
        uuid: '节点 uuid，留空则用当前选中节点',
        component: '组件类名或 cid（如 cc.Label / CardItem），留空表示设置节点属性',
        prop: '属性名（如 string / color / tipLabel / position）',
        value: '属性值，支持 __uuid / __vec / __size / __color 特殊形式',
    },
    schema: {
        type: 'object',
        properties: {
            uuid: { type: 'string', description: '节点 uuid，留空则用当前选中节点' },
            component: { type: 'string', description: '组件类名或 cid，留空表示节点本身' },
            prop: { type: 'string', description: '属性名' },
            value: { description: '属性值' },
        },
        required: ['prop'],
        additionalProperties: false,
    },
    async run(params) {
        let uuid = pickString(params, 'uuid', '');
        let source = 'params';
        if (!uuid) {
            const selected = getSelectedNodeUuids();
            uuid = selected[0] || '';
            source = 'selection';
        }
        if (!uuid) {
            throw new Error('没有指定节点，也没有选中任何节点');
        }
        const component = pickString(params, 'component', '').trim();
        const prop = pickString(params, 'prop', '').trim();
        if (!prop) {
            throw new Error('必须指定 prop');
        }
        const result = await Editor.Message.request(SCENE, 'execute-scene-script', {
            name: package_json_1.default.name,
            method: 'setNodeProperty',
            args: [uuid, component, prop, params === null || params === void 0 ? void 0 : params.value],
        });
        if (!result || result.ok !== true) {
            throw new Error(`引擎设置属性失败：${result && result.error ? result.error : '未知错误'}`);
        }
        return { uuid, source, scriptResult: result };
    },
};
async function queryComponentClassIndex() {
    const list = await Editor.Message.request(SCENE, 'query-components');
    const byCid = Object.create(null);
    const names = new Set();
    for (const item of list || []) {
        if (item && item.cid)
            byCid[String(item.cid)] = String(item.name || '');
        if (item && item.name)
            names.add(String(item.name));
    }
    return { byCid, names };
}
/** 组件在 dump 里的类型名：内置组件是 cc.Sprite，自定义脚本组件是类名（如 ItemBadge） */
function componentDumpType(comp, classIndex) {
    const raw = String((comp === null || comp === void 0 ? void 0 : comp.type) || '').trim();
    if (comp === null || comp === void 0 ? void 0 : comp.isCustom) {
        return classIndex.byCid[raw] || raw;
    }
    return raw || String((comp === null || comp === void 0 ? void 0 : comp.name) || '').trim();
}
/** 组件名宽松相等：忽略 cc. 前缀与大小写 */
function sameComponentName(a, b) {
    if (!a || !b)
        return false;
    if (a === b)
        return true;
    const strip = (s) => (s.startsWith('cc.') ? s.slice(3) : s);
    return strip(a).toLowerCase() === strip(b).toLowerCase();
}
/** 在组件列表里定位组件：数字索引 / 类名 / cid / 组件 uuid；candidates>1 说明按名匹配有歧义，建议改传索引 */
function matchComponent(comps, spec, classIndex) {
    const s = String(spec !== null && spec !== void 0 ? spec : '').trim();
    if (!s)
        return null;
    const byUuid = comps.findIndex(comp => (comp === null || comp === void 0 ? void 0 : comp.uuid) === s);
    if (byUuid >= 0)
        return { index: byUuid, comp: comps[byUuid], candidates: 1 };
    if (/^\d+$/.test(s)) {
        const index = parseInt(s, 10);
        return comps[index] ? { index, comp: comps[index], candidates: 1 } : null;
    }
    const hits = [];
    comps.forEach((comp, index) => {
        const typeName = (comp === null || comp === void 0 ? void 0 : comp.isCustom)
            ? (classIndex.byCid[String(comp.type || '')] || comp.type)
            : comp === null || comp === void 0 ? void 0 : comp.type;
        if ((comp === null || comp === void 0 ? void 0 : comp.uuid) === s ||
            (comp === null || comp === void 0 ? void 0 : comp.type) === s ||
            sameComponentName(String(typeName || ''), classIndex.byCid[s] || s) ||
            sameComponentName(String((comp === null || comp === void 0 ? void 0 : comp.name) || ''), s)) {
            hits.push({ index, comp });
        }
    });
    if (hits.length > 1)
        throw Object.assign(new Error('多个组件匹配「' + s + '」，请改传实例 UUID 或索引'), {
            data: { candidates: hits.map(({ index, comp }) => ({ index, uuid: comp.uuid, type: comp.type })) }
        });
    return hits.length ? { index: hits[0].index, comp: hits[0].comp, candidates: hits.length } : null;
}
/** 组件列表的一行摘要（报错时提示现有组件用） */
function describeComponents(comps, classIndex) {
    return comps
        .map((comp, index) => {
        const name = (comp === null || comp === void 0 ? void 0 : comp.isCustom)
            ? (classIndex.byCid[String(comp.type || '')] || comp.type)
            : ((comp === null || comp === void 0 ? void 0 : comp.type) || (comp === null || comp === void 0 ? void 0 : comp.name) || '?');
        return `${index}:${name}`;
    })
        .join(', ') || '(无组件)';
}
function collectTreeNodes(node, parentPath, out) {
    if (!node)
        return;
    const name = dumpValue(node.name, '');
    const uuid = dumpValue(node.uuid, '');
    const path = parentPath ? `${parentPath}/${name}` : name;
    out.push({ uuid, name, path, node });
    for (const child of (node.children || []))
        collectTreeNodes(child, path, out);
}
/** 节点定位：uuid → 完整路径 → 路径后缀 → 节点名（prefab 编辑模式下同样适用，路径以编辑中的根为起点） */
function resolveNodeRef(tree, spec) {
    const s = String(spec || '').trim();
    if (!s)
        return null;
    const all = [];
    collectTreeNodes(tree, '', all);
    const exact = all.find((item) => item.uuid === s);
    if (exact)
        return { ref: exact, how: 'uuid', candidates: 1 };
    const byPath = all.filter((item) => item.path === s);
    const bySuffix = all.filter((item) => item.path.endsWith(`/${s}`));
    const byName = all.filter((item) => item.name === s);
    const hits = byPath.length ? byPath : bySuffix.length ? bySuffix : byName;
    if (hits.length > 1)
        throw Object.assign(new Error('节点路径不唯一：' + s + '，请指定 UUID'), {
            data: { candidates: hits.map(({ uuid, path }) => ({ uuid, path })) }
        });
    if (hits.length)
        return { ref: hits[0], how: byPath.length ? 'path' : bySuffix.length ? 'path-suffix' : 'name', candidates: 1 };
    return null;
}
/** 资产目标：db:// 路径 → uuid + 类型；子资产（xx.png/spriteFrame）返回子资产自己的 uuid 与类型（如 cc.SpriteFrame） */
async function resolveAssetTarget(url, explicitType) {
    const assets = await Editor.Message.request(ASSET_DB, 'query-assets', { pattern: url });
    const hit = (assets || []).find((asset) => asset.url === url);
    if (!hit || !hit.uuid) {
        throw new Error(`找不到资产: ${url}（贴图引用要写到子资产，如 db://assets/.../xx.png/spriteFrame）`);
    }
    return {
        dumpType: explicitType || String(hit.type || ''),
        valueUuid: String(hit.uuid),
        desc: `资产 ${hit.url}`,
    };
}
/** 解析绑定目标 → dump 类型名 + 目标 uuid（null 表示解绑） */
async function resolveBindTarget(tree, classIndex, target, explicitType) {
    if (target === null || target === undefined || target === 'null' || target === '') {
        return { dumpType: explicitType || '', valueUuid: null, desc: '解绑（null）' };
    }
    if (typeof target === 'string') {
        if (target.startsWith('db://'))
            return resolveAssetTarget(target, explicitType);
        return { dumpType: explicitType || '', valueUuid: target, desc: `uuid:${target}` };
    }
    if (typeof target === 'object') {
        const asset = pickString(target, 'asset', '').trim();
        if (asset)
            return resolveAssetTarget(asset, explicitType);
        const rawUuid = pickString(target, 'uuid', '').trim();
        if (rawUuid)
            return { dumpType: explicitType || '', valueUuid: rawUuid, desc: `uuid:${rawUuid}` };
        const nodeSpec = pickString(target, 'node', '').trim();
        if (nodeSpec) {
            const nodeHit = resolveNodeRef(tree, nodeSpec);
            if (!nodeHit) {
                throw new Error(`target.node 找不到节点: ${nodeSpec}（可用 uuid 或 路径，如 Pannel/badge）`);
            }
            const compSpec = target.component;
            const compText = compSpec === undefined || compSpec === null ? '' : String(compSpec).trim();
            if (!compText) {
                return {
                    dumpType: explicitType || 'cc.Node',
                    valueUuid: nodeHit.ref.uuid,
                    desc: `节点 ${nodeHit.ref.path}`,
                };
            }
            const comps = readNodeComponents(nodeHit.ref.node);
            const matched = matchComponent(comps, compText, classIndex);
            if (!matched) {
                throw new Error(`target.component 在节点 ${nodeHit.ref.path} 上找不到「${compText}」，现有: ${describeComponents(comps, classIndex)}`);
            }
            const typeName = componentDumpType(matched.comp, classIndex);
            return {
                dumpType: explicitType || typeName,
                valueUuid: String(matched.comp.uuid || ''),
                desc: `组件 ${typeName || compText} @ ${nodeHit.ref.path}`,
            };
        }
    }
    throw new Error('target 必须是 {node, component} / {node} / {asset} / {uuid} / null');
}
const nodeBindProperty = {
    name: 'node.bindProperty',
    title: '绑定引用属性',
    description: '给组件绑定引用类型属性（@property(Label/Sprite/自定义脚本/Node/SpriteFrame…)），' +
        '走 scene/set-property 消息通道（进 undo 体系、可保存进 prefab/scene），与属性检查器拖拽绑定完全等价，' +
        '支持嵌套 prefab 实例内部的组件（自动生成 targetOverrides 序列化落盘）。' +
        '单条参数：uuid（属性所在节点，uuid 或路径，留空=当前选中节点）、component（索引/类名/cid）、property（属性名）、target —— ' +
        '{"node":"Pannel/badge","component":"ItemBadge"} 组件引用（推荐，自动解析目标 uuid 与 dump 类型，嵌套 prefab 内的组件也能定位）；' +
        '{"node":"路径或uuid"} 节点引用（cc.Node）；{"asset":"db://assets/x.png/spriteFrame"} 资产引用；null 解绑。' +
        'target 也可直接传 uuid 字符串（此时建议显式传 type）。' +
        '批量：bindings=[{uuid,component,property,target},…] 多条逐条提交、全部回读验证；' +
        '绑定后自动回读场景实际引用验证，不一致会报错。',
    params: {
        uuid: '属性所在节点：uuid 或节点路径，留空用当前选中节点',
        component: '组件定位：索引数字 / 类名（cc.Label、ItemBadge）/ CID / 组件实例 UUID，歧义时拒绝',
        property: '属性名，如 badge、tipLabel、spriteFrame',
        target: '绑定目标：{node,component} 组件引用 | {node} 节点引用 | {asset:"db://…"} 资产 | uuid 字符串 | null 解绑',
        type: '可选。dump 类型名（默认自动推断：组件→类名、节点→cc.Node、资产→资源类型）',
        path: '可选。原始属性路径（如 __comps__.1.badge），传了就跳过 component/property 拼装',
        bindings: '批量绑定数组，每项 {uuid,component,property,target[,type]}，与单条参数二选一；多条全部生效并逐条回读验证',
        verify: '为 true 时，未能回读同样报错',
    },
    schema: {
        type: 'object',
        properties: {
            uuid: { type: 'string', description: '属性所在节点：uuid 或节点路径，留空用当前选中节点' },
            component: { type: 'string', description: '组件定位：索引数字 / 类名（cc.Label、ItemBadge）/ cid' },
            property: { type: 'string', description: '属性名，如 badge、tipLabel、spriteFrame' },
            target: {
                description: '绑定目标：{node,component} 组件引用 | {node} 节点引用 | {asset:"db://…"} 资产 | uuid 字符串 | null 解绑',
            },
            type: { type: 'string', description: '可选。dump 类型名，默认自动推断' },
            path: { type: 'string', description: '可选。原始属性路径（如 __comps__.1.badge），跳过 component/property 拼装' },
            bindings: {
                type: 'array',
                description: '批量绑定：每项 {uuid, component, property, target[, type]}，与单条参数二选一；多条全部生效并逐条回读验证',
                items: { type: 'object' },
            },
            verify: { type: 'boolean' },
        },
        additionalProperties: false,
    },
    async run(params) {
        var _a, _b;
        const specs = Array.isArray(params === null || params === void 0 ? void 0 : params.bindings) ? params.bindings : [params];
        if (!specs.length)
            throw new Error('没有可执行的绑定（bindings 为空）');
        const tree = await Editor.Message.request(SCENE, 'query-node-tree');
        if (!tree)
            throw new Error('当前没有打开的场景');
        const classIndex = await queryComponentClassIndex();
        const items = [];
        const plans = [];
        for (const spec of specs) {
            if (!spec || !Object.prototype.hasOwnProperty.call(spec, 'target') || spec.target === undefined)
                throw new Error('缺少绑定目标 target；解绑请显式传 null');
            if ('uuid' in spec && typeof spec.uuid !== 'string')
                throw new Error('uuid 必须为字符串');
            // 1) 属性所在节点
            const nodeSpec = pickString(spec, 'uuid', '').trim();
            let nodeHit = null;
            if (!nodeSpec || nodeSpec === '@selection') {
                const selected = getSelectedNodeUuids();
                if (!selected.length)
                    throw new Error('没有指定 uuid，也没有选中任何节点');
                nodeHit = resolveNodeRef(tree, selected[0]);
            }
            else {
                nodeHit = resolveNodeRef(tree, nodeSpec);
            }
            if (!nodeHit)
                throw new Error(`场景树里找不到节点: ${nodeSpec || '(选中节点)'}`);
            // 2) 组件与属性路径（dump 路径统一用 __comps__ 前缀，与属性检查器发出的消息一致）
            const rawPath = pickString(spec, 'path', '').trim();
            let path = rawPath
                ? (rawPath.startsWith('components.') ? `__comps__.${rawPath.slice('components.'.length)}` : rawPath)
                : '';
            let verifyIndex = '';
            let verifyProp = '';
            let matched = null;
            if (!path) {
                const property = pickString(spec, 'property', '').trim();
                if (!property)
                    throw new Error('必须指定 property（或原始 path），如 badge / spriteFrame');
                const compSpec = spec === null || spec === void 0 ? void 0 : spec.component;
                const compText = compSpec === undefined || compSpec === null ? '' : String(compSpec).trim();
                if (compText && compText !== 'node') {
                    const comps = readNodeComponents(nodeHit.ref.node);
                    matched = matchComponent(comps, compText, classIndex);
                    if (!matched) {
                        throw new Error(`节点 ${nodeHit.ref.path} 上找不到组件「${compText}」，现有: ${describeComponents(comps, classIndex)}`);
                    }
                    path = `__comps__.${matched.index}.${property}`;
                    verifyIndex = String(matched.index);
                }
                else {
                    path = property; // 节点级属性（少见）
                }
                verifyProp = property;
            }
            else {
                const m = /^__comps__\.(\d+)\.(.+)$/.exec(path);
                if (m) {
                    verifyIndex = m[1];
                    verifyProp = m[2];
                }
                else
                    verifyProp = path;
            }
            if (!(0, assembly_1.safePath)(path))
                throw new Error('无效绑定路径：' + path);
            if (verifyIndex && !readNodeComponents(nodeHit.ref.node)[Number(verifyIndex)])
                throw new Error('绑定组件索引不存在');
            // 3) 目标 → dump
            const targetInfo = await resolveBindTarget(tree, classIndex, spec === null || spec === void 0 ? void 0 : spec.target, pickString(spec, 'type', '').trim());
            const dump = targetInfo.valueUuid === null
                ? (targetInfo.dumpType ? { type: targetInfo.dumpType, value: null } : { value: null })
                : { type: targetInfo.dumpType, value: { uuid: targetInfo.valueUuid } };
            items.push({ uuid: nodeHit.ref.uuid, path, dump });
            plans.push({
                uuid: nodeHit.ref.uuid,
                nodeName: nodeHit.ref.name,
                nodePath: nodeHit.ref.path,
                path,
                component: matched
                    ? `${componentDumpType(matched.comp, classIndex)}(#${matched.index})`
                    : 'node',
                componentAmbiguous: !!(matched && matched.candidates > 1),
                target: targetInfo.desc,
                expectedUuid: targetInfo.valueUuid,
                typeMissing: targetInfo.valueUuid !== null && !targetInfo.dumpType,
                dump,
                verifyIndex,
                verifyProp,
            });
        }
        if (params[inspectOnly])
            return { planned: items.length };
        // 4) 逐条提交：scene/set-property 每次只应用一条（变参形式第 2+ 条会被编辑器忽略，导致
        //    旧实现「bindings 多条只有第一条生效」），所以这里一次一条；代价是 N 条 undo 记录。
        for (let i = 0; !params[retryOnly] && i < items.length; i++) {
            try {
                await submitProperty(items[i]);
            }
            catch (e) {
                throw Object.assign(new Error('绑定提交中断：' + String(e)), { data: { submitted: items.slice(0, i),
                        failedIndex: i, notExecuted: items.slice(i + 1), outcome: 'unconfirmed' } });
            }
        }
        // 5) 回读验证（场景脚本通道；场景进程还没加载新方法时降级为 unavailable，不阻塞绑定本身）
        const results = [];
        for (const plan of plans) {
            let verified = 'skipped';
            let actual = null;
            let note = '';
            if (plan.verifyProp) {
                try {
                    const r = await Editor.Message.request(SCENE, 'execute-scene-script', {
                        name: package_json_1.default.name,
                        method: 'readComponentProperty',
                        args: [plan.uuid, plan.verifyIndex || 'node', plan.verifyProp],
                    });
                    if (r && r.ok === true) {
                        actual = (_a = r.ref) !== null && _a !== void 0 ? _a : null;
                        const actualUuid = actual && actual.uuid ? actual.uuid : null;
                        verified = plan.expectedUuid === null ? actual === null : actualUuid === plan.expectedUuid;
                    }
                    else {
                        verified = 'unavailable';
                        note = (r && r.error)
                            ? String(r.error)
                            : '场景脚本没有返回结果（编辑器里重载 cocos-mcp 扩展后可验证）';
                    }
                }
                catch (e) {
                    verified = 'unavailable';
                    note = (_b = e === null || e === void 0 ? void 0 : e.message) !== null && _b !== void 0 ? _b : String(e);
                }
            }
            results.push(Object.assign({ uuid: plan.uuid, nodeName: plan.nodeName, nodePath: plan.nodePath, path: plan.path, component: plan.component, componentAmbiguous: plan.componentAmbiguous || undefined, target: plan.target, expectedUuid: plan.expectedUuid, typeMissing: plan.typeMissing || undefined, dump: plan.dump, actual,
                verified }, (note ? { verifyNote: note } : {})));
        }
        const mismatched = results.filter((item) => item.verified === false || (params.verify === true && item.verified !== true));
        if (mismatched.length) {
            const lines = mismatched.map((item) => {
                var _a;
                return `${item.nodePath} ${item.path} → 期望 ${(_a = item.expectedUuid) !== null && _a !== void 0 ? _a : 'null'}，实际 ${item.actual && item.actual.uuid ? item.actual.uuid : JSON.stringify(item.actual)}`;
            });
            throw Object.assign(new Error(`绑定已提交但回读未通过：\n${lines.join('\n')}`), { data: { submitted: items, results } });
        }
        return {
            applied: params[retryOnly] ? 0 : items.length,
            submitted: params[retryOnly] ? [] : items,
            verifiedCount: results.filter((item) => item.verified === true).length,
            results,
        };
    },
};
async function queryPrefabLink(nodeUuid) {
    const link = await Editor.Message.request(SCENE, 'execute-scene-script', {
        name: package_json_1.default.name, method: 'prefabLink', args: [nodeUuid],
    });
    if (typeof (link === null || link === void 0 ? void 0 : link.root) !== 'boolean')
        throw new Error('场景进程未返回节点的预制体关联信息');
    return link;
}
async function overwritePrefab(nodeUuid, assetUuid, file) {
    var _a, _b, _c, _d, _e;
    const original = await (0, promises_1.readFile)(file);
    const before = await queryPrefabLink(nodeUuid);
    // getdata-prefab 与 link-prefab 是 Creator 3.8.8 场景面板提供的序列化及实例链接接口。
    const data = await Editor.Message.request(SCENE, 'getdata-prefab', nodeUuid);
    const payload = (_a = data === null || data === void 0 ? void 0 : data.prefabData) !== null && _a !== void 0 ? _a : data;
    const serialized = typeof payload === 'string' ? JSON.parse(payload) : payload;
    const rootIndex = (_c = (_b = serialized === null || serialized === void 0 ? void 0 : serialized[0]) === null || _b === void 0 ? void 0 : _b.data) === null || _c === void 0 ? void 0 : _c.__id__;
    if (!Array.isArray(serialized) || ((_d = serialized[0]) === null || _d === void 0 ? void 0 : _d.__type__) !== 'cc.Prefab' ||
        !Number.isInteger(rootIndex) || ((_e = serialized[rootIndex]) === null || _e === void 0 ? void 0 : _e.__type__) !== 'cc.Node') {
        throw new Error('场景进程未提供完整的 cc.Prefab 序列化数据，原预制体未修改');
    }
    let oldDoc;
    try {
        oldDoc = JSON.parse(original.toString('utf8').replace(/^\uFEFF/, ''));
    }
    catch ( /* non-JSON legacy snapshots */_f) { /* non-JSON legacy snapshots */ }
    if ((0, assembly_1.nestedPrefab)(serialized) || (0, assembly_1.nestedPrefab)(oldDoc))
        throw new Error('检测到嵌套 Prefab 或实例覆盖，无法证明无损，请先另存为新的 .prefab');
    const next = Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(serialized, null, 2));
    await (0, asset_overwrite_1.withAssetRollback)(file, assetUuid, original, next, async () => {
        if (before.root && before.assetUuid === assetUuid) {
            // 原生应用保留实例 overrides 对应的节点及组件 fileId。
            if (!await Editor.Message.request(SCENE, 'apply-prefab', nodeUuid)) {
                throw new Error('编辑器未能应用预制体实例');
            }
        }
        else {
            if (!next.equals(original))
                await (0, asset_overwrite_1.saveExistingAsset)(file, assetUuid, next);
            const linked = await Editor.Message.request(SCENE, 'link-prefab', nodeUuid, assetUuid);
            if (linked === false)
                throw new Error('编辑器拒绝将节点关联到目标预制体');
        }
        const after = await queryPrefabLink(nodeUuid);
        if (!after.root || after.assetUuid !== assetUuid)
            throw new Error('未确认节点与原预制体 UUID 的关联');
    });
}
const nodeCreatePrefab = {
    name: 'node.createPrefab',
    title: '保存节点为预制体',
    description: '把场景节点（含整棵子树）保存为 .prefab 资源（scene/create-prefab，自动进 undo），' +
        '节点本身会变成预制体实例。url 留空则存到 db://assets/prefabs/<节点名>.prefab，' +
        '目标目录不存在时自动创建。',
    params: {
        node: '节点 uuid，留空则用当前选中节点',
        url: '目标路径，如 db://assets/prefabs/Cards.prefab',
        overwrite: '同名 .prefab 已存在时是否保留资源 UUID 并覆盖，默认 false',
    },
    schema: {
        type: 'object',
        properties: {
            node: { type: 'string', description: '节点 uuid，留空则用当前选中节点' },
            url: { type: 'string', description: '目标路径 db://assets/....prefab，留空则用 db://assets/prefabs/<节点名>.prefab' },
            overwrite: { type: 'boolean', description: '同名资源已存在时是否保留资源 UUID 并覆盖' },
        },
        additionalProperties: false,
    },
    async run(params) {
        let nodeUuid = pickString(params, 'node', '').trim();
        let source = 'params';
        if (!nodeUuid) {
            nodeUuid = getSelectedNodeUuids()[0] || '';
            source = 'selection';
        }
        if (!nodeUuid) {
            throw new Error('没有指定节点，也没有选中任何节点');
        }
        const tree = await Editor.Message.request(SCENE, 'query-node-tree');
        const target = findNodeInTree(tree, nodeUuid);
        if (!target) {
            throw new Error(`场景里找不到节点: ${nodeUuid}`);
        }
        const sceneRootUuid = dumpValue(tree === null || tree === void 0 ? void 0 : tree.uuid, '');
        if (sceneRootUuid && sceneRootUuid === nodeUuid) {
            throw new Error('不能把场景根保存为预制体，请指定它的某个子节点');
        }
        const nodeName = dumpValue(target.name, '');
        let url = pickString(params, 'url', '').trim();
        if (!url) {
            if (!nodeName) {
                throw new Error('节点没有名字，无法推导默认路径，请显式传 url');
            }
            url = `db://assets/prefabs/${nodeName}.prefab`;
        }
        if (!url.startsWith('db://assets/')) {
            throw new Error(`url 必须位于 db://assets/ 下: ${url}`);
        }
        if (!url.endsWith('.prefab')) {
            url = `${url}.prefab`;
        }
        await checkImportDestination(dbUrlToAbs(url));
        if (/\.(?:glb|gltf|fbx)\//i.test(url))
            throw new Error('不能直接覆盖模型内嵌预制体，请保存为独立 .prefab');
        // 逐级确保父目录存在（create-asset 的 source 传 null 即创建目录）
        const folderSegments = url.slice('db://assets/'.length).split('/').slice(0, -1);
        let folderUrl = 'db://assets';
        const createdFolders = [];
        for (const segment of folderSegments) {
            if (!segment)
                continue;
            folderUrl = `${folderUrl}/${segment}`;
            const exists = await Editor.Message.request(ASSET_DB, 'query-asset-info', folderUrl);
            if (!exists) {
                const created = await Editor.Message.request(ASSET_DB, 'create-asset', folderUrl, null);
                if (!created) {
                    throw new Error(`创建目录失败: ${folderUrl}`);
                }
                createdFolders.push(folderUrl);
            }
        }
        const file = dbUrlToAbs(url);
        return (0, asset_overwrite_1.withAssetWrite)(file, async () => {
            const existing = await Editor.Message.request(ASSET_DB, 'query-asset-info', url);
            let prefabUuid;
            if (existing) {
                if ((params === null || params === void 0 ? void 0 : params.overwrite) !== true)
                    throw new Error(`预制体已存在: ${url}（可传 overwrite=true 覆盖）`);
                if (existing.type !== 'cc.Prefab' && existing.importer !== 'prefab') {
                    throw new Error(`目标不是预制体: ${url}`);
                }
                await overwritePrefab(nodeUuid, existing.uuid, file);
                prefabUuid = existing.uuid;
            }
            else {
                prefabUuid = await Editor.Message.request(SCENE, 'create-prefab', nodeUuid, url);
                if (!prefabUuid)
                    throw new Error(`create-prefab 没有返回资源 uuid: ${url}`);
            }
            return { node: nodeUuid, nodeName, url, prefabUuid, createdFolders, source,
                action: existing ? 'overwrite' : 'create', preservedUuid: existing ? existing.uuid === prefabUuid : null };
        });
    },
};
const prefabOpen = {
    name: 'prefab.open',
    title: '打开预制体',
    description: '进入预制体编辑模式（等价资源管理器里双击 .prefab）。普通场景下先保存当前场景避免弹窗，' +
        '再走 asset-db/open-asset 并轮询确认当前编辑文档切换完成。' +
        '若已处于另一个预制体的编辑模式会直接报错（scene/save-scene 对预制体文档无效、切换可能弹「是否保存」对话框），确认包裹场景无未保存修改时可传 assumeClean=true 跳过检查。' +
        '注意：scene/open-scene 对 prefab uuid 无效（会被忽略）；scene.open 也不要用——它内部先 load-empty-scene，会产生无标题场景进而弹「保存」对话框。',
    params: {
        url: '预制体 db:// 路径或 uuid，如 db://assets/prefabs/Foo.prefab',
        saveCurrent: '进入前是否保存当前场景，默认 true',
        assumeClean: '已处于预制体编辑模式时是否跳过安全检查继续切换（仅限确认当前预制体无未保存修改），默认 false',
        timeout: '等待进入预制体编辑模式的超时毫秒，默认 30000',
    },
    schema: {
        type: 'object',
        properties: {
            url: { type: 'string', description: '预制体 db:// 路径或 uuid' },
            saveCurrent: { type: 'boolean', description: '默认 true' },
            assumeClean: { type: 'boolean', description: '预制体编辑模式下跳过安全检查，默认 false' },
            timeout: { type: 'integer', minimum: 1000, maximum: 120000, description: '默认 30000' },
        },
        required: ['url'],
        additionalProperties: false,
    },
    async run(params) {
        const url = pickString(params, 'url', '').trim();
        if (!url)
            throw new Error('必须指定 url（db:// 路径或 uuid）');
        let uuid = url;
        if (url.startsWith('db://')) {
            const info = await Editor.Message.request(ASSET_DB, 'query-asset-info', url);
            if (!info || !info.uuid)
                throw new Error(`找不到预制体资产: ${url}`);
            if (info.type && info.type !== 'prefab' && info.type !== 'cc.Prefab') {
                throw new Error(`目标不是预制体（${info.type}）: ${info.url || url}`);
            }
            uuid = String(info.uuid);
        }
        // 已处于预制体编辑模式时直接尝试 open-asset 切换（prefab→prefab 未充分验证，失败走超时提示）
        const mode = await detectPrefabMode();
        if (mode.inPrefabMode) {
            if ((params === null || params === void 0 ? void 0 : params.assumeClean) !== true) {
                throw prefabModeBlockedError(mode.prefabName, `打开预制体 ${url}`);
            }
        }
        if ((params === null || params === void 0 ? void 0 : params.saveCurrent) !== false && !mode.inPrefabMode) {
            try {
                await Editor.Message.request(SCENE, 'save-scene');
            }
            catch (e) {
                // 保存失败不阻断（无标题未保存场景会弹对话框，人工处理后轮询继续）
            }
        }
        // scene/open-scene 对 prefab uuid 无效（实测被忽略、场景不切换）；
        // 打开预制体的正确通道是 asset-db/open-asset（等价资源管理器双击）。
        // 注意 query-current-scene 在预制体模式下仍返回场景页签 uuid，不反映编辑中的文档；
        // 要用 query-node-tree 的根 uuid——预制体模式下文档是包了一层的临时场景
        // （<名字>-scene，根下有 should_hide_in_hierarchy），成功判定 = 根 uuid 相对打开前变化（连续两次读到才算稳定）
        const timeout = pickNumber(params, 'timeout', 30000) || 30000;
        const switched = await openAssetAndPoll(uuid, timeout);
        const result = { opened: switched.opened, prefabUuid: uuid, fromScene: switched.from || null, currentScene: switched.current || null, requested: true };
        if (!result.opened) {
            result.hint = '超时未切换文档：可能当前已处于该预制体的编辑模式，或当前是无标题未保存场景时编辑器弹了保存对话框（处理后重试）';
        }
        return result;
    },
};
const sceneSave = {
    name: 'scene.save',
    title: '保存场景',
    description: '通过 scene/save-scene 保存当前场景，返回保存结果。' +
        '预制体编辑模式下会直接报错拒绝（该模式下保存是盲的：query-dirty 恒 false、save-scene 返回 null，还可能堵在「是否保存」对话框上），请先人工保存/关闭预制体页签',
    params: { verify: '保存后读取磁盘文件验证持久化', expect: scene_checks_1.expectSchema.description },
    schema: { type: 'object', properties: { verify: { type: 'boolean' }, expect: scene_checks_1.expectSchema }, additionalProperties: false },
    async run(params) {
        const expect = (0, scene_checks_1.expectations)(params.expect);
        const verify = params.verify === true || !!expect.length;
        // 预制体编辑模式下保存是盲的：query-dirty 恒 false、save-scene 返回 null，
        // 还可能被「是否保存」对话框堵住（2026-10 建 rps.scene 时实测堵了 24 秒直到人工取消），直接拒绝
        const mode = await detectPrefabMode();
        if (mode.inPrefabMode) {
            throw prefabModeBlockedError(mode.prefabName, '保存当前场景');
        }
        const tree = verify ? await Editor.Message.request(SCENE, 'query-node-tree') : null;
        if (verify) {
            const result = await scene_checks_1.sceneValidate.run({ expect });
            if (!result.verified || result.sceneUuid !== (0, assembly_1.unwrap)(tree === null || tree === void 0 ? void 0 : tree.uuid))
                throw Object.assign(new Error('保存前场景检查未通过'), { data: result });
        }
        const dirtyBefore = await Editor.Message.request(SCENE, 'query-dirty');
        // 注意：3.8.8 的 save-scene 返回的是场景 uuid，不是 db:// 路径
        const sceneUuid = await Editor.Message.request(SCENE, 'save-scene');
        const dirtyAfter = await Editor.Message.request(SCENE, 'query-dirty');
        let url = null;
        if (sceneUuid) {
            try {
                url = await Editor.Message.request(ASSET_DB, 'query-path', sceneUuid);
            }
            catch (e) {
                url = null;
            }
        }
        const receipt = { dirtyBefore, dirtyAfter, sceneUuid: sceneUuid || null, url: url || null };
        if (!verify)
            return receipt;
        if (!sceneUuid || sceneUuid !== (0, assembly_1.unwrap)(tree === null || tree === void 0 ? void 0 : tree.uuid) || dirtyAfter || !url)
            throw Object.assign(new Error('保存后未能确认文档、路径与未保存状态'), { data: Object.assign(Object.assign({}, receipt), { verified: false }) });
        try {
            const disk = await (0, assembly_1.verifyDisk)(url.startsWith('db://') ? dbUrlToAbs(url) : url, sceneUuid, tree, expect, id => (0, inspection_1.sceneMethod)('inspectPrefabInstance', id));
            return Object.assign(Object.assign({}, receipt), { disk, verified: true });
        }
        catch (err) {
            throw Object.assign(new Error('已保存，校验失败：' + err.message), { data: Object.assign(Object.assign({}, receipt), { disk: err.data, verified: false }) });
        }
    },
};
const assetList = {
    name: 'asset.list',
    title: '资源列表',
    description: '通过 asset-db/query-assets 列出项目资源',
    params: {
        pattern: '路径匹配，默认 db://assets/**',
        limit: '最多返回条数，默认 50',
    },
    schema: {
        type: 'object',
        properties: {
            pattern: { type: 'string', description: '路径匹配（globs），默认 db://assets/**' },
            limit: { type: 'number', description: '最多返回条数，默认 50' },
        },
        additionalProperties: false,
    },
    async run(params) {
        const pattern = pickString(params, 'pattern', '') || 'db://assets/**';
        const limit = pickNumber(params, 'limit', 50) || 50;
        const assets = await Editor.Message.request(ASSET_DB, 'query-assets', { pattern });
        const list = (assets || []).slice(0, limit).map((asset) => ({
            url: asset.url,
            uuid: asset.uuid,
            type: asset.type,
            file: asset.file,
        }));
        return { pattern, total: (assets || []).length, listed: list.length, assets: list };
    },
};
const assetDelete = {
    name: 'asset.delete',
    title: '删除资源',
    description: '删除 assets 下的资源（脚本 / 预制体 / 贴图等），传 uuid 或 db:// 路径',
    params: {
        uuid: '资源 uuid',
        url: '资源路径，如 db://assets/scripts/Player.ts',
    },
    schema: {
        type: 'object',
        properties: {
            uuid: { type: 'string', description: '资源 uuid' },
            url: { type: 'string', description: '资源路径 db://...' },
        },
        additionalProperties: false,
    },
    async run(params) {
        const uuid = pickString(params, 'uuid', '').trim();
        const url = pickString(params, 'url', '').trim();
        if (!uuid && !url) {
            throw new Error('必须指定 uuid 或 url');
        }
        let target = uuid;
        if (!target) {
            const assets = await Editor.Message.request(ASSET_DB, 'query-assets', { pattern: url });
            const hit = (assets || []).find((asset) => asset.url === url);
            if (!hit) {
                throw new Error(`找不到资源: ${url}`);
            }
            target = hit.uuid;
        }
        try {
            await Editor.Message.request(ASSET_DB, 'delete-asset', target);
        }
        catch (e) {
            // 有些版本认路径不认 uuid，退回按路径再试一次
            if (!url)
                throw e;
            await Editor.Message.request(ASSET_DB, 'delete-asset', url);
            target = url;
        }
        return { target, url: url || null, deleted: true };
    },
};
const assetImport = {
    name: 'asset.import',
    title: '导入资源文件',
    description: '把磁盘上的文件/目录复制进 assets 并触发 asset-db 导入，轮询到 uuid 就绪后返回（含子资源 uuid，如 spriteFrame）。' +
        '外部写盘不会触发编辑器的窗口焦点增量检查，必须走本操作（或手动 refresh-asset），否则 uuid 不会生成。' +
        'src 省略时为纯刷新模式：文件已直接写进 assets（脚本/贴图原地就位），只触发导入不复制，返回 uuid。' +
        'src 为目录时递归复制整个目录（自动跳过 .meta 等隐藏文件，避免带入旧 uuid）；' +
        'dbPath 以 / 结尾或无扩展名时视为目标目录，否则视为精确目标文件路径。',
    params: {
        src: '磁盘源路径（文件或目录，绝对路径或相对项目根）；省略 = 纯刷新模式（dbPath 处文件已就位）',
        dbPath: '目标 db://assets/...，目录或精确文件路径',
        waitTimeout: '轮询导入结果超时（毫秒），默认 15000',
        inspect: '检查脚本注册、子资产和可用阶段',
        probe: '在独立临时实例验证 Prefab 可用性',
    },
    schema: {
        type: 'object',
        properties: {
            src: { type: 'string', description: '磁盘源路径（文件或目录）；省略 = 纯刷新模式' },
            dbPath: { type: 'string', description: '目标 db://assets/...' },
            waitTimeout: { type: 'number', description: '轮询超时毫秒，默认 15000' },
            inspect: { type: 'boolean' }, probe: { type: 'boolean' },
        },
        required: ['dbPath'],
        additionalProperties: false,
    },
    async run(params) {
        const src = pickString(params, 'src', '').trim();
        let dbPath = pickString(params, 'dbPath', '').trim();
        const waitTimeout = pickNumber(params, 'waitTimeout', 15000) || 15000;
        if (!dbPath.startsWith('db://assets/'))
            throw new Error(`dbPath 必须在 db://assets/ 下: ${dbPath}`);
        if (/\.meta\/?$/i.test(dbPath))
            throw new Error('目标不能为 .meta 文件');
        await checkImportDestination(dbUrlToAbs(dbPath));
        // 纯刷新模式：不复制，只对已就位的文件触发 asset-db 导入
        const pureRefresh = !src;
        const srcAbs = pureRefresh
            ? dbUrlToAbs(dbPath)
            : (src.startsWith('db://')
                ? dbUrlToAbs(src)
                : (src.match(/^[A-Za-z]:[\\/]/) ? src : (0, path_1.join)(projectRoot(), src)));
        const srcStat = await (0, promises_1.stat)(srcAbs).catch(() => null);
        if (!srcStat) {
            throw new Error(pureRefresh
                ? `目标文件不在磁盘上，无法刷新: ${srcAbs}（纯刷新模式要求文件已写进 assets）`
                : `源路径不存在: ${srcAbs}`);
        }
        dbPath = dbPath.replace(/\/+$/, '');
        const srcIsDir = srcStat.isDirectory();
        const dbDir = !srcIsDir && (0, path_1.extname)(dbPath) ? (0, path_1.dirname)(dbPath) : dbPath;
        // 计算复制清单：目录递归展开，文件单条
        const items = [];
        if (srcIsDir) {
            const walk = async (dir, rel) => {
                for (const entry of await (0, promises_1.readdir)(dir, { withFileTypes: true })) {
                    const lower = entry.name.toLowerCase();
                    // 跳过点文件与 Cocos 的 xxx.ts.meta（编辑器自生成，导入它只会白等超时/带入旧 uuid）
                    if (lower.startsWith('.') || lower.endsWith('.meta'))
                        continue;
                    if (entry.isSymbolicLink())
                        throw new Error('导入目录中不可包含链接：' + entry.name);
                    const from = (0, path_1.join)(dir, entry.name);
                    const childRel = rel ? `${rel}/${entry.name}` : entry.name;
                    if (entry.isDirectory()) {
                        await walk(from, childRel);
                    }
                    else {
                        items.push({ from, toAbs: dbUrlToAbs(`${dbDir}/${childRel}`), dbUrl: `${dbDir}/${childRel}`, rel: childRel });
                    }
                }
            };
            await walk(srcAbs, '');
        }
        else {
            if ((0, path_1.basename)(srcAbs).toLowerCase().endsWith('.meta')) {
                throw new Error('不要把 .meta 当作导入对象（编辑器自生成文件）；直接导入对应的资源文件即可');
            }
            const fileName = (0, path_1.basename)(srcAbs);
            const dbUrl = (0, path_1.extname)(dbPath) ? dbPath : `${dbDir}/${fileName}`;
            items.push({ from: srcAbs, toAbs: dbUrlToAbs(dbUrl), dbUrl, rel: fileName });
        }
        if (!items.length)
            throw new Error(`源目录里没有可复制的文件: ${srcAbs}`);
        // 复制到磁盘（源与目标同路径 = 文件已就位，跳过复制只触发导入）
        if (!pureRefresh)
            for (const item of items)
                await checkImportDestination(item.toAbs);
        for (const item of items) {
            if (isSamePath(item.from, item.toAbs))
                continue;
            await (0, promises_1.mkdir)((0, path_1.dirname)(item.toAbs), { recursive: true });
            await (0, promises_1.copyFile)(item.from, item.toAbs);
        }
        // 触发导入：从目标目录向上找到 asset-db 已知的最近祖先再刷新（新目录本身可能还未入库）
        let refreshUrl = dbDir;
        for (let guard = 0; guard < 6; guard++) {
            const parent = (0, path_1.dirname)(refreshUrl);
            if (parent === refreshUrl || !parent.startsWith('db://assets'))
                break;
            const known = await Editor.Message.request(ASSET_DB, 'query-asset-info', refreshUrl);
            if (known)
                break;
            refreshUrl = parent;
        }
        try {
            await Editor.Message.request(ASSET_DB, 'refresh-asset', refreshUrl);
        }
        catch (e) {
            // 个别版本不支持目录刷新，退回逐文件刷新
            for (const item of items) {
                await Editor.Message.request(ASSET_DB, 'refresh-asset', item.dbUrl);
            }
        }
        // 轮询导入结果，收集 uuid 与子资源（spriteFrame 等）
        const deadline = Date.now() + waitTimeout;
        const files = [];
        let ready = true;
        for (const item of items) {
            let assetInfo = null;
            while (Date.now() < deadline) {
                assetInfo = await Editor.Message.request(ASSET_DB, 'query-asset-info', item.dbUrl);
                if ((assetInfo === null || assetInfo === void 0 ? void 0 : assetInfo.uuid) && assetInfo.imported !== false)
                    break;
                await sleep(300);
            }
            if (!(assetInfo === null || assetInfo === void 0 ? void 0 : assetInfo.uuid) || assetInfo.imported === false) {
                ready = false;
                files.push({ src: item.from, url: item.dbUrl, rel: item.rel, ready: false, stage: 'import-timeout', uuid: assetInfo === null || assetInfo === void 0 ? void 0 : assetInfo.uuid });
                continue;
            }
            const subAssets = await (0, inspection_1.subAssetsOf)(Object.assign(Object.assign({}, assetInfo), { url: item.dbUrl }));
            const row = { src: item.from, url: item.dbUrl, rel: item.rel, ready: true, uuid: assetInfo.uuid, type: assetInfo.type, subAssets, stage: 'imported' };
            if (params.inspect || params.probe) {
                try {
                    const info = await (0, inspection_1.inspectAsset)(item.dbUrl, 0, params.probe === true);
                    row.registration = info.registration;
                    row.instantiate = info.instantiate;
                    row.issues = info.issues;
                    if (info.registration)
                        row.stage = info.registration.verified === false ? 'registration-pending' :
                            info.registration.registered ? 'registered' : 'not-registered';
                    if (info.instantiate)
                        row.stage = info.instantiate.ok ? 'instantiable' : 'instance-error';
                }
                catch (err) {
                    row.issues = [{ stage: 'inspection', error: String(err) }];
                }
            }
            files.push(row);
        }
        return { ready, dirUrl: dbDir, refreshUrl, count: items.length, files };
    },
};
const sceneScriptInfo = {
    name: 'scene.script.info',
    title: '场景脚本通道 · 引擎信息',
    description: '通过 scene/execute-scene-script 进入场景进程，读取引擎与场景信息',
    params: {},
    schema: noParams(),
    async run() {
        const result = await Editor.Message.request(SCENE, 'execute-scene-script', {
            name: package_json_1.default.name,
            method: 'engineInfo',
            args: [],
        });
        return { scriptResult: result };
    },
};
const sceneScriptDemo = {
    name: 'scene.script.demo',
    title: '场景脚本通道 · 建节点',
    description: '通过场景脚本用引擎 API 在当前场景创建一个节点',
    params: {
        name: '节点名，默认 MCP_Engine_Node',
        x: 'x 坐标',
        y: 'y 坐标',
        z: 'z 坐标',
    },
    schema: {
        type: 'object',
        properties: {
            name: { type: 'string', description: '节点名' },
            x: { type: 'number', description: 'x 坐标' },
            y: { type: 'number', description: 'y 坐标' },
            z: { type: 'number', description: 'z 坐标' },
        },
        additionalProperties: false,
    },
    async run(params) {
        const name = pickString(params, 'name', '') || 'MCP_Engine_Node';
        const position = {
            x: pickNumber(params, 'x', 0),
            y: pickNumber(params, 'y', 0),
            z: pickNumber(params, 'z', 0),
        };
        const result = await Editor.Message.request(SCENE, 'execute-scene-script', {
            name: package_json_1.default.name,
            method: 'createNode',
            args: [name, position],
        });
        return { scriptResult: result };
    },
};
// ---------------------------------------------------------------- 脚本 / 组件
/** 等待某个脚本资源被 Creator 编译并注册为 ccclass */
async function scriptRegistration(cid) {
    return Editor.Message.request(SCENE, 'execute-scene-script', {
        name: package_json_1.default.name, method: 'scriptRegistration', args: [cid],
    });
}
async function waitForScriptCompiled(assetUuid, timeoutMs = 30000, replacement) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        const list = await Editor.Message.request(SCENE, 'query-components');
        const found = (list || []).find((item) => item && item.assetUuid === assetUuid);
        if (found) {
            if (!replacement)
                return found;
            if (found.name === replacement.className) {
                const generation = await scriptRegistration(found.cid);
                if (generation && generation !== replacement.previousGeneration)
                    return found;
            }
        }
        await new Promise((resolve) => setTimeout(resolve, 300));
    }
    return null;
}
/**
 * 把属性默认值渲染成可编译的源码字面量。
 *
 * 之前是把 default 原样拼进源码，字符串默认值会漏掉引号：
 *   streetName: string = 街上;   → 编译成 `return 街上;`，组件构造时 ReferenceError
 * 这里按类型补齐字面量写法，字符串默认走 JSON.stringify。
 */
function renderDefault(prop, type) {
    if (prop.default === undefined) {
        return type === 'number' ? '0' : type === 'string' ? "''" : 'null';
    }
    const raw = String(prop.default);
    if (type === 'string') {
        // 调用方已经写了字面量（带引号/反引号）就原样保留，否则按字符串字面量输出
        return /^['"`]/.test(raw) ? raw : JSON.stringify(raw);
    }
    return raw;
}
/** 生成源码时需要自动补进 cc import 的常用类型表 */
const CC_TYPE_NAMES = [
    'Node', 'Label', 'Button', 'Sprite', 'SpriteFrame', 'SpriteAtlas', 'Toggle', 'Layout', 'Widget',
    'ScrollView', 'EditBox', 'Slider', 'ProgressBar', 'Graphics', 'Animation', 'AudioSource',
    'Vec2', 'Vec3', 'Color', 'Size', 'Prefab', 'Mask', 'RichText', 'UIOpacity', 'EventHandler',
];
/** 从属性声明与类体里收集用到的 cc 类型，生成 import 列表 */
function collectCcTypes(properties, body) {
    const used = new Set();
    for (const prop of properties || []) {
        const type = String((prop === null || prop === void 0 ? void 0 : prop.type) || '').trim();
        if (CC_TYPE_NAMES.includes(type))
            used.add(type);
    }
    if (body) {
        for (const name of CC_TYPE_NAMES) {
            if (new RegExp(`\\b${name}\\b`).test(body))
                used.add(name);
        }
    }
    return Array.from(used).sort();
}
/** 生成脚本源码 */
function buildScriptSource(className, properties, body, imports = []) {
    const propLines = (properties || [])
        .map((prop) => {
        const type = prop.type || 'number';
        const value = renderDefault(prop, type);
        return `    @property\n    ${prop.name}: ${type} = ${value};`;
    })
        .join('\n');
    const extraTypes = collectCcTypes(properties || [], body);
    const importLine = extraTypes.length
        ? `import { _decorator, Component, ${extraTypes.join(', ')} } from 'cc';`
        : `import { _decorator, Component } from 'cc';`;
    return [
        importLine,
        ...(imports || []).filter((line) => typeof line === 'string' && line.trim()),
        `const { ccclass, property } = _decorator;`,
        ``,
        `@ccclass('${className}')`,
        `export class ${className} extends Component {`,
        propLines,
        propLines ? `` : ``,
        `    start() {`,
        `        console.log('[${className}] start');`,
        `    }`,
        body ? `` : ``,
        body || ``,
        `}`,
        ``,
    ].join('\n');
}
const scriptCreate = {
    name: 'script.create',
    title: '创建脚本',
    description: '在 assets 下创建一个 TypeScript 脚本（自动挂 ccclass），并等待它被 Creator 编译注册，返回 cid',
    params: {
        path: '脚本路径，如 db://assets/scripts/Player.ts；留空则用 db://assets/scripts/<类名>.ts',
        className: '类名，默认取文件名',
        properties: '属性声明数组，形如 [{"name":"speed","type":"number","default":1}]',
        body: '额外的类体代码，直接插入到 class 里',
        imports: '额外的 import 语句数组（引用其他用户脚本时用），逐行插到 cc import 之后',
        overwrite: '同名文件已存在时是否覆盖，默认 false',
    },
    schema: {
        type: 'object',
        properties: {
            path: { type: 'string', description: '脚本路径，如 db://assets/scripts/Player.ts' },
            className: { type: 'string', description: '类名，默认取文件名' },
            properties: {
                type: 'array',
                description: '属性声明数组',
                items: {
                    type: 'object',
                    properties: {
                        name: { type: 'string' },
                        type: { type: 'string' },
                        default: {},
                    },
                },
            },
            body: { type: 'string', description: '额外的类体代码' },
            imports: {
                type: 'array',
                items: { type: 'string' },
                description: '额外的 import 语句，逐行原样插入到 cc import 之后',
            },
            overwrite: { type: 'boolean', description: '同名文件已存在时是否覆盖' },
        },
        additionalProperties: false,
    },
    async run(params) {
        let path = pickString(params, 'path', '').trim();
        const overwrite = (params === null || params === void 0 ? void 0 : params.overwrite) === true;
        if (!path) {
            const className = pickString(params, 'className', '').trim() || 'McpScript';
            path = `db://assets/scripts/${className}.ts`;
        }
        if (!/\.ts$/.test(path)) {
            throw new Error(`脚本路径必须以 .ts 结尾: ${path}`);
        }
        if (!path.startsWith('db://assets/')) {
            throw new Error(`脚本必须创建在 db://assets/ 下: ${path}`);
        }
        const fileName = path.slice(path.lastIndexOf('/') + 1).replace(/\.ts$/, '');
        const className = pickString(params, 'className', '').trim() || fileName;
        const source = buildScriptSource(className, (params === null || params === void 0 ? void 0 : params.properties) || [], pickString(params, 'body', ''), Array.isArray(params === null || params === void 0 ? void 0 : params.imports) ? params.imports : []);
        const file = dbUrlToAbs(path);
        return (0, asset_overwrite_1.withAssetWrite)(file, async () => {
            const existing = await Editor.Message.request(ASSET_DB, 'query-asset-info', path);
            let asset = existing;
            let compiled;
            if (existing) {
                if (!overwrite)
                    throw new Error(`脚本已存在: ${path}（可传 overwrite=true 覆盖）`);
                const original = await (0, promises_1.readFile)(file);
                const next = Buffer.from(source);
                const registered = await Editor.Message.request(SCENE, 'query-components');
                const previous = registered.find((item) => item.assetUuid === existing.uuid);
                let previousGeneration = null;
                if (previous && !original.equals(next))
                    previousGeneration = await scriptRegistration(previous.cid);
                compiled = await (0, asset_overwrite_1.withAssetRollback)(file, existing.uuid, original, next, async () => {
                    if (!original.equals(next))
                        await (0, asset_overwrite_1.saveExistingAsset)(file, existing.uuid, next);
                    const found = await waitForScriptCompiled(existing.uuid, 30000, { className, previousGeneration });
                    if (!found)
                        throw new Error(`30 秒内未确认覆盖后的脚本完成编译注册: ${path}`);
                    return found;
                });
            }
            else {
                asset = await Editor.Message.request(ASSET_DB, 'create-asset', path, source);
                if (!asset)
                    throw new Error(`create-asset 没有返回资源信息: ${path}`);
                compiled = await waitForScriptCompiled(asset.uuid);
            }
            const result = { uuid: asset.uuid, url: asset.url, path, className };
            if (!compiled) {
                throw Object.assign(new Error('脚本已写入，但 30 秒内没有在编辑器里完成编译注册'), {
                    data: Object.assign(Object.assign({}, result), { compiled: false }),
                });
            }
            return Object.assign(Object.assign({}, result), { compiled: true, cid: compiled.cid, name: compiled.name, componentPath: compiled.path });
        });
    },
};
const scriptList = {
    name: 'script.list',
    title: '列出脚本组件',
    description: '列出编辑器里已注册的全部组件（内置 + 用户脚本），带 cid / path / assetUuid',
    params: { match: '按 CID / 类名 / 脚本 UUID 精确筛选', verify: '通过场景脚本检查注册状态' },
    schema: { type: 'object', properties: { match: { type: 'string' }, verify: { type: 'boolean' } }, additionalProperties: false },
    async run(params) {
        const list = await Editor.Message.request(SCENE, 'query-components');
        const items = (list || []).filter(c => !params.match || [c.name, c.cid, c.assetUuid].includes(params.match)).map((item) => ({
            name: item.name,
            cid: item.cid,
            path: item.path,
            assetUuid: item.assetUuid,
            isScript: !!item.assetUuid,
        }));
        if (params.verify === true)
            for (const c of items) {
                if (!c.isScript)
                    continue;
                try {
                    const generation = await Editor.Message.request(SCENE, 'execute-scene-script', { name: package_json_1.default.name, method: 'scriptRegistration', args: [c.cid] });
                    c.registered = !!generation;
                    c.generation = generation || null;
                }
                catch (e) {
                    c.registered = null;
                    c.error = String(e);
                }
            }
        return { total: items.length, components: items };
    },
};
const nodeAddComponent = {
    name: 'node.addComponent',
    title: '挂载组件',
    description: '给节点挂组件：内置组件传 cc.Sprite 之类，用户脚本传 script.list 查到的 cid',
    params: {
        node: '节点 uuid，留空则用当前选中节点',
        component: '组件 cid 或类名，如 cc.Sprite / fcmR3XADNLgJ1ByKhqcC5Z',
    },
    schema: {
        type: 'object',
        properties: {
            node: { type: 'string', description: '节点 uuid，留空则用当前选中节点' },
            component: { type: 'string', description: '组件 cid 或类名' },
        },
        required: ['component'],
        additionalProperties: false,
    },
    async run(params) {
        const component = pickString(params, 'component', '').trim();
        if (!component) {
            throw new Error('必须指定 component');
        }
        let node = pickString(params, 'node', '').trim();
        if (!node) {
            const selected = getSelectedNodeUuids();
            node = selected[0] || '';
        }
        if (!node) {
            throw new Error('没有指定节点，也没有选中任何节点');
        }
        // 幂等：同节点不允许同类型组件重复挂载，先查已有组件，命中就直接返回，
        // 避免编辑器打印 "Can't add component ... already contains the same component" 警告并污染 undo
        const compsBefore = await queryNodeComponents(node);
        const candidates = await resolveComponentCandidates(component);
        const existing = matchExistingComponent(compsBefore, candidates);
        if (existing) {
            return {
                node,
                component,
                channel: 'none',
                attached: true,
                alreadyExists: true,
                existing: { uuid: existing.uuid, type: existing.type, name: existing.name },
                components: compsBefore,
            };
        }
        // 内置组件（cc.Sprite 之类）走编辑器消息通道，能进 undo 体系
        if (params[retryOnly])
            throw new Error('重试时组件已不存在，不自动补写');
        const isBuiltin = component.startsWith('cc.');
        let channel = 'message';
        if (isBuiltin) {
            await Editor.Message.request(SCENE, 'create-component', { uuid: node, component });
        }
        else {
            // 自定义脚本组件必须走引擎：编辑器消息通道挂不上去
            channel = 'engine';
            const scriptResult = await Editor.Message.request(SCENE, 'execute-scene-script', {
                name: package_json_1.default.name,
                method: 'addComponentToNode',
                args: [node, component],
            });
            if (!scriptResult || scriptResult.ok !== true) {
                throw new Error(`挂载自定义组件失败：${scriptResult && scriptResult.error ? scriptResult.error : '未知错误'}` +
                    (scriptResult && scriptResult.registeredUserClasses
                        ? `；引擎里已注册的用户类: ${scriptResult.registeredUserClasses.join(', ') || '(无)'}`
                        : ''));
            }
        }
        // create-component / addComponent 都不返回有效值，必须回读确认
        const comps = await queryNodeComponents(node);
        const attached = matchExistingComponent(comps, candidates);
        if (!attached) {
            const current = comps.map((c) => c.type || c.name).join(', ') || '(无)';
            throw new Error(`组件没有真正挂上：节点 ${node} 上没有出现组件「${component}」（通道：${channel}）；` +
                `当前组件: ${current}`);
        }
        return { node, component, channel, attached: true, components: comps };
    },
};
const nodeRemoveComponent = {
    name: 'node.removeComponent',
    title: '移除组件',
    description: '按组件 uuid 移除节点上的组件',
    params: {
        component: '组件 uuid',
    },
    schema: {
        type: 'object',
        properties: {
            component: { type: 'string', description: '组件 uuid' },
        },
        required: ['component'],
        additionalProperties: false,
    },
    async run(params) {
        const component = pickString(params, 'component', '').trim();
        if (!component) {
            throw new Error('必须指定 component uuid');
        }
        await Editor.Message.request(SCENE, 'remove-component', { uuid: component });
        return { component, removed: true };
    },
};
const nodeListComponents = {
    name: 'node.listComponents',
    title: '列出节点组件',
    description: '列出某个节点上挂的所有组件',
    params: {
        node: '节点 uuid，留空则用当前选中节点',
    },
    schema: {
        type: 'object',
        properties: {
            node: { type: 'string', description: '节点 uuid，留空则用当前选中节点' },
        },
        additionalProperties: false,
    },
    async run(params) {
        let node = pickString(params, 'node', '').trim();
        if (!node) {
            const selected = getSelectedNodeUuids();
            node = selected[0] || '';
        }
        if (!node) {
            throw new Error('没有指定节点，也没有选中任何节点');
        }
        const tree = await Editor.Message.request(SCENE, 'query-node-tree');
        const found = findNodeInTree(tree, node);
        if (!found) {
            throw new Error(`场景树里找不到节点 ${node}`);
        }
        const comps = readNodeComponents(found);
        return {
            node,
            nodeName: dumpValue(found.name, ''),
            count: comps.length,
            components: comps,
        };
    },
};
const nodeDebug = {
    name: 'node.debug',
    title: '调试：原始节点 dump',
    description: '返回节点在编辑器 dump 里的原始字段，用来摸清 3.8.8 真实的组件字段名',
    params: {
        node: '节点 uuid',
    },
    schema: {
        type: 'object',
        properties: {
            node: { type: 'string', description: '节点 uuid' },
        },
        required: ['node'],
        additionalProperties: false,
    },
    async run(params) {
        const uuid = pickString(params, 'node', '').trim();
        if (!uuid)
            throw new Error('必须指定 node');
        const tree = await Editor.Message.request(SCENE, 'query-node-tree');
        const find = (node) => {
            if (!node)
                return null;
            if (dumpValue(node.uuid, '') === uuid)
                return node;
            for (const child of (node.children || [])) {
                const hit = find(child);
                if (hit)
                    return hit;
            }
            return null;
        };
        const found = find(tree);
        const direct = await Editor.Message.request(SCENE, 'query-node', uuid);
        return {
            foundInTree: !!found,
            treeNodeKeys: found ? Object.keys(found) : [],
            treeNode: found || null,
            directQueryKeys: direct ? Object.keys(direct) : [],
            directQuery: direct || null,
        };
    },
};
// ---------------------------------------------------------------- 场景截图
const sceneReopen = {
    name: 'scene.reopen',
    title: '重开场景',
    description: '保存当前场景后重新打开它，触发场景进程重新导入用户脚本模块（外部写入的 .ts 编译后需要这一步才能在引擎里挂载）',
    params: { verify: '保存后从磁盘及重开文档分别校验', expect: scene_checks_1.expectSchema.description },
    schema: { type: 'object', properties: { verify: { type: 'boolean' }, expect: scene_checks_1.expectSchema }, additionalProperties: false },
    async run(params) {
        var _a, _b;
        const verify = params.verify === true || !!((_a = params.expect) === null || _a === void 0 ? void 0 : _a.length);
        const receipt = await sceneSave.run(params);
        const save = receipt.sceneUuid;
        const status = await Editor.Message.request(SCENE, 'query-current-scene');
        const uuid = typeof status === 'string' ? status : (status && status.uuid);
        if (!uuid)
            throw new Error('拿不到当前场景 uuid: ' + JSON.stringify(status));
        if (!save || save !== uuid || receipt.dirtyAfter)
            throw Object.assign(new Error('保存结果无法确认，已中止重开'), { data: receipt });
        // 已打开场景的 open-scene 可能被忽略：先切到空场景再切回，强制场景进程重载脚本模块
        let empty = null;
        try {
            empty = await Editor.Message.request(SCENE, 'load-empty-scene');
        }
        catch (e) {
            empty = String(e.message || e);
            if (verify)
                throw Object.assign(new Error('已保存，无法切换空场景验证重开：' + empty), { data: { saved: save, sceneUuid: uuid, disk: receipt.disk, verified: false } });
        }
        let opened;
        try {
            opened = await Editor.Message.request(SCENE, 'open-scene', uuid);
            if (!verify)
                return { saved: save, sceneUuid: uuid, empty, opened };
            const deadline = Date.now() + 12000;
            do {
                if (await Editor.Message.request(SCENE, 'query-is-ready') &&
                    (0, assembly_1.unwrap)((_b = (await Editor.Message.request(SCENE, 'query-node-tree'))) === null || _b === void 0 ? void 0 : _b.uuid) === uuid) {
                    const validation = await scene_checks_1.sceneValidate.run({ expect: params.expect });
                    if (!validation.verified || validation.sceneUuid !== uuid)
                        throw Object.assign(new Error('重开后回读未通过'), { data: validation });
                    return { saved: save, sceneUuid: uuid, empty, opened, disk: receipt.disk, validation, verified: true };
                }
                await sleep(120);
            } while (Date.now() < deadline);
            throw new Error('重开场景超时');
        }
        catch (err) {
            throw Object.assign(new Error('已保存，重开检查失败：' + err.message), { data: { saved: save, sceneUuid: uuid, empty, opened,
                    disk: receipt.disk, validation: err.data, verified: false } });
        }
    },
};
const sceneCreate = {
    name: 'scene.create',
    title: '新建场景',
    description: '用 asset-db/new-asset 按编辑器内置模板新建场景，与资源管理器右键「新建 → 场景」同一通道' +
        '（handler=scene，template=db://internal/default_file_content/scene/scene-2d.scene）。' +
        '注意：create-asset 传 null 内容在 3.8.8 实测创建的是目录而非场景文件，不要用它建场景。' +
        '父目录不存在会自动逐级创建。open=true 时创建后 open-scene 并轮询确认切换完成；' +
        '当前场景是无标题未保存场景时编辑器会弹保存对话框，人工处理后轮询自动继续，超时返回 opened=false 并给提示。' +
        '预制体编辑模式下 open=true 会先报错拒绝（切换可能弹「是否保存」对话框且无法自动处理），确认包裹场景干净可传 assumeClean=true。',
    params: {
        url: '新场景 db:// 路径，如 db://assets/scenes/helloworld.scene',
        template: "'2d'（默认，含 Canvas+Camera）/ 'empty'（空场景），或完整模板路径 db://internal/default_file_content/scene/xxx.scene",
        open: '创建后是否立即打开该场景，默认 false',
        overwrite: '同名文件已存在时是否覆盖，默认 false',
        openTimeout: 'open=true 时等待场景切换完成的超时毫秒，默认 30000',
        assumeClean: '当前处于预制体编辑模式时是否跳过安全检查继续打开（仅限确认预制体无未保存修改），默认 false',
    },
    schema: {
        type: 'object',
        properties: {
            url: { type: 'string', description: '新场景 db:// 路径，如 db://assets/scenes/helloworld.scene' },
            template: { type: 'string', description: "'2d'（默认）/ 'empty'，或完整模板 db:// 路径" },
            open: { type: 'boolean', description: '创建后是否立即打开，默认 false' },
            overwrite: { type: 'boolean', description: '同名文件已存在时是否覆盖，默认 false' },
            openTimeout: { type: 'number', description: '等待场景切换超时毫秒，默认 30000' },
            assumeClean: { type: 'boolean', description: '预制体编辑模式下跳过安全检查，默认 false' },
        },
        required: ['url'],
        additionalProperties: false,
    },
    async run(params) {
        const url = pickString(params, 'url', '').trim();
        if (!url.startsWith('db://assets/'))
            throw new Error(`场景必须创建在 db://assets/ 下: ${url}`);
        if (!url.endsWith('.scene'))
            throw new Error(`场景路径必须以 .scene 结尾: ${url}`);
        const overwrite = (params === null || params === void 0 ? void 0 : params.overwrite) === true;
        // 预制体编辑模式下切换文档会弹「是否保存」对话框且无法自动处理（save-scene 对预制体文档无效），
        // 先检测先拒绝；确认包裹场景无未保存修改时可 assumeClean=true 跳过
        let fromPrefabMode = false;
        if ((params === null || params === void 0 ? void 0 : params.open) === true) {
            const mode = await detectPrefabMode();
            if (mode.inPrefabMode) {
                if ((params === null || params === void 0 ? void 0 : params.assumeClean) !== true)
                    throw prefabModeBlockedError(mode.prefabName, `创建并打开新场景 ${url}`);
                // 新场景一定不是「已加载 uuid」，open-scene 可以正常切换（见 scene.open 内注释），
                // 但 query-current-scene 在脱离前是盲的——下面的轮询在脱离后自然拿到正确 uuid
                fromPrefabMode = true;
            }
        }
        // 逐级确保父目录存在（create-asset 的 source 传 null 即创建目录）
        const folderSegments = url.slice('db://assets/'.length).split('/').slice(0, -1);
        let folderUrl = 'db://assets';
        for (const segment of folderSegments) {
            if (!segment)
                continue;
            folderUrl = `${folderUrl}/${segment}`;
            const exists = await Editor.Message.request(ASSET_DB, 'query-asset-info', folderUrl);
            if (!exists) {
                const created = await Editor.Message.request(ASSET_DB, 'create-asset', folderUrl, null);
                if (!created)
                    throw new Error(`创建目录失败: ${folderUrl}`);
            }
        }
        let template = pickString(params, 'template', '').trim() || '2d';
        if (template === '2d')
            template = 'db://internal/default_file_content/scene/scene-2d.scene';
        else if (template === 'empty' || template === '3d')
            template = 'db://internal/default_file_content/scene/default.scene';
        const info = await Editor.Message.request(ASSET_DB, 'new-asset', {
            handler: 'scene',
            target: url,
            template,
            overwrite,
        });
        if (!info || !info.uuid) {
            throw new Error(`new-asset 没有返回资源信息: ${url}（同名文件已存在？可传 overwrite=true）`);
        }
        const result = { uuid: info.uuid, url: info.url || url, file: info.file || null, template };
        if ((params === null || params === void 0 ? void 0 : params.open) === true) {
            // 不做 load-empty-scene：它会产生无标题场景，导致随后的 open-scene 弹「保存当前场景」对话框
            const timeout = pickNumber(params, 'openTimeout', 30000) || 30000;
            try {
                await Editor.Message.request(SCENE, 'open-scene', info.uuid);
            }
            catch (e) {
                // open-scene 可能静默被忽略，交给下面的轮询判断
            }
            const deadline = Date.now() + timeout;
            let current = '';
            while (Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 300));
                try {
                    const status = await Editor.Message.request(SCENE, 'query-current-scene');
                    current = typeof status === 'string' ? status : (status && status.uuid) || '';
                }
                catch (e) {
                    current = '';
                }
                if (current === String(info.uuid))
                    break;
            }
            result.opened = current === String(info.uuid);
            result.currentScene = current || null;
            if (fromPrefabMode)
                result.fromPrefabMode = true;
            if (!result.opened) {
                result.hint = '超时未切换到新场景：当前场景未保存时 open-scene 会弹保存对话框，在编辑器里处理该对话框后可用 scene.open 重试';
            }
        }
        return result;
    },
};
const sceneOpen = {
    name: 'scene.open',
    title: '打开场景',
    description: '按 db:// 路径或 uuid 打开指定场景（默认先保存当前场景再切换，saveCurrent=false 可跳过保存）。' +
        '预制体编辑模式下会先报错拒绝（save-scene 对预制体文档无效、切换可能弹「是否保存」对话框），' +
        '确认包裹场景干净可传 assumeClean=true，此时跳过保存与 load-empty-scene 直接切换',
    params: {
        url: '场景资产 db:// 路径或 uuid，如 db://assets/lobby.scene',
        saveCurrent: '切换前是否保存当前场景，默认 true',
        assumeClean: '当前处于预制体编辑模式时是否跳过安全检查继续切换（仅限确认预制体无未保存修改），默认 false',
        timeout: 'assumeClean 切换路径（open-asset 通道）的轮询超时毫秒，默认 30000',
    },
    schema: {
        type: 'object',
        properties: {
            url: { type: 'string', description: '场景资产 db:// 路径或 uuid' },
            saveCurrent: { type: 'boolean', description: '默认 true' },
            assumeClean: { type: 'boolean', description: '预制体编辑模式下跳过安全检查，默认 false' },
            timeout: { type: 'integer', description: '预制体模式切换轮询超时毫秒，默认 30000' },
        },
        required: ['url'],
        additionalProperties: false,
    },
    async run(params) {
        const url = pickString(params, 'url', '').trim();
        if (!url)
            throw new Error('必须指定 url（db:// 路径或 uuid）');
        let uuid = url;
        if (url.startsWith('db://')) {
            const assets = await Editor.Message.request(ASSET_DB, 'query-assets', { pattern: url });
            const hit = (assets || []).find((a) => a.url === url) || (assets || [])[0];
            if (!hit || !hit.uuid)
                throw new Error(`找不到场景资产: ${url}`);
            uuid = String(hit.uuid);
        }
        const mode = await detectPrefabMode();
        const fromPrefab = mode.inPrefabMode;
        if (fromPrefab && (params === null || params === void 0 ? void 0 : params.assumeClean) !== true) {
            throw prefabModeBlockedError(mode.prefabName, `打开场景 ${url}`);
        }
        const saveCurrent = (params === null || params === void 0 ? void 0 : params.saveCurrent) === false ? false : true;
        if (saveCurrent && !fromPrefab) {
            try {
                await Editor.Message.request(SCENE, 'save-scene');
            }
            catch (e) {
                // 保存失败不阻断切换
            }
        }
        if (fromPrefab) {
            // 实测（2026-10）：预制体模式下 open-scene 对「已加载的场景 uuid」（背后的场景页签）会被忽略，
            // 对未加载的场景可以正常切换；close-scene 在该模式下无效、不要用。
            // query-current-scene 在该模式下是盲的（返回包裹场景 uuid），所以先用 detectPrefabMode 判断是否脱离
            try {
                await Editor.Message.request(SCENE, 'open-scene', uuid);
            }
            catch (e) {
                // 可能静默被忽略，交给轮询判断
            }
            const deadline = Date.now() + (pickNumber(params, 'timeout', 30000) || 30000);
            let exited = false;
            while (Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 300));
                const now = await detectPrefabMode();
                if (!now.inPrefabMode) {
                    exited = true;
                    break;
                }
            }
            if (!exited) {
                return {
                    opened: false,
                    sceneUuid: uuid,
                    fromPrefabMode: true,
                    hint: 'open-scene 未生效：目标场景可能正是预制体背后的场景页签（已加载的 uuid 会被忽略）。先随便打开另一个未加载的场景脱离预制体模式，再切回目标场景',
                };
            }
            let current = '';
            const confirmDeadline = Date.now() + 10000;
            while (Date.now() < confirmDeadline) {
                try {
                    const st = await Editor.Message.request(SCENE, 'query-current-scene');
                    current = typeof st === 'string' ? st : (st && st.uuid) || '';
                }
                catch (e) {
                    current = '';
                }
                if (current === uuid)
                    break;
                await new Promise((resolve) => setTimeout(resolve, 300));
            }
            const result = { opened: current === uuid, sceneUuid: uuid, fromPrefabMode: true, currentScene: current || null };
            if (!result.opened) {
                result.hint = '已脱离预制体模式，但目标场景切换未确认（可重试 scene.open）';
            }
            return result;
        }
        // open-scene 可能复用内存里的脏场景（对已加载 uuid 会被忽略）：先切空场景强制干净重载
        await Editor.Message.request(SCENE, 'load-empty-scene');
        const opened = await Editor.Message.request(SCENE, 'open-scene', uuid);
        return { opened, sceneUuid: uuid };
    },
};
const sceneClose = {
    name: 'scene.close',
    title: '关闭当前场景',
    description: '关闭当前场景文档（scene/close-scene）。核心用途：外部直改过 .scene 文件后强制重开——' +
        '场景文档切走后仍驻留内存（页签缓存），scene.open 对已加载文档只会激活不会重新解析文件，' +
        '所以「激活目标场景 → scene.close 驱逐 → 改文件 → asset.import 刷新 → scene.open」才能让外部修改生效。' +
        '有未保存改动时关闭会弹「是否保存」对话框且无法自动处理，本操作先查 query-dirty，脏则直接拒绝' +
        '（先 scene.save，或确认可丢弃时传 force=true）。预制体编辑模式下 close-scene 无效，直接拒绝。',
    params: {
        force: '有未保存改动时是否仍尝试关闭（可能弹保存对话框阻塞），默认 false',
    },
    schema: {
        type: 'object',
        properties: {
            force: { type: 'boolean', description: '默认 false' },
        },
        additionalProperties: false,
    },
    async run(params) {
        const mode = await detectPrefabMode();
        if (mode.inPrefabMode)
            throw prefabModeBlockedError(mode.prefabName, '关闭场景文档');
        let dirty = false;
        try {
            dirty = dumpValue(await Editor.Message.request(SCENE, 'query-dirty'), false) === true;
        }
        catch (e) {
            // query-dirty 不可用时按不脏处理（close-scene 自身对脏场景的行为交由编辑器）
        }
        if (dirty && (params === null || params === void 0 ? void 0 : params.force) !== true) {
            throw new Error('当前场景有未保存改动，关闭会弹「是否保存」对话框。请先 scene.save；确认可丢弃时传 force=true。');
        }
        const closed = dumpValue(await Editor.Message.request(SCENE, 'close-scene'), false);
        let current = '';
        try {
            current = dumpValue(await Editor.Message.request(SCENE, 'query-current-scene'), '') || '';
        }
        catch (e) {
            // 关闭后可能没有活动文档，query 失败属正常
        }
        return { closed, currentScene: current || null };
    },
};
const projectSetDesignResolution = {
    name: 'project.setDesignResolution',
    title: '设置项目设计分辨率',
    description: '设置项目设计分辨率（等价于 项目设置→项目 面板：Editor.Profile.setProject 持久化到 settings/v2/packages/project.json，' +
        '再发 project/change-design-resolution，scene 扩展监听该广播刷新画布）。' +
        'width/height 必填（1~8192 整数），fitWidth/fitHeight 缺省沿用当前值；返回回读值与落盘校验结果。',
    params: {
        width: '设计分辨率宽，如 720',
        height: '设计分辨率高，如 1280',
        fitWidth: '可选。是否适配宽度，缺省沿用当前值',
        fitHeight: '可选。是否适配高度，缺省沿用当前值',
    },
    schema: {
        type: 'object',
        properties: {
            width: { type: 'integer', minimum: 1, maximum: 8192, description: '设计分辨率宽，如 720' },
            height: { type: 'integer', minimum: 1, maximum: 8192, description: '设计分辨率高，如 1280' },
            fitWidth: { type: 'boolean', description: '可选。是否适配宽度，缺省沿用当前值' },
            fitHeight: { type: 'boolean', description: '可选。是否适配高度，缺省沿用当前值' },
        },
        required: ['width', 'height'],
        additionalProperties: false,
    },
    async run(params) {
        var _a, _b;
        const width = Math.round(pickNumber(params, 'width', 0));
        const height = Math.round(pickNumber(params, 'height', 0));
        if (!(width >= 1 && width <= 8192) || !(height >= 1 && height <= 8192)) {
            throw new Error(`width/height 必须是 1~8192 的整数，收到: ${JSON.stringify(params === null || params === void 0 ? void 0 : params.width)} x ${JSON.stringify(params === null || params === void 0 ? void 0 : params.height)}`);
        }
        // 当前值：官方 query-design-resolution 消息优先，取不到退回 Profile
        let current = null;
        try {
            current = await Editor.Message.request('project', 'query-design-resolution');
        }
        catch (e) {
            current = null;
        }
        if (!current || typeof current !== 'object') {
            current = await Editor.Profile.getProject('project', 'general.designResolution');
        }
        const before = {
            width: Math.round(Number(current === null || current === void 0 ? void 0 : current.width)) || 0,
            height: Math.round(Number(current === null || current === void 0 ? void 0 : current.height)) || 0,
            fitWidth: (current === null || current === void 0 ? void 0 : current.fitWidth) === true,
            fitHeight: (current === null || current === void 0 ? void 0 : current.fitHeight) === true,
        };
        const resolution = {
            width,
            height,
            fitWidth: typeof (params === null || params === void 0 ? void 0 : params.fitWidth) === 'boolean' ? params.fitWidth : before.fitWidth,
            fitHeight: typeof (params === null || params === void 0 ? void 0 : params.fitHeight) === 'boolean' ? params.fitHeight : before.fitHeight,
        };
        // 持久化（settings/v2/packages/project.json），官方 Profile API
        await Editor.Profile.setProject('project', 'general.designResolution', resolution);
        // 应用：与设置面板同一条消息，scene 扩展监听后刷新画布
        await Editor.Message.request('project', 'change-design-resolution', resolution);
        // 回读验证
        let queried = null;
        try {
            queried = await Editor.Message.request('project', 'query-design-resolution');
        }
        catch (e) {
            queried = null;
        }
        // 落盘校验（Profile 异步写盘，稍等再读，best effort）
        await sleep(500);
        let file = null;
        try {
            const raw = JSON.parse(await (0, promises_1.readFile)((0, path_1.join)(projectRoot(), 'settings', 'v2', 'packages', 'project.json'), 'utf8'));
            file = (_b = (_a = raw === null || raw === void 0 ? void 0 : raw.general) === null || _a === void 0 ? void 0 : _a.designResolution) !== null && _b !== void 0 ? _b : null;
        }
        catch (e) {
            file = null;
        }
        const persisted = !!(file &&
            Number(file.width) === width &&
            Number(file.height) === height &&
            file.fitWidth === resolution.fitWidth &&
            file.fitHeight === resolution.fitHeight);
        return { before, applied: resolution, queried, file, persisted };
    },
};
const nodeCreateComponentMsg = {
    name: 'node.createComponentMsg',
    title: '挂载组件（消息通道直通）',
    description: '直接走 scene/create-component 消息挂组件，支持自定义脚本 cid（不进引擎通道）',
    params: {
        node: '节点 uuid',
        component: '组件 cid 或类名（可以是用户脚本 cid）',
    },
    schema: {
        type: 'object',
        properties: {
            node: { type: 'string', description: '节点 uuid' },
            component: { type: 'string', description: '组件 cid 或类名' },
        },
        required: ['node', 'component'],
        additionalProperties: false,
    },
    async run(params) {
        const node = pickString(params, 'node', '').trim();
        const component = pickString(params, 'component', '').trim();
        if (!node || !component)
            throw new Error('需要 node 与 component');
        // 幂等：已有同类型组件直接返回，不重复触发 create-component（否则编辑器会打印警告）
        const compsBefore = await queryNodeComponents(node);
        const candidates = await resolveComponentCandidates(component);
        const existing = matchExistingComponent(compsBefore, candidates);
        if (existing) {
            return {
                node,
                component,
                alreadyExists: true,
                existing: { uuid: existing.uuid, type: existing.type, name: existing.name },
                components: compsBefore,
            };
        }
        await Editor.Message.request(SCENE, 'create-component', { uuid: node, component });
        const comps = await queryNodeComponents(node);
        return { node, component, components: comps };
    },
};
// ---------------------------------------------------------------- 通用批量
/**
 * 把参数里的 "$<i>.<a.b.c>" 模板替换成第 i 项执行结果里的对应值（支持对象/数组内嵌套）。
 * 两种路径写法等价：
 *   "$0.data.uuid" —— 从 results[i] 起写全（与文档示例、结果 JSON 的字面结构一致）；
 *   "$0.uuid"      —— 相对 results[i].data 的短写法。
 * 路径段支持数组下标（如 "$0.nodes[1].uuid"，对应 node.create 返回的结构化子树）。
 */
function resolveResultRefs(value, results) {
    if (typeof value === 'string') {
        if (!/^\$\d+(?:$|(?:\.|\[)\S*$)/.test(value))
            return value;
        const ref = /^\$(\d+)((?:\.\w+|\[\d+\])*)$/.exec(value);
        if (!ref)
            throw new Error(`无效的批处理引用：${value}`);
        const item = results[Number(ref[1])];
        if (!item || !item.ok)
            throw new Error(`引用 ${value} 失败：第 ${ref[1]} 项尚未成功执行`);
        const keys = ref[2].match(/\w+/g) || [];
        if (keys[0] === 'data')
            keys.shift();
        let current = item.data;
        for (const key of keys) {
            if (current === null || typeof current !== 'object' || !Object.prototype.hasOwnProperty.call(current, key)) {
                throw new Error(`引用 ${value} 失败：结果路径不存在（${key}）`);
            }
            current = current[key];
        }
        if (current === undefined)
            throw new Error(`引用 ${value} 失败：结果没有值`);
        return current;
    }
    if (Array.isArray(value))
        return value.map((v) => resolveResultRefs(v, results));
    if (value && typeof value === 'object') {
        const out = Object.create(null);
        for (const key of Object.keys(value))
            out[key] = resolveResultRefs(value[key], results);
        return out;
    }
    return value;
}
const batchRun = {
    name: 'batch.run',
    title: '批量执行操作',
    description: '按顺序执行一组操作，把 N 次往返合并为一次调用。' +
        '默认遇错停止并报告 failedIndices；dryRun 只做预检，operationId 用于装配请求的安全重试。' +
        'rollbackOnError 仅支持可核验的普通节点属性。默认不回滚，禁止嵌套。' +
        '参数值支持引用前项结果：形如 "$0.data.uuid" 的字符串会替换成第 0 项 results[0].data.uuid 的值，' +
        '也可用等价短写 "$0.uuid"（路径相对 results[i].data 解析）；可嵌套在对象/数组里' +
        '（例如 node.create 之后 node.move 传 {"uuid":"$0.data.uuid"}）；路径段支持数组下标（"$0.nodes[1].uuid" 直达模板子节点）。' +
        '注意："$N" 引用仅在同一次调用内有效，跨批必须先取回真实 uuid 再引用。' +
        'node.bindProperty 的 bindings 批量为多条逐条提交、全部生效。',
    params: {
        items: '操作数组，每项形如 {"op":"node.move","params":{...}}；params 里可用 "$<i>.<路径>" 引用第 i 项结果（仅限本批）',
        stopOnError: '遇错是否中止后续操作，默认 true',
        dryRun: '只预检，动态引用标记为执行时核对',
        operationId: '稳定批次标识，限可重试节点操作',
        rollbackOnError: '限可验证普通节点属性，失败时反向检查并恢复本次写入',
    },
    schema: {
        type: 'object',
        properties: {
            items: {
                type: 'array',
                description: '操作数组',
                items: {
                    type: 'object',
                    properties: {
                        op: { type: 'string', description: '操作名，如 node.create' },
                        params: { type: 'object', description: '该操作的参数，可用 "$i.path" 引用前项结果' },
                    },
                    required: ['op'],
                    additionalProperties: false,
                },
            },
            stopOnError: { type: 'boolean', description: '遇错是否中止，默认 true' },
            dryRun: { type: 'boolean' }, operationId: { type: 'string', minLength: 1, maxLength: 100 }, rollbackOnError: { type: 'boolean' },
        },
        required: ['items'],
        additionalProperties: false,
    },
    async run(params) {
        const items = Array.isArray(params === null || params === void 0 ? void 0 : params.items) ? params.items : [];
        if (!items.length)
            throw new Error('items 为空');
        if (params.stopOnError !== undefined && typeof params.stopOnError !== 'boolean') {
            throw new Error('stopOnError 必须为布尔值');
        }
        const stopOnError = params.stopOnError !== false;
        const checkStep = params[batchPolicy];
        const managed = params.operationId !== undefined;
        if (params.rollbackOnError && (managed || items.some(item => (0, batch_safety_1.mutates)(String((item === null || item === void 0 ? void 0 : item.op) || '')) && !['node.move', 'node.setProperty'].includes(item === null || item === void 0 ? void 0 : item.op))))
            throw new Error('rollbackOnError 仅适用于未启用 operationId 的普通节点属性批次');
        if (params.dryRun || managed || params.rollbackOnError) {
            const report = await (0, batch_safety_1.preflight)(items, registryMap, managed, async (name, p) => {
                if (name === 'node.create' && (p.builtin || p.prefab))
                    await resolvePrefabAsset(p.builtin || '', p.prefab || '');
                if (name === 'node.bindProperty')
                    await nodeBindProperty.run(Object.assign(Object.assign({}, p), { [inspectOnly]: true }));
            });
            if (params.dryRun)
                return report;
        }
        const execute = async (enter, done) => {
            var _a, _b, _c, _d;
            const snapshots = [];
            const results = [];
            const failedIndices = [];
            let aborted = false;
            for (let index = 0; index < items.length; index++) {
                const item = items[index];
                const op = item && typeof item.op === 'string' ? item.op.trim() : '';
                const start = Date.now();
                try {
                    if (!op)
                        throw new Error('缺少 op');
                    if (op === 'batch.run')
                        throw new Error('batch.run 不允许嵌套');
                    checkStep === null || checkStep === void 0 ? void 0 : checkStep(op, index);
                    const unknown = Object.keys(item).find((key) => key !== 'op' && key !== 'params');
                    if (unknown !== undefined)
                        throw new Error(`批处理项不识别字段 ${unknown}，请使用 op 和 params`);
                    const itemParams = item.params === undefined ? {} : resolveResultRefs(item.params, results);
                    const repeated = enter ? await enter(index, op, itemParams) : false;
                    const prop = op === 'node.move' ? { uuid: itemParams.uuid, path: 'position', value: {
                            x: pickNumber(itemParams, 'x'), y: pickNumber(itemParams, 'y'), z: pickNumber(itemParams, 'z')
                        } } : op === 'node.setProperty' ? itemParams : null;
                    let data;
                    if (repeated && prop) {
                        await (0, batch_safety_1.checkedProperty)(prop);
                        data = op === 'node.move' ? { uuid: prop.uuid, path: 'position', position: prop.value } : { uuid: prop.uuid, path: prop.path, dump: prop.dump || { value: prop.value } };
                        data.applied = false;
                        data.verified = true;
                        data.reused = true;
                    }
                    else {
                        if (repeated) {
                            if (op === 'node.reparent') {
                                const p = await (0, scene_checks_1.reparentPlan)(await Editor.Message.request(SCENE, 'query-node-tree'), itemParams);
                                if (p.previousParent !== p.parent)
                                    throw new Error('节点已被重新挂载，拒绝重放');
                                itemParams.dryRun = true;
                            }
                            itemParams[retryOnly] = true;
                        }
                        if (params.rollbackOnError && prop) {
                            if (!['position', 'scale', 'eulerAngles', 'rotation', 'active', 'name', 'layer'].includes(prop.path))
                                throw new Error('仅可恢复节点位置、缩放、角度、活动状态、名称、层级掩码');
                            const document = (0, assembly_1.unwrap)((_a = (await Editor.Message.request(SCENE, 'query-node-tree'))) === null || _a === void 0 ? void 0 : _a.uuid);
                            const read = prop.path === 'rotation' ? Object.assign(Object.assign({}, prop), { path: 'eulerAngles' }) : prop;
                            const value = await (0, batch_safety_1.snapshotProperty)(read);
                            snapshots.push({ index, param: prop, value, document });
                        }
                        // Journal checks / rollback snapshots may have yielded to a preset change.
                        checkStep === null || checkStep === void 0 ? void 0 : checkStep(op, index);
                        data = await runOperation(op, itemParams);
                        if (prop && (params.rollbackOnError || managed))
                            await (0, batch_safety_1.checkedProperty)(prop);
                    }
                    if (done)
                        await done(index);
                    results.push({ index, op, ok: true, data, cost: Date.now() - start });
                }
                catch (e) {
                    failedIndices.push(index);
                    results.push({
                        index, op, ok: false,
                        error: e instanceof Error ? e.message : String(e),
                        data: e === null || e === void 0 ? void 0 : e.data,
                        cost: Date.now() - start,
                    });
                    if (stopOnError || ((_b = e === null || e === void 0 ? void 0 : e.data) === null || _b === void 0 ? void 0 : _b.code) === 'TOOL_NOT_ENABLED') {
                        aborted = true;
                        break;
                    }
                }
            }
            const recovered = [], unrecovered = [];
            if (failedIndices.length && params.rollbackOnError) {
                for (const { index, param, value, document } of snapshots.reverse()) {
                    try {
                        if (document !== (0, assembly_1.unwrap)((_c = (await Editor.Message.request(SCENE, 'query-node-tree'))) === null || _c === void 0 ? void 0 : _c.uuid))
                            throw new Error('文档已切换');
                        await (0, batch_safety_1.checkedProperty)(param);
                        const restore = { uuid: param.uuid, path: param.path, value, type: param.type || ((_d = param.dump) === null || _d === void 0 ? void 0 : _d.type), verify: true };
                        await runOperation('node.setProperty', restore);
                        recovered.push(index);
                    }
                    catch (err) {
                        unrecovered.push({ index, reason: String(err) });
                    }
                }
            }
            const summary = {
                total: items.length,
                ok: results.length - failedIndices.length,
                failed: failedIndices.length,
                failedIndices, aborted, results,
                notExecuted: items.slice(results.length).map((_, i) => results.length + i),
                completed: results.filter(r => r.ok).map(r => r.index),
                recovered, unrecovered, operationId: params.operationId,
            };
            if (failedIndices.length) {
                throw Object.assign(new Error(`批处理失败，失败项索引：${failedIndices.join(', ')}`), { data: summary });
            }
            return summary;
        };
        return managed ? (0, batch_safety_1.managedBatch)(params.operationId, items, execute) : execute();
    },
};
// ---------------------------------------------------------------- MCP 服务器自管理
const mcpStatus = {
    name: 'mcp.status',
    title: 'MCP 服务器状态',
    description: '查询 mcp-server 子进程运行状态：端口、pid、是否本编辑器启动、HTTP 探活结果',
    params: {},
    schema: { type: 'object', properties: {}, additionalProperties: false },
    async run() {
        return await (0, mcp_process_1.mcpServerStatus)();
    },
};
const mcpRestart = {
    name: 'mcp.restart',
    title: '重启 MCP 服务器',
    description: '重启本编辑器管理的 mcp-server。显式 reloadExtension=true 在场景干净时重载本项目插件并恢复原托管端口，已有会话需重新连接。',
    params: {
        reloadExtension: '可选，仅升级本项目插件后使用，默认 false',
        port: '可选。监听端口，默认沿用当前端口（无运行实例时用上次端口，再退回 3002）',
    },
    schema: {
        type: 'object',
        properties: {
            port: { type: 'number', description: '监听端口，默认沿用当前端口' },
            reloadExtension: { type: 'boolean' },
        },
        additionalProperties: false,
    },
    async run(params) {
        if (params.reloadExtension === true)
            return (0, reload_1.scheduleReload)();
        const before = await (0, mcp_process_1.mcpServerStatus)();
        const port = pickNumber(params, 'port', 0) || before.port || before.lastPort || 3002;
        if (before.running && !before.owned) {
            throw new Error(`端口 ${port} 上的 MCP Server（pid ${before.pid}）不是本编辑器启动的，无法代为重启；` +
                '请先在终端结束该进程，或换端口启动新实例。');
        }
        if (before.running && before.owned) {
            await (0, mcp_process_1.stopMcpServer)();
        }
        const state = await (0, mcp_process_1.startMcpServer)(port);
        if (!state.running) {
            throw new Error(`重启后 mcp-server 未运行，最近输出：${state.recentOutput.slice(-5).join(' | ') || '无'}`);
        }
        return Object.assign(Object.assign({}, state), { restarted: true, previousPid: before.pid });
    },
};
// ---------------------------------------------------------------- 注册表
const registry = [
    ...preview_ops_1.previewOps,
    ...build_ops_1.buildOps,
    editorInfo,
    sceneStatus,
    sceneTree,
    nodeCreate,
    nodeDelete,
    nodeMove,
    nodeMoveEngine,
    nodeSetProperty,
    nodeSetPropertyEngine,
    nodeBindProperty,
    nodeCreatePrefab,
    prefabOpen,
    sceneSave,
    assetList,
    assetDelete,
    assetImport,
    inspection_1.assetInspect,
    inspection_1.prefabInspect,
    scene_checks_1.sceneValidate,
    scene_checks_1.nodeReparent,
    batchRun,
    mcpStatus,
    mcpRestart,
    sceneScriptInfo,
    sceneScriptDemo,
    ...three_ops_1.threeOps,
    three_ops_1.sceneCapture3D,
    sceneReopen,
    sceneCreate,
    sceneOpen,
    sceneClose,
    projectSetDesignResolution,
    nodeCreateComponentMsg,
    scriptCreate,
    scriptList,
    nodeAddComponent,
    nodeRemoveComponent,
    nodeListComponents,
    nodeDebug,
];
(0, creator388_1.protectOperations)(registry);
const registryMap = Object.create(null);
for (const operation of registry) {
    registryMap[operation.name] = operation;
}
/** 列出所有操作（MCP tools/list 的数据源） */
function listOperations() {
    return registry.map((operation) => ({
        name: operation.name,
        title: operation.title,
        description: operation.description,
        params: operation.params,
        schema: operation.schema,
    }));
}
/** 按名字执行一个操作 */
async function runOperation(name, params = {}, checkStep) {
    var _a;
    const operation = registryMap[name];
    if (!operation) {
        const known = registry.map((item) => item.name).join(', ');
        throw new Error(`未知操作: ${name}；可用操作: ${known}`);
    }
    if (!params || typeof params !== 'object' || Array.isArray(params)) {
        throw new Error(`${name} 的 params 必须为对象`);
    }
    const { properties, additionalProperties, required } = operation.schema;
    if (additionalProperties === false) {
        const unknown = Object.keys(params).find((key) => !Object.prototype.hasOwnProperty.call(properties, key));
        if (unknown !== undefined)
            throw new Error(`${name} 不识别参数 ${unknown}；可用参数：${Object.keys(properties).join(', ')}`);
    }
    for (const key of required || []) {
        if (!Object.prototype.hasOwnProperty.call(params, key))
            throw new Error(`${name} 缺少必填参数 ${key}`);
    }
    // 显式传入的无效目标不能回退到选区或场景根。
    for (const key of ['uuid', 'node', 'parent']) {
        if (((_a = properties[key]) === null || _a === void 0 ? void 0 : _a.type) === 'string' && key in params && typeof params[key] !== 'string') {
            throw new Error(`${name} 的目标参数 ${key} 必须是字符串`);
        }
    }
    if (name === 'batch.run' && checkStep)
        return operation.run(Object.assign(Object.assign({}, params), { [batchPolicy]: checkStep }));
    return operation.run(params);
}
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoib3BlcmF0aW9ucy5qcyIsInNvdXJjZVJvb3QiOiIiLCJzb3VyY2VzIjpbIi4uL3NvdXJjZS9vcGVyYXRpb25zLnRzIl0sIm5hbWVzIjpbXSwibWFwcGluZ3MiOiI7Ozs7O0FBazNGQSx3Q0FRQztBQUdELG9DQTJCQztBQXg1RkQsYUFBYTtBQUNiLG1FQUEwQztBQUMxQywwQ0FBOEU7QUFDOUUsK0JBQWlFO0FBRWpFLGlEQUF1RztBQUN2Ryw2Q0FBbUc7QUFDbkcsaURBQStGO0FBQy9GLDZDQUEwQztBQUMxQyw2Q0FBaUQ7QUFDakQscUNBQTBDO0FBQzFDLDJDQUF1RDtBQUN2RCwrQ0FBMkM7QUFDM0MsMkNBQXVDO0FBQ3ZDLHlDQUFpSDtBQUNqSCx1REFBeUY7QUFDekYsK0NBQStFO0FBRS9FOzs7Ozs7Ozs7Ozs7OztHQWNHO0FBRUgsTUFBTSxLQUFLLEdBQUcsT0FBTyxDQUFDO0FBQ3RCLE1BQU0sUUFBUSxHQUFHLFVBQVUsQ0FBQztBQUM1QixNQUFNLFNBQVMsR0FBQyxNQUFNLENBQUMsNEJBQTRCLENBQUMsQ0FBQztBQUNyRCxNQUFNLFdBQVcsR0FBQyxNQUFNLENBQUMsaUJBQWlCLENBQUMsQ0FBQztBQUM1QyxvRkFBb0Y7QUFDcEYsTUFBTSxXQUFXLEdBQUcsTUFBTSxDQUFDLGNBQWMsQ0FBQyxDQUFDO0FBaUIzQyx3RUFBd0U7QUFFeEUsNkNBQTZDO0FBQzdDLFNBQVMsU0FBUyxDQUFVLElBQVMsRUFBRSxRQUFXO0lBQzlDLElBQUksSUFBSSxLQUFLLElBQUksSUFBSSxJQUFJLEtBQUssU0FBUztRQUFFLE9BQU8sUUFBUSxDQUFDO0lBQ3pELElBQUksT0FBTyxJQUFJLEtBQUssUUFBUSxJQUFJLE9BQU8sSUFBSSxJQUFJLEVBQUUsQ0FBQztRQUM5QyxPQUFRLElBQXFCLENBQUMsS0FBSyxDQUFDO0lBQ3hDLENBQUM7SUFDRCxPQUFPLElBQVMsQ0FBQztBQUNyQixDQUFDO0FBRUQsU0FBUyxVQUFVLENBQUMsTUFBVyxFQUFFLEdBQVcsRUFBRSxRQUFRLEdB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Q0QsaUJBQWlCO0lBQ2pCLE1BQU0sS0FBSyxHQUFHLElBQUksQ0FBQyxJQUFJLENBQUMsQ0FBQyxJQUFTLEVBQUUsRUFBRSxDQUFDLElBQUksSUFBSSxJQUFJLENBQUMsR0FBRyxLQUFLLEdBQUcsQ0FBQyxDQUFDO0lBQ2pFLElBQUksS0FBSyxJQUFJLEtBQUssQ0FBQyxJQUFJO1FBQUUsVUFBVSxDQUFDLElBQUksQ0FBQyxNQUFNLENBQUMsS0FBSyxDQUFDLElBQUksQ0FBQyxDQUFDLENBQUM7SUFDN0QsWUFBWTtJQUNaLE1BQU0sTUFBTSxHQUFHLElBQUksQ0FBQyxJQUFJLENBQUMsQ0FBQyxJQUFTLEVBQUUsRUFBRSxDQUFDLElBQUksSUFBSSxJQUFJLENBQUMsSUFBSSxLQUFLLEdBQUcsQ0FBQyxDQUFDO0lBQ25FLElBQUksTUFBTSxFQUFFLENBQUM7UUFDVCxJQUFJLE1BQU0sQ0FBQyxJQUFJO1lBQUUsVUFBVSxDQUFDLElBQUksQ0FBQyxNQUFNLENBQUMsTUFBTSxDQUFDLElBQUksQ0FBQyxDQUFDLENBQUM7UUFDdEQsSUFBSSxNQUFNLENBQUMsR0FBRztZQUFFLFVBQVUsQ0FBQyxJQUFJLENBQUMsTUFBTSxDQUFDLE1BQU0sQ0FBQyxHQUFHLENBQUMsQ0FBQyxDQUFDO0lBQ3hELENBQUM7SUFFRCxJQUFJLEdBQUcsQ0FBQyxVQUFVLENBQUMsS0FBSyxDQUFDO1FBQUUsVUFBVSxDQUFDLElBQUksQ0FBQyxHQUFHLENBQUMsS0FBSyxDQUFDLENBQUMsQ0FBQyxDQUFDLENBQUM7U0FDcEQsSUFBSSxDQUFDLEdBQUcsQ0FBQyxRQUFRLENBQUMsR0FBRyxDQUFDO1FBQUUsVUFBVSxDQUFDLElBQUksQ0FBQyxNQUFNLEdBQUcsRUFBRSxDQUFDLENBQUM7SUFFMUQsT0FBTyxLQUFLLENBQUMsSUFBSSxDQUFDLElBQUksR0FBRyxDQUFDLFVBQVUsQ0FBQyxNQUFNLENBQUMsT0FBTyxDQUFDLENBQUMsQ0FBQyxDQUFDO0FBQzNELENBQUM7QUFFRDs7OztHQUlHO0FBQ0gsU0FBUyxzQkFBc0IsQ0FBQyxLQUFZLEVBQUUsVUFBb0I7SUFDOUQsSUFBSSxDQUFDLEtBQUssSUFBSSxDQUFDLEtBQUssQ0FBQyxNQUFNLElBQUksQ0FBQyxVQUFVLElBQUksQ0FBQyxVQUFVLENBQUMsTUFBTTtRQUFFLE9BQU8sSUFBSSxDQUFDO0lBQzlFLE1BQU0sT0FBTyxHQUFHLEtBQUssQ0FBQyxNQUFNLENBQUMsQ0FBQyxJQUFTLEVBQUUsRUFBRTtRQUNuQyxNQUFNLElBQUksR0FBRyxNQUFNLENBQUMsQ0FBQSxJQUFJLGFBQUosSUFBSSx1QkFBSixJQUFJLENBQUUsSUFBSSxLQUFJLEVBQUUsQ0FBQyxDQUFDO1FBQ3RDLE1BQU0sSUFBSSxHQUFHLE1BQU0sQ0FBQyxDQUFBLElBQUksYUFBSixJQUFJLHVCQUFKLElBQUksQ0FBRSxJQUFJLEtBQUksRUFBRSxDQUFDLENBQUM7UUFDdEMsTUFBTSxJQUFJLEdBQUcsTUFBTSxDQUFDLENBQUEsSUFBSSxhQUFKLElBQUksdUJBQUosSUFBSSxDQUFFLElBQUksS0FBSSxFQUFFLENBQUMsQ0FBQztRQUN0QyxPQUFPLFVBQVUsQ0FBQyxJQUFJLENBQUMsQ0FBQyxDQUFDLEVBQUUsRUFBRSxDQUFDLENBQUMsS0FBSyxJQUFJLElBQUksQ0FBQyxLQUFLLElBQUksSUFBSSxDQUFDLEtBQUssSUFBSSxDQUFDLENBQUM7SUFDMUUsQ0FBQyxDQUFDLENBQUM7SUFDUCxJQUFHLE9BQU8sQ0FBQyxNQUFNLEdBQUMsQ0FBQztRQUFDLE1BQU0sTUFBTSxDQUFDLE1BQU0sQ0FBQyxJQUFJLEtBQUssQ0FBQyxxQkFBcUIsQ0FBQyxFQUFDLEVBQUMsSUFBSSxFQUFDLEVBQUMsVUFBVSxFQUFDLE9BQU8sRUFBQyxFQUFDLENBQUMsQ0FBQztJQUN0RyxPQUFPLE9BQU8sQ0FBQyxDQUFDLENBQUMsSUFBSSxJQUFJLENBQUM7QUFDOUIsQ0FBQztBQUVELHFDQUFxQztBQUNyQyxTQUFTLGNBQWMsQ0FBQyxJQUFTLEVBQUUsS0FBSyxHQUFHLENBQUM7O0lBQ3hDLElBQUksQ0FBQyxJQUFJO1FBQUUsT0FBTyxFQUFFLENBQUM7SUFDckIsTUFBTSxJQUFJLEdBQUcsU0FBUyxDQUFTLElBQUksQ0FBQyxJQUFJLEVBQUUsT0FBTyxDQUFDLENBQUM7SUFDbkQsTUFBTSxJQUFJLEdBQUcsU0FBUyxDQUFTLElBQUksQ0FBQyxJQUFJLEVBQUUsRUFBRSxDQUFDLENBQUM7SUFDOUMsTUFBTSxNQUFNLEdBQUcsU0FBUyxDQUFVLElBQUksQ0FBQyxNQUFNLEVBQUUsSUFBSSxDQUFDLENBQUM7SUFDckQsTUFBTSxLQUFLLEdBQWEsa0JBQWtCLENBQUMsSUFBSSxDQUFDLENBQUMsR0FBRyxDQUFDLENBQUMsSUFBUyxFQUFFLEVBQUUsQ0FBQyxJQUFJLENBQUMsSUFBSSxJQUFJLElBQUksQ0FBQyxJQUFJLENBQUMsQ0FBQyxNQUFNLENBQUMsT0FBTyxDQUFDLENBQUM7SUFFNUcsTUFBTSxNQUFNLEdBQUcsSUFBSSxDQUFDLE1BQU0sQ0FBQyxLQUFLLENBQUMsQ0FBQztJQUNsQyxJQUFJLElBQUksR0FBRyxHQUFHLE1BQU0sS0FBSyxJQUFJLEdBQUcsTUFBTSxDQUFDLENBQUMsQ0FBQyxFQUFFLENBQUMsQ0FBQyxDQUFDLGFBQWEsRUFBRSxDQUFDO0lBQzlELElBQUksSUFBSTtRQUFFLElBQUksSUFBSSxNQUFNLElBQUksR0FBRyxDQUFDO0lBQ2hDLElBQUksS0FBSyxDQUFDLE1BQU07UUFBRSxJQUFJLElBQUksTUFBTSxLQUFLLENBQUMsSUFBSSxDQUFDLElBQUksQ0FBQyxHQUFHLENBQUM7SUFDcEQsTUFBTSxRQUFRLEdBQUcsU0FBUyxDQUFNLElBQUksQ0FBQyxRQUFRLEVBQUUsSUFBSSxDQUFDLENBQUM7SUFDckQsSUFBSSxRQUFRLElBQUksT0FBTyxRQUFRLEtBQUssUUFBUSxFQUFFLENBQUM7UUFDM0MsSUFBSSxJQUFJLE1BQU0sTUFBQSxRQUFRLENBQUMsQ0FBQyxtQ0FBSSxDQUFDLEtBQUssTUFBQSxRQUFRLENBQUMsQ0FBQyxtQ0FBSSxDQUFDLEtBQUssTUFBQSxRQUFRLENBQUMsQ0FBQyxtQ0FBSSxDQUFDLEdBQUcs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QUUsQ0FBQyxFQUFFLENBQUM7SUFDN0QsTUFBTSxNQUFNLEdBQUcsR0FBRyxDQUFDLE1BQU0sQ0FBQyxDQUFDLElBQUksRUFBRSxFQUFFLENBQUMsSUFBSSxDQUFDLElBQUksS0FBSyxDQUFDLENBQUMsQ0FBQztJQUNyRCxNQUFNLFFBQVEsR0FBRyxHQUFHLENBQUMsTUFBTSxDQUFDLENBQUMsSUFBSSxFQUFFLEVBQUUsQ0FBQyxJQUFJLENBQUMsSUFBSSxDQUFDLFFBQVEsQ0FBQyxJQUFJLENBQUMsRUFBRSxDQUFDLENBQUMsQ0FBQztJQUNuRSxNQUFNLE1BQU0sR0FBRyxHQUFHLENBQUMsTUFBTSxDQUFDLENBQUMsSUFBSSxFQUFFLEVBQUUsQ0FBQyxJQUFJLENBQUMsSUFBSSxLQUFLLENBQUMsQ0FBQyxDQUFDO0lBQ3JELE1BQU0sSUFBSSxHQUFDLE1BQU0sQ0FBQyxNQUFNLENBQUEsQ0FBQyxDQUFBLE1BQU0sQ0FBQSxDQUFDLENBQUEsUUFBUSxDQUFDLE1BQU0sQ0FBQSxDQUFDLENBQUEsUUFBUSxDQUFBLENBQUMsQ0FBQSxNQUFNLENBQUM7SUFDaEUsSUFBRyxJQUFJLENBQUMsTUFBTSxHQUFDLENBQUM7UUFBRSxNQUFNLE1BQU0sQ0FBQyxNQUFNLENBQUMsSUFBSSxLQUFLLENBQUMsVUFBVSxHQUFDLENBQUMsR0FBQyxXQUFXLENBQUMsRUFBQztZQUN0RSxJQUFJLEVBQUMsRUFBQyxVQUFVLEVBQUMsSUFBSSxDQUFDLEdBQUcsQ0FBQyxDQUFDLEVBQUMsSUFBSSxFQUFDLElBQUksRUFBQyxFQUFDLEVBQUUsQ0FBQSxDQUFDLEVBQUMsSUFBSSxFQUFDLElBQUksRUFBQyxDQUFDLENBQUMsRUFBQztTQUMzRCxDQUFDLENBQUM7SUFDSCxJQUFJLElBQUksQ0FBQyxNQUFNO1FBQUUsT0FBTyxFQUFDLEdBQUcsRUFBQyxJQUFJLENBQUMsQ0FBQyxDQUFDLEVBQUMsR0FBRyxFQUFDLE1BQU0sQ0FBQyxNQUFNLENBQUEsQ0FBQyxDQUFBLE1BQU0sQ0FBQSxDQUFDLENBQUEsUUFBUSxDQUFDLE1BQU0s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L0IsSUFBSSxDQUFDLE1BQU0sQ0FBQyxTQUFTLENBQUMsY0FBYyxDQUFDLElBQUksQ0FBQyxNQUFNLEVBQUUsR0FBRyxDQUFDO1lBQUUsTUFBTSxJQUFJLEtBQUssQ0FBQyxHQUFHLElBQUksV0FBVyxHQUFHLEVBQUUsQ0FBQyxDQUFDO0lBQ3JHLENBQUM7SUFDRCx3QkFBd0I7SUFDeEIsS0FBSyxNQUFNLEdBQUcsSUFBSSxDQUFDLE1BQU0sRUFBRSxNQUFNLEVBQUUsUUFBUSxDQUFDLEVBQUUsQ0FBQztRQUMzQyxJQUFJLENBQUEsTUFBQSxVQUFVLENBQUMsR0FBRyxDQUFDLDBDQUFFLElBQUksTUFBSyxRQUFRLElBQUksR0FBRyxJQUFJLE1BQU0sSUFBSSxPQUFPLE1BQU0sQ0FBQyxHQUFHLENBQUMsS0FBSyxRQUFRLEVBQUUsQ0FBQztZQUN6RixNQUFNLElBQUksS0FBSyxDQUFDLEdBQUcsSUFBSSxVQUFVLEdBQUcsU0FBUyxDQUFDLENBQUM7UUFDbkQsQ0FBQztJQUNMLENBQUM7SUFDRCxJQUFJLElBQUksS0FBSyxXQUFXLElBQUksU0FBUztRQUFFLE9BQU8sU0FBUyxDQUFDLEdBQUcsaUNBQU0sTUFBTSxLQUFFLENBQUMsV0FBVyxDQUFDLEVBQUUsU0FBUyxJQUFHLENBQUM7SUFDckcsT0FBTyxTQUFTLENBQUMsR0FBRyxDQUFDLE1BQU0sQ0FBQyxDQUFDO0FBQ2pDLENBQUMiLCJzb3VyY2VzQ29udGVudCI6WyIvLyBAdHMtaWdub3JlXG5pbXBvcnQgcGFja2FnZUpTT04gZnJvbSAnLi4vcGFja2FnZS5qc29uJztcbmltcG9ydCB7IGNvcHlGaWxlLCBta2RpciwgcmVhZEZpbGUsIHJlYWRkaXIsIHN0YXQsIGxzdGF0IH0gZnJvbSAnZnMvcHJvbWlzZXMnO1xuaW1wb3J0IHsgYmFzZW5hbWUsIGRpcm5hbWUsIGV4dG5hbWUsIGpvaW4sIHJlc29sdmUgfSBmcm9tICdwYXRoJztcbmltcG9ydCB7IEpzb25TY2hlbWEsIE9wZXJhdGlvbkluZm8gfSBmcm9tICcuL3R5cGVzJztcbmltcG9ydCB7IHNjZW5lVmFsaWRhdGUsIG5vZGVSZXBhcmVudCwgZXhwZWN0U2NoZW1hLCBleHBlY3RhdGlvbnMsIHJlcGFyZW50UGxhbiB9IGZyb20gJy4vc2NlbmUtY2hlY2tzJztcbmltcG9ydCB7IGFzc2V0SW5zcGVjdCwgcHJlZmFiSW5zcGVjdCwgaW5zcGVjdEFzc2V0LCBzdWJBc3NldHNPZiwgc2NlbmVNZXRob2QgfSBmcm9tICcuL2luc3BlY3Rpb24nO1xuaW1wb3J0IHttYW5hZ2VkQmF0Y2gscHJlZmxpZ2h0LG11dGF0ZXMsY2hlY2tlZFByb3BlcnR5LHNuYXBzaG90UHJvcGVydHl9IGZyb20gJy4vYmF0Y2gtc2FmZXR5JztcbmltcG9ydCB7IE1BSU5fQlVJTEQgfSBmcm9tICcuL2J1aWxkLWluZm8nO1xuaW1wb3J0IHsgcHJvdGVjdE9wZXJhdGlvbnMgfSBmcm9tICcuL2NyZWF0b3IzODgnO1xuaW1wb3J0IHsgc2NoZWR1bGVSZWxvYWQgfSBmcm9tICcuL3JlbG9hZCc7XG5pbXBvcnQgeyB0aHJlZU9wcywgc2NlbmVDYXB0dXJlM0QgfSBmcm9tICcuL3RocmVlLW9wcyc7XG5pbXBvcnQgeyBwcmV2aWV3T3BzIH0gZnJvbSAnLi9wcmV2aWV3LW9wcyc7XG5pbXBvcnQgeyBidWlsZE9wcyB9IGZyb20gJy4vYnVpbGQtb3BzJztcbmltcG9ydCB7IGxvY2F0aW9uLCBwYXJlbnRUYXJnZXQsIHdpdGhNYW5hZ2VkTm9kZSwgc2FmZVBhdGgsIHZlcmlmeURpc2ssIG5lc3RlZFByZWZhYiwgdW53cmFwIH0gZnJvbSAnLi9hc3NlbWJseSc7XG5pbXBvcnQgeyBzYXZlRXhpc3RpbmdBc3NldCwgd2l0aEFzc2V0Um9sbGJhY2ssIHdpdGhBc3NldFdyaXRlIH0gZnJvbSAnLi9hc3NldC1vdmVyd3JpdGUnO1xuaW1wb3J0IHsgbWNwU2VydmVyU3RhdHVzLCBzdGFydE1jcFNlcnZlciwgc3RvcE1jcFNlcnZlciB9IGZyb20gJy4vbWNwLXByb2Nlc3MnO1xuXG4vKipcbiAqIOaTjeS9nOWxgu+8muiHqueglCBNQ1Ag5pyN5Yqh55qE5YWo6YOo6IO95Yqb6YO95pS25pWb5Zyo6L+Z6YeM44CCXG4gKlxuICog6K6+6K6h6KaB54K577yaXG4gKiAxLiDmr4/kuKrmk43kvZzpg73mmK/nuq/lh73mlbDlvI/nmoQgYXN5bmPvvIzlj4LmlbDkuI7ov5Tlm57lgLzpg73lv4XpobvmmK/nuq8gSlNPTu+8iElQQyDpmZDliLbvvInjgIJcbiAqIDIuIOaJqeWxleS4u+i/m+eoi+OAgeacrOWcsCBIVFRQIOahpeS4jiBNQ1AgU2VydmVyIOi1sOeahOaYr+WQjOS4gOWllyBvcGVyYXRpb25z77yMXG4gKiAgICBNQ1AgU2VydmVyIOWPqumcgOimgeaKiiB0b29sIOiwg+eUqOe/u+ivkeaIkCB7IG9wLCBwYXJhbXMgfSDljbPlj6/jgIJcbiAqIDMuIOS4pOadoemAmumBk+mDveS/neeVme+8mlxuICogICAgLSDnvJbovpHlmajmtojmga/pgJrpgZPvvJpFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KCdzY2VuZScsIC4uLikgLyAoJ2Fzc2V0LWRiJywgLi4uKVxuICogICAgICDotbDnvJbovpHlmaggdW5kbyAvIGRpcnR5IOS9k+ezu++8jOS/neWtmOacgOWPr+mdoOOAglxuICogICAgLSDlnLrmma/ohJrmnKzpgJrpgZPvvJpFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KCdzY2VuZScsICdleGVjdXRlLXNjZW5lLXNjcmlwdCcsIC4uLilcbiAqICAgICAg6L+b5YWl5Zy65pmv6L+b56iL77yM5Y+v5Lul55u05o6l55So5byV5pOOIEFQSeOAglxuICogNC4g5q+P5Liq5pON5L2c6YO95bim5LiA5Lu9IEpTT04gU2NoZW1h77yMTUNQIOS+p+ebtOaOpeaLv+Wug+W9kyB0b29sIOeahCBpbnB1dFNjaGVtYe+8jFxuICogICAg6L+Z5qC35bel5YW355qE5Y+C5pWw57G75Z6L5piv55yf5a6e5aOw5piO55qE77yM5LiN5piv54yc5Ye65p2l55qE44CCXG4gKi9cblxuY29uc3QgU0NFTkUgPSAnc2NlbmUnO1xuY29uc3QgQVNTRVRfREIgPSAnYXNzZXQtZGInO1xuY29uc3QgcmV0cnlPbmx5PVN5bWJvbCgnb25seS12ZXJpZnktcHJldmlvdXMtd3JpdGUnKTtcbmNvbnN0IGluc3BlY3RPbmx5PVN5bWJvbCgnb25seS1wbGFuLXdyaXRlJyk7XG4vLyBUaGlzIGNhbGxiYWNrIGNhbiBvbmx5IGJlIHN1cHBsaWVkIGJ5IHRoZSBsb2NhbCBicmlkZ2UuIEl0IGNhbm5vdCBiZSBzZXQgaW4gSlNPTi5cbmNvbnN0IGJhdGNoUG9saWN5ID0gU3ltYm9sKCdiYXRjaC1wb2xpY3knKTtcblxuZXhwb3J0IGludGVyZmFjZSBPcGVyYXRpb25EZWZpbml0aW9uIHtcbiAgICAvKiog5pON5L2c5ZCN77yM5b2i5aaCIHNjZW5lLnRyZWUgKi9cbiAgICBuYW1lOiBzdHJpbmc7XG4gICAgLyoqIOS4reaWh+agh+mimCAqL1xuICAgIHRpdGxlOiBzdHJpbmc7XG4gICAgLyoqIOivtOaYjiAqL1xuICAgIGRlc2NyaXB0aW9uOiBzdHJpbmc7XG4gICAgLyoqIOWPguaVsOivtOaYju+8mmtleSDkuLrlj4LmlbDlkI3vvIx2YWx1ZSDkuLrlkKvkuYkgKi9cbiAgICBwYXJhbXM6IHsgW2tleTogc3RyaW5nXTogc3RyaW5nIH07XG4gICAgLyoqIOWPguaVsCBKU09OIFNjaGVtYSAqL1xuICAgIHNjaGVtYTogSnNvblNjaGVtYTtcbiAgICAvKiog5omn6KGMICovXG4gICAgcnVuKHBhcmFtczogeyBba2V5OiBzdHJpbmddOiBhbnkgfSk6IFByb21pc2U8YW55Pjtcbn1cblxuLy8gLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLSDlt6Xlhbflh73mlbBcblxuLyoqIOS7jiBkdW1wIOaVsOaNrumHjOWPluWHuuecn+WunuWAvO+8mmR1bXAg5b2i5aaCIHsgdmFsdWU6IHh4eCB9ICovXG5mdW5jdGlvbiBkdW1wVmFsdWU8VCA9IGFueT4ocHJvcDogYW55LCBmYWxsYmFjazogVCk6IFQge1xuICAgIGlmIChwcm9wID09PSBudWxsIHx8IHByb3AgPT09IHVuZGVmaW5lZCkgcmV0dXJuIGZhbGxiYWNrO1xuICAgIGlmICh0eXBlb2YgcHJvcCA9PT0gJ29iamVjdCcgJiYgJ3ZhbHVlJyBpbiBwcm9wKSB7XG4gICAgICAgIHJldHVybiAocHJvcCBhcyB7IHZhbHVlOiBUIH0pLnZhbHVlO1xuICAgIH1cbiAgICByZXR1cm4gcHJvcCBhcyBUO1xufVxuXG5mdW5jdGlvbiBwaWNrU3RyaW5nKHBhcmFtczogYW55LCBrZXk6IHN0cmluZywgZmFsbGJhY2sgPSAnJyk6IHN0cmluZyB7XG4gICAgY29uc3QgdmFsdWUgPSBwYXJhbXM/LltrZXldO1xuICAgIHJldHVybiB0eXBlb2YgdmFsdWUgPT09ICdzdHJpbmcnID8gdmFsdWUgOiBmYWxsYmFjaztcbn1cblxuZnVuY3Rpb24gcGlja051bWJlcihwYXJhbXM6IGFueSwga2V5OiBzdHJpbmcsIGZhbGxiYWNrID0gMCk6IG51bWJlciB7XG4gICAgY29uc3QgdmFsdWUgPSBOdW1iZXIocGFyYW1zPy5ba2V5XSk7XG4gICAgcmV0dXJuIE51bWJlci5pc0Zpbml0ZSh2YWx1ZSkgPyB2YWx1ZSA6IGZhbGxiYWNrO1xufVxuXG5jb25zdCBzbGVlcCA9IChtczogbnVtYmVyKSA9PiBuZXcgUHJvbWlzZSgocmVzb2x2ZSkgPT4gc2V0VGltZW91dChyZXNvbHZlLCBtcykpO1xuXG4vKiog6aG555uu5qC555uu5b2V77yIRWRpdG9yLlByb2plY3QucGF0aO+8jOebtOi/nuaooeW8j+S4i+S7jiBkaXN0IOS9jee9ruaOqOWvvO+8iSAqL1xuZnVuY3Rpb24gcHJvamVjdFJvb3QoKTogc3RyaW5nIHtcbiAgICBjb25zdCBlZGl0b3IgPSB0eXBlb2YgRWRpdG9yICE9PSAndW5kZWZpbmVkJyA/IChFZGl0b3IgYXMgYW55KSA6IG51bGw7XG4gICAgaWYgKGVkaXRvcj8uUHJvamVjdD8ucGF0aCkgcmV0dXJuIGVkaXRvci5Qcm9qZWN0LnBhdGg7XG4gICAgcmV0dXJuIGpvaW4oX19kaXJuYW1lLCAnLi4nLCAnLi4nLCAnLi4nKTtcbn1cblxuLyoqIGRiOi8vYXNzZXRzLy4uLiDot6/lvoTovazno4Hnm5jnu53lr7not6/lvoQgKi9cbmZ1bmN0aW9uIGRiVXJsVG9BYnMoZGJVcmw6IHN0cmluZyk6IHN0cmluZyB7XG4gICAgaWYgKCEvXmRiOlxcL1xcL2Fzc2V0cyg/OlxcL3wkKS8udGVzdChkYlVybCkgfHwgL1tcXFxcXFwwOl0vLnRlc3QoZGJVcmwuc2xpY2UoJ2RiOi8vJy5sZW5ndGgpKSB8fFxuICAgICAgICBkYlVybC5zcGxpdCgnLycpLnNvbWUocGFydD0+cGFydD09PScuLid8fHBhcnQ9PT0nLid8fHBhcnQudHJpbSgpPT09Jy4uJykpIHRocm93IG5ldyBFcnJvcign6Lev5b6E5b+F6aG75L2N5LqOIGRiOi8vYXNzZXRzJyk7XG4gICAgcmV0dXJuIGpvaW4ocHJvamVjdFJvb3QoKSwgZGJVcmwucmVwbGFjZSgvXmRiOlxcL1xcLy8sICcnKSk7XG59XG5cbmFzeW5jIGZ1bmN0aW9uIGNoZWNrSW1wb3J0RGVzdGluYXRpb24oZmlsZTpzdHJpbmcpIHtcbiAgICBsZXQgY3Vyc29yPWZpbGU7XG4gICAgY29uc3Qgc3RvcD1yZXNvbHZlKHByb2plY3RSb290KCkpO1xuICAgIHdoaWxlKCFpc1NhbWVQYXRoKGN1cnNvcixzdG9wKSkge1xuICAgICAgICBjb25zdCBtZXRhPWF3YWl0IGxzdGF0KGN1cnNvcikuY2F0Y2goZXJyPT57XG4gICAgICAgICAgICBpZihlcnIuY29kZSE9PSdFTk9FTlQnKSB0aHJvdyBlcnI7XG4gICAgICAgICAgICByZXR1cm4gbnVsbDtcbiAgICAgICAgfSk7XG4gICAgICAgIGlmKG1ldGE/LmlzU3ltYm9saWNMaW5rKCkpdGhyb3cgbmV3IEVycm9yKCfnm67moIfkuI3og73nu4/ov4fpk77mjqXvvJonK2N1cnNvcik7XG4gICAgICAgIGNvbnN0IHVwPWRpcm5hbWUoY3Vyc29yKTtcbiAgICAgICAgaWYodXA9PT1jdXJzb3IpdGhyb3cgbmV3IEVycm9yKCfotYTmupDnm67moIfotornlYwnKTtcbiAgICAgICAgY3Vyc29yPXVwO1xuICAgIH1cbn1cblxuLyoqIOWQjOS4gOejgeebmOi3r+W+hOWIpOWumu+8iFdpbmRvd3Mg5LiL5aSn5bCP5YaZ5LiO5YiG6ZqU56ym5LiN5pWP5oSf77yJICovXG5mdW5jdGlvbiBpc1NhbWVQYXRoKGE6IHN0cmluZywgYjogc3RyaW5nKTogYm9vbGVhbiB7XG4gICAgY29uc3QgcmEgPSByZXNvbHZlKGEpO1xuICAgIGNvbnN0IHJiID0gcmVzb2x2ZShiKTtcbiAgICByZXR1cm4gcHJvY2Vzcy5wbGF0Zm9ybSA9PT0gJ3dpbjMyJyA/IHJhLnRvTG93ZXJDYXNlKCkgPT09IHJiLnRvTG93ZXJDYXNlKCkgOiByYSA9PT0gcmI7XG59XG5cbi8qKiDlsYLnuqfnrqHnkIblmajph4zlvZPliY3pgInkuK3nmoToioLngrkgdXVpZCDliJfooaggKi9cbmZ1bmN0aW9uIGdldFNlbGVjdGVkTm9kZVV1aWRzKCk6IHN0cmluZ1tdIHtcbiAgICB0cnkge1xuICAgICAgICByZXR1cm4gRWRpdG9yLlNlbGVjdGlvbi5nZXRTZWxlY3RlZCgnbm9kZScpIHx8IFtdO1xuICAgIH0gY2F0Y2ggKGUpIHtcbiAgICAgICAgcmV0dXJuIFtdO1xuICAgIH1cbn1cblxuLyoqIOS7juiKgueCuSBkdW1wIOmHjOWPlue7hOS7tuWIl+ihqO+8iDMuOC44IOeahOWtl+auteaYryBjb21wb25lbnRz77yM5LiN5pivIF9fY29tcHNfX++8iSAqL1xuZnVuY3Rpb24gcmVhZE5vZGVDb21wb25lbnRzKG5vZGU6IGFueSk6IGFueVtdIHtcbiAgICBpZiAoIW5vZGUpIHJldHVybiBbXTtcbiAgICBjb25zdCByYXcgPSBub2RlLmNvbXBvbmVudHMgfHwgbm9kZS5fX2NvbXBzX18gfHwgW107XG4gICAgcmV0dXJuIHJhdy5tYXAoKGNvbXA6IGFueSkgPT4ge1xuICAgICAgICBpZiAoY29tcCAmJiB0eXBlb2YgY29tcCA9PT0gJ29iamVjdCcgJiYgJ3ZhbHVlJyBpbiBjb21wICYmIGNvbXAudmFsdWUgJiYgdHlwZW9mIGNvbXAudmFsdWUgPT09ICdvYmplY3QnKSB7XG4gICAgICAgICAgICAvLyDogIHmoLzlvI/vvJp7IHZhbHVlOiB7IHV1aWQsIG5hbWUsIGVuYWJsZWQgfSB9XG4gICAgICAgICAgICBjb25zdCB2YWx1ZSA9IGNvbXAudmFsdWU7XG4gICAgICAgICAgICByZXR1cm4geyB1dWlkOiB2YWx1ZS51dWlkIHx8ICcnLCBuYW1lOiB2YWx1ZS5uYW1lIHx8ICcnLCB0eXBlOiB2YWx1ZS50eXBlIHx8ICcnLCBlbmFibGVkOiB2YWx1ZS5lbmFibGVkLCBpc0N1c3RvbTogISFjb21wLmlzQ3VzdG9tIH07XG4gICAgICAgIH1cbiAgICAgICAgLy8gMy44Ljgg5qC85byP77yaeyBpc0N1c3RvbSwgdHlwZSwgdmFsdWU6IDznu4Tku7Z1dWlkPiB9XG4gICAgICAgIHJldHVybiB7XG4gICAgICAgICAgICB1dWlkOiB0eXBlb2YgY29tcD8udmFsdWUgPT09ICdzdHJpbmcnID8gY29tcC52YWx1ZSA6IChjb21wPy51dWlkIHx8ICcnKSxcbiAgICAgICAgICAgIG5hbWU6IGNvbXA/Lm5hbWUgfHwgJycsXG4gICAgICAgICAgICB0eXBlOiBjb21wPy50eXBlIHx8ICcnLFxuICAgICAgICAgICAgZW5hYmxlZDogY29tcD8uZW5hYmxlZCxcbiAgICAgICAgICAgIGlzQ3VzdG9tOiAhIWNvbXA/LmlzQ3VzdG9tLFxuICAgICAgICB9O1xuICAgIH0pO1xufVxuXG4vKiog5Zyo5Zy65pmv5qCR6YeM5oyJIHV1aWQg5om+6IqC54K5ICovXG5mdW5jdGlvbiBmaW5kTm9kZUluVHJlZSh0cmVlOiBhbnksIHV1aWQ6IHN0cmluZyk6IGFueSB7XG4gICAgaWYgKCF0cmVlKSByZXR1cm4gbnVsbDtcbiAgICBpZiAoZHVtcFZhbHVlPHN0cmluZz4odHJlZS51dWlkLCAnJykgPT09IHV1aWQpIHJldHVybiB0cmVlO1xuICAgIGZvciAoY29uc3QgY2hpbGQgb2YgKHRyZWUuY2hpbGRyZW4gfHwgW10pKSB7XG4gICAgICAgIGNvbnN0IGhpdCA9IGZpbmROb2RlSW5UcmVlKGNoaWxkLCB1dWlkKTtcbiAgICAgICAgaWYgKGhpdCkgcmV0dXJuIGhpdDtcbiAgICB9XG4gICAgcmV0dXJuIG51bGw7XG59XG5cbi8qKiDor7vlj5bmn5DoioLngrnlvZPliY3nmoTnu4Tku7bliJfooajvvIjotbAgcXVlcnktbm9kZS10cmVl77yMMy44Ljgg55qEIHF1ZXJ5LW5vZGUg6L+U5ZueIG51bGzvvIkgKi9cbmFzeW5jIGZ1bmN0aW9uIHF1ZXJ5Tm9kZUNvbXBvbmVudHMobm9kZVV1aWQ6IHN0cmluZyk6IFByb21pc2U8YW55W10+IHtcbiAgICBjb25zdCB0cmVlOiBhbnkgPSBhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KFNDRU5FLCAncXVlcnktbm9kZS10cmVlJyk7XG4gICAgY29uc3QgZm91bmQgPSBmaW5kTm9kZUluVHJlZSh0cmVlLCBub2RlVXVpZCk7XG4gICAgcmV0dXJuIHJlYWROb2RlQ29tcG9uZW50cyhmb3VuZCk7XG59XG5cbi8qKlxuICog5oqK57uE5Lu25qCH6K+G77yIY2MuWHh4IC8gWHh4IC8g55So5oi36ISa5pysIGNpZO+8ieWxleW8gOaIkOWPr+S4juWcuuaZr+agkee7hOS7tuWIl+ihqOavlOWvueeahOWAmemAieWQjeOAglxuICog5Zy65pmv5qCR6YeMIDMuOC44IOeahCBjb21wb25lbnRzW10udHlwZe+8muWGhee9rue7hOS7tuaYryBcImNjLlVJVHJhbnNmb3JtXCLvvIznlKjmiLfohJrmnKzmmK/nsbvlkI0gXCJTY3JlZW5GaWxsXCLjgIJcbiAqL1xuYXN5bmMgZnVuY3Rpb24gcmVzb2x2ZUNvbXBvbmVudENhbmRpZGF0ZXMoY29tcG9uZW50OiBzdHJpbmcpOiBQcm9taXNlPHN0cmluZ1tdPiB7XG4gICAgY29uc3QgcmF3ID0gU3RyaW5nKGNvbXBvbmVudCB8fCAnJykudHJpbSgpO1xuICAgIGlmICghcmF3KSByZXR1cm4gW107XG4gICAgY29uc3QgY2FuZGlkYXRlczogc3RyaW5nW10gPSBbcmF3XTtcblxuICAgIGxldCBsaXN0OiBhbnlbXSA9IFtdO1xuICAgIHRyeSB7XG4gICAgICAgIGxpc3QgPSAoYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChTQ0VORSwgJ3F1ZXJ5LWNvbXBvbmVudHMnKSkgfHwgW107XG4gICAgfSBjYXRjaCAoZSkge1xuICAgICAgICBsaXN0ID0gW107XG4gICAgfVxuICAgIC8vIOeUqOaIt+iEmuacrOaMiSBjaWQg5Y+N5p+l57G75ZCNXG4gICAgY29uc3QgYnlDaWQgPSBsaXN0LmZpbmQoKGl0ZW06IGFueSkgPT4gaXRlbSAmJiBpdGVtLmNpZCA9PT0gcmF3KTtcbiAgICBpZiAoYnlDaWQgJiYgYnlDaWQubmFtZSkgY2FuZGlkYXRlcy5wdXNoKFN0cmluZyhieUNpZC5uYW1lKSk7XG4gICAgLy8g5oyJ57G75ZCN5Y+N5p+lIGNpZFxuICAgIGNvbnN0IGJ5TmFtZSA9IGxpc3QuZmluZCgoaXRlbTogYW55KSA9PiBpdGVtICYmIGl0ZW0ubmFtZSA9PT0gcmF3KTtcbiAgICBpZiAoYnlOYW1lKSB7XG4gICAgICAgIGlmIChieU5hbWUubmFtZSkgY2FuZGlkYXRlcy5wdXNoKFN0cmluZyhieU5hbWUubmFtZSkpO1xuICAgICAgICBpZiAoYnlOYW1lLmNpZCkgY2FuZGlkYXRlcy5wdXNoKFN0cmluZyhieU5hbWUuY2lkKSk7XG4gICAgfVxuXG4gICAgaWYgKHJhdy5zdGFydHNXaXRoKCdjYy4nKSkgY2FuZGlkYXRlcy5wdXNoKHJhdy5zbGljZSgzKSk7XG4gICAgZWxzZSBpZiAoIXJhdy5pbmNsdWRlcygnLicpKSBjYW5kaWRhdGVzLnB1c2goYGNjLiR7cmF3fWApO1xuXG4gICAgcmV0dXJuIEFycmF5LmZyb20obmV3IFNldChjYW5kaWRhdGVzLmZpbHRlcihCb29sZWFuKSkpO1xufVxuXG4vKipcbiAqIOWcqOe7hOS7tuWIl+ihqOmHjOaJvuW3suWtmOWcqOeahOebruagh+e7hOS7tuOAglxuICogQ29jb3Mg5LiN5YWB6K645ZCM5LiA6IqC54K55oyC5ZCM57G75Z6L57uE5Lu277yM6YeN5aSNIGFkZCDkvJrooqvnvJbovpHlmajmi5Lnu53lubbmiZPljbBcbiAqIFwiW1NjZW5lXSBDYW4ndCBhZGQgY29tcG9uZW50ICdjYy5VSVRyYW5zZm9ybScgYmVjYXVzZSBYIGFscmVhZHkgY29udGFpbnMgdGhlIHNhbWUgY29tcG9uZW50LlwiXG4gKi9cbmZ1bmN0aW9uIG1hdGNoRXhpc3RpbmdDb21wb25lbnQoY29tcHM6IGFueVtdLCBjYW5kaWRhdGVzOiBzdHJpbmdbXSk6IGFueSB8IG51bGwge1xuICAgIGlmICghY29tcHMgfHwgIWNvbXBzLmxlbmd0aCB8fCAhY2FuZGlkYXRlcyB8fCAhY2FuZGlkYXRlcy5sZW5ndGgpIHJldHVybiBudWxsO1xuICAgIGNvbnN0IG1hdGNoZXMgPSBjb21wcy5maWx0ZXIoKGNvbXA6IGFueSkgPT4ge1xuICAgICAgICAgICAgY29uc3QgdHlwZSA9IFN0cmluZyhjb21wPy50eXBlIHx8ICcnKTtcbiAgICAgICAgICAgIGNvbnN0IG5hbWUgPSBTdHJpbmcoY29tcD8ubmFtZSB8fCAnJyk7XG4gICAgICAgICAgICBjb25zdCB1dWlkID0gU3RyaW5nKGNvbXA/LnV1aWQgfHwgJycpO1xuICAgICAgICAgICAgcmV0dXJuIGNhbmRpZGF0ZXMuc29tZSgoYykgPT4gYyA9PT0gdHlwZSB8fCBjID09PSBuYW1lIHx8IGMgPT09IHV1aWQpO1xuICAgICAgICB9KTtcbiAgICBpZihtYXRjaGVzLmxlbmd0aD4xKXRocm93IE9iamVjdC5hc3NpZ24obmV3IEVycm9yKCflpJrkuKrnu4Tku7bljLnphY3vvIzor7fkvb/nlKjnu4Tku7blrp7kvosgVVVJRCcpLHtkYXRhOntjYW5kaWRhdGVzOm1hdGNoZXN9fSk7XG4gICAgcmV0dXJuIG1hdGNoZXNbMF0gfHwgbnVsbDtcbn1cblxuLyoqIOaKiiBxdWVyeS1ub2RlLXRyZWUg6L+U5Zue55qE6IqC54K55qCR6L2s5oiQ5Y+v6K+75paH5pysICovXG5mdW5jdGlvbiBmb3JtYXROb2RlVHJlZShub2RlOiBhbnksIGRlcHRoID0gMCk6IHN0cmluZyB7XG4gICAgaWYgKCFub2RlKSByZXR1cm4gJyc7XG4gICAgY29uc3QgbmFtZSA9IGR1bXBWYWx1ZTxzdHJpbmc+KG5vZGUubmFtZSwgJyjmnKrlkb3lkI0pJyk7XG4gICAgY29uc3QgdXVpZCA9IGR1bXBWYWx1ZTxzdHJpbmc+KG5vZGUudXVpZCwgJycpO1xuICAgIGNvbnN0IGFjdGl2ZSA9IGR1bXBWYWx1ZTxib29sZWFuPihub2RlLmFjdGl2ZSwgdHJ1ZSk7XG4gICAgY29uc3QgY29tcHM6IHN0cmluZ1tdID0gcmVhZE5vZGVDb21wb25lbnRzKG5vZGUpLm1hcCgoY29tcDogYW55KSA9PiBjb21wLnR5cGUgfHwgY29tcC5uYW1lKS5maWx0ZXIoQm9vbGVhbik7XG5cbiAgICBjb25zdCBpbmRlbnQgPSAnICAnLnJlcGVhdChkZXB0aCk7XG4gICAgbGV0IGxpbmUgPSBgJHtpbmRlbnR9LSAke25hbWV9JHthY3RpdmUgPyAnJyA6ICcgW2luYWN0aXZlXSd9YDtcbiAgICBpZiAodXVpZCkgbGluZSArPSBgICA8JHt1dWlkfT5gO1xuICAgIGlmIChjb21wcy5sZW5ndGgpIGxpbmUgKz0gYCAgWyR7Y29tcHMuam9pbignLCAnKX1dYDtcbiAgICBjb25zdCBwb3NpdGlvbiA9IGR1bXBWYWx1ZTxhbnk+KG5vZGUucG9zaXRpb24sIG51bGwpO1xuICAgIGlmIChwb3NpdGlvbiAmJiB0eXBlb2YgcG9zaXRpb24gPT09ICdvYmplY3QnKSB7XG4gICAgICAgIGxpbmUgKz0gYCAgKCR7cG9zaXRpb24ueCA/PyAwfSwgJHtwb3NpdGlvbi55ID8/IDB9LCAke3Bvc2l0aW9uLnogPz8gMH0pYDtcbiAgICB9XG5cbiAgICBjb25zdCBjaGlsZHJlbjogYW55W10gPSBBcnJheS5pc0FycmF5KG5vZGUuY2hpbGRyZW4pID8gbm9kZS5jaGlsZHJlbiA6IFtdO1xuICAgIGZvciAoY29uc3QgY2hpbGQgb2YgY2hpbGRyZW4pIHtcbiAgICAgICAgY29uc3QgdGV4dCA9IGZvcm1hdE5vZGVUcmVlKGNoaWxkLCBkZXB0aCArIDEpO1xuICAgICAgICBpZiAodGV4dCkgbGluZSArPSBgXFxuJHt0ZXh0fWA7XG4gICAgfVxuICAgIHJldHVybiBsaW5lO1xufVxuXG4vKiog57uf6K6h6IqC54K55pWw6YeP77yI5ZCr5qC577yJICovXG5mdW5jdGlvbiBjb3VudE5vZGVzKG5vZGU6IGFueSk6IG51bWJlciB7XG4gICAgaWYgKCFub2RlKSByZXR1cm4gMDtcbiAgICBjb25zdCBjaGlsZHJlbjogYW55W10gPSBBcnJheS5pc0FycmF5KG5vZGUuY2hpbGRyZW4pID8gbm9kZS5jaGlsZHJlbiA6IFtdO1xuICAgIHJldHVybiAxICsgY2hpbGRyZW4ucmVkdWNlKChzdW06IG51bWJlciwgY2hpbGQ6IGFueSkgPT4gc3VtICsgY291bnROb2RlcyhjaGlsZCksIDApO1xufVxuXG4vKipcbiAqIOaKiiBxdWVyeS1ub2RlLXRyZWUg55qE5a2Q5qCR5pGK5bmz5oiQ57uT5p6E5YyW5pWw57uE77yI54i25Zyo5YmN77yJ77yM5L6bIGJhdGNoLnJ1biDnmoQgXCIkTi5ub2Rlc1tpXS51dWlkXCIg5byV55So77yMXG4gKiDmm7/ku6Plr7kgc3VidHJlZSDmlofmnKzmoJHnmoTmraPliJnop6PmnpDjgIJcbiAqL1xuZnVuY3Rpb24gY29sbGVjdE5vZGVzKG5vZGU6IGFueSwgcGFyZW50VXVpZDogc3RyaW5nIHwgbnVsbCwgb3V0OiBhbnlbXSA9IFtdKTogYW55W10ge1xuICAgIGlmICghbm9kZSkgcmV0dXJuIG91dDtcbiAgICBjb25zdCB1dWlkID0gZHVtcFZhbHVlPHN0cmluZz4obm9kZS51dWlkLCAnJyk7XG4gICAgb3V0LnB1c2goe1xuICAgICAgICBuYW1lOiBkdW1wVmFsdWU8c3RyaW5nPihub2RlLm5hbWUsICco5pyq5ZG95ZCNKScpLFxuICAgICAgICB1dWlkLFxuICAgICAgICBwYXJlbnQ6IHV1aWQgPyBwYXJlbnRVdWlkIDogbnVsbCxcbiAgICAgICAgY29tcG9uZW50czogcmVhZE5vZGVDb21wb25lbnRzKG5vZGUpXG4gICAgICAgICAgICAubWFwKChjb21wOiBhbnkpID0+IGNvbXAudHlwZSB8fCBjb21wLm5hbWUpXG4gICAgICAgICAgICAuZmlsdGVyKEJvb2xlYW4pLFxuICAgIH0pO1xuICAgIGNvbnN0IGNoaWxkcmVuOiBhbnlbXSA9IEFycmF5LmlzQXJyYXkobm9kZS5jaGlsZHJlbikgPyBub2RlLmNoaWxkcmVuIDogW107XG4gICAgZm9yIChjb25zdCBjaGlsZCBvZiBjaGlsZHJlbikgY29sbGVjdE5vZGVzKGNoaWxkLCB1dWlkIHx8IG51bGwsIG91dCk7XG4gICAgcmV0dXJuIG91dDtcbn1cblxuLyoqXG4gKiDliKTmlq3lvZPliY3mmK/lkKblpITkuo7pooTliLbkvZPnvJbovpHmqKHlvI/vvIgzLjguOCDlrp7mtYvnu5PmnoTvvInvvJpcbiAqIOmihOWItuS9k+aooeW8j+S4iyBxdWVyeS1ub2RlLXRyZWUg55qE5qC55piv5YyF5LqG5LiA5bGC55qE5Li05pe25Zy65pmv44CMPOmihOWItuS9k+WQjT4tc2NlbmXjgI3vvIxcbiAqIOWFtummluS4quWtkOiKgueCueaYr+WQjeS4uiBzaG91bGRfaGlkZV9pbl9oaWVyYXJjaHkg55qE5oyC6L296IqC54K577yM5YaN5b6A5LiL5omN5piv6aKE5Yi25L2T55yf5q2j55qE5qC56IqC54K577ybXG4gKiDmma7pgJrlnLrmma/nmoTmoLnlkI3lsLHmmK/lnLrmma/mlofku7blkI3jgIHmsqHmnInov5nlsYLljIXoo7njgIJcbiAqIOivpeaooeW8j+S4i+i/mOacieS4gOi/nuS4suebsuWMuu+8mnF1ZXJ5LWN1cnJlbnQtc2NlbmUg6L+U5Zue5Zy65pmv6aG1562+IHV1aWTjgIFxdWVyeS1kaXJ0eSDmgZIgZmFsc2XjgIFcbiAqIHNhdmUtc2NlbmUg5a+56aKE5Yi25L2T5paH5qGj5peg5pWI77yI6L+U5ZueIG51bGzvvIzov5jlj6/og73ooqvjgIzmmK/lkKbkv53lrZjjgI3lr7nor53moYbloLXkvY/vvInjgIJcbiAqL1xuYXN5bmMgZnVuY3Rpb24gZGV0ZWN0UHJlZmFiTW9kZSgpOiBQcm9taXNlPHsgaW5QcmVmYWJNb2RlOiBib29sZWFuOyBwcmVmYWJOYW1lOiBzdHJpbmc7IHNjZW5lTmFtZTogc3RyaW5nIH0+IHtcbiAgICBsZXQgdHJlZTogYW55ID0gbnVsbDtcbiAgICB0cnkge1xuICAgICAgICB0cmVlID0gYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChTQ0VORSwgJ3F1ZXJ5LW5vZGUtdHJlZScpO1xuICAgIH0gY2F0Y2ggKGUpIHtcbiAgICAgICAgcmV0dXJuIHsgaW5QcmVmYWJNb2RlOiBmYWxzZSwgcHJlZmFiTmFtZTogJycsIHNjZW5lTmFtZTogJycgfTtcbiAgICB9XG4gICAgY29uc3Qgc2NlbmVOYW1lID0gZHVtcFZhbHVlPHN0cmluZz4odHJlZSAmJiB0cmVlLm5hbWUsICcnKTtcbiAgICBjb25zdCBjaGlsZHJlbjogYW55W10gPSBBcnJheS5pc0FycmF5KHRyZWUgJiYgdHJlZS5jaGlsZHJlbikgPyB0cmVlLmNoaWxkcmVuIDogW107XG4gICAgY29uc3QgZmlyc3RDaGlsZE5hbWUgPSBkdW1wVmFsdWU8c3RyaW5nPihjaGlsZHJlblswXSAmJiBjaGlsZHJlblswXS5uYW1lLCAnJyk7XG4gICAgY29uc3QgaW5QcmVmYWJNb2RlID0gLy1zY2VuZSQvLnRlc3Qoc2NlbmVOYW1lKSAmJiBmaXJzdENoaWxkTmFtZSA9PT0gJ3Nob3VsZF9oaWRlX2luX2hpZXJhcmNoeSc7XG4gICAgcmV0dXJuIHtcbiAgICAgICAgaW5QcmVmYWJNb2RlLFxuICAgICAgICBwcmVmYWJOYW1lOiBpblByZWZhYk1vZGUgPyBzY2VuZU5hbWUucmVwbGFjZSgvLXNjZW5lJC8sICcnKSA6ICcnLFxuICAgICAgICBzY2VuZU5hbWUsXG4gICAgfTtcbn1cblxuLyoqIOmihOWItuS9k+e8lui+keaooeW8j+S4i+aLkue7neS/neWtmC/liIfmjaLnmoTnu5/kuIDmiqXplJnvvIhmYWlsIGZhc3TvvIzpgb/lhY3pnZnpu5jloLXlnKjnvJbovpHlmajlvLnmoYbkuIrvvIkgKi9cbmZ1bmN0aW9uIHByZWZhYk1vZGVCbG9ja2VkRXJyb3IocHJlZmFiTmFtZTogc3RyaW5nLCBhY3Rpb246IHN0cmluZyk6IEVycm9yIHtcbiAgICByZXR1cm4gbmV3IEVycm9yKFxuICAgICAgICBg5b2T5YmN5aSE5LqO6aKE5Yi25L2T57yW6L6R5qih5byP77yIJHtwcmVmYWJOYW1lfe+8ie+8jOaXoOazlSR7YWN0aW9ufeOAgmAgK1xuICAgICAgICAn6K+l5qih5byP5LiLIHF1ZXJ5LWRpcnR5IOaBkiBmYWxzZeOAgXNjZW5lL3NhdmUtc2NlbmUg5a+56aKE5Yi25L2T5paH5qGj5peg5pWI77yM5YiH5o2i5paH5qGj5Y+v6IO95by544CM5piv5ZCm5L+d5a2Y44CN5a+56K+d5qGG5LiU5peg5rOV6Ieq5Yqo5aSE55CG44CCJyArXG4gICAgICAgICfor7flhYjlnKjnvJbovpHlmajph4zkv53lrZjlubblhbPpl63pooTliLbkvZPpobXnrb7lm57liLDmma7pgJrlnLrmma/lkI7ph43or5XvvJvnoa7orqTpooTliLbkvZPml6DmnKrkv53lrZjkv67mlLnml7blj6/kvKAgYXNzdW1lQ2xlYW49dHJ1ZSDot7Pov4fmnKzmo4Dmn6XjgIInXG4gICAgKTtcbn1cblxuLyoqXG4gKiDnlKggYXNzZXQtZGIvb3Blbi1hc3NldCDliIfmjaLnvJbovpHmlofmoaPlubbova7or6Lnoa7orqTvvIjnrYnku7fotYTmupDnrqHnkIblmajlj4zlh7vvvInjgIJcbiAqIOi/meaYr+OAjOaZrumAmuWcuuaZryDihpIg6aKE5Yi25L2T57yW6L6R5qih5byP44CN55qE5Y+v6Z2g6YCa6YGT77yIc2NlbmUvb3Blbi1zY2VuZSDlr7kgcHJlZmFiIHV1aWQg5peg5pWI77yJ44CCXG4gKiDmiJDlip/liKTlrprpnaAgcXVlcnktbm9kZS10cmVlIOaguSB1dWlkIOebuOWvueaJk+W8gOWJjeWPmOWMlu+8iOi/nue7reS4pOasoeivu+WIsOaJjeeul+eos+Wumu+8ie+8mlxuICog5YyF6KO55Zy65pmvIHV1aWQg5q+P5qyh5omT5byA6YO95Lya6YeN5paw55Sf5oiQ77yM5LiN6IO955So44CM562J5LqO5p+Q5Liq5Zu65a6a5YC844CN5Yik5pat44CCXG4gKi9cbmFzeW5jIGZ1bmN0aW9uIG9wZW5Bc3NldEFuZFBvbGwoXG4gICAgdXVpZDogc3RyaW5nLFxuICAgIHRpbWVvdXQ6IG51bWJlclxuKTogUHJvbWlzZTx7IG9wZW5lZDogYm9vbGVhbjsgZnJvbTogc3RyaW5nOyBjdXJyZW50OiBzdHJpbmcgfT4ge1xuICAgIGNvbnN0IGJlZm9yZVRyZWU6IGFueSA9IGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoU0NFTkUsICdxdWVyeS1ub2RlLXRyZWUnKTtcbiAgICBjb25zdCBmcm9tID0gZHVtcFZhbHVlPHN0cmluZz4oYmVmb3JlVHJlZSAmJiBiZWZvcmVUcmVlLnV1aWQsICcnKTtcbiAgICBhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KEFTU0VUX0RCLCAnb3Blbi1hc3NldCcsIHV1aWQpO1xuICAgIGNvbnN0IGRlYWRsaW5lID0gRGF0ZS5ub3coKSArIHRpbWVvdXQ7XG4gICAgbGV0IGN1cnJlbnQgPSBmcm9tO1xuICAgIGxldCBzdGFibGUgPSAwO1xuICAgIHdoaWxlIChEYXRlLm5vdygpIDwgZGVhZGxpbmUpIHtcbiAgICAgICAgYXdhaXQgbmV3IFByb21pc2UoKHJlc29sdmUpID0+IHNldFRpbWVvdXQocmVzb2x2ZSwgMzAwKSk7XG4gICAgICAgIHRyeSB7XG4gICAgICAgICAgICBjb25zdCB0cmVlOiBhbnkgPSBhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KFNDRU5FLCAncXVlcnktbm9kZS10cmVlJyk7XG4gICAgICAgICAgICBjdXJyZW50ID0gZHVtcFZhbHVlPHN0cmluZz4odHJlZSAmJiB0cmVlLnV1aWQsICcnKTtcbiAgICAgICAgfSBjYXRjaCAoZSkge1xuICAgICAgICAgICAgY3VycmVudCA9ICcnO1xuICAgICAgICB9XG4gICAgICAgIGlmIChjdXJyZW50ICYmIGN1cnJlbnQgIT09IGZyb20pIHtcbiAgICAgICAgICAgIHN0YWJsZSArPSAxO1xuICAgICAgICAgICAgaWYgKHN0YWJsZSA+PSAyKSBicmVhaztcbiAgICAgICAgfSBlbHNlIHtcbiAgICAgICAgICAgIHN0YWJsZSA9IDA7XG4gICAgICAgIH1cbiAgICB9XG4gICAgcmV0dXJuIHsgb3BlbmVkOiAhIShjdXJyZW50ICYmIGN1cnJlbnQgIT09IGZyb20pLCBmcm9tLCBjdXJyZW50IH07XG59XG5cbi8qKiDnqbrnmoTlj4LmlbAgc2NoZW1hICovXG5mdW5jdGlvbiBub1BhcmFtcygpOiBKc29uU2NoZW1hIHtcbiAgICByZXR1cm4geyB0eXBlOiAnb2JqZWN0JywgcHJvcGVydGllczoge30sIGFkZGl0aW9uYWxQcm9wZXJ0aWVzOiBmYWxzZSB9O1xufVxuXG4vLyAtLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tIOaTjeS9nOWumuS5iVxuXG5jb25zdCBlZGl0b3JJbmZvOiBPcGVyYXRpb25EZWZpbml0aW9uID0ge1xuICAgIG5hbWU6ICdlZGl0b3IuaW5mbycsXG4gICAgdGl0bGU6ICfnvJbovpHlmaggLyDpobnnm67kv6Hmga8nLFxuICAgIGRlc2NyaXB0aW9uOiAn5omT5Y2w5b2T5YmNIENyZWF0b3Ig54mI5pys44CB6aG555uu6Lev5b6E44CB5omp5bGV6Ieq6Lqr5L+h5oGvJyxcbiAgICBwYXJhbXM6IHt9LFxuICAgIHNjaGVtYTogbm9QYXJhbXMoKSxcbiAgICBhc3luYyBydW4oKSB7XG4gICAgICAgIHJldHVybiB7XG4gICAgICAgICAgICBidWlsZDogTUFJTl9CVUlMRCxcbiAgICAgICAgICAgIGVkaXRvck5hbWU6IEVkaXRvci5BcHAubmFtZSxcbiAgICAgICAgICAgIGVkaXRvclZlcnNpb246IEVkaXRvci5BcHAudmVyc2lvbixcbiAgICAgICAgICAgIGVkaXRvclBhdGg6IEVkaXRvci5BcHAucGF0aCxcbiAgICAgICAgICAgIHByb2plY3RQYXRoOiBFZGl0b3IuUHJvamVjdC5wYXRoLFxuICAgICAgICAgICAgZXh0ZW5zaW9uTmFtZTogcGFja2FnZUpTT04ubmFtZSxcbiAgICAgICAgICAgIGV4dGVuc2lvblZlcnNpb246IHBhY2thZ2VKU09OLnZlcnNpb24sXG4gICAgICAgICAgICBub2RlVmVyc2lvbjogcHJvY2Vzcy52ZXJzaW9uLFxuICAgICAgICAgICAgcGxhdGZvcm06IGAke3Byb2Nlc3MucGxhdGZvcm19ICR7cHJvY2Vzcy5hcmNofWAsXG4gICAgICAgIH07XG4gICAgfSxcbn07XG5cbmNvbnN0IHNjZW5lU3RhdHVzOiBPcGVyYXRpb25EZWZpbml0aW9uID0ge1xuICAgIG5hbWU6ICdzY2VuZS5zdGF0dXMnLFxuICAgIHRpdGxlOiAn5b2T5YmN5Zy65pmv54q25oCBJyxcbiAgICBkZXNjcmlwdGlvbjogJ+WcuuaZr+aYr+WQpuWwsee7qiAvIOaYr+WQpuacieacquS/neWtmOaUueWKqCAvIOagueiKgueCuSAvIOmAieS4reiKgueCuScsXG4gICAgcGFyYW1zOiB7fSxcbiAgICBzY2hlbWE6IG5vUGFyYW1zKCksXG4gICAgYXN5bmMgcnVuKCkge1xuICAgICAgICBjb25zdCBpc1JlYWR5ID0gYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChTQ0VORSwgJ3F1ZXJ5LWlzLXJlYWR5Jyk7XG4gICAgICAgIGNvbnN0IGlzRGlydHkgPSBhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KFNDRU5FLCAncXVlcnktZGlydHknKTtcbiAgICAgICAgY29uc3QgdHJlZSA9IGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoU0NFTkUsICdxdWVyeS1ub2RlLXRyZWUnKTtcbiAgICAgICAgcmV0dXJuIHtcbiAgICAgICAgICAgIGlzUmVhZHksXG4gICAgICAgICAgICBpc0RpcnR5LFxuICAgICAgICAgICAgc2NlbmVOYW1lOiBkdW1wVmFsdWU8c3RyaW5nPih0cmVlPy5uYW1lLCAnKOacquWRveWQjeWcuuaZryknKSxcbiAgICAgICAgICAgIHNjZW5lVXVpZDogZHVtcFZhbHVlPHN0cmluZz4odHJlZT8udXVpZCwgJycpLFxuICAgICAgICAgICAgbm9kZUNvdW50OiBNYXRoLm1heCgwLCBjb3VudE5vZGVzKHRyZWUpIC0gMSksXG4gICAgICAgICAgICBzZWxlY3RlZE5vZGVzOiBnZXRTZWxlY3RlZE5vZGVVdWlkcygpLFxuICAgICAgICB9O1xuICAgIH0sXG59O1xuXG5jb25zdCBzY2VuZVRyZWU6IE9wZXJhdGlvbkRlZmluaXRpb24gPSB7XG4gICAgbmFtZTogJ3NjZW5lLnRyZWUnLFxuICAgIHRpdGxlOiAn5Zy65pmv6IqC54K55qCRJyxcbiAgICBkZXNjcmlwdGlvbjogJ+ivu+WPluW9k+WJjeWcuuaZr+eahOWujOaVtOiKgueCueagke+8iOiKgueCueWQjSAvIHV1aWQgLyDnu4Tku7YgLyDlnZDmoIfvvIknLFxuICAgIHBhcmFtczogeyByb290OiflrZDmoJHmoLkgVVVJRCcsIGRlcHRoOifmnIDlpKfmt7HluqYnLCBsaW1pdDon5pyA5aSn6IqC54K55pWwJywgc3RydWN0dXJlZDon5ZCM5pe26L+U5Zue57uT5p6E5YyW5YiX6KGoJyB9LFxuICAgIHNjaGVtYToge3R5cGU6J29iamVjdCcsYWRkaXRpb25hbFByb3BlcnRpZXM6ZmFsc2UscHJvcGVydGllczp7XG4gICAgICAgIHJvb3Q6e3R5cGU6J3N0cmluZyd9LGRlcHRoOnt0eXBlOidpbnRlZ2VyJyxtaW5pbXVtOjB9LGxpbWl0Ont0eXBlOidpbnRlZ2VyJyxtaW5pbXVtOjF9LHN0cnVjdHVyZWQ6e3R5cGU6J2Jvb2xlYW4nfVxuICAgIH19LFxuICAgIGFzeW5jIHJ1bihwYXJhbXMpIHtcbiAgICAgICAgY29uc3QgdHJlZSA9IGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoU0NFTkUsICdxdWVyeS1ub2RlLXRyZWUnKTtcbiAgICAgICAgY29uc3Qgcm9vdCA9IHBhcmFtcy5yb290ID8gZmluZE5vZGVJblRyZWUodHJlZSwgcGFyYW1zLnJvb3QpIDogdHJlZTtcbiAgICAgICAgaWYoIXJvb3QgJiYgcGFyYW1zLnJvb3QpIHRocm93IG5ldyBFcnJvcign5om+5LiN5Yiw5a2Q5qCR77yaJytwYXJhbXMucm9vdCk7XG4gICAgICAgIGxldCBuPTA7XG4gICAgICAgIGNvbnN0IGNyb3A9KG5vZGU6YW55LGQ6bnVtYmVyKTphbnk9PntcbiAgICAgICAgICAgIGlmKCFub2RlIHx8IGQ+cGFyYW1zLmRlcHRoIHx8IG4+PXBhcmFtcy5saW1pdCkgcmV0dXJuIG51bGw7XG4gICAgICAgICAgICBuKys7XG4gICAgICAgICAgICByZXR1cm4gey4uLm5vZGUsY2hpbGRyZW46KG5vZGUuY2hpbGRyZW58fFtdKS5tYXAoKGNoaWxkOmFueSk9PmNyb3AoY2hpbGQsZCsxKSkuZmlsdGVyKEJvb2xlYW4pfTtcbiAgICAgICAgfTtcbiAgICAgICAgY29uc3QgcGFydGlhbD1jcm9wKHJvb3QsMCk7XG4gICAgICAgIHJldHVybiB7XG4gICAgICAgICAgICBzY2VuZU5hbWU6IGR1bXBWYWx1ZTxzdHJpbmc+KHRyZWU/Lm5hbWUsICco5pyq5ZG95ZCN5Zy65pmvKScpLFxuICAgICAgICAgICAgc2NlbmVVdWlkOiBkdW1wVmFsdWU8c3RyaW5nPih0cmVlPy51dWlkLCAnJyksXG4gICAgICAgICAgICBub2RlQ291bnQ6IE1hdGgubWF4KDAsIGNvdW50Tm9kZXModHJlZSkgLSAxKSxcbiAgICAgICAgICAgIHRyZWU6IGZvcm1hdE5vZGVUcmVlKHBhcnRpYWwpLFxuICAgICAgICAgICAgdHJ1bmNhdGVkOiBuPGNvdW50Tm9kZXMocm9vdCksXG4gICAgICAgICAgICAuLi4ocGFyYW1zLnN0cnVjdHVyZWQgPyB7bm9kZXM6Y29sbGVjdE5vZGVzKHBhcnRpYWwscGFyYW1zLnJvb3Q/dW53cmFwKGxvY2F0aW9uKHRyZWUscGFyYW1zLnJvb3QpPy5wYXJlbnQ/LnV1aWQpfHxudWxsOm51bGwpfSA6IHt9KSxcbiAgICAgICAgfTtcbiAgICB9LFxufTtcblxuLyoqXG4gKiDmioogYnVpbHRpbiDnn63lkI0gLyBwcmVmYWIg5byV55So57uf5LiA6Kej5p6Q5oiQ5Y+v5a6e5L6L5YyW55qEIHByZWZhYiDotYTkuqfjgIJcbiAqIC0gYnVpbHRpbu+8mmRiOi8vaW50ZXJuYWwvZGVmYXVsdF9wcmVmYWIvPOefreWQjT4ucHJlZmFi77yM5Y2z57yW6L6R5Zmo44CM5Yib5bu644CN6I+c5Y2V5ZCM5qy+5YaF572u5qih5p2/XG4gKiAtIHByZWZhYu+8mmRiOi8vIHVybCDmiJYgdXVpZO+8jOS7u+aEjyBwcmVmYWIg6LWE5Lqn77yI5ZCr6aG555uu6Ieq5bex55qE6aKE5Yi25L2T77yJXG4gKiDkuKTogIXpg73kuLrnqbrov5Tlm54gbnVsbO+8iD0g5pmu6YCa56m66IqC54K55qih5byP77yJ44CCXG4gKi9cbmFzeW5jIGZ1bmN0aW9uIHJlc29sdmVQcmVmYWJBc3NldChidWlsdGluOiBzdHJpbmcsIHByZWZhYjogc3RyaW5nKTogUHJvbWlzZTx7IHV1aWQ6IHN0cmluZzsgdXJsOiBzdHJpbmc7IG5hbWU6IHN0cmluZyB9IHwgbnVsbD4ge1xuICAgIGlmIChidWlsdGluICYmIHByZWZhYikge1xuICAgICAgICB0aHJvdyBuZXcgRXJyb3IoJ2J1aWx0aW4g5LiOIHByZWZhYiDlj6rog73kuozpgInkuIAnKTtcbiAgICB9XG4gICAgbGV0IHRhcmdldCA9ICcnO1xuICAgIGlmIChidWlsdGluKSB7XG4gICAgICAgIGNvbnN0IHNob3J0ID0gYnVpbHRpbi50cmltKCkucmVwbGFjZSgvXFwucHJlZmFiJC9pLCAnJykucmVwbGFjZSgvXlxcLyt8XFwvKyQvZywgJycpO1xuICAgICAgICB0YXJnZXQgPSBgZGI6Ly9pbnRlcm5hbC9kZWZhdWx0X3ByZWZhYi8ke3Nob3J0fS5wcmVmYWJgO1xuICAgIH0gZWxzZSBpZiAocHJlZmFiKSB7XG4gICAgICAgIHRhcmdldCA9IHByZWZhYi50cmltKCk7XG4gICAgfSBlbHNlIHtcbiAgICAgICAgcmV0dXJuIG51bGw7XG4gICAgfVxuICAgIGxldCBpbmZvOiBhbnkgPSBudWxsO1xuICAgIHRyeSB7XG4gICAgICAgIGluZm8gPSBhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KEFTU0VUX0RCLCAncXVlcnktYXNzZXQtaW5mbycsIHRhcmdldCk7XG4gICAgfSBjYXRjaCAoZSkge1xuICAgICAgICBpbmZvID0gbnVsbDtcbiAgICB9XG4gICAgaWYgKCFpbmZvIHx8ICFpbmZvLnV1aWQpIHtcbiAgICAgICAgbGV0IGhpbnQgPSBidWlsdGluID8gJ++8m+WPr+eUqCBhc3NldF9saXN0KHBhdHRlcm49XCJkYjovL2ludGVybmFsL2RlZmF1bHRfcHJlZmFiLyoqLyoucHJlZmFiXCIpIOafpeeci+WFqOmDqOWGhee9ruaooeadvycgOiAnJztcbiAgICAgICAgaWYgKGJ1aWx0aW4pIHtcbiAgICAgICAgICAgIC8vIDMuOCDlhoXnva7mqKHmnb/nu53lpKflpJrmlbDlnKggdWkv44CBM2Qv44CBbGlnaHQvIOWtkOebruW9leS4i++8jOijuOefreWQjeWfuuacrOS4jeWtmOWcqO+8m+aOoua1i+WRveS4reaXtuebtOaOpee7meWHuuato+ehruWGmeazlVxuICAgICAgICAgICAgY29uc3Qgc2hvcnQgPSBidWlsdGluLnRyaW0oKS5yZXBsYWNlKC9edWlcXC8vaSwgJycpO1xuICAgICAgICAgICAgZm9yIChjb25zdCBkaXIgb2YgWyd1aScsICczZCcsICdsaWdodCddKSB7XG4gICAgICAgICAgICAgICAgdHJ5IHtcbiAgICAgICAgICAgICAgICAgICAgY29uc3QgYWx0ID0gYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChBU1NFVF9EQiwgJ3F1ZXJ5LWFzc2V0LWluZm8nLCBgZGI6Ly9pbnRlcm5hbC9kZWZhdWx0X3ByZWZhYi8ke2Rpcn0vJHtzaG9ydH0ucHJlZmFiYCk7XG4gICAgICAgICAgICAgICAgICAgIGlmIChhbHQgJiYgYWx0LnV1aWQpIHtcbiAgICAgICAgICAgICAgICAgICAgICAgIGhpbnQgPSBg77yb6K+l5qih5p2/5ZyoICR7ZGlyfS8g5a2Q55uu5b2V5LiL77yM5q2j56Gu5YaZ5rOV5pivIGJ1aWx0aW49XCIke2Rpcn0vJHtzaG9ydH1cImA7XG4gICAgICAgICAgICAgICAgICAgICAgICBicmVhaztcbiAgICAgICAgICAgICAgICAgICAgfVxuICAgICAgICAgICAgICAgIH0gY2F0Y2ggKGUpIHtcbiAgICAgICAgICAgICAgICAgICAgLy8g5o6i5rWL5aSx6LSl5LiN5b2x5ZON5Y6f5pys55qE5oql6ZSZXG4gICAgICAgICAgICAgICAgfVxuICAgICAgICAgICAgfVxuICAgICAgICB9XG4gICAgICAgIHRocm93IG5ldyBFcnJvcihg5om+5LiN5YiwIHByZWZhYiDotYTkuqc6ICR7dGFyZ2V0fSR7aGludH1gKTtcbiAgICB9XG4gICAgaWYgKGluZm8udHlwZSAmJiBpbmZvLnR5cGUgIT09ICdjYy5QcmVmYWInKSB7XG4gICAgICAgIHRocm93IG5ldyBFcnJvcihg55uu5qCH6LWE5Lqn5LiN5pivIHByZWZhYu+8iCR7aW5mby50eXBlfe+8iTogJHtpbmZvLnVybCB8fCB0YXJnZXR9YCk7XG4gICAgfVxuICAgIGNvbnN0IHVybDogc3RyaW5nID0gaW5mby51cmwgfHwgdGFyZ2V0O1xuICAgIHJldHVybiB7IHV1aWQ6IGluZm8udXVpZCwgdXJsLCBuYW1lOiBiYXNlbmFtZSh1cmwpLnJlcGxhY2UoL1xcLnByZWZhYiQvaSwgJycpIH07XG59XG5cbmNvbnN0IG5vZGVDcmVhdGU6IE9wZXJhdGlvbkRlZmluaXRpb24gPSB7XG4gICAgbmFtZTogJ25vZGUuY3JlYXRlJyxcbiAgICB0aXRsZTogJ+WIm+W7uuiKgueCuScsXG4gICAgZGVzY3JpcHRpb246ICfpgJrov4cgc2NlbmUvY3JlYXRlLW5vZGUg5Yib5bu66IqC54K577yM6LWw57yW6L6R5ZmoIHVuZG8g5L2T57O744CC5LiJ56eN55So5rOV77yaMSkg6buY6K6k5bu656m66IqC54K577yIbW9kZT0yZCDkv53or4HlkKsgVUlUcmFuc2Zvcm3jgIEzZCDkv53or4HkuI3lkKvvvIxhdXRvIOi3n+maj+e8lui+keWZqO+8ie+8mzIpIGJ1aWx0aW495YaF572u5qih5p2/55+t5ZCN77yM5pig5bCE5YiwIGRiOi8vaW50ZXJuYWwvZGVmYXVsdF9wcmVmYWIvPOefreWQjT4ucHJlZmFi77yM5LiA5q2l5a6e5L6L5YyW5a6M5pW05qih5p2/77yI5ZCr5a2Q6IqC54K55LiO6buY6K6k6LWE5rqQ5byV55So77yJ77yb5bi455So5qih5p2/6YO95bim5a2Q55uu5b2V5YmN57yA4oCU4oCUVUkg55SoIHVpL0J1dHRvbuOAgXVpL0xhYmVs44CBdWkvU3ByaXRl44CBdWkvQ2FudmFz44CBdWkvTGF5b3V044CBdWkvU2Nyb2xsVmlldyDnrYnvvIjopoHmsYLlnLrmma/lt7LmnIkgQ2FudmFz77yJ77yMM0Qg55SoIDNkL0N1YmXjgIEzZC9TcGhlcmXvvIznga/lhYnnlKggbGlnaHQvUG9pbnQgTGlnaHTvvJvoo7jnn63lkI0gQnV0dG9u44CBTGFiZWzjgIFTcHJpdGUg5LiN5a2Y5Zyo77yM5Lya5oql44CM5om+5LiN5YiwIHByZWZhYiDotYTkuqfjgI3vvJvlhajph4/liJfooajnlKggYXNzZXRfbGlzdChwYXR0ZXJuPVwiZGI6Ly9pbnRlcm5hbC9kZWZhdWx0X3ByZWZhYi8qKi8qLnByZWZhYlwiKSDmn6Xor6LvvJszKSBwcmVmYWI95Lu75oSP6aKE5Yi25L2T77yIZGI6Ly8gdXJsIOaIliB1dWlk77yJ77yM5oqK5bey5pyJIHByZWZhYiDlrp7kvovljJbov5vlnLrmma/jgILms6jmhI/vvJpwYXJlbnQ96IqC54K5IFVVSUTjgIFAcm9vdO+8iOm7mOiupO+8ieaIliBAc2VsZWN0aW9u77yM55uu5qCH5peg5pWI5pe25ouS57ud44CC5YaZ5ZCO5Zue6K+75a6e6ZmF54i257qn77yba2V5IOWPr+WcqOWQjOS4gOaWh+aho+mHjeWkjeijhemFjeOAguaooeadv+aooeW8j+i/lOWbnuWAvOWQqyBub2Rlczpbe25hbWUsdXVpZCxwYXJlbnQsY29tcG9uZW50c31dIOe7k+aehOWMluWtkOagke+8iOeItuWcqOWJjeOAgWNvbXBvbmVudHMg5piv57G75Z6L5ZCN77yJ77yMYmF0Y2gucnVuIOmHjOeUqCBcIiROLm5vZGVzW2ldLnV1aWRcIiDlvJXnlKjlrZDoioLngrnvvIzml6DpnIDop6PmnpAgc3VidHJlZSDmlofmnKwnLFxuICAgIHBhcmFtczoge1xuICAgICAgICBuYW1lOiAn6IqC54K55ZCN77yM57y655yB5pe256m66IqC54K555SoIE1DUF9Ob2Rl44CB5qih5p2/5qih5byP55So5qih5p2/5ZCN77yI5bm25oyJ54i26IqC54K555Sf5oiQ5LiN6YeN5ZCN5ZCN5a2X77yJJyxcbiAgICAgICAgcGFyZW50OiAn54i26IqC54K5IFVVSUTjgIFAcm9vdO+8iOm7mOiupO+8ieaIliBAc2VsZWN0aW9uJyxcbiAgICAgICAga2V5OiAn5paH5qGj5YaF56iz5a6a5qCH6K+G77yM5Y+v6YeN5aSN6L+Q6KGM77yM5Yay56qB5pe25YGc5q2iJyxcbiAgICAgICAgbW9kZTogJ+epuuiKgueCueiHquWKqOOAgTJkIOaIliAzZCDmqKHlvI8nLFxuICAgICAgICBidWlsdGluOiAn5YaF572u5qih5p2/55+t5ZCN77yM5pig5bCE5YiwIGRiOi8vaW50ZXJuYWwvZGVmYXVsdF9wcmVmYWIvPGJ1aWx0aW4+LnByZWZhYu+8m+W4uOeUqOaooeadv+mDveW4puWtkOebruW9leWJjee8gO+8mnVpL0J1dHRvbuOAgXVpL0xhYmVs44CBdWkvU3ByaXRl44CBdWkvQ2FudmFz44CBdWkvTGF5b3V044CBdWkvU2Nyb2xsVmlld+OAgTNkL0N1YmXjgIEzZC9TcGhlcmXjgIFsaWdodC9Qb2ludCBMaWdodO+8m+ijuOefreWQjSBCdXR0b27jgIFMYWJlbOOAgVNwcml0ZSDkuI3lrZjlnKjvvIjpobvlhpkgdWkvQnV0dG9uIOetie+8ie+8m+S4jiBwcmVmYWIg5LqM6YCJ5LiA77yb5YWo6ZuG55SoIGFzc2V0X2xpc3QocGF0dGVybj1cImRiOi8vaW50ZXJuYWwvZGVmYXVsdF9wcmVmYWIvKiovKi5wcmVmYWJcIikg5p+lJyxcbiAgICAgICAgcHJlZmFiOiAn5Lu75oSPIHByZWZhYiDotYTkuqfvvIhkYjovLyB1cmwg5oiWIHV1aWTvvInvvIzlrp7kvovljJbov5vlnLrmma/vvIzkuI4gYnVpbHRpbiDkuozpgInkuIAnLFxuICAgIH0sXG4gICAgc2NoZW1hOiB7XG4gICAgICAgIHR5cGU6ICdvYmplY3QnLFxuICAgICAgICBwcm9wZXJ0aWVzOiB7XG4gICAgICAgICAgICBuYW1lOiB7IHR5cGU6ICdzdHJpbmcnLCBkZXNjcmlwdGlvbjogJ+iKgueCueWQjScgfSxcbiAgICAgICAgICAgIHBhcmVudDoge1xuICAgICAgICAgICAgICAgIHR5cGU6ICdzdHJpbmcnLFxuICAgICAgICAgICAgICAgIGRlc2NyaXB0aW9uOiAn54i26IqC54K5IFVVSUTjgIFAcm9vdO+8iOm7mOiupO+8ieaIliBAc2VsZWN0aW9u44CC5peg5pWI5pe25YGc5q2i44CCJyxcbiAgICAgICAgICAgIH0sXG4gICAgICAgICAgICBrZXk6IHsgdHlwZTonc3RyaW5nJyxtaW5MZW5ndGg6MSxtYXhMZW5ndGg6MTYwIH0sXG4gICAgICAgICAgICBtb2RlOiB7IHR5cGU6J3N0cmluZycsIGVudW06WydhdXRvJywnMmQnLCczZCddLCBkZXNjcmlwdGlvbjon56m66IqC54K55piO56Gu6K6+572uIFVJVHJhbnNmb3JtIOeahOacieaXoO+8m+aooeadv+S/neaMgeiHqui6q+e7hOS7tuOAgicgfSxcbiAgICAgICAgICAgIGJ1aWx0aW46IHtcbiAgICAgICAgICAgICAgICB0eXBlOiAnc3RyaW5nJyxcbiAgICAgICAgICAgICAgICBkZXNjcmlwdGlvbjogJ+WGhee9ruaooeadv+efreWQje+8jOaYoOWwhOWIsCBkYjovL2ludGVybmFsL2RlZmF1bHRfcHJlZmFiLzxidWlsdGluPi5wcmVmYWLvvIzluLjnlKjmqKHmnb/pg73luKblrZDnm67lvZXliY3nvIDvvJp1aS9CdXR0b27jgIF1aS9MYWJlbOOAgXVpL1Nwcml0ZeOAgXVpL0NhbnZhc+OAgXVpL0xheW91dOOAgTNkL0N1YmXjgIFsaWdodC9Qb2ludCBMaWdodO+8m+ijuOefreWQjSBCdXR0b27jgIFMYWJlbOOAgVNwcml0ZSDkuI3lrZjlnKjvvIjpobvlhpkgdWkvQnV0dG9uIOetie+8ie+8m+S4jiBwcmVmYWIg5LqM6YCJ5LiAJyxcbiAgICAgICAgICAgIH0sXG4gICAgICAgICAgICBwcmVmYWI6IHtcbiAgICAgICAgICAgICAgICB0eXBlOiAnc3RyaW5nJyxcbiAgICAgICAgICAgICAgICBkZXNjcmlwdGlvbjogJ+S7u+aEjyBwcmVmYWIg6LWE5Lqn77yIZGI6Ly8gdXJsIOaIliB1dWlk77yJ77yM5a6e5L6L5YyW6L+b5Zy65pmv77yM5LiOIGJ1aWx0aW4g5LqM6YCJ5LiAJyxcbiAgICAgICAgICAgIH0sXG4gICAgICAgIH0sXG4gICAgICAgIGFkZGl0aW9uYWxQcm9wZXJ0aWVzOiBmYWxzZSxcbiAgICB9LFxuICAgIGFzeW5jIHJ1bihwYXJhbXMpIHtcbiAgICAgICAgY29uc3QgYnVpbHRpbiA9IHBpY2tTdHJpbmcocGFyYW1zLCAnYnVpbHRpbicsICcnKS50cmltKCk7XG4gICAgICAgIGNvbnN0IHByZWZhYiA9IHBpY2tTdHJpbmcocGFyYW1zLCAncHJlZmFiJywgJycpLnRyaW0oKTtcbiAgICAgICAgY29uc3QgcmF3UGFyZW50ID0gcGlja1N0cmluZyhwYXJhbXMsICdwYXJlbnQnLCAnJykudHJpbSgpO1xuICAgICAgICBjb25zdCB0ZW1wbGF0ZSA9IGF3YWl0IHJlc29sdmVQcmVmYWJBc3NldChidWlsdGluLCBwcmVmYWIpO1xuICAgICAgICBjb25zdCBtb2RlID0gcGFyYW1zLm1vZGUgPz8gJ2F1dG8nO1xuICAgICAgICBpZiAoIVsnYXV0bycsJzJkJywnM2QnXS5pbmNsdWRlcyhtb2RlKSkgdGhyb3cgbmV3IEVycm9yKCdtb2RlIOW/hemhu+S4uiBhdXRv44CBMmQg5oiWIDNkJyk7XG4gICAgICAgIGNvbnN0IGluaXRpYWwgPSBhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KFNDRU5FLCdxdWVyeS1ub2RlLXRyZWUnKTtcbiAgICAgICAgY29uc3QgZG9jdW1lbnRJZCA9IHVud3JhcChpbml0aWFsPy51dWlkKTtcbiAgICAgICAgcmV0dXJuIHdpdGhNYW5hZ2VkTm9kZShFZGl0b3IuUHJvamVjdD8ucGF0aCB8fCAnJyxkb2N1bWVudElkLHBhcmFtcy5rZXksIGFzeW5jIChleGlzdGluZyxzYXZlKT0+e1xuICAgICAgICBpZigocGFyYW1zIGFzIGFueSlbcmV0cnlPbmx5XSYmIWV4aXN0aW5nKXRocm93IG5ldyBFcnJvcign6YeN6K+V5pe25pyq5om+5Yiw5LiK5qyh6KOF6YWN55qE6IqC54K55qCH6K+GJyk7XG4gICAgICAgIGNvbnN0IGJlZm9yZSA9IHBhcmFtcy5rZXkgPyBhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KFNDRU5FLCdxdWVyeS1ub2RlLXRyZWUnKSA6IGluaXRpYWw7XG4gICAgICAgIGlmKHVud3JhcChiZWZvcmU/LnV1aWQpIT09ZG9jdW1lbnRJZCkgdGhyb3cgbmV3IEVycm9yKCfnrYnlvoXoioLngrnlhpnlhaXmnJ/pl7TmlofmoaPlt7LliIfmjaInKTtcbiAgICAgICAgY29uc3Qge3BhcmVudCxwYXJlbnRTb3VyY2Usbm9kZTpwYXJlbnROb2RlfT1wYXJlbnRUYXJnZXQoYmVmb3JlLHJhd1BhcmVudCxnZXRTZWxlY3RlZE5vZGVVdWlkcyk7XG5cbiAgICAgICAgY29uc3QgcmF3TmFtZSA9IHBpY2tTdHJpbmcocGFyYW1zLCAnbmFtZScsICcnKTtcbiAgICAgICAgbGV0IG5hbWUgPSByYXdOYW1lIHx8ICh0ZW1wbGF0ZSA/IHRlbXBsYXRlLm5hbWUgOiAnJykgfHwgJ01DUF9Ob2RlJztcbiAgICAgICAgLy8g5LiO57yW6L6R5Zmo6I+c5Y2V5LiA6Ie077ya5qih5p2/5qih5byP5LiL5oyJ54i26IqC54K555Sf5oiQ5LiN6YeN5ZCN55qE5ZCN5a2XXG4gICAgICAgIGlmICh0ZW1wbGF0ZSAmJiAhcmF3TmFtZSAmJiBwYXJlbnQgJiYgIXBhcmFtcy5rZXkpIHtcbiAgICAgICAgICAgIHRyeSB7XG4gICAgICAgICAgICAgICAgY29uc3QgYXZhaWxhYmxlID0gYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChTQ0VORSwgJ2dlbmVyYXRlLWF2YWlsYWJsZS1uYW1lJywgbmFtZSwgcGFyZW50KTtcbiAgICAgICAgICAgICAgICBpZiAodHlwZW9mIGF2YWlsYWJsZSA9PT0gJ3N0cmluZycgJiYgYXZhaWxhYmxlKSBuYW1lID0gYXZhaWxhYmxlO1xuICAgICAgICAgICAgfSBjYXRjaCAoZSkge1xuICAgICAgICAgICAgICAgIC8vIOivpea2iOaBr+S4jeWPr+eUqOaXtuS/neaMgeWOn+WQje+8jOmHjeWQjeS4jeW9seWTjeWIm+W7ulxuICAgICAgICAgICAgfVxuICAgICAgICB9XG5cbiAgICAgICAgY29uc3Qgc2lnbmF0dXJlPUpTT04uc3RyaW5naWZ5KFtwYXJlbnQsbmFtZSxtb2RlLHRlbXBsYXRlPy51dWlkfHwnJ10pO1xuICAgICAgICBpZiAoZXhpc3RpbmcgJiYgZXhpc3Rpbmcuc2lnbmF0dXJlIT09c2lnbmF0dXJlKSB0aHJvdyBuZXcgRXJyb3IoJ+eos+Wumuagh+ivhuW3suWFs+iBlOS4jeWQjOWPguaVsO+8jOaLkue7nemHjeeUqCcpO1xuICAgICAgICBpZiAocGFyYW1zLmtleSAmJiAhZXhpc3RpbmcgJiYgKHBhcmVudE5vZGUuY2hpbGRyZW58fFtdKS5zb21lKChjOmFueSk9PnVud3JhcChjLm5hbWUpPT09bmFtZSkpXG4gICAgICAgICAgICB0aHJvdyBuZXcgRXJyb3IoJ+W3suWtmOWcqOWQjOWQjeiKgueCueS4lOaXoOazleehruiupOW9kuWxnu+8jOaLkue7nemHjeWkjeWIm+W7uu+8micrbmFtZSk7XG4gICAgICAgIGNvbnN0IG9wdGlvbnM6IGFueSA9IHsgbmFtZSwgcGFyZW50IH07XG4gICAgICAgIGlmIChtb2RlIT09J2F1dG8nKSBvcHRpb25zLmF1dG9BZGFwdFRvQ3JlYXRlPWZhbHNlO1xuICAgICAgICBpZiAodGVtcGxhdGUpIHtcbiAgICAgICAgICAgIG9wdGlvbnMuYXNzZXRVdWlkID0gdGVtcGxhdGUudXVpZDtcbiAgICAgICAgICAgIG9wdGlvbnMuc25hcHNob3QgPSB0cnVlO1xuICAgICAgICAgICAgLy8g5LiO57yW6L6R5Zmo6I+c5Y2V5LiA6Ie077yaVUkg5qih5p2/6KaB5rGC5Zy65pmv6YeM5pyJIENhbnZhc++8iENhbnZhcyDmqKHmnb/mnKzouqvpmaTlpJbvvIlcbiAgICAgICAgICAgIGlmIChidWlsdGluLnRvTG93ZXJDYXNlKCkuc3RhcnRzV2l0aCgndWkvJykgJiYgdGVtcGxhdGUubmFtZS50b0xvd2VyQ2FzZSgpICE9PSAnY2FudmFzJykge1xuICAgICAgICAgICAgICAgIG9wdGlvbnMuY2FudmFzUmVxdWlyZWQgPSB0cnVlO1xuICAgICAgICAgICAgfVxuICAgICAgICB9XG5cbiAgICAgICAgbGV0IHV1aWQgPSBleGlzdGluZz8udXVpZCB8fCAnJztcbiAgICAgICAgdHJ5IHtcbiAgICAgICAgICAgIGlmKCF1dWlkKSB1dWlkID0gYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChTQ0VORSwgJ2NyZWF0ZS1ub2RlJywgb3B0aW9ucyk7XG4gICAgICAgIH0gY2F0Y2ggKGU6IGFueSkge1xuICAgICAgICAgICAgY29uc3QgaGludCA9IG9wdGlvbnMuY2FudmFzUmVxdWlyZWRcbiAgICAgICAgICAgICAgICA/ICfvvJt1aS8qIOaooeadv+imgeaxguWcuuaZr+WFiOaciSBDYW52YXPvvIzlj6/lhYggbm9kZV9jcmVhdGUoYnVpbHRpbj1cIkNhbnZhc1wiKSdcbiAgICAgICAgICAgICAgICA6ICcnO1xuICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKGBjcmVhdGUtbm9kZSDlpLHotKU6ICR7ZT8ubWVzc2FnZSB8fCBlfSR7aGludH1gKTtcbiAgICAgICAgfVxuXG4gICAgICAgIGlmKCF1dWlkKSB0aHJvdyBuZXcgRXJyb3IoJ+WIm+W7uuacqui/lOWbnuiKgueCueagh+ivhu+8jOivt+aguOWvueWcuuaZr+WQjumHjeivlScpO1xuICAgICAgICBjb25zdCBjb25maXJtPWFzeW5jKCk9PntcbiAgICAgICAgICAgIGNvbnN0IHRyZWU9YXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChTQ0VORSwncXVlcnktbm9kZS10cmVlJyk7XG4gICAgICAgICAgICBjb25zdCBoaXQ9bG9jYXRpb24odHJlZSx1dWlkKTtcbiAgICAgICAgICAgIGlmKCFoaXQgfHwgdW53cmFwKHRyZWU/LnV1aWQpIT09ZG9jdW1lbnRJZCB8fCB1bndyYXAoaGl0LnBhcmVudD8udXVpZCkhPT1wYXJlbnQgfHxcbiAgICAgICAgICAgICAgICAocGFyYW1zLmtleSAmJiB1bndyYXAoaGl0Lm5vZGUubmFtZSkhPT1uYW1lKSkge1xuICAgICAgICAgICAgICAgIHRocm93IE9iamVjdC5hc3NpZ24obmV3IEVycm9yKCfoioLngrnjgIHlrp7pmYXniLbnuqfmiJbmlofmoaPkuI7or7fmsYLkuI3nrKbvvIzor7fmoLjlr7nlnLrmma8nKSx7XG4gICAgICAgICAgICAgICAgICAgIGRhdGE6e3V1aWQsZXhwZWN0ZWRQYXJlbnQ6cGFyZW50LGFjdHVhbFBhcmVudDp1bndyYXAoaGl0Py5wYXJlbnQ/LnV1aWQpfHxudWxsLHZlcmlmaWVkOmZhbHNlfVxuICAgICAgICAgICAgICAgIH0pO1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgcmV0dXJuIGhpdC5ub2RlO1xuICAgICAgICB9O1xuICAgICAgICBsZXQgZm91bmQ9YXdhaXQgY29uZmlybSgpO1xuICAgICAgICBsZXQgY29tcHM9cmVhZE5vZGVDb21wb25lbnRzKGZvdW5kKTtcbiAgICAgICAgY29uc3QgdWk9Y29tcHMuZmluZChjPT5jLnR5cGU9PT0nY2MuVUlUcmFuc2Zvcm0nKTtcbiAgICAgICAgaWYgKCF0ZW1wbGF0ZSAmJiBtb2RlIT09J2F1dG8nICYmICEhdWkhPT0obW9kZT09PScyZCcpKSB7XG4gICAgICAgICAgICBpZihleGlzdGluZykgdGhyb3cgbmV3IEVycm9yKCfmiZjnrqHoioLngrnnu4Tku7blt7Looqvkv67mlLnvvIzmi5Lnu53ph43nlKgnKTtcbiAgICAgICAgICAgIGlmKHVpKSBhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KFNDRU5FLCdyZW1vdmUtY29tcG9uZW50Jyx7dXVpZDp1aS51dWlkfSk7XG4gICAgICAgICAgICBlbHNlIGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoU0NFTkUsJ2NyZWF0ZS1jb21wb25lbnQnLHt1dWlkLGNvbXBvbmVudDonY2MuVUlUcmFuc2Zvcm0nfSk7XG4gICAgICAgICAgICBmb3VuZD1hd2FpdCBjb25maXJtKCk7XG4gICAgICAgICAgICBjb21wcz1yZWFkTm9kZUNvbXBvbmVudHMoZm91bmQpO1xuICAgICAgICAgICAgaWYoY29tcHMuc29tZShjPT5jLnR5cGU9PT0nY2MuVUlUcmFuc2Zvcm0nKSE9PShtb2RlPT09JzJkJykpXG4gICAgICAgICAgICAgICAgdGhyb3cgT2JqZWN0LmFzc2lnbihuZXcgRXJyb3IoJ+iKgueCueW3suWIm+W7uuS9huaooeW8j+agoemqjOWksei0pScpLHtkYXRhOnt1dWlkLG1vZGUsdmVyaWZpZWQ6ZmFsc2V9fSk7XG4gICAgICAgIH1cbiAgICAgICAgY29uc3QgaGFzVUlUcmFuc2Zvcm0gPSBjb21wcy5zb21lKChjOiBhbnkpID0+IGMudHlwZSA9PT0gJ2NjLlVJVHJhbnNmb3JtJyk7XG4gICAgICAgIGlmKCFleGlzdGluZyAmJiBzYXZlKSBhd2FpdCBzYXZlKHt1dWlkLHNpZ25hdHVyZX0pO1xuICAgICAgICBjb25zdCByZXN1bHQ6IGFueSA9IHsgdXVpZCwgbmFtZTp1bndyYXAoZm91bmQubmFtZSl8fG5hbWUsIHBhcmVudCwgYWN0dWFsUGFyZW50OnBhcmVudCxcbiAgICAgICAgICAgIHJldXNlZDohIWV4aXN0aW5nLCB2ZXJpZmllZDp0cnVlLHBhcmVudFNvdXJjZSxjb21wb25lbnRzOmNvbXBzLGhhc1VJVHJhbnNmb3JtIH07XG4gICAgICAgIGlmICh0ZW1wbGF0ZSkge1xuICAgICAgICAgICAgcmVzdWx0LnNvdXJjZSA9IGJ1aWx0aW4gPyAnYnVpbHRpbi10ZW1wbGF0ZScgOiAncHJlZmFiJztcbiAgICAgICAgICAgIHJlc3VsdC50ZW1wbGF0ZSA9IHRlbXBsYXRlLnVybDtcbiAgICAgICAgICAgIHJlc3VsdC50ZW1wbGF0ZVV1aWQgPSB0ZW1wbGF0ZS51dWlkO1xuICAgICAgICAgICAgcmVzdWx0Lm5vZGVDb3VudCA9IGNvdW50Tm9kZXMoZm91bmQpO1xuICAgICAgICAgICAgcmVzdWx0LnN1YnRyZWUgPSBmb3JtYXROb2RlVHJlZShmb3VuZCk7XG4gICAgICAgICAgICAvLyDnu5PmnoTljJblrZDmoJHvvIjniLblnKjliY3vvInvvJpiYXRjaC5ydW4g6YeM55SoIFwiJE4ubm9kZXNbaV0udXVpZFwiIOebtOaOpeW8leeUqOWtkOiKgueCue+8jOS4jeW/heato+WImeino+aekCBzdWJ0cmVlIOaWh+acrFxuICAgICAgICAgICAgcmVzdWx0Lm5vZGVzID0gY29sbGVjdE5vZGVzKGZvdW5kLCBwYXJlbnQgfHwgbnVsbCk7XG4gICAgICAgIH1cbiAgICAgICAgcmV0dXJuIHJlc3VsdDtcbiAgICAgICAgfSk7XG4gICAgfSxcbn07XG5cbmNvbnN0IG5vZGVEZWxldGU6IE9wZXJhdGlvbkRlZmluaXRpb24gPSB7XG4gICAgbmFtZTogJ25vZGUuZGVsZXRlJyxcbiAgICB0aXRsZTogJ+WIoOmZpOiKgueCuScsXG4gICAgZGVzY3JpcHRpb246ICfpgJrov4cgc2NlbmUvcmVtb3ZlLW5vZGUg5Yig6Zmk5oyH5a6a6IqC54K544CC5Yig6Zmk5bGC57qn566h55CG5Zmo5Lit5b2T5YmN6YCJ5Lit55qE6IqC54K56aG75pi+5byP5LygIHV1aWQ9XCJAc2VsZWN0aW9uXCInLFxuICAgIHBhcmFtczoge1xuICAgICAgICB1dWlkOiAn6IqC54K5IHV1aWTvvIjlpJrkuKrnlKjpgJflj7fliIbpmpTvvInvvIzmiJYgQHNlbGVjdGlvbiDliKDpmaTlvZPliY3pgInkuK3oioLngrknLFxuICAgIH0sXG4gICAgc2NoZW1hOiB7XG4gICAgICAgIHR5cGU6ICdvYmplY3QnLFxuICAgICAgICBwcm9wZXJ0aWVzOiB7XG4gICAgICAgICAgICB1dWlkOiB7IHR5cGU6ICdzdHJpbmcnLCBtaW5MZW5ndGg6IDEsIGRlc2NyaXB0aW9uOiAn6IqC54K5IHV1aWTvvIjlpJrkuKrnlKjpgJflj7fliIbpmpTvvInvvIzmiJYgQHNlbGVjdGlvbiDliKDpmaTlvZPliY3pgInkuK3oioLngrknIH0sXG4gICAgICAgIH0sXG4gICAgICAgIHJlcXVpcmVkOiBbJ3V1aWQnXSxcbiAgICAgICAgYWRkaXRpb25hbFByb3BlcnRpZXM6IGZhbHNlLFxuICAgIH0sXG4gICAgYXN5bmMgcnVuKHBhcmFtcykge1xuICAgICAgICBjb25zdCByYXcgPSBwaWNrU3RyaW5nKHBhcmFtcywgJ3V1aWQnLCAnJykudHJpbSgpO1xuICAgICAgICBjb25zdCBzb3VyY2UgPSByYXcgPT09ICdAc2VsZWN0aW9uJyA/ICdzZWxlY3Rpb24nIDogJ3BhcmFtcyc7XG4gICAgICAgIGNvbnN0IGxpc3QgPSBzb3VyY2UgPT09ICdzZWxlY3Rpb24nID8gZ2V0U2VsZWN0ZWROb2RlVXVpZHMoKSA6IHJhdy5zcGxpdCgnLCcpLm1hcCgoaWQpID0+IGlkLnRyaW0oKSk7XG4gICAgICAgIGlmICghbGlzdC5sZW5ndGgpIHRocm93IG5ldyBFcnJvcigndXVpZCDmjIflrprkuLogQHNlbGVjdGlvbu+8jOS9huW9k+WJjeayoeaciemAieS4reS7u+S9leiKgueCuScpO1xuICAgICAgICBpZiAobGlzdC5zb21lKChpZCkgPT4gIWlkIHx8IGlkID09PSAnQHNlbGVjdGlvbicpKSB7XG4gICAgICAgICAgICB0aHJvdyBuZXcgRXJyb3IoJ3V1aWQg6aG75Li66Z2e56m66IqC54K5IHV1aWTjgIHpgJflj7fliIbpmpTnmoQgdXVpZCDliJfooajmiJbljZXni6znmoQgQHNlbGVjdGlvbicpO1xuICAgICAgICB9XG4gICAgICAgIGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoU0NFTkUsICdyZW1vdmUtbm9kZScsIHsgdXVpZDogbGlzdC5sZW5ndGggPT09IDEgPyBsaXN0WzBdIDogbGlzdCB9KTtcbiAgICAgICAgcmV0dXJuIHsgcmVtb3ZlZDogbGlzdCwgc291cmNlIH07XG4gICAgfSxcbn07XG5cbmFzeW5jIGZ1bmN0aW9uIHN1Ym1pdFByb3BlcnR5KGl0ZW06IHsgdXVpZDogc3RyaW5nOyBwYXRoOiBzdHJpbmc7IGR1bXA6IGFueSB9KTogUHJvbWlzZTxib29sZWFuPiB7XG4gICAgY29uc3QgYWNjZXB0ZWQgPSBhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KFNDRU5FLCAnc2V0LXByb3BlcnR5JywgaXRlbSk7XG4gICAgaWYgKGFjY2VwdGVkID09PSBmYWxzZSkge1xuICAgICAgICB0aHJvdyBuZXcgRXJyb3IoYOe8lui+keWZqOaLkue7neWGmeWFpeWxnuaApyAke2l0ZW0udXVpZH0gLyAke2l0ZW0ucGF0aH1gKTtcbiAgICB9XG4gICAgcmV0dXJuIGFjY2VwdGVkID09PSB0cnVlO1xufVxuXG4vKiog5rK/57yW6L6R5Zmo5aSW55qE5byV5pOO6YCa6YGT5qC45a+55a6e6ZmF5YC877yb5rKh5pyJ56Gu6K6k55qE5YaZ5YWl5LiN5b6X5b2T5oiQ5oiQ5Yqf44CCICovXG5hc3luYyBmdW5jdGlvbiB2ZXJpZnlQcm9wZXJ0eVdyaXRlKHV1aWQ6IHN0cmluZywgcGF0aDogc3RyaW5nLCB2YWx1ZTogYW55KTogUHJvbWlzZTx2b2lkPiB7XG4gICAgY29uc3QgbWF0Y2ggPSAvXig/OmNvbXBvbmVudHN8X19jb21wc19fKVxcLihcXGQrKVxcLiguKykkLy5leGVjKHBhdGgpO1xuICAgIGNvbnN0IHJlcGx5ID0gYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChTQ0VORSwgJ2V4ZWN1dGUtc2NlbmUtc2NyaXB0Jywge1xuICAgICAgICBuYW1lOiBwYWNrYWdlSlNPTi5uYW1lLFxuICAgICAgICBtZXRob2Q6ICdyZWFkQ29tcG9uZW50UHJvcGVydHknLFxuICAgICAgICBhcmdzOiBbdXVpZCwgbWF0Y2ggPyBtYXRjaFsxXSA6ICdub2RlJywgbWF0Y2ggPyBtYXRjaFsyXSA6IHBhdGgsIHZhbHVlXSxcbiAgICB9KTtcbiAgICBpZiAocmVwbHk/Lm9rICE9PSB0cnVlIHx8IHR5cGVvZiByZXBseS5tYXRjaGVzICE9PSAnYm9vbGVhbicpIHtcbiAgICAgICAgdGhyb3cgbmV3IEVycm9yKGDlt7Lmj5DkuqQgJHt1dWlkfSAvICR7cGF0aH3vvIzml6Dms5Xlm57or7vnoa7orqTvvJoke3JlcGx5Py5lcnJvciB8fCAn6K+36YeN6L295omp5bGV5Lul5Yqg6L295pyA5paw5Zy65pmv6ISa5pysJ31gKTtcbiAgICB9XG4gICAgaWYgKCFyZXBseS5tYXRjaGVzKSB0aHJvdyBuZXcgRXJyb3IoYOW3suaPkOS6pCAke3V1aWR9IC8gJHtwYXRofe+8jOWcuuaZr+WunumZheWAvOS4juWGmeWFpeWAvOS4jeS4gOiHtGApO1xufVxuXG5jb25zdCBub2RlTW92ZTogT3BlcmF0aW9uRGVmaW5pdGlvbiA9IHtcbiAgICBuYW1lOiAnbm9kZS5tb3ZlJyxcbiAgICB0aXRsZTogJ+enu+WKqOiKgueCue+8iOa2iOaBr+mAmumBk++8iScsXG4gICAgZGVzY3JpcHRpb246ICfpgJrov4cgc2NlbmUvc2V0LXByb3BlcnR5IOS/ruaUueiKgueCuSBwb3NpdGlvbu+8iOi1sOe8lui+keWZqCB1bmRvIOS9k+ezu++8iScsXG4gICAgcGFyYW1zOiB7XG4gICAgICAgIHV1aWQ6ICfoioLngrkgdXVpZO+8jOeVmeepuuWImeeUqOW9k+WJjemAieS4reiKgueCuScsXG4gICAgICAgIHg6ICd4IOWdkOaghycsXG4gICAgICAgIHk6ICd5IOWdkOaghycsXG4gICAgICAgIHo6ICd6IOWdkOaghycsXG4gICAgfSxcbiAgICBzY2hlbWE6IHtcbiAgICAgICAgdHlwZTogJ29iamVjdCcsXG4gICAgICAgIHByb3BlcnRpZXM6IHtcbiAgICAgICAgICAgIHV1aWQ6IHsgdHlwZTogJ3N0cmluZycsIGRlc2NyaXB0aW9uOiAn6IqC54K5IHV1aWTvvIznlZnnqbrliJnnlKjlvZPliY3pgInkuK3oioLngrknIH0sXG4gICAgICAgICAgICB4OiB7IHR5cGU6ICdudW1iZXInLCBkZXNjcmlwdGlvbjogJ3gg5Z2Q5qCHJyB9LFxuICAgICAgICAgICAgeTogeyB0eXBlOiAnbnVtYmVyJywgZGVzY3JpcHRpb246ICd5IOWdkOaghycgfSxcbiAgICAgICAgICAgIHo6IHsgdHlwZTogJ251bWJlcicsIGRlc2NyaXB0aW9uOiAneiDlnZDmoIcnIH0sXG4gICAgICAgIH0sXG4gICAgICAgIGFkZGl0aW9uYWxQcm9wZXJ0aWVzOiBmYWxzZSxcbiAgICB9LFxuICAgIGFzeW5jIHJ1bihwYXJhbXMpIHtcbiAgICAgICAgbGV0IHV1aWQgPSBwaWNrU3RyaW5nKHBhcmFtcywgJ3V1aWQnLCAnJyk7XG4gICAgICAgIGxldCBzb3VyY2UgPSAncGFyYW1zJztcbiAgICAgICAgaWYgKCF1dWlkKSB7XG4gICAgICAgICAgICBjb25zdCBzZWxlY3RlZCA9IGdldFNlbGVjdGVkTm9kZVV1aWRzKCk7XG4gICAgICAgICAgICB1dWlkID0gc2VsZWN0ZWRbMF0gfHwgJyc7XG4gICAgICAgICAgICBzb3VyY2UgPSAnc2VsZWN0aW9uJztcbiAgICAgICAgfVxuICAgICAgICBpZiAoIXV1aWQpIHtcbiAgICAgICAgICAgIHRocm93IG5ldyBFcnJvcign5rKh5pyJ5oyH5a6a6IqC54K577yM5Lmf5rKh5pyJ6YCJ5Lit5Lu75L2V6IqC54K5Jyk7XG4gICAgICAgIH1cbiAgICAgICAgY29uc3QgcG9zaXRpb24gPSB7XG4gICAgICAgICAgICB4OiBwaWNrTnVtYmVyKHBhcmFtcywgJ3gnLCAwKSxcbiAgICAgICAgICAgIHk6IHBpY2tOdW1iZXIocGFyYW1zLCAneScsIDApLFxuICAgICAgICAgICAgejogcGlja051bWJlcihwYXJhbXMsICd6JywgMCksXG4gICAgICAgIH07XG4gICAgICAgIGNvbnN0IGFjY2VwdGVkID0gYXdhaXQgc3VibWl0UHJvcGVydHkoeyB1dWlkLCBwYXRoOiAncG9zaXRpb24nLCBkdW1wOiB7IHZhbHVlOiBwb3NpdGlvbiB9IH0pO1xuICAgICAgICBpZiAoIWFjY2VwdGVkKSBhd2FpdCB2ZXJpZnlQcm9wZXJ0eVdyaXRlKHV1aWQsICdwb3NpdGlvbicsIHBvc2l0aW9uKTtcbiAgICAgICAgcmV0dXJuIHsgdXVpZCwgc291cmNlLCBwYXRoOiAncG9zaXRpb24nLCBwb3NpdGlvbiwgYXBwbGllZDogdHJ1ZSB9O1xuICAgIH0sXG59O1xuXG5jb25zdCBub2RlTW92ZUVuZ2luZTogT3BlcmF0aW9uRGVmaW5pdGlvbiA9IHtcbiAgICBuYW1lOiAnbm9kZS5tb3ZlLmVuZ2luZScsXG4gICAgdGl0bGU6ICfnp7vliqjoioLngrnvvIjlvJXmk47pgJrpgZPvvIknLFxuICAgIGRlc2NyaXB0aW9uOiAn6YCa6L+H5Zy65pmv6ISa5pys55u05o6l6LCD55So5byV5pOOIEFQSSDorr7nva4gcG9zaXRpb27vvIjkuI3ov5sgdW5kbyDkvZPns7vvvIknLFxuICAgIHBhcmFtczoge1xuICAgICAgICB1dWlkOiAn6IqC54K5IHV1aWTvvIznlZnnqbrliJnnlKjlvZPliY3pgInkuK3oioLngrknLFxuICAgICAgICB4OiAneCDlnZDmoIcnLFxuICAgICAgICB5OiAneSDlnZDmoIcnLFxuICAgICAgICB6OiAneiDlnZDmoIcnLFxuICAgIH0sXG4gICAgc2NoZW1hOiB7XG4gICAgICAgIHR5cGU6ICdvYmplY3QnLFxuICAgICAgICBwcm9wZXJ0aWVzOiB7XG4gICAgICAgICAgICB1dWlkOiB7IHR5cGU6ICdzdHJpbmcnLCBkZXNjcmlwdGlvbjogJ+iKgueCuSB1dWlk77yM55WZ56m65YiZ55So5b2T5YmN6YCJ5Lit6IqC54K5JyB9LFxuICAgICAgICAgICAgeDogeyB0eXBlOiAnbnVtYmVyJywgZGVzY3JpcHRpb246ICd4IOWdkOaghycgfSxcbiAgICAgICAgICAgIHk6IHsgdHlwZTogJ251bWJlcicsIGRlc2NyaXB0aW9uOiAneSDlnZDmoIcnIH0sXG4gICAgICAgICAgICB6OiB7IHR5cGU6ICdudW1iZXInLCBkZXNjcmlwdGlvbjogJ3og5Z2Q5qCHJyB9LFxuICAgICAgICB9LFxuICAgICAgICBhZGRpdGlvbmFsUHJvcGVydGllczogZmFsc2UsXG4gICAgfSxcbiAgICBhc3luYyBydW4ocGFyYW1zKSB7XG4gICAgICAgIGxldCB1dWlkID0gcGlja1N0cmluZyhwYXJhbXMsICd1dWlkJywgJycpO1xuICAgICAgICBsZXQgc291cmNlID0gJ3BhcmFtcyc7XG4gICAgICAgIGlmICghdXVpZCkge1xuICAgICAgICAgICAgY29uc3Qgc2VsZWN0ZWQgPSBnZXRTZWxlY3RlZE5vZGVVdWlkcygpO1xuICAgICAgICAgICAgdXVpZCA9IHNlbGVjdGVkWzBdIHx8ICcnO1xuICAgICAgICAgICAgc291cmNlID0gJ3NlbGVjdGlvbic7XG4gICAgICAgIH1cbiAgICAgICAgaWYgKCF1dWlkKSB7XG4gICAgICAgICAgICB0aHJvdyBuZXcgRXJyb3IoJ+ayoeacieaMh+WumuiKgueCue+8jOS5n+ayoeaciemAieS4reS7u+S9leiKgueCuScpO1xuICAgICAgICB9XG4gICAgICAgIGNvbnN0IHBvc2l0aW9uID0ge1xuICAgICAgICAgICAgeDogcGlja051bWJlcihwYXJhbXMsICd4JywgMCksXG4gICAgICAgICAgICB5OiBwaWNrTnVtYmVyKHBhcmFtcywgJ3knLCAwKSxcbiAgICAgICAgICAgIHo6IHBpY2tOdW1iZXIocGFyYW1zLCAneicsIDApLFxuICAgICAgICB9O1xuICAgICAgICBjb25zdCByZXN1bHQgPSBhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KFNDRU5FLCAnZXhlY3V0ZS1zY2VuZS1zY3JpcHQnLCB7XG4gICAgICAgICAgICBuYW1lOiBwYWNrYWdlSlNPTi5uYW1lLFxuICAgICAgICAgICAgbWV0aG9kOiAnbW92ZU5vZGUnLFxuICAgICAgICAgICAgYXJnczogW3V1aWQsIHBvc2l0aW9uXSxcbiAgICAgICAgfSk7XG4gICAgICAgIHJldHVybiB7IHV1aWQsIHNvdXJjZSwgcG9zaXRpb24sIHNjcmlwdFJlc3VsdDogcmVzdWx0IH07XG4gICAgfSxcbn07XG5cbmNvbnN0IG5vZGVTZXRQcm9wZXJ0eTogT3BlcmF0aW9uRGVmaW5pdGlvbiA9IHtcbiAgICBuYW1lOiAnbm9kZS5zZXRQcm9wZXJ0eScsXG4gICAgdGl0bGU6ICforr7nva7lsZ7mgKfvvIjmtojmga/pgJrpgZPvvIknLFxuICAgIGRlc2NyaXB0aW9uOlxuICAgICAgICAn6YCa6L+HIHNjZW5lL3NldC1wcm9wZXJ0eSDorr7nva7oioLngrnmiJbnu4Tku7blsZ7mgKfvvIjotbDnvJbovpHlmaggdW5kbyDkvZPns7vvvInjgIInICtcbiAgICAgICAgJ3V1aWQg5b+F6aG75piv5b2T5YmN5Zy65pmv5Lit55qE6IqC54K5IHV1aWTjgILnu4Tku7YgY29udGVudFNpemUg5Lya5Zyo5YaZ5YWl5ZCO5Zue6K+777yM5a6e6ZmF5bC65a+45LiN5LiA6Ie05pe26L+U5Zue6ZSZ6K+v44CCJyArXG4gICAgICAgICdwYXRoIOWGmeazle+8muiKgueCueWxnuaAp+ebtOaOpeWGmeWQjeWtl++8iHBvc2l0aW9uIC8gbmFtZSAvIGFjdGl2Ze+8ie+8m+e7hOS7tuWxnuaAp+WGmSBjb21wb25lbnRzLjzntKLlvJU+LjzlsZ7mgKc+77yMJyArXG4gICAgICAgICfntKLlvJXnlKggbm9kZV9saXN0X2NvbXBvbmVudHMg5p+l77yI5aaCIGNvbXBvbmVudHMuMC5zdHJpbmfjgIFjb21wb25lbnRzLjIuY29udGVudFNpemXvvInjgIInICtcbiAgICAgICAgJ3ZhbHVlIOaYr+e6ryBKU09O77yb57uT5p6E5YyW5YC877yIe3gseSx6fS97d2lkdGgsaGVpZ2h0fS97cixnLGIsYX3vvInkvJroh6rliqjor4bliKvmiJAgY2MuVmVjMy9jYy5TaXplL2NjLkNvbG9y44CCJyArXG4gICAgICAgICflvJXnlKjnsbvlnovlsZ7mgKfvvIhAcHJvcGVydHkoTGFiZWwpIOS5i+exu++8ieS8oCB0eXBlPWNjLkxhYmVs44CBdmFsdWU9e1widXVpZFwiOlwi55uu5qCH57uE5Lu25oiW6IqC54K5dXVpZFwife+8mycgK1xuICAgICAgICAn5byV55So57uR5a6a5LyY5YWI55SoIG5vZGVfYmluZF9wcm9wZXJ0ee+8iOiHquWKqOWumuS9jee7hOS7ti/op6PmnpDnm67moIcv5om56YePL+Wbnuivu+mqjOivge+8ieOAgicsXG4gICAgcGFyYW1zOiB7XG4gICAgICAgIHV1aWQ6ICfoioLngrkgdXVpZO+8iOS4jeaUr+aMgei3r+W+hO+8ie+8jOeVmeepuuWImeeUqOW9k+WJjemAieS4reiKgueCuScsXG4gICAgICAgIHBhdGg6ICflsZ7mgKfot6/lvoTvvIzlpoIgcG9zaXRpb27jgIFjb21wb25lbnRzLjAuc3RyaW5nJyxcbiAgICAgICAgdmFsdWU6ICflsZ7mgKflgLzvvIjnuq8gSlNPTu+8iScsXG4gICAgICAgIHR5cGU6ICflj6/pgInjgIJkdW1wIOexu+Wei+WQje+8iGNjLlZlYzMvY2MuU2l6ZS9jYy5Db2xvci9jYy5MYWJlbC9jYy5Ob2Rl4oCm77yJ77yM5LiN5Lyg5pe25oyJIHZhbHVlIOW9oueKtuiHquWKqOivhuWIqycsXG4gICAgICAgIGR1bXA6ICflj6/pgInjgILlrozmlbQgZHVtcCDlr7nosaHvvJvkvKDlhaXlkI7lv73nlaUgdmFsdWUvdHlwZe+8jOeUqOS6juWFnOW6leeJueauiuagvOW8jycsXG4gICAgICAgIHZlcmlmeTon5Y2z5L2/57yW6L6R5Zmo56Gu6K6k5YaZ5YWl5Lmf5by65Yi25Zue6K+7JyxcbiAgICB9LFxuICAgIHNjaGVtYToge1xuICAgICAgICB0eXBlOiAnb2JqZWN0JyxcbiAgICAgICAgcHJvcGVydGllczoge1xuICAgICAgICAgICAgdXVpZDogeyB0eXBlOiAnc3RyaW5nJywgZGVzY3JpcHRpb246ICfoioLngrkgdXVpZO+8iOS4jeaUr+aMgei3r+W+hO+8ie+8jOeVmeepuuWImeeUqOW9k+WJjemAieS4reiKgueCuScgfSxcbiAgICAgICAgICAgIHBhdGg6IHsgdHlwZTogJ3N0cmluZycsIGRlc2NyaXB0aW9uOiAn5bGe5oCn6Lev5b6E77yM5aaCIHBvc2l0aW9u44CBY29tcG9uZW50cy4wLnN0cmluZycgfSxcbiAgICAgICAgICAgIHZhbHVlOiB7IGRlc2NyaXB0aW9uOiAn5bGe5oCn5YC8JyB9LFxuICAgICAgICAgICAgdHlwZTogeyB0eXBlOiAnc3RyaW5nJywgZGVzY3JpcHRpb246ICdkdW1wIOexu+Wei+WQje+8iOWPr+mAie+8iScgfSxcbiAgICAgICAgICAgIGR1bXA6IHsgdHlwZTogJ29iamVjdCcsIGRlc2NyaXB0aW9uOiAn5a6M5pW0IGR1bXAg5a+56LGh77yI5Y+v6YCJ77yM5YWc5bqV55So77yJJyB9LFxuICAgICAgICAgICAgdmVyaWZ5OiB7dHlwZTonYm9vbGVhbid9LFxuICAgICAgICB9LFxuICAgICAgICByZXF1aXJlZDogWydwYXRoJ10sXG4gICAgICAgIGFkZGl0aW9uYWxQcm9wZXJ0aWVzOiBmYWxzZSxcbiAgICB9LFxuICAgIGFzeW5jIHJ1bihwYXJhbXMpIHtcbiAgICAgICAgbGV0IHV1aWQgPSBwaWNrU3RyaW5nKHBhcmFtcywgJ3V1aWQnLCAnJyk7XG4gICAgICAgIGxldCBzb3VyY2UgPSAncGFyYW1zJztcbiAgICAgICAgaWYgKCF1dWlkKSB7XG4gICAgICAgICAgICBjb25zdCBzZWxlY3RlZCA9IGdldFNlbGVjdGVkTm9kZVV1aWRzKCk7XG4gICAgICAgICAgICB1dWlkID0gc2VsZWN0ZWRbMF0gfHwgJyc7XG4gICAgICAgICAgICBzb3VyY2UgPSAnc2VsZWN0aW9uJztcbiAgICAgICAgfVxuICAgICAgICBpZiAoIXV1aWQpIHtcbiAgICAgICAgICAgIHRocm93IG5ldyBFcnJvcign5rKh5pyJ5oyH5a6a6IqC54K577yM5Lmf5rKh5pyJ6YCJ5Lit5Lu75L2V6IqC54K5Jyk7XG4gICAgICAgIH1cbiAgICAgICAgY29uc3QgcGF0aCA9IHBpY2tTdHJpbmcocGFyYW1zLCAncGF0aCcsICcnKS50cmltKCk7XG4gICAgICAgIGlmICghc2FmZVBhdGgocGF0aCkpIHtcbiAgICAgICAgICAgIHRocm93IG5ldyBFcnJvcign5b+F6aG75oyH5a6aIHBhdGjvvIzlpoIgcG9zaXRpb24g5oiWIGNvbXBvbmVudHMuMC5zdHJpbmcnKTtcbiAgICAgICAgfVxuXG4gICAgICAgIGxldCBkdW1wOiBhbnk7XG4gICAgICAgIGlmIChwYXJhbXM/LmR1bXAgJiYgdHlwZW9mIHBhcmFtcy5kdW1wID09PSAnb2JqZWN0Jykge1xuICAgICAgICAgICAgZHVtcCA9IHBhcmFtcy5kdW1wO1xuICAgICAgICB9IGVsc2Uge1xuICAgICAgICAgICAgY29uc3QgZXhwbGljaXRUeXBlID0gcGlja1N0cmluZyhwYXJhbXMsICd0eXBlJywgJycpLnRyaW0oKTtcbiAgICAgICAgICAgIGNvbnN0IHZhbHVlID0gcGFyYW1zPy52YWx1ZTtcbiAgICAgICAgICAgIGNvbnN0IHR5cGUgPSBleHBsaWNpdFR5cGUgfHwgZ3Vlc3NEdW1wVHlwZSh2YWx1ZSk7XG4gICAgICAgICAgICBkdW1wID0gdHlwZSA/IHsgdHlwZSwgdmFsdWUgfSA6IHsgdmFsdWUgfTtcbiAgICAgICAgfVxuXG4gICAgICAgIGlmICghT2JqZWN0LnByb3RvdHlwZS5oYXNPd25Qcm9wZXJ0eS5jYWxsKGR1bXAsICd2YWx1ZScpIHx8IGR1bXAudmFsdWUgPT09IHVuZGVmaW5lZCkge1xuICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKCflv4XpobvmjIflrpogdmFsdWUg5oiW5ZCrIHZhbHVlIOeahCBkdW1wJyk7XG4gICAgICAgIH1cbiAgICAgICAgY29uc3QgdHJlZSA9IGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoU0NFTkUsICdxdWVyeS1ub2RlLXRyZWUnKTtcbiAgICAgICAgaWYgKCFmaW5kTm9kZUluVHJlZSh0cmVlLCB1dWlkKSkgdGhyb3cgbmV3IEVycm9yKGDlnKjlvZPliY3lnLrmma/kuK3mib7kuI3liLDoioLngrkgdXVpZO+8miR7dXVpZH1gKTtcbiAgICAgICAgY29uc3QgYWNjZXB0ZWQgPSBhd2FpdCBzdWJtaXRQcm9wZXJ0eSh7IHV1aWQsIHBhdGgsIGR1bXAgfSk7XG4gICAgICAgIGNvbnN0IHZlcmlmeSA9IHBhcmFtcy52ZXJpZnk9PT10cnVlIHx8ICFhY2NlcHRlZCB8fFxuICAgICAgICAgICAgL14oPzpjb21wb25lbnRzfF9fY29tcHNfXylcXC5cXGQrXFwuKD86Y29udGVudFNpemV8Zm92fG5lYXJ8ZmFyfG9ydGhvSGVpZ2h0fGNsZWFyQ29sb3J8aWxsdW1pbmFuY2V8bHVtaW5vdXNGbHV4fGx1bWluYW5jZXxjb2xvcnxpbnRlbnNpdHl8ZW5hYmxlZCkoPzpcXC58JCkvLnRlc3QocGF0aCk7XG4gICAgICAgIGlmICh2ZXJpZnkpIGF3YWl0IHZlcmlmeVByb3BlcnR5V3JpdGUodXVpZCwgcGF0aCwgZHVtcC52YWx1ZSk7XG4gICAgICAgIHJldHVybiB7IHV1aWQsIHNvdXJjZSwgcGF0aCwgZHVtcCwgYXBwbGllZDogdHJ1ZSwgdmVyaWZpZWQ6IHZlcmlmeSB9O1xuICAgIH0sXG59O1xuXG4vKiog5oyJIHZhbHVlIOeahOW9oueKtueMnOa1iyBkdW1wIOexu+Wei++8iOWPquiupOacgOWFuOWei+eahOS4ieenje+8jOivhuWIq+S4jeS6huWwsei/lOWbnuepuui1sOijuCB7dmFsdWV977yJICovXG5mdW5jdGlvbiBndWVzc0R1bXBUeXBlKHZhbHVlOiBhbnkpOiBzdHJpbmcge1xuICAgIGlmICghdmFsdWUgfHwgdHlwZW9mIHZhbHVlICE9PSAnb2JqZWN0JyB8fCBBcnJheS5pc0FycmF5KHZhbHVlKSkgcmV0dXJuICcnO1xuICAgIGNvbnN0IGtleXMgPSBPYmplY3Qua2V5cyh2YWx1ZSkuc29ydCgpO1xuICAgIGNvbnN0IGFsbE51bWJlciA9IGtleXMubGVuZ3RoID4gMCAmJiBrZXlzLmV2ZXJ5KChrZXkpID0+IHR5cGVvZiAodmFsdWUgYXMgYW55KVtrZXldID09PSAnbnVtYmVyJyk7XG4gICAgaWYgKCFhbGxOdW1iZXIpIHJldHVybiAnJztcbiAgICBpZiAoa2V5cy5qb2luKCcsJykgPT09ICd4LHkseicpIHJldHVybiAnY2MuVmVjMyc7XG4gICAgaWYgKGtleXMuam9pbignLCcpID09PSAneCx5JykgcmV0dXJuICdjYy5WZWMyJztcbiAgICBpZiAoa2V5cy5qb2luKCcsJykgPT09ICdoZWlnaHQsd2lkdGgnKSByZXR1cm4gJ2NjLlNpemUnO1xuICAgIGlmIChrZXlzLmpvaW4oJywnKSA9PT0gJ2EsYixnLHInKSByZXR1cm4gJ2NjLkNvbG9yJztcbiAgICByZXR1cm4gJyc7XG59XG5cbmNvbnN0IG5vZGVTZXRQcm9wZXJ0eUVuZ2luZTogT3BlcmF0aW9uRGVmaW5pdGlvbiA9IHtcbiAgICBuYW1lOiAnbm9kZS5zZXRQcm9wZXJ0eS5lbmdpbmUnLFxuICAgIHRpdGxlOiAn6K6+572u5bGe5oCn77yI5byV5pOO6YCa6YGT77yJJyxcbiAgICBkZXNjcmlwdGlvbjpcbiAgICAgICAgJ+mAmui/h+WcuuaZr+iEmuacrOeUqOW8leaTjiBBUEkg55u05o6l57uZ6IqC54K55oiW57uE5Lu26LWL5YC877yI5LiN6L+bIHVuZG8g5L2T57O777yM5L+d5a2Y5Zy65pmv5ZCO55Sf5pWI77yJ44CCJyArXG4gICAgICAgICdjb21wb25lbnQg55WZ56m66KGo56S66IqC54K55pys6Lqr77yb5ZCm5YiZ5Lyg57uE5Lu257G75ZCN5oiWIGNpZOOAgicgK1xuICAgICAgICAndmFsdWUg5pSv5oyB77ya5pmu6YCaIEpTT04g5YC877ybe1wiX191dWlkXCI6XCJ4eHhcIn0g57uR5a6a6IqC54K5L+e7hOS7tuW8leeUqO+8mycgK1xuICAgICAgICAne1wiX192ZWNcIjpbeCx5LHpdfSDlkJHph4/vvJt7XCJfX3NpemVcIjpbdyxoXX0g5bC65a+477ybe1wiX19jb2xvclwiOltyLGcsYixhXX0g6aKc6Imy44CCJyxcbiAgICBwYXJhbXM6IHtcbiAgICAgICAgdXVpZDogJ+iKgueCuSB1dWlk77yM55WZ56m65YiZ55So5b2T5YmN6YCJ5Lit6IqC54K5JyxcbiAgICAgICAgY29tcG9uZW50OiAn57uE5Lu257G75ZCN5oiWIGNpZO+8iOWmgiBjYy5MYWJlbCAvIENhcmRJdGVt77yJ77yM55WZ56m66KGo56S66K6+572u6IqC54K55bGe5oCnJyxcbiAgICAgICAgcHJvcDogJ+WxnuaAp+WQje+8iOWmgiBzdHJpbmcgLyBjb2xvciAvIHRpcExhYmVsIC8gcG9zaXRpb27vvIknLFxuICAgICAgICB2YWx1ZTogJ+WxnuaAp+WAvO+8jOaUr+aMgSBfX3V1aWQgLyBfX3ZlYyAvIF9fc2l6ZSAvIF9fY29sb3Ig54m55q6K5b2i5byPJyxcbiAgICB9LFxuICAgIHNjaGVtYToge1xuICAgICAgICB0eXBlOiAnb2JqZWN0JyxcbiAgICAgICAgcHJvcGVydGllczoge1xuICAgICAgICAgICAgdXVpZDogeyB0eXBlOiAnc3RyaW5nJywgZGVzY3JpcHRpb246ICfoioLngrkgdXVpZO+8jOeVmeepuuWImeeUqOW9k+WJjemAieS4reiKgueCuScgfSxcbiAgICAgICAgICAgIGNvbXBvbmVudDogeyB0eXBlOiAnc3RyaW5nJywgZGVzY3JpcHRpb246ICfnu4Tku7bnsbvlkI3miJYgY2lk77yM55WZ56m66KGo56S66IqC54K55pys6LqrJyB9LFxuICAgICAgICAgICAgcHJvcDogeyB0eXBlOiAnc3RyaW5nJywgZGVzY3JpcHRpb246ICflsZ7mgKflkI0nIH0sXG4gICAgICAgICAgICB2YWx1ZTogeyBkZXNjcmlwdGlvbjogJ+WxnuaAp+WAvCcgfSxcbiAgICAgICAgfSxcbiAgICAgICAgcmVxdWlyZWQ6IFsncHJvcCddLFxuICAgICAgICBhZGRpdGlvbmFsUHJvcGVydGllczogZmFsc2UsXG4gICAgfSxcbiAgICBhc3luYyBydW4ocGFyYW1zKSB7XG4gICAgICAgIGxldCB1dWlkID0gcGlja1N0cmluZyhwYXJhbXMsICd1dWlkJywgJycpO1xuICAgICAgICBsZXQgc291cmNlID0gJ3BhcmFtcyc7XG4gICAgICAgIGlmICghdXVpZCkge1xuICAgICAgICAgICAgY29uc3Qgc2VsZWN0ZWQgPSBnZXRTZWxlY3RlZE5vZGVVdWlkcygpO1xuICAgICAgICAgICAgdXVpZCA9IHNlbGVjdGVkWzBdIHx8ICcnO1xuICAgICAgICAgICAgc291cmNlID0gJ3NlbGVjdGlvbic7XG4gICAgICAgIH1cbiAgICAgICAgaWYgKCF1dWlkKSB7XG4gICAgICAgICAgICB0aHJvdyBuZXcgRXJyb3IoJ+ayoeacieaMh+WumuiKgueCue+8jOS5n+ayoeaciemAieS4reS7u+S9leiKgueCuScpO1xuICAgICAgICB9XG4gICAgICAgIGNvbnN0IGNvbXBvbmVudCA9IHBpY2tTdHJpbmcocGFyYW1zLCAnY29tcG9uZW50JywgJycpLnRyaW0oKTtcbiAgICAgICAgY29uc3QgcHJvcCA9IHBpY2tTdHJpbmcocGFyYW1zLCAncHJvcCcsICcnKS50cmltKCk7XG4gICAgICAgIGlmICghcHJvcCkge1xuICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKCflv4XpobvmjIflrpogcHJvcCcpO1xuICAgICAgICB9XG4gICAgICAgIGNvbnN0IHJlc3VsdDogYW55ID0gYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChTQ0VORSwgJ2V4ZWN1dGUtc2NlbmUtc2NyaXB0Jywge1xuICAgICAgICAgICAgbmFtZTogcGFja2FnZUpTT04ubmFtZSxcbiAgICAgICAgICAgIG1ldGhvZDogJ3NldE5vZGVQcm9wZXJ0eScsXG4gICAgICAgICAgICBhcmdzOiBbdXVpZCwgY29tcG9uZW50LCBwcm9wLCBwYXJhbXM/LnZhbHVlXSxcbiAgICAgICAgfSk7XG4gICAgICAgIGlmICghcmVzdWx0IHx8IHJlc3VsdC5vayAhPT0gdHJ1ZSkge1xuICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgICAgICAgICAgIGDlvJXmk47orr7nva7lsZ7mgKflpLHotKXvvJoke3Jlc3VsdCAmJiByZXN1bHQuZXJyb3IgPyByZXN1bHQuZXJyb3IgOiAn5pyq55+l6ZSZ6K+vJ31gXG4gICAgICAgICAgICApO1xuICAgICAgICB9XG4gICAgICAgIHJldHVybiB7IHV1aWQsIHNvdXJjZSwgc2NyaXB0UmVzdWx0OiByZXN1bHQgfTtcbiAgICB9LFxufTtcblxuLy8gLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLSDlvJXnlKjnu5HlrppcblxuLyoqXG4gKiBxdWVyeS1jb21wb25lbnRzIOW7uueahCBjaWQg4oaUIOexu+WQjee0ouW8leOAglxuICog6IqC54K55qCR6YeM6Ieq5a6a5LmJ6ISa5pys57uE5Lu255qEIHR5cGUg5a2Y55qE5pivIGNpZO+8jOiAjCBzZXQtcHJvcGVydHkg55qEIGR1bXAudHlwZSDopoHnsbvlkI3vvIjlpoIgSXRlbUJhZGdl77yJ77yMXG4gKiDmiYDku6XopoHpnaDov5nlvKDooajnv7vor5HjgIJcbiAqL1xuaW50ZXJmYWNlIENvbXBvbmVudENsYXNzSW5kZXgge1xuICAgIGJ5Q2lkOiB7IFtjaWQ6IHN0cmluZ106IHN0cmluZyB9O1xuICAgIG5hbWVzOiBTZXQ8c3RyaW5nPjtcbn1cblxuYXN5bmMgZnVuY3Rpb24gcXVlcnlDb21wb25lbnRDbGFzc0luZGV4KCk6IFByb21pc2U8Q29tcG9uZW50Q2xhc3NJbmRleD4ge1xuICAgIGNvbnN0IGxpc3Q6IGFueVtdID0gYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChTQ0VORSwgJ3F1ZXJ5LWNvbXBvbmVudHMnKTtcbiAgICBjb25zdCBieUNpZDogeyBbY2lkOiBzdHJpbmddOiBzdHJpbmcgfSA9IE9iamVjdC5jcmVhdGUobnVsbCk7XG4gICAgY29uc3QgbmFtZXMgPSBuZXcgU2V0PHN0cmluZz4oKTtcbiAgICBmb3IgKGNvbnN0IGl0ZW0gb2YgbGlzdCB8fCBbXSkge1xuICAgICAgICBpZiAoaXRlbSAmJiBpdGVtLmNpZCkgYnlDaWRbU3RyaW5nKGl0ZW0uY2lkKV0gPSBTdHJpbmcoaXRlbS5uYW1lIHx8ICcnKTtcbiAgICAgICAgaWYgKGl0ZW0gJiYgaXRlbS5uYW1lKSBuYW1lcy5hZGQoU3RyaW5nKGl0ZW0ubmFtZSkpO1xuICAgIH1cbiAgICByZXR1cm4geyBieUNpZCwgbmFtZXMgfTtcbn1cblxuLyoqIOe7hOS7tuWcqCBkdW1wIOmHjOeahOexu+Wei+WQje+8muWGhee9rue7hOS7tuaYryBjYy5TcHJpdGXvvIzoh6rlrprkuYnohJrmnKznu4Tku7bmmK/nsbvlkI3vvIjlpoIgSXRlbUJhZGdl77yJICovXG5mdW5jdGlvbiBjb21wb25lbnREdW1wVHlwZShjb21wOiBhbnksIGNsYXNzSW5kZXg6IENvbXBvbmVudENsYXNzSW5kZXgpOiBzdHJpbmcge1xuICAgIGNvbnN0IHJhdyA9IFN0cmluZyhjb21wPy50eXBlIHx8ICcnKS50cmltKCk7XG4gICAgaWYgKGNvbXA/LmlzQ3VzdG9tKSB7XG4gICAgICAgIHJldHVybiBjbGFzc0luZGV4LmJ5Q2lkW3Jhd10gfHwgcmF3O1xuICAgIH1cbiAgICByZXR1cm4gcmF3IHx8IFN0cmluZyhjb21wPy5uYW1lIHx8ICcnKS50cmltKCk7XG59XG5cbi8qKiDnu4Tku7blkI3lrr3mnb7nm7jnrYnvvJrlv73nlaUgY2MuIOWJjee8gOS4juWkp+Wwj+WGmSAqL1xuZnVuY3Rpb24gc2FtZUNvbXBvbmVudE5hbWUoYTogc3RyaW5nLCBiOiBzdHJpbmcpOiBib29sZWFuIHtcbiAgICBpZiAoIWEgfHwgIWIpIHJldHVybiBmYWxzZTtcbiAgICBpZiAoYSA9PT0gYikgcmV0dXJuIHRydWU7XG4gICAgY29uc3Qgc3RyaXAgPSAoczogc3RyaW5nKSA9PiAocy5zdGFydHNXaXRoKCdjYy4nKSA/IHMuc2xpY2UoMykgOiBzKTtcbiAgICByZXR1cm4gc3RyaXAoYSkudG9Mb3dlckNhc2UoKSA9PT0gc3RyaXAoYikudG9Mb3dlckNhc2UoKTtcbn1cblxuLyoqIOWcqOe7hOS7tuWIl+ihqOmHjOWumuS9jee7hOS7tu+8muaVsOWtl+e0ouW8lSAvIOexu+WQjSAvIGNpZCAvIOe7hOS7tiB1dWlk77ybY2FuZGlkYXRlcz4xIOivtOaYjuaMieWQjeWMuemFjeacieatp+S5ie+8jOW7uuiuruaUueS8oOe0ouW8lSAqL1xuZnVuY3Rpb24gbWF0Y2hDb21wb25lbnQoXG4gICAgY29tcHM6IGFueVtdLFxuICAgIHNwZWM6IHN0cmluZyxcbiAgICBjbGFzc0luZGV4OiBDb21wb25lbnRDbGFzc0luZGV4XG4pOiB7IGluZGV4OiBudW1iZXI7IGNvbXA6IGFueTsgY2FuZGlkYXRlczogbnVtYmVyIH0gfCBudWxsIHtcbiAgICBjb25zdCBzID0gU3RyaW5nKHNwZWMgPz8gJycpLnRyaW0oKTtcbiAgICBpZiAoIXMpIHJldHVybiBudWxsO1xuICAgIGNvbnN0IGJ5VXVpZCA9IGNvbXBzLmZpbmRJbmRleChjb21wPT5jb21wPy51dWlkPT09cyk7XG4gICAgaWYgKGJ5VXVpZD49MCkgcmV0dXJuIHtpbmRleDpieVV1aWQsY29tcDpjb21wc1tieVV1aWRdLGNhbmRpZGF0ZXM6MX07XG4gICAgaWYgKC9eXFxkKyQvLnRlc3QocykpIHtcbiAgICAgICAgY29uc3QgaW5kZXggPSBwYXJzZUludChzLCAxMCk7XG4gICAgICAgIHJldHVybiBjb21wc1tpbmRleF0gPyB7IGluZGV4LCBjb21wOiBjb21wc1tpbmRleF0sIGNhbmRpZGF0ZXM6IDEgfSA6IG51bGw7XG4gICAgfVxuICAgIGNvbnN0IGhpdHM6IHsgaW5kZXg6IG51bWJlcjsgY29tcDogYW55IH1bXSA9IFtdO1xuICAgIGNvbXBzLmZvckVhY2goKGNvbXA6IGFueSwgaW5kZXg6IG51bWJlcikgPT4ge1xuICAgICAgICBjb25zdCB0eXBlTmFtZSA9IGNvbXA/LmlzQ3VzdG9tXG4gICAgICAgICAgICA/IChjbGFzc0luZGV4LmJ5Q2lkW1N0cmluZyhjb21wLnR5cGUgfHwgJycpXSB8fCBjb21wLnR5cGUpXG4gICAgICAgICAgICA6IGNvbXA/LnR5cGU7XG4gICAgICAgIGlmIChcbiAgICAgICAgICAgIGNvbXA/LnV1aWQgPT09IHMgfHxcbiAgICAgICAgICAgIGNvbXA/LnR5cGUgPT09IHMgfHxcbiAgICAgICAgICAgIHNhbWVDb21wb25lbnROYW1lKFN0cmluZyh0eXBlTmFtZSB8fCAnJyksIGNsYXNzSW5kZXguYnlDaWRbc10gfHwgcykgfHxcbiAgICAgICAgICAgIHNhbWVDb21wb25lbnROYW1lKFN0cmluZyhjb21wPy5uYW1lIHx8ICcnKSwgcylcbiAgICAgICAgKSB7XG4gICAgICAgICAgICBoaXRzLnB1c2goeyBpbmRleCwgY29tcCB9KTtcbiAgICAgICAgfVxuICAgIH0pO1xuICAgIGlmKGhpdHMubGVuZ3RoPjEpdGhyb3cgT2JqZWN0LmFzc2lnbihuZXcgRXJyb3IoJ+WkmuS4que7hOS7tuWMuemFjeOAjCcrcysn44CN77yM6K+35pS55Lyg5a6e5L6LIFVVSUQg5oiW57Si5byVJykse1xuICAgICAgICBkYXRhOntjYW5kaWRhdGVzOmhpdHMubWFwKCh7aW5kZXgsY29tcH0pPT4oe2luZGV4LHV1aWQ6Y29tcC51dWlkLHR5cGU6Y29tcC50eXBlfSkpfVxuICAgIH0pO1xuICAgIHJldHVybiBoaXRzLmxlbmd0aCA/IHsgaW5kZXg6IGhpdHNbMF0uaW5kZXgsIGNvbXA6IGhpdHNbMF0uY29tcCwgY2FuZGlkYXRlczogaGl0cy5sZW5ndGggfSA6IG51bGw7XG59XG5cbi8qKiDnu4Tku7bliJfooajnmoTkuIDooYzmkZjopoHvvIjmiqXplJnml7bmj5DnpLrnjrDmnInnu4Tku7bnlKjvvIkgKi9cbmZ1bmN0aW9uIGRlc2NyaWJlQ29tcG9uZW50cyhjb21wczogYW55W10sIGNsYXNzSW5kZXg6IENvbXBvbmVudENsYXNzSW5kZXgpOiBzdHJpbmcge1xuICAgIHJldHVybiBjb21wc1xuICAgICAgICAubWFwKChjb21wOiBhbnksIGluZGV4OiBudW1iZXIpID0+IHtcbiAgICAgICAgICAgIGNvbnN0IG5hbWUgPSBjb21wPy5pc0N1c3RvbVxuICAgICAgICAgICAgICAgID8gKGNsYXNzSW5kZXguYnlDaWRbU3RyaW5nKGNvbXAudHlwZSB8fCAnJyldIHx8IGNvbXAudHlwZSlcbiAgICAgICAgICAgICAgICA6IChjb21wPy50eXBlIHx8IGNvbXA/Lm5hbWUgfHwgJz8nKTtcbiAgICAgICAgICAgIHJldHVybiBgJHtpbmRleH06JHtuYW1lfWA7XG4gICAgICAgIH0pXG4gICAgICAgIC5qb2luKCcsICcpIHx8ICco5peg57uE5Lu2KSc7XG59XG5cbmludGVyZmFjZSBUcmVlTm9kZVJlZiB7IHV1aWQ6IHN0cmluZzsgbmFtZTogc3RyaW5nOyBwYXRoOiBzdHJpbmc7IG5vZGU6IGFueTsgfVxuXG5mdW5jdGlvbiBjb2xsZWN0VHJlZU5vZGVzKG5vZGU6IGFueSwgcGFyZW50UGF0aDogc3RyaW5nLCBvdXQ6IFRyZWVOb2RlUmVmW10pOiB2b2lkIHtcbiAgICBpZiAoIW5vZGUpIHJldHVybjtcbiAgICBjb25zdCBuYW1lID0gZHVtcFZhbHVlPHN0cmluZz4obm9kZS5uYW1lLCAnJyk7XG4gICAgY29uc3QgdXVpZCA9IGR1bXBWYWx1ZTxzdHJpbmc+KG5vZGUudXVpZCwgJycpO1xuICAgIGNvbnN0IHBhdGggPSBwYXJlbnRQYXRoID8gYCR7cGFyZW50UGF0aH0vJHtuYW1lfWAgOiBuYW1lO1xuICAgIG91dC5wdXNoKHsgdXVpZCwgbmFtZSwgcGF0aCwgbm9kZSB9KTtcbiAgICBmb3IgKGNvbnN0IGNoaWxkIG9mIChub2RlLmNoaWxkcmVuIHx8IFtdKSkgY29sbGVjdFRyZWVOb2RlcyhjaGlsZCwgcGF0aCwgb3V0KTtcbn1cblxuLyoqIOiKgueCueWumuS9je+8mnV1aWQg4oaSIOWujOaVtOi3r+W+hCDihpIg6Lev5b6E5ZCO57yAIOKGkiDoioLngrnlkI3vvIhwcmVmYWIg57yW6L6R5qih5byP5LiL5ZCM5qC36YCC55So77yM6Lev5b6E5Lul57yW6L6R5Lit55qE5qC55Li66LW354K577yJICovXG5mdW5jdGlvbiByZXNvbHZlTm9kZVJlZih0cmVlOiBhbnksIHNwZWM6IHN0cmluZyk6IHsgcmVmOiBUcmVlTm9kZVJlZjsgaG93OiBzdHJpbmc7IGNhbmRpZGF0ZXM6IG51bWJlciB9IHwgbnVsbCB7XG4gICAgY29uc3QgcyA9IFN0cmluZyhzcGVjIHx8ICcnKS50cmltKCk7XG4gICAgaWYgKCFzKSByZXR1cm4gbnVsbDtcbiAgICBjb25zdCBhbGw6IFRyZWVOb2RlUmVmW10gPSBbXTtcbiAgICBjb2xsZWN0VHJlZU5vZGVzKHRyZWUsICcnLCBhbGwpO1xuICAgIGNvbnN0IGV4YWN0ID0gYWxsLmZpbmQoKGl0ZW0pID0+IGl0ZW0udXVpZCA9PT0gcyk7XG4gICAgaWYgKGV4YWN0KSByZXR1cm4geyByZWY6IGV4YWN0LCBob3c6ICd1dWlkJywgY2FuZGlkYXRlczogMSB9O1xuICAgIGNvbnN0IGJ5UGF0aCA9IGFsbC5maWx0ZXIoKGl0ZW0pID0+IGl0ZW0ucGF0aCA9PT0gcyk7XG4gICAgY29uc3QgYnlTdWZmaXggPSBhbGwuZmlsdGVyKChpdGVtKSA9PiBpdGVtLnBhdGguZW5kc1dpdGgoYC8ke3N9YCkpO1xuICAgIGNvbnN0IGJ5TmFtZSA9IGFsbC5maWx0ZXIoKGl0ZW0pID0+IGl0ZW0ubmFtZSA9PT0gcyk7XG4gICAgY29uc3QgaGl0cz1ieVBhdGgubGVuZ3RoP2J5UGF0aDpieVN1ZmZpeC5sZW5ndGg/YnlTdWZmaXg6YnlOYW1lO1xuICAgIGlmKGhpdHMubGVuZ3RoPjEpIHRocm93IE9iamVjdC5hc3NpZ24obmV3IEVycm9yKCfoioLngrnot6/lvoTkuI3llK/kuIDvvJonK3MrJ++8jOivt+aMh+WumiBVVUlEJykse1xuICAgICAgICBkYXRhOntjYW5kaWRhdGVzOmhpdHMubWFwKCh7dXVpZCxwYXRofSk9Pih7dXVpZCxwYXRofSkpfVxuICAgIH0pO1xuICAgIGlmIChoaXRzLmxlbmd0aCkgcmV0dXJuIHtyZWY6aGl0c1swXSxob3c6YnlQYXRoLmxlbmd0aD8ncGF0aCc6YnlTdWZmaXgubGVuZ3RoPydwYXRoLXN1ZmZpeCc6J25hbWUnLGNhbmRpZGF0ZXM6MX07XG4gICAgcmV0dXJuIG51bGw7XG59XG5cbi8qKiDotYTkuqfnm67moIfvvJpkYjovLyDot6/lvoQg4oaSIHV1aWQgKyDnsbvlnovvvJvlrZDotYTkuqfvvIh4eC5wbmcvc3ByaXRlRnJhbWXvvInov5Tlm57lrZDotYTkuqfoh6rlt7HnmoQgdXVpZCDkuI7nsbvlnovvvIjlpoIgY2MuU3ByaXRlRnJhbWXvvIkgKi9cbmFzeW5jIGZ1bmN0aW9uIHJlc29sdmVBc3NldFRhcmdldChcbiAgICB1cmw6IHN0cmluZyxcbiAgICBleHBsaWNpdFR5cGU6IHN0cmluZ1xuKTogUHJvbWlzZTx7IGR1bXBUeXBlOiBzdHJpbmc7IHZhbHVlVXVpZDogc3RyaW5nIHwgbnVsbDsgZGVzYzogc3RyaW5nIH0+IHtcbiAgICBjb25zdCBhc3NldHM6IGFueVtdID0gYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChBU1NFVF9EQiwgJ3F1ZXJ5LWFzc2V0cycsIHsgcGF0dGVybjogdXJsIH0pO1xuICAgIGNvbnN0IGhpdCA9IChhc3NldHMgfHwgW10pLmZpbmQoKGFzc2V0OiBhbnkpID0+IGFzc2V0LnVybCA9PT0gdXJsKTtcbiAgICBpZiAoIWhpdCB8fCAhaGl0LnV1aWQpIHtcbiAgICAgICAgdGhyb3cgbmV3IEVycm9yKGDmib7kuI3liLDotYTkuqc6ICR7dXJsfe+8iOi0tOWbvuW8leeUqOimgeWGmeWIsOWtkOi1hOS6p++8jOWmgiBkYjovL2Fzc2V0cy8uLi4veHgucG5nL3Nwcml0ZUZyYW1l77yJYCk7XG4gICAgfVxuICAgIHJldHVybiB7XG4gICAgICAgIGR1bXBUeXBlOiBleHBsaWNpdFR5cGUgfHwgU3RyaW5nKGhpdC50eXBlIHx8ICcnKSxcbiAgICAgICAgdmFsdWVVdWlkOiBTdHJpbmcoaGl0LnV1aWQpLFxuICAgICAgICBkZXNjOiBg6LWE5LqnICR7aGl0LnVybH1gLFxuICAgIH07XG59XG5cbi8qKiDop6PmnpDnu5Hlrprnm67moIcg4oaSIGR1bXAg57G75Z6L5ZCNICsg55uu5qCHIHV1aWTvvIhudWxsIOihqOekuuino+e7ke+8iSAqL1xuYXN5bmMgZnVuY3Rpb24gcmVzb2x2ZUJpbmRUYXJnZXQoXG4gICAgdHJlZTogYW55LFxuICAgIGNsYXNzSW5kZXg6IENvbXBvbmVudENsYXNzSW5kZXgsXG4gICAgdGFyZ2V0OiBhbnksXG4gICAgZXhwbGljaXRUeXBlOiBzdHJpbmdcbik6IFByb21pc2U8eyBkdW1wVHlwZTogc3RyaW5nOyB2YWx1ZVV1aWQ6IHN0cmluZyB8IG51bGw7IGRlc2M6IHN0cmluZyB9PiB7XG4gICAgaWYgKHRhcmdldCA9PT0gbnVsbCB8fCB0YXJnZXQgPT09IHVuZGVmaW5lZCB8fCB0YXJnZXQgPT09ICdudWxsJyB8fCB0YXJnZXQgPT09ICcnKSB7XG4gICAgICAgIHJldHVybiB7IGR1bXBUeXBlOiBleHBsaWNpdFR5cGUgfHwgJycsIHZhbHVlVXVpZDogbnVsbCwgZGVzYzogJ+ino+e7ke+8iG51bGzvvIknIH07XG4gICAgfVxuICAgIGlmICh0eXBlb2YgdGFyZ2V0ID09PSAnc3RyaW5nJykge1xuICAgICAgICBpZiAodGFyZ2V0LnN0YXJ0c1dpdGgoJ2RiOi8vJykpIHJldHVybiByZXNvbHZlQXNzZXRUYXJnZXQodGFyZ2V0LCBleHBsaWNpdFR5cGUpO1xuICAgICAgICByZXR1cm4geyBkdW1wVHlwZTogZXhwbGljaXRUeXBlIHx8ICcnLCB2YWx1ZVV1aWQ6IHRhcmdldCwgZGVzYzogYHV1aWQ6JHt0YXJnZXR9YCB9O1xuICAgIH1cbiAgICBpZiAodHlwZW9mIHRhcmdldCA9PT0gJ29iamVjdCcpIHtcbiAgICAgICAgY29uc3QgYXNzZXQgPSBwaWNrU3RyaW5nKHRhcmdldCwgJ2Fzc2V0JywgJycpLnRyaW0oKTtcbiAgICAgICAgaWYgKGFzc2V0KSByZXR1cm4gcmVzb2x2ZUFzc2V0VGFyZ2V0KGFzc2V0LCBleHBsaWNpdFR5cGUpO1xuICAgICAgICBjb25zdCByYXdVdWlkID0gcGlja1N0cmluZyh0YXJnZXQsICd1dWlkJywgJycpLnRyaW0oKTtcbiAgICAgICAgaWYgKHJhd1V1aWQpIHJldHVybiB7IGR1bXBUeXBlOiBleHBsaWNpdFR5cGUgfHwgJycsIHZhbHVlVXVpZDogcmF3VXVpZCwgZGVzYzogYHV1aWQ6JHtyYXdVdWlkfWAgfTtcbiAgICAgICAgY29uc3Qgbm9kZVNwZWMgPSBwaWNrU3RyaW5nKHRhcmdldCwgJ25vZGUnLCAnJykudHJpbSgpO1xuICAgICAgICBpZiAobm9kZVNwZWMpIHtcbiAgICAgICAgICAgIGNvbnN0IG5vZGVIaXQgPSByZXNvbHZlTm9kZVJlZih0cmVlLCBub2RlU3BlYyk7XG4gICAgICAgICAgICBpZiAoIW5vZGVIaXQpIHtcbiAgICAgICAgICAgICAgICB0aHJvdyBuZXcgRXJyb3IoYHRhcmdldC5ub2RlIOaJvuS4jeWIsOiKgueCuTogJHtub2RlU3BlY33vvIjlj6/nlKggdXVpZCDmiJYg6Lev5b6E77yM5aaCIFBhbm5lbC9iYWRnZe+8iWApO1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgY29uc3QgY29tcFNwZWMgPSB0YXJnZXQuY29tcG9uZW50O1xuICAgICAgICAgICAgY29uc3QgY29tcFRleHQgPSBjb21wU3BlYyA9PT0gdW5kZWZpbmVkIHx8IGNvbXBTcGVjID09PSBudWxsID8gJycgOiBTdHJpbmcoY29tcFNwZWMpLnRyaW0oKTtcbiAgICAgICAgICAgIGlmICghY29tcFRleHQpIHtcbiAgICAgICAgICAgICAgICByZXR1cm4ge1xuICAgICAgICAgICAgICAgICAgICBkdW1wVHlwZTogZXhwbGljaXRUeXBlIHx8ICdjYy5Ob2RlJyxcbiAgICAgICAgICAgICAgICAgICAgdmFsdWVVdWlkOiBub2RlSGl0LnJlZi51dWlkLFxuICAgICAgICAgICAgICAgICAgICBkZXNjOiBg6IqC54K5ICR7bm9kZUhpdC5yZWYucGF0aH1gLFxuICAgICAgICAgICAgICAgIH07XG4gICAgICAgICAgICB9XG4gICAgICAgICAgICBjb25zdCBjb21wcyA9IHJlYWROb2RlQ29tcG9uZW50cyhub2RlSGl0LnJlZi5ub2RlKTtcbiAgICAgICAgICAgIGNvbnN0IG1hdGNoZWQgPSBtYXRjaENvbXBvbmVudChjb21wcywgY29tcFRleHQsIGNsYXNzSW5kZXgpO1xuICAgICAgICAgICAgaWYgKCFtYXRjaGVkKSB7XG4gICAgICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgICAgICAgICAgICAgICBgdGFyZ2V0LmNvbXBvbmVudCDlnKjoioLngrkgJHtub2RlSGl0LnJlZi5wYXRofSDkuIrmib7kuI3liLDjgIwke2NvbXBUZXh0feOAje+8jOeOsOaciTogJHtkZXNjcmliZUNvbXBvbmVudHMoY29tcHMsIGNsYXNzSW5kZXgpfWBcbiAgICAgICAgICAgICAgICApO1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgY29uc3QgdHlwZU5hbWUgPSBjb21wb25lbnREdW1wVHlwZShtYXRjaGVkLmNvbXAsIGNsYXNzSW5kZXgpO1xuICAgICAgICAgICAgcmV0dXJuIHtcbiAgICAgICAgICAgICAgICBkdW1wVHlwZTogZXhwbGljaXRUeXBlIHx8IHR5cGVOYW1lLFxuICAgICAgICAgICAgICAgIHZhbHVlVXVpZDogU3RyaW5nKG1hdGNoZWQuY29tcC51dWlkIHx8ICcnKSxcbiAgICAgICAgICAgICAgICBkZXNjOiBg57uE5Lu2ICR7dHlwZU5hbWUgfHwgY29tcFRleHR9IEAgJHtub2RlSGl0LnJlZi5wYXRofWAsXG4gICAgICAgICAgICB9O1xuICAgICAgICB9XG4gICAgfVxuICAgIHRocm93IG5ldyBFcnJvcigndGFyZ2V0IOW/hemhu+aYryB7bm9kZSwgY29tcG9uZW50fSAvIHtub2RlfSAvIHthc3NldH0gLyB7dXVpZH0gLyBudWxsJyk7XG59XG5cbmNvbnN0IG5vZGVCaW5kUHJvcGVydHk6IE9wZXJhdGlvbkRlZmluaXRpb24gPSB7XG4gICAgbmFtZTogJ25vZGUuYmluZFByb3BlcnR5JyxcbiAgICB0aXRsZTogJ+e7keWumuW8leeUqOWxnuaApycsXG4gICAgZGVzY3JpcHRpb246XG4gICAgICAgICfnu5nnu4Tku7bnu5HlrprlvJXnlKjnsbvlnovlsZ7mgKfvvIhAcHJvcGVydHkoTGFiZWwvU3ByaXRlL+iHquWumuS5ieiEmuacrC9Ob2RlL1Nwcml0ZUZyYW1l4oCmKe+8ie+8jCcgK1xuICAgICAgICAn6LWwIHNjZW5lL3NldC1wcm9wZXJ0eSDmtojmga/pgJrpgZPvvIjov5sgdW5kbyDkvZPns7vjgIHlj6/kv53lrZjov5sgcHJlZmFiL3NjZW5l77yJ77yM5LiO5bGe5oCn5qOA5p+l5Zmo5ouW5ou957uR5a6a5a6M5YWo562J5Lu377yMJyArXG4gICAgICAgICfmlK/mjIHltYzlpZcgcHJlZmFiIOWunuS+i+WGhemDqOeahOe7hOS7tu+8iOiHquWKqOeUn+aIkCB0YXJnZXRPdmVycmlkZXMg5bqP5YiX5YyW6JC955uY77yJ44CCJyArXG4gICAgICAgICfljZXmnaHlj4LmlbDvvJp1dWlk77yI5bGe5oCn5omA5Zyo6IqC54K577yMdXVpZCDmiJbot6/lvoTvvIznlZnnqbo95b2T5YmN6YCJ5Lit6IqC54K577yJ44CBY29tcG9uZW5077yI57Si5byVL+exu+WQjS9jaWTvvInjgIFwcm9wZXJ0ee+8iOWxnuaAp+WQje+8ieOAgXRhcmdldCDigJTigJQgJyArXG4gICAgICAgICd7XCJub2RlXCI6XCJQYW5uZWwvYmFkZ2VcIixcImNvbXBvbmVudFwiOlwiSXRlbUJhZGdlXCJ9IOe7hOS7tuW8leeUqO+8iOaOqOiNkO+8jOiHquWKqOino+aekOebruaghyB1dWlkIOS4jiBkdW1wIOexu+Wei++8jOW1jOWllyBwcmVmYWIg5YaF55qE57uE5Lu25Lmf6IO95a6a5L2N77yJ77ybJyArXG4gICAgICAgICd7XCJub2RlXCI6XCLot6/lvoTmiJZ1dWlkXCJ9IOiKgueCueW8leeUqO+8iGNjLk5vZGXvvInvvJt7XCJhc3NldFwiOlwiZGI6Ly9hc3NldHMveC5wbmcvc3ByaXRlRnJhbWVcIn0g6LWE5Lqn5byV55So77ybbnVsbCDop6Pnu5HjgIInICtcbiAgICAgICAgJ3RhcmdldCDkuZ/lj6/nm7TmjqXkvKAgdXVpZCDlrZfnrKbkuLLvvIjmraTml7blu7rorq7mmL7lvI/kvKAgdHlwZe+8ieOAgicgK1xuICAgICAgICAn5om56YeP77yaYmluZGluZ3M9W3t1dWlkLGNvbXBvbmVudCxwcm9wZXJ0eSx0YXJnZXR9LOKApl0g5aSa5p2h6YCQ5p2h5o+Q5Lqk44CB5YWo6YOo5Zue6K+76aqM6K+B77ybJyArXG4gICAgICAgICfnu5HlrprlkI7oh6rliqjlm57or7vlnLrmma/lrp7pmYXlvJXnlKjpqozor4HvvIzkuI3kuIDoh7TkvJrmiqXplJnjgIInLFxuICAgIHBhcmFtczoge1xuICAgICAgICB1dWlkOiAn5bGe5oCn5omA5Zyo6IqC54K577yadXVpZCDmiJboioLngrnot6/lvoTvvIznlZnnqbrnlKjlvZPliY3pgInkuK3oioLngrknLFxuICAgICAgICBjb21wb25lbnQ6ICfnu4Tku7blrprkvY3vvJrntKLlvJXmlbDlrZcgLyDnsbvlkI3vvIhjYy5MYWJlbOOAgUl0ZW1CYWRnZe+8iS8gQ0lEIC8g57uE5Lu25a6e5L6LIFVVSUTvvIzmrafkuYnml7bmi5Lnu50nLFxuICAgICAgICBwcm9wZXJ0eTogJ+WxnuaAp+WQje+8jOWmgiBiYWRnZeOAgXRpcExhYmVs44CBc3ByaXRlRnJhbWUnLFxuICAgICAgICB0YXJnZXQ6ICfnu5Hlrprnm67moIfvvJp7bm9kZSxjb21wb25lbnR9IOe7hOS7tuW8leeUqCB8IHtub2RlfSDoioLngrnlvJXnlKggfCB7YXNzZXQ6XCJkYjovL+KAplwifSDotYTkuqcgfCB1dWlkIOWtl+espuS4siB8IG51bGwg6Kej57uRJyxcbiAgICAgICAgdHlwZTogJ+WPr+mAieOAgmR1bXAg57G75Z6L5ZCN77yI6buY6K6k6Ieq5Yqo5o6o5pat77ya57uE5Lu24oaS57G75ZCN44CB6IqC54K54oaSY2MuTm9kZeOAgei1hOS6p+KGkui1hOa6kOexu+Wei++8iScsXG4gICAgICAgIHBhdGg6ICflj6/pgInjgILljp/lp4vlsZ7mgKfot6/lvoTvvIjlpoIgX19jb21wc19fLjEuYmFkZ2XvvInvvIzkvKDkuoblsLHot7Pov4cgY29tcG9uZW50L3Byb3BlcnR5IOaLvOijhScsXG4gICAgICAgIGJpbmRpbmdzOiAn5om56YeP57uR5a6a5pWw57uE77yM5q+P6aG5IHt1dWlkLGNvbXBvbmVudCxwcm9wZXJ0eSx0YXJnZXRbLHR5cGVdfe+8jOS4juWNleadoeWPguaVsOS6jOmAieS4gO+8m+WkmuadoeWFqOmDqOeUn+aViOW5tumAkOadoeWbnuivu+mqjOivgScsXG4gICAgICAgIHZlcmlmeTon5Li6IHRydWUg5pe277yM5pyq6IO95Zue6K+75ZCM5qC35oql6ZSZJyxcbiAgICB9LFxuICAgIHNjaGVtYToge1xuICAgICAgICB0eXBlOiAnb2JqZWN0JyxcbiAgICAgICAgcHJvcGVydGllczoge1xuICAgICAgICAgICAgdXVpZDogeyB0eXBlOiAnc3RyaW5nJywgZGVzY3JpcHRpb246ICflsZ7mgKfmiYDlnKjoioLngrnvvJp1dWlkIOaIluiKgueCuei3r+W+hO+8jOeVmeepuueUqOW9k+WJjemAieS4reiKgueCuScgfSxcbiAgICAgICAgICAgIGNvbXBvbmVudDogeyB0eXBlOiAnc3RyaW5nJywgZGVzY3JpcHRpb246ICfnu4Tku7blrprkvY3vvJrntKLlvJXmlbDlrZcgLyDnsbvlkI3vvIhjYy5MYWJlbOOAgUl0ZW1CYWRnZe+8iS8gY2lkJyB9LFxuICAgICAgICAgICAgcHJvcGVydHk6IHsgdHlwZTogJ3N0cmluZycsIGRlc2NyaXB0aW9uOiAn5bGe5oCn5ZCN77yM5aaCIGJhZGdl44CBdGlwTGFiZWzjgIFzcHJpdGVGcmFtZScgfSxcbiAgICAgICAgICAgIHRhcmdldDoge1xuICAgICAgICAgICAgICAgIGRlc2NyaXB0aW9uOlxuICAgICAgICAgICAgICAgICAgICAn57uR5a6a55uu5qCH77yae25vZGUsY29tcG9uZW50fSDnu4Tku7blvJXnlKggfCB7bm9kZX0g6IqC54K55byV55SoIHwge2Fzc2V0OlwiZGI6Ly/igKZcIn0g6LWE5LqnIHwgdXVpZCDlrZfnrKbkuLIgfCBudWxsIOino+e7kScsXG4gICAgICAgICAgICB9LFxuICAgICAgICAgICAgdHlwZTogeyB0eXBlOiAnc3RyaW5nJywgZGVzY3JpcHRpb246ICflj6/pgInjgIJkdW1wIOexu+Wei+WQje+8jOm7mOiupOiHquWKqOaOqOaWrScgfSxcbiAgICAgICAgICAgIHBhdGg6IHsgdHlwZTogJ3N0cmluZycsIGRlc2NyaXB0aW9uOiAn5Y+v6YCJ44CC5Y6f5aeL5bGe5oCn6Lev5b6E77yI5aaCIF9fY29tcHNfXy4xLmJhZGdl77yJ77yM6Lez6L+HIGNvbXBvbmVudC9wcm9wZXJ0eSDmi7zoo4UnIH0sXG4gICAgICAgICAgICBiaW5kaW5nczoge1xuICAgICAgICAgICAgICAgIHR5cGU6ICdhcnJheScsXG4gICAgICAgICAgICAgICAgZGVzY3JpcHRpb246ICfmibnph4/nu5HlrprvvJrmr4/pobkge3V1aWQsIGNvbXBvbmVudCwgcHJvcGVydHksIHRhcmdldFssIHR5cGVdfe+8jOS4juWNleadoeWPguaVsOS6jOmAieS4gO+8m+WkmuadoeWFqOmDqOeUn+aViOW5tumAkOadoeWbnuivu+mqjOivgScsXG4gICAgICAgICAgICAgICAgaXRlbXM6IHsgdHlwZTogJ29iamVjdCcgfSxcbiAgICAgICAgICAgIH0sXG4gICAgICAgICAgICB2ZXJpZnk6e3R5cGU6J2Jvb2xlYW4nfSxcbiAgICAgICAgfSxcbiAgICAgICAgYWRkaXRpb25hbFByb3BlcnRpZXM6IGZhbHNlLFxuICAgIH0sXG4gICAgYXN5bmMgcnVuKHBhcmFtcykge1xuICAgICAgICBjb25zdCBzcGVjczogYW55W10gPSBBcnJheS5pc0FycmF5KHBhcmFtcz8uYmluZGluZ3MpID8gcGFyYW1zLmJpbmRpbmdzIDogW3BhcmFtc107XG4gICAgICAgIGlmICghc3BlY3MubGVuZ3RoKSB0aHJvdyBuZXcgRXJyb3IoJ+ayoeacieWPr+aJp+ihjOeahOe7keWumu+8iGJpbmRpbmdzIOS4uuepuu+8iScpO1xuXG4gICAgICAgIGNvbnN0IHRyZWU6IGFueSA9IGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoU0NFTkUsICdxdWVyeS1ub2RlLXRyZWUnKTtcbiAgICAgICAgaWYgKCF0cmVlKSB0aHJvdyBuZXcgRXJyb3IoJ+W9k+WJjeayoeacieaJk+W8gOeahOWcuuaZrycpO1xuICAgICAgICBjb25zdCBjbGFzc0luZGV4ID0gYXdhaXQgcXVlcnlDb21wb25lbnRDbGFzc0luZGV4KCk7XG5cbiAgICAgICAgY29uc3QgaXRlbXM6IGFueVtdID0gW107XG4gICAgICAgIGNvbnN0IHBsYW5zOiBhbnlbXSA9IFtdO1xuICAgICAgICBmb3IgKGNvbnN0IHNwZWMgb2Ygc3BlY3MpIHtcbiAgICAgICAgICAgIGlmKCFzcGVjIHx8ICFPYmplY3QucHJvdG90eXBlLmhhc093blByb3BlcnR5LmNhbGwoc3BlYywndGFyZ2V0JykgfHwgc3BlYy50YXJnZXQ9PT11bmRlZmluZWQpXG4gICAgICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKCfnvLrlsJHnu5Hlrprnm67moIcgdGFyZ2V077yb6Kej57uR6K+35pi+5byP5LygIG51bGwnKTtcbiAgICAgICAgICAgIGlmKCd1dWlkJyBpbiBzcGVjICYmIHR5cGVvZiBzcGVjLnV1aWQhPT0nc3RyaW5nJyl0aHJvdyBuZXcgRXJyb3IoJ3V1aWQg5b+F6aG75Li65a2X56ym5LiyJyk7XG4gICAgICAgICAgICAvLyAxKSDlsZ7mgKfmiYDlnKjoioLngrlcbiAgICAgICAgICAgIGNvbnN0IG5vZGVTcGVjID0gcGlja1N0cmluZyhzcGVjLCAndXVpZCcsICcnKS50cmltKCk7XG4gICAgICAgICAgICBsZXQgbm9kZUhpdDogeyByZWY6IFRyZWVOb2RlUmVmOyBob3c6IHN0cmluZzsgY2FuZGlkYXRlczogbnVtYmVyIH0gfCBudWxsID0gbnVsbDtcbiAgICAgICAgICAgIGlmICghbm9kZVNwZWMgfHwgbm9kZVNwZWMgPT09ICdAc2VsZWN0aW9uJykge1xuICAgICAgICAgICAgICAgIGNvbnN0IHNlbGVjdGVkID0gZ2V0U2VsZWN0ZWROb2RlVXVpZHMoKTtcbiAgICAgICAgICAgICAgICBpZiAoIXNlbGVjdGVkLmxlbmd0aCkgdGhyb3cgbmV3IEVycm9yKCfmsqHmnInmjIflrpogdXVpZO+8jOS5n+ayoeaciemAieS4reS7u+S9leiKgueCuScpO1xuICAgICAgICAgICAgICAgIG5vZGVIaXQgPSByZXNvbHZlTm9kZVJlZih0cmVlLCBzZWxlY3RlZFswXSk7XG4gICAgICAgICAgICB9IGVsc2Uge1xuICAgICAgICAgICAgICAgIG5vZGVIaXQgPSByZXNvbHZlTm9kZVJlZih0cmVlLCBub2RlU3BlYyk7XG4gICAgICAgICAgICB9XG4gICAgICAgICAgICBpZiAoIW5vZGVIaXQpIHRocm93IG5ldyBFcnJvcihg5Zy65pmv5qCR6YeM5om+5LiN5Yiw6IqC54K5OiAke25vZGVTcGVjIHx8ICco6YCJ5Lit6IqC54K5KSd9YCk7XG5cbiAgICAgICAgICAgIC8vIDIpIOe7hOS7tuS4juWxnuaAp+i3r+W+hO+8iGR1bXAg6Lev5b6E57uf5LiA55SoIF9fY29tcHNfXyDliY3nvIDvvIzkuI7lsZ7mgKfmo4Dmn6Xlmajlj5Hlh7rnmoTmtojmga/kuIDoh7TvvIlcbiAgICAgICAgICAgIGNvbnN0IHJhd1BhdGggPSBwaWNrU3RyaW5nKHNwZWMsICdwYXRoJywgJycpLnRyaW0oKTtcbiAgICAgICAgICAgIGxldCBwYXRoID0gcmF3UGF0aFxuICAgICAgICAgICAgICAgID8gKHJhd1BhdGguc3RhcnRzV2l0aCgnY29tcG9uZW50cy4nKSA/IGBfX2NvbXBzX18uJHtyYXdQYXRoLnNsaWNlKCdjb21wb25lbnRzLicubGVuZ3RoKX1gIDogcmF3UGF0aClcbiAgICAgICAgICAgICAgICA6ICcnO1xuICAgICAgICAgICAgbGV0IHZlcmlmeUluZGV4ID0gJyc7XG4gICAgICAgICAgICBsZXQgdmVyaWZ5UHJvcCA9ICcnO1xuICAgICAgICAgICAgbGV0IG1hdGNoZWQ6IHsgaW5kZXg6IG51bWJlcjsgY29tcDogYW55OyBjYW5kaWRhdGVzOiBudW1iZXIgfSB8IG51bGwgPSBudWxsO1xuICAgICAgICAgICAgaWYgKCFwYXRoKSB7XG4gICAgICAgICAgICAgICAgY29uc3QgcHJvcGVydHkgPSBwaWNrU3RyaW5nKHNwZWMsICdwcm9wZXJ0eScsICcnKS50cmltKCk7XG4gICAgICAgICAgICAgICAgaWYgKCFwcm9wZXJ0eSkgdGhyb3cgbmV3IEVycm9yKCflv4XpobvmjIflrpogcHJvcGVydHnvvIjmiJbljp/lp4sgcGF0aO+8ie+8jOWmgiBiYWRnZSAvIHNwcml0ZUZyYW1lJyk7XG4gICAgICAgICAgICAgICAgY29uc3QgY29tcFNwZWMgPSBzcGVjPy5jb21wb25lbnQ7XG4gICAgICAgICAgICAgICAgY29uc3QgY29tcFRleHQgPSBjb21wU3BlYyA9PT0gdW5kZWZpbmVkIHx8IGNvbXBTcGVjID09PSBudWxsID8gJycgOiBTdHJpbmcoY29tcFNwZWMpLnRyaW0oKTtcbiAgICAgICAgICAgICAgICBpZiAoY29tcFRleHQgJiYgY29tcFRleHQgIT09ICdub2RlJykge1xuICAgICAgICAgICAgICAgICAgICBjb25zdCBjb21wcyA9IHJlYWROb2RlQ29tcG9uZW50cyhub2RlSGl0LnJlZi5ub2RlKTtcbiAgICAgICAgICAgICAgICAgICAgbWF0Y2hlZCA9IG1hdGNoQ29tcG9uZW50KGNvbXBzLCBjb21wVGV4dCwgY2xhc3NJbmRleCk7XG4gICAgICAgICAgICAgICAgICAgIGlmICghbWF0Y2hlZCkge1xuICAgICAgICAgICAgICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgICAgICAgICAgICAgICAgICAgICAgIGDoioLngrkgJHtub2RlSGl0LnJlZi5wYXRofSDkuIrmib7kuI3liLDnu4Tku7bjgIwke2NvbXBUZXh0feOAje+8jOeOsOaciTogJHtkZXNjcmliZUNvbXBvbmVudHMoY29tcHMsIGNsYXNzSW5kZXgpfWBcbiAgICAgICAgICAgICAgICAgICAgICAgICk7XG4gICAgICAgICAgICAgICAgICAgIH1cbiAgICAgICAgICAgICAgICAgICAgcGF0aCA9IGBfX2NvbXBzX18uJHttYXRjaGVkLmluZGV4fS4ke3Byb3BlcnR5fWA7XG4gICAgICAgICAgICAgICAgICAgIHZlcmlmeUluZGV4ID0gU3RyaW5nKG1hdGNoZWQuaW5kZXgpO1xuICAgICAgICAgICAgICAgIH0gZWxzZSB7XG4gICAgICAgICAgICAgICAgICAgIHBhdGggPSBwcm9wZXJ0eTsgLy8g6IqC54K557qn5bGe5oCn77yI5bCR6KeB77yJXG4gICAgICAgICAgICAgICAgfVxuICAgICAgICAgICAgICAgIHZlcmlmeVByb3AgPSBwcm9wZXJ0eTtcbiAgICAgICAgICAgIH0gZWxzZSB7XG4gICAgICAgICAgICAgICAgY29uc3QgbSA9IC9eX19jb21wc19fXFwuKFxcZCspXFwuKC4rKSQvLmV4ZWMocGF0aCk7XG4gICAgICAgICAgICAgICAgaWYgKG0pIHtcbiAgICAgICAgICAgICAgICAgICAgdmVyaWZ5SW5kZXggPSBtWzFdO1xuICAgICAgICAgICAgICAgICAgICB2ZXJpZnlQcm9wID0gbVsyXTtcbiAgICAgICAgICAgICAgICB9IGVsc2UgdmVyaWZ5UHJvcD1wYXRoO1xuICAgICAgICAgICAgfVxuXG4gICAgICAgICAgICBpZighc2FmZVBhdGgocGF0aCkpIHRocm93IG5ldyBFcnJvcign5peg5pWI57uR5a6a6Lev5b6E77yaJytwYXRoKTtcbiAgICAgICAgICAgIGlmKHZlcmlmeUluZGV4ICYmICFyZWFkTm9kZUNvbXBvbmVudHMobm9kZUhpdC5yZWYubm9kZSlbTnVtYmVyKHZlcmlmeUluZGV4KV0pIHRocm93IG5ldyBFcnJvcign57uR5a6a57uE5Lu257Si5byV5LiN5a2Y5ZyoJyk7XG4gICAgICAgICAgICAvLyAzKSDnm67moIcg4oaSIGR1bXBcbiAgICAgICAgICAgIGNvbnN0IHRhcmdldEluZm8gPSBhd2FpdCByZXNvbHZlQmluZFRhcmdldChcbiAgICAgICAgICAgICAgICB0cmVlLFxuICAgICAgICAgICAgICAgIGNsYXNzSW5kZXgsXG4gICAgICAgICAgICAgICAgc3BlYz8udGFyZ2V0LFxuICAgICAgICAgICAgICAgIHBpY2tTdHJpbmcoc3BlYywgJ3R5cGUnLCAnJykudHJpbSgpXG4gICAgICAgICAgICApO1xuICAgICAgICAgICAgY29uc3QgZHVtcCA9IHRhcmdldEluZm8udmFsdWVVdWlkID09PSBudWxsXG4gICAgICAgICAgICAgICAgPyAodGFyZ2V0SW5mby5kdW1wVHlwZSA/IHsgdHlwZTogdGFyZ2V0SW5mby5kdW1wVHlwZSwgdmFsdWU6IG51bGwgfSA6IHsgdmFsdWU6IG51bGwgfSlcbiAgICAgICAgICAgICAgICA6IHsgdHlwZTogdGFyZ2V0SW5mby5kdW1wVHlwZSwgdmFsdWU6IHsgdXVpZDogdGFyZ2V0SW5mby52YWx1ZVV1aWQgfSB9O1xuXG4gICAgICAgICAgICBpdGVtcy5wdXNoKHsgdXVpZDogbm9kZUhpdC5yZWYudXVpZCwgcGF0aCwgZHVtcCB9KTtcbiAgICAgICAgICAgIHBsYW5zLnB1c2goe1xuICAgICAgICAgICAgICAgIHV1aWQ6IG5vZGVIaXQucmVmLnV1aWQsXG4gICAgICAgICAgICAgICAgbm9kZU5hbWU6IG5vZGVIaXQucmVmLm5hbWUsXG4gICAgICAgICAgICAgICAgbm9kZVBhdGg6IG5vZGVIaXQucmVmLnBhdGgsXG4gICAgICAgICAgICAgICAgcGF0aCxcbiAgICAgICAgICAgICAgICBjb21wb25lbnQ6IG1hdGNoZWRcbiAgICAgICAgICAgICAgICAgICAgPyBgJHtjb21wb25lbnREdW1wVHlwZShtYXRjaGVkLmNvbXAsIGNsYXNzSW5kZXgpfSgjJHttYXRjaGVkLmluZGV4fSlgXG4gICAgICAgICAgICAgICAgICAgIDogJ25vZGUnLFxuICAgICAgICAgICAgICAgIGNvbXBvbmVudEFtYmlndW91czogISEobWF0Y2hlZCAmJiBtYXRjaGVkLmNhbmRpZGF0ZXMgPiAxKSxcbiAgICAgICAgICAgICAgICB0YXJnZXQ6IHRhcmdldEluZm8uZGVzYyxcbiAgICAgICAgICAgICAgICBleHBlY3RlZFV1aWQ6IHRhcmdldEluZm8udmFsdWVVdWlkLFxuICAgICAgICAgICAgICAgIHR5cGVNaXNzaW5nOiB0YXJnZXRJbmZvLnZhbHVlVXVpZCAhPT0gbnVsbCAmJiAhdGFyZ2V0SW5mby5kdW1wVHlwZSxcbiAgICAgICAgICAgICAgICBkdW1wLFxuICAgICAgICAgICAgICAgIHZlcmlmeUluZGV4LFxuICAgICAgICAgICAgICAgIHZlcmlmeVByb3AsXG4gICAgICAgICAgICB9KTtcbiAgICAgICAgfVxuXG4gICAgICAgIGlmKChwYXJhbXMgYXMgYW55KVtpbnNwZWN0T25seV0pcmV0dXJuIHtwbGFubmVkOml0ZW1zLmxlbmd0aH07XG4gICAgICAgIC8vIDQpIOmAkOadoeaPkOS6pO+8mnNjZW5lL3NldC1wcm9wZXJ0eSDmr4/mrKHlj6rlupTnlKjkuIDmnaHvvIjlj5jlj4LlvaLlvI/nrKwgMisg5p2h5Lya6KKr57yW6L6R5Zmo5b+955Wl77yM5a+86Ie0XG4gICAgICAgIC8vICAgIOaXp+WunueOsOOAjGJpbmRpbmdzIOWkmuadoeWPquacieesrOS4gOadoeeUn+aViOOAje+8ie+8jOaJgOS7pei/memHjOS4gOasoeS4gOadoe+8m+S7o+S7t+aYryBOIOadoSB1bmRvIOiusOW9leOAglxuICAgICAgICBmb3IgKGxldCBpPTA7IShwYXJhbXMgYXMgYW55KVtyZXRyeU9ubHldICYmIGk8aXRlbXMubGVuZ3RoO2krKykge1xuICAgICAgICAgICAgdHJ5IHthd2FpdCBzdWJtaXRQcm9wZXJ0eShpdGVtc1tpXSk7fVxuICAgICAgICAgICAgY2F0Y2goZSkge1xuICAgICAgICAgICAgICAgIHRocm93IE9iamVjdC5hc3NpZ24obmV3IEVycm9yKCfnu5Hlrprmj5DkuqTkuK3mlq3vvJonK1N0cmluZyhlKSkse2RhdGE6e3N1Ym1pdHRlZDppdGVtcy5zbGljZSgwLGkpLFxuICAgICAgICAgICAgICAgICAgICBmYWlsZWRJbmRleDppLG5vdEV4ZWN1dGVkOml0ZW1zLnNsaWNlKGkrMSksb3V0Y29tZTondW5jb25maXJtZWQnfX0pO1xuICAgICAgICAgICAgfVxuICAgICAgICB9XG5cbiAgICAgICAgLy8gNSkg5Zue6K+76aqM6K+B77yI5Zy65pmv6ISa5pys6YCa6YGT77yb5Zy65pmv6L+b56iL6L+Y5rKh5Yqg6L295paw5pa55rOV5pe26ZmN57qn5Li6IHVuYXZhaWxhYmxl77yM5LiN6Zi75aGe57uR5a6a5pys6Lqr77yJXG4gICAgICAgIGNvbnN0IHJlc3VsdHM6IGFueVtdID0gW107XG4gICAgICAgIGZvciAoY29uc3QgcGxhbiBvZiBwbGFucykge1xuICAgICAgICAgICAgbGV0IHZlcmlmaWVkOiBhbnkgPSAnc2tpcHBlZCc7XG4gICAgICAgICAgICBsZXQgYWN0dWFsOiBhbnkgPSBudWxsO1xuICAgICAgICAgICAgbGV0IG5vdGUgPSAnJztcbiAgICAgICAgICAgIGlmIChwbGFuLnZlcmlmeVByb3ApIHtcbiAgICAgICAgICAgICAgICB0cnkge1xuICAgICAgICAgICAgICAgICAgICBjb25zdCByOiBhbnkgPSBhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KFNDRU5FLCAnZXhlY3V0ZS1zY2VuZS1zY3JpcHQnLCB7XG4gICAgICAgICAgICAgICAgICAgICAgICBuYW1lOiBwYWNrYWdlSlNPTi5uYW1lLFxuICAgICAgICAgICAgICAgICAgICAgICAgbWV0aG9kOiAncmVhZENvbXBvbmVudFByb3BlcnR5JyxcbiAgICAgICAgICAgICAgICAgICAgICAgIGFyZ3M6IFtwbGFuLnV1aWQsIHBsYW4udmVyaWZ5SW5kZXh8fCdub2RlJywgcGxhbi52ZXJpZnlQcm9wXSxcbiAgICAgICAgICAgICAgICAgICAgfSk7XG4gICAgICAgICAgICAgICAgICAgIGlmIChyICYmIHIub2sgPT09IHRydWUpIHtcbiAgICAgICAgICAgICAgICAgICAgICAgIGFjdHVhbCA9IHIucmVmID8/IG51bGw7XG4gICAgICAgICAgICAgICAgICAgICAgICBjb25zdCBhY3R1YWxVdWlkID0gYWN0dWFsICYmIGFjdHVhbC51dWlkID8gYWN0dWFsLnV1aWQgOiBudWxsO1xuICAgICAgICAgICAgICAgICAgICAgICAgdmVyaWZpZWQgPSBwbGFuLmV4cGVjdGVkVXVpZD09PW51bGwgPyBhY3R1YWw9PT1udWxsIDogYWN0dWFsVXVpZD09PXBsYW4uZXhwZWN0ZWRVdWlkO1xuICAgICAgICAgICAgICAgICAgICB9IGVsc2Uge1xuICAgICAgICAgICAgICAgICAgICAgICAgdmVyaWZpZWQgPSAndW5hdmFpbGFibGUnO1xuICAgICAgICAgICAgICAgICAgICAgICAgbm90ZSA9IChyICYmIHIuZXJyb3IpXG4gICAgICAgICAgICAgICAgICAgICAgICAgICAgPyBTdHJpbmcoci5lcnJvcilcbiAgICAgICAgICAgICAgICAgICAgICAgICAgICA6ICflnLrmma/ohJrmnKzmsqHmnInov5Tlm57nu5PmnpzvvIjnvJbovpHlmajph4zph43ovb0gY29jb3MtbWNwIOaJqeWxleWQjuWPr+mqjOivge+8iSc7XG4gICAgICAgICAgICAgICAgICAgIH1cbiAgICAgICAgICAgICAgICB9IGNhdGNoIChlOiBhbnkpIHtcbiAgICAgICAgICAgICAgICAgICAgdmVyaWZpZWQgPSAndW5hdmFpbGFibGUnO1xuICAgICAgICAgICAgICAgICAgICBub3RlID0gZT8ubWVzc2FnZSA/PyBTdHJpbmcoZSk7XG4gICAgICAgICAgICAgICAgfVxuICAgICAgICAgICAgfVxuICAgICAgICAgICAgcmVzdWx0cy5wdXNoKHtcbiAgICAgICAgICAgICAgICB1dWlkOiBwbGFuLnV1aWQsXG4gICAgICAgICAgICAgICAgbm9kZU5hbWU6IHBsYW4ubm9kZU5hbWUsXG4gICAgICAgICAgICAgICAgbm9kZVBhdGg6IHBsYW4ubm9kZVBhdGgsXG4gICAgICAgICAgICAgICAgcGF0aDogcGxhbi5wYXRoLFxuICAgICAgICAgICAgICAgIGNvbXBvbmVudDogcGxhbi5jb21wb25lbnQsXG4gICAgICAgICAgICAgICAgY29tcG9uZW50QW1iaWd1b3VzOiBwbGFuLmNvbXBvbmVudEFtYmlndW91cyB8fCB1bmRlZmluZWQsXG4gICAgICAgICAgICAgICAgdGFyZ2V0OiBwbGFuLnRhcmdldCxcbiAgICAgICAgICAgICAgICBleHBlY3RlZFV1aWQ6IHBsYW4uZXhwZWN0ZWRVdWlkLFxuICAgICAgICAgICAgICAgIHR5cGVNaXNzaW5nOiBwbGFuLnR5cGVNaXNzaW5nIHx8IHVuZGVmaW5lZCxcbiAgICAgICAgICAgICAgICBkdW1wOiBwbGFuLmR1bXAsXG4gICAgICAgICAgICAgICAgYWN0dWFsLFxuICAgICAgICAgICAgICAgIHZlcmlmaWVkLFxuICAgICAgICAgICAgICAgIC4uLihub3RlID8geyB2ZXJpZnlOb3RlOiBub3RlIH0gOiB7fSksXG4gICAgICAgICAgICB9KTtcbiAgICAgICAgfVxuXG4gICAgICAgIGNvbnN0IG1pc21hdGNoZWQgPSByZXN1bHRzLmZpbHRlcigoaXRlbSkgPT4gaXRlbS52ZXJpZmllZCA9PT0gZmFsc2UgfHwgKHBhcmFtcy52ZXJpZnk9PT10cnVlICYmIGl0ZW0udmVyaWZpZWQhPT10cnVlKSk7XG4gICAgICAgIGlmIChtaXNtYXRjaGVkLmxlbmd0aCkge1xuICAgICAgICAgICAgY29uc3QgbGluZXMgPSBtaXNtYXRjaGVkLm1hcCgoaXRlbTogYW55KSA9PlxuICAgICAgICAgICAgICAgIGAke2l0ZW0ubm9kZVBhdGh9ICR7aXRlbS5wYXRofSDihpIg5pyf5pybICR7aXRlbS5leHBlY3RlZFV1aWQgPz8gJ251bGwnfe+8jOWunumZhSAke1xuICAgICAgICAgICAgICAgICAgICBpdGVtLmFjdHVhbCAmJiBpdGVtLmFjdHVhbC51dWlkID8gaXRlbS5hY3R1YWwudXVpZCA6IEpTT04uc3RyaW5naWZ5KGl0ZW0uYWN0dWFsKVxuICAgICAgICAgICAgICAgIH1gXG4gICAgICAgICAgICApO1xuICAgICAgICAgICAgdGhyb3cgT2JqZWN0LmFzc2lnbihuZXcgRXJyb3IoYOe7keWumuW3suaPkOS6pOS9huWbnuivu+acqumAmui/h++8mlxcbiR7bGluZXMuam9pbignXFxuJyl9YCkse2RhdGE6e3N1Ym1pdHRlZDppdGVtcyxyZXN1bHRzfX0pO1xuICAgICAgICB9XG5cbiAgICAgICAgcmV0dXJuIHtcbiAgICAgICAgICAgIGFwcGxpZWQ6IChwYXJhbXMgYXMgYW55KVtyZXRyeU9ubHldPzA6aXRlbXMubGVuZ3RoLFxuICAgICAgICAgICAgc3VibWl0dGVkOiAocGFyYW1zIGFzIGFueSlbcmV0cnlPbmx5XT9bXTppdGVtcyxcbiAgICAgICAgICAgIHZlcmlmaWVkQ291bnQ6IHJlc3VsdHMuZmlsdGVyKChpdGVtKSA9PiBpdGVtLnZlcmlmaWVkID09PSB0cnVlKS5sZW5ndGgsXG4gICAgICAgICAgICByZXN1bHRzLFxuICAgICAgICB9O1xuICAgIH0sXG59O1xuXG5hc3luYyBmdW5jdGlvbiBxdWVyeVByZWZhYkxpbmsobm9kZVV1aWQ6IHN0cmluZyk6IFByb21pc2U8eyBhc3NldFV1aWQ6IHN0cmluZyB8IG51bGw7IHJvb3Q6IGJvb2xlYW4gfT4ge1xuICAgIGNvbnN0IGxpbmsgPSBhd2FpdCAoRWRpdG9yLk1lc3NhZ2UucmVxdWVzdCBhcyBhbnkpKFNDRU5FLCAnZXhlY3V0ZS1zY2VuZS1zY3JpcHQnLCB7XG4gICAgICAgIG5hbWU6IHBhY2thZ2VKU09OLm5hbWUsIG1ldGhvZDogJ3ByZWZhYkxpbmsnLCBhcmdzOiBbbm9kZVV1aWRdLFxuICAgIH0pO1xuICAgIGlmICh0eXBlb2YgbGluaz8ucm9vdCAhPT0gJ2Jvb2xlYW4nKSB0aHJvdyBuZXcgRXJyb3IoJ+WcuuaZr+i/m+eoi+acqui/lOWbnuiKgueCueeahOmihOWItuS9k+WFs+iBlOS/oeaBrycpO1xuICAgIHJldHVybiBsaW5rO1xufVxuXG5hc3luYyBmdW5jdGlvbiBvdmVyd3JpdGVQcmVmYWIobm9kZVV1aWQ6IHN0cmluZywgYXNzZXRVdWlkOiBzdHJpbmcsIGZpbGU6IHN0cmluZyk6IFByb21pc2U8dm9pZD4ge1xuICAgIGNvbnN0IG9yaWdpbmFsID0gYXdhaXQgcmVhZEZpbGUoZmlsZSk7XG4gICAgY29uc3QgYmVmb3JlID0gYXdhaXQgcXVlcnlQcmVmYWJMaW5rKG5vZGVVdWlkKTtcbiAgICAvLyBnZXRkYXRhLXByZWZhYiDkuI4gbGluay1wcmVmYWIg5pivIENyZWF0b3IgMy44Ljgg5Zy65pmv6Z2i5p2/5o+Q5L6b55qE5bqP5YiX5YyW5Y+K5a6e5L6L6ZO+5o6l5o6l5Y+j44CCXG4gICAgY29uc3QgZGF0YSA9IGF3YWl0IChFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0IGFzIGFueSkoU0NFTkUsICdnZXRkYXRhLXByZWZhYicsIG5vZGVVdWlkKTtcbiAgICBjb25zdCBwYXlsb2FkID0gZGF0YT8ucHJlZmFiRGF0YSA/PyBkYXRhO1xuICAgIGNvbnN0IHNlcmlhbGl6ZWQgPSB0eXBlb2YgcGF5bG9hZCA9PT0gJ3N0cmluZycgPyBKU09OLnBhcnNlKHBheWxvYWQpIDogcGF5bG9hZDtcbiAgICBjb25zdCByb290SW5kZXggPSBzZXJpYWxpemVkPy5bMF0/LmRhdGE/Ll9faWRfXztcbiAgICBpZiAoIUFycmF5LmlzQXJyYXkoc2VyaWFsaXplZCkgfHwgc2VyaWFsaXplZFswXT8uX190eXBlX18gIT09ICdjYy5QcmVmYWInIHx8XG4gICAgICAgICFOdW1iZXIuaXNJbnRlZ2VyKHJvb3RJbmRleCkgfHwgc2VyaWFsaXplZFtyb290SW5kZXhdPy5fX3R5cGVfXyAhPT0gJ2NjLk5vZGUnKSB7XG4gICAgICAgIHRocm93IG5ldyBFcnJvcign5Zy65pmv6L+b56iL5pyq5o+Q5L6b5a6M5pW055qEIGNjLlByZWZhYiDluo/liJfljJbmlbDmja7vvIzljp/pooTliLbkvZPmnKrkv67mlLknKTtcbiAgICB9XG4gICAgbGV0IG9sZERvYzphbnk7XG4gICAgdHJ5IHtvbGREb2M9SlNPTi5wYXJzZShvcmlnaW5hbC50b1N0cmluZygndXRmOCcpLnJlcGxhY2UoL15cXHVGRUZGLywnJykpO30gY2F0Y2ggeyAvKiBub24tSlNPTiBsZWdhY3kgc25hcHNob3RzICovIH1cbiAgICBpZihuZXN0ZWRQcmVmYWIoc2VyaWFsaXplZCl8fG5lc3RlZFByZWZhYihvbGREb2MpKSB0aHJvdyBuZXcgRXJyb3IoJ+ajgOa1i+WIsOW1jOWllyBQcmVmYWIg5oiW5a6e5L6L6KaG55uW77yM5peg5rOV6K+B5piO5peg5o2f77yM6K+35YWI5Y+m5a2Y5Li65paw55qEIC5wcmVmYWInKTtcbiAgICBjb25zdCBuZXh0ID0gQnVmZmVyLmZyb20odHlwZW9mIHBheWxvYWQgPT09ICdzdHJpbmcnID8gcGF5bG9hZCA6IEpTT04uc3RyaW5naWZ5KHNlcmlhbGl6ZWQsIG51bGwsIDIpKTtcbiAgICBhd2FpdCB3aXRoQXNzZXRSb2xsYmFjayhmaWxlLCBhc3NldFV1aWQsIG9yaWdpbmFsLCBuZXh0LCBhc3luYyAoKSA9PiB7XG4gICAgICAgIGlmIChiZWZvcmUucm9vdCAmJiBiZWZvcmUuYXNzZXRVdWlkID09PSBhc3NldFV1aWQpIHtcbiAgICAgICAgICAgIC8vIOWOn+eUn+W6lOeUqOS/neeVmeWunuS+iyBvdmVycmlkZXMg5a+55bqU55qE6IqC54K55Y+K57uE5Lu2IGZpbGVJZOOAglxuICAgICAgICAgICAgaWYgKCFhd2FpdCAoRWRpdG9yLk1lc3NhZ2UucmVxdWVzdCBhcyBhbnkpKFNDRU5FLCAnYXBwbHktcHJlZmFiJywgbm9kZVV1aWQpKSB7XG4gICAgICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKCfnvJbovpHlmajmnKrog73lupTnlKjpooTliLbkvZPlrp7kvosnKTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgfSBlbHNlIHtcbiAgICAgICAgICAgIGlmICghbmV4dC5lcXVhbHMob3JpZ2luYWwpKSBhd2FpdCBzYXZlRXhpc3RpbmdBc3NldChmaWxlLCBhc3NldFV1aWQsIG5leHQpO1xuICAgICAgICAgICAgY29uc3QgbGlua2VkID0gYXdhaXQgKEVkaXRvci5NZXNzYWdlLnJlcXVlc3QgYXMgYW55KShTQ0VORSwgJ2xpbmstcHJlZmFiJywgbm9kZVV1aWQsIGFzc2V0VXVpZCk7XG4gICAgICAgICAgICBpZiAobGlua2VkID09PSBmYWxzZSkgdGhyb3cgbmV3IEVycm9yKCfnvJbovpHlmajmi5Lnu53lsIboioLngrnlhbPogZTliLDnm67moIfpooTliLbkvZMnKTtcbiAgICAgICAgfVxuICAgICAgICBjb25zdCBhZnRlciA9IGF3YWl0IHF1ZXJ5UHJlZmFiTGluayhub2RlVXVpZCk7XG4gICAgICAgIGlmICghYWZ0ZXIucm9vdCB8fCBhZnRlci5hc3NldFV1aWQgIT09IGFzc2V0VXVpZCkgdGhyb3cgbmV3IEVycm9yKCfmnKrnoa7orqToioLngrnkuI7ljp/pooTliLbkvZMgVVVJRCDnmoTlhbPogZQnKTtcbiAgICB9KTtcbn1cblxuY29uc3Qgbm9kZUNyZWF0ZVByZWZhYjogT3BlcmF0aW9uRGVmaW5pdGlvbiA9IHtcbiAgICBuYW1lOiAnbm9kZS5jcmVhdGVQcmVmYWInLFxuICAgIHRpdGxlOiAn5L+d5a2Y6IqC54K55Li66aKE5Yi25L2TJyxcbiAgICBkZXNjcmlwdGlvbjpcbiAgICAgICAgJ+aKiuWcuuaZr+iKgueCue+8iOWQq+aVtOajteWtkOagke+8ieS/neWtmOS4uiAucHJlZmFiIOi1hOa6kO+8iHNjZW5lL2NyZWF0ZS1wcmVmYWLvvIzoh6rliqjov5sgdW5kb++8ie+8jCcgK1xuICAgICAgICAn6IqC54K55pys6Lqr5Lya5Y+Y5oiQ6aKE5Yi25L2T5a6e5L6L44CCdXJsIOeVmeepuuWImeWtmOWIsCBkYjovL2Fzc2V0cy9wcmVmYWJzLzzoioLngrnlkI0+LnByZWZhYu+8jCcgK1xuICAgICAgICAn55uu5qCH55uu5b2V5LiN5a2Y5Zyo5pe26Ieq5Yqo5Yib5bu644CCJyxcbiAgICBwYXJhbXM6IHtcbiAgICAgICAgbm9kZTogJ+iKgueCuSB1dWlk77yM55WZ56m65YiZ55So5b2T5YmN6YCJ5Lit6IqC54K5JyxcbiAgICAgICAgdXJsOiAn55uu5qCH6Lev5b6E77yM5aaCIGRiOi8vYXNzZXRzL3ByZWZhYnMvQ2FyZHMucHJlZmFiJyxcbiAgICAgICAgb3ZlcndyaXRlOiAn5ZCM5ZCNIC5wcmVmYWIg5bey5a2Y5Zyo5pe25piv5ZCm5L+d55WZ6LWE5rqQIFVVSUQg5bm26KaG55uW77yM6buY6K6kIGZhbHNlJyxcbiAgICB9LFxuICAgIHNjaGVtYToge1xuICAgICAgICB0eXBlOiAnb2JqZWN0JyxcbiAgICAgICAgcHJvcGVydGllczoge1xuICAgICAgICAgICAgbm9kZTogeyB0eXBlOiAnc3RyaW5nJywgZGVzY3JpcHRpb246ICfoioLngrkgdXVpZO+8jOeVmeepuuWImeeUqOW9k+WJjemAieS4reiKgueCuScgfSxcbiAgICAgICAgICAgIHVybDogeyB0eXBlOiAnc3RyaW5nJywgZGVzY3JpcHRpb246ICfnm67moIfot6/lvoQgZGI6Ly9hc3NldHMvLi4uLnByZWZhYu+8jOeVmeepuuWImeeUqCBkYjovL2Fzc2V0cy9wcmVmYWJzLzzoioLngrnlkI0+LnByZWZhYicgfSxcbiAgICAgICAgICAgIG92ZXJ3cml0ZTogeyB0eXBlOiAnYm9vbGVhbicsIGRlc2NyaXB0aW9uOiAn5ZCM5ZCN6LWE5rqQ5bey5a2Y5Zyo5pe25piv5ZCm5L+d55WZ6LWE5rqQIFVVSUQg5bm26KaG55uWJyB9LFxuICAgICAgICB9LFxuICAgICAgICBhZGRpdGlvbmFsUHJvcGVydGllczogZmFsc2UsXG4gICAgfSxcbiAgICBhc3luYyBydW4ocGFyYW1zKSB7XG4gICAgICAgIGxldCBub2RlVXVpZCA9IHBpY2tTdHJpbmcocGFyYW1zLCAnbm9kZScsICcnKS50cmltKCk7XG4gICAgICAgIGxldCBzb3VyY2UgPSAncGFyYW1zJztcbiAgICAgICAgaWYgKCFub2RlVXVpZCkge1xuICAgICAgICAgICAgbm9kZVV1aWQgPSBnZXRTZWxlY3RlZE5vZGVVdWlkcygpWzBdIHx8ICcnO1xuICAgICAgICAgICAgc291cmNlID0gJ3NlbGVjdGlvbic7XG4gICAgICAgIH1cbiAgICAgICAgaWYgKCFub2RlVXVpZCkge1xuICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKCfmsqHmnInmjIflrproioLngrnvvIzkuZ/msqHmnInpgInkuK3ku7vkvZXoioLngrknKTtcbiAgICAgICAgfVxuXG4gICAgICAgIGNvbnN0IHRyZWU6IGFueSA9IGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoU0NFTkUsICdxdWVyeS1ub2RlLXRyZWUnKTtcbiAgICAgICAgY29uc3QgdGFyZ2V0ID0gZmluZE5vZGVJblRyZWUodHJlZSwgbm9kZVV1aWQpO1xuICAgICAgICBpZiAoIXRhcmdldCkge1xuICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKGDlnLrmma/ph4zmib7kuI3liLDoioLngrk6ICR7bm9kZVV1aWR9YCk7XG4gICAgICAgIH1cbiAgICAgICAgY29uc3Qgc2NlbmVSb290VXVpZCA9IGR1bXBWYWx1ZTxzdHJpbmc+KHRyZWU/LnV1aWQsICcnKTtcbiAgICAgICAgaWYgKHNjZW5lUm9vdFV1aWQgJiYgc2NlbmVSb290VXVpZCA9PT0gbm9kZVV1aWQpIHtcbiAgICAgICAgICAgIHRocm93IG5ldyBFcnJvcign5LiN6IO95oqK5Zy65pmv5qC55L+d5a2Y5Li66aKE5Yi25L2T77yM6K+35oyH5a6a5a6D55qE5p+Q5Liq5a2Q6IqC54K5Jyk7XG4gICAgICAgIH1cbiAgICAgICAgY29uc3Qgbm9kZU5hbWUgPSBkdW1wVmFsdWU8c3RyaW5nPih0YXJnZXQubmFtZSwgJycpO1xuXG4gICAgICAgIGxldCB1cmwgPSBwaWNrU3RyaW5nKHBhcmFtcywgJ3VybCcsICcnKS50cmltKCk7XG4gICAgICAgIGlmICghdXJsKSB7XG4gICAgICAgICAgICBpZiAoIW5vZGVOYW1lKSB7XG4gICAgICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKCfoioLngrnmsqHmnInlkI3lrZfvvIzml6Dms5Xmjqjlr7zpu5jorqTot6/lvoTvvIzor7fmmL7lvI/kvKAgdXJsJyk7XG4gICAgICAgICAgICB9XG4gICAgICAgICAgICB1cmwgPSBgZGI6Ly9hc3NldHMvcHJlZmFicy8ke25vZGVOYW1lfS5wcmVmYWJgO1xuICAgICAgICB9XG4gICAgICAgIGlmICghdXJsLnN0YXJ0c1dpdGgoJ2RiOi8vYXNzZXRzLycpKSB7XG4gICAgICAgICAgICB0aHJvdyBuZXcgRXJyb3IoYHVybCDlv4XpobvkvY3kuo4gZGI6Ly9hc3NldHMvIOS4izogJHt1cmx9YCk7XG4gICAgICAgIH1cbiAgICAgICAgaWYgKCF1cmwuZW5kc1dpdGgoJy5wcmVmYWInKSkge1xuICAgICAgICAgICAgdXJsID0gYCR7dXJsfS5wcmVmYWJgO1xuICAgICAgICB9XG4gICAgICAgIGF3YWl0IGNoZWNrSW1wb3J0RGVzdGluYXRpb24oZGJVcmxUb0Ficyh1cmwpKTtcbiAgICAgICAgaWYoL1xcLig/OmdsYnxnbHRmfGZieClcXC8vaS50ZXN0KHVybCkpIHRocm93IG5ldyBFcnJvcign5LiN6IO955u05o6l6KaG55uW5qih5Z6L5YaF5bWM6aKE5Yi25L2T77yM6K+35L+d5a2Y5Li654us56uLIC5wcmVmYWInKTtcblxuICAgICAgICAvLyDpgJDnuqfnoa7kv53niLbnm67lvZXlrZjlnKjvvIhjcmVhdGUtYXNzZXQg55qEIHNvdXJjZSDkvKAgbnVsbCDljbPliJvlu7rnm67lvZXvvIlcbiAgICAgICAgY29uc3QgZm9sZGVyU2VnbWVudHMgPSB1cmwuc2xpY2UoJ2RiOi8vYXNzZXRzLycubGVuZ3RoKS5zcGxpdCgnLycpLnNsaWNlKDAsIC0xKTtcbiAgICAgICAgbGV0IGZvbGRlclVybCA9ICdkYjovL2Fzc2V0cyc7XG4gICAgICAgIGNvbnN0IGNyZWF0ZWRGb2xkZXJzOiBzdHJpbmdbXSA9IFtdO1xuICAgICAgICBmb3IgKGNvbnN0IHNlZ21lbnQgb2YgZm9sZGVyU2VnbWVudHMpIHtcbiAgICAgICAgICAgIGlmICghc2VnbWVudCkgY29udGludWU7XG4gICAgICAgICAgICBmb2xkZXJVcmwgPSBgJHtmb2xkZXJVcmx9LyR7c2VnbWVudH1gO1xuICAgICAgICAgICAgY29uc3QgZXhpc3RzID0gYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChBU1NFVF9EQiwgJ3F1ZXJ5LWFzc2V0LWluZm8nLCBmb2xkZXJVcmwpO1xuICAgICAgICAgICAgaWYgKCFleGlzdHMpIHtcbiAgICAgICAgICAgICAgICBjb25zdCBjcmVhdGVkID0gYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChBU1NFVF9EQiwgJ2NyZWF0ZS1hc3NldCcsIGZvbGRlclVybCwgbnVsbCk7XG4gICAgICAgICAgICAgICAgaWYgKCFjcmVhdGVkKSB7XG4gICAgICAgICAgICAgICAgICAgIHRocm93IG5ldyBFcnJvcihg5Yib5bu655uu5b2V5aSx6LSlOiAke2ZvbGRlclVybH1gKTtcbiAgICAgICAgICAgICAgICB9XG4gICAgICAgICAgICAgICAgY3JlYXRlZEZvbGRlcnMucHVzaChmb2xkZXJVcmwpO1xuICAgICAgICAgICAgfVxuICAgICAgICB9XG5cbiAgICAgICAgY29uc3QgZmlsZSA9IGRiVXJsVG9BYnModXJsKTtcbiAgICAgICAgcmV0dXJuIHdpdGhBc3NldFdyaXRlKGZpbGUsIGFzeW5jICgpID0+IHtcbiAgICAgICAgICAgIGNvbnN0IGV4aXN0aW5nID0gYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChBU1NFVF9EQiwgJ3F1ZXJ5LWFzc2V0LWluZm8nLCB1cmwpO1xuICAgICAgICAgICAgbGV0IHByZWZhYlV1aWQ6IHN0cmluZztcbiAgICAgICAgICAgIGlmIChleGlzdGluZykge1xuICAgICAgICAgICAgICAgIGlmIChwYXJhbXM/Lm92ZXJ3cml0ZSAhPT0gdHJ1ZSkgdGhyb3cgbmV3IEVycm9yKGDpooTliLbkvZPlt7LlrZjlnKg6ICR7dXJsfe+8iOWPr+S8oCBvdmVyd3JpdGU9dHJ1ZSDopobnm5bvvIlgKTtcbiAgICAgICAgICAgICAgICBpZiAoZXhpc3RpbmcudHlwZSAhPT0gJ2NjLlByZWZhYicgJiYgZXhpc3RpbmcuaW1wb3J0ZXIgIT09ICdwcmVmYWInKSB7XG4gICAgICAgICAgICAgICAgICAgIHRocm93IG5ldyBFcnJvcihg55uu5qCH5LiN5piv6aKE5Yi25L2TOiAke3VybH1gKTtcbiAgICAgICAgICAgICAgICB9XG4gICAgICAgICAgICAgICAgYXdhaXQgb3ZlcndyaXRlUHJlZmFiKG5vZGVVdWlkLCBleGlzdGluZy51dWlkLCBmaWxlKTtcbiAgICAgICAgICAgICAgICBwcmVmYWJVdWlkID0gZXhpc3RpbmcudXVpZDtcbiAgICAgICAgICAgIH0gZWxzZSB7XG4gICAgICAgICAgICAgICAgcHJlZmFiVXVpZCA9IGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoU0NFTkUsICdjcmVhdGUtcHJlZmFiJywgbm9kZVV1aWQsIHVybCk7XG4gICAgICAgICAgICAgICAgaWYgKCFwcmVmYWJVdWlkKSB0aHJvdyBuZXcgRXJyb3IoYGNyZWF0ZS1wcmVmYWIg5rKh5pyJ6L+U5Zue6LWE5rqQIHV1aWQ6ICR7dXJsfWApO1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgcmV0dXJuIHsgbm9kZTogbm9kZVV1aWQsIG5vZGVOYW1lLCB1cmwsIHByZWZhYlV1aWQsIGNyZWF0ZWRGb2xkZXJzLCBzb3VyY2UsXG4gICAgICAgICAgICAgICAgYWN0aW9uOmV4aXN0aW5nPydvdmVyd3JpdGUnOidjcmVhdGUnLHByZXNlcnZlZFV1aWQ6ZXhpc3Rpbmc/ZXhpc3RpbmcudXVpZD09PXByZWZhYlV1aWQ6bnVsbCB9O1xuICAgICAgICB9KTtcbiAgICB9LFxufTtcblxuY29uc3QgcHJlZmFiT3BlbjogT3BlcmF0aW9uRGVmaW5pdGlvbiA9IHtcbiAgICBuYW1lOiAncHJlZmFiLm9wZW4nLFxuICAgIHRpdGxlOiAn5omT5byA6aKE5Yi25L2TJyxcbiAgICAgICAgZGVzY3JpcHRpb246XG4gICAgICAgICAgICAn6L+b5YWl6aKE5Yi25L2T57yW6L6R5qih5byP77yI562J5Lu36LWE5rqQ566h55CG5Zmo6YeM5Y+M5Ye7IC5wcmVmYWLvvInjgILmma7pgJrlnLrmma/kuIvlhYjkv53lrZjlvZPliY3lnLrmma/pgb/lhY3lvLnnqpfvvIwnICtcbiAgICAgICAgICAgICflho3otbAgYXNzZXQtZGIvb3Blbi1hc3NldCDlubbova7or6Lnoa7orqTlvZPliY3nvJbovpHmlofmoaPliIfmjaLlrozmiJDjgIInICtcbiAgICAgICAgICAgICfoi6Xlt7LlpITkuo7lj6bkuIDkuKrpooTliLbkvZPnmoTnvJbovpHmqKHlvI/kvJrnm7TmjqXmiqXplJnvvIhzY2VuZS9zYXZlLXNjZW5lIOWvuemihOWItuS9k+aWh+aho+aXoOaViOOAgeWIh+aNouWPr+iDveW8ueOAjOaYr+WQpuS/neWtmOOAjeWvueivneahhu+8ie+8jOehruiupOWMheijueWcuuaZr+aXoOacquS/neWtmOS/ruaUueaXtuWPr+S8oCBhc3N1bWVDbGVhbj10cnVlIOi3s+i/h+ajgOafpeOAgicgK1xuICAgICAgICAgICAgJ+azqOaEj++8mnNjZW5lL29wZW4tc2NlbmUg5a+5IHByZWZhYiB1dWlkIOaXoOaViO+8iOS8muiiq+W/veeVpe+8ie+8m3NjZW5lLm9wZW4g5Lmf5LiN6KaB55So4oCU4oCU5a6D5YaF6YOo5YWIIGxvYWQtZW1wdHktc2NlbmXvvIzkvJrkuqfnlJ/ml6DmoIfpopjlnLrmma/ov5vogIzlvLnjgIzkv53lrZjjgI3lr7nor53moYbjgIInLFxuICAgIHBhcmFtczoge1xuICAgICAgICB1cmw6ICfpooTliLbkvZMgZGI6Ly8g6Lev5b6E5oiWIHV1aWTvvIzlpoIgZGI6Ly9hc3NldHMvcHJlZmFicy9Gb28ucHJlZmFiJyxcbiAgICAgICAgc2F2ZUN1cnJlbnQ6ICfov5vlhaXliY3mmK/lkKbkv53lrZjlvZPliY3lnLrmma/vvIzpu5jorqQgdHJ1ZScsXG4gICAgICAgIGFzc3VtZUNsZWFuOiAn5bey5aSE5LqO6aKE5Yi25L2T57yW6L6R5qih5byP5pe25piv5ZCm6Lez6L+H5a6J5YWo5qOA5p+l57un57ut5YiH5o2i77yI5LuF6ZmQ56Gu6K6k5b2T5YmN6aKE5Yi25L2T5peg5pyq5L+d5a2Y5L+u5pS577yJ77yM6buY6K6kIGZhbHNlJyxcbiAgICAgICAgdGltZW91dDogJ+etieW+hei/m+WFpemihOWItuS9k+e8lui+keaooeW8j+eahOi2heaXtuavq+enku+8jOm7mOiupCAzMDAwMCcsXG4gICAgfSxcbiAgICBzY2hlbWE6IHtcbiAgICAgICAgdHlwZTogJ29iamVjdCcsXG4gICAgICAgIHByb3BlcnRpZXM6IHtcbiAgICAgICAgICAgIHVybDogeyB0eXBlOiAnc3RyaW5nJywgZGVzY3JpcHRpb246ICfpooTliLbkvZMgZGI6Ly8g6Lev5b6E5oiWIHV1aWQnIH0sXG4gICAgICAgICAgICBzYXZlQ3VycmVudDogeyB0eXBlOiAnYm9vbGVhbicsIGRlc2NyaXB0aW9uOiAn6buY6K6kIHRydWUnIH0sXG4gICAgICAgICAgICBhc3N1bWVDbGVhbjogeyB0eXBlOiAnYm9vbGVhbicsIGRlc2NyaXB0aW9uOiAn6aKE5Yi25L2T57yW6L6R5qih5byP5LiL6Lez6L+H5a6J5YWo5qOA5p+l77yM6buY6K6kIGZhbHNlJyB9LFxuICAgICAgICAgICAgdGltZW91dDogeyB0eXBlOiAnaW50ZWdlcicsIG1pbmltdW06IDEwMDAsIG1heGltdW06IDEyMDAwMCwgZGVzY3JpcHRpb246ICfpu5jorqQgMzAwMDAnIH0sXG4gICAgICAgIH0sXG4gICAgICAgIHJlcXVpcmVkOiBbJ3VybCddLFxuICAgICAgICBhZGRpdGlvbmFsUHJvcGVydGllczogZmFsc2UsXG4gICAgfSxcbiAgICBhc3luYyBydW4ocGFyYW1zKSB7XG4gICAgICAgIGNvbnN0IHVybCA9IHBpY2tTdHJpbmcocGFyYW1zLCAndXJsJywgJycpLnRyaW0oKTtcbiAgICAgICAgaWYgKCF1cmwpIHRocm93IG5ldyBFcnJvcign5b+F6aG75oyH5a6aIHVybO+8iGRiOi8vIOi3r+W+hOaIliB1dWlk77yJJyk7XG4gICAgICAgIGxldCB1dWlkID0gdXJsO1xuICAgICAgICBpZiAodXJsLnN0YXJ0c1dpdGgoJ2RiOi8vJykpIHtcbiAgICAgICAgICAgIGNvbnN0IGluZm86IGFueSA9IGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoQVNTRVRfREIsICdxdWVyeS1hc3NldC1pbmZvJywgdXJsKTtcbiAgICAgICAgICAgIGlmICghaW5mbyB8fCAhaW5mby51dWlkKSB0aHJvdyBuZXcgRXJyb3IoYOaJvuS4jeWIsOmihOWItuS9k+i1hOS6pzogJHt1cmx9YCk7XG4gICAgICAgICAgICBpZiAoaW5mby50eXBlICYmIGluZm8udHlwZSAhPT0gJ3ByZWZhYicgJiYgaW5mby50eXBlICE9PSAnY2MuUHJlZmFiJykge1xuICAgICAgICAgICAgICAgIHRocm93IG5ldyBFcnJvcihg55uu5qCH5LiN5piv6aKE5Yi25L2T77yIJHtpbmZvLnR5cGV977yJOiAke2luZm8udXJsIHx8IHVybH1gKTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIHV1aWQgPSBTdHJpbmcoaW5mby51dWlkKTtcbiAgICAgICAgfVxuICAgICAgICAvLyDlt7LlpITkuo7pooTliLbkvZPnvJbovpHmqKHlvI/ml7bnm7TmjqXlsJ3or5Ugb3Blbi1hc3NldCDliIfmjaLvvIhwcmVmYWLihpJwcmVmYWIg5pyq5YWF5YiG6aqM6K+B77yM5aSx6LSl6LWw6LaF5pe25o+Q56S677yJXG4gICAgICAgIGNvbnN0IG1vZGUgPSBhd2FpdCBkZXRlY3RQcmVmYWJNb2RlKCk7XG4gICAgICAgIGlmIChtb2RlLmluUHJlZmFiTW9kZSkge1xuICAgICAgICAgICAgaWYgKHBhcmFtcz8uYXNzdW1lQ2xlYW4gIT09IHRydWUpIHtcbiAgICAgICAgICAgICAgICB0aHJvdyBwcmVmYWJNb2RlQmxvY2tlZEVycm9yKG1vZGUucHJlZmFiTmFtZSwgYOaJk+W8gOmihOWItuS9kyAke3VybH1gKTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgfVxuICAgICAgICBpZiAocGFyYW1zPy5zYXZlQ3VycmVudCAhPT0gZmFsc2UgJiYgIW1vZGUuaW5QcmVmYWJNb2RlKSB7XG4gICAgICAgICAgICB0cnkge1xuICAgICAgICAgICAgICAgIGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoU0NFTkUsICdzYXZlLXNjZW5lJyk7XG4gICAgICAgICAgICB9IGNhdGNoIChlKSB7XG4gICAgICAgICAgICAgICAgLy8g5L+d5a2Y5aSx6LSl5LiN6Zi75pat77yI5peg5qCH6aKY5pyq5L+d5a2Y5Zy65pmv5Lya5by55a+56K+d5qGG77yM5Lq65bel5aSE55CG5ZCO6L2u6K+i57un57ut77yJXG4gICAgICAgICAgICB9XG4gICAgICAgIH1cbiAgICAgICAgLy8gc2NlbmUvb3Blbi1zY2VuZSDlr7kgcHJlZmFiIHV1aWQg5peg5pWI77yI5a6e5rWL6KKr5b+955Wl44CB5Zy65pmv5LiN5YiH5o2i77yJ77ybXG4gICAgICAgIC8vIOaJk+W8gOmihOWItuS9k+eahOato+ehrumAmumBk+aYryBhc3NldC1kYi9vcGVuLWFzc2V077yI562J5Lu36LWE5rqQ566h55CG5Zmo5Y+M5Ye777yJ44CCXG4gICAgICAgIC8vIOazqOaEjyBxdWVyeS1jdXJyZW50LXNjZW5lIOWcqOmihOWItuS9k+aooeW8j+S4i+S7jei/lOWbnuWcuuaZr+mhteetviB1dWlk77yM5LiN5Y+N5pig57yW6L6R5Lit55qE5paH5qGj77ybXG4gICAgICAgIC8vIOimgeeUqCBxdWVyeS1ub2RlLXRyZWUg55qE5qC5IHV1aWTigJTigJTpooTliLbkvZPmqKHlvI/kuIvmlofmoaPmmK/ljIXkuobkuIDlsYLnmoTkuLTml7blnLrmma9cbiAgICAgICAgLy8g77yIPOWQjeWtlz4tc2NlbmXvvIzmoLnkuIvmnIkgc2hvdWxkX2hpZGVfaW5faGllcmFyY2h577yJ77yM5oiQ5Yqf5Yik5a6aID0g5qC5IHV1aWQg55u45a+55omT5byA5YmN5Y+Y5YyW77yI6L+e57ut5Lik5qyh6K+75Yiw5omN566X56iz5a6a77yJXG4gICAgICAgIGNvbnN0IHRpbWVvdXQgPSBwaWNrTnVtYmVyKHBhcmFtcywgJ3RpbWVvdXQnLCAzMDAwMCkgfHwgMzAwMDA7XG4gICAgICAgIGNvbnN0IHN3aXRjaGVkID0gYXdhaXQgb3BlbkFzc2V0QW5kUG9sbCh1dWlkLCB0aW1lb3V0KTtcbiAgICAgICAgY29uc3QgcmVzdWx0OiBhbnkgPSB7IG9wZW5lZDogc3dpdGNoZWQub3BlbmVkLCBwcmVmYWJVdWlkOiB1dWlkLCBmcm9tU2NlbmU6IHN3aXRjaGVkLmZyb20gfHwgbnVsbCwgY3VycmVudFNjZW5lOiBzd2l0Y2hlZC5jdXJyZW50IHx8IG51bGwsIHJlcXVlc3RlZDogdHJ1ZSB9O1xuICAgICAgICBpZiAoIXJlc3VsdC5vcGVuZWQpIHtcbiAgICAgICAgICAgIHJlc3VsdC5oaW50ID0gJ+i2heaXtuacquWIh+aNouaWh+aho++8muWPr+iDveW9k+WJjeW3suWkhOS6juivpemihOWItuS9k+eahOe8lui+keaooeW8j++8jOaIluW9k+WJjeaYr+aXoOagh+mimOacquS/neWtmOWcuuaZr+aXtue8lui+keWZqOW8ueS6huS/neWtmOWvueivneahhu+8iOWkhOeQhuWQjumHjeivle+8iSc7XG4gICAgICAgIH1cbiAgICAgICAgcmV0dXJuIHJlc3VsdDtcbiAgICB9LFxufTtcblxuY29uc3Qgc2NlbmVTYXZlOiBPcGVyYXRpb25EZWZpbml0aW9uID0ge1xuICAgIG5hbWU6ICdzY2VuZS5zYXZlJyxcbiAgICB0aXRsZTogJ+S/neWtmOWcuuaZrycsXG4gICAgZGVzY3JpcHRpb246XG4gICAgICAgICfpgJrov4cgc2NlbmUvc2F2ZS1zY2VuZSDkv53lrZjlvZPliY3lnLrmma/vvIzov5Tlm57kv53lrZjnu5PmnpzjgIInICtcbiAgICAgICAgJ+mihOWItuS9k+e8lui+keaooeW8j+S4i+S8muebtOaOpeaKpemUmeaLkue7ne+8iOivpeaooeW8j+S4i+S/neWtmOaYr+ebsueahO+8mnF1ZXJ5LWRpcnR5IOaBkiBmYWxzZeOAgXNhdmUtc2NlbmUg6L+U5ZueIG51bGzvvIzov5jlj6/og73loLXlnKjjgIzmmK/lkKbkv53lrZjjgI3lr7nor53moYbkuIrvvInvvIzor7flhYjkurrlt6Xkv53lrZgv5YWz6Zet6aKE5Yi25L2T6aG1562+JyxcbiAgICBwYXJhbXM6IHt2ZXJpZnk6J+S/neWtmOWQjuivu+WPluejgeebmOaWh+S7tumqjOivgeaMgeS5heWMlicsZXhwZWN0OmV4cGVjdFNjaGVtYS5kZXNjcmlwdGlvbn0sXG4gICAgc2NoZW1hOiB7dHlwZTonb2JqZWN0Jyxwcm9wZXJ0aWVzOnt2ZXJpZnk6e3R5cGU6J2Jvb2xlYW4nfSxleHBlY3Q6ZXhwZWN0U2NoZW1hfSxhZGRpdGlvbmFsUHJvcGVydGllczpmYWxzZX0sXG4gICAgYXN5bmMgcnVuKHBhcmFtcykge1xuICAgICAgICBjb25zdCBleHBlY3Q9ZXhwZWN0YXRpb25zKHBhcmFtcy5leHBlY3QpO1xuICAgICAgICBjb25zdCB2ZXJpZnk9cGFyYW1zLnZlcmlmeT09PXRydWUgfHwgISFleHBlY3QubGVuZ3RoO1xuICAgICAgICAvLyDpooTliLbkvZPnvJbovpHmqKHlvI/kuIvkv53lrZjmmK/nm7LnmoTvvJpxdWVyeS1kaXJ0eSDmgZIgZmFsc2XjgIFzYXZlLXNjZW5lIOi/lOWbniBudWxs77yMXG4gICAgICAgIC8vIOi/mOWPr+iDveiiq+OAjOaYr+WQpuS/neWtmOOAjeWvueivneahhuWgteS9j++8iDIwMjYtMTAg5bu6IHJwcy5zY2VuZSDml7blrp7mtYvloLXkuoYgMjQg56eS55u05Yiw5Lq65bel5Y+W5raI77yJ77yM55u05o6l5ouS57udXG4gICAgICAgIGNvbnN0IG1vZGUgPSBhd2FpdCBkZXRlY3RQcmVmYWJNb2RlKCk7XG4gICAgICAgIGlmIChtb2RlLmluUHJlZmFiTW9kZSkge1xuICAgICAgICAgICAgdGhyb3cgcHJlZmFiTW9kZUJsb2NrZWRFcnJvcihtb2RlLnByZWZhYk5hbWUsICfkv53lrZjlvZPliY3lnLrmma8nKTtcbiAgICAgICAgfVxuICAgICAgICBjb25zdCB0cmVlPXZlcmlmeT9hd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KFNDRU5FLCdxdWVyeS1ub2RlLXRyZWUnKTpudWxsO1xuICAgICAgICBpZih2ZXJpZnkpIHtcbiAgICAgICAgICAgIGNvbnN0IHJlc3VsdD1hd2FpdCBzY2VuZVZhbGlkYXRlLnJ1bih7ZXhwZWN0fSk7XG4gICAgICAgICAgICBpZighcmVzdWx0LnZlcmlmaWVkIHx8IHJlc3VsdC5zY2VuZVV1aWQhPT11bndyYXAodHJlZT8udXVpZCkpIHRocm93IE9iamVjdC5hc3NpZ24obmV3IEVycm9yKCfkv53lrZjliY3lnLrmma/mo4Dmn6XmnKrpgJrov4cnKSx7ZGF0YTpyZXN1bHR9KTtcbiAgICAgICAgfVxuICAgICAgICBjb25zdCBkaXJ0eUJlZm9yZSA9IGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoU0NFTkUsICdxdWVyeS1kaXJ0eScpO1xuICAgICAgICAvLyDms6jmhI/vvJozLjguOCDnmoQgc2F2ZS1zY2VuZSDov5Tlm57nmoTmmK/lnLrmma8gdXVpZO+8jOS4jeaYryBkYjovLyDot6/lvoRcbiAgICAgICAgY29uc3Qgc2NlbmVVdWlkID0gYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChTQ0VORSwgJ3NhdmUtc2NlbmUnKTtcbiAgICAgICAgY29uc3QgZGlydHlBZnRlciA9IGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoU0NFTkUsICdxdWVyeS1kaXJ0eScpO1xuICAgICAgICBsZXQgdXJsOiBzdHJpbmcgfCBudWxsID0gbnVsbDtcbiAgICAgICAgaWYgKHNjZW5lVXVpZCkge1xuICAgICAgICAgICAgdHJ5IHtcbiAgICAgICAgICAgICAgICB1cmwgPSBhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KEFTU0VUX0RCLCAncXVlcnktcGF0aCcsIHNjZW5lVXVpZCk7XG4gICAgICAgICAgICB9IGNhdGNoIChlKSB7XG4gICAgICAgICAgICAgICAgdXJsID0gbnVsbDtcbiAgICAgICAgICAgIH1cbiAgICAgICAgfVxuICAgICAgICBjb25zdCByZWNlaXB0PXsgZGlydHlCZWZvcmUsZGlydHlBZnRlcixzY2VuZVV1aWQ6c2NlbmVVdWlkfHxudWxsLHVybDp1cmx8fG51bGwgfTtcbiAgICAgICAgaWYoIXZlcmlmeSkgcmV0dXJuIHJlY2VpcHQ7XG4gICAgICAgIGlmKCFzY2VuZVV1aWQgfHwgc2NlbmVVdWlkIT09dW53cmFwKHRyZWU/LnV1aWQpIHx8IGRpcnR5QWZ0ZXIgfHwgIXVybClcbiAgICAgICAgICAgIHRocm93IE9iamVjdC5hc3NpZ24obmV3IEVycm9yKCfkv53lrZjlkI7mnKrog73noa7orqTmlofmoaPjgIHot6/lvoTkuI7mnKrkv53lrZjnirbmgIEnKSx7ZGF0YTp7Li4ucmVjZWlwdCx2ZXJpZmllZDpmYWxzZX19KTtcbiAgICAgICAgdHJ5IHtcbiAgICAgICAgICAgIGNvbnN0IGRpc2s9YXdhaXQgdmVyaWZ5RGlzayh1cmwuc3RhcnRzV2l0aCgnZGI6Ly8nKT9kYlVybFRvQWJzKHVybCk6dXJsLHNjZW5lVXVpZCx0cmVlLGV4cGVjdCxcbiAgICAgICAgICAgICAgICBpZD0+c2NlbmVNZXRob2QoJ2luc3BlY3RQcmVmYWJJbnN0YW5jZScsaWQpKTtcbiAgICAgICAgICAgIHJldHVybiB7Li4ucmVjZWlwdCxkaXNrLHZlcmlmaWVkOnRydWV9O1xuICAgICAgICB9IGNhdGNoKGVycjphbnkpe1xuICAgICAgICAgICAgdGhyb3cgT2JqZWN0LmFzc2lnbihuZXcgRXJyb3IoJ+W3suS/neWtmO+8jOagoemqjOWksei0pe+8micrZXJyLm1lc3NhZ2UpLHtkYXRhOnsuLi5yZWNlaXB0LGRpc2s6ZXJyLmRhdGEsdmVyaWZpZWQ6ZmFsc2V9fSk7XG4gICAgICAgIH1cbiAgICB9LFxufTtcblxuY29uc3QgYXNzZXRMaXN0OiBPcGVyYXRpb25EZWZpbml0aW9uID0ge1xuICAgIG5hbWU6ICdhc3NldC5saXN0JyxcbiAgICB0aXRsZTogJ+i1hOa6kOWIl+ihqCcsXG4gICAgZGVzY3JpcHRpb246ICfpgJrov4cgYXNzZXQtZGIvcXVlcnktYXNzZXRzIOWIl+WHuumhueebrui1hOa6kCcsXG4gICAgcGFyYW1zOiB7XG4gICAgICAgIHBhdHRlcm46ICfot6/lvoTljLnphY3vvIzpu5jorqQgZGI6Ly9hc3NldHMvKionLFxuICAgICAgICBsaW1pdDogJ+acgOWkmui/lOWbnuadoeaVsO+8jOm7mOiupCA1MCcsXG4gICAgfSxcbiAgICBzY2hlbWE6IHtcbiAgICAgICAgdHlwZTogJ29iamVjdCcsXG4gICAgICAgIHByb3BlcnRpZXM6IHtcbiAgICAgICAgICAgIHBhdHRlcm46IHsgdHlwZTogJ3N0cmluZycsIGRlc2NyaXB0aW9uOiAn6Lev5b6E5Yy56YWN77yIZ2xvYnPvvInvvIzpu5jorqQgZGI6Ly9hc3NldHMvKionIH0sXG4gICAgICAgICAgICBsaW1pdDogeyB0eXBlOiAnbnVtYmVyJywgZGVzY3JpcHRpb246ICfmnIDlpJrov5Tlm57mnaHmlbDvvIzpu5jorqQgNTAnIH0sXG4gICAgICAgIH0sXG4gICAgICAgIGFkZGl0aW9uYWxQcm9wZXJ0aWVzOiBmYWxzZSxcbiAgICB9LFxuICAgIGFzeW5jIHJ1bihwYXJhbXMpIHtcbiAgICAgICAgY29uc3QgcGF0dGVybiA9IHBpY2tTdHJpbmcocGFyYW1zLCAncGF0dGVybicsICcnKSB8fCAnZGI6Ly9hc3NldHMvKionO1xuICAgICAgICBjb25zdCBsaW1pdCA9IHBpY2tOdW1iZXIocGFyYW1zLCAnbGltaXQnLCA1MCkgfHwgNTA7XG4gICAgICAgIGNvbnN0IGFzc2V0czogYW55W10gPSBhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KEFTU0VUX0RCLCAncXVlcnktYXNzZXRzJywgeyBwYXR0ZXJuIH0pO1xuICAgICAgICBjb25zdCBsaXN0ID0gKGFzc2V0cyB8fCBbXSkuc2xpY2UoMCwgbGltaXQpLm1hcCgoYXNzZXQ6IGFueSkgPT4gKHtcbiAgICAgICAgICAgIHVybDogYXNzZXQudXJsLFxuICAgICAgICAgICAgdXVpZDogYXNzZXQudXVpZCxcbiAgICAgICAgICAgIHR5cGU6IGFzc2V0LnR5cGUsXG4gICAgICAgICAgICBmaWxlOiBhc3NldC5maWxlLFxuICAgICAgICB9KSk7XG4gICAgICAgIHJldHVybiB7IHBhdHRlcm4sIHRvdGFsOiAoYXNzZXRzIHx8IFtdKS5sZW5ndGgsIGxpc3RlZDogbGlzdC5sZW5ndGgsIGFzc2V0czogbGlzdCB9O1xuICAgIH0sXG59O1xuXG5jb25zdCBhc3NldERlbGV0ZTogT3BlcmF0aW9uRGVmaW5pdGlvbiA9IHtcbiAgICBuYW1lOiAnYXNzZXQuZGVsZXRlJyxcbiAgICB0aXRsZTogJ+WIoOmZpOi1hOa6kCcsXG4gICAgZGVzY3JpcHRpb246ICfliKDpmaQgYXNzZXRzIOS4i+eahOi1hOa6kO+8iOiEmuacrCAvIOmihOWItuS9kyAvIOi0tOWbvuetie+8ie+8jOS8oCB1dWlkIOaIliBkYjovLyDot6/lvoQnLFxuICAgIHBhcmFtczoge1xuICAgICAgICB1dWlkOiAn6LWE5rqQIHV1aWQnLFxuICAgICAgICB1cmw6ICfotYTmupDot6/lvoTvvIzlpoIgZGI6Ly9hc3NldHMvc2NyaXB0cy9QbGF5ZXIudHMnLFxuICAgIH0sXG4gICAgc2NoZW1hOiB7XG4gICAgICAgIHR5cGU6ICdvYmplY3QnLFxuICAgICAgICBwcm9wZXJ0aWVzOiB7XG4gICAgICAgICAgICB1dWlkOiB7IHR5cGU6ICdzdHJpbmcnLCBkZXNjcmlwdGlvbjogJ+i1hOa6kCB1dWlkJyB9LFxuICAgICAgICAgICAgdXJsOiB7IHR5cGU6ICdzdHJpbmcnLCBkZXNjcmlwdGlvbjogJ+i1hOa6kOi3r+W+hCBkYjovLy4uLicgfSxcbiAgICAgICAgfSxcbiAgICAgICAgYWRkaXRpb25hbFByb3BlcnRpZXM6IGZhbHNlLFxuICAgIH0sXG4gICAgYXN5bmMgcnVuKHBhcmFtcykge1xuICAgICAgICBjb25zdCB1dWlkID0gcGlja1N0cmluZyhwYXJhbXMsICd1dWlkJywgJycpLnRyaW0oKTtcbiAgICAgICAgY29uc3QgdXJsID0gcGlja1N0cmluZyhwYXJhbXMsICd1cmwnLCAnJykudHJpbSgpO1xuICAgICAgICBpZiAoIXV1aWQgJiYgIXVybCkge1xuICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKCflv4XpobvmjIflrpogdXVpZCDmiJYgdXJsJyk7XG4gICAgICAgIH1cblxuICAgICAgICBsZXQgdGFyZ2V0ID0gdXVpZDtcbiAgICAgICAgaWYgKCF0YXJnZXQpIHtcbiAgICAgICAgICAgIGNvbnN0IGFzc2V0czogYW55W10gPSBhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KEFTU0VUX0RCLCAncXVlcnktYXNzZXRzJywgeyBwYXR0ZXJuOiB1cmwgfSk7XG4gICAgICAgICAgICBjb25zdCBoaXQgPSAoYXNzZXRzIHx8IFtdKS5maW5kKChhc3NldDogYW55KSA9PiBhc3NldC51cmwgPT09IHVybCk7XG4gICAgICAgICAgICBpZiAoIWhpdCkge1xuICAgICAgICAgICAgICAgIHRocm93IG5ldyBFcnJvcihg5om+5LiN5Yiw6LWE5rqQOiAke3VybH1gKTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIHRhcmdldCA9IGhpdC51dWlkO1xuICAgICAgICB9XG5cbiAgICAgICAgdHJ5IHtcbiAgICAgICAgICAgIGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoQVNTRVRfREIsICdkZWxldGUtYXNzZXQnLCB0YXJnZXQpO1xuICAgICAgICB9IGNhdGNoIChlKSB7XG4gICAgICAgICAgICAvLyDmnInkupvniYjmnKzorqTot6/lvoTkuI3orqQgdXVpZO+8jOmAgOWbnuaMiei3r+W+hOWGjeivleS4gOasoVxuICAgICAgICAgICAgaWYgKCF1cmwpIHRocm93IGU7XG4gICAgICAgICAgICBhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KEFTU0VUX0RCLCAnZGVsZXRlLWFzc2V0JywgdXJsKTtcbiAgICAgICAgICAgIHRhcmdldCA9IHVybDtcbiAgICAgICAgfVxuICAgICAgICByZXR1cm4geyB0YXJnZXQsIHVybDogdXJsIHx8IG51bGwsIGRlbGV0ZWQ6IHRydWUgfTtcbiAgICB9LFxufTtcblxuY29uc3QgYXNzZXRJbXBvcnQ6IE9wZXJhdGlvbkRlZmluaXRpb24gPSB7XG4gICAgbmFtZTogJ2Fzc2V0LmltcG9ydCcsXG4gICAgdGl0bGU6ICflr7zlhaXotYTmupDmlofku7YnLFxuICAgIGRlc2NyaXB0aW9uOlxuICAgICAgICAn5oqK56OB55uY5LiK55qE5paH5Lu2L+ebruW9leWkjeWItui/myBhc3NldHMg5bm26Kem5Y+RIGFzc2V0LWRiIOWvvOWFpe+8jOi9ruivouWIsCB1dWlkIOWwsee7quWQjui/lOWbnu+8iOWQq+WtkOi1hOa6kCB1dWlk77yM5aaCIHNwcml0ZUZyYW1l77yJ44CCJyArXG4gICAgICAgICflpJbpg6jlhpnnm5jkuI3kvJrop6blj5HnvJbovpHlmajnmoTnqpflj6PnhKbngrnlop7ph4/mo4Dmn6XvvIzlv4XpobvotbDmnKzmk43kvZzvvIjmiJbmiYvliqggcmVmcmVzaC1hc3NldO+8ie+8jOWQpuWImSB1dWlkIOS4jeS8mueUn+aIkOOAgicgK1xuICAgICAgICAnc3JjIOecgeeVpeaXtuS4uue6r+WIt+aWsOaooeW8j++8muaWh+S7tuW3suebtOaOpeWGmei/myBhc3NldHPvvIjohJrmnKwv6LS05Zu+5Y6f5Zyw5bCx5L2N77yJ77yM5Y+q6Kem5Y+R5a+85YWl5LiN5aSN5Yi277yM6L+U5ZueIHV1aWTjgIInICtcbiAgICAgICAgJ3NyYyDkuLrnm67lvZXml7bpgJLlvZLlpI3liLbmlbTkuKrnm67lvZXvvIjoh6rliqjot7Pov4cgLm1ldGEg562J6ZqQ6JeP5paH5Lu277yM6YG/5YWN5bim5YWl5penIHV1aWTvvInvvJsnICtcbiAgICAgICAgJ2RiUGF0aCDku6UgLyDnu5PlsL7miJbml6DmianlsZXlkI3ml7bop4bkuLrnm67moIfnm67lvZXvvIzlkKbliJnop4bkuLrnsr7noa7nm67moIfmlofku7bot6/lvoTjgIInLFxuICAgIHBhcmFtczoge1xuICAgICAgICBzcmM6ICfno4Hnm5jmupDot6/lvoTvvIjmlofku7bmiJbnm67lvZXvvIznu53lr7not6/lvoTmiJbnm7jlr7npobnnm67moLnvvInvvJvnnIHnlaUgPSDnuq/liLfmlrDmqKHlvI/vvIhkYlBhdGgg5aSE5paH5Lu25bey5bCx5L2N77yJJyxcbiAgICAgICAgZGJQYXRoOiAn55uu5qCHIGRiOi8vYXNzZXRzLy4uLu+8jOebruW9leaIlueyvuehruaWh+S7tui3r+W+hCcsXG4gICAgICAgIHdhaXRUaW1lb3V0OiAn6L2u6K+i5a+85YWl57uT5p6c6LaF5pe277yI5q+r56eS77yJ77yM6buY6K6kIDE1MDAwJyxcbiAgICAgICAgaW5zcGVjdDon5qOA5p+l6ISa5pys5rOo5YaM44CB5a2Q6LWE5Lqn5ZKM5Y+v55So6Zi25q61JyxcbiAgICAgICAgcHJvYmU6J+WcqOeLrOeri+S4tOaXtuWunuS+i+mqjOivgSBQcmVmYWIg5Y+v55So5oCnJyxcbiAgICB9LFxuICAgIHNjaGVtYToge1xuICAgICAgICB0eXBlOiAnb2JqZWN0JyxcbiAgICAgICAgcHJvcGVydGllczoge1xuICAgICAgICAgICAgc3JjOiB7IHR5cGU6ICdzdHJpbmcnLCBkZXNjcmlwdGlvbjogJ+ejgeebmOa6kOi3r+W+hO+8iOaWh+S7tuaIluebruW9le+8ie+8m+ecgeeVpSA9IOe6r+WIt+aWsOaooeW8jycgfSxcbiAgICAgICAgICAgIGRiUGF0aDogeyB0eXBlOiAnc3RyaW5nJywgZGVzY3JpcHRpb246ICfnm67moIcgZGI6Ly9hc3NldHMvLi4uJyB9LFxuICAgICAgICAgICAgd2FpdFRpbWVvdXQ6IHsgdHlwZTogJ251bWJlcicsIGRlc2NyaXB0aW9uOiAn6L2u6K+i6LaF5pe25q+r56eS77yM6buY6K6kIDE1MDAwJyB9LFxuICAgICAgICAgICAgaW5zcGVjdDp7dHlwZTonYm9vbGVhbid9LHByb2JlOnt0eXBlOidib29sZWFuJ30sXG4gICAgICAgIH0sXG4gICAgICAgIHJlcXVpcmVkOiBbJ2RiUGF0aCddLFxuICAgICAgICBhZGRpdGlvbmFsUHJvcGVydGllczogZmFsc2UsXG4gICAgfSxcbiAgICBhc3luYyBydW4ocGFyYW1zKSB7XG4gICAgICAgIGNvbnN0IHNyYyA9IHBpY2tTdHJpbmcocGFyYW1zLCAnc3JjJywgJycpLnRyaW0oKTtcbiAgICAgICAgbGV0IGRiUGF0aCA9IHBpY2tTdHJpbmcocGFyYW1zLCAnZGJQYXRoJywgJycpLnRyaW0oKTtcbiAgICAgICAgY29uc3Qgd2FpdFRpbWVvdXQgPSBwaWNrTnVtYmVyKHBhcmFtcywgJ3dhaXRUaW1lb3V0JywgMTUwMDApIHx8IDE1MDAwO1xuICAgICAgICBpZiAoIWRiUGF0aC5zdGFydHNXaXRoKCdkYjovL2Fzc2V0cy8nKSkgdGhyb3cgbmV3IEVycm9yKGBkYlBhdGgg5b+F6aG75ZyoIGRiOi8vYXNzZXRzLyDkuIs6ICR7ZGJQYXRofWApO1xuICAgICAgICBpZiAoL1xcLm1ldGFcXC8/JC9pLnRlc3QoZGJQYXRoKSkgdGhyb3cgbmV3IEVycm9yKCfnm67moIfkuI3og73kuLogLm1ldGEg5paH5Lu2Jyk7XG4gICAgICAgIGF3YWl0IGNoZWNrSW1wb3J0RGVzdGluYXRpb24oZGJVcmxUb0FicyhkYlBhdGgpKTtcblxuICAgICAgICAvLyDnuq/liLfmlrDmqKHlvI/vvJrkuI3lpI3liLbvvIzlj6rlr7nlt7LlsLHkvY3nmoTmlofku7bop6blj5EgYXNzZXQtZGIg5a+85YWlXG4gICAgICAgIGNvbnN0IHB1cmVSZWZyZXNoID0gIXNyYztcbiAgICAgICAgY29uc3Qgc3JjQWJzID0gcHVyZVJlZnJlc2hcbiAgICAgICAgICAgID8gZGJVcmxUb0FicyhkYlBhdGgpXG4gICAgICAgICAgICA6IChzcmMuc3RhcnRzV2l0aCgnZGI6Ly8nKVxuICAgICAgICAgICAgICAgID8gZGJVcmxUb0FicyhzcmMpXG4gICAgICAgICAgICAgICAgOiAoc3JjLm1hdGNoKC9eW0EtWmEtel06W1xcXFwvXS8pID8gc3JjIDogam9pbihwcm9qZWN0Um9vdCgpLCBzcmMpKSk7XG4gICAgICAgIGNvbnN0IHNyY1N0YXQgPSBhd2FpdCBzdGF0KHNyY0FicykuY2F0Y2goKCkgPT4gbnVsbCk7XG4gICAgICAgIGlmICghc3JjU3RhdCkge1xuICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKHB1cmVSZWZyZXNoXG4gICAgICAgICAgICAgICAgPyBg55uu5qCH5paH5Lu25LiN5Zyo56OB55uY5LiK77yM5peg5rOV5Yi35pawOiAke3NyY0Fic33vvIjnuq/liLfmlrDmqKHlvI/opoHmsYLmlofku7blt7Llhpnov5sgYXNzZXRz77yJYFxuICAgICAgICAgICAgICAgIDogYOa6kOi3r+W+hOS4jeWtmOWcqDogJHtzcmNBYnN9YCk7XG4gICAgICAgIH1cblxuICAgICAgICBkYlBhdGggPSBkYlBhdGgucmVwbGFjZSgvXFwvKyQvLCAnJyk7XG4gICAgICAgIGNvbnN0IHNyY0lzRGlyID0gc3JjU3RhdC5pc0RpcmVjdG9yeSgpO1xuICAgICAgICBjb25zdCBkYkRpciA9ICFzcmNJc0RpciAmJiBleHRuYW1lKGRiUGF0aCkgPyBkaXJuYW1lKGRiUGF0aCkgOiBkYlBhdGg7XG5cbiAgICAgICAgLy8g6K6h566X5aSN5Yi25riF5Y2V77ya55uu5b2V6YCS5b2S5bGV5byA77yM5paH5Lu25Y2V5p2hXG4gICAgICAgIGNvbnN0IGl0ZW1zOiBBcnJheTx7IGZyb206IHN0cmluZzsgdG9BYnM6IHN0cmluZzsgZGJVcmw6IHN0cmluZzsgcmVsOiBzdHJpbmcgfT4gPSBbXTtcbiAgICAgICAgaWYgKHNyY0lzRGlyKSB7XG4gICAgICAgICAgICBjb25zdCB3YWxrID0gYXN5bmMgKGRpcjogc3RyaW5nLCByZWw6IHN0cmluZyk6IFByb21pc2U8dm9pZD4gPT4ge1xuICAgICAgICAgICAgICAgIGZvciAoY29uc3QgZW50cnkgb2YgYXdhaXQgcmVhZGRpcihkaXIsIHsgd2l0aEZpbGVUeXBlczogdHJ1ZSB9KSkge1xuICAgICAgICAgICAgICAgICAgICBjb25zdCBsb3dlciA9IGVudHJ5Lm5hbWUudG9Mb3dlckNhc2UoKTtcbiAgICAgICAgICAgICAgICAgICAgLy8g6Lez6L+H54K55paH5Lu25LiOIENvY29zIOeahCB4eHgudHMubWV0Ye+8iOe8lui+keWZqOiHqueUn+aIkO+8jOWvvOWFpeWug+WPquS8mueZveetiei2heaXti/luKblhaXml6cgdXVpZO+8iVxuICAgICAgICAgICAgICAgICAgICBpZiAobG93ZXIuc3RhcnRzV2l0aCgnLicpIHx8IGxvd2VyLmVuZHNXaXRoKCcubWV0YScpKSBjb250aW51ZTtcbiAgICAgICAgICAgICAgICAgICAgaWYoZW50cnkuaXNTeW1ib2xpY0xpbmsoKSl0aHJvdyBuZXcgRXJyb3IoJ+WvvOWFpeebruW9leS4reS4jeWPr+WMheWQq+mTvuaOpe+8micrZW50cnkubmFtZSk7XG4gICAgICAgICAgICAgICAgICAgIGNvbnN0IGZyb20gPSBqb2luKGRpciwgZW50cnkubmFtZSk7XG4gICAgICAgICAgICAgICAgICAgIGNvbnN0IGNoaWxkUmVsID0gcmVsID8gYCR7cmVsfS8ke2VudHJ5Lm5hbWV9YCA6IGVudHJ5Lm5hbWU7XG4gICAgICAgICAgICAgICAgICAgIGlmIChlbnRyeS5pc0RpcmVjdG9yeSgpKSB7XG4gICAgICAgICAgICAgICAgICAgICAgICBhd2FpdCB3YWxrKGZyb20sIGNoaWxkUmVsKTtcbiAgICAgICAgICAgICAgICAgICAgfSBlbHNlIHtcbiAgICAgICAgICAgICAgICAgICAgICAgIGl0ZW1zLnB1c2goeyBmcm9tLCB0b0FiczogZGJVcmxUb0FicyhgJHtkYkRpcn0vJHtjaGlsZFJlbH1gKSwgZGJVcmw6IGAke2RiRGlyfS8ke2NoaWxkUmVsfWAsIHJlbDogY2hpbGRSZWwgfSk7XG4gICAgICAgICAgICAgICAgICAgIH1cbiAgICAgICAgICAgICAgICB9XG4gICAgICAgICAgICB9O1xuICAgICAgICAgICAgYXdhaXQgd2FsayhzcmNBYnMsICcnKTtcbiAgICAgICAgfSBlbHNlIHtcbiAgICAgICAgICAgIGlmIChiYXNlbmFtZShzcmNBYnMpLnRvTG93ZXJDYXNlKCkuZW5kc1dpdGgoJy5tZXRhJykpIHtcbiAgICAgICAgICAgICAgICB0aHJvdyBuZXcgRXJyb3IoJ+S4jeimgeaKiiAubWV0YSDlvZPkvZzlr7zlhaXlr7nosaHvvIjnvJbovpHlmajoh6rnlJ/miJDmlofku7bvvInvvJvnm7TmjqXlr7zlhaXlr7nlupTnmoTotYTmupDmlofku7bljbPlj68nKTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIGNvbnN0IGZpbGVOYW1lID0gYmFzZW5hbWUoc3JjQWJzKTtcbiAgICAgICAgICAgIGNvbnN0IGRiVXJsID0gZXh0bmFtZShkYlBhdGgpID8gZGJQYXRoIDogYCR7ZGJEaXJ9LyR7ZmlsZU5hbWV9YDtcbiAgICAgICAgICAgIGl0ZW1zLnB1c2goeyBmcm9tOiBzcmNBYnMsIHRvQWJzOiBkYlVybFRvQWJzKGRiVXJsKSwgZGJVcmwsIHJlbDogZmlsZU5hbWUgfSk7XG4gICAgICAgIH1cbiAgICAgICAgaWYgKCFpdGVtcy5sZW5ndGgpIHRocm93IG5ldyBFcnJvcihg5rqQ55uu5b2V6YeM5rKh5pyJ5Y+v5aSN5Yi255qE5paH5Lu2OiAke3NyY0Fic31gKTtcblxuICAgICAgICAvLyDlpI3liLbliLDno4Hnm5jvvIjmupDkuI7nm67moIflkIzot6/lvoQgPSDmlofku7blt7LlsLHkvY3vvIzot7Pov4flpI3liLblj6rop6blj5Hlr7zlhaXvvIlcbiAgICAgICAgaWYoIXB1cmVSZWZyZXNoKWZvcihjb25zdCBpdGVtIG9mIGl0ZW1zKWF3YWl0IGNoZWNrSW1wb3J0RGVzdGluYXRpb24oaXRlbS50b0Ficyk7XG4gICAgICAgIGZvciAoY29uc3QgaXRlbSBvZiBpdGVtcykge1xuICAgICAgICAgICAgaWYgKGlzU2FtZVBhdGgoaXRlbS5mcm9tLCBpdGVtLnRvQWJzKSkgY29udGludWU7XG4gICAgICAgICAgICBhd2FpdCBta2RpcihkaXJuYW1lKGl0ZW0udG9BYnMpLCB7IHJlY3Vyc2l2ZTogdHJ1ZSB9KTtcbiAgICAgICAgICAgIGF3YWl0IGNvcHlGaWxlKGl0ZW0uZnJvbSwgaXRlbS50b0Ficyk7XG4gICAgICAgIH1cblxuICAgICAgICAvLyDop6blj5Hlr7zlhaXvvJrku47nm67moIfnm67lvZXlkJHkuIrmib7liLAgYXNzZXQtZGIg5bey55+l55qE5pyA6L+R56WW5YWI5YaN5Yi35paw77yI5paw55uu5b2V5pys6Lqr5Y+v6IO96L+Y5pyq5YWl5bqT77yJXG4gICAgICAgIGxldCByZWZyZXNoVXJsID0gZGJEaXI7XG4gICAgICAgIGZvciAobGV0IGd1YXJkID0gMDsgZ3VhcmQgPCA2OyBndWFyZCsrKSB7XG4gICAgICAgICAgICBjb25zdCBwYXJlbnQgPSBkaXJuYW1lKHJlZnJlc2hVcmwpO1xuICAgICAgICAgICAgaWYgKHBhcmVudCA9PT0gcmVmcmVzaFVybCB8fCAhcGFyZW50LnN0YXJ0c1dpdGgoJ2RiOi8vYXNzZXRzJykpIGJyZWFrO1xuICAgICAgICAgICAgY29uc3Qga25vd246IGFueSA9IGF3YWl0IChFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0IGFzIGFueSkoQVNTRVRfREIsICdxdWVyeS1hc3NldC1pbmZvJywgcmVmcmVzaFVybCk7XG4gICAgICAgICAgICBpZiAoa25vd24pIGJyZWFrO1xuICAgICAgICAgICAgcmVmcmVzaFVybCA9IHBhcmVudDtcbiAgICAgICAgfVxuICAgICAgICB0cnkge1xuICAgICAgICAgICAgYXdhaXQgKEVkaXRvci5NZXNzYWdlLnJlcXVlc3QgYXMgYW55KShBU1NFVF9EQiwgJ3JlZnJlc2gtYXNzZXQnLCByZWZyZXNoVXJsKTtcbiAgICAgICAgfSBjYXRjaCAoZSkge1xuICAgICAgICAgICAgLy8g5Liq5Yir54mI5pys5LiN5pSv5oyB55uu5b2V5Yi35paw77yM6YCA5Zue6YCQ5paH5Lu25Yi35pawXG4gICAgICAgICAgICBmb3IgKGNvbnN0IGl0ZW0gb2YgaXRlbXMpIHtcbiAgICAgICAgICAgICAgICBhd2FpdCAoRWRpdG9yLk1lc3NhZ2UucmVxdWVzdCBhcyBhbnkpKEFTU0VUX0RCLCAncmVmcmVzaC1hc3NldCcsIGl0ZW0uZGJVcmwpO1xuICAgICAgICAgICAgfVxuICAgICAgICB9XG5cbiAgICAgICAgLy8g6L2u6K+i5a+85YWl57uT5p6c77yM5pS26ZuGIHV1aWQg5LiO5a2Q6LWE5rqQ77yIc3ByaXRlRnJhbWUg562J77yJXG4gICAgICAgIGNvbnN0IGRlYWRsaW5lID0gRGF0ZS5ub3coKSArIHdhaXRUaW1lb3V0O1xuICAgICAgICBjb25zdCBmaWxlczogYW55W10gPSBbXTtcbiAgICAgICAgbGV0IHJlYWR5ID0gdHJ1ZTtcbiAgICAgICAgZm9yIChjb25zdCBpdGVtIG9mIGl0ZW1zKSB7XG4gICAgICAgICAgICBsZXQgYXNzZXRJbmZvOiBhbnkgPSBudWxsO1xuICAgICAgICAgICAgd2hpbGUgKERhdGUubm93KCkgPCBkZWFkbGluZSkge1xuICAgICAgICAgICAgICAgIGFzc2V0SW5mbyA9IGF3YWl0IChFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0IGFzIGFueSkoQVNTRVRfREIsICdxdWVyeS1hc3NldC1pbmZvJywgaXRlbS5kYlVybCk7XG4gICAgICAgICAgICAgICAgaWYgKGFzc2V0SW5mbz8udXVpZCAmJiBhc3NldEluZm8uaW1wb3J0ZWQhPT1mYWxzZSkgYnJlYWs7XG4gICAgICAgICAgICAgICAgYXdhaXQgc2xlZXAoMzAwKTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIGlmICghYXNzZXRJbmZvPy51dWlkIHx8IGFzc2V0SW5mby5pbXBvcnRlZD09PWZhbHNlKSB7XG4gICAgICAgICAgICAgICAgcmVhZHkgPSBmYWxzZTtcbiAgICAgICAgICAgICAgICBmaWxlcy5wdXNoKHsgc3JjOiBpdGVtLmZyb20sIHVybDogaXRlbS5kYlVybCwgcmVsOiBpdGVtLnJlbCwgcmVhZHk6ZmFsc2UsIHN0YWdlOidpbXBvcnQtdGltZW91dCcsIHV1aWQ6YXNzZXRJbmZvPy51dWlkIH0pO1xuICAgICAgICAgICAgICAgIGNvbnRpbnVlO1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgY29uc3Qgc3ViQXNzZXRzPWF3YWl0IHN1YkFzc2V0c09mKHsuLi5hc3NldEluZm8sdXJsOml0ZW0uZGJVcmx9KTtcbiAgICAgICAgICAgIGNvbnN0IHJvdzphbnk9e3NyYzppdGVtLmZyb20sdXJsOml0ZW0uZGJVcmwscmVsOml0ZW0ucmVsLHJlYWR5OnRydWUsdXVpZDphc3NldEluZm8udXVpZCx0eXBlOmFzc2V0SW5mby50eXBlLHN1YkFzc2V0cyxzdGFnZTonaW1wb3J0ZWQnfTtcbiAgICAgICAgICAgIGlmKHBhcmFtcy5pbnNwZWN0fHxwYXJhbXMucHJvYmUpIHtcbiAgICAgICAgICAgICAgICB0cnkge1xuICAgICAgICAgICAgICAgICAgICBjb25zdCBpbmZvPWF3YWl0IGluc3BlY3RBc3NldChpdGVtLmRiVXJsLDAscGFyYW1zLnByb2JlPT09dHJ1ZSk7XG4gICAgICAgICAgICAgICAgICAgIHJvdy5yZWdpc3RyYXRpb249aW5mby5yZWdpc3RyYXRpb247XG4gICAgICAgICAgICAgICAgICAgIHJvdy5pbnN0YW50aWF0ZT1pbmZvLmluc3RhbnRpYXRlO1xuICAgICAgICAgICAgICAgICAgICByb3cuaXNzdWVzPWluZm8uaXNzdWVzO1xuICAgICAgICAgICAgICAgICAgICBpZihpbmZvLnJlZ2lzdHJhdGlvbilyb3cuc3RhZ2U9aW5mby5yZWdpc3RyYXRpb24udmVyaWZpZWQ9PT1mYWxzZT8ncmVnaXN0cmF0aW9uLXBlbmRpbmcnOlxuICAgICAgICAgICAgICAgICAgICAgICAgaW5mby5yZWdpc3RyYXRpb24ucmVnaXN0ZXJlZD8ncmVnaXN0ZXJlZCc6J25vdC1yZWdpc3RlcmVkJztcbiAgICAgICAgICAgICAgICAgICAgaWYoaW5mby5pbnN0YW50aWF0ZSlyb3cuc3RhZ2U9aW5mby5pbnN0YW50aWF0ZS5vaz8naW5zdGFudGlhYmxlJzonaW5zdGFuY2UtZXJyb3InO1xuICAgICAgICAgICAgICAgIH0gY2F0Y2goZXJyKXtyb3cuaXNzdWVzPVt7c3RhZ2U6J2luc3BlY3Rpb24nLGVycm9yOlN0cmluZyhlcnIpfV07fVxuICAgICAgICAgICAgfVxuICAgICAgICAgICAgZmlsZXMucHVzaChyb3cpO1xuICAgICAgICB9XG5cbiAgICAgICAgcmV0dXJuIHsgcmVhZHksIGRpclVybDogZGJEaXIsIHJlZnJlc2hVcmwsIGNvdW50OiBpdGVtcy5sZW5ndGgsIGZpbGVzIH07XG4gICAgfSxcbn07XG5cbmNvbnN0IHNjZW5lU2NyaXB0SW5mbzogT3BlcmF0aW9uRGVmaW5pdGlvbiA9IHtcbiAgICBuYW1lOiAnc2NlbmUuc2NyaXB0LmluZm8nLFxuICAgIHRpdGxlOiAn5Zy65pmv6ISa5pys6YCa6YGTIMK3IOW8leaTjuS/oeaBrycsXG4gICAgZGVzY3JpcHRpb246ICfpgJrov4cgc2NlbmUvZXhlY3V0ZS1zY2VuZS1zY3JpcHQg6L+b5YWl5Zy65pmv6L+b56iL77yM6K+75Y+W5byV5pOO5LiO5Zy65pmv5L+h5oGvJyxcbiAgICBwYXJhbXM6IHt9LFxuICAgIHNjaGVtYTogbm9QYXJhbXMoKSxcbiAgICBhc3luYyBydW4oKSB7XG4gICAgICAgIGNvbnN0IHJlc3VsdCA9IGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoU0NFTkUsICdleGVjdXRlLXNjZW5lLXNjcmlwdCcsIHtcbiAgICAgICAgICAgIG5hbWU6IHBhY2thZ2VKU09OLm5hbWUsXG4gICAgICAgICAgICBtZXRob2Q6ICdlbmdpbmVJbmZvJyxcbiAgICAgICAgICAgIGFyZ3M6IFtdLFxuICAgICAgICB9KTtcbiAgICAgICAgcmV0dXJuIHsgc2NyaXB0UmVzdWx0OiByZXN1bHQgfTtcbiAgICB9LFxufTtcblxuY29uc3Qgc2NlbmVTY3JpcHREZW1vOiBPcGVyYXRpb25EZWZpbml0aW9uID0ge1xuICAgIG5hbWU6ICdzY2VuZS5zY3JpcHQuZGVtbycsXG4gICAgdGl0bGU6ICflnLrmma/ohJrmnKzpgJrpgZMgwrcg5bu66IqC54K5JyxcbiAgICBkZXNjcmlwdGlvbjogJ+mAmui/h+WcuuaZr+iEmuacrOeUqOW8leaTjiBBUEkg5Zyo5b2T5YmN5Zy65pmv5Yib5bu65LiA5Liq6IqC54K5JyxcbiAgICBwYXJhbXM6IHtcbiAgICAgICAgbmFtZTogJ+iKgueCueWQje+8jOm7mOiupCBNQ1BfRW5naW5lX05vZGUnLFxuICAgICAgICB4OiAneCDlnZDmoIcnLFxuICAgICAgICB5OiAneSDlnZDmoIcnLFxuICAgICAgICB6OiAneiDlnZDmoIcnLFxuICAgIH0sXG4gICAgc2NoZW1hOiB7XG4gICAgICAgIHR5cGU6ICdvYmplY3QnLFxuICAgICAgICBwcm9wZXJ0aWVzOiB7XG4gICAgICAgICAgICBuYW1lOiB7IHR5cGU6ICdzdHJpbmcnLCBkZXNjcmlwdGlvbjogJ+iKgueCueWQjScgfSxcbiAgICAgICAgICAgIHg6IHsgdHlwZTogJ251bWJlcicsIGRlc2NyaXB0aW9uOiAneCDlnZDmoIcnIH0sXG4gICAgICAgICAgICB5OiB7IHR5cGU6ICdudW1iZXInLCBkZXNjcmlwdGlvbjogJ3kg5Z2Q5qCHJyB9LFxuICAgICAgICAgICAgejogeyB0eXBlOiAnbnVtYmVyJywgZGVzY3JpcHRpb246ICd6IOWdkOaghycgfSxcbiAgICAgICAgfSxcbiAgICAgICAgYWRkaXRpb25hbFByb3BlcnRpZXM6IGZhbHNlLFxuICAgIH0sXG4gICAgYXN5bmMgcnVuKHBhcmFtcykge1xuICAgICAgICBjb25zdCBuYW1lID0gcGlja1N0cmluZyhwYXJhbXMsICduYW1lJywgJycpIHx8ICdNQ1BfRW5naW5lX05vZGUnO1xuICAgICAgICBjb25zdCBwb3NpdGlvbiA9IHtcbiAgICAgICAgICAgIHg6IHBpY2tOdW1iZXIocGFyYW1zLCAneCcsIDApLFxuICAgICAgICAgICAgeTogcGlja051bWJlcihwYXJhbXMsICd5JywgMCksXG4gICAgICAgICAgICB6OiBwaWNrTnVtYmVyKHBhcmFtcywgJ3onLCAwKSxcbiAgICAgICAgfTtcbiAgICAgICAgY29uc3QgcmVzdWx0ID0gYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChTQ0VORSwgJ2V4ZWN1dGUtc2NlbmUtc2NyaXB0Jywge1xuICAgICAgICAgICAgbmFtZTogcGFja2FnZUpTT04ubmFtZSxcbiAgICAgICAgICAgIG1ldGhvZDogJ2NyZWF0ZU5vZGUnLFxuICAgICAgICAgICAgYXJnczogW25hbWUsIHBvc2l0aW9uXSxcbiAgICAgICAgfSk7XG4gICAgICAgIHJldHVybiB7IHNjcmlwdFJlc3VsdDogcmVzdWx0IH07XG4gICAgfSxcbn07XG5cbi8vIC0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0g6ISa5pysIC8g57uE5Lu2XG5cbi8qKiDnrYnlvoXmn5DkuKrohJrmnKzotYTmupDooqsgQ3JlYXRvciDnvJbor5Hlubbms6jlhozkuLogY2NjbGFzcyAqL1xuYXN5bmMgZnVuY3Rpb24gc2NyaXB0UmVnaXN0cmF0aW9uKGNpZDogc3RyaW5nKTogUHJvbWlzZTxzdHJpbmcgfCBudWxsPiB7XG4gICAgcmV0dXJuIChFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0IGFzIGFueSkoU0NFTkUsICdleGVjdXRlLXNjZW5lLXNjcmlwdCcsIHtcbiAgICAgICAgbmFtZTogcGFja2FnZUpTT04ubmFtZSwgbWV0aG9kOiAnc2NyaXB0UmVnaXN0cmF0aW9uJywgYXJnczogW2NpZF0sXG4gICAgfSk7XG59XG5cbmFzeW5jIGZ1bmN0aW9uIHdhaXRGb3JTY3JpcHRDb21waWxlZChcbiAgICBhc3NldFV1aWQ6IHN0cmluZywgdGltZW91dE1zID0gMzAwMDAsXG4gICAgcmVwbGFjZW1lbnQ/OiB7IGNsYXNzTmFtZTogc3RyaW5nOyBwcmV2aW91c0dlbmVyYXRpb246IHN0cmluZyB8IG51bGwgfSxcbik6IFByb21pc2U8YW55IHwgbnVsbD4ge1xuICAgIGNvbnN0IHN0YXJ0ID0gRGF0ZS5ub3coKTtcbiAgICB3aGlsZSAoRGF0ZS5ub3coKSAtIHN0YXJ0IDwgdGltZW91dE1zKSB7XG4gICAgICAgIGNvbnN0IGxpc3Q6IGFueVtdID0gYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChTQ0VORSwgJ3F1ZXJ5LWNvbXBvbmVudHMnKTtcbiAgICAgICAgY29uc3QgZm91bmQgPSAobGlzdCB8fCBbXSkuZmluZCgoaXRlbSkgPT4gaXRlbSAmJiBpdGVtLmFzc2V0VXVpZCA9PT0gYXNzZXRVdWlkKTtcbiAgICAgICAgaWYgKGZvdW5kKSB7XG4gICAgICAgICAgICBpZiAoIXJlcGxhY2VtZW50KSByZXR1cm4gZm91bmQ7XG4gICAgICAgICAgICBpZiAoZm91bmQubmFtZSA9PT0gcmVwbGFjZW1lbnQuY2xhc3NOYW1lKSB7XG4gICAgICAgICAgICAgICAgY29uc3QgZ2VuZXJhdGlvbiA9IGF3YWl0IHNjcmlwdFJlZ2lzdHJhdGlvbihmb3VuZC5jaWQpO1xuICAgICAgICAgICAgICAgIGlmIChnZW5lcmF0aW9uICYmIGdlbmVyYXRpb24gIT09IHJlcGxhY2VtZW50LnByZXZpb3VzR2VuZXJhdGlvbikgcmV0dXJuIGZvdW5kO1xuICAgICAgICAgICAgfVxuICAgICAgICB9XG4gICAgICAgIGF3YWl0IG5ldyBQcm9taXNlKChyZXNvbHZlKSA9PiBzZXRUaW1lb3V0KHJlc29sdmUsIDMwMCkpO1xuICAgIH1cbiAgICByZXR1cm4gbnVsbDtcbn1cblxuLyoqXG4gKiDmiorlsZ7mgKfpu5jorqTlgLzmuLLmn5PmiJDlj6/nvJbor5HnmoTmupDnoIHlrZfpnaLph4/jgIJcbiAqXG4gKiDkuYvliY3mmK/mioogZGVmYXVsdCDljp/moLfmi7zov5vmupDnoIHvvIzlrZfnrKbkuLLpu5jorqTlgLzkvJrmvI/mjonlvJXlj7fvvJpcbiAqICAgc3RyZWV0TmFtZTogc3RyaW5nID0g6KGX5LiKOyAgIOKGkiDnvJbor5HmiJAgYHJldHVybiDooZfkuIo7YO+8jOe7hOS7tuaehOmAoOaXtiBSZWZlcmVuY2VFcnJvclxuICog6L+Z6YeM5oyJ57G75Z6L6KGl6b2Q5a2X6Z2i6YeP5YaZ5rOV77yM5a2X56ym5Liy6buY6K6k6LWwIEpTT04uc3RyaW5naWZ544CCXG4gKi9cbmZ1bmN0aW9uIHJlbmRlckRlZmF1bHQocHJvcDogYW55LCB0eXBlOiBzdHJpbmcpOiBzdHJpbmcge1xuICAgIGlmIChwcm9wLmRlZmF1bHQgPT09IHVuZGVmaW5lZCkge1xuICAgICAgICByZXR1cm4gdHlwZSA9PT0gJ251bWJlcicgPyAnMCcgOiB0eXBlID09PSAnc3RyaW5nJyA/IFwiJydcIiA6ICdudWxsJztcbiAgICB9XG4gICAgY29uc3QgcmF3ID0gU3RyaW5nKHByb3AuZGVmYXVsdCk7XG4gICAgaWYgKHR5cGUgPT09ICdzdHJpbmcnKSB7XG4gICAgICAgIC8vIOiwg+eUqOaWueW3sue7j+WGmeS6huWtl+mdoumHj++8iOW4puW8leWPty/lj43lvJXlj7fvvInlsLHljp/moLfkv53nlZnvvIzlkKbliJnmjInlrZfnrKbkuLLlrZfpnaLph4/ovpPlh7pcbiAgICAgICAgcmV0dXJuIC9eWydcImBdLy50ZXN0KHJhdykgPyByYXcgOiBKU09OLnN0cmluZ2lmeShyYXcpO1xuICAgIH1cbiAgICByZXR1cm4gcmF3O1xufVxuXG4vKiog55Sf5oiQ5rqQ56CB5pe26ZyA6KaB6Ieq5Yqo6KGl6L+bIGNjIGltcG9ydCDnmoTluLjnlKjnsbvlnovooaggKi9cbmNvbnN0IENDX1RZUEVfTkFNRVM6IHN0cmluZ1tdID0gW1xuICAgICdOb2RlJywgJ0xhYmVsJywgJ0J1dHRvbicsICdTcHJpdGUnLCAnU3ByaXRlRnJhbWUnLCAnU3ByaXRlQXRsYXMnLCAnVG9nZ2xlJywgJ0xheW91dCcsICdXaWRnZXQnLFxuICAgICdTY3JvbGxWaWV3JywgJ0VkaXRCb3gnLCAnU2xpZGVyJywgJ1Byb2dyZXNzQmFyJywgJ0dyYXBoaWNzJywgJ0FuaW1hdGlvbicsICdBdWRpb1NvdXJjZScsXG4gICAgJ1ZlYzInLCAnVmVjMycsICdDb2xvcicsICdTaXplJywgJ1ByZWZhYicsICdNYXNrJywgJ1JpY2hUZXh0JywgJ1VJT3BhY2l0eScsICdFdmVudEhhbmRsZXInLFxuXTtcblxuLyoqIOS7juWxnuaAp+WjsOaYjuS4juexu+S9k+mHjOaUtumbhueUqOWIsOeahCBjYyDnsbvlnovvvIznlJ/miJAgaW1wb3J0IOWIl+ihqCAqL1xuZnVuY3Rpb24gY29sbGVjdENjVHlwZXMocHJvcGVydGllczogYW55W10sIGJvZHk6IHN0cmluZyk6IHN0cmluZ1tdIHtcbiAgICBjb25zdCB1c2VkID0gbmV3IFNldDxzdHJpbmc+KCk7XG4gICAgZm9yIChjb25zdCBwcm9wIG9mIHByb3BlcnRpZXMgfHwgW10pIHtcbiAgICAgICAgY29uc3QgdHlwZSA9IFN0cmluZyhwcm9wPy50eXBlIHx8ICcnKS50cmltKCk7XG4gICAgICAgIGlmIChDQ19UWVBFX05BTUVTLmluY2x1ZGVzKHR5cGUpKSB1c2VkLmFkZCh0eXBlKTtcbiAgICB9XG4gICAgaWYgKGJvZHkpIHtcbiAgICAgICAgZm9yIChjb25zdCBuYW1lIG9mIENDX1RZUEVfTkFNRVMpIHtcbiAgICAgICAgICAgIGlmIChuZXcgUmVnRXhwKGBcXFxcYiR7bmFtZX1cXFxcYmApLnRlc3QoYm9keSkpIHVzZWQuYWRkKG5hbWUpO1xuICAgICAgICB9XG4gICAgfVxuICAgIHJldHVybiBBcnJheS5mcm9tKHVzZWQpLnNvcnQoKTtcbn1cblxuLyoqIOeUn+aIkOiEmuacrOa6kOeggSAqL1xuZnVuY3Rpb24gYnVpbGRTY3JpcHRTb3VyY2UoY2xhc3NOYW1lOiBzdHJpbmcsIHByb3BlcnRpZXM6IGFueVtdLCBib2R5OiBzdHJpbmcsIGltcG9ydHM6IHN0cmluZ1tdID0gW10pOiBzdHJpbmcge1xuICAgIGNvbnN0IHByb3BMaW5lcyA9IChwcm9wZXJ0aWVzIHx8IFtdKVxuICAgICAgICAubWFwKChwcm9wKSA9PiB7XG4gICAgICAgICAgICBjb25zdCB0eXBlID0gcHJvcC50eXBlIHx8ICdudW1iZXInO1xuICAgICAgICAgICAgY29uc3QgdmFsdWUgPSByZW5kZXJEZWZhdWx0KHByb3AsIHR5cGUpO1xuICAgICAgICAgICAgcmV0dXJuIGAgICAgQHByb3BlcnR5XFxuICAgICR7cHJvcC5uYW1lfTogJHt0eXBlfSA9ICR7dmFsdWV9O2A7XG4gICAgICAgIH0pXG4gICAgICAgIC5qb2luKCdcXG4nKTtcblxuICAgIGNvbnN0IGV4dHJhVHlwZXMgPSBjb2xsZWN0Q2NUeXBlcyhwcm9wZXJ0aWVzIHx8IFtdLCBib2R5KTtcbiAgICBjb25zdCBpbXBvcnRMaW5lID0gZXh0cmFUeXBlcy5sZW5ndGhcbiAgICAgICAgPyBgaW1wb3J0IHsgX2RlY29yYXRvciwgQ29tcG9uZW50LCAke2V4dHJhVHlwZXMuam9pbignLCAnKX0gfSBmcm9tICdjYyc7YFxuICAgICAgICA6IGBpbXBvcnQgeyBfZGVjb3JhdG9yLCBDb21wb25lbnQgfSBmcm9tICdjYyc7YDtcblxuICAgIHJldHVybiBbXG4gICAgICAgIGltcG9ydExpbmUsXG4gICAgICAgIC4uLihpbXBvcnRzIHx8IFtdKS5maWx0ZXIoKGxpbmUpID0+IHR5cGVvZiBsaW5lID09PSAnc3RyaW5nJyAmJiBsaW5lLnRyaW0oKSksXG4gICAgICAgIGBjb25zdCB7IGNjY2xhc3MsIHByb3BlcnR5IH0gPSBfZGVjb3JhdG9yO2AsXG4gICAgICAgIGBgLFxuICAgICAgICBgQGNjY2xhc3MoJyR7Y2xhc3NOYW1lfScpYCxcbiAgICAgICAgYGV4cG9ydCBjbGFzcyAke2NsYXNzTmFtZX0gZXh0ZW5kcyBDb21wb25lbnQge2AsXG4gICAgICAgIHByb3BMaW5lcyxcbiAgICAgICAgcHJvcExpbmVzID8gYGAgOiBgYCxcbiAgICAgICAgYCAgICBzdGFydCgpIHtgLFxuICAgICAgICBgICAgICAgICBjb25zb2xlLmxvZygnWyR7Y2xhc3NOYW1lfV0gc3RhcnQnKTtgLFxuICAgICAgICBgICAgIH1gLFxuICAgICAgICBib2R5ID8gYGAgOiBgYCxcbiAgICAgICAgYm9keSB8fCBgYCxcbiAgICAgICAgYH1gLFxuICAgICAgICBgYCxcbiAgICBdLmpvaW4oJ1xcbicpO1xufVxuXG5jb25zdCBzY3JpcHRDcmVhdGU6IE9wZXJhdGlvbkRlZmluaXRpb24gPSB7XG4gICAgbmFtZTogJ3NjcmlwdC5jcmVhdGUnLFxuICAgIHRpdGxlOiAn5Yib5bu66ISa5pysJyxcbiAgICBkZXNjcmlwdGlvbjogJ+WcqCBhc3NldHMg5LiL5Yib5bu65LiA5LiqIFR5cGVTY3JpcHQg6ISa5pys77yI6Ieq5Yqo5oyCIGNjY2xhc3PvvInvvIzlubbnrYnlvoXlroPooqsgQ3JlYXRvciDnvJbor5Hms6jlhozvvIzov5Tlm54gY2lkJyxcbiAgICBwYXJhbXM6IHtcbiAgICAgICAgcGF0aDogJ+iEmuacrOi3r+W+hO+8jOWmgiBkYjovL2Fzc2V0cy9zY3JpcHRzL1BsYXllci50c++8m+eVmeepuuWImeeUqCBkYjovL2Fzc2V0cy9zY3JpcHRzLzznsbvlkI0+LnRzJyxcbiAgICAgICAgY2xhc3NOYW1lOiAn57G75ZCN77yM6buY6K6k5Y+W5paH5Lu25ZCNJyxcbiAgICAgICAgcHJvcGVydGllczogJ+WxnuaAp+WjsOaYjuaVsOe7hO+8jOW9ouWmgiBbe1wibmFtZVwiOlwic3BlZWRcIixcInR5cGVcIjpcIm51bWJlclwiLFwiZGVmYXVsdFwiOjF9XScsXG4gICAgICAgIGJvZHk6ICfpop3lpJbnmoTnsbvkvZPku6PnoIHvvIznm7TmjqXmj5LlhaXliLAgY2xhc3Mg6YeMJyxcbiAgICAgICAgaW1wb3J0czogJ+mineWklueahCBpbXBvcnQg6K+t5Y+l5pWw57uE77yI5byV55So5YW25LuW55So5oi36ISa5pys5pe255So77yJ77yM6YCQ6KGM5o+S5YiwIGNjIGltcG9ydCDkuYvlkI4nLFxuICAgICAgICBvdmVyd3JpdGU6ICflkIzlkI3mlofku7blt7LlrZjlnKjml7bmmK/lkKbopobnm5bvvIzpu5jorqQgZmFsc2UnLFxuICAgIH0sXG4gICAgc2NoZW1hOiB7XG4gICAgICAgIHR5cGU6ICdvYmplY3QnLFxuICAgICAgICBwcm9wZXJ0aWVzOiB7XG4gICAgICAgICAgICBwYXRoOiB7IHR5cGU6ICdzdHJpbmcnLCBkZXNjcmlwdGlvbjogJ+iEmuacrOi3r+W+hO+8jOWmgiBkYjovL2Fzc2V0cy9zY3JpcHRzL1BsYXllci50cycgfSxcbiAgICAgICAgICAgIGNsYXNzTmFtZTogeyB0eXBlOiAnc3RyaW5nJywgZGVzY3JpcHRpb246ICfnsbvlkI3vvIzpu5jorqTlj5bmlofku7blkI0nIH0sXG4gICAgICAgICAgICBwcm9wZXJ0aWVzOiB7XG4gICAgICAgICAgICAgICAgdHlwZTogJ2FycmF5JyxcbiAgICAgICAgICAgICAgICBkZXNjcmlwdGlvbjogJ+WxnuaAp+WjsOaYjuaVsOe7hCcsXG4gICAgICAgICAgICAgICAgaXRlbXM6IHtcbiAgICAgICAgICAgICAgICAgICAgdHlwZTogJ29iamVjdCcsXG4gICAgICAgICAgICAgICAgICAgIHByb3BlcnRpZXM6IHtcbiAgICAgICAgICAgICAgICAgICAgICAgIG5hbWU6IHsgdHlwZTogJ3N0cmluZycgfSxcbiAgICAgICAgICAgICAgICAgICAgICAgIHR5cGU6IHsgdHlwZTogJ3N0cmluZycgfSxcbiAgICAgICAgICAgICAgICAgICAgICAgIGRlZmF1bHQ6IHt9LFxuICAgICAgICAgICAgICAgICAgICB9LFxuICAgICAgICAgICAgICAgIH0sXG4gICAgICAgICAgICB9LFxuICAgICAgICAgICAgYm9keTogeyB0eXBlOiAnc3RyaW5nJywgZGVzY3JpcHRpb246ICfpop3lpJbnmoTnsbvkvZPku6PnoIEnIH0sXG4gICAgICAgICAgICBpbXBvcnRzOiB7XG4gICAgICAgICAgICAgICAgdHlwZTogJ2FycmF5JyxcbiAgICAgICAgICAgICAgICBpdGVtczogeyB0eXBlOiAnc3RyaW5nJyB9LFxuICAgICAgICAgICAgICAgIGRlc2NyaXB0aW9uOiAn6aKd5aSW55qEIGltcG9ydCDor63lj6XvvIzpgJDooYzljp/moLfmj5LlhaXliLAgY2MgaW1wb3J0IOS5i+WQjicsXG4gICAgICAgICAgICB9LFxuICAgICAgICAgICAgb3ZlcndyaXRlOiB7IHR5cGU6ICdib29sZWFuJywgZGVzY3JpcHRpb246ICflkIzlkI3mlofku7blt7LlrZjlnKjml7bmmK/lkKbopobnm5YnIH0sXG4gICAgICAgIH0sXG4gICAgICAgIGFkZGl0aW9uYWxQcm9wZXJ0aWVzOiBmYWxzZSxcbiAgICB9LFxuICAgIGFzeW5jIHJ1bihwYXJhbXMpIHtcbiAgICAgICAgbGV0IHBhdGggPSBwaWNrU3RyaW5nKHBhcmFtcywgJ3BhdGgnLCAnJykudHJpbSgpO1xuICAgICAgICBjb25zdCBvdmVyd3JpdGUgPSBwYXJhbXM/Lm92ZXJ3cml0ZSA9PT0gdHJ1ZTtcblxuICAgICAgICBpZiAoIXBhdGgpIHtcbiAgICAgICAgICAgIGNvbnN0IGNsYXNzTmFtZSA9IHBpY2tTdHJpbmcocGFyYW1zLCAnY2xhc3NOYW1lJywgJycpLnRyaW0oKSB8fCAnTWNwU2NyaXB0JztcbiAgICAgICAgICAgIHBhdGggPSBgZGI6Ly9hc3NldHMvc2NyaXB0cy8ke2NsYXNzTmFtZX0udHNgO1xuICAgICAgICB9XG4gICAgICAgIGlmICghL1xcLnRzJC8udGVzdChwYXRoKSkge1xuICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKGDohJrmnKzot6/lvoTlv4Xpobvku6UgLnRzIOe7k+WwvjogJHtwYXRofWApO1xuICAgICAgICB9XG4gICAgICAgIGlmICghcGF0aC5zdGFydHNXaXRoKCdkYjovL2Fzc2V0cy8nKSkge1xuICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKGDohJrmnKzlv4XpobvliJvlu7rlnKggZGI6Ly9hc3NldHMvIOS4izogJHtwYXRofWApO1xuICAgICAgICB9XG5cbiAgICAgICAgY29uc3QgZmlsZU5hbWUgPSBwYXRoLnNsaWNlKHBhdGgubGFzdEluZGV4T2YoJy8nKSArIDEpLnJlcGxhY2UoL1xcLnRzJC8sICcnKTtcbiAgICAgICAgY29uc3QgY2xhc3NOYW1lID0gcGlja1N0cmluZyhwYXJhbXMsICdjbGFzc05hbWUnLCAnJykudHJpbSgpIHx8IGZpbGVOYW1lO1xuICAgICAgICBjb25zdCBzb3VyY2UgPSBidWlsZFNjcmlwdFNvdXJjZShcbiAgICAgICAgICAgIGNsYXNzTmFtZSxcbiAgICAgICAgICAgIHBhcmFtcz8ucHJvcGVydGllcyB8fCBbXSxcbiAgICAgICAgICAgIHBpY2tTdHJpbmcocGFyYW1zLCAnYm9keScsICcnKSxcbiAgICAgICAgICAgIEFycmF5LmlzQXJyYXkocGFyYW1zPy5pbXBvcnRzKSA/IHBhcmFtcy5pbXBvcnRzIDogW11cbiAgICAgICAgKTtcblxuICAgICAgICBjb25zdCBmaWxlID0gZGJVcmxUb0FicyhwYXRoKTtcbiAgICAgICAgcmV0dXJuIHdpdGhBc3NldFdyaXRlKGZpbGUsIGFzeW5jICgpID0+IHtcbiAgICAgICAgICAgIGNvbnN0IGV4aXN0aW5nID0gYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChBU1NFVF9EQiwgJ3F1ZXJ5LWFzc2V0LWluZm8nLCBwYXRoKTtcbiAgICAgICAgICAgIGxldCBhc3NldCA9IGV4aXN0aW5nO1xuICAgICAgICAgICAgbGV0IGNvbXBpbGVkOiBhbnk7XG4gICAgICAgICAgICBpZiAoZXhpc3RpbmcpIHtcbiAgICAgICAgICAgICAgICBpZiAoIW92ZXJ3cml0ZSkgdGhyb3cgbmV3IEVycm9yKGDohJrmnKzlt7LlrZjlnKg6ICR7cGF0aH3vvIjlj6/kvKAgb3ZlcndyaXRlPXRydWUg6KaG55uW77yJYCk7XG4gICAgICAgICAgICAgICAgY29uc3Qgb3JpZ2luYWwgPSBhd2FpdCByZWFkRmlsZShmaWxlKTtcbiAgICAgICAgICAgICAgICBjb25zdCBuZXh0ID0gQnVmZmVyLmZyb20oc291cmNlKTtcbiAgICAgICAgICAgICAgICBjb25zdCByZWdpc3RlcmVkID0gYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChTQ0VORSwgJ3F1ZXJ5LWNvbXBvbmVudHMnKTtcbiAgICAgICAgICAgICAgICBjb25zdCBwcmV2aW91cyA9IHJlZ2lzdGVyZWQuZmluZCgoaXRlbTogYW55KSA9PiBpdGVtLmFzc2V0VXVpZCA9PT0gZXhpc3RpbmcudXVpZCk7XG4gICAgICAgICAgICAgICAgbGV0IHByZXZpb3VzR2VuZXJhdGlvbiA9IG51bGw7XG4gICAgICAgICAgICAgICAgaWYgKHByZXZpb3VzICYmICFvcmlnaW5hbC5lcXVhbHMobmV4dCkpIHByZXZpb3VzR2VuZXJhdGlvbiA9IGF3YWl0IHNjcmlwdFJlZ2lzdHJhdGlvbihwcmV2aW91cy5jaWQpO1xuICAgICAgICAgICAgICAgIGNvbXBpbGVkID0gYXdhaXQgd2l0aEFzc2V0Um9sbGJhY2soZmlsZSwgZXhpc3RpbmcudXVpZCwgb3JpZ2luYWwsIG5leHQsIGFzeW5jICgpID0+IHtcbiAgICAgICAgICAgICAgICAgICAgaWYgKCFvcmlnaW5hbC5lcXVhbHMobmV4dCkpIGF3YWl0IHNhdmVFeGlzdGluZ0Fzc2V0KGZpbGUsIGV4aXN0aW5nLnV1aWQsIG5leHQpO1xuICAgICAgICAgICAgICAgICAgICBjb25zdCBmb3VuZCA9IGF3YWl0IHdhaXRGb3JTY3JpcHRDb21waWxlZChleGlzdGluZy51dWlkLCAzMDAwMCwgeyBjbGFzc05hbWUsIHByZXZpb3VzR2VuZXJhdGlvbiB9KTtcbiAgICAgICAgICAgICAgICAgICAgaWYgKCFmb3VuZCkgdGhyb3cgbmV3IEVycm9yKGAzMCDnp5LlhoXmnKrnoa7orqTopobnm5blkI7nmoTohJrmnKzlrozmiJDnvJbor5Hms6jlhow6ICR7cGF0aH1gKTtcbiAgICAgICAgICAgICAgICAgICAgcmV0dXJuIGZvdW5kO1xuICAgICAgICAgICAgICAgIH0pO1xuICAgICAgICAgICAgfSBlbHNlIHtcbiAgICAgICAgICAgICAgICBhc3NldCA9IGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoQVNTRVRfREIsICdjcmVhdGUtYXNzZXQnLCBwYXRoLCBzb3VyY2UpO1xuICAgICAgICAgICAgICAgIGlmICghYXNzZXQpIHRocm93IG5ldyBFcnJvcihgY3JlYXRlLWFzc2V0IOayoeaciei/lOWbnui1hOa6kOS/oeaBrzogJHtwYXRofWApO1xuICAgICAgICAgICAgICAgIGNvbXBpbGVkID0gYXdhaXQgd2FpdEZvclNjcmlwdENvbXBpbGVkKGFzc2V0LnV1aWQpO1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgY29uc3QgcmVzdWx0ID0geyB1dWlkOiBhc3NldCEudXVpZCwgdXJsOiBhc3NldCEudXJsLCBwYXRoLCBjbGFzc05hbWUgfTtcbiAgICAgICAgICAgIGlmICghY29tcGlsZWQpIHtcbiAgICAgICAgICAgICAgICB0aHJvdyBPYmplY3QuYXNzaWduKG5ldyBFcnJvcign6ISa5pys5bey5YaZ5YWl77yM5L2GIDMwIOenkuWGheayoeacieWcqOe8lui+keWZqOmHjOWujOaIkOe8luivkeazqOWGjCcpLCB7XG4gICAgICAgICAgICAgICAgICAgIGRhdGE6IHsgLi4ucmVzdWx0LCBjb21waWxlZDogZmFsc2UgfSxcbiAgICAgICAgICAgICAgICB9KTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIHJldHVybiB7IC4uLnJlc3VsdCwgY29tcGlsZWQ6IHRydWUsIGNpZDogY29tcGlsZWQuY2lkLCBuYW1lOiBjb21waWxlZC5uYW1lLCBjb21wb25lbnRQYXRoOiBjb21waWxlZC5wYXRoIH07XG4gICAgICAgIH0pO1xuICAgIH0sXG59O1xuXG5jb25zdCBzY3JpcHRMaXN0OiBPcGVyYXRpb25EZWZpbml0aW9uID0ge1xuICAgIG5hbWU6ICdzY3JpcHQubGlzdCcsXG4gICAgdGl0bGU6ICfliJflh7rohJrmnKznu4Tku7YnLFxuICAgIGRlc2NyaXB0aW9uOiAn5YiX5Ye657yW6L6R5Zmo6YeM5bey5rOo5YaM55qE5YWo6YOo57uE5Lu277yI5YaF572uICsg55So5oi36ISa5pys77yJ77yM5bimIGNpZCAvIHBhdGggLyBhc3NldFV1aWQnLFxuICAgIHBhcmFtczoge21hdGNoOifmjIkgQ0lEIC8g57G75ZCNIC8g6ISa5pysIFVVSUQg57K+56Gu562b6YCJJyx2ZXJpZnk6J+mAmui/h+WcuuaZr+iEmuacrOajgOafpeazqOWGjOeKtuaAgSd9LFxuICAgIHNjaGVtYToge3R5cGU6J29iamVjdCcscHJvcGVydGllczp7bWF0Y2g6e3R5cGU6J3N0cmluZyd9LHZlcmlmeTp7dHlwZTonYm9vbGVhbid9fSxhZGRpdGlvbmFsUHJvcGVydGllczpmYWxzZX0sXG4gICAgYXN5bmMgcnVuKHBhcmFtcykge1xuICAgICAgICBjb25zdCBsaXN0OiBhbnlbXSA9IGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoU0NFTkUsICdxdWVyeS1jb21wb25lbnRzJyk7XG4gICAgICAgIGNvbnN0IGl0ZW1zID0gKGxpc3QgfHwgW10pLmZpbHRlcihjPT4hcGFyYW1zLm1hdGNofHxbYy5uYW1lLGMuY2lkLGMuYXNzZXRVdWlkXS5pbmNsdWRlcyhwYXJhbXMubWF0Y2gpKS5tYXAoKGl0ZW0pID0+ICh7XG4gICAgICAgICAgICBuYW1lOiBpdGVtLm5hbWUsXG4gICAgICAgICAgICBjaWQ6IGl0ZW0uY2lkLFxuICAgICAgICAgICAgcGF0aDogaXRlbS5wYXRoLFxuICAgICAgICAgICAgYXNzZXRVdWlkOiBpdGVtLmFzc2V0VXVpZCxcbiAgICAgICAgICAgIGlzU2NyaXB0OiAhIWl0ZW0uYXNzZXRVdWlkLFxuICAgICAgICB9KSk7XG4gICAgICAgIGlmKHBhcmFtcy52ZXJpZnk9PT10cnVlKSBmb3IoY29uc3QgYyBvZiBpdGVtcyBhcyBhbnlbXSkge1xuICAgICAgICAgICAgaWYoIWMuaXNTY3JpcHQpY29udGludWU7XG4gICAgICAgICAgICB0cnkge1xuICAgICAgICAgICAgICAgIGNvbnN0IGdlbmVyYXRpb249YXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChTQ0VORSwnZXhlY3V0ZS1zY2VuZS1zY3JpcHQnLHtuYW1lOnBhY2thZ2VKU09OLm5hbWUsbWV0aG9kOidzY3JpcHRSZWdpc3RyYXRpb24nLGFyZ3M6W2MuY2lkXX0pO1xuICAgICAgICAgICAgICAgIGMucmVnaXN0ZXJlZD0hIWdlbmVyYXRpb247XG4gICAgICAgICAgICAgICAgYy5nZW5lcmF0aW9uPWdlbmVyYXRpb258fG51bGw7XG4gICAgICAgICAgICB9IGNhdGNoKGUpeyBjLnJlZ2lzdGVyZWQ9bnVsbDsgYy5lcnJvcj1TdHJpbmcoZSk7IH1cbiAgICAgICAgfVxuICAgICAgICByZXR1cm4geyB0b3RhbDogaXRlbXMubGVuZ3RoLCBjb21wb25lbnRzOiBpdGVtcyB9O1xuICAgIH0sXG59O1xuXG5jb25zdCBub2RlQWRkQ29tcG9uZW50OiBPcGVyYXRpb25EZWZpbml0aW9uID0ge1xuICAgIG5hbWU6ICdub2RlLmFkZENvbXBvbmVudCcsXG4gICAgdGl0bGU6ICfmjILovb3nu4Tku7YnLFxuICAgIGRlc2NyaXB0aW9uOiAn57uZ6IqC54K55oyC57uE5Lu277ya5YaF572u57uE5Lu25LygIGNjLlNwcml0ZSDkuYvnsbvvvIznlKjmiLfohJrmnKzkvKAgc2NyaXB0Lmxpc3Qg5p+l5Yiw55qEIGNpZCcsXG4gICAgcGFyYW1zOiB7XG4gICAgICAgIG5vZGU6ICfoioLngrkgdXVpZO+8jOeVmeepuuWImeeUqOW9k+WJjemAieS4reiKgueCuScsXG4gICAgICAgIGNvbXBvbmVudDogJ+e7hOS7tiBjaWQg5oiW57G75ZCN77yM5aaCIGNjLlNwcml0ZSAvIGZjbVIzWEFETkxnSjFCeUtocWNDNVonLFxuICAgIH0sXG4gICAgc2NoZW1hOiB7XG4gICAgICAgIHR5cGU6ICdvYmplY3QnLFxuICAgICAgICBwcm9wZXJ0aWVzOiB7XG4gICAgICAgICAgICBub2RlOiB7IHR5cGU6ICdzdHJpbmcnLCBkZXNjcmlwdGlvbjogJ+iKgueCuSB1dWlk77yM55WZ56m65YiZ55So5b2T5YmN6YCJ5Lit6IqC54K5JyB9LFxuICAgICAgICAgICAgY29tcG9uZW50OiB7IHR5cGU6ICdzdHJpbmcnLCBkZXNjcmlwdGlvbjogJ+e7hOS7tiBjaWQg5oiW57G75ZCNJyB9LFxuICAgICAgICB9LFxuICAgICAgICByZXF1aXJlZDogWydjb21wb25lbnQnXSxcbiAgICAgICAgYWRkaXRpb25hbFByb3BlcnRpZXM6IGZhbHNlLFxuICAgIH0sXG4gICAgYXN5bmMgcnVuKHBhcmFtcykge1xuICAgICAgICBjb25zdCBjb21wb25lbnQgPSBwaWNrU3RyaW5nKHBhcmFtcywgJ2NvbXBvbmVudCcsICcnKS50cmltKCk7XG4gICAgICAgIGlmICghY29tcG9uZW50KSB7XG4gICAgICAgICAgICB0aHJvdyBuZXcgRXJyb3IoJ+W/hemhu+aMh+WumiBjb21wb25lbnQnKTtcbiAgICAgICAgfVxuICAgICAgICBsZXQgbm9kZSA9IHBpY2tTdHJpbmcocGFyYW1zLCAnbm9kZScsICcnKS50cmltKCk7XG4gICAgICAgIGlmICghbm9kZSkge1xuICAgICAgICAgICAgY29uc3Qgc2VsZWN0ZWQgPSBnZXRTZWxlY3RlZE5vZGVVdWlkcygpO1xuICAgICAgICAgICAgbm9kZSA9IHNlbGVjdGVkWzBdIHx8ICcnO1xuICAgICAgICB9XG4gICAgICAgIGlmICghbm9kZSkge1xuICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKCfmsqHmnInmjIflrproioLngrnvvIzkuZ/msqHmnInpgInkuK3ku7vkvZXoioLngrknKTtcbiAgICAgICAgfVxuXG4gICAgICAgIC8vIOW5guetie+8muWQjOiKgueCueS4jeWFgeiuuOWQjOexu+Wei+e7hOS7tumHjeWkjeaMgui9ve+8jOWFiOafpeW3suaciee7hOS7tu+8jOWRveS4reWwseebtOaOpei/lOWbnu+8jFxuICAgICAgICAvLyDpgb/lhY3nvJbovpHlmajmiZPljbAgXCJDYW4ndCBhZGQgY29tcG9uZW50IC4uLiBhbHJlYWR5IGNvbnRhaW5zIHRoZSBzYW1lIGNvbXBvbmVudFwiIOitpuWRiuW5tuaxoeafkyB1bmRvXG4gICAgICAgIGNvbnN0IGNvbXBzQmVmb3JlID0gYXdhaXQgcXVlcnlOb2RlQ29tcG9uZW50cyhub2RlKTtcbiAgICAgICAgY29uc3QgY2FuZGlkYXRlcyA9IGF3YWl0IHJlc29sdmVDb21wb25lbnRDYW5kaWRhdGVzKGNvbXBvbmVudCk7XG4gICAgICAgIGNvbnN0IGV4aXN0aW5nID0gbWF0Y2hFeGlzdGluZ0NvbXBvbmVudChjb21wc0JlZm9yZSwgY2FuZGlkYXRlcyk7XG4gICAgICAgIGlmIChleGlzdGluZykge1xuICAgICAgICAgICAgcmV0dXJuIHtcbiAgICAgICAgICAgICAgICBub2RlLFxuICAgICAgICAgICAgICAgIGNvbXBvbmVudCxcbiAgICAgICAgICAgICAgICBjaGFubmVsOiAnbm9uZScsXG4gICAgICAgICAgICAgICAgYXR0YWNoZWQ6IHRydWUsXG4gICAgICAgICAgICAgICAgYWxyZWFkeUV4aXN0czogdHJ1ZSxcbiAgICAgICAgICAgICAgICBleGlzdGluZzogeyB1dWlkOiBleGlzdGluZy51dWlkLCB0eXBlOiBleGlzdGluZy50eXBlLCBuYW1lOiBleGlzdGluZy5uYW1lIH0sXG4gICAgICAgICAgICAgICAgY29tcG9uZW50czogY29tcHNCZWZvcmUsXG4gICAgICAgICAgICB9O1xuICAgICAgICB9XG5cbiAgICAgICAgLy8g5YaF572u57uE5Lu277yIY2MuU3ByaXRlIOS5i+exu++8iei1sOe8lui+keWZqOa2iOaBr+mAmumBk++8jOiDvei/myB1bmRvIOS9k+ezu1xuICAgICAgICBpZigocGFyYW1zIGFzIGFueSlbcmV0cnlPbmx5XSl0aHJvdyBuZXcgRXJyb3IoJ+mHjeivleaXtue7hOS7tuW3suS4jeWtmOWcqO+8jOS4jeiHquWKqOihpeWGmScpO1xuICAgICAgICBjb25zdCBpc0J1aWx0aW4gPSBjb21wb25lbnQuc3RhcnRzV2l0aCgnY2MuJyk7XG4gICAgICAgIGxldCBjaGFubmVsID0gJ21lc3NhZ2UnO1xuXG4gICAgICAgIGlmIChpc0J1aWx0aW4pIHtcbiAgICAgICAgICAgIGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoU0NFTkUsICdjcmVhdGUtY29tcG9uZW50JywgeyB1dWlkOiBub2RlLCBjb21wb25lbnQgfSk7XG4gICAgICAgIH0gZWxzZSB7XG4gICAgICAgICAgICAvLyDoh6rlrprkuYnohJrmnKznu4Tku7blv4XpobvotbDlvJXmk47vvJrnvJbovpHlmajmtojmga/pgJrpgZPmjILkuI3kuIrljrtcbiAgICAgICAgICAgIGNoYW5uZWwgPSAnZW5naW5lJztcbiAgICAgICAgICAgIGNvbnN0IHNjcmlwdFJlc3VsdDogYW55ID0gYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChTQ0VORSwgJ2V4ZWN1dGUtc2NlbmUtc2NyaXB0Jywge1xuICAgICAgICAgICAgICAgIG5hbWU6IHBhY2thZ2VKU09OLm5hbWUsXG4gICAgICAgICAgICAgICAgbWV0aG9kOiAnYWRkQ29tcG9uZW50VG9Ob2RlJyxcbiAgICAgICAgICAgICAgICBhcmdzOiBbbm9kZSwgY29tcG9uZW50XSxcbiAgICAgICAgICAgIH0pO1xuICAgICAgICAgICAgaWYgKCFzY3JpcHRSZXN1bHQgfHwgc2NyaXB0UmVzdWx0Lm9rICE9PSB0cnVlKSB7XG4gICAgICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgICAgICAgICAgICAgICBg5oyC6L296Ieq5a6a5LmJ57uE5Lu25aSx6LSl77yaJHtzY3JpcHRSZXN1bHQgJiYgc2NyaXB0UmVzdWx0LmVycm9yID8gc2NyaXB0UmVzdWx0LmVycm9yIDogJ+acquefpemUmeivryd9YCArXG4gICAgICAgICAgICAgICAgICAgIChzY3JpcHRSZXN1bHQgJiYgc2NyaXB0UmVzdWx0LnJlZ2lzdGVyZWRVc2VyQ2xhc3Nlc1xuICAgICAgICAgICAgICAgICAgICAgICAgPyBg77yb5byV5pOO6YeM5bey5rOo5YaM55qE55So5oi357G7OiAke3NjcmlwdFJlc3VsdC5yZWdpc3RlcmVkVXNlckNsYXNzZXMuam9pbignLCAnKSB8fCAnKOaXoCknfWBcbiAgICAgICAgICAgICAgICAgICAgICAgIDogJycpXG4gICAgICAgICAgICAgICAgKTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgfVxuXG4gICAgICAgIC8vIGNyZWF0ZS1jb21wb25lbnQgLyBhZGRDb21wb25lbnQg6YO95LiN6L+U5Zue5pyJ5pWI5YC877yM5b+F6aG75Zue6K+756Gu6K6kXG4gICAgICAgIGNvbnN0IGNvbXBzID0gYXdhaXQgcXVlcnlOb2RlQ29tcG9uZW50cyhub2RlKTtcbiAgICAgICAgY29uc3QgYXR0YWNoZWQgPSBtYXRjaEV4aXN0aW5nQ29tcG9uZW50KGNvbXBzLCBjYW5kaWRhdGVzKTtcbiAgICAgICAgaWYgKCFhdHRhY2hlZCkge1xuICAgICAgICAgICAgY29uc3QgY3VycmVudCA9IGNvbXBzLm1hcCgoYzogYW55KSA9PiBjLnR5cGUgfHwgYy5uYW1lKS5qb2luKCcsICcpIHx8ICco5pegKSc7XG4gICAgICAgICAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICAgICAgICAgICAgYOe7hOS7tuayoeacieecn+ato+aMguS4iu+8muiKgueCuSAke25vZGV9IOS4iuayoeacieWHuueOsOe7hOS7tuOAjCR7Y29tcG9uZW50feOAje+8iOmAmumBk++8miR7Y2hhbm5lbH3vvInvvJtgICtcbiAgICAgICAgICAgICAgICBg5b2T5YmN57uE5Lu2OiAke2N1cnJlbnR9YFxuICAgICAgICAgICAgKTtcbiAgICAgICAgfVxuICAgICAgICByZXR1cm4geyBub2RlLCBjb21wb25lbnQsIGNoYW5uZWwsIGF0dGFjaGVkOiB0cnVlLCBjb21wb25lbnRzOiBjb21wcyB9O1xuICAgIH0sXG59O1xuXG5jb25zdCBub2RlUmVtb3ZlQ29tcG9uZW50OiBPcGVyYXRpb25EZWZpbml0aW9uID0ge1xuICAgIG5hbWU6ICdub2RlLnJlbW92ZUNvbXBvbmVudCcsXG4gICAgdGl0bGU6ICfnp7vpmaTnu4Tku7YnLFxuICAgIGRlc2NyaXB0aW9uOiAn5oyJ57uE5Lu2IHV1aWQg56e76Zmk6IqC54K55LiK55qE57uE5Lu2JyxcbiAgICBwYXJhbXM6IHtcbiAgICAgICAgY29tcG9uZW50OiAn57uE5Lu2IHV1aWQnLFxuICAgIH0sXG4gICAgc2NoZW1hOiB7XG4gICAgICAgIHR5cGU6ICdvYmplY3QnLFxuICAgICAgICBwcm9wZXJ0aWVzOiB7XG4gICAgICAgICAgICBjb21wb25lbnQ6IHsgdHlwZTogJ3N0cmluZycsIGRlc2NyaXB0aW9uOiAn57uE5Lu2IHV1aWQnIH0sXG4gICAgICAgIH0sXG4gICAgICAgIHJlcXVpcmVkOiBbJ2NvbXBvbmVudCddLFxuICAgICAgICBhZGRpdGlvbmFsUHJvcGVydGllczogZmFsc2UsXG4gICAgfSxcbiAgICBhc3luYyBydW4ocGFyYW1zKSB7XG4gICAgICAgIGNvbnN0IGNvbXBvbmVudCA9IHBpY2tTdHJpbmcocGFyYW1zLCAnY29tcG9uZW50JywgJycpLnRyaW0oKTtcbiAgICAgICAgaWYgKCFjb21wb25lbnQpIHtcbiAgICAgICAgICAgIHRocm93IG5ldyBFcnJvcign5b+F6aG75oyH5a6aIGNvbXBvbmVudCB1dWlkJyk7XG4gICAgICAgIH1cbiAgICAgICAgYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChTQ0VORSwgJ3JlbW92ZS1jb21wb25lbnQnLCB7IHV1aWQ6IGNvbXBvbmVudCB9KTtcbiAgICAgICAgcmV0dXJuIHsgY29tcG9uZW50LCByZW1vdmVkOiB0cnVlIH07XG4gICAgfSxcbn07XG5cbmNvbnN0IG5vZGVMaXN0Q29tcG9uZW50czogT3BlcmF0aW9uRGVmaW5pdGlvbiA9IHtcbiAgICBuYW1lOiAnbm9kZS5saXN0Q29tcG9uZW50cycsXG4gICAgdGl0bGU6ICfliJflh7roioLngrnnu4Tku7YnLFxuICAgIGRlc2NyaXB0aW9uOiAn5YiX5Ye65p+Q5Liq6IqC54K55LiK5oyC55qE5omA5pyJ57uE5Lu2JyxcbiAgICBwYXJhbXM6IHtcbiAgICAgICAgbm9kZTogJ+iKgueCuSB1dWlk77yM55WZ56m65YiZ55So5b2T5YmN6YCJ5Lit6IqC54K5JyxcbiAgICB9LFxuICAgIHNjaGVtYToge1xuICAgICAgICB0eXBlOiAnb2JqZWN0JyxcbiAgICAgICAgcHJvcGVydGllczoge1xuICAgICAgICAgICAgbm9kZTogeyB0eXBlOiAnc3RyaW5nJywgZGVzY3JpcHRpb246ICfoioLngrkgdXVpZO+8jOeVmeepuuWImeeUqOW9k+WJjemAieS4reiKgueCuScgfSxcbiAgICAgICAgfSxcbiAgICAgICAgYWRkaXRpb25hbFByb3BlcnRpZXM6IGZhbHNlLFxuICAgIH0sXG4gICAgYXN5bmMgcnVuKHBhcmFtcykge1xuICAgICAgICBsZXQgbm9kZSA9IHBpY2tTdHJpbmcocGFyYW1zLCAnbm9kZScsICcnKS50cmltKCk7XG4gICAgICAgIGlmICghbm9kZSkge1xuICAgICAgICAgICAgY29uc3Qgc2VsZWN0ZWQgPSBnZXRTZWxlY3RlZE5vZGVVdWlkcygpO1xuICAgICAgICAgICAgbm9kZSA9IHNlbGVjdGVkWzBdIHx8ICcnO1xuICAgICAgICB9XG4gICAgICAgIGlmICghbm9kZSkge1xuICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKCfmsqHmnInmjIflrproioLngrnvvIzkuZ/msqHmnInpgInkuK3ku7vkvZXoioLngrknKTtcbiAgICAgICAgfVxuICAgICAgICBjb25zdCB0cmVlOiBhbnkgPSBhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KFNDRU5FLCAncXVlcnktbm9kZS10cmVlJyk7XG4gICAgICAgIGNvbnN0IGZvdW5kID0gZmluZE5vZGVJblRyZWUodHJlZSwgbm9kZSk7XG4gICAgICAgIGlmICghZm91bmQpIHtcbiAgICAgICAgICAgIHRocm93IG5ldyBFcnJvcihg5Zy65pmv5qCR6YeM5om+5LiN5Yiw6IqC54K5ICR7bm9kZX1gKTtcbiAgICAgICAgfVxuICAgICAgICBjb25zdCBjb21wcyA9IHJlYWROb2RlQ29tcG9uZW50cyhmb3VuZCk7XG4gICAgICAgIHJldHVybiB7XG4gICAgICAgICAgICBub2RlLFxuICAgICAgICAgICAgbm9kZU5hbWU6IGR1bXBWYWx1ZTxzdHJpbmc+KGZvdW5kLm5hbWUsICcnKSxcbiAgICAgICAgICAgIGNvdW50OiBjb21wcy5sZW5ndGgsXG4gICAgICAgICAgICBjb21wb25lbnRzOiBjb21wcyxcbiAgICAgICAgfTtcbiAgICB9LFxufTtcblxuY29uc3Qgbm9kZURlYnVnOiBPcGVyYXRpb25EZWZpbml0aW9uID0ge1xuICAgIG5hbWU6ICdub2RlLmRlYnVnJyxcbiAgICB0aXRsZTogJ+iwg+ivle+8muWOn+Wni+iKgueCuSBkdW1wJyxcbiAgICBkZXNjcmlwdGlvbjogJ+i/lOWbnuiKgueCueWcqOe8lui+keWZqCBkdW1wIOmHjOeahOWOn+Wni+Wtl+aute+8jOeUqOadpeaRuOa4hSAzLjguOCDnnJ/lrp7nmoTnu4Tku7blrZfmrrXlkI0nLFxuICAgIHBhcmFtczoge1xuICAgICAgICBub2RlOiAn6IqC54K5IHV1aWQnLFxuICAgIH0sXG4gICAgc2NoZW1hOiB7XG4gICAgICAgIHR5cGU6ICdvYmplY3QnLFxuICAgICAgICBwcm9wZXJ0aWVzOiB7XG4gICAgICAgICAgICBub2RlOiB7IHR5cGU6ICdzdHJpbmcnLCBkZXNjcmlwdGlvbjogJ+iKgueCuSB1dWlkJyB9LFxuICAgICAgICB9LFxuICAgICAgICByZXF1aXJlZDogWydub2RlJ10sXG4gICAgICAgIGFkZGl0aW9uYWxQcm9wZXJ0aWVzOiBmYWxzZSxcbiAgICB9LFxuICAgIGFzeW5jIHJ1bihwYXJhbXMpIHtcbiAgICAgICAgY29uc3QgdXVpZCA9IHBpY2tTdHJpbmcocGFyYW1zLCAnbm9kZScsICcnKS50cmltKCk7XG4gICAgICAgIGlmICghdXVpZCkgdGhyb3cgbmV3IEVycm9yKCflv4XpobvmjIflrpogbm9kZScpO1xuICAgICAgICBjb25zdCB0cmVlOiBhbnkgPSBhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KFNDRU5FLCAncXVlcnktbm9kZS10cmVlJyk7XG4gICAgICAgIGNvbnN0IGZpbmQgPSAobm9kZTogYW55KTogYW55ID0+IHtcbiAgICAgICAgICAgIGlmICghbm9kZSkgcmV0dXJuIG51bGw7XG4gICAgICAgICAgICBpZiAoZHVtcFZhbHVlPHN0cmluZz4obm9kZS51dWlkLCAnJykgPT09IHV1aWQpIHJldHVybiBub2RlO1xuICAgICAgICAgICAgZm9yIChjb25zdCBjaGlsZCBvZiAobm9kZS5jaGlsZHJlbiB8fCBbXSkpIHtcbiAgICAgICAgICAgICAgICBjb25zdCBoaXQgPSBmaW5kKGNoaWxkKTtcbiAgICAgICAgICAgICAgICBpZiAoaGl0KSByZXR1cm4gaGl0O1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgcmV0dXJuIG51bGw7XG4gICAgICAgIH07XG4gICAgICAgIGNvbnN0IGZvdW5kID0gZmluZCh0cmVlKTtcbiAgICAgICAgY29uc3QgZGlyZWN0OiBhbnkgPSBhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KFNDRU5FLCAncXVlcnktbm9kZScsIHV1aWQpO1xuICAgICAgICByZXR1cm4ge1xuICAgICAgICAgICAgZm91bmRJblRyZWU6ICEhZm91bmQsXG4gICAgICAgICAgICB0cmVlTm9kZUtleXM6IGZvdW5kID8gT2JqZWN0LmtleXMoZm91bmQpIDogW10sXG4gICAgICAgICAgICB0cmVlTm9kZTogZm91bmQgfHwgbnVsbCxcbiAgICAgICAgICAgIGRpcmVjdFF1ZXJ5S2V5czogZGlyZWN0ID8gT2JqZWN0LmtleXMoZGlyZWN0KSA6IFtdLFxuICAgICAgICAgICAgZGlyZWN0UXVlcnk6IGRpcmVjdCB8fCBudWxsLFxuICAgICAgICB9O1xuICAgIH0sXG59O1xuXG4vLyAtLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tIOWcuuaZr+aIquWbvlxuXG5cbmNvbnN0IHNjZW5lUmVvcGVuOiBPcGVyYXRpb25EZWZpbml0aW9uID0ge1xuICAgIG5hbWU6ICdzY2VuZS5yZW9wZW4nLFxuICAgIHRpdGxlOiAn6YeN5byA5Zy65pmvJyxcbiAgICBkZXNjcmlwdGlvbjogJ+S/neWtmOW9k+WJjeWcuuaZr+WQjumHjeaWsOaJk+W8gOWug++8jOinpuWPkeWcuuaZr+i/m+eoi+mHjeaWsOWvvOWFpeeUqOaIt+iEmuacrOaooeWdl++8iOWklumDqOWGmeWFpeeahCAudHMg57yW6K+R5ZCO6ZyA6KaB6L+Z5LiA5q2l5omN6IO95Zyo5byV5pOO6YeM5oyC6L2977yJJyxcbiAgICBwYXJhbXM6IHt2ZXJpZnk6J+S/neWtmOWQjuS7juejgeebmOWPiumHjeW8gOaWh+aho+WIhuWIq+agoemqjCcsZXhwZWN0OmV4cGVjdFNjaGVtYS5kZXNjcmlwdGlvbn0sXG4gICAgc2NoZW1hOiB7IHR5cGU6ICdvYmplY3QnLCBwcm9wZXJ0aWVzOiB7dmVyaWZ5Ont0eXBlOidib29sZWFuJ30sZXhwZWN0OmV4cGVjdFNjaGVtYX0sIGFkZGl0aW9uYWxQcm9wZXJ0aWVzOiBmYWxzZSB9LFxuICAgIGFzeW5jIHJ1bihwYXJhbXMpIHtcbiAgICAgICAgY29uc3QgdmVyaWZ5PXBhcmFtcy52ZXJpZnk9PT10cnVlIHx8ICEhcGFyYW1zLmV4cGVjdD8ubGVuZ3RoO1xuICAgICAgICBjb25zdCByZWNlaXB0ID0gYXdhaXQgc2NlbmVTYXZlLnJ1bihwYXJhbXMpO1xuICAgICAgICBjb25zdCBzYXZlID0gcmVjZWlwdC5zY2VuZVV1aWQ7XG4gICAgICAgIGNvbnN0IHN0YXR1czogYW55ID0gYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChTQ0VORSwgJ3F1ZXJ5LWN1cnJlbnQtc2NlbmUnKTtcbiAgICAgICAgY29uc3QgdXVpZCA9IHR5cGVvZiBzdGF0dXMgPT09ICdzdHJpbmcnID8gc3RhdHVzIDogKHN0YXR1cyAmJiBzdGF0dXMudXVpZCk7XG4gICAgICAgIGlmICghdXVpZCkgdGhyb3cgbmV3IEVycm9yKCfmi7/kuI3liLDlvZPliY3lnLrmma8gdXVpZDogJyArIEpTT04uc3RyaW5naWZ5KHN0YXR1cykpO1xuICAgICAgICBpZighc2F2ZXx8c2F2ZSE9PXV1aWR8fHJlY2VpcHQuZGlydHlBZnRlcil0aHJvdyBPYmplY3QuYXNzaWduKG5ldyBFcnJvcign5L+d5a2Y57uT5p6c5peg5rOV56Gu6K6k77yM5bey5Lit5q2i6YeN5byAJykse2RhdGE6cmVjZWlwdH0pO1xuICAgICAgICAvLyDlt7LmiZPlvIDlnLrmma/nmoQgb3Blbi1zY2VuZSDlj6/og73ooqvlv73nlaXvvJrlhYjliIfliLDnqbrlnLrmma/lho3liIflm57vvIzlvLrliLblnLrmma/ov5vnqIvph43ovb3ohJrmnKzmqKHlnZdcbiAgICAgICAgbGV0IGVtcHR5OiBhbnkgPSBudWxsO1xuICAgICAgICB0cnkge1xuICAgICAgICAgICAgZW1wdHkgPSBhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KFNDRU5FLCAnbG9hZC1lbXB0eS1zY2VuZScpO1xuICAgICAgICB9IGNhdGNoIChlKSB7XG4gICAgICAgICAgICBlbXB0eSA9IFN0cmluZygoZSBhcyBFcnJvcikubWVzc2FnZSB8fCBlKTtcbiAgICAgICAgICAgIGlmKHZlcmlmeSkgdGhyb3cgT2JqZWN0LmFzc2lnbihuZXcgRXJyb3IoJ+W3suS/neWtmO+8jOaXoOazleWIh+aNouepuuWcuuaZr+mqjOivgemHjeW8gO+8micrZW1wdHkpLHtkYXRhOntzYXZlZDpzYXZlLHNjZW5lVXVpZDp1dWlkLGRpc2s6cmVjZWlwdC5kaXNrLHZlcmlmaWVkOmZhbHNlfX0pO1xuICAgICAgICB9XG4gICAgICAgIGxldCBvcGVuZWQ6YW55O1xuICAgICAgICB0cnkge1xuICAgICAgICAgICAgb3BlbmVkID0gYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChTQ0VORSwgJ29wZW4tc2NlbmUnLCB1dWlkKTtcbiAgICAgICAgICAgIGlmKCF2ZXJpZnkpcmV0dXJuIHtzYXZlZDpzYXZlLHNjZW5lVXVpZDp1dWlkLGVtcHR5LG9wZW5lZH07XG4gICAgICAgICAgICBjb25zdCBkZWFkbGluZT1EYXRlLm5vdygpKzEyMDAwO1xuICAgICAgICAgICAgZG8ge1xuICAgICAgICAgICAgICAgIGlmKGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoU0NFTkUsJ3F1ZXJ5LWlzLXJlYWR5JykgJiZcbiAgICAgICAgICAgICAgICAgICAgdW53cmFwKChhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KFNDRU5FLCdxdWVyeS1ub2RlLXRyZWUnKSk/LnV1aWQpPT09dXVpZCkge1xuICAgICAgICAgICAgICAgICAgICBjb25zdCB2YWxpZGF0aW9uPWF3YWl0IHNjZW5lVmFsaWRhdGUucnVuKHtleHBlY3Q6cGFyYW1zLmV4cGVjdH0pO1xuICAgICAgICAgICAgICAgICAgICBpZighdmFsaWRhdGlvbi52ZXJpZmllZHx8dmFsaWRhdGlvbi5zY2VuZVV1aWQhPT11dWlkKVxuICAgICAgICAgICAgICAgICAgICAgICAgdGhyb3cgT2JqZWN0LmFzc2lnbihuZXcgRXJyb3IoJ+mHjeW8gOWQjuWbnuivu+acqumAmui/hycpLHtkYXRhOnZhbGlkYXRpb259KTtcbiAgICAgICAgICAgICAgICAgICAgcmV0dXJuIHtzYXZlZDpzYXZlLHNjZW5lVXVpZDp1dWlkLGVtcHR5LG9wZW5lZCxkaXNrOnJlY2VpcHQuZGlzayx2YWxpZGF0aW9uLHZlcmlmaWVkOnRydWV9O1xuICAgICAgICAgICAgICAgIH1cbiAgICAgICAgICAgICAgICBhd2FpdCBzbGVlcCgxMjApO1xuICAgICAgICAgICAgfXdoaWxlKERhdGUubm93KCk8ZGVhZGxpbmUpO1xuICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKCfph43lvIDlnLrmma/otoXml7YnKTtcbiAgICAgICAgfWNhdGNoKGVycjphbnkpe1xuICAgICAgICAgICAgdGhyb3cgT2JqZWN0LmFzc2lnbihuZXcgRXJyb3IoJ+W3suS/neWtmO+8jOmHjeW8gOajgOafpeWksei0pe+8micrZXJyLm1lc3NhZ2UpLHtkYXRhOntzYXZlZDpzYXZlLHNjZW5lVXVpZDp1dWlkLGVtcHR5LG9wZW5lZCxcbiAgICAgICAgICAgICAgICBkaXNrOnJlY2VpcHQuZGlzayx2YWxpZGF0aW9uOmVyci5kYXRhLHZlcmlmaWVkOmZhbHNlfX0pO1xuICAgICAgICB9XG4gICAgfSxcbn07XG5cbmNvbnN0IHNjZW5lQ3JlYXRlOiBPcGVyYXRpb25EZWZpbml0aW9uID0ge1xuICAgIG5hbWU6ICdzY2VuZS5jcmVhdGUnLFxuICAgIHRpdGxlOiAn5paw5bu65Zy65pmvJyxcbiAgICBkZXNjcmlwdGlvbjpcbiAgICAgICAgJ+eUqCBhc3NldC1kYi9uZXctYXNzZXQg5oyJ57yW6L6R5Zmo5YaF572u5qih5p2/5paw5bu65Zy65pmv77yM5LiO6LWE5rqQ566h55CG5Zmo5Y+z6ZSu44CM5paw5bu6IOKGkiDlnLrmma/jgI3lkIzkuIDpgJrpgZMnICtcbiAgICAgICAgJ++8iGhhbmRsZXI9c2NlbmXvvIx0ZW1wbGF0ZT1kYjovL2ludGVybmFsL2RlZmF1bHRfZmlsZV9jb250ZW50L3NjZW5lL3NjZW5lLTJkLnNjZW5l77yJ44CCJyArXG4gICAgICAgICfms6jmhI/vvJpjcmVhdGUtYXNzZXQg5LygIG51bGwg5YaF5a655ZyoIDMuOC44IOWunua1i+WIm+W7uueahOaYr+ebruW9leiAjOmdnuWcuuaZr+aWh+S7tu+8jOS4jeimgeeUqOWug+W7uuWcuuaZr+OAgicgK1xuICAgICAgICAn54i255uu5b2V5LiN5a2Y5Zyo5Lya6Ieq5Yqo6YCQ57qn5Yib5bu644CCb3Blbj10cnVlIOaXtuWIm+W7uuWQjiBvcGVuLXNjZW5lIOW5tui9ruivouehruiupOWIh+aNouWujOaIkO+8mycgK1xuICAgICAgICAgICAgJ+W9k+WJjeWcuuaZr+aYr+aXoOagh+mimOacquS/neWtmOWcuuaZr+aXtue8lui+keWZqOS8muW8ueS/neWtmOWvueivneahhu+8jOS6uuW3peWkhOeQhuWQjui9ruivouiHquWKqOe7p+e7re+8jOi2heaXtui/lOWbniBvcGVuZWQ9ZmFsc2Ug5bm257uZ5o+Q56S644CCJyArXG4gICAgICAgICAgICAn6aKE5Yi25L2T57yW6L6R5qih5byP5LiLIG9wZW49dHJ1ZSDkvJrlhYjmiqXplJnmi5Lnu53vvIjliIfmjaLlj6/og73lvLnjgIzmmK/lkKbkv53lrZjjgI3lr7nor53moYbkuJTml6Dms5Xoh6rliqjlpITnkIbvvInvvIznoa7orqTljIXoo7nlnLrmma/lubLlh4Dlj6/kvKAgYXNzdW1lQ2xlYW49dHJ1ZeOAgicsXG4gICAgcGFyYW1zOiB7XG4gICAgICAgIHVybDogJ+aWsOWcuuaZryBkYjovLyDot6/lvoTvvIzlpoIgZGI6Ly9hc3NldHMvc2NlbmVzL2hlbGxvd29ybGQuc2NlbmUnLFxuICAgICAgICB0ZW1wbGF0ZTogXCInMmQn77yI6buY6K6k77yM5ZCrIENhbnZhcytDYW1lcmHvvIkvICdlbXB0eSfvvIjnqbrlnLrmma/vvInvvIzmiJblrozmlbTmqKHmnb/ot6/lvoQgZGI6Ly9pbnRlcm5hbC9kZWZhdWx0X2ZpbGVfY29udGVudC9zY2VuZS94eHguc2NlbmVcIixcbiAgICAgICAgb3BlbjogJ+WIm+W7uuWQjuaYr+WQpueri+WNs+aJk+W8gOivpeWcuuaZr++8jOm7mOiupCBmYWxzZScsXG4gICAgICAgIG92ZXJ3cml0ZTogJ+WQjOWQjeaWh+S7tuW3suWtmOWcqOaXtuaYr+WQpuimhueblu+8jOm7mOiupCBmYWxzZScsXG4gICAgICAgIG9wZW5UaW1lb3V0OiAnb3Blbj10cnVlIOaXtuetieW+heWcuuaZr+WIh+aNouWujOaIkOeahOi2heaXtuavq+enku+8jOm7mOiupCAzMDAwMCcsXG4gICAgICAgIGFzc3VtZUNsZWFuOiAn5b2T5YmN5aSE5LqO6aKE5Yi25L2T57yW6L6R5qih5byP5pe25piv5ZCm6Lez6L+H5a6J5YWo5qOA5p+l57un57ut5omT5byA77yI5LuF6ZmQ56Gu6K6k6aKE5Yi25L2T5peg5pyq5L+d5a2Y5L+u5pS577yJ77yM6buY6K6kIGZhbHNlJyxcbiAgICB9LFxuICAgIHNjaGVtYToge1xuICAgICAgICB0eXBlOiAnb2JqZWN0JyxcbiAgICAgICAgcHJvcGVydGllczoge1xuICAgICAgICAgICAgdXJsOiB7IHR5cGU6ICdzdHJpbmcnLCBkZXNjcmlwdGlvbjogJ+aWsOWcuuaZryBkYjovLyDot6/lvoTvvIzlpoIgZGI6Ly9hc3NldHMvc2NlbmVzL2hlbGxvd29ybGQuc2NlbmUnIH0sXG4gICAgICAgICAgICB0ZW1wbGF0ZTogeyB0eXBlOiAnc3RyaW5nJywgZGVzY3JpcHRpb246IFwiJzJkJ++8iOm7mOiupO+8iS8gJ2VtcHR5J++8jOaIluWujOaVtOaooeadvyBkYjovLyDot6/lvoRcIiB9LFxuICAgICAgICAgICAgb3BlbjogeyB0eXBlOiAnYm9vbGVhbicsIGRlc2NyaXB0aW9uOiAn5Yib5bu65ZCO5piv5ZCm56uL5Y2z5omT5byA77yM6buY6K6kIGZhbHNlJyB9LFxuICAgICAgICAgICAgb3ZlcndyaXRlOiB7IHR5cGU6ICdib29sZWFuJywgZGVzY3JpcHRpb246ICflkIzlkI3mlofku7blt7LlrZjlnKjml7bmmK/lkKbopobnm5bvvIzpu5jorqQgZmFsc2UnIH0sXG4gICAgICAgICAgICBvcGVuVGltZW91dDogeyB0eXBlOiAnbnVtYmVyJywgZGVzY3JpcHRpb246ICfnrYnlvoXlnLrmma/liIfmjaLotoXml7bmr6vnp5LvvIzpu5jorqQgMzAwMDAnIH0sXG4gICAgICAgICAgICBhc3N1bWVDbGVhbjogeyB0eXBlOiAnYm9vbGVhbicsIGRlc2NyaXB0aW9uOiAn6aKE5Yi25L2T57yW6L6R5qih5byP5LiL6Lez6L+H5a6J5YWo5qOA5p+l77yM6buY6K6kIGZhbHNlJyB9LFxuICAgICAgICB9LFxuICAgICAgICByZXF1aXJlZDogWyd1cmwnXSxcbiAgICAgICAgYWRkaXRpb25hbFByb3BlcnRpZXM6IGZhbHNlLFxuICAgIH0sXG4gICAgYXN5bmMgcnVuKHBhcmFtcykge1xuICAgICAgICBjb25zdCB1cmwgPSBwaWNrU3RyaW5nKHBhcmFtcywgJ3VybCcsICcnKS50cmltKCk7XG4gICAgICAgIGlmICghdXJsLnN0YXJ0c1dpdGgoJ2RiOi8vYXNzZXRzLycpKSB0aHJvdyBuZXcgRXJyb3IoYOWcuuaZr+W/hemhu+WIm+W7uuWcqCBkYjovL2Fzc2V0cy8g5LiLOiAke3VybH1gKTtcbiAgICAgICAgaWYgKCF1cmwuZW5kc1dpdGgoJy5zY2VuZScpKSB0aHJvdyBuZXcgRXJyb3IoYOWcuuaZr+i3r+W+hOW/hemhu+S7pSAuc2NlbmUg57uT5bC+OiAke3VybH1gKTtcbiAgICAgICAgY29uc3Qgb3ZlcndyaXRlID0gcGFyYW1zPy5vdmVyd3JpdGUgPT09IHRydWU7XG5cbiAgICAgICAgLy8g6aKE5Yi25L2T57yW6L6R5qih5byP5LiL5YiH5o2i5paH5qGj5Lya5by544CM5piv5ZCm5L+d5a2Y44CN5a+56K+d5qGG5LiU5peg5rOV6Ieq5Yqo5aSE55CG77yIc2F2ZS1zY2VuZSDlr7npooTliLbkvZPmlofmoaPml6DmlYjvvInvvIxcbiAgICAgICAgLy8g5YWI5qOA5rWL5YWI5ouS57ud77yb56Gu6K6k5YyF6KO55Zy65pmv5peg5pyq5L+d5a2Y5L+u5pS55pe25Y+vIGFzc3VtZUNsZWFuPXRydWUg6Lez6L+HXG4gICAgICAgIGxldCBmcm9tUHJlZmFiTW9kZSA9IGZhbHNlO1xuICAgICAgICBpZiAocGFyYW1zPy5vcGVuID09PSB0cnVlKSB7XG4gICAgICAgICAgICBjb25zdCBtb2RlID0gYXdhaXQgZGV0ZWN0UHJlZmFiTW9kZSgpO1xuICAgICAgICAgICAgaWYgKG1vZGUuaW5QcmVmYWJNb2RlKSB7XG4gICAgICAgICAgICAgICAgaWYgKHBhcmFtcz8uYXNzdW1lQ2xlYW4gIT09IHRydWUpIHRocm93IHByZWZhYk1vZGVCbG9ja2VkRXJyb3IobW9kZS5wcmVmYWJOYW1lLCBg5Yib5bu65bm25omT5byA5paw5Zy65pmvICR7dXJsfWApO1xuICAgICAgICAgICAgICAgIC8vIOaWsOWcuuaZr+S4gOWumuS4jeaYr+OAjOW3suWKoOi9vSB1dWlk44CN77yMb3Blbi1zY2VuZSDlj6/ku6XmraPluLjliIfmjaLvvIjop4Egc2NlbmUub3BlbiDlhoXms6jph4rvvInvvIxcbiAgICAgICAgICAgICAgICAvLyDkvYYgcXVlcnktY3VycmVudC1zY2VuZSDlnKjohLHnprvliY3mmK/nm7LnmoTigJTigJTkuIvpnaLnmoTova7or6LlnKjohLHnprvlkI7oh6rnhLbmi7/liLDmraPnoa4gdXVpZFxuICAgICAgICAgICAgICAgIGZyb21QcmVmYWJNb2RlID0gdHJ1ZTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgfVxuXG4gICAgICAgIC8vIOmAkOe6p+ehruS/neeItuebruW9leWtmOWcqO+8iGNyZWF0ZS1hc3NldCDnmoQgc291cmNlIOS8oCBudWxsIOWNs+WIm+W7uuebruW9le+8iVxuICAgICAgICBjb25zdCBmb2xkZXJTZWdtZW50cyA9IHVybC5zbGljZSgnZGI6Ly9hc3NldHMvJy5sZW5ndGgpLnNwbGl0KCcvJykuc2xpY2UoMCwgLTEpO1xuICAgICAgICBsZXQgZm9sZGVyVXJsID0gJ2RiOi8vYXNzZXRzJztcbiAgICAgICAgZm9yIChjb25zdCBzZWdtZW50IG9mIGZvbGRlclNlZ21lbnRzKSB7XG4gICAgICAgICAgICBpZiAoIXNlZ21lbnQpIGNvbnRpbnVlO1xuICAgICAgICAgICAgZm9sZGVyVXJsID0gYCR7Zm9sZGVyVXJsfS8ke3NlZ21lbnR9YDtcbiAgICAgICAgICAgIGNvbnN0IGV4aXN0cyA9IGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoQVNTRVRfREIsICdxdWVyeS1hc3NldC1pbmZvJywgZm9sZGVyVXJsKTtcbiAgICAgICAgICAgIGlmICghZXhpc3RzKSB7XG4gICAgICAgICAgICAgICAgY29uc3QgY3JlYXRlZCA9IGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoQVNTRVRfREIsICdjcmVhdGUtYXNzZXQnLCBmb2xkZXJVcmwsIG51bGwpO1xuICAgICAgICAgICAgICAgIGlmICghY3JlYXRlZCkgdGhyb3cgbmV3IEVycm9yKGDliJvlu7rnm67lvZXlpLHotKU6ICR7Zm9sZGVyVXJsfWApO1xuICAgICAgICAgICAgfVxuICAgICAgICB9XG5cbiAgICAgICAgbGV0IHRlbXBsYXRlID0gcGlja1N0cmluZyhwYXJhbXMsICd0ZW1wbGF0ZScsICcnKS50cmltKCkgfHwgJzJkJztcbiAgICAgICAgaWYgKHRlbXBsYXRlID09PSAnMmQnKSB0ZW1wbGF0ZSA9ICdkYjovL2ludGVybmFsL2RlZmF1bHRfZmlsZV9jb250ZW50L3NjZW5lL3NjZW5lLTJkLnNjZW5lJztcbiAgICAgICAgZWxzZSBpZiAodGVtcGxhdGUgPT09ICdlbXB0eScgfHwgdGVtcGxhdGUgPT09ICczZCcpIHRlbXBsYXRlID0gJ2RiOi8vaW50ZXJuYWwvZGVmYXVsdF9maWxlX2NvbnRlbnQvc2NlbmUvZGVmYXVsdC5zY2VuZSc7XG4gICAgICAgIGNvbnN0IGluZm86IGFueSA9IGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoQVNTRVRfREIsICduZXctYXNzZXQnLCB7XG4gICAgICAgICAgICBoYW5kbGVyOiAnc2NlbmUnLFxuICAgICAgICAgICAgdGFyZ2V0OiB1cmwsXG4gICAgICAgICAgICB0ZW1wbGF0ZSxcbiAgICAgICAgICAgIG92ZXJ3cml0ZSxcbiAgICAgICAgfSk7XG4gICAgICAgIGlmICghaW5mbyB8fCAhaW5mby51dWlkKSB7XG4gICAgICAgICAgICB0aHJvdyBuZXcgRXJyb3IoYG5ldy1hc3NldCDmsqHmnInov5Tlm57otYTmupDkv6Hmga86ICR7dXJsfe+8iOWQjOWQjeaWh+S7tuW3suWtmOWcqO+8n+WPr+S8oCBvdmVyd3JpdGU9dHJ1Ze+8iWApO1xuICAgICAgICB9XG4gICAgICAgIGNvbnN0IHJlc3VsdDogYW55ID0geyB1dWlkOiBpbmZvLnV1aWQsIHVybDogaW5mby51cmwgfHwgdXJsLCBmaWxlOiBpbmZvLmZpbGUgfHwgbnVsbCwgdGVtcGxhdGUgfTtcblxuICAgICAgICBpZiAocGFyYW1zPy5vcGVuID09PSB0cnVlKSB7XG4gICAgICAgICAgICAvLyDkuI3lgZogbG9hZC1lbXB0eS1zY2VuZe+8muWug+S8muS6p+eUn+aXoOagh+mimOWcuuaZr++8jOWvvOiHtOmaj+WQjueahCBvcGVuLXNjZW5lIOW8ueOAjOS/neWtmOW9k+WJjeWcuuaZr+OAjeWvueivneahhlxuICAgICAgICAgICAgY29uc3QgdGltZW91dCA9IHBpY2tOdW1iZXIocGFyYW1zLCAnb3BlblRpbWVvdXQnLCAzMDAwMCkgfHwgMzAwMDA7XG4gICAgICAgICAgICB0cnkge1xuICAgICAgICAgICAgICAgIGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoU0NFTkUsICdvcGVuLXNjZW5lJywgaW5mby51dWlkKTtcbiAgICAgICAgICAgIH0gY2F0Y2ggKGUpIHtcbiAgICAgICAgICAgICAgICAvLyBvcGVuLXNjZW5lIOWPr+iDvemdmem7mOiiq+W/veeVpe+8jOS6pOe7meS4i+mdoueahOi9ruivouWIpOaWrVxuICAgICAgICAgICAgfVxuICAgICAgICAgICAgY29uc3QgZGVhZGxpbmUgPSBEYXRlLm5vdygpICsgdGltZW91dDtcbiAgICAgICAgICAgIGxldCBjdXJyZW50ID0gJyc7XG4gICAgICAgICAgICB3aGlsZSAoRGF0ZS5ub3coKSA8IGRlYWRsaW5lKSB7XG4gICAgICAgICAgICAgICAgYXdhaXQgbmV3IFByb21pc2UoKHJlc29sdmUpID0+IHNldFRpbWVvdXQocmVzb2x2ZSwgMzAwKSk7XG4gICAgICAgICAgICAgICAgdHJ5IHtcbiAgICAgICAgICAgICAgICAgICAgY29uc3Qgc3RhdHVzOiBhbnkgPSBhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KFNDRU5FLCAncXVlcnktY3VycmVudC1zY2VuZScpO1xuICAgICAgICAgICAgICAgICAgICBjdXJyZW50ID0gdHlwZW9mIHN0YXR1cyA9PT0gJ3N0cmluZycgPyBzdGF0dXMgOiAoc3RhdHVzICYmIHN0YXR1cy51dWlkKSB8fCAnJztcbiAgICAgICAgICAgICAgICB9IGNhdGNoIChlKSB7XG4gICAgICAgICAgICAgICAgICAgIGN1cnJlbnQgPSAnJztcbiAgICAgICAgICAgICAgICB9XG4gICAgICAgICAgICAgICAgaWYgKGN1cnJlbnQgPT09IFN0cmluZyhpbmZvLnV1aWQpKSBicmVhaztcbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIHJlc3VsdC5vcGVuZWQgPSBjdXJyZW50ID09PSBTdHJpbmcoaW5mby51dWlkKTtcbiAgICAgICAgICAgIHJlc3VsdC5jdXJyZW50U2NlbmUgPSBjdXJyZW50IHx8IG51bGw7XG4gICAgICAgICAgICBpZiAoZnJvbVByZWZhYk1vZGUpIHJlc3VsdC5mcm9tUHJlZmFiTW9kZSA9IHRydWU7XG4gICAgICAgICAgICBpZiAoIXJlc3VsdC5vcGVuZWQpIHtcbiAgICAgICAgICAgICAgICByZXN1bHQuaGludCA9ICfotoXml7bmnKrliIfmjaLliLDmlrDlnLrmma/vvJrlvZPliY3lnLrmma/mnKrkv53lrZjml7Ygb3Blbi1zY2VuZSDkvJrlvLnkv53lrZjlr7nor53moYbvvIzlnKjnvJbovpHlmajph4zlpITnkIbor6Xlr7nor53moYblkI7lj6/nlKggc2NlbmUub3BlbiDph43or5UnO1xuICAgICAgICAgICAgfVxuICAgICAgICB9XG4gICAgICAgIHJldHVybiByZXN1bHQ7XG4gICAgfSxcbn07XG5cbmNvbnN0IHNjZW5lT3BlbjogT3BlcmF0aW9uRGVmaW5pdGlvbiA9IHtcbiAgICBuYW1lOiAnc2NlbmUub3BlbicsXG4gICAgdGl0bGU6ICfmiZPlvIDlnLrmma8nLFxuICAgIGRlc2NyaXB0aW9uOlxuICAgICAgICAn5oyJIGRiOi8vIOi3r+W+hOaIliB1dWlkIOaJk+W8gOaMh+WumuWcuuaZr++8iOm7mOiupOWFiOS/neWtmOW9k+WJjeWcuuaZr+WGjeWIh+aNou+8jHNhdmVDdXJyZW50PWZhbHNlIOWPr+i3s+i/h+S/neWtmO+8ieOAgicgK1xuICAgICAgICAn6aKE5Yi25L2T57yW6L6R5qih5byP5LiL5Lya5YWI5oql6ZSZ5ouS57ud77yIc2F2ZS1zY2VuZSDlr7npooTliLbkvZPmlofmoaPml6DmlYjjgIHliIfmjaLlj6/og73lvLnjgIzmmK/lkKbkv53lrZjjgI3lr7nor53moYbvvInvvIwnICtcbiAgICAgICAgJ+ehruiupOWMheijueWcuuaZr+W5suWHgOWPr+S8oCBhc3N1bWVDbGVhbj10cnVl77yM5q2k5pe26Lez6L+H5L+d5a2Y5LiOIGxvYWQtZW1wdHktc2NlbmUg55u05o6l5YiH5o2iJyxcbiAgICBwYXJhbXM6IHtcbiAgICAgICAgdXJsOiAn5Zy65pmv6LWE5LqnIGRiOi8vIOi3r+W+hOaIliB1dWlk77yM5aaCIGRiOi8vYXNzZXRzL2xvYmJ5LnNjZW5lJyxcbiAgICAgICAgc2F2ZUN1cnJlbnQ6ICfliIfmjaLliY3mmK/lkKbkv53lrZjlvZPliY3lnLrmma/vvIzpu5jorqQgdHJ1ZScsXG4gICAgICAgIGFzc3VtZUNsZWFuOiAn5b2T5YmN5aSE5LqO6aKE5Yi25L2T57yW6L6R5qih5byP5pe25piv5ZCm6Lez6L+H5a6J5YWo5qOA5p+l57un57ut5YiH5o2i77yI5LuF6ZmQ56Gu6K6k6aKE5Yi25L2T5peg5pyq5L+d5a2Y5L+u5pS577yJ77yM6buY6K6kIGZhbHNlJyxcbiAgICAgICAgdGltZW91dDogJ2Fzc3VtZUNsZWFuIOWIh+aNoui3r+W+hO+8iG9wZW4tYXNzZXQg6YCa6YGT77yJ55qE6L2u6K+i6LaF5pe25q+r56eS77yM6buY6K6kIDMwMDAwJyxcbiAgICB9LFxuICAgIHNjaGVtYToge1xuICAgICAgICB0eXBlOiAnb2JqZWN0JyxcbiAgICAgICAgcHJvcGVydGllczoge1xuICAgICAgICAgICAgdXJsOiB7IHR5cGU6ICdzdHJpbmcnLCBkZXNjcmlwdGlvbjogJ+WcuuaZr+i1hOS6pyBkYjovLyDot6/lvoTmiJYgdXVpZCcgfSxcbiAgICAgICAgICAgIHNhdmVDdXJyZW50OiB7IHR5cGU6ICdib29sZWFuJywgZGVzY3JpcHRpb246ICfpu5jorqQgdHJ1ZScgfSxcbiAgICAgICAgICAgIGFzc3VtZUNsZWFuOiB7IHR5cGU6ICdib29sZWFuJywgZGVzY3JpcHRpb246ICfpooTliLbkvZPnvJbovpHmqKHlvI/kuIvot7Pov4flronlhajmo4Dmn6XvvIzpu5jorqQgZmFsc2UnIH0sXG4gICAgICAgICAgICB0aW1lb3V0OiB7IHR5cGU6ICdpbnRlZ2VyJywgZGVzY3JpcHRpb246ICfpooTliLbkvZPmqKHlvI/liIfmjaLova7or6LotoXml7bmr6vnp5LvvIzpu5jorqQgMzAwMDAnIH0sXG4gICAgICAgIH0sXG4gICAgICAgIHJlcXVpcmVkOiBbJ3VybCddLFxuICAgICAgICBhZGRpdGlvbmFsUHJvcGVydGllczogZmFsc2UsXG4gICAgfSxcbiAgICBhc3luYyBydW4ocGFyYW1zKSB7XG4gICAgICAgIGNvbnN0IHVybCA9IHBpY2tTdHJpbmcocGFyYW1zLCAndXJsJywgJycpLnRyaW0oKTtcbiAgICAgICAgaWYgKCF1cmwpIHRocm93IG5ldyBFcnJvcign5b+F6aG75oyH5a6aIHVybO+8iGRiOi8vIOi3r+W+hOaIliB1dWlk77yJJyk7XG4gICAgICAgIGxldCB1dWlkID0gdXJsO1xuICAgICAgICBpZiAodXJsLnN0YXJ0c1dpdGgoJ2RiOi8vJykpIHtcbiAgICAgICAgICAgIGNvbnN0IGFzc2V0czogYW55W10gPSBhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KEFTU0VUX0RCLCAncXVlcnktYXNzZXRzJywgeyBwYXR0ZXJuOiB1cmwgfSk7XG4gICAgICAgICAgICBjb25zdCBoaXQgPSAoYXNzZXRzIHx8IFtdKS5maW5kKChhOiBhbnkpID0+IGEudXJsID09PSB1cmwpIHx8IChhc3NldHMgfHwgW10pWzBdO1xuICAgICAgICAgICAgaWYgKCFoaXQgfHwgIWhpdC51dWlkKSB0aHJvdyBuZXcgRXJyb3IoYOaJvuS4jeWIsOWcuuaZr+i1hOS6pzogJHt1cmx9YCk7XG4gICAgICAgICAgICB1dWlkID0gU3RyaW5nKGhpdC51dWlkKTtcbiAgICAgICAgfVxuICAgICAgICBjb25zdCBtb2RlID0gYXdhaXQgZGV0ZWN0UHJlZmFiTW9kZSgpO1xuICAgICAgICBjb25zdCBmcm9tUHJlZmFiID0gbW9kZS5pblByZWZhYk1vZGU7XG4gICAgICAgIGlmIChmcm9tUHJlZmFiICYmIHBhcmFtcz8uYXNzdW1lQ2xlYW4gIT09IHRydWUpIHtcbiAgICAgICAgICAgIHRocm93IHByZWZhYk1vZGVCbG9ja2VkRXJyb3IobW9kZS5wcmVmYWJOYW1lLCBg5omT5byA5Zy65pmvICR7dXJsfWApO1xuICAgICAgICB9XG4gICAgICAgIGNvbnN0IHNhdmVDdXJyZW50ID0gcGFyYW1zPy5zYXZlQ3VycmVudCA9PT0gZmFsc2UgPyBmYWxzZSA6IHRydWU7XG4gICAgICAgIGlmIChzYXZlQ3VycmVudCAmJiAhZnJvbVByZWZhYikge1xuICAgICAgICAgICAgdHJ5IHtcbiAgICAgICAgICAgICAgICBhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KFNDRU5FLCAnc2F2ZS1zY2VuZScpO1xuICAgICAgICAgICAgfSBjYXRjaCAoZSkge1xuICAgICAgICAgICAgICAgIC8vIOS/neWtmOWksei0peS4jemYu+aWreWIh+aNolxuICAgICAgICAgICAgfVxuICAgICAgICB9XG4gICAgICAgIGlmIChmcm9tUHJlZmFiKSB7XG4gICAgICAgICAgICAvLyDlrp7mtYvvvIgyMDI2LTEw77yJ77ya6aKE5Yi25L2T5qih5byP5LiLIG9wZW4tc2NlbmUg5a+544CM5bey5Yqg6L2955qE5Zy65pmvIHV1aWTjgI3vvIjog4zlkI7nmoTlnLrmma/pobXnrb7vvInkvJrooqvlv73nlaXvvIxcbiAgICAgICAgICAgIC8vIOWvueacquWKoOi9veeahOWcuuaZr+WPr+S7peato+W4uOWIh+aNou+8m2Nsb3NlLXNjZW5lIOWcqOivpeaooeW8j+S4i+aXoOaViOOAgeS4jeimgeeUqOOAglxuICAgICAgICAgICAgLy8gcXVlcnktY3VycmVudC1zY2VuZSDlnKjor6XmqKHlvI/kuIvmmK/nm7LnmoTvvIjov5Tlm57ljIXoo7nlnLrmma8gdXVpZO+8ie+8jOaJgOS7peWFiOeUqCBkZXRlY3RQcmVmYWJNb2RlIOWIpOaWreaYr+WQpuiEseemu1xuICAgICAgICAgICAgdHJ5IHtcbiAgICAgICAgICAgICAgICBhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KFNDRU5FLCAnb3Blbi1zY2VuZScsIHV1aWQpO1xuICAgICAgICAgICAgfSBjYXRjaCAoZSkge1xuICAgICAgICAgICAgICAgIC8vIOWPr+iDvemdmem7mOiiq+W/veeVpe+8jOS6pOe7mei9ruivouWIpOaWrVxuICAgICAgICAgICAgfVxuICAgICAgICAgICAgY29uc3QgZGVhZGxpbmUgPSBEYXRlLm5vdygpICsgKHBpY2tOdW1iZXIocGFyYW1zLCAndGltZW91dCcsIDMwMDAwKSB8fCAzMDAwMCk7XG4gICAgICAgICAgICBsZXQgZXhpdGVkID0gZmFsc2U7XG4gICAgICAgICAgICB3aGlsZSAoRGF0ZS5ub3coKSA8IGRlYWRsaW5lKSB7XG4gICAgICAgICAgICAgICAgYXdhaXQgbmV3IFByb21pc2UoKHJlc29sdmUpID0+IHNldFRpbWVvdXQocmVzb2x2ZSwgMzAwKSk7XG4gICAgICAgICAgICAgICAgY29uc3Qgbm93ID0gYXdhaXQgZGV0ZWN0UHJlZmFiTW9kZSgpO1xuICAgICAgICAgICAgICAgIGlmICghbm93LmluUHJlZmFiTW9kZSkge1xuICAgICAgICAgICAgICAgICAgICBleGl0ZWQgPSB0cnVlO1xuICAgICAgICAgICAgICAgICAgICBicmVhaztcbiAgICAgICAgICAgICAgICB9XG4gICAgICAgICAgICB9XG4gICAgICAgICAgICBpZiAoIWV4aXRlZCkge1xuICAgICAgICAgICAgICAgIHJldHVybiB7XG4gICAgICAgICAgICAgICAgICAgIG9wZW5lZDogZmFsc2UsXG4gICAgICAgICAgICAgICAgICAgIHNjZW5lVXVpZDogdXVpZCxcbiAgICAgICAgICAgICAgICAgICAgZnJvbVByZWZhYk1vZGU6IHRydWUsXG4gICAgICAgICAgICAgICAgICAgIGhpbnQ6ICdvcGVuLXNjZW5lIOacqueUn+aViO+8muebruagh+WcuuaZr+WPr+iDveato+aYr+mihOWItuS9k+iDjOWQjueahOWcuuaZr+mhteetvu+8iOW3suWKoOi9veeahCB1dWlkIOS8muiiq+W/veeVpe+8ieOAguWFiOmaj+S+v+aJk+W8gOWPpuS4gOS4quacquWKoOi9veeahOWcuuaZr+iEseemu+mihOWItuS9k+aooeW8j++8jOWGjeWIh+Wbnuebruagh+WcuuaZrycsXG4gICAgICAgICAgICAgICAgfTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIGxldCBjdXJyZW50ID0gJyc7XG4gICAgICAgICAgICBjb25zdCBjb25maXJtRGVhZGxpbmUgPSBEYXRlLm5vdygpICsgMTAwMDA7XG4gICAgICAgICAgICB3aGlsZSAoRGF0ZS5ub3coKSA8IGNvbmZpcm1EZWFkbGluZSkge1xuICAgICAgICAgICAgICAgIHRyeSB7XG4gICAgICAgICAgICAgICAgICAgIGNvbnN0IHN0OiBhbnkgPSBhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KFNDRU5FLCAncXVlcnktY3VycmVudC1zY2VuZScpO1xuICAgICAgICAgICAgICAgICAgICBjdXJyZW50ID0gdHlwZW9mIHN0ID09PSAnc3RyaW5nJyA/IHN0IDogKHN0ICYmIHN0LnV1aWQpIHx8ICcnO1xuICAgICAgICAgICAgICAgIH0gY2F0Y2ggKGUpIHtcbiAgICAgICAgICAgICAgICAgICAgY3VycmVudCA9ICcnO1xuICAgICAgICAgICAgICAgIH1cbiAgICAgICAgICAgICAgICBpZiAoY3VycmVudCA9PT0gdXVpZCkgYnJlYWs7XG4gICAgICAgICAgICAgICAgYXdhaXQgbmV3IFByb21pc2UoKHJlc29sdmUpID0+IHNldFRpbWVvdXQocmVzb2x2ZSwgMzAwKSk7XG4gICAgICAgICAgICB9XG4gICAgICAgICAgICBjb25zdCByZXN1bHQ6IGFueSA9IHsgb3BlbmVkOiBjdXJyZW50ID09PSB1dWlkLCBzY2VuZVV1aWQ6IHV1aWQsIGZyb21QcmVmYWJNb2RlOiB0cnVlLCBjdXJyZW50U2NlbmU6IGN1cnJlbnQgfHwgbnVsbCB9O1xuICAgICAgICAgICAgaWYgKCFyZXN1bHQub3BlbmVkKSB7XG4gICAgICAgICAgICAgICAgcmVzdWx0LmhpbnQgPSAn5bey6ISx56a76aKE5Yi25L2T5qih5byP77yM5L2G55uu5qCH5Zy65pmv5YiH5o2i5pyq56Gu6K6k77yI5Y+v6YeN6K+VIHNjZW5lLm9wZW7vvIknO1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgcmV0dXJuIHJlc3VsdDtcbiAgICAgICAgfVxuICAgICAgICAvLyBvcGVuLXNjZW5lIOWPr+iDveWkjeeUqOWGheWtmOmHjOeahOiEj+WcuuaZr++8iOWvueW3suWKoOi9vSB1dWlkIOS8muiiq+W/veeVpe+8ie+8muWFiOWIh+epuuWcuuaZr+W8uuWItuW5suWHgOmHjei9vVxuICAgICAgICBhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KFNDRU5FLCAnbG9hZC1lbXB0eS1zY2VuZScpO1xuICAgICAgICBjb25zdCBvcGVuZWQgPSBhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KFNDRU5FLCAnb3Blbi1zY2VuZScsIHV1aWQpO1xuICAgICAgICByZXR1cm4geyBvcGVuZWQsIHNjZW5lVXVpZDogdXVpZCB9O1xuICAgIH0sXG59O1xuXG5jb25zdCBzY2VuZUNsb3NlOiBPcGVyYXRpb25EZWZpbml0aW9uID0ge1xuICAgIG5hbWU6ICdzY2VuZS5jbG9zZScsXG4gICAgdGl0bGU6ICflhbPpl63lvZPliY3lnLrmma8nLFxuICAgIGRlc2NyaXB0aW9uOlxuICAgICAgICAn5YWz6Zet5b2T5YmN5Zy65pmv5paH5qGj77yIc2NlbmUvY2xvc2Utc2NlbmXvvInjgILmoLjlv4PnlKjpgJTvvJrlpJbpg6jnm7TmlLnov4cgLnNjZW5lIOaWh+S7tuWQjuW8uuWItumHjeW8gOKAlOKAlCcgK1xuICAgICAgICAn5Zy65pmv5paH5qGj5YiH6LWw5ZCO5LuN6am755WZ5YaF5a2Y77yI6aG1562+57yT5a2Y77yJ77yMc2NlbmUub3BlbiDlr7nlt7LliqDovb3mlofmoaPlj6rkvJrmv4DmtLvkuI3kvJrph43mlrDop6PmnpDmlofku7bvvIwnICtcbiAgICAgICAgJ+aJgOS7peOAjOa/gOa0u+ebruagh+WcuuaZryDihpIgc2NlbmUuY2xvc2Ug6amx6YCQIOKGkiDmlLnmlofku7Yg4oaSIGFzc2V0LmltcG9ydCDliLfmlrAg4oaSIHNjZW5lLm9wZW7jgI3miY3og73orqnlpJbpg6jkv67mlLnnlJ/mlYjjgIInICtcbiAgICAgICAgJ+acieacquS/neWtmOaUueWKqOaXtuWFs+mXreS8muW8ueOAjOaYr+WQpuS/neWtmOOAjeWvueivneahhuS4lOaXoOazleiHquWKqOWkhOeQhu+8jOacrOaTjeS9nOWFiOafpSBxdWVyeS1kaXJ0ee+8jOiEj+WImeebtOaOpeaLkue7nScgK1xuICAgICAgICAn77yI5YWIIHNjZW5lLnNhdmXvvIzmiJbnoa7orqTlj6/kuKLlvIPml7bkvKAgZm9yY2U9dHJ1Ze+8ieOAgumihOWItuS9k+e8lui+keaooeW8j+S4iyBjbG9zZS1zY2VuZSDml6DmlYjvvIznm7TmjqXmi5Lnu53jgIInLFxuICAgIHBhcmFtczoge1xuICAgICAgICBmb3JjZTogJ+acieacquS/neWtmOaUueWKqOaXtuaYr+WQpuS7jeWwneivleWFs+mXre+8iOWPr+iDveW8ueS/neWtmOWvueivneahhumYu+Whnu+8ie+8jOm7mOiupCBmYWxzZScsXG4gICAgfSxcbiAgICBzY2hlbWE6IHtcbiAgICAgICAgdHlwZTogJ29iamVjdCcsXG4gICAgICAgIHByb3BlcnRpZXM6IHtcbiAgICAgICAgICAgIGZvcmNlOiB7IHR5cGU6ICdib29sZWFuJywgZGVzY3JpcHRpb246ICfpu5jorqQgZmFsc2UnIH0sXG4gICAgICAgIH0sXG4gICAgICAgIGFkZGl0aW9uYWxQcm9wZXJ0aWVzOiBmYWxzZSxcbiAgICB9LFxuICAgIGFzeW5jIHJ1bihwYXJhbXMpIHtcbiAgICAgICAgY29uc3QgbW9kZSA9IGF3YWl0IGRldGVjdFByZWZhYk1vZGUoKTtcbiAgICAgICAgaWYgKG1vZGUuaW5QcmVmYWJNb2RlKSB0aHJvdyBwcmVmYWJNb2RlQmxvY2tlZEVycm9yKG1vZGUucHJlZmFiTmFtZSwgJ+WFs+mXreWcuuaZr+aWh+ahoycpO1xuICAgICAgICBsZXQgZGlydHkgPSBmYWxzZTtcbiAgICAgICAgdHJ5IHtcbiAgICAgICAgICAgIGRpcnR5ID0gZHVtcFZhbHVlPGJvb2xlYW4+KGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoU0NFTkUsICdxdWVyeS1kaXJ0eScpLCBmYWxzZSkgPT09IHRydWU7XG4gICAgICAgIH0gY2F0Y2ggKGUpIHtcbiAgICAgICAgICAgIC8vIHF1ZXJ5LWRpcnR5IOS4jeWPr+eUqOaXtuaMieS4jeiEj+WkhOeQhu+8iGNsb3NlLXNjZW5lIOiHqui6q+WvueiEj+WcuuaZr+eahOihjOS4uuS6pOeUsee8lui+keWZqO+8iVxuICAgICAgICB9XG4gICAgICAgIGlmIChkaXJ0eSAmJiBwYXJhbXM/LmZvcmNlICE9PSB0cnVlKSB7XG4gICAgICAgICAgICB0aHJvdyBuZXcgRXJyb3IoJ+W9k+WJjeWcuuaZr+acieacquS/neWtmOaUueWKqO+8jOWFs+mXreS8muW8ueOAjOaYr+WQpuS/neWtmOOAjeWvueivneahhuOAguivt+WFiCBzY2VuZS5zYXZl77yb56Gu6K6k5Y+v5Lii5byD5pe25LygIGZvcmNlPXRydWXjgIInKTtcbiAgICAgICAgfVxuICAgICAgICBjb25zdCBjbG9zZWQgPSBkdW1wVmFsdWU8Ym9vbGVhbj4oYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChTQ0VORSwgJ2Nsb3NlLXNjZW5lJyksIGZhbHNlKTtcbiAgICAgICAgbGV0IGN1cnJlbnQgPSAnJztcbiAgICAgICAgdHJ5IHtcbiAgICAgICAgICAgIGN1cnJlbnQgPSBkdW1wVmFsdWU8c3RyaW5nPihhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KFNDRU5FLCAncXVlcnktY3VycmVudC1zY2VuZScpLCAnJykgfHwgJyc7XG4gICAgICAgIH0gY2F0Y2ggKGUpIHtcbiAgICAgICAgICAgIC8vIOWFs+mXreWQjuWPr+iDveayoeaciea0u+WKqOaWh+aho++8jHF1ZXJ5IOWksei0peWxnuato+W4uFxuICAgICAgICB9XG4gICAgICAgIHJldHVybiB7IGNsb3NlZCwgY3VycmVudFNjZW5lOiBjdXJyZW50IHx8IG51bGwgfTtcbiAgICB9LFxufTtcblxuY29uc3QgcHJvamVjdFNldERlc2lnblJlc29sdXRpb246IE9wZXJhdGlvbkRlZmluaXRpb24gPSB7XG4gICAgbmFtZTogJ3Byb2plY3Quc2V0RGVzaWduUmVzb2x1dGlvbicsXG4gICAgdGl0bGU6ICforr7nva7pobnnm67orr7orqHliIbovqjnjocnLFxuICAgIGRlc2NyaXB0aW9uOlxuICAgICAgICAn6K6+572u6aG555uu6K6+6K6h5YiG6L6o546H77yI562J5Lu35LqOIOmhueebruiuvue9ruKGkumhueebriDpnaLmnb/vvJpFZGl0b3IuUHJvZmlsZS5zZXRQcm9qZWN0IOaMgeS5heWMluWIsCBzZXR0aW5ncy92Mi9wYWNrYWdlcy9wcm9qZWN0Lmpzb27vvIwnICtcbiAgICAgICAgJ+WGjeWPkSBwcm9qZWN0L2NoYW5nZS1kZXNpZ24tcmVzb2x1dGlvbu+8jHNjZW5lIOaJqeWxleebkeWQrOivpeW5v+aSreWIt+aWsOeUu+W4g++8ieOAgicgK1xuICAgICAgICAnd2lkdGgvaGVpZ2h0IOW/heWhq++8iDF+ODE5MiDmlbTmlbDvvInvvIxmaXRXaWR0aC9maXRIZWlnaHQg57y655yB5rK/55So5b2T5YmN5YC877yb6L+U5Zue5Zue6K+75YC85LiO6JC955uY5qCh6aqM57uT5p6c44CCJyxcbiAgICBwYXJhbXM6IHtcbiAgICAgICAgd2lkdGg6ICforr7orqHliIbovqjnjoflrr3vvIzlpoIgNzIwJyxcbiAgICAgICAgaGVpZ2h0OiAn6K6+6K6h5YiG6L6o546H6auY77yM5aaCIDEyODAnLFxuICAgICAgICBmaXRXaWR0aDogJ+WPr+mAieOAguaYr+WQpumAgumFjeWuveW6pu+8jOe8uuecgeayv+eUqOW9k+WJjeWAvCcsXG4gICAgICAgIGZpdEhlaWdodDogJ+WPr+mAieOAguaYr+WQpumAgumFjemrmOW6pu+8jOe8uuecgeayv+eUqOW9k+WJjeWAvCcsXG4gICAgfSxcbiAgICBzY2hlbWE6IHtcbiAgICAgICAgdHlwZTogJ29iamVjdCcsXG4gICAgICAgIHByb3BlcnRpZXM6IHtcbiAgICAgICAgICAgIHdpZHRoOiB7IHR5cGU6ICdpbnRlZ2VyJywgbWluaW11bTogMSwgbWF4aW11bTogODE5MiwgZGVzY3JpcHRpb246ICforr7orqHliIbovqjnjoflrr3vvIzlpoIgNzIwJyB9LFxuICAgICAgICAgICAgaGVpZ2h0OiB7IHR5cGU6ICdpbnRlZ2VyJywgbWluaW11bTogMSwgbWF4aW11bTogODE5MiwgZGVzY3JpcHRpb246ICforr7orqHliIbovqjnjofpq5jvvIzlpoIgMTI4MCcgfSxcbiAgICAgICAgICAgIGZpdFdpZHRoOiB7IHR5cGU6ICdib29sZWFuJywgZGVzY3JpcHRpb246ICflj6/pgInjgILmmK/lkKbpgILphY3lrr3luqbvvIznvLrnnIHmsr/nlKjlvZPliY3lgLwnIH0sXG4gICAgICAgICAgICBmaXRIZWlnaHQ6IHsgdHlwZTogJ2Jvb2xlYW4nLCBkZXNjcmlwdGlvbjogJ+WPr+mAieOAguaYr+WQpumAgumFjemrmOW6pu+8jOe8uuecgeayv+eUqOW9k+WJjeWAvCcgfSxcbiAgICAgICAgfSxcbiAgICAgICAgcmVxdWlyZWQ6IFsnd2lkdGgnLCAnaGVpZ2h0J10sXG4gICAgICAgIGFkZGl0aW9uYWxQcm9wZXJ0aWVzOiBmYWxzZSxcbiAgICB9LFxuICAgIGFzeW5jIHJ1bihwYXJhbXMpIHtcbiAgICAgICAgY29uc3Qgd2lkdGggPSBNYXRoLnJvdW5kKHBpY2tOdW1iZXIocGFyYW1zLCAnd2lkdGgnLCAwKSk7XG4gICAgICAgIGNvbnN0IGhlaWdodCA9IE1hdGgucm91bmQocGlja051bWJlcihwYXJhbXMsICdoZWlnaHQnLCAwKSk7XG4gICAgICAgIGlmICghKHdpZHRoID49IDEgJiYgd2lkdGggPD0gODE5MikgfHwgIShoZWlnaHQgPj0gMSAmJiBoZWlnaHQgPD0gODE5MikpIHtcbiAgICAgICAgICAgIHRocm93IG5ldyBFcnJvcihgd2lkdGgvaGVpZ2h0IOW/hemhu+aYryAxfjgxOTIg55qE5pW05pWw77yM5pS25YiwOiAke0pTT04uc3RyaW5naWZ5KHBhcmFtcz8ud2lkdGgpfSB4ICR7SlNPTi5zdHJpbmdpZnkocGFyYW1zPy5oZWlnaHQpfWApO1xuICAgICAgICB9XG5cbiAgICAgICAgLy8g5b2T5YmN5YC877ya5a6Y5pa5IHF1ZXJ5LWRlc2lnbi1yZXNvbHV0aW9uIOa2iOaBr+S8mOWFiO+8jOWPluS4jeWIsOmAgOWbniBQcm9maWxlXG4gICAgICAgIGxldCBjdXJyZW50OiBhbnkgPSBudWxsO1xuICAgICAgICB0cnkge1xuICAgICAgICAgICAgY3VycmVudCA9IGF3YWl0IChFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0IGFzIGFueSkoJ3Byb2plY3QnLCAncXVlcnktZGVzaWduLXJlc29sdXRpb24nKTtcbiAgICAgICAgfSBjYXRjaCAoZSkge1xuICAgICAgICAgICAgY3VycmVudCA9IG51bGw7XG4gICAgICAgIH1cbiAgICAgICAgaWYgKCFjdXJyZW50IHx8IHR5cGVvZiBjdXJyZW50ICE9PSAnb2JqZWN0Jykge1xuICAgICAgICAgICAgY3VycmVudCA9IGF3YWl0IEVkaXRvci5Qcm9maWxlLmdldFByb2plY3QoJ3Byb2plY3QnLCAnZ2VuZXJhbC5kZXNpZ25SZXNvbHV0aW9uJyk7XG4gICAgICAgIH1cbiAgICAgICAgY29uc3QgYmVmb3JlID0ge1xuICAgICAgICAgICAgd2lkdGg6IE1hdGgucm91bmQoTnVtYmVyKGN1cnJlbnQ/LndpZHRoKSkgfHwgMCxcbiAgICAgICAgICAgIGhlaWdodDogTWF0aC5yb3VuZChOdW1iZXIoY3VycmVudD8uaGVpZ2h0KSkgfHwgMCxcbiAgICAgICAgICAgIGZpdFdpZHRoOiBjdXJyZW50Py5maXRXaWR0aCA9PT0gdHJ1ZSxcbiAgICAgICAgICAgIGZpdEhlaWdodDogY3VycmVudD8uZml0SGVpZ2h0ID09PSB0cnVlLFxuICAgICAgICB9O1xuXG4gICAgICAgIGNvbnN0IHJlc29sdXRpb24gPSB7XG4gICAgICAgICAgICB3aWR0aCxcbiAgICAgICAgICAgIGhlaWdodCxcbiAgICAgICAgICAgIGZpdFdpZHRoOiB0eXBlb2YgcGFyYW1zPy5maXRXaWR0aCA9PT0gJ2Jvb2xlYW4nID8gcGFyYW1zLmZpdFdpZHRoIDogYmVmb3JlLmZpdFdpZHRoLFxuICAgICAgICAgICAgZml0SGVpZ2h0OiB0eXBlb2YgcGFyYW1zPy5maXRIZWlnaHQgPT09ICdib29sZWFuJyA/IHBhcmFtcy5maXRIZWlnaHQgOiBiZWZvcmUuZml0SGVpZ2h0LFxuICAgICAgICB9O1xuXG4gICAgICAgIC8vIOaMgeS5heWMlu+8iHNldHRpbmdzL3YyL3BhY2thZ2VzL3Byb2plY3QuanNvbu+8ie+8jOWumOaWuSBQcm9maWxlIEFQSVxuICAgICAgICBhd2FpdCBFZGl0b3IuUHJvZmlsZS5zZXRQcm9qZWN0KCdwcm9qZWN0JywgJ2dlbmVyYWwuZGVzaWduUmVzb2x1dGlvbicsIHJlc29sdXRpb24pO1xuICAgICAgICAvLyDlupTnlKjvvJrkuI7orr7nva7pnaLmnb/lkIzkuIDmnaHmtojmga/vvIxzY2VuZSDmianlsZXnm5HlkKzlkI7liLfmlrDnlLvluINcbiAgICAgICAgYXdhaXQgKEVkaXRvci5NZXNzYWdlLnJlcXVlc3QgYXMgYW55KSgncHJvamVjdCcsICdjaGFuZ2UtZGVzaWduLXJlc29sdXRpb24nLCByZXNvbHV0aW9uKTtcblxuICAgICAgICAvLyDlm57or7vpqozor4FcbiAgICAgICAgbGV0IHF1ZXJpZWQ6IGFueSA9IG51bGw7XG4gICAgICAgIHRyeSB7XG4gICAgICAgICAgICBxdWVyaWVkID0gYXdhaXQgKEVkaXRvci5NZXNzYWdlLnJlcXVlc3QgYXMgYW55KSgncHJvamVjdCcsICdxdWVyeS1kZXNpZ24tcmVzb2x1dGlvbicpO1xuICAgICAgICB9IGNhdGNoIChlKSB7XG4gICAgICAgICAgICBxdWVyaWVkID0gbnVsbDtcbiAgICAgICAgfVxuICAgICAgICAvLyDokL3nm5jmoKHpqozvvIhQcm9maWxlIOW8guatpeWGmeebmO+8jOeojeetieWGjeivu++8jGJlc3QgZWZmb3J077yJXG4gICAgICAgIGF3YWl0IHNsZWVwKDUwMCk7XG4gICAgICAgIGxldCBmaWxlOiBhbnkgPSBudWxsO1xuICAgICAgICB0cnkge1xuICAgICAgICAgICAgY29uc3QgcmF3ID0gSlNPTi5wYXJzZShhd2FpdCByZWFkRmlsZShqb2luKHByb2plY3RSb290KCksICdzZXR0aW5ncycsICd2MicsICdwYWNrYWdlcycsICdwcm9qZWN0Lmpzb24nKSwgJ3V0ZjgnKSk7XG4gICAgICAgICAgICBmaWxlID0gcmF3Py5nZW5lcmFsPy5kZXNpZ25SZXNvbHV0aW9uID8/IG51bGw7XG4gICAgICAgIH0gY2F0Y2ggKGUpIHtcbiAgICAgICAgICAgIGZpbGUgPSBudWxsO1xuICAgICAgICB9XG4gICAgICAgIGNvbnN0IHBlcnNpc3RlZCA9ICEhKFxuICAgICAgICAgICAgZmlsZSAmJlxuICAgICAgICAgICAgTnVtYmVyKGZpbGUud2lkdGgpID09PSB3aWR0aCAmJlxuICAgICAgICAgICAgTnVtYmVyKGZpbGUuaGVpZ2h0KSA9PT0gaGVpZ2h0ICYmXG4gICAgICAgICAgICBmaWxlLmZpdFdpZHRoID09PSByZXNvbHV0aW9uLmZpdFdpZHRoICYmXG4gICAgICAgICAgICBmaWxlLmZpdEhlaWdodCA9PT0gcmVzb2x1dGlvbi5maXRIZWlnaHRcbiAgICAgICAgKTtcbiAgICAgICAgcmV0dXJuIHsgYmVmb3JlLCBhcHBsaWVkOiByZXNvbHV0aW9uLCBxdWVyaWVkLCBmaWxlLCBwZXJzaXN0ZWQgfTtcbiAgICB9LFxufTtcblxuY29uc3Qgbm9kZUNyZWF0ZUNvbXBvbmVudE1zZzogT3BlcmF0aW9uRGVmaW5pdGlvbiA9IHtcbiAgICBuYW1lOiAnbm9kZS5jcmVhdGVDb21wb25lbnRNc2cnLFxuICAgIHRpdGxlOiAn5oyC6L2957uE5Lu277yI5raI5oGv6YCa6YGT55u06YCa77yJJyxcbiAgICBkZXNjcmlwdGlvbjogJ+ebtOaOpei1sCBzY2VuZS9jcmVhdGUtY29tcG9uZW50IOa2iOaBr+aMgue7hOS7tu+8jOaUr+aMgeiHquWumuS5ieiEmuacrCBjaWTvvIjkuI3ov5vlvJXmk47pgJrpgZPvvIknLFxuICAgIHBhcmFtczoge1xuICAgICAgICBub2RlOiAn6IqC54K5IHV1aWQnLFxuICAgICAgICBjb21wb25lbnQ6ICfnu4Tku7YgY2lkIOaIluexu+WQje+8iOWPr+S7peaYr+eUqOaIt+iEmuacrCBjaWTvvIknLFxuICAgIH0sXG4gICAgc2NoZW1hOiB7XG4gICAgICAgIHR5cGU6ICdvYmplY3QnLFxuICAgICAgICBwcm9wZXJ0aWVzOiB7XG4gICAgICAgICAgICBub2RlOiB7IHR5cGU6ICdzdHJpbmcnLCBkZXNjcmlwdGlvbjogJ+iKgueCuSB1dWlkJyB9LFxuICAgICAgICAgICAgY29tcG9uZW50OiB7IHR5cGU6ICdzdHJpbmcnLCBkZXNjcmlwdGlvbjogJ+e7hOS7tiBjaWQg5oiW57G75ZCNJyB9LFxuICAgICAgICB9LFxuICAgICAgICByZXF1aXJlZDogWydub2RlJywgJ2NvbXBvbmVudCddLFxuICAgICAgICBhZGRpdGlvbmFsUHJvcGVydGllczogZmFsc2UsXG4gICAgfSxcbiAgICBhc3luYyBydW4ocGFyYW1zKSB7XG4gICAgICAgIGNvbnN0IG5vZGUgPSBwaWNrU3RyaW5nKHBhcmFtcywgJ25vZGUnLCAnJykudHJpbSgpO1xuICAgICAgICBjb25zdCBjb21wb25lbnQgPSBwaWNrU3RyaW5nKHBhcmFtcywgJ2NvbXBvbmVudCcsICcnKS50cmltKCk7XG4gICAgICAgIGlmICghbm9kZSB8fCAhY29tcG9uZW50KSB0aHJvdyBuZXcgRXJyb3IoJ+mcgOimgSBub2RlIOS4jiBjb21wb25lbnQnKTtcbiAgICAgICAgLy8g5bmC562J77ya5bey5pyJ5ZCM57G75Z6L57uE5Lu255u05o6l6L+U5Zue77yM5LiN6YeN5aSN6Kem5Y+RIGNyZWF0ZS1jb21wb25lbnTvvIjlkKbliJnnvJbovpHlmajkvJrmiZPljbDorablkYrvvIlcbiAgICAgICAgY29uc3QgY29tcHNCZWZvcmUgPSBhd2FpdCBxdWVyeU5vZGVDb21wb25lbnRzKG5vZGUpO1xuICAgICAgICBjb25zdCBjYW5kaWRhdGVzID0gYXdhaXQgcmVzb2x2ZUNvbXBvbmVudENhbmRpZGF0ZXMoY29tcG9uZW50KTtcbiAgICAgICAgY29uc3QgZXhpc3RpbmcgPSBtYXRjaEV4aXN0aW5nQ29tcG9uZW50KGNvbXBzQmVmb3JlLCBjYW5kaWRhdGVzKTtcbiAgICAgICAgaWYgKGV4aXN0aW5nKSB7XG4gICAgICAgICAgICByZXR1cm4ge1xuICAgICAgICAgICAgICAgIG5vZGUsXG4gICAgICAgICAgICAgICAgY29tcG9uZW50LFxuICAgICAgICAgICAgICAgIGFscmVhZHlFeGlzdHM6IHRydWUsXG4gICAgICAgICAgICAgICAgZXhpc3Rpbmc6IHsgdXVpZDogZXhpc3RpbmcudXVpZCwgdHlwZTogZXhpc3RpbmcudHlwZSwgbmFtZTogZXhpc3RpbmcubmFtZSB9LFxuICAgICAgICAgICAgICAgIGNvbXBvbmVudHM6IGNvbXBzQmVmb3JlLFxuICAgICAgICAgICAgfTtcbiAgICAgICAgfVxuICAgICAgICBhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KFNDRU5FLCAnY3JlYXRlLWNvbXBvbmVudCcsIHsgdXVpZDogbm9kZSwgY29tcG9uZW50IH0pO1xuICAgICAgICBjb25zdCBjb21wczogYW55W10gPSBhd2FpdCBxdWVyeU5vZGVDb21wb25lbnRzKG5vZGUpO1xuICAgICAgICByZXR1cm4geyBub2RlLCBjb21wb25lbnQsIGNvbXBvbmVudHM6IGNvbXBzIH07XG4gICAgfSxcbn07XG5cbi8vIC0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0g6YCa55So5om56YePXG5cbi8qKlxuICog5oqK5Y+C5pWw6YeM55qEIFwiJDxpPi48YS5iLmM+XCIg5qih5p2/5pu/5o2i5oiQ56ysIGkg6aG55omn6KGM57uT5p6c6YeM55qE5a+55bqU5YC877yI5pSv5oyB5a+56LGhL+aVsOe7hOWGheW1jOWll++8ieOAglxuICog5Lik56eN6Lev5b6E5YaZ5rOV562J5Lu377yaXG4gKiAgIFwiJDAuZGF0YS51dWlkXCIg4oCU4oCUIOS7jiByZXN1bHRzW2ldIOi1t+WGmeWFqO+8iOS4juaWh+aho+ekuuS+i+OAgee7k+aenCBKU09OIOeahOWtl+mdoue7k+aehOS4gOiHtO+8ie+8m1xuICogICBcIiQwLnV1aWRcIiAgICAgIOKAlOKAlCDnm7jlr7kgcmVzdWx0c1tpXS5kYXRhIOeahOefreWGmeazleOAglxuICog6Lev5b6E5q615pSv5oyB5pWw57uE5LiL5qCH77yI5aaCIFwiJDAubm9kZXNbMV0udXVpZFwi77yM5a+55bqUIG5vZGUuY3JlYXRlIOi/lOWbnueahOe7k+aehOWMluWtkOagke+8ieOAglxuICovXG5mdW5jdGlvbiByZXNvbHZlUmVzdWx0UmVmcyh2YWx1ZTogYW55LCByZXN1bHRzOiBCYXRjaEl0ZW1SZXN1bHRbXSk6IGFueSB7XG4gICAgaWYgKHR5cGVvZiB2YWx1ZSA9PT0gJ3N0cmluZycpIHtcbiAgICAgICAgaWYgKCEvXlxcJFxcZCsoPzokfCg/OlxcLnxcXFspXFxTKiQpLy50ZXN0KHZhbHVlKSkgcmV0dXJuIHZhbHVlO1xuICAgICAgICBjb25zdCByZWYgPSAvXlxcJChcXGQrKSgoPzpcXC5cXHcrfFxcW1xcZCtcXF0pKikkLy5leGVjKHZhbHVlKTtcbiAgICAgICAgaWYgKCFyZWYpIHRocm93IG5ldyBFcnJvcihg5peg5pWI55qE5om55aSE55CG5byV55So77yaJHt2YWx1ZX1gKTtcbiAgICAgICAgY29uc3QgaXRlbSA9IHJlc3VsdHNbTnVtYmVyKHJlZlsxXSldO1xuICAgICAgICBpZiAoIWl0ZW0gfHwgIWl0ZW0ub2spIHRocm93IG5ldyBFcnJvcihg5byV55SoICR7dmFsdWV9IOWksei0pe+8muesrCAke3JlZlsxXX0g6aG55bCa5pyq5oiQ5Yqf5omn6KGMYCk7XG4gICAgICAgIGNvbnN0IGtleXMgPSByZWZbMl0ubWF0Y2goL1xcdysvZykgfHwgW107XG4gICAgICAgIGlmIChrZXlzWzBdID09PSAnZGF0YScpIGtleXMuc2hpZnQoKTtcbiAgICAgICAgbGV0IGN1cnJlbnQgPSBpdGVtLmRhdGE7XG4gICAgICAgIGZvciAoY29uc3Qga2V5IG9mIGtleXMpIHtcbiAgICAgICAgICAgIGlmIChjdXJyZW50ID09PSBudWxsIHx8IHR5cGVvZiBjdXJyZW50ICE9PSAnb2JqZWN0JyB8fCAhT2JqZWN0LnByb3RvdHlwZS5oYXNPd25Qcm9wZXJ0eS5jYWxsKGN1cnJlbnQsIGtleSkpIHtcbiAgICAgICAgICAgICAgICB0aHJvdyBuZXcgRXJyb3IoYOW8leeUqCAke3ZhbHVlfSDlpLHotKXvvJrnu5Pmnpzot6/lvoTkuI3lrZjlnKjvvIgke2tleX3vvIlgKTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIGN1cnJlbnQgPSBjdXJyZW50W2tleV07XG4gICAgICAgIH1cbiAgICAgICAgaWYgKGN1cnJlbnQgPT09IHVuZGVmaW5lZCkgdGhyb3cgbmV3IEVycm9yKGDlvJXnlKggJHt2YWx1ZX0g5aSx6LSl77ya57uT5p6c5rKh5pyJ5YC8YCk7XG4gICAgICAgIHJldHVybiBjdXJyZW50O1xuICAgIH1cbiAgICBpZiAoQXJyYXkuaXNBcnJheSh2YWx1ZSkpIHJldHVybiB2YWx1ZS5tYXAoKHYpID0+IHJlc29sdmVSZXN1bHRSZWZzKHYsIHJlc3VsdHMpKTtcbiAgICBpZiAodmFsdWUgJiYgdHlwZW9mIHZhbHVlID09PSAnb2JqZWN0Jykge1xuICAgICAgICBjb25zdCBvdXQ6IHsgW2tleTogc3RyaW5nXTogYW55IH0gPSBPYmplY3QuY3JlYXRlKG51bGwpO1xuICAgICAgICBmb3IgKGNvbnN0IGtleSBvZiBPYmplY3Qua2V5cyh2YWx1ZSkpIG91dFtrZXldID0gcmVzb2x2ZVJlc3VsdFJlZnModmFsdWVba2V5XSwgcmVzdWx0cyk7XG4gICAgICAgIHJldHVybiBvdXQ7XG4gICAgfVxuICAgIHJldHVybiB2YWx1ZTtcbn1cblxuaW50ZXJmYWNlIEJhdGNoSXRlbVJlc3VsdCB7XG4gICAgaW5kZXg6IG51bWJlcjtcbiAgICBvcDogc3RyaW5nO1xuICAgIG9rOiBib29sZWFuO1xuICAgIGNvc3Q6IG51bWJlcjtcbiAgICBkYXRhPzogYW55O1xuICAgIGVycm9yPzogc3RyaW5nO1xufVxuXG5jb25zdCBiYXRjaFJ1bjogT3BlcmF0aW9uRGVmaW5pdGlvbiA9IHtcbiAgICBuYW1lOiAnYmF0Y2gucnVuJyxcbiAgICB0aXRsZTogJ+aJuemHj+aJp+ihjOaTjeS9nCcsXG4gICAgZGVzY3JpcHRpb246XG4gICAgICAgICfmjInpobrluo/miafooYzkuIDnu4Tmk43kvZzvvIzmioogTiDmrKHlvoDov5TlkIjlubbkuLrkuIDmrKHosIPnlKjjgIInICtcbiAgICAgICAgJ+m7mOiupOmBh+mUmeWBnOatouW5tuaKpeWRiiBmYWlsZWRJbmRpY2Vz77ybZHJ5UnVuIOWPquWBmumihOajgO+8jG9wZXJhdGlvbklkIOeUqOS6juijhemFjeivt+axgueahOWuieWFqOmHjeivleOAgicgK1xuICAgICAgICAncm9sbGJhY2tPbkVycm9yIOS7heaUr+aMgeWPr+aguOmqjOeahOaZrumAmuiKgueCueWxnuaAp+OAgum7mOiupOS4jeWbnua7mu+8jOemgeatouW1jOWll+OAgicgK1xuICAgICAgICAn5Y+C5pWw5YC85pSv5oyB5byV55So5YmN6aG557uT5p6c77ya5b2i5aaCIFwiJDAuZGF0YS51dWlkXCIg55qE5a2X56ym5Liy5Lya5pu/5o2i5oiQ56ysIDAg6aG5IHJlc3VsdHNbMF0uZGF0YS51dWlkIOeahOWAvO+8jCcgK1xuICAgICAgICAn5Lmf5Y+v55So562J5Lu355+t5YaZIFwiJDAudXVpZFwi77yI6Lev5b6E55u45a+5IHJlc3VsdHNbaV0uZGF0YSDop6PmnpDvvInvvJvlj6/ltYzlpZflnKjlr7nosaEv5pWw57uE6YeMJyArXG4gICAgICAgICfvvIjkvovlpoIgbm9kZS5jcmVhdGUg5LmL5ZCOIG5vZGUubW92ZSDkvKAge1widXVpZFwiOlwiJDAuZGF0YS51dWlkXCJ977yJ77yb6Lev5b6E5q615pSv5oyB5pWw57uE5LiL5qCH77yIXCIkMC5ub2Rlc1sxXS51dWlkXCIg55u06L6+5qih5p2/5a2Q6IqC54K577yJ44CCJyArXG4gICAgICAgICfms6jmhI/vvJpcIiROXCIg5byV55So5LuF5Zyo5ZCM5LiA5qyh6LCD55So5YaF5pyJ5pWI77yM6Leo5om55b+F6aG75YWI5Y+W5Zue55yf5a6eIHV1aWQg5YaN5byV55So44CCJyArXG4gICAgICAgICdub2RlLmJpbmRQcm9wZXJ0eSDnmoQgYmluZGluZ3Mg5om56YeP5Li65aSa5p2h6YCQ5p2h5o+Q5Lqk44CB5YWo6YOo55Sf5pWI44CCJyxcbiAgICBwYXJhbXM6IHtcbiAgICAgICAgaXRlbXM6ICfmk43kvZzmlbDnu4TvvIzmr4/pobnlvaLlpoIge1wib3BcIjpcIm5vZGUubW92ZVwiLFwicGFyYW1zXCI6ey4uLn1977ybcGFyYW1zIOmHjOWPr+eUqCBcIiQ8aT4uPOi3r+W+hD5cIiDlvJXnlKjnrKwgaSDpobnnu5PmnpzvvIjku4XpmZDmnKzmibnvvIknLFxuICAgICAgICBzdG9wT25FcnJvcjogJ+mBh+mUmeaYr+WQpuS4reatouWQjue7reaTjeS9nO+8jOm7mOiupCB0cnVlJyxcbiAgICAgICAgZHJ5UnVuOiflj6rpooTmo4DvvIzliqjmgIHlvJXnlKjmoIforrDkuLrmiafooYzml7bmoLjlr7knLFxuICAgICAgICBvcGVyYXRpb25JZDon56iz5a6a5om55qyh5qCH6K+G77yM6ZmQ5Y+v6YeN6K+V6IqC54K55pON5L2cJyxcbiAgICAgICAgcm9sbGJhY2tPbkVycm9yOifpmZDlj6/pqozor4Hmma7pgJroioLngrnlsZ7mgKfvvIzlpLHotKXml7blj43lkJHmo4Dmn6XlubbmgaLlpI3mnKzmrKHlhpnlhaUnLFxuICAgIH0sXG4gICAgc2NoZW1hOiB7XG4gICAgICAgIHR5cGU6ICdvYmplY3QnLFxuICAgICAgICBwcm9wZXJ0aWVzOiB7XG4gICAgICAgICAgICBpdGVtczoge1xuICAgICAgICAgICAgICAgIHR5cGU6ICdhcnJheScsXG4gICAgICAgICAgICAgICAgZGVzY3JpcHRpb246ICfmk43kvZzmlbDnu4QnLFxuICAgICAgICAgICAgICAgIGl0ZW1zOiB7XG4gICAgICAgICAgICAgICAgICAgIHR5cGU6ICdvYmplY3QnLFxuICAgICAgICAgICAgICAgICAgICBwcm9wZXJ0aWVzOiB7XG4gICAgICAgICAgICAgICAgICAgICAgICBvcDogeyB0eXBlOiAnc3RyaW5nJywgZGVzY3JpcHRpb246ICfmk43kvZzlkI3vvIzlpoIgbm9kZS5jcmVhdGUnIH0sXG4gICAgICAgICAgICAgICAgICAgICAgICBwYXJhbXM6IHsgdHlwZTogJ29iamVjdCcsIGRlc2NyaXB0aW9uOiAn6K+l5pON5L2c55qE5Y+C5pWw77yM5Y+v55SoIFwiJGkucGF0aFwiIOW8leeUqOWJjemhuee7k+aenCcgfSxcbiAgICAgICAgICAgICAgICAgICAgfSxcbiAgICAgICAgICAgICAgICAgICAgcmVxdWlyZWQ6IFsnb3AnXSxcbiAgICAgICAgICAgICAgICAgICAgYWRkaXRpb25hbFByb3BlcnRpZXM6IGZhbHNlLFxuICAgICAgICAgICAgICAgIH0sXG4gICAgICAgICAgICB9LFxuICAgICAgICAgICAgc3RvcE9uRXJyb3I6IHsgdHlwZTogJ2Jvb2xlYW4nLCBkZXNjcmlwdGlvbjogJ+mBh+mUmeaYr+WQpuS4reatou+8jOm7mOiupCB0cnVlJyB9LFxuICAgICAgICAgICAgZHJ5UnVuOnt0eXBlOidib29sZWFuJ30sb3BlcmF0aW9uSWQ6e3R5cGU6J3N0cmluZycsbWluTGVuZ3RoOjEsbWF4TGVuZ3RoOjEwMH0scm9sbGJhY2tPbkVycm9yOnt0eXBlOidib29sZWFuJ30sXG4gICAgICAgIH0sXG4gICAgICAgIHJlcXVpcmVkOiBbJ2l0ZW1zJ10sXG4gICAgICAgIGFkZGl0aW9uYWxQcm9wZXJ0aWVzOiBmYWxzZSxcbiAgICB9LFxuICAgIGFzeW5jIHJ1bihwYXJhbXMpIHtcbiAgICAgICAgY29uc3QgaXRlbXM6IGFueVtdID0gQXJyYXkuaXNBcnJheShwYXJhbXM/Lml0ZW1zKSA/IHBhcmFtcy5pdGVtcyA6IFtdO1xuICAgICAgICBpZiAoIWl0ZW1zLmxlbmd0aCkgdGhyb3cgbmV3IEVycm9yKCdpdGVtcyDkuLrnqbonKTtcbiAgICAgICAgaWYgKHBhcmFtcy5zdG9wT25FcnJvciAhPT0gdW5kZWZpbmVkICYmIHR5cGVvZiBwYXJhbXMuc3RvcE9uRXJyb3IgIT09ICdib29sZWFuJykge1xuICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKCdzdG9wT25FcnJvciDlv4XpobvkuLrluIPlsJTlgLwnKTtcbiAgICAgICAgfVxuICAgICAgICBjb25zdCBzdG9wT25FcnJvciA9IHBhcmFtcy5zdG9wT25FcnJvciAhPT0gZmFsc2U7XG4gICAgICAgIGNvbnN0IGNoZWNrU3RlcCA9IChwYXJhbXMgYXMgYW55KVtiYXRjaFBvbGljeV0gYXMgKChvcDogc3RyaW5nLCBpbmRleDogbnVtYmVyKSA9PiB2b2lkKSB8IHVuZGVmaW5lZDtcbiAgICAgICAgY29uc3QgbWFuYWdlZD1wYXJhbXMub3BlcmF0aW9uSWQhPT11bmRlZmluZWQ7XG4gICAgICAgIGlmKHBhcmFtcy5yb2xsYmFja09uRXJyb3ImJihtYW5hZ2VkfHxpdGVtcy5zb21lKGl0ZW09Pm11dGF0ZXMoU3RyaW5nKGl0ZW0/Lm9wfHwnJykpJiYhWydub2RlLm1vdmUnLCdub2RlLnNldFByb3BlcnR5J10uaW5jbHVkZXMoaXRlbT8ub3ApKSkpXG4gICAgICAgICAgICB0aHJvdyBuZXcgRXJyb3IoJ3JvbGxiYWNrT25FcnJvciDku4XpgILnlKjkuo7mnKrlkK/nlKggb3BlcmF0aW9uSWQg55qE5pmu6YCa6IqC54K55bGe5oCn5om55qyhJyk7XG4gICAgICAgIGlmKHBhcmFtcy5kcnlSdW4gfHwgbWFuYWdlZCB8fCBwYXJhbXMucm9sbGJhY2tPbkVycm9yKSB7XG4gICAgICAgICAgICBjb25zdCByZXBvcnQ9YXdhaXQgcHJlZmxpZ2h0KGl0ZW1zLHJlZ2lzdHJ5TWFwLG1hbmFnZWQsYXN5bmMobmFtZSxwKT0+e1xuICAgICAgICAgICAgICAgIGlmKG5hbWU9PT0nbm9kZS5jcmVhdGUnJiYocC5idWlsdGlufHxwLnByZWZhYikpXG4gICAgICAgICAgICAgICAgICAgIGF3YWl0IHJlc29sdmVQcmVmYWJBc3NldChwLmJ1aWx0aW58fCcnLHAucHJlZmFifHwnJyk7XG4gICAgICAgICAgICAgICAgaWYobmFtZT09PSdub2RlLmJpbmRQcm9wZXJ0eScpYXdhaXQgbm9kZUJpbmRQcm9wZXJ0eS5ydW4oey4uLnAsW2luc3BlY3RPbmx5XTp0cnVlfSk7XG4gICAgICAgICAgICB9KTtcbiAgICAgICAgICAgIGlmKHBhcmFtcy5kcnlSdW4pcmV0dXJuIHJlcG9ydDtcbiAgICAgICAgfVxuICAgICAgICB0eXBlIEVudGVyPShpOm51bWJlcixuYW1lOnN0cmluZyxwOmFueSk9PlByb21pc2U8Ym9vbGVhbj47XG4gICAgICAgIGNvbnN0IGV4ZWN1dGU9YXN5bmMoZW50ZXI/OkVudGVyLGRvbmU/OihpOm51bWJlcik9PlByb21pc2U8dm9pZD4pPT57XG4gICAgICAgIGNvbnN0IHNuYXBzaG90czp7aW5kZXg6bnVtYmVyO3BhcmFtOmFueTt2YWx1ZTphbnk7ZG9jdW1lbnQ6c3RyaW5nfVtdPVtdO1xuICAgICAgICBjb25zdCByZXN1bHRzOiBCYXRjaEl0ZW1SZXN1bHRbXSA9IFtdO1xuICAgICAgICBjb25zdCBmYWlsZWRJbmRpY2VzOiBudW1iZXJbXSA9IFtdO1xuICAgICAgICBsZXQgYWJvcnRlZCA9IGZhbHNlO1xuICAgICAgICBmb3IgKGxldCBpbmRleCA9IDA7IGluZGV4IDwgaXRlbXMubGVuZ3RoOyBpbmRleCsrKSB7XG4gICAgICAgICAgICBjb25zdCBpdGVtID0gaXRlbXNbaW5kZXhdO1xuICAgICAgICAgICAgY29uc3Qgb3AgPSBpdGVtICYmIHR5cGVvZiBpdGVtLm9wID09PSAnc3RyaW5nJyA/IGl0ZW0ub3AudHJpbSgpIDogJyc7XG4gICAgICAgICAgICBjb25zdCBzdGFydCA9IERhdGUubm93KCk7XG4gICAgICAgICAgICB0cnkge1xuICAgICAgICAgICAgICAgIGlmICghb3ApIHRocm93IG5ldyBFcnJvcign57y65bCRIG9wJyk7XG4gICAgICAgICAgICAgICAgaWYgKG9wID09PSAnYmF0Y2gucnVuJykgdGhyb3cgbmV3IEVycm9yKCdiYXRjaC5ydW4g5LiN5YWB6K645bWM5aWXJyk7XG4gICAgICAgICAgICAgICAgY2hlY2tTdGVwPy4ob3AsIGluZGV4KTtcbiAgICAgICAgICAgICAgICBjb25zdCB1bmtub3duID0gT2JqZWN0LmtleXMoaXRlbSkuZmluZCgoa2V5KSA9PiBrZXkgIT09ICdvcCcgJiYga2V5ICE9PSAncGFyYW1zJyk7XG4gICAgICAgICAgICAgICAgaWYgKHVua25vd24gIT09IHVuZGVmaW5lZCkgdGhyb3cgbmV3IEVycm9yKGDmibnlpITnkIbpobnkuI3or4bliKvlrZfmrrUgJHt1bmtub3dufe+8jOivt+S9v+eUqCBvcCDlkowgcGFyYW1zYCk7XG4gICAgICAgICAgICAgICAgY29uc3QgaXRlbVBhcmFtcyA9IGl0ZW0ucGFyYW1zPT09dW5kZWZpbmVkP3t9OnJlc29sdmVSZXN1bHRSZWZzKGl0ZW0ucGFyYW1zLHJlc3VsdHMpO1xuICAgICAgICAgICAgICAgIGNvbnN0IHJlcGVhdGVkPWVudGVyP2F3YWl0IGVudGVyKGluZGV4LG9wLGl0ZW1QYXJhbXMpOmZhbHNlO1xuICAgICAgICAgICAgICAgIGNvbnN0IHByb3A9b3A9PT0nbm9kZS5tb3ZlJz97dXVpZDppdGVtUGFyYW1zLnV1aWQscGF0aDoncG9zaXRpb24nLHZhbHVlOntcbiAgICAgICAgICAgICAgICAgICAgeDpwaWNrTnVtYmVyKGl0ZW1QYXJhbXMsJ3gnKSx5OnBpY2tOdW1iZXIoaXRlbVBhcmFtcywneScpLHo6cGlja051bWJlcihpdGVtUGFyYW1zLCd6JylcbiAgICAgICAgICAgICAgICB9fTpvcD09PSdub2RlLnNldFByb3BlcnR5Jz9pdGVtUGFyYW1zOm51bGw7XG4gICAgICAgICAgICAgICAgbGV0IGRhdGE6YW55O1xuICAgICAgICAgICAgICAgIGlmKHJlcGVhdGVkICYmIHByb3Ape1xuICAgICAgICAgICAgICAgICAgICBhd2FpdCBjaGVja2VkUHJvcGVydHkocHJvcCk7XG4gICAgICAgICAgICAgICAgICAgIGRhdGE9b3A9PT0nbm9kZS5tb3ZlJyA/IHt1dWlkOnByb3AudXVpZCxwYXRoOidwb3NpdGlvbicscG9zaXRpb246cHJvcC52YWx1ZX0gOiB7dXVpZDpwcm9wLnV1aWQscGF0aDpwcm9wLnBhdGgsZHVtcDpwcm9wLmR1bXB8fHt2YWx1ZTpwcm9wLnZhbHVlfX07XG4gICAgICAgICAgICAgICAgICAgIGRhdGEuYXBwbGllZD1mYWxzZTtkYXRhLnZlcmlmaWVkPXRydWU7ZGF0YS5yZXVzZWQ9dHJ1ZTtcbiAgICAgICAgICAgICAgICB9IGVsc2Uge1xuICAgICAgICAgICAgICAgICAgICBpZihyZXBlYXRlZCkge1xuICAgICAgICAgICAgICAgICAgICAgICAgaWYob3A9PT0nbm9kZS5yZXBhcmVudCcpe1xuICAgICAgICAgICAgICAgICAgICAgICAgICAgIGNvbnN0IHA9YXdhaXQgcmVwYXJlbnRQbGFuKGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoU0NFTkUsJ3F1ZXJ5LW5vZGUtdHJlZScpLGl0ZW1QYXJhbXMpO1xuICAgICAgICAgICAgICAgICAgICAgICAgICAgIGlmKHAucHJldmlvdXNQYXJlbnQhPT1wLnBhcmVudCl0aHJvdyBuZXcgRXJyb3IoJ+iKgueCueW3suiiq+mHjeaWsOaMgui9ve+8jOaLkue7nemHjeaUvicpO1xuICAgICAgICAgICAgICAgICAgICAgICAgICAgIGl0ZW1QYXJhbXMuZHJ5UnVuPXRydWU7XG4gICAgICAgICAgICAgICAgICAgICAgICB9XG4gICAgICAgICAgICAgICAgICAgICAgICBpdGVtUGFyYW1zW3JldHJ5T25seV09dHJ1ZTtcbiAgICAgICAgICAgICAgICAgICAgfVxuICAgICAgICAgICAgICAgICAgICBpZihwYXJhbXMucm9sbGJhY2tPbkVycm9yJiZwcm9wKXtcbiAgICAgICAgICAgICAgICAgICAgICAgIGlmKCFbJ3Bvc2l0aW9uJywnc2NhbGUnLCdldWxlckFuZ2xlcycsJ3JvdGF0aW9uJywnYWN0aXZlJywnbmFtZScsJ2xheWVyJ10uaW5jbHVkZXMocHJvcC5wYXRoKSlcbiAgICAgICAgICAgICAgICAgICAgICAgICAgICB0aHJvdyBuZXcgRXJyb3IoJ+S7heWPr+aBouWkjeiKgueCueS9jee9ruOAgee8qeaUvuOAgeinkuW6puOAgea0u+WKqOeKtuaAgeOAgeWQjeensOOAgeWxgue6p+aOqeeggScpO1xuICAgICAgICAgICAgICAgICAgICAgICAgY29uc3QgZG9jdW1lbnQ9dW53cmFwKChhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KFNDRU5FLCdxdWVyeS1ub2RlLXRyZWUnKSk/LnV1aWQpO1xuICAgICAgICAgICAgICAgICAgICAgICAgY29uc3QgcmVhZD1wcm9wLnBhdGg9PT0ncm90YXRpb24nP3suLi5wcm9wLHBhdGg6J2V1bGVyQW5nbGVzJ306cHJvcDtcbiAgICAgICAgICAgICAgICAgICAgICAgIGNvbnN0IHZhbHVlPWF3YWl0IHNuYXBzaG90UHJvcGVydHkocmVhZCk7XG4gICAgICAgICAgICAgICAgICAgICAgICBzbmFwc2hvdHMucHVzaCh7aW5kZXgscGFyYW06cHJvcCx2YWx1ZSxkb2N1bWVudH0pO1xuICAgICAgICAgICAgICAgICAgICB9XG4gICAgICAgICAgICAgICAgICAgIC8vIEpvdXJuYWwgY2hlY2tzIC8gcm9sbGJhY2sgc25hcHNob3RzIG1heSBoYXZlIHlpZWxkZWQgdG8gYSBwcmVzZXQgY2hhbmdlLlxuICAgICAgICAgICAgICAgICAgICBjaGVja1N0ZXA/LihvcCwgaW5kZXgpO1xuICAgICAgICAgICAgICAgICAgICBkYXRhPWF3YWl0IHJ1bk9wZXJhdGlvbihvcCxpdGVtUGFyYW1zKTtcbiAgICAgICAgICAgICAgICAgICAgaWYocHJvcCAmJiAocGFyYW1zLnJvbGxiYWNrT25FcnJvciB8fCBtYW5hZ2VkKSkgYXdhaXQgY2hlY2tlZFByb3BlcnR5KHByb3ApO1xuICAgICAgICAgICAgICAgIH1cbiAgICAgICAgICAgICAgICBpZihkb25lKWF3YWl0IGRvbmUoaW5kZXgpO1xuICAgICAgICAgICAgICAgIHJlc3VsdHMucHVzaCh7IGluZGV4LCBvcCwgb2s6IHRydWUsIGRhdGEsIGNvc3Q6IERhdGUubm93KCkgLSBzdGFydCB9KTtcbiAgICAgICAgICAgIH0gY2F0Y2ggKGUpIHtcbiAgICAgICAgICAgICAgICBmYWlsZWRJbmRpY2VzLnB1c2goaW5kZXgpO1xuICAgICAgICAgICAgICAgIHJlc3VsdHMucHVzaCh7XG4gICAgICAgICAgICAgICAgICAgIGluZGV4LCBvcCwgb2s6IGZhbHNlLFxuICAgICAgICAgICAgICAgICAgICBlcnJvcjogZSBpbnN0YW5jZW9mIEVycm9yID8gZS5tZXNzYWdlIDogU3RyaW5nKGUpLFxuICAgICAgICAgICAgICAgICAgICBkYXRhOiAoZSBhcyBhbnkpPy5kYXRhLFxuICAgICAgICAgICAgICAgICAgICBjb3N0OiBEYXRlLm5vdygpIC0gc3RhcnQsXG4gICAgICAgICAgICAgICAgfSk7XG4gICAgICAgICAgICAgICAgaWYgKHN0b3BPbkVycm9yIHx8IChlIGFzIGFueSk/LmRhdGE/LmNvZGUgPT09ICdUT09MX05PVF9FTkFCTEVEJykge1xuICAgICAgICAgICAgICAgICAgICBhYm9ydGVkID0gdHJ1ZTtcbiAgICAgICAgICAgICAgICAgICAgYnJlYWs7XG4gICAgICAgICAgICAgICAgfVxuICAgICAgICAgICAgfVxuICAgICAgICB9XG4gICAgICAgIGNvbnN0IHJlY292ZXJlZDpudW1iZXJbXT1bXSx1bnJlY292ZXJlZDphbnlbXT1bXTtcbiAgICAgICAgaWYoZmFpbGVkSW5kaWNlcy5sZW5ndGggJiYgcGFyYW1zLnJvbGxiYWNrT25FcnJvcikge1xuICAgICAgICAgICAgZm9yKGNvbnN0IHtpbmRleCxwYXJhbSx2YWx1ZSxkb2N1bWVudH0gb2Ygc25hcHNob3RzLnJldmVyc2UoKSl7XG4gICAgICAgICAgICAgICAgdHJ5e1xuICAgICAgICAgICAgICAgICAgICBpZihkb2N1bWVudCE9PXVud3JhcCgoYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChTQ0VORSwncXVlcnktbm9kZS10cmVlJykpPy51dWlkKSl0aHJvdyBuZXcgRXJyb3IoJ+aWh+aho+W3suWIh+aNoicpO1xuICAgICAgICAgICAgICAgICAgICBhd2FpdCBjaGVja2VkUHJvcGVydHkocGFyYW0pO1xuICAgICAgICAgICAgICAgICAgICBjb25zdCByZXN0b3JlPXt1dWlkOnBhcmFtLnV1aWQscGF0aDpwYXJhbS5wYXRoLHZhbHVlLHR5cGU6cGFyYW0udHlwZXx8cGFyYW0uZHVtcD8udHlwZSx2ZXJpZnk6dHJ1ZX07XG4gICAgICAgICAgICAgICAgICAgIGF3YWl0IHJ1bk9wZXJhdGlvbignbm9kZS5zZXRQcm9wZXJ0eScscmVzdG9yZSk7XG4gICAgICAgICAgICAgICAgICAgIHJlY292ZXJlZC5wdXNoKGluZGV4KTtcbiAgICAgICAgICAgICAgICB9IGNhdGNoKGVycil7dW5yZWNvdmVyZWQucHVzaCh7aW5kZXgscmVhc29uOlN0cmluZyhlcnIpfSk7fVxuICAgICAgICAgICAgfVxuICAgICAgICB9XG4gICAgICAgIGNvbnN0IHN1bW1hcnkgPSB7XG4gICAgICAgICAgICB0b3RhbDogaXRlbXMubGVuZ3RoLFxuICAgICAgICAgICAgb2s6IHJlc3VsdHMubGVuZ3RoIC0gZmFpbGVkSW5kaWNlcy5sZW5ndGgsXG4gICAgICAgICAgICBmYWlsZWQ6IGZhaWxlZEluZGljZXMubGVuZ3RoLFxuICAgICAgICAgICAgZmFpbGVkSW5kaWNlcywgYWJvcnRlZCwgcmVzdWx0cyxcbiAgICAgICAgICAgIG5vdEV4ZWN1dGVkOml0ZW1zLnNsaWNlKHJlc3VsdHMubGVuZ3RoKS5tYXAoKF8saSk9PnJlc3VsdHMubGVuZ3RoK2kpLFxuICAgICAgICAgICAgY29tcGxldGVkOnJlc3VsdHMuZmlsdGVyKHI9PnIub2spLm1hcChyPT5yLmluZGV4KSxcbiAgICAgICAgICAgIHJlY292ZXJlZCx1bnJlY292ZXJlZCxvcGVyYXRpb25JZDpwYXJhbXMub3BlcmF0aW9uSWQsXG4gICAgICAgIH07XG4gICAgICAgIGlmIChmYWlsZWRJbmRpY2VzLmxlbmd0aCkge1xuICAgICAgICAgICAgdGhyb3cgT2JqZWN0LmFzc2lnbihuZXcgRXJyb3IoYOaJueWkhOeQhuWksei0pe+8jOWksei0pemhuee0ouW8le+8miR7ZmFpbGVkSW5kaWNlcy5qb2luKCcsICcpfWApLCB7IGRhdGE6IHN1bW1hcnkgfSk7XG4gICAgICAgIH1cbiAgICAgICAgcmV0dXJuIHN1bW1hcnk7XG4gICAgICAgIH07XG4gICAgICAgIHJldHVybiBtYW5hZ2VkP21hbmFnZWRCYXRjaChwYXJhbXMub3BlcmF0aW9uSWQsaXRlbXMsZXhlY3V0ZSk6ZXhlY3V0ZSgpO1xuICAgIH0sXG59O1xuXG4vLyAtLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tIE1DUCDmnI3liqHlmajoh6rnrqHnkIZcblxuY29uc3QgbWNwU3RhdHVzOiBPcGVyYXRpb25EZWZpbml0aW9uID0ge1xuICAgIG5hbWU6ICdtY3Auc3RhdHVzJyxcbiAgICB0aXRsZTogJ01DUCDmnI3liqHlmajnirbmgIEnLFxuICAgIGRlc2NyaXB0aW9uOiAn5p+l6K+iIG1jcC1zZXJ2ZXIg5a2Q6L+b56iL6L+Q6KGM54q25oCB77ya56uv5Y+j44CBcGlk44CB5piv5ZCm5pys57yW6L6R5Zmo5ZCv5Yqo44CBSFRUUCDmjqLmtLvnu5PmnpwnLFxuICAgIHBhcmFtczoge30sXG4gICAgc2NoZW1hOiB7IHR5cGU6ICdvYmplY3QnLCBwcm9wZXJ0aWVzOiB7fSwgYWRkaXRpb25hbFByb3BlcnRpZXM6IGZhbHNlIH0sXG4gICAgYXN5bmMgcnVuKCkge1xuICAgICAgICByZXR1cm4gYXdhaXQgbWNwU2VydmVyU3RhdHVzKCk7XG4gICAgfSxcbn07XG5cbmNvbnN0IG1jcFJlc3RhcnQ6IE9wZXJhdGlvbkRlZmluaXRpb24gPSB7XG4gICAgbmFtZTogJ21jcC5yZXN0YXJ0JyxcbiAgICB0aXRsZTogJ+mHjeWQryBNQ1Ag5pyN5Yqh5ZmoJyxcbiAgICBkZXNjcmlwdGlvbjogJ+mHjeWQr+acrOe8lui+keWZqOeuoeeQhueahCBtY3Atc2VydmVy44CC5pi+5byPIHJlbG9hZEV4dGVuc2lvbj10cnVlIOWcqOWcuuaZr+W5suWHgOaXtumHjei9veacrOmhueebruaPkuS7tuW5tuaBouWkjeWOn+aJmOeuoeerr+WPo++8jOW3suacieS8muivnemcgOmHjeaWsOi/nuaOpeOAgicsXG4gICAgcGFyYW1zOiB7XG4gICAgICAgIHJlbG9hZEV4dGVuc2lvbjogJ+WPr+mAie+8jOS7heWNh+e6p+acrOmhueebruaPkuS7tuWQjuS9v+eUqO+8jOm7mOiupCBmYWxzZScsXG4gICAgICAgIHBvcnQ6ICflj6/pgInjgILnm5HlkKznq6/lj6PvvIzpu5jorqTmsr/nlKjlvZPliY3nq6/lj6PvvIjml6Dov5DooYzlrp7kvovml7bnlKjkuIrmrKHnq6/lj6PvvIzlho3pgIDlm54gMzAwMu+8iScsXG4gICAgfSxcbiAgICBzY2hlbWE6IHtcbiAgICAgICAgdHlwZTogJ29iamVjdCcsXG4gICAgICAgIHByb3BlcnRpZXM6IHtcbiAgICAgICAgICAgIHBvcnQ6IHsgdHlwZTogJ251bWJlcicsIGRlc2NyaXB0aW9uOiAn55uR5ZCs56uv5Y+j77yM6buY6K6k5rK/55So5b2T5YmN56uv5Y+jJyB9LFxuICAgICAgICAgICAgcmVsb2FkRXh0ZW5zaW9uOiB7dHlwZTonYm9vbGVhbid9LFxuICAgICAgICB9LFxuICAgICAgICBhZGRpdGlvbmFsUHJvcGVydGllczogZmFsc2UsXG4gICAgfSxcbiAgICBhc3luYyBydW4ocGFyYW1zKSB7XG4gICAgICAgIGlmKHBhcmFtcy5yZWxvYWRFeHRlbnNpb249PT10cnVlKSByZXR1cm4gc2NoZWR1bGVSZWxvYWQoKTtcbiAgICAgICAgY29uc3QgYmVmb3JlID0gYXdhaXQgbWNwU2VydmVyU3RhdHVzKCk7XG4gICAgICAgIGNvbnN0IHBvcnQgPSBwaWNrTnVtYmVyKHBhcmFtcywgJ3BvcnQnLCAwKSB8fCBiZWZvcmUucG9ydCB8fCBiZWZvcmUubGFzdFBvcnQgfHwgMzAwMjtcbiAgICAgICAgaWYgKGJlZm9yZS5ydW5uaW5nICYmICFiZWZvcmUub3duZWQpIHtcbiAgICAgICAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgICAgICAgICBg56uv5Y+jICR7cG9ydH0g5LiK55qEIE1DUCBTZXJ2ZXLvvIhwaWQgJHtiZWZvcmUucGlkfe+8ieS4jeaYr+acrOe8lui+keWZqOWQr+WKqOeahO+8jOaXoOazleS7o+S4uumHjeWQr++8m2AgK1xuICAgICAgICAgICAgICAgICfor7flhYjlnKjnu4jnq6/nu5PmnZ/or6Xov5vnqIvvvIzmiJbmjaLnq6/lj6PlkK/liqjmlrDlrp7kvovjgIInXG4gICAgICAgICAgICApO1xuICAgICAgICB9XG4gICAgICAgIGlmIChiZWZvcmUucnVubmluZyAmJiBiZWZvcmUub3duZWQpIHtcbiAgICAgICAgICAgIGF3YWl0IHN0b3BNY3BTZXJ2ZXIoKTtcbiAgICAgICAgfVxuICAgICAgICBjb25zdCBzdGF0ZSA9IGF3YWl0IHN0YXJ0TWNwU2VydmVyKHBvcnQpO1xuICAgICAgICBpZiAoIXN0YXRlLnJ1bm5pbmcpIHtcbiAgICAgICAgICAgIHRocm93IG5ldyBFcnJvcihg6YeN5ZCv5ZCOIG1jcC1zZXJ2ZXIg5pyq6L+Q6KGM77yM5pyA6L+R6L6T5Ye677yaJHtzdGF0ZS5yZWNlbnRPdXRwdXQuc2xpY2UoLTUpLmpvaW4oJyB8ICcpIHx8ICfml6AnfWApO1xuICAgICAgICB9XG4gICAgICAgIHJldHVybiB7IC4uLnN0YXRlLCByZXN0YXJ0ZWQ6IHRydWUsIHByZXZpb3VzUGlkOiBiZWZvcmUucGlkIH07XG4gICAgfSxcbn07XG5cbi8vIC0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0g5rOo5YaM6KGoXG5cbmNvbnN0IHJlZ2lzdHJ5OiBPcGVyYXRpb25EZWZpbml0aW9uW10gPSBbXG4gICAgLi4ucHJldmlld09wcyxcbiAgICAuLi5idWlsZE9wcyxcbiAgICBlZGl0b3JJbmZvLFxuICAgIHNjZW5lU3RhdHVzLFxuICAgIHNjZW5lVHJlZSxcbiAgICBub2RlQ3JlYXRlLFxuICAgIG5vZGVEZWxldGUsXG4gICAgbm9kZU1vdmUsXG4gICAgbm9kZU1vdmVFbmdpbmUsXG4gICAgbm9kZVNldFByb3BlcnR5LFxuICAgIG5vZGVTZXRQcm9wZXJ0eUVuZ2luZSxcbiAgICBub2RlQmluZFByb3BlcnR5LFxuICAgIG5vZGVDcmVhdGVQcmVmYWIsXG4gICAgcHJlZmFiT3BlbixcbiAgICBzY2VuZVNhdmUsXG4gICAgYXNzZXRMaXN0LFxuICAgIGFzc2V0RGVsZXRlLFxuICAgIGFzc2V0SW1wb3J0LFxuICAgIGFzc2V0SW5zcGVjdCxcbiAgICBwcmVmYWJJbnNwZWN0LFxuICAgIHNjZW5lVmFsaWRhdGUsXG4gICAgbm9kZVJlcGFyZW50LFxuICAgIGJhdGNoUnVuLFxuICAgIG1jcFN0YXR1cyxcbiAgICBtY3BSZXN0YXJ0LFxuICAgIHNjZW5lU2NyaXB0SW5mbyxcbiAgICBzY2VuZVNjcmlwdERlbW8sXG4gICAgLi4udGhyZWVPcHMsXG4gICAgc2NlbmVDYXB0dXJlM0QsXG4gICAgc2NlbmVSZW9wZW4sXG4gICAgc2NlbmVDcmVhdGUsXG4gICAgc2NlbmVPcGVuLFxuICAgIHNjZW5lQ2xvc2UsXG4gICAgcHJvamVjdFNldERlc2lnblJlc29sdXRpb24sXG4gICAgbm9kZUNyZWF0ZUNvbXBvbmVudE1zZyxcbiAgICBzY3JpcHRDcmVhdGUsXG4gICAgc2NyaXB0TGlzdCxcbiAgICBub2RlQWRkQ29tcG9uZW50LFxuICAgIG5vZGVSZW1vdmVDb21wb25lbnQsXG4gICAgbm9kZUxpc3RDb21wb25lbnRzLFxuICAgIG5vZGVEZWJ1Zyxcbl07XG5cbnByb3RlY3RPcGVyYXRpb25zKHJlZ2lzdHJ5KTtcbmNvbnN0IHJlZ2lzdHJ5TWFwOiB7IFtuYW1lOiBzdHJpbmddOiBPcGVyYXRpb25EZWZpbml0aW9uIH0gPSBPYmplY3QuY3JlYXRlKG51bGwpO1xuZm9yIChjb25zdCBvcGVyYXRpb24gb2YgcmVnaXN0cnkpIHtcbiAgICByZWdpc3RyeU1hcFtvcGVyYXRpb24ubmFtZV0gPSBvcGVyYXRpb247XG59XG5cbi8qKiDliJflh7rmiYDmnInmk43kvZzvvIhNQ1AgdG9vbHMvbGlzdCDnmoTmlbDmja7mupDvvIkgKi9cbmV4cG9ydCBmdW5jdGlvbiBsaXN0T3BlcmF0aW9ucygpOiBPcGVyYXRpb25JbmZvW10ge1xuICAgIHJldHVybiByZWdpc3RyeS5tYXAoKG9wZXJhdGlvbikgPT4gKHtcbiAgICAgICAgbmFtZTogb3BlcmF0aW9uLm5hbWUsXG4gICAgICAgIHRpdGxlOiBvcGVyYXRpb24udGl0bGUsXG4gICAgICAgIGRlc2NyaXB0aW9uOiBvcGVyYXRpb24uZGVzY3JpcHRpb24sXG4gICAgICAgIHBhcmFtczogb3BlcmF0aW9uLnBhcmFtcyxcbiAgICAgICAgc2NoZW1hOiBvcGVyYXRpb24uc2NoZW1hLFxuICAgIH0pKTtcbn1cblxuLyoqIOaMieWQjeWtl+aJp+ihjOS4gOS4quaTjeS9nCAqL1xuZXhwb3J0IGFzeW5jIGZ1bmN0aW9uIHJ1bk9wZXJhdGlvbihcbiAgICBuYW1lOiBzdHJpbmcsIHBhcmFtczogeyBba2V5OiBzdHJpbmddOiBhbnkgfSA9IHt9LCBjaGVja1N0ZXA/OiAob3A6IHN0cmluZywgaW5kZXg6IG51bWJlcikgPT4gdm9pZFxuKTogUHJvbWlzZTxhbnk+IHtcbiAgICBjb25zdCBvcGVyYXRpb24gPSByZWdpc3RyeU1hcFtuYW1lXTtcbiAgICBpZiAoIW9wZXJhdGlvbikge1xuICAgICAgICBjb25zdCBrbm93biA9IHJlZ2lzdHJ5Lm1hcCgoaXRlbSkgPT4gaXRlbS5uYW1lKS5qb2luKCcsICcpO1xuICAgICAgICB0aHJvdyBuZXcgRXJyb3IoYOacquefpeaTjeS9nDogJHtuYW1lfe+8m+WPr+eUqOaTjeS9nDogJHtrbm93bn1gKTtcbiAgICB9XG4gICAgaWYgKCFwYXJhbXMgfHwgdHlwZW9mIHBhcmFtcyAhPT0gJ29iamVjdCcgfHwgQXJyYXkuaXNBcnJheShwYXJhbXMpKSB7XG4gICAgICAgIHRocm93IG5ldyBFcnJvcihgJHtuYW1lfSDnmoQgcGFyYW1zIOW/hemhu+S4uuWvueixoWApO1xuICAgIH1cbiAgICBjb25zdCB7IHByb3BlcnRpZXMsIGFkZGl0aW9uYWxQcm9wZXJ0aWVzLCByZXF1aXJlZCB9ID0gb3BlcmF0aW9uLnNjaGVtYTtcbiAgICBpZiAoYWRkaXRpb25hbFByb3BlcnRpZXMgPT09IGZhbHNlKSB7XG4gICAgICAgIGNvbnN0IHVua25vd24gPSBPYmplY3Qua2V5cyhwYXJhbXMpLmZpbmQoKGtleSkgPT4gIU9iamVjdC5wcm90b3R5cGUuaGFzT3duUHJvcGVydHkuY2FsbChwcm9wZXJ0aWVzLCBrZXkpKTtcbiAgICAgICAgaWYgKHVua25vd24gIT09IHVuZGVmaW5lZCkgdGhyb3cgbmV3IEVycm9yKGAke25hbWV9IOS4jeivhuWIq+WPguaVsCAke3Vua25vd25977yb5Y+v55So5Y+C5pWw77yaJHtPYmplY3Qua2V5cyhwcm9wZXJ0aWVzKS5qb2luKCcsICcpfWApO1xuICAgIH1cbiAgICBmb3IgKGNvbnN0IGtleSBvZiByZXF1aXJlZCB8fCBbXSkge1xuICAgICAgICBpZiAoIU9iamVjdC5wcm90b3R5cGUuaGFzT3duUHJvcGVydHkuY2FsbChwYXJhbXMsIGtleSkpIHRocm93IG5ldyBFcnJvcihgJHtuYW1lfSDnvLrlsJHlv4Xloavlj4LmlbAgJHtrZXl9YCk7XG4gICAgfVxuICAgIC8vIOaYvuW8j+S8oOWFpeeahOaXoOaViOebruagh+S4jeiDveWbnumAgOWIsOmAieWMuuaIluWcuuaZr+agueOAglxuICAgIGZvciAoY29uc3Qga2V5IG9mIFsndXVpZCcsICdub2RlJywgJ3BhcmVudCddKSB7XG4gICAgICAgIGlmIChwcm9wZXJ0aWVzW2tleV0/LnR5cGUgPT09ICdzdHJpbmcnICYmIGtleSBpbiBwYXJhbXMgJiYgdHlwZW9mIHBhcmFtc1trZXldICE9PSAnc3RyaW5nJykge1xuICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKGAke25hbWV9IOeahOebruagh+WPguaVsCAke2tleX0g5b+F6aG75piv5a2X56ym5LiyYCk7XG4gICAgICAgIH1cbiAgICB9XG4gICAgaWYgKG5hbWUgPT09ICdiYXRjaC5ydW4nICYmIGNoZWNrU3RlcCkgcmV0dXJuIG9wZXJhdGlvbi5ydW4oeyAuLi5wYXJhbXMsIFtiYXRjaFBvbGljeV06IGNoZWNrU3RlcCB9KTtcbiAgICByZXR1cm4gb3BlcmF0aW9uLnJ1bihwYXJhbXMpO1xufVxuIl19