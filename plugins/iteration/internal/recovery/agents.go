package recovery

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/roles"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// benchLocked takes an agent out of use for a while. A limit that names its end is waited for; otherwise every further
// failure after a rest makes the next rest longer.
func (m *Manager) benchLocked(ctx context.Context, agentID string, cls Classification, errMsg string) error {
	if agentID == "" {
		return nil
	}
	now := m.now()
	prev, err := m.store.GetAgentHealth(ctx, agentID)
	if err != nil && !errors.Is(err, domain.ErrNotFound) {
		return err
	}
	count := 0
	if err == nil && prev.Status != string(roles.AgentAvailable) {
		count = prev.CheckCount
		if prev.CooldownUntil <= now.UnixMilli() { // else another of its jobs failed in the same stretch
			count++
		}
	}
	status, rest := roles.AgentUnavailable, m.policy.UnavailableCooldownDefault
	if cls.Class == ClassAgentQuota {
		status, rest = roles.AgentQuotaExhausted, m.policy.QuotaCooldownDefault
	}
	until := now.Add(max(rest, NextCheckInterval(m.policy, count))).UnixMilli()
	if cls.ResetsAtMs > now.UnixMilli() {
		until = cls.ResetsAtMs
	} else if cls.RetryAfterMs > 0 {
		until = now.UnixMilli() + cls.RetryAfterMs
	}
	_, err = m.store.UpsertAgentHealth(ctx, store.AgentHealthRecord{
		AgentID:         agentID,
		Status:          string(status),
		Reason:          cls.Reason,
		FailureCategory: string(cls.Class),
		LastError:       errMsg,
		CooldownUntil:   until,
		NextCheckAt:     until,
		CheckCount:      count,
	})
	return err
}

