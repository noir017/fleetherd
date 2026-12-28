package main

import (
	"context"
	"fmt"
	"os"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"
)

const (
	pluginID      = "echo-go"
	pluginVersion = "0.1.0"
)

func main() {
	os.Exit(gatewayplugin.RunStdio(gatewayplugin.Options{
		PluginID:      pluginID,
		PluginVersion: pluginVersion,
		OnInitialized: func(ctx context.Context, p *gatewayplugin.Plugin) {
			res, err := p.Call(ctx, gatewayplugin.MethodPing, map[string]any{
				"payload": "hello-from-echo-go",
			})
			if err != nil {
				_, _ = fmt.Fprintf(os.Stderr, "[echo-go] gateway ping failed: %v\n", err)
				return
			}
			_, _ = fmt.Fprintf(os.Stderr, "[echo-go] gateway ping result: %s\n", string(res))
		},
		OnShutdown: func(ctx context.Context) error {
			_, _ = fmt.Fprintln(os.Stderr, "[echo-go] shutting down")
			return nil
		},
	}))
}
