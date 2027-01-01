# Running in a container

English | [简体中文](zh-CN/docker.md)

`ghcr.io/noir017/fleetherd` is the gateway alone: Node, the ssh client and fleetherd, with no
agent. Every agent runs on a [remote host](remote-hosts.md), so the container only needs to reach
those hosts over ssh and the chat platforms over HTTPS. Each release publishes `X.Y.Z` and moves
`latest`, for amd64 and arm64.

```yaml
# docker-compose.yml
services:
  fleetherd:
    image: ghcr.io/noir017/fleetherd:latest
    container_name: fleetherd
    restart: unless-stopped
    stop_grace_period: 32m           # room to finish what cannot be handed over (see Updating)
    environment:
      - TZ=Asia/Shanghai
    ports:
      - "127.0.0.1:8787:8787"        # the web UI, if you use it
    volumes:
      - ./config:/home/fleetherd/.config/fleetherd
```

```yaml
# config/config.yaml
version: 1
platforms:
  web:
    type: webui
    token: ${WEB_TOKEN}              # from config/.env
    host: 0.0.0.0                    # a published port arrives on the container's own interface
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

Then set up the key and the host as in [Remote hosts](remote-hosts.md#setting-up-a-host). The
key and `known_hosts` go in `config/ssh/` here, which is `~/.config/fleetherd/ssh/` in the
container. Generate the key inside the container so the files have the right owner:

```bash
docker compose run --rm fleetherd sh -c \
  'mkdir -p -m 700 ~/.config/fleetherd/ssh && ssh-keygen -t ed25519 -N "" -f ~/.config/fleetherd/ssh/id_ed25519 -C fleetherd'
docker compose run --rm fleetherd fleetherd doctor
docker compose up -d
```

## What to know

- **The account is uid 1001.** The mounted `config/` must belong to it. Build the image with
  `--build-arg UID=… --build-arg GID=…` (from `docker/Dockerfile`) to use another.
- **No agent runs inside.** The image leaves out the Claude Code binary that `harness: claude`
  would use locally (about 220 MB), so an agent without `host:` fails to start with "native binary
  not found".
- **The log is `docker logs fleetherd`** (`-t` adds timestamps). The gateway also writes a copy to
  `config/logs/daemon.log`, rotated at 10 MB with five files kept, so a container recreated by an
  update does not take the account of what happened around the restart with it. `docker logs` is
  still the live view; the file is the one that outlives the container. In both, the values
  `config.yaml` takes from the environment and from `.env` are printed as `***`, and so are
  credentials in a URL.
- **Restarting the container leaves the agents on the hosts running.** An update is a restart.
  Their turns carry on under the new gateway, and what was sent and not yet delivered goes with
  them, as described under [Updating](#updating). See
  [When the gateway restarts](remote-hosts.md#when-the-gateway-restarts).
- **The terminal pane** in the [web UI](web-ui.md#terminal) proxies to a ttyd over a unix socket.
  With ttyd on a host, mount a directory both containers share and point `terminal.socket` at the
  socket in it. The ttyd must run as the same uid as the gateway. `terminal.endCommand` runs in this
  container, so it reaches the host's tmux over ssh with the gateway's key:

  ```yaml
  terminal:
    enabled: true
    socket: /run/webui-term/webui-term.sock
    endCommand: [ssh, -F, none, -o, BatchMode=yes, -i, /home/fleetherd/.config/fleetherd/ssh/id_ed25519,
                 -o, UserKnownHostsFile=/home/fleetherd/.config/fleetherd/ssh/known_hosts,
                 -o, StrictHostKeyChecking=yes, -o, HostKeyAlgorithms=-*-cert-v01@openssh.com, me@devbox,
                 tmux, -L, web, kill-session, -t, "web-{topic}"]
  ```

## Updating

```bash
docker compose pull && docker compose up -d
```

Stopping the container sends the gateway SIGTERM, and it restarts at once. A turn of an agent on a
host carries on under the restarted gateway, and so does an agent only waiting for a background
task — a sub-agent, a timer. What a conversation was sent and no agent has yet goes along too:
messages queued behind a turn, a turn whose agent was still starting, a scheduled prompt waiting
its turn, a permission card the agent waits on
([When the gateway restarts](remote-hosts.md#when-the-gateway-restarts)). Only what cannot carry on
is waited for, for at most 30 minutes, before the gateway stops: a turn of an agent on the gateway's
own machine, a scheduled bash command running there (one on a host goes on, and the next gateway
reports it), and an agent still putting a report on a background task on screen after its turn
ended. Meanwhile:

- each conversation with a turn running is told that the restart is waiting for it;
- a message that would start a new turn is not sent to the agent, and gets a reply saying to send
  it again once the gateway is back;
- messages to a conversation that is already working, `/stop`, and answers to questions work as
  usual;
- scheduled tasks do not start. A run that falls due while the gateway waits is run when it starts
  again.

Docker gives a container 10 seconds to stop, unless the compose file sets `stop_grace_period`, as
the example above does. A second SIGTERM, or SIGINT (`docker stop --signal SIGINT fleetherd`),
stops the gateway at once.

Or install `docker/fleetherd-host` as the host's `fleetherd` command
(`sudo install -m 755 docker/fleetherd-host /usr/local/bin/fleetherd`), which handles this for you:

```bash
fleetherd update        # pull; if the image changed, recreate, wait for the hosts, prune the old image
fleetherd update --dry-run
fleetherd status        # version, the turns and scheduled runs in progress, and what a restart waits for
fleetherd logs          # docker logs -t --tail 200
fleetherd doctor        # anything else runs the fleetherd CLI inside the container
```

`update` and `restart` run the switch detached from the terminal and write it to `update.log` in
the compose directory, so it finishes even if the command's own session ends. They follow the log
until the gateway is back — the restart hands over the turn of an agent that ran them, so it sees
the update through — unless the gateway says it is waiting for something it cannot hand over: then
they say what, and return at once, since what it waits for may be the caller itself. Before
switching images, `update` records the previous image ID in `update.log`; if the new gateway fails
to come up (`compose up` fails, the container exits, or it never reports running), `update`
automatically rolls back to the previous image without pruning it, records the failed container's
tail in `update.log`, and exits non-zero (stopping after one attempt if the previous image also
fails). When the new gateway is up and only a host failed to connect, it keeps the new image and
reports the host as usual. `update` also starts a container that is not running even when the image
has not changed. `--force` stops the gateway at once, cutting off what is in progress — including an
`update` or `restart` already waiting in the background. The compose file is read from
`~/apps/fleetherd` (`FLEETHERD_APP_DIR` changes it).
