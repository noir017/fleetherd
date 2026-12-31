package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"strings"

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
			p.HandleSessionAction("echo.say", func(_ context.Context, raw json.RawMessage, session gatewayplugin.SessionActionContext) (any, error) {
				var req struct {
					Message string `json:"message"`
					Upper   bool   `json:"upper"`
					Repeat  int    `json:"repeat"`
				}
				if len(raw) > 0 {
					_ = json.Unmarshal(raw, &req)
				}
				text := req.Message
				if req.Upper {
					text = strings.ToUpper(text)
				}
				n := req.Repeat
				if n < 1 {
					n = 1
				}
				if n > 10 {
					n = 10
				}
				parts := make([]string, n)
				for i := range parts {
					parts[i] = text
				}
				return map[string]any{
					"echoed":       strings.Join(parts, " "),
					"agent":        session.Agent,
					"conversation": session.Conversation,
				}, nil
			})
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
