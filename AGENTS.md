# AGENTS.md

Rules for coding agents working in this repository: what every change needs. The details live in the
documents named here, and the table below says when to open which. `CLAUDE.md` is a symlink to this
file. Keep it under 20 KB (`src/docs.test.ts` fails above that): codex cuts project instructions at
32 KiB without a word, and a `connect` agent gets only a note when the file is larger.

`README*.md` and `docs/` are for users; each page has its translation at the same name under
`docs/zh-CN/`, and a user-visible change updates both. For contributors: this file, the module
READMEs, and
`docs/{security-invariants,releasing,verification,legacy-name,refactor-plan*,webui-workbench-plan}.md`.

## Before you touch …

| you are about to change | read first |
|---|---|
| a file listed under [Security invariants](#security-invariants), or code whose comment cites one | that number's section of [docs/security-invariants.md](docs/security-invariants.md): `sed -n '/^## 9\./,/^## 10\./p' docs/security-invariants.md` |
| `src/platform/webui/`, `src/daemon/`, `src/core/` | `grep -n '^##' <module>/README.md`, then the section for the part you change; these READMEs are too long to read whole |
| any other module | its `README.md`, whole |
| text an agent receives | [src/daemon/README.md](src/daemon/README.md), "What a session is given" |
| anything still read under the old name `talkcode` | [docs/legacy-name.md](docs/legacy-name.md) |
| a release | [docs/releasing.md](docs/releasing.md), whole |
| how to prove a change works | [docs/verification.md](docs/verification.md) |

## What this project is

A gateway daemon that connects chat platforms (eight over Satori, plus a browser UI it serves
itself) to local coding agents (`HARNESSES` in `src/config/schema.ts`), on the operator's machine or
on hosts it reaches over ssh. A person messages the bot, the agent runs, and its answer streams back
into one live-edited message.

Node ≥ 22, TypeScript ESM (`module: NodeNext`), strict with `noUncheckedIndexedAccess`; `remote/` is
Go. Not on npm: a release is a GitHub Release with a tarball. The project was `agent-anywhere` until
2.0.0 and `talkcode` until 3.0.0; older CHANGELOG entries use those names.

## Module map

| Module | Responsibility |
|---|---|
| `src/config/` | config schema, loading, `${VAR}` expansion, migration |
| `src/core/` | platform-agnostic pure logic: gating, merging, streaming, menus, commands, footer |
| `src/platform/` | IM adapters and markdown renderers; `webui/` is the browser UI, server and client |
| `src/daemon/` | the running system: routing, conversations, turns, agent runtimes (all ACP), sub-agents, iterations, schedules |
| `src/api-agent/` | an ACP agent over an HTTP API, spawned for `harness: custom` |
| `src/ipc/` | reverse commands over a unix socket (agent → daemon → chat), and the native and external MCP tools made from them |
| `src/history/` | the conversation library, `<configDir>/history.db` |
| `src/remote/`, `remote/` | agents on other machines: the gateway's side, and the Go helper on the host |
| `src/commands/`, `src/cli.ts` | CLI entry points; `start`, `setup`, `doctor` are lazy-imported because every remote agent's command runs this binary |
| `src/types.ts`, `src/legacy-name.ts` | shared data shapes, types only; what 3.x still reads under the old name |
| `skill/`, `skill-super/` | the two skills the daemon links into every harness (`skill-setup/` is published, not linked) |
| `agy-plugin/`, `examples/`, `scripts/`, `docker/`, `test/` | bundled agy hook, sample plugin, dev and release scripts, image and host wrapper, Playwright E2E |

## Layering

Dependencies point down only: `commands → daemon → platform → core → config`, with `ipc`, `remote`
and `history` below `daemon` and `commands`. `src/layering.test.ts`, `src/import-cycles.test.ts` and
`src/harness-seam.test.ts` enforce it and hold the exact allowed edges. If a change needs an upward
import, the design is wrong: move the pure part down, or inject it.

- `core/` takes the clock, the environment and IO as parameters (`core/proxy.ts` is the exception).
- A platform profile sees its own `platforms.<id>` entry, never the whole `Config`.
- `remote/` is transport; what is the daemon's to decide about a host is in
  `daemon/remote-hosts.ts`.
- What differs by harness goes into its profile (`daemon/harness/`) or `core/harness-facts.ts`,
  never into an `if (def.harness === …)`.

## Conventions

**Comments are minimal.** Default to none. One to three lines only where "simplifying" the code
would silently break something: an upstream bug or protocol quirk (name the source and date, add a
contract test), a security boundary, a contract between files. Rationale, investigations and
measurements go into the commit message; a rule that comes out of them goes into the module README,
one paragraph.

**Single sources of truth.** Extend the source, never a copy:
- `ipc/commands.ts` `REVERSE_COMMANDS`: CLI, help pages, native and external tools, remote
  allowlist.
- `core/command-translate.ts` `GENERIC_COMMANDS`: the slash menu and its translation.
- `core/settings.ts`: everything about `/setting`.
- `config/platform-schemas.ts`: validation, the wizard's prompts, doctor.
- `types.ts`: mirrored zod enums use `satisfies`, so drift fails to compile.

**Exhaustive, not default.** Switch discriminated unions with a `const _exhaustive: never` guard.

**Degrade explicitly.** A missing platform capability falls back to the closest sensible behaviour
or throws a sentence written for the user. Truncated and dropped items are logged, never silent.

**Nothing of the gateway's in the agent's prompt.** An agent reads what the person sent and nothing
the gateway wrote about itself: no preamble, no reminder, no instructions. What it can do here
reaches it through its harness: three native tools over MCP, and a skill. The exceptions (sub-agent
update cards, the failed-turn message, `--forward`, the review loop, a waking bash task,
cross-session messages, a `connect` agent's project context, an iteration's messages to its three
agents, how things stand before the first words in its main topic once that was cleared) were each decided with the operator and are listed with their labels in
`src/daemon/README.md`. A new one is the operator's decision, not yours.

**Compaction is the harness's.** When, whether and how a context is compacted is decided by the
harness and its adapter. The gateway shows what they report and nothing more: it never triggers a
compaction, times one, or configures it. agy's `contextBudget` is older than this rule and its only
exception.

**Best-effort side effects don't break turns.** Reactions, headers, receipts and menu edits are
`void`-and-`catch`: logged, and the turn goes on.

**Icons are inline SVG** from `platform/webui/icons.ts` `PATHS`, never emoji.

## Testing

```bash
npx vitest run <files>                      # or: npx vitest related <changed files> --run
npm run typecheck && npm run lint
npm run test:remote                         # Go, when remote/ changed
npm run build                               # tsc, web UI assets, the Go helper
```

- **Never run the full suite locally** (`npm test`, `npm run test:coverage`): GitHub Actions does.
- Tests sit beside the code (`foo.test.ts`). One that uses `vi.mock()` goes into `ISOLATED_TESTS`
  (`vitest.config.ts`). A change to the web UI's client comes with a `page.dom.*` or feature test.
- A gateway or CLI you start by hand from inside an agent must drop that agent's `FLEETHERD_*` and
  `TALKCODE_*` variables and use a config directory of its own (docs/verification.md §1).
- Lint is enforced: no `any` outside tests, `complexity ≤ 18`, `max-lines-per-function ≤ 140`.

## Security invariants

Do not weaken these without saying so explicitly to the operator. The numbers are cited all over the
source; keep them. Each one's reasons, measurements and edge cases are in
[docs/security-invariants.md](docs/security-invariants.md): read that section before changing the
files named here (under `src/`, except `remote/*.go`).

1. **Permission requests** (`daemon/agent-acp.ts`, `core/permission-levels.ts`, `core/settings.ts`).
   Agents have full tool access by default, and `access.allowFrom` is the only gate; keep the loud
   warning when it is empty. At a level that asks, scheduled runs included, a request nobody can be
   asked, or nobody answers, is declined: a failure to ask must never turn into a yes. Do not add a
   reverse command or any path an agent can reach that writes a level. Do not map a level to a
   harness mode that answers requests inside the harness (claude's `auto`, codex's `agent`).
2. **The IPC socket is the trust boundary** (`ipc/protocol.ts`, `ipc/server.ts`,
   `daemon/handover.ts`). Peer JSON goes through the `.strict()` zod schema, never `as IpcRequest`.
   The socket is made under umask `0o077` and chmod `0600`; tokens are compared with
   `timingSafeEqual`. A token lives in memory and in its agent's environment; the one exception is
   `handover.json`, owner-only, read once and deleted. Do not keep that file, or a token anywhere
   else on disk, past that read.
3. **Attachment URLs are user-controlled** (`daemon/attachment-io.ts`). Check the scheme, refuse
   loopback, internal and cloud-metadata addresses, check every redirect hop again
   (`redirect: 'manual'`), and enforce size caps before downloading.
4. **Secrets never round-trip to disk** (`config/load.ts`, `config/redact.ts`,
   `daemon/settings-store.ts`). `${VAR}` is expanded once, after parsing and before validation;
   whatever writes config works on the raw object. What the daemon prints, and every error the IPC
   server answers, goes through `config/redact.ts`; redact proxy URLs before logging.
5. **Hosts** (`remote/binaries.ts`, `daemon/remote-hosts.ts`, `daemon/pod-admin.ts`,
   `daemon/pod-peers.ts`, `daemon/schedule-service.ts`, `daemon/shell-run.ts`,
   `daemon/iterate-git.ts`, `remote/relay.go`, `remote/proc.go`). ssh is pinned: `-F none`, the
   gateway's own key and known_hosts, strict host key checking, host certificates refused. The
   helper opens no port of its own accord; a relay the gateway asked for listens on 127.0.0.1 only,
   forwards only to the upstream named, adds no credential, and is told what to change by the
   gateway (`daemon/relay.ts`). The one connection it makes is a `connect` agent's, to the address
   in that agent's definition. A host's agent can run back here only what `isBridgedCommand` allows,
   never `start`, `setup` or other administration, and what it runs passes the same token check and
   validation as a local agent's. A scheduled command on the gateway's own machine is registered only
   by a person or an agent that runs there, never by a host's agent or an external MCP caller, and is
   not given the gateway's secret variables. `pod.yaml` text is never `${VAR}`-expanded, and its agents are
   always `<id>@<host>`. A host key is given by the person adding the host, never fetched. A host
   joins the ssh mesh only by its own `peer:`; opening one host to another is never the gateway's
   own initiative.
6. **No sub-agent starts without the person** (`daemon/delegation.ts`) unless they lowered
   `delegation.confirm`. The card shows the task in full. Start is a button; a typed reply is never
   a yes, and nothing an agent says can start one. Whatever the setting, a topic two levels down
   (`SWITCH_DEPTH`) still puts up the card. Only a person changes the setting: no reverse command
   may reach it. A conversation acts only on the topics it opened (`Delegation.child`). An iteration
   (`daemon/iterate-service.ts`) is the one exception, decided with the operator on 2026-12-23: Start
   on its page is the yes for the agents chosen there, and for those only. What they propose still waits
   on the card whatever the setting, no other agent can hand them work but by telling the main agent, in the main topic, without a tap
   only from a turn a person is in and never from outside (`IterateService.notHeard`), and only the page accepts, ends or
   deletes, changes the direction and routines, and says which scheduled task's results go on its list (`ScheduleTask.iterate`; what
   such a task runs is then a person's to change too). An agent they ask may set one up, start it, go on and change its settings
   (`daemon/iterate-asked.ts`, decided 2026-12-25): at once only in a turn they wrote in, else once they tap a card, and always on
   that card for the commands it runs and for checking nothing; never its pickers, workers, checkers, what is under them, outside
   callers or plugins. What agents are run by never lands without a tap. The command for once work is in runs only for what the
   person took, unless they say more. Only they have a job go in unchecked, or let the main agent say so job by job
   (`needsCheck`); a pass without evidence is none. In place (`inPlace`) nothing
   holds it back: only the person makes one; its sub-agents go by the setting.
   Where it talks with the person the main agent may add, order and pause, and cross off what an
   agent added or a scheduled task brought (`mayDo`); only the person clears that talk.
7. **The web UI POSTs only to push services** (`platform/webui/webpush.ts`). `allowedEndpoint` holds
   a subscription to HTTPS on known push services, when it is made and again before every send.
8. **Skills are read by every agent** (`daemon/skills-store.ts`, `daemon/review.ts`,
   `daemon/review-run.ts`, `daemon/skills-repo.ts`). Every write goes through `createSkill`,
   `patchSkill` or `writeSkillFile`: validated, version-checked, a commit. Do not add another writer
   without the same validation and history. The automatic review writes through those calls only,
   and a change that fails is dropped and logged, never retried around the check; it may not change
   `fleetherd-resident`. Do not add a reviewer route that writes, approve a review's permission
   request or put it to anyone, or drop a switch a harness honours. agy never gets
   `--dangerously-skip-permissions`; `AGY_NO_TOOLS` must name every permission class, so it grows
   when agy gains one. A skill pulled from `skills.repo` that breaks the store's rules is not
   delivered; the gateway reaches that repository with its own pinned key, as in 5, and never
   force-pushes.
9. **The file window** (`daemon/file-reach.ts`, `daemon/file-panel.ts`, `platform/webui/server.ts`)
   writes files where the agent runs, so it is off by default, and off means every route answers
   404. The daemon alone decides reach; a `..` that climbs out is refused, never clamped, and a root
   is never renamed or deleted. Symlinks are followed on purpose. Every write goes through
   `Workspace.writeFile` with the version the page read, is logged, and is overridden only by an
   explicit `force`. An upload is such a write that expects no file at its path, and its size is
   capped before and while it is read; a download is always an attachment. It is a check before the
   write: never describe it as locking. Do not add a route that writes without that check or serves a
   file's bytes under a type of its own, a second root rule that resolves links, or a page-side path
   check standing in for the daemon's.
10. **The instruction editor** (`daemon/instructions-panel.ts`, `daemon/harness/index.ts`
    `harnessSources`) writes what every agent reads, so it is off by default like the file window.
    The daemon fixes the reach: the gateway's own files by plain layer name (`isInstructionLayer`),
    and on a host only what that agent's harness reads at that moment. The delivered copies on hosts
    are never written. Do not add a route that takes a free path, a write that skips the version
    check, or a harness rule anywhere but `harnessSources`.
11. **The external MCP entrance** (`daemon/external-mcp.ts`, `daemon/external-calls.ts`,
    `ipc/external-tools.ts`) serves programs that read pages nobody vetted. It is off without an
    `mcp:` block. Each caller has a token of its own, named by its environment variable, read on
    every request and compared in constant time; one under 24 characters, or equal to a web UI login
    secret, is refused, and so is a request with an `Origin` header. A caller without
    `trusted: true` only reads and proposes sub-tasks. What is proposed from a topic a caller opened
    always waits on the card, trusted or not and whatever `delegation.confirm` says; only a trusted
    caller inside a conversation of an agent on its `agents:` list follows that setting. A caller
    acts only from topics it opened (at most `MAX_TOPICS_PER_CALLER`) and from conversations of the
    agents on that list; another caller's topic and a missing one get the same refusal, and it can
    fetch only a file the web UI shows there, never one an agent's text merely names. No turn runs in a coordination topic, and only the gateway writes
    there (`COORDINATION_WRITE_ACTIONS`). Do not give an untrusted caller a tool that writes, sends
    into a running turn, or starts anything without the card; do not let the entrance share a
    credential or a port with the web UI.
12. **Web UI plugins** (`platform/webui/plugins/`) run as the gateway's own code with no sandbox, so
    they are off by default, `doctor` lists each with a warning, and only `config.yaml` can install
    or enable one: no route, reverse command, MCP tool, skill or page control. A plugin directory
    inside `files.roots` or an agent's working directory is refused, symlinks included. What a
    plugin sends into a topic carries a visible `[plugin:<id>]`. Files and routes sit behind the
    login and same-origin checks, files are served from the manifest's list only, and
    `/api/plugins/` is matched last. Do not add an in-UI installer, relax the directory or manifest
    checks, or strip the prefix.

A change that touches one of these needs a test that fails when the rule is broken.

## Adding things

| | start at |
|---|---|
| a platform | `config/platform-schemas.ts`, `platform/profiles/<name>.ts`, one line in `platform/platform-factory.ts`; [src/platform/README.md](src/platform/README.md) |
| a harness | `Harness`, `HARNESSES`, then `daemon/harness/<name>.ts`, `HARNESS_FACTS`, `harnessKind`, and `REVIEW_ARGS_HARNESSES` when its `reviewIsolation` is `'operator-args'`; [src/daemon/README.md](src/daemon/README.md) |
| a reverse command | an arm in `IpcAction` and an entry in `REVERSE_COMMANDS`; not a native tool by default, because its schema rides in every request; [src/ipc/README.md](src/ipc/README.md) |
| a config field | `config/schema.ts`, `skill/references/config.md`, `docs/configuration.md` and its translation; ask first whether it belongs in the frozen `EXPERIENCE` block; [src/config/README.md](src/config/README.md) |
| a `/setting` entry | the table in `core/settings.ts` and an arm in `applyToConfig`; only what is safe to change from chat |

## Git

- `main` is the only branch, and work lands on it; do not recreate `dev`. Merge with `--no-ff`.
  Worktrees go under `.worktrees/`.
- Commits carry no AI attribution or generated-with trailers.
- A user-visible change gets an entry under `## [Unreleased]` in `CHANGELOG.md`: a bold first
  sentence saying what the user will notice, then the why.
- This repository is public: no real host names, addresses, private project names or paths outside
  the repository, in code, tests, comments or docs.

## Shipping

**Do not stop at "the change is written".** Once it is done and verified, carry it as far as you can
reach, and say where you stopped.

- Docs- and tests-only changes: commit and push, no release.
- A code change takes a new version number, in three steps, each once the one before it is green:
  1. `npm run release -- X.Y.Z --push`
  2. in the `uniagent` repository, `gh workflow run bump-fleetherd.yml -f version=X.Y.Z`
  3. on the gateway host, `fleetherd update`, exactly as it is
- Read [docs/releasing.md](docs/releasing.md) before step 1. Step 3 restarts the gateway that serves
  your own conversation. Never `--force`, and never `uniagent update`, unless the operator asks.
- Verify before releasing; after step 3, check `fleetherd status` and the `[handover]` lines, and
  report the version, what you saw, and a CI / E2E line: green, or red in which test. Red leaves
  `:latest` at the previous version, and steps 2 and 3 wait.
