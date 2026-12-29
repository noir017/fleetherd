package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/execution"
	"github.com/noir017/fleetherd/plugins/iteration/internal/recovery"
	"github.com/noir017/fleetherd/plugins/iteration/internal/roles"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/verification"
)

func init() {
	registerModule("c5a", registerC5aModules)
}

func registerC5aModules(r *Registry, a *App) {
	r.UseCapabilities(
		gatewayplugin.CapabilityWorkspaceFiles,
		gatewayplugin.CapabilityWorkspaceExec,
		gatewayplugin.CapabilityTopicsManage,
		gatewayplugin.CapabilityTriggersManage,
		gatewayplugin.CapabilityEventsSubscribe,
		"operations.query",
	)
	r.Register("iteration.recovery.handle-failure", a.handleRecoveryHandleFailure)
	r.Register("iteration.recovery.reconcile", a.handleRecoveryReconcile)
	r.Register("iteration.recovery.tick", a.handleRecoveryTick)
	r.Register("iteration.recovery.get", a.handleRecoveryGet)
	r.Register("iteration.recovery.health.list", a.handleRecoveryHealthList)
	r.Register("iteration.recovery.health.record", a.handleRecoveryHealthRecord)
	r.Register("iteration.recovery.audit.list", a.handleRecoveryAuditList)
	r.RegisterEventSource(
		gatewayplugin.TriggersEventSource,
		gatewayplugin.CapabilityEventsSubscribe,
		gatewayplugin.CapabilityTriggersManage,
	)
	r.RegisterEventHandler("c5a.recovery.triggers", gatewayplugin.TriggersEventSource, OrderEventPrimary, a.handleC5aTriggerEvent)
}

func (a *App) handleC5aTriggerEvent(ctx context.Context, ev gatewayplugin.PluginEvent) (bool, error) {
	if ev.Type != gatewayplugin.TriggerEventFired {
		return false, nil
	}
	var data gatewayplugin.TriggerFiredEventData
	if err := json.Unmarshal(ev.Data, &data); err != nil {
		return false, nil
	}
	if !strings.HasPrefix(data.Key, "recovery:") {
		return false, nil
	}
	recMgr, err := a.RecoveryManager()
	if err != nil {
		return false, nil
	}
	if _, err := recMgr.HandleTriggerFired(ctx, data); err != nil {
		return false, nil
	}
	return true, nil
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
	st, _ := d.app.Store()
	var cfg store.DispatchConfig
	if st != nil {
		cfg, _, _ = st.GetDispatchConfig(ctx, req.IterationID)
	}
	if req.Candidate.Role == domain.RoleReviewer {
		vMgr, err := d.app.VerificationManager()
		if err != nil {
			return recovery.DispatchResult{}, err
		}
		grant := st.ResolveIterationGrant(ctx, req.IterationID, cfg.GrantID, cfg.ScopeID, verification.DefaultVerificationPurpose)
		attemptNo := 0
		cwd := strings.TrimSpace(req.PreservedCwd)
		host := grant.Host
		if st != nil {
			if task, tErr := st.GetTask(ctx, req.IterationID, req.TaskID); tErr == nil && task.CurrentAttempt > 0 {
				attemptNo = task.CurrentAttempt
			}
			if attemptNo > 0 {
				if sess, sErr := st.GetAttemptSession(ctx, req.IterationID, req.TaskID, attemptNo); sErr == nil {
					if cwd == "" {
						cwd = strings.TrimSpace(sess.Cwd)
					}
					if strings.TrimSpace(sess.Host) != "" {
						host = strings.TrimSpace(sess.Host)
					}
				}
			}
		}
		if cwd == "" {
			cwd = grant.Cwd
		}
		res, err := vMgr.StartVerification(ctx, verification.StartVerificationRequest{
			IterationID:   req.IterationID,
			TaskID:        req.TaskID,
			AttemptNo:     attemptNo,
			AgentID:       req.Candidate.AgentID,
			Model:         req.Candidate.Model,
			Thinking:      req.Candidate.Thinking,
			Host:          host,
			Cwd:           cwd,
			GrantID:       grant.GrantID,
			ScopeID:       grant.ScopeID,
			Purpose:       grant.Purpose,
			ParentTopicID: grant.ParentTopicID,
			Platform:      grant.Platform,
			Channel:       grant.Channel,
			OperationID:   req.OperationID,
			Actor:         "recovery",
		})
		if err != nil {
			return recovery.DispatchResult{}, err
		}
		if res.Run == nil {
			return recovery.DispatchResult{Replayed: res.Replayed}, nil
		}
		return recovery.DispatchResult{
			AttemptNo: res.Run.VerificationNo,
			TopicID:   res.Run.TopicID,
			Replayed:  res.Replayed,
		}, nil
	}
	execMgr, err := d.app.ExecutionManager()
	if err != nil {
		return recovery.DispatchResult{}, err
	}
	grant := st.ResolveIterationGrant(ctx, req.IterationID, cfg.GrantID, cfg.ScopeID, "work")
	if grant.Purpose == "" {
		grant.Purpose = "work"
	}
	extraBrief := strings.TrimSpace(req.HandoffBrief)
	if reason := strings.TrimSpace(req.ResumeReason); reason != "" {
		if extraBrief != "" {
			extraBrief = "Recovery reason: " + reason + "\n\n" + extraBrief
		} else {
			extraBrief = "Recovery reason: " + reason
		}
	}
	cwd := strings.TrimSpace(req.PreservedCwd)
	useWorktree := cfg.UseWorktree
	if cwd == "" {
		cwd = grant.Cwd
	}
	res, err := execMgr.StartAttempt(ctx, execution.StartAttemptRequest{
		IterationID:    req.IterationID,
		TaskID:         req.TaskID,
		AgentID:        req.Candidate.AgentID,
		Model:          req.Candidate.Model,
		Thinking:       req.Candidate.Thinking,
		Host:           grant.Host,
		Cwd:            cwd,
		RepoRoot:       cfg.RepoRoot,
		BaseRef:        cfg.BaseRef,
		UseWorktree:    useWorktree,
		GrantID:        grant.GrantID,
		ScopeID:        grant.ScopeID,
		Purpose:        grant.Purpose,
		ParentTopicID:  grant.ParentTopicID,
		Platform:       grant.Platform,
		Channel:        grant.Channel,
		ExtraBrief:     extraBrief,
		MaxReminders:   cfg.MaxReminders,
		MaxPromptRunes: cfg.MaxPromptRunes,
		OperationID:    req.OperationID,
		Actor:          "recovery",
	})
	if err != nil {
		return recovery.DispatchResult{}, err
	}
	if st, stErr := d.app.Store(); stErr == nil {
		_, _ = st.SyncDispatchClaimForRecovery(ctx, store.RecoveryClaimSyncInput{
			IterationID: req.IterationID,
			TaskID:      req.TaskID,
			AgentID:     req.Candidate.AgentID,
			Model:       req.Candidate.Model,
			Thinking:    req.Candidate.Thinking,
			AttemptNo:   res.Session.AttemptNo,
			TopicID:     res.Session.TopicID,
			OperationID: req.OperationID,
			Actor:       "recovery",
		})
	}
	return recovery.DispatchResult{
		AttemptNo: res.Session.AttemptNo,
		TopicID:   res.Session.TopicID,
		Replayed:  res.Replayed,
	}, nil
}

