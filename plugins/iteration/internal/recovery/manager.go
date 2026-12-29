package recovery

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/roles"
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
	Policy     Policy
	Now        func() time.Time
}

// Manager implements I28 (failure classification, bounded backoff, unknown-outcome reconciliation)
// and I29 (site-preserving candidate failover, all-unavailable waiting, low-frequency recovery).
type Manager struct {
	store      *store.Store
	topics     topicsclient.Client
	ws         workspaceclient.Client
	ops        OperationsClient
	health     HealthProbe
	triggers   TriggerScheduler
	dispatcher Dispatcher
	policy     Policy
	now        func() time.Time

	mu sync.Mutex
}

func NewManager(deps Dependencies) *Manager {
	nowFn := deps.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	return &Manager{
		store:      deps.Store,
		topics:     deps.Topics,
		ws:         deps.Workspace,
		ops:        deps.Operations,
		health:     deps.Health,
		triggers:   deps.Triggers,
		dispatcher: deps.Dispatcher,
		policy:     deps.Policy.normalized(),
		now:        nowFn,
	}
}

// SetHealthProbe attaches or replaces the read-only gateway HealthProbe at runtime.
func (m *Manager) SetHealthProbe(probe HealthProbe) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.health = probe
}

// HandleFailure classifies a failure signal, reconciles unknown outcomes, schedules bounded
// backoff for transient faults, or preserves site and fails over to the next priority candidate.
func (m *Manager) HandleFailure(ctx context.Context, req HandleFailureRequest) (*HandleFailureResult, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	if strings.TrimSpace(req.IterationID) == "" || strings.TrimSpace(req.TaskID) == "" {
		return nil, fmt.Errorf("%w: iterationId and taskId are required", ErrInvalidInput)
	}
	if req.Role == "" {
		req.Role = domain.RoleWorker
	}
	if req.Actor == "" {
		req.Actor = "recovery"
	}
	if it, itErr := m.store.GetIteration(ctx, req.IterationID); itErr != nil {
		return nil, itErr
	} else if it.Status == domain.IterationTerminated {
		return &HandleFailureResult{
			Action:     "ignored_terminated",
			TaskStatus: domain.TaskCancelled,
		}, nil
	}

	task, err := m.store.GetTask(ctx, req.IterationID, req.TaskID)
	if err != nil {
		return nil, err
	}
	prevRec, err := m.loadOrInitTaskRecovery(ctx, req.IterationID, req.TaskID)
	if err != nil {
		return nil, err
	}

	cls := Classify(req.Signal)
	out := &HandleFailureResult{
		Classification: cls,
		TaskStatus:     task.Status,
	}

	switch cls.Class {
	case ClassCancelled:
		prevRec.State = store.RecoveryStateNormal
		prevRec.LastAttemptNo = req.AttemptNo
		prevRec.LastAgentID = req.AgentID
		prevRec.FailureClass = string(cls.Class)
		prevRec.FailureReason = cls.Reason
		prevRec.LastError = req.Signal.ErrorMessage
		saved, err := m.store.UpsertTaskRecovery(ctx, prevRec)
		if err != nil {
			return nil, err
		}
		out.Action = "cancelled"
		out.Recovery = saved
		return out, nil

	case ClassUnknownOutcome:
		return m.handleUnknownOutcomeLocked(ctx, task, prevRec, req, cls)

	case ClassTransient:
		return m.handleTransientLocked(ctx, task, prevRec, req, cls)

	case ClassAgentQuota, ClassAgentUnavailable:
		return m.handleAgentFailoverLocked(ctx, task, prevRec, req, cls)

	default:
		// Permanent/logic failure: record classification cleanly; I30 handles rework/escalation.
		prevRec.State = store.RecoveryStateNormal
		prevRec.LastAttemptNo = req.AttemptNo
		prevRec.LastAgentID = req.AgentID
		prevRec.FailureClass = string(cls.Class)
		prevRec.FailureReason = cls.Reason
		prevRec.LastError = req.Signal.ErrorMessage
		saved, err := m.store.UpsertTaskRecovery(ctx, prevRec)
		if err != nil {
			return nil, err
		}
		out.Action = "permanent_failure"
		out.Recovery = saved
		return out, nil
	}
}

