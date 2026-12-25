# cocos-mcp

**1.2.2 本地版**　面向 Creator 3.8.8。查看 [工具预设与使用指南](GUIDE.md)、[全部 63 项工具参数](mcp-server/tools.json) 与 [运行调试示例](browser/README.md)。

控制台提供完整模式、基础检查、2D 开发、3D 开发、运行调试、构建验收六套预设。首次保留全部工具。切换前预览工具数、定义大小及缩减比例，点击「应用」后立即限制新调用。服务通过 HTTP 和 stdio 通知客户端刷新。客户端仍缓存旧列表时可手动刷新或重连。

[English](./README.en.md) | 简体中文

Cocos Creator 3.8 编辑器扩展：把编辑器变成一个 MCP（Model Context Protocol）服务，让 ZCode / Claude Code 等 AI 编码助手直接创建节点、挂组件、绑定 `@property` 引用、保存预制体、导入资源、截场景图——**像人一样在编辑器里干活，而不是只生成代码文本**。

MCP 协议为手写实现（JSON-RPC 2.0），零第三方 SDK 依赖；默认 Streamable HTTP 传输，兼容 stdio。

## 特性

- **编辑器工具**支持场景树查询、场景新建 / 打开预制体、节点增删移动、组件挂载、引用绑定（等价属性检查器拖拽，支持嵌套 prefab 与批量）、预制体保存、TS 脚本创建、资源导入 / 删除、场景截图、项目设计分辨率和批量执行（参数可引用前项结果）。
- **消息通道优先**：操作走 `Editor.Message`，进编辑器 undo / dirty 体系，可正常保存进 scene / prefab；
- **进程托管**：面板一键启动 / 停止 MCP Server 子进程，扩展重载时自动回收；
- **安全默认**：MCP 端点与内部桥只监听 `127.0.0.1`，桥使用随机端口 + 随机 Bearer token，可选 `COCOS_MCP_TOKEN` 静态鉴权。

## 环境要求与安装

首版实测 Windows 和 Creator 3.8.8。场景桥和 MCP 服务器沿用 Node.js 16+，自动预览使用独立的 Node.js 20+ 驱动和本机 Chrome。完整 ZIP 带有面板依赖与 Playwright Core，不需要下载浏览器。

新项目将发行包中的 `cocos-mcp` 文件夹解压至工程的 `extensions` 目录，在 Creator 扩展管理器中启用。代码、测试和接口参考见 [使用与恢复指南](GUIDE.md) 及 [浏览器工具说明](browser/README.md)。

## 本地升级

本地定制版关闭了上游一键更新。升级前解压新包至项目外，在该副本执行 `node scripts/local-install.js <项目目录> --check`，核对变更后再按指南安装。旧版有本地修改时先备份，避免将新包直接覆盖到旧目录。

## 快速开始

### 1. 启动服务

菜单「扩展 → Cocos MCP 控制台」打开面板，端口默认 `3002`，点「启动 MCP」。状态每 2.5 秒自动刷新；子进程由扩展托管，面板关闭不影响运行。

### 2. 接入 MCP 客户端

ZCode / Claude Code 风格配置：

```json
{
  "mcpServers": {
    "cocos-mcp": {
      "type": "http",
      "url": "http://127.0.0.1:3002/mcp"
    }
  }
}
```

### 3. 可选：开启鉴权

先设置环境变量 `COCOS_MCP_TOKEN=<随机串>` 再启动，客户端配置加：

```json
"headers": { "Authorization": "Bearer <同一个随机串>" }
```

### 面板功能

- **工具预设**支持搜索、勾选、另存、重命名和删除。共享预设由本机各工程共用，每个工程单独确认更新。禁用的工具不能直接调用，也不能在批次中执行。工具定义缩减百分比按紧凑 JSON 字节计算，实际 token 消耗取决于客户端和模型。

- **MCP Server 卡片**：启动 / 停止 / 自定义端口，显示端点地址与 pid；编辑器重启后遗留的实例会被识别为「外部实例」；
- **版本与更新** 显示当前本地版版本，通过已校验的本地包升级。
- **「重载扩展」**：改完扩展代码后一键重载，等价于扩展管理器停用再启用。

## 工具一览

下表列出完整模式。当前可用工具以客户端重新请求的 `tools/list` 为准。

<!-- tool-catalog:start -->

共 63 个 MCP 工具，包括 61 项编辑器操作和 2 个内置工具。

