package recovery

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/roles"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// dueStart is one step whose time has come.
type dueStart struct {
	rec  store.TaskRecoveryRecord
	cand domain.RoleCandidate
}

// TickRecovery takes every step whose time has come, going by the times in the database: early, late, twice or after a
// restart it comes to the same. With nothing due it reads one table and is done.
func (m *Manager) TickRecovery(ctx context.Context, iterationID string, approvedAgents map[string]struct{}) (*RecoveryTickResult, error) {
	if strings.TrimSpace(iterationID) == "" {
		return nil, fmt.Errorf("%w: iterationId is required", ErrInvalidInput)
	}
	res := &RecoveryTickResult{}
	it, err := m.store.GetIteration(ctx, iterationID)
	if errors.Is(err, domain.ErrNotFound) || err == nil && it.Status != domain.IterationRunning {
		return res, nil
	}
	if err != nil {
		return nil, err
	}
	recs, err := m.store.ListTaskRecoveriesByState(ctx, iterationID, store.RecoveryWaitingStates...)
	if err != nil || len(recs) == 0 {
		return res, err
	}
	if !m.authorized(ctx, iterationID) {
		for _, rec := range recs {
			res.StillWaiting = append(res.StillWaiting, rec.TaskID)
		}
		return res, nil
	}

	m.mu.Lock()
	due, err := m.dueLocked(ctx, iterationID, approvedAgents, res)
	m.mu.Unlock()
	if err != nil {
		return nil, err
	}
	for _, d := range due {
		if ctx.Err() != nil {
			return res, ctx.Err()
		}
		started, _, err := m.start(ctx, d.rec, d.cand)
		switch {
		case errors.Is(err, ErrNotNow):
			res.StillWaiting = append(res.StillWaiting, d.rec.TaskID)
		case err != nil || started == nil:
			res.DispatchFailures++
		case d.rec.State == store.RecoveryStateWaitingCandidates:
			res.ResumedTasks = append(res.ResumedTasks, d.rec.TaskID)
		default:
			res.RetriedTasks = append(res.RetriedTasks, d.rec.TaskID)
		}
	}
	return res, nil
}

// dueLocked lists what is due, and has the gateway call at the next time something will be. That call only saves time.
func (m *Manager) dueLocked(ctx context.Context, iterationID string, approved map[string]struct{}, res *RecoveryTickResult) ([]dueStart, error) {
	nowMs := m.now().UnixMilli()
	next := int64(0)
	later := func(at int64) {
		if at > nowMs && (next == 0 || at < next) {
			next = at
		}
	}
	if approved == nil {
		approved = m.approvedAgents(ctx, iterationID)
	}
	recs, err := m.store.ListTaskRecoveriesByState(ctx, iterationID, store.RecoveryWaitingStates...)
	if err != nil {
		return nil, err
	}
	down, err := m.askAfterAgentsLocked(ctx, iterationID, recs, res, later)
	if err != nil {
		return nil, err
	}

	var due []dueStart
	for _, rec := range recs {
		if _, busy := m.starting[rec.IterationID+"/"+rec.TaskID]; busy {
			// The task reads as moved on already. Dropped now, the counts would begin anew with every try.
			res.StillWaiting = append(res.StillWaiting, rec.TaskID)
			continue
		}
		if ok, err := m.stillWanted(ctx, rec); err != nil {
			return nil, err
		} else if !ok {
			rec.State, rec.NextRetryAt = store.RecoveryStateNormal, 0
			if _, err := m.store.UpsertTaskRecovery(ctx, rec); err != nil {
				return nil, err
			}
			continue
		}
		if rec.State != store.RecoveryStateWaitingCandidates && rec.NextRetryAt > nowMs {
			later(rec.NextRetryAt)
			continue
		}
		if ending, err := m.stillEnding(ctx, rec); err != nil {
			return nil, err
		} else if ending {
			res.StillWaiting = append(res.StillWaiting, rec.TaskID)
			continue
		}
		if rec.Stage == store.RecoveryStageLand {
			due = append(due, dueStart{rec: rec})
			continue
		}
		candidates, err := m.candidatesForStage(ctx, iterationID, rec.Stage)
		if err != nil {
			return nil, err
		}
		var cand domain.RoleCandidate
		var ok bool
		if rec.State == store.RecoveryStateWaitingCandidates {
			cand, ok, err = m.whoIsBackLocked(ctx, rec, candidates, down, approved, nowMs)
			if ok {
				res.RecoveredAgents = append(res.RecoveredAgents, cand.AgentID)
			}
		} else {
			cand, ok, err = m.pickLocked(ctx, iterationID, candidates, rec.LastAgentID, triedAgents(rec), approved)
		}
		if err != nil {
			return nil, err
		}
		if !ok {
			res.StillWaiting = append(res.StillWaiting, rec.TaskID)
			for _, c := range candidates {
				if h, err := m.store.GetAgentHealth(ctx, c.AgentID); err == nil {
					later(h.NextCheckAt)
				}
			}
			continue
		}
		due = append(due, dueStart{rec: rec, cand: cand})
	}
	if next > 0 {
		res.NextCheckAt = next
		m.scheduleTriggerBestEffort(ctx, "recovery:check:"+iterationID, time.UnixMilli(next), map[string]any{
			"kind": "recovery_check", "iterationId": iterationID,
		})
	}
	return due, nil
}

// askAfterAgentsLocked asks the gateway about agents whose rest is over. down holds those it says are still out.
func (m *Manager) askAfterAgentsLocked(
	ctx context.Context, iterationID string, recs []store.TaskRecoveryRecord, res *RecoveryTickResult, later func(int64),
) (map[string]bool, error) {
	down := map[string]bool{}
	if m.health == nil {
		return down, nil
	}
	asked := map[string]bool{}
	for _, rec := range recs {
		candidates, err := m.candidatesForStage(ctx, iterationID, rec.Stage)
		if err != nil {
			return nil, err
		}
		for _, c := range candidates {
			if asked[c.AgentID] {
				continue
			}
			asked[c.AgentID] = true
			h, err := m.store.GetAgentHealth(ctx, c.AgentID)
			if err != nil || h.Status == string(roles.AgentAvailable) {
				continue
			}
			nowMs := m.now().UnixMilli()
			if h.NextCheckAt > nowMs || h.NextCheckAt == 0 && h.CooldownUntil > nowMs {
				later(max(h.NextCheckAt, h.CooldownUntil))
				continue
			}
			res.ProbeChecksRun++
			obs, known, err := m.health.CheckAgent(ctx, c.AgentID)
			if err != nil || !known {
				continue // nobody knows: one task finds out (whoIsBackLocked)
			}
			if obs.Available {
				res.RecoveredAgents = append(res.RecoveredAgents, c.AgentID)
				h = store.AgentHealthRecord{AgentID: c.AgentID, Status: string(roles.AgentAvailable), Reason: "probe_recovered"}
			} else {
				down[c.AgentID] = true
				h.CheckCount++
				h.NextCheckAt = max(m.now().Add(NextCheckInterval(m.policy, h.CheckCount)).UnixMilli(), obs.CooldownUntil)
				if obs.Reason != "" {
					h.Reason = obs.Reason
				}
				later(h.NextCheckAt)
			}
			if _, err := m.store.UpsertAgentHealth(ctx, h); err != nil {
				return nil, err
			}
		}
	}
	return down, nil
}

// whoIsBackLocked returns the first candidate that can work again. Of an agent nobody has heard from since its rest
// ended, one task at a time finds out.
func (m *Manager) whoIsBackLocked(
	ctx context.Context, rec store.TaskRecoveryRecord, candidates []domain.RoleCandidate, down map[string]bool, approved map[string]struct{}, nowMs int64,
) (domain.RoleCandidate, bool, error) {
	health, err := m.availability(ctx, candidates)
	if err != nil {
		return domain.RoleCandidate{}, false, err
	}
	self := rec.IterationID + "/" + rec.TaskID
	for _, c := range candidates {
		if _, err := roles.SelectCandidate([]domain.RoleCandidate{c}, health, approved); err != nil || down[c.AgentID] {
			continue
		}
		h, err := m.store.GetAgentHealth(ctx, c.AgentID)
		if errors.Is(err, domain.ErrNotFound) || err == nil && h.Status == string(roles.AgentAvailable) {
			return c, true, nil
		}
		if err != nil {
			return domain.RoleCandidate{}, false, err
		}
		if h.ProbeInFlightTaskID != "" && (h.ProbeInFlightTaskID == self || !m.atWork(ctx, h.ProbeInFlightTaskID)) {
			h.ProbeInFlightTaskID = ""
			if _, err := m.store.UpsertAgentHealth(ctx, h); err != nil {
				return domain.RoleCandidate{}, false, err
			}
		}
		if claimed, err := m.store.ClaimAgentProbeLock(ctx, c.AgentID, self, nowMs); err != nil {
			return domain.RoleCandidate{}, false, err
		} else if claimed {
			down[c.AgentID] = true // for the tasks after this one
			return c, true, nil
		}
	}
	return domain.RoleCandidate{}, false, nil
}

// atWork reports whether the task that was to find out about an agent still has a session going.
func (m *Manager) atWork(ctx context.Context, key string) bool {
	if _, ok := m.starting[key]; ok {
		return true
	}
	iterID, taskID, ok := strings.Cut(key, "/")
	if !ok {
		return false
	}
	if rec, err := m.store.GetTaskRecovery(ctx, iterID, taskID); err != nil || rec.State != store.RecoveryStateResumed {
		return false
	}
	task, err := m.store.GetTask(ctx, iterID, taskID)
	return err == nil && slices.Contains([]domain.TaskStatus{domain.TaskRunning, domain.TaskVerifying, domain.TaskBlocked}, task.Status)
}

// stillEnding reports whether the try that failed still holds its slot: what follows is on record before the slot is
// given back. One started now would work in that slot, lose it to the end of the try before, and be started once more.
func (m *Manager) stillEnding(ctx context.Context, rec store.TaskRecoveryRecord) (bool, error) {
	if rec.Stage != store.RecoveryStageWork {
		return false, nil
	}
	claim, err := m.store.GetActiveDispatchClaimByTask(ctx, rec.IterationID, rec.TaskID)
	if errors.Is(err, domain.ErrNotFound) {
		return false, nil
	}
	return err == nil && claim.AttemptNo > 0 && claim.AttemptNo <= rec.LastAttemptNo, err
}

// stillWanted reports whether the task is still where the failed stage left it. A person, a rework or a new attempt may
// have moved it on; then the step is dropped.
func (m *Manager) stillWanted(ctx context.Context, rec store.TaskRecoveryRecord) (bool, error) {
	task, err := m.store.GetTask(ctx, rec.IterationID, rec.TaskID)
	if errors.Is(err, domain.ErrNotFound) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	switch rec.Stage {
	case store.RecoveryStageReview:
		run, err := m.store.GetLatestVerificationRun(ctx, rec.IterationID, rec.TaskID)
		if err != nil && !errors.Is(err, domain.ErrNotFound) {
			return false, err
		}
		here := task.Status == domain.TaskVerifying || task.Status == domain.TaskBlocked || task.Status == domain.TaskFailed
		return here && (err != nil || run.VerificationNo <= rec.LastAttemptNo && run.AttemptNo >= task.CurrentAttempt), nil
	case store.RecoveryStageLand:
		acc, err := m.store.GetLatestAcceptanceRecord(ctx, rec.IterationID, rec.TaskID)
		if err != nil && !errors.Is(err, domain.ErrNotFound) {
			return false, err
		}
		return task.Status == domain.TaskPendingAccept && (err != nil || acc.AcceptanceNo <= rec.LastAttemptNo), nil
	}
	switch task.Status {
	case domain.TaskQueued, domain.TaskFailed, domain.TaskBlocked, domain.TaskReopened:
		return task.CurrentAttempt == 0 || rec.LastAttemptNo == 0 || task.CurrentAttempt <= rec.LastAttemptNo, nil
	}
	return false, nil
}

// HandleTriggerFired routes gateway trigger.fired events with key prefix "recovery:" to TickRecovery.
func (m *Manager) HandleTriggerFired(ctx context.Context, data gatewayplugin.TriggerFiredEventData) (*RecoveryTickResult, error) {
	iterID, _ := data.Payload["iterationId"].(string)
	if strings.TrimSpace(iterID) == "" {
		return nil, fmt.Errorf("%w: recovery trigger missing iterationId", ErrInvalidInput)
	}
	return m.TickRecovery(ctx, iterID, nil)
}
