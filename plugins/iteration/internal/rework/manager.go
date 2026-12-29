package rework

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/execution"
	"github.com/noir017/fleetherd/plugins/iteration/internal/keylock"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planreview"
	"github.com/noir017/fleetherd/plugins/iteration/internal/recovery"
	"github.com/noir017/fleetherd/plugins/iteration/internal/roles"
	"github.com/noir017/fleetherd/plugins/iteration/internal/session"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/topicsclient"
	"github.com/noir017/fleetherd/plugins/iteration/internal/verification"
)

// Dependencies wires required and optional collaborators into rework.Manager.
type Dependencies struct {
	Store         *store.Store
	Topics        topicsclient.Client
	Starter       WorkerStarter
	Verifier      VerifierInvalidator
	Lease         PlannerLeaseClient
	PlanReview    *planreview.Manager
	Availability  AvailabilityProvider
	WakeScheduler func(ctx context.Context, iterationID, reason string)
	// Later has ApplyIntervention called for the task soon, so that the main agent's tool call only writes its
	// decision down. Without it the call carries the decision out itself.
	Later    func(iterationID, taskID string)
	Sessions *session.Opener // nil: one that needs no permission
	// OnOpened is called when a session was bound: the iteration may have been paused while it was opened.
	OnOpened func(ctx context.Context, iterationID string)
	Agents   func() AgentCare // nil: every agent is always there
	LeaseTTL time.Duration
	Now      func() time.Time
}

// A trigger's action from when it is counted until the worker, or the main agent, is started.
const (
	actionReworkDecided  = "rework_dispatched"
	actionManagerDecided = "manager_decided"
	actionManagerStarted = "manager_intervene"
)

// Unfinished returns the trigger whose action was decided and never started, "" when there is none.
func (m *Manager) Unfinished(ctx context.Context, iterationID, taskID string) (triggerKey string, err error) {
	t, err := m.unfinished(ctx, iterationID, taskID)
	return t.TriggerKey, err
}

func (m *Manager) unfinished(ctx context.Context, iterationID, taskID string) (store.ReworkTrigger, error) {
	triggers, err := m.store.ListReworkTriggers(ctx, iterationID, taskID)
	if err != nil || len(triggers) == 0 {
		return store.ReworkTrigger{}, err
	}
	last := triggers[len(triggers)-1]
	if last.ActionTaken != actionReworkDecided && last.ActionTaken != actionManagerDecided {
		return store.ReworkTrigger{}, nil
	}
	ivs, err := m.store.ListReworkInterventions(ctx, iterationID, taskID)
	if err != nil {
		return store.ReworkTrigger{}, err
	}
	if n := len(ivs); n > 0 && last.ActionTaken == actionManagerDecided && ivs[n-1].TriggerKey == last.TriggerKey {
		return store.ReworkTrigger{}, nil // its session is being opened, or ended: Reconcile's
	}
	return last, nil
}

// Resume starts what Unfinished found.
func (m *Manager) Resume(ctx context.Context, iterationID, taskID string) error {
	t, err := m.unfinished(ctx, iterationID, taskID)
	if err != nil || t.TriggerKey == "" {
		return err
	}
	return m.again(ctx, t)
}

func (m *Manager) again(ctx context.Context, t store.ReworkTrigger) error {
	in := TriggerInput{
		IterationID: t.IterationID, TaskID: t.TaskID, TriggerKey: t.TriggerKey, Source: TriggerSource(t.Source),
		AttemptNo: t.AttemptNo, Reason: t.Reason, ArtifactManifestHash: t.ManifestHash,
	}
	_ = json.Unmarshal([]byte(t.FindingsJSON), &in.Findings)
	_ = json.Unmarshal([]byte(t.EvidenceJSON), &in.Evidence)
	_, err := m.HandleTrigger(ctx, in)
	return err
}

// TriggerState says whether a trigger has been dealt with, and whether what was decided has been started.
func (m *Manager) TriggerState(ctx context.Context, iterationID, taskID, triggerKey string) (decided, started bool, err error) {
	t, found, err := m.store.GetReworkTrigger(ctx, iterationID, taskID, triggerKey)
	return found, found && t.ActionTaken != actionReworkDecided && t.ActionTaken != actionManagerDecided, err
}

// Manager implements I30: bounded automatic rework (preferring worker session reuse),
// single manager intervention under C3c planner lease with manager usage accounting,
// and structured human-blocking escalation isolated to the stuck task and its downstream.
type Manager struct {
	store         *store.Store
	topics        topicsclient.Client
	starter       WorkerStarter
	verifier      VerifierInvalidator
	lease         PlannerLeaseClient
	planReview    *planreview.Manager
	availability  AvailabilityProvider
	wakeScheduler func(ctx context.Context, iterationID, reason string)
	later         func(iterationID, taskID string)
	sessions      *session.Opener
	onOpened      func(ctx context.Context, iterationID string)
	agents        func() AgentCare
	leaseTTL      time.Duration
	now           func() time.Time

	// locks serializes what happens to one task: starting its rework may take a while.
	locks keylock.Locks
}

func (m *Manager) lockTask(iterationID, taskID string) func() {
	return m.locks.Lock(iterationID + "/" + taskID)
}

// lockTopic locks the task a manager intervention's topic is about.
func (m *Manager) lockTopic(ctx context.Context, topicID string) func() {
	iv, err := m.store.GetReworkInterventionByTopicID(ctx, topicID)
	if err != nil {
		return func() {}
	}
	return m.lockTask(iv.IterationID, iv.TaskID)
}

func NewManager(deps Dependencies) *Manager {
	ttl := deps.LeaseTTL
	if ttl <= 0 {
		ttl = DefaultLeaseTTL
	}
	nowFn := deps.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	sessions := deps.Sessions
	if sessions == nil {
		sessions = session.NewOpener(deps.Store, deps.Topics, nil)
	}
	return &Manager{
		store:         deps.Store,
		topics:        deps.Topics,
		starter:       deps.Starter,
		verifier:      deps.Verifier,
		lease:         deps.Lease,
		planReview:    deps.PlanReview,
		availability:  deps.Availability,
		wakeScheduler: deps.WakeScheduler,
		later:         deps.Later,
		sessions:      sessions,
		onOpened:      deps.OnOpened,
		agents:        deps.Agents,
		leaseTTL:      ttl,
		now:           nowFn,
	}
}

func (m *Manager) SetPolicy(ctx context.Context, iterationID string, maxReworks, maxManager int, actor string) (store.ReworkPolicy, error) {
	if strings.TrimSpace(actor) == "" {
		actor = "human"
	}
	return m.store.UpsertReworkPolicy(ctx, store.ReworkPolicy{
		IterationID:             strings.TrimSpace(iterationID),
		MaxReworks:              maxReworks,
		MaxManagerInterventions: maxManager,
		UpdatedBy:               actor,
	})
}

func (m *Manager) GetPolicy(ctx context.Context, iterationID string) (store.ReworkPolicy, error) {
	return m.store.GetReworkPolicy(ctx, strings.TrimSpace(iterationID))
}

func (m *Manager) SetTaskOverrides(ctx context.Context, iterationID, taskID string, maxReworks, maxManager *int, actor string) (store.TaskReworkState, error) {
	if strings.TrimSpace(actor) == "" {
		actor = "human"
	}
	return m.store.SetTaskReworkOverrides(ctx, strings.TrimSpace(iterationID), strings.TrimSpace(taskID), maxReworks, maxManager, actor)
}

func (m *Manager) GetState(ctx context.Context, iterationID, taskID string) (store.TaskReworkState, error) {
	return m.store.GetTaskReworkState(ctx, strings.TrimSpace(iterationID), strings.TrimSpace(taskID))
}

func (m *Manager) ListTriggers(ctx context.Context, iterationID, taskID string) ([]store.ReworkTrigger, error) {
	return m.store.ListReworkTriggers(ctx, strings.TrimSpace(iterationID), strings.TrimSpace(taskID))
}

func (m *Manager) ListInterventions(ctx context.Context, iterationID, taskID string) ([]store.ReworkIntervention, error) {
	return m.store.ListReworkInterventions(ctx, strings.TrimSpace(iterationID), strings.TrimSpace(taskID))
}

func (m *Manager) effectiveLimits(ctx context.Context, iterationID string, st store.TaskReworkState) (int, int, error) {
	pol, err := m.store.GetReworkPolicy(ctx, iterationID)
	if err != nil {
		return 0, 0, err
	}
	maxRew := pol.MaxReworks
	maxMgr := pol.MaxManagerInterventions
	if st.MaxReworksOverride != nil {
		maxRew = *st.MaxReworksOverride
	}
	if st.MaxManagerOverride != nil {
		maxMgr = *st.MaxManagerOverride
	}
	return maxRew, maxMgr, nil
}

// HandleTrigger evaluates a verification rejection, human acceptance rejection, landing failure,
// or execution failure, and deterministically performs automatic rework, manager intervention,
// human blocking, or non-counting ignore.
func (m *Manager) HandleTrigger(ctx context.Context, in TriggerInput) (*HandleResult, error) {
	iterID := strings.TrimSpace(in.IterationID)
	taskID := strings.TrimSpace(in.TaskID)
	defer m.lockTask(iterID, taskID)()
	triggerKey := strings.TrimSpace(in.TriggerKey)
	if iterID == "" || taskID == "" || triggerKey == "" || !in.Source.Valid() {
		return nil, fmt.Errorf("%w: iterationId, taskId, triggerKey, and valid source are required", ErrInvalidInput)
	}
	actor := strings.TrimSpace(in.Actor)
	if actor == "" {
		actor = "plugin:iteration"
	}

	it, err := m.store.GetIteration(ctx, iterID)
	if err != nil {
		return nil, err
	}
	task, err := m.store.GetTask(ctx, iterID, taskID)
	if err != nil {
		return nil, err
	}
	st, err := m.store.GetTaskReworkState(ctx, iterID, taskID)
	if err != nil {
		return nil, err
	}
	maxRew, maxMgr, err := m.effectiveLimits(ctx, iterID, st)
	if err != nil {
		return nil, err
	}

	// Respect C5b lifecycle state: paused or ended iterations must not dispatch rework or wake manager.
	switch it.Status {
	case domain.IterationPausedScheduling, domain.IterationPausedImmediate:
		return &HandleResult{
			IterationID:          iterID,
			TaskID:               taskID,
			TriggerKey:           triggerKey,
			Action:               ActionIterationPaused,
			Counted:              false,
			ReworkCount:          st.ReworkCount,
			MaxReworks:           maxRew,
			ManagerInterventions: st.ManagerInterventions,
			MaxManager:           maxMgr,
		}, nil
	case domain.IterationCompleted, domain.IterationTerminated:
		return &HandleResult{
			IterationID:          iterID,
			TaskID:               taskID,
			TriggerKey:           triggerKey,
			Action:               ActionIterationEnded,
			Counted:              false,
			ReworkCount:          st.ReworkCount,
			MaxReworks:           maxRew,
			ManagerInterventions: st.ManagerInterventions,
			MaxManager:           maxMgr,
		}, nil
	}

	// Strict idempotency: replayed events or restarts never double-count rework or re-invoke manager.
	if existing, found, err := m.store.GetReworkTrigger(ctx, iterID, taskID, triggerKey); err != nil {
		return nil, err
	} else if found && existing.ActionTaken == actionReworkDecided {
		// Counted, but the plugin went away before the worker was started.
		return m.executeReworkLocked(ctx, it, task, st, in, existing.Reason, existing.FindingsJSON, existing.EvidenceJSON, maxRew, maxMgr, actor, true)
	} else if found && existing.ActionTaken == actionManagerDecided {
		allRoles, err := m.store.ListRoleCandidates(ctx, iterID)
		if err != nil {
			return nil, err
		}
		return m.startManagerInterventionLocked(ctx, it, task, st, allRoles, filterRole(allRoles, domain.RoleManager), in, existing.Reason, existing.FindingsJSON, existing.EvidenceJSON, maxRew, maxMgr, actor, true)
	} else if found {
		res := &HandleResult{
			IterationID:          iterID,
			TaskID:               taskID,
			TriggerKey:           triggerKey,
			Action:               ActionDeduplicated,
			Deduplicated:         true,
			Counted:              existing.Counted,
			ReworkCount:          st.ReworkCount,
			MaxReworks:           maxRew,
			ManagerInterventions: st.ManagerInterventions,
			MaxManager:           maxMgr,
			ReusedSession:        st.LastReusedSession,
			AttemptNo:            existing.AttemptNo,
			InterventionNo:       existing.InterventionNo,
		}
		if st.BlockReportJSON != "" {
			var rep BlockReport
			if json.Unmarshal([]byte(st.BlockReportJSON), &rep) == nil {
				res.BlockReport = &rep
			}
		}
		return res, nil
	}

	// Non-counting check: network/transient, quota exhausted, unavailable, unknown outcome, cancelled
	// NEVER consume rework budget or trigger manager intervention.
	if in.FailureSignal != nil {
		cls := recovery.Classify(*in.FailureSignal)
		if isNonCountingClass(cls.Class) {
			reason := strings.TrimSpace(in.Reason)
			if reason == "" {
				reason = cls.Reason
			}
			_, updated, _, recErr := m.store.RecordReworkDecision(ctx, store.RecordReworkDecisionInput{
				IterationID: iterID,
				TaskID:      taskID,
				TriggerKey:  triggerKey,
				Source:      string(in.Source),
				Counted:     false,
				ActionTaken: string(ActionIgnoredNonCounting),
				NewState:    st.State,
				Reason:      reason,
				EventKind:   "rework.ignored_non_counting",
				Actor:       actor,
			})
			if recErr != nil {
				return nil, recErr
			}
			return &HandleResult{
				IterationID:          iterID,
				TaskID:               taskID,
				TriggerKey:           triggerKey,
				Action:               ActionIgnoredNonCounting,
				Counted:              false,
				ReworkCount:          updated.ReworkCount,
				MaxReworks:           maxRew,
				ManagerInterventions: updated.ManagerInterventions,
				MaxManager:           maxMgr,
				FailureClass:         cls.Class,
			}, nil
		}
	}

	reason := strings.TrimSpace(in.Reason)
	if reason == "" {
		reason = strings.TrimSpace(in.Summary)
	}
	if reason == "" {
		reason = string(in.Source)
	}
	findingsJSON, _ := json.Marshal(nonNilStrings(in.Findings))
	evidenceJSON, _ := json.Marshal(nonNilEvidence(in.Evidence))

	if in.To == recovery.LastPerson {
		return m.blockForHumanLocked(ctx, iterID, taskID, triggerKey, in, reason, string(findingsJSON), string(evidenceJSON), maxRew, maxMgr, in.WaitReason, in.Decision, actor)
	}

	// Branch 1: Automatic rework budget remaining.
	// Explicit human reopen of an accepted task always dispatches a rework attempt.
	if (st.ReworkCount < maxRew || task.Status == domain.TaskReopened) && in.To != recovery.LastManager {
		return m.executeReworkLocked(ctx, it, task, st, in, reason, string(findingsJSON), string(evidenceJSON), maxRew, maxMgr, actor, false)
	}

	// Branch 2: Automatic rework exhausted -> try manager intervention once (if configured & remaining), else block for human.
	allRoles, err := m.store.ListRoleCandidates(ctx, iterID)
	if err != nil {
		return nil, err
	}
	managers := filterRole(allRoles, domain.RoleManager)
	if in.WaitReason != "" && (len(managers) == 0 || st.ManagerInterventions >= maxMgr) {
		return m.blockForHumanLocked(ctx, iterID, taskID, triggerKey, in, reason, string(findingsJSON), string(evidenceJSON), maxRew, maxMgr, in.WaitReason, in.Decision, actor)
	}
	if len(managers) == 0 {
		return m.blockForHumanLocked(ctx, iterID, taskID, triggerKey, in, reason, string(findingsJSON), string(evidenceJSON), maxRew, maxMgr, "waiting_human_no_manager", "No manager agent is configured for this iteration; automatic rework limit reached.", actor)
	}
	if st.ManagerInterventions >= maxMgr {
		return m.blockForHumanLocked(ctx, iterID, taskID, triggerKey, in, reason, string(findingsJSON), string(evidenceJSON), maxRew, maxMgr, "waiting_human_rework_exhausted", "Automatic rework and manager intervention limits are both exhausted.", actor)
	}

	return m.startManagerInterventionLocked(ctx, it, task, st, allRoles, managers, in, reason, string(findingsJSON), string(evidenceJSON), maxRew, maxMgr, actor, false)
}

func (m *Manager) executeReworkLocked(
	ctx context.Context,
	it domain.Iteration,
	task domain.Task,
	st store.TaskReworkState,
	in TriggerInput,
	reason, findingsJSON, evidenceJSON string,
	maxRew, maxMgr int,
	actor string,
	decided bool,
) (*HandleResult, error) {
	if m.starter == nil {
		return nil, fmt.Errorf("%w: worker starter is unavailable", ErrInvalidInput)
	}
	cfg, _, err := m.store.GetDispatchConfig(ctx, it.ID)
	if err != nil {
		return nil, err
	}
	approved := resolveApprovedAgents(in.ApprovedAgents, cfg)
	allRoles, err := m.store.ListRoleCandidates(ctx, it.ID)
	if err != nil {
		return nil, err
	}
	workers := filterRole(allRoles, domain.RoleWorker)

	sessions, err := m.store.ListAttemptSessions(ctx, it.ID, task.ID)
	if err != nil {
		return nil, err
	}
	var prevSess *store.AttemptSession
	if len(sessions) > 0 {
		s := sessions[len(sessions)-1]
		prevSess = &s
	}

	var chosen domain.RoleCandidate
	var reuseTopicID string
	err = m.choose(ctx, it.ID, task.ID, func(avail map[string]roles.AgentAvailability) (string, error) {
		var err error
		chosen, reuseTopicID, err = selectWorkerForRework(workers, prevSess, st, avail, approved)
		return chosen.AgentID, err
	})
	if err != nil && anyApproved(workers, approved) {
		return nil, fmt.Errorf("%w: every worker is resting", recovery.ErrNotNow)
	}
	if err != nil {
		return m.blockForHumanLocked(ctx, it.ID, task.ID, in.TriggerKey, in, reason, findingsJSON, evidenceJSON, maxRew, maxMgr, "waiting_human_no_worker", fmt.Sprintf("No available approved worker candidate for rework: %v", err), actor)
	}

	opID := fmt.Sprintf("rework:%s:%s:%s", it.ID, task.ID, in.TriggerKey)
	// The slot first: without one nothing is written down, and the same trigger comes again later.
	if slots, ok := m.starter.(SlotTaker); ok {
		slot := execution.StartAttemptRequest{
			IterationID: it.ID, TaskID: task.ID, OperationID: opID,
			AgentID: chosen.AgentID, Model: chosen.Model, Thinking: chosen.Thinking,
		}
		if err := slots.TakeSlot(ctx, slot); err != nil {
			return nil, err
		}
	}

	m.dropVerdicts(ctx, it.ID, task.ID, reason, actor)
	updated := st
	if !decided {
		_, updated, _, err = m.store.RecordReworkDecision(ctx, store.RecordReworkDecisionInput{
			IterationID:     it.ID,
			TaskID:          task.ID,
			TriggerKey:      in.TriggerKey,
			Source:          string(in.Source),
			Counted:         true,
			IncrementRework: true,
			ActionTaken:     actionReworkDecided,
			NewState:        store.ReworkStateReworking,
			Reason:          reason,
			FindingsJSON:    findingsJSON,
			EvidenceJSON:    evidenceJSON,
			ManifestHash:    strings.TrimSpace(in.ArtifactManifestHash),
			TaskStatus:      domain.TaskRunning,
			TaskWaitReason:  "",
			EventKind:       "rework.started",
			Actor:           actor,
		})
		if err != nil {
			return nil, err
		}
	}

	feedback := BuildReworkFeedback(FeedbackInput{
		TaskID:               task.ID,
		TaskTitle:            task.Title,
		ReworkRound:          updated.ReworkCount,
		MaxReworks:           maxRew,
		Source:               in.Source,
		Reason:               reason,
		Summary:              in.Summary,
		Findings:             in.Findings,
		Evidence:             in.Evidence,
		ArtifactManifestHash: in.ArtifactManifestHash,
		RevisedApproach:      st.RevisedApproach,
	})

	freshWorktree := false
	if task.Status == domain.TaskReopened {
		if cfg.UseWorktree {
			freshWorktree = true
		} else if pol, pErr := m.store.GetWorkspacePolicy(ctx, it.ID); pErr == nil && pol.Mode == store.WorkspaceModeGitWorktree {
			freshWorktree = true
		}
	}
	startReq := buildStartAttemptReq(it.ID, task.ID, chosen, cfg, prevSess, reuseTopicID, feedback, opID, actor, freshWorktree)
	started, err := m.starter.StartAttempt(ctx, startReq)
	if err != nil {
		return nil, fmt.Errorf("dispatch rework attempt: %w", err)
	}

	actionTaken := "rework_new_session"
	if started.ReusedSession {
		actionTaken = "rework_same_session"
	}
	_ = m.store.UpdateReworkTriggerOutcome(ctx, it.ID, task.ID, in.TriggerKey, actionTaken, started.Session.AttemptNo, 0, started.ReusedSession, started.Session.TopicID)

	return &HandleResult{
		IterationID:          it.ID,
		TaskID:               task.ID,
		TriggerKey:           in.TriggerKey,
		Action:               ActionRework,
		Counted:              true,
		ReworkCount:          updated.ReworkCount,
		MaxReworks:           maxRew,
		ManagerInterventions: updated.ManagerInterventions,
		MaxManager:           maxMgr,
		ReusedSession:        started.ReusedSession,
		AttemptNo:            started.Session.AttemptNo,
		TopicID:              started.Session.TopicID,
		AgentID:              chosen.AgentID,
	}, nil
}

// dropVerdicts makes sure an old conclusion is not reused for the reworked result.
func (m *Manager) dropVerdicts(ctx context.Context, iterationID, taskID, reason, actor string) {
	if m.verifier != nil {
		_, _ = m.verifier.InvalidateForRework(ctx, iterationID, taskID, reason, actor)
	}
}

func (m *Manager) startManagerInterventionLocked(
	ctx context.Context,
	it domain.Iteration,
	task domain.Task,
	st store.TaskReworkState,
	allRoles, managers []domain.RoleCandidate,
	in TriggerInput,
	reason, findingsJSON, evidenceJSON string,
	maxRew, maxMgr int,
	actor string,
	decided bool,
) (*HandleResult, error) {
	if m.topics == nil {
		return nil, ErrTopicsUnavailable
	}
	cfg, _, err := m.store.GetDispatchConfig(ctx, it.ID)
	if err != nil {
		return nil, err
	}
	approved := resolveApprovedAgents(in.ApprovedAgents, cfg)
	var sel roles.SelectionResult
	err = m.choose(ctx, it.ID, task.ID, func(avail map[string]roles.AgentAvailability) (string, error) {
		var err error
		sel, err = roles.SelectOrTry(managers, avail, approved)
		return sel.Candidate.AgentID, err
	})
	if err != nil && anyApproved(managers, approved) {
		return nil, fmt.Errorf("%w: the main agent is resting", recovery.ErrNotNow)
	}
	if err != nil {
		return m.blockForHumanLocked(ctx, it.ID, task.ID, in.TriggerKey, in, reason, findingsJSON, evidenceJSON, maxRew, maxMgr, "waiting_human_manager_unavailable", fmt.Sprintf("Configured manager agent is unavailable or unapproved: %v", err), actor)
	}

	// Respect C6b separate manager daily token cap (shared usage_ledger scope="manager").
	if it.ManagerDailyTokenLimit > 0 && !decided {
		dayKey := m.now().UTC().Format("2006-01-02")
		if usedTokens, uErr := m.store.SumDailyUsage(ctx, it.ID, domain.UsageScopeManager, dayKey); uErr == nil && usedTokens >= it.ManagerDailyTokenLimit {
			return m.blockForHumanLocked(ctx, it.ID, task.ID, in.TriggerKey, in, reason, findingsJSON, evidenceJSON, maxRew, maxMgr, "waiting_human_manager_limit_reached", fmt.Sprintf("Manager daily token limit reached (%d/%d).", usedTokens, it.ManagerDailyTokenLimit), actor)
		}
	}

	nextIvNo := st.ManagerInterventions + 1
	if decided {
		nextIvNo = st.ManagerInterventions
	}
	plannerSessionID := fmt.Sprintf("rework-mgr:%s:%s:i%d", it.ID, task.ID, nextIvNo)
	leaseToken := ""
	if m.lease != nil {
		lease, leaseErr := m.lease.AcquirePlannerLease(ctx, it.ID, plannerSessionID, m.leaseTTL)
		if leaseErr != nil {
			if errors.Is(leaseErr, store.ErrPlannerLeaseHeld) {
				return &HandleResult{
					IterationID:          it.ID,
					TaskID:               task.ID,
					TriggerKey:           in.TriggerKey,
					Action:               ActionManagerLeaseHeld,
					Counted:              false,
					ReworkCount:          st.ReworkCount,
					MaxReworks:           maxRew,
					ManagerInterventions: st.ManagerInterventions,
					MaxManager:           maxMgr,
				}, nil
			}
			return nil, fmt.Errorf("acquire planner lease: %w", leaseErr)
		}
		leaseToken = lease.Token
	}

	m.dropVerdicts(ctx, it.ID, task.ID, reason, actor)
	updated := st
	if !decided {
		_, updated, _, err = m.store.RecordReworkDecision(ctx, store.RecordReworkDecisionInput{
			IterationID:      it.ID,
			TaskID:           task.ID,
			TriggerKey:       in.TriggerKey,
			Source:           string(in.Source),
			Counted:          true,
			IncrementManager: true,
			ActionTaken:      actionManagerDecided,
			NewState:         store.ReworkStateManagerActive,
			Reason:           reason,
			FindingsJSON:     findingsJSON,
			EvidenceJSON:     evidenceJSON,
			ManifestHash:     strings.TrimSpace(in.ArtifactManifestHash),
			TaskStatus:       domain.TaskBlocked,
			TaskWaitReason:   "manager_intervention_active",
			EventKind:        "rework.manager_intervention_started",
			Actor:            actor,
		})
		if err != nil {
			m.releaseLeaseBestEffort(ctx, it.ID, plannerSessionID, leaseToken)
			return nil, err
		}
	}

	topicKey := fmt.Sprintf("iter:%s:task:%s:mgr-iv%d", it.ID, task.ID, nextIvNo)
	opID := fmt.Sprintf("rework-mgr-op:%s:%s:%s", it.ID, task.ID, in.TriggerKey)
	iv, _, err := m.store.CreateReworkIntervention(ctx, store.ReworkIntervention{
		IterationID:       it.ID,
		TaskID:            task.ID,
		InterventionNo:    nextIvNo,
		TriggerKey:        in.TriggerKey,
		OperationID:       opID,
		PlannerSessionID:  plannerSessionID,
		PlannerLeaseToken: leaseToken,
		TopicKey:          topicKey,
		AgentID:           sel.Candidate.AgentID,
		Model:             sel.Candidate.Model,
		Thinking:          sel.Candidate.Thinking,
		State:             store.InterventionOpening,
		MaxReminders:      DefaultMaxReminders,
	})
	if err != nil {
		m.releaseLeaseBestEffort(ctx, it.ID, plannerSessionID, leaseToken)
		return nil, err
	}

	triggers, _ := m.store.ListReworkTriggers(ctx, it.ID, task.ID)
	brief := BuildManagerInterventionBrief(ManagerBriefInput{
		Iteration:      it,
		Task:           task,
		State:          updated,
		MaxReworks:     maxRew,
		Triggers:       triggers,
		Workers:        filterRole(allRoles, domain.RoleWorker),
		ApprovedAgents: approved,
		LatestReason:   reason,
		LatestFindings: in.Findings,
		LatestEvidence: in.Evidence,
	})

	purpose := strings.TrimSpace(in.ManagerPurpose)
	if purpose == "" {
		purpose = DefaultManagerPurpose
	}
	grant := m.store.ResolveIterationGrant(ctx, it.ID, cfg.GrantID, cfg.ScopeID, purpose)
	parentTopicID := cfg.ParentTopicID
	if strings.TrimSpace(parentTopicID) == "" {
		parentTopicID = grant.ParentTopicID
	}
	opened, openErr := m.sessions.Open(ctx, it.ID, gatewayplugin.OpenWorkSessionParams{
		OperationID:   opID,
		Key:           topicKey,
		AgentID:       sel.Candidate.AgentID,
		ParentTopicID: parentTopicID,
		Platform:      cfg.Platform,
		Channel:       cfg.Channel,
		Title:         fmt.Sprintf("Rework %s (#%d)", task.ID, iv.InterventionNo),
		Cwd:           cfg.Cwd,
		Model:         sel.Candidate.Model,
		Effort:        sel.Candidate.Thinking,
		Prompt:        brief,
		GrantID:       grant.GrantID,
		ScopeID:       grant.ScopeID,
		Purpose:       grant.Purpose,
		Host:          cfg.Host,
		Tools:         []string{SubmitInterventionToolName},
	})
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	res := &HandleResult{
		IterationID:          it.ID,
		TaskID:               task.ID,
		TriggerKey:           in.TriggerKey,
		Action:               ActionManagerIntervene,
		Counted:              true,
		ReworkCount:          updated.ReworkCount,
		MaxReworks:           maxRew,
		ManagerInterventions: updated.ManagerInterventions,
		MaxManager:           maxMgr,
		InterventionNo:       iv.InterventionNo,
		AgentID:              iv.AgentID,
		PlannerLeaseToken:    leaseToken,
	}
	switch {
	case errors.Is(openErr, session.ErrUnsure), errors.Is(openErr, session.ErrNotAuthorized):
		return res, nil // still `opening`: Reconcile finishes it
	case openErr != nil:
		if m.care() != nil {
			_, _, _ = m.care().NoteAgentFailed(ctx, recovery.AgentFailure{AgentID: iv.AgentID, Job: it.ID + "/" + task.ID, Signal: recovery.SignalFromError(openErr)})
		}
		if err := m.failInterventionLocked(ctx, iv, "the main agent's session could not be opened: "+openErr.Error()); err != nil {
			return nil, err
		}
		res.Action = ActionBlockedHuman
		if st, err := m.store.GetTaskReworkState(ctx, it.ID, task.ID); err == nil && st.BlockReportJSON != "" {
			res.BlockReport = &BlockReport{}
			_ = json.Unmarshal([]byte(st.BlockReportJSON), res.BlockReport)
		}
		return res, nil
	}
	if err := m.bindInterventionLocked(ctx, iv, opened.TopicID); err != nil {
		return nil, err
	}
	res.TopicID = opened.TopicID
	return res, nil
}

func (m *Manager) bindInterventionLocked(ctx context.Context, iv store.ReworkIntervention, topicID string) error {
	if _, err := m.store.BindReworkInterventionTopic(ctx, iv.IterationID, iv.TaskID, iv.InterventionNo, topicID); err != nil {
		return err
	}
	if m.onOpened != nil {
		m.onOpened(ctx, iv.IterationID)
	}
	return m.store.UpdateReworkTriggerOutcome(ctx, iv.IterationID, iv.TaskID, iv.TriggerKey, actionManagerStarted, 0, iv.InterventionNo, false, "")
}

// AgentCare is what recovery keeps about agents: who rests, who may be tried, and what counts for and against them.
type AgentCare interface {
	Trial(ctx context.Context, agentID, iterationID, taskID string) (bool, error)
	NoteAgentFailed(ctx context.Context, f recovery.AgentFailure) (counted, alone bool, err error)
	RecordAgentSuccess(ctx context.Context, agentID string) error
	NobodyWorks(ctx context.Context, iterationID string) (bool, error)
}

func (m *Manager) care() AgentCare {
	if m.agents == nil {
		return nil
	}
	return m.agents()
}

// choose lets choice pick an agent for a task, until it picks one that is well, or whose trial the task gets.
func (m *Manager) choose(ctx context.Context, iterationID, taskID string, choice func(avail map[string]roles.AgentAvailability) (string, error)) error {
	avail := roles.For(iterationID+"/"+taskID, m.loadAvailability(ctx, iterationID))
	for {
		id, err := choice(avail)
		if err != nil || !avail[id].Trial || m.care() == nil {
			return err
		}
		if ok, err := m.care().Trial(ctx, id, iterationID, taskID); err != nil || ok {
			return err
		}
		avail[id] = roles.AgentAvailability{Status: roles.AgentUnavailable, Reason: "on_trial"}
	}
}

func (m *Manager) blockForHumanLocked(
	ctx context.Context,
	iterID, taskID, triggerKey string,
	in TriggerInput,
	reason, findingsJSON, evidenceJSON string,
	maxRew, maxMgr int,
	waitReason, decisionNeeded, actor string,
) (*HandleResult, error) {
	m.dropVerdicts(ctx, iterID, taskID, reason, actor)
	rep := m.buildBlockReport(ctx, iterID, taskID, reason, in.Findings, reason, decisionNeeded)
	repJSON, _ := json.Marshal(rep)
	_, updated, _, err := m.store.RecordReworkDecision(ctx, store.RecordReworkDecisionInput{
		IterationID:     iterID,
		TaskID:          taskID,
		TriggerKey:      triggerKey,
		Source:          string(in.Source),
		Counted:         in.To != recovery.LastPerson,
		ActionTaken:     string(ActionBlockedHuman),
		NewState:        store.ReworkStateBlockedHuman,
		Reason:          reason,
		FindingsJSON:    findingsJSON,
		EvidenceJSON:    evidenceJSON,
		ManifestHash:    strings.TrimSpace(in.ArtifactManifestHash),
		BlockReportJSON: string(repJSON),
		TaskStatus:      domain.TaskBlocked,
		TaskWaitReason:  waitReason,
		EventKind:       "rework.blocked_human",
		Actor:           actor,
	})
	if err != nil {
		return nil, err
	}
	m.wakeBestEffort(ctx, iterID, "task_blocked_human")
	return &HandleResult{
		IterationID:          iterID,
		TaskID:               taskID,
		TriggerKey:           triggerKey,
		Action:               ActionBlockedHuman,
		Counted:              true,
		ReworkCount:          updated.ReworkCount,
		MaxReworks:           maxRew,
		ManagerInterventions: updated.ManagerInterventions,
		MaxManager:           maxMgr,
		BlockReport:          &rep,
	}, nil
}

type submitInterventionParams struct {
	Action              string `json:"action"`
	Summary             string `json:"summary"`
	TargetAgentID       string `json:"targetAgentId,omitempty"`
	TargetModel         string `json:"targetModel,omitempty"`
	TargetThinking      string `json:"targetThinking,omitempty"`
	Approach            string `json:"approach,omitempty"`
	SubtasksJSON        string `json:"subtasksJson,omitempty"`
	CannotSolveReason   string `json:"cannotSolveReason,omitempty"`
	TriedSummary        string `json:"triedSummary,omitempty"`
	HumanDecisionNeeded string `json:"humanDecisionNeeded,omitempty"`
	DecisionID          string `json:"decisionId,omitempty"`
}

// HandleSubmitIntervention processes the bound `submit_rework_intervention` tool call from the manager agent.
func (m *Manager) HandleSubmitIntervention(
	ctx context.Context,
	rawParams json.RawMessage,
	sessionCtx gatewayplugin.SessionActionContext,
) (*SubmitInterventionResponse, error) {
	resp, err := m.submitIntervention(ctx, rawParams, sessionCtx)
	if err == nil && m.later != nil && !resp.Deduplicated {
		m.later(resp.IterationID, resp.TaskID)
	}
	return resp, err
}

func (m *Manager) submitIntervention(
	ctx context.Context,
	rawParams json.RawMessage,
	sessionCtx gatewayplugin.SessionActionContext,
) (*SubmitInterventionResponse, error) {
	topicID := strings.TrimSpace(sessionCtx.Conversation)
	defer m.lockTopic(ctx, topicID)()
	if topicID == "" {
		return nil, ErrSessionNotBound
	}
	iv, err := m.store.GetReworkInterventionByTopicID(ctx, topicID)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			return nil, ErrSessionNotBound
		}
		return nil, err
	}
	if strings.TrimSpace(sessionCtx.Agent) != iv.AgentID {
		return nil, fmt.Errorf("%w: got %q, expected %q", ErrAgentMismatch, sessionCtx.Agent, iv.AgentID)
	}
	if iv.DecisionID != "" {
		return &SubmitInterventionResponse{
			Accepted:       true,
			Deduplicated:   true,
			IterationID:    iv.IterationID,
			TaskID:         iv.TaskID,
			InterventionNo: iv.InterventionNo,
			DecisionID:     iv.DecisionID,
			Action:         InterventionAction(iv.DecisionAction),
		}, nil
	}
	if iv.State.IsTerminal() {
		_, _ = m.store.RecordStaleWriteRejection(ctx, store.StaleWriteRejection{
			IterationID: iv.IterationID,
			TaskID:      iv.TaskID,
			Kind:        "stale_manager_intervention",
			SourceRef:   fmt.Sprintf("intervention#%d:%s", iv.InterventionNo, topicID),
			Reason:      fmt.Sprintf("intervention already terminal (state=%s)", iv.State),
			Actor:       "agent:" + sessionCtx.Agent,
		})
		m.revokeInterventionToolsBestEffort(ctx, iv.TopicID)
		return nil, fmt.Errorf("%w: state=%s", ErrSessionClosed, iv.State)
	}
	if it, itErr := m.store.GetIteration(ctx, iv.IterationID); itErr == nil &&
		(it.Status == domain.IterationTerminated || it.Status == domain.IterationCompleted) {
		_, _ = m.store.RecordStaleWriteRejection(ctx, store.StaleWriteRejection{
			IterationID: iv.IterationID,
			TaskID:      iv.TaskID,
			Kind:        "stale_manager_intervention",
			SourceRef:   fmt.Sprintf("intervention#%d:%s", iv.InterventionNo, topicID),
			Reason:      fmt.Sprintf("iteration already %s", it.Status),
			Actor:       "agent:" + sessionCtx.Agent,
		})
		m.revokeInterventionToolsBestEffort(ctx, iv.TopicID)
		m.releaseLeaseBestEffort(ctx, iv.IterationID, iv.PlannerSessionID, iv.PlannerLeaseToken)
		return nil, fmt.Errorf("%w: iteration status=%s", ErrSessionClosed, it.Status)
	}
	if task, tErr := m.store.GetTask(ctx, iv.IterationID, iv.TaskID); tErr == nil &&
		(task.Status == domain.TaskAccepted || task.Status == domain.TaskCancelled) {
		_, _ = m.store.RecordStaleWriteRejection(ctx, store.StaleWriteRejection{
			IterationID: iv.IterationID,
			TaskID:      iv.TaskID,
			Kind:        "stale_manager_intervention",
			SourceRef:   fmt.Sprintf("intervention#%d:%s", iv.InterventionNo, topicID),
			Reason:      fmt.Sprintf("task already %s", task.Status),
			Actor:       "agent:" + sessionCtx.Agent,
		})
		m.revokeInterventionToolsBestEffort(ctx, iv.TopicID)
		m.releaseLeaseBestEffort(ctx, iv.IterationID, iv.PlannerSessionID, iv.PlannerLeaseToken)
		return nil, fmt.Errorf("%w: task already %s", ErrSessionClosed, task.Status)
	}

	var p submitInterventionParams
	if err := json.Unmarshal(rawParams, &p); err != nil {
		return nil, fmt.Errorf("%w: invalid intervention params: %v", ErrInvalidInput, err)
	}
	action := InterventionAction(strings.TrimSpace(p.Action))
	if !action.Valid() {
		return nil, fmt.Errorf("%w: action must be reassign, split, change_approach, or escalate", ErrInvalidInput)
	}
	summary := strings.TrimSpace(p.Summary)
	if summary == "" {
		return nil, fmt.Errorf("%w: summary is required", ErrInvalidInput)
	}

	cfg, _, err := m.store.GetDispatchConfig(ctx, iv.IterationID)
	if err != nil {
		return nil, err
	}
	approved := resolveApprovedAgents(nil, cfg)
	allRoles, err := m.store.ListRoleCandidates(ctx, iv.IterationID)
	if err != nil {
		return nil, err
	}
	workers := filterRole(allRoles, domain.RoleWorker)

	var targetCandidate domain.RoleCandidate
	var subtasks []SplitSubtaskSpec
	switch action {
	case InterventionReassign:
		targetID := strings.TrimSpace(p.TargetAgentID)
		if targetID == "" {
			return nil, fmt.Errorf("%w: targetAgentId is required for reassign", ErrInvalidInput)
		}
		found := false
		for _, w := range workers {
			if w.AgentID == targetID {
				targetCandidate = w
				found = true
				break
			}
		}
		if !found {
			return nil, fmt.Errorf("%w: %q is not in iteration worker candidates", ErrUnapprovedWorker, targetID)
		}
		if len(approved) > 0 {
			if _, ok := approved[targetID]; !ok {
				return nil, fmt.Errorf("%w: %q is not in approved agents", ErrUnapprovedWorker, targetID)
			}
		}
		if strings.TrimSpace(p.TargetModel) != "" {
			targetCandidate.Model = strings.TrimSpace(p.TargetModel)
		}
		if strings.TrimSpace(p.TargetThinking) != "" {
			targetCandidate.Thinking = strings.TrimSpace(p.TargetThinking)
		}
	case InterventionChangeApproach:
		if strings.TrimSpace(p.Approach) == "" {
			return nil, fmt.Errorf("%w: approach is required for change_approach", ErrInvalidInput)
		}
	case InterventionSplit:
		if strings.TrimSpace(p.SubtasksJSON) == "" {
			return nil, fmt.Errorf("%w: subtasksJson is required for split", ErrInvalidInput)
		}
		if err := json.Unmarshal([]byte(p.SubtasksJSON), &subtasks); err != nil {
			return nil, fmt.Errorf("%w: invalid subtasksJson: %v", ErrInvalidInput, err)
		}
		if len(subtasks) < 2 {
			return nil, fmt.Errorf("%w: split requires at least 2 subtasks", ErrInvalidInput)
		}
		for i, sub := range subtasks {
			if strings.TrimSpace(sub.ID) == "" || strings.TrimSpace(sub.Title) == "" {
				return nil, fmt.Errorf("%w: subtask[%d] requires id and title", ErrInvalidInput, i)
			}
		}
	case InterventionEscalate:
		if strings.TrimSpace(p.CannotSolveReason) == "" || strings.TrimSpace(p.HumanDecisionNeeded) == "" {
			return nil, fmt.Errorf("%w: cannotSolveReason and humanDecisionNeeded are required for escalate", ErrInvalidInput)
		}
	}

	decisionID := strings.TrimSpace(p.DecisionID)
	if decisionID == "" {
		sum := sha256.Sum256(rawParams)
		decisionID = "ivdec_" + hex.EncodeToString(sum[:12])
	}

	// Revoke bound tool immediately and release C3c planner lease.
	m.revokeInterventionToolsBestEffort(ctx, iv.TopicID)
	m.releaseLeaseBestEffort(ctx, iv.IterationID, iv.PlannerSessionID, iv.PlannerLeaseToken)

	finalIvState := store.InterventionApplied
	if action == InterventionEscalate {
		finalIvState = store.InterventionEscalated
	}
	if _, err := m.store.FinishReworkIntervention(
		ctx, iv.IterationID, iv.TaskID, iv.InterventionNo,
		finalIvState, string(action), decisionID, string(rawParams), summary,
	); err != nil {
		return nil, err
	}
	if m.care() != nil {
		_ = m.care().RecordAgentSuccess(ctx, iv.AgentID)
	}

	resp := &SubmitInterventionResponse{
		Accepted:       true,
		IterationID:    iv.IterationID,
		TaskID:         iv.TaskID,
		InterventionNo: iv.InterventionNo,
		DecisionID:     decisionID,
		Action:         action,
	}

	if m.later != nil {
		return resp, nil
	}
	return resp, m.applyInterventionLocked(ctx, iv, action, targetCandidate, subtasks, p, cfg, workers, approved, resp)
}

