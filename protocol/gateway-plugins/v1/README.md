# Gateway Plugin Protocol v1 — Shared Fixtures

Language-independent conformance fixtures for the Fleetherd Gateway Plugin v1 wire protocol
(specified in [`docs/gateway-plugin-protocol.md`](../../../docs/gateway-plugin-protocol.md) and
[`docs/zh-CN/gateway-plugin-protocol.md`](../../../docs/zh-CN/gateway-plugin-protocol.md)).

Both the gateway (TypeScript) and plugin SDKs (Go, TypeScript, or any other language) run these
fixtures directly without reading each other's source code.

## Files

- `constants.json`: Machine-readable source of truth for `apiVersion`, framing limits, request ID
  bounds, timeouts, regex patterns, built-in `protocol.*` method names, and error codes with
  retryability. Every implementation's test suite should assert that its code constants match this
  file exactly.
- `cases/*.json`: Ordered conformance test cases. Each file describes one scenario with explicit
  direction, inputs, and expected outputs.
- `payloads/*.json`: Shared wire-payload fixtures for higher-level capability methods
  (`services-list.json`, `services-call.json`, `services-events.json`), keeping field names,
  optionality, and JSON shapes aligned across the gateway and every SDK.

## Fixture Schema (`cases/*.json`)

Every case file is a JSON object with:

| Field | Type | Meaning |
| --- | --- | --- |
| `id` | `string` | Stable case identifier (matches the filename without `.json`). |
| `description` | `string` | One-line summary of what the case verifies. |
| `role` | `"gateway" \| "plugin"` | Which endpoint is under test (SUT). |
| `initialized` | `boolean` | Whether the SUT starts after a completed handshake (`true`) or pre-handshake (`false`). |
| `expectedPluginId` | `string` | For `role: "gateway"`, the manifest/config plugin ID expected on this connection; for `role: "plugin"`, the plugin's own ID. |
| `pluginVersion` | `string` (optional) | For `role: "plugin"`, the plugin version string returned in `protocol.initialize` results (e.g. `"0.1.0"`). |
| `availableCapabilities` | `string[]` (optional) | Capabilities offered by the gateway during handshake. |
| `pluginCapabilities` | `{ required: string[], optional: string[] }` (optional) | For `role: "plugin"`, capabilities declared by the plugin in `protocol.initialize` results. |
| `steps` | `Step[]` | Ordered inputs and local actions applied to the SUT. |
| `expect` | `Expectation` | Required observable results after all steps complete. |

### Step Kinds

Every wire step carries `direction`: `"gateway->plugin"` or `"plugin->gateway"`.

1. **`receive_line`**
   ```json
   { "action": "receive_line", "direction": "gateway->plugin", "raw": "{\"jsonrpc\":\"2.0\",...}" }
   ```
   Feeds `raw + "\n"` (UTF-8) into the SUT's input stream. `raw` may end with `\r` to test CRLF
   tolerance.

2. **`receive_chunk`**
   ```json
   { "action": "receive_chunk", "direction": "plugin->gateway", "raw": "{\"jsonrpc\":\"2.0\",\"id\":1" }
   ```
   Feeds `raw` (UTF-8) **without** appending `\n`, used to test partial frames and EOF mid-frame.

3. **`receive_generated_frame`**
   ```json
   {
     "action": "receive_generated_frame",
     "direction": "plugin->gateway",
     "generator": {
       "type": "repeat_payload",
       "id": 1,
       "method": "protocol.ping",
       "targetBytes": 1048577
     }
   }
   ```
   Generates a single-line JSON-RPC request frame of exact UTF-8 byte length `targetBytes`
   (excluding the trailing `\n`) without committing multi-megabyte fixture files to git.
   Construction rule for `repeat_payload`:
   - Start with `{"jsonrpc":"2.0","id":<id>,"method":"<method>","params":{"payload":""}}`.
   - Let `baseBytes` be its UTF-8 byte length.
   - Insert `max(0, targetBytes - baseBytes)` ASCII `"a"` characters inside the `"payload"` string.
   - Feed the resulting line followed by `"\n"` into the SUT's input stream.

4. **`send_request`**
   ```json
   { "action": "send_request", "direction": "gateway->plugin", "id": 1, "method": "protocol.ping", "params": { "payload": "hi" }, "timeoutMs": 30000 }
   ```
   Instructs the SUT to send a JSON-RPC request with the given `id`, `method`, and optional
   `params` and `timeoutMs` (defaults to `timeoutsMs.defaultRequest`, or `timeoutsMs.handshake` for
   `protocol.initialize`, or `timeoutsMs.shutdown` for `protocol.shutdown`).

