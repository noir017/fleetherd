package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/acceptance"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/execution"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planreview"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/verification"
)

func init() {
	registerModule("c3c", registerC3cModules)
}

func registerC3cModules(r *Registry, a *App) {
	r.Register("iteration.scheduler.config.set", a.handleSchedulerConfigSet)
	r.Register("iteration.scheduler.config.get", a.handleSchedulerConfigGet)
	r.Register("iteration.scheduler.wake", a.handleSchedulerWake)
	r.Register("iteration.scheduler.status", a.handleSchedulerStatus)
	r.Register("iteration.scheduler.recover", a.handleSchedulerRecover)
	r.Register("iteration.scheduler.lease.acquire", a.handleSchedulerLeaseAcquire)
	r.Register("iteration.scheduler.lease.renew", a.handleSchedulerLeaseRenew)
	r.Register("iteration.scheduler.lease.release", a.handleSchedulerLeaseRelease)
	r.Register("iteration.scheduler.lease.get", a.handleSchedulerLeaseGet)
	r.RegisterStartup("c3c.scheduler.recover", OrderStartupRecover, func(ctx context.Context, p *gatewayplugin.Plugin) error {
		if !p.HasCapability(gatewayplugin.CapabilityEventsSubscribe) || !p.HasCapability(gatewayplugin.CapabilityTopicsManage) {
			return nil
		}
		mgr, err := a.SchedulerManager()
		if err != nil {
			return err
		}
		_, err = mgr.Recover(ctx)
		return err
	})
}

func mapC3cError(err error) error {
	switch {
	case errors.Is(err, domain.ErrNotFound),
		errors.Is(err, domain.ErrInvalidInput),
		errors.Is(err, scheduler.ErrInvalidInput):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	case errors.Is(err, store.ErrPlannerLeaseHeld):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), json.RawMessage(`{"code":"planner_lease_held"}`))
	case errors.Is(err, store.ErrPlannerLeaseLost):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), json.RawMessage(`{"code":"planner_lease_lost"}`))
	case errors.Is(err, scheduler.ErrExecutionUnavailable):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	default:
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
}

// SchedulerManager returns the singleton scheduler.Manager wired to this App's store,
// plan review manager, and execution manager.
func (a *App) SchedulerManager() (*scheduler.Manager, error) {
	if v, ok := a.service("c3c.sched"); ok {
		return v.(*scheduler.Manager), nil
	}
	execMgr, err := a.ExecutionManager()
	if err != nil {
		return nil, err
	}
	st, err := a.Store()
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	mgr := scheduler.NewManager(scheduler.Dependencies{
		Store:                  st,
		PlanReview:             planreview.NewManager(st),
		Starter:                execMgr,
		Availability:           scheduler.AgentAvailabilityFunc(a.agentAvailabilityStates),
		OnTaskAttemptSucceeded: a.onTaskAttemptSucceeded,
	})
	return a.setService("c3c.sched", mgr).(*scheduler.Manager), nil
}

func (a *App) onTaskAttemptSucceeded(ctx context.Context, _ domain.Iteration, ev execution.AttemptFinishedEvent) (domain.TaskStatus, string) {
	vMgr, err := a.VerificationManager()
	if err != nil {
		return "", ""
	}
	eval, err := vMgr.EvaluateTaskPolicy(ctx, ev.IterationID, ev.TaskID)
	if err != nil {
		return "", ""
	}
	switch eval.Action {
	case verification.ActionWaive:
		return domain.TaskPendingAccept, "verification_waived"
	case verification.ActionPendingManager:
		return domain.TaskVerifying, "pending_verification_decision"
	default:
		return domain.TaskVerifying, ""
	}
}

func (a *App) onExecutionAttemptFinished(ctx context.Context, ev execution.AttemptFinishedEvent) {
	mgr, err := a.SchedulerManager()
	if err != nil {
		return
	}
	if _, err := mgr.HandleAttemptFinished(ctx, ev); err != nil {
		_, _ = fmt.Fprintf(a.logger, "[iteration] scheduler backfill after attempt finish (%s/%s#%d) failed: %v\n",
			ev.IterationID, ev.TaskID, ev.AttemptNo, err)
		return
	}
	if ev.State == store.SessionStateSucceeded {
		a.advanceAfterAttemptSucceeded(ctx, ev)
	}
}

