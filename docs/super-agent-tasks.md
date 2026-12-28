# Super Agent iteration backlog

English | [简体中文](zh-CN/super-agent-tasks.md)

Use with the [design](super-agent-plan.md). **80 items in one code project iteration.** A17, B35, C19 and D09 are integration checks for successive phases. These stable IDs are independent of the numbers assigned by the iteration.

## Suggested setup

- Start with one work lane and independent verification of every item. For automatic discovery, use the direction below. Open P1 first and extend the scope after each phase review. For continuous delivery across phases, change the scope to P1 through P4 and keep checking prerequisites.
- Keep existing merge approval settings. Independent work can proceed while another change awaits acceptance. Verification and landing are separate. This list grants no automatic merge, release or deployment authority.
- Read the current phase and relevant design sections. Each row lists direct prerequisites. The paths are estimates, including proposed directories. Refine them against source and include tests, docs and changelog entries. Path overlap checks cannot enforce logical dependencies.
- One row per fresh 256K context. Aim for roughly 100K to 140K on the first attempt to leave room for tools, review and rework. This is an unmeasured planning target. Where usage is unavailable, bound the work by observable outcome.
- Leave packaging, wiring and broad integration to the designated rows. Include focused tests per item. Use fixtures for unwired interfaces and leave features disabled. Simulate P2 consolidation triggers until P3 authorizes automatic starts.

## Direction

Limit discovery to P1 of docs/super-agent-tasks.md and use docs/super-agent-plan.md as the design. Select ready items in ID order up to the current queue target. Never count items picked in this round as completed. Before advancing phases confirm the previous integration check has landed. Report results and outstanding decisions at the end of the active scope.

Check open entries, earlier records and the main branch for the ID. Do not duplicate running, pending or returned jobs. Each prerequisite must have landed with working artifacts or have a demonstrable equivalent in code and tests. A commit, a pass, an item awaiting acceptance or a discarded attempt is insufficient. Pick independent work if blocked, otherwise report none with reasons. Investigate failures before retrying. Never silently skip a failed prerequisite.

Use one iterate next per row, passing the existing numeric ID for a rough entry. Keep the ID and title in what with design section, scope, inputs and outputs. Cite source evidence and gaps in evidence. State observable outcomes and constraints in done. Put independent steps, negative cases and evidence in verify. Use touches for actual repository-relative paths including tests and docs, with trailing slashes for directories. Workers need the requirements outside verify. Keep rows separate.

Check open decisions in design section 7 against source and settled choices. Ask with options for unresolved trust, authorization, configuration placement or visible behavior. Suggested defaults do not grant authority.

## Worker requirements

Follow AGENTS.md and read the relevant design and module sections. Confirm the baseline and prerequisites first. Report missing dependencies without expanding scope or declaring a blocked task unnecessary. Keep the ID in the commit subject.

Deliver one observable result, read focused source excerpts, bound output and run focused tests only. Preserve existing behavior and use test peers for future integration. Include tests, bilingual docs and changelog updates as applicable. Read affected security invariants and test refusal paths. Work and commit in the iteration copy. Do not delegate, publish, deploy, restart live services or modify live configuration.

## Verification requirements

Reproduce the item on a clean copy. Record ID, commit, steps, expected and actual results and evidence files. Use fixtures, fake clocks and isolated services. Exercise UI changes in a browser including narrow screens and reload, keeping screenshots. Follow documentation steps.

Include a relevant negative case and check final state and side effects after restarts, duplicate requests, revocation, takeover or expiry where applicable. Check existing entry points and authorization. Judge only the current row. Report missing evidence or inability to reproduce.

## P1 Plugin infrastructure (17)