func (a *App) agentAvailabilityStates(ctx context.Context, _ string) (map[string]roles.AgentAvailability, error) {
	st, err := a.Store()
	if err != nil {
		return nil, err
	}
	records, err := st.ListAgentHealth(ctx)
	if err != nil {
		return nil, err
	}
	nowMs := time.Now().UnixMilli()
	if a.opts.Now != nil {
		nowMs = a.opts.Now().UnixMilli()
	}
	out := make(map[string]roles.AgentAvailability, len(records))
	for _, rec := range records {
		if rec.CooldownUntil > 0 && rec.CooldownUntil <= nowMs {
			continue
		}
		status := roles.AgentStatus(rec.Status)
		switch status {
		case roles.AgentQuotaExhausted, roles.AgentUnavailable, roles.AgentBusy:
			out[rec.AgentID] = roles.AgentAvailability{
				Status: status,
				Reason: rec.Reason,
			}
		}
	}
	return out, nil
}

func failureSignalFromExecution(ev execution.AttemptFinishedEvent) recovery.FailureSignal {
	reason := strings.TrimSpace(ev.TurnFailureReason)
	outcome := strings.TrimSpace(ev.OutcomeReason)
	errMsg := strings.TrimSpace(ev.ErrorMessage)
	if errMsg == "" {
		errMsg = outcome
	}
	if reason == "" {
		switch outcome {
		case "terminated_by_human", "turn_stopped":
			reason = "stopped"
		case "limit", "startup", "preLaunch", "prelaunch", "access", "connection", "service", "hung", "provider", "restart":
			reason = outcome
		default:
			if strings.HasPrefix(outcome, "open_failed") {
				reason = "preLaunch"
			}
		}
	}
	return recovery.FailureSignal{
		TurnFailureReason: reason,
		ErrorMessage:      errMsg,
	}
}