func (a *App) advanceAfterAttemptSucceeded(ctx context.Context, ev execution.AttemptFinishedEvent) {
	st, err := a.Store()
	if err != nil {
		return
	}
	it, err := st.GetIteration(ctx, ev.IterationID)
	if err != nil || it.Status != domain.IterationRunning {
		return
	}
	task, err := st.GetTask(ctx, ev.IterationID, ev.TaskID)
	if err != nil {
		return
	}
	switch task.Status {
	case domain.TaskVerifying:
		if task.WaitReason != "" {
			return
		}
		vMgr, err := a.VerificationManager()
		if err != nil || vMgr == nil {
			return
		}
		cfg, _, _ := st.GetDispatchConfig(ctx, ev.IterationID)
		cwd := cfg.Cwd
		host := cfg.Host
		if sess, sErr := st.GetAttemptSession(ctx, ev.IterationID, ev.TaskID, ev.AttemptNo); sErr == nil {
			if sess.Cwd != "" {
				cwd = sess.Cwd
			}
			if sess.Host != "" {
				host = sess.Host
			}
		}
		if _, err := vMgr.StartVerification(ctx, verification.StartVerificationRequest{
			IterationID:   ev.IterationID,
			TaskID:        ev.TaskID,
			AttemptNo:     ev.AttemptNo,
			Host:          host,
			Cwd:           cwd,
			GrantID:       cfg.GrantID,
			ScopeID:       cfg.ScopeID,
			ParentTopicID: cfg.ParentTopicID,
			Platform:      cfg.Platform,
			Channel:       cfg.Channel,
		}); err != nil {
			_, _ = fmt.Fprintf(a.logger, "[iteration] start verification after attempt (%s/%s#%d) failed: %v\n",
				ev.IterationID, ev.TaskID, ev.AttemptNo, err)
		}
	case domain.TaskPendingAccept:
		_, _ = a.LandingManager()
		accMgr, err := a.AcceptanceManager()
		if err != nil || accMgr == nil {
			return
		}
		if _, err := accMgr.ProcessTask(ctx, acceptance.ProcessRequest{
			IterationID: ev.IterationID,
			TaskID:      ev.TaskID,
			EventID:     fmt.Sprintf("auto-accept:%s:%s:a%d", ev.IterationID, ev.TaskID, ev.AttemptNo),
		}); err != nil {
			_, _ = fmt.Fprintf(a.logger, "[iteration] process acceptance after attempt (%s/%s#%d) failed: %v\n",
				ev.IterationID, ev.TaskID, ev.AttemptNo, err)
		}
	}
}

func (a *App) handleSchedulerConfigSet(ctx context.Context, raw json.RawMessage) (any, error) {
	var in store.DispatchConfig
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid scheduler config params", nil)
	}
	mgr, err := a.SchedulerManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.SaveDispatchConfig(ctx, in)
	if err != nil {
		return nil, mapC3cError(err)
	}
	return res, nil
}

func (a *App) handleSchedulerConfigGet(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	mgr, err := a.SchedulerManager()
	if err != nil {
		return nil, err
	}
	cfg, found, err := mgr.GetDispatchConfig(ctx, in.IterationID)
	if err != nil {
		return nil, mapC3cError(err)
	}
	return map[string]any{"found": found, "config": cfg}, nil
}

func (a *App) handleSchedulerWake(ctx context.Context, raw json.RawMessage) (any, error) {
	var in scheduler.WakeRequest
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid scheduler wake params", nil)
	}
	mgr, err := a.SchedulerManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.Wake(ctx, in)
	if err != nil {
		return nil, mapC3cError(err)
	}
	return res, nil
}

func (a *App) handleSchedulerStatus(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	mgr, err := a.SchedulerManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.Status(ctx, in.IterationID)
	if err != nil {
		return nil, mapC3cError(err)
	}
	return res, nil
}

func (a *App) handleSchedulerRecover(ctx context.Context, _ json.RawMessage) (any, error) {
	mgr, err := a.SchedulerManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.Recover(ctx)
	if err != nil {
		return nil, mapC3cError(err)
	}
	return res, nil
}

func (a *App) handleSchedulerLeaseAcquire(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
		SessionID   string `json:"sessionId"`
		TTLMs       int64  `json:"ttlMs,omitempty"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid lease acquire params", nil)
	}
	mgr, err := a.SchedulerManager()
	if err != nil {
		return nil, err
	}
	ttl := time.Duration(in.TTLMs) * time.Millisecond
	res, err := mgr.AcquirePlannerLease(ctx, in.IterationID, in.SessionID, ttl)
	if err != nil {
		return nil, mapC3cError(err)
	}
	return res, nil
}

func (a *App) handleSchedulerLeaseRenew(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
		SessionID   string `json:"sessionId"`
		Token       string `json:"token"`
		TTLMs       int64  `json:"ttlMs,omitempty"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid lease renew params", nil)
	}
	mgr, err := a.SchedulerManager()
	if err != nil {
		return nil, err
	}
	ttl := time.Duration(in.TTLMs) * time.Millisecond
	res, err := mgr.RenewPlannerLease(ctx, in.IterationID, in.SessionID, in.Token, ttl)
	if err != nil {
		return nil, mapC3cError(err)
	}
	return res, nil
}

func (a *App) handleSchedulerLeaseRelease(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
		SessionID   string `json:"sessionId"`
		Token       string `json:"token"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid lease release params", nil)
	}
	mgr, err := a.SchedulerManager()
	if err != nil {
		return nil, err
	}
	released, err := mgr.ReleasePlannerLease(ctx, in.IterationID, in.SessionID, in.Token)
	if err != nil {
		return nil, mapC3cError(err)
	}
	return map[string]any{"released": released}, nil
}

func (a *App) handleSchedulerLeaseGet(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	mgr, err := a.SchedulerManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.GetPlannerLease(ctx, in.IterationID)
	if err != nil {
		return nil, mapC3cError(err)
	}
	return res, nil
}
