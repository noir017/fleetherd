# 网关插件

[English](../gateway-plugins.md) | 简体中文

网关插件作为独立的本地进程运行，通过标准输入输出（stdio）JSON-RPC 与 `fleetherd` 通信。它与[网页端插件](webui-plugins.md)（`fleetherd-plugin.json`）相互独立；同一个插件目录里可以同时放两份清单，互不影响。

## 配置与信任

网关插件**默认关闭**。登记位置在 `config.yaml` 最外层的 `plugins:` 列表（独立于 `platforms.<网页实例>.plugins`）：

```yaml
plugins:
  # 按名字启用随包官方插件（位于 dist/gateway-plugins/<id>/linux-<arch>/）
  - id: iteration
    enabled: true
  # 按目录路径启用本地或第三方插件
  - path: /opt/fleetherd-plugins/demo
    enabled: true
```

- **两种写法（`id` 或 `path`）**：每条配置必须在 `id`（随包官方插件名，按本机架构从 `dist/gateway-plugins/<id>/linux-<amd64|arm64>/` 查找）与 `path`（本地插件目录路径）之间二选一，同时填写或都不填会在配置校验阶段直接报错。随包插件走与 `path` 完全相同的禁放目录、清单、版本与重复标识校验，且清单中的 `id` 必须与所写一致。
- **如何启用**：直接在 `config.yaml` 中填写 `id` 或 `path` 以及布尔值 `enabled: true`，然后执行 `/reload`（或 `fleetherd reload`）。字符串 `"true"`、环境变量展开 `${VAR}` 或拼错成 `enable` 都会在配置校验阶段直接报错。
- **如何关闭**：将 `enabled` 设为 `false`、省略 `enabled`（默认 `false`）或删除该条目后重载。未启用的条目不会读取目录，也不会占用插件 `id`。
- **只能通过 `config.yaml` 变更**：`/setting plugins` 会被点名拒绝，没有网页路由、反向命令或 MCP 工具可以安装或启用插件。
- **禁放目录**：已启用的插件若位于任意网页端实例的 `files.roots`、任意本机智能体的 `cwd` 或 `~/.fleetherd/agents/<id>` 内（含软链接绕入），一律拒绝。单个无效或不兼容条目不影响其他插件，也不阻止网关启动。
- **重复标识**：两个已启用条目的 `id` 相同时，先写的生效，后写的被拒绝。
- **信任意味着什么**：启用网关插件等同于信任它以运行 `fleetherd` 的操作系统账户身份执行代码；独立进程只隔离崩溃，挡不住它读写该账户的文件和访问网络。`fleetherd doctor` 会列出所有登记条目、状态与这条安全提示。

## 生命周期、更新、环境变量与日志

- **什么时候启动和停止**：平台与 IPC 服务启动后，网关会异步启动已启用的插件，单个插件启动慢或失败不会阻塞网关及其他插件。执行 `/reload`（或发送 `SIGHUP`）时，网关会重新校验全部条目（包括新加入的智能体 `cwd` 或网页端 `files.roots`），启动新启用的插件，停掉已移除、关闭或新被拒绝的插件，未变化的插件保持运行。网关停机（`SIGTERM`/`SIGINT`）时，所有插件与其余收尾并行停止（依次发送 `protocol.shutdown`、`protocol.exit`，超时后发 `SIGTERM` 与 `SIGKILL`）。重启交接不携带插件：旧进程停掉插件，新进程重新启动。
- **换了新版怎么生效**：在磁盘上替换插件清单或入口文件后执行 `/reload`（或 `fleetherd reload`）。网关检测到插件目录、清单内容、入口路径，或入口文件的修改时间与大小发生变化时，会先停掉旧进程并确认退出，再启动新进程；未变化的插件保持原 PID 不重启。
- **插件能看到哪些环境变量**：插件不继承网关完整的 `process.env`，只收到最小白名单：`PATH`、`HOME`、`USER`、`LOGNAME`、`SHELL`、`LANG`、`LANGUAGE`、`TZ`、`TMPDIR` 与 `LC_*`（Windows 另含 `SystemRoot`、`ComSpec`、`PATHEXT`、`TEMP`、`TMP`、`USERPROFILE`、`APPDATA`、`LOCALAPPDATA`）。在 `config.yaml` 中通过 `${VAR}` 引用的秘密变量会被剔除，会话令牌与无关密钥不会传给插件。
- **日志在哪看**：插件的 `stderr` 输出与生命周期日志均会先脱敏，再以 `[plugin:<id>]` 前缀写入网关日志，可在终端标准输出以及 `<configDir>/logs/` 下的网关日志文件中查看。