| ID | Requires | Deliverable and design section | Acceptance scenario | Likely paths |
| --- | --- | --- | --- | --- |
| A01 | — | §3 Define v1 framing, cancellation, errors, deadlines and caller identity | Check valid, out-of-order, oversized and unknown-method fixtures and compatibility rules | `protocol/gateway-plugins/`, `docs/` |
| A02 | — | §3 Validate gateway manifests including entry, activation, capabilities, contributions and versions | Accept a minimal package, reject duplicate IDs, traversal, symlink escapes and unknown keys, preserve Web UI manifests | `src/config/`, `src/daemon/plugins/` |
| A03 | A02 | §3 Add opt-in local trust configuration respecting frozen settings and forbidden directories | Check disabled defaults, explicit trust, path rejection and redaction without a web enable action | `src/config/`, `src/daemon/plugins/`, `skill/references/config.md`, `docs/` |
| A04 | A01 | §3 Implement bounded stdio framing and separate logs | Exercise split, combined, malformed, oversized and incomplete frames with bounded buffering | `src/daemon/plugins/` |
| A05 | A04 | §3 Correlate bidirectional calls and clean up cancelled or expired requests | Reverse replies with equal IDs in opposite directions, duplicate, expire and disconnect without leaks | `src/daemon/plugins/` |
| A06 | A02, A05 | §3 Negotiate capabilities and bind identity to each connection | Reject impersonation, incompatible majors and missing requirements, degrade on absent optional features | `src/daemon/plugins/` |
| A07 | A01 | §3 Ship a minimal Go SDK and echo plugin with handshake, calls and shutdown | Build without CGO, run shared fixtures, cancel and close stdin to verify exit | `sdk/go/`, `examples/gateway-go/` |
| A08 | A01 | §3 Ship a minimal TypeScript SDK and echo plugin matching the Go surface | Run the same fixtures from a clean example with no private gateway imports | `sdk/typescript/`, `examples/gateway-typescript/` |
| A09 | A03, A06 | §3 Wire trusted process startup and shutdown with a minimal environment | Observe counts, environment names and exit of a fake child, checking disabled startup, tokens and orphans | `src/daemon/plugins/`, `src/daemon/daemon.ts`, `src/commands/start.ts` |
| A10 | A09 | §3 Back off, suspend and alert on repeated plugin failure | Simulate crashes and hangs with a fake clock while a second plugin stays healthy, check subscriptions on recovery | `src/daemon/plugins/` |
| A11 | A06 | §3 Expose plugin-scoped durable storage and logs | Use equal keys in two plugins, restart, interrupt a write and test isolation and redaction | `src/daemon/plugins/` |
| A12 | A06 | §3 Implement subscriptions, disposal and bounded event queues with synthetic events | Throttle a reader, replay and reconnect, verify detectable gaps, snapshot recovery and unaffected peers | `src/daemon/plugins/` |
| A13 | A11 | §3 Track operation IDs, outcomes and indeterminate writes | Race duplicate calls, lose a receipt and restart, checking no blind replay or foreign result access | `src/daemon/plugins/` |
| A14 | A03, A06, A11 | §7 Validate and reload runtime settings separately from trust and grants | Reject invalid and stale updates, apply valid changes live, refuse executable and grant changes | `src/daemon/plugins/`, `src/daemon/config-reload.ts` |
| A15 | A14 | §7 Expose authenticated plugin settings and runtime status to the Web UI | Test login, origin, unknown IDs, secret fields and stale edits, with no install or enable route | `src/platform/workbench.ts`, `src/platform/webui/`, `src/daemon/plugins/` |
| A16 | A15 | §7 Render declared settings, status and redacted logs in the workbench | Edit on desktop and narrow screens, reload, show errors and reject HTML or script injection | `src/platform/webui/client/`, `src/platform/webui/page.dom.plugins.test.ts` |
| A17 | A07, A08, A09, A10, A11, A12, A13, A16 | §8 Add a P1 integration harness covering both public SDKs | Run both examples together, verify calls, recover one failed child and reload settings, recording commands and output | `test/gateway-plugins/`, `scripts/`, `package.json`, `docs/` |

