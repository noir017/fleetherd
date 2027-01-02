# Gateway Plugin Wire Protocol (v1)

English | [简体中文](zh-CN/gateway-plugin-protocol.md)

This document specifies the v1 wire protocol between the Fleetherd gateway and out-of-process
gateway plugins (see [the design plan](super-agent-plan.md) §3 and task A01 in
[the task backlog](super-agent-tasks.md)). Enabled plugins configured under `plugins:` in
`config.yaml` are launched and supervised by the gateway using this protocol (see
[Gateway Plugins](gateway-plugins.md)). The Go SDK lives in [`sdk/go/`](../sdk/go/README.md) with a
runnable echo example in [`examples/gateway-go/`](../examples/gateway-go/README.md), and the
TypeScript SDK lives in [`sdk/typescript/`](../sdk/typescript/README.md) with a runnable echo
example in [`examples/gateway-typescript/`](../examples/gateway-typescript/README.md); both are
verified against the shared fixtures in
[`protocol/gateway-plugins/v1/`](../protocol/gateway-plugins/v1/README.md).

## 1. Transport, Framing, and Limits

Each gateway plugin runs as a dedicated child process.

- **Streams**: Bidirectional JSON-RPC 2.0 over standard I/O. The gateway writes to the plugin's
  `stdin` and reads from the plugin's `stdout`. Plugin diagnostic logs MUST go to `stderr` only;
  writing non-protocol text to `stdout` corrupts the wire stream.
- **Framing**: Newline-delimited JSON (NDJSON) — one UTF-8 JSON object per line, terminated by
  `\n` (`0x0A`), matching ACP, IPC, and `fleetherd mcp` in this repository. Senders MUST emit `\n`
  only (no embedded unescaped newlines). Receivers MUST tolerate a trailing `\r\n` by stripping the
  single `\r` before parsing.
- **Encoding**: UTF-8 without BOM. Invalid UTF-8 byte sequences are treated as malformed JSON.
- **Maximum frame size**: `MAX_FRAME_BYTES = 1_048_576` bytes (1 MiB, `1 << 20`), measured as the
  UTF-8 byte length of a single line **excluding** the terminating `\n` (and optional `\r`).

### Frame Error and Disconnect Rules

| Condition | Action | Connection |
| --- | --- | --- |
| Empty or whitespace-only line (`""`, `"   "`) | Silently ignore. | Stays open |
| Frame exceeds `1_048_576` bytes (before `\n`) | Stop buffering immediately; send **no** response. | **Disconnect** |
| Invalid UTF-8 or malformed JSON syntax | Best-effort reply `-32700` (`PARSE_ERROR`) with `id: null`. | **Disconnect** |
| Valid JSON array (batch request) | Reply `-32600` (`INVALID_REQUEST`) with `id: null`. | Stays open |
| Valid JSON, invalid JSON-RPC 2.0 envelope or unknown top-level key | Reply `-32600` (`INVALID_REQUEST`) with echoed valid `id` or `null`. | Stays open |
| Stream EOF with incomplete trailing bytes (half-frame) | Discard trailing bytes without parsing; fail all pending outgoing requests with `-32004` (`CONNECTION_CLOSED`); cancel in-flight incoming handlers. | **Disconnect** |

Whenever the gateway disconnects a plugin due to a fatal protocol error, it closes the plugin's
`stdin` and terminates the child process. Whenever a plugin disconnects due to a fatal protocol
error, it exits with a non-zero status code.

## 2. Request IDs, Ordering, Duplicates, and Batches

- **Allowed `id` types**:
  - A non-empty UTF-8 `string` of at most `128` UTF-8 bytes, OR
  - A non-negative safe integer (`0` to `9_007_199_254_740_991`, i.e., `2^53 - 1`).
  - Numeric request IDs are judged by their parsed JSON numeric value rather than literal syntax
    (for example, `1`, `1.0`, and `1e0` denote the same request ID, and remain distinct from the
    string `"1"`); senders SHOULD serialize numeric IDs as plain decimal integers.
  - Negative numbers, fractional numbers, booleans, objects, arrays, and `null` are forbidden as
    request IDs (rejected with `-32600`). `id: null` is valid **only** in `-32700` and `-32600`
    error responses when no valid request ID could be determined.
- **Independent ID spaces per direction**: Gateway→plugin and plugin→gateway maintain separate
  in-flight request tables. Both sides MAY simultaneously use the same `id` (for example, `1`)
  without collision.
- **Duplicate in-flight request ID (same direction)**: If a peer sends a request with an `id` that
  is already in flight from that same peer, the receiver responds with `-32600` (`INVALID_REQUEST`)
  for the duplicate without disturbing the original in-flight request. The connection stays open.
- **Out-of-order responses**: Allowed. Responses may arrive in any order and are correlated strictly
  by `(direction, id)`.
- **Duplicate or unmatched responses**: Any response whose `id` does not match an active pending
  outgoing request (including duplicates for already-settled requests and late responses after
  timeout or cancellation) MUST be silently ignored. Never send an error back for an unmatched
  response. The connection stays open.
- **Batch requests**: **Not supported.** JSON arrays are rejected with `-32600` (`id: null`); the
  connection stays open.

## 3. Handshake, Lifecycle, and Shutdown

### Handshake