## 清单格式（`fleetherd-gateway-plugin.json`）

每个网关插件目录根下必须有 `fleetherd-gateway-plugin.json`。校验采用严格模式：任意层级出现未知字段都会报错；清单文件本身与声明的入口文件都必须是位于插件目录内的普通文件（指向目录外的软链接会被拒绝）。

### 最小示例

```json
{
  "id": "example-gateway",
  "name": "Example Gateway Plugin",
  "version": "0.1.0",
  "apiVersion": 1,
  "entry": {
    "runtime": "node",
    "path": "dist/index.mjs"
  }
}
```

### 完整示例

```json
{
  "id": "example-gateway",
  "name": "Example Gateway Plugin",
  "version": "1.2.0",
  "apiVersion": 1,
  "engines": {
    "fleetherd": ">=4.1.0 <5.0.0"
  },
  "entry": {
    "runtime": "exec",
    "path": "bin/plugin",
    "args": ["--stdio"]
  },
  "activation": ["onStartup"],
  "capabilities": {
    "required": ["events.subscribe", "history.read"],
    "optional": ["commands.register"]
  },
  "contributes": {
    "settings": [
      {
        "key": "poll.interval_sec",
        "title": "轮询间隔（秒）",
        "description": "每隔多久检查一次更新。",
        "group": "巡检与通知",
        "type": "integer",
        "default": 60,
        "min": 10,
        "max": 3600
      },
      {
        "key": "mode",
        "title": "运行模式",
        "type": "string",
        "default": "balanced",
        "enum": ["quiet", "balanced", "verbose"]
      },
      {
        "key": "api.token",
        "title": "外部 API 令牌",
        "type": "string",
        "secret": true
      },
      {
        "key": "auto.retry",
        "title": "自动重试",
        "type": "boolean",
        "default": true
      }
    ],
    "commands": [
      {
        "id": "brief.now",
        "title": "立即生成简报",
        "description": "马上汇总近期动态。"
      }
    ]
  },
  "services": {
    "provides": [
      {
        "id": "notes.store",
        "version": "1.2.0",
        "title": "笔记存储",
        "actions": [
          { "id": "get", "title": "读取笔记", "effect": false },
          { "id": "put", "title": "保存笔记", "effect": true }
        ],
        "events": [
          { "id": "changed", "title": "笔记已变更" }
        ]
      }
    ],
    "uses": [
      {
        "id": "search.index",
        "version": "^1.0.0",
        "optional": true,
        "actions": ["query"],
        "events": ["reindexed"]
      }
    ]
  }
}
```

## 字段说明

