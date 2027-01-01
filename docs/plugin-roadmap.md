# Delivery plan for the gateway and three official plugins

English | [简体中文](zh-CN/plugin-roadmap.md)

**Start here.** This plan organizes development and acceptance. It grants no authority to launch live work, migrate data or release. See [Web UI plugins](webui-plugins.md) and [Iterations](iterations.md) for current behavior. The [actionable backlog](super-agent-tasks.md) covers 117 items, including six Super Agent deliverables. A01 and A02 have protocol and manifest baselines. Verify progress against main and tests.

## 1. Reading order

| Design | What to check first |
| --- | --- |
| [Gateway architecture](gateway-plugin-plan.md) | Ownership, protocol, grants, SDKs, UI and distribution |
| [Iteration](iteration-plugin-plan.md) | Unattended dispatch, dependencies, artifacts, workspaces, recovery and acceptance |
| [Browser](browser-plugin-plan.md) | One context model, shared input, direct and forwarded routes, adapters |
| [Super Agent](super-agent-plan.md) | Global follow-up, duty transitions, delegated permissions and collaboration |

All three plugins run as independent Go processes. Phase order governs development and verification only: Iteration moved ahead of Browser and Super Agent, while operators can enable Iteration alone without Super Agent (collaboration via `I41` is implemented in S05). Demonstrate new host interfaces with examples independent of official application logic.

## 2. Five phases

The table below reflects the current delivery order (Iteration before Browser and Super Agent); original phase labels (`P2`–`P4`) are kept to match the [backlog](super-agent-tasks.md).

| Phase | Items | Status | Entry condition | Acceptance and delivery |
| --- | ---: | --- | --- | --- |
| P1 Infrastructure | 21 | Done | [Wire contract](gateway-plugin-protocol.md) and [manifest](gateway-plugins.md) | A17 verifies both SDKs and isolated recovery. A21 verifies discovery, calls, events, revocation and reconciliation |
| Iteration (originally P4) | 46 | Code landed (`I01`–`I45` done, with `I41` completed in S05; `I46` failed, issues fixed, not re-verified independently) | A21 plus shared host/Webview items (`D01`–`D02`, `R01`–`R03`, `R06`, `R10`, `R12`, `R21`, managed topics and triggers) | I46 runs overnight work, blocked branches, handoff, permissions and manual acceptance with and without Super Agent |
| Browser (originally P2) | 27 | Shared host/Webview items done (`D01`–`D02`, `R01`–`R03`, `R06`, `R10`, `R12`, `R21`); the plugin itself moved to [its own repository](https://github.com/noir017/fleetherd-browsermux) on 2026-12-31 with a new design | A21 | Complete isolated Webviews in D01 and D02 before connecting the live UI. R25 verifies two routes, shared and separate contexts, both tools, concurrent input, mobile and files |
| Super Agent (originally P3) | 6 | Implemented, disabled by default (`S01`–`S06` done, including `I41`) | A21 | S01–S03 cover chat controls, assignments and parallel work. S04 adds duty. S05 covers I41 through ordinary agent commands and tests a simulated source. S06 checks offline delegation, handback and recovery |
| P5 Retirement and ecosystem | 17 | Legacy retirement done (`F01`–`F02` skipped with operator approval; `F03`–`F07` done); packaging and distribution (`D03`–`D09`, `F08`–`F10`) not done | I46 independently verified and an independent executor | F10 checks combinations and slim builds, D09 covers installation, upgrades, diagnostics, rollback and bilingual operations |

Use reproducible evidence. Retain commit, steps, output, negative cases and relevant screenshots. Use isolated gateways, fake agents, fake clocks and temporary data. Choose focused tests from [verification](verification.md). Update guards and refusal tests for affected [security invariants](security-invariants.md). Record simulation and real-tool integration separately. Leave unverified checks outstanding.

A17 and S03 remain intermediate checks. P2, P3 and P4 have changed meaning in existing directions. Reconcile IDs, scope and prerequisites before continuing. Legacy scheduling checks path overlap only. Verify landed dependencies during discovery. The new plugin can build a DAG from stable IDs and prerequisites. Block only affected work when authority or dependencies remain unresolved.

## 3. Handoff from existing iterations

1. Existing iterations can deliver P1 through P4. Separate entry points, storage and scheduling identities. Never dispatch the same work from both systems. Use a new database with no automatic import of legacy data, settings or grants.
2. After I46 the operator assigns retirement to the new plugin or an independent executor. Rehearse in isolation. Live cutover needs separate authorization. Stop legacy dispatch, drain work and inventory active turns, worktrees, unmerged results, pending cards and schedule links. Keep the legacy system recoverable when ownership is uncertain.
3. Back up the matching software version, raw configuration references, task state, evidence and unmerged commits. Compare counts and checksums and sample a restore in isolation. Retain records and backups without exporting expanded secrets. The operator recreates outstanding work separately with source references for deduplication.
4. Remove old CLI, bridge, UI, schedule links, execution and core special cases. Update skills, documentation, tests and invariant references. Preserve human confirmation, provenance, file scope and host checks. Never redirect legacy schedule targets to ordinary topics automatically.
5. On failure stop new dispatch, reconcile actions and restore the matching legacy build and backup. Confirm a single scheduler before resuming. Reconcile external effects separately. Before retirement, any phase can disable a failing plugin and retain data and ordinary chat.

## 4. Distribution and remaining decisions

Bundle three disabled plugins by default and offer a slim package without them. Version and upgrade independently. Verify Linux amd64 and arm64 builds, compatibility, rollback and a third-party example using only public SDKs. Test conflicts between bundled and independent versions, source verification and backup recovery before release. Follow the separate [release procedure](releasing.md).

Check source and settled contracts first. P1 verifies configuration placement and backoff, P2 stream transport and external adapters, P3 multi-user identity, deadlines and tool scope, P4 unknown usage, workspace recovery and review thresholds, and P5 version precedence and retirement diagnostics. Initial values and examples confer no extra authority.
