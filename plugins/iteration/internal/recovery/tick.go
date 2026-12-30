package recovery

import (
	"context"
	"errors"
	"fmt"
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
			// Moved on by this very step, cut off before that was on record: should it fail as well, the counts go on.
			if rec.State, err = m.movedOnBy(ctx, rec); err != nil {
				return nil, err
			}
			rec.NextRetryAt = 0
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
			cand, ok, err = m.firstLocked(ctx, rec, candidates, down, approved)
			if ok {
				res.RecoveredAgents = append(res.RecoveredAgents, cand.AgentID)
			}
		} else {
			prefer := rec.LastAgentID
			if rec.State == store.RecoveryStateBackoffWaiting && rec.RetryCount == 0 {
				prefer = "" // everybody had it, and it has waited: from the first again
			}
			cand, ok, err = m.pickLocked(ctx, rec, candidates, prefer, triedAgents(rec), approved)
			if err == nil && !ok {
				// Whoever has not had it rests. One who has, and is well by now, is better than waiting for that.
				cand, ok, err = m.firstLocked(ctx, rec, candidates, down, approved)
			}
		}
		if err != nil {
			return nil, err
		}
		if !ok {
			res.StillWaiting = append(res.StillWaiting, rec.TaskID)
			health, err := m.store.AgentHealthIn(ctx, iterationID, nowMs)
			if err != nil {
				return nil, err
			}
			for _, c := range candidates {
				later(health[c.AgentID].CooldownUntil)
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

// askEvery is how often the gateway is asked about an agent it says is out. That costs nothing.
const askEvery = 5 * time.Minute

// askAfterAgentsLocked asks the gateway about agents that were out by its own word, once that time is over. down holds those it says are still out.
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
			if h.NextCheckAt > nowMs {
				later(h.NextCheckAt)
				continue
			}
			res.ProbeChecksRun++
			obs, known, err := m.health.CheckAgent(ctx, c.AgentID)
			if err != nil || !known {
				continue
			}
			if obs.Available {
				if err := m.backLocked(ctx, h.AgentID, "gateway_recovered"); err != nil {
					return nil, err
				}
				res.RecoveredAgents = append(res.RecoveredAgents, c.AgentID)
				continue
			}
			down[c.AgentID] = true
			h.NextCheckAt = max(m.now().Add(askEvery).UnixMilli(), obs.CooldownUntil)
			h.CooldownUntil = max(h.CooldownUntil, h.NextCheckAt)
			if obs.Reason != "" {
				h.Reason = obs.Reason
			}
			later(h.NextCheckAt)
			if _, err := m.store.UpsertAgentHealth(ctx, h); err != nil {
				return nil, err
			}
		}
	}
	return down, nil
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

// movedOnBy says what becomes of a step whose task is no longer where it waited: `resumed` when it was the step itself
// that moved it on, else `normal`.
func (m *Manager) movedOnBy(ctx context.Context, rec store.TaskRecoveryRecord) (store.RecoveryState, error) {
	switch rec.Stage {
	case store.RecoveryStageWork:
		if att, err := m.store.FindAttemptByOperationID(ctx, operationID(rec)); err == nil {
			_, err = m.store.GetAttemptSession(ctx, rec.IterationID, rec.TaskID, att.AttemptNo)
			if err == nil {
				return store.RecoveryStateResumed, nil
			}
			if !errors.Is(err, domain.ErrNotFound) {
				return "", err
			}
		} else if !errors.Is(err, domain.ErrNotFound) {
			return "", err
		}
	case store.RecoveryStageReview:
		run, err := m.store.GetLatestVerificationRun(ctx, rec.IterationID, rec.TaskID)
		if err != nil && !errors.Is(err, domain.ErrNotFound) {
			return "", err
		}
		if err == nil && run.OpenOperationID == operationID(rec) {
			return store.RecoveryStateResumed, nil
		}
	}
	return store.RecoveryStateNormal, nil
}

// begunOnly reports whether the task's latest attempt is the one this step made, without a session: it was cut off
// between the two, and is to be taken again under the same operation.
func (m *Manager) begunOnly(ctx context.Context, rec store.TaskRecoveryRecord, current int) (bool, error) {
	att, err := m.store.FindAttemptByOperationID(ctx, operationID(rec))
	if errors.Is(err, domain.ErrNotFound) || err == nil && att.AttemptNo != current {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	_, err = m.store.GetAttemptSession(ctx, rec.IterationID, rec.TaskID, att.AttemptNo)
	if errors.Is(err, domain.ErrNotFound) {
		return true, nil
	}
	return false, err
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
		if task.CurrentAttempt == 0 || rec.LastAttemptNo == 0 || task.CurrentAttempt <= rec.LastAttemptNo {
			return true, nil
		}
		return m.begunOnly(ctx, rec, task.CurrentAttempt)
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
