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
- **在普通聊天中管理插件（`fleetherd plugins`，无需打开网页端）**：`/setting plugins` 仍会被拒绝，网页端与全局 MCP 工具也不提供第三方插件安装。在普通聊天中，可通过反向命令 `fleetherd plugins list|enable|disable|settings|set|instructions` 启停或恢复随包及已登记的插件、按与网页端完全一致的 `PluginSettingsStore` 校验和持久化规则读写插件设置，以及查看、提案、确认、拒绝或回滚插件行为指令（`instructions.manage` 能力；仅允许非值班/工作会话在独立轮次经用户显式确认生效；若清单声明了 `contributes.defaultInstructions`，未自定义时 `get` 展示该默认指令，回滚到版本 `0` 时也会恢复它）。
- **随包 `super-agent` 插件**：默认关闭，未启用时不拉起进程，且不向普通会话增加全局 MCP 工具。启用后幂等创建唯一置顶主话题（`key: "main"`），支持分别配置 `main` / `duty` / `work` 角色（`duty` 与 `work` 默认继承 `main`）；交办普通任务时沿用手动建话题规则（显式指定优先，否则使用 `routing.default` 默认智能体与默认服务器工作目录）并自动加入重点跟进，聊天命令（`watch.add`/`watch.remove`/`watch.toggle`）与网页端话题菜单（`watch-toggle`）共用同一跟进入口；按消息 ID 游标增量读取状态与回复原文（未显式要求 `deepVerify` 时不读取工具调用日志），仅在最终报告表明完成后向主话题单次汇报并自动解除本次跟进；支持并行运行多个后台工作会话（受 `runtime.max_concurrent_work` 限制，拒绝 `private: true` 智能体），提供插话、暂停/恢复、接管/交还、不可逆终止、暂停全部/恢复全部（保留单项暂停与接管状态）、完成后立即释放运行资源并按 `runtime.archive_delay_hours` 立即（`0`）或延迟归档与点击重开、长历史限字数分页读取、换会话仅恢复未完成事项与必要记录、重启后通过 `operations.get` 与原话题历史核对不明在途投递；与其他插件（如 `iteration`）及外部事件源的协作仅通过常规命令（`fleetherd plugin-call` / `plugin-actions`）与通用 `source.ingest` 接入统一值班队列，支持可配置介入深度（`collaboration.default_depth`：`off` / `observe` / `assist`［默认］/ `manage`，支持按来源/目标覆盖；下调深度时立即作废队列中越权动作；外部来源离线时明确提示不可用并附最后快照时间），且不新增全局 MCP 工具；值班巡检命中 `patrol_delta` 批次且 `iteration` 介入深度非 `off` 时，批次提示会顺带指导通过 `iterations list` / `iterations view <id>`（或 `plugins` 工具调用 `manage.view`）检查活跃迭代，忽略正常推进中的任务，仅汇报卡住或失败任务，并借助既有回执（`duty.notify` 的 `stateFingerprint`）实现跨批次状态去重，且在 `iteration` 停用时正常降级继续处理普通话题；离线回来后（无论是否开启离线代审）每次离线最多发一份由既有记录程序化拼出的交接报告，按「做了什么 / 出了什么问题 / 等你决定」三段逐条附原话题链接、使用网关当前语言且不露内部代号、超上限时说明未列出条数、离线期间无事发生则不发送，同时仍立即回收代审资格；用插件自带的纯 Go SQLite 持久化自身状态，原始对话历史保留在网关，停用任一插件均不影响普通话题与其他插件继续工作。
- **Super Agent 主话题来信与行为指令**：用户在置顶主话题发送的消息会原样转发给 `main` 智能体并保持真人发起身份（保留附件、繁忙排队/合并、离线期间来信重连补发一次，以及网关既有的暂停/接管规则）。生效的（已确认）行为指令——未自定义时使用内置简短默认指令——在主对话、值班与后台工作会话开始时各送一次，生效版本变化后再送一次，不每轮重复，未生效的提案永不下发。
- **禁放目录**：已启用的插件若位于任意网页端实例的 `files.roots`、任意本机智能体的 `cwd` 或 `~/.fleetherd/agents/<id>` 内（含软链接绕入），一律拒绝。单个无效或不兼容条目不影响其他插件，也不阻止网关启动。
- **重复标识**：两个已启用条目的 `id` 相同时，先写的生效，后写的被拒绝。
- **信任意味着什么**：启用网关插件等同于信任它以运行 `fleetherd` 的操作系统账户身份执行代码；独立进程只隔离崩溃，挡不住它读写该账户的文件和访问网络。它的视图（`ui.views`）和网页端插件一样，以已登录会话的身份在网页里运行。`fleetherd doctor` 会列出所有登记条目、状态与这条安全提示。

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
  "description": {
    "default": "Watches topics and sends scheduled reminders",
    "zh-CN": "盯住话题并按时发提醒"
  },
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
    "settingGroups": [
      { "name": "巡检与通知", "collapsed": true }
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
| `name` | 是 | 非空显示名称（`LocalizedText`：纯字符串或 `{ "default": "...", "<语言标签>": "..." }`）。 |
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
| `contributes.settingGroups` | 否 | 可选的设置分组展示配置数组（`{ name, collapsed? }`）。`name` 须唯一且与 `contributes.settings` 使用的分组名（或省略 `group` 时的 `"基础设置"`）匹配；设为 `collapsed: true` 的分组在 WebUI 中默认折叠，未声明的分组默认展开。 |
| `contributes.commands` | 否 | 命令声明数组，每项包含唯一 `id`（`^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$`）、必填 `title`（`LocalizedText`）和可选 `description`（`LocalizedText`）。 |
| `contributes.topicSection` | 否 | 声明插件有自己的页面列出托管会话，话题列表因此不再显示其中已停止的。目前支持 `"iterate"`，没停止的归入「迭代」一段。 |
| `services.provides` | 否 | 插件对外提供的服务数组，每项包含唯一 `id`（小写点分段，不允许大写或空格）、完整 SemVer `version`、非空 `title`（`LocalizedText`），以及可选的 `actions`（唯一 `id`、`title` 为 `LocalizedText`、布尔值 `effect` 表示是否有副作用）和 `events`（唯一 `id`、`title` 为 `LocalizedText`）。 |
| `services.uses` | 否 | 插件要发现和使用的服务数组，每项包含唯一 `id`、版本范围 `version`（同 `engines.fleetherd` 语法）、可选布尔值 `optional`，以及可选的唯一 `actions` / `events` 标识列表。在 `config.yaml` 中启用插件即信任其清单声明：写明的才可见可用，没写的一律不可见。 |

### 清单多语言文案（`LocalizedText`）

清单中所有面向人展示的文本字段（`name`、可选顶层 `description`（最长 120 字符）、`contributes.entries[].title`、`contributes.views[].title`、`contributes.settings[]` 的 `title` / `description` / `group` / `itemTitle` / `fields[].title` / `fields[].description`、`contributes.commands[]` 的 `title` / `description` 以及 `services.provides[]` 的 `title` / `actions[].title` / `events[].title`）统一支持以下两种写法：

- 纯字符串（与旧版清单完全兼容）；或
- 带必填 `"default"` 键的 JSON 对象，例如 `{ "default": "Iterations", "zh-CN": "迭代" }`。其余键须为符合 `^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$` 的 BCP-47 语言标签，且每个值均须满足对应字段的非空与长度约束。

WebUI 会按当前界面语言即时解析（精确匹配 → 逐级去子标签回退，如 `zh-Hans-CN` → `zh-Hans` → `zh` → 回退到 `"default"`），切换语言后无需刷新页面立即生效。写给 agent 看的说明（`contributes.sessionActions`、`contributes.tools`）保持纯字符串不变。

### 插件间服务声明（`services`）

- **可见范围**：插件只能发现自己清单 `services.uses` 中写明的服务；未声明的服务在 `services.list` 查询和 `gateway.services` 事件中均完全不可见。
- **同名冲突**：两个已启用插件提供同一个服务 `id` 时，按 `config.yaml` 顺序先写的生效，后写的不登记并在 `fleetherd doctor` 与网页插件详情页中给出冲突诊断。
- **启动顺序与重载**：必需服务缺少提供方不会阻止插件启动，互相依赖的插件无论先后都能正常启动。运行中修改磁盘上的清单需等待 `/reload` 后才会更新服务目录。

### 声明式设置（`contributes.settings[]`）

每条设置包含 `key`、`title`、可选 `description`、可选 `group`（1 到 40 个字的分组显示名；省略时归入「基础设置」，同组内按清单声明顺序排列）、可选 `secret`（`boolean`）和 `type`：

若希望某个分组在 WebUI 设置页默认折叠，可在 `contributes.settingGroups` 中添加一项，包含唯一的 `name`（须与 `contributes.settings` 声明的分组默认文案或省略 `group` 时的 `"基础设置"` 一致）和 `"collapsed": true`（见上方完整清单示例）。未声明的分组默认保持展开；折叠态在组标题右侧展示摘要（全布尔组显示开启项数；组内各项均为空且声明了相同的 `emptyLabel` 时直接显示该文案，其余显示默认或已改项数），组内项校验或保存失败时会自动展开并定位错误。

| `type` | 允许的附加字段 | 约束 |
|---|---|---|
| `"string"` | `default`（`string`）、`enum`（`string[]`）、`enumLabels`（`Record<string, LocalizedText>`）、`kind`（`"agent" \| "model" \| "agents"`）、`agentSetting`（`string \| string[]`）、`emptyLabel`（`LocalizedText`） | `enum` 须非空且无重复；若设了 `default` 和 `enum`，`default` 必须在 `enum` 内。`enumLabels` 仅在声明 `enum` 时可用，且每个键必须在 `enum` 内（未写的选项仍按原值显示）。`kind` 不可与 `secret: true` 或 `enum` 同时使用：`"agent"` 为单选 Agent、`"agents"` 为多选 Agent（按英文逗号分隔字符串保存）、`"model"` 为模型选择与输入。`agentSetting` 仅在 `kind: "model"` 时可用，指向同插件内一个或多个 `type: "string"` 且 `kind: "agent"` 的设置键（按顺序回退），使候选模型跟随对应 Agent；取不到候选时仍可手动输入。`emptyLabel` 不可用于 `secret: true` 设置，用于自定义空值展示文案（例如「跟随主 Agent」）。 |
| `"number"` | `default`（`number`）、`min`（`number`）、`max`（`number`）、`enum`（`number[]`）、`enumLabels`（`Record<string, LocalizedText>`） | 仅接受有限数值；`min <= max`；`enum` 无重复且均在 `[min, max]` 内；`default` 须满足 `[min, max]` 和 `enum`；`enumLabels` 仅在声明 `enum` 时可用且键须与 `enum` 值字符串匹配。 |
| `"integer"` | `default`（`integer`）、`min`（`integer`）、`max`（`integer`）、`enum`（`integer[]`）、`enumLabels`（`Record<string, LocalizedText>`） | 同 `"number"`，且全部值须为整数。 |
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

- **CLI 入口（`fleetherd plugin-call`）**：在清单中声明 `capabilities.required: ["sessions.actions"]` 与 `contributes.sessionActions: [{ id, title, params? }]`，`params` 说明这个动作收什么样的 JSON 对象。`fleetherd plugin-actions [plugin]` 列出运行它的会话能调的动作及其标题和 `params`，智能体不用翻清单就能直接调。智能体通过自身会话令牌执行 `fleetherd plugin-call <plugin> <action> [<json> | -]`，网关在发往插件的 `sessions.call` 中自动注入真实会话身份（`conversation`、`platform`、`agent` 及可选 `topic`、`host`、`cwd`），绝不信任调用方传入的上下文。受信的外部 MCP 调用方（`trusted: true`）在 `agents:` 命中的 `hosted` 话题下可通过 `plugins` 工具（`tools` / `actions` / `call`）调用同类动作；不受信调用方、协调话题与非托管话题一律拒绝。
- **插件独立 CLI 命令（`contributes.cli`）**：声明 `sessions.actions` 的插件还可在清单中声明 `contributes.cli: { name, description?, subcommands: [{ name, action, description?, args?, options? }] }`，把子命令映射到已声明的 `sessionActions` ID，并标注位置参数（`string`/`number`/`integer`/`boolean`/`json`）与选项（另支持 `string[]`/`number[]`/`integer[]`）。网关自动生成可执行 shim（本机在 `<configDir>/plugin-bin/<name>`，远端主机按网关隔离在 `~/.fleetherd/remote/run/<ns>/bin/<name>`，并通过 `BASH_ENV` 兼容 Codex 登录 shell）与 `--help`，执行路径、身份、权限、超时和退出码与 `plugin-call` 完全一致，并支持 `--json <json|->` 传复杂 JSON 或从 stdin 读取。绑定了 CLI 子命令的动作省略 `sessionActions[].params` 时，`plugin-actions` 会自动从 CLI 声明生成参数说明。若命令名与 `PATH` 已有可执行文件、网关命令（`fleetherd`/`fh`/`talkcode`）或更早配置的插件同名，网关会跳过生成并在日志与插件页说明原因。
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

## 插件视图（`ui.views`）

插件可在 `manifest.json` 中声明 `ui.views` 能力，并在 `contributes.views` 下注册网页视图。每项视图包含 `{ "id", "title", "place" }`，`place` 取值：

- `"page"`：在网页端中间编辑区以标签页打开（来自入口、卡片、别的视图或插件管理页）；
- `"side"`：显示在右侧栏，入口是右侧活动栏上的按钮。只有 `activity` 入口能打开它（`ui.entries`）：`view` 指向侧栏视图的 `activity` 入口，按钮放在右侧活动栏而不是左侧；手机上和内置视图一样进右侧抽屉；
- `"topic"`：挂在话题上（从话题工具栏、话题菜单或消息菜单的入口打开，放在该话题旁边）。

可选正整数 `"ui"`（当前为 `1`）写明视图需要的页面组件版本；网关支持的版本更低时拒绝打开，并提示升级网关。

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
    "required": ["ui.views", "ui.entries"],
    "optional": []
  },
  "contributes": {
    "views": [
      { "id": "dashboard", "title": "Dashboard", "place": "page", "ui": 1 },
      { "id": "dashboard-list", "title": "Dashboard", "place": "side", "ui": 1 }
    ],
    "entries": [
      { "id": "nav", "where": "activity", "title": "Dashboard", "icon": "plug", "show": "always", "view": "dashboard-list" }
    ]
  }
}
```

**视图在网页里直接运行。** 没有 iframe：视图的代码是一个 ES 模块，网页导入后挂到视图自己的元素上，用的是网页自己的组件、样式、图标和语言。它和网页端插件一样以已登录页面的身份运行；启用插件就是信任它，而这只能在 `config.yaml` 里做。

视图第一次打开时，网关通过 `views.asset` 向插件取 `index.html`（挂载前放进视图元素的标记）、`index.js` 和 `index.css`（每片最多 256 KiB，单个文件最多 5 MiB），`views/open` 的应答里带上标记和脚本、样式的地址：`api/gateway-plugins/views/assets/<插件>/<哈希>/index.js`，`<哈希>` 由脚本和样式的内容算出。脚本 `import()` 的文件（`chunk-<哈希>.js`）从同一目录提供，浏览器第一次要时网关按名字向插件取（`views.asset` 的 `file` 部分）。所有文件都要登录才能取，按客户端支持压缩（gzip，brotli 准备好后用 brotli），并带 `Cache-Control: private, max-age=31536000, immutable`，所以第二次打开、刷新整页后再打开都不再下载代码。代码相同的视图（例如页面视图和侧栏视图共用一份包）共用同一个地址和同一个模块实例。

视图的样式表对整个网页生效。选择器指向整个文档（`html`、`body`、`:root`）或所有元素（`*`、裸标签名）的规则，网关会把它们限制在该插件的视图里（`[data-gwp-view-plugin="<id>"]`）；其余规则请统一加上自己的类名前缀。网页对每个视图只挂载一次并一直保留：隐藏、切到别的视图、或关掉（最近关掉的六个页面视图）后再打开，都和离开时一样，滚动位置也在。

Go SDK（`Plugin.ServeViewsFS` / `Plugin.ServeViewsDir`、`ReadViewAsset`）与 TypeScript SDK（`serveViewsDir`）都能提供 `<view>/index.{html,js,css}` 及旁边的分块文件，并按 UTF-8 边界安全分片；`ViewAssetOptions.Dirs` / `dirs` 可让多个视图共用一个包目录。

### 前端 SDK（`sdk/webview/`）

`sdk/webview/` 是零运行时依赖的 TypeScript SDK，供视图代码使用：

- `export default defineView<Methods, Events>((client, root) => { ... })`：模块的默认导出。网页每打开一个视图调用一次，传入该视图的 `client` 和用来绘制的元素 `root`（里面已放好 `index.html` 的标记）；可返回一个函数，在视图结束时执行。元素要在 `root` 里找，不要按整页唯一的 id 找：同一个视图可以同时打开多个。
- `client.call(method, params?, { signal?, timeoutMs? })`：基于 `views.call` 的类型安全 RPC；失败时抛出 `WebviewBridgeError`（视图已关闭为 `closed`，另有 `aborted`、`timeout`，或插件返回的错误码与 `status`、`rpcCode`、`data`）。
- `client.on(event, handler)`：订阅 `ui.emit` 推送；网页的事件流重连后会触发 `client.onMissedEvents`，届时补拉。
- `client.context`（`plugin`、`view`、`instance`、`topic?`、`params?`、`locale`）、`client.theme`、`client.locale`、`client.visible`，以及 `onThemeChange`、`onLocaleChange`、`onVisibilityChange`、`onClose`。
- `client.openView(view, { params?, key?, title?, mode? })`：在中间编辑区打开插件的页面视图；同一 `key`（默认按 params 区分）已打开时只把它带到前面，并把新的 params 交给它（它在 `client.onParamsChange` 和 `client.context.params` 里看到）。可选 `mode` 指定打开方式：`'tab'`（在当前编辑区新开标签，不分出新栏也不最大化，保持左右侧栏和已有分栏不变）、`'fullscreen'`（在当前编辑组打开而不新建分栏，并最大化占满主区域，退出或关闭后恢复原布局）、`'right'`（桌面宽屏开在话题右侧）或 `'new-tab'`（独立浏览器标签页）。目标是侧栏视图时改为在侧栏显示。手机上从侧栏视图打开页面后返回，会回到侧栏视图原来的位置。
- `client.setTitle(title)`、`client.openTopic(topicId)`、`client.openSettings()`、`client.close()`、`client.openStream(purpose, opts)`、`client.downloadFile(purpose, opts)`。
- `requireUI()` / `getUI()`：网页的组件运行时（见下）。
- **存储**：视图运行在网页的源上；需要在浏览器之外保留的状态，请走插件后端（`client.call` 与 `storage.*`）。
- **打包**：`fleetherd-webview-sdk/build`（`sdk/webview/build.mjs`）输出 `<outDir>/index.js`（ES 模块，支持分块：`import()` 出来的块成为旁边的 `chunk-<哈希>.js`）、`index.css` 和 `index.html`。

### 网页自带的 WebUI 组件（`requireUI()`）

视图直接用网页端自己的组件，不必自带组件库：`fleetherd-webview-sdk` 的 `requireUI()`（或 `getUI()`）返回网页的组件运行时（`window.__FLEETHERD_UI__`），这些组件的样式网页本身已有。`sdk/webview/` 只包含类型和这个取用函数。插件的菜单和对话框与网页自己的层叠在一起；`ui.getLocale()` 是网页的语言，语言由网页决定（`ui.setLocale` 不做任何改动）。

- **可用组件（`ui: 1`）**：
  - **操作与按钮**：`createActionBar`、`renderActionBar`、`.fh-btn`（`--primary`、`--secondary`、`--ghost`、`--danger`）
  - **弹层与菜单**：`openDialog`、`openConfirmDialog`、`openBottomSheet`、`createMenu`、`openQuickPick`
  - **反馈与状态**：`createNotice`、`renderNotice`、`createEmptyState`、`renderEmptyState`、`showToast`、`mountBadge`/`renderBadge`、`mountTag`/`renderTag`、`mountStatusDot`/`renderStatusDot`
  - **表单与下拉框**：`renderFieldRow`、`renderTextInput`、`renderSelect`、`renderSwitch`、`renderRadioGroup`、`renderSegmentedField`、`renderGroupedList`，以及自定义元素 `<fh-dropdown>` 和 `<fh-combobox>`
  - **导航、数据与布局**：`createTabs`/`renderTabs`、`createSegmented`/`renderSegmented`、`createFilterBar`（默认只在内存中保存状态）、`createList`（`framed: true` 开启与话题列表一致的带框行样式）、`createTree`、`createSplitter`、`.fh-card`（`.fh-card-head`、`.fh-card-body`、`.fh-card-foot`）
  - **图标与模板**：`ui.icon(name)`（网关自带图标集的内联 SVG；`ui.iconNames` 列出可用名称）、`ui.html`、`ui.nothing`、`ui.render`
- **不包含**：宿主专用选择器（`agentpicker`、`workdirpicker`）与网关内部的 agent 列表和文件浏览接口耦合，因此不提供；插件需要这些值时，请通过视图 `params` 或后端 RPC 传入。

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

## 话题卡片（`ui.cards`）

获得 `ui.cards` 能力的插件用 `cards.post` 发卡片，用 `cards.update`、`cards.close` 修改。报文样例见 [`ui-cards.json`](../../protocol/gateway-plugins/v1/payloads/ui-cards.json)。

- **能发到哪里**：插件自己托管的话题，以及有 Agent 调用过它的[会话动作](#会话动作与-mcp-工具暴露)的其他话题。后一种在会话结束或网关重启后失效，但已经发出的卡片仍可更新。其余话题返回 `-32008`（`not_topic_owner`）。
- **重复发同一张**：`cardKey` 与该话题里一张未关闭的卡片相同时，更新原卡片。
- **图标**：`icon` 只能是 `bell`、`bolt`、`browser`、`check`、`clock`、`done`、`failed`、`folder`、`git`、`note`、`pause`、`play`、`search`、`star`、`tag`，其他名字会被拒绝。
- **多语言**：`title`、`statusText` 和动作的 `label` 都可以改填多语言文本（格式同清单里的 `LocalizedText`）。网页按读者的界面语言显示，切换语言时跟着变；其他平台、事件和返回结果用 `default`。
- **普通按钮**：点击后通过 `gateway.cards` 事件源发送 `card.action`。这类按钮还在时，话题显示为等你处理。
- **打开视图的按钮**：给动作加上 `openView: { view, params?, key? }`，`view` 是插件在 `contributes.views` 里声明的视图，`params` 不超过 4 KiB。网页在话题旁边打开它，手机上占满整页。相同 `key` 的视图已经打开时，会切到前面并收到新的 `params`。这类按钮不发事件，不受 `closeOnAction` 影响，也不会让话题显示为等你处理。其他平台会显示一行提示，让人到网页里打开。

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
  - `activity`：左侧活动栏（排在内置项之后，顺序 `>= 100`）；`view` 指向 `side` 视图的入口改在右侧活动栏，点开后在右侧栏显示该视图。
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

## 同作用域托管会话的侧边栏分组折叠

同一网关插件使用相同 `scopeId` 创建或确保（`topics.open` / `topics.ensure`）的多个托管会话（例如迭代插件中属于同一迭代的所有会话），会在 WebUI 话题列表中按作用域归并为一个可折叠的顶层条目，交互与子智能体折叠一致：

- **顶层入口选择**：当该作用域存在常驻主会话（`role: "primary"`，如迭代的常驻主聊）时，由它作为顶层入口，临时管理会话（`role: "work"`、`purpose: "manager"`）与任务/验收会话折叠在其下方；若不存在常驻主会话（如历史遗留的单一管理会话），则由 `purpose: "manager"` 作为顶层入口；若无主智能体，则以该作用域内最早创建的会话作为稳定的顶层入口。
- **已结束会话收起（`topics.set-visibility`）**：插件可通过 `topics.set-visibility` 将已结束的工作会话设为 `visibility: "collapsed"` 并附带持久化摘要 `finished: { badge, title, finishedAt }`。WebUI 侧边栏会把这类会话按结束时间倒序收进所属分组下方的可折叠「已结束（数量）」行（每页 20 条，支持「加载更多已结束记录」），每行展示角色标签、标题与相对结束时间；点击即可打开原会话查看消息，不会把它拽回进行中列表；当插件通过 `topics.send` 复工或显式恢复可见时，会话自动回到进行中列表。
- **展示层级与委派层级分离**：分组仅在展示层由持久化托管元数据（`pluginId`、`scopeId`、`purpose`、`createdAt`）推导，升级前已有的平铺会话与新会话重启后均生效；不会修改真实的 `Topic.parent` 委派关系、委派深度检查或子会话结束通知，也不会额外启动任何智能体。各会话内真实派出的子智能体仍保留在对应会话下方。
- **插件自己的页面（`contributes.topicSection`）**：插件可在清单中声明 `contributes.topicSection`（如迭代插件声明 `"iterate"`），表示它的托管会话在插件自己的页面里有列表。这组会话运行或空闲时，列在话题列表带计数的「迭代」一段，停止后不再列出，重新运行再回来；搜索仍能找到，插件停用期间已停止的会话留在列表里。需要用户处理、失败，或者常驻主聊、无常驻主聊时未折叠的 `purpose: "manager"` 顶层入口、以及已结束无主分组内仍有未读收起工作会话时，分组会留在「做完待看」直到点开或点「全部标为已读」。
- **侧边栏短状态与悬停详情（`topics.set-status`）**：插件可通过 `topics.set-status` 为归属于本插件的话题设置短纯文本状态（`text`，最长 160 字符，支持按界面语言本地化，放不下时在行尾截断）和可选悬停提示（`tooltip`，最长 500 字符，支持按界面语言本地化），需要人处理时可加 `tone: "warn"`，或清空状态（`text: null` 或省略）。状态会随话题元数据持久化，跨重启保留；所属插件停止或停用时自动隐藏，不展示陈旧状态。例如，迭代插件会在每条迭代的顶层话题行上写明完成了几件、共几件，以及眼下最要紧的一件事：等你处理的、卡住的和原因、正在做的任务，或什么时候接着跑。插件自己那一段的主话题行用这个状态代替 agent、机器和目录，这几项移到悬停提示里。

### 超级代理离线代审与回归交接

- **默认关闭**：`proxy.enabled` 默认为 `false`。关闭时，所有 ACP 工具权限请求仅等待人工确认（卡片点击或聊天回复），不走值班代审。
- **跨端真人在线判定**：网关合并多端 WebUI 真实交互（`POST /api/activity`，仅限指针/键盘/触控/滚动/话题切换）与 IM 真人消息；页面心跳、`visibilitychange`、定时刷新及机器人/代理/插件活动不计入在线。网关重启后未知在线状态 fail-closed，继续要求人工审批。
- **范围与单次授权边界**：`proxy.scope` 支持 `work_sessions`（默认，仅超级代理自有工作会话）、`agents`（`proxy.allowed_agents` 白名单）和 `all_except`（`proxy.excluded_agents` 排除名单）。重点跟进（`focus`）不会扩大代审范围；`private` 代理、自批、永久授权（`always` 选项）及人工接管/暂停/终止会话一律拒绝。
- **纯聊天审批与回归交接**：在线时可通过 `permission.list` 查看待确认请求并用 `permission.decide`（`mode: "chat_user"`）下发单次决定。`chat_user` 仅在网关核验当前轮次确有真人发话（`askedByPerson`）且调用方非后台值班/工作会话时放行；定时轮次、插件或其它 Agent 触发的轮次、无运行轮次以及值班/工作会话冒充都会 fail-closed 拒绝（`not_human_turn` / `proxy_forbidden`）。空闲达到 `runtime.offline_threshold_minutes`（默认 `30`）后，范围内请求自动进入单一值班代理队列且不延长原 1 小时超时；用户从任意设备或 IM 回归即刻回收未用代审资格，并对该离线周期仅发送一次回归交接报告。
- **回滚步骤**：将 `proxy.enabled` 设为 `false` 或停用超级代理（`fh plugins disable super-agent`），未执行的代审队列立即失效，普通代理权限与 `delegation.confirm` 行为保持不变。
