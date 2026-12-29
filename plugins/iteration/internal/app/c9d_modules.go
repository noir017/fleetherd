package app

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/collab"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/lifecycle"
)

const (
	collabManagerServiceKey = "c9d.collab_manager"
	collabWatcherServiceKey = "c9d.collab_watcher"
	collabDebounceInterval  = 50 * time.Millisecond
	collabStallTickInterval = 1 * time.Minute
)

func init() {
	registerModule("c9d", registerC9dModules)
}

func registerC9dModules(r *Registry, a *App) {
	r.UseCapabilities(
		gatewayplugin.CapabilityGrantsScope,
		gatewayplugin.CapabilityServicesProvide,
		gatewayplugin.CapabilityUIViews,
	)

	// Gateway inter-plugin service event authorization & snapshot gap recovery.
	r.Register(gatewayplugin.MethodServicesAuthorize, a.handleCollabServiceAuthorize)
	r.Register(gatewayplugin.MethodServicesSnapshot, a.handleCollabServiceSnapshot)

	// Human-only collaboration authorization management & inspection RPCs.
	r.Register("iteration.collab.grant.set", a.handleCollabGrantSet)
	r.Register("iteration.collab.grant.revoke", a.handleCollabGrantRevoke)
	r.Register("iteration.collab.grant.list", a.handleCollabGrantList)
	r.Register("iteration.collab.suggestions.list", a.handleCollabSuggestionsList)
	r.Register("iteration.collab.events.check", a.handleCollabEventsCheck)

	// WebUI isolated view methods for D2c authorization & suggestion panels (human-verified by handleViewsCall).
	r.RegisterViewMethod("collab.grants.list", a.handleViewCollabGrantsList)
	r.RegisterViewMethod("collab.grants.set", a.handleViewCollabGrantsSet)
	r.RegisterViewMethod("collab.grants.revoke", a.handleViewCollabGrantsRevoke)
	r.RegisterViewMethod("collab.suggestions.list", a.handleViewCollabSuggestionsList)

	r.RegisterStartup("c9d.collab.watch", OrderStartupReconcile+60, a.startCollabWatcher)
	r.RegisterShutdown("c9d.collab.stop", OrderShutdownModule, a.stopCollabWatcher)
}

func mapC9dError(err error) error {
	var rpcErr *gatewayplugin.RPCError
	if errors.As(err, &rpcErr) {
		return rpcErr
	}
	switch {
	case errors.Is(err, collab.ErrPermissionDenied):
		return gatewayplugin.NewPermissionDeniedError(gatewayplugin.UniformAccessDeniedMessage, nil)
	case errors.Is(err, collab.ErrHumanActorRequired):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodePermissionDenied, err.Error(), json.RawMessage(`{"reason":"human_actor_required"}`))
	case errors.Is(err, collab.ErrHumanConfirmationRequired):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodePermissionDenied, err.Error(), json.RawMessage(`{"reason":"human_confirmation_required"}`))
	case errors.Is(err, collab.ErrImpersonation):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodePermissionDenied, err.Error(), json.RawMessage(`{"reason":"impersonation_forbidden"}`))
	case errors.Is(err, collab.ErrScopeViolation):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodePermissionDenied, err.Error(), json.RawMessage(`{"reason":"scope_violation"}`))
	case errors.Is(err, domain.ErrVersionConflict):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), json.RawMessage(`{"reason":"version_conflict"}`))
	case errors.Is(err, domain.ErrNotFound),
		errors.Is(err, domain.ErrInvalidInput),
		errors.Is(err, collab.ErrInvalidInput),
		errors.Is(err, lifecycle.ErrInvalidTransition),
		errors.Is(err, lifecycle.ErrIterationTerminated),
		errors.Is(err, lifecycle.ErrAlreadyDeleted):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	default:
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
}

// CollabManager returns the singleton collab.Manager wired to App's store, lifecycle, scheduler,
// grant reader, and service event bridge.
func (a *App) CollabManager() (*collab.Manager, error) {
	if existing, ok := a.service(collabManagerServiceKey); ok {
		return existing.(*collab.Manager), nil
	}
	st, err := a.Store()
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	lcMgr, _ := a.LifecycleManager()
	schedMgr, _ := a.SchedulerManager()

	var grantReader collab.GrantReader
	var eventBridge collab.ServiceEventBridge
	if p := a.Plugin(); p != nil {
		if p.HasCapability(gatewayplugin.CapabilityGrantsScope) {
			grantReader = p
		}
		if p.HasCapability(gatewayplugin.CapabilityServicesProvide) {
			eventBridge = p
		}
	}
	mgr := collab.NewManager(collab.Dependencies{
		Store:     st,
		Lifecycle: lcMgr,
		Scheduler: schedMgr,
		Grants:    grantReader,
		Events:    eventBridge,
	})
	return a.setService(collabManagerServiceKey, mgr).(*collab.Manager), nil
}

func (a *App) handleCollabServiceInvoke(ctx context.Context, req gatewayplugin.ServiceInvokeRequest) (any, error) {
	mgr, err := a.CollabManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.Dispatch(ctx, collab.DispatchServiceRequest{
		Action:  req.Action,
		Params:  req.Params,
		Context: req.Context,
	})
	if err != nil {
		return nil, mapC9dError(err)
	}
	return res, nil
}

func (a *App) handleCollabServiceAuthorize(ctx context.Context, raw json.RawMessage) (any, error) {
	req, err := gatewayplugin.ParseServiceAuthorizeRequest(raw)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	}
	mgr, err := a.CollabManager()
	if err != nil {
		return nil, err
	}
	allow, err := mgr.AuthorizeEvent(ctx, req)
	if err != nil {
		return nil, mapC9dError(err)
	}
	return map[string]any{"allow": allow}, nil
}

func (a *App) handleCollabServiceSnapshot(ctx context.Context, raw json.RawMessage) (any, error) {
	req, err := gatewayplugin.ParseServiceSnapshotRequest(raw)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	}
	mgr, err := a.CollabManager()
	if err != nil {
		return nil, err
	}
	snap, err := mgr.Snapshot(ctx, req)
	if err != nil {
		return nil, mapC9dError(err)
	}
	return snap, nil
}

func (a *App) handleCollabGrantSet(ctx context.Context, raw json.RawMessage) (any, error) {
	var in collab.SetGrantInput
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid collab grant.set params", nil)
	}
	mgr, err := a.CollabManager()
	if err != nil {
		return nil, err
	}
	saved, err := mgr.SetGrant(ctx, in)
	if err != nil {
		return nil, mapC9dError(err)
	}
	return map[string]any{"grant": saved}, nil
}

func (a *App) handleCollabGrantRevoke(ctx context.Context, raw json.RawMessage) (any, error) {
	var in collab.RevokeGrantInput
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid collab grant.revoke params", nil)
	}
	mgr, err := a.CollabManager()
	if err != nil {
		return nil, err
	}
	saved, err := mgr.RevokeGrant(ctx, in)
	if err != nil {
		return nil, mapC9dError(err)
	}
	return map[string]any{"grant": saved}, nil
}

func (a *App) handleCollabGrantList(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	mgr, err := a.CollabManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.ListGrants(ctx, in.IterationID)
	if err != nil {
		return nil, mapC9dError(err)
	}
	return res, nil
}

func (a *App) handleCollabSuggestionsList(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
		Limit       int    `json:"limit,omitempty"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	mgr, err := a.CollabManager()
	if err != nil {
		return nil, err
	}
	items, err := mgr.ListSuggestions(ctx, in.IterationID, in.Limit)
	if err != nil {
		return nil, mapC9dError(err)
	}
	return map[string]any{"suggestions": items}, nil
}

func (a *App) handleCollabEventsCheck(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId,omitempty"`
	}
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &in); err != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid collab events.check params", nil)
		}
	}
	mgr, err := a.CollabManager()
	if err != nil {
		return nil, err
	}
	if in.IterationID != "" {
		rep, err := mgr.EvaluateEvents(ctx, in.IterationID)
		if err != nil {
			return nil, mapC9dError(err)
		}
		return map[string]any{"reports": []collab.EventEvalReport{*rep}}, nil
	}
	reports, err := mgr.EvaluateAll(ctx)
	if err != nil {
		return nil, mapC9dError(err)
	}
	return map[string]any{"reports": reports}, nil
}

