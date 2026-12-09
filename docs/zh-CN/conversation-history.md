# 以前的对话

[English](../conversation-history.md) | 简体中文

经过网关的每一轮对话都会记进一个本地库，agent 之后可以翻出别的平台、别的话题、别的
agent 里说过的事，隔几天几周都行。这是网关自己的记录，不是 harness 的：你在终端里直接
开的 Claude Code 或 OpenCode 会话不在里面。

库文件是 `<配置目录>/history.db`，网关首次启动时创建。权限 `0600`，和
`conversations.json` 放在一起，内容敏感程度与各 harness 自己的会话文件相同。

## 记什么

按所属会话逐条记：

- 一轮发给 agent 的那段话——附件只记文件名，不记内容；
- agent 的完整回复；
- 每个工具调用一行：先是它那一行（`Bash: git status`、`Read: src/daemon/turn-runner.ts`），下面是
  完整参数——heredoc、编辑的替换内容、写入文件的内容（最多 10 万字符，更长的会注明截掉了多少）。
  工具的输出不记：它比参数大好几倍，agent 从中得出的结论在它的回复里。

参数是流式下发的 harness，一个调用会在参数到达过程中发好几次；库里只为它留一行并原地改写，
最终是这个调用实际运行时的参数。在此之前（2026-11-06）写下的行，同一个调用可能有好几行，
而且只有那一行、没有参数。

普通对话之外的事情也记，并标上类型：定时任务的一次运行（`schedule`）、子代理的话题或
`[sub-agent updates]` 汇报卡片（`subagent`）、agent 在轮次结束后才报回来的输出
（`background`）。会话的类型取它第一轮的类型；之后某一轮的类型记在那一轮自己的行上。

**写入失败绝不影响这一轮。** 磁盘满了、库打不开，网关记一条日志照常回答；回答才是要紧的，
索引不是。

## 轮次

网关在一轮运行期间写下的每一条记录都属于那一轮。一轮是网关交给 agent 的一件事：开头的那段话（或中途并入的那条消息）、
它做的工具调用、结尾的回复。每一轮另有一行自己的记录：

- 回答它的 agent，以及这个会话的**代次**——`/new` 和 `/cd` 销毁 agent 会话时会加一，
  重置前后的轮次因此能分开；
- 开始时间和结束时间；
- 触发来源：人发的消息（`person`）、定时任务（`schedule`）、失败后的自动继续（`continue`）、
  交给子代理的任务（`delegate`）、`[sub-agent updates]` 卡片（`update`）、
  agent 在轮次结束后报回的输出（`background`）；
- 结局：`done`、被模型拒答（`refused`）、被停（`stopped`）、失败（`failed`），以及 `restart`——
  网关没跑完的那一轮，下次启动时从仍然标着「进行中」的行认出来。这种轮的结束时间只是下界：它写下
  的最后一条消息的时间。`refused` 是模型说明理由后拒绝回答的一轮（ACP `stopReason: "refusal"`）：
  那段说明是它的回复，但不算答案，所以 `--turn done` 和 `--reply` 会跳过它。

归属规则：

- 一轮运行期间插话、被并入的消息属于**这一轮**；
- harness 收下了、但在它自己另起的一轮里回答的消息（`detached`）不归入任何一轮：它的回答会以后台输出
  的形式回来，而把提问算进刚结束的那一轮，会让那一轮看起来回答过一个它没答的问题；
- 回复封口之后 agent 才报回来的输出自成一轮（`background`）：算进原来那一轮，就会把话记在
  那一轮结束之后。被 `/stop`、被新的一轮接管、或 agent 进程退出打断的后台输出记为 `stopped`；
- 定时任务自成一**轮**（`schedule`），即使它是说进一个普通话题里的；
- 被停的轮保留已经写下的内容。它确实跑过，半截回复也是真的。
- 失败的轮最后会多一行，角色为 `error`，写着失败原因（与这一轮自己记录里的原因相同），所以
  `sessions read` 和对这一轮的 `sessions read --turn <n>` 都能在没得到回答的提问下面看到原因。
  这一行出现之前失败的轮，原因只在轮次记录里（`task-read --turn <n>`）。

