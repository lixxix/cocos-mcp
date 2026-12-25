"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.methods = void 0;
exports.load = load;
exports.unload = unload;
const path_1 = require("path");
const crypto_1 = require("crypto");
/**
 * 场景脚本（scene script）
 *
 * 官方机制：contributions.scene.script 指向本文件，它与 assets/ 下的脚本同进程运行，
 * 因此可以拿到引擎 API（require('cc')）。
 *
 * 调用方式：
 *   Editor.Message.request('scene', 'execute-scene-script', {
 *       name: '<扩展包名>', method: '<methods 里的方法名>', args: [ 纯 JSON 数据 ],
 *   })
 *
 * 注意：跨进程数据只走 JSON，返回值必须是纯 JSON，不能返回 cc.Node 这类原生对象。
 */
// 官方文档给的兜底：把编辑器安装目录的 node_modules 加入模块搜索路径，才能 require 到 cc。
// 3.8.x 场景进程通常已经内置了 cc 模块，这里保留兜底逻辑。
// 注意：这段是模块顶层代码，必须自己兜住异常，否则一旦抛错整个场景脚本都加载不了。
try {
    if (!module.paths) {
        module.paths = [];
    }
    const editorModules = (0, path_1.join)(Editor.App.path, 'node_modules');
    if (!module.paths.includes(editorModules)) {
        module.paths.push(editorModules);
    }
}
catch (e) {
    console.warn('[cocos-mcp] 场景脚本初始化模块搜索路径失败:', e);
}
let cachedEngine = null;
const scriptGenerations = new WeakMap();
/** 获取引擎对象，失败时抛出可读错误 */
function getEngine() {
    if (cachedEngine)
        return cachedEngine;
    try {
        cachedEngine = require('cc');
    }
    catch (e) {
        try {
            const editorModules2 = (0, path_1.join)(Editor.App.path, 'node_modules');
            if (!module.paths) {
                module.paths = [];
            }
            if (!module.paths.includes(editorModules2)) {
                module.paths.push(editorModules2);
            }
            cachedEngine = require('cc');
        }
        catch (e2) {
            throw new Error(`场景脚本无法加载 cc 模块: ${String(e2)}`);
        }
    }
    return cachedEngine;
}
/** 把引擎对象转成纯 JSON */
function plain(value) {
    if (value === null || value === undefined)
        return null;
    if (typeof value !== 'object')
        return value;
    if (Array.isArray(value))
        return value.map(plain);
    const result = {};
    for (const key of Object.keys(value)) {
        result[key] = plain(value[key]);
    }
    return result;
}
/**
 * 按 uuid 递归查找节点。
 * 注意：cc.find() 收的是「路径」而不是 uuid，getChildByUuid() 只查直接子节点，
 * 深层节点（孙节点及以下）两者都找不到，所以这里自己递归。
 */
function findByUuid(node, uuid) {
    if (!node)
        return null;
    if (node.uuid === uuid)
        return node;
    const children = node.children || [];
    for (const child of children) {
        const found = findByUuid(child, uuid);
        if (found)
            return found;
    }
    return null;
}
/**
 * 在整个场景里按 uuid 找节点或组件实例（组件引用绑定的目标可以是组件本身）
 */
function findInstanceByUuid(scene, uuid) {
    const walk = (node) => {
        if (!node)
            return null;
        if (node.uuid === uuid)
            return node;
        for (const comp of node.components || []) {
            if (comp.uuid === uuid)
                return comp;
        }
        for (const child of node.children || []) {
            const hit = walk(child);
            if (hit)
                return hit;
        }
        return null;
    };
    return walk(scene);
}
/**
 * 把一个引用值描述成纯 JSON（跨进程只走 JSON，不能带引擎对象）：
 * 节点 -> { kind:'node', uuid, name }
 * 组件 -> { kind:'component', uuid, name, type }（type 是类名，如 ItemBadge / Sprite）
 * 资产 -> { kind:'asset', uuid, type }
 * 其余 -> { kind:'raw', value } / { kind:'array', items }
 * 绑定验证（node.bindProperty 回读）用。
 */
function describeRef(cc, value) {
    if (value === null || value === undefined)
        return null;
    const typeName = (obj) => {
        try {
            return cc.js.getClassName(obj) || '';
        }
        catch (e) {
            return '';
        }
    };
    try {
        if (value instanceof cc.Node)
            return { kind: 'node', uuid: value.uuid, name: value.name };
        if (value instanceof cc.Component) {
            return { kind: 'component', uuid: value.uuid, name: value.name, type: typeName(value) };
        }
        if (value instanceof cc.Asset) {
            return { kind: 'asset', uuid: value._uuid || value.uuid || '', type: typeName(value) };
        }
    }
    catch (e) { /* 走不到的兜底 */ }
    if (Array.isArray(value)) {
        return { kind: 'array', items: value.slice(0, 10).map((item) => describeRef(cc, item)) };
    }
    return { kind: 'raw', value: plain(value) };
}
/** 对照调用者提交的 JSON 字段读取引擎值，避免展开含循环引用的节点和组件。 */
function matchesPropertyValue(actual, expected) {
    if (actual === expected)
        return true;
    if (typeof actual === 'number' && typeof expected === 'number')
        return Math.abs(actual - expected) <= 1e-5;
    if (!actual || !expected || typeof actual !== 'object' || typeof expected !== 'object')
        return false;
    if (Array.isArray(actual) !== Array.isArray(expected))
        return false;
    if (Array.isArray(expected) && actual.length !== expected.length)
        return false;
    return Object.keys(expected).every((key) => {
        if (key === 'uuid' && typeof expected.uuid === 'string') {
            return (actual.uuid || actual._uuid) === expected.uuid;
        }
        return key in actual && matchesPropertyValue(actual[key], expected[key]);
    });
}
/**
 * 把 JSON 值解析成引擎对象：
 *   { __uuid: 'xxx' }      -> 场景里的节点 / 组件实例（引用绑定）
 *   { __vec: [x,y(,z)] }   -> Vec2 / Vec3
 *   { __size: [w,h] }      -> Size
 *   { __color: [r,g,b,a] } -> Color
 * 其余原样返回。
 */
function resolveValue(cc, scene, value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return value;
    if (typeof value.__uuid === 'string') {
        const target = findInstanceByUuid(scene, value.__uuid);
        if (!target) {
            throw new Error(`__uuid 引用找不到目标: ${value.__uuid}`);
        }
        return target;
    }
    if (Array.isArray(value.__vec)) {
        const v = value.__vec.map(Number);
        return v.length === 2 ? new cc.Vec2(v[0], v[1]) : new cc.Vec3(v[0], v[1], v[2] || 0);
    }
    if (Array.isArray(value.__size)) {
        return new cc.Size(Number(value.__size[0]), Number(value.__size[1]));
    }
    if (Array.isArray(value.__color)) {
        return new cc.Color(Number(value.__color[0]), Number(value.__color[1]), Number(value.__color[2]), Number(value.__color[3]));
    }
    return value;
}
/** 递归找第一个指定类型的组件（不依赖 Scene 上是否有 getComponentInChildren） */
function findFirstComponent(node, cls) {
    if (!node)
        return null;
    const comp = node.getComponent ? node.getComponent(cls) : null;
    if (comp)
        return comp;
    for (const child of node.children || []) {
        const hit = findFirstComponent(child, cls);
        if (hit)
            return hit;
    }
    return null;
}
/** 递归收集所有指定类型的组件 */
function collectComponents(node, cls, out) {
    if (!node)
        return;
    const comp = node.getComponent ? node.getComponent(cls) : null;
    if (comp)
        out.push(comp);
    for (const child of node.children || [])
        collectComponents(child, cls, out);
}
/**
 * 编辑模式下场景不是连续渲染的，EVENT_AFTER_DRAW 不会自己来，需要主动触发重绘。
 * 返回实际用到的触发方式（none 表示两种接口都没找到）。
 */
