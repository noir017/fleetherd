# 智能体在聊天里能做什么

[English](../agent-actions.md) | 简体中文

## 向你提问

当智能体需要一个它替你做不了的决定时，它会**问**——以按钮的形式发进聊天，然后等你点：

> **这个项目用哪个数据库？**
> **PostgreSQL** — 你这台机器已经在跑 pgvector，直接复用零成本。
> **MySQL** — 生态更广，但本机还没有现成实例。
>
> `[ PostgreSQL ]` `[ MySQL ]`

这是模型自己的提问工具，不是网关外挂的功能：守护进程在握手时声明 ACP 的
`elicitation.form` 能力，而这正是解锁 Claude Code `AskUserQuestion` 的开关——不声明的话
适配器会把那个工具直接禁用。整个过程**没有向提示词注入任何东西**。

**选项都不合适时，直接打字回答就行。**问题还挂在屏幕上时发的消息，会被记成对那道题的回答，
而不是开启新一轮——所以一次问三件事的表单仍然会把三件事问完，哪怕你用自己的话回答了第二题。
无论点按钮还是打字，提问那条消息都会被就地编辑：按钮撤掉，并写上你的回答。
实在不想回答，用 `/stop`（或 `/new`）把问题撤掉。

网页端把提问画成一张卡片：第几题、共几题，每个选项独占一行、下面附上模型给的理由——多选时逐个勾选，
再点**完成**——以及能不能直接打字回答。答完后卡片只留下你选的那一项。权限请求用同一种卡片，
放行的选项用强调色。

不实现 elicitation 的 harness——`opencode` 1.18.27 与 `dsh` 0.1.2-rc.1——可以用 `ask` 这条
CLI 给你弹按钮，模型通过内置 skill 找到它；再不行就用纯文本把问题问出来并结束这一轮，
你在下一条消息里回答即可。

## 在聊天中行动

纯文本回答自动流式返回。网关**不往**智能体读到的内容里加任何东西——没有开场白，也不提醒它
自己跑在哪里；它拿到的就是你的话和你的附件。（[迭代](iterations.md)的三个话题里，消息由网关来写，你在话题里都看得到。）回答之外它还能做的事，和别的能力一样，经由它
自己的 harness 送到它面前：

- **三个原生工具** `send_file`、`schedule` 和 `skills`，所有走 ACP 的智能体（Claude Code、Codex、
  OpenCode、Antigravity……）都有：守护进程给每个会话挂一个小的 MCP server，它们就和别的工具一样出现在
  智能体的工具列表里，并且标明要一开始就加载，Claude Code 不会把它们藏在工具搜索后面。`skills` 用来搜索和阅读[技能库](skills.md#常驻与库内)里那些不在智能体自己列表里的技能。
- **一个 skill** 管其余的——发到别的聊天、读聊天记录、回复、编辑、话题、按钮提问、语音转写。
  守护进程把内置的 [skill](../../skill/SKILL.md) 软链到各 harness 读 skill 的地方——Claude Code 是
  `~/.claude/skills`，Codex 和 OpenCode 是 `~/.agents/skills`，Antigravity 是 `~/.gemini/config/skills`
  ——只给在这台机器上跑过的 harness。
  用到之前，它只占每个 skill 都占的那一行描述，描述末尾列着这个智能体能用的库内技能（[怎么做的](skills.md#怎么到达智能体)）；正文指向 `fleetherd help <主题>`——`files`、
  `schedule`、`channels`、`history`、`messages`、`threads`、`ask`、`voice`、`sessions`、`tasks`、`iterate`——打印该主题的命令
  和规则，篇幅长的主题开头先给几行最常用命令的速查；`fleetherd help <主题> <命令>`（如 `help schedule add`、
  `help tasks task-read`）只打印一个命令的选项和与它相关的说明。其中 `sessions` 除了检索历史对话，也支持向另一个会话的智能体单向投递消息（`sessions send <目标> <内容>`，见[以前的对话](conversation-history.md#向另一个会话投递消息)）。旁边还链着第二个 skill `super`：你发 `/super` 时，它告诉智能体怎样把活拆给[子代理](sub-agents.md)。`iterate list` 和 `iterate show` 查看[迭代](iterations.md)进行得怎么样；`iterate` 的其余几个是迭代里三个智能体交活用的，没有命令能新建或改动一个迭代。

Antigravity（`agy`）改用 `agy acp` 运行，所以也有这些工具。为什么正好是这几个工具、被它替换掉的提示词注入
是怎么退场的，见 [`src/ipc/README.md`](../../src/ipc/README.md)。

**图片就是图片。** 你发的截图或照片会以图片的形式直接交给 Claude Code、Codex 和 OpenCode，
智能体不用去打开文件就能看到；消息里照样写着它存在哪里，智能体要原文件时用得上。支持 PNG、
JPEG、GIF、WebP，单张约 3.75 MB 以内、一起发出的图片合计 15 MB 以内；超出的、其他格式的（比如
HEIC）只给路径——也就是 2.4.0 之前所有图片的待遇。Antigravity 也会收到图片本身，不过看不了图的模型
（GPT-OSS）会说看不了，只能靠路径。

**智能体回的图片也是图片。** 智能体在回复里放的图片（ACP 的 `image` 块）会作为一个单独的文件发到
聊天里，位置就在前后文字之间——web UI 和各聊天软件都直接显示。支持 PNG、JPEG、GIF、WebP，类型按
内容判断、不信智能体自己的标注，单张 15 MB 以内；其他的不发，只记日志。图片全部发完，这一轮才算
结束。子代理的图片不进回复，和它的文字一样。

`schedule` 工具登记的是什么，见[定时任务](scheduled-tasks.md)。