5. **`send_cancel`**
   ```json
   { "action": "send_cancel", "direction": "gateway->plugin", "id": 1, "reason": "caller_cancelled" }
   ```
   Instructs the SUT to cancel its own in-flight outgoing request `id`: emits `protocol.cancel`,
   removes `id` from the pending table, and settles the request locally as `rejected` with
   `errorCode: -32800` (`REQUEST_CANCELLED`) immediately without waiting for a peer reply
   (connection stays open).

6. **`complete_handler`**
   ```json
   { "action": "complete_handler", "id": 2, "result": { "ok": true, "echo": "second" } }
   ```
   Resolves an incoming deferred request handler identified by incoming request `id`.
   In test runners, a `protocol.ping` request whose `params` contains `"defer": true` should stay
   in flight until either `complete_handler` is triggered for its `id` or `protocol.cancel` cancels
   it.

7. **`advance_clock`**
   ```json
   { "action": "advance_clock", "ms": 30000 }
   ```
   Advances the runner's fake clock by `ms` milliseconds, firing any due request, handshake, or
   shutdown timers.

8. **`eof`**
   ```json
   { "action": "eof", "direction": "plugin->gateway" }
   ```
   Closes the peer's output stream (EOF) into the SUT.

### Expectations (`expect`)

| Field | Type | Meaning |
| --- | --- | --- |
| `connection` | `"open" \| "closed"` | Expected transport state after all steps finish. |
| `sentFrames` | `object[]` | Expected JSON-RPC messages emitted by the SUT, in exact order. Every field present in an expected object must match the emitted message; for error responses, if `error.message` is omitted in the expectation, only `error.code` (and `error.data` if specified) is checked. |
| `outcomes` | `Outcome[]` (optional) | Expected local settlement of outgoing requests sent by the SUT: `{ "id": ..., "status": "resolved", "result": ... }` or `{ "id": ..., "status": "rejected", "errorCode": ... }`. |
| `handshakeErrorCode` | `number` (optional) | Expected protocol error code recorded when a handshake fails on the gateway. |
| `grantedCapabilities` | `string[]` (optional) | Expected sorted capability list granted upon successful handshake (computed by the gateway, or received in `protocol.initialized` by the plugin). |

### Running Fixtures on Both Sides

Framing, request correlation, cancellation, timeout, and error-handling rules are symmetric between
the gateway and plugins. A test runner for either side can reuse any symmetric fixture from the
opposite `role` by swapping `role` (`"gateway"` ↔ `"plugin"`) and flipping every step's `direction`
(`"gateway->plugin"` ↔ `"plugin->gateway"`):

- **Symmetric (both sides)**: `01`–`11`, `14`–`18`, `24`–`33`.
- **Role-specific (do not swap)**:
  - Gateway-only handshake: `12`, `13`, `19`, `20`.
  - Plugin-only shutdown and handshake: `21`, `22`, `23`.

## Shared Payload Fixtures (`payloads/*.json`)

`cases/*.json` tests transport framing, RPC correlation, and handshake state transitions.
`payloads/*.json` complements it by pinning the exact JSON request, response, and event payload
shapes for higher-level gateway capabilities (`services-list.json`, `services-call.json`,
`services-events.json`).

- **Who reads them:**
  - Gateway tests: `src/daemon/plugins/services.test.ts`, `src/daemon/plugins/service-calls.test.ts`,
    `src/daemon/plugins/service-events.test.ts`.
  - Go SDK tests: `sdk/go/services_test.go`, `sdk/go/service_events_test.go`.
  - TypeScript SDK tests: `sdk/typescript/test/services.test.ts`,
    `sdk/typescript/test/service-events.test.ts`.
- **How to add a fixture:**
  1. Add `protocol/gateway-plugins/v1/payloads/<capability-topic>.json` containing canonical
     request/response/event samples matching `docs/gateway-plugin-protocol.md` (and its Chinese
     translation).
  2. Link the new file from the corresponding section in both protocol docs.
  3. Add parse and round-trip assertions against the file in the gateway test suite, `sdk/go`, and
     `sdk/typescript` so any schema drift fails all three suites together.
