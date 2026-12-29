package app

import (
	"context"
	"encoding/json"
	"errors"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/execution"
	"github.com/noir017/fleetherd/plugins/iteration/internal/verification"
	"github.com/noir017/fleetherd/plugins/iteration/internal/workspacemode"
	"github.com/noir017/fleetherd/plugins/iteration/internal/worktree"
)

func init() {
	registerModule("c8a", registerC8aModules)
}

func registerC8aModules(r *Registry, a *App) {
	r.UseCapabilities(
		gatewayplugin.CapabilityWorkspaceFiles,
		gatewayplugin.CapabilityWorkspaceExec,
	)
	r.Register("iteration.workspace.policy.set", a.handleWorkspacePolicySet)
	r.Register("iteration.workspace.policy.get", a.handleWorkspacePolicyGet)
	r.Register("iteration.workspace.prepare", a.handleWorkspacePrepare)
	r.Register("iteration.workspace.get", a.handleWorkspaceGet)
	r.Register("iteration.workspace.list", a.handleWorkspaceList)
	r.Register("iteration.workspace.owner", a.handleWorkspaceOwner)
	r.Register("iteration.workspace.diff", a.handleWorkspaceDiff)
	r.Register("iteration.workspace.rejection-notice", a.handleWorkspaceRejectionNotice)
	r.Register("iteration.workspace.preserve", a.handleWorkspacePreserve)
	r.Register("iteration.workspace.cleanup", a.handleWorkspaceCleanup)
	r.Register("iteration.workspace.reconcile", a.handleWorkspaceReconcile)
	r.RegisterStartup("c8a.workspace.reconcile", OrderStartupReconcile+30, func(ctx context.Context, p *gatewayplugin.Plugin) error {
		if !p.HasCapability(gatewayplugin.CapabilityWorkspaceFiles) {
			return nil
		}
		mgr, err := a.WorkspaceModeManager()
		if err != nil {
			return err
		}
		_, err = mgr.Reconcile(ctx)
		return err
	})
}

func mapC8aError(err error) error {
	switch {
	case errors.Is(err, domain.ErrNotFound),
		errors.Is(err, domain.ErrInvalidInput),
		errors.Is(err, workspacemode.ErrInvalidInput),
		errors.Is(err, workspacemode.ErrParallelRiskNotAcked),
		errors.Is(err, workspacemode.ErrCleanupNotAllowed),
		errors.Is(err, workspacemode.ErrDeliverablesUnpreserved),
		errors.Is(err, workspacemode.ErrDeliverableTampered):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	case errors.Is(err, workspacemode.ErrHumanActorRequired),
		errors.Is(err, workspacemode.ErrUnsafeWorkspacePath):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodePermissionDenied, err.Error(), nil)
	default:
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
}

// WorkspaceModeManager returns the singleton workspacemode.Manager bound to this App.
func (a *App) WorkspaceModeManager() (*workspacemode.Manager, error) {
	if v, ok := a.service("c8a.workspacemode"); ok {
		return v.(*workspacemode.Manager), nil
	}
	st, err := a.Store()
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	ws, _ := a.WorkspaceClient()
	var wtMgr *worktree.Manager
	if ws != nil {
		wtMgr = worktree.NewManager(st, ws)
	}
	mgr := workspacemode.NewManager(workspacemode.Dependencies{
		Store:    st,
		WS:       ws,
		Worktree: wtMgr,
		Now:      a.opts.Now,
	})
	return a.setService("c8a.workspacemode", mgr).(*workspacemode.Manager), nil
}

type execWorkspaceAdapter struct {
	app *App
}

func (ad execWorkspaceAdapter) PrepareAttemptWorkspace(ctx context.Context, req execution.PrepareWorkspaceInput) (*execution.PreparedWorkspace, error) {
	mgr, err := ad.app.WorkspaceModeManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.Prepare(ctx, workspacemode.PrepareInput{
		IterationID: req.IterationID,
		TaskID:      req.TaskID,
		AttemptNo:   req.AttemptNo,
		Host:        req.Host,
		Cwd:         req.Cwd,
		RepoRoot:    req.RepoRoot,
		BaseRef:     req.BaseRef,
		UseWorktree: req.UseWorktree,
		GrantID:     req.GrantID,
		Actor:       req.Actor,
	})
	if err != nil {
		return nil, err
	}
	return &execution.PreparedWorkspace{
		Cwd:          res.Workspace.WorkDirAbs,
		WorktreeRel:  res.WorktreeRel,
		PromptNotice: res.PromptNotice,
	}, nil
}

func (a *App) executionWorkspaceAdapter() execution.WorkspacePreparer {
	return execWorkspaceAdapter{app: a}
}

type verifyWorkspaceAdapter struct {
	app *App
}

func (ad verifyWorkspaceAdapter) ResolveVerificationContext(ctx context.Context, iterationID, taskID string, attemptNo int) (string, string, error) {
	mgr, err := ad.app.WorkspaceModeManager()
	if err != nil {
		return "", "", err
	}
	return mgr.ResolveVerificationContext(ctx, iterationID, taskID, attemptNo)
}

func (a *App) verificationWorkspaceAdapter() verification.WorkspaceContextProvider {
	return verifyWorkspaceAdapter{app: a}
}

