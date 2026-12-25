# cocos-mcp

**Local 1.2.2 release for Creator 3.8.8.** See the [63 tool schemas](mcp-server/tools.json), [operations guide](GUIDE.md) and [browser examples](browser/README.md).

The console offers six [presets](mcp-server/presets.json). Full mode starts with 63 tools. Inspection enables 12, 2D development 30, 3D development 36, runtime debugging 15, and build verification 7. Preview the tool count, compact JSON size and reduction relative to Full mode. These byte counts describe tool definitions. Token usage depends on the client and model.

English | [简体中文](./README.md)

A Cocos Creator 3.8 editor extension that turns the editor into an MCP (Model Context Protocol) service, so AI coding agents like ZCode / Claude Code can create nodes, attach components, bind `@property` references, save prefabs, import assets and capture the scene — **working in the editor like a human, instead of only generating code as text**.

The MCP protocol (JSON-RPC 2.0) is hand-written with zero third-party SDKs. Streamable HTTP by default, stdio compatible.

## Features

- **Editor tools** cover scene queries and creation, node editing, component attachment, Inspector-style reference binding in nested prefabs and batches, prefab saving, TypeScript script creation, asset import and deletion, scene capture, and project design resolution. Batch parameters can reference earlier results.
- **Message channel first**: operations go through `Editor.Message` and enter the editor's undo / dirty system, so they persist into scenes / prefabs normally;
- **Process management**: start / stop the mcp-server child process from the panel; it is recycled when the extension reloads;
- **Secure defaults**: both the MCP endpoint and the internal bridge listen on `127.0.0.1` only; the bridge uses a random port + random Bearer token; optional `COCOS_MCP_TOKEN` static auth.

## Requirements and installation

This local release targets Windows and Cocos Creator 3.8.8. Editor and MCP server commands retain their Node.js 16 minimum. The optional browser driver runs in a separate process and needs Node.js 20+ and Chrome. The distribution includes panel dependencies and Playwright Core.

Extract the `cocos-mcp` directory into the project's `extensions` directory and enable it in Creator. See the [guide](GUIDE.md) and the [browser reference](browser/README.md).

## Local upgrades

This distribution disables upstream self-updates. Extract a new copy outside the project. Run `node scripts/local-install.js <project> --check` from that copy to inspect the change set. Confirm the reviewed fingerprint when applying. Backups are kept under `build/mcp-backup` in the target project.

## Quick Start

### 1. Start the server

Open the panel via "Extension → Cocos MCP Console", keep the default port `3002`, click "Start MCP". Status refreshes every 2.5s; the child process is owned by the extension and survives panel close.

### 2. Connect an MCP client

ZCode / Claude Code style config:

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

### 3. Optional: enable auth

Set `COCOS_MCP_TOKEN=<random-string>` before starting, then add to the client config:

```json
"headers": { "Authorization": "Bearer <the same random string>" }
```

### Panel

- **Tool presets.** Select a preset and choose Apply. The new list takes effect immediately for direct calls and batch items. A disabled item rejects the whole batch before execution. HTTP and stdio clients can refresh on a list-change notification. Refresh manually or reconnect if the list stays stale.
- **Manage.** Search, select tools, save a copy, rename or delete a shared preset. The local user library lives in `~/.cocos-mcp/presets.json`. Each project keeps its confirmed copy in `profiles/cocos-mcp/active.json` until someone explicitly applies an update. Deleting a shared preset preserves that copy.

- **MCP Server card**: start / stop / custom port, shows endpoint and pid; instances left over from an editor restart are reported as external;
- **Version & Update** displays the local release version and points to local upgrades.
- **Reload Extension**: one-click reload after changing extension code.

## Tool Overview

This is the full catalog. Use `tools/list` for the active project's current tools.

<!-- tool-catalog:start -->

63 MCP tools, including 61 editor operations and 2 built-in tools.

