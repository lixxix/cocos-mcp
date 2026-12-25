# 浏览器与调试工具

需要本机 Chrome、Node.js 20+ 和 playwright-core。浏览器驱动仅在启动预览时由扩展启动，基础场景编辑不需要浏览器。默认使用 PATH 中的 node 和本机 Chrome。若本机有多个版本，可在启动 Creator 前设置环境变量。

| 变量 | 用法 |
| --- | --- |
| `COCOS_MCP_NODE` | Node 可执行文件的完整路径 |
| `COCOS_MCP_CHROME` | 可选的 Chrome 可执行文件完整路径 |
| `COCOS_MCP_PLAYWRIGHT` | 可选的 playwright-core 模块目录。优先使用分发包附带的模块 |

## 启动预览

按实际环境选择一种调用。下文使用 MCP 工具名。每段 JSON 是工具的 arguments。把 `SESSION` 换成 `preview_start` 返回的 `sessionId`。

| 模式 | `preview_start` 参数示例 | 调试条件 |
| --- | --- | --- |
| Creator 浏览器 | `{"mode":"creator","width":840,"height":1330}` | 自动查当前工程端口。需要深度调试时显式传 `adapter:true` |
| 正式构建包 | `{"mode":"release","dir":"build/web-mobile","width":390,"height":844,"dpr":2,"mobile":true,"waitFor":"canvas"}` | 不注入调试脚本。只靠画布、输入、截图和日志进行外部测试 |
| 独立调试包 | `{"mode":"debug","dir":"build/cocos-mcp/BUILD_ID/debug","mobile":true}` | 校验调试清单的项目 ID、适配器路径和协议版本，再在临时浏览器会话激活 |

- Creator 自动发现失败时，可指定本机地址 `url`，例如 `http://127.0.0.1:7456/`。含凭据、查询参数、非本机来源的 URL 会被拒绝。自动发现的端口与手填端口不符时也会拒绝。脚本接入要求当前项目端口已确认且是预览首页。
- 构建包使用当前项目 `build/` 内的相对目录。临时静态服务只监听 127.0.0.1。浏览器阻止跨源请求，外部 CDN 或登录服务需改用本地测试资源。
- 默认 `waitFor:"scene"` 等待可读取的 Cocos 场景；`"canvas"` 只检查画布可见，`"page"` 只等页面载入。后两种模式下 `sceneReady` 可以是 null，游戏资源可能仍在加载。第三方页面或未暴露 cc 的包可先用 canvas 模式。
- 未接入脚本时，游戏行为的验证应依据画面与日志。运行时树和性能工具仅在对应引擎数据可读时提供信息。

## 输入与观测

`preview_input` 示例按游戏画布的相对位置触摸，并等待片刻再拖动。

```json
{
  "sessionId": "SESSION",
  "space": "normalized",
  "requestId": "start-1",
  "steps": [
    {"type":"tap","x":0.5,"y":0.94},
    {"type":"sleep","ms":600},
    {"type":"drag","x":0.4,"y":0.7,"toX":0.7,"toY":0.75,"ms":420,"steps":10,"touch":true}
  ]
}
```

左上角是坐标原点，下边界和右边界不含在范围内。

| `space` | 坐标含义 |
| --- | --- |
| `canvas` | 画布 CSS 像素，自动计入工具栏和留边，默认值 |
| `normalized` | 画布宽高比例，x 和 y 均在 [0,1) 内 |
| `buffer` | 画布渲染缓冲像素，按画布真实尺寸换算 |
| `viewport` | 整个浏览器视口的 CSS 像素，包含工具栏 |

其他步骤可用 `click`、`move`、`wheel`、`down`、`up`、`key`。滚轮增加 `deltaX` 和 `deltaY`，键盘传 `key` 和可选 `action`（press、down、up）。输入回执表示操作已注入，需继续确认游戏效果。

