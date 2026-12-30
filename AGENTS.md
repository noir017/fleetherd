# AGENTS.md

Rules for coding agents here; details live in the linked docs (see table). `CLAUDE.md` symlinks
here. Stay under 20 KB (`src/docs.test.ts`): codex truncates at 32 KiB and `connect` agents get only
a note above it.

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

Gateway daemon connecting chat platforms (eight via Satori plus a built-in web UI) to coding agents
(`HARNESSES` in `src/config/schema.ts`) locally or over ssh, streaming replies into live-edited
messages.

Node ≥ 22, strict TS ESM (`NodeNext`, `noUncheckedIndexedAccess`); `remote/` is Go. Released as
GitHub tarballs (not npm). Formerly `agent-anywhere` (<2.0.0) and `talkcode` (<3.0.0).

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
| `plugins/iteration/` | bundled iteration plugin (Go, pure-Go SQLite, embedded webview; built into `dist/gateway-plugins/iteration/`) |
| `sdk/`, `protocol/` | gateway plugin SDKs (Go, TypeScript, webview) and `protocol/gateway-plugins/` specs |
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
- **No domain business logic in the gateway:** domain workflows (e.g. iterations) live in plugins
  (`plugins/iteration/`), not `src/daemon/`; when a capability is missing, add a generic gateway
  interface and update Go and TypeScript SDKs together.

## Conventions

**Comments are minimal.** Default none; 1–3 lines only for silent-breakage guards (upstream
bug/quirk with source, date, and contract test; security boundary; cross-file contract). Put
rationale/measurements in commit messages and resulting rules in the module README (one paragraph).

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

**Nothing of the gateway's in the agent's prompt.** Agents read only user text—no gateway preamble,
reminders, or instructions; capabilities arrive via harness MCP tools and a skill. Operator-approved
exceptions (sub-agent update cards, failed-turn notice, `--forward`, review loop, waking bash task,
cross-session messages, `connect` project context, iteration agent messages, post-clear main-topic
status) are listed in `src/daemon/README.md`; adding one requires operator approval.

**Compaction is the harness's.** The harness and adapter decide when/whether/how to compact; the
gateway only displays what they report and never triggers, times, or configures it (sole legacy
exception: agy's `contextBudget`).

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
   `daemon/iterate-git.ts`, `remote/relay.go`, `remote/proc.go`). ssh is pinned (`-F none`,
   gateway key/known_hosts, strict host key check, host certs refused). The helper opens no
   unsolicited port; relays bind 127.0.0.1 only, forward to named upstreams without adding
   credentials (`daemon/relay.ts`), and `connect` agents connect only to their configured address.
   Host agents bridge only `isBridgedCommand` (never `start`/`setup`/admin) with full token check.
   Gateway-host scheduled commands are registered only by a person or local agent (never host agent
   or external MCP) without gateway secrets. `pod.yaml` is never `${VAR}`-expanded; agents are
   `<id>@<host>`; host keys are operator-supplied, never fetched; ssh mesh joins only via `peer:`.
6. **No sub-agent starts without the person** (`daemon/delegation.ts`) unless `delegation.confirm`
   is lowered. Start is a button (full task shown; typed replies never count); `SWITCH_DEPTH` (2)
   still asks under `'first'`; no reverse command changes the setting; conversations act only on
   their own children (`Delegation.child`). Built-in iteration (`daemon/iterate-service.ts`,
   2026-12-23) is one exception: Start on its page authorizes its chosen agents; their sub-agents
   wait on the card; external work reaches only the main topic (`IterateService.notHeard`, tap-free
   only in a person's turn); accept/end/delete/direction/routines/`ScheduleTask.iterate` stay on
   the page (except `delegation.confirm: false`, see §6). `daemon/iterate-asked.ts` (2026-12-25)
   lets an asked agent new/set/start/resume (tap-free only in a person's turn; commands and
   `verify: 'none'` need a tap; never pickers/workers/checkers/sub-agents/external callers/plugins).
   Agent config never auto-lands; `after` runs only on person-accepted work unless `afterAuto`;
   `needsCheck` decides unchecked jobs (pass needs evidence); `inPlace` is person-created only;
   main agent `mayDo` add/order/pause/cross-off non-person items, only person clears main topic.
   Plugin `grants.scope` (2026-12-29, see §6 & #12) is the other exception.
7. **The web UI POSTs only to push services** (`platform/webui/webpush.ts`). `allowedEndpoint` holds
   a subscription to HTTPS on known push services, when it is made and again before every send.
8. **Skills are read by every agent** (`daemon/skills-store.ts`, `daemon/review.ts`,
   `daemon/review-run.ts`, `daemon/skills-repo.ts`). Writes go only through `createSkill`,
   `patchSkill`, or `writeSkillFile` (validated, version-checked, committed). Auto-review uses only
   those calls, drops/logs failures without bypassing checks, never edits `fleetherd-resident`, has
   no write route, and never approves/prompts permission requests. agy never gets
   `--dangerously-skip-permissions` (`AGY_NO_TOOLS` must cover every permission class). Invalid
   `skills.repo` pulls are not delivered; repo access uses the pinned key (as in 5), no force-push.
9. **The file window** (`daemon/file-reach.ts`, `daemon/file-panel.ts`, `platform/webui/server.ts`)
   is off by default (404 on every route). Daemon alone decides reach: `..` escape refused, roots
   never renamed/deleted, symlinks followed on purpose. Writes/uploads go through
   `Workspace.writeFile` with version check (overridden only by `force`, logged, not locking);
   uploads expect no existing file and cap size before/during read; downloads are attachments. No
   unchecked write route, raw-MIME serving, second root rule, or page-side reach check.
10. **The instruction editor** (`daemon/instructions-panel.ts`, `daemon/harness/index.ts`
    `harnessSources`) is off by default. Reach is fixed by daemon: gateway files by
    `isInstructionLayer`, host files by what that harness reads now; delivered copies are never
    written. No free-path route, version-skipping write, or harness rule outside `harnessSources`.
11. **The external MCP entrance** (`daemon/external-mcp.ts`, `daemon/external-calls.ts`,
    `ipc/external-tools.ts`) is off without `mcp:`. Per-caller env tokens (≥24 chars, distinct from
    web UI secret, constant-time compare) and no `Origin` header. Untrusted callers only read and
    propose sub-tasks. Proposals from caller-opened topics always wait on the card; only trusted
    callers in hosted `agents:` topics follow `delegation.confirm`. Scope is own topics (≤
    `MAX_TOPICS_PER_CALLER`) and `agents:`; foreign/missing topics give the same refusal; file fetch
    is limited to files shown in web UI. No turn runs in coordination topics (`COORDINATION_WRITE_ACTIONS`
    only). Never share web UI credentials/port or give untrusted callers write/auto-start tools.
12. **Web UI & gateway plugins** (`platform/webui/plugins/`, `daemon/plugins/`) are unsandboxed,
    off by default, `config.yaml`-only (`id:` bundled or `path:`; `doctor` warns; no UI/RPC/MCP
    install/enable). Forbidden roots (`files.roots`, agent `cwd`/home, symlinks) are rejected on
    load (bundled `id:` included, manifest `id` must match), `/reload`, and restart. Web UI plugins
    prefix sends with `[plugin:<id>]`, serve manifest files behind login/same-origin, match
    `/api/plugins/` last. Gateway plugins run as separate OS-account processes with minimal
    allowlisted env (no proxy/`NODE_OPTIONS`/`${VAR}`/tokens); identity is connection-bound (minted
    `context`, transport errors rewritten); capabilities/services follow manifest `uses` (providers
    do per-resource auth); data in `<configDir>/plugin-data/<id>/{kv,files,log,operations}/`
    (`0700`/`0600`, no symlinks), settings in `plugin-settings.json` (`0600`), secrets only as
    `{"$env":...}` (redacted); 4 `GUARDED` management routes under `/api/gateway-plugins*` before
    `/api/plugins/`, plus session-bound sandboxed views (CSP `connect-src 'none'`). `grants.scope`
    pre-authorizes work sessions/`workspace.*` via human `gsg:` card or `views.call` single-use
    `approvalToken` (`deploy` excluded, never overrides `permissions: ask`; out-of-scope falls back
    to `ptp:` card; only `bound` tools auto-allow). `workspace.*` enforces real-path roots (no
    `.git` internals), command grants, strict `GIT_OPTIONS` allowlists, and branch-grant ref writes.
    `triggers.manage` fires only to owning `pluginId` (no gateway commands, off when disabled).
    `topics.manage` isolates ownership, persists human takeover/pause-all (`ptc:`), and guards
    visibility/reset; `agents.health` is read-only without account/credential leaks.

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

**Do not stop at "the change is written".** Carry verified work as far as you can and state where
you stopped.

- Docs- and tests-only changes: commit and push, no release.
- A code change takes a new version number, in three steps, each once the one before it is green:
  1. `npm run release -- X.Y.Z --push`
  2. in the `uniagent` repository, `gh workflow run bump-fleetherd.yml -f version=X.Y.Z`
  3. on the gateway host, `fleetherd update`, exactly as it is
- Read [docs/releasing.md](docs/releasing.md) before step 1. Step 3 restarts this conversation's
  gateway. Never `--force` or `uniagent update` unless asked.
- Verify before releasing; after step 3, check `fleetherd status` and `[handover]` lines, reporting
  the version, observations, and CI/E2E status (red holds `:latest` and blocks steps 2–3).
