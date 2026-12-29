# Fleetherd Gateway Plugin Go SDK

Zero-dependency Go SDK for the Fleetherd Gateway Plugin v1 wire protocol (`apiVersion: 1`, NDJSON over `stdin`/`stdout`). Requires Go 1.22 or later and compiles cleanly with `CGO_ENABLED=0` for `linux/amd64` and `linux/arm64`.

> **Status:** The gateway launches enabled local plugins listed under `plugins:` in `config.yaml` over the [v1 wire protocol](../../docs/gateway-plugin-protocol.md). This SDK implements the plugin side (including `DataDir`, `ListServices`, `CallService`/`HandleServiceAction`, and inter-plugin event publish/authorize/snapshot/revoke/subscribe) and is verified against [`protocol/gateway-plugins/v1/`](../../protocol/gateway-plugins/v1/README.md). See [`examples/gateway-go/`](../../examples/gateway-go/README.md) and `examples/gateway-collab-go/`.

## Importing the SDK

This module is not published as a versioned Go module yet. Reference it from your plugin's `go.mod` using a local `replace` directive:

```go
module your-plugin

go 1.22

require github.com/noir017/fleetherd/sdk/go v0.0.0

replace github.com/noir017/fleetherd/sdk/go => ../../sdk/go
```

## Building and Testing

From `sdk/go`:

```bash
CGO_ENABLED=0 go vet ./...
CGO_ENABLED=0 go test -count=1 ./...
CGO_ENABLED=1 go test -race -count=1 ./...

# Cross-compile check (linux/amd64 and linux/arm64)
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build ./...
CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build ./...
```

## Writing and Registering Handlers

Register handlers via `Options.Handlers` or `Plugin.Handle(method, fn)` before calling `Run`.

- Method names must match `^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$` (at least two dot-separated lowercase segments, e.g. `echo.upper`).
- The `protocol.*` namespace is reserved for the wire protocol and cannot be registered. `protocol.ping` is handled automatically by the SDK.
- Returning a `*gatewayplugin.RPCError` sends its code, message, and optional data verbatim. Returning any other error logs the detail to `Logger` (`os.Stderr` by default) and sends `-32603` (`Internal error`).

```go
os.Exit(gatewayplugin.RunStdio(gatewayplugin.Options{
	PluginID:      "my-plugin",
	PluginVersion: "0.1.0",
	Handlers: map[string]gatewayplugin.Handler{
		"echo.upper": func(ctx context.Context, params json.RawMessage) (any, error) {
			var in struct {
				Text string `json:"text"`
			}
			if err := json.Unmarshal(params, &in); err != nil {
				return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid params", nil)
			}
			return map[string]any{"text": strings.ToUpper(in.Text)}, nil
		},
	},
}))
```

## Handling Cancellation

Each handler receives a `ctx context.Context` that is cancelled when the gateway sends `protocol.cancel` for that request or when the connection closes. Check `ctx.Done()` in long-running work and return promptly:

```go
"work.slow": func(ctx context.Context, params json.RawMessage) (any, error) {
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case res := <-doWork():
		return res, nil
	}
}
```

When `protocol.cancel` arrives while a handler is still running, the SDK replies `-32800` (`Request cancelled`) immediately and suppresses any late return value from the handler.

## Calling the Gateway

Plugins must wait until the `protocol.initialize` / `protocol.initialized` handshake finishes before calling `Plugin.Call`. Use `Options.OnInitialized` to run code once the handshake completes (it runs once per connection in its own goroutine without blocking the read loop; panics are recovered and logged):

```go
OnInitialized: func(ctx context.Context, p *gatewayplugin.Plugin) {
	raw, err := p.Call(ctx, gatewayplugin.MethodPing, map[string]any{"payload": "hello"})
	if err != nil {
		fmt.Fprintf(os.Stderr, "[my-plugin] ping failed: %v\n", err)
		return
	}
	fmt.Fprintf(os.Stderr, "[my-plugin] ping result: %s\n", string(raw))
},
```

Inside a handler or `OnShutdown`, call `gatewayplugin.PluginFromContext(ctx)` to obtain `*Plugin` and invoke `p.Call(...)`. Pass `gatewayplugin.CallOptions{Timeout: ...}` to override `DefaultRequestTimeout` (30s).

## Shutdown Hook (`OnShutdown`)

`Options.OnShutdown` (`func(ctx context.Context) error`) is optional and runs **at most once** per process, regardless of how the connection ends (including `protocol.shutdown`, `protocol.exit`, EOF, frame errors, broken pipes, or disconnects before handshake).

- On `protocol.shutdown`, the SDK runs `OnShutdown` in the background without blocking the read loop so `OnShutdown` can call `p.Call(...)` (for example, to flush state) while incoming `protocol.ping` or `protocol.exit` frames continue to be processed. The `{}` acknowledgement is sent only after `OnShutdown` returns `nil`.
- **Concurrent handlers:** Other request handlers may still be running while `OnShutdown` executes during `protocol.shutdown`. Coordinate access to shared state accordingly.
- **Error / panic / `runtime.Goexit`:** Logged to `Logger`; `protocol.shutdown` replies with `-32603` and is not marked acknowledged. The process does not crash.
- **Time budget:** Once the connection ends (`protocol.exit`, EOF, or fatal error), the SDK waits at most `DefaultShutdownGraceTimeout` (`1.5s`) for `OnShutdown` (and, on `protocol.exit`, already-started built-in `protocol.ping` / `protocol.shutdown` replies) before cancelling `OnShutdown`'s context and exiting. This leaves margin under the gateway's `2s` `ExitGraceTimeout` before `SIGTERM`.

## Exit Codes (`RunStdio` and `ExitCode`)

Use `gatewayplugin.RunStdio(opts)` in `main()` and pass its return value to `os.Exit(...)`. `RunStdio` attaches `os.Stdin`/`os.Stdout`/`os.Stderr` (when unset) and handles `SIGPIPE` via `signal.Notify` (without affecting child processes).

`ExitCode(res RunResult)` returns:

- **`0`**: `protocol.exit` was received, or `stdin` reached EOF cleanly on a frame boundary **after** `protocol.shutdown` was acknowledged (`{}` written).
- **`1`**: All other outcomes — EOF without acknowledged shutdown, incomplete frame, oversized frame, malformed JSON / invalid UTF-8, read error, broken `stdout`, unsupported `apiVersion` (after replying `-32006`), or invalid `Options`.

`OnShutdown` errors or timeouts are logged and do not change the exit code directly (though an `OnShutdown` failure prevents `protocol.shutdown` from being acknowledged).

## Logging Rule (`stderr` Only)

**Never write logs to `stdout`.** `fmt.Println` and `log.SetOutput(os.Stdout)` corrupt the NDJSON wire stream and cause fatal protocol errors. Always write diagnostics to `os.Stderr` (or the `Options.Logger` writer).
