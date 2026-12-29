package app

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/execution"
	"github.com/noir017/fleetherd/plugins/iteration/internal/reconcile"
	"github.com/noir017/fleetherd/plugins/iteration/internal/recovery"
	"github.com/noir017/fleetherd/plugins/iteration/internal/rework"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
	"github.com/noir017/fleetherd/plugins/iteration/internal/session"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/verification"
)

func init() {
	registerSweep("r2.recovery", OrderSweepDue, sweepRecovery)
}

// sweepRecovery takes the retries, handovers and waits whose time has come. The times are in the database; a trigger of
// the gateway only has this run sooner.
func sweepRecovery(ctx context.Context, a *App, it domain.Iteration) error {
	mgr, err := a.RecoveryManager()
	if err != nil {
		return err
	}
	_, err = mgr.TickRecovery(ctx, it.ID, nil)
	return err
}

// SessionOpener opens every session of an iteration, and sends briefs again. Shared, because it asks one question for
// all: whether the iteration has the person's permission right now.
func (a *App) SessionOpener() (*session.Opener, error) {
	if v, ok := a.service("r2.opener"); ok {
		return v.(*session.Opener), nil
	}
	st, err := a.Store()
	if err != nil {
		return nil, err
	}
	topics, _ := a.TopicsClient()
	opener := session.NewOpener(st, topics, a.iterationAuthorized)
	opener.OnMisplaced(a.onMisplaced)
	return a.setService("r2.opener", opener).(*session.Opener), nil
}

// iterationAuthorized reports whether anything of the iteration may be begun right now.
func (a *App) iterationAuthorized(ctx context.Context, iterationID string) bool {
	st, err := a.Store()
	return err == nil && a.hasGrant(ctx, iterationID) && !a.pausedAll(ctx) && !a.leavesDirectory(ctx, st, iterationID)
}

func (a *App) hasGrant(ctx context.Context, iterationID string) bool {
	if a.Plugin() == nil && a.scopeGrantGetter() == nil {
		return true // no gateway to ask
	}
	st, err := a.Store()
	if err != nil {
		return false
	}
	_, _, ok := a.checkIterationScopeGrant(ctx, st, iterationID)
	return ok
}

// onSessionOpened pauses a session that was still opening when its iteration was paused at once.
func (a *App) onSessionOpened(ctx context.Context, iterationID string) {
	if mgr, err := a.LifecycleManager(); err == nil {
		a.logSweepError("pause late "+iterationID, mgr.PauseLate(ctx, iterationID))
	}
}

// Dispatch does one stage of a job again.
func (d *executionDispatcher) Dispatch(ctx context.Context, req recovery.DispatchRequest) (recovery.DispatchResult, error) {
	var res recovery.DispatchResult
	var err error
	switch req.Stage {
	case store.RecoveryStageReview:
		res, err = d.review(ctx, req)
	case store.RecoveryStageLand:
		res, err = d.land(ctx, req)
	default:
		res, err = d.work(ctx, req)
	}
	for _, notNow := range []error{
		scheduler.ErrNoSlot, verification.ErrNoSlot, session.ErrNotAuthorized, execution.ErrTopicsUnavailable, verification.ErrTopicsUnavailable,
	} {
		if errors.Is(err, notNow) {
			return res, fmt.Errorf("%w: %v", recovery.ErrNotNow, err)
		}
	}
	return res, err
}

