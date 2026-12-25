# Cocos MCP 1.1.0 · Creator 3.8.8 使用指南

本地定制版增加 27 个工具，扩展后共有 63 个。现有项目可继续使用旧接口。验证环境为 Windows 和 Creator 3.8.8。其他版本需要单独核对场景、预制体和构建接口。

## 安装、升级与恢复

**首次安装**　完整 ZIP 含编译产物、面板依赖和 Playwright Core。解压到项目的 `extensions/cocos-mcp`，在扩展管理器中启用插件。打开「扩展 → Cocos MCP 控制台」，启动服务。默认 HTTP 地址为 `http://127.0.0.1:3002/mcp`。同一机器有多个项目时使用不同端口。stdio 客户端可在插件目录运行 `node mcp-server/index.js --stdio`。

**升级已有项目**　将新包解压到目标工程以外的独立位置。在该副本的 cocos-mcp 目录执行以下命令。先检查目标工程与变更列表。使用检查结果中的 fingerprint 执行安装，保留返回的 backupId。

```powershell
node scripts/local-install.js "D:\cocos\MyProject" --check
node scripts/local-install.js "D:\cocos\MyProject" --apply=检查返回的指纹
node scripts/local-install.js "D:\cocos\MyProject" --restore=需要恢复的备份ID
```

第三条仅在回退时使用。安装前会在目标工程 `build/mcp-backup/<backupId>` 保存受影响的原文件和清单。备份失败、变更清单过期、文件被再次编辑都会阻止覆盖。安装中断时只恢复当前安装已写且未再次被编辑的文件。回退后可能留下空目录。本地版关闭了面板的远程覆盖更新。

**重载**　保存当前工作后在扩展管理器中停用再启用插件。也可以用 `mcp_restart` 显式传入 `{"reloadExtension":true}`，仅重载当前工程安装的插件。该操作会关闭已有会话，等待连接恢复后重新读取 `editor_info` 和工具清单。客户端若缓存了旧清单，需要重新连接。独立启动的外部 MCP 进程需单独重启。

## 使用建议

1. 调用 `editor_info` 和 `scene_status`，确认项目路径、编辑器版本、当前文档与未保存状态。需要限制写入目标时，把 `scene_status` 返回的整个 `guard` 放进操作参数。文档切换后重新取得，勿把旧场景 UUID 用作运行时对象 ID。
2. 用 `scene_tree` 传 `{"structured":true,"depth":2,"limit":100}` 查看结构。用 `asset_import` 刷新直接写盘的资源，用 `asset_inspect` 查询子资源和注册状态，`probe:true` 验证预制体可实例化。导入 GLB 先查看 `model_inspect` 的 `url` 模式，再用 `node` 模式核对实例。
3. `node_create` 省略父级或传 `@root` 放到当前文档根。仅 `@selection` 使用选中项。无效父级会报错。对空节点使用 `mode: "3d"` 或 `"2d"`，模板保留自身组件。指定 `key` 时会记录对象身份，重复执行核对后复用。删除 temp 后这些记录会丢失，遇到同名冲突请用 UUID 核对。
4. `node_reparent` 配合 `keepWorldTransform: true` 修改父级。`node_bind_property` 优先使用组件实例 UUID，也支持明确的 CID、类名或索引。多个同类组件不能仅凭类名定位。严格检查可传 `verify:true`。
5. `scene_validate` 只读检查层级与预期引用。可选 `scanAssets:true` 核对已保存的直接依赖。保存和重开时用 `scene_save`、`scene_reopen` 的 `verify:true` 和 `expect` 验证磁盘状态及实际文档。在普通场景运行，避免把别的未保存编辑一起写入磁盘。
6. `prefab_inspect` 用 `node` 或 `asset` 查询关联与覆盖情况。GLB 自带预制体优先另存为普通 Prefab。嵌套或带覆盖关系的资产，无法验证无损覆盖时先保留原件。

### 批量装配

先把下列参数传给 `batch_run`。检查结果后移除 `dryRun`，用同一 `operationId` 提交。批次内部操作名使用点号形式，批次外使用 MCP 工具名。

```json
{
  "dryRun": true,
  "operationId": "sample-layout-1",
  "items": [
    {"op":"node.create","params":{"name":"Stage","parent":"@root","mode":"3d"}},
    {"op":"node.create","params":{"name":"Hero","parent":"$0.uuid","builtin":"3d/Cube"}},
    {"op":"node.create","params":{"name":"HUD","parent":"@root","builtin":"ui/Canvas"}}
  ]
}
```

预检中的 deferred 表示需等前一步产生对象后再核验。安全重试适用于支持的节点写入及只读操作，参数或对象身份改变时必须核对现场。默认遇错停止并保留已完成结果。可选 `rollbackOnError:true` 仅用于支持的普通节点属性写入，恢复前比较当前值，跨资源批次不提供原子撤销。

