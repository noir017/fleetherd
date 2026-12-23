# TODO

## 架构重构

完整评估与分阶段方案见 [docs/refactor-plan.md](docs/refactor-plan.md)：

- [x] **Phase 0**：清理 24 个测试文件的 `/tmp` 临时目录泄漏；修复 `src/ipc/server.ts` 跨层引用并加静态分层校验；锁定现有 ESLint warning 上限
- [x] **Phase 1**：将 `src/platform/webui/page.ts` 内联脚本与样式迁入 `esbuild`（`src/platform/webui/client/`），收紧 CSP 移除 `script-src 'unsafe-inline'`，拆分 `page.dom.test.ts`
  - [x] **Step 1A**：内联脚本与样式原样搬到 `client/legacy-app.ts`、`client/styles/main.css`，经 esbuild 打包进 `dist/webui-assets/`（manifest 增 `app`/`style`），服务端配置改走 `boot-config` JSON，CSP `script-src 'self'`
  - [x] **Step 1B**：按面板逐个拆出，面板已全部落在 `client/features/*`（含 `settings`、`terminal`；原 `client/panels/*` 已并入）
  - [x] **Step 1C**：核心模块已拆进 `client/services/*`（`cache`、`reads`、`stream` 等）与 `client/features/*`（`topics`、`topic`），`legacy-app.ts` 改名为严格模式的 `main.ts`，`client/` 全量开启严格 `tsc` 与 `eslint`（并入 Web UI 工作台方案 P0，见 [docs/webui-workbench-plan.md](docs/webui-workbench-plan.md)）
- [x] **Phase 2**：按职责拆分 `src/daemon/agent-acp.ts`、`src/daemon/conversation.ts`、`src/daemon/daemon.ts`（目标单文件 < 1,500 行）
  - [x] `agent-acp.ts`：已按职责拆分为 `agent-acp.ts`（1,185 行）、`agent-acp-harness.ts`、`agent-acp-options.ts`、`agent-acp-translate.ts`，消除 5 条 ESLint warning（上限锁紧至 22）
  - [x] `conversation.ts`：已按职责拆分为 `conversation.ts`（952 行）、`conversation-turns.ts`、`conversation-controls.ts`、`conversation-commands.ts`、`conversation-history.ts`、`conversation-delegation.ts`，共享类型与上下文在 `conversation-context.ts`；消除 4 条 ESLint warning（上限锁紧至 18）
  - [x] `daemon.ts`：已拆为 `daemon.ts`（1,005 行）、`daemon-menus.ts`（8 类待答菜单与按钮回调）、`daemon-reverse.ts`（反向命令分发），共享视图在 `daemon-context.ts`