## P2 Super Agent core (35)

| ID | Requires | Deliverable and design section | Acceptance scenario | Likely paths |
| --- | --- | --- | --- | --- |
| B01 | A17 | §2 Package a disabled official Go plugin using the SDK for both targets | Cross-build amd64 and arm64 without a C toolchain, smoke-test the native binary and preserve helper builds | `plugins/super-agent/`, `scripts/`, `package.json`, `src/daemon/plugins/` |
| B02 | A17 | §4 Persist managed topic identity, ownership and session bindings | Reattach once after restart, refuse foreign claims, retain history with the plugin absent | `src/daemon/plugins/`, `src/daemon/conversation-store.ts` |
| B03 | B02 | §4 Route one managed user turn to the selected agent | Compare original text and origin, replay receipts and disconnect without duplicate or lost input | `src/daemon/plugins/`, `src/daemon/conversation.ts`, `src/daemon/conversation-turns.ts` |
| B04 | B02 | §4 Expose managed topic metadata and pin the main topic in the normal workbench | Refresh twice, filter and check one pinned row, child folding and ordinary star order | `src/platform/workbench.ts`, `src/platform/webui/` |
| B05 | B01, B03, B04 | §4 Register a single main topic and configure main and worker agents | Verify inheritance, independent override, topic continuity on switch and clear missing-capability feedback | `plugins/super-agent/`, `src/daemon/plugins/` |
| B06 | A17 | §3 Connect topic and turn changes to events and snapshots | Exercise two fake platforms, success and failure, recover gaps and check visibility | `src/daemon/plugins/`, `src/daemon/conversation-turns.ts` |
| B07 | A17 | §4 Expose paged history and incremental reads by message position | Page through a long conversation without gaps, enforce bounds and access, handle unavailable history | `src/daemon/plugins/`, `src/history/` |
| B08 | A17 | §3 Expose schedule state, recent outcomes and change events | Fail, recover and remove a task, compare snapshots and events, flag truncation and reject writes | `src/daemon/plugins/`, `src/daemon/schedule-service.ts` |
| B09 | A17 | §3 Expose iteration progress, wait reasons and events | Compare pending, blocked and ended states with the UI, reject list and review writes | `src/daemon/plugins/`, `src/daemon/iterate-service.ts` |
| B10 | B02 | §4 Deliver attributed messages through existing confirmation and queuing | Exercise busy, duplicate, loop and cancellation cases, reject protected destinations and distinguish queue from completion | `src/daemon/plugins/`, `src/daemon/cross-session.ts`, `docs/security-invariants.md` |
| B11 | B01 | §5 Add plugin-local SQLite using modernc.org/sqlite with transactional migrations | Build both targets without CGO, test initialization, repeat migration, interruption and reopen without touching gateway history | `plugins/super-agent/` |
| B12 | B11 | §5 Persist source references, follow-up state, cursors and receipts | Replay events and interrupt commits, check cursor order and no resends on unknown receipts | `plugins/super-agent/` |
| B13 | B11 | §5 Manage core notes and itemized Markdown read, write, search and archival | Test stale writes, interrupted saves, path escape, archive recovery and protected instructions | `plugins/super-agent/` |
| B14 | A06, B02 | §3 Register, call and revoke tools for bound sessions only | Check collisions, foreign sessions, plugin exit and external MCP isolation without global tool injection | `src/daemon/plugins/`, `src/ipc/`, `src/daemon/agent-acp.ts` |
| B15 | B05, B13, B14 | §5 Expose memory tools to managed main and worker sessions | Use local and simulated remote agents, verify shared notes, expired bindings and denied ordinary sessions | `plugins/super-agent/`, `src/daemon/plugins/` |
| B16 | B05, B12, B04 | §4 Start a manual temporary worker as a child topic and return its result | Verify agent choice, ordinary consent, streaming, result link and reclamation, with no launch on cancellation | `src/daemon/plugins/`, `src/daemon/delegation.ts`, `plugins/super-agent/` |
| B17 | B16 | §4 Define pause, resume, explicit takeover, handback and termination per session | Check interjection, persisted control, manual input, blocked automation and late events after termination | `src/core/`, `src/daemon/plugins/` |
| B18 | B17 | §4 Check control at enqueue and dispatch and implement pause all | Queue before takeover or global pause, resume and verify individual pauses and no stray automatic work | `src/daemon/plugins/`, `src/daemon/conversation-turns.ts` |
| B19 | B18, B04 | §4 Expose controls in ordinary topics including offline stop and takeover | Exercise controls on desktop and narrow screens, reload and compare buttons to ownership | `src/platform/webui/`, `src/platform/workbench.ts` |
| B20 | B17, B12 | §4 Schedule delayed archival independently of runtime reclamation | Advance a fake clock through immediate, delayed, changed and restarted deadlines, retaining protected states | `plugins/super-agent/`, `src/daemon/plugins/` |
| B21 | B20, B04 | §4 Expose work history, result links and reopening | Open an archived record from the pinned topic, reopen without rerunning work and check empty state | `src/platform/webui/`, `src/platform/workbench.ts`, `plugins/super-agent/` |
| B22 | B05, A14 | §5 Version instructions with proposals, human approval and rollback | Reject stale and self-approved proposals, restart and roll back, deliver only the active version | `src/daemon/plugins/`, `src/daemon/instructions-panel.ts`, `docs/security-invariants.md` |
| B23 | B22, B14 | §5 Expose proposal submission and operator diff review with editing | Submit a reason, reject, accept, edit before accepting and roll back, blocking plugin approval | `plugins/super-agent/`, `src/platform/webui/`, `src/platform/workbench.ts` |
| B24 | B06, B07, B08, B09, B12 | §4 Build a bounded incremental overview across topics, schedules and iterations | Simulate 100 topics plus schedules and iterations, read deltas, recover gaps and expose truncation | `plugins/super-agent/` |
| B25 | B24, B05, B10 | §4 Answer on demand and follow named topics with original instructions | Assign a target, restart, queue, complete and cancel, verifying evidence links and accurate status | `plugins/super-agent/` |
| B26 | B15, B16, B24 | §5 Consolidate deltas in temporary workers and checkpoint successful writes | Skip empty deltas, fail and retry without omissions or duplicate notes, using only two roles | `plugins/super-agent/` |
| B27 | B26, B18 | §5 Trigger consolidation on idle, planned replacement and recovery | Race all triggers with a fake clock, defer on takeover or pause and recover after failure | `plugins/super-agent/` |
| B28 | B03, B17 | §5 Replace an underlying session safely between turns while keeping the topic | Refuse busy and owned sessions, retain old binding on failure and history on success, never request compaction | `src/daemon/plugins/`, `src/daemon/conversation-controls.ts` |
| B29 | B27, B28 | §5 Recover short-window sessions while distinguishing native compaction, absent usage and cache expiry | Simulate 256K and unreported usage, verify bounded reads and open-work recovery without cache-triggered resets or assumed thresholds | `plugins/super-agent/` |
| B30 | B05 | §3 Register and dispose namespaced plugin commands | Register conflicting contributions, protect built-ins, reject wrong origins and remove commands on exit | `src/daemon/plugins/`, `src/core/command-translate.ts`, `src/platform/webui/client/plugins/` |
| B31 | B30, B25 | §3 Declare a report command and a follow-up action on topics | Request follow-up from a normal topic, check target, confirmation, receipt and cancellation, disable to remove menu | `plugins/super-agent/`, `src/platform/webui/client/features/topics/`, `src/platform/webui/client/plugins/` |
| B32 | B15 | §7 Show memory and archives on demand separately from instructions | Browse core and archived notes, check paging, empty and stale states, reject script injection and instruction changes | `plugins/super-agent/`, `src/platform/webui/client/`, `src/daemon/plugins/` |
| B33 | B12, B18, B20 | §4 Reconcile work IDs and reconnect running sessions after plugin restart | Disconnect before start, before receipt and after completion, preserving takeover without duplicate work or unsafe restarts | `plugins/super-agent/`, `src/daemon/plugins/` |
| B34 | B16, B24 | §5 Delegate large history analysis in bounded pages, return findings with references | Exceed the input budget, cancel and retry, verify original references and main-session input size | `plugins/super-agent/` |
| B35 | B19, B21, B23, B29, B31, B32, B33, B34 | §8 Add a restart regression and memory measurement harness for the managed flow | Assign, take over, restart and reopen an archive in isolation, recording idle and inspection memory and commands | `test/gateway-plugins/`, `test/e2e/webui/`, `docs/` |

