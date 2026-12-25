'use strict';
const activeCanvas = '#GameCanvas, canvas';
async function readSurface(page, includeScene = false) {
    return page.evaluate((includeScene) => {
        const scene = includeScene ? window.cc?.director?.getScene?.() : null;
        const canvas = document.querySelector('#GameCanvas') || document.querySelector('canvas');
        const r = canvas?.getBoundingClientRect();
        return {
            viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio },
            canvas:
                r?.width && r?.height
                    ? {
                          x: r.x,
                          y: r.y,
                          width: r.width,
                          height: r.height,
                          bufferWidth: canvas.width,
                          bufferHeight: canvas.height,
                      }
                    : null,
            sceneReady: includeScene ? !!scene && scene.isValid !== false : null,
            sceneName: scene?.name ?? null,
        };
    }, includeScene);
}

function point(x, y, space, s) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('触点需要有限 x/y 坐标');
    const c = s.canvas,
        v = s.viewport;
    if (space !== 'viewport') {
        if (!c) throw new Error('未找到可见游戏画布');
        if (space === 'normalized') {
            x *= c.width;
            y *= c.height;
        } else if (space === 'buffer') {
            x *= c.width / c.bufferWidth;
            y *= c.height / c.bufferHeight;
        } else if (space !== 'canvas') throw new Error('未知坐标空间');
        if (x < 0 || y < 0 || x >= c.width || y >= c.height) throw new Error('触点超出游戏画布');
        x += c.x;
        y += c.y;
    }
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x >= v.width || y < 0 || y >= v.height)
        throw new Error('触点超出当前视口，请先调整窗口大小');
    return { x, y };
}
// Chromium can report the requested viewport DPR before its first composited
// frame switches resolution. Read the JPEG itself so MCP never invents a size.
function jpegSize(bytes) {
    let i = 2;
    while (i + 9 <= bytes.length && bytes[i] === 255) {
        const tag = bytes[i + 1];
        if ([0xc0, 0xc1, 0xc2, 0xc3].includes(tag))
            return { outputWidth: bytes.readUInt16BE(i + 7), outputHeight: bytes.readUInt16BE(i + 5) };
        const n = bytes.readUInt16BE(i + 2);
        if (n < 2) break;
        i += n + 2;
    }
    throw new Error('无法读取浏览器截图尺寸');
}
async function screenshot(page, cdp, p) {
    const { canvas, viewport } = await readSurface(page);
    const target = p.target ?? 'canvas';
    if (!['canvas', 'page'].includes(target)) throw new Error('截图目标应为 canvas 或 page');
    if (target === 'canvas' && !canvas) throw new Error('画布不可见');
    const r = target === 'canvas' ? canvas : { x: 0, y: 0, ...viewport };
    const x = Math.max(0, r.x),
        y = Math.max(0, r.y);
    const width = Math.min(r.x + r.width, viewport.width) - x,
        height = Math.min(r.y + r.height, viewport.height) - y;
    const maxW = p.maxW ?? 768;
    if (!Number.isInteger(maxW) || maxW < 64 || maxW > 4096 || width <= 0 || height <= 0)
        throw new Error('无效截图范围或尺寸');
    const requested = Math.min(maxW, Math.round(width * viewport.dpr));
    let scale = Math.min(1, maxW / (width * viewport.dpr));
    for (let attempt = 0; attempt < 3; attempt++) {
        const { data } = await cdp.send('Page.captureScreenshot', {
            format: 'jpeg',
            quality: 89,
            fromSurface: true,
            captureBeyondViewport: true,
            clip: { x, y, width, height, scale },
        });
        const size = jpegSize(Buffer.from(data, 'base64'));
        if (size.outputWidth <= maxW && (attempt === 2 || Math.abs(size.outputWidth - requested) <= 1))
            return {
                target,
                viewport,
                canvas,
                ...size,
                crop: { x, y, width, height },
                mimeType: 'image/jpeg',
                base64: data,
            };
        if (size.outputWidth > maxW) scale *= (maxW - 0.5) / size.outputWidth;
        else scale = Math.min(1, (scale * requested) / size.outputWidth);
        await page.waitForTimeout(32);
    }
    throw new Error('截图分辨率超出限制');
}
function checkInput(p) {
    if (!Array.isArray(p.steps) || !p.steps.length || p.steps.length > 100) throw new Error('需要 1～100 个输入步骤');
    const steps = p.steps;
    let total = 0;
    for (const e of steps) {
        if (!['click', 'tap', 'drag', 'wheel', 'key', 'sleep', 'move', 'down', 'up'].includes(e?.type))
            throw new Error('未知输入步骤');
        if (e.ms != null && (!Number.isInteger(e.ms) || e.ms < 0 || e.ms > 10000))
            throw new Error('ms 应为 0～10000');
        if (e.steps != null && (!Number.isInteger(e.steps) || e.steps < 1 || e.steps > 120))
            throw new Error('steps 应为 1～120');
        if (
            e.type === 'key' &&
            (!/^[a-zA-Z0-9]{1,24}$/.test(e.key || '') || !['press', 'down', 'up'].includes(e.action ?? 'press'))
        )
            throw new Error('无效按键');
        if (e.type === 'wheel' && (!Number.isFinite(e.deltaX ?? 0) || !Number.isFinite(e.deltaY ?? 0)))
            throw new Error('无效滚轮参数');
        total += e.ms ?? (e.type === 'drag' ? 200 : 0);
    }
    if (total > 60000) throw new Error('单批输入等待时间不能超过 60 秒');
}
async function interact(page, cdp, p) {
    checkInput(p);
    const space = p.space ?? 'canvas',
        done = [];
    const touch = (type, pt) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: pt ? [pt] : [] });
    try {
        for (const e of p.steps) {
            const result = { index: done.length, type: e.type, at: Date.now() };
            if (e.type === 'sleep') {
                await page.waitForTimeout(e.ms ?? 0);
            } else if (e.type === 'key') {
                const method = e.action ?? 'press';
                const canvas = page.locator(activeCanvas).first();
                if (await canvas.count()) await canvas.focus();
                await page.keyboard[method](e.key);
                result.key = e.key;
                result.action = method;
            } else {
                const s = await readSurface(page);
                const from = point(e.x, e.y, space, s);
                result.point = from;
                const { x, y } = from;
                if (e.type === 'click') await page.mouse.click(x, y);
                else if (e.type === 'tap') await page.touchscreen.tap(x, y);
                else if (e.type === 'move') {
                    if (e.touch) await touch('touchMove', from);
                    else await page.mouse.move(x, y);
                } else if (e.type === 'wheel') {
                    await page.mouse.move(x, y);
                    await page.mouse.wheel(e.deltaX ?? 0, e.deltaY ?? 0);
                } else if (e.type === 'drag') {
                    const to = point(e.toX, e.toY, space, s);
                    result.end = to;
                    const steps = e.steps ?? 10,
                        ms = e.ms ?? 200;
                    if (e.touch) await touch('touchStart', from);
                    else {
                        await page.mouse.move(x, y);
                        await page.mouse.down();
                    }
                    try {
                        for (let i = 1; i <= steps; i++) {
                            const q = { x: x + ((to.x - x) * i) / steps, y: y + ((to.y - y) * i) / steps };
                            if (e.touch) await touch('touchMove', q);
                            else await page.mouse.move(q.x, q.y);
                            if (ms) await page.waitForTimeout(ms / steps);
                        }
                    } finally {
                        if (e.touch) await touch('touchEnd');
                        else await page.mouse.up();
                    }
                } else if (e.touch)
                    await touch(e.type === 'down' ? 'touchStart' : 'touchEnd', e.type === 'down' ? from : null);
                else {
                    await page.mouse.move(x, y);
                    await page.mouse[e.type]();
                }
            }
            done.push(result);
        }
        return { space, steps: done, executed: done.length };
    } catch (e) {
        throw Object.assign(new Error('输入步骤 ' + done.length + ' 失败：' + e.message), {
            details: { failedIndex: done.length, steps: done },
            code: 'INPUT_FAILED',
        });
    }
}

