package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/execution"
	"github.com/noir017/fleetherd/plugins/iteration/internal/recovery"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func registerC5aModules(r *Registry, a *App) {
	r.Register("iteration.recovery.handle-failure", a.handleRecoveryHandleFailure)
	r.Register("iteration.recovery.reconcile", a.handleRecoveryReconcile)
	r.Register("iteration.recovery.tick", a.handleRecoveryTick)
	r.Register("iteration.recovery.get", a.handleRecoveryGet)
	r.Register("iteration.recovery.health.list", a.handleRecoveryHealthList)
	r.Register("iteration.recovery.health.record", a.handleRecoveryHealthRecord)
	r.Register("iteration.recovery.audit.list", a.handleRecoveryAuditList)
}

func mapC5aError(err error) error {
	switch {
	case errors.Is(err, domain.ErrNotFound),
		errors.Is(err, domain.ErrInvalidInput),
		errors.Is(err, recovery.ErrInvalidInput):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	default:
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
}

type pluginTriggerScheduler struct {
	plugin *gatewayplugin.Plugin
}

func (s *pluginTriggerScheduler) ScheduleAt(ctx context.Context, key string, at time.Time, payload map[string]any) error {
	if s == nil || s.plugin == nil || !s.plugin.HasCapability(gatewayplugin.CapabilityTriggersManage) {
		return nil
	}
	_, err := s.plugin.UpsertTrigger(ctx, gatewayplugin.UpsertTriggerParams{
		OperationID: fmt.Sprintf("op-trigger:%s:%d", key, at.UnixMilli()),
		Key:         key,
		At:          at.UTC().Format(time.RFC3339),
		Payload:     payload,
	})
	return err
}

type executionDispatcher struct {
	app *App
}

func (d *executionDispatcher) Dispatch(ctx context.Context, req recovery.DispatchRequest) (recovery.DispatchResult, error) {
	execMgr, err := d.app.ExecutionManager()
	if err != nil {
		return recovery.DispatchResult{}, err
	}
	purpose := req.ResumeReason
	if req.HandoffBrief != "" {
		purpose = req.ResumeReason + "\n\n" + req.HandoffBrief
	}
	res, err := execMgr.StartAttempt(ctx, execution.StartAttemptRequest{
		IterationID: req.IterationID,
		TaskID:      req.TaskID,
		AgentID:     req.Candidate.AgentID,
		Model:       req.Candidate.Model,
		Thinking:    req.Candidate.Thinking,
		Cwd:         req.PreservedCwd,
		OperationID: req.OperationID,
		Purpose:     purpose,
		Actor:       "recovery",
	})
	if err != nil {
		return recovery.DispatchResult{}, err
	}
	return recovery.DispatchResult{
		AttemptNo: res.Session.AttemptNo,
		TopicID:   res.Session.TopicID,
		Replayed:  res.Replayed,
	}, nil
}

// RecoveryManager returns the singleton recovery.Manager wired to App stores and gateway clients.
func (a *App) RecoveryManager() (*recovery.Manager, error) {
	a.mu.RLock()
	if a.recovery != nil {
		mgr := a.recovery
		a.mu.RUnlock()
		return mgr, nil
	}
	a.mu.RUnlock()

	a.mu.Lock()
	defer a.mu.Unlock()
	if a.recovery != nil {
		return a.recovery, nil
	}
	if a.store == nil {
		if a.initE != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, a.initE.Error(), nil)
		}
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, ErrStoreNotReady.Error(), nil)
	}

	var ops recovery.OperationsClient
	var tr recovery.TriggerScheduler
	if a.plug != nil {
		ops = &recovery.PluginOperationsClient{Plugin: a.plug}
		tr = &pluginTriggerScheduler{plugin: a.plug}
	}
	var disp recovery.Dispatcher
	if a.topics != nil {
		disp = &executionDispatcher{app: a}
	}

	a.recovery = recovery.NewManager(recovery.Dependencies{
		Store:      a.store,
		Topics:     a.topics,
		Workspace:  a.ws,
		Operations: ops,
		Triggers:   tr,
		Dispatcher: disp,
		Now:        a.opts.Now,
	})
	return a.recovery, nil
}