func (m *Manager) handleUnknownOutcomeLocked(
	ctx context.Context,
	task domain.Task,
	prevRec store.TaskRecoveryRecord,
	req HandleFailureRequest,
	cls Classification,
) (*HandleFailureResult, error) {
	recRes, err := m.ReconcileUnknownOutcome(ctx, req)
	if err != nil {
		return nil, err
	}

	prevRec.LastAttemptNo = req.AttemptNo
	prevRec.LastAgentID = req.AgentID
	prevRec.FailureClass = string(cls.Class)
	prevRec.FailureReason = cls.Reason
	prevRec.LastError = req.Signal.ErrorMessage
	prevRec.ExternalEffectRisk = int(req.Signal.ExternalEffectRisk)
	prevRec.OperationID = req.Signal.OperationID

	out := &HandleFailureResult{
		Classification: cls,
		Reconcile:      &recRes,
		TaskStatus:     task.Status,
	}

	switch recRes.Verdict {
	case VerdictSucceeded:
		prevRec.State = store.RecoveryStateNormal
		saved, err := m.store.UpsertTaskRecovery(ctx, prevRec)
		if err != nil {
			return nil, err
		}
		_, _ = m.store.RecordRecoveryAudit(ctx, store.RecoveryAuditEntry{
			ID:          fmt.Sprintf("reconcile-ok:%s:%s:a%d:%s", req.IterationID, req.TaskID, req.AttemptNo, req.Signal.OperationID),
			IterationID: req.IterationID,
			TaskID:      req.TaskID,
			AttemptNo:   req.AttemptNo,
			Action:      "reconcile_succeeded",
			FromAgentID: req.AgentID,
			DetailJSON:  mustJSON(recRes),
		})
		out.Action = "reconciled_succeeded"
		out.Recovery = saved
		return out, nil

	case VerdictStillRunning:
		prevRec.State = store.RecoveryStateReconciling
		saved, err := m.store.UpsertTaskRecovery(ctx, prevRec)
		if err != nil {
			return nil, err
		}
		out.Action = "still_running"
		out.Recovery = saved
		return out, nil

	case VerdictNeedsHuman:
		prevRec.State = store.RecoveryStateWaitingHumanReconcile
		saved, err := m.store.UpsertTaskRecovery(ctx, prevRec)
		if err != nil {
			return nil, err
		}
		waitReason := "unknown_external_outcome_needs_human"
		if task.Status != domain.TaskBlocked || task.WaitReason != waitReason {
			updated, uErr := m.store.UpdateTaskStatus(
				ctx, req.IterationID, req.TaskID, task.Version,
				domain.TaskBlocked, waitReason,
				fmt.Sprintf("evt-reconcile-human:%s:%s:a%d:%d", req.IterationID, req.TaskID, req.AttemptNo, saved.Version),
				req.Actor,
			)
			if uErr == nil {
				out.TaskStatus = updated.Status
			}
		} else {
			out.TaskStatus = domain.TaskBlocked
		}
		_, _ = m.store.RecordRecoveryAudit(ctx, store.RecoveryAuditEntry{
			ID:          fmt.Sprintf("reconcile-human:%s:%s:a%d:%d", req.IterationID, req.TaskID, req.AttemptNo, saved.Version),
			IterationID: req.IterationID,
			TaskID:      req.TaskID,
			AttemptNo:   req.AttemptNo,
			Action:      "reconcile_escalated",
			FromAgentID: req.AgentID,
			DetailJSON:  mustJSON(recRes),
		})
		out.Action = "escalated_human_reconcile"
		out.Recovery = saved
		return out, nil

	default:
		// VerdictNotCommitted: safe to schedule bounded backoff retry for non-irreversible work.
		if !recRes.SafeToRetry {
			prevRec.State = store.RecoveryStateWaitingHumanReconcile
			saved, err := m.store.UpsertTaskRecovery(ctx, prevRec)
			if err != nil {
				return nil, err
			}
			out.Action = "escalated_human_reconcile"
			out.Recovery = saved
			return out, nil
		}
		res, err := m.handleTransientLocked(ctx, task, prevRec, req, Classification{
			Class:        ClassTransient,
			Reason:       "reconciled_not_committed",
			SafeToRetry:  true,
			RetryAfterMs: req.Signal.RetryAfterMs,
		})
		if err != nil {
			return nil, err
		}
		res.Classification = cls
		res.Reconcile = &recRes
		return res, nil
	}
}

