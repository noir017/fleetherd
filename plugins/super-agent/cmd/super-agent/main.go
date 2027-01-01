package main

import (
	"context"
	"os"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/super-agent/internal/app"
)

func main() {
	a := app.New(os.Stderr)
	os.Exit(sdk.RunStdio(sdk.Options{
		PluginID:      app.PluginID,
		PluginVersion: app.PluginVersion,
		Handlers:      a.Handlers(),
		Capabilities: sdk.Capabilities{
			Required: app.RequiredCapabilities,
			Optional: app.OptionalCapabilities,
		},
		OnInitialized: func(ctx context.Context, plugin *sdk.Plugin) {
			a.Start(context.WithoutCancel(ctx), plugin)
		},
		OnShutdown: func(context.Context) error {
			a.Stop()
			return nil
		},
	}))
}
