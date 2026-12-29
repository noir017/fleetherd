package recovery

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"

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
		AgentID: agentID,
		Status:  string(roles.AgentAvailable),
		Reason:  "turn_succeeded",
	})
	return err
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
	return m.pickLocked(ctx, rec.IterationID, candidates, rec.LastAgentID, triedAgents(rec), approved)
}

// pickLocked returns prefer if it may and can work, else the first candidate by priority that is not in tried.
func (m *Manager) pickLocked(
	ctx context.Context, iterationID string, candidates []domain.RoleCandidate, prefer string, tried []string, approved map[string]struct{},
) (domain.RoleCandidate, bool, error) {
	if approved == nil {
		approved = m.approvedAgents(ctx, iterationID)
	}
	health, err := m.availability(ctx, candidates)
	if err != nil {
		return domain.RoleCandidate{}, false, err
	}
	fresh := make([]domain.RoleCandidate, 0, len(candidates))
	for _, c := range candidates {
		if c.AgentID == prefer && !slices.Contains(tried, prefer) {
			if sel, err := roles.SelectCandidate([]domain.RoleCandidate{c}, health, approved); err == nil {
				return sel.Candidate, true, nil
			}
		}
		if !slices.Contains(tried, c.AgentID) {
			fresh = append(fresh, c)
		}
	}
	sel, err := roles.SelectCandidate(fresh, health, approved)
	if err != nil {
		return domain.RoleCandidate{}, false, nil
	}
	return sel.Candidate, true, nil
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

// availability says which candidates can work now: a rest that is over is over, and what the gateway knows counts too.
func (m *Manager) availability(ctx context.Context, candidates []domain.RoleCandidate) (map[string]roles.AgentAvailability, error) {
	list, err := m.store.ListAgentHealth(ctx)
	if err != nil {
		return nil, err
	}
	nowMs := m.now().UnixMilli()
	out := make(map[string]roles.AgentAvailability, len(list))
	for _, h := range list {
		if h.CooldownUntil > 0 && h.CooldownUntil <= nowMs {
			continue
		}
		out[h.AgentID] = roles.AgentAvailability{Status: roles.AgentStatus(h.Status), Reason: h.Reason}
	}
	if m.health == nil {
		return out, nil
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
