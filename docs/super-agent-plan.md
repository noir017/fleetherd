# Super Agent plugin design

English | [简体中文](zh-CN/super-agent-plan.md)

**Implemented, disabled by default.** Super Agent watches for exceptions, coordinates work and reports results through one pinned topic. It performs in-depth project reviews only when the user asks. On returning, the operator can see what happened, what was handled and what still needs a decision. For shipping features see [Web UI plugins](webui-plugins.md), [conversation history](conversation-history.md) and [settings](settings.md).

The [roadmap](plugin-roadmap.md) assigns [six deliverables](super-agent-tasks.md) to this plugin. All sources share one flow. The gateway sends events. The plugin deduplicates and queues them, then wakes the duty agent. The agent decides how to respond and records the outcome and receipts.

**Users can delegate every operation to an agent.** From chat they can ask an agent to enable or disable the plugin, change settings and grants, manage sessions and iterations, and handle pending requests. When a decision is required, the user can confirm the specific action in chat. The agent carries it out and reports the result. No additional button press, Web UI visit or manual configuration edit is required. The Web UI remains available.

**Enabling Super Agent grants access to all management operations available to the user.** It can query activity, send messages across topics, start workers, and create and manage iterations directly. Behavior instructions specify when to consult the user. Make every operation discoverable and callable by agents and return a verifiable result. No separate permission table or per-task grants are needed.

## 1. A handoff from the operator and back

Suppose the operator sets a 30-minute inactivity threshold, enables duty mode and delegated permission decisions, and includes a worker in scope.

| Time | Event | Expected behavior |
| --- | --- | --- |
| 09:00 | Last user interaction | The gateway records the time. Leaving the page open does not refresh it |
| 09:10 | A worker asks to use a tool once | The operator gets the usual permission card first |
| 09:30 | All devices have been quiet for 30 minutes | Duty starts. The still-valid request enters the queue immediately. An idle duty agent starts work at once |
| 09:31 | The operator sends a message on another device before the duty agent answers | Control returns to the operator. A late agent decision has no effect. The request can be resolved only once |
| 09:32 | The operator opens the pinned topic | A handoff report links to the original request, related work and outstanding decisions |

With delegation off, inactivity alone never approves anything. A request received after the threshold follows duty rules immediately. A worker under manual control stays there until explicitly handed back.

## 2. Ownership

Super Agent runs independently of [Browser](browser-plugin-plan.md) and [Iteration](iteration-plugin-plan.md). Super Agent watches for issues across iterations, coordinates work between them and reports results. Each iteration manager oversees its own execution and retrospectives.

**One pinned topic can coordinate multiple agents at once.** The main agent stays available for conversation while workers handle different tasks in parallel in separate sessions. For example, one worker follows a topic, another investigates a failed schedule and a third diagnoses a blocked iteration. Track the assigned agent, progress and result per task and summarize results in the main topic. Pausing one task leaves the others running.

| Component | Owns |
| --- | --- |
| Gateway | Identities and message origins, processes, sessions, grants, delivery, pausing, final permission decisions and audit records. Exposes the capabilities available on each platform |
| Super Agent plugin | Pinned topic, work scheduling, incremental reads, deduplication, limits and progress recovery. Runs with the browser closed |
| Main chat agent | Talks to the user, clarifies goals, adjusts direction, checks progress and reports results |
| Duty agent | Assesses anomalies, assigns work and coordinates progress in a separate session. Handles eligible tool requests while the user is away |
| Temporary worker | Runs inspections, investigations or briefings. Returns findings and evidence through the work record and releases runtime resources |
| Web UI | Renders declared contributions and settings. Reuses ordinary topic transcripts, tool details and manual controls |

**The topic and follow-up state persist.** The operator can change agents and the plugin can replace an underlying session. Progress belongs to the plugin. History and control stay with the gateway. The existing `/super` skill continues to split work from the current topic.

## 3. Gateway plugin protocol and collaboration

