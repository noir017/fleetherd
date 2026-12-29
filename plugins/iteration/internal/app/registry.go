package app

import (
	"context"
	"encoding/json"
	"fmt"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/version"
)

// Registry collects RPC handlers registered by each feature module.
// Later packages (C2-C9) register their handlers by appending one line in registerModules.
type Registry struct {
	handlers map[string]gatewayplugin.Handler
}

func NewRegistry() *Registry {
	return &Registry{
		handlers: make(map[string]gatewayplugin.Handler),
	}
}

func (r *Registry) Register(method string, h gatewayplugin.Handler) {
	if _, dup := r.handlers[method]; dup {
		panic(fmt.Sprintf("iteration plugin: duplicate handler registration for %q", method))
	}
	r.handlers[method] = h
}

func (r *Registry) Handlers() map[string]gatewayplugin.Handler {
	out := make(map[string]gatewayplugin.Handler, len(r.handlers))
	for k, v := range r.handlers {
		out[k] = v
	}
	return out
}

// registerModules is the single append-only module registration list.
// C2-C9 each add one line here without reordering existing entries.
func registerModules(r *Registry, a *App) {
	r.Register("iteration.info", a.handleInfo)
	registerC2Modules(r, a)
	registerC3aModules(r, a)
	registerC8bModules(r, a)
	registerC9bModules(r, a)
	registerC3bModules(r, a)
}

func (a *App) handleInfo(ctx context.Context, _ json.RawMessage) (any, error) {
	st, err := a.Store()
	if err != nil {
		return map[string]any{
			"pluginId":     version.PluginID,
			"version":      version.PluginVersion,
			"storageReady": false,
		}, nil
	}
	schemaVer, err := st.SchemaVersion(ctx)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, "failed to read schema version", nil)
	}
	return map[string]any{
		"pluginId":      version.PluginID,
		"version":       version.PluginVersion,
		"storageReady":  true,
		"schemaVersion": schemaVer,
	}, nil
}