1. **Gateway initiates**: After spawning the plugin process, the gateway sends the first request,
   `protocol.initialize` (`capabilities.available` only includes capabilities declared in the
   plugin's manifest):
   ```json
   {
     "jsonrpc": "2.0",
     "id": 1,
     "method": "protocol.initialize",
     "params": {
       "apiVersion": 1,
       "pluginId": "demo-plugin",
       "gatewayVersion": "4.1.1",
       "capabilities": { "available": ["events.topics", "storage.kv"] },
       "config": {}
     }
   }
   ```
    The gateway also includes an optional `dataDir` string pointing to a pre-created `0700`
    per-plugin directory (`<configDir>/plugin-data/<pluginId>/files/`) where the plugin may store its
    own databases and files. The gateway does not read, modify, or delete `dataDir` on disable or
    upgrade.
2. **Plugin responds**: If the plugin supports `apiVersion: 1`, it returns:
   ```json
   {
     "jsonrpc": "2.0",
     "id": 1,
     "result": {
       "apiVersion": 1,
       "pluginId": "demo-plugin",
       "pluginVersion": "0.1.0",
       "capabilities": {
         "required": ["events.topics"],
         "optional": ["ui.webview"]
       }
     }
   }
   ```
   If the plugin does not support the gateway's `apiVersion`, it replies with error `-32006`
   (`UNSUPPORTED_API_VERSION`), flushes `stdout`, and exits with a non-zero status.
3. **Gateway validates and completes**:
   - If `result.apiVersion !== 1`: record `-32006` (`UNSUPPORTED_API_VERSION`), do not send
     `protocol.initialized`, and **disconnect** immediately.
   - If `result.pluginId !== expectedPluginId`: record `-32007` (`IDENTITY_MISMATCH`), do not send
     `protocol.initialized`, and **disconnect** immediately.
   - If any entry in `capabilities.required` is absent from `capabilities.available`: record
     `-32005` (`CAPABILITY_UNAVAILABLE`), do not send `protocol.initialized`, and **disconnect**
     immediately (disabling the plugin with the missing capability names).
   - Missing `capabilities.optional` entries do **not** fail the handshake; they are simply omitted
     from `grantedCapabilities`.
   - On success, the gateway sends the `protocol.initialized` notification with the sorted
     intersection of `(required ∪ optional)` and `available`:
     ```json
     {
       "jsonrpc": "2.0",
       "method": "protocol.initialized",
       "params": { "grantedCapabilities": ["events.topics"] }
     }
     ```
4. **Messages before handshake completes**:
   - Any incoming **request** received before handshake completion (other than `protocol.initialize`
     on the plugin) MUST be rejected with `-32001` (`NOT_INITIALIZED`); the connection stays open.
   - Any incoming **notification** received before handshake completion (other than `protocol.cancel`
     or `protocol.initialized` on the plugin after answering `protocol.initialize`) is silently
     ignored.

### Graceful Shutdown and EOF

1. Gateway sends `protocol.shutdown` (`params: { reason?: string }`).
2. Plugin stops accepting new work, flushes local state, and replies `{}` within
   `SHUTDOWN_TIMEOUT_MS` (`5_000` ms).
3. After receiving the reply (or upon shutdown timeout), the gateway sends the `protocol.exit`
   notification (`params: {}`) and closes the plugin's `stdin`.
4. The plugin exits cleanly with status `0` upon receiving `protocol.exit` or observing `stdin` EOF
   after acknowledging `protocol.shutdown`.
5. If the plugin has not exited within `EXIT_GRACE_MS` (`2_000` ms), the gateway sends `SIGTERM`; if
   it still has not exited after another `EXIT_GRACE_MS` (`2_000` ms), the gateway sends `SIGKILL`.
6. **Unexpected `stdin` / `stdout` EOF**:
   - If the plugin observes `stdin` EOF before acknowledging `protocol.shutdown`, it MUST cancel
     in-flight handlers, fail pending outgoing requests with `-32004` (`CONNECTION_CLOSED`), flush
     local state, and exit with a non-zero status.
   - If the gateway observes `stdout` EOF unexpectedly, it fails all pending outgoing requests with
     `-32004` (`CONNECTION_CLOSED`), cancels in-flight incoming handlers for that plugin, and hands
     off to its lifecycle/restart policy.

## 4. Cancellation

- **Notification**: Either side cancels an outgoing request it sent by emitting the
  `protocol.cancel` notification (no `id`):
  ```json
  {
    "jsonrpc": "2.0",
    "method": "protocol.cancel",
    "params": { "id": 10, "reason": "caller_cancelled" }
  }
  ```
  `params.id` always refers to a request previously sent by the **sender** of `protocol.cancel`.
- **Local settlement on the requester**: When the requester actively cancels its own in-flight
  request, it removes `id` from its pending table and settles the request locally with `-32800`
  (`REQUEST_CANCELLED`) immediately, without waiting for a peer reply. The connection stays open.
- **Response requirement**: Every request receives at most one and exactly one terminal response
  while the connection remains open. If the receiver aborts the handler before it finishes, the
  receiver MUST respond to `params.id` with error `-32800` (`REQUEST_CANCELLED`). If `params.id` is
  already settled or unknown, `protocol.cancel` is silently ignored.
- **Race resolution (cancel vs. completion)**: **First terminal outcome committed on the wire
  wins.**
  - On the responder: if the handler has already written its `result` (or handler `error`) before
    cancellation takes effect, that response stands and the late `protocol.cancel` is ignored;
    otherwise `-32800` is written and any later handler result is suppressed.
  - On the requester: if the requester already settled the call locally as cancelled (or timed out),
    any subsequent `result` or `error` for that `id` is silently ignored as an unmatched response.

## 5. Timeouts

| Timer | Duration | Owner | On expiry |
| --- | --- | --- | --- |
| `handshake` (`protocol.initialize`) | `10_000` ms | Gateway | Record `-32002` (`REQUEST_TIMEOUT`), do not send `protocol.initialized`, **disconnect** and terminate plugin. |
| `defaultRequest` (normal requests) | `30_000` ms | Requester | Remove `id` from pending table, settle locally with `-32002` (`REQUEST_TIMEOUT`), send best-effort `protocol.cancel` (`{ id, reason: "timeout" }`). Connection stays open. |
| `shutdown` (`protocol.shutdown`) | `5_000` ms | Gateway | Proceed immediately to `protocol.exit`, close `stdin`, and enforce `exitGrace`. |
| `exitGrace` (after `protocol.exit`) | `2_000` ms | Gateway | Escalate to `SIGTERM`, then after another `2_000` ms to `SIGKILL`. |

**Late responses after timeout**: Because the requester removes `id` from its pending table upon
timeout, any response that arrives later is silently ignored and does not affect the connection.

## 6. Error Codes

| Code | Name | When used | Retryable |
| --- | --- | --- | --- |
| `-32700` | `PARSE_ERROR` | Invalid UTF-8 or malformed JSON syntax. Connection closes immediately after best-effort reply. | `no` |
| `-32600` | `INVALID_REQUEST` | Invalid JSON-RPC 2.0 envelope, unsupported batch array, invalid `id`, duplicate in-flight `id`, or unknown top-level key. | `no` |
| `-32601` | `METHOD_NOT_FOUND` | Request method is unknown or not implemented. | `no` |
| `-32602` | `INVALID_PARAMS` | Request `params` failed schema or semantic validation. | `no` |
| `-32603` | `INTERNAL_ERROR` | Unexpected internal failure inside the receiver. | `idempotent_only` |
| `-32800` | `REQUEST_CANCELLED` | Request was cancelled via `protocol.cancel` before producing a result (matches ACP SDK). | `no` |
| `-32001` | `NOT_INITIALIZED` | Request received before handshake completed. | `yes` (after handshake) |
| `-32002` | `REQUEST_TIMEOUT` | Requester's timeout elapsed before a response arrived. | `idempotent_only` |
| `-32003` | `OUTCOME_UNKNOWN` | A side-effecting request may or may not have executed (e.g., disconnect or crash across a commit boundary). Caller MUST NOT blindly retry; query operation status by operation ID first. | `reconcile_first` |
| `-32004` | `CONNECTION_CLOSED` | Transport closed (EOF or fatal frame error) while the request was in flight. | `reconcile_first` |
| `-32005` | `CAPABILITY_UNAVAILABLE` | Required capability missing during handshake, or call invokes an ungranted capability. | `no` |
| `-32006` | `UNSUPPORTED_API_VERSION` | `apiVersion` in handshake is not supported (must be `1` for v1). Connection closes. | `no` |
| `-32007` | `IDENTITY_MISMATCH` | Plugin's reported `pluginId` in `protocol.initialize` does not match the gateway's expected manifest/config ID. Connection closes. | `no` |
| `-32008` | `PERMISSION_DENIED` | Caller is not authorized for the target resource or action (e.g., cross-plugin storage or restricted topic). | `no` |
| `-32009` | `RATE_LIMITED` | Caller exceeded a rate or concurrency limit. | `yes` (after backoff) |

## 7. Identity and Trust

- **Connection-bound identity**: The gateway binds every connection exclusively to the `pluginId`
  from the trusted manifest and `config.yaml` entry used to spawn that process. Any `pluginId` or
  caller identity field carried inside post-handshake messages is **untrusted** and MUST NEVER be
  used for authorization or attribution.
- **Handshake verification**: If the plugin's `protocol.initialize` response reports a `pluginId`
  that does not match the gateway's expected `pluginId` (or fails `PLUGIN_ID_RE`), the gateway
  rejects the handshake with `-32007` (`IDENTITY_MISMATCH`) and disconnects immediately.
- **Plugin ID format**: Reuses `PLUGIN_ID_RE` from `src/platform/webui/plugins/manifest.ts`:
  ```text
  ^[a-z][a-z0-9-]{1,40}$
  ```

## 8. Compatibility Rules and Naming

- **API major version**: Field name `apiVersion`, positive integer, value `1` for this version.
- **Allowed within `apiVersion: 1` (backward-compatible)**:
  - Adding new methods, notifications, optional capabilities, or error codes in `-32000..-32099`.
  - Adding new optional fields to `params`, `result`, or `error.data`.
- **Forbidden within `apiVersion: 1` (requires `apiVersion: 2`)**:
  - Removing or renaming existing methods, notifications, or fields.
  - Changing the type or semantics of an existing field or error code.
  - Making an optional field required.
  - Changing framing, encoding, or request ID rules.
- **Unknown items**:
  - **Unknown method** (request with `id`): respond with `-32601` (`METHOD_NOT_FOUND`), stay open.
  - **Unknown notification** (no `id`): silently ignore, stay open.
  - **Unknown fields in `params`, `result`, `error`, or `error.data`**: ignore for forward
    compatibility, stay open.
  - **Unknown top-level envelope fields**: reject with `-32600` (`INVALID_REQUEST`), stay open.
- **Capability names**: Lowercase dot-separated segments matching
  `^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$`, grouped into `required` and `optional`.
- **Method and notification names**: Lowercase dot-separated `<namespace>.<action>` matching
  `^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$`. Reserved namespaces:
  - `protocol.*`: wire lifecycle and control (defined in this document).
  - `storage.*`: per-plugin storage and logging (A11).
  - `events.*`: event subscriptions and snapshots (A12).
  - `operations.*`: side-effecting operation status lookup (A13).
  - `settings.*`: runtime settings read/update (A14).
  - `services.*`: inter-plugin service discovery (A18) and future invocation/subscriptions.
  - Domain namespaces (`topics.*`, `sessions.*`, `schedules.*`, `commands.*`, `tools.*`, `ui.*`):
    defined in P2+.

## 9. Minimal Bidirectional Method: `protocol.ping`

`protocol.ping` is available in **both** directions (gateway→plugin and plugin→gateway) after
handshake completes. Both SDK echo examples implement it to verify bidirectional RPC.

- **Request `params`**: optional object `{ payload?: string }` (defaults to `{}`).
- **Response `result`**: `{ ok: true, echo?: string }`. When `params.payload` is provided as a
  string, `result.echo` echoes it verbatim; otherwise `echo` is omitted.

## 10. Shared Conformance Fixtures

Machine-readable constants and language-independent conformance test cases live under
[`protocol/gateway-plugins/v1/`](../protocol/gateway-plugins/v1/README.md):

- `constants.json`: single machine-readable table of `apiVersion`, framing limits, request ID
  bounds, timeouts, regex patterns, built-in method names, and error codes.
- `cases/*.json`: ordered test scenarios covering both directions, same-ID concurrency, out-of-order
  responses (including deferred plugin handlers completing out of order), oversized frames
  (generated via rule, not committed as multi-MB blobs), malformed JSON, unknown
  methods/notifications/fields, cancellation, timeout with late response, both sides of handshake
  (including plugin-side handshake replies and pre-`protocol.initialized` rejection), identity
  mismatch, API version mismatch (both gateway and plugin), capability checks, half-frame EOF, and
  graceful shutdown.

## 11. Per-Plugin Storage: `storage.*`

Plugins that declare and are granted the `storage.kv` capability may call four JSON-RPC methods
backed by per-plugin key-value storage under `<configDir>/plugin-data/<pluginId>/kv/`:

| Method | Request `params` | Response `result` |
| --- | --- | --- |
| `storage.get` | `{ key: string }` | `{ found: boolean, value?: unknown }` |
| `storage.set` | `{ key: string, value: unknown }` | `{}` |
| `storage.delete` | `{ key: string }` | `{ deleted: boolean }` |
| `storage.list` | `{ prefix?: string, after?: string, limit?: number }` | `{ keys: string[], next?: string }` |

- **Keys & values**: `key` is a UTF-8 string of `1` to `256` bytes. `value` is any valid JSON value.
  `storage.list` returns keys sorted in lexicographical order, up to `200` keys per page (default
  `200`); when more keys follow, `next` is set to the last returned key for cursor pagination via
  `after`.
- **Connection-bound ownership**: Storage is scoped strictly to the session's authenticated
  `pluginId`. Any `pluginId` field passed in `params` is ignored.
- **Concurrency & durability**: Writes to the same key are serialized in arrival order; writes to
  different keys proceed concurrently. Each key is stored in a `0600` file named by the SHA-256
  digest of the key, written via temp file + `fsync` + atomic rename, and symlinks are refused on
  every directory segment and file (`O_NOFOLLOW`).
- **Limits**:
  - Key length: `1..256` UTF-8 bytes.
  - Single value size: `256 KiB` (`262_144` UTF-8 bytes of serialized JSON).
  - Total storage per plugin: `64 MiB` (`67_108_864` bytes).
  - Maximum keys per plugin: `10_000`.
  - Maximum `storage.list` page size: `200`.
- **Errors**:
  - `-32005` (`CAPABILITY_UNAVAILABLE`) or `-32601` (`METHOD_NOT_FOUND`): `storage.kv` was not
    declared in the manifest or not granted during handshake.
  - `-32602` (`INVALID_PARAMS`): parameter validation or quota limit exceeded. `error.data.reason`
    identifies the specific violation (`invalid_key`, `invalid_value`, `invalid_limit`,
    `value_too_large`, `plugin_quota_exceeded`, or `max_keys_exceeded`). Any existing value is left
    unchanged.
  - `-32603` (`INTERNAL_ERROR`): corrupted storage entry (the damaged file is logged and left on
    disk without affecting other keys), symlink refusal, or underlying filesystem error (existing
    values remain intact).
- **Trust boundary note**: This isolation is **attribution/namespace isolation only**. Enabled
  gateway plugins run under the same OS user account as the gateway process, so `storage.*` cannot
  stop a malicious plugin from reading or modifying files directly on disk.

## 12. Event Subscriptions, Gaps, and Resume: `events.*`

Plugins that declare and are granted the `events.subscribe` capability may subscribe to registered
event sources and fetch object snapshots:

| Method | Direction | Request `params` | Response `result` |
| --- | --- | --- | --- |
| `events.subscribe` | Plugin → Gateway | `{ source: string, object?: string, event?: string, after?: string }` | `{ subscriptionId: string, cursor: string }` |
| `events.unsubscribe` | Plugin → Gateway | `{ subscriptionId: string }` | `{ removed: boolean }` |
| `events.snapshot` | Plugin → Gateway | `{ source: string, object: string }` | `{ data: unknown, cursor: string }` |
| `events.deliver` | Gateway → Plugin | `{ subscriptionId: string, events: Event[], gap?: { after: string, reason: string }, ended?: { reason: string } }` | `{}` |

- **Event shape and cursors**: Each event carries `id` (globally unique), `source`, `object`,
  `type`, `at` (ISO-8601 timestamp), `cursor`, and `data`. `cursor` is opaque to plugins (internally
  `<generation>:<seq>`, with a new generation on every gateway restart); plugins should persist and
  echo it verbatim without parsing its structure.
- **Deduplication and ownership**: Calling `events.subscribe` again on the same connection for the
  same `(source, object)` returns the existing subscription without duplicate delivery.
  `events.unsubscribe` applies only to subscriptions owned by the calling connection. When a session
  closes, the gateway clears all of its subscriptions and queues immediately; any in-flight
  `events.deliver` response arriving after unsubscribe is ignored and no further batches are sent.
- **Delivery and acknowledgements**: The gateway delivers events using JSON-RPC **requests** (not
  notifications) via `events.deliver`, up to `50` events per batch while staying within
  `MAX_FRAME_BYTES` (1 MiB). At most `1` batch is in flight per plugin at a time; the next batch is
  sent only after the plugin replies `{}`. If the plugin returns an error or does not acknowledge
  within `30_000` ms, the gateway resends the exact same batch (preserving event `id`s) up to `3`
  retries (plugins must deduplicate by event `id`), then records a gap and continues.
- **Bounded queues and gaps**: Each event source keeps a ring buffer of its last `1_000` events;
- **Bounded queues and gaps**: Each event source keeps a ring buffer of its last `1_000` events
  (inter-plugin service event sources keep an independent cursor sequence and `1_000`-event ring
  buffer per `(service, object)` pair); each plugin's outbound queue is capped at `256` events or
  `1 MiB`. On overflow, the gateway drops all queued events for that subscription and records a gap.
  If a single serialized event exceeds `MAX_FRAME_BYTES` (1 MiB), that event alone is dropped with a
  gap without closing the connection. The next `events.deliver` carries `gap: { after, reason }`,
  where `after` is the last acknowledged cursor (or the `after` passed to `events.subscribe`) and
  `reason` is one of `queue_overflow`, `cursor_expired`, `generation_mismatch`, `invalid_cursor`,
  `oversized_event`, `delivery_failed`, or `provider_restarted`. When a subscription is revoked by
  its provider or terminated because the subscriber was disabled, the gateway sends a terminal
  `events.deliver` with `ended: { reason }` (`"revoked"` or `"disabled"`) and stops further
  delivery.
- **Resume and snapshot catch-up flow**:
  1. On reconnect or recovery, the plugin calls `events.subscribe({ source, object?, after })` with
     its last persisted `cursor`.
  2. If `after` matches the current generation and is still covered by the source ring buffer, the
     gateway replays subsequent events in order without duplicating already-acknowledged events.
  3. If `after` has been evicted, comes from a previous gateway generation, or is malformed, the
     gateway **does not return an error**; it creates the subscription and delivers a `gap` batch.
  4. Upon receiving `gap`, the plugin calls `events.snapshot({ source, object })` to obtain the
     current state and its `cursor` (captured before reading the snapshot so concurrent events are
     never missed), then resumes incremental consumption from that `cursor` (deduplicating any
     overlapping events by `id`).
- **Unknown source**: Subscribing to or snapshotting an unregistered `source` returns `-32602`
  (`INVALID_PARAMS`, `error.data.reason: "unknown_source"`).

## 13. Operation Deduplication and Status Lookup: `operations.*`

Plugins that declare and are granted the `operations.query` capability may inspect the status of
their own side-effecting operations keyed by `operationId`. Ledger records are persisted under
`<configDir>/plugin-data/<pluginId>/operations/` as `0600` files named by the SHA-256 digest of
`operationId`; `storage.*` cannot access this directory.

| Method | Direction | Request `params` | Response `result` |
| --- | --- | --- | --- |
| `operations.get` | Plugin → Gateway | `{ operationId: string }` | `{ status, method?, startedAt?, finishedAt?, result?, resultOmitted?, resultOmittedReason?, error? }` |

- **Mandatory `operationId` for side-effecting methods**: Capability methods marked as
  side-effecting require `params.operationId` (a UTF-8 string of `1` to `128` bytes). Missing or
  invalid values are rejected with `-32602` (`INVALID_PARAMS`,
  `error.data.reason: "invalid_operation_id"`) without executing the handler. Non-side-effecting
  methods are unaffected.
- **Durability and deduplication**:
  1. Before executing the handler, the gateway persists a `running` record (with `method` and
     parameter hash) via temp file + `fsync` + atomic rename. If persisting the start record fails,
     the gateway returns `-32603` (`INTERNAL_ERROR`) and does not execute the action.
  2. Parameters are compared via the SHA-256 digest of recursively key-sorted canonical JSON; raw
     parameters are **never** written to disk. Reusing an `operationId` with a different method or
     different parameters returns `-32602` (`INVALID_PARAMS`,
     `error.data.reason: "operation_conflict"`) without affecting the original record or in-flight
     execution.
  3. Concurrent calls with the same `operationId`, method, and parameters join the single in-flight
     execution and receive the same outcome.
  4. After execution settles, the gateway persists the result or redacted error (`fsync`) before
     replying. Subsequent retries with the same `operationId` replay the stored outcome without
     re-executing.
- **Status values (`operations.get`)**:
  - `running`: the operation is currently executing inside the gateway process.
  - `succeeded`: completed successfully with `result`. If the serialized result exceeds `256 KiB`
    (`262_144` bytes), the gateway persists only the status with `resultOmitted: true` and
    `resultOmittedReason` instead of storing the payload.
  - `failed`: failed with a redacted `error: { code, message, data? }`.
  - `unknown`: outcome cannot be determined—for example, the gateway crashed (`SIGKILL`) mid-flight
    leaving an orphaned start record, a disconnect or process exit interrupted execution, or the
    record file on disk is corrupted.
  - `not_found`: no active record exists for that `operationId` under this plugin (including
    expired records or operations belonging to another plugin).
- **Cancellation and timeouts**: When a request is cancelled via `protocol.cancel` or times out,
  the gateway replies `-32800` per Section 4 and suppresses the late RPC response, while the ledger
  continues waiting for the already-started action to finish and persists its real outcome (never
  recording cancellation as the operation outcome).
- **Ownership and retention**: Operations are isolated strictly by the connection's authenticated
  `pluginId` (any `pluginId` in `params` is ignored). Records with a known outcome (`succeeded` or
  `failed`) are retained for `7` days; `unknown` records (including corrupted or orphaned start
  records) are retained for `30` days. Each plugin is capped at `10_000` records; when the cap is
  reached, the oldest `succeeded`/`failed` records are evicted first. `running` and `unknown`
  records are never evicted for count limits; if all slots are occupied by `running` or `unknown`
  records, new operations are rejected with `-32603` (`error.data.reason: "operation_ledger_full"`).
- **Caller recovery after disconnect or timeout**:
  1. If a side-effecting call fails with `-32004` (`CONNECTION_CLOSED`), `-32002`
     (`REQUEST_TIMEOUT`), or across a restart, **do not generate a new `operationId` and retry**.
  2. If the gateway is draining for a restart and refuses a call before executing it, it returns
     `-32603` (`INTERNAL_ERROR`) with `error.data.reason: "gateway_restarting"` and removes the
     transient `running` ledger entry so the caller can retry with the same `operationId` after the
     gateway returns.
  3. After reconnecting and completing handshake, call `operations.get({ operationId })` with the
     original `operationId`:
     - `running`: still in progress; poll `operations.get` or re-send the exact same request to
       await the same result.
     - `succeeded` / `failed`: use the persisted final outcome (if `resultOmitted` is `true`,
       reconcile current state via read APIs).
     - `not_found`: the gateway never persisted the start record, so the action never started and
       may be retried safely.
     - `unknown` (or retrying the original `operationId` returns `-32003` `OUTCOME_UNKNOWN`): the
       side effect may have occurred; **do not blindly retry**—reconcile external state or involve
       an operator before taking further action.

 ## 14. Runtime Settings Delivery: `settings.*`

 Gateway plugin runtime parameters are persisted separately from `config.yaml` in
 `<configDir>/plugin-settings.json` (`0600`), isolated per `pluginId`. Unmodified keys fall back to
 manifest defaults and are not written to disk. Secret settings (`"secret": true`) store only an
 environment variable reference `{ "$env": "VAR_NAME" }`; the gateway resolves the value from
 `<configDir>/.env` or its environment, adds it to the secret redactor, and omits the key if the
 variable is unset.

 | Method | Direction | Request `params` | Response `result` |
 | --- | --- | --- | --- |
 | `settings.changed` | Gateway → Plugin | `{ revision: number, values: Record<string, unknown> }` | `{}` |

 - **Initial delivery**: At startup, the gateway passes the resolved effective values (defaults,
   valid overrides, and resolved secrets) in `protocol.initialize` (`params.config`).
 - **Live updates**: When settings are saved for a running plugin (or when `/reload` updates a
   referenced `.env` secret), the gateway serializes updates per plugin and sends
   `settings.changed { revision, values }`:
   - `{}`: accepted and applied live without restarting the plugin process.
   - `-32602` (`INVALID_PARAMS`): rejected by the plugin. For user-initiated updates, the gateway
     restores the previous stored values, increments `revision` again, and surfaces a redacted,
     truncated error message.
   - `-32601` (`METHOD_NOT_FOUND`): plugin does not support live updates; values remain saved for
     the next start.
   - Not running, connection closed (`-32004`), or timeout (`-32002`): values remain saved on disk;
     timeouts are reported as saved without confirmation that the plugin applied them.
 - **List settings (`type: "list"`) delivery**: List settings use the same `protocol.initialize`
   (`params.config`) and `settings.changed` (`params.values`) channels without introducing new
   protocol methods. Each list key maps to an array of objects (`Record<string, unknown>[]`) with
   per-field defaults populated; `"host"` fields carry the configured host ID from `config.yaml`
   (omitted or empty for the gateway's local host); per-item `"secret": true` fields are resolved
   from `{ "$env": "VAR_NAME" }` immediately before dispatch, added to the redactor, and omitted when
   the environment variable is unset.
 - **Shared fixture**: [`protocol/gateway-plugins/v1/payloads/settings-list.json`](../protocol/gateway-plugins/v1/payloads/settings-list.json)
   is shared across the gateway, Go SDK, and TypeScript SDK tests.

 ## 15. Service Discovery: `services.*`

 Plugins that declare and are granted the `services.discover` capability may query the gateway's
 service catalog for services listed in their own manifest's `services.uses`, and (with
 `events.subscribe`) subscribe to change notifications on the `gateway.services` event source.

 | Method | Direction | Request `params` | Response `result` |
 | --- | --- | --- | --- |
 | `services.list` | Plugin → Gateway | `{ id?: string }` | `{ services: DiscoveredService[] }` |

 - **Visibility boundary**: `services.list` only returns services declared in the calling plugin's
   loaded manifest `services.uses` (preserving manifest order). Passing an `id` that is not in the
   caller's `services.uses` returns `{ services: [] }` without revealing whether any other plugin
   provides it.
 - **Entry fields (`DiscoveredService`)**:
   - `id` (`string`), `optional` (`boolean`), `requiredVersion` (`string`).
   - `status`: `"available"` (provider running and version matches), `"unavailable"` (provider
     enabled and version matches, but currently starting, stopping, stopped, failed/retrying, or
     auto-disabled), `"version_mismatch"` (provider version does not satisfy `requiredVersion`), or
     `"missing"` (no enabled plugin provides this service).
   - `providerId`, `version`, `title`: present when a provider exists; omitted when `"missing"`.
   - `reason`: present when `status` is not `"available"`, explaining the missing provider,
     required vs. provided version mismatch, or provider unavailability.
   - `actions` (`{ id, title, effect }[]`) and `events` (`{ id, title }[]`): intersection of actions
     and events declared by both the provider's `services.provides` and the caller's
     `services.uses` (empty for `"missing"` and `"version_mismatch"`).
 - **Change notifications (`gateway.services`)**: Registered on the A12 event bus with `object` set
   to the service `id` and `type` one of `service.added`, `service.removed`,
   `service.version_changed`, or `service.status_changed`. Live delivery, cursor catch-up replay,
   and `events.snapshot` are all strictly filtered to services declared in the subscribing plugin's
   `services.uses` (`events.snapshot` accepts either a declared service `id` or `"*"`).
 - **Shared payload fixture**: [`protocol/gateway-plugins/v1/payloads/services-list.json`](../protocol/gateway-plugins/v1/payloads/services-list.json)
   provides a canonical `services.list` payload verified by the gateway, Go SDK, and TypeScript SDK.

 ## 16. Inter-Plugin Service Calls: `services.call` and `services.invoke`

 Plugins that declare and are granted the `services.call` capability may invoke actions provided by
 other enabled plugins through the gateway. Enabling a plugin in `config.yaml` trusts it: the
 gateway does not show confirmation cards or maintain a separate authorization store. The gateway
 enforces enabled state, manifest declarations, version compatibility, concurrency limits, cycle and
 depth bounds, deadlines, and write deduplication; resource- or level-specific authorization is
 enforced by the provider at execution time.

 | Method | Direction | Request `params` | Response `result` |
 | --- | --- | --- | --- |
 | `services.call` | Plugin → Gateway | `{ service, action, params?, operationId?, timeoutMs?, parent? }` | Provider's `result` |
 | `services.invoke` | Gateway → Provider | `{ service, action, params, context }` | Action result |

 - **Origin and `context`**: The gateway populates `services.invoke`'s `context` exclusively from
   transport identity and active call state; any caller-supplied origin fields (`caller`, `chain`,
   `context`, `callToken`, `deadlineMs`) in `services.call` are ignored:
   - `caller` (`string`): authenticated `pluginId` of the calling connection.
   - `chain` (`string[]`): ordered list of plugin IDs along the call path (`[caller]` for a root
     call, appending the caller on each nested hop).
   - `deadlineMs` (`number`): remaining deadline in milliseconds when dispatched to the provider.
   - `callToken` (`string`): random single-call token valid only while this `services.invoke` is
     in flight and only on the provider's current connection.
   - `operationId` (`string`, optional): caller-supplied operation ID (required when `effect: true`).
 - **Eligibility and authorization boundary**:
   - **Gateway check**: both plugins must be enabled in `config.yaml`, the provider must be
     available, the caller's manifest `services.uses` must declare the service and action, and the
     provider's version must satisfy the caller's version range. Undeclared services/actions or a
     disabled caller fail with `-32008` (`PERMISSION_DENIED`).
   - **Provider check**: per-resource or collaboration-level checks (for example observe / assist /
     manage) are evaluated by the provider using `context.caller`. Returning `-32008`
     (`PERMISSION_DENIED`) is forwarded verbatim to the caller with `error.data.from: "provider"`.
   - **Pre-dispatch re-check and non-retraction**: queued calls are re-checked for enabled state,
     manifest declaration, and remaining deadline right before dispatch. If the caller was disabled
     or its manifest dropped the declaration during reload while queued, the call is not sent to
     the provider and fails with `-32008`. **Calls already dispatched to the provider are not
     retracted**; only subsequent calls are blocked. If the provider lowers a caller's level mid-way,
     the provider rejects the call with `-32008` upon execution.
 - **Cycle prevention and depth limit**:
   - When a provider invokes another service while handling `services.invoke`, the SDK automatically
     passes its received `callToken` as `parent`.
   - If the target provider is already in `chain` (e.g. A → B → A) or depth exceeds `4` hops (the
     5th hop is blocked), the gateway rejects with `-32602` (`INVALID_PARAMS`, `data.reason` of
     `"call_cycle"` or `"max_depth_exceeded"`).
   - Forged, expired, or another plugin's/connection's `parent` token is rejected with `-32602`
     (`data.reason: "invalid_parent"`).
   - Calls without `parent` are treated as new root calls and bounded by the concurrency/queue limits.
 - **Concurrency and queue limits**:
   - At most `8` concurrent calls per provider, plus a queue of at most `64` waiting calls; at most
     `32` in-flight (including queued) calls per caller. Exceeding any limit fails immediately with
     `-32009` (`RATE_LIMITED`, `data.reason`: `"caller_limit_exceeded"` or `"provider_queue_full"`).
 - **Deadlines and cancellation**:
   - Effective timeout is `min(timeoutMs ?? 30_000, 30_000)`. Nested calls cannot exceed the outer
     call's remaining time; if the outer deadline has elapsed, `-32002` (`REQUEST_TIMEOUT`) is
     returned immediately.
   - Caller `protocol.cancel` and timeouts cancel queued calls or propagate `protocol.cancel` to the
     provider.
 - **Side-effecting actions (`effect: true`) and disconnects**:
   - Actions declared with `effect: true` require `operationId` (missing or invalid returns
     `-32602`) and run through the A13 operation ledger isolated per caller `pluginId`.
   - A provider-side `-32008` rejection means the write did not execute: the ledger records `failed`
     (never `unknown`), and replaying the same `operationId` returns the same `-32008` error.
   - If the provider disconnects mid-execution: `effect: true` actions return `-32003`
     (`OUTCOME_UNKNOWN`), are recorded as `unknown`, and will not re-execute on replay;
     `effect: false` actions return `-32004` (`CONNECTION_CLOSED`).
   - If the caller disconnects: its queued calls are cancelled immediately, while already-dispatched
     `effect: true` calls continue awaiting the provider so the ledger persists the real outcome.
 - **Error codes and provider error sanitization**:
   - Missing/uninstalled or config-disabled provider (`provider_missing`), auto-disabled provider
     (`provider_disabled`), incompatible version (`version_mismatch`), undeclared provider action
     (`action_unavailable`), or unavailable/crashing provider (`provider_unavailable`) fail
     immediately with `-32005` (`CAPABILITY_UNAVAILABLE`) and `error.data.reason`.
   - Provider errors are forwarded with `error.data.from: "provider"`. Providers cannot spoof
     wire-protocol errors: `-32700`, `-32600`, `-32001`, `-32004`, and `-32005` returned by a
     provider are rewritten to `-32603` (`INTERNAL_ERROR`) with `error.data.from: "provider"`.
 - **Audit logging**: The gateway logs only caller, provider, service, action, outcome (`ok` or
   error code), duration, and `operationId`—never `params` or `result`.
 - **Shared payload fixture**: [`protocol/gateway-plugins/v1/payloads/services-call.json`](../protocol/gateway-plugins/v1/payloads/services-call.json)
   provides canonical `services.call`, `services.invoke`, and provider-denied error payloads
   verified by the gateway, Go SDK, and TypeScript SDK.

 ## 17. Inter-Plugin Event Subscriptions: `services.publish`, `services.authorize`, `services.snapshot`, and `services.revoke`

 Provider plugins granted the `services.provide` capability may publish events declared in their
 manifest and revoke active subscriptions; subscribers reuse Section 12's `events.subscribe`,
 `events.unsubscribe`, and `events.snapshot` with `source: "service:<serviceId>"` and a required
 `object`, sharing A12's bounded queues, gap detection, and cursor catch-up. The gateway stores no
 authorization grants and shows no confirmation cards; per-resource access is decided live by the
 provider.

 | Method | Direction | Request `params` | Response `result` |
 | --- | --- | --- | --- |
 | `services.publish` | Provider → Gateway | `{ service, event, object, id, data }` | `{ id, cursor, deduplicated }` |
 | `services.authorize` | Gateway → Provider | `{ service, event, object, context }` | `{ allow: boolean }` |
 | `services.snapshot` | Gateway → Provider | `{ service, object, context }` | `{ data: unknown }` |
 | `services.revoke` | Provider → Gateway | `{ service, object?, caller? }` | `{ revoked: number }` |

 - **Publishing and deduplication (`services.publish`)**: `service` must be owned by the calling
   plugin and `event` must be declared in its manifest `services.provides[].events`, otherwise the
   gateway rejects with `-32008` (`PERMISSION_DENIED`). The gateway keeps the last `1_000` event IDs
   per `(service, object)`: republishing a seen `id` returns the original `cursor` with
   `deduplicated: true` without enqueueing or advancing the sequence.
 - **Per-resource cursors and non-leakage**: Each `(service, object)` maintains an independent cursor
   sequence and `1_000`-event ring buffer so activity on other resources never causes cursor jumps or
   buffer evictions. Access denial and missing resources always return the exact same error code and
   message (`-32008`, `"access denied or resource unavailable"`), leaking nothing through responses,
   gaps, sequence numbers, or logs.
 - **Subscription authorization (`services.authorize`)**: On
   `events.subscribe({ source: "service:<id>", object, event?, after? })`, the gateway requires
   `object`, checks that the subscriber's manifest `services.uses` declares the service and event,
   and calls `services.authorize { service, event, object, context }` on the provider (`context`
   follows Section 16 with gateway-populated `caller`, `chain`, `deadlineMs`, and `callToken`).
   `{ allow: false }`, any provider error, unimplemented (`-32601`), or a `30_000` ms timeout all
   count as denial and return the uniform `-32008` error.
 - **Snapshot catch-up (`services.snapshot`)**: On
   `events.snapshot({ source: "service:<id>", object })`, the gateway captures the `(service, object)`
   cursor before calling `services.snapshot { service, object, context }` on the provider. The
   provider replies `{ data }` or rejects with `-32008` (normalized to the uniform `-32008` error).
   Events published while waiting for the snapshot remain in the ring buffer so the subscriber can
   consume only events newer than the snapshot cursor.
 - **Immediate revocation and race handling (`services.revoke`)**: When a provider calls
   `services.revoke { service, object?, caller? }`, the gateway immediately removes matching
   subscriptions, drops queued unsent events, suppresses retries on in-flight batches, and delivers a
   single terminal `events.deliver({ subscriptionId, events: [], ended: { reason: "revoked" } })`.
   Any `services.authorize` or `services.snapshot` already in flight when `services.revoke` arrives
   is invalidated so a late `{ allow: true }` never creates a subscription.
 - **Reconnects, restarts, and disabling**:
   - Reconnecting subscribers and gateway restarts always re-run `services.authorize`; if allowed,
     delivery resumes from `after` or emits a gap; if denied, nothing is delivered.
   - When a provider exits or becomes unavailable, active subscriptions are retained and paused. Once
     the provider recovers, the gateway re-runs `services.authorize` for each paused subscription:
     re-allowed subscriptions receive a `gap: { reason: "provider_restarted" }` to fetch a fresh
     snapshot and continue; denied ones terminate with `ended: { reason: "revoked" }`.
   - Disabling a subscriber in configuration or removing its `uses` declaration immediately clears
     its service subscriptions.
 - **Slow subscriber isolation**: `services.publish` returns immediately without waiting for
   subscriber acknowledgements; each subscriber has its own bounded queue so a slow subscriber only
   triggers its own `queue_overflow` gap.
 - **Shared payload fixture**: [`protocol/gateway-plugins/v1/payloads/services-events.json`](../protocol/gateway-plugins/v1/payloads/services-events.json)
   provides canonical publish, authorize, snapshot, revoke, deliver, gap, ended, and denial payloads
   verified by the gateway, Go SDK, and TypeScript SDK.

 ## 18. Session-Authenticated Actions and MCP Tools: `sessions.call`

 Plugins that declare `capabilities.required: ["sessions.actions"]` and `contributes.sessionActions`
 receive authenticated calls from gateway-driven agent sessions via `fleetherd plugin-call` or
 (optionally) `contributes.tools` over `fleetherd mcp`. Each `sessionActions` entry is
 `{ id, title, params? }`; `params` says what JSON object the action takes.
 `fleetherd plugin-actions [plugin]` lists, per running plugin, the actions the calling session may
 call (one only a `bound` tool references is listed only in a session bound to it), with `title`
 and `params`.

 | Method | Direction | Request `params` | Response `result` |
 | --- | --- | --- | --- |
 | `sessions.call` | Gateway → Plugin | `{ action: string, params: object, context: { conversation, platform, agent, topic?, host?, cwd?, callToken } }` | `unknown` (JSON value) |

 - **Trusted `context`**: The gateway constructs `context` solely from the verified IPC session turn
   token (or, for a `trusted: true` external MCP caller acting from a `hosted` topic matching its
   `agents:` list, from that topic's bound agent, host, and cwd) and never merges caller-supplied
   `params` into `context`. Untrusted external MCP callers, coordination topics, and non-hosted
   topics are rejected.
 - **`callToken`**: minted by the gateway for this call, valid until the call returns, and good for
   one use. A `grants.request` that passes it as `sessionCallToken` is decided by the calling
   conversation's `delegation.confirm`, as a sub-task proposed there would be: `false` approves and
   posts a record card without buttons in that conversation; `'first'` does the same once the person
   has approved every requested agent in that conversation's tree, and otherwise puts the card up
   there; `true` always puts the card up there. Without it, or with a spent one, `grants.request`
   asks as before.
 - **Limits and cancellation**: `params` must be a JSON object of at most `64 KiB` (`65_536` bytes).
   Default timeout is `5_000` ms (max `30_000` ms); timeout or caller disconnect propagates
   `protocol.cancel` to the plugin.
 - **Conversation lifecycle events (`gateway.conversations`)**: Plugins declaring `sessionActions`
   may subscribe to `source: "gateway.conversations"` (`conversation.ended` / `conversation.deleted`)
   and only receive events for conversations that actually called them.
 - **Optional MCP tools (`contributes.tools`)**: Each tool `{ name, description, action, inputSchema }`
   maps to a declared `sessionActions` ID (`name`: `/^[a-z][a-z0-9_]{0,63}$/`, `description` ≤ 500
   chars, strict object `inputSchema` with primitive properties only). `fleetherd mcp` queries active
   plugin tools with a `3_000` ms timeout fallback, exposes them as `<plugin>_<tool>` without
   `_meta["anthropic/alwaysLoad"]`, validates arguments, routes through `sessions.call`, and caps
   text output at `64 KiB` UTF-8.
 - **Standalone CLI commands (`contributes.cli`)**: Optional object `{ name, description?, subcommands: [{ name, action, description?, args?, options? }] }`
   where `name` and subcommand/option names match `/^[a-z][a-z0-9-]{0,63}$/` (`help` and `json` option
   names and `-h` are reserved), and every `subcommands[].action` references a declared
   `sessionActions` ID. The gateway generates the shim and `--help`, parses typed args/options plus
   `--json <json|->` (64 KiB cap), derives `plugin-actions` param docs when `sessionActions[].params`
   is omitted, skips colliding names (existing `PATH` commands, gateway commands, or earlier plugins),
   and dispatches through `sessions.call` with identical identity, permissions, timeout, and exit codes.
   Fixture: [`protocol/gateway-plugins/v1/payloads/plugin-cli.json`](../protocol/gateway-plugins/v1/payloads/plugin-cli.json).
 - **Shared payload fixture**: [`protocol/gateway-plugins/v1/payloads/sessions-call.json`](../protocol/gateway-plugins/v1/payloads/sessions-call.json)
   is verified by the gateway, Go SDK, and TypeScript SDK.

 ## 19. Views: `views.asset`, `views.open`, `views.close`, `views.call`, and `ui.emit`

 Plugins granted the `ui.views` capability may declare web views in `manifest.json` under `contributes.views: [{ id, title, place: "page" | "side" | "topic", ui? }]`. A view runs on the Web UI page itself: an ES module whose default export is a `defineView(...)` from `sdk/webview`, mounted into an element of its own ([gateway-plugins.md](gateway-plugins.md#plugin-views-uiviews)).

 | Method | Direction | Request `params` | Response `result` |
 | --- | --- | --- | --- |
 | `views.asset` | Gateway → Plugin | `{ view, part: "html" \| "js" \| "css" \| "file", offset, name? }` | `{ text, next? }` |
 | `views.open` | Gateway → Plugin | `{ instance, view, params?, context: { operator, topic?, view } }` | `{ ok?: boolean }` |
 | `views.close` | Gateway → Plugin (notification) | `{ instance, view, reason }` | — |
 | `views.call` | Gateway → Plugin | `{ instance, view, method, params?, context: { operator, actor, pluginId, topic?, view } }` | arbitrary JSON value (<= 1 MiB minus envelope) |
 | `views.stream` | Gateway → Plugin | `{ instance, view, streamId, purpose, mode: "duplex" \| "download", channel, params?, context }` | `{ ok: true, filename?, contentType?, maxBytes?, maxFrameBytes?, dropPolicy? }` |
 | `ui.emit` | Plugin → Gateway | `{ instance?, view?, event, data? }` | `{ delivered: number }` |

 - **Asset loading**: `html` is markup the page puts into the view's element before mounting it, `js` the view's ES module, `css` its stylesheet; a missing part is empty text. `file` is a file beside `index.js` that the module imports (a code-split chunk), named by `name`: one path segment matching `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.(js|css)$`; a missing file is an error. Each `views.asset` chunk MUST be at most `256 KiB` UTF-8 and one file MUST NOT exceed `5 MiB`. `next` is omitted on the final chunk and must strictly advance past `offset`.
 - **Serving**: the gateway fetches `html`, `js` and `css` once per plugin generation and view, and answers `POST /api/gateway-plugins/views/open` with `{ ok, instance, title, place, assets: { html, js?, css? } }`, where `js` and `css` are `api/gateway-plugins/views/assets/<plugin>/<dir>/index.{js,css}` and `<dir>` is a 22-character hash of the script and stylesheet (views with the same code share it). `GET` of a file in that directory serves it behind the session gate, compressed, with `Cache-Control: private, max-age=31536000, immutable`; a chunk is fetched from the plugin (`part: "file"`) the first time it is asked for. Unknown plugins, directories and names answer `404`. Before caching a stylesheet the gateway confines rules for the whole document (`html`, `body`, `:root`) or every element (`*`, bare tags) to `[data-gwp-view-plugin="<plugin>"]`, the attribute on each view's element.
 - **Instances and session binding**: `views/open` mints a 32-byte random hex `instance` bound to the caller's login session and sends `views.open`; a view whose `ui` is higher than the gateway supports is refused with `ui_unsupported` before the plugin is asked. The page keeps an open view mounted while it is hidden or closed and heartbeats its instance (`POST /api/gateway-plugins/views/heartbeat`; `10 min` without one expires it); `POST /api/gateway-plugins/views/close` ends it, and logging out ends every instance of that session.
 - **Calls and events**:
   - `POST /api/gateway-plugins/views/call` verifies instance ownership, enforces a maximum of `32` in-flight calls per instance (`429`), a `30s` default/max timeout, and a `1 MiB` minus envelope (`1044480` bytes) payload cap (`413`), then forwards `views.call` with gateway-minted `context`. An aborted request sends `protocol.cancel` to the plugin.
   - `ui.emit` targets either a single `instance` or all open instances of `view` owned by the calling plugin, routing over the existing WebUI SSE stream only to connections belonging to the owning login session. After the stream reconnects the page tells open views (`onMissedEvents`) so they catch up; a plugin restart invalidates its instances and cached files.
 - **Shared payload fixture**: [`protocol/gateway-plugins/v1/payloads/views.json`](../protocol/gateway-plugins/v1/payloads/views.json).
 - **Bounded binary data streams & file downloads (`views.stream`)**:
   - `POST /api/gateway-plugins/views/stream` validates `instance` ownership for the current login session, enforces per-instance (`8`) and per-plugin (`32`) active stream caps (`429`), allocates a 32-byte random single-use `streamId` (`30s` attach TTL) and a single-use `dataSocket` channel token, and calls `views.stream` on the plugin.
   - After the `dataSocket` NDJSON handshake, the plugin and gateway exchange 4-byte big-endian uint32 length-prefixed binary frames (ceiling `16 MiB` per frame). Oversize headers abort immediately without buffering.
   - In `duplex` mode (live frames, previews, chunked uploads), the WebUI host opens a same-origin WebSocket to `/api/gateway-plugins/views/stream/<streamId>` (strict `Origin` check `403`, session auth `401`, uniform `404` on unknown/foreign/expired/replayed stream) and relays `ArrayBuffer` frames over `MessageChannel` (`streamOpen`, `streamSend`, `streamClose`, `streamOpenResult`, `streamData`). Slow consumers either drop older frames (`dropPolicy: "drop-oldest"`) or hit the `4 MiB` buffer cap (`slow_consumer`) without ever blocking control `views.call` RPCs.
   - In `download` mode, `GET /api/gateway-plugins/views/stream/<streamId>` streams framed plugin bytes directly as `Content-Type: application/octet-stream`, `Content-Disposition: attachment` (sanitized filename), `X-Content-Type-Options: nosniff`, and `Cache-Control: no-store`, enforcing `maxBytes` (default `100 MiB`, ceiling `256 MiB`) on the fly and destroying the HTTP response on mid-stream error/oversize so the browser marks the download incomplete and can retry with a new stream.
   - Shared fixture: [`protocol/gateway-plugins/v1/payloads/views-stream.json`](../protocol/gateway-plugins/v1/payloads/views-stream.json).

 ## 20. Declarative WebUI Entries and Managed-Topic Controls: `ui.set-entries` and `ui.action`

 Plugins granted the `ui.entries` capability declare static entry descriptors in `manifest.json` under `contributes.entries: [{ id, where, title, icon, show, view?, action? }]` (`where`: `"activity" | "topic-tool" | "topic-menu" | "message-menu"`; `show`: `"always" | "set"`; `view` and `action` are mutually exclusive; `icon` must match `/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/`).

 | Method | Direction | Request `params` | Response `result` |
 | --- | --- | --- | --- |
 | `ui.set-entries` | Plugin → Gateway | `{ conversation?, items: [{ id, visible, title?: LocalizedText, badge?: number \| "dot" \| null }] }` | `{ ok: true, scope, count }` |
 | `ui.action` | Gateway → Plugin | `{ entry, action, context: { operator, actor, pluginId, conversation?, topic?, message? } }` | `{ message?, openView?: { view, topic?, params? } }` |

 - **Scope and replacement**: `ui.set-entries` replaces the entire dynamic entry set for the specified scope (`"global"` when `conversation` is omitted, or that specific `conversation`). Conversation-scoped updates require the plugin to own the managed topic or have prior session-action authorization for that conversation.
 - **Localized titles**: `title` in both `contributes.entries[]` and `ui.set-entries` items accepts `LocalizedText` (a plain string or `{ "default": "...", "<bcp47-locale>": "..." }`, matching the manifest rule). Both TypeScript (`LocalizedText` in `sdk/typescript/src/localized-text.ts`) and Go (`LocalizedText` / `EntryItem.TitleLocalized` in `sdk/go/localized_text.go`) SDKs support this shape.
 - **Action invocation and `openView` validation**: `POST /api/gateway-plugins/entries/action` forwards to `ui.action` with gateway-minted `context`. If the plugin returns `openView`, `openView.view` must be declared in that plugin's `contributes.views`.
 - **HTTP routes and SSE**: `GET /api/gateway-plugins/entries` returns resolved entries across running plugins; changes broadcast `gateway-plugin-entries-changed` over WebUI SSE. Entries clear automatically when a plugin stops, crashes, or is disabled, or when a conversation ends.
 - **Managed-topic human controls**: `POST /api/topics/managed-control` accepts `{ topic, action }` (`"pause" | "resume" | "takeover" | "handback" | "terminate" | "pause-all" | "resume-all"`), enforces B17/B18 human-over-plugin transition rules (`pause-all`/`resume-all` on `primary` topics only), works even when the owning plugin is offline, and re-broadcasts the updated topic list.
 - **Shared payload fixture**: [`protocol/gateway-plugins/v1/payloads/entries.json`](../protocol/gateway-plugins/v1/payloads/entries.json) is verified by the gateway, Go SDK (`sdk/go/entries.go`), and TypeScript SDK (`sdk/typescript/src/entries.ts`).

## 21. Managed Topic Turn Lookup & Full Reply: `topics.turn`

Plugins granted the `topics.manage` capability may query a turn of an owned managed topic via `topics.turn`. Topic ownership checks are identical to other `topics.*` methods (`-32008` `PERMISSION_DENIED` for unowned or foreign topics).

| Method | Direction | Request `params` | Response `result` |
| --- | --- | --- | --- |
| `topics.turn` | Plugin → Gateway | `{ topicId, turnId?, turnSeq?, includeFullReply? }` | `{ turn?, fullReplyStatus?, fullReply? }` |

- **Default behavior (`includeFullReply` omitted or `false`)**: Unchanged. `topic.turn.ended` events, `topics.get`, and default `topics.turn` keep `turn.reply` bounded to 4,000 characters and omit `fullReplyStatus` and `fullReply`. Passing an unknown `turnId` or `turnSeq` returns `-32602` (`INVALID_PARAMS`).
- **Turn selection across restarts**: `turnSeq` (1-based conversation turn sequence from `history.db`, also included on `topic.turn.ended` and `TopicTurnRecord.turnSeq`) and `turnId: "history-<seq>"` resolve directly from `history.db` even after a gateway restart. Pre-restart in-memory `turn-<uuid>` IDs are not persisted across restarts; querying one after a restart returns `fullReplyStatus: "unavailable"` when `includeFullReply: true` (or `-32602` when `false`).
- **Full reply (`includeFullReply: true`)**: Reads the turn's stored agent reply from `history.db` up to the 200,000-character capture cap (`READ_CHAR_BUDGET`) and always sets `fullReplyStatus` to distinguish all four outcomes:
  - `"complete"`: Non-empty full reply read from history below the 200k cap; `fullReply` (and `turn.reply`) contains the full text.
  - `"empty"`: The turn exists in history and ended with empty reply text (e.g. a tool-only turn); `fullReply` is `""`.
  - `"truncated"`: The stored reply hit the 200k cap (`text.length >= 200_000`); `fullReply` (and `turn.reply`) contains up to 200,000 captured characters. Because truncation is inferred from stored length (`>= 200_000`), an untruncated reply of exactly 200,000 characters may be reported as `"truncated"`, and a reply truncated right before trailing whitespace removed by `.trim()` may be reported as `"complete"`.
  - `"unavailable"`: The turn was not found (including pre-restart `turn-<uuid>` after restart), has no recorded reply in history, or is still running without output; `fullReply` is omitted (and `turn` is omitted when the turn itself is not found).
- **Shared payload fixture**: [`protocol/gateway-plugins/v1/payloads/topics-manage.json`](../protocol/gateway-plugins/v1/payloads/topics-manage.json) (`getTurnFullReply*`) is verified by the gateway, Go SDK (`sdk/go/topics.go`), and TypeScript SDK (`sdk/typescript/src/topics.ts`).

## 22. Managed Topic Sidebar Status: `topics.set-status`

Plugins granted the `topics.manage` capability may set or clear a short plain-text status label and optional hover tooltip on an owned managed topic via `topics.set-status`. Topic ownership checks are identical to other `topics.*` methods (`-32008` `PERMISSION_DENIED` for unowned or foreign topics).

| Method | Direction | Request `params` | Response `result` |
| --- | --- | --- | --- |
| `topics.set-status` | Plugin → Gateway | `{ topicId, text?, tooltip?, tone? }` | `{ topicId, status?, changed }` |

- **Validation & plain-text safety**: `text` and `tooltip` accept a `LocalizedText` (plain string or locale map with `default` and BCP-47 keys). `text` is capped at 160 characters and forbids control characters and newlines; `tooltip` is capped at 500 characters and forbids control characters other than `\n`. `tone` is `"warn"` (the status waits for the person) or left out. Supplying `tooltip` without `text` returns `-32602` (`INVALID_PARAMS`). Values are rendered strictly as escaped plain text (never HTML).
- **Clear & deduplication**: Omitting `text` or setting `text: null` clears the status. Repeated calls with an identical `status` return `{ changed: false }` without persisting or rebroadcasting.
- **Persistence & inactive plugin hiding**: Status persists with managed-topic metadata across gateway restarts and is preserved across `topics.ensure` metadata updates. When the owning plugin is not active/ready, the gateway omits `status` from WebUI topic metadata so stale status is never shown.
- **Shared payload fixture**: [`protocol/gateway-plugins/v1/payloads/topics-manage.json`](../protocol/gateway-plugins/v1/payloads/topics-manage.json) (`setStatus*`, `clearStatus*`) is verified by the gateway, Go SDK (`sdk/go/topics.go`), and TypeScript SDK (`sdk/typescript/src/topics.ts`).

## 23. Ordinary Topic Delegation, Incremental Read & Cross-Session Delivery: `topics.create-ordinary`, `topics.read-messages`, `topics.deliver`

Plugins granted the `topics.manage` capability may create ordinary (unmanaged) topics with the same defaults as manual WebUI topic creation, read topic messages incrementally by monotonic message ID cursor, and deliver cross-session messages between main, duty, and executor topics.

| Method | Direction | Request `params` | Response `result` |
| --- | --- | --- | --- |
| `topics.create-ordinary` | Plugin → Gateway | `{ operationId?, platform?, channel?, under?, agentId?, host?, cwd?, project?, title?, task?, source?, workId?, model?, effort? }` | `{ topicId, conversationKey, platform, channel, thread?, link, agentId, host?, cwd, title, deliveryStatus?, deduplicated }` |
| `topics.read-messages` | Plugin → Gateway | `{ topicId, sinceMessageId?, limit?, includeTools? }` | `{ topicId, conversationKey, link, agentId, host?, cwd, title?, busy, backgroundTasks?, waitingForHuman, latestTurn?, messages, nextMessageId, hasMore }` |
| `topics.deliver` | Plugin → Gateway | `{ operationId?, topicId, text, display?, source, sourceTopicId?, workId?, noticeOnly?, urgent?, notifyTitle? }` | `{ topicId, conversationKey, status, source, workId?, deduplicated, pushStatus? }` |

- **Manual parity & plugin independence (`topics.create-ordinary`)**: Explicit `agentId`, `host`, `cwd`, or `project` take priority; otherwise the gateway resolves the ordinary default agent (`routing.default`) and its default working directory. Created topics are stored as ordinary topics with no `managed` record, so disabling or stopping the plugin leaves them intact and usable. Duplicate calls with the same `operationId` return the cached result without creating duplicate topics or dispatching duplicate work.
- **Incremental cursor reading (`topics.read-messages`)**: Reads verbatim messages strictly after `sinceMessageId` and returns a monotonic `nextMessageId`. Tool call rows (`role === "tool"`) are omitted by default (`includeTools: false`) while still advancing `nextMessageId`; pass `includeTools: true` only when explicit deep verification is requested.
- **Topic `backgroundTasks` count (`topics.get`, `topics.list`, `topics.read-messages`, `topic.turn.ended`)**: Sums the agent's own reported background tasks with any fixed-session waking `--bash` commands (`schedule background`, `schedule add --bash … --wake`) for that conversation, from command start until the waking turn begins (including the gap between command exit and wake start). Non-waking commands and other topics are excluded; when the agent does not report background tasks and no waking command is pending, the field is omitted.
- **Guarded cross-session delivery (`topics.deliver`)**: Requires explicit `source` attribution (and optional `workId`), queues behind running turns (`queue: true`), enforces `CrossSessionGuard` anti-loop/rate limits, and refuses private agents, external coordination topics, and paused plugins. `display` is what the topic’s page shows in place of `text`, for a message whose answer says it in full; the agent is still given `text`. Setting `noticeOnly: true` posts an unread notice directly to the topic without waking an agent turn (`status: "posted"`). Setting `urgent: true` also triggers platform Web Push when available (`pushStatus: "sent" | "unavailable"`), degrading cleanly to the on-page topic notice when push is unavailable.
- **Ordinary topic observation, pagination & scheduled task failures**: Authorized plugins (such as `super-agent`) may pass `includeOrdinary: true` to `topics.list` and receive read-only `topic.inbound` / `topic.turn.ended` events with `ordinary: true` (private agents are always excluded). `topics.list` accepts optional `limit` (`1..500`, default `100` when `cursor` is given) and `cursor` (exclusive lower-bound `topicId`) and returns `nextCursor` when more topics remain, automatically capping each page's payload well below `MAX_FRAME_BYTES`; callers omitting both `limit` and `cursor` receive the unpaginated list as before. If any gateway response still exceeds `MAX_FRAME_BYTES`, the gateway replies immediately with `-32603` (`INTERNAL_ERROR`) and `data: { reason: "frame_too_large", method }` while keeping the connection open. Gateway scheduled-task failures are published on `gateway.triggers` as `schedule.failed`.
- **Shared payload fixture**: [`protocol/gateway-plugins/v1/payloads/topics-manage.json`](../protocol/gateway-plugins/v1/payloads/topics-manage.json) (`listRequest`/`listResult`, `createOrdinary*`, `readMessages*`, `deliver*`) is verified by the gateway, Go SDK (`sdk/go/topics.go`), and TypeScript SDK (`sdk/typescript/src/topics.ts`).

## 24. Stopping an ordinary topic's active turn: `topics.stop`

`topics.stop` is a **separate capability** (not bundled into `topics.manage` and not restricted to any specific plugin ID) that lets an authorized plugin stop the active turn of an ordinary topic with the same effect as a human sending `/stop` (cancelling the current turn, pending asks/transcripts, sub-agents, and side questions while preserving the conversation, session, and context).

| Method | Direction | Request `params` | Response `result` |
| --- | --- | --- | --- |
| `topics.stop` | Plugin → Gateway | `{ operationId, topicId, reason?, sessionCallToken?, cardActionToken? }` | `{ topicId, conversationKey, status, stopped, outcome, actor, stoppedAt, subAgentsStopped?, sideQuestionsStopped? }` |

- **Human-only gateway authorization**: Exactly one of `sessionCallToken` or `cardActionToken` is required.
  - `sessionCallToken` must resolve to an active human-initiated turn (`askedByPerson === true`) and must **not** originate from a duty or background work session (`managed.role === "work"` is refused with `PERMISSION_DENIED` / `work_session_forbidden`).
  - `cardActionToken` is a single-use token minted by the gateway on a real human button click and delivered in `card.action` events (`gateway.cards`). Replays, expired tokens, or tokens belonging to another plugin are refused (`invalid_card_action_token`).
- **Target guards**: Topics belonging to `private: true` agents (`private_agent_forbidden`) and managed topics (`managed_topic_forbidden`) are always refused. When the target ordinary topic has nothing running, the gateway truthfully returns `{ status: "idle", stopped: false, outcome: "idle" }`.
- **Stalled reconnect count (`reconnectStalls`)**: `topics.list` summaries include optional `reconnectStalls` (omitted when `0`) so patrol plugins can observe stalled restart-reconnect loops; stopping a running turn clears `reconnectStalls`.
- **Shared payload fixtures**: [`protocol/gateway-plugins/v1/payloads/topics-stop.json`](../protocol/gateway-plugins/v1/payloads/topics-stop.json) and [`protocol/gateway-plugins/v1/payloads/ui-cards.json`](../protocol/gateway-plugins/v1/payloads/ui-cards.json) (`actionEvent.actionToken`), verified by the gateway, Go SDK (`sdk/go/topics.go`, `sdk/go/cards.go`), and TypeScript SDK (`sdk/typescript/src/topics.ts`, `sdk/typescript/src/cards.ts`).

## 25. Plugin Notifications & Web Push: `ui.notify`

Plugins granted the `ui.notifications` capability may publish user-facing notifications via `ui.notify`. Notifications persist across restarts, appear in the WebUI Notifications panel (with unread counts, mark-as-read, and click-to-open target view), and optionally trigger a browser Web Push.

| Method | Direction | Request `params` | Response `result` |
| --- | --- | --- | --- |
| `ui.notify` | Plugin → Gateway | `{ operationId, id?, group?: { id?, title?: LocalizedText }, title: LocalizedText, body?: LocalizedText, push?, tag?, topic?, openView?: { view, title?: LocalizedText, key?, topic?, params?, mode?: "tab" \| "fullscreen" }, at? }` | `{ ok: true, id, pushed: boolean }` |

- **Idempotency & persistence**: `operationId` is required (strict schema; `id` defaults to `operationId` when omitted; `at` defaults to gateway wall-clock ms). Notifications are persisted in `<configDir>/plugin-notifications.json` (capped at 50 per plugin and 200 total). Repeated calls with the same `operationId` replay from the side-effect operation ledger without executing again; repeated calls with the same `(pluginId, id)` under a new `operationId` return `{ ok: true, id, pushed: false }` without resending a Web Push. Persisted notifications remain visible in the WebUI panel after plugin or gateway restarts.
- **Web Push & main-topic deduplication**: `push` defaults to `true`. When `topic` is supplied and resolves to a WebUI topic, the gateway cancels any pending stage-notification timer for that topic, suppresses non-answer stage pushes on that topic for 60 seconds (cleared on the next human message), and defaults the Web Push `tag` to the resolved topic ID so a completion push and a main-topic report do not stack duplicate browser notifications.
- **Target view validation (`openView`)**: When `openView` is provided, `openView.view` must match a view declared in the plugin's `contributes.views`. Clicking either the browser push notification or the WebUI Notifications panel item opens that plugin view directly.
- **HTTP route & SSE**: `GET /api/gateway-plugins/notifications` returns persisted notifications with resolved WebUI topic IDs; updates broadcast `gateway-plugin-notifications-changed` over WebUI SSE.
- **Shared payload fixture**: [`protocol/gateway-plugins/v1/payloads/ui-notifications.json`](../protocol/gateway-plugins/v1/payloads/ui-notifications.json), verified by the gateway, Go SDK (`sdk/go/notifications.go`), and TypeScript SDK (`sdk/typescript/src/notifications.ts`).