function kickRepaint(cc) {
    try {
        const cce = globalThis.cce;
        if (cce && cce.Engine && typeof cce.Engine.repaintInEditMode === 'function') {
            cce.Engine.repaintInEditMode();
            return 'repaintInEditMode';
        }
    }
    catch ( /* ignore */_a) { /* ignore */ }
    try {
        if (cc.game && typeof cc.game.step === 'function') {
            cc.game.step();
            return 'game.step';
        }
    }
    catch ( /* ignore */_b) { /* ignore */ }
    return 'none';
}
const three_scene_1 = require("./three-scene");
function load() {
    try {
        const cc = getEngine();
        console.log(`[cocos-mcp] 场景脚本已加载, 引擎版本 ${cc.ENGINE_VERSION || 'unknown'}`);
    }
    catch (e) {
        console.error('[cocos-mcp] 场景脚本加载失败:', e);
    }
}
function unload() {
    (0, three_scene_1.disposeThree)();
    cachedEngine = null;
}
/** 场景脚本对外暴露的方法，通过 execute-scene-script 调用 */
exports.methods = Object.assign(Object.assign({}, three_scene_1.threeMethods), { scriptRegistration(cid) {
        const cls = getEngine().js.getClassById(cid);
        if (typeof cls !== 'function')
            return null;
        let generation = scriptGenerations.get(cls);
        if (!generation) {
            generation = (0, crypto_1.randomBytes)(16).toString('hex');
            scriptGenerations.set(cls, generation);
        }
        return generation;
    },
    prefabLink(nodeUuid) {
        var _a;
        const node = findByUuid(getEngine().director.getScene(), nodeUuid);
        if (!node)
            throw new Error(`场景里找不到节点: ${nodeUuid}`);
        const info = node._prefab;
        return { assetUuid: ((_a = info === null || info === void 0 ? void 0 : info.asset) === null || _a === void 0 ? void 0 : _a._uuid) || null, root: (info === null || info === void 0 ? void 0 : info.root) === node };
    },
    inspectSceneNode(uuid, parent) {
        var _a;
        const cc = getEngine(), scene = cc.director.getScene();
        const node = findByUuid(scene, uuid);
        if (!node)
            throw new Error('找不到节点：' + uuid);
        const Mat = cc.Mat4;
        if (parent) {
            const target = findByUuid(scene, parent);
            if (!target)
                throw new Error('找不到父节点：' + parent);
            const world = target.worldMatrix;
            if (Math.abs(Mat.determinant(world)) < 1e-10)
                throw new Error('父节点的世界变换不可逆');
            const local = Mat.multiply(new Mat(), Mat.invert(new Mat(), world), node.worldMatrix);
            const r = new cc.Quat(), p = new cc.Vec3(), s = new cc.Vec3();
            Mat.toRTS(local, r, p, s);
            if (!Mat.equals(local, Mat.fromRTS(new Mat(), r, p, s), 1e-5))
                throw new Error('改父级将产生无法分解的剪切变换，已停止');
        }
        return { uuid, parent: ((_a = node.parent) === null || _a === void 0 ? void 0 : _a.uuid) || null, world: Mat.toArray([], node.worldMatrix),
            local: Mat.toArray([], node.matrix || Mat.fromRTS(new Mat(), node.rotation, node.position, node.scale)) };
    },
    inspectPrefabInstance(uuid) {
        var _a, _b, _c;
        const node = findByUuid(getEngine().director.getScene(), uuid);
        if (!node)
            throw new Error('找不到节点：' + uuid);
        const info = node._prefab;
        const root = info === null || info === void 0 ? void 0 : info.root;
        const source = (root === null || root === void 0 ? void 0 : root._prefab) || info;
        const overrides = ((_a = source === null || source === void 0 ? void 0 : source.instance) === null || _a === void 0 ? void 0 : _a.propertyOverrides) || [];
        return { uuid, assetUuid: ((_b = source === null || source === void 0 ? void 0 : source.asset) === null || _b === void 0 ? void 0 : _b._uuid) || null, root: (root === null || root === void 0 ? void 0 : root.uuid) || null, fileId: (info === null || info === void 0 ? void 0 : info.fileId) || null,
            instanceFileId: ((_c = source === null || source === void 0 ? void 0 : source.instance) === null || _c === void 0 ? void 0 : _c.fileId) || null,
            nested: ((source === null || source === void 0 ? void 0 : source.nestedPrefabInstanceRoots) || []).map((n) => n === null || n === void 0 ? void 0 : n.uuid),
            overrideCount: overrides.length, targetOverrideCount: ((source === null || source === void 0 ? void 0 : source.targetOverrides) || []).length,
            overrides: overrides.slice(0, 64).map((v) => { var _a; return ({ target: (_a = v.targetInfo) === null || _a === void 0 ? void 0 : _a.localID, path: v.propertyPath }); }) };
    },
    async probePrefab(uuid) {
        const cc = getEngine();
        let asset, instance, timer;
        try {
            asset = await new Promise((resolve, reject) => {
                timer = setTimeout(() => reject(new Error('预制体加载超时')), 10000);
                cc.assetManager.loadAny({ uuid, type: cc.Prefab }, (error, prefab) => error ? reject(error) : resolve(prefab));
            });
            if (!(asset instanceof cc.Prefab))
                return { ok: false, error: '资源不是可实例化的 Prefab' };
            asset.addRef();
            instance = cc.instantiate(asset);
            if (!instance)
                return { ok: false, error: '未生成临时实例' };
            return { ok: true, uuid, name: instance.name, children: instance.children.length,
                animations: instance.getComponentsInChildren(cc.Animation).map((a) => ({ node: a.node.name, clips: a.clips.map((clip) => (clip === null || clip === void 0 ? void 0 : clip.name) || null) })) };
        }
        catch (e) {
            return { ok: false, error: String(e) };
        }
        finally {
            if (timer)
                clearTimeout(timer);
            instance === null || instance === void 0 ? void 0 : instance.destroy();
            if (asset instanceof cc.Prefab)
                asset.decRef();
        }
    },
    /**
     * 读取引擎与当前场景信息
     */
    engineInfo() {
        const cc = getEngine();
        const scene = cc.director.getScene();
        return {
            engineVersion: cc.ENGINE_VERSION || (cc.game && cc.game.version) || '',
            sceneName: scene ? scene.name : null,
            sceneUuid: scene ? scene.uuid : null,
            childCount: scene ? scene.children.length : 0,
        };
    },
    /**
     * 用引擎 API 在当前场景下创建一个节点
     * @param name 节点名
     * @param position { x, y, z }
     */
    createNode(name = 'MCP_Engine_Node', position) {
        const cc = getEngine();
        const scene = cc.director.getScene();
        if (!scene) {
            return { ok: false, error: '当前没有打开的场景' };
        }
        const pos = position || {};
        const node = new cc.Node(String(name || 'MCP_Engine_Node'));
        node.setPosition(Number(pos.x) || 0, Number(pos.y) || 0, Number(pos.z) || 0);
        scene.addChild(node);
        return {
            ok: true,
            uuid: node.uuid,
            name: node.name,
            position: plain(node.position),
            parent: scene.name,
        };
    },
    /**
     * 用引擎 API 移动节点
     * @param uuid 节点 uuid
     * @param position { x, y, z }
     */
    moveNode(uuid, position) {
        const cc = getEngine();
        const scene = cc.director.getScene();
        if (!scene) {
            return { ok: false, error: '当前没有打开的场景' };
        }
        const target = findByUuid(scene, uuid);
        if (!target) {
            return { ok: false, error: `找不到节点: ${uuid}` };
        }
        const pos = position || {};
        target.setPosition(Number(pos.x) || 0, Number(pos.y) || 0, Number(pos.z) || 0);
        return {
            ok: true,
            uuid: target.uuid,
            name: target.name,
            position: plain(target.position),
        };
    },
    /**
     * 列出当前场景的节点（引擎侧视角）
     */
    listNodes() {
        const cc = getEngine();
        const scene = cc.director.getScene();
        if (!scene) {
            return { ok: false, error: '当前没有打开的场景' };
        }
        const walk = (node, depth) => {
            const item = {
                uuid: node.uuid,
                name: node.name,
                depth,
                active: node.active,
                components: (node.components || []).map((comp) => { var _a; return comp.name || ((_a = comp.constructor) === null || _a === void 0 ? void 0 : _a.name) || '?'; }),
                children: [],
            };
            for (const child of node.children) {
                item.children.push(...walk(child, depth + 1));
            }
            return [item];
        };
        const nodes = scene.children.reduce((acc, child) => acc.concat(walk(child, 0)), []);
        return { ok: true, scene: scene.name, count: nodes.length, nodes };
    },
    /**
     * 用引擎 API 给节点挂组件。
     *
     * 编辑器消息通道的 create-component 对内置组件（cc.Sprite）有效，
     * 但挂用户自定义脚本组件时无效——自定义脚本的 ccclass 需要在场景进程里
     * 已经注册，所以这条路要走引擎。
     *
     * @param nodeUuid 节点 uuid
     * @param component 组件类名或 cid
     */
    addComponentToNode(nodeUuid, component) {
        var _a;
        const cc = getEngine();
        const scene = cc.director.getScene();
        if (!scene) {
            return { ok: false, error: '当前没有打开的场景' };
        }
        const target = findByUuid(scene, nodeUuid);
        if (!target) {
            return { ok: false, error: `找不到节点: ${nodeUuid}` };
        }
        // 先按类名查，再按 cid 查（_idToClass 表）
        let cls = null;
        try {
            cls = cc.js.getClassByName(component);
        }
        catch (e) {
            cls = null;
        }
        if (!cls) {
            try {
                cls = cc.js.getClassById(component);
            }
            catch (e) {
                cls = null;
            }
        }
        if (!cls) {
            // 兜底：在已注册类名表里找（忽略大小写）
            try {
                const nameMap = cc.js._nameToClass;
                if (nameMap && typeof nameMap.forEach === 'function') {
                    let found = null;
                    nameMap.forEach((value, key) => {
                        if (!found && key && key.toLowerCase() === String(component).toLowerCase()) {
                            found = value;
                        }
                    });
                    cls = found;
                }
            }
            catch (e) {
                cls = null;
            }
        }
        if (!cls) {
            // 诊断：把已注册的用户类名列出来
            let registered = [];
            try {
                const nameMap = cc.js._nameToClass;
                if (nameMap && typeof nameMap.forEach === 'function') {
                    nameMap.forEach((_value, key) => {
                        if (key && !key.startsWith('cc.') && key.indexOf('.') < 0)
                            registered.push(key);
                    });
                }
            }
            catch (e) {
                registered = [];
            }
            return {
                ok: false,
                error: `引擎里找不到组件类「${component}」（可能脚本模块还没在场景进程里加载）`,
                registeredUserClasses: registered.slice(0, 50),
            };
        }
        try {
            const comp = target.addComponent(cls);
            return {
                ok: true,
                node: target.uuid,
                component: comp ? (comp.name || ((_a = comp.constructor) === null || _a === void 0 ? void 0 : _a.name)) : component,
                componentUuid: comp ? comp.uuid : '',
                className: comp && comp.constructor ? comp.constructor.name : component,
            };
        }
        catch (e) {
            return { ok: false, error: `addComponent 失败: ${e && e.message ? e.message : String(e)}` };
        }
    },
    /**
     * 用引擎 API 给节点或组件设置属性（编辑器消息通道搞不定的场景用它兜底，
     * 比如给自定义脚本组件绑定 @property 引用）。
     * @param nodeUuid 节点 uuid
     * @param component 组件类名或 cid；空字符串表示设置节点本身的属性
     * @param prop 属性名
     * @param value 纯 JSON 值，支持 __uuid / __vec / __size / __color 特殊形式
     */
    setNodeProperty(nodeUuid, component, prop, value) {
        const cc = getEngine();
        const scene = cc.director.getScene();
        if (!scene) {
            return { ok: false, error: '当前没有打开的场景' };
        }
        const node = findByUuid(scene, nodeUuid);
        if (!node) {
            return { ok: false, error: `找不到节点: ${nodeUuid}` };
        }
        let host = node;
        let hostName = 'node';
        const compName = String(component || '').trim();
        if (compName && compName !== 'node') {
            let cls = null;
            try {
                cls = cc.js.getClassByName(compName);
            }
            catch (e) {
                cls = null;
            }
            if (!cls) {
                try {
                    cls = cc.js.getClassById(compName);
                }
                catch (e) {
                    cls = null;
                }
            }
            if (!cls) {
                return {
                    ok: false,
                    error: `引擎里找不到组件类「${compName}」`,
                    nodeComponents: (node.components || []).map((c) => c.name || '?'),
                };
            }
            host = node.getComponent(cls);
            if (!host) {
                return {
                    ok: false,
                    error: `节点 ${node.name} 上没有组件「${compName}」`,
                    nodeComponents: (node.components || []).map((c) => c.name || '?'),
                };
            }
            hostName = compName;
        }
        try {
            const resolved = resolveValue(cc, scene, value);
            if (host === node && prop === 'position') {
                node.setPosition(Number(resolved === null || resolved === void 0 ? void 0 : resolved.x) || 0, Number(resolved === null || resolved === void 0 ? void 0 : resolved.y) || 0, Number(resolved === null || resolved === void 0 ? void 0 : resolved.z) || 0);
            }
            else {
                host[prop] = resolved;
            }
            return {
                ok: true,
                node: node.uuid,
                nodeName: node.name,
                target: hostName,
                prop,
                applied: plain(host === node && prop === 'position' ? node.position : host[prop]),
            };
        }
        catch (e) {
            return { ok: false, error: `设置属性失败: ${e && e.message ? e.message : String(e)}` };
        }
    },
    /**
     * 回读组件当前的属性值（node.bindProperty 绑定后的验证通道）。
     * 引用值返回 { kind:'node'|'component'|'asset', uuid, ... }，普通值返回 { kind:'raw', value }。
     * @param nodeUuid 节点 uuid
     * @param component 组件索引（字符串数字）/ 类名 / 组件 uuid；'node' 或空表示节点本身
     * @param prop 属性名
     */
    readComponentProperty(nodeUuid, component, prop, expected) {
        var _a;
        const cc = getEngine();
        const scene = cc.director.getScene();
        if (!scene) {
            return { ok: false, error: '当前没有打开的场景' };
        }
        const node = findByUuid(scene, nodeUuid);
        if (!node) {
            return { ok: false, error: `找不到节点: ${nodeUuid}` };
        }
        let host = node;
        const compSpec = String(component || '').trim();
        if (compSpec && compSpec !== 'node') {
            if (/^\d+$/.test(compSpec)) {
                host = (node.components || [])[Number(compSpec)] || null;
            }
            else {
                host = (node.components || []).find((comp) => {
                    if (!comp)
                        return false;
                    if (comp.uuid === compSpec)
                        return true;
                    let clsName = '';
                    let ctorName = '';
                    try {
                        clsName = cc.js.getClassName(comp) || '';
                    }
                    catch (e) {
                        clsName = '';
                    }
                    if (comp.constructor)
                        ctorName = comp.constructor.name || '';
                    const bare = compSpec.startsWith('cc.') ? compSpec.slice(3) : compSpec;
                    return clsName === compSpec || ctorName === compSpec ||
                        clsName === bare || ctorName === bare;
                }) || null;
            }
            if (!host) {
                const names = (node.components || []).map((comp) => {
                    try {
                        return cc.js.getClassName(comp) || comp.name || '?';
                    }
                    catch (e) {
                        return (comp === null || comp === void 0 ? void 0 : comp.name) || '?';
                    }
                });
                return { ok: false, error: `节点 ${node.name} 上找不到组件「${compSpec}」`, nodeComponents: names };
            }
        }
        let value;
        try {
            value = host;
            const keys = prop.split('.');
            // Inspector 的节点 rotation 字段对应角度；引擎 node.rotation 自身是四元数。
            if (expected !== undefined && host === node && keys[0] === 'rotation')
                keys[0] = 'eulerAngles';
            for (const key of keys) {
                if (['__proto__', 'constructor', 'prototype'].includes(key))
                    return { ok: false, error: '无效属性路径' };
                if (value == null || !(key in Object(value))) {
                    return { ok: false, error: `属性不存在：${prop}` };
                }
                value = value[key];
            }
            if (expected !== undefined)
                return { ok: true, matches: matchesPropertyValue(value, expected) };
        }
        catch (e) {
            return { ok: false, error: `读取属性 ${prop} 失败: ${(_a = e === null || e === void 0 ? void 0 : e.message) !== null && _a !== void 0 ? _a : String(e)}` };
        }
        return {
            ok: true,
            node: node.uuid,
            nodeName: node.name,
            prop,
            ref: describeRef(cc, value),
        };
    },
    /**
     * 列出引擎侧已注册的类名（诊断用）
     */
    listRegisteredClasses() {
        const cc = getEngine();
        const names = [];
        try {
            const nameMap = cc.js._nameToClass;
            if (nameMap && typeof nameMap.forEach === 'function') {
                nameMap.forEach((_value, key) => { if (key)
                    names.push(key); });
            }
        }
        catch (e) {
            return { ok: false, error: String(e) };
        }
        const userClasses = names.filter((n) => !n.startsWith('cc.') && n.indexOf('.') < 0);
        return { ok: true, total: names.length, userClasses, sample: names.slice(0, 40) };
    },
    /**
     * 兼容旧方法名：主进程如果还在调 captureScene，转给 captureCanvas。
     */
    async captureScene(maxW = 768) {
        console.log('[cocos-mcp] captureScene(旧名) -> 转发给 captureCanvas');
        return exports.methods.captureCanvas(maxW, true);
    },
    /**
     * 诊断：不渲染，只报告截图所需的条件是否具备。出问题时先调这个。
     */
    captureDiag() {
        var _a, _b;
        console.log('[cocos-mcp] captureDiag called');
        const info = { ok: true };
        try {
            const cc = getEngine();
            info.engineVersion = cc.ENGINE_VERSION || '';
            const scene = cc.director.getScene();
            info.hasScene = !!scene;
            info.sceneName = scene ? scene.name : null;
            if (scene) {
                const canvasComp = findFirstComponent(scene, cc.Canvas);
                info.hasCanvas = !!canvasComp;
                if (canvasComp) {
                    const ui = canvasComp.node.getComponent(cc.UITransform);
                    info.canvasNode = canvasComp.node.name;
                    info.canvasLayer = canvasComp.node.layer;
                    info.canvasSize = ui ? [ui.contentSize.width, ui.contentSize.height] : null;
                    info.canvasBoundCamera = canvasComp.cameraComponent ? canvasComp.cameraComponent.node.name : null;
                }
                const cams = [];
                collectComponents(scene, cc.Camera, cams);
                info.cameras = cams.map((c) => ({
                    node: c.node.name,
                    priority: c.priority,
                    visibility: c.visibility,
                    hasTargetTexture: !!c.targetTexture,
                }));
            }
            const cce = globalThis.cce;
            info.hasCce = !!cce;
            info.hasRepaintInEditMode = !!(cce && cce.Engine && typeof cce.Engine.repaintInEditMode === 'function');
            info.hasGameStep = !!(cc.game && typeof cc.game.step === 'function');
            info.hasRenderTexture = typeof cc.RenderTexture === 'function';
            info.hasDocument = typeof document !== 'undefined';
        }
        catch (e) {
            info.ok = false;
            info.error = (_b = (_a = e === null || e === void 0 ? void 0 : e.stack) !== null && _a !== void 0 ? _a : e === null || e === void 0 ? void 0 : e.message) !== null && _b !== void 0 ? _b : String(e);
        }
        return info;
    },
    /**
     * 截取 Canvas 内容为 base64 JPEG（离屏渲染：不含网格 / Gizmo，不受场景视图缩放平移影响）。
     *
     * 做法：把渲染 Canvas 的相机临时指向一张 RenderTexture，等 2 帧后 readPixels，
     * 再还原相机。编辑模式下场景不是连续渲染的，所以需要主动触发重绘（kick）。
     *
     * 失败时返回 { ok:false, stage, error }，stage 指明失败在哪一步：
     *   find-scene / find-canvas / find-camera / setup-rt / wait-frame / encode
     *
     * @param maxW  输出图宽度上限（等比缩小）
     * @param flipY 是否上下翻转像素（readPixels 通常是自下而上；图是倒的就传 false）
     */
    async captureCanvas(maxW = 768, flipY = true) {
        var _a, _b;
        console.log('[cocos-mcp] captureCanvas called', maxW, flipY);
        let stage = 'init';
        let cam = null;
        let oldTarget = null;
        let rt = null;
        let handler = null;
        let timer = null;
        let cc = null;
        try {
            cc = getEngine();
            stage = 'find-scene';
            const scene = cc.director.getScene();
            if (!scene)
                return { ok: false, stage, error: '当前没有打开的场景' };
            stage = 'find-canvas';
            const canvasComp = findFirstComponent(scene, cc.Canvas);
            if (!canvasComp)
                return { ok: false, stage, error: '场景里没有 Canvas' };
            const canvasNode = canvasComp.node;
            const ui = canvasNode.getComponent(cc.UITransform);
            if (!ui)
                return { ok: false, stage, error: 'Canvas 节点没有 UITransform' };
            const W = Math.max(1, Math.round(ui.contentSize.width));
            const H = Math.max(1, Math.round(ui.contentSize.height));
            stage = 'find-camera';
            cam = canvasComp.cameraComponent;
            if (!cam) {
                const cams = [];
                collectComponents(scene, cc.Camera, cams);
                cam = cams
                    .filter((c) => (c.visibility & canvasNode.layer) !== 0)
                    .sort((a, b) => b.priority - a.priority)[0];
            }
            if (!cam)
                return { ok: false, stage, error: '找不到渲染 Canvas 的相机' };
            console.log('[cocos-mcp] captureCanvas camera =', cam.node.name, 'size =', W, H);
            stage = 'setup-rt';
            rt = new cc.RenderTexture();
            rt.reset({ width: W, height: H });
            oldTarget = cam.targetTexture;
            cam.targetTexture = rt;
            stage = 'wait-frame';
            let kicked = 'none';
            const pixels = await new Promise((resolve, reject) => {
                let frames = 0;
                handler = () => {
                    frames++;
                    if (frames < 2)
                        return; // 第 1 帧让 targetTexture 生效，第 2 帧才是完整画面
                    cc.director.off(cc.Director.EVENT_AFTER_DRAW, handler);
                    handler = null;
                    try {
                        resolve(rt.readPixels(0, 0, W, H));
                    }
                    catch (e) {
                        reject(e);
                    }
                };
                cc.director.on(cc.Director.EVENT_AFTER_DRAW, handler);
                kicked = kickRepaint(cc);
                setTimeout(() => kickRepaint(cc), 150);
                setTimeout(() => kickRepaint(cc), 400);
                timer = setTimeout(() => reject(new Error(`等待渲染帧超时（触发方式: ${kicked}）`)), 3000);
            });
            if (!pixels || !pixels.length) {
                return { ok: false, stage, error: 'readPixels 返回空数据' };
            }
            stage = 'encode';
            const full = document.createElement('canvas');
            full.width = W;
            full.height = H;
            const ctx = full.getContext('2d');
            const img = ctx.createImageData(W, H);
            const row = W * 4;
            for (let y = 0; y < H; y++) {
                const sy = flipY ? (H - 1 - y) : y;
                img.data.set(pixels.subarray(sy * row, sy * row + row), y * row);
            }
            ctx.putImageData(img, 0, 0);
            const scale = Math.min(1, maxW / W);
            const out = document.createElement('canvas');
            out.width = Math.max(1, Math.round(W * scale));
            out.height = Math.max(1, Math.round(H * scale));
            out.getContext('2d').drawImage(full, 0, 0, out.width, out.height);
            const dataUrl = out.toDataURL('image/jpeg', 0.7);
            const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
            return {
                ok: true,
                kicked,
                camera: cam.node.name,
                canvasWidth: W,
                canvasHeight: H,
                outputWidth: out.width,
                outputHeight: out.height,
                format: 'image/jpeg',
                bytes: Math.round(base64.length * 3 / 4),
                base64,
            };
        }
        catch (e) {
            console.error('[cocos-mcp] captureCanvas failed at', stage, e);
            return { ok: false, stage, error: (_b = (_a = e === null || e === void 0 ? void 0 : e.stack) !== null && _a !== void 0 ? _a : e === null || e === void 0 ? void 0 : e.message) !== null && _b !== void 0 ? _b : String(e) };
        }
        finally {
            if (timer)
                clearTimeout(timer);
            if (handler && cc) {
                try {
                    cc.director.off(cc.Director.EVENT_AFTER_DRAW, handler);
                }
                catch ( /* ignore */_c) { /* ignore */ }
            }
            // 必须还原，否则场景里该相机会一直渲染到纹理
            if (cam) {
                try {
                    cam.targetTexture = oldTarget;
                }
                catch ( /* ignore */_d) { /* ignore */ }
            }
            if (rt) {
                try {
                    rt.destroy();
                }
                catch ( /* ignore */_e) { /* ignore */ }
            }
        }
    } });
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoic2NlbmUuanMiLCJzb3VyY2VSb290IjoiIiwic291cmNlcyI6WyIuLi9zb3VyY2Uvc2NlbmUudHMiXSwibmFtZXMiOltdLCJtYXBwaW5ncyI6Ijs7O0FBMk5BLG9CQU9DO0FBRUQsd0JBR0M7QUF2T0QsK0JBQTRCO0FBQzVCLG1DQUFxQztBQUVyQzs7Ozs7Ozs7Ozs7O0dBWUc7QUFFSCw0REFBNEQ7QUFDNUQsb0NBQW9DO0FBQ3BDLDJDQUEyQztBQUMzQyxJQUFJLENBQUM7SUFDRCxJQUFJLENBQUMsTUFBTSxDQUFDLEtBQUssRUFBRSxDQUFDO1FBQ2YsTUFBYyxDQUFDLEtBQUssR0FBRyxFQUFFLENBQUM7SUFDL0IsQ0FBQztJQUNELE1BQU0sYUFBYSxHQUFHLElBQUEsV0FBSSxFQUFDLE1BQU0sQ0FBQyxHQUFHLENBQUMsSUFBSSxFQUFFLGNBQWMsQ0FBQyxDQUFDO0lBQzVELElBQUksQ0FBQyxNQUFNLENBQUMsS0FBTSxDQUFDLFFBQVEsQ0FBQyxhQUFhLENBQUMsRUFBRSxDQUFDO1FBQ3pDLE1BQU0sQ0FBQyxLQUFNLENBQUMsSUFBSSxDQUFDLGFBQWEsQ0FBQyxDQUFDO0lBQ3RDLENBQUM7QUFDTCxDQUFDO0FBQUMsT0FBTyxDQUFDLEVBQUUsQ0FBQztJQUNULE9BQU8sQ0FBQyxJQUFJLENBQUMsOEJBQThCLEVBQUUsQ0FBQyxDQUFDLENBQUM7QUFDcEQsQ0FBQztBQUVELElBQUksWUFBWSxHQUFRLElBQUksQ0FBQztBQUM3QixNQUFNLGlCQUFpQixHQUFHLElBQUksT0FBTyxFQUFvQixDQUFDO0FBRTFELHVCQUF1QjtBQUN2QixTQUFTLFNBQVM7SUFDZCxJQUFJLFlBQVk7UUFBRSxPQUFPLFlBQVksQ0FBQztJQUN0QyxJQUFJLENBQUM7UUFDRCxZQUFZLEdBQUcsT0FBTyxDQUFDLElBQUksQ0FBQyxDQUFDO0lBQ2pDLENBQUM7SUFBQyxPQUFPLENBQUMsRUFBRSxDQUFDO1FBQ1QsSUFBSSxDQUFDO1lBQ0QsTUFBTSxjQUFjLEdBQUcsSUFBQSxXQUFJLEVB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Q0FBRSxPQUFPLG1DQUFJLE1BQU0sQ0FBQyxDQUFDLENBQUMsRUFBRSxDQUFDO1FBQzVFLENBQUM7Z0JBQVMsQ0FBQztZQUNQLElBQUksS0FBSztnQkFBRSxZQUFZLENBQUMsS0FBSyxDQUFDLENBQUM7WUFDL0IsSUFBSSxPQUFPLElBQUksRUFBRSxFQUFFLENBQUM7Z0JBQUMsSUFBSSxDQUFDO29CQUFDLEVBQUUsQ0FBQyxRQUFRLENBQUMsR0FBRyxDQUFDLEVBQUUsQ0FBQyxRQUFRLENBQUMsZ0JBQWdCLEVBQUUsT0FBTyxDQUFDLENBQUM7Z0JBQUMsQ0FBQztnQkFBQyxRQUFRLFlBQVksSUFBZCxDQUFDLENBQUMsWUFBWSxDQUFDLENBQUM7WUFBQyxDQUFDO1lBQzdHLHdCQUF3QjtZQUN4QixJQUFJLEdBQUcsRUFBRSxDQUFDO2dCQUFDLElBQUksQ0FBQztvQkFBQyxHQUFHLENBQUMsYUFBYSxHQUFHLFNBQVMsQ0FBQztnQkFBQyxDQUFDO2dCQUFDLFFBQVEsWUFBWSxJQUFkLENBQUMsQ0FBQyxZQUFZLENBQUMsQ0FBQztZQUFDLENBQUM7WUFDMUUsSUFBSSxFQUFFLEVBQUUsQ0FBQztnQkFBQyxJQUFJLENBQUM7b0JBQUMsRUFBRSxDQUFDLE9BQU8sRUFBRSxDQUFDO2dCQUFDLENBQUM7Z0JBQUMsUUFBUSxZQUFZLElBQWQsQ0FBQyxDQUFDLFlBQVksQ0FBQyxDQUFDO1lBQUMsQ0FBQztRQUM1RCxDQUFDO0lBQ0wsQ0FBQyxJQUNIIiwic291cmNlc0NvbnRlbnQiOlsiaW1wb3J0IHsgam9pbiB9IGZyb20gJ3BhdGgnO1xuaW1wb3J0IHsgcmFuZG9tQnl0ZXMgfSBmcm9tICdjcnlwdG8nO1xuXG4vKipcbiAqIOWcuuaZr+iEmuacrO+8iHNjZW5lIHNjcmlwdO+8iVxuICpcbiAqIOWumOaWueacuuWItu+8mmNvbnRyaWJ1dGlvbnMuc2NlbmUuc2NyaXB0IOaMh+WQkeacrOaWh+S7tu+8jOWug+S4jiBhc3NldHMvIOS4i+eahOiEmuacrOWQjOi/m+eoi+i/kOihjO+8jFxuICog5Zug5q2k5Y+v5Lul5ou/5Yiw5byV5pOOIEFQSe+8iHJlcXVpcmUoJ2NjJynvvInjgIJcbiAqXG4gKiDosIPnlKjmlrnlvI/vvJpcbiAqICAgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdCgnc2NlbmUnLCAnZXhlY3V0ZS1zY2VuZS1zY3JpcHQnLCB7XG4gKiAgICAgICBuYW1lOiAnPOaJqeWxleWMheWQjT4nLCBtZXRob2Q6ICc8bWV0aG9kcyDph4znmoTmlrnms5XlkI0+JywgYXJnczogWyDnuq8gSlNPTiDmlbDmja4gXSxcbiAqICAgfSlcbiAqXG4gKiDms6jmhI/vvJrot6jov5vnqIvmlbDmja7lj6rotbAgSlNPTu+8jOi/lOWbnuWAvOW/hemhu+aYr+e6ryBKU09O77yM5LiN6IO96L+U5ZueIGNjLk5vZGUg6L+Z57G75Y6f55Sf5a+56LGh44CCXG4gKi9cblxuLy8g5a6Y5pa55paH5qGj57uZ55qE5YWc5bqV77ya5oqK57yW6L6R5Zmo5a6J6KOF55uu5b2V55qEIG5vZGVfbW9kdWxlcyDliqDlhaXmqKHlnZfmkJzntKLot6/lvoTvvIzmiY3og70gcmVxdWlyZSDliLAgY2PjgIJcbi8vIDMuOC54IOWcuuaZr+i/m+eoi+mAmuW4uOW3sue7j+WGhee9ruS6hiBjYyDmqKHlnZfvvIzov5nph4zkv53nlZnlhZzlupXpgLvovpHjgIJcbi8vIOazqOaEj++8mui/meauteaYr+aooeWdl+mhtuWxguS7o+egge+8jOW/hemhu+iHquW3seWFnOS9j+W8guW4uO+8jOWQpuWImeS4gOaXpuaKm+mUmeaVtOS4quWcuuaZr+iEmuacrOmDveWKoOi9veS4jeS6huOAglxudHJ5IHtcbiAgICBpZiAoIW1vZHVsZS5wYXRocykge1xuICAgICAgICAobW9kdWxlIGFzIGFueSkucGF0aHMgPSBbXTtcbiAgICB9XG4gICAgY29uc3QgZWRpdG9yTW9kdWxlcyA9IGpvaW4oRWRpdG9yLkFwcC5wYXRoLCAnbm9kZV9tb2R1bGVzJyk7XG4gICAgaWYgKCFtb2R1bGUucGF0aHMhLmluY2x1ZGVzKGVkaXRvck1vZHVsZXMpKSB7XG4gICAgICAgIG1vZHVsZS5wYXRocyEucHVzaChlZGl0b3JNb2R1bGVzKTtcbiAgICB9XG59IGNhdGNoIChlKSB7XG4gICAgY29uc29sZS53YXJuKCdbY29jb3MtbWNwXSDlnLrmma/ohJrmnKzliJ3lp4vljJbmqKHlnZfmkJzntKLot6/lvoTlpLHotKU6JywgZSk7XG59XG5cbmxldCBjYWNoZWRFbmdpbmU6IGFueSA9IG51bGw7XG5jb25zdCBzY3JpcHRHZW5lcmF0aW9ucyA9IG5ldyBXZWFrTWFwPEZ1bmN0aW9uLCBzdHJpbmc+KCk7XG5cbi8qKiDojrflj5blvJXmk47lr7nosaHvvIzlpLHotKXml7bmipvlh7rlj6/or7vplJnor68gKi9cbmZ1bmN0aW9uIGdldEVuZ2luZSgpOiBhbnkge1xuICAgIGlmIChjYWNoZWRFbmdpbmUpIHJldHVybiBjYWNoZWRFbmdpbmU7XG4gICAgdHJ5IHtcbiAgICAgICAgY2FjaGVkRW5naW5lID0gcmVxdWlyZSgnY2MnKTtcbiAgICB9IGNhdGNoIChlKSB7XG4gICAgICAgIHRyeSB7XG4gICAgICAgICAgICBjb25zdCBlZGl0b3JNb2R1bGVzMiA9IGpvaW4oRWRpdG9yLkFwcC5wYXRoLCAnbm9kZV9tb2R1bGVzJyk7XG4gICAgICAgICAgICBpZiAoIW1vZHVsZS5wYXRocykge1xuICAgICAgICAgICAgICAgIChtb2R1bGUgYXMgYW55KS5wYXRocyA9IFtdO1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgaWYgKCFtb2R1bGUucGF0aHMhLmluY2x1ZGVzKGVkaXRvck1vZHVsZXMyKSkge1xuICAgICAgICAgICAgICAgIG1vZHVsZS5wYXRocyEucHVzaChlZGl0b3JNb2R1bGVzMik7XG4gICAgICAgICAgICB9XG4gICAgICAgICAgICBjYWNoZWRFbmdpbmUgPSByZXF1aXJlKCdjYycpO1xuICAgICAgICB9IGNhdGNoIChlMikge1xuICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKGDlnLrmma/ohJrmnKzml6Dms5XliqDovb0gY2Mg5qih5Z2XOiAke1N0cmluZyhlMil9YCk7XG4gICAgICAgIH1cbiAgICB9XG4gICAgcmV0dXJuIGNhY2hlZEVuZ2luZTtcbn1cblxuLyoqIOaKiuW8leaTjuWvueixoei9rOaIkOe6ryBKU09OICovXG5mdW5jdGlvbiBwbGFpbih2YWx1ZTogYW55KTogYW55IHtcbiAgICBpZiAodmFsdWUgPT09IG51bGwgfHwgdmFsdWUgPT09IHVuZGVmaW5lZCkgcmV0dXJuIG51bGw7XG4gICAgaWYgKHR5cGVvZiB2YWx1ZSAhPT0gJ29iamVjdCcpIHJldHVybiB2YWx1ZTtcbiAgICBpZiAoQXJyYXkuaXNBcnJheSh2YWx1ZSkpIHJldHVybiB2YWx1ZS5tYXAocGxhaW4pO1xuICAgIGNvbnN0IHJlc3VsdDogYW55ID0ge307XG4gICAgZm9yIChjb25zdCBrZXkgb2YgT2JqZWN0LmtleXModmFsdWUpKSB7XG4gICAgICAgIHJlc3VsdFtrZXldID0gcGxhaW4odmFsdWVba2V5XSk7XG4gICAgfVxuICAgIHJldHVybiByZXN1bHQ7XG59XG5cbi8qKlxuICog5oyJIHV1aWQg6YCS5b2S5p+l5om+6IqC54K544CCXG4gKiDms6jmhI/vvJpjYy5maW5kKCkg5pS255qE5piv44CM6Lev5b6E44CN6ICM5LiN5pivIHV1aWTvvIxnZXRDaGlsZEJ5VXVpZCgpIOWPquafpeebtOaOpeWtkOiKgueCue+8jFxuICog5rex5bGC6IqC54K577yI5a2Z6IqC54K55Y+K5Lul5LiL77yJ5Lik6ICF6YO95om+5LiN5Yiw77yM5omA5Lul6L+Z6YeM6Ieq5bex6YCS5b2S44CCXG4gKi9cbmZ1bmN0aW9uIGZpbmRCeVV1aWQobm9kZTogYW55LCB1dWlkOiBzdHJpbmcpOiBhbnkge1xuICAgIGlmICghbm9kZSkgcmV0dXJuIG51bGw7XG4gICAgaWYgKG5vZGUudXVpZCA9PT0gdXVpZCkgcmV0dXJuIG5vZGU7XG4gICAgY29uc3QgY2hpbGRyZW4gPSBub2RlLmNoaWxkcmVuIHx8IFtdO1xuICAgIGZvciAoY29uc3QgY2hpbGQgb2YgY2hpbGRyZW4pIHtcbiAgICAgICAgY29uc3QgZm91bmQgPSBmaW5kQnlVdWlkKGNoaWxkLCB1dWlkKTtcbiAgICAgICAgaWYgKGZvdW5kKSByZXR1cm4gZm91bmQ7XG4gICAgfVxuICAgIHJldHVybiBudWxsO1xufVxuXG4vKipcbiAqIOWcqOaVtOS4quWcuuaZr+mHjOaMiSB1dWlkIOaJvuiKgueCueaIlue7hOS7tuWunuS+i++8iOe7hOS7tuW8leeUqOe7keWumueahOebruagh+WPr+S7peaYr+e7hOS7tuacrOi6q++8iVxuICovXG5mdW5jdGlvbiBmaW5kSW5zdGFuY2VCeVV1aWQoc2NlbmU6IGFueSwgdXVpZDogc3RyaW5nKTogYW55IHtcbiAgICBjb25zdCB3YWxrID0gKG5vZGU6IGFueSk6IGFueSA9PiB7XG4gICAgICAgIGlmICghbm9kZSkgcmV0dXJuIG51bGw7XG4gICAgICAgIGlmIChub2RlLnV1aWQgPT09IHV1aWQpIHJldHVybiBub2RlO1xuICAgICAgICBmb3IgKGNvbnN0IGNvbXAgb2Ygbm9kZS5jb21wb25lbnRzIHx8IFtdKSB7XG4gICAgICAgICAgICBpZiAoY29tcC51dWlkID09PSB1dWlkKSByZXR1cm4gY29tcDtcbiAgICAgICAgfVxuICAgICAgICBmb3IgKGNvbnN0IGNoaWxkIG9mIG5vZGUuY2hpbGRyZW4gfHwgW10pIHtcbiAgICAgICAgICAgIGNvbnN0IGhpdCA9IHdhbGsoY2hpbGQpO1xuICAgICAgICAgICAgaWYgKGhpdCkgcmV0dXJuIGhpdDtcbiAgICAgICAgfVxuICAgICAgICByZXR1cm4gbnVsbDtcbiAgICB9O1xuICAgIHJldHVybiB3YWxrKHNjZW5lKTtcbn1cblxuLyoqXG4gKiDmiorkuIDkuKrlvJXnlKjlgLzmj4/ov7DmiJDnuq8gSlNPTu+8iOi3qOi/m+eoi+WPqui1sCBKU09O77yM5LiN6IO95bim5byV5pOO5a+56LGh77yJ77yaXG4gKiDoioLngrkgLT4geyBraW5kOidub2RlJywgdXVpZCwgbmFtZSB9XG4gKiDnu4Tku7YgLT4geyBraW5kOidjb21wb25lbnQnLCB1dWlkLCBuYW1lLCB0eXBlIH3vvIh0eXBlIOaYr+exu+WQje+8jOWmgiBJdGVtQmFkZ2UgLyBTcHJpdGXvvIlcbiAqIOi1hOS6pyAtPiB7IGtpbmQ6J2Fzc2V0JywgdXVpZCwgdHlwZSB9XG4gKiDlhbbkvZkgLT4geyBraW5kOidyYXcnLCB2YWx1ZSB9IC8geyBraW5kOidhcnJheScsIGl0ZW1zIH1cbiAqIOe7keWumumqjOivge+8iG5vZGUuYmluZFByb3BlcnR5IOWbnuivu++8ieeUqOOAglxuICovXG5mdW5jdGlvbiBkZXNjcmliZVJlZihjYzogYW55LCB2YWx1ZTogYW55KTogYW55IHtcbiAgICBpZiAodmFsdWUgPT09IG51bGwgfHwgdmFsdWUgPT09IHVuZGVmaW5lZCkgcmV0dXJuIG51bGw7XG4gICAgY29uc3QgdHlwZU5hbWUgPSAob2JqOiBhbnkpOiBzdHJpbmcgPT4ge1xuICAgICAgICB0cnkgeyByZXR1cm4gY2MuanMuZ2V0Q2xhc3NOYW1lKG9iaikgfHwgJyc7IH0gY2F0Y2ggKGUpIHsgcmV0dXJuICcnOyB9XG4gICAgfTtcbiAgICB0cnkge1xuICAgICAgICBpZiAodmFsdWUgaW5zdGFuY2VvZiBjYy5Ob2RlKSByZXR1cm4geyBraW5kOiAnbm9kZScsIHV1aWQ6IHZhbHVlLnV1aWQsIG5hbWU6IHZhbHVlLm5hbWUgfTtcbiAgICAgICAgaWYgKHZhbHVlIGluc3RhbmNlb2YgY2MuQ29tcG9uZW50KSB7XG4gICAgICAgICAgICByZXR1cm4geyBraW5kOiAnY29tcG9uZW50JywgdXVpZDogdmFsdWUudXVpZCwgbmFtZTogdmFsdWUubmFtZSwgdHlwZTogdHlwZU5hbWUodmFsdWUpIH07XG4gICAgICAgIH1cbiAgICAgICAgaWYgKHZhbHVlIGluc3RhbmNlb2YgY2MuQXNzZXQpIHtcbiAgICAgICAgICAgIHJldHVybiB7IGtpbmQ6ICdhc3NldCcsIHV1aWQ6IHZhbHVlLl91dWlkIHx8IHZhbHVlLnV1aWQgfHwgJycsIHR5cGU6IHR5cGVOYW1lKHZhbHVlKSB9O1xuICAgICAgICB9XG4gICAgfSBjYXRjaCAoZSkgeyAvKiDotbDkuI3liLDnmoTlhZzlupUgKi8gfVxuICAgIGlmIChBcnJheS5pc0FycmF5KHZhbHVlKSkge1xuICAgICAgICByZXR1cm4geyBraW5kOiAnYXJyYXknLCBpdGVtczogdmFsdWUuc2xpY2UoMCwgMTApLm1hcCgoaXRlbSkgPT4gZGVzY3JpYmVSZWYoY2MsIGl0ZW0pKSB9O1xuICAgIH1cbiAgICByZXR1cm4geyBraW5kOiAncmF3JywgdmFsdWU6IHBsYWluKHZhbHVlKSB9O1xufVxuXG4vKiog5a+554Wn6LCD55So6ICF5o+Q5Lqk55qEIEpTT04g5a2X5q616K+75Y+W5byV5pOO5YC877yM6YG/5YWN5bGV5byA5ZCr5b6q546v5byV55So55qE6IqC54K55ZKM57uE5Lu244CCICovXG5mdW5jdGlvbiBtYXRjaGVzUHJvcGVydHlWYWx1ZShhY3R1YWw6IGFueSwgZXhwZWN0ZWQ6IGFueSk6IGJvb2xlYW4ge1xuICAgIGlmIChhY3R1YWwgPT09IGV4cGVjdGVkKSByZXR1cm4gdHJ1ZTtcbiAgICBpZiAodHlwZW9mIGFjdHVhbD09PSdudW1iZXInICYmIHR5cGVvZiBleHBlY3RlZD09PSdudW1iZXInKSByZXR1cm4gTWF0aC5hYnMoYWN0dWFsLWV4cGVjdGVkKTw9MWUtNTtcbiAgICBpZiAoIWFjdHVhbCB8fCAhZXhwZWN0ZWQgfHwgdHlwZW9mIGFjdHVhbCAhPT0gJ29iamVjdCcgfHwgdHlwZW9mIGV4cGVjdGVkICE9PSAnb2JqZWN0JykgcmV0dXJuIGZhbHNlO1xuICAgIGlmIChBcnJheS5pc0FycmF5KGFjdHVhbCkgIT09IEFycmF5LmlzQXJyYXkoZXhwZWN0ZWQpKSByZXR1cm4gZmFsc2U7XG4gICAgaWYgKEFycmF5LmlzQXJyYXkoZXhwZWN0ZWQpICYmIGFjdHVhbC5sZW5ndGggIT09IGV4cGVjdGVkLmxlbmd0aCkgcmV0dXJuIGZhbHNlO1xuICAgIHJldHVybiBPYmplY3Qua2V5cyhleHBlY3RlZCkuZXZlcnkoKGtleSkgPT4ge1xuICAgICAgICBpZiAoa2V5ID09PSAndXVpZCcgJiYgdHlwZW9mIGV4cGVjdGVkLnV1aWQgPT09ICdzdHJpbmcnKSB7XG4gICAgICAgICAgICByZXR1cm4gKGFjdHVhbC51dWlkIHx8IGFjdHVhbC5fdXVpZCkgPT09IGV4cGVjdGVkLnV1aWQ7XG4gICAgICAgIH1cbiAgICAgICAgcmV0dXJuIGtleSBpbiBhY3R1YWwgJiYgbWF0Y2hlc1Byb3BlcnR5VmFsdWUoYWN0dWFsW2tleV0sIGV4cGVjdGVkW2tleV0pO1xuICAgIH0pO1xufVxuXG4vKipcbiAqIOaKiiBKU09OIOWAvOino+aekOaIkOW8leaTjuWvueixoe+8mlxuICogICB7IF9fdXVpZDogJ3h4eCcgfSAgICAgIC0+IOWcuuaZr+mHjOeahOiKgueCuSAvIOe7hOS7tuWunuS+i++8iOW8leeUqOe7keWumu+8iVxuICogICB7IF9fdmVjOiBbeCx5KCx6KV0gfSAgIC0+IFZlYzIgLyBWZWMzXG4gKiAgIHsgX19zaXplOiBbdyxoXSB9ICAgICAgLT4gU2l6ZVxuICogICB7IF9fY29sb3I6IFtyLGcsYixhXSB9IC0+IENvbG9yXG4gKiDlhbbkvZnljp/moLfov5Tlm57jgIJcbiAqL1xuZnVuY3Rpb24gcmVzb2x2ZVZhbHVlKGNjOiBhbnksIHNjZW5lOiBhbnksIHZhbHVlOiBhbnkpOiBhbnkge1xuICAgIGlmICghdmFsdWUgfHwgdHlwZW9mIHZhbHVlICE9PSAnb2JqZWN0JyB8fCBBcnJheS5pc0FycmF5KHZhbHVlKSkgcmV0dXJuIHZhbHVlO1xuICAgIGlmICh0eXBlb2YgdmFsdWUuX191dWlkID09PSAnc3RyaW5nJykge1xuICAgICAgICBjb25zdCB0YXJnZXQgPSBmaW5kSW5zdGFuY2VCeVV1aWQoc2NlbmUsIHZhbHVlLl9fdXVpZCk7XG4gICAgICAgIGlmICghdGFyZ2V0KSB7XG4gICAgICAgICAgICB0aHJvdyBuZXcgRXJyb3IoYF9fdXVpZCDlvJXnlKjmib7kuI3liLDnm67moIc6ICR7dmFsdWUuX191dWlkfWApO1xuICAgICAgICB9XG4gICAgICAgIHJldHVybiB0YXJnZXQ7XG4gICAgfVxuICAgIGlmIChBcnJheS5pc0FycmF5KHZhbHVlLl9fdmVjKSkge1xuICAgICAgICBjb25zdCB2ID0gdmFsdWUuX192ZWMubWFwKE51bWJlcik7XG4gICAgICAgIHJldHVybiB2Lmxlbmd0aCA9PT0gMiA/IG5ldyBjYy5WZWMyKHZbMF0sIHZbMV0pIDogbmV3IGNjLlZlYzModlswXSwgdlsxXSwgdlsyXSB8fCAwKTtcbiAgICB9XG4gICAgaWYgKEFycmF5LmlzQXJyYXkodmFsdWUuX19zaXplKSkge1xuICAgICAgICByZXR1cm4gbmV3IGNjLlNpemUoTnVtYmVyKHZhbHVlLl9fc2l6ZVswXSksIE51bWJlcih2YWx1ZS5fX3NpemVbMV0pKTtcbiAgICB9XG4gICAgaWYgKEFycmF5LmlzQXJyYXkodmFsdWUuX19jb2xvcikpIHtcbiAgICAgICAgcmV0dXJuIG5ldyBjYy5Db2xvcihOdW1iZXIodmFsdWUuX19jb2xvclswXSksIE51bWJlcih2YWx1ZS5fX2NvbG9yWzFdKSwgTnVtYmVyKHZhbHVlLl9fY29sb3JbMl0pLCBOdW1iZXIodmFsdWUuX19jb2xvclszXSkpO1xuICAgIH1cbiAgICByZXR1cm4gdmFsdWU7XG59XG5cbi8qKiDpgJLlvZLmib7nrKzkuIDkuKrmjIflrprnsbvlnovnmoTnu4Tku7bvvIjkuI3kvp3otZYgU2NlbmUg5LiK5piv5ZCm5pyJIGdldENvbXBvbmVudEluQ2hpbGRyZW7vvIkgKi9cbmZ1bmN0aW9uIGZpbmRGaXJzdENvbXBvbmVudChub2RlOiBhbnksIGNsczogYW55KTogYW55IHtcbiAgICBpZiAoIW5vZGUpIHJldHVybiBudWxsO1xuICAgIGNvbnN0IGNvbXAgPSBub2RlLmdldENvbXBvbmVudCA/IG5vZGUuZ2V0Q29tcG9uZW50KGNscykgOiBudWxsO1xuICAgIGlmIChjb21wKSByZXR1cm4gY29tcDtcbiAgICBmb3IgKGNvbnN0IGNoaWxkIG9mIG5vZGUuY2hpbGRyZW4gfHwgW10pIHtcbiAgICAgICAgY29uc3QgaGl0ID0gZmluZEZpcnN0Q29tcG9uZW50KGNoaWxkLCBjbHMpO1xuICAgICAgICBpZiAoaGl0KSByZXR1cm4gaGl0O1xuICAgIH1cbiAgICByZXR1cm4gbnVsbDtcbn1cblxuLyoqIOmAkuW9kuaUtumbhuaJgOacieaMh+Wumuexu+Wei+eahOe7hOS7tiAqL1xuZnVuY3Rpb24gY29sbGVjdENvbXBvbmVudHMobm9kZTogYW55LCBjbHM6IGFueSwgb3V0OiBhbnlbXSk6IHZvaWQge1xuICAgIGlmICghbm9kZSkgcmV0dXJuO1xuICAgIGNvbnN0IGNvbXAgPSBub2RlLmdldENvbXBvbmVudCA/IG5vZGUuZ2V0Q29tcG9uZW50KGNscykgOiBudWxsO1xuICAgIGlmIChjb21wKSBvdXQucHVzaChjb21wKTtcbiAgICBmb3IgKGNvbnN0IGNoaWxkIG9mIG5vZGUuY2hpbGRyZW4gfHwgW10pIGNvbGxlY3RDb21wb25lbnRzKGNoaWxkLCBjbHMsIG91dCk7XG59XG5cbi8qKlxuICog57yW6L6R5qih5byP5LiL5Zy65pmv5LiN5piv6L+e57ut5riy5p+T55qE77yMRVZFTlRfQUZURVJfRFJBVyDkuI3kvJroh6rlt7HmnaXvvIzpnIDopoHkuLvliqjop6blj5Hph43nu5jjgIJcbiAqIOi/lOWbnuWunumZheeUqOWIsOeahOinpuWPkeaWueW8j++8iG5vbmUg6KGo56S65Lik56eN5o6l5Y+j6YO95rKh5om+5Yiw77yJ44CCXG4gKi9cbmZ1bmN0aW9uIGtpY2tSZXBhaW50KGNjOiBhbnkpOiBzdHJpbmcge1xuICAgIHRyeSB7XG4gICAgICAgIGNvbnN0IGNjZSA9IChnbG9iYWxUaGlzIGFzIGFueSkuY2NlO1xuICAgICAgICBpZiAoY2NlICYmIGNjZS5FbmdpbmUgJiYgdHlwZW9mIGNjZS5FbmdpbmUucmVwYWludEluRWRpdE1vZGUgPT09ICdmdW5jdGlvbicpIHtcbiAgICAgICAgICAgIGNjZS5FbmdpbmUucmVwYWludEluRWRpdE1vZGUoKTtcbiAgICAgICAgICAgIHJldHVybiAncmVwYWludEluRWRpdE1vZGUnO1xuICAgICAgICB9XG4gICAgfSBjYXRjaCB7IC8qIGlnbm9yZSAqLyB9XG4gICAgdHJ5IHtcbiAgICAgICAgaWYgKGNjLmdhbWUgJiYgdHlwZW9mIGNjLmdhbWUuc3RlcCA9PT0gJ2Z1bmN0aW9uJykge1xuICAgICAgICAgICAgY2MuZ2FtZS5zdGVwKCk7XG4gICAgICAgICAgICByZXR1cm4gJ2dhbWUuc3RlcCc7XG4gICAgICAgIH1cbiAgICB9IGNhdGNoIHsgLyogaWdub3JlICovIH1cbiAgICByZXR1cm4gJ25vbmUnO1xufVxuXG5pbXBvcnQgeyB0aHJlZU1ldGhvZHMsIGRpc3Bvc2VUaHJlZSB9IGZyb20gJy4vdGhyZWUtc2NlbmUnO1xuZXhwb3J0IGZ1bmN0aW9uIGxvYWQoKTogdm9pZCB7XG4gICAgdHJ5IHtcbiAgICAgICAgY29uc3QgY2MgPSBnZXRFbmdpbmUoKTtcbiAgICAgICAgY29uc29sZS5sb2coYFtjb2Nvcy1tY3BdIOWcuuaZr+iEmuacrOW3suWKoOi9vSwg5byV5pOO54mI5pysICR7Y2MuRU5HSU5FX1ZFUlNJT04gfHwgJ3Vua25vd24nfWApO1xuICAgIH0gY2F0Y2ggKGUpIHtcbiAgICAgICAgY29uc29sZS5lcnJvcignW2NvY29zLW1jcF0g5Zy65pmv6ISa5pys5Yqg6L295aSx6LSlOicsIGUpO1xuICAgIH1cbn1cblxuZXhwb3J0IGZ1bmN0aW9uIHVubG9hZCgpOiB2b2lkIHtcbiAgICBkaXNwb3NlVGhyZWUoKTtcbiAgICBjYWNoZWRFbmdpbmUgPSBudWxsO1xufVxuXG4vKiog5Zy65pmv6ISa5pys5a+55aSW5pq06Zyy55qE5pa55rOV77yM6YCa6L+HIGV4ZWN1dGUtc2NlbmUtc2NyaXB0IOiwg+eUqCAqL1xuZXhwb3J0IGNvbnN0IG1ldGhvZHMgPSB7XG4gICAgLi4udGhyZWVNZXRob2RzLFxuICAgIHNjcmlwdFJlZ2lzdHJhdGlvbihjaWQ6IHN0cmluZyk6IHN0cmluZyB8IG51bGwge1xuICAgICAgICBjb25zdCBjbHMgPSBnZXRFbmdpbmUoKS5qcy5nZXRDbGFzc0J5SWQoY2lkKTtcbiAgICAgICAgaWYgKHR5cGVvZiBjbHMgIT09ICdmdW5jdGlvbicpIHJldHVybiBudWxsO1xuICAgICAgICBsZXQgZ2VuZXJhdGlvbiA9IHNjcmlwdEdlbmVyYXRpb25zLmdldChjbHMpO1xuICAgICAgICBpZiAoIWdlbmVyYXRpb24pIHtcbiAgICAgICAgICAgIGdlbmVyYXRpb24gPSByYW5kb21CeXRlcygxNikudG9TdHJpbmcoJ2hleCcpO1xuICAgICAgICAgICAgc2NyaXB0R2VuZXJhdGlvbnMuc2V0KGNscywgZ2VuZXJhdGlvbik7XG4gICAgICAgIH1cbiAgICAgICAgcmV0dXJuIGdlbmVyYXRpb247XG4gICAgfSxcblxuICAgIHByZWZhYkxpbmsobm9kZVV1aWQ6IHN0cmluZyk6IHsgYXNzZXRVdWlkOiBzdHJpbmcgfCBudWxsOyByb290OiBib29sZWFuIH0ge1xuICAgICAgICBjb25zdCBub2RlID0gZmluZEJ5VXVpZChnZXRFbmdpbmUoKS5kaXJlY3Rvci5nZXRTY2VuZSgpLCBub2RlVXVpZCk7XG4gICAgICAgIGlmICghbm9kZSkgdGhyb3cgbmV3IEVycm9yKGDlnLrmma/ph4zmib7kuI3liLDoioLngrk6ICR7bm9kZVV1aWR9YCk7XG4gICAgICAgIGNvbnN0IGluZm8gPSBub2RlLl9wcmVmYWI7XG4gICAgICAgIHJldHVybiB7IGFzc2V0VXVpZDogaW5mbz8uYXNzZXQ/Ll91dWlkIHx8IG51bGwsIHJvb3Q6IGluZm8/LnJvb3QgPT09IG5vZGUgfTtcbiAgICB9LFxuXG4gICAgaW5zcGVjdFNjZW5lTm9kZSh1dWlkOiBzdHJpbmcsIHBhcmVudD86IHN0cmluZyk6IGFueSB7XG4gICAgICAgIGNvbnN0IGNjPWdldEVuZ2luZSgpLCBzY2VuZT1jYy5kaXJlY3Rvci5nZXRTY2VuZSgpO1xuICAgICAgICBjb25zdCBub2RlPWZpbmRCeVV1aWQoc2NlbmUsdXVpZCk7XG4gICAgICAgIGlmKCFub2RlKSB0aHJvdyBuZXcgRXJyb3IoJ+aJvuS4jeWIsOiKgueCue+8micrdXVpZCk7XG4gICAgICAgIGNvbnN0IE1hdD1jYy5NYXQ0O1xuICAgICAgICBpZihwYXJlbnQpIHtcbiAgICAgICAgICAgIGNvbnN0IHRhcmdldD1maW5kQnlVdWlkKHNjZW5lLHBhcmVudCk7XG4gICAgICAgICAgICBpZighdGFyZ2V0KSB0aHJvdyBuZXcgRXJyb3IoJ+aJvuS4jeWIsOeItuiKgueCue+8micrcGFyZW50KTtcbiAgICAgICAgICAgIGNvbnN0IHdvcmxkPXRhcmdldC53b3JsZE1hdHJpeDtcbiAgICAgICAgICAgIGlmKE1hdGguYWJzKE1hdC5kZXRlcm1pbmFudCh3b3JsZCkpPDFlLTEwKSB0aHJvdyBuZXcgRXJyb3IoJ+eItuiKgueCueeahOS4lueVjOWPmOaNouS4jeWPr+mAhicpO1xuICAgICAgICAgICAgY29uc3QgbG9jYWw9TWF0Lm11bHRpcGx5KG5ldyBNYXQoKSxNYXQuaW52ZXJ0KG5ldyBNYXQoKSx3b3JsZCksbm9kZS53b3JsZE1hdHJpeCk7XG4gICAgICAgICAgICBjb25zdCByPW5ldyBjYy5RdWF0KCksIHA9bmV3IGNjLlZlYzMoKSwgcz1uZXcgY2MuVmVjMygpO1xuICAgICAgICAgICAgTWF0LnRvUlRTKGxvY2FsLHIscCxzKTtcbiAgICAgICAgICAgIGlmKCFNYXQuZXF1YWxzKGxvY2FsLE1hdC5mcm9tUlRTKG5ldyBNYXQoKSxyLHAscyksMWUtNSkpXG4gICAgICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKCfmlLnniLbnuqflsIbkuqfnlJ/ml6Dms5XliIbop6PnmoTliarliIflj5jmjaLvvIzlt7LlgZzmraInKTtcbiAgICAgICAgfVxuICAgICAgICByZXR1cm4ge3V1aWQscGFyZW50Om5vZGUucGFyZW50Py51dWlkIHx8IG51bGwsd29ybGQ6TWF0LnRvQXJyYXkoW10sbm9kZS53b3JsZE1hdHJpeCksXG4gICAgICAgICAgICBsb2NhbDpNYXQudG9BcnJheShbXSxub2RlLm1hdHJpeCB8fCBNYXQuZnJvbVJUUyhuZXcgTWF0KCksbm9kZS5yb3RhdGlvbixub2RlLnBvc2l0aW9uLG5vZGUuc2NhbGUpKX07XG4gICAgfSxcblxuICAgIGluc3BlY3RQcmVmYWJJbnN0YW5jZSh1dWlkOnN0cmluZyk6YW55IHtcbiAgICAgICAgY29uc3Qgbm9kZT1maW5kQnlVdWlkKGdldEVuZ2luZSgpLmRpcmVjdG9yLmdldFNjZW5lKCksdXVpZCk7XG4gICAgICAgIGlmKCFub2RlKSB0aHJvdyBuZXcgRXJyb3IoJ+aJvuS4jeWIsOiKgueCue+8micrdXVpZCk7XG4gICAgICAgIGNvbnN0IGluZm89bm9kZS5fcHJlZmFiO1xuICAgICAgICBjb25zdCByb290PWluZm8/LnJvb3Q7XG4gICAgICAgIGNvbnN0IHNvdXJjZT1yb290Py5fcHJlZmFiIHx8IGluZm87XG4gICAgICAgIGNvbnN0IG92ZXJyaWRlcz1zb3VyY2U/Lmluc3RhbmNlPy5wcm9wZXJ0eU92ZXJyaWRlc3x8W107XG4gICAgICAgIHJldHVybiB7IHV1aWQsYXNzZXRVdWlkOnNvdXJjZT8uYXNzZXQ/Ll91dWlkfHxudWxsLHJvb3Q6cm9vdD8udXVpZHx8bnVsbCxmaWxlSWQ6aW5mbz8uZmlsZUlkfHxudWxsLFxuICAgICAgICAgICAgaW5zdGFuY2VGaWxlSWQ6c291cmNlPy5pbnN0YW5jZT8uZmlsZUlkfHxudWxsLFxuICAgICAgICAgICAgbmVzdGVkOihzb3VyY2U/Lm5lc3RlZFByZWZhYkluc3RhbmNlUm9vdHN8fFtdKS5tYXAoKG46YW55KT0+bj8udXVpZCksXG4gICAgICAgICAgICBvdmVycmlkZUNvdW50Om92ZXJyaWRlcy5sZW5ndGgsIHRhcmdldE92ZXJyaWRlQ291bnQ6KHNvdXJjZT8udGFyZ2V0T3ZlcnJpZGVzfHxbXSkubGVuZ3RoLFxuICAgICAgICAgICAgb3ZlcnJpZGVzOm92ZXJyaWRlcy5zbGljZSgwLDY0KS5tYXAoKHY6YW55KT0+KHt0YXJnZXQ6di50YXJnZXRJbmZvPy5sb2NhbElELHBhdGg6di5wcm9wZXJ0eVBhdGh9KSkgfTtcbiAgICB9LFxuXG4gICAgYXN5bmMgcHJvYmVQcmVmYWIodXVpZDpzdHJpbmcpOlByb21pc2U8YW55PiB7XG4gICAgICAgIGNvbnN0IGNjPWdldEVuZ2luZSgpO1xuICAgICAgICBsZXQgYXNzZXQ6YW55LCBpbnN0YW5jZTphbnksIHRpbWVyOlJldHVyblR5cGU8dHlwZW9mIHNldFRpbWVvdXQ+IHwgdW5kZWZpbmVkO1xuICAgICAgICB0cnkge1xuICAgICAgICAgICAgYXNzZXQ9YXdhaXQgbmV3IFByb21pc2U8YW55PigocmVzb2x2ZSxyZWplY3QpPT57XG4gICAgICAgICAgICAgICAgdGltZXI9c2V0VGltZW91dCgoKT0+cmVqZWN0KG5ldyBFcnJvcign6aKE5Yi25L2T5Yqg6L296LaF5pe2JykpLDEwMDAwKTtcbiAgICAgICAgICAgICAgICBjYy5hc3NldE1hbmFnZXIubG9hZEFueSh7dXVpZCx0eXBlOmNjLlByZWZhYn0sKGVycm9yOmFueSxwcmVmYWI6YW55KT0+ZXJyb3I/cmVqZWN0KGVycm9yKTpyZXNvbHZlKHByZWZhYikpO1xuICAgICAgICAgICAgfSk7XG4gICAgICAgICAgICBpZighKGFzc2V0IGluc3RhbmNlb2YgY2MuUHJlZmFiKSkgcmV0dXJuIHtvazpmYWxzZSxlcnJvcjon6LWE5rqQ5LiN5piv5Y+v5a6e5L6L5YyW55qEIFByZWZhYid9O1xuICAgICAgICAgICAgYXNzZXQuYWRkUmVmKCk7XG4gICAgICAgICAgICBpbnN0YW5jZT1jYy5pbnN0YW50aWF0ZShhc3NldCk7XG4gICAgICAgICAgICBpZighaW5zdGFuY2UpIHJldHVybiB7b2s6ZmFsc2UsZXJyb3I6J+acqueUn+aIkOS4tOaXtuWunuS+iyd9O1xuICAgICAgICAgICAgcmV0dXJuIHtvazp0cnVlLHV1aWQsbmFtZTppbnN0YW5jZS5uYW1lLGNoaWxkcmVuOmluc3RhbmNlLmNoaWxkcmVuLmxlbmd0aCxcbiAgICAgICAgICAgICAgICBhbmltYXRpb25zOmluc3RhbmNlLmdldENvbXBvbmVudHNJbkNoaWxkcmVuKGNjLkFuaW1hdGlvbikubWFwKChhOmFueSk9Pih7bm9kZTphLm5vZGUubmFtZSxjbGlwczphLmNsaXBzLm1hcCgoY2xpcDphbnkpPT5jbGlwPy5uYW1lfHxudWxsKX0pKX07XG4gICAgICAgIH0gY2F0Y2goZSl7cmV0dXJuIHtvazpmYWxzZSxlcnJvcjpTdHJpbmcoZSl9O31cbiAgICAgICAgZmluYWxseSB7XG4gICAgICAgICAgICBpZih0aW1lcikgY2xlYXJUaW1lb3V0KHRpbWVyKTtcbiAgICAgICAgICAgIGluc3RhbmNlPy5kZXN0cm95KCk7XG4gICAgICAgICAgICBpZihhc3NldCBpbnN0YW5jZW9mIGNjLlByZWZhYikgYXNzZXQuZGVjUmVmKCk7XG4gICAgICAgIH1cbiAgICB9LFxuXG4gICAgLyoqXG4gICAgICog6K+75Y+W5byV5pOO5LiO5b2T5YmN5Zy65pmv5L+h5oGvXG4gICAgICovXG4gICAgZW5naW5lSW5mbygpOiBhbnkge1xuICAgICAgICBjb25zdCBjYyA9IGdldEVuZ2luZSgpO1xuICAgICAgICBjb25zdCBzY2VuZSA9IGNjLmRpcmVjdG9yLmdldFNjZW5lKCk7XG4gICAgICAgIHJldHVybiB7XG4gICAgICAgICAgICBlbmdpbmVWZXJzaW9uOiBjYy5FTkdJTkVfVkVSU0lPTiB8fCAoY2MuZ2FtZSAmJiBjYy5nYW1lLnZlcnNpb24pIHx8ICcnLFxuICAgICAgICAgICAgc2NlbmVOYW1lOiBzY2VuZSA/IHNjZW5lLm5hbWUgOiBudWxsLFxuICAgICAgICAgICAgc2NlbmVVdWlkOiBzY2VuZSA/IHNjZW5lLnV1aWQgOiBudWxsLFxuICAgICAgICAgICAgY2hpbGRDb3VudDogc2NlbmUgPyBzY2VuZS5jaGlsZHJlbi5sZW5ndGggOiAwLFxuICAgICAgICB9O1xuICAgIH0sXG5cbiAgICAvKipcbiAgICAgKiDnlKjlvJXmk44gQVBJIOWcqOW9k+WJjeWcuuaZr+S4i+WIm+W7uuS4gOS4quiKgueCuVxuICAgICAqIEBwYXJhbSBuYW1lIOiKgueCueWQjVxuICAgICAqIEBwYXJhbSBwb3NpdGlvbiB7IHgsIHksIHogfVxuICAgICAqL1xuICAgIGNyZWF0ZU5vZGUobmFtZTogc3RyaW5nID0gJ01DUF9FbmdpbmVfTm9kZScsIHBvc2l0aW9uPzogeyB4PzogbnVtYmVyOyB5PzogbnVtYmVyOyB6PzogbnVtYmVyIH0pOiBhbnkge1xuICAgICAgICBjb25zdCBjYyA9IGdldEVuZ2luZSgpO1xuICAgICAgICBjb25zdCBzY2VuZSA9IGNjLmRpcmVjdG9yLmdldFNjZW5lKCk7XG4gICAgICAgIGlmICghc2NlbmUpIHtcbiAgICAgICAgICAgIHJldHVybiB7IG9rOiBmYWxzZSwgZXJyb3I6ICflvZPliY3msqHmnInmiZPlvIDnmoTlnLrmma8nIH07XG4gICAgICAgIH1cbiAgICAgICAgY29uc3QgcG9zID0gcG9zaXRpb24gfHwge307XG4gICAgICAgIGNvbnN0IG5vZGUgPSBuZXcgY2MuTm9kZShTdHJpbmcobmFtZSB8fCAnTUNQX0VuZ2luZV9Ob2RlJykpO1xuICAgICAgICBub2RlLnNldFBvc2l0aW9uKE51bWJlcihwb3MueCkgfHwgMCwgTnVtYmVyKHBvcy55KSB8fCAwLCBOdW1iZXIocG9zLnopIHx8IDApO1xuICAgICAgICBzY2VuZS5hZGRDaGlsZChub2RlKTtcbiAgICAgICAgcmV0dXJuIHtcbiAgICAgICAgICAgIG9rOiB0cnVlLFxuICAgICAgICAgICAgdXVpZDogbm9kZS51dWlkLFxuICAgICAgICAgICAgbmFtZTogbm9kZS5uYW1lLFxuICAgICAgICAgICAgcG9zaXRpb246IHBsYWluKG5vZGUucG9zaXRpb24pLFxuICAgICAgICAgICAgcGFyZW50OiBzY2VuZS5uYW1lLFxuICAgICAgICB9O1xuICAgIH0sXG5cbiAgICAvKipcbiAgICAgKiDnlKjlvJXmk44gQVBJIOenu+WKqOiKgueCuVxuICAgICAqIEBwYXJhbSB1dWlkIOiKgueCuSB1dWlkXG4gICAgICogQHBhcmFtIHBvc2l0aW9uIHsgeCwgeSwgeiB9XG4gICAgICovXG4gICAgbW92ZU5vZGUodXVpZDogc3RyaW5nLCBwb3NpdGlvbj86IHsgeD86IG51bWJlcjsgeT86IG51bWJlcjsgej86IG51bWJlciB9KTogYW55IHtcbiAgICAgICAgY29uc3QgY2MgPSBnZXRFbmdpbmUoKTtcbiAgICAgICAgY29uc3Qgc2NlbmUgPSBjYy5kaXJlY3Rvci5nZXRTY2VuZSgpO1xuICAgICAgICBpZiAoIXNjZW5lKSB7XG4gICAgICAgICAgICByZXR1cm4geyBvazogZmFsc2UsIGVycm9yOiAn5b2T5YmN5rKh5pyJ5omT5byA55qE5Zy65pmvJyB9O1xuICAgICAgICB9XG4gICAgICAgIGNvbnN0IHRhcmdldCA9IGZpbmRCeVV1aWQoc2NlbmUsIHV1aWQpO1xuICAgICAgICBpZiAoIXRhcmdldCkge1xuICAgICAgICAgICAgcmV0dXJuIHsgb2s6IGZhbHNlLCBlcnJvcjogYOaJvuS4jeWIsOiKgueCuTogJHt1dWlkfWAgfTtcbiAgICAgICAgfVxuICAgICAgICBjb25zdCBwb3MgPSBwb3NpdGlvbiB8fCB7fTtcbiAgICAgICAgdGFyZ2V0LnNldFBvc2l0aW9uKE51bWJlcihwb3MueCkgfHwgMCwgTnVtYmVyKHBvcy55KSB8fCAwLCBOdW1iZXIocG9zLnopIHx8IDApO1xuICAgICAgICByZXR1cm4ge1xuICAgICAgICAgICAgb2s6IHRydWUsXG4gICAgICAgICAgICB1dWlkOiB0YXJnZXQudXVpZCxcbiAgICAgICAgICAgIG5hbWU6IHRhcmdldC5uYW1lLFxuICAgICAgICAgICAgcG9zaXRpb246IHBsYWluKHRhcmdldC5wb3NpdGlvbiksXG4gICAgICAgIH07XG4gICAgfSxcblxuICAgIC8qKlxuICAgICAqIOWIl+WHuuW9k+WJjeWcuuaZr+eahOiKgueCue+8iOW8leaTjuS+p+inhuinku+8iVxuICAgICAqL1xuICAgIGxpc3ROb2RlcygpOiBhbnkge1xuICAgICAgICBjb25zdCBjYyA9IGdldEVuZ2luZSgpO1xuICAgICAgICBjb25zdCBzY2VuZSA9IGNjLmRpcmVjdG9yLmdldFNjZW5lKCk7XG4gICAgICAgIGlmICghc2NlbmUpIHtcbiAgICAgICAgICAgIHJldHVybiB7IG9rOiBmYWxzZSwgZXJyb3I6ICflvZPliY3msqHmnInmiZPlvIDnmoTlnLrmma8nIH07XG4gICAgICAgIH1cbiAgICAgICAgY29uc3Qgd2FsayA9IChub2RlOiBhbnksIGRlcHRoOiBudW1iZXIpOiBhbnlbXSA9PiB7XG4gICAgICAgICAgICBjb25zdCBpdGVtID0ge1xuICAgICAgICAgICAgICAgIHV1aWQ6IG5vZGUudXVpZCxcbiAgICAgICAgICAgICAgICBuYW1lOiBub2RlLm5hbWUsXG4gICAgICAgICAgICAgICAgZGVwdGgsXG4gICAgICAgICAgICAgICAgYWN0aXZlOiBub2RlLmFjdGl2ZSxcbiAgICAgICAgICAgICAgICBjb21wb25lbnRzOiAobm9kZS5jb21wb25lbnRzIHx8IFtdKS5tYXAoKGNvbXA6IGFueSkgPT4gY29tcC5uYW1lIHx8IGNvbXAuY29uc3RydWN0b3I/Lm5hbWUgfHwgJz8nKSxcbiAgICAgICAgICAgICAgICBjaGlsZHJlbjogW10gYXMgYW55W10sXG4gICAgICAgICAgICB9O1xuICAgICAgICAgICAgZm9yIChjb25zdCBjaGlsZCBvZiBub2RlLmNoaWxkcmVuKSB7XG4gICAgICAgICAgICAgICAgaXRlbS5jaGlsZHJlbi5wdXNoKC4uLndhbGsoY2hpbGQsIGRlcHRoICsgMSkpO1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgcmV0dXJuIFtpdGVtXTtcbiAgICAgICAgfTtcbiAgICAgICAgY29uc3Qgbm9kZXMgPSBzY2VuZS5jaGlsZHJlbi5yZWR1Y2UoKGFjYzogYW55W10sIGNoaWxkOiBhbnkpID0+IGFjYy5jb25jYXQod2FsayhjaGlsZCwgMCkpLCBbXSk7XG4gICAgICAgIHJldHVybiB7IG9rOiB0cnVlLCBzY2VuZTogc2NlbmUubmFtZSwgY291bnQ6IG5vZGVzLmxlbmd0aCwgbm9kZXMgfTtcbiAgICB9LFxuXG4gICAgLyoqXG4gICAgICog55So5byV5pOOIEFQSSDnu5noioLngrnmjILnu4Tku7bjgIJcbiAgICAgKlxuICAgICAqIOe8lui+keWZqOa2iOaBr+mAmumBk+eahCBjcmVhdGUtY29tcG9uZW50IOWvueWGhee9rue7hOS7tu+8iGNjLlNwcml0Ze+8ieacieaViO+8jFxuICAgICAqIOS9huaMgueUqOaIt+iHquWumuS5ieiEmuacrOe7hOS7tuaXtuaXoOaViOKAlOKAlOiHquWumuS5ieiEmuacrOeahCBjY2NsYXNzIOmcgOimgeWcqOWcuuaZr+i/m+eoi+mHjFxuICAgICAqIOW3sue7j+azqOWGjO+8jOaJgOS7pei/meadoei3r+imgei1sOW8leaTjuOAglxuICAgICAqXG4gICAgICogQHBhcmFtIG5vZGVVdWlkIOiKgueCuSB1dWlkXG4gICAgICogQHBhcmFtIGNvbXBvbmVudCDnu4Tku7bnsbvlkI3miJYgY2lkXG4gICAgICovXG4gICAgYWRkQ29tcG9uZW50VG9Ob2RlKG5vZGVVdWlkOiBzdHJpbmcsIGNvbXBvbmVudDogc3RyaW5nKTogYW55IHtcbiAgICAgICAgY29uc3QgY2MgPSBnZXRFbmdpbmUoKTtcbiAgICAgICAgY29uc3Qgc2NlbmUgPSBjYy5kaXJlY3Rvci5nZXRTY2VuZSgpO1xuICAgICAgICBpZiAoIXNjZW5lKSB7XG4gICAgICAgICAgICByZXR1cm4geyBvazogZmFsc2UsIGVycm9yOiAn5b2T5YmN5rKh5pyJ5omT5byA55qE5Zy65pmvJyB9O1xuICAgICAgICB9XG4gICAgICAgIGNvbnN0IHRhcmdldCA9IGZpbmRCeVV1aWQoc2NlbmUsIG5vZGVVdWlkKTtcbiAgICAgICAgaWYgKCF0YXJnZXQpIHtcbiAgICAgICAgICAgIHJldHVybiB7IG9rOiBmYWxzZSwgZXJyb3I6IGDmib7kuI3liLDoioLngrk6ICR7bm9kZVV1aWR9YCB9O1xuICAgICAgICB9XG5cbiAgICAgICAgLy8g5YWI5oyJ57G75ZCN5p+l77yM5YaN5oyJIGNpZCDmn6XvvIhfaWRUb0NsYXNzIOihqO+8iVxuICAgICAgICBsZXQgY2xzOiBhbnkgPSBudWxsO1xuICAgICAgICB0cnkge1xuICAgICAgICAgICAgY2xzID0gY2MuanMuZ2V0Q2xhc3NCeU5hbWUoY29tcG9uZW50KTtcbiAgICAgICAgfSBjYXRjaCAoZSkge1xuICAgICAgICAgICAgY2xzID0gbnVsbDtcbiAgICAgICAgfVxuICAgICAgICBpZiAoIWNscykge1xuICAgICAgICAgICAgdHJ5IHtcbiAgICAgICAgICAgICAgICBjbHMgPSBjYy5qcy5nZXRDbGFzc0J5SWQoY29tcG9uZW50KTtcbiAgICAgICAgICAgIH0gY2F0Y2ggKGUpIHtcbiAgICAgICAgICAgICAgICBjbHMgPSBudWxsO1xuICAgICAgICAgICAgfVxuICAgICAgICB9XG4gICAgICAgIGlmICghY2xzKSB7XG4gICAgICAgICAgICAvLyDlhZzlupXvvJrlnKjlt7Lms6jlhoznsbvlkI3ooajph4zmib7vvIjlv73nlaXlpKflsI/lhpnvvIlcbiAgICAgICAgICAgIHRyeSB7XG4gICAgICAgICAgICAgICAgY29uc3QgbmFtZU1hcCA9IGNjLmpzLl9uYW1lVG9DbGFzcztcbiAgICAgICAgICAgICAgICBpZiAobmFtZU1hcCAmJiB0eXBlb2YgbmFtZU1hcC5mb3JFYWNoID09PSAnZnVuY3Rpb24nKSB7XG4gICAgICAgICAgICAgICAgICAgIGxldCBmb3VuZDogYW55ID0gbnVsbDtcbiAgICAgICAgICAgICAgICAgICAgbmFtZU1hcC5mb3JFYWNoKCh2YWx1ZTogYW55LCBrZXk6IHN0cmluZykgPT4ge1xuICAgICAgICAgICAgICAgICAgICAgICAgaWYgKCFmb3VuZCAmJiBrZXkgJiYga2V5LnRvTG93ZXJDYXNlKCkgPT09IFN0cmluZyhjb21wb25lbnQpLnRvTG93ZXJDYXNlKCkpIHtcbiAgICAgICAgICAgICAgICAgICAgICAgICAgICBmb3VuZCA9IHZhbHVlO1xuICAgICAgICAgICAgICAgICAgICAgICAgfVxuICAgICAgICAgICAgICAgICAgICB9KTtcbiAgICAgICAgICAgICAgICAgICAgY2xzID0gZm91bmQ7XG4gICAgICAgICAgICAgICAgfVxuICAgICAgICAgICAgfSBjYXRjaCAoZSkge1xuICAgICAgICAgICAgICAgIGNscyA9IG51bGw7XG4gICAgICAgICAgICB9XG4gICAgICAgIH1cblxuICAgICAgICBpZiAoIWNscykge1xuICAgICAgICAgICAgLy8g6K+K5pat77ya5oqK5bey5rOo5YaM55qE55So5oi357G75ZCN5YiX5Ye65p2lXG4gICAgICAgICAgICBsZXQgcmVnaXN0ZXJlZDogc3RyaW5nW10gPSBbXTtcbiAgICAgICAgICAgIHRyeSB7XG4gICAgICAgICAgICAgICAgY29uc3QgbmFtZU1hcCA9IGNjLmpzLl9uYW1lVG9DbGFzcztcbiAgICAgICAgICAgICAgICBpZiAobmFtZU1hcCAmJiB0eXBlb2YgbmFtZU1hcC5mb3JFYWNoID09PSAnZnVuY3Rpb24nKSB7XG4gICAgICAgICAgICAgICAgICAgIG5hbWVNYXAuZm9yRWFjaCgoX3ZhbHVlOiBhbnksIGtleTogc3RyaW5nKSA9PiB7XG4gICAgICAgICAgICAgICAgICAgICAgICBpZiAoa2V5ICYmICFrZXkuc3RhcnRzV2l0aCgnY2MuJykgJiYga2V5LmluZGV4T2YoJy4nKSA8IDApIHJlZ2lzdGVyZWQucHVzaChrZXkpO1xuICAgICAgICAgICAgICAgICAgICB9KTtcbiAgICAgICAgICAgICAgICB9XG4gICAgICAgICAgICB9IGNhdGNoIChlKSB7XG4gICAgICAgICAgICAgICAgcmVnaXN0ZXJlZCA9IFtdO1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgcmV0dXJuIHtcbiAgICAgICAgICAgICAgICBvazogZmFsc2UsXG4gICAgICAgICAgICAgICAgZXJyb3I6IGDlvJXmk47ph4zmib7kuI3liLDnu4Tku7bnsbvjgIwke2NvbXBvbmVudH3jgI3vvIjlj6/og73ohJrmnKzmqKHlnZfov5jmsqHlnKjlnLrmma/ov5vnqIvph4zliqDovb3vvIlgLFxuICAgICAgICAgICAgICAgIHJlZ2lzdGVyZWRVc2VyQ2xhc3NlczogcmVnaXN0ZXJlZC5zbGljZSgwLCA1MCksXG4gICAgICAgICAgICB9O1xuICAgICAgICB9XG5cbiAgICAgICAgdHJ5IHtcbiAgICAgICAgICAgIGNvbnN0IGNvbXAgPSB0YXJnZXQuYWRkQ29tcG9uZW50KGNscyk7XG4gICAgICAgICAgICByZXR1cm4ge1xuICAgICAgICAgICAgICAgIG9rOiB0cnVlLFxuICAgICAgICAgICAgICAgIG5vZGU6IHRhcmdldC51dWlkLFxuICAgICAgICAgICAgICAgIGNvbXBvbmVudDogY29tcCA/IChjb21wLm5hbWUgfHwgY29tcC5jb25zdHJ1Y3Rvcj8ubmFtZSkgOiBjb21wb25lbnQsXG4gICAgICAgICAgICAgICAgY29tcG9uZW50VXVpZDogY29tcCA/IGNvbXAudXVpZCA6ICcnLFxuICAgICAgICAgICAgICAgIGNsYXNzTmFtZTogY29tcCAmJiBjb21wLmNvbnN0cnVjdG9yID8gY29tcC5jb25zdHJ1Y3Rvci5uYW1lIDogY29tcG9uZW50LFxuICAgICAgICAgICAgfTtcbiAgICAgICAgfSBjYXRjaCAoZTogYW55KSB7XG4gICAgICAgICAgICByZXR1cm4geyBvazogZmFsc2UsIGVycm9yOiBgYWRkQ29tcG9uZW50IOWksei0pTogJHtlICYmIGUubWVzc2FnZSA/IGUubWVzc2FnZSA6IFN0cmluZyhlKX1gIH07XG4gICAgICAgIH1cbiAgICB9LFxuXG4gICAgLyoqXG4gICAgICog55So5byV5pOOIEFQSSDnu5noioLngrnmiJbnu4Tku7borr7nva7lsZ7mgKfvvIjnvJbovpHlmajmtojmga/pgJrpgZPmkJ7kuI3lrprnmoTlnLrmma/nlKjlroPlhZzlupXvvIxcbiAgICAgKiDmr5TlpoLnu5noh6rlrprkuYnohJrmnKznu4Tku7bnu5HlrpogQHByb3BlcnR5IOW8leeUqO+8ieOAglxuICAgICAqIEBwYXJhbSBub2RlVXVpZCDoioLngrkgdXVpZFxuICAgICAqIEBwYXJhbSBjb21wb25lbnQg57uE5Lu257G75ZCN5oiWIGNpZO+8m+epuuWtl+espuS4suihqOekuuiuvue9ruiKgueCueacrOi6q+eahOWxnuaAp1xuICAgICAqIEBwYXJhbSBwcm9wIOWxnuaAp+WQjVxuICAgICAqIEBwYXJhbSB2YWx1ZSDnuq8gSlNPTiDlgLzvvIzmlK/mjIEgX191dWlkIC8gX192ZWMgLyBfX3NpemUgLyBfX2NvbG9yIOeJueauiuW9ouW8j1xuICAgICAqL1xuICAgIHNldE5vZGVQcm9wZXJ0eShub2RlVXVpZDogc3RyaW5nLCBjb21wb25lbnQ6IHN0cmluZywgcHJvcDogc3RyaW5nLCB2YWx1ZTogYW55KTogYW55IHtcbiAgICAgICAgY29uc3QgY2MgPSBnZXRFbmdpbmUoKTtcbiAgICAgICAgY29uc3Qgc2NlbmUgPSBjYy5kaXJlY3Rvci5nZXRTY2VuZSgpO1xuICAgICAgICBpZiAoIXNjZW5lKSB7XG4gICAgICAgICAgICByZXR1cm4geyBvazogZmFsc2UsIGVycm9yOiAn5b2T5YmN5rKh5pyJ5omT5byA55qE5Zy65pmvJyB9O1xuICAgICAgICB9XG4gICAgICAgIGNvbnN0IG5vZGUgPSBmaW5kQnlVdWlkKHNjZW5lLCBub2RlVXVpZCk7XG4gICAgICAgIGlmICghbm9kZSkge1xuICAgICAgICAgICAgcmV0dXJuIHsgb2s6IGZhbHNlLCBlcnJvcjogYOaJvuS4jeWIsOiKgueCuTogJHtub2RlVXVpZH1gIH07XG4gICAgICAgIH1cblxuICAgICAgICBsZXQgaG9zdDogYW55ID0gbm9kZTtcbiAgICAgICAgbGV0IGhvc3ROYW1lID0gJ25vZGUnO1xuICAgICAgICBjb25zdCBjb21wTmFtZSA9IFN0cmluZyhjb21wb25lbnQgfHwgJycpLnRyaW0oKTtcbiAgICAgICAgaWYgKGNvbXBOYW1lICYmIGNvbXBOYW1lICE9PSAnbm9kZScpIHtcbiAgICAgICAgICAgIGxldCBjbHM6IGFueSA9IG51bGw7XG4gICAgICAgICAgICB0cnkgeyBjbHMgPSBjYy5qcy5nZXRDbGFzc0J5TmFtZShjb21wTmFtZSk7IH0gY2F0Y2ggKGUpIHsgY2xzID0gbnVsbDsgfVxuICAgICAgICAgICAgaWYgKCFjbHMpIHtcbiAgICAgICAgICAgICAgICB0cnkgeyBjbHMgPSBjYy5qcy5nZXRDbGFzc0J5SWQoY29tcE5hbWUpOyB9IGNhdGNoIChlKSB7IGNscyA9IG51bGw7IH1cbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIGlmICghY2xzKSB7XG4gICAgICAgICAgICAgICAgcmV0dXJuIHtcbiAgICAgICAgICAgICAgICAgICAgb2s6IGZhbHNlLFxuICAgICAgICAgICAgICAgICAgICBlcnJvcjogYOW8leaTjumHjOaJvuS4jeWIsOe7hOS7tuexu+OAjCR7Y29tcE5hbWV944CNYCxcbiAgICAgICAgICAgICAgICAgICAgbm9kZUNvbXBvbmVudHM6IChub2RlLmNvbXBvbmVudHMgfHwgW10pLm1hcCgoYzogYW55KSA9PiBjLm5hbWUgfHwgJz8nKSxcbiAgICAgICAgICAgICAgICB9O1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgaG9zdCA9IG5vZGUuZ2V0Q29tcG9uZW50KGNscyk7XG4gICAgICAgICAgICBpZiAoIWhvc3QpIHtcbiAgICAgICAgICAgICAgICByZXR1cm4ge1xuICAgICAgICAgICAgICAgICAgICBvazogZmFsc2UsXG4gICAgICAgICAgICAgICAgICAgIGVycm9yOiBg6IqC54K5ICR7bm9kZS5uYW1lfSDkuIrmsqHmnInnu4Tku7bjgIwke2NvbXBOYW1lfeOAjWAsXG4gICAgICAgICAgICAgICAgICAgIG5vZGVDb21wb25lbnRzOiAobm9kZS5jb21wb25lbnRzIHx8IFtdKS5tYXAoKGM6IGFueSkgPT4gYy5uYW1lIHx8ICc/JyksXG4gICAgICAgICAgICAgICAgfTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIGhvc3ROYW1lID0gY29tcE5hbWU7XG4gICAgICAgIH1cblxuICAgICAgICB0cnkge1xuICAgICAgICAgICAgY29uc3QgcmVzb2x2ZWQgPSByZXNvbHZlVmFsdWUoY2MsIHNjZW5lLCB2YWx1ZSk7XG4gICAgICAgICAgICBpZiAoaG9zdCA9PT0gbm9kZSAmJiBwcm9wID09PSAncG9zaXRpb24nKSB7XG4gICAgICAgICAgICAgICAgbm9kZS5zZXRQb3NpdGlvbihcbiAgICAgICAgICAgICAgICAgICAgTnVtYmVyKHJlc29sdmVkPy54KSB8fCAwLFxuICAgICAgICAgICAgICAgICAgICBOdW1iZXIocmVzb2x2ZWQ/LnkpIHx8IDAsXG4gICAgICAgICAgICAgICAgICAgIE51bWJlcihyZXNvbHZlZD8ueikgfHwgMFxuICAgICAgICAgICAgICAgICk7XG4gICAgICAgICAgICB9IGVsc2Uge1xuICAgICAgICAgICAgICAgIGhvc3RbcHJvcF0gPSByZXNvbHZlZDtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIHJldHVybiB7XG4gICAgICAgICAgICAgICAgb2s6IHRydWUsXG4gICAgICAgICAgICAgICAgbm9kZTogbm9kZS51dWlkLFxuICAgICAgICAgICAgICAgIG5vZGVOYW1lOiBub2RlLm5hbWUsXG4gICAgICAgICAgICAgICAgdGFyZ2V0OiBob3N0TmFtZSxcbiAgICAgICAgICAgICAgICBwcm9wLFxuICAgICAgICAgICAgICAgIGFwcGxpZWQ6IHBsYWluKGhvc3QgPT09IG5vZGUgJiYgcHJvcCA9PT0gJ3Bvc2l0aW9uJyA/IG5vZGUucG9zaXRpb24gOiBob3N0W3Byb3BdKSxcbiAgICAgICAgICAgIH07XG4gICAgICAgIH0gY2F0Y2ggKGU6IGFueSkge1xuICAgICAgICAgICAgcmV0dXJuIHsgb2s6IGZhbHNlLCBlcnJvcjogYOiuvue9ruWxnuaAp+Wksei0pTogJHtlICYmIGUubWVzc2FnZSA/IGUubWVzc2FnZSA6IFN0cmluZyhlKX1gIH07XG4gICAgICAgIH1cbiAgICB9LFxuXG4gICAgLyoqXG4gICAgICog5Zue6K+757uE5Lu25b2T5YmN55qE5bGe5oCn5YC877yIbm9kZS5iaW5kUHJvcGVydHkg57uR5a6a5ZCO55qE6aqM6K+B6YCa6YGT77yJ44CCXG4gICAgICog5byV55So5YC86L+U5ZueIHsga2luZDonbm9kZSd8J2NvbXBvbmVudCd8J2Fzc2V0JywgdXVpZCwgLi4uIH3vvIzmma7pgJrlgLzov5Tlm54geyBraW5kOidyYXcnLCB2YWx1ZSB944CCXG4gICAgICogQHBhcmFtIG5vZGVVdWlkIOiKgueCuSB1dWlkXG4gICAgICogQHBhcmFtIGNvbXBvbmVudCDnu4Tku7bntKLlvJXvvIjlrZfnrKbkuLLmlbDlrZfvvIkvIOexu+WQjSAvIOe7hOS7tiB1dWlk77ybJ25vZGUnIOaIluepuuihqOekuuiKgueCueacrOi6q1xuICAgICAqIEBwYXJhbSBwcm9wIOWxnuaAp+WQjVxuICAgICAqL1xuICAgIHJlYWRDb21wb25lbnRQcm9wZXJ0eShub2RlVXVpZDogc3RyaW5nLCBjb21wb25lbnQ6IHN0cmluZywgcHJvcDogc3RyaW5nLCBleHBlY3RlZD86IGFueSk6IGFueSB7XG4gICAgICAgIGNvbnN0IGNjID0gZ2V0RW5naW5lKCk7XG4gICAgICAgIGNvbnN0IHNjZW5lID0gY2MuZGlyZWN0b3IuZ2V0U2NlbmUoKTtcbiAgICAgICAgaWYgKCFzY2VuZSkge1xuICAgICAgICAgICAgcmV0dXJuIHsgb2s6IGZhbHNlLCBlcnJvcjogJ+W9k+WJjeayoeacieaJk+W8gOeahOWcuuaZrycgfTtcbiAgICAgICAgfVxuICAgICAgICBjb25zdCBub2RlID0gZmluZEJ5VXVpZChzY2VuZSwgbm9kZVV1aWQpO1xuICAgICAgICBpZiAoIW5vZGUpIHtcbiAgICAgICAgICAgIHJldHVybiB7IG9rOiBmYWxzZSwgZXJyb3I6IGDmib7kuI3liLDoioLngrk6ICR7bm9kZVV1aWR9YCB9O1xuICAgICAgICB9XG5cbiAgICAgICAgbGV0IGhvc3Q6IGFueSA9IG5vZGU7XG4gICAgICAgIGNvbnN0IGNvbXBTcGVjID0gU3RyaW5nKGNvbXBvbmVudCB8fCAnJykudHJpbSgpO1xuICAgICAgICBpZiAoY29tcFNwZWMgJiYgY29tcFNwZWMgIT09ICdub2RlJykge1xuICAgICAgICAgICAgaWYgKC9eXFxkKyQvLnRlc3QoY29tcFNwZWMpKSB7XG4gICAgICAgICAgICAgICAgaG9zdCA9IChub2RlLmNvbXBvbmVudHMgfHwgW10pW051bWJlcihjb21wU3BlYyldIHx8IG51bGw7XG4gICAgICAgICAgICB9IGVsc2Uge1xuICAgICAgICAgICAgICAgIGhvc3QgPSAobm9kZS5jb21wb25lbnRzIHx8IFtdKS5maW5kKChjb21wOiBhbnkpID0+IHtcbiAgICAgICAgICAgICAgICAgICAgaWYgKCFjb21wKSByZXR1cm4gZmFsc2U7XG4gICAgICAgICAgICAgICAgICAgIGlmIChjb21wLnV1aWQgPT09IGNvbXBTcGVjKSByZXR1cm4gdHJ1ZTtcbiAgICAgICAgICAgICAgICAgICAgbGV0IGNsc05hbWUgPSAnJztcbiAgICAgICAgICAgICAgICAgICAgbGV0IGN0b3JOYW1lID0gJyc7XG4gICAgICAgICAgICAgICAgICAgIHRyeSB7IGNsc05hbWUgPSBjYy5qcy5nZXRDbGFzc05hbWUoY29tcCkgfHwgJyc7IH0gY2F0Y2ggKGUpIHsgY2xzTmFtZSA9ICcnOyB9XG4gICAgICAgICAgICAgICAgICAgIGlmIChjb21wLmNvbnN0cnVjdG9yKSBjdG9yTmFtZSA9IGNvbXAuY29uc3RydWN0b3IubmFtZSB8fCAnJztcbiAgICAgICAgICAgICAgICAgICAgY29uc3QgYmFyZSA9IGNvbXBTcGVjLnN0YXJ0c1dpdGgoJ2NjLicpID8gY29tcFNwZWMuc2xpY2UoMykgOiBjb21wU3BlYztcbiAgICAgICAgICAgICAgICAgICAgcmV0dXJuIGNsc05hbWUgPT09IGNvbXBTcGVjIHx8IGN0b3JOYW1lID09PSBjb21wU3BlYyB8fFxuICAgICAgICAgICAgICAgICAgICAgICAgY2xzTmFtZSA9PT0gYmFyZSB8fCBjdG9yTmFtZSA9PT0gYmFyZTtcbiAgICAgICAgICAgICAgICB9KSB8fCBudWxsO1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgaWYgKCFob3N0KSB7XG4gICAgICAgICAgICAgICAgY29uc3QgbmFtZXMgPSAobm9kZS5jb21wb25lbnRzIHx8IFtdKS5tYXAoKGNvbXA6IGFueSkgPT4ge1xuICAgICAgICAgICAgICAgICAgICB0cnkgeyByZXR1cm4gY2MuanMuZ2V0Q2xhc3NOYW1lKGNvbXApIHx8IGNvbXAubmFtZSB8fCAnPyc7IH0gY2F0Y2ggKGUpIHsgcmV0dXJuIGNvbXA/Lm5hbWUgfHwgJz8nOyB9XG4gICAgICAgICAgICAgICAgfSk7XG4gICAgICAgICAgICAgICAgcmV0dXJuIHsgb2s6IGZhbHNlLCBlcnJvcjogYOiKgueCuSAke25vZGUubmFtZX0g5LiK5om+5LiN5Yiw57uE5Lu244CMJHtjb21wU3BlY33jgI1gLCBub2RlQ29tcG9uZW50czogbmFtZXMgfTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgfVxuXG4gICAgICAgIGxldCB2YWx1ZTogYW55O1xuICAgICAgICB0cnkge1xuICAgICAgICAgICAgdmFsdWUgPSBob3N0O1xuICAgICAgICAgICAgY29uc3Qga2V5cyA9IHByb3Auc3BsaXQoJy4nKTtcbiAgICAgICAgICAgIC8vIEluc3BlY3RvciDnmoToioLngrkgcm90YXRpb24g5a2X5q615a+55bqU6KeS5bqm77yb5byV5pOOIG5vZGUucm90YXRpb24g6Ieq6Lqr5piv5Zub5YWD5pWw44CCXG4gICAgICAgICAgICBpZiAoZXhwZWN0ZWQgIT09IHVuZGVmaW5lZCAmJiBob3N0ID09PSBub2RlICYmIGtleXNbMF0gPT09ICdyb3RhdGlvbicpIGtleXNbMF0gPSAnZXVsZXJBbmdsZXMnO1xuICAgICAgICAgICAgZm9yIChjb25zdCBrZXkgb2Yga2V5cykge1xuICAgICAgICAgICAgICAgIGlmKFsnX19wcm90b19fJywnY29uc3RydWN0b3InLCdwcm90b3R5cGUnXS5pbmNsdWRlcyhrZXkpKSByZXR1cm4ge29rOmZhbHNlLGVycm9yOifml6DmlYjlsZ7mgKfot6/lvoQnfTtcbiAgICAgICAgICAgICAgICBpZiAodmFsdWUgPT0gbnVsbCB8fCAhKGtleSBpbiBPYmplY3QodmFsdWUpKSkge1xuICAgICAgICAgICAgICAgICAgICByZXR1cm4geyBvazogZmFsc2UsIGVycm9yOiBg5bGe5oCn5LiN5a2Y5Zyo77yaJHtwcm9wfWAgfTtcbiAgICAgICAgICAgICAgICB9XG4gICAgICAgICAgICAgICAgdmFsdWUgPSB2YWx1ZVtrZXldO1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgaWYgKGV4cGVjdGVkICE9PSB1bmRlZmluZWQpIHJldHVybiB7IG9rOiB0cnVlLCBtYXRjaGVzOiBtYXRjaGVzUHJvcGVydHlWYWx1ZSh2YWx1ZSwgZXhwZWN0ZWQpIH07XG4gICAgICAgIH0gY2F0Y2ggKGU6IGFueSkge1xuICAgICAgICAgICAgcmV0dXJuIHsgb2s6IGZhbHNlLCBlcnJvcjogYOivu+WPluWxnuaApyAke3Byb3B9IOWksei0pTogJHtlPy5tZXNzYWdlID8/IFN0cmluZyhlKX1gIH07XG4gICAgICAgIH1cbiAgICAgICAgcmV0dXJuIHtcbiAgICAgICAgICAgIG9rOiB0cnVlLFxuICAgICAgICAgICAgbm9kZTogbm9kZS51dWlkLFxuICAgICAgICAgICAgbm9kZU5hbWU6IG5vZGUubmFtZSxcbiAgICAgICAgICAgIHByb3AsXG4gICAgICAgICAgICByZWY6IGRlc2NyaWJlUmVmKGNjLCB2YWx1ZSksXG4gICAgICAgIH07XG4gICAgfSxcblxuICAgIC8qKlxuICAgICAqIOWIl+WHuuW8leaTjuS+p+W3suazqOWGjOeahOexu+WQje+8iOiviuaWreeUqO+8iVxuICAgICAqL1xuICAgIGxpc3RSZWdpc3RlcmVkQ2xhc3NlcygpOiBhbnkge1xuICAgICAgICBjb25zdCBjYyA9IGdldEVuZ2luZSgpO1xuICAgICAgICBjb25zdCBuYW1lczogc3RyaW5nW10gPSBbXTtcbiAgICAgICAgdHJ5IHtcbiAgICAgICAgICAgIGNvbnN0IG5hbWVNYXAgPSBjYy5qcy5fbmFtZVRvQ2xhc3M7XG4gICAgICAgICAgICBpZiAobmFtZU1hcCAmJiB0eXBlb2YgbmFtZU1hcC5mb3JFYWNoID09PSAnZnVuY3Rpb24nKSB7XG4gICAgICAgICAgICAgICAgbmFtZU1hcC5mb3JFYWNoKChfdmFsdWU6IGFueSwga2V5OiBzdHJpbmcpID0+IHsgaWYgKGtleSkgbmFtZXMucHVzaChrZXkpOyB9KTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgfSBjYXRjaCAoZSkge1xuICAgICAgICAgICAgcmV0dXJuIHsgb2s6IGZhbHNlLCBlcnJvcjogU3RyaW5nKGUpIH07XG4gICAgICAgIH1cbiAgICAgICAgY29uc3QgdXNlckNsYXNzZXMgPSBuYW1lcy5maWx0ZXIoKG4pID0+ICFuLnN0YXJ0c1dpdGgoJ2NjLicpICYmIG4uaW5kZXhPZignLicpIDwgMCk7XG4gICAgICAgIHJldHVybiB7IG9rOiB0cnVlLCB0b3RhbDogbmFtZXMubGVuZ3RoLCB1c2VyQ2xhc3Nlcywgc2FtcGxlOiBuYW1lcy5zbGljZSgwLCA0MCkgfTtcbiAgICB9LFxuXG4gICAgLyoqXG4gICAgICog5YW85a655pen5pa55rOV5ZCN77ya5Li76L+b56iL5aaC5p6c6L+Y5Zyo6LCDIGNhcHR1cmVTY2VuZe+8jOi9rOe7mSBjYXB0dXJlQ2FudmFz44CCXG4gICAgICovXG4gICAgYXN5bmMgY2FwdHVyZVNjZW5lKG1heFcgPSA3NjgpOiBQcm9taXNlPGFueT4ge1xuICAgICAgICBjb25zb2xlLmxvZygnW2NvY29zLW1jcF0gY2FwdHVyZVNjZW5lKOaXp+WQjSkgLT4g6L2s5Y+R57uZIGNhcHR1cmVDYW52YXMnKTtcbiAgICAgICAgcmV0dXJuIChtZXRob2RzIGFzIGFueSkuY2FwdHVyZUNhbnZhcyhtYXhXLCB0cnVlKTtcbiAgICB9LFxuXG4gICAgLyoqXG4gICAgICog6K+K5pat77ya5LiN5riy5p+T77yM5Y+q5oql5ZGK5oiq5Zu+5omA6ZyA55qE5p2h5Lu25piv5ZCm5YW35aSH44CC5Ye66Zeu6aKY5pe25YWI6LCD6L+Z5Liq44CCXG4gICAgICovXG4gICAgY2FwdHVyZURpYWcoKTogYW55IHtcbiAgICAgICAgY29uc29sZS5sb2coJ1tjb2Nvcy1tY3BdIGNhcHR1cmVEaWFnIGNhbGxlZCcpO1xuICAgICAgICBjb25zdCBpbmZvOiBhbnkgPSB7IG9rOiB0cnVlIH07XG4gICAgICAgIHRyeSB7XG4gICAgICAgICAgICBjb25zdCBjYyA9IGdldEVuZ2luZSgpO1xuICAgICAgICAgICAgaW5mby5lbmdpbmVWZXJzaW9uID0gY2MuRU5HSU5FX1ZFUlNJT04gfHwgJyc7XG4gICAgICAgICAgICBjb25zdCBzY2VuZSA9IGNjLmRpcmVjdG9yLmdldFNjZW5lKCk7XG4gICAgICAgICAgICBpbmZvLmhhc1NjZW5lID0gISFzY2VuZTtcbiAgICAgICAgICAgIGluZm8uc2NlbmVOYW1lID0gc2NlbmUgPyBzY2VuZS5uYW1lIDogbnVsbDtcbiAgICAgICAgICAgIGlmIChzY2VuZSkge1xuICAgICAgICAgICAgICAgIGNvbnN0IGNhbnZhc0NvbXAgPSBmaW5kRmlyc3RDb21wb25lbnQoc2NlbmUsIGNjLkNhbnZhcyk7XG4gICAgICAgICAgICAgICAgaW5mby5oYXNDYW52YXMgPSAhIWNhbnZhc0NvbXA7XG4gICAgICAgICAgICAgICAgaWYgKGNhbnZhc0NvbXApIHtcbiAgICAgICAgICAgICAgICAgICAgY29uc3QgdWkgPSBjYW52YXNDb21wLm5vZGUuZ2V0Q29tcG9uZW50KGNjLlVJVHJhbnNmb3JtKTtcbiAgICAgICAgICAgICAgICAgICAgaW5mby5jYW52YXNOb2RlID0gY2FudmFzQ29tcC5ub2RlLm5hbWU7XG4gICAgICAgICAgICAgICAgICAgIGluZm8uY2FudmFzTGF5ZXIgPSBjYW52YXNDb21wLm5vZGUubGF5ZXI7XG4gICAgICAgICAgICAgICAgICAgIGluZm8uY2FudmFzU2l6ZSA9IHVpID8gW3VpLmNvbnRlbnRTaXplLndpZHRoLCB1aS5jb250ZW50U2l6ZS5oZWlnaHRdIDogbnVsbDtcbiAgICAgICAgICAgICAgICAgICAgaW5mby5jYW52YXNCb3VuZENhbWVyYSA9IGNhbnZhc0NvbXAuY2FtZXJhQ29tcG9uZW50ID8gY2FudmFzQ29tcC5jYW1lcmFDb21wb25lbnQubm9kZS5uYW1lIDogbnVsbDtcbiAgICAgICAgICAgICAgICB9XG4gICAgICAgICAgICAgICAgY29uc3QgY2FtczogYW55W10gPSBbXTtcbiAgICAgICAgICAgICAgICBjb2xsZWN0Q29tcG9uZW50cyhzY2VuZSwgY2MuQ2FtZXJhLCBjYW1zKTtcbiAgICAgICAgICAgICAgICBpbmZvLmNhbWVyYXMgPSBjYW1zLm1hcCgoYykgPT4gKHtcbiAgICAgICAgICAgICAgICAgICAgbm9kZTogYy5ub2RlLm5hbWUsXG4gICAgICAgICAgICAgICAgICAgIHByaW9yaXR5OiBjLnByaW9yaXR5LFxuICAgICAgICAgICAgICAgICAgICB2aXNpYmlsaXR5OiBjLnZpc2liaWxpdHksXG4gICAgICAgICAgICAgICAgICAgIGhhc1RhcmdldFRleHR1cmU6ICEhYy50YXJnZXRUZXh0dXJlLFxuICAgICAgICAgICAgICAgIH0pKTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIGNvbnN0IGNjZSA9IChnbG9iYWxUaGlzIGFzIGFueSkuY2NlO1xuICAgICAgICAgICAgaW5mby5oYXNDY2UgPSAhIWNjZTtcbiAgICAgICAgICAgIGluZm8uaGFzUmVwYWludEluRWRpdE1vZGUgPSAhIShjY2UgJiYgY2NlLkVuZ2luZSAmJiB0eXBlb2YgY2NlLkVuZ2luZS5yZXBhaW50SW5FZGl0TW9kZSA9PT0gJ2Z1bmN0aW9uJyk7XG4gICAgICAgICAgICBpbmZvLmhhc0dhbWVTdGVwID0gISEoY2MuZ2FtZSAmJiB0eXBlb2YgY2MuZ2FtZS5zdGVwID09PSAnZnVuY3Rpb24nKTtcbiAgICAgICAgICAgIGluZm8uaGFzUmVuZGVyVGV4dHVyZSA9IHR5cGVvZiBjYy5SZW5kZXJUZXh0dXJlID09PSAnZnVuY3Rpb24nO1xuICAgICAgICAgICAgaW5mby5oYXNEb2N1bWVudCA9IHR5cGVvZiBkb2N1bWVudCAhPT0gJ3VuZGVmaW5lZCc7XG4gICAgICAgIH0gY2F0Y2ggKGU6IGFueSkge1xuICAgICAgICAgICAgaW5mby5vayA9IGZhbHNlO1xuICAgICAgICAgICAgaW5mby5lcnJvciA9IGU/LnN0YWNrID8/IGU/Lm1lc3NhZ2UgPz8gU3RyaW5nKGUpO1xuICAgICAgICB9XG4gICAgICAgIHJldHVybiBpbmZvO1xuICAgIH0sXG5cbiAgICAvKipcbiAgICAgKiDmiKrlj5YgQ2FudmFzIOWGheWuueS4uiBiYXNlNjQgSlBFR++8iOemu+Wxj+a4suafk++8muS4jeWQq+e9keagvCAvIEdpem1v77yM5LiN5Y+X5Zy65pmv6KeG5Zu+57yp5pS+5bmz56e75b2x5ZON77yJ44CCXG4gICAgICpcbiAgICAgKiDlgZrms5XvvJrmiormuLLmn5MgQ2FudmFzIOeahOebuOacuuS4tOaXtuaMh+WQkeS4gOW8oCBSZW5kZXJUZXh0dXJl77yM562JIDIg5bin5ZCOIHJlYWRQaXhlbHPvvIxcbiAgICAgKiDlho3ov5jljp/nm7jmnLrjgILnvJbovpHmqKHlvI/kuIvlnLrmma/kuI3mmK/ov57nu63muLLmn5PnmoTvvIzmiYDku6XpnIDopoHkuLvliqjop6blj5Hph43nu5jvvIhraWNr77yJ44CCXG4gICAgICpcbiAgICAgKiDlpLHotKXml7bov5Tlm54geyBvazpmYWxzZSwgc3RhZ2UsIGVycm9yIH3vvIxzdGFnZSDmjIfmmI7lpLHotKXlnKjlk6rkuIDmraXvvJpcbiAgICAgKiAgIGZpbmQtc2NlbmUgLyBmaW5kLWNhbnZhcyAvIGZpbmQtY2FtZXJhIC8gc2V0dXAtcnQgLyB3YWl0LWZyYW1lIC8gZW5jb2RlXG4gICAgICpcbiAgICAgKiBAcGFyYW0gbWF4VyAg6L6T5Ye65Zu+5a695bqm5LiK6ZmQ77yI562J5q+U57yp5bCP77yJXG4gICAgICogQHBhcmFtIGZsaXBZIOaYr+WQpuS4iuS4i+e/u+i9rOWDj+e0oO+8iHJlYWRQaXhlbHMg6YCa5bi45piv6Ieq5LiL6ICM5LiK77yb5Zu+5piv5YCS55qE5bCx5LygIGZhbHNl77yJXG4gICAgICovXG4gICAgYXN5bmMgY2FwdHVyZUNhbnZhcyhtYXhXID0gNzY4LCBmbGlwWSA9IHRydWUpOiBQcm9taXNlPGFueT4ge1xuICAgICAgICBjb25zb2xlLmxvZygnW2NvY29zLW1jcF0gY2FwdHVyZUNhbnZhcyBjYWxsZWQnLCBtYXhXLCBmbGlwWSk7XG4gICAgICAgIGxldCBzdGFnZSA9ICdpbml0JztcbiAgICAgICAgbGV0IGNhbTogYW55ID0gbnVsbDtcbiAgICAgICAgbGV0IG9sZFRhcmdldDogYW55ID0gbnVsbDtcbiAgICAgICAgbGV0IHJ0OiBhbnkgPSBudWxsO1xuICAgICAgICBsZXQgaGFuZGxlcjogYW55ID0gbnVsbDtcbiAgICAgICAgbGV0IHRpbWVyOiBhbnkgPSBudWxsO1xuICAgICAgICBsZXQgY2M6IGFueSA9IG51bGw7XG5cbiAgICAgICAgdHJ5IHtcbiAgICAgICAgICAgIGNjID0gZ2V0RW5naW5lKCk7XG5cbiAgICAgICAgICAgIHN0YWdlID0gJ2ZpbmQtc2NlbmUnO1xuICAgICAgICAgICAgY29uc3Qgc2NlbmUgPSBjYy5kaXJlY3Rvci5nZXRTY2VuZSgpO1xuICAgICAgICAgICAgaWYgKCFzY2VuZSkgcmV0dXJuIHsgb2s6IGZhbHNlLCBzdGFnZSwgZXJyb3I6ICflvZPliY3msqHmnInmiZPlvIDnmoTlnLrmma8nIH07XG5cbiAgICAgICAgICAgIHN0YWdlID0gJ2ZpbmQtY2FudmFzJztcbiAgICAgICAgICAgIGNvbnN0IGNhbnZhc0NvbXAgPSBmaW5kRmlyc3RDb21wb25lbnQoc2NlbmUsIGNjLkNhbnZhcyk7XG4gICAgICAgICAgICBpZiAoIWNhbnZhc0NvbXApIHJldHVybiB7IG9rOiBmYWxzZSwgc3RhZ2UsIGVycm9yOiAn5Zy65pmv6YeM5rKh5pyJIENhbnZhcycgfTtcbiAgICAgICAgICAgIGNvbnN0IGNhbnZhc05vZGUgPSBjYW52YXNDb21wLm5vZGU7XG4gICAgICAgICAgICBjb25zdCB1aSA9IGNhbnZhc05vZGUuZ2V0Q29tcG9uZW50KGNjLlVJVHJhbnNmb3JtKTtcbiAgICAgICAgICAgIGlmICghdWkpIHJldHVybiB7IG9rOiBmYWxzZSwgc3RhZ2UsIGVycm9yOiAnQ2FudmFzIOiKgueCueayoeaciSBVSVRyYW5zZm9ybScgfTtcbiAgICAgICAgICAgIGNvbnN0IFcgPSBNYXRoLm1heCgxLCBNYXRoLnJvdW5kKHVpLmNvbnRlbnRTaXplLndpZHRoKSk7XG4gICAgICAgICAgICBjb25zdCBIID0gTWF0aC5tYXgoMSwgTWF0aC5yb3VuZCh1aS5jb250ZW50U2l6ZS5oZWlnaHQpKTtcblxuICAgICAgICAgICAgc3RhZ2UgPSAnZmluZC1jYW1lcmEnO1xuICAgICAgICAgICAgY2FtID0gY2FudmFzQ29tcC5jYW1lcmFDb21wb25lbnQ7XG4gICAgICAgICAgICBpZiAoIWNhbSkge1xuICAgICAgICAgICAgICAgIGNvbnN0IGNhbXM6IGFueVtdID0gW107XG4gICAgICAgICAgICAgICAgY29sbGVjdENvbXBvbmVudHMoc2NlbmUsIGNjLkNhbWVyYSwgY2Ftcyk7XG4gICAgICAgICAgICAgICAgY2FtID0gY2Ftc1xuICAgICAgICAgICAgICAgICAgICAuZmlsdGVyKChjKSA9PiAoYy52aXNpYmlsaXR5ICYgY2FudmFzTm9kZS5sYXllcikgIT09IDApXG4gICAgICAgICAgICAgICAgICAgIC5zb3J0KChhLCBiKSA9PiBiLnByaW9yaXR5IC0gYS5wcmlvcml0eSlbMF07XG4gICAgICAgICAgICB9XG4gICAgICAgICAgICBpZiAoIWNhbSkgcmV0dXJuIHsgb2s6IGZhbHNlLCBzdGFnZSwgZXJyb3I6ICfmib7kuI3liLDmuLLmn5MgQ2FudmFzIOeahOebuOacuicgfTtcbiAgICAgICAgICAgIGNvbnNvbGUubG9nKCdbY29jb3MtbWNwXSBjYXB0dXJlQ2FudmFzIGNhbWVyYSA9JywgY2FtLm5vZGUubmFtZSwgJ3NpemUgPScsIFcsIEgpO1xuXG4gICAgICAgICAgICBzdGFnZSA9ICdzZXR1cC1ydCc7XG4gICAgICAgICAgICBydCA9IG5ldyBjYy5SZW5kZXJUZXh0dXJlKCk7XG4gICAgICAgICAgICBydC5yZXNldCh7IHdpZHRoOiBXLCBoZWlnaHQ6IEggfSk7XG4gICAgICAgICAgICBvbGRUYXJnZXQgPSBjYW0udGFyZ2V0VGV4dHVyZTtcbiAgICAgICAgICAgIGNhbS50YXJnZXRUZXh0dXJlID0gcnQ7XG5cbiAgICAgICAgICAgIHN0YWdlID0gJ3dhaXQtZnJhbWUnO1xuICAgICAgICAgICAgbGV0IGtpY2tlZCA9ICdub25lJztcbiAgICAgICAgICAgIGNvbnN0IHBpeGVsczogVWludDhBcnJheSA9IGF3YWl0IG5ldyBQcm9taXNlPFVpbnQ4QXJyYXk+KChyZXNvbHZlLCByZWplY3QpID0+IHtcbiAgICAgICAgICAgICAgICBsZXQgZnJhbWVzID0gMDtcbiAgICAgICAgICAgICAgICBoYW5kbGVyID0gKCkgPT4ge1xuICAgICAgICAgICAgICAgICAgICBmcmFtZXMrKztcbiAgICAgICAgICAgICAgICAgICAgaWYgKGZyYW1lcyA8IDIpIHJldHVybjsgLy8g56ysIDEg5bin6K6pIHRhcmdldFRleHR1cmUg55Sf5pWI77yM56ysIDIg5bin5omN5piv5a6M5pW055S76Z2iXG4gICAgICAgICAgICAgICAgICAgIGNjLmRpcmVjdG9yLm9mZihjYy5EaXJlY3Rvci5FVkVOVF9BRlRFUl9EUkFXLCBoYW5kbGVyKTtcbiAgICAgICAgICAgICAgICAgICAgaGFuZGxlciA9IG51bGw7XG4gICAgICAgICAgICAgICAgICAgIHRyeSB7IHJlc29sdmUocnQucmVhZFBpeGVscygwLCAwLCBXLCBIKSBhcyBVaW50OEFycmF5KTsgfVxuICAgICAgICAgICAgICAgICAgICBjYXRjaCAoZSkgeyByZWplY3QoZSk7IH1cbiAgICAgICAgICAgICAgICB9O1xuICAgICAgICAgICAgICAgIGNjLmRpcmVjdG9yLm9uKGNjLkRpcmVjdG9yLkVWRU5UX0FGVEVSX0RSQVcsIGhhbmRsZXIpO1xuICAgICAgICAgICAgICAgIGtpY2tlZCA9IGtpY2tSZXBhaW50KGNjKTtcbiAgICAgICAgICAgICAgICBzZXRUaW1lb3V0KCgpID0+IGtpY2tSZXBhaW50KGNjKSwgMTUwKTtcbiAgICAgICAgICAgICAgICBzZXRUaW1lb3V0KCgpID0+IGtpY2tSZXBhaW50KGNjKSwgNDAwKTtcbiAgICAgICAgICAgICAgICB0aW1lciA9IHNldFRpbWVvdXQoXG4gICAgICAgICAgICAgICAgICAgICgpID0+IHJlamVjdChuZXcgRXJyb3IoYOetieW+hea4suafk+W4p+i2heaXtu+8iOinpuWPkeaWueW8jzogJHtraWNrZWR977yJYCkpLFxuICAgICAgICAgICAgICAgICAgICAzMDAwXG4gICAgICAgICAgICAgICAgKTtcbiAgICAgICAgICAgIH0pO1xuICAgICAgICAgICAgaWYgKCFwaXhlbHMgfHwgIXBpeGVscy5sZW5ndGgpIHtcbiAgICAgICAgICAgICAgICByZXR1cm4geyBvazogZmFsc2UsIHN0YWdlLCBlcnJvcjogJ3JlYWRQaXhlbHMg6L+U5Zue56m65pWw5o2uJyB9O1xuICAgICAgICAgICAgfVxuXG4gICAgICAgICAgICBzdGFnZSA9ICdlbmNvZGUnO1xuICAgICAgICAgICAgY29uc3QgZnVsbCA9IGRvY3VtZW50LmNyZWF0ZUVsZW1lbnQoJ2NhbnZhcycpO1xuICAgICAgICAgICAgZnVsbC53aWR0aCA9IFc7XG4gICAgICAgICAgICBmdWxsLmhlaWdodCA9IEg7XG4gICAgICAgICAgICBjb25zdCBjdHggPSBmdWxsLmdldENvbnRleHQoJzJkJykhO1xuICAgICAgICAgICAgY29uc3QgaW1nID0gY3R4LmNyZWF0ZUltYWdlRGF0YShXLCBIKTtcbiAgICAgICAgICAgIGNvbnN0IHJvdyA9IFcgKiA0O1xuICAgICAgICAgICAgZm9yIChsZXQgeSA9IDA7IHkgPCBIOyB5KyspIHtcbiAgICAgICAgICAgICAgICBjb25zdCBzeSA9IGZsaXBZID8gKEggLSAxIC0geSkgOiB5O1xuICAgICAgICAgICAgICAgIGltZy5kYXRhLnNldChwaXhlbHMuc3ViYXJyYXkoc3kgKiByb3csIHN5ICogcm93ICsgcm93KSwgeSAqIHJvdyk7XG4gICAgICAgICAgICB9XG4gICAgICAgICAgICBjdHgucHV0SW1hZ2VEYXRhKGltZywgMCwgMCk7XG5cbiAgICAgICAgICAgIGNvbnN0IHNjYWxlID0gTWF0aC5taW4oMSwgbWF4VyAvIFcpO1xuICAgICAgICAgICAgY29uc3Qgb3V0ID0gZG9jdW1lbnQuY3JlYXRlRWxlbWVudCgnY2FudmFzJyk7XG4gICAgICAgICAgICBvdXQud2lkdGggPSBNYXRoLm1heCgxLCBNYXRoLnJvdW5kKFcgKiBzY2FsZSkpO1xuICAgICAgICAgICAgb3V0LmhlaWdodCA9IE1hdGgubWF4KDEsIE1hdGgucm91bmQoSCAqIHNjYWxlKSk7XG4gICAgICAgICAgICBvdXQuZ2V0Q29udGV4dCgnMmQnKSEuZHJhd0ltYWdlKGZ1bGwsIDAsIDAsIG91dC53aWR0aCwgb3V0LmhlaWdodCk7XG5cbiAgICAgICAgICAgIGNvbnN0IGRhdGFVcmwgPSBvdXQudG9EYXRhVVJMKCdpbWFnZS9qcGVnJywgMC43KTtcbiAgICAgICAgICAgIGNvbnN0IGJhc2U2NCA9IGRhdGFVcmwuc2xpY2UoZGF0YVVybC5pbmRleE9mKCcsJykgKyAxKTtcbiAgICAgICAgICAgIHJldHVybiB7XG4gICAgICAgICAgICAgICAgb2s6IHRydWUsXG4gICAgICAgICAgICAgICAga2lja2VkLFxuICAgICAgICAgICAgICAgIGNhbWVyYTogY2FtLm5vZGUubmFtZSxcbiAgICAgICAgICAgICAgICBjYW52YXNXaWR0aDogVyxcbiAgICAgICAgICAgICAgICBjYW52YXNIZWlnaHQ6IEgsXG4gICAgICAgICAgICAgICAgb3V0cHV0V2lkdGg6IG91dC53aWR0aCxcbiAgICAgICAgICAgICAgICBvdXRwdXRIZWlnaHQ6IG91dC5oZWlnaHQsXG4gICAgICAgICAgICAgICAgZm9ybWF0OiAnaW1hZ2UvanBlZycsXG4gICAgICAgICAgICAgICAgYnl0ZXM6IE1hdGgucm91bmQoYmFzZTY0Lmxlbmd0aCAqIDMgLyA0KSxcbiAgICAgICAgICAgICAgICBiYXNlNjQsXG4gICAgICAgICAgICB9O1xuICAgICAgICB9IGNhdGNoIChlOiBhbnkpIHtcbiAgICAgICAgICAgIGNvbnNvbGUuZXJyb3IoJ1tjb2Nvcy1tY3BdIGNhcHR1cmVDYW52YXMgZmFpbGVkIGF0Jywgc3RhZ2UsIGUpO1xuICAgICAgICAgICAgcmV0dXJuIHsgb2s6IGZhbHNlLCBzdGFnZSwgZXJyb3I6IGU/LnN0YWNrID8/IGU/Lm1lc3NhZ2UgPz8gU3RyaW5nKGUpIH07XG4gICAgICAgIH0gZmluYWxseSB7XG4gICAgICAgICAgICBpZiAodGltZXIpIGNsZWFyVGltZW91dCh0aW1lcik7XG4gICAgICAgICAgICBpZiAoaGFuZGxlciAmJiBjYykgeyB0cnkgeyBjYy5kaXJlY3Rvci5vZmYoY2MuRGlyZWN0b3IuRVZFTlRfQUZURVJfRFJBVywgaGFuZGxlcik7IH0gY2F0Y2ggeyAvKiBpZ25vcmUgKi8gfSB9XG4gICAgICAgICAgICAvLyDlv4Xpobvov5jljp/vvIzlkKbliJnlnLrmma/ph4zor6Xnm7jmnLrkvJrkuIDnm7TmuLLmn5PliLDnurnnkIZcbiAgICAgICAgICAgIGlmIChjYW0pIHsgdHJ5IHsgY2FtLnRhcmdldFRleHR1cmUgPSBvbGRUYXJnZXQ7IH0gY2F0Y2ggeyAvKiBpZ25vcmUgKi8gfSB9XG4gICAgICAgICAgICBpZiAocnQpIHsgdHJ5IHsgcnQuZGVzdHJveSgpOyB9IGNhdGNoIHsgLyogaWdub3JlICovIH0gfVxuICAgICAgICB9XG4gICAgfSxcbn07XG4iXX0=