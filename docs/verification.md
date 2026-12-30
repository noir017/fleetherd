# Verification

How to prove a change here works, at the cost it deserves. Contributor-facing, like `AGENTS.md`:
its [Testing](../AGENTS.md#testing) section holds the rules; this page is the runbook. Every command
below was run as written on a 4-vCPU Linux container; the times are from there (2026-12).

## 1. Environment and prerequisites

- **Node 22** (`engines` says `>=22`; CI pins 22) and `npm ci` once.
- **Go**, a supported release (CI pins one exact version, because the binaries in a release are built
  by whatever Go builds them; `remote/go.mod` names only the oldest language version):
  `npm run test:remote`, `npm run build`, `npm run release` and
  `src/remote/remote.integration.test.ts` need it. The integration test *skips itself* without Go; the
  build does not.
- **Chromium for the E2E suite**: `npx playwright install chromium`, or set `PW_CDP_URL` (and,
  if the endpoint needs them, `PW_CDP_HEADERS` as a JSON object) to attach to a remote Chromium
  over CDP (`test/e2e/webui/fixtures.ts`). Run `npm run build:assets` first, as CI does.
- **An enclosing agent's environment.** Inside an agent session the shell carries that agent's
  `FLEETHERD_*` / `TALKCODE_*` (turn token, sockets). `vitest.global-setup.ts` and the Playwright
  config drop them, so `npx vitest run …` and `npm run test:e2e` need nothing. Everything else you
  start by hand needs them dropped, `test:remote` and `release` included — both names, because either
  is read, and a `TALKCODE_REMOTE_SOCK` makes the CLI act as a host's agent:

  env $(env | grep -oE '^(FLEETHERD|TALKCODE)_[A-Z_]+' | sed 's/^/-u /') <command>

- **umask 0022 for the Go tests.** Under `0077`, `TestEditWriteKeepsModeAndFollowsASymlink`
  (`remote/remote_test.go`) sees `0600` where it expects `0640` and fails.
- **An isolated gateway, by hand.** Copy what the E2E harness does (`test/e2e/webui/harness.ts`
  `buildIsolatedEnv` / `buildConfigYaml`): a throwaway `HOME`, `FLEETHERD_CONFIG_FILE` pointing at
  a config in it, `FLEETHERD_NO_SKILL_LINK=1`, `FLEETHERD_NO_AGY_STATUSLINE=1`, a free port, and
  secrets as `${VAR}` in the config, never literal.
- **An isolated gateway with the bundled iteration plugin.** Build the plugin first (`npm run build`
  or `node scripts/build-plugins.mjs --native` for the local arch only) so
  `dist/gateway-plugins/iteration/<platform>-<arch>/` exists. Add
  `plugins: [{ id: iteration, enabled: true }]` to the isolated config, set agent `cwd` to the
  parent directory of your demo repo, strip `FLEETHERD_*`, `TALKCODE_*` (and `CLAUDECODE*` when
  inside Claude Code), and start `node dist/cli.js start` with `HOME`, `FLEETHERD_CONFIG_FILE`,
  `FLEETHERD_NO_SKILL_LINK=1`, and `FLEETHERD_NO_AGY_STATUSLINE=1`. Wait for
  `[plugin:iteration] ready` in the log. Stop with `kill -INT <pid>` (plain `SIGTERM` waits up to
  30 min for active work) and wait for exit before removing the temp directory.
- **A HOME per test file.** `vitest.setup.ts` gives each one its own: code under test makes
  directories under the home it finds, and the suite runs on machines whose home is live.
- **What never runs locally**: `npm test` and `npm run test:coverage`. The full suite is heavy on
  shared containers and runs only in CI (`ci.yml` sharded; `coverage.yml` for coverage). `npx vitest related <files> --run` is
  allowed, but on a hub file (`types.ts`, `daemon/daemon.ts`, anything under `platform/webui/`) it
  selects most of the suite: name the test files instead.
- If your machine transparently routes `npm`/`npx` to a remote test runner, files those runs
  write (coverage, snapshots) stay remote, and tests that `skipIf` a local resource show as
  skipped. Turn the routing off for such runs.

## 2. Commands by tier

Vitest takes path *substrings*: `npx vitest run src/daemon/agent-acp` runs all 16
`agent-acp*.test.ts`, `npx vitest run src/config/` the whole directory.

**Small change** (one file or module):

npx vitest run <colocated test files>     # e.g. src/ipc/protocol.test.ts: 145 tests, ~2 s
npx eslint <changed files>                # ~2.5 s for two files
npm run typecheck                         # all four tsc projects, ~54 s

One `page.dom.*.test.ts` file takes ~8–13 s (it builds the client bundle once per worker).
A change under `remote/` adds the Go gate (~12 s):

(umask 0022; env $(env | grep -oE '^(FLEETHERD|TALKCODE)_[A-Z_]+' | sed 's/^/-u /') npm run test:remote)
(cd remote && go test -count=1 -run '<TestName>' ./...)   # one Go test

**Core change** (daemon, IPC, harnesses, web UI server or client): the small tier, plus the
module's neighbours from the [index](#4-module-index), plus the E2E spec for the area:

npm run build:assets
npx playwright test -c test/e2e/webui/playwright.config.ts smoke.spec.ts   # 4 tests, ~22 s

Specs live in `test/e2e/webui/` (`smoke`, `workbench`, `topic-window`, `split-topics`, `dock`, `side-widths`,
`plugins`, `gateway-plugins`, `gateway-collab-plugins`, `i18n-extras`, `wb2-*`); the whole suite is `npm run test:e2e` (one worker). A change to
`src/remote/` also runs `npx vitest run src/remote/` with Go installed (33 tests, ~32 s).

**Gateway plugins and SDKs** (`src/daemon/plugins/`, `sdk/`, `examples/gateway-*`, `protocol/gateway-plugins/`):
these scripts strip `FLEETHERD_*` and `TALKCODE_*` automatically and run outside the default `npm test` / `npm run test:coverage` project:

npm run test:sdk-go                              # sdk/go + examples/gateway-go + examples/gateway-collab-go (CGO_ENABLED=0 vet/test/build)
npm run test:sdk-ts                              # sdk/typescript + examples/gateway-typescript + examples/gateway-collab-typescript
npm run test:plugins-go                          # plugins/*/web typecheck/test/build + go vet + go test -count=1 ./...
npm run test:plugins                             # builds examples, then runs Vitest --project plugins (test/gateway-plugins/)
npm run test:plugins -- -t "scenario 2"          # run a single integration scenario (or pass collab-integration.test.ts)
npx vitest run --project plugins test/gateway-plugins/iteration-integration.test.ts   # single file under test/gateway-plugins/
npx playwright test -c test/e2e/webui/playwright.config.ts gateway-plugins.spec.ts gateway-collab-plugins.spec.ts

If you invoke `npx vitest run --project plugins` directly without building the examples first, run `node scripts/test-sdk.mjs build-examples` (or `npm run test:plugins`) so the example binaries/bundles exist.
`test/gateway-plugins/ensure-artifacts.ts` rebuilds the `plugins/iteration` binary on demand when stale or missing.

**Overnight iteration behaviour (fake clocks, no wall-clock sleep):**

(cd plugins/iteration && CGO_ENABLED=0 go test -count=1 ./internal/recovery -run 'TestOneOutageSeenByManyJobsIsSoonOver|TestANightWithEverybodyOutCostsLittle|TestASilentAgentHoldsUpOneJobAnHourAndNotAll')
(cd plugins/iteration && CGO_ENABLED=0 go test -count=1 ./internal/app -run TestNoFailureIsLeftLyingOvernight)
(cd plugins/iteration && CGO_ENABLED=0 go test -count=1 ./internal/limits -run TestTimeWindowsOvernightAndDST)

These exercise 8-hour outages, silent-agent recovery, quarter-hourly sweeps, overnight time
windows, local midnight resets, and DST transitions deterministically via injected fake clocks.
They do not cover real multi-hour LLM runs, remote-host projects, or physical mobile devices
(unverified).

**Before a release**, the gates `npm run release` itself runs, in its order:

npm run typecheck && npm run lint && \
  (umask 0022; env $(env | grep -oE '^(FLEETHERD|TALKCODE)_[A-Z_]+' | sed 's/^/-u /') npm run test:remote) && \
  npm run build
test -f dist/webui-assets/manifest.json && test -f dist/webui-assets/licenses.txt
gh run list --workflow ci.yml --limit 3          # the full suite (sharded), SDK and plugin tests, on the pushed commit
gh run list --workflow webui-e2e.yml --limit 3   # the browser tests; red in either holds `:latest` back

Then follow [releasing.md](releasing.md). Docs- and tests-only changes get no release.

## 3. Evidence

What counts as proof, and what only looks like it:

| Check | Proof | Looks green, isn't |
|---|---|---|
| Vitest | `Test Files N passed`, `Tests N passed`, exit 0, and N is the count you expected | a `skipped` count (Go-less `remote.integration.test.ts`, a missing local tool); `page.test.ts` string assertions — green through a release that rendered nothing, so client behaviour needs `page.dom.*`; jsdom's handling of `@media` and duplicate declarations ([webui README](../src/platform/webui/README.md#testing)) |
| Go | `ok  github.com/noir017/fleetherd/remote`, exit 0 | `(cached)` — always pass `-count=1` |
| Typecheck | exit 0, no output | `tsc -p tsconfig.json` alone excludes `webui/client` and `webui/codeview`; run `npm run typecheck` |
| Lint | exit 0 | `lint` tolerates 18 warnings repo-wide: read the warnings in your own files |
| E2E | `N passed`; on failure, trace and screenshot under `test-results/webui-e2e/`, report under `playwright-report/webui-e2e/` | a spec that never reached your view; assert on what is on screen |
| Running gateway | `fleetherd status` names the version; `fleetherd logs` shows `[handover] took back N of M`; log prefixes `[daemon]`, `[webui]`, `[schedule]` | checking before the update actually switched (it is detached and drains first) |

### What to test, and where

- **Worth a test**: pure functions in `core/`, the parsers and renderers in `platform/*-markdown.ts`,
  the security guards (`attachment-io.ts` SSRF checks, `ipc/protocol.ts` validation,
  `conversation-token-registry.ts`), and routing and gating decisions. A rule in
  [security-invariants.md](security-invariants.md) needs a test that fails when it is broken.
- **By hand**: Satori adapter plumbing and the live network paths. Contract tests hold what Lark, Slack
  and Telegram depend on in their adapters (`platform/profiles/*.contract.test.ts`), but no test talks
  to a chat service.
- **The web UI's client** arrives with a test. `platform/webui/page.dom.*.test.ts` (sharing
  `page.dom.test-helpers.ts`) runs the assembled bundle in jsdom — `webui/client/main.ts`, bundled the
  way the asset build bundles it (`page.test-helpers.ts`) — and `webui/client/**/*.test.ts` tests one
  feature or component. The whole `webui/client/` tree is under `client/tsconfig.json` and eslint.
