# 网关插件

[English](../gateway-plugins.md) | 简体中文

> **本版尚不启动插件。** 现在可以在 `config.yaml` 中登记并校验网关插件，并用 `fleetherd doctor` 查看状态，但本版不会启动任何插件进程。

网关插件作为独立的本地进程运行，通过标准输入输出（stdio）JSON-RPC 与 `fleetherd` 通信。它与[网页端插件](webui-plugins.md)（`fleetherd-plugin.json`）相互独立；同一个插件目录里可以同时放两份清单，互不影响。

## 配置与信任

网关插件**默认关闭**。登记位置在 `config.yaml` 最外层的 `plugins:` 列表（独立于 `platforms.<网页实例>.plugins`）：

```yaml
plugins:
  - path: /opt/fleetherd-plugins/demo
    enabled: true
```

- **如何启用**：直接在 `config.yaml` 中填写 `path` 和布尔值 `enabled: true`，然后执行 `/reload`（或 `fleetherd reload`）。字符串 `"true"`、环境变量展开 `${VAR}` 或拼错成 `enable` 都会在配置校验阶段直接报错。
- **如何关闭**：将 `enabled` 设为 `false`、省略 `enabled`（默认 `false`）或删除该条目后重载。未启用的条目不会读取目录，也不会占用插件 `id`。
- **只能通过 `config.yaml` 变更**：`/setting plugins` 会被点名拒绝，没有网页路由、反向命令或 MCP 工具可以安装或启用插件。
- **禁放目录**：已启用的插件若位于任意网页端实例的 `files.roots`、任意本机智能体的 `cwd` 或 `~/.fleetherd/agents/<id>` 内（含软链接绕入），一律拒绝。单个无效或不兼容条目不影响其他插件，也不阻止网关启动。
- **重复标识**：两个已启用条目的 `id` 相同时，先写的生效，后写的被拒绝。
- **信任意味着什么**：启用网关插件等同于信任它以运行 `fleetherd` 的操作系统账户身份执行代码；独立进程只隔离崩溃，挡不住它读写该账户的文件和访问网络。`fleetherd doctor` 会列出所有登记条目与状态，并给出这条安全提示以及本版不会启动插件的说明。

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

### 声明式设置（`contributes.settings[]`）

每条设置包含 `key`、`title`、可选 `description`、可选 `secret`（`boolean`）和 `type`：

| `type` | 允许的附加字段 | 约束 |
|---|---|---|
| `"string"` | `default`（`string`）、`enum`（`string[]`） | `enum` 须非空且无重复；若设了 `default` 和 `enum`，`default` 必须在 `enum` 内。 |
| `"number"` | `default`（`number`）、`min`（`number`）、`max`（`number`）、`enum`（`number[]`） | 仅接受有限数值；`min <= max`；`enum` 无重复且均在 `[min, max]` 内；`default` 须满足 `[min, max]` 和 `enum`。 |
| `"integer"` | `default`（`integer`）、`min`（`integer`）、`max`（`integer`）、`enum`（`integer[]`） | 同 `"number"`，且全部值须为整数。 |
| `"boolean"` | `default`（`boolean`） | 不允许 `min`、`max` 或 `enum`。 |