// NoteAgentFailed takes an agent out of use when the failure of some session of its is the agent's own.
func (m *Manager) NoteAgentFailed(ctx context.Context, agentID string, sig FailureSignal) error {
	cls := classifyAt(sig, m.now())
	if !PlanFor(store.RecoveryStageWork, cls.Class).Benched {
		return nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.benchLocked(ctx, agentID, cls, sig.ErrorMessage)
}

// hadItsTriesLocked counts a failure that is the agent's own, whichever job it was with. rest says whether the agent is to
// rest now: after as many in a row as one job gives it, or after the one try it has once a rest is over. Jobs that were
// all at work when the first thing went wrong have seen the same thing go wrong, and count as one. shared says that other
// jobs of the agent fail as well, so that it is not this one.
func (m *Manager) hadItsTriesLocked(ctx context.Context, req HandleFailureRequest, plan Plan) (rest, shared bool, err error) {
	if req.AgentID == "" {
		return false, false, nil
	}
	h, err := m.store.GetAgentHealth(ctx, req.AgentID)
	if errors.Is(err, domain.ErrNotFound) {
		h, err = store.AgentHealthRecord{AgentID: req.AgentID, Status: string(roles.AgentAvailable)}, nil
	}
	if err != nil {
		return false, false, err
	}
	if h.Status != string(roles.AgentAvailable) {
		return true, true, nil
	}
	if h.CheckCount == 1 {
		if began, err := m.began(ctx, req); err != nil {
			return false, false, err
		} else if began > 0 && began <= h.UpdatedAt {
			return false, true, nil
		}
	}
	if h.CheckCount++; h.CheckCount > plan.Retries {
		return true, false, nil
	}
	_, err = m.store.UpsertAgentHealth(ctx, h)
	return false, false, err
}

// began is when the session that failed was begun, 0 when that is not known.
func (m *Manager) began(ctx context.Context, req HandleFailureRequest) (int64, error) {
	var at int64
	var err error
	switch req.Stage {
	case store.RecoveryStageWork:
		var s store.AttemptSession
		s, err = m.store.GetAttemptSession(ctx, req.IterationID, req.TaskID, req.AttemptNo)
		at = s.CreatedAt
	case store.RecoveryStageReview:
		var v store.VerificationRun
		v, err = m.store.GetVerificationRun(ctx, req.IterationID, req.TaskID, req.AttemptNo)
		at = v.CreatedAt
	}
	if errors.Is(err, domain.ErrNotFound) {
		return 0, nil
	}
	return at, err
}

// backLocked: the agent has shown that it works. All that was counted against it is forgotten.
func (m *Manager) backLocked(ctx context.Context, agentID, reason string) error {
	if strings.TrimSpace(agentID) == "" {
		return nil
	}
	_, err := m.store.UpsertAgentHealth(ctx, store.AgentHealthRecord{AgentID: agentID, Status: string(roles.AgentAvailable), Reason: reason})
	return err
}

// reasonHostOffline is limits.CodeHostOffline: the one trouble whose end the gateway sees for itself.
const reasonHostOffline = "host_offline"

// provenBack reports whether the gateway knows that an agent is well again. "Available" by itself only says that it
// knows nothing against it, which is all it can ever say of an agent whose quota it cannot read. Taken for a recovery,
// the rests would begin anew each time, all night long.
func provenBack(h store.AgentHealthRecord, obs HealthObservation) bool {
	if !obs.Available {
		return false
	}
	return h.Reason == reasonHostOffline || h.Status == string(roles.AgentQuotaExhausted) && obs.QuotaSeenAt > h.UpdatedAt
}

// HearFromGateway takes in what the gateway says about an agent by itself.
func (m *Manager) HearFromGateway(ctx context.Context, obs HealthObservation) (store.AgentHealthRecord, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	h, err := m.store.GetAgentHealth(ctx, obs.AgentID)
	if errors.Is(err, domain.ErrNotFound) {
		h, err = store.AgentHealthRecord{AgentID: obs.AgentID, Status: string(roles.AgentAvailable)}, nil
	}
	if err != nil {
		return h, err
	}
	if obs.Available {
		if h.Status == string(roles.AgentAvailable) || !provenBack(h, obs) {
			return h, nil
		}
		return h, m.backLocked(ctx, obs.AgentID, "gateway_event_recovered")
	}
	now := m.now()
	if h.Status == string(roles.AgentAvailable) {
		h.CheckCount = 0
	}
	h.Status, h.Reason = obs.Status, obs.Reason
	if h.Status == "" {
		h.Status = string(roles.AgentUnavailable)
	}
	until := obs.CooldownUntil
	if until <= now.UnixMilli() {
		until = now.Add(m.policy.UnavailableCooldownDefault).UnixMilli()
	}
	h.CooldownUntil = max(h.CooldownUntil, until)
	h.NextCheckAt = h.CooldownUntil
	return m.store.UpsertAgentHealth(ctx, h)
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

	return m.backLocked(ctx, agentID, "turn_succeeded")
}

// pick chooses who does rec's stage again: the agent it was with when it can, else the next one who has not had it.
func (m *Manager) pick(ctx context.Context, rec store.TaskRecoveryRecord, approved map[string]struct{}) (domain.RoleCandidate, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if rec.Stage == store.RecoveryStageLand {
		return domain.RoleCandidate{}, true, nil
	}
	candidates, err := m.candidatesForStage(ctx, rec.IterationID, rec.Stage)
	if err != nil {
		return domain.RoleCandidate{}, false, err
	}
	return m.pickLocked(ctx, rec, candidates, rec.LastAgentID, triedAgents(rec), approved)
}

// pickLocked returns prefer if it may and can work, else the first candidate by priority that is not in tried.
func (m *Manager) pickLocked(
	ctx context.Context, rec store.TaskRecoveryRecord, candidates []domain.RoleCandidate, prefer string, tried []string, approved map[string]struct{},
) (domain.RoleCandidate, bool, error) {
	inOrder := make([]domain.RoleCandidate, 0, len(candidates))
	for _, c := range candidates {
		if c.AgentID == prefer && !slices.Contains(tried, prefer) {
			inOrder = append([]domain.RoleCandidate{c}, inOrder...)
		} else if !slices.Contains(tried, c.AgentID) {
			inOrder = append(inOrder, c)
		}
	}
	return m.firstLocked(ctx, rec, inOrder, nil, approved)
}

// firstLocked returns the first candidate that can work now, leaving out those that are down.
func (m *Manager) firstLocked(
	ctx context.Context, rec store.TaskRecoveryRecord, candidates []domain.RoleCandidate, down map[string]bool, approved map[string]struct{},
) (domain.RoleCandidate, bool, error) {
	if approved == nil {
		approved = m.approvedAgents(ctx, rec.IterationID)
	}
	health, err := m.availability(ctx, candidates)
	if err != nil {
		return domain.RoleCandidate{}, false, err
	}
	for _, c := range candidates {
		if _, err := roles.SelectCandidate([]domain.RoleCandidate{c}, health, approved); err != nil || down[c.AgentID] {
			continue
		}
		if health[c.AgentID].Trial {
			if ok, err := m.trialLocked(ctx, c.AgentID, rec.IterationID+"/"+rec.TaskID); err != nil {
				return domain.RoleCandidate{}, false, err
			} else if !ok {
				continue
			}
		}
		return c, true, nil
	}
	return domain.RoleCandidate{}, false, nil
}

// Trial gives the job iteration/task the one try an agent has once its rest is over, whoever is to hand the job out.
// While that job is at it nobody else gets it, and it is the agent's until something is handed in.
func (m *Manager) Trial(ctx context.Context, agentID, iterationID, taskID string) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.trialLocked(ctx, agentID, iterationID+"/"+taskID)
}

