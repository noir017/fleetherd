# Echo Go Gateway Plugin Example

Minimal runnable example of an out-of-process Fleetherd gateway plugin written with the [Go SDK](../../sdk/go/README.md).

> **Status:** Build this example and run it either directly under `fleetherd` (by listing its directory under `plugins:` in `config.yaml` with `enabled: true`) or standalone over `stdin`/`stdout` pipes as shown below.

## What It Does

- Declares manifest `fleetherd-gateway-plugin.json` (`id: "echo-go"`, `version: "0.1.0"`, `entry.runtime: "exec"`, `entry.path: "bin/echo-go"`).
- Uses a local `replace` in `go.mod` pointing to `../../sdk/go` (no published module or `go get` needed).
- Echoes gateway `protocol.ping` requests automatically via the SDK.
- Sends one `protocol.ping` to the gateway from `OnInitialized` and logs the response to `stderr`.
- Logs one line to `stderr` in `OnShutdown`.

## Build and Test

From `examples/gateway-go`:

```bash
# Build the plugin binary (bin/ is gitignored)
CGO_ENABLED=0 go build -o bin/echo-go .

# Run static checks and end-to-end pipe test
CGO_ENABLED=0 go vet ./...
CGO_ENABLED=0 go test -v -count=1 ./...
CGO_ENABLED=1 go test -race -count=1 ./...
```

You can also drive the compiled binary manually over `stdin`/`stdout`:

```bash
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"protocol.initialize","params":{"apiVersion":1,"pluginId":"echo-go","gatewayVersion":"4.2.0","capabilities":{"available":[]},"config":{}}}' \
  '{"jsonrpc":"2.0","method":"protocol.initialized","params":{"grantedCapabilities":[]}}' \
  '{"jsonrpc":"2.0","id":2,"method":"protocol.ping","params":{"payload":"hi"}}' \
  '{"jsonrpc":"2.0","id":3,"method":"protocol.shutdown","params":{"reason":"manual"}}' \
  '{"jsonrpc":"2.0","method":"protocol.exit","params":{}}' \
  | ./bin/echo-go
```

Every line on `stdout` is a JSON-RPC 2.0 NDJSON frame; all diagnostic logs go to `stderr`.

## Adding Your Own Method

1. Add a handler to `Options.Handlers` in `main.go` (method names must have at least two dot-separated lowercase segments and cannot start with `protocol.`):

   ```go
   Handlers: map[string]gatewayplugin.Handler{
   	"echo.upper": func(ctx context.Context, params json.RawMessage) (any, error) {
   		var req struct {
   			Text string `json:"text"`
   		}
   		if err := json.Unmarshal(params, &req); err != nil {
   			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid params", nil)
   		}
   		return map[string]any{"text": strings.ToUpper(req.Text)}, nil
   	},
   },
   ```

2. Rebuild (`CGO_ENABLED=0 go build -o bin/echo-go .`) and send a request after `protocol.initialized`:

   ```json
   {"jsonrpc":"2.0","id":10,"method":"echo.upper","params":{"text":"hello"}}
   ```

   The plugin replies on `stdout`:

   ```json
   {"jsonrpc":"2.0","id":10,"result":{"text":"HELLO"}}
   ```

## Exit Codes and Logging

- Exit code `0`: received `protocol.exit`, or `stdin` closed cleanly on a frame boundary after `protocol.shutdown` was acknowledged.
- Exit code `1`: any other disconnect, protocol error, broken `stdout`, or invalid `Options`.
- Always write logs to `os.Stderr` — never call `fmt.Println` (which writes to `stdout` and corrupts the protocol stream).