| 字段 | 必填 | 说明 |
|---|---|---|
| `id` | 是 | 插件唯一标识，需满足 `^[a-z][a-z0-9-]{1,40}$`，不能与保留的内置标识（`topics`、`topic`、`history`、`schedules`、`reviews`、`skills`、`notifications`、`settings`、`changes`、`files`、`terminal`、`reader`、`status`、`palette`）冲突，也不能与同一批中的其他插件重复。 |
| `name` | 是 | 非空显示名称。 |
| `version` | 是 | 符合 SemVer 2.0.0 格式的插件版本号（如 `1.0.0`、`0.2.0-beta.1`）。 |
| `apiVersion` | 是 | 正整数协议大版本，本版只支持 `1`。 |
| `engines.fleetherd` | 否 | 兼容的网关版本范围：由空格分隔的一个或多个比较器（`>=`、`<` 或 `^` 紧跟完整的三段 `major.minor.patch` 版本号），所有条件须同时满足。 |
| `entry.runtime` | 是 | 入口启动方式：`"exec"`（直接执行）或 `"node"`（使用网关自带的 Node.js 运行）。 |
| `entry.path` | 是 | 指向插件目录内普通文件的相对 POSIX 路径（禁止前导 `/`、`..`、`\`、通配符，以及指向目录外的软链接）。 |
| `entry.args` | 否 | 传给入口进程的固定字符串参数数组。不接受 shell 命令行字符串。 |
| `activation` | 否 | 非空、无重复的激活条件数组。v1 仅支持 `"onStartup"`。 |
| `capabilities.required` | 否 | 插件必需的能力名数组，无重复，格式为 `^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$`。清单校验只检查写法，网关是否支持在握手阶段协商。 |
| `capabilities.optional` | 否 | 同格式的可选能力名数组，无重复，且不能与 `required` 中的能力重叠。 |
| `contributes.settings` | 否 | 声明式设置数组，每项 `key`（`^[a-z][a-z0-9._-]{0,63}$`）须唯一，详见下表。 |
| `contributes.commands` | 否 | 命令声明数组，每项包含唯一 `id`（`^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$`）、必填 `title` 和可选 `description`。 |
| `services.provides` | 否 | 插件对外提供的服务数组，每项包含唯一 `id`（小写点分段，不允许大写或空格）、完整 SemVer `version`、非空 `title`，以及可选的 `actions`（唯一 `id`、`title`、布尔值 `effect` 表示是否有副作用）和 `events`（唯一 `id`、`title`）。 |
| `services.uses` | 否 | 插件要发现和使用的服务数组，每项包含唯一 `id`、版本范围 `version`（同 `engines.fleetherd` 语法）、可选布尔值 `optional`，以及可选的唯一 `actions` / `events` 标识列表。在 `config.yaml` 中启用插件即信任其清单声明：写明的才可见可用，没写的一律不可见。 |

### 插件间服务声明（`services`）

- **可见范围**：插件只能发现自己清单 `services.uses` 中写明的服务；未声明的服务在 `services.list` 查询和 `gateway.services` 事件中均完全不可见。
- **同名冲突**：两个已启用插件提供同一个服务 `id` 时，按 `config.yaml` 顺序先写的生效，后写的不登记并在 `fleetherd doctor` 与网页插件详情页中给出冲突诊断。
- **启动顺序与重载**：必需服务缺少提供方不会阻止插件启动，互相依赖的插件无论先后都能正常启动。运行中修改磁盘上的清单需等待 `/reload` 后才会更新服务目录。

### 声明式设置（`contributes.settings[]`）

每条设置包含 `key`、`title`、可选 `description`、可选 `group`（1 到 40 个字的分组显示名；省略时归入「基础设置」，同组内按清单声明顺序排列）、可选 `secret`（`boolean`）和 `type`：

| `type` | 允许的附加字段 | 约束 |
|---|---|---|
| `"string"` | `default`（`string`）、`enum`（`string[]`） | `enum` 须非空且无重复；若设了 `default` 和 `enum`，`default` 必须在 `enum` 内。 |
| `"number"` | `default`（`number`）、`min`（`number`）、`max`（`number`）、`enum`（`number[]`） | 仅接受有限数值；`min <= max`；`enum` 无重复且均在 `[min, max]` 内；`default` 须满足 `[min, max]` 和 `enum`。 |
| `"integer"` | `default`（`integer`）、`min`（`integer`）、`max`（`integer`）、`enum`（`integer[]`） | 同 `"number"`，且全部值须为整数。 |
| `"boolean"` | `default`（`boolean`） | 不允许 `min`、`max` 或 `enum`。 |
| `"list"` | `itemTitle`（`string`）、`keyField`（`string`）、`fields`（字段数组） | 顶层不可设 `secret: true`；每项上限 50 条，不允许列表套列表。`fields` 中每项含 `key`、`title`、可选 `description` / `required` / `secret` / `default` 及 `type`（`"string"` / `"number"` / `"integer"` / `"boolean"` / `"host"`），标量复用上表 `min` / `max` / `enum` 规则；`keyField` 须指向 `fields` 中某个非秘密的 `"string"` 必填字段，且同一列表内值唯一；`"host"` 引用 `config.yaml` 中 `hosts:` 的主机 ID（留空表示网关本机），不可设 `secret: true`。 |

## 运行参数存储、秘密项与即时生效

- **参数存在哪**：插件运行参数独立保存在 `<configDir>/plugin-settings.json`（权限 `0600`），不写入 `config.yaml`；`config.yaml` 只控制登记哪些插件以及是否启用。每个插件各自维护从 `0` 开始递增的版本号 `revision` 和修改过的值，未修改的项直接使用清单默认值，不写入文件。若参数文件损坏，网关会先将其挪开保留为 `plugin-settings.json.damaged-<时间戳>`（`0600`），记录日志后按默认值正常启动。
- **校验与升级兼容**：保存前先核对 `revision`（不匹配时拒绝并返回当前版本号），再逐项按清单声明校验类型、范围与枚举（列表项报错精确到路径，如 `connections[2].url`，并校验 `keyField` 唯一性、条数上限 50 与 `"host"` 主机存在性）；任意一项不合格或包含未声明键（包括 `path`、`enabled`、`entry`、能力名等）都会整次拒绝，文件保持不变。若清单升级导致旧值或旧字段不再合法，或某项引用的主机日后从 `config.yaml` 中被移除，网关均会保留文件中的旧值并在设置视图中逐项标出。
- **秘密怎么配**：标记了 `"secret": true` 的设置（含列表项内的秘密字段）不接受明文，必须写成环境变量引用 `{ "$env": "ENV_VAR_NAME" }`（变量名须匹配 `^[A-Z_][A-Z0-9_]*$`）。实际值从 `<configDir>/.env` 或进程环境读取，取到后立即加入网关脱敏表，不会出现在文件、视图、报错或日志中。环境变量未设置时，视图会标明具体哪条或哪一项的哪个字段未设置，下发给插件时省略该字段。
- **什么时候生效**：插件启动时，解析后的有效参数会随 `protocol.initialize` 的 `config` 传入；运行中保存修改后，网关向插件发送 `settings.changed`（`{ revision, values }`）请求，无需重启进程：
  - 插件返回 `{}`：已保存并即时生效（原 PID 不变）。
  - 插件返回 `-32602`（`INVALID_PARAMS`）：自动恢复旧值并再次递增 `revision` 写盘，同时返回脱敏并截短后的插件说明。
  - 插件返回 `-32601`（`METHOD_NOT_FOUND`）：插件不支持热更新，已保存，下次启动生效。
  - 插件未运行、断线或超时：已保存（超时时明确提示「已保存，未确认生效」，必要时可重启插件）。
- **与 `/reload` 的关系**：`/reload` 只重读 `config.yaml` 和 `.env`，不会冲掉 `plugin-settings.json`；若 `.env` 中的秘密变量发生变化，网关会自动将最新解析值通过 `settings.changed` 推送给运行中的插件，不重启进程。
- **清单校验顺序**：校验先检查 `apiVersion`，再检查 `engines.fleetherd`（不兼容时同时写明需要的版本范围与当前网关版本），最后才按严格模式检查其余字段；未声明 `engines` 但遇到未知字段时，会拒绝并提示可能是网关版本过旧。

## 协同示例插件

## 会话动作与 MCP 工具暴露

插件可以直接向网关驱动的智能体会话（本地与远端主机均支持）暴露动作，启用插件即信任，不弹人工确认卡片：

- **CLI 入口（`fleetherd plugin-call`）**：在清单中声明 `capabilities.required: ["sessions.actions"]` 与 `contributes.sessionActions: [{ id, title }]`。智能体通过自身会话令牌执行 `fleetherd plugin-call <plugin> <action> [<json> | -]`，网关在发往插件的 `sessions.call` 中自动注入真实会话身份（`conversation`、`platform`、`agent` 及可选 `topic`、`host`、`cwd`），绝不信任调用方传入的上下文。外部 MCP 调用方禁止调用 `plugin-call`。
- **可选 MCP 工具暴露（`contributes.tools`）**：插件还可声明 `contributes.tools[]`（`{ name, description, action, inputSchema }`），其中 `action` 必须指向 `contributes.sessionActions` 中已声明的 ID，`inputSchema` 须符合严格 JSON Schema 子集（顶层 `type: "object"`，属性仅支持 `string`/`number`/`integer`/`boolean` 及可选 `enum`、`required`、`additionalProperties`；`array`、嵌套 `object`、`null`、`$ref`、`oneOf`/`anyOf`/`allOf`、`patternProperties` 在加载清单时直接拒绝）。
- **命名与重名规则**：已启用且运行中的插件工具会出现在 `fleetherd mcp` 的 `tools/list` 中，命名为 `<plugin>_<tool>`（`<plugin>` 中的 `-` 转为 `_`）。内置原生工具（`send_file`、`schedule`、`skills`）永远优先；插件之间按 `config.yaml` 排列顺序，先声明者优先，后声明的重名工具会被省略并在插件详情视图给出提示。
- **上下文开销与延迟加载**：插件工具刻意不加 `_meta["anthropic/alwaysLoad"]`（仅 3 个原生工具保留），让 Claude Code / Codex 等 harness 按需延迟加载。基于真实 `fleetherd mcp` `tools/list` 实测：增加 1 个典型的双参数插件工具约增加 **267 字节**（约 70 tokens）；无插件暴露工具时，`tools/list` 输出与之前逐字节一致。
- **容错与适用范围**：`tools/call` 会按 `inputSchema` 校验参数、走同一 `sessions.call` 链路，文本输出上限 **64 KiB**（UTF-8，超出附带截断说明）；参数错误、插件拒绝、超时或会话中途停用插件均返回 `isError: true` 给模型阅读修正，不会打断会话。注意：`connect` 智能体不走 `fleetherd mcp`，不受此机制影响。

仓库内置一对可独立复制运行的跨语言协同示例，用于演示插件间服务发现、只读/有副作用调用、事件订阅、KV 持久化与运行参数即时生效：

- `examples/gateway-collab-go`（`collab-go`，提供 `collab.go`，使用 `collab.typescript`）
- `examples/gateway-collab-typescript`（`collab-typescript`，提供 `collab.typescript`，使用 `collab.go`）

两者各自提供一个只读动作 `list`、一个写入自身 KV 存储的副作用动作 `append`、一个 `entry.added` 事件（带快照），以及一条运行参数 `peer.access`（`"read"` 或 `"write"`，默认 `"write"`），修改后无需重启立即生效。

### 构建

在仓库根目录执行：

```bash
# Go 协同示例插件（无 CGO，独立二进制）
(cd examples/gateway-collab-go && CGO_ENABLED=0 go build -o bin/collab-go .)

