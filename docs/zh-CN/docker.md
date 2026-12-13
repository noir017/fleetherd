# 在容器里运行

[English](../docker.md) | 简体中文

`ghcr.io/noir017/fleetherd` 只有网关本身：Node、ssh 客户端和 fleetherd，不带任何智能体。所有智能体都跑在
[远程主机](remote-hosts.md)上，所以这个容器只需要能经 ssh 连到那些主机、经 HTTPS 连到聊天平台。每次发版都会
发布 `X.Y.Z` 并更新 `latest`，提供 amd64 和 arm64 两种架构。

```yaml
# docker-compose.yml
services:
  fleetherd:
    image: ghcr.io/noir017/fleetherd:latest
    container_name: fleetherd
    restart: unless-stopped
    stop_grace_period: 32m           # 留时间让正在跑的轮次跑完（见「更新」）
    environment:
      - TZ=Asia/Shanghai
    ports:
      - "127.0.0.1:8787:8787"        # 用网页端时才需要
    volumes:
      - ./config:/home/fleetherd/.config/fleetherd
```

```yaml
# config/config.yaml
version: 1
platforms:
  web:
    type: webui
    token: ${WEB_TOKEN}              # 取自 config/.env
    host: 0.0.0.0                    # 发布的端口转到容器自己的网卡上，不是回环地址
hosts:
  devbox:
    ssh: me@192.0.2.5:22
agents:
  - id: cc
    harness: claude
    host: devbox
routing:
  default: cc
access:
  allowFrom: ["web:owner"]
```

然后按[远程主机](remote-hosts.md#配置一台主机)里的步骤配好密钥和主机。密钥和 `known_hosts` 放在这里的
`config/ssh/`，也就是容器里的 `~/.config/fleetherd/ssh/`。在容器里生成密钥，文件的属主才对：

```bash
docker compose run --rm fleetherd sh -c \
  'mkdir -p -m 700 ~/.config/fleetherd/ssh && ssh-keygen -t ed25519 -N "" -f ~/.config/fleetherd/ssh/id_ed25519 -C fleetherd'
docker compose run --rm fleetherd fleetherd doctor
docker compose up -d
```

## 需要知道的

- **运行账号是 uid 1001。** 挂进去的 `config/` 必须属于它。想换成别的 uid，用 `docker/Dockerfile` 加
  `--build-arg UID=… --build-arg GID=…` 自己构建。
- **容器里不跑智能体。** 镜像去掉了 `harness: claude` 在本机运行时要用的 Claude Code 二进制（约 220 MB），
  所以没写 `host:` 的智能体会启动失败，报 "native binary not found"。
- **日志用 `docker logs fleetherd` 看**（加 `-t` 显示时间）。网关另外在 `config/logs/daemon.log`
  写一份，单文件 10 MB、保留 5 个，容器因更新重建后重启前后的记录还在。`docker logs` 仍是实时视图，
  文件是活过容器的那份。
- **重启容器不会停掉各主机上的智能体。** 更新就是一次重启。网关会先让正在跑的轮次跑完，见[更新](#更新)，
  轮次之间的智能体由新网关接着管。见[网关重启时](remote-hosts.md#网关重启时)。
- **[网页端](web-ui.md#终端)的终端面板**通过 unix socket 代理到一个 ttyd。ttyd 在某台主机上时，挂一个两个容器
  共用的目录，把 `terminal.socket` 指向其中的 socket。ttyd 必须和网关用同一个 uid 运行。
  `terminal.endCommand` 在这个容器里执行，所以要用网关的密钥经 ssh 去关主机上的 tmux：

  ```yaml
  terminal:
    enabled: true
    socket: /run/webui-term/webui-term.sock
    endCommand: [ssh, -F, none, -o, BatchMode=yes, -i, /home/fleetherd/.config/fleetherd/ssh/id_ed25519,
                 -o, UserKnownHostsFile=/home/fleetherd/.config/fleetherd/ssh/known_hosts,
                 -o, StrictHostKeyChecking=yes, -o, HostKeyAlgorithms=-*-cert-v01@openssh.com, me@devbox,
                 tmux, -L, web, kill-session, -t, "web-{topic}"]
  ```

## 更新

```bash
docker compose pull && docker compose up -d
```

停止容器时，网关收到的是 SIGTERM。主机上的智能体正在跑的轮次不用等：它在重启后的网关下接着跑；只是在等后台任务（子代理、计时器）的智能体也一样（见[网关重启时](remote-hosts.md#网关重启时)）。接不下去的才要等，最多等 30 分钟再停：在等人回答、或者后面排着人发的消息的轮次，网关本机智能体的轮次，定时 bash 命令，以及轮次结束后还在把后台任务的汇报显示出来的智能体。等待期间：

- 每个有轮次在跑的会话会收到一句提示，说明重启在等它；
- 会开启新轮次的消息不交给智能体，网关回一句「等它回来后再发一次」；
- 发给正在工作的会话的消息、`/stop`、对问题的回答都照常处理；
- 定时任务不再启动。等待期间到点的那次，会在网关重新启动后补跑。

Docker 默认只给容器 10 秒时间停止，除非 compose 文件像上面的例子一样设了 `stop_grace_period`。再发一次
SIGTERM，或者发 SIGINT（`docker stop --signal SIGINT fleetherd`），网关会立刻停止。

也可以把 `docker/fleetherd-host` 装成宿主机上的 `fleetherd` 命令
（`sudo install -m 755 docker/fleetherd-host /usr/local/bin/fleetherd`），它会替你处理这些：

```bash
fleetherd update        # 拉镜像；镜像变了就重建容器、等各主机连回来、清掉旧镜像
fleetherd update --dry-run
fleetherd status        # 版本、正在跑的轮次和定时任务，以及有没有重启在等它们
fleetherd logs          # docker logs -t --tail 200
fleetherd doctor        # 其余参数都交给容器里的 fleetherd CLI
```

`update` 和 `restart` 的切换过程脱离当前终端运行，写进 compose 目录下的 `update.log`，所以命令所在的会话断了也能做完——
智能体更新自己所在的网关时就是这样：重启要等它这一轮结束。有东西正在跑时，它们会列出来、让网关先跑完，然后命令立刻返回，
这样即使是让智能体去更新网关，它这一轮也能先结束；否则跟着日志一直等到网关回来。镜像没变但容器没在运行时，`update`
也会把它启动。`--force` 会立刻停掉网关，切断正在跑的东西——即便已有一次 `update` 或 `restart` 正在后台等待，也会直接打断它并立即切换。compose 文件默认读 `~/apps/fleetherd` 里的（`FLEETHERD_APP_DIR` 可以改）。