func (a *App) onExecutionFailedForRecovery(ctx context.Context, ev execution.AttemptFinishedEvent) {
	if ev.State != store.SessionStateFailed {
		return
	}
	mgr, err := a.RecoveryManager()
	if err != nil {
		return
	}
	if _, err := mgr.HandleFailure(ctx, recovery.HandleFailureRequest{
		IterationID: ev.IterationID,
		TaskID:      ev.TaskID,
		AttemptNo:   ev.AttemptNo,
		AgentID:     ev.AgentID,
		Role:        domain.RoleWorker,
		TopicID:     ev.TopicID,
		Signal:      failureSignalFromExecution(ev),
		Actor:       "execution",
	}); err != nil {
		_, _ = fmt.Fprintf(a.logger, "[iteration] recovery for failed execution (%s/%s#a%d) failed: %v\n",
			ev.IterationID, ev.TaskID, ev.AttemptNo, err)
	}
}

func failureSignalFromVerification(ev verification.VerificationCompletedEvent) recovery.FailureSignal {
	reason := strings.TrimSpace(ev.TurnFailureReason)
	outcome := strings.TrimSpace(ev.OutcomeReason)
	if reason == "" {
		switch outcome {
		case "terminated_by_human", "turn_stopped":
			reason = "stopped"
		case "limit", "startup", "preLaunch", "prelaunch", "access", "connection", "service", "hung", "provider", "restart":
			reason = outcome
		default:
			if strings.HasPrefix(outcome, "open_failed:") {
				reason = "preLaunch"
			}
		}
	}
	return recovery.FailureSignal{
		TurnFailureReason: reason,
		ErrorMessage:      outcome,
	}
}

func (a *App) onVerificationFailedForRecovery(ctx context.Context, ev verification.VerificationCompletedEvent) {
	if ev.Outcome != store.VerificationFailed {
		return
	}
	mgr, err := a.RecoveryManager()
	if err != nil {
		return
	}
	if _, err := mgr.HandleFailure(ctx, recovery.HandleFailureRequest{
		IterationID: ev.IterationID,
		TaskID:      ev.TaskID,
		AttemptNo:   ev.VerificationNo,
		AgentID:     ev.AgentID,
		Role:        domain.RoleReviewer,
		TopicID:     ev.TopicID,
		Signal:      failureSignalFromVerification(ev),
		Actor:       "verification",
	}); err != nil {
		_, _ = fmt.Fprintf(a.logger, "[iteration] recovery for failed verification (%s/%s#v%d) failed: %v\n",
			ev.IterationID, ev.TaskID, ev.VerificationNo, err)
	}
}

// RecoveryManager returns the singleton recovery.Manager wired to App stores and gateway clients.
func (a *App) RecoveryManager() (*recovery.Manager, error) {
	if v, ok := a.service("c5a.recovery"); ok {
		return v.(*recovery.Manager), nil
	}
	st, err := a.Store()
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	plug := a.Plugin()
	ws, _ := a.WorkspaceClient()
	topics, _ := a.TopicsClient()
	var ops recovery.OperationsClient
	var tr recovery.TriggerScheduler
	if plug != nil {
		ops = &recovery.PluginOperationsClient{Plugin: plug}
		tr = &pluginTriggerScheduler{plugin: plug}
	}
	var disp recovery.Dispatcher
	if topics != nil {
		disp = &executionDispatcher{app: a}
	}

	mgr := recovery.NewManager(recovery.Dependencies{
		Store:      st,
		Topics:     topics,
		Workspace:  ws,
		Operations: ops,
		Health:     &appLimitsHealthProbe{app: a},
		Triggers:   tr,
		Dispatcher: disp,
		Now:        a.opts.Now,
	})
	return a.setService("c5a.recovery", mgr).(*recovery.Manager), nil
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
	if len(res.ResumedTasks) > 0 || res.ProbeChecksRun > 0 {
		a.triggerAutoWake(req.IterationID, "recovery_tick")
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
	if roles.AgentStatus(rec.Status) == roles.AgentAvailable {
		if st, sErr := a.Store(); sErr == nil {
			if runningIDs, lErr := st.ListIterationIDsByStatus(ctx, domain.IterationRunning); lErr == nil {
				for _, iterID := range runningIDs {
					_, _ = mgr.TickRecovery(ctx, iterID, nil)
				}
			}
		}
		a.triggerAutoWakeAllRunning("agent_health_recovered")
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
