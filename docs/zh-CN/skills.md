# 网关自己维护的技能

[English](../skills.md) | 简体中文

自管技能由网关自己保存，并下发给每台主机上的每个智能体——Claude Code、Codex、OpenCode、Antigravity、
CodeBuddy 和 AtomCode，本机的和远程的都算；[私有智能体](agents.md#私有智能体)除外，它什么都不拿。你说「把这个记成技能」，当前智能体就能写一个；其他智能体下次启动时读到它。

```text
<配置目录>/skills/                 （~/.config/fleetherd/skills/）—— 一个 git 仓库
  skills/
    deploy-check/
      SKILL.md                     技能本体：frontmatter（name、description）+ 正文
      references/                  可选：技能要读的参考资料
      templates/
      scripts/
  archive/                         归档的技能，原样保留
<配置目录>/skills-usage.json       来源、创建时间、最后使用、次数、哪些智能体用过、状态、是否钉住
<配置目录>/skills-order.json       技能名按使用排的顺序，一天取一次
```

每次改动都是一次提交，技能的历史就是仓库的 log。仓库里的其他东西——README、它自己的脚本、`skills-alone/`——网关不碰，也不下发。

## 命令

`fleetherd skills <动作>` 是反向命令，智能体通过自带的 `fleetherd` 技能和 `fleetherd help skills`
找到它。它作用于整个网关，`--channel` 不适用。

| 动作 | 做什么 |
|---|---|
| `search <需要什么>` | 最多五个合适的技能，最合适的在前——智能体就是这样找到库内技能的 |
| `show <名字> [文件] [--again] [--raw]` | 看一个文件（默认 `SKILL.md`，附带这个技能的其他文件清单）和它的版本号；`patch` 必须带这个版本号 |
| `list` | 列出所有技能，含层级、状态、钉住、次数、最后使用和用过它的智能体 |
| `categories` | 技能总数，以及每个分类各有几个 |
| `create <名字> --description "什么时候用它" [--body <正文>]` | 新建技能 |
| `patch <名字> --version <版本> --content <完整 SKILL.md>` | 替换 `SKILL.md`，只接受你读到的那个版本 |
| `patch <名字> --version <版本> --replace <旧文本> <新文本>` | 改 `SKILL.md` 里恰好出现一次的一段文字，只接受你读到的那个版本 |
| `write-file <名字> <路径> --content <内容>` | 在 `references/`、`templates/`、`scripts/` 下增加或替换文件 |
| `remove-file <名字> <路径>` | 删掉其中一个文件 |
| `archive <名字>` / `restore <名字>` | 移进 `archive/`，或移回来 |
| `pin <名字>` / `unpin <名字>` | 让技能不参与（或重新参与）过期检查 |
| `history <名字>` | 改过这个技能的每次提交，新的在前，包括人手改的 |
| `revert <名字> <记录 id>` | 把那次提交之前的文件放回去，本身也算一次新改动 |

### 规则

- **名字**用小写单词加连字符（`a-z`、`0-9`），最长 64 个字符。`fleetherd` 和 `super` 是自带的两个技能，不能重名。
- **`SKILL.md`** 最大 64 KB，必须以 `---` 开头的 frontmatter 写明名字和一句非空的用途说明。智能体的技能菜单列的就是这两项。
- **附加文件**只能放在 `references/`、`templates/`、`scripts/`，单个最大 1 MB。脚本下发后带执行权限，其余只读。
- **先读后写。** `patch` 要带上 `show` 打印的版本号；中间技能被改过就拒绝，并告诉你当前版本——重新 `show`、把改动重新套上、用新版本号再 `patch`。
  `write-file` 和 `remove-file` 不要求版本号，但每次也会产生新版本。
- **不会真删。** `archive` 只是移进 `archive/`；`revert <名字> <id>` 把那次提交之前的文件放回去，不管那次是网关提交的还是人提交的。
  两者都是提交，回滚本身也能再回滚。

## 仓库

不配置时，仓库只在配置目录下，是本地的。指向一个共享仓库后，网关会让两边保持一致：

```yaml
skills:
  repo: ssh://git@git.example:22/you/agent-skills.git
  branch: main                     # 可选，默认 main
```

- **拉取**：每 5 分钟一次，每次写入前也拉一次。所以 `patch` 总是对照最新版本检查——有人刚提交过，旧版本的修改会被拒，和别的智能体改过一样。
- **推送**：每次写入后立即推，发起修改的那一轮还在等着。作者名说明是谁写的：智能体是 `fleetherd`，
  Web UI 页面是 `fleetherd-web`；提交的 trailer 里还写了智能体和会话。
- **手工修改**：和普通仓库一样提交、推送，网关 5 分钟内拿到。手写的技能不符合下面的规则就不会下发，`list` 会说明原因。
- **连不上**：写入照样在本地完成，之后再推；仓库连不上和恢复时，日志各说一次。
- **两边改了同一个文件**：以仓库为准。网关的提交留在名为 `fleetherd-unpushed-<时间>` 的分支上并推送过去，日志会写明分支名。不会强推。

ssh 地址的连法和[远程主机](remote-hosts.md)一样：用网关自己的密钥（`<配置目录>/ssh/id_ed25519`）和 known_hosts（`<配置目录>/ssh/known_hosts`），
不读本机的 ssh 配置，严格校验主机密钥——先把仓库主机的公钥放进那个 known_hosts，网关自己从不学习主机密钥。
`skills:` 下的 `identityFile`、`knownHostsFile` 可以指向别处。`fleetherd doctor` 会检查 git 和仓库。`/reload` 改了 `skills:`，下次拉取时生效。

网关需要 `git`（容器镜像里有）。这个版本第一次启动时，会把旧的存储整体作为一次提交搬进仓库，旧目录保留为 `skills.pre-git`。

## 常驻与库内

技能分两层，写在它自己的 frontmatter 里：

```yaml
---
name: server-ops
description: Use when operating a build server — deploys, backups, log rotation.
metadata:
  fleetherd-resident: "true"        # 没有这行就是库内
  fleetherd-resident-agents: "gwt@laptop" # 可选：仅对指定智能体常驻（支持精确 ID 或裸 ID）
  fleetherd-category: "运维"
  fleetherd-hosts: "uniagent, buildbox"   # 可选：只给这些主机上的智能体
  fleetherd-harnesses: "claude, codex"    # 可选：只给这些 harness
---
```

- **常驻**技能会链接进每个 harness 的技能目录，每个智能体的每次请求都带着它的名字和描述。所以描述限制在
  **120 个字符**以内，写成「…时使用」；也所以只有人能把技能设为常驻：Web UI 上的 **Resident** / **Library** 开关，
  或者直接提交到仓库。智能体的 `patch` 如果改了 `fleetherd-resident`，会被拒绝。
- **按智能体常驻（`fleetherd-resident-agents`）**：让库内技能只对指定的智能体常驻，其他智能体仍留在库内按需检索。
  支持精确 ID（如 `gwt@laptop`，只对 `laptop` 上的 `gwt` 生效）与裸 ID（如 `gwt`，匹配所有主机上的 `gwt`）。
  同样受 120 字符描述上限约束，可在 Web UI 技能详情页的 **指定常驻** 中直接增删。
- **库内**技能是其余所有技能。它们和常驻技能一样下发到每台主机，但不链接到任何地方，所以在智能体用 `skills` 工具查到之前，
  不占任何上下文。智能体新建的技能都从这里开始。
- **分类**在网页的技能页和 `categories` 里把技能分组。`skills` 工具的描述末尾列出这个智能体能用的库内技能名，用得多的在前
  （`In the library: deploy-check, siyuan-notes, email-reader.`），智能体正是看到这些名字，才会在动手前先 `show` 一下。
  超过 80 个名字，其余的在末尾写成一个数（`…, +12 more, search.`），免得库大了每次请求都跟着变长。内置的 `fleetherd` skill 描述末尾也带着同一行：Codex、OpenCode、Antigravity
  和 CodeBuddy 在第一轮之前会列出自己的 skill，却不展开工具描述——见[怎么到达智能体](#怎么到达智能体)。**主机**和 **harness**（主机是 `hosts:` 里的 id，或者 `local`；harness 是
  `claude`、`codex`、`opencode`、`agy` 或 `codebuddy`）让技能不发给用不上它、只会被误导的智能体。

值都加引号，是因为 Agent Skills 规范要求 `metadata` 是字符串到字符串的映射，按规范校验的 harness 照常列出这个技能。

## 找技能：`skills` 工具

每个智能体在 `send_file`、`schedule` 旁边都有一个 `skills` 工具（没有原生工具的智能体用 `fleetherd skills search` / `show`，效果一样）：

- **search**：用几个词说需要什么，任何语言都行。最多返回五个技能，最合适的在前，得分不到最高分 40% 的不返回：名字、描述、分类、层级，以及文件在它那台机器上的位置。
  命中的是常驻技能时，会说明它已经在智能体自己的列表里。排序用 BM25，覆盖名字、描述、分类和正文，描述的权重高于正文里顺带提到的一句；
  中文按两字词匹配，所以「部署检查」能找到讲「检查部署」的技能。只搜能发给这个智能体的技能（看它的主机和 harness）。
  一个也没搜到时，回答里列出能发给它的库内技能名（和工具描述末尾那一行相同），智能体可以直接挑一个，或者不再找。
- **show**：读一个技能：`SKILL.md` 全文，加上其他文件的清单，用 `file` 读其中一个。读一次算用一次。
  这个会话已经读过的同一版本，会只回「unchanged」而不是再给全文，直到 `/new` 或技能改了；上下文被压缩过的智能体可以加 `--again` 再读一遍。
  `--raw` 只把文件本身输出到 stdout，头部（名字、版本、文件清单）走 stderr，所以 `show <名字> --raw > SKILL.md` 存下来就是原文；
  它总是给全文，也不算这个会话读过。
- **patch**：`--content` 传整份 `SKILL.md`；`--replace <旧文本> <新文本>`（可重复）只改其中一部分。每段旧文本在 `--version`
  指定的版本里必须恰好出现一次：找不到或出现多次都拒绝，什么也不写。多行、或以 `-` 开头这类不好放进 shell 参数的文字，用
  `--replace -` 从 stdin 读 SEARCH/REPLACE 块（`<<<<<<< SEARCH`、旧文本、`=======`、新文本、`>>>>>>> REPLACE`）；
  [外部 MCP 入口](external-mcp.md)的受信调用方把同样的块作为 `replace` 传入。

智能体启动之后才建的技能，马上就能搜到、读到；它的文件要等那个智能体下次启动才会到那台机器上。

**搜了没找到的**就是技能库的短板。Web UI 右侧栏的 **通知** 会列出来，连同那些搜到了却没人打开的（说明描述没写清「就是它」）。这些记录在 `<配置目录>/skills-queries.jsonl`。

## 在 Web UI 里管理

Web UI 话题列表底部 **⚙ Menu** 里的 **Skills**。所有自管技能分在 **Library**（库内）和 **Resident**（常驻）两个标签页里，
标签上显示各自的数量；已关闭的技能留在它所属那一层的标签页里，排在最后。每行显示是否钉住、分类和最后使用时间。
每一行都带两个开关，不用点进技能：

- **Resident** / **Library**：把技能放进每个智能体的列表，或者移回库里；描述超过 120 个字符时，要先缩短才能设为常驻。
  已关闭的技能这一组是灰的：重新打开后它回到原来那一层。
- **On** / **Off**：关闭就是 `archive`——整个技能移进 `archive/`，不再发给任何智能体；打开就是 `restore`。点一下即生效，
  因为再点一下就撤回了。网关里没有任何硬删除，这个页面也没有这个操作。

开关一点就切换，改动在后台保存；被拒绝时开关会恢复原状，并说明原因。这一行留在原来的标签页里，下次打开页面才归位。
这两种改动都在智能体下次启动时生效；库内搜索立刻就能看到。点技能名打开编辑页，**Pin** 旁边是同样的两个开关：

- **New**：填名字、一句用途说明和可选正文，新建技能。
- **编辑**：修改 `SKILL.md`，或 `references/`、`templates/`、`scripts/` 下的任意文件；**New file**
  可以新增一个。保存 `SKILL.md` 会带上页面读到的版本号，所以和 `patch` 一样是先读后写；被拒绝时会告诉你当前版本。
  保存其他文件带的是这个文件自己的版本：你打开之后，智能体或某次提交改过或删掉了它，保存就会被拒绝，
  你打的字留在编辑框里，别处写的也留在技能里。技能的其余部分变了不影响保存。**New file** 填的路径已经有文件时也会拒绝。
- **History**：列出改过这个技能的每次提交；**Restore this version** 就是 `revert`，这次回滚本身也会记成一次新改动。

它和 `fleetherd skills` 用的是同一套存储和同一套规则，因为每次写入都走 `skills-store.ts`。从页面关闭技能时，
也会像在聊天里归档一样，通知创建这个技能的那个会话。有人手工提交的改动会显示作者，同样可以恢复。

## 怎么到达智能体

每次启动智能体时，网关把在用、且发给这个智能体的技能复制到它所在机器的 `~/.fleetherd/skills/<名字>/`，再把其中**常驻**的链接进这个智能体读技能的目录（库内技能只放副本，供 `skills` 工具指过去）：

| 智能体 | 它的技能目录 |
|---|---|
| Claude Code | `~/.claude/skills` |
| Codex、OpenCode | `~/.agents/skills` |
| Antigravity（agy） | `~/.gemini/config/skills` |
| CodeBuddy Code | `~/.codebuddy/skills` |

副本是只读的，所以智能体想改技能只能走 `fleetherd skills`——那里有版本、能回滚——不能直接改副本，否则下次启动会被覆盖。

只会改动或删除指向 `~/.fleetherd/skills` 的链接。`~/.claude/skills/<名字>` 上是真实目录、真实文件，或者你自己建的链接，就原样保留，
日志会说明这个智能体拿不到网关的副本。内容没变不重写。归档的技能，或在仓库里直接删除、改名的技能，下次启动时都会撤掉旧副本和所有网关建的链接；移到库内的技能，撤掉链接，保留副本。

内置的 `fleetherd` skill 也这样链接，只是链到网关渲染出来的副本：它的 `description` 末尾加上这台机器上、读这个目录的
每个 harness 都能用的库内技能（`In the library: deploy-check, email-reader.`）——Codex 和 OpenCode 共用
`~/.agents/skills`，所以那里只有一份。副本放在 `~/.fleetherd/bundled/`（远程主机上放在该版本自己的目录旁），只有这一行变了才重写；
库里没有能发到这台机器的技能时保持原样。Agent Skills 规范的描述上限是 1024 个字符，放得下多少名字就写多少（大约三十个），
末尾写还有多少个。两处都把最近 28 天用过的排在前面，再按使用次数排；这个顺序一天只取一次（配置目录里的 `skills-order.json`），
所以不会每用一次技能，新启动的智能体看到的这一行就变一次。包里的 `skill/SKILL.md` 本身从不改动。

## 什么时候算用了一次

四个信号，都来自网关已经收到的事件：

1. 智能体以 `Skill` 工具调用这个技能（Claude Code、CodeBuddy）；
2. 一条消息以 `/<名字>` 开头；
3. 任何工具调用的参数里出现 `~/.fleetherd/skills/<名字>/` 下的文件——Codex、OpenCode、agy、AtomCode 都是直接读文件来用技能，读它下面的参考资料或脚本也算；
4. 智能体用 `show` 读它（`skills` 工具，或 `fleetherd skills show`）——库内技能就是这样用的。

前三种在同一轮里同一个技能只算一次。`fleetherd skills` 的其余操作是管理，不算使用。

## 过期与归档

网关每天检查一次智能体建的技能：**14 天**没用标为过期，**30 天**移进 `archive/`，并在该智能体下次启动时撤掉链接。
钉住的技能不受影响；人写的技能（手工提交的，或在 Web UI 页面上建的）也不受影响，因为网关看不到终端里有没有人在用。归档的技能从不删除；`restore` 一条命令就能恢复，恢复后重新计时，归档时还会通知创建它的那个会话。

在终端里直接开的会话统计不到，这是唯一的盲区。智能体写的技能如果你在意，就把它钉住，免得被自动归档。

## 任何智能体都能写

这是有意的——你说「把这个记成技能」，当场就能写——也是风险所在：自管技能会进入**所有**智能体的上下文，
一个智能体写技能，等于给其他智能体下指令。兜底是上面这些校验、改动历史和 `revert`、归档通知，以及 30 天自动归档。
访问白名单只放你信任的人；配了 `skills.repo` 的话，仓库的写权限也一样——能推这个仓库的人，同样在给所有智能体写技能。