func (m *Manager) handleTransientLocked(
	ctx context.Context,
	task domain.Task,
	prevRec store.TaskRecoveryRecord,
	req HandleFailureRequest,
	cls Classification,
) (*HandleFailureResult, error) {
	maxRetries := prevRec.MaxRetries
	if maxRetries <= 0 {
		maxRetries = m.policy.MaxTransientRetries
	}
	prevRec.MaxRetries = maxRetries
	prevRec.LastAttemptNo = req.AttemptNo
	prevRec.LastAgentID = req.AgentID
	prevRec.FailureClass = string(cls.Class)
	prevRec.FailureReason = cls.Reason
	prevRec.LastError = req.Signal.ErrorMessage
	prevRec.OperationID = req.Signal.OperationID

	snap := m.InspectSite(ctx, req)
	applySnapshotToRecord(&prevRec, snap)

	out := &HandleFailureResult{
		Classification: cls,
		SiteSnapshot:   &snap,
		TaskStatus:     task.Status,
	}

	if prevRec.RetryCount >= maxRetries {
		// When multiple candidates exist for this role, bounded transient retries
		// escalate to agent failover instead of permanently failing the task.
		if candidates, cErr := m.candidatesForRole(ctx, req.IterationID, req.Role); cErr == nil && len(candidates) > 1 {
			prevRec.RetryCount = 0
			return m.handleAgentFailoverLocked(ctx, task, prevRec, req, Classification{
				Class:  ClassAgentUnavailable,
				Reason: "transient_retries_exhausted:" + cls.Reason,
			})
		}
		prevRec.State = store.RecoveryStateExhausted
		prevRec.NextRetryAt = 0
		saved, err := m.store.UpsertTaskRecovery(ctx, prevRec)
		if err != nil {
			return nil, err
		}
		if task.Status != domain.TaskFailed {
			if updated, uErr := m.store.UpdateTaskStatus(
				ctx, req.IterationID, req.TaskID, task.Version,
				domain.TaskFailed, "transient_retries_exhausted",
				fmt.Sprintf("evt-retry-exhausted:%s:%s:a%d:%d", req.IterationID, req.TaskID, req.AttemptNo, saved.Version),
				req.Actor,
			); uErr == nil {
				out.TaskStatus = updated.Status
			}
		}
		out.Action = "retry_exhausted"
		out.Recovery = saved
		return out, nil
	}

	prevRec.RetryCount++
	delay := ComputeBackoff(m.policy, prevRec.RetryCount, cls.RetryAfterMs)
	nextAt := m.now().Add(delay)
	prevRec.State = store.RecoveryStateBackoffWaiting
	prevRec.NextRetryAt = nextAt.UnixMilli()
	saved, err := m.store.UpsertTaskRecovery(ctx, prevRec)
	if err != nil {
		return nil, err
	}

	waitStatus := domain.TaskQueued
	if req.Role == domain.RoleReviewer && task.Status == domain.TaskVerifying {
		waitStatus = domain.TaskVerifying
	}
	if task.Status != waitStatus {
		if updated, uErr := m.store.UpdateTaskStatus(
			ctx, req.IterationID, req.TaskID, task.Version,
			waitStatus, fmt.Sprintf("transient_backoff_retry_%d", prevRec.RetryCount),
			fmt.Sprintf("evt-backoff:%s:%s:a%d:r%d", req.IterationID, req.TaskID, req.AttemptNo, prevRec.RetryCount),
			req.Actor,
		); uErr == nil {
			out.TaskStatus = updated.Status
		}
	}

	_, _ = m.store.RecordRecoveryAudit(ctx, store.RecoveryAuditEntry{
		ID:          fmt.Sprintf("backoff:%s:%s:a%d:r%d", req.IterationID, req.TaskID, req.AttemptNo, prevRec.RetryCount),
		IterationID: req.IterationID,
		TaskID:      req.TaskID,
		AttemptNo:   req.AttemptNo,
		Action:      "schedule_retry",
		FromAgentID: req.AgentID,
		DetailJSON:  mustJSON(map[string]any{"retryCount": prevRec.RetryCount, "maxRetries": maxRetries, "nextRetryAt": prevRec.NextRetryAt}),
	})

	m.scheduleTriggerBestEffort(ctx, fmt.Sprintf("recovery:retry:%s:%s", req.IterationID, req.TaskID), nextAt, map[string]any{
		"kind":        "retry",
		"iterationId": req.IterationID,
		"taskId":      req.TaskID,
	})

	out.Action = "scheduled_backoff_retry"
	out.NextRetryAt = prevRec.NextRetryAt
	out.Recovery = saved
	return out, nil
}

