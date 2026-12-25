'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { listOperations } = require('../dist/operations');
const { BUILTIN_TOOLS, toToolName } = require('../mcp-server');

const operations = listOperations();
const builtins = BUILTIN_TOOLS.map((tool) => tool.name).sort();
const byNamespace = new Map();
const names = new Set(builtins);
for (const { name } of operations) {
    const tool = toToolName(name);
    if (names.has(tool)) throw new Error(`Duplicate MCP tool name: ${tool}`);
    names.add(tool);
    const namespace = name.split('.')[0];
    if (!byNamespace.has(namespace)) byNamespace.set(namespace, []);
    byNamespace.get(namespace).push(tool);
}
if (names.size !== operations.length + builtins.length) throw new Error('Duplicate built-in MCP tool name');

const groups = {
    scene: ['场景', 'Scenes'],
    node: ['节点与组件', 'Nodes and components'],
    prefab: ['预制体', 'Prefabs'],
    script: ['脚本', 'Scripts'],
    asset: ['资源', 'Assets'],
    project: ['项目', 'Project'],
    editor: ['编辑器', 'Editor'],
    batch: ['批处理', 'Batch'],
    mcp: ['服务进程', 'MCP server'],
    model: ['3D 模型', '3D models'],
    camera: ['相机', 'Camera'],
    animation: ['动画', 'Animation'],
    material: ['材质', 'Materials'],
    preview: ['运行验证', 'Browser sessions'],
    debug: ['项目调试', 'Project adapter'],
    console: ['日志', 'Logs'],
    build: ['双包构建', 'Web Mobile builds'],
};
const namespaces = [...new Set([...Object.keys(groups), ...[...byNamespace.keys()].sort()])];
const start = '<!-- tool-catalog:start -->';
const end = '<!-- tool-catalog:end -->';
const check = process.argv.includes('--check');
const referencePath=path.join(__dirname,'..','mcp-server','tools.json');
const reference = [...BUILTIN_TOOLS,...operations.map(op=>({
    name:toToolName(op.name),operation:op.name,title:op.title,description:op.description,inputSchema:op.schema
}))].sort((a,b)=>a.name.localeCompare(b.name,'en'));
const serialized = JSON.stringify(reference,null,2)+'\n';
if(!fs.existsSync(referencePath)||fs.readFileSync(referencePath,'utf8').replaceAll('\r\n','\n')!==serialized){
    if(check) {
        console.error('mcp-server/tools.json is out of date. Run npm run docs:tools.');
        process.exitCode=1;
    }else fs.writeFileSync(referencePath,serialized);
}
for (const [language, filename] of ['README.md', 'README.en.md'].entries()) {
    const en = language === 1;
    const lines = [
        en
            ? `${names.size} MCP tools, including ${operations.length} editor operations and ${builtins.length} built-in tools.`
            : `共 ${names.size} 个 MCP 工具，包括 ${operations.length} 项编辑器操作和 ${builtins.length} 个内置工具。`,
        '',
        en ? '| Group | Tools |' : '| 分组 | 工具 |',
        '|---|---|',
    ];
    function addRow(label, tools) {
        lines.push(`| ${label} | ${tools.map((name) => '`' + name + '`').join(' ')} |`);
    }
    for (const namespace of namespaces) {
        const tools = byNamespace.get(namespace);
        if (tools) addRow(groups[namespace]?.[language] || namespace, tools.sort());
    }
    addRow(en ? 'Built-in' : '内置', builtins);

    const file = path.join(__dirname, '..', filename);
    const before = fs.readFileSync(file, 'utf8');
    const begin = before.indexOf(start);
    const finish = before.indexOf(end);
    if (begin < 0 || finish < begin || begin !== before.lastIndexOf(start) || finish !== before.lastIndexOf(end)) {
        throw new Error(`Missing or ambiguous tool catalog markers in ${filename}`);
    }
    const newline = before.includes('\r\n') ? '\r\n' : '\n';
    const generated = ['', '', ...lines, '', ''].join(newline);
    const after = before.slice(0, begin + start.length) + generated + before.slice(finish);
    if (before === after) continue;
    if (check) {
        console.error(`${filename}: tool catalog is out of date. Run npm run docs:tools.`);
        process.exitCode = 1;
    } else {
        fs.writeFileSync(file, after, 'utf8');
        console.log(`Updated ${filename}`);
    }
}
