# Gateway plugin architecture

English | [简体中文](zh-CN/gateway-plugin-plan.md)

**Design goal.** Ordinary topics and other plugins keep working when one plugin fails, stops or upgrades. The [v1 wire contract](gateway-plugin-protocol.md) and [manifest validation](gateway-plugins.md) are defined. The runtime below is planned. See the [five phases](plugin-roadmap.md) and [backlog](super-agent-tasks.md). Existing [Web UI plugins](webui-plugins.md) keep their loader.

## 1. Ownership

| Component | Decisions and data |
| --- | --- |
| Gateway | Identifies people, agents, plugins and external callers. Owns sessions, history, host connections, grants, approvals and receipts. Performs authorized actions |
| [Browser](browser-plugin-plan.md) | Connection settings, topic to context associations, live views and shared input |
| [Super Agent](super-agent-plan.md) | Global follow-up, memory, coordination, duty and handoffs |
| [Iteration](iteration-plugin-plan.md) | Task graph, local memory, dispatch, workspaces, verification, rework, merge and acceptance policy |
| SDK | Public contracts and optional Go helpers for memory, artifacts and Git. Each plugin owns its data and versions. The host enforces grants |

For a merge the iteration plugin selects the commit, checks and timing. The gateway verifies the host, workspace, caller and execution grant and returns the outcome. The gateway needs no knowledge of dependencies or verdicts. Removing Iteration leaves schedules, ordinary sessions and Super Agent working.

## 2. Processes, trust and settings

The three official plugins live in `plugins/browser/`, `plugins/super-agent/` and `plugins/iteration/` in this repository. Each has a Go entry point, build, version and upgrade path. Official and third-party plugins share public APIs and the SDKs under `sdk/go/` and `sdk/typescript/`. Neither imports gateway internals.

**Enabling a plugin trusts its code with the runtime account's privileges.** Processes isolate crashes. The same account retains direct access to files and networks. The gateway governs calls through its interfaces. Installation and doctor show this risk. Reject plugin locations under agent working directories and writable file-window roots, including symlink aliases. Validate manifest paths, fixed arguments and a minimal child environment. Exclude session tokens and unrelated secrets.

Local administration supports installation from local directories or GitHub Releases and selection of trusted plugins in `config.yaml`. All default off. Authenticated settings show status, capabilities, versions, redacted logs and runtime options. Validate types, ranges and expected versions, preserving previous values on error. Refer to managed secrets. Pages, external MCP clients and plugins themselves cannot install, replace or enable code.

Users can delegate installation, upgrades, activation, deactivation and grant management for [Super Agent](super-agent-plan.md) to an agent with the corresponding administrative access. After any required confirmation in chat, the agent uses the administration interface, which works even while the plugin is stopped. The gateway records the actual origin and outcome.

## 3. Protocol and recovery

1. Each plugin gets a bidirectional stdio JSON-RPC connection with logs on stderr. Follow the [shared fixtures](../protocol/gateway-plugins/v1/README.md). The gateway sends `protocol.initialize` first, checks manifest identity, versions and capabilities. Missing requirements stop that plugin. Missing optional features disable only their controls. Maintain compatibility within an API major.
2. Match requests by direction and ID with deadlines and cancellation. A timeout leaves execution uncertain. Deduplicate writes by durable operation ID. Query outcomes on reconnect and flag unknowns for reconciliation. A lost receipt after commit cannot justify repeating a write.
3. Events carry source, object, ID and cursor. Bound queues for slow subscribers. Surface gaps, restore from snapshots and resume deltas. Duplicate events cannot start duplicate work. Isolate storage by plugin and persist records before advancing cursors.
4. Revoke tools, subscriptions, views and forwarding on exit. Back off after crashes, suspend and alert after repeated failures. On gateway restart a new process reconciles storage with pending operations. Recheck grants, pause and manual takeover before resuming.

## 4. Public capabilities

| Capability | Gateway enforcement |
| --- | --- |
| Events and reads | Scope topic, turn, history, scheduled results and snapshots to visible data. Bound pages and flag truncation |
| Managed topics and agents | Bind, start, resume, queue, stop and replace. Preserve origin, operator grants, exclusive binding and manual controls. Check at enqueue and execution |
| Commands, session tools and registration | Namespace commands and protect built-ins. Scope MCP tools by session and explicitly allow remote reverse commands. Derive topic from the registration channel |
| Timers and notifications | Attribute, cancel and coalesce callbacks, retain receipts and prevent arbitrary command registration |
| Workspaces, commands and hosts | Restrict host and workspace handles, paths, versions, sizes, approved operations, deadlines and logs. Preserve pinned SSH identity and restrict forwarding to configured targets |
| UI and streams | Authorize declarative contributions, isolated views, short-lived streams and chunked files per user, resource and instance |
| Plugin collaboration | Discover enabled services, negotiate versions, call and subscribe. Providers enforce per-resource scope |

These are planned capabilities. Extend the strict manifest or negotiated methods and shared fixtures first. Current manifest contributions cover settings and commands. Reject unknown fields. A plugin cannot assert human identity or treat event text as an instruction. Message interception, platform and harness extensions and a marketplace remain out of scope.

## 5. Calls between plugins

Providers declare versioned services and events. The gateway derives caller, original source, resource and grants from the connection. Bound recursion, fan-out and deadlines, preventing callers from lending their grants. Providers recheck resource version and authorization at execution. Correlate calls, results and redacted audit entries by operation ID. Apply scope to queries and subscriptions too.

For example, Super Agent applies its own involvement level. It inspects blockers when observing and can also submit follow-up tasks when assisting. If the level drops, Super Agent cancels queued actions outside the new scope before dispatch. The iteration plugin has no need to check that level. Hide absent services, show unavailable ones and reconcile snapshots after recovery. No fallback through shared databases, legacy commands or simulated user messages. See the [collaboration table](super-agent-plan.md).

## 6. UI and bulk data

- The host renders sidebar and toolbar entries, menus, message cards, badges, settings, forms and notifications. Remove contributions on disable. The shared right workspace supports full screen and separate tabs. Use full screen on phones.
- Complex views use isolated Webviews. Official frontends can use TypeScript packaged with Go embed, shared components, theme tokens and `sdk/webview/`. Third parties choose their framework. Limit resources and origins, denying direct access to host DOM, credentials and arbitrary navigation. Validate instance, origin, operation and parameters on the bridge. Discard late messages after disposal.
- v1 caps frames at 1 MiB. Proposed transport uses RPC for controls and stream references, with a negotiated, bounded channel for images and files. Require login, origin checks and expiring grants. Bound buffers, sizes and concurrency. Drop stale frames with counters for slow viewers, verify complete files and revoke input on disconnect. Test slow readers, oversized frames and cross-user replay in P2 before fixing the transport.

## 7. Distribution and recovery

Ship a full package with all three official plugins disabled and offer a slim package. Update bundled versions with the gateway and support independent upgrades. Proposed precedence preserves operator-selected versions and disables incompatible ones with a diagnostic to avoid silent downgrades. Verify provenance, integrity, architecture, version and storage compatibility before staging. Restore the last usable package and data on failure. Retain data on uninstall. Test Linux amd64, arm64 and independent slim startup.

Check [security invariants](security-invariants.md) 1, 2, 4–6 and 9–12 during implementation. Document scope, revocation and negative tests for each new grant. Existing Web UI plugins gain no privileges.