func (m *Manager) handleAgentFailoverLocked(
	ctx context.Context,
	task domain.Task,
	prevRec store.TaskRecoveryRecord,
	req HandleFailureRequest,
	cls Classification,
) (*HandleFailureResult, error) {
	now := m.now()
	nowMs := now.UnixMilli()

	// 1. Persist failed agent's cooldown/unavailable state.
	agentStatus := string(roles.AgentUnavailable)
	cooldown := m.policy.UnavailableCooldownDefault
	if cls.Class == ClassAgentQuota {
		agentStatus = string(roles.AgentQuotaExhausted)
		cooldown = m.policy.QuotaCooldownDefault
	}
	coolUntilMs := now.Add(cooldown).UnixMilli()
	if cls.ResetsAtMs > nowMs {
		coolUntilMs = cls.ResetsAtMs
	} else if cls.RetryAfterMs > 0 {
		coolUntilMs = nowMs + cls.RetryAfterMs
	}
	firstCheckAt := now.Add(NextCheckInterval(m.policy, 0)).UnixMilli()
	if coolUntilMs > firstCheckAt {
		firstCheckAt = coolUntilMs
	}

	if req.AgentID != "" {
		_, err := m.store.UpsertAgentHealth(ctx, store.AgentHealthRecord{
			AgentID:             req.AgentID,
			Status:              agentStatus,
			Reason:              cls.Reason,
			FailureCategory:     string(cls.Class),
			LastError:           req.Signal.ErrorMessage,
			CooldownUntil:       coolUntilMs,
			NextCheckAt:         firstCheckAt,
			CheckCount:          0,
			ProbeInFlightTaskID: "",
		})
		if err != nil {
			return nil, err
		}
	}

	// 2. Preserve site and inspect actual workspace/git/artifact progress.
	snap := m.InspectSite(ctx, req)
	applySnapshotToRecord(&prevRec, snap)
	prevRec.LastAttemptNo = req.AttemptNo
	prevRec.LastAgentID = req.AgentID
	prevRec.FailureClass = string(cls.Class)
	prevRec.FailureReason = cls.Reason
	prevRec.LastError = req.Signal.ErrorMessage

	out := &HandleFailureResult{
		Classification: cls,
		SiteSnapshot:   &snap,
		TaskStatus:     task.Status,
	}

	// 3. Enforce handoff cap to avoid infinite ping-pong across broken agents.
	if prevRec.HandoffCount >= m.policy.MaxHandoffsPerTask {
		prevRec.State = store.RecoveryStateExhausted
		saved, err := m.store.UpsertTaskRecovery(ctx, prevRec)
		if err != nil {
			return nil, err
		}
		out.Action = "handoff_limit_reached"
		out.Recovery = saved
		return out, nil
	}

	// 4. Select next priority candidate using C1 pure-priority rules.
	candidates, err := m.candidatesForRole(ctx, req.IterationID, req.Role)
	if err != nil {
		return nil, err
	}
	healthMap, err := m.loadAvailabilityMap(ctx)
	if err != nil {
		return nil, err
	}
	m.enrichAvailabilityWithProbe(ctx, candidates, healthMap)

	sel, selErr := roles.SelectCandidate(candidates, healthMap, req.ApprovedAgents)
	if selErr != nil {
		// All candidates unavailable -> wait automatically with low-frequency recovery check (no human click).
		nextCheckMs := m.earliestCandidateCheckMs(ctx, candidates, firstCheckAt)
		prevRec.State = store.RecoveryStateWaitingCandidates
		prevRec.NextRetryAt = nextCheckMs
		prevRec.ResumeToken = fmt.Sprintf("res:%s:%s:a%d:v%d", req.IterationID, req.TaskID, req.AttemptNo, prevRec.Version+1)
		saved, err := m.store.UpsertTaskRecovery(ctx, prevRec)
		if err != nil {
			return nil, err
		}
		waitStatus := domain.TaskQueued
		if req.Role == domain.RoleReviewer && task.Status == domain.TaskVerifying {
			waitStatus = domain.TaskVerifying
		}
		if task.Status != waitStatus || task.WaitReason != "all_candidates_unavailable" {
			if updated, uErr := m.store.UpdateTaskStatus(
				ctx, req.IterationID, req.TaskID, task.Version,
				waitStatus, "all_candidates_unavailable",
				fmt.Sprintf("evt-wait-cands:%s:%s:a%d:%d", req.IterationID, req.TaskID, req.AttemptNo, saved.Version),
				req.Actor,
			); uErr == nil {
				out.TaskStatus = updated.Status
			}
		}
		_, _ = m.store.RecordRecoveryAudit(ctx, store.RecoveryAuditEntry{
			ID:          fmt.Sprintf("wait-cands:%s:%s:a%d:%d", req.IterationID, req.TaskID, req.AttemptNo, saved.Version),
			IterationID: req.IterationID,
			TaskID:      req.TaskID,
			AttemptNo:   req.AttemptNo,
			Action:      "wait_all_unavailable",
			FromAgentID: req.AgentID,
			DetailJSON:  mustJSON(map[string]any{"skipped": sel.Skipped, "nextCheckAt": nextCheckMs}),
		})
		m.scheduleTriggerBestEffort(ctx, fmt.Sprintf("recovery:check:%s", req.IterationID), time.UnixMilli(nextCheckMs), map[string]any{
			"kind":        "recovery_check",
			"iterationId": req.IterationID,
		})
		out.Action = "waiting_all_candidates_unavailable"
		out.NextCheckAt = nextCheckMs
		out.Recovery = saved
		return out, nil
	}

	// 5. Next candidate found -> build handoff brief and hand off while preserving site.
	brief := FormatHandoffBrief(snap, req.AgentID, sel.Candidate.AgentID, cls.Reason)
	prevRec.HandoffCount++
	prevRec.State = store.RecoveryStateHandoffPending
	prevRec.NextRetryAt = 0
	saved, err := m.store.UpsertTaskRecovery(ctx, prevRec)
	if err != nil {
		return nil, err
	}

	_, _ = m.store.RecordRecoveryAudit(ctx, store.RecoveryAuditEntry{
		ID:          fmt.Sprintf("handoff:%s:%s:a%d:h%d", req.IterationID, req.TaskID, req.AttemptNo, prevRec.HandoffCount),
		IterationID: req.IterationID,
		TaskID:      req.TaskID,
		AttemptNo:   req.AttemptNo,
		Action:      "handoff",
		FromAgentID: req.AgentID,
		ToAgentID:   sel.Candidate.AgentID,
		DetailJSON:  mustJSON(map[string]any{"reason": cls.Reason, "cwd": snap.Cwd, "gitHead": snap.GitHead}),
	})

	cand := sel.Candidate
	out.Action = "handoff"
	out.NextCandidate = &cand
	out.HandoffBrief = brief
	out.Recovery = saved

	if m.dispatcher != nil {
		dispRes, dispErr := m.dispatcher.Dispatch(ctx, DispatchRequest{
			IterationID:     req.IterationID,
			TaskID:          req.TaskID,
			Candidate:       cand,
			PreservedCwd:    snap.Cwd,
			WorktreeRelPath: snap.WorktreeRelPath,
			OperationID:     fmt.Sprintf("iter-handoff:%s:%s:a%d:h%d", req.IterationID, req.TaskID, req.AttemptNo, prevRec.HandoffCount),
			HandoffBrief:    brief,
			ResumeReason:    fmt.Sprintf("handoff_from_%s:%s", req.AgentID, cls.Reason),
		})
		if dispErr != nil {
			return nil, dispErr
		}
		out.Dispatched = &dispRes
		saved.State = store.RecoveryStateResumed
		saved, _ = m.store.UpsertTaskRecovery(ctx, saved)
		out.Recovery = saved
	}
	return out, nil
}

