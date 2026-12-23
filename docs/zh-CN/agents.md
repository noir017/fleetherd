# 智能体

[English](../agents.md) | 简体中文

| Harness | 启动方式 | 额外安装 | 认证 |
|---|---|---|---|
| `claude` | 内置 [claude-agent-acp](https://www.npmjs.com/package/@agentclientprotocol/claude-agent-acp) | 无 | `claude /login` 或 `ANTHROPIC_API_KEY` |
| `codex` | `codex-acp` | [@agentclientprotocol/codex-acp](https://www.npmjs.com/package/@agentclientprotocol/codex-acp)（`npm i -g`） | Codex CLI 登录态 |
| `opencode` | `opencode acp` | OpenCode CLI | OpenCode 登录态 |
| `agy` | `agy acp` | Antigravity CLI 1.5+ | `agy` 的 Google 登录态（系统钥匙串），或[模型网关](#经模型网关) |
| `custom` | 你的 `command` + `args`，或一个 [`connect`](#已经在运行的智能体connect) 地址 | 任意 ACP 可执行文件或服务 | 由智能体自身决定 |

只有 HTTP API 的服务不需要单独的 harness：[`fleetherd api-agent`](#http-apiapi-agent) 把它包成
ACP 智能体，按 `custom` 启动。本身已经在 TCP 上讲 ACP 的服务，用 [`connect`](#已经在运行的智能体connect)
直接连过去，不用启动。

每个智能体可设 `cwd`、`env`、`args`、尽力传递的 `model`、[固定会话选项](#固定会话选项)、
[启动前钩子](#启动前钩子)、[权限等级](#权限等级)、[额度命令](#额度命令)、[私有](#私有智能体)开关，以及——网关不认识的 harness 用的——
[自己的指令文件](#自己的指令文件)。设了 `host:` 就跑在另一台机器上、经 ssh 连接，见[远程主机](remote-hosts.md)。
支持会话恢复的智能体，上下文可跨重启保留；智能体自己声明的斜杠命令不会全局注册，而是通过
它的 `/<agent>` 菜单调出（见[聊天命令](chat-commands.md#智能体命令)）。
`doctor` 会逐一校验已配置的 harness。

## 固定会话选项

`options` 用来固定智能体自己的 ACP 会话配置选项——聊天里没有对应命令的那些，按 harness
上报的 id 写（`context`、`fast`、`mode`）。每个选项在会话启动时应用一次，切换模型后再应用一次，
位置在对话自己的 `/effort` 之前，所以聊天里选的档位仍然优先。当前模型不提供的 id 会跳过并在
日志里写一行，不会硬塞：选项集合属于模型，换模型就会变。

```yaml
agents:
  - id: cur
    harness: custom
    command: cursor-agent
    args: [acp]
    options:
      context: 500k
      reasoning_effort: xhigh
      fast: false
```

`command` 名为 `cursor-agent` 的 `custom` 智能体还会被告知：本客户端能渲染*参数化*模型选择器。
Cursor 的 ACP 服务端随后把模型、上下文大小、思考深度和 fast 模式作为独立选项上报，而不是每个模型
只给一个预先组合好的变体——这正是 `/effort` 在它上面可用的原因，也是上面 `options` 能固定的前提。
在旧的平铺列表里，cursor 没有预先组合过的组合（比如 500k / Extra High / Fast Off）根本选不到。
可执行文件必须叫 `cursor-agent`；换成别的名字的软链就还是平铺列表，上面的固定项会被跳过并记日志。

## 自己的指令文件

`instructions` 写明这个智能体的 harness 在它所在机器上读哪个用户级文件——`custom` harness 就是靠它拿到
[写给所有智能体的工作偏好](instructions.md)——以及它拿 `common.md` 旁边的哪一层：

```yaml
agents:
  - id: mh
    harness: custom
    command: my-harness
    instructions:
      file: ~/.my-harness/AGENTS.md
      layer: my-harness
```

`~` 按智能体运行时的 home 解析（`env.HOME` 覆盖也算）；`layer` 不写就用智能体的 id，pod 里的智能体用
`pod.yaml` 里的 id、不带 `@host`。文件所在目录不存在就什么都不放。见[写给所有智能体的工作偏好](instructions.md)。

## 私有智能体

私有智能体不用其他智能体共用的任何东西，也不给它们留下任何东西。

```yaml
agents:
  - id: cc-private
    harness: claude
    private: true
    env:
      HOME: /home/me/private-home
    instructions:
      file: ~/.claude/CLAUDE.md
      layer: cc-private
```

- **不给它任何技能。** 自带技能和[托管技能](skills.md)都不放给它，它的 `skills` 工具不提供，
  `fleetherd skills` 也拒绝它。
- **只给它自己的指令。** 不给 `common.md`，只给它那一层：harness 的那层（`claude.md`），或者
  `instructions.layer` 指定的那层——想让它有自己的一层就这么设。
- **共用的东西都读不到它。** 它派的子任务和审核者也必须是私有智能体；[自动复盘](skills.md#auto-review)
  跳过它的会话；`fleetherd sessions` 对所有不是私有的智能体、以及[外部调用方](external-mcp.md)隐藏它的会话。

它的 harness 自己读的东西不归网关管：装在它所在 home 里的 MCP 服务、钩子和技能——比如以钩子加 MCP
服务接入的记忆服务。所以用 `env.HOME` 给它一个自己的 home：harness 从那里读配置，网关也把这个智能体的
文件放到那里。那个 home 里只放它该有的：去掉那些服务和钩子的 harness 配置，以及它需要的你那边东西的链接
（`~/.gitconfig`、`~/.ssh`）。私有智能体没设 `env.HOME` 时，网关加载配置会告警。

[`connect`](#已经在运行的智能体connect) 智能体在这里没有 home：除了指令，它有的是它自己的服务给的东西，
所以在它那一层里写明不该用什么。

这只是不把东西递给它，不是沙箱。它仍以你的用户身份运行，有 shell 就能读你的 home、访问你能访问的任何服务。
私有的活也请放在单独的话题里：复盘和 `sessions` 按会话里最后回答的智能体判断，同一个话题在私有和非私有
智能体之间切换，两边就混在一起了。

## 已经在运行的智能体（`connect`）

已经在运行、在 TCP 上讲 ACP 的服务（比如一个驱动网页的守护进程）是连过去而不是启动：`custom`
智能体用 `connect` 代替 `command`。

```yaml
agents:
  - id: gemini-task
    harness: custom
    connect:
      url: tcp://driver:7790       # 从智能体所在机器拨号：本机，或它的 host
      tokenFile: ~/.driver/token   # 可选；在那台机器上读，放进 initialize 的 _meta
      meta:                        # 可选；原样放进 initialize 的 _meta
        driver: { site: gemini-task, profile: main }
    permissions: ask
```

每个会话开一条自己的连接，这条连接就是该会话的 stdin 和 stdout：结束会话（`/kill`、End agent、空闲回收）
时，正在跑的一轮先收到 `session/cancel`，然后半关闭连接。设了 `host:`（或写在 pod 的 `pod.yaml` 里）时由
那台机器的 fleetherd-remote 拨号，所以只有那台机器能到的地址（它私有网络里的容器）也能用，而且每个会话
在那边不再起任何进程。

智能体在 `initialize` 的 `_meta` 里得知自己的身份：`meta` 原样，再加
`fleetherd: { token, host, instructions }`——`tokenFile` 的内容、智能体所在机器的名字，以及给它的
[常驻指令](instructions.md)（common.md + `<id>.md`，id 不带 pod 的 `@host`），也就是 harness 本来会从
自己的文件里读到的内容。所以 `command`、`args`、`env` 和 `instructions` 不适用；`cwd`、`permissions`、
`quotaCommand` 等照常。connect 智能体不能做[评审](sub-agents.md)，评审需要一个属于它自己的进程。

它能用到的网关工具只有经[外部 MCP 入口](external-mcp.md)这一条路，所以也只告诉它这些：常驻技能（`skills`，
网页智能体用入口的 `skills` 工具读）和它所在的话题（`topic`，传给 `tasks` 用）只在某个 `mcp.callers[]`
的 `agents` 列了这个智能体、且给了对应工具时才发。没有任何调用方列它的智能体，只拿到 token、所在机器和
常驻指令，不会被告知它没有的工具。

所以新加一个最多要改三处，常常分在三个文件里：定义里的 `tokenFile`（pod 上的智能体就是那台主机的
`pod.yaml`）；要用网关工具的话，把它的 id 加进某个调用方的 `agents`（config.yaml）；要有它自己的指令的话，
建 `instructions/<id>.md`。漏一处不会报错——服务拒绝连接、它不知道有工具、或者只拿到 common.md——所以
`fleetherd doctor` 会把每个 connect 智能体的这三处列出来，和配置其他部分矛盾的地方给出警告并写明要加的那一行：
同一台机器上另一个连同一服务的智能体带了 `tokenFile` 而它没带（那个服务验令牌，它每次都会被拒）、本机上的
令牌文件不存在或为空、调用方的 `agents` 里写了不存在的智能体。加完跑一遍。

连接断了（服务重启、网络抖动）时，这一轮不报错，而是等它回来：最多两分钟里按退避重新拨号（1、2、4、8 秒后，
之后每 15 秒），连上后重新加载会话，从服务停下的地方接着收这一轮。短暂抖动什么都不说；超过 10 秒发一行 ⚠️，
连回来再发一行 ✅。网关自己绝不把消息再发一遍：在 `initialize` 里声明了 `_meta.fleetherd.promptId` 的服务，
每条 prompt 都带一个 id（点 Resend 重发时 id 不变），同一个 id 只收一次；只声明了 `reconnectTurn` 的，这一轮
已经出过回复文字才接着收，否则照旧报错。只有两种情况这一轮会以 ❌ 加 Reconnect / Resend（或 Retry）按钮结束：
两分钟用完仍连不上；或者服务回来了却起不来（回了错误，或 30 秒没应答），这时立刻结束。已经写出来的内容都保留。
拨号被拒的消息，等服务应答后再发出去。

## 启动前钩子

`hooks.preLaunch` 是一条命令。每次启动智能体进程之前，守护进程都会先跑它，
等它结束再启动。这包括会话的第一条消息、`/new`，以及空闲回收或崩溃后的重启。
智能体启动前必须就位的东西可以放在这里：

```yaml
agents:
  - id: boxed
    harness: custom
    command: docker
    args: [exec, -i, my-agent, my-agent, --acp]
    hooks:
      preLaunch: docker start my-agent >/dev/null
```

- 用 `bash -lc` 执行，工作目录是会话的目录，环境变量用智能体的 `env`。所有 harness
  都能用，不限于 `custom`。
- 每个智能体进程启动前跑一次。每个会话有自己的进程，所以钩子会跑很多次，
  要能重复执行。
- 非 0 退出或超过 60 秒没结束，这一轮就会失败，并附上它最后的输出，智能体也不会启动。
  下一条消息会重新尝试。
- 钩子运行期间发 `/stop` 会取消它。
- 它留在后台的进程（`ssh -fN`、`cmd &`）会继续运行，守护进程不会等它们。
- 最近 20 次的完整输出保存在 `~/.config/fleetherd/hooks/<agent-id>/`。
- `${VAR}` 和其他配置字符串一样，在加载配置时展开。想让 shell 在运行钩子时再展开，
  就写 `$VAR`。

钩子不能在聊天里（`/setting`）修改，否则就等于允许从聊天里在你的机器上执行任意命令。

## 一轮失败之后

默认情况下，一轮失败会显示 ❌ 和原因，然后等你处理。聊天能显示按钮的话，❌ 上会带 **Retry**：
把这一轮的消息（连同附件）再发一次；配置了不止一个智能体时还有 **Retry with another agent**：
先选智能体再发。点任何一个都会取消正在等待的自动继续。话题还没有会话时，换上的智能体直接接管
这个话题；已经有会话的话题不换智能体，消息会发到给另一个智能体新开的话题里——两者在同一台机器上
时沿用同一个目录。之后再跑了一轮，按钮就会撤掉。企业微信和钉钉没有按钮，❌ 只是文字。

如果智能体根本没收到这条消息——进程没起来，或者连不上它所在的主机——❌ 会写明这一点，这条消息会
跟着下一轮一起送过去：你的下一条消息、自动继续、子智能体的进展卡片都算。点 Retry 则由它来送，
不会送两次。定时任务的提示词、自动继续的那句话和斜杠命令不会被带到下一轮。网关重启后这些都不保留。

智能体进程没能启动时，❌ 会分清是哪一种：没有回应 `initialize`（检查启动命令和那台机器），
或者回应了，但之后 `session/new` 失败或没有回音（命令没问题，要查它背后的模型服务、中继或网络）。
两种都会附上智能体最后写到 stderr 的几行。

`hooks.turnFailed` 可以多做两件事：对那些通常会自己恢复的失败自动继续，以及跑一条命令来提醒你。

```yaml
agents:
  - id: cc
    harness: claude
    hooks:
      turnFailed:
        continue:
          on: [service, connection, limit, hung, restart]   # 默认值
          message: 继续          # 像你亲手输入一样发给智能体（默认：continue）
          max: 3                # 最多连续几次（默认 3）
          backoffMs: 30000      # 第一次等多久；每次翻倍，最多 10 分钟
        command: curl -s -d "$FLEETHERD_TURN_FAILURE" https://ntfy.sh/my-topic
```

`on` 可以写的原因：

| 原因 | 发生了什么 |
|---|---|
| `service`、`limit`、`connection`、`access`、`request` | 模型服务出错：故障、频率或用量限制、连接断开、登录问题、请求被拒。Claude Code 会报这几种；harness 以 `refusal` 结束并写明原因时也会归到这几类 |
| `provider` | 模型服务出错，但智能体没给出具体类型 |
| `hung` | 智能体 10 分钟没有任何输出 |
| `startup` | 智能体进程没能启动 |
| `preLaunch` | [启动前钩子](#启动前钩子)失败 |
| `restart` | 这一轮进行中网关停了（网关重新启动时发现） |
| `other` | 其他所有情况，包括不报失败类型的 harness 的所有失败 |

- 每次自动继续前都会先在聊天里说明（`↻ … sending "继续" in 30s (1/3)`），然后作为单独的一轮发出。
  等待期间你发任何消息、`/stop`、`/new` 或 `/kill` 都会取消它。
- 一轮正常结束会把计数清零。连续失败 `max` 次后，聊天里会说明不再继续，这个话题会被列为失败。
- `limit` 是智能体账号的限制，所以这个智能体的所有会话一起等：等待结束时先继续其中一个，
  它成功了（或者这个智能体任何一轮正常结束了）其余的再一起继续；又撞上限制就把等待时间翻倍。
  一次限流里这个智能体总共只继续 `max` 次，而不是每个会话各 `max` 次；用完后，所有还在等的会话都留给你处理。
  智能体处于限流期间，发给它所在话题的子智能体进展也会先压住——话题里只提示一次——限流解除后再送。
  这一点对没配 `continue` 的智能体同样生效。
- 默认列表里没有 `access` 和 `request`，因为没登录、请求被拒（包括没写原因的拒答），继续多少次也没用。
- `command` 在每次失败后运行，在智能体自己的机器上用 `bash -lc` 执行。失败信息以 JSON 放在
  `$FLEETHERD_TURN_FAILURE` 里：`agent`、`conversation`、`reason`、`message`、`at`，安排了自动继续时还有
  `continuing`。它不影响这一轮，输出保存在 `~/.config/fleetherd/hooks/<agent-id>/`。
- 被重启打断的一轮，网关回来后会在它的话题里说明（`⚠️ The gateway restarted before this turn
  finished`），不管有没有自动继续。

ACP 智能体也可能以 `stopReason: refusal` 结束一轮，而不是给出回答——CodeBuddy 在上游拒绝请求时
会这样，模型自己拒答时也会。写明原因的 refusal 一律算失败，即使这一轮已经输出过文字或开过工具：
是上游拒绝了这一轮，原因按普通服务故障归类（额度拒绝是 `limit`，默认列表会继续）。没写原因的
是模型自己拒答：只有这一轮没有任何可见输出才算失败，归为 `request`；已经先发过解释的（Claude
会把拒答解释当普通消息发出来）正常结束，那段解释就是回答。

## 权限等级

`permissions` 决定智能体不经你同意能做多少事。一个等级同时定两件事：harness 跑在哪个会话模式下（这决定它会问什么），
以及网关怎么处理它问的——直接批准，还是在聊天里用按钮问你。

| 等级 | 网关 | harness 的模式 |
|---|---|---|
| `plan` | 问你 | 它的计划模式：先出方案再动手 |
| `ask` | 问你 | 改文件、跑命令前都会问的模式 |
| `edits` | 问你 | 工作目录里改文件直接放行、跑命令前问的模式 |
| `auto` | 批准 | 由它发请求、而不是自己内部决定的模式 |
| `full` | 批准 | 它的免确认模式：什么都不问，也没有沙箱 |

```yaml
agents:
  - id: cx
    harness: codex
    permissions: ask
```

各 harness 自己报告有哪些模式，某个等级只在它有对应模式时才提供——只有 `ask` 例外，完全报不出模式的
harness 也有（见脚注 2）。2026-11-18 实测：

| harness | `plan` | `ask` | `edits` | `auto` | `full` |
|---|---|---|---|---|---|
| Claude Code（`claude`） | `plan` | `default` | `acceptEdits` | `default` | `bypassPermissions`¹ |
| Codex（`codex`） | — | `read-only` | `workspace-write` | `workspace-write` | `agent-full-access` |
| OpenCode（`opencode`） | `plan` | — | — | `build` | — |
| CodeBuddy（`custom`） | `plan` | `default` | `acceptEdits` | `default` | `bypassPermissions` |
| agy、gemini、dsh | — | —² | — | （不改） | — |

¹ claude-agent-acp 以 root 身份、不在沙箱里运行时不提供：Claude Code 在那种环境下拒绝这个模式。
² 这些 harness 也提供 `ask`，即使它们报不出对应模式。此时只有网关这一半成立：它实际发出的请求都会交给你，
不请示就做的事拦不住。agy（1.5.1，2026-11-06 实测）就是跑命令前会问、改文件不问。

- 不写 `permissions` 就是有等级之前的行为：所有请求一律批准，harness 保持它当前所处的模式——有正在运行的会话就用它
  报的模式，没有就用 `options.mode` 钉的值。这一行会显示这个状态相当于哪个等级，并标为未设置（什么都没存）：
  模式是 `bypassPermissions`、`agent-full-access` 或 CodeBuddy 的 `fullAccess` 时显示 `full`（什么都不问），
  其余显示 `auto`（问什么批什么）。明确设成 `auto` 时，会把 harness 放进上表里的模式。
- 在聊天里用 `/setting permissions.<智能体> <等级>` 修改，或在[设置页](settings.md)该智能体的卡片上改；pod 声明的
  智能体写进 `podPermissions`。改动立即生效：正在运行的会话马上切到新模式，下一个请求按新等级处理。harness
  仍可能自己切模式——比如你批准了 Claude Code 的计划，它就会离开 `plan`——而会话重新开始时（`/new`、重启、
  空闲回收）会回到等级对应的模式。
- `fleetherd api-agent`（`harness: custom`、`args: [api-agent, …]`）是只有一个等级的智能体。它只调云端 API，
  本机不执行任何东西，也从不发权限请求，所以只提供 `auto`；设成别的等级会被拒绝，并说明原因。
- Claude Code 也可能一开始就在自己做决定、不来问的模式里，见 [Claude Code](#claude-codeclaude)。
- 每个请求会在聊天里发一条消息，写着要执行的命令，按钮是智能体自己给的选项（「Allow」「Reject」等）。
  改文件或写文件的请求还会带上要改的内容（diff，或将要写入文件的文本），这样你批准的是具体改动，
  而不只是一个文件名。请求退出计划模式时，卡片会带上计划本身。点按钮作答；直接打字的话，那句话会
  作为你的下一条消息交给智能体。
- 1 小时没人点就自动拒绝。智能体会被明确告知是没人回应，不是你拒绝的，这一轮继续进行。半小时时会提醒一次。
- `/stop` 会连同这一轮一起取消待处理的请求。
- 定时任务也会问。以前是自动批准，但智能体可以给自己排定时任务，设成要问的智能体就能借「稍后再问」绕过你。
- 没有按钮的平台（钉钉、企业微信）没法问，请求会被拒绝，同样会告诉智能体原因。

每个模式具体做什么由 harness 决定。下面是 2026-11-18 在一轮「写一个文件、跑一条命令」里实测到的：

- **Codex。** `read-only` 和 `workspace-write` 改文件和跑命令前都会问。它的命令在自己的沙箱里跑，沙箱起不来时
  （没有 user namespace 的容器）命令会失败，除非 Codex 申请在沙箱外运行——它不一定会申请。这种环境下能跑命令的
  是 `full`。不设等级时 Codex 停在 `agent` 模式，它内部的审核会直接拒掉改文件和跑命令，不问任何人。
- **OpenCode。** 它的模式是 agent，不是权限模式：`build` 什么都不问，除非 opencode.json 里把 `permission`
  设成 `ask`；`plan` 只读。
- **CodeBuddy。** `plan` 下每个动作都问，只读命令也问，卡片上还会给出「退出计划模式」的选项。
- **agy。** 不使用它的模式。当天读不到（登录已失效），而且上次实测时它的 `default` 模式跑命令前会问、在工作
  目录里写文件却不问。这也是给它提供 `ask` 的原因，说明里写明了这一点：agy 实际发出的请求仍然会交给你，
  它改文件则不会等你。

## 额度命令

Web 界面的状态栏会显示智能体的用量额度——前提是它的 harness 报得出来：

- **agy**：靠 `agy -p=/usage`。
- **登录 claude.ai 订阅的 claude**：边用边报 5 小时和每周两个窗口——`Claude 5h 73% (1h 30m)`、
  `Claude wk 40% (2d 3h)`，套餐有按模型的周额度时还会有 `Claude Opus wk` 之类。它只在窗口变化时才报，
  所以状态栏可能晚一轮。
- **走中转的 claude**（环境里设了 `ANTHROPIC_BASE_URL`）什么也不报，于是网关去问：在智能体所在的机器上，
  用智能体自己的地址和 key（`ANTHROPIC_API_KEY` 或 `ANTHROPIC_AUTH_TOKEN`），向
  `ANTHROPIC_DEFAULT_HAIKU_MODEL`（默认 `claude-haiku-5-5`）发一个只要 1 个 token 的 `/v1/messages`，
  读返回头里的 `anthropic-ratelimit-unified-*`——前面挂着订阅账号的中转会把它们原样带回来。探测在智能体
  被使用时发（见下文），两次之间至少隔 8–12 分钟（随机取）；智能体闲着时从不发，所以不会提前开启
  5 小时窗口。返回里没有这组头的中转，在智能体配置改动之前不再问；探测失败什么也不显示，只记一次日志，
  并从 15 分钟退避到 2 小时。需要智能体机器上有 `bash` 和 `curl`；key 经标准输入交给 curl，不出现在
  任何命令行里。

读数属于智能体，不属于某个对话：同一个智能体的所有话题显示同一份数字，不管是哪个话题的那一轮读到的，
新读数一到，所有话题同时更新。读取时机是会话第一次出字、每轮结束，以及这个智能体上有一轮在跑时每
10–20 分钟（随机取）一次——所以跑上几个小时的一轮，状态栏也一直是新的。没人在用的智能体从不读取。
重置时间已过的窗口显示为已重置——`Claude 5h 100% (已重置)`——直到下一次读数说明重置后又用掉了多少；
如果那时有一轮在跑，会在重置后半分钟读一次。鼠标悬停在额度上能看到读取时间。

harness 报不出来时，用 `quotaCommand` 补上——经[模型网关](#经模型网关)的 agy，或者挂在一个多账号池
代理后面的任何智能体——它会取代 harness 自己报的任何读数。它是一条 `bash -lc` 命令，在智能体所在机器上、
带智能体的环境变量运行，时机同上，最多每 10 秒一次。输出与 `agy -p=/usage` 相同，每个额度池一行、
用制表符分隔——池、窗口、剩余百分比、重置时间：

```
Gemini Models	Five Hour Limit Remaining	54%	2026-11-14T08:13:48Z
Claude	Weekly Limit Remaining	24%	2026-12-02T12:00:00Z
```

池按第一列命名：`Gemini …` 是 Gemini，agy 的 `Claude and GPT models` 是 3P，沿用 agy 的叫法；其他名字
照原样显示，所以 `Claude`、`Claude Opus` 和 claude 自己报的是同一批池。末尾的 `(…)` 是备注，括号里只有
一个词时表示账号。每周、5 小时、1 小时、每天、每月这几种窗口显示成简称，别的窗口照原词显示（`Agent Hours
Remaining` → `agent hours`）；只有没写窗口或没有百分比的行会被跳过并写进日志。agy 的 `/usage` 也改由
这条命令回答，它在那里的输出也算一次读数。命令失败或没有输出时，保留上一次的读数。

```yaml
agents:
  - id: ag
    harness: agy
    quotaCommand: ~/.local/bin/pool-quota
```

如果代理把多个账号做成粘性会话池（例如 CLIProxyAPI），可以配 `quotaAccountHeader`，让每个对话只显示实际粘到的那个账号的额度，而不是全池平均值。让 `quotaCommand` 输出 JSON 数组，每条带 `account`（可读名）和可选的 `accountKey`（上游不透明 ID）；守护进程通过本机回环 relay 无缓冲地观测指定响应头，并自动把状态栏过滤到当前会话对应的账号（上游 failover 换号时自动跟随）：

```yaml
agents:
  - id: ag
    harness: agy
    quotaCommand: ~/.local/bin/cpa-antigravity-quota --json
    quotaAccountHeader:
      header: X-CPA-TRACE-ID
      pattern: '^[^-]+-([^-]+)-'
```

## Claude Code（`claude`）

网关通过适配器 claude-agent-acp 和 Claude Code 对话。网关自带 0.119.2，给本机用；[远程主机](remote-hosts.md)上装的是哪一版，
就用哪一版。新版适配器的几个默认行为变了，网关不替你改：

- **新会话默认是 Auto 模式**（0.101.0 起）。没写 `permissions` 的智能体会进 Claude Code 自己的 Auto 模式，命令能不能跑由它
  自己判断，不再来问网关。如果走的模型中转不透传它的安全检查，0.101 到 0.116 会直接拒绝有副作用的命令和子代理，
  更新的版本则在回复里多一段警告。想保持全权限，就写上等级，会话会切到 `default` 模式，请求一律批准：

  ```yaml
  agents:
    - id: cc
      harness: claude
      permissions: auto
  ```

  不写的时候状态行也可能显示 `auto`，那只是说未设置相当于这个等级，并不是真的设过。
- **预测你的下一句**（0.92.0 起）。每一轮结束后，Claude Code 会带着全部上下文多发一次请求，猜你接下来要说什么。
  网关不显示这个结果。不想要就在智能体的 `env:` 里加 `CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: "false"`。
- **闲置时压缩**（0.101.0 起）。上下文超过 20 万 token、用的是 1 小时提示词缓存的会话，约 54 分钟没有新消息时会自动压缩，
  赶在缓存过期之前。话题里只多[一行提示](web-ui.md)：不算回复，不发通知，不标未读。什么时候压缩由 harness 决定，
  所以网关没有对应的设置；不想要就在智能体所在机器上，往 Claude Code 自己的 `settings.json` 里写
  `"idleCompaction": false`。

## Antigravity（`agy`）

`agy` 以 `agy acp` 运行——agy 从 1.5 起自带的 ACP 服务端——所以流式输出、工具气泡、
[权限请求](#权限等级)、多轮上下文、重启续接、`/model`、`/effort`、`/stop`、skills 和两个
[原生工具](agent-actions.md)都与其他 ACP harness 一致。不同之处：

- **它自带的斜杠命令改由独立进程应答。** `/usage`、`/credits` 以及 `agy -p /help` 列出的其余
  命令由 agy 的 CLI 应答，不归会话管——当成消息发进去，agy 会把它当成问题交给模型。守护进程改用
  一次性的 `agy -p=/<name>` 回答这些命令。
- **模型按 `agy acp` 的叫法。** `/model` 里是 `gemini-3.8-flash`，思考档位在 `/effort` 下（仅
  Gemini 有）。按 `agy models` 的旧写法（`gemini-3.8-flash-high`）写在 `model:` 里、或对话之前选过
  的，照样能用：会被拆成模型加档位。agy 在会话重新加载时会忘掉模型，守护进程每次加载后都会重新设上。
- **上下文数字从哪来。** agy 1.5.8 起每次模型调用后自己报一次上下文，页脚就跟着它走。更早的版本
  每轮只报一次 token 用量，是这一轮所有模型调用的总和，只有只调一次模型的一轮，这个数才是上下文。调过
  工具的一轮，守护进程到智能体所在机器上读这个会话自己的记录
  （`~/.gemini/antigravity-cli/brain/<会话>/.system_generated/logs/transcript.jsonl`），取最后一次
  调用的数，一轮结束时读一次，进行中每隔几秒读一次；读不到这个文件时，这样的一轮不显示。分母都是 agy
  **在哪儿压缩**，不是窗口，这个数远小于窗口：Gemini 3.8 Flash 256k（窗口 1M，1.5.8 自己报的就是这个
  1M）、Claude Sonnet/Opus 4.6 160k、GPT-OSS 120B 80k。这些之外的模型用 agy 自己报的窗口，没报就不显示。
- **只有 stdio MCP server 会进它的工具表。** `agy acp` 接收 `session/new` 里的 server——网关自己的
  `chat` 就是其中之一——并把 stdio 的那些给模型看。同样方式传进去的 HTTP 或 SSE server 会被接受，然后
  被忽略：agy 根本不去连它，它的 `initialize` 也完全没有声明 `mcpCapabilities`（2026-11-13 在 1.5.7 上
  实测）。agy 自己的配置里可以放 HTTP server，通用的 `call_mcp_tool` 能按名字调到它，但它不会出现在模型
  的列表里——所以非用它不可的智能体，得在指令里写明 server 和工具的名字。
- **压缩点可以挪：`contextBudget`。** agy 在哪儿压缩由 Google 按模型决定，随它启动时拉取的模型列表
  下发——就是上面的数字。本机上没有任何办法改它——agy 的设置、`AGY_CLI_AUTO_COMPACT_OVERRIDE` 都不行。
  写上 `contextBudget: 900000`，守护进程会让 agy 走一个 *中继*：智能体所在机器 127.0.0.1 上的一个监听
  端口，通过 `CLOUD_CODE_URL` 指给 agy。它把所有请求原样转发，包括流式的模型调用，只改一处：模型列表里，
  窗口（减去输出预留）装得下这个预算的模型，压缩点改成这个值，其余模型保持 Google 给的。智能体在 `env`
  里自己设了 `CLOUD_CODE_URL` 的，照样生效——中继转发到那里。中继打不开时，智能体不带中继启动，按 Google
  的值压缩，日志里写明原因。在 agy 1.5.2 上实测（2026-11-07），已确认 Gemini 3.8 Flash 上下文到 600k
  可用。代价是每次模型调用带的上下文更长，额度用得更快。`contextWindow` 和 `contextBudget` 都设了时，
  页脚以 `contextWindow` 为准；中继照样会挪动 agy 实际压缩的位置。经[模型网关](#经模型网关)时 agy
  不向 Google 拉模型列表，中继无处可改：不会启动中继，日志里写明。

  ```yaml
  agents:
    - id: ag
      harness: agy
      contextBudget: 900000
  ```
- **额度来自它的 CLI**：`agy -p=/usage`，[和别的智能体的额度一样读](#额度命令)，精度是整数百分比；智能体设了
  [`quotaCommand`](#额度命令) 的，改读它。
- **agy 自己的警告是通知，不进回复正文。** 重试（「API error (attempt 1) …」）只提示一次；以警告收尾
  的一轮——额度用完、重试耗尽、服务器过载——按失败处理，`hooks.turnFailed` 能看到（归为 `provider`）。
- **转到后台的命令会等它跑完。** agy 前台最多等一条命令 10 秒，超过就转到后台并结束这一轮；命令跑完后
  agy 做了什么从来到不了聊天里，要权限的那一步还会让它直接停住。daemon 往
  `~/.gemini/config/plugins/fleetherd` 链接了一个插件，它的 Stop 钩子会不出声地让这一轮一直开着，等命令
  跑完：结果和 agy 接下来做的事都出现在同一条回复里。等待期间这一轮显示为进行中，不调用模型。连续 20 分钟
  没有新动静时会放模型跑一次（它一般会说任务还在跑），免得 daemon 把这段安静当成卡死。`/stop` 会结束等待。
  agy 每轮最多让钩子继续 10 次，所以一轮里先后跑完的命令超过这个数，之后的就不再等了。这个钩子和你自己的
  `~/.gemini/config/hooks.json` 并存；你自己手动运行的 agy 本来就会等后台任务，钩子在那里不起作用。
- **一轮中途发的消息会并进这一轮**，和 Claude Code 一样：agy 在下一个工具调用的间隙接收它，等后台命令时
  则立即接收，一条回复同时回答两件事。想打断就先发 `/stop`，接下来那条消息会开新的一轮。
- **skills** 从 `<cwd>/.agents/skills`、`~/.agents/skills`、
  `~/.gemini/antigravity-cli/skills`、`~/.gemini/skills`、`~/.gemini/config/skills`
  读取，所以 `/skills` 能列出它们，`/<名字> <请求>` 能直接调用。

### 经模型网关

agy 可以不登录 Google，把模型调用发给一个 Gemini API 格式的网关：在 `env` 里设 `AGY_LLM_GATEWAY_URL` 和
`AGY_LLM_GATEWAY_API_KEY`（不在本机的网关必须是 `https`）。这时可选的模型就是网关 `/v1beta/models` 列出的
那些，网关加了新模型，不用等 agy 更新就能选——但新会话默认用列表里的第一个，所以要固定 `model:`。agy
认识的模型发出去时会去掉档位后缀（`gemini-3.8-flash-high` 发成 `gemini-3.8-flash` 加思考档位），网关得认
这个名字；不认识的模型按列表里的名字原样发。`agy -p=/usage` 什么都不输出（给智能体配
[`quotaCommand`](#额度命令)），`contextBudget` 不起作用，压缩点由 agy 自己定——Gemini 3.8 Flash 约 256k，
与网关报的窗口无关。在 agy 1.5.8 上实测（2026-11-14）。

agy 最多保留 32 个它不认识的模型，其余丢弃。一个把所有供应商的模型都列出来、顺序还不固定的代理，每次丢掉的
都是不同的一半——新模型也可能在里面。`gatewayModels` 先把列表收窄：一组按模型 id 匹配的 `*` 通配符，由一个
中继执行（和 `contextBudget` 一样，是 127.0.0.1 上的监听端口，其余请求原样转发），在网关的模型列表交给 agy
之前过滤。网关新加的模型只要匹配，马上就能选。过滤后一个不剩时不生效，日志里写明。

```yaml
agents:
  - id: ag
    harness: agy
    model: gemini-3.8-flash-high
    gatewayModels: [gemini-*]
    quotaCommand: ~/.local/bin/pool-quota
    env:
      AGY_LLM_GATEWAY_URL: https://gateway.example
      AGY_LLM_GATEWAY_API_KEY: ${GATEWAY_KEY}
```

`args` 追加在 `agy acp` 之后（见 `agy acp --help`）。

> [!NOTE]
> Google 的 FAQ 声明：用第三方工具访问 Antigravity 违反其服务条款，可能导致
> 账号封禁。本 harness 只调用 agy 官方自带的接口（`agy acp`），且完全不接触你的
> 凭据（登录全程在 `agy` 内部完成），但守护进程终究是一个非 Google 客户端在
> 驱动你的账号——请自行判断。`contextBudget` 走得更远：它的中继会经手 agy 的
> 请求，包括登录 token（只转发，不读取、不保存），并且改动了 Google 服务端
> 告诉 agy 的内容。`gatewayModels` 的中继同样会经手网关的 key。

## HTTP API（`api-agent`）

只有 HTTP API 的服务也能当智能体：`fleetherd api-agent <后端>` 把它包成一个 ACP 智能体，网关按
`custom` harness 启动它，不需要知道后端是什么。

```yaml
agents:
  - id: agapi
    harness: custom
    command: fleetherd
    args: [api-agent, antigravity]      # 可选：--models a,b   --max-tokens N
    model: gemini-4-hydrogen
    env: { GEMINI_API_KEY: "${GEMINI_API_KEY}" }
```

- **两个后端**：`antigravity`（见下）和 `mailbox`，给 Muse 这类只能轮询的智能体，见[只能轮询的智能体](mailbox.md)。
- **第一个后端是 Antigravity**（Google 的 Interactions API）。`/model` 列出它的 6 个模型，默认
  `gemini-4-hydrogen`；Carbon 和 Argon 标了「付费层」，免费层选它们会得到 429 和升级提示。
- **可用**：流式文本、沙盒代码执行显示成工具行、`/model`、`/stop`、多轮上下文、daemon 重启或
  空闲回收后上下文仍在、图片。
- **不可用**：本地文件、`send_file`/`schedule` 两个工具、MCP、skill，以及运行中插话（轮次进行时
  发的消息会排到下一轮）。非图片附件只给模型一个本机路径，它读不到。
- **错误会写成人话**：只有 API 明确说上一条 interaction 已经不在了（GET 它返回 404）才判上下文过期，
  此时重置会话并提示重发；请求本身的问题（模型、图片、输入不合法）原样报上游错误，会话状态保留。
  撞到 token 上限会写明上限；429 会带上上游原文和 `retry-after`。
- **`/stop` 立即结束本轮**；服务端取消是尽力而为，API 只在 interaction 还在运行时接受。
- **状态**：每个会话一个文件 `<configDir>/api-agent/antigravity/<sessionId>.json`（0600，七天未用的
  文件会被清掉）。里面是让下一轮成为续轮的 interaction / environment id。
- **`--max-tokens` 默认 200000**。一轮就是一整个 agent 循环，实测 harness 开口前就要 ~5.3k 输入
  token；API 的上限是尽力而为，到量返回 `status: "incomplete"`。
