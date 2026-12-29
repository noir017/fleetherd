# Echo TypeScript Gateway Plugin Example

Minimal runnable TypeScript example for the Fleetherd Gateway Plugin v1 wire protocol, built on
[`sdk/typescript/`](../../sdk/typescript/README.md).

> **Status:** Build this example and run it either directly under `fleetherd` (by listing its
> directory under `plugins:` in `config.yaml` with `enabled: true`) or standalone over stdio pipes
> and its test suite.

## What It Does

- Declares `fleetherd-gateway-plugin.json` (`id: "echo-typescript"`, `version: "0.1.0"`,
  `runtime: "node"`, `path: "dist/index.js"`).
- Lets the SDK handle `protocol.initialize`, `protocol.initialized`, incoming `protocol.ping`,
  `protocol.shutdown`, and `protocol.exit`.
- After handshake completes, sends one `protocol.ping` request back to the gateway and logs the
  reply (or error) to `stderr`.
- Registers an `onShutdown` hook that writes a line to `stderr`.

## Build and Test

Always build the SDK **before** installing dependencies for this example. The `.npmrc` file sets
`install-links=true` so npm copies real files into `node_modules/` instead of symlinking outside the
directory.

```bash
# 1. Build the SDK first
cd sdk/typescript
npm ci
npm run build

# 2. Install, build, typecheck, and test the example
cd ../../examples/gateway-typescript
npm ci
npm run build
npm run typecheck
npm test
```

When you change and rebuild `sdk/typescript`, re-run `npm ci` (not `npm install`) in
`examples/gateway-typescript` so npm refreshes the copied SDK files.

## Running Standalone Outside the Repository

Because `install-links=true` installs real files into `node_modules/`, you can copy the built
`examples/gateway-typescript/` directory anywhere outside this repository and run it with Node.js
`>= 22`:

```bash
node dist/index.js
```

Feed NDJSON frames on `stdin` (`protocol.initialize`, `protocol.initialized`, `protocol.ping`,
`protocol.shutdown`, `protocol.exit`) and read responses from `stdout`. Diagnostic logs appear on
`stderr`.

## Adding a Custom Method

Add a handler under `handlers` in `src/index.ts`. Method names must have at least two lowercase
dot-separated segments and cannot start with `protocol.`:

```ts
import { METHODS, runStdioPlugin } from 'fleetherd-gateway-plugin-sdk';

void runStdioPlugin({
  id: 'echo-typescript',
  version: '0.1.0',
  handlers: {
    'echo.reverse': (params) => {
      const text = typeof params.text === 'string' ? params.text : '';
      return { reversed: [...text].reverse().join('') };
    },
  },
  onInitialized: async (_info, { request }) => {
    try {
      const reply = await request(METHODS.ping, { payload: 'hello-from-echo-typescript' });
      console.error('[echo-typescript] gateway ping reply:', JSON.stringify(reply));
    } catch (err) {
      console.error('[echo-typescript] gateway ping failed:', err);
    }
  },
  onShutdown: () => {
    console.error('[echo-typescript] shutting down');
  },
});
```

Rebuild with `npm run build`, then send a `{"jsonrpc":"2.0","id":2,"method":"echo.reverse","params":{"text":"abc"}}`
frame after handshake to receive `{"jsonrpc":"2.0","id":2,"result":{"reversed":"cba"}}`.

## Exit Codes, Logging, and Caveats

- **Exit codes**: `0` on `protocol.exit` or clean frame-boundary `stdin` EOF after acknowledged
  `protocol.shutdown`; `1` on unacknowledged EOF, framing/protocol errors, unsupported `apiVersion`,
  or invalid options.
- **Logging**: keep all diagnostic output on `stderr` and never print to `stdout` before
  `runStdioPlugin` starts.
- **Blocking code**: synchronous infinite loops in a handler or `onShutdown` block the event loop
  and require gateway `SIGTERM`/`SIGKILL` to stop.

See [`sdk/typescript/README.md`](../../sdk/typescript/README.md) for full SDK documentation.
