# 网关插件线协议（v1）

[English](../gateway-plugin-protocol.md) | 简体中文

本文定稿 Fleetherd 网关与独立进程网关插件之间的 v1 线协议（依据[设计稿](super-agent-plan.md)第 3 节与[迭代任务清单](super-agent-tasks.md) A01）。网关已按本协议启动和管理在 `config.yaml` 的 `plugins:` 中启用的本地插件（详见[网关插件](gateway-plugins.md)）。Go SDK 已位于 [`sdk/go/`](../../sdk/go/README.md)，配套回显示例位于 [`examples/gateway-go/`](../../examples/gateway-go/README.md)；TypeScript SDK 已位于 [`sdk/typescript/`](../../sdk/typescript/README.md)，配套回显示例位于 [`examples/gateway-typescript/`](../../examples/gateway-typescript/README.md)，均按 [`protocol/gateway-plugins/v1/`](../../protocol/gateway-plugins/v1/README.md) 的共用样例验证。

## 1. 传输、分帧与上限

每个网关插件运行在独立子进程中。

- **通道**：通过标准输入输出收发双向 JSON-RPC 2.0。网关写插件的 `stdin`、读插件的 `stdout`。插件的诊断日志必须只写 `stderr`，向 `stdout` 输出非协议内容会破坏分帧流。
- **分帧**：一行一个 UTF-8 JSON 对象（NDJSON），以 `\n`（`0x0A`）结尾，与仓库内 ACP、IPC 及 `fleetherd mcp` 一致。发送方必须只发 `\n`（帧内不得含未转义换行）；接收方须兼容 `\r\n`，解析前剥离末尾单个 `\r`。
- **编码**：UTF-8（不带 BOM）。非法 UTF-8 字节序列按坏 JSON 处理。
- **单帧上限**：`MAX_FRAME_BYTES = 1_048_576` 字节（1 MiB，即 `1 << 20`），按单行 UTF-8 字节数计算，**不含**结尾的 `\n`（及可选 `\r`）。

### 异常帧与断连规则

| 情形 | 处理方式 | 连接状态 |
| --- | --- | --- |
| 空行或纯空白行（`""`、`"   "`） | 静默忽略。 | 保持连接 |
| 单帧超过 `1_048_576` 字节（未见 `\n` 或整行超限） | 立即停止缓冲，**不发送**任何响应。 | **立即断开** |
| 非法 UTF-8 或坏 JSON 语法 | 尽力回复 `-32700`（`PARSE_ERROR`，`id: null`）。 | **立即断开** |
| 合法 JSON 数组（批量请求） | 回复 `-32600`（`INVALID_REQUEST`，`id: null`）。 | 保持连接 |
| 合法 JSON，但 JSON-RPC 2.0 外形非法或含未知顶层字段 | 回复 `-32600`（`INVALID_REQUEST`），若能提取合法 `id` 则原样回填，否则 `id: null`。 | 保持连接 |
| 读到一半流关闭（半帧 EOF） | 丢弃未收完的残余字节，不解析也不执行；所有在途己方请求以 `-32004`（`CONNECTION_CLOSED`）失败，取消所有在途对方请求处理器。 | **立即断开** |

网关因致命协议错误断开时，关闭插件 `stdin` 并终止子进程；插件因致命协议错误断开时，以非零退出码退出。

## 2. 请求号、乱序、重复与批量

- **合法请求号类型**：
  - 非空 UTF-8 字符串，长度不超过 `128` UTF-8 字节；或
  - 非负安全整数（`0` 到 `9_007_199_254_740_991`，即 `2^53 - 1`）。
  - 数字请求号按解析后的 JSON 数值判断，不区分字面写法（例如 `1`、`1.0`、`1e0` 视为同一个请求号，且与字符串 `"1"` 不同）；发送方应统一写成不带小数点和指数的十进制整数。
  - 负数、小数、布尔值、对象、数组和 `null` 一律禁止作为请求号（返回 `-32600`）。`id: null` **仅**用于无法确定请求号的 `-32700` 和 `-32600` 错误响应。
- **双向各自独立编号**：网关→插件 与 插件→网关 各自维护独立的在途请求表。两个方向可以同时使用同一个请求号（例如 `1`），互不冲突。
- **同方向重复在途请求号**：若同一发送方复用了尚未结束的请求号，接收方对重复请求回复 `-32600`（`INVALID_REQUEST`），不影响原在途请求，连接保持打开。
- **倒序返回**：允许。响应可按任意顺序返回，严格按 `(方向, id)` 关联。
- **重复响应与对不上号的响应**：凡 `id` 在己方当前在途表中找不到的响应（包括已结算请求的重复响应、超时或取消后迟到的响应），接收方必须**静默忽略**，不得回发错误，连接保持打开。
- **批量请求**：**不支持。** 收到 JSON 数组一律返回 `-32600`（`id: null`），连接保持打开。

## 3. 握手、生命周期与退出

### 握手流程

1. **网关先发**：网关拉起插件进程后，由网关发送第一条请求 `protocol.initialize`（其中 `capabilities.available` 只含清单声明过的能力）：
   ```json
   {
     "jsonrpc": "2.0",
     "id": 1,
     "method": "protocol.initialize",
     "params": {
       "apiVersion": 1,
       "pluginId": "demo-plugin",
       "gatewayVersion": "4.1.1",
       "capabilities": { "available": ["events.topics", "storage.kv"] },
       "config": {}
     }
   }
   ```
    网关还会在 `params` 中提供可选的 `dataDir` 字符串，指向启动前建好的插件专属 `0700` 目录（`<configDir>/plugin-data/<pluginId>/files/`），供插件存放自己的数据库与文件；网关不读写该目录，停用与升级也不删除。
2. **插件应答**：插件支持 `apiVersion: 1` 时返回：
   ```json
   {
     "jsonrpc": "2.0",
     "id": 1,
     "result": {
       "apiVersion": 1,
       "pluginId": "demo-plugin",
       "pluginVersion": "0.1.0",
       "capabilities": {
         "required": ["events.topics"],
         "optional": ["ui.webview"]
       }
     }
   }
   ```
   若插件不支持网关声明的 `apiVersion`，须回复错误 `-32006`（`UNSUPPORTED_API_VERSION`），刷出 `stdout` 后以非零状态退出。
3. **网关校验并确认完成**：
   - `result.apiVersion !== 1`：记录 `-32006`（`UNSUPPORTED_API_VERSION`），不发 `protocol.initialized`，**立即断开**。
   - `result.pluginId !== expectedPluginId`：记录 `-32007`（`IDENTITY_MISMATCH`），不发 `protocol.initialized`，**立即断开**。
   - `capabilities.required` 中任一项不在 `capabilities.available` 内：记录 `-32005`（`CAPABILITY_UNAVAILABLE`），不发 `protocol.initialized`，**立即断开**（停用该插件并报告缺少的能力）。
   - 缺少 `capabilities.optional` 中的项**不会**导致握手失败，仅从 `grantedCapabilities` 中省略对应能力。
   - 校验通过后，网关发送 `protocol.initialized` 通知，携带按字典序排列的已授能力交集 `(required ∪ optional) ∩ available`：
     ```json
     {
       "jsonrpc": "2.0",
       "method": "protocol.initialized",
       "params": { "grantedCapabilities": ["events.topics"] }
     }
     ```
4. **握手完成前收到其他消息**：
   - 收到任何其他**请求**（插件侧除 `protocol.initialize` 外，网关侧任何插件请求），必须回复 `-32001`（`NOT_INITIALIZED`），连接保持打开。
   - 收到任何其他**通知**（除 `protocol.cancel`，以及插件侧在回复 `protocol.initialize` 后收到的 `protocol.initialized`），静默忽略。

### 正常退出与标准输入关闭

1. 网关发送请求 `protocol.shutdown`（`params: { reason?: string }`）。
2. 插件停止接新活、刷盘保存状态，并在 `SHUTDOWN_TIMEOUT_MS`（`5_000` 毫秒）内回复 `{}`。
3. 网关收到回复（或等待超时）后，发送通知 `protocol.exit`（`params: {}`）并关闭插件 `stdin`。
4. 插件收到 `protocol.exit` 或在确认 `protocol.shutdown` 后见到 `stdin` EOF 时，以退出码 `0` 正常退出。
5. 若插件在 `EXIT_GRACE_MS`（`2_000` 毫秒）内未退出，网关发送 `SIGTERM`；再过 `EXIT_GRACE_MS`（`2_000` 毫秒）仍未退出则发送 `SIGKILL`。
6. **异常 EOF**：
   - 插件在未确认 `protocol.shutdown` 前见到 `stdin` EOF，须立即取消在途处理器、让所有己方在途请求以 `-32004`（`CONNECTION_CLOSED`）失败、刷出本地状态并以非零退出码退出。
   - 网关意外见到 `stdout` EOF 时，让所有在途请求以 `-32004`（`CONNECTION_CLOSED`）失败、取消该插件的在途处理器，并转交重启/故障策略处理。

## 4. 取消

