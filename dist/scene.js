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
    cachedEngine = null;
}
/** 场景脚本对外暴露的方法，通过 execute-scene-script 调用 */
exports.methods = {
    scriptRegistration(cid) {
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
                    nameMap.forEach((value, key) => {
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
                nameMap.forEach((value, key) => { if (key)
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
    },
};
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoic2NlbmUuanMiLCJzb3VyY2VSb290IjoiIiwic291cmNlcyI6WyIuLi9zb3VyY2Uvc2NlbmUudHMiXSwibmFtZXMiOltdLCJtYXBwaW5ncyI6Ijs7O0FBeU5BLG9CQU9DO0FBRUQsd0JBRUM7QUFwT0QsK0JBQTRCO0FBQzVCLG1DQUFxQztBQUVyQzs7Ozs7Ozs7Ozs7O0dBWUc7QUFFSCw0REFBNEQ7QUFDNUQsb0NBQW9DO0FBQ3BDLDJDQUEyQztBQUMzQyxJQUFJLENBQUM7SUFDRCxJQUFJLENBQUMsTUFBTSxDQUFDLEtBQUssRUFBRSxDQUFDO1FBQ2YsTUFBYyxDQUFDLEtBQUssR0FBRyxFQUFFLENBQUM7SUFDL0IsQ0FBQztJQUNELE1BQU0sYUFBYSxHQUFHLElBQUEsV0FBSSxFQUFDLE1BQU0sQ0FBQyxHQUFHLENBQUMsSUFBSSxFQUFFLGNBQWMsQ0FBQyxDQUFDO0lBQzVELElBQUksQ0FBQyxNQUFNLENBQUMsS0FBTSxDQUFDLFFBQVEsQ0FBQyxhQUFhLENBQUMsRUFBRSxDQUFDO1FBQ3pDLE1BQU0sQ0FBQyxLQUFNLENBQUMsSUFBSSxDQUFDLGFBQWEsQ0FBQyxDQUFDO0lBQ3RDLENBQUM7QUFDTCxDQUFDO0FBQUMsT0FBTyxDQUFDLEVBQUUsQ0FBQztJQUNULE9BQU8sQ0FBQyxJQUFJLENBQUMsOEJBQThCLEVBQUUsQ0FBQyxDQUFDLENBQUM7QUFDcEQsQ0FBQztBQUVELElBQUksWUFBWSxHQUFRLElBQUksQ0FBQztBQUM3QixNQUFNLGlCQUFpQixHQUFHLElBQUksT0FBTyxFQUFvQixDQUFDO0FBRTFELHVCQUF1QjtBQUN2QixTQUFTLFNBQVM7SUFDZCxJQUFJLFlBQVk7UUFBRSxPQUFPLFlBQVksQ0FBQztJQUN0QyxJQUFJLENBQUM7UUFDRCxZQUFZLEdBQUcsT0FBTyxDQUFDLElBQUksQ0FBQyxDQUFDO0lBQ2pDLENBQUM7SUFBQyxPQUFPLENBQUMsRUFBRSxDQUFDO1FBQ1QsSUFBSSxDQUFDO1lBQ0QsTUFBTSxjQUFjLEdBQUcsSUFBQSxXQUFJLEVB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QUFTLENBQUM7WUFDUCxJQUFJLEtBQUs7Z0JBQUUsWUFBWSxDQUFDLEtBQUssQ0FBQyxDQUFDO1lBQy9CLElBQUksT0FBTyxJQUFJLEVBQUUsRUFBRSxDQUFDO2dCQUFDLElBQUksQ0FBQztvQkFBQyxFQUFFLENBQUMsUUFBUSxDQUFDLEdBQUcsQ0FBQyxFQUFFLENBQUMsUUFBUSxDQUFDLGdCQUFnQixFQUFFLE9BQU8sQ0FBQyxDQUFDO2dCQUFDLENBQUM7Z0JBQUMsUUFBUSxZQUFZLElBQWQsQ0FBQyxDQUFDLFlBQVksQ0FBQyxDQUFDO1lBQUMsQ0FBQztZQUM3Ryx3QkFBd0I7WUFDeEIsSUFBSSxHQUFHLEVBQUUsQ0FBQztnQkFBQyxJQUFJLENBQUM7b0JBQUMsR0FBRyxDQUFDLGFBQWEsR0FBRyxTQUFTLENBQUM7Z0JBQUMsQ0FBQztnQkFBQyxRQUFRLFlBQVksSUFBZCxDQUFDLENBQUMsWUFBWSxDQUFDLENBQUM7WUFBQyxDQUFDO1lBQzFFLElBQUksRUFBRSxFQUFFLENBQUM7Z0JBQUMsSUFBSSxDQUFDO29CQUFDLEVBQUUsQ0FBQyxPQUFPLEVBQUUsQ0FBQztnQkFBQyxDQUFDO2dCQUFDLFFBQVEsWUFBWSxJQUFkLENBQUMsQ0FBQyxZQUFZLENBQUMsQ0FBQztZQUFDLENBQUM7UUFDNUQsQ0FBQztJQUNMLENBQUM7Q0FDSixDQUFDIiwic291cmNlc0NvbnRlbnQiOlsiaW1wb3J0IHsgam9pbiB9IGZyb20gJ3BhdGgnO1xuaW1wb3J0IHsgcmFuZG9tQnl0ZXMgfSBmcm9tICdjcnlwdG8nO1xuXG4vKipcbiAqIOWcuuaZr+iEmuacrO+8iHNjZW5lIHNjcmlwdO+8iVxuICpcbiAqIOWumOaWueacuuWItu+8mmNvbnRyaWJ1dGlvbnMuc2NlbmUuc2NyaXB0IOaMh+WQkeacrOaWh+S7tu+8jOWug+S4jiBhc3NldHMvIOS4i+eahOiEmuacrOWQjOi/m+eoi+i/kOihjO+8jFxuICog5Zug5q2k5Y+v5Lul5ou/5Yiw5byV5pOOIEFQSe+8iHJlcXVpcmUoJ2NjJynvvInjgIJcbiAqXG4gKiDosIPnlKjmlrnlvI/vvJpcbiAqICAgRWRpdG9yLk1lc3NhZ2UucmVxdWVzdCgnc2NlbmUnLCAnZXhlY3V0ZS1zY2VuZS1zY3JpcHQnLCB7XG4gKiAgICAgICBuYW1lOiAnPOaJqeWxleWMheWQjT4nLCBtZXRob2Q6ICc8bWV0aG9kcyDph4znmoTmlrnms5XlkI0+JywgYXJnczogWyDnuq8gSlNPTiDmlbDmja4gXSxcbiAqICAgfSlcbiAqXG4gKiDms6jmhI/vvJrot6jov5vnqIvmlbDmja7lj6rotbAgSlNPTu+8jOi/lOWbnuWAvOW/hemhu+aYr+e6ryBKU09O77yM5LiN6IO96L+U5ZueIGNjLk5vZGUg6L+Z57G75Y6f55Sf5a+56LGh44CCXG4gKi9cblxuLy8g5a6Y5pa55paH5qGj57uZ55qE5YWc5bqV77ya5oqK57yW6L6R5Zmo5a6J6KOF55uu5b2V55qEIG5vZGVfbW9kdWxlcyDliqDlhaXmqKHlnZfmkJzntKLot6/lvoTvvIzmiY3og70gcmVxdWlyZSDliLAgY2PjgIJcbi8vIDMuOC54IOWcuuaZr+i/m+eoi+mAmuW4uOW3sue7j+WGhee9ruS6hiBjYyDmqKHlnZfvvIzov5nph4zkv53nlZnlhZzlupXpgLvovpHjgIJcbi8vIOazqOaEj++8mui/meauteaYr+aooeWdl+mhtuWxguS7o+egge+8jOW/hemhu+iHquW3seWFnOS9j+W8guW4uO+8jOWQpuWImeS4gOaXpuaKm+mUmeaVtOS4quWcuuaZr+iEmuacrOmDveWKoOi9veS4jeS6huOAglxudHJ5IHtcbiAgICBpZiAoIW1vZHVsZS5wYXRocykge1xuICAgICAgICAobW9kdWxlIGFzIGFueSkucGF0aHMgPSBbXTtcbiAgICB9XG4gICAgY29uc3QgZWRpdG9yTW9kdWxlcyA9IGpvaW4oRWRpdG9yLkFwcC5wYXRoLCAnbm9kZV9tb2R1bGVzJyk7XG4gICAgaWYgKCFtb2R1bGUucGF0aHMhLmluY2x1ZGVzKGVkaXRvck1vZHVsZXMpKSB7XG4gICAgICAgIG1vZHVsZS5wYXRocyEucHVzaChlZGl0b3JNb2R1bGVzKTtcbiAgICB9XG59IGNhdGNoIChlKSB7XG4gICAgY29uc29sZS53YXJuKCdbY29jb3MtbWNwXSDlnLrmma/ohJrmnKzliJ3lp4vljJbmqKHlnZfmkJzntKLot6/lvoTlpLHotKU6JywgZSk7XG59XG5cbmxldCBjYWNoZWRFbmdpbmU6IGFueSA9IG51bGw7XG5jb25zdCBzY3JpcHRHZW5lcmF0aW9ucyA9IG5ldyBXZWFrTWFwPEZ1bmN0aW9uLCBzdHJpbmc+KCk7XG5cbi8qKiDojrflj5blvJXmk47lr7nosaHvvIzlpLHotKXml7bmipvlh7rlj6/or7vplJnor68gKi9cbmZ1bmN0aW9uIGdldEVuZ2luZSgpOiBhbnkge1xuICAgIGlmIChjYWNoZWRFbmdpbmUpIHJldHVybiBjYWNoZWRFbmdpbmU7XG4gICAgdHJ5IHtcbiAgICAgICAgY2FjaGVkRW5naW5lID0gcmVxdWlyZSgnY2MnKTtcbiAgICB9IGNhdGNoIChlKSB7XG4gICAgICAgIHRyeSB7XG4gICAgICAgICAgICBjb25zdCBlZGl0b3JNb2R1bGVzMiA9IGpvaW4oRWRpdG9yLkFwcC5wYXRoLCAnbm9kZV9tb2R1bGVzJyk7XG4gICAgICAgICAgICBpZiAoIW1vZHVsZS5wYXRocykge1xuICAgICAgICAgICAgICAgIChtb2R1bGUgYXMgYW55KS5wYXRocyA9IFtdO1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgaWYgKCFtb2R1bGUucGF0aHMhLmluY2x1ZGVzKGVkaXRvck1vZHVsZXMyKSkge1xuICAgICAgICAgICAgICAgIG1vZHVsZS5wYXRocyEucHVzaChlZGl0b3JNb2R1bGVzMik7XG4gICAgICAgICAgICB9XG4gICAgICAgICAgICBjYWNoZWRFbmdpbmUgPSByZXF1aXJlKCdjYycpO1xuICAgICAgICB9IGNhdGNoIChlMikge1xuICAgICAgICAgICAgdGhyb3cgbmV3IEVycm9yKGDlnLrmma/ohJrmnKzml6Dms5XliqDovb0gY2Mg5qih5Z2XOiAke1N0cmluZyhlMil9YCk7XG4gICAgICAgIH1cbiAgICB9XG4gICAgcmV0dXJuIGNhY2hlZEVuZ2luZTtcbn1cblxuLyoqIOaKiuW8leaTjuWvueixoei9rOaIkOe6ryBKU09OICovXG5mdW5jdGlvbiBwbGFpbih2YWx1ZTogYW55KTogYW55IHtcbiAgICBpZiAodmFsdWUgPT09IG51bGwgfHwgdmFsdWUgPT09IHVuZGVmaW5lZCkgcmV0dXJuIG51bGw7XG4gICAgaWYgKHR5cGVvZiB2YWx1ZSAhPT0gJ29iamVjdCcpIHJldHVybiB2YWx1ZTtcbiAgICBpZiAoQXJyYXkuaXNBcnJheSh2YWx1ZSkpIHJldHVybiB2YWx1ZS5tYXAocGxhaW4pO1xuICAgIGNvbnN0IHJlc3VsdDogYW55ID0ge307XG4gICAgZm9yIChjb25zdCBrZXkgb2YgT2JqZWN0LmtleXModmFsdWUpKSB7XG4gICAgICAgIHJlc3VsdFtrZXldID0gcGxhaW4odmFsdWVba2V5XSk7XG4gICAgfVxuICAgIHJldHVybiByZXN1bHQ7XG59XG5cbi8qKlxuICog5oyJIHV1aWQg6YCS5b2S5p+l5om+6IqC54K544CCXG4gKiDms6jmhI/vvJpjYy5maW5kKCkg5pS255qE5piv44CM6Lev5b6E44CN6ICM5LiN5pivIHV1aWTvvIxnZXRDaGlsZEJ5VXVpZCgpIOWPquafpeebtOaOpeWtkOiKgueCue+8jFxuICog5rex5bGC6IqC54K577yI5a2Z6IqC54K55Y+K5Lul5LiL77yJ5Lik6ICF6YO95om+5LiN5Yiw77yM5omA5Lul6L+Z6YeM6Ieq5bex6YCS5b2S44CCXG4gKi9cbmZ1bmN0aW9uIGZpbmRCeVV1aWQobm9kZTogYW55LCB1dWlkOiBzdHJpbmcpOiBhbnkge1xuICAgIGlmICghbm9kZSkgcmV0dXJuIG51bGw7XG4gICAgaWYgKG5vZGUudXVpZCA9PT0gdXVpZCkgcmV0dXJuIG5vZGU7XG4gICAgY29uc3QgY2hpbGRyZW4gPSBub2RlLmNoaWxkcmVuIHx8IFtdO1xuICAgIGZvciAoY29uc3QgY2hpbGQgb2YgY2hpbGRyZW4pIHtcbiAgICAgICAgY29uc3QgZm91bmQgPSBmaW5kQnlVdWlkKGNoaWxkLCB1dWlkKTtcbiAgICAgICAgaWYgKGZvdW5kKSByZXR1cm4gZm91bmQ7XG4gICAgfVxuICAgIHJldHVybiBudWxsO1xufVxuXG4vKipcbiAqIOWcqOaVtOS4quWcuuaZr+mHjOaMiSB1dWlkIOaJvuiKgueCueaIlue7hOS7tuWunuS+i++8iOe7hOS7tuW8leeUqOe7keWumueahOebruagh+WPr+S7peaYr+e7hOS7tuacrOi6q++8iVxuICovXG5mdW5jdGlvbiBmaW5kSW5zdGFuY2VCeVV1aWQoc2NlbmU6IGFueSwgdXVpZDogc3RyaW5nKTogYW55IHtcbiAgICBjb25zdCB3YWxrID0gKG5vZGU6IGFueSk6IGFueSA9PiB7XG4gICAgICAgIGlmICghbm9kZSkgcmV0dXJuIG51bGw7XG4gICAgICAgIGlmIChub2RlLnV1aWQgPT09IHV1aWQpIHJldHVybiBub2RlO1xuICAgICAgICBmb3IgKGNvbnN0IGNvbXAgb2Ygbm9kZS5jb21wb25lbnRzIHx8IFtdKSB7XG4gICAgICAgICAgICBpZiAoY29tcC51dWlkID09PSB1dWlkKSByZXR1cm4gY29tcDtcbiAgICAgICAgfVxuICAgICAgICBmb3IgKGNvbnN0IGNoaWxkIG9mIG5vZGUuY2hpbGRyZW4gfHwgW10pIHtcbiAgICAgICAgICAgIGNvbnN0IGhpdCA9IHdhbGsoY2hpbGQpO1xuICAgICAgICAgICAgaWYgKGhpdCkgcmV0dXJuIGhpdDtcbiAgICAgICAgfVxuICAgICAgICByZXR1cm4gbnVsbDtcbiAgICB9O1xuICAgIHJldHVybiB3YWxrKHNjZW5lKTtcbn1cblxuLyoqXG4gKiDmiorkuIDkuKrlvJXnlKjlgLzmj4/ov7DmiJDnuq8gSlNPTu+8iOi3qOi/m+eoi+WPqui1sCBKU09O77yM5LiN6IO95bim5byV5pOO5a+56LGh77yJ77yaXG4gKiDoioLngrkgLT4geyBraW5kOidub2RlJywgdXVpZCwgbmFtZSB9XG4gKiDnu4Tku7YgLT4geyBraW5kOidjb21wb25lbnQnLCB1dWlkLCBuYW1lLCB0eXBlIH3vvIh0eXBlIOaYr+exu+WQje+8jOWmgiBJdGVtQmFkZ2UgLyBTcHJpdGXvvIlcbiAqIOi1hOS6pyAtPiB7IGtpbmQ6J2Fzc2V0JywgdXVpZCwgdHlwZSB9XG4gKiDlhbbkvZkgLT4geyBraW5kOidyYXcnLCB2YWx1ZSB9IC8geyBraW5kOidhcnJheScsIGl0ZW1zIH1cbiAqIOe7keWumumqjOivge+8iG5vZGUuYmluZFByb3BlcnR5IOWbnuivu++8ieeUqOOAglxuICovXG5mdW5jdGlvbiBkZXNjcmliZVJlZihjYzogYW55LCB2YWx1ZTogYW55KTogYW55IHtcbiAgICBpZiAodmFsdWUgPT09IG51bGwgfHwgdmFsdWUgPT09IHVuZGVmaW5lZCkgcmV0dXJuIG51bGw7XG4gICAgY29uc3QgdHlwZU5hbWUgPSAob2JqOiBhbnkpOiBzdHJpbmcgPT4ge1xuICAgICAgICB0cnkgeyByZXR1cm4gY2MuanMuZ2V0Q2xhc3NOYW1lKG9iaikgfHwgJyc7IH0gY2F0Y2ggKGUpIHsgcmV0dXJuICcnOyB9XG4gICAgfTtcbiAgICB0cnkge1xuICAgICAgICBpZiAodmFsdWUgaW5zdGFuY2VvZiBjYy5Ob2RlKSByZXR1cm4geyBraW5kOiAnbm9kZScsIHV1aWQ6IHZhbHVlLnV1aWQsIG5hbWU6IHZhbHVlLm5hbWUgfTtcbiAgICAgICAgaWYgKHZhbHVlIGluc3RhbmNlb2YgY2MuQ29tcG9uZW50KSB7XG4gICAgICAgICAgICByZXR1cm4geyBraW5kOiAnY29tcG9uZW50JywgdXVpZDogdmFsdWUudXVpZCwgbmFtZTogdmFsdWUubmFtZSwgdHlwZTogdHlwZU5hbWUodmFsdWUpIH07XG4gICAgICAgIH1cbiAgICAgICAgaWYgKHZhbHVlIGluc3RhbmNlb2YgY2MuQXNzZXQpIHtcbiAgICAgICAgICAgIHJldHVybiB7IGtpbmQ6ICdhc3NldCcsIHV1aWQ6IHZhbHVlLl91dWlkIHx8IHZhbHVlLnV1aWQgfHwgJycsIHR5cGU6IHR5cGVOYW1lKHZhbHVlKSB9O1xuICAgICAgICB9XG4gICAgfSBjYXRjaCAoZSkgeyAvKiDotbDkuI3liLDnmoTlhZzlupUgKi8gfVxuICAgIGlmIChBcnJheS5pc0FycmF5KHZhbHVlKSkge1xuICAgICAgICByZXR1cm4geyBraW5kOiAnYXJyYXknLCBpdGVtczogdmFsdWUuc2xpY2UoMCwgMTApLm1hcCgoaXRlbSkgPT4gZGVzY3JpYmVSZWYoY2MsIGl0ZW0pKSB9O1xuICAgIH1cbiAgICByZXR1cm4geyBraW5kOiAncmF3JywgdmFsdWU6IHBsYWluKHZhbHVlKSB9O1xufVxuXG4vKiog5a+554Wn6LCD55So6ICF5o+Q5Lqk55qEIEpTT04g5a2X5q616K+75Y+W5byV5pOO5YC877yM6YG/5YWN5bGV5byA5ZCr5b6q546v5byV55So55qE6IqC54K55ZKM57uE5Lu244CCICovXG5mdW5jdGlvbiBtYXRjaGVzUHJvcGVydHlWYWx1ZShhY3R1YWw6IGFueSwgZXhwZWN0ZWQ6IGFueSk6IGJvb2xlYW4ge1xuICAgIGlmIChhY3R1YWwgPT09IGV4cGVjdGVkKSByZXR1cm4gdHJ1ZTtcbiAgICBpZiAoIWFjdHVhbCB8fCAhZXhwZWN0ZWQgfHwgdHlwZW9mIGFjdHVhbCAhPT0gJ29iamVjdCcgfHwgdHlwZW9mIGV4cGVjdGVkICE9PSAnb2JqZWN0JykgcmV0dXJuIGZhbHNlO1xuICAgIGlmIChBcnJheS5pc0FycmF5KGFjdHVhbCkgIT09IEFycmF5LmlzQXJyYXkoZXhwZWN0ZWQpKSByZXR1cm4gZmFsc2U7XG4gICAgaWYgKEFycmF5LmlzQXJyYXkoZXhwZWN0ZWQpICYmIGFjdHVhbC5sZW5ndGggIT09IGV4cGVjdGVkLmxlbmd0aCkgcmV0dXJuIGZhbHNlO1xuICAgIHJldHVybiBPYmplY3Qua2V5cyhleHBlY3RlZCkuZXZlcnkoKGtleSkgPT4ge1xuICAgICAgICBpZiAoa2V5ID09PSAndXVpZCcgJiYgdHlwZW9mIGV4cGVjdGVkLnV1aWQgPT09ICdzdHJpbmcnKSB7XG4gICAgICAgICAgICByZXR1cm4gKGFjdHVhbC51dWlkIHx8IGFjdHVhbC5fdXVpZCkgPT09IGV4cGVjdGVkLnV1aWQ7XG4gICAgICAgIH1cbiAgICAgICAgcmV0dXJuIGtleSBpbiBhY3R1YWwgJiYgbWF0Y2hlc1Byb3BlcnR5VmFsdWUoYWN0dWFsW2tleV0sIGV4cGVjdGVkW2tleV0pO1xuICAgIH0pO1xufVxuXG4vKipcbiAqIOaKiiBKU09OIOWAvOino+aekOaIkOW8leaTjuWvueixoe+8mlxuICogICB7IF9fdXVpZDogJ3h4eCcgfSAgICAgIC0+IOWcuuaZr+mHjOeahOiKgueCuSAvIOe7hOS7tuWunuS+i++8iOW8leeUqOe7keWumu+8iVxuICogICB7IF9fdmVjOiBbeCx5KCx6KV0gfSAgIC0+IFZlYzIgLyBWZWMzXG4gKiAgIHsgX19zaXplOiBbdyxoXSB9ICAgICAgLT4gU2l6ZVxuICogICB7IF9fY29sb3I6IFtyLGcsYixhXSB9IC0+IENvbG9yXG4gKiDlhbbkvZnljp/moLfov5Tlm57jgIJcbiAqL1xuZnVuY3Rpb24gcmVzb2x2ZVZhbHVlKGNjOiBhbnksIHNjZW5lOiBhbnksIHZhbHVlOiBhbnkpOiBhbnkge1xuICAgIGlmICghdmFsdWUgfHwgdHlwZW9mIHZhbHVlICE9PSAnb2JqZWN0JyB8fCBBcnJheS5pc0FycmF5KHZhbHVlKSkgcmV0dXJuIHZhbHVlO1xuICAgIGlmICh0eXBlb2YgdmFsdWUuX191dWlkID09PSAnc3RyaW5nJykge1xuICAgICAgICBjb25zdCB0YXJnZXQgPSBmaW5kSW5zdGFuY2VCeVV1aWQoc2NlbmUsIHZhbHVlLl9fdXVpZCk7XG4gICAgICAgIGlmICghdGFyZ2V0KSB7XG4gICAgICAgICAgICB0aHJvdyBuZXcgRXJyb3IoYF9fdXVpZCDlvJXnlKjmib7kuI3liLDnm67moIc6ICR7dmFsdWUuX191dWlkfWApO1xuICAgICAgICB9XG4gICAgICAgIHJldHVybiB0YXJnZXQ7XG4gICAgfVxuICAgIGlmIChBcnJheS5pc0FycmF5KHZhbHVlLl9fdmVjKSkge1xuICAgICAgICBjb25zdCB2ID0gdmFsdWUuX192ZWMubWFwKE51bWJlcik7XG4gICAgICAgIHJldHVybiB2Lmxlbmd0aCA9PT0gMiA/IG5ldyBjYy5WZWMyKHZbMF0sIHZbMV0pIDogbmV3IGNjLlZlYzModlswXSwgdlsxXSwgdlsyXSB8fCAwKTtcbiAgICB9XG4gICAgaWYgKEFycmF5LmlzQXJyYXkodmFsdWUuX19zaXplKSkge1xuICAgICAgICByZXR1cm4gbmV3IGNjLlNpemUoTnVtYmVyKHZhbHVlLl9fc2l6ZVswXSksIE51bWJlcih2YWx1ZS5fX3NpemVbMV0pKTtcbiAgICB9XG4gICAgaWYgKEFycmF5LmlzQXJyYXkodmFsdWUuX19jb2xvcikpIHtcbiAgICAgICAgcmV0dXJuIG5ldyBjYy5Db2xvcihOdW1iZXIodmFsdWUuX19jb2xvclswXSksIE51bWJlcih2YWx1ZS5fX2NvbG9yWzFdKSwgTnVtYmVyKHZhbHVlLl9fY29sb3JbMl0pLCBOdW1iZXIodmFsdWUuX19jb2xvclszXSkpO1xuICAgIH1cbiAgICByZXR1cm4gdmFsdWU7XG59XG5cbi8qKiDpgJLlvZLmib7nrKzkuIDkuKrmjIflrprnsbvlnovnmoTnu4Tku7bvvIjkuI3kvp3otZYgU2NlbmUg5LiK5piv5ZCm5pyJIGdldENvbXBvbmVudEluQ2hpbGRyZW7vvIkgKi9cbmZ1bmN0aW9uIGZpbmRGaXJzdENvbXBvbmVudChub2RlOiBhbnksIGNsczogYW55KTogYW55IHtcbiAgICBpZiAoIW5vZGUpIHJldHVybiBudWxsO1xuICAgIGNvbnN0IGNvbXAgPSBub2RlLmdldENvbXBvbmVudCA/IG5vZGUuZ2V0Q29tcG9uZW50KGNscykgOiBudWxsO1xuICAgIGlmIChjb21wKSByZXR1cm4gY29tcDtcbiAgICBmb3IgKGNvbnN0IGNoaWxkIG9mIG5vZGUuY2hpbGRyZW4gfHwgW10pIHtcbiAgICAgICAgY29uc3QgaGl0ID0gZmluZEZpcnN0Q29tcG9uZW50KGNoaWxkLCBjbHMpO1xuICAgICAgICBpZiAoaGl0KSByZXR1cm4gaGl0O1xuICAgIH1cbiAgICByZXR1cm4gbnVsbDtcbn1cblxuLyoqIOmAkuW9kuaUtumbhuaJgOacieaMh+Wumuexu+Wei+eahOe7hOS7tiAqL1xuZnVuY3Rpb24gY29sbGVjdENvbXBvbmVudHMobm9kZTogYW55LCBjbHM6IGFueSwgb3V0OiBhbnlbXSk6IHZvaWQge1xuICAgIGlmICghbm9kZSkgcmV0dXJuO1xuICAgIGNvbnN0IGNvbXAgPSBub2RlLmdldENvbXBvbmVudCA/IG5vZGUuZ2V0Q29tcG9uZW50KGNscykgOiBudWxsO1xuICAgIGlmIChjb21wKSBvdXQucHVzaChjb21wKTtcbiAgICBmb3IgKGNvbnN0IGNoaWxkIG9mIG5vZGUuY2hpbGRyZW4gfHwgW10pIGNvbGxlY3RDb21wb25lbnRzKGNoaWxkLCBjbHMsIG91dCk7XG59XG5cbi8qKlxuICog57yW6L6R5qih5byP5LiL5Zy65pmv5LiN5piv6L+e57ut5riy5p+T55qE77yMRVZFTlRfQUZURVJfRFJBVyDkuI3kvJroh6rlt7HmnaXvvIzpnIDopoHkuLvliqjop6blj5Hph43nu5jjgIJcbiAqIOi/lOWbnuWunumZheeUqOWIsOeahOinpuWPkeaWueW8j++8iG5vbmUg6KGo56S65Lik56eN5o6l5Y+j6YO95rKh5om+5Yiw77yJ44CCXG4gKi9cbmZ1bmN0aW9uIGtpY2tSZXBhaW50KGNjOiBhbnkpOiBzdHJpbmcge1xuICAgIHRyeSB7XG4gICAgICAgIGNvbnN0IGNjZSA9IChnbG9iYWxUaGlzIGFzIGFueSkuY2NlO1xuICAgICAgICBpZiAoY2NlICYmIGNjZS5FbmdpbmUgJiYgdHlwZW9mIGNjZS5FbmdpbmUucmVwYWludEluRWRpdE1vZGUgPT09ICdmdW5jdGlvbicpIHtcbiAgICAgICAgICAgIGNjZS5FbmdpbmUucmVwYWludEluRWRpdE1vZGUoKTtcbiAgICAgICAgICAgIHJldHVybiAncmVwYWludEluRWRpdE1vZGUnO1xuICAgICAgICB9XG4gICAgfSBjYXRjaCB7IC8qIGlnbm9yZSAqLyB9XG4gICAgdHJ5IHtcbiAgICAgICAgaWYgKGNjLmdhbWUgJiYgdHlwZW9mIGNjLmdhbWUuc3RlcCA9PT0gJ2Z1bmN0aW9uJykge1xuICAgICAgICAgICAgY2MuZ2FtZS5zdGVwKCk7XG4gICAgICAgICAgICByZXR1cm4gJ2dhbWUuc3RlcCc7XG4gICAgICAgIH1cbiAgICB9IGNhdGNoIHsgLyogaWdub3JlICovIH1cbiAgICByZXR1cm4gJ25vbmUnO1xufVxuXG5leHBvcnQgZnVuY3Rpb24gbG9hZCgpOiB2b2lkIHtcbiAgICB0cnkge1xuICAgICAgICBjb25zdCBjYyA9IGdldEVuZ2luZSgpO1xuICAgICAgICBjb25zb2xlLmxvZyhgW2NvY29zLW1jcF0g5Zy65pmv6ISa5pys5bey5Yqg6L29LCDlvJXmk47niYjmnKwgJHtjYy5FTkdJTkVfVkVSU0lPTiB8fCAndW5rbm93bid9YCk7XG4gICAgfSBjYXRjaCAoZSkge1xuICAgICAgICBjb25zb2xlLmVycm9yKCdbY29jb3MtbWNwXSDlnLrmma/ohJrmnKzliqDovb3lpLHotKU6JywgZSk7XG4gICAgfVxufVxuXG5leHBvcnQgZnVuY3Rpb24gdW5sb2FkKCk6IHZvaWQge1xuICAgIGNhY2hlZEVuZ2luZSA9IG51bGw7XG59XG5cbi8qKiDlnLrmma/ohJrmnKzlr7nlpJbmmrTpnLLnmoTmlrnms5XvvIzpgJrov4cgZXhlY3V0ZS1zY2VuZS1zY3JpcHQg6LCD55SoICovXG5leHBvcnQgY29uc3QgbWV0aG9kcyA9IHtcbiAgICBzY3JpcHRSZWdpc3RyYXRpb24oY2lkOiBzdHJpbmcpOiBzdHJpbmcgfCBudWxsIHtcbiAgICAgICAgY29uc3QgY2xzID0gZ2V0RW5naW5lKCkuanMuZ2V0Q2xhc3NCeUlkKGNpZCk7XG4gICAgICAgIGlmICh0eXBlb2YgY2xzICE9PSAnZnVuY3Rpb24nKSByZXR1cm4gbnVsbDtcbiAgICAgICAgbGV0IGdlbmVyYXRpb24gPSBzY3JpcHRHZW5lcmF0aW9ucy5nZXQoY2xzKTtcbiAgICAgICAgaWYgKCFnZW5lcmF0aW9uKSB7XG4gICAgICAgICAgICBnZW5lcmF0aW9uID0gcmFuZG9tQnl0ZXMoMTYpLnRvU3RyaW5nKCdoZXgnKTtcbiAgICAgICAgICAgIHNjcmlwdEdlbmVyYXRpb25zLnNldChjbHMsIGdlbmVyYXRpb24pO1xuICAgICAgICB9XG4gICAgICAgIHJldHVybiBnZW5lcmF0aW9uO1xuICAgIH0sXG5cbiAgICBwcmVmYWJMaW5rKG5vZGVVdWlkOiBzdHJpbmcpOiB7IGFzc2V0VXVpZDogc3RyaW5nIHwgbnVsbDsgcm9vdDogYm9vbGVhbiB9IHtcbiAgICAgICAgY29uc3Qgbm9kZSA9IGZpbmRCeVV1aWQoZ2V0RW5naW5lKCkuZGlyZWN0b3IuZ2V0U2NlbmUoKSwgbm9kZVV1aWQpO1xuICAgICAgICBpZiAoIW5vZGUpIHRocm93IG5ldyBFcnJvcihg5Zy65pmv6YeM5om+5LiN5Yiw6IqC54K5OiAke25vZGVVdWlkfWApO1xuICAgICAgICBjb25zdCBpbmZvID0gbm9kZS5fcHJlZmFiO1xuICAgICAgICByZXR1cm4geyBhc3NldFV1aWQ6IGluZm8/LmFzc2V0Py5fdXVpZCB8fCBudWxsLCByb290OiBpbmZvPy5yb290ID09PSBub2RlIH07XG4gICAgfSxcblxuICAgIC8qKlxuICAgICAqIOivu+WPluW8leaTjuS4juW9k+WJjeWcuuaZr+S/oeaBr1xuICAgICAqL1xuICAgIGVuZ2luZUluZm8oKTogYW55IHtcbiAgICAgICAgY29uc3QgY2MgPSBnZXRFbmdpbmUoKTtcbiAgICAgICAgY29uc3Qgc2NlbmUgPSBjYy5kaXJlY3Rvci5nZXRTY2VuZSgpO1xuICAgICAgICByZXR1cm4ge1xuICAgICAgICAgICAgZW5naW5lVmVyc2lvbjogY2MuRU5HSU5FX1ZFUlNJT04gfHwgKGNjLmdhbWUgJiYgY2MuZ2FtZS52ZXJzaW9uKSB8fCAnJyxcbiAgICAgICAgICAgIHNjZW5lTmFtZTogc2NlbmUgPyBzY2VuZS5uYW1lIDogbnVsbCxcbiAgICAgICAgICAgIHNjZW5lVXVpZDogc2NlbmUgPyBzY2VuZS51dWlkIDogbnVsbCxcbiAgICAgICAgICAgIGNoaWxkQ291bnQ6IHNjZW5lID8gc2NlbmUuY2hpbGRyZW4ubGVuZ3RoIDogMCxcbiAgICAgICAgfTtcbiAgICB9LFxuXG4gICAgLyoqXG4gICAgICog55So5byV5pOOIEFQSSDlnKjlvZPliY3lnLrmma/kuIvliJvlu7rkuIDkuKroioLngrlcbiAgICAgKiBAcGFyYW0gbmFtZSDoioLngrnlkI1cbiAgICAgKiBAcGFyYW0gcG9zaXRpb24geyB4LCB5LCB6IH1cbiAgICAgKi9cbiAgICBjcmVhdGVOb2RlKG5hbWU6IHN0cmluZyA9ICdNQ1BfRW5naW5lX05vZGUnLCBwb3NpdGlvbj86IHsgeD86IG51bWJlcjsgeT86IG51bWJlcjsgej86IG51bWJlciB9KTogYW55IHtcbiAgICAgICAgY29uc3QgY2MgPSBnZXRFbmdpbmUoKTtcbiAgICAgICAgY29uc3Qgc2NlbmUgPSBjYy5kaXJlY3Rvci5nZXRTY2VuZSgpO1xuICAgICAgICBpZiAoIXNjZW5lKSB7XG4gICAgICAgICAgICByZXR1cm4geyBvazogZmFsc2UsIGVycm9yOiAn5b2T5YmN5rKh5pyJ5omT5byA55qE5Zy65pmvJyB9O1xuICAgICAgICB9XG4gICAgICAgIGNvbnN0IHBvcyA9IHBvc2l0aW9uIHx8IHt9O1xuICAgICAgICBjb25zdCBub2RlID0gbmV3IGNjLk5vZGUoU3RyaW5nKG5hbWUgfHwgJ01DUF9FbmdpbmVfTm9kZScpKTtcbiAgICAgICAgbm9kZS5zZXRQb3NpdGlvbihOdW1iZXIocG9zLngpIHx8IDAsIE51bWJlcihwb3MueSkgfHwgMCwgTnVtYmVyKHBvcy56KSB8fCAwKTtcbiAgICAgICAgc2NlbmUuYWRkQ2hpbGQobm9kZSk7XG4gICAgICAgIHJldHVybiB7XG4gICAgICAgICAgICBvazogdHJ1ZSxcbiAgICAgICAgICAgIHV1aWQ6IG5vZGUudXVpZCxcbiAgICAgICAgICAgIG5hbWU6IG5vZGUubmFtZSxcbiAgICAgICAgICAgIHBvc2l0aW9uOiBwbGFpbihub2RlLnBvc2l0aW9uKSxcbiAgICAgICAgICAgIHBhcmVudDogc2NlbmUubmFtZSxcbiAgICAgICAgfTtcbiAgICB9LFxuXG4gICAgLyoqXG4gICAgICog55So5byV5pOOIEFQSSDnp7vliqjoioLngrlcbiAgICAgKiBAcGFyYW0gdXVpZCDoioLngrkgdXVpZFxuICAgICAqIEBwYXJhbSBwb3NpdGlvbiB7IHgsIHksIHogfVxuICAgICAqL1xuICAgIG1vdmVOb2RlKHV1aWQ6IHN0cmluZywgcG9zaXRpb24/OiB7IHg/OiBudW1iZXI7IHk/OiBudW1iZXI7IHo/OiBudW1iZXIgfSk6IGFueSB7XG4gICAgICAgIGNvbnN0IGNjID0gZ2V0RW5naW5lKCk7XG4gICAgICAgIGNvbnN0IHNjZW5lID0gY2MuZGlyZWN0b3IuZ2V0U2NlbmUoKTtcbiAgICAgICAgaWYgKCFzY2VuZSkge1xuICAgICAgICAgICAgcmV0dXJuIHsgb2s6IGZhbHNlLCBlcnJvcjogJ+W9k+WJjeayoeacieaJk+W8gOeahOWcuuaZrycgfTtcbiAgICAgICAgfVxuICAgICAgICBjb25zdCB0YXJnZXQgPSBmaW5kQnlVdWlkKHNjZW5lLCB1dWlkKTtcbiAgICAgICAgaWYgKCF0YXJnZXQpIHtcbiAgICAgICAgICAgIHJldHVybiB7IG9rOiBmYWxzZSwgZXJyb3I6IGDmib7kuI3liLDoioLngrk6ICR7dXVpZH1gIH07XG4gICAgICAgIH1cbiAgICAgICAgY29uc3QgcG9zID0gcG9zaXRpb24gfHwge307XG4gICAgICAgIHRhcmdldC5zZXRQb3NpdGlvbihOdW1iZXIocG9zLngpIHx8IDAsIE51bWJlcihwb3MueSkgfHwgMCwgTnVtYmVyKHBvcy56KSB8fCAwKTtcbiAgICAgICAgcmV0dXJuIHtcbiAgICAgICAgICAgIG9rOiB0cnVlLFxuICAgICAgICAgICAgdXVpZDogdGFyZ2V0LnV1aWQsXG4gICAgICAgICAgICBuYW1lOiB0YXJnZXQubmFtZSxcbiAgICAgICAgICAgIHBvc2l0aW9uOiBwbGFpbih0YXJnZXQucG9zaXRpb24pLFxuICAgICAgICB9O1xuICAgIH0sXG5cbiAgICAvKipcbiAgICAgKiDliJflh7rlvZPliY3lnLrmma/nmoToioLngrnvvIjlvJXmk47kvqfop4bop5LvvIlcbiAgICAgKi9cbiAgICBsaXN0Tm9kZXMoKTogYW55IHtcbiAgICAgICAgY29uc3QgY2MgPSBnZXRFbmdpbmUoKTtcbiAgICAgICAgY29uc3Qgc2NlbmUgPSBjYy5kaXJlY3Rvci5nZXRTY2VuZSgpO1xuICAgICAgICBpZiAoIXNjZW5lKSB7XG4gICAgICAgICAgICByZXR1cm4geyBvazogZmFsc2UsIGVycm9yOiAn5b2T5YmN5rKh5pyJ5omT5byA55qE5Zy65pmvJyB9O1xuICAgICAgICB9XG4gICAgICAgIGNvbnN0IHdhbGsgPSAobm9kZTogYW55LCBkZXB0aDogbnVtYmVyKTogYW55W10gPT4ge1xuICAgICAgICAgICAgY29uc3QgaXRlbSA9IHtcbiAgICAgICAgICAgICAgICB1dWlkOiBub2RlLnV1aWQsXG4gICAgICAgICAgICAgICAgbmFtZTogbm9kZS5uYW1lLFxuICAgICAgICAgICAgICAgIGRlcHRoLFxuICAgICAgICAgICAgICAgIGFjdGl2ZTogbm9kZS5hY3RpdmUsXG4gICAgICAgICAgICAgICAgY29tcG9uZW50czogKG5vZGUuY29tcG9uZW50cyB8fCBbXSkubWFwKChjb21wOiBhbnkpID0+IGNvbXAubmFtZSB8fCBjb21wLmNvbnN0cnVjdG9yPy5uYW1lIHx8ICc/JyksXG4gICAgICAgICAgICAgICAgY2hpbGRyZW46IFtdIGFzIGFueVtdLFxuICAgICAgICAgICAgfTtcbiAgICAgICAgICAgIGZvciAoY29uc3QgY2hpbGQgb2Ygbm9kZS5jaGlsZHJlbikge1xuICAgICAgICAgICAgICAgIGl0ZW0uY2hpbGRyZW4ucHVzaCguLi53YWxrKGNoaWxkLCBkZXB0aCArIDEpKTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIHJldHVybiBbaXRlbV07XG4gICAgICAgIH07XG4gICAgICAgIGNvbnN0IG5vZGVzID0gc2NlbmUuY2hpbGRyZW4ucmVkdWNlKChhY2M6IGFueVtdLCBjaGlsZDogYW55KSA9PiBhY2MuY29uY2F0KHdhbGsoY2hpbGQsIDApKSwgW10pO1xuICAgICAgICByZXR1cm4geyBvazogdHJ1ZSwgc2NlbmU6IHNjZW5lLm5hbWUsIGNvdW50OiBub2Rlcy5sZW5ndGgsIG5vZGVzIH07XG4gICAgfSxcblxuICAgIC8qKlxuICAgICAqIOeUqOW8leaTjiBBUEkg57uZ6IqC54K55oyC57uE5Lu244CCXG4gICAgICpcbiAgICAgKiDnvJbovpHlmajmtojmga/pgJrpgZPnmoQgY3JlYXRlLWNvbXBvbmVudCDlr7nlhoXnva7nu4Tku7bvvIhjYy5TcHJpdGXvvInmnInmlYjvvIxcbiAgICAgKiDkvYbmjILnlKjmiLfoh6rlrprkuYnohJrmnKznu4Tku7bml7bml6DmlYjigJTigJToh6rlrprkuYnohJrmnKznmoQgY2NjbGFzcyDpnIDopoHlnKjlnLrmma/ov5vnqIvph4xcbiAgICAgKiDlt7Lnu4/ms6jlhozvvIzmiYDku6Xov5nmnaHot6/opoHotbDlvJXmk47jgIJcbiAgICAgKlxuICAgICAqIEBwYXJhbSBub2RlVXVpZCDoioLngrkgdXVpZFxuICAgICAqIEBwYXJhbSBjb21wb25lbnQg57uE5Lu257G75ZCN5oiWIGNpZFxuICAgICAqL1xuICAgIGFkZENvbXBvbmVudFRvTm9kZShub2RlVXVpZDogc3RyaW5nLCBjb21wb25lbnQ6IHN0cmluZyk6IGFueSB7XG4gICAgICAgIGNvbnN0IGNjID0gZ2V0RW5naW5lKCk7XG4gICAgICAgIGNvbnN0IHNjZW5lID0gY2MuZGlyZWN0b3IuZ2V0U2NlbmUoKTtcbiAgICAgICAgaWYgKCFzY2VuZSkge1xuICAgICAgICAgICAgcmV0dXJuIHsgb2s6IGZhbHNlLCBlcnJvcjogJ+W9k+WJjeayoeacieaJk+W8gOeahOWcuuaZrycgfTtcbiAgICAgICAgfVxuICAgICAgICBjb25zdCB0YXJnZXQgPSBmaW5kQnlVdWlkKHNjZW5lLCBub2RlVXVpZCk7XG4gICAgICAgIGlmICghdGFyZ2V0KSB7XG4gICAgICAgICAgICByZXR1cm4geyBvazogZmFsc2UsIGVycm9yOiBg5om+5LiN5Yiw6IqC54K5OiAke25vZGVVdWlkfWAgfTtcbiAgICAgICAgfVxuXG4gICAgICAgIC8vIOWFiOaMieexu+WQjeafpe+8jOWGjeaMiSBjaWQg5p+l77yIX2lkVG9DbGFzcyDooajvvIlcbiAgICAgICAgbGV0IGNsczogYW55ID0gbnVsbDtcbiAgICAgICAgdHJ5IHtcbiAgICAgICAgICAgIGNscyA9IGNjLmpzLmdldENsYXNzQnlOYW1lKGNvbXBvbmVudCk7XG4gICAgICAgIH0gY2F0Y2ggKGUpIHtcbiAgICAgICAgICAgIGNscyA9IG51bGw7XG4gICAgICAgIH1cbiAgICAgICAgaWYgKCFjbHMpIHtcbiAgICAgICAgICAgIHRyeSB7XG4gICAgICAgICAgICAgICAgY2xzID0gY2MuanMuZ2V0Q2xhc3NCeUlkKGNvbXBvbmVudCk7XG4gICAgICAgICAgICB9IGNhdGNoIChlKSB7XG4gICAgICAgICAgICAgICAgY2xzID0gbnVsbDtcbiAgICAgICAgICAgIH1cbiAgICAgICAgfVxuICAgICAgICBpZiAoIWNscykge1xuICAgICAgICAgICAgLy8g5YWc5bqV77ya5Zyo5bey5rOo5YaM57G75ZCN6KGo6YeM5om+77yI5b+955Wl5aSn5bCP5YaZ77yJXG4gICAgICAgICAgICB0cnkge1xuICAgICAgICAgICAgICAgIGNvbnN0IG5hbWVNYXAgPSBjYy5qcy5fbmFtZVRvQ2xhc3M7XG4gICAgICAgICAgICAgICAgaWYgKG5hbWVNYXAgJiYgdHlwZW9mIG5hbWVNYXAuZm9yRWFjaCA9PT0gJ2Z1bmN0aW9uJykge1xuICAgICAgICAgICAgICAgICAgICBsZXQgZm91bmQ6IGFueSA9IG51bGw7XG4gICAgICAgICAgICAgICAgICAgIG5hbWVNYXAuZm9yRWFjaCgodmFsdWU6IGFueSwga2V5OiBzdHJpbmcpID0+IHtcbiAgICAgICAgICAgICAgICAgICAgICAgIGlmICghZm91bmQgJiYga2V5ICYmIGtleS50b0xvd2VyQ2FzZSgpID09PSBTdHJpbmcoY29tcG9uZW50KS50b0xvd2VyQ2FzZSgpKSB7XG4gICAgICAgICAgICAgICAgICAgICAgICAgICAgZm91bmQgPSB2YWx1ZTtcbiAgICAgICAgICAgICAgICAgICAgICAgIH1cbiAgICAgICAgICAgICAgICAgICAgfSk7XG4gICAgICAgICAgICAgICAgICAgIGNscyA9IGZvdW5kO1xuICAgICAgICAgICAgICAgIH1cbiAgICAgICAgICAgIH0gY2F0Y2ggKGUpIHtcbiAgICAgICAgICAgICAgICBjbHMgPSBudWxsO1xuICAgICAgICAgICAgfVxuICAgICAgICB9XG5cbiAgICAgICAgaWYgKCFjbHMpIHtcbiAgICAgICAgICAgIC8vIOiviuaWre+8muaKiuW3suazqOWGjOeahOeUqOaIt+exu+WQjeWIl+WHuuadpVxuICAgICAgICAgICAgbGV0IHJlZ2lzdGVyZWQ6IHN0cmluZ1tdID0gW107XG4gICAgICAgICAgICB0cnkge1xuICAgICAgICAgICAgICAgIGNvbnN0IG5hbWVNYXAgPSBjYy5qcy5fbmFtZVRvQ2xhc3M7XG4gICAgICAgICAgICAgICAgaWYgKG5hbWVNYXAgJiYgdHlwZW9mIG5hbWVNYXAuZm9yRWFjaCA9PT0gJ2Z1bmN0aW9uJykge1xuICAgICAgICAgICAgICAgICAgICBuYW1lTWFwLmZvckVhY2goKHZhbHVlOiBhbnksIGtleTogc3RyaW5nKSA9PiB7XG4gICAgICAgICAgICAgICAgICAgICAgICBpZiAoa2V5ICYmICFrZXkuc3RhcnRzV2l0aCgnY2MuJykgJiYga2V5LmluZGV4T2YoJy4nKSA8IDApIHJlZ2lzdGVyZWQucHVzaChrZXkpO1xuICAgICAgICAgICAgICAgICAgICB9KTtcbiAgICAgICAgICAgICAgICB9XG4gICAgICAgICAgICB9IGNhdGNoIChlKSB7XG4gICAgICAgICAgICAgICAgcmVnaXN0ZXJlZCA9IFtdO1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgcmV0dXJuIHtcbiAgICAgICAgICAgICAgICBvazogZmFsc2UsXG4gICAgICAgICAgICAgICAgZXJyb3I6IGDlvJXmk47ph4zmib7kuI3liLDnu4Tku7bnsbvjgIwke2NvbXBvbmVudH3jgI3vvIjlj6/og73ohJrmnKzmqKHlnZfov5jmsqHlnKjlnLrmma/ov5vnqIvph4zliqDovb3vvIlgLFxuICAgICAgICAgICAgICAgIHJlZ2lzdGVyZWRVc2VyQ2xhc3NlczogcmVnaXN0ZXJlZC5zbGljZSgwLCA1MCksXG4gICAgICAgICAgICB9O1xuICAgICAgICB9XG5cbiAgICAgICAgdHJ5IHtcbiAgICAgICAgICAgIGNvbnN0IGNvbXAgPSB0YXJnZXQuYWRkQ29tcG9uZW50KGNscyk7XG4gICAgICAgICAgICByZXR1cm4ge1xuICAgICAgICAgICAgICAgIG9rOiB0cnVlLFxuICAgICAgICAgICAgICAgIG5vZGU6IHRhcmdldC51dWlkLFxuICAgICAgICAgICAgICAgIGNvbXBvbmVudDogY29tcCA/IChjb21wLm5hbWUgfHwgY29tcC5jb25zdHJ1Y3Rvcj8ubmFtZSkgOiBjb21wb25lbnQsXG4gICAgICAgICAgICAgICAgY29tcG9uZW50VXVpZDogY29tcCA/IGNvbXAudXVpZCA6ICcnLFxuICAgICAgICAgICAgICAgIGNsYXNzTmFtZTogY29tcCAmJiBjb21wLmNvbnN0cnVjdG9yID8gY29tcC5jb25zdHJ1Y3Rvci5uYW1lIDogY29tcG9uZW50LFxuICAgICAgICAgICAgfTtcbiAgICAgICAgfSBjYXRjaCAoZTogYW55KSB7XG4gICAgICAgICAgICByZXR1cm4geyBvazogZmFsc2UsIGVycm9yOiBgYWRkQ29tcG9uZW50IOWksei0pTogJHtlICYmIGUubWVzc2FnZSA/IGUubWVzc2FnZSA6IFN0cmluZyhlKX1gIH07XG4gICAgICAgIH1cbiAgICB9LFxuXG4gICAgLyoqXG4gICAgICog55So5byV5pOOIEFQSSDnu5noioLngrnmiJbnu4Tku7borr7nva7lsZ7mgKfvvIjnvJbovpHlmajmtojmga/pgJrpgZPmkJ7kuI3lrprnmoTlnLrmma/nlKjlroPlhZzlupXvvIxcbiAgICAgKiDmr5TlpoLnu5noh6rlrprkuYnohJrmnKznu4Tku7bnu5HlrpogQHByb3BlcnR5IOW8leeUqO+8ieOAglxuICAgICAqIEBwYXJhbSBub2RlVXVpZCDoioLngrkgdXVpZFxuICAgICAqIEBwYXJhbSBjb21wb25lbnQg57uE5Lu257G75ZCN5oiWIGNpZO+8m+epuuWtl+espuS4suihqOekuuiuvue9ruiKgueCueacrOi6q+eahOWxnuaAp1xuICAgICAqIEBwYXJhbSBwcm9wIOWxnuaAp+WQjVxuICAgICAqIEBwYXJhbSB2YWx1ZSDnuq8gSlNPTiDlgLzvvIzmlK/mjIEgX191dWlkIC8gX192ZWMgLyBfX3NpemUgLyBfX2NvbG9yIOeJueauiuW9ouW8j1xuICAgICAqL1xuICAgIHNldE5vZGVQcm9wZXJ0eShub2RlVXVpZDogc3RyaW5nLCBjb21wb25lbnQ6IHN0cmluZywgcHJvcDogc3RyaW5nLCB2YWx1ZTogYW55KTogYW55IHtcbiAgICAgICAgY29uc3QgY2MgPSBnZXRFbmdpbmUoKTtcbiAgICAgICAgY29uc3Qgc2NlbmUgPSBjYy5kaXJlY3Rvci5nZXRTY2VuZSgpO1xuICAgICAgICBpZiAoIXNjZW5lKSB7XG4gICAgICAgICAgICByZXR1cm4geyBvazogZmFsc2UsIGVycm9yOiAn5b2T5YmN5rKh5pyJ5omT5byA55qE5Zy65pmvJyB9O1xuICAgICAgICB9XG4gICAgICAgIGNvbnN0IG5vZGUgPSBmaW5kQnlVdWlkKHNjZW5lLCBub2RlVXVpZCk7XG4gICAgICAgIGlmICghbm9kZSkge1xuICAgICAgICAgICAgcmV0dXJuIHsgb2s6IGZhbHNlLCBlcnJvcjogYOaJvuS4jeWIsOiKgueCuTogJHtub2RlVXVpZH1gIH07XG4gICAgICAgIH1cblxuICAgICAgICBsZXQgaG9zdDogYW55ID0gbm9kZTtcbiAgICAgICAgbGV0IGhvc3ROYW1lID0gJ25vZGUnO1xuICAgICAgICBjb25zdCBjb21wTmFtZSA9IFN0cmluZyhjb21wb25lbnQgfHwgJycpLnRyaW0oKTtcbiAgICAgICAgaWYgKGNvbXBOYW1lICYmIGNvbXBOYW1lICE9PSAnbm9kZScpIHtcbiAgICAgICAgICAgIGxldCBjbHM6IGFueSA9IG51bGw7XG4gICAgICAgICAgICB0cnkgeyBjbHMgPSBjYy5qcy5nZXRDbGFzc0J5TmFtZShjb21wTmFtZSk7IH0gY2F0Y2ggKGUpIHsgY2xzID0gbnVsbDsgfVxuICAgICAgICAgICAgaWYgKCFjbHMpIHtcbiAgICAgICAgICAgICAgICB0cnkgeyBjbHMgPSBjYy5qcy5nZXRDbGFzc0J5SWQoY29tcE5hbWUpOyB9IGNhdGNoIChlKSB7IGNscyA9IG51bGw7IH1cbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIGlmICghY2xzKSB7XG4gICAgICAgICAgICAgICAgcmV0dXJuIHtcbiAgICAgICAgICAgICAgICAgICAgb2s6IGZhbHNlLFxuICAgICAgICAgICAgICAgICAgICBlcnJvcjogYOW8leaTjumHjOaJvuS4jeWIsOe7hOS7tuexu+OAjCR7Y29tcE5hbWV944CNYCxcbiAgICAgICAgICAgICAgICAgICAgbm9kZUNvbXBvbmVudHM6IChub2RlLmNvbXBvbmVudHMgfHwgW10pLm1hcCgoYzogYW55KSA9PiBjLm5hbWUgfHwgJz8nKSxcbiAgICAgICAgICAgICAgICB9O1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgaG9zdCA9IG5vZGUuZ2V0Q29tcG9uZW50KGNscyk7XG4gICAgICAgICAgICBpZiAoIWhvc3QpIHtcbiAgICAgICAgICAgICAgICByZXR1cm4ge1xuICAgICAgICAgICAgICAgICAgICBvazogZmFsc2UsXG4gICAgICAgICAgICAgICAgICAgIGVycm9yOiBg6IqC54K5ICR7bm9kZS5uYW1lfSDkuIrmsqHmnInnu4Tku7bjgIwke2NvbXBOYW1lfeOAjWAsXG4gICAgICAgICAgICAgICAgICAgIG5vZGVDb21wb25lbnRzOiAobm9kZS5jb21wb25lbnRzIHx8IFtdKS5tYXAoKGM6IGFueSkgPT4gYy5uYW1lIHx8ICc/JyksXG4gICAgICAgICAgICAgICAgfTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIGhvc3ROYW1lID0gY29tcE5hbWU7XG4gICAgICAgIH1cblxuICAgICAgICB0cnkge1xuICAgICAgICAgICAgY29uc3QgcmVzb2x2ZWQgPSByZXNvbHZlVmFsdWUoY2MsIHNjZW5lLCB2YWx1ZSk7XG4gICAgICAgICAgICBpZiAoaG9zdCA9PT0gbm9kZSAmJiBwcm9wID09PSAncG9zaXRpb24nKSB7XG4gICAgICAgICAgICAgICAgbm9kZS5zZXRQb3NpdGlvbihcbiAgICAgICAgICAgICAgICAgICAgTnVtYmVyKHJlc29sdmVkPy54KSB8fCAwLFxuICAgICAgICAgICAgICAgICAgICBOdW1iZXIocmVzb2x2ZWQ/LnkpIHx8IDAsXG4gICAgICAgICAgICAgICAgICAgIE51bWJlcihyZXNvbHZlZD8ueikgfHwgMFxuICAgICAgICAgICAgICAgICk7XG4gICAgICAgICAgICB9IGVsc2Uge1xuICAgICAgICAgICAgICAgIGhvc3RbcHJvcF0gPSByZXNvbHZlZDtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIHJldHVybiB7XG4gICAgICAgICAgICAgICAgb2s6IHRydWUsXG4gICAgICAgICAgICAgICAgbm9kZTogbm9kZS51dWlkLFxuICAgICAgICAgICAgICAgIG5vZGVOYW1lOiBub2RlLm5hbWUsXG4gICAgICAgICAgICAgICAgdGFyZ2V0OiBob3N0TmFtZSxcbiAgICAgICAgICAgICAgICBwcm9wLFxuICAgICAgICAgICAgICAgIGFwcGxpZWQ6IHBsYWluKGhvc3QgPT09IG5vZGUgJiYgcHJvcCA9PT0gJ3Bvc2l0aW9uJyA/IG5vZGUucG9zaXRpb24gOiBob3N0W3Byb3BdKSxcbiAgICAgICAgICAgIH07XG4gICAgICAgIH0gY2F0Y2ggKGU6IGFueSkge1xuICAgICAgICAgICAgcmV0dXJuIHsgb2s6IGZhbHNlLCBlcnJvcjogYOiuvue9ruWxnuaAp+Wksei0pTogJHtlICYmIGUubWVzc2FnZSA/IGUubWVzc2FnZSA6IFN0cmluZyhlKX1gIH07XG4gICAgICAgIH1cbiAgICB9LFxuXG4gICAgLyoqXG4gICAgICog5Zue6K+757uE5Lu25b2T5YmN55qE5bGe5oCn5YC877yIbm9kZS5iaW5kUHJvcGVydHkg57uR5a6a5ZCO55qE6aqM6K+B6YCa6YGT77yJ44CCXG4gICAgICog5byV55So5YC86L+U5ZueIHsga2luZDonbm9kZSd8J2NvbXBvbmVudCd8J2Fzc2V0JywgdXVpZCwgLi4uIH3vvIzmma7pgJrlgLzov5Tlm54geyBraW5kOidyYXcnLCB2YWx1ZSB944CCXG4gICAgICogQHBhcmFtIG5vZGVVdWlkIOiKgueCuSB1dWlkXG4gICAgICogQHBhcmFtIGNvbXBvbmVudCDnu4Tku7bntKLlvJXvvIjlrZfnrKbkuLLmlbDlrZfvvIkvIOexu+WQjSAvIOe7hOS7tiB1dWlk77ybJ25vZGUnIOaIluepuuihqOekuuiKgueCueacrOi6q1xuICAgICAqIEBwYXJhbSBwcm9wIOWxnuaAp+WQjVxuICAgICAqL1xuICAgIHJlYWRDb21wb25lbnRQcm9wZXJ0eShub2RlVXVpZDogc3RyaW5nLCBjb21wb25lbnQ6IHN0cmluZywgcHJvcDogc3RyaW5nLCBleHBlY3RlZD86IGFueSk6IGFueSB7XG4gICAgICAgIGNvbnN0IGNjID0gZ2V0RW5naW5lKCk7XG4gICAgICAgIGNvbnN0IHNjZW5lID0gY2MuZGlyZWN0b3IuZ2V0U2NlbmUoKTtcbiAgICAgICAgaWYgKCFzY2VuZSkge1xuICAgICAgICAgICAgcmV0dXJuIHsgb2s6IGZhbHNlLCBlcnJvcjogJ+W9k+WJjeayoeacieaJk+W8gOeahOWcuuaZrycgfTtcbiAgICAgICAgfVxuICAgICAgICBjb25zdCBub2RlID0gZmluZEJ5VXVpZChzY2VuZSwgbm9kZVV1aWQpO1xuICAgICAgICBpZiAoIW5vZGUpIHtcbiAgICAgICAgICAgIHJldHVybiB7IG9rOiBmYWxzZSwgZXJyb3I6IGDmib7kuI3liLDoioLngrk6ICR7bm9kZVV1aWR9YCB9O1xuICAgICAgICB9XG5cbiAgICAgICAgbGV0IGhvc3Q6IGFueSA9IG5vZGU7XG4gICAgICAgIGNvbnN0IGNvbXBTcGVjID0gU3RyaW5nKGNvbXBvbmVudCB8fCAnJykudHJpbSgpO1xuICAgICAgICBpZiAoY29tcFNwZWMgJiYgY29tcFNwZWMgIT09ICdub2RlJykge1xuICAgICAgICAgICAgaWYgKC9eXFxkKyQvLnRlc3QoY29tcFNwZWMpKSB7XG4gICAgICAgICAgICAgICAgaG9zdCA9IChub2RlLmNvbXBvbmVudHMgfHwgW10pW051bWJlcihjb21wU3BlYyldIHx8IG51bGw7XG4gICAgICAgICAgICB9IGVsc2Uge1xuICAgICAgICAgICAgICAgIGhvc3QgPSAobm9kZS5jb21wb25lbnRzIHx8IFtdKS5maW5kKChjb21wOiBhbnkpID0+IHtcbiAgICAgICAgICAgICAgICAgICAgaWYgKCFjb21wKSByZXR1cm4gZmFsc2U7XG4gICAgICAgICAgICAgICAgICAgIGlmIChjb21wLnV1aWQgPT09IGNvbXBTcGVjKSByZXR1cm4gdHJ1ZTtcbiAgICAgICAgICAgICAgICAgICAgbGV0IGNsc05hbWUgPSAnJztcbiAgICAgICAgICAgICAgICAgICAgbGV0IGN0b3JOYW1lID0gJyc7XG4gICAgICAgICAgICAgICAgICAgIHRyeSB7IGNsc05hbWUgPSBjYy5qcy5nZXRDbGFzc05hbWUoY29tcCkgfHwgJyc7IH0gY2F0Y2ggKGUpIHsgY2xzTmFtZSA9ICcnOyB9XG4gICAgICAgICAgICAgICAgICAgIGlmIChjb21wLmNvbnN0cnVjdG9yKSBjdG9yTmFtZSA9IGNvbXAuY29uc3RydWN0b3IubmFtZSB8fCAnJztcbiAgICAgICAgICAgICAgICAgICAgY29uc3QgYmFyZSA9IGNvbXBTcGVjLnN0YXJ0c1dpdGgoJ2NjLicpID8gY29tcFNwZWMuc2xpY2UoMykgOiBjb21wU3BlYztcbiAgICAgICAgICAgICAgICAgICAgcmV0dXJuIGNsc05hbWUgPT09IGNvbXBTcGVjIHx8IGN0b3JOYW1lID09PSBjb21wU3BlYyB8fFxuICAgICAgICAgICAgICAgICAgICAgICAgY2xzTmFtZSA9PT0gYmFyZSB8fCBjdG9yTmFtZSA9PT0gYmFyZTtcbiAgICAgICAgICAgICAgICB9KSB8fCBudWxsO1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgaWYgKCFob3N0KSB7XG4gICAgICAgICAgICAgICAgY29uc3QgbmFtZXMgPSAobm9kZS5jb21wb25lbnRzIHx8IFtdKS5tYXAoKGNvbXA6IGFueSkgPT4ge1xuICAgICAgICAgICAgICAgICAgICB0cnkgeyByZXR1cm4gY2MuanMuZ2V0Q2xhc3NOYW1lKGNvbXApIHx8IGNvbXAubmFtZSB8fCAnPyc7IH0gY2F0Y2ggKGUpIHsgcmV0dXJuIGNvbXA/Lm5hbWUgfHwgJz8nOyB9XG4gICAgICAgICAgICAgICAgfSk7XG4gICAgICAgICAgICAgICAgcmV0dXJuIHsgb2s6IGZhbHNlLCBlcnJvcjogYOiKgueCuSAke25vZGUubmFtZX0g5LiK5om+5LiN5Yiw57uE5Lu244CMJHtjb21wU3BlY33jgI1gLCBub2RlQ29tcG9uZW50czogbmFtZXMgfTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgfVxuXG4gICAgICAgIGxldCB2YWx1ZTogYW55O1xuICAgICAgICB0cnkge1xuICAgICAgICAgICAgdmFsdWUgPSBob3N0O1xuICAgICAgICAgICAgY29uc3Qga2V5cyA9IHByb3Auc3BsaXQoJy4nKTtcbiAgICAgICAgICAgIC8vIEluc3BlY3RvciDnmoToioLngrkgcm90YXRpb24g5a2X5q615a+55bqU6KeS5bqm77yb5byV5pOOIG5vZGUucm90YXRpb24g6Ieq6Lqr5piv5Zub5YWD5pWw44CCXG4gICAgICAgICAgICBpZiAoZXhwZWN0ZWQgIT09IHVuZGVmaW5lZCAmJiBob3N0ID09PSBub2RlICYmIGtleXNbMF0gPT09ICdyb3RhdGlvbicpIGtleXNbMF0gPSAnZXVsZXJBbmdsZXMnO1xuICAgICAgICAgICAgZm9yIChjb25zdCBrZXkgb2Yga2V5cykge1xuICAgICAgICAgICAgICAgIGlmICh2YWx1ZSA9PSBudWxsIHx8ICEoa2V5IGluIE9iamVjdCh2YWx1ZSkpKSB7XG4gICAgICAgICAgICAgICAgICAgIHJldHVybiB7IG9rOiBmYWxzZSwgZXJyb3I6IGDlsZ7mgKfkuI3lrZjlnKjvvJoke3Byb3B9YCB9O1xuICAgICAgICAgICAgICAgIH1cbiAgICAgICAgICAgICAgICB2YWx1ZSA9IHZhbHVlW2tleV07XG4gICAgICAgICAgICB9XG4gICAgICAgICAgICBpZiAoZXhwZWN0ZWQgIT09IHVuZGVmaW5lZCkgcmV0dXJuIHsgb2s6IHRydWUsIG1hdGNoZXM6IG1hdGNoZXNQcm9wZXJ0eVZhbHVlKHZhbHVlLCBleHBlY3RlZCkgfTtcbiAgICAgICAgfSBjYXRjaCAoZTogYW55KSB7XG4gICAgICAgICAgICByZXR1cm4geyBvazogZmFsc2UsIGVycm9yOiBg6K+75Y+W5bGe5oCnICR7cHJvcH0g5aSx6LSlOiAke2U/Lm1lc3NhZ2UgPz8gU3RyaW5nKGUpfWAgfTtcbiAgICAgICAgfVxuICAgICAgICByZXR1cm4ge1xuICAgICAgICAgICAgb2s6IHRydWUsXG4gICAgICAgICAgICBub2RlOiBub2RlLnV1aWQsXG4gICAgICAgICAgICBub2RlTmFtZTogbm9kZS5uYW1lLFxuICAgICAgICAgICAgcHJvcCxcbiAgICAgICAgICAgIHJlZjogZGVzY3JpYmVSZWYoY2MsIHZhbHVlKSxcbiAgICAgICAgfTtcbiAgICB9LFxuXG4gICAgLyoqXG4gICAgICog5YiX5Ye65byV5pOO5L6n5bey5rOo5YaM55qE57G75ZCN77yI6K+K5pat55So77yJXG4gICAgICovXG4gICAgbGlzdFJlZ2lzdGVyZWRDbGFzc2VzKCk6IGFueSB7XG4gICAgICAgIGNvbnN0IGNjID0gZ2V0RW5naW5lKCk7XG4gICAgICAgIGNvbnN0IG5hbWVzOiBzdHJpbmdbXSA9IFtdO1xuICAgICAgICB0cnkge1xuICAgICAgICAgICAgY29uc3QgbmFtZU1hcCA9IGNjLmpzLl9uYW1lVG9DbGFzcztcbiAgICAgICAgICAgIGlmIChuYW1lTWFwICYmIHR5cGVvZiBuYW1lTWFwLmZvckVhY2ggPT09ICdmdW5jdGlvbicpIHtcbiAgICAgICAgICAgICAgICBuYW1lTWFwLmZvckVhY2goKHZhbHVlOiBhbnksIGtleTogc3RyaW5nKSA9PiB7IGlmIChrZXkpIG5hbWVzLnB1c2goa2V5KTsgfSk7XG4gICAgICAgICAgICB9XG4gICAgICAgIH0gY2F0Y2ggKGUpIHtcbiAgICAgICAgICAgIHJldHVybiB7IG9rOiBmYWxzZSwgZXJyb3I6IFN0cmluZyhlKSB9O1xuICAgICAgICB9XG4gICAgICAgIGNvbnN0IHVzZXJDbGFzc2VzID0gbmFtZXMuZmlsdGVyKChuKSA9PiAhbi5zdGFydHNXaXRoKCdjYy4nKSAmJiBuLmluZGV4T2YoJy4nKSA8IDApO1xuICAgICAgICByZXR1cm4geyBvazogdHJ1ZSwgdG90YWw6IG5hbWVzLmxlbmd0aCwgdXNlckNsYXNzZXMsIHNhbXBsZTogbmFtZXMuc2xpY2UoMCwgNDApIH07XG4gICAgfSxcblxuICAgIC8qKlxuICAgICAqIOWFvOWuueaXp+aWueazleWQje+8muS4u+i/m+eoi+WmguaenOi/mOWcqOiwgyBjYXB0dXJlU2NlbmXvvIzovaznu5kgY2FwdHVyZUNhbnZhc+OAglxuICAgICAqL1xuICAgIGFzeW5jIGNhcHR1cmVTY2VuZShtYXhXID0gNzY4KTogUHJvbWlzZTxhbnk+IHtcbiAgICAgICAgY29uc29sZS5sb2coJ1tjb2Nvcy1tY3BdIGNhcHR1cmVTY2VuZSjml6flkI0pIC0+IOi9rOWPkee7mSBjYXB0dXJlQ2FudmFzJyk7XG4gICAgICAgIHJldHVybiAobWV0aG9kcyBhcyBhbnkpLmNhcHR1cmVDYW52YXMobWF4VywgdHJ1ZSk7XG4gICAgfSxcblxuICAgIC8qKlxuICAgICAqIOiviuaWre+8muS4jea4suafk++8jOWPquaKpeWRiuaIquWbvuaJgOmcgOeahOadoeS7tuaYr+WQpuWFt+Wkh+OAguWHuumXrumimOaXtuWFiOiwg+i/meS4quOAglxuICAgICAqL1xuICAgIGNhcHR1cmVEaWFnKCk6IGFueSB7XG4gICAgICAgIGNvbnNvbGUubG9nKCdbY29jb3MtbWNwXSBjYXB0dXJlRGlhZyBjYWxsZWQnKTtcbiAgICAgICAgY29uc3QgaW5mbzogYW55ID0geyBvazogdHJ1ZSB9O1xuICAgICAgICB0cnkge1xuICAgICAgICAgICAgY29uc3QgY2MgPSBnZXRFbmdpbmUoKTtcbiAgICAgICAgICAgIGluZm8uZW5naW5lVmVyc2lvbiA9IGNjLkVOR0lORV9WRVJTSU9OIHx8ICcnO1xuICAgICAgICAgICAgY29uc3Qgc2NlbmUgPSBjYy5kaXJlY3Rvci5nZXRTY2VuZSgpO1xuICAgICAgICAgICAgaW5mby5oYXNTY2VuZSA9ICEhc2NlbmU7XG4gICAgICAgICAgICBpbmZvLnNjZW5lTmFtZSA9IHNjZW5lID8gc2NlbmUubmFtZSA6IG51bGw7XG4gICAgICAgICAgICBpZiAoc2NlbmUpIHtcbiAgICAgICAgICAgICAgICBjb25zdCBjYW52YXNDb21wID0gZmluZEZpcnN0Q29tcG9uZW50KHNjZW5lLCBjYy5DYW52YXMpO1xuICAgICAgICAgICAgICAgIGluZm8uaGFzQ2FudmFzID0gISFjYW52YXNDb21wO1xuICAgICAgICAgICAgICAgIGlmIChjYW52YXNDb21wKSB7XG4gICAgICAgICAgICAgICAgICAgIGNvbnN0IHVpID0gY2FudmFzQ29tcC5ub2RlLmdldENvbXBvbmVudChjYy5VSVRyYW5zZm9ybSk7XG4gICAgICAgICAgICAgICAgICAgIGluZm8uY2FudmFzTm9kZSA9IGNhbnZhc0NvbXAubm9kZS5uYW1lO1xuICAgICAgICAgICAgICAgICAgICBpbmZvLmNhbnZhc0xheWVyID0gY2FudmFzQ29tcC5ub2RlLmxheWVyO1xuICAgICAgICAgICAgICAgICAgICBpbmZvLmNhbnZhc1NpemUgPSB1aSA/IFt1aS5jb250ZW50U2l6ZS53aWR0aCwgdWkuY29udGVudFNpemUuaGVpZ2h0XSA6IG51bGw7XG4gICAgICAgICAgICAgICAgICAgIGluZm8uY2FudmFzQm91bmRDYW1lcmEgPSBjYW52YXNDb21wLmNhbWVyYUNvbXBvbmVudCA/IGNhbnZhc0NvbXAuY2FtZXJhQ29tcG9uZW50Lm5vZGUubmFtZSA6IG51bGw7XG4gICAgICAgICAgICAgICAgfVxuICAgICAgICAgICAgICAgIGNvbnN0IGNhbXM6IGFueVtdID0gW107XG4gICAgICAgICAgICAgICAgY29sbGVjdENvbXBvbmVudHMoc2NlbmUsIGNjLkNhbWVyYSwgY2Ftcyk7XG4gICAgICAgICAgICAgICAgaW5mby5jYW1lcmFzID0gY2Ftcy5tYXAoKGMpID0+ICh7XG4gICAgICAgICAgICAgICAgICAgIG5vZGU6IGMubm9kZS5uYW1lLFxuICAgICAgICAgICAgICAgICAgICBwcmlvcml0eTogYy5wcmlvcml0eSxcbiAgICAgICAgICAgICAgICAgICAgdmlzaWJpbGl0eTogYy52aXNpYmlsaXR5LFxuICAgICAgICAgICAgICAgICAgICBoYXNUYXJnZXRUZXh0dXJlOiAhIWMudGFyZ2V0VGV4dHVyZSxcbiAgICAgICAgICAgICAgICB9KSk7XG4gICAgICAgICAgICB9XG4gICAgICAgICAgICBjb25zdCBjY2UgPSAoZ2xvYmFsVGhpcyBhcyBhbnkpLmNjZTtcbiAgICAgICAgICAgIGluZm8uaGFzQ2NlID0gISFjY2U7XG4gICAgICAgICAgICBpbmZvLmhhc1JlcGFpbnRJbkVkaXRNb2RlID0gISEoY2NlICYmIGNjZS5FbmdpbmUgJiYgdHlwZW9mIGNjZS5FbmdpbmUucmVwYWludEluRWRpdE1vZGUgPT09ICdmdW5jdGlvbicpO1xuICAgICAgICAgICAgaW5mby5oYXNHYW1lU3RlcCA9ICEhKGNjLmdhbWUgJiYgdHlwZW9mIGNjLmdhbWUuc3RlcCA9PT0gJ2Z1bmN0aW9uJyk7XG4gICAgICAgICAgICBpbmZvLmhhc1JlbmRlclRleHR1cmUgPSB0eXBlb2YgY2MuUmVuZGVyVGV4dHVyZSA9PT0gJ2Z1bmN0aW9uJztcbiAgICAgICAgICAgIGluZm8uaGFzRG9jdW1lbnQgPSB0eXBlb2YgZG9jdW1lbnQgIT09ICd1bmRlZmluZWQnO1xuICAgICAgICB9IGNhdGNoIChlOiBhbnkpIHtcbiAgICAgICAgICAgIGluZm8ub2sgPSBmYWxzZTtcbiAgICAgICAgICAgIGluZm8uZXJyb3IgPSBlPy5zdGFjayA/PyBlPy5tZXNzYWdlID8/IFN0cmluZyhlKTtcbiAgICAgICAgfVxuICAgICAgICByZXR1cm4gaW5mbztcbiAgICB9LFxuXG4gICAgLyoqXG4gICAgICog5oiq5Y+WIENhbnZhcyDlhoXlrrnkuLogYmFzZTY0IEpQRUfvvIjnprvlsY/muLLmn5PvvJrkuI3lkKvnvZHmoLwgLyBHaXptb++8jOS4jeWPl+WcuuaZr+inhuWbvue8qeaUvuW5s+enu+W9seWTje+8ieOAglxuICAgICAqXG4gICAgICog5YGa5rOV77ya5oqK5riy5p+TIENhbnZhcyDnmoTnm7jmnLrkuLTml7bmjIflkJHkuIDlvKAgUmVuZGVyVGV4dHVyZe+8jOetiSAyIOW4p+WQjiByZWFkUGl4ZWxz77yMXG4gICAgICog5YaN6L+Y5Y6f55u45py644CC57yW6L6R5qih5byP5LiL5Zy65pmv5LiN5piv6L+e57ut5riy5p+T55qE77yM5omA5Lul6ZyA6KaB5Li75Yqo6Kem5Y+R6YeN57uY77yIa2lja++8ieOAglxuICAgICAqXG4gICAgICog5aSx6LSl5pe26L+U5ZueIHsgb2s6ZmFsc2UsIHN0YWdlLCBlcnJvciB977yMc3RhZ2Ug5oyH5piO5aSx6LSl5Zyo5ZOq5LiA5q2l77yaXG4gICAgICogICBmaW5kLXNjZW5lIC8gZmluZC1jYW52YXMgLyBmaW5kLWNhbWVyYSAvIHNldHVwLXJ0IC8gd2FpdC1mcmFtZSAvIGVuY29kZVxuICAgICAqXG4gICAgICogQHBhcmFtIG1heFcgIOi+k+WHuuWbvuWuveW6puS4iumZkO+8iOetieavlOe8qeWwj++8iVxuICAgICAqIEBwYXJhbSBmbGlwWSDmmK/lkKbkuIrkuIvnv7vovazlg4/ntKDvvIhyZWFkUGl4ZWxzIOmAmuW4uOaYr+iHquS4i+iAjOS4iu+8m+WbvuaYr+WAkueahOWwseS8oCBmYWxzZe+8iVxuICAgICAqL1xuICAgIGFzeW5jIGNhcHR1cmVDYW52YXMobWF4VyA9IDc2OCwgZmxpcFkgPSB0cnVlKTogUHJvbWlzZTxhbnk+IHtcbiAgICAgICAgY29uc29sZS5sb2coJ1tjb2Nvcy1tY3BdIGNhcHR1cmVDYW52YXMgY2FsbGVkJywgbWF4VywgZmxpcFkpO1xuICAgICAgICBsZXQgc3RhZ2UgPSAnaW5pdCc7XG4gICAgICAgIGxldCBjYW06IGFueSA9IG51bGw7XG4gICAgICAgIGxldCBvbGRUYXJnZXQ6IGFueSA9IG51bGw7XG4gICAgICAgIGxldCBydDogYW55ID0gbnVsbDtcbiAgICAgICAgbGV0IGhhbmRsZXI6IGFueSA9IG51bGw7XG4gICAgICAgIGxldCB0aW1lcjogYW55ID0gbnVsbDtcbiAgICAgICAgbGV0IGNjOiBhbnkgPSBudWxsO1xuXG4gICAgICAgIHRyeSB7XG4gICAgICAgICAgICBjYyA9IGdldEVuZ2luZSgpO1xuXG4gICAgICAgICAgICBzdGFnZSA9ICdmaW5kLXNjZW5lJztcbiAgICAgICAgICAgIGNvbnN0IHNjZW5lID0gY2MuZGlyZWN0b3IuZ2V0U2NlbmUoKTtcbiAgICAgICAgICAgIGlmICghc2NlbmUpIHJldHVybiB7IG9rOiBmYWxzZSwgc3RhZ2UsIGVycm9yOiAn5b2T5YmN5rKh5pyJ5omT5byA55qE5Zy65pmvJyB9O1xuXG4gICAgICAgICAgICBzdGFnZSA9ICdmaW5kLWNhbnZhcyc7XG4gICAgICAgICAgICBjb25zdCBjYW52YXNDb21wID0gZmluZEZpcnN0Q29tcG9uZW50KHNjZW5lLCBjYy5DYW52YXMpO1xuICAgICAgICAgICAgaWYgKCFjYW52YXNDb21wKSByZXR1cm4geyBvazogZmFsc2UsIHN0YWdlLCBlcnJvcjogJ+WcuuaZr+mHjOayoeaciSBDYW52YXMnIH07XG4gICAgICAgICAgICBjb25zdCBjYW52YXNOb2RlID0gY2FudmFzQ29tcC5ub2RlO1xuICAgICAgICAgICAgY29uc3QgdWkgPSBjYW52YXNOb2RlLmdldENvbXBvbmVudChjYy5VSVRyYW5zZm9ybSk7XG4gICAgICAgICAgICBpZiAoIXVpKSByZXR1cm4geyBvazogZmFsc2UsIHN0YWdlLCBlcnJvcjogJ0NhbnZhcyDoioLngrnmsqHmnIkgVUlUcmFuc2Zvcm0nIH07XG4gICAgICAgICAgICBjb25zdCBXID0gTWF0aC5tYXgoMSwgTWF0aC5yb3VuZCh1aS5jb250ZW50U2l6ZS53aWR0aCkpO1xuICAgICAgICAgICAgY29uc3QgSCA9IE1hdGgubWF4KDEsIE1hdGgucm91bmQodWkuY29udGVudFNpemUuaGVpZ2h0KSk7XG5cbiAgICAgICAgICAgIHN0YWdlID0gJ2ZpbmQtY2FtZXJhJztcbiAgICAgICAgICAgIGNhbSA9IGNhbnZhc0NvbXAuY2FtZXJhQ29tcG9uZW50O1xuICAgICAgICAgICAgaWYgKCFjYW0pIHtcbiAgICAgICAgICAgICAgICBjb25zdCBjYW1zOiBhbnlbXSA9IFtdO1xuICAgICAgICAgICAgICAgIGNvbGxlY3RDb21wb25lbnRzKHNjZW5lLCBjYy5DYW1lcmEsIGNhbXMpO1xuICAgICAgICAgICAgICAgIGNhbSA9IGNhbXNcbiAgICAgICAgICAgICAgICAgICAgLmZpbHRlcigoYykgPT4gKGMudmlzaWJpbGl0eSAmIGNhbnZhc05vZGUubGF5ZXIpICE9PSAwKVxuICAgICAgICAgICAgICAgICAgICAuc29ydCgoYSwgYikgPT4gYi5wcmlvcml0eSAtIGEucHJpb3JpdHkpWzBdO1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgaWYgKCFjYW0pIHJldHVybiB7IG9rOiBmYWxzZSwgc3RhZ2UsIGVycm9yOiAn5om+5LiN5Yiw5riy5p+TIENhbnZhcyDnmoTnm7jmnLonIH07XG4gICAgICAgICAgICBjb25zb2xlLmxvZygnW2NvY29zLW1jcF0gY2FwdHVyZUNhbnZhcyBjYW1lcmEgPScsIGNhbS5ub2RlLm5hbWUsICdzaXplID0nLCBXLCBIKTtcblxuICAgICAgICAgICAgc3RhZ2UgPSAnc2V0dXAtcnQnO1xuICAgICAgICAgICAgcnQgPSBuZXcgY2MuUmVuZGVyVGV4dHVyZSgpO1xuICAgICAgICAgICAgcnQucmVzZXQoeyB3aWR0aDogVywgaGVpZ2h0OiBIIH0pO1xuICAgICAgICAgICAgb2xkVGFyZ2V0ID0gY2FtLnRhcmdldFRleHR1cmU7XG4gICAgICAgICAgICBjYW0udGFyZ2V0VGV4dHVyZSA9IHJ0O1xuXG4gICAgICAgICAgICBzdGFnZSA9ICd3YWl0LWZyYW1lJztcbiAgICAgICAgICAgIGxldCBraWNrZWQgPSAnbm9uZSc7XG4gICAgICAgICAgICBjb25zdCBwaXhlbHM6IFVpbnQ4QXJyYXkgPSBhd2FpdCBuZXcgUHJvbWlzZTxVaW50OEFycmF5PigocmVzb2x2ZSwgcmVqZWN0KSA9PiB7XG4gICAgICAgICAgICAgICAgbGV0IGZyYW1lcyA9IDA7XG4gICAgICAgICAgICAgICAgaGFuZGxlciA9ICgpID0+IHtcbiAgICAgICAgICAgICAgICAgICAgZnJhbWVzKys7XG4gICAgICAgICAgICAgICAgICAgIGlmIChmcmFtZXMgPCAyKSByZXR1cm47IC8vIOesrCAxIOW4p+iuqSB0YXJnZXRUZXh0dXJlIOeUn+aViO+8jOesrCAyIOW4p+aJjeaYr+WujOaVtOeUu+mdolxuICAgICAgICAgICAgICAgICAgICBjYy5kaXJlY3Rvci5vZmYoY2MuRGlyZWN0b3IuRVZFTlRfQUZURVJfRFJBVywgaGFuZGxlcik7XG4gICAgICAgICAgICAgICAgICAgIGhhbmRsZXIgPSBudWxsO1xuICAgICAgICAgICAgICAgICAgICB0cnkgeyByZXNvbHZlKHJ0LnJlYWRQaXhlbHMoMCwgMCwgVywgSCkgYXMgVWludDhBcnJheSk7IH1cbiAgICAgICAgICAgICAgICAgICAgY2F0Y2ggKGUpIHsgcmVqZWN0KGUpOyB9XG4gICAgICAgICAgICAgICAgfTtcbiAgICAgICAgICAgICAgICBjYy5kaXJlY3Rvci5vbihjYy5EaXJlY3Rvci5FVkVOVF9BRlRFUl9EUkFXLCBoYW5kbGVyKTtcbiAgICAgICAgICAgICAgICBraWNrZWQgPSBraWNrUmVwYWludChjYyk7XG4gICAgICAgICAgICAgICAgc2V0VGltZW91dCgoKSA9PiBraWNrUmVwYWludChjYyksIDE1MCk7XG4gICAgICAgICAgICAgICAgc2V0VGltZW91dCgoKSA9PiBraWNrUmVwYWludChjYyksIDQwMCk7XG4gICAgICAgICAgICAgICAgdGltZXIgPSBzZXRUaW1lb3V0KFxuICAgICAgICAgICAgICAgICAgICAoKSA9PiByZWplY3QobmV3IEVycm9yKGDnrYnlvoXmuLLmn5PluKfotoXml7bvvIjop6blj5HmlrnlvI86ICR7a2lja2Vkfe+8iWApKSxcbiAgICAgICAgICAgICAgICAgICAgMzAwMFxuICAgICAgICAgICAgICAgICk7XG4gICAgICAgICAgICB9KTtcbiAgICAgICAgICAgIGlmICghcGl4ZWxzIHx8ICFwaXhlbHMubGVuZ3RoKSB7XG4gICAgICAgICAgICAgICAgcmV0dXJuIHsgb2s6IGZhbHNlLCBzdGFnZSwgZXJyb3I6ICdyZWFkUGl4ZWxzIOi/lOWbnuepuuaVsOaNricgfTtcbiAgICAgICAgICAgIH1cblxuICAgICAgICAgICAgc3RhZ2UgPSAnZW5jb2RlJztcbiAgICAgICAgICAgIGNvbnN0IGZ1bGwgPSBkb2N1bWVudC5jcmVhdGVFbGVtZW50KCdjYW52YXMnKTtcbiAgICAgICAgICAgIGZ1bGwud2lkdGggPSBXO1xuICAgICAgICAgICAgZnVsbC5oZWlnaHQgPSBIO1xuICAgICAgICAgICAgY29uc3QgY3R4ID0gZnVsbC5nZXRDb250ZXh0KCcyZCcpITtcbiAgICAgICAgICAgIGNvbnN0IGltZyA9IGN0eC5jcmVhdGVJbWFnZURhdGEoVywgSCk7XG4gICAgICAgICAgICBjb25zdCByb3cgPSBXICogNDtcbiAgICAgICAgICAgIGZvciAobGV0IHkgPSAwOyB5IDwgSDsgeSsrKSB7XG4gICAgICAgICAgICAgICAgY29uc3Qgc3kgPSBmbGlwWSA/IChIIC0gMSAtIHkpIDogeTtcbiAgICAgICAgICAgICAgICBpbWcuZGF0YS5zZXQocGl4ZWxzLnN1YmFycmF5KHN5ICogcm93LCBzeSAqIHJvdyArIHJvdyksIHkgKiByb3cpO1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgY3R4LnB1dEltYWdlRGF0YShpbWcsIDAsIDApO1xuXG4gICAgICAgICAgICBjb25zdCBzY2FsZSA9IE1hdGgubWluKDEsIG1heFcgLyBXKTtcbiAgICAgICAgICAgIGNvbnN0IG91dCA9IGRvY3VtZW50LmNyZWF0ZUVsZW1lbnQoJ2NhbnZhcycpO1xuICAgICAgICAgICAgb3V0LndpZHRoID0gTWF0aC5tYXgoMSwgTWF0aC5yb3VuZChXICogc2NhbGUpKTtcbiAgICAgICAgICAgIG91dC5oZWlnaHQgPSBNYXRoLm1heCgxLCBNYXRoLnJvdW5kKEggKiBzY2FsZSkpO1xuICAgICAgICAgICAgb3V0LmdldENvbnRleHQoJzJkJykhLmRyYXdJbWFnZShmdWxsLCAwLCAwLCBvdXQud2lkdGgsIG91dC5oZWlnaHQpO1xuXG4gICAgICAgICAgICBjb25zdCBkYXRhVXJsID0gb3V0LnRvRGF0YVVSTCgnaW1hZ2UvanBlZycsIDAuNyk7XG4gICAgICAgICAgICBjb25zdCBiYXNlNjQgPSBkYXRhVXJsLnNsaWNlKGRhdGFVcmwuaW5kZXhPZignLCcpICsgMSk7XG4gICAgICAgICAgICByZXR1cm4ge1xuICAgICAgICAgICAgICAgIG9rOiB0cnVlLFxuICAgICAgICAgICAgICAgIGtpY2tlZCxcbiAgICAgICAgICAgICAgICBjYW1lcmE6IGNhbS5ub2RlLm5hbWUsXG4gICAgICAgICAgICAgICAgY2FudmFzV2lkdGg6IFcsXG4gICAgICAgICAgICAgICAgY2FudmFzSGVpZ2h0OiBILFxuICAgICAgICAgICAgICAgIG91dHB1dFdpZHRoOiBvdXQud2lkdGgsXG4gICAgICAgICAgICAgICAgb3V0cHV0SGVpZ2h0OiBvdXQuaGVpZ2h0LFxuICAgICAgICAgICAgICAgIGZvcm1hdDogJ2ltYWdlL2pwZWcnLFxuICAgICAgICAgICAgICAgIGJ5dGVzOiBNYXRoLnJvdW5kKGJhc2U2NC5sZW5ndGggKiAzIC8gNCksXG4gICAgICAgICAgICAgICAgYmFzZTY0LFxuICAgICAgICAgICAgfTtcbiAgICAgICAgfSBjYXRjaCAoZTogYW55KSB7XG4gICAgICAgICAgICBjb25zb2xlLmVycm9yKCdbY29jb3MtbWNwXSBjYXB0dXJlQ2FudmFzIGZhaWxlZCBhdCcsIHN0YWdlLCBlKTtcbiAgICAgICAgICAgIHJldHVybiB7IG9rOiBmYWxzZSwgc3RhZ2UsIGVycm9yOiBlPy5zdGFjayA/PyBlPy5tZXNzYWdlID8/IFN0cmluZyhlKSB9O1xuICAgICAgICB9IGZpbmFsbHkge1xuICAgICAgICAgICAgaWYgKHRpbWVyKSBjbGVhclRpbWVvdXQodGltZXIpO1xuICAgICAgICAgICAgaWYgKGhhbmRsZXIgJiYgY2MpIHsgdHJ5IHsgY2MuZGlyZWN0b3Iub2ZmKGNjLkRpcmVjdG9yLkVWRU5UX0FGVEVSX0RSQVcsIGhhbmRsZXIpOyB9IGNhdGNoIHsgLyogaWdub3JlICovIH0gfVxuICAgICAgICAgICAgLy8g5b+F6aG76L+Y5Y6f77yM5ZCm5YiZ5Zy65pmv6YeM6K+l55u45py65Lya5LiA55u05riy5p+T5Yiw57q555CGXG4gICAgICAgICAgICBpZiAoY2FtKSB7IHRyeSB7IGNhbS50YXJnZXRUZXh0dXJlID0gb2xkVGFyZ2V0OyB9IGNhdGNoIHsgLyogaWdub3JlICovIH0gfVxuICAgICAgICAgICAgaWYgKHJ0KSB7IHRyeSB7IHJ0LmRlc3Ryb3koKTsgfSBjYXRjaCB7IC8qIGlnbm9yZSAqLyB9IH1cbiAgICAgICAgfVxuICAgIH0sXG59O1xuIl19