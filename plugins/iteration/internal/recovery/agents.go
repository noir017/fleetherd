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

// Whether an agent is out of quota or out of reach is the gateway's to say. It holds for every iteration, and for as long
// as the gateway says. Any other failure of its own (it crashed, fell silent, lost the network) counts against an agent in
// that iteration alone: there it is left alone for a while that doubles, then one job finds out whether it is back, and
// once it has had its tries it gets one an hour. Only something handed in clears what was counted.

// AgentFailure is a session that ended through the agent's own fault.
type AgentFailure struct {
	AgentID string
	Job     string // "iteration/task"
	Began   int64  // the session, or its turn; 0 when that is not known
	Ended   int64  // told again, it is not counted twice; 0 when it is told only once
	Signal  FailureSignal
}

// jobOf names the job of a failure.
func jobOf(req HandleFailureRequest) string { return req.IterationID + "/" + req.TaskID }

// NoteAgentFailed counts a failure that recovery itself has nothing to do about. counted is false when it had been told
// before.
func (m *Manager) NoteAgentFailed(ctx context.Context, f AgentFailure) (counted bool, err error) {
	plan := PlanFor(store.RecoveryStageWork, Classify(f.Signal).Class)
	if !plan.Benched || f.AgentID == "" {
		return true, nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	iterationID, _, _ := strings.Cut(f.Job, "/")
	if h, err := m.healthLocked(ctx, store.AgentIn(iterationID, f.AgentID)); err != nil || f.Ended > 0 && f.Ended <= h.FailedAt {
		return false, err
	}
	_, err = m.countLocked(ctx, f, plan)
	return true, err
}

func (m *Manager) healthLocked(ctx context.Context, key string) (store.AgentHealthRecord, error) {
	h, err := m.store.GetAgentHealth(ctx, key)
	if errors.Is(err, domain.ErrNotFound) {
		return store.AgentHealthRecord{AgentID: key, Status: string(roles.AgentAvailable)}, nil
	}
	return h, err
}

// checkEvery is how often an agent that has had its tries gets one more.
const checkEvery = time.Hour

// countLocked counts a failure that is the agent's own. enough says that the job is for somebody else now. Sessions
// that were all at work when one of them failed have seen the same trouble: by themselves they do not use up its tries.
func (m *Manager) countLocked(ctx context.Context, f AgentFailure, plan Plan) (enough bool, err error) {
	if f.AgentID == "" {
		return false, nil
	}
	if m.health != nil {
		if obs, known, err := m.health.CheckAgent(ctx, f.AgentID); err == nil && known && !obs.Available {
			_, err = m.hearLocked(ctx, obs)
			return true, err
		}
	}
	iterationID, _, _ := strings.Cut(f.Job, "/")
	h, err := m.healthLocked(ctx, store.AgentIn(iterationID, f.AgentID))
	if err != nil {
		return false, err
	}
	if f.Began > 0 && f.Began <= h.FailedAt && h.CheckCount >= plan.Retries {
		return h.CheckCount > plan.Retries, nil
	}
	now, cls := m.now(), Classify(f.Signal)
	h.CheckCount++
	enough = h.CheckCount > plan.Retries
	rest := checkEvery
	if !enough {
		rest = ComputeBackoff(m.policy, h.CheckCount, 0)
	}
	h.Status = string(roles.AgentUnavailable)
	if cls.Class == ClassAgentQuota {
		h.Status = string(roles.AgentQuotaExhausted)
	}
	h.Reason, h.FailureCategory, h.LastError = cls.Reason, string(cls.Class), f.Signal.ErrorMessage
	h.CooldownUntil = now.Add(rest).UnixMilli()
	h.NextCheckAt, h.ProbeInFlightTaskID = h.CooldownUntil, ""
	h.FailedJob, h.FailedAt = f.Job, now.UnixMilli()
	_, err = m.store.UpsertAgentHealth(ctx, h)
	return enough, err
}

// NobodyWorks reports whether every agent that may do the work of an iteration is out, or has failed with whatever it was
// given last. Whoever fails then is not to be told from them.
func (m *Manager) NobodyWorks(ctx context.Context, iterationID string) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	candidates, err := m.candidatesForStage(ctx, iterationID, store.RecoveryStageWork)
	if err != nil {
		return false, err
	}
	approved := m.approvedAgents(ctx, iterationID)
	health, err := m.store.AgentHealthIn(ctx, iterationID, m.now().UnixMilli())
	if err != nil {
		return false, err
	}
	for _, c := range candidates {
		_, may := approved[c.AgentID]
		if _, out := health[c.AgentID]; !out && (may || approved == nil) {
			return false, nil
		}
	}
	return len(candidates) > 0, nil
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

// backLocked forgets all that is on record under key.
func (m *Manager) backLocked(ctx context.Context, key, reason string) error {
	_, err := m.store.UpsertAgentHealth(ctx, store.AgentHealthRecord{AgentID: key, Status: string(roles.AgentAvailable), Reason: reason})
	return err
}

// HearFromGateway takes in what the gateway says about an agent by itself.
func (m *Manager) HearFromGateway(ctx context.Context, obs HealthObservation) (store.AgentHealthRecord, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.hearLocked(ctx, obs)
}

func (m *Manager) hearLocked(ctx context.Context, obs HealthObservation) (store.AgentHealthRecord, error) {
	h, err := m.healthLocked(ctx, obs.AgentID)
	if err != nil {
		return h, err
	}
	if obs.Available {
		if h.Status != string(roles.AgentAvailable) {
			if err := m.backLocked(ctx, obs.AgentID, "gateway_recovered"); err != nil {
				return h, err
			}
		}
		return m.healthLocked(ctx, obs.AgentID)
	}
	h = store.AgentHealthRecord{AgentID: obs.AgentID, Status: obs.Status, Reason: obs.Reason, CooldownUntil: obs.CooldownUntil}
	if h.Status == "" {
		h.Status = string(roles.AgentUnavailable)
	}
	if now := m.now(); h.CooldownUntil <= now.UnixMilli() {
		h.CooldownUntil = now.Add(askEvery).UnixMilli()
	}
	h.NextCheckAt = h.CooldownUntil
	return m.store.UpsertAgentHealth(ctx, h)
}

// RecordAgentHealth is HearFromGateway for whoever may leave out which agent it is about.
func (m *Manager) RecordAgentHealth(ctx context.Context, obs HealthObservation) (store.AgentHealthRecord, error) {
	if strings.TrimSpace(obs.AgentID) == "" {
		return store.AgentHealthRecord{}, fmt.Errorf("%w: agentId is required", ErrInvalidInput)
	}
	return m.HearFromGateway(ctx, obs)
}

// RecordAgentSuccess forgets what was counted against an agent in an iteration: it has handed something in.
func (m *Manager) RecordAgentSuccess(ctx context.Context, iterationID, agentID string) error {
	if strings.TrimSpace(agentID) == "" {
		return nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()

	return m.backLocked(ctx, store.AgentIn(iterationID, agentID), "turn_succeeded")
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

// firstLocked returns the first candidate that can work now, or may be tried, leaving out those that are down.
func (m *Manager) firstLocked(
	ctx context.Context, rec store.TaskRecoveryRecord, candidates []domain.RoleCandidate, down map[string]bool, approved map[string]struct{},
) (domain.RoleCandidate, bool, error) {
	if approved == nil {
		approved = m.approvedAgents(ctx, rec.IterationID)
	}
	health, err := m.availability(ctx, rec.IterationID, candidates)
	if err != nil {
		return domain.RoleCandidate{}, false, err
	}
	health = roles.For(rec.IterationID+"/"+rec.TaskID, health)
	for id := range down {
		health[id] = roles.AgentAvailability{Status: roles.AgentUnavailable, Reason: "gateway_says_out"}
	}
	for {
		sel, err := roles.SelectCandidate(candidates, health, approved)
		if errors.Is(err, roles.ErrNoAvailableCandidate) {
			return domain.RoleCandidate{}, false, nil
		}
		if err != nil {
			return domain.RoleCandidate{}, false, err
		}
		id := sel.Candidate.AgentID
		if !health[id].Trial {
			return sel.Candidate, true, nil
		}
		if ok, err := m.trialLocked(ctx, id, rec.IterationID+"/"+rec.TaskID); err != nil || ok {
			return sel.Candidate, ok, err
		}
		health[id] = roles.AgentAvailability{Status: roles.AgentUnavailable, Reason: "on_trial"}
	}
}

// Trial gives the job iteration/task the one try an agent has there once its rest is over, whoever hands the job out. While that job is at it nobody else gets it, and it is the agent's until something is handed in.
func (m *Manager) Trial(ctx context.Context, agentID, iterationID, taskID string) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.trialLocked(ctx, agentID, iterationID+"/"+taskID)
}

func (m *Manager) trialLocked(ctx context.Context, agentID, self string) (bool, error) {
	iterationID, _, _ := strings.Cut(self, "/")
	h, err := m.healthLocked(ctx, store.AgentIn(iterationID, agentID))
	if err != nil || h.Status == string(roles.AgentAvailable) {
		return err == nil, err
	}
	nowMs := m.now().UnixMilli()
	since := h.CooldownUntil
	if h.FailedJob == self && since-h.FailedAt >= checkEvery.Milliseconds() {
		since += othersFirst.Milliseconds()
	}
	if h.ProbeInFlightTaskID == self || since > nowMs {
		return since <= nowMs, nil
	}
	if h.ProbeInFlightTaskID != "" {
		if busy, err := m.onTrial(ctx, h, agentID, nowMs); err != nil || busy {
			return false, err
		}
		h.ProbeInFlightTaskID = ""
		if _, err := m.store.UpsertAgentHealth(ctx, h); err != nil {
			return false, err
		}
	}
	return m.store.ClaimAgentProbeLock(ctx, h.AgentID, self, nowMs)
}

// othersFirst is for how long the job that failed last leaves the try of the hour to any other, or one that every agent
// dies of would have them all.
const othersFirst = time.Minute

// trialBegins is how long whoever got the trial has to begin with it.
const trialBegins = 10 * time.Second

// asksLast is how long a question to the main agent may take before somebody else gets its trial.
const asksLast = 45 * time.Minute

// onTrial reports whether the job that has the agent's trial is still at it, or only just got it.
func (m *Manager) onTrial(ctx context.Context, h store.AgentHealthRecord, agentID string, nowMs int64) (bool, error) {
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
	if nowMs-h.UpdatedAt < asksLast.Milliseconds() {
		// The main agent's session stays open while it rests: only right after it was asked does that mean it is at it.
		if ivs, err := m.store.ListReworkInterventions(ctx, iterID, taskID); err != nil {
			return false, err
		} else if n := len(ivs); n > 0 && !ivs[n-1].State.IsTerminal() && ivs[n-1].AgentID == agentID {
			return true, nil
		}
	}
	return m.store.AgentAtWork(ctx, agentID, iterID, taskID)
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

// AgentStates says of every agent that is not simply well how it is for an iteration: out, or on trial. One that nobody
// lists is available. It asks nobody but the store.
func (m *Manager) AgentStates(ctx context.Context, iterationID string) (map[string]roles.AgentAvailability, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.statesLocked(ctx, iterationID)
}

func (m *Manager) statesLocked(ctx context.Context, iterationID string) (map[string]roles.AgentAvailability, error) {
	health, err := m.store.AgentHealthIn(ctx, iterationID, m.now().UnixMilli())
	if err != nil {
		return nil, err
	}
	nowMs := m.now().UnixMilli()
	out := make(map[string]roles.AgentAvailability, len(health))
	for id, h := range health {
		st := roles.AgentAvailability{Status: roles.AgentStatus(h.Status), Reason: h.Reason}
		if h.CooldownUntil <= nowMs {
			busy, err := m.onTrial(ctx, h, id, nowMs)
			if err != nil {
				return nil, err
			}
			if st.Status, st.Trial = roles.AgentAvailable, true; busy {
				st.Holder = h.ProbeInFlightTaskID
			}
		}
		out[id] = st
	}
	return out, nil
}

// availability adds what the gateway knows right now about the candidates that could work.
func (m *Manager) availability(ctx context.Context, iterationID string, candidates []domain.RoleCandidate) (map[string]roles.AgentAvailability, error) {
	out, err := m.statesLocked(ctx, iterationID)
	if err != nil || m.health == nil {
		return out, err
	}
	for _, c := range candidates {
		if cur, ok := out[c.AgentID]; ok && cur.Status != roles.AgentAvailable {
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

// whenBackLocked is when a job that every candidate has had may be tried again: when the first of those that are out may
// be back, after an hour at the latest if there is one that is not. all says whether every one of them is out: one that has
// failed once since it last handed something in is not.
func (m *Manager) whenBackLocked(ctx context.Context, iterationID string, candidates []domain.RoleCandidate, approved map[string]struct{}) (at int64, all bool, err error) {
	health, err := m.store.AgentHealthIn(ctx, iterationID, m.now().UnixMilli())
	if err != nil {
		return 0, false, err
	}
	at, all = m.now().Add(checkEvery).UnixMilli(), true
	first := int64(0)
	for _, c := range candidates {
		if _, ok := approved[c.AgentID]; !ok && approved != nil {
			continue
		}
		h, out := health[c.AgentID]
		all = all && out && h.CheckCount != 1
		if out && (first == 0 || h.CooldownUntil < first) {
			first = h.CooldownUntil
		}
	}
	if first > 0 && (all || first < at) {
		at = first
	}
	return at, all, nil
}