func (m *Manager) trialLocked(ctx context.Context, agentID, self string) (bool, error) {
	h, err := m.store.GetAgentHealth(ctx, agentID)
	if errors.Is(err, domain.ErrNotFound) || err == nil && h.Status == string(roles.AgentAvailable) {
		return true, nil
	}
	if err != nil {
		return false, err
	}
	nowMs := m.now().UnixMilli()
	if h.ProbeInFlightTaskID == self {
		return h.CooldownUntil <= nowMs, nil
	}
	if h.ProbeInFlightTaskID != "" {
		if busy, err := m.onTrial(ctx, h, nowMs); err != nil || busy {
			return false, err
		}
		h.ProbeInFlightTaskID = ""
		if _, err := m.store.UpsertAgentHealth(ctx, h); err != nil {
			return false, err
		}
	}
	return m.store.ClaimAgentProbeLock(ctx, agentID, self, nowMs)
}

// trialBegins is how long whoever got the trial has to begin with it.
const trialBegins = 10 * time.Second

// onTrial reports whether the job that has the agent's trial is still at it, or only just got it.
func (m *Manager) onTrial(ctx context.Context, h store.AgentHealthRecord, nowMs int64) (bool, error) {
	if h.ProbeInFlightTaskID == "" {
		return false, nil
	}
	if _, ok := m.starting[h.ProbeInFlightTaskID]; ok || nowMs-h.UpdatedAt < trialBegins.Milliseconds() {
		return true, nil
	}
	iterID, taskID, ok := strings.Cut(h.ProbeInFlightTaskID, "/")
	if !ok {
		return false, nil
	}
	return m.store.AgentAtWork(ctx, h.AgentID, iterID, taskID)
}

func (m *Manager) approvedAgents(ctx context.Context, iterationID string) map[string]struct{} {
	cfg, ok, err := m.store.GetDispatchConfig(ctx, iterationID)
	if err != nil || !ok || !cfg.HasApprovedAgents {
		return nil
	}
	out := make(map[string]struct{}, len(cfg.ApprovedAgents))
	for _, id := range cfg.ApprovedAgents {
		out[strings.TrimSpace(id)] = struct{}{}
	}
	return out
}

func (m *Manager) candidatesForStage(ctx context.Context, iterationID string, stage store.RecoveryStage) ([]domain.RoleCandidate, error) {
	if stage == store.RecoveryStageLand {
		return nil, nil
	}
	all, err := m.store.ListRoleCandidates(ctx, iterationID)
	if err != nil {
		return nil, err
	}
	role := roleOf(stage)
	return slices.DeleteFunc(all, func(c domain.RoleCandidate) bool { return c.Role != role }), nil
}

// AgentStates says of every agent that is not simply well how it is: resting, or on trial. One that nobody lists is
// available. It asks nobody but the store.
func (m *Manager) AgentStates(ctx context.Context) (map[string]roles.AgentAvailability, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.statesLocked(ctx)
}

func (m *Manager) statesLocked(ctx context.Context) (map[string]roles.AgentAvailability, error) {
	list, err := m.store.ListAgentHealth(ctx)
	if err != nil {
		return nil, err
	}
	nowMs := m.now().UnixMilli()
	out := make(map[string]roles.AgentAvailability, len(list))
	for _, h := range list {
		if h.Status == string(roles.AgentAvailable) || h.Status == "" {
			continue
		}
		if h.CooldownUntil > nowMs || h.CooldownUntil == 0 {
			out[h.AgentID] = roles.AgentAvailability{Status: roles.AgentStatus(h.Status), Reason: h.Reason}
			continue
		}
		busy, err := m.onTrial(ctx, h, nowMs)
		if err != nil {
			return nil, err
		}
		st := roles.AgentAvailability{Status: roles.AgentAvailable, Reason: h.Reason, Trial: true}
		if busy {
			st.Holder = h.ProbeInFlightTaskID
		}
		out[h.AgentID] = st
	}
	return out, nil
}

// availability adds what the gateway knows right now about the candidates that could work.
func (m *Manager) availability(ctx context.Context, candidates []domain.RoleCandidate) (map[string]roles.AgentAvailability, error) {
	out, err := m.statesLocked(ctx)
	if err != nil || m.health == nil {
		return out, err
	}
	for _, c := range candidates {
		if cur, ok := out[c.AgentID]; ok && cur.Status != roles.AgentAvailable && cur.Status != "" {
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
		out[c.AgentID] = roles.AgentAvailability{Status: st, Reason: obs.Reason}
	}
	return out, nil
}

// earliestCandidateCheckMs is when the first of the candidates may be back.
func (m *Manager) earliestCandidateCheckMs(ctx context.Context, candidates []domain.RoleCandidate) int64 {
	best := int64(0)
	for _, c := range candidates {
		if h, err := m.store.GetAgentHealth(ctx, c.AgentID); err == nil && h.NextCheckAt > 0 && (best == 0 || h.NextCheckAt < best) {
			best = h.NextCheckAt
		}
	}
	if best == 0 {
		best = m.now().Add(NextCheckInterval(m.policy, 0)).UnixMilli()
	}
	return best
}
