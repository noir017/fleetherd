# Super Agent plugin design

English | [简体中文](zh-CN/super-agent-plan.md)

**Draft for review. Implementation is pending.** A single pinned topic follows work across the gateway. On returning, the operator can see what happened, what was handled and what still needs a decision. For shipping features see [Web UI plugins](webui-plugins.md), [conversation history](conversation-history.md) and [settings](settings.md).

P3 of the [roadmap](plugin-roadmap.md) covers this plugin. See groups B and C in the [backlog](super-agent-tasks.md). P4 connects the new iteration service.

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

Super Agent runs independently of [Browser](browser-plugin-plan.md) and [Iteration](iteration-plugin-plan.md). Its main agent supervises globally. Each iteration manager handles its own work.

| Component | Owns |
| --- | --- |
| Gateway | Identities and message origins, processes, sessions, grants, delivery, pausing, final permission decisions and audit records. Exposes the capabilities available on each platform |
| Super Agent plugin | Pinned topic, work scheduling, incremental reads, deduplication, limits, memory maintenance and recovery. Runs with the browser closed |
| Main agent | Conversation, prioritization and coordination. Answers questions and handles eligible requests on duty |
| Temporary worker | Inspections, investigation, memory maintenance and briefings. Returns results and releases runtime resources |
| Web UI | Renders declared contributions and settings. Reuses ordinary topic transcripts, tool details and manual controls |

**The topic and follow-up state persist.** The operator can change agents and the plugin can replace an underlying session. Progress belongs to the plugin. History and control stay with the gateway. The existing `/super` skill continues to split work from the current topic.

## 3. Gateway plugin protocol and collaboration

Follow the [gateway architecture](gateway-plugin-plan.md) and [v1 wire contract](gateway-plugin-protocol.md). The Go plugin uses public SDKs to manage topics, subscribe, query history and scheduled results, and declare briefing commands, menus and session tools. It defaults off. Scope global reads to authorized data. P3 uses a simulated provider and preserves legacy permissions. P4 connects the real service.

| Per-iteration grant | Allowed actions |
| --- | --- |
| Observe | Read progress, blockers and result references, analyze and report |
| Assist (default) | Also add tasks, reprioritize and suggest solutions |
| Manage | Also pause and resume authorized iterations, change dependencies, reassign and retry failed tasks |

Once both plugins are enabled, the default Assist level applies; each iteration can raise, lower, or turn it off individually. New iterations start as drafts requiring an operator start grant. Resume respects operator holds, takeover and revoked authority. Deletion, expanded grants, changes to user limits and acceptance policy need personal confirmation. Collaboration grants no delegated approval rights. Cross-topic messages and legacy commands cannot bypass service checks.

After three reworks the iteration manager investigates first. On prolonged stalls Super Agent compares related iterations and suggests or performs authorized changes. On return, distinguish handled work, pending acceptance and outstanding decisions with links to tasks and evidence. Timestamp stale snapshots when the service is unavailable.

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

Existing boundaries qualify which conversations are reachable. Do not send directly to private agents, external coordination topics, iteration workers or checkers. Messages to iterations take the permitted path to the main topic, with existing confirmations. Separate iteration list commands allow eligible agents in other topics to act on the list directly. Gateway plugins cannot use those legacy commands or write to iterations through the existing Web UI plugin interface. Show the reason and a link to the original topic on refusal.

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

- In P3 test missing usage, session replacement, recovery, input budgets and tool discovery on real harnesses. Avoid hidden per-turn instructions.
- In P3 check cross-platform identity for multiple operators, queue limits while busy, expiry precedence and actual worker tools. Task names alone cannot establish read-only execution.
- In P4 verify that narrower collaboration grants invalidate queued actions and that queries protect restricted artifacts.

## 8. Acceptance and rollback

B35 exercises dispatch, pause, takeover, restart and archive reopening and records idle and inspection memory. C19 replays section 1 with a fake clock, duplicate receipts, cross-device return, expiry, a busy main agent, self-review and revocation. P4 checks all three collaboration levels. Disable delegated approval and automatic dispatch first, return valid cards to the operator, then disable the plugin. Retain work records, memory, instruction versions and history. See [verification](verification.md).
