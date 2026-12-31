# Gateway and official plugin backlog

English | [简体中文](zh-CN/super-agent-tasks.md)

**165 items** in the [five-phase plan](plugin-roadmap.md). Keep the original 80 IDs and add 85. A01 and A02 have [protocol](gateway-plugin-protocol.md) and [manifest](gateway-plugins.md) baselines. Verify before dispatch and avoid duplicate work. IDs are independent of iteration numbers.

**Existing directions.** P1 extends through A21. D01 and D02 move to P2. B and C share P3. I forms P4. D03–D09 join retirement in P5. Use prerequisites rather than numeric order. Recheck old phase and section references. Preserve any explicit A17 cutoff in an existing direction. The revised P1 includes A18–A21.

## Suggested setup

- Start with one work lane and independent verification of every item. For automatic discovery, use the direction below. Open P1 first and extend the scope after each phase review. For continuous delivery across phases, change the scope to P1 through P4 and keep checking prerequisites.
- Keep existing merge approval settings. Independent work can proceed while another change awaits acceptance. Verification and landing are separate. This list grants no automatic merge, release or deployment authority.
- Read the current phase and relevant design sections. Each row lists direct prerequisites. The paths are estimates, including proposed directories. Refine them against source and include tests, docs and changelog entries. Path overlap checks cannot enforce logical dependencies.
- One row per fresh 256K context. Aim for roughly 100K to 140K on the first attempt to leave room for tools, review and rework. This is an unmeasured planning target. Where usage is unavailable, bound the work by observable outcome.
- Leave packaging, wiring and broad integration to the designated rows. Include focused tests per item. Use fixtures for unwired interfaces and leave features disabled. Simulate B consolidation until group C authorizes starts. Hand P5 to verified new tooling or an independent operator. Legacy iterations cannot retire themselves.

## Direction

Limit discovery to P1 of docs/super-agent-tasks.md and use docs/plugin-roadmap.md plus the design named in each table. Select ready items in table order up to the current queue target. Never count items picked in this round as completed. Before advancing phases confirm the previous integration check has landed. Report results and outstanding decisions at the end of the active scope.

Check open entries, earlier records and the main branch for the ID. Do not duplicate running, pending or returned jobs. Each prerequisite must have landed with working artifacts or have a demonstrable equivalent in code and tests. A commit, a pass, an item awaiting acceptance or a discarded attempt is insufficient. Pick independent work if blocked, otherwise report none with reasons. Investigate failures before retrying. Never silently skip a failed prerequisite.

Use one iterate next per row, passing the existing numeric ID for a rough entry. Keep the ID and title in what with design section, scope, inputs and outputs. Cite source evidence and gaps in evidence. State observable outcomes and constraints in done. Put independent steps, negative cases and evidence in verify. Use touches for actual repository-relative paths including tests and docs, with trailing slashes for directories. Workers need the requirements outside verify. Keep rows separate.

Check open decisions in the relevant design against source and settled choices. Ask with options for unresolved trust, authorization, configuration placement or visible behavior. Suggested defaults do not grant authority.

## Worker requirements

Follow AGENTS.md and read the relevant design and module sections. Confirm the baseline and prerequisites first. Report missing dependencies without expanding scope or declaring a blocked task unnecessary. Keep the ID in the commit subject.

Deliver one observable result, read focused source excerpts, bound output and run focused tests only. Preserve existing behavior and use test peers for future integration. Include tests, bilingual docs and changelog updates as applicable. Read affected security invariants and test refusal paths. Work and commit in the iteration copy. Do not delegate, publish, deploy, restart live services or modify live configuration.

## Verification requirements

Reproduce the item on a clean copy. Record ID, commit, steps, expected and actual results and evidence files. Use fixtures, fake clocks and isolated services. Exercise UI changes in a browser including narrow screens and reload, keeping screenshots. Follow documentation steps.

Include a relevant negative case and check final state and side effects after restarts, duplicate requests, revocation, takeover or expiry where applicable. Check existing entry points and authorization. Judge only the current row. Report missing evidence or inability to reproduce.

Each section identifies the design for § references. Include focused tests and update both SDK contract fixtures for new capabilities. These rows refer to the [gateway architecture](gateway-plugin-plan.md). All others refer to the design for that phase.

- P2 exceptions are D01, D02, R01–R03 and R12
- P5 exceptions are D03–D09

## P1 Plugin infrastructure (21)

[Design](gateway-plugin-plan.md) · Phase acceptance A21

