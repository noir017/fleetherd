package app

import (
	"context"
	"encoding/json"
	"errors"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/lifecycle"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func init() {
	registerModule("c5b", registerC5bModules)
}

func registerC5bModules(r *Registry, a *App) {
	r.UseCapabilities(
		gatewayplugin.CapabilityTopicsManage,
		gatewayplugin.CapabilityTriggersManage,
		gatewayplugin.CapabilityGrantsScope,
		gatewayplugin.CapabilityWorkspaceFiles,
		gatewayplugin.CapabilityWorkspaceExec,
		gatewayplugin.CapabilityEventsSubscribe,
		gatewayplugin.CapabilityUiCards,
	)
	r.Register("iteration.lifecycle.pause-scheduling", a.handleLifecyclePauseScheduling)
	r.Register("iteration.lifecycle.pause-immediate", a.handleLifecyclePauseImmediate)
	r.Register("iteration.lifecycle.resume", a.handleLifecycleResume)
	r.Register("iteration.lifecycle.confirm.request", a.handleLifecycleConfirmRequest)
	r.Register("iteration.lifecycle.confirm.cancel", a.handleLifecycleConfirmCancel)
	r.Register("iteration.lifecycle.terminate", a.handleLifecycleTerminate)
	r.Register("iteration.lifecycle.delete", a.handleLifecycleDelete)
	r.Register("iteration.lifecycle.status", a.handleLifecycleStatus)

	r.RegisterEventSource(
		gatewayplugin.CardsEventSource,
		gatewayplugin.CapabilityEventsSubscribe,
		gatewayplugin.CapabilityUiCards,
	)
	r.RegisterEventHandler("c5b.lifecycle.cards", gatewayplugin.CardsEventSource, OrderEventPrimary, a.handleC5bCardEvent)
	r.RegisterStartup("c5b.lifecycle.reconcile", OrderStartupReconcile+15, a.reconcileC5b)
}

func mapC5bError(err error) error {
	switch {
	case errors.Is(err, lifecycle.ErrHumanActorRequired):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodePermissionDenied, err.Error(), json.RawMessage(`{"reason":"human_actor_required"}`))
	case errors.Is(err, lifecycle.ErrConfirmationRequired):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodePermissionDenied, err.Error(), json.RawMessage(`{"reason":"confirmation_required"}`))
	case errors.Is(err, lifecycle.ErrConfirmationInvalid):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), json.RawMessage(`{"reason":"confirmation_invalid"}`))
	case errors.Is(err, lifecycle.ErrConfirmationExpired):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), json.RawMessage(`{"reason":"confirmation_expired"}`))
	case errors.Is(err, lifecycle.ErrIterationTerminated):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), json.RawMessage(`{"reason":"iteration_terminated"}`))
	case errors.Is(err, lifecycle.ErrAlreadyDeleted):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), json.RawMessage(`{"reason":"iteration_deleted"}`))
	case errors.Is(err, lifecycle.ErrInvalidTransition):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), json.RawMessage(`{"reason":"invalid_transition"}`))
	case errors.Is(err, domain.ErrNotFound),
		errors.Is(err, domain.ErrInvalidInput),
		errors.Is(err, lifecycle.ErrInvalidInput):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	default:
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
}

// LifecycleManager returns the singleton lifecycle.Manager wired to this App's store and clients.
func (a *App) LifecycleManager() (*lifecycle.Manager, error) {
	if v, ok := a.service("c5b.lifecycle"); ok {
		return v.(*lifecycle.Manager), nil
	}
	st, err := a.Store()
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	deps := lifecycle.Dependencies{
		Store: st,
		Now:   a.opts.Now,
	}
	if topics, tErr := a.TopicsClient(); tErr == nil {
		deps.Topics = topics
	}
	if p := a.Plugin(); p != nil {
		if p.HasCapability(gatewayplugin.CapabilityTriggersManage) {
			deps.Triggers = p
		}
		if p.HasCapability(gatewayplugin.CapabilityGrantsScope) {
			deps.Grants = p
		}
		if p.HasCapability(gatewayplugin.CapabilityUiCards) {
			deps.Cards = p
		}
	}
	if wtMgr, wErr := a.worktreeManager(); wErr == nil {
		deps.Worktrees = wtMgr
	}
	if landMgr, lErr := a.LandingManager(); lErr == nil {
		deps.Landing = landMgr
	}
	if memMgr, mErr := a.MemoryManager(); mErr == nil {
		deps.Memory = memMgr
	}
	deps.Scheduler = nudgeWaker{a}
	if opener, oErr := a.SessionOpener(); oErr == nil {
		deps.Brief, deps.Authorized = opener.Brief, opener.Allowed
	}
	deps.Locale = a.UILocale
	deps.Logger = a.logger
	mgr := lifecycle.NewManager(deps)
	stored := a.setService("c5b.lifecycle", mgr).(*lifecycle.Manager)
	if schedMgr, sErr := a.SchedulerManager(); sErr == nil {
		schedMgr.RegisterGate(stored.DispatchGate())
	}
	return stored, nil
}

