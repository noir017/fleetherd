# Security invariants, in full

The reasons, measurements and edge cases behind the eleven rules in
[AGENTS.md](../AGENTS.md#security-invariants), which holds what must not be done. The numbers are the
same, are cited all over the source, and do not change. Read one section, not the page:

```bash
sed -n '/^## 9\./,/^## 10\./p' docs/security-invariants.md
```

Do not weaken one of these without saying so explicitly to the operator, and in the PR when there is
one. `src/docs.test.ts` holds the numbers together: the item in AGENTS.md, the section here, and the
comment beside each guard. Paths are relative to `src/`, except `docs/` and `remote/*.go`.

**General principle (interface boundaries vs. intent).** Agents run with a shell as the same OS user,
so gateway command restrictions on the user's own agents guard against mistakes and misconfiguration
rather than adversarial intent. Before adding a new limit on an own agent, ask whether the agent can
already do the same thing another way (e.g., via shell or editing files): keep hard boundaries for
untrusted callers, credential/secret handling, private-agent isolation, and preventing accidental
self-approval or irreversible mistakes — not friction that blocks an operator who turned confirmation off.

## 1. Permission requests

**Agents run with full tool access by default.** With no `permissions` level (the default), `auto`
or `full`, the daemon approves every ACP `session/request_permission`, and the only access gate is
`access.allowFrom`; an empty allowlist means anyone who can message the bot can run commands on the
operator's machine. `loadConfig` and `doctor` warn loudly about this; keep the warning. An agent at
a level that asks — `plan`, `ask`, `edits` (`core/permission-levels.ts`) — puts each request to the
user instead, scheduled runs included (an agent can schedule its own prompts), and a request that
cannot be put to anyone — or that nobody answers, that the agent took back (`$/cancel_request`), or
whose agent went away — is declined, never approved (`daemon/agent-acp.ts` answerPermission). Keep that direction: a failure to ask must never turn into
a yes.

**Guarded offline proxy and chat decisions (`PermissionHub` + `HumanPresenceTracker`).** Only the
bundled `super-agent` plugin may call `topics.presence`, `topics.permissions`, or
`topics.permission-decide`; all other plugins fail closed (`plugin_forbidden`). Offline proxy
approval is off by default (`proxy.enabled: false`), activates only after verified real-human idle
time reaches `offline_threshold_minutes` (page heartbeats, `visibilitychange`, periodic refreshes,
and bot/agent/plugin traffic never count as online; post-restart unknown presence fails closed to
human approval; IM activity requires passing `access.allowFrom`), and never extends a request's
original deadline (default 1 h) when queued. `chat_user` decisions are allowed only during a
gateway-verified human-prompted turn (`registry.askedByPerson(topicId) === true`) on a
non-background topic — scheduled runs, plugin/agent-triggered turns, idle topics, and missing
wiring all fail closed (`not_human_turn`), and duty/work topics cannot spoof `chat_user`. Both
modes enforce single-use options only (`always` options rejected), forbid self-approval, private
agents, human-controlled (`taken_over`/`paused`/`terminated`) topics, and unverified identities,
settle each request at most once with card synchronization and redacted audit, and revoke unused
proxy eligibility immediately on cross-device human return. Counterexamples:
`src/daemon/human-presence.test.ts`, `src/daemon/permission-hub.test.ts`,
`src/daemon/plugins/topics-permission.test.ts`, and `test/gateway-plugins/super-agent-s06.test.ts`.

The level is the one in force when the request arrives, looked up by agent id
(`daemon/config-reload.ts` permissionLevelOf), never the one in the definition a session was created
with: a `/reload` replaces every definition, so a session reading its own would go on approving after
the agent was tightened. An agent a reload removed is answered for at its last level, and one that
cannot be found at all asks.

Since 2026-11-18 the level is also set from chat (`/setting permissions.<agent>`, the web UI's
settings page), and it moves the harness's session mode as well as the gateway's answer. That is
safe for the reasons `core/settings.ts` gives: only a person reaches `/setting` — it is read off a
person's own inbound message, and nothing an agent sends, schedules or hands a sub-agent is parsed
as a command — and anyone who can type there is in `access.allowFrom`, so already able to tap Allow
on the agent's requests. Like invariant 6's tiers, that is an interface boundary: an agent on the
gateway's own machine as the same user can edit config.yaml. Do not add a reverse command or an
agent-reachable path that writes a level, and do not map a level to a harness mode that answers
requests inside the harness (claude's `auto`, codex's `agent`): the gateway would be promising an
answer it never gets to give.

## 2. The IPC socket

**The IPC socket is the trust boundary.** Peer JSON is untrusted — it is validated with the zod
schema in `ipc/protocol.ts` (`.strict()`, never `as IpcRequest`). The socket is created under umask
`0o077` and chmod'd `0600`. Tokens are compared with `timingSafeEqual`. A token lives in memory and
in its agent's environment, with one exception (since the restart handover, `daemon/handover.ts`): a
gateway stopping with agents on hosts writes their tokens to `<configDir>/handover.json`, owner-only
beside conversations.json, and the next process reads it once and deletes it — those agents still
hold their tokens, and are accepted on them again. Do not keep that file, or tokens anywhere else on
disk, past that one read.

## 3. Attachment URLs

**Inbound attachment URLs are user-controlled.** `daemon/attachment-io.ts` blocks SSRF: scheme
check, loopback/internal/cloud-metadata rejection, and re-validation of *every* redirect hop
(`redirect: 'manual'`). Size caps are enforced before download.

## 4. Secrets on disk

**Secrets never round-trip to disk.** `${VAR}` expansion happens once at load, after parse and
before validation; `setup`/`saveConfig` operate on the raw unexpanded object. Proxy URLs are
redacted before logging, and everything the daemon prints goes through `config/redact.ts`, as does
every error the IPC server answers: HTTP clients name the whole URL in an error, and Telegram's
carries the bot token.

## 5. Hosts

**A remote host is reached only as configured, and reaches back only through the reverse commands.**
ssh is pinned (`remote/binaries.ts` sshArgs: `-F none`, the gateway's own key and known_hosts,
strict host key checking with host certificates refused — a changed host key fails the connection).
fleetherd-remote opens no network port of its own accord: ssh in, an owner-only unix socket out. The
one listener it opens is a relay the gateway asked for (`remote/relay.go`, since 2.48.0, for an agy
agent with `contextBudget`, or since 3.7.0 with `gatewayModels`): on 127.0.0.1 only, forwarding only
to the upstream the gateway named — https, or http to loopback — and carrying the agent's own
requests as they are, adding no credential of its own. The one connection it makes is a `connect`
agent's (`remote/proc.go`, since 3.21.0): outbound, to the address that agent's definition names —
the host's own `pod.yaml` or the gateway's config — carrying only that session's ACP. Which
responses a relay changes, and how, is decided in the gateway (`daemon/relay.ts`); the host side
never learns what any harness is. An agent on a host can run back here only the reverse commands,
`mcp` and `help` (`ipc/commands.ts` isBridgedCommand), never `start`, `setup` or any other part of
the gateway's administration — and what it runs still passes the IPC token check and
`ipc/protocol.ts` validation like a local agent's command. The agents a host declares in its
`pod.yaml` (`daemon/pods.ts`) are its own, named `<id>@<host>` so they can never stand in for
another's, and their text is used as written — never `${VAR}`-expanded, which would hand a host the
gateway's environment (`PodAgentSchema`). Two reverse commands do touch the gateway's setup, and
only this much: `pod-add` / `pod-remove` (`daemon/pod-admin.ts`) add or remove a `hosts:` entry with
its pinned key — the key is given by whoever adds the host, never fetched, so the gateway still
learns no key by itself. A host joins the pod-to-pod ssh mesh (`daemon/pod-peers.ts`) only by its
own `peer:`; the gateway then lets every member log in to every other, from private addresses only,
vouching for each with the host key it pins itself. Opening one host to another is never the
gateway's own initiative.

**A command runs on the gateway's own machine only for a person or an agent that runs there**
(`daemon/schedule-service.ts` assertMayRunOnGateway, since 2026-12-23). The scheduler runs a `--bash`
task's command itself, so before that an agent on a host needed only `schedule add --bash … --host
gateway` for a shell beside the gateway's config and keys, which every other rule in this section
keeps it from. The check sits where a task is written, for `add` and `edit` alike, and looks at the
machine the finished task names, not at how it was asked: `--host gateway`, a default that ends there,
and a prompt task turned into a command are one case. A program on the external MCP entrance counts
as elsewhere unless it is `trusted` and acting from a `hosted` topic (`agents:`, section 11;
decided with the operator on 2026-12-27), in which case it counts as that topic's agent — local if
that agent runs on the gateway, on its host if that agent runs on a host. A non-hosted external
call, and a conversation whose agent the config no longer has, still count as elsewhere. When
`delegation.confirm` is `false` (decided with the operator on 2026-12-27), an own agent on a remote
host (including a trusted hosted topic bound to a remote agent) may also register and edit commands
on the gateway's own machine; a non-hosted external call and a removed agent are still refused, and
gateway secrets are still stripped from the command environment. Under `delegation.confirm: true` or
`'first'`, remote host agents remain refused as before. An edit from elsewhere that leaves the
command, its directory and its machine alone passes, so such an agent can still move the time or the
notifications of a task that runs here. The web UI's task page is a person and is not checked. Do not
add another way to write a task, or to start a command here, that skips it.

**And it is not handed the gateway's secrets** (`daemon/shell-run.ts` commandEnv, since 2026-12-23).
A scheduled command that runs here gets the gateway's environment without every variable written in
`<configDir>/.env` and every one `config.yaml` refers to as `${VAR}` (`config/env-expand.ts`
secretEnvNames, renewed by each `/reload`): its output goes to a chat, and `env` in a script would
have posted the bot tokens there. What a shell needs to work at all (`PATH`, `HOME`, the locale, the
proxy variables: `PLAIN_ENV`) stays even where the config refers to it, and so does everything else
the operator exported. It keeps secrets out of output and logs; it is not a wall around them, since a
command running as the gateway's user can still read its files.

## 6. Sub-agents and the Start card

**No sub-agent starts without the person — unless the operator lowered the gate.**
`delegation.confirm` has three tiers. `true` (the default): `task-new` only proposes, and every
sub-task waits on a card that shows it in full until the person taps Start (`Delegation.putUp`,
buttons only — a typed reply is the person's next message, never a yes), and nothing an agent says
can start one. `'first'`: only an agent's first sub-task in a tree of topics waits on that card;
once the person has tapped Start on a card containing it, later `task-new` calls for that agent
anywhere in that tree start at once and post the record card. That memory is in-process and per tree
(keyed by its top conversation) — a restart or another conversation asks again, and changing the
tier clears the record. `false`: every sub-task starts at once, and a card listing every one and its
topic is still posted afterwards, without buttons — but the agent may now spend the operator's
machines and money without being asked. Decided with the operator on 2026-12-27, both
confirmation gates — sub-agent starts (`daemon/delegation.ts`) and cross-session `sessions send`
(`daemon/cross-session.ts`) — route
through `core/confirm.ts` `needsConfirm(confirm, whenOn)`: when `delegation.confirm` is `false`,
own agents execute without a confirmation card and post a post-action record instead (including at
any sub-agent depth). Under `true` and `'first'`, the 4.1.1 rules
stay unchanged: `SWITCH_DEPTH` = 2 (decided with the operator on 2026-12-15, for coordinators that
hand out their own parts) still puts up the card two levels down under `'first'`. External
coordination topics (`externalOf` / `externalTopics`) and unhosted external callers
(`source.external`) never go through `needsConfirm` and always wait for a tap. Only a person can change it:
`/setting delegation` or `delegation.confirm: true | 'first' | false` in config.yaml; no reverse
command reaches it. That is an interface boundary, not code enforcement: an agent on the gateway's
own machine as the same user can edit config.yaml, which is invariant 1's existing trust boundary.
Either way a conversation acts only on the topics it opened (`Delegation.child`), so one agent
cannot steer or stop another's.

Enabling or disabling `super-agent` offline permission proxy (`proxy.enabled`) never bypasses or
alters `delegation.confirm` or ordinary agent permission gates; focus follow-up watches never expand
proxy scope beyond `proxy.scope` (`work_sessions`, `agents`, or `all_except`).

**Plugin-managed work sessions and startup scope grants (`grants.scope`, decided with the operator on
2026-12-29)** (`daemon/plugins/topics.ts`, `daemon/plugins/scope-grants.ts`, `daemon/plugins/views.ts`).
By default, a gateway plugin's `topics.open` does not bypass human confirmation: the gateway posts a
`ptp:` Start/Cancel button card, and cancel, timeout, an unauthorized click, or a channel without
buttons refuses (`confirmation_unavailable` — a failure to ask never becomes yes;
`src/daemon/plugins/topics.test.ts`). A single startup scope grant (`grants.scope`) is the one
pre-authorized exception: a gateway-verified human approval — either a click on a `gsg:` grant card
or a single-use `approvalToken` minted by the gateway during an authenticated `views.call` — lets
that plugin run work sessions (`topics.open`/`topics.send`) and authorized `workspace.*` calls
within its declared `(scopeId, host, roots, agents, purposes, commands, git)` across restarts
without per-call cards. Because `views.call` mints `approvalToken` for any authenticated view call,
an enabled plugin's own page script can start an iteration without a separate card click (enabling a
plugin is trusting it: only `config.yaml` enables one). Hard boundaries: plugins cannot self-approve via forged flags
(`approved`/`approvedBy`/`skipConfirm`) or forged/replayed tokens; `deploy` commands are excluded
from startup scope grants; no reverse command exposes or mutates grants; any out-of-scope agent,
root escape, impersonated purpose, re-binding, or post-revocation call fails closed back to the
per-call `ptp:` card; revoking a grant cancels sessions, workspace access, commands, and pending
queued launches together (`src/daemon/plugins/scope-grants.test.ts`).

**A grant a plugin asks for inside an agent's session goes by `delegation.confirm`, as a sub-agent
does** (`daemon/plugins/session-actions.ts`, `daemon/plugins/scope-grants.ts`; decided with the
operator on 2026-12-31: an agent may do with an iteration whatever the person can). Every
`sessions.call` carries a `callToken` the gateway mints, valid until that call returns and used once,
as `views.call`'s `approvalToken` is. A `grants.request` that passes it as `sessionCallToken` is
decided as a sub-task proposed in the calling conversation would be (`Delegation.grantStartsAtOnce`,
the same `startsAtOnce`): under `false` it is approved and a record card without buttons is posted
in that conversation; under `'first'` the same once the person has approved every requested agent in
that conversation's tree, on a sub-task's card or a grant's, which share one record
(`confirmedOnce`), and otherwise its card goes up there; under `true`, and under `'first'` two levels
down, its card goes up there; an external coordination topic always gets
the card. A request without a token, or with one that is spent, another plugin's or unknown, asks as
before. What it costs: under `false` an agent in any of the person's conversations can have a plugin
authorized, through that plugin's action, for agents, directories and commands with no tap; the
record card shows what (`src/daemon/plugins/scope-grants.test.ts`, `src/daemon/delegation.test.ts`).

**Built-in `super-agent` unified work-session authorization** (`daemon/plugins/topics.ts`
`createSuperAgentWorkSessionAuthorizer`, `daemon/daemon.ts`). Enabling the built-in `super-agent`
plugin in `config.yaml` grants it autonomous dispatch for its own `topics.open`/`topics.send`
work sessions even when ordinary `delegation.confirm` is `true` or `'first'`, without weakening
ordinary `delegation.confirm` or other plugins' `grants.scope` / `ptp:` confirmation-card
requirements. Hard boundaries: `private: true` agents are always denied (`private_agent`) on
`topics.ensure`, `topics.open`, `topics.send`, and `topics.reset`; only the enabled, ready `super-agent` plugin
receives this authorization (other plugins still require a valid scope grant or human tap);
plugin-wide `pause-all`, per-topic human `pause` / `taken_over` / `terminated` states, and
cross-plugin topic ownership isolation remain strictly enforced
(`src/daemon/plugins/topics-super-agent-auth.test.ts`).

## 7. Push endpoints

**The web UI POSTs only to push services.** A push subscription's endpoint is a URL a browser chose,
and the server sends to it; `platform/webui/webpush.ts` allowedEndpoint holds it to HTTPS on the
push services browsers use, at subscribe time and again before every send — the outbound twin of
invariant 3.

## 8. Skills, and who writes them

**Any agent may write a managed skill, and every agent reads it.** `fleetherd skills` is not an
operator-only command: an agent in any conversation can `create` or `patch` a skill, and at every
agent start the gateway delivers the active ones to every host and links them into every harness's
skill directory. So a skill is one agent writing instructions another agent will follow — the first
such path in this project, and the reason the write side is not a plain file edit. What keeps it
answerable: names, paths and `SKILL.md` are validated before anything is written; `patch` must carry
the version `show` printed, so a stale edit is refused rather than silently undoing a newer one; the
web UI's page saves a file beside `SKILL.md` with that file's own version (`expected` in
`writeSkillFile`), and without one only where there is no file, so it never replaces what the person
has not read (`fleetherd skills write-file` replaces what is there); every change is a commit in the
skills repository and `revert` puts the files before it
back; an archived skill is taken off every host; and the conversation that created a skill is told
when it is archived. `access.allowFrom` remains the only gate on who can talk to the bot, so it is
also the gate on who can write a skill — keep it to people you trust, and do not add another writer
without the same validation and history.

**The second writer is whoever can push to `skills.repo`** (`daemon/skills-repo.ts`,
`docs/skills.md#the-repository`, since 2.42.0). With a shared repository configured, a person's
commit reaches every agent the same way an agent's `patch` does, so write access to that repository
is a gate on what every agent reads, beside `access.allowFrom`. It is held to the store's rules
where it lands: a pulled skill that breaks them (`skillProblem` — no frontmatter, a name a harness
would not list, over the size caps, a bundled skill's name) is not delivered, and `list` says why;
and a pulled change can be told apart (its author is not `fleetherd*`, nor `talkcode*` from before
3.0.0) and `revert`ed like any other. The gateway reaches the repository the way it reaches a host
(invariant 5): its own key and known_hosts, `-F none`, strict host key checking — it never learns
the repository's key, and it never force-pushes: when both sides changed one file the repository's
version wins and the gateway's commits are kept on a branch.

## 9. The file window

**The web UI's file window writes files on the agent's machine, and is off by default.**
`platforms.<id>.files.enabled` is the fourth security decision in `WebuiConfigSchema`, for the same
reason the terminal is the third: with it on, the login secret stops guarding *talking to an agent*
and starts guarding *writing files where the agent runs*, which is running commands by another
route. With it off there is no button and every route answers 404 — the terminal's arrangement, not
a hidden control over live endpoints. Every request is aimed at a topic or a machine
(`FilesTarget`), and reach is decided by the daemon from that (`daemon/file-reach.ts`). A topic
reaches its working directory, the git repository it sits in (so the git panel's Edit works from a
subdirectory), and `files.roots`, with a relative path resolved against the working directory. A
machine — `local` or a configured host id, anything else refused — takes absolute paths (or `~/…`,
expanded there) only, and reaches every configured agent's working directory on it, the working
directory of every web UI topic whose agent runs there, the git repository each of those sits in,
and `files.roots`. The machine target, decided with the operator on 2026-12-10, is not a widening:
whoever holds the login secret can already open a topic with any agent, `/cd` to its root and browse
that whole subtree; it removes the step of opening the topic, nothing more. Either way a path is
normalized and must land under one of the roots, and a `..` that climbs out is refused, never
clamped (`daemon/file-reach.ts` `locate`); a root itself is never renamed or deleted. The window's
bookmarks (`platform/webui/bookmarks.ts`) are labels and grant nothing: opening one is a request
like any other. Symlinks are followed and NOT resolved for that check, so whatever a link inside a
root points at is writable through it — deliberate, because a workspace laid out as links into
mounted volumes is the normal arrangement on these machines (`daemon/workdir-scan.ts`), and the
operator is told so where they configure it. Every write goes through `Workspace.writeFile`, which
both machines implement alike: it follows the link, keeps the file's mode (a new file gets the umask
default), and refuses a save whose size, mtime or SHA-256 is not the one the page read — re-checked
immediately before the rename, but still a check BEFORE the write, not an atomic compare-and-swap: a
writer landing between that check and the rename is overwritten, and the dialog is the most this
design offers. Say so where the operator reads it; do not describe it as locking. The person's
overwrite is an explicit `force`. Every write is logged with who, which machine and which file.

An upload is such a write: it expects no file at the path (`{missing: true}`), and only the person's
explicit "replace" overwrites. Its size is capped before and while the body is read. To a host, one
over the link's 8 MiB frame goes in pieces via `stageWrite` to a daemon-tracked hidden file beside
the resolved target and is finalized by `stageCommit` with the same symlink, mode, and version-check
rules as `editWrite` (leftovers are removed on abort, idle timeout, or gateway reset). A download is
always an attachment
(`application/octet-stream`, `nosniff`, a CSP that allows nothing), streamed in pieces, never rendered
under this origin.

Do not add a route that writes without that check or serves a file's bytes under a type of its own, a
second root rule that resolves links, or a page-side path check standing in for the daemon's.

## 10. The instruction editor

**The web UI's instruction editor writes what every agent reads, and is off by default.**
`platforms.<id>.instructions.enabled` is the fifth security decision in `WebuiConfigSchema`. With it
on, the login secret guards the standing instructions of every agent on every platform and host: a
change made there is in force for sessions nobody on the page is watching, in conversations that are
not the page's — which a message to one agent never is. With it off there is no section and every
`/api/instructions…` route answers 404, whether or not the daemon handed the page a panel. Reach is
fixed by the daemon, never by the page (`daemon/instructions-panel.ts`): the gateway's own files by
name (`common.md`, every layer a configured agent is placed on — an agent whose delivery is off
still names its layer — and, as orphans, every other legal `<layer>.md` in that directory that is a
regular file: a layer left behind by an agent that is gone; a name that differs from a known layer
only in case is not a second layer, and a layer name is a plain file name or nothing —
`config/instructions.ts` `isInstructionLayer` guards `instructionsHome` and `composeInstructions`,
so a name with `/` or `..` never becomes a path). A known layer's file is followed through a symlink
for both reading and writing — deliberate, because a dotfile kept in a repository and linked into
place is the normal arrangement (the reason invariant 9 gives for the file window); `lstat` is used
only to keep a link from being discovered as an orphan layer of its own. And on an agent's machine
only the files that agent's harness reads at that moment — its rules, the files its instruction
files reference, what its config lists (`daemon/harness/index.ts` `harnessSources`) — walked again
on that machine for every read and write, so a reference taken out closes its file. That walk
follows what the files say, so whatever a reference names is readable and writable through it, as
the agent's own user: the text that names it is the operator's (or, for a host's own files, already
the agent's to write), and the editor does not go beyond it. The gateway's delivered copies on a
host are listed and never written here. Writes go through `Workspace.writeFile` with the same
version check as the file window; a save of a global file is placed on every machine at once and
refused before it is written if any agent would get more than the delivery cap; every write is
logged with who, which machine and which file. Do not add a route that takes a free path, a write
that skips the check, or a harness rule anywhere but `harnessSources`.

## 11. The external MCP entrance

**The external MCP entrance lets a program outside the gateway read and propose work; only a caller
the operator marked `trusted: true` can do more** (`daemon/external-mcp.ts`,
`docs/external-mcp.md`). Its callers are neither a person nor an agent the gateway started: a web
agent behind an MCP proxy, reading pages and mail nobody vetted, so whatever it asks for may have
been written by whoever wrote those. It is off without an `mcp:` block, and it borrows nothing from
the web UI. What holds it:
- **A token per caller**, named in config by its environment variable and never written there,
  compared in constant time over SHA-256 digests (no early exit, no length leak), read from the
  environment on every request — so removing a caller or its variable and `/reload` revokes it. A
  token under 24 characters, or equal to a web UI login secret, is refused, never accepted on a
  weaker check. A request with an `Origin` header is refused (no browser has a reason to call).
- **Opt-in trust per caller (`trusted: true`, default `false`).** By default (`trusted: false`),
  callers get only read-only `skills` (`search`/`show`), read-only `sessions`, read-only
  `fetch_file` (a file the web UI shows in a topic the caller may act from, never one only an
  agent's own text names — `WebRoom.publishedIn`), and `tasks` minus `task-send` / `task-reconnect`,
  with every sub-task waiting on the Start card; write/admin tools (`schedule`, `send_file`,
  `messages`, `gateway`, `plugins`) are refused at config load and at call time (legacy `iterate` in `mcp.callers[].tools` is ignored with a startup notice). When the operator explicitly
  sets `trusted: true` on a caller (e.g. a hosted web agent behind a private MCP proxy), `skills`
  unlocks full CRUD/history/revert, `tasks` unlocks `send` (`interrupt`/`forward`), `reconnect`, full `read`
  filters, and `/setting delegation` on `hosted` (`agents:`) topics, and the caller may also be
  granted `schedule`, `send_file`, `messages`, `gateway`, and `plugins` (decided with the operator on 2026-12-31). `plugins`
  requires a `hosted` topic matching `agents:` (non-hosted, coordination, other agents', and missing
  topics are refused with the same error before reaching `DaemonReverse`). Decided with the operator
  on 2026-12-31, a trusted caller acting from a `hosted` topic can do everything a local agent in
  that topic can do — including `plugins` (`plugin-tools` and `plugin-call`, with `grants.request`
  carrying `sessionCallToken` following that conversation's `delegation.confirm`). Non-hosted topics,
  coordination topics, and untrusted callers remain refused as before.
- **Every sub-task proposed from a caller's own coordination topic waits on the card**, trusted or
  not and whatever `delegation.confirm` says (`Delegation.startsAtOnce`): invariant 6's lowered
  tiers are about agents the person talks to, not a caller from outside. Only a trusted caller
  acting in a `hosted` topic follows that setting, as the agent answering there would
  (`Delegation.handleExternal`); an untrusted one gets the card there too. So do its reverse commands
  (decided with the operator on 2026-12-27; `DaemonReverse.handleExternalReverse`): any reverse
  command from a trusted caller in a `hosted` topic goes as that topic's agent — local if that agent
  runs on the gateway, on its host if it runs on a host — including `sessions send`, `schedule`
  and `plugin-tools` / `plugin-call`.
  From anywhere else — no topic, a coordination topic, a topic not bound to `agents:`, or a topic
  named only through `channel` — it stays an external caller (`sessions send` waits for a tap
  whatever is set, gateway bash commands are refused); `core/confirm.ts` `needsConfirm` is never applied to
  external callers. What is left: the agents behind one caller share its token, so one of them can
  name a topic another is answering in, and its call then goes as from there. A typed reply in a
  coordination topic reaches no agent (the daemon answers it, `ExternalCalls.intercept`), so Cancel
  is the only no, and nothing is ever started by text.
- **Ownership is the topic.** A caller acts only from topics it opened
  (`<configDir>/external-topics.json`) — and, with `agents:` in its entry, from live topics bound to
  one of those agents, the `hosted` ones (`ExternalCalls.owned`) — and reaches a sub-task only
  through the platform's record of its parent. (A trusted caller's `schedule`, `send_file`,
  `messages` and `gateway` calls are not held to that: they name any conversation, as an agent's
  `--channel` does.) `tasks list` without a topic names the hosted topics with a turn going, so that
  an agent whose web page dropped its first message finds its own: every one is asked of `owned`, so
  it names none the caller could not act from already, and the message being answered is shown only to
  a caller that has `sessions`. Another caller's topic and a topic that does not exist get the same refusal. A
  caller holds at most `MAX_TOPICS_PER_CALLER` topics (`daemon/external-calls.ts`): the web UI
  evicts the oldest unstarred topic to make room, and a caller opening topics in a loop must not
  push out the person's.
- **No turn runs in a coordination topic, and only the gateway writes there.** Sub-agent updates are
  shown there and never sent as a prompt (`Delegation.tell`); the caller polls with `list` and
  `read`. An agent cannot post into one either: the reverse commands that write to a target are
  refused there (`COORDINATION_WRITE_ACTIONS` in `daemon/daemon-reverse.ts`, with a test that fails
  when a new command taking `--channel` is neither listed nor exempted), and a scheduled task —
  prompt or bash — cannot be added, moved or run there (`ScheduleService`). The caller's topics are
  recorded by platform and address (`external-topics.json` v2), never by conversation id, so a
  `/reload` that changes `session.scope` does not lose them, and an external call carries that
  address all the way down instead of deriving ownership from a conversation key.

For a caller without `trusted: true` the entrance runs no turn and writes nothing on a host: it runs
in the daemon and touches only the skill library, the conversation library, the sub-agent commands
and the web UI's published files. The one way it reaches an agent's machine is a read — `agents`
with an agent, and `new` with a model or settings, start a throwaway session of that agent to read
its lists, run no prompt in it, and dispose of it (`ConversationDelegation.readLists`; for `agents`,
one at a time per agent however often it is asked). Do not give an untrusted caller a tool that
writes, sends into a running turn, or starts anything without the card; do not let the entrance
share a credential or a port with the web UI.
