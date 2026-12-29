package app

import (
	"context"
	"encoding/json"
	"errors"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/artifacts"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/execution"
	"github.com/noir017/fleetherd/plugins/iteration/internal/handoff"
	"github.com/noir017/fleetherd/plugins/iteration/internal/itermemory"
	"github.com/noir017/fleetherd/plugins/iteration/internal/worktree"
)

func registerC3bModules(r *Registry, a *App) {
	r.Register("iteration.execution.start", a.handleExecutionStart)
	r.Register("iteration.execution.get", a.handleExecutionGet)
	r.Register("iteration.execution.list", a.handleExecutionList)
	r.Register("iteration.execution.reconcile", a.handleExecutionReconcile)
}

func mapC3bError(err error) error {
	switch {
	case errors.Is(err, domain.ErrNotFound),
		errors.Is(err, domain.ErrInvalidInput),
		errors.Is(err, execution.ErrInvalidInput),
		errors.Is(err, artifacts.ErrInvalidArtifact),
		errors.Is(err, worktree.ErrInvalidWorktreeInput):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	case errors.Is(err, execution.ErrSessionNotBound),
		errors.Is(err, execution.ErrAgentMismatch),
		errors.Is(err, execution.ErrSessionClosed),
		errors.Is(err, artifacts.ErrCrossIterationRef),
		errors.Is(err, worktree.ErrUnsafeWorktreePath):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodePermissionDenied, err.Error(), nil)
	case errors.Is(err, execution.ErrTopicsUnavailable):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	default:
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
}

// ExecutionManager returns the singleton execution.Manager bound to this App's initialized stores and clients.
func (a *App) ExecutionManager() (*execution.Manager, error) {
	a.mu.RLock()
	if a.exec != nil {
		mgr := a.exec
		a.mu.RUnlock()
		return mgr, nil
	}
	a.mu.RUnlock()

	a.mu.Lock()
	defer a.mu.Unlock()
	if a.exec != nil {
		return a.exec, nil
	}
	if a.store == nil {
		if a.initE != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, a.initE.Error(), nil)
		}
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, ErrStoreNotReady.Error(), nil)
	}
	var memMgr *itermemory.Manager
	if a.mem != nil {
		memMgr = itermemory.NewManager(a.store, a.mem)
	}
	var artMgr *artifacts.Manager
	var wtMgr *worktree.Manager
	if a.ws != nil {
		artMgr = artifacts.NewManager(a.store, a.ws)
		wtMgr = worktree.NewManager(a.store, a.ws)
	}
	a.exec = execution.NewManager(execution.Dependencies{
		Store:     a.store,
		Topics:    a.topics,
		Handoff:   handoff.NewManager(a.store, a.ws),
		Memory:    memMgr,
		Artifacts: artMgr,
		Worktree:  wtMgr,
		OnFinished: a.onExecutionAttemptFinished,
	})
	return a.exec, nil
}

func (a *App) handleC3bSessionCall(ctx context.Context, req *gatewayplugin.SessionCallRequest) (any, error) {
	mgr, err := a.ExecutionManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.HandleSubmitResult(ctx, req.Params, req.Context)
	if err != nil {
		return nil, mapC3bError(err)
	}
	return res, nil
}

func (a *App) handleExecutionStart(ctx context.Context, raw json.RawMessage) (any, error) {
	var in execution.StartAttemptRequest
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid execution start params", nil)
	}
	mgr, err := a.ExecutionManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.StartAttempt(ctx, in)
	if err != nil {
		return nil, mapC3bError(err)
	}
	return res, nil
}

func (a *App) handleExecutionGet(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
		TaskID      string `json:"taskId"`
		AttemptNo   int    `json:"attemptNo"`
		TopicID     string `json:"topicId"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid execution get params", nil)
	}
	mgr, err := a.ExecutionManager()
	if err != nil {
		return nil, err
	}
	if in.TopicID != "" {
		sess, err := mgr.GetByTopicID(ctx, in.TopicID)
		if err != nil {
			return nil, mapC3bError(err)
		}
		return sess, nil
	}
	if in.IterationID == "" || in.TaskID == "" || in.AttemptNo <= 0 {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "either topicId or (iterationId, taskId, attemptNo) is required", nil)
	}
	sess, err := mgr.GetAttemptSession(ctx, in.IterationID, in.TaskID, in.AttemptNo)
	if err != nil {
		return nil, mapC3bError(err)
	}
	return sess, nil
}

func (a *App) handleExecutionList(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
		TaskID      string `json:"taskId,omitempty"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	mgr, err := a.ExecutionManager()
	if err != nil {
		return nil, err
	}
	items, err := mgr.ListAttemptSessions(ctx, in.IterationID, in.TaskID)
	if err != nil {
		return nil, mapC3bError(err)
	}
	return map[string]any{"sessions": items}, nil
}

func (a *App) handleExecutionReconcile(ctx context.Context, _ json.RawMessage) (any, error) {
	mgr, err := a.ExecutionManager()
	if err != nil {
		return nil, err
	}
	report, err := mgr.Reconcile(ctx)
	if err != nil {
		return nil, mapC3bError(err)
	}
	return report, nil
}