func (d *executionDispatcher) work(ctx context.Context, req recovery.DispatchRequest) (recovery.DispatchResult, error) {
	st, err := d.app.Store()
	if err != nil {
		return recovery.DispatchResult{}, err
	}
	sched, err := d.app.SchedulerManager()
	if err != nil {
		return recovery.DispatchResult{}, err
	}
	cfg, _, err := st.GetDispatchConfig(ctx, req.IterationID)
	if err != nil {
		return recovery.DispatchResult{}, err
	}
	grant := st.ResolveIterationGrant(ctx, req.IterationID, cfg.GrantID, cfg.ScopeID, "work")
	if grant.Purpose == "" {
		grant.Purpose = "work"
	}
	cwd := strings.TrimSpace(req.PreservedCwd)
	if cwd == "" {
		cwd = grant.Cwd
	}
	brief := strings.TrimSpace(req.HandoffBrief)
	if reason := strings.TrimSpace(req.ResumeReason); reason != "" {
		brief = strings.TrimSpace("Recovery reason: " + reason + "\n\n" + brief)
	}
	res, err := sched.StartInSlot(ctx, execution.StartAttemptRequest{
		IterationID:    req.IterationID,
		TaskID:         req.TaskID,
		AgentID:        req.Candidate.AgentID,
		Model:          req.Candidate.Model,
		Thinking:       req.Candidate.Thinking,
		Host:           grant.Host,
		Cwd:            cwd,
		RepoRoot:       cfg.RepoRoot,
		BaseRef:        cfg.BaseRef,
		UseWorktree:    cfg.UseWorktree,
		GrantID:        grant.GrantID,
		ScopeID:        grant.ScopeID,
		Purpose:        grant.Purpose,
		ParentTopicID:  grant.ParentTopicID,
		Platform:       grant.Platform,
		Channel:        grant.Channel,
		ExtraBrief:     brief,
		MaxReminders:   cfg.MaxReminders,
		MaxPromptRunes: cfg.MaxPromptRunes,
		OperationID:    req.OperationID,
		Actor:          "recovery",
	})
	if err != nil {
		return recovery.DispatchResult{}, err
	}
	return recovery.DispatchResult{AttemptNo: res.Session.AttemptNo, TopicID: res.Session.TopicID, Replayed: res.Replayed}, nil
}

func (d *executionDispatcher) review(ctx context.Context, req recovery.DispatchRequest) (recovery.DispatchResult, error) {
	coord, err := d.app.ReconcileCoordinator()
	if err != nil {
		return recovery.DispatchResult{}, err
	}
	run, err := coord.VerifyAgain(ctx, req.IterationID, req.TaskID, req.Candidate, req.OperationID)
	return recovery.DispatchResult{AttemptNo: run.VerificationNo, TopicID: run.TopicID}, err
}

// land clears the failed landing away and has the coordinator land the task again: that may take minutes.
func (d *executionDispatcher) land(ctx context.Context, req recovery.DispatchRequest) (recovery.DispatchResult, error) {
	st, err := d.app.Store()
	if err != nil {
		return recovery.DispatchResult{}, err
	}
	rec, err := st.GetLatestAcceptanceRecord(ctx, req.IterationID, req.TaskID)
	if err != nil {
		return recovery.DispatchResult{}, err
	}
	if rec.Status == store.AcceptanceStatusLandingFailed {
		// The person's "accept" still holds: it was the landing that failed.
		if !strings.HasPrefix(rec.DecidedBy, "system:") {
			accept := store.HumanAccept{
				IterationID: rec.IterationID, TaskID: rec.TaskID, AttemptNo: rec.AttemptNo, ManifestHash: rec.ArtifactManifestHash, Actor: rec.DecidedBy,
				Reason: rec.HumanReason,
			}
			if rec.VerificationOutcome != store.VerificationPassed && rec.VerificationOutcome != store.VerificationWaived {
				accept.Override = true
				if accept.Reason == "" { // written down before the reason was kept
					accept.Reason = "accepted anyway; landing again"
				}
			}
			if err := st.PutHumanAccept(ctx, accept); err != nil {
				return recovery.DispatchResult{}, err
			}
		}
		if _, _, err := st.InvalidateAcceptanceRecord(ctx, rec.IterationID, rec.TaskID, rec.AcceptanceNo, "landing_again", "recovery", ""); err != nil {
			return recovery.DispatchResult{}, err
		}
	}
	d.app.nudgeTask(req.IterationID, req.TaskID)
	return recovery.DispatchResult{AttemptNo: rec.AcceptanceNo + 1}, nil
}

// reworkEscalator hands what recovery cannot mend to rework, the main agent or the person.
type reworkEscalator struct{ app *App }