func (a *App) reconcileC5b(ctx context.Context, _ *gatewayplugin.Plugin) error {
	mgr, err := a.LifecycleManager()
	if err != nil {
		return err
	}
	_, err = mgr.ReconcileStartup(ctx)
	return err
}

func (a *App) handleC5bCardEvent(ctx context.Context, ev gatewayplugin.PluginEvent) (bool, error) {
	mgr, err := a.LifecycleManager()
	if err != nil {
		return false, err
	}
	return mgr.HandleCardEvent(ctx, ev)
}

func (a *App) handleLifecyclePauseScheduling(ctx context.Context, raw json.RawMessage) (any, error) {
	var req lifecycle.PauseRequest
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid pause-scheduling params: "+err.Error(), nil)
	}
	mgr, err := a.LifecycleManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.PauseScheduling(ctx, req)
	if err != nil {
		return nil, mapC5bError(err)
	}
	return res, nil
}

func (a *App) handleLifecyclePauseImmediate(ctx context.Context, raw json.RawMessage) (any, error) {
	var req lifecycle.PauseRequest
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid pause-immediate params: "+err.Error(), nil)
	}
	mgr, err := a.LifecycleManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.PauseImmediate(ctx, req)
	if err != nil {
		return nil, mapC5bError(err)
	}
	return res, nil
}

func (a *App) handleLifecycleResume(ctx context.Context, raw json.RawMessage) (any, error) {
	var req lifecycle.ResumeRequest
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid resume params: "+err.Error(), nil)
	}
	mgr, err := a.LifecycleManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.Resume(ctx, req)
	if err != nil {
		return nil, mapC5bError(err)
	}
	return res, nil
}

func (a *App) handleLifecycleConfirmRequest(ctx context.Context, raw json.RawMessage) (any, error) {
	var req lifecycle.ConfirmRequest
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid confirm.request params: "+err.Error(), nil)
	}
	mgr, err := a.LifecycleManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.RequestConfirmation(ctx, req)
	if err != nil {
		return nil, mapC5bError(err)
	}
	return res, nil
}

func (a *App) handleLifecycleConfirmCancel(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		ConfirmationID string `json:"confirmationId"`
		Actor          string `json:"actor"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid confirm.cancel params: "+err.Error(), nil)
	}
	mgr, err := a.LifecycleManager()
	if err != nil {
		return nil, err
	}
	c, err := mgr.CancelConfirmation(ctx, in.ConfirmationID, in.Actor)
	if err != nil {
		return nil, mapC5bError(err)
	}
	return map[string]any{"confirmation": c}, nil
}

func (a *App) handleLifecycleTerminate(ctx context.Context, raw json.RawMessage) (any, error) {
	var req lifecycle.TerminateRequest
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid terminate params: "+err.Error(), nil)
	}
	mgr, err := a.LifecycleManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.Terminate(ctx, req)
	if err != nil {
		return nil, mapC5bError(err)
	}
	return res, nil
}

func (a *App) handleLifecycleDelete(ctx context.Context, raw json.RawMessage) (any, error) {
	var req lifecycle.DeleteRequest
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid delete params: "+err.Error(), nil)
	}
	mgr, err := a.LifecycleManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.Delete(ctx, req)
	if err != nil {
		return nil, mapC5bError(err)
	}
	return res, nil
}

func (a *App) handleLifecycleStatus(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid lifecycle.status params: "+err.Error(), nil)
	}
	mgr, err := a.LifecycleManager()
	if err != nil {
		return nil, err
	}
	st, err := mgr.Status(ctx, in.IterationID)
	if err != nil {
		return nil, mapC5bError(err)
	}
	return st, nil
}

// Compile-time check that store.ConfirmationAction is referenced cleanly.
var _ = store.ConfirmActionTerminate