async function readTree(page, p, sessionId, inspect = false) {
    const args = {
        sessionId,
        inspect,
        objectId: p.objectId,
        path: p.path,
        fields: p.fields,
        depth: p.depth ?? 4,
        limit: p.limit ?? 200,
    };
    if (
        !Number.isInteger(args.depth) ||
        args.depth < 0 ||
        args.depth > 20 ||
        !Number.isInteger(args.limit) ||
        args.limit < 1 ||
        args.limit > 1000
    )
        throw new Error('depth 应为 0～20，limit 应为 1～1000');
    return page.evaluate(({ sessionId, inspect, objectId, path, fields, depth, limit }) => {
        const scene = window.cc?.director?.getScene?.();
        if (!scene) throw new Error('当前环境未提供可读的 Cocos 运行场景');
        // Keep weak per-instance IDs to reject destroyed nodes, even if Cocos later recycles a UUID.
        const slot = Symbol.for('preview.tree.' + sessionId);
        let state = window[slot];
        if (!state || state.scene !== scene) {
            state = window[slot] = { scene, ids: new WeakMap(), counter: state?.counter ?? 0 };
        }
        function key(n) {
            if (!state.ids.has(n)) state.ids.set(n, sessionId + '/' + ++state.counter);
            return state.ids.get(n);
        }
        function nodePath(n) {
            const parts = [];
            for (let a = n; a; a = a.parent) parts.unshift(a.name || '<scene>');
            return parts.join('/');
        }
        let target = scene;
        if (objectId || path) {
            const stack = [scene],
                matches = [];
            while (stack.length) {
                const n = stack.pop();
                if (
                    objectId
                        ? state.ids.get(n) === objectId
                        : n.name === path ||
                          nodePath(n) === path ||
                          nodePath(n).split('/').slice(1).join('/') === path
                )
                    matches.push(n);
                for (const c of n.children || []) stack.push(c);
            }
            if (!matches.length && objectId) throw new Error('运行时对象不存在或已过期');
            if (!matches.length) return { nodes: [], truncated: false };
            if (matches.length > 1) throw new Error('运行时路径重名，请使用 objectId');
            target = matches[0];
        }
        const list = (n) =>
            (n.components || []).map((c) => cc.js?.getClassName?.(c) || c.constructor?.name || 'Component');
        if (inspect) {
            if (!objectId) throw new Error('缺少 objectId');
            const vec = (v) => ({ x: v.x, y: v.y, z: v.z });
            const readers = {
                name: (n) => n.name,
                path: nodePath,
                active: (n) => n.active,
                activeInHierarchy: (n) => n.activeInHierarchy,
                layer: (n) => n.layer,
                position: (n) => vec(n.position),
                worldPosition: (n) => vec(n.worldPosition),
                scale: (n) => vec(n.scale),
                eulerAngles: (n) => vec(n.eulerAngles),
                components: list,
                childCount: (n) => n.children.length,
            };
            const values = {};
            for (const name of fields ?? Object.keys(readers)) {
                if (!Object.hasOwn(readers, name)) throw new Error('未开放字段 ' + name);
                values[name] = readers[name](target);
            }
            return { objectId, source: 'cc.director', fields: values };
        }
        const nodes = [],
            pending = [{ n: target, d: 0 }];
        let truncated = false;
        while (pending.length && nodes.length < limit) {
            const { n, d } = pending.pop();
            nodes.push({
                objectId: key(n),
                name: n.name,
                path: nodePath(n),
                active: n.activeInHierarchy,
                depth: d,
                childCount: n.children.length,
                components: list(n),
            });
            if (d < depth) {
                for (let i = n.children.length - 1; i >= 0; i--) pending.push({ n: n.children[i], d: d + 1 });
            } else if (n.children.length) truncated = true;
        }
        return { source: 'cc.director', nodes, truncated: truncated || pending.length > 0 };
    }, args);
}

