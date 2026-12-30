package recovery

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/roles"
	"github.com/noir017/fleetherd/plugins/iteration/internal/session"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/topicsclient"
	"github.com/noir017/fleetherd/plugins/iteration/internal/workspaceclient"
)

// Dependencies wires storage, gateway clients, and optional recovery hooks into Manager.
type Dependencies struct {
	Store      *store.Store
	Topics     topicsclient.Client
	Workspace  workspaceclient.Client
	Operations OperationsClient
	Health     HealthProbe
	Triggers   TriggerScheduler
	Dispatcher Dispatcher
	Escalator  Escalator
	// Authorized reports whether the iteration has the person's permission to work; nil means it always has.
	Authorized func(ctx context.Context, iterationID string) bool
	Policy     Policy
	Now        func() time.Time
}

// Manager decides what follows a failure (next.go has the table) and does it when its time comes. What it decided is in
// task_recovery_states before anything is started, so TickRecovery can take every step again after a crash.
type Manager struct {
	store      *store.Store
	topics     topicsclient.Client
	ws         workspaceclient.Client
	ops        OperationsClient
	health     HealthProbe
	triggers   TriggerScheduler
	dispatcher Dispatcher
	escalator  Escalator
	authorized func(ctx context.Context, iterationID string) bool
	policy     Policy
	now        func() time.Time

	mu       sync.Mutex
	starting map[string]struct{} // tasks being started by a live call
}

func NewManager(deps Dependencies) *Manager {
	nowFn := deps.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	authorized := deps.Authorized
	if authorized == nil {
		authorized = func(context.Context, string) bool { return true }
	}
	return &Manager{
		store:      deps.Store,
		topics:     deps.Topics,
		ws:         deps.Workspace,
		ops:        deps.Operations,
		health:     deps.Health,
		triggers:   deps.Triggers,
		dispatcher: deps.Dispatcher,
		escalator:  deps.Escalator,
		authorized: authorized,
		policy:     deps.Policy.normalized(),
		now:        nowFn,
		starting:   map[string]struct{}{},
	}
}

// SetHealthProbe attaches or replaces the read-only gateway HealthProbe at runtime.
func (m *Manager) SetHealthProbe(probe HealthProbe) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.health = probe
}

// decision is what HandleFailure settled on, and what is to be done about it once the lock is released.
type decision struct {
	res      *HandleFailureResult
	start    *domain.RoleCandidate
	escalate *Escalation
}