- **取消通知**：任一方取消自己发出的在途请求时，发送 `protocol.cancel` 通知（不带 `id`）：
  ```json
  {
    "jsonrpc": "2.0",
    "method": "protocol.cancel",
    "params": { "id": 10, "reason": "caller_cancelled" }
  }
  ```
  `params.id` 始终指向**本次 `protocol.cancel` 发送方自己发出的请求号**。
- **请求方本地结算**：请求方主动取消自己的在途请求时，从在途表移除该 `id`，立刻在本地以 `-32800`（`REQUEST_CANCELLED`）结算，不等待对方回复，连接保持打开。
- **被取消的请求仍须回复**：只要连接未断，每个请求必须恰好收到一次终态响应。接收方若在处理器完成前中止执行，必须对原 `id` 回复错误 `-32800`（`REQUEST_CANCELLED`）。若该 `id` 已完成或不存在，静默忽略 `protocol.cancel`。
- **取消与结果并发时的裁决**：**以先落到线上的终态为准。**
  - 响应方：若处理器已写出正常 `result`（或业务 `error`），取消晚到则忽略；否则写出 `-32800`，并抑制处理器后续迟到的结果。
  - 请求方：若请求方已在本地按取消（或超时）结算该调用，之后收到的任何 `result` 或 `error` 均按对不上号的迟到响应静默忽略。

## 5. 超时

| 计时项 | 时长 | 计时方 | 超时后的动作 |
| --- | --- | --- | --- |
| `handshake`（`protocol.initialize`） | `10_000` ms | 网关 | 记录 `-32002`（`REQUEST_TIMEOUT`），不发 `protocol.initialized`，**立即断开**并终止插件。 |
| `defaultRequest`（普通请求） | `30_000` ms | 请求发送方 | 从在途表移除该 `id`，本地以 `-32002`（`REQUEST_TIMEOUT`）结算，尽力发送 `protocol.cancel`（`{ id, reason: "timeout" }`）；连接保持打开。 |
| `shutdown`（`protocol.shutdown`） | `5_000` ms | 网关 | 不再等待，立即发送 `protocol.exit`、关闭 `stdin` 并进入 `exitGrace` 计时。 |
| `exitGrace`（发出 `protocol.exit` 后） | `2_000` ms | 网关 | 升级为 `SIGTERM`，再等 `2_000` ms 升级为 `SIGKILL`。 |

**超时后迟到的响应**：由于请求方超时时已从在途表移除该 `id`，迟到的响应一律按对不上号的响应静默忽略，连接保持打开。

## 6. 错误码表

| 错误码 | 名称 | 使用时机 | 能否重试 |
| --- | --- | --- | --- |
| `-32700` | `PARSE_ERROR` | 非法 UTF-8 或坏 JSON 语法。尽力回复后立即断开连接。 | 否（`no`） |
| `-32600` | `INVALID_REQUEST` | JSON-RPC 2.0 外形非法、不支持的批量数组、非法 `id`、同方向重复在途 `id` 或未知顶层字段。 | 否（`no`） |
| `-32601` | `METHOD_NOT_FOUND` | 请求的方法未知或未实现。 | 否（`no`） |
| `-32602` | `INVALID_PARAMS` | 请求 `params` 校验失败。 | 否（`no`） |
| `-32603` | `INTERNAL_ERROR` | 接收方内部未预期错误。 | 仅幂等操作（`idempotent_only`） |
| `-32800` | `REQUEST_CANCELLED` | 请求在产出结果前被 `protocol.cancel` 取消（沿用 ACP SDK 惯例）。 | 否（`no`） |
| `-32001` | `NOT_INITIALIZED` | 握手完成前收到请求。 | 可（`yes`，握手完成后） |
| `-32002` | `REQUEST_TIMEOUT` | 请求方等待响应超时。 | 仅幂等操作（`idempotent_only`） |
| `-32003` | `OUTCOME_UNKNOWN` | 有副作用的请求不确定是否已执行（例如跨提交边界断连或崩溃）。调用方**禁止盲目重发**，须先凭操作 ID 查询结果。 | 先核对状态（`reconcile_first`） |
| `-32004` | `CONNECTION_CLOSED` | 请求在途期间连接关闭（EOF 或致命帧错误）。 | 先核对状态（`reconcile_first`） |
| `-32005` | `CAPABILITY_UNAVAILABLE` | 握手缺少必要能力，或调用了未授予的能力。 | 否（`no`） |
| `-32006` | `UNSUPPORTED_API_VERSION` | 握手的 `apiVersion` 不受支持（v1 必须为 `1`）。断开连接。 | 否（`no`） |
| `-32007` | `IDENTITY_MISMATCH` | 插件在 `protocol.initialize` 中自报的 `pluginId` 与网关清单/配置预期不符。断开连接。 | 否（`no`） |
| `-32008` | `PERMISSION_DENIED` | 调用方无权访问目标资源或动作（如跨插件读存储、访问受限话题）。 | 否（`no`） |
| `-32009` | `RATE_LIMITED` | 调用方触发频率或并发限流。 | 可（`yes`，退避后） |

## 7. 身份与信任边界

- **按进程连接认定身份**：网关只按自己拉起的子进程与 stdio 管道认定调用方是哪个插件。握手之后任何报文参数里自称的 `pluginId` 或身份字段均**不可信**，严禁用于鉴权或归属判定。
- **握手核对**：插件在 `protocol.initialize` 响应中上报的 `pluginId` 若与网关信任清单/配置中预期的 `pluginId` 不一致（或不符合 `PLUGIN_ID_RE`），网关以 `-32007`（`IDENTITY_MISMATCH`）拒绝握手并立即断开连接、终止进程。
- **插件标识格式**：沿用 `src/platform/webui/plugins/manifest.ts` 中的 `PLUGIN_ID_RE`：
  ```text
  ^[a-z][a-z0-9-]{1,40}$
  ```

## 8. 兼容规则与命名约定

- **API 大版本**：字段名为 `apiVersion`，正整数，本版固定为 `1`。
- **同一大版本（`apiVersion: 1`）内允许新增**：
  - 新增方法、通知、可选能力或 `-32000..-32099` 区间内的新错误码。
  - 在 `params`、`result` 或 `error.data` 中新增可选字段。
- **同一大版本内禁止修改**（必须升至 `apiVersion: 2`）：
  - 删除或重命名既有方法、通知或字段。
  - 改变既有字段或错误码的类型与语义。
  - 将既有可选字段改为必填。
  - 改变分帧、编码或请求号规则。
- **收到未知内容的处理**：
  - **未知方法**（带 `id` 的请求）：回复 `-32601`（`METHOD_NOT_FOUND`），保持连接。
  - **未知通知**（不带 `id`）：静默忽略，保持连接。
  - **`params`、`result`、`error` 或 `error.data` 中的未知字段**：忽略并继续处理（向前兼容），保持连接。
  - **JSON-RPC 顶层信封中的未知字段**：回复 `-32600`（`INVALID_REQUEST`），保持连接。
- **能力命名**：小写点分段 `^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$`，分 `required`（必要）和 `optional`（可选）两组。
- **方法与通知命名**：至少两段的小写点分段 `<namespace>.<action>`，正则 `^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$`。保留命名空间：
  - `protocol.*`：线协议生命周期与控制（本文定义）。
  - `storage.*`：按插件隔离的存储与日志（A11）。
  - `events.*`：事件订阅与快照补齐（A12）。
  - `operations.*`：有副作用操作的结果查询（A13）。
  - `settings.*`：运行参数读写与热更新（A14）。
  - `services.*`：插件间服务发现（A18）及后续调用与订阅。
  - 领域命名空间（`topics.*`、`sessions.*`、`schedules.*`、`commands.*`、`tools.*`、`ui.*`）：归 P2 及后续阶段定义。

## 9. 最小双向方法：`protocol.ping`

握手完成后，网关→插件 与 插件→网关 **两个方向**均可调用 `protocol.ping`，供 Go 与 TypeScript SDK 的回显示例复用。

- **请求 `params`**：可选对象 `{ payload?: string }`（省略时视为 `{}`）。
- **响应 `result`**：`{ ok: true, echo?: string }`。当请求提供字符串 `payload` 时，`echo` 原样回显；否则省略 `echo`。

## 10. 与语言无关的共用样例

机器可读常量与共用一致性样例位于 [`protocol/gateway-plugins/v1/`](../../protocol/gateway-plugins/v1/README.md)：

- `constants.json`：机器可读的权威常量表（`apiVersion`、分帧上限、请求号边界、超时、正则、内置方法名与错误码）。
- `cases/*.json`：覆盖双向正常请求、同号并发、倒序返回（含插件侧晚完成请求的倒序回复）、按规则生成的超长帧、坏 JSON、未知方法/通知/字段、取消、超时后迟到响应、双向握手（含插件侧握手应答与未完成前拒绝请求）、身份不符、大版本不符（网关侧与插件侧）、能力检查、半帧 EOF 与正常退出的完整样例。

## 11. 按插件隔离的存储：`storage.*`

清单声明并在握手时获得 `storage.kv` 能力的插件，可调用以下四个 JSON-RPC 方法；数据落盘在 `<configDir>/plugin-data/<pluginId>/kv/`：

