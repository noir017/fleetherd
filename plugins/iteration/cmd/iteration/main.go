package main

import (
	"context"
	"os"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/app"
)

const version = "0.2.0"

func main() {
	a := app.New(os.Stderr)
	handlers, err := a.Handlers()
	if err != nil {
		os.Stderr.WriteString("[iteration] " + err.Error() + "\n")
		os.Exit(1)
	}
	os.Exit(sdk.RunStdio(sdk.Options{
		PluginID: "iteration", PluginVersion: version, Handlers: handlers,
		Capabilities: sdk.Capabilities{Optional: []string{
			"agents.health", "events.subscribe", "grants.scope", "operations.query", "services.provide", "sessions.actions",
			"topics.manage", "ui.entries", "ui.views", "workspace.exec", "workspace.files",
		}},
		OnInitialized: func(ctx context.Context, p *sdk.Plugin) { a.Start(context.WithoutCancel(ctx), p) },
		OnShutdown: func(context.Context) error {
			a.Stop()
			return nil
		},
	}))
}
