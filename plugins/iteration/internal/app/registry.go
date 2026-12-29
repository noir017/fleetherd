package app

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/execution"
	"github.com/noir017/fleetherd/plugins/iteration/internal/sources"
	"github.com/noir017/fleetherd/plugins/iteration/internal/verification"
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
	r.Register(gatewayplugin.MethodSessionsCall, a.handleSessionsCall)
	r.Register(gatewayplugin.MethodEventsDeliver, a.handleEventsDeliver)
	registerC2Modules(r, a)
	registerC3aModules(r, a)
	registerC8bModules(r, a)
	registerC9bModules(r, a)
	registerC3bModules(r, a)
	registerC6aModules(r, a)
	registerC3cModules(r, a)
	registerC5aModules(r, a)
	registerC4aModules(r, a)
}

func (a *App) handleSessionsCall(ctx context.Context, raw json.RawMessage) (any, error) {
	req, err := gatewayplugin.ParseSessionCallRequest(raw)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	}
	switch req.Action {
	case execution.SubmitResultActionID:
		return a.handleC3bSessionCall(ctx, req)
	case sources.SessionActionTasksSubmit:
		return a.handleC6aSessionCall(ctx, req)
	case verification.SubmitVerificationActionID:
		return a.handleC4aSessionCall(ctx, req)
	default:
		return nil, gatewayplugin.NewRPCError(
			gatewayplugin.ErrCodeMethodNotFound,
			fmt.Sprintf("session action not found: %s", req.Action),
			nil,
		)
	}
}

func (a *App) handleEventsDeliver(ctx context.Context, raw json.RawMessage) (any, error) {
	req, err := gatewayplugin.ParseEventsDeliverRequest(raw)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	}
	processed := 0
	var execMgr *execution.Manager
	var verifyMgr *verification.Manager
	var schedMgr *sources.ScheduleManager
	for _, ev := range req.Events {
		switch ev.Source {
		case gatewayplugin.EventSourceGatewayTopics:
			if execMgr == nil {
				execMgr, err = a.ExecutionManager()
				if err != nil {
					return nil, err
				}
			}
			if err := execMgr.HandleTopicEvent(ctx, ev); err != nil {
				_, _ = fmt.Fprintf(a.logger, "[iteration] handle topic event %s (%s) failed: %v\n", ev.ID, ev.Type, err)
			} else {
				processed++
			}
			if verifyMgr == nil {
				verifyMgr, err = a.VerificationManager()
				if err != nil {
					return nil, err
				}
			}
			if err := verifyMgr.HandleTopicEvent(ctx, ev); err != nil {
				_, _ = fmt.Fprintf(a.logger, "[iteration] handle verification topic event %s (%s) failed: %v\n", ev.ID, ev.Type, err)
			}
		case gatewayplugin.TriggersEventSource:
			if ev.Type != gatewayplugin.TriggerEventFired {
				continue
			}
			var data gatewayplugin.TriggerFiredEventData
			if err := json.Unmarshal(ev.Data, &data); err != nil {
				continue
			}
			if strings.HasPrefix(data.Key, "recovery:") {
				recMgr, rErr := a.RecoveryManager()
				if rErr == nil {
					if _, hErr := recMgr.HandleTriggerFired(ctx, data); hErr == nil {
						processed++
					}
				}
				continue
			}
			if schedMgr == nil {
				schedMgr, err = a.scheduleManager()
				if err != nil {
					return nil, err
				}
			}
			if _, err := schedMgr.HandleTriggerFired(ctx, data); err == nil {
				processed++
			}
		}
	}
	if req.Gap != nil {
		if execMgr == nil {
			execMgr, err = a.ExecutionManager()
			if err != nil {
				return nil, err
			}
		}
		if _, err := execMgr.Reconcile(ctx); err != nil {
			_, _ = fmt.Fprintf(a.logger, "[iteration] reconcile after event gap failed: %v\n", err)
		}
		if verifyMgr == nil {
			verifyMgr, err = a.VerificationManager()
			if err != nil {
				return nil, err
			}
		}
		if _, err := verifyMgr.Reconcile(ctx); err != nil {
			_, _ = fmt.Fprintf(a.logger, "[iteration] verification reconcile after event gap failed: %v\n", err)
		}
	}
	return map[string]any{"ok": true, "processed": processed}, nil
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