已有的 `history.db` 原地迁移：加上 `turn` 和 `call` 列，旧行留空，读出来是轮次 `?`、结局 `unknown`。
不会给旧行补造轮次。从 web UI 转录导入的行同样没有轮次——写下它们的是 web UI，不是某一轮。

## 读其中一部分

```bash
fleetherd sessions read '#12' --turn last
fleetherd sessions read '#12' --turn done
fleetherd sessions read '#12' --turns 3
fleetherd sessions read '#12' --turn 2 --role agent
fleetherd sessions read '#12' --since '#87'
fleetherd sessions read '#12' --grep 超时
fleetherd sessions read '#12' --role tool --tail 20
fleetherd sessions read '#12' --limit 40
fleetherd sessions read '#12' --reply
```

- `--role user|agent|tool`：只看这个角色的行。
- `--turn last|done|<n>`：最近一轮、**当前 agent 和代次**里最近一个正常结束的轮、这个会话里的第 `n` 轮
  （从 1 数）。`--turns <n>` 取最近 `n` 轮（最多 100 轮，截断时 note 会说明）。刚 `/new` 完、新代次
  还没有结束的轮时，`--turn done` 返回空，并在 note 里说明。
- `--since <消息>`：这条消息 id 之后（不含）的行，id 来自上一次读。按写入顺序（id，也就是续读用的
  那个坐标）返回，所以后来导入的转录可能不按时间排列。碰到上限时，note 会给出下一次 `--since`
  该用的 id。配上 `--limit <n>` 就是读一页：这个 id 之后的前 `n` 行，后面还有时 note 会给出下一页
  从哪个 id 之后接着读。它不能和 `--turn`、`--turns`、`--tail` 一起用：那些从最新一端读，一个游标
  没法同时服务两个方向。
- `--grep <文字>`：只在这个会话里找包含这段文字的行。
- `--tail <n>`：取最近 `n` 条匹配消息，按从旧到新排列（语义同 `--limit`；配合 `--role tool` 时取最近 `n` 行工具调用），不能与 `--since` 或 `--limit` 同时使用。
- `--limit <n>`：取最近 `n` 条消息；和 `--since` 一起用时，改为取那个 id 之后的前 `n` 条。
- `--reply`：最近一个正常结束的轮及其回复，等同于 `--turn done --role agent`——同一个词在
  `task-read` 里也是这个意思。
- `--full`：接受但什么都不改变：读本来就是全文。

这些筛选可以叠加（AND），但 `--since` 与轮次筛选或 `--tail` 的组合会被拒绝，而不是猜一个语义。
带筛选的读会额外打印每行的轮次、那一轮的结局和 agent。`--around`
不能和它们一起用：它自己定义了一段窗口。

**工具调用会折叠。** 没有用 `--role` 或 `--grep` 挑行的读，会把每一串连续的工具调用合成一行，
单个调用只留它的第一行：

```text
[37 tool calls: Bash ×20, Edit ×12, Write ×5]
```

一个干活的会话里大部分是工具调用——11 月两天里记下的行有 94% 是它——不折叠时读出来是一页命令，
人说的话夹在中间。一串不会跨两轮。`--role tool` 连参数逐条列出，`--grep` 命中的调用整行显示，
`--around` 的窗口不折叠；折叠过时 note 会说明。

每次读都有上限：500 行（折叠后的一行算一行）、20 万字符。碰到上限会说明漏掉了多少行、从哪一端截的——尾部读
（`--turn`、`--turns`、`--tail`、`--limit`）保留最新的行，普通读和 `--since` 读（带不带 `--limit` 都一样）保留最早的行。`--role tool`
的答复超过 50 KB 时会说明，并指向 `--tail` 和 `--since`，因为这么大的答复可能被 harness 挤出上下文。

## 怎么查

```bash
fleetherd sessions search 跨会话查询
fleetherd sessions search 部署 --agent cc --days 30 --limit 20
fleetherd sessions search 'git push' --tools
fleetherd sessions read '#12' --around '#87' --window 10
fleetherd sessions list --days 7
```

