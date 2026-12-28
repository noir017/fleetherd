# Gateway plugins and Super Agent design and delivery plan

English | [简体中文](zh-CN/super-agent-plan.md)

**Draft for review. Implementation is pending.** A single pinned topic follows work across the gateway. On returning, the operator can see what happened, what was handled and what still needs a decision. For shipping features see [Web UI plugins](webui-plugins.md), [conversation history](conversation-history.md) and [settings](settings.md).

The [iteration backlog](super-agent-tasks.md) splits the plan into 80 items with prerequisites and individual acceptance scenarios.

## 1. A handoff from the operator and back

Suppose the operator sets a 30-minute inactivity threshold, enables duty mode and delegated permission decisions, and includes a worker in scope.

| Time | Event | Expected behavior |
| --- | --- | --- |
| 09:00 | Last user interaction | The gateway records the time. Leaving the page open does not refresh it |
| 09:10 | A worker asks to use a tool once | The operator gets the usual permission card first |
| 09:30 | All devices have been quiet for 30 minutes | Duty starts. The main agent receives the still-valid request immediately |
| 09:31 | The operator sends a message on another device before the main agent answers | Control returns to the operator. A late agent decision has no effect. The request can be resolved only once |
| 09:32 | The operator opens the pinned topic | A handoff report links to the original request, related work and outstanding decisions |

With delegation off, inactivity alone never approves anything. A request received after the threshold follows duty rules immediately. A worker under manual control stays there until explicitly handed back.

## 2. Ownership

```text
Web UI pinned topic, workers, settings, permission cards     IM messages
                          │                                     │
                          └──────────── Gateway ────────────────┘
                                     │    └── Agent runtimes, history, schedules, iterations
           One bidirectional JSON-RPC connection per plugin over stdio
                                     ├── Super Agent (Go) ── SQLite + Markdown
                                     └── Third-party plugin (any language)
```

| Component | Owns |
| --- | --- |
| Gateway | Identities and message origins, processes, sessions, grants, delivery, pausing, final permission decisions and audit records. Exposes the capabilities available on each platform |
| Super Agent plugin | Pinned topic, work scheduling, incremental reads, deduplication, limits, memory maintenance and recovery. Runs with the browser closed |
| Main agent | Conversation, prioritization and coordination. Answers questions and handles eligible requests on duty |
| Temporary worker | Inspections, investigation, memory maintenance and briefings. Returns results and releases runtime resources |
| Web UI | Renders declared contributions and settings. Reuses ordinary topic transcripts, tool details and manual controls |

**The topic and follow-up state persist.** The operator can change agents and the plugin can replace an underlying session. Progress belongs to the plugin. History and control stay with the gateway. The existing `/super` skill continues to split work from the current topic.

## 3. Gateway plugin protocol

### Runtime and trust

Official and third-party plugins share a public protocol and Go and TypeScript SDKs. Each gateway plugin runs in its own process with bidirectional JSON-RPC on standard input and output. Logs go to standard error. Super Agent ships disabled. Existing Web UI plugins keep their loading and trust model, described in [PluginHost](../src/platform/webui/plugins/host.ts).

Use the VS Code model of trusted code. **Enabling a third-party plugin trusts its code with the runtime account's privileges.** Separate processes isolate crashes. Code running as the same user still has that user's file and network access. API checks govern calls through the gateway. Show this warning at installation and in `doctor`.

- A manifest declares identity, plugin version, API major, gateway version range, entry point, activation events, required and optional capabilities, settings and UI contributions. Keep compatibility within an API major. A missing requirement prevents that plugin from loading and gives a reason. Missing optional capabilities disable only the affected features.
- Only the operator installs or updates packages through local administration. Support local directories and GitHub Releases. The CLI prepares packages and `config.yaml` explicitly selects trusted plugins for activation. The Web UI manages runtime settings. Plugins, agents, external MCP clients and web pages cannot install, enable or replace code.
- Support start, stop, configuration reload and independent upgrades. Back off on crashes, stop retrying and alert on repeated failure. Start a fresh process and recover persisted state after a gateway restart.
- Proposed protocol details include request IDs, cancellation, timeouts, message limits and error codes. Identify the caller by its process connection. Give long operations stable IDs and query the result after a reconnect. Flag writes with an unknown outcome for reconciliation to avoid duplicate execution.

### Seven initial extension points

| Capability | Super Agent use | Gateway checks |
| --- | --- | --- |
| Events | Detect topic, turn, schedule and iteration changes | Attach origin and event ID. Recover missed events from snapshots |
| Queries | Read history, changes, task results and iteration progress | Apply existing visibility rules, pagination and response limits |
| Agent invocation | Manage topics, start and recover sessions, queue delivery and stop | Check bindings, authorization, pause state and target eligibility |
| Commands | Request a briefing or follow-up | Namespace commands and protect built-ins |
| Web UI | Pin topics, add icons, badges, menus, settings and work records | Start with declarative contributions. Add isolated Webviews for richer interfaces |
| Agent tools | Offer scoped MCP tools to read, search, write and archive memory | Bind tools to a session and data scope. No change of permission level or instruction approval |
| Schedules | Inspect work, prepare briefings and run maintenance | Preserve origin and run records. Coalesce duplicate triggers |

Delivery is a session operation. Per-plugin storage, logs and lifecycle belong to the infrastructure. Message interception and modification, new chat platforms, new harnesses and a plugin marketplace are future work.

## 4. Managed topics and operator controls

Pin the main topic at the top of the Web UI. The gateway identifies the message origin, then the plugin selects the underlying session. Preserve the operator's words. Attribute plugin messages visibly and keep automatic events distinct from human input. Supply extra context through explicit tools or a visible assignment.

Both roles accept configured agents. Workers inherit the main selection by default. Rebinding preserves the topic, messages and work records. Report capability gaps such as missing history or memory tools and explain their effect. An agent-specific grant does not transfer to a replacement.

Show workers as child topics with live responses, tool calls, context usage where available and an ordinary composer. Record each assignment's origin, related topics, status, latest progress and result links.

| Action | Behavior |
| --- | --- |
| Interject | Steer or queue as in a normal topic. The plugin retains scheduling control |
| Pause / resume | Stop the current turn and block automatic wake-ups. Continue from confirmed progress on resume. Resuming mid-command is not guaranteed |
| Take over / hand back | Explicit takeover suspends automatic scheduling, delegated approvals and reclamation. Allow manual work. Recheck progress when handed back |
| Pause all | Stop automated execution in the main topic and managed workers. Cancel queued automatic actions. Preserve individual pauses and takeovers on resume |
| Terminate | End the assignment and keep its record. Retries, timers and restarts cannot revive it |
| Archive / reopen | Release runtime resources on success. Archive after the configured delay from completion, immediately at `0`. Reopen from work records |

Keep failed, waiting, paused and manually controlled topics visible. Restore controls after restart. While the plugin is offline, the gateway keeps view, stop and takeover available and marks automation unavailable.

### Follow-up and delivery

Support direct questions, periodic checks, event wake-ups and continuing follow-up on named topics. Inspect changes first and call the model for anomalies or judgments. Reuse incremental [sessions reads](../src/ipc/commands.ts) and [cross-session delivery](../src/daemon/cross-session.ts). Attribute messages, queue behind running turns and preserve confirmation, loop and rate limits. A delivery receipt only describes dispatch. Check the target topic later for the outcome.

Existing boundaries qualify which conversations are reachable. Do not send directly to private agents, external coordination topics, iteration workers or checkers. Messages to iterations take the permitted path to the main topic, with existing confirmations. Separate iteration list commands allow eligible agents in other topics to act on the list directly. Plugins cannot use those commands or write to iterations through the existing Web UI plugin interface. Show the reason and a link to the original topic on refusal.

## 5. Long-term memory and context

| Store | Contents | Maintenance |
| --- | --- | --- |
| Plugin SQLite database | Original message references, events, read positions, assignment state, receipts and consolidation progress | Go records stable IDs and deduplicates. Retrieve source text from gateway history where available |
| Markdown | Core preferences, long-term goals, progress, next steps and archives | Agents keep core notes short, read details on demand and link original messages |
| Versioned instructions | Reporting preferences, priorities and working rules | Users can edit. Agents propose changes with reasons. The Web UI shows a diff for accept, edit and accept, reject or rollback |

Use `modernc.org/sqlite`. Verify Linux amd64 and arm64 builds with `CGO_ENABLED=0`, without a C compiler or system SQLite library. Storage resides with the plugin at the gateway. Remote agents access it through tools. The gateway owns active instructions and grants. Memory cannot grant authority. Check the base version on instruction proposals. Only the operator can approve them, including while away.

1. Record recoverable progress as events arrive. Query state, changes since the last position and necessary source excerpts. Skip consolidation when nothing changed.
2. Use the same temporary worker role for consolidation during idle time, before planned session replacement and after abnormal exits. Advance the checkpoint after a successful write. Retain unfinished ranges and deduplicate during recovery.
3. Reuse the main session and its cache where possible. The harness controls native compaction. For agents without reliable compaction, replace the underlying session at a safe turn boundary. The new session uses tools to read core notes, open work and relevant history. The pinned topic stays in place.
4. Bound model input and split extensive history across temporary work sessions. Test with a roughly 256K window and with an agent that reports no usage. Cache expiration and context exhaustion are separate events. No universal exact replacement threshold is assumed.

## 6. Duty and delegated permissions

### Presence

Existing [read reports](../src/platform/webui/client/services/reads.ts) cover selected topic states and SSE heartbeats indicate connectivity. Track the last real interaction at the gateway. Combine the same user's clicks, keys, touches, scrolling, topic actions and personal IM messages across devices. Throttle activity signals and timestamp them on the server without recording typed content. Page visibility alone, refreshes, plugins and agents do not reset the clock.

Start duty after configurable inactivity. Within existing grants, the main agent follows up, answers routine questions, coordinates dependencies and investigates anomalies. On renewed activity, end duty and summarize actions, evidence, results and decisions still needed. Prefer manual review when presence is unknown after restart.

### One-time authorization to start work and individual tool decisions

**These are two explicit exceptions to [security invariants 1 and 6](security-invariants.md).** Update the invariants, enforcement points and regression tests together at implementation. Both exceptions start disabled and require separate grants.

- The operator can authorize selected workers once for inspections, anomaly analysis, memory maintenance and briefings. The gateway checks plugin, work type and binding. Development assignments and changes of direction still follow existing confirmation paths. Start authorization does not grant tool privileges.
- Delegate only ACP tool requests that would otherwise ask the operator. Default scope covers this plugin's workers. Alternatives are named agents or global coverage with exclusions. The operator decides while active. On duty the main agent may independently allow once, deny or refer to the operator. There are no additional risk tiers. Handle the request in the main session without a temporary approval agent.

| Condition | Handling |
| --- | --- |
| Main agent's own request, manual takeover, absent grant or outside scope | Keep the human path. Preserve mandatory denial for automatic reviewers and other restricted flows |
| Main agent busy, refers, fails or cannot decide | Keep the human card available. Silence never grants permission |
| Withdrawal, session termination or expiry | Close the request and ignore late replies. Decline unanswered requests as today |
| User returns, disables delegation, narrows scope or answers first | Revoke outstanding delegated authority and recheck at settlement. Completed actions stand |

The gateway owns the original request ID, session, options and deadline. The main agent can answer one live request once. Forbid lasting grants, permission level changes, approval of instructions and other operator-only confirmations. Free-form replies cannot approve a request. Record the request, decision maker, time, reason and outcome with normal redaction.

Current [permission cards](../src/daemon/daemon-menus.ts) use a [one-hour default timeout](../src/ipc/protocol.ts). The proposal preserves the original deadline and gives expiry priority. At a one-hour inactivity threshold, a request made at the last interaction may already have expired when duty begins. Transfer only live requests.

### Notifications and cost

Record routine progress silently. Important exceptions create unread messages in the main topic. Urgent items also use Web Push with a visible fallback. Group repeat alerts for the same issue. Support scheduled briefings and link outstanding items in the handoff report.

Limit only Super Agent automation concurrency, retries and follow-up frequency. Direct user conversations, subsequent work in contacted topics, existing schedules and iterations do not count. The first version omits global cost, call and token budgets.

## 7. Configuration and open details

Generate Web UI settings from the manifest. Group main and worker selection, monitoring and alerts, presence and duty, permission delegation, concurrency and retries, archiving, instructions, memory and logs. Validate settings before hot reload. The gateway handles trust and authorization changes directly.

| Setting | Suggested initial value | Meaning |
| --- | --- | --- |
| Inactivity threshold | 30 minutes | Configurable, including one hour, measured from the last human interaction |
| Archive delay | 24 hours | `0` archives immediately on success |
| Background concurrency | 3 | Maximum concurrent automated workers |
| Automatic retries | 3 | Extra attempts after the first failure of the same issue |
| Follow-up interval | 30 minutes | Minimum time between reminders to the same topic |

**Choices to verify during implementation**

- P1 defines framing, errors, timeout and restart backoff. Decide where configuration fields belong and how the frozen configuration block applies.
- P2 tests replacement and recovery when real harnesses omit usage, establishes input budgets and checks how fresh sessions discover tools without hidden per-turn instructions.
- P3 verifies identity mapping across platforms for multiple users, the queue limit when the main agent is busy and deadline precedence. Check whether worker tools can be constrained. A task name alone cannot establish read-only execution.
- P4 settles third-party package verification, version rollback and Webview isolation. Initial values, interface details and package commands remain subject to implementation review.

## 8. Delivery and acceptance

Use an isolated gateway and controlled test agents at each stage. Keep relevant logs and UI evidence. Add negative tests for each affected security boundary. See [verification](verification.md).

| Phase | Work and dependencies | Acceptance |
| --- | --- | --- |
| P1 Plugin infrastructure | Protocol, shared fixtures, process lifecycle, SDKs, events, storage, settings and handshake | Go and TypeScript examples pass the same contract tests. Missing requirements, malformed frames, stalls and crash loops affect only the failing plugin. Recover missed events after restart |
| P2 Super Agent core | On P1, add the Go plugin, managed topics, declarative UI, commands, tools, delivery and memory | Build both targets without CGO. Measure idle and inspection memory. Keep open work across agent changes, context loss, interrupted writes and restarts. Test steering, pause, takeover, handback, immediate and delayed archiving, and duplicate delivery prevention |
| P3 Automation | On P2, add human activity, schedules, events, grants, duty, permission decisions, notifications and limits | Reproduce section 1 with a fake clock. Test multiple devices, expiry, withdrawal, self-approval, busy main agent, return to human control, duplicate answers and out-of-scope actions. No model calls for unchanged state or duplicate reminders |
| P4 Plugin ecosystem | Use the proven APIs for isolated Webviews, local and GitHub installs and upgrades, compatibility diagnostics, developer docs and examples | A third-party example completes an end-to-end flow through the public SDK. Test incompatibility, damaged packages, failed upgrades, retaining user data on removal and Webview confinement |

**Rollback** Disable delegated decisions and automatic scheduling first. Return pending items to the operator. Disabling the plugin preserves history, instruction versions and work records. Ordinary sessions and existing Web UI plugins stay available. Review each phase separately. This document covers design and planning only.