## P3 Automation and duty (19)

| ID | Requires | Deliverable and design section | Acceptance scenario | Likely paths |
| --- | --- | --- | --- | --- |
| C01 | B35 | §6 Track activity by operator across mapped devices, including unknown state | Check multiple identities, shared devices and restart with missing data, using server time and human fallback | `src/core/`, `src/daemon/plugins/` |
| C02 | C01 | §6 Report throttled, authenticated Web UI interactions | Test click, key, touch, scroll, idle foreground and cross-origin rejection without keystroke collection or heartbeat activity | `src/platform/webui/`, `src/platform/workbench.ts` |
| C03 | C01 | §6 Count human IM activity at gateway ingress | Verify mapped user input refreshes activity while bot, schedule, plugin, external and worker events do not | `src/daemon/plugins/`, `src/daemon/daemon.ts` |
| C04 | C02, C03 | §6 Publish duty transitions from configurable inactivity | Test 30 and 60 minutes, prior inactivity, threshold edits and device return, one event per transition | `src/daemon/plugins/`, `src/core/` |
| C05 | B35 | §6 Bind standing background-start consent to plugin, work type and agent | Reject missing, rebound, mislabelled and development cases, revoke queued starts and preserve regression tests | `src/daemon/plugins/`, `src/daemon/delegation.ts`, `AGENTS.md`, `docs/security-invariants.md` |
| C06 | C05 | §6 Expose operator review and revocation of background consent | Exercise four purposes, refusal and revocation with real agent and tool scope, blocking settings-based grants | `src/platform/webui/`, `src/platform/workbench.ts` |
| C07 | B35 | §3 Schedule attributed plugin callbacks with recovery and cancellation | Restart across a trigger, unload and confirm no duplicates or arbitrary gateway commands | `src/daemon/plugins/`, `src/daemon/schedule-service.ts` |
| C08 | B35 | §7 Bound automatic concurrency, issue retries and per-topic reminders | Exercise 3 workers, 3 extra retries and 30-minute cooldown across restart and edits, excluding manual chat | `plugins/super-agent/` |
| C09 | C06, C07, C08 | §6 Connect events and scheduled inspection under start consent | Replay failures and polling, check one analysis, no calls on empty deltas and no wakes after pause or revocation | `plugins/super-agent/` |
| C10 | C04, C09 | §6 Coordinate routine questions and follow-up on duty, preserving human-only cards | Simulate stalled work and questions, check scoped coordination, takeover and refusal of operator-only answers | `plugins/super-agent/`, `src/daemon/plugins/` |
| C11 | C09 | §6 Group routine, important and urgent notices | Verify silent logs, one unread per repeated issue, existing push delivery and visible fallback | `plugins/super-agent/`, `src/platform/webui/` |
| C12 | C10, C11 | §6 Schedule briefings and deliver a handoff on return | Switch devices repeatedly, verify one report with resolved and pending links and authorized scheduled briefings | `plugins/super-agent/` |
| C13 | B35 | §6 Persist opt-in permission delegation and evaluate scope | Test worker, named and global exclusions, self-review, takeover, mandatory denials and revocation | `src/core/`, `src/daemon/plugins/` |
| C14 | C13 | §6 Add separate operator controls and preview for delegated decisions | Show off by default, exclusions, narrowing and disabling, reject scope escalation via ordinary settings | `src/platform/webui/`, `src/platform/workbench.ts` |
| C15 | C13, C04 | §6 Model ownership of one permission request with the proposed original deadline | Replay section 1, simultaneous expiry, prior absence, cancellation, return and racing answers with one winner | `src/core/`, `src/daemon/plugins/` |
| C16 | C15, C14 | §6 Connect ownership at ACP ingress preserving human cards and failure denial | Use fake ACP to reject permanent grants, handle absent options, expiry and withdrawal and preserve reviewer denials | `src/daemon/agent-acp.ts`, `src/daemon/daemon-menus.ts`, `src/daemon/plugins/`, `AGENTS.md`, `docs/security-invariants.md` |
| C17 | C16, C10 | §6 Bind structured replies to one request in the main session only | Reject wrong IDs, late or duplicate replies, impersonation and self-review, fall back when busy without forks | `src/daemon/plugins/`, `plugins/super-agent/` |
| C18 | C17 | §6 Audit decisions and synchronize original cards and duty records | Return before and after settlement, check actor, reason, timestamp, redaction, final state and late replies | `src/daemon/plugins/`, `src/platform/webui/`, `plugins/super-agent/` |
| C19 | C12, C18 | §8 Add a cross-device handoff and return regression | Replay 09:00 through 09:32, disable delegation, restart and remove push, compare cards, tool counts and report links | `test/e2e/webui/`, `test/gateway-plugins/`, `docs/` |