// --- WebUI view methods (D2c) ---

func (a *App) handleViewCollabGrantsList(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	return a.handleCollabGrantList(ctx, req.Params)
}

func (a *App) handleViewCollabGrantsSet(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	humanActor, err := RequireHumanViewActor(req)
	if err != nil {
		return nil, err
	}
	var in collab.SetGrantInput
	if err := json.Unmarshal(req.Params, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid collab.grants.set params", nil)
	}
	// Always bind actor from gateway-verified operator context, never from client params.
	in.Actor = humanActor
	mgr, err := a.CollabManager()
	if err != nil {
		return nil, err
	}
	saved, err := mgr.SetGrant(ctx, in)
	if err != nil {
		return nil, mapC9dError(err)
	}
	return map[string]any{"grant": saved}, nil
}

func (a *App) handleViewCollabGrantsRevoke(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	humanActor, err := RequireHumanViewActor(req)
	if err != nil {
		return nil, err
	}
	var in collab.RevokeGrantInput
	if err := json.Unmarshal(req.Params, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid collab.grants.revoke params", nil)
	}
	in.Actor = humanActor
	mgr, err := a.CollabManager()
	if err != nil {
		return nil, err
	}
	saved, err := mgr.RevokeGrant(ctx, in)
	if err != nil {
		return nil, mapC9dError(err)
	}
	return map[string]any{"grant": saved}, nil
}

func (a *App) handleViewCollabSuggestionsList(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	return a.handleCollabSuggestionsList(ctx, req.Params)
}

// --- Background watcher for store changes & stall detection ---

type collabWatcher struct {
	app        *App
	mu         sync.Mutex
	stopped    bool
	timer      *time.Timer
	unsubStore func()
	stopCh     chan struct{}
}

func (w *collabWatcher) triggerDebounced() {
	w.mu.Lock()
	if w.stopped {
		w.mu.Unlock()
		return
	}
	if w.timer != nil {
		w.mu.Unlock()
		return
	}
	w.timer = time.AfterFunc(collabDebounceInterval, func() {
		w.mu.Lock()
		w.timer = nil
		stopped := w.stopped
		w.mu.Unlock()
		if stopped {
			return
		}
		w.evaluateNow()
	})
	w.mu.Unlock()
}

func (w *collabWatcher) evaluateNow() {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	mgr, err := w.app.CollabManager()
	if err != nil {
		return
	}
	_, _ = mgr.EvaluateAll(ctx)
}

func (w *collabWatcher) stop() {
	w.mu.Lock()
	if w.stopped {
		w.mu.Unlock()
		return
	}
	w.stopped = true
	if w.timer != nil {
		w.timer.Stop()
		w.timer = nil
	}
	unsub := w.unsubStore
	w.unsubStore = nil
	stopCh := w.stopCh
	w.mu.Unlock()
	if unsub != nil {
		unsub()
	}
	if stopCh != nil {
		close(stopCh)
	}
}

func (a *App) startCollabWatcher(_ context.Context, _ *gatewayplugin.Plugin) error {
	st, err := a.Store()
	if err != nil {
		return nil
	}
	w := &collabWatcher{
		app:    a,
		stopCh: make(chan struct{}),
	}
	w.unsubStore = st.OnChange(func() {
		w.triggerDebounced()
	})
	a.setService(collabWatcherServiceKey, w)
	go func() {
		ticker := time.NewTicker(collabStallTickInterval)
		defer ticker.Stop()
		for {
			select {
			case <-w.stopCh:
				return
			case <-ticker.C:
				w.evaluateNow()
			}
		}
	}()
	return nil
}

func (a *App) stopCollabWatcher(_ context.Context) error {
	if existing, ok := a.service(collabWatcherServiceKey); ok {
		if w, ok := existing.(*collabWatcher); ok {
			w.stop()
		}
	}
	return nil
}
