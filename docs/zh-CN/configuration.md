# 配置

[English](../configuration.md) | 简体中文

`~/.config/fleetherd/config.yaml`，或用 `--config <path>` 指定。`fleetherd setup` 会写出一份能用的
（在已有配置上重跑时，会先备份到 `config.yaml.bak`，并默认保留原有的智能体、路由、会话粒度与白名单）；
本页讲向导不问的那些——多个智能体、路由、同一平台多个账号。

```yaml
version: 1
locale: en                    # en（默认）| zh-CN：网关界面、聊天菜单、通知、CLI

platforms:                    # 命名实例；键即实例 id
  discord-main:
    type: discord             # discord|telegram|slack|lark|qq|line|wecom|dingtalk|webui
    token: ${DISCORD_TOKEN}   # 所有字符串支持 ${VAR}
    chat:
      requireMention: true    # 群聊需 @ 机器人
  telegram-bot:               # 同类型出现两次 = 多账号
    type: telegram
    token: ${TELEGRAM_TOKEN}

agents:                       # 至少一个；路由按 id 选取
  - id: claude
    harness: claude           # claude|codex|opencode|agy|custom
    cwd: ~/projects/main
  - id: codex
    harness: codex
  - id: ag
    harness: agy
  - id: claude-devbox
    harness: claude
    host: devbox              # 跑在另一台机器上，见远程主机
    group: 构建机              # /agent 按它分组（默认按主机）

hosts:                        # 可选；智能体所在的机器，经 ssh 连接
  devbox:
    ssh: me@192.0.2.5:22
    # identityFile: ~/.config/fleetherd/ssh/id_ed25519   （默认）
    # knownHostsFile: ~/.config/fleetherd/ssh/known_hosts （默认）

routing:
  default: claude
  pipeline:                   # 有序；首个匹配生效
    - when: { platform: telegram-bot }
      use: { agent: codex }
    - when: { command: codex } # "/codex fix the tests" → codex 智能体
      use: { agent: codex }

session:
  scope: per_thread           # per_thread|per_channel|per_user|shared
  idleTimeoutMs: 3600000      # 闲置 1 小时后停掉该会话的智能体进程；0 = 从不

schedule:                     # 可选
  keepContextMs: 3000000      # 智能体往旧对话里登记、离上一次运行超过 50 分钟的提示词，先退回一次，劝用新会话；0 = 不管

access:
  allowFrom: ["discord-main:123456"]   # <实例id>:userId；留空 = 任何人

skills:                       # 可选；自管技能共用的 git 仓库
  repo: ssh://git@git.example:22/you/agent-skills.git

workdir:                      # 可选；目录选择菜单（/cd、/new）
  sort: name                  # name（按字母序，默认）| frecency（按使用频率加权）
```

`${VAR}` 从环境变量及 `<配置目录>/.env` 展开，YAML 本身可以提交进仓库。