# TypeScript SDK（构建 TypeScript 示例前须先构建）
(cd sdk/typescript && npm install && npm run build)

# TypeScript 协同示例插件（install-links 生成自包含依赖）
(cd examples/gateway-collab-typescript && npm install && npm run build)
```

### 运行

将构建好的目录复制到仓库及任意智能体 `cwd` / 网页端 `files.roots` 之外，在 `config.yaml` 中同时启用后执行重载：

```yaml
plugins:
  - path: /opt/fleetherd-plugins/gateway-collab-go
    enabled: true
  - path: /opt/fleetherd-plugins/gateway-collab-typescript
    enabled: true
```

## 隔离插件视图（`ui.views`）

插件可在 `manifest.json` 中声明 `ui.views` 能力并在 `contributes.views` 下注册沙箱网页视图。每项视图包含 `{ "id", "title", "place" }`，其中 `place` 可为 `"page"`（在插件管理页中通过按钮以独立标签页打开）或 `"topic"`（供话题侧视图使用）。
另可声明可选正整数 `"ui"`（当前为 `1`），让网关直接向视图注入与主界面同源的 WebUI 组件运行时与样式。

```json
{
  "apiVersion": 1,
  "id": "demo-views",
  "name": "Demo Views",
  "version": "1.0.0",
  "entry": {
    "runtime": "node",
    "path": "index.mjs"
  },
  "capabilities": {
    "required": ["ui.views"],
    "optional": []
  },
  "contributes": {
    "views": [
      { "id": "dashboard", "title": "Dashboard", "place": "page", "ui": 1 }
    ]
  }
}
```

用户打开视图时，网关通过 `views.asset` 分块拉取插件提供的 `html`/`js`/`css`（单片上限 256 KiB，总计上限 5 MiB），拼装为不发起任何子请求的单 HTML 文档，并下发严格的 `Content-Security-Policy`（`default-src 'none'`、按脚本内容计算的 `sha256` `script-src`、`connect-src 'none'`、`sandbox allow-scripts allow-forms`），通过 `/plugin-view/<instance>` 仅向发起打开的同一登录会话返回。Go SDK（`Plugin.ServeViewsFS` / `Plugin.ServeViewsDir`）与 TypeScript SDK（`serveViewsDir`）均提供目录/内嵌资源自动分块托管辅助方法。

### 前端 SDK（`sdk/webview/`）与主题跟随

`sdk/webview/` 是零运行时依赖的 TypeScript 浏览器 SDK，供运行在隔离视图里的插件界面使用：

- `connect<Methods, Events>(options?)`：完成 `MessageChannel` 端口握手（默认 10 秒超时返回 `WebviewBridgeError('connect_timeout')`），自动把宿主下发的 `--fh-*` CSS 变量、`data-theme`、`color-scheme` 与 `lang` 应用到根元素，并通知宿主 `ready`。
- `sdk.call(method, params?, { signal?, timeoutMs? })`：带类型检查的 `views.call` 双向调用；窗口关闭或旧端口失效后，在途和后续调用都会立刻以 `WebviewBridgeError('closed')` 失败，不会挂起。
- `sdk.on(event, handler)`：带类型检查的 `ui.emit` 推送订阅，返回取消订阅函数。
- `sdk.context`（`plugin`、`view`、`instance`、`topic?`、`params?`、`locale`）、`sdk.onThemeChange`、`sdk.onLocaleChange`、`sdk.onVisibilityChange`、`sdk.onMissedEvents`、`sdk.close()` 与 `sdk.openSettings()`。
- **沙箱存储提示**：隔离视图的来源为 `null`，不能访问 `localStorage`、`sessionStorage` 或 cookie（直接访问会抛 `SecurityError`）。需要持久化的状态请通过 `sdk.call(...)` 交给插件后端存储。
- **打包工具**：`fleetherd-webview-sdk/build`（`sdk/webview/build.mjs`）提供基于 `esbuild` 的最小打包配置，直接产出 `index.html`、`index.js`、`index.css` 三个文件，不发外部请求并拦截原始 `</script` 或 `</style`。

### 网关提供 WebUI 组件（`ui: 1`）

为了让插件体积更小、界面与 Fleetherd 主界面保持一致，视图可在 `contributes.views[]` 中声明 `"ui": 1`，无需插件自己打包任何组件代码或样式：

- **按需注入与版本协商**：
  - 不写 `"ui"`：网关不注入组件 JS/CSS，对自定义界面零额外开销。
  - `"ui": 1`：网关把与主界面同源编译的组件 CSS 拼在插件 `index.css` 之前、组件运行时 JS（`window.__FLEETHERD_UI__`）拼在插件 `index.js` 之前，并将两段脚本的 SHA-256 哈希一并写入视图的 `Content-Security-Policy`。升级网关时，组件视觉与修复会自动同步到所有 `"ui": 1` 插件，无需重编插件。
  - 声明高于网关支持的版本（例如在仅支持 `1` 的网关上声明 `"ui": 2`）：网关会在视图窗口内展示清晰的升级提示，而不是白屏或报错崩溃。
- **通过 `sdk/webview/` 取用组件**：
  - 从 `fleetherd-webview-sdk` 调用 `requireUI()`（或可选调用 `getUI()`）。`sdk/webview/` 仅包含类型定义与薄访问器，不会向插件里打包任何组件实现。
  - `connect()` 会自动把宿主语言（`en` / `zh-CN`）同步到 `window.__FLEETHERD_UI__.setLocale(...)`，深浅主题由 `--fh-*` 变量自动跟随。
- **`ui: 1` 可用组件列表**：
  - **按钮与操作栏**：`createActionBar`、`renderActionBar`、`.fh-btn`（`--primary`、`--secondary`、`--ghost`、`--danger`）
  - **弹层与菜单**：`openDialog`、`openConfirmDialog`、`openBottomSheet`、`createMenu`、`openQuickPick`
  - **提示与状态**：`createNotice`、`renderNotice`、`createEmptyState`、`renderEmptyState`、`showToast`、`mountBadge`/`renderBadge`、`mountTag`/`renderTag`、`mountStatusDot`/`renderStatusDot`
  - **表单与下拉**：`renderFieldRow`、`renderTextInput`、`renderSelect`、`renderSwitch`、`renderRadioGroup`、`renderSegmentedField`、`renderGroupedList`，自定义元素 `<fh-dropdown>`、`<fh-combobox>`
  - **导航、数据与布局**：`createTabs`/`renderTabs`、`createSegmented`/`renderSegmented`、`createFilterBar`（沙箱内默认走内存态，避免触碰 `localStorage` 报错）、`createList`、`createTree`、`createSplitter`、`.fh-card`（`.fh-card-head`、`.fh-card-body`、`.fh-card-foot`）
  - **图标与模板**：`ui.icon(name)`（复用网关内置行内 SVG 图标集，可用名见 `ui.iconNames`）、`ui.html`、`ui.nothing`、`ui.render`
- **不包含的组件**：`agentpicker` 与 `workdirpicker` 强耦合于网关内部的智能体列表与宿主机目录接口，不在插件组件集合中提供；插件如需这些值应通过视图 `params` 或后端 RPC 获取。

### 嵌入式 Go + TypeScript 示例插件（`examples/gateway-webview/`）

`examples/gateway-webview/` 演示如何用 TypeScript 编写界面并通过 `//go:embed web/dist` 打包进单个 Go 可执行文件：

