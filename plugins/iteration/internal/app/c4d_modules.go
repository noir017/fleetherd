package app

import (
	"context"
	"encoding/json"
	"errors"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/landing"
	"github.com/noir017/fleetherd/plugins/iteration/internal/reconcile"
	"github.com/noir017/fleetherd/plugins/iteration/internal/workspaceclient"
	"github.com/noir017/fleetherd/plugins/iteration/internal/worktree"
)

func init() {
	registerModule("c4d", registerC4dModules)
}

func registerC4dModules(r *Registry, a *App) {
	r.UseCapabilities(
		gatewayplugin.CapabilityWorkspaceFiles,
		gatewayplugin.CapabilityWorkspaceExec,
	)
	r.Register("iteration.landing.config.set", a.handleLandingConfigSet)
	r.Register("iteration.landing.config.get", a.handleLandingConfigGet)
	r.Register("iteration.landing.run", a.handleLandingRun)
	r.Register("iteration.landing.get", a.handleLandingGet)
	r.Register("iteration.landing.list", a.handleLandingList)
	r.Register("iteration.landing.recover", a.handleLandingRecover)
	r.RegisterStartup("c4d.landing.init", OrderStartupRecover+10, a.initC4dLanding)
}

type landingWorkspaceAdapter struct {
	workspaceclient.Client
	plug *gatewayplugin.Plugin
}

func (w *landingWorkspaceAdapter) Exec(
	ctx context.Context,
	params gatewayplugin.WorkspaceExecParams,
) (gatewayplugin.WorkspaceExecReceipt, error) {
	if execClient, ok := w.Client.(interface {
		Exec(context.Context, gatewayplugin.WorkspaceExecParams) (gatewayplugin.WorkspaceExecReceipt, error)
	}); ok {
		return execClient.Exec(ctx, params)
	}
	if w.plug == nil {
		return gatewayplugin.WorkspaceExecReceipt{}, landing.ErrWorkspaceUnavailable
	}
	// The person's own checks may take minutes; the default ends them after two.
	if params.TimeoutMs == 0 {
		params.TimeoutMs = workspaceclient.MaxExecTimeoutMs
	}
	defer workspaceclient.Doing(ctx, params.TimeoutMs, "running a command")()
	return w.plug.WorkspaceExec(ctx, params, workspaceclient.CallTimeout(params.TimeoutMs))
}