async function metrics(page, ms) {
    return page.evaluate(
        (ms) =>
            new Promise((resolve) => {
                const start = performance.now(),
                    frames = [],
                    draws = [];
                let previous = 0,
                    lastFrame = 0,
                    timer;
                function finish() {
                    clearTimeout(timer);
                    cancelAnimationFrame(lastFrame);
                    const elapsed = performance.now() - start;
                    frames.sort((a, b) => a - b);
                    const p = (q) => (frames.length ? frames[Math.floor((frames.length - 1) * q)] : null);
                    const sum = (a) => a.reduce((x, y) => x + y, 0);
                    resolve({
                        source: 'requestAnimationFrame',
                        durationMs: elapsed,
                        samples: frames.length,
                        fps: frames.length ? (frames.length * 1000) / sum(frames) : null,
                        frameMs: { p50: p(0.5), p95: p(0.95), max: p(1) },
                        drawCalls: draws.length
                            ? {
                                  source: 'cc.director.root.device.numDrawCalls',
                                  samples: draws.length,
                                  mean: sum(draws) / draws.length,
                              }
                            : null,
                        unavailable: [...(!draws.length ? ['drawCalls'] : []), ...(!frames.length ? ['frames'] : [])],
                    });
                }
                function tick(now) {
                    if (previous && now > previous) frames.push(now - previous);
                    previous = now;
                    const n = window.cc?.director?.root?.device?.numDrawCalls;
                    if (Number.isFinite(n)) draws.push(n);
                    lastFrame = requestAnimationFrame(tick);
                }
                timer = setTimeout(finish, ms);
                lastFrame = requestAnimationFrame(tick);
            }),
        ms
    );
}
module.exports = { point, readSurface, screenshot, interact, readTree, metrics, checkInput, jpegSize };