func (e reworkEscalator) Escalate(ctx context.Context, in recovery.Escalation) (recovery.EscalationResult, error) {
	var none recovery.EscalationResult
	if in.Stage == store.RecoveryStageLand {
		return none, e.leaveLanding(ctx, in)
	}
	mgr, err := e.app.ReworkManager()
	if err != nil {
		return none, err
	}
	res, err := mgr.HandleTrigger(ctx, rework.TriggerInput{
		IterationID: in.IterationID,
		TaskID:      in.TaskID,
		TriggerKey:  fmt.Sprintf("failed-%s:%s:%s:%d", in.Stage, in.IterationID, in.TaskID, in.AttemptNo),
		Source:      rework.SourceExecutionFailed,
		AttemptNo:   in.AttemptNo,
		Summary:     in.Detail,
		Reason:      in.Reason,
		To:          in.To,
		WaitReason:  in.Code,
		Decision:    whatThePersonCanDo(in),
		Actor:       "recovery",
	})
	if errors.Is(err, scheduler.ErrNoSlot) || errors.Is(err, session.ErrNotAuthorized) {
		return none, fmt.Errorf("%w: %v", recovery.ErrNotNow, err)
	}
	if err != nil {
		return none, err
	}
	switch res.Action {
	case rework.ActionManagerLeaseHeld, rework.ActionIterationPaused:
		return none, recovery.ErrNotNow
	case rework.ActionRework:
		return recovery.EscalationResult{KeepSlot: true}, nil
	default:
		return none, nil
	}
}

// leaveLanding leaves the task to be accepted by the person: accepting it lands it again.
func (e reworkEscalator) leaveLanding(ctx context.Context, in recovery.Escalation) error {
	st, err := e.app.Store()
	if err != nil {
		return err
	}
	task, err := st.GetTask(ctx, in.IterationID, in.TaskID)
	if err != nil || task.Status != domain.TaskPendingAccept || task.WaitReason == in.Code {
		return err
	}
	_, err = st.UpdateTaskStatus(ctx, in.IterationID, in.TaskID, task.Version, domain.TaskPendingAccept, in.Code,
		fmt.Sprintf("evt-landing-left:%s:%s:%d", in.IterationID, in.TaskID, in.AttemptNo), "recovery")
	return err
}

func whatThePersonCanDo(in recovery.Escalation) string {
	switch in.Class {
	case recovery.ClassEnvironment:
		return "Please put this right on the machine, then have the task done again."
	case recovery.ClassCancelled:
		return "You stopped it. Have the task done again when you want it, or skip it."
	case recovery.ClassPermission:
		return "Allow it and have the task done again, or skip the task."
	case recovery.ClassNotAuthorized:
		return "Widen what this iteration may do, then have the task done again, or skip it."
	default:
		return "Please look at the error and decide: have it done again, change the task or its agents, or skip it."
	}
}

// failureSignal reads a failed session or landing as recovery understands it.
func failureSignal(f reconcile.FailedWork) recovery.FailureSignal {
	outcome := strings.TrimSpace(f.OutcomeReason)
	sig := recovery.FailureSignal{TurnFailureReason: strings.TrimSpace(f.TurnFailureReason), ErrorMessage: strings.TrimSpace(f.ErrorMessage)}
	if sig.ErrorMessage == "" {
		sig.ErrorMessage = outcome
	}
	switch outcome {
	case "worker_reported_failure":
		sig.ReportedByAgent = true
	case "missing_receipt_exhausted", "missing_verdict_exhausted":
		sig.NoResult = true
	case "turn_stopped", "topic_closed", "terminated_by_human":
		sig.TurnFailureReason = "stopped"
	}
	sig.Retryable = f.Retryable
	return sig
}

// askRecovery is asked by the coordinator about every worker or reviewer session that ended without a result, a worker's
// while its slot is still held, and about every landing that failed through no fault of the result.
func (a *App) askRecovery(ctx context.Context, f reconcile.FailedWork) (keepSlot bool, err error) {
	mgr, err := a.RecoveryManager()
	if err != nil {
		return false, err
	}
	req := recovery.HandleFailureRequest{
		IterationID: f.IterationID, TaskID: f.TaskID, AttemptNo: f.No, AgentID: f.AgentID, TopicID: f.TopicID,
		Stage: store.RecoveryStage(f.Stage), Role: domain.RoleWorker, Actor: "recovery", Signal: failureSignal(f),
	}
	if f.Stage == reconcile.StageReview {
		req.Role = domain.RoleReviewer
	}
	res, err := mgr.HandleFailure(ctx, req)
	if err != nil {
		return false, err
	}
	return res.KeepSlot, nil
}