func mapC4dError(err error) error {
	switch {
	case errors.Is(err, domain.ErrNotFound),
		errors.Is(err, domain.ErrInvalidInput),
		errors.Is(err, landing.ErrInvalidInput),
		errors.Is(err, landing.ErrTargetBranchMissing):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	case errors.Is(err, landing.ErrWorkspaceUnavailable):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	default:
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
}

// LandingManager returns the singleton landing.Manager wired to this App's store,
// workspace client, git-record verifier, and worktree manager, and ensures its
// pre-accept hook is registered on AcceptanceManager.
func (a *App) LandingManager() (*landing.Manager, error) {
	if v, ok := a.service("c4d.landing"); ok {
		mgr := v.(*landing.Manager)
		a.attachLandingPreAcceptHook(mgr)
		return mgr, nil
	}
	st, err := a.Store()
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	gitMgr, err := a.GitRecordManager()
	if err != nil {
		return nil, err
	}
	wsClient, _ := a.WorkspaceClient()
	var ws landing.WorkspaceClient
	var wtMgr *worktree.Manager
	if wsClient != nil {
		ws = &landingWorkspaceAdapter{Client: wsClient, plug: a.Plugin()}
		wtMgr = worktree.NewManager(st, wsClient)
	}
	var grantsReader landing.ScopeGrantReader
	if p := a.Plugin(); p != nil {
		grantsReader = p
	}
	mgr := landing.NewManager(landing.Dependencies{
		Store:     st,
		Workspace: ws,
		GitRecord: gitMgr,
		Worktree:  wtMgr,
		Grants:    grantsReader,

		ReclaimLater: true,
	})
	stored := a.setService("c4d.landing", mgr).(*landing.Manager)
	a.attachLandingPreAcceptHook(stored)
	return stored, nil
}

func (a *App) attachLandingPreAcceptHook(mgr *landing.Manager) {
	if mgr == nil {
		return
	}
	acceptMgr, err := a.AcceptanceManager()
	if err != nil || acceptMgr == nil {
		return
	}
	acceptMgr.RegisterPreAcceptHook(mgr.PreAcceptHook())
}

type landingReconcilerAdapter struct {
	mgr *landing.Manager
}

func (l *landingReconcilerAdapter) Name() string {
	return "c4d.landing"
}

func (l *landingReconcilerAdapter) ReconcileLanding(ctx context.Context, iterationID string) (reconcile.LandingReconcileStats, error) {
	if l == nil || l.mgr == nil {
		return reconcile.LandingReconcileStats{}, nil
	}
	rep, err := l.mgr.RecoverIteration(ctx, iterationID)
	if err != nil {
		return reconcile.LandingReconcileStats{Errors: 1}, err
	}
	return reconcile.LandingReconcileStats{
		Checked:  rep.Checked,
		Finished: rep.ConfirmedLanded + rep.MarkedFailed,
		Errors:   len(rep.Errors),
	}, nil
}

// initC4dLanding ensures the landing manager and its pre-accept hook are initialized.
// Crash recovery itself runs once via reconcile.Coordinator's LandingReconciler seam.
func (a *App) initC4dLanding(_ context.Context, _ *gatewayplugin.Plugin) error {
	_, err := a.LandingManager()
	return err
}

func (a *App) handleLandingConfigSet(ctx context.Context, raw json.RawMessage) (any, error) {
	var in landing.Config
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid landing config params", nil)
	}
	mgr, err := a.LandingManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.SetConfig(ctx, in)
	if err != nil {
		return nil, mapC4dError(err)
	}
	return res, nil
}

func (a *App) handleLandingConfigGet(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	mgr, err := a.LandingManager()
	if err != nil {
		return nil, err
	}
	cfg, err := mgr.GetConfig(ctx, in.IterationID)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			return map[string]any{"found": false, "config": landing.Config{}}, nil
		}
		return nil, mapC4dError(err)
	}
	return map[string]any{"found": true, "config": cfg}, nil
}

func (a *App) handleLandingRun(ctx context.Context, raw json.RawMessage) (any, error) {
	var in landing.LandInput
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid landing run params", nil)
	}
	mgr, err := a.LandingManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.LandAndReclaim(ctx, in)
	if err != nil {
		return nil, mapC4dError(err)
	}
	return res, nil
}

func (a *App) handleLandingGet(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		RunID       string `json:"runId,omitempty"`
		IterationID string `json:"iterationId,omitempty"`
		TaskID      string `json:"taskId,omitempty"`
		AttemptNo   int    `json:"attemptNo,omitempty"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid landing get params", nil)
	}
	mgr, err := a.LandingManager()
	if err != nil {
		return nil, err
	}
	if in.RunID != "" {
		res, err := mgr.GetRun(ctx, in.RunID)
		if err != nil {
			return nil, mapC4dError(err)
		}
		return res, nil
	}
	if in.IterationID == "" || in.TaskID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "runId or (iterationId and taskId) is required", nil)
	}
	res, err := mgr.GetLatestRun(ctx, in.IterationID, in.TaskID, in.AttemptNo)
	if err != nil {
		return nil, mapC4dError(err)
	}
	return res, nil
}

func (a *App) handleLandingList(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
		TaskID      string `json:"taskId,omitempty"`
		Limit       int    `json:"limit,omitempty"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	mgr, err := a.LandingManager()
	if err != nil {
		return nil, err
	}
	items, err := mgr.ListRuns(ctx, in.IterationID, in.TaskID, in.Limit)
	if err != nil {
		return nil, mapC4dError(err)
	}
	return map[string]any{"runs": items}, nil
}

func (a *App) handleLandingRecover(ctx context.Context, _ json.RawMessage) (any, error) {
	mgr, err := a.LandingManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.Recover(ctx)
	if err != nil {
		return nil, mapC4dError(err)
	}
	return res, nil
}