| Group | Tools |
|---|---|
| Scenes | `scene_capture` `scene_close` `scene_create` `scene_open` `scene_reopen` `scene_save` `scene_script_demo` `scene_script_info` `scene_status` `scene_tree` `scene_validate` |
| Nodes and components | `node_add_component` `node_align` `node_bind_property` `node_create` `node_create_component_msg` `node_create_prefab` `node_debug` `node_delete` `node_get_bounds` `node_list_components` `node_move` `node_move_engine` `node_remove_component` `node_reparent` `node_set_property` `node_set_property_engine` `node_set_transform` `node_snap_ground` |
| Prefabs | `prefab_inspect` `prefab_open` |
| Scripts | `script_create` `script_list` |
| Assets | `asset_delete` `asset_import` `asset_inspect` `asset_list` |
| Project | `project_set_design_resolution` |
| Editor | `editor_info` |
| Batch | `batch_run` |
| MCP server | `mcp_restart` `mcp_status` |
| 3D models | `model_inspect` |
| Camera | `camera_frame_target` |
| Animation | `animation_preview` |
| Materials | `material_inspect` |
| Browser sessions | `preview_capture` `preview_input` `preview_inspect` `preview_metrics` `preview_start` `preview_stop` `preview_tree` `preview_wait` |
| Project adapter | `debug_action` `debug_capabilities` `debug_query` |
| Logs | `console_logs` |
| Web Mobile builds | `build_status` `build_verify` `build_web_mobile` |
| Built-in | `bridge_status` `conventions` |

<!-- tool-catalog:end -->

Full parameter reference and the `node_set_property` path syntax: [mcp-server/README.md](./mcp-server/README.md).

## Architecture

```
MCP client (ZCode / Claude Code …)
   │  Streamable HTTP · JSON-RPC 2.0 · http://127.0.0.1:3002/mcp
   ▼
mcp-server (standalone Node process, lives in mcp-server/)
   │  HTTP 127.0.0.1:<random port> + Bearer token (port file <project>/temp/cocos-mcp/bridge.json)
   ▼
Extension bridge, bridge.ts (inside the editor main process)
   │  Editor.Message (enters the undo system)
   ▼
scene / asset-db (Cocos Creator)
```

| Module | Role |
|---|---|
| `source/operations.ts` | Operation catalog: every capability (name / schema / run); one op maps to one MCP tool |
| `source/bridge.ts` | Local HTTP bridge: random port + token, translates tool calls into operations |
| `source/mcp-process.ts` | Start / stop / status / probe of the mcp-server child process |
| `source/main.ts` | Extension main process, message entry |
| `source/scene.ts` | Scene script (engine channel: engine APIs, capture) |
| `source/panels/default/` | Console panel |
| `mcp-server/index.js` | MCP transport, routing and list-change notifications |
| `mcp-server/tool-catalog.js` and `presets.json` | Tool definitions and built-in combinations |
| `source/preset-store.ts` and `source/preset-runtime.ts` | Shared library, project settings and tool access checks |

## Security

- The MCP HTTP endpoint binds to `127.0.0.1` by default. Browser clients can use a loopback origin on the listening port. Set `COCOS_MCP_ALLOWED_ORIGINS` to allow additional trusted origins.
- The internal bridge binds to `127.0.0.1`, rejects requests carrying a browser Origin, and requires its per-start Bearer token on `/health`, `/ops`, and `/op`.
- Optional `COCOS_MCP_TOKEN` adds static auth to the MCP endpoint itself (401 when missing);
- Message-channel operations enter the editor undo history.

## Development

```bash
npm install
npm run build        # Compile the extension into dist/
npm run docs:tools   # Rebuild and refresh both tool tables after changing the registry
npm test             # Compile, check the tool tables, and run the regression tests
```

- Changed `source/operations.ts`: the bridge hot-loads the latest dist per call — no extension reload needed;
- Changed main process / panel / scene script: click "Reload Extension" in the panel;
- Changed `mcp-server/index.js`: use the `mcp_restart` tool or restart from the panel;
- Run `node mcp-server/index.js --check` to see the active tool list.
