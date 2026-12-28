# 在聊天里改配置（`/setting`）

[English](../settings.md) | 简体中文

`/setting` 改的是 **config.yaml 本身**，所以一次改动既跨会话也跨重启 —— 这正是
它和 `/model` 的分工：`/model` 只覆盖当前这个会话，重置即失效。它替掉的是原来
那条路：登上机器、手改 YAML、重启网关。

| 改什么 | config.yaml 位置 | 接受的值 | 何时生效 |
|---|---|---|---|
| 默认智能体 | `routing.default` | 任一已配置的 agent id | 立即 |
| 某个智能体的默认模型 | `agents[].model`；主机 pod 声明的智能体写 `podModels` | 该智能体上报的模型、任意名字，或 `-` 清空 | 它的下一个会话（`/new` 可立刻开一个） |
| 某个智能体的[权限等级](agents.md#权限等级) | `agents[].permissions`；主机 pod 声明的智能体写 `podPermissions` | 它的 harness 有对应模式的等级：`plan`、`ask`、`edits`、`auto`、`full` | 立即生效——运行中的会话马上切模式，下一个请求按新等级处理 |
| 确认代理操作 | `delegation.confirm` | `on`、`first`、`off`（默认 `on`） | 立即 —— 控制子代理开跑（`task-new`）、代理请求改迭代（`iterate`）和跨会话发消息（`sessions send`）。`first` 对子任务在每个对话里对每个智能体只问一次（仅记在内存里，重启、换对话或改动档位都会重新确认；往下两层的子代理和带合并的迭代仍会确认）。`off` 让自己的代理直接执行并留记录；外部协作话题仍会确认 |
| 空闲回收窗口 | `session.idleTimeoutMs` | `off`、`15m`、`4h` …… | 立即 |
| [隔多久以上](scheduled-tasks.md#隔很久才运行时)的定时任务，劝智能体用新会话（网页任务表单选「固定话题」时的长间隔提醒也按这个时长） | `schedule.keepContextMs` | `5m`、`15m`、`30m`、`50m`、`2h`、别的时长，或 `off`（默认 `50m`） | 立即 —— 智能体之后登记或修改的任务，以及之后打开的网页任务表单 |
| 会话粒度 | `session.scope` | `per_thread`、`per_channel`、`per_user`、`shared` | 重启后 |
| 流式输出 | `stream.enabled` | `on`、`off`（默认 `off`） | 立即 —— 下一条回复生效 |
| 确认语音识别结果 | `voice.confirm` | `on`、`off`（默认 `on`；仅在配了 `voice:` 时出现） | 立即 —— 下一条语音生效 |
| 整理语音识别结果 | `voice.cleanup` | `on`、`off`（默认 `on`；仅在配了 `voice:` 时出现） | 立即 —— 下一条语音生效 |
| 自动复盘 | `review.agent` | `off`，或某个智能体的 id | 立即 —— 下一轮扫描，一分钟内 |
| 复盘模型 | `review.model` | 复盘者上报的模型、任意名字，或 `-` 跟随复盘者自己的模型 | 立即 —— 下一次复盘 |
| [迭代](iterations.md)里谁做什么 | `iterate.main`、`iterate.worker`、`iterate.reviewer`，各有 `agent`、`model`、`effort` | 任一已配置的 agent id，该智能体的模型和思考强度，任意名字，或 `-` 清空 | 迭代下一次给那个角色开新对话时 |
| 语言 | `locale` | `en`、`zh-CN` | 立即 |

```
/setting                       →  整个设置面板（Web UI 是设置页，其他平台是按钮）
/setting idle                  →  这一项当前是什么、接受什么
/setting idle 4h               →  直接设，所有平台都能用
/setting keep-context 2h       →  隔多久以上的定时任务，劝智能体用新会话
/setting model.cc opus         →  某个智能体开新会话时用的模型
/setting permissions.cx ask    →  智能体不经你同意能做多少事
/setting iterate.worker.agent cx   →  迭代里由谁干活
```

在既能发按钮、又能改按钮的平台（Discord、Telegram、Slack、飞书），单独发
`/setting` 会弹出两级菜单 —— 点一项、点一个值，然后回到列表，新值就写在那一行
上。其余平台上同样这四条命令按文本用。模型太多会自动翻页；harness 认但没有上报过
的名字（比如 `opusplan`）会按你输入的原样保存。

Web UI 里 `/setting` 是一个设置页：话题列表底部 ⚙ 菜单里的 **All settings** 打开
它，直接输入 `/setting` 也一样。页面是一列分组 —— Agents、Sub-agents、Conversations、
Replies、Voice、Reviews、Iterations、General —— 每一行用适合它的控件就地修改：

- **开关类**（流式输出、两个语音开关）是开关，点一下就写入；
- **短列表**是分段按钮，当前值是蓝底白字（空闲回收：off、15m、1h、4h、12h；别的时长直接输入，如 `/setting idle 90m`）或下拉框（默认智能体、
  会话粒度），选中即写入；
- **智能体**在 **Agents** 下是一张张卡片，每个智能体一张；分布在多台机器上时按机器分组。
  卡片上是 id、harness（每种 harness 一个颜色，同种 harness 的卡片颜色相同）、模型和权限等级；
  打开设置页时所在话题正在用的那个标着 *this topic*，新会话默认用的那个标着 *default*。没设置的值
  用斜体，显示的就是实际生效的值（*harness default*，或它当前所处的等级）。点卡片展开，一次只展开一张：
  - **Model** 是完整的模型名，来自 pod 的值会标出来。点它进入该智能体的模型列表，当前模型带勾；
    上方的输入框边打字边筛选，列表里没有的名字点 **Use** 直接用；返回后还是这张卡片、仍然展开。
  - **Permissions** 是它的 harness 支持的等级，并排列出（有名字长的等级时改成下拉框），下面一行写
    选中的等级是什么意思；只有一个等级时直接显示文字。
  - **Instructions**（打开[指令编辑器](instructions.md#在-web-ui-里编辑)后才有）：这个智能体会读的
    所有文件 —— 先是网关上共用的，标明谁在读、有几个在读（`every Claude Code agent`，被别的种类共用时
    是 `the claude layer`），再是它所在机器上它自己的。没有智能体读的层文件——智能体已经不在了，或者投递
    被关掉了——会在卡片下方单独列成一行 *Instructions no agent reads*——没有智能体卡片时在页面末尾。

每次改动的结果显示在顶部横幅里 —— 已保存、本来就是这个值，或者被拒绝的原因；请求
没送到网关时，控件会恢复原状并提示。页面顶部写明这些设置存在 config.yaml 里、对所有
话题生效，因为没有一项只属于当前话题：要让某个话题不一样，用 `/model` 和 `/agent`。
改动默认立即生效，例外会在行上标出：模型行从该智能体的下一个会话起生效，会话粒度
标着 *after restart*。设置页不会作为消息插进聊天：你输入的 `/setting` 留在聊天里，
设置页不会。

**任何智能体的模型列表都能看，不只是当前话题在用的那个。** 列表只能从该智能体正在运行的会话里拿，
所以没有在跑的时候，网关会临时起一个会话问一下再关掉 —— 一两秒，每个智能体只问一次（定义改了才重问），
期间页面显示 *Asking … for its models*。harness 不提供模型选择、或者智能体起不来时，会分别说明，
仍然可以手输名字。

**Permissions** 是每张智能体卡片上的一项。能选哪些等级取决于它的 harness 有哪些模式，所以和模型列表一样要从运行中
的会话里拿：网关还不知道时，这一项点开是单独一页，会去问（*Asking … for its modes*），之后就直接在卡片上选。每个等级都标出它对应的 harness 模式——Codex 上是 *ask (Read-only)*，Claude Code 上是
*ask (Manual)*。允许在聊天里改，是因为只有人能用 `/setting`——智能体发的消息、排的定时任务、交给子代理的
内容都不会被当成命令——而能在这里打字的人，本来就能点智能体的授权按钮。

**主机 pod 声明的智能体**（`<id>@<主机>`，见[远程主机](remote-hosts.md)）也一样设置。值写进网关
config.yaml 的 `podModels`，优先于主机 pod.yaml 里的 `model:`；那一行会标明当前值来自 pod 还是在这里
设的，清掉就回到 pod 的值。会话启动时用哪个模型，从高到低：它的 `/model` → `podModels` → pod.yaml →
harness 默认。

**自动复盘**也在这里设置。`/setting review.agent ag@buildbox` 打开它，`/setting review.agent off`
关掉；这一行列出所有智能体 —— 复盘者能做什么由复盘决定、不由智能体决定：能关的工具都关掉，提出的
每个权限请求都拒绝。选了智能体会替换掉 `review.api`，而 `review.api` 只能在 config.yaml 里和密钥
一起写。`/setting review.model` 给复盘单独指定模型；不设就是跟随复盘者自己的模型，行上显示
*agent's own*；用接口复盘时模型是 `review.api.model`，这一行只做展示。列表来自这个复盘者，拿不到列表时按你
输入的名字保存。这两项都在每轮扫描开始时从运行中的配置读取，所以改完一分钟内生效，不用重启。复盘者
会按 config.yaml 和各主机 pod.yaml 里实际声明的智能体核对，而不只看运行中的配置——`/reload`
失败后残留的旧行会被拒绝，不会写进一份下次启动加载不了的文件。详见
[自动复盘](skills.md#自动复盘)。

**迭代**一组里，[迭代](iterations.md)的三个 agent 各占一行：主 agent、干活的、验收的，每行并排放着
agent、模型和思考强度。所有「跟随默认」的迭代都用这里选的。没选 agent 的角色用默认智能体；选了
agent 才能另设模型和思考强度，换 agent 时这两项会清掉，因为它们是给原来那个选的。列出来的思考强度是
该智能体自己的模型有的几档，和模型列表一起问来的，别的可以直接输入。键名和 config.yaml 里一样：
`/setting iterate.reviewer.effort high`。

每条回执都会说清**这次改动什么时候生效**，因为它们并不一样：会话粒度只写文件、
重启后才应用 —— 在会话还开着的时候换掉「什么算一个会话」，会悄悄把所有现存会话
换成另一个身份。

文件里其余部分仍然只在文件里改，而 `/setting` 会**点名拒绝**并说明原因，而不是
装作这个键不存在。其中最值得单独说的是 `access.allowFrom`：那一项填错一次，就
把你锁在唯一能用来修它的那个界面外面了。

写入走 YAML 文档接口，所以你的注释、键顺序和 `${VAR}` 模板都原样保留；而且写盘
前会先拿整份配置校验一遍 —— `/setting` 不会给你留下一份下次重启加载不了的
config.yaml。

[定时任务](scheduled-tasks.md)也在 `/setting` 里管理。