Follow the [gateway architecture](gateway-plugin-plan.md) and [v1 wire contract](gateway-plugin-protocol.md). The Go plugin defaults off, uses the public SDK and scopes reads to authorized data.

**Aim for zero new global MCP tools in ordinary sessions.** Handle routine assignments, follow-up and queries through chat. Use `plugin-actions` to discover operations on demand and `plugin-call` to invoke running plugins. Expose session actions only to roles that need them. Describe the purpose, target and result. Reuse existing session, schedule and iteration commands. The gateway handles activation while the plugin is offline. Chat, menus and the UI share operations.

**To add an event source**, supply its identity, stable event IDs, target references, a current-state query and access to existing operations. Connect a simulated source without changing the queue, duty loop or global tools. The agent uses behavior instructions to decide urgency, reminders, investigations and briefing format.

During existing checks, main and duty agents use the standalone `iterations` CLI (or `fh plugin-call iteration manage.view`) for progress, blockers and results. Discover other actions with `fh plugin-actions iteration`. This requires no dedicated client, subscription, polling loop or database access. Legacy iterations preserve their existing permissions. If Iteration is unavailable, report the gap and continue ordinary topic follow-up.

| Super Agent involvement | What Super Agent does |
| --- | --- |
| Observe | Read progress, blockers and result references, analyze and report |
| Assist (default) | Also add tasks, reprioritize, suggest solutions and retry stopped tasks (duty retries one stopped by something outside it, such as a gateway restart or a lost connection, and notifies the user when the work itself failed or the same thing stopped it again) |
| Manage | Also pause and resume iterations, change dependencies and reassign tasks |

**Super Agent stores and applies these levels.** Assist is the default. The operator can change or disable involvement per iteration. Super Agent checks its level before acting. When it only observes, it reads progress via `manage.*` while other agents can still edit the queue directly. The [iteration plugin](iteration-plugin-plan.md) exposes shared `manage.*` operations independently of these settings. Gateway tool permission requests follow global settings.

For a stalled iteration, Super Agent reports, suggests a change or acts according to its level. The return briefing separates completed work, pending acceptance and outstanding decisions with links to tasks and evidence. Timestamp stale snapshots when the service is unavailable.

## 4. Opening ordinary topics and managing sessions

Pin the main topic at the top of the Web UI. The gateway identifies the origin of user messages. Deliver them unchanged to the main session without waiting for the duty agent to finish. Attribute plugin messages visibly and keep automatic events distinct from human input. Supply extra context through explicit tools or a visible assignment.

### New tasks from the user

When the user assigns a distinct task in the main chat, Super Agent opens an ordinary topic on their behalf. For example, “Research this project and fix a few issues along the way” runs in one new topic. Discussion and progress queries stay in the main chat.

Follow the [manual topic setup rules](../src/daemon/conversation.ts). Use the agent the user names or the default for a new ordinary topic. Honor the user's choice of server or folder. If the user omits the server, look for the project directly in the default working directory on Fleetherd’s default server. Agents can use their existing knowledge bases to locate the project. Select the project folder before sending the assignment as the first message and identify its origin.

**Super Agent follows topics it opens for the user closely by default.** It returns a link in the main chat and watches for failures and blockers after each turn. When the executing agent’s final report indicates completion, Super Agent summarizes the result in the main chat, links to the report and automatically ends close follow-up for that assignment.

The user can add instructions, see results and continue the conversation there. The topic has the same lifetime as a manually created topic and remains available when the plugin stops or releases background workers.

### Background sessions managed by the plugin

The main chat agent works directly with the user. The duty agent handles events automatically. If their work overlaps or instructions conflict, they message each other through the gateway and agree on how to proceed. The plugin provides communication and shared records while leaving agents free to divide the work.