| 方法 | 请求 `params` | 响应 `result` |
| --- | --- | --- |
| `storage.get` | `{ key: string }` | `{ found: boolean, value?: unknown }` |
| `storage.set` | `{ key: string, value: unknown }` | `{}` |
| `storage.delete` | `{ key: string }` | `{ deleted: boolean }` |
| `storage.list` | `{ prefix?: string, after?: string, limit?: number }` | `{ keys: string[], next?: string }` |

- **键与值**：`key` 为 `1` 到 `256` 字节的 UTF-8 字符串，`value` 为任意合法 JSON。`storage.list` 按键名字典序返回，单页最多 `200` 条（默认 `200`）；仍有后续键时返回 `next`（本页最后一个键名），供下次通过 `after` 翻页。
- **按连接归属**：归属只看当前会话已认证的 `pluginId`，`params` 中自报的 `pluginId` 一律忽略。
- **并发与落盘**：同一键的并发写按到达顺序排队，不同键互不阻塞。每个键以键名 SHA-256 命名的 `0600` 文件存储，通过同目录临时文件 → `fsync` → 原子改名写入；目录与文件均拒绝软链接（`O_NOFOLLOW`）。
- **上限**：
  - 键名长度：`1..256` UTF-8 字节。
  - 单个值大小：`256 KiB`（`262_144` 字节，按 JSON 序列化后的 UTF-8 字节数计）。
  - 单个插件总容量：`64 MiB`（`67_108_864` 字节）。
  - 单个插件最大键数：`10_000`。
  - `storage.list` 单页上限：`200`。
- **错误**：
  - `-32005`（`CAPABILITY_UNAVAILABLE`）或 `-32601`（`METHOD_NOT_FOUND`）：清单未声明或握手未授予 `storage.kv`。
  - `-32602`（`INVALID_PARAMS`）：参数不合法或触发上限，`error.data.reason` 标明具体项（`invalid_key`、`invalid_value`、`invalid_limit`、`value_too_large`、`plugin_quota_exceeded`、`max_keys_exceeded`），旧值保持不变。
  - `-32603`（`INTERNAL_ERROR`）：条目文件损坏（记日志且不删原文件，不影响其他键）、路径遇到软链接或底层文件系统错误（旧值保持不变）。
- **信任边界说明**：这只是**归属隔离**。已启用的网关插件与网关运行在同一个系统账户下，挡不住恶意插件直接读写磁盘文件。

## 12. 事件订阅、断档与续读：`events.*`

清单声明并在握手时获得 `events.subscribe` 能力的插件，可按如下方法订阅事件源并获取对象快照：

| 方法 | 方向 | 请求 `params` | 响应 `result` |
| --- | --- | --- | --- |
| `events.subscribe` | 插件 → 网关 | `{ source: string, object?: string, event?: string, after?: string }` | `{ subscriptionId: string, cursor: string }` |
| `events.unsubscribe` | 插件 → 网关 | `{ subscriptionId: string }` | `{ removed: boolean }` |
| `events.snapshot` | 插件 → 网关 | `{ source: string, object: string }` | `{ data: unknown, cursor: string }` |
| `events.deliver` | 网关 → 插件 | `{ subscriptionId: string, events: Event[], gap?: { after: string, reason: string }, ended?: { reason: string } }` | `{}` |

- **事件对象与游标**：每条事件包含 `id`（全局唯一）、`source`、`object`、`type`、`at`（ISO-8601 时间戳）、`cursor` 与 `data`。`cursor` 对插件是不透明字符串（网关内部记录「代次:序号」，网关重启会更换代次），插件应原样保存并用于续读，不要解析其内部格式。
- **去重与归属**：同一连接对相同的 `(source, object)` 重复调用 `events.subscribe` 时，返回原有订阅且不重复投递。`events.unsubscribe` 只作用于当前连接持有的订阅。会话关闭时网关立即清理该连接的全部订阅与队列；注销后已在途的 `events.deliver` 回应会被忽略，不再发送后续批次。
- **投递与确认**：网关通过 JSON-RPC **请求**（而非通知）向插件发送 `events.deliver`，单批最多 `50` 条且总帧长不超过 `MAX_FRAME_BYTES`（1 MiB）。每个插件同时最多 `1` 批在途，插件返回 `{}` 确认收到后，网关才发送下一批。若插件返回错误或在 `30_000` ms 内未确认，网关以相同的事件 `id` 原样重发，最多重试 `3` 次（插件须按事件 `id` 幂等去重）；仍失败则记为断档并继续后续投递。
- **有界队列与断档**：每个事件源保留最近 `1_000` 条事件的环形缓冲；每个插件的待发队列上限为 `256` 条事件或 `1 MiB`。超过上限时，网关丢弃该订阅队列中所有待发事件并记录断档；单条事件序列化后超过单帧上限（1 MiB）时，仅丢弃该条事件并记录断档，不断开连接。下一批 `events.deliver` 会附带 `gap: { after, reason }`，其中 `after` 为最后确认收到的位置（或续读时传入的 `after`），`reason` 可为 `queue_overflow`、`cursor_expired`、`generation_mismatch`、`invalid_cursor`、`oversized_event` 或 `delivery_failed`。
- **有界队列与断档**：每个事件源保留最近 `1_000` 条事件的环形缓冲（跨插件服务事件源按「服务 + 资源」各自独立保留序号与环形缓冲）；每个插件的待发队列上限为 `256` 条事件或 `1 MiB`。超过上限时，网关丢弃该订阅队列中所有待发事件并记录断档；单条事件序列化后超过单帧上限（1 MiB）时，仅丢弃该条事件并记录断档，不断开连接。下一批 `events.deliver` 会附带 `gap: { after, reason }`，其中 `after` 为最后确认收到的位置（或续读时传入的 `after`），`reason` 可为 `queue_overflow`、`cursor_expired`、`generation_mismatch`、`invalid_cursor`、`oversized_event`、`delivery_failed` 或 `provider_restarted`。当订阅被提供方收回或因订阅方停用而终止时，网关会通过 `events.deliver` 发送一次 `ended: { reason }`（`"revoked"` 或 `"disabled"`）并停止后续投递。
- **续读与快照补齐流程**：
  1. 插件重连或恢复时，带上上次持久化保存的 `cursor` 调用 `events.subscribe({ source, object?, after })`。
  2. 若 `after` 属于当前代次且仍在事件源的环形缓冲内，网关从 `after` 之后按顺序补发增量事件，不重复投递已确认事件。
  3. 若 `after` 太旧已被缓冲淘汰、来自上一次网关运行的旧代次、或格式无效，网关**不返回错误**，而是正常建立订阅，并发送带 `gap` 的 `events.deliver` 通知插件断档。
  4. 插件收到 `gap` 后，调用 `events.snapshot({ source, object })` 拉取当前状态与对应的 `cursor`（网关在读取快照前记录位置，避免快照与新事件之间出现缝隙），再以该 `cursor` 续读增量（对可能重叠的事件按 `id` 去重），即可与事件源保持一致。
- **未知事件源**：若订阅或取快照的 `source` 未在网关登记，返回 `-32602`（`INVALID_PARAMS`，`error.data.reason: "unknown_source"`）。

## 13. 操作去重与结果查询：`operations.*`

清单声明并在握手时获得 `operations.query` 能力的插件，可查询本插件带 `operationId` 的有副作用操作的执行状态；账本落盘在 `<configDir>/plugin-data/<pluginId>/operations/`（每个操作一个以 `operationId` 的 SHA-256 命名的 `0600` 文件，`storage.*` 无法访问该目录）。

| 方法 | 方向 | 请求 `params` | 响应 `result` |
| --- | --- | --- | --- |
| `operations.get` | 插件 → 网关 | `{ operationId: string }` | `{ status, method?, startedAt?, finishedAt?, result?, resultOmitted?, resultOmittedReason?, error? }` |

- **有副作用方法的强制 `operationId`**：网关登记能力方法时可将其标为有副作用。调用此类方法时，`params.operationId` 必填（`1` 到 `128` 字节的 UTF-8 字符串）；缺失或越界返回 `-32602`（`INVALID_PARAMS`，`error.data.reason: "invalid_operation_id"`）且不执行。普通无副作用方法不受影响。
- **落盘顺序与去重**：
  1. 网关先将「已开始（`running`）」记录连同方法名与参数哈希落盘并 `fsync`，再执行动作；开始记录写不下去时直接返回 `-32603`（`INTERNAL_ERROR`），动作不执行。
  2. 参数比较采用键递归排序后的规范 JSON 的 SHA-256，磁盘上**不保存**参数原文。同一个 `operationId` 换了方法或参数时，返回 `-32602`（`INVALID_PARAMS`，`error.data.reason: "operation_conflict"`），原记录和在途执行不受影响。
  3. 同一个 `operationId` 正在执行时再次到达（方法与参数一致），合并等待同一次执行并返回相同结果。
  4. 执行完成后先将结果或脱敏后的错误落盘并 `fsync`，再返回给插件；此后相同 `operationId` 的重复请求直接返回已保存的结果或错误，不再重做。
