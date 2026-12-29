package app

import (
	"context"
	"encoding/json"
	"errors"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/artifacts"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/worktree"
)

func init() {
	registerModule("c2", registerC2Modules)
}

func registerC2Modules(r *Registry, a *App) {
	r.UseCapabilities(
		gatewayplugin.CapabilityWorkspaceFiles,
		gatewayplugin.CapabilityWorkspaceExec,
	)
	r.Register("iteration.worktree.create", a.handleWorktreeCreate)
	r.Register("iteration.worktree.reclaim", a.handleWorktreeReclaim)
	r.Register("iteration.worktree.list", a.handleWorktreeList)
	r.Register("iteration.artifact.register", a.handleArtifactRegister)
	r.Register("iteration.artifact.verify", a.handleArtifactVerify)
	r.Register("iteration.artifact.list", a.handleArtifactList)
}

func mapC2Error(err error) error {
	switch {
	case errors.Is(err, domain.ErrNotFound):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	case errors.Is(err, worktree.ErrInvalidWorktreeInput),
		errors.Is(err, artifacts.ErrInvalidArtifact):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	case errors.Is(err, worktree.ErrUnsafeWorktreePath),
		errors.Is(err, artifacts.ErrCrossIterationRef):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodePermissionDenied, err.Error(), nil)
	default:
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
}

func (a *App) worktreeManager() (*worktree.Manager, error) {
	st, err := a.Store()
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	ws, err := a.WorkspaceClient()
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	return worktree.NewManager(st, ws), nil
}

func (a *App) artifactManager() (*artifacts.Manager, error) {
	st, err := a.Store()
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	ws, err := a.WorkspaceClient()
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	return artifacts.NewManager(st, ws), nil
}

func (a *App) handleWorktreeCreate(ctx context.Context, raw json.RawMessage) (any, error) {
	var in worktree.CreateInput
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid worktree create params", nil)
	}
	mgr, err := a.worktreeManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.Create(ctx, in)
	if err != nil {
		return nil, mapC2Error(err)
	}
	return res, nil
}

func (a *App) handleWorktreeReclaim(ctx context.Context, raw json.RawMessage) (any, error) {
	var in worktree.ReclaimInput
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid worktree reclaim params", nil)
	}
	mgr, err := a.worktreeManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.Reclaim(ctx, in)
	if err != nil {
		return nil, mapC2Error(err)
	}
	return res, nil
}

func (a *App) handleWorktreeList(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	st, err := a.Store()
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	items, err := st.ListWorktrees(ctx, in.IterationID)
	if err != nil {
		return nil, mapC2Error(err)
	}
	return map[string]any{"worktrees": items}, nil
}

func (a *App) handleArtifactRegister(ctx context.Context, raw json.RawMessage) (any, error) {
	var in artifacts.RegisterInput
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid artifact register params", nil)
	}
	mgr, err := a.artifactManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.Register(ctx, in)
	if err != nil {
		return nil, mapC2Error(err)
	}
	return res, nil
}

func (a *App) handleArtifactVerify(ctx context.Context, raw json.RawMessage) (any, error) {
	var in artifacts.VerifyInput
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid artifact verify params", nil)
	}
	mgr, err := a.artifactManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.Verify(ctx, in)
	if err != nil {
		return nil, mapC2Error(err)
	}
	return res, nil
}

func (a *App) handleArtifactList(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
		TaskID      string `json:"taskId,omitempty"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	st, err := a.Store()
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	items, err := st.ListArtifacts(ctx, in.IterationID, in.TaskID)
	if err != nil {
		return nil, mapC2Error(err)
	}
	return map[string]any{"artifacts": items}, nil
}