```bash
# 1. 先构建 sdk/webview（仓库内开发时）
(cd sdk/webview && npm ci && npm run build)

# 2. 打包前端产物到 web/dist/board/
(cd examples/gateway-webview/web && npm ci && npm run build)

# 3. 编译单文件 Go 插件
(cd examples/gateway-webview && CGO_ENABLED=0 go build -o bin/webview-demo-go .)
```

如需将 `examples/gateway-webview/` 整个目录复制到仓库外独立编译，只需把 `go.mod` 里的 `replace github.com/noir017/fleetherd/sdk/go` 和 `web/package.json` 里的 `"fleetherd-webview-sdk"` 指向本地 `fleetherd/sdk/go` 与 `fleetherd/sdk/webview` 路径，按第 2、3 步编译后在 `config.yaml` 的 `gatewayPlugins.plugins` 中启用，即可在插件管理页打开 **Live Task Board**。

## 声明式网页入口（`ui.entries`）

获得 `ui.entries` 能力的插件可在 `manifest.json` 的 `contributes.entries` 中声明网页入口，无需编写自定义前端代码即可接入工作台：

```json
{
  "id": "demo-entries",
  "name": "Demo Entries Plugin",
  "version": "1.0.0",
  "apiVersion": 1,
  "entry": { "runtime": "node", "path": "index.mjs" },
  "capabilities": {
    "required": ["ui.views", "ui.entries"],
    "optional": []
  },
  "contributes": {
    "views": [
      { "id": "dashboard", "title": "Dashboard", "place": "page" },
      { "id": "browser-pane", "title": "Browser", "place": "topic" }
    ],
    "entries": [
      { "id": "board", "where": "activity", "title": "Board", "icon": "browser", "show": "always", "view": "dashboard" },
      { "id": "browser-open", "where": "topic-tool", "title": "Browser", "icon": "browser", "show": "set", "view": "browser-pane" },
      { "id": "topic-sync", "where": "topic-menu", "title": "Sync Topic", "icon": "refresh", "show": "always", "action": "sync" },
      { "id": "msg-inspect", "where": "message-menu", "title": "Inspect", "icon": "search", "show": "always", "action": "inspect" }
    ]
  }
}
```