func (a *App) handleRecoveryHandleFailure(ctx context.Context, raw json.RawMessage) (any, error) {
	var req struct {
		recovery.HandleFailureRequest
		ApprovedAgents []string `json:"approvedAgents,omitempty"`
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	}
	if len(req.ApprovedAgents) > 0 {
		req.HandleFailureRequest.ApprovedAgents = make(map[string]struct{}, len(req.ApprovedAgents))
		for _, id := range req.ApprovedAgents {
			req.HandleFailureRequest.ApprovedAgents[id] = struct{}{}
		}
	}
	mgr, err := a.RecoveryManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.HandleFailure(ctx, req.HandleFailureRequest)
	if err != nil {
		return nil, mapC5aError(err)
	}
	return res, nil
}

func (a *App) handleRecoveryReconcile(ctx context.Context, raw json.RawMessage) (any, error) {
	var req recovery.HandleFailureRequest
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	}
	mgr, err := a.RecoveryManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.ReconcileUnknownOutcome(ctx, req)
	if err != nil {
		return nil, mapC5aError(err)
	}
	return res, nil
}

func (a *App) handleRecoveryTick(ctx context.Context, raw json.RawMessage) (any, error) {
	var req struct {
		IterationID    string   `json:"iterationId"`
		ApprovedAgents []string `json:"approvedAgents,omitempty"`
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	}
	var approved map[string]struct{}
	if len(req.ApprovedAgents) > 0 {
		approved = make(map[string]struct{}, len(req.ApprovedAgents))
		for _, id := range req.ApprovedAgents {
			approved[id] = struct{}{}
		}
	}
	mgr, err := a.RecoveryManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.TickRecovery(ctx, req.IterationID, approved)
	if err != nil {
		return nil, mapC5aError(err)
	}
	return res, nil
}

func (a *App) handleRecoveryGet(ctx context.Context, raw json.RawMessage) (any, error) {
	var req struct {
		IterationID string `json:"iterationId"`
		TaskID      string `json:"taskId"`
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	}
	st, err := a.Store()
	if err != nil {
		return nil, mapC5aError(err)
	}
	rec, err := st.GetTaskRecovery(ctx, req.IterationID, req.TaskID)
	if err != nil {
		return nil, mapC5aError(err)
	}
	return rec, nil
}

func (a *App) handleRecoveryHealthList(ctx context.Context, _ json.RawMessage) (any, error) {
	st, err := a.Store()
	if err != nil {
		return nil, mapC5aError(err)
	}
	items, err := st.ListAgentHealth(ctx)
	if err != nil {
		return nil, mapC5aError(err)
	}
	if items == nil {
		items = []store.AgentHealthRecord{}
	}
	return map[string]any{"items": items}, nil
}

func (a *App) handleRecoveryHealthRecord(ctx context.Context, raw json.RawMessage) (any, error) {
	var req recovery.HealthObservation
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	}
	mgr, err := a.RecoveryManager()
	if err != nil {
		return nil, err
	}
	rec, err := mgr.RecordAgentHealth(ctx, req)
	if err != nil {
		return nil, mapC5aError(err)
	}
	return rec, nil
}

func (a *App) handleRecoveryAuditList(ctx context.Context, raw json.RawMessage) (any, error) {
	var req struct {
		IterationID string `json:"iterationId"`
		TaskID      string `json:"taskId,omitempty"`
		Limit       int    `json:"limit,omitempty"`
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	}
	st, err := a.Store()
	if err != nil {
		return nil, mapC5aError(err)
	}
	items, err := st.ListRecoveryAudit(ctx, req.IterationID, req.TaskID)
	if err != nil {
		return nil, mapC5aError(err)
	}
	if req.Limit > 0 && len(items) > req.Limit {
		items = items[:req.Limit]
	}
	if items == nil {
		items = []store.RecoveryAuditEntry{}
	}
	return map[string]any{"items": items}, nil
}