// InterventionToApply returns the main agent's latest decision about the task while it is not carried out yet.
func (m *Manager) InterventionToApply(ctx context.Context, iterationID, taskID string) (store.ReworkIntervention, bool, error) {
	ivs, err := m.store.ListReworkInterventions(ctx, iterationID, taskID)
	if err != nil || len(ivs) == 0 {
		return store.ReworkIntervention{}, false, err
	}
	iv := ivs[len(ivs)-1]
	if iv.DecisionID == "" {
		return iv, false, nil
	}
	st, err := m.store.GetTaskReworkState(ctx, iterationID, taskID)
	if err != nil {
		return iv, false, err
	}
	if st.State == store.ReworkStateManagerActive {
		return iv, true, nil
	}
	action := InterventionAction(iv.DecisionAction)
	if st.State != store.ReworkStateReworking || (action != InterventionReassign && action != InterventionChangeApproach) {
		return iv, false, nil
	}
	att, err := m.store.FindAttemptByOperationID(ctx, interventionOperation(iv))
	if err == nil {
		_, err = m.store.GetAttemptSession(ctx, iterationID, taskID, att.AttemptNo)
	}
	if errors.Is(err, domain.ErrNotFound) {
		return iv, true, nil
	}
	return iv, false, err
}

func interventionOperation(iv store.ReworkIntervention) string {
	return fmt.Sprintf("rework-mgr-dispatch:%s:%s:i%d", iv.IterationID, iv.TaskID, iv.InterventionNo)
}

// ApplyIntervention carries out a decision that HandleSubmitIntervention wrote down. Safe to repeat after a crash.
func (m *Manager) ApplyIntervention(ctx context.Context, iterationID, taskID string) error {
	defer m.lockTask(iterationID, taskID)()
	iv, todo, err := m.InterventionToApply(ctx, iterationID, taskID)
	if err != nil || !todo {
		return err
	}
	var p submitInterventionParams
	if err := json.Unmarshal([]byte(iv.DecisionJSON), &p); err != nil {
		return fmt.Errorf("decode intervention decision: %w", err)
	}
	cfg, _, err := m.store.GetDispatchConfig(ctx, iterationID)
	if err != nil {
		return err
	}
	allRoles, err := m.store.ListRoleCandidates(ctx, iterationID)
	if err != nil {
		return err
	}
	workers := filterRole(allRoles, domain.RoleWorker)
	target := domain.RoleCandidate{Role: domain.RoleWorker, AgentID: strings.TrimSpace(p.TargetAgentID)}
	for _, w := range workers {
		if w.AgentID == target.AgentID {
			target = w
		}
	}
	if v := strings.TrimSpace(p.TargetModel); v != "" {
		target.Model = v
	}
	if v := strings.TrimSpace(p.TargetThinking); v != "" {
		target.Thinking = v
	}
	var subtasks []SplitSubtaskSpec
	if strings.TrimSpace(p.SubtasksJSON) != "" {
		if err := json.Unmarshal([]byte(p.SubtasksJSON), &subtasks); err != nil {
			return fmt.Errorf("decode subtasks: %w", err)
		}
	}
	return m.applyInterventionLocked(ctx, iv, InterventionAction(iv.DecisionAction), target, subtasks, p, cfg, workers,
		resolveApprovedAgents(nil, cfg), &SubmitInterventionResponse{})
}

func (m *Manager) applyInterventionLocked(
	ctx context.Context,
	iv store.ReworkIntervention,
	action InterventionAction,
	targetCandidate domain.RoleCandidate,
	subtasks []SplitSubtaskSpec,
	p submitInterventionParams,
	cfg store.DispatchConfig,
	workers []domain.RoleCandidate,
	approved map[string]struct{},
	resp *SubmitInterventionResponse,
) error {
	actor := "manager:" + iv.AgentID
	switch action {
	case InterventionReassign, InterventionChangeApproach:
		if err := m.applyReassignOrApproachLocked(ctx, iv, action, targetCandidate, p, cfg, workers, approved, actor, resp); err != nil {
			return err
		}
	case InterventionSplit:
		if err := m.applySplitLocked(ctx, iv, subtasks, strings.TrimSpace(p.Summary), actor, resp); err != nil {
			return err
		}
	case InterventionEscalate:
		st, _ := m.store.GetTaskReworkState(ctx, iv.IterationID, iv.TaskID)
		var findings []string
		_ = json.Unmarshal([]byte(st.LastFindingsJSON), &findings)
		rep := m.buildBlockReport(ctx, iv.IterationID, iv.TaskID, strings.TrimSpace(p.CannotSolveReason), findings, strings.TrimSpace(p.CannotSolveReason), strings.TrimSpace(p.HumanDecisionNeeded))
		if ts := strings.TrimSpace(p.TriedSummary); ts != "" {
			rep.Tried = append(rep.Tried, TriedEntry{
				Kind:    "manager_intervention",
				Number:  iv.InterventionNo,
				AgentID: iv.AgentID,
				Action:  string(InterventionEscalate),
				Summary: ts,
			})
		}
		repJSON, _ := json.Marshal(rep)
		_, err := m.store.UpdateTaskReworkDirective(
			ctx, iv.IterationID, iv.TaskID, store.ReworkStateBlockedHuman,
			"", "", "", "", string(repJSON),
			domain.TaskBlocked, "waiting_human_manager_escalated",
			"rework.blocked_human", fmt.Sprintf("evt-rework-mgr-esc:%s:%s:i%d", iv.IterationID, iv.TaskID, iv.InterventionNo), actor,
		)
		if err != nil {
			return err
		}
		resp.BlockReport = &rep
		m.wakeBestEffort(ctx, iv.IterationID, "task_blocked_human")
	}

	return nil
}

func (m *Manager) applyReassignOrApproachLocked(
	ctx context.Context,
	iv store.ReworkIntervention,
	action InterventionAction,
	targetCandidate domain.RoleCandidate,
	p submitInterventionParams,
	cfg store.DispatchConfig,
	workers []domain.RoleCandidate,
	approved map[string]struct{},
	actor string,
	resp *SubmitInterventionResponse,
) error {
	task, err := m.store.GetTask(ctx, iv.IterationID, iv.TaskID)
	if err != nil {
		return err
	}
	st, err := m.store.GetTaskReworkState(ctx, iv.IterationID, iv.TaskID)
	if err != nil {
		return err
	}
	if m.verifier != nil {
		_, _ = m.verifier.InvalidateForRework(ctx, iv.IterationID, iv.TaskID, "manager_"+string(action), actor)
	}

	assignedAgent, assignedModel, assignedThinking := "", "", ""
	if action == InterventionReassign {
		assignedAgent = targetCandidate.AgentID
		assignedModel = targetCandidate.Model
		assignedThinking = targetCandidate.Thinking
	}
	updatedSt := st
	if st.State != store.ReworkStateReworking {
		updatedSt, err = m.store.UpdateTaskReworkDirective(
			ctx, iv.IterationID, iv.TaskID, store.ReworkStateReworking,
			assignedAgent, assignedModel, assignedThinking, strings.TrimSpace(p.Approach), "",
			domain.TaskRunning, "",
			"rework.manager_applied", fmt.Sprintf("evt-rework-mgr-apply:%s:%s:i%d", iv.IterationID, iv.TaskID, iv.InterventionNo), actor,
		)
		if err != nil {
			return err
		}
	}
	if m.starter == nil {
		return nil
	}

	sessions, _ := m.store.ListAttemptSessions(ctx, iv.IterationID, iv.TaskID)
	var prevSess *store.AttemptSession
	if len(sessions) > 0 {
		s := sessions[len(sessions)-1]
		prevSess = &s
	}

	chosen := targetCandidate
	reuseTopicID := ""
	if action == InterventionChangeApproach {
		avail := m.loadAvailability(ctx, iv.IterationID)
		var selErr error
		chosen, reuseTopicID, selErr = selectWorkerForRework(workers, prevSess, updatedSt, avail, approved)
		if selErr != nil && anyApproved(workers, approved) {
			return fmt.Errorf("%w: every worker is resting", recovery.ErrNotNow)
		}
		if selErr != nil {
			return m.blockAfterManagerLocked(ctx, iv, "waiting_human_no_worker", fmt.Sprintf("No approved worker can carry out what the main agent decided: %v", selErr),
				"Please add or approve a worker, then have the task go on.")
		}
	}

	var findings []string
	var evidence []verification.EvidenceItem
	_ = json.Unmarshal([]byte(st.LastFindingsJSON), &findings)
	_ = json.Unmarshal([]byte(st.LastEvidenceJSON), &evidence)
	feedback := BuildReworkFeedback(FeedbackInput{
		TaskID:               task.ID,
		TaskTitle:            task.Title,
		Source:               TriggerSource(st.LastTriggerSource),
		Reason:               st.LastReason,
		Findings:             findings,
		Evidence:             evidence,
		ArtifactManifestHash: st.LastManifestHash,
		RevisedApproach:      strings.TrimSpace(p.Approach),
		ManagerGuidance:      strings.TrimSpace(p.Summary),
	})

	startReq := buildStartAttemptReq(iv.IterationID, iv.TaskID, chosen, cfg, prevSess, reuseTopicID, feedback, interventionOperation(iv), actor, false)
	started, err := m.starter.StartAttempt(ctx, startReq)
	if err != nil {
		return fmt.Errorf("dispatch worker after manager intervention: %w", err)
	}
	resp.DispatchedAttempt = started.Session.AttemptNo
	resp.DispatchedTopicID = started.Session.TopicID
	return nil
}

