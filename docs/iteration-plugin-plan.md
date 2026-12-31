# Iteration plugin design

English | [简体中文](zh-CN/iteration-plugin-plan.md)

## Design goals for iteration controls

Revised 2026-12-31. These goals apply to the rewritten plugin. In 4.6.0 agents can already create and manage iterations. External MCP access, plugin services and session controls still differ across entry points.

**Agents can perform every iteration operation available to a person.** The gateway authenticates callers and applies global settings. The plugin checks task state and output versions and records who acted. Roles determine default assignments. All authenticated callers are trusted. The iteration plugin adds no per-connection tool allowlist, collaboration tiers or separate start approval.

- The page, local and remote agents, external MCP and plugin services share operations for creation, start, edits, review, acceptance, return, retry and termination. Agents can inspect pending decisions, history and diffs and edit the queue directly without relaying requests through the manager. Delegation follows `delegation.confirm`. With confirmation off, no manual start is needed.
- Pausing an iteration stops new assignments while active work finishes. Taking over a session suspends automation there. People and agents can explicitly resume or hand back control. Restarts and late events preserve that state.
- Workers can deliver by ordinary reply. Reviewers submit a verdict with the output version and evidence through a management tool or the page. Any agent can review. Record self-review explicitly. Reply text alone never produces a verdict.
- Marking a task for personal acceptance disables automatic acceptance for that task. A Git task with review waived and automatic acceptance enabled also waits for a decision if it produces only a reply and no commit. In both cases a person or another agent (never the task's own executor session) can give a verdict, accept, or return the work.
- [Super Agent](super-agent-plan.md) applies its own Observe, Assist and Manage levels. An ordinary agent can still add a task while Super Agent only observes. The iteration plugin does not read this setting.

### Keeping the main conversation available during background work

**The design uses one optional manager configuration for two kinds of session.** In 4.8.0, automatic wake-ups still go to the same main topic.

- **The persistent conversation** keeps the user's chat history. The user can discuss priorities, add requirements and check progress while a retrospective runs.
- **A temporary management session** breaks down a goal, finds more work, reviews progress or investigates a problem. Each new wake-up starts with fresh context. The session ends when that work is complete and its record remains available. Routine task completions need no individual wake-up.

Both sessions use the same operations to read and update the iteration. The persistent conversation records confirmed changes in the direction, settings or tasks. A temporary session gets the reason for the wake-up, current requirements, relevant memory and a progress summary. It can fetch original material and outputs as needed and records decisions with their evidence. Background work leaves the main conversation free and each new session starts without the previous transcript.

Agents act directly on the iteration, so they need no intermediary or additional supervisor role. The optional Super Agent coordinates across iterations. A complete task list runs without a manager. If a temporary session fails, only work that depends on its decision waits.

## Archived design

> **Superseded.** The following sections describe the iteration plugin as built until 4.4.x. It was rewritten from scratch in 4.5.0 as a much smaller plugin; the old implementation is kept at tag `archive/iteration-plugin-v1`.

**Build a new Go plugin in P4 and retire the legacy implementation in P5.** For current behavior see [Iterations](iterations.md). The goal is sustained unattended work across domains with results, exceptions and decisions ready on return. The plugin works independently of [Super Agent](super-agent-plan.md). See the [roadmap](plugin-roadmap.md) and I items in the [backlog](super-agent-tasks.md).

## 1. An overnight run

The operator asks for a comparison of two options, approves the initial plan, sets two lanes, requires verification of every task and reserves final report acceptance. A and B gather material in separate directories. C uses both to write a recommendation. D independently organizes older material.

| Time | Event | Dispatch |
| --- | --- | --- |
| 01:00 | A and B ready | Two sessions of the first-choice worker |
| 01:30 | A verified and auto-accepted. B runs out of quota | D may start. The next worker inspects B's workspace and continues. C waits |
| 02:00 | B passes after rework and is accepted | C receives summaries and references for A and B and reads originals on demand |
| 03:00 | C passes but needs personal acceptance | Keep it pending. Its dependents wait while unrelated work continues |
| 08:00 | Work window closes | Stop new dispatch and let active tasks finish. Report accepted, pending, blocked and next steps |

## 2. From intake to plan

One queue accepts five sources. Retain provenance, original requirements, initiator, stable ID and deduplication key. External input cannot claim human identity or expand grants.

| Source | Intake |
| --- | --- |
| Manual list | Individual or bulk input, complete tasks or requests needing decomposition |
| Goal | The manager derives tasks from the goal and completion criteria, checks evidence and stops adding work once met |
| Exploration | Discover and replenish work within operator direction, scope and limits |
| Schedule | A callback creates a task once per occurrence. Results provided as reference remain data |
| External delivery | Authorized agents or plugins submit attributed tasks under a scoped grant |

**Plan review** can be automatic, initial only (default) or every revision. Display version diffs, dependencies and acceptance criteria. Initial review permits subsequent adjustments within the goal. Per-revision review holds additions and significant changes. Undecided versions cannot run. Changing direction, cancelling explicit operator tasks or widening grants always requires the operator. A complete manual list can be confirmed at start.

## 3. Roles and dispatch

- The optional **manager** communicates, plans, explores, handles difficult cases, maintains memory and reviews progress. Require one when enabling dependent features. Without one, dispatch complete lists programmatically and refer unresolved issues to the operator.
- A **worker** is required. Give each new task a fresh session. Require **reviewer** candidates whenever verification may run. Use existing sub-agent controls and confirmations for experts.
- Configure ordered candidates, model and effort per role per iteration. Use priority alone. A busy first choice can run concurrent sessions for work or verification. Fall back on unavailability or quota exhaustion. Every candidate needs operator authorization. Switching agents cannot transfer extra grants.
- Limit active tasks by iteration concurrency. Rework and handoff retain task identity. Persist ID, dependencies, version, priority, state, attempt and wait reason. Atomically reject missing, self, duplicate and cyclic edges on insert or batch edit. Show prerequisites, dependents and blocking chains.
- Dispatch only approved tasks with all prerequisites accepted. Claim ready work in stable priority order, dispatching tasks waiting for review ahead of tasks waiting to start at the same priority. Failures block descendants alone. Skipped, discarded and unaccepted work cannot implicitly satisfy dependencies. Reopening accepted output flags affected descendants for reconciliation before any repeated external action.

## 4. Workspaces and artifacts

| Policy | Isolation, parallelism and acceptance |
| --- | --- |
| Shared directory | Work in place, serial by default. Operator may enable parallelism with a conflict warning. Refusing results cannot undo writes |
| Independent directories | Keep separate outputs per task, allow parallelism, authorize upstream references and preserve deliverables before cleanup |
| Git worktrees | Concurrent per-task trees. Record base and commit, check scope, evidence and target branch. Serialize checks and landing per repository. Return conflicts for rework and release dependents only after landing |

The gateway exposes controlled local or remote workspaces, commands and files. On handoff verify host, directory, versions and reachability. Record grants for setup, checks and post-merge commands separately. Deployment and publication require independent authority. Acceptance after execution cannot prevent earlier external side effects.

Each delivery has a summary and manifest. Each file, directory, Git commit or link carries task, attempt, location, version or digest and visibility. Use stable references. Supply direct prerequisites' accepted summaries and access links automatically. Reject unauthorized reads, traversal and silent replacement. Mark missing or stale items for repair. Display links as references. Managers can inspect iteration history. Operators can preview and download centrally.

## 5. Four independent decisions

| Decision | Rules |
| --- | --- |
| Plan execution | Apply section 2 and explicit operator start authorization for selected roles, candidates, scope and purposes only |
| Tool calls | The gateway handles requests. The operator decides online. Offline delegation requires active duty, a separate grant and an eligible request. Preserve automatic allowance and mandatory refusal. The iteration manager cannot approve tools |
| Verification | All by default, selective by operator or authorized per-task manager decision, or none. Operator requirements prevail. A clean session independently checks shared rules, task criteria and actual outputs. Passing needs verifiable evidence. Record exemption separately |
| Acceptance | Automatic, selective (default) or manual for all. Combine operator flags, task types, auto-merge paths, natural-language rules and referrals from manager or reviewer. Any request for confirmation holds work. Refer uncertainty to the operator. Other eligible work may be accepted automatically |

Use natural language for judgment and independently enforce explicit paths and grants in code. Skipping verification leaves acceptance and project checks in place. Return reasons with rework and recheck versions. Bind decisions to the submitted revision. A pending permission blocks only the relevant work. Expiry retains the gateway refusal and a visible reason. Neither the manager nor other plugins can answer operator-only cards.

## 6. Recovery and limits

| Condition | Behavior |
| --- | --- |
| Temporary outage or timeout | Bounded backoff for repeatable steps. Reconcile uncertain actions using receipts and actual state. Escalate unresolved sends, payments and releases |
| Worker unavailable | Preserve workspace, task, progress, key conversation references, artifacts and remaining steps. The next candidate verifies state before continuing. Wait and periodically recheck if all are unavailable |
| Failure or rejected work | Default to 3 reworks then 1 manager intervention, both configurable. Replan, split or reassign within review and candidate limits. Block for human help if unresolved or no manager |
| Interruption, restart or duplicate event | Persist state and intended actions transactionally. Reconcile by operation ID, reconnect active sessions and discard late results from old attempts. Never blindly retry unknown outcomes |
| Daily hours, daily token budget, task count, deadline or quota floor | Stop new dispatch. Active tasks finish naturally and may exceed budget. Flag missing usage and show next eligibility |
| Manual pause | Pause dispatch to allow completion. Immediate pause interrupts and preserves state. Reconcile before resuming. Terminated work stays stopped across restarts |

Combine sources, completion conditions and limits. The list preset stops on completion, goal mode on success, resident mode sleeps until new work arrives, and exploration replenishes work within scope. Show dependency and operator waits without reporting completion.

## 7. Memory, reviews and supervision

Separate operator direction, long-term memory, artifacts and execution records. Use the Go memory library with one editable space per iteration. Managers record lessons, rejected approaches, constraints, decisions and open issues with sources. Memory cannot grant permission or override direction.

Reviews can be disabled or tuned. Suggested triggers are every 10 completions, 6 hours of runtime, clustered anomalies or operator request. Coalesce simultaneous triggers. The manager checks duplication, drift, failure causes and plan value, updates memory and writes a short report. Cancelling explicit operator tasks or changing direction needs personal approval. Without a manager keep programmatic records only.

Expose iteration operations through [public services](gateway-plugin-plan.md) to gateway-authenticated plugins with the same capabilities as regular agents, without per-iteration collaboration tiers; Super Agent decides on its own whether to observe, assist, or manage. Global supervision leaves local review with the manager. Each plugin retains independent functions when the other is disabled. Managed topics show sources and work records. The Webview provides presets, plan diffs, board, graph, artifacts, history, memory and pending decisions.

## 8. Handoff checks

Replay section 1 with a fake clock, adding plugin restart, duplicate events, unavailable candidates, revocation, conflicts and stale verdicts. Count actual external actions. Repeat without Super Agent. Use independent storage without importing legacy tasks or grants. Verify in an isolated project, then back up and retire under the [cutover plan](plugin-roadmap.md). Documentation changes do not switch existing users.