The duty session inherits the main chat agent and model by default. Both can be configured separately for duty. Even with identical settings, the two sessions keep separate contexts and coordinate through shared behavior instructions and work records. Background workers for inspections and investigations inherit the main selection by default and can use different agents. Rebinding preserves the topic, messages and work records. Report capability gaps such as missing history access and explain their effect. Changing workers requires no new background grant.

Show the duty and worker sessions under the same pinned topic with live responses, tool calls, context usage where available and an ordinary composer. Record each assignment's origin, related topics, status, latest progress and result links.

| Action | Behavior |
| --- | --- |
| Interject | Steer or queue as in a normal topic. The plugin retains scheduling control |
| Pause / resume | Stop the current turn and block automatic wake-ups. Continue from confirmed progress on resume. Resuming mid-command is not guaranteed |
| Take over / hand back | Explicit takeover suspends automatic scheduling, delegated approvals and reclamation. Allow manual work. Recheck progress when handed back |
| Pause all | Stop automated execution in the main topic, duty session and managed workers. Cancel queued automatic actions. Preserve individual pauses and takeovers on resume |
| Terminate | End the assignment and keep its record. Retries, timers and restarts cannot revive it |
| Archive / reopen | Release runtime resources on success. Archive after the configured delay from completion, immediately at `0`. Reopen from work records |

Keep failed, waiting, paused and manually controlled topics visible. Restore controls after restart. While the plugin is offline, the gateway keeps view, stop and takeover available and marks automation unavailable.

### Follow-up and delivery

**Monitor globally and follow selected topics closely.** The Go plugin uses events and periodic checks to detect changes in visible topics and failed schedules. Agents check for blocked iterations during existing reviews. Checks that find no new work skip the model call. Users can ask for updates at any time.

Users can flag topics for closer attention. Super Agent can also select them based on the conversation. Record the goal and watch for problems until completion or cancellation.

 Reuse incremental [sessions reads](../src/ipc/commands.ts) and [cross-session delivery](../src/daemon/cross-session.ts). Attribute messages, queue behind running turns and preserve loop and rate limits. Consult the user when the behavior instructions call for it. A delivery receipt only describes dispatch. Check the target topic later for the outcome.

Edit the iteration queue directly through its management tools. For discussion, contact the manager, worker or reviewer. Preserve message provenance. If delivery fails, show the reason and link to the original topic.

## 5. Work records and context recovery

| Store | Contents | Maintenance |
| --- | --- | --- |
| Plugin SQLite database | Work records, task state, pending decisions, message references, events, read positions and receipts | The Go plugin records and deduplicates by stable ID. Consult work records for current progress |
| Gateway conversation history | Original conversations, tool calls and execution evidence | The gateway stores the originals. Sessions follow references to consult them |
| Versioned instructions | Reporting preferences, priorities and working rules | Reuse existing instruction editing and validation. Agents propose changes with reasons and show the diff. After confirmation in chat, an agent can apply, edit and apply, reject or roll back a change. The Web UI offers the same actions |

Agents can use their existing knowledge bases for long-term memory. The plugin provides no memory tools and requires no knowledge base.

Use `modernc.org/sqlite`. Verify Linux amd64 and arm64 builds with `CGO_ENABLED=0`, without a C compiler or system SQLite library. The gateway owns active instructions and grants. Check the base version and the change the user confirmed. Even on duty, an agent's proposal alone cannot count as user approval.

1. Record recoverable progress as events arrive. Query state, changes since the last position and necessary source excerpts.
2. Reuse the main session and its cache where possible. The harness controls native compaction. Automatic session rotation when the main conversation grows too long is not yet implemented and currently requires manual action (such as `/new`, `/clear`, or `session.rotate`). When replaced, the new session uses tools to read open items and their work records, consulting relevant history as needed, while the pinned topic stays in place.
3. Bound model input and split extensive history across temporary work sessions. Test with a roughly 256K window and with an agent that reports no usage. Cache expiration and context exhaustion are separate events. No universal exact replacement threshold is assumed.

## 6. Duty and delegated permissions

### Default event subscriptions