| 工具 | 主要参数与结果 |
| --- | --- |
| `preview_capture` | `target` 取 canvas 或 page。page 截可见视口。按 `maxW` 限制图片宽度，返回 JPEG、实测尺寸和裁剪区域 |
| `preview_wait` | `condition` 支持 scene、canvas、node、log、query、event。后四种指定 `name`。日志可设 `after`，查询和事件可设 `args`、`path` 与 `equals`。超时附最近状态、日志和失败截图 |
| `preview_tree` | 使用可选 `objectId` 或 `path`、`depth`、`limit` 读取节点，出现重名时用上层树的 ID 定位 |
| `preview_inspect` | 指定运行时 `objectId` 和可选 `fields`，例如 `["name","position","scale","components"]`。刷新、切场景后需重新获取 ID |
| `console_logs` | 浏览器来源为 browser、resource 和 pageerror。可用 `level`、`contains`、`after`、`limit` 筛选。editor 和 compile 从 project.log 读取，compile 按文本归类。两类游标分别以序号和字节计，使用各自的 `nextCursor` |
| `preview_metrics` | 指定 `durationMs`。采样浏览器 RAF 帧间隔，报告 P50、P95、最大值与可用的绘制调用数。RAF 帧率不能直接代表游戏逻辑更新频率 |
| `preview_stop` | 关闭指定会话拥有的浏览器与本地静态服务。空闲超过 15 分钟自动清理 |

## 项目自定义调试

适配器位于项目根 `mcp-debug/adapter.js`，应放在 `assets` 和 `build-templates` 外。默认关闭，只有显式启动配对的会话才加载。调试包仅供内部使用，激活标记不提供独立身份验证，请勿部署为线上游戏。

```js
(() => {
  if (window.__COCOS_MCP_PAIRED__ !== true) return;
  const empty = { type: 'object', properties: {}, additionalProperties: false };
  window.__COCOS_MCP_ADAPTER__ = {
    version: 1,
    queries: {
      state: {description: '读取示例状态', schema: empty, run: () => ({ready: true})}
    },
    actions: {},
    events: {}
  };
})();
```

- `debug_capabilities` 列出可用的 queries、actions、events、描述与参数约束。未配对时返回空清单和 `connected:false`。还可检查 `adapterLoaded`、`adapterRequests` 和 `connections`。
- `debug_query` 与 `debug_action` 只允许已声明的名称和 JSON 参数。每个声明提供 description、schema 和 run(args)，后者可返回 Promise。查询与事件应只读。事件通过轮询判断，返回可重复读取的标志或序号。
- 支持的参数声明为 object、array、integer、number、boolean、string 和 null，可限制 required、enum、const、数值范围、长度与数组项。未声明的字段和未知约束会被拒绝。
- 对有副作用的操作传入唯一 `requestId`。同一会话内重复相同请求返回原结果，复用 ID 更改参数会失败。若等待超时，先查询实际状态。切勿贸然换新 ID 重放操作。

```json
{"sessionId":"SESSION","name":"enterBoss","args":{"level":10},"requestId":"round-a"}
```

```json
{"sessionId":"SESSION","name":"trigger","args":{"pattern":"dragonBreath"},"requestId":"round-a-skill"}
```

```json
{"sessionId":"SESSION","condition":"query","name":"state","path":"warning","equals":true,"timeoutMs":2000}
```

这三段依次用于《墓廊守卫》示例中的 `debug_action`、`debug_action` 和 `preview_wait`。其他项目需先检查能力清单。

## 源码测试

在插件源码目录先编译。以下环境变量只控制测试，运行中不需要。真实浏览器样例覆盖触控、画布换算、动作重试、页面失效、日志和超时证据。

```powershell
npm run build
$env:COCOS_MCP_BROWSER_TEST = '1'
node --test tests/preview.test.js
```

另有《墓廊守卫》正式包的纯触控测试。用本机项目绝对路径和构建目录相对路径设置变量。截图及操作回执输出到项目的 `temp/mcp-blackbox`，人工核对菜单、选关、战斗、暂停、恢复与返回选项。

```powershell
$env:COCOS_MCP_CRYPTWARDEN_PROJECT = 'D:/path/to/project'
$env:COCOS_MCP_CRYPTWARDEN_RELEASE = 'build/web-mobile'
node --test tests/preview-release.test.js
```
