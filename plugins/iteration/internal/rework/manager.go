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
	LeaseTTL time.Duration
	Now      func() time.Time
}

// A trigger's action from when it is counted until the worker, or the main agent, is started.
const (
	actionReworkDecided  = "rework_dispatched"
	actionManagerDecided = "manager_decided"
)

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

	// Branch 1: Automatic rework budget remaining.
	if st.ReworkCount < maxRew {
		return m.executeReworkLocked(ctx, it, task, st, in, reason, string(findingsJSON), string(evidenceJSON), maxRew, maxMgr, actor, false)
	}

	// Branch 2: Automatic rework exhausted -> try manager intervention once (if configured & remaining), else block for human.
	allRoles, err := m.store.ListRoleCandidates(ctx, iterID)
	if err != nil {
		return nil, err
	}
	managers := filterRole(allRoles, domain.RoleManager)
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
	avail := m.loadAvailability(ctx, it.ID)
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

	chosen, reuseTopicID, err := selectWorkerForRework(workers, prevSess, st, avail, approved)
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

	startReq := buildStartAttemptReq(it.ID, task.ID, chosen, cfg, prevSess, reuseTopicID, feedback, opID, actor)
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
	avail := m.loadAvailability(ctx, it.ID)

	sel, err := roles.SelectCandidate(managers, avail, approved)
	if err != nil {
		return m.blockForHumanLocked(ctx, it.ID, task.ID, in.TriggerKey, in, reason, findingsJSON, evidenceJSON, maxRew, maxMgr, "waiting_human_manager_unavailable", fmt.Sprintf("Configured manager agent is unavailable or unapproved: %v", err), actor)
	}

	// Respect C6b separate manager daily token cap (shared usage_ledger scope="manager").
	if it.ManagerDailyTokenLimit > 0 {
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
	opened, openErr := m.topics.OpenWorkSession(ctx, gatewayplugin.OpenWorkSessionParams{
		OperationID:   opID,
		Key:           topicKey,
		AgentID:       sel.Candidate.AgentID,
		ParentTopicID: cfg.ParentTopicID,
		Platform:      cfg.Platform,
		Channel:       cfg.Channel,
		Title:         fmt.Sprintf("[Manager] Rework %s (#%d)", task.ID, iv.InterventionNo),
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
	if openErr != nil {
		m.releaseLeaseBestEffort(ctx, it.ID, plannerSessionID, leaseToken)
		_, _ = m.store.FinishReworkIntervention(ctx, it.ID, task.ID, iv.InterventionNo, store.InterventionFailed, "", "", "{}", openErr.Error(), 0, 0, 0)
		rep := m.buildBlockReport(ctx, it.ID, task.ID, reason, in.Findings, fmt.Sprintf("Manager intervention session failed to start: %v", openErr), "Please review the failure history and decide how to proceed or adjust configuration.")
		repJSON, _ := json.Marshal(rep)
		_ = m.store.UpdateReworkTriggerOutcome(ctx, it.ID, task.ID, in.TriggerKey, "manager_intervene", 0, iv.InterventionNo, false, "")
		_, _ = m.store.UpdateTaskReworkDirective(ctx, it.ID, task.ID, store.ReworkStateBlockedHuman, "", "", "", "", string(repJSON), domain.TaskBlocked, "waiting_human_manager_failed", "rework.blocked_human", fmt.Sprintf("evt-rework-mgr-fail:%s:%s:i%d", it.ID, task.ID, iv.InterventionNo), actor)
		m.wakeBestEffort(ctx, it.ID, "task_blocked_human")
		return &HandleResult{
			IterationID:          it.ID,
			TaskID:               task.ID,
			TriggerKey:           in.TriggerKey,
			Action:               ActionBlockedHuman,
			Counted:              true,
			ReworkCount:          updated.ReworkCount,
			MaxReworks:           maxRew,
			ManagerInterventions: updated.ManagerInterventions,
			MaxManager:           maxMgr,
			InterventionNo:       iv.InterventionNo,
			BlockReport:          &rep,
		}, nil
	}

	_, err = m.store.BindReworkInterventionTopic(ctx, it.ID, task.ID, iv.InterventionNo, opened.Topic.TopicID)
	if err != nil {
		return nil, err
	}
	_ = m.store.UpdateReworkTriggerOutcome(ctx, it.ID, task.ID, in.TriggerKey, "manager_intervene", 0, iv.InterventionNo, false, "")

	return &HandleResult{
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
		TopicID:              opened.Topic.TopicID,
		AgentID:              sel.Candidate.AgentID,
		PlannerLeaseToken:    leaseToken,
	}, nil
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
		Counted:         true,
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
	InputTokens         int64  `json:"inputTokens,omitempty"`
	OutputTokens        int64  `json:"outputTokens,omitempty"`
	TotalTokens         int64  `json:"totalTokens,omitempty"`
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

	// Record manager usage separately under scope="manager".
	m.recordManagerUsageBestEffort(ctx, iv, p.InputTokens, p.OutputTokens, p.TotalTokens)

	finalIvState := store.InterventionApplied
	if action == InterventionEscalate {
		finalIvState = store.InterventionEscalated
	}
	if _, err := m.store.FinishReworkIntervention(
		ctx, iv.IterationID, iv.TaskID, iv.InterventionNo,
		finalIvState, string(action), decisionID, string(rawParams), summary,
		p.InputTokens, p.OutputTokens, p.TotalTokens,
	); err != nil {
		return nil, err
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
		if selErr != nil {
			return fmt.Errorf("select worker after change_approach: %w", selErr)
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

	startReq := buildStartAttemptReq(iv.IterationID, iv.TaskID, chosen, cfg, prevSess, reuseTopicID, feedback, interventionOperation(iv), actor)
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
		var data struct {
			TopicID string                        `json:"topicId"`
			Turn    gatewayplugin.TopicTurnRecord `json:"turn"`
		}
		if err := json.Unmarshal(ev.Data, &data); err != nil {
			return nil
		}
		topicID := strings.TrimSpace(data.TopicID)
		if topicID == "" {
			topicID = strings.TrimSpace(data.Turn.TopicID)
		}
		if topicID == "" {
			topicID = ev.Object
		}
		// The gateway sends the turn itself, not one wrapped in "turn".
		if data.Turn.TurnID == "" {
			_ = json.Unmarshal(ev.Data, &data.Turn)
		}
		defer m.lockTopic(ctx, topicID)()
		return m.handleInterventionTurnEndedLocked(ctx, topicID, data.Turn)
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
		return m.failInterventionByTopicLocked(ctx, topicID, "manager_topic_closed")
	case gatewayplugin.EventTopicControlChanged:
		var data struct {
			TopicID       string `json:"topicId"`
			ControlStatus string `json:"controlStatus"`
		}
		if err := json.Unmarshal(ev.Data, &data); err != nil {
			return nil
		}
		if data.ControlStatus == "stopped" ||
			data.ControlStatus == string(gatewayplugin.TopicControlStatusTerminated) {
			topicID := strings.TrimSpace(data.TopicID)
			if topicID == "" {
				topicID = ev.Object
			}
			defer m.lockTopic(ctx, topicID)()
			return m.failInterventionByTopicLocked(ctx, topicID, "manager_session_"+data.ControlStatus)
		}
	}
	return nil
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
		return nil
	}
	if turn.Status == gatewayplugin.TopicTurnStatusFailed || turn.Status == gatewayplugin.TopicTurnStatusStopped {
		reason := strings.TrimSpace(turn.Error)
		if reason == "" {
			reason = "manager_turn_" + string(turn.Status)
		}
		return m.failInterventionLocked(ctx, iv, reason)
	}
	if turn.TurnID != "" && iv.LastRemindedTurn == turn.TurnID {
		return nil
	}
	if iv.ReminderCount >= iv.MaxReminders {
		return m.failInterventionLocked(ctx, iv, "manager_missing_intervention_decision")
	}
	if m.topics != nil {
		cfg, _, _ := m.store.GetDispatchConfig(ctx, iv.IterationID)
		grant := m.store.ResolveIterationGrant(ctx, iv.IterationID, cfg.GrantID, cfg.ScopeID, DefaultManagerPurpose)
		_, sendErr := m.topics.SendTopicMessage(ctx, gatewayplugin.SendTopicMessageParams{
			OperationID: fmt.Sprintf("rework-mgr-remind:%s:%s:i%d:r%d", iv.IterationID, iv.TaskID, iv.InterventionNo, iv.ReminderCount+1),
			TopicID:     iv.TopicID,
			Text:        fmt.Sprintf("Reminder %d/%d: please call `%s` with your decision (`reassign`, `split`, `change_approach`, or `escalate`).", iv.ReminderCount+1, iv.MaxReminders, ExposedSubmitInterventionToolName),
			AgentID:     iv.AgentID,
			GrantID:     grant.GrantID,
			ScopeID:     grant.ScopeID,
			Purpose:     grant.Purpose,
		})
		if sendErr != nil {
			return m.failInterventionLocked(ctx, iv, "manager_reminder_failed: "+sendErr.Error())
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

func (m *Manager) failInterventionLocked(ctx context.Context, iv store.ReworkIntervention, reason string) error {
	m.revokeInterventionToolsBestEffort(ctx, iv.TopicID)
	m.releaseLeaseBestEffort(ctx, iv.IterationID, iv.PlannerSessionID, iv.PlannerLeaseToken)
	m.recordManagerUsageBestEffort(ctx, iv, 0, 0, 0)
	if _, err := m.store.FinishReworkIntervention(ctx, iv.IterationID, iv.TaskID, iv.InterventionNo, store.InterventionFailed, "", "", "{}", reason, 0, 0, 0); err != nil {
		return err
	}
	st, _ := m.store.GetTaskReworkState(ctx, iv.IterationID, iv.TaskID)
	var findings []string
	_ = json.Unmarshal([]byte(st.LastFindingsJSON), &findings)
	rep := m.buildBlockReport(ctx, iv.IterationID, iv.TaskID, st.LastReason, findings, fmt.Sprintf("Manager intervention failed (%s)", reason), "Please inspect the rework history and decide how to resolve or unblock this task.")
	repJSON, _ := json.Marshal(rep)
	_, err := m.store.UpdateTaskReworkDirective(
		ctx, iv.IterationID, iv.TaskID, store.ReworkStateBlockedHuman,
		"", "", "", "", string(repJSON),
		domain.TaskBlocked, "waiting_human_manager_failed",
		"rework.blocked_human", fmt.Sprintf("evt-rework-mgr-failed:%s:%s:i%d", iv.IterationID, iv.TaskID, iv.InterventionNo), "plugin:iteration",
	)
	m.wakeBestEffort(ctx, iv.IterationID, "task_blocked_human")
	return err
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

func (m *Manager) reconcileOne(ctx context.Context, iv store.ReworkIntervention, report *ReconcileReport) {
	defer m.lockTask(iv.IterationID, iv.TaskID)()
	report.Checked++
	// It may have been opened, or decided, while this waited for the lock.
	if cur, err := m.store.GetReworkIntervention(ctx, iv.IterationID, iv.TaskID, iv.InterventionNo); err != nil {
		report.Errors++
		return
	} else if iv = cur; iv.State.IsTerminal() {
		return
	}
	if it, itErr := m.store.GetIteration(ctx, iv.IterationID); itErr == nil {
		if it.Status == domain.IterationTerminated || it.Status == domain.IterationCompleted {
			m.revokeInterventionToolsBestEffort(ctx, iv.TopicID)
			if err := m.failInterventionLocked(ctx, iv, "iteration_"+string(it.Status)); err != nil {
				report.Errors++
			} else {
				report.Failed++
			}
			return
		}
		if it.Status == domain.IterationPausedImmediate {
			report.StillRunning++
			return
		}
	}
	if iv.TopicID == "" {
		// Cut off while it was being opened: the trigger is still open, and dealing with it again opens the same one.
		report.StillRunning++
		return
	}
	got, getErr := m.topics.GetTopic(ctx, gatewayplugin.GetTopicParams{TopicID: iv.TopicID})
	if getErr != nil {
		if err := m.failInterventionLocked(ctx, iv, "manager_topic_missing"); err != nil {
			report.Errors++
		} else {
			report.Failed++
		}
		return
	}
	if got.Topic.Busy {
		report.StillRunning++
		return
	}
	if got.LatestTurn != nil && got.LatestTurn.Status != gatewayplugin.TopicTurnStatusRunning {
		before := iv.ReminderCount
		if err := m.handleInterventionTurnEndedLocked(ctx, iv.TopicID, *got.LatestTurn); err != nil {
			report.Errors++
			return
		}
		updated, _ := m.store.GetReworkIntervention(ctx, iv.IterationID, iv.TaskID, iv.InterventionNo)
		if updated.State == store.InterventionFailed {
			report.Failed++
		} else if updated.ReminderCount > before {
			report.Reminded++
		} else {
			report.StillRunning++
		}
		return
	}
	report.StillRunning++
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

func (m *Manager) recordManagerUsageBestEffort(ctx context.Context, iv store.ReworkIntervention, inTok, outTok, totalTok int64) {
	if inTok < 0 {
		inTok = 0
	}
	if outTok < 0 {
		outTok = 0
	}
	if totalTok < 0 {
		totalTok = 0
	}
	_, _ = m.store.RecordUsage(ctx, domain.UsageRecord{
		IterationID:    iv.IterationID,
		Scope:          domain.UsageScopeManager,
		TaskID:         iv.TaskID,
		AttemptNo:      iv.InterventionNo,
		SessionID:      iv.TopicID,
		DayKey:         m.now().UTC().Format("2006-01-02"),
		InputTokens:    inTok,
		OutputTokens:   outTok,
		TotalTokens:    totalTok,
		IdempotencyKey: fmt.Sprintf("rework-mgr-usage:%s:%s:i%d", iv.IterationID, iv.TaskID, iv.InterventionNo),
		RecordedAt:     m.now().UnixMilli(),
	})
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
				if _, err := roles.SelectCandidate([]domain.RoleCandidate{cand}, avail, approved); err == nil {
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
				if _, err := roles.SelectCandidate([]domain.RoleCandidate{w}, avail, approved); err == nil {
					return w, prevSess.TopicID, nil
				}
			}
		}
	}
	// 3. Fallback to highest-priority available worker candidate.
	sel, err := roles.SelectCandidate(workers, avail, approved)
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
) execution.StartAttemptRequest {
	cwd := cfg.Cwd
	host := cfg.Host
	useWorktree := cfg.UseWorktree
	if prevSess != nil {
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