// TickRecovery executes due backoff retries, probes unavailable agents at low frequency,
// and automatically resumes waiting tasks AT MOST ONCE when a candidate recovers.
func (m *Manager) TickRecovery(ctx context.Context, iterationID string, approvedAgents map[string]struct{}) (*RecoveryTickResult, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	if strings.TrimSpace(iterationID) == "" {
		return nil, fmt.Errorf("%w: iterationId is required", ErrInvalidInput)
	}
	if it, itErr := m.store.GetIteration(ctx, iterationID); itErr != nil {
		if errors.Is(itErr, domain.ErrNotFound) {
			return &RecoveryTickResult{}, nil
		}
		return nil, itErr
	} else if it.Status != domain.IterationRunning {
		return &RecoveryTickResult{}, nil
	}
	now := m.now()
	nowMs := now.UnixMilli()
	res := &RecoveryTickResult{}

	candidates, err := m.candidatesForRole(ctx, iterationID, domain.RoleWorker)
	if err != nil {
		return nil, err
	}
	reviewerCandidates, _ := m.candidatesForRole(ctx, iterationID, domain.RoleReviewer)
	allCandidates := make([]domain.RoleCandidate, 0, len(candidates)+len(reviewerCandidates))
	seenCand := make(map[string]struct{}, len(candidates)+len(reviewerCandidates))
	for _, c := range candidates {
		if _, ok := seenCand[c.AgentID]; !ok {
			seenCand[c.AgentID] = struct{}{}
			allCandidates = append(allCandidates, c)
		}
	}
	for _, c := range reviewerCandidates {
		if _, ok := seenCand[c.AgentID]; !ok {
			seenCand[c.AgentID] = struct{}{}
			allCandidates = append(allCandidates, c)
		}
	}

	// 1. Check unavailable agents whose cooldown or check interval has elapsed.
	var earliestFutureCheck int64
	probedUnavailable := make(map[string]bool)
	for _, c := range allCandidates {
		h, err := m.store.GetAgentHealth(ctx, c.AgentID)
		if err != nil {
			continue
		}
		if h.Status == string(roles.AgentAvailable) {
			continue
		}
		due := (h.NextCheckAt > 0 && h.NextCheckAt <= nowMs) || (h.CooldownUntil > 0 && h.CooldownUntil <= nowMs)
		if !due {
			if earliestFutureCheck == 0 || (h.NextCheckAt > 0 && h.NextCheckAt < earliestFutureCheck) {
				earliestFutureCheck = h.NextCheckAt
			}
			continue
		}

		// Prefer read-only health probe when wired (seam for future gateway agents.health).
		if m.health != nil {
			res.ProbeChecksRun++
			obs, known, pErr := m.health.CheckAgent(ctx, c.AgentID)
			if pErr == nil && known && obs.Available {
				_, _ = m.store.UpsertAgentHealth(ctx, store.AgentHealthRecord{
					AgentID:             c.AgentID,
					Status:              string(roles.AgentAvailable),
					Reason:              "probe_recovered",
					CooldownUntil:       0,
					NextCheckAt:         0,
					CheckCount:          0,
					ProbeInFlightTaskID: "",
				})
				res.RecoveredAgents = append(res.RecoveredAgents, c.AgentID)
				continue
			}
			if pErr == nil && known && !obs.Available {
				// Definitively unavailable according to live probe -> advance backoff interval.
				probedUnavailable[c.AgentID] = true
				nextCount := h.CheckCount + 1
				nextCheck := now.Add(NextCheckInterval(m.policy, nextCount)).UnixMilli()
				if obs.CooldownUntil > nextCheck {
					nextCheck = obs.CooldownUntil
				}
				h.CheckCount = nextCount
				h.NextCheckAt = nextCheck
				if obs.Reason != "" {
					h.Reason = obs.Reason
				}
				_, _ = m.store.UpsertAgentHealth(ctx, h)
				if earliestFutureCheck == 0 || nextCheck < earliestFutureCheck {
					earliestFutureCheck = nextCheck
				}
			}
		}
	}

	// 2. Dispatch due transient backoff retries (per-task isolated; one failure does not stop others).
	backoffList, err := m.store.ListTaskRecoveriesByState(ctx, iterationID, store.RecoveryStateBackoffWaiting)
	if err != nil {
		return nil, err
	}
	healthMap, err := m.loadAvailabilityMap(ctx)
	if err != nil {
		return nil, err
	}
	m.enrichAvailabilityWithProbe(ctx, allCandidates, healthMap)

	candidatesForTask := func(taskID string) []domain.RoleCandidate {
		if task, tErr := m.store.GetTask(ctx, iterationID, taskID); tErr == nil && task.Status == domain.TaskVerifying && len(reviewerCandidates) > 0 {
			return reviewerCandidates
		}
		return candidates
	}

	for _, rec := range backoffList {
		if rec.NextRetryAt > nowMs {
			if earliestFutureCheck == 0 || rec.NextRetryAt < earliestFutureCheck {
				earliestFutureCheck = rec.NextRetryAt
			}
			continue
		}
		taskCands := candidatesForTask(rec.TaskID)
		sel, selErr := roles.SelectCandidate(taskCands, healthMap, approvedAgents)
		if selErr != nil {
			res.StillWaiting = append(res.StillWaiting, rec.TaskID)
			continue
		}
		claimed, cErr := m.store.ClaimTaskRecoveryDispatch(
			ctx, iterationID, rec.TaskID,
			store.RecoveryStateBackoffWaiting, "", store.RecoveryStateResumed,
		)
		if cErr != nil || !claimed {
			continue
		}
		if m.dispatcher != nil {
			if _, dErr := m.dispatcher.Dispatch(ctx, DispatchRequest{
				IterationID:     iterationID,
				TaskID:          rec.TaskID,
				Candidate:       sel.Candidate,
				PreservedCwd:    rec.PreservedCwd,
				WorktreeRelPath: rec.PreservedWorktreeRel,
				OperationID:     fmt.Sprintf("iter-retry:%s:%s:a%d:r%d", iterationID, rec.TaskID, rec.LastAttemptNo, rec.RetryCount),
				ResumeReason:    fmt.Sprintf("transient_retry_%d", rec.RetryCount),
			}); dErr != nil {
				res.DispatchFailures++
				continue
			}
		}
		res.RetriedTasks = append(res.RetriedTasks, rec.TaskID)
	}

	// 3. Resume tasks waiting for all-candidates-unavailable (strictly AT MOST ONCE via atomic ResumeToken claim).
	waitingList, err := m.store.ListTaskRecoveriesByState(ctx, iterationID, store.RecoveryStateWaitingCandidates)
	if err != nil {
		return nil, err
	}
	for _, rec := range waitingList {
		taskCands := candidatesForTask(rec.TaskID)
		sel, selErr := roles.SelectCandidate(taskCands, healthMap, approvedAgents)
		var chosen domain.RoleCandidate
		usedCanary := false

		if selErr == nil {
			chosen = sel.Candidate
		} else {
			// Allow at most ONE canary task per cooldown-expired agent when either no probe is wired
			// or the probe returned no definitive unavailability for that candidate.
			canaryPool := make([]domain.RoleCandidate, 0, len(taskCands))
			for _, c := range taskCands {
				if !probedUnavailable[c.AgentID] {
					canaryPool = append(canaryPool, c)
				}
			}
			if len(canaryPool) == 0 {
				res.StillWaiting = append(res.StillWaiting, rec.TaskID)
				continue
			}
			cand, ok := m.tryClaimCanaryCandidate(ctx, canaryPool, approvedAgents, rec.TaskID, nowMs)
			if !ok {
				res.StillWaiting = append(res.StillWaiting, rec.TaskID)
				continue
			}
			chosen = cand
			usedCanary = true
			res.RecoveredAgents = append(res.RecoveredAgents, cand.AgentID)
		}

		claimed, cErr := m.store.ClaimTaskRecoveryDispatch(
			ctx, iterationID, rec.TaskID,
			store.RecoveryStateWaitingCandidates, rec.ResumeToken, store.RecoveryStateResumed,
		)
		if cErr != nil || !claimed {
			continue
		}

		var snap SiteSnapshot
		_ = json.Unmarshal([]byte(rec.SiteSnapshotJSON), &snap)
		brief := FormatHandoffBrief(snap, rec.LastAgentID, chosen.AgentID, "candidate_recovered")

		if m.dispatcher != nil {
			if _, dErr := m.dispatcher.Dispatch(ctx, DispatchRequest{
				IterationID:     iterationID,
				TaskID:          rec.TaskID,
				Candidate:       chosen,
				PreservedCwd:    rec.PreservedCwd,
				WorktreeRelPath: rec.PreservedWorktreeRel,
				OperationID:     fmt.Sprintf("iter-resume:%s:%s:%s", iterationID, rec.TaskID, rec.ResumeToken),
				HandoffBrief:    brief,
				ResumeReason:    "candidate_recovered",
			}); dErr != nil {
				res.DispatchFailures++
				continue
			}
		}

		_, _ = m.store.RecordRecoveryAudit(ctx, store.RecoveryAuditEntry{
			ID:          fmt.Sprintf("resume:%s:%s:%s", iterationID, rec.TaskID, rec.ResumeToken),
			IterationID: iterationID,
			TaskID:      rec.TaskID,
			AttemptNo:   rec.LastAttemptNo,
			Action:      "resume_dispatched",
			FromAgentID: rec.LastAgentID,
			ToAgentID:   chosen.AgentID,
			DetailJSON:  mustJSON(map[string]any{"canary": usedCanary, "resumeToken": rec.ResumeToken}),
		})
		res.ResumedTasks = append(res.ResumedTasks, rec.TaskID)
	}

	if len(res.StillWaiting) > 0 && earliestFutureCheck > nowMs {
		res.NextCheckAt = earliestFutureCheck
		m.scheduleTriggerBestEffort(ctx, fmt.Sprintf("recovery:check:%s", iterationID), time.UnixMilli(earliestFutureCheck), map[string]any{
			"kind":        "recovery_check",
			"iterationId": iterationID,
		})
	}
	return res, nil
}