- **状态枚举（`operations.get`）**：
  - `running`：该操作当前正在网关进程内执行。
  - `succeeded`：已成功完成，附带 `result`；若序列化结果超过 `256 KiB`（`262_144` 字节），网关只存状态并设置 `resultOmitted: true` 与 `resultOmittedReason`，不保存结果正文。
  - `failed`：执行失败，附带经脱敏处理的 `error: { code, message, data? }`。
  - `unknown`：结果未知——包括网关执行期间异常崩溃（仅有开始记录且当前不在执行）、连接断开或进程退出导致无法确认是否已生效，以及磁盘记录文件损坏。
  - `not_found`：当前插件下无该 `operationId` 的有效记录（含已过期清理的记录，或属于其他插件的记录）。
- **取消与超时**：请求被 `protocol.cancel` 或超时中止时，网关按第 4 节对原请求号回复 `-32800` 并抑制迟到的 RPC 响应，但账本会继续等待已启动的动作完成并记录其真实结果（不记成取消）。
- **归属与清理**：按连接已认证的 `pluginId` 严格隔离，忽略 `params` 中自报的 `pluginId`。有结果（`succeeded`/`failed`）的记录保留 `7` 天，`unknown`（含损坏或遗留的未结束记录）保留 `30` 天；每个插件上限 `10_000` 条，超限时优先淘汰最旧的有结果记录，`running` 与 `unknown` 不会因数量上限被清理——若全部名额均被 `running`/`unknown` 占满，网关拒绝新操作并返回 `-32603`（`error.data.reason: "operation_ledger_full"`）。
- **调用方断线或超时后的恢复流程**：
  1. 若调用有副作用的方法时遇到 `-32004`（`CONNECTION_CLOSED`）、`-32002`（`REQUEST_TIMEOUT`）或进程重启，**不要更换 `operationId` 重发**。
  2. 若网关正处于重启排空阶段并在动作执行前拒绝请求，网关返回 `-32603`（`INTERNAL_ERROR`）且 `error.data.reason: "gateway_restarting"`，同时清除本次未生效的 `running` 账本记录，调用方可在网关恢复后沿用同一个 `operationId` 安全重试。
  3. 重连并完成握手后，先使用原 `operationId` 调用 `operations.get({ operationId })`：
     - `running`：动作仍在执行，可稍后轮询 `operations.get`，或携带相同的 `operationId`、方法与参数重新调用以等待同一结果。
     - `succeeded` / `failed`：直接采用已落盘的终态结果或错误（若 `resultOmitted` 为 `true`，需结合业务查询接口核对最新状态）。
     - `not_found`：网关在落盘开始记录前即已中断，动作从未开始，可安全使用原 `operationId`（或新 ID）重发。
     - `unknown`（或重发原 `operationId` 收到 `-32003` `OUTCOME_UNKNOWN`）：动作可能已经生效，**禁止盲目重做**，必须先通过外部状态快照或人工核对确认是否已生效后再决定后续动作。

## 14. 运行参数下发与热更新：`settings.*`

网关插件的运行参数独立保存在 `<configDir>/plugin-settings.json`（`0600`），按 `pluginId` 隔离。未改动的项使用清单默认值且不写盘；秘密项（`"secret": true`）只存环境变量引用 `{ "$env": "VAR_NAME" }`，由网关从 `<configDir>/.env` 或进程环境解析并加入脱敏表，变量未设置时省略该键。

| 方法 | 方向 | 请求 `params` | 响应 `result` |
| --- | --- | --- | --- |
| `settings.changed` | 网关 → 插件 | `{ revision: number, values: Record<string, unknown> }` | `{}` |

- **启动下发**：插件启动握手时，网关将解析后的有效参数（默认值、合法覆盖值与已解析的秘密值）通过 `protocol.initialize` 的 `params.config` 传入。
- **运行中热更新**：同一插件的保存按顺序排队。保存成功后（或 `/reload` 导致 `.env` 中被引用的秘密变化时），网关向运行中的插件发送 `settings.changed { revision, values }`：
  - 返回 `{}`：已即时生效，不重启插件进程。
  - 返回 `-32602`（`INVALID_PARAMS`）：插件拒绝该配置。用户发起的保存会自动恢复旧值并再次递增 `revision` 写盘，返回脱敏并截短后的错误说明。
  - 返回 `-32601`（`METHOD_NOT_FOUND`）：插件不支持热更新，新值已保存，下次启动生效。
  - 插件未运行、连接断开（`-32004`）或超时（`-32002`）：新值已保存；超时场景明确标示为「已保存，未确认生效」。
- **列表项（`type: "list"`）下发格式**：复用 `protocol.initialize`（`params.config`）与 `settings.changed`（`params.values`），不新增协议方法。对应键的值为对象数组（`Record<string, unknown>[]`），每项补齐字段默认值；`"host"` 字段在指定远端主机时为 `config.yaml` 中的主机 ID，指向网关本机时省略或为空；项内 `"secret": true` 字段仅在发出前由 `{ "$env": "VAR_NAME" }` 解析为真实值并加入脱敏表，变量未设置时省略该字段。
- **共用样例数据**：[`protocol/gateway-plugins/v1/payloads/settings-list.json`](../../protocol/gateway-plugins/v1/payloads/settings-list.json) 供网关、Go SDK 与 TypeScript SDK 共用校验。

## 15. 服务发现：`services.*`

清单声明并在握手时获得 `services.discover` 能力的插件，可向网关查询自己清单 `services.uses` 中声明过的服务；同时拥有 `events.subscribe` 能力时，可订阅 `gateway.services` 事件源接收服务目录变化通知。

| 方法 | 方向 | 请求 `params` | 响应 `result` |
| --- | --- | --- | --- |
| `services.list` | 插件 → 网关 | `{ id?: string }` | `{ services: DiscoveredService[] }` |

- **可见范围**：`services.list` 只返回调用方已加载清单 `services.uses` 中写明的服务（按清单声明顺序）。若传入未在 `services.uses` 中声明的 `id`，统一返回 `{ services: [] }`，不透露该服务是否存在。
- **返回条目字段（`DiscoveredService`）**：
  - `id`（`string`）、`optional`（`boolean`）、`requiredVersion`（`string`）。
  - `status`：`"available"`（提供方运行中且版本匹配）、`"unavailable"`（提供方已启用且版本匹配，但处于启动中、停止中、已停止、失败重试或自动停用状态）、`"version_mismatch"`（提供方版本不满足 `requiredVersion`）或 `"missing"`（没有已启用的插件提供该服务）。
  - `providerId`、`version`、`title`：存在提供方时返回，`"missing"` 时省略。
  - `reason`：当 `status` 不是 `"available"` 时给出原因，写明缺提供方、版本不符（要什么、有什么）或暂不可用原因。
  - `actions`（`{ id, title, effect }[]`）与 `events`（`{ id, title }[]`）：提供方 `services.provides` 与调用方 `services.uses` 双方共同声明过的动作和事件（`"missing"` 和 `"version_mismatch"` 时为空数组）。
- **变化通知（`gateway.services`）**：通过 A12 事件总线登记，事件 `object` 为服务 `id`，`type` 为 `service.added`、`service.removed`、`service.version_changed` 或 `service.status_changed`。实时投递、游标续读与 `events.snapshot` 均按订阅方清单中的 `services.uses` 严格过滤（`events.snapshot` 的 `object` 可传已声明的服务 `id` 或 `"*"`）。
- **共用样例数据**：[`protocol/gateway-plugins/v1/payloads/services-list.json`](../../protocol/gateway-plugins/v1/payloads/services-list.json) 供网关、Go SDK 与 TypeScript SDK 共用校验。

## 16. 插件间调用：`services.call` 与 `services.invoke`

清单声明并在握手时获得 `services.call` 能力的插件，可通过网关调用其他已启用插件提供的服务动作。启用插件即信任该插件，网关不弹出确认卡片、不另建授权存储；网关只负责核对启用状态、清单声明、版本、限流、防绕圈、截止时间与写入去重，具体到资源或协作等级的权限由提供方在执行时自行判断。

| 方法 | 方向 | 请求 `params` | 响应 `result` |
| --- | --- | --- | --- |
| `services.call` | 插件 → 网关 | `{ service, action, params?, operationId?, timeoutMs?, parent? }` | 提供方返回的 `result` |
| `services.invoke` | 网关 → 提供方 | `{ service, action, params, context }` | 动作执行结果 |

- **来源与上下文（`context`）**：`services.invoke` 的 `context` 完全由网关填写，调用方在 `services.call` 中自填的任何来源字段（如 `caller`、`chain`、`context`、`callToken`）一律忽略：
  - `caller`（`string`）：调用方进程的真实 `pluginId`（来自连接身份）。
  - `chain`（`string[]`）：本次调用一路经过的插件列表（根调用为 `[caller]`，嵌套调用追加当前调用方）。
  - `deadlineMs`（`number`）：发出给提供方时还剩的截止毫秒数。
  - `callToken`（`string`）：网关随机生成的短期令牌，仅在本次 `services.invoke` 执行期间、仅在提供方当前连接上有效。
  - `operationId`（`string`，可选）：调用方提供的操作 ID（有副作用动作必填）。