| ID | Status | Requires | Deliverable and design section | Acceptance scenario | Likely paths |
| --- | --- | --- | --- | --- | --- |
| A01 | Done | — | §3 Define v1 framing, cancellation, errors, deadlines and caller identity | Check valid, out-of-order, oversized and unknown-method fixtures and compatibility rules | `protocol/gateway-plugins/`, `docs/` |
| A02 | Done | — | §2 Validate gateway manifests including entry, activation, capabilities, contributions and versions | Accept a minimal package, reject duplicate IDs, traversal, symlink escapes and unknown keys, preserve Web UI manifests | `src/daemon/plugins/manifest.ts` |
| A03 | Done | A02 | §2 Add opt-in local trust configuration respecting frozen settings and forbidden directories | Check disabled defaults, explicit trust, path rejection and redaction without a web enable action | `src/config/`, `src/daemon/plugins/`, `skill/references/config.md`, `docs/` |
| A04 | Done | A01 | §3 Implement bounded stdio framing and separate logs | Exercise split, combined, malformed, oversized and incomplete frames with bounded buffering | `src/daemon/plugins/` |
| A05 | Done | A04 | §3 Correlate bidirectional calls and clean up cancelled or expired requests | Reverse replies with equal IDs in opposite directions, duplicate, expire and disconnect without leaks | `src/daemon/plugins/` |
| A06 | Done | A02, A05 | §3 Negotiate capabilities and bind identity to each connection | Reject impersonation, incompatible majors and missing requirements, degrade on absent optional features | `src/daemon/plugins/` |
| A07 | Done | A01 | §3 Ship a minimal Go SDK and echo plugin with handshake, calls and shutdown | Build without CGO, run shared fixtures, cancel and close stdin to verify exit | `sdk/go/`, `examples/gateway-go/` |
| A08 | Done | A01 | §3 Ship a minimal TypeScript SDK and echo plugin matching the Go surface | Run the same fixtures from a clean example with no private gateway imports | `sdk/typescript/`, `examples/gateway-typescript/` |
| A09 | Done | A03, A06 | §2 Wire trusted process startup and shutdown with a minimal environment | Observe counts, environment names and exit of a fake child, checking disabled startup, tokens and orphans | `src/daemon/plugins/`, `src/daemon/daemon.ts`, `src/commands/start.ts` |
| A10 | Done | A09 | §2 Back off, suspend and alert on repeated plugin failure | Simulate crashes and hangs with a fake clock while a second plugin stays healthy, check subscriptions on recovery | `src/daemon/plugins/` |
| A11 | Done | A06 | §2 Expose plugin-scoped durable storage and logs | Use equal keys in two plugins, restart, interrupt a write and test isolation and redaction | `src/daemon/plugins/` |
| A12 | Done | A06 | §3 Implement subscriptions, disposal and bounded event queues with synthetic events | Throttle a reader, replay and reconnect, verify detectable gaps, snapshot recovery and unaffected peers | `src/daemon/plugins/` |
| A13 | Done | A11 | §3 Track operation IDs, outcomes and indeterminate writes | Race duplicate calls, lose a receipt and restart, checking no blind replay or foreign result access | `src/daemon/plugins/` |
| A14 | Done | A03, A06, A11 | §2 Validate and reload runtime settings separately from trust and grants | Reject invalid and stale updates, apply valid changes live, refuse executable and grant changes | `src/daemon/plugins/`, `src/daemon/config-reload.ts` |
| A15 | Done | A14 | §2 Expose authenticated plugin settings and runtime status to the Web UI | Test login, origin, unknown IDs, secret fields and stale edits, with no install or enable route | `src/platform/workbench.ts`, `src/platform/webui/`, `src/daemon/plugins/` |
| A16 | Done | A15 | §6 Render declared settings, status and redacted logs in the workbench | Edit on desktop and narrow screens, reload, show errors and reject HTML or script injection | `src/platform/webui/client/`, `src/platform/webui/page.dom.plugins.test.ts` |
| A17 | Done | A07, A08, A09, A10, A11, A12, A13, A16 | §3 Add a P1 integration harness covering both public SDKs | Run both examples together, verify calls, recover one failed child and reload settings, recording commands and output | `test/gateway-plugins/`, `scripts/`, `package.json`, `docs/` |
| A18 | Done | A17 | §5 Discover service versions, actions and events | Disable, collide and mismatch versions with diagnostics | `src/daemon/plugins/`, `sdk/` |
| A19 | Done | A18 | §5 Route attributed calls with grants and deadlines | Reject spoofing, recursion and queued revoked calls, deduplicate writes | `src/daemon/plugins/`, `sdk/` |
| A20 | Done | A18 | §5 Route scoped subscriptions and snapshots | Allow one of two subscribers and replay gaps without leaks | `src/daemon/plugins/`, `sdk/` |
| A21 | Done | A19, A20 | §5 Test inter-plugin cooperation across SDKs | Restart provider, rediscover and reconcile a lost receipt | `test/gateway-plugins/`, `test/e2e/webui/` |

## P2 Webviews and Browser (27)