func (m *Manager) applySplitLocked(
	ctx context.Context,
	iv store.ReworkIntervention,
	subtasks []SplitSubtaskSpec,
	summary, actor string,
	resp *SubmitInterventionResponse,
) error {
	parentTask, err := m.store.GetTask(ctx, iv.IterationID, iv.TaskID)
	if err != nil {
		return err
	}

	needsApproval := false
	if m.planReview != nil {
		pol, polErr := m.planReview.GetPolicy(ctx, iv.IterationID)
		if polErr == nil {
			switch pol.ReviewPolicy {
			case store.PlanReviewEveryChange:
				needsApproval = true
			case store.PlanReviewFirstReview:
				needsApproval = pol.FirstApprovedAt == 0
			}
		}
	}
	initialStatus := domain.TaskQueued
	if needsApproval {
		initialStatus = domain.TaskPendingApproval
	}

	createdIDs := make([]string, 0, len(subtasks))
	for _, sub := range subtasks {
		if _, err := m.store.GetTask(ctx, iv.IterationID, strings.TrimSpace(sub.ID)); err == nil {
			createdIDs = append(createdIDs, strings.TrimSpace(sub.ID)) // made before a restart
			continue
		}
		pri := parentTask.Priority
		if sub.Priority != nil {
			pri = *sub.Priority
		}
		_, _, err := m.store.CreateTask(ctx, domain.Task{
			IterationID:        iv.IterationID,
			ID:                 strings.TrimSpace(sub.ID),
			Title:              strings.TrimSpace(sub.Title),
			Description:        strings.TrimSpace(sub.Description),
			AcceptanceCriteria: strings.TrimSpace(sub.AcceptanceCriteria),
			Kind:               parentTask.Kind,
			Source:             parentTask.Source,
			Originator:         actor,
			Priority:           pri,
			Status:             initialStatus,
		}, fmt.Sprintf("evt-rework-split:%s:%s:i%d:%s", iv.IterationID, iv.TaskID, iv.InterventionNo, strings.TrimSpace(sub.ID)), actor)
		if err != nil {
			return fmt.Errorf("create split subtask %q: %w", sub.ID, err)
		}
		createdIDs = append(createdIDs, strings.TrimSpace(sub.ID))
	}

	// Wire any intra-split dependencies.
	existingEdges, err := m.store.ListEdges(ctx, iv.IterationID)
	if err != nil {
		return err
	}
	addedEdge := false
	for _, sub := range subtasks {
		for _, dep := range sub.DependsOn {
			dep = strings.TrimSpace(dep)
			if dep == "" || dep == strings.TrimSpace(sub.ID) {
				continue
			}
			existingEdges = append(existingEdges, domain.TaskEdge{
				IterationID:     iv.IterationID,
				TaskID:          strings.TrimSpace(sub.ID),
				DependsOnTaskID: dep,
			})
			addedEdge = true
		}
	}
	if addedEdge {
		if err := m.store.WithTx(ctx, func(tx *sql.Tx) error {
			return m.store.ReplaceEdgesTx(ctx, tx, iv.IterationID, existingEdges)
		}); err != nil {
			return fmt.Errorf("wire split dependencies: %w", err)
		}
	}

	if needsApproval && m.planReview != nil {
		_, _ = m.planReview.ProposeVersion(ctx, planreview.ProposeInput{
			IterationID: iv.IterationID,
			CreatedBy:   actor,
			EventID:     fmt.Sprintf("evt-rework-split-plan:%s:%s:i%d", iv.IterationID, iv.TaskID, iv.InterventionNo),
		})
	}

	if _, err := m.store.UpdateTaskReworkDirective(
		ctx, iv.IterationID, iv.TaskID, store.ReworkStateResolved,
		"", "", "", "", "",
		domain.TaskSkipped, "split_by_manager",
		"rework.manager_split", fmt.Sprintf("evt-rework-mgr-split:%s:%s:i%d", iv.IterationID, iv.TaskID, iv.InterventionNo), actor,
	); err != nil {
		return err
	}

	resp.CreatedSubtasks = createdIDs
	resp.PendingPlanApprove = needsApproval
	if !needsApproval {
		m.wakeBestEffort(ctx, iv.IterationID, "manager_split")
	}
	return nil
}

// HandleTopicEvent processes gateway.topics events for active manager intervention sessions.
func (m *Manager) HandleTopicEvent(ctx context.Context, ev gatewayplugin.PluginEvent) error {
	switch ev.Type {
	case gatewayplugin.EventTopicTurnEnded:
		turn, ok := topicsclient.EndedTurn(ev)
		if !ok {
			return nil
		}
		defer m.lockTopic(ctx, turn.TopicID)()
		return m.handleInterventionTurnEndedLocked(ctx, turn.TopicID, turn)
	case gatewayplugin.EventTopicClosed:
		var data struct {
			TopicID string `json:"topicId"`
		}
		_ = json.Unmarshal(ev.Data, &data)
		topicID := strings.TrimSpace(data.TopicID)
		if topicID == "" {
			topicID = ev.Object
		}
		defer m.lockTopic(ctx, topicID)()
		iv, err := m.store.GetReworkInterventionByTopicID(ctx, topicID)
		if errors.Is(err, domain.ErrNotFound) || err == nil && (iv.State.IsTerminal() || iv.DecisionID != "") {
			return nil
		} else if err != nil {
			return err
		}
		return m.handleInterventionTurnEndedLocked(ctx, topicID, gatewayplugin.TopicTurnRecord{}) // its turn says what became of it
	case gatewayplugin.EventTopicControlChanged:
		change, err := topicsclient.ChangedControl(ev)
		if err != nil {
			return nil
		}
		defer m.lockTopic(ctx, change.TopicID)()
		return m.handleControlChangedLocked(ctx, change)
	}
	return nil
}

func (m *Manager) handleControlChangedLocked(ctx context.Context, change topicsclient.ControlChange) error {
	switch change.Status {
	case gatewayplugin.TopicControlStatusTerminated, "stopped":
		return m.failInterventionByTopicLocked(ctx, change.TopicID, "manager_session_"+string(change.Status))
	}
	iv, err := m.store.GetReworkInterventionByTopicID(ctx, change.TopicID)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			return nil
		}
		return err
	}
	if iv.State.IsTerminal() || iv.DecisionID != "" || change.ByPlugin() {
		return nil
	}
	switch change.Status {
	case gatewayplugin.TopicControlStatusPaused, gatewayplugin.TopicControlStatusTakenOver:
		return m.sessions.Owe(ctx, iv.TopicKey)
	case gatewayplugin.TopicControlStatusActive:
		return m.goOnLocked(ctx, iv)
	}
	return nil
}

// goOnLocked has the main agent's session that was paused or taken over, and is given back, hear the question again.
// While the turn that was stopped is still winding down it does nothing: the end of that turn, or the next Reconcile,
// comes back to it.
func (m *Manager) goOnLocked(ctx context.Context, iv store.ReworkIntervention) error {
	if m.topics == nil || iv.TopicID == "" || !m.sessions.Owed(ctx, iv.TopicKey) {
		return nil
	}
	got, err := m.topics.GetTopic(ctx, gatewayplugin.GetTopicParams{TopicID: iv.TopicID})
	if err != nil || !topicsclient.Idle(got) {
		return err
	}
	return m.redeliverLocked(ctx, iv)
}

func (m *Manager) handleInterventionTurnEndedLocked(ctx context.Context, topicID string, turn gatewayplugin.TopicTurnRecord) error {
	iv, err := m.store.GetReworkInterventionByTopicID(ctx, topicID)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			return nil
		}
		return err
	}
	if iv.State.IsTerminal() || iv.DecisionID != "" {
		if m.topics != nil {
			topicsclient.CloseEnded(ctx, m.topics, topicID, turn.TurnID, "rework-mgr-close:"+interventionOperation(iv))
		}
		return nil
	}
	if m.topics != nil { // the news may be late, or told twice, and be of a turn before the one it is in now
		now, ok, err := topicsclient.Ended(ctx, m.topics, topicID, turn.TurnID)
		if err != nil || !ok {
			return err
		}
		turn = now
	}
	it, err := m.store.GetIteration(ctx, iv.IterationID)
	if err != nil || it.Status != domain.IterationRunning {
		return err // stopped by the pause, perhaps; the resume sends the brief
	}
	if m.sessions.Owed(ctx, iv.TopicKey) {
		return m.goOnLocked(ctx, iv) // it was a pause or a takeover that ended this turn
	}
	if turn.Status == gatewayplugin.TopicTurnStatusFailed || turn.Status == gatewayplugin.TopicTurnStatusStopped {
		return m.tryAgainLocked(ctx, iv, turn)
	}
	if turn.TurnID != "" && iv.LastRemindedTurn == turn.TurnID {
		return nil
	}
	if iv.ReminderCount >= iv.MaxReminders {
		return m.failInterventionLocked(ctx, iv, "manager_missing_intervention_decision")
	}
	if m.topics != nil {
		if !m.sessions.Allowed(ctx, iv.IterationID) {
			return nil // Reconcile finds the turn that ended once the permission is back
		}
		cfg, _, _ := m.store.GetDispatchConfig(ctx, iv.IterationID)
		grant := m.store.ResolveIterationGrant(ctx, iv.IterationID, cfg.GrantID, cfg.ScopeID, DefaultManagerPurpose)
		sent, sendErr := m.topics.SendTopicMessage(ctx, gatewayplugin.SendTopicMessageParams{
			OperationID: fmt.Sprintf("rework-mgr-remind:%s:%s:i%d:r%d", iv.IterationID, iv.TaskID, iv.InterventionNo, iv.ReminderCount+1),
			TopicID:     iv.TopicID,
			Text:        fmt.Sprintf("Reminder %d/%d: please call `%s` with your decision (`reassign`, `split`, `change_approach`, or `escalate`).", iv.ReminderCount+1, iv.MaxReminders, ExposedSubmitInterventionToolName),
			AgentID:     iv.AgentID,
			GrantID:     grant.GrantID,
			ScopeID:     grant.ScopeID,
			Purpose:     grant.Purpose,
		})
		if topicsclient.IsUnsure(sendErr) || ctx.Err() != nil {
			return nil // the same reminder is sent again under the same operation id
		}
		if sendErr != nil {
			// Under this operation id the gateway repeats its refusal for days. The brief has a new one each time.
			return m.redeliverLocked(ctx, iv)
		}
		if turn.TurnID != "" && sent.TurnID == turn.TurnID {
			// Sent before the plugin went away and could write it down: the turn that has ended is the answer to it.
			if _, err := m.store.RecordReworkInterventionReminder(ctx, iv.IterationID, iv.TaskID, iv.InterventionNo, ""); err != nil {
				return err
			}
			return m.handleInterventionTurnEndedLocked(ctx, topicID, turn)
		}
		_, _ = m.store.RecordReworkInterventionReminder(ctx, iv.IterationID, iv.TaskID, iv.InterventionNo, turn.TurnID)
	}
	return nil
}