- **调用准入与权限归属**：
  - **网关准入**：双方均已在 `config.yaml` 中启用、提供方可用、调用方清单 `services.uses` 声明了该服务与动作且版本范围满足。未在 `services.uses` 中声明服务或动作，或调用方已被停用，返回 `-32008`（`PERMISSION_DENIED`）。
  - **提供方判断**：具体到某个资源或协作等级（如观察/协助/管理）是否允许，由提供方在处理器中依据 `context.caller` 自行判定；不允许时返回 `-32008`（`PERMISSION_DENIED`），网关原样带回并在 `error.data.from` 中标明 `"provider"`。
  - **排队复查与不收回语义**：排队等待提供方并发槽位的调用，在真正发给提供方之前会重新检查启用状态、清单声明与剩余时间；排队期间调用方被关掉或重载移除了声明，则不发给提供方，直接返回 `-32008`。**已经发出去给提供方的调用不会收回**，只保证之后的调用不再发出；若提供方在中途调低了权限等级，因为它在执行时判断，也会自行返回 `-32008`。
- **防绕圈与层数上限**：
  - 提供方在处理 `services.invoke` 期间继续调用其他服务时，SDK 自动将收到的 `callToken` 作为 `parent` 带上。
  - 若 `chain` 中已包含目标提供方（例如甲调乙、乙调甲）或调用深度超过 `4` 层（第 `5` 层被拦下），返回 `-32602`（`INVALID_PARAMS`，`data.reason` 分别为 `"call_cycle"`、`"max_depth_exceeded"`）。
  - 伪造、已过期、或属于其他插件/旧连接的 `parent` 令牌，返回 `-32602`（`data.reason: "invalid_parent"`）。
  - 不带 `parent` 的调用按新的根调用处理，由并发与排队上限兜底，防止耗尽网关资源。
- **并发与排队上限**：
  - 每个提供方最多同时处理 `8` 个调用，另排最多 `64` 个等待调用；每个调用方最多 `32` 个在途（含排队）调用。超出上限立即返回 `-32009`（`RATE_LIMITED`，`data.reason` 为 `"caller_limit_exceeded"` 或 `"provider_queue_full"`）。
- **截止时间与取消**：
  - 有效超时取 `min(timeoutMs ?? 30_000, 30_000)`；嵌套调用不得超过外层剩余时间，外层已到期则直接返回 `-32002`。
  - 调用方发送 `protocol.cancel` 或超时到期时，网关取消排队中的调用或向提供方转发 `protocol.cancel`。
- **有副作用动作（`effect: true`）与退出行为**：
  - 提供方清单中标记 `effect: true` 的动作必须携带 `operationId`（缺失或超长返回 `-32602`），经 A13 账本按调用方 `pluginId` 隔离去重。
  - 提供方拒绝（`-32008`）属于未执行，账本记为 `failed`（不记为 `unknown`），同一 `operationId` 重发仍返回同一 `-32008` 错误。
  - 执行中途提供方断连或崩溃：有副作用动作返回 `-32003`（`OUTCOME_UNKNOWN`），账本记为 `unknown`，同一 `operationId` 重发不再执行；无副作用动作返回 `-32004`（`CONNECTION_CLOSED`）。
  - 调用方退出时：其排队中的调用立即取消；已发给提供方的有副作用动作继续等待结果并记入账本，供调用方重启后通过 `operations.get` 核对。
- **错误码与提供方错误透传**：
  - 提供方未安装或未启用（`provider_missing`）、自动停用（`provider_disabled`）、版本不符（`version_mismatch`）、动作未声明（`action_unavailable`）、暂不可用/崩溃中（`provider_unavailable`）：均立即返回 `-32005`（`CAPABILITY_UNAVAILABLE`），在 `error.data.reason` 中区分，不等待超时。
  - 提供方返回的业务错误原样透传给调用方，并在 `error.data.from` 中写入 `"provider"`。提供方不得冒充线协议层错误：若提供方返回 `-32700`、`-32600`、`-32001`、`-32004` 或 `-32005`，网关统一改写为 `-32603`（`INTERNAL_ERROR`），`error.data.from` 仍为 `"provider"`。
- **审计日志**：网关仅记录调用方、提供方、服务、动作、结果（`ok` 或错误码）、耗时与 `operationId`，不记录 `params` 与 `result`。
- **共用样例数据**：[`protocol/gateway-plugins/v1/payloads/services-call.json`](../../protocol/gateway-plugins/v1/payloads/services-call.json) 供网关、Go SDK 与 TypeScript SDK 共用校验。

## 17. 插件间事件发布与订阅：`services.publish`、`services.authorize`、`services.snapshot` 与 `services.revoke`

提供方插件声明并在握手时获得 `services.provide` 能力后，可向网关发布自己服务清单中声明过的事件，并在权限变化时收回订阅；订阅方继续使用第 12 节的 `events.subscribe`、`events.unsubscribe` 与 `events.snapshot`，`source` 填 `service:<服务标识>` 且 `object` 必填，队列、断档与续读完全复用 A12 机制。网关不保存授权表、不弹确认卡片，按资源放行由提供方实时判定。

| 方法 | 方向 | 请求 `params` | 响应 `result` |
| --- | --- | --- | --- |
| `services.publish` | 提供方 → 网关 | `{ service, event, object, id, data }` | `{ id, cursor, deduplicated }` |
| `services.authorize` | 网关 → 提供方 | `{ service, event, object, context }` | `{ allow: boolean }` |
| `services.snapshot` | 网关 → 提供方 | `{ service, object, context }` | `{ data: unknown }` |
| `services.revoke` | 提供方 → 网关 | `{ service, object?, caller? }` | `{ revoked: number }` |

- **发布与去重（`services.publish`）**：`service` 必须由当前连接所属插件提供，且 `event` 必须声明在其清单的 `services.provides[].events` 中，否则返回 `-32008`（`PERMISSION_DENIED`）。网关按 `(service, object)` 维护最近 `1_000` 个事件 `id` 的去重表：重复发送相同 `id` 时直接返回原 `cursor` 与 `deduplicated: true`，不重复入队或推进序号。
- **按资源独立游标与防泄露**：每个 `(service, object)` 拥有独立的序号与 `1_000` 条环形缓冲，其他资源的事件不会引起当前资源的游标跳号或缓冲淘汰。订阅方无权访问资源与资源不存在一律返回相同的错误码与错误文案（`-32008`，`"access denied or resource unavailable"`），不从响应、断档提示、序号或日志中泄露其他资源的存在或活动。
- **订阅放行（`services.authorize`）**：订阅方调用 `events.subscribe({ source: "service:<id>", object, event?, after? })` 时，网关先校验 `object` 必填以及订阅方清单 `services.uses` 已声明该服务与事件，再向提供方发送 `services.authorize { service, event, object, context }`（`context` 与第 16 节一致，由网关填入真实 `caller`、`chain`、`deadlineMs` 与 `callToken`）。提供方返回 `{ allow: false }`、返回错误、未实现（`-32601`）或在 `30_000` ms 内无响应，均按不允许处理，统一返回 `-32008`。
- **快照补齐（`services.snapshot`）**：订阅方调用 `events.snapshot({ source: "service:<id>", object })` 时，网关先记录当前 `(service, object)` 的游标位置，再向提供方发送 `services.snapshot { service, object, context }`。提供方返回 `{ data }` 或以 `-32008` 拒绝（网关统一映射为不泄露的 `-32008`）。等待快照期间发布的新事件仍保留在环形缓冲中，快照返回后订阅方可只消费比该游标更新的事件。
- **立即收回与交错裁决（`services.revoke`）**：提供方调用 `services.revoke { service, object?, caller? }` 后，网关立刻移除所有匹配的订阅、丢弃待发队列中的未发事件、不再重发在途批次，并向每个受影响的订阅方发送一次 `events.deliver({ subscriptionId, events: [], ended: { reason: "revoked" } })`。若收回发生时已有 `services.authorize` 或 `services.snapshot` 在途，晚到的「允许」或快照结果作废，不建立订阅也不返回数据。
- **重连、重启与停用**：
  - 订阅方重连或网关重启后，重新订阅都会再次询问提供方 `services.authorize`；放行后按 `after` 补发增量或返回断档，拒绝则拿不到任何事件与快照。
  - 提供方进程退出或暂不可用时，已有订阅保留并标为暂不可用；提供方恢复运行后网关对保留的订阅逐一重新询问 `services.authorize`：仍放行则发一次 `gap: { reason: "provider_restarted" }` 触发订阅方重取快照并继续接收，不再放行则终止并发送 `ended: { reason: "revoked" }`。
  - 订阅方在配置中被关闭或移除 `uses` 声明时，其跨插件订阅立即全部清理。
- **慢订阅方隔离**：`services.publish` 不等待任何订阅方确认；每个订阅方拥有独立有界队列，慢订阅方只触发自身的 `queue_overflow` 断档，不影响提供方或其他订阅方。
- **共用样例数据**：[`protocol/gateway-plugins/v1/payloads/services-events.json`](../../protocol/gateway-plugins/v1/payloads/services-events.json) 供网关、Go SDK 与 TypeScript SDK 共用校验。

## 18. 会话鉴权动作与 MCP 工具：`sessions.call`

