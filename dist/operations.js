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
const build_info_1 = require("./build-info");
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
    return (0, path_1.join)(projectRoot(), dbUrl.replace(/^db:\/\//, ''));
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
    return (comps.find((comp) => {
        const type = String((comp === null || comp === void 0 ? void 0 : comp.type) || '');
        const name = String((comp === null || comp === void 0 ? void 0 : comp.name) || '');
        const uuid = String((comp === null || comp === void 0 ? void 0 : comp.uuid) || '');
        return candidates.some((c) => c === type || c === name || c === uuid);
    }) || null);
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
    params: {},
    schema: noParams(),
    async run() {
        const tree = await Editor.Message.request(SCENE, 'query-node-tree');
        return {
            sceneName: dumpValue(tree === null || tree === void 0 ? void 0 : tree.name, '(未命名场景)'),
            sceneUuid: dumpValue(tree === null || tree === void 0 ? void 0 : tree.uuid, ''),
            nodeCount: Math.max(0, countNodes(tree) - 1),
            tree: formatNodeTree(tree),
        };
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
    description: '通过 scene/create-node 创建节点，走编辑器 undo 体系。三种用法：1) 默认建空节点（编辑器自动附加 cc.UITransform，勿重复 addComponent）；2) builtin=内置模板短名，映射到 db://internal/default_prefab/<短名>.prefab，一步实例化完整模板（含子节点与默认资源引用）；常用模板都带子目录前缀——UI 用 ui/Button、ui/Label、ui/Sprite、ui/Canvas、ui/Layout、ui/ScrollView 等（要求场景已有 Canvas），3D 用 3d/Cube、3d/Sphere，灯光用 light/Point Light；裸短名 Button、Label、Sprite 不存在，会报「找不到 prefab 资产」；全量列表用 asset_list(pattern="db://internal/default_prefab/**/*.prefab") 查询；3) prefab=任意预制体（db:// url 或 uuid），把已有 prefab 实例化进场景。注意：parent 必须是真实节点 uuid（不解析路径），引用无效时节点会被静默建到场景根（不报错），批量搭建后建议审计场景根是否出现孤儿节点。模板模式返回值含 nodes:[{name,uuid,parent,components}] 结构化子树（父在前、components 是类型名），batch.run 里用 "$N.nodes[i].uuid" 引用子节点，无需解析 subtree 文本',
    params: {
        name: '节点名，缺省时空节点用 MCP_Node、模板模式用模板名（并按父节点生成不重名名字）',
        parent: '父节点 uuid（不支持路径，无效时静默建到场景根）；留空则建在场景根下；填 @selection 则建在当前选中节点下',
        builtin: '内置模板短名，映射到 db://internal/default_prefab/<builtin>.prefab；常用模板都带子目录前缀：ui/Button、ui/Label、ui/Sprite、ui/Canvas、ui/Layout、ui/ScrollView、3d/Cube、3d/Sphere、light/Point Light；裸短名 Button、Label、Sprite 不存在（须写 ui/Button 等）；与 prefab 二选一；全集用 asset_list(pattern="db://internal/default_prefab/**/*.prefab") 查',
        prefab: '任意 prefab 资产（db:// url 或 uuid），实例化进场景，与 builtin 二选一',
    },
    schema: {
        type: 'object',
        properties: {
            name: { type: 'string', description: '节点名' },
            parent: {
                type: 'string',
                description: '父节点 uuid（不支持路径，无效时静默建到场景根）；留空则建在场景根下；填 @selection 则建在当前选中节点下',
            },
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
        const builtin = pickString(params, 'builtin', '').trim();
        const prefab = pickString(params, 'prefab', '').trim();
        const rawParent = pickString(params, 'parent', '').trim();
        let parent = '';
        let parentSource = 'scene-root';
        if (rawParent === '@selection') {
            const selected = getSelectedNodeUuids();
            if (!selected.length) {
                throw new Error('parent 指定为 @selection，但当前没有选中任何节点');
            }
            parent = selected[0];
            parentSource = 'selection';
        }
        else if (rawParent) {
            parent = rawParent;
            parentSource = 'params';
        }
        const template = await resolvePrefabAsset(builtin, prefab);
        const rawName = pickString(params, 'name', '');
        let name = rawName || (template ? template.name : '') || 'MCP_Node';
        // 与编辑器菜单一致：模板模式下按父节点生成不重名的名字
        if (template && !rawName && parent) {
            try {
                const available = await Editor.Message.request(SCENE, 'generate-available-name', name, parent);
                if (typeof available === 'string' && available)
                    name = available;
            }
            catch (e) {
                // 该消息不可用时保持原名，重名不影响创建
            }
        }
        const options = { name };
        if (parent)
            options.parent = parent;
        if (template) {
            options.assetUuid = template.uuid;
            options.snapshot = true;
            // 与编辑器菜单一致：UI 模板要求场景里有 Canvas（Canvas 模板本身除外）
            if (builtin.toLowerCase().startsWith('ui/') && template.name.toLowerCase() !== 'canvas') {
                options.canvasRequired = true;
            }
        }
        let uuid = '';
        try {
            uuid = await Editor.Message.request(SCENE, 'create-node', options);
        }
        catch (e) {
            const hint = options.canvasRequired
                ? '；ui/* 模板要求场景先有 Canvas，可先 node_create(builtin="Canvas")'
                : '';
            throw new Error(`create-node 失败: ${(e === null || e === void 0 ? void 0 : e.message) || e}${hint}`);
        }
        // 一次 query-node-tree 同时回读组件列表（空节点模式的 cc.UITransform 提示）与模板子树
        const tree = await Editor.Message.request(SCENE, 'query-node-tree');
        const found = findNodeInTree(tree, uuid);
        const comps = readNodeComponents(found);
        const hasUITransform = comps.some((c) => c.type === 'cc.UITransform');
        const result = { uuid, name, parent: parent || null, parentSource, components: comps, hasUITransform };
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
    },
    schema: {
        type: 'object',
        properties: {
            uuid: { type: 'string', description: '节点 uuid（不支持路径），留空则用当前选中节点' },
            path: { type: 'string', description: '属性路径，如 position、components.0.string' },
            value: { description: '属性值' },
            type: { type: 'string', description: 'dump 类型名（可选）' },
            dump: { type: 'object', description: '完整 dump 对象（可选，兜底用）' },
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
        if (!path) {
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
        const verify = !accepted || /^(?:components|__comps__)\.\d+\.contentSize(?:\.|$)/.test(path);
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
    const byCid = {};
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
            sameComponentName(String(typeName || ''), s) ||
            sameComponentName(String((comp === null || comp === void 0 ? void 0 : comp.name) || ''), s)) {
            hits.push({ index, comp });
        }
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
    const byPath = all.find((item) => item.path === s);
    if (byPath)
        return { ref: byPath, how: 'path', candidates: 1 };
    const bySuffix = all.filter((item) => item.path.endsWith(`/${s}`));
    if (bySuffix.length)
        return { ref: bySuffix[0], how: 'path-suffix', candidates: bySuffix.length };
    const byName = all.filter((item) => item.name === s);
    if (byName.length)
        return { ref: byName[0], how: 'name', candidates: byName.length };
    return null;
}
/** 资产目标：db:// 路径 → uuid + 类型；子资产（xx.png/spriteFrame）返回子资产自己的 uuid 与类型（如 cc.SpriteFrame） */
async function resolveAssetTarget(url, explicitType) {
    const assets = await Editor.Message.request(ASSET_DB, 'query-assets', { pattern: url });
    const hit = (assets || []).find((asset) => asset.url === url) || (assets || [])[0];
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
        component: '组件定位：索引数字 / 类名（cc.Label、ItemBadge）/ cid',
        property: '属性名，如 badge、tipLabel、spriteFrame',
        target: '绑定目标：{node,component} 组件引用 | {node} 节点引用 | {asset:"db://…"} 资产 | uuid 字符串 | null 解绑',
        type: '可选。dump 类型名（默认自动推断：组件→类名、节点→cc.Node、资产→资源类型）',
        path: '可选。原始属性路径（如 __comps__.1.badge），传了就跳过 component/property 拼装',
        bindings: '批量绑定数组，每项 {uuid,component,property,target[,type]}，与单条参数二选一；多条全部生效并逐条回读验证',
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
            }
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
        // 4) 逐条提交：scene/set-property 每次只应用一条（变参形式第 2+ 条会被编辑器忽略，导致
        //    旧实现「bindings 多条只有第一条生效」），所以这里一次一条；代价是 N 条 undo 记录。
        for (const item of items) {
            await submitProperty(item);
        }
        // 5) 回读验证（场景脚本通道；场景进程还没加载新方法时降级为 unavailable，不阻塞绑定本身）
        const results = [];
        for (const plan of plans) {
            let verified = 'skipped';
            let actual = null;
            let note = '';
            if (plan.verifyIndex !== '' && plan.verifyProp) {
                try {
                    const r = await Editor.Message.request(SCENE, 'execute-scene-script', {
                        name: package_json_1.default.name,
                        method: 'readComponentProperty',
                        args: [plan.uuid, plan.verifyIndex, plan.verifyProp],
                    });
                    if (r && r.ok === true) {
                        actual = (_a = r.ref) !== null && _a !== void 0 ? _a : null;
                        const actualUuid = actual && actual.uuid ? actual.uuid : null;
                        verified = actualUuid === plan.expectedUuid;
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
        const mismatched = results.filter((item) => item.verified === false);
        if (mismatched.length) {
            const lines = mismatched.map((item) => {
                var _a;
                return `${item.nodePath} ${item.path} → 期望 ${(_a = item.expectedUuid) !== null && _a !== void 0 ? _a : 'null'}，实际 ${item.actual && item.actual.uuid ? item.actual.uuid : JSON.stringify(item.actual)}`;
            });
            throw new Error(`绑定已提交但回读不一致（可能没有真正生效，可 Ctrl+Z 撤销后重试）：\n${lines.join('\n')}`);
        }
        return {
            applied: items.length,
            submitted: items,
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
            return { node: nodeUuid, nodeName, url, prefabUuid, createdFolders, source };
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
    params: {},
    schema: noParams(),
    async run() {
        // 预制体编辑模式下保存是盲的：query-dirty 恒 false、save-scene 返回 null，
        // 还可能被「是否保存」对话框堵住（2026-10 建 rps.scene 时实测堵了 24 秒直到人工取消），直接拒绝
        const mode = await detectPrefabMode();
        if (mode.inPrefabMode) {
            throw prefabModeBlockedError(mode.prefabName, '保存当前场景');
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
        return { dirtyBefore, dirtyAfter, sceneUuid: sceneUuid || null, url: url || null };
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
    },
    schema: {
        type: 'object',
        properties: {
            src: { type: 'string', description: '磁盘源路径（文件或目录）；省略 = 纯刷新模式' },
            dbPath: { type: 'string', description: '目标 db://assets/...' },
            waitTimeout: { type: 'number', description: '轮询超时毫秒，默认 15000' },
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
                if (assetInfo)
                    break;
                await sleep(300);
            }
            if (!assetInfo) {
                ready = false;
                files.push({ src: item.from, url: item.dbUrl, rel: item.rel, ready: false });
                continue;
            }
            let subAssets = Array.isArray(assetInfo.subAssets)
                ? assetInfo.subAssets.map((sub) => ({ name: sub.name, url: sub.url, uuid: sub.uuid, type: sub.type }))
                : null;
            if (!subAssets) {
                // 兜底：子资源 url 形如 <资源url>/<名字>，用 query-assets 查
                const subs = await Editor.Message.request(ASSET_DB, 'query-assets', { pattern: `${item.dbUrl}/*` });
                subAssets = (subs || []).map((sub) => ({
                    name: sub.url.slice(item.dbUrl.length + 1),
                    url: sub.url,
                    uuid: sub.uuid,
                    type: sub.type,
                }));
            }
            files.push({ src: item.from, url: item.dbUrl, rel: item.rel, ready: true, uuid: assetInfo.uuid, type: assetInfo.type, subAssets });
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
    params: {},
    schema: noParams(),
    async run() {
        const list = await Editor.Message.request(SCENE, 'query-components');
        const items = (list || []).map((item) => ({
            name: item.name,
            cid: item.cid,
            path: item.path,
            assetUuid: item.assetUuid,
            isScript: !!item.assetUuid,
        }));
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
const sceneCapture = {
    name: 'scene.capture',
    title: '场景截图',
    description: '用场景相机离屏截取 Canvas。默认返回 MCP JPEG 图像块及尺寸：canvasWidth/Height 为渲染尺寸，outputWidth/Height 为输出尺寸。传 outPath 时将 JPEG 保存到磁盘并返回路径。',
    params: {
        maxW: '输出图宽度上限（像素），默认 768',
        outPath: '可选：把 JPEG 写到该绝对路径（目录会自动创建）',
    },
    schema: {
        type: 'object',
        properties: {
            maxW: { type: 'number', description: '输出图宽度上限（像素），默认 768' },
            outPath: { type: 'string', description: '可选：JPEG 落盘的绝对路径' },
        },
        additionalProperties: false,
    },
    async run(params) {
        const maxW = pickNumber(params, 'maxW', 768) || 768;
        const result = await Editor.Message.request(SCENE, 'execute-scene-script', {
            name: package_json_1.default.name,
            method: 'captureScene',
            args: [maxW],
        });
        if (!result || result.ok === false) {
            throw new Error((result && result.error) || '场景截图失败');
        }
        const outPath = pickString(params, 'outPath', '').trim();
        if (outPath && result.base64) {
            const abs = (0, path_1.resolve)(outPath);
            await (0, promises_1.mkdir)((0, path_1.dirname)(abs), { recursive: true });
            await (0, promises_1.writeFile)(abs, Buffer.from(String(result.base64), 'base64'));
            return Object.assign(Object.assign({}, result), { base64: undefined, savedTo: abs });
        }
        return result;
    },
};
const sceneReopen = {
    name: 'scene.reopen',
    title: '重开场景',
    description: '保存当前场景后重新打开它，触发场景进程重新导入用户脚本模块（外部写入的 .ts 编译后需要这一步才能在引擎里挂载）',
    params: {},
    schema: { type: 'object', properties: {}, additionalProperties: false },
    async run() {
        const save = await Editor.Message.request(SCENE, 'save-scene');
        const status = await Editor.Message.request(SCENE, 'query-current-scene');
        const uuid = typeof status === 'string' ? status : (status && status.uuid);
        if (!uuid)
            throw new Error('拿不到当前场景 uuid: ' + JSON.stringify(status));
        // 已打开场景的 open-scene 可能被忽略：先切到空场景再切回，强制场景进程重载脚本模块
        let empty = null;
        try {
            empty = await Editor.Message.request(SCENE, 'load-empty-scene');
        }
        catch (e) {
            empty = String(e.message || e);
        }
        const opened = await Editor.Message.request(SCENE, 'open-scene', uuid);
        return { saved: save, sceneUuid: uuid, empty, opened };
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
        '每项独立进编辑器 undo 体系（一批 = 多条 undo 记录）；stopOnError=true（默认）时遇错中止，' +
        '任一项失败，调用返回错误并附已执行项结果和从 0 起的失败索引 failedIndices；已执行的写入不会回滚。batch.run 不允许嵌套。' +
        '参数值支持引用前项结果：形如 "$0.data.uuid" 的字符串会替换成第 0 项 results[0].data.uuid 的值，' +
        '也可用等价短写 "$0.uuid"（路径相对 results[i].data 解析）；可嵌套在对象/数组里' +
        '（例如 node.create 之后 node.move 传 {"uuid":"$0.data.uuid"}）；路径段支持数组下标（"$0.nodes[1].uuid" 直达模板子节点）。' +
        '注意："$N" 引用仅在同一次调用内有效，跨批必须先取回真实 uuid 再引用。' +
        'node.bindProperty 的 bindings 批量为多条逐条提交、全部生效。',
    params: {
        items: '操作数组，每项形如 {"op":"node.move","params":{...}}；params 里可用 "$<i>.<路径>" 引用第 i 项结果（仅限本批）',
        stopOnError: '遇错是否中止后续操作，默认 true',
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
                const unknown = Object.keys(item).find((key) => key !== 'op' && key !== 'params');
                if (unknown !== undefined)
                    throw new Error(`批处理项不识别字段 ${unknown}，请使用 op 和 params`);
                const itemParams = resolveResultRefs(item.params, results);
                const data = await runOperation(op, itemParams);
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
                if (stopOnError) {
                    aborted = true;
                    break;
                }
            }
        }
        const summary = {
            total: items.length,
            ok: results.length - failedIndices.length,
            failed: failedIndices.length,
            failedIndices, aborted, results,
        };
        if (failedIndices.length) {
            throw Object.assign(new Error(`批处理失败，失败项索引：${failedIndices.join(', ')}`), { data: summary });
        }
        return summary;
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
    description: '重启 mcp-server 子进程（修改 mcp-server/index.js 后让代码生效）；只接管本编辑器启动的实例',
    params: {
        port: '可选。监听端口，默认沿用当前端口（无运行实例时用上次端口，再退回 3002）',
    },
    schema: {
        type: 'object',
        properties: {
            port: { type: 'number', description: '监听端口，默认沿用当前端口' },
        },
        additionalProperties: false,
    },
    async run(params) {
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
    batchRun,
    mcpStatus,
    mcpRestart,
    sceneScriptInfo,
    sceneScriptDemo,
    sceneCapture,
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
async function runOperation(name, params = {}) {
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
    return operation.run(params);
}
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoib3BlcmF0aW9ucy5qcyIsInNvdXJjZVJvb3QiOiIiLCJzb3VyY2VzIjpbIi4uL3NvdXJjZS9vcGVyYXRpb25zLnRzIl0sIm5hbWVzIjpbXSwibWFwcGluZ3MiOiI7Ozs7O0FBZ3JGQSx3Q0FRQztBQUdELG9DQXdCQztBQW50RkQsYUFBYTtBQUNiLG1FQUEwQztBQUMxQywwQ0FBa0Y7QUFDbEYsK0JBQWlFO0FBRWpFLDZDQUEwQztBQUMxQyx1REFBeUY7QUFDekYsK0NBQStFO0FBRS9FOzs7Ozs7Ozs7Ozs7OztHQWNHO0FBRUgsTUFBTSxLQUFLLEdBQUcsT0FBTyxDQUFDO0FBQ3RCLE1BQU0sUUFBUSxHQUFHLFVBQVUsQ0FBQztBQWlCNUIsd0VBQXdFO0FBRXhFLDZDQUE2QztBQUM3QyxTQUFTLFNBQVMsQ0FBVSxJQUFTLEVBQUUsUUFBVztJQUM5QyxJQUFJLElBQUksS0FBSyxJQUFJLElBQUksSUFBSSxLQUFLLFNBQVM7UUFBRSxPQUFPLFFBQVEsQ0FBQztJQUN6RCxJQUFJLE9BQU8sSUFBSSxLQUFLLFFBQVEsSUFBSSxPQUFPLElBQUksSUFBSSxFQUFFLENBQUM7UUFDOUMsT0FBUSxJQUFxQixDQUFDLEtBQUssQ0FBQztJQUN4QyxDQUFDO0lBQ0QsT0FBTyxJQUFTLENBQUM7QUFDckIsQ0FBQztBQUVELFNBQVMsVUFBVSxDQUFDLE1BQVcsRUFBRSxHQUFXLEVBQUUsUUFBUSxHQUFHLEVBQUU7SUFDdkQsTUFBTSxLQUFLLEdBQUcsTUFBTSxhQUFOLE1BQU0sdUJBQU4sTUFBTSxDQUFHLEdBQUcsQ0FBQyxDQUFDO0lBQzVCLE9BQU8sT0FBTyxLQUFLLEtBQUssUUFBUSxDQUFDLENBQUMsQ0FBQyxLQUFLLENBQUMsQ0FBQyxDQUFDLFFBQVEsQ0FBQztBQUN4RCxDQUFDO0FBRUQsU0FBUyxVQUFVLENBQUMsTUFBVyxFQUFFLEdBQVcsRUFBRSxRQUFRLEdBQUcsQ0FBQztJQUN0RCxNQUFNLEtBQUssR0FBRyxNQUFNLENBQUMsTUFBTSxhQUFOLE1BQU0sdUJBQU4sTUFBTSxDQUFHLEdBQUcsQ0FBQyxDQUFDLENBQUM7SUFDcEMsT0FBTyxNQUFNLENBQUMsUUFBUSxDQUFDLEtBQUssQ0FBQyxDQUFDLENBQUMsQ0FBQyxLQUFLLENBQUMsQ0FBQyxDQUFDLFFBQVEsQ0FBQztBQUNyRCxDQUFDO0FBRUQsTUFBTSxLQUFLLEdBQUcsQ0FBQyxFQUFVLEVBQUUsRUFBRSxDQUFDLElBQUksT0FBTyxDQUFDLENBQUMsT0FBTyxFQUFFLEVBQUUsQ0FBQyxVQUFVLENBQUMsT0FBTyxFQUFFLEVBQUUsQ0FBQyxDQUFDLENBQUM7QUFFaEYsa0RBQWtEO0FBQ2xELFNBQVMsV0FBVzs7SUFDaEIsTUFBTSxNQUFNLEdBQUcsT0FBTyxNQUFNLEtBQUssV0FBVyxDQUFDLENBQUMsQ0FBRSxNQUFjLENBQUMsQ0FBQyxDQUFDLElBQUksQ0FBQztJQUN0RSxJQUFJLE1BQUEsTUFBTSxhQUFOLE1BQU0sdUJBQU4sTUFBTSxDQUFFLE9BQU8sMENBQUUsSUFBSTtRQUFFLE9BQU8sTUFBTSxDQUFDLE9BQU8sQ0FBQyxJQUFJLENBQUM7SUFDdEQsT0FBTyxJQUFBLFdBQUksRUFBQyxTQUFTLEVBQUUsSUFBSSxFQUFFLElBQUksRUFBRSxJQUFJLENBQUMsQ0FBQztBQUM3QyxDQUFDO0FBRUQsZ0NBQWdDO0FBQ2hDLFNBQVMsVUFBVSxDQUFDLEtBQWE7SUFDN0IsT0FBTyxJQUFBLFdBQUksRUFBQyxXQUFXLEVBQUUsRUFBRSxLQUFLLENBQUMsT0FBTyxDQUFDLFVBQVUsRUFBRSxFQUFFLENBQUMsQ0FBQyxDQUFDO0FBQzlELENBQUM7QUFFRCxvQ0FBb0M7QUFDcEMsU0FBUyxVQUFVLENBQUMsQ0FBUyxFQUFFLENBQVM7SUFDcEMsTUFBTSxFQUFFLEdBQUcsSUFBQSxjQUFPLEVBQUMsQ0FBQyxDQUFDLENBQUM7SUFDdEIsTUFBTSxFQUFFLEdBQUcsSUFBQSxjQUFPLEVBQUMsQ0FBQyxDQUFDLENBQUM7SUFDdEIsT0FBTyxPQUFPLENBQUMsUUFBUSxLQUFLLE9BQU8sQ0FBQyxDQUFDLENBQUMsRUFBRSxDQUFDLFdBQVcsRUFBRSxLQUFLLEVBQUUsQ0FBQyxXQUFXLEVBQUUsQ0FBQyxDQUFDLENBQUMsRUFBRSxLQUFLLEVBQUUsQ0FBQztBQUM1RixDQUFDO0FBRUQsNEJBQTRCO0FBQzVCLFNBQVMsb0JBQW9CO0lBQ3pCLElBQUksQ0FBQztRQUNELE9BQU8sTUFBTSxDQUFDLFNBQVMsQ0FBQyxXQUFXLENBQUMsTUFBTSxDQUFDLElBQUksRUFBRSxDQUFDO0lBQ3RELENBQUM7SUFBQyxPQUFPLENBQUMsRUFBRSxDQUFDO1FBQ1QsT0FBTyxFQUFFLENBQUM7SUFDZCxDQUFDO0FBQ0wsQ0FBQztBQUVELDBEQUEwRDtBQUMxRCxTQUFTLGtCQUFrQixDQUFDLElBQVM7SUFDakMsSUFBSSxDQUFDLElBQUk7UUFBRSxPQUFPLEVBQUUsQ0FBQztJQUNyQixNQUFNLEdBQUcsR0FBRyxJQUFJLENBQUMsVUFBVSxJQUFJLElBQUksQ0FBQyxTQUFTLElBQUksRUFBRSxDQUFDO0lBQ3BELE9BQU8sR0FBRyxDQUFDLEdBQUcsQ0FBQyxDQUFDLElBQVMsRUFBRSxFQUFFO1FBQ3pCLElBQUksSUFBSSxJQUFJLE9BQU8sSUFBSSxLQUFLLFFBQVEsSUFBSSxPQUFPLElBQUksSUFBSSxJQUFJLElBQUksQ0FBQyxLQUFLLElBQUksT0FBTyxJQUFJLENBQUMsS0FBSyxLQUFLLFFBQVEsRUFBRSxDQUFDO1lBQ3RHLHlDQUF5QztZQUN6QyxNQUFNLEtBQUssR0FBRyxJQUFJLENBQUMsS0FBSyxDQUFDO1lBQ3pCLE9BQU8sRUFBRSxJQUFJLEVBQUUsS0FBSyxDQUFDLElBQUksSUFBSSxFQUFFLEVBQUUsSUFBSSxFQUFFLEtBQUssQ0FBQyxJQUFJLElBQUksRUFBRSxFQUFFLElBQUksRUFBRSxLQUFLLENBQUMsSUFBSSxJQUFJLEVBQUUsRUFBRSxPQUFPLEVBQUUsS0FBSyxDQUFDLE9BQU8sRUFBRSxRQUFRLEVBQUUsQ0FBQyxDQUFDLElBQUksQ0FBQyxRQUFRLEVBQUUsQ0FBQztRQUN6SSxDQUFDO1FBQ0QsK0NBQStDO1FBQy9DLE9BQU87WUFDSCxJQUFJLEVBQUUsT0FBTyxDQUFBLElBQUksYUFBSixJQUFJLHVCQUFKLElBQUksQ0FBRSxLQUFLLENBQUEsS0FBSyxRQUFRLENBQUMsQ0FBQyxDQUFDLElBQUksQ0FBQyxLQUFLLENBQUMsQ0FBQyxDQUFDLENBQUMsQ0FBQSxJQUFJLGFBQUosSUFBSSx1QkFBSixJQUFJLENBQUUsSUFBSSxLQUFJLEVBQUUsQ0FBQztZQUN2RSxJQUFJLEVBQUUsQ0FBQSxJQUFJLGFBQUosSUFBSSx1QkFBSixJQUFJLENBQUUsSUFBSSxLQUFJLEVBQUU7WUFDdEIsSUFBSSxFQUFFLENBQUEsSUFBSSxhQUFKLElBQUksdUJBQUosSUFBSSxDQUFFLElBQUksS0FBSSxFQUFFO1lBQ3RCLE9BQU8sRUFBRSxJQUFJLGFBQUosSUFBSSx1QkFBSixJQUFJLENBQUUsT0FBTztZQUN0QixRQUFRLEVBQUUsQ0FBQyxDQUFDLENBQUEsSUFBSSxhQUFKLElBQUksdUJBQUosSUFBSSxDQUFFLFFBQVEsQ0FBQTtTQUM3QixDQUFDO0lBQ04sQ0FBQyxDQUFDLENBQUM7QUFDUCxDQUFDO0FBRUQsc0JBQXNCO0FBQ3RCLFNBQVMsY0FBYyxDQUFDLElBQVMsRUFBRSxJQUFZO0lBQzNDLElBQUksQ0FBQyxJQUFJO1FBQUUsT0FBTyxJQUFJLENBQUM7SUFDdkIsSUFBSSxTQUFTLENBQVMsSUFBSSxDQUFDLElBQUksRUFBRSxFQUFFLENBQUMsS0FBSyxJQUFJO1FBQUUsT0FBTyxJQUFJLENBQUM7SUFDM0QsS0FBSyxNQUFNLEtBQUssSUFBSSxDQUFDLElBQUksQ0FBQyxRQUFRLElBQUksRUFBRSxDQUFDLEVBQUUsQ0FBQztRQUN4QyxNQUFNLEdBQUcsR0FBRyxjQUFjLENBQUMsS0FBSyxFQUFFLElBQUksQ0FBQyxDQUFDO1FBQ3hDLElBQUksR0FBRztZQUFFLE9BQU8sR0FBRyxDQUFDO0lBQ3hCLENBQUM7SUFDRCxPQUFPLElBQUksQ0FBQztBQUNoQixDQUFDO0FBRUQsaUVBQWlFO0FBQ2pFLEtBQUssVUFBVSxtQkFBbUIsQ0FBQyxRQUFnQjtJQUMvQyxNQUFNLElBQUksR0FBUSxNQUFNLE1BQU0sQ0FBQyxPQUFPLENBQUMsT0FBTyxDQUFDLEtBQUssRUFBRSxpQkFBaUIsQ0FBQyxDQUFDO0lBQ3pFLE1BQU0sS0FBSyxHQUFHLGNBQWMsQ0FBQyxJQUFJLEVBQUUsUUFBUSxDQUFDLENBQUM7SUFDN0MsT0FBTyxrQkFBa0IsQ0FBQyxLQUFLLENBQUMsQ0FBQztBQUNyQyxDQUFDO0FBRUQ7OztHQUdHO0FBQ0gsS0FBSyxVQUFVLDBCQUEwQixDQUFDLFNBQWlCO0lBQ3ZELE1BQU0sR0FBRyxHQUFHLE1BQU0sQ0FBQyxTQUFTLElBQUksRUFBRSxDQUFDLENBQUMsSUFBSSxFQUFFLENBQUM7SUFDM0MsSUFBSSxDQUFDLEdBQUc7UUFBRSxPQUFPLEVBQUUsQ0FBQztJQUNwQixNQUFNLFVBQVUsR0FBYSxDQUFDLEdBQUcsQ0FBQyxDQUFDO0lBRW5DLElBQUksSUFBSSxHQUFVLEVBQUUsQ0FBQztJQUNyQixJQUFJLENBQUM7UUFDRCxJQUFJLEdBQUcsQ0FBQyxNQUFNLE1BQU0sQ0FBQyxPQUFPLENBQUMsT0FBTyxDQUFDLEtBQUssRUFBRSxrQkFBa0IsQ0FBQyxDQUFDLElBQUksRUFBRSxDQUFDO0lBQzNFLENBQUM7SUFBQyxPQUFPLENBQUMsRUFBRSxDQUFDO1FBQ1QsSUFBSSxHQUFHLEVBQUUsQ0FBQztJQUNkLENBQUM7SUFDRCxpQkFBaUI7SUFDakIsTUFBTSxLQUFLLEdBQUcsSUFBSSxDQUFDLElBQUksQ0FBQyxDQUFDLElBQVMsRUFBRSxFQUFFLENBQUMsSUFBSSxJQUFJLElBQUksQ0FBQyxHQUFHLEtBQUssR0FBRyxDQUFDLENBQUM7SUFDakUsSUFBSSxLQUFLLElBQUksS0FBSyxDQUFDLElBQUk7UUFBRSxVQUFVLENBQUMsSUFBSSxDQUFDLE1BQU0sQ0FBQyxLQUFLLENBQUMsSUFBSSxDQUFDLENBQUMsQ0FBQztJQUM3RCxZQUFZO0lBQ1osTUFBTSxNQUFNLEdBQUcsSUFBSSxDQUFDLElBQUksQ0FBQyxDQUFDLElBQVMsRUFBRSxFQUFFLENBQUMsSUFBSSxJQUFJLElBQUksQ0FBQyxJQUFJLEtBQUssR0FBRyxDQUFDLENBQUM7SUFDbkUsSUFBSSxNQUFNLEVBQUUsQ0FBQztRQUNULElBQUksTUFBTSxDQUFDLElBQUk7WUFBRSxVQUFVLENBQUMsSUFBSSxDQUFDLE1BQU0sQ0FBQyxNQUFNLENBQUMsSUFBSSxDQUFDLENBQUMsQ0FBQztRQUN0RCxJQUFJLE1BQU0sQ0FBQyxHQUFHO1lBQUUsVUFBVSxDQUFDLElBQUksQ0FBQyxNQUFNLENBQUMsTUFBTSxDQUFDLEdBQUcsQ0FBQyxDQUFDLENBQUM7SUFDeEQsQ0FBQztJQUVELElBQUksR0FBRyxDQUFDLFVBQVUsQ0FBQyxLQUFLLENBQUM7UUFBRSxVQUFVLENBQUMsSUFBSSxDQUFDLEdBQUcsQ0FBQyxLQUFLLENBQUMsQ0FBQyxDQUFDLENBQUMsQ0FBQztTQUNwRCxJQUFJLENBQUMsR0FBRyxDQUFDLFFBQVEsQ0FBQyxHQUFHLENBQUM7UUFBRSxVQUFVLENBQUMsSUFBSSxDQUFDLE1BQU0sR0FBRyxFQUFFLENBQUMsQ0FBQztJQUUxRCxPQUFPLEtBQUssQ0FBQyxJQUFJLENBQUMsSUFBSSxHQUFHLENBQUMsVUFBVSxDQUFDLE1BQU0sQ0FBQyxPQUFPLENBQUMsQ0FBQyxDQUFDLENBQUM7QUFDM0QsQ0FBQztBQUVEOzs7O0dBSUc7QUFDSCxTQUFTLHNCQUFzQixDQUFDLEtBQVksRUFBRSxVQUFvQjtJQUM5RCxJQUFJLENBQUMsS0FBSyxJQUFJLENBQUMsS0FBSyxDQUFDLE1BQU0sSUFBSSxDQUFDLFVBQVUsSUFBSSxDQUFDLFVBQVUsQ0FBQyxNQUFNO1FBQUUsT0FBTyxJQUFJLENBQUM7SUFDOUUsT0FBTyxDQUNILEtBQUssQ0FBQyxJQUFJLENBQUMsQ0FBQyxJQUFTLEVBQUUsRUFBRTtRQUNyQixNQUFNLElBQUksR0FBRyxNQUFNLENBQUMsQ0FBQSxJQUFJLGFBQUosSUFBSSx1QkFBSixJQUFJLENBQUUsSUFBSSxLQUFJLEVBQUUsQ0FBQyxDQUFDO1FBQ3RDLE1BQU0sSUFBSSxHQUFHLE1BQU0sQ0FBQyxDQUFBLElBQUksYUFBSixJQUFJLHVCQUFKLElBQUksQ0FBRSxJQUFJLEtBQUksRUFBRSxDQUFDLENBQUM7UUFDdEMsTUFBTSxJQUFJLEdBQUcsTUFBTSxDQUFDLENBQUEsSUFBSSxhQUFKLElBQUksdUJBQUosSUFBSSxDQUFFLElBQUksS0FBSSxFQUFFLENBQUMsQ0FBQztRQUN0QyxPQUFPLFVBQVUsQ0FBQyxJQUFJLENBQUMsQ0FBQyxDQUFDLEVBQUUsRUFBRSxDQUFDLENBQUMsS0FBSyxJQUFJLElBQUksQ0FBQyxLQUFLLElBQUksSUFBSSxDQUFDLEtBQUssSUFBSSxDQUFDLENBQUM7SUFDMUUsQ0FBQyxDQUFDLElBQUksSUFBSSxDQUNiLENBQUM7QUFDTixDQUFDO0FBRUQscUNBQXFDO0FBQ3JDLFNBQVMsY0FBYyxDQUFDLElBQVMsRUFBRSxLQUFLLEdBQUcsQ0FBQzs7SUFDeEMsSUFBSSxDQUFDLElBQUk7UUFBRSxPQUFPLEVBQUUsQ0FBQztJQUNyQixNQUFNLElBQUksR0FBRyxTQUFTLENBQVMsSUFBSSxDQUFDLElBQUksRUFBRSxPQUFPLENBQUMsQ0FBQztJQUNuRCxNQUFNLElBQUksR0FBRyxTQUFTLENBQVMsSUFBSSxDQUFDLElBQUksRUFBRSxFQUFFLENBQUMsQ0FBQztJQUM5QyxNQUFNLE1BQU0sR0FBRyxTQUFTLENBQVUsSUFBSSxDQUFDLE1BQU0sRUFBRSxJQUFJLENBQUMsQ0FBQztJQUNyRCxNQUFNLEtBQUssR0FBYSxrQkFBa0IsQ0FBQyxJQUFJLENBQUMsQ0FBQyxHQUFHLENBQUMsQ0FBQyxJQUFTLEVBQUUsRUFBRSxDQUFDLElBQUksQ0FBQyxJQUFJLElBQUksSUFBSSxDQUFDLElBQUksQ0FBQyxDQUFDLE1BQU0sQ0FBQyxPQUFPLENBQUMsQ0FBQztJQUU1RyxNQUFNLE1BQU0sR0FBRyxJQUFJLENBQUMsTUFBTSxDQUFDLEtBQUssQ0FBQyxDQUFDO0lBQ2xDLElBQUksSUFBSSxHQUFHLEdBQUcsTUFBTSxLQUFLLElBQUksR0FBRyxNQUFNLENBQUMsQ0FBQyxDQUFDLEVBQUUsQ0FBQyxDQUFDLENBQUMsYUFBYSxFQUFFLENBQUM7SUFDOUQsSUFBSSxJQUFJO1FBQUUsSUFBSSxJQUFJLE1BQU0sSUFBSSxHQUFHLENBQUM7SUFDaEMsSUFBSSxLQUFLLENBQUMsTUFBTTtRQUFFLElBQUksSUFBSSxNQUFNLEtBQUssQ0FBQyxJQUFJLENBQUMsSUFBSSxDQUFDLEdBQUcsQ0FBQztJQUNwRCxNQUFNLFFBQVEsR0FBRyxTQUFTLENBQU0sSUFBSSxDQUFDLFFBQVEsRUFBRSxJQUFJLENBQUMsQ0FBQztJQUNyRCxJQUFJLFFBQVEsSUFBSSxPQUFPLFFBQVEsS0FBSyxRQUFRLEVBQUUsQ0FBQztRQUMzQyxJQUFJLElBQUksTUFBTSxNQUFBLFFBQVEsQ0FBQyxDQUFDLG1DQUFJLENBQUMsS0FBSyxNQUFBLFFBQVEsQ0FBQyxDQUFDLG1DQUFJLENBQUMsS0FBSyxNQUFBLFFBQVEsQ0FBQyxDQUFDLG1DQUFJLENBQUMsR0FBRyxDQUFDO0lBQzdFLENBQUM7SUFFRCxNQUFNLFFBQVEsR0FBVSxLQUFLLENBQUMsT0FBTyxDQUFDLElBQUksQ0FBQyxRQUFRLENBQUMsQ0FBQyxDQUFDLENBQUMsSUFBSSxDQUFDLFFBQVEsQ0FBQyxDQUFDLENBQUMsRUFBRSxDQUFDO0lBQzFFLEtBQUssTUFBTSxLQUFLLElBQUksUUFBUSxFQUFFLENBQUM7UUFDM0IsTUFBTSxJQUFJLEdBQUcsY0FBYyxDQUFDLEtBQUssRUFBRSxLQUFLLEdBQUcsQ0FBQyxDQUFDLENBQUM7UUFDOUMsSUFBSSxJQUFJO1lBQUUsSUFBSSxJQUFJLEtBQUssSUFBSSxFQUFFLENBQUM7SUFDbEMsQ0FBQztJQUNELE9BQU8sSUFBSSxDQUFDO0FBQ2hCLENBQUM7QUFFRCxpQkFBaUI7QUFDakIsU0FBUyxVQUFVLENBQUMsSUFBUztJQUN6QixJQUFJLENBQUMsSUFBSTtRQUFFLE9BQU8sQ0FBQyxDQUFDO0lBQ3BCLE1BQU0sUUFBUSxHQUFVLEtBQUssQ0FBQyxPQUFPLENBQUMsSUFBSSxDQUFDLFFBQVEsQ0FBQyxDQUFDLENBQUMsQ0FBQyxJQUFJLENBQUMsUUFBUSxDQUFDLENBQUMsQ0FBQyxFQUFFLENBQUM7SUFDMUUsT0FBTyxDQUFDLEdBQUcsUUFBUSxDQUFDLE1BQU0sQ0FBQyxDQUFDLEdBQVcsRUFBRSxLQUFVLEVBQUUsRUFBRSxDQUFDLEdBQUcsR0FBRyxVQUFVLENBQUMsS0FBSyxDQUFDLEVBQUUsQ0FBQyxDQUFDLENBQUM7QUFDeEYsQ0FBQztBQUVEOzs7R0FHRztBQUNILFNBQVMsWUFBWSxDQUFDLElBQVMsRUFBRSxVQUF5QixFQUFFLE1BQWEsRUFBRTtJQUN2RSxJQUFJLENBQUMsSUFBSTtRQUFFLE9BQU8sR0FBRyxDQUFDO0lBQ3RCLE1BQU0sSUFBSSxHQUFHLFNBQVMsQ0FBUyxJQUFJLENBQUMsSUFBSSxFQUFFLEVBQUUsQ0FBQyxDQUFDO0lBQzlDLEdBQUcsQ0FBQyxJQUFJLENBQUM7UUFDTCxJQUFJLEVBQUUsU0FBUyxDQUFTLElBQUksQ0FBQyxJQUFJLEVBQUUsT0FBTyxDQUFDO1FBQzNDLElBQUk7UUFDSixNQUFNLEVBQUUsSUFBSSxDQUFDLENBQUMsQ0FBQyxVQUFVLENBQUMsQ0FBQyxDQUFDLElBQUk7UUFDaEMsVUFBVSxFQUFFLGtCQUFrQixDQUFDLElBQUksQ0FBQzthQUMvQixHQUFHLENBQUMsQ0FBQyxJQUFTLEVBQUUsRUFBRSxDQUFDLElBQUksQ0FBQyxJQUFJLElBQUksSUFBSSxDQUFDLElBQUksQ0FBQzthQUMxQyxNQUFNLENBQUMsT0FBTyxDQUFDO0tBQ3ZCLENBQUMsQ0FBQztJQUNILE1BQU0sUUFBUSxHQUFVLEtBQUssQ0FBQyxPQUFPLENBQUMsSUFBSSxDQUFDLFFBQVEsQ0FBQyxDQUFDLENBQUMsQ0FBQyxJQUFJLENBQUMsUUFBUSxDQUFDLENBQUMsQ0FBQyxFQUFFLENBQUM7SUFDMUUsS0FBSyxNQUFNLEtBQUssSUFBSSxRQUFRO1FBQUUsWUFBWSxDQUFDLEtBQUssRUFBRSxJQUFJLElBQUksSUFBSSxFQUFFLEdBQUcsQ0FBQyxDQUFDO0lBQ3JFLE9BQU8sR0FBRyxDQUFDO0FBQ2YsQ0FBQztBQUVEOzs7Ozs7O0dBT0c7QUFDSCxLQUFLLFVBQVUsZ0JBQWdCO0lBQzNCLElBQUksSUFBSSxHQUFRLElBQUksQ0FBQztJQUNyQixJQUFJLENBQUM7UUFDRCxJQUFJLEdBQUcsTUFBTSxNQUFNLENBQUMsT0FBTyxDQUFDLE9BQU8sQ0FBQyxLQUFLLEVBQUUsaUJBQWlCLENBQUMsQ0FBQztJQUNsRSxDQUFDO0lBQUMsT0FBTyxDQUFDLEVBQUUsQ0FBQztRQUNULE9BQU8sRUFBRSxZQUFZLEVBQUUsS0FBSyxFQUFFLFVBQVUsRUFBRSxFQUFFLEVBQUUsU0FBUyxFQUFFLEVBQUUsRUFBRSxDQUFDO0lBQ2xFLENBQUM7SUFDRCxNQUFNLFNBQVMsR0FBRyxTQUFTLENBQVMsSUFBSSxJQUFJLElBQUksQ0FBQyxJQUFJLEVBQUUsRUFBRSxDQUFDLENBQUM7SUFDM0QsTUFBTSxRQUFRLEdBQVUsS0FBSyxDQUFDLE9BQU8sQ0FBQyxJQUFJLElBQUksSUFBSSxDQUFDLFFBQVEsQ0FBQyxDQUFDLENBQUMsQ0FBQyxJQUFJLENBQUMsUUFBUSxDQUFDLENBQUMsQ0FBQyxFQUFFLENBQUM7SUFDbEYsTUFBTSxjQUFjLEdBQUcsU0FBUyxDQUFTLFFBQVEsQ0FBQyxDQUFDLENBQUMsSUFBSSxRQUFRLENBQUMsQ0FBQyxDQUFDLENBQUMsSUFBSSxFQUFFLEVBQUUsQ0FBQyxDQUFDO0lBQzlFLE1BQU0sWUFBWSxHQUFHLFNBQVMsQ0FBQyxJQUFJLENBQUMsU0FBUyxDQUFDLElBQUksY0FBYyxLQUFLLDBCQUEwQixDQUFDO0lBQ2hHLE9BQU87UUFDSCxZQUFZO1FBQ1osVUFBVSxFQUFFLFlBQVksQ0FBQyxDQUFDLENBQUMsU0FBUyxDQUFDLE9BQU8sQ0FBQyxTQUFTLEVBQUUsRUFBRSxDQUFDLENBQUMsQ0FBQyxDQUFDLEVBQUU7UUFDaEUsU0FBUztLQUNaLENBQUM7QUFDTixDQUFDO0FBRUQsbURBQW1EO0FBQ25ELFNBQVMsc0JBQXNCLENBQUMsVUFBa0IsRUFBRSxNQUFjO0lBQzlELE9BQU8sSUFBSSxLQUFLLENBQ1osZUFBZSxVQUFVLE9BQU8sTUFBTSxHQUFHO1FBQ3pDLDZFQUE2RTtRQUM3RSxtRUFBbUUsQ0FDdEUsQ0FBQztBQUNOLENBQUM7QUFFRDs7Ozs7R0FLRztBQUNILEtBQUssVUFBVSxnQkFBZ0IsQ0FDM0IsSUFBWSxFQUNaLE9BQWU7SUFFZixNQUFNLFVBQVUsR0FBUSxNQUFNLE1BQU0sQ0FBQyxPQUFPLENBQUMsT0FBTyxDQUFDLEtBQUssRUFBRSxpQkFBaUIsQ0FBQyxDQUFDO0lBQy9FLE1BQU0sSUFBSSxHQUFHLFNBQVMsQ0FBUyxVQUFVLElBQUksVUFBVSxDQUFDLElBQUksRUFBRSxFQUFFLENBQUMsQ0FBQztJQUNsRSxNQUFNLE1BQU0sQ0FBQyxPQUFPLENBQUMsT0FBTyxDQUFDLFFBQVEsRUFBRSxZQUFZLEVBQUUsSUFBSSxDQUFDLENBQUM7SUFDM0QsTUFBTSxRQUFRLEdBQUcsSUFBSSxDQUFDLEdBQUcsRUFBRSxHQUFHLE9BQU8sQ0FBQztJQUN0QyxJQUFJLE9BQU8sR0FBRyxJQUFJLENBQUM7SUFDbkIsSUFBSSxNQUFNLEdBQUcsQ0FBQyxDQUFDO0lBQ2YsT0FBTyxJQUFJLENBQUMsR0FBRyxFQUFFLEdBQUcsUUFBUSxFQUFFLENBQUM7UUFDM0IsTUFBTSxJQUFJLE9BQU8sQ0FBQyxDQUFDLE9BQU8sRUFBRSxFQUFFLENBQUMsVUFBVSxDQUFDLE9BQU8sRUFBRSxHQUFHLENBQUMsQ0FBQyxDQUFDO1FBQ3pELElBQUksQ0FBQztZQUNELE1BQU0sSUFBSSxHQUFRLE1BQU0sTUFBTSxDQUFDLE9BQU8sQ0FBQyxPQUFPLENBQUMsS0FBSyxFQUFFLGlCQUFpQixDQUFDLENBQUM7WUFDekUsT0FBTyxHQUFHLFNBQVMsQ0FBUyxJQUFJLElBQUksSUFBSSxDQUFDLElBQUksRUFBRSxFQUFFLENBQUMsQ0FBQztRQUN2RCxDQUFDO1FBQUMsT0FBTyxDQUFDLEVBQUUsQ0FBQztZQUNULE9BQU8sR0FBRyxFQUFFLENBQUM7UUFDakIsQ0FBQztRQUNELElBQUksT0FBTyxJQUFJLE9BQU8sS0FBSyxJQUFJLEVBQUUsQ0FBQztZQUM5QixNQUFNLElBQUksQ0FBQyxDQUFDO1lBQ1osSUFBSSxNQUFNLElBQUksQ0FBQztnQkFBRSxNQUFNO1FBQzNCLENBQUM7YUFBTSxDQUFDO1lBQ0osTUFBTSxHQUFHLENBQUMsQ0FBQztRQUNmLENBQUM7SUFDTCxDQUFDO0lBQ0QsT0FBTyxFQUFFLE1BQU0sRUFBRSxDQUFDLENBQUMsQ0FBQyxPQUFPLElBQUksT0FBTyxLQUFLLElBQUksQ0FBQyxFQUFFLElBQUksRUFBRSxPQUFPLEVBQUUsQ0FBQztBQUN0RSxDQUFDO0FBRUQsa0JBQWtCO0FBQ2xCLFNBQVMsUUFBUTtJQUNiLE9BQU8sRUFBRSxJQUFJLEVBQUUsUUFBUSxFQUFFLFVBQVUsRUFBRSxFQUFFLEVBQUUsb0JBQW9CLEVBQUUsS0FBSyxFQUFFLENBQUM7QUFDM0UsQ0FBQztBQUVELHdFQUF3RTtBQUV4RSxNQUFNLFVBQVUsR0FBd0I7SUFDcEMsSUFBSSxFQUFFLGFBQWE7SUFDbkIsS0FBSyxFQUFFLFlBQVk7SUFDbkIsV0FBVyxFQUFFLDZCQUE2QjtJQUMxQyxNQUFNLEVBQUUsRUFBRTtJQUNWLE1BQU0sRUFBRSxRQUFRLEVBQUU7SUFDbEIsS0FBSyxDQUFDLEdBQUc7UUFDTCxPQUFPO1lBQ0gsS0FBSyxFQUFFLHVCQUFVO1lBQ2pCLFVBQVUsRUFBRSxNQUFNLENBQUMsR0FBRyxDQUFDLElBQUk7WUFDM0IsYUFBYSxFQUFFLE1BQU0sQ0FBQyxHQUFHLENBQUMsT0FBTztZQUNqQyxVQUFVLEVBQUUsTUFBTSxDQUFDLEdBQUcsQ0FBQyxJQUFJO1lBQzNCLFdBQVcsRUFBRSxNQUFNLENBQUMsT0FBTyxDQUFDLElBQUk7WUFDaEMsYUFBYSxFQUFFLHNCQUFXLENBQUMsSUFBSTtZQUMvQixnQkFBZ0IsRUFBRSxzQkFBVyxDQUFDLE9BQU87WUFDckMsV0FBVyxFQUFFLE9BQU8sQ0FBQyxPQUFPO1lBQzVCLFFBQVEsRUFBRSxHQUFHLE9BQU8sQ0FBQyxRQUFRLElBQUksT0FBTyxDQUFDLElBQUksRUFBRTtTQUNsRCxDQUFDO0lBQ04sQ0FBQztDQUNKLENBQUM7QUFFRixNQUFNLFdBQVcsR0FBd0I7SUFDckMsSUFBSSxFQUFFLGNBQWM7SUFDcEIsS0FBSyxFQUFFLFFBQVE7SUFDZixXQUFXLEVBQUUsZ0NBQWdDO0lBQzdDLE1BQU0sRUFBRSxFQUFFO0lBQ1YsTUFBTSxFQUFFLFFBQVEsRUFBRTtJQUNsQixLQUFLLENBQUMsR0FBRztRQUNMLE1BQU0sT0FBTyxHQUFHLE1BQU0sTUFBTSxDQUFDLE9BQU8sQ0FBQyxPQUFPLENBQUMsS0FBSyxFQUFFLGdCQUFnQixDQUFDLENBQUM7UUFDdEUsTUFBTSxPQUFPLEdBQUcsTUFBTSxNQUFNLENBQUMsT0FBTyxDQUFDLE9BQU8sQ0FBQyxLQUFLLEVBQUUsYUFBYSxDQUFDLENBQUM7UUFDbkUsTUFBTSxJQUFJLEdBQUcsTUFBTSxNQUFNLENBQUMsT0FBTyxDQUFDLE9BQU8sQ0FBQyxLQUFLLEVBQUUsaUJBQWlCLENBQUMsQ0FBQztRQUNwRSxPQUFPO1lBQ0gsT0FBTztZQUNQLE9BQU87WUFDUCxTQUFTLEVBQUUsU0FBUyxDQUFTLElBQUksYUFBSixJQUFJLHVCQUFKLElBQUksQ0FBRSxJQUFJLEVBQUUsU0FBUyxDQUFDO1lBQ25ELFNBQVMsRUFBRSxTQUFTLENBQVMsSUFBSSxhQUFKLElBQUksdUJBQUosSUFBSSxDQUFFLElBQUksRUFBRSxFQUFFLENBQUM7WUFDNUMsU0FBUyxFQUFFLElBQUksQ0FBQyxHQUFHLENBQUMsQ0FBQyxFQUFFLFVBQVUsQ0FBQyxJQUFJLENBQUMsR0FBRyxDQUFDLENBQUM7WUFDNUMsYUFBYSxFQUFFLG9CQUFvQixFQUFFO1NBQ3hDLENBQUM7SUFDTixDQUFDO0NBQ0osQ0FBQztBQUVGLE1BQU0sU0FBUyxHQUF3QjtJQUNuQyxJQUFJLEVBQUUsWUFBWTtJQUNsQixLQUFLLEVBQUUsT0FBTztJQUNkLFdBQVcsRUFBRSxvQ0FBb0M7SUFDakQsTUFBTSxFQUFFLEVBQUU7SUFDVixNQUFNLEVBQUUsUUFBUSxFQUFFO0lBQ2xCLEtBQUssQ0FBQyxHQUFHO1FBQ0wsTUFBTSxJQUFJLEdBQUcsTUFBTSxNQUFNLENBQUMsT0FBTyxDQUFDLE9BQU8sQ0FBQyxLQUFLLEVBQUUsaUJBQWlCLENBQUMsQ0FBQztRQUNwRSxPQUFPO1lBQ0gsU0FBUyxFQUFFLFNBQVMsQ0FBUyxJQUFJLGFBQUosSUFBSSx1QkFBSixJQUFJLENBQUUsSUFBSSxFQUFFLFNBQVMsQ0FBQztZQUNuRCxTQUFTLEVBQUUsU0FBUyxDQUFTLElBQUksYUFBSixJQUFJLHVCQUFKLElBQUksQ0FBRSxJQUFJLEVBQUUsRUFBRSxDQUFDO1lBQzVDLFNBQVMsRUFBRSxJQUFJLENBQUMsR0FBRyxDQUFDLENBQUMsRUFBRSxVQUFVLENBQUMsSUFBSSxDQUFDLEdBQUcsQ0FBQyxDQUFDO1lBQzVDLElBQUksRUFBRSxjQUFjLENBQUMsSUFBSSxDQUFDO1NBQzdCLENBQUM7SUFDTixDQUFDO0NBQ0osQ0FBQztBQUVGOzs7OztHQUtHO0FBQ0gsS0FBSyxVQUFVLGtCQUFrQixDQUFDLE9BQWUsRUFBRSxNQUFjO0lBQzdELElBQUksT0FBTyxJQUFJLE1BQU0sRUFBRSxDQUFDO1FBQ3BCLE1BQU0sSUFBSSxLQUFLLENBQUMsd0JBQXdCLENBQUMsQ0FBQztJQUM5QyxDQUFDO0lBQ0QsSUFBSSxNQUFNLEdBQUcsRUFBRSxDQUFDO0lBQ2hCLElBQUksT0FBTyxFQUFFLENBQUM7UUFDVixNQUFNLEtBQUssR0FBRyxPQUFPLENBQUMsSUFBSSxFQUFFLENBQUMsT0FBTyxDQUFDLFlBQVksRUFBRSxFQUFFLENBQUMsQ0FBQyxPQUFPLENBQUMsWUFBWSxFQUFFLEVBQUUsQ0FBQyxDQUFDO1FBQ2pGLE1BQU0sR0FBRyxnQ0FBZ0MsS0FBSyxTQUFTLENBQUM7SUFDNUQsQ0FBQztTQUFNLElBQUksTUFBTSxFQUFFLENBQUM7UUFDaEIsTUFBTSxHQUFHLE1BQU0sQ0FBQyxJQUFJLEVBQUUsQ0FBQztJQUMzQixDQUFDO1NBQU0sQ0FBQztRQUNKLE9BQU8sSUFBSSxDQUFDO0lBQ2hCLENBQUM7SUFDRCxJQUFJLElBQUksR0FBUSxJQUFJLENBQUM7SUFDckIsSUFBSSxDQUFDO1FBQ0QsSUFBSSxHQUFHLE1BQU0sTUFBTSxDQUFDLE9BQU8sQ0FBQyxPQUFPLENBQUMsUUFBUSxFQUFFLGtCQUFrQixFQUFFLE1BQU0sQ0FBQyxDQUFDO0lBQzlFLENBQUM7SUFBQyxPQUFPLENBQUMsRUFBRSxDQUFDO1FBQ1QsSUFBSSxHQUFHLElBQUksQ0FBQztJQUNoQixDQUFDO0lBQ0QsSUFBSSxDQUFDLElBQUksSUFBSSxDQUFDLElBQUksQ0FBQyxJQUFJLEVBQUUsQ0FBQztRQUN0QixJQUFJLElBQUksR0FBRyxPQUFPLENBQUMsQ0FBQyxDQUFDLDZFQUE2RSxDQUFDLENBQUMsQ0FBQyxFQUFFLENBQUM7UUFDeEcsSUFBSSxPQUFPLEVBQUUsQ0FBQztZQUNWLDJEQUEyRDtZQUMzRCxNQUFNLEtBQUssR0FBRyxPQUFPLENBQUMsSUFBSSxFQUFFLENBQUMsT0FBTyxDQUFDLFFBQVEsRUFBRSxFQUFFLENBQUMsQ0FBQztZQUNuRCxLQUFLLE1BQU0sR0FBRyxJQUFJLENBQUMsSUFBSSxFQUFFLElBQUksRUFBRSxPQUFPLENBQUMsRUFBRSxDQUFDO2dCQUN0QyxJQUFJLENBQUM7b0JBQ0QsTUFBTSxHQUFHLEdBQUcsTUFBTSxNQUFNLENBQUMsT0FBTyxDQUFDLE9BQU8sQ0FBQyxRQUFRLEVBQUUsa0JBQWtCLEVBQUUsZ0NBQWdDLEdBQUcsSUFBSSxLQUFLLFNBQVMsQ0FBQyxDQUFDO29CQUM5SCxJQUFJLEdBQUcsSUFBSSxHQUFHLENBQUMsSUFBSSxFQUFFLENBQUM7d0JBQ2xCLElBQUksR0FBRyxTQUFTLEdBQUcseUJBQXlCLEdBQUcsSUFBSSxLQUFLLEdBQUcsQ0FBQzt3QkFDNUQsTUFBTTtvQkFDVixDQUFDO2dCQUNMLENBQUM7Z0JBQUMsT0FBTyxDQUFDLEVBQUUsQ0FBQztvQkFDVCxlQUFlO2dCQUNuQixDQUFDO1lBQ0wsQ0FBQztRQUNMLENBQUM7UUFDRCxNQUFNLElBQUksS0FBSyxDQUFDLGtCQUFrQixNQUFNLEdBQUcsSUFBSSxFQUFFLENBQUMsQ0FBQztJQUN2RCxDQUFDO0lBQ0QsSUFBSSxJQUFJLENBQUMsSUFBSSxJQUFJLElBQUksQ0FBQyxJQUFJLEtBQUssV0FBVyxFQUFFLENBQUM7UUFDekMsTUFBTSxJQUFJLEtBQUssQ0FBQyxpQkFBaUIsSUFBSSxDQUFDLElBQUksTUFBTSxJQUFJLENBQUMsR0FBRyxJQUFJLE1BQU0sRUFBRSxDQUFDLENBQUM7SUFDMUUsQ0FBQztJQUNELE1BQU0sR0FBRyxHQUFXLElBQUksQ0FBQyxHQUFHLElBQUksTUFBTSxDQUFDO0lBQ3ZDLE9BQU8sRUFBRSxJQUFJLEVBQUUsSUFBSSxDQUFDLElBQUksRUFBRSxHQUFHLEVBQUUsSUFBSSxFQUFFLElBQUEsZUFBUSxFQUFDLEdBQUcsQ0FBQyxDQUFDLE9BQU8sQ0FBQyxZQUFZLEVBQUUsRUFBRSxDQUFDLEVBQUUsQ0FBQztBQUNuRixDQUFDO0FBRUQsTUFBTSxVQUFVLEdBQXdCO0lBQ3BDLElBQUksRUFBRSxhQUFhO0lBQ25CLEtBQUssRUFBRSxNQUFNO0lBQ2IsV0FBVyxFQUFFLHdyQkFBd3JCO0lBQ3JzQixNQUFNLEVBQUU7UUFDSixJQUFJLEVBQUUsNkNBQTZDO1FBQ25ELE1BQU0sRUFBRSw4REFBOEQ7UUFDdEUsT0FBTyxFQUFFLHVTQUF1UztRQUNoVCxNQUFNLEVBQUUscURBQXFEO0tBQ2hFO0lBQ0QsTUFBTSxFQUFFO1FBQ0osSUFBSSxFQUFFLFFBQVE7UUFDZCxVQUFVLEVBQUU7WUFDUixJQUFJLEVBQUUsRUFBRSxJQUFJLEVBQUUsUUFBUSxFQUFFLFdBQVcsRUFBRSxLQUFLLEVBQUU7WUFDNUMsTUFBTSxFQUFFO2dCQUNKLElBQUksRUFBRSxRQUFRO2dCQUNkLFdBQVcsRUFBRSw4REFBOEQ7YUFDOUU7WUFDRCxPQUFPLEVBQUU7Z0JBQ0wsSUFBSSxFQUFFLFFBQVE7Z0JBQ2QsV0FBVyxFQUFFLDBNQUEwTTthQUMxTjtZQUNELE1BQU0sRUFBRTtnQkFDSixJQUFJLEVBQUUsUUFBUTtnQkFDZCxXQUFXLEVBQUUscURBQXFEO2FBQ3JFO1NBQ0o7UUFDRCxvQkFBb0IsRUFBRSxLQUFLO0tBQzlCO0lBQ0QsS0FBSyxDQUFDLEdBQUcsQ0FBQyxNQUFNO1FBQ1osTUFBTSxPQUFPLEdBQUcsVUFBVSxDQUFDLE1BQU0sRUFBRSxTQUFTLEVBQUUsRUFBRSxDQUFDLENBQUMsSUFBSSxFQUFFLENBQUM7UUFDekQsTUFBTSxNQUFNLEdBQUcsVUFBVSxDQUFDLE1BQU0sRUFBRSxRQUFRLEVBQUUsRUFBRSxDQUFDLENBQUMsSUFBSSxFQUFFLENBQUM7UUFDdkQsTUFBTSxTQUFTLEdBQUcsVUFBVSxDQUFDLE1BQU0sRUFBRSxRQUFRLEVBQUUsRUFBRSxDQUFDLENBQUMsSUFBSSxFQUFFLENBQUM7UUFDMUQsSUFBSSxNQUFNLEdBQUcsRUFBRSxDQUFDO1FBQ2hCLElBQUksWUFBWSxHQUFHLFlBQVksQ0FBQztRQUVoQyxJQUFJLFNBQVMsS0FBSyxZQUFZLEVBQUUsQ0FBQztZQUM3QixNQUFNLFFBQVEsR0FBRyxvQkFBb0IsRUFBRSxDQUFDO1lBQ3hDLElBQUksQ0FBQyxRQUFRLENBQUMsTUFBTSxFQUFFLENBQUM7Z0JBQ25CLE1BQU0sSUFBSSxLQUFLLENBQUMsbUNBQW1DLENBQUMsQ0FBQztZQUN6RCxDQUFDO1lBQ0QsTUFBTSxHQUFHLFFBQVEsQ0FBQyxDQUFDLENBQUMsQ0FBQztZQUNyQixZQUFZLEdBQUcsV0FBVyxDQUFDO1FBQy9CLENBQUM7YUFBTSxJQUFJLFNBQVMsRUFBRSxDQUFDO1lBQ25CLE1BQU0sR0FBRyxTQUFTLENBQUM7WUFDbkIsWUFBWSxHQUFHLFFBQVEsQ0FBQztRQUM1QixDQUFDO1FBRUQsTUFBTSxRQUFRLEdBQUcsTUFBTSxrQkFBa0IsQ0FBQyxPQUFPLEVBQUUsTUFBTSxDQUFDLENBQUM7UUFFM0QsTUFBTSxPQUFPLEdBQUcsVUFBVSxDQUFDLE1BQU0sRUFBRSxNQUFNLEVBQUUsRUFBRSxDQUFDLENBQUM7UUFDL0MsSUFBSSxJQUFJLEdBQUcsT0FBTyxJQUFJLENBQUMsUUFBUSxDQUFDLENBQUMsQ0FBQyxRQUFRLENBQUMsSUFBSSxDQUFDLENBQUMsQ0FBQyxFQUFFLENBQUMsSUFBSSxVQUFVLENBQUM7UUFDcEUsNkJBQTZCO1FBQzdCLElBQUksUUFBUSxJQUFJLENBQUMsT0FBTyxJQUFJLE1BQU0sRUFBRSxDQUFDO1lBQ2pDLElBQUksQ0FBQztnQkFDRCxNQUFNLFNBQVMsR0FBRyxNQUFNLE1BQU0sQ0FBQyxPQUFPLENBQUMsT0FBTyxDQUFDLEtBQUssRUFBRSx5QkFBeUIsRUFBRSxJQUFJLEVBQUUsTUFBTSxDQUFDLENBQUM7Z0JBQy9GLElBQUksT0FBTyxTQUFTLEtBQUssUUFBUSxJQUFJLFNBQVM7b0JBQUUsSUFBSSxHQUFHLFNBQVMsQ0FBQztZQUNyRSxDQUFDO1lBQUMsT0FBTyxDQUFDLEVBQUUsQ0FBQztnQkFDVCxzQkFBc0I7WUFDMUIsQ0FBQztRQUNMLENBQUM7UUFFRCxNQUFNLE9BQU8sR0FBUSxFQUFFLElBQUksRUFBRSxDQUFDO1FBQzlCLElBQUksTUFBTTtZQUFFLE9BQU8sQ0FBQyxNQUFNLEdBQUcsTUFBTSxDQUFDO1FBQ3BDLElBQUksUUFBUSxFQUFFLENBQUM7WUFDWCxPQUFPLENBQUMsU0FBUyxHQUFHLFFBQVEsQ0FBQyxJQUFJLENBQUM7WUFDbEMsT0FBTyxDQUFDLFFBQVEsR0FBRyxJQUFJLENBQUM7WUFDeEIsNkNBQTZDO1lBQzdDLElBQUksT0FBTyxDQUFDLFdBQVcsRUFBRSxDQUFDLFVBQVUsQ0FBQyxLQUFLLENBQUMsSUFBSSxRQUFRLENBQUMsSUFBSSxDQUFDLFdBQVcsRUFBRSxLQUFLLFFBQVEsRUFBRSxDQUFDO2dCQUN0RixPQUFPLENBQUMsY0FBYyxHQUFHLElBQUksQ0FBQztZQUNsQyxDQUFDO1FBQ0wsQ0FBQztRQUVELElBQUksSUFBSSxHQUFHLEVBQUUsQ0FBQztRQUNkLElBQUksQ0FBQztZQUNELElBQUksR0FBRyxNQUFNLE1BQU0sQ0FBQyxPQUFPLENBQUMsT0FBTyxDQUFDLEtBQUssRUFBRSxhQUFhLEVBQUUsT0FBTyxDQUFDLENBQUM7UUFDdkUsQ0FBQztRQUFDLE9BQU8sQ0FBTSxFQUFFLENBQUM7WUFDZCxNQUFNLElBQUksR0FBRyxPQUFPLENBQUMsY0FBYztnQkFDL0IsQ0FBQyxDQUFDLHdEQUF3RDtnQkFDMUQsQ0FBQyxDQUFDLEVBQUUsQ0FBQztZQUNULE1BQU0sSUFBSSxLQUFLLENBQUMsbUJBQW1CLENBQUEsQ0FBQyxhQUFELENBQUMsdUJBQUQsQ0FBQyxDQUFFLE9BQU8sS0FBSSxDQUFDLEdBQUcsSUFBSSxFQUFFLENBQUMsQ0FBQztRQUNqRSxDQUFDO1FBRUQsNkRBQTZEO1FBQzdELE1BQU0sSUFBSSxHQUFRLE1BQU0sTUFBTSxDQUFDLE9BQU8sQ0FBQyxPQUFPLENBQUMsS0FBSyxFQUFFLGlCQUFpQixDQUFDLENBQUM7UUFDekUsTUFBTSxLQUFLLEdBQUcsY0FBYyxDQUFDLElBQUksRUFBRSxJQUFJLENBQUMsQ0FBQztRQUN6QyxNQUFNLEtBQUssR0FBRyxrQkFBa0IsQ0FBQyxLQUFLLENBQUMsQ0FBQztRQUN4QyxNQUFNLGNBQWMsR0FBRyxLQUFLLENBQUMsSUFBSSxDQUFDLENBQUMsQ0FBTSxFQUFFLEVBQUUsQ0FBQyxDQUFDLENBQUMsSUFBSSxLQUFLLGdCQUFnQixDQUFDLENBQUM7UUFDM0UsTUFBTSxNQUFNLEdBQVEsRUFBRSxJQUFJLEVBQUUsSUFBSSxFQUFFLE1BQU0sRUFBRSxNQUFNLElBQUksSUFBSSxFQUFFLFlBQVksRUFBRSxVQUFVLEVBQUUsS0FBSyxFQUFFLGNBQWMsRUFBRSxDQUFDO1FBQzVHLElBQUksUUFBUSxFQUFFLENBQUM7WUFDWCxNQUFNLENBQUMsTUFBTSxHQUFHLE9BQU8sQ0FBQyxDQUFDLENBQUMsa0JBQWtCLENBQUMsQ0FBQyxDQUFDLFFBQVEsQ0FBQztZQUN4RCxNQUFNLENBQUMsUUFBUSxHQUFHLFFBQVEsQ0FBQyxHQUFHLENBQUM7WUFDL0IsTUFBTSxDQUFDLFlBQVksR0FBRyxRQUFRLENBQUMsSUFBSSxDQUFDO1lBQ3BDLE1BQU0sQ0FBQyxTQUFTLEdBQUcsVUFBVSxDQUFDLEtBQUssQ0FBQyxDQUFDO1lBQ3JDLE1BQU0sQ0FBQyxPQUFPLEdBQUcsY0FBYyxDQUFDLEtBQUssQ0FBQyxDQUFDO1lBQ3ZDLHVFQUF1RTtZQUN2RSxNQUFNLENBQUMsS0FBSyxHQUFHLFlBQVksQ0FBQyxLQUFLLEVBQUUsTUFBTSxJQUFJLElBQUksQ0FBQyxDQUFDO1FBQ3ZELENBQUM7UUFDRCxPQUFPLE1BQU0sQ0FBQztJQUNsQixDQUFDO0NBQ0osQ0FBQztBQUVGLE1BQU0sVUFBVSxHQUF3QjtJQUNwQyxJQUFJLEVBQUUsYUFBYTtJQUNuQixLQUFLLEVBQUUsTUFBTTtJQUNiLFdBQVcsRUFBRSxtRUFBbUU7SUFDaEYsTUFBTSxFQUFFO1FBQ0osSUFBSSxFQUFFLHdDQUF3QztLQUNqRDtJQUNELE1BQU0sRUFBRTtRQUNKLElBQUksRUFBRSxRQUFRO1FBQ2QsVUFBVSxFQUFFO1lBQ1IsSUFBSSxFQUFFLEVBQUUsSUFBSSxFQUFFLFFBQVEsRUFBRSxTQUFTLEVBQUUsQ0FBQyxFQUFFLFdBQVcsRUFBRSx3Q0FBd0MsRUFBRTtTQUNoRztRQUNELFFBQVEsRUFBRSxDQUFDLE1BQU0sQ0FBQztRQUNsQixvQkFBb0IsRUFBRSxLQUFLO0tBQzlCO0lBQ0QsS0FBSyxDQUFDLEdBQUcsQ0FBQyxNQUFNO1FBQ1osTUFBTSxHQUFHLEdBQUcsVUFBVSxDQUFDLE1BQU0sRUFBRSxNQUFNLEVBQUUsRUFBRSxDQUFDLENBQUMsSUFBSSxFQUFFLENBQUM7UUFDbEQsTUFBTSxNQUFNLEdBQUcsR0FBRyxLQUFLLFlBQVksQ0FBQyxDQUFDLENBQUMsV0FBVyxDQUFDLENBQUMsQ0FBQyxRQUFRLENBQUM7UUFDN0QsTUFBTSxJQUFJLEdBQUcsTUFBTSxLQUFLLFdBQVcsQ0FBQyxDQUFDLENBQUMsb0JBQW9CLEVBQUUsQ0FBQyxDQUFDLENBQUMsR0FBRyxDQUFDLEtBQUssQ0FBQyxHQUFHLENBQUMsQ0FBQyxHQUFHLENBQUMsQ0FBQyxFQUFFLEVBQUUsRUFBRSxDQUFDLEVBQUUsQ0FBQyxJQUFJLEVBQUUsQ0FBQyxDQUFDO1FBQ3JHLElBQUksQ0FBQyxJQUFJLENBQUMsTUFBTTtZQUFFLE1BQU0sSUFBSSxLQUFLLENBQUMsaUNBQWlDLENBQUMsQ0FBQztRQUNyRSxJQUFJLElBQUksQ0FBQyxJQUFJLENBQUMsQ0FBQyxFQUFFLEVBQUUsRUFBRSxDQUFDLENBQUMsRUFBRSxJQUFJLEVBQUUsS0FBSyxZQUFZLENBQUMsRUFBRSxDQUFDO1lBQ2hELE1BQU0sSUFBSSxLQUFLLENBQUMsK0NBQStDLENBQUMsQ0FBQztRQUNyRSxDQUFDO1FBQ0QsTUFBTSxNQUFNLENBQUMsT0FBTyxDQUFDLE9BQU8sQ0FBQyxLQUFLLEVBQUUsYUFBYSxFQUFFLEVBQUUsSUFBSSxFQUFFLElBQUksQ0FBQyxNQUFNLEtBQUssQ0FBQyxDQUFDLENBQUMsQ0FBQyxJQUFJLENBQUMsQ0FBQyxDQUFDLENBQUMsQ0FBQyxDQUFDLElBQUksRUFBRSxDQUFDLENBQUM7UUFDakcsT0FBTyxFQUFFLE9BQU8sRUFBRSxJQUFJLEVBQUUsTUFBTSxFQUFFLENBQUM7SUFDckMsQ0FBQztDQUNKLENBQUM7QUFFRixLQUFLLFVBQVUsY0FBYyxDQUFDLElBQStDO0lBQ3pFLE1BQU0sUUFBUSxHQUFHLE1BQU0sTUFBTSxDQUFDLE9BQU8sQ0FBQyxPQUFPLENBQUMsS0FBSyxFQUFFLGNBQWMsRUFBRSxJQUFJLENBQUMsQ0FBQztJQUMzRSxJQUFJLFFBQVEsS0FBSyxLQUFLLEVBQUUsQ0FBQztRQUNyQixNQUFNLElBQUksS0FBSyxDQUFDLGFBQWEsSUFBSSxDQUFDLElBQUksTUFBTSxJQUFJLENBQUMsSUFBSSxFQUFFLENBQUMsQ0FBQztJQUM3RCxDQUFDO0lBQ0QsT0FBTyxRQUFRLEtBQUssSUFBSSxDQUFDO0FBQzdCLENBQUM7QUFFRCxxQ0FBcUM7QUFDckMsS0FBSyxVQUFVLG1CQUFtQixDQUFDLElBQVksRUFBRSxJQUFZLEVBQUUsS0FBVTtJQUNyRSxNQUFNLEtBQUssR0FBRyx5Q0FBeUMsQ0FBQyxJQUFJLENBQUMsSUFBSSxDQUFDLENBQUM7SUFDbkUsTUFBTSxLQUFLLEdBQUcsTUFBTSxNQUFNLENBQUMsT0FBTyxDQUFDLE9BQU8sQ0FBQyxLQUFLLEVBQUUsc0JBQXNCLEVBQUU7UUFDdEUsSUFBSSxFQUFFLHNCQUFXLENBQUMsSUFBSTtRQUN0QixNQUFNLEVBQUUsdUJBQXVCO1FBQy9CLElBQUksRUFBRSxDQUFDLElBQUksRUFBRSxLQUFLLENBQUMsQ0FBQyxDQUFDLEtBQUssQ0FBQyxDQUFDLENBQUMsQ0FBQyxDQUFDLENBQUMsTUFBTSxFQUFFLEtBQUssQ0FBQyxDQUFDLENBQUMsS0FBSyxDQUFDLENBQUMsQ0FBQyxDQUFDLENBQUMsQ0FBQyxJQUFJLEVBQUUsS0FBSyxDQUFDO0tBQzFFLENBQUMsQ0FBQztJQUNILElBQUksQ0FBQSxLQUFLLGFBQUwsS0FBSyx1QkFBTCxLQUFLLENBQUUsRUFBRSxNQUFLLElBQUksSUFBSSxPQUFPLEtBQUssQ0FBQyxPQUFPLEtBQUssU0FBUyxFQUFFLENBQUM7UUFDM0QsTUFBTSxJQUFJLEtBQUssQ0FBQyxPQUFPLElBQUksTUFBTSxJQUFJLFdBQVcsQ0FBQSxLQUFLLGFBQUwsS0FBSyx1QkFBTCxLQUFLLENBQUUsS0FBSyxLQUFJLGdCQUFnQixFQUFFLENBQUMsQ0FBQztJQUN4RixDQUFDO0lBQ0QsSUFBSSxDQUFDLEtBQUssQ0FBQyxPQUFPO1FBQUUsTUFBTSxJQUFJLEtBQUssQ0FBQyxPQUFPLElBQUksTUFBTSxJQUFJLGVBQWUsQ0FBQyxDQUFDO0FBQzlFLENBQUM7QUFFRCxNQUFNLFFBQVEsR0FBd0I7SUFDbEMsSUFBSSxFQUFFLFdBQVc7SUFDakIsS0FBSyxFQUFFLFlBQVk7SUFDbkIsV0FBVyxFQUFFLG1EQUFtRDtJQUNoRSxNQUFNLEVBQUU7UUFDSixJQUFJLEVBQUUsb0JBQW9CO1FBQzFCLENBQUMsRUFBRSxNQUFNO1FBQ1QsQ0FBQyxFQUFFLE1BQU07UUFDVCxDQUFDLEVBQUUsTUFBTTtLQUNaO0lBQ0QsTUFBTSxFQUFFO1FBQ0osSUFBSSxFQUFFLFFBQVE7UUFDZCxVQUFVLEVBQUU7WUFDUixJQUFJLEVBQUUsRUFBRSxJQUFJLEVBQUUsUUFBUSxFQUFFLFdBQVcsRUFBRSxvQkFBb0IsRUFBRTtZQUMzRCxDQUFDLEVBQUUsRUFBRSxJQUFJLEVBQUUsUUFBUSxFQUFFLFdBQVcsRUFBRSxNQUFNLEVBQUU7WUFDMUMsQ0FBQyxFQUFFLEVBQUUsSUFBSSxFQUFFLFFBQVEsRUFBRSxXQUFXLEVBQUUsTUFBTSxFQUFFO1lBQzFDLENBQUMsRUFBRSxFQUFFLElBQUksRUFBRSxRQUFRLEVBQUUsV0FBVyxFQUFFLE1BQU0sRUFBRTtTQUM3QztRQUNELG9CQUFvQixFQUFFLEtBQUs7S0FDOUI7SUFDRCxLQUFLLENBQUMsR0FBRyxDQUFDLE1BQU07UUFDWixJQUFJLElBQUksR0FBRyxVQUFVLENBQUMsTUFBTSxFQUFFLE1BQU0sRUFBRSxFQUFFLENBQUMsQ0FBQztRQUMxQyxJQUFJLE1BQU0sR0FBRyxRQUFRLENBQUM7UUFDdEIsSUFBSSxDQUFDLElBQUksRUFBRSxDQUFDO1lBQ1IsTUFBTSxRQUFRLEdBQUcsb0JBQW9CLEVBQUUsQ0FBQztZQUN4QyxJQUFJLEdBQUcsUUFBUSxDQUFDLENBQUMsQ0FBQyxJQUFJLEVBQUUsQ0FBQztZQUN6QixNQUFNLEdBQUcsV0FBVyxDQUFDO1FBQ3pCLENBQUM7UUFDRCxJQUFJLENBQUMsSUFBSSxFQUFFLENBQUM7WUFDUixNQUFNLElBQUksS0FBSyxDQUFDLGtCQUFrQixDQUFDLENBQUM7UUFDeEMsQ0FBQztRQUNELE1BQU0sUUFBUSxHQUFHO1lBQ2IsQ0FBQyxFQUFFLFVBQVUsQ0FBQyxNQUFNLEVBQUUsR0FBRyxFQUFFLENBQUMsQ0FBQztZQUM3QixDQUFDLEVBQUUsVUFBVSxDQUFDLE1BQU0sRUFBRSxHQUFHLEVBQUUsQ0FBQyxDQUFDO1lBQzdCLENBQUMsRUFBRSxVQUFVLENBQUMsTUFBTSxFQUFFLEdBQUcsRUFBRSxDQUFDLENBQUM7U0FDaEMsQ0FBQztRQUNGLE1BQU0sUUFBUSxHQUFHLE1BQU0sY0FBYyxDQUFDLEVBQUUsSUFBSSxFQUFFLElBQUksRUFBRSxVQUFVLEVBQUUsSUFBSSxFQUFFLEVBQUUsS0FBSyxFQUFFLFFBQVEsRUFBRSxFQUFFLENBQUMsQ0FBQztRQUM3RixJQUFJLENBQUMsUUFBUTtZQUFFLE1BQU0sbUJBQW1CLENBQUMsSUFBSSxFQUFFLFVBQVUsRUFBRSxRQUFRLENBQUMsQ0FBQztRQUNyRSxPQUFPLEVBQUUsSUFBSSxFQUFFLE1BQU0sRUFBRSxJQUFJLEVBQUUsVUFBVSxFQUFFLFFBQVEsRUFBRSxPQUFPLEVBQUUsSUFBSSxFQUFFLENBQUM7SUFDdkUsQ0FBQztDQUNKLENBQUM7QUFFRixNQUFNLGNBQWMsR0FBd0I7SUFDeEMsSUFBSSxFQUFFLGtCQUFrQjtJQUN4QixLQUFLLEVBQUUsWUFBWTtJQUNuQixXQUFXLEVBQUUsMENBQTBDO0lBQ3ZELE1BQU0sRUFBRTtRQUNKLElBQUksRUFBRSxvQkFBb0I7UUFDMUIsQ0FBQyxFQUFFLE1BQU07UUFDVCxDQUFDLEVBQUUsTUFBTTtRQUNULENBQUMsRUFBRSxNQUFNO0tBQ1o7SUFDRCxNQUFNLEVBQUU7UUFDSixJQUFJLEVBQUUsUUFBUTtRQUNkLFVBQVUsRUFBRTtZQUNSLElBQUksRUFBRSxFQUFFLElBQUksRUFBRSxRQUFRLEVBQUUsV0FBVyxFQUFFLG9CQUFvQixFQUFFO1lBQzNELENBQUMsRUFBRSxFQUFFLElBQUksRUFBRSxRQUFRLEVBQUUsV0FBVyxFQUFFLE1BQU0sRUFBRTtZQUMxQyxDQUFDLEVBQUUsRUFBRSxJQUFJLEVBQUUsUUFBUSxFQUFFLFdBQVcsRUFBRSxNQUFNLEVBQUU7WUFDMUMsQ0FBQyxFQUFFLEVBQUUsSUFBSSxFQUFFLFFBQVEsRUFBRSxXQUFXLEVBQUUsTUFBTSxFQUFFO1NBQzdDO1FBQ0Qsb0JBQW9CLEVBQUUsS0FBSztLQUM5QjtJQUNELEtBQUssQ0FBQyxHQUFHLENBQUMsTUFBTTtRQUNaLElBQUksSUFBSSxHQUFHLFVBQVUsQ0FBQyxNQUFNLEVBQUUsTUFBTSxFQUFFLEVBQUUsQ0FBQyxDQUFDO1FBQzFDLElBQUksTUFBTSxHQUFHLFFBQVEsQ0FBQztRQUN0QixJQUFJLENBQUMsSUFBSSxFQUFFLENBQUM7WUFDUixNQUFNLFFBQVEsR0FBRyxvQkFBb0IsRUFBRSxDQUFDO1lBQ3hDLElBQUksR0FBRyxRQUFRLENBQUMsQ0FBQyxDQUFDLElBQUksRUFBRSxDQUFDO1lBQ3pCLE1BQU0sR0FBRyxXQUFXLENBQUM7UUFDekIsQ0FBQztRQUNELElBQUksQ0FBQyxJQUFJLEVBQUUsQ0FBQztZQUNSLE1BQU0sSUFBSSxLQUFLLENBQUMsa0JBQWtCLENBQUMsQ0FBQztRQUN4QyxDQUFDO1FBQ0QsTUFBTSxRQUFRLEdBQUc7WUFDYixDQUFDLEVBQUUsVUFBVSxDQUFDLE1BQU0sRUFBRSxHQUFHLEVBQUUsQ0FBQyxDQUFDO1lBQzdCLENBQUMsRUFBRSxVQUFVLENBQUMsTUFBTSxFQUFFLEdBQUcsRUFBRSxDQUFDLENBQUM7WUFDN0IsQ0FBQyxFQUFFLFVBQVUsQ0FBQyxNQUFNLEVBQUUsR0FBRyxFQUFFLENBQUMsQ0FBQztTQUNoQyxDQUFDO1FBQ0YsTUFBTSxNQUFNLEdBQUcsTUFBTSxNQUFNLENBQUMsT0FBTyxDQUFDLE9BQU8sQ0FBQyxLQUFLLEVBQUUsc0JBQXNCLEVBQUU7WUFDdkUsSUFBSSxFQUFFLHNCQUFXLENBQUMsSUFBSTtZQUN0QixNQUFNLEVBQUUsVUFBVTtZQUNsQixJQUFJLEVBQUUsQ0FBQyxJQUFJLEVBQUUsUUFBUSxDQUFDO1NBQ3pCLENBQUMsQ0FBQztRQUNILE9BQU8sRUFBRSxJQUFJLEVBQUUsTUFBTSxFQUFFLFFBQVEsRUFBRSxZQUFZLEVBQUUsTUFBTSxFQUFFLENBQUM7SUFDNUQsQ0FBQztDQUNKLENBQUM7QUFFRixNQUFNLGVBQWUsR0FBd0I7SUFDekMsSUFBSSxFQUFFLGtCQUFrQjtJQUN4QixLQUFLLEVBQUUsWUFBWTtJQUNuQixXQUFXLEVBQ1AsZ0RBQWdEO1FBQ2hELDREQUE0RDtRQUM1RCx5RUFBeUU7UUFDekUsNkVBQTZFO1FBQzdFLHNGQUFzRjtRQUN0RiwwRUFBMEU7UUFDMUUsa0RBQWtEO0lBQ3RELE1BQU0sRUFBRTtRQUNKLElBQUksRUFBRSwyQkFBMkI7UUFDakMsSUFBSSxFQUFFLHFDQUFxQztRQUMzQyxLQUFLLEVBQUUsYUFBYTtRQUNwQixJQUFJLEVBQUUsMkVBQTJFO1FBQ2pGLElBQUksRUFBRSx5Q0FBeUM7S0FDbEQ7SUFDRCxNQUFNLEVBQUU7UUFDSixJQUFJLEVBQUUsUUFBUTtRQUNkLFVBQVUsRUFBRTtZQUNSLElBQUksRUFBRSxFQUFFLElBQUksRUFBRSxRQUFRLEVBQUUsV0FBVyxFQUFFLDJCQUEyQixFQUFFO1lBQ2xFLElBQUksRUFBRSxFQUFFLElBQUksRUFBRSxRQUFRLEVBQUUsV0FBVyxFQUFFLHFDQUFxQyxFQUFFO1lBQzVFLEtBQUssRUFBRSxFQUFFLFdBQVcsRUFBRSxLQUFLLEVBQUU7WUFDN0IsSUFBSSxFQUFFLEVBQUUsSUFBSSxFQUFFLFFBQVEsRUFBRSxXQUFXLEVBQUUsY0FBYyxFQUFFO1lBQ3JELElBQUksRUFBRSxFQUFFLElBQUksRUFBRSxRQUFRLEVBQUUsV0FBVyxFQUFFLG9CQUFvQixFQUFFO1NBQzlEO1FBQ0QsUUFBUSxFQUFFLENBQUMsTUFBTSxDQUFDO1FBQ2xCLG9CQUFvQixFQUFFLEtBQUs7S0FDOUI7SUFDRCxLQUFLLENBQUMsR0FBRyxDQUFDLE1BQU07UUFDWixJQUFJLElBQUksR0FBRyxVQUFVLENBQUMsTUFBTSxFQUFFLE1BQU0sRUFBRSxFQUFFLENBQUMsQ0FBQztRQUMxQyxJQUFJLE1BQU0sR0FBRyxRQUFRLENBQUM7UUFDdEIsSUFBSSxDQUFDLElBQUksRUFBRSxDQUFDO1lBQ1IsTUFBTSxRQUFRLEdBQUcsb0JBQW9CLEVBQUUsQ0FBQztZQUN4QyxJQUFJLEdBQUcsUUFBUSxDQUFDLENBQUMsQ0FBQyxJQUFJLEVBQUUsQ0FBQztZQUN6QixNQUFNLEdBQUcsV0FBVyxDQUFDO1FBQ3pCLENBQUM7UUFDRCxJQUFJLENBQUMsSUFBSSxFQUFFLENBQUM7WUFDUixNQUFNLElBQUksS0FBSyxDQUFDLGtCQUFrQixDQUFDLENBQUM7UUFDeEMsQ0FBQztRQUNELE1BQU0sSUFBSSxHQUFHLFVBQVUsQ0FBQyxNQUFNLEVBQUUsTUFBTSxFQUFFLEVBQUUsQ0FBQyxDQUFDLElBQUksRUFBRSxDQUFDO1FBQ25ELElBQUksQ0FBQyxJQUFJLEVBQUUsQ0FBQztZQUNSLE1BQU0sSUFBSSxLQUFLLENBQUMsNENBQTRDLENBQUMsQ0FBQztRQUNsRSxDQUFDO1FBRUQsSUFBSSxJQUFTLENBQUM7UUFDZCxJQUFJLENBQUEsTUFBTSxhQUFOLE1BQU0sdUJBQU4sTUFBTSxDQUFFLElBQUksS0FBSSxPQUFPLE1BQU0sQ0FBQyxJQUFJLEtBQUssUUFBUSxFQUFFLENBQUM7WUFDbEQsSUFBSSxHQUFHLE1BQU0sQ0FBQyxJQUFJLENBQUM7UUFDdkIsQ0FBQzthQUFNLENBQUM7WUFDSixNQUFNLFlBQVksR0FBRyxVQUFVLENBQUMsTUFBTSxFQUFFLE1BQU0sRUFBRSxFQUFFLENBQUMsQ0FBQyxJQUFJLEVBQUUsQ0FBQztZQUMzRCxNQUFNLEtBQUssR0FBRyxNQUFNLGFBQU4sTUFBTSx1QkFBTixNQUFNLENBQUUsS0FBSyxDQUFDO1lBQzVCLE1BQU0sSUFBSSxHQUFHLFlBQVksSUFBSSxhQUFhLENBQUMsS0FBSyxDQUFDLENBQUM7WUFDbEQsSUFBSSxHQUFHLElBQUksQ0FBQyxDQUFDLENBQUMsRUFBRSxJQUFJLEVBQUUsS0FBSyxFQUFFLENBQUMsQ0FBQyxDQUFDLEVBQUUsS0FBSyxFQUFFLENBQUM7UUFDOUMsQ0FBQztRQUVELElBQUksQ0FBQyxNQUFNLENBQUMsU0FBUyxDQUFDLGNBQWMsQ0FBQyxJQUFJLENBQUMsSUFBSSxFQUFFLE9BQU8sQ0FBQyxJQUFJLElBQUksQ0FBQyxLQUFLLEtBQUssU0FBUyxFQUFFLENBQUM7WUFDbkYsTUFBTSxJQUFJLEtBQUssQ0FBQyw0QkFBNEIsQ0FBQyxDQUFDO1FBQ2xELENBQUM7UUFDRCxNQUFNLElBQUksR0FBRyxNQUFNLE1BQU0sQ0FBQyxPQUFPLENBQUMsT0FBTyxDQUFDLEtBQUssRUFBRSxpQkFBaUIsQ0FBQyxDQUFDO1FBQ3BFLElBQUksQ0FBQyxjQUFjLENBQUMsSUFBSSxFQUFFLElBQUksQ0FBQztZQUFFLE1BQU0sSUFBSSxLQUFLLENBQUMsb0JBQW9CLElBQUksRUFBRSxDQUFDLENBQUM7UUFDN0UsTUFBTSxRQUFRLEdBQUcsTUFBTSxjQUFjLENBQUMsRUFBRSxJQUFJLEVBQUUsSUFBSSxFQUFFLElBQUksRUFBRSxDQUFDLENBQUM7UUFDNUQsTUFBTSxNQUFNLEdBQUcsQ0FBQyxRQUFRLElBQUkscURBQXFELENBQUMsSUFBSSxDQUFDLElBQUksQ0FBQyxDQUFDO1FBQzdGLElBQUksTUFBTTtZQUFFLE1BQU0sbUJBQW1CLENBQUMsSUFBSSxFQUFFLElBQUksRUFBRSxJQUFJLENBQUMsS0FBSyxDQUFDLENBQUM7UUFDOUQsT0FBTyxFQUFFLElBQUksRUFBRSxNQUFNLEVBQUUsSUFBSSxFQUFFLElBQUksRUFBRSxPQUFPLEVBQUUsSUFBSSxFQUFFLFFBQVEsRUFBRSxNQUFNLEVBQUUsQ0FBQztJQUN6RSxDQUFDO0NBQ0osQ0FBQztBQUVGLHlEQUF5RDtBQUN6RCxTQUFTLGFBQWEsQ0FBQyxLQUFVO0lBQzdCLElBQUksQ0FBQyxLQUFLLElBQUksT0FBTyxLQUFLLEtBQUssUUFBUSxJQUFJLEtBQUssQ0FBQyxPQUFPLENBQUMsS0FBSyxDQUFDO1FBQUUsT0FBTyxFQUFFLENBQUM7SUFDM0UsTUFBTSxJQUFJLEdBQUcsTUFBTSxDQUFDLElBQUksQ0FBQyxLQUFLLENBQUMsQ0FBQyxJQUFJLEVBQUUsQ0FBQztJQUN2QyxNQUFNLFNBQVMsR0FBRyxJQUFJLENBQUMsTUFBTSxHQUFHLENBQUMsSUFBSSxJQUFJLENBQUMsS0FBSyxDQUFDLENBQUMsR0FBRyxFQUFFLEVBQUUsQ0FBQyxPQUFRLEtBQWEsQ0FBQyxHQUFHLENBQUMsS0FBSyxRQUFRLENBQUMsQ0FBQztJQUNsRyxJQUFJLENBQUMsU0FBUztRQUFFLE9BQU8sRUFBRSxDQUFDO0lBQzFCLElBQUksSUFBSSxDQUFDLElBQUksQ0FBQyxHQUFHLENBQUMsS0FBSyxPQUFPO1FBQUUsT0FBTyxTQUFTLENBQUM7SUFDakQsSUFBSSxJQUFJLENBQUMsSUFBSSxDQUFDLEdBQUcsQ0FBQyxLQUFLLEtBQUs7UUFBRSxPQUFPLFNBQVMsQ0FBQztJQUMvQyxJQUFJLElBQUksQ0FBQyxJQUFJLENBQUMsR0FBRyxDQUFDLEtBQUssY0FBYztRQUFFLE9BQU8sU0FBUyxDQUFDO0lBQ3hELElBQUksSUFBSSxDQUFDLElBQUksQ0FBQyxHQUFHLENBQUMsS0FBSyxTQUFTO1FBQUUsT0FBTyxVQUFVLENBQUM7SUFDcEQsT0FBTyxFQUFFLENBQUM7QUFDZCxDQUFDO0FBRUQsTUFBTSxxQkFBcUIsR0FBd0I7SUFDL0MsSUFBSSxFQUFFLHlCQUF5QjtJQUMvQixLQUFLLEVBQUUsWUFBWTtJQUNuQixXQUFXLEVBQ1AsK0NBQStDO1FBQy9DLGtDQUFrQztRQUNsQyxnREFBZ0Q7UUFDaEQsb0VBQW9FO0lBQ3hFLE1BQU0sRUFBRTtRQUNKLElBQUksRUFBRSxvQkFBb0I7UUFDMUIsU0FBUyxFQUFFLDZDQUE2QztRQUN4RCxJQUFJLEVBQUUsNkNBQTZDO1FBQ25ELEtBQUssRUFBRSwrQ0FBK0M7S0FDekQ7SUFDRCxNQUFNLEVBQUU7UUFDSixJQUFJLEVBQUUsUUFBUTtRQUNkLFVBQVUsRUFBRTtZQUNSLElBQUksRUFBRSxFQUFFLElBQUksRUFBRSxRQUFRLEVBQUUsV0FBVyxFQUFFLG9CQUFvQixFQUFFO1lBQzNELFNBQVMsRUFBRSxFQUFFLElBQUksRUFBRSxRQUFRLEVBQUUsV0FBVyxFQUFFLG9CQUFvQixFQUFFO1lBQ2hFLElBQUksRUFBRSxFQUFFLElBQUksRUFBRSxRQUFRLEVBQUUsV0FBVyxFQUFFLEtBQUssRUFBRTtZQUM1QyxLQUFLLEVBQUUsRUFBRSxXQUFXLEVBQUUsS0FBSyxFQUFFO1NBQ2hDO1FBQ0QsUUFBUSxFQUFFLENBQUMsTUFBTSxDQUFDO1FBQ2xCLG9CQUFvQixFQUFFLEtBQUs7S0FDOUI7SUFDRCxLQUFLLENBQUMsR0FBRyxDQUFDLE1BQU07UUFDWixJQUFJLElBQUksR0FBRyxVQUFVLENBQUMsTUFBTSxFQUFFLE1BQU0sRUFBRSxFQUFFLENBQUMsQ0FBQztRQUMxQyxJQUFJLE1BQU0sR0FBRyxRQUFRLENBQUM7UUFDdEIsSUFBSSxDQUFDLElBQUksRUFBRSxDQUFDO1lBQ1IsTUFBTSxRQUFRLEdBQUcsb0JBQW9CLEVBQUUsQ0FBQztZQUN4QyxJQUFJLEdBQUcsUUFBUSxDQUFDLENBQUMsQ0FBQyxJQUFJLEVBQUUsQ0FBQztZQUN6QixNQUFNLEdBQUcsV0FBVyxDQUFDO1FBQ3pCLENBQUM7UUFDRCxJQUFJLENBQUMsSUFBSSxFQUFFLENBQUM7WUFDUixNQUFNLElBQUksS0FBSyxDQUFDLGtCQUFrQixDQUFDLENBQUM7UUFDeEMsQ0FBQztRQUNELE1BQU0sU0FBUyxHQUFHLFVBQVUsQ0FBQyxNQUFNLEVBQUUsV0FBVyxFQUFFLEVBQUUsQ0FBQyxDQUFDLElBQUksRUFBRSxDQUFDO1FBQzdELE1BQU0sSUFBSSxHQUFHLFVBQVUsQ0FBQyxNQUFNLEVBQUUsTUFBTSxFQUFFLEVBQUUsQ0FBQyxDQUFDLElBQUksRUFBRSxDQUFDO1FBQ25ELElBQUksQ0FBQyxJQUFJLEVBQUUsQ0FBQztZQUNSLE1BQU0sSUFBSSxLQUFLLENBQUMsV0FBVyxDQUFDLENBQUM7UUFDakMsQ0FBQztRQUNELE1BQU0sTUFBTSxHQUFRLE1BQU0sTUFBTSxDQUFDLE9BQU8sQ0FBQyxPQUFPLENBQUMsS0FBSyxFQUFFLHNCQUFzQixFQUFFO1lBQzVFLElBQUksRUFBRSxzQkFBVyxDQUFDLElBQUk7WUFDdEIsTUFBTSxFQUFFLGlCQUFpQjtZQUN6QixJQUFJLEVBQUUsQ0FBQyxJQUFJLEVBQUUsU0FBUyxFQUFFLElBQUksRUFBRSxNQUFNLGFBQU4sTUFBTSx1QkFBTixNQUFNLENBQUUsS0FBSyxDQUFDO1NBQy9DLENBQUMsQ0FBQztRQUNILElBQUksQ0FBQyxNQUFNLElBQUksTUFBTSxDQUFDLEVBQUUsS0FBSyxJQUFJLEVBQUUsQ0FBQztZQUNoQyxNQUFNLElBQUksS0FBSyxDQUNYLFlBQVksTUFBTSxJQUFJLE1BQU0sQ0FBQyxLQUFLLENBQUMsQ0FBQyxDQUFDLE1BQU0sQ0FBQyxLQUFLLENBQUMsQ0FBQyxDQUFDLE1BQU0sRUFBRSxDQUMvRCxDQUFDO1FBQ04sQ0FBQztRQUNELE9BQU8sRUFBRSxJQUFJLEVBQUUsTUFBTSxFQUFFLFlBQVksRUFBRSxNQUFNLEVBQUUsQ0FBQztJQUNsRCxDQUFDO0NBQ0osQ0FBQztBQWNGLEtBQUssVUFBVSx3QkFBd0I7SUFDbkMsTUFBTSxJQUFJLEdBQVUsTUFBTSxNQUFNLENBQUMsT0FBTyxDQUFDLE9BQU8sQ0FBQyxLQUFLLEVBQUUsa0JBQWtCLENBQUMsQ0FBQztJQUM1RSxNQUFNLEtBQUssR0FBOEIsRUFBRSxDQUFDO0lBQzVDLE1BQU0sS0FBSyxHQUFHLElBQUksR0FBRyxFQUFVLENBQUM7SUFDaEMsS0FBSyxNQUFNLElBQUksSUFBSSxJQUFJLElBQUksRUFBRSxFQUFFLENBQUM7UUFDNUIsSUFBSSxJQUFJLElBQUksSUFBSSxDQUFDLEdBQUc7WUFBRSxLQUFLLENBQUMsTUFBTSxDQUFDLElBQUksQ0FBQyxHQUFHLENBQUMsQ0FBQyxHQUFHLE1BQU0sQ0FBQyxJQUFJLENBQUMsSUFBSSxJQUFJLEVBQUUsQ0FBQyxDQUFDO1FBQ3hFLElBQUksSUFBSSxJQUFJLElBQUksQ0FBQyxJQUFJO1lBQUUsS0FBSyxDQUFDLEdBQUcsQ0FBQyxNQUFNLENBQUMsSUFBSSxDQUFDLElBQUksQ0FBQyxDQUFDLENBQUM7SUFDeEQsQ0FBQztJQUNELE9BQU8sRUFBRSxLQUFLLEVBQUUsS0FBSyxFQUFFLENBQUM7QUFDNUIsQ0FBQztBQUVELDZEQUE2RDtBQUM3RCxTQUFTLGlCQUFpQixDQUFDLElBQVMsRUFBRSxVQUErQjtJQUNqRSxNQUFNLEdBQUcsR0FBRyxNQUFNLENBQUMsQ0FBQSxJQUFJLGFBQUosSUFBSSx1QkFBSixJQUFJLENBQUUsSUFBSSxLQUFJLEVBQUUsQ0FBQyxDQUFDLElBQUksRUFBRSxDQUFDO0lBQzVDLElBQUksSUFBSSxhQUFKLElBQUksdUJBQUosSUFBSSxDQUFFLFFBQVEsRUFBRSxDQUFDO1FBQ2pCLE9BQU8sVUFBVSxDQUFDLEtBQUssQ0FBQyxHQUFHLENBQUMsSUFBSSxHQUFHLENBQUM7SUFDeEMsQ0FBQztJQUNELE9BQU8sR0FBRyxJQUFJLE1BQU0sQ0FBQyxDQUFBLElBQUksYUFBSixJQUFJLHVCQUFKLElBQUksQ0FBRSxJQUFJLEtBQUksRUFBRSxDQUFDLENBQUMsSUFBSSxFQUFFLENBQUM7QUFDbEQsQ0FBQztBQUVELDRCQUE0QjtBQUM1QixTQUFTLGlCQUFpQixDQUFDLENBQVMsRUFBRSxDQUFTO0lBQzNDLElBQUksQ0FBQyxDQUFDLElBQUksQ0FBQyxDQUFDO1FBQUUsT0FBTyxLQUFLLENBQUM7SUFDM0IsSUFBSSxDQUFDLEtBQUssQ0FBQztRQUFFLE9BQU8sSUFBSSxDQUFDO0lBQ3pCLE1BQU0sS0FBSyxHQUFHLENBQUMsQ0FBUyxFQUFFLEVBQUUsQ0FBQyxDQUFDLENBQUMsQ0FBQyxVQUFVLENBQUMsS0FBSyxDQUFDLENBQUMsQ0FBQyxDQUFDLENBQUMsQ0FBQyxLQUFLLENBQUMsQ0FBQyxDQUFDLENBQUMsQ0FBQyxDQUFDLENBQUMsQ0FBQyxDQUFDO0lBQ3BFLE9BQU8sS0FBSyxDQUFDLENBQUMsQ0FBQyxDQUFDLFdBQVcsRUFBRSxLQUFLLEtBQUssQ0FBQyxDQUFDLENBQUMsQ0FBQyxXQUFXLEVBQUUsQ0FBQztBQUM3RCxDQUFDO0FBRUQseUVBQXlFO0FBQ3pFLFNBQVMsY0FBYyxDQUNuQixLQUFZLEVBQ1osSUFBWSxFQUNaLFVBQStCO0lBRS9CLE1BQU0sQ0FBQyxHQUFHLE1BQU0sQ0FBQyxJQUFJLGFBQUosSUFBSSxjQUFKLElBQUksR0FBSSxFQUFFLENBQUMsQ0FBQyxJQUFJLEVBQUUsQ0FBQztJQUNwQyxJQUFJLENBQUMsQ0FBQztRQUFFLE9BQU8sSUFBSSxDQUFDO0lBQ3BCLElBQUksT0FBTyxDQUFDLElBQUksQ0FBQyxDQUFDLENBQUMsRUFBRSxDQUFDO1FBQ2xCLE1BQU0sS0FBSyxHQUFHLFFBQVEsQ0FBQyxDQUFDLEVBQUUsRUFBRSxDQUFDLENBQUM7UUFDOUIsT0FBTyxLQUFLLENBQUMsS0FBSyxDQUFDLENBQUMsQ0FBQyxDQUFDLEVBQUUsS0FBSyxFQUFFLElBQUksRUFBRSxLQUFLLENBQUMsS0FBSyxDQUFDLEVBQUUsVUFBVSxFQUFFLENBQUMsRUFBRSxDQUFDLENBQUMsQ0FBQyxJQUFJLENBQUM7SUFDOUUsQ0FBQztJQUNELE1BQU0sSUFBSSxHQUFtQyxFQUFFLENBQUM7SUFDaEQsS0FBSyxDQUFDLE9BQU8sQ0FBQyxDQUFDLElBQVMsRUFBRSxLQUFhLEVBQUUsRUFBRTtRQUN2QyxNQUFNLFFBQVEsR0FBRyxDQUFBLElBQUksYUFBSixJQUFJLHVCQUFKLElBQUksQ0FBRSxRQUFRO1lBQzNCLENBQUMsQ0FBQyxDQUFDLFVBQVUsQ0FBQyxLQUFLLENBQUMsTUFBTSxDQUFDLElBQUksQ0FBQyxJQUFJLElBQUksRUFBRSxDQUFDLENBQUMsSUFBSSxJQUFJLENBQUMsSUFBSSxDQUFDO1lBQzFELENBQUMsQ0FBQyxJQUFJLGFBQUosSUFBSSx1QkFBSixJQUFJLENBQUUsSUFBSSxDQUFDO1FBQ2pCLElBQ0ksQ0FBQSxJQUFJLGFBQUosSUFBSSx1QkFBSixJQUFJLENBQUUsSUFBSSxNQUFLLENBQUM7WUFDaEIsQ0FBQSxJQUFJLGFBQUosSUFBSSx1QkFBSixJQUFJLENBQUUsSUFBSSxNQUFLLENBQUM7WUFDaEIsaUJBQWlCLENBQUMsTUFBTSxDQUFDLFFBQVEsSUFBSSxFQUFFLENBQUMsRUFBRSxDQUFDLENBQUM7WUFDNUMsaUJBQWlCLENBQUMsTUFBTSxDQUFDLENBQUEsSUFBSSxhQUFKLElBQUksdUJBQUosSUFBSSxDQUFFLElBQUksS0FBSSxFQUFFLENBQUMsRUFBRSxDQUFDLENBQUMsRUFDaEQsQ0FBQztZQUNDLElBQUksQ0FBQyxJQUFJLENBQUMsRUFBRSxLQUFLLEVBQUUsSUFBSSxFQUFFLENBQUMsQ0FBQztRQUMvQixDQUFDO0lBQ0wsQ0FBQyxDQUFDLENBQUM7SUFDSCxPQUFPLElBQUksQ0FBQyxNQUFNLENBQUMsQ0FBQyxDQUFDLEVBQUUsS0FBSyxFQUFFLElBQUksQ0FBQyxDQUFDLENBQUMsQ0FBQyxLQUFLLEVBQUUsSUFBSSxFQUFFLElBQUksQ0FBQyxDQUFDLENBQUMsQ0FBQyxJQUFJLEVBQUUsVUFBVSxFQUFFLElBQUksQ0FBQyxNQUFNLEVBQUUsQ0FBQyxDQUFDLENBQUMsSUFBSSxDQUFDO0FBQ3RHLENBQUM7QUFFRCw0QkFBNEI7QUFDNUIsU0FBUyxrQkFBa0IsQ0FBQyxLQUFZLEVBQUUsVUFBK0I7SUFDckUsT0FBTyxLQUFLO1NBQ1AsR0FBRyxDQUFDLENBQUMsSUFBUyxFQUFFLEtBQWEsRUFBRSxFQUFFO1FBQzlCLE1BQU0sSUFBSSxHQUFHLENBQUEsSUFBSSxhQUFKLElBQUksdUJBQUosSUFBSSxDQUFFLFFBQVE7WUFDdkIsQ0FBQyxDQUFDLENBQUMsVUFBVSxDQUFDLEtBQUssQ0FBQyxNQUFNLENBQUMsSUFBSSxDQUFDLElBQUksSUFBSSxFQUFFLENBQUMsQ0FBQyxJQUFJLElBQUksQ0FBQyxJQUFJLENBQUM7WUFDMUQsQ0FBQyxDQUFDLENBQUMsQ0FBQSxJQUFJLGFBQUosSUFBSSx1QkFBSixJQUFJLENBQUUsSUFBSSxNQUFJLElBQUksYUFBSixJQUFJLHVCQUFKLElBQUksQ0FBRSxJQUFJLENBQUEsSUFBSSxHQUFHLENBQUMsQ0FBQztRQUN4QyxPQUFPLEdBQUcsS0FBSyxJQUFJLElBQUksRUFBRSxDQUFDO0lBQzlCLENBQUMsQ0FBQztTQUNELElBQUksQ0FBQyxJQUFJLENBQUMsSUFBSSxPQUFPLENBQUM7QUFDL0IsQ0FBQztBQUlELFNBQVMsZ0JBQWdCLENBQUMsSUFBUyxFQUFFLFVBQWtCLEVBQUUsR0FBa0I7SUFDdkUsSUFBSSxDQUFDLElBQUk7UUFBRSxPQUFPO0lBQ2xCLE1BQU0sSUFBSSxHQUFHLFNBQVMsQ0FBUyxJQUFJLENBQUMsSUFBSSxFQUFFLEVBQUUsQ0FBQyxDQUFDO0lBQzlDLE1BQU0sSUFBSSxHQUFHLFNBQVMsQ0FBUyxJQUFJLENBQUMsSUFBSSxFQUFFLEVBQUUsQ0FBQyxDQUFDO0lBQzlDLE1BQU0sSUFBSSxHQUFHLFVBQVUsQ0FBQyxDQUFDLENBQUMsR0FBRyxVQUFVLElBQUksSUFBSSxFQUFFLENBQUMsQ0FBQyxDQUFDLElBQUksQ0FBQztJQUN6RCxHQUFHLENBQUMsSUFBSSxDQUFDLEVBQUUsSUFBSSxFQUFFLElBQUksRUFBRSxJQUFJLEVBQUUsSUFBSSxFQUFFLENBQUMsQ0FBQztJQUNyQyxLQUFLLE1BQU0sS0FBSyxJQUFJLENBQUMsSUFBSSxDQUFDLFFBQVEsSUFBSSxFQUFFLENBQUM7UUFBRSxnQkFBZ0IsQ0FBQyxLQUFLLEVBQUUsSUFBSSxFQUFFLEdBQUcsQ0FBQyxDQUFDO0FBQ2xGLENBQUM7QUFFRCxrRUFBa0U7QUFDbEUsU0FBUyxjQUFjLENBQUMsSUFBUyxFQUFFLElBQVk7SUFDM0MsTUFBTSxDQUFDLEdBQUcsTUFBTSxDQUFDLElBQUksSUFBSSxFQUFFLENBQUMsQ0FBQyxJQUFJLEVBQUUsQ0FBQztJQUNwQyxJQUFJLENBQUMsQ0FBQztRQUFFLE9BQU8sSUFBSSxDQUFDO0lBQ3BCLE1BQU0sR0FBRyxHQUFrQixFQUFFLENBQUM7SUFDOUIsZ0JBQWdCLENBQUMsSUFBSSxFQUFFLEVBQUUsRUFBRSxHQUFHLENBQUMsQ0FBQztJQUNoQyxNQUFNLEtBQUssR0FBRyxHQUFHLENBQUMsSUFBSSxDQUFDLENBQUMsSUFBSSxFQUFFLEVBQUUsQ0FBQyxJQUFJLENBQUMsSUFBSSxLQUFLLENBQUMsQ0FBQyxDQUFDO0lBQ2xELElBQUksS0FBSztRQUFFLE9BQU8sRUFBRSxHQUFHLEVBQUUsS0FBSyxFQUFFLEdBQUcsRUFBRSxNQUFNLEVBQUUsVUFBVSxFQUFFLENBQUMsRUFBRSxDQUFDO0lBQzdELE1BQU0sTUFBTSxHQUFHLEdBQUcsQ0FBQyxJQUFJLENBQUMsQ0FBQyxJQUFJLEVBQUUsRUFBRSxDQUFDLElBQUksQ0FBQyxJQUFJLEtBQUssQ0FBQyxDQUFDLENBQUM7SUFDbkQsSUFBSSxNQUFNO1FBQUUsT0FBTyxFQUFFLEdBQUcsRUFBRSxNQUFNLEVBQUUsR0FBRyxFQUFFLE1BQU0sRUFBRSxVQUFVLEVBQUUsQ0FBQyxFQUFFLENBQUM7SUFDL0QsTUFBTSxRQUFRLEdBQUcsR0FBRyxDQUFDLE1BQU0sQ0FBQyxDQUFDLElBQUksRUFBRSxFQUFFLENBQUMsSUFBSSxDQUFDLElBQUksQ0FBQyxRQUFRLENBQUMsSUFBSSxDQUFDLEVBQUUsQ0FBQyxDQUFDLENBQUM7SUFDbkUsSUFBSSxRQUFRLENBQUMsTUFBTTtRQUFFLE9BQU8sRUFBRSxHQUFHLEVBQUUsUUFBUSxDQUFDLENBQUMsQ0FBQyxFQUFFLEdBQUcsRUFBRSxhQUFhLEVBQUUsVUFBVSxFQUFFLFFBQVEsQ0FBQyxNQUFNLEVBQUUsQ0FBQztJQUNsRyxNQUFNLE1BQU0sR0FBRyxHQUFHLENBQUMsTUFBTSxDQUFDLENBQUMsSUFBSSxFQUFFLEVBQUUsQ0FBQyxJQUFJLENBQUMsSUFBSSxLQUFLLENBQUMsQ0FBQyxDQUFDO0lBQ3JELElBQUksTUFBTSxDQUFDLE1BQU07UUFBRSxPQUFPLEVBQUUsR0FBRyxFQUFFLE1BQU0sQ0FBQyxDQUFDLENBQUMsRUFBRSxHQUFHLEVBQUUsTUFBTSxFQUFFLFVBQVUsRUFBRSxNQUFNLENBQUMsTUFBTSxFQUFFLENBQUM7SUFDckYsT0FBTyxJQUFJLENBQUM7QUFDaEIsQ0FBQztBQUVELDJGQUEyRjtBQUMzRixLQUFLLFVBQVUsa0JBQWtCLENBQzdCLEdBQVcsRUFDWCxZQUFvQjtJQUVwQixNQUFNLE1BQU0sR0FBVSxNQUFNLE1BQU0sQ0FBQyxPQUFPLENBQUMsT0FBTyxDQUFDLFFBQVEsRUFBRSxjQUFjLEVBQUUsRUFBRSxPQUFPLEVBQUUsR0FBRyxFQUFFLENBQUMsQ0FBQztJQUMvRixNQUFNLEdBQUcsR0FBRyxDQUFDLE1BQU0sSUFBSSxFQUFFLENBQUMsQ0FBQyxJQUFJLENBQUMsQ0FBQyxLQUFVLEVBQUUsRUFBRSxDQUFDLEtBQUssQ0FBQyxHQUFHLEtBQUssR0FBRyxDQUFDLElBQUksQ0FBQyxNQUFNLElBQUksRUFBRSxDQUFDLENBQUMsQ0FBQyxDQUFDLENBQUM7SUFDeEYsSUFBSSxDQUFDLEdBQUcsSUFBSSxDQUFDLEdBQUcsQ0FBQyxJQUFJLEVBQUUsQ0FBQztRQUNwQixNQUFNLElBQUksS0FBSyxDQUFDLFVBQVUsR0FBRyxtREFBbUQsQ0FBQyxDQUFDO0lBQ3RGLENBQUM7SUFDRCxPQUFPO1FBQ0gsUUFBUSxFQUFFLFlBQVksSUFBSSxNQUFNLENBQUMsR0FBRyxDQUFDLElBQUksSUFBSSxFQUFFLENBQUM7UUFDaEQsU0FBUyxFQUFFLE1BQU0sQ0FBQyxHQUFHLENBQUMsSUFBSSxDQUFDO1FBQzNCLElBQUksRUFBRSxNQUFNLEdBQUcsQ0FBQyxHQUFHLEVBQUU7S0FDeEIsQ0FBQztBQUNOLENBQUM7QUFFRCw2Q0FBNkM7QUFDN0MsS0FBSyxVQUFVLGlCQUFpQixDQUM1QixJQUFTLEVBQ1QsVUFBK0IsRUFDL0IsTUFBVyxFQUNYLFlBQW9CO0lBRXBCLElBQUksTUFBTSxLQUFLLElBQUksSUFBSSxNQUFNLEtBQUssU0FBUyxJQUFJLE1BQU0sS0FBSyxNQUFNLElBQUksTUFBTSxLQUFLLEVBQUUsRUFBRSxDQUFDO1FBQ2hGLE9BQU8sRUFBRSxRQUFRLEVBQUUsWUFBWSxJQUFJLEVBQUUsRUFBRSxTQUFTLEVBQUUsSUFBSSxFQUFFLElBQUksRUFBRSxVQUFVLEVBQUUsQ0FBQztJQUMvRSxDQUFDO0lBQ0QsSUFBSSxPQUFPLE1BQU0sS0FBSyxRQUFRLEVBQUUsQ0FBQztRQUM3QixJQUFJLE1BQU0sQ0FBQyxVQUFVLENBQUMsT0FBTyxDQUFDO1lBQUUsT0FBTyxrQkFBa0IsQ0FBQyxNQUFNLEVBQUUsWUFBWSxDQUFDLENBQUM7UUFDaEYsT0FBTyxFQUFFLFFBQVEsRUFBRSxZQUFZLElBQUksRUFBRSxFQUFFLFNBQVMsRUFBRSxNQUFNLEVBQUUsSUFBSSxFQUFFLFFBQVEsTUFBTSxFQUFFLEVBQUUsQ0FBQztJQUN2RixDQUFDO0lBQ0QsSUFBSSxPQUFPLE1BQU0sS0FBSyxRQUFRLEVBQUUsQ0FBQztRQUM3QixNQUFNLEtBQUssR0FBRyxVQUFVLENBQUMsTUFBTSxFQUFFLE9BQU8sRUFBRSxFQUFFLENBQUMsQ0FBQyxJQUFJLEVBQUUsQ0FBQztRQUNyRCxJQUFJLEtBQUs7WUFBRSxPQUFPLGtCQUFrQixDQUFDLEtBQUssRUFBRSxZQUFZLENBQUMsQ0FBQztRQUMxRCxNQUFNLE9BQU8sR0FBRyxVQUFVLENBQUMsTUFBTSxFQUFFLE1BQU0sRUFBRSxFQUFFLENBQUMsQ0FBQyxJQUFJLEVBQUUsQ0FBQztRQUN0RCxJQUFJLE9BQU87WUFBRSxPQUFPLEVBQUUsUUFBUSxFQUFFLFlBQVksSUFBSSxFQUFFLEVBQUUsU0FBUyxFQUFFLE9BQU8sRUFBRSxJQUFJLEVBQUUsUUFBUSxPQUFPLEVBQUUsRUFBRSxDQUFDO1FBQ2xHLE1BQU0sUUFBUSxHQUFHLFVBQVUsQ0FBQyxNQUFNLEVBQUUsTUFBTSxFQUFFLEVBQUUsQ0FBQyxDQUFDLElBQUksRUFBRSxDQUFDO1FBQ3ZELElBQUksUUFBUSxFQUFFLENBQUM7WUFDWCxNQUFNLE9BQU8sR0FBRyxjQUFjLENBQUMsSUFBSSxFQUFFLFFBQVEsQ0FBQyxDQUFDO1lBQy9DLElBQUksQ0FBQyxPQUFPLEVBQUUsQ0FBQztnQkFDWCxNQUFNLElBQUksS0FBSyxDQUFDLHNCQUFzQixRQUFRLCtCQUErQixDQUFDLENBQUM7WUFDbkYsQ0FBQztZQUNELE1BQU0sUUFBUSxHQUFHLE1BQU0sQ0FBQyxTQUFTLENBQUM7WUFDbEMsTUFBTSxRQUFRLEdBQUcsUUFBUSxLQUFLLFNBQVMsSUFBSSxRQUFRLEtBQUssSUFBSSxDQUFDLENBQUMsQ0FBQyxFQUFFLENBQUMsQ0FBQyxDQUFDLE1BQU0sQ0FBQyxRQUFRLENBQUMsQ0FBQyxJQUFJLEVBQUUsQ0FBQztZQUM1RixJQUFJLENBQUMsUUFBUSxFQUFFLENBQUM7Z0JBQ1osT0FBTztvQkFDSCxRQUFRLEVBQUUsWUFBWSxJQUFJLFNBQVM7b0JBQ25DLFNBQVMsRUFBRSxPQUFPLENBQUMsR0FBRyxDQUFDLElBQUk7b0JBQzNCLElBQUksRUFBRSxNQUFNLE9BQU8sQ0FBQyxHQUFHLENBQUMsSUFBSSxFQUFFO2lCQUNqQyxDQUFDO1lBQ04sQ0FBQztZQUNELE1BQU0sS0FBSyxHQUFHLGtCQUFrQixDQUFDLE9BQU8sQ0FBQyxHQUFHLENBQUMsSUFBSSxDQUFDLENBQUM7WUFDbkQsTUFBTSxPQUFPLEdBQUcsY0FBYyxDQUFDLEtBQUssRUFBRSxRQUFRLEVBQUUsVUFBVSxDQUFDLENBQUM7WUFDNUQsSUFBSSxDQUFDLE9BQU8sRUFBRSxDQUFDO2dCQUNYLE1BQU0sSUFBSSxLQUFLLENBQ1gsd0JBQXdCLE9BQU8sQ0FBQyxHQUFHLENBQUMsSUFBSSxTQUFTLFFBQVEsU0FBUyxrQkFBa0IsQ0FBQyxLQUFLLEVBQUUsVUFBVSxDQUFDLEVBQUUsQ0FDNUcsQ0FBQztZQUNOLENBQUM7WUFDRCxNQUFNLFFBQVEsR0FBRyxpQkFBaUIsQ0FBQyxPQUFPLENBQUMsSUFBSSxFQUFFLFVBQVUsQ0FBQyxDQUFDO1lBQzdELE9BQU87Z0JBQ0gsUUFBUSxFQUFFLFlBQVksSUFBSSxRQUFRO2dCQUNsQyxTQUFTLEVBQUUsTUFBTSxDQUFDLE9BQU8sQ0FBQyxJQUFJLENBQUMsSUFBSSxJQUFJLEVBQUUsQ0FBQztnQkFDMUMsSUFBSSxFQUFFLE1BQU0sUUFBUSxJQUFJLFFBQVEsTUFBTSxPQUFPLENBQUMsR0FBRyxDQUFDLElBQUksRUFBRTthQUMzRCxDQUFDO1FBQ04sQ0FBQztJQUNMLENBQUM7SUFDRCxNQUFNLElBQUksS0FBSyxDQUFDLGlFQUFpRSxDQUFDLENBQUM7QUFDdkYsQ0FBQztBQUVELE1BQU0sZ0JBQWdCLEdBQXdCO0lBQzFDLElBQUksRUFBRSxtQkFBbUI7SUFDekIsS0FBSyxFQUFFLFFBQVE7SUFDZixXQUFXLEVBQ1AsK0RBQStEO1FBQy9ELHdFQUF3RTtRQUN4RSxrREFBa0Q7UUFDbEQsb0ZBQW9GO1FBQ3BGLG9HQUFvRztRQUNwRywwRkFBMEY7UUFDMUYsc0NBQXNDO1FBQ3RDLGlFQUFpRTtRQUNqRSx5QkFBeUI7SUFDN0IsTUFBTSxFQUFFO1FBQ0osSUFBSSxFQUFFLDZCQUE2QjtRQUNuQyxTQUFTLEVBQUUseUNBQXlDO1FBQ3BELFFBQVEsRUFBRSxrQ0FBa0M7UUFDNUMsTUFBTSxFQUFFLHFGQUFxRjtRQUM3RixJQUFJLEVBQUUsOENBQThDO1FBQ3BELElBQUksRUFBRSw0REFBNEQ7UUFDbEUsUUFBUSxFQUFFLDBFQUEwRTtLQUN2RjtJQUNELE1BQU0sRUFBRTtRQUNKLElBQUksRUFBRSxRQUFRO1FBQ2QsVUFBVSxFQUFFO1lBQ1IsSUFBSSxFQUFFLEVBQUUsSUFBSSxFQUFFLFFBQVEsRUFBRSxXQUFXLEVBQUUsNkJBQTZCLEVBQUU7WUFDcEUsU0FBUyxFQUFFLEVBQUUsSUFBSSxFQUFFLFFBQVEsRUFBRSxXQUFXLEVBQUUseUNBQXlDLEVBQUU7WUFDckYsUUFBUSxFQUFFLEVBQUUsSUFBSSxFQUFFLFFBQVEsRUFBRSxXQUFXLEVBQUUsa0NBQWtDLEVBQUU7WUFDN0UsTUFBTSxFQUFFO2dCQUNKLFdBQVcsRUFDUCxxRkFBcUY7YUFDNUY7WUFDRCxJQUFJLEVBQUUsRUFBRSxJQUFJLEVBQUUsUUFBUSxFQUFFLFdBQVcsRUFBRSxvQkFBb0IsRUFBRTtZQUMzRCxJQUFJLEVBQUUsRUFBRSxJQUFJLEVBQUUsUUFBUSxFQUFFLFdBQVcsRUFBRSx5REFBeUQsRUFBRTtZQUNoRyxRQUFRLEVBQUU7Z0JBQ04sSUFBSSxFQUFFLE9BQU87Z0JBQ2IsV0FBVyxFQUFFLDRFQUE0RTtnQkFDekYsS0FBSyxFQUFFLEVBQUUsSUFBSSxFQUFFLFFBQVEsRUFBRTthQUM1QjtTQUNKO1FBQ0Qsb0JBQW9CLEVBQUUsS0FBSztLQUM5QjtJQUNELEtBQUssQ0FBQyxHQUFHLENBQUMsTUFBTTs7UUFDWixNQUFNLEtBQUssR0FBVSxLQUFLLENBQUMsT0FBTyxDQUFDLE1BQU0sYUFBTixNQUFNLHVCQUFOLE1BQU0sQ0FBRSxRQUFRLENBQUMsQ0FBQyxDQUFDLENBQUMsTUFBTSxDQUFDLFFBQVEsQ0FBQyxDQUFDLENBQUMsQ0FBQyxNQUFNLENBQUMsQ0FBQztRQUNsRixJQUFJLENBQUMsS0FBSyxDQUFDLE1BQU07WUFBRSxNQUFNLElBQUksS0FBSyxDQUFDLHVCQUF1QixDQUFDLENBQUM7UUFFNUQsTUFBTSxJQUFJLEdBQVEsTUFBTSxNQUFNLENBQUMsT0FBTyxDQUFDLE9BQU8sQ0FBQyxLQUFLLEVBQUUsaUJBQWlCLENBQUMsQ0FBQztRQUN6RSxJQUFJLENBQUMsSUFBSTtZQUFFLE1BQU0sSUFBSSxLQUFLLENBQUMsV0FBVyxDQUFDLENBQUM7UUFDeEMsTUFBTSxVQUFVLEdBQUcsTUFBTSx3QkFBd0IsRUFBRSxDQUFDO1FBRXBELE1BQU0sS0FBSyxHQUFVLEVBQUUsQ0FBQztRQUN4QixNQUFNLEtBQUssR0FBVSxFQUFFLENBQUM7UUFDeEIsS0FBSyxNQUFNLElBQUksSUFBSSxLQUFLLEVBQUUsQ0FBQztZQUN2QixZQUFZO1lBQ1osTUFBTSxRQUFRLEdBQUcsVUFBVSxDQUFDLElBQUksRUFBRSxNQUFNLEVBQUUsRUFBRSxDQUFDLENBQUMsSUFBSSxFQUFFLENBQUM7WUFDckQsSUFBSSxPQUFPLEdBQWlFLElBQUksQ0FBQztZQUNqRixJQUFJLENBQUMsUUFBUSxJQUFJLFFBQVEsS0FBSyxZQUFZLEVBQUUsQ0FBQztnQkFDekMsTUFBTSxRQUFRLEdBQUcsb0JBQW9CLEVBQUUsQ0FBQztnQkFDeEMsSUFBSSxDQUFDLFFBQVEsQ0FBQyxNQUFNO29CQUFFLE1BQU0sSUFBSSxLQUFLLENBQUMscUJBQXFCLENBQUMsQ0FBQztnQkFDN0QsT0FBTyxHQUFHLGNBQWMsQ0FBQyxJQUFJLEVBQUUsUUFBUSxDQUFDLENBQUMsQ0FBQyxDQUFDLENBQUM7WUFDaEQsQ0FBQztpQkFBTSxDQUFDO2dCQUNKLE9BQU8sR0FBRyxjQUFjLENBQUMsSUFBSSxFQUFFLFFBQVEsQ0FBQyxDQUFDO1lBQzdDLENBQUM7WUFDRCxJQUFJLENBQUMsT0FBTztnQkFBRSxNQUFNLElBQUksS0FBSyxDQUFDLGNBQWMsUUFBUSxJQUFJLFFBQVEsRUFBRSxDQUFDLENBQUM7WUFFcEUsb0RBQW9EO1lBQ3BELE1BQU0sT0FBTyxHQUFHLFVBQVUsQ0FBQyxJQUFJLEVBQUUsTUFBTSxFQUFFLEVBQUUsQ0FBQyxDQUFDLElBQUksRUFBRSxDQUFDO1lBQ3BELElBQUksSUFBSSxHQUFHLE9BQU87Z0JBQ2QsQ0FBQyxDQUFDLENBQUMsT0FBTyxDQUFDLFVBQVUsQ0FBQyxhQUFhLENBQUMsQ0FBQyxDQUFDLENBQUMsYUFBYSxPQUFPLENBQUMsS0FBSyxDQUFDLGFBQWEsQ0FBQyxNQUFNLENBQUMsRUFBRSxDQUFDLENBQUMsQ0FBQyxPQUFPLENBQUM7Z0JBQ3BHLENBQUMsQ0FBQyxFQUFFLENBQUM7WUFDVCxJQUFJLFdBQVcsR0FBRyxFQUFFLENBQUM7WUFDckIsSUFBSSxVQUFVLEdBQUcsRUFBRSxDQUFDO1lBQ3BCLElBQUksT0FBTyxHQUE0RCxJQUFJLENBQUM7WUFDNUUsSUFBSSxDQUFDLElBQUksRUFBRSxDQUFDO2dCQUNSLE1BQU0sUUFBUSxHQUFHLFVBQVUsQ0FBQyxJQUFJLEVBQUUsVUFBVSxFQUFFLEVBQUUsQ0FBQyxDQUFDLElBQUksRUFBRSxDQUFDO2dCQUN6RCxJQUFJLENBQUMsUUFBUTtvQkFBRSxNQUFNLElBQUksS0FBSyxDQUFDLCtDQUErQyxDQUFDLENBQUM7Z0JBQ2hGLE1BQU0sUUFBUSxHQUFHLElBQUksYUFBSixJQUFJLHVCQUFKLElBQUksQ0FBRSxTQUFTLENBQUM7Z0JBQ2pDLE1BQU0sUUFBUSxHQUFHLFFBQVEsS0FBSyxTQUFTLElBQUksUUFBUSxLQUFLLElBQUksQ0FBQyxDQUFDLENBQUMsRUFBRSxDQUFDLENBQUMsQ0FBQyxNQUFNLENBQUMsUUFBUSxDQUFDLENBQUMsSUFBSSxFQUFFLENBQUM7Z0JBQzVGLElBQUksUUFBUSxJQUFJLFFBQVEsS0FBSyxNQUFNLEVBQUUsQ0FBQztvQkFDbEMsTUFBTSxLQUFLLEdBQUcsa0JBQWtCLENBQUMsT0FBTyxDQUFDLEdBQUcsQ0FBQyxJQUFJLENBQUMsQ0FBQztvQkFDbkQsT0FBTyxHQUFHLGNBQWMsQ0FBQyxLQUFLLEVBQUUsUUFBUSxFQUFFLFVBQVUsQ0FBQyxDQUFDO29CQUN0RCxJQUFJLENBQUMsT0FBTyxFQUFFLENBQUM7d0JBQ1gsTUFBTSxJQUFJLEtBQUssQ0FDWCxNQUFNLE9BQU8sQ0FBQyxHQUFHLENBQUMsSUFBSSxXQUFXLFFBQVEsU0FBUyxrQkFBa0IsQ0FBQyxLQUFLLEVBQUUsVUFBVSxDQUFDLEVBQUUsQ0FDNUYsQ0FBQztvQkFDTixDQUFDO29CQUNELElBQUksR0FBRyxhQUFhLE9BQU8sQ0FBQyxLQUFLLElBQUksUUFBUSxFQUFFLENBQUM7b0JBQ2hELFdBQVcsR0FBRyxNQUFNLENBQUMsT0FBTyxDQUFDLEtBQUssQ0FBQyxDQUFDO2dCQUN4QyxDQUFDO3FCQUFNLENBQUM7b0JBQ0osSUFBSSxHQUFHLFFBQVEsQ0FBQyxDQUFDLFlBQVk7Z0JBQ2pDLENBQUM7Z0JBQ0QsVUFBVSxHQUFHLFFBQVEsQ0FBQztZQUMxQixDQUFDO2lCQUFNLENBQUM7Z0JBQ0osTUFBTSxDQUFDLEdBQUcsMEJBQTBCLENBQUMsSUFBSSxDQUFDLElBQUksQ0FBQyxDQUFDO2dCQUNoRCxJQUFJLENBQUMsRUFBRSxDQUFDO29CQUNKLFdBQVcsR0FBRyxDQUFDLENBQUMsQ0FBQyxDQUFDLENBQUM7b0JBQ25CLFVBQVUsR0FBRyxDQUFDLENBQUMsQ0FBQyxDQUFDLENBQUM7Z0JBQ3RCLENBQUM7WUFDTCxDQUFDO1lBRUQsZUFBZTtZQUNmLE1BQU0sVUFBVSxHQUFHLE1BQU0saUJBQWlCLENBQ3RDLElBQUksRUFDSixVQUFVLEVBQ1YsSUFBSSxhQUFKLElBQUksdUJBQUosSUFBSSxDQUFFLE1BQU0sRUFDWixVQUFVLENBQUMsSUFBSSxFQUFFLE1BQU0sRUFBRSxFQUFFLENBQUMsQ0FBQyxJQUFJLEVBQUUsQ0FDdEMsQ0FBQztZQUNGLE1BQU0sSUFBSSxHQUFHLFVBQVUsQ0FBQyxTQUFTLEtBQUssSUFBSTtnQkFDdEMsQ0FBQyxDQUFDLENBQUMsVUFBVSxDQUFDLFFBQVEsQ0FBQyxDQUFDLENBQUMsRUFBRSxJQUFJLEVBQUUsVUFBVSxDQUFDLFFBQVEsRUFBRSxLQUFLLEVBQUUsSUFBSSxFQUFFLENBQUMsQ0FBQyxDQUFDLEVBQUUsS0FBSyxFQUFFLElBQUksRUFBRSxDQUFDO2dCQUN0RixDQUFDLENBQUMsRUFBRSxJQUFJLEVBQUUsVUFBVSxDQUFDLFFBQVEsRUFBRSxLQUFLLEVBQUUsRUFBRSxJQUFJLEVBQUUsVUFBVSxDQUFDLFNBQVMsRUFBRSxFQUFFLENBQUM7WUFFM0UsS0FBSyxDQUFDLElBQUksQ0FBQyxFQUFFLElBQUksRUFBRSxPQUFPLENBQUMsR0FBRyxDQUFDLElBQUksRUFBRSxJQUFJLEVBQUUsSUFBSSxFQUFFLENBQUMsQ0FBQztZQUNuRCxLQUFLLENBQUMsSUFBSSxDQUFDO2dCQUNQLElBQUksRUFBRSxPQUFPLENBQUMsR0FBRyxDQUFDLElBQUk7Z0JBQ3RCLFFBQVEsRUFBRSxPQUFPLENBQUMsR0FBRyxDQUFDLElBQUk7Z0JBQzFCLFFBQVEsRUFBRSxPQUFPLENBQUMsR0FBRyxDQUFDLElBQUk7Z0JBQzFCLElBQUk7Z0JBQ0osU0FBUyxFQUFFLE9BQU87b0JBQ2QsQ0FBQyxDQUFDLEdBQUcsaUJBQWlCLENBQUMsT0FBTyxDQUFDLElBQUksRUFBRSxVQUFVLENBQUMsS0FBSyxPQUFPLENBQUMsS0FBSyxHQUFHO29CQUNyRSxDQUFDLENBQUMsTUFBTTtnQkFDWixrQkFBa0IsRUFBRSxDQUFDLENBQUMsQ0FBQyxPQUFPLElBQUksT0FBTyxDQUFDLFVBQVUsR0FBRyxDQUFDLENBQUM7Z0JBQ3pELE1BQU0sRUFBRSxVQUFVLENBQUMsSUFBSTtnQkFDdkIsWUFBWSxFQUFFLFVBQVUsQ0FBQyxTQUFTO2dCQUNsQyxXQUFXLEVBQUUsVUFBVSxDQUFDLFNBQVMsS0FBSyxJQUFJLElBQUksQ0FBQyxVQUFVLENBQUMsUUFBUTtnQkFDbEUsSUFBSTtnQkFDSixXQUFXO2dCQUNYLFVBQVU7YUFDYixDQUFDLENBQUM7UUFDUCxDQUFDO1FBRUQsMERBQTBEO1FBQzFELHdEQUF3RDtRQUN4RCxLQUFLLE1BQU0sSUFBSSxJQUFJLEtBQUssRUFBRSxDQUFDO1lBQ3ZCLE1BQU0sY0FBYyxDQUFDLElBQUksQ0FBQyxDQUFDO1FBQy9CLENBQUM7UUFFRCxzREFBc0Q7UUFDdEQsTUFBTSxPQUFPLEdBQVUsRUFBRSxDQUFDO1FBQzFCLEtBQUssTUFBTSxJQUFJLElBQUksS0FBSyxFQUFFLENBQUM7WUFDdkIsSUFBSSxRQUFRLEdBQVEsU0FBUyxDQUFDO1lBQzlCLElBQUksTUFBTSxHQUFRLElBQUksQ0FBQztZQUN2QixJQUFJLElBQUksR0FBRyxFQUFFLENBQUM7WUFDZCxJQUFJLElBQUksQ0FBQyxXQUFXLEtBQUssRUFBRSxJQUFJLElBQUksQ0FBQyxVQUFVLEVBQUUsQ0FBQztnQkFDN0MsSUFBSSxDQUFDO29CQUNELE1BQU0sQ0FBQyxHQUFRLE1BQU0sTUFBTSxDQUFDLE9BQU8sQ0FBQyxPQUFPLENBQUMsS0FBSyxFQUFFLHNCQUFzQixFQUFFO3dCQUN2RSxJQUFJLEVBQUUsc0JBQVcsQ0FBQyxJQUFJO3dCQUN0QixNQUFNLEVBQUUsdUJBQXVCO3dCQUMvQixJQUFJLEVBQUUsQ0FBQyxJQUFJLENBQUMsSUFBSSxFQUFFLElBQUksQ0FBQyxXQUFXLEVBQUUsSUFBSSxDQUFDLFVBQVUsQ0FBQztxQkFDdkQsQ0FBQyxDQUFDO29CQUNILElBQUksQ0FBQyxJQUFJLENBQUMsQ0FBQyxFQUFFLEtBQUssSUFBSSxFQUFFLENBQUM7d0JBQ3JCLE1BQU0sR0FBRyxNQUFBLENBQUMsQ0FBQyxHQUFHLG1DQUFJLElBQUksQ0FBQzt3QkFDdkIsTUFBTSxVQUFVLEdBQUcsTUFBTSxJQUFJLE1BQU0sQ0FBQyxJQUFJLENBQUMsQ0FBQyxDQUFDLE1BQU0sQ0FBQyxJQUFJLENBQUMsQ0FBQyxDQUFDLElBQUksQ0FBQzt3QkFDOUQsUUFBUSxHQUFHLFVBQVUsS0FBSyxJQUFJLENBQUMsWUFBWSxDQUFDO29CQUNoRCxDQUFDO3lCQUFNLENBQUM7d0JBQ0osUUFBUSxHQUFHLGFBQWEsQ0FBQzt3QkFDekIsSUFBSSxHQUFHLENBQUMsQ0FBQyxJQUFJLENBQUMsQ0FBQyxLQUFLLENBQUM7NEJBQ2pCLENBQUMsQ0FBQyxNQUFNLENBQUMsQ0FBQyxDQUFDLEtBQUssQ0FBQzs0QkFDakIsQ0FBQyxDQUFDLHFDQUFxQyxDQUFDO29CQUNoRCxDQUFDO2dCQUNMLENBQUM7Z0JBQUMsT0FBTyxDQUFNLEVBQUUsQ0FBQztvQkFDZCxRQUFRLEdBQUcsYUFBYSxDQUFDO29CQUN6QixJQUFJLEdBQUcsTUFBQSxDQUFDLGFBQUQsQ0FBQyx1QkFBRCxDQUFDLENBQUUsT0FBTyxtQ0FBSSxNQUFNLENBQUMsQ0FBQyxDQUFDLENBQUM7Z0JBQ25DLENBQUM7WUFDTCxDQUFDO1lBQ0QsT0FBTyxDQUFDLElBQUksaUJBQ1IsSUFBSSxFQUFFLElBQUksQ0FBQyxJQUFJLEVBQ2YsUUFBUSxFQUFFLElBQUksQ0FBQyxRQUFRLEVBQ3ZCLFFBQVEsRUFBRSxJQUFJLENBQUMsUUFBUSxFQUN2QixJQUFJLEVBQUUsSUFBSSxDQUFDLElBQUksRUFDZixTQUFTLEVBQUUsSUFBSSxDQUFDLFNBQVMsRUFDekIsa0JBQWtCLEVBQUUsSUFBSSxDQUFDLGtCQUFrQixJQUFJLFNBQVMsRUFDeEQsTUFBTSxFQUFFLElBQUksQ0FBQyxNQUFNLEVBQ25CLFlBQVksRUFBRSxJQUFJLENBQUMsWUFBWSxFQUMvQixXQUFXLEVBQUUsSUFBSSxDQUFDLFdBQVcsSUFBSSxTQUFTLEVBQzFDLElBQUksRUFBRSxJQUFJLENBQUMsSUFBSSxFQUNmLE1BQU07Z0JBQ04sUUFBUSxJQUNMLENBQUMsSUFBSSxDQUFDLENBQUMsQ0FBQyxFQUFFLFVBQVUsRUFBRSxJQUFJLEVBQUUsQ0FBQyxDQUFDLENBQUMsRUFBRSxDQUFDLEVBQ3ZDLENBQUM7UUFDUCxDQUFDO1FBRUQsTUFBTSxVQUFVLEdBQUcsT0FBTyxDQUFDLE1BQU0sQ0FBQyxDQUFDLElBQUksRUFBRSxFQUFFLENBQUMsSUFBSSxDQUFDLFFBQVEsS0FBSyxLQUFLLENBQUMsQ0FBQztRQUNyRSxJQUFJLFVBQVUsQ0FBQyxNQUFNLEVBQUUsQ0FBQztZQUNwQixNQUFNLEtBQUssR0FBRyxVQUFVLENBQUMsR0FBRyxDQUFDLENBQUMsSUFBUyxFQUFFLEVBQUU7O2dCQUN2QyxPQUFBLEdBQUcsSUFBSSxDQUFDLFFBQVEsSUFBSSxJQUFJLENBQUMsSUFBSSxTQUFTLE1BQUEsSUFBSSxDQUFDLFlBQVksbUNBQUksTUFBTSxPQUM3RCxJQUFJLENBQUMsTUFBTSxJQUFJLElBQUksQ0FBQyxNQUFNLENBQUMsSUFBSSxDQUFDLENBQUMsQ0FBQyxJQUFJLENBQUMsTUFBTSxDQUFDLElBQUksQ0FBQyxDQUFDLENBQUMsSUFBSSxDQUFDLFNBQVMsQ0FBQyxJQUFJLENBQUMsTUFBTSxDQUNuRixFQUFFLENBQUE7YUFBQSxDQUNMLENBQUM7WUFDRixNQUFNLElBQUksS0FBSyxDQUFDLDBDQUEwQyxLQUFLLENBQUMsSUFBSSxDQUFDLElBQUksQ0FBQyxFQUFFLENBQUMsQ0FBQztRQUNsRixDQUFDO1FBRUQsT0FBTztZQUNILE9BQU8sRUFBRSxLQUFLLENBQUMsTUFBTTtZQUNyQixTQUFTLEVBQUUsS0FBSztZQUNoQixhQUFhLEVBQUUsT0FBTyxDQUFDLE1BQU0sQ0FBQyxDQUFDLElBQUksRUFBRSxFQUFFLENBQUMsSUFBSSxDQUFDLFFBQVEsS0FBSyxJQUFJLENBQUMsQ0FBQyxNQUFNO1lBQ3RFLE9BQU87U0FDVixDQUFDO0lBQ04sQ0FBQztDQUNKLENBQUM7QUFFRixLQUFLLFVBQVUsZUFBZSxDQUFDLFFBQWdCO0lBQzNDLE1BQU0sSUFBSSxHQUFHLE1BQU8sTUFBTSxDQUFDLE9BQU8sQ0FBQyxPQUFlLENBQUMsS0FBSyxFQUFFLHNCQUFzQixFQUFFO1FBQzlFLElBQUksRUFBRSxzQkFBVyxDQUFDLElBQUksRUFBRSxNQUFNLEVBQUUsWUFBWSxFQUFFLElBQUksRUFBRSxDQUFDLFFBQVEsQ0FBQztLQUNqRSxDQUFDLENBQUM7SUFDSCxJQUFJLE9BQU8sQ0FBQSxJQUFJLGFBQUosSUFBSSx1QkFBSixJQUFJLENBQUUsSUFBSSxDQUFBLEtBQUssU0FBUztRQUFFLE1BQU0sSUFBSSxLQUFLLENBQUMsbUJBQW1CLENBQUMsQ0FBQztJQUMxRSxPQUFPLElBQUksQ0FBQztBQUNoQixDQUFDO0FBRUQsS0FBSyxVQUFVLGVBQWUsQ0FBQyxRQUFnQixFQUFFLFNBQWlCLEVBQUUsSUFBWTs7SUFDNUUsTUFBTSxRQUFRLEdBQUcsTUFBTSxJQUFBLG1CQUFRLEVBQUMsSUFBSSxDQUFDLENBQUM7SUFDdEMsTUFBTSxNQUFNLEdBQUcsTUFBTSxlQUFlLENBQUMsUUFBUSxDQUFDLENBQUM7SUFDL0Msa0VBQWtFO0lBQ2xFLE1BQU0sSUFBSSxHQUFHLE1BQU8sTUFBTSxDQUFDLE9BQU8sQ0FBQyxPQUFlLENBQUMsS0FBSyxFQUFFLGdCQUFnQixFQUFFLFFBQVEsQ0FBQyxDQUFDO0lBQ3RGLE1BQU0sT0FBTyxHQUFHLE1BQUEsSUFBSSxhQUFKLElBQUksdUJBQUosSUFBSSxDQUFFLFVBQVUsbUNBQUksSUFBSSxDQUFDO0lBQ3pDLE1BQU0sVUFBVSxHQUFHLE9BQU8sT0FBTyxLQUFLLFFBQVEsQ0FBQyxDQUFDLENBQUMsSUFBSSxDQUFDLEtBQUssQ0FBQyxPQUFPLENBQUMsQ0FBQyxDQUFDLENBQUMsT0FBTyxDQUFDO0lBQy9FLE1BQU0sU0FBUyxHQUFHLE1BQUEsTUFBQSxVQUFVLGFBQVYsVUFBVSx1QkFBVixVQUFVLENBQUcsQ0FBQyxDQUFDLDBDQUFFLElBQUksMENBQUUsTUFBTSxDQUFDO0lBQ2hELElBQUksQ0FBQyxLQUFLLENBQUMsT0FBTyxDQUFDLFVBQVUsQ0FBQyxJQUFJLENBQUEsTUFBQSxVQUFVLENBQUMsQ0FBQyxDQUFDLDBDQUFFLFFBQVEsTUFBSyxXQUFXO1FBQ3JFLENBQUMsTUFBTSxDQUFDLFNBQVMsQ0FBQyxTQUFTLENBQUMsSUFBSSxDQUFBLE1BQUEsVUFBVSxDQUFDLFNBQVMsQ0FBQywwQ0FBRSxRQUFRLE1BQUssU0FBUyxFQUFFLENBQUM7UUFDaEYsTUFBTSxJQUFJLEtBQUssQ0FBQyxvQ0FBb0MsQ0FBQyxDQUFDO0lBQzFELENBQUM7SUFDRCxNQUFNLElBQUksR0FBRyxNQUFNLENBQUMsSUFBSSxDQUFDLE9BQU8sT0FBTyxLQUFLLFFBQVEsQ0FBQyxDQUFDLENBQUMsT0FBTyxDQUFDLENBQUMsQ0FBQyxJQUFJLENBQUMsU0FBUyxDQUFDLFVBQVUsRUFBRSxJQUFJLEVBQUUsQ0FBQyxDQUFDLENBQUMsQ0FBQztJQUN0RyxNQUFNLElBQUEsbUNBQWlCLEVBQUMsSUFBSSxFQUFFLFNBQVMsRUFBRSxRQUFRLEVBQUUsSUFBSSxFQUFFLEtBQUssSUFBSSxFQUFFO1FBQ2hFLElBQUksTUFBTSxDQUFDLElBQUksSUFBSSxNQUFNLENBQUMsU0FBUyxLQUFLLFNBQVMsRUFBRSxDQUFDO1lBQ2hELHNDQUFzQztZQUN0QyxJQUFJLENBQUMsTUFBTyxNQUFNLENBQUMsT0FBTyxDQUFDLE9BQWUsQ0FBQyxLQUFLLEVBQUUsY0FBYyxFQUFFLFFBQVEsQ0FBQyxFQUFFLENBQUM7Z0JBQzFFLE1BQU0sSUFBSSxLQUFLLENBQUMsY0FBYyxDQUFDLENBQUM7WUFDcEMsQ0FBQztRQUNMLENBQUM7YUFBTSxDQUFDO1lBQ0osSUFBSSxDQUFDLElBQUksQ0FBQyxNQUFNLENBQUMsUUFBUSxDQUFDO2dCQUFFLE1BQU0sSUFBQSxtQ0FBaUIsRUFBQyxJQUFJLEVBQUUsU0FBUyxFQUFFLElBQUksQ0FBQyxDQUFDO1lBQzNFLE1BQU0sTUFBTSxHQUFHLE1BQU8sTUFBTSxDQUFDLE9BQU8sQ0FBQyxPQUFlLENBQUMsS0FBSyxFQUFFLGFBQWEsRUFBRSxRQUFRLEVBQUUsU0FBUyxDQUFDLENBQUM7WUFDaEcsSUFBSSxNQUFNLEtBQUssS0FBSztnQkFBRSxNQUFNLElBQUksS0FBSyxDQUFDLGtCQUFrQixDQUFDLENBQUM7UUFDOUQsQ0FBQztRQUNELE1BQU0sS0FBSyxHQUFHLE1BQU0sZUFBZSxDQUFDLFFBQVEsQ0FBQyxDQUFDO1FBQzlDLElBQUksQ0FBQyxLQUFLLENBQUMsSUFBSSxJQUFJLEtBQUssQ0FBQyxTQUFTLEtBQUssU0FBUztZQUFFLE1BQU0sSUFBSSxLQUFLLENBQUMscUJBQXFCLENBQUMsQ0FBQztJQUM3RixDQUFDLENBQUMsQ0FBQztBQUNQLENBQUM7QUFFRCxNQUFNLGdCQUFnQixHQUF3QjtJQUMxQyxJQUFJLEVBQUUsbUJBQW1CO0lBQ3pCLEtBQUssRUFBRSxVQUFVO0lBQ2pCLFdBQVcsRUFDUCwyREFBMkQ7UUFDM0QsMERBQTBEO1FBQzFELGVBQWU7SUFDbkIsTUFBTSxFQUFFO1FBQ0osSUFBSSxFQUFFLG9CQUFvQjtRQUMxQixHQUFHLEVBQUUseUNBQXlDO1FBQzlDLFNBQVMsRUFBRSx5Q0FBeUM7S0FDdkQ7SUFDRCxNQUFNLEVBQUU7UUFDSixJQUFJLEVBQUUsUUFBUTtRQUNkLFVBQVUsRUFBRTtZQUNSLElBQUksRUFBRSxFQUFFLElBQUksRUFBRSxRQUFRLEVBQUUsV0FBVyxFQUFFLG9CQUFvQixFQUFFO1lBQzNELEdBQUcsRUFBRSxFQUFFLElBQUksRUFBRSxRQUFRLEVBQUUsV0FBVyxFQUFFLG1FQUFtRSxFQUFFO1lBQ3pHLFNBQVMsRUFBRSxFQUFFLElBQUksRUFBRSxTQUFTLEVBQUUsV0FBVyxFQUFFLHlCQUF5QixFQUFFO1NBQ3pFO1FBQ0Qsb0JBQW9CLEVBQUUsS0FBSztLQUM5QjtJQUNELEtBQUssQ0FBQyxHQUFHLENBQUMsTUFBTTtRQUNaLElBQUksUUFBUSxHQUFHLFVBQVUsQ0FBQyxNQUFNLEVBQUUsTUFBTSxFQUFFLEVBQUUsQ0FBQyxDQUFDLElBQUksRUFBRSxDQUFDO1FBQ3JELElBQUksTUFBTSxHQUFHLFFBQVEsQ0FBQztRQUN0QixJQUFJLENBQUMsUUFBUSxFQUFFLENBQUM7WUFDWixRQUFRLEdBQUcsb0JBQW9CLEVBQUUsQ0FBQyxDQUFDLENBQUMsSUFBSSxFQUFFLENBQUM7WUFDM0MsTUFBTSxHQUFHLFdBQVcsQ0FBQztRQUN6QixDQUFDO1FBQ0QsSUFBSSxDQUFDLFFBQVEsRUFBRSxDQUFDO1lBQ1osTUFBTSxJQUFJLEtBQUssQ0FBQyxrQkFBa0IsQ0FBQyxDQUFDO1FBQ3hDLENBQUM7UUFFRCxNQUFNLElBQUksR0FBUSxNQUFNLE1BQU0sQ0FBQyxPQUFPLENBQUMsT0FBTyxDQUFDLEtBQUssRUFBRSxpQkFBaUIsQ0FBQyxDQUFDO1FBQ3pFLE1BQU0sTUFBTSxHQUFHLGNBQWMsQ0FBQyxJQUFJLEVBQUUsUUFBUSxDQUFDLENBQUM7UUFDOUMsSUFBSSxDQUFDLE1BQU0sRUFBRSxDQUFDO1lBQ1YsTUFBTSxJQUFJLEtBQUssQ0FBQyxhQUFhLFFBQVEsRUFBRSxDQUFDLENBQUM7UUFDN0MsQ0FBQztRQUNELE1BQU0sYUFBYSxHQUFHLFNBQVMsQ0FBUyxJQUFJLGFBQUosSUFBSSx1QkFBSixJQUFJLENBQUUsSUFBSSxFQUFFLEVBQUUsQ0FBQyxDQUFDO1FBQ3hELElBQUksYUFBYSxJQUFJLGFBQWEsS0FBSyxRQUFRLEVBQUUsQ0FBQztZQUM5QyxNQUFNLElBQUksS0FBSyxDQUFDLHlCQUF5QixDQUFDLENBQUM7UUFDL0MsQ0FBQztRQUNELE1BQU0sUUFBUSxHQUFHLFNBQVMsQ0FBUyxNQUFNLENBQUMsSUFBSSxFQUFFLEVBQUUsQ0FBQyxDQUFDO1FBRXBELElBQUksR0FBRyxHQUFHLFVBQVUsQ0FBQyxNQUFNLEVBQUUsS0FBSyxFQUFFLEVBQUUsQ0FBQyxDQUFDLElBQUksRUFBRSxDQUFDO1FBQy9DLElBQUksQ0FBQyxHQUFHLEVBQUUsQ0FBQztZQUNQLElBQUksQ0FBQyxRQUFRLEVBQUUsQ0FBQztnQkFDWixNQUFNLElBQUksS0FBSyxDQUFDLDBCQUEwQixDQUFDLENBQUM7WUFDaEQsQ0FBQztZQUNELEdBQUcsR0FBRyx1QkFBdUIsUUFBUSxTQUFTLENBQUM7UUFDbkQsQ0FBQztRQUNELElBQUksQ0FBQyxHQUFHLENBQUMsVUFBVSxDQUFDLGNBQWMsQ0FBQyxFQUFFLENBQUM7WUFDbEMsTUFBTSxJQUFJLEtBQUssQ0FBQyw0QkFBNEIsR0FBRyxFQUFFLENBQUMsQ0FBQztRQUN2RCxDQUFDO1FBQ0QsSUFBSSxDQUFDLEdBQUcsQ0FBQyxRQUFRLENBQUMsU0FBUyxDQUFDLEVBQUUsQ0FBQztZQUMzQixHQUFHLEdBQUcsR0FBRyxHQUFHLFNBQVMsQ0FBQztRQUMxQixDQUFDO1FBRUQsZ0RBQWdEO1FBQ2hELE1BQU0sY0FBYyxHQUFHLEdBQUcsQ0FBQyxLQUFLLENBQUMsY0FBYyxDQUFDLE1BQU0sQ0FBQyxDQUFDLEtBQUssQ0FBQyxHQUFHLENBQUMsQ0FBQyxLQUFLLENBQUMsQ0FBQyxFQUFFLENBQUMsQ0FBQyxDQUFDLENBQUM7UUFDaEYsSUFBSSxTQUFTLEdBQUcsYUFBYSxDQUFDO1FBQzlCLE1BQU0sY0FBYyxHQUFhLEVBQUUsQ0FBQztRQUNwQyxLQUFLLE1BQU0sT0FBTyxJQUFJLGNBQWMsRUFBRSxDQUFDO1lBQ25DLElBQUksQ0FBQyxPQUFPO2dCQUFFLFNBQVM7WUFDdkIsU0FBUyxHQUFHLEdBQUcsU0FBUyxJQUFJLE9BQU8sRUFBRSxDQUFDO1lBQ3RDLE1BQU0sTUFBTSxHQUFHLE1BQU0sTUFBTSxDQUFDLE9BQU8sQ0FBQyxPQUFPLENBQUMsUUFBUSxFQUFFLGtCQUFrQixFQUFFLFNBQVMsQ0FBQyxDQUFDO1lBQ3JGLElBQUksQ0FBQyxNQUFNLEVBQUUsQ0FBQztnQkFDVixNQUFNLE9BQU8sR0FBRyxNQUFNLE1BQU0sQ0FBQyxPQUFPLENBQUMsT0FBTyxDQUFDLFFBQVEsRUFBRSxjQUFjLEVBQUUsU0FBUyxFQUFFLElBQUksQ0FBQyxDQUFDO2dCQUN4RixJQUFJLENBQUMsT0FBTyxFQUFFLENBQUM7b0JBQ1gsTUFBTSxJQUFJLEtBQUssQ0FBQyxXQUFXLFNBQVMsRUFBRSxDQUFDLENBQUM7Z0JBQzVDLENBQUM7Z0JBQ0QsY0FBYyxDQUFDLElBQUksQ0FBQyxTQUFTLENBQUMsQ0FBQztZQUNuQyxDQUFDO1FBQ0wsQ0FBQztRQUVELE1BQU0sSUFBSSxHQUFHLFVBQVUsQ0FBQyxHQUFHLENBQUMsQ0FBQztRQUM3QixPQUFPLElBQUEsZ0NBQWMsRUFBQyxJQUFJLEVBQUUsS0FBSyxJQUFJLEVBQUU7WUFDbkMsTUFBTSxRQUFRLEdBQUcsTUFBTSxNQUFNLENBQUMsT0FBTyxDQUFDLE9BQU8sQ0FBQyxRQUFRLEVBQUUsa0JBQWtCLEVBQUUsR0FBRyxDQUFDLENBQUM7WUFDakYsSUFBSSxVQUFrQixDQUFDO1lBQ3ZCLElBQUksUUFBUSxFQUFFLENBQUM7Z0JBQ1gsSUFBSSxDQUFBLE1BQU0sYUFBTixNQUFNLHVCQUFOLE1BQU0sQ0FBRSxTQUFTLE1BQUssSUFBSTtvQkFBRSxNQUFNLElBQUksS0FBSyxDQUFDLFdBQVcsR0FBRyx3QkFBd0IsQ0FBQyxDQUFDO2dCQUN4RixJQUFJLFFBQVEsQ0FBQyxJQUFJLEtBQUssV0FBVyxJQUFJLFFBQVEsQ0FBQyxRQUFRLEtBQUssUUFBUSxFQUFFLENBQUM7b0JBQ2xFLE1BQU0sSUFBSSxLQUFLLENBQUMsWUFBWSxHQUFHLEVBQUUsQ0FBQyxDQUFDO2dCQUN2QyxDQUFDO2dCQUNELE1BQU0sZUFBZSxDQUFDLFFBQVEsRUFBRSxRQUFRLENBQUMsSUFBSSxFQUFFLElBQUksQ0FBQyxDQUFDO2dCQUNyRCxVQUFVLEdBQUcsUUFBUSxDQUFDLElBQUksQ0FBQztZQUMvQixDQUFDO2lCQUFNLENBQUM7Z0JBQ0osVUFBVSxHQUFHLE1BQU0sTUFBTSxDQUFDLE9BQU8sQ0FBQyxPQUFPLENBQUMsS0FBSyxFQUFFLGVBQWUsRUFBRSxRQUFRLEVBQUUsR0FBRyxDQUFDLENBQUM7Z0JBQ2pGLElBQUksQ0FBQyxVQUFVO29CQUFFLE1BQU0sSUFBSSxLQUFLLENBQUMsOEJBQThCLEdBQUcsRUFBRSxDQUFDLENBQUM7WUFDMUUsQ0FBQztZQUNELE9BQU8sRUFBRSxJQUFJLEVBQUUsUUFBUSxFQUFFLFFBQVEsRUFBRSxHQUFHLEVBQUUsVUFBVSxFQUFFLGNBQWMsRUFBRSxNQUFNLEVBQUUsQ0FBQztRQUNqRixDQUFDLENBQUMsQ0FBQztJQUNQLENBQUM7Q0FDSixDQUFDO0FBRUYsTUFBTSxVQUFVLEdBQXdCO0lBQ3BDLElBQUksRUFBRSxhQUFhO0lBQ25CLEtBQUssRUFBRSxPQUFPO0lBQ1YsV0FBVyxFQUNQLGlEQUFpRDtRQUNqRCx5Q0FBeUM7UUFDekMsdUdBQXVHO1FBQ3ZHLHVHQUF1RztJQUMvRyxNQUFNLEVBQUU7UUFDSixHQUFHLEVBQUUscURBQXFEO1FBQzFELFdBQVcsRUFBRSxxQkFBcUI7UUFDbEMsV0FBVyxFQUFFLG1EQUFtRDtRQUNoRSxPQUFPLEVBQUUsMkJBQTJCO0tBQ3ZDO0lBQ0QsTUFBTSxFQUFFO1FBQ0osSUFBSSxFQUFFLFFBQVE7UUFDZCxVQUFVLEVBQUU7WUFDUixHQUFHLEVBQUUsRUFBRSxJQUFJLEVBQUUsUUFBUSxFQUFFLFdBQVcsRUFBRSxvQkFBb0IsRUFBRTtZQUMxRCxXQUFXLEVBQUUsRUFBRSxJQUFJLEVBQUUsU0FBUyxFQUFFLFdBQVcsRUFBRSxTQUFTLEVBQUU7WUFDeEQsV0FBVyxFQUFFLEVBQUUsSUFBSSxFQUFFLFNBQVMsRUFBRSxXQUFXLEVBQUUseUJBQXlCLEVBQUU7WUFDeEUsT0FBTyxFQUFFLEVBQUUsSUFBSSxFQUFFLFNBQVMsRUFBRSxPQUFPLEVBQUUsSUFBSSxFQUFFLE9BQU8sRUFBRSxNQUFNLEVBQUUsV0FBVyxFQUFFLFVBQVUsRUFBRTtTQUN4RjtRQUNELFFBQVEsRUFBRSxDQUFDLEtBQUssQ0FBQztRQUNqQixvQkFBb0IsRUFBRSxLQUFLO0tBQzlCO0lBQ0QsS0FBSyxDQUFDLEdBQUcsQ0FBQyxNQUFNO1FBQ1osTUFBTSxHQUFHLEdBQUcsVUFBVSxDQUFDLE1BQU0sRUFBRSxLQUFLLEVBQUUsRUFBRSxDQUFDLENBQUMsSUFBSSxFQUFFLENBQUM7UUFDakQsSUFBSSxDQUFDLEdBQUc7WUFBRSxNQUFNLElBQUksS0FBSyxDQUFDLDBCQUEwQixDQUFDLENBQUM7UUFDdEQsSUFBSSxJQUFJLEdBQUcsR0FBRyxDQUFDO1FBQ2YsSUFBSSxHQUFHLENBQUMsVUFBVSxDQUFDLE9BQU8sQ0FBQyxFQUFFLENBQUM7WUFDMUIsTUFBTSxJQUFJLEdBQVEsTUFBTSxNQUFNLENBQUMsT0FBTyxDQUFDLE9BQU8sQ0FBQyxRQUFRLEVBQUUsa0JBQWtCLEVBQUUsR0FBRyxDQUFDLENBQUM7WUFDbEYsSUFBSSxDQUFDLElBQUksSUFBSSxDQUFDLElBQUksQ0FBQyxJQUFJO2dCQUFFLE1BQU0sSUFBSSxLQUFLLENBQUMsYUFBYSxHQUFHLEVBQUUsQ0FBQyxDQUFDO1lBQzdELElBQUksSUFBSSxDQUFDLElBQUksSUFBSSxJQUFJLENBQUMsSUFBSSxLQUFLLFFBQVEsSUFBSSxJQUFJLENBQUMsSUFBSSxLQUFLLFdBQVcsRUFBRSxDQUFDO2dCQUNuRSxNQUFNLElBQUksS0FBSyxDQUFDLFdBQVcsSUFBSSxDQUFDLElBQUksTUFBTSxJQUFJLENBQUMsR0FBRyxJQUFJLEdBQUcsRUFBRSxDQUFDLENBQUM7WUFDakUsQ0FBQztZQUNELElBQUksR0FBRyxNQUFNLENBQUMsSUFBSSxDQUFDLElBQUksQ0FBQyxDQUFDO1FBQzdCLENBQUM7UUFDRCw2REFBNkQ7UUFDN0QsTUFBTSxJQUFJLEdBQUcsTUFBTSxnQkFBZ0IsRUFBRSxDQUFDO1FBQ3RDLElBQUksSUFBSSxDQUFDLFlBQVksRUFBRSxDQUFDO1lBQ3BCLElBQUksQ0FBQSxNQUFNLGFBQU4sTUFBTSx1QkFBTixNQUFNLENBQUUsV0FBVyxNQUFLLElBQUksRUFBRSxDQUFDO2dCQUMvQixNQUFNLHNCQUFzQixDQUFDLElBQUksQ0FBQyxVQUFVLEVBQUUsU0FBUyxHQUFHLEVBQUUsQ0FBQyxDQUFDO1lBQ2xFLENBQUM7UUFDTCxDQUFDO1FBQ0QsSUFBSSxDQUFBLE1BQU0sYUFBTixNQUFNLHVCQUFOLE1BQU0sQ0FBRSxXQUFXLE1BQUssS0FBSyxJQUFJLENBQUMsSUFBSSxDQUFDLFlBQVksRUFBRSxDQUFDO1lBQ3RELElBQUksQ0FBQztnQkFDRCxNQUFNLE1BQU0sQ0FBQyxPQUFPLENBQUMsT0FBTyxDQUFDLEtBQUssRUFBRSxZQUFZLENBQUMsQ0FBQztZQUN0RCxDQUFDO1lBQUMsT0FBTyxDQUFDLEVBQUUsQ0FBQztnQkFDVCxtQ0FBbUM7WUFDdkMsQ0FBQztRQUNMLENBQUM7UUFDRCxrREFBa0Q7UUFDbEQsOENBQThDO1FBQzlDLHdEQUF3RDtRQUN4RCxpREFBaUQ7UUFDakQsOEVBQThFO1FBQzlFLE1BQU0sT0FBTyxHQUFHLFVBQVUsQ0FBQyxNQUFNLEVBQUUsU0FBUyxFQUFFLEtBQUssQ0FBQyxJQUFJLEtBQUssQ0FBQztRQUM5RCxNQUFNLFFBQVEsR0FBRyxNQUFNLGdCQUFnQixDQUFDLElBQUksRUFBRSxPQUFPLENBQUMsQ0FBQztRQUN2RCxNQUFNLE1BQU0sR0FBUSxFQUFFLE1BQU0sRUFBRSxRQUFRLENBQUMsTUFBTSxFQUFFLFVBQVUsRUFBRSxJQUFJLEVBQUUsU0FBUyxFQUFFLFFBQVEsQ0FBQyxJQUFJLElBQUksSUFBSSxFQUFFLFlBQVksRUFBRSxRQUFRLENBQUMsT0FBTyxJQUFJLElBQUksRUFBRSxTQUFTLEVBQUUsSUFBSSxFQUFFLENBQUM7UUFDN0osSUFBSSxDQUFDLE1BQU0sQ0FBQyxNQUFNLEVBQUUsQ0FBQztZQUNqQixNQUFNLENBQUMsSUFBSSxHQUFHLHlEQUF5RCxDQUFDO1FBQzVFLENBQUM7UUFDRCxPQUFPLE1BQU0sQ0FBQztJQUNsQixDQUFDO0NBQ0osQ0FBQztBQUVGLE1BQU0sU0FBUyxHQUF3QjtJQUNuQyxJQUFJLEVBQUUsWUFBWTtJQUNsQixLQUFLLEVBQUUsTUFBTTtJQUNiLFdBQVcsRUFDUCxvQ0FBb0M7UUFDcEMsa0dBQWtHO0lBQ3RHLE1BQU0sRUFBRSxFQUFFO0lBQ1YsTUFBTSxFQUFFLFFBQVEsRUFBRTtJQUNsQixLQUFLLENBQUMsR0FBRztRQUNMLHdEQUF3RDtRQUN4RCw2REFBNkQ7UUFDN0QsTUFBTSxJQUFJLEdBQUcsTUFBTSxnQkFBZ0IsRUFBRSxDQUFDO1FBQ3RDLElBQUksSUFBSSxDQUFDLFlBQVksRUFBRSxDQUFDO1lBQ3BCLE1BQU0sc0JBQXNCLENBQUMsSUFBSSxDQUFDLFVBQVUsRUFBRSxRQUFRLENBQUMsQ0FBQztRQUM1RCxDQUFDO1FBQ0QsTUFBTSxXQUFXLEdBQUcsTUFBTSxNQUFNLENBQUMsT0FBTyxDQUFDLE9BQU8sQ0FBQyxLQUFLLEVBQUUsYUFBYSxDQUFDLENBQUM7UUFDdkUsZ0RBQWdEO1FBQ2hELE1BQU0sU0FBUyxHQUFHLE1BQU0sTUFBTSxDQUFDLE9BQU8sQ0FBQyxPQUFPLENBQUMsS0FBSyxFQUFFLFlBQVksQ0FBQyxDQUFDO1FBQ3BFLE1BQU0sVUFBVSxHQUFHLE1BQU0sTUFBTSxDQUFDLE9BQU8sQ0FBQyxPQUFPLENBQUMsS0FBSyxFQUFFLGFBQWEsQ0FBQyxDQUFDO1FBQ3RFLElBQUksR0FBRyxHQUFrQixJQUFJLENBQUM7UUFDOUIsSUFBSSxTQUFTLEVBQUUsQ0FBQztZQUNaLElBQUksQ0FBQztnQkFDRCxHQUFHLEdBQUcsTUFBTSxNQUFNLENBQUMsT0FBTyxDQUFDLE9BQU8sQ0FBQyxRQUFRLEVBQUUsWUFBWSxFQUFFLFNBQVMsQ0FBQyxDQUFDO1lBQzFFLENBQUM7WUFBQyxPQUFPLENBQUMsRUFBRSxDQUFDO2dCQUNULEdBQUcsR0FBRyxJQUFJLENBQUM7WUFDZixDQUFDO1FBQ0wsQ0FBQztRQUNELE9BQU8sRUFBRSxXQUFXLEVBQUUsVUFBVSxFQUFFLFNBQVMsRUFBRSxTQUFTLElBQUksSUFBSSxFQUFFLEdBQUcsRUFBRSxHQUFHLElBQUksSUFBSSxFQUFFLENBQUM7SUFDdkYsQ0FBQztDQUNKLENBQUM7QUFFRixNQUFNLFNBQVMsR0FBd0I7SUFDbkMsSUFBSSxFQUFFLFlBQVk7SUFDbEIsS0FBSyxFQUFFLE1BQU07SUFDYixXQUFXLEVBQUUsaUNBQWlDO0lBQzlDLE1BQU0sRUFBRTtRQUNKLE9BQU8sRUFBRSx3QkFBd0I7UUFDakMsS0FBSyxFQUFFLGNBQWM7S0FDeEI7SUFDRCxNQUFNLEVBQUU7UUFDSixJQUFJLEVBQUUsUUFBUTtRQUNkLFVBQVUsRUFBRTtZQUNSLE9BQU8sRUFBRSxFQUFFLElBQUksRUFBRSxRQUFRLEVBQUUsV0FBVyxFQUFFLCtCQUErQixFQUFFO1lBQ3pFLEtBQUssRUFBRSxFQUFFLElBQUksRUFBRSxRQUFRLEVBQUUsV0FBVyxFQUFFLGNBQWMsRUFBRTtTQUN6RDtRQUNELG9CQUFvQixFQUFFLEtBQUs7S0FDOUI7SUFDRCxLQUFLLENBQUMsR0FBRyxDQUFDLE1BQU07UUFDWixNQUFNLE9BQU8sR0FBRyxVQUFVLENBQUMsTUFBTSxFQUFFLFNBQVMsRUFBRSxFQUFFLENBQUMsSUFBSSxnQkFBZ0IsQ0FBQztRQUN0RSxNQUFNLEtBQUssR0FBRyxVQUFVLENBQUMsTUFBTSxFQUFFLE9BQU8sRUFBRSxFQUFFLENBQUMsSUFBSSxFQUFFLENBQUM7UUFDcEQsTUFBTSxNQUFNLEdBQVUsTUFBTSxNQUFNLENBQUMsT0FBTyxDQUFDLE9BQU8sQ0FBQyxRQUFRLEVBQUUsY0FBYyxFQUFFLEVBQUUsT0FBTyxFQUFFLENBQUMsQ0FBQztRQUMxRixNQUFNLElBQUksR0FBRyxDQUFDLE1BQU0sSUFBSSxFQUFFLENBQUMsQ0FBQyxLQUFLLENBQUMsQ0FBQyxFQUFFLEtBQUssQ0FBQyxDQUFDLEdBQUcsQ0FBQyxDQUFDLEtBQVUsRUFBRSxFQUFFLENBQUMsQ0FBQztZQUM3RCxHQUFHLEVBQUUsS0FBSyxDQUFDLEdBQUc7WUFDZCxJQUFJLEVBQUUsS0FBSyxDQUFDLElBQUk7WUFDaEIsSUFBSSxFQUFFLEtBQUssQ0FBQyxJQUFJO1lBQ2hCLElBQUksRUFBRSxLQUFLLENBQUMsSUFBSTtTQUNuQixDQUFDLENBQUMsQ0FBQztRQUNKLE9BQU8sRUFBRSxPQUFPLEVBQUUsS0FBSyxFQUFFLENBQUMsTUFBTSxJQUFJLEVBQUUsQ0FBQyxDQUFDLE1BQU0sRUFBRSxNQUFNLEVBQUUsSUFBSSxDQUFDLE1BQU0sRUFBRSxNQUFNLEVBQUUsSUFBSSxFQUFFLENBQUM7SUFDeEYsQ0FBQztDQUNKLENBQUM7QUFFRixNQUFNLFdBQVcsR0FBd0I7SUFDckMsSUFBSSxFQUFFLGNBQWM7SUFDcEIsS0FBSyxFQUFFLE1BQU07SUFDYixXQUFXLEVBQUUsa0RBQWtEO0lBQy9ELE1BQU0sRUFBRTtRQUNKLElBQUksRUFBRSxTQUFTO1FBQ2YsR0FBRyxFQUFFLHNDQUFzQztLQUM5QztJQUNELE1BQU0sRUFBRTtRQUNKLElBQUksRUFBRSxRQUFRO1FBQ2QsVUFBVSxFQUFFO1lBQ1IsSUFBSSxFQUFFLEVBQUUsSUFBSSxFQUFFLFFBQVEsRUFBRSxXQUFXLEVBQUUsU0FBUyxFQUFFO1lBQ2hELEdBQUcsRUFBRSxFQUFFLElBQUksRUFBRSxRQUFRLEVBQUUsV0FBVyxFQUFFLGVBQWUsRUFBRTtTQUN4RDtRQUNELG9CQUFvQixFQUFFLEtBQUs7S0FDOUI7SUFDRCxLQUFLLENBQUMsR0FBRyxDQUFDLE1BQU07UUFDWixNQUFNLElBQUksR0FBRyxVQUFVLENBQUMsTUFBTSxFQUFFLE1BQU0sRUFBRSxFQUFFLENBQUMsQ0FBQyxJQUFJLEVBQUUsQ0FBQztRQUNuRCxNQUFNLEdBQUcsR0FBRyxVQUFVLENBQUMsTUFBTSxFQUFFLEtBQUssRUFBRSxFQUFFLENBQUMsQ0FBQyxJQUFJLEVBQUUsQ0FBQztRQUNqRCxJQUFJLENBQUMsSUFBSSxJQUFJLENBQUMsR0FBRyxFQUFFLENBQUM7WUFDaEIsTUFBTSxJQUFJLEtBQUssQ0FBQyxpQkFBaUIsQ0FBQyxDQUFDO1FBQ3ZDLENBQUM7UUFFRCxJQUFJLE1BQU0sR0FBRyxJQUFJLENBQUM7UUFDbEIsSUFBSSxDQUFDLE1BQU0sRUFBRSxDQUFDO1lBQ1YsTUFBTSxNQUFNLEdBQVUsTUFBTSxNQUFNLENBQUMsT0FBTyxDQUFDLE9BQU8sQ0FBQyxRQUFRLEVBQUUsY0FBYyxFQUFFLEVBQUUsT0FBTyxFQUFFLEdBQUcsRUFBRSxDQUFDLENBQUM7WUFDL0YsTUFBTSxHQUFHLEdBQUcsQ0FBQyxNQUFNLElBQUksRUFBRSxDQUFDLENBQUMsSUFBSSxDQUFDLENBQUMsS0FBVSxFQUFFLEVBQUUsQ0FBQyxLQUFLLENBQUMsR0FBRyxLQUFLLEdBQUcsQ0FBQyxDQUFDO1lBQ25FLElBQUksQ0FBQyxHQUFHLEVBQUUsQ0FBQztnQkFDUCxNQUFNLElBQUksS0FBSyxDQUFDLFVBQVUsR0FBRyxFQUFFLENBQUMsQ0FBQztZQUNyQyxDQUFDO1lBQ0QsTUFBTSxHQUFHLEdBQUcsQ0FBQyxJQUFJLENBQUM7UUFDdEIsQ0FBQztRQUVELElBQUksQ0FBQztZQUNELE1BQU0sTUFBTSxDQUFDLE9BQU8sQ0FBQyxPQUFPLENBQUMsUUFBUSxFQUFFLGNBQWMsRUFBRSxNQUFNLENBQUMsQ0FBQztRQUNuRSxDQUFDO1FBQUMsT0FBTyxDQUFDLEVBQUUsQ0FBQztZQUNULDJCQUEyQjtZQUMzQixJQUFJLENBQUMsR0FBRztnQkFBRSxNQUFNLENBQUMsQ0FBQztZQUNsQixNQUFNLE1BQU0sQ0FBQyxPQUFPLENBQUMsT0FBTyxDQUFDLFFBQVEsRUFBRSxjQUFjLEVBQUUsR0FBRyxDQUFDLENBQUM7WUFDNUQsTUFBTSxHQUFHLEdBQUcsQ0FBQztRQUNqQixDQUFDO1FBQ0QsT0FBTyxFQUFFLE1BQU0sRUFBRSxHQUFHLEVBQUUsR0FBRyxJQUFJLElBQUksRUFBRSxPQUFPLEVBQUUsSUFBSSxFQUFFLENBQUM7SUFDdkQsQ0FBQztDQUNKLENBQUM7QUFFRixNQUFNLFdBQVcsR0FBd0I7SUFDckMsSUFBSSxFQUFFLGNBQWM7SUFDcEIsS0FBSyxFQUFFLFFBQVE7SUFDZixXQUFXLEVBQ1AsK0VBQStFO1FBQy9FLDhEQUE4RDtRQUM5RCwyREFBMkQ7UUFDM0QsZ0RBQWdEO1FBQ2hELHlDQUF5QztJQUM3QyxNQUFNLEVBQUU7UUFDSixHQUFHLEVBQUUsbURBQW1EO1FBQ3hELE1BQU0sRUFBRSw4QkFBOEI7UUFDdEMsV0FBVyxFQUFFLHVCQUF1QjtLQUN2QztJQUNELE1BQU0sRUFBRTtRQUNKLElBQUksRUFBRSxRQUFRO1FBQ2QsVUFBVSxFQUFFO1lBQ1IsR0FBRyxFQUFFLEVBQUUsSUFBSSxFQUFFLFFBQVEsRUFBRSxXQUFXLEVBQUUseUJBQXlCLEVBQUU7WUFDL0QsTUFBTSxFQUFFLEVBQUUsSUFBSSxFQUFFLFFBQVEsRUFBRSxXQUFXLEVBQUUsb0JBQW9CLEVBQUU7WUFDN0QsV0FBVyxFQUFFLEVBQUUsSUFBSSxFQUFFLFFBQVEsRUFBRSxXQUFXLEVBQUUsaUJBQWlCLEVBQUU7U0FDbEU7UUFDRCxRQUFRLEVBQUUsQ0FBQyxRQUFRLENBQUM7UUFDcEIsb0JBQW9CLEVBQUUsS0FBSztLQUM5QjtJQUNELEtBQUssQ0FBQyxHQUFHLENBQUMsTUFBTTtRQUNaLE1BQU0sR0FBRyxHQUFHLFVBQVUsQ0FBQyxNQUFNLEVBQUUsS0FBSyxFQUFFLEVBQUUsQ0FBQyxDQUFDLElBQUksRUFBRSxDQUFDO1FBQ2pELElBQUksTUFBTSxHQUFHLFVBQVUsQ0FBQyxNQUFNLEVBQUUsUUFBUSxFQUFFLEVBQUUsQ0FBQyxDQUFDLElBQUksRUFBRSxDQUFDO1FBQ3JELE1BQU0sV0FBVyxHQUFHLFVBQVUsQ0FBQyxNQUFNLEVBQUUsYUFBYSxFQUFFLEtBQUssQ0FBQyxJQUFJLEtBQUssQ0FBQztRQUN0RSxJQUFJLENBQUMsTUFBTSxDQUFDLFVBQVUsQ0FBQyxjQUFjLENBQUM7WUFBRSxNQUFNLElBQUksS0FBSyxDQUFDLDhCQUE4QixNQUFNLEVBQUUsQ0FBQyxDQUFDO1FBRWhHLG1DQUFtQztRQUNuQyxNQUFNLFdBQVcsR0FBRyxDQUFDLEdBQUcsQ0FBQztRQUN6QixNQUFNLE1BQU0sR0FBRyxXQUFXO1lBQ3RCLENBQUMsQ0FBQyxVQUFVLENBQUMsTUFBTSxDQUFDO1lBQ3BCLENBQUMsQ0FBQyxDQUFDLEdBQUcsQ0FBQyxVQUFVLENBQUMsT0FBTyxDQUFDO2dCQUN0QixDQUFDLENBQUMsVUFBVSxDQUFDLEdBQUcsQ0FBQztnQkFDakIsQ0FBQyxDQUFDLENBQUMsR0FBRyxDQUFDLEtBQUssQ0FBQyxpQkFBaUIsQ0FBQyxDQUFDLENBQUMsQ0FBQyxHQUFHLENBQUMsQ0FBQyxDQUFDLElBQUEsV0FBSSxFQUFDLFdBQVcsRUFBRSxFQUFFLEdBQUcsQ0FBQyxDQUFDLENBQUMsQ0FBQztRQUMzRSxNQUFNLE9BQU8sR0FBRyxNQUFNLElBQUEsZUFBSSxFQUFDLE1BQU0sQ0FBQyxDQUFDLEtBQUssQ0FBQyxHQUFHLEVBQUUsQ0FBQyxJQUFJLENBQUMsQ0FBQztRQUNyRCxJQUFJLENBQUMsT0FBTyxFQUFFLENBQUM7WUFDWCxNQUFNLElBQUksS0FBSyxDQUFDLFdBQVc7Z0JBQ3ZCLENBQUMsQ0FBQyxtQkFBbUIsTUFBTSx1QkFBdUI7Z0JBQ2xELENBQUMsQ0FBQyxXQUFXLE1BQU0sRUFBRSxDQUFDLENBQUM7UUFDL0IsQ0FBQztRQUVELE1BQU0sR0FBRyxNQUFNLENBQUMsT0FBTyxDQUFDLE1BQU0sRUFBRSxFQUFFLENBQUMsQ0FBQztRQUNwQyxNQUFNLFFBQVEsR0FBRyxPQUFPLENBQUMsV0FBVyxFQUFFLENBQUM7UUFDdkMsTUFBTSxLQUFLLEdBQUcsQ0FBQyxRQUFRLElBQUksSUFBQSxjQUFPLEVBQUMsTUFBTSxDQUFDLENBQUMsQ0FBQyxDQUFDLElBQUEsY0FBTyxFQUFDLE1BQU0sQ0FBQyxDQUFDLENBQUMsQ0FBQyxNQUFNLENBQUM7UUFFdEUscUJBQXFCO1FBQ3JCLE1BQU0sS0FBSyxHQUF1RSxFQUFFLENBQUM7UUFDckYsSUFBSSxRQUFRLEVBQUUsQ0FBQztZQUNYLE1BQU0sSUFBSSxHQUFHLEtBQUssRUFBRSxHQUFXLEVBQUUsR0FBVyxFQUFpQixFQUFFO2dCQUMzRCxLQUFLLE1BQU0sS0FBSyxJQUFJLE1BQU0sSUFBQSxrQkFBTyxFQUFDLEdBQUcsRUFBRSxFQUFFLGFBQWEsRUFBRSxJQUFJLEVBQUUsQ0FBQyxFQUFFLENBQUM7b0JBQzlELE1BQU0sS0FBSyxHQUFHLEtBQUssQ0FBQyxJQUFJLENBQUMsV0FBVyxFQUFFLENBQUM7b0JBQ3ZDLHdEQUF3RDtvQkFDeEQsSUFBSSxLQUFLLENBQUMsVUFBVSxDQUFDLEdBQUcsQ0FBQyxJQUFJLEtBQUssQ0FBQyxRQUFRLENBQUMsT0FBTyxDQUFDO3dCQUFFLFNBQVM7b0JBQy9ELE1BQU0sSUFBSSxHQUFHLElBQUEsV0FBSSxFQUFDLEdBQUcsRUFBRSxLQUFLLENBQUMsSUFBSSxDQUFDLENBQUM7b0JBQ25DLE1BQU0sUUFBUSxHQUFHLEdBQUcsQ0FBQyxDQUFDLENBQUMsR0FBRyxHQUFHLElBQUksS0FBSyxDQUFDLElBQUksRUFBRSxDQUFDLENBQUMsQ0FBQyxLQUFLLENBQUMsSUFBSSxDQUFDO29CQUMzRCxJQUFJLEtBQUssQ0FBQyxXQUFXLEVBQUUsRUFBRSxDQUFDO3dCQUN0QixNQUFNLElBQUksQ0FBQyxJQUFJLEVBQUUsUUFBUSxDQUFDLENBQUM7b0JBQy9CLENBQUM7eUJBQU0sQ0FBQzt3QkFDSixLQUFLLENBQUMsSUFBSSxDQUFDLEVBQUUsSUFBSSxFQUFFLEtBQUssRUFBRSxVQUFVLENBQUMsR0FBRyxLQUFLLElBQUksUUFBUSxFQUFFLENBQUMsRUFBRSxLQUFLLEVBQUUsR0FBRyxLQUFLLElBQUksUUFBUSxFQUFFLEVBQUUsR0FBRyxFQUFFLFFBQVEsRUFBRSxDQUFDLENBQUM7b0JBQ2xILENBQUM7Z0JBQ0wsQ0FBQztZQUNMLENBQUMsQ0FBQztZQUNGLE1BQU0sSUFBSSxDQUFDLE1BQU0sRUFBRSxFQUFFLENBQUMsQ0FBQztRQUMzQixDQUFDO2FBQU0sQ0FBQztZQUNKLElBQUksSUFBQSxlQUFRLEVBQUMsTUFBTSxDQUFDLENBQUMsV0FBVyxFQUFFLENBQUMsUUFBUSxDQUFDLE9BQU8sQ0FBQyxFQUFFLENBQUM7Z0JBQ25ELE1BQU0sSUFBSSxLQUFLLENBQUMsMENBQTBDLENBQUMsQ0FBQztZQUNoRSxDQUFDO1lBQ0QsTUFBTSxRQUFRLEdBQUcsSUFBQSxlQUFRLEVBQUMsTUFBTSxDQUFDLENBQUM7WUFDbEMsTUFBTSxLQUFLLEdBQUcsSUFBQSxjQUFPLEVBQUMsTUFBTSxDQUFDLENBQUMsQ0FBQyxDQUFDLE1BQU0sQ0FBQyxDQUFDLENBQUMsR0FBRyxLQUFLLElBQUksUUFBUSxFQUFFLENBQUM7WUFDaEUsS0FBSyxDQUFDLElBQUksQ0FBQyxFQUFFLElBQUksRUFBRSxNQUFNLEVBQUUsS0FBSyxFQUFFLFVBQVUsQ0FBQyxLQUFLLENBQUMsRUFBRSxLQUFLLEVBQUUsR0FBRyxFQUFFLFFBQVEsRUFBRSxDQUFDLENBQUM7UUFDakYsQ0FBQztRQUNELElBQUksQ0FBQyxLQUFLLENBQUMsTUFBTTtZQUFFLE1BQU0sSUFBSSxLQUFLLENBQUMsaUJBQWlCLE1BQU0sRUFBRSxDQUFDLENBQUM7UUFFOUQsbUNBQW1DO1FBQ25DLEtBQUssTUFBTSxJQUFJLElBQUksS0FBSyxFQUFFLENBQUM7WUFDdkIsSUFBSSxVQUFVLENBQUMsSUFBSSxDQUFDLElBQUksRUFBRSxJQUFJLENBQUMsS0FBSyxDQUFDO2dCQUFFLFNBQVM7WUFDaEQsTUFBTSxJQUFBLGdCQUFLLEVBQUMsSUFBQSxjQUFPLEVBQUMsSUFBSSxDQUFDLEtBQUssQ0FBQyxFQUFFLEVBQUUsU0FBUyxFQUFFLElBQUksRUFBRSxDQUFDLENBQUM7WUFDdEQsTUFBTSxJQUFBLG1CQUFRLEVBQUMsSUFBSSxDQUFDLElBQUksRUFBRSxJQUFJLENBQUMsS0FBSyxDQUFDLENBQUM7UUFDMUMsQ0FBQztRQUVELGtEQUFrRDtRQUNsRCxJQUFJLFVBQVUsR0FBRyxLQUFLLENBQUM7UUFDdkIsS0FBSyxJQUFJLEtBQUssR0FBRyxDQUFDLEVBQUUsS0FBSyxHQUFHLENBQUMsRUFBRSxLQUFLLEVBQUUsRUFBRSxDQUFDO1lBQ3JDLE1BQU0sTUFBTSxHQUFHLElBQUEsY0FBTyxFQUFDLFVBQVUsQ0FBQyxDQUFDO1lBQ25DLElBQUksTUFBTSxLQUFLLFVBQVUsSUFBSSxDQUFDLE1BQU0sQ0FBQyxVQUFVLENBQUMsYUFBYSxDQUFDO2dCQUFFLE1BQU07WUFDdEUsTUFBTSxLQUFLLEdBQVEsTUFBTyxNQUFNLENBQUMsT0FBTyxDQUFDLE9BQWUsQ0FBQyxRQUFRLEVBQUUsa0JBQWtCLEVBQUUsVUFBVSxDQUFDLENBQUM7WUFDbkcsSUFBSSxLQUFLO2dCQUFFLE1BQU07WUFDakIsVUFBVSxHQUFHLE1BQU0sQ0FBQztRQUN4QixDQUFDO1FBQ0QsSUFBSSxDQUFDO1lBQ0QsTUFBTyxNQUFNLENBQUMsT0FBTyxDQUFDLE9BQWUsQ0FBQyxRQUFRLEVBQUUsZUFBZSxFQUFFLFVBQVUsQ0FBQyxDQUFDO1FBQ2pGLENBQUM7UUFBQyxPQUFPLENBQUMsRUFBRSxDQUFDO1lBQ1Qsc0JBQXNCO1lBQ3RCLEtBQUssTUFBTSxJQUFJLElBQUksS0FBSyxFQUFFLENBQUM7Z0JBQ3ZCLE1BQU8sTUFBTSxDQUFDLE9BQU8sQ0FBQyxPQUFlLENBQUMsUUFBUSxFQUFFLGVBQWUsRUFBRSxJQUFJLENBQUMsS0FBSyxDQUFDLENBQUM7WUFDakYsQ0FBQztRQUNMLENBQUM7UUFFRCxxQ0FBcUM7UUFDckMsTUFBTSxRQUFRLEdBQUcsSUFBSSxDQUFDLEdBQUcsRUFBRSxHQUFHLFdBQVcsQ0FBQztRQUMxQyxNQUFNLEtBQUssR0FBVSxFQUFFLENBQUM7UUFDeEIsSUFBSSxLQUFLLEdBQUcsSUFBSSxDQUFDO1FBQ2pCLEtBQUssTUFBTSxJQUFJLElBQUksS0FBSyxFQUFFLENBQUM7WUFDdkIsSUFBSSxTQUFTLEdBQVEsSUFBSSxDQUFDO1lBQzFCLE9BQU8sSUFBSSxDQUFDLEdBQUcsRUFBRSxHQUFHLFFBQVEsRUFBRSxDQUFDO2dCQUMzQixTQUFTLEdBQUcsTUFBTyxNQUFNLENBQUMsT0FBTyxDQUFDLE9BQWUsQ0FBQyxRQUFRLEVBQUUsa0JBQWtCLEVBQUUsSUFBSSxDQUFDLEtBQUssQ0FBQyxDQUFDO2dCQUM1RixJQUFJLFNBQVM7b0JBQUUsTUFBTTtnQkFDckIsTUFBTSxLQUFLLENBQUMsR0FBRyxDQUFDLENBQUM7WUFDckIsQ0FBQztZQUNELElBQUksQ0FBQyxTQUFTLEVBQUUsQ0FBQztnQkFDYixLQUFLLEdBQUcsS0FBSyxDQUFDO2dCQUNkLEtBQUssQ0FBQyxJQUFJLENBQUMsRUFBRSxHQUFHLEVBQUUsSUFBSSxDQUFDLElBQUksRUFBRSxHQUFHLEVBQUUsSUFBSSxDQUFDLEtBQUssRUFBRSxHQUFHLEVBQUUsSUFBSSxDQUFDLEdBQUcsRUFBRSxLQUFLLEVBQUUsS0FBSyxFQUFFLENBQUMsQ0FBQztnQkFDN0UsU0FBUztZQUNiLENBQUM7WUFDRCxJQUFJLFNBQVMsR0FBVSxLQUFLLENBQUMsT0FBTyxDQUFDLFNBQVMsQ0FBQyxTQUFTLENBQUM7Z0JBQ3JELENBQUMsQ0FBQyxTQUFTLENBQUMsU0FBUyxDQUFDLEdBQUcsQ0FBQyxDQUFDLEdBQVEsRUFBRSxFQUFFLENBQUMsQ0FBQyxFQUFFLElBQUksRUFBRSxHQUFHLENBQUMsSUFBSSxFQUFFLEdBQUcsRUFBRSxHQUFHLENBQUMsR0FBRyxFQUFFLElBQUksRUFBRSxHQUFHLENBQUMsSUFBSSxFQUFFLElBQUksRUFBRSxHQUFHLENBQUMsSUFBSSxFQUFFLENBQUMsQ0FBQztnQkFDM0csQ0FBQyxDQUFDLElBQUksQ0FBQztZQUNYLElBQUksQ0FBQyxTQUFTLEVBQUUsQ0FBQztnQkFDYiw4Q0FBOEM7Z0JBQzlDLE1BQU0sSUFBSSxHQUFVLE1BQU0sTUFBTSxDQUFDLE9BQU8sQ0FBQyxPQUFPLENBQUMsUUFBUSxFQUFFLGNBQWMsRUFBRSxFQUFFLE9BQU8sRUFBRSxHQUFHLElBQUksQ0FBQyxLQUFLLElBQUksRUFBRSxDQUFDLENBQUM7Z0JBQzNHLFNBQVMsR0FBRyxDQUFDLElBQUksSUFBSSxFQUFFLENBQUMsQ0FBQyxHQUFHLENBQUMsQ0FBQyxHQUFRLEVBQUUsRUFBRSxDQUFDLENBQUM7b0JBQ3hDLElBQUksRUFBRSxHQUFHLENBQUMsR0FBRyxDQUFDLEtBQUssQ0FBQyxJQUFJLENBQUMsS0FBSyxDQUFDLE1BQU0sR0FBRyxDQUFDLENBQUM7b0JBQzFDLEdBQUcsRUFBRSxHQUFHLENBQUMsR0FBRztvQkFDWixJQUFJLEVBQUUsR0FBRyxDQUFDLElBQUk7b0JBQ2QsSUFBSSxFQUFFLEdBQUcsQ0FBQyxJQUFJO2lCQUNqQixDQUFDLENBQUMsQ0FBQztZQUNSLENBQUM7WUFDRCxLQUFLLENBQUMsSUFBSSxDQUFDLEVBQUUsR0FBRyxFQUFFLElBQUksQ0FBQyxJQUFJLEVBQUUsR0FBRyxFQUFFLElBQUksQ0FBQyxLQUFLLEVBQUUsR0FBRyxFQUFFLElBQUksQ0FBQyxHQUFHLEVBQUUsS0FBSyxFQUFFLElBQUksRUFBRSxJQUFJLEVBQUUsU0FBUyxDQUFDLElBQUksRUFBRSxJQUFJLEVBQUUsU0FBUyxDQUFDLElBQUksRUFBRSxTQUFTLEVBQUUsQ0FBQyxDQUFDO1FBQ3ZJLENBQUM7UUFFRCxPQUFPLEVBQUUsS0FBSyxFQUFFLE1BQU0sRUFBRSxLQUFLLEVBQUUsVUFBVSxFQUFFLEtBQUssRUFBRSxLQUFLLENBQUMsTUFBTSxFQUFFLEtBQUssRUFBRSxDQUFDO0lBQzVFLENBQUM7Q0FDSixDQUFDO0FBRUYsTUFBTSxlQUFlLEdBQXdCO0lBQ3pDLElBQUksRUFBRSxtQkFBbUI7SUFDekIsS0FBSyxFQUFFLGVBQWU7SUFDdEIsV0FBVyxFQUFFLGdEQUFnRDtJQUM3RCxNQUFNLEVBQUUsRUFBRTtJQUNWLE1BQU0sRUFBRSxRQUFRLEVBQUU7SUFDbEIsS0FBSyxDQUFDLEdBQUc7UUFDTCxNQUFNLE1BQU0sR0FBRyxNQUFNLE1BQU0sQ0FBQyxPQUFPLENBQUMsT0FBTyxDQUFDLEtBQUssRUFBRSxzQkFBc0IsRUFBRTtZQUN2RSxJQUFJLEVBQUUsc0JBQVcsQ0FBQyxJQUFJO1lBQ3RCLE1BQU0sRUFBRSxZQUFZO1lBQ3BCLElBQUksRUFBRSxFQUFFO1NBQ1gsQ0FBQyxDQUFDO1FBQ0gsT0FBTyxFQUFFLFlBQVksRUFBRSxNQUFNLEVBQUUsQ0FBQztJQUNwQyxDQUFDO0NBQ0osQ0FBQztBQUVGLE1BQU0sZUFBZSxHQUF3QjtJQUN6QyxJQUFJLEVBQUUsbUJBQW1CO0lBQ3pCLEtBQUssRUFBRSxjQUFjO0lBQ3JCLFdBQVcsRUFBRSwyQkFBMkI7SUFDeEMsTUFBTSxFQUFFO1FBQ0osSUFBSSxFQUFFLHdCQUF3QjtRQUM5QixDQUFDLEVBQUUsTUFBTTtRQUNULENBQUMsRUFBRSxNQUFNO1FBQ1QsQ0FBQyxFQUFFLE1BQU07S0FDWjtJQUNELE1BQU0sRUFBRTtRQUNKLElBQUksRUFBRSxRQUFRO1FBQ2QsVUFBVSxFQUFFO1lBQ1IsSUFBSSxFQUFFLEVBQUUsSUFBSSxFQUFFLFFBQVEsRUFBRSxXQUFXLEVBQUUsS0FBSyxFQUFFO1lBQzVDLENBQUMsRUFBRSxFQUFFLElBQUksRUFBRSxRQUFRLEVBQUUsV0FBVyxFQUFFLE1BQU0sRUFBRTtZQUMxQyxDQUFDLEVBQUUsRUFBRSxJQUFJLEVBQUUsUUFBUSxFQUFFLFdBQVcsRUFBRSxNQUFNLEVBQUU7WUFDMUMsQ0FBQyxFQUFFLEVBQUUsSUFBSSxFQUFFLFFBQVEsRUFBRSxXQUFXLEVBQUUsTUFBTSxFQUFFO1NBQzdDO1FBQ0Qsb0JBQW9CLEVBQUUsS0FBSztLQUM5QjtJQUNELEtBQUssQ0FBQyxHQUFHLENBQUMsTUFBTTtRQUNaLE1BQU0sSUFBSSxHQUFHLFVBQVUsQ0FBQyxNQUFNLEVBQUUsTUFBTSxFQUFFLEVBQUUsQ0FBQyxJQUFJLGlCQUFpQixDQUFDO1FBQ2pFLE1BQU0sUUFBUSxHQUFHO1lBQ2IsQ0FBQyxFQUFFLFVBQVUsQ0FBQyxNQUFNLEVBQUUsR0FBRyxFQUFFLENBQUMsQ0FBQztZQUM3QixDQUFDLEVBQUUsVUFBVSxDQUFDLE1BQU0sRUFBRSxHQUFHLEVBQUUsQ0FBQyxDQUFDO1lBQzdCLENBQUMsRUFBRSxVQUFVLENBQUMsTUFBTSxFQUFFLEdBQUcsRUFBRSxDQUFDLENBQUM7U0FDaEMsQ0FBQztRQUNGLE1BQU0sTUFBTSxHQUFHLE1BQU0sTUFBTSxDQUFDLE9BQU8sQ0FBQyxPQUFPLENBQUMsS0FBSyxFQUFFLHNCQUFzQixFQUFFO1lBQ3ZFLElBQUksRUFBRSxzQkFBVyxDQUFDLElBQUk7WUFDdEIsTUFBTSxFQUFFLFlBQVk7WUFDcEIsSUFBSSxFQUFFLENBQUMsSUFBSSxFQUFFLFFBQVEsQ0FBQztTQUN6QixDQUFDLENBQUM7UUFDSCxPQUFPLEVBQUUsWUFBWSxFQUFFLE1BQU0sRUFBRSxDQUFDO0lBQ3BDLENBQUM7Q0FDSixDQUFDO0FBRUYsMkVBQTJFO0FBRTNFLHVDQUF1QztBQUN2QyxLQUFLLFVBQVUsa0JBQWtCLENBQUMsR0FBVztJQUN6QyxPQUFRLE1BQU0sQ0FBQyxPQUFPLENBQUMsT0FBZSxDQUFDLEtBQUssRUFBRSxzQkFBc0IsRUFBRTtRQUNsRSxJQUFJLEVBQUUsc0JBQVcsQ0FBQyxJQUFJLEVBQUUsTUFBTSxFQUFFLG9CQUFvQixFQUFFLElBQUksRUFBRSxDQUFDLEdBQUcsQ0FBQztLQUNwRSxDQUFDLENBQUM7QUFDUCxDQUFDO0FBRUQsS0FBSyxVQUFVLHFCQUFxQixDQUNoQyxTQUFpQixFQUFFLFNBQVMsR0FBRyxLQUFLLEVBQ3BDLFdBQXNFO0lBRXRFLE1BQU0sS0FBSyxHQUFHLElBQUksQ0FBQyxHQUFHLEVBQUUsQ0FBQztJQUN6QixPQUFPLElBQUksQ0FBQyxHQUFHLEVBQUUsR0FBRyxLQUFLLEdBQUcsU0FBUyxFQUFFLENBQUM7UUFDcEMsTUFBTSxJQUFJLEdBQVUsTUFBTSxNQUFNLENBQUMsT0FBTyxDQUFDLE9BQU8sQ0FBQyxLQUFLLEVBQUUsa0JBQWtCLENBQUMsQ0FBQztRQUM1RSxNQUFNLEtBQUssR0FBRyxDQUFDLElBQUksSUFBSSxFQUFFLENBQUMsQ0FBQyxJQUFJLENBQUMsQ0FBQyxJQUFJLEVBQUUsRUFBRSxDQUFDLElBQUksSUFBSSxJQUFJLENBQUMsU0FBUyxLQUFLLFNBQVMsQ0FBQyxDQUFDO1FBQ2hGLElBQUksS0FBSyxFQUFFLENBQUM7WUFDUixJQUFJLENBQUMsV0FBVztnQkFBRSxPQUFPLEtBQUssQ0FBQztZQUMvQixJQUFJLEtBQUssQ0FBQyxJQUFJLEtBQUssV0FBVyxDQUFDLFNBQVMsRUFBRSxDQUFDO2dCQUN2QyxNQUFNLFVBQVUsR0FBRyxNQUFNLGtCQUFrQixDQUFDLEtBQUssQ0FBQyxHQUFHLENBQUMsQ0FBQztnQkFDdkQsSUFBSSxVQUFVLElBQUksVUFBVSxLQUFLLFdBQVcsQ0FBQyxrQkFBa0I7b0JBQUUsT0FBTyxLQUFLLENBQUM7WUFDbEYsQ0FBQztRQUNMLENBQUM7UUFDRCxNQUFNLElBQUksT0FBTyxDQUFDLENBQUMsT0FBTyxFQUFFLEVBQUUsQ0FBQyxVQUFVLENBQUMsT0FBTyxFQUFFLEdBQUcsQ0FBQyxDQUFDLENBQUM7SUFDN0QsQ0FBQztJQUNELE9BQU8sSUFBSSxDQUFDO0FBQ2hCLENBQUM7QUFFRDs7Ozs7O0dBTUc7QUFDSCxTQUFTLGFBQWEsQ0FBQyxJQUFTLEVBQUUsSUFBWTtJQUMxQyxJQUFJLElBQUksQ0FBQyxPQUFPLEtBQUssU0FBUyxFQUFFLENBQUM7UUFDN0IsT0FBTyxJQUFJLEtBQUssUUFBUSxDQUFDLENBQUMsQ0FBQyxHQUFHLENBQUMsQ0FBQyxDQUFDLElBQUksS0FBSyxRQUFRLENBQUMsQ0FBQyxDQUFDLElBQUksQ0FBQyxDQUFDLENBQUMsTUFBTSxDQUFDO0lBQ3ZFLENBQUM7SUFDRCxNQUFNLEdBQUcsR0FBRyxNQUFNLENBQUMsSUFBSSxDQUFDLE9BQU8sQ0FBQyxDQUFDO0lBQ2pDLElBQUksSUFBSSxLQUFLLFFBQVEsRUFBRSxDQUFDO1FBQ3BCLHVDQUF1QztRQUN2QyxPQUFPLFFBQVEsQ0FBQyxJQUFJLENBQUMsR0FBRyxDQUFDLENBQUMsQ0FBQyxDQUFDLEdBQUcsQ0FBQyxDQUFDLENBQUMsSUFBSSxDQUFDLFNBQVMsQ0FBQyxHQUFHLENBQUMsQ0FBQztJQUMxRCxDQUFDO0lBQ0QsT0FBTyxHQUFHLENBQUM7QUFDZixDQUFDO0FBRUQsbUNBQW1DO0FBQ25DLE1BQU0sYUFBYSxHQUFhO0lBQzVCLE1BQU0sRUFBRSxPQUFPLEVBQUUsUUFBUSxFQUFFLFFBQVEsRUFBRSxhQUFhLEVBQUUsYUFBYSxFQUFFLFFBQVEsRUFBRSxRQUFRLEVBQUUsUUFBUTtJQUMvRixZQUFZLEVBQUUsU0FBUyxFQUFFLFFBQVEsRUFBRSxhQUFhLEVBQUUsVUFBVSxFQUFFLFdBQVcsRUFBRSxhQUFhO0lBQ3hGLE1BQU0sRUFBRSxNQUFNLEVBQUUsT0FBTyxFQUFFLE1BQU0sRUFBRSxRQUFRLEVBQUUsTUFBTSxFQUFFLFVBQVUsRUFBRSxXQUFXLEVBQUUsY0FBYztDQUM3RixDQUFDO0FBRUYsd0NBQXdDO0FBQ3hDLFNBQVMsY0FBYyxDQUFDLFVBQWlCLEVBQUUsSUFBWTtJQUNuRCxNQUFNLElBQUksR0FBRyxJQUFJLEdBQUcsRUFBVSxDQUFDO0lBQy9CLEtBQUssTUFBTSxJQUFJLElBQUksVUFBVSxJQUFJLEVBQUUsRUFBRSxDQUFDO1FBQ2xDLE1BQU0sSUFBSSxHQUFHLE1BQU0sQ0FBQyxDQUFBLElBQUksYUFBSixJQUFJLHVCQUFKLElBQUksQ0FBRSxJQUFJLEtBQUksRUFBRSxDQUFDLENBQUMsSUFBSSxFQUFFLENBQUM7UUFDN0MsSUFBSSxhQUFhLENBQUMsUUFBUSxDQUFDLElBQUksQ0FBQztZQUFFLElBQUksQ0FBQyxHQUFHLENBQUMsSUFBSSxDQUFDLENBQUM7SUFDckQsQ0FBQztJQUNELElBQUksSUFBSSxFQUFFLENBQUM7UUFDUCxLQUFLLE1BQU0sSUFBSSxJQUFJLGFBQWEsRUFBRSxDQUFDO1lBQy9CLElBQUksSUFBSSxNQUFNLENBQUMsTUFBTSxJQUFJLEtBQUssQ0FBQyxDQUFDLElBQUksQ0FBQyxJQUFJLENBQUM7Z0JBQUUsSUFBSSxDQUFDLEdBQUcsQ0FBQyxJQUFJLENBQUMsQ0FBQztRQUMvRCxDQUFDO0lBQ0wsQ0FBQztJQUNELE9BQU8sS0FBSyxDQUFDLElBQUksQ0FBQyxJQUFJLENBQUMsQ0FBQyxJQUFJLEVBQUUsQ0FBQztBQUNuQyxDQUFDO0FBRUQsYUFBYTtBQUNiLFNBQVMsaUJBQWlCLENBQUMsU0FBaUIsRUFBRSxVQUFpQixFQUFFLElBQVksRUFBRSxVQUFvQixFQUFFO0lBQ2pHLE1BQU0sU0FBUyxHQUFHLENBQUMsVUFBVSxJQUFJLEVBQUUsQ0FBQztTQUMvQixHQUFHLENBQUMsQ0FBQyxJQUFJLEVBQUUsRUFBRTtRQUNWLE1BQU0sSUFBSSxHQUFHLElBQUksQ0FBQyxJQUFJLElBQUksUUFBUSxDQUFDO1FBQ25DLE1BQU0sS0FBSyxHQUFHLGFBQWEsQ0FBQyxJQUFJLEVBQUUsSUFBSSxDQUFDLENBQUM7UUFDeEMsT0FBTyxzQkFBc0IsSUFBSSxDQUFDLElBQUksS0FBSyxJQUFJLE1BQU0sS0FBSyxHQUFHLENBQUM7SUFDbEUsQ0FBQyxDQUFDO1NBQ0QsSUFBSSxDQUFDLElBQUksQ0FBQyxDQUFDO0lBRWhCLE1BQU0sVUFBVSxHQUFHLGNBQWMsQ0FBQyxVQUFVLElBQUksRUFBRSxFQUFFLElBQUksQ0FBQyxDQUFDO0lBQzFELE1BQU0sVUFBVSxHQUFHLFVBQVUsQ0FBQyxNQUFNO1FBQ2hDLENBQUMsQ0FBQyxtQ0FBbUMsVUFBVSxDQUFDLElBQUksQ0FBQyxJQUFJLENBQUMsZUFBZTtRQUN6RSxDQUFDLENBQUMsNkNBQTZDLENBQUM7SUFFcEQsT0FBTztRQUNILFVBQVU7UUFDVixHQUFHLENBQUMsT0FBTyxJQUFJLEVBQUUsQ0FBQyxDQUFDLE1BQU0sQ0FBQyxDQUFDLElBQUksRUFBRSxFQUFFLENBQUMsT0FBTyxJQUFJLEtBQUssUUFBUSxJQUFJLElBQUksQ0FBQyxJQUFJLEVBQUUsQ0FBQztRQUM1RSwyQ0FBMkM7UUFDM0MsRUFBRTtRQUNGLGFBQWEsU0FBUyxJQUFJO1FBQzFCLGdCQUFnQixTQUFTLHNCQUFzQjtRQUMvQyxTQUFTO1FBQ1QsU0FBUyxDQUFDLENBQUMsQ0FBQyxFQUFFLENBQUMsQ0FBQyxDQUFDLEVBQUU7UUFDbkIsZUFBZTtRQUNmLHlCQUF5QixTQUFTLFlBQVk7UUFDOUMsT0FBTztRQUNQLElBQUksQ0FBQyxDQUFDLENBQUMsRUFBRSxDQUFDLENBQUMsQ0FBQyxFQUFFO1FBQ2QsSUFBSSxJQUFJLEVBQUU7UUFDVixHQUFHO1FBQ0gsRUFBRTtLQUNMLENBQUMsSUFBSSxDQUFDLElBQUksQ0FBQyxDQUFDO0FBQ2pCLENBQUM7QUFFRCxNQUFNLFlBQVksR0FBd0I7SUFDdEMsSUFBSSxFQUFFLGVBQWU7SUFDckIsS0FBSyxFQUFFLE1BQU07SUFDYixXQUFXLEVBQUUscUVBQXFFO0lBQ2xGLE1BQU0sRUFBRTtRQUNKLElBQUksRUFBRSx1RUFBdUU7UUFDN0UsU0FBUyxFQUFFLFdBQVc7UUFDdEIsVUFBVSxFQUFFLDBEQUEwRDtRQUN0RSxJQUFJLEVBQUUsdUJBQXVCO1FBQzdCLE9BQU8sRUFBRSwrQ0FBK0M7UUFDeEQsU0FBUyxFQUFFLHVCQUF1QjtLQUNyQztJQUNELE1BQU0sRUFBRTtRQUNKLElBQUksRUFBRSxRQUFRO1FBQ2QsVUFBVSxFQUFFO1lBQ1IsSUFBSSxFQUFFLEVBQUUsSUFBSSxFQUFFLFFBQVEsRUFBRSxXQUFXLEVBQUUsc0NBQXNDLEVBQUU7WUFDN0UsU0FBUyxFQUFFLEVBQUUsSUFBSSxFQUFFLFFBQVEsRUFBRSxXQUFXLEVBQUUsV0FBVyxFQUFFO1lBQ3ZELFVBQVUsRUFBRTtnQkFDUixJQUFJLEVBQUUsT0FBTztnQkFDYixXQUFXLEVBQUUsUUFBUTtnQkFDckIsS0FBSyxFQUFFO29CQUNILElBQUksRUFBRSxRQUFRO29CQUNkLFVBQVUsRUFBRTt3QkFDUixJQUFJLEVBQUUsRUFBRSxJQUFJLEVBQUUsUUFBUSxFQUFFO3dCQUN4QixJQUFJLEVBQUUsRUFBRSxJQUFJLEVBQUUsUUFBUSxFQUFFO3dCQUN4QixPQUFPLEVBQUUsRUFBRTtxQkFDZDtpQkFDSjthQUNKO1lBQ0QsSUFBSSxFQUFFLEVBQUUsSUFBSSxFQUFFLFFBQVEsRUFBRSxXQUFXLEVBQUUsU0FBUyxFQUFFO1lBQ2hELE9BQU8sRUFBRTtnQkFDTCxJQUFJLEVBQUUsT0FBTztnQkFDYixLQUFLLEVBQUUsRUFBRSxJQUFJLEVBQUUsUUFBUSxFQUFFO2dCQUN6QixXQUFXLEVBQUUsb0NBQW9DO2FBQ3BEO1lBQ0QsU0FBUyxFQUFFLEVBQUUsSUFBSSxFQUFFLFNBQVMsRUFBRSxXQUFXLEVBQUUsY0FBYyxFQUFFO1NBQzlEO1FBQ0Qsb0JBQW9CLEVBQUUsS0FBSztLQUM5QjtJQUNELEtBQUssQ0FBQyxHQUFHLENBQUMsTUFBTTtRQUNaLElBQUksSUFBSSxHQUFHLFVBQVUsQ0FBQyxNQUFNLEVBQUUsTUFBTSxFQUFFLEVBQUUsQ0FBQyxDQUFDLElBQUksRUFBRSxDQUFDO1FBQ2pELE1BQU0sU0FBUyxHQUFHLENBQUEsTUFBTSxhQUFOLE1BQU0sdUJBQU4sTUFBTSxDQUFFLFNBQVMsTUFBSyxJQUFJLENBQUM7UUFFN0MsSUFBSSxDQUFDLElBQUksRUFBRSxDQUFDO1lBQ1IsTUFBTSxTQUFTLEdBQUcsVUFBVSxDQUFDLE1BQU0sRUFBRSxXQUFXLEVBQUUsRUFBRSxDQUFDLENBQUMsSUFBSSxFQUFFLElBQUksV0FBVyxDQUFDO1lBQzVFLElBQUksR0FBRyx1QkFBdUIsU0FBUyxLQUFLLENBQUM7UUFDakQsQ0FBQztRQUNELElBQUksQ0FBQyxPQUFPLENBQUMsSUFBSSxDQUFDLElBQUksQ0FBQyxFQUFFLENBQUM7WUFDdEIsTUFBTSxJQUFJLEtBQUssQ0FBQyxtQkFBbUIsSUFBSSxFQUFFLENBQUMsQ0FBQztRQUMvQyxDQUFDO1FBQ0QsSUFBSSxDQUFDLElBQUksQ0FBQyxVQUFVLENBQUMsY0FBYyxDQUFDLEVBQUUsQ0FBQztZQUNuQyxNQUFNLElBQUksS0FBSyxDQUFDLDJCQUEyQixJQUFJLEVBQUUsQ0FBQyxDQUFDO1FBQ3ZELENBQUM7UUFFRCxNQUFNLFFBQVEsR0FBRyxJQUFJLENBQUMsS0FBSyxDQUFDLElBQUksQ0FBQyxXQUFXLENBQUMsR0FBRyxDQUFDLEdBQUcsQ0FBQyxDQUFDLENBQUMsT0FBTyxDQUFDLE9BQU8sRUFBRSxFQUFFLENBQUMsQ0FBQztRQUM1RSxNQUFNLFNBQVMsR0FBRyxVQUFVLENBQUMsTUFBTSxFQUFFLFdBQVcsRUFBRSxFQUFFLENBQUMsQ0FBQyxJQUFJLEVBQUUsSUFBSSxRQUFRLENBQUM7UUFDekUsTUFBTSxNQUFNLEdBQUcsaUJBQWlCLENBQzVCLFNBQVMsRUFDVCxDQUFBLE1BQU0sYUFBTixNQUFNLHVCQUFOLE1BQU0sQ0FBRSxVQUFVLEtBQUksRUFBRSxFQUN4QixVQUFVLENBQUMsTUFBTSxFQUFFLE1BQU0sRUFBRSxFQUFFLENBQUMsRUFDOUIsS0FBSyxDQUFDLE9BQU8sQ0FBQyxNQUFNLGFBQU4sTUFBTSx1QkFBTixNQUFNLENBQUUsT0FBTyxDQUFDLENBQUMsQ0FBQyxDQUFDLE1BQU0sQ0FBQyxPQUFPLENBQUMsQ0FBQyxDQUFDLEVBQUUsQ0FDdkQsQ0FBQztRQUVGLE1BQU0sSUFBSSxHQUFHLFVBQVUsQ0FBQyxJQUFJLENBQUMsQ0FBQztRQUM5QixPQUFPLElBQUEsZ0NBQWMsRUFBQyxJQUFJLEVBQUUsS0FBSyxJQUFJLEVBQUU7WUFDbkMsTUFBTSxRQUFRLEdBQUcsTUFBTSxNQUFNLENBQUMsT0FBTyxDQUFDLE9BQU8sQ0FBQyxRQUFRLEVBQUUsa0JBQWtCLEVBQUUsSUFBSSxDQUFDLENBQUM7WUFDbEYsSUFBSSxLQUFLLEdBQUcsUUFBUSxDQUFDO1lBQ3JCLElBQUksUUFBYSxDQUFDO1lBQ2xCLElBQUksUUFBUSxFQUFFLENBQUM7Z0JBQ1gsSUFBSSxDQUFDLFNBQVM7b0JBQUUsTUFBTSxJQUFJLEtBQUssQ0FBQyxVQUFVLElBQUksd0JBQXdCLENBQUMsQ0FBQztnQkFDeEUsTUFBTSxRQUFRLEdBQUcsTUFBTSxJQUFBLG1CQUFRLEVBQUMsSUFBSSxDQUFDLENBQUM7Z0JBQ3RDLE1BQU0sSUFBSSxHQUFHLE1BQU0sQ0FBQyxJQUFJLENBQUMsTUFBTSxDQUFDLENBQUM7Z0JBQ2pDLE1BQU0sVUFBVSxHQUFHLE1BQU0sTUFBTSxDQUFDLE9BQU8sQ0FBQyxPQUFPLENBQUMsS0FBSyxFQUFFLGtCQUFrQixDQUFDLENBQUM7Z0JBQzNFLE1BQU0sUUFBUSxHQUFHLFVBQVUsQ0FBQyxJQUFJLENBQUMsQ0FBQyxJQUFTLEVBQUUsRUFBRSxDQUFDLElBQUksQ0FBQyxTQUFTLEtBQUssUUFBUSxDQUFDLElBQUksQ0FBQyxDQUFDO2dCQUNsRixJQUFJLGtCQUFrQixHQUFHLElBQUksQ0FBQztnQkFDOUIsSUFBSSxRQUFRLElBQUksQ0FBQyxRQUFRLENBQUMsTUFBTSxDQUFDLElBQUksQ0FBQztvQkFBRSxrQkFBa0IsR0FBRyxNQUFNLGtCQUFrQixDQUFDLFFBQVEsQ0FBQyxHQUFHLENBQUMsQ0FBQztnQkFDcEcsUUFBUSxHQUFHLE1BQU0sSUFBQSxtQ0FBaUIsRUFBQyxJQUFJLEVBQUUsUUFBUSxDQUFDLElBQUksRUFBRSxRQUFRLEVBQUUsSUFBSSxFQUFFLEtBQUssSUFBSSxFQUFFO29CQUMvRSxJQUFJLENBQUMsUUFBUSxDQUFDLE1BQU0sQ0FBQyxJQUFJLENBQUM7d0JBQUUsTUFBTSxJQUFBLG1DQUFpQixFQUFDLElBQUksRUFBRSxRQUFRLENBQUMsSUFBSSxFQUFFLElBQUksQ0FBQyxDQUFDO29CQUMvRSxNQUFNLEtBQUssR0FBRyxNQUFNLHFCQUFxQixDQUFDLFFBQVEsQ0FBQyxJQUFJLEVBQUUsS0FBSyxFQUFFLEVBQUUsU0FBUyxFQUFFLGtCQUFrQixFQUFFLENBQUMsQ0FBQztvQkFDbkcsSUFBSSxDQUFDLEtBQUs7d0JBQUUsTUFBTSxJQUFJLEtBQUssQ0FBQyx5QkFBeUIsSUFBSSxFQUFFLENBQUMsQ0FBQztvQkFDN0QsT0FBTyxLQUFLLENBQUM7Z0JBQ2pCLENBQUMsQ0FBQyxDQUFDO1lBQ1AsQ0FBQztpQkFBTSxDQUFDO2dCQUNKLEtBQUssR0FBRyxNQUFNLE1BQU0sQ0FBQyxPQUFPLENBQUMsT0FBTyxDQUFDLFFBQVEsRUFBRSxjQUFjLEVBQUUsSUFBSSxFQUFFLE1BQU0sQ0FBQyxDQUFDO2dCQUM3RSxJQUFJLENBQUMsS0FBSztvQkFBRSxNQUFNLElBQUksS0FBSyxDQUFDLDBCQUEwQixJQUFJLEVBQUUsQ0FBQyxDQUFDO2dCQUM5RCxRQUFRLEdBQUcsTUFBTSxxQkFBcUIsQ0FBQyxLQUFLLENBQUMsSUFBSSxDQUFDLENBQUM7WUFDdkQsQ0FBQztZQUNELE1BQU0sTUFBTSxHQUFHLEVBQUUsSUFBSSxFQUFFLEtBQU0sQ0FBQyxJQUFJLEVBQUUsR0FBRyxFQUFFLEtBQU0sQ0FBQyxHQUFHLEVBQUUsSUFBSSxFQUFFLFNBQVMsRUFBRSxDQUFDO1lBQ3ZFLElBQUksQ0FBQyxRQUFRLEVBQUUsQ0FBQztnQkFDWixNQUFNLE1BQU0sQ0FBQyxNQUFNLENBQUMsSUFBSSxLQUFLLENBQUMsNEJBQTRCLENBQUMsRUFBRTtvQkFDekQsSUFBSSxrQ0FBTyxNQUFNLEtBQUUsUUFBUSxFQUFFLEtBQUssR0FBRTtpQkFDdkMsQ0FBQyxDQUFDO1lBQ1AsQ0FBQztZQUNELHVDQUFZLE1BQU0sS0FBRSxRQUFRLEVBQUUsSUFBSSxFQUFFLEdBQUcsRUFBRSxRQUFRLENBQUMsR0FBRyxFQUFFLElBQUksRUFBRSxRQUFRLENBQUMsSUFBSSxFQUFFLGFBQWEsRUFBRSxRQUFRLENBQUMsSUFBSSxJQUFHO1FBQy9HLENBQUMsQ0FBQyxDQUFDO0lBQ1AsQ0FBQztDQUNKLENBQUM7QUFFRixNQUFNLFVBQVUsR0FBd0I7SUFDcEMsSUFBSSxFQUFFLGFBQWE7SUFDbkIsS0FBSyxFQUFFLFFBQVE7SUFDZixXQUFXLEVBQUUsb0RBQW9EO0lBQ2pFLE1BQU0sRUFBRSxFQUFFO0lBQ1YsTUFBTSxFQUFFLFFBQVEsRUFBRTtJQUNsQixLQUFLLENBQUMsR0FBRztRQUNMLE1BQU0sSUFBSSxHQUFVLE1BQU0sTUFBTSxDQUFDLE9BQU8sQ0FBQyxPQUFPLENBQUMsS0FBSyxFQUFFLGtCQUFrQixDQUFDLENBQUM7UUFDNUUsTUFBTSxLQUFLLEdBQUcsQ0FBQyxJQUFJLElBQUksRUFBRSxDQUFDLENBQUMsR0FBRyxDQUFDLENBQUMsSUFBSSxFQUFFLEVBQUUsQ0FBQyxDQUFDO1lBQ3RDLElBQUksRUFBRSxJQUFJLENBQUMsSUFBSTtZQUNmLEdBQUcsRUFBRSxJQUFJLENBQUMsR0FBRztZQUNiLElBQUksRUFBRSxJQUFJLENBQUMsSUFBSTtZQUNmLFNBQVMsRUFBRSxJQUFJLENBQUMsU0FBUztZQUN6QixRQUFRLEVBQUUsQ0FBQyxDQUFDLElBQUksQ0FBQyxTQUFTO1NBQzdCLENBQUMsQ0FBQyxDQUFDO1FBQ0osT0FBTyxFQUFFLEtBQUssRUFBRSxLQUFLLENBQUMsTUFBTSxFQUFFLFVBQVUsRUFBRSxLQUFLLEVBQUUsQ0FBQztJQUN0RCxDQUFDO0NBQ0osQ0FBQztBQUVGLE1BQU0sZ0JBQWdCLEdBQXdCO0lBQzFDLElBQUksRUFBRSxtQkFBbUI7SUFDekIsS0FBSyxFQUFFLE1BQU07SUFDYixXQUFXLEVBQUUscURBQXFEO0lBQ2xFLE1BQU0sRUFBRTtRQUNKLElBQUksRUFBRSxvQkFBb0I7UUFDMUIsU0FBUyxFQUFFLGlEQUFpRDtLQUMvRDtJQUNELE1BQU0sRUFBRTtRQUNKLElBQUksRUFBRSxRQUFRO1FBQ2QsVUFBVSxFQUFFO1lBQ1IsSUFBSSxFQUFFLEVBQUUsSUFBSSxFQUFFLFFBQVEsRUFBRSxXQUFXLEVBQUUsb0JBQW9CLEVBQUU7WUFDM0QsU0FBUyxFQUFFLEVBQUUsSUFBSSxFQUFFLFFBQVEsRUFBRSxXQUFXLEVBQUUsWUFBWSxFQUFFO1NBQzNEO1FBQ0QsUUFBUSxFQUFFLENBQUMsV0FBVyxDQUFDO1FBQ3ZCLG9CQUFvQixFQUFFLEtBQUs7S0FDOUI7SUFDRCxLQUFLLENBQUMsR0FBRyxDQUFDLE1BQU07UUFDWixNQUFNLFNBQVMsR0FBRyxVQUFVLENBQUMsTUFBTSxFQUFFLFdBQVcsRUFBRSxFQUFFLENBQUMsQ0FBQyxJQUFJLEVBQUUsQ0FBQztRQUM3RCxJQUFJLENBQUMsU0FBUyxFQUFFLENBQUM7WUFDYixNQUFNLElBQUksS0FBSyxDQUFDLGdCQUFnQixDQUFDLENBQUM7UUFDdEMsQ0FBQztRQUNELElBQUksSUFBSSxHQUFHLFVBQVUsQ0FBQyxNQUFNLEVBQUUsTUFBTSxFQUFFLEVBQUUsQ0FBQyxDQUFDLElBQUksRUFBRSxDQUFDO1FBQ2pELElBQUksQ0FBQyxJQUFJLEVBQUUsQ0FBQztZQUNSLE1BQU0sUUFBUSxHQUFHLG9CQUFvQixFQUFFLENBQUM7WUFDeEMsSUFBSSxHQUFHLFFBQVEsQ0FBQyxDQUFDLENBQUMsSUFBSSxFQUFFLENBQUM7UUFDN0IsQ0FBQztRQUNELElBQUksQ0FBQyxJQUFJLEVBQUUsQ0FBQztZQUNSLE1BQU0sSUFBSSxLQUFLLENBQUMsa0JBQWtCLENBQUMsQ0FBQztRQUN4QyxDQUFDO1FBRUQscUNBQXFDO1FBQ3JDLG1GQUFtRjtRQUNuRixNQUFNLFdBQVcsR0FBRyxNQUFNLG1CQUFtQixDQUFDLElBQUksQ0FBQyxDQUFDO1FBQ3BELE1BQU0sVUFBVSxHQUFHLE1BQU0sMEJBQTBCLENBQUMsU0FBUyxDQUFDLENBQUM7UUFDL0QsTUFBTSxRQUFRLEdBQUcsc0JBQXNCLENBQUMsV0FBVyxFQUFFLFVBQVUsQ0FBQyxDQUFDO1FBQ2pFLElBQUksUUFBUSxFQUFFLENBQUM7WUFDWCxPQUFPO2dCQUNILElBQUk7Z0JBQ0osU0FBUztnQkFDVCxPQUFPLEVBQUUsTUFBTTtnQkFDZixRQUFRLEVBQUUsSUFBSTtnQkFDZCxhQUFhLEVBQUUsSUFBSTtnQkFDbkIsUUFBUSxFQUFFLEVBQUUsSUFBSSxFQUFFLFFBQVEsQ0FBQyxJQUFJLEVBQUUsSUFBSSxFQUFFLFFBQVEsQ0FBQyxJQUFJLEVBQUUsSUFBSSxFQUFFLFFBQVEsQ0FBQyxJQUFJLEVBQUU7Z0JBQzNFLFVBQVUsRUFBRSxXQUFXO2FBQzFCLENBQUM7UUFDTixDQUFDO1FBRUQsd0NBQXdDO1FBQ3hDLE1BQU0sU0FBUyxHQUFHLFNBQVMsQ0FBQyxVQUFVLENBQUMsS0FBSyxDQUFDLENBQUM7UUFDOUMsSUFBSSxPQUFPLEdBQUcsU0FBUyxDQUFDO1FBRXhCLElBQUksU0FBUyxFQUFFLENBQUM7WUFDWixNQUFNLE1BQU0sQ0FBQyxPQUFPLENBQUMsT0FBTyxDQUFDLEtBQUssRUFBRSxrQkFBa0IsRUFBRSxFQUFFLElBQUksRUFBRSxJQUFJLEVBQUUsU0FBUyxFQUFFLENBQUMsQ0FBQztRQUN2RixDQUFDO2FBQU0sQ0FBQztZQUNKLDJCQUEyQjtZQUMzQixPQUFPLEdBQUcsUUFBUSxDQUFDO1lBQ25CLE1BQU0sWUFBWSxHQUFRLE1BQU0sTUFBTSxDQUFDLE9BQU8sQ0FBQyxPQUFPLENBQUMsS0FBSyxFQUFFLHNCQUFzQixFQUFFO2dCQUNsRixJQUFJLEVBQUUsc0JBQVcsQ0FBQyxJQUFJO2dCQUN0QixNQUFNLEVBQUUsb0JBQW9CO2dCQUM1QixJQUFJLEVBQUUsQ0FBQyxJQUFJLEVBQUUsU0FBUyxDQUFDO2FBQzFCLENBQUMsQ0FBQztZQUNILElBQUksQ0FBQyxZQUFZLElBQUksWUFBWSxDQUFDLEVBQUUsS0FBSyxJQUFJLEVBQUUsQ0FBQztnQkFDNUMsTUFBTSxJQUFJLEtBQUssQ0FDWCxhQUFhLFlBQVksSUFBSSxZQUFZLENBQUMsS0FBSyxDQUFDLENBQUMsQ0FBQyxZQUFZLENBQUMsS0FBSyxDQUFDLENBQUMsQ0FBQyxNQUFNLEVBQUU7b0JBQy9FLENBQUMsWUFBWSxJQUFJLFlBQVksQ0FBQyxxQkFBcUI7d0JBQy9DLENBQUMsQ0FBQyxnQkFBZ0IsWUFBWSxDQUFDLHFCQUFxQixDQUFDLElBQUksQ0FBQyxJQUFJLENBQUMsSUFBSSxLQUFLLEVBQUU7d0JBQzFFLENBQUMsQ0FBQyxFQUFFLENBQUMsQ0FDWixDQUFDO1lBQ04sQ0FBQztRQUNMLENBQUM7UUFFRCxpREFBaUQ7UUFDakQsTUFBTSxLQUFLLEdBQUcsTUFBTSxtQkFBbUIsQ0FBQyxJQUFJLENBQUMsQ0FBQztRQUM5QyxNQUFNLFFBQVEsR0FBRyxzQkFBc0IsQ0FBQyxLQUFLLEVBQUUsVUFBVSxDQUFDLENBQUM7UUFDM0QsSUFBSSxDQUFDLFFBQVEsRUFBRSxDQUFDO1lBQ1osTUFBTSxPQUFPLEdBQUcsS0FBSyxDQUFDLEdBQUcsQ0FBQyxDQUFDLENBQU0sRUFBRSxFQUFFLENBQUMsQ0FBQyxDQUFDLElBQUksSUFBSSxDQUFDLENBQUMsSUFBSSxDQUFDLENBQUMsSUFBSSxDQUFDLElBQUksQ0FBQyxJQUFJLEtBQUssQ0FBQztZQUM1RSxNQUFNLElBQUksS0FBSyxDQUNYLGVBQWUsSUFBSSxZQUFZLFNBQVMsUUFBUSxPQUFPLElBQUk7Z0JBQzNELFNBQVMsT0FBTyxFQUFFLENBQ3JCLENBQUM7UUFDTixDQUFDO1FBQ0QsT0FBTyxFQUFFLElBQUksRUFBRSxTQUFTLEVBQUUsT0FBTyxFQUFFLFFBQVEsRUFBRSxJQUFJLEVBQUUsVUFBVSxFQUFFLEtBQUssRUFBRSxDQUFDO0lBQzNFLENBQUM7Q0FDSixDQUFDO0FBRUYsTUFBTSxtQkFBbUIsR0FBd0I7SUFDN0MsSUFBSSxFQUFFLHNCQUFzQjtJQUM1QixLQUFLLEVBQUUsTUFBTTtJQUNiLFdBQVcsRUFBRSxtQkFBbUI7SUFDaEMsTUFBTSxFQUFFO1FBQ0osU0FBUyxFQUFFLFNBQVM7S0FDdkI7SUFDRCxNQUFNLEVBQUU7UUFDSixJQUFJLEVBQUUsUUFBUTtRQUNkLFVBQVUsRUFBRTtZQUNSLFNBQVMsRUFBRSxFQUFFLElBQUksRUFBRSxRQUFRLEVBQUUsV0FBVyxFQUFFLFNBQVMsRUFBRTtTQUN4RDtRQUNELFFBQVEsRUFBRSxDQUFDLFdBQVcsQ0FBQztRQUN2QixvQkFBb0IsRUFBRSxLQUFLO0tBQzlCO0lBQ0QsS0FBSyxDQUFDLEdBQUcsQ0FBQyxNQUFNO1FBQ1osTUFBTSxTQUFTLEdBQUcsVUFBVSxDQUFDLE1BQU0sRUFBRSxXQUFXLEVBQUUsRUFBRSxDQUFDLENBQUMsSUFBSSxFQUFFLENBQUM7UUFDN0QsSUFBSSxDQUFDLFNBQVMsRUFBRSxDQUFDO1lBQ2IsTUFBTSxJQUFJLEtBQUssQ0FBQyxxQkFBcUIsQ0FBQyxDQUFDO1FBQzNDLENBQUM7UUFDRCxNQUFNLE1BQU0sQ0FBQyxPQUFPLENBQUMsT0FBTyxDQUFDLEtBQUssRUFBRSxrQkFBa0IsRUFBRSxFQUFFLElBQUksRUFBRSxTQUFTLEVBQUUsQ0FBQyxDQUFDO1FBQzdFLE9BQU8sRUFBRSxTQUFTLEVBQUUsT0FBTyxFQUFFLElBQUksRUFBRSxDQUFDO0lBQ3hDLENBQUM7Q0FDSixDQUFDO0FBRUYsTUFBTSxrQkFBa0IsR0FBd0I7SUFDNUMsSUFBSSxFQUFFLHFCQUFxQjtJQUMzQixLQUFLLEVBQUUsUUFBUTtJQUNmLFdBQVcsRUFBRSxlQUFlO0lBQzVCLE1BQU0sRUFBRTtRQUNKLElBQUksRUFBRSxvQkFBb0I7S0FDN0I7SUFDRCxNQUFNLEVBQUU7UUFDSixJQUFJLEVBQUUsUUFBUTtRQUNkLFVBQVUsRUFBRTtZQUNSLElBQUksRUFBRSxFQUFFLElBQUksRUFBRSxRQUFRLEVBQUUsV0FBVyxFQUFFLG9CQUFvQixFQUFFO1NBQzlEO1FBQ0Qsb0JBQW9CLEVBQUUsS0FBSztLQUM5QjtJQUNELEtBQUssQ0FBQyxHQUFHLENBQUMsTUFBTTtRQUNaLElBQUksSUFBSSxHQUFHLFVBQVUsQ0FBQyxNQUFNLEVBQUUsTUFBTSxFQUFFLEVBQUUsQ0FBQyxDQUFDLElBQUksRUFBRSxDQUFDO1FBQ2pELElBQUksQ0FBQyxJQUFJLEVBQUUsQ0FBQztZQUNSLE1BQU0sUUFBUSxHQUFHLG9CQUFvQixFQUFFLENBQUM7WUFDeEMsSUFBSSxHQUFHLFFBQVEsQ0FBQyxDQUFDLENBQUMsSUFBSSxFQUFFLENBQUM7UUFDN0IsQ0FBQztRQUNELElBQUksQ0FBQyxJQUFJLEVBQUUsQ0FBQztZQUNSLE1BQU0sSUFBSSxLQUFLLENBQUMsa0JBQWtCLENBQUMsQ0FBQztRQUN4QyxDQUFDO1FBQ0QsTUFBTSxJQUFJLEdBQVEsTUFBTSxNQUFNLENBQUMsT0FBTyxDQUFDLE9BQU8sQ0FBQyxLQUFLLEVBQUUsaUJBQWlCLENBQUMsQ0FBQztRQUN6RSxNQUFNLEtBQUssR0FBRyxjQUFjLENBQUMsSUFBSSxFQUFFLElBQUksQ0FBQyxDQUFDO1FBQ3pDLElBQUksQ0FBQyxLQUFLLEVBQUUsQ0FBQztZQUNULE1BQU0sSUFBSSxLQUFLLENBQUMsYUFBYSxJQUFJLEVBQUUsQ0FBQyxDQUFDO1FBQ3pDLENBQUM7UUFDRCxNQUFNLEtBQUssR0FBRyxrQkFBa0IsQ0FBQyxLQUFLLENBQUMsQ0FBQztRQUN4QyxPQUFPO1lBQ0gsSUFBSTtZQUNKLFFBQVEsRUFBRSxTQUFTLENBQVMsS0FBSyxDQUFDLElBQUksRUFBRSxFQUFFLENBQUM7WUFDM0MsS0FBSyxFQUFFLEtBQUssQ0FBQyxNQUFNO1lBQ25CLFVBQVUsRUFBRSxLQUFLO1NBQ3BCLENBQUM7SUFDTixDQUFDO0NBQ0osQ0FBQztBQUVGLE1BQU0sU0FBUyxHQUF3QjtJQUNuQyxJQUFJLEVBQUUsWUFBWTtJQUNsQixLQUFLLEVBQUUsY0FBYztJQUNyQixXQUFXLEVBQUUsMENBQTBDO0lBQ3ZELE1BQU0sRUFBRTtRQUNKLElBQUksRUFBRSxTQUFTO0tBQ2xCO0lBQ0QsTUFBTSxFQUFFO1FBQ0osSUFBSSxFQUFFLFFBQVE7UUFDZCxVQUFVLEVBQUU7WUFDUixJQUFJLEVBQUUsRUFBRSxJQUFJLEVBQUUsUUFBUSxFQUFFLFdBQVcsRUFBRSxTQUFTLEVBQUU7U0FDbkQ7UUFDRCxRQUFRLEVBQUUsQ0FBQyxNQUFNLENBQUM7UUFDbEIsb0JBQW9CLEVBQUUsS0FBSztLQUM5QjtJQUNELEtBQUssQ0FBQyxHQUFHLENBQUMsTUFBTTtRQUNaLE1BQU0sSUFBSSxHQUFHLFVBQVUsQ0FBQyxNQUFNLEVBQUUsTUFBTSxFQUFFLEVBQUUsQ0FBQyxDQUFDLElBQUksRUFBRSxDQUFDO1FBQ25ELElBQUksQ0FBQyxJQUFJO1lBQUUsTUFBTSxJQUFJLEtBQUssQ0FBQyxXQUFXLENBQUMsQ0FBQztRQUN4QyxNQUFNLElBQUksR0FBUSxNQUFNLE1BQU0sQ0FBQyxPQUFPLENBQUMsT0FBTyxDQUFDLEtBQUssRUFBRSxpQkFBaUIsQ0FBQyxDQUFDO1FBQ3pFLE1BQU0sSUFBSSxHQUFHLENBQUMsSUFBUyxFQUFPLEVBQUU7WUFDNUIsSUFBSSxDQUFDLElBQUk7Z0JBQUUsT0FBTyxJQUFJLENBQUM7WUFDdkIsSUFBSSxTQUFTLENBQVMsSUFBSSxDQUFDLElBQUksRUFBRSxFQUFFLENBQUMsS0FBSyxJQUFJO2dCQUFFLE9BQU8sSUFBSSxDQUFDO1lBQzNELEtBQUssTUFBTSxLQUFLLElBQUksQ0FBQyxJQUFJLENBQUMsUUFBUSxJQUFJLEVBQUUsQ0FBQyxFQUFFLENBQUM7Z0JBQ3hDLE1BQU0sR0FBRyxHQUFHLElBQUksQ0FBQyxLQUFLLENBQUMsQ0FBQztnQkFDeEIsSUFBSSxHQUFHO29CQUFFLE9BQU8sR0FBRyxDQUFDO1lBQ3hCLENBQUM7WUFDRCxPQUFPLElBQUksQ0FBQztRQUNoQixDQUFDLENBQUM7UUFDRixNQUFNLEtBQUssR0FBRyxJQUFJLENBQUMsSUFBSSxDQUFDLENBQUM7UUFDekIsTUFBTSxNQUFNLEdBQVEsTUFBTSxNQUFNLENBQUMsT0FBTyxDQUFDLE9BQU8sQ0FBQyxLQUFLLEVBQUUsWUFBWSxFQUFFLElBQUksQ0FBQyxDQUFDO1FBQzVFLE9BQU87WUFDSCxXQUFXLEVBQUUsQ0FBQyxDQUFDLEtBQUs7WUFDcEIsWUFBWSxFQUFFLEtBQUssQ0FBQyxDQUFDLENBQUMsTUFBTSxDQUFDLElBQUksQ0FBQyxLQUFLLENBQUMsQ0FBQyxDQUFDLENBQUMsRUFBRTtZQUM3QyxRQUFRLEVBQUUsS0FBSyxJQUFJLElBQUk7WUFDdkIsZUFBZSxFQUFFLE1BQU0sQ0FBQyxDQUFDLENBQUMsTUFBTSxDQUFDLElBQUksQ0FBQyxNQUFNLENBQUMsQ0FBQyxDQUFDLENBQUMsRUFBRTtZQUNsRCxXQUFXLEVBQUUsTUFBTSxJQUFJLElBQUk7U0FDOUIsQ0FBQztJQUNOLENBQUM7Q0FDSixDQUFDO0FBRUYsd0VBQXdFO0FBRXhFLE1BQU0sWUFBWSxHQUF3QjtJQUN0QyxJQUFJLEVBQUUsZUFBZTtJQUNyQixLQUFLLEVBQUUsTUFBTTtJQUNiLFdBQVcsRUFBRSx1SEFBdUg7SUFDcEksTUFBTSxFQUFFO1FBQ0osSUFBSSxFQUFFLG9CQUFvQjtRQUMxQixPQUFPLEVBQUUsNEJBQTRCO0tBQ3hDO0lBQ0QsTUFBTSxFQUFFO1FBQ0osSUFBSSxFQUFFLFFBQVE7UUFDZCxVQUFVLEVBQUU7WUFDUixJQUFJLEVBQUUsRUFBRSxJQUFJLEVBQUUsUUFBUSxFQUFFLFdBQVcsRUFBRSxvQkFBb0IsRUFBRTtZQUMzRCxPQUFPLEVBQUUsRUFBRSxJQUFJLEVBQUUsUUFBUSxFQUFFLFdBQVcsRUFBRSxpQkFBaUIsRUFBRTtTQUM5RDtRQUNELG9CQUFvQixFQUFFLEtBQUs7S0FDOUI7SUFDRCxLQUFLLENBQUMsR0FBRyxDQUFDLE1BQU07UUFDWixNQUFNLElBQUksR0FBRyxVQUFVLENBQUMsTUFBTSxFQUFFLE1BQU0sRUFBRSxHQUFHLENBQUMsSUFBSSxHQUFHLENBQUM7UUFDcEQsTUFBTSxNQUFNLEdBQUcsTUFBTSxNQUFNLENBQUMsT0FBTyxDQUFDLE9BQU8sQ0FBQyxLQUFLLEVBQUUsc0JBQXNCLEVBQUU7WUFDdkUsSUFBSSxFQUFFLHNCQUFXLENBQUMsSUFBSTtZQUN0QixNQUFNLEVBQUUsY0FBYztZQUN0QixJQUFJLEVBQUUsQ0FBQyxJQUFJLENBQUM7U0FDZixDQUFDLENBQUM7UUFDSCxJQUFJLENBQUMsTUFBTSxJQUFJLE1BQU0sQ0FBQyxFQUFFLEtBQUssS0FBSyxFQUFFLENBQUM7WUFDakMsTUFBTSxJQUFJLEtBQUssQ0FBQyxDQUFDLE1BQU0sSUFBSSxNQUFNLENBQUMsS0FBSyxDQUFDLElBQUksUUFBUSxDQUFDLENBQUM7UUFDMUQsQ0FBQztRQUNELE1BQU0sT0FBTyxHQUFHLFVBQVUsQ0FBQyxNQUFNLEVBQUUsU0FBUyxFQUFFLEVBQUUsQ0FBQyxDQUFDLElBQUksRUFBRSxDQUFDO1FBQ3pELElBQUksT0FBTyxJQUFJLE1BQU0sQ0FBQyxNQUFNLEVBQUUsQ0FBQztZQUMzQixNQUFNLEdBQUcsR0FBRyxJQUFBLGNBQU8sRUFBQyxPQUFPLENBQUMsQ0FBQztZQUM3QixNQUFNLElBQUEsZ0JBQUssRUFBQyxJQUFBLGNBQU8sRUFBQyxHQUFHLENBQUMsRUFBRSxFQUFFLFNBQVMsRUFBRSxJQUFJLEVBQUUsQ0FBQyxDQUFDO1lBQy9DLE1BQU0sSUFBQSxvQkFBUyxFQUFDLEdBQUcsRUFBRSxNQUFNLENBQUMsSUFBSSxDQUFDLE1BQU0sQ0FBQyxNQUFNLENBQUMsTUFBTSxDQUFDLEVBQUUsUUFBUSxDQUFDLENBQUMsQ0FBQztZQUNuRSx1Q0FBWSxNQUFNLEtBQUUsTUFBTSxFQUFFLFNBQVMsRUFBRSxPQUFPLEVBQUUsR0FBRyxJQUFHO1FBQzFELENBQUM7UUFDRCxPQUFPLE1BQU0sQ0FBQztJQUNsQixDQUFDO0NBQ0osQ0FBQztBQUVGLE1BQU0sV0FBVyxHQUF3QjtJQUNyQyxJQUFJLEVBQUUsY0FBYztJQUNwQixLQUFLLEVBQUUsTUFBTTtJQUNiLFdBQVcsRUFBRSwyREFBMkQ7SUFDeEUsTUFBTSxFQUFFLEVBQUU7SUFDVixNQUFNLEVBQUUsRUFBRSxJQUFJLEVBQUUsUUFBUSxFQUFFLFVBQVUsRUFBRSxFQUFFLEVBQUUsb0JBQW9CLEVBQUUsS0FBSyxFQUFFO0lBQ3ZFLEtBQUssQ0FBQyxHQUFHO1FBQ0wsTUFBTSxJQUFJLEdBQVEsTUFBTSxNQUFNLENBQUMsT0FBTyxDQUFDLE9BQU8sQ0FBQyxLQUFLLEVBQUUsWUFBWSxDQUFDLENBQUM7UUFDcEUsTUFBTSxNQUFNLEdBQVEsTUFBTSxNQUFNLENBQUMsT0FBTyxDQUFDLE9BQU8sQ0FBQyxLQUFLLEVBQUUscUJBQXFCLENBQUMsQ0FBQztRQUMvRSxNQUFNLElBQUksR0FBRyxPQUFPLE1BQU0sS0FBSyxRQUFRLENBQUMsQ0FBQyxDQUFDLE1BQU0sQ0FBQyxDQUFDLENBQUMsQ0FBQyxNQUFNLElBQUksTUFBTSxDQUFDLElBQUksQ0FBQyxDQUFDO1FBQzNFLElBQUksQ0FBQyxJQUFJO1lBQUUsTUFBTSxJQUFJLEtBQUssQ0FBQyxnQkFBZ0IsR0FBRyxJQUFJLENBQUMsU0FBUyxDQUFDLE1BQU0sQ0FBQyxDQUFDLENBQUM7UUFDdEUsaURBQWlEO1FBQ2pELElBQUksS0FBSyxHQUFRLElBQUksQ0FBQztRQUN0QixJQUFJLENBQUM7WUFDRCxLQUFLLEdBQUcsTUFBTSxNQUFNLENBQUMsT0FBTyxDQUFDLE9BQU8sQ0FBQyxLQUFLLEVBQUUsa0JBQWtCLENBQUMsQ0FBQztRQUNwRSxDQUFDO1FBQUMsT0FBTyxDQUFDLEVBQUUsQ0FBQztZQUNULEtBQUssR0FBRyxNQUFNLENBQUUsQ0FBVyxDQUFDLE9BQU8sSUFBSSxDQUFDLENBQUMsQ0FBQztRQUM5QyxDQUFDO1FBQ0QsTUFBTSxNQUFNLEdBQUcsTUFBTSxNQUFNLENBQUMsT0FBTyxDQUFDLE9BQU8sQ0FBQyxLQUFLLEVBQUUsWUFBWSxFQUFFLElBQUksQ0FBQyxDQUFDO1FBQ3ZFLE9BQU8sRUFBRSxLQUFLLEVBQUUsSUFBSSxFQUFFLFNBQVMsRUFBRSxJQUFJLEVBQUUsS0FBSyxFQUFFLE1BQU0sRUFBRSxDQUFDO0lBQzNELENBQUM7Q0FDSixDQUFDO0FBRUYsTUFBTSxXQUFXLEdBQXdCO0lBQ3JDLElBQUksRUFBRSxjQUFjO0lBQ3BCLEtBQUssRUFBRSxNQUFNO0lBQ2IsV0FBVyxFQUNQLHlEQUF5RDtRQUN6RCxtRkFBbUY7UUFDbkYsMERBQTBEO1FBQzFELG9EQUFvRDtRQUNoRCw4REFBOEQ7UUFDOUQsK0VBQStFO0lBQ3ZGLE1BQU0sRUFBRTtRQUNKLEdBQUcsRUFBRSxvREFBb0Q7UUFDekQsUUFBUSxFQUFFLG1HQUFtRztRQUM3RyxJQUFJLEVBQUUsdUJBQXVCO1FBQzdCLFNBQVMsRUFBRSx1QkFBdUI7UUFDbEMsV0FBVyxFQUFFLG1DQUFtQztRQUNoRCxXQUFXLEVBQUUsa0RBQWtEO0tBQ2xFO0lBQ0QsTUFBTSxFQUFFO1FBQ0osSUFBSSxFQUFFLFFBQVE7UUFDZCxVQUFVLEVBQUU7WUFDUixHQUFHLEVBQUUsRUFBRSxJQUFJLEVBQUUsUUFBUSxFQUFFLFdBQVcsRUFBRSxvREFBb0QsRUFBRTtZQUMxRixRQUFRLEVBQUUsRUFBRSxJQUFJLEVBQUUsUUFBUSxFQUFFLFdBQVcsRUFBRSxrQ0FBa0MsRUFBRTtZQUM3RSxJQUFJLEVBQUUsRUFBRSxJQUFJLEVBQUUsU0FBUyxFQUFFLFdBQVcsRUFBRSxvQkFBb0IsRUFBRTtZQUM1RCxTQUFTLEVBQUUsRUFBRSxJQUFJLEVBQUUsU0FBUyxFQUFFLFdBQVcsRUFBRSx1QkFBdUIsRUFBRTtZQUNwRSxXQUFXLEVBQUUsRUFBRSxJQUFJLEVBQUUsUUFBUSxFQUFFLFdBQVcsRUFBRSxxQkFBcUIsRUFBRTtZQUNuRSxXQUFXLEVBQUUsRUFBRSxJQUFJLEVBQUUsU0FBUyxFQUFFLFdBQVcsRUFBRSx5QkFBeUIsRUFBRTtTQUMzRTtRQUNELFFBQVEsRUFBRSxDQUFDLEtBQUssQ0FBQztRQUNqQixvQkFBb0IsRUFBRSxLQUFLO0tBQzlCO0lBQ0QsS0FBSyxDQUFDLEdBQUcsQ0FBQyxNQUFNO1FBQ1osTUFBTSxHQUFHLEdBQUcsVUFBVSxDQUFDLE1BQU0sRUFBRSxLQUFLLEVBQUUsRUFBRSxDQUFDLENBQUMsSUFBSSxFQUFFLENBQUM7UUFDakQsSUFBSSxDQUFDLEdBQUcsQ0FBQyxVQUFVLENBQUMsY0FBYyxDQUFDO1lBQUUsTUFBTSxJQUFJLEtBQUssQ0FBQywyQkFBMkIsR0FBRyxFQUFFLENBQUMsQ0FBQztRQUN2RixJQUFJLENBQUMsR0FBRyxDQUFDLFFBQVEsQ0FBQyxRQUFRLENBQUM7WUFBRSxNQUFNLElBQUksS0FBSyxDQUFDLHNCQUFzQixHQUFHLEVBQUUsQ0FBQyxDQUFDO1FBQzFFLE1BQU0sU0FBUyxHQUFHLENBQUEsTUFBTSxhQUFOLE1BQU0sdUJBQU4sTUFBTSxDQUFFLFNBQVMsTUFBSyxJQUFJLENBQUM7UUFFN0MsdURBQXVEO1FBQ3ZELDRDQUE0QztRQUM1QyxJQUFJLGNBQWMsR0FBRyxLQUFLLENBQUM7UUFDM0IsSUFBSSxDQUFBLE1BQU0sYUFBTixNQUFNLHVCQUFOLE1BQU0sQ0FBRSxJQUFJLE1BQUssSUFBSSxFQUFFLENBQUM7WUFDeEIsTUFBTSxJQUFJLEdBQUcsTUFBTSxnQkFBZ0IsRUFBRSxDQUFDO1lBQ3RDLElBQUksSUFBSSxDQUFDLFlBQVksRUFBRSxDQUFDO2dCQUNwQixJQUFJLENBQUEsTUFBTSxhQUFOLE1BQU0sdUJBQU4sTUFBTSxDQUFFLFdBQVcsTUFBSyxJQUFJO29CQUFFLE1BQU0sc0JBQXNCLENBQUMsSUFBSSxDQUFDLFVBQVUsRUFBRSxZQUFZLEdBQUcsRUFBRSxDQUFDLENBQUM7Z0JBQ25HLHlEQUF5RDtnQkFDekQsc0RBQXNEO2dCQUN0RCxjQUFjLEdBQUcsSUFBSSxDQUFDO1lBQzFCLENBQUM7UUFDTCxDQUFDO1FBRUQsZ0RBQWdEO1FBQ2hELE1BQU0sY0FBYyxHQUFHLEdBQUcsQ0FBQyxLQUFLLENBQUMsY0FBYyxDQUFDLE1BQU0sQ0FBQyxDQUFDLEtBQUssQ0FBQyxHQUFHLENBQUMsQ0FBQyxLQUFLLENBQUMsQ0FBQyxFQUFFLENBQUMsQ0FBQyxDQUFDLENBQUM7UUFDaEYsSUFBSSxTQUFTLEdBQUcsYUFBYSxDQUFDO1FBQzlCLEtBQUssTUFBTSxPQUFPLElBQUksY0FBYyxFQUFFLENBQUM7WUFDbkMsSUFBSSxDQUFDLE9BQU87Z0JBQUUsU0FBUztZQUN2QixTQUFTLEdBQUcsR0FBRyxTQUFTLElBQUksT0FBTyxFQUFFLENBQUM7WUFDdEMsTUFBTSxNQUFNLEdBQUcsTUFBTSxNQUFNLENBQUMsT0FBTyxDQUFDLE9BQU8sQ0FBQyxRQUFRLEVBQUUsa0JBQWtCLEVBQUUsU0FBUyxDQUFDLENBQUM7WUFDckYsSUFBSSxDQUFDLE1BQU0sRUFBRSxDQUFDO2dCQUNWLE1BQU0sT0FBTyxHQUFHLE1BQU0sTUFBTSxDQUFDLE9BQU8sQ0FBQyxPQUFPLENBQUMsUUFBUSxFQUFFLGNBQWMsRUFBRSxTQUFTLEVBQUUsSUFBSSxDQUFDLENBQUM7Z0JBQ3hGLElBQUksQ0FBQyxPQUFPO29CQUFFLE1BQU0sSUFBSSxLQUFLLENBQUMsV0FBVyxTQUFTLEVBQUUsQ0FBQyxDQUFDO1lBQzFELENBQUM7UUFDTCxDQUFDO1FBRUQsSUFBSSxRQUFRLEdBQUcsVUFBVSxDQUFDLE1BQU0sRUFBRSxVQUFVLEVBQUUsRUFBRSxDQUFDLENBQUMsSUFBSSxFQUFFLElBQUksSUFBSSxDQUFDO1FBQ2pFLElBQUksUUFBUSxLQUFLLElBQUk7WUFBRSxRQUFRLEdBQUcseURBQXlELENBQUM7YUFDdkYsSUFBSSxRQUFRLEtBQUssT0FBTyxJQUFJLFFBQVEsS0FBSyxJQUFJO1lBQUUsUUFBUSxHQUFHLHdEQUF3RCxDQUFDO1FBQ3hILE1BQU0sSUFBSSxHQUFRLE1BQU0sTUFBTSxDQUFDLE9BQU8sQ0FBQyxPQUFPLENBQUMsUUFBUSxFQUFFLFdBQVcsRUFBRTtZQUNsRSxPQUFPLEVBQUUsT0FBTztZQUNoQixNQUFNLEVBQUUsR0FBRztZQUNYLFFBQVE7WUFDUixTQUFTO1NBQ1osQ0FBQyxDQUFDO1FBQ0gsSUFBSSxDQUFDLElBQUksSUFBSSxDQUFDLElBQUksQ0FBQyxJQUFJLEVBQUUsQ0FBQztZQUN0QixNQUFNLElBQUksS0FBSyxDQUFDLHVCQUF1QixHQUFHLDZCQUE2QixDQUFDLENBQUM7UUFDN0UsQ0FBQztRQUNELE1BQU0sTUFBTSxHQUFRLEVBQUUsSUFBSSxFQUFFLElBQUksQ0FBQyxJQUFJLEVBQUUsR0FBRyxFQUFFLElBQUksQ0FBQyxHQUFHLElBQUksR0FBRyxFQUFFLElBQUksRUFBRSxJQUFJLENBQUMsSUFBSSxJQUFJLElBQUksRUFBRSxRQUFRLEVBQUUsQ0FBQztRQUVqRyxJQUFJLENBQUEsTUFBTSxhQUFOLE1BQU0sdUJBQU4sTUFBTSxDQUFFLElBQUksTUFBSyxJQUFJLEVBQUUsQ0FBQztZQUN4Qiw4REFBOEQ7WUFDOUQsTUFBTSxPQUFPLEdBQUcsVUFBVSxDQUFDLE1BQU0sRUFBRSxhQUFhLEVBQUUsS0FBSyxDQUFDLElBQUksS0FBSyxDQUFDO1lBQ2xFLElBQUksQ0FBQztnQkFDRCxNQUFNLE1BQU0sQ0FBQyxPQUFPLENBQUMsT0FBTyxDQUFDLEtBQUssRUFBRSxZQUFZLEVBQUUsSUFBSSxDQUFDLElBQUksQ0FBQyxDQUFDO1lBQ2pFLENBQUM7WUFBQyxPQUFPLENBQUMsRUFBRSxDQUFDO2dCQUNULCtCQUErQjtZQUNuQyxDQUFDO1lBQ0QsTUFBTSxRQUFRLEdBQUcsSUFBSSxDQUFDLEdBQUcsRUFBRSxHQUFHLE9BQU8sQ0FBQztZQUN0QyxJQUFJLE9BQU8sR0FBRyxFQUFFLENBQUM7WUFDakIsT0FBTyxJQUFJLENBQUMsR0FBRyxFQUFFLEdBQUcsUUFBUSxFQUFFLENBQUM7Z0JBQzNCLE1BQU0sSUFBSSxPQUFPLENBQUMsQ0FBQyxPQUFPLEVBQUUsRUFBRSxDQUFDLFVBQVUsQ0FBQyxPQUFPLEVBQUUsR0FBRyxDQUFDLENBQUMsQ0FBQztnQkFDekQsSUFBSSxDQUFDO29CQUNELE1BQU0sTUFBTSxHQUFRLE1BQU0sTUFBTSxDQUFDLE9BQU8sQ0FBQyxPQUFPLENBQUMsS0FBSyxFQUFFLHFCQUFxQixDQUFDLENBQUM7b0JBQy9FLE9BQU8sR0FBRyxPQUFPLE1BQU0sS0FBSyxRQUFRLENBQUMsQ0FBQyxDQUFDLE1BQU0sQ0FBQyxDQUFDLENBQUMsQ0FBQyxNQUFNLElBQUksTUFBTSxDQUFDLElBQUksQ0FBQyxJQUFJLEVBQUUsQ0FBQztnQkFDbEYsQ0FBQztnQkFBQyxPQUFPLENBQUMsRUFBRSxDQUFDO29CQUNULE9BQU8sR0FBRyxFQUFFLENBQUM7Z0JBQ2pCLENBQUM7Z0JBQ0QsSUFBSSxPQUFPLEtBQUssTUFBTSxDQUFDLElBQUksQ0FBQyxJQUFJLENBQUM7b0JBQUUsTUFBTTtZQUM3QyxDQUFDO1lBQ0QsTUFBTSxDQUFDLE1BQU0sR0FBRyxPQUFPLEtBQUssTUFBTSxDQUFDLElBQUksQ0FBQyxJQUFJLENBQUMsQ0FBQztZQUM5QyxNQUFNLENBQUMsWUFBWSxHQUFHLE9BQU8sSUFBSSxJQUFJLENBQUM7WUFDdEMsSUFBSSxjQUFjO2dCQUFFLE1BQU0sQ0FBQyxjQUFjLEdBQUcsSUFBSSxDQUFDO1lBQ2pELElBQUksQ0FBQyxNQUFNLENBQUMsTUFBTSxFQUFFLENBQUM7Z0JBQ2pCLE1BQU0sQ0FBQyxJQUFJLEdBQUcsb0VBQW9FLENBQUM7WUFDdkYsQ0FBQztRQUNMLENBQUM7UUFDRCxPQUFPLE1BQU0sQ0FBQztJQUNsQixDQUFDO0NBQ0osQ0FBQztBQUVGLE1BQU0sU0FBUyxHQUF3QjtJQUNuQyxJQUFJLEVBQUUsWUFBWTtJQUNsQixLQUFLLEVBQUUsTUFBTTtJQUNiLFdBQVcsRUFDUCxnRUFBZ0U7UUFDaEUscURBQXFEO1FBQ3JELDJEQUEyRDtJQUMvRCxNQUFNLEVBQUU7UUFDSixHQUFHLEVBQUUsK0NBQStDO1FBQ3BELFdBQVcsRUFBRSxxQkFBcUI7UUFDbEMsV0FBVyxFQUFFLGtEQUFrRDtRQUMvRCxPQUFPLEVBQUUsaURBQWlEO0tBQzdEO0lBQ0QsTUFBTSxFQUFFO1FBQ0osSUFBSSxFQUFFLFFBQVE7UUFDZCxVQUFVLEVBQUU7WUFDUixHQUFHLEVBQUUsRUFBRSxJQUFJLEVBQUUsUUFBUSxFQUFFLFdBQVcsRUFBRSxxQkFBcUIsRUFBRTtZQUMzRCxXQUFXLEVBQUUsRUFBRSxJQUFJLEVBQUUsU0FBUyxFQUFFLFdBQVcsRUFBRSxTQUFTLEVBQUU7WUFDeEQsV0FBVyxFQUFFLEVBQUUsSUFBSSxFQUFFLFNBQVMsRUFBRSxXQUFXLEVBQUUseUJBQXlCLEVBQUU7WUFDeEUsT0FBTyxFQUFFLEVBQUUsSUFBSSxFQUFFLFNBQVMsRUFBRSxXQUFXLEVBQUUsd0JBQXdCLEVBQUU7U0FDdEU7UUFDRCxRQUFRLEVBQUUsQ0FBQyxLQUFLLENBQUM7UUFDakIsb0JBQW9CLEVBQUUsS0FBSztLQUM5QjtJQUNELEtBQUssQ0FBQyxHQUFHLENBQUMsTUFBTTtRQUNaLE1BQU0sR0FBRyxHQUFHLFVBQVUsQ0FBQyxNQUFNLEVBQUUsS0FBSyxFQUFFLEVBQUUsQ0FBQyxDQUFDLElBQUksRUFBRSxDQUFDO1FBQ2pELElBQUksQ0FBQyxHQUFHO1lBQUUsTUFBTSxJQUFJLEtBQUssQ0FBQywwQkFBMEIsQ0FBQyxDQUFDO1FBQ3RELElBQUksSUFBSSxHQUFHLEdBQUcsQ0FBQztRQUNmLElBQUksR0FBRyxDQUFDLFVBQVUsQ0FBQyxPQUFPLENBQUMsRUFBRSxDQUFDO1lBQzFCLE1BQU0sTUFBTSxHQUFVLE1BQU0sTUFBTSxDQUFDLE9BQU8sQ0FBQyxPQUFPLENBQUMsUUFBUSxFQUFFLGNBQWMsRUFBRSxFQUFFLE9BQU8sRUFBRSxHQUFHLEVBQUUsQ0FBQyxDQUFDO1lBQy9GLE1BQU0sR0FBRyxHQUFHLENBQUMsTUFBTSxJQUFJLEVBQUUsQ0FBQyxDQUFDLElBQUksQ0FBQyxDQUFDLENBQU0sRUFBRSxFQUFFLENBQUMsQ0FBQyxDQUFDLEdBQUcsS0FBSyxHQUFHLENBQUMsSUFBSSxDQUFDLE1BQU0sSUFBSSxFQUFFLENBQUMsQ0FBQyxDQUFDLENBQUMsQ0FBQztZQUNoRixJQUFJLENBQUMsR0FBRyxJQUFJLENBQUMsR0FBRyxDQUFDLElBQUk7Z0JBQUUsTUFBTSxJQUFJLEtBQUssQ0FBQyxZQUFZLEdBQUcsRUFBRSxDQUFDLENBQUM7WUFDMUQsSUFBSSxHQUFHLE1BQU0sQ0FBQyxHQUFHLENBQUMsSUFBSSxDQUFDLENBQUM7UUFDNUIsQ0FBQztRQUNELE1BQU0sSUFBSSxHQUFHLE1BQU0sZ0JBQWdCLEVBQUUsQ0FBQztRQUN0QyxNQUFNLFVBQVUsR0FBRyxJQUFJLENBQUMsWUFBWSxDQUFDO1FBQ3JDLElBQUksVUFBVSxJQUFJLENBQUEsTUFBTSxhQUFOLE1BQU0sdUJBQU4sTUFBTSxDQUFFLFdBQVcsTUFBSyxJQUFJLEVBQUUsQ0FBQztZQUM3QyxNQUFNLHNCQUFzQixDQUFDLElBQUksQ0FBQyxVQUFVLEVBQUUsUUFBUSxHQUFHLEVBQUUsQ0FBQyxDQUFDO1FBQ2pFLENBQUM7UUFDRCxNQUFNLFdBQVcsR0FBRyxDQUFBLE1BQU0sYUFBTixNQUFNLHVCQUFOLE1BQU0sQ0FBRSxXQUFXLE1BQUssS0FBSyxDQUFDLENBQUMsQ0FBQyxLQUFLLENBQUMsQ0FBQyxDQUFDLElBQUksQ0FBQztRQUNqRSxJQUFJLFdBQVcsSUFBSSxDQUFDLFVBQVUsRUFBRSxDQUFDO1lBQzdCLElBQUksQ0FBQztnQkFDRCxNQUFNLE1BQU0sQ0FBQyxPQUFPLENBQUMsT0FBTyxDQUFDLEtBQUssRUFBRSxZQUFZLENBQUMsQ0FBQztZQUN0RCxDQUFDO1lBQUMsT0FBTyxDQUFDLEVBQUUsQ0FBQztnQkFDVCxZQUFZO1lBQ2hCLENBQUM7UUFDTCxDQUFDO1FBQ0QsSUFBSSxVQUFVLEVBQUUsQ0FBQztZQUNiLDZEQUE2RDtZQUM3RCx5Q0FBeUM7WUFDekMseUVBQXlFO1lBQ3pFLElBQUksQ0FBQztnQkFDRCxNQUFNLE1BQU0sQ0FBQyxPQUFPLENBQUMsT0FBTyxDQUFDLEtBQUssRUFBRSxZQUFZLEVBQUUsSUFBSSxDQUFDLENBQUM7WUFDNUQsQ0FBQztZQUFDLE9BQU8sQ0FBQyxFQUFFLENBQUM7Z0JBQ1QsaUJBQWlCO1lBQ3JCLENBQUM7WUFDRCxNQUFNLFFBQVEsR0FBRyxJQUFJLENBQUMsR0FBRyxFQUFFLEdBQUcsQ0FBQyxVQUFVLENBQUMsTUFBTSxFQUFFLFNBQVMsRUFBRSxLQUFLLENBQUMsSUFBSSxLQUFLLENBQUMsQ0FBQztZQUM5RSxJQUFJLE1BQU0sR0FBRyxLQUFLLENBQUM7WUFDbkIsT0FBTyxJQUFJLENBQUMsR0FBRyxFQUFFLEdBQUcsUUFBUSxFQUFFLENBQUM7Z0JBQzNCLE1BQU0sSUFBSSxPQUFPLENBQUMsQ0FBQyxPQUFPLEVBQUUsRUFBRSxDQUFDLFVBQVUsQ0FBQyxPQUFPLEVBQUUsR0FBRyxDQUFDLENBQUMsQ0FBQztnQkFDekQsTUFBTSxHQUFHLEdBQUcsTUFBTSxnQkFBZ0IsRUFBRSxDQUFDO2dCQUNyQyxJQUFJLENBQUMsR0FBRyxDQUFDLFlBQVksRUFBRSxDQUFDO29CQUNwQixNQUFNLEdBQUcsSUFBSSxDQUFDO29CQUNkLE1BQU07Z0JBQ1YsQ0FBQztZQUNMLENBQUM7WUFDRCxJQUFJLENBQUMsTUFBTSxFQUFFLENBQUM7Z0JBQ1YsT0FBTztvQkFDSCxNQUFNLEVBQUUsS0FBSztvQkFDYixTQUFTLEVBQUUsSUFBSTtvQkFDZixjQUFjLEVBQUUsSUFBSTtvQkFDcEIsSUFBSSxFQUFFLGlGQUFpRjtpQkFDMUYsQ0FBQztZQUNOLENBQUM7WUFDRCxJQUFJLE9BQU8sR0FBRyxFQUFFLENBQUM7WUFDakIsTUFBTSxlQUFlLEdBQUcsSUFBSSxDQUFDLEdBQUcsRUFBRSxHQUFHLEtBQUssQ0FBQztZQUMzQyxPQUFPLElBQUksQ0FBQyxHQUFHLEVBQUUsR0FBRyxlQUFlLEVBQUUsQ0FBQztnQkFDbEMsSUFBSSxDQUFDO29CQUNELE1BQU0sRUFBRSxHQUFRLE1BQU0sTUFBTSxDQUFDLE9BQU8sQ0FBQyxPQUFPLENBQUMsS0FBSyxFQUFFLHFCQUFxQixDQUFDLENBQUM7b0JBQzNFLE9BQU8sR0FBRyxPQUFPLEVBQUUsS0FBSyxRQUFRLENBQUMsQ0FBQyxDQUFDLEVBQUUsQ0FBQyxDQUFDLENBQUMsQ0FBQyxFQUFFLElBQUksRUFBRSxDQUFDLElBQUksQ0FBQyxJQUFJLEVBQUUsQ0FBQztnQkFDbEUsQ0FBQztnQkFBQyxPQUFPLENBQUMsRUFBRSxDQUFDO29CQUNULE9BQU8sR0FBRyxFQUFFLENBQUM7Z0JBQ2pCLENBQUM7Z0JBQ0QsSUFBSSxPQUFPLEtBQUssSUFBSTtvQkFBRSxNQUFNO2dCQUM1QixNQUFNLElBQUksT0FBTyxDQUFDLENBQUMsT0FBTyxFQUFFLEVBQUUsQ0FBQyxVQUFVLENBQUMsT0FBTyxFQUFFLEdBQUcsQ0FBQyxDQUFDLENBQUM7WUFDN0QsQ0FBQztZQUNELE1BQU0sTUFBTSxHQUFRLEVBQUUsTUFBTSxFQUFFLE9BQU8sS0FBSyxJQUFJLEVBQUUsU0FBUyxFQUFFLElBQUksRUFBRSxjQUFjLEVBQUUsSUFBSSxFQUFFLFlBQVksRUFBRSxPQUFPLElBQUksSUFBSSxFQUFFLENBQUM7WUFDdkgsSUFBSSxDQUFDLE1BQU0sQ0FBQyxNQUFNLEVBQUUsQ0FBQztnQkFDakIsTUFBTSxDQUFDLElBQUksR0FBRyxxQ0FBcUMsQ0FBQztZQUN4RCxDQUFDO1lBQ0QsT0FBTyxNQUFNLENBQUM7UUFDbEIsQ0FBQztRQUNELHFEQUFxRDtRQUNyRCxNQUFNLE1BQU0sQ0FBQyxPQUFPLENBQUMsT0FBTyxDQUFDLEtBQUssRUFBRSxrQkFBa0IsQ0FBQyxDQUFDO1FBQ3hELE1BQU0sTUFBTSxHQUFHLE1BQU0sTUFBTSxDQUFDLE9BQU8sQ0FBQyxPQUFPLENBQUMsS0FBSyxFQUFFLFlBQVksRUFBRSxJQUFJLENBQUMsQ0FBQztRQUN2RSxPQUFPLEVBQUUsTUFBTSxFQUFFLFNBQVMsRUFBRSxJQUFJLEVBQUUsQ0FBQztJQUN2QyxDQUFDO0NBQ0osQ0FBQztBQUVGLE1BQU0sVUFBVSxHQUF3QjtJQUNwQyxJQUFJLEVBQUUsYUFBYTtJQUNuQixLQUFLLEVBQUUsUUFBUTtJQUNmLFdBQVcsRUFDUCx5REFBeUQ7UUFDekQsbURBQW1EO1FBQ25ELDRFQUE0RTtRQUM1RSxzREFBc0Q7UUFDdEQsa0VBQWtFO0lBQ3RFLE1BQU0sRUFBRTtRQUNKLEtBQUssRUFBRSxxQ0FBcUM7S0FDL0M7SUFDRCxNQUFNLEVBQUU7UUFDSixJQUFJLEVBQUUsUUFBUTtRQUNkLFVBQVUsRUFBRTtZQUNSLEtBQUssRUFBRSxFQUFFLElBQUksRUFBRSxTQUFTLEVBQUUsV0FBVyxFQUFFLFVBQVUsRUFBRTtTQUN0RDtRQUNELG9CQUFvQixFQUFFLEtBQUs7S0FDOUI7SUFDRCxLQUFLLENBQUMsR0FBRyxDQUFDLE1BQU07UUFDWixNQUFNLElBQUksR0FBRyxNQUFNLGdCQUFnQixFQUFFLENBQUM7UUFDdEMsSUFBSSxJQUFJLENBQUMsWUFBWTtZQUFFLE1BQU0sc0JBQXNCLENBQUMsSUFBSSxDQUFDLFVBQVUsRUFBRSxRQUFRLENBQUMsQ0FBQztRQUMvRSxJQUFJLEtBQUssR0FBRyxLQUFLLENBQUM7UUFDbEIsSUFBSSxDQUFDO1lBQ0QsS0FBSyxHQUFHLFNBQVMsQ0FBVSxNQUFNLE1BQU0sQ0FBQyxPQUFPLENBQUMsT0FBTyxDQUFDLEtBQUssRUFBRSxhQUFhLENBQUMsRUFBRSxLQUFLLENBQUMsS0FBSyxJQUFJLENBQUM7UUFDbkcsQ0FBQztRQUFDLE9BQU8sQ0FBQyxFQUFFLENBQUM7WUFDVCxvREFBb0Q7UUFDeEQsQ0FBQztRQUNELElBQUksS0FBSyxJQUFJLENBQUEsTUFBTSxhQUFOLE1BQU0sdUJBQU4sTUFBTSxDQUFFLEtBQUssTUFBSyxJQUFJLEVBQUUsQ0FBQztZQUNsQyxNQUFNLElBQUksS0FBSyxDQUFDLDREQUE0RCxDQUFDLENBQUM7UUFDbEYsQ0FBQztRQUNELE1BQU0sTUFBTSxHQUFHLFNBQVMsQ0FBVSxNQUFNLE1BQU0sQ0FBQyxPQUFPLENBQUMsT0FBTyxDQUFDLEtBQUssRUFBRSxhQUFhLENBQUMsRUFBRSxLQUFLLENBQUMsQ0FBQztRQUM3RixJQUFJLE9BQU8sR0FBRyxFQUFFLENBQUM7UUFDakIsSUFBSSxDQUFDO1lBQ0QsT0FBTyxHQUFHLFNBQVMsQ0FBUyxNQUFNLE1BQU0sQ0FBQyxPQUFPLENBQUMsT0FBTyxDQUFDLEtBQUssRUFBRSxxQkFBcUIsQ0FBQyxFQUFFLEVBQUUsQ0FBQyxJQUFJLEVBQUUsQ0FBQztRQUN0RyxDQUFDO1FBQUMsT0FBTyxDQUFDLEVBQUUsQ0FBQztZQUNULDBCQUEwQjtRQUM5QixDQUFDO1FBQ0QsT0FBTyxFQUFFLE1BQU0sRUFBRSxZQUFZLEVBQUUsT0FBTyxJQUFJLElBQUksRUFBRSxDQUFDO0lBQ3JELENBQUM7Q0FDSixDQUFDO0FBRUYsTUFBTSwwQkFBMEIsR0FBd0I7SUFDcEQsSUFBSSxFQUFFLDZCQUE2QjtJQUNuQyxLQUFLLEVBQUUsV0FBVztJQUNsQixXQUFXLEVBQ1AsNEZBQTRGO1FBQzVGLHlEQUF5RDtRQUN6RCxxRUFBcUU7SUFDekUsTUFBTSxFQUFFO1FBQ0osS0FBSyxFQUFFLGNBQWM7UUFDckIsTUFBTSxFQUFFLGVBQWU7UUFDdkIsUUFBUSxFQUFFLG1CQUFtQjtRQUM3QixTQUFTLEVBQUUsbUJBQW1CO0tBQ2pDO0lBQ0QsTUFBTSxFQUFFO1FBQ0osSUFBSSxFQUFFLFFBQVE7UUFDZCxVQUFVLEVBQUU7WUFDUixLQUFLLEVBQUUsRUFBRSxJQUFJLEVBQUUsU0FBUyxFQUFFLE9BQU8sRUFBRSxDQUFDLEVBQUUsT0FBTyxFQUFFLElBQUksRUFBRSxXQUFXLEVBQUUsY0FBYyxFQUFFO1lBQ2xGLE1BQU0sRUFBRSxFQUFFLElBQUksRUFBRSxTQUFTLEVBQUUsT0FBTyxFQUFFLENBQUMsRUFBRSxPQUFPLEVBQUUsSUFBSSxFQUFFLFdBQVcsRUFBRSxlQUFlLEVBQUU7WUFDcEYsUUFBUSxFQUFFLEVBQUUsSUFBSSxFQUFFLFNBQVMsRUFBRSxXQUFXLEVBQUUsbUJBQW1CLEVBQUU7WUFDL0QsU0FBUyxFQUFFLEVBQUUsSUFBSSxFQUFFLFNBQVMsRUFBRSxXQUFXLEVBQUUsbUJBQW1CLEVBQUU7U0FDbkU7UUFDRCxRQUFRLEVBQUUsQ0FBQyxPQUFPLEVBQUUsUUFBUSxDQUFDO1FBQzdCLG9CQUFvQixFQUFFLEtBQUs7S0FDOUI7SUFDRCxLQUFLLENBQUMsR0FBRyxDQUFDLE1BQU07O1FBQ1osTUFBTSxLQUFLLEdBQUcsSUFBSSxDQUFDLEtBQUssQ0FBQyxVQUFVLENBQUMsTUFBTSxFQUFFLE9BQU8sRUFBRSxDQUFDLENBQUMsQ0FBQyxDQUFDO1FBQ3pELE1BQU0sTUFBTSxHQUFHLElBQUksQ0FBQyxLQUFLLENBQUMsVUFBVSxDQUFDLE1BQU0sRUFBRSxRQUFRLEVBQUUsQ0FBQyxDQUFDLENBQUMsQ0FBQztRQUMzRCxJQUFJLENBQUMsQ0FBQyxLQUFLLElBQUksQ0FBQyxJQUFJLEtBQUssSUFBSSxJQUFJLENBQUMsSUFBSSxDQUFDLENBQUMsTUFBTSxJQUFJLENBQUMsSUFBSSxNQUFNLElBQUksSUFBSSxDQUFDLEVBQUUsQ0FBQztZQUNyRSxNQUFNLElBQUksS0FBSyxDQUFDLG1DQUFtQyxJQUFJLENBQUMsU0FBUyxDQUFDLE1BQU0sYUFBTixNQUFNLHVCQUFOLE1BQU0sQ0FBRSxLQUFLLENBQUMsTUFBTSxJQUFJLENBQUMsU0FBUyxDQUFDLE1BQU0sYUFBTixNQUFNLHVCQUFOLE1BQU0sQ0FBRSxNQUFNLENBQUMsRUFBRSxDQUFDLENBQUM7UUFDNUgsQ0FBQztRQUVELG9EQUFvRDtRQUNwRCxJQUFJLE9BQU8sR0FBUSxJQUFJLENBQUM7UUFDeEIsSUFBSSxDQUFDO1lBQ0QsT0FBTyxHQUFHLE1BQU8sTUFBTSxDQUFDLE9BQU8sQ0FBQyxPQUFlLENBQUMsU0FBUyxFQUFFLHlCQUF5QixDQUFDLENBQUM7UUFDMUYsQ0FBQztRQUFDLE9BQU8sQ0FBQyxFQUFFLENBQUM7WUFDVCxPQUFPLEdBQUcsSUFBSSxDQUFDO1FBQ25CLENBQUM7UUFDRCxJQUFJLENBQUMsT0FBTyxJQUFJLE9BQU8sT0FBTyxLQUFLLFFBQVEsRUFBRSxDQUFDO1lBQzFDLE9BQU8sR0FBRyxNQUFNLE1BQU0sQ0FBQyxPQUFPLENBQUMsVUFBVSxDQUFDLFNBQVMsRUFBRSwwQkFBMEIsQ0FBQyxDQUFDO1FBQ3JGLENBQUM7UUFDRCxNQUFNLE1BQU0sR0FBRztZQUNYLEtBQUssRUFBRSxJQUFJLENBQUMsS0FBSyxDQUFDLE1BQU0sQ0FBQyxPQUFPLGFBQVAsT0FBTyx1QkFBUCxPQUFPLENBQUUsS0FBSyxDQUFDLENBQUMsSUFBSSxDQUFDO1lBQzlDLE1BQU0sRUFBRSxJQUFJLENBQUMsS0FBSyxDQUFDLE1BQU0sQ0FBQyxPQUFPLGFBQVAsT0FBTyx1QkFBUCxPQUFPLENBQUUsTUFBTSxDQUFDLENBQUMsSUFBSSxDQUFDO1lBQ2hELFFBQVEsRUFBRSxDQUFBLE9BQU8sYUFBUCxPQUFPLHVCQUFQLE9BQU8sQ0FBRSxRQUFRLE1BQUssSUFBSTtZQUNwQyxTQUFTLEVBQUUsQ0FBQSxPQUFPLGFBQVAsT0FBTyx1QkFBUCxPQUFPLENBQUUsU0FBUyxNQUFLLElBQUk7U0FDekMsQ0FBQztRQUVGLE1BQU0sVUFBVSxHQUFHO1lBQ2YsS0FBSztZQUNMLE1BQU07WUFDTixRQUFRLEVBQUUsT0FBTyxDQUFBLE1BQU0sYUFBTixNQUFNLHVCQUFOLE1BQU0sQ0FBRSxRQUFRLENBQUEsS0FBSyxTQUFTLENBQUMsQ0FBQyxDQUFDLE1BQU0sQ0FBQyxRQUFRLENBQUMsQ0FBQyxDQUFDLE1BQU0sQ0FBQyxRQUFRO1lBQ25GLFNBQVMsRUFBRSxPQUFPLENBQUEsTUFBTSxhQUFOLE1BQU0sdUJBQU4sTUFBTSxDQUFFLFNBQVMsQ0FBQSxLQUFLLFNBQVMsQ0FBQyxDQUFDLENBQUMsTUFBTSxDQUFDLFNBQVMsQ0FBQyxDQUFDLENBQUMsTUFBTSxDQUFDLFNBQVM7U0FDMUYsQ0FBQztRQUVGLHdEQUF3RDtRQUN4RCxNQUFNLE1BQU0sQ0FBQyxPQUFPLENBQUMsVUFBVSxDQUFDLFNBQVMsRUFBRSwwQkFBMEIsRUFBRSxVQUFVLENBQUMsQ0FBQztRQUNuRixnQ0FBZ0M7UUFDaEMsTUFBTyxNQUFNLENBQUMsT0FBTyxDQUFDLE9BQWUsQ0FBQyxTQUFTLEVBQUUsMEJBQTBCLEVBQUUsVUFBVSxDQUFDLENBQUM7UUFFekYsT0FBTztRQUNQLElBQUksT0FBTyxHQUFRLElBQUksQ0FBQztRQUN4QixJQUFJLENBQUM7WUFDRCxPQUFPLEdBQUcsTUFBTyxNQUFNLENBQUMsT0FBTyxDQUFDLE9BQWUsQ0FBQyxTQUFTLEVBQUUseUJBQXlCLENBQUMsQ0FBQztRQUMxRixDQUFDO1FBQUMsT0FBTyxDQUFDLEVBQUUsQ0FBQztZQUNULE9BQU8sR0FBRyxJQUFJLENBQUM7UUFDbkIsQ0FBQztRQUNELHNDQUFzQztRQUN0QyxNQUFNLEtBQUssQ0FBQyxHQUFHLENBQUMsQ0FBQztRQUNqQixJQUFJLElBQUksR0FBUSxJQUFJLENBQUM7UUFDckIsSUFBSSxDQUFDO1lBQ0QsTUFBTSxHQUFHLEdBQUcsSUFBSSxDQUFDLEtBQUssQ0FBQyxNQUFNLElBQUEsbUJBQVEsRUFBQyxJQUFBLFdBQUksRUFBQyxXQUFXLEVBQUUsRUFBRSxVQUFVLEVBQUUsSUFBSSxFQUFFLFVBQVUsRUFBRSxjQUFjLENBQUMsRUFBRSxNQUFNLENBQUMsQ0FBQyxDQUFDO1lBQ2xILElBQUksR0FBRyxNQUFBLE1BQUEsR0FBRyxhQUFILEdBQUcsdUJBQUgsR0FBRyxDQUFFLE9BQU8sMENBQUUsZ0JBQWdCLG1DQUFJLElBQUksQ0FBQztRQUNsRCxDQUFDO1FBQUMsT0FBTyxDQUFDLEVBQUUsQ0FBQztZQUNULElBQUksR0FBRyxJQUFJLENBQUM7UUFDaEIsQ0FBQztRQUNELE1BQU0sU0FBUyxHQUFHLENBQUMsQ0FBQyxDQUNoQixJQUFJO1lBQ0osTUFBTSxDQUFDLElBQUksQ0FBQyxLQUFLLENBQUMsS0FBSyxLQUFLO1lBQzVCLE1BQU0sQ0FBQyxJQUFJLENBQUMsTUFBTSxDQUFDLEtBQUssTUFBTTtZQUM5QixJQUFJLENBQUMsUUFBUSxLQUFLLFVBQVUsQ0FBQyxRQUFRO1lBQ3JDLElBQUksQ0FBQyxTQUFTLEtBQUssVUFBVSxDQUFDLFNBQVMsQ0FDMUMsQ0FBQztRQUNGLE9BQU8sRUFBRSxNQUFNLEVBQUUsT0FBTyxFQUFFLFVBQVUsRUFBRSxPQUFPLEVBQUUsSUFBSSxFQUFFLFNBQVMsRUFBRSxDQUFDO0lBQ3JFLENBQUM7Q0FDSixDQUFDO0FBRUYsTUFBTSxzQkFBc0IsR0FBd0I7SUFDaEQsSUFBSSxFQUFFLHlCQUF5QjtJQUMvQixLQUFLLEVBQUUsY0FBYztJQUNyQixXQUFXLEVBQUUsc0RBQXNEO0lBQ25FLE1BQU0sRUFBRTtRQUNKLElBQUksRUFBRSxTQUFTO1FBQ2YsU0FBUyxFQUFFLHlCQUF5QjtLQUN2QztJQUNELE1BQU0sRUFBRTtRQUNKLElBQUksRUFBRSxRQUFRO1FBQ2QsVUFBVSxFQUFFO1lBQ1IsSUFBSSxFQUFFLEVBQUUsSUFBSSxFQUFFLFFBQVEsRUFBRSxXQUFXLEVBQUUsU0FBUyxFQUFFO1lBQ2hELFNBQVMsRUFBRSxFQUFFLElBQUksRUFBRSxRQUFRLEVBQUUsV0FBVyxFQUFFLFlBQVksRUFBRTtTQUMzRDtRQUNELFFBQVEsRUFBRSxDQUFDLE1BQU0sRUFBRSxXQUFXLENBQUM7UUFDL0Isb0JBQW9CLEVBQUUsS0FBSztLQUM5QjtJQUNELEtBQUssQ0FBQyxHQUFHLENBQUMsTUFBTTtRQUNaLE1BQU0sSUFBSSxHQUFHLFVBQVUsQ0FBQyxNQUFNLEVBQUUsTUFBTSxFQUFFLEVBQUUsQ0FBQyxDQUFDLElBQUksRUFBRSxDQUFDO1FBQ25ELE1BQU0sU0FBUyxHQUFHLFVBQVUsQ0FBQyxNQUFNLEVBQUUsV0FBVyxFQUFFLEVBQUUsQ0FBQyxDQUFDLElBQUksRUFBRSxDQUFDO1FBQzdELElBQUksQ0FBQyxJQUFJLElBQUksQ0FBQyxTQUFTO1lBQUUsTUFBTSxJQUFJLEtBQUssQ0FBQyxxQkFBcUIsQ0FBQyxDQUFDO1FBQ2hFLG9EQUFvRDtRQUNwRCxNQUFNLFdBQVcsR0FBRyxNQUFNLG1CQUFtQixDQUFDLElBQUksQ0FBQyxDQUFDO1FBQ3BELE1BQU0sVUFBVSxHQUFHLE1BQU0sMEJBQTBCLENBQUMsU0FBUyxDQUFDLENBQUM7UUFDL0QsTUFBTSxRQUFRLEdBQUcsc0JBQXNCLENBQUMsV0FBVyxFQUFFLFVBQVUsQ0FBQyxDQUFDO1FBQ2pFLElBQUksUUFBUSxFQUFFLENBQUM7WUFDWCxPQUFPO2dCQUNILElBQUk7Z0JBQ0osU0FBUztnQkFDVCxhQUFhLEVBQUUsSUFBSTtnQkFDbkIsUUFBUSxFQUFFLEVBQUUsSUFBSSxFQUFFLFFBQVEsQ0FBQyxJQUFJLEVBQUUsSUFBSSxFQUFFLFFBQVEsQ0FBQyxJQUFJLEVBQUUsSUFBSSxFQUFFLFFBQVEsQ0FBQyxJQUFJLEVBQUU7Z0JBQzNFLFVBQVUsRUFBRSxXQUFXO2FBQzFCLENBQUM7UUFDTixDQUFDO1FBQ0QsTUFBTSxNQUFNLENBQUMsT0FBTyxDQUFDLE9BQU8sQ0FBQyxLQUFLLEVBQUUsa0JBQWtCLEVBQUUsRUFBRSxJQUFJLEVBQUUsSUFBSSxFQUFFLFNBQVMsRUFBRSxDQUFDLENBQUM7UUFDbkYsTUFBTSxLQUFLLEdBQVUsTUFBTSxtQkFBbUIsQ0FBQyxJQUFJLENBQUMsQ0FBQztRQUNyRCxPQUFPLEVBQUUsSUFBSSxFQUFFLFNBQVMsRUFBRSxVQUFVLEVBQUUsS0FBSyxFQUFFLENBQUM7SUFDbEQsQ0FBQztDQUNKLENBQUM7QUFFRix3RUFBd0U7QUFFeEU7Ozs7OztHQU1HO0FBQ0gsU0FBUyxpQkFBaUIsQ0FBQyxLQUFVLEVBQUUsT0FBMEI7SUFDN0QsSUFBSSxPQUFPLEtBQUssS0FBSyxRQUFRLEVBQUUsQ0FBQztRQUM1QixJQUFJLENBQUMsMkJBQTJCLENBQUMsSUFBSSxDQUFDLEtBQUssQ0FBQztZQUFFLE9BQU8sS0FBSyxDQUFDO1FBQzNELE1BQU0sR0FBRyxHQUFHLCtCQUErQixDQUFDLElBQUksQ0FBQyxLQUFLLENBQUMsQ0FBQztRQUN4RCxJQUFJLENBQUMsR0FBRztZQUFFLE1BQU0sSUFBSSxLQUFLLENBQUMsWUFBWSxLQUFLLEVBQUUsQ0FBQyxDQUFDO1FBQy9DLE1BQU0sSUFBSSxHQUFHLE9BQU8sQ0FBQyxNQUFNLENBQUMsR0FBRyxDQUFDLENBQUMsQ0FBQyxDQUFDLENBQUMsQ0FBQztRQUNyQyxJQUFJLENBQUMsSUFBSSxJQUFJLENBQUMsSUFBSSxDQUFDLEVBQUU7WUFBRSxNQUFNLElBQUksS0FBSyxDQUFDLE1BQU0sS0FBSyxTQUFTLEdBQUcsQ0FBQyxDQUFDLENBQUMsVUFBVSxDQUFDLENBQUM7UUFDN0UsTUFBTSxJQUFJLEdBQUcsR0FBRyxDQUFDLENBQUMsQ0FBQyxDQUFDLEtBQUssQ0FBQyxNQUFNLENBQUMsSUFBSSxFQUFFLENBQUM7UUFDeEMsSUFBSSxJQUFJLENBQUMsQ0FBQyxDQUFDLEtBQUssTUFBTTtZQUFFLElBQUksQ0FBQyxLQUFLLEVBQUUsQ0FBQztRQUNyQyxJQUFJLE9BQU8sR0FBRyxJQUFJLENBQUMsSUFBSSxDQUFDO1FBQ3hCLEtBQUssTUFBTSxHQUFHLElBQUksSUFBSSxFQUFFLENBQUM7WUFDckIsSUFBSSxPQUFPLEtBQUssSUFBSSxJQUFJLE9BQU8sT0FBTyxLQUFLLFFBQVEsSUFBSSxDQUFDLE1BQU0sQ0FBQyxTQUFTLENBQUMsY0FBYyxDQUFDLElBQUksQ0FBQyxPQUFPLEVBQUUsR0FBRyxDQUFDLEVBQUUsQ0FBQztnQkFDekcsTUFBTSxJQUFJLEtBQUssQ0FBQyxNQUFNLEtBQUssZUFBZSxHQUFHLEdBQUcsQ0FBQyxDQUFDO1lBQ3RELENBQUM7WUFDRCxPQUFPLEdBQUcsT0FBTyxDQUFDLEdBQUcsQ0FBQyxDQUFDO1FBQzNCLENBQUM7UUFDRCxJQUFJLE9BQU8sS0FBSyxTQUFTO1lBQUUsTUFBTSxJQUFJLEtBQUssQ0FBQyxNQUFNLEtBQUssV0FBVyxDQUFDLENBQUM7UUFDbkUsT0FBTyxPQUFPLENBQUM7SUFDbkIsQ0FBQztJQUNELElBQUksS0FBSyxDQUFDLE9BQU8sQ0FBQyxLQUFLLENBQUM7UUFBRSxPQUFPLEtBQUssQ0FBQyxHQUFHLENBQUMsQ0FBQyxDQUFDLEVBQUUsRUFBRSxDQUFDLGlCQUFpQixDQUFDLENBQUMsRUFBRSxPQUFPLENBQUMsQ0FBQyxDQUFDO0lBQ2pGLElBQUksS0FBSyxJQUFJLE9BQU8sS0FBSyxLQUFLLFFBQVEsRUFBRSxDQUFDO1FBQ3JDLE1BQU0sR0FBRyxHQUEyQixNQUFNLENBQUMsTUFBTSxDQUFDLElBQUksQ0FBQyxDQUFDO1FBQ3hELEtBQUssTUFBTSxHQUFHLElBQUksTUFBTSxDQUFDLElBQUksQ0FBQyxLQUFLLENBQUM7WUFBRSxHQUFHLENBQUMsR0FBRyxDQUFDLEdBQUcsaUJBQWlCLENBQUMsS0FBSyxDQUFDLEdBQUcsQ0FBQyxFQUFFLE9BQU8sQ0FBQyxDQUFDO1FBQ3hGLE9BQU8sR0FBRyxDQUFDO0lBQ2YsQ0FBQztJQUNELE9BQU8sS0FBSyxDQUFDO0FBQ2pCLENBQUM7QUFXRCxNQUFNLFFBQVEsR0FBd0I7SUFDbEMsSUFBSSxFQUFFLFdBQVc7SUFDakIsS0FBSyxFQUFFLFFBQVE7SUFDZixXQUFXLEVBQ1AsMkJBQTJCO1FBQzNCLDhEQUE4RDtRQUM5RCwyRUFBMkU7UUFDM0Usc0VBQXNFO1FBQ3RFLHVEQUF1RDtRQUN2RCxnR0FBZ0c7UUFDaEcsMENBQTBDO1FBQzFDLDhDQUE4QztJQUNsRCxNQUFNLEVBQUU7UUFDSixLQUFLLEVBQUUsb0ZBQW9GO1FBQzNGLFdBQVcsRUFBRSxvQkFBb0I7S0FDcEM7SUFDRCxNQUFNLEVBQUU7UUFDSixJQUFJLEVBQUUsUUFBUTtRQUNkLFVBQVUsRUFBRTtZQUNSLEtBQUssRUFBRTtnQkFDSCxJQUFJLEVBQUUsT0FBTztnQkFDYixXQUFXLEVBQUUsTUFBTTtnQkFDbkIsS0FBSyxFQUFFO29CQUNILElBQUksRUFBRSxRQUFRO29CQUNkLFVBQVUsRUFBRTt3QkFDUixFQUFFLEVBQUUsRUFBRSxJQUFJLEVBQUUsUUFBUSxFQUFFLFdBQVcsRUFBRSxtQkFBbUIsRUFBRTt3QkFDeEQsTUFBTSxFQUFFLEVBQUUsSUFBSSxFQUFFLFFBQVEsRUFBRSxXQUFXLEVBQUUsNEJBQTRCLEVBQUU7cUJBQ3hFO29CQUNELFFBQVEsRUFBRSxDQUFDLElBQUksQ0FBQztvQkFDaEIsb0JBQW9CLEVBQUUsS0FBSztpQkFDOUI7YUFDSjtZQUNELFdBQVcsRUFBRSxFQUFFLElBQUksRUFBRSxTQUFTLEVBQUUsV0FBVyxFQUFFLGdCQUFnQixFQUFFO1NBQ2xFO1FBQ0QsUUFBUSxFQUFFLENBQUMsT0FBTyxDQUFDO1FBQ25CLG9CQUFvQixFQUFFLEtBQUs7S0FDOUI7SUFDRCxLQUFLLENBQUMsR0FBRyxDQUFDLE1BQU07UUFDWixNQUFNLEtBQUssR0FBVSxLQUFLLENBQUMsT0FBTyxDQUFDLE1BQU0sYUFBTixNQUFNLHVCQUFOLE1BQU0sQ0FBRSxLQUFLLENBQUMsQ0FBQyxDQUFDLENBQUMsTUFBTSxDQUFDLEtBQUssQ0FBQyxDQUFDLENBQUMsRUFBRSxDQUFDO1FBQ3RFLElBQUksQ0FBQyxLQUFLLENBQUMsTUFBTTtZQUFFLE1BQU0sSUFBSSxLQUFLLENBQUMsVUFBVSxDQUFDLENBQUM7UUFDL0MsSUFBSSxNQUFNLENBQUMsV0FBVyxLQUFLLFNBQVMsSUFBSSxPQUFPLE1BQU0sQ0FBQyxXQUFXLEtBQUssU0FBUyxFQUFFLENBQUM7WUFDOUUsTUFBTSxJQUFJLEtBQUssQ0FBQyxvQkFBb0IsQ0FBQyxDQUFDO1FBQzFDLENBQUM7UUFDRCxNQUFNLFdBQVcsR0FBRyxNQUFNLENBQUMsV0FBVyxLQUFLLEtBQUssQ0FBQztRQUNqRCxNQUFNLE9BQU8sR0FBc0IsRUFBRSxDQUFDO1FBQ3RDLE1BQU0sYUFBYSxHQUFhLEVBQUUsQ0FBQztRQUNuQyxJQUFJLE9BQU8sR0FBRyxLQUFLLENBQUM7UUFDcEIsS0FBSyxJQUFJLEtBQUssR0FBRyxDQUFDLEVBQUUsS0FBSyxHQUFHLEtBQUssQ0FBQyxNQUFNLEVBQUUsS0FBSyxFQUFFLEVBQUUsQ0FBQztZQUNoRCxNQUFNLElBQUksR0FBRyxLQUFLLENBQUMsS0FBSyxDQUFDLENBQUM7WUFDMUIsTUFBTSxFQUFFLEdBQUcsSUFBSSxJQUFJLE9BQU8sSUFBSSxDQUFDLEVBQUUsS0FBSyxRQUFRLENBQUMsQ0FBQyxDQUFDLElBQUksQ0FBQyxFQUFFLENBQUMsSUFBSSxFQUFFLENBQUMsQ0FBQyxDQUFDLEVBQUUsQ0FBQztZQUNyRSxNQUFNLEtBQUssR0FBRyxJQUFJLENBQUMsR0FBRyxFQUFFLENBQUM7WUFDekIsSUFBSSxDQUFDO2dCQUNELElBQUksQ0FBQyxFQUFFO29CQUFFLE1BQU0sSUFBSSxLQUFLLENBQUMsT0FBTyxDQUFDLENBQUM7Z0JBQ2xDLElBQUksRUFBRSxLQUFLLFdBQVc7b0JBQUUsTUFBTSxJQUFJLEtBQUssQ0FBQyxpQkFBaUIsQ0FBQyxDQUFDO2dCQUMzRCxNQUFNLE9BQU8sR0FBRyxNQUFNLENBQUMsSUFBSSxDQUFDLElBQUksQ0FBQyxDQUFDLElBQUksQ0FBQyxDQUFDLEdBQUcsRUFBRSxFQUFFLENBQUMsR0FBRyxLQUFLLElBQUksSUFBSSxHQUFHLEtBQUssUUFBUSxDQUFDLENBQUM7Z0JBQ2xGLElBQUksT0FBTyxLQUFLLFNBQVM7b0JBQUUsTUFBTSxJQUFJLEtBQUssQ0FBQyxhQUFhLE9BQU8sa0JBQWtCLENBQUMsQ0FBQztnQkFDbkYsTUFBTSxVQUFVLEdBQUcsaUJBQWlCLENBQUMsSUFBSSxDQUFDLE1BQU0sRUFBRSxPQUFPLENBQUMsQ0FBQztnQkFDM0QsTUFBTSxJQUFJLEdBQUcsTUFBTSxZQUFZLENBQUMsRUFBRSxFQUFFLFVBQVUsQ0FBQyxDQUFDO2dCQUNoRCxPQUFPLENBQUMsSUFBSSxDQUFDLEVBQUUsS0FBSyxFQUFFLEVBQUUsRUFBRSxFQUFFLEVBQUUsSUFBSSxFQUFFLElBQUksRUFBRSxJQUFJLEVBQUUsSUFBSSxDQUFDLEdBQUcsRUFBRSxHQUFHLEtBQUssRUFBRSxDQUFDLENBQUM7WUFDMUUsQ0FBQztZQUFDLE9BQU8sQ0FBQyxFQUFFLENBQUM7Z0JBQ1QsYUFBYSxDQUFDLElBQUksQ0FBQyxLQUFLLENBQUMsQ0FBQztnQkFDMUIsT0FBTyxDQUFDLElBQUksQ0FBQztvQkFDVCxLQUFLLEVBQUUsRUFBRSxFQUFFLEVBQUUsRUFBRSxLQUFLO29CQUNwQixLQUFLLEVBQUUsQ0FBQyxZQUFZLEtBQUssQ0FBQyxDQUFDLENBQUMsQ0FBQyxDQUFDLE9BQU8sQ0FBQyxDQUFDLENBQUMsTUFBTSxDQUFDLENBQUMsQ0FBQztvQkFDakQsSUFBSSxFQUFHLENBQVMsYUFBVCxDQUFDLHVCQUFELENBQUMsQ0FBVSxJQUFJO29CQUN0QixJQUFJLEVBQUUsSUFBSSxDQUFDLEdBQUcsRUFBRSxHQUFHLEtBQUs7aUJBQzNCLENBQUMsQ0FBQztnQkFDSCxJQUFJLFdBQVcsRUFBRSxDQUFDO29CQUNkLE9BQU8sR0FBRyxJQUFJLENBQUM7b0JBQ2YsTUFBTTtnQkFDVixDQUFDO1lBQ0wsQ0FBQztRQUNMLENBQUM7UUFDRCxNQUFNLE9BQU8sR0FBRztZQUNaLEtBQUssRUFBRSxLQUFLLENBQUMsTUFBTTtZQUNuQixFQUFFLEVBQUUsT0FBTyxDQUFDLE1BQU0sR0FBRyxhQUFhLENBQUMsTUFBTTtZQUN6QyxNQUFNLEVBQUUsYUFBYSxDQUFDLE1BQU07WUFDNUIsYUFBYSxFQUFFLE9BQU8sRUFBRSxPQUFPO1NBQ2xDLENBQUM7UUFDRixJQUFJLGFBQWEsQ0FBQyxNQUFNLEVBQUUsQ0FBQztZQUN2QixNQUFNLE1BQU0sQ0FBQyxNQUFNLENBQUMsSUFBSSxLQUFLLENBQUMsZUFBZSxhQUFhLENBQUMsSUFBSSxDQUFDLElBQUksQ0FBQyxFQUFFLENBQUMsRUFBRSxFQUFFLElBQUksRUFBRSxPQUFPLEVBQUUsQ0FBQyxDQUFDO1FBQ2pHLENBQUM7UUFDRCxPQUFPLE9BQU8sQ0FBQztJQUNuQixDQUFDO0NBQ0osQ0FBQztBQUVGLDhFQUE4RTtBQUU5RSxNQUFNLFNBQVMsR0FBd0I7SUFDbkMsSUFBSSxFQUFFLFlBQVk7SUFDbEIsS0FBSyxFQUFFLFdBQVc7SUFDbEIsV0FBVyxFQUFFLGlEQUFpRDtJQUM5RCxNQUFNLEVBQUUsRUFBRTtJQUNWLE1BQU0sRUFBRSxFQUFFLElBQUksRUFBRSxRQUFRLEVBQUUsVUFBVSxFQUFFLEVBQUUsRUFBRSxvQkFBb0IsRUFBRSxLQUFLLEVBQUU7SUFDdkUsS0FBSyxDQUFDLEdBQUc7UUFDTCxPQUFPLE1BQU0sSUFBQSw2QkFBZSxHQUFFLENBQUM7SUFDbkMsQ0FBQztDQUNKLENBQUM7QUFFRixNQUFNLFVBQVUsR0FBd0I7SUFDcEMsSUFBSSxFQUFFLGFBQWE7SUFDbkIsS0FBSyxFQUFFLFlBQVk7SUFDbkIsV0FBVyxFQUFFLCtEQUErRDtJQUM1RSxNQUFNLEVBQUU7UUFDSixJQUFJLEVBQUUsd0NBQXdDO0tBQ2pEO0lBQ0QsTUFBTSxFQUFFO1FBQ0osSUFBSSxFQUFFLFFBQVE7UUFDZCxVQUFVLEVBQUU7WUFDUixJQUFJLEVBQUUsRUFBRSxJQUFJLEVBQUUsUUFBUSxFQUFFLFdBQVcsRUFBRSxlQUFlLEVBQUU7U0FDekQ7UUFDRCxvQkFBb0IsRUFBRSxLQUFLO0tBQzlCO0lBQ0QsS0FBSyxDQUFDLEdBQUcsQ0FBQyxNQUFNO1FBQ1osTUFBTSxNQUFNLEdBQUcsTUFBTSxJQUFBLDZCQUFlLEdBQUUsQ0FBQztRQUN2QyxNQUFNLElBQUksR0FBRyxVQUFVLENBQUMsTUFBTSxFQUFFLE1BQU0sRUFBRSxDQUFDLENBQUMsSUFBSSxNQUFNLENBQUMsSUFBSSxJQUFJLE1BQU0sQ0FBQyxRQUFRLElBQUksSUFBSSxDQUFDO1FBQ3JGLElBQUksTUFBTSxDQUFDLE9BQU8sSUFBSSxDQUFDLE1BQU0sQ0FBQyxLQUFLLEVBQUUsQ0FBQztZQUNsQyxNQUFNLElBQUksS0FBSyxDQUNYLE1BQU0sSUFBSSxzQkFBc0IsTUFBTSxDQUFDLEdBQUcsb0JBQW9CO2dCQUM5RCx1QkFBdUIsQ0FDMUIsQ0FBQztRQUNOLENBQUM7UUFDRCxJQUFJLE1BQU0sQ0FBQyxPQUFPLElBQUksTUFBTSxDQUFDLEtBQUssRUFBRSxDQUFDO1lBQ2pDLE1BQU0sSUFBQSwyQkFBYSxHQUFFLENBQUM7UUFDMUIsQ0FBQztRQUNELE1BQU0sS0FBSyxHQUFHLE1BQU0sSUFBQSw0QkFBYyxFQUFDLElBQUksQ0FBQyxDQUFDO1FBQ3pDLElBQUksQ0FBQyxLQUFLLENBQUMsT0FBTyxFQUFFLENBQUM7WUFDakIsTUFBTSxJQUFJLEtBQUssQ0FBQywyQkFBMkIsS0FBSyxDQUFDLFlBQVksQ0FBQyxLQUFLLENBQUMsQ0FBQyxDQUFDLENBQUMsQ0FBQyxJQUFJLENBQUMsS0FBSyxDQUFDLElBQUksR0FBRyxFQUFFLENBQUMsQ0FBQztRQUNsRyxDQUFDO1FBQ0QsdUNBQVksS0FBSyxLQUFFLFNBQVMsRUFBRSxJQUFJLEVBQUUsV0FBVyxFQUFFLE1BQU0sQ0FBQyxHQUFHLElBQUc7SUFDbEUsQ0FBQztDQUNKLENBQUM7QUFFRix1RUFBdUU7QUFFdkUsTUFBTSxRQUFRLEdBQTBCO0lBQ3BDLFVBQVU7SUFDVixXQUFXO0lBQ1gsU0FBUztJQUNULFVBQVU7SUFDVixVQUFVO0lBQ1YsUUFBUTtJQUNSLGNBQWM7SUFDZCxlQUFlO0lBQ2YscUJBQXFCO0lBQ3JCLGdCQUFnQjtJQUNoQixnQkFBZ0I7SUFDaEIsVUFBVTtJQUNWLFNBQVM7SUFDVCxTQUFTO0lBQ1QsV0FBVztJQUNYLFdBQVc7SUFDWCxRQUFRO0lBQ1IsU0FBUztJQUNULFVBQVU7SUFDVixlQUFlO0lBQ2YsZUFBZTtJQUNmLFlBQVk7SUFDWixXQUFXO0lBQ1gsV0FBVztJQUNYLFNBQVM7SUFDVCxVQUFVO0lBQ1YsMEJBQTBCO0lBQzFCLHNCQUFzQjtJQUN0QixZQUFZO0lBQ1osVUFBVTtJQUNWLGdCQUFnQjtJQUNoQixtQkFBbUI7SUFDbkIsa0JBQWtCO0lBQ2xCLFNBQVM7Q0FDWixDQUFDO0FBRUYsTUFBTSxXQUFXLEdBQTRDLE1BQU0sQ0FBQyxNQUFNLENBQUMsSUFBSSxDQUFDLENBQUM7QUFDakYsS0FBSyxNQUFNLFNBQVMsSUFBSSxRQUFRLEVBQUUsQ0FBQztJQUMvQixXQUFXLENBQUMsU0FBUyxDQUFDLElBQUksQ0FBQyxHQUFHLFNBQVMsQ0FBQztBQUM1QyxDQUFDO0FBRUQsa0NBQWtDO0FBQ2xDLFNBQWdCLGNBQWM7SUFDMUIsT0FBTyxRQUFRLENBQUMsR0FBRyxDQUFDLENBQUMsU0FBUyxFQUFFLEVBQUUsQ0FBQyxDQUFDO1FBQ2hDLElBQUksRUFBRSxTQUFTLENBQUMsSUFBSTtRQUNwQixLQUFLLEVBQUUsU0FBUyxDQUFDLEtBQUs7UUFDdEIsV0FBVyxFQUFFLFNBQVMsQ0FBQyxXQUFXO1FBQ2xDLE1BQU0sRUFBRSxTQUFTLENBQUMsTUFBTTtRQUN4QixNQUFNLEVBQUUsU0FBUyxDQUFDLE1BQU07S0FDM0IsQ0FBQyxDQUFDLENBQUM7QUFDUixDQUFDO0FBRUQsZ0JBQWdCO0FBQ1QsS0FBSyxVQUFVLFlBQVksQ0FBQyxJQUFZLEVBQUUsU0FBaUMsRUFBRTs7SUFDaEYsTUFBTSxTQUFTLEdBQUcsV0FBVyxDQUFDLElBQUksQ0FBQyxDQUFDO0lBQ3BDLElBQUksQ0FBQyxTQUFTLEVBQUUsQ0FBQztRQUNiLE1BQU0sS0FBSyxHQUFHLFFBQVEsQ0FBQyxHQUFHLENBQUMsQ0FBQyxJQUFJLEVBQUUsRUFBRSxDQUFDLElBQUksQ0FBQyxJQUFJLENBQUMsQ0FBQyxJQUFJLENBQUMsSUFBSSxDQUFDLENBQUM7UUFDM0QsTUFBTSxJQUFJLEtBQUssQ0FBQyxTQUFTLElBQUksVUFBVSxLQUFLLEVBQUUsQ0FBQyxDQUFDO0lBQ3BELENBQUM7SUFDRCxJQUFJLENBQUMsTUFBTSxJQUFJLE9BQU8sTUFBTSxLQUFLLFFBQVEsSUFBSSxLQUFLLENBQUMsT0FBTyxDQUFDLE1BQU0sQ0FBQyxFQUFFLENBQUM7UUFDakUsTUFBTSxJQUFJLEtBQUssQ0FBQyxHQUFHLElBQUksaUJBQWlCLENBQUMsQ0FBQztJQUM5QyxDQUFDO0lBQ0QsTUFBTSxFQUFFLFVBQVUsRUFBRSxvQkFBb0IsRUFBRSxRQUFRLEVBQUUsR0FBRyxTQUFTLENBQUMsTUFBTSxDQUFDO0lBQ3hFLElBQUksb0JBQW9CLEtBQUssS0FBSyxFQUFFLENBQUM7UUFDakMsTUFBTSxPQUFPLEdBQUcsTUFBTSxDQUFDLElBQUksQ0FBQyxNQUFNLENBQUMsQ0FBQyxJQUFJLENBQUMsQ0FBQyxHQUFHLEVBQUUsRUFBRSxDQUFDLENBQUMsTUFBTSxDQUFDLFNBQVMsQ0FBQyxjQUFjLENBQUMsSUFBSSxDQUFDLFVBQVUsRUFBRSxHQUFHLENBQUMsQ0FBQyxDQUFDO1FBQzFHLElBQUksT0FBTyxLQUFLLFNBQVM7WUFBRSxNQUFNLElBQUksS0FBSyxDQUFDLEdBQUcsSUFBSSxVQUFVLE9BQU8sU0FBUyxNQUFNLENBQUMsSUFBSSxDQUFDLFVBQVUsQ0FBQyxDQUFDLElBQUksQ0FBQyxJQUFJLENBQUMsRUFBRSxDQUFDLENBQUM7SUFDdEgsQ0FBQztJQUNELEtBQUssTUFBTSxHQUFHLElBQUksUUFBUSxJQUFJLEVBQUUsRUFBRSxDQUFDO1FBQy9CLElBQUksQ0FBQyxNQUFNLENBQUMsU0FBUyxDQUFDLGNBQWMsQ0FBQyxJQUFJLENBQUMsTUFBTSxFQUFFLEdBQUcsQ0FBQztZQUFFLE1BQU0sSUFBSSxLQUFLLENBQUMsR0FBRyxJQUFJLFdBQVcsR0FBRyxFQUFFLENBQUMsQ0FBQztJQUNyRyxDQUFDO0lBQ0Qsd0JBQXdCO0lBQ3hCLEtBQUssTUFBTSxHQUFHLElBQUksQ0FBQyxNQUFNLEVBQUUsTUFBTSxFQUFFLFFBQVEsQ0FBQyxFQUFFLENBQUM7UUFDM0MsSUFBSSxDQUFBLE1BQUEsVUFBVSxDQUFDLEdBQUcsQ0FBQywwQ0FBRSxJQUFJLE1BQUssUUFBUSxJQUFJLEdBQUcsSUFBSSxNQUFNLElBQUksT0FBTyxNQUFNLENBQUMsR0FBRyxDQUFDLEtBQUssUUFBUSxFQUFFLENBQUM7WUFDekYsTUFBTSxJQUFJLEtBQUssQ0FBQyxHQUFHLElBQUksVUFBVSxHQUFHLFNBQVMsQ0FBQyxDQUFDO1FBQ25ELENBQUM7SUFDTCxDQUFDO0lBQ0QsT0FBTyxTQUFTLENBQUMsR0FBRyxDQUFDLE1BQU0sQ0FBQyxDQUFDO0FBQ2pDLENBQUMiLCJzb3VyY2VzQ29udGVudCI6WyIvLyBAdHMtaWdub3JlXG5pbXBvcnQgcGFja2FnZUpTT04gZnJvbSAnLi4vcGFja2FnZS5qc29uJztcbmltcG9ydCB7IGNvcHlGaWxlLCBta2RpciwgcmVhZEZpbGUsIHJlYWRkaXIsIHN0YXQsIHdyaXRlRmlsZSB9IGZyb20gJ2ZzL3Byb21pc2VzJztcbmltcG9ydCB7IGJhc2VuYW1lLCBkaXJuYW1lLCBleHRuYW1lLCBqb2luLCByZXNvbHZlIH0gZnJvbSAncGF0aCc7XG5pbXBvcnQgeyBKc29uU2NoZW1hLCBPcGVyYXRpb25JbmZvIH0gZnJvbSAnLi90eXBlcyc7XG5pbXBvcnQgeyBNQUlOX0JVSUxEIH0gZnJvbSAnLi9idWlsZC1pbmZvJztcbmltcG9ydCB7IHNhdmVFeGlzdGluZ0Fzc2V0LCB3aXRoQXNzZXRSb2xsYmFjaywgd2l0aEFzc2V0V3JpdGUgfSBmcm9tICcuL2Fzc2V0LW92ZXJ3cml0ZSc7XG5pbXBvcnQgeyBtY3BTZXJ2ZXJTdGF0dXMsIHN0YXJ0TWNwU2VydmVyLCBzdG9wTWNwU2VydmVyIH0gZnJvbSAnLi9tY3AtcHJvY2Vzcyc7XG5cbi8qKlxuICog5pON5L2c5bGC77ya6Ieq56CUIE1DUCDmnI3liqHnmoTlhajpg6jog73lipvpg73mlLbmlZvlnKjov5nph4zjgIJcbiAqXG4gKiDorr7orqHopoHngrnvvJpcbiAqIDEuIOavj+S4quaTjeS9nOmDveaYr+e6r+WHveaVsOW8j+eahCBhc3luY++8jOWPguaVsOS4jui/lOWbnuWAvOmDveW/hemhu+aYr+e6ryBKU09O77yISVBDIOmZkOWItu+8ieOAglxuICogMi4g5omp5bGV5Li76L+b56iL44CB5pys5ZywIEhUVFAg5qGl5LiOIE1DUCBTZXJ2ZXIg6LWw55qE5piv5ZCM5LiA5aWXIG9wZXJhdGlvbnPvvIxcbiAqICAgIE1DUCBTZXJ2ZXIg5Y+q6ZyA6KaB5oqKIHRvb2wg6LCD55So57+76K+R5oiQIHsgb3AsIHBhcmFtcyB9IOWNs+WPr+OAglxuICogMy4g5Lik5p2h6YCa6YGT6YO95L+d55WZ77yaXG4gKiAgICAtIOe8lui+keWZqOa2iOaBr+mAmumBk++8mkVkaXRvci5NZXNzYWdlLnJlcXVlc3QoJ3NjZW5lJywgLi4uKSAvICgnYXNzZXQtZGInLCAuLi4pXG4gKiAgICAgIOi1sOe8lui+keWZqCB1bmRvIC8gZGlydHkg5L2T57O777yM5L+d5a2Y5pyA5Y+v6Z2g44CCXG4gKiAgICAtIOWcuuaZr+iEmuacrOmAmumBk++8mkVkaXRvci5NZXNzYWdlLnJlcXVlc3QoJ3NjZW5lJywgJ2V4ZWN1dGUtc2NlbmUtc2NyaXB0JywgLi4uKVxuICogICAgICDov5vlhaXlnLrmma/ov5vnqIvvvIzlj6/ku6Xnm7TmjqXnlKjlvJXmk44gQVBJ44CCXG4gKiA0LiDmr4/kuKrmk43kvZzpg73luKbkuIDku70gSlNPTiBTY2hlbWHvvIxNQ1Ag5L6n55u05o6l5ou/5a6D5b2TIHRvb2wg55qEIGlucHV0U2NoZW1h77yMXG4gKiAgICDov5nmoLflt6XlhbfnmoTlj4LmlbDnsbvlnovmmK/nnJ/lrp7lo7DmmI7nmoTvvIzkuI3mmK/njJzlh7rmnaXnmoTjgIJcbiAqL1xuXG5jb25zdCBTQ0VORSA9ICdzY2VuZSc7XG5jb25zdCBBU1NFVF9EQiA9ICdhc3NldC1kYic7XG5cbmV4cG9ydCBpbnRlcmZhY2UgT3BlcmF0aW9uRGVmaW5pdGlvbiB7XG4gICAgLyoqIOaTjeS9nOWQje+8jOW9ouWmgiBzY2VuZS50cmVlICovXG4gICAgbmFtZTogc3RyaW5nO1xuICAgIC8qKiDkuK3mlofmoIfpopggKi9cbiAgICB0aXRsZTogc3RyaW5nO1xuICAgIC8qKiDor7TmmI4gKi9cbiAgICBkZXNjcmlwdGlvbjogc3RyaW5nO1xuICAgIC8qKiDlj4LmlbDor7TmmI7vvJprZXkg5Li65Y+C5pWw5ZCN77yMdmFsdWUg5Li65ZCr5LmJICovXG4gICAgcGFyYW1zOiB7IFtrZXk6IHN0cmluZ106IHN0cmluZyB9O1xuICAgIC8qKiDlj4LmlbAgSlNPTiBTY2hlbWEgKi9cbiAgICBzY2hlbWE6IEpzb25TY2hlbWE7XG4gICAgLyoqIOaJp+ihjCAqL1xuICAgIHJ1bihwYXJhbXM6IHsgW2tleTogc3RyaW5nXTogYW55IH0pOiBQcm9taXNlPGFueT47XG59XG5cbi8vIC0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0g5bel5YW35Ye95pWwXG5cbi8qKiDku44gZHVtcCDmlbDmja7ph4zlj5blh7rnnJ/lrp7lgLzvvJpkdW1wIOW9ouWmgiB7IHZhbHVlOiB4eHggfSAqL1xuZnVuY3Rpb24gZHVtcFZhbHVlPFQgPSBhbnk+KHByb3A6IGFueSwgZmFsbGJhY2s6IFQpOiBUIHtcbiAgICBpZiAocHJvcCA9PT0gbnVsbCB8fCBwcm9wID09PSB1bmRlZmluZWQpIHJldHVybiBmYWxsYmFjaztcbiAgICBpZiAodHlwZW9mIHByb3AgPT09ICdvYmplY3QnICYmICd2YWx1ZScgaW4gcHJvcCkge1xuICAgICAgICByZXR1cm4gKHByb3AgYXMgeyB2YWx1ZTogVCB9KS52YWx1ZTtcbiAgICB9XG4gICAgcmV0dXJuIHByb3AgYXMgVDtcbn1cblxuZnVuY3Rpb24gcGlja1N0cmluZyhwYXJhbXM6IGFueSwga2V5OiBzdHJpbmcsIGZhbGxiYWNrID0gJycpOiBzdHJpbmcge1xuICAgIGNvbnN0IHZhbHVlID0gcGFyYW1zPy5ba2V5XTtcbiAgICByZXR1cm4gdHlwZW9mIHZhbHVlID09PSAnc3RyaW5nJyA/IHZhbHVlIDogZmFsbGJhY2s7XG59XG5cbmZ1bmN0aW9uIHBpY2tOdW1iZXIocGFyYW1zOiBhbnksIGtleTogc3RyaW5nLCBmYWxsYmFjayA9IDApOiBudW1iZXIge1xuICAgIGNvbnN0IHZhbHVlID0gTnVtYmVyKHBhcmFtcz8uW2tleV0pO1xuICAgIHJldHVybiBOdW1iZXIuaXNGaW5pdGUodmFsdWUpID8gdmFsdWUgOiBmYWxsYmFjaztcbn1cblxuY29uc3Qgc2xlZXAgPSAobXM6IG51bWJlcikgPT4gbmV3IFByb21pc2UoKHJlc29sdmUpID0+IHNldFRpbWVvdXQocmVzb2x2ZSwgbXMpKTtcblxuLyoqIOmhueebruagueebruW9le+8iEVkaXRvci5Qcm9qZWN0LnBhdGjvvIznm7Tov57mqKHlvI/kuIvku44gZGlzdCDkvY3nva7mjqjlr7zvvIkgKi9cbmZ1bmN0aW9uIHByb2plY3RSb290KCk6IHN0cmluZyB7XG4gICAgY29uc3QgZWRpdG9yID0gdHlwZW9mIEVkaXRvciAhPT0gJ3VuZGVmaW5lZCcgPyAoRWRpdG9yIGFzIGFueSkgOiBudWxsO1xuICAgIGlmIChlZGl0b3I/LlByb2plY3Q/LnBhdGgpIHJldHVybiBlZGl0b3IuUHJvamVjdC5wYXRoO1xuICAgIHJldHVybiBqb2luKF9fZGlybmFtZSwgJy4uJywgJy4uJywgJy4uJyk7XG59XG5cbi8qKiBkYjovL2Fzc2V0cy8uLi4g6Lev5b6E6L2s56OB55uY57ud5a+56Lev5b6EICovXG5mdW5jdGlvbiBkYlVybFRvQWJzKGRiVXJsOiBzdHJpbmcpOiBzdHJpbmcge1xuICAgIHJldHVybiBqb2luKHByb2plY3RSb290KCksIGRiVXJsLnJlcGxhY2UoL15kYjpcXC9cXC8vLCAnJykpO1xufVxuXG4vKiog5ZCM5LiA56OB55uY6Lev5b6E5Yik5a6a77yIV2luZG93cyDkuIvlpKflsI/lhpnkuI7liIbpmpTnrKbkuI3mlY/mhJ/vvIkgKi9cbmZ1bmN0aW9uIGlzU2FtZVBhdGgoYTogc3RyaW5nLCBiOiBzdHJpbmcpOiBib29sZWFuIHtcbiAgICBjb25zdCByYSA9IHJlc29sdmUoYSk7XG4gICAgY29uc3QgcmIgPSByZXNvbHZlKGIpO1xuICAgIHJldHVybiBwcm9jZXNzLnBsYXRmb3JtID09PSAnd2luMzInID8gcmEudG9Mb3dlckNhc2UoKSA9PT0gcmIudG9Mb3dlckNhc2UoKSA6IHJhID09PSByYjtcbn1cblxuLyoqIOWxgue6p+euoeeQhuWZqOmHjOW9k+WJjemAieS4reeahOiKgueCuSB1dWlkIOWIl+ihqCAqL1xuZnVuY3Rpb24gZ2V0U2VsZWN0ZWROb2RlVXVpZHMoKTogc3RyaW5nW10ge1xuICAgIHRyeSB7XG4gICAgICAgIHJldHVybiBFZGl0b3IuU2VsZWN0aW9uLmdldFNlbGVjdGVkKCdub2RlJykgfHwgW107XG4gICAgfSBjYXRjaCAoZSkge1xuICAgICAgICByZXR1cm4gW107XG4gICAgfVxufVxuXG4vKiog5LuO6IqC54K5IGR1bXAg6YeM5Y+W57uE5Lu25YiX6KGo77yIMy44Ljgg55qE5a2X5q615pivIGNvbXBvbmVudHPvvIzkuI3mmK8gX19jb21wc19f77yJICovXG5mdW5jdGlvbiByZWFkTm9kZUNvbXBvbmVudHMobm9kZTogYW55KTogYW55W10ge1xuICAgIGlmICghbm9kZSkgcmV0dXJuIFtdO1xuICAgIGNvbnN0IHJhdyA9IG5vZGUuY29tcG9uZW50cyB8fCBub2RlLl9fY29tcHNfXyB8fCBbXTtcbiAgICByZXR1cm4gcmF3Lm1hcCgoY29tcDogYW55KSA9PiB7XG4gICAgICAgIGlmIChjb21wICYmIHR5cGVvZiBjb21wID09PSAnb2JqZWN0JyAmJiAndmFsdWUnIGluIGNvbXAgJiYgY29tcC52YWx1ZSAmJiB0eXBlb2YgY29tcC52YWx1ZSA9PT0gJ29iamVjdCcpIHtcbiAgICAgICAgICAgIC8vIOiAgeagvOW8j++8mnsgdmFsdWU6IHsgdXVpZCwgbmFtZSwgZW5hYmxlZCB9IH1cbiAgICAgICAgICAgIGNvbnN0IHZhbHVlID0gY29tcC52YWx1ZTtcbiAgICAgICAgICAgIHJldHVybiB7IHV1aWQ6IHZhbHVlLnV1aWQgfHwgJycsIG5hbWU6IHZhbHVlLm5hbWUgfHwgJycsIHR5cGU6IHZhbHVlLnR5cGUgfHwgJycsIGVuYWJsZWQ6IHZhbHVlLmVuYWJsZWQsIGlzQ3VzdG9tOiAhIWNvbXAuaXNDdXN0b20gfTtcbiAgICAgICAgfVxuICAgICAgICAvLyAzLjguOCDmoLzlvI/vvJp7IGlzQ3VzdG9tLCB0eXBlLCB2YWx1ZTogPOe7hOS7tnV1aWQ+IH1cbiAgICAgICAgcmV0dXJuIHtcbiAgICAgICAgICAgIHV1aWQ6IHR5cGVvZiBjb21wPy52YWx1ZSA9PT0gJ3N0cmluZycgPyBjb21wLnZhbHVlIDogKGNvbXA/LnV1aWQgfHwgJycpLFxuICAgICAgICAgICAgbmFtZTogY29tcD8ubmFtZSB8fCAnJyxcbiAgICAgICAgICAgIHR5cGU6IGNvbXA/LnR5cGUgfHwgJycsXG4gICAgICAgICAgICBlbmFibGVkOiBjb21wPy5lbmFibGVkLFxuICAgICAgICAgICAgaXNDdXN0b206ICEhY29tcD8uaXNDdXN0b20sXG4gICAgICAgIH07XG4gICAgfSk7XG59XG5cbi8qKiDlnKjlnLrmma/moJHph4zmjIkgdXVpZCDmib7oioLngrkgKi9cbmZ1bmN0aW9uIGZpbmROb2RlSW5UcmVlKHRyZWU6IGFueSwgdXVpZDogc3RyaW5nKTogYW55IHtcbiAgICBpZiAoIXRyZWUpIHJldHVybiBudWxsO1xuICAgIGlmIChkdW1wVmFsdWU8c3RyaW5nPih0cmVlLnV1aWQsICcnKSA9PT0gdXVpZCkgcmV0dXJuIHRyZWU7XG4gICAgZm9yIChjb25zdCBjaGlsZCBvZiAodHJlZS5jaGlsZHJlbiB8fCBbXSkpIHtcbiAgICAgICAgY29uc3QgaGl0ID0gZmluZE5vZGVJblRyZWUoY2hpbGQsIHV1aWQpO1xuICAgICAgICBpZiAoaGl0KSByZXR1cm4gaGl0O1xuICAgIH1cbiAgICByZXR1cm4gbnVsbDtcbn1cblxuLyoqIOivu+WPluafkOiKgueCueW9k+WJjeeahOe7hOS7tuWIl+ihqO+8iOi1sCBxdWVyeS1ub2RlLXRyZWXvvIwzLjguOCDnmoQgcXVlcnktbm9kZSDov5Tlm54gbnVsbO+8iSAqL1xuYXN5bmMgZnVuY3Rpb24gcXVlcnlOb2RlQ29tcG9uZW50cyhub2RlVXVpZDogc3RyaW5nKTogUHJvbWlzZTxhbnlbXT4ge1xuICAgIGNvbnN0IHRyZWU6IGFueSA9IGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoU0NFTkUsICdxdWVyeS1ub2RlLXRyZWUnKTtcbiAgICBjb25zdCBmb3VuZCA9IGZpbmROb2RlSW5UcmVlKHRyZWUsIG5vZGVVdWlkKTtcbiAgICByZXR1cm4gcmVhZE5vZGVDb21wb25lbnRzKGZvdW5kKTtcbn1cblxuLyoqXG4gKiDmiornu4Tku7bmoIfor4bvvIhjYy5YeHggLyBYeHggLyDnlKjmiLfohJrmnKwgY2lk77yJ5bGV5byA5oiQ5Y+v5LiO5Zy65pmv5qCR57uE5Lu25YiX6KGo5q+U5a+555qE5YCZ6YCJ5ZCN44CCXG4gKiDlnLrmma/moJHph4wgMy44Ljgg55qEIGNvbXBvbmVudHNbXS50eXBl77ya5YaF572u57uE5Lu25pivIFwiY2MuVUlUcmFuc2Zvcm1cIu+8jOeUqOaIt+iEmuacrOaYr+exu+WQjSBcIlNjcmVlbkZpbGxcIuOAglxuICovXG5hc3luYyBmdW5jdGlvbiByZXNvbHZlQ29tcG9uZW50Q2FuZGlkYXRlcyhjb21wb25lbnQ6IHN0cmluZyk6IFByb21pc2U8c3RyaW5nW10+IHtcbiAgICBjb25zdCByYXcgPSBTdHJpbmcoY29tcG9uZW50IHx8ICcnKS50cmltKCk7XG4gICAgaWYgKCFyYXcpIHJldHVybiBbXTtcbiAgICBjb25zdCBjYW5kaWRhdGVzOiBzdHJpbmdbXSA9IFtyYXddO1xuXG4gICAgbGV0IGxpc3Q6IGFueVtdID0gW107XG4gICAgdHJ5IHtcbiAgICAgICAgbGlzdCA9IChhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KFNDRU5FLCAncXVlcnktY29tcG9uZW50cycpKSB8fCBbXTtcbiAgICB9IGNhdGNoIChlKSB7XG4gICAgICAgIGxpc3QgPSBbXTtcbiAgICB9XG4gICAgLy8g55So5oi36ISa5pys5oyJIGNpZCDlj43mn6XnsbvlkI1cbiAgICBjb25zdCBieUNpZCA9IGxpc3QuZmluZCgoaXRlbTogYW55KSA9PiBpdGVtICYmIGl0ZW0uY2lkID09PSByYXcpO1xuICAgIGlmIChieUNpZCAmJiBieUNpZC5uYW1lKSBjYW5kaWRhdGVzLnB1c2goU3RyaW5nKGJ5Q2lkLm5hbWUpKTtcbiAgICAvLyDmjInnsbvlkI3lj43mn6UgY2lkXG4gICAgY29uc3QgYnlOYW1lID0gbGlzdC5maW5kKChpdGVtOiBhbnkpID0+IGl0ZW0gJiYgaXRlbS5uYW1lID09PSByYXcpO1xuICAgIGlmIChieU5hbWUpIHtcbiAgICAgICAgaWYgKGJ5TmFtZS5uYW1lKSBjYW5kaWRhdGVzLnB1c2goU3RyaW5nKGJ5TmFtZS5uYW1lKSk7XG4gICAgICAgIGlmIChieU5hbWUuY2lkKSBjYW5kaWRhdGVzLnB1c2goU3RyaW5nKGJ5TmFtZS5jaWQpKTtcbiAgICB9XG5cbiAgICBpZiAocmF3LnN0YXJ0c1dpdGgoJ2NjLicpKSBjYW5kaWRhdGVzLnB1c2gocmF3LnNsaWNlKDMpKTtcbiAgICBlbHNlIGlmICghcmF3LmluY2x1ZGVzKCcuJykpIGNhbmRpZGF0ZXMucHVzaChgY2MuJHtyYXd9YCk7XG5cbiAgICByZXR1cm4gQXJyYXkuZnJvbShuZXcgU2V0KGNhbmRpZGF0ZXMuZmlsdGVyKEJvb2xlYW4pKSk7XG59XG5cbi8qKlxuICog5Zyo57uE5Lu25YiX6KGo6YeM5om+5bey5a2Y5Zyo55qE55uu5qCH57uE5Lu244CCXG4gKiBDb2NvcyDkuI3lhYHorrjlkIzkuIDoioLngrnmjILlkIznsbvlnovnu4Tku7bvvIzph43lpI0gYWRkIOS8muiiq+e8lui+keWZqOaLkue7neW5tuaJk+WNsFxuICogXCJbU2NlbmVdIENhbid0IGFkZCBjb21wb25lbnQgJ2NjLlVJVHJhbnNmb3JtJyBiZWNhdXNlIFggYWxyZWFkeSBjb250YWlucyB0aGUgc2FtZSBjb21wb25lbnQuXCJcbiAqL1xuZnVuY3Rpb24gbWF0Y2hFeGlzdGluZ0NvbXBvbmVudChjb21wczogYW55W10sIGNhbmRpZGF0ZXM6IHN0cmluZ1tdKTogYW55IHwgbnVsbCB7XG4gICAgaWYgKCFjb21wcyB8fCAhY29tcHMubGVuZ3RoIHx8ICFjYW5kaWRhdGVzIHx8ICFjYW5kaWRhdGVzLmxlbmd0aCkgcmV0dXJuIG51bGw7XG4gICAgcmV0dXJuIChcbiAgICAgICAgY29tcHMuZmluZCgoY29tcDogYW55KSA9PiB7XG4gICAgICAgICAgICBjb25zdCB0eXBlID0gU3RyaW5nKGNvbXA/LnR5cGUgfHwgJycpO1xuICAgICAgICAgICAgY29uc3QgbmFtZSA9IFN0cmluZyhjb21wPy5uYW1lIHx8ICcnKTtcbiAgICAgICAgICAgIGNvbnN0IHV1aWQgPSBTdHJpbmcoY29tcD8udXVpZCB8fCAnJyk7XG4gICAgICAgICAgICByZXR1cm4gY2FuZGlkYXRlcy5zb21lKChjKSA9PiBjID09PSB0eXBlIHx8IGMgPT09IG5hbWUgfHwgYyA9PT0gdXVpZCk7XG4gICAgICAgIH0pIHx8IG51bGxcbiAgICApO1xufVxuXG4vKiog5oqKIHF1ZXJ5LW5vZGUtdHJlZSDov5Tlm57nmoToioLngrnmoJHovazmiJDlj6/or7vmlofmnKwgKi9cbmZ1bmN0aW9uIGZvcm1hdE5vZGVUcmVlKG5vZGU6IGFueSwgZGVwdGggPSAwKTogc3RyaW5nIHtcbiAgICBpZiAoIW5vZGUpIHJldHVybiAnJztcbiAgICBjb25zdCBuYW1lID0gZHVtcFZhbHVlPHN0cmluZz4obm9kZS5uYW1lLCAnKOacquWRveWQjSknKTtcbiAgICBjb25zdCB1dWlkID0gZHVtcFZhbHVlPHN0cmluZz4obm9kZS51dWlkLCAnJyk7XG4gICAgY29uc3QgYWN0aXZlID0gZHVtcFZhbHVlPGJvb2xlYW4+KG5vZGUuYWN0aXZlLCB0cnVlKTtcbiAgICBjb25zdCBjb21wczogc3RyaW5nW10gPSByZWFkTm9kZUNvbXBvbmVudHMobm9kZSkubWFwKChjb21wOiBhbnkpID0+IGNvbXAudHlwZSB8fCBjb21wLm5hbWUpLmZpbHRlcihCb29sZWFuKTtcblxuICAgIGNvbnN0IGluZGVudCA9ICcgICcucmVwZWF0KGRlcHRoKTtcbiAgICBsZXQgbGluZSA9IGAke2luZGVudH0tICR7bmFtZX0ke2FjdGl2ZSA/ICcnIDogJyBbaW5hY3RpdmVdJ31gO1xuICAgIGlmICh1dWlkKSBsaW5lICs9IGAgIDwke3V1aWR9PmA7XG4gICAgaWYgKGNvbXBzLmxlbmd0aCkgbGluZSArPSBgICBbJHtjb21wcy5qb2luKCcsICcpfV1gO1xuICAgIGNvbnN0IHBvc2l0aW9uID0gZHVtcFZhbHVlPGFueT4obm9kZS5wb3NpdGlvbiwgbnVsbCk7XG4gICAgaWYgKHBvc2l0aW9uICYmIHR5cGVvZiBwb3NpdGlvbiA9PT0gJ29iamVjdCcpIHtcbiAgICAgICAgbGluZSArPSBgICAoJHtwb3NpdGlvbi54ID8/IDB9LCAke3Bvc2l0aW9uLnkgPz8gMH0sICR7cG9zaXRpb24ueiA/PyAwfSlgO1xuICAgIH1cblxuICAgIGNvbnN0IGNoaWxkcmVuOiBhbnlbXSA9IEFycmF5LmlzQXJyYXkobm9kZS5jaGlsZHJlbikgPyBub2RlLmNoaWxkcmVuIDogW107XG4gICAgZm9yIChjb25zdCBjaGlsZCBvZiBjaGlsZHJlbikge1xuICAgICAgICBjb25zdCB0ZXh0ID0gZm9ybWF0Tm9kZVRyZWUoY2hpbGQsIGRlcHRoICsgMSk7XG4gICAgICAgIGlmICh0ZXh0KSBsaW5lICs9IGBcXG4ke3RleHR9YDtcbiAgICB9XG4gICAgcmV0dXJuIGxpbmU7XG59XG5cbi8qKiDnu5/orqHoioLngrnmlbDph4/vvIjlkKvmoLnvvIkgKi9cbmZ1bmN0aW9uIGNvdW50Tm9kZXMobm9kZTogYW55KTogbnVtYmVyIHtcbiAgICBpZiAoIW5vZGUpIHJldHVybiAwO1xuICAgIGNvbnN0IGNoaWxkcmVuOiBhbnlbXSA9IEFycmF5LmlzQXJyYXkobm9kZS5jaGlsZHJlbikgPyBub2RlLmNoaWxkcmVuIDogW107XG4gICAgcmV0dXJuIDEgKyBjaGlsZHJlbi5yZWR1Y2UoKHN1bTogbnVtYmVyLCBjaGlsZDogYW55KSA9PiBzdW0gKyBjb3VudE5vZGVzKGNoaWxkKSwgMCk7XG59XG5cbi8qKlxuICog5oqKIHF1ZXJ5LW5vZGUtdHJlZSDnmoTlrZDmoJHmkYrlubPmiJDnu5PmnoTljJbmlbDnu4TvvIjniLblnKjliY3vvInvvIzkvpsgYmF0Y2gucnVuIOeahCBcIiROLm5vZGVzW2ldLnV1aWRcIiDlvJXnlKjvvIxcbiAqIOabv+S7o+WvuSBzdWJ0cmVlIOaWh+acrOagkeeahOato+WImeino+aekOOAglxuICovXG5mdW5jdGlvbiBjb2xsZWN0Tm9kZXMobm9kZTogYW55LCBwYXJlbnRVdWlkOiBzdHJpbmcgfCBudWxsLCBvdXQ6IGFueVtdID0gW10pOiBhbnlbXSB7XG4gICAgaWYgKCFub2RlKSByZXR1cm4gb3V0O1xuICAgIGNvbnN0IHV1aWQgPSBkdW1wVmFsdWU8c3RyaW5nPihub2RlLnV1aWQsICcnKTtcbiAgICBvdXQucHVzaCh7XG4gICAgICAgIG5hbWU6IGR1bXBWYWx1ZTxzdHJpbmc+KG5vZGUubmFtZSwgJyjmnKrlkb3lkI0pJyksXG4gICAgICAgIHV1aWQsXG4gICAgICAgIHBhcmVudDogdXVpZCA/IHBhcmVudFV1aWQgOiBudWxsLFxuICAgICAgICBjb21wb25lbnRzOiByZWFkTm9kZUNvbXBvbmVudHMobm9kZSlcbiAgICAgICAgICAgIC5tYXAoKGNvbXA6IGFueSkgPT4gY29tcC50eXBlIHx8IGNvbXAubmFtZSlcbiAgICAgICAgICAgIC5maWx0ZXIoQm9vbGVhbiksXG4gICAgfSk7XG4gICAgY29uc3QgY2hpbGRyZW46IGFueVtdID0gQXJyYXkuaXNBcnJheShub2RlLmNoaWxkcmVuKSA/IG5vZGUuY2hpbGRyZW4gOiBbXTtcbiAgICBmb3IgKGNvbnN0IGNoaWxkIG9mIGNoaWxkcmVuKSBjb2xsZWN0Tm9kZXMoY2hpbGQsIHV1aWQgfHwgbnVsbCwgb3V0KTtcbiAgICByZXR1cm4gb3V0O1xufVxuXG4vKipcbiAqIOWIpOaWreW9k+WJjeaYr+WQpuWkhOS6jumihOWItuS9k+e8lui+keaooeW8j++8iDMuOC44IOWunua1i+e7k+aehO+8ie+8mlxuICog6aKE5Yi25L2T5qih5byP5LiLIHF1ZXJ5LW5vZGUtdHJlZSDnmoTmoLnmmK/ljIXkuobkuIDlsYLnmoTkuLTml7blnLrmma/jgIw86aKE5Yi25L2T5ZCNPi1zY2VuZeOAje+8jFxuICog5YW26aaW5Liq5a2Q6IqC54K55piv5ZCN5Li6IHNob3VsZF9oaWRlX2luX2hpZXJhcmNoeSDnmoTmjILovb3oioLngrnvvIzlho3lvoDkuIvmiY3mmK/pooTliLbkvZPnnJ/mraPnmoTmoLnoioLngrnvvJtcbiAqIOaZrumAmuWcuuaZr+eahOagueWQjeWwseaYr+WcuuaZr+aWh+S7tuWQjeOAgeayoeaciei/meWxguWMheijueOAglxuICog6K+l5qih5byP5LiL6L+Y5pyJ5LiA6L+e5Liy55uy5Yy677yacXVlcnktY3VycmVudC1zY2VuZSDov5Tlm57lnLrmma/pobXnrb4gdXVpZOOAgXF1ZXJ5LWRpcnR5IOaBkiBmYWxzZeOAgVxuICogc2F2ZS1zY2VuZSDlr7npooTliLbkvZPmlofmoaPml6DmlYjvvIjov5Tlm54gbnVsbO+8jOi/mOWPr+iDveiiq+OAjOaYr+WQpuS/neWtmOOAjeWvueivneahhuWgteS9j++8ieOAglxuICovXG5hc3luYyBmdW5jdGlvbiBkZXRlY3RQcmVmYWJNb2RlKCk6IFByb21pc2U8eyBpblByZWZhYk1vZGU6IGJvb2xlYW47IHByZWZhYk5hbWU6IHN0cmluZzsgc2NlbmVOYW1lOiBzdHJpbmcgfT4ge1xuICAgIGxldCB0cmVlOiBhbnkgPSBudWxsO1xuICAgIHRyeSB7XG4gICAgICAgIHRyZWUgPSBhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KFNDRU5FLCAncXVlcnktbm9kZS10cmVlJyk7XG4gICAgfSBjYXRjaCAoZSkge1xuICAgICAgICByZXR1cm4geyBpblByZWZhYk1vZGU6IGZhbHNlLCBwcmVmYWJOYW1lOiAnJywgc2NlbmVOYW1lOiAnJyB9O1xuICAgIH1cbiAgICBjb25zdCBzY2VuZU5hbWUgPSBkdW1wVmFsdWU8c3RyaW5nPih0cmVlICYmIHRyZWUubmFtZSwgJycpO1xuICAgIGNvbnN0IGNoaWxkcmVuOiBhbnlbXSA9IEFycmF5LmlzQXJyYXkodHJlZSAmJiB0cmVlLmNoaWxkcmVuKSA/IHRyZWUuY2hpbGRyZW4gOiBbXTtcbiAgICBjb25zdCBmaXJzdENoaWxkTmFtZSA9IGR1bXBWYWx1ZTxzdHJpbmc+KGNoaWxkcmVuWzBdICYmIGNoaWxkcmVuWzBdLm5hbWUsICcnKTtcbiAgICBjb25zdCBpblByZWZhYk1vZGUgPSAvLXNjZW5lJC8udGVzdChzY2VuZU5hbWUpICYmIGZpcnN0Q2hpbGROYW1lID09PSAnc2hvdWxkX2hpZGVfaW5faGllcmFyY2h5JztcbiAgICByZXR1cm4ge1xuICAgICAgICBpblByZWZhYk1vZGUsXG4gICAgICAgIHByZWZhYk5hbWU6IGluUHJlZmFiTW9kZSA/IHNjZW5lTmFtZS5yZXBsYWNlKC8tc2NlbmUkLywgJycpIDogJycsXG4gICAgICAgIHNjZW5lTmFtZSxcbiAgICB9O1xufVxuXG4vKiog6aKE5Yi25L2T57yW6L6R5qih5byP5LiL5ouS57ud5L+d5a2YL+WIh+aNoueahOe7n+S4gOaKpemUme+8iGZhaWwgZmFzdO+8jOmBv+WFjemdmem7mOWgteWcqOe8lui+keWZqOW8ueahhuS4iu+8iSAqL1xuZnVuY3Rpb24gcHJlZmFiTW9kZUJsb2NrZWRFcnJvcihwcmVmYWJOYW1lOiBzdHJpbmcsIGFjdGlvbjogc3RyaW5nKTogRXJyb3Ige1xuICAgIHJldHVybiBuZXcgRXJyb3IoXG4gICAgICAgIGDlvZPliY3lpITkuo7pooTliLbkvZPnvJbovpHmqKHlvI/vvIgke3ByZWZhYk5hbWV977yJ77yM5peg5rOVJHthY3Rpb25944CCYCArXG4gICAgICAgICfor6XmqKHlvI/kuIsgcXVlcnktZGlydHkg5oGSIGZhbHNl44CBc2NlbmUvc2F2ZS1zY2VuZSDlr7npooTliLbkvZPmlofmoaPml6DmlYjvvIzliIfmjaLmlofmoaPlj6/og73lvLnjgIzmmK/lkKbkv53lrZjjgI3lr7nor53moYbkuJTml6Dms5Xoh6rliqjlpITnkIbjgIInICtcbiAgICAgICAgJ+ivt+WFiOWcqOe8lui+keWZqOmHjOS/neWtmOW5tuWFs+mXremihOWItuS9k+mhteetvuWbnuWIsOaZrumAmuWcuuaZr+WQjumHjeivle+8m+ehruiupOmihOWItuS9k+aXoOacquS/neWtmOS/ruaUueaXtuWPr+S8oCBhc3N1bWVDbGVhbj10cnVlIOi3s+i/h+acrOajgOafpeOAgidcbiAgICApO1xufVxuXG4vKipcbiAqIOeUqCBhc3NldC1kYi9vcGVuLWFzc2V0IOWIh+aNoue8lui+keaWh+aho+W5tui9ruivouehruiupO+8iOetieS7t+i1hOa6kOeuoeeQhuWZqOWPjOWHu++8ieOAglxuICog6L+Z5piv44CM5pmu6YCa5Zy65pmvIOKGkiDpooTliLbkvZPnvJbovpHmqKHlvI/jgI3nmoTlj6/pnaDpgJrpgZPvvIhzY2VuZS9vcGVuLXNjZW5lIOWvuSBwcmVmYWIgdXVpZCDml6DmlYjvvInjgIJcbiAqIOaIkOWKn+WIpOWumumdoCBxdWVyeS1ub2RlLXRyZWUg5qC5IHV1aWQg55u45a+55omT5byA5YmN5Y+Y5YyW77yI6L+e57ut5Lik5qyh6K+75Yiw5omN566X56iz5a6a77yJ77yaXG4gKiDljIXoo7nlnLrmma8gdXVpZCDmr4/mrKHmiZPlvIDpg73kvJrph43mlrDnlJ/miJDvvIzkuI3og73nlKjjgIznrYnkuo7mn5DkuKrlm7rlrprlgLzjgI3liKTmlq3jgIJcbiAqL1xuYXN5bmMgZnVuY3Rpb24gb3BlbkFzc2V0QW5kUG9sbChcbiAgICB1dWlkOiBzdHJpbmcsXG4gICAgdGltZW91dDogbnVtYmVyXG4pOiBQcm9taXNlPHsgb3BlbmVkOiBib29sZWFuOyBmcm9tOiBzdHJpbmc7IGN1cnJlbnQ6IHN0cmluZyB9PiB7XG4gICAgY29uc3QgYmVmb3JlVHJlZTogYW55ID0gYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChTQ0VORSwgJ3F1ZXJ5LW5vZGUtdHJlZScpO1xuICAgIGNvbnN0IGZyb20gPSBkdW1wVmFsdWU8c3RyaW5nPihiZWZvcmVUcmVlICYmIGJlZm9yZVRyZWUudXVpZCwgJycpO1xuICAgIGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoQVNTRVRfREIsICdvcGVuLWFzc2V0JywgdXVpZCk7XG4gICAgY29uc3QgZGVhZGxpbmUgPSBEYXRlLm5vdygpICsgdGltZW91dDtcbiAgICBsZXQgY3VycmVudCA9IGZyb207XG4gICAgbGV0IHN0YWJsZSA9IDA7XG4gICAgd2hpbGUgKERhdGUubm93KCkgPCBkZWFkbGluZSkge1xuICAgICAgICBhd2FpdCBuZXcgUHJvbWlzZSgocmVzb2x2ZSkgPT4gc2V0VGltZW91dChyZXNvbHZlLCAzMDApKTtcbiAgICAgICAgdHJ5IHtcbiAgICAgICAgICAgIGNvbnN0IHRyZWU6IGFueSA9IGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoU0NFTkUsICdxdWVyeS1ub2RlLXRyZWUnKTtcbiAgICAgICAgICAgIGN1cnJlbnQgPSBkdW1wVmFsdWU8c3RyaW5nPih0cmVlICYmIHRyZWUudXVpZCwgJycpO1xuICAgICAgICB9IGNhdGNoIChlKSB7XG4gICAgICAgICAgICBjdXJyZW50ID0gJyc7XG4gICAgICAgIH1cbiAgICAgICAgaWYgKGN1cnJlbnQgJiYgY3VycmVudCAhPT0gZnJvbSkge1xuICAgICAgICAgICAgc3RhYmxlICs9IDE7XG4gICAgICAgICAgICBpZiAoc3RhYmxlID49IDIpIGJyZWFrO1xuICAgICAgICB9IGVsc2Uge1xuICAgICAgICAgICAgc3RhYmxlID0gMDtcbiAgICAgICAgfVxuICAgIH1cbiAgICByZXR1cm4geyBvcGVuZWQ6ICEhKGN1cnJlbnQgJiYgY3VycmVudCAhPT0gZnJvbSksIGZyb20sIGN1cnJlbnQgfTtcbn1cblxuLyoqIOepuueahOWPguaVsCBzY2hlbWEgKi9cbmZ1bmN0aW9uIG5vUGFyYW1zKCk6IEpzb25TY2hlbWEge1xuICAgIHJldHVybiB7IHR5cGU6ICdvYmplY3QnLCBwcm9wZXJ0aWVzOiB7fSwgYWRkaXRpb25hbFByb3BlcnRpZXM6IGZhbHNlIH07XG59XG5cbi8vIC0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0g5pON5L2c5a6a5LmJXG5cbmNvbnN0IGVkaXRvckluZm86IE9wZXJhdGlvbkRlZmluaXRpb24gPSB7XG4gICAgbmFtZTogJ2VkaXRvci5pbmZvJyxcbiAgICB0aXRsZTogJ+e8lui+keWZqCAvIOmhueebruS/oeaBrycsXG4gICAgZGVzY3JpcHRpb246ICfmiZPljbDlvZPliY0gQ3JlYXRvciDniYjmnKzjgIHpobnnm67ot6/lvoTjgIHmianlsZXoh6rouqvkv6Hmga8nLFxuICAgIHBhcmFtczoge30sXG4gICAgc2NoZW1hOiBub1BhcmFtcygpLFxuICAgIGFzeW5jIHJ1bigpIHtcbiAgICAgICAgcmV0dXJuIHtcbiAgICAgICAgICAgIGJ1aWxkOiBNQUlOX0JVSUxELFxuICAgICAgICAgICAgZWRpdG9yTmFtZTogRWRpdG9yLkFwcC5uYW1lLFxuICAgICAgICAgICAgZWRpdG9yVmVyc2lvbjogRWRpdG9yLkFwcC52ZXJzaW9uLFxuICAgICAgICAgICAgZWRpdG9yUGF0aDogRWRpdG9yLkFwcC5wYXRoLFxuICAgICAgICAgICAgcHJvamVjdFBhdGg6IEVkaXRvci5Qcm9qZWN0LnBhdGgsXG4gICAgICAgICAgICBleHRlbnNpb25OYW1lOiBwYWNrYWdlSlNPTi5uYW1lLFxuICAgICAgICAgICAgZXh0ZW5zaW9uVmVyc2lvbjogcGFja2FnZUpTT04udmVyc2lvbixcbiAgICAgICAgICAgIG5vZGVWZXJzaW9uOiBwcm9jZXNzLnZlcnNpb24sXG4gICAgICAgICAgICBwbGF0Zm9ybTogYCR7cHJvY2Vzcy5wbGF0Zm9ybX0gJHtwcm9jZXNzLmFyY2h9YCxcbiAgICAgICAgfTtcbiAgICB9LFxufTtcblxuY29uc3Qgc2NlbmVTdGF0dXM6IE9wZXJhdGlvbkRlZmluaXRpb24gPSB7XG4gICAgbmFtZTogJ3NjZW5lLnN0YXR1cycsXG4gICAgdGl0bGU6ICflvZPliY3lnLrmma/nirbmgIEnLFxuICAgIGRlc2NyaXB0aW9uOiAn5Zy65pmv5piv5ZCm5bCx57uqIC8g5piv5ZCm5pyJ5pyq5L+d5a2Y5pS55YqoIC8g5qC56IqC54K5IC8g6YCJ5Lit6IqC54K5JyxcbiAgICBwYXJhbXM6IHt9LFxuICAgIHNjaGVtYTogbm9QYXJhbXMoKSxcbiAgICBhc3luYyBydW4oKSB7XG4gICAgICAgIGNvbnN0IGlzUmVhZHkgPSBhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KFNDRU5FLCAncXVlcnktaXMtcmVhZHknKTtcbiAgICAgICAgY29uc3QgaXNEaXJ0eSA9IGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoU0NFTkUsICdxdWVyeS1kaXJ0eScpO1xuICAgICAgICBjb25zdCB0cmVlID0gYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChTQ0VORSwgJ3F1ZXJ5LW5vZGUtdHJlZScpO1xuICAgICAgICByZXR1cm4ge1xuICAgICAgICAgICAgaXNSZWFkeSxcbiAgICAgICAgICAgIGlzRGlydHksXG4gICAgICAgICAgICBzY2VuZU5hbWU6IGR1bXBWYWx1ZTxzdHJpbmc+KHRyZWU/Lm5hbWUsICco5pyq5ZG95ZCN5Zy65pmvKScpLFxuICAgICAgICAgICAgc2NlbmVVdWlkOiBkdW1wVmFsdWU8c3RyaW5nPih0cmVlPy51dWlkLCAnJyksXG4gICAgICAgICAgICBub2RlQ291bnQ6IE1hdGgubWF4KDAsIGNvdW50Tm9kZXModHJlZSkgLSAxKSxcbiAgICAgICAgICAgIHNlbGVjdGVkTm9kZXM6IGdldFNlbGVjdGVkTm9kZVV1aWRzKCksXG4gICAgICAgIH07XG4gICAgfSxcbn07XG5cbmNvbnN0IHNjZW5lVHJlZTogT3BlcmF0aW9uRGVmaW5pdGlvbiA9IHtcbiAgICBuYW1lOiAnc2NlbmUudHJlZScsXG4gICAgdGl0bGU6ICflnLrmma/oioLngrnmoJEnLFxuICAgIGRlc2NyaXB0aW9uOiAn6K+75Y+W5b2T5YmN5Zy65pmv55qE5a6M5pW06IqC54K55qCR77yI6IqC54K55ZCNIC8gdXVpZCAvIOe7hOS7tiAvIOWdkOagh++8iScsXG4gICAgcGFyYW1zOiB7fSxcbiAgICBzY2hlbWE6IG5vUGFyYW1zKCksXG4gICAgYXN5bmMgcnVuKCkge1xuICAgICAgICBjb25zdCB0cmVlID0gYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChTQ0VORSwgJ3F1ZXJ5LW5vZGUtdHJlZScpO1xuICAgICAgICByZXR1cm4ge1xuICAgICAgICAgICAgc2NlbmVOYW1lOiBkdW1wVmFsdWU8c3RyaW5nPih0cmVlPy5uYW1lLCAnKOacquWRveWQjeWcuuaZryknKSxcbiAgICAgICAgICAgIHNjZW5lVXVpZDogZHVtcFZhbHVlPHN0cmluZz4odHJlZT8udXVpZCwgJycpLFxuICAgICAgICAgICAgbm9kZUNvdW50OiBNYXRoLm1heCgwLCBjb3VudE5vZGVzKHRyZWUpIC0gMSksXG4gICAgICAgICAgICB0cmVlOiBmb3JtYXROb2RlVHJlZSh0cmVlKSxcbiAgICAgICAgfTtcbiAgICB9LFxufTtcblxuLyoqXG4gKiDmioogYnVpbHRpbiDnn63lkI0gLyBwcmVmYWIg5byV55So57uf5LiA6Kej5p6Q5oiQ5Y+v5a6e5L6L5YyW55qEIHByZWZhYiDotYTkuqfjgIJcbiAqIC0gYnVpbHRpbu+8mmRiOi8vaW50ZXJuYWwvZGVmYXVsdF9wcmVmYWIvPOefreWQjT4ucHJlZmFi77yM5Y2z57yW6L6R5Zmo44CM5Yib5bu644CN6I+c5Y2V5ZCM5qy+5YaF572u5qih5p2/XG4gKiAtIHByZWZhYu+8mmRiOi8vIHVybCDmiJYgdXVpZO+8jOS7u+aEjyBwcmVmYWIg6LWE5Lqn77yI5ZCr6aG555uu6Ieq5bex55qE6aKE5Yi25L2T77yJXG4gKiDkuKTogIXpg73kuLrnqbrov5Tlm54gbnVsbO+8iD0g5pmu6YCa56m66IqC54K55qih5byP77yJ44CCXG4gKi9cbmFzeW5jIGZ1bmN0aW9uIHJlc29sdmVQcmVmYWJBc3NldChidWlsdGluOiBzdHJpbmcsIHByZWZhYjogc3RyaW5nKTogUHJvbWlzZTx7IHV1aWQ6IHN0cmluZzsgdXJsOiBzdHJpbmc7IG5hbWU6IHN0cmluZyB9IHwgbnVsbD4ge1xuICAgIGlmIChidWlsdGluICYmIHByZWZhYikge1xuICAgICAgICB0aHJvdyBuZXcgRXJyb3IoJ2J1aWx0aW4g5LiOIHByZWZhYiDlj6rog73kuozpgInkuIAnKTtcbiAgICB9XG4gICAgbGV0IHRhcmdldCA9ICcnO1xuICAgIGlmIChidWlsdGluKSB7XG4gICAgICAgIGNvbnN0IHNob3J0ID0gYnVpbHRpbi50cmltKCkucmVwbGFjZSgvXFwucHJlZmFiJC9pLCAnJykucmVwbGFjZSgvXlxcLyt8XFwvKyQvZywgJycpO1xuICAgICAgICB0YXJnZXQgPSBgZGI6Ly9pbnRlcm5hbC9kZWZhdWx0X3ByZWZhYi8ke3Nob3J0fS5wcmVmYWJgO1xuICAgIH0gZWxzZSBpZiAocHJlZmFiKSB7XG4gICAgICAgIHRhcmdldCA9IHByZWZhYi50cmltKCk7XG4gICAgfSBlbHNlIHtcbiAgICAgICAgcmV0dXJuIG51bGw7XG4gICAgfVxuICAgIGxldCBpbmZvOiBhbnkgPSBudWxsO1xuICAgIHRyeSB7XG4gICAgICAgIGluZm8gPSBhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KEFTU0VUX0RCLCAncXVlcnktYXNzZXQtaW5mbycsIHRhcmdldCk7XG4gICAgfSBjYXRjaCAoZSkge1xuICAgICAgICBpbmZvID0gbnVsbDtcbiAgICB9XG4gICAgaWYgKCFpbmZvIHx8ICFpbmZvLnV1aWQpIHtcbiAgICAgICAgbGV0IGhpbnQgPSBidWlsdGluID8gJ++8m+WPr+eUqCBhc3NldF9saXN0KHBhdHRlcm49XCJkYjovL2ludGVybmFsL2RlZmF1bHRfcHJlZmFiLyoqLyoucHJlZmFiXCIpIOafpeeci+WFqOmDqOWGhee9ruaooeadvycgOiAnJztcbiAgICAgICAgaWYgKGJ1aWx0aW4pIHtcbiAgICAgICAgICAgIC8vIDMuOCDlhoXnva7mqKHmnb/nu53lpKflpJrmlbDlnKggdWkv44CBM2Qv44CBbGlnaHQvIOWtkOebruW9leS4i++8jOijuOefreWQjeWfuuacrOS4jeWtmOWcqO+8m+aOoua1i+WRveS4reaXtuebtOaOpee7meWHuuato+ehruWGmeazlVxuICAgICAgICAgICAgY29uc3Qgc2hvcnQgPSBidWlsdGluLnRyaW0oKS5yZXBsYWNlKC9edWlcXC8vaSwgJycpO1xuICAgICAgICAgICAgZm9yIChjb25zdCBkaXIgb2YgWyd1aScsICczZCcsICdsaWdodCddKSB7XG4gICAgICAgICAgICAgICAgdHJ5IHtcbiAgICAgICAgICAgICAgICAgICAgY29uc3QgYWx0ID0gYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChBU1NFVF9EQiwgJ3F1ZXJ5LWFzc2V0LWluZm8nLCBgZGI6Ly9pbnRlcm5hbC9kZWZhdWx0X3ByZWZhYi8ke2Rpcn0vJHtzaG9ydH0ucHJlZmFiYCk7XG4gICAgICAgICAgICAgICAgICAgIGlmIChhbHQgJiYgYWx0LnV1aWQpIHtcbiAgICAgICAgICAgICAgICAgICAgICAgIGhpbnQgPSBg77yb6K+l5qih5p2/5ZyoICR7ZGlyfS8g5a2Q55uu5b2V5LiL77yM5q2j56Gu5YaZ5rOV5pivIGJ1aWx0aW49XCIke2Rpcn0vJHtzaG9ydH1cImA7XG4gICAgICAgICAgICAgICAgICAgICAgICBicmVhaztcbiAgICAgICAgICAgICAgICAgICAgfVxuICAgICAgICAgICAgICAgIH0gY2F0Y2ggKGUpIHtcbiAgICAgICAgICAgICAgICAgICAgLy8g5o6i5rWL5aSx6LSl5LiN5b2x5ZON5Y6f5pys55qE5oql6ZSZXG4gICAgICAgICAgICAgICAgfVxuICAgICAgICAgICAgfVxuICAgICAgICB9XG4gICAgICAgIHRocm93IG5ldyBFcnJvcihg5om+5LiN5YiwIHByZWZhYiDotYTkuqc6ICR7dGFyZ2V0fSR7aGludH1gKTtcbiAgICB9XG4gICAgaWYgKGluZm8udHlwZSAmJiBpbmZvLnR5cGUgIT09ICdjYy5QcmVmYWInKSB7XG4gICAgICAgIHRocm93IG5ldyBFcnJvcihg55uu5qCH6LWE5Lqn5LiN5pivIHByZWZhYu+8iCR7aW5mby50eXBlfe+8iTogJHtpbmZvLnVybCB8fCB0YXJnZXR9YCk7XG4gICAgfVxuICAgIGNvbnN0IHVybDogc3RyaW5nID0gaW5mby51cmwgfHwgdGFyZ2V0O1xuICAgIHJldHVybiB7IHV1aWQ6IGluZm8udXVpZCwgdXJsLCBuYW1lOiBiYXNlbmFtZSh1cmwpLnJlcGxhY2UoL1xcLnByZWZhYiQvaSwgJycpIH07XG59XG5cbmNvbnN0IG5vZGVDcmVhdGU6IE9wZXJhdGlvbkRlZmluaXRpb24gPSB7XG4gICAgbmFtZTogJ25vZGUuY3JlYXRlJyxcbiAgICB0aXRsZTogJ+WIm+W7uuiKgueCuScsXG4gICAgZGVzY3JpcHRpb246ICfpgJrov4cgc2NlbmUvY3JlYXRlLW5vZGUg5Yib5bu66IqC54K577yM6LWw57yW6L6R5ZmoIHVuZG8g5L2T57O744CC5LiJ56eN55So5rOV77yaMSkg6buY6K6k5bu656m66IqC54K577yI57yW6L6R5Zmo6Ieq5Yqo6ZmE5YqgIGNjLlVJVHJhbnNmb3Jt77yM5Yu/6YeN5aSNIGFkZENvbXBvbmVudO+8ie+8mzIpIGJ1aWx0aW495YaF572u5qih5p2/55+t5ZCN77yM5pig5bCE5YiwIGRiOi8vaW50ZXJuYWwvZGVmYXVsdF9wcmVmYWIvPOefreWQjT4ucHJlZmFi77yM5LiA5q2l5a6e5L6L5YyW5a6M5pW05qih5p2/77yI5ZCr5a2Q6IqC54K55LiO6buY6K6k6LWE5rqQ5byV55So77yJ77yb5bi455So5qih5p2/6YO95bim5a2Q55uu5b2V5YmN57yA4oCU4oCUVUkg55SoIHVpL0J1dHRvbuOAgXVpL0xhYmVs44CBdWkvU3ByaXRl44CBdWkvQ2FudmFz44CBdWkvTGF5b3V044CBdWkvU2Nyb2xsVmlldyDnrYnvvIjopoHmsYLlnLrmma/lt7LmnIkgQ2FudmFz77yJ77yMM0Qg55SoIDNkL0N1YmXjgIEzZC9TcGhlcmXvvIznga/lhYnnlKggbGlnaHQvUG9pbnQgTGlnaHTvvJvoo7jnn63lkI0gQnV0dG9u44CBTGFiZWzjgIFTcHJpdGUg5LiN5a2Y5Zyo77yM5Lya5oql44CM5om+5LiN5YiwIHByZWZhYiDotYTkuqfjgI3vvJvlhajph4/liJfooajnlKggYXNzZXRfbGlzdChwYXR0ZXJuPVwiZGI6Ly9pbnRlcm5hbC9kZWZhdWx0X3ByZWZhYi8qKi8qLnByZWZhYlwiKSDmn6Xor6LvvJszKSBwcmVmYWI95Lu75oSP6aKE5Yi25L2T77yIZGI6Ly8gdXJsIOaIliB1dWlk77yJ77yM5oqK5bey5pyJIHByZWZhYiDlrp7kvovljJbov5vlnLrmma/jgILms6jmhI/vvJpwYXJlbnQg5b+F6aG75piv55yf5a6e6IqC54K5IHV1aWTvvIjkuI3op6PmnpDot6/lvoTvvInvvIzlvJXnlKjml6DmlYjml7boioLngrnkvJrooqvpnZnpu5jlu7rliLDlnLrmma/moLnvvIjkuI3miqXplJnvvInvvIzmibnph4/mkK3lu7rlkI7lu7rorq7lrqHorqHlnLrmma/moLnmmK/lkKblh7rnjrDlraTlhL/oioLngrnjgILmqKHmnb/mqKHlvI/ov5Tlm57lgLzlkKsgbm9kZXM6W3tuYW1lLHV1aWQscGFyZW50LGNvbXBvbmVudHN9XSDnu5PmnoTljJblrZDmoJHvvIjniLblnKjliY3jgIFjb21wb25lbnRzIOaYr+exu+Wei+WQje+8ie+8jGJhdGNoLnJ1biDph4znlKggXCIkTi5ub2Rlc1tpXS51dWlkXCIg5byV55So5a2Q6IqC54K577yM5peg6ZyA6Kej5p6QIHN1YnRyZWUg5paH5pysJyxcbiAgICBwYXJhbXM6IHtcbiAgICAgICAgbmFtZTogJ+iKgueCueWQje+8jOe8uuecgeaXtuepuuiKgueCueeUqCBNQ1BfTm9kZeOAgeaooeadv+aooeW8j+eUqOaooeadv+WQje+8iOW5tuaMieeItuiKgueCueeUn+aIkOS4jemHjeWQjeWQjeWtl++8iScsXG4gICAgICAgIHBhcmVudDogJ+eItuiKgueCuSB1dWlk77yI5LiN5pSv5oyB6Lev5b6E77yM5peg5pWI5pe26Z2Z6buY5bu65Yiw5Zy65pmv5qC577yJ77yb55WZ56m65YiZ5bu65Zyo5Zy65pmv5qC55LiL77yb5aGrIEBzZWxlY3Rpb24g5YiZ5bu65Zyo5b2T5YmN6YCJ5Lit6IqC54K55LiLJyxcbiAgICAgICAgYnVpbHRpbjogJ+WGhee9ruaooeadv+efreWQje+8jOaYoOWwhOWIsCBkYjovL2ludGVybmFsL2RlZmF1bHRfcHJlZmFiLzxidWlsdGluPi5wcmVmYWLvvJvluLjnlKjmqKHmnb/pg73luKblrZDnm67lvZXliY3nvIDvvJp1aS9CdXR0b27jgIF1aS9MYWJlbOOAgXVpL1Nwcml0ZeOAgXVpL0NhbnZhc+OAgXVpL0xheW91dOOAgXVpL1Njcm9sbFZpZXfjgIEzZC9DdWJl44CBM2QvU3BoZXJl44CBbGlnaHQvUG9pbnQgTGlnaHTvvJvoo7jnn63lkI0gQnV0dG9u44CBTGFiZWzjgIFTcHJpdGUg5LiN5a2Y5Zyo77yI6aG75YaZIHVpL0J1dHRvbiDnrYnvvInvvJvkuI4gcHJlZmFiIOS6jOmAieS4gO+8m+WFqOmbhueUqCBhc3NldF9saXN0KHBhdHRlcm49XCJkYjovL2ludGVybmFsL2RlZmF1bHRfcHJlZmFiLyoqLyoucHJlZmFiXCIpIOafpScsXG4gICAgICAgIHByZWZhYjogJ+S7u+aEjyBwcmVmYWIg6LWE5Lqn77yIZGI6Ly8gdXJsIOaIliB1dWlk77yJ77yM5a6e5L6L5YyW6L+b5Zy65pmv77yM5LiOIGJ1aWx0aW4g5LqM6YCJ5LiAJyxcbiAgICB9LFxuICAgIHNjaGVtYToge1xuICAgICAgICB0eXBlOiAnb2JqZWN0JyxcbiAgICAgICAgcHJvcGVydGllczoge1xuICAgICAgICAgICAgbmFtZTogeyB0eXBlOiAnc3RyaW5nJywgZGVzY3JpcHRpb246ICfoioLngrnlkI0nIH0sXG4gICAgICAgICAgICBwYXJlbnQ6IHtcbiAgICAgICAgICAgICAgICB0eXBlOiAnc3RyaW5nJyxcbiAgICAgICAgICAgICAgICBkZXNjcmlwdGlvbjogJ+eItuiKgueCuSB1dWlk77yI5LiN5pSv5oyB6Lev5b6E77yM5peg5pWI5pe26Z2Z6buY5bu65Yiw5Zy65pmv5qC577yJ77yb55WZ56m65YiZ5bu65Zyo5Zy65pmv5qC55LiL77yb5aGrIEBzZWxlY3Rpb24g5YiZ5bu65Zyo5b2T5YmN6YCJ5Lit6IqC54K55LiLJyxcbiAgICAgICAgICAgIH0sXG4gICAgICAgICAgICBidWlsdGluOiB7XG4gICAgICAgICAgICAgICAgdHlwZTogJ3N0cmluZycsXG4gICAgICAgICAgICAgICAgZGVzY3JpcHRpb246ICflhoXnva7mqKHmnb/nn63lkI3vvIzmmKDlsITliLAgZGI6Ly9pbnRlcm5hbC9kZWZhdWx0X3ByZWZhYi88YnVpbHRpbj4ucHJlZmFi77yM5bi455So5qih5p2/6YO95bim5a2Q55uu5b2V5YmN57yA77yadWkvQnV0dG9u44CBdWkvTGFiZWzjgIF1aS9TcHJpdGXjgIF1aS9DYW52YXPjgIF1aS9MYXlvdXTjgIEzZC9DdWJl44CBbGlnaHQvUG9pbnQgTGlnaHTvvJvoo7jnn63lkI0gQnV0dG9u44CBTGFiZWzjgIFTcHJpdGUg5LiN5a2Y5Zyo77yI6aG75YaZIHVpL0J1dHRvbiDnrYnvvInvvJvkuI4gcHJlZmFiIOS6jOmAieS4gCcsXG4gICAgICAgICAgICB9LFxuICAgICAgICAgICAgcHJlZmFiOiB7XG4gICAgICAgICAgICAgICAgdHlwZTogJ3N0cmluZycsXG4gICAgICAgICAgICAgICAgZGVzY3JpcHRpb246ICfku7vmhI8gcHJlZmFiIOi1hOS6p++8iGRiOi8vIHVybCDmiJYgdXVpZO+8ie+8jOWunuS+i+WMlui/m+WcuuaZr++8jOS4jiBidWlsdGluIOS6jOmAieS4gCcsXG4gICAgICAgICAgICB9LFxuICAgICAgICB9LFxuICAgICAgICBhZGRpdGlvbmFsUHJvcGVydGllczogZmFsc2UsXG4gICAgfSxcbiAgICBhc3luYyBydW4ocGFyYW1zKSB7XG4gICAgICAgIGNvbnN0IGJ1aWx0aW4gPSBwaWNrU3RyaW5nKHBhcmFtcywgJ2J1aWx0aW4nLCAnJykudHJpbSgpO1xuICAgICAgICBjb25zdCBwcmVmYWIgPSBwaWNrU3RyaW5nKHBhcmFtcywgJ3ByZWZhYicsICcnKS50cmltKCk7XG4gICAgICAgIGNvbnN0IHJhd1BhcmVudCA9IHBpY2tTdHJpbmcocGFyYW1zLCAncGFyZW50JywgJycpLnRyaW0oKTtcbiAgICAgICAgbGV0IHBhcmVudCA9ICcnO1xuICAgICAgICBsZXQgcGFyZW50U291cmNlID0gJ3NjZW5lLXJvb3QnO1xuXG4gICAgICAgIGlmIChyYXdQYXJlbnQgPT09ICdAc2VsZWN0aW9uJykge1xuICAgICAgICAgICAgY29uc3Qgc2VsZWN0ZWQgPSBnZXRTZWxlY3RlZE5vZGVVdWlkcygpO1xuICAgICAgICAgICAgaWYgKCFzZWxlY3RlZC5sZW5ndGgpIHtcbiAgICAgICAgICAgICAgICB0aHJvdyBuZXcgRXJyb3IoJ3BhcmVudCDmjIflrprkuLogQHNlbGVjdGlvbu+8jOS9huW9k+WJjeayoeaciemAieS4reS7u+S9leiKgueCuScpO1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgcGFyZW50ID0gc2VsZWN0ZWRbMF07XG4gICAgICAgICAgICBwYXJlbnRTb3VyY2UgPSAnc2VsZWN0aW9uJztcbiAgICAgICAgfSBlbHNlIGlmIChyYXdQYXJlbnQpIHtcbiAgICAgICAgICAgIHBhcmVudCA9IHJhd1BhcmVudDtcbiAgICAgICAgICAgIHBhcmVudFNvdXJjZSA9ICdwYXJhbXMnO1xuICAgICAgICB9XG5cbiAgICAgICAgY29uc3QgdGVtcGxhdGUgPSBhd2FpdCByZXNvbHZlUHJlZmFiQXNzZXQoYnVpbHRpbiwgcHJlZmFiKTtcblxuICAgICAgICBjb25zdCByYXdOYW1lID0gcGlja1N0cmluZyhwYXJhbXMsICduYW1lJywgJycpO1xuICAgICAgICBsZXQgbmFtZSA9IHJhd05hbWUgfHwgKHRlbXBsYXRlID8gdGVtcGxhdGUubmFtZSA6ICcnKSB8fCAnTUNQX05vZGUnO1xuICAgICAgICAvLyDkuI7nvJbovpHlmajoj5zljZXkuIDoh7TvvJrmqKHmnb/mqKHlvI/kuIvmjInniLboioLngrnnlJ/miJDkuI3ph43lkI3nmoTlkI3lrZdcbiAgICAgICAgaWYgKHRlbXBsYXRlICYmICFyYXdOYW1lICYmIHBhcmVudCkge1xuICAgICAgICAgICAgdHJ5IHtcbiAgICAgICAgICAgICAgICBjb25zdCBhdmFpbGFibGUgPSBhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KFNDRU5FLCAnZ2VuZXJhdGUtYXZhaWxhYmxlLW5hbWUnLCBuYW1lLCBwYXJlbnQpO1xuICAgICAgICAgICAgICAgIGlmICh0eXBlb2YgYXZhaWxhYmxlID09PSAnc3RyaW5nJyAmJiBhdmFpbGFibGUpIG5hbWUgPSBhdmFpbGFibGU7XG4gICAgICAgICAgICB9IGNhdGNoIChlKSB7XG4gICAgICAgICAgICAgICAgLy8g6K+l5raI5oGv5LiN5Y+v55So5pe25L+d5oyB5Y6f5ZCN77yM6YeN5ZCN5LiN5b2x5ZON5Yib5bu6XG4gICAgICAgICAgICB9XG4gICAgICAgIH1cblxuICAgICAgICBjb25zdCBvcHRpb25zOiBhbnkgPSB7IG5hbWUgfTtcbiAgICAgICAgaWYgKHBhcmVudCkgb3B0aW9ucy5wYXJlbnQgPSBwYXJlbnQ7XG4gICAgICAgIGlmICh0ZW1wbGF0ZSkge1xuICAgICAgICAgICAgb3B0aW9ucy5hc3NldFV1aWQgPSB0ZW1wbGF0ZS51dWlkO1xuICAgICAgICAgICAgb3B0aW9ucy5zbmFwc2hvdCA9IHRydWU7XG4gICAgICAgICAgICAvLyDkuI7nvJbovpHlmajoj5zljZXkuIDoh7TvvJpVSSDmqKHmnb/opoHmsYLlnLrmma/ph4zmnIkgQ2FudmFz77yIQ2FudmFzIOaooeadv+acrOi6q+mZpOWklu+8iVxuICAgICAgICAgICAgaWYgKGJ1aWx0aW4udG9Mb3dlckNhc2UoKS5zdGFydHNXaXRoKCd1aS8nKSAmJiB0ZW1wbGF0ZS5uYW1lLnRvTG93ZXJDYXNlKCkgIT09ICdjYW52YXMnKSB7XG4gICAgICAgICAgICAgICAgb3B0aW9ucy5jYW52YXNSZXF1aXJlZCA9IHRydWU7XG4gICAgICAgICAgICB9XG4gICAgICAgIH1cblxuICAgICAgICBsZXQgdXVpZCA9ICcnO1xuICAgICAgICB0cnkge1xuICAgICAgICAgICAgdXVpZCA9IGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoU0NFTkUsICdjcmVhdGUtbm9kZScsIG9wdGlvbnMpO1xuICAgICAgICB9IGNhdGNoIChlOiBhbnkpIHtcbiAgICAgICAgICAgIGNvbnN0IGhpbnQgPSBvcHRpb25zLmNhbnZhc1JlcXVpcmVkXG4gICAgICAgICAgICAgICAgPyAn77ybdWkvKiDmqKHmnb/opoHmsYLlnLrmma/lhYjmnIkgQ2FudmFz77yM5Y+v5YWIIG5vZGVfY3JlYXRlKGJ1aWx0aW49XCJDYW52YXNcIiknXG4gICAgICAgICAgICAgICAgOiAnJztcbiAgICAgICAgICAgIHRocm93IG5ldyBFcnJvcihgY3JlYXRlLW5vZGUg5aSx6LSlOiAke2U/Lm1lc3NhZ2UgfHwgZX0ke2hpbnR9YCk7XG4gICAgICAgIH1cblxuICAgICAgICAvLyDkuIDmrKEgcXVlcnktbm9kZS10cmVlIOWQjOaXtuWbnuivu+e7hOS7tuWIl+ihqO+8iOepuuiKgueCueaooeW8j+eahCBjYy5VSVRyYW5zZm9ybSDmj5DnpLrvvInkuI7mqKHmnb/lrZDmoJFcbiAgICAgICAgY29uc3QgdHJlZTogYW55ID0gYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChTQ0VORSwgJ3F1ZXJ5LW5vZGUtdHJlZScpO1xuICAgICAgICBjb25zdCBmb3VuZCA9IGZpbmROb2RlSW5UcmVlKHRyZWUsIHV1aWQpO1xuICAgICAgICBjb25zdCBjb21wcyA9IHJlYWROb2RlQ29tcG9uZW50cyhmb3VuZCk7XG4gICAgICAgIGNvbnN0IGhhc1VJVHJhbnNmb3JtID0gY29tcHMuc29tZSgoYzogYW55KSA9PiBjLnR5cGUgPT09ICdjYy5VSVRyYW5zZm9ybScpO1xuICAgICAgICBjb25zdCByZXN1bHQ6IGFueSA9IHsgdXVpZCwgbmFtZSwgcGFyZW50OiBwYXJlbnQgfHwgbnVsbCwgcGFyZW50U291cmNlLCBjb21wb25lbnRzOiBjb21wcywgaGFzVUlUcmFuc2Zvcm0gfTtcbiAgICAgICAgaWYgKHRlbXBsYXRlKSB7XG4gICAgICAgICAgICByZXN1bHQuc291cmNlID0gYnVpbHRpbiA/ICdidWlsdGluLXRlbXBsYXRlJyA6ICdwcmVmYWInO1xuICAgICAgICAgICAgcmVzdWx0LnRlbXBsYXRlID0gdGVtcGxhdGUudXJsO1xuICAgICAgICAgICAgcmVzdWx0LnRlbXBsYXRlVXVpZCA9IHRlbXBsYXRlLnV1aWQ7XG4gICAgICAgICAgICByZXN1bHQubm9kZUNvdW50ID0gY291bnROb2Rlcyhmb3VuZCk7XG4gICAgICAgICAgICByZXN1bHQuc3VidHJlZSA9IGZvcm1hdE5vZGVUcmVlKGZvdW5kKTtcbiAgICAgICAgICAgIC8vIOe7k+aehOWMluWtkOagke+8iOeItuWcqOWJje+8ie+8mmJhdGNoLnJ1biDph4znlKggXCIkTi5ub2Rlc1tpXS51dWlkXCIg55u05o6l5byV55So5a2Q6IqC54K577yM5LiN5b+F5q2j5YiZ6Kej5p6QIHN1YnRyZWUg5paH5pysXG4gICAgICAgICAgICByZXN1bHQubm9kZXMgPSBjb2xsZWN0Tm9kZXMoZm91bmQsIHBhcmVudCB8fCBudWxsKTtcbiAgICAgICAgfVxuICAgICAgICByZXR1cm4gcmVzdWx0O1xuICAgIH0sXG59O1xuXG5jb25zdCBub2RlRGVsZXRlOiBPcGVyYXRpb25EZWZpbml0aW9uID0ge1xuICAgIG5hbWU6ICdub2RlLmRlbGV0ZScsXG4gICAgdGl0bGU6ICfliKDpmaToioLngrknLFxuICAgIGRlc2NyaXB0aW9uOiAn6YCa6L+HIHNjZW5lL3JlbW92ZS1ub2RlIOWIoOmZpOaMh+WumuiKgueCueOAguWIoOmZpOWxgue6p+euoeeQhuWZqOS4reW9k+WJjemAieS4reeahOiKgueCuemhu+aYvuW8j+S8oCB1dWlkPVwiQHNlbGVjdGlvblwiJyxcbiAgICBwYXJhbXM6IHtcbiAgICAgICAgdXVpZDogJ+iKgueCuSB1dWlk77yI5aSa5Liq55So6YCX5Y+35YiG6ZqU77yJ77yM5oiWIEBzZWxlY3Rpb24g5Yig6Zmk5b2T5YmN6YCJ5Lit6IqC54K5JyxcbiAgICB9LFxuICAgIHNjaGVtYToge1xuICAgICAgICB0eXBlOiAnb2JqZWN0JyxcbiAgICAgICAgcHJvcGVydGllczoge1xuICAgICAgICAgICAgdXVpZDogeyB0eXBlOiAnc3RyaW5nJywgbWluTGVuZ3RoOiAxLCBkZXNjcmlwdGlvbjogJ+iKgueCuSB1dWlk77yI5aSa5Liq55So6YCX5Y+35YiG6ZqU77yJ77yM5oiWIEBzZWxlY3Rpb24g5Yig6Zmk5b2T5YmN6YCJ5Lit6IqC54K5JyB9LFxuICAgICAgICB9LFxuICAgICAgICByZXF1aXJlZDogWyd1dWlkJ10sXG4gICAgICAgIGFkZGl0aW9uYWxQcm9wZXJ0aWVzOiBmYWxzZSxcbiAgICB9LFxuICAgIGFzeW5jIHJ1bihwYXJhbXMpIHtcbiAgICAgICAgY29uc3QgcmF3ID0gcGlja1N0cmluZyhwYXJhbXMsICd1dWlkJywgJycpLnRyaW0oKTtcbiAgICAgICAgY29uc3Qgc291cmNlID0gcmF3ID09PSAnQHNlbGVjdGlvbicgPyAnc2VsZWN0aW9uJyA6ICdwYXJhbXMnO1xuICAgICAgICBjb25zdCBsaXN0ID0gc291cmNlID09PSAnc2VsZWN0aW9uJyA/IGdldFNlbGVjdGVkTm9kZVV1aWRzKCkgOiByYXcuc3BsaXQoJywnKS5tYXAoKGlkKSA9PiBpZC50cmltKCkpO1xuICAgICAgICBpZiAoIWxpc3QubGVuZ3RoKSB0aHJvdyBuZXcgRXJyb3IoJ3V1aWQg5oyH5a6a5Li6IEBzZWxlY3Rpb27vvIzkvYblvZPliY3msqHmnInpgInkuK3ku7vkvZXoioLngrknKTtcbiAgICAgICAgaWYgKGxpc3Quc29tZSgoaWQpID0+ICFpZCB8fCBpZCA9PT0gJ0BzZWxlY3Rpb24nKSkge1xuICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKCd1dWlkIOmhu+S4uumdnuepuuiKgueCuSB1dWlk44CB6YCX5Y+35YiG6ZqU55qEIHV1aWQg5YiX6KGo5oiW5Y2V54us55qEIEBzZWxlY3Rpb24nKTtcbiAgICAgICAgfVxuICAgICAgICBhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KFNDRU5FLCAncmVtb3ZlLW5vZGUnLCB7IHV1aWQ6IGxpc3QubGVuZ3RoID09PSAxID8gbGlzdFswXSA6IGxpc3QgfSk7XG4gICAgICAgIHJldHVybiB7IHJlbW92ZWQ6IGxpc3QsIHNvdXJjZSB9O1xuICAgIH0sXG59O1xuXG5hc3luYyBmdW5jdGlvbiBzdWJtaXRQcm9wZXJ0eShpdGVtOiB7IHV1aWQ6IHN0cmluZzsgcGF0aDogc3RyaW5nOyBkdW1wOiBhbnkgfSk6IFByb21pc2U8Ym9vbGVhbj4ge1xuICAgIGNvbnN0IGFjY2VwdGVkID0gYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChTQ0VORSwgJ3NldC1wcm9wZXJ0eScsIGl0ZW0pO1xuICAgIGlmIChhY2NlcHRlZCA9PT0gZmFsc2UpIHtcbiAgICAgICAgdGhyb3cgbmV3IEVycm9yKGDnvJbovpHlmajmi5Lnu53lhpnlhaXlsZ7mgKcgJHtpdGVtLnV1aWR9IC8gJHtpdGVtLnBhdGh9YCk7XG4gICAgfVxuICAgIHJldHVybiBhY2NlcHRlZCA9PT0gdHJ1ZTtcbn1cblxuLyoqIOayv+e8lui+keWZqOWklueahOW8leaTjumAmumBk+aguOWvueWunumZheWAvO+8m+ayoeacieehruiupOeahOWGmeWFpeS4jeW+l+W9k+aIkOaIkOWKn+OAgiAqL1xuYXN5bmMgZnVuY3Rpb24gdmVyaWZ5UHJvcGVydHlXcml0ZSh1dWlkOiBzdHJpbmcsIHBhdGg6IHN0cmluZywgdmFsdWU6IGFueSk6IFByb21pc2U8dm9pZD4ge1xuICAgIGNvbnN0IG1hdGNoID0gL14oPzpjb21wb25lbnRzfF9fY29tcHNfXylcXC4oXFxkKylcXC4oLispJC8uZXhlYyhwYXRoKTtcbiAgICBjb25zdCByZXBseSA9IGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoU0NFTkUsICdleGVjdXRlLXNjZW5lLXNjcmlwdCcsIHtcbiAgICAgICAgbmFtZTogcGFja2FnZUpTT04ubmFtZSxcbiAgICAgICAgbWV0aG9kOiAncmVhZENvbXBvbmVudFByb3BlcnR5JyxcbiAgICAgICAgYXJnczogW3V1aWQsIG1hdGNoID8gbWF0Y2hbMV0gOiAnbm9kZScsIG1hdGNoID8gbWF0Y2hbMl0gOiBwYXRoLCB2YWx1ZV0sXG4gICAgfSk7XG4gICAgaWYgKHJlcGx5Py5vayAhPT0gdHJ1ZSB8fCB0eXBlb2YgcmVwbHkubWF0Y2hlcyAhPT0gJ2Jvb2xlYW4nKSB7XG4gICAgICAgIHRocm93IG5ldyBFcnJvcihg5bey5o+Q5LqkICR7dXVpZH0gLyAke3BhdGh977yM5peg5rOV5Zue6K+756Gu6K6k77yaJHtyZXBseT8uZXJyb3IgfHwgJ+ivt+mHjei9veaJqeWxleS7peWKoOi9veacgOaWsOWcuuaZr+iEmuacrCd9YCk7XG4gICAgfVxuICAgIGlmICghcmVwbHkubWF0Y2hlcykgdGhyb3cgbmV3IEVycm9yKGDlt7Lmj5DkuqQgJHt1dWlkfSAvICR7cGF0aH3vvIzlnLrmma/lrp7pmYXlgLzkuI7lhpnlhaXlgLzkuI3kuIDoh7RgKTtcbn1cblxuY29uc3Qgbm9kZU1vdmU6IE9wZXJhdGlvbkRlZmluaXRpb24gPSB7XG4gICAgbmFtZTogJ25vZGUubW92ZScsXG4gICAgdGl0bGU6ICfnp7vliqjoioLngrnvvIjmtojmga/pgJrpgZPvvIknLFxuICAgIGRlc2NyaXB0aW9uOiAn6YCa6L+HIHNjZW5lL3NldC1wcm9wZXJ0eSDkv67mlLnoioLngrkgcG9zaXRpb27vvIjotbDnvJbovpHlmaggdW5kbyDkvZPns7vvvIknLFxuICAgIHBhcmFtczoge1xuICAgICAgICB1dWlkOiAn6IqC54K5IHV1aWTvvIznlZnnqbrliJnnlKjlvZPliY3pgInkuK3oioLngrknLFxuICAgICAgICB4OiAneCDlnZDmoIcnLFxuICAgICAgICB5OiAneSDlnZDmoIcnLFxuICAgICAgICB6OiAneiDlnZDmoIcnLFxuICAgIH0sXG4gICAgc2NoZW1hOiB7XG4gICAgICAgIHR5cGU6ICdvYmplY3QnLFxuICAgICAgICBwcm9wZXJ0aWVzOiB7XG4gICAgICAgICAgICB1dWlkOiB7IHR5cGU6ICdzdHJpbmcnLCBkZXNjcmlwdGlvbjogJ+iKgueCuSB1dWlk77yM55WZ56m65YiZ55So5b2T5YmN6YCJ5Lit6IqC54K5JyB9LFxuICAgICAgICAgICAgeDogeyB0eXBlOiAnbnVtYmVyJywgZGVzY3JpcHRpb246ICd4IOWdkOaghycgfSxcbiAgICAgICAgICAgIHk6IHsgdHlwZTogJ251bWJlcicsIGRlc2NyaXB0aW9uOiAneSDlnZDmoIcnIH0sXG4gICAgICAgICAgICB6OiB7IHR5cGU6ICdudW1iZXInLCBkZXNjcmlwdGlvbjogJ3og5Z2Q5qCHJyB9LFxuICAgICAgICB9LFxuICAgICAgICBhZGRpdGlvbmFsUHJvcGVydGllczogZmFsc2UsXG4gICAgfSxcbiAgICBhc3luYyBydW4ocGFyYW1zKSB7XG4gICAgICAgIGxldCB1dWlkID0gcGlja1N0cmluZyhwYXJhbXMsICd1dWlkJywgJycpO1xuICAgICAgICBsZXQgc291cmNlID0gJ3BhcmFtcyc7XG4gICAgICAgIGlmICghdXVpZCkge1xuICAgICAgICAgICAgY29uc3Qgc2VsZWN0ZWQgPSBnZXRTZWxlY3RlZE5vZGVVdWlkcygpO1xuICAgICAgICAgICAgdXVpZCA9IHNlbGVjdGVkWzBdIHx8ICcnO1xuICAgICAgICAgICAgc291cmNlID0gJ3NlbGVjdGlvbic7XG4gICAgICAgIH1cbiAgICAgICAgaWYgKCF1dWlkKSB7XG4gICAgICAgICAgICB0aHJvdyBuZXcgRXJyb3IoJ+ayoeacieaMh+WumuiKgueCue+8jOS5n+ayoeaciemAieS4reS7u+S9leiKgueCuScpO1xuICAgICAgICB9XG4gICAgICAgIGNvbnN0IHBvc2l0aW9uID0ge1xuICAgICAgICAgICAgeDogcGlja051bWJlcihwYXJhbXMsICd4JywgMCksXG4gICAgICAgICAgICB5OiBwaWNrTnVtYmVyKHBhcmFtcywgJ3knLCAwKSxcbiAgICAgICAgICAgIHo6IHBpY2tOdW1iZXIocGFyYW1zLCAneicsIDApLFxuICAgICAgICB9O1xuICAgICAgICBjb25zdCBhY2NlcHRlZCA9IGF3YWl0IHN1Ym1pdFByb3BlcnR5KHsgdXVpZCwgcGF0aDogJ3Bvc2l0aW9uJywgZHVtcDogeyB2YWx1ZTogcG9zaXRpb24gfSB9KTtcbiAgICAgICAgaWYgKCFhY2NlcHRlZCkgYXdhaXQgdmVyaWZ5UHJvcGVydHlXcml0ZSh1dWlkLCAncG9zaXRpb24nLCBwb3NpdGlvbik7XG4gICAgICAgIHJldHVybiB7IHV1aWQsIHNvdXJjZSwgcGF0aDogJ3Bvc2l0aW9uJywgcG9zaXRpb24sIGFwcGxpZWQ6IHRydWUgfTtcbiAgICB9LFxufTtcblxuY29uc3Qgbm9kZU1vdmVFbmdpbmU6IE9wZXJhdGlvbkRlZmluaXRpb24gPSB7XG4gICAgbmFtZTogJ25vZGUubW92ZS5lbmdpbmUnLFxuICAgIHRpdGxlOiAn56e75Yqo6IqC54K577yI5byV5pOO6YCa6YGT77yJJyxcbiAgICBkZXNjcmlwdGlvbjogJ+mAmui/h+WcuuaZr+iEmuacrOebtOaOpeiwg+eUqOW8leaTjiBBUEkg6K6+572uIHBvc2l0aW9u77yI5LiN6L+bIHVuZG8g5L2T57O777yJJyxcbiAgICBwYXJhbXM6IHtcbiAgICAgICAgdXVpZDogJ+iKgueCuSB1dWlk77yM55WZ56m65YiZ55So5b2T5YmN6YCJ5Lit6IqC54K5JyxcbiAgICAgICAgeDogJ3gg5Z2Q5qCHJyxcbiAgICAgICAgeTogJ3kg5Z2Q5qCHJyxcbiAgICAgICAgejogJ3og5Z2Q5qCHJyxcbiAgICB9LFxuICAgIHNjaGVtYToge1xuICAgICAgICB0eXBlOiAnb2JqZWN0JyxcbiAgICAgICAgcHJvcGVydGllczoge1xuICAgICAgICAgICAgdXVpZDogeyB0eXBlOiAnc3RyaW5nJywgZGVzY3JpcHRpb246ICfoioLngrkgdXVpZO+8jOeVmeepuuWImeeUqOW9k+WJjemAieS4reiKgueCuScgfSxcbiAgICAgICAgICAgIHg6IHsgdHlwZTogJ251bWJlcicsIGRlc2NyaXB0aW9uOiAneCDlnZDmoIcnIH0sXG4gICAgICAgICAgICB5OiB7IHR5cGU6ICdudW1iZXInLCBkZXNjcmlwdGlvbjogJ3kg5Z2Q5qCHJyB9LFxuICAgICAgICAgICAgejogeyB0eXBlOiAnbnVtYmVyJywgZGVzY3JpcHRpb246ICd6IOWdkOaghycgfSxcbiAgICAgICAgfSxcbiAgICAgICAgYWRkaXRpb25hbFByb3BlcnRpZXM6IGZhbHNlLFxuICAgIH0sXG4gICAgYXN5bmMgcnVuKHBhcmFtcykge1xuICAgICAgICBsZXQgdXVpZCA9IHBpY2tTdHJpbmcocGFyYW1zLCAndXVpZCcsICcnKTtcbiAgICAgICAgbGV0IHNvdXJjZSA9ICdwYXJhbXMnO1xuICAgICAgICBpZiAoIXV1aWQpIHtcbiAgICAgICAgICAgIGNvbnN0IHNlbGVjdGVkID0gZ2V0U2VsZWN0ZWROb2RlVXVpZHMoKTtcbiAgICAgICAgICAgIHV1aWQgPSBzZWxlY3RlZFswXSB8fCAnJztcbiAgICAgICAgICAgIHNvdXJjZSA9ICdzZWxlY3Rpb24nO1xuICAgICAgICB9XG4gICAgICAgIGlmICghdXVpZCkge1xuICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKCfmsqHmnInmjIflrproioLngrnvvIzkuZ/msqHmnInpgInkuK3ku7vkvZXoioLngrknKTtcbiAgICAgICAgfVxuICAgICAgICBjb25zdCBwb3NpdGlvbiA9IHtcbiAgICAgICAgICAgIHg6IHBpY2tOdW1iZXIocGFyYW1zLCAneCcsIDApLFxuICAgICAgICAgICAgeTogcGlja051bWJlcihwYXJhbXMsICd5JywgMCksXG4gICAgICAgICAgICB6OiBwaWNrTnVtYmVyKHBhcmFtcywgJ3onLCAwKSxcbiAgICAgICAgfTtcbiAgICAgICAgY29uc3QgcmVzdWx0ID0gYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChTQ0VORSwgJ2V4ZWN1dGUtc2NlbmUtc2NyaXB0Jywge1xuICAgICAgICAgICAgbmFtZTogcGFja2FnZUpTT04ubmFtZSxcbiAgICAgICAgICAgIG1ldGhvZDogJ21vdmVOb2RlJyxcbiAgICAgICAgICAgIGFyZ3M6IFt1dWlkLCBwb3NpdGlvbl0sXG4gICAgICAgIH0pO1xuICAgICAgICByZXR1cm4geyB1dWlkLCBzb3VyY2UsIHBvc2l0aW9uLCBzY3JpcHRSZXN1bHQ6IHJlc3VsdCB9O1xuICAgIH0sXG59O1xuXG5jb25zdCBub2RlU2V0UHJvcGVydHk6IE9wZXJhdGlvbkRlZmluaXRpb24gPSB7XG4gICAgbmFtZTogJ25vZGUuc2V0UHJvcGVydHknLFxuICAgIHRpdGxlOiAn6K6+572u5bGe5oCn77yI5raI5oGv6YCa6YGT77yJJyxcbiAgICBkZXNjcmlwdGlvbjpcbiAgICAgICAgJ+mAmui/hyBzY2VuZS9zZXQtcHJvcGVydHkg6K6+572u6IqC54K55oiW57uE5Lu25bGe5oCn77yI6LWw57yW6L6R5ZmoIHVuZG8g5L2T57O777yJ44CCJyArXG4gICAgICAgICd1dWlkIOW/hemhu+aYr+W9k+WJjeWcuuaZr+S4reeahOiKgueCuSB1dWlk44CC57uE5Lu2IGNvbnRlbnRTaXplIOS8muWcqOWGmeWFpeWQjuWbnuivu++8jOWunumZheWwuuWvuOS4jeS4gOiHtOaXtui/lOWbnumUmeivr+OAgicgK1xuICAgICAgICAncGF0aCDlhpnms5XvvJroioLngrnlsZ7mgKfnm7TmjqXlhpnlkI3lrZfvvIhwb3NpdGlvbiAvIG5hbWUgLyBhY3RpdmXvvInvvJvnu4Tku7blsZ7mgKflhpkgY29tcG9uZW50cy4857Si5byVPi485bGe5oCnPu+8jCcgK1xuICAgICAgICAn57Si5byV55SoIG5vZGVfbGlzdF9jb21wb25lbnRzIOafpe+8iOWmgiBjb21wb25lbnRzLjAuc3RyaW5n44CBY29tcG9uZW50cy4yLmNvbnRlbnRTaXpl77yJ44CCJyArXG4gICAgICAgICd2YWx1ZSDmmK/nuq8gSlNPTu+8m+e7k+aehOWMluWAvO+8iHt4LHksen0ve3dpZHRoLGhlaWdodH0ve3IsZyxiLGF977yJ5Lya6Ieq5Yqo6K+G5Yir5oiQIGNjLlZlYzMvY2MuU2l6ZS9jYy5Db2xvcuOAgicgK1xuICAgICAgICAn5byV55So57G75Z6L5bGe5oCn77yIQHByb3BlcnR5KExhYmVsKSDkuYvnsbvvvInkvKAgdHlwZT1jYy5MYWJlbOOAgXZhbHVlPXtcInV1aWRcIjpcIuebruagh+e7hOS7tuaIluiKgueCuXV1aWRcIn3vvJsnICtcbiAgICAgICAgJ+W8leeUqOe7keWumuS8mOWFiOeUqCBub2RlX2JpbmRfcHJvcGVydHnvvIjoh6rliqjlrprkvY3nu4Tku7Yv6Kej5p6Q55uu5qCHL+aJuemHjy/lm57or7vpqozor4HvvInjgIInLFxuICAgIHBhcmFtczoge1xuICAgICAgICB1dWlkOiAn6IqC54K5IHV1aWTvvIjkuI3mlK/mjIHot6/lvoTvvInvvIznlZnnqbrliJnnlKjlvZPliY3pgInkuK3oioLngrknLFxuICAgICAgICBwYXRoOiAn5bGe5oCn6Lev5b6E77yM5aaCIHBvc2l0aW9u44CBY29tcG9uZW50cy4wLnN0cmluZycsXG4gICAgICAgIHZhbHVlOiAn5bGe5oCn5YC877yI57qvIEpTT07vvIknLFxuICAgICAgICB0eXBlOiAn5Y+v6YCJ44CCZHVtcCDnsbvlnovlkI3vvIhjYy5WZWMzL2NjLlNpemUvY2MuQ29sb3IvY2MuTGFiZWwvY2MuTm9kZeKApu+8ie+8jOS4jeS8oOaXtuaMiSB2YWx1ZSDlvaLnirboh6rliqjor4bliKsnLFxuICAgICAgICBkdW1wOiAn5Y+v6YCJ44CC5a6M5pW0IGR1bXAg5a+56LGh77yb5Lyg5YWl5ZCO5b+955WlIHZhbHVlL3R5cGXvvIznlKjkuo7lhZzlupXnibnmrormoLzlvI8nLFxuICAgIH0sXG4gICAgc2NoZW1hOiB7XG4gICAgICAgIHR5cGU6ICdvYmplY3QnLFxuICAgICAgICBwcm9wZXJ0aWVzOiB7XG4gICAgICAgICAgICB1dWlkOiB7IHR5cGU6ICdzdHJpbmcnLCBkZXNjcmlwdGlvbjogJ+iKgueCuSB1dWlk77yI5LiN5pSv5oyB6Lev5b6E77yJ77yM55WZ56m65YiZ55So5b2T5YmN6YCJ5Lit6IqC54K5JyB9LFxuICAgICAgICAgICAgcGF0aDogeyB0eXBlOiAnc3RyaW5nJywgZGVzY3JpcHRpb246ICflsZ7mgKfot6/lvoTvvIzlpoIgcG9zaXRpb27jgIFjb21wb25lbnRzLjAuc3RyaW5nJyB9LFxuICAgICAgICAgICAgdmFsdWU6IHsgZGVzY3JpcHRpb246ICflsZ7mgKflgLwnIH0sXG4gICAgICAgICAgICB0eXBlOiB7IHR5cGU6ICdzdHJpbmcnLCBkZXNjcmlwdGlvbjogJ2R1bXAg57G75Z6L5ZCN77yI5Y+v6YCJ77yJJyB9LFxuICAgICAgICAgICAgZHVtcDogeyB0eXBlOiAnb2JqZWN0JywgZGVzY3JpcHRpb246ICflrozmlbQgZHVtcCDlr7nosaHvvIjlj6/pgInvvIzlhZzlupXnlKjvvIknIH0sXG4gICAgICAgIH0sXG4gICAgICAgIHJlcXVpcmVkOiBbJ3BhdGgnXSxcbiAgICAgICAgYWRkaXRpb25hbFByb3BlcnRpZXM6IGZhbHNlLFxuICAgIH0sXG4gICAgYXN5bmMgcnVuKHBhcmFtcykge1xuICAgICAgICBsZXQgdXVpZCA9IHBpY2tTdHJpbmcocGFyYW1zLCAndXVpZCcsICcnKTtcbiAgICAgICAgbGV0IHNvdXJjZSA9ICdwYXJhbXMnO1xuICAgICAgICBpZiAoIXV1aWQpIHtcbiAgICAgICAgICAgIGNvbnN0IHNlbGVjdGVkID0gZ2V0U2VsZWN0ZWROb2RlVXVpZHMoKTtcbiAgICAgICAgICAgIHV1aWQgPSBzZWxlY3RlZFswXSB8fCAnJztcbiAgICAgICAgICAgIHNvdXJjZSA9ICdzZWxlY3Rpb24nO1xuICAgICAgICB9XG4gICAgICAgIGlmICghdXVpZCkge1xuICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKCfmsqHmnInmjIflrproioLngrnvvIzkuZ/msqHmnInpgInkuK3ku7vkvZXoioLngrknKTtcbiAgICAgICAgfVxuICAgICAgICBjb25zdCBwYXRoID0gcGlja1N0cmluZyhwYXJhbXMsICdwYXRoJywgJycpLnRyaW0oKTtcbiAgICAgICAgaWYgKCFwYXRoKSB7XG4gICAgICAgICAgICB0aHJvdyBuZXcgRXJyb3IoJ+W/hemhu+aMh+WumiBwYXRo77yM5aaCIHBvc2l0aW9uIOaIliBjb21wb25lbnRzLjAuc3RyaW5nJyk7XG4gICAgICAgIH1cblxuICAgICAgICBsZXQgZHVtcDogYW55O1xuICAgICAgICBpZiAocGFyYW1zPy5kdW1wICYmIHR5cGVvZiBwYXJhbXMuZHVtcCA9PT0gJ29iamVjdCcpIHtcbiAgICAgICAgICAgIGR1bXAgPSBwYXJhbXMuZHVtcDtcbiAgICAgICAgfSBlbHNlIHtcbiAgICAgICAgICAgIGNvbnN0IGV4cGxpY2l0VHlwZSA9IHBpY2tTdHJpbmcocGFyYW1zLCAndHlwZScsICcnKS50cmltKCk7XG4gICAgICAgICAgICBjb25zdCB2YWx1ZSA9IHBhcmFtcz8udmFsdWU7XG4gICAgICAgICAgICBjb25zdCB0eXBlID0gZXhwbGljaXRUeXBlIHx8IGd1ZXNzRHVtcFR5cGUodmFsdWUpO1xuICAgICAgICAgICAgZHVtcCA9IHR5cGUgPyB7IHR5cGUsIHZhbHVlIH0gOiB7IHZhbHVlIH07XG4gICAgICAgIH1cblxuICAgICAgICBpZiAoIU9iamVjdC5wcm90b3R5cGUuaGFzT3duUHJvcGVydHkuY2FsbChkdW1wLCAndmFsdWUnKSB8fCBkdW1wLnZhbHVlID09PSB1bmRlZmluZWQpIHtcbiAgICAgICAgICAgIHRocm93IG5ldyBFcnJvcign5b+F6aG75oyH5a6aIHZhbHVlIOaIluWQqyB2YWx1ZSDnmoQgZHVtcCcpO1xuICAgICAgICB9XG4gICAgICAgIGNvbnN0IHRyZWUgPSBhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KFNDRU5FLCAncXVlcnktbm9kZS10cmVlJyk7XG4gICAgICAgIGlmICghZmluZE5vZGVJblRyZWUodHJlZSwgdXVpZCkpIHRocm93IG5ldyBFcnJvcihg5Zyo5b2T5YmN5Zy65pmv5Lit5om+5LiN5Yiw6IqC54K5IHV1aWTvvJoke3V1aWR9YCk7XG4gICAgICAgIGNvbnN0IGFjY2VwdGVkID0gYXdhaXQgc3VibWl0UHJvcGVydHkoeyB1dWlkLCBwYXRoLCBkdW1wIH0pO1xuICAgICAgICBjb25zdCB2ZXJpZnkgPSAhYWNjZXB0ZWQgfHwgL14oPzpjb21wb25lbnRzfF9fY29tcHNfXylcXC5cXGQrXFwuY29udGVudFNpemUoPzpcXC58JCkvLnRlc3QocGF0aCk7XG4gICAgICAgIGlmICh2ZXJpZnkpIGF3YWl0IHZlcmlmeVByb3BlcnR5V3JpdGUodXVpZCwgcGF0aCwgZHVtcC52YWx1ZSk7XG4gICAgICAgIHJldHVybiB7IHV1aWQsIHNvdXJjZSwgcGF0aCwgZHVtcCwgYXBwbGllZDogdHJ1ZSwgdmVyaWZpZWQ6IHZlcmlmeSB9O1xuICAgIH0sXG59O1xuXG4vKiog5oyJIHZhbHVlIOeahOW9oueKtueMnOa1iyBkdW1wIOexu+Wei++8iOWPquiupOacgOWFuOWei+eahOS4ieenje+8jOivhuWIq+S4jeS6huWwsei/lOWbnuepuui1sOijuCB7dmFsdWV977yJICovXG5mdW5jdGlvbiBndWVzc0R1bXBUeXBlKHZhbHVlOiBhbnkpOiBzdHJpbmcge1xuICAgIGlmICghdmFsdWUgfHwgdHlwZW9mIHZhbHVlICE9PSAnb2JqZWN0JyB8fCBBcnJheS5pc0FycmF5KHZhbHVlKSkgcmV0dXJuICcnO1xuICAgIGNvbnN0IGtleXMgPSBPYmplY3Qua2V5cyh2YWx1ZSkuc29ydCgpO1xuICAgIGNvbnN0IGFsbE51bWJlciA9IGtleXMubGVuZ3RoID4gMCAmJiBrZXlzLmV2ZXJ5KChrZXkpID0+IHR5cGVvZiAodmFsdWUgYXMgYW55KVtrZXldID09PSAnbnVtYmVyJyk7XG4gICAgaWYgKCFhbGxOdW1iZXIpIHJldHVybiAnJztcbiAgICBpZiAoa2V5cy5qb2luKCcsJykgPT09ICd4LHkseicpIHJldHVybiAnY2MuVmVjMyc7XG4gICAgaWYgKGtleXMuam9pbignLCcpID09PSAneCx5JykgcmV0dXJuICdjYy5WZWMyJztcbiAgICBpZiAoa2V5cy5qb2luKCcsJykgPT09ICdoZWlnaHQsd2lkdGgnKSByZXR1cm4gJ2NjLlNpemUnO1xuICAgIGlmIChrZXlzLmpvaW4oJywnKSA9PT0gJ2EsYixnLHInKSByZXR1cm4gJ2NjLkNvbG9yJztcbiAgICByZXR1cm4gJyc7XG59XG5cbmNvbnN0IG5vZGVTZXRQcm9wZXJ0eUVuZ2luZTogT3BlcmF0aW9uRGVmaW5pdGlvbiA9IHtcbiAgICBuYW1lOiAnbm9kZS5zZXRQcm9wZXJ0eS5lbmdpbmUnLFxuICAgIHRpdGxlOiAn6K6+572u5bGe5oCn77yI5byV5pOO6YCa6YGT77yJJyxcbiAgICBkZXNjcmlwdGlvbjpcbiAgICAgICAgJ+mAmui/h+WcuuaZr+iEmuacrOeUqOW8leaTjiBBUEkg55u05o6l57uZ6IqC54K55oiW57uE5Lu26LWL5YC877yI5LiN6L+bIHVuZG8g5L2T57O777yM5L+d5a2Y5Zy65pmv5ZCO55Sf5pWI77yJ44CCJyArXG4gICAgICAgICdjb21wb25lbnQg55WZ56m66KGo56S66IqC54K55pys6Lqr77yb5ZCm5YiZ5Lyg57uE5Lu257G75ZCN5oiWIGNpZOOAgicgK1xuICAgICAgICAndmFsdWUg5pSv5oyB77ya5pmu6YCaIEpTT04g5YC877ybe1wiX191dWlkXCI6XCJ4eHhcIn0g57uR5a6a6IqC54K5L+e7hOS7tuW8leeUqO+8mycgK1xuICAgICAgICAne1wiX192ZWNcIjpbeCx5LHpdfSDlkJHph4/vvJt7XCJfX3NpemVcIjpbdyxoXX0g5bC65a+477ybe1wiX19jb2xvclwiOltyLGcsYixhXX0g6aKc6Imy44CCJyxcbiAgICBwYXJhbXM6IHtcbiAgICAgICAgdXVpZDogJ+iKgueCuSB1dWlk77yM55WZ56m65YiZ55So5b2T5YmN6YCJ5Lit6IqC54K5JyxcbiAgICAgICAgY29tcG9uZW50OiAn57uE5Lu257G75ZCN5oiWIGNpZO+8iOWmgiBjYy5MYWJlbCAvIENhcmRJdGVt77yJ77yM55WZ56m66KGo56S66K6+572u6IqC54K55bGe5oCnJyxcbiAgICAgICAgcHJvcDogJ+WxnuaAp+WQje+8iOWmgiBzdHJpbmcgLyBjb2xvciAvIHRpcExhYmVsIC8gcG9zaXRpb27vvIknLFxuICAgICAgICB2YWx1ZTogJ+WxnuaAp+WAvO+8jOaUr+aMgSBfX3V1aWQgLyBfX3ZlYyAvIF9fc2l6ZSAvIF9fY29sb3Ig54m55q6K5b2i5byPJyxcbiAgICB9LFxuICAgIHNjaGVtYToge1xuICAgICAgICB0eXBlOiAnb2JqZWN0JyxcbiAgICAgICAgcHJvcGVydGllczoge1xuICAgICAgICAgICAgdXVpZDogeyB0eXBlOiAnc3RyaW5nJywgZGVzY3JpcHRpb246ICfoioLngrkgdXVpZO+8jOeVmeepuuWImeeUqOW9k+WJjemAieS4reiKgueCuScgfSxcbiAgICAgICAgICAgIGNvbXBvbmVudDogeyB0eXBlOiAnc3RyaW5nJywgZGVzY3JpcHRpb246ICfnu4Tku7bnsbvlkI3miJYgY2lk77yM55WZ56m66KGo56S66IqC54K55pys6LqrJyB9LFxuICAgICAgICAgICAgcHJvcDogeyB0eXBlOiAnc3RyaW5nJywgZGVzY3JpcHRpb246ICflsZ7mgKflkI0nIH0sXG4gICAgICAgICAgICB2YWx1ZTogeyBkZXNjcmlwdGlvbjogJ+WxnuaAp+WAvCcgfSxcbiAgICAgICAgfSxcbiAgICAgICAgcmVxdWlyZWQ6IFsncHJvcCddLFxuICAgICAgICBhZGRpdGlvbmFsUHJvcGVydGllczogZmFsc2UsXG4gICAgfSxcbiAgICBhc3luYyBydW4ocGFyYW1zKSB7XG4gICAgICAgIGxldCB1dWlkID0gcGlja1N0cmluZyhwYXJhbXMsICd1dWlkJywgJycpO1xuICAgICAgICBsZXQgc291cmNlID0gJ3BhcmFtcyc7XG4gICAgICAgIGlmICghdXVpZCkge1xuICAgICAgICAgICAgY29uc3Qgc2VsZWN0ZWQgPSBnZXRTZWxlY3RlZE5vZGVVdWlkcygpO1xuICAgICAgICAgICAgdXVpZCA9IHNlbGVjdGVkWzBdIHx8ICcnO1xuICAgICAgICAgICAgc291cmNlID0gJ3NlbGVjdGlvbic7XG4gICAgICAgIH1cbiAgICAgICAgaWYgKCF1dWlkKSB7XG4gICAgICAgICAgICB0aHJvdyBuZXcgRXJyb3IoJ+ayoeacieaMh+WumuiKgueCue+8jOS5n+ayoeaciemAieS4reS7u+S9leiKgueCuScpO1xuICAgICAgICB9XG4gICAgICAgIGNvbnN0IGNvbXBvbmVudCA9IHBpY2tTdHJpbmcocGFyYW1zLCAnY29tcG9uZW50JywgJycpLnRyaW0oKTtcbiAgICAgICAgY29uc3QgcHJvcCA9IHBpY2tTdHJpbmcocGFyYW1zLCAncHJvcCcsICcnKS50cmltKCk7XG4gICAgICAgIGlmICghcHJvcCkge1xuICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKCflv4XpobvmjIflrpogcHJvcCcpO1xuICAgICAgICB9XG4gICAgICAgIGNvbnN0IHJlc3VsdDogYW55ID0gYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChTQ0VORSwgJ2V4ZWN1dGUtc2NlbmUtc2NyaXB0Jywge1xuICAgICAgICAgICAgbmFtZTogcGFja2FnZUpTT04ubmFtZSxcbiAgICAgICAgICAgIG1ldGhvZDogJ3NldE5vZGVQcm9wZXJ0eScsXG4gICAgICAgICAgICBhcmdzOiBbdXVpZCwgY29tcG9uZW50LCBwcm9wLCBwYXJhbXM/LnZhbHVlXSxcbiAgICAgICAgfSk7XG4gICAgICAgIGlmICghcmVzdWx0IHx8IHJlc3VsdC5vayAhPT0gdHJ1ZSkge1xuICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgICAgICAgICAgIGDlvJXmk47orr7nva7lsZ7mgKflpLHotKXvvJoke3Jlc3VsdCAmJiByZXN1bHQuZXJyb3IgPyByZXN1bHQuZXJyb3IgOiAn5pyq55+l6ZSZ6K+vJ31gXG4gICAgICAgICAgICApO1xuICAgICAgICB9XG4gICAgICAgIHJldHVybiB7IHV1aWQsIHNvdXJjZSwgc2NyaXB0UmVzdWx0OiByZXN1bHQgfTtcbiAgICB9LFxufTtcblxuLy8gLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLSDlvJXnlKjnu5HlrppcblxuLyoqXG4gKiBxdWVyeS1jb21wb25lbnRzIOW7uueahCBjaWQg4oaUIOexu+WQjee0ouW8leOAglxuICog6IqC54K55qCR6YeM6Ieq5a6a5LmJ6ISa5pys57uE5Lu255qEIHR5cGUg5a2Y55qE5pivIGNpZO+8jOiAjCBzZXQtcHJvcGVydHkg55qEIGR1bXAudHlwZSDopoHnsbvlkI3vvIjlpoIgSXRlbUJhZGdl77yJ77yMXG4gKiDmiYDku6XopoHpnaDov5nlvKDooajnv7vor5HjgIJcbiAqL1xuaW50ZXJmYWNlIENvbXBvbmVudENsYXNzSW5kZXgge1xuICAgIGJ5Q2lkOiB7IFtjaWQ6IHN0cmluZ106IHN0cmluZyB9O1xuICAgIG5hbWVzOiBTZXQ8c3RyaW5nPjtcbn1cblxuYXN5bmMgZnVuY3Rpb24gcXVlcnlDb21wb25lbnRDbGFzc0luZGV4KCk6IFByb21pc2U8Q29tcG9uZW50Q2xhc3NJbmRleD4ge1xuICAgIGNvbnN0IGxpc3Q6IGFueVtdID0gYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChTQ0VORSwgJ3F1ZXJ5LWNvbXBvbmVudHMnKTtcbiAgICBjb25zdCBieUNpZDogeyBbY2lkOiBzdHJpbmddOiBzdHJpbmcgfSA9IHt9O1xuICAgIGNvbnN0IG5hbWVzID0gbmV3IFNldDxzdHJpbmc+KCk7XG4gICAgZm9yIChjb25zdCBpdGVtIG9mIGxpc3QgfHwgW10pIHtcbiAgICAgICAgaWYgKGl0ZW0gJiYgaXRlbS5jaWQpIGJ5Q2lkW1N0cmluZyhpdGVtLmNpZCldID0gU3RyaW5nKGl0ZW0ubmFtZSB8fCAnJyk7XG4gICAgICAgIGlmIChpdGVtICYmIGl0ZW0ubmFtZSkgbmFtZXMuYWRkKFN0cmluZyhpdGVtLm5hbWUpKTtcbiAgICB9XG4gICAgcmV0dXJuIHsgYnlDaWQsIG5hbWVzIH07XG59XG5cbi8qKiDnu4Tku7blnKggZHVtcCDph4znmoTnsbvlnovlkI3vvJrlhoXnva7nu4Tku7bmmK8gY2MuU3ByaXRl77yM6Ieq5a6a5LmJ6ISa5pys57uE5Lu25piv57G75ZCN77yI5aaCIEl0ZW1CYWRnZe+8iSAqL1xuZnVuY3Rpb24gY29tcG9uZW50RHVtcFR5cGUoY29tcDogYW55LCBjbGFzc0luZGV4OiBDb21wb25lbnRDbGFzc0luZGV4KTogc3RyaW5nIHtcbiAgICBjb25zdCByYXcgPSBTdHJpbmcoY29tcD8udHlwZSB8fCAnJykudHJpbSgpO1xuICAgIGlmIChjb21wPy5pc0N1c3RvbSkge1xuICAgICAgICByZXR1cm4gY2xhc3NJbmRleC5ieUNpZFtyYXddIHx8IHJhdztcbiAgICB9XG4gICAgcmV0dXJuIHJhdyB8fCBTdHJpbmcoY29tcD8ubmFtZSB8fCAnJykudHJpbSgpO1xufVxuXG4vKiog57uE5Lu25ZCN5a695p2+55u4562J77ya5b+955WlIGNjLiDliY3nvIDkuI7lpKflsI/lhpkgKi9cbmZ1bmN0aW9uIHNhbWVDb21wb25lbnROYW1lKGE6IHN0cmluZywgYjogc3RyaW5nKTogYm9vbGVhbiB7XG4gICAgaWYgKCFhIHx8ICFiKSByZXR1cm4gZmFsc2U7XG4gICAgaWYgKGEgPT09IGIpIHJldHVybiB0cnVlO1xuICAgIGNvbnN0IHN0cmlwID0gKHM6IHN0cmluZykgPT4gKHMuc3RhcnRzV2l0aCgnY2MuJykgPyBzLnNsaWNlKDMpIDogcyk7XG4gICAgcmV0dXJuIHN0cmlwKGEpLnRvTG93ZXJDYXNlKCkgPT09IHN0cmlwKGIpLnRvTG93ZXJDYXNlKCk7XG59XG5cbi8qKiDlnKjnu4Tku7bliJfooajph4zlrprkvY3nu4Tku7bvvJrmlbDlrZfntKLlvJUgLyDnsbvlkI0gLyBjaWQgLyDnu4Tku7YgdXVpZO+8m2NhbmRpZGF0ZXM+MSDor7TmmI7mjInlkI3ljLnphY3mnInmrafkuYnvvIzlu7rorq7mlLnkvKDntKLlvJUgKi9cbmZ1bmN0aW9uIG1hdGNoQ29tcG9uZW50KFxuICAgIGNvbXBzOiBhbnlbXSxcbiAgICBzcGVjOiBzdHJpbmcsXG4gICAgY2xhc3NJbmRleDogQ29tcG9uZW50Q2xhc3NJbmRleFxuKTogeyBpbmRleDogbnVtYmVyOyBjb21wOiBhbnk7IGNhbmRpZGF0ZXM6IG51bWJlciB9IHwgbnVsbCB7XG4gICAgY29uc3QgcyA9IFN0cmluZyhzcGVjID8/ICcnKS50cmltKCk7XG4gICAgaWYgKCFzKSByZXR1cm4gbnVsbDtcbiAgICBpZiAoL15cXGQrJC8udGVzdChzKSkge1xuICAgICAgICBjb25zdCBpbmRleCA9IHBhcnNlSW50KHMsIDEwKTtcbiAgICAgICAgcmV0dXJuIGNvbXBzW2luZGV4XSA/IHsgaW5kZXgsIGNvbXA6IGNvbXBzW2luZGV4XSwgY2FuZGlkYXRlczogMSB9IDogbnVsbDtcbiAgICB9XG4gICAgY29uc3QgaGl0czogeyBpbmRleDogbnVtYmVyOyBjb21wOiBhbnkgfVtdID0gW107XG4gICAgY29tcHMuZm9yRWFjaCgoY29tcDogYW55LCBpbmRleDogbnVtYmVyKSA9PiB7XG4gICAgICAgIGNvbnN0IHR5cGVOYW1lID0gY29tcD8uaXNDdXN0b21cbiAgICAgICAgICAgID8gKGNsYXNzSW5kZXguYnlDaWRbU3RyaW5nKGNvbXAudHlwZSB8fCAnJyldIHx8IGNvbXAudHlwZSlcbiAgICAgICAgICAgIDogY29tcD8udHlwZTtcbiAgICAgICAgaWYgKFxuICAgICAgICAgICAgY29tcD8udXVpZCA9PT0gcyB8fFxuICAgICAgICAgICAgY29tcD8udHlwZSA9PT0gcyB8fFxuICAgICAgICAgICAgc2FtZUNvbXBvbmVudE5hbWUoU3RyaW5nKHR5cGVOYW1lIHx8ICcnKSwgcykgfHxcbiAgICAgICAgICAgIHNhbWVDb21wb25lbnROYW1lKFN0cmluZyhjb21wPy5uYW1lIHx8ICcnKSwgcylcbiAgICAgICAgKSB7XG4gICAgICAgICAgICBoaXRzLnB1c2goeyBpbmRleCwgY29tcCB9KTtcbiAgICAgICAgfVxuICAgIH0pO1xuICAgIHJldHVybiBoaXRzLmxlbmd0aCA/IHsgaW5kZXg6IGhpdHNbMF0uaW5kZXgsIGNvbXA6IGhpdHNbMF0uY29tcCwgY2FuZGlkYXRlczogaGl0cy5sZW5ndGggfSA6IG51bGw7XG59XG5cbi8qKiDnu4Tku7bliJfooajnmoTkuIDooYzmkZjopoHvvIjmiqXplJnml7bmj5DnpLrnjrDmnInnu4Tku7bnlKjvvIkgKi9cbmZ1bmN0aW9uIGRlc2NyaWJlQ29tcG9uZW50cyhjb21wczogYW55W10sIGNsYXNzSW5kZXg6IENvbXBvbmVudENsYXNzSW5kZXgpOiBzdHJpbmcge1xuICAgIHJldHVybiBjb21wc1xuICAgICAgICAubWFwKChjb21wOiBhbnksIGluZGV4OiBudW1iZXIpID0+IHtcbiAgICAgICAgICAgIGNvbnN0IG5hbWUgPSBjb21wPy5pc0N1c3RvbVxuICAgICAgICAgICAgICAgID8gKGNsYXNzSW5kZXguYnlDaWRbU3RyaW5nKGNvbXAudHlwZSB8fCAnJyldIHx8IGNvbXAudHlwZSlcbiAgICAgICAgICAgICAgICA6IChjb21wPy50eXBlIHx8IGNvbXA/Lm5hbWUgfHwgJz8nKTtcbiAgICAgICAgICAgIHJldHVybiBgJHtpbmRleH06JHtuYW1lfWA7XG4gICAgICAgIH0pXG4gICAgICAgIC5qb2luKCcsICcpIHx8ICco5peg57uE5Lu2KSc7XG59XG5cbmludGVyZmFjZSBUcmVlTm9kZVJlZiB7IHV1aWQ6IHN0cmluZzsgbmFtZTogc3RyaW5nOyBwYXRoOiBzdHJpbmc7IG5vZGU6IGFueTsgfVxuXG5mdW5jdGlvbiBjb2xsZWN0VHJlZU5vZGVzKG5vZGU6IGFueSwgcGFyZW50UGF0aDogc3RyaW5nLCBvdXQ6IFRyZWVOb2RlUmVmW10pOiB2b2lkIHtcbiAgICBpZiAoIW5vZGUpIHJldHVybjtcbiAgICBjb25zdCBuYW1lID0gZHVtcFZhbHVlPHN0cmluZz4obm9kZS5uYW1lLCAnJyk7XG4gICAgY29uc3QgdXVpZCA9IGR1bXBWYWx1ZTxzdHJpbmc+KG5vZGUudXVpZCwgJycpO1xuICAgIGNvbnN0IHBhdGggPSBwYXJlbnRQYXRoID8gYCR7cGFyZW50UGF0aH0vJHtuYW1lfWAgOiBuYW1lO1xuICAgIG91dC5wdXNoKHsgdXVpZCwgbmFtZSwgcGF0aCwgbm9kZSB9KTtcbiAgICBmb3IgKGNvbnN0IGNoaWxkIG9mIChub2RlLmNoaWxkcmVuIHx8IFtdKSkgY29sbGVjdFRyZWVOb2RlcyhjaGlsZCwgcGF0aCwgb3V0KTtcbn1cblxuLyoqIOiKgueCueWumuS9je+8mnV1aWQg4oaSIOWujOaVtOi3r+W+hCDihpIg6Lev5b6E5ZCO57yAIOKGkiDoioLngrnlkI3vvIhwcmVmYWIg57yW6L6R5qih5byP5LiL5ZCM5qC36YCC55So77yM6Lev5b6E5Lul57yW6L6R5Lit55qE5qC55Li66LW354K577yJICovXG5mdW5jdGlvbiByZXNvbHZlTm9kZVJlZih0cmVlOiBhbnksIHNwZWM6IHN0cmluZyk6IHsgcmVmOiBUcmVlTm9kZVJlZjsgaG93OiBzdHJpbmc7IGNhbmRpZGF0ZXM6IG51bWJlciB9IHwgbnVsbCB7XG4gICAgY29uc3QgcyA9IFN0cmluZyhzcGVjIHx8ICcnKS50cmltKCk7XG4gICAgaWYgKCFzKSByZXR1cm4gbnVsbDtcbiAgICBjb25zdCBhbGw6IFRyZWVOb2RlUmVmW10gPSBbXTtcbiAgICBjb2xsZWN0VHJlZU5vZGVzKHRyZWUsICcnLCBhbGwpO1xuICAgIGNvbnN0IGV4YWN0ID0gYWxsLmZpbmQoKGl0ZW0pID0+IGl0ZW0udXVpZCA9PT0gcyk7XG4gICAgaWYgKGV4YWN0KSByZXR1cm4geyByZWY6IGV4YWN0LCBob3c6ICd1dWlkJywgY2FuZGlkYXRlczogMSB9O1xuICAgIGNvbnN0IGJ5UGF0aCA9IGFsbC5maW5kKChpdGVtKSA9PiBpdGVtLnBhdGggPT09IHMpO1xuICAgIGlmIChieVBhdGgpIHJldHVybiB7IHJlZjogYnlQYXRoLCBob3c6ICdwYXRoJywgY2FuZGlkYXRlczogMSB9O1xuICAgIGNvbnN0IGJ5U3VmZml4ID0gYWxsLmZpbHRlcigoaXRlbSkgPT4gaXRlbS5wYXRoLmVuZHNXaXRoKGAvJHtzfWApKTtcbiAgICBpZiAoYnlTdWZmaXgubGVuZ3RoKSByZXR1cm4geyByZWY6IGJ5U3VmZml4WzBdLCBob3c6ICdwYXRoLXN1ZmZpeCcsIGNhbmRpZGF0ZXM6IGJ5U3VmZml4Lmxlbmd0aCB9O1xuICAgIGNvbnN0IGJ5TmFtZSA9IGFsbC5maWx0ZXIoKGl0ZW0pID0+IGl0ZW0ubmFtZSA9PT0gcyk7XG4gICAgaWYgKGJ5TmFtZS5sZW5ndGgpIHJldHVybiB7IHJlZjogYnlOYW1lWzBdLCBob3c6ICduYW1lJywgY2FuZGlkYXRlczogYnlOYW1lLmxlbmd0aCB9O1xuICAgIHJldHVybiBudWxsO1xufVxuXG4vKiog6LWE5Lqn55uu5qCH77yaZGI6Ly8g6Lev5b6EIOKGkiB1dWlkICsg57G75Z6L77yb5a2Q6LWE5Lqn77yIeHgucG5nL3Nwcml0ZUZyYW1l77yJ6L+U5Zue5a2Q6LWE5Lqn6Ieq5bex55qEIHV1aWQg5LiO57G75Z6L77yI5aaCIGNjLlNwcml0ZUZyYW1l77yJICovXG5hc3luYyBmdW5jdGlvbiByZXNvbHZlQXNzZXRUYXJnZXQoXG4gICAgdXJsOiBzdHJpbmcsXG4gICAgZXhwbGljaXRUeXBlOiBzdHJpbmdcbik6IFByb21pc2U8eyBkdW1wVHlwZTogc3RyaW5nOyB2YWx1ZVV1aWQ6IHN0cmluZyB8IG51bGw7IGRlc2M6IHN0cmluZyB9PiB7XG4gICAgY29uc3QgYXNzZXRzOiBhbnlbXSA9IGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoQVNTRVRfREIsICdxdWVyeS1hc3NldHMnLCB7IHBhdHRlcm46IHVybCB9KTtcbiAgICBjb25zdCBoaXQgPSAoYXNzZXRzIHx8IFtdKS5maW5kKChhc3NldDogYW55KSA9PiBhc3NldC51cmwgPT09IHVybCkgfHwgKGFzc2V0cyB8fCBbXSlbMF07XG4gICAgaWYgKCFoaXQgfHwgIWhpdC51dWlkKSB7XG4gICAgICAgIHRocm93IG5ldyBFcnJvcihg5om+5LiN5Yiw6LWE5LqnOiAke3VybH3vvIjotLTlm77lvJXnlKjopoHlhpnliLDlrZDotYTkuqfvvIzlpoIgZGI6Ly9hc3NldHMvLi4uL3h4LnBuZy9zcHJpdGVGcmFtZe+8iWApO1xuICAgIH1cbiAgICByZXR1cm4ge1xuICAgICAgICBkdW1wVHlwZTogZXhwbGljaXRUeXBlIHx8IFN0cmluZyhoaXQudHlwZSB8fCAnJyksXG4gICAgICAgIHZhbHVlVXVpZDogU3RyaW5nKGhpdC51dWlkKSxcbiAgICAgICAgZGVzYzogYOi1hOS6pyAke2hpdC51cmx9YCxcbiAgICB9O1xufVxuXG4vKiog6Kej5p6Q57uR5a6a55uu5qCHIOKGkiBkdW1wIOexu+Wei+WQjSArIOebruaghyB1dWlk77yIbnVsbCDooajnpLrop6Pnu5HvvIkgKi9cbmFzeW5jIGZ1bmN0aW9uIHJlc29sdmVCaW5kVGFyZ2V0KFxuICAgIHRyZWU6IGFueSxcbiAgICBjbGFzc0luZGV4OiBDb21wb25lbnRDbGFzc0luZGV4LFxuICAgIHRhcmdldDogYW55LFxuICAgIGV4cGxpY2l0VHlwZTogc3RyaW5nXG4pOiBQcm9taXNlPHsgZHVtcFR5cGU6IHN0cmluZzsgdmFsdWVVdWlkOiBzdHJpbmcgfCBudWxsOyBkZXNjOiBzdHJpbmcgfT4ge1xuICAgIGlmICh0YXJnZXQgPT09IG51bGwgfHwgdGFyZ2V0ID09PSB1bmRlZmluZWQgfHwgdGFyZ2V0ID09PSAnbnVsbCcgfHwgdGFyZ2V0ID09PSAnJykge1xuICAgICAgICByZXR1cm4geyBkdW1wVHlwZTogZXhwbGljaXRUeXBlIHx8ICcnLCB2YWx1ZVV1aWQ6IG51bGwsIGRlc2M6ICfop6Pnu5HvvIhudWxs77yJJyB9O1xuICAgIH1cbiAgICBpZiAodHlwZW9mIHRhcmdldCA9PT0gJ3N0cmluZycpIHtcbiAgICAgICAgaWYgKHRhcmdldC5zdGFydHNXaXRoKCdkYjovLycpKSByZXR1cm4gcmVzb2x2ZUFzc2V0VGFyZ2V0KHRhcmdldCwgZXhwbGljaXRUeXBlKTtcbiAgICAgICAgcmV0dXJuIHsgZHVtcFR5cGU6IGV4cGxpY2l0VHlwZSB8fCAnJywgdmFsdWVVdWlkOiB0YXJnZXQsIGRlc2M6IGB1dWlkOiR7dGFyZ2V0fWAgfTtcbiAgICB9XG4gICAgaWYgKHR5cGVvZiB0YXJnZXQgPT09ICdvYmplY3QnKSB7XG4gICAgICAgIGNvbnN0IGFzc2V0ID0gcGlja1N0cmluZyh0YXJnZXQsICdhc3NldCcsICcnKS50cmltKCk7XG4gICAgICAgIGlmIChhc3NldCkgcmV0dXJuIHJlc29sdmVBc3NldFRhcmdldChhc3NldCwgZXhwbGljaXRUeXBlKTtcbiAgICAgICAgY29uc3QgcmF3VXVpZCA9IHBpY2tTdHJpbmcodGFyZ2V0LCAndXVpZCcsICcnKS50cmltKCk7XG4gICAgICAgIGlmIChyYXdVdWlkKSByZXR1cm4geyBkdW1wVHlwZTogZXhwbGljaXRUeXBlIHx8ICcnLCB2YWx1ZVV1aWQ6IHJhd1V1aWQsIGRlc2M6IGB1dWlkOiR7cmF3VXVpZH1gIH07XG4gICAgICAgIGNvbnN0IG5vZGVTcGVjID0gcGlja1N0cmluZyh0YXJnZXQsICdub2RlJywgJycpLnRyaW0oKTtcbiAgICAgICAgaWYgKG5vZGVTcGVjKSB7XG4gICAgICAgICAgICBjb25zdCBub2RlSGl0ID0gcmVzb2x2ZU5vZGVSZWYodHJlZSwgbm9kZVNwZWMpO1xuICAgICAgICAgICAgaWYgKCFub2RlSGl0KSB7XG4gICAgICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKGB0YXJnZXQubm9kZSDmib7kuI3liLDoioLngrk6ICR7bm9kZVNwZWN977yI5Y+v55SoIHV1aWQg5oiWIOi3r+W+hO+8jOWmgiBQYW5uZWwvYmFkZ2XvvIlgKTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIGNvbnN0IGNvbXBTcGVjID0gdGFyZ2V0LmNvbXBvbmVudDtcbiAgICAgICAgICAgIGNvbnN0IGNvbXBUZXh0ID0gY29tcFNwZWMgPT09IHVuZGVmaW5lZCB8fCBjb21wU3BlYyA9PT0gbnVsbCA/ICcnIDogU3RyaW5nKGNvbXBTcGVjKS50cmltKCk7XG4gICAgICAgICAgICBpZiAoIWNvbXBUZXh0KSB7XG4gICAgICAgICAgICAgICAgcmV0dXJuIHtcbiAgICAgICAgICAgICAgICAgICAgZHVtcFR5cGU6IGV4cGxpY2l0VHlwZSB8fCAnY2MuTm9kZScsXG4gICAgICAgICAgICAgICAgICAgIHZhbHVlVXVpZDogbm9kZUhpdC5yZWYudXVpZCxcbiAgICAgICAgICAgICAgICAgICAgZGVzYzogYOiKgueCuSAke25vZGVIaXQucmVmLnBhdGh9YCxcbiAgICAgICAgICAgICAgICB9O1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgY29uc3QgY29tcHMgPSByZWFkTm9kZUNvbXBvbmVudHMobm9kZUhpdC5yZWYubm9kZSk7XG4gICAgICAgICAgICBjb25zdCBtYXRjaGVkID0gbWF0Y2hDb21wb25lbnQoY29tcHMsIGNvbXBUZXh0LCBjbGFzc0luZGV4KTtcbiAgICAgICAgICAgIGlmICghbWF0Y2hlZCkge1xuICAgICAgICAgICAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgICAgICAgICAgICAgYHRhcmdldC5jb21wb25lbnQg5Zyo6IqC54K5ICR7bm9kZUhpdC5yZWYucGF0aH0g5LiK5om+5LiN5Yiw44CMJHtjb21wVGV4dH3jgI3vvIznjrDmnIk6ICR7ZGVzY3JpYmVDb21wb25lbnRzKGNvbXBzLCBjbGFzc0luZGV4KX1gXG4gICAgICAgICAgICAgICAgKTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIGNvbnN0IHR5cGVOYW1lID0gY29tcG9uZW50RHVtcFR5cGUobWF0Y2hlZC5jb21wLCBjbGFzc0luZGV4KTtcbiAgICAgICAgICAgIHJldHVybiB7XG4gICAgICAgICAgICAgICAgZHVtcFR5cGU6IGV4cGxpY2l0VHlwZSB8fCB0eXBlTmFtZSxcbiAgICAgICAgICAgICAgICB2YWx1ZVV1aWQ6IFN0cmluZyhtYXRjaGVkLmNvbXAudXVpZCB8fCAnJyksXG4gICAgICAgICAgICAgICAgZGVzYzogYOe7hOS7tiAke3R5cGVOYW1lIHx8IGNvbXBUZXh0fSBAICR7bm9kZUhpdC5yZWYucGF0aH1gLFxuICAgICAgICAgICAgfTtcbiAgICAgICAgfVxuICAgIH1cbiAgICB0aHJvdyBuZXcgRXJyb3IoJ3RhcmdldCDlv4XpobvmmK8ge25vZGUsIGNvbXBvbmVudH0gLyB7bm9kZX0gLyB7YXNzZXR9IC8ge3V1aWR9IC8gbnVsbCcpO1xufVxuXG5jb25zdCBub2RlQmluZFByb3BlcnR5OiBPcGVyYXRpb25EZWZpbml0aW9uID0ge1xuICAgIG5hbWU6ICdub2RlLmJpbmRQcm9wZXJ0eScsXG4gICAgdGl0bGU6ICfnu5HlrprlvJXnlKjlsZ7mgKcnLFxuICAgIGRlc2NyaXB0aW9uOlxuICAgICAgICAn57uZ57uE5Lu257uR5a6a5byV55So57G75Z6L5bGe5oCn77yIQHByb3BlcnR5KExhYmVsL1Nwcml0ZS/oh6rlrprkuYnohJrmnKwvTm9kZS9TcHJpdGVGcmFtZeKApinvvInvvIwnICtcbiAgICAgICAgJ+i1sCBzY2VuZS9zZXQtcHJvcGVydHkg5raI5oGv6YCa6YGT77yI6L+bIHVuZG8g5L2T57O744CB5Y+v5L+d5a2Y6L+bIHByZWZhYi9zY2VuZe+8ie+8jOS4juWxnuaAp+ajgOafpeWZqOaLluaLvee7keWumuWujOWFqOetieS7t++8jCcgK1xuICAgICAgICAn5pSv5oyB5bWM5aWXIHByZWZhYiDlrp7kvovlhoXpg6jnmoTnu4Tku7bvvIjoh6rliqjnlJ/miJAgdGFyZ2V0T3ZlcnJpZGVzIOW6j+WIl+WMluiQveebmO+8ieOAgicgK1xuICAgICAgICAn5Y2V5p2h5Y+C5pWw77yadXVpZO+8iOWxnuaAp+aJgOWcqOiKgueCue+8jHV1aWQg5oiW6Lev5b6E77yM55WZ56m6PeW9k+WJjemAieS4reiKgueCue+8ieOAgWNvbXBvbmVudO+8iOe0ouW8lS/nsbvlkI0vY2lk77yJ44CBcHJvcGVydHnvvIjlsZ7mgKflkI3vvInjgIF0YXJnZXQg4oCU4oCUICcgK1xuICAgICAgICAne1wibm9kZVwiOlwiUGFubmVsL2JhZGdlXCIsXCJjb21wb25lbnRcIjpcIkl0ZW1CYWRnZVwifSDnu4Tku7blvJXnlKjvvIjmjqjojZDvvIzoh6rliqjop6PmnpDnm67moIcgdXVpZCDkuI4gZHVtcCDnsbvlnovvvIzltYzlpZcgcHJlZmFiIOWGheeahOe7hOS7tuS5n+iDveWumuS9je+8ie+8mycgK1xuICAgICAgICAne1wibm9kZVwiOlwi6Lev5b6E5oiWdXVpZFwifSDoioLngrnlvJXnlKjvvIhjYy5Ob2Rl77yJ77ybe1wiYXNzZXRcIjpcImRiOi8vYXNzZXRzL3gucG5nL3Nwcml0ZUZyYW1lXCJ9IOi1hOS6p+W8leeUqO+8m251bGwg6Kej57uR44CCJyArXG4gICAgICAgICd0YXJnZXQg5Lmf5Y+v55u05o6l5LygIHV1aWQg5a2X56ym5Liy77yI5q2k5pe25bu66K6u5pi+5byP5LygIHR5cGXvvInjgIInICtcbiAgICAgICAgJ+aJuemHj++8mmJpbmRpbmdzPVt7dXVpZCxjb21wb25lbnQscHJvcGVydHksdGFyZ2V0fSzigKZdIOWkmuadoemAkOadoeaPkOS6pOOAgeWFqOmDqOWbnuivu+mqjOivge+8mycgK1xuICAgICAgICAn57uR5a6a5ZCO6Ieq5Yqo5Zue6K+75Zy65pmv5a6e6ZmF5byV55So6aqM6K+B77yM5LiN5LiA6Ie05Lya5oql6ZSZ44CCJyxcbiAgICBwYXJhbXM6IHtcbiAgICAgICAgdXVpZDogJ+WxnuaAp+aJgOWcqOiKgueCue+8mnV1aWQg5oiW6IqC54K56Lev5b6E77yM55WZ56m655So5b2T5YmN6YCJ5Lit6IqC54K5JyxcbiAgICAgICAgY29tcG9uZW50OiAn57uE5Lu25a6a5L2N77ya57Si5byV5pWw5a2XIC8g57G75ZCN77yIY2MuTGFiZWzjgIFJdGVtQmFkZ2XvvIkvIGNpZCcsXG4gICAgICAgIHByb3BlcnR5OiAn5bGe5oCn5ZCN77yM5aaCIGJhZGdl44CBdGlwTGFiZWzjgIFzcHJpdGVGcmFtZScsXG4gICAgICAgIHRhcmdldDogJ+e7keWumuebruagh++8mntub2RlLGNvbXBvbmVudH0g57uE5Lu25byV55SoIHwge25vZGV9IOiKgueCueW8leeUqCB8IHthc3NldDpcImRiOi8v4oCmXCJ9IOi1hOS6pyB8IHV1aWQg5a2X56ym5LiyIHwgbnVsbCDop6Pnu5EnLFxuICAgICAgICB0eXBlOiAn5Y+v6YCJ44CCZHVtcCDnsbvlnovlkI3vvIjpu5jorqToh6rliqjmjqjmlq3vvJrnu4Tku7bihpLnsbvlkI3jgIHoioLngrnihpJjYy5Ob2Rl44CB6LWE5Lqn4oaS6LWE5rqQ57G75Z6L77yJJyxcbiAgICAgICAgcGF0aDogJ+WPr+mAieOAguWOn+Wni+WxnuaAp+i3r+W+hO+8iOWmgiBfX2NvbXBzX18uMS5iYWRnZe+8ie+8jOS8oOS6huWwsei3s+i/hyBjb21wb25lbnQvcHJvcGVydHkg5ou86KOFJyxcbiAgICAgICAgYmluZGluZ3M6ICfmibnph4/nu5HlrprmlbDnu4TvvIzmr4/pobkge3V1aWQsY29tcG9uZW50LHByb3BlcnR5LHRhcmdldFssdHlwZV1977yM5LiO5Y2V5p2h5Y+C5pWw5LqM6YCJ5LiA77yb5aSa5p2h5YWo6YOo55Sf5pWI5bm26YCQ5p2h5Zue6K+76aqM6K+BJyxcbiAgICB9LFxuICAgIHNjaGVtYToge1xuICAgICAgICB0eXBlOiAnb2JqZWN0JyxcbiAgICAgICAgcHJvcGVydGllczoge1xuICAgICAgICAgICAgdXVpZDogeyB0eXBlOiAnc3RyaW5nJywgZGVzY3JpcHRpb246ICflsZ7mgKfmiYDlnKjoioLngrnvvJp1dWlkIOaIluiKgueCuei3r+W+hO+8jOeVmeepuueUqOW9k+WJjemAieS4reiKgueCuScgfSxcbiAgICAgICAgICAgIGNvbXBvbmVudDogeyB0eXBlOiAnc3RyaW5nJywgZGVzY3JpcHRpb246ICfnu4Tku7blrprkvY3vvJrntKLlvJXmlbDlrZcgLyDnsbvlkI3vvIhjYy5MYWJlbOOAgUl0ZW1CYWRnZe+8iS8gY2lkJyB9LFxuICAgICAgICAgICAgcHJvcGVydHk6IHsgdHlwZTogJ3N0cmluZycsIGRlc2NyaXB0aW9uOiAn5bGe5oCn5ZCN77yM5aaCIGJhZGdl44CBdGlwTGFiZWzjgIFzcHJpdGVGcmFtZScgfSxcbiAgICAgICAgICAgIHRhcmdldDoge1xuICAgICAgICAgICAgICAgIGRlc2NyaXB0aW9uOlxuICAgICAgICAgICAgICAgICAgICAn57uR5a6a55uu5qCH77yae25vZGUsY29tcG9uZW50fSDnu4Tku7blvJXnlKggfCB7bm9kZX0g6IqC54K55byV55SoIHwge2Fzc2V0OlwiZGI6Ly/igKZcIn0g6LWE5LqnIHwgdXVpZCDlrZfnrKbkuLIgfCBudWxsIOino+e7kScsXG4gICAgICAgICAgICB9LFxuICAgICAgICAgICAgdHlwZTogeyB0eXBlOiAnc3RyaW5nJywgZGVzY3JpcHRpb246ICflj6/pgInjgIJkdW1wIOexu+Wei+WQje+8jOm7mOiupOiHquWKqOaOqOaWrScgfSxcbiAgICAgICAgICAgIHBhdGg6IHsgdHlwZTogJ3N0cmluZycsIGRlc2NyaXB0aW9uOiAn5Y+v6YCJ44CC5Y6f5aeL5bGe5oCn6Lev5b6E77yI5aaCIF9fY29tcHNfXy4xLmJhZGdl77yJ77yM6Lez6L+HIGNvbXBvbmVudC9wcm9wZXJ0eSDmi7zoo4UnIH0sXG4gICAgICAgICAgICBiaW5kaW5nczoge1xuICAgICAgICAgICAgICAgIHR5cGU6ICdhcnJheScsXG4gICAgICAgICAgICAgICAgZGVzY3JpcHRpb246ICfmibnph4/nu5HlrprvvJrmr4/pobkge3V1aWQsIGNvbXBvbmVudCwgcHJvcGVydHksIHRhcmdldFssIHR5cGVdfe+8jOS4juWNleadoeWPguaVsOS6jOmAieS4gO+8m+WkmuadoeWFqOmDqOeUn+aViOW5tumAkOadoeWbnuivu+mqjOivgScsXG4gICAgICAgICAgICAgICAgaXRlbXM6IHsgdHlwZTogJ29iamVjdCcgfSxcbiAgICAgICAgICAgIH0sXG4gICAgICAgIH0sXG4gICAgICAgIGFkZGl0aW9uYWxQcm9wZXJ0aWVzOiBmYWxzZSxcbiAgICB9LFxuICAgIGFzeW5jIHJ1bihwYXJhbXMpIHtcbiAgICAgICAgY29uc3Qgc3BlY3M6IGFueVtdID0gQXJyYXkuaXNBcnJheShwYXJhbXM/LmJpbmRpbmdzKSA/IHBhcmFtcy5iaW5kaW5ncyA6IFtwYXJhbXNdO1xuICAgICAgICBpZiAoIXNwZWNzLmxlbmd0aCkgdGhyb3cgbmV3IEVycm9yKCfmsqHmnInlj6/miafooYznmoTnu5HlrprvvIhiaW5kaW5ncyDkuLrnqbrvvIknKTtcblxuICAgICAgICBjb25zdCB0cmVlOiBhbnkgPSBhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KFNDRU5FLCAncXVlcnktbm9kZS10cmVlJyk7XG4gICAgICAgIGlmICghdHJlZSkgdGhyb3cgbmV3IEVycm9yKCflvZPliY3msqHmnInmiZPlvIDnmoTlnLrmma8nKTtcbiAgICAgICAgY29uc3QgY2xhc3NJbmRleCA9IGF3YWl0IHF1ZXJ5Q29tcG9uZW50Q2xhc3NJbmRleCgpO1xuXG4gICAgICAgIGNvbnN0IGl0ZW1zOiBhbnlbXSA9IFtdO1xuICAgICAgICBjb25zdCBwbGFuczogYW55W10gPSBbXTtcbiAgICAgICAgZm9yIChjb25zdCBzcGVjIG9mIHNwZWNzKSB7XG4gICAgICAgICAgICAvLyAxKSDlsZ7mgKfmiYDlnKjoioLngrlcbiAgICAgICAgICAgIGNvbnN0IG5vZGVTcGVjID0gcGlja1N0cmluZyhzcGVjLCAndXVpZCcsICcnKS50cmltKCk7XG4gICAgICAgICAgICBsZXQgbm9kZUhpdDogeyByZWY6IFRyZWVOb2RlUmVmOyBob3c6IHN0cmluZzsgY2FuZGlkYXRlczogbnVtYmVyIH0gfCBudWxsID0gbnVsbDtcbiAgICAgICAgICAgIGlmICghbm9kZVNwZWMgfHwgbm9kZVNwZWMgPT09ICdAc2VsZWN0aW9uJykge1xuICAgICAgICAgICAgICAgIGNvbnN0IHNlbGVjdGVkID0gZ2V0U2VsZWN0ZWROb2RlVXVpZHMoKTtcbiAgICAgICAgICAgICAgICBpZiAoIXNlbGVjdGVkLmxlbmd0aCkgdGhyb3cgbmV3IEVycm9yKCfmsqHmnInmjIflrpogdXVpZO+8jOS5n+ayoeaciemAieS4reS7u+S9leiKgueCuScpO1xuICAgICAgICAgICAgICAgIG5vZGVIaXQgPSByZXNvbHZlTm9kZVJlZih0cmVlLCBzZWxlY3RlZFswXSk7XG4gICAgICAgICAgICB9IGVsc2Uge1xuICAgICAgICAgICAgICAgIG5vZGVIaXQgPSByZXNvbHZlTm9kZVJlZih0cmVlLCBub2RlU3BlYyk7XG4gICAgICAgICAgICB9XG4gICAgICAgICAgICBpZiAoIW5vZGVIaXQpIHRocm93IG5ldyBFcnJvcihg5Zy65pmv5qCR6YeM5om+5LiN5Yiw6IqC54K5OiAke25vZGVTcGVjIHx8ICco6YCJ5Lit6IqC54K5KSd9YCk7XG5cbiAgICAgICAgICAgIC8vIDIpIOe7hOS7tuS4juWxnuaAp+i3r+W+hO+8iGR1bXAg6Lev5b6E57uf5LiA55SoIF9fY29tcHNfXyDliY3nvIDvvIzkuI7lsZ7mgKfmo4Dmn6Xlmajlj5Hlh7rnmoTmtojmga/kuIDoh7TvvIlcbiAgICAgICAgICAgIGNvbnN0IHJhd1BhdGggPSBwaWNrU3RyaW5nKHNwZWMsICdwYXRoJywgJycpLnRyaW0oKTtcbiAgICAgICAgICAgIGxldCBwYXRoID0gcmF3UGF0aFxuICAgICAgICAgICAgICAgID8gKHJhd1BhdGguc3RhcnRzV2l0aCgnY29tcG9uZW50cy4nKSA/IGBfX2NvbXBzX18uJHtyYXdQYXRoLnNsaWNlKCdjb21wb25lbnRzLicubGVuZ3RoKX1gIDogcmF3UGF0aClcbiAgICAgICAgICAgICAgICA6ICcnO1xuICAgICAgICAgICAgbGV0IHZlcmlmeUluZGV4ID0gJyc7XG4gICAgICAgICAgICBsZXQgdmVyaWZ5UHJvcCA9ICcnO1xuICAgICAgICAgICAgbGV0IG1hdGNoZWQ6IHsgaW5kZXg6IG51bWJlcjsgY29tcDogYW55OyBjYW5kaWRhdGVzOiBudW1iZXIgfSB8IG51bGwgPSBudWxsO1xuICAgICAgICAgICAgaWYgKCFwYXRoKSB7XG4gICAgICAgICAgICAgICAgY29uc3QgcHJvcGVydHkgPSBwaWNrU3RyaW5nKHNwZWMsICdwcm9wZXJ0eScsICcnKS50cmltKCk7XG4gICAgICAgICAgICAgICAgaWYgKCFwcm9wZXJ0eSkgdGhyb3cgbmV3IEVycm9yKCflv4XpobvmjIflrpogcHJvcGVydHnvvIjmiJbljp/lp4sgcGF0aO+8ie+8jOWmgiBiYWRnZSAvIHNwcml0ZUZyYW1lJyk7XG4gICAgICAgICAgICAgICAgY29uc3QgY29tcFNwZWMgPSBzcGVjPy5jb21wb25lbnQ7XG4gICAgICAgICAgICAgICAgY29uc3QgY29tcFRleHQgPSBjb21wU3BlYyA9PT0gdW5kZWZpbmVkIHx8IGNvbXBTcGVjID09PSBudWxsID8gJycgOiBTdHJpbmcoY29tcFNwZWMpLnRyaW0oKTtcbiAgICAgICAgICAgICAgICBpZiAoY29tcFRleHQgJiYgY29tcFRleHQgIT09ICdub2RlJykge1xuICAgICAgICAgICAgICAgICAgICBjb25zdCBjb21wcyA9IHJlYWROb2RlQ29tcG9uZW50cyhub2RlSGl0LnJlZi5ub2RlKTtcbiAgICAgICAgICAgICAgICAgICAgbWF0Y2hlZCA9IG1hdGNoQ29tcG9uZW50KGNvbXBzLCBjb21wVGV4dCwgY2xhc3NJbmRleCk7XG4gICAgICAgICAgICAgICAgICAgIGlmICghbWF0Y2hlZCkge1xuICAgICAgICAgICAgICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgICAgICAgICAgICAgICAgICAgICAgIGDoioLngrkgJHtub2RlSGl0LnJlZi5wYXRofSDkuIrmib7kuI3liLDnu4Tku7bjgIwke2NvbXBUZXh0feOAje+8jOeOsOaciTogJHtkZXNjcmliZUNvbXBvbmVudHMoY29tcHMsIGNsYXNzSW5kZXgpfWBcbiAgICAgICAgICAgICAgICAgICAgICAgICk7XG4gICAgICAgICAgICAgICAgICAgIH1cbiAgICAgICAgICAgICAgICAgICAgcGF0aCA9IGBfX2NvbXBzX18uJHttYXRjaGVkLmluZGV4fS4ke3Byb3BlcnR5fWA7XG4gICAgICAgICAgICAgICAgICAgIHZlcmlmeUluZGV4ID0gU3RyaW5nKG1hdGNoZWQuaW5kZXgpO1xuICAgICAgICAgICAgICAgIH0gZWxzZSB7XG4gICAgICAgICAgICAgICAgICAgIHBhdGggPSBwcm9wZXJ0eTsgLy8g6IqC54K557qn5bGe5oCn77yI5bCR6KeB77yJXG4gICAgICAgICAgICAgICAgfVxuICAgICAgICAgICAgICAgIHZlcmlmeVByb3AgPSBwcm9wZXJ0eTtcbiAgICAgICAgICAgIH0gZWxzZSB7XG4gICAgICAgICAgICAgICAgY29uc3QgbSA9IC9eX19jb21wc19fXFwuKFxcZCspXFwuKC4rKSQvLmV4ZWMocGF0aCk7XG4gICAgICAgICAgICAgICAgaWYgKG0pIHtcbiAgICAgICAgICAgICAgICAgICAgdmVyaWZ5SW5kZXggPSBtWzFdO1xuICAgICAgICAgICAgICAgICAgICB2ZXJpZnlQcm9wID0gbVsyXTtcbiAgICAgICAgICAgICAgICB9XG4gICAgICAgICAgICB9XG5cbiAgICAgICAgICAgIC8vIDMpIOebruaghyDihpIgZHVtcFxuICAgICAgICAgICAgY29uc3QgdGFyZ2V0SW5mbyA9IGF3YWl0IHJlc29sdmVCaW5kVGFyZ2V0KFxuICAgICAgICAgICAgICAgIHRyZWUsXG4gICAgICAgICAgICAgICAgY2xhc3NJbmRleCxcbiAgICAgICAgICAgICAgICBzcGVjPy50YXJnZXQsXG4gICAgICAgICAgICAgICAgcGlja1N0cmluZyhzcGVjLCAndHlwZScsICcnKS50cmltKClcbiAgICAgICAgICAgICk7XG4gICAgICAgICAgICBjb25zdCBkdW1wID0gdGFyZ2V0SW5mby52YWx1ZVV1aWQgPT09IG51bGxcbiAgICAgICAgICAgICAgICA/ICh0YXJnZXRJbmZvLmR1bXBUeXBlID8geyB0eXBlOiB0YXJnZXRJbmZvLmR1bXBUeXBlLCB2YWx1ZTogbnVsbCB9IDogeyB2YWx1ZTogbnVsbCB9KVxuICAgICAgICAgICAgICAgIDogeyB0eXBlOiB0YXJnZXRJbmZvLmR1bXBUeXBlLCB2YWx1ZTogeyB1dWlkOiB0YXJnZXRJbmZvLnZhbHVlVXVpZCB9IH07XG5cbiAgICAgICAgICAgIGl0ZW1zLnB1c2goeyB1dWlkOiBub2RlSGl0LnJlZi51dWlkLCBwYXRoLCBkdW1wIH0pO1xuICAgICAgICAgICAgcGxhbnMucHVzaCh7XG4gICAgICAgICAgICAgICAgdXVpZDogbm9kZUhpdC5yZWYudXVpZCxcbiAgICAgICAgICAgICAgICBub2RlTmFtZTogbm9kZUhpdC5yZWYubmFtZSxcbiAgICAgICAgICAgICAgICBub2RlUGF0aDogbm9kZUhpdC5yZWYucGF0aCxcbiAgICAgICAgICAgICAgICBwYXRoLFxuICAgICAgICAgICAgICAgIGNvbXBvbmVudDogbWF0Y2hlZFxuICAgICAgICAgICAgICAgICAgICA/IGAke2NvbXBvbmVudER1bXBUeXBlKG1hdGNoZWQuY29tcCwgY2xhc3NJbmRleCl9KCMke21hdGNoZWQuaW5kZXh9KWBcbiAgICAgICAgICAgICAgICAgICAgOiAnbm9kZScsXG4gICAgICAgICAgICAgICAgY29tcG9uZW50QW1iaWd1b3VzOiAhIShtYXRjaGVkICYmIG1hdGNoZWQuY2FuZGlkYXRlcyA+IDEpLFxuICAgICAgICAgICAgICAgIHRhcmdldDogdGFyZ2V0SW5mby5kZXNjLFxuICAgICAgICAgICAgICAgIGV4cGVjdGVkVXVpZDogdGFyZ2V0SW5mby52YWx1ZVV1aWQsXG4gICAgICAgICAgICAgICAgdHlwZU1pc3Npbmc6IHRhcmdldEluZm8udmFsdWVVdWlkICE9PSBudWxsICYmICF0YXJnZXRJbmZvLmR1bXBUeXBlLFxuICAgICAgICAgICAgICAgIGR1bXAsXG4gICAgICAgICAgICAgICAgdmVyaWZ5SW5kZXgsXG4gICAgICAgICAgICAgICAgdmVyaWZ5UHJvcCxcbiAgICAgICAgICAgIH0pO1xuICAgICAgICB9XG5cbiAgICAgICAgLy8gNCkg6YCQ5p2h5o+Q5Lqk77yac2NlbmUvc2V0LXByb3BlcnR5IOavj+asoeWPquW6lOeUqOS4gOadoe+8iOWPmOWPguW9ouW8j+esrCAyKyDmnaHkvJrooqvnvJbovpHlmajlv73nlaXvvIzlr7zoh7RcbiAgICAgICAgLy8gICAg5pen5a6e546w44CMYmluZGluZ3Mg5aSa5p2h5Y+q5pyJ56ys5LiA5p2h55Sf5pWI44CN77yJ77yM5omA5Lul6L+Z6YeM5LiA5qyh5LiA5p2h77yb5Luj5Lu35pivIE4g5p2hIHVuZG8g6K6w5b2V44CCXG4gICAgICAgIGZvciAoY29uc3QgaXRlbSBvZiBpdGVtcykge1xuICAgICAgICAgICAgYXdhaXQgc3VibWl0UHJvcGVydHkoaXRlbSk7XG4gICAgICAgIH1cblxuICAgICAgICAvLyA1KSDlm57or7vpqozor4HvvIjlnLrmma/ohJrmnKzpgJrpgZPvvJvlnLrmma/ov5vnqIvov5jmsqHliqDovb3mlrDmlrnms5Xml7bpmY3nuqfkuLogdW5hdmFpbGFibGXvvIzkuI3pmLvloZ7nu5HlrprmnKzouqvvvIlcbiAgICAgICAgY29uc3QgcmVzdWx0czogYW55W10gPSBbXTtcbiAgICAgICAgZm9yIChjb25zdCBwbGFuIG9mIHBsYW5zKSB7XG4gICAgICAgICAgICBsZXQgdmVyaWZpZWQ6IGFueSA9ICdza2lwcGVkJztcbiAgICAgICAgICAgIGxldCBhY3R1YWw6IGFueSA9IG51bGw7XG4gICAgICAgICAgICBsZXQgbm90ZSA9ICcnO1xuICAgICAgICAgICAgaWYgKHBsYW4udmVyaWZ5SW5kZXggIT09ICcnICYmIHBsYW4udmVyaWZ5UHJvcCkge1xuICAgICAgICAgICAgICAgIHRyeSB7XG4gICAgICAgICAgICAgICAgICAgIGNvbnN0IHI6IGFueSA9IGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoU0NFTkUsICdleGVjdXRlLXNjZW5lLXNjcmlwdCcsIHtcbiAgICAgICAgICAgICAgICAgICAgICAgIG5hbWU6IHBhY2thZ2VKU09OLm5hbWUsXG4gICAgICAgICAgICAgICAgICAgICAgICBtZXRob2Q6ICdyZWFkQ29tcG9uZW50UHJvcGVydHknLFxuICAgICAgICAgICAgICAgICAgICAgICAgYXJnczogW3BsYW4udXVpZCwgcGxhbi52ZXJpZnlJbmRleCwgcGxhbi52ZXJpZnlQcm9wXSxcbiAgICAgICAgICAgICAgICAgICAgfSk7XG4gICAgICAgICAgICAgICAgICAgIGlmIChyICYmIHIub2sgPT09IHRydWUpIHtcbiAgICAgICAgICAgICAgICAgICAgICAgIGFjdHVhbCA9IHIucmVmID8/IG51bGw7XG4gICAgICAgICAgICAgICAgICAgICAgICBjb25zdCBhY3R1YWxVdWlkID0gYWN0dWFsICYmIGFjdHVhbC51dWlkID8gYWN0dWFsLnV1aWQgOiBudWxsO1xuICAgICAgICAgICAgICAgICAgICAgICAgdmVyaWZpZWQgPSBhY3R1YWxVdWlkID09PSBwbGFuLmV4cGVjdGVkVXVpZDtcbiAgICAgICAgICAgICAgICAgICAgfSBlbHNlIHtcbiAgICAgICAgICAgICAgICAgICAgICAgIHZlcmlmaWVkID0gJ3VuYXZhaWxhYmxlJztcbiAgICAgICAgICAgICAgICAgICAgICAgIG5vdGUgPSAociAmJiByLmVycm9yKVxuICAgICAgICAgICAgICAgICAgICAgICAgICAgID8gU3RyaW5nKHIuZXJyb3IpXG4gICAgICAgICAgICAgICAgICAgICAgICAgICAgOiAn5Zy65pmv6ISa5pys5rKh5pyJ6L+U5Zue57uT5p6c77yI57yW6L6R5Zmo6YeM6YeN6L29IGNvY29zLW1jcCDmianlsZXlkI7lj6/pqozor4HvvIknO1xuICAgICAgICAgICAgICAgICAgICB9XG4gICAgICAgICAgICAgICAgfSBjYXRjaCAoZTogYW55KSB7XG4gICAgICAgICAgICAgICAgICAgIHZlcmlmaWVkID0gJ3VuYXZhaWxhYmxlJztcbiAgICAgICAgICAgICAgICAgICAgbm90ZSA9IGU/Lm1lc3NhZ2UgPz8gU3RyaW5nKGUpO1xuICAgICAgICAgICAgICAgIH1cbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIHJlc3VsdHMucHVzaCh7XG4gICAgICAgICAgICAgICAgdXVpZDogcGxhbi51dWlkLFxuICAgICAgICAgICAgICAgIG5vZGVOYW1lOiBwbGFuLm5vZGVOYW1lLFxuICAgICAgICAgICAgICAgIG5vZGVQYXRoOiBwbGFuLm5vZGVQYXRoLFxuICAgICAgICAgICAgICAgIHBhdGg6IHBsYW4ucGF0aCxcbiAgICAgICAgICAgICAgICBjb21wb25lbnQ6IHBsYW4uY29tcG9uZW50LFxuICAgICAgICAgICAgICAgIGNvbXBvbmVudEFtYmlndW91czogcGxhbi5jb21wb25lbnRBbWJpZ3VvdXMgfHwgdW5kZWZpbmVkLFxuICAgICAgICAgICAgICAgIHRhcmdldDogcGxhbi50YXJnZXQsXG4gICAgICAgICAgICAgICAgZXhwZWN0ZWRVdWlkOiBwbGFuLmV4cGVjdGVkVXVpZCxcbiAgICAgICAgICAgICAgICB0eXBlTWlzc2luZzogcGxhbi50eXBlTWlzc2luZyB8fCB1bmRlZmluZWQsXG4gICAgICAgICAgICAgICAgZHVtcDogcGxhbi5kdW1wLFxuICAgICAgICAgICAgICAgIGFjdHVhbCxcbiAgICAgICAgICAgICAgICB2ZXJpZmllZCxcbiAgICAgICAgICAgICAgICAuLi4obm90ZSA/IHsgdmVyaWZ5Tm90ZTogbm90ZSB9IDoge30pLFxuICAgICAgICAgICAgfSk7XG4gICAgICAgIH1cblxuICAgICAgICBjb25zdCBtaXNtYXRjaGVkID0gcmVzdWx0cy5maWx0ZXIoKGl0ZW0pID0+IGl0ZW0udmVyaWZpZWQgPT09IGZhbHNlKTtcbiAgICAgICAgaWYgKG1pc21hdGNoZWQubGVuZ3RoKSB7XG4gICAgICAgICAgICBjb25zdCBsaW5lcyA9IG1pc21hdGNoZWQubWFwKChpdGVtOiBhbnkpID0+XG4gICAgICAgICAgICAgICAgYCR7aXRlbS5ub2RlUGF0aH0gJHtpdGVtLnBhdGh9IOKGkiDmnJ/mnJsgJHtpdGVtLmV4cGVjdGVkVXVpZCA/PyAnbnVsbCd977yM5a6e6ZmFICR7XG4gICAgICAgICAgICAgICAgICAgIGl0ZW0uYWN0dWFsICYmIGl0ZW0uYWN0dWFsLnV1aWQgPyBpdGVtLmFjdHVhbC51dWlkIDogSlNPTi5zdHJpbmdpZnkoaXRlbS5hY3R1YWwpXG4gICAgICAgICAgICAgICAgfWBcbiAgICAgICAgICAgICk7XG4gICAgICAgICAgICB0aHJvdyBuZXcgRXJyb3IoYOe7keWumuW3suaPkOS6pOS9huWbnuivu+S4jeS4gOiHtO+8iOWPr+iDveayoeacieecn+ato+eUn+aViO+8jOWPryBDdHJsK1og5pKk6ZSA5ZCO6YeN6K+V77yJ77yaXFxuJHtsaW5lcy5qb2luKCdcXG4nKX1gKTtcbiAgICAgICAgfVxuXG4gICAgICAgIHJldHVybiB7XG4gICAgICAgICAgICBhcHBsaWVkOiBpdGVtcy5sZW5ndGgsXG4gICAgICAgICAgICBzdWJtaXR0ZWQ6IGl0ZW1zLFxuICAgICAgICAgICAgdmVyaWZpZWRDb3VudDogcmVzdWx0cy5maWx0ZXIoKGl0ZW0pID0+IGl0ZW0udmVyaWZpZWQgPT09IHRydWUpLmxlbmd0aCxcbiAgICAgICAgICAgIHJlc3VsdHMsXG4gICAgICAgIH07XG4gICAgfSxcbn07XG5cbmFzeW5jIGZ1bmN0aW9uIHF1ZXJ5UHJlZmFiTGluayhub2RlVXVpZDogc3RyaW5nKTogUHJvbWlzZTx7IGFzc2V0VXVpZDogc3RyaW5nIHwgbnVsbDsgcm9vdDogYm9vbGVhbiB9PiB7XG4gICAgY29uc3QgbGluayA9IGF3YWl0IChFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0IGFzIGFueSkoU0NFTkUsICdleGVjdXRlLXNjZW5lLXNjcmlwdCcsIHtcbiAgICAgICAgbmFtZTogcGFja2FnZUpTT04ubmFtZSwgbWV0aG9kOiAncHJlZmFiTGluaycsIGFyZ3M6IFtub2RlVXVpZF0sXG4gICAgfSk7XG4gICAgaWYgKHR5cGVvZiBsaW5rPy5yb290ICE9PSAnYm9vbGVhbicpIHRocm93IG5ldyBFcnJvcign5Zy65pmv6L+b56iL5pyq6L+U5Zue6IqC54K555qE6aKE5Yi25L2T5YWz6IGU5L+h5oGvJyk7XG4gICAgcmV0dXJuIGxpbms7XG59XG5cbmFzeW5jIGZ1bmN0aW9uIG92ZXJ3cml0ZVByZWZhYihub2RlVXVpZDogc3RyaW5nLCBhc3NldFV1aWQ6IHN0cmluZywgZmlsZTogc3RyaW5nKTogUHJvbWlzZTx2b2lkPiB7XG4gICAgY29uc3Qgb3JpZ2luYWwgPSBhd2FpdCByZWFkRmlsZShmaWxlKTtcbiAgICBjb25zdCBiZWZvcmUgPSBhd2FpdCBxdWVyeVByZWZhYkxpbmsobm9kZVV1aWQpO1xuICAgIC8vIGdldGRhdGEtcHJlZmFiIOS4jiBsaW5rLXByZWZhYiDmmK8gQ3JlYXRvciAzLjguOCDlnLrmma/pnaLmnb/mj5DkvpvnmoTluo/liJfljJblj4rlrp7kvovpk77mjqXmjqXlj6PjgIJcbiAgICBjb25zdCBkYXRhID0gYXdhaXQgKEVkaXRvci5NZXNzYWdlLnJlcXVlc3QgYXMgYW55KShTQ0VORSwgJ2dldGRhdGEtcHJlZmFiJywgbm9kZVV1aWQpO1xuICAgIGNvbnN0IHBheWxvYWQgPSBkYXRhPy5wcmVmYWJEYXRhID8/IGRhdGE7XG4gICAgY29uc3Qgc2VyaWFsaXplZCA9IHR5cGVvZiBwYXlsb2FkID09PSAnc3RyaW5nJyA/IEpTT04ucGFyc2UocGF5bG9hZCkgOiBwYXlsb2FkO1xuICAgIGNvbnN0IHJvb3RJbmRleCA9IHNlcmlhbGl6ZWQ/LlswXT8uZGF0YT8uX19pZF9fO1xuICAgIGlmICghQXJyYXkuaXNBcnJheShzZXJpYWxpemVkKSB8fCBzZXJpYWxpemVkWzBdPy5fX3R5cGVfXyAhPT0gJ2NjLlByZWZhYicgfHxcbiAgICAgICAgIU51bWJlci5pc0ludGVnZXIocm9vdEluZGV4KSB8fCBzZXJpYWxpemVkW3Jvb3RJbmRleF0/Ll9fdHlwZV9fICE9PSAnY2MuTm9kZScpIHtcbiAgICAgICAgdGhyb3cgbmV3IEVycm9yKCflnLrmma/ov5vnqIvmnKrmj5DkvpvlrozmlbTnmoQgY2MuUHJlZmFiIOW6j+WIl+WMluaVsOaNru+8jOWOn+mihOWItuS9k+acquS/ruaUuScpO1xuICAgIH1cbiAgICBjb25zdCBuZXh0ID0gQnVmZmVyLmZyb20odHlwZW9mIHBheWxvYWQgPT09ICdzdHJpbmcnID8gcGF5bG9hZCA6IEpTT04uc3RyaW5naWZ5KHNlcmlhbGl6ZWQsIG51bGwsIDIpKTtcbiAgICBhd2FpdCB3aXRoQXNzZXRSb2xsYmFjayhmaWxlLCBhc3NldFV1aWQsIG9yaWdpbmFsLCBuZXh0LCBhc3luYyAoKSA9PiB7XG4gICAgICAgIGlmIChiZWZvcmUucm9vdCAmJiBiZWZvcmUuYXNzZXRVdWlkID09PSBhc3NldFV1aWQpIHtcbiAgICAgICAgICAgIC8vIOWOn+eUn+W6lOeUqOS/neeVmeWunuS+iyBvdmVycmlkZXMg5a+55bqU55qE6IqC54K55Y+K57uE5Lu2IGZpbGVJZOOAglxuICAgICAgICAgICAgaWYgKCFhd2FpdCAoRWRpdG9yLk1lc3NhZ2UucmVxdWVzdCBhcyBhbnkpKFNDRU5FLCAnYXBwbHktcHJlZmFiJywgbm9kZVV1aWQpKSB7XG4gICAgICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKCfnvJbovpHlmajmnKrog73lupTnlKjpooTliLbkvZPlrp7kvosnKTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgfSBlbHNlIHtcbiAgICAgICAgICAgIGlmICghbmV4dC5lcXVhbHMob3JpZ2luYWwpKSBhd2FpdCBzYXZlRXhpc3RpbmdBc3NldChmaWxlLCBhc3NldFV1aWQsIG5leHQpO1xuICAgICAgICAgICAgY29uc3QgbGlua2VkID0gYXdhaXQgKEVkaXRvci5NZXNzYWdlLnJlcXVlc3QgYXMgYW55KShTQ0VORSwgJ2xpbmstcHJlZmFiJywgbm9kZVV1aWQsIGFzc2V0VXVpZCk7XG4gICAgICAgICAgICBpZiAobGlua2VkID09PSBmYWxzZSkgdGhyb3cgbmV3IEVycm9yKCfnvJbovpHlmajmi5Lnu53lsIboioLngrnlhbPogZTliLDnm67moIfpooTliLbkvZMnKTtcbiAgICAgICAgfVxuICAgICAgICBjb25zdCBhZnRlciA9IGF3YWl0IHF1ZXJ5UHJlZmFiTGluayhub2RlVXVpZCk7XG4gICAgICAgIGlmICghYWZ0ZXIucm9vdCB8fCBhZnRlci5hc3NldFV1aWQgIT09IGFzc2V0VXVpZCkgdGhyb3cgbmV3IEVycm9yKCfmnKrnoa7orqToioLngrnkuI7ljp/pooTliLbkvZMgVVVJRCDnmoTlhbPogZQnKTtcbiAgICB9KTtcbn1cblxuY29uc3Qgbm9kZUNyZWF0ZVByZWZhYjogT3BlcmF0aW9uRGVmaW5pdGlvbiA9IHtcbiAgICBuYW1lOiAnbm9kZS5jcmVhdGVQcmVmYWInLFxuICAgIHRpdGxlOiAn5L+d5a2Y6IqC54K55Li66aKE5Yi25L2TJyxcbiAgICBkZXNjcmlwdGlvbjpcbiAgICAgICAgJ+aKiuWcuuaZr+iKgueCue+8iOWQq+aVtOajteWtkOagke+8ieS/neWtmOS4uiAucHJlZmFiIOi1hOa6kO+8iHNjZW5lL2NyZWF0ZS1wcmVmYWLvvIzoh6rliqjov5sgdW5kb++8ie+8jCcgK1xuICAgICAgICAn6IqC54K55pys6Lqr5Lya5Y+Y5oiQ6aKE5Yi25L2T5a6e5L6L44CCdXJsIOeVmeepuuWImeWtmOWIsCBkYjovL2Fzc2V0cy9wcmVmYWJzLzzoioLngrnlkI0+LnByZWZhYu+8jCcgK1xuICAgICAgICAn55uu5qCH55uu5b2V5LiN5a2Y5Zyo5pe26Ieq5Yqo5Yib5bu644CCJyxcbiAgICBwYXJhbXM6IHtcbiAgICAgICAgbm9kZTogJ+iKgueCuSB1dWlk77yM55WZ56m65YiZ55So5b2T5YmN6YCJ5Lit6IqC54K5JyxcbiAgICAgICAgdXJsOiAn55uu5qCH6Lev5b6E77yM5aaCIGRiOi8vYXNzZXRzL3ByZWZhYnMvQ2FyZHMucHJlZmFiJyxcbiAgICAgICAgb3ZlcndyaXRlOiAn5ZCM5ZCNIC5wcmVmYWIg5bey5a2Y5Zyo5pe25piv5ZCm5L+d55WZ6LWE5rqQIFVVSUQg5bm26KaG55uW77yM6buY6K6kIGZhbHNlJyxcbiAgICB9LFxuICAgIHNjaGVtYToge1xuICAgICAgICB0eXBlOiAnb2JqZWN0JyxcbiAgICAgICAgcHJvcGVydGllczoge1xuICAgICAgICAgICAgbm9kZTogeyB0eXBlOiAnc3RyaW5nJywgZGVzY3JpcHRpb246ICfoioLngrkgdXVpZO+8jOeVmeepuuWImeeUqOW9k+WJjemAieS4reiKgueCuScgfSxcbiAgICAgICAgICAgIHVybDogeyB0eXBlOiAnc3RyaW5nJywgZGVzY3JpcHRpb246ICfnm67moIfot6/lvoQgZGI6Ly9hc3NldHMvLi4uLnByZWZhYu+8jOeVmeepuuWImeeUqCBkYjovL2Fzc2V0cy9wcmVmYWJzLzzoioLngrnlkI0+LnByZWZhYicgfSxcbiAgICAgICAgICAgIG92ZXJ3cml0ZTogeyB0eXBlOiAnYm9vbGVhbicsIGRlc2NyaXB0aW9uOiAn5ZCM5ZCN6LWE5rqQ5bey5a2Y5Zyo5pe25piv5ZCm5L+d55WZ6LWE5rqQIFVVSUQg5bm26KaG55uWJyB9LFxuICAgICAgICB9LFxuICAgICAgICBhZGRpdGlvbmFsUHJvcGVydGllczogZmFsc2UsXG4gICAgfSxcbiAgICBhc3luYyBydW4ocGFyYW1zKSB7XG4gICAgICAgIGxldCBub2RlVXVpZCA9IHBpY2tTdHJpbmcocGFyYW1zLCAnbm9kZScsICcnKS50cmltKCk7XG4gICAgICAgIGxldCBzb3VyY2UgPSAncGFyYW1zJztcbiAgICAgICAgaWYgKCFub2RlVXVpZCkge1xuICAgICAgICAgICAgbm9kZVV1aWQgPSBnZXRTZWxlY3RlZE5vZGVVdWlkcygpWzBdIHx8ICcnO1xuICAgICAgICAgICAgc291cmNlID0gJ3NlbGVjdGlvbic7XG4gICAgICAgIH1cbiAgICAgICAgaWYgKCFub2RlVXVpZCkge1xuICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKCfmsqHmnInmjIflrproioLngrnvvIzkuZ/msqHmnInpgInkuK3ku7vkvZXoioLngrknKTtcbiAgICAgICAgfVxuXG4gICAgICAgIGNvbnN0IHRyZWU6IGFueSA9IGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoU0NFTkUsICdxdWVyeS1ub2RlLXRyZWUnKTtcbiAgICAgICAgY29uc3QgdGFyZ2V0ID0gZmluZE5vZGVJblRyZWUodHJlZSwgbm9kZVV1aWQpO1xuICAgICAgICBpZiAoIXRhcmdldCkge1xuICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKGDlnLrmma/ph4zmib7kuI3liLDoioLngrk6ICR7bm9kZVV1aWR9YCk7XG4gICAgICAgIH1cbiAgICAgICAgY29uc3Qgc2NlbmVSb290VXVpZCA9IGR1bXBWYWx1ZTxzdHJpbmc+KHRyZWU/LnV1aWQsICcnKTtcbiAgICAgICAgaWYgKHNjZW5lUm9vdFV1aWQgJiYgc2NlbmVSb290VXVpZCA9PT0gbm9kZVV1aWQpIHtcbiAgICAgICAgICAgIHRocm93IG5ldyBFcnJvcign5LiN6IO95oqK5Zy65pmv5qC55L+d5a2Y5Li66aKE5Yi25L2T77yM6K+35oyH5a6a5a6D55qE5p+Q5Liq5a2Q6IqC54K5Jyk7XG4gICAgICAgIH1cbiAgICAgICAgY29uc3Qgbm9kZU5hbWUgPSBkdW1wVmFsdWU8c3RyaW5nPih0YXJnZXQubmFtZSwgJycpO1xuXG4gICAgICAgIGxldCB1cmwgPSBwaWNrU3RyaW5nKHBhcmFtcywgJ3VybCcsICcnKS50cmltKCk7XG4gICAgICAgIGlmICghdXJsKSB7XG4gICAgICAgICAgICBpZiAoIW5vZGVOYW1lKSB7XG4gICAgICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKCfoioLngrnmsqHmnInlkI3lrZfvvIzml6Dms5Xmjqjlr7zpu5jorqTot6/lvoTvvIzor7fmmL7lvI/kvKAgdXJsJyk7XG4gICAgICAgICAgICB9XG4gICAgICAgICAgICB1cmwgPSBgZGI6Ly9hc3NldHMvcHJlZmFicy8ke25vZGVOYW1lfS5wcmVmYWJgO1xuICAgICAgICB9XG4gICAgICAgIGlmICghdXJsLnN0YXJ0c1dpdGgoJ2RiOi8vYXNzZXRzLycpKSB7XG4gICAgICAgICAgICB0aHJvdyBuZXcgRXJyb3IoYHVybCDlv4XpobvkvY3kuo4gZGI6Ly9hc3NldHMvIOS4izogJHt1cmx9YCk7XG4gICAgICAgIH1cbiAgICAgICAgaWYgKCF1cmwuZW5kc1dpdGgoJy5wcmVmYWInKSkge1xuICAgICAgICAgICAgdXJsID0gYCR7dXJsfS5wcmVmYWJgO1xuICAgICAgICB9XG5cbiAgICAgICAgLy8g6YCQ57qn56Gu5L+d54i255uu5b2V5a2Y5Zyo77yIY3JlYXRlLWFzc2V0IOeahCBzb3VyY2Ug5LygIG51bGwg5Y2z5Yib5bu655uu5b2V77yJXG4gICAgICAgIGNvbnN0IGZvbGRlclNlZ21lbnRzID0gdXJsLnNsaWNlKCdkYjovL2Fzc2V0cy8nLmxlbmd0aCkuc3BsaXQoJy8nKS5zbGljZSgwLCAtMSk7XG4gICAgICAgIGxldCBmb2xkZXJVcmwgPSAnZGI6Ly9hc3NldHMnO1xuICAgICAgICBjb25zdCBjcmVhdGVkRm9sZGVyczogc3RyaW5nW10gPSBbXTtcbiAgICAgICAgZm9yIChjb25zdCBzZWdtZW50IG9mIGZvbGRlclNlZ21lbnRzKSB7XG4gICAgICAgICAgICBpZiAoIXNlZ21lbnQpIGNvbnRpbnVlO1xuICAgICAgICAgICAgZm9sZGVyVXJsID0gYCR7Zm9sZGVyVXJsfS8ke3NlZ21lbnR9YDtcbiAgICAgICAgICAgIGNvbnN0IGV4aXN0cyA9IGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoQVNTRVRfREIsICdxdWVyeS1hc3NldC1pbmZvJywgZm9sZGVyVXJsKTtcbiAgICAgICAgICAgIGlmICghZXhpc3RzKSB7XG4gICAgICAgICAgICAgICAgY29uc3QgY3JlYXRlZCA9IGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoQVNTRVRfREIsICdjcmVhdGUtYXNzZXQnLCBmb2xkZXJVcmwsIG51bGwpO1xuICAgICAgICAgICAgICAgIGlmICghY3JlYXRlZCkge1xuICAgICAgICAgICAgICAgICAgICB0aHJvdyBuZXcgRXJyb3IoYOWIm+W7uuebruW9leWksei0pTogJHtmb2xkZXJVcmx9YCk7XG4gICAgICAgICAgICAgICAgfVxuICAgICAgICAgICAgICAgIGNyZWF0ZWRGb2xkZXJzLnB1c2goZm9sZGVyVXJsKTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgfVxuXG4gICAgICAgIGNvbnN0IGZpbGUgPSBkYlVybFRvQWJzKHVybCk7XG4gICAgICAgIHJldHVybiB3aXRoQXNzZXRXcml0ZShmaWxlLCBhc3luYyAoKSA9PiB7XG4gICAgICAgICAgICBjb25zdCBleGlzdGluZyA9IGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoQVNTRVRfREIsICdxdWVyeS1hc3NldC1pbmZvJywgdXJsKTtcbiAgICAgICAgICAgIGxldCBwcmVmYWJVdWlkOiBzdHJpbmc7XG4gICAgICAgICAgICBpZiAoZXhpc3RpbmcpIHtcbiAgICAgICAgICAgICAgICBpZiAocGFyYW1zPy5vdmVyd3JpdGUgIT09IHRydWUpIHRocm93IG5ldyBFcnJvcihg6aKE5Yi25L2T5bey5a2Y5ZyoOiAke3VybH3vvIjlj6/kvKAgb3ZlcndyaXRlPXRydWUg6KaG55uW77yJYCk7XG4gICAgICAgICAgICAgICAgaWYgKGV4aXN0aW5nLnR5cGUgIT09ICdjYy5QcmVmYWInICYmIGV4aXN0aW5nLmltcG9ydGVyICE9PSAncHJlZmFiJykge1xuICAgICAgICAgICAgICAgICAgICB0aHJvdyBuZXcgRXJyb3IoYOebruagh+S4jeaYr+mihOWItuS9kzogJHt1cmx9YCk7XG4gICAgICAgICAgICAgICAgfVxuICAgICAgICAgICAgICAgIGF3YWl0IG92ZXJ3cml0ZVByZWZhYihub2RlVXVpZCwgZXhpc3RpbmcudXVpZCwgZmlsZSk7XG4gICAgICAgICAgICAgICAgcHJlZmFiVXVpZCA9IGV4aXN0aW5nLnV1aWQ7XG4gICAgICAgICAgICB9IGVsc2Uge1xuICAgICAgICAgICAgICAgIHByZWZhYlV1aWQgPSBhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KFNDRU5FLCAnY3JlYXRlLXByZWZhYicsIG5vZGVVdWlkLCB1cmwpO1xuICAgICAgICAgICAgICAgIGlmICghcHJlZmFiVXVpZCkgdGhyb3cgbmV3IEVycm9yKGBjcmVhdGUtcHJlZmFiIOayoeaciei/lOWbnui1hOa6kCB1dWlkOiAke3VybH1gKTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIHJldHVybiB7IG5vZGU6IG5vZGVVdWlkLCBub2RlTmFtZSwgdXJsLCBwcmVmYWJVdWlkLCBjcmVhdGVkRm9sZGVycywgc291cmNlIH07XG4gICAgICAgIH0pO1xuICAgIH0sXG59O1xuXG5jb25zdCBwcmVmYWJPcGVuOiBPcGVyYXRpb25EZWZpbml0aW9uID0ge1xuICAgIG5hbWU6ICdwcmVmYWIub3BlbicsXG4gICAgdGl0bGU6ICfmiZPlvIDpooTliLbkvZMnLFxuICAgICAgICBkZXNjcmlwdGlvbjpcbiAgICAgICAgICAgICfov5vlhaXpooTliLbkvZPnvJbovpHmqKHlvI/vvIjnrYnku7fotYTmupDnrqHnkIblmajph4zlj4zlh7sgLnByZWZhYu+8ieOAguaZrumAmuWcuuaZr+S4i+WFiOS/neWtmOW9k+WJjeWcuuaZr+mBv+WFjeW8ueeql++8jCcgK1xuICAgICAgICAgICAgJ+WGjei1sCBhc3NldC1kYi9vcGVuLWFzc2V0IOW5tui9ruivouehruiupOW9k+WJjee8lui+keaWh+aho+WIh+aNouWujOaIkOOAgicgK1xuICAgICAgICAgICAgJ+iLpeW3suWkhOS6juWPpuS4gOS4qumihOWItuS9k+eahOe8lui+keaooeW8j+S8muebtOaOpeaKpemUme+8iHNjZW5lL3NhdmUtc2NlbmUg5a+56aKE5Yi25L2T5paH5qGj5peg5pWI44CB5YiH5o2i5Y+v6IO95by544CM5piv5ZCm5L+d5a2Y44CN5a+56K+d5qGG77yJ77yM56Gu6K6k5YyF6KO55Zy65pmv5peg5pyq5L+d5a2Y5L+u5pS55pe25Y+v5LygIGFzc3VtZUNsZWFuPXRydWUg6Lez6L+H5qOA5p+l44CCJyArXG4gICAgICAgICAgICAn5rOo5oSP77yac2NlbmUvb3Blbi1zY2VuZSDlr7kgcHJlZmFiIHV1aWQg5peg5pWI77yI5Lya6KKr5b+955Wl77yJ77ybc2NlbmUub3BlbiDkuZ/kuI3opoHnlKjigJTigJTlroPlhoXpg6jlhYggbG9hZC1lbXB0eS1zY2VuZe+8jOS8muS6p+eUn+aXoOagh+mimOWcuuaZr+i/m+iAjOW8ueOAjOS/neWtmOOAjeWvueivneahhuOAgicsXG4gICAgcGFyYW1zOiB7XG4gICAgICAgIHVybDogJ+mihOWItuS9kyBkYjovLyDot6/lvoTmiJYgdXVpZO+8jOWmgiBkYjovL2Fzc2V0cy9wcmVmYWJzL0Zvby5wcmVmYWInLFxuICAgICAgICBzYXZlQ3VycmVudDogJ+i/m+WFpeWJjeaYr+WQpuS/neWtmOW9k+WJjeWcuuaZr++8jOm7mOiupCB0cnVlJyxcbiAgICAgICAgYXNzdW1lQ2xlYW46ICflt7LlpITkuo7pooTliLbkvZPnvJbovpHmqKHlvI/ml7bmmK/lkKbot7Pov4flronlhajmo4Dmn6Xnu6fnu63liIfmjaLvvIjku4XpmZDnoa7orqTlvZPliY3pooTliLbkvZPml6DmnKrkv53lrZjkv67mlLnvvInvvIzpu5jorqQgZmFsc2UnLFxuICAgICAgICB0aW1lb3V0OiAn562J5b6F6L+b5YWl6aKE5Yi25L2T57yW6L6R5qih5byP55qE6LaF5pe25q+r56eS77yM6buY6K6kIDMwMDAwJyxcbiAgICB9LFxuICAgIHNjaGVtYToge1xuICAgICAgICB0eXBlOiAnb2JqZWN0JyxcbiAgICAgICAgcHJvcGVydGllczoge1xuICAgICAgICAgICAgdXJsOiB7IHR5cGU6ICdzdHJpbmcnLCBkZXNjcmlwdGlvbjogJ+mihOWItuS9kyBkYjovLyDot6/lvoTmiJYgdXVpZCcgfSxcbiAgICAgICAgICAgIHNhdmVDdXJyZW50OiB7IHR5cGU6ICdib29sZWFuJywgZGVzY3JpcHRpb246ICfpu5jorqQgdHJ1ZScgfSxcbiAgICAgICAgICAgIGFzc3VtZUNsZWFuOiB7IHR5cGU6ICdib29sZWFuJywgZGVzY3JpcHRpb246ICfpooTliLbkvZPnvJbovpHmqKHlvI/kuIvot7Pov4flronlhajmo4Dmn6XvvIzpu5jorqQgZmFsc2UnIH0sXG4gICAgICAgICAgICB0aW1lb3V0OiB7IHR5cGU6ICdpbnRlZ2VyJywgbWluaW11bTogMTAwMCwgbWF4aW11bTogMTIwMDAwLCBkZXNjcmlwdGlvbjogJ+m7mOiupCAzMDAwMCcgfSxcbiAgICAgICAgfSxcbiAgICAgICAgcmVxdWlyZWQ6IFsndXJsJ10sXG4gICAgICAgIGFkZGl0aW9uYWxQcm9wZXJ0aWVzOiBmYWxzZSxcbiAgICB9LFxuICAgIGFzeW5jIHJ1bihwYXJhbXMpIHtcbiAgICAgICAgY29uc3QgdXJsID0gcGlja1N0cmluZyhwYXJhbXMsICd1cmwnLCAnJykudHJpbSgpO1xuICAgICAgICBpZiAoIXVybCkgdGhyb3cgbmV3IEVycm9yKCflv4XpobvmjIflrpogdXJs77yIZGI6Ly8g6Lev5b6E5oiWIHV1aWTvvIknKTtcbiAgICAgICAgbGV0IHV1aWQgPSB1cmw7XG4gICAgICAgIGlmICh1cmwuc3RhcnRzV2l0aCgnZGI6Ly8nKSkge1xuICAgICAgICAgICAgY29uc3QgaW5mbzogYW55ID0gYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChBU1NFVF9EQiwgJ3F1ZXJ5LWFzc2V0LWluZm8nLCB1cmwpO1xuICAgICAgICAgICAgaWYgKCFpbmZvIHx8ICFpbmZvLnV1aWQpIHRocm93IG5ldyBFcnJvcihg5om+5LiN5Yiw6aKE5Yi25L2T6LWE5LqnOiAke3VybH1gKTtcbiAgICAgICAgICAgIGlmIChpbmZvLnR5cGUgJiYgaW5mby50eXBlICE9PSAncHJlZmFiJyAmJiBpbmZvLnR5cGUgIT09ICdjYy5QcmVmYWInKSB7XG4gICAgICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKGDnm67moIfkuI3mmK/pooTliLbkvZPvvIgke2luZm8udHlwZX3vvIk6ICR7aW5mby51cmwgfHwgdXJsfWApO1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgdXVpZCA9IFN0cmluZyhpbmZvLnV1aWQpO1xuICAgICAgICB9XG4gICAgICAgIC8vIOW3suWkhOS6jumihOWItuS9k+e8lui+keaooeW8j+aXtuebtOaOpeWwneivlSBvcGVuLWFzc2V0IOWIh+aNou+8iHByZWZhYuKGknByZWZhYiDmnKrlhYXliIbpqozor4HvvIzlpLHotKXotbDotoXml7bmj5DnpLrvvIlcbiAgICAgICAgY29uc3QgbW9kZSA9IGF3YWl0IGRldGVjdFByZWZhYk1vZGUoKTtcbiAgICAgICAgaWYgKG1vZGUuaW5QcmVmYWJNb2RlKSB7XG4gICAgICAgICAgICBpZiAocGFyYW1zPy5hc3N1bWVDbGVhbiAhPT0gdHJ1ZSkge1xuICAgICAgICAgICAgICAgIHRocm93IHByZWZhYk1vZGVCbG9ja2VkRXJyb3IobW9kZS5wcmVmYWJOYW1lLCBg5omT5byA6aKE5Yi25L2TICR7dXJsfWApO1xuICAgICAgICAgICAgfVxuICAgICAgICB9XG4gICAgICAgIGlmIChwYXJhbXM/LnNhdmVDdXJyZW50ICE9PSBmYWxzZSAmJiAhbW9kZS5pblByZWZhYk1vZGUpIHtcbiAgICAgICAgICAgIHRyeSB7XG4gICAgICAgICAgICAgICAgYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChTQ0VORSwgJ3NhdmUtc2NlbmUnKTtcbiAgICAgICAgICAgIH0gY2F0Y2ggKGUpIHtcbiAgICAgICAgICAgICAgICAvLyDkv53lrZjlpLHotKXkuI3pmLvmlq3vvIjml6DmoIfpopjmnKrkv53lrZjlnLrmma/kvJrlvLnlr7nor53moYbvvIzkurrlt6XlpITnkIblkI7ova7or6Lnu6fnu63vvIlcbiAgICAgICAgICAgIH1cbiAgICAgICAgfVxuICAgICAgICAvLyBzY2VuZS9vcGVuLXNjZW5lIOWvuSBwcmVmYWIgdXVpZCDml6DmlYjvvIjlrp7mtYvooqvlv73nlaXjgIHlnLrmma/kuI3liIfmjaLvvInvvJtcbiAgICAgICAgLy8g5omT5byA6aKE5Yi25L2T55qE5q2j56Gu6YCa6YGT5pivIGFzc2V0LWRiL29wZW4tYXNzZXTvvIjnrYnku7fotYTmupDnrqHnkIblmajlj4zlh7vvvInjgIJcbiAgICAgICAgLy8g5rOo5oSPIHF1ZXJ5LWN1cnJlbnQtc2NlbmUg5Zyo6aKE5Yi25L2T5qih5byP5LiL5LuN6L+U5Zue5Zy65pmv6aG1562+IHV1aWTvvIzkuI3lj43mmKDnvJbovpHkuK3nmoTmlofmoaPvvJtcbiAgICAgICAgLy8g6KaB55SoIHF1ZXJ5LW5vZGUtdHJlZSDnmoTmoLkgdXVpZOKAlOKAlOmihOWItuS9k+aooeW8j+S4i+aWh+aho+aYr+WMheS6huS4gOWxgueahOS4tOaXtuWcuuaZr1xuICAgICAgICAvLyDvvIg85ZCN5a2XPi1zY2VuZe+8jOagueS4i+aciSBzaG91bGRfaGlkZV9pbl9oaWVyYXJjaHnvvInvvIzmiJDlip/liKTlrpogPSDmoLkgdXVpZCDnm7jlr7nmiZPlvIDliY3lj5jljJbvvIjov57nu63kuKTmrKHor7vliLDmiY3nrpfnqLPlrprvvIlcbiAgICAgICAgY29uc3QgdGltZW91dCA9IHBpY2tOdW1iZXIocGFyYW1zLCAndGltZW91dCcsIDMwMDAwKSB8fCAzMDAwMDtcbiAgICAgICAgY29uc3Qgc3dpdGNoZWQgPSBhd2FpdCBvcGVuQXNzZXRBbmRQb2xsKHV1aWQsIHRpbWVvdXQpO1xuICAgICAgICBjb25zdCByZXN1bHQ6IGFueSA9IHsgb3BlbmVkOiBzd2l0Y2hlZC5vcGVuZWQsIHByZWZhYlV1aWQ6IHV1aWQsIGZyb21TY2VuZTogc3dpdGNoZWQuZnJvbSB8fCBudWxsLCBjdXJyZW50U2NlbmU6IHN3aXRjaGVkLmN1cnJlbnQgfHwgbnVsbCwgcmVxdWVzdGVkOiB0cnVlIH07XG4gICAgICAgIGlmICghcmVzdWx0Lm9wZW5lZCkge1xuICAgICAgICAgICAgcmVzdWx0LmhpbnQgPSAn6LaF5pe25pyq5YiH5o2i5paH5qGj77ya5Y+v6IO95b2T5YmN5bey5aSE5LqO6K+l6aKE5Yi25L2T55qE57yW6L6R5qih5byP77yM5oiW5b2T5YmN5piv5peg5qCH6aKY5pyq5L+d5a2Y5Zy65pmv5pe257yW6L6R5Zmo5by55LqG5L+d5a2Y5a+56K+d5qGG77yI5aSE55CG5ZCO6YeN6K+V77yJJztcbiAgICAgICAgfVxuICAgICAgICByZXR1cm4gcmVzdWx0O1xuICAgIH0sXG59O1xuXG5jb25zdCBzY2VuZVNhdmU6IE9wZXJhdGlvbkRlZmluaXRpb24gPSB7XG4gICAgbmFtZTogJ3NjZW5lLnNhdmUnLFxuICAgIHRpdGxlOiAn5L+d5a2Y5Zy65pmvJyxcbiAgICBkZXNjcmlwdGlvbjpcbiAgICAgICAgJ+mAmui/hyBzY2VuZS9zYXZlLXNjZW5lIOS/neWtmOW9k+WJjeWcuuaZr++8jOi/lOWbnuS/neWtmOe7k+aenOOAgicgK1xuICAgICAgICAn6aKE5Yi25L2T57yW6L6R5qih5byP5LiL5Lya55u05o6l5oql6ZSZ5ouS57ud77yI6K+l5qih5byP5LiL5L+d5a2Y5piv55uy55qE77yacXVlcnktZGlydHkg5oGSIGZhbHNl44CBc2F2ZS1zY2VuZSDov5Tlm54gbnVsbO+8jOi/mOWPr+iDveWgteWcqOOAjOaYr+WQpuS/neWtmOOAjeWvueivneahhuS4iu+8ie+8jOivt+WFiOS6uuW3peS/neWtmC/lhbPpl63pooTliLbkvZPpobXnrb4nLFxuICAgIHBhcmFtczoge30sXG4gICAgc2NoZW1hOiBub1BhcmFtcygpLFxuICAgIGFzeW5jIHJ1bigpIHtcbiAgICAgICAgLy8g6aKE5Yi25L2T57yW6L6R5qih5byP5LiL5L+d5a2Y5piv55uy55qE77yacXVlcnktZGlydHkg5oGSIGZhbHNl44CBc2F2ZS1zY2VuZSDov5Tlm54gbnVsbO+8jFxuICAgICAgICAvLyDov5jlj6/og73ooqvjgIzmmK/lkKbkv53lrZjjgI3lr7nor53moYbloLXkvY/vvIgyMDI2LTEwIOW7uiBycHMuc2NlbmUg5pe25a6e5rWL5aC15LqGIDI0IOenkuebtOWIsOS6uuW3peWPlua2iO+8ie+8jOebtOaOpeaLkue7nVxuICAgICAgICBjb25zdCBtb2RlID0gYXdhaXQgZGV0ZWN0UHJlZmFiTW9kZSgpO1xuICAgICAgICBpZiAobW9kZS5pblByZWZhYk1vZGUpIHtcbiAgICAgICAgICAgIHRocm93IHByZWZhYk1vZGVCbG9ja2VkRXJyb3IobW9kZS5wcmVmYWJOYW1lLCAn5L+d5a2Y5b2T5YmN5Zy65pmvJyk7XG4gICAgICAgIH1cbiAgICAgICAgY29uc3QgZGlydHlCZWZvcmUgPSBhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KFNDRU5FLCAncXVlcnktZGlydHknKTtcbiAgICAgICAgLy8g5rOo5oSP77yaMy44Ljgg55qEIHNhdmUtc2NlbmUg6L+U5Zue55qE5piv5Zy65pmvIHV1aWTvvIzkuI3mmK8gZGI6Ly8g6Lev5b6EXG4gICAgICAgIGNvbnN0IHNjZW5lVXVpZCA9IGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoU0NFTkUsICdzYXZlLXNjZW5lJyk7XG4gICAgICAgIGNvbnN0IGRpcnR5QWZ0ZXIgPSBhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KFNDRU5FLCAncXVlcnktZGlydHknKTtcbiAgICAgICAgbGV0IHVybDogc3RyaW5nIHwgbnVsbCA9IG51bGw7XG4gICAgICAgIGlmIChzY2VuZVV1aWQpIHtcbiAgICAgICAgICAgIHRyeSB7XG4gICAgICAgICAgICAgICAgdXJsID0gYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChBU1NFVF9EQiwgJ3F1ZXJ5LXBhdGgnLCBzY2VuZVV1aWQpO1xuICAgICAgICAgICAgfSBjYXRjaCAoZSkge1xuICAgICAgICAgICAgICAgIHVybCA9IG51bGw7XG4gICAgICAgICAgICB9XG4gICAgICAgIH1cbiAgICAgICAgcmV0dXJuIHsgZGlydHlCZWZvcmUsIGRpcnR5QWZ0ZXIsIHNjZW5lVXVpZDogc2NlbmVVdWlkIHx8IG51bGwsIHVybDogdXJsIHx8IG51bGwgfTtcbiAgICB9LFxufTtcblxuY29uc3QgYXNzZXRMaXN0OiBPcGVyYXRpb25EZWZpbml0aW9uID0ge1xuICAgIG5hbWU6ICdhc3NldC5saXN0JyxcbiAgICB0aXRsZTogJ+i1hOa6kOWIl+ihqCcsXG4gICAgZGVzY3JpcHRpb246ICfpgJrov4cgYXNzZXQtZGIvcXVlcnktYXNzZXRzIOWIl+WHuumhueebrui1hOa6kCcsXG4gICAgcGFyYW1zOiB7XG4gICAgICAgIHBhdHRlcm46ICfot6/lvoTljLnphY3vvIzpu5jorqQgZGI6Ly9hc3NldHMvKionLFxuICAgICAgICBsaW1pdDogJ+acgOWkmui/lOWbnuadoeaVsO+8jOm7mOiupCA1MCcsXG4gICAgfSxcbiAgICBzY2hlbWE6IHtcbiAgICAgICAgdHlwZTogJ29iamVjdCcsXG4gICAgICAgIHByb3BlcnRpZXM6IHtcbiAgICAgICAgICAgIHBhdHRlcm46IHsgdHlwZTogJ3N0cmluZycsIGRlc2NyaXB0aW9uOiAn6Lev5b6E5Yy56YWN77yIZ2xvYnPvvInvvIzpu5jorqQgZGI6Ly9hc3NldHMvKionIH0sXG4gICAgICAgICAgICBsaW1pdDogeyB0eXBlOiAnbnVtYmVyJywgZGVzY3JpcHRpb246ICfmnIDlpJrov5Tlm57mnaHmlbDvvIzpu5jorqQgNTAnIH0sXG4gICAgICAgIH0sXG4gICAgICAgIGFkZGl0aW9uYWxQcm9wZXJ0aWVzOiBmYWxzZSxcbiAgICB9LFxuICAgIGFzeW5jIHJ1bihwYXJhbXMpIHtcbiAgICAgICAgY29uc3QgcGF0dGVybiA9IHBpY2tTdHJpbmcocGFyYW1zLCAncGF0dGVybicsICcnKSB8fCAnZGI6Ly9hc3NldHMvKionO1xuICAgICAgICBjb25zdCBsaW1pdCA9IHBpY2tOdW1iZXIocGFyYW1zLCAnbGltaXQnLCA1MCkgfHwgNTA7XG4gICAgICAgIGNvbnN0IGFzc2V0czogYW55W10gPSBhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KEFTU0VUX0RCLCAncXVlcnktYXNzZXRzJywgeyBwYXR0ZXJuIH0pO1xuICAgICAgICBjb25zdCBsaXN0ID0gKGFzc2V0cyB8fCBbXSkuc2xpY2UoMCwgbGltaXQpLm1hcCgoYXNzZXQ6IGFueSkgPT4gKHtcbiAgICAgICAgICAgIHVybDogYXNzZXQudXJsLFxuICAgICAgICAgICAgdXVpZDogYXNzZXQudXVpZCxcbiAgICAgICAgICAgIHR5cGU6IGFzc2V0LnR5cGUsXG4gICAgICAgICAgICBmaWxlOiBhc3NldC5maWxlLFxuICAgICAgICB9KSk7XG4gICAgICAgIHJldHVybiB7IHBhdHRlcm4sIHRvdGFsOiAoYXNzZXRzIHx8IFtdKS5sZW5ndGgsIGxpc3RlZDogbGlzdC5sZW5ndGgsIGFzc2V0czogbGlzdCB9O1xuICAgIH0sXG59O1xuXG5jb25zdCBhc3NldERlbGV0ZTogT3BlcmF0aW9uRGVmaW5pdGlvbiA9IHtcbiAgICBuYW1lOiAnYXNzZXQuZGVsZXRlJyxcbiAgICB0aXRsZTogJ+WIoOmZpOi1hOa6kCcsXG4gICAgZGVzY3JpcHRpb246ICfliKDpmaQgYXNzZXRzIOS4i+eahOi1hOa6kO+8iOiEmuacrCAvIOmihOWItuS9kyAvIOi0tOWbvuetie+8ie+8jOS8oCB1dWlkIOaIliBkYjovLyDot6/lvoQnLFxuICAgIHBhcmFtczoge1xuICAgICAgICB1dWlkOiAn6LWE5rqQIHV1aWQnLFxuICAgICAgICB1cmw6ICfotYTmupDot6/lvoTvvIzlpoIgZGI6Ly9hc3NldHMvc2NyaXB0cy9QbGF5ZXIudHMnLFxuICAgIH0sXG4gICAgc2NoZW1hOiB7XG4gICAgICAgIHR5cGU6ICdvYmplY3QnLFxuICAgICAgICBwcm9wZXJ0aWVzOiB7XG4gICAgICAgICAgICB1dWlkOiB7IHR5cGU6ICdzdHJpbmcnLCBkZXNjcmlwdGlvbjogJ+i1hOa6kCB1dWlkJyB9LFxuICAgICAgICAgICAgdXJsOiB7IHR5cGU6ICdzdHJpbmcnLCBkZXNjcmlwdGlvbjogJ+i1hOa6kOi3r+W+hCBkYjovLy4uLicgfSxcbiAgICAgICAgfSxcbiAgICAgICAgYWRkaXRpb25hbFByb3BlcnRpZXM6IGZhbHNlLFxuICAgIH0sXG4gICAgYXN5bmMgcnVuKHBhcmFtcykge1xuICAgICAgICBjb25zdCB1dWlkID0gcGlja1N0cmluZyhwYXJhbXMsICd1dWlkJywgJycpLnRyaW0oKTtcbiAgICAgICAgY29uc3QgdXJsID0gcGlja1N0cmluZyhwYXJhbXMsICd1cmwnLCAnJykudHJpbSgpO1xuICAgICAgICBpZiAoIXV1aWQgJiYgIXVybCkge1xuICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKCflv4XpobvmjIflrpogdXVpZCDmiJYgdXJsJyk7XG4gICAgICAgIH1cblxuICAgICAgICBsZXQgdGFyZ2V0ID0gdXVpZDtcbiAgICAgICAgaWYgKCF0YXJnZXQpIHtcbiAgICAgICAgICAgIGNvbnN0IGFzc2V0czogYW55W10gPSBhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KEFTU0VUX0RCLCAncXVlcnktYXNzZXRzJywgeyBwYXR0ZXJuOiB1cmwgfSk7XG4gICAgICAgICAgICBjb25zdCBoaXQgPSAoYXNzZXRzIHx8IFtdKS5maW5kKChhc3NldDogYW55KSA9PiBhc3NldC51cmwgPT09IHVybCk7XG4gICAgICAgICAgICBpZiAoIWhpdCkge1xuICAgICAgICAgICAgICAgIHRocm93IG5ldyBFcnJvcihg5om+5LiN5Yiw6LWE5rqQOiAke3VybH1gKTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIHRhcmdldCA9IGhpdC51dWlkO1xuICAgICAgICB9XG5cbiAgICAgICAgdHJ5IHtcbiAgICAgICAgICAgIGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoQVNTRVRfREIsICdkZWxldGUtYXNzZXQnLCB0YXJnZXQpO1xuICAgICAgICB9IGNhdGNoIChlKSB7XG4gICAgICAgICAgICAvLyDmnInkupvniYjmnKzorqTot6/lvoTkuI3orqQgdXVpZO+8jOmAgOWbnuaMiei3r+W+hOWGjeivleS4gOasoVxuICAgICAgICAgICAgaWYgKCF1cmwpIHRocm93IGU7XG4gICAgICAgICAgICBhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KEFTU0VUX0RCLCAnZGVsZXRlLWFzc2V0JywgdXJsKTtcbiAgICAgICAgICAgIHRhcmdldCA9IHVybDtcbiAgICAgICAgfVxuICAgICAgICByZXR1cm4geyB0YXJnZXQsIHVybDogdXJsIHx8IG51bGwsIGRlbGV0ZWQ6IHRydWUgfTtcbiAgICB9LFxufTtcblxuY29uc3QgYXNzZXRJbXBvcnQ6IE9wZXJhdGlvbkRlZmluaXRpb24gPSB7XG4gICAgbmFtZTogJ2Fzc2V0LmltcG9ydCcsXG4gICAgdGl0bGU6ICflr7zlhaXotYTmupDmlofku7YnLFxuICAgIGRlc2NyaXB0aW9uOlxuICAgICAgICAn5oqK56OB55uY5LiK55qE5paH5Lu2L+ebruW9leWkjeWItui/myBhc3NldHMg5bm26Kem5Y+RIGFzc2V0LWRiIOWvvOWFpe+8jOi9ruivouWIsCB1dWlkIOWwsee7quWQjui/lOWbnu+8iOWQq+WtkOi1hOa6kCB1dWlk77yM5aaCIHNwcml0ZUZyYW1l77yJ44CCJyArXG4gICAgICAgICflpJbpg6jlhpnnm5jkuI3kvJrop6blj5HnvJbovpHlmajnmoTnqpflj6PnhKbngrnlop7ph4/mo4Dmn6XvvIzlv4XpobvotbDmnKzmk43kvZzvvIjmiJbmiYvliqggcmVmcmVzaC1hc3NldO+8ie+8jOWQpuWImSB1dWlkIOS4jeS8mueUn+aIkOOAgicgK1xuICAgICAgICAnc3JjIOecgeeVpeaXtuS4uue6r+WIt+aWsOaooeW8j++8muaWh+S7tuW3suebtOaOpeWGmei/myBhc3NldHPvvIjohJrmnKwv6LS05Zu+5Y6f5Zyw5bCx5L2N77yJ77yM5Y+q6Kem5Y+R5a+85YWl5LiN5aSN5Yi277yM6L+U5ZueIHV1aWTjgIInICtcbiAgICAgICAgJ3NyYyDkuLrnm67lvZXml7bpgJLlvZLlpI3liLbmlbTkuKrnm67lvZXvvIjoh6rliqjot7Pov4cgLm1ldGEg562J6ZqQ6JeP5paH5Lu277yM6YG/5YWN5bim5YWl5penIHV1aWTvvInvvJsnICtcbiAgICAgICAgJ2RiUGF0aCDku6UgLyDnu5PlsL7miJbml6DmianlsZXlkI3ml7bop4bkuLrnm67moIfnm67lvZXvvIzlkKbliJnop4bkuLrnsr7noa7nm67moIfmlofku7bot6/lvoTjgIInLFxuICAgIHBhcmFtczoge1xuICAgICAgICBzcmM6ICfno4Hnm5jmupDot6/lvoTvvIjmlofku7bmiJbnm67lvZXvvIznu53lr7not6/lvoTmiJbnm7jlr7npobnnm67moLnvvInvvJvnnIHnlaUgPSDnuq/liLfmlrDmqKHlvI/vvIhkYlBhdGgg5aSE5paH5Lu25bey5bCx5L2N77yJJyxcbiAgICAgICAgZGJQYXRoOiAn55uu5qCHIGRiOi8vYXNzZXRzLy4uLu+8jOebruW9leaIlueyvuehruaWh+S7tui3r+W+hCcsXG4gICAgICAgIHdhaXRUaW1lb3V0OiAn6L2u6K+i5a+85YWl57uT5p6c6LaF5pe277yI5q+r56eS77yJ77yM6buY6K6kIDE1MDAwJyxcbiAgICB9LFxuICAgIHNjaGVtYToge1xuICAgICAgICB0eXBlOiAnb2JqZWN0JyxcbiAgICAgICAgcHJvcGVydGllczoge1xuICAgICAgICAgICAgc3JjOiB7IHR5cGU6ICdzdHJpbmcnLCBkZXNjcmlwdGlvbjogJ+ejgeebmOa6kOi3r+W+hO+8iOaWh+S7tuaIluebruW9le+8ie+8m+ecgeeVpSA9IOe6r+WIt+aWsOaooeW8jycgfSxcbiAgICAgICAgICAgIGRiUGF0aDogeyB0eXBlOiAnc3RyaW5nJywgZGVzY3JpcHRpb246ICfnm67moIcgZGI6Ly9hc3NldHMvLi4uJyB9LFxuICAgICAgICAgICAgd2FpdFRpbWVvdXQ6IHsgdHlwZTogJ251bWJlcicsIGRlc2NyaXB0aW9uOiAn6L2u6K+i6LaF5pe25q+r56eS77yM6buY6K6kIDE1MDAwJyB9LFxuICAgICAgICB9LFxuICAgICAgICByZXF1aXJlZDogWydkYlBhdGgnXSxcbiAgICAgICAgYWRkaXRpb25hbFByb3BlcnRpZXM6IGZhbHNlLFxuICAgIH0sXG4gICAgYXN5bmMgcnVuKHBhcmFtcykge1xuICAgICAgICBjb25zdCBzcmMgPSBwaWNrU3RyaW5nKHBhcmFtcywgJ3NyYycsICcnKS50cmltKCk7XG4gICAgICAgIGxldCBkYlBhdGggPSBwaWNrU3RyaW5nKHBhcmFtcywgJ2RiUGF0aCcsICcnKS50cmltKCk7XG4gICAgICAgIGNvbnN0IHdhaXRUaW1lb3V0ID0gcGlja051bWJlcihwYXJhbXMsICd3YWl0VGltZW91dCcsIDE1MDAwKSB8fCAxNTAwMDtcbiAgICAgICAgaWYgKCFkYlBhdGguc3RhcnRzV2l0aCgnZGI6Ly9hc3NldHMvJykpIHRocm93IG5ldyBFcnJvcihgZGJQYXRoIOW/hemhu+WcqCBkYjovL2Fzc2V0cy8g5LiLOiAke2RiUGF0aH1gKTtcblxuICAgICAgICAvLyDnuq/liLfmlrDmqKHlvI/vvJrkuI3lpI3liLbvvIzlj6rlr7nlt7LlsLHkvY3nmoTmlofku7bop6blj5EgYXNzZXQtZGIg5a+85YWlXG4gICAgICAgIGNvbnN0IHB1cmVSZWZyZXNoID0gIXNyYztcbiAgICAgICAgY29uc3Qgc3JjQWJzID0gcHVyZVJlZnJlc2hcbiAgICAgICAgICAgID8gZGJVcmxUb0FicyhkYlBhdGgpXG4gICAgICAgICAgICA6IChzcmMuc3RhcnRzV2l0aCgnZGI6Ly8nKVxuICAgICAgICAgICAgICAgID8gZGJVcmxUb0FicyhzcmMpXG4gICAgICAgICAgICAgICAgOiAoc3JjLm1hdGNoKC9eW0EtWmEtel06W1xcXFwvXS8pID8gc3JjIDogam9pbihwcm9qZWN0Um9vdCgpLCBzcmMpKSk7XG4gICAgICAgIGNvbnN0IHNyY1N0YXQgPSBhd2FpdCBzdGF0KHNyY0FicykuY2F0Y2goKCkgPT4gbnVsbCk7XG4gICAgICAgIGlmICghc3JjU3RhdCkge1xuICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKHB1cmVSZWZyZXNoXG4gICAgICAgICAgICAgICAgPyBg55uu5qCH5paH5Lu25LiN5Zyo56OB55uY5LiK77yM5peg5rOV5Yi35pawOiAke3NyY0Fic33vvIjnuq/liLfmlrDmqKHlvI/opoHmsYLmlofku7blt7Llhpnov5sgYXNzZXRz77yJYFxuICAgICAgICAgICAgICAgIDogYOa6kOi3r+W+hOS4jeWtmOWcqDogJHtzcmNBYnN9YCk7XG4gICAgICAgIH1cblxuICAgICAgICBkYlBhdGggPSBkYlBhdGgucmVwbGFjZSgvXFwvKyQvLCAnJyk7XG4gICAgICAgIGNvbnN0IHNyY0lzRGlyID0gc3JjU3RhdC5pc0RpcmVjdG9yeSgpO1xuICAgICAgICBjb25zdCBkYkRpciA9ICFzcmNJc0RpciAmJiBleHRuYW1lKGRiUGF0aCkgPyBkaXJuYW1lKGRiUGF0aCkgOiBkYlBhdGg7XG5cbiAgICAgICAgLy8g6K6h566X5aSN5Yi25riF5Y2V77ya55uu5b2V6YCS5b2S5bGV5byA77yM5paH5Lu25Y2V5p2hXG4gICAgICAgIGNvbnN0IGl0ZW1zOiBBcnJheTx7IGZyb206IHN0cmluZzsgdG9BYnM6IHN0cmluZzsgZGJVcmw6IHN0cmluZzsgcmVsOiBzdHJpbmcgfT4gPSBbXTtcbiAgICAgICAgaWYgKHNyY0lzRGlyKSB7XG4gICAgICAgICAgICBjb25zdCB3YWxrID0gYXN5bmMgKGRpcjogc3RyaW5nLCByZWw6IHN0cmluZyk6IFByb21pc2U8dm9pZD4gPT4ge1xuICAgICAgICAgICAgICAgIGZvciAoY29uc3QgZW50cnkgb2YgYXdhaXQgcmVhZGRpcihkaXIsIHsgd2l0aEZpbGVUeXBlczogdHJ1ZSB9KSkge1xuICAgICAgICAgICAgICAgICAgICBjb25zdCBsb3dlciA9IGVudHJ5Lm5hbWUudG9Mb3dlckNhc2UoKTtcbiAgICAgICAgICAgICAgICAgICAgLy8g6Lez6L+H54K55paH5Lu25LiOIENvY29zIOeahCB4eHgudHMubWV0Ye+8iOe8lui+keWZqOiHqueUn+aIkO+8jOWvvOWFpeWug+WPquS8mueZveetiei2heaXti/luKblhaXml6cgdXVpZO+8iVxuICAgICAgICAgICAgICAgICAgICBpZiAobG93ZXIuc3RhcnRzV2l0aCgnLicpIHx8IGxvd2VyLmVuZHNXaXRoKCcubWV0YScpKSBjb250aW51ZTtcbiAgICAgICAgICAgICAgICAgICAgY29uc3QgZnJvbSA9IGpvaW4oZGlyLCBlbnRyeS5uYW1lKTtcbiAgICAgICAgICAgICAgICAgICAgY29uc3QgY2hpbGRSZWwgPSByZWwgPyBgJHtyZWx9LyR7ZW50cnkubmFtZX1gIDogZW50cnkubmFtZTtcbiAgICAgICAgICAgICAgICAgICAgaWYgKGVudHJ5LmlzRGlyZWN0b3J5KCkpIHtcbiAgICAgICAgICAgICAgICAgICAgICAgIGF3YWl0IHdhbGsoZnJvbSwgY2hpbGRSZWwpO1xuICAgICAgICAgICAgICAgICAgICB9IGVsc2Uge1xuICAgICAgICAgICAgICAgICAgICAgICAgaXRlbXMucHVzaCh7IGZyb20sIHRvQWJzOiBkYlVybFRvQWJzKGAke2RiRGlyfS8ke2NoaWxkUmVsfWApLCBkYlVybDogYCR7ZGJEaXJ9LyR7Y2hpbGRSZWx9YCwgcmVsOiBjaGlsZFJlbCB9KTtcbiAgICAgICAgICAgICAgICAgICAgfVxuICAgICAgICAgICAgICAgIH1cbiAgICAgICAgICAgIH07XG4gICAgICAgICAgICBhd2FpdCB3YWxrKHNyY0FicywgJycpO1xuICAgICAgICB9IGVsc2Uge1xuICAgICAgICAgICAgaWYgKGJhc2VuYW1lKHNyY0FicykudG9Mb3dlckNhc2UoKS5lbmRzV2l0aCgnLm1ldGEnKSkge1xuICAgICAgICAgICAgICAgIHRocm93IG5ldyBFcnJvcign5LiN6KaB5oqKIC5tZXRhIOW9k+S9nOWvvOWFpeWvueixoe+8iOe8lui+keWZqOiHqueUn+aIkOaWh+S7tu+8ie+8m+ebtOaOpeWvvOWFpeWvueW6lOeahOi1hOa6kOaWh+S7tuWNs+WPrycpO1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgY29uc3QgZmlsZU5hbWUgPSBiYXNlbmFtZShzcmNBYnMpO1xuICAgICAgICAgICAgY29uc3QgZGJVcmwgPSBleHRuYW1lKGRiUGF0aCkgPyBkYlBhdGggOiBgJHtkYkRpcn0vJHtmaWxlTmFtZX1gO1xuICAgICAgICAgICAgaXRlbXMucHVzaCh7IGZyb206IHNyY0FicywgdG9BYnM6IGRiVXJsVG9BYnMoZGJVcmwpLCBkYlVybCwgcmVsOiBmaWxlTmFtZSB9KTtcbiAgICAgICAgfVxuICAgICAgICBpZiAoIWl0ZW1zLmxlbmd0aCkgdGhyb3cgbmV3IEVycm9yKGDmupDnm67lvZXph4zmsqHmnInlj6/lpI3liLbnmoTmlofku7Y6ICR7c3JjQWJzfWApO1xuXG4gICAgICAgIC8vIOWkjeWItuWIsOejgeebmO+8iOa6kOS4juebruagh+WQjOi3r+W+hCA9IOaWh+S7tuW3suWwseS9je+8jOi3s+i/h+WkjeWItuWPquinpuWPkeWvvOWFpe+8iVxuICAgICAgICBmb3IgKGNvbnN0IGl0ZW0gb2YgaXRlbXMpIHtcbiAgICAgICAgICAgIGlmIChpc1NhbWVQYXRoKGl0ZW0uZnJvbSwgaXRlbS50b0FicykpIGNvbnRpbnVlO1xuICAgICAgICAgICAgYXdhaXQgbWtkaXIoZGlybmFtZShpdGVtLnRvQWJzKSwgeyByZWN1cnNpdmU6IHRydWUgfSk7XG4gICAgICAgICAgICBhd2FpdCBjb3B5RmlsZShpdGVtLmZyb20sIGl0ZW0udG9BYnMpO1xuICAgICAgICB9XG5cbiAgICAgICAgLy8g6Kem5Y+R5a+85YWl77ya5LuO55uu5qCH55uu5b2V5ZCR5LiK5om+5YiwIGFzc2V0LWRiIOW3suefpeeahOacgOi/keelluWFiOWGjeWIt+aWsO+8iOaWsOebruW9leacrOi6q+WPr+iDvei/mOacquWFpeW6k++8iVxuICAgICAgICBsZXQgcmVmcmVzaFVybCA9IGRiRGlyO1xuICAgICAgICBmb3IgKGxldCBndWFyZCA9IDA7IGd1YXJkIDwgNjsgZ3VhcmQrKykge1xuICAgICAgICAgICAgY29uc3QgcGFyZW50ID0gZGlybmFtZShyZWZyZXNoVXJsKTtcbiAgICAgICAgICAgIGlmIChwYXJlbnQgPT09IHJlZnJlc2hVcmwgfHwgIXBhcmVudC5zdGFydHNXaXRoKCdkYjovL2Fzc2V0cycpKSBicmVhaztcbiAgICAgICAgICAgIGNvbnN0IGtub3duOiBhbnkgPSBhd2FpdCAoRWRpdG9yLk1lc3NhZ2UucmVxdWVzdCBhcyBhbnkpKEFTU0VUX0RCLCAncXVlcnktYXNzZXQtaW5mbycsIHJlZnJlc2hVcmwpO1xuICAgICAgICAgICAgaWYgKGtub3duKSBicmVhaztcbiAgICAgICAgICAgIHJlZnJlc2hVcmwgPSBwYXJlbnQ7XG4gICAgICAgIH1cbiAgICAgICAgdHJ5IHtcbiAgICAgICAgICAgIGF3YWl0IChFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0IGFzIGFueSkoQVNTRVRfREIsICdyZWZyZXNoLWFzc2V0JywgcmVmcmVzaFVybCk7XG4gICAgICAgIH0gY2F0Y2ggKGUpIHtcbiAgICAgICAgICAgIC8vIOS4quWIq+eJiOacrOS4jeaUr+aMgeebruW9leWIt+aWsO+8jOmAgOWbnumAkOaWh+S7tuWIt+aWsFxuICAgICAgICAgICAgZm9yIChjb25zdCBpdGVtIG9mIGl0ZW1zKSB7XG4gICAgICAgICAgICAgICAgYXdhaXQgKEVkaXRvci5NZXNzYWdlLnJlcXVlc3QgYXMgYW55KShBU1NFVF9EQiwgJ3JlZnJlc2gtYXNzZXQnLCBpdGVtLmRiVXJsKTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgfVxuXG4gICAgICAgIC8vIOi9ruivouWvvOWFpee7k+aenO+8jOaUtumbhiB1dWlkIOS4juWtkOi1hOa6kO+8iHNwcml0ZUZyYW1lIOetie+8iVxuICAgICAgICBjb25zdCBkZWFkbGluZSA9IERhdGUubm93KCkgKyB3YWl0VGltZW91dDtcbiAgICAgICAgY29uc3QgZmlsZXM6IGFueVtdID0gW107XG4gICAgICAgIGxldCByZWFkeSA9IHRydWU7XG4gICAgICAgIGZvciAoY29uc3QgaXRlbSBvZiBpdGVtcykge1xuICAgICAgICAgICAgbGV0IGFzc2V0SW5mbzogYW55ID0gbnVsbDtcbiAgICAgICAgICAgIHdoaWxlIChEYXRlLm5vdygpIDwgZGVhZGxpbmUpIHtcbiAgICAgICAgICAgICAgICBhc3NldEluZm8gPSBhd2FpdCAoRWRpdG9yLk1lc3NhZ2UucmVxdWVzdCBhcyBhbnkpKEFTU0VUX0RCLCAncXVlcnktYXNzZXQtaW5mbycsIGl0ZW0uZGJVcmwpO1xuICAgICAgICAgICAgICAgIGlmIChhc3NldEluZm8pIGJyZWFrO1xuICAgICAgICAgICAgICAgIGF3YWl0IHNsZWVwKDMwMCk7XG4gICAgICAgICAgICB9XG4gICAgICAgICAgICBpZiAoIWFzc2V0SW5mbykge1xuICAgICAgICAgICAgICAgIHJlYWR5ID0gZmFsc2U7XG4gICAgICAgICAgICAgICAgZmlsZXMucHVzaCh7IHNyYzogaXRlbS5mcm9tLCB1cmw6IGl0ZW0uZGJVcmwsIHJlbDogaXRlbS5yZWwsIHJlYWR5OiBmYWxzZSB9KTtcbiAgICAgICAgICAgICAgICBjb250aW51ZTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIGxldCBzdWJBc3NldHM6IGFueVtdID0gQXJyYXkuaXNBcnJheShhc3NldEluZm8uc3ViQXNzZXRzKVxuICAgICAgICAgICAgICAgID8gYXNzZXRJbmZvLnN1YkFzc2V0cy5tYXAoKHN1YjogYW55KSA9PiAoeyBuYW1lOiBzdWIubmFtZSwgdXJsOiBzdWIudXJsLCB1dWlkOiBzdWIudXVpZCwgdHlwZTogc3ViLnR5cGUgfSkpXG4gICAgICAgICAgICAgICAgOiBudWxsO1xuICAgICAgICAgICAgaWYgKCFzdWJBc3NldHMpIHtcbiAgICAgICAgICAgICAgICAvLyDlhZzlupXvvJrlrZDotYTmupAgdXJsIOW9ouWmgiA86LWE5rqQdXJsPi885ZCN5a2XPu+8jOeUqCBxdWVyeS1hc3NldHMg5p+lXG4gICAgICAgICAgICAgICAgY29uc3Qgc3ViczogYW55W10gPSBhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KEFTU0VUX0RCLCAncXVlcnktYXNzZXRzJywgeyBwYXR0ZXJuOiBgJHtpdGVtLmRiVXJsfS8qYCB9KTtcbiAgICAgICAgICAgICAgICBzdWJBc3NldHMgPSAoc3VicyB8fCBbXSkubWFwKChzdWI6IGFueSkgPT4gKHtcbiAgICAgICAgICAgICAgICAgICAgbmFtZTogc3ViLnVybC5zbGljZShpdGVtLmRiVXJsLmxlbmd0aCArIDEpLFxuICAgICAgICAgICAgICAgICAgICB1cmw6IHN1Yi51cmwsXG4gICAgICAgICAgICAgICAgICAgIHV1aWQ6IHN1Yi51dWlkLFxuICAgICAgICAgICAgICAgICAgICB0eXBlOiBzdWIudHlwZSxcbiAgICAgICAgICAgICAgICB9KSk7XG4gICAgICAgICAgICB9XG4gICAgICAgICAgICBmaWxlcy5wdXNoKHsgc3JjOiBpdGVtLmZyb20sIHVybDogaXRlbS5kYlVybCwgcmVsOiBpdGVtLnJlbCwgcmVhZHk6IHRydWUsIHV1aWQ6IGFzc2V0SW5mby51dWlkLCB0eXBlOiBhc3NldEluZm8udHlwZSwgc3ViQXNzZXRzIH0pO1xuICAgICAgICB9XG5cbiAgICAgICAgcmV0dXJuIHsgcmVhZHksIGRpclVybDogZGJEaXIsIHJlZnJlc2hVcmwsIGNvdW50OiBpdGVtcy5sZW5ndGgsIGZpbGVzIH07XG4gICAgfSxcbn07XG5cbmNvbnN0IHNjZW5lU2NyaXB0SW5mbzogT3BlcmF0aW9uRGVmaW5pdGlvbiA9IHtcbiAgICBuYW1lOiAnc2NlbmUuc2NyaXB0LmluZm8nLFxuICAgIHRpdGxlOiAn5Zy65pmv6ISa5pys6YCa6YGTIMK3IOW8leaTjuS/oeaBrycsXG4gICAgZGVzY3JpcHRpb246ICfpgJrov4cgc2NlbmUvZXhlY3V0ZS1zY2VuZS1zY3JpcHQg6L+b5YWl5Zy65pmv6L+b56iL77yM6K+75Y+W5byV5pOO5LiO5Zy65pmv5L+h5oGvJyxcbiAgICBwYXJhbXM6IHt9LFxuICAgIHNjaGVtYTogbm9QYXJhbXMoKSxcbiAgICBhc3luYyBydW4oKSB7XG4gICAgICAgIGNvbnN0IHJlc3VsdCA9IGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoU0NFTkUsICdleGVjdXRlLXNjZW5lLXNjcmlwdCcsIHtcbiAgICAgICAgICAgIG5hbWU6IHBhY2thZ2VKU09OLm5hbWUsXG4gICAgICAgICAgICBtZXRob2Q6ICdlbmdpbmVJbmZvJyxcbiAgICAgICAgICAgIGFyZ3M6IFtdLFxuICAgICAgICB9KTtcbiAgICAgICAgcmV0dXJuIHsgc2NyaXB0UmVzdWx0OiByZXN1bHQgfTtcbiAgICB9LFxufTtcblxuY29uc3Qgc2NlbmVTY3JpcHREZW1vOiBPcGVyYXRpb25EZWZpbml0aW9uID0ge1xuICAgIG5hbWU6ICdzY2VuZS5zY3JpcHQuZGVtbycsXG4gICAgdGl0bGU6ICflnLrmma/ohJrmnKzpgJrpgZMgwrcg5bu66IqC54K5JyxcbiAgICBkZXNjcmlwdGlvbjogJ+mAmui/h+WcuuaZr+iEmuacrOeUqOW8leaTjiBBUEkg5Zyo5b2T5YmN5Zy65pmv5Yib5bu65LiA5Liq6IqC54K5JyxcbiAgICBwYXJhbXM6IHtcbiAgICAgICAgbmFtZTogJ+iKgueCueWQje+8jOm7mOiupCBNQ1BfRW5naW5lX05vZGUnLFxuICAgICAgICB4OiAneCDlnZDmoIcnLFxuICAgICAgICB5OiAneSDlnZDmoIcnLFxuICAgICAgICB6OiAneiDlnZDmoIcnLFxuICAgIH0sXG4gICAgc2NoZW1hOiB7XG4gICAgICAgIHR5cGU6ICdvYmplY3QnLFxuICAgICAgICBwcm9wZXJ0aWVzOiB7XG4gICAgICAgICAgICBuYW1lOiB7IHR5cGU6ICdzdHJpbmcnLCBkZXNjcmlwdGlvbjogJ+iKgueCueWQjScgfSxcbiAgICAgICAgICAgIHg6IHsgdHlwZTogJ251bWJlcicsIGRlc2NyaXB0aW9uOiAneCDlnZDmoIcnIH0sXG4gICAgICAgICAgICB5OiB7IHR5cGU6ICdudW1iZXInLCBkZXNjcmlwdGlvbjogJ3kg5Z2Q5qCHJyB9LFxuICAgICAgICAgICAgejogeyB0eXBlOiAnbnVtYmVyJywgZGVzY3JpcHRpb246ICd6IOWdkOaghycgfSxcbiAgICAgICAgfSxcbiAgICAgICAgYWRkaXRpb25hbFByb3BlcnRpZXM6IGZhbHNlLFxuICAgIH0sXG4gICAgYXN5bmMgcnVuKHBhcmFtcykge1xuICAgICAgICBjb25zdCBuYW1lID0gcGlja1N0cmluZyhwYXJhbXMsICduYW1lJywgJycpIHx8ICdNQ1BfRW5naW5lX05vZGUnO1xuICAgICAgICBjb25zdCBwb3NpdGlvbiA9IHtcbiAgICAgICAgICAgIHg6IHBpY2tOdW1iZXIocGFyYW1zLCAneCcsIDApLFxuICAgICAgICAgICAgeTogcGlja051bWJlcihwYXJhbXMsICd5JywgMCksXG4gICAgICAgICAgICB6OiBwaWNrTnVtYmVyKHBhcmFtcywgJ3onLCAwKSxcbiAgICAgICAgfTtcbiAgICAgICAgY29uc3QgcmVzdWx0ID0gYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChTQ0VORSwgJ2V4ZWN1dGUtc2NlbmUtc2NyaXB0Jywge1xuICAgICAgICAgICAgbmFtZTogcGFja2FnZUpTT04ubmFtZSxcbiAgICAgICAgICAgIG1ldGhvZDogJ2NyZWF0ZU5vZGUnLFxuICAgICAgICAgICAgYXJnczogW25hbWUsIHBvc2l0aW9uXSxcbiAgICAgICAgfSk7XG4gICAgICAgIHJldHVybiB7IHNjcmlwdFJlc3VsdDogcmVzdWx0IH07XG4gICAgfSxcbn07XG5cbi8vIC0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0g6ISa5pysIC8g57uE5Lu2XG5cbi8qKiDnrYnlvoXmn5DkuKrohJrmnKzotYTmupDooqsgQ3JlYXRvciDnvJbor5Hlubbms6jlhozkuLogY2NjbGFzcyAqL1xuYXN5bmMgZnVuY3Rpb24gc2NyaXB0UmVnaXN0cmF0aW9uKGNpZDogc3RyaW5nKTogUHJvbWlzZTxzdHJpbmcgfCBudWxsPiB7XG4gICAgcmV0dXJuIChFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0IGFzIGFueSkoU0NFTkUsICdleGVjdXRlLXNjZW5lLXNjcmlwdCcsIHtcbiAgICAgICAgbmFtZTogcGFja2FnZUpTT04ubmFtZSwgbWV0aG9kOiAnc2NyaXB0UmVnaXN0cmF0aW9uJywgYXJnczogW2NpZF0sXG4gICAgfSk7XG59XG5cbmFzeW5jIGZ1bmN0aW9uIHdhaXRGb3JTY3JpcHRDb21waWxlZChcbiAgICBhc3NldFV1aWQ6IHN0cmluZywgdGltZW91dE1zID0gMzAwMDAsXG4gICAgcmVwbGFjZW1lbnQ/OiB7IGNsYXNzTmFtZTogc3RyaW5nOyBwcmV2aW91c0dlbmVyYXRpb246IHN0cmluZyB8IG51bGwgfSxcbik6IFByb21pc2U8YW55IHwgbnVsbD4ge1xuICAgIGNvbnN0IHN0YXJ0ID0gRGF0ZS5ub3coKTtcbiAgICB3aGlsZSAoRGF0ZS5ub3coKSAtIHN0YXJ0IDwgdGltZW91dE1zKSB7XG4gICAgICAgIGNvbnN0IGxpc3Q6IGFueVtdID0gYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChTQ0VORSwgJ3F1ZXJ5LWNvbXBvbmVudHMnKTtcbiAgICAgICAgY29uc3QgZm91bmQgPSAobGlzdCB8fCBbXSkuZmluZCgoaXRlbSkgPT4gaXRlbSAmJiBpdGVtLmFzc2V0VXVpZCA9PT0gYXNzZXRVdWlkKTtcbiAgICAgICAgaWYgKGZvdW5kKSB7XG4gICAgICAgICAgICBpZiAoIXJlcGxhY2VtZW50KSByZXR1cm4gZm91bmQ7XG4gICAgICAgICAgICBpZiAoZm91bmQubmFtZSA9PT0gcmVwbGFjZW1lbnQuY2xhc3NOYW1lKSB7XG4gICAgICAgICAgICAgICAgY29uc3QgZ2VuZXJhdGlvbiA9IGF3YWl0IHNjcmlwdFJlZ2lzdHJhdGlvbihmb3VuZC5jaWQpO1xuICAgICAgICAgICAgICAgIGlmIChnZW5lcmF0aW9uICYmIGdlbmVyYXRpb24gIT09IHJlcGxhY2VtZW50LnByZXZpb3VzR2VuZXJhdGlvbikgcmV0dXJuIGZvdW5kO1xuICAgICAgICAgICAgfVxuICAgICAgICB9XG4gICAgICAgIGF3YWl0IG5ldyBQcm9taXNlKChyZXNvbHZlKSA9PiBzZXRUaW1lb3V0KHJlc29sdmUsIDMwMCkpO1xuICAgIH1cbiAgICByZXR1cm4gbnVsbDtcbn1cblxuLyoqXG4gKiDmiorlsZ7mgKfpu5jorqTlgLzmuLLmn5PmiJDlj6/nvJbor5HnmoTmupDnoIHlrZfpnaLph4/jgIJcbiAqXG4gKiDkuYvliY3mmK/mioogZGVmYXVsdCDljp/moLfmi7zov5vmupDnoIHvvIzlrZfnrKbkuLLpu5jorqTlgLzkvJrmvI/mjonlvJXlj7fvvJpcbiAqICAgc3RyZWV0TmFtZTogc3RyaW5nID0g6KGX5LiKOyAgIOKGkiDnvJbor5HmiJAgYHJldHVybiDooZfkuIo7YO+8jOe7hOS7tuaehOmAoOaXtiBSZWZlcmVuY2VFcnJvclxuICog6L+Z6YeM5oyJ57G75Z6L6KGl6b2Q5a2X6Z2i6YeP5YaZ5rOV77yM5a2X56ym5Liy6buY6K6k6LWwIEpTT04uc3RyaW5naWZ544CCXG4gKi9cbmZ1bmN0aW9uIHJlbmRlckRlZmF1bHQocHJvcDogYW55LCB0eXBlOiBzdHJpbmcpOiBzdHJpbmcge1xuICAgIGlmIChwcm9wLmRlZmF1bHQgPT09IHVuZGVmaW5lZCkge1xuICAgICAgICByZXR1cm4gdHlwZSA9PT0gJ251bWJlcicgPyAnMCcgOiB0eXBlID09PSAnc3RyaW5nJyA/IFwiJydcIiA6ICdudWxsJztcbiAgICB9XG4gICAgY29uc3QgcmF3ID0gU3RyaW5nKHByb3AuZGVmYXVsdCk7XG4gICAgaWYgKHR5cGUgPT09ICdzdHJpbmcnKSB7XG4gICAgICAgIC8vIOiwg+eUqOaWueW3sue7j+WGmeS6huWtl+mdoumHj++8iOW4puW8leWPty/lj43lvJXlj7fvvInlsLHljp/moLfkv53nlZnvvIzlkKbliJnmjInlrZfnrKbkuLLlrZfpnaLph4/ovpPlh7pcbiAgICAgICAgcmV0dXJuIC9eWydcImBdLy50ZXN0KHJhdykgPyByYXcgOiBKU09OLnN0cmluZ2lmeShyYXcpO1xuICAgIH1cbiAgICByZXR1cm4gcmF3O1xufVxuXG4vKiog55Sf5oiQ5rqQ56CB5pe26ZyA6KaB6Ieq5Yqo6KGl6L+bIGNjIGltcG9ydCDnmoTluLjnlKjnsbvlnovooaggKi9cbmNvbnN0IENDX1RZUEVfTkFNRVM6IHN0cmluZ1tdID0gW1xuICAgICdOb2RlJywgJ0xhYmVsJywgJ0J1dHRvbicsICdTcHJpdGUnLCAnU3ByaXRlRnJhbWUnLCAnU3ByaXRlQXRsYXMnLCAnVG9nZ2xlJywgJ0xheW91dCcsICdXaWRnZXQnLFxuICAgICdTY3JvbGxWaWV3JywgJ0VkaXRCb3gnLCAnU2xpZGVyJywgJ1Byb2dyZXNzQmFyJywgJ0dyYXBoaWNzJywgJ0FuaW1hdGlvbicsICdBdWRpb1NvdXJjZScsXG4gICAgJ1ZlYzInLCAnVmVjMycsICdDb2xvcicsICdTaXplJywgJ1ByZWZhYicsICdNYXNrJywgJ1JpY2hUZXh0JywgJ1VJT3BhY2l0eScsICdFdmVudEhhbmRsZXInLFxuXTtcblxuLyoqIOS7juWxnuaAp+WjsOaYjuS4juexu+S9k+mHjOaUtumbhueUqOWIsOeahCBjYyDnsbvlnovvvIznlJ/miJAgaW1wb3J0IOWIl+ihqCAqL1xuZnVuY3Rpb24gY29sbGVjdENjVHlwZXMocHJvcGVydGllczogYW55W10sIGJvZHk6IHN0cmluZyk6IHN0cmluZ1tdIHtcbiAgICBjb25zdCB1c2VkID0gbmV3IFNldDxzdHJpbmc+KCk7XG4gICAgZm9yIChjb25zdCBwcm9wIG9mIHByb3BlcnRpZXMgfHwgW10pIHtcbiAgICAgICAgY29uc3QgdHlwZSA9IFN0cmluZyhwcm9wPy50eXBlIHx8ICcnKS50cmltKCk7XG4gICAgICAgIGlmIChDQ19UWVBFX05BTUVTLmluY2x1ZGVzKHR5cGUpKSB1c2VkLmFkZCh0eXBlKTtcbiAgICB9XG4gICAgaWYgKGJvZHkpIHtcbiAgICAgICAgZm9yIChjb25zdCBuYW1lIG9mIENDX1RZUEVfTkFNRVMpIHtcbiAgICAgICAgICAgIGlmIChuZXcgUmVnRXhwKGBcXFxcYiR7bmFtZX1cXFxcYmApLnRlc3QoYm9keSkpIHVzZWQuYWRkKG5hbWUpO1xuICAgICAgICB9XG4gICAgfVxuICAgIHJldHVybiBBcnJheS5mcm9tKHVzZWQpLnNvcnQoKTtcbn1cblxuLyoqIOeUn+aIkOiEmuacrOa6kOeggSAqL1xuZnVuY3Rpb24gYnVpbGRTY3JpcHRTb3VyY2UoY2xhc3NOYW1lOiBzdHJpbmcsIHByb3BlcnRpZXM6IGFueVtdLCBib2R5OiBzdHJpbmcsIGltcG9ydHM6IHN0cmluZ1tdID0gW10pOiBzdHJpbmcge1xuICAgIGNvbnN0IHByb3BMaW5lcyA9IChwcm9wZXJ0aWVzIHx8IFtdKVxuICAgICAgICAubWFwKChwcm9wKSA9PiB7XG4gICAgICAgICAgICBjb25zdCB0eXBlID0gcHJvcC50eXBlIHx8ICdudW1iZXInO1xuICAgICAgICAgICAgY29uc3QgdmFsdWUgPSByZW5kZXJEZWZhdWx0KHByb3AsIHR5cGUpO1xuICAgICAgICAgICAgcmV0dXJuIGAgICAgQHByb3BlcnR5XFxuICAgICR7cHJvcC5uYW1lfTogJHt0eXBlfSA9ICR7dmFsdWV9O2A7XG4gICAgICAgIH0pXG4gICAgICAgIC5qb2luKCdcXG4nKTtcblxuICAgIGNvbnN0IGV4dHJhVHlwZXMgPSBjb2xsZWN0Q2NUeXBlcyhwcm9wZXJ0aWVzIHx8IFtdLCBib2R5KTtcbiAgICBjb25zdCBpbXBvcnRMaW5lID0gZXh0cmFUeXBlcy5sZW5ndGhcbiAgICAgICAgPyBgaW1wb3J0IHsgX2RlY29yYXRvciwgQ29tcG9uZW50LCAke2V4dHJhVHlwZXMuam9pbignLCAnKX0gfSBmcm9tICdjYyc7YFxuICAgICAgICA6IGBpbXBvcnQgeyBfZGVjb3JhdG9yLCBDb21wb25lbnQgfSBmcm9tICdjYyc7YDtcblxuICAgIHJldHVybiBbXG4gICAgICAgIGltcG9ydExpbmUsXG4gICAgICAgIC4uLihpbXBvcnRzIHx8IFtdKS5maWx0ZXIoKGxpbmUpID0+IHR5cGVvZiBsaW5lID09PSAnc3RyaW5nJyAmJiBsaW5lLnRyaW0oKSksXG4gICAgICAgIGBjb25zdCB7IGNjY2xhc3MsIHByb3BlcnR5IH0gPSBfZGVjb3JhdG9yO2AsXG4gICAgICAgIGBgLFxuICAgICAgICBgQGNjY2xhc3MoJyR7Y2xhc3NOYW1lfScpYCxcbiAgICAgICAgYGV4cG9ydCBjbGFzcyAke2NsYXNzTmFtZX0gZXh0ZW5kcyBDb21wb25lbnQge2AsXG4gICAgICAgIHByb3BMaW5lcyxcbiAgICAgICAgcHJvcExpbmVzID8gYGAgOiBgYCxcbiAgICAgICAgYCAgICBzdGFydCgpIHtgLFxuICAgICAgICBgICAgICAgICBjb25zb2xlLmxvZygnWyR7Y2xhc3NOYW1lfV0gc3RhcnQnKTtgLFxuICAgICAgICBgICAgIH1gLFxuICAgICAgICBib2R5ID8gYGAgOiBgYCxcbiAgICAgICAgYm9keSB8fCBgYCxcbiAgICAgICAgYH1gLFxuICAgICAgICBgYCxcbiAgICBdLmpvaW4oJ1xcbicpO1xufVxuXG5jb25zdCBzY3JpcHRDcmVhdGU6IE9wZXJhdGlvbkRlZmluaXRpb24gPSB7XG4gICAgbmFtZTogJ3NjcmlwdC5jcmVhdGUnLFxuICAgIHRpdGxlOiAn5Yib5bu66ISa5pysJyxcbiAgICBkZXNjcmlwdGlvbjogJ+WcqCBhc3NldHMg5LiL5Yib5bu65LiA5LiqIFR5cGVTY3JpcHQg6ISa5pys77yI6Ieq5Yqo5oyCIGNjY2xhc3PvvInvvIzlubbnrYnlvoXlroPooqsgQ3JlYXRvciDnvJbor5Hms6jlhozvvIzov5Tlm54gY2lkJyxcbiAgICBwYXJhbXM6IHtcbiAgICAgICAgcGF0aDogJ+iEmuacrOi3r+W+hO+8jOWmgiBkYjovL2Fzc2V0cy9zY3JpcHRzL1BsYXllci50c++8m+eVmeepuuWImeeUqCBkYjovL2Fzc2V0cy9zY3JpcHRzLzznsbvlkI0+LnRzJyxcbiAgICAgICAgY2xhc3NOYW1lOiAn57G75ZCN77yM6buY6K6k5Y+W5paH5Lu25ZCNJyxcbiAgICAgICAgcHJvcGVydGllczogJ+WxnuaAp+WjsOaYjuaVsOe7hO+8jOW9ouWmgiBbe1wibmFtZVwiOlwic3BlZWRcIixcInR5cGVcIjpcIm51bWJlclwiLFwiZGVmYXVsdFwiOjF9XScsXG4gICAgICAgIGJvZHk6ICfpop3lpJbnmoTnsbvkvZPku6PnoIHvvIznm7TmjqXmj5LlhaXliLAgY2xhc3Mg6YeMJyxcbiAgICAgICAgaW1wb3J0czogJ+mineWklueahCBpbXBvcnQg6K+t5Y+l5pWw57uE77yI5byV55So5YW25LuW55So5oi36ISa5pys5pe255So77yJ77yM6YCQ6KGM5o+S5YiwIGNjIGltcG9ydCDkuYvlkI4nLFxuICAgICAgICBvdmVyd3JpdGU6ICflkIzlkI3mlofku7blt7LlrZjlnKjml7bmmK/lkKbopobnm5bvvIzpu5jorqQgZmFsc2UnLFxuICAgIH0sXG4gICAgc2NoZW1hOiB7XG4gICAgICAgIHR5cGU6ICdvYmplY3QnLFxuICAgICAgICBwcm9wZXJ0aWVzOiB7XG4gICAgICAgICAgICBwYXRoOiB7IHR5cGU6ICdzdHJpbmcnLCBkZXNjcmlwdGlvbjogJ+iEmuacrOi3r+W+hO+8jOWmgiBkYjovL2Fzc2V0cy9zY3JpcHRzL1BsYXllci50cycgfSxcbiAgICAgICAgICAgIGNsYXNzTmFtZTogeyB0eXBlOiAnc3RyaW5nJywgZGVzY3JpcHRpb246ICfnsbvlkI3vvIzpu5jorqTlj5bmlofku7blkI0nIH0sXG4gICAgICAgICAgICBwcm9wZXJ0aWVzOiB7XG4gICAgICAgICAgICAgICAgdHlwZTogJ2FycmF5JyxcbiAgICAgICAgICAgICAgICBkZXNjcmlwdGlvbjogJ+WxnuaAp+WjsOaYjuaVsOe7hCcsXG4gICAgICAgICAgICAgICAgaXRlbXM6IHtcbiAgICAgICAgICAgICAgICAgICAgdHlwZTogJ29iamVjdCcsXG4gICAgICAgICAgICAgICAgICAgIHByb3BlcnRpZXM6IHtcbiAgICAgICAgICAgICAgICAgICAgICAgIG5hbWU6IHsgdHlwZTogJ3N0cmluZycgfSxcbiAgICAgICAgICAgICAgICAgICAgICAgIHR5cGU6IHsgdHlwZTogJ3N0cmluZycgfSxcbiAgICAgICAgICAgICAgICAgICAgICAgIGRlZmF1bHQ6IHt9LFxuICAgICAgICAgICAgICAgICAgICB9LFxuICAgICAgICAgICAgICAgIH0sXG4gICAgICAgICAgICB9LFxuICAgICAgICAgICAgYm9keTogeyB0eXBlOiAnc3RyaW5nJywgZGVzY3JpcHRpb246ICfpop3lpJbnmoTnsbvkvZPku6PnoIEnIH0sXG4gICAgICAgICAgICBpbXBvcnRzOiB7XG4gICAgICAgICAgICAgICAgdHlwZTogJ2FycmF5JyxcbiAgICAgICAgICAgICAgICBpdGVtczogeyB0eXBlOiAnc3RyaW5nJyB9LFxuICAgICAgICAgICAgICAgIGRlc2NyaXB0aW9uOiAn6aKd5aSW55qEIGltcG9ydCDor63lj6XvvIzpgJDooYzljp/moLfmj5LlhaXliLAgY2MgaW1wb3J0IOS5i+WQjicsXG4gICAgICAgICAgICB9LFxuICAgICAgICAgICAgb3ZlcndyaXRlOiB7IHR5cGU6ICdib29sZWFuJywgZGVzY3JpcHRpb246ICflkIzlkI3mlofku7blt7LlrZjlnKjml7bmmK/lkKbopobnm5YnIH0sXG4gICAgICAgIH0sXG4gICAgICAgIGFkZGl0aW9uYWxQcm9wZXJ0aWVzOiBmYWxzZSxcbiAgICB9LFxuICAgIGFzeW5jIHJ1bihwYXJhbXMpIHtcbiAgICAgICAgbGV0IHBhdGggPSBwaWNrU3RyaW5nKHBhcmFtcywgJ3BhdGgnLCAnJykudHJpbSgpO1xuICAgICAgICBjb25zdCBvdmVyd3JpdGUgPSBwYXJhbXM/Lm92ZXJ3cml0ZSA9PT0gdHJ1ZTtcblxuICAgICAgICBpZiAoIXBhdGgpIHtcbiAgICAgICAgICAgIGNvbnN0IGNsYXNzTmFtZSA9IHBpY2tTdHJpbmcocGFyYW1zLCAnY2xhc3NOYW1lJywgJycpLnRyaW0oKSB8fCAnTWNwU2NyaXB0JztcbiAgICAgICAgICAgIHBhdGggPSBgZGI6Ly9hc3NldHMvc2NyaXB0cy8ke2NsYXNzTmFtZX0udHNgO1xuICAgICAgICB9XG4gICAgICAgIGlmICghL1xcLnRzJC8udGVzdChwYXRoKSkge1xuICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKGDohJrmnKzot6/lvoTlv4Xpobvku6UgLnRzIOe7k+WwvjogJHtwYXRofWApO1xuICAgICAgICB9XG4gICAgICAgIGlmICghcGF0aC5zdGFydHNXaXRoKCdkYjovL2Fzc2V0cy8nKSkge1xuICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKGDohJrmnKzlv4XpobvliJvlu7rlnKggZGI6Ly9hc3NldHMvIOS4izogJHtwYXRofWApO1xuICAgICAgICB9XG5cbiAgICAgICAgY29uc3QgZmlsZU5hbWUgPSBwYXRoLnNsaWNlKHBhdGgubGFzdEluZGV4T2YoJy8nKSArIDEpLnJlcGxhY2UoL1xcLnRzJC8sICcnKTtcbiAgICAgICAgY29uc3QgY2xhc3NOYW1lID0gcGlja1N0cmluZyhwYXJhbXMsICdjbGFzc05hbWUnLCAnJykudHJpbSgpIHx8IGZpbGVOYW1lO1xuICAgICAgICBjb25zdCBzb3VyY2UgPSBidWlsZFNjcmlwdFNvdXJjZShcbiAgICAgICAgICAgIGNsYXNzTmFtZSxcbiAgICAgICAgICAgIHBhcmFtcz8ucHJvcGVydGllcyB8fCBbXSxcbiAgICAgICAgICAgIHBpY2tTdHJpbmcocGFyYW1zLCAnYm9keScsICcnKSxcbiAgICAgICAgICAgIEFycmF5LmlzQXJyYXkocGFyYW1zPy5pbXBvcnRzKSA/IHBhcmFtcy5pbXBvcnRzIDogW11cbiAgICAgICAgKTtcblxuICAgICAgICBjb25zdCBmaWxlID0gZGJVcmxUb0FicyhwYXRoKTtcbiAgICAgICAgcmV0dXJuIHdpdGhBc3NldFdyaXRlKGZpbGUsIGFzeW5jICgpID0+IHtcbiAgICAgICAgICAgIGNvbnN0IGV4aXN0aW5nID0gYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChBU1NFVF9EQiwgJ3F1ZXJ5LWFzc2V0LWluZm8nLCBwYXRoKTtcbiAgICAgICAgICAgIGxldCBhc3NldCA9IGV4aXN0aW5nO1xuICAgICAgICAgICAgbGV0IGNvbXBpbGVkOiBhbnk7XG4gICAgICAgICAgICBpZiAoZXhpc3RpbmcpIHtcbiAgICAgICAgICAgICAgICBpZiAoIW92ZXJ3cml0ZSkgdGhyb3cgbmV3IEVycm9yKGDohJrmnKzlt7LlrZjlnKg6ICR7cGF0aH3vvIjlj6/kvKAgb3ZlcndyaXRlPXRydWUg6KaG55uW77yJYCk7XG4gICAgICAgICAgICAgICAgY29uc3Qgb3JpZ2luYWwgPSBhd2FpdCByZWFkRmlsZShmaWxlKTtcbiAgICAgICAgICAgICAgICBjb25zdCBuZXh0ID0gQnVmZmVyLmZyb20oc291cmNlKTtcbiAgICAgICAgICAgICAgICBjb25zdCByZWdpc3RlcmVkID0gYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChTQ0VORSwgJ3F1ZXJ5LWNvbXBvbmVudHMnKTtcbiAgICAgICAgICAgICAgICBjb25zdCBwcmV2aW91cyA9IHJlZ2lzdGVyZWQuZmluZCgoaXRlbTogYW55KSA9PiBpdGVtLmFzc2V0VXVpZCA9PT0gZXhpc3RpbmcudXVpZCk7XG4gICAgICAgICAgICAgICAgbGV0IHByZXZpb3VzR2VuZXJhdGlvbiA9IG51bGw7XG4gICAgICAgICAgICAgICAgaWYgKHByZXZpb3VzICYmICFvcmlnaW5hbC5lcXVhbHMobmV4dCkpIHByZXZpb3VzR2VuZXJhdGlvbiA9IGF3YWl0IHNjcmlwdFJlZ2lzdHJhdGlvbihwcmV2aW91cy5jaWQpO1xuICAgICAgICAgICAgICAgIGNvbXBpbGVkID0gYXdhaXQgd2l0aEFzc2V0Um9sbGJhY2soZmlsZSwgZXhpc3RpbmcudXVpZCwgb3JpZ2luYWwsIG5leHQsIGFzeW5jICgpID0+IHtcbiAgICAgICAgICAgICAgICAgICAgaWYgKCFvcmlnaW5hbC5lcXVhbHMobmV4dCkpIGF3YWl0IHNhdmVFeGlzdGluZ0Fzc2V0KGZpbGUsIGV4aXN0aW5nLnV1aWQsIG5leHQpO1xuICAgICAgICAgICAgICAgICAgICBjb25zdCBmb3VuZCA9IGF3YWl0IHdhaXRGb3JTY3JpcHRDb21waWxlZChleGlzdGluZy51dWlkLCAzMDAwMCwgeyBjbGFzc05hbWUsIHByZXZpb3VzR2VuZXJhdGlvbiB9KTtcbiAgICAgICAgICAgICAgICAgICAgaWYgKCFmb3VuZCkgdGhyb3cgbmV3IEVycm9yKGAzMCDnp5LlhoXmnKrnoa7orqTopobnm5blkI7nmoTohJrmnKzlrozmiJDnvJbor5Hms6jlhow6ICR7cGF0aH1gKTtcbiAgICAgICAgICAgICAgICAgICAgcmV0dXJuIGZvdW5kO1xuICAgICAgICAgICAgICAgIH0pO1xuICAgICAgICAgICAgfSBlbHNlIHtcbiAgICAgICAgICAgICAgICBhc3NldCA9IGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoQVNTRVRfREIsICdjcmVhdGUtYXNzZXQnLCBwYXRoLCBzb3VyY2UpO1xuICAgICAgICAgICAgICAgIGlmICghYXNzZXQpIHRocm93IG5ldyBFcnJvcihgY3JlYXRlLWFzc2V0IOayoeaciei/lOWbnui1hOa6kOS/oeaBrzogJHtwYXRofWApO1xuICAgICAgICAgICAgICAgIGNvbXBpbGVkID0gYXdhaXQgd2FpdEZvclNjcmlwdENvbXBpbGVkKGFzc2V0LnV1aWQpO1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgY29uc3QgcmVzdWx0ID0geyB1dWlkOiBhc3NldCEudXVpZCwgdXJsOiBhc3NldCEudXJsLCBwYXRoLCBjbGFzc05hbWUgfTtcbiAgICAgICAgICAgIGlmICghY29tcGlsZWQpIHtcbiAgICAgICAgICAgICAgICB0aHJvdyBPYmplY3QuYXNzaWduKG5ldyBFcnJvcign6ISa5pys5bey5YaZ5YWl77yM5L2GIDMwIOenkuWGheayoeacieWcqOe8lui+keWZqOmHjOWujOaIkOe8luivkeazqOWGjCcpLCB7XG4gICAgICAgICAgICAgICAgICAgIGRhdGE6IHsgLi4ucmVzdWx0LCBjb21waWxlZDogZmFsc2UgfSxcbiAgICAgICAgICAgICAgICB9KTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIHJldHVybiB7IC4uLnJlc3VsdCwgY29tcGlsZWQ6IHRydWUsIGNpZDogY29tcGlsZWQuY2lkLCBuYW1lOiBjb21waWxlZC5uYW1lLCBjb21wb25lbnRQYXRoOiBjb21waWxlZC5wYXRoIH07XG4gICAgICAgIH0pO1xuICAgIH0sXG59O1xuXG5jb25zdCBzY3JpcHRMaXN0OiBPcGVyYXRpb25EZWZpbml0aW9uID0ge1xuICAgIG5hbWU6ICdzY3JpcHQubGlzdCcsXG4gICAgdGl0bGU6ICfliJflh7rohJrmnKznu4Tku7YnLFxuICAgIGRlc2NyaXB0aW9uOiAn5YiX5Ye657yW6L6R5Zmo6YeM5bey5rOo5YaM55qE5YWo6YOo57uE5Lu277yI5YaF572uICsg55So5oi36ISa5pys77yJ77yM5bimIGNpZCAvIHBhdGggLyBhc3NldFV1aWQnLFxuICAgIHBhcmFtczoge30sXG4gICAgc2NoZW1hOiBub1BhcmFtcygpLFxuICAgIGFzeW5jIHJ1bigpIHtcbiAgICAgICAgY29uc3QgbGlzdDogYW55W10gPSBhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KFNDRU5FLCAncXVlcnktY29tcG9uZW50cycpO1xuICAgICAgICBjb25zdCBpdGVtcyA9IChsaXN0IHx8IFtdKS5tYXAoKGl0ZW0pID0+ICh7XG4gICAgICAgICAgICBuYW1lOiBpdGVtLm5hbWUsXG4gICAgICAgICAgICBjaWQ6IGl0ZW0uY2lkLFxuICAgICAgICAgICAgcGF0aDogaXRlbS5wYXRoLFxuICAgICAgICAgICAgYXNzZXRVdWlkOiBpdGVtLmFzc2V0VXVpZCxcbiAgICAgICAgICAgIGlzU2NyaXB0OiAhIWl0ZW0uYXNzZXRVdWlkLFxuICAgICAgICB9KSk7XG4gICAgICAgIHJldHVybiB7IHRvdGFsOiBpdGVtcy5sZW5ndGgsIGNvbXBvbmVudHM6IGl0ZW1zIH07XG4gICAgfSxcbn07XG5cbmNvbnN0IG5vZGVBZGRDb21wb25lbnQ6IE9wZXJhdGlvbkRlZmluaXRpb24gPSB7XG4gICAgbmFtZTogJ25vZGUuYWRkQ29tcG9uZW50JyxcbiAgICB0aXRsZTogJ+aMgui9vee7hOS7ticsXG4gICAgZGVzY3JpcHRpb246ICfnu5noioLngrnmjILnu4Tku7bvvJrlhoXnva7nu4Tku7bkvKAgY2MuU3ByaXRlIOS5i+exu++8jOeUqOaIt+iEmuacrOS8oCBzY3JpcHQubGlzdCDmn6XliLDnmoQgY2lkJyxcbiAgICBwYXJhbXM6IHtcbiAgICAgICAgbm9kZTogJ+iKgueCuSB1dWlk77yM55WZ56m65YiZ55So5b2T5YmN6YCJ5Lit6IqC54K5JyxcbiAgICAgICAgY29tcG9uZW50OiAn57uE5Lu2IGNpZCDmiJbnsbvlkI3vvIzlpoIgY2MuU3ByaXRlIC8gZmNtUjNYQUROTGdKMUJ5S2hxY0M1WicsXG4gICAgfSxcbiAgICBzY2hlbWE6IHtcbiAgICAgICAgdHlwZTogJ29iamVjdCcsXG4gICAgICAgIHByb3BlcnRpZXM6IHtcbiAgICAgICAgICAgIG5vZGU6IHsgdHlwZTogJ3N0cmluZycsIGRlc2NyaXB0aW9uOiAn6IqC54K5IHV1aWTvvIznlZnnqbrliJnnlKjlvZPliY3pgInkuK3oioLngrknIH0sXG4gICAgICAgICAgICBjb21wb25lbnQ6IHsgdHlwZTogJ3N0cmluZycsIGRlc2NyaXB0aW9uOiAn57uE5Lu2IGNpZCDmiJbnsbvlkI0nIH0sXG4gICAgICAgIH0sXG4gICAgICAgIHJlcXVpcmVkOiBbJ2NvbXBvbmVudCddLFxuICAgICAgICBhZGRpdGlvbmFsUHJvcGVydGllczogZmFsc2UsXG4gICAgfSxcbiAgICBhc3luYyBydW4ocGFyYW1zKSB7XG4gICAgICAgIGNvbnN0IGNvbXBvbmVudCA9IHBpY2tTdHJpbmcocGFyYW1zLCAnY29tcG9uZW50JywgJycpLnRyaW0oKTtcbiAgICAgICAgaWYgKCFjb21wb25lbnQpIHtcbiAgICAgICAgICAgIHRocm93IG5ldyBFcnJvcign5b+F6aG75oyH5a6aIGNvbXBvbmVudCcpO1xuICAgICAgICB9XG4gICAgICAgIGxldCBub2RlID0gcGlja1N0cmluZyhwYXJhbXMsICdub2RlJywgJycpLnRyaW0oKTtcbiAgICAgICAgaWYgKCFub2RlKSB7XG4gICAgICAgICAgICBjb25zdCBzZWxlY3RlZCA9IGdldFNlbGVjdGVkTm9kZVV1aWRzKCk7XG4gICAgICAgICAgICBub2RlID0gc2VsZWN0ZWRbMF0gfHwgJyc7XG4gICAgICAgIH1cbiAgICAgICAgaWYgKCFub2RlKSB7XG4gICAgICAgICAgICB0aHJvdyBuZXcgRXJyb3IoJ+ayoeacieaMh+WumuiKgueCue+8jOS5n+ayoeaciemAieS4reS7u+S9leiKgueCuScpO1xuICAgICAgICB9XG5cbiAgICAgICAgLy8g5bmC562J77ya5ZCM6IqC54K55LiN5YWB6K645ZCM57G75Z6L57uE5Lu26YeN5aSN5oyC6L2977yM5YWI5p+l5bey5pyJ57uE5Lu277yM5ZG95Lit5bCx55u05o6l6L+U5Zue77yMXG4gICAgICAgIC8vIOmBv+WFjee8lui+keWZqOaJk+WNsCBcIkNhbid0IGFkZCBjb21wb25lbnQgLi4uIGFscmVhZHkgY29udGFpbnMgdGhlIHNhbWUgY29tcG9uZW50XCIg6K2m5ZGK5bm25rGh5p+TIHVuZG9cbiAgICAgICAgY29uc3QgY29tcHNCZWZvcmUgPSBhd2FpdCBxdWVyeU5vZGVDb21wb25lbnRzKG5vZGUpO1xuICAgICAgICBjb25zdCBjYW5kaWRhdGVzID0gYXdhaXQgcmVzb2x2ZUNvbXBvbmVudENhbmRpZGF0ZXMoY29tcG9uZW50KTtcbiAgICAgICAgY29uc3QgZXhpc3RpbmcgPSBtYXRjaEV4aXN0aW5nQ29tcG9uZW50KGNvbXBzQmVmb3JlLCBjYW5kaWRhdGVzKTtcbiAgICAgICAgaWYgKGV4aXN0aW5nKSB7XG4gICAgICAgICAgICByZXR1cm4ge1xuICAgICAgICAgICAgICAgIG5vZGUsXG4gICAgICAgICAgICAgICAgY29tcG9uZW50LFxuICAgICAgICAgICAgICAgIGNoYW5uZWw6ICdub25lJyxcbiAgICAgICAgICAgICAgICBhdHRhY2hlZDogdHJ1ZSxcbiAgICAgICAgICAgICAgICBhbHJlYWR5RXhpc3RzOiB0cnVlLFxuICAgICAgICAgICAgICAgIGV4aXN0aW5nOiB7IHV1aWQ6IGV4aXN0aW5nLnV1aWQsIHR5cGU6IGV4aXN0aW5nLnR5cGUsIG5hbWU6IGV4aXN0aW5nLm5hbWUgfSxcbiAgICAgICAgICAgICAgICBjb21wb25lbnRzOiBjb21wc0JlZm9yZSxcbiAgICAgICAgICAgIH07XG4gICAgICAgIH1cblxuICAgICAgICAvLyDlhoXnva7nu4Tku7bvvIhjYy5TcHJpdGUg5LmL57G777yJ6LWw57yW6L6R5Zmo5raI5oGv6YCa6YGT77yM6IO96L+bIHVuZG8g5L2T57O7XG4gICAgICAgIGNvbnN0IGlzQnVpbHRpbiA9IGNvbXBvbmVudC5zdGFydHNXaXRoKCdjYy4nKTtcbiAgICAgICAgbGV0IGNoYW5uZWwgPSAnbWVzc2FnZSc7XG5cbiAgICAgICAgaWYgKGlzQnVpbHRpbikge1xuICAgICAgICAgICAgYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChTQ0VORSwgJ2NyZWF0ZS1jb21wb25lbnQnLCB7IHV1aWQ6IG5vZGUsIGNvbXBvbmVudCB9KTtcbiAgICAgICAgfSBlbHNlIHtcbiAgICAgICAgICAgIC8vIOiHquWumuS5ieiEmuacrOe7hOS7tuW/hemhu+i1sOW8leaTju+8mue8lui+keWZqOa2iOaBr+mAmumBk+aMguS4jeS4iuWOu1xuICAgICAgICAgICAgY2hhbm5lbCA9ICdlbmdpbmUnO1xuICAgICAgICAgICAgY29uc3Qgc2NyaXB0UmVzdWx0OiBhbnkgPSBhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KFNDRU5FLCAnZXhlY3V0ZS1zY2VuZS1zY3JpcHQnLCB7XG4gICAgICAgICAgICAgICAgbmFtZTogcGFja2FnZUpTT04ubmFtZSxcbiAgICAgICAgICAgICAgICBtZXRob2Q6ICdhZGRDb21wb25lbnRUb05vZGUnLFxuICAgICAgICAgICAgICAgIGFyZ3M6IFtub2RlLCBjb21wb25lbnRdLFxuICAgICAgICAgICAgfSk7XG4gICAgICAgICAgICBpZiAoIXNjcmlwdFJlc3VsdCB8fCBzY3JpcHRSZXN1bHQub2sgIT09IHRydWUpIHtcbiAgICAgICAgICAgICAgICB0aHJvdyBuZXcgRXJyb3IoXG4gICAgICAgICAgICAgICAgICAgIGDmjILovb3oh6rlrprkuYnnu4Tku7blpLHotKXvvJoke3NjcmlwdFJlc3VsdCAmJiBzY3JpcHRSZXN1bHQuZXJyb3IgPyBzY3JpcHRSZXN1bHQuZXJyb3IgOiAn5pyq55+l6ZSZ6K+vJ31gICtcbiAgICAgICAgICAgICAgICAgICAgKHNjcmlwdFJlc3VsdCAmJiBzY3JpcHRSZXN1bHQucmVnaXN0ZXJlZFVzZXJDbGFzc2VzXG4gICAgICAgICAgICAgICAgICAgICAgICA/IGDvvJvlvJXmk47ph4zlt7Lms6jlhoznmoTnlKjmiLfnsbs6ICR7c2NyaXB0UmVzdWx0LnJlZ2lzdGVyZWRVc2VyQ2xhc3Nlcy5qb2luKCcsICcpIHx8ICco5pegKSd9YFxuICAgICAgICAgICAgICAgICAgICAgICAgOiAnJylcbiAgICAgICAgICAgICAgICApO1xuICAgICAgICAgICAgfVxuICAgICAgICB9XG5cbiAgICAgICAgLy8gY3JlYXRlLWNvbXBvbmVudCAvIGFkZENvbXBvbmVudCDpg73kuI3ov5Tlm57mnInmlYjlgLzvvIzlv4Xpobvlm57or7vnoa7orqRcbiAgICAgICAgY29uc3QgY29tcHMgPSBhd2FpdCBxdWVyeU5vZGVDb21wb25lbnRzKG5vZGUpO1xuICAgICAgICBjb25zdCBhdHRhY2hlZCA9IG1hdGNoRXhpc3RpbmdDb21wb25lbnQoY29tcHMsIGNhbmRpZGF0ZXMpO1xuICAgICAgICBpZiAoIWF0dGFjaGVkKSB7XG4gICAgICAgICAgICBjb25zdCBjdXJyZW50ID0gY29tcHMubWFwKChjOiBhbnkpID0+IGMudHlwZSB8fCBjLm5hbWUpLmpvaW4oJywgJykgfHwgJyjml6ApJztcbiAgICAgICAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgICAgICAgICBg57uE5Lu25rKh5pyJ55yf5q2j5oyC5LiK77ya6IqC54K5ICR7bm9kZX0g5LiK5rKh5pyJ5Ye6546w57uE5Lu244CMJHtjb21wb25lbnR944CN77yI6YCa6YGT77yaJHtjaGFubmVsfe+8ie+8m2AgK1xuICAgICAgICAgICAgICAgIGDlvZPliY3nu4Tku7Y6ICR7Y3VycmVudH1gXG4gICAgICAgICAgICApO1xuICAgICAgICB9XG4gICAgICAgIHJldHVybiB7IG5vZGUsIGNvbXBvbmVudCwgY2hhbm5lbCwgYXR0YWNoZWQ6IHRydWUsIGNvbXBvbmVudHM6IGNvbXBzIH07XG4gICAgfSxcbn07XG5cbmNvbnN0IG5vZGVSZW1vdmVDb21wb25lbnQ6IE9wZXJhdGlvbkRlZmluaXRpb24gPSB7XG4gICAgbmFtZTogJ25vZGUucmVtb3ZlQ29tcG9uZW50JyxcbiAgICB0aXRsZTogJ+enu+mZpOe7hOS7ticsXG4gICAgZGVzY3JpcHRpb246ICfmjInnu4Tku7YgdXVpZCDnp7vpmaToioLngrnkuIrnmoTnu4Tku7YnLFxuICAgIHBhcmFtczoge1xuICAgICAgICBjb21wb25lbnQ6ICfnu4Tku7YgdXVpZCcsXG4gICAgfSxcbiAgICBzY2hlbWE6IHtcbiAgICAgICAgdHlwZTogJ29iamVjdCcsXG4gICAgICAgIHByb3BlcnRpZXM6IHtcbiAgICAgICAgICAgIGNvbXBvbmVudDogeyB0eXBlOiAnc3RyaW5nJywgZGVzY3JpcHRpb246ICfnu4Tku7YgdXVpZCcgfSxcbiAgICAgICAgfSxcbiAgICAgICAgcmVxdWlyZWQ6IFsnY29tcG9uZW50J10sXG4gICAgICAgIGFkZGl0aW9uYWxQcm9wZXJ0aWVzOiBmYWxzZSxcbiAgICB9LFxuICAgIGFzeW5jIHJ1bihwYXJhbXMpIHtcbiAgICAgICAgY29uc3QgY29tcG9uZW50ID0gcGlja1N0cmluZyhwYXJhbXMsICdjb21wb25lbnQnLCAnJykudHJpbSgpO1xuICAgICAgICBpZiAoIWNvbXBvbmVudCkge1xuICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKCflv4XpobvmjIflrpogY29tcG9uZW50IHV1aWQnKTtcbiAgICAgICAgfVxuICAgICAgICBhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KFNDRU5FLCAncmVtb3ZlLWNvbXBvbmVudCcsIHsgdXVpZDogY29tcG9uZW50IH0pO1xuICAgICAgICByZXR1cm4geyBjb21wb25lbnQsIHJlbW92ZWQ6IHRydWUgfTtcbiAgICB9LFxufTtcblxuY29uc3Qgbm9kZUxpc3RDb21wb25lbnRzOiBPcGVyYXRpb25EZWZpbml0aW9uID0ge1xuICAgIG5hbWU6ICdub2RlLmxpc3RDb21wb25lbnRzJyxcbiAgICB0aXRsZTogJ+WIl+WHuuiKgueCuee7hOS7ticsXG4gICAgZGVzY3JpcHRpb246ICfliJflh7rmn5DkuKroioLngrnkuIrmjILnmoTmiYDmnInnu4Tku7YnLFxuICAgIHBhcmFtczoge1xuICAgICAgICBub2RlOiAn6IqC54K5IHV1aWTvvIznlZnnqbrliJnnlKjlvZPliY3pgInkuK3oioLngrknLFxuICAgIH0sXG4gICAgc2NoZW1hOiB7XG4gICAgICAgIHR5cGU6ICdvYmplY3QnLFxuICAgICAgICBwcm9wZXJ0aWVzOiB7XG4gICAgICAgICAgICBub2RlOiB7IHR5cGU6ICdzdHJpbmcnLCBkZXNjcmlwdGlvbjogJ+iKgueCuSB1dWlk77yM55WZ56m65YiZ55So5b2T5YmN6YCJ5Lit6IqC54K5JyB9LFxuICAgICAgICB9LFxuICAgICAgICBhZGRpdGlvbmFsUHJvcGVydGllczogZmFsc2UsXG4gICAgfSxcbiAgICBhc3luYyBydW4ocGFyYW1zKSB7XG4gICAgICAgIGxldCBub2RlID0gcGlja1N0cmluZyhwYXJhbXMsICdub2RlJywgJycpLnRyaW0oKTtcbiAgICAgICAgaWYgKCFub2RlKSB7XG4gICAgICAgICAgICBjb25zdCBzZWxlY3RlZCA9IGdldFNlbGVjdGVkTm9kZVV1aWRzKCk7XG4gICAgICAgICAgICBub2RlID0gc2VsZWN0ZWRbMF0gfHwgJyc7XG4gICAgICAgIH1cbiAgICAgICAgaWYgKCFub2RlKSB7XG4gICAgICAgICAgICB0aHJvdyBuZXcgRXJyb3IoJ+ayoeacieaMh+WumuiKgueCue+8jOS5n+ayoeaciemAieS4reS7u+S9leiKgueCuScpO1xuICAgICAgICB9XG4gICAgICAgIGNvbnN0IHRyZWU6IGFueSA9IGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoU0NFTkUsICdxdWVyeS1ub2RlLXRyZWUnKTtcbiAgICAgICAgY29uc3QgZm91bmQgPSBmaW5kTm9kZUluVHJlZSh0cmVlLCBub2RlKTtcbiAgICAgICAgaWYgKCFmb3VuZCkge1xuICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKGDlnLrmma/moJHph4zmib7kuI3liLDoioLngrkgJHtub2RlfWApO1xuICAgICAgICB9XG4gICAgICAgIGNvbnN0IGNvbXBzID0gcmVhZE5vZGVDb21wb25lbnRzKGZvdW5kKTtcbiAgICAgICAgcmV0dXJuIHtcbiAgICAgICAgICAgIG5vZGUsXG4gICAgICAgICAgICBub2RlTmFtZTogZHVtcFZhbHVlPHN0cmluZz4oZm91bmQubmFtZSwgJycpLFxuICAgICAgICAgICAgY291bnQ6IGNvbXBzLmxlbmd0aCxcbiAgICAgICAgICAgIGNvbXBvbmVudHM6IGNvbXBzLFxuICAgICAgICB9O1xuICAgIH0sXG59O1xuXG5jb25zdCBub2RlRGVidWc6IE9wZXJhdGlvbkRlZmluaXRpb24gPSB7XG4gICAgbmFtZTogJ25vZGUuZGVidWcnLFxuICAgIHRpdGxlOiAn6LCD6K+V77ya5Y6f5aeL6IqC54K5IGR1bXAnLFxuICAgIGRlc2NyaXB0aW9uOiAn6L+U5Zue6IqC54K55Zyo57yW6L6R5ZmoIGR1bXAg6YeM55qE5Y6f5aeL5a2X5q6177yM55So5p2l5pG45riFIDMuOC44IOecn+WunueahOe7hOS7tuWtl+auteWQjScsXG4gICAgcGFyYW1zOiB7XG4gICAgICAgIG5vZGU6ICfoioLngrkgdXVpZCcsXG4gICAgfSxcbiAgICBzY2hlbWE6IHtcbiAgICAgICAgdHlwZTogJ29iamVjdCcsXG4gICAgICAgIHByb3BlcnRpZXM6IHtcbiAgICAgICAgICAgIG5vZGU6IHsgdHlwZTogJ3N0cmluZycsIGRlc2NyaXB0aW9uOiAn6IqC54K5IHV1aWQnIH0sXG4gICAgICAgIH0sXG4gICAgICAgIHJlcXVpcmVkOiBbJ25vZGUnXSxcbiAgICAgICAgYWRkaXRpb25hbFByb3BlcnRpZXM6IGZhbHNlLFxuICAgIH0sXG4gICAgYXN5bmMgcnVuKHBhcmFtcykge1xuICAgICAgICBjb25zdCB1dWlkID0gcGlja1N0cmluZyhwYXJhbXMsICdub2RlJywgJycpLnRyaW0oKTtcbiAgICAgICAgaWYgKCF1dWlkKSB0aHJvdyBuZXcgRXJyb3IoJ+W/hemhu+aMh+WumiBub2RlJyk7XG4gICAgICAgIGNvbnN0IHRyZWU6IGFueSA9IGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoU0NFTkUsICdxdWVyeS1ub2RlLXRyZWUnKTtcbiAgICAgICAgY29uc3QgZmluZCA9IChub2RlOiBhbnkpOiBhbnkgPT4ge1xuICAgICAgICAgICAgaWYgKCFub2RlKSByZXR1cm4gbnVsbDtcbiAgICAgICAgICAgIGlmIChkdW1wVmFsdWU8c3RyaW5nPihub2RlLnV1aWQsICcnKSA9PT0gdXVpZCkgcmV0dXJuIG5vZGU7XG4gICAgICAgICAgICBmb3IgKGNvbnN0IGNoaWxkIG9mIChub2RlLmNoaWxkcmVuIHx8IFtdKSkge1xuICAgICAgICAgICAgICAgIGNvbnN0IGhpdCA9IGZpbmQoY2hpbGQpO1xuICAgICAgICAgICAgICAgIGlmIChoaXQpIHJldHVybiBoaXQ7XG4gICAgICAgICAgICB9XG4gICAgICAgICAgICByZXR1cm4gbnVsbDtcbiAgICAgICAgfTtcbiAgICAgICAgY29uc3QgZm91bmQgPSBmaW5kKHRyZWUpO1xuICAgICAgICBjb25zdCBkaXJlY3Q6IGFueSA9IGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoU0NFTkUsICdxdWVyeS1ub2RlJywgdXVpZCk7XG4gICAgICAgIHJldHVybiB7XG4gICAgICAgICAgICBmb3VuZEluVHJlZTogISFmb3VuZCxcbiAgICAgICAgICAgIHRyZWVOb2RlS2V5czogZm91bmQgPyBPYmplY3Qua2V5cyhmb3VuZCkgOiBbXSxcbiAgICAgICAgICAgIHRyZWVOb2RlOiBmb3VuZCB8fCBudWxsLFxuICAgICAgICAgICAgZGlyZWN0UXVlcnlLZXlzOiBkaXJlY3QgPyBPYmplY3Qua2V5cyhkaXJlY3QpIDogW10sXG4gICAgICAgICAgICBkaXJlY3RRdWVyeTogZGlyZWN0IHx8IG51bGwsXG4gICAgICAgIH07XG4gICAgfSxcbn07XG5cbi8vIC0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0g5Zy65pmv5oiq5Zu+XG5cbmNvbnN0IHNjZW5lQ2FwdHVyZTogT3BlcmF0aW9uRGVmaW5pdGlvbiA9IHtcbiAgICBuYW1lOiAnc2NlbmUuY2FwdHVyZScsXG4gICAgdGl0bGU6ICflnLrmma/miKrlm74nLFxuICAgIGRlc2NyaXB0aW9uOiAn55So5Zy65pmv55u45py656a75bGP5oiq5Y+WIENhbnZhc+OAgum7mOiupOi/lOWbniBNQ1AgSlBFRyDlm77lg4/lnZflj4rlsLrlr7jvvJpjYW52YXNXaWR0aC9IZWlnaHQg5Li65riy5p+T5bC65a+477yMb3V0cHV0V2lkdGgvSGVpZ2h0IOS4uui+k+WHuuWwuuWvuOOAguS8oCBvdXRQYXRoIOaXtuWwhiBKUEVHIOS/neWtmOWIsOejgeebmOW5tui/lOWbnui3r+W+hOOAgicsXG4gICAgcGFyYW1zOiB7XG4gICAgICAgIG1heFc6ICfovpPlh7rlm77lrr3luqbkuIrpmZDvvIjlg4/ntKDvvInvvIzpu5jorqQgNzY4JyxcbiAgICAgICAgb3V0UGF0aDogJ+WPr+mAie+8muaKiiBKUEVHIOWGmeWIsOivpee7neWvuei3r+W+hO+8iOebruW9leS8muiHquWKqOWIm+W7uu+8iScsXG4gICAgfSxcbiAgICBzY2hlbWE6IHtcbiAgICAgICAgdHlwZTogJ29iamVjdCcsXG4gICAgICAgIHByb3BlcnRpZXM6IHtcbiAgICAgICAgICAgIG1heFc6IHsgdHlwZTogJ251bWJlcicsIGRlc2NyaXB0aW9uOiAn6L6T5Ye65Zu+5a695bqm5LiK6ZmQ77yI5YOP57Sg77yJ77yM6buY6K6kIDc2OCcgfSxcbiAgICAgICAgICAgIG91dFBhdGg6IHsgdHlwZTogJ3N0cmluZycsIGRlc2NyaXB0aW9uOiAn5Y+v6YCJ77yaSlBFRyDokL3nm5jnmoTnu53lr7not6/lvoQnIH0sXG4gICAgICAgIH0sXG4gICAgICAgIGFkZGl0aW9uYWxQcm9wZXJ0aWVzOiBmYWxzZSxcbiAgICB9LFxuICAgIGFzeW5jIHJ1bihwYXJhbXMpIHtcbiAgICAgICAgY29uc3QgbWF4VyA9IHBpY2tOdW1iZXIocGFyYW1zLCAnbWF4VycsIDc2OCkgfHwgNzY4O1xuICAgICAgICBjb25zdCByZXN1bHQgPSBhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KFNDRU5FLCAnZXhlY3V0ZS1zY2VuZS1zY3JpcHQnLCB7XG4gICAgICAgICAgICBuYW1lOiBwYWNrYWdlSlNPTi5uYW1lLFxuICAgICAgICAgICAgbWV0aG9kOiAnY2FwdHVyZVNjZW5lJyxcbiAgICAgICAgICAgIGFyZ3M6IFttYXhXXSxcbiAgICAgICAgfSk7XG4gICAgICAgIGlmICghcmVzdWx0IHx8IHJlc3VsdC5vayA9PT0gZmFsc2UpIHtcbiAgICAgICAgICAgIHRocm93IG5ldyBFcnJvcigocmVzdWx0ICYmIHJlc3VsdC5lcnJvcikgfHwgJ+WcuuaZr+aIquWbvuWksei0pScpO1xuICAgICAgICB9XG4gICAgICAgIGNvbnN0IG91dFBhdGggPSBwaWNrU3RyaW5nKHBhcmFtcywgJ291dFBhdGgnLCAnJykudHJpbSgpO1xuICAgICAgICBpZiAob3V0UGF0aCAmJiByZXN1bHQuYmFzZTY0KSB7XG4gICAgICAgICAgICBjb25zdCBhYnMgPSByZXNvbHZlKG91dFBhdGgpO1xuICAgICAgICAgICAgYXdhaXQgbWtkaXIoZGlybmFtZShhYnMpLCB7IHJlY3Vyc2l2ZTogdHJ1ZSB9KTtcbiAgICAgICAgICAgIGF3YWl0IHdyaXRlRmlsZShhYnMsIEJ1ZmZlci5mcm9tKFN0cmluZyhyZXN1bHQuYmFzZTY0KSwgJ2Jhc2U2NCcpKTtcbiAgICAgICAgICAgIHJldHVybiB7IC4uLnJlc3VsdCwgYmFzZTY0OiB1bmRlZmluZWQsIHNhdmVkVG86IGFicyB9O1xuICAgICAgICB9XG4gICAgICAgIHJldHVybiByZXN1bHQ7XG4gICAgfSxcbn07XG5cbmNvbnN0IHNjZW5lUmVvcGVuOiBPcGVyYXRpb25EZWZpbml0aW9uID0ge1xuICAgIG5hbWU6ICdzY2VuZS5yZW9wZW4nLFxuICAgIHRpdGxlOiAn6YeN5byA5Zy65pmvJyxcbiAgICBkZXNjcmlwdGlvbjogJ+S/neWtmOW9k+WJjeWcuuaZr+WQjumHjeaWsOaJk+W8gOWug++8jOinpuWPkeWcuuaZr+i/m+eoi+mHjeaWsOWvvOWFpeeUqOaIt+iEmuacrOaooeWdl++8iOWklumDqOWGmeWFpeeahCAudHMg57yW6K+R5ZCO6ZyA6KaB6L+Z5LiA5q2l5omN6IO95Zyo5byV5pOO6YeM5oyC6L2977yJJyxcbiAgICBwYXJhbXM6IHt9LFxuICAgIHNjaGVtYTogeyB0eXBlOiAnb2JqZWN0JywgcHJvcGVydGllczoge30sIGFkZGl0aW9uYWxQcm9wZXJ0aWVzOiBmYWxzZSB9LFxuICAgIGFzeW5jIHJ1bigpIHtcbiAgICAgICAgY29uc3Qgc2F2ZTogYW55ID0gYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChTQ0VORSwgJ3NhdmUtc2NlbmUnKTtcbiAgICAgICAgY29uc3Qgc3RhdHVzOiBhbnkgPSBhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KFNDRU5FLCAncXVlcnktY3VycmVudC1zY2VuZScpO1xuICAgICAgICBjb25zdCB1dWlkID0gdHlwZW9mIHN0YXR1cyA9PT0gJ3N0cmluZycgPyBzdGF0dXMgOiAoc3RhdHVzICYmIHN0YXR1cy51dWlkKTtcbiAgICAgICAgaWYgKCF1dWlkKSB0aHJvdyBuZXcgRXJyb3IoJ+aLv+S4jeWIsOW9k+WJjeWcuuaZryB1dWlkOiAnICsgSlNPTi5zdHJpbmdpZnkoc3RhdHVzKSk7XG4gICAgICAgIC8vIOW3suaJk+W8gOWcuuaZr+eahCBvcGVuLXNjZW5lIOWPr+iDveiiq+W/veeVpe+8muWFiOWIh+WIsOepuuWcuuaZr+WGjeWIh+Wbnu+8jOW8uuWItuWcuuaZr+i/m+eoi+mHjei9veiEmuacrOaooeWdl1xuICAgICAgICBsZXQgZW1wdHk6IGFueSA9IG51bGw7XG4gICAgICAgIHRyeSB7XG4gICAgICAgICAgICBlbXB0eSA9IGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoU0NFTkUsICdsb2FkLWVtcHR5LXNjZW5lJyk7XG4gICAgICAgIH0gY2F0Y2ggKGUpIHtcbiAgICAgICAgICAgIGVtcHR5ID0gU3RyaW5nKChlIGFzIEVycm9yKS5tZXNzYWdlIHx8IGUpO1xuICAgICAgICB9XG4gICAgICAgIGNvbnN0IG9wZW5lZCA9IGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoU0NFTkUsICdvcGVuLXNjZW5lJywgdXVpZCk7XG4gICAgICAgIHJldHVybiB7IHNhdmVkOiBzYXZlLCBzY2VuZVV1aWQ6IHV1aWQsIGVtcHR5LCBvcGVuZWQgfTtcbiAgICB9LFxufTtcblxuY29uc3Qgc2NlbmVDcmVhdGU6IE9wZXJhdGlvbkRlZmluaXRpb24gPSB7XG4gICAgbmFtZTogJ3NjZW5lLmNyZWF0ZScsXG4gICAgdGl0bGU6ICfmlrDlu7rlnLrmma8nLFxuICAgIGRlc2NyaXB0aW9uOlxuICAgICAgICAn55SoIGFzc2V0LWRiL25ldy1hc3NldCDmjInnvJbovpHlmajlhoXnva7mqKHmnb/mlrDlu7rlnLrmma/vvIzkuI7otYTmupDnrqHnkIblmajlj7PplK7jgIzmlrDlu7og4oaSIOWcuuaZr+OAjeWQjOS4gOmAmumBkycgK1xuICAgICAgICAn77yIaGFuZGxlcj1zY2VuZe+8jHRlbXBsYXRlPWRiOi8vaW50ZXJuYWwvZGVmYXVsdF9maWxlX2NvbnRlbnQvc2NlbmUvc2NlbmUtMmQuc2NlbmXvvInjgIInICtcbiAgICAgICAgJ+azqOaEj++8mmNyZWF0ZS1hc3NldCDkvKAgbnVsbCDlhoXlrrnlnKggMy44Ljgg5a6e5rWL5Yib5bu655qE5piv55uu5b2V6ICM6Z2e5Zy65pmv5paH5Lu277yM5LiN6KaB55So5a6D5bu65Zy65pmv44CCJyArXG4gICAgICAgICfniLbnm67lvZXkuI3lrZjlnKjkvJroh6rliqjpgJDnuqfliJvlu7rjgIJvcGVuPXRydWUg5pe25Yib5bu65ZCOIG9wZW4tc2NlbmUg5bm26L2u6K+i56Gu6K6k5YiH5o2i5a6M5oiQ77ybJyArXG4gICAgICAgICAgICAn5b2T5YmN5Zy65pmv5piv5peg5qCH6aKY5pyq5L+d5a2Y5Zy65pmv5pe257yW6L6R5Zmo5Lya5by55L+d5a2Y5a+56K+d5qGG77yM5Lq65bel5aSE55CG5ZCO6L2u6K+i6Ieq5Yqo57un57ut77yM6LaF5pe26L+U5ZueIG9wZW5lZD1mYWxzZSDlubbnu5nmj5DnpLrjgIInICtcbiAgICAgICAgICAgICfpooTliLbkvZPnvJbovpHmqKHlvI/kuIsgb3Blbj10cnVlIOS8muWFiOaKpemUmeaLkue7ne+8iOWIh+aNouWPr+iDveW8ueOAjOaYr+WQpuS/neWtmOOAjeWvueivneahhuS4lOaXoOazleiHquWKqOWkhOeQhu+8ie+8jOehruiupOWMheijueWcuuaZr+W5suWHgOWPr+S8oCBhc3N1bWVDbGVhbj10cnVl44CCJyxcbiAgICBwYXJhbXM6IHtcbiAgICAgICAgdXJsOiAn5paw5Zy65pmvIGRiOi8vIOi3r+W+hO+8jOWmgiBkYjovL2Fzc2V0cy9zY2VuZXMvaGVsbG93b3JsZC5zY2VuZScsXG4gICAgICAgIHRlbXBsYXRlOiBcIicyZCfvvIjpu5jorqTvvIzlkKsgQ2FudmFzK0NhbWVyYe+8iS8gJ2VtcHR5J++8iOepuuWcuuaZr++8ie+8jOaIluWujOaVtOaooeadv+i3r+W+hCBkYjovL2ludGVybmFsL2RlZmF1bHRfZmlsZV9jb250ZW50L3NjZW5lL3h4eC5zY2VuZVwiLFxuICAgICAgICBvcGVuOiAn5Yib5bu65ZCO5piv5ZCm56uL5Y2z5omT5byA6K+l5Zy65pmv77yM6buY6K6kIGZhbHNlJyxcbiAgICAgICAgb3ZlcndyaXRlOiAn5ZCM5ZCN5paH5Lu25bey5a2Y5Zyo5pe25piv5ZCm6KaG55uW77yM6buY6K6kIGZhbHNlJyxcbiAgICAgICAgb3BlblRpbWVvdXQ6ICdvcGVuPXRydWUg5pe2562J5b6F5Zy65pmv5YiH5o2i5a6M5oiQ55qE6LaF5pe25q+r56eS77yM6buY6K6kIDMwMDAwJyxcbiAgICAgICAgYXNzdW1lQ2xlYW46ICflvZPliY3lpITkuo7pooTliLbkvZPnvJbovpHmqKHlvI/ml7bmmK/lkKbot7Pov4flronlhajmo4Dmn6Xnu6fnu63miZPlvIDvvIjku4XpmZDnoa7orqTpooTliLbkvZPml6DmnKrkv53lrZjkv67mlLnvvInvvIzpu5jorqQgZmFsc2UnLFxuICAgIH0sXG4gICAgc2NoZW1hOiB7XG4gICAgICAgIHR5cGU6ICdvYmplY3QnLFxuICAgICAgICBwcm9wZXJ0aWVzOiB7XG4gICAgICAgICAgICB1cmw6IHsgdHlwZTogJ3N0cmluZycsIGRlc2NyaXB0aW9uOiAn5paw5Zy65pmvIGRiOi8vIOi3r+W+hO+8jOWmgiBkYjovL2Fzc2V0cy9zY2VuZXMvaGVsbG93b3JsZC5zY2VuZScgfSxcbiAgICAgICAgICAgIHRlbXBsYXRlOiB7IHR5cGU6ICdzdHJpbmcnLCBkZXNjcmlwdGlvbjogXCInMmQn77yI6buY6K6k77yJLyAnZW1wdHkn77yM5oiW5a6M5pW05qih5p2/IGRiOi8vIOi3r+W+hFwiIH0sXG4gICAgICAgICAgICBvcGVuOiB7IHR5cGU6ICdib29sZWFuJywgZGVzY3JpcHRpb246ICfliJvlu7rlkI7mmK/lkKbnq4vljbPmiZPlvIDvvIzpu5jorqQgZmFsc2UnIH0sXG4gICAgICAgICAgICBvdmVyd3JpdGU6IHsgdHlwZTogJ2Jvb2xlYW4nLCBkZXNjcmlwdGlvbjogJ+WQjOWQjeaWh+S7tuW3suWtmOWcqOaXtuaYr+WQpuimhueblu+8jOm7mOiupCBmYWxzZScgfSxcbiAgICAgICAgICAgIG9wZW5UaW1lb3V0OiB7IHR5cGU6ICdudW1iZXInLCBkZXNjcmlwdGlvbjogJ+etieW+heWcuuaZr+WIh+aNoui2heaXtuavq+enku+8jOm7mOiupCAzMDAwMCcgfSxcbiAgICAgICAgICAgIGFzc3VtZUNsZWFuOiB7IHR5cGU6ICdib29sZWFuJywgZGVzY3JpcHRpb246ICfpooTliLbkvZPnvJbovpHmqKHlvI/kuIvot7Pov4flronlhajmo4Dmn6XvvIzpu5jorqQgZmFsc2UnIH0sXG4gICAgICAgIH0sXG4gICAgICAgIHJlcXVpcmVkOiBbJ3VybCddLFxuICAgICAgICBhZGRpdGlvbmFsUHJvcGVydGllczogZmFsc2UsXG4gICAgfSxcbiAgICBhc3luYyBydW4ocGFyYW1zKSB7XG4gICAgICAgIGNvbnN0IHVybCA9IHBpY2tTdHJpbmcocGFyYW1zLCAndXJsJywgJycpLnRyaW0oKTtcbiAgICAgICAgaWYgKCF1cmwuc3RhcnRzV2l0aCgnZGI6Ly9hc3NldHMvJykpIHRocm93IG5ldyBFcnJvcihg5Zy65pmv5b+F6aG75Yib5bu65ZyoIGRiOi8vYXNzZXRzLyDkuIs6ICR7dXJsfWApO1xuICAgICAgICBpZiAoIXVybC5lbmRzV2l0aCgnLnNjZW5lJykpIHRocm93IG5ldyBFcnJvcihg5Zy65pmv6Lev5b6E5b+F6aG75LulIC5zY2VuZSDnu5PlsL46ICR7dXJsfWApO1xuICAgICAgICBjb25zdCBvdmVyd3JpdGUgPSBwYXJhbXM/Lm92ZXJ3cml0ZSA9PT0gdHJ1ZTtcblxuICAgICAgICAvLyDpooTliLbkvZPnvJbovpHmqKHlvI/kuIvliIfmjaLmlofmoaPkvJrlvLnjgIzmmK/lkKbkv53lrZjjgI3lr7nor53moYbkuJTml6Dms5Xoh6rliqjlpITnkIbvvIhzYXZlLXNjZW5lIOWvuemihOWItuS9k+aWh+aho+aXoOaViO+8ie+8jFxuICAgICAgICAvLyDlhYjmo4DmtYvlhYjmi5Lnu53vvJvnoa7orqTljIXoo7nlnLrmma/ml6DmnKrkv53lrZjkv67mlLnml7blj68gYXNzdW1lQ2xlYW49dHJ1ZSDot7Pov4dcbiAgICAgICAgbGV0IGZyb21QcmVmYWJNb2RlID0gZmFsc2U7XG4gICAgICAgIGlmIChwYXJhbXM/Lm9wZW4gPT09IHRydWUpIHtcbiAgICAgICAgICAgIGNvbnN0IG1vZGUgPSBhd2FpdCBkZXRlY3RQcmVmYWJNb2RlKCk7XG4gICAgICAgICAgICBpZiAobW9kZS5pblByZWZhYk1vZGUpIHtcbiAgICAgICAgICAgICAgICBpZiAocGFyYW1zPy5hc3N1bWVDbGVhbiAhPT0gdHJ1ZSkgdGhyb3cgcHJlZmFiTW9kZUJsb2NrZWRFcnJvcihtb2RlLnByZWZhYk5hbWUsIGDliJvlu7rlubbmiZPlvIDmlrDlnLrmma8gJHt1cmx9YCk7XG4gICAgICAgICAgICAgICAgLy8g5paw5Zy65pmv5LiA5a6a5LiN5piv44CM5bey5Yqg6L29IHV1aWTjgI3vvIxvcGVuLXNjZW5lIOWPr+S7peato+W4uOWIh+aNou+8iOingSBzY2VuZS5vcGVuIOWGheazqOmHiu+8ie+8jFxuICAgICAgICAgICAgICAgIC8vIOS9hiBxdWVyeS1jdXJyZW50LXNjZW5lIOWcqOiEseemu+WJjeaYr+ebsueahOKAlOKAlOS4i+mdoueahOi9ruivouWcqOiEseemu+WQjuiHqueEtuaLv+WIsOato+ehriB1dWlkXG4gICAgICAgICAgICAgICAgZnJvbVByZWZhYk1vZGUgPSB0cnVlO1xuICAgICAgICAgICAgfVxuICAgICAgICB9XG5cbiAgICAgICAgLy8g6YCQ57qn56Gu5L+d54i255uu5b2V5a2Y5Zyo77yIY3JlYXRlLWFzc2V0IOeahCBzb3VyY2Ug5LygIG51bGwg5Y2z5Yib5bu655uu5b2V77yJXG4gICAgICAgIGNvbnN0IGZvbGRlclNlZ21lbnRzID0gdXJsLnNsaWNlKCdkYjovL2Fzc2V0cy8nLmxlbmd0aCkuc3BsaXQoJy8nKS5zbGljZSgwLCAtMSk7XG4gICAgICAgIGxldCBmb2xkZXJVcmwgPSAnZGI6Ly9hc3NldHMnO1xuICAgICAgICBmb3IgKGNvbnN0IHNlZ21lbnQgb2YgZm9sZGVyU2VnbWVudHMpIHtcbiAgICAgICAgICAgIGlmICghc2VnbWVudCkgY29udGludWU7XG4gICAgICAgICAgICBmb2xkZXJVcmwgPSBgJHtmb2xkZXJVcmx9LyR7c2VnbWVudH1gO1xuICAgICAgICAgICAgY29uc3QgZXhpc3RzID0gYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChBU1NFVF9EQiwgJ3F1ZXJ5LWFzc2V0LWluZm8nLCBmb2xkZXJVcmwpO1xuICAgICAgICAgICAgaWYgKCFleGlzdHMpIHtcbiAgICAgICAgICAgICAgICBjb25zdCBjcmVhdGVkID0gYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChBU1NFVF9EQiwgJ2NyZWF0ZS1hc3NldCcsIGZvbGRlclVybCwgbnVsbCk7XG4gICAgICAgICAgICAgICAgaWYgKCFjcmVhdGVkKSB0aHJvdyBuZXcgRXJyb3IoYOWIm+W7uuebruW9leWksei0pTogJHtmb2xkZXJVcmx9YCk7XG4gICAgICAgICAgICB9XG4gICAgICAgIH1cblxuICAgICAgICBsZXQgdGVtcGxhdGUgPSBwaWNrU3RyaW5nKHBhcmFtcywgJ3RlbXBsYXRlJywgJycpLnRyaW0oKSB8fCAnMmQnO1xuICAgICAgICBpZiAodGVtcGxhdGUgPT09ICcyZCcpIHRlbXBsYXRlID0gJ2RiOi8vaW50ZXJuYWwvZGVmYXVsdF9maWxlX2NvbnRlbnQvc2NlbmUvc2NlbmUtMmQuc2NlbmUnO1xuICAgICAgICBlbHNlIGlmICh0ZW1wbGF0ZSA9PT0gJ2VtcHR5JyB8fCB0ZW1wbGF0ZSA9PT0gJzNkJykgdGVtcGxhdGUgPSAnZGI6Ly9pbnRlcm5hbC9kZWZhdWx0X2ZpbGVfY29udGVudC9zY2VuZS9kZWZhdWx0LnNjZW5lJztcbiAgICAgICAgY29uc3QgaW5mbzogYW55ID0gYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChBU1NFVF9EQiwgJ25ldy1hc3NldCcsIHtcbiAgICAgICAgICAgIGhhbmRsZXI6ICdzY2VuZScsXG4gICAgICAgICAgICB0YXJnZXQ6IHVybCxcbiAgICAgICAgICAgIHRlbXBsYXRlLFxuICAgICAgICAgICAgb3ZlcndyaXRlLFxuICAgICAgICB9KTtcbiAgICAgICAgaWYgKCFpbmZvIHx8ICFpbmZvLnV1aWQpIHtcbiAgICAgICAgICAgIHRocm93IG5ldyBFcnJvcihgbmV3LWFzc2V0IOayoeaciei/lOWbnui1hOa6kOS/oeaBrzogJHt1cmx977yI5ZCM5ZCN5paH5Lu25bey5a2Y5Zyo77yf5Y+v5LygIG92ZXJ3cml0ZT10cnVl77yJYCk7XG4gICAgICAgIH1cbiAgICAgICAgY29uc3QgcmVzdWx0OiBhbnkgPSB7IHV1aWQ6IGluZm8udXVpZCwgdXJsOiBpbmZvLnVybCB8fCB1cmwsIGZpbGU6IGluZm8uZmlsZSB8fCBudWxsLCB0ZW1wbGF0ZSB9O1xuXG4gICAgICAgIGlmIChwYXJhbXM/Lm9wZW4gPT09IHRydWUpIHtcbiAgICAgICAgICAgIC8vIOS4jeWBmiBsb2FkLWVtcHR5LXNjZW5l77ya5a6D5Lya5Lqn55Sf5peg5qCH6aKY5Zy65pmv77yM5a+86Ie06ZqP5ZCO55qEIG9wZW4tc2NlbmUg5by544CM5L+d5a2Y5b2T5YmN5Zy65pmv44CN5a+56K+d5qGGXG4gICAgICAgICAgICBjb25zdCB0aW1lb3V0ID0gcGlja051bWJlcihwYXJhbXMsICdvcGVuVGltZW91dCcsIDMwMDAwKSB8fCAzMDAwMDtcbiAgICAgICAgICAgIHRyeSB7XG4gICAgICAgICAgICAgICAgYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChTQ0VORSwgJ29wZW4tc2NlbmUnLCBpbmZvLnV1aWQpO1xuICAgICAgICAgICAgfSBjYXRjaCAoZSkge1xuICAgICAgICAgICAgICAgIC8vIG9wZW4tc2NlbmUg5Y+v6IO96Z2Z6buY6KKr5b+955Wl77yM5Lqk57uZ5LiL6Z2i55qE6L2u6K+i5Yik5patXG4gICAgICAgICAgICB9XG4gICAgICAgICAgICBjb25zdCBkZWFkbGluZSA9IERhdGUubm93KCkgKyB0aW1lb3V0O1xuICAgICAgICAgICAgbGV0IGN1cnJlbnQgPSAnJztcbiAgICAgICAgICAgIHdoaWxlIChEYXRlLm5vdygpIDwgZGVhZGxpbmUpIHtcbiAgICAgICAgICAgICAgICBhd2FpdCBuZXcgUHJvbWlzZSgocmVzb2x2ZSkgPT4gc2V0VGltZW91dChyZXNvbHZlLCAzMDApKTtcbiAgICAgICAgICAgICAgICB0cnkge1xuICAgICAgICAgICAgICAgICAgICBjb25zdCBzdGF0dXM6IGFueSA9IGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoU0NFTkUsICdxdWVyeS1jdXJyZW50LXNjZW5lJyk7XG4gICAgICAgICAgICAgICAgICAgIGN1cnJlbnQgPSB0eXBlb2Ygc3RhdHVzID09PSAnc3RyaW5nJyA/IHN0YXR1cyA6IChzdGF0dXMgJiYgc3RhdHVzLnV1aWQpIHx8ICcnO1xuICAgICAgICAgICAgICAgIH0gY2F0Y2ggKGUpIHtcbiAgICAgICAgICAgICAgICAgICAgY3VycmVudCA9ICcnO1xuICAgICAgICAgICAgICAgIH1cbiAgICAgICAgICAgICAgICBpZiAoY3VycmVudCA9PT0gU3RyaW5nKGluZm8udXVpZCkpIGJyZWFrO1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgcmVzdWx0Lm9wZW5lZCA9IGN1cnJlbnQgPT09IFN0cmluZyhpbmZvLnV1aWQpO1xuICAgICAgICAgICAgcmVzdWx0LmN1cnJlbnRTY2VuZSA9IGN1cnJlbnQgfHwgbnVsbDtcbiAgICAgICAgICAgIGlmIChmcm9tUHJlZmFiTW9kZSkgcmVzdWx0LmZyb21QcmVmYWJNb2RlID0gdHJ1ZTtcbiAgICAgICAgICAgIGlmICghcmVzdWx0Lm9wZW5lZCkge1xuICAgICAgICAgICAgICAgIHJlc3VsdC5oaW50ID0gJ+i2heaXtuacquWIh+aNouWIsOaWsOWcuuaZr++8muW9k+WJjeWcuuaZr+acquS/neWtmOaXtiBvcGVuLXNjZW5lIOS8muW8ueS/neWtmOWvueivneahhu+8jOWcqOe8lui+keWZqOmHjOWkhOeQhuivpeWvueivneahhuWQjuWPr+eUqCBzY2VuZS5vcGVuIOmHjeivlSc7XG4gICAgICAgICAgICB9XG4gICAgICAgIH1cbiAgICAgICAgcmV0dXJuIHJlc3VsdDtcbiAgICB9LFxufTtcblxuY29uc3Qgc2NlbmVPcGVuOiBPcGVyYXRpb25EZWZpbml0aW9uID0ge1xuICAgIG5hbWU6ICdzY2VuZS5vcGVuJyxcbiAgICB0aXRsZTogJ+aJk+W8gOWcuuaZrycsXG4gICAgZGVzY3JpcHRpb246XG4gICAgICAgICfmjIkgZGI6Ly8g6Lev5b6E5oiWIHV1aWQg5omT5byA5oyH5a6a5Zy65pmv77yI6buY6K6k5YWI5L+d5a2Y5b2T5YmN5Zy65pmv5YaN5YiH5o2i77yMc2F2ZUN1cnJlbnQ9ZmFsc2Ug5Y+v6Lez6L+H5L+d5a2Y77yJ44CCJyArXG4gICAgICAgICfpooTliLbkvZPnvJbovpHmqKHlvI/kuIvkvJrlhYjmiqXplJnmi5Lnu53vvIhzYXZlLXNjZW5lIOWvuemihOWItuS9k+aWh+aho+aXoOaViOOAgeWIh+aNouWPr+iDveW8ueOAjOaYr+WQpuS/neWtmOOAjeWvueivneahhu+8ie+8jCcgK1xuICAgICAgICAn56Gu6K6k5YyF6KO55Zy65pmv5bmy5YeA5Y+v5LygIGFzc3VtZUNsZWFuPXRydWXvvIzmraTml7bot7Pov4fkv53lrZjkuI4gbG9hZC1lbXB0eS1zY2VuZSDnm7TmjqXliIfmjaInLFxuICAgIHBhcmFtczoge1xuICAgICAgICB1cmw6ICflnLrmma/otYTkuqcgZGI6Ly8g6Lev5b6E5oiWIHV1aWTvvIzlpoIgZGI6Ly9hc3NldHMvbG9iYnkuc2NlbmUnLFxuICAgICAgICBzYXZlQ3VycmVudDogJ+WIh+aNouWJjeaYr+WQpuS/neWtmOW9k+WJjeWcuuaZr++8jOm7mOiupCB0cnVlJyxcbiAgICAgICAgYXNzdW1lQ2xlYW46ICflvZPliY3lpITkuo7pooTliLbkvZPnvJbovpHmqKHlvI/ml7bmmK/lkKbot7Pov4flronlhajmo4Dmn6Xnu6fnu63liIfmjaLvvIjku4XpmZDnoa7orqTpooTliLbkvZPml6DmnKrkv53lrZjkv67mlLnvvInvvIzpu5jorqQgZmFsc2UnLFxuICAgICAgICB0aW1lb3V0OiAnYXNzdW1lQ2xlYW4g5YiH5o2i6Lev5b6E77yIb3Blbi1hc3NldCDpgJrpgZPvvInnmoTova7or6LotoXml7bmr6vnp5LvvIzpu5jorqQgMzAwMDAnLFxuICAgIH0sXG4gICAgc2NoZW1hOiB7XG4gICAgICAgIHR5cGU6ICdvYmplY3QnLFxuICAgICAgICBwcm9wZXJ0aWVzOiB7XG4gICAgICAgICAgICB1cmw6IHsgdHlwZTogJ3N0cmluZycsIGRlc2NyaXB0aW9uOiAn5Zy65pmv6LWE5LqnIGRiOi8vIOi3r+W+hOaIliB1dWlkJyB9LFxuICAgICAgICAgICAgc2F2ZUN1cnJlbnQ6IHsgdHlwZTogJ2Jvb2xlYW4nLCBkZXNjcmlwdGlvbjogJ+m7mOiupCB0cnVlJyB9LFxuICAgICAgICAgICAgYXNzdW1lQ2xlYW46IHsgdHlwZTogJ2Jvb2xlYW4nLCBkZXNjcmlwdGlvbjogJ+mihOWItuS9k+e8lui+keaooeW8j+S4i+i3s+i/h+WuieWFqOajgOafpe+8jOm7mOiupCBmYWxzZScgfSxcbiAgICAgICAgICAgIHRpbWVvdXQ6IHsgdHlwZTogJ2ludGVnZXInLCBkZXNjcmlwdGlvbjogJ+mihOWItuS9k+aooeW8j+WIh+aNoui9ruivoui2heaXtuavq+enku+8jOm7mOiupCAzMDAwMCcgfSxcbiAgICAgICAgfSxcbiAgICAgICAgcmVxdWlyZWQ6IFsndXJsJ10sXG4gICAgICAgIGFkZGl0aW9uYWxQcm9wZXJ0aWVzOiBmYWxzZSxcbiAgICB9LFxuICAgIGFzeW5jIHJ1bihwYXJhbXMpIHtcbiAgICAgICAgY29uc3QgdXJsID0gcGlja1N0cmluZyhwYXJhbXMsICd1cmwnLCAnJykudHJpbSgpO1xuICAgICAgICBpZiAoIXVybCkgdGhyb3cgbmV3IEVycm9yKCflv4XpobvmjIflrpogdXJs77yIZGI6Ly8g6Lev5b6E5oiWIHV1aWTvvIknKTtcbiAgICAgICAgbGV0IHV1aWQgPSB1cmw7XG4gICAgICAgIGlmICh1cmwuc3RhcnRzV2l0aCgnZGI6Ly8nKSkge1xuICAgICAgICAgICAgY29uc3QgYXNzZXRzOiBhbnlbXSA9IGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoQVNTRVRfREIsICdxdWVyeS1hc3NldHMnLCB7IHBhdHRlcm46IHVybCB9KTtcbiAgICAgICAgICAgIGNvbnN0IGhpdCA9IChhc3NldHMgfHwgW10pLmZpbmQoKGE6IGFueSkgPT4gYS51cmwgPT09IHVybCkgfHwgKGFzc2V0cyB8fCBbXSlbMF07XG4gICAgICAgICAgICBpZiAoIWhpdCB8fCAhaGl0LnV1aWQpIHRocm93IG5ldyBFcnJvcihg5om+5LiN5Yiw5Zy65pmv6LWE5LqnOiAke3VybH1gKTtcbiAgICAgICAgICAgIHV1aWQgPSBTdHJpbmcoaGl0LnV1aWQpO1xuICAgICAgICB9XG4gICAgICAgIGNvbnN0IG1vZGUgPSBhd2FpdCBkZXRlY3RQcmVmYWJNb2RlKCk7XG4gICAgICAgIGNvbnN0IGZyb21QcmVmYWIgPSBtb2RlLmluUHJlZmFiTW9kZTtcbiAgICAgICAgaWYgKGZyb21QcmVmYWIgJiYgcGFyYW1zPy5hc3N1bWVDbGVhbiAhPT0gdHJ1ZSkge1xuICAgICAgICAgICAgdGhyb3cgcHJlZmFiTW9kZUJsb2NrZWRFcnJvcihtb2RlLnByZWZhYk5hbWUsIGDmiZPlvIDlnLrmma8gJHt1cmx9YCk7XG4gICAgICAgIH1cbiAgICAgICAgY29uc3Qgc2F2ZUN1cnJlbnQgPSBwYXJhbXM/LnNhdmVDdXJyZW50ID09PSBmYWxzZSA/IGZhbHNlIDogdHJ1ZTtcbiAgICAgICAgaWYgKHNhdmVDdXJyZW50ICYmICFmcm9tUHJlZmFiKSB7XG4gICAgICAgICAgICB0cnkge1xuICAgICAgICAgICAgICAgIGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoU0NFTkUsICdzYXZlLXNjZW5lJyk7XG4gICAgICAgICAgICB9IGNhdGNoIChlKSB7XG4gICAgICAgICAgICAgICAgLy8g5L+d5a2Y5aSx6LSl5LiN6Zi75pat5YiH5o2iXG4gICAgICAgICAgICB9XG4gICAgICAgIH1cbiAgICAgICAgaWYgKGZyb21QcmVmYWIpIHtcbiAgICAgICAgICAgIC8vIOWunua1i++8iDIwMjYtMTDvvInvvJrpooTliLbkvZPmqKHlvI/kuIsgb3Blbi1zY2VuZSDlr7njgIzlt7LliqDovb3nmoTlnLrmma8gdXVpZOOAje+8iOiDjOWQjueahOWcuuaZr+mhteetvu+8ieS8muiiq+W/veeVpe+8jFxuICAgICAgICAgICAgLy8g5a+55pyq5Yqg6L2955qE5Zy65pmv5Y+v5Lul5q2j5bi45YiH5o2i77ybY2xvc2Utc2NlbmUg5Zyo6K+l5qih5byP5LiL5peg5pWI44CB5LiN6KaB55So44CCXG4gICAgICAgICAgICAvLyBxdWVyeS1jdXJyZW50LXNjZW5lIOWcqOivpeaooeW8j+S4i+aYr+ebsueahO+8iOi/lOWbnuWMheijueWcuuaZryB1dWlk77yJ77yM5omA5Lul5YWI55SoIGRldGVjdFByZWZhYk1vZGUg5Yik5pat5piv5ZCm6ISx56a7XG4gICAgICAgICAgICB0cnkge1xuICAgICAgICAgICAgICAgIGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoU0NFTkUsICdvcGVuLXNjZW5lJywgdXVpZCk7XG4gICAgICAgICAgICB9IGNhdGNoIChlKSB7XG4gICAgICAgICAgICAgICAgLy8g5Y+v6IO96Z2Z6buY6KKr5b+955Wl77yM5Lqk57uZ6L2u6K+i5Yik5patXG4gICAgICAgICAgICB9XG4gICAgICAgICAgICBjb25zdCBkZWFkbGluZSA9IERhdGUubm93KCkgKyAocGlja051bWJlcihwYXJhbXMsICd0aW1lb3V0JywgMzAwMDApIHx8IDMwMDAwKTtcbiAgICAgICAgICAgIGxldCBleGl0ZWQgPSBmYWxzZTtcbiAgICAgICAgICAgIHdoaWxlIChEYXRlLm5vdygpIDwgZGVhZGxpbmUpIHtcbiAgICAgICAgICAgICAgICBhd2FpdCBuZXcgUHJvbWlzZSgocmVzb2x2ZSkgPT4gc2V0VGltZW91dChyZXNvbHZlLCAzMDApKTtcbiAgICAgICAgICAgICAgICBjb25zdCBub3cgPSBhd2FpdCBkZXRlY3RQcmVmYWJNb2RlKCk7XG4gICAgICAgICAgICAgICAgaWYgKCFub3cuaW5QcmVmYWJNb2RlKSB7XG4gICAgICAgICAgICAgICAgICAgIGV4aXRlZCA9IHRydWU7XG4gICAgICAgICAgICAgICAgICAgIGJyZWFrO1xuICAgICAgICAgICAgICAgIH1cbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIGlmICghZXhpdGVkKSB7XG4gICAgICAgICAgICAgICAgcmV0dXJuIHtcbiAgICAgICAgICAgICAgICAgICAgb3BlbmVkOiBmYWxzZSxcbiAgICAgICAgICAgICAgICAgICAgc2NlbmVVdWlkOiB1dWlkLFxuICAgICAgICAgICAgICAgICAgICBmcm9tUHJlZmFiTW9kZTogdHJ1ZSxcbiAgICAgICAgICAgICAgICAgICAgaGludDogJ29wZW4tc2NlbmUg5pyq55Sf5pWI77ya55uu5qCH5Zy65pmv5Y+v6IO95q2j5piv6aKE5Yi25L2T6IOM5ZCO55qE5Zy65pmv6aG1562+77yI5bey5Yqg6L2955qEIHV1aWQg5Lya6KKr5b+955Wl77yJ44CC5YWI6ZqP5L6/5omT5byA5Y+m5LiA5Liq5pyq5Yqg6L2955qE5Zy65pmv6ISx56a76aKE5Yi25L2T5qih5byP77yM5YaN5YiH5Zue55uu5qCH5Zy65pmvJyxcbiAgICAgICAgICAgICAgICB9O1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgbGV0IGN1cnJlbnQgPSAnJztcbiAgICAgICAgICAgIGNvbnN0IGNvbmZpcm1EZWFkbGluZSA9IERhdGUubm93KCkgKyAxMDAwMDtcbiAgICAgICAgICAgIHdoaWxlIChEYXRlLm5vdygpIDwgY29uZmlybURlYWRsaW5lKSB7XG4gICAgICAgICAgICAgICAgdHJ5IHtcbiAgICAgICAgICAgICAgICAgICAgY29uc3Qgc3Q6IGFueSA9IGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoU0NFTkUsICdxdWVyeS1jdXJyZW50LXNjZW5lJyk7XG4gICAgICAgICAgICAgICAgICAgIGN1cnJlbnQgPSB0eXBlb2Ygc3QgPT09ICdzdHJpbmcnID8gc3QgOiAoc3QgJiYgc3QudXVpZCkgfHwgJyc7XG4gICAgICAgICAgICAgICAgfSBjYXRjaCAoZSkge1xuICAgICAgICAgICAgICAgICAgICBjdXJyZW50ID0gJyc7XG4gICAgICAgICAgICAgICAgfVxuICAgICAgICAgICAgICAgIGlmIChjdXJyZW50ID09PSB1dWlkKSBicmVhaztcbiAgICAgICAgICAgICAgICBhd2FpdCBuZXcgUHJvbWlzZSgocmVzb2x2ZSkgPT4gc2V0VGltZW91dChyZXNvbHZlLCAzMDApKTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIGNvbnN0IHJlc3VsdDogYW55ID0geyBvcGVuZWQ6IGN1cnJlbnQgPT09IHV1aWQsIHNjZW5lVXVpZDogdXVpZCwgZnJvbVByZWZhYk1vZGU6IHRydWUsIGN1cnJlbnRTY2VuZTogY3VycmVudCB8fCBudWxsIH07XG4gICAgICAgICAgICBpZiAoIXJlc3VsdC5vcGVuZWQpIHtcbiAgICAgICAgICAgICAgICByZXN1bHQuaGludCA9ICflt7LohLHnprvpooTliLbkvZPmqKHlvI/vvIzkvYbnm67moIflnLrmma/liIfmjaLmnKrnoa7orqTvvIjlj6/ph43or5Ugc2NlbmUub3Blbu+8iSc7XG4gICAgICAgICAgICB9XG4gICAgICAgICAgICByZXR1cm4gcmVzdWx0O1xuICAgICAgICB9XG4gICAgICAgIC8vIG9wZW4tc2NlbmUg5Y+v6IO95aSN55So5YaF5a2Y6YeM55qE6ISP5Zy65pmv77yI5a+55bey5Yqg6L29IHV1aWQg5Lya6KKr5b+955Wl77yJ77ya5YWI5YiH56m65Zy65pmv5by65Yi25bmy5YeA6YeN6L29XG4gICAgICAgIGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoU0NFTkUsICdsb2FkLWVtcHR5LXNjZW5lJyk7XG4gICAgICAgIGNvbnN0IG9wZW5lZCA9IGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoU0NFTkUsICdvcGVuLXNjZW5lJywgdXVpZCk7XG4gICAgICAgIHJldHVybiB7IG9wZW5lZCwgc2NlbmVVdWlkOiB1dWlkIH07XG4gICAgfSxcbn07XG5cbmNvbnN0IHNjZW5lQ2xvc2U6IE9wZXJhdGlvbkRlZmluaXRpb24gPSB7XG4gICAgbmFtZTogJ3NjZW5lLmNsb3NlJyxcbiAgICB0aXRsZTogJ+WFs+mXreW9k+WJjeWcuuaZrycsXG4gICAgZGVzY3JpcHRpb246XG4gICAgICAgICflhbPpl63lvZPliY3lnLrmma/mlofmoaPvvIhzY2VuZS9jbG9zZS1zY2VuZe+8ieOAguaguOW/g+eUqOmAlO+8muWklumDqOebtOaUuei/hyAuc2NlbmUg5paH5Lu25ZCO5by65Yi26YeN5byA4oCU4oCUJyArXG4gICAgICAgICflnLrmma/mlofmoaPliIfotbDlkI7ku43pqbvnlZnlhoXlrZjvvIjpobXnrb7nvJPlrZjvvInvvIxzY2VuZS5vcGVuIOWvueW3suWKoOi9veaWh+aho+WPquS8mua/gOa0u+S4jeS8mumHjeaWsOino+aekOaWh+S7tu+8jCcgK1xuICAgICAgICAn5omA5Lul44CM5r+A5rS755uu5qCH5Zy65pmvIOKGkiBzY2VuZS5jbG9zZSDpqbHpgJAg4oaSIOaUueaWh+S7tiDihpIgYXNzZXQuaW1wb3J0IOWIt+aWsCDihpIgc2NlbmUub3BlbuOAjeaJjeiDveiuqeWklumDqOS/ruaUueeUn+aViOOAgicgK1xuICAgICAgICAn5pyJ5pyq5L+d5a2Y5pS55Yqo5pe25YWz6Zet5Lya5by544CM5piv5ZCm5L+d5a2Y44CN5a+56K+d5qGG5LiU5peg5rOV6Ieq5Yqo5aSE55CG77yM5pys5pON5L2c5YWI5p+lIHF1ZXJ5LWRpcnR577yM6ISP5YiZ55u05o6l5ouS57udJyArXG4gICAgICAgICfvvIjlhYggc2NlbmUuc2F2Ze+8jOaIluehruiupOWPr+S4ouW8g+aXtuS8oCBmb3JjZT10cnVl77yJ44CC6aKE5Yi25L2T57yW6L6R5qih5byP5LiLIGNsb3NlLXNjZW5lIOaXoOaViO+8jOebtOaOpeaLkue7neOAgicsXG4gICAgcGFyYW1zOiB7XG4gICAgICAgIGZvcmNlOiAn5pyJ5pyq5L+d5a2Y5pS55Yqo5pe25piv5ZCm5LuN5bCd6K+V5YWz6Zet77yI5Y+v6IO95by55L+d5a2Y5a+56K+d5qGG6Zi75aGe77yJ77yM6buY6K6kIGZhbHNlJyxcbiAgICB9LFxuICAgIHNjaGVtYToge1xuICAgICAgICB0eXBlOiAnb2JqZWN0JyxcbiAgICAgICAgcHJvcGVydGllczoge1xuICAgICAgICAgICAgZm9yY2U6IHsgdHlwZTogJ2Jvb2xlYW4nLCBkZXNjcmlwdGlvbjogJ+m7mOiupCBmYWxzZScgfSxcbiAgICAgICAgfSxcbiAgICAgICAgYWRkaXRpb25hbFByb3BlcnRpZXM6IGZhbHNlLFxuICAgIH0sXG4gICAgYXN5bmMgcnVuKHBhcmFtcykge1xuICAgICAgICBjb25zdCBtb2RlID0gYXdhaXQgZGV0ZWN0UHJlZmFiTW9kZSgpO1xuICAgICAgICBpZiAobW9kZS5pblByZWZhYk1vZGUpIHRocm93IHByZWZhYk1vZGVCbG9ja2VkRXJyb3IobW9kZS5wcmVmYWJOYW1lLCAn5YWz6Zet5Zy65pmv5paH5qGjJyk7XG4gICAgICAgIGxldCBkaXJ0eSA9IGZhbHNlO1xuICAgICAgICB0cnkge1xuICAgICAgICAgICAgZGlydHkgPSBkdW1wVmFsdWU8Ym9vbGVhbj4oYXdhaXQgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdChTQ0VORSwgJ3F1ZXJ5LWRpcnR5JyksIGZhbHNlKSA9PT0gdHJ1ZTtcbiAgICAgICAgfSBjYXRjaCAoZSkge1xuICAgICAgICAgICAgLy8gcXVlcnktZGlydHkg5LiN5Y+v55So5pe25oyJ5LiN6ISP5aSE55CG77yIY2xvc2Utc2NlbmUg6Ieq6Lqr5a+56ISP5Zy65pmv55qE6KGM5Li65Lqk55Sx57yW6L6R5Zmo77yJXG4gICAgICAgIH1cbiAgICAgICAgaWYgKGRpcnR5ICYmIHBhcmFtcz8uZm9yY2UgIT09IHRydWUpIHtcbiAgICAgICAgICAgIHRocm93IG5ldyBFcnJvcign5b2T5YmN5Zy65pmv5pyJ5pyq5L+d5a2Y5pS55Yqo77yM5YWz6Zet5Lya5by544CM5piv5ZCm5L+d5a2Y44CN5a+56K+d5qGG44CC6K+35YWIIHNjZW5lLnNhdmXvvJvnoa7orqTlj6/kuKLlvIPml7bkvKAgZm9yY2U9dHJ1ZeOAgicpO1xuICAgICAgICB9XG4gICAgICAgIGNvbnN0IGNsb3NlZCA9IGR1bXBWYWx1ZTxib29sZWFuPihhd2FpdCBFZGl0b3IuTWVzc2FnZS5yZXF1ZXN0KFNDRU5FLCAnY2xvc2Utc2NlbmUnKSwgZmFsc2UpO1xuICAgICAgICBsZXQgY3VycmVudCA9ICcnO1xuICAgICAgICB0cnkge1xuICAgICAgICAgICAgY3VycmVudCA9IGR1bXBWYWx1ZTxzdHJpbmc+KGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoU0NFTkUsICdxdWVyeS1jdXJyZW50LXNjZW5lJyksICcnKSB8fCAnJztcbiAgICAgICAgfSBjYXRjaCAoZSkge1xuICAgICAgICAgICAgLy8g5YWz6Zet5ZCO5Y+v6IO95rKh5pyJ5rS75Yqo5paH5qGj77yMcXVlcnkg5aSx6LSl5bGe5q2j5bi4XG4gICAgICAgIH1cbiAgICAgICAgcmV0dXJuIHsgY2xvc2VkLCBjdXJyZW50U2NlbmU6IGN1cnJlbnQgfHwgbnVsbCB9O1xuICAgIH0sXG59O1xuXG5jb25zdCBwcm9qZWN0U2V0RGVzaWduUmVzb2x1dGlvbjogT3BlcmF0aW9uRGVmaW5pdGlvbiA9IHtcbiAgICBuYW1lOiAncHJvamVjdC5zZXREZXNpZ25SZXNvbHV0aW9uJyxcbiAgICB0aXRsZTogJ+iuvue9rumhueebruiuvuiuoeWIhui+qOeOhycsXG4gICAgZGVzY3JpcHRpb246XG4gICAgICAgICforr7nva7pobnnm67orr7orqHliIbovqjnjofvvIjnrYnku7fkuo4g6aG555uu6K6+572u4oaS6aG555uuIOmdouadv++8mkVkaXRvci5Qcm9maWxlLnNldFByb2plY3Qg5oyB5LmF5YyW5YiwIHNldHRpbmdzL3YyL3BhY2thZ2VzL3Byb2plY3QuanNvbu+8jCcgK1xuICAgICAgICAn5YaN5Y+RIHByb2plY3QvY2hhbmdlLWRlc2lnbi1yZXNvbHV0aW9u77yMc2NlbmUg5omp5bGV55uR5ZCs6K+l5bm/5pKt5Yi35paw55S75biD77yJ44CCJyArXG4gICAgICAgICd3aWR0aC9oZWlnaHQg5b+F5aGr77yIMX44MTkyIOaVtOaVsO+8ie+8jGZpdFdpZHRoL2ZpdEhlaWdodCDnvLrnnIHmsr/nlKjlvZPliY3lgLzvvJvov5Tlm57lm57or7vlgLzkuI7okL3nm5jmoKHpqoznu5PmnpzjgIInLFxuICAgIHBhcmFtczoge1xuICAgICAgICB3aWR0aDogJ+iuvuiuoeWIhui+qOeOh+Wuve+8jOWmgiA3MjAnLFxuICAgICAgICBoZWlnaHQ6ICforr7orqHliIbovqjnjofpq5jvvIzlpoIgMTI4MCcsXG4gICAgICAgIGZpdFdpZHRoOiAn5Y+v6YCJ44CC5piv5ZCm6YCC6YWN5a695bqm77yM57y655yB5rK/55So5b2T5YmN5YC8JyxcbiAgICAgICAgZml0SGVpZ2h0OiAn5Y+v6YCJ44CC5piv5ZCm6YCC6YWN6auY5bqm77yM57y655yB5rK/55So5b2T5YmN5YC8JyxcbiAgICB9LFxuICAgIHNjaGVtYToge1xuICAgICAgICB0eXBlOiAnb2JqZWN0JyxcbiAgICAgICAgcHJvcGVydGllczoge1xuICAgICAgICAgICAgd2lkdGg6IHsgdHlwZTogJ2ludGVnZXInLCBtaW5pbXVtOiAxLCBtYXhpbXVtOiA4MTkyLCBkZXNjcmlwdGlvbjogJ+iuvuiuoeWIhui+qOeOh+Wuve+8jOWmgiA3MjAnIH0sXG4gICAgICAgICAgICBoZWlnaHQ6IHsgdHlwZTogJ2ludGVnZXInLCBtaW5pbXVtOiAxLCBtYXhpbXVtOiA4MTkyLCBkZXNjcmlwdGlvbjogJ+iuvuiuoeWIhui+qOeOh+mrmO+8jOWmgiAxMjgwJyB9LFxuICAgICAgICAgICAgZml0V2lkdGg6IHsgdHlwZTogJ2Jvb2xlYW4nLCBkZXNjcmlwdGlvbjogJ+WPr+mAieOAguaYr+WQpumAgumFjeWuveW6pu+8jOe8uuecgeayv+eUqOW9k+WJjeWAvCcgfSxcbiAgICAgICAgICAgIGZpdEhlaWdodDogeyB0eXBlOiAnYm9vbGVhbicsIGRlc2NyaXB0aW9uOiAn5Y+v6YCJ44CC5piv5ZCm6YCC6YWN6auY5bqm77yM57y655yB5rK/55So5b2T5YmN5YC8JyB9LFxuICAgICAgICB9LFxuICAgICAgICByZXF1aXJlZDogWyd3aWR0aCcsICdoZWlnaHQnXSxcbiAgICAgICAgYWRkaXRpb25hbFByb3BlcnRpZXM6IGZhbHNlLFxuICAgIH0sXG4gICAgYXN5bmMgcnVuKHBhcmFtcykge1xuICAgICAgICBjb25zdCB3aWR0aCA9IE1hdGgucm91bmQocGlja051bWJlcihwYXJhbXMsICd3aWR0aCcsIDApKTtcbiAgICAgICAgY29uc3QgaGVpZ2h0ID0gTWF0aC5yb3VuZChwaWNrTnVtYmVyKHBhcmFtcywgJ2hlaWdodCcsIDApKTtcbiAgICAgICAgaWYgKCEod2lkdGggPj0gMSAmJiB3aWR0aCA8PSA4MTkyKSB8fCAhKGhlaWdodCA+PSAxICYmIGhlaWdodCA8PSA4MTkyKSkge1xuICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKGB3aWR0aC9oZWlnaHQg5b+F6aG75pivIDF+ODE5MiDnmoTmlbTmlbDvvIzmlLbliLA6ICR7SlNPTi5zdHJpbmdpZnkocGFyYW1zPy53aWR0aCl9IHggJHtKU09OLnN0cmluZ2lmeShwYXJhbXM/LmhlaWdodCl9YCk7XG4gICAgICAgIH1cblxuICAgICAgICAvLyDlvZPliY3lgLzvvJrlrpjmlrkgcXVlcnktZGVzaWduLXJlc29sdXRpb24g5raI5oGv5LyY5YWI77yM5Y+W5LiN5Yiw6YCA5ZueIFByb2ZpbGVcbiAgICAgICAgbGV0IGN1cnJlbnQ6IGFueSA9IG51bGw7XG4gICAgICAgIHRyeSB7XG4gICAgICAgICAgICBjdXJyZW50ID0gYXdhaXQgKEVkaXRvci5NZXNzYWdlLnJlcXVlc3QgYXMgYW55KSgncHJvamVjdCcsICdxdWVyeS1kZXNpZ24tcmVzb2x1dGlvbicpO1xuICAgICAgICB9IGNhdGNoIChlKSB7XG4gICAgICAgICAgICBjdXJyZW50ID0gbnVsbDtcbiAgICAgICAgfVxuICAgICAgICBpZiAoIWN1cnJlbnQgfHwgdHlwZW9mIGN1cnJlbnQgIT09ICdvYmplY3QnKSB7XG4gICAgICAgICAgICBjdXJyZW50ID0gYXdhaXQgRWRpdG9yLlByb2ZpbGUuZ2V0UHJvamVjdCgncHJvamVjdCcsICdnZW5lcmFsLmRlc2lnblJlc29sdXRpb24nKTtcbiAgICAgICAgfVxuICAgICAgICBjb25zdCBiZWZvcmUgPSB7XG4gICAgICAgICAgICB3aWR0aDogTWF0aC5yb3VuZChOdW1iZXIoY3VycmVudD8ud2lkdGgpKSB8fCAwLFxuICAgICAgICAgICAgaGVpZ2h0OiBNYXRoLnJvdW5kKE51bWJlcihjdXJyZW50Py5oZWlnaHQpKSB8fCAwLFxuICAgICAgICAgICAgZml0V2lkdGg6IGN1cnJlbnQ/LmZpdFdpZHRoID09PSB0cnVlLFxuICAgICAgICAgICAgZml0SGVpZ2h0OiBjdXJyZW50Py5maXRIZWlnaHQgPT09IHRydWUsXG4gICAgICAgIH07XG5cbiAgICAgICAgY29uc3QgcmVzb2x1dGlvbiA9IHtcbiAgICAgICAgICAgIHdpZHRoLFxuICAgICAgICAgICAgaGVpZ2h0LFxuICAgICAgICAgICAgZml0V2lkdGg6IHR5cGVvZiBwYXJhbXM/LmZpdFdpZHRoID09PSAnYm9vbGVhbicgPyBwYXJhbXMuZml0V2lkdGggOiBiZWZvcmUuZml0V2lkdGgsXG4gICAgICAgICAgICBmaXRIZWlnaHQ6IHR5cGVvZiBwYXJhbXM/LmZpdEhlaWdodCA9PT0gJ2Jvb2xlYW4nID8gcGFyYW1zLmZpdEhlaWdodCA6IGJlZm9yZS5maXRIZWlnaHQsXG4gICAgICAgIH07XG5cbiAgICAgICAgLy8g5oyB5LmF5YyW77yIc2V0dGluZ3MvdjIvcGFja2FnZXMvcHJvamVjdC5qc29u77yJ77yM5a6Y5pa5IFByb2ZpbGUgQVBJXG4gICAgICAgIGF3YWl0IEVkaXRvci5Qcm9maWxlLnNldFByb2plY3QoJ3Byb2plY3QnLCAnZ2VuZXJhbC5kZXNpZ25SZXNvbHV0aW9uJywgcmVzb2x1dGlvbik7XG4gICAgICAgIC8vIOW6lOeUqO+8muS4juiuvue9rumdouadv+WQjOS4gOadoea2iOaBr++8jHNjZW5lIOaJqeWxleebkeWQrOWQjuWIt+aWsOeUu+W4g1xuICAgICAgICBhd2FpdCAoRWRpdG9yLk1lc3NhZ2UucmVxdWVzdCBhcyBhbnkpKCdwcm9qZWN0JywgJ2NoYW5nZS1kZXNpZ24tcmVzb2x1dGlvbicsIHJlc29sdXRpb24pO1xuXG4gICAgICAgIC8vIOWbnuivu+mqjOivgVxuICAgICAgICBsZXQgcXVlcmllZDogYW55ID0gbnVsbDtcbiAgICAgICAgdHJ5IHtcbiAgICAgICAgICAgIHF1ZXJpZWQgPSBhd2FpdCAoRWRpdG9yLk1lc3NhZ2UucmVxdWVzdCBhcyBhbnkpKCdwcm9qZWN0JywgJ3F1ZXJ5LWRlc2lnbi1yZXNvbHV0aW9uJyk7XG4gICAgICAgIH0gY2F0Y2ggKGUpIHtcbiAgICAgICAgICAgIHF1ZXJpZWQgPSBudWxsO1xuICAgICAgICB9XG4gICAgICAgIC8vIOiQveebmOagoemqjO+8iFByb2ZpbGUg5byC5q2l5YaZ55uY77yM56iN562J5YaN6K+777yMYmVzdCBlZmZvcnTvvIlcbiAgICAgICAgYXdhaXQgc2xlZXAoNTAwKTtcbiAgICAgICAgbGV0IGZpbGU6IGFueSA9IG51bGw7XG4gICAgICAgIHRyeSB7XG4gICAgICAgICAgICBjb25zdCByYXcgPSBKU09OLnBhcnNlKGF3YWl0IHJlYWRGaWxlKGpvaW4ocHJvamVjdFJvb3QoKSwgJ3NldHRpbmdzJywgJ3YyJywgJ3BhY2thZ2VzJywgJ3Byb2plY3QuanNvbicpLCAndXRmOCcpKTtcbiAgICAgICAgICAgIGZpbGUgPSByYXc/LmdlbmVyYWw/LmRlc2lnblJlc29sdXRpb24gPz8gbnVsbDtcbiAgICAgICAgfSBjYXRjaCAoZSkge1xuICAgICAgICAgICAgZmlsZSA9IG51bGw7XG4gICAgICAgIH1cbiAgICAgICAgY29uc3QgcGVyc2lzdGVkID0gISEoXG4gICAgICAgICAgICBmaWxlICYmXG4gICAgICAgICAgICBOdW1iZXIoZmlsZS53aWR0aCkgPT09IHdpZHRoICYmXG4gICAgICAgICAgICBOdW1iZXIoZmlsZS5oZWlnaHQpID09PSBoZWlnaHQgJiZcbiAgICAgICAgICAgIGZpbGUuZml0V2lkdGggPT09IHJlc29sdXRpb24uZml0V2lkdGggJiZcbiAgICAgICAgICAgIGZpbGUuZml0SGVpZ2h0ID09PSByZXNvbHV0aW9uLmZpdEhlaWdodFxuICAgICAgICApO1xuICAgICAgICByZXR1cm4geyBiZWZvcmUsIGFwcGxpZWQ6IHJlc29sdXRpb24sIHF1ZXJpZWQsIGZpbGUsIHBlcnNpc3RlZCB9O1xuICAgIH0sXG59O1xuXG5jb25zdCBub2RlQ3JlYXRlQ29tcG9uZW50TXNnOiBPcGVyYXRpb25EZWZpbml0aW9uID0ge1xuICAgIG5hbWU6ICdub2RlLmNyZWF0ZUNvbXBvbmVudE1zZycsXG4gICAgdGl0bGU6ICfmjILovb3nu4Tku7bvvIjmtojmga/pgJrpgZPnm7TpgJrvvIknLFxuICAgIGRlc2NyaXB0aW9uOiAn55u05o6l6LWwIHNjZW5lL2NyZWF0ZS1jb21wb25lbnQg5raI5oGv5oyC57uE5Lu277yM5pSv5oyB6Ieq5a6a5LmJ6ISa5pysIGNpZO+8iOS4jei/m+W8leaTjumAmumBk++8iScsXG4gICAgcGFyYW1zOiB7XG4gICAgICAgIG5vZGU6ICfoioLngrkgdXVpZCcsXG4gICAgICAgIGNvbXBvbmVudDogJ+e7hOS7tiBjaWQg5oiW57G75ZCN77yI5Y+v5Lul5piv55So5oi36ISa5pysIGNpZO+8iScsXG4gICAgfSxcbiAgICBzY2hlbWE6IHtcbiAgICAgICAgdHlwZTogJ29iamVjdCcsXG4gICAgICAgIHByb3BlcnRpZXM6IHtcbiAgICAgICAgICAgIG5vZGU6IHsgdHlwZTogJ3N0cmluZycsIGRlc2NyaXB0aW9uOiAn6IqC54K5IHV1aWQnIH0sXG4gICAgICAgICAgICBjb21wb25lbnQ6IHsgdHlwZTogJ3N0cmluZycsIGRlc2NyaXB0aW9uOiAn57uE5Lu2IGNpZCDmiJbnsbvlkI0nIH0sXG4gICAgICAgIH0sXG4gICAgICAgIHJlcXVpcmVkOiBbJ25vZGUnLCAnY29tcG9uZW50J10sXG4gICAgICAgIGFkZGl0aW9uYWxQcm9wZXJ0aWVzOiBmYWxzZSxcbiAgICB9LFxuICAgIGFzeW5jIHJ1bihwYXJhbXMpIHtcbiAgICAgICAgY29uc3Qgbm9kZSA9IHBpY2tTdHJpbmcocGFyYW1zLCAnbm9kZScsICcnKS50cmltKCk7XG4gICAgICAgIGNvbnN0IGNvbXBvbmVudCA9IHBpY2tTdHJpbmcocGFyYW1zLCAnY29tcG9uZW50JywgJycpLnRyaW0oKTtcbiAgICAgICAgaWYgKCFub2RlIHx8ICFjb21wb25lbnQpIHRocm93IG5ldyBFcnJvcign6ZyA6KaBIG5vZGUg5LiOIGNvbXBvbmVudCcpO1xuICAgICAgICAvLyDluYLnrYnvvJrlt7LmnInlkIznsbvlnovnu4Tku7bnm7TmjqXov5Tlm57vvIzkuI3ph43lpI3op6blj5EgY3JlYXRlLWNvbXBvbmVudO+8iOWQpuWImee8lui+keWZqOS8muaJk+WNsOitpuWRiu+8iVxuICAgICAgICBjb25zdCBjb21wc0JlZm9yZSA9IGF3YWl0IHF1ZXJ5Tm9kZUNvbXBvbmVudHMobm9kZSk7XG4gICAgICAgIGNvbnN0IGNhbmRpZGF0ZXMgPSBhd2FpdCByZXNvbHZlQ29tcG9uZW50Q2FuZGlkYXRlcyhjb21wb25lbnQpO1xuICAgICAgICBjb25zdCBleGlzdGluZyA9IG1hdGNoRXhpc3RpbmdDb21wb25lbnQoY29tcHNCZWZvcmUsIGNhbmRpZGF0ZXMpO1xuICAgICAgICBpZiAoZXhpc3RpbmcpIHtcbiAgICAgICAgICAgIHJldHVybiB7XG4gICAgICAgICAgICAgICAgbm9kZSxcbiAgICAgICAgICAgICAgICBjb21wb25lbnQsXG4gICAgICAgICAgICAgICAgYWxyZWFkeUV4aXN0czogdHJ1ZSxcbiAgICAgICAgICAgICAgICBleGlzdGluZzogeyB1dWlkOiBleGlzdGluZy51dWlkLCB0eXBlOiBleGlzdGluZy50eXBlLCBuYW1lOiBleGlzdGluZy5uYW1lIH0sXG4gICAgICAgICAgICAgICAgY29tcG9uZW50czogY29tcHNCZWZvcmUsXG4gICAgICAgICAgICB9O1xuICAgICAgICB9XG4gICAgICAgIGF3YWl0IEVkaXRvci5NZXNzYWdlLnJlcXVlc3QoU0NFTkUsICdjcmVhdGUtY29tcG9uZW50JywgeyB1dWlkOiBub2RlLCBjb21wb25lbnQgfSk7XG4gICAgICAgIGNvbnN0IGNvbXBzOiBhbnlbXSA9IGF3YWl0IHF1ZXJ5Tm9kZUNvbXBvbmVudHMobm9kZSk7XG4gICAgICAgIHJldHVybiB7IG5vZGUsIGNvbXBvbmVudCwgY29tcG9uZW50czogY29tcHMgfTtcbiAgICB9LFxufTtcblxuLy8gLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLSDpgJrnlKjmibnph49cblxuLyoqXG4gKiDmiorlj4LmlbDph4znmoQgXCIkPGk+LjxhLmIuYz5cIiDmqKHmnb/mm7/mjaLmiJDnrKwgaSDpobnmiafooYznu5Pmnpzph4znmoTlr7nlupTlgLzvvIjmlK/mjIHlr7nosaEv5pWw57uE5YaF5bWM5aWX77yJ44CCXG4gKiDkuKTnp43ot6/lvoTlhpnms5XnrYnku7fvvJpcbiAqICAgXCIkMC5kYXRhLnV1aWRcIiDigJTigJQg5LuOIHJlc3VsdHNbaV0g6LW35YaZ5YWo77yI5LiO5paH5qGj56S65L6L44CB57uT5p6cIEpTT04g55qE5a2X6Z2i57uT5p6E5LiA6Ie077yJ77ybXG4gKiAgIFwiJDAudXVpZFwiICAgICAg4oCU4oCUIOebuOWvuSByZXN1bHRzW2ldLmRhdGEg55qE55+t5YaZ5rOV44CCXG4gKiDot6/lvoTmrrXmlK/mjIHmlbDnu4TkuIvmoIfvvIjlpoIgXCIkMC5ub2Rlc1sxXS51dWlkXCLvvIzlr7nlupQgbm9kZS5jcmVhdGUg6L+U5Zue55qE57uT5p6E5YyW5a2Q5qCR77yJ44CCXG4gKi9cbmZ1bmN0aW9uIHJlc29sdmVSZXN1bHRSZWZzKHZhbHVlOiBhbnksIHJlc3VsdHM6IEJhdGNoSXRlbVJlc3VsdFtdKTogYW55IHtcbiAgICBpZiAodHlwZW9mIHZhbHVlID09PSAnc3RyaW5nJykge1xuICAgICAgICBpZiAoIS9eXFwkXFxkKyg/OiR8KD86XFwufFxcWylcXFMqJCkvLnRlc3QodmFsdWUpKSByZXR1cm4gdmFsdWU7XG4gICAgICAgIGNvbnN0IHJlZiA9IC9eXFwkKFxcZCspKCg/OlxcLlxcdyt8XFxbXFxkK1xcXSkqKSQvLmV4ZWModmFsdWUpO1xuICAgICAgICBpZiAoIXJlZikgdGhyb3cgbmV3IEVycm9yKGDml6DmlYjnmoTmibnlpITnkIblvJXnlKjvvJoke3ZhbHVlfWApO1xuICAgICAgICBjb25zdCBpdGVtID0gcmVzdWx0c1tOdW1iZXIocmVmWzFdKV07XG4gICAgICAgIGlmICghaXRlbSB8fCAhaXRlbS5vaykgdGhyb3cgbmV3IEVycm9yKGDlvJXnlKggJHt2YWx1ZX0g5aSx6LSl77ya56ysICR7cmVmWzFdfSDpobnlsJrmnKrmiJDlip/miafooYxgKTtcbiAgICAgICAgY29uc3Qga2V5cyA9IHJlZlsyXS5tYXRjaCgvXFx3Ky9nKSB8fCBbXTtcbiAgICAgICAgaWYgKGtleXNbMF0gPT09ICdkYXRhJykga2V5cy5zaGlmdCgpO1xuICAgICAgICBsZXQgY3VycmVudCA9IGl0ZW0uZGF0YTtcbiAgICAgICAgZm9yIChjb25zdCBrZXkgb2Yga2V5cykge1xuICAgICAgICAgICAgaWYgKGN1cnJlbnQgPT09IG51bGwgfHwgdHlwZW9mIGN1cnJlbnQgIT09ICdvYmplY3QnIHx8ICFPYmplY3QucHJvdG90eXBlLmhhc093blByb3BlcnR5LmNhbGwoY3VycmVudCwga2V5KSkge1xuICAgICAgICAgICAgICAgIHRocm93IG5ldyBFcnJvcihg5byV55SoICR7dmFsdWV9IOWksei0pe+8mue7k+aenOi3r+W+hOS4jeWtmOWcqO+8iCR7a2V5fe+8iWApO1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgY3VycmVudCA9IGN1cnJlbnRba2V5XTtcbiAgICAgICAgfVxuICAgICAgICBpZiAoY3VycmVudCA9PT0gdW5kZWZpbmVkKSB0aHJvdyBuZXcgRXJyb3IoYOW8leeUqCAke3ZhbHVlfSDlpLHotKXvvJrnu5PmnpzmsqHmnInlgLxgKTtcbiAgICAgICAgcmV0dXJuIGN1cnJlbnQ7XG4gICAgfVxuICAgIGlmIChBcnJheS5pc0FycmF5KHZhbHVlKSkgcmV0dXJuIHZhbHVlLm1hcCgodikgPT4gcmVzb2x2ZVJlc3VsdFJlZnModiwgcmVzdWx0cykpO1xuICAgIGlmICh2YWx1ZSAmJiB0eXBlb2YgdmFsdWUgPT09ICdvYmplY3QnKSB7XG4gICAgICAgIGNvbnN0IG91dDogeyBba2V5OiBzdHJpbmddOiBhbnkgfSA9IE9iamVjdC5jcmVhdGUobnVsbCk7XG4gICAgICAgIGZvciAoY29uc3Qga2V5IG9mIE9iamVjdC5rZXlzKHZhbHVlKSkgb3V0W2tleV0gPSByZXNvbHZlUmVzdWx0UmVmcyh2YWx1ZVtrZXldLCByZXN1bHRzKTtcbiAgICAgICAgcmV0dXJuIG91dDtcbiAgICB9XG4gICAgcmV0dXJuIHZhbHVlO1xufVxuXG5pbnRlcmZhY2UgQmF0Y2hJdGVtUmVzdWx0IHtcbiAgICBpbmRleDogbnVtYmVyO1xuICAgIG9wOiBzdHJpbmc7XG4gICAgb2s6IGJvb2xlYW47XG4gICAgY29zdDogbnVtYmVyO1xuICAgIGRhdGE/OiBhbnk7XG4gICAgZXJyb3I/OiBzdHJpbmc7XG59XG5cbmNvbnN0IGJhdGNoUnVuOiBPcGVyYXRpb25EZWZpbml0aW9uID0ge1xuICAgIG5hbWU6ICdiYXRjaC5ydW4nLFxuICAgIHRpdGxlOiAn5om56YeP5omn6KGM5pON5L2cJyxcbiAgICBkZXNjcmlwdGlvbjpcbiAgICAgICAgJ+aMiemhuuW6j+aJp+ihjOS4gOe7hOaTjeS9nO+8jOaKiiBOIOasoeW+gOi/lOWQiOW5tuS4uuS4gOasoeiwg+eUqOOAgicgK1xuICAgICAgICAn5q+P6aG554us56uL6L+b57yW6L6R5ZmoIHVuZG8g5L2T57O777yI5LiA5om5ID0g5aSa5p2hIHVuZG8g6K6w5b2V77yJ77ybc3RvcE9uRXJyb3I9dHJ1Ze+8iOm7mOiupO+8ieaXtumBh+mUmeS4reatou+8jCcgK1xuICAgICAgICAn5Lu75LiA6aG55aSx6LSl77yM6LCD55So6L+U5Zue6ZSZ6K+v5bm26ZmE5bey5omn6KGM6aG557uT5p6c5ZKM5LuOIDAg6LW355qE5aSx6LSl57Si5byVIGZhaWxlZEluZGljZXPvvJvlt7LmiafooYznmoTlhpnlhaXkuI3kvJrlm57mu5rjgIJiYXRjaC5ydW4g5LiN5YWB6K645bWM5aWX44CCJyArXG4gICAgICAgICflj4LmlbDlgLzmlK/mjIHlvJXnlKjliY3pobnnu5PmnpzvvJrlvaLlpoIgXCIkMC5kYXRhLnV1aWRcIiDnmoTlrZfnrKbkuLLkvJrmm7/mjaLmiJDnrKwgMCDpobkgcmVzdWx0c1swXS5kYXRhLnV1aWQg55qE5YC877yMJyArXG4gICAgICAgICfkuZ/lj6/nlKjnrYnku7fnn63lhpkgXCIkMC51dWlkXCLvvIjot6/lvoTnm7jlr7kgcmVzdWx0c1tpXS5kYXRhIOino+aekO+8ie+8m+WPr+W1jOWll+WcqOWvueixoS/mlbDnu4Tph4wnICtcbiAgICAgICAgJ++8iOS+i+WmgiBub2RlLmNyZWF0ZSDkuYvlkI4gbm9kZS5tb3ZlIOS8oCB7XCJ1dWlkXCI6XCIkMC5kYXRhLnV1aWRcIn3vvInvvJvot6/lvoTmrrXmlK/mjIHmlbDnu4TkuIvmoIfvvIhcIiQwLm5vZGVzWzFdLnV1aWRcIiDnm7Tovr7mqKHmnb/lrZDoioLngrnvvInjgIInICtcbiAgICAgICAgJ+azqOaEj++8mlwiJE5cIiDlvJXnlKjku4XlnKjlkIzkuIDmrKHosIPnlKjlhoXmnInmlYjvvIzot6jmibnlv4XpobvlhYjlj5blm57nnJ/lrp4gdXVpZCDlho3lvJXnlKjjgIInICtcbiAgICAgICAgJ25vZGUuYmluZFByb3BlcnR5IOeahCBiaW5kaW5ncyDmibnph4/kuLrlpJrmnaHpgJDmnaHmj5DkuqTjgIHlhajpg6jnlJ/mlYjjgIInLFxuICAgIHBhcmFtczoge1xuICAgICAgICBpdGVtczogJ+aTjeS9nOaVsOe7hO+8jOavj+mhueW9ouWmgiB7XCJvcFwiOlwibm9kZS5tb3ZlXCIsXCJwYXJhbXNcIjp7Li4ufX3vvJtwYXJhbXMg6YeM5Y+v55SoIFwiJDxpPi486Lev5b6EPlwiIOW8leeUqOesrCBpIOmhuee7k+aenO+8iOS7hemZkOacrOaJue+8iScsXG4gICAgICAgIHN0b3BPbkVycm9yOiAn6YGH6ZSZ5piv5ZCm5Lit5q2i5ZCO57ut5pON5L2c77yM6buY6K6kIHRydWUnLFxuICAgIH0sXG4gICAgc2NoZW1hOiB7XG4gICAgICAgIHR5cGU6ICdvYmplY3QnLFxuICAgICAgICBwcm9wZXJ0aWVzOiB7XG4gICAgICAgICAgICBpdGVtczoge1xuICAgICAgICAgICAgICAgIHR5cGU6ICdhcnJheScsXG4gICAgICAgICAgICAgICAgZGVzY3JpcHRpb246ICfmk43kvZzmlbDnu4QnLFxuICAgICAgICAgICAgICAgIGl0ZW1zOiB7XG4gICAgICAgICAgICAgICAgICAgIHR5cGU6ICdvYmplY3QnLFxuICAgICAgICAgICAgICAgICAgICBwcm9wZXJ0aWVzOiB7XG4gICAgICAgICAgICAgICAgICAgICAgICBvcDogeyB0eXBlOiAnc3RyaW5nJywgZGVzY3JpcHRpb246ICfmk43kvZzlkI3vvIzlpoIgbm9kZS5jcmVhdGUnIH0sXG4gICAgICAgICAgICAgICAgICAgICAgICBwYXJhbXM6IHsgdHlwZTogJ29iamVjdCcsIGRlc2NyaXB0aW9uOiAn6K+l5pON5L2c55qE5Y+C5pWw77yM5Y+v55SoIFwiJGkucGF0aFwiIOW8leeUqOWJjemhuee7k+aenCcgfSxcbiAgICAgICAgICAgICAgICAgICAgfSxcbiAgICAgICAgICAgICAgICAgICAgcmVxdWlyZWQ6IFsnb3AnXSxcbiAgICAgICAgICAgICAgICAgICAgYWRkaXRpb25hbFByb3BlcnRpZXM6IGZhbHNlLFxuICAgICAgICAgICAgICAgIH0sXG4gICAgICAgICAgICB9LFxuICAgICAgICAgICAgc3RvcE9uRXJyb3I6IHsgdHlwZTogJ2Jvb2xlYW4nLCBkZXNjcmlwdGlvbjogJ+mBh+mUmeaYr+WQpuS4reatou+8jOm7mOiupCB0cnVlJyB9LFxuICAgICAgICB9LFxuICAgICAgICByZXF1aXJlZDogWydpdGVtcyddLFxuICAgICAgICBhZGRpdGlvbmFsUHJvcGVydGllczogZmFsc2UsXG4gICAgfSxcbiAgICBhc3luYyBydW4ocGFyYW1zKSB7XG4gICAgICAgIGNvbnN0IGl0ZW1zOiBhbnlbXSA9IEFycmF5LmlzQXJyYXkocGFyYW1zPy5pdGVtcykgPyBwYXJhbXMuaXRlbXMgOiBbXTtcbiAgICAgICAgaWYgKCFpdGVtcy5sZW5ndGgpIHRocm93IG5ldyBFcnJvcignaXRlbXMg5Li656m6Jyk7XG4gICAgICAgIGlmIChwYXJhbXMuc3RvcE9uRXJyb3IgIT09IHVuZGVmaW5lZCAmJiB0eXBlb2YgcGFyYW1zLnN0b3BPbkVycm9yICE9PSAnYm9vbGVhbicpIHtcbiAgICAgICAgICAgIHRocm93IG5ldyBFcnJvcignc3RvcE9uRXJyb3Ig5b+F6aG75Li65biD5bCU5YC8Jyk7XG4gICAgICAgIH1cbiAgICAgICAgY29uc3Qgc3RvcE9uRXJyb3IgPSBwYXJhbXMuc3RvcE9uRXJyb3IgIT09IGZhbHNlO1xuICAgICAgICBjb25zdCByZXN1bHRzOiBCYXRjaEl0ZW1SZXN1bHRbXSA9IFtdO1xuICAgICAgICBjb25zdCBmYWlsZWRJbmRpY2VzOiBudW1iZXJbXSA9IFtdO1xuICAgICAgICBsZXQgYWJvcnRlZCA9IGZhbHNlO1xuICAgICAgICBmb3IgKGxldCBpbmRleCA9IDA7IGluZGV4IDwgaXRlbXMubGVuZ3RoOyBpbmRleCsrKSB7XG4gICAgICAgICAgICBjb25zdCBpdGVtID0gaXRlbXNbaW5kZXhdO1xuICAgICAgICAgICAgY29uc3Qgb3AgPSBpdGVtICYmIHR5cGVvZiBpdGVtLm9wID09PSAnc3RyaW5nJyA/IGl0ZW0ub3AudHJpbSgpIDogJyc7XG4gICAgICAgICAgICBjb25zdCBzdGFydCA9IERhdGUubm93KCk7XG4gICAgICAgICAgICB0cnkge1xuICAgICAgICAgICAgICAgIGlmICghb3ApIHRocm93IG5ldyBFcnJvcign57y65bCRIG9wJyk7XG4gICAgICAgICAgICAgICAgaWYgKG9wID09PSAnYmF0Y2gucnVuJykgdGhyb3cgbmV3IEVycm9yKCdiYXRjaC5ydW4g5LiN5YWB6K645bWM5aWXJyk7XG4gICAgICAgICAgICAgICAgY29uc3QgdW5rbm93biA9IE9iamVjdC5rZXlzKGl0ZW0pLmZpbmQoKGtleSkgPT4ga2V5ICE9PSAnb3AnICYmIGtleSAhPT0gJ3BhcmFtcycpO1xuICAgICAgICAgICAgICAgIGlmICh1bmtub3duICE9PSB1bmRlZmluZWQpIHRocm93IG5ldyBFcnJvcihg5om55aSE55CG6aG55LiN6K+G5Yir5a2X5q61ICR7dW5rbm93bn3vvIzor7fkvb/nlKggb3Ag5ZKMIHBhcmFtc2ApO1xuICAgICAgICAgICAgICAgIGNvbnN0IGl0ZW1QYXJhbXMgPSByZXNvbHZlUmVzdWx0UmVmcyhpdGVtLnBhcmFtcywgcmVzdWx0cyk7XG4gICAgICAgICAgICAgICAgY29uc3QgZGF0YSA9IGF3YWl0IHJ1bk9wZXJhdGlvbihvcCwgaXRlbVBhcmFtcyk7XG4gICAgICAgICAgICAgICAgcmVzdWx0cy5wdXNoKHsgaW5kZXgsIG9wLCBvazogdHJ1ZSwgZGF0YSwgY29zdDogRGF0ZS5ub3coKSAtIHN0YXJ0IH0pO1xuICAgICAgICAgICAgfSBjYXRjaCAoZSkge1xuICAgICAgICAgICAgICAgIGZhaWxlZEluZGljZXMucHVzaChpbmRleCk7XG4gICAgICAgICAgICAgICAgcmVzdWx0cy5wdXNoKHtcbiAgICAgICAgICAgICAgICAgICAgaW5kZXgsIG9wLCBvazogZmFsc2UsXG4gICAgICAgICAgICAgICAgICAgIGVycm9yOiBlIGluc3RhbmNlb2YgRXJyb3IgPyBlLm1lc3NhZ2UgOiBTdHJpbmcoZSksXG4gICAgICAgICAgICAgICAgICAgIGRhdGE6IChlIGFzIGFueSk/LmRhdGEsXG4gICAgICAgICAgICAgICAgICAgIGNvc3Q6IERhdGUubm93KCkgLSBzdGFydCxcbiAgICAgICAgICAgICAgICB9KTtcbiAgICAgICAgICAgICAgICBpZiAoc3RvcE9uRXJyb3IpIHtcbiAgICAgICAgICAgICAgICAgICAgYWJvcnRlZCA9IHRydWU7XG4gICAgICAgICAgICAgICAgICAgIGJyZWFrO1xuICAgICAgICAgICAgICAgIH1cbiAgICAgICAgICAgIH1cbiAgICAgICAgfVxuICAgICAgICBjb25zdCBzdW1tYXJ5ID0ge1xuICAgICAgICAgICAgdG90YWw6IGl0ZW1zLmxlbmd0aCxcbiAgICAgICAgICAgIG9rOiByZXN1bHRzLmxlbmd0aCAtIGZhaWxlZEluZGljZXMubGVuZ3RoLFxuICAgICAgICAgICAgZmFpbGVkOiBmYWlsZWRJbmRpY2VzLmxlbmd0aCxcbiAgICAgICAgICAgIGZhaWxlZEluZGljZXMsIGFib3J0ZWQsIHJlc3VsdHMsXG4gICAgICAgIH07XG4gICAgICAgIGlmIChmYWlsZWRJbmRpY2VzLmxlbmd0aCkge1xuICAgICAgICAgICAgdGhyb3cgT2JqZWN0LmFzc2lnbihuZXcgRXJyb3IoYOaJueWkhOeQhuWksei0pe+8jOWksei0pemhuee0ouW8le+8miR7ZmFpbGVkSW5kaWNlcy5qb2luKCcsICcpfWApLCB7IGRhdGE6IHN1bW1hcnkgfSk7XG4gICAgICAgIH1cbiAgICAgICAgcmV0dXJuIHN1bW1hcnk7XG4gICAgfSxcbn07XG5cbi8vIC0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0gTUNQIOacjeWKoeWZqOiHqueuoeeQhlxuXG5jb25zdCBtY3BTdGF0dXM6IE9wZXJhdGlvbkRlZmluaXRpb24gPSB7XG4gICAgbmFtZTogJ21jcC5zdGF0dXMnLFxuICAgIHRpdGxlOiAnTUNQIOacjeWKoeWZqOeKtuaAgScsXG4gICAgZGVzY3JpcHRpb246ICfmn6Xor6IgbWNwLXNlcnZlciDlrZDov5vnqIvov5DooYznirbmgIHvvJrnq6/lj6PjgIFwaWTjgIHmmK/lkKbmnKznvJbovpHlmajlkK/liqjjgIFIVFRQIOaOoua0u+e7k+aenCcsXG4gICAgcGFyYW1zOiB7fSxcbiAgICBzY2hlbWE6IHsgdHlwZTogJ29iamVjdCcsIHByb3BlcnRpZXM6IHt9LCBhZGRpdGlvbmFsUHJvcGVydGllczogZmFsc2UgfSxcbiAgICBhc3luYyBydW4oKSB7XG4gICAgICAgIHJldHVybiBhd2FpdCBtY3BTZXJ2ZXJTdGF0dXMoKTtcbiAgICB9LFxufTtcblxuY29uc3QgbWNwUmVzdGFydDogT3BlcmF0aW9uRGVmaW5pdGlvbiA9IHtcbiAgICBuYW1lOiAnbWNwLnJlc3RhcnQnLFxuICAgIHRpdGxlOiAn6YeN5ZCvIE1DUCDmnI3liqHlmagnLFxuICAgIGRlc2NyaXB0aW9uOiAn6YeN5ZCvIG1jcC1zZXJ2ZXIg5a2Q6L+b56iL77yI5L+u5pS5IG1jcC1zZXJ2ZXIvaW5kZXguanMg5ZCO6K6p5Luj56CB55Sf5pWI77yJ77yb5Y+q5o6l566h5pys57yW6L6R5Zmo5ZCv5Yqo55qE5a6e5L6LJyxcbiAgICBwYXJhbXM6IHtcbiAgICAgICAgcG9ydDogJ+WPr+mAieOAguebkeWQrOerr+WPo++8jOm7mOiupOayv+eUqOW9k+WJjeerr+WPo++8iOaXoOi/kOihjOWunuS+i+aXtueUqOS4iuasoeerr+WPo++8jOWGjemAgOWbniAzMDAy77yJJyxcbiAgICB9LFxuICAgIHNjaGVtYToge1xuICAgICAgICB0eXBlOiAnb2JqZWN0JyxcbiAgICAgICAgcHJvcGVydGllczoge1xuICAgICAgICAgICAgcG9ydDogeyB0eXBlOiAnbnVtYmVyJywgZGVzY3JpcHRpb246ICfnm5HlkKznq6/lj6PvvIzpu5jorqTmsr/nlKjlvZPliY3nq6/lj6MnIH0sXG4gICAgICAgIH0sXG4gICAgICAgIGFkZGl0aW9uYWxQcm9wZXJ0aWVzOiBmYWxzZSxcbiAgICB9LFxuICAgIGFzeW5jIHJ1bihwYXJhbXMpIHtcbiAgICAgICAgY29uc3QgYmVmb3JlID0gYXdhaXQgbWNwU2VydmVyU3RhdHVzKCk7XG4gICAgICAgIGNvbnN0IHBvcnQgPSBwaWNrTnVtYmVyKHBhcmFtcywgJ3BvcnQnLCAwKSB8fCBiZWZvcmUucG9ydCB8fCBiZWZvcmUubGFzdFBvcnQgfHwgMzAwMjtcbiAgICAgICAgaWYgKGJlZm9yZS5ydW5uaW5nICYmICFiZWZvcmUub3duZWQpIHtcbiAgICAgICAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgICAgICAgICBg56uv5Y+jICR7cG9ydH0g5LiK55qEIE1DUCBTZXJ2ZXLvvIhwaWQgJHtiZWZvcmUucGlkfe+8ieS4jeaYr+acrOe8lui+keWZqOWQr+WKqOeahO+8jOaXoOazleS7o+S4uumHjeWQr++8m2AgK1xuICAgICAgICAgICAgICAgICfor7flhYjlnKjnu4jnq6/nu5PmnZ/or6Xov5vnqIvvvIzmiJbmjaLnq6/lj6PlkK/liqjmlrDlrp7kvovjgIInXG4gICAgICAgICAgICApO1xuICAgICAgICB9XG4gICAgICAgIGlmIChiZWZvcmUucnVubmluZyAmJiBiZWZvcmUub3duZWQpIHtcbiAgICAgICAgICAgIGF3YWl0IHN0b3BNY3BTZXJ2ZXIoKTtcbiAgICAgICAgfVxuICAgICAgICBjb25zdCBzdGF0ZSA9IGF3YWl0IHN0YXJ0TWNwU2VydmVyKHBvcnQpO1xuICAgICAgICBpZiAoIXN0YXRlLnJ1bm5pbmcpIHtcbiAgICAgICAgICAgIHRocm93IG5ldyBFcnJvcihg6YeN5ZCv5ZCOIG1jcC1zZXJ2ZXIg5pyq6L+Q6KGM77yM5pyA6L+R6L6T5Ye677yaJHtzdGF0ZS5yZWNlbnRPdXRwdXQuc2xpY2UoLTUpLmpvaW4oJyB8ICcpIHx8ICfml6AnfWApO1xuICAgICAgICB9XG4gICAgICAgIHJldHVybiB7IC4uLnN0YXRlLCByZXN0YXJ0ZWQ6IHRydWUsIHByZXZpb3VzUGlkOiBiZWZvcmUucGlkIH07XG4gICAgfSxcbn07XG5cbi8vIC0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0g5rOo5YaM6KGoXG5cbmNvbnN0IHJlZ2lzdHJ5OiBPcGVyYXRpb25EZWZpbml0aW9uW10gPSBbXG4gICAgZWRpdG9ySW5mbyxcbiAgICBzY2VuZVN0YXR1cyxcbiAgICBzY2VuZVRyZWUsXG4gICAgbm9kZUNyZWF0ZSxcbiAgICBub2RlRGVsZXRlLFxuICAgIG5vZGVNb3ZlLFxuICAgIG5vZGVNb3ZlRW5naW5lLFxuICAgIG5vZGVTZXRQcm9wZXJ0eSxcbiAgICBub2RlU2V0UHJvcGVydHlFbmdpbmUsXG4gICAgbm9kZUJpbmRQcm9wZXJ0eSxcbiAgICBub2RlQ3JlYXRlUHJlZmFiLFxuICAgIHByZWZhYk9wZW4sXG4gICAgc2NlbmVTYXZlLFxuICAgIGFzc2V0TGlzdCxcbiAgICBhc3NldERlbGV0ZSxcbiAgICBhc3NldEltcG9ydCxcbiAgICBiYXRjaFJ1bixcbiAgICBtY3BTdGF0dXMsXG4gICAgbWNwUmVzdGFydCxcbiAgICBzY2VuZVNjcmlwdEluZm8sXG4gICAgc2NlbmVTY3JpcHREZW1vLFxuICAgIHNjZW5lQ2FwdHVyZSxcbiAgICBzY2VuZVJlb3BlbixcbiAgICBzY2VuZUNyZWF0ZSxcbiAgICBzY2VuZU9wZW4sXG4gICAgc2NlbmVDbG9zZSxcbiAgICBwcm9qZWN0U2V0RGVzaWduUmVzb2x1dGlvbixcbiAgICBub2RlQ3JlYXRlQ29tcG9uZW50TXNnLFxuICAgIHNjcmlwdENyZWF0ZSxcbiAgICBzY3JpcHRMaXN0LFxuICAgIG5vZGVBZGRDb21wb25lbnQsXG4gICAgbm9kZVJlbW92ZUNvbXBvbmVudCxcbiAgICBub2RlTGlzdENvbXBvbmVudHMsXG4gICAgbm9kZURlYnVnLFxuXTtcblxuY29uc3QgcmVnaXN0cnlNYXA6IHsgW25hbWU6IHN0cmluZ106IE9wZXJhdGlvbkRlZmluaXRpb24gfSA9IE9iamVjdC5jcmVhdGUobnVsbCk7XG5mb3IgKGNvbnN0IG9wZXJhdGlvbiBvZiByZWdpc3RyeSkge1xuICAgIHJlZ2lzdHJ5TWFwW29wZXJhdGlvbi5uYW1lXSA9IG9wZXJhdGlvbjtcbn1cblxuLyoqIOWIl+WHuuaJgOacieaTjeS9nO+8iE1DUCB0b29scy9saXN0IOeahOaVsOaNrua6kO+8iSAqL1xuZXhwb3J0IGZ1bmN0aW9uIGxpc3RPcGVyYXRpb25zKCk6IE9wZXJhdGlvbkluZm9bXSB7XG4gICAgcmV0dXJuIHJlZ2lzdHJ5Lm1hcCgob3BlcmF0aW9uKSA9PiAoe1xuICAgICAgICBuYW1lOiBvcGVyYXRpb24ubmFtZSxcbiAgICAgICAgdGl0bGU6IG9wZXJhdGlvbi50aXRsZSxcbiAgICAgICAgZGVzY3JpcHRpb246IG9wZXJhdGlvbi5kZXNjcmlwdGlvbixcbiAgICAgICAgcGFyYW1zOiBvcGVyYXRpb24ucGFyYW1zLFxuICAgICAgICBzY2hlbWE6IG9wZXJhdGlvbi5zY2hlbWEsXG4gICAgfSkpO1xufVxuXG4vKiog5oyJ5ZCN5a2X5omn6KGM5LiA5Liq5pON5L2cICovXG5leHBvcnQgYXN5bmMgZnVuY3Rpb24gcnVuT3BlcmF0aW9uKG5hbWU6IHN0cmluZywgcGFyYW1zOiB7IFtrZXk6IHN0cmluZ106IGFueSB9ID0ge30pOiBQcm9taXNlPGFueT4ge1xuICAgIGNvbnN0IG9wZXJhdGlvbiA9IHJlZ2lzdHJ5TWFwW25hbWVdO1xuICAgIGlmICghb3BlcmF0aW9uKSB7XG4gICAgICAgIGNvbnN0IGtub3duID0gcmVnaXN0cnkubWFwKChpdGVtKSA9PiBpdGVtLm5hbWUpLmpvaW4oJywgJyk7XG4gICAgICAgIHRocm93IG5ldyBFcnJvcihg5pyq55+l5pON5L2cOiAke25hbWV977yb5Y+v55So5pON5L2cOiAke2tub3dufWApO1xuICAgIH1cbiAgICBpZiAoIXBhcmFtcyB8fCB0eXBlb2YgcGFyYW1zICE9PSAnb2JqZWN0JyB8fCBBcnJheS5pc0FycmF5KHBhcmFtcykpIHtcbiAgICAgICAgdGhyb3cgbmV3IEVycm9yKGAke25hbWV9IOeahCBwYXJhbXMg5b+F6aG75Li65a+56LGhYCk7XG4gICAgfVxuICAgIGNvbnN0IHsgcHJvcGVydGllcywgYWRkaXRpb25hbFByb3BlcnRpZXMsIHJlcXVpcmVkIH0gPSBvcGVyYXRpb24uc2NoZW1hO1xuICAgIGlmIChhZGRpdGlvbmFsUHJvcGVydGllcyA9PT0gZmFsc2UpIHtcbiAgICAgICAgY29uc3QgdW5rbm93biA9IE9iamVjdC5rZXlzKHBhcmFtcykuZmluZCgoa2V5KSA9PiAhT2JqZWN0LnByb3RvdHlwZS5oYXNPd25Qcm9wZXJ0eS5jYWxsKHByb3BlcnRpZXMsIGtleSkpO1xuICAgICAgICBpZiAodW5rbm93biAhPT0gdW5kZWZpbmVkKSB0aHJvdyBuZXcgRXJyb3IoYCR7bmFtZX0g5LiN6K+G5Yir5Y+C5pWwICR7dW5rbm93bn3vvJvlj6/nlKjlj4LmlbDvvJoke09iamVjdC5rZXlzKHByb3BlcnRpZXMpLmpvaW4oJywgJyl9YCk7XG4gICAgfVxuICAgIGZvciAoY29uc3Qga2V5IG9mIHJlcXVpcmVkIHx8IFtdKSB7XG4gICAgICAgIGlmICghT2JqZWN0LnByb3RvdHlwZS5oYXNPd25Qcm9wZXJ0eS5jYWxsKHBhcmFtcywga2V5KSkgdGhyb3cgbmV3IEVycm9yKGAke25hbWV9IOe8uuWwkeW/heWhq+WPguaVsCAke2tleX1gKTtcbiAgICB9XG4gICAgLy8g5pi+5byP5Lyg5YWl55qE5peg5pWI55uu5qCH5LiN6IO95Zue6YCA5Yiw6YCJ5Yy65oiW5Zy65pmv5qC544CCXG4gICAgZm9yIChjb25zdCBrZXkgb2YgWyd1dWlkJywgJ25vZGUnLCAncGFyZW50J10pIHtcbiAgICAgICAgaWYgKHByb3BlcnRpZXNba2V5XT8udHlwZSA9PT0gJ3N0cmluZycgJiYga2V5IGluIHBhcmFtcyAmJiB0eXBlb2YgcGFyYW1zW2tleV0gIT09ICdzdHJpbmcnKSB7XG4gICAgICAgICAgICB0aHJvdyBuZXcgRXJyb3IoYCR7bmFtZX0g55qE55uu5qCH5Y+C5pWwICR7a2V5fSDlv4XpobvmmK/lrZfnrKbkuLJgKTtcbiAgICAgICAgfVxuICAgIH1cbiAgICByZXR1cm4gb3BlcmF0aW9uLnJ1bihwYXJhbXMpO1xufVxuIl19