# 远程主机

[English](../remote-hosts.md) | 简体中文

智能体可以跑在另一台机器上。网关通过 ssh 连到那台机器，自己在上面装好一个小服务，再经由它驱动智能体。
在聊天里看起来和本机的智能体一样：回复流式输出，文件可以双向收发，`/cd`、`/skills` 和页脚都照常可用。
两台机器之间断网时，智能体会继续干活；它的输出先留在那台主机上，连接恢复后再送达。

```yaml
hosts:
  devbox:
    ssh: me@192.0.2.5:22           # user@host[:port]
agents:
  - id: cc-dev
    harness: claude
    host: devbox                  # 跑在 devbox 上
    cwd: ~/work                   # devbox 上的路径
  - id: cc
    harness: claude               # 跑在本机，和以前一样
```

## 配置一台主机

1. **给网关一把密钥。** 默认用 `~/.config/fleetherd/ssh/id_ed25519`（用 `identityFile` 改）：

   ```bash
   mkdir -p ~/.config/fleetherd/ssh && chmod 700 ~/.config/fleetherd/ssh
   ssh-keygen -t ed25519 -N '' -f ~/.config/fleetherd/ssh/id_ed25519 -C fleetherd
   ```

2. **在主机上放行它**，写进 `~/.ssh/authorized_keys`，并限定网关的地址：

   ```
   restrict,from="203.0.113.7" ssh-ed25519 AAAA… fleetherd
   ```

   `restrict` 会关掉端口转发、agent 转发和终端。网关一样都用不上：所有东西都走它执行的那一条命令。

3. **信任主机的密钥**，写进 `~/.config/fleetherd/ssh/known_hosts`（用 `knownHostsFile` 改）。
   网关严格校验，从不自己记住新密钥。加之前先和主机上的指纹核对一下
   （`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`）：

   ```bash
   ssh-keyscan -p 22 192.0.2.5 >> ~/.config/fleetherd/ssh/known_hosts   # 其他端口写成 [192.0.2.5]:2222
   ```

   校验的是主机的普通密钥。主机证书（比如 Teleport 节点的）不会被使用，所以写 `@cert-authority` 行没有用。