插件在清单中声明 `capabilities.required: ["sessions.actions"]` 与 `contributes.sessionActions` 后，可接收来自网关驱动智能体会话的 `fleetherd plugin-call` 或（可选）`fleetherd mcp` 工具调用。`sessionActions` 每项为 `{ id, title, params? }`，`params` 说明这个动作收什么样的 JSON 对象。`fleetherd plugin-actions [plugin]` 按运行中的插件列出调用它的会话能调的动作（只被 `bound` 工具引用的动作只在绑定了该工具的会话里列出），带 `title` 和 `params`。

| 方法 | 方向 | 请求 `params` | 响应 `result` |
| --- | --- | --- | --- |
| `sessions.call` | 网关 → 插件 | `{ action: string, params: object, context: { conversation, platform, agent, topic?, host?, cwd?, callToken } }` | `unknown`（任意 JSON 值） |

- **可信 `context`**：`context` 仅由网关依据已验签的会话令牌（或 `trusted: true` 的外部 MCP 调用方在其 `agents:` 命中的 `hosted` 话题下发起调用时，由网关依据该话题绑定的 agent、host 与 cwd）构造，绝不与调用方 `params` 合并。不受信的外部 MCP 调用方、协调话题及非托管话题一律拒绝。
- **`callToken`**：网关为这次调用生成，调用返回前有效，只能用一次。`grants.request` 把它作为 `sessionCallToken` 传入时，按发起这次调用的对话的 `delegation.confirm` 处理，和在那里开子代理一样：`false` 直接批准，并在那个对话贴一张没有按钮的记录卡；`'first'` 在那个对话所在的话题树里所申请的 agent 都已被人点过时同样直接批准，否则在那个对话弹卡；`true` 一律在那个对话弹卡。不带或已失效时照旧弹卡。
- **限额与取消**：`params` 须为 JSON 对象且不超过 `64 KiB`（`65_536` 字节）；默认超时 `5_000` ms（上限 `30_000` ms），超时或调用方断开会向插件转发 `protocol.cancel`。
- **会话结束事件（`gateway.conversations`）**：声明了 `sessionActions` 的插件可订阅 `source: "gateway.conversations"`（`conversation.ended` / `conversation.deleted`），且仅会收到曾调用过自己的会话事件。
- **可选 MCP 工具（`contributes.tools`）**：每条 `{ name, description, action, inputSchema }` 必须绑定已声明的 `sessionActions`（`name` 匹配 `/^[a-z][a-z0-9_]{0,63}$/`，`description` ≤ 500 字符，`inputSchema` 仅允许顶层 `object` 与基础类型属性）。`fleetherd mcp` 在 `tools/list` 时以 `3_000` ms 超时查询运行中插件工具、以 `<plugin>_<tool>` 暴露且不加 `_meta["anthropic/alwaysLoad"]`，调用时校验参数并走 `sessions.call`，文本结果上限 `64 KiB` UTF-8。
- **独立 CLI 命令（`contributes.cli`）**：可选对象 `{ name, description?, subcommands: [{ name, action, description?, args?, options? }] }`，`name`、子命令与选项名匹配 `/^[a-z][a-z0-9-]{0,63}$/`（保留 `--help`、`--json`、`-h`），每条 `action` 必须指向已声明的 `sessionActions` ID。网关自动生成 shim 与 `--help`，校验参数类型并支持 `--json <json|->`（上限 `64 KiB`），在 `sessionActions[].params` 省略时自动生成 `plugin-actions` 参数说明，遇到 `PATH`/网关命令/更早插件同名冲突时跳过并记录诊断，调用完全走 `sessions.call` 通道与相同退出码。样例见 [`protocol/gateway-plugins/v1/payloads/plugin-cli.json`](../../protocol/gateway-plugins/v1/payloads/plugin-cli.json)。
- **共用样例数据**：[`protocol/gateway-plugins/v1/payloads/sessions-call.json`](../../protocol/gateway-plugins/v1/payloads/sessions-call.json) 供网关、Go SDK 与 TypeScript SDK 共用校验。

## 19. 视图：`views.asset`、`views.open`、`views.close`、`views.call` 与 `ui.emit`

获得 `ui.views` 能力的插件可在 `manifest.json` 的 `contributes.views` 中声明视图数组 `[{ id, title, place: "page" | "side" | "topic", ui? }]`。视图在网页端页面里直接运行：一个 ES 模块，默认导出 `sdk/webview` 的 `defineView(...)`，挂到它自己的元素上（见 [gateway-plugins.md](gateway-plugins.md#插件视图uiviews)）。

| 方法 | 方向 | 请求 `params` | 响应 `result` |
| --- | --- | --- | --- |
| `views.asset` | 网关 → 插件 | `{ view, part: "html" \| "js" \| "css" \| "file", offset, name? }` | `{ text, next? }` |
| `views.open` | 网关 → 插件 | `{ instance, view, params?, context: { operator, topic?, view } }` | `{ ok?: boolean }` |
| `views.close` | 网关 → 插件（通知） | `{ instance, view, reason }` | — |
| `views.call` | 网关 → 插件 | `{ instance, view, method, params?, context: { operator, actor, pluginId, topic?, view } }` | 任意 JSON 值（不超过 1 MiB 减信封） |
| `views.stream` | 网关 → 插件 | `{ instance, view, streamId, purpose, mode: "duplex" \| "download", channel, params?, context }` | `{ ok: true, filename?, contentType?, maxBytes?, maxFrameBytes?, dropPolicy? }` |
| `ui.emit` | 插件 → 网关 | `{ instance?, view?, event, data? }` | `{ delivered: number }` |

- **资源拉取**：`html` 是挂载前放进视图元素的标记，`js` 是视图的 ES 模块，`css` 是样式表；缺少的部分返回空文本。`file` 是 `index.js` 旁边、被模块导入的文件（代码分块），由 `name` 指定：单个路径段，须匹配 `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.(js|css)$`；文件不存在时返回错误。`views.asset` 单片 UTF-8 字节上限 `256 KiB`，单个文件上限 `5 MiB`；末片省略 `next`，非末片 `next` 必须严格大于 `offset`。
- **对外提供**：网关按插件代次和视图各取一次 `html`、`js`、`css`，`POST /api/gateway-plugins/views/open` 应答 `{ ok, instance, title, place, assets: { html, js?, css? } }`，其中 `js`、`css` 为 `api/gateway-plugins/views/assets/<插件>/<目录>/index.{js,css}`，`<目录>` 是脚本和样式内容的 22 位哈希（代码相同的视图共用）。`GET` 该目录下的文件需登录，按客户端支持压缩，带 `Cache-Control: private, max-age=31536000, immutable`；分块文件在第一次被请求时向插件取（`part: "file"`）。未知插件、目录或文件名返回 `404`。样式表缓存前，网关把指向整个文档（`html`、`body`、`:root`）或所有元素（`*`、裸标签名）的规则限制到 `[data-gwp-view-plugin="<插件>"]`，即每个视图元素上的属性。
- **实例与会话绑定**：`views/open` 生成 32 字节随机十六进制 `instance` 并绑定发起打开的登录会话，然后向插件发送 `views.open`；视图声明的 `ui` 高于网关支持的版本时直接以 `ui_unsupported` 拒绝，不询问插件。网页在视图隐藏或被关掉后仍保持挂载并定时发心跳（`POST /api/gateway-plugins/views/heartbeat`；`10 分钟`没有心跳即过期）；`POST /api/gateway-plugins/views/close` 结束实例，登出会结束该会话的全部实例。
- **调用与事件**：
  - `POST /api/gateway-plugins/views/call` 校验实例归属当前登录会话，单实例在途上限 `32`（超出返回 `429`），默认/最长超时 `30s`，消息体上限 `1 MiB` 减信封（`1044480` 字节，超出返回 `413`），然后带上网关生成的 `context` 转发 `views.call`。请求被中止时向插件发送 `protocol.cancel`。
  - `ui.emit` 可按单个 `instance` 或 `view` 的全部打开实例定向推送，复用现有 WebUI SSE 连接但仅投递给实例所属登录会话。事件流重连后网页会通知打开的视图（`onMissedEvents`）以便补拉；插件重启会让它的实例和缓存文件全部失效。
- **共用样例数据**：[`protocol/gateway-plugins/v1/payloads/views.json`](../../protocol/gateway-plugins/v1/payloads/views.json)。
- **有界二进制数据流与文件下载（`views.stream`）**：
  - `POST /api/gateway-plugins/views/stream` 校验 `instance` 归属当前登录会话，限制单实例最多 `8` 条、单插件最多 `32` 条并发流（`429`），签发 32 字节随机一次性 `streamId`（`30s` 附着过期）与一次性 `dataSocket` 通道令牌，并向插件发送 `views.stream`。
  - 完成 `dataSocket` 首行 NDJSON 握手后，网关与插件收发 4 字节大端无符号整型长度前缀二进制帧（单帧上限 `16 MiB`），超限头立即中止不缓冲。
  - `duplex` 模式（实时画面、预览、分块上传）下，WebUI 宿主经同源 WebSocket 连接 `/api/gateway-plugins/views/stream/<streamId>`（严格 `Origin` 校验 `403`、登录校验 `401`、未知/跨会话/过期/重放统一 `404`），并通过 `MessageChannel` 零拷贝转发 `ArrayBuffer`（`streamOpen`、`streamSend`、`streamClose`、`streamOpenResult`、`streamData`）。慢消费者按 `dropPolicy: "drop-oldest"` 丢弃旧帧或在 `4 MiB` 缓冲上限处断开，绝不阻塞控制通道 `views.call`。
  - `download` 模式下，`GET /api/gateway-plugins/views/stream/<streamId>` 将插件帧流式输出为 `Content-Type: application/octet-stream`、`Content-Disposition: attachment`（已清洗文件名）、`X-Content-Type-Options: nosniff`、`Cache-Control: no-store`，边传边查 `maxBytes`（默认 `100 MiB`，硬上限 `256 MiB`），中途超限或断开时销毁响应使浏览器感知未完成并可重新发起下载。
  - 共用样例数据：[`protocol/gateway-plugins/v1/payloads/views-stream.json`](../../protocol/gateway-plugins/v1/payloads/views-stream.json)。

## 20. 声明式网页入口与托管话题控制：`ui.set-entries` 与 `ui.action`

获得 `ui.entries` 能力的插件可在 `manifest.json` 的 `contributes.entries` 中声明入口数组 `[{ id, where, title, icon, show, view?, action? }]`（`where` 为 `"activity" | "topic-tool" | "topic-menu" | "message-menu"`；`show` 为 `"always" | "set"`；`view` 与 `action` 互斥；`icon` 须匹配 `/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/`）。

| 方法 | 方向 | 请求 `params` | 响应 `result` |
| --- | --- | --- | --- |
| `ui.set-entries` | 插件 → 网关 | `{ conversation?, items: [{ id, visible, title?: LocalizedText, badge?: number \| "dot" \| null }] }` | `{ ok: true, scope, count }` |
| `ui.action` | 网关 → 插件 | `{ entry, action, context: { operator, actor, pluginId, conversation?, topic?, message? } }` | `{ message?, openView?: { view, topic?, params? } }` |

- **作用域与整包替换**：`ui.set-entries` 对目标作用域做全量替换（省略 `conversation` 为 `"global"`，否则仅作用于该 `conversation`）。会话级更新要求插件拥有该托管话题或已在该会话中获得会话动作授权。
- **多语言标题**：`contributes.entries[]` 与 `ui.set-entries` 的 `title` 均接受 `LocalizedText`（纯字符串或带必填 `"default"` 键的 BCP-47 语言映射对象，与清单规则一致）。TypeScript SDK（`sdk/typescript/src/localized-text.ts`）与 Go SDK（`sdk/go/localized_text.go` 及 `EntryItem.TitleLocalized`）均已提供对应类型与辅助方法。
- **动作调用与 `openView` 校验**：`POST /api/gateway-plugins/entries/action` 携带网关签发的 `context` 转发到 `ui.action`。若插件返回 `openView`，其中 `openView.view` 必须是同一插件已声明的视图。
- **HTTP 路由与 SSE**：`GET /api/gateway-plugins/entries` 返回所有运行中插件解析后的入口；入口变更通过 WebUI SSE 推送 `gateway-plugin-entries-changed`。插件停止、崩溃、停用或会话结束时自动清空对应状态。
- **托管话题人工控制**：`POST /api/topics/managed-control` 接收 `{ topic, action }`（`"pause" | "resume" | "takeover" | "handback" | "terminate" | "pause-all" | "resume-all"`），执行 B17/B18 人高于插件的状态机约束（`pause-all`/`resume-all` 仅限主话题），插件离线时同样可用，成功后立即重播话题列表。
- **共用样例数据**：[`protocol/gateway-plugins/v1/payloads/entries.json`](../../protocol/gateway-plugins/v1/payloads/entries.json)，由网关、Go SDK（`sdk/go/entries.go`）与 TypeScript SDK（`sdk/typescript/src/entries.ts`）共同校验。

## 21. 托管话题轮次查询与完整回复：`topics.turn`

获得 `topics.manage` 能力的插件可通过 `topics.turn` 查询归属于本插件的托管话题的轮次记录。归属校验与其他 `topics.*` 方法一致（不属于本插件的话题返回 `-32008` `PERMISSION_DENIED`）。

| 方法 | 方向 | 请求 `params` | 响应 `result` |
| --- | --- | --- | --- |
| `topics.turn` | 插件 → 网关 | `{ topicId, turnId?, turnSeq?, includeFullReply? }` | `{ turn?, fullReplyStatus?, fullReply? }` |

- **默认行为不变（省略 `includeFullReply` 或为 `false`）**：`topic.turn.ended` 事件、`topics.get` 及默认 `topics.turn` 仍保持 `turn.reply` 上限 4,000 字符，且不返回 `fullReplyStatus` 和 `fullReply`。传入不存在的 `turnId` 或 `turnSeq` 仍返回 `-32602`（`INVALID_PARAMS`）。
- **跨重启定位轮次**：传入 `turnSeq`（`history.db` 中从 1 开始的轮次序号，已在 `topic.turn.ended` 和 `TopicTurnRecord.turnSeq` 中返回）或 `turnId: "history-<seq>"`，在网关重启后仍可直接从 `history.db` 读到对应轮次。重启前内存生成的 `turn-<uuid>` 不做额外持久化，重启后查询时在 `includeFullReply: true` 下返回 `fullReplyStatus: "unavailable"`（默认模式返回 `-32602`）。
- **读取完整回复（`includeFullReply: true`）**：从 `history.db` 读取该轮已保存的完整回复（上限 200,000 字符），并始终返回 `fullReplyStatus` 以区分四种结果：
  - `"complete"`：从 history 读到非空完整回复且未触及 200k 上限，`fullReply`（及 `turn.reply`）为全文。
  - `"empty"`：该轮在 history 中已结束且回复本来就是空的（如仅执行工具的轮次），`fullReply` 为 `""`。
  - `"truncated"`：已存回复触及 200k 上限（按 `text.length >= 200_000` 判定），`fullReply`（及 `turn.reply`）返回最多 200,000 字符。由于按存储长度判定截断，刚好 200,000 字符的未截断回复会误报为 `"truncated"`，而在 200k 处截断后末尾空白被 `.trim()` 去掉的回复可能漏报为 `"complete"`。
  - `"unavailable"`：找不到该轮（含重启后用旧 `turn-<uuid>` 查询）、history 中无该轮记录或轮次仍在运行且尚无输出；省略 `fullReply`（找不到该轮时同时省略 `turn`）。
- **共用样例数据**：[`protocol/gateway-plugins/v1/payloads/topics-manage.json`](../../protocol/gateway-plugins/v1/payloads/topics-manage.json)（`getTurnFullReply*`），由网关、Go SDK（`sdk/go/topics.go`）与 TypeScript SDK（`sdk/typescript/src/topics.ts`）共同校验。

## 22. 托管话题侧边栏状态：`topics.set-status`

获得 `topics.manage` 能力的插件可通过 `topics.set-status` 为归属于本插件的托管话题设置或清空短纯文本状态和可选悬停提示。归属校验与其他 `topics.*` 方法一致（不属于本插件或未托管的话题返回 `-32008` `PERMISSION_DENIED`）。

| 方法 | 方向 | 请求 `params` | 响应 `result` |
| --- | --- | --- | --- |
| `topics.set-status` | 插件 → 网关 | `{ topicId, text?, tooltip?, tone? }` | `{ topicId, status?, changed }` |

- **校验与纯文本安全**：`text` 与 `tooltip` 均接受 `LocalizedText`（纯字符串或含 `default` 及 BCP-47 键的多语言映射）。`text` 上限 160 字符且禁止控制字符与换行；`tooltip` 上限 500 字符且禁止除 `\n` 外的控制字符。`tone` 为 `"warn"`（这个状态在等人处理）或省略。仅传 `tooltip` 而不传 `text` 返回 `-32602`（`INVALID_PARAMS`）。前端严格按纯文本转义渲染，绝不解析 HTML。
- **清空与去重**：省略 `text` 或传 `text: null` 即清空状态。传入与当前完全一致的状态时返回 `{ changed: false }`，不重复落盘或广播。
- **持久化与插件停用隐藏**：状态随托管话题元数据持久化，跨重启保留，且在 `topics.ensure` 更新元数据时保持不丢；当所属插件未运行或已停用时，网关向 WebUI 省略 `status`，不显示陈旧状态。
- **共用样例数据**：[`protocol/gateway-plugins/v1/payloads/topics-manage.json`](../../protocol/gateway-plugins/v1/payloads/topics-manage.json)（`setStatus*`、`clearStatus*`），由网关、Go SDK（`sdk/go/topics.go`）与 TypeScript SDK（`sdk/typescript/src/topics.ts`）共同校验。

## 23. 普通话题交办、增量读取与跨会话投递：`topics.create-ordinary`、`topics.read-messages`、`topics.deliver`

获得 `topics.manage` 能力的插件可沿用手动建话题规则创建普通（非托管）话题、按单调递增的消息 ID 游标增量读取话题消息，并在主对话、值班与执行者话题之间投递跨会话消息。

| 方法 | 方向 | 请求 `params` | 响应 `result` |
| --- | --- | --- | --- |
| `topics.create-ordinary` | 插件 → 网关 | `{ operationId?, platform?, channel?, under?, agentId?, host?, cwd?, project?, title?, task?, source?, workId?, model?, effort? }` | `{ topicId, conversationKey, platform, channel, thread?, link, agentId, host?, cwd, title, deliveryStatus?, deduplicated }` |
| `topics.read-messages` | 插件 → 网关 | `{ topicId, sinceMessageId?, limit?, includeTools? }` | `{ topicId, conversationKey, link, agentId, host?, cwd, title?, busy, backgroundTasks?, waitingForHuman, latestTurn?, messages, nextMessageId, hasMore }` |
| `topics.deliver` | 插件 → 网关 | `{ operationId?, topicId, text, display?, source, sourceTopicId?, workId?, noticeOnly?, urgent?, notifyTitle? }` | `{ topicId, conversationKey, status, source, workId?, deduplicated, pushStatus? }` |

- **与手动建话题一致且独立于插件（`topics.create-ordinary`）**：显式传入的 `agentId`、`host`、`cwd`、`project` 优先；未指定时按普通新话题默认智能体（`routing.default`）及默认服务器工作目录解析。创建结果不写 `managed` 记录，插件停用或停止后普通话题保持完整可用。相同 `operationId` 重复调用直接返回缓存结果，不重复建话题或派工。
- **按消息 ID 游标增量读取（`topics.read-messages`）**：仅读取大于 `sinceMessageId` 的原文消息并返回单调推进的 `nextMessageId`。默认（`includeTools: false`）过滤工具调用日志（`role === "tool"`）但仍推进游标；仅在显式要求深入验收时传 `includeTools: true`。
- **话题 `backgroundTasks` 计数（`topics.get`、`topics.list`、`topics.read-messages`、`topic.turn.ended`）**：汇总智能体自身上报的后台任务与绑定本会话的唤醒型 `--bash` 命令（`schedule background`、`schedule add --bash … --wake`），从命令启动一直算到叫醒轮次开始（包含命令刚结束到叫醒开始之间的空当）。不唤醒本会话或属于其他话题的命令不计入；当智能体自身不上报后台任务且没有这类命令时省略该字段。
- **受保护的跨会话投递（`topics.deliver`）**：要求显式来源 `source`（可选 `workId`），目标忙碌时自动排队（`queue: true`），执行 `CrossSessionGuard` 防环与限流，并拒绝私密智能体、外部协调话题、迭代话题及已暂停插件的投递。`display` 是页面上代替 `text` 显示的文字，适合 Agent 的回复里会完整说明的消息；Agent 收到的仍是 `text`。设置 `noticeOnly: true` 时仅向话题投递未读提示而不唤醒智能体回合（`status: "posted"`）；设置 `urgent: true` 时会尝试触发平台 Web Push（`pushStatus: "sent" | "unavailable"`），推送不可用时降级为页内话题提示。
- **普通话题只读观测、分页与定时任务失败事件**：经授权的插件（如 `super-agent`）可在 `topics.list` 传入 `includeOrdinary: true`，并订阅带 `ordinary: true` 标记的只读 `topic.inbound` / `topic.turn.ended` 事件（始终排除私密智能体）。`topics.list` 支持可选分页参数 `limit`（`1..500`，仅传 `cursor` 时默认 `100`）和 `cursor`（不含该 `topicId` 的升序游标），还有后续话题时返回 `nextCursor`，并自动按字节预算控制单页远低于 `MAX_FRAME_BYTES`；不传 `limit`/`cursor` 的老插件行为不变。任一网关回应超过 `MAX_FRAME_BYTES` 时，网关会立即返回 `-32603`（`INTERNAL_ERROR`）并附带 `data: { reason: "frame_too_large", method }`，且保持连接可用。网关定时任务失败会通过 `gateway.triggers` 发布 `schedule.failed` 事件。
- **共用样例数据**：[`protocol/gateway-plugins/v1/payloads/topics-manage.json`](../../protocol/gateway-plugins/v1/payloads/topics-manage.json)（`listRequest`/`listResult`、`createOrdinary*`、`readMessages*`、`deliver*`），由网关、Go SDK（`sdk/go/topics.go`）与 TypeScript SDK（`sdk/typescript/src/topics.ts`）共同校验。

## 24. 停止普通话题当前回合：`topics.stop`

`topics.stop` 是**独立授权的通用插件能力**（不打包在 `topics.manage` 内，也不写死在特定插件 ID 上），允许获授该能力的插件停止指定普通话题的当前回合，效果等价于人在该话题发 `/stop`（仅中断当前回合、挂起提问/转写、子代理和旁路问题，保留会话与上下文）。

| 方法 | 方向 | 请求 `params` | 响应 `result` |
| --- | --- | --- | --- |
| `topics.stop` | 插件 → 网关 | `{ operationId, topicId, reason?, sessionCallToken?, cardActionToken? }` | `{ topicId, conversationKey, status, stopped, outcome, actor, stoppedAt, subAgentsStopped?, sideQuestionsStopped? }` |

- **网关侧强制仅限人类授权**：必须提供 `sessionCallToken` 或 `cardActionToken` 二选一。
  - `sessionCallToken` 必须来自人类发起的当前回合（`askedByPerson === true`），且**禁止**来自值班会话或后台工作会话（`managed.role === "work"` 一律以 `PERMISSION_DENIED` / `work_session_forbidden` 拒绝）。
  - `cardActionToken` 由网关在真实人类点击卡片按钮时一次性签发，并随 `gateway.cards` 的 `card.action` 事件下发；重复使用、过期或跨插件使用一律拒绝（`invalid_card_action_token`）。
- **目标边界**：拒绝 `private: true` 智能体名下的话题（`private_agent_forbidden`）以及托管话题（`managed_topic_forbidden`）。若目标普通话题当前无运行中的回合，网关如实返回 `{ status: "idle", stopped: false, outcome: "idle" }`。
- **续接卡死计数（`reconnectStalls`）**：`topics.list` 摘要在计数大于 0 时附带可选字段 `reconnectStalls`，便于巡检识别重启续接循环；成功停止当前回合后会清零该计数。
- **共用样例数据**：[`protocol/gateway-plugins/v1/payloads/topics-stop.json`](../../protocol/gateway-plugins/v1/payloads/topics-stop.json) 与 [`protocol/gateway-plugins/v1/payloads/ui-cards.json`](../../protocol/gateway-plugins/v1/payloads/ui-cards.json)（`actionEvent.actionToken`），由网关、Go SDK（`sdk/go/topics.go`、`sdk/go/cards.go`）与 TypeScript SDK（`sdk/typescript/src/topics.ts`、`sdk/typescript/src/cards.ts`）共同校验。

## 25. 插件通知与 Web Push：`ui.notify`

获得 `ui.notifications` 能力的插件可通过 `ui.notify` 发布面向用户的通知。通知会跨重启持久化，展示在 WebUI 右侧通知面板中（支持未读计数、标已读与点击打开目标视图），并默认触发浏览器 Web Push 推送。

| 方法 | 方向 | 请求 `params` | 响应 `result` |
| --- | --- | --- | --- |
| `ui.notify` | 插件 → 网关 | `{ operationId, id?, group?: { id?, title?: LocalizedText }, title: LocalizedText, body?: LocalizedText, push?, tag?, topic?, openView?: { view, title?: LocalizedText, key?, topic?, params?, mode?: "tab" \| "fullscreen" }, at? }` | `{ ok: true, id, pushed: boolean }` |

- **幂等与持久化**：`operationId` 为必填项（严格模式校验；省略 `id` 时默认取 `operationId`，省略 `at` 时默认取网关当前毫秒时间戳）。通知持久化保存在 `<configDir>/plugin-notifications.json`（单插件上限 50 条，总计上限 200 条）。相同 `operationId` 的重复调用由副作用操作账本直接幂等重放、不重复执行；不同 `operationId` 但相同 `(pluginId, id)` 的重复调用返回 `{ ok: true, id, pushed: false }`，不会重复发送 Web Push；插件或网关重启后，历史通知仍保留在 WebUI 通知面板中。
- **Web Push 与主话题去重**：`push` 默认为 `true`。若传入 `topic` 且可解析为 WebUI 话题，网关会取消该话题待发的状态推送定时器、在 60 秒内抑制该话题的非提问阶段推送（用户再次发消息时立即解除），并默认以解析后的话题 ID 作为 Web Push `tag`，避免完成通知与主对话汇报连发多条重复推送。
- **目标视图校验（`openView`）**：传入 `openView` 时，`openView.view` 必须是该插件在 `contributes.views` 中声明的视图。点击浏览器推送或通知面板条目均可直接打开对应插件视图。
- **HTTP 路由与 SSE**：`GET /api/gateway-plugins/notifications` 返回持久化通知及解析后的 WebUI 话题 ID；变更时通过 WebUI SSE 广播 `gateway-plugin-notifications-changed`。
- **共用样例数据**：[`protocol/gateway-plugins/v1/payloads/ui-notifications.json`](../../protocol/gateway-plugins/v1/payloads/ui-notifications.json)，由网关、Go SDK（`sdk/go/notifications.go`）与 TypeScript SDK（`sdk/typescript/src/notifications.ts`）共同校验。
