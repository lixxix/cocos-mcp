'use strict';
const { isDeepStrictEqual } = require('node:util');
const named = (name) =>
    typeof name === 'string' &&
    /^[A-Za-z][\w.-]{0,95}$/.test(name) &&
    !['constructor', 'prototype', '__proto__'].includes(name);
const empty = { type: 'object', properties: {}, additionalProperties: false };
function validate(value, schema = empty, label = 'args', depth = 0) {
    if (depth > 8 || !schema || typeof schema !== 'object') throw new Error('无效调试参数声明 ' + label);
    // Narrow, predictable JSON Schema subset. Unknown constraints are not silently ignored.
    const accepted = [
        'type',
        'description',
        'default',
        'title',
        'enum',
        'const',
        'minimum',
        'maximum',
        'minLength',
        'maxLength',
        'required',
        'properties',
        'additionalProperties',
        'items',
        'minItems',
        'maxItems',
    ];
    for (const key of Object.keys(schema))
        if (!accepted.includes(key)) throw new Error('不支持的调试参数声明 ' + key);
    const bad = () => {
        throw new Error('参数不符合声明 ' + label);
    };
    if (schema.enum && !schema.enum.some((item) => isDeepStrictEqual(item, value))) bad();
    if (Object.hasOwn(schema, 'const') && !isDeepStrictEqual(schema.const, value)) bad();
    switch (schema.type) {
        case 'object': {
            if (!value || typeof value !== 'object' || Array.isArray(value)) bad();
            const props = schema.properties || {};
            for (const k of schema.required || []) if (!Object.hasOwn(value, k)) bad();
            for (const [k, v] of Object.entries(value)) {
                if (!named(k)) bad();
                if (!Object.hasOwn(props, k)) throw new Error('未声明的参数 ' + label + '.' + k);
                validate(v, props[k], label + '.' + k, depth + 1);
            }
            break;
        }
        case 'array':
            if (
                !Array.isArray(value) ||
                value.length > (schema.maxItems ?? 1000) ||
                value.length < (schema.minItems ?? 0)
            )
                bad();
            value.forEach((v, i) => validate(v, schema.items, label + '[' + i + ']', depth + 1));
            break;
        case 'integer':
        case 'number':
            if (
                !Number.isFinite(value) ||
                (schema.type === 'integer' && !Number.isInteger(value)) ||
                value < schema.minimum ||
                value > schema.maximum
            )
                bad();
            break;
        case 'boolean':
            if (typeof value !== 'boolean') bad();
            break;
        case 'string':
            if (
                typeof value !== 'string' ||
                value.length < (schema.minLength ?? 0) ||
                value.length > (schema.maxLength ?? 65536)
            )
                bad();
            break;
        case 'null':
            if (value !== null) bad();
            break;
        default:
            throw new Error('未指定或不支持的参数类型 ' + label);
    }
}
function makeAdapter(page, paired) {
    async function capabilities() {
        return page.evaluate((paired) => {
            const a = window.__COCOS_MCP_ADAPTER__;
            const connected = paired && window.__COCOS_MCP_PAIRED__ === true && a?.version === 1;
            const show = (group) =>
                !connected
                    ? {}
                    : Object.fromEntries(
                          Object.entries(a[group] || {})
                              .filter(([name, desc]) => desc && typeof desc.run === 'function')
                              .map(([name, desc]) => [
                                  name,
                                  {
                                      description: String(desc.description || '').slice(0, 1000),
                                      schema: desc.schema || { type: 'object', properties: {} },
                                  },
                              ])
                      );
            return {
                paired,
                connected,
                adapterLoaded: !!a,
                version: connected ? 1 : null,
                queries: show('queries'),
                actions: show('actions'),
                events: show('events'),
            };
        }, paired);
    }
    async function call(group, name, args, timeoutMs) {
        if (!paired) throw new Error('未配对，此模式仅支持普通浏览器操作');
        if (!['queries', 'actions', 'events'].includes(group) || !named(name)) throw new Error('无效调试操作名');
        const caps = await capabilities();
        if (!caps.connected) throw new Error('此会话没有已配对的 v1 调试脚本');
        if (!Object.hasOwn(caps[group], name)) throw new Error('项目未声明调试操作 ' + name);
        validate(args, caps[group][name].schema);
        if (JSON.stringify(args).length > 65536) throw new Error('调试参数过大');
        return page.evaluate(
            async ({ group, name, args, timeoutMs }) => {
                const a = window.__COCOS_MCP_ADAPTER__;
                if (window.__COCOS_MCP_PAIRED__ !== true || a?.version !== 1 || !Object.hasOwn(a[group] || {}, name))
                    throw new Error('调试能力已过期');
                let timer;
                try {
                    const result = await Promise.race([
                        a[group][name].run(args),
                        new Promise((_, reject) => {
                            timer = setTimeout(
                                () => reject(new Error('调试操作超时，结果未知。请先查询状态。')),
                                timeoutMs
                            );
                        }),
                    ]);
                    const json = JSON.stringify(result ?? null);
                    if (!json || json.length > 524288) throw new Error('调试结果过大或缺少 JSON 值');
                    return JSON.parse(json);
                } finally {
                    clearTimeout(timer);
                }
            },
            { group, name, args, timeoutMs }
        );
    }
    return { capabilities, call };
}
module.exports = { makeAdapter, validate };
