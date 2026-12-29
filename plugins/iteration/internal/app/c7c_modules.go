package app

import (
	"context"
	"encoding/json"
	"errors"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/permissions"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func init() {
	registerModule("c7c", registerC7cModules)
}

func registerC7cModules(r *Registry, a *App) {
	r.UseCapabilities(
		gatewayplugin.CapabilityEventsSubscribe,
		gatewayplugin.CapabilityTopicsManage,
	)
	r.Register("iteration.permissions.get", a.handlePermissionsGet)
	r.Register("iteration.permissions.list", a.handlePermissionsList)
	r.Register("iteration.permissions.reconcile", a.handlePermissionsReconcile)
	r.Register("iteration.permissions.retry", a.handlePermissionsRetry)
	r.RegisterEventSource(
		gatewayplugin.EventSourceGatewayTopics,
		gatewayplugin.CapabilityEventsSubscribe,
		gatewayplugin.CapabilityTopicsManage,
	)
	// Run before c3b.execution.topics (OrderEventPrimary) so permission outcomes are persisted
	// before any subsequent turn.ended event on the same topic is processed.
	r.RegisterEventHandler("c7c.permissions.topics", gatewayplugin.EventSourceGatewayTopics, OrderEventPrimary-10, a.handleC7cTopicEvent)
	r.RegisterGapHandler("c7c.permissions.reconcile", OrderStartupReconcile+25, a.reconcileC7c)
	r.RegisterStartup("c7c.permissions.reconcile", OrderStartupReconcile+25, func(ctx context.Context, p *gatewayplugin.Plugin) error {
		if !p.HasCapability(gatewayplugin.CapabilityEventsSubscribe) || !p.HasCapability(gatewayplugin.CapabilityTopicsManage) {
			return nil
		}
		return a.reconcileC7c(ctx)
	})
}

func (a *App) PermissionsManager() (*permissions.Manager, error) {
	if v, ok := a.service("c7c.permissions"); ok {
		return v.(*permissions.Manager), nil
	}
	st, err := a.Store()
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	topics, _ := a.TopicsClient()
	mgr := permissions.NewManager(permissions.Dependencies{
		Store:  st,
		Topics: topics,
		Waker: permissions.SchedulerWakerFunc(func(ctx context.Context, iterationID, reason string) error {
			sched, sErr := a.SchedulerManager()
			if sErr != nil {
				return sErr
			}
			_, wErr := sched.Wake(ctx, scheduler.WakeRequest{
				IterationID: iterationID,
				Reason:      reason,
			})
			return wErr
		}),
	})
	return a.setService("c7c.permissions", mgr).(*permissions.Manager), nil
}

func (a *App) handleC7cTopicEvent(ctx context.Context, ev gatewayplugin.PluginEvent) (bool, error) {
	mgr, err := a.PermissionsManager()
	if err != nil {
		return false, err
	}
	return mgr.HandleTopicEvent(ctx, ev)
}

func (a *App) reconcileC7c(ctx context.Context) error {
	mgr, err := a.PermissionsManager()
	if err != nil {
		return err
	}
	_, err = mgr.Reconcile(ctx)
	return err
}

func mapC7cError(err error) error {
	switch {
	case errors.Is(err, domain.ErrNotFound),
		errors.Is(err, domain.ErrInvalidInput),
		errors.Is(err, permissions.ErrInvalidInput),
		errors.Is(err, permissions.ErrNotRetryableState):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	case errors.Is(err, permissions.ErrHumanActorOnly):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodePermissionDenied, err.Error(), nil)
	default:
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
}

func (a *App) handlePermissionsGet(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		RequestID string `json:"requestId"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.RequestID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "requestId is required", nil)
	}
	mgr, err := a.PermissionsManager()
	if err != nil {
		return nil, err
	}
	item, err := mgr.Get(ctx, in.RequestID)
	if err != nil {
		return nil, mapC7cError(err)
	}
	return map[string]any{"permission": item}, nil
}

func (a *App) handlePermissionsList(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string                     `json:"iterationId"`
		TaskID      string                     `json:"taskId"`
		Status      store.PermissionWaitStatus `json:"status"`
	}
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &in); err != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid permissions list params", nil)
		}
	}
	mgr, err := a.PermissionsManager()
	if err != nil {
		return nil, err
	}
	items, err := mgr.List(ctx, in.IterationID, in.TaskID, in.Status)
	if err != nil {
		return nil, mapC7cError(err)
	}
	if items == nil {
		items = []store.PermissionWait{}
	}
	return map[string]any{"permissions": items}, nil
}

func (a *App) handlePermissionsRetry(ctx context.Context, raw json.RawMessage) (any, error) {
	var in permissions.RetryRequest
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid permissions retry params", nil)
	}
	mgr, err := a.PermissionsManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.RetryBlockedTask(ctx, in)
	if err != nil {
		return nil, mapC7cError(err)
	}
	return res, nil
}

func (a *App) handlePermissionsReconcile(ctx context.Context, _ json.RawMessage) (any, error) {
	mgr, err := a.PermissionsManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.Reconcile(ctx)
	if err != nil {
		return nil, mapC7cError(err)
	}
	return res, nil
}