`search` 返回会话 id、消息 id、日期、标题、agent、平台和命中的片段。它搜的是人和 agent 说的话；
加 `--tools` 连工具调用（含参数）一起搜。`--agent` 是精确匹配——用短名 `ag` 去找 `ag@laptop`
什么也找不到，这时 note 会列出库里有的 agent id。`read` 接会话 id（`#12` 或 `12`），
或别的命令打印的话题 id（`web:main/c962cd3f`），或无歧义的 8 位短话题 id（`c962cd3f`），从最早一条往后打印；`--around <消息>` 以某条为中心，
前后各显示 `--window` 条（默认 10）。`list` 是最近活跃的会话，每行带上 id 和 key；一页满了会说明后面
可能还有，并给出接着读的 `--days … --before <id>`。

检索是关键词检索（BM25），不做向量。中文能搜到靠两点：

- **连续汉字在入库时切成两两重叠的二字词**——「跨会话查询」变成
  `跨会 会话 话查 查询`。SQLite 默认分词把整段汉字当一个词，搜不到里面的「查询」；
  它的 `trigram` 模式又搜不到两个字的词。切分在 JS 里做，入库和查询走同一套，所以
  两个字的搜索词本身就是索引里的一个词。
- **单个字退回子串匹配**，因为一个字太常见，全文命中说明不了什么。

定时任务的输出排在普通对话后面，再按相关度、时间倒序——否则一个每分钟跑一次的任务会把
用户真正要找的对话挤下去。

## 向另一个会话投递消息

```bash
fleetherd sessions send web:main/c962cd3f "构建已完成，产物已就绪。"
fleetherd sessions send c962cd3f - <<'EOF'
给目标会话智能体的多行说明。
EOF
fleetherd sessions send '#12' "请检查最新的迁移日志。"
```

`sessions send <目标> <内容>` 向另一个会话的智能体单向投递消息（支持完整话题 id
`web:main/c962cd3f`、无歧义的 8 位短话题 id 或 `#sessionId`）。与只往聊天窗口发文字的
`send-message --channel` 不同，`sessions send` 会真正触发目标智能体：目标空闲时立即开启一轮，
忙碌时排队等待（绝不打断正在运行的轮次），并异步返回 `{ target, status: 'started' | 'queued', messageId? }`。

目标聊天窗口会显示可见来源头（`↳ Message from <源话题> (<agentId>)`，网页端带话题链接），
送入目标智能体的内容仅附带一行来源标签，不注入任何网关指令。同时受五道护栏保护：

- **权限门控**：复用 `delegation.confirm`（`true` 每次在源会话弹「发送 / 取消」确认按钮卡片，
  仅限人点按钮确认、打字回复不算；`'first'` 每个源会话首次确认后放行；`false` 直接投递并在源会话留一条简洁记录）。
  外部 MCP 调用（仅 `trusted: true` 可用）始终需要按钮确认。
- **禁止自我投递与外部协调话题**：拒绝向当前会话自身或外部 MCP 协调话题投递。
- **私密 Agent 隔离**：普通 Agent 不能向 `private: true` 会话投递，私密 Agent 也不能向外投递。
- **绝不触发斜杠命令**：走内部投递路径，目标会话绝不会把内容解析为 `/setting`、`/kill` 等用户命令。
- **防乒乓熔断**：单源会话 60 秒内最多 5 次；任意两会话间无人类发言时连续往返最多 3 跳，人在任一会话发言即重置计数。

## 补历史

网页端从 2.13.0 起就把每个话题的记录存在磁盘上（[网页端](web-ui.md#要有的预期)）。
第一次带着库启动时，这些记录连同话题标题一起导入，历史不会从空白开始。每个文件只导入一次，
库里已经实时记下的话题一条也不导入，所以重启不会重复。（2026-11-06 之前会：库建好之后才开的
话题，下次重启时会被再导入一遍，那时跑过的库里仍留着这些副本。）Telegram、Discord、Slack 等平台上的旧对话没法从平台读回来，那些对话从开启
这个功能的那天开始记。

## 隐私

库里有每一段提问和回复的全文，包括 agent 读过的内容。敏感程度和各 harness 自己的会话文件
一样，所以权限是 `0600`，并且和配置放在同一目录。删掉 `history.db` 就删掉了整个库；网页端
的记录不受影响，之后再启动会重新导入（“只导一次”的记号也随文件一起没了）。
