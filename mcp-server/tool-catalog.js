'use strict';

// Used by the editor, standalone server and catalog tests. This module must not load Creator.
const BUILTIN_TOOLS = [
    {
        name: 'bridge_status',
        description: '查询 Cocos MCP 桥接状态（端口、进程、代码版本、端口文件路径），用于排查编辑器是否就绪',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
        name: 'conventions',
        description: 'Cocos Creator 3.8 开发规范（核心原则/节点引用/节点层级/预制体划分/事件通信/UI布局适配：内置模板与Widget·Layout/交付要求/MCP坑位）。在编写或修改任何 Cocos 代码、搭节点层级、拆预制体之前必须先调用本工具阅读规范；可传 section 只取标题匹配的小节（如 prefab、事件、layout、坑位）',
        inputSchema: {
            type: 'object',
            properties: {
                section: {
                    type: 'string',
                    description: '可选。只返回标题匹配该关键词的小节（如 "prefab"、"事件"），不传返回全文',
                },
            },
            additionalProperties: false,
        },
    },
];

function toToolName(opName) {
    return opName
        .replace(/\./g, '_')
        .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
        .toLowerCase();
}

function buildTools(ops, builtins) {
    const tools = BUILTIN_TOOLS.filter(tool => builtins === undefined || builtins.includes(tool.name));
    const seen = new Set(tools.map(tool => tool.name));
    for (const op of ops) {
        const name = toToolName(op.name);
        if (seen.has(name)) throw new Error('重复的 MCP 工具名：' + name);
        seen.add(name);
        tools.push({
            name,
            description: `${op.title}：${op.description}`,
            inputSchema: op.schema || { type: 'object', properties: {} },
        });
    }
    return tools;
}

function disabled(index) {
    const at = index === undefined ? '' : '（第 ' + (index + 1) + ' 项）';
    return Object.assign(new Error('当前预设未启用该工具或操作无效' + at + '，请刷新工具列表或在面板切换预设。'), {
        data: { code: 'TOOL_NOT_ENABLED', index },
    });
}

// Match the batch executor's normalization, but never accept tool names in place
// of exact operation names. Validate every item before executing even the first.
function authorizeBatch(items, ops) {
    const allowed = new Set(ops.map(op => op.name));
    if (!Array.isArray(items) || !items.length) throw Error('items 为空');
    for (let i = 0; i < items.length; ++i) {
        const name = typeof items[i]?.op === 'string' ? items[i].op.trim() : '';
        if (!name || name === 'batch.run' || !allowed.has(name)) throw disabled(i);
    }
}

module.exports = { BUILTIN_TOOLS, toToolName, buildTools, authorizeBatch, disabled };