// HandleFailure settles what follows a failure, writes it down, and starts it when it is due at once. Told of the same
// failure again it gives the same answer and starts nothing twice.
func (m *Manager) HandleFailure(ctx context.Context, req HandleFailureRequest) (*HandleFailureResult, error) {
	if strings.TrimSpace(req.IterationID) == "" || strings.TrimSpace(req.TaskID) == "" {
		return nil, fmt.Errorf("%w: iterationId and taskId are required", ErrInvalidInput)
	}
	if req.Role == "" {
		req.Role = domain.RoleWorker
	}
	if req.Stage == "" {
		req.Stage = store.RecoveryStageWork
		if req.Role == domain.RoleReviewer {
			req.Stage = store.RecoveryStageReview
		}
	}
	if req.Actor == "" {
		req.Actor = "recovery"
	}

	// Everything that asks the gateway comes first; the decision itself only reads and writes the store.
	cls := classifyAt(req.Signal, m.now())
	var looked *ReconcileResult
	if cls.Class == ClassUnknownOutcome {
		r, err := m.ReconcileUnknownOutcome(ctx, req)
		if err != nil {
			return nil, err
		}
		looked = &r
	}
	// Refused with the permission in hand: it asks for more than was allowed. Refused because that permission had been
	// taken back is not that, though the person may have given a new one by now.
	outOfScope := cls.Class == ClassNotAuthorized && !req.Signal.NotAuthorized &&
		!strings.Contains(req.Signal.ErrorMessage, "revoked") &&
		!strings.Contains(req.Signal.ErrorMessage, session.ErrNotAuthorized.Error()) && m.authorized(ctx, req.IterationID)
	var snap SiteSnapshot
	if req.Stage == store.RecoveryStageWork {
		snap = m.InspectSite(ctx, req)
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	m.mu.Lock()
	d, err := m.decideLocked(ctx, req, cls, looked, outOfScope, snap)
	m.mu.Unlock()
	if err != nil {
		return nil, err
	}
	return m.carryOut(ctx, req, d)
}

func (m *Manager) decideLocked(
	ctx context.Context, req HandleFailureRequest, cls Classification, looked *ReconcileResult, outOfScope bool, snap SiteSnapshot,
) (decision, error) {
	it, err := m.store.GetIteration(ctx, req.IterationID)
	if err != nil {
		return decision{}, err
	}
	task, err := m.store.GetTask(ctx, req.IterationID, req.TaskID)
	if err != nil {
		return decision{}, err
	}
	rec, err := m.loadOrInitTaskRecovery(ctx, req.IterationID, req.TaskID)
	if err != nil {
		return decision{}, err
	}
	res := &HandleFailureResult{Classification: cls, Reconcile: looked, TaskStatus: task.Status, Recovery: rec}
	if it.Status == domain.IterationTerminated {
		res.Action, res.TaskStatus = "ignored_terminated", domain.TaskCancelled
		return decision{res: res}, nil
	}
	if over(task, req) {
		res.Action = "ignored_superseded"
		return decision{res: res}, nil
	}
	if d, ok := m.decidedLocked(rec, req, res); ok {
		return d, nil
	}

	if !continues(rec, req) {
		rec.RetryCount, rec.HandoffCount, rec.TriedAgentsJSON = 0, 0, "[]"
	}
	mergeLocked := req.Stage == store.RecoveryStageLand && cls.Reason == reasonLocked
	if req.Stage == store.RecoveryStageLand && mergeLocked != (rec.FailureReason == reasonLocked) {
		rec.RetryCount = 0 // the hour for a lock and the tries for anything else are not at each other's cost
	}
	rec.Stage = req.Stage
	if req.AttemptNo > 0 {
		rec.LastAttemptNo = req.AttemptNo
	}
	rec.LastAgentID = req.AgentID
	rec.LastError = req.Signal.ErrorMessage
	rec.OperationID = req.Signal.OperationID
	rec.ExternalEffectRisk = int(req.Signal.ExternalEffectRisk)
	rec.FailureClass, rec.FailureReason = string(cls.Class), cls.Reason
	rec.NextRetryAt, rec.ResumeToken = 0, ""
	if req.Stage == store.RecoveryStageWork {
		applySnapshotToRecord(&rec, snap)
		res.SiteSnapshot = &snap
	}

	class := cls.Class
	if looked != nil {
		done, err := m.settleUnknownLocked(ctx, task, &rec, req, *looked, res)
		if err != nil || done {
			return decision{res: res}, err
		}
		class = ClassTransient // looked into: it did not happen, so it is done again
	}
	plan := PlanFor(req.Stage, class)
	if mergeLocked {
		plan = plan.untilUnlocked()
	}
	code := ""
	if outOfScope {
		plan.Last, code = LastPerson, "waiting_human_out_of_scope"
	}

	rests := false
	if plan.Benched {
		f := AgentFailure{AgentID: req.AgentID, Job: jobOf(req), Signal: req.Signal}
		if f.Began, err = m.began(ctx, req); err != nil {
			return decision{}, err
		}
		shared := false
		if rests, shared, err = m.countLocked(ctx, f, plan); err != nil {
			return decision{}, err
		}
		if rests {
			if err := m.benchLocked(ctx, f); err != nil {
				return decision{}, err
			}
		}
		if shared && plan.Last != LastWait && !outOfScope {
			plan.Last = LastWait // the agent fails with whatever it gets: this job has nothing to do with it, and waits
		}
	}
	if rec.RetryCount < plan.Retries && !rests && !m.wentRound(ctx, rec) {
		return m.retryLocked(ctx, task, rec, req, plan, cls, res)
	}
	return m.nextLocked(ctx, task, rec, req, plan, cls, code, res)
}

// wentRound reports whether every candidate has had the job before and it has waited since: from then on each gets one try.
func (m *Manager) wentRound(ctx context.Context, rec store.TaskRecoveryRecord) bool {
	if rec.HandoffCount == 0 {
		return false
	}
	candidates, err := m.candidatesForStage(ctx, rec.IterationID, rec.Stage)
	return err == nil && rec.HandoffCount >= len(candidates)
}

// over reports whether the failed try no longer matters to the task.
func over(task domain.Task, req HandleFailureRequest) bool {
	switch task.Status {
	case domain.TaskAccepted, domain.TaskCancelled, domain.TaskSkipped:
		return true
	}
	return req.Stage == store.RecoveryStageWork && req.AttemptNo > 0 && task.CurrentAttempt > req.AttemptNo
}

// continues reports whether this failure is of the try that recovery itself started, so that the counts go on.
func continues(rec store.TaskRecoveryRecord, req HandleFailureRequest) bool {
	if rec.Stage != req.Stage || rec.State != store.RecoveryStateResumed && !rec.State.Waits() {
		return false
	}
	return req.AttemptNo == 0 || rec.LastAttemptNo == 0 || req.AttemptNo == rec.LastAttemptNo+1
}

// decidedLocked answers for a failure that has been settled before. What was settled and not yet done is done now.
func (m *Manager) decidedLocked(rec store.TaskRecoveryRecord, req HandleFailureRequest, res *HandleFailureResult) (decision, bool) {
	if req.AttemptNo == 0 || rec.Stage != req.Stage || rec.LastAttemptNo != req.AttemptNo {
		return decision{}, false
	}
	res.NextRetryAt = rec.NextRetryAt
	switch rec.State {
	case store.RecoveryStateResumed:
		res.Action, res.KeepSlot = "already_resumed", true
	case store.RecoveryStateBackoffWaiting, store.RecoveryStateWaitingCandidates, store.RecoveryStateWaitingAuthorization:
		res.Action = "already_" + string(rec.State)
	case store.RecoveryStateHandoffPending:
		res.Action = "handoff"
		return decision{res: res, start: &domain.RoleCandidate{}}, true
	case store.RecoveryStateWaitingHumanReconcile:
		res.Action = "escalated_human_reconcile"
	case store.RecoveryStateExhausted:
		e := m.escalation(rec, PlanFor(rec.Stage, FailureClass(rec.FailureClass)).Last, "")
		res.Action = "escalated_" + string(e.To)
		return decision{res: res, escalate: &e}, true
	default:
		return decision{}, false
	}
	return decision{res: res}, true
}

// retryLocked plans another try with the same agent.
func (m *Manager) retryLocked(
	ctx context.Context, task domain.Task, rec store.TaskRecoveryRecord, req HandleFailureRequest, plan Plan, cls Classification, res *HandleFailureResult,
) (decision, error) {
	rec.RetryCount++
	rec.MaxRetries = plan.Retries
	at := m.now()
	if !plan.Soon {
		policy := m.policy
		policy.MaxBackoff = cmp.Or(plan.Rest, policy.MaxBackoff)
		at = at.Add(ComputeBackoff(policy, rec.RetryCount, cls.RetryAfterMs))
	}
	rec.State, rec.NextRetryAt = store.RecoveryStateBackoffWaiting, at.UnixMilli()
	saved, err := m.store.UpsertTaskRecovery(ctx, rec)
	if err != nil {
		return decision{}, err
	}
	res.Action, res.Recovery, res.NextRetryAt = "scheduled_backoff_retry", saved, saved.NextRetryAt
	res.TaskStatus = m.waitLocked(ctx, task, saved, fmt.Sprintf("transient_backoff_retry_%d", saved.RetryCount), req.Actor)
	m.auditLocked(ctx, saved, "schedule_retry", "", map[string]any{
		"class": cls.Class, "retryCount": saved.RetryCount, "maxRetries": plan.Retries, "nextRetryAt": saved.NextRetryAt,
	})
	if plan.Soon {
		return decision{res: res, start: &domain.RoleCandidate{}}, nil
	}
	m.scheduleTriggerBestEffort(ctx, fmt.Sprintf("recovery:retry:%s:%s", req.IterationID, req.TaskID), at, map[string]any{
		"kind": "retry", "iterationId": req.IterationID, "taskId": req.TaskID,
	})
	return decision{res: res}, nil
}

// nextLocked hands the job to the next candidate, or, with nobody left, to where the plan ends.
func (m *Manager) nextLocked(
	ctx context.Context, task domain.Task, rec store.TaskRecoveryRecord, req HandleFailureRequest, plan Plan, cls Classification, code string, res *HandleFailureResult,
) (decision, error) {
	candidates, err := m.candidatesForStage(ctx, req.IterationID, req.Stage)
	if err != nil {
		return decision{}, err
	}
	if plan.Handover {
		tried := append(triedAgents(rec), req.AgentID)
		rec.RetryCount, rec.TriedAgentsJSON = 0, mustJSON(tried)
		cand, ok, err := m.pickLocked(ctx, rec, candidates, "", tried, req.ApprovedAgents)
		if err != nil {
			return decision{}, err
		}
		if ok {
			rec.HandoffCount++
			rec.State, rec.NextRetryAt = store.RecoveryStateHandoffPending, m.now().UnixMilli()
			saved, err := m.store.UpsertTaskRecovery(ctx, rec)
			if err != nil {
				return decision{}, err
			}
			res.Action, res.Recovery, res.NextCandidate = "handoff", saved, &cand
			res.TaskStatus = m.waitLocked(ctx, task, saved, "handover", req.Actor)
			m.auditLocked(ctx, saved, "handoff", cand.AgentID, map[string]any{
				"class": cls.Class, "reason": cls.Reason, "cwd": saved.PreservedCwd, "handoffCount": saved.HandoffCount,
			})
			return decision{res: res, start: &cand}, nil
		}
	}

	switch plan.Last {
	case LastWait:
		approved := req.ApprovedAgents
		if approved == nil {
			approved = m.approvedAgents(ctx, req.IterationID)
		}
		at, all, err := m.whenBackLocked(ctx, candidates, approved)
		if err != nil {
			return decision{}, err
		}
		rec.TriedAgentsJSON, rec.HandoffCount = "[]", max(rec.HandoffCount, len(candidates))
		rec.State, rec.NextRetryAt = store.RecoveryStateWaitingCandidates, at
		if !all && plan.Retries > 0 {
			// Some do work, only not on this job: it waits by itself, and is not given to them again at once. One that was
			// out by its own account, and has done something else since, may have it at once.
			rec.State, rec.RetryCount = store.RecoveryStateBackoffWaiting, 0
		}
		saved, err := m.store.UpsertTaskRecovery(ctx, rec)
		if err != nil {
			return decision{}, err
		}
		res.Action, res.Recovery, res.NextCheckAt = "waiting_all_candidates_unavailable", saved, at
		if plan.Tell {
			res.TaskStatus = m.setTaskLocked(ctx, task, domain.TaskBlocked, "waiting_human_agent_sign_in", saved, req.Actor)
		} else {
			res.TaskStatus = m.waitLocked(ctx, task, saved, "all_candidates_unavailable", req.Actor)
		}
		m.auditLocked(ctx, saved, "wait_all_unavailable", "", map[string]any{"class": cls.Class, "nextCheckAt": at})
		m.scheduleTriggerBestEffort(ctx, "recovery:check:"+req.IterationID, time.UnixMilli(at), map[string]any{
			"kind": "recovery_check", "iterationId": req.IterationID,
		})
		return decision{res: res}, nil

	case LastPermission:
		rec.State = store.RecoveryStateWaitingAuthorization
		saved, err := m.store.UpsertTaskRecovery(ctx, rec)
		if err != nil {
			return decision{}, err
		}
		res.Action, res.Recovery = "waiting_authorization", saved
		res.TaskStatus = m.waitLocked(ctx, task, saved, "waiting_authorization", req.Actor)
		return decision{res: res}, nil
	}

	rec.State = store.RecoveryStateExhausted
	saved, err := m.store.UpsertTaskRecovery(ctx, rec)
	if err != nil {
		return decision{}, err
	}
	e := m.escalation(saved, plan.Last, code)
	res.Action, res.Recovery = "escalated_"+string(e.To), saved
	m.auditLocked(ctx, saved, "escalate", "", map[string]any{"to": e.To, "class": cls.Class, "code": e.Code})
	return decision{res: res, escalate: &e}, nil
}

// carryOut does what was decided, without the lock: both the dispatcher and the escalator come back to this manager.
func (m *Manager) carryOut(ctx context.Context, req HandleFailureRequest, d decision) (*HandleFailureResult, error) {
	switch {
	case d.start != nil:
		cand := *d.start
		if cand.AgentID == "" {
			rec := d.res.Recovery
			c, ok, err := m.pick(ctx, rec, req.ApprovedAgents)
			if err != nil {
				return nil, err
			}
			if !ok {
				return d.res, nil // the agents are out: the tick asks again
			}
			cand = c
		}
		started, after, err := m.start(ctx, d.res.Recovery, cand)
		switch {
		case errors.Is(err, ErrNotNow):
			return d.res, nil
		case err != nil:
			return nil, err
		case after != nil: // it did not start, and that was settled in turn
			return after, nil
		}
		d.res.Dispatched, d.res.KeepSlot = started, d.res.Recovery.Stage == store.RecoveryStageWork
		d.res.TaskStatus = domain.TaskRunning
		if d.res.Recovery.Stage == store.RecoveryStageReview {
			d.res.TaskStatus = domain.TaskVerifying
		}
		d.res.HandoffBrief = m.handoffBrief(d.res.Recovery, cand.AgentID)
		d.res.Recovery.State = store.RecoveryStateResumed

	case d.escalate != nil:
		out, err := m.escalate(ctx, *d.escalate)
		if errors.Is(err, ErrNotNow) {
			return d.res, nil // still `exhausted`: whoever finds the task failed asks again
		}
		if err != nil {
			return nil, err
		}
		d.res.KeepSlot = out.KeepSlot
		if task, err := m.store.GetTask(ctx, req.IterationID, req.TaskID); err == nil {
			d.res.TaskStatus = task.Status
		}
	}
	return d.res, nil
}

// operationID names the step rec waits for. It is the same after a restart, so that a step cut off is taken up, not
// taken twice.
func operationID(rec store.TaskRecoveryRecord) string {
	return fmt.Sprintf("iter-next:%s:%s:%s:%d.%d.%d", rec.IterationID, rec.TaskID, rec.Stage, rec.LastAttemptNo, rec.HandoffCount, rec.RetryCount)
}

// start does rec's stage again with cand. after is set when that failed at once and was settled as a failure of its own.
func (m *Manager) start(ctx context.Context, rec store.TaskRecoveryRecord, cand domain.RoleCandidate) (started *DispatchResult, after *HandleFailureResult, err error) {
	if m.dispatcher == nil {
		return nil, nil, ErrNotNow
	}
	key := rec.IterationID + "/" + rec.TaskID
	m.mu.Lock()
	_, busy := m.starting[key]
	if !busy {
		m.starting[key] = struct{}{}
	}
	m.mu.Unlock()
	if busy {
		return nil, nil, ErrNotNow
	}
	defer func() {
		m.mu.Lock()
		delete(m.starting, key)
		m.mu.Unlock()
	}()

	out, dErr := m.dispatcher.Dispatch(ctx, DispatchRequest{
		IterationID:     rec.IterationID,
		TaskID:          rec.TaskID,
		Stage:           rec.Stage,
		Candidate:       cand,
		PreservedCwd:    rec.PreservedCwd,
		WorktreeRelPath: rec.PreservedWorktreeRel,
		OperationID:     operationID(rec),
		HandoffBrief:    m.handoffBrief(rec, cand.AgentID),
		ResumeReason:    resumeReason(rec, cand.AgentID),
	})
	if dErr != nil {
		if errors.Is(dErr, ErrNotNow) || ctx.Err() != nil {
			return nil, nil, ErrNotNow
		}
		m.mu.Lock()
		delete(m.starting, key)
		m.mu.Unlock()
		after, err := m.HandleFailure(ctx, HandleFailureRequest{
			IterationID: rec.IterationID, TaskID: rec.TaskID, AgentID: cand.AgentID, Stage: rec.Stage,
			Role: roleOf(rec.Stage), Signal: SignalFromError(dErr), Actor: "recovery",
		})
		return nil, after, err
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	// The new try may have ended already; then the record is about that one.
	if cur, gErr := m.store.GetTaskRecovery(ctx, rec.IterationID, rec.TaskID); gErr == nil && cur.Version == rec.Version {
		cur.State, cur.NextRetryAt, cur.ResumeToken = store.RecoveryStateResumed, 0, ""
		if cur, err = m.store.UpsertTaskRecovery(ctx, cur); err != nil {
			return nil, nil, err
		}
		m.auditLocked(ctx, cur, "resume_dispatched", cand.AgentID, map[string]any{"from": rec.State, "attemptNo": out.AttemptNo})
	}
	return &out, nil, nil
}

func (m *Manager) escalate(ctx context.Context, e Escalation) (EscalationResult, error) {
	if m.escalator != nil {
		return m.escalator.Escalate(ctx, e)
	}
	// No rework wired: the person is all there is.
	m.mu.Lock()
	defer m.mu.Unlock()
	task, err := m.store.GetTask(ctx, e.IterationID, e.TaskID)
	if err != nil {
		return EscalationResult{}, err
	}
	rec, err := m.store.GetTaskRecovery(ctx, e.IterationID, e.TaskID)
	if err != nil {
		return EscalationResult{}, err
	}
	m.setTaskLocked(ctx, task, domain.TaskBlocked, e.Code, rec, "recovery")
	return EscalationResult{}, nil
}

func (m *Manager) escalation(rec store.TaskRecoveryRecord, to Last, code string) Escalation {
	class := FailureClass(rec.FailureClass)
	e := Escalation{
		IterationID: rec.IterationID, TaskID: rec.TaskID, Stage: rec.Stage, AttemptNo: rec.LastAttemptNo,
		To: to, Class: class, Code: code, Detail: rec.LastError,
	}
	if e.Code == "" {
		e.Code = "waiting_human_failed"
		switch {
		case class == ClassEnvironment:
			e.Code = "waiting_human_environment"
		case class == ClassPermission && rec.Stage != store.RecoveryStageLand:
			e.Code = rec.FailureReason
		case rec.Stage == store.RecoveryStageReview && class == ClassCancelled:
			e.Code = "waiting_human_review_stopped"
		case rec.Stage == store.RecoveryStageReview:
			e.Code = "waiting_human_review_failed"
		case rec.Stage == store.RecoveryStageLand:
			e.Code = "waiting_human_landing_failed"
		}
	}
	e.Reason = reasonInWords(e)
	return e
}

func reasonInWords(e Escalation) string {
	what := map[store.RecoveryStage]string{
		store.RecoveryStageWork: "The work", store.RecoveryStageReview: "The verification", store.RecoveryStageLand: "The merge",
	}[e.Stage]
	why := map[FailureClass]string{
		ClassTransient:      "keeps failing on the network or a service",
		ClassSilent:         "keeps falling silent",
		ClassAgentError:     "keeps ending in an error, with every agent that may do it",
		ClassSessionBroken:  "cannot go on in a session, not in a new one either",
		ClassNoResult:       "ended without anything being handed in, reminders included",
		ClassTaskFailed:     "was reported as not possible by the agent itself",
		ClassEnvironment:    "cannot go on until something on the machine is put right; no agent can do that",
		ClassPermission:     "needs something that was not allowed",
		ClassCancelled:      "was stopped",
		ClassNotAuthorized:  "needs something outside what this iteration was allowed",
		ClassAgentRemoved:   "is no longer among this iteration's agents",
		ClassUnknownOutcome: "may or may not have had an effect outside",
	}[e.Class]
	if why == "" {
		why = "failed"
	}
	s := what + " " + why + "."
	if d := strings.TrimSpace(e.Detail); d != "" {
		s += " " + d
	}
	return s
}

// settleUnknownLocked writes down what looking into an uncertain step found. done is false when it did not happen and
// may be done again.
func (m *Manager) settleUnknownLocked(
	ctx context.Context, task domain.Task, rec *store.TaskRecoveryRecord, req HandleFailureRequest, looked ReconcileResult, res *HandleFailureResult,
) (done bool, err error) {
	action := ""
	switch {
	case looked.Verdict == VerdictSucceeded:
		rec.State, res.Action, action = store.RecoveryStateNormal, "reconciled_succeeded", "reconcile_succeeded"
	case looked.Verdict == VerdictStillRunning:
		rec.State, res.Action = store.RecoveryStateReconciling, "still_running"
	case looked.Verdict == VerdictNeedsHuman || !looked.SafeToRetry:
		rec.State, res.Action, action = store.RecoveryStateWaitingHumanReconcile, "escalated_human_reconcile", "reconcile_escalated"
	default:
		return false, nil
	}
	saved, err := m.store.UpsertTaskRecovery(ctx, *rec)
	if err != nil {
		return false, err
	}
	res.Recovery = saved
	if saved.State == store.RecoveryStateWaitingHumanReconcile {
		res.TaskStatus = m.setTaskLocked(ctx, task, domain.TaskBlocked, "unknown_external_outcome_needs_human", saved, req.Actor)
	}
	if action != "" {
		m.auditLocked(ctx, saved, action, "", looked)
	}
	return true, nil
}

// waitLocked puts the task where it waits for its stage to be done again. What was already done of the job stays.
func (m *Manager) waitLocked(ctx context.Context, task domain.Task, rec store.TaskRecoveryRecord, reason, actor string) domain.TaskStatus {
	status := domain.TaskQueued
	switch rec.Stage {
	case store.RecoveryStageReview:
		status = domain.TaskVerifying
	case store.RecoveryStageLand:
		status = domain.TaskPendingAccept
	}
	return m.setTaskLocked(ctx, task, status, reason, rec, actor)
}

func (m *Manager) setTaskLocked(ctx context.Context, task domain.Task, status domain.TaskStatus, reason string, rec store.TaskRecoveryRecord, actor string) domain.TaskStatus {
	if task.Status == status && task.WaitReason == reason {
		return status
	}
	updated, err := m.store.UpdateTaskStatus(ctx, task.IterationID, task.ID, task.Version, status, reason,
		fmt.Sprintf("evt-recovery:%s:%s:%s:%d", task.IterationID, task.ID, reason, rec.Version), actor)
	if err != nil {
		return task.Status
	}
	return updated.Status
}

func (m *Manager) auditLocked(ctx context.Context, rec store.TaskRecoveryRecord, action, to string, detail any) {
	_, _ = m.store.RecordRecoveryAudit(ctx, store.RecoveryAuditEntry{
		ID:          fmt.Sprintf("%s:%s:%s:%s%d:v%d", action, rec.IterationID, rec.TaskID, rec.Stage, rec.LastAttemptNo, rec.Version),
		IterationID: rec.IterationID,
		TaskID:      rec.TaskID,
		AttemptNo:   rec.LastAttemptNo,
		Action:      action,
		FromAgentID: rec.LastAgentID,
		ToAgentID:   to,
		DetailJSON:  mustJSON(detail),
	})
}

// PersonGoesOn drops what recovery had planned for a task, because the person has it done again. Agents that rest are
// asked again at once: the person may just have signed one in. Only a quota comes back by itself. reviewOnly says that the work itself is done and
// only its verification failed.
func (m *Manager) PersonGoesOn(ctx context.Context, iterationID, taskID string) (reviewOnly bool, err error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	rec, err := m.store.GetTaskRecovery(ctx, iterationID, taskID)
	if errors.Is(err, domain.ErrNotFound) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	reviewOnly = rec.Stage == store.RecoveryStageReview && (rec.State == store.RecoveryStateExhausted || rec.State.Waits())
	all, err := m.store.ListAgentHealth(ctx)
	if err != nil {
		return false, err
	}
	for _, h := range all {
		if h.Status == string(roles.AgentUnavailable) {
			if _, err := m.store.UpsertAgentHealth(ctx, store.AgentHealthRecord{AgentID: h.AgentID, Status: string(roles.AgentAvailable), Reason: "asked_again_by_person"}); err != nil {
				return false, err
			}
		}
	}
	rec.State, rec.NextRetryAt, rec.ResumeToken = store.RecoveryStateNormal, 0, ""
	rec.RetryCount, rec.HandoffCount, rec.TriedAgentsJSON = 0, 0, "[]"
	_, err = m.store.UpsertTaskRecovery(ctx, rec)
	return reviewOnly, err
}

func (m *Manager) handoffBrief(rec store.TaskRecoveryRecord, to string) string {
	if rec.Stage != store.RecoveryStageWork {
		return ""
	}
	var snap SiteSnapshot
	_ = json.Unmarshal([]byte(rec.SiteSnapshotJSON), &snap)
	return FormatHandoffBrief(snap, rec.LastAgentID, to, rec.FailureReason)
}

func resumeReason(rec store.TaskRecoveryRecord, to string) string {
	switch {
	case rec.State == store.RecoveryStateWaitingAuthorization:
		return "authorized_again"
	case to != rec.LastAgentID:
		return fmt.Sprintf("handoff_from_%s:%s", rec.LastAgentID, rec.FailureReason)
	case rec.State == store.RecoveryStateWaitingCandidates:
		return "candidate_recovered"
	}
	return fmt.Sprintf("retry_%d:%s", rec.RetryCount, rec.FailureReason)
}

func (m *Manager) loadOrInitTaskRecovery(ctx context.Context, iterationID, taskID string) (store.TaskRecoveryRecord, error) {
	rec, err := m.store.GetTaskRecovery(ctx, iterationID, taskID)
	if errors.Is(err, domain.ErrNotFound) {
		return store.TaskRecoveryRecord{IterationID: iterationID, TaskID: taskID, State: store.RecoveryStateNormal}, nil
	}
	return rec, err
}

func (m *Manager) scheduleTriggerBestEffort(ctx context.Context, key string, at time.Time, payload map[string]any) {
	if m.triggers != nil {
		_ = m.triggers.ScheduleAt(ctx, key, at, payload)
	}
}

func roleOf(stage store.RecoveryStage) domain.RoleName {
	if stage == store.RecoveryStageReview {
		return domain.RoleReviewer
	}
	return domain.RoleWorker
}

func triedAgents(rec store.TaskRecoveryRecord) []string {
	var out []string
	_ = json.Unmarshal([]byte(rec.TriedAgentsJSON), &out)
	return slices.DeleteFunc(out, func(s string) bool { return s == "" })
}

func applySnapshotToRecord(rec *store.TaskRecoveryRecord, snap SiteSnapshot) {
	if snap.Cwd != "" {
		rec.PreservedCwd = snap.Cwd
	}
	if snap.WorktreeRelPath != "" {
		rec.PreservedWorktreeRel = snap.WorktreeRelPath
	}
	if snap.PreviousTopicID != "" {
		rec.PreservedTopicID = snap.PreviousTopicID
	}
	if snap.PreviousSummary != "" {
		rec.PreservedSummary = snap.PreviousSummary
	}
	if len(snap.Artifacts) > 0 {
		rec.PreservedArtifactsJSON = mustJSON(snap.Artifacts)
	}
	rec.SiteSnapshotJSON = mustJSON(snap)
}

func mustJSON(v any) string {
	b, err := json.Marshal(v)
	if err != nil {
		return "{}"
	}
	return string(b)
}