4. **在主机上安装并登录智能体**，和你在那台机器的终端里使用它时一样：`claude` 要
   `npm i -g @agentclientprotocol/claude-agent-acp`（网关自带的那份只给网关本机用），`codex` 要
   `npm i -g @agentclientprotocol/codex-acp`，`opencode` 和 `agy` 要装 OpenCode 或 Antigravity 的 CLI。

   claude-agent-acp 0.101.0 起，新会话默认进 Claude Code 的 Auto 模式，命令可能不问任何人就被拒绝。想保持全权限，
   就在智能体定义里写 `permissions: auto`；这一条和其他变了的默认行为见 [Claude Code](agents.md#claude-codeclaude)。

5. **检查：** `fleetherd doctor` 会连上每台主机，并在那边查找各智能体的命令。

主机必须是 x86-64 或 arm64 的 Linux，并且有 POSIX `sh`。其他什么都不用装。

### 在聊天里加：`fleetherd pod-add`

上面第 1–3 步智能体可以自己做（`fleetherd help pods`）：

1. `fleetherd pods` 会打印 `gatewayKey`，也就是新主机 authorized_keys 里要加的那一行（网关第一次用时会自己生成密钥）。
   它带 `restrict`，`from=` 限定为私网地址段。
2. 在那台主机上把这一行追加到 `~/.ssh/authorized_keys`，并在主机上读出它的主机公钥——比如
   `/etc/ssh/ssh_host_ed25519_key.pub`——而不是用 `ssh-keyscan` 去扫：以后每次连接都要拿它来核对。
3. `fleetherd pod-add devbox me@192.0.2.5:22 --host-key "ssh-ed25519 AAAA…"` 会往 config.yaml 里加
   `hosts.devbox`（保留注释），把公钥钉进网关的 known_hosts，然后 reload，并回复在那台主机上找到了哪些智能体。

`fleetherd pod-remove devbox` 把一台主机连同它的智能体一起移除。config.yaml 里还用到它时会被拒绝——那里写了跑在它上面的
智能体，或者 routing 指向它的某个智能体。

## 主机自己声明的智能体：`~/.fleetherd/pod.yaml`

主机可以自己说明它有哪些智能体，不必在 config.yaml 里一个个列出来。这样 config.yaml 只需要写 `hosts:`：

```yaml
# ~/.fleetherd/pod.yaml，放在主机上
agents:
  - id: oc
    harness: opencode
    model: opencode/deepseek-v4.1-flash-free
    cwd: ~/workspace
  - id: cbc
    harness: custom
    command: codebuddy
    args: [--acp]
```

- 每个智能体的名字是 `<id>@<主机>`：`devbox` 上的 `oc` 就是 `oc@devbox`，routing、`/agent` 和
  `fleetherd task-new` 都用这个名字。主机不能占用 config.yaml 或别的主机已经在用的 id。
- 字段和 config.yaml 里智能体的字段一样，只是没有 `host`。值按原样使用：不接受 `${VAR}`，因为它会从网关的
  环境变量里取值，而那里放着网关的各种 token。智能体要用的变量请放在主机的登录环境里。
- **没有这个文件时：** 网关会在主机的登录 PATH 上查找 `claude-agent-acp`、`codex-acp`、`opencode`、`agy`
  和 `codebuddy`，把找到的分别以 `cc`、`cx`、`oc`、`ag`、`cbc` 提供出来，用默认设置。文件为空表示这台主机
  没有智能体。config.yaml 里已经放了智能体的主机，除非有这个文件，否则不会去查找——查找会把它们每个再提供一遍。
- **什么时候读：** 网关启动时，以及每次 `/reload`（或 `fleetherd reload`）时。改完文件再 reload 即可。读到的内容
  会存在配置目录的 `pods.json` 里，所以连不上的主机会保留它原有的智能体；文件写错的主机也一样保留，
  reload 的回复里会说明哪里写错了。
- **它的模型可以在网关这边设。** `/setting model.oc@devbox <名字>`（或者 Web UI 设置页里它那一行）会写进
  网关 config.yaml 的 `podModels`，优先于 pod.yaml 里的 `model:`；在那里清掉就回到 pod 自己的值。完整的优先级
  从高到低：会话里的 `/model` → 网关的 `podModels` → pod.yaml 的 `model:` → harness 默认。设置页会写明某个
  智能体当前的值来自哪里。pod 智能体的其他字段都不能从网关改，pod 也写不了 `podModels`：pod.yaml 里没有这个字段。

  ```yaml
  # config.yaml，在网关上 —— 由 /setting 写入，也可以手改
  podModels:
    oc@devbox: opencode/glm-5
  ```

### 主机之间互相 ssh：`peer:`

主机之间可以互相 ssh，不用有人去配两两之间的密钥。pod.yaml 里有 `peer:` 的主机会加入互通；`/reload` 之后，
在其中任意一台上：

```bash
ssh devbox.pod            # 交互终端；scp、rsync、git 和 -L/-R 都和普通 ssh 主机一样能用
```

```yaml
# ~/.fleetherd/pod.yaml
peer:                     # 加入互通
  ssh: me@192.0.2.5:2222   # 可选：别的主机怎么连这台，和网关连它的方式不同时才写
```

连接是主机之间直连的普通 OpenSSH，网关一字节都不经手。它只负责配置：互通里的每台主机有一把自己的密钥
（在主机上生成，`~/.fleetherd/ssh/id_ed25519`），网关在旁边写好其他主机的公钥（`authorized_keys`，只能从私网地址段登录）、
它们以 `<主机>.pod` 命名的主机公钥（`known_hosts`，取自网关自己的 known_hosts——网关本来就拿它核对这些主机），
以及每台一个 `Host <主机>.pod` 块（`config`）。网关每次启动和 `/reload` 都会重写。

主机要用上这些文件，它的 sshd 得读第二个 `authorized_keys`，ssh 得读这份 `config`——两行配置，uniagent 镜像里已经有了：

```
# sshd_config
AuthorizedKeysFile .ssh/authorized_keys .fleetherd/ssh/authorized_keys
AllowTcpForwarding yes        # 为了 -L/-R；带 restrict 的钥匙照样没有转发
# ssh_config（比如 /etc/ssh/ssh_config.d/20-fleetherd-pods.conf）
Include /home/<用户>/.fleetherd/ssh/config
```

互通里的每台主机都能登录其他每一台：加不加入由主机自己决定（`peer:` 写在它自己的文件里，不在网关的配置里），
谁拿下其中一台，就等于拿下了全部。去掉 `peer:` 再 reload，这台主机上的那几个文件会被清空，其他主机也不再信任它。

### 给智能体改名

会话和定时任务是按 id 记住自己属于哪个智能体的。只在 config.yaml 里改 id，这个智能体的所有话题都会回到默认智能体，
并且开一个新会话。要改名，就在配置目录里放一个 `agent-renames.json`，写上新旧名字的对应关系，然后重启网关：

```json
{ "oc2": "oc@devbox", "cc": "cc@devbox" }
```

启动时，config.yaml（`agents`、`routing`）、每个会话和定时任务里的 id 会一起改掉；改之前先把这三个文件复制成
`*.bak-renames-<时间>`，对应表随后改名为 `agent-renames.json.applied-<时间>`。要把一个智能体从 config.yaml
挪到主机的 `pod.yaml` 里：先用这个办法把它改名为 `<id>@<主机>`，在主机上写好文件，再删掉 config.yaml 里那一项并
`/reload`。

## 各件事在哪里发生

| | 对配了 `host:` 的智能体 |
|---|---|
| 智能体进程 | 在主机上，在它的 `cwd` 里（默认是那边的 `~/.fleetherd/agents/<id>`） |
| 它的环境变量 | 主机账号的**登录**环境（`bash -il` 会设置的内容，包括 `.bashrc`），再叠加智能体的 `env`。网关自己的环境变量一个都不传过去。 |
| `hooks.preLaunch` | 在主机上 |
| 你发给它的文件 | 复制到主机的 `~/.fleetherd/attachments/`，告诉它的也是这个路径 |
| 它发给你的文件（`send_file`、`fleetherd send-file`） | 从主机取回 |
| 它取的网页文件（`fleetherd fetch-file`） | 写到主机的 `~/.fleetherd/attachments/`，或它在那边给的 `-o` 路径 |
| 它执行的 `fleetherd …` 命令 | 在主机的 `PATH` 上，再转回网关 |
| 它添加的 `--bash` 定时任务 | 在主机上执行，[不会在网关自己的机器上](scheduled-tasks.md) |
| `/cd`、`/skills` | 列出主机上的目录和 skill |
| `fleetherd` skill | 放进主机上对应 harness 的 skill 目录 |

`fleetherd` 在登录 shell 里也能用。智能体执行 shell 命令常用 `bash -lc`（codex 就是），而登录 shell 会按
`/etc/profile` 重建 `PATH`——所以那里的 `fleetherd` 是机器上装的那个，不是小服务放的那份。那份会把命令交给小服务，
而不是去找一个这台机器上根本不存在的网关配置。交出去的只有反向命令和 `mcp`：`help`、`--version` 由主机上这份
直接回答，`start`、`setup`、`doctor` 在主机上会被直接拒绝。

## 断网时

- 智能体在主机上继续干活。它的输出留在主机上（每个网关最多 64 MiB，远超一轮长对话），连接恢复后按顺序送达。
  断网期间你发的消息和 `/stop` 也一样，恢复后送达。
- 断线大约 30 秒内会被发现，然后反复重连，间隔从 1 秒逐步拉长到 30 秒。断线超过 10 秒，对话里会说一声，
  恢复后再说一声。这段沉默不会让这一轮失败。
- 主机 24 小时收不到某个网关的消息，就会停掉这个网关的智能体。

## 网关重启时

更新或重启网关不会停掉主机上的智能体，也不会打断它们正在跑的轮次。要停的网关把主机上的智能体都留着继续跑，
接着起来的网关直接接手：还是同一个进程，它的后台任务和它起的工具照常运行，中间说的话一句不丢，会话也不用重新加载。
正在跑的轮次也接着跑：已经输出的回复留在原处，下面有一行说明网关正在重启，新网关起来后剩下的部分在下面另起一条接着输出，
页脚、停止按钮这些都照常。轮次之间重启的话，对话里的人感觉不到。

- 只对主机上的智能体有效。跑在网关本机的智能体随网关一起结束，下一条消息照旧恢复它的会话。
- 发给对话、但还没到智能体手里的东西也一起带过去：排在轮次后面的消息、智能体还在启动（或主机连不上）的轮次、
  排队等着的定时提示词和子代理汇报、`/stop` 留下的消息。新网关把它们送到原本该去的地方——排在接着跑的那一轮后面；
  网关停止过程中进来的消息也这样保留。智能体正在等的权限或提问卡片，由新网关重新弹出，只有在那里给的回答会到智能体手里。
  `fleetherd` 命令在等的卡片（`ask`、`sessions send` 的确认）则会关掉：命令报错结束，说明网关正在停止、还没有人回答，
  智能体可以重新运行它。
  正在进行的 `/btw` 旁问会结束，并给出说明。
- 派过[子代理](sub-agents.md)的智能体照样收到它们的汇报：轮次被重启接着跑的子代理，那一轮结束时照常汇报；
  一起派出的一批照样攒齐了一起汇报；还没发出去的汇报（在等智能体自己这一轮跑完，或等它的用量限制解除）由新网关发出。
- 跑在主机上的[定时 bash 命令](scheduled-tasks.md)（包括 `schedule background`）也接着跑：主机继续给它计时、保存输出，
  新网关贴出它的退出码和输出，并唤醒等着它的智能体，就像没重启过一样。如果新网关 15 分钟内没回来，或者这次发版替换了
  那台主机上的小服务（见下文），命令会随之停掉；新网关会把这次运行记为中断，并照样唤醒等着它的智能体（按它的 `--wake-on`），
  不会让这次运行无声无息地消失。
- 所以用 SIGTERM 停止网关时（停容器就是这样，见[更新](docker.md#更新)），这些都不用等，网关立即重启，`update --force` 也不会截断它们。
  仍然要等的只有离开这个进程就接不下去的：网关本机上的智能体和定时 bash 命令，以及正在上屏的回复（一两秒）。
  `update --force` 不等这些，会把它们截断。
- `connect` 智能体的轮次不交接，留在它的服务那边，服务会保留它；新网关起来后自己重连上去，把剩下的显示出来
  （服务要声明 `_meta.fleetherd.promptId`，见[智能体](agents.md)）。如果话题在轮次运行期间已经被删掉，
  新网关启动时会直接清掉残留状态，不再重连。如果同一轮在连续 3 次重启重连中都没有任何新文本或工具调用进展，
  下一次重启会停止重连并按失败结束（同时通知订阅方）；只要有新进展，计数就会清零。
- 接手的必须是同一个网关：同一个配置目录，主机条目（`ssh`、密钥、known_hosts）没改。定义在此期间改过的智能体会先把
  手上的事做完——这一轮、它的子代理、它的后台任务——之后的下一条消息才按新定义启动；空闲的，或者 harness、主机、中继变了的，
  立刻停掉。
- 改了主机上小服务（见下文）的版本会替换掉它，这会停掉它的智能体；下一条消息恢复会话，和以前每次重启一样。
- 主机等网关 15 分钟，过时就停掉它留下的东西。网关如果没来得及停就挂了（崩溃、`kill -9`），就没留下可接手的东西：
  它再次启动时会立刻停掉那些智能体。

两个网关进程之间交接的内容写在配置目录的 `handover.json` 里，只有属主可读，读它的进程读完即删。里面有每个智能体的
token（它的反向命令凭这个被接受）、带过去的消息，以及还欠派子代理的智能体哪些汇报。

## 主机离线时

网关每分钟对每台主机的 ssh 端口开一次 TCP 连接来检查，不登录；连续两次连不上（间隔 5 秒）就算离线，
最常见的是笔记本睡眠了。离线期间：

- Web UI 会标出来：这台机器上每个话题下面那行的机器名、新话题里它那组智能体的标题（卡片变暗，但仍然可以选），
  以及打开它上面的话题时输入框上方的一行提示，都写着从几点开始离线。
- 各平台的 `/agent` 菜单在它的名字后面标 `offline`。
- 要用到它的定时任务最多等 10 分钟，等不到就记为失败（见[定时任务](scheduled-tasks.md#主机离线时)）。你发给它上面智能体的
  消息则一直等到机器回来。

主机能连上之后，下一次检查时标记就会消失。只有放在这台机器上（看 `group`，没有就看 `host`）的智能体所在的主机全部离线，
这台机器才会被标出来。

## 版本

网关在主机上安装自己的小服务，放在 `~/.fleetherd/remote/<版本>/`，这个版本就是构建本身的哈希：大多数版本不改小服务，
它和它跑着的智能体都原样保留。改了小服务的版本连上时会停掉上一个，等没有网关再用它，它的目录也会被删除。
小服务大约 4 MiB；网关自带两种架构的构建，不会从别处下载任何东西。

机器自己 `PATH` 上的那个 `fleetherd`（比如 uniagent 镜像里装的）和网关放到主机上的小服务是两份安装。登录 shell
里的转发要求两边都升到包含这次改动的版本：只升镜像时，旧小服务说不出自己的 shim 在哪，CLI 会报小服务太旧；只升
网关时，旧 CLI 仍然报 "config not found"。两边都要升。

## 选择智能体：`/agent`

`/cc`、`/oc` 这些智能体命令按 harness 命名，所以两台机器上各有一个 Claude Code 时，它们只能选到第一个。
`/agent` 能按 id 选到任何一个：先列出机器，再列出你选中的那台机器上的智能体。`/agent cc-dev` 可以直接选。
和 `/cc` 一样，已经有会话的话题会留在原来的智能体上；还没开始的话题选完智能体后会接着弹出目录菜单，
和直接发 `/cc` 一样。网页端里，新话题会按机器列出所有智能体，点一下就能选——见[网页端](web-ui.md)。

智能体按 `group:` 分组；没设的按所在主机分组，本机的归到「this machine」：

```yaml
agents:
  - { id: cc-dev, harness: claude, host: devbox, group: 构建机 }
```

网页界面的侧边栏也用这个名字，写在每个话题下面的目录前。

## 限制

- 如果主机上的 systemd-logind 会在用户登出时结束其进程（`KillUserProcesses=yes`），最后一个 ssh 连接关闭时
  小服务也会被结束。在那台机器上执行 `loginctl enable-linger <用户>`。
- 主机 shell 配置里设置的 `CLAUDE_CONFIG_DIR` 网关看不到。用到的话请写在智能体的 `env` 里，否则这个智能体的页脚没有缓存倒计时。

## 安全

`~/.config/fleetherd/ssh/` 里的密钥能在它被授权的每台主机上打开 shell。这和那台主机上的智能体能替
`access.allowFrom` 里任何人做的事是一回事，所以按你本来就必须做的那样保护好网关即可。小服务不开任何网络端口：
它只走 ssh，以及 `~/.fleetherd/remote/run/` 下一个仅属主可访问的 socket。唯一的例外是配了
[`contextBudget`](agents.md#antigravityagy) 或 [`gatewayModels`](agents.md#经模型网关) 的 agy 智能体的中继：127.0.0.1 上的一个监听端口，把这个智能体的
API 调用转发到它本来就要去的地方。它只为 [`connect`](agents.md#已经在运行的智能体connect) 智能体向外拨号，拨的是该智能体定义里写的
地址——来自那台主机自己的 `pod.yaml`，或网关的配置。