func (a *App) handleWorkspacePolicySet(ctx context.Context, raw json.RawMessage) (any, error) {
	var in workspacemode.SetPolicyInput
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid workspace policy params", nil)
	}
	mgr, err := a.WorkspaceModeManager()
	if err != nil {
		return nil, err
	}
	pol, err := mgr.SetPolicy(ctx, in)
	if err != nil {
		return nil, mapC8aError(err)
	}
	a.triggerAutoWake(pol.IterationID, "workspace_policy_set")
	return pol, nil
}

func (a *App) handleWorkspacePolicyGet(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	mgr, err := a.WorkspaceModeManager()
	if err != nil {
		return nil, err
	}
	pol, err := mgr.GetPolicy(ctx, in.IterationID)
	if err != nil {
		return nil, mapC8aError(err)
	}
	return pol, nil
}

func (a *App) handleWorkspacePrepare(ctx context.Context, raw json.RawMessage) (any, error) {
	var in workspacemode.PrepareInput
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid workspace prepare params", nil)
	}
	mgr, err := a.WorkspaceModeManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.Prepare(ctx, in)
	if err != nil {
		return nil, mapC8aError(err)
	}
	return res, nil
}

func (a *App) handleWorkspaceGet(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
		TaskID      string `json:"taskId"`
		AttemptNo   int    `json:"attemptNo,omitempty"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" || in.TaskID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId and taskId are required", nil)
	}
	mgr, err := a.WorkspaceModeManager()
	if err != nil {
		return nil, err
	}
	wsRec, err := mgr.Get(ctx, in.IterationID, in.TaskID, in.AttemptNo)
	if err != nil {
		return nil, mapC8aError(err)
	}
	return wsRec, nil
}

func (a *App) handleWorkspaceList(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId,omitempty"`
		TaskID      string `json:"taskId,omitempty"`
		Status      string `json:"status,omitempty"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid workspace list params", nil)
	}
	mgr, err := a.WorkspaceModeManager()
	if err != nil {
		return nil, err
	}
	items, err := mgr.List(ctx, in.IterationID, in.TaskID, in.Status)
	if err != nil {
		return nil, mapC8aError(err)
	}
	return map[string]any{"workspaces": items}, nil
}

func (a *App) handleWorkspaceOwner(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		Host    string `json:"host,omitempty"`
		DirPath string `json:"dirPath"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.DirPath == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "dirPath is required", nil)
	}
	mgr, err := a.WorkspaceModeManager()
	if err != nil {
		return nil, err
	}
	items, err := mgr.ResolveOwner(ctx, in.Host, in.DirPath)
	if err != nil {
		return nil, mapC8aError(err)
	}
	return map[string]any{"owners": items}, nil
}

func (a *App) handleWorkspaceDiff(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
		TaskID      string `json:"taskId"`
		AttemptNo   int    `json:"attemptNo"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" || in.TaskID == "" || in.AttemptNo <= 0 {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId, taskId, and positive attemptNo are required", nil)
	}
	mgr, err := a.WorkspaceModeManager()
	if err != nil {
		return nil, err
	}
	diff, err := mgr.ComputeDiff(ctx, in.IterationID, in.TaskID, in.AttemptNo)
	if err != nil {
		return nil, mapC8aError(err)
	}
	return diff, nil
}

func (a *App) handleWorkspaceRejectionNotice(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID  string `json:"iterationId"`
		TaskID       string `json:"taskId"`
		AttemptNo    int    `json:"attemptNo"`
		RejectReason string `json:"rejectReason,omitempty"`
		Actor        string `json:"actor,omitempty"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" || in.TaskID == "" || in.AttemptNo <= 0 {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId, taskId, and positive attemptNo are required", nil)
	}
	mgr, err := a.WorkspaceModeManager()
	if err != nil {
		return nil, err
	}
	notice, err := mgr.BuildRejectionNotice(ctx, in.IterationID, in.TaskID, in.AttemptNo, in.RejectReason, in.Actor)
	if err != nil {
		return nil, mapC8aError(err)
	}
	return notice, nil
}

func (a *App) handleWorkspacePreserve(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
		TaskID      string `json:"taskId"`
		AttemptNo   int    `json:"attemptNo"`
		Actor       string `json:"actor,omitempty"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" || in.TaskID == "" || in.AttemptNo <= 0 {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId, taskId, and positive attemptNo are required", nil)
	}
	mgr, err := a.WorkspaceModeManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.PreserveDeliverables(ctx, in.IterationID, in.TaskID, in.AttemptNo, in.Actor)
	if err != nil {
		return nil, mapC8aError(err)
	}
	return res, nil
}

func (a *App) handleWorkspaceCleanup(ctx context.Context, raw json.RawMessage) (any, error) {
	var in workspacemode.CleanupInput
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" || in.TaskID == "" || in.AttemptNo <= 0 {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId, taskId, and positive attemptNo are required", nil)
	}
	mgr, err := a.WorkspaceModeManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.CleanupIsolatedDir(ctx, in)
	if err != nil {
		return nil, mapC8aError(err)
	}
	return res, nil
}

func (a *App) handleWorkspaceReconcile(ctx context.Context, _ json.RawMessage) (any, error) {
	mgr, err := a.WorkspaceModeManager()
	if err != nil {
		return nil, err
	}
	rep, err := mgr.Reconcile(ctx)
	if err != nil {
		return nil, mapC8aError(err)
	}
	return rep, nil
}
