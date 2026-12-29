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

// An agent is judged by the jobs it is given, whichever iteration they are of. One job that fails with it says little: it
// may be the job. Two in a row, and the agent rests: an hour, then two, then four, and after each rest one job finds out
// whether it is back. Only something handed in clears what was counted. With nobody else to do the work, an agent is tried
// after an hour however long its rest is, so that a night with everybody out is noticed to be over.

// AgentFailure is a session that ended through the agent's own fault: it crashed, fell silent, or was out of reach or of
// quota.
type AgentFailure struct {
	AgentID string
	Job     string // "iteration/task"
	Began   int64  // the session, or its turn; 0 when that is not known
	Ended   int64  // told again, it is not counted twice; 0 when it is told only once
	Signal  FailureSignal
	Out     bool // the agent is to rest whatever was counted: whoever else could work is out as well
}

func (f AgentFailure) class(now time.Time) Classification { return classifyAt(f.Signal, now) }

// jobOf names the job of a failure.
func jobOf(req HandleFailureRequest) string { return req.IterationID + "/" + req.TaskID }

// NoteAgentFailed counts a failure that recovery itself has nothing to do about. counted is false when it had been told
// before; alone means that no other job has failed with the agent since it last did one.
func (m *Manager) NoteAgentFailed(ctx context.Context, f AgentFailure) (counted, alone bool, err error) {
	plan := PlanFor(store.RecoveryStageWork, f.class(m.now()).Class)
	if !plan.Benched || f.AgentID == "" {
		return true, true, nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	h, err := m.healthLocked(ctx, f.AgentID)
	if err != nil {
		return false, false, err
	}
	if f.Ended > 0 && f.Ended <= h.FailedAt {
		return false, h.FailedJob == f.Job, nil
	}
	rest, _, err := m.countLocked(ctx, f, plan)
	if err != nil {
		return false, false, err
	}
	if rest || f.Out {
		if err := m.benchLocked(ctx, f); err != nil {
			return false, false, err
		}
	} else if f.Ended > 0 {
		if h, err = m.healthLocked(ctx, f.AgentID); err != nil {
			return false, false, err
		}
		h.FailedAt = m.now().UnixMilli()
		_, err = m.store.UpsertAgentHealth(ctx, h)
	}
	if err == nil {
		h, err = m.healthLocked(ctx, f.AgentID)
	}
	return true, h.FailedJob == f.Job, err
}

func (m *Manager) healthLocked(ctx context.Context, agentID string) (store.AgentHealthRecord, error) {
	h, err := m.store.GetAgentHealth(ctx, agentID)
	if errors.Is(err, domain.ErrNotFound) {
		return store.AgentHealthRecord{AgentID: agentID, Status: string(roles.AgentAvailable)}, nil
	}
	return h, err
}

// countLocked counts a failure that is the agent's own. rest says whether the agent is to rest now. shared says that other
// jobs fail with it as well, so that it is not this one. Jobs that were all at work when the first of them failed, or fail
// before that one is tried again, have seen the same thing go wrong, which counts once: the network was away for a moment.
func (m *Manager) countLocked(ctx context.Context, f AgentFailure, plan Plan) (rest, shared bool, err error) {
	if f.AgentID == "" {
		return false, false, nil
	}
	h, err := m.healthLocked(ctx, f.AgentID)
	now := m.now().UnixMilli()
	switch {
	case err != nil:
		return false, false, err
	case h.Status != string(roles.AgentAvailable):
		return true, true, nil
	case plan.Retries == 0:
		return true, true, nil // it says itself that it cannot work
	case h.FailedJob == f.Job:
		return false, false, nil
	case h.FailedJob == "":
		h.FailedJob, h.FailedAt = f.Job, now
		_, err = m.store.UpsertAgentHealth(ctx, h)
		return false, false, err
	case f.Began > 0 && f.Began <= h.FailedAt, now-h.FailedAt < m.policy.InitialBackoff.Milliseconds():
		return false, true, nil
	}
	return true, true, nil
}

// soonest is how long an agent is left alone at the very least.
const soonest = 5 * time.Minute

// benchLocked takes an agent out of use for a while. A limit that names its end is waited for; when it was over and the
// agent still could not work, the rests get longer all the same.
func (m *Manager) benchLocked(ctx context.Context, f AgentFailure) error {
	if f.AgentID == "" {
		return nil
	}
	h, err := m.healthLocked(ctx, f.AgentID)
	if err != nil {
		return err
	}
	now := m.now()
	cls := f.class(now)
	named := cls.ResetsAtMs
	if named == 0 && cls.RetryAfterMs > 0 {
		named = now.UnixMilli() + cls.RetryAfterMs
	}
	job := f.Job
	if h.FailedJob != "" && h.FailedJob != job {
		job = store.ManyJobs
	}
	if h.Status != string(roles.AgentAvailable) && h.FailedAt > 0 && (f.Began > 0 && f.Began <= h.FailedAt || f.Began == 0 && h.CooldownUntil > now.UnixMilli()) {
		// It rests since before this one failed, which was begun earlier still.
		if named > h.CooldownUntil {
			h.CooldownUntil, h.NextCheckAt = named, named
		}
		h.FailedJob = job
		_, err = m.store.UpsertAgentHealth(ctx, h)
		return err
	}
	rested := h.CheckCount // rests without anything handed in after them
	until := now.Add(NextCheckInterval(m.policy, rested)).UnixMilli()
	early := now.UnixMilli()
	if f.Began > 0 {
		early = f.Began
	}
	early = max(early+NextCheckInterval(m.policy, 0).Milliseconds(), now.Add(soonest).UnixMilli())
	if named > now.UnixMilli() {
		if rested == 0 {
			until, early = named, named
		} else {
			until, early = max(named, now.Add(NextCheckInterval(m.policy, rested-1)).UnixMilli()), max(named, early)
		}
	}
	status := roles.AgentUnavailable
	if cls.Class == ClassAgentQuota {
		status = roles.AgentQuotaExhausted
	}
	_, err = m.store.UpsertAgentHealth(ctx, store.AgentHealthRecord{
		AgentID:         f.AgentID,
		Status:          string(status),
		Reason:          cls.Reason,
		FailureCategory: string(cls.Class),
		LastError:       f.Signal.ErrorMessage,
		CooldownUntil:   until,
		NextCheckAt:     min(early, until),
		CheckCount:      rested + 1,
		FailedJob:       job,
		FailedAt:        now.UnixMilli(),
	})
	return err
}

// NobodyWorks reports whether every agent that may do the work of an iteration rests, or has failed with whatever it was
// given last. Whoever fails then is not to be told from them.
func (m *Manager) NobodyWorks(ctx context.Context, iterationID string) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	candidates, err := m.candidatesForStage(ctx, iterationID, store.RecoveryStageWork)
	if err != nil {
		return false, err
	}
	approved := m.approvedAgents(ctx, iterationID)
	for _, c := range candidates {
		if _, ok := approved[c.AgentID]; !ok && approved != nil {
			continue
		}
		if h, err := m.healthLocked(ctx, c.AgentID); err != nil || h.Status == string(roles.AgentAvailable) && h.FailedJob == "" {
			return false, err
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

// heardBackLocked takes in that the gateway calls an agent that rests available. By itself that only says that it knows
// nothing against it, which is all it can ever say of an agent whose quota it cannot read: taken for a recovery, the rests
// would begin anew each time, all night long. What it had said against the agent itself it may take back. Where it does
// see the end of the trouble, a job may find out at once; what was counted stays until something is handed in.
func (m *Manager) heardBackLocked(ctx context.Context, h store.AgentHealthRecord, obs HealthObservation) (back bool, err error) {
	if h.FailedJob == "" && h.FailureCategory == "" {
		return true, m.backLocked(ctx, h.AgentID, "gateway_recovered")
	}
	sees := h.Reason == reasonHostOffline || h.Status == string(roles.AgentQuotaExhausted) && obs.QuotaSeenAt > h.FailedAt
	if now := m.now().UnixMilli(); sees && h.NextCheckAt > now {
		h.CooldownUntil, h.NextCheckAt = now, now
		_, err = m.store.UpsertAgentHealth(ctx, h)
	}
	return false, err
}

// HearFromGateway takes in what the gateway says about an agent by itself.
func (m *Manager) HearFromGateway(ctx context.Context, obs HealthObservation) (store.AgentHealthRecord, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	h, err := m.healthLocked(ctx, obs.AgentID)
	if err != nil {
		return h, err
	}
	if obs.Available {
		if h.Status != string(roles.AgentAvailable) {
			if _, err := m.heardBackLocked(ctx, h, obs); err != nil {
				return h, err
			}
		}
		return m.healthLocked(ctx, obs.AgentID)
	}
	h.Status, h.Reason = obs.Status, obs.Reason
	if h.Status == "" {
		h.Status = string(roles.AgentUnavailable)
	}
	until := obs.CooldownUntil
	if now := m.now(); until <= now.UnixMilli() {
		until = now.Add(NextCheckInterval(m.policy, 0)).UnixMilli()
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
			rec.CooldownUntil = now.Add(NextCheckInterval(m.policy, 0)).UnixMilli()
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

// firstLocked returns the first candidate that can work now, or may be tried, leaving out those that are down.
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
	health = roles.For(rec.IterationID+"/"+rec.TaskID, health)
	for id := range down {
		health[id] = roles.AgentAvailability{Status: roles.AgentUnavailable, Reason: "gateway_says_out"}
	}
	for {
		sel, err := roles.SelectOrTry(candidates, health, approved)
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
		return min(h.CooldownUntil, h.NextCheckAt) <= nowMs, nil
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

// asksLast is how long a question to the main agent may take before somebody else gets its trial.
const asksLast = 45 * time.Minute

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
	if nowMs-h.UpdatedAt < asksLast.Milliseconds() {
		// The main agent's session stays open while it rests: only right after it was asked does that mean it is at it.
		if ivs, err := m.store.ListReworkInterventions(ctx, iterID, taskID); err != nil {
			return false, err
		} else if n := len(ivs); n > 0 && !ivs[n-1].State.IsTerminal() && ivs[n-1].AgentID == h.AgentID {
			return true, nil
		}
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
		rests := h.CooldownUntil > nowMs || h.CooldownUntil == 0
		st := roles.AgentAvailability{Status: roles.AgentStatus(h.Status), Reason: h.Reason}
		if rests && (h.NextCheckAt == 0 || h.NextCheckAt > nowMs) {
			out[h.AgentID] = st
			continue
		}
		busy, err := m.onTrial(ctx, h, nowMs)
		if err != nil {
			return nil, err
		}
		if st.Trial = true; rests {
			st.Early = h.NextCheckAt
		} else {
			st.Status = roles.AgentAvailable
		}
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
		if cur, ok := out[c.AgentID]; ok && cur.Status != roles.AgentAvailable && cur.Status != "" && cur.Early == 0 {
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

// whenBackLocked is when a job that every candidate has had may be tried again: when the first of those that rest may be,
// after an hour at the latest. all says whether every one of them rests.
func (m *Manager) whenBackLocked(ctx context.Context, candidates []domain.RoleCandidate, approved map[string]struct{}) (at int64, all bool, err error) {
	at, all = m.now().Add(NextCheckInterval(m.policy, 0)).UnixMilli(), true
	first := int64(0)
	for _, c := range candidates {
		if _, ok := approved[c.AgentID]; !ok && approved != nil {
			continue
		}
		h, err := m.healthLocked(ctx, c.AgentID)
		if err != nil {
			return 0, false, err
		}
		if h.Status == string(roles.AgentAvailable) {
			all = false
		} else if h.NextCheckAt > 0 && (first == 0 || h.NextCheckAt < first) {
			first = h.NextCheckAt
		}
	}
	if first > 0 && (all || first < at) {
		at = first
	}
	return at, all, nil
}