func (m *Manager) failInterventionByTopicLocked(ctx context.Context, topicID, reason string) error {
	iv, err := m.store.GetReworkInterventionByTopicID(ctx, topicID)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			return nil
		}
		return err
	}
	if iv.State.IsTerminal() || iv.DecisionID != "" {
		return nil
	}
	return m.failInterventionLocked(ctx, iv, reason)
}

func (m *Manager) endInterventionLocked(ctx context.Context, iv store.ReworkIntervention, reason string) error {
	m.revokeInterventionToolsBestEffort(ctx, iv.TopicID)
	m.releaseLeaseBestEffort(ctx, iv.IterationID, iv.PlannerSessionID, iv.PlannerLeaseToken)
	_, err := m.store.FinishReworkIntervention(ctx, iv.IterationID, iv.TaskID, iv.InterventionNo, store.InterventionFailed, "", "", "{}", reason)
	return err
}

func (m *Manager) failInterventionLocked(ctx context.Context, iv store.ReworkIntervention, reason string) error {
	if err := m.store.UpdateReworkTriggerOutcome(ctx, iv.IterationID, iv.TaskID, iv.TriggerKey, actionManagerStarted, 0, iv.InterventionNo, false, ""); err != nil {
		return err
	}
	// The task first: with the intervention ended and the task still waiting for it, nobody would look at it again.
	if err := m.blockAfterManagerLocked(ctx, iv, "waiting_human_manager_failed", fmt.Sprintf("Manager intervention failed (%s)", reason),
		"Please inspect the rework history and decide how to resolve or unblock this task."); err != nil {
		return err
	}
	return m.endInterventionLocked(ctx, iv, reason)
}

// blockAfterManagerLocked puts a task the main agent could not help with in front of the person.
func (m *Manager) blockAfterManagerLocked(ctx context.Context, iv store.ReworkIntervention, waitReason, stuckOn, decision string) error {
	st, err := m.store.GetTaskReworkState(ctx, iv.IterationID, iv.TaskID)
	if err != nil {
		return err
	}
	var findings []string
	_ = json.Unmarshal([]byte(st.LastFindingsJSON), &findings)
	repJSON, _ := json.Marshal(m.buildBlockReport(ctx, iv.IterationID, iv.TaskID, st.LastReason, findings, stuckOn, decision))
	_, err = m.store.UpdateTaskReworkDirective(
		ctx, iv.IterationID, iv.TaskID, store.ReworkStateBlockedHuman,
		"", "", "", "", string(repJSON),
		domain.TaskBlocked, waitReason,
		"rework.blocked_human", fmt.Sprintf("evt-rework-mgr-failed:%s:%s:i%d", iv.IterationID, iv.TaskID, iv.InterventionNo), "plugin:iteration",
	)
	m.wakeBestEffort(ctx, iv.IterationID, "task_blocked_human")
	return err
}

// maxManagerTries is how often the main agent's session hears its brief again after a turn that failed. When it is not the
// question, but the main agent that is out, that does not count: it is asked again once it may be tried, like the others.
const maxManagerTries = 3

// tryAgainLocked has a session whose turn failed go on: when its agent is back, and after a wait that doubles. It is
// called for the same turn until then.
func (m *Manager) tryAgainLocked(ctx context.Context, iv store.ReworkIntervention, turn gatewayplugin.TopicTurnRecord) error {
	sig := recovery.FailureSignal{TurnFailureReason: strings.TrimSpace(turn.FailureReason), ErrorMessage: strings.TrimSpace(turn.Error)}
	reason := sig.ErrorMessage
	if reason == "" {
		reason = "manager_turn_" + string(turn.Status)
	}
	if turn.Status == gatewayplugin.TopicTurnStatusStopped {
		return m.failInterventionLocked(ctx, iv, reason)
	}
	if topicsclient.CutOff(turn) {
		return m.redeliverLocked(ctx, iv)
	}
	plan := recovery.PlanFor(store.RecoveryStageWork, recovery.Classify(sig).Class)
	if plan.Last == recovery.LastPerson {
		return m.failInterventionLocked(ctx, iv, reason)
	}
	tries := m.sessions.Briefs(ctx, iv.TopicKey)
	if tries >= maxManagerTries {
		its, err := m.itsOwnFaultLocked(ctx, iv, turn, sig, plan)
		if err != nil {
			return err
		}
		if !its {
			return m.failInterventionLocked(ctx, iv, reason)
		}
	} else if plan.Benched && m.care() != nil {
		if _, _, err := m.care().NoteAgentFailed(ctx, failureOf(iv, turn, sig)); err != nil {
			return err
		}
	}
	due := time.UnixMilli(turn.EndedAt).Add(recovery.ComputeBackoff(recovery.DefaultPolicy(), tries+1, 0))
	if m.now().Before(due) {
		return nil
	}
	self := []domain.RoleCandidate{{AgentID: iv.AgentID}}
	if err := m.choose(ctx, iv.IterationID, iv.TaskID, func(avail map[string]roles.AgentAvailability) (string, error) {
		_, err := roles.SelectOrTry(self, avail, nil)
		return iv.AgentID, err
	}); errors.Is(err, roles.ErrNoAvailableCandidate) {
		return nil
	} else if err != nil {
		return err
	}
	return m.redeliverWithinLocked(ctx, iv, 0)
}

func failureOf(iv store.ReworkIntervention, turn gatewayplugin.TopicTurnRecord, sig recovery.FailureSignal) recovery.AgentFailure {
	return recovery.AgentFailure{AgentID: iv.AgentID, Job: iv.IterationID + "/" + iv.TaskID, Began: turn.StartedAt, Ended: turn.EndedAt, Signal: sig}
}

// itsOwnFaultLocked reports whether the main agent is out, and not stumped by this one question: it fails with other jobs
// too, or nobody else can work either.
func (m *Manager) itsOwnFaultLocked(ctx context.Context, iv store.ReworkIntervention, turn gatewayplugin.TopicTurnRecord, sig recovery.FailureSignal, plan recovery.Plan) (bool, error) {
	if !plan.Benched || m.care() == nil {
		return false, nil
	}
	f := failureOf(iv, turn, sig)
	var err error
	if f.Out, err = m.care().NobodyWorks(ctx, iv.IterationID); err != nil {
		return false, err
	}
	counted, alone, err := m.care().NoteAgentFailed(ctx, f)
	// What has been counted before was found to be the main agent's fault then.
	return !counted || f.Out || !alone, err
}

const cutOffNote = "Your turn ended before you submitted a decision: this session was paused or taken over for a while, the gateway was restarted, or there was an error. Below is the whole question again."

func (m *Manager) redeliverLocked(ctx context.Context, iv store.ReworkIntervention) error {
	return m.redeliverWithinLocked(ctx, iv, session.MaxBriefs)
}

func (m *Manager) redeliverWithinLocked(ctx context.Context, iv store.ReworkIntervention, limit int) error {
	_, err := m.sessions.RedeliverWithin(ctx, iv.TopicKey, iv.TopicID, cutOffNote, limit)
	switch {
	case errors.Is(err, session.ErrUnsure), errors.Is(err, session.ErrNotAuthorized):
		return nil // looked at again by the next Reconcile
	case err != nil:
		return m.failInterventionLocked(ctx, iv, err.Error())
	}
	return nil
}

// Reconcile checks active manager intervention sessions after plugin/gateway restart
// without opening duplicate manager sessions or double-counting interventions.
func (m *Manager) Reconcile(ctx context.Context) (ReconcileReport, error) {
	var report ReconcileReport
	if m.topics == nil {
		return report, nil
	}
	active, err := m.store.ListActiveReworkInterventions(ctx)
	if err != nil {
		return report, err
	}
	for _, iv := range active {
		m.reconcileOne(ctx, iv, &report)
	}
	return report, nil
}

// ReconcileIteration does the same for one iteration while the plugin runs.
func (m *Manager) ReconcileIteration(ctx context.Context, iterationID string) error {
	if m.topics == nil {
		return nil
	}
	active, err := m.store.ListActiveReworkInterventions(ctx)
	if err != nil {
		return err
	}
	var report ReconcileReport
	for _, iv := range active {
		if iv.IterationID == iterationID {
			m.reconcileOne(ctx, iv, &report)
		}
	}
	if report.Errors > 0 {
		return fmt.Errorf("rework: a session of the main agent of %s could not be looked at", iterationID)
	}
	return nil
}

func (m *Manager) reconcileOne(ctx context.Context, iv store.ReworkIntervention, report *ReconcileReport) {
	report.Checked++
	opening, err := m.reconcileOneLocked(ctx, iv, report)
	if err == nil && opening {
		// Cut off while it was being opened: dealing with its trigger again finishes that opening.
		var t store.ReworkTrigger
		if t, _, err = m.store.GetReworkTrigger(ctx, iv.IterationID, iv.TaskID, iv.TriggerKey); err == nil {
			err = m.again(ctx, t)
		}
	}
	if err != nil && !errors.Is(err, recovery.ErrNotNow) {
		report.Errors++
	}
}