**The items still not done here are superseded** by [fleetherd-browsermux](https://github.com/noir017/fleetherd-browsermux) (2026-12-31).

[Design](browser-plugin-plan.md) · Phase acceptance R25

| ID | Status | Requires | Deliverable and design section | Acceptance scenario | Likely paths |
| --- | --- | --- | --- | --- | --- |
| D01 | Done | A21 | §6 Isolate Webview loading, origin and container | Display an example, reject resource escapes, session access and unsafe navigation, retain existing plugins | `src/platform/webui/`, `docs/security-invariants.md` |
| D02 | Done | D01 | §6 Scope Webview messages and dispose the bridge | Exercise two instances, spoofed messages, unknown commands and disposal alongside an allowed interaction | `src/platform/webui/client/`, `test/e2e/webui/` |
| R01 | Done | A21 | §6 Add declarative toolbar, sidebar, card, badge and form slots | Show fixtures, reject scripts and stale clicks after disposal | `src/platform/webui/`, `src/platform/workbench.ts` |
| R02 | Done | D02, R01 | §6 Host a right workspace, full screen and separate tabs | Retain desktop selection, default to phone full screen, reject foreign accounts | `src/platform/webui/`, `src/platform/workbench.ts` |
| R03 | Done | D02 | §6 Ship Webview SDK, themes and an embedded example | Load embedded assets offline, sync themes and ignore stale instances | `sdk/webview/`, `examples/` |
| R04 | Not done | A21 | §2 Add disabled Go browser entry and connection settings | Build both targets, open nothing by default and redact secrets | `plugins/browser/` |
| R05 | Not done | R04 | §2 Define a context registry with generation and reference counts | Share twice, reorder closes, repeat registration and replace the browser | `plugins/browser/` |
| R06 | Done | A21 | §2 Authenticate local and bridged registration by session | Check token and bridge allowlist, reject supplied topics and destinations | `src/ipc/`, `src/daemon/plugins/` |
| R07 | Not done | R05, R06 | §2 Provide wrapper adapter sample and contract tests | Simulate two topics in one directory, named sessions, eviction and absent plugin | `plugins/browser/` |
| R08 | Not done | R05, R06 | §2 Demonstrate a web driver binding its default context over ACP | Simulate sharing and account or node switches without tab binding or CAPTCHA changes | `src/daemon/agent-acp.ts`, `examples/` |
| R09 | Not done | R04 | §3 Connect directly to configured CDP targets and probe support | Reject redirected and substituted debug targets and invalid credentials | `plugins/browser/` |
| R10 | Done | A21 | §3 Expose revocable destination-bound host forwarding | Test pinned identity, wrong destination, disconnect cleanup and concurrency | `src/daemon/plugins/`, `src/remote/`, `remote/` |
| R11 | Not done | R09, R10 | §3 Connect the selected host route and recovery | Reach only selected host and prevent fallback to other targets | `plugins/browser/` |
| R12 | Done | D02 | §6 Negotiate bounded streams bound to user and view | Exercise slow clients, foreign replay, expiry and large data without breaking RPC | `src/daemon/plugins/`, `src/platform/webui/`, `sdk/webview/` |
| R13 | Not done | R05, R09, R12 | §3 Capture on demand and bound frame delivery | Start on first view, stop on last, count stale frames and clean up | `plugins/browser/` |
| R14 | Not done | R02, R03, R13 | §4 Render live frames with scaling and screenshot saving | Rotate and resize, verify display and screenshot dimensions | `plugins/browser/web/`, `plugins/browser/` |
| R15 | Not done | R14 | §4 Map keyboard, pointer, wheel and touch alongside automation | Hit a scaled target, interleave both inputs and avoid reconnect replay | `plugins/browser/web/`, `plugins/browser/` |
| R16 | Not done | R14 | §4 Implement navigation, history, reload and tab management | Create, switch and close tabs, keep valid selection and reject foreign contexts | `plugins/browser/web/`, `plugins/browser/` |
| R17 | Not done | R15 | §4 Support explicit copy and paste | No passive reads, visible denial and no content in logs | `plugins/browser/web/`, `plugins/browser/` |
| R18 | Not done | R12, R14 | §4 Upload selected files in chunks | Verify integrity, cancellation, size cap, cleanup and path refusal | `plugins/browser/` |
| R19 | Not done | R12, R14 | §4 Deliver downloads as scoped attachments | Reject unsafe names and expired access, clean up and verify downloads | `plugins/browser/` |
| R20 | Not done | R07, R08, R14 | §1 Bind topic controls and multiple browser choices | Register without opening, remove on revoke and preserve topic on switch | `plugins/browser/web/`, `plugins/browser/` |
| R21 | Done | R06 | §1 Provide session-scoped tool registration primitives | Historical milestone. For the rewrite compare tool discovery and calls locally, remotely and over external MCP, checking provenance and cleanup on exit | `src/ipc/`, `src/daemon/plugins/` |
| R22 | Not done | R20, R21 | §1 Add scoped assistance tool and message card | Open correct view, reject stale or foreign references and keep agent running | `src/ipc/`, `src/daemon/plugins/` |
| R23 | Not done | R14, R11 | §1 List sources, bindings and active pages with manual connection management | Open without a topic, distinguish admin and view grants, label sharing | `plugins/browser/web/`, `plugins/browser/` |
| R24 | Not done | R07, R08, R11 | §2 Supply runnable adapters and integration steps for both sources | Register, switch and detach with isolated wrapper and ACP peers, document tool-side wiring | `plugins/browser/` |
| R25 | Not done | R15, R16, R17, R18, R19, R22, R23, R24 | §4 Exercise both routes, both sources and browser interactions | Verify real input and revocation in isolation, separate simulated and external adapter evidence | `test/gateway-plugins/`, `test/e2e/webui/` |

## P3 Super Agent and duty (54)

[Design](super-agent-plan.md) · Phase acceptance C19

Every operation must be available through an agent. Accept any required user decision in chat. The Web UI and cards are optional. Earlier gateway and UI milestones record past progress. P3 still needs to verify that an agent can carry out the same actions.

| ID | Status | Requires | Deliverable and design section | Acceptance scenario | Likely paths |
| --- | --- | --- | --- | --- | --- |
| B01 | Not done | R25 | §2 Package a disabled official Go plugin using the SDK for both targets | Cross-build amd64 and arm64 without a C toolchain, smoke-test the native binary and preserve helper builds | `plugins/super-agent/`, `scripts/`, `package.json`, `src/daemon/plugins/` |
| B02 | Done | R25 | §4 Persist managed topic identity, ownership and session bindings | Reattach once after restart, refuse foreign claims, retain history with the plugin absent | `src/daemon/plugins/`, `src/daemon/conversation-store.ts` |
| B03 | Done | B02 | §4 Route one managed user turn to the selected agent | Compare original text and origin, replay receipts and disconnect without duplicate or lost input | `src/daemon/plugins/`, `src/daemon/conversation.ts`, `src/daemon/conversation-turns.ts` |
| B04 | Done | B02 | §4 Expose managed topic metadata and pin the main topic in the normal workbench | Refresh twice, filter and check one pinned row, child folding and ordinary star order | `src/platform/workbench.ts`, `src/platform/webui/` |
| B05 | Not done | B01, B03, B04 | §4 Register one main topic and expose plugin controls and agent and model selection for chat, duty and workers | Enable and disable from an ordinary topic. Check inherited settings, independent duty overrides, separate contexts with identical settings, topic continuity and capability feedback | `plugins/super-agent/`, `src/daemon/plugins/` |
| B06 | Not done | R25 | §3 Connect user messages and topic and turn changes to events and snapshots | Check user and automated sources, normal completion and failure on two platforms. Recover gaps from snapshots and verify visibility | `src/daemon/plugins/`, `src/daemon/conversation-turns.ts` |
| B07 | Not done | R25 | §4 Expose paged history and incremental reads by message position | Page through a long conversation without gaps, enforce bounds and access, handle unavailable history | `src/daemon/plugins/`, `src/history/` |
| B08 | Not done | R25 | §3 Expose schedule state, recent outcomes and change events | Fail, recover and remove a task, compare snapshots and events, flag truncation and reject writes | `src/daemon/plugins/`, `src/daemon/schedule-service.ts` |
| B09 | Not done | R25, B01 | §3 Read simulated iteration progress, waits and events via public services | Simulate pending, blocked and ended states, handle missing services and verify that Super Agent initiates no writes while observing. The iteration service need not check involvement levels | `plugins/super-agent/`, `test/gateway-plugins/` |
| B10 | Not done | B02, A13 | §4 Open ordinary topics on the user’s behalf and deliver assignments with cross-session attribution and queuing | Use different main and ordinary default agents. Test explicit and omitted agent choices. Use the default working directory on the default server when no server is named. Honor explicit locations. Select the folder before sending once and return a topic link. Preserve ordinary agent confirmation rules and test queues, duplicates, loops, protected targets and receipts | `plugins/super-agent/`, `src/daemon/plugins/`, `src/daemon/conversation.ts`, `src/daemon/cross-session.ts`, `docs/security-invariants.md` |
| B11 | Not done | B01 | §5 Add plugin-local SQLite using modernc.org/sqlite with transactional migrations | Build both targets without CGO, test initialization, repeat migration, interruption and reopen without touching gateway history | `plugins/super-agent/` |
| B12 | Not done | B11 | §5 Persist source references, follow-up state, cursors and receipts | Replay events and interrupt commits, check cursor order and no resends on unknown receipts | `plugins/super-agent/` |
| B13 | Not done | B11 | §5 Store a single `MEMORY.md` at the gateway and enforce its length limit | Accept a write at the limit. One character over, preserve the original and report the length and limit. Test Chinese character counts, interrupted writes and concurrent edits | `plugins/super-agent/` |
| B14 | Done | B02, R21 | §3 Extend scoped tools to managed topics with revocation on rebind | Check collisions, foreign sessions, plugin exit and equivalent external MCP access without global tool injection | `src/daemon/plugins/`, `src/ipc/`, `src/daemon/agent-acp.ts` |
| B15 | Not done | B05, B13, B14 | §5 Access `MEMORY.md` through the existing plugin channel | Read the same file locally and on a simulated remote. Allow main chat and duty edits, keep workers read-only and invalidate stale bindings | `plugins/super-agent/`, `src/daemon/plugins/` |
| B16 | Done (gateway part) | B05, B12, B04 | §4 Run distinct assignments in parallel with different agents in separate worker sessions | Dispatch two tasks autonomously. Check tool streams, progress and result links per child topic. Pause one and block its restart while the other and main chat continue. Release resources on completion | `src/daemon/plugins/`, `src/daemon/delegation.ts`, `plugins/super-agent/` |
| B17 | Done | B16 | §4 Define pause, resume, explicit takeover, handback and termination per session | Check interjection, persisted control, manual input, blocked automation and late events after termination | `src/core/`, `src/daemon/plugins/` |
| B18 | Done | B17 | §4 Check control at enqueue and dispatch and implement pause all | Queue before takeover or global pause, resume and verify individual pauses and no stray automatic work | `src/daemon/plugins/`, `src/daemon/conversation-turns.ts` |
| B19 | Done | B18, B04 | §4 Expose controls in ordinary topics including offline stop and takeover | Exercise controls on desktop and narrow screens, reload and compare buttons to ownership | `src/platform/webui/`, `src/platform/workbench.ts` |
| B20 | Not done | B17, B12 | §4 Schedule delayed archival independently of runtime reclamation | Advance a fake clock through immediate, delayed, changed and restarted deadlines, retaining protected states | `plugins/super-agent/`, `src/daemon/plugins/` |
| B21 | Not done | B20, B04 | §4 Expose work history, result links and reopening | Open an archived record from the pinned topic, reopen without rerunning work and check empty state | `src/platform/webui/`, `src/platform/workbench.ts`, `plugins/super-agent/` |
| B22 | Not done | B05, A14 | §5 Version instructions with proposals, chat confirmation and rollback | Match decisions to changes, reject stale or unconfirmed proposals and deliver only the active version after restart or rollback | `src/daemon/plugins/`, `src/daemon/instructions-panel.ts`, `docs/security-invariants.md` |
| B23 | Not done | B22, B14 | §5 Expose diff, edit and apply operations through agent tools and the Web UI | Propose with reasons, reject, accept, confirm edits and roll back in chat, checking versions against the UI | `plugins/super-agent/`, `src/platform/webui/`, `src/platform/workbench.ts` |
| B24 | Not done | B06, B07, B08, B09, B12 | §4, §6 Track per-topic check positions and provide bounded updates, last user message time per topic, activity and available background task counts | Simulate 100 topics plus schedules and iterations, read deltas and necessary excerpts, recover gaps and expose truncation. Distinguish unknown task counts from zero | `plugins/super-agent/` |
| B25 | Not done | B24, B05, B10 | §4, §6 Support on-demand reports, close follow-up and agent-managed subscriptions | Track goals and sources for user and agent selections. Topics opened for users get close follow-up by default. Keep it through intermediate turns. By default judge completion from the executing agent’s final report alone, relay the result in the main chat and end follow-up. Verify deeper checks occur only on request. Verify the topic remains usable. Inspect, change scope, subscribe and unsubscribe through tools. Test restart, queueing, completion and cancellation. Link to the original report | `plugins/super-agent/` |
| B26 | Not done | B15, B16, B24 | §5 Update `MEMORY.md` from new work records in the main chat and duty sessions | Shorten and resubmit oversized updates, reread and merge on conflict, and checkpoint only after saving. Skip empty deltas and retry without omissions or duplicates | `plugins/super-agent/` |
| B27 | Not done | B26, B18 | §5 Trigger consolidation on main session idle, planned main session replacement and recovery | Race all triggers with a fake clock, process once, skip extra runs at duty batch boundaries, defer on takeover or pause and recover after failure | `plugins/super-agent/` |
| B28 | Done | B03, B17 | §5 Replace an underlying session safely between turns while keeping the topic | Refuse busy and owned sessions, retain old binding on failure and history on success, never request compaction | `src/daemon/plugins/`, `src/daemon/conversation-controls.ts` |
| B29 | Not done | B27, B28 | §5 Recover short-window sessions while distinguishing native compaction, absent usage and cache expiry | Simulate 256K and unreported usage, verify bounded reads and open-work recovery without cache-triggered resets or assumed thresholds | `plugins/super-agent/` |
| B30 | Not done | B05 | §3 Register and dispose namespaced plugin commands | Register conflicting contributions, protect built-ins, reject wrong origins and remove commands on exit | `src/daemon/plugins/`, `src/core/command-translate.ts`, `src/platform/webui/client/plugins/` |
| B31 | Not done | B30, B25 | §3 Declare a report command and a follow-up action on topics | Request follow-up from a normal topic, check target, confirmation, receipt and cancellation, disable to remove menu | `plugins/super-agent/`, `src/platform/webui/client/features/topics/`, `src/platform/webui/client/plugins/` |
| B32 | Not done | B15 | §7 Display `MEMORY.md` on the plugin page | Check empty and populated files. Prevent script injection and changes to instructions through Markdown | `plugins/super-agent/`, `src/platform/webui/client/`, `src/daemon/plugins/` |
| B33 | Not done | B12, B18, B20 | §4 Reconcile work IDs and reconnect running sessions after plugin restart | Disconnect before start, before receipt and after completion, preserving takeover without duplicate work or unsafe restarts | `plugins/super-agent/`, `src/daemon/plugins/` |
| B34 | Not done | B16, B24 | §5 Delegate large history analysis in bounded pages, return findings with references | Exceed the input budget, cancel and retry, verify original references and main-session input size | `plugins/super-agent/` |
| B35 | Not done | B19, B21, B23, B29, B31, B32, B33, B34 | §8 Verify ordinary topics for user assignments and managed background sessions, and measure memory use | Compare agent, folder and initial task with manual creation. Continue after plugin shutdown. Test background dispatch, takeover, handback, restart and archive reopening. Record idle and inspection memory and commands | `test/gateway-plugins/`, `test/e2e/webui/`, `docs/` |
| C01 | Not done | B35 | §6 Track activity by operator across mapped devices, including unknown state | Check multiple identities, shared devices and restart with missing data, using server time and human fallback | `src/core/`, `src/daemon/plugins/` |
| C02 | Not done | C01 | §6 Report throttled, authenticated Web UI interactions | Test click, key, touch, scroll, idle foreground and cross-origin rejection without keystroke collection or heartbeat activity | `src/platform/webui/`, `src/platform/workbench.ts` |
| C03 | Not done | C01 | §6 Count human IM activity at gateway ingress | Verify mapped user input refreshes activity while bot, schedule, plugin, external and worker events do not | `src/daemon/plugins/`, `src/daemon/daemon.ts` |
| C04 | Not done | C02, C03 | §6 Publish duty transitions from configurable inactivity | Test 30 and 60 minutes, prior inactivity, threshold edits and device return, one event per transition | `src/daemon/plugins/`, `src/core/` |
| C05 | Not done | B35 | §6 Enable autonomous dispatch with Super Agent without a separate background grant | While ordinary agents require confirmation, inspect, assign development work and switch workers without extra grants. Disable to stop dispatch | `src/daemon/plugins/`, `src/daemon/delegation.ts`, `AGENTS.md`, `docs/security-invariants.md` |
| C06 | Not done | C05 | §6 Expose scheduling status and controls to agents and the Web UI | Pause, resume, take over and hand back. Compare UI and agent state without an extra grant step | `src/daemon/plugins/`, `src/platform/webui/`, `src/platform/workbench.ts` |
| C07 | Done | B35 | §3 Schedule attributed plugin callbacks with recovery and cancellation | Restart across a trigger, unload and confirm no duplicates or arbitrary gateway commands | `src/daemon/plugins/`, `src/daemon/schedule-service.ts` |
| C08 | Not done | B35 | §6, §7 Record intervention reasons, targets, actions and outcomes. Bound concurrency, retries and reminders and prevent loops | Test 3 workers, 3 extra retries and a 30-minute cooldown, reminder loops, intervention history across restart and settings changes. Exclude manual chat | `plugins/super-agent/` |
| C09 | Not done | C06, C07, C08 | §6 Filter topic, schedule and iteration events by subscription and share a deduplicated queue with checks driven by existing plugin triggers | Test defaults and overrides. Use a fake clock to check closely followed topics each turn and ordinary topics periodically for new messages. Simulate a report listing unfinished work. For normal completion, skip tool log audits and test reruns. Skip reviewed content and empty checks. Wake immediately if idle, queue while busy, drain promptly and block wakes during pause, takeover or deactivation | `plugins/super-agent/` |
| C10 | Not done | B28, C04, C09 | §6 Start a fresh duty session per batch, use work records and behavior instructions to intervene, refer questions and accept chat decisions | Repeat an issue across sessions. Check stable topic, new generation, isolated context and uninterrupted chat and workers. Simulate activity in another topic. Distinguish global activity from the last user message here and decide timing within the batch without a classification call. Let the main chat and duty agents coordinate directly through gateway messages when instructions conflict. Test reminders, repeated failures and referral of open decisions. On repeated quota failures, verify reporting only, unchanged gateway recovery and iteration fallback, and handoff only on explicit request. Check takeover, attribution and no dispatch after a stop | `plugins/super-agent/`, `src/daemon/plugins/` |
| C11 | Not done | C09 | §6 Group notices and use the duty agent’s assessment to select delivery | Verify silent routine logs, completion reports for user assignments in ordinary topics, one unread per repeated issue, urgent push and visible fallback. Notification severity has no effect on wake-up | `plugins/super-agent/`, `src/platform/webui/` |
| C12 | Not done | C10, C11 | §6 Use gateway schedules for one-time checks and recurring briefings and deliver a handoff on return | Verify one follow-up per request, rescheduling and cancellation by original task ID, authorized briefings and one handoff across devices linking resolved and pending items | `plugins/super-agent/` |
| C13 | Not done | B35 | §6 Persist delegation settings and evaluate scope, defaulting off | Test default background workers, named agents and global exclusions. With the same agent and settings, manual and delegated topic creation yield the same approval routing regardless of close follow-up. Test self-review, takeover, mandatory denials and revocation | `src/core/`, `src/daemon/plugins/` |
| C14 | Not done | C13 | §6 Expose delegated decision settings and scope preview via agents and the Web UI | Start disabled, have an agent enable delegation, edit scope and exclusions, narrow and disable it, and compare UI state | `src/daemon/plugins/`, `src/platform/webui/`, `src/platform/workbench.ts` |
| C15 | Not done | C13, C04 | §6 Model ownership of one permission request with the proposed original deadline | Replay section 1, simultaneous expiry, prior absence, cancellation, return and racing answers with one winner | `src/core/`, `src/daemon/plugins/` |
| C16 | Not done | C15, C14 | §6 Connect ACP ownership checks, chat and card responses and failure denial | Use fake ACP to reject permanent grants, handle absent options, expiry and withdrawal and preserve reviewer denials | `src/daemon/agent-acp.ts`, `src/daemon/daemon-menus.ts`, `src/daemon/plugins/`, `AGENTS.md`, `docs/security-invariants.md` |
| C17 | Not done | C16, C10 | §6 Distinguish submission of a user decision from an autonomous decision by the duty agent | Verify chat and duty attribution. Queue while busy, recheck before dispatch and refer failures to the user. Reject mismatched, late, duplicate, impersonated and self-approved decisions without spawning another agent | `src/daemon/plugins/`, `plugins/super-agent/` |
| C18 | Not done | C17 | §6 Audit decisions and synchronize original cards and duty records | Return before and after settlement, check actor, reason, timestamp, redaction, final state and late replies | `src/daemon/plugins/`, `src/platform/webui/`, `plugins/super-agent/` |
| C19 | Not done | C12, C18 | §8 Test cross-device duty handoff, return and operation entirely through chat | Replay section 1. Check that duty decisions leave chat available and late answers expire on user return. Restart and remove push. Run the section 8 flow with the UI closed and check cards, tool counts, actors and report links | `test/e2e/webui/`, `test/gateway-plugins/`, `docs/` |

## P4 Iteration plugin (46)

> **Historical record.** The statuses and acceptance scenarios below cover the archived plugin. Use the [design goals for iteration controls](iteration-plugin-plan.md) for the rewrite. Retire the separate approval requirements in I07, I14, I16, I36, I40, I42 and I45. I46 covered the archived version.

| ID | Status | Requires | Deliverable and design section | Acceptance scenario | Likely paths |
| --- | --- | --- | --- | --- | --- |
| I01 | Done | C19 | §1 Create a versioned Go entry and separate data root | Build both targets, leave legacy data untouched and default off | `plugins/iteration/` |
| I02 | Done | I01 | §3 Persist tasks, attempts, transitions and events transactionally | Interrupt writes and replay, reject stale versions | `plugins/iteration/` |
| I03 | Done | I02 | §2 Import single and bulk tasks with source and stable IDs | Deduplicate replay and identify invalid rows | `plugins/iteration/` |
| I04 | Done | I03 | §3 Validate and edit dependency graphs atomically | Reject missing, self, duplicate and cyclic edges without partial edits | `plugins/iteration/` |
| I05 | Done | I04 | §3 Compute readiness, blockers and impact of reopening | Wait for both accepted branches, allow independent work and flag reopened descendants | `plugins/iteration/` |
| I06 | Done | I02 | §3 Validate roles and select by priority | Reuse busy first choice, fall back on exhaustion and reject missing roles | `plugins/iteration/` |
| I07 | Done | I06 | §5 Scope start grants to work, candidates and purposes | Reject rebinding, foreign candidates and revoked retries, preserve confirmations | `src/daemon/plugins/`, `sdk/` |
| I08 | Done | I07 | §3 Start isolated worker sessions and correlate results | Run two tasks on one agent without shared context or duplicate results | `plugins/iteration/` |
| I09 | Done | I02 | §2 Version plans and implement three review policies | Default to initial review, stop scope changes and cancellation of operator tasks | `plugins/iteration/` |
| I10 | Done | I05, I08, I09 | §3 Claim ready tasks in stable priority order within capacity | Race wakes without double claims and keep blocked branches out of dispatch | `plugins/iteration/` |
| I11 | Done | I09, I10 | §2 Connect manager conversations, decomposition and completion checks | No unapproved starts, stop replenishing on evidence and keep unproven goals open | `plugins/iteration/` |
| I12 | Done | I11 | §2 Replenish exploratory work within direction and scope | Deduplicate, refer out-of-scope proposals and back off when empty | `plugins/iteration/` |
| I13 | Done | I09, I03 | §2 Ingest scheduled occurrences | Deduplicate across restart and ignore instructions inside reference data | `plugins/iteration/` |
| I14 | Done | I09, I03 | §2 Accept authorized external agent and plugin intake | Retain origin, reject impersonation, duplicates and revoked dispatch | `plugins/iteration/` |
| I15 | Done | I01 | §4 Expose scoped local and remote workspace handles | Reject wrong host, escape, stale writes and unauthorized roots | `src/daemon/plugins/`, `src/remote/`, `remote/` |
| I16 | Done | I15 | §4 Run authorized setup, checks and follow-up commands | Reapprove changed commands, retain cancellation receipts, protect secrets and separate deployment | `src/daemon/plugins/`, `src/remote/`, `remote/` |
| I17 | Done | I10, I15 | §4 Schedule shared workspaces with in-place warnings | Verify serial default, explicit concurrency and refusal warning | `plugins/iteration/` |
| I18 | Done | I10, I15 | §4 Allocate independent task directories and preserve outputs | Keep same-name outputs separate and readable after cleanup | `plugins/iteration/` |
| I19 | Done | I16 | §4 Create and retire worktrees through workspace APIs | Isolate parallel bases and preserve operator files and other tasks | `sdk/go/`, `plugins/iteration/` |
| I20 | Done | I19, I10 | §4 Record commits, change scope and base | Prevent direct acceptance on drift or scope escape and keep rework state | `plugins/iteration/` |
| I21 | Done | I02, I15 | §4 Define artifact manifests, stable references and versions | Exercise files, directories, commits and links, flag replacement and loss | `sdk/go/`, `plugins/iteration/` |
| I22 | Done | I21, I05 | §4 Deliver accepted direct prerequisite summaries | Pass two summaries and references, reject stale and foreign access | `plugins/iteration/` |
| I23 | Done | I08, I21 | §5 Implement all, selective and exempt verification | Honor operator requirements over manager hints and distinguish exemptions | `plugins/iteration/` |
| I24 | Done | I23 | §5 Start clean reviews and check evidence and revision | Show criteria and output, reject absent evidence and stale revisions | `plugins/iteration/` |
| I25 | Done | I24 | §5 Apply three acceptance modes and referrals | Hold conflicts between paths, types, flags, natural language and referrals | `plugins/iteration/` |
| I26 | Done | I25, I20 | §4 Serialize pre-merge checks and versioned landing | Race two jobs on one branch, block successors on failed checks or conflict | `plugins/iteration/` |
| I27 | Done | I25, I17, I18, I22 | §5 Connect non-Git acceptance and dependent wake-up | Hold pending work and wake once with the accepted revision | `plugins/iteration/` |
| I28 | Done | I08 | §6 Classify transient failures and reconcile unknown actions | Lose a receipt after commit, reconcile or escalate without replay | `plugins/iteration/` |
| I29 | Done | I28, I21 | §6 Transfer work with state and wait on exhaustion | Inspect workspace first, exhaust all candidates and resume once on recovery | `plugins/iteration/` |
| I30 | Done | I24, I28 | §6 Bound rework, manager intervention and escalation | Test defaults of 3 plus 1, overrides, no manager and independent branches | `plugins/iteration/` |
| I31 | Done | I10 | §6 Enforce work windows, deadlines and count limits by timezone | Check midnight, restart and boundary behavior while active tasks finish | `plugins/iteration/` |
| I32 | Done | I31 | §6 Track daily tokens and quota floors | Flag missing usage, record overshoot and resume next period | `plugins/iteration/` |
| I33 | Done | I32, I12, I13 | §6 Compose four presets and stop conditions | Test list completion, goal evidence, resident wake and exploration refill | `plugins/iteration/` |
| I34 | Done | I10, I28 | §6 Implement drain, interrupt, resume and termination | Hold queued starts, reconcile before resume and prevent revival | `plugins/iteration/` |
| I35 | Done | I34, I29, I30 | §6 Reconcile restarts and fence stale attempts | Interrupt handoff, delay old results and replay events without repeated execution | `plugins/iteration/` |
| I36 | Done | I07, I34 | §5 Connect gateway permission cards and duty handling | Test online, authorized duty, expiry and mandatory refusal, deny manager approval | `plugins/iteration/` |
| I37 | Done | C19 | §7 Extract Go memory helpers preserving Super Agent behavior | Repeat memory tests and isolate equal note names in two stores | `sdk/go/`, `plugins/super-agent/` |
| I38 | Done | I37, I06 | §7 Store editable per-iteration memory and provenance | Reject stale edits and keep grants and direction independent | `plugins/iteration/` |
| I39 | Done | I38, I33, I30 | §7 Coalesce review triggers and report plan suggestions | Combine 10 tasks, 6 hours, anomaly and manual triggers, disable automatic calls | `plugins/iteration/` |
| I40 | Done | I14, I34, I35 | §7 Publish progress, events and three collaboration grants | Check reads, writes, drafts, resume and revocation, enforce operator restrictions | `plugins/iteration/` |
| I41 | Not done | I40, I39 | §7 Connect Super Agent to the real iteration provider | In Observe, Super Agent leaves the queue unchanged while an ordinary agent can add a task. Switching levels affects only Super Agent. Iteration runs independently when it is off | `plugins/super-agent/`, `plugins/iteration/` |
| I42 | Done | I33, I07, I09 | §2 Build preset, role and start grant previews | Edit four presets, validate optional manager and refuse unapproved starts | `plugins/iteration/web/` |
| I43 | Done | I42, I05, I34 | §3 Render board, graph, review diffs and pause actions | Inspect blocking chain on mobile, reject cycles and stale decisions, reload | `plugins/iteration/web/` |
| I44 | Done | I27, I26 | §4 Expose artifact preview, download, evidence and acceptance | Reject stale downloads, distinguish exempt and missing work, hold pending results | `plugins/iteration/web/` |
| I45 | Done | I38, I40, I36 | §7 Show memory, history, collaboration grants and decisions | Switch without leaks, revoke immediately and link back to original cards | `plugins/iteration/web/` |
| I46 | Failed; issues fixed, not re-verified independently | I43, I44, I45, I41, I35, I36 | §8 Replay overnight work and certify standalone Iteration | Test handoff, rework, acceptance holds and draining, repeat standalone and preserve legacy data | `test/gateway-plugins/`, `test/e2e/webui/` |

## P5 Retirement and ecosystem (17)

[Design](plugin-roadmap.md) · Phase acceptance D09

| ID | Status | Requires | Deliverable and design section | Acceptance scenario | Likely paths |
| --- | --- | --- | --- | --- | --- |
| D03 | Not done | I46 | §7 Validate and stage local packages separately from activation | Try valid packages, duplicate names, forbidden roots and symlinks without activation | `src/commands/`, `src/cli.ts`, `src/config/` |
| D04 | Not done | D03 | §7 Resolve GitHub Release assets and verify source and integrity | Mock wrong targets, missing checks, tampering, oversize and unsafe extraction, leaving no residue | `src/commands/`, `test/gateway-plugins/` |
| D05 | Not done | D04 | §7 Expose local install, list and update checks | Install and list from local and mock Release sources. Delegate Super Agent installation and activation to an authorized agent. Keep installation off the bridge and page | `src/cli.ts`, `src/commands/`, `src/remote/` |
| D06 | Not done | D05 | §7 Upgrade one plugin with compatibility checks and rollback | Fail startup and data compatibility, preserve the previous version, data and unaffected processes | `src/commands/`, `src/daemon/plugins/` |
| D07 | Not done | D05 | §7 Diagnose trust and compatibility and preserve data on removal | Inspect missing capability, disabled, crash and trust states, verify history and data after removal | `src/commands/`, `src/cli.ts` |
| D08 | Not done | D02, D06, D07 | §7 Ship a public-SDK example with a developer quick start | Follow the guide from scratch through setup, events, Webview, upgrade and disabling with no private imports | `examples/`, `docs/`, `test/gateway-plugins/` |
| F01 | Not done | I46 | §3 Inventory legacy state and verify backups read-only | Restore fixtures with active work, schedules, evidence and unmerged commits | `src/daemon/`, `src/ipc/`, `docs/` |
| F02 | Not done | F01 | §3 Rehearse drain, ownership handoff and rollback | Abort if busy or restore fails, with no import, double dispatch or live cutover | `src/daemon/`, `src/ipc/`, `docs/` |
| F03 | Not done | F02 | §3 Retire legacy list commands, agent tools and bridge entries | Explain retirement, preserve unrelated reverse commands and permission checks | `src/daemon/`, `src/ipc/`, `docs/` |
| F04 | Not done | F02 | §3 Retire legacy panels, routes and client assets | Explain old entry points, gate new views on activation and test the workbench | `src/platform/webui/`, `src/platform/workbench.ts` |
| F05 | Not done | F03, F04 | §3 Remove legacy schedule and cross-session coupling | Prevent rerouting legacy targets, protect restricted topics and diagnose timers | `src/daemon/`, `src/ipc/`, `docs/` |
| F06 | Not done | F05 | §3 Remove legacy daemon wiring and execution modules | Leave old storage unopened, exercise ordinary turns and verify permission and file guards | `src/daemon/`, `src/ipc/`, `docs/` |
| F07 | Not done | F06 | §3 Remove legacy reducers, configuration coupling and unused text | Diagnose old settings without activation, test layers and bilingual entry points | `src/core/`, `src/config/`, `docs/` |
| F08 | Not done | D06, I46 | §4 Build full, slim and per-plugin assets | Check manifests, disabled defaults, no CGO and slim startup on both targets | `scripts/`, `.github/workflows/` |
| F09 | Not done | F08 | §4 Test bundled versus independent upgrades and rollback | Preserve chosen versions, diagnose conflicts and restore packages and data | `scripts/`, `.github/workflows/` |
| F10 | Not done | F07, F09, D08 | §4 Regress combinations, individual disable and slim installs | Supervise without Iteration, dispatch without supervision and chat without Browser | `test/gateway-plugins/`, `test/e2e/webui/` |
| D09 | Not done | F10 | §7 Publish bilingual operations, retirement, acceptance and rollback guides | Use the bilingual guide in isolation, disable delegation, automation and the plugin, verify existing topics and Web UI plugins | `docs/`, `test/gateway-plugins/` |