- [ ] **Phase 3**：消除高负载下异步测试时序 flake；4.0 大版本移除 `legacy-name` 兼容层
  - [ ] **时序 flake 清单**（P1）：先用 `retry` 隔离，再逐个改成注入时钟或条件等待。
    - `telegram-start-retry.contract.test.ts`「drops the rejected getMe」20s 超时：12-08、12-10、12-11 都出现过，12-11 Build 终红。**12-23 已修**，见下。
    - `remote.integration.test.ts`「retires the old daemon」：12-02、12-08 重跑后转绿，11-28 有一次终红。
    - `ask-timeout.test.ts` 四个用例：失败的 run 共 26 个（14 次终红 + 12 次重跑前首次失败），其中 23 个在 build.yml。**12-23 已修**，见下。
    - `satori-core`「warn 被调用 2 次」：12-09。
    - `agent-acp-pump.test.ts` 的 QUEUED_BEHIND 仍对着父进程的真计时器，改成用 `AcpFactoryOptions.clock`。
    - `history-record.test.ts`「records attachment names, never their contents」：本地跑偶发失败（`store.list({days:30})` 为空），CI 上还没出现过。

    出处：2026-12-12 项目盘点（CI 失败日志）；acp-pump 这条原记在仓库外的旧 backlog。

    12-19 复核（12-12 以后的 CI）：
    - ask-timeout 又挂了 4 次：main 68c43cc5 的 Build，v3.89.4、v3.92.0、v3.95.0 三个 tag 的 Build。它是 tag 上 Build 变红的头号原因。
    - telegram-start-retry 又挂了 2 次：v3.88.0、v3.94.1 两个 tag 的 Build。
    - remote.integration 和 satori-core 没再出现。
    - QUEUED_BEHIND 用例（`agent-acp-pump.test.ts:1262`）的 `rig()` 仍然没有传 clock。
    - history-record 是新补的一条，12-19 本地单跑能通过。
    - 新增 `page.dom.bgtasks.test.ts`「draws a scheduled run as one row…」：`NOW` 取文件加载时的 `Date.now()`，任务开始于 `NOW - 65s`，断言要 `1m 0\ds`，文件跑过约 5 s 才到这条就挂。12-19 依赖升级时在负载高的执行节点上挂过一次（`1m 10s`），重跑两次通过。12-23 main 51a8810e 的 Build 之后**已修**：页面的时钟固定在 `NOW`，断言写死 `1m 05s`。

    12-23 修掉的，根因都已复现：
    - ask-timeout、telegram-start-retry、`permission-ask.test.ts` 两条是同一个根因：`delegation-registry.test.ts` 有几条用例的回合永不结束，留下 5 毫秒一次的循环；`unit` 项目不隔离文件，同一个 worker 里后面的文件把假时钟快进 30 分钟，就要逐个触发 36 万次。`vitest.setup.ts` 现在在每个文件结束时收掉它留下的计时器。
    - `schedule-ipc.test.ts`「is refused outside a scheduled run, and in a person's turn」：断言抢在 socket 往返前面，改成等待。
  - [ ] **4.0 移除兼容层的时间**（P2，需你定）：`src/legacy-name.ts`、`remote/legacy.go`、`src/history/import-webui.ts` 到 3.86.0 仍在（12-19：3.95.0 也还在）。出处：[docs/legacy-name.md](docs/legacy-name.md)
- [ ] **重新评估「不按行数拆」**（P2，需你定）：`docs/refactor-plan-decoupling.md` §5 定的是不按行数拆 delegation/turn-runner，要拍板的是：
  - 要不要加文件行数棘轮：仿 `src/harness-seam.test.ts`，允许名单记下当前行数，只许变小。
  - 要不要按面板或职责拆 `WebRoom` 和 `Delegation`。

  新证据：
  - 11-27 以后 `webui/room.ts` 从 3,080 行涨到 3,605，`delegation.ts` 从 2,880 涨到 3,208。
  - `WebRoom` 约 179 个方法，`Delegation` 约 114 个。
  - 近 30 天 `room.ts` 改了 73 次、`delegation.ts` 36 次；172 个 fix 提交里有 92 个是 webui 的。
  - Phase 2 自定的「单文件 < 1,500 行」已经被突破：`agent-acp.ts` 1,732 行、`turn-runner.ts` 2,471 行、`daemon-menus.ts` 2,065 行。
  - 12-19 又涨了一轮（3.95.0）：`room.ts` 3,719 行、`delegation.ts` 3,312 行、`agent-acp.ts` 1,917 行、`client/main.ts` 3,247 行。

  出处：2026-12-12 项目盘点
- [ ] **web UI 主包体积**（P2）：先用 esbuild metafile 量出 `app-*.js` 的体积构成，再决定把哪块拆去按需加载，最后把 `scripts/build-webui-assets.mjs:124` 的超预算告警改成带棘轮的失败。为什么：gzip 177.0 KiB，超出 160 KiB 预算；11-28 压到过 149.5 KiB，之后又涨回来了。12-19：3.95.0 的 Build 日志里已经是 184.9 KiB。出处：2026-12-12 项目盘点

## 发版与 CI

- [ ] **发版前等 CI 绿**（P1）：`scripts/release.mjs` 打 tag 前先查 HEAD 的 `ci.yml` 结论，红了或还没跑完就拒绝，留一个 `--allow-red` 逃生口。为什么：
  - 发版门禁（`release.mjs:112-114`）不跑 vitest。
  - 11-12 以来 ci.yml 238 次里红了 54 次；11-28 以来终红 11 次，其中 10 次是真坏的提交。
  - 3.77.0–3.80.0 五个版本发在红的 main 上：`server.test.ts` 的 `promptHtml` 断言红了约 18 小时。
  - 12-12 以后又有两次在 CI 红着的时候发了版，都是代码真坏了，不是 flake：
    - 3.91.0（2f57a5bf）：`page.test.ts`「accepts the sync for a topic it did not name」，3.92.0 才修好。
    - 3.94.0（5d2c4b86）：`page.dom.topics.test.ts` 的新话题用例，3.94.1 才修好。

  出处：2026-12-12 项目盘点
- [ ] **发布提交不再跑三遍全量测试**（P2）：同一个发布提交，现在在 main 上由 `ci.yml`（test:coverage）和 `build.yml`（`npm test`）各跑一遍，tag 上 `build.yml` 再跑一遍。两种做法，二选一：
  - `build.yml` 在 main 和 tag 上跳过全量测试，分支上保留。
  - 先把 `ci.yml` 扩到所有分支，再从 `build.yml` 删掉 `npm test`。

  注意：`build.yml` 是分支和 tag 上唯一跑测试的工作流，子代理分支靠它拿反馈，不能直接删。出处：`.github/workflows/build.yml:39`、`ci.yml:3-6`

  12-19：12-12 以后 tag 上的 Build 红了 7 次，其中 5 次是上面清单里的 flake（同一提交在 main 上是绿的），另外 2 次是 3.91.0 和 3.94.0 真坏了。
- [ ] **网关状态文件，取代 grep 容器日志**（P1）：
  - 网关定时把版本、已连主机、进行中的工作（轮次、定时任务、后台工作）和心跳时间写进 `<configDir>` 下的一个状态文件，这个目录已经挂到宿主机。
  - `docker/fleetherd-host` 的就绪判断（`:231`、`:235`）、`in_progress()`（`:95-104`）和 reload 判断（`:370`）都改读这个文件。
  - Dockerfile 的 `HEALTHCHECK` 只看心跳是否新鲜。compose 下它只会把容器标成 unhealthy，不会重启容器。
  - 不新增同名的 `fleetherd status` 子命令（wrapper 已占用，`:393`），也不为它开免 token 的 IPC 入口（安全不变量 2）。
  - wrapper 改完要另外装到宿主机。

  为什么：update 的就绪判断和排空都靠 grep 日志文本，zh-CN 网关曾每次误报「60s 未起来」；而且 12-11 起第 3 步由发版 agent 自己跑。出处：2026-12-12 项目盘点

  12-19：3.89.0（41798cb6）新加的 `draining_what()`（`docker/fleetherd-host:123`）也是从日志里抠「received SIGTERM with …」，靠日志文本的地方又多了一处。Dockerfile 还是没有 HEALTHCHECK。

## 缺陷

- [ ] **IM 长代码块切分时吞字、重复**（P1）：`src/core/stream-buffer.ts` 切分代码块时补出的 `\n```` 被计入 `sealedText`，后面切的位置就错开了。在 HEAD 上用 400 行代码块、4096 上限重放：
  - once 模式：第二条消息开头的 ```` ```ts ```` 和几个字符丢了。
  - live 模式（零节流桩）：同一条回复发成了 90 条，399 行重复。

  方向：切块时返回每块对应的原文长度，不要拿发出去的文本长度反推。出处：2026-12-12 项目盘点（重放复现）；2026-09-26 首次发现。12-19 核：`stream-buffer.ts` 最后一次改动还是 11-21 的 081c3ba7，问题仍在。
- [x] **后台命令和定时 bash 会把重启拖住**（P1）：12-19 已按「远程主机上的 bash 运行跟着交接」加兜底完成（5db0f50d）。重启不再等主机上的 bash，由新进程接回结果并唤醒；没接回的（交接超时、helper 被换）记一条中断，照常唤醒；网关本机的照旧等。三处文档和中文版已改。未发版。
  - 现状：排空时把所有正在跑的 bash 运行都算进去，不管它在哪台机器上（`src/daemon/scheduler.ts:110` 的 `inFlightBash`，`daemon.ts:601` 用到）。3.95.0 的 `schedule background` 默认超时 1 小时，所以只要有一条后台命令在跑，`fleetherd update` 最多要等 30 分钟；加 `--force` 又会把它中断。
  - 文档和代码对不上：`AGENTS.md:679`、`docs/remote-hosts.md:233`、`docker/fleetherd-host:18` 都写着只等「网关本机上的定时 bash」，代码实际连远程主机上的也一起等。
  - 方向，二选一：
    - 远程主机上的 bash 运行交给主机上的 helper 托管，重启后由新进程接回，和智能体轮次一样交接。
    - 保持现在的等待，但 update 时报出每条后台命令已经跑了多久、超时还剩多少，让人决定等还是中断。
  - 不管选哪个，上面三处文档都要跟着改。出处：12-19 增量盘点。
- [ ] **频道级定时任务的卡片发不到 Web**（P2）：目标是 Web 频道本身、没带话题的任务（new 或 daily 会话），被编辑或删除时，`ScheduleService.card` 按 `targetAddress(task)` 发卡（`schedule-service.ts:1495`）。Web 平台不收这种地址，直接抛错（`platform/webui/index.ts:778`），结果只在日志里留一条 `failed to post the updated/removed card`，人什么也看不到。方向：平台开不了频道级消息时，改发到注册这个任务的会话，或者干脆跳过并写进任务历史。出处：12-19 增量盘点（网关日志里有这条 warn）。

## 依赖

- [ ] **claude-agent-acp 0.81 → 0.118**（P2）：12-19 依赖升级时跳过，只用 `package.json` 的 `overrides` 把它钉死的 zod 4.6.5 抬到 4.6.7，修掉 GHSA-mrhx-c7xc-m3w5。没升的原因：
  - 0.103.0 起深引用 `dist/` 会报 `ERR_PACKAGE_PATH_NOT_EXPORTED`。网关靠 `@agentclientprotocol/claude-agent-acp/dist/index.js` 找入口（`src/daemon/harness/claude.ts:16`），合约测试也直接引 `dist/acp-agent.js`、`goal-extension.js`、`session-failure-extension.js`、`async-tasks.js`。
  - 0.82–0.90 就改了取消、折进自主循环的 prompt（#1233，网关为 #1145 做的绕行正对着它）、异步任务路由（#1249）、fork 和 steer。网关这一侧的测试是桩，测不到真适配器的这些行为。
  - 升完要对一遍续跑的子代理：0.81 不上报它们的工具，网关只从 SendMessage 的结果认出续跑（`acp-native-subagents.ts` `resume`），重新加载后用子代理编号当卡片的键；新版会按最初那次调用的编号补上工具，两个键不一致就会多出一行。上游 PR #1684。
  - 方向：先把入口和合约测试从 `dist/` 深引用改成包公开的入口，再分段升；每段在真 Claude Code 上手测取消、steer、后台任务、fork。升完删掉 `overrides` 里它那一条。

  出处：12-19 依赖升级；变更日志 https://github.com/agentclientprotocol/claude-agent-acp/blob/main/CHANGELOG.md
- [ ] **satori 适配器链上的 file-type 中危**（P2）：`npm audit --omit=dev` 剩 19 个中危，全是 `@cordisjs/plugin-http` 0.6 带的 file-type 16（GHSA-5v7r-6r5c-r473，ASF 解析死循环），经 `@satorijs/core` 传到各适配器和 koishi。没修的原因：
  - 修复版要 `@cordisjs/plugin-http` 1.x，它要求 cordis 4（还是 rc）；已发布的 `@satorijs/core` 最新 4.6.1，仍要求 cordis 3 和 plugin-http ^0.6.3。
  - `npm audit fix --force` 给的是把各适配器降级，不可取。
  - `@satorijs/core` 钉在 4.6.0（Slack 依赖它的内部行为），而 adapter-qq 4.14、adapter-discord 4.6.3 已要求 ^4.6.1，这些小版本也就没跟。

  方向：等 satori 出基于 cordis 4 的版本；动 core 之前先手测 Slack 按钮和斜杠命令（见 `package.json` 的 `comments.pinnedDeps`）。出处：12-19 依赖升级