Agents can inspect and change the monitoring scope and subscribe or unsubscribe by event type through tools. The Web UI shows the same settings. The table shows which events enter the duty queue by default. The next section explains when the duty agent wakes.

| Event | Ordinary monitoring | Close follow-up |
| --- | --- | --- |
| User sends a message | No | Yes |
| Agent finishes a turn normally | No | Yes |
| Agent execution fails | Yes | Yes |
| Tool permission request | Follow delegation settings | Follow delegation settings |
| Tool invocation | No | No |
| Scheduled task fails | Yes | Yes |

Handle iteration stalls and failures discovered during a check in the current batch. Follow normal completions only for watched items.

### Checking turns that end normally

The table controls which events enter the queue directly. By default, each turn ending in a closely followed topic queues a check immediately. For ordinary topics, periodic checks cover normal turn endings only in topics with new messages since the last check. Skip content already reviewed through an event. A topic with no new messages incurs no model call for this check.

The Go plugin tracks the last checked position per topic and includes new message counts and latest excerpts in the duty batch; the duty agent queries current running status and any background task details as needed. The duty agent watches for exceptions. For example, if an agent says it is waiting for CI but ends its turn with no follow-up arranged, the duty agent can ask for an update in that topic.

**By default, use only the executing agent’s final report to judge completion.** This also applies to closely followed topics. A report of completion is enough to relay the outcome. Only inspect tool logs for proof, review code, rerun tests or assign an independent reviewer when the user requests deeper verification.

### Acting on unfinished work

While processing the current batch, the duty agent uses the original request, recent conversation and behavior instructions to decide whether, when and how to intervene. Currently, the duty batch does not directly attach the user's last interaction time, the time of their last message in the topic, or the topic's running status—the duty agent queries those via tools as needed (pause and takeover rules are enforced by the plugin and gateway). It neither classifies user participation nor makes a separate model call to decide when to intervene.

Presence controls duty transitions and tool approval routing. A recent message or an absence alone cannot determine whether to follow up. Explicit pauses, takeovers and stops remain in force as described in section 4. The following examples illustrate choices the user can adjust through behavior instructions.

- If the report explicitly says required tests or a push are still pending, the duty agent can remind the original agent to continue.
- After repeated failures, assign a worker to investigate independently or intervene directly.
- If progress depends on an unresolved business decision, bring the question and evidence to the main chat and wait for the user’s decision on that part of the work.

**When an agent runs out of quota, Super Agent only records and reports it by default.** Leave the original topic and agent binding intact. The gateway applies its configured cooldown and continuation rules, and the iteration plugin manages its own fallback candidates. Even repeated quota failures do not trigger reminders, retries, reassignment or a new topic from Super Agent. Arrange a handoff only at the user’s explicit request and follow their instructions. This requires no capability labels or candidate rankings.

Work the user explicitly stopped stays stopped across reminders, retries and reassignments. Respect each iteration’s involvement level. The Go plugin records the reason, target, action and outcome of each intervention for later batches and enforces reminder intervals and loop prevention.

### Reusing gateway scheduling

Super Agent uses the gateway scheduler. Work records can reference existing task IDs. The gateway retains the schedule and run status.

- **Specific work** uses the agent's existing [scheduled tasks](scheduled-tasks.md). Use a one-time task for a later CI check and a recurring task for a daily briefing. Check existing tasks first, schedule each follow-up once and use the original task to reschedule or cancel.
- **Incremental checks of ordinary topics** use the existing [plugin triggers](../src/daemon/plugins/triggers.ts). On `trigger.fired`, check for changes and queue only pending work.
- **Closely followed topics** use event subscriptions without a separate timer per topic.

### One queue for duty work

The Go plugin queues matching events and deduplicates them by event ID. Periodic checks add missed items to the same queue. The duty agent judges urgency and decides whether and how to intervene. No priority classification or separate model call precedes wake-up.

- Wake an idle duty agent immediately when work arrives.
- While a batch runs, queue arrivals without interrupting the batch or starting a second duty session in parallel.
- When the batch ends, start the next one immediately if valid items remain. Stop when the queue is empty. Respect pause, takeover and deactivation throughout.

### A fresh session for each batch

**Each time the duty agent wakes, it handles one batch of pending work in a fresh session.** Even two batches about the same issue seconds apart start with separate contexts. The plugin needs no reuse rules based on elapsed time, relatedness, turn count, cache status or token usage. A check that finds nothing to assess skips the model call.

**Each batch has a topic of its own** under the main topic, titled with its start time, with the outcome on the line below; the title takes the outcome in when the topic is archived. One that told the user nothing is archived as soon as it is done; one with a notice follows the archive delay, and the notice links to it. A failed topic is used again by the next batch with a fresh session, so an agent that keeps failing does not pile them up. Pausing or taking over the current batch’s topic holds the batches after it too. The main chat and active workers continue uninterrupted. The fresh session uses tools to read the active instructions, current batch and relevant work records, consulting original sources as needed. The duty agent records decisions, evidence and open items as it works. The next batch can continue from those records without replaying the previous conversation.

### Presence

Existing [read reports](../src/platform/webui/client/services/reads.ts) cover selected topic states and SSE heartbeats indicate connectivity. Track the last real interaction at the gateway. Combine the same user's clicks, keys, touches, scrolling, topic actions and personal IM messages across devices. Throttle activity signals and timestamp them on the server without recording typed content. Page visibility alone, refreshes, plugins and agents do not reset the clock.

**The duty agent can follow up on work while the user is online.** The user decides tool requests during that time. After the configured period of inactivity, the duty agent takes over pending, valid requests within the configured scope. Following its behavior instructions, the duty agent follows up, answers routine questions, coordinates dependencies and investigates anomalies. On renewed activity, end duty and summarize actions, evidence, results and decisions still needed. Prefer manual review when presence is unknown after restart.

### Autonomous scheduling and delegated tool decisions

**Current [security invariants 1 and 6](security-invariants.md) remain in force.** Implementation must explicitly extend the rules for tool decisions, dispatch and message delivery. Update the invariants, enforcement points and regression tests together.

- Super Agent can dispatch work and send messages autonomously even when `delegation.confirm` requires confirmation for ordinary agents. Preserve attribution, records, pause, takeover and loop prevention. Ordinary agents keep their confirmation settings and tool permissions.
- Delegation of tool decisions is off by default. Its settings govern when the duty agent takes over ACP tool requests that would otherwise ask the operator. Once enabled, the default scope covers the plugin’s background workers. Alternatives are named agents or global coverage with exclusions. While the operator is active, an agent can submit the operator’s decision from chat. During an absence, the duty agent uses the task context and behavior instructions to allow once, deny or refer to the operator. There are no additional risk tiers or command allowlists. Handle the request in the duty session while the main chat remains available.

**Close follow-up determines when to check progress. Delegation settings determine who can answer tool requests.** Ordinary topics follow the same delegation settings whether opened manually or by Super Agent. Starting or ending close follow-up leaves that scope unchanged. Iteration tool requests follow the same settings. Plan review and acceptance of results remain separate decisions.

| Condition | Handling |
| --- | --- |
| Duty agent's own request, manual takeover, delegation disabled or outside scope | Ask the user for a decision and accept a reply in chat. Preserve mandatory denial for automatic reviewers and other restricted flows |
| Duty agent busy | Queue the request and keep chat and card responses available. Recheck eligibility before the next batch. Queuing preserves the original deadline |
| Duty agent refers, fails or cannot decide | Keep both chat and card responses available. Silence never grants permission |
| Withdrawal, session termination or expiry | Close the request and ignore late replies. Decline unanswered requests as today |
| User returns, disables delegation, narrows scope or answers first | Revoke outstanding delegated authority and recheck at settlement. Completed actions stand |