## 三维编辑

| 工具 | 参数示例或检查内容 |
| --- | --- |
| `node_get_bounds` | `{"node":"World/Knight","space":"world"}`。查看 ready、采样帧、各渲染器和尺寸。骨骼动画会影响包围盒。 |
| `node_set_transform` | `{"node":"World/Knight","space":"local","position":{"x":0,"y":1,"z":0},"dryRun":true}`。欧拉角使用度，不能同时传入四元数。 |
| `node_snap_ground` | `{"node":"World/Knight","groundY":0,"offset":0}`。按世界包围盒最低点贴指定水平面。 |
| `node_align` | `{"nodes":["A","B","C"],"axis":"x","mode":"distribute","gap":0.25}`。间隔按模型边界计算。 |
| `camera_frame_target` | `{"camera":"Main Camera","node":"World/Knight","aspect":0.5625,"padding":0.1}`。按现有朝向调整机位，场内遮挡另看截图。 |
| `material_inspect` | `{"node":"World/Knight","recursive":true}`。读取材质、覆盖与贴图。持久修改用已有组件属性与绑定工具，避免直接改共享资源。 |
| `animation_preview` | `{"node":"World/Knight","clip":"Run","time":0.25,"action":"sample"}`。纯模型临时副本支持 play、pause、status 和 stop，60 秒无操作后回收。带业务脚本、嵌入播放器或外部挂点的复杂模型请用实际运行预览。 |
| `scene_capture` | `{"camera":"Main Camera","width":432,"height":768}`。不指定相机时沿用 Canvas。多相机合成画面用 `preview_capture`。 |

贴地、排列和自动取景默认预演，传 `dryRun:false` 提交。直接变换默认提交，传 `dryRun:true` 可先检查。灯光使用 `node_list_components` 确认索引，再通过 `node_set_property` 调整照度或颜色并回读。持久绑定和运行时材质可能不同。

## 浏览器与项目专用调试

详见 [输入、查询、动作及会话说明](browser/README.md)。基础插件可独立工作。运行预览需要 Node.js 20+ 和 Chrome，可设置 `COCOS_MCP_NODE` 和 `COCOS_MCP_CHROME`。Playwright Core 保存在 `browser/node_modules`。从源码安装若不带此依赖，可以在独立目录安装兼容版本并设置 `COCOS_MCP_PLAYWRIGHT` 为模块目录。

项目可在 `mcp-debug/adapter.js` 提供自定义动作，放在 assets、build-templates 和插件目录之外。只在已确认的本机 Creator 预览中显式传 `adapter:true` 或在独立调试包中使用。测试驱动只接受项目声明的动作名和参数，调试脚本本身属于受信任项目代码。独立调试包仅供内部使用，不要当作正式包外发。

## Web Mobile

- `build_web_mobile` 的 `mode: "release"` 为默认。需要独立调试副本时用 `{"mode":"both","scene":"db://assets/Mixed.scene","orientation":"auto"}`，存在多个场景时指定入口。也可传 `{"mode":"both","fromBuild":"build/web-mobile"}` 处理已有正式包。
- 使用 `build_status` 传入 `buildId` 和可选的 `after` 查询进度与日志。输出在 `build/cocos-mcp/<buildId>/`，包含目录、ZIP、文件清单。完整构建通过本机 Creator 命令行在项目的临时副本中运行，使用已保存的 assets、settings、build-templates 和 tsconfig.json。依赖额外原生插件、自定义构建钩子或外部目录的工程建议先自行构建，再通过 `fromBuild` 检查。
- `build_verify` 传 `{"buildId":"任务ID","runtime":true}` 同时检验文件清单、ZIP、正式包隔离、调试接入与浏览器启动。仅静态验证时 `isolationPassed` 不标记为通过。隔离检查覆盖已知标识、文件和实际加载行为，正式发版前仍需核对业务资源及玩家流程。
- CLI 也可用 `node scripts/web-mobile.js --project=工程目录 --mode=both --fromBuild=build/web-mobile`。完整编译时移除 fromBuild，指定 `--creator=Creator可执行文件` 和必要的 `--scene=db://assets/Mixed.scene`。CLI 重新验证用 `--verify=任务ID`。

## 测试

源码版在插件目录执行 `npm test`。设置 `COCOS_MCP_BROWSER_TEST=1` 开启真实浏览器样例。项目专用的纯触控回归需额外指定 `COCOS_MCP_CRYPTWARDEN_PROJECT` 和相对路径 `COCOS_MCP_CRYPTWARDEN_RELEASE`。实际 Creator 验收使用独立 McpLab 工程，见其说明。发行 ZIP 只带运行所需文件，源码与测试单独交付。
