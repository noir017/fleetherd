package app

import (
	"context"
	"encoding/json"
	"errors"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/gitrecord"
)

func registerC4bModules(r *Registry, a *App) {
	r.Register("iteration.git.scope.set", a.handleGitScopeSet)
	r.Register("iteration.git.scope.get", a.handleGitScopeGet)
	r.Register("iteration.git.record.capture", a.handleGitRecordCapture)
	r.Register("iteration.git.record.get", a.handleGitRecordGet)
	r.Register("iteration.git.record.list", a.handleGitRecordList)
	r.Register("iteration.git.record.verify", a.handleGitRecordVerify)
}

func mapC4bError(err error) error {
	switch {
	case errors.Is(err, domain.ErrNotFound),
		errors.Is(err, domain.ErrInvalidInput),
		errors.Is(err, gitrecord.ErrInvalidInput):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	case errors.Is(err, gitrecord.ErrWorkspaceUnavailable),
		errors.Is(err, gitrecord.ErrGitCommandFailed):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	default:
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
}

// GitRecordManager returns the singleton gitrecord.Manager bound to this App's store and workspace client.
func (a *App) GitRecordManager() (*gitrecord.Manager, error) {
	a.mu.RLock()
	if a.gitRec != nil {
		mgr := a.gitRec
		a.mu.RUnlock()
		return mgr, nil
	}
	a.mu.RUnlock()

	a.mu.Lock()
	defer a.mu.Unlock()
	if a.gitRec != nil {
		return a.gitRec, nil
	}
	if a.store == nil {
		if a.initE != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, a.initE.Error(), nil)
		}
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, ErrStoreNotReady.Error(), nil)
	}
	a.gitRec = gitrecord.NewManager(a.store, a.ws)
	return a.gitRec, nil
}

func (a *App) handleGitScopeSet(ctx context.Context, raw json.RawMessage) (any, error) {
	var in gitrecord.ScopePolicy
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid git scope policy params", nil)
	}
	mgr, err := a.GitRecordManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.SetScopePolicy(ctx, in)
	if err != nil {
		return nil, mapC4bError(err)
	}
	return res, nil
}

func (a *App) handleGitScopeGet(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
		TaskID      string `json:"taskId,omitempty"`
		Effective   bool   `json:"effective,omitempty"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	mgr, err := a.GitRecordManager()
	if err != nil {
		return nil, err
	}
	if in.Effective {
		pol, err := mgr.ResolveEffectivePolicy(ctx, in.IterationID, in.TaskID)
		if err != nil {
			return nil, mapC4bError(err)
		}
		return map[string]any{"found": true, "policy": pol}, nil
	}
	pol, found, err := mgr.GetScopePolicy(ctx, in.IterationID, in.TaskID)
	if err != nil {
		return nil, mapC4bError(err)
	}
	return map[string]any{"found": found, "policy": pol}, nil
}

func (a *App) handleGitRecordCapture(ctx context.Context, raw json.RawMessage) (any, error) {
	var in gitrecord.CaptureInput
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid git record capture params", nil)
	}
	mgr, err := a.GitRecordManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.Capture(ctx, in)
	if err != nil {
		return nil, mapC4bError(err)
	}
	return res, nil
}

func (a *App) handleGitRecordGet(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
		TaskID      string `json:"taskId"`
		AttemptNo   int    `json:"attemptNo,omitempty"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" || in.TaskID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId and taskId are required", nil)
	}
	mgr, err := a.GitRecordManager()
	if err != nil {
		return nil, err
	}
	if in.AttemptNo > 0 {
		rec, err := mgr.Get(ctx, in.IterationID, in.TaskID, in.AttemptNo)
		if err != nil {
			return nil, mapC4bError(err)
		}
		return rec, nil
	}
	rec, err := mgr.GetLatestByTask(ctx, in.IterationID, in.TaskID)
	if err != nil {
		return nil, mapC4bError(err)
	}
	return rec, nil
}

func (a *App) handleGitRecordList(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
		TaskID      string `json:"taskId,omitempty"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	mgr, err := a.GitRecordManager()
	if err != nil {
		return nil, err
	}
	items, err := mgr.List(ctx, in.IterationID, in.TaskID)
	if err != nil {
		return nil, mapC4bError(err)
	}
	return map[string]any{"records": items}, nil
}

func (a *App) handleGitRecordVerify(ctx context.Context, raw json.RawMessage) (any, error) {
	var in gitrecord.VerifyInput
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid git record verify params", nil)
	}
	mgr, err := a.GitRecordManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.VerifyForMerge(ctx, in)
	if err != nil {
		return nil, mapC4bError(err)
	}
	return res, nil
}