func (m *Manager) reconcileOneLocked(ctx context.Context, iv store.ReworkIntervention, report *ReconcileReport) (opening bool, err error) {
	defer m.lockTask(iv.IterationID, iv.TaskID)()
	// It may have been opened, or decided, while this waited for the lock.
	if iv, err = m.store.GetReworkIntervention(ctx, iv.IterationID, iv.TaskID, iv.InterventionNo); err != nil || iv.State.IsTerminal() {
		return false, err
	}
	it, err := m.store.GetIteration(ctx, iv.IterationID)
	if err != nil {
		return false, err
	}
	switch it.Status {
	case domain.IterationTerminated, domain.IterationCompleted:
		report.Failed++
		return false, m.endInterventionLocked(ctx, iv, "iteration_"+string(it.Status))
	case domain.IterationRunning:
	default:
		report.StillRunning++
		return false, nil
	}
	if iv.TopicID == "" {
		report.StillRunning++
		return true, nil
	}
	got, err := m.topics.GetTopic(ctx, gatewayplugin.GetTopicParams{TopicID: iv.TopicID})
	if topicsclient.IsNoSuchTopic(err) {
		report.Failed++
		return false, m.failInterventionLocked(ctx, iv, "manager_topic_missing")
	}
	if err != nil {
		return false, err
	}
	if got.Topic.Broken != "" {
		report.Reminded++
		_, err := m.sessions.Settle(ctx, iv.TopicKey)
		if errors.Is(err, session.ErrUnsure) || errors.Is(err, session.ErrNotAuthorized) {
			return false, nil
		}
		return false, err
	}
	turn := got.LatestTurn
	if ctrl := topicsclient.ControlOf(got.Topic); ctrl == gatewayplugin.TopicControlStatusPaused || ctrl == gatewayplugin.TopicControlStatusTakenOver {
		report.StillRunning++
		return false, m.sessions.Owe(ctx, iv.TopicKey)
	}
	if !topicsclient.Idle(got) {
		report.StillRunning++
		return false, nil
	}
	before := m.sessions.Briefs(ctx, iv.TopicKey) + iv.ReminderCount
	if turn == nil || strings.HasPrefix(turn.TurnID, "history-") || m.sessions.Owed(ctx, iv.TopicKey) {
		err = m.redeliverLocked(ctx, iv) // the gateway keeps turns in memory: it was restarted
	} else {
		err = m.handleInterventionTurnEndedLocked(ctx, iv.TopicID, *turn)
	}
	if err != nil {
		return false, err
	}
	if iv, err = m.store.GetReworkIntervention(ctx, iv.IterationID, iv.TaskID, iv.InterventionNo); err != nil {
		return false, err
	}
	switch {
	case iv.State == store.InterventionFailed:
		report.Failed++
	case m.sessions.Briefs(ctx, iv.TopicKey)+iv.ReminderCount > before:
		report.Reminded++
	default:
		report.StillRunning++
	}
	return false, nil
}

func (m *Manager) buildBlockReport(ctx context.Context, iterID, taskID, latestReason string, findings []string, stuckOn, decisionNeeded string) BlockReport {
	triggers, _ := m.store.ListReworkTriggers(ctx, iterID, taskID)
	interventions, _ := m.store.ListReworkInterventions(ctx, iterID, taskID)
	tried := make([]TriedEntry, 0, len(triggers)+len(interventions))
	rewNum := 0
	for _, tr := range triggers {
		if !tr.Counted {
			continue
		}
		if tr.ActionTaken == "rework_same_session" || tr.ActionTaken == "rework_new_session" || tr.ActionTaken == "rework_dispatched" {
			rewNum++
			var trFindings []string
			_ = json.Unmarshal([]byte(tr.FindingsJSON), &trFindings)
			tried = append(tried, TriedEntry{
				Kind:      "rework",
				Number:    rewNum,
				Source:    tr.Source,
				Action:    tr.ActionTaken,
				Summary:   tr.Reason,
				Findings:  trFindings,
				AttemptNo: tr.AttemptNo,
			})
		}
	}
	for _, iv := range interventions {
		tried = append(tried, TriedEntry{
			Kind:    "manager_intervention",
			Number:  iv.InterventionNo,
			AgentID: iv.AgentID,
			Action:  iv.DecisionAction,
			Summary: iv.Summary,
		})
	}
	if strings.TrimSpace(stuckOn) == "" {
		stuckOn = latestReason
		if len(findings) > 0 {
			stuckOn = stuckOn + ": " + strings.Join(findings, "; ")
		}
	}
	if strings.TrimSpace(decisionNeeded) == "" {
		decisionNeeded = "Review the rejection findings and rework history, then provide guidance, adjust requirements/candidates, or manually resolve."
	}
	return BlockReport{
		IterationID:    iterID,
		TaskID:         taskID,
		Reason:         latestReason,
		StuckOn:        stuckOn,
		Tried:          tried,
		DecisionNeeded: decisionNeeded,
		BlockedAt:      m.now().UnixMilli(),
	}
}

func (m *Manager) releaseLeaseBestEffort(ctx context.Context, iterID, sessionID, token string) {
	if m.lease == nil || sessionID == "" || token == "" {
		return
	}
	_, _ = m.lease.ReleasePlannerLease(ctx, iterID, sessionID, token)
}

func (m *Manager) revokeInterventionToolsBestEffort(ctx context.Context, topicID string) {
	if m.topics == nil || strings.TrimSpace(topicID) == "" {
		return
	}
	_, _ = m.topics.SetTopicTools(ctx, gatewayplugin.SetTopicToolsParams{
		OperationID: fmt.Sprintf("rework-revoke:%s:%d", topicID, m.now().UnixMilli()),
		TopicID:     topicID,
		Tools:       []string{},
	})
}

func (m *Manager) wakeBestEffort(ctx context.Context, iterID, reason string) {
	if m.wakeScheduler != nil {
		m.wakeScheduler(ctx, iterID, reason)
	}
}

func (m *Manager) loadAvailability(ctx context.Context, iterID string) map[string]roles.AgentAvailability {
	if m.availability == nil {
		return nil
	}
	states, err := m.availability.States(ctx, iterID)
	if err != nil {
		return nil
	}
	return states
}

func isNonCountingClass(cls recovery.FailureClass) bool {
	switch cls {
	case recovery.ClassTransient,
		recovery.ClassAgentQuota,
		recovery.ClassAgentUnavailable,
		recovery.ClassUnknownOutcome,
		recovery.ClassCancelled:
		return true
	default:
		return false
	}
}

// anyApproved tells a choice that is empty only for now, because those who may do it are out of quota or down, from one
// that stays empty until the person changes something.
func anyApproved(candidates []domain.RoleCandidate, approved map[string]struct{}) bool {
	for _, c := range candidates {
		if _, ok := approved[c.AgentID]; ok || approved == nil {
			return true
		}
	}
	return false
}

func filterRole(all []domain.RoleCandidate, role domain.RoleName) []domain.RoleCandidate {
	var out []domain.RoleCandidate
	for _, c := range all {
		if c.Role == role {
			out = append(out, c)
		}
	}
	return out
}

func resolveApprovedAgents(explicit []string, cfg store.DispatchConfig) map[string]struct{} {
	list := explicit
	if len(list) == 0 {
		if !cfg.HasApprovedAgents && len(cfg.ApprovedAgents) == 0 {
			return nil
		}
		list = cfg.ApprovedAgents
	}
	out := make(map[string]struct{}, len(list))
	for _, id := range list {
		if id = strings.TrimSpace(id); id != "" {
			out[id] = struct{}{}
		}
	}
	return out
}

func selectWorkerForRework(
	workers []domain.RoleCandidate,
	prevSess *store.AttemptSession,
	st store.TaskReworkState,
	avail map[string]roles.AgentAvailability,
	approved map[string]struct{},
) (domain.RoleCandidate, string, error) {
	// 1. Respect manager-assigned worker if still approved & available.
	if st.AssignedAgentID != "" {
		for _, w := range workers {
			if w.AgentID == st.AssignedAgentID {
				cand := w
				if st.AssignedModel != "" {
					cand.Model = st.AssignedModel
				}
				if st.AssignedThinking != "" {
					cand.Thinking = st.AssignedThinking
				}
				if _, ok := roles.Able(cand, avail, approved); ok {
					reuse := ""
					if prevSess != nil && prevSess.TopicID != "" && prevSess.AgentID == cand.AgentID {
						reuse = prevSess.TopicID
					}
					return cand, reuse, nil
				}
			}
		}
	}
	// 2. Prefer previous worker so we can continue in the original session.
	if prevSess != nil && prevSess.AgentID != "" {
		for _, w := range workers {
			if w.AgentID == prevSess.AgentID {
				if _, ok := roles.Able(w, avail, approved); ok {
					return w, prevSess.TopicID, nil
				}
			}
		}
	}
	// 3. Fallback to highest-priority available worker candidate.
	sel, err := roles.SelectOrTry(workers, avail, approved)
	if err != nil {
		return domain.RoleCandidate{}, "", err
	}
	reuse := ""
	if prevSess != nil && prevSess.TopicID != "" && prevSess.AgentID == sel.Candidate.AgentID {
		reuse = prevSess.TopicID
	}
	return sel.Candidate, reuse, nil
}

func buildStartAttemptReq(
	iterID, taskID string,
	chosen domain.RoleCandidate,
	cfg store.DispatchConfig,
	prevSess *store.AttemptSession,
	reuseTopicID, extraBrief, opID, actor string,
	freshWorktree bool,
) execution.StartAttemptRequest {
	cwd := cfg.Cwd
	host := cfg.Host
	useWorktree := cfg.UseWorktree
	if freshWorktree {
		// Reopened code tasks must start a fresh worktree from the current target branch
		// instead of reusing a reclaimed or pre-landing worktree/session.
		reuseTopicID = ""
		if prevSess != nil && strings.TrimSpace(prevSess.Host) != "" {
			host = prevSess.Host
		}
	} else if prevSess != nil {
		if strings.TrimSpace(prevSess.Cwd) != "" {
			cwd = prevSess.Cwd
			// Preserve existing worktree directory rather than creating a fresh one on rework.
			useWorktree = false
		}
		if strings.TrimSpace(prevSess.Host) != "" {
			host = prevSess.Host
		}
	}
	maxRem := cfg.MaxReminders
	return execution.StartAttemptRequest{
		IterationID:    iterID,
		TaskID:         taskID,
		AgentID:        chosen.AgentID,
		Model:          chosen.Model,
		Thinking:       chosen.Thinking,
		Host:           host,
		Cwd:            cwd,
		RepoRoot:       cfg.RepoRoot,
		BaseRef:        cfg.BaseRef,
		UseWorktree:    useWorktree,
		GrantID:        cfg.GrantID,
		ScopeID:        cfg.ScopeID,
		Purpose:        cfg.Purpose,
		ParentTopicID:  cfg.ParentTopicID,
		Platform:       cfg.Platform,
		Channel:        cfg.Channel,
		OperationID:    opID,
		MaxReminders:   maxRem,
		MaxPromptRunes: cfg.MaxPromptRunes,
		Actor:          actor,
		ReuseTopicID:   reuseTopicID,
		ExtraBrief:     extraBrief,
	}
}

func nonNilStrings(in []string) []string {
	if in == nil {
		return []string{}
	}
	return in
}

func nonNilEvidence(in []verification.EvidenceItem) []verification.EvidenceItem {
	if in == nil {
		return []verification.EvidenceItem{}
	}
	return in
}