- **四种入口位置（`where`）**：
  - `activity`：左侧活动栏（排在内置项之后，顺序 `>= 100`）。
  - `topic-tool`：话题工具栏（桌面端显示在标签栏右侧，移动端显示在话题顶栏，窄屏超出时自动收进 `...` 菜单）。
  - `topic-menu`：话题行右键菜单。
  - `message-menu`：消息右键菜单。
- **图标、标题与显示控制**：
  - `icon` 必须是内置图标名（纯标识符，拒绝 SVG、URL 或 HTML）；未知图标会自动回退为 `plug`，并在插件详情页给出提示。
  - `title` 始终按纯文本截断渲染，不解析 HTML。
  - `show: "always"` 在插件运行期间常显；`show: "set"` 默认隐藏，直到插件调用 `ui.set-entries` 按全局或单会话显式打开，并可附带数字角标或 `"dot"` 圆点角标。
  - 每个入口在 `view`（打开已声明的 `contributes.views` 视图）与 `action`（触发插件 `ui.action` 回调）之间二选一。
- **生命周期**：插件停止、崩溃、停用或会话结束时，动态入口状态会自动清理；点击已失效的菜单项会弹出明确提示。未启用任何声明 `entries` 的插件时，主页不会发起 `/api/gateway-plugins/entries` 请求。

## 插件托管话题的工具栏控制按钮

插件创建并托管的话题会在话题工具栏（桌面端标签栏右侧、移动端话题顶栏及溢出菜单）直接提供人工控制按钮：

- **单话题控制**：**暂停**、**恢复**、**接管**、**交还**、**终止**。
- **插件级控制（仅主话题）**：**全部暂停** / **全部恢复**。
- **按状态显示**：仅显示当前控制状态（`active` / `paused` / `taken_over` / `terminated`）及全局 `pausedAll` 状态下可点击的按钮；话题处于 `terminated` 终态时不显示任何控制按钮。
- **确认与离线可用**：点击**终止**前会弹出一次确认框，其余按钮点击后立即调用 `POST /api/topics/managed-control` 生效。即使所属插件已停用或停止，这些按钮仍可正常操作；普通话题的工具栏不受影响。