| 分组 | 工具 |
|---|---|
| 场景 | `scene_capture` `scene_close` `scene_create` `scene_open` `scene_reopen` `scene_save` `scene_script_demo` `scene_script_info` `scene_status` `scene_tree` `scene_validate` |
| 节点与组件 | `node_add_component` `node_align` `node_bind_property` `node_create` `node_create_component_msg` `node_create_prefab` `node_debug` `node_delete` `node_get_bounds` `node_list_components` `node_move` `node_move_engine` `node_remove_component` `node_reparent` `node_set_property` `node_set_property_engine` `node_set_transform` `node_snap_ground` |
| 预制体 | `prefab_inspect` `prefab_open` |
| 脚本 | `script_create` `script_list` |
| 资源 | `asset_delete` `asset_import` `asset_inspect` `asset_list` |
| 项目 | `project_set_design_resolution` |
| 编辑器 | `editor_info` |
| 批处理 | `batch_run` |
| 服务进程 | `mcp_restart` `mcp_status` |
| 3D 模型 | `model_inspect` |
| 相机 | `camera_frame_target` |
| 动画 | `animation_preview` |
| 材质 | `material_inspect` |
| 运行验证 | `preview_capture` `preview_input` `preview_inspect` `preview_metrics` `preview_start` `preview_stop` `preview_tree` `preview_wait` |
| 项目调试 | `debug_action` `debug_capabilities` `debug_query` |
| 日志 | `console_logs` |
| 双包构建 | `build_status` `build_verify` `build_web_mobile` |
| 内置 | `bridge_status` `conventions` |

<!-- tool-catalog:end -->

完整参数说明与 `node_set_property` 的 path 写法见 [mcp-server/README.md](./mcp-server/README.md)。

## 架构

```
MCP 客户端（ZCode / Claude Code …）
   │  Streamable HTTP · JSON-RPC 2.0 · http://127.0.0.1:3002/mcp
   ▼
mcp-server（独立 Node 进程，位于 mcp-server/）
   │  HTTP 127.0.0.1:<随机端口> + Bearer token（端口文件 <项目>/temp/cocos-mcp/bridge.json）
   ▼
扩展桥 bridge.ts（编辑器主进程内）
   │  Editor.Message（进 undo 体系）
   ▼
scene / asset-db（Cocos Creator）
```

| 模块 | 职责 |
|---|---|
| `source/operations.ts` | 操作目录：全部能力的定义（名称 / Schema / 执行），一个 op 对应一个 MCP tool |
| `source/bridge.ts` | 本地 HTTP 桥：随机端口 + 随机 token，把工具调用转成 operations 执行 |
| `source/mcp-process.ts` | mcp-server 子进程的启动 / 停止 / 状态 / 探活 |
| `source/main.ts` | 扩展主进程，消息入口 |
| `source/scene.ts` | 场景脚本（引擎通道：引擎 API、截图） |
| `source/panels/default/` | 控制台面板 |
| `mcp-server/index.js` | MCP 服务、工具路由和列表变更通知 |
| `mcp-server/tool-catalog.js`、`presets.json` | 工具定义与内置组合 |
| `source/preset-store.ts`、`source/preset-runtime.ts` | 共享配置、项目选择与工具权限 |

## 安全

- MCP HTTP 端点默认监听 `127.0.0.1`。浏览器客户端使用服务监听端口的本机回环来源，其他可信来源可通过 `COCOS_MCP_ALLOWED_ORIGINS` 配置。
- 内部桥只监听 `127.0.0.1`，拒绝带浏览器 Origin 的请求。`/health`、`/ops` 和 `/op` 均校验每次启动生成的 Bearer token。
- 可选 `COCOS_MCP_TOKEN` 为 MCP 端点本身加静态鉴权，缺失返回 401；
- 走消息通道的操作进入编辑器 undo 历史，误操作可撤销。

## 开发

```bash
npm install
npm run build        # 编译扩展到 dist/
npm run docs:tools   # 工具注册表有变更时，重新编译并同步中英文工具表
npm test             # 编译、检查工具表是否同步，并运行回归测试
```

- 改 `source/operations.ts`：桥按调用热加载最新 dist，无需重载扩展；
- 改主进程 / 面板 / 场景脚本：在面板点「重载扩展」；
- 改 `mcp-server/index.js`：用 `mcp_restart` 工具或面板重启进程；
- 自检可运行 `node mcp-server/index.js --check`，查看当前预设实际暴露的工具。