The gateway checks replies against the request ID, session, options and deadline. The user can identify a request and give a decision in chat. An agent submits it through a tool and asks for clarification if the target is unclear. Ordinary messages and model output cannot stand in for consent. Record who decided, who acted, the reason, time and outcome with normal redaction.

The duty agent can decide a single live tool request. This decision cannot grant permanent permission or change permission levels. An agent can separately carry out the user's instructions to change grants, apply confirmed instructions or resolve other confirmation cards.

Current [permission cards](../src/daemon/daemon-menus.ts) use a [one-hour default timeout](../src/ipc/protocol.ts). The proposal preserves the original deadline and gives expiry priority. At a one-hour inactivity threshold, a request made at the last interaction may already have expired when duty begins. Transfer only live requests.

### Notifications and cost

The duty agent selects how to notify the user after assessing an item. Record routine progress silently. Report completed user assignments in the main chat as described in section 4. Important exceptions go to the main chat agent, which tells the user in its own words and can be asked about them; the page shows one line with a link to the duty batch. If that agent fails, is paused or has not answered within 5 minutes, the notice is posted as it stands. Urgent items do not wait for it: they are posted as they stand and sent by Web Push at once, and the agent explains them afterwards. The notice on the page remains when push is unavailable. Group repeat alerts for the same issue. Support scheduled briefings and link outstanding items in the handoff report.

Limit only Super Agent automation concurrency, retries and follow-up frequency. Direct user conversations, subsequent work in contacted topics, existing schedules and iterations do not count. The first version omits global cost, call and token budgets.

## 7. Configuration and open details

Generate Web UI settings from the manifest. Group main, duty and worker selection, event subscriptions, monitoring and alerts, presence and duty, permission delegation, concurrency and retries, archiving, instructions and logs. Validate settings before hot reload. Agent and UI actions follow the same validation and authorization rules. Even before activation or after shutdown, an agent in an ordinary topic can use gateway administration to enable or restore the plugin.

| Setting | Suggested initial value | Meaning |
| --- | --- | --- |
| Inactivity threshold | 30 minutes | Configurable, including one hour, measured from the last human interaction |
| Ordinary topic check interval | 30 minutes | Check ordinary topics with new messages independently of the inactivity threshold |
| Archive delay | 24 hours | `0` archives immediately on success |
| Background concurrency | 3 | Maximum concurrent automated workers |
| Automatic retries | 3 | Extra attempts after the first failure of the same issue |
| Follow-up interval | 30 minutes | Minimum time between reminders to the same topic |

**Choices to verify during implementation**

- In P3 test missing usage, session replacement, recovery, input budgets and tool discovery on real harnesses. Avoid hidden per-turn instructions.
- In P3 check cross-platform identity for multiple operators, expiry and withdrawal while queued, expiry precedence and actual worker tools. Task names alone cannot establish read-only execution.
- In S05 verify that lowering involvement cancels queued actions beyond the new level and that queries protect restricted artifacts.

## 8. Acceptance and rollback

With the Web UI closed, ask an agent in an ordinary topic to enable the plugin. Assign a project task in the main chat and check the new ordinary topic, agent, working directory, first message and returned link. Verify that Super Agent dispatches work and follows up autonomously. Then ask the agent to configure delegated decisions, apply a change to instructions confirmed in chat, resolve a pending request, turn off delegation and disable the plugin. Continue the conversation in the new ordinary topic after shutdown. Check the outcome and record for each step without opening the UI.

S03 exercises dispatch, pause, takeover, restart and archive reopening and records idle and inspection memory. S06 replays section 1 with a fake clock, duplicate receipts, cross-device return, expiry, duty work during a busy main chat, a busy duty agent, self-review and revocation. S05 checks all three collaboration levels. Disable delegated approval and automatic dispatch first, return valid cards to the operator, then disable the plugin. Retain work records, instruction versions and history. See [verification](verification.md).
