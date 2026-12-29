# Fleetherd Gateway Plugin SDK (TypeScript)

TypeScript SDK for out-of-process plugins speaking the Fleetherd Gateway Plugin v1 wire protocol
([`docs/gateway-plugin-protocol.md`](../../docs/gateway-plugin-protocol.md)).

> **Status:** The gateway launches enabled local plugins listed under `plugins:` in `config.yaml`.
> This package is not published to npm; consume it locally from this repository (for example via a
> `file:` dependency as shown in [`examples/gateway-typescript/`](../../examples/gateway-typescript/README.md)
> and `examples/gateway-collab-typescript/`). It covers handshake/`dataDir`, `listServices`,
> `callService`/`handleServiceAction`, and inter-plugin service event publish/authorize/snapshot/revoke/subscribe.

## Requirements

- Node.js `>= 22`
- Zero third-party runtime dependencies (uses Node built-ins only)

## Build and Test

```bash
cd sdk/typescript
npm ci
npm run build
npm run typecheck
npm test
```

If you modify and rebuild this SDK, refresh any consumer using a local `file:` dependency with
`npm ci` (not `npm install`, which may treat the cached copy as up to date).

## Quick Start (`runStdioPlugin`)

Use `runStdioPlugin` as the main entrypoint for a plugin process. It connects to `process.stdin` and
`process.stdout`, redirects `console.*` and `process.stdout.write` to `stderr`, flushes pending
output before exiting, and terminates the process with the protocol exit code.

```ts
import { ProtocolError, ERROR_CODES, runStdioPlugin } from 'fleetherd-gateway-plugin-sdk';

void runStdioPlugin({
  id: 'my-plugin',
  version: '0.1.0',
  handlers: {
    'demo.echo': async (params, { signal, request }) => {
      if (signal.aborted) {
        throw new ProtocolError(ERROR_CODES.REQUEST_CANCELLED, 'Request cancelled');
      }
      const text = typeof params.text === 'string' ? params.text : '';
      const ping = await request('protocol.ping', { payload: text });
      return { text, ping };
    },
  },
  onShutdown: async ({ signal, request }) => {
    // Flush state or send final requests before acknowledging protocol.shutdown.
    console.error('[my-plugin] shutting down, aborted =', signal.aborted);
    try {
      await request('protocol.ping', { payload: 'bye' });
    } catch {
      // Ignore CONNECTION_CLOSED (-32004) if the gateway already disconnected.
    }
  },
});
```

## Registering Request Handlers

Pass handlers in `handlers: { ... }` or call `plugin.handle(method, handler)` when using `Plugin`
directly (for example in unit tests with `PassThrough` streams):

- **Method naming**: must be lowercase dot-separated with **at least two segments**
  (`^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$`, e.g. `demo.echo` or `notes.items.list`).
- **Reserved namespace**: methods starting with `protocol.` are reserved for the wire protocol and
  cannot be registered as custom handlers. `protocol.ping`, `protocol.initialize`,
  `protocol.shutdown`, and `protocol.exit` are handled by the SDK.
- **Errors**: throw `ProtocolError(code, message, data?)` to return a specific JSON-RPC error; any
  other thrown value is logged to `stderr` and returned as `-32603` (`INTERNAL_ERROR`).

## Handling Cancellation

Each handler receives `context.signal` (`AbortSignal`), which aborts when the gateway sends
`protocol.cancel` for that request or when the connection closes:

```ts
handlers: {
  'demo.slow': async (_params, { signal }) => {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, 5_000);
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          reject(signal.reason);
        },
        { once: true }
      );
    });
    return { done: true };
  },
}
```

When `protocol.cancel` arrives, the SDK immediately replies `-32800` (`REQUEST_CANCELLED`) and
aborts `signal`; any later return value or error from the handler is suppressed.

## Sending Requests to the Gateway

Call `request(method, params?, options?)` from `onInitialized`'s context, a handler's
`RequestContext`, `onShutdown`'s `ShutdownContext`, or directly on a `Plugin` instance:

```ts
const reply = await request('protocol.ping', { payload: 'hello' }, { timeoutMs: 5_000 });
```

- **Always handle rejections** whenever you attach `.then(...)` or `await` a `request(...)` call.
  If the gateway closes the connection while a request is in flight, the promise rejects with
  `ProtocolError(-32004, ...)` (`CONNECTION_CLOSED`). An unhandled `.then(...)` chain will cause
  Node.js to abort with exit code `1` before async shutdown hooks finish. (A bare fire-and-forget
  `request(...)` with no `.then(...)` attached is already guarded by the SDK.)

## Shutdown Hook (`onShutdown`) and Timeouts

The optional `onShutdown(context)` hook runs **at most once per process**, regardless of how the
connection ends (including `protocol.shutdown`, `protocol.exit`, unexpected EOF, framing errors, or
disconnect before handshake):

- On `protocol.shutdown`, the SDK runs `onShutdown` to completion **before** sending the `{}`
  acknowledgment. Incoming `protocol.ping` requests and responses to outgoing `context.request(...)`
  calls continue to be processed while `onShutdown` is running.
- If `onShutdown` throws or rejects, the error is logged to `stderr`, the `protocol.shutdown` request
  receives `-32603` (`INTERNAL_ERROR`) without acknowledging shutdown, and the process stays alive.
- Once `protocol.exit` arrives or the connection terminates (whichever happens first), a single
  shared exit budget starts so the process exits within **2 seconds** (before the gateway's `SIGTERM`
  at `TIMEOUTS_MS.exitGrace = 2_000` ms):
  - `onShutdown` gets up to **1.5 seconds**; if it has not finished, `context.signal` is aborted and
    exit continues.
  - Remaining time in the 2-second budget is used to flush buffered `stdout` and `stderr` writes.

## Exit Codes

`exitCodeForResult(result)` computes the process exit code solely from how the connection ended:

| Exit code | Condition |
| --- | --- |
| `0` | Received `protocol.exit`, **or** `stdin` closed cleanly on a frame boundary (`eof`) after `protocol.shutdown` was acknowledged with `{}`. |
| `1` | Everything else: unacknowledged `eof`, half-frame `eof`, oversized frame, malformed JSON / invalid UTF-8, read/write error, write buffer overflow, unsupported `apiVersion`, or invalid startup options. |

`onShutdown` errors or timeouts are logged to `stderr` and do **not** change the exit code.

## Logging and `stdout` Safety

- **Diagnostic logs must go to `stderr`.** `stdout` is strictly reserved for NDJSON protocol frames.
- Once `runStdioPlugin` starts, it captures the real `process.stdout` for protocol frames and
  redirects `console.*` (including destructured `const { log } = console`) and
  `process.stdout.write` to `stderr`.
- **Do not write to `stdout` before calling `runStdioPlugin`**: any output printed during module
  evaluation or before `runStdioPlugin` runs goes to the real `stdout` and will corrupt the wire
  stream.
- Importing the SDK or instantiating `new Plugin(...)` alone does **not** modify global `console` or
  `process.stdout`.

## Blocking and Infinite Loops

Node.js runs plugin handlers and `onShutdown` on a single JavaScript event loop. A synchronous
infinite loop or long CPU-bound block inside a handler or `onShutdown` stalls frame processing,
cancellation, and the 1.5-second shutdown timer alike; in that state the process can only be
terminated externally by the gateway (`SIGTERM` / `SIGKILL`).