## P4 Plugin ecosystem (9)

| ID | Requires | Deliverable and design section | Acceptance scenario | Likely paths |
| --- | --- | --- | --- | --- |
| D01 | C19 | §3 Isolate Webview loading, origin and container | Display an example, reject resource escapes, session access and unsafe navigation, retain existing plugins | `src/platform/webui/`, `docs/security-invariants.md` |
| D02 | D01 | §3 Scope Webview messages and dispose the bridge | Exercise two instances, spoofed messages, unknown commands and disposal alongside an allowed interaction | `src/platform/webui/client/`, `test/e2e/webui/` |
| D03 | C19 | §3 Validate and stage local packages separately from activation | Try valid packages, duplicate names, forbidden roots and symlinks without activation | `src/commands/`, `src/cli.ts`, `src/config/` |
| D04 | D03 | §7 Resolve GitHub Release assets and verify source and integrity | Mock wrong targets, missing checks, tampering, oversize and unsafe extraction, leaving no residue | `src/commands/`, `test/gateway-plugins/` |
| D05 | D04 | §3 Expose operator-only install, list and update checks | Install from local and fake Release sources, list disabled packages and verify no agent, bridge or page install path | `src/cli.ts`, `src/commands/`, `src/remote/` |
| D06 | D05 | §3 Upgrade one plugin with compatibility checks and rollback | Fail startup and data compatibility, preserve the previous version, data and unaffected processes | `src/commands/`, `src/daemon/plugins/` |
| D07 | D05 | §3 Diagnose trust and compatibility and preserve data on removal | Inspect missing capability, disabled, crash and trust states, verify history and data after removal | `src/commands/`, `src/cli.ts` |
| D08 | D02, D06, D07 | §8 Ship a public-SDK example with a developer quick start | Follow the guide from scratch through setup, events, Webview, upgrade and disabling with no private imports | `examples/`, `docs/`, `test/gateway-plugins/` |
| D09 | D08 | §8 Document and rehearse operator acceptance and rollback | Use the bilingual guide in isolation, disable delegation, automation and the plugin, verify existing topics and Web UI plugins | `docs/`, `test/gateway-plugins/` |