// RecordAgentHealth updates an agent's persisted availability state (from external/gateway signals).
func (m *Manager) RecordAgentHealth(ctx context.Context, obs HealthObservation) (store.AgentHealthRecord, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	if strings.TrimSpace(obs.AgentID) == "" {
		return store.AgentHealthRecord{}, fmt.Errorf("%w: agentId is required", ErrInvalidInput)
	}
	status := obs.Status
	if obs.Available {
		status = string(roles.AgentAvailable)
	} else if status == "" {
		status = string(roles.AgentUnavailable)
	}
	rec := store.AgentHealthRecord{
		AgentID:       obs.AgentID,
		Status:        status,
		Reason:        obs.Reason,
		CooldownUntil: obs.CooldownUntil,
	}
	if !obs.Available {
		now := m.now()
		if rec.CooldownUntil <= now.UnixMilli() {
			rec.CooldownUntil = now.Add(m.policy.UnavailableCooldownDefault).UnixMilli()
		}
		rec.NextCheckAt = rec.CooldownUntil
	}
	return m.store.UpsertAgentHealth(ctx, rec)
}

// RecordAgentSuccess marks an agent available and clears any active canary probe lock.
func (m *Manager) RecordAgentSuccess(ctx context.Context, agentID string) error {
	m.mu.Lock()
	defer m.mu.Unlock()

	if strings.TrimSpace(agentID) == "" {
		return nil
	}
	_, err := m.store.UpsertAgentHealth(ctx, store.AgentHealthRecord{
		AgentID:             agentID,
		Status:              string(roles.AgentAvailable),
		Reason:              "turn_succeeded",
		CooldownUntil:       0,
		NextCheckAt:         0,
		CheckCount:          0,
		ProbeInFlightTaskID: "",
	})
	return err
}