- **Isolation.** Most files run with `isolate: false` (the `unit` project in `vitest.config.ts`); a new
  test that uses `vi.mock()` must be added to `ISOLATED_TESTS` there. Coverage runs switch `unit` back
  to `isolate: true`; the config says why.
- **Coverage thresholds** are enforced only where they earn their keep (`vitest.config.ts`):
  `src/core/**`, and `daemon/attachment-io.ts` and `ipc/protocol.ts` for their guards. Pure-wiring
  entry points (`cli.ts`, `types.ts`) are excluded.
- **Lint rules** are discipline, not suggestions: no `any` outside tests and no unused variables
  (`_`-prefix to opt out) are errors; `complexity ≤ 18` and `max-lines-per-function ≤ 140` are the
  warnings the count above caps.

Two pitfalls across all of the checks above:

- **A pipe eats the exit code.** `npx vitest run … | tail` reports `tail`'s. Use
  `set -o pipefail` or read `${PIPESTATUS[0]}`.
- **Load-dependent failures.** Under a busy machine some tests fail for being slow, not wrong
  (`turn-changes.test.ts` "takes one snapshot at a time per repository"; Go
  `TestANewVersionRetiresTheOldDaemonAndItsDirectory`'s 10 s limit). Run the failing test alone
  before concluding either way. Under `isolate: false` the converse also happens: a test that
  passes in a batch and fails alone (or the reverse) depends on order.

## 4. Module index

| Module | Entry | Tests | Run |
|---|---|---|---|
| Web UI room / adapter | `src/platform/webui/room.ts`, `index.ts` | `room.test.ts`, `room-needs.test.ts`, `index.test.ts` | `npx vitest run src/platform/webui/room src/platform/webui/index.test.ts` |
| Web UI HTTP | `src/platform/webui/server.ts`, `protocol.ts` | `server.test.ts`, `protocol.test.ts` | `npx vitest run src/platform/webui/server.test.ts src/platform/webui/protocol.test.ts` |
| Web UI page / client | `src/platform/webui/page.ts`, `client/main.ts` | `page.test.ts`, `page.dom.<area>.test.ts`, `client/features/<feature>/**/*.test.ts` | `npx vitest run src/platform/webui/page.dom.<area>.test.ts src/platform/webui/client/features/<feature>/` + E2E |
| Web UI strings | `src/platform/webui/client/i18n/en.ts`, `zh-CN.ts` | `client/i18n/index.test.ts`, `page.dom.i18n.test.ts` | `npx vitest run src/platform/webui/client/i18n/ src/platform/webui/page.dom.i18n.test.ts` |
| Conversation | `src/daemon/conversation.ts`, `conversation-turns.ts` | `conversation-store.test.ts`, `local-commands.test.ts`, `turn-retry.test.ts`, `session-reclaim.test.ts` | `npx vitest run src/daemon/conversation-store.test.ts src/daemon/local-commands.test.ts src/daemon/turn-retry.test.ts src/daemon/session-reclaim.test.ts` |
| Daemon / reverse commands | `src/daemon/daemon.ts` (no test of its own) | `schedule-ipc.test.ts`, `config-reload.test.ts`, `sessions-read.test.ts`, `permission-ask.test.ts` | `npx vitest run src/daemon/schedule-ipc.test.ts src/daemon/config-reload.test.ts src/daemon/sessions-read.test.ts src/daemon/permission-ask.test.ts` |
| ACP runtime | `src/daemon/agent-acp.ts` | `agent-acp*.test.ts` (16) | `npx vitest run src/daemon/agent-acp` |
| Turns | `src/daemon/turn-runner.ts` | `turn-failure.test.ts`, `turn-trigger.test.ts`, `multi-platform.test.ts` | `npx vitest run src/daemon/turn-failure.test.ts src/daemon/turn-trigger.test.ts src/daemon/multi-platform.test.ts` |
| Sub-agents | `src/daemon/delegation.ts` | `delegation.test.ts`, `delegation-registry.test.ts` | `npx vitest run src/daemon/delegation` |
| Schedules | `src/daemon/schedule-service.ts` | `schedule-service.test.ts`, `schedule-ipc.test.ts` | `npx vitest run src/daemon/schedule-service.test.ts src/daemon/schedule-ipc.test.ts` |
| Harnesses | `src/daemon/harness/<name>.ts` | `harness/index.test.ts`, `src/harness-seam.test.ts` | `npx vitest run src/daemon/harness/ src/harness-seam.test.ts` |
| IPC | `src/ipc/commands.ts`, `protocol.ts`, `external-tools.ts` | colocated `*.test.ts` | `npx vitest run src/ipc/` |
| Config | `src/config/schema.ts`, `load.ts` | `src/config/*.test.ts` (13) | `npx vitest run src/config/` |
| Attachments (SSRF) | `src/daemon/attachment-io.ts` | `attachment-io.test.ts` (isolated project) | `npx vitest run src/daemon/attachment-io.test.ts` |
| Remote, gateway side | `src/remote/link.ts` | `remote.test.ts`, `remote.integration.test.ts` (Go) | `npx vitest run src/remote/` |
| Remote, host side (Go) | `remote/*.go` | `remote/*_test.go` | `npm run test:remote` (see tier 1 for env and umask) |
| History | `src/history/store.ts` | `src/history/*.test.ts` | `npx vitest run src/history/` |
| Gateway plugins | `src/daemon/plugins/supervisor.ts`, `plugins/iteration/`, `sdk/` | `src/daemon/plugins/*.test.ts`, `plugins/iteration/**/*_test.go`, `test/gateway-plugins/*.test.ts` | `npx vitest run src/daemon/plugins/` + `npm run test:plugins-go` / `test:sdk-go` / `test:sdk-ts` / `test:plugins` |
| Release scripts | `scripts/*.mjs` | `scripts/*.test.mjs` | `npx vitest run scripts/` |

## 5. Cleanup

- **Processes.** Kill what you started by its pid (`kill <pid>`). Never `pkill -f <word>`: it
  matches its own shell (exit 144, nothing after it runs) and every other gateway on the machine.
  To find yours, `pgrep -af '[d]ist/cli.js start'` (or `'[s]rc/cli.ts start'`) and pick the pid
  whose `HOME` / config is your temp directory; `readlink /proc/<pid>/cwd` showing `(deleted)`
  marks one left behind by a removed worktree. The E2E harness kills its own gateways.
- **Temp files**, by exact path, never a wildcard in `rm`. Vitest's run root (`fhv-*` under
  `os.tmpdir()`) and the E2E roots (`fleetherd-e2e-*`) are removed by the suites; after an aborted
  run, list them with `ls -d /tmp/fhv-* /tmp/fleetherd-e2e-* 2>/dev/null` (no output: clean) and
  remove each path printed. Remove any log you redirected to (`rm -f /tmp/<your-file>.log`).
- **Artefacts** (all gitignored): `test-results/webui-e2e/`, `playwright-report/webui-e2e/`,
  `coverage/`, and `remote/remote` from an in-place `go build`.
- **Ports.** E2E uses ephemeral ports. For a gateway you started, `ss -ltnp | grep ':<port>'` is
  empty afterwards.
- **Worktrees.** `git worktree remove .worktrees/<name>`, `git branch -d <branch>`,
  `git worktree prune`. Last, `git status --short` shows only what you meant to change.