## 文档与体验

- [x] **AGENTS.md 对齐代码**（P2），要改的地方：
  - Node 版本改成 ≥22（`package.json:98`）。
  - 测试数改成约 6,700 个用例、417 个文件。
  - `handleReverse` 和 `COORDINATION_WRITE_ACTIONS` 现在在 `daemon/daemon-reverse.ts`。
  - harness 一共 7 个。
  - 写准 platform 引用 core 的范围，补上 `core/proxy.ts` 读 env 这个例外。
  - Shipping 一节：容器名，过期的 3.0.0 段落，以及 build.yml 也跑全量测试这件事。

  12-19 核：一处都还没改。`:24` 仍写 Node ≥ 20；`:220` 仍是 ~5540/~242，3.95.0 的 CI 实际是 6,868 个用例、425 个文件；`:150`、`:530` 仍说这两样在 `daemon/daemon.ts`。

  出处：2026-12-12 项目盘点
- [x] **AGENTS.md 瘦身**（P2，需你定）：AGENTS.md 现在 59.6 KB（11-12 时 37.9 KB；12-19 是 60.6 KB），每个编码 agent 都会读进上下文。要定的是：要不要把安全不变量的细节和 Shipping 挪到按需读的文档，AGENTS.md 只留硬规则和索引。出处：2026-12-12 项目盘点
  - 完成（12-23）：AGENTS.md 压到 20 KB 以内，细节搬进 `docs/security-invariants.md`、`docs/releasing.md`、`docs/legacy-name.md` 和各模块 README，由 `src/docs.test.ts` 守住；上一条的过期句子同时改正。
- [ ] **公开 README 去掉私人项目名和仓库外路径**（P2）：
  - `src/api-agent/README.md:29`、`:218` 有私人项目名，优先处理。
  - 指向仓库外 `project-scripts/`、`project-reports/` 的引用改成中性描述，位置在 `src/ipc/README.md:98`、`src/api-agent/README.md:54,210`、`src/platform/webui/README.md`、`src/daemon/README.md`。

  出处：2026-12-12 项目盘点
- [x] **SKILL.md 速查补 `--wake`**（P2）：`fleetherd help schedule`（`src/ipc/commands.ts:142`）和原生 `schedule` 工具的参数都写了 `--wake`，但 `skill/SKILL.md`、`skill-super/SKILL.md` 的速查没提。补一行：等 CI 或长命令时用 `schedule add --bash … --wake`。出处：2026-12-12 项目盘点
  - 完成：a1b84522（3.95.0）换了一种补法。`skill/SKILL.md` 的描述和 topic 表加上了 `schedule background`：命令放后台跑，跑完把你叫醒。原来要补的那一行就是这个用途，不再单独写 `--wake`。
- [ ] **活动栏选中竖线不可见**（P2）：`src/platform/webui/client/styles/workbench.css:100` 的 `overflow:hidden` 把 `:120-130` 里偏移 -4px 的 `::before` 裁掉了，选中态只能靠文字或图标变亮。出处：2026-12-12 项目盘点

## 仓库卫生

- [ ] **清理已合并的远端分支**（P2，需你定）：`acp-pump-clock`、`harness-profile`、`mobile-input-scrollbar`、`remote-close-reason`、`subagent-resume-merge`、`webui-bundle-budget`、`webui-light-push` 都已经合进 main（领先 0 个提交），最后一次提交都在 11-28。12-19：7 个分支都还在。出处：2026-12-12 项目盘点