// HandleTriggerFired routes gateway trigger.fired events with key prefix "recovery:" to TickRecovery.
func (m *Manager) HandleTriggerFired(ctx context.Context, data gatewayplugin.TriggerFiredEventData) (*RecoveryTickResult, error) {
	iterID, _ := data.Payload["iterationId"].(string)
	if strings.TrimSpace(iterID) == "" {
		return nil, fmt.Errorf("%w: recovery trigger missing iterationId", ErrInvalidInput)
	}
	return m.TickRecovery(ctx, iterID, nil)
}

func (m *Manager) loadOrInitTaskRecovery(ctx context.Context, iterationID, taskID string) (store.TaskRecoveryRecord, error) {
	rec, err := m.store.GetTaskRecovery(ctx, iterationID, taskID)
	if err == nil {
		return rec, nil
	}
	if !errors.Is(err, domain.ErrNotFound) {
		return store.TaskRecoveryRecord{}, err
	}
	return store.TaskRecoveryRecord{
		IterationID: iterationID,
		TaskID:      taskID,
		State:       store.RecoveryStateNormal,
		MaxRetries:  m.policy.MaxTransientRetries,
	}, nil
}

func (m *Manager) candidatesForRole(ctx context.Context, iterationID string, role domain.RoleName) ([]domain.RoleCandidate, error) {
	all, err := m.store.ListRoleCandidates(ctx, iterationID)
	if err != nil {
		return nil, err
	}
	var out []domain.RoleCandidate
	for _, c := range all {
		if c.Role == role {
			out = append(out, c)
		}
	}
	return out, nil
}