> [!WARNING]
> 除非设了会问人的[权限等级](agents.md#权限等级)，智能体拥有完整工具权限。`access.allowFrom` 留空意味着任何能给机器人发消息的人
> 都能在你的机器上执行命令——共享部署务必填写白名单。

其余配置在用到它的地方讲：各 harness 的选项见[智能体](agents.md)，网页端的 `terminal:`、`sso:`
见[网页端](web-ui.md)，`title:` 见[话题命名](topic-names.md)，`voice:` 见[语音消息](voice.md)，`hosts:` 和
`agents[].host` 见[远程主机](remote-hosts.md)，`agents[].hooks` 见
[智能体](agents.md#启动前钩子)，`skills:` 见[技能](skills.md)，`delegation:` 见
[子代理](sub-agents.md)，`mcp:` 见[外部调用方](external-mcp.md)，`plugins:`（默认关闭）见[网关插件](gateway-plugins.md)。
其中几项也能在聊天里直接改、不用重启——见[在聊天里改配置](settings.md)。

## 网关插件与新版迭代插件

网关插件**默认关闭**，只能在 `config.yaml` 中添加或启用（`/setting plugins` 会被拒绝），改完后执行 `/reload`（或 `fleetherd reload` / `SIGHUP`）生效。每项在 `id`（随包官方插件，支持 `linux-amd64` / `linux-arm64`）与 `path`（本地插件目录）中二选一，并设置布尔值 `enabled: true`：

```yaml
plugins:
  - id: iteration             # 随包新版迭代插件
    enabled: true
  # - path: /opt/fleetherd-plugins/demo
  #   enabled: true
```

> [!WARNING]
> 启用插件就是信任它：插件以网关同一系统账号运行代码，插件自己的页面脚本不经人点也能启动迭代。

- **插件参数存放位置**：声明了全局参数的网关插件，其运行参数独立保存在 `<配置目录>/plugin-settings.json`（`0600`），通过网页端「插件」管理页修改，不写回 `config.yaml`。秘密项只保存 `{ "$env": "VAR" }` 引用（实际值从 `<配置目录>/.env` 或守护进程环境读取，不落盘明文）。插件连续失败或遇到不可重试错误被自动停用后，排除原因并执行 `/reload`（或发 `SIGHUP`）即可清零计数并重新启动。
- **迭代插件的参数与默认值**：`iteration` 插件不在 `plugin-settings.json` 中设全局参数，每个迭代在网页端「迭代」页新建（列表按进行中、已暂停、已完成、已终止分组），保存在 `<配置目录>/plugin-data/iteration/files/iteration-v2.db`。4.5.0 之前建的迭代（`files/store/iteration.db`）不迁移，旧版内置迭代的后台模块、`iterate:` 配置段、网页入口、命令与外部 MCP 工具均已下线。新建页默认值：
  - 位置：git 仓库（`targetBranch: main`；启动时在仓库里打 tag `iteration/<id>/start`，不克隆；每件任务在 `.worktrees/` 下有自己的 worktree，会话开在仓库根目录），或普通目录（任务一件接一件，回复就是成果）。目录必须在某个 agent 的工作目录里。
  - `concurrency: 2`（并发名额空出时先看优先级，同一优先级下待验收任务排在待开工任务前面，同类之间仍按位置排序），验收 `all`（`all` | `pick` | `none`；结论用 `iterations verify` 或绑定工具 `verify` 交，外部 MCP 调用方仍用 `plugins` 调 `manage.verify`），接收 `pick`（`auto` | `pick` | `all`），计划审核 `first`（`auto` | `first` | `each`），返工上限 `3`。
  - 可选：主 Agent（你写的指令、按时间复盘间隔 `wakeEveryMinutes`、按完成任务数复盘间隔 `reviewEveryTasks`（各自设 `0` 关闭）、卡住唤醒开关 `wakeOnStuck`（默认开启）与主对话空闲自动清空上下文时间 `idleResetMinutes`（分钟，留空或 `0` 关闭）；其常驻主对话标题直接使用迭代名，改迭代名时自动同步且保留用户手动改过的标题）和定时（cron 表达式加每次触发要加的任务）。
  - 页面上人能做的，agent 都能通过独立命令 `iterations`（`iterations --help`；旧的 `fh plugin-call iteration manage.*` 与外部 MCP 照常兼容）完成：`iterations create --json -` 用新建页的字段新建并启动一个迭代，`iterations settings <id> [--json -]` 查看或在迭代运行中改设置（从下一次派工起生效；位置保持新建时的），`iterations add` / `iterations edit` 支持在建任务或原地编辑时设置单件任务的正文 `body`、验收标准 `criteria`、执行覆盖（`agent`、`model`、`method`；未传字段保持原值，传 `""` 清空并回退到迭代默认，不打断在途会话）、前置依赖 `needs`（仅限尚未开跑的排队任务；拒绝缺失前置、自依赖、重复边与成环）与优先级 `priority`（`-1000..1000`，越大越优先）（传 `""` 或 `[]` 清空，可选 `--expected-revision` 防止并发覆盖；保留任务 ID、来源、审核状态、已交付产出与历史，改依赖/优先级或替换不可用 Agent 后会重算可派工队列），`iterations move` 调整排队任务的派工顺序（`--before` 移到指定任务前，留空移到队尾），`iterations cancel` 取消排队中或在途的任务（停止活跃会话、保留已有产出与历史、不影响无关任务继续推进，且不会把取消视作满足下游依赖），`iterations accept`、`iterations reject`、`iterations approve`、`iterations verification`、`iterations retry`、`iterations landing-retry`、`iterations pause`（可选 `--now` 立即打断在途会话且不记失败，恢复后在原话题和原 worktree 继续）、`iterations resume`、`iterations complete`、`iterations terminate` 用来决定和操作。没设验收且只有回复、没有提交的 git 任务仍会停下等明确决定，不会自动收下；人或其他 Agent（不含执行该任务本身的会话）都可以给结论、收下或退回，并如实记录决定者。迭代开的会话只按角色绑定高频工具——主 Agent 会话绑定 `view`、`add_tasks`、`edit_task`、`verify`、`accept`、`reject`，验收者会话绑定 `view`、`verify`，执行者会话不绑定——其余操作统一通过 `iterations`（或 `fh plugin-call iteration manage.*`）调用。这些操作需要的授权按发起它的那个对话的 `delegation.confirm` 处理，和子代理一样。`fh plugin-actions iteration` 列出这些操作的独立命令写法和 JSON 参数。
  - 其他插件里的 Agent 按普通 Agent 直接使用 `iterations`（或 `fh plugin-call iteration manage.*`）操作迭代，不再按迭代区分协作等级；旧数据中保存的 `collab` 字段或调用时传入的 `collab` 参数会被静默忽略。
  - 任务合回目标分支或备用分支遇到真实 git 合并冲突时，插件保留工作树、分支与提交现场，自动退回原执行会话（不可用时按候选执行者顺序切到下一个）并附上分支、提交、工作树、冲突文件与 git 输出，不扣减质量返工次数，也不进入「需要你处理」；有新提交时照常继续走验收、接收与合回（不限次数）。若执行者没有新提交，该版不再重复送去验收：如果目标分支已变化且现在能合入，则照常合入；若冲突仍在，则停下并进入「需要你处理」（说明没有改动），由人或 Agent 点重试再派一次，重启后也不会自动重复派发。备用分支合回目标分支遇到冲突时，插件同样自动在备用分支工作树中派发执行会话解决冲突，未解掉时进入「需要你处理」等待重试合入。
  - 可选合入前检查命令（`commands.check`，可在新建页、设置页或通过 `manage.create`/`manage.settings` 为 git 迭代配置）会在推进目标分支/备用分支及放行下游任务前，在隔离的 detached worktree 中对实际候选提交执行（覆盖快进、真实合并、备用分支及备用分支回落目标分支）；目标分支推进产生新候选提交时会自动重跑，崩溃重启通过网关 `workspace.exec.receipt` 恢复结果不重复执行。普通非零退出（代码/测试失败）自动退回原执行会话（备用分支回落则派发修复会话）修复，不扣减质量返工次数、不进入「需要你处理」；有新提交时照常继续，若执行者没有新提交且检查仍未通过（不重复送验收），则停下并进入「需要你处理」（说明没有改动）等待重试，目标已变且检查通过时照常合入；检查环境异常（超时、启动失败、取消或退出码 `126`/`127`/`>128`）与命令未授权（`PERMISSION_DENIED`）进入「需要你处理」等待重试或重新授权。未配置 `commands.check` 时零额外开销。
  - 配置了主 Agent 的迭代只在需要补任务（`start` / `done`）、任务或最终合回目标分支卡住需要处理（`stuck`，受 `wakeOnStuck` 控制，默认开启；涵盖卡住任务的 `run_failed`、`review_missing`、`rework_limit`、`needs_decision`、`merge_blocked`、`merge_conflict`、`check_failed`、`check_env`、`check_denied`、`inputs_unavailable` 以及非执行者处理中的最终合入受阻，不含会自动恢复的 `quota`/`agents_unavailable` 与指定用户本人收下的 `human_accept`）、有新外部事实到来（`facts`）或达到阶段复盘条件（累计完成 `reviewEveryTasks` 件任务或距上次复盘经过 `wakeEveryMinutes` 分钟，各自设 `0` 可关闭）时，打开临时管理会话（`iter:<iid>:manager:<runID>`）；正常任务完成（未达复盘阈值）、等依赖或等配额不会逐条叫醒主 Agent。多个同时满足的触发原因合并为一次唤醒（同一迭代最多一条在途管理会话，重启后不丢不重；每个卡住任务或合入受阻状态只叫醒一次，状态或原因变化才会再次叫醒），唤醒上下文自动携带已确认方向/完成条件/约束/方法（含 `expectedRevision`）、进度概览、卡住任务的原因/执行与验收会话/git 与未提交改动现场及可用处理命令（最终合入受阻时携带备用分支、受阻原因与 `iterations landing-retry` 命令）、以及证据入口；当主 Agent 将要或正在处理这些卡住项时（运行中、开启 `wakeOnStuck` 且主 Agent 未失败或不可用），页面显示「主 Agent 处理中」且不计入「需要你处理」（页面、列表角标、话题状态行与 `iterations view` 口径一致），仅在主 Agent 本轮结束后仍未解决、无主 Agent 可接手（未配主 Agent、关闭 `wakeOnStuck`、暂停、主 Agent 失败/不可用）或仅能由人处理的等待（等收下 `human_accept`、计划待批）时才计入「需要你处理」。主 Agent 回复写入历史（`manager_completed`）但不会把文本建议自动改成用户方向或自动加任务，暂停也不会被唤醒或定时解除。
  - 迭代支持三种运行模式（`stop`：`list` 默认 | `goal` 目标驱动 | `explore` 持续探索），共用同一套任务清单、执行/验收/合入流水线、`planReview`（`auto` | `first` | `each`）与常驻/临时管理会话，不依赖 Super Agent。`goal`（填写目标 `direction`、可选完成条件 `goalCriteria` 与约束 `constraints`）与 `explore`（填写探索方向 `direction` 与约束 `constraints`）需要配置主 Agent，允许空清单启动，由主 Agent 通过绑定工具（`add_tasks`、`edit_task`）与 `iterations`（如 `iterations move`、`iterations cancel`）分批拆解与补充任务。`goal` 模式下不会把清单为空或单次管理会话结束误判为目标达成，必须调用 `iterations complete`（`manage.complete` / `ui.iteration.complete`）并提供达成依据（`basis`）与可核验的已接收成果证据（`evidence`，`<taskId>` 或 `<taskId>@v<N>`），若仍有在途任务、待合入、未完成/未接收产出或未满足依赖则一律拒绝。`explore` 模式下暂无可做事项时自动进入 `explore_sleeping` 休眠，不重复调用模型（重启后同样保持不空转），仅当方向/约束/方法更新、新任务或复盘定时触发时按 `facts` 恢复。固定清单（`list`）模式行为不变，不增加额外管理回合。
  - 执行者、验收者、主 Agent 或合入修复会话遇到额度耗尽（`failureReason: "limit"`）或候选暂时不可用时，插件会将其与真正失败区分开：若还有可用候选则立即切换接力，保留已有工作树、文件与提交，不扣减质量返工次数，也不进入「需要你处理」；若所有候选均不可用，则进入自动等待（`quota` / `agents_unavailable`，释放并发名额让其余任务照常推进，并在网页端与 Agent 查询中一致展示等待原因、等待的候选及大致恢复时间，恢复时间未知时显式标注「恢复时间未知」）。验收者额度耗尽时仅等待验收，不重做已完成工作。到恢复时间或收到网关 `agent.availability_changed` / `agent.quota_changed` 事件时（含重启后），自动续做且仅派发一次，优先回到原话题继续，等待期间不重复调用模型；人工暂停的迭代不会因额度恢复而自动开跑，真正失败仍按既有失败与「需要你处理」规则处理。
  - 插件网页端以单个缓存产物交付（消除按页/按标签的动态分块串行等待），点击时与 `views/open` 并行预取数据，首屏渲染后在后台预热计划、记录与设置缓存并复用内存去重，再次打开时先显示上次内容再刷新。`ui.iteration.board` 列表行不再重复携带 `effectiveMethod` 与完整 `review.basis`（展开单条任务时由 `ui.iteration.task` 按需加载），并支持 `sinceSeq` 增量/未变更返回与带 `seq` 的 `changed` 推送，刷新时保留已展开行与草稿（断线漏事件时通过 `onMissedEvents` 全量重拉）。
  - `workers` 与 `reviewers` 中的每个候选支持可选的续聊开头语（`followUpPrefix`，默认留空；主 Agent 不设此项），可在新建页、设置页以及 `manage.create` / `manage.settings` 中设置或清空。插件向该候选的已有会话发送后续消息（返工退回、合并冲突、合入前检查失败、立即暂停后恢复、原会话失败重试、同一会话上的后续合入消息，以及长消息写文件后的提示消息）时，会将该开头语原样拼在消息最前面；新会话首条消息不加，留空时消息内容保持不变。单件任务指定执行者时自动沿用该候选的 `followUpPrefix`。
  - 每次验收发给验收者的说明在有提交时也包含执行者这一版的回复。第 2 版及以后还会附上之前各版被退回的理由原文（包含验收者、人或其他 Agent 的退回；内容过长时最近一次退回完整给出，更早的说明查阅文件位置及 `iterations view <iteration> <task>`，并在任务要求中途修改过时标注），以及这一版相对上一版有没有新提交（有新提交时给出从哪个提交到哪个提交）。插件只提供事实，不自动退回，也不新增状态或次数限制。
  - `iterations view <iteration>`（以及智能体调用不带 `task` 的 `manage.view` / 绑定工具 `view`）默认只返回未完成任务，并附带 `omitted` 汇总（`total`、`done`、`cancelled` 以及查看全部的提示）。传入 `--all`（`all: true`）即可返回包含已完成与已取消在内的全部任务；指定单件任务（`iterations view <iteration> <task>`）不受影响，已完成或已取消的任务也能直接查看；网页端（`ui.iteration.board`）继续显示全部任务。
  - 主对话空闲自动清空上下文（`manager.idleResetMinutes`，可在新建页、设置页及 `manage.create` / `manage.settings` 中配置；留空或 `0` 表示不自动清空）：当常驻主对话距上次用户发消息或主 Agent 完成回复的空闲时间达到阈值，且当前不在执行或无未完成后台任务时，插件会在处理下一条用户消息或后台管理汇报前通过 `topics.reset` 切换底层会话上下文。话题 ID、URL、聊天历史与绑定的迭代查询工具均保持不变，并在主对话中发出提示卡片；并发连发消息或插件重启时最多清空一次且不丢消息、不重复处理；若清空失败仍会照常送达消息并记录失败历史。
  - 后台管理会话结束汇报：当临时管理会话正常结束且有非空回复、且该迭代建有常驻主对话时，插件通过 `topics.send` 将回复原文发往主对话（附带简短说明：属于后台管理会话汇报、唤醒原因、后台会话/运行编号，并告知主 Agent 只需向用户转达而不重做已完成动作）。每次后台会话最多投递一次，跨插件/网关重启与重试不丢不重（不补发升级前已结束的运行）；主对话正忙时自动排队不打断；迭代处于 `completed` 或 `paused` 时照常投递；发送前与用户消息一样遵循 `manager.idleResetMinutes` 空闲清空规则；主对话收到并回复不会再次触发后台管理唤醒，发送失败会写入历史且不阻塞任务。
- **尚未验证**：真手机、真的远程主机。

## 守护进程运行时改配置

改完文件，在任意聊天里发 `/reload`。如果是智能体改的配置，它也可以执行 `fleetherd reload`（这是反向命令，
只能在会话里用）。在会话之外的 POSIX 宿主机环境（脚本、systemd 或 Docker 宿主机包装命令 `fleetherd reload`）
中，可以直接向守护进程发送 `SIGHUP`（`kill -HUP <pid>` 或 `docker kill -s HUP fleetherd`）。守护进程会重新读取
`config.yaml`、`.env` 和远程节点 `pod.yaml`，在日志中打印变更摘要，并在聊天/CLI 触发时直接回复改了什么：

```
config.yaml reloaded.
- agents: added oc2; changed cc
- applied: routing
- conversations: 1 restart their agent on the next message
```

- 除 `platforms` 外都立即生效。`platforms` 的改动（换 token、加实例）会提示要重启守护进程才生效；
  只有网页端的 [`decide`](web-ui.md) 口令列表例外，也是立即生效。
- 改了定义的智能体，在每个会话的下一条消息时重启进程，并接上原来的会话。正在进行的回复会先跑完。
  如果某个智能体的 harness 不支持恢复会话，已经在用它的会话会继续用旧定义，直到 `/new`。
- [权限等级](agents.md#权限等级)例外：改了 `permissions:`，所有开着的会话立即按新等级来，
  正在进行的回复的剩余部分、留在旧定义上的会话也一样。
- 新的 `model:` 和 `/setting` 一样只对新会话生效：接上的旧会话沿用原来的模型，发 `/new` 才会用新模型。
- 绑定在已删除智能体上的会话，会改由路由现在选中的智能体接手。
- 文件加载失败时什么都不会改，回复里会说明哪里错了。

## CLI

| 命令 | |
|---|---|
| `setup` | 交互式配置向导 |
| `doctor` | 自检（默认命令）；`--migrate-config` 升级 v0 配置文件 |
| `start` | 运行守护进程 |
| `<反向命令>` | 供智能体使用的聊天操作，见[在聊天中行动](agent-actions.md#在聊天中行动) |

所有命令均接受写在命令之前的 `-c, --config <path>`（`fleetherd -c <path> start`），并将结构化输出写到 stdout。写在命令之后的 `-c` 归该命令自己：聊天动作里是 `--channel`。

`start` 把日志打到输出，同时在 `<configDir>/logs/daemon.log` 留一份，单文件 10 MB、保留 5 个。读它输出的那一头没了（终端关掉、`| head`、日志收集进程挂了），网关照常运行：文件里会说明一次，之后的日志都在文件里。

`config.yaml` 里通过校验但会被忽略的未知或拼错字段，`start` 会在启动日志里逐项给出警告（不阻止启动），`doctor` 会在第一项配置检查中判失败（退出码 1），列出完整路径及建议键名或该层合法字段。

## Windows 支持

fleetherd 可在原生 Windows（PowerShell 或命令提示符）上直接运行（需 **Node.js ≥ 22**），支持本机智能体、所有聊天平台和内置网页端。如需完整 POSIX 工具链，也可运行在 **WSL2** 中（行为与 Linux 一致）。

### 前置条件（原生 Windows）

- 已安装 **Node.js ≥ 22** 并加入 `PATH`。
- 如需使用网页端 Git 变更面板、每轮文件改动摘要或自管技能仓库，请安装 **Git for Windows**。
- 如需使用[统一工作偏好](instructions.md)，建议开启 **Windows 开发者模式**（设置 → 系统 → 开发者选项）：目录技能使用 NTFS Junction（无需管理员权限），而单文件指令依赖文件符号链接。

### 原生 Windows 下的行为差异

- **IPC 通信**：守护进程默认监听按配置目录隔离的 Windows 命名管道（`\\.\pipe\fleetherd-<hash>`），而非 Unix 域套接字；仍可通过 `ipc.socketPath` 手动覆盖。
- **反向 CLI 垫片**：在 `<configDir>\bin\` 下同时生成 `.cmd`（供 `cmd.exe` / PowerShell 使用）和 POSIX `#!/bin/sh` 脚本（供 Git Bash / MSYS2 子 shell 使用），覆盖 `fleetherd` 与 `talkcode` 两个命令名。
- **配置热重载**：Windows 不使用 `SIGHUP` 触发重载，请通过聊天中的 `/reload` 或智能体会话里的 `fleetherd reload` 重载配置。
- **定时 Shell 任务与 `quotaCommand`**：本机定时命令和配额命令通过 `%ComSpec% /d /s /c` 执行，而非 `bash -lc`。

### 已知系统边界

- **远程 SSH 主机（`hosts:`）**：网关本身可运行在 Windows 上并通过 OpenSSH 连接远端 Linux 主机，但远端助手二进制 `fleetherd-remote` 仅支持 **Linux（amd64 / arm64）**，Windows 机器不能作为 `hosts:` 远端受控节点。
- **网页端内嵌终端**：可选的 `terminal:` 面板依赖基于 Unix 套接字的 `ttyd` + `tmux` 桥接（仅限 Linux / macOS / WSL2）。
- **Antigravity 后台等待插件**：`agy-plugin/wait-background.sh` 为 POSIX Shell 钩子；在原生 Windows 上 `agy` 仍可正常运行，但后台长任务不会自动保持回合开启。
