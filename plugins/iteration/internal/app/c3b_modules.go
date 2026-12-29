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
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/worktree"
)

func init() {
	registerModule("c3b", registerC3bModules)
}

func registerC3bModules(r *Registry, a *App) {
	r.UseCapabilities(
		gatewayplugin.CapabilityWorkspaceFiles,
		gatewayplugin.CapabilityWorkspaceExec,
		gatewayplugin.CapabilityTopicsManage,
		gatewayplugin.CapabilityGrantsScope,
		gatewayplugin.CapabilitySessionsActions,
		gatewayplugin.CapabilityEventsSubscribe,
	)
	r.Register("iteration.execution.start", a.handleExecutionStart)
	r.Register("iteration.execution.get", a.handleExecutionGet)
	r.Register("iteration.execution.list", a.handleExecutionList)
	r.Register("iteration.execution.reconcile", a.handleExecutionReconcile)
	r.RegisterSessionAction(execution.SubmitResultActionID, a.detachedAction(a.handleC3bSessionCall))
	r.RegisterEventSource(
		gatewayplugin.EventSourceGatewayTopics,
		gatewayplugin.CapabilityEventsSubscribe,
		gatewayplugin.CapabilityTopicsManage,
	)
	r.RegisterEventHandler("c3b.execution.topics", gatewayplugin.EventSourceGatewayTopics, OrderEventPrimary, a.handleC3bTopicEvent)
	r.RegisterGapHandler("c3b.execution.reconcile", OrderStartupReconcile, a.reconcileC3b)
	r.RegisterStartup("c3b.execution.reconcile", OrderStartupReconcile, func(ctx context.Context, p *gatewayplugin.Plugin) error {
		if !p.HasCapability(gatewayplugin.CapabilityEventsSubscribe) || !p.HasCapability(gatewayplugin.CapabilityTopicsManage) {
			return nil
		}
		return a.reconcileC3b(ctx)
	})
}

func (a *App) handleC3bTopicEvent(ctx context.Context, ev gatewayplugin.PluginEvent) (bool, error) {
	mgr, err := a.ExecutionManager()
	if err != nil {
		return false, err
	}
	if err := mgr.HandleTopicEvent(ctx, ev); err != nil {
		return false, err
	}
	return true, nil
}

func (a *App) reconcileC3b(ctx context.Context) error {
	mgr, err := a.ExecutionManager()
	if err != nil {
		return err
	}
	_, err = mgr.Reconcile(ctx)
	return err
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
	if v, ok := a.service("c3b.exec"); ok {
		return v.(*execution.Manager), nil
	}
	st, err := a.Store()
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	mem, _ := a.MemoryStore()
	ws, _ := a.WorkspaceClient()
	topics, _ := a.TopicsClient()
	var memMgr *itermemory.Manager
	if mem != nil {
		memMgr = itermemory.NewManager(st, mem)
	}
	var artMgr *artifacts.Manager
	var wtMgr *worktree.Manager
	if ws != nil {
		artMgr = artifacts.NewManager(st, ws)
		wtMgr = worktree.NewManager(st, ws)
	}
	opener, _ := a.SessionOpener()
	mgr := execution.NewManager(execution.Dependencies{
		Store:      st,
		Topics:     topics,
		Handoff:    handoff.NewManager(st, ws),
		Memory:     memMgr,
		Artifacts:  artMgr,
		Worktree:   wtMgr,
		Workspace:  a.executionWorkspaceAdapter(),
		OnFinished: a.onExecutionAttemptFinished,
		Sessions:   opener,
		OnOpened:   a.onSessionOpened,
	})
	return a.setService("c3b.exec", mgr).(*execution.Manager), nil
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
	if res.Session.State == store.SessionStateFailed && res.Session.TopicID == "" {
		msg := res.Session.OutcomeReason
		if st, stErr := a.Store(); stErr == nil {
			if _, text, fErr := st.GetAttemptFailure(ctx, in.IterationID, in.TaskID, res.Session.AttemptNo); fErr == nil && text != "" {
				msg = text
			}
		}
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, msg, nil)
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