func (m *Manager) loadAvailabilityMap(ctx context.Context) (map[string]roles.AgentAvailability, error) {
	list, err := m.store.ListAgentHealth(ctx)
	if err != nil {
		return nil, err
	}
	out := make(map[string]roles.AgentAvailability, len(list))
	for _, h := range list {
		out[h.AgentID] = roles.AgentAvailability{
			Status: roles.AgentStatus(h.Status),
			Reason: h.Reason,
		}
	}
	return out, nil
}

// enrichAvailabilityWithProbe proactively checks candidates via HealthProbe so offline hosts
// or low-quota agents are skipped before handoff or resume; unknown readings stay available.
func (m *Manager) enrichAvailabilityWithProbe(
	ctx context.Context,
	candidates []domain.RoleCandidate,
	healthMap map[string]roles.AgentAvailability,
) {
	if m.health == nil {
		return
	}
	for _, c := range candidates {
		if cur, ok := healthMap[c.AgentID]; ok && (cur.Status == roles.AgentUnavailable || cur.Status == roles.AgentQuotaExhausted) {
			continue
		}
		obs, known, err := m.health.CheckAgent(ctx, c.AgentID)
		if err != nil || !known || obs.Available {
			continue
		}
		st := roles.AgentStatus(obs.Status)
		if st == "" || st == roles.AgentAvailable {
			st = roles.AgentUnavailable
		}
		healthMap[c.AgentID] = roles.AgentAvailability{
			Status: st,
			Reason: obs.Reason,
		}
	}
}

func (m *Manager) earliestCandidateCheckMs(ctx context.Context, candidates []domain.RoleCandidate, fallbackMs int64) int64 {
	best := fallbackMs
	for _, c := range candidates {
		h, err := m.store.GetAgentHealth(ctx, c.AgentID)
		if err != nil {
			continue
		}
		if h.NextCheckAt > 0 && (best == 0 || h.NextCheckAt < best) {
			best = h.NextCheckAt
		}
	}
	return best
}

func (m *Manager) tryClaimCanaryCandidate(
	ctx context.Context,
	candidates []domain.RoleCandidate,
	approvedAgents map[string]struct{},
	taskID string,
	nowMs int64,
) (domain.RoleCandidate, bool) {
	for _, c := range candidates {
		if approvedAgents != nil {
			if _, ok := approvedAgents[c.AgentID]; !ok {
				continue
			}
		}
		claimed, err := m.store.ClaimAgentProbeLock(ctx, c.AgentID, taskID, nowMs)
		if err == nil && claimed {
			return c, true
		}
	}
	return domain.RoleCandidate{}, false
}

func (m *Manager) scheduleTriggerBestEffort(ctx context.Context, key string, at time.Time, payload map[string]any) {
	if m.triggers == nil {
		return
	}
	_ = m.triggers.ScheduleAt(ctx, key, at, payload)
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
