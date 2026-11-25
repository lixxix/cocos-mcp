# cocos-mcp

English | [简体中文](./README.md)

A Cocos Creator 3.8 editor extension that turns the editor into an MCP (Model Context Protocol) service, so AI coding agents like ZCode / Claude Code can create nodes, attach components, bind `@property` references, save prefabs, import assets and capture the scene — **working in the editor like a human, instead of only generating code as text**.

The MCP protocol (JSON-RPC 2.0) is hand-written with zero third-party SDKs. Streamable HTTP by default, stdio compatible.

## Features

- **Editor tools** cover scene queries and creation, node editing, component attachment, Inspector-style reference binding in nested prefabs and batches, prefab saving, TypeScript script creation, asset import and deletion, scene capture, and project design resolution. Batch parameters can reference earlier results.
- **Message channel first**: operations go through `Editor.Message` and enter the editor's undo / dirty system, so they persist into scenes / prefabs normally;
- **Process management**: start / stop the mcp-server child process from the panel; it is recycled when the extension reloads;
- **AI conventions injection**: one click writes the design guideline into the project root `AGENTS.md` (idempotent anchor merge, user content untouched); a matching `conventions` tool is exposed over MCP;
- **Secure defaults**: both the MCP endpoint and the internal bridge listen on `127.0.0.1` only; the bridge uses a random port + random Bearer token; optional `COCOS_MCP_TOKEN` static auth.

## Requirements

- Cocos Creator **3.8.8+**
- Node.js **>= 16** (runs the mcp-server child process, installs panel deps)

## Install

```bash
# 1. Put it into your Creator project (git clone or download the zip)
git clone https://github.com/<your-name>/cocos-mcp.git <your-project>/extensions/cocos-mcp

# 2. Install the panel runtime dependency (just fs-extra)
cd <your-project>/extensions/cocos-mcp
npm install --production
```

The compiled output `dist/` is committed, so **no npm run build is needed**. Open the project in Cocos Creator and enable cocos-mcp in "Developer → Extension Manager". (Without step 2 the main process still works, but the panel fails to load due to missing fs-extra.)

## Self-Update

The "Version & Update" section in the panel can check for new versions and update in one click. The update source is configured in the extension's `package.json` under the `update` field:

```json
"update": {
    "repo": "owner/cocos-mcp",        // GitHub repo (owner/repo), empty = update check disabled
    "branch": "main",                 // branch to update from
    "subdir": "extensions/cocos-mcp"  // subdirectory of the extension inside the repo; "" if the repo root is the extension
}
```

How it works:

- **Check**: compares the local version against the branch's `package.json` on `raw.githubusercontent.com`; results are cached for 1 hour (checked automatically when the panel opens, or on demand via the button);
- **One-click update**: downloads the branch zip → extracts with System32 bsdtar / PowerShell → verifies the version is not older → replaces the extension directory (the old directory is renamed to a sibling `.cocos-mcp.bak-<timestamp>`; if the directory is locked it falls back to in-place overwrite) → reloads the extension automatically;
- MCP Server is stopped before the update; after it finishes, click "Start MCP" in the panel again.

To release a new version: change code → bump `version` in `package.json` → `npm run pack:zip` (rebuilds first, then produces `release/cocos-mcp-v<version>.zip` containing a single `cocos-mcp/` folder with the compiled output and the production dependency closure — users just extract it into `<project>/extensions/`) → push to the configured branch. **The branch push is what drives auto-updates for existing users**; the zip can be attached to a GitHub Release for first-time manual installs.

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

- **MCP Server card**: start / stop / custom port, shows endpoint and pid; instances left over from an editor restart are reported as external;
- **Write AGENTS.md**: idempotently writes `mcp-server/conventions.md` into the project root `AGENTS.md`;
- **Version & Update**: shows current / latest version, highlights when an update is available, one-click update with automatic extension reload (see "Self-Update");
- **Reload Extension**: one-click reload after changing extension code.

## Tool Overview

<!-- tool-catalog:start -->

36 MCP tools, including 34 editor operations and 2 built-in tools.

| Group | Tools |
|---|---|
| Scenes | `scene_capture` `scene_close` `scene_create` `scene_open` `scene_reopen` `scene_save` `scene_script_demo` `scene_script_info` `scene_status` `scene_tree` |
| Nodes and components | `node_add_component` `node_bind_property` `node_create` `node_create_component_msg` `node_create_prefab` `node_debug` `node_delete` `node_list_components` `node_move` `node_move_engine` `node_remove_component` `node_set_property` `node_set_property_engine` |
| Prefabs | `prefab_open` |
| Scripts | `script_create` `script_list` |
| Assets | `asset_delete` `asset_import` `asset_list` |
| Project | `project_set_design_resolution` |
| Editor | `editor_info` |
| Batch | `batch_run` |
| MCP server | `mcp_restart` `mcp_status` |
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
| `source/agents-md.ts` | Idempotently writes the conventions guideline into the project root AGENTS.md |
| `source/main.ts` | Extension main process, message entry |
| `source/scene.ts` | Scene script (engine channel: engine APIs, capture) |
| `source/panels/default/` | Console panel |
| `mcp-server/index.js` | MCP server: protocol implementation + tool routing; runs without the bridge (built-in tools only) |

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
- Self-check: `node mcp-server/index.js --check` (prints transport mode, bridge status and the full tool list).
