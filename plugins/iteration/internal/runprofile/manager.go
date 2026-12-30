package runprofile

import (
	"cmp"
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/dag"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/limits"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planner"
	"github.com/noir017/fleetherd/plugins/iteration/internal/roles"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

type Dependencies struct {
	Store       *store.Store
	Limits      LimitsService
	Waker       SchedulerWaker
	Planner     PlannerCaller
	Triggers    TriggerCanceler
	OnCompleted func(ctx context.Context, it domain.Iteration, summary CompletionSummary)
	OnReport    func(ctx context.Context, it domain.Iteration, summary CompletionSummary)
	// Settled says whether the plugin has nothing left to do for a task by itself. Nil: it never has.
	Settled func(ctx context.Context, iterationID, taskID string) (bool, error)
	Now     func() time.Time
}

type Manager struct {
	store       *store.Store
	limits      LimitsService
	waker       SchedulerWaker
	planner     PlannerCaller
	triggers    TriggerCanceler
	onCompleted func(ctx context.Context, it domain.Iteration, summary CompletionSummary)
	onReport    func(ctx context.Context, it domain.Iteration, summary CompletionSummary)
	settled     func(ctx context.Context, iterationID, taskID string) (bool, error)
	nowFn       func() time.Time

	mu    sync.Mutex
	locks map[string]*sync.Mutex
}

func NewManager(deps Dependencies) *Manager {
	nowFn := deps.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	return &Manager{
		store:       deps.Store,
		limits:      deps.Limits,
		waker:       deps.Waker,
		planner:     deps.Planner,
		triggers:    deps.Triggers,
		onCompleted: deps.OnCompleted,
		onReport:    deps.OnReport,
		settled:     deps.Settled,
		nowFn:       nowFn,
		locks:       make(map[string]*sync.Mutex),
	}
}

func (m *Manager) now() time.Time {
	return m.nowFn().UTC()
}

func (m *Manager) lockIteration(iterID string) func() {
	m.mu.Lock()
	l, ok := m.locks[iterID]
	if !ok {
		l = &sync.Mutex{}
		m.locks[iterID] = l
	}
	m.mu.Unlock()
	l.Lock()
	return l.Unlock
}

// ListPresets returns the four pre-filled templates with their editable fields.
func (m *Manager) ListPresets() []PresetTemplate {
	return ListPresets()
}

// ApplyPreset populates an iteration's three composable groups from a preset template,
// applies any field-level overrides, and persists the result.
func (m *Manager) ApplyPreset(ctx context.Context, iterationID string, presetID PresetID, overrides *ProfileOverrides) (RunProfile, error) {
	profile, err := BuildProfileFromPreset(iterationID, presetID)
	if err != nil {
		return RunProfile{}, err
	}
	if overrides != nil {
		if overrides.Sources != nil {
			profile.Sources = *overrides.Sources
		}
		if overrides.Stop != nil {
			profile.Stop = *overrides.Stop
		}
		if overrides.Limits != nil {
			lim := *overrides.Limits
			lim.IterationID = profile.IterationID
			profile.Limits = lim
		}
	}
	return m.SetProfile(ctx, profile)
}

// SetProfile validates and persists the three composable groups (Sources, Stop, Limits)
// and synchronizes the underlying limits and manager configs.
func (m *Manager) SetProfile(ctx context.Context, profile RunProfile) (RunProfile, error) {
	iterID := strings.TrimSpace(profile.IterationID)
	if iterID == "" {
		return RunProfile{}, fmt.Errorf("%w: iterationId is required", ErrInvalidInput)
	}
	unlock := m.lockIteration(iterID)
	defer unlock()

	it, err := m.store.GetIteration(ctx, iterID)
	if err != nil {
		return RunProfile{}, err
	}
	profile.IterationID = iterID
	profile = NormalizeProfile(profile)

	if issues := ValidateProfile(profile, it.Direction); len(issues) > 0 {
		return RunProfile{}, fmt.Errorf("%w: %s", ErrInvalidInput, issues[0].Message)
	}

	srcBytes, err := json.Marshal(profile.Sources)
	if err != nil {
		return RunProfile{}, fmt.Errorf("marshal sources: %w", err)
	}
	stopBytes, err := json.Marshal(profile.Stop)
	if err != nil {
		return RunProfile{}, fmt.Errorf("marshal stop: %w", err)
	}

	if _, err := m.store.SaveRunProfile(ctx, store.RunProfileRecord{
		IterationID: iterID,
		PresetID:    string(profile.PresetID),
		SourcesJSON: string(srcBytes),
		StopJSON:    string(stopBytes),
	}); err != nil {
		return RunProfile{}, err
	}

	if m.limits != nil {
		limCfg := profile.Limits
		limCfg.IterationID = iterID
		savedLim, err := m.limits.SetConfig(ctx, limCfg)
		if err != nil {
			return RunProfile{}, err
		}
		profile.Limits = savedLim
	}

	if err := m.syncManagerConfig(ctx, it, profile); err != nil {
		return RunProfile{}, err
	}

	return m.getProfileLocked(ctx, iterID)
}

func (m *Manager) syncManagerConfig(ctx context.Context, it domain.Iteration, profile RunProfile) error {
	existing, ok, err := m.store.GetManagerConfig(ctx, it.ID)
	if err != nil {
		return err
	}
	if !ok {
		existing = store.ManagerConfig{IterationID: it.ID}
	}
	existing.IterationID = it.ID
	existing.GoalEnabled = profile.Sources.GoalDecompose || profile.Stop.WhenGoalAchieved
	if strings.TrimSpace(profile.Sources.GoalCriteria) != "" {
		existing.GoalCriteria = strings.TrimSpace(profile.Sources.GoalCriteria)
	}
	existing.ExploreEnabled = profile.Sources.Explore
	if profile.Sources.ExploreMinReadyTasks > 0 {
		existing.ExploreMinReadyTasks = profile.Sources.ExploreMinReadyTasks
	}
	if profile.Sources.ExploreBatchSize > 0 {
		existing.ExploreBatchSize = profile.Sources.ExploreBatchSize
	}
	if strings.TrimSpace(it.Direction) != "" && strings.TrimSpace(existing.ExploreDirection) == "" {
		existing.ExploreDirection = strings.TrimSpace(it.Direction)
	}
	if profile.Sources.ExploreAllowedScopes != nil {
		existing.ExploreAllowedScopes = append([]string(nil), profile.Sources.ExploreAllowedScopes...)
	}
	if profile.Sources.ExploreForbiddenScopes != nil {
		existing.ExploreForbiddenScopes = append([]string(nil), profile.Sources.ExploreForbiddenScopes...)
	}
	if strings.TrimSpace(profile.Limits.Timezone) != "" {
		existing.Timezone = strings.TrimSpace(profile.Limits.Timezone)
	}
	_, err = m.store.UpsertManagerConfig(ctx, existing)
	return err
}

// GetProfile loads the composable RunProfile for an iteration.
func (m *Manager) GetProfile(ctx context.Context, iterationID string) (RunProfile, error) {
	iterID := strings.TrimSpace(iterationID)
	if iterID == "" {
		return RunProfile{}, fmt.Errorf("%w: iterationId is required", ErrInvalidInput)
	}
	return m.getProfileLocked(ctx, iterID)
}

func (m *Manager) getProfileLocked(ctx context.Context, iterID string) (RunProfile, error) {
	if _, err := m.store.GetIteration(ctx, iterID); err != nil {
		return RunProfile{}, err
	}
	rec, exists, err := m.store.GetRunProfile(ctx, iterID)
	if err != nil {
		return RunProfile{}, err
	}
	var profile RunProfile
	if !exists || (strings.TrimSpace(rec.SourcesJSON) == "{}" && strings.TrimSpace(rec.StopJSON) == "{}") {
		profile = DefaultProfile(iterID)
	} else {
		profile = RunProfile{
			IterationID: iterID,
			PresetID:    PresetID(rec.PresetID),
		}
		if err := json.Unmarshal([]byte(rec.SourcesJSON), &profile.Sources); err != nil {
			return RunProfile{}, fmt.Errorf("decode sources_json: %w", err)
		}
		if err := json.Unmarshal([]byte(rec.StopJSON), &profile.Stop); err != nil {
			return RunProfile{}, fmt.Errorf("decode stop_json: %w", err)
		}
	}
	if m.limits != nil {
		if limCfg, lErr := m.limits.GetConfig(ctx, iterID); lErr == nil {
			profile.Limits = limCfg
		}
	}
	profile = NormalizeProfile(profile)
	return profile, nil
}

// ValidateBeforeStart verifies all pre-start requirements (including conditional manager role requirement)
// before an iteration transitions to running.
func (m *Manager) ValidateBeforeStart(ctx context.Context, iterationID string) (StartValidationResult, error) {
	iterID := strings.TrimSpace(iterationID)
	if iterID == "" {
		return StartValidationResult{}, fmt.Errorf("%w: iterationId is required", ErrInvalidInput)
	}
	it, err := m.store.GetIteration(ctx, iterID)
	if err != nil {
		return StartValidationResult{}, err
	}
	profile, err := m.getProfileLocked(ctx, iterID)
	if err != nil {
		return StartValidationResult{}, err
	}
	mgrReq := ComputeManagerRequirement(profile)
	res := StartValidationResult{
		IterationID:        iterID,
		ManagerRequirement: mgrReq,
	}

	// 1. Structural profile checks (sources, stop, direction, limits).
	res.Issues = append(res.Issues, ValidateProfile(profile, it.Direction)...)

	// 2. Role candidate checks (worker always required; reviewer if verification != none; manager ONLY when needed).
	cands, err := m.store.ListRoleCandidates(ctx, iterID)
	if err != nil {
		return StartValidationResult{}, err
	}
	var roleCfg roles.Config
	for _, c := range cands {
		switch c.Role {
		case domain.RoleManager:
			roleCfg.Manager = append(roleCfg.Manager, c)
		case domain.RoleWorker:
			roleCfg.Worker = append(roleCfg.Worker, c)
		case domain.RoleReviewer:
			roleCfg.Reviewer = append(roleCfg.Reviewer, c)
		}
	}
	if len(roleCfg.Worker) == 0 {
		res.Issues = append(res.Issues, ValidationIssue{
			Code:    "missing_worker_role",
			Field:   "roles.worker",
			Message: "启动前必须至少配置 1 个执行智能体（worker）候选。",
		})
	}
	if it.VerificationMode != domain.VerifyNone && len(roleCfg.Reviewer) == 0 {
		res.Issues = append(res.Issues, ValidationIssue{
			Code:    "missing_reviewer_role",
			Field:   "roles.reviewer",
			Message: fmt.Sprintf("当前验收模式为 %s，启动前必须至少配置 1 个验收智能体（reviewer）候选。", it.VerificationMode),
		})
	}
	if mgrReq.Required && len(roleCfg.Manager) == 0 {
		res.Issues = append(res.Issues, ValidationIssue{
			Code:    "missing_manager_role",
			Field:   "roles.manager",
			Message: mgrReq.Message,
		})
	}
	if err := roles.ValidateConfig(roleCfg, roles.Requirements{
		VerificationMode: it.VerificationMode,
		NeedsManager:     mgrReq.Required,
	}); err != nil && len(res.Issues) == 0 {
		res.Issues = append(res.Issues, ValidationIssue{
			Code:    "invalid_role_config",
			Field:   "roles",
			Message: err.Error(),
		})
	}

	res.Valid = len(res.Issues) == 0
	return res, nil
}

// StartIteration runs ValidateBeforeStart and refuses to start if any requirement (such as a needed manager)
// is missing. When valid, it transitions draft -> running and runs an initial Evaluate pass.
func (m *Manager) StartIteration(ctx context.Context, req StartRequest) (StartResult, error) {
	iterID := strings.TrimSpace(req.IterationID)
	if iterID == "" {
		return StartResult{}, fmt.Errorf("%w: iterationId is required", ErrInvalidInput)
	}
	actor := strings.TrimSpace(req.Actor)
	if actor == "" {
		actor = "human:operator"
	}

	unlock := m.lockIteration(iterID)
	var notifyRes *EvaluateResult
	defer func() {
		unlock()
		if notifyRes != nil {
			m.notifyIfCompleted(ctx, *notifyRes)
		}
	}()

	it, err := m.store.GetIteration(ctx, iterID)
	if err != nil {
		return StartResult{}, err
	}
	if it.Status == domain.IterationTerminated {
		return StartResult{}, fmt.Errorf("%w: cannot start terminated iteration %s", ErrIterationTerminated, iterID)
	}
	if it.Status != domain.IterationDraft && it.Status != domain.IterationRunning {
		return StartResult{}, fmt.Errorf("%w: cannot start iteration %s from status %s", ErrInvalidTransition, iterID, it.Status)
	}

	val, err := m.ValidateBeforeStart(ctx, iterID)
	if err != nil {
		return StartResult{}, err
	}
	if !val.Valid {
		for _, iss := range val.Issues {
			if iss.Code == "missing_manager_role" {
				return StartResult{
					IterationID: iterID,
					Status:      it.Status,
					Validation:  val,
				}, fmt.Errorf("%w: %s", ErrManagerRequired, iss.Message)
			}
		}
		return StartResult{
			IterationID: iterID,
			Status:      it.Status,
			Validation:  val,
		}, fmt.Errorf("%w: %s", ErrStartValidationFailed, val.Issues[0].Message)
	}

	if it.Status == domain.IterationDraft {
		updated, err := m.store.UpdateIterationStatus(ctx, iterID, it.Version, domain.IterationRunning, fmt.Sprintf("ev-start:%s:%d", iterID, m.now().UnixMilli()), actor)
		if err != nil {
			return StartResult{}, err
		}
		it = updated
	}

	evalRes, err := m.evaluateLocked(ctx, iterID, "iteration_started")
	if err != nil {
		return StartResult{
			IterationID: iterID,
			Status:      it.Status,
			Validation:  val,
		}, err
	}
	notifyRes = &evalRes
	return StartResult{
		IterationID: iterID,
		Status:      evalRes.IterationStatus,
		Validation:  val,
		Evaluation:  &evalRes,
	}, nil
}

// Evaluate inspects the iteration's current tasks, limits, goal state, and exploration state,
// and advances it according to its three composable groups (never switching on PresetID).
func (m *Manager) Evaluate(ctx context.Context, iterationID string, reason string) (EvaluateResult, error) {
	iterID := strings.TrimSpace(iterationID)
	if iterID == "" {
		return EvaluateResult{}, fmt.Errorf("%w: iterationId is required", ErrInvalidInput)
	}
	if strings.TrimSpace(reason) == "" {
		reason = "evaluate"
	}
	unlock := m.lockIteration(iterID)
	res, err := m.evaluateLocked(ctx, iterID, reason)
	unlock()
	if err == nil {
		m.notifyIfCompleted(ctx, res)
	}
	return res, err
}

func (m *Manager) notifyIfCompleted(ctx context.Context, res EvaluateResult) {
	if res.Completed && !res.AlreadyCompleted && res.Summary != nil && m.onCompleted != nil {
		if it, err := m.store.GetIteration(ctx, res.IterationID); err == nil {
			m.onCompleted(ctx, it, *res.Summary)
		}
		return
	}
	if res.Report != nil && !res.ReportAlreadySent && m.onReport != nil {
		if it, err := m.store.GetIteration(ctx, res.IterationID); err == nil {
			m.onReport(ctx, it, *res.Report)
		}
	}
}

func (m *Manager) evaluateLocked(ctx context.Context, iterID string, reason string) (EvaluateResult, error) {
	now := m.now()
	nowMs := now.UnixMilli()

	it, err := m.store.GetIteration(ctx, iterID)
	if err != nil {
		return EvaluateResult{}, err
	}
	res := EvaluateResult{
		IterationID:     iterID,
		IterationStatus: it.Status,
	}

	switch it.Status {
	case domain.IterationDraft:
		res.RuntimeState = StateIdle
		return res, nil
	case domain.IterationTerminated:
		res.RuntimeState = StateTerminated
		return res, nil
	case domain.IterationPausedScheduling, domain.IterationPausedImmediate:
		res.RuntimeState = StatePausedHuman
		res.WaitReason = "paused_by_human:" + string(it.Status)
		_ = m.store.UpdateRunProfileRuntimeState(ctx, iterID, string(res.RuntimeState), res.WaitReason, 0, nowMs)
		return res, nil
	case domain.IterationCompleted:
		res.RuntimeState = StateCompleted
		res.Completed = true
		res.AlreadyCompleted = true
		if sumRec, ok, sErr := m.store.GetActiveCompletionSummary(ctx, iterID); sErr == nil && ok {
			res.Summary = DecodeSummary(sumRec)
		}
		return res, nil
	}

	profile, err := m.getProfileLocked(ctx, iterID)
	if err != nil {
		return EvaluateResult{}, err
	}
	profileRec, _, _ := m.store.GetRunProfile(ctx, iterID)

	tasks, err := m.store.ListTasks(ctx, iterID)
	if err != nil {
		return EvaluateResult{}, err
	}
	edges, err := m.store.ListEdges(ctx, iterID)
	if err != nil {
		return EvaluateResult{}, err
	}

	unsettled, err := m.unsettled(ctx, tasks)
	if err != nil {
		return EvaluateResult{}, err
	}
	counts := classifyTasks(tasks, edges, m.loadPendingRecoveries(ctx, iterID), unsettled)

	var limStatus limits.Status
	limAllowed := true
	if m.limits != nil {
		if st, lErr := m.limits.Status(ctx, iterID); lErr == nil {
			limStatus = st
			limAllowed = st.Allowed
			_ = m.limits.WakeWhenAllowed(ctx, iterID, st.NextRunnableAt, st.BlockCode, st.BlockReason) // tried again by the next sweep
		}
	}

	mgrSess, mgrErr := m.store.GetManagerSession(ctx, iterID)
	hasMgrSess := mgrErr == nil

	// 1. In-flight tasks present: never stop mid-flight (natural drain).
	if counts.inFlight > 0 {
		res.RuntimeState = StateActive
		// A free slot does not wait for whoever still works beside it.
		if counts.ready > 0 && limAllowed && m.waker != nil {
			wakeRes, wErr := m.waker.Wake(ctx, scheduler.WakeRequest{
				IterationID: iterID,
				Reason:      "runprofile:" + reason,
				Actor:       "plugin:iteration",
			})
			if wErr != nil {
				return EvaluateResult{}, wErr
			}
			res.DispatchedCount = len(wakeRes.Dispatched)
		}
		// While active, if autonomous exploration is enabled and ready count is low, top up queue.
		if profile.Sources.Explore && limAllowed && !isExploreExhausted(profile, hasMgrSess, mgrSess) &&
			counts.ready < profile.Sources.ExploreMinReadyTasks && m.planner != nil {
			tr, tErr := m.planner.TriggerExplore(ctx, planner.TriggerRequest{
				IterationID: iterID,
				Reason:      "explore_low_ready:" + reason,
			})
			if tErr == nil {
				res.ManagerInvoked = tr.Invoked
				res.ManagerRunKind = tr.RunKind
				res.ManagerSkipReason = tr.SkipReason
			}
		}
		_ = m.store.UpdateRunProfileRuntimeState(ctx, iterID, string(res.RuntimeState), "", 0, nowMs)
		return res, nil
	}

	// 2. Hard terminal limits reached (deadline_reached / task_limit_reached) with 0 in-flight: natural stop.
	if profile.Stop.WhenLimitsReached && isTerminalLimitBlock(limStatus.BlockCode) {
		return m.completeIterationLocked(ctx, it, profile, tasks, limStatus.BlockCode, limStatus.BlockReason, nowMs)
	}

	// 3. Goal already verified as achieved with 0 in-flight: natural stop.
	// Wait for the manager's goal_check turn to finish first so topic.turn.ended
	// records the final turn's token usage before we snapshot the completion summary.
	if profile.Stop.WhenGoalAchieved && hasMgrSess && mgrSess.GoalAchieved {
		if strings.TrimSpace(mgrSess.ActiveTurnID) != "" {
			res.RuntimeState = StateVerifyingGoal
			_ = m.store.UpdateRunProfileRuntimeState(ctx, iterID, string(res.RuntimeState), "", 0, nowMs)
			return res, nil
		}
		return m.completeIterationLocked(ctx, it, profile, tasks, StopReasonGoalAchieved, mgrSess.GoalSummary, nowMs)
	}

	// 4. Ready tasks available: dispatch via scheduler (or wait if temporary limit like outside_time_window / daily_token_limit).
	if counts.ready > 0 {
		if !limAllowed {
			res.RuntimeState = StateWaitingLimit
			res.WaitReason = limStatus.BlockCode
			res.NextWakeAt = limStatus.NextRunnableAt
			_ = m.store.UpdateRunProfileRuntimeState(ctx, iterID, string(res.RuntimeState), res.WaitReason, 0, nowMs)
			if len(tasks) > 0 {
				m.attachWrapUpReportLocked(ctx, &res, it, profile, tasks, limStatus.BlockCode, limStatus.BlockReason, limStatus.NextRunnableAt, nowMs)
			}
			return res, nil
		}
		if m.waker != nil {
			wakeRes, wErr := m.waker.Wake(ctx, scheduler.WakeRequest{
				IterationID: iterID,
				Reason:      "runprofile:" + reason,
				Actor:       "plugin:iteration",
			})
			if wErr != nil {
				return EvaluateResult{}, wErr
			}
			res.DispatchedCount = len(wakeRes.Dispatched)
			if len(wakeRes.Dispatched) == 0 && len(wakeRes.Blocked) > 0 {
				blk := wakeRes.Blocked[0]
				if blk.Scope == scheduler.GateScopeIteration && blk.Code != "" {
					if profile.Stop.WhenLimitsReached && isTerminalLimitBlock(blk.Code) {
						return m.completeIterationLocked(ctx, it, profile, tasks, blk.Code, blk.Reason, nowMs)
					}
					res.RuntimeState = StateWaitingLimit
					res.WaitReason = blk.Code
					_ = m.store.UpdateRunProfileRuntimeState(ctx, iterID, string(res.RuntimeState), res.WaitReason, 0, nowMs)
					if len(tasks) > 0 {
						m.attachWrapUpReportLocked(ctx, &res, it, profile, tasks, blk.Code, blk.Reason, limStatus.NextRunnableAt, nowMs)
					}
					return res, nil
				}
			}
		}
		// If exploration is enabled and ready count after dispatch is still below threshold, trigger explore.
		remainingReady := counts.ready - res.DispatchedCount
		if remainingReady < 0 {
			remainingReady = 0
		}
		if profile.Sources.Explore && limAllowed && !isExploreExhausted(profile, hasMgrSess, mgrSess) &&
			remainingReady < profile.Sources.ExploreMinReadyTasks && m.planner != nil {
			tr, tErr := m.planner.TriggerExplore(ctx, planner.TriggerRequest{
				IterationID: iterID,
				Reason:      "explore_low_ready:" + reason,
			})
			if tErr == nil {
				res.ManagerInvoked = tr.Invoked
				res.ManagerRunKind = tr.RunKind
				res.ManagerSkipReason = tr.SkipReason
			}
		}
		res.RuntimeState = StateActive
		_ = m.store.UpdateRunProfileRuntimeState(ctx, iterID, string(res.RuntimeState), "", 0, nowMs)
		return res, nil
	}

	// 5. Tasks waiting on human decision (pending_approval / pending_accept / blocked): checked before upstream deps
	// because downstream tasks queued behind a human-waiting task are actually waiting on the person.
	if counts.waitingHuman > 0 {
		res.RuntimeState = StateWaitingHuman
		res.WaitReason = fmt.Sprintf("waiting for human decision on tasks: %s", strings.Join(counts.waitingHumanTaskLabels, ", "))
		_ = m.store.UpdateRunProfileRuntimeState(ctx, iterID, string(res.RuntimeState), res.WaitReason, 0, nowMs)
		if len(tasks) > 0 {
			m.attachWrapUpReportLocked(ctx, &res, it, profile, tasks, StopReasonWaitingHuman, res.WaitReason, 0, nowMs)
		}
		return res, nil
	}

	// 6. Queued tasks exist, but none are ready (blocked on upstream dependencies): NEVER falsely report completed!
	if counts.queuedBlockedByDep > 0 {
		res.RuntimeState = StateWaitingDependency
		res.WaitReason = fmt.Sprintf("waiting on upstream dependencies for tasks: %s", strings.Join(counts.blockedDepTaskIDs, ", "))
		_ = m.store.UpdateRunProfileRuntimeState(ctx, iterID, string(res.RuntimeState), res.WaitReason, 0, nowMs)
		if len(tasks) > 0 {
			m.attachWrapUpReportLocked(ctx, &res, it, profile, tasks, StopReasonWaitingDependency, res.WaitReason, 0, nowMs)
		}
		return res, nil
	}

	// 6b. Tasks waiting for recovery (backoff, candidate recovery, reconciliation, or handoff): NEVER falsely report completed!
	if counts.waitingRecovery > 0 {
		res.RuntimeState = StateActive
		res.WaitReason = fmt.Sprintf("waiting for recovery on tasks: %s", strings.Join(counts.waitingRecoveryTaskLabels, ", "))
		if counts.nextRecoveryAt > 0 {
			res.NextWakeAt = counts.nextRecoveryAt
		}
		_ = m.store.UpdateRunProfileRuntimeState(ctx, iterID, string(res.RuntimeState), res.WaitReason, 0, nowMs)
		return res, nil
	}

	// 7. Queue is drained (inFlight == 0, queued == 0, waitingHuman == 0).
	// 7a. Initial goal decomposition when goalDecompose is enabled and no tasks exist yet.
	if profile.Sources.GoalDecompose && len(tasks) == 0 && m.planner != nil {
		tr, tErr := m.planner.TriggerPlan(ctx, planner.TriggerRequest{
			IterationID: iterID,
			Reason:      "goal_initial_decompose:" + reason,
		})
		if tErr != nil {
			return EvaluateResult{}, tErr
		}
		res.ManagerInvoked = tr.Invoked
		res.ManagerRunKind = tr.RunKind
		res.ManagerSkipReason = tr.SkipReason
		res.NextWakeAt = tr.NextAllowedAt
		if tr.SkipReason == "manager_daily_token_limit_reached" {
			res.RuntimeState = StateWaitingLimit
			res.WaitReason = tr.SkipReason
		} else {
			res.RuntimeState = StatePlanning
		}
		_ = m.store.UpdateRunProfileRuntimeState(ctx, iterID, string(res.RuntimeState), res.WaitReason, 0, nowMs)
		return res, nil
	}

	// 7b. Goal achievement check (evidence-backed) when stop.whenGoalAchieved is enabled.
	if profile.Stop.WhenGoalAchieved && (!hasMgrSess || !mgrSess.GoalAchieved) && len(tasks) > 0 && m.planner != nil {
		tr, tErr := m.planner.TriggerGoalCheck(ctx, planner.TriggerRequest{
			IterationID: iterID,
			Reason:      "goal_check_on_drain:" + reason,
		})
		if tErr != nil {
			return EvaluateResult{}, tErr
		}
		res.ManagerInvoked = tr.Invoked
		res.ManagerRunKind = tr.RunKind
		res.ManagerSkipReason = tr.SkipReason
		res.NextWakeAt = tr.NextAllowedAt
		if tr.SkipReason == "manager_daily_token_limit_reached" {
			res.RuntimeState = StateWaitingLimit
			res.WaitReason = tr.SkipReason
		} else {
			res.RuntimeState = StateVerifyingGoal
		}
		_ = m.store.UpdateRunProfileRuntimeState(ctx, iterID, string(res.RuntimeState), res.WaitReason, 0, nowMs)
		return res, nil
	}

	// 7c. Autonomous exploration when sources.explore is enabled.
	if profile.Sources.Explore {
		if isExploreExhausted(profile, hasMgrSess, mgrSess) {
			if profile.Stop.WhenExploreExhausted {
				return m.completeIterationLocked(
					ctx, it, profile, tasks,
					StopReasonExploreExhausted,
					fmt.Sprintf("autonomous exploration exhausted after %d consecutive empty pass(es)", mgrSess.ExploreConsecutiveEmpty),
					nowMs,
				)
			}
		} else {
			if !limAllowed {
				res.RuntimeState = StateWaitingLimit
				res.WaitReason = limStatus.BlockCode
				res.NextWakeAt = limStatus.NextRunnableAt
				_ = m.store.UpdateRunProfileRuntimeState(ctx, iterID, string(res.RuntimeState), res.WaitReason, 0, nowMs)
				if len(tasks) > 0 {
					m.attachWrapUpReportLocked(ctx, &res, it, profile, tasks, limStatus.BlockCode, limStatus.BlockReason, limStatus.NextRunnableAt, nowMs)
				}
				return res, nil
			}
			if m.planner != nil {
				tr, tErr := m.planner.TriggerExplore(ctx, planner.TriggerRequest{
					IterationID: iterID,
					Reason:      "explore_queue_empty:" + reason,
				})
				if tErr != nil {
					return EvaluateResult{}, tErr
				}
				res.ManagerInvoked = tr.Invoked
				res.ManagerRunKind = tr.RunKind
				res.ManagerSkipReason = tr.SkipReason
				switch {
				case tr.Invoked:
					res.RuntimeState = StateExploring
				case tr.SkipReason == "explore_backoff" || tr.SkipReason == "explore_backoff_active":
					res.RuntimeState = StateSleeping
					res.WaitReason = "explore_backoff"
					res.NextWakeAt = tr.NextAllowedAt
				case tr.SkipReason == "manager_daily_token_limit_reached":
					res.RuntimeState = StateWaitingLimit
					res.WaitReason = tr.SkipReason
				default:
					res.RuntimeState = StateSleeping
					res.WaitReason = tr.SkipReason
				}
				sleepingSince := int64(0)
				if res.RuntimeState == StateSleeping {
					sleepingSince = preserveSleepingSince(profileRec, nowMs)
				}
				_ = m.store.UpdateRunProfileRuntimeState(ctx, iterID, string(res.RuntimeState), res.WaitReason, sleepingSince, nowMs)
				return res, nil
			}
		}
	}

	// 7d. Queue drained stop condition (e.g. checklist).
	if profile.Stop.WhenQueueDrained {
		return m.completeIterationLocked(
			ctx, it, profile, tasks,
			StopReasonQueueDrained,
			fmt.Sprintf("all %d task(s) reached terminal state", len(tasks)),
			nowMs,
		)
	}

	// 7e. Idle sleep (e.g. daemon waiting for schedule/external/manual tasks).
	res.RuntimeState = StateSleeping
	res.WaitReason = "idle_waiting_for_tasks"
	sleepingSince := preserveSleepingSince(profileRec, nowMs)
	_ = m.store.UpdateRunProfileRuntimeState(ctx, iterID, string(res.RuntimeState), res.WaitReason, sleepingSince, nowMs)
	return res, nil
}

// HandleNewTaskArrived wakes a sleeping running iteration or applies Stop.OnNewTaskAfterStop
// when a new task arrives after a natural stop (completed). Never revives terminated or human-paused iterations.
func (m *Manager) HandleNewTaskArrived(ctx context.Context, req NewTaskArrivedRequest) (NewTaskDecision, error) {
	iterID := strings.TrimSpace(req.IterationID)
	if iterID == "" {
		return NewTaskDecision{}, fmt.Errorf("%w: iterationId is required", ErrInvalidInput)
	}
	actor := strings.TrimSpace(req.Actor)
	if actor == "" {
		actor = "plugin:iteration"
	}
	unlock := m.lockIteration(iterID)
	defer unlock()

	it, err := m.store.GetIteration(ctx, iterID)
	if err != nil {
		return NewTaskDecision{}, err
	}
	switch it.Status {
	case domain.IterationTerminated:
		return NewTaskDecision{
			IterationID:     iterID,
			IterationStatus: it.Status,
			Allowed:         false,
			Action:          "rejected",
			Reason:          "iteration is terminated and cannot be revived",
		}, ErrIterationTerminated
	case domain.IterationPausedScheduling, domain.IterationPausedImmediate:
		return NewTaskDecision{
			IterationID:     iterID,
			IterationStatus: it.Status,
			Allowed:         true,
			Action:          "deferred_human_paused",
			Reason:          "iteration is paused by human; task will wait until human resumes",
		}, nil
	case domain.IterationDraft:
		return NewTaskDecision{
			IterationID:     iterID,
			IterationStatus: it.Status,
			Allowed:         true,
			Action:          "queued_in_draft",
			Reason:          "iteration is still in draft; start iteration to begin dispatch",
		}, nil
	case domain.IterationRunning:
		profileRec, _, _ := m.store.GetRunProfile(ctx, iterID)
		wasSleeping := profileRec.RuntimeState == string(StateSleeping)
		nowMs := m.now().UnixMilli()
		if wasSleeping {
			_ = m.store.WithTx(ctx, func(tx *sql.Tx) error {
				payload, _ := json.Marshal(map[string]any{
					"source": string(req.Source),
					"taskId": req.TaskID,
					"reason": req.Reason,
				})
				_, txErr := m.store.AppendEventTx(ctx, tx, domain.Event{
					EventID:     fmt.Sprintf("ev-wake-sleep:%s:%s:%d", iterID, req.TaskID, nowMs),
					IterationID: iterID,
					Kind:        "runprofile.woke_from_sleep",
					Actor:       actor,
					PayloadJSON: string(payload),
					CreatedAt:   nowMs,
				})
				return txErr
			})
		}
		evalRes, err := m.evaluateLocked(ctx, iterID, "new_task_arrived")
		if err != nil {
			return NewTaskDecision{}, err
		}
		action := "active_woken"
		if wasSleeping {
			action = "woken_from_sleep"
		}
		return NewTaskDecision{
			IterationID:     iterID,
			IterationStatus: evalRes.IterationStatus,
			Allowed:         true,
			Action:          action,
			Woken:           true,
			DispatchedCount: evalRes.DispatchedCount,
			Reason:          req.Reason,
		}, nil
	case domain.IterationCompleted:
		profile, err := m.getProfileLocked(ctx, iterID)
		if err != nil {
			return NewTaskDecision{}, err
		}
		policy := profile.Stop.OnNewTaskAfterStop
		switch policy {
		case AfterStopReject:
			return NewTaskDecision{
				IterationID:     iterID,
				IterationStatus: it.Status,
				Allowed:         false,
				Action:          "rejected",
				Reason:          "iteration already completed; policy is reject (create a new iteration or explicitly reopen)",
			}, nil
		case AfterStopQueuePending:
			return NewTaskDecision{
				IterationID:     iterID,
				IterationStatus: it.Status,
				Allowed:         true,
				Action:          "queued_pending_approval",
				Reopened:        false,
				Reason:          "iteration already completed; new task held as pending_approval until human reopens",
			}, nil
		case AfterStopReopen:
			reopened, err := m.store.ReopenCompletedIteration(ctx, iterID, actor, "new_task_arrived:"+string(req.Source))
			if err != nil {
				return NewTaskDecision{}, err
			}
			evalRes, err := m.evaluateLocked(ctx, iterID, "reopened_on_new_task")
			if err != nil {
				return NewTaskDecision{}, err
			}
			return NewTaskDecision{
				IterationID:     iterID,
				IterationStatus: reopened.Status,
				Allowed:         true,
				Action:          "reopened",
				Reopened:        true,
				Woken:           true,
				DispatchedCount: evalRes.DispatchedCount,
				Reason:          "iteration reopened automatically on new task arrival",
			}, nil
		default:
			return NewTaskDecision{
				IterationID:     iterID,
				IterationStatus: it.Status,
				Allowed:         false,
				Action:          "rejected",
				Reason:          "unsupported onNewTaskAfterStop policy",
			}, nil
		}
	default:
		return NewTaskDecision{}, fmt.Errorf("%w: unexpected iteration status %s", ErrInvalidTransition, it.Status)
	}
}

// Status returns the complete composable profile, manager requirement, runtime state, limits status, and active summary.
func (m *Manager) Status(ctx context.Context, iterationID string) (StatusSnapshot, error) {
	iterID := strings.TrimSpace(iterationID)
	if iterID == "" {
		return StatusSnapshot{}, fmt.Errorf("%w: iterationId is required", ErrInvalidInput)
	}
	it, err := m.store.GetIteration(ctx, iterID)
	if err != nil {
		return StatusSnapshot{}, err
	}
	profile, err := m.getProfileLocked(ctx, iterID)
	if err != nil {
		return StatusSnapshot{}, err
	}
	rec, exists, err := m.store.GetRunProfile(ctx, iterID)
	if err != nil {
		return StatusSnapshot{}, err
	}
	snap := StatusSnapshot{
		IterationID:        iterID,
		IterationStatus:    it.Status,
		RuntimeState:       deriveRuntimeState(it.Status, rec, exists),
		WaitReason:         rec.WaitReason,
		SleepingSince:      rec.SleepingSince,
		LastEvaluatedAt:    rec.LastEvaluatedAt,
		Profile:            profile,
		ManagerRequirement: ComputeManagerRequirement(profile),
	}
	if m.limits != nil {
		if ls, lErr := m.limits.Status(ctx, iterID); lErr == nil {
			snap.LimitsStatus = &ls
		}
	}
	if sumRec, ok, sErr := m.store.GetActiveCompletionSummary(ctx, iterID); sErr == nil && ok {
		snap.ActiveSummary = DecodeSummary(sumRec)
	}
	return snap, nil
}

// GetSummaries returns the active summary (if any) and full completion summary history for an iteration.
func (m *Manager) GetSummaries(ctx context.Context, iterationID string) (*CompletionSummary, []CompletionSummary, error) {
	iterID := strings.TrimSpace(iterationID)
	if iterID == "" {
		return nil, nil, fmt.Errorf("%w: iterationId is required", ErrInvalidInput)
	}
	recs, err := m.store.ListCompletionSummaries(ctx, iterID)
	if err != nil {
		return nil, nil, err
	}
	var active *CompletionSummary
	out := make([]CompletionSummary, 0, len(recs))
	for _, r := range recs {
		s := DecodeSummary(r)
		if s == nil {
			continue
		}
		out = append(out, *s)
		if s.Active && active == nil {
			copySum := *s
			active = &copySum
		}
	}
	return active, out, nil
}

// ReconcileStartup re-evaluates all running iterations after a plugin restart without duplicating side effects.
func (m *Manager) ReconcileStartup(ctx context.Context) error {
	ids, err := m.store.ListRunningIterationIDs(ctx)
	if err != nil {
		return err
	}
	for _, iterID := range ids {
		_, exists, pErr := m.store.GetRunProfile(ctx, iterID)
		if pErr != nil || !exists {
			continue
		}
		if _, err := m.Evaluate(ctx, iterID, "startup_reconcile"); err != nil {
			continue
		}
	}
	return nil
}

func (m *Manager) completeIterationLocked(
	ctx context.Context,
	it domain.Iteration,
	profile RunProfile,
	tasks []domain.Task,
	stopReason string,
	stopDetail string,
	nowMs int64,
) (EvaluateResult, error) {
	usageSum, err := m.store.SummarizeTotalUsage(ctx, it.ID)
	if err != nil {
		return EvaluateResult{}, err
	}
	accepted, err := m.store.ListLatestAcceptanceBriefsByIteration(ctx, it.ID)
	if err != nil {
		return EvaluateResult{}, err
	}
	summary := buildCompletionSummary(it.ID, profile, tasks, accepted, usageSum, m.held(ctx, it.ID), stopReason, stopDetail, 0, nowMs)
	payloadBytes, _ := json.Marshal(summary)

	savedRec, alreadyCompleted, err := m.store.SaveCompletionSummaryAndComplete(ctx, store.CompletionSummaryRecord{
		IterationID:             it.ID,
		StopReason:              summary.StopReason,
		StopDetail:              summary.StopDetail,
		SucceededCount:          summary.SucceededCount,
		FailedCount:             summary.FailedCount,
		WaitingHumanCount:       summary.WaitingHumanCount,
		SkippedOrCancelledCount: summary.SkippedOrCancelledCount,
		TotalTasks:              summary.TotalTasks,
		TotalTokens:             summary.Usage.TotalTokens,
		ManagerTokens:           summary.Usage.ManagerTokens,
		WorkerTokens:            summary.Usage.WorkerTokens,
		ReviewerTokens:          summary.Usage.ReviewerTokens,
		UnknownTurnCount:        summary.Usage.UnknownTurnCount,
		OnNewTaskAfterStop:      string(summary.OnNewTaskAfterStop),
		SummaryText:             summary.SummaryText,
		PayloadJSON:             string(payloadBytes),
		PlanFingerprint:         it.PlanFingerprint,
		CompletedAt:             nowMs,
	}, "plugin:iteration")
	if err != nil {
		return EvaluateResult{}, err
	}

	if !alreadyCompleted && m.triggers != nil {
		_ = m.triggers.CancelResume(ctx, limits.ResumeTriggerPrefix+it.ID)
	}

	finalSum := DecodeSummary(savedRec)
	return EvaluateResult{
		IterationID:      it.ID,
		IterationStatus:  domain.IterationCompleted,
		RuntimeState:     StateCompleted,
		WaitReason:       finalSum.StopReason,
		Completed:        true,
		AlreadyCompleted: alreadyCompleted,
		Summary:          finalSum,
	}, nil
}

func (m *Manager) attachWrapUpReportLocked(
	ctx context.Context,
	res *EvaluateResult,
	it domain.Iteration,
	profile RunProfile,
	tasks []domain.Task,
	stopReason string,
	stopDetail string,
	nextWakeAt int64,
	nowMs int64,
) {
	if stopReason == StopReasonOutsideTimeWindow && !begun(tasks) || stopReason == codeSharedDirBusy {
		return // its hours have not come yet, or another job is in the directory for a while: nothing has stopped
	}
	usageSum, err := m.store.SummarizeTotalUsage(ctx, it.ID)
	if err != nil {
		return
	}
	accepted, err := m.store.ListLatestAcceptanceBriefsByIteration(ctx, it.ID)
	if err != nil {
		return
	}
	summary := buildCompletionSummary(it.ID, profile, tasks, accepted, usageSum, m.held(ctx, it.ID), stopReason, stopDetail, nextWakeAt, nowMs)
	payloadBytes, _ := json.Marshal(summary)
	savedRec, alreadyRecorded, err := m.store.SaveWrapUpSummary(ctx, store.CompletionSummaryRecord{
		IterationID:             it.ID,
		StopReason:              summary.StopReason,
		StopDetail:              summary.StopDetail,
		SucceededCount:          summary.SucceededCount,
		FailedCount:             summary.FailedCount,
		WaitingHumanCount:       summary.WaitingHumanCount,
		SkippedOrCancelledCount: summary.SkippedOrCancelledCount,
		TotalTasks:              summary.TotalTasks,
		TotalTokens:             summary.Usage.TotalTokens,
		ManagerTokens:           summary.Usage.ManagerTokens,
		WorkerTokens:            summary.Usage.WorkerTokens,
		ReviewerTokens:          summary.Usage.ReviewerTokens,
		UnknownTurnCount:        summary.Usage.UnknownTurnCount,
		OnNewTaskAfterStop:      string(summary.OnNewTaskAfterStop),
		SummaryText:             summary.SummaryText,
		PayloadJSON:             string(payloadBytes),
		CompletedAt:             nowMs,
	}, summary.ReportKey)
	if err != nil {
		return
	}
	res.Report = DecodeSummary(savedRec)
	res.ReportAlreadySent = alreadyRecorded
}

// held is nil unless what was landed waits on a branch of its own.
func (m *Manager) held(ctx context.Context, iterationID string) *store.HeldWork {
	all, _ := m.store.HeldWork(ctx, iterationID)
	return all[iterationID]
}

// lateUsage is how long after a stop the turns that led to it may still end: the reviewer hands in its verdict, which is
// what stops the iteration, and only afterwards does its turn end and say what it used.
const lateUsage = 10 * time.Minute

// CountLateUsage adds to the latest stops what turns that ended after them have used.
func (m *Manager) CountLateUsage(ctx context.Context) error {
	recs, err := m.store.ListStopsSince(ctx, m.now().Add(-lateUsage).UnixMilli())
	if err != nil {
		return err
	}
	for _, rec := range recs {
		usage, err := m.store.SummarizeTotalUsage(ctx, rec.IterationID)
		if err != nil {
			return err
		}
		if usage.TotalTokens == rec.TotalTokens && usage.UnknownTurnCount == rec.UnknownTurnCount {
			continue
		}
		sum := DecodeSummary(rec)
		sum.setUsage(usage)
		sum.SummaryText = formatSummaryText(*sum)
		payload, err := json.Marshal(sum)
		if err != nil {
			return err
		}
		rec.TotalTokens, rec.ManagerTokens, rec.WorkerTokens = usage.TotalTokens, usage.ManagerTokens, usage.WorkerTokens
		rec.ReviewerTokens, rec.UnknownTurnCount = usage.ReviewerTokens, usage.UnknownTurnCount
		rec.SummaryText, rec.PayloadJSON = sum.SummaryText, string(payload)
		if err := m.store.SetStopUsage(ctx, rec); err != nil {
			return err
		}
	}
	return nil
}

func (s *CompletionSummary) setUsage(usage store.TotalUsageSummary) {
	s.Usage = CompletionUsageSummary{
		TotalTokens:      usage.TotalTokens,
		ManagerTokens:    usage.ManagerTokens,
		WorkerTokens:     usage.WorkerTokens,
		ReviewerTokens:   usage.ReviewerTokens,
		UnknownTurnCount: usage.UnknownTurnCount,
	}
	if usage.UnknownTurnCount > 0 {
		s.Usage.Warning = fmt.Sprintf("有 %d 个回合未上报用量（已记为 unknown，未按 0 折算）", usage.UnknownTurnCount)
	}
}

func begun(tasks []domain.Task) bool {
	return slices.ContainsFunc(tasks, func(t domain.Task) bool {
		return t.CurrentAttempt > 0 || t.Status != domain.TaskQueued && t.Status != domain.TaskPendingApproval
	})
}

type taskClassification struct {
	inFlight                  int
	ready                     int
	queuedBlockedByDep        int
	blockedDepTaskIDs         []string
	waitingHuman              int
	waitingHumanTaskLabels    []string
	waitingRecovery           int
	waitingRecoveryTaskLabels []string
	nextRecoveryAt            int64
}

func (m *Manager) loadPendingRecoveries(ctx context.Context, iterID string) map[string]store.TaskRecoveryRecord {
	states := append([]store.RecoveryState{store.RecoveryStateReconciling, store.RecoveryStateWaitingHumanReconcile}, store.RecoveryWaitingStates...)
	var out map[string]store.TaskRecoveryRecord
	for _, st := range states {
		recs, err := m.store.ListTaskRecoveriesByState(ctx, iterID, st)
		if err != nil {
			continue
		}
		for _, rec := range recs {
			if out == nil {
				out = make(map[string]store.TaskRecoveryRecord)
			}
			out[rec.TaskID] = rec
		}
	}
	return out
}

// unsettled returns the tasks the plugin itself still has something to do for: a landing that is under way, a failure
// nobody has decided about. They are at work, whatever their status reads.
func (m *Manager) unsettled(ctx context.Context, tasks []domain.Task) (map[string]bool, error) {
	if m.settled == nil {
		return nil, nil
	}
	out := map[string]bool{}
	for _, t := range tasks {
		switch t.Status {
		case domain.TaskPendingAccept, domain.TaskFailed, domain.TaskReopened, domain.TaskBlocked:
			ok, err := m.settled(ctx, t.IterationID, t.ID)
			if err != nil {
				return nil, err
			}
			if !ok {
				out[t.ID] = true
			}
		}
	}
	return out, nil
}

func classifyTasks(tasks []domain.Task, edges []domain.TaskEdge, pendingRecoveries map[string]store.TaskRecoveryRecord, unsettled map[string]bool) taskClassification {
	graph := dag.ComputeReady(tasks, edges).Info

	var c taskClassification
	for _, t := range tasks {
		// Accepted, and to be looked at again because something before it was done over: not done yet.
		if unsettled[t.ID] || t.NeedsRecheck && t.Status == domain.TaskAccepted {
			c.inFlight++
			continue
		}
		if rec, ok := pendingRecoveries[t.ID]; ok &&
			t.Status != domain.TaskAccepted &&
			t.Status != domain.TaskCancelled &&
			t.Status != domain.TaskSkipped {
			if rec.State == store.RecoveryStateWaitingHumanReconcile {
				c.waitingHuman++
				c.waitingHumanTaskLabels = append(c.waitingHumanTaskLabels, fmt.Sprintf("%s(%s)", t.ID, rec.State))
				continue
			}
			if t.Status == domain.TaskRunning || t.Status == domain.TaskVerifying {
				c.inFlight++
				continue
			}
			c.waitingRecovery++
			c.waitingRecoveryTaskLabels = append(c.waitingRecoveryTaskLabels, fmt.Sprintf("%s(%s)", t.ID, rec.State))
			if rec.NextRetryAt > 0 && (c.nextRecoveryAt == 0 || rec.NextRetryAt < c.nextRecoveryAt) {
				c.nextRecoveryAt = rec.NextRetryAt
			}
			continue
		}
		switch t.Status {
		case domain.TaskRunning, domain.TaskVerifying:
			c.inFlight++
		case domain.TaskQueued, domain.TaskReopened:
			if len(graph[t.ID].Unsatisfied) == 0 {
				c.ready++
			} else {
				c.queuedBlockedByDep++
				c.blockedDepTaskIDs = append(c.blockedDepTaskIDs, t.ID)
			}
		case domain.TaskPendingApproval, domain.TaskPendingAccept, domain.TaskBlocked:
			c.waitingHuman++
			c.waitingHumanTaskLabels = append(c.waitingHumanTaskLabels, fmt.Sprintf("%s(%s)", t.ID, t.Status))
		}
	}
	sort.Strings(c.blockedDepTaskIDs)
	sort.Strings(c.waitingHumanTaskLabels)
	sort.Strings(c.waitingRecoveryTaskLabels)
	return c
}

func isTerminalLimitBlock(code string) bool {
	return code == limits.CodeDeadlineReached || code == limits.CodeTaskLimitReached
}

func isExploreExhausted(profile RunProfile, hasMgrSess bool, sess store.ManagerSession) bool {
	if !hasMgrSess {
		return false
	}
	maxEmpty := profile.Stop.ExploreMaxEmptyPasses
	if maxEmpty <= 0 {
		maxEmpty = 1
	}
	return sess.ExploreConsecutiveEmpty >= maxEmpty
}

func preserveSleepingSince(rec store.RunProfileRecord, nowMs int64) int64 {
	if rec.RuntimeState == string(StateSleeping) && rec.SleepingSince > 0 {
		return rec.SleepingSince
	}
	return nowMs
}

func deriveRuntimeState(status domain.IterationStatus, rec store.RunProfileRecord, exists bool) RuntimeState {
	switch status {
	case domain.IterationDraft:
		return StateIdle
	case domain.IterationTerminated:
		return StateTerminated
	case domain.IterationCompleted:
		return StateCompleted
	case domain.IterationPausedScheduling, domain.IterationPausedImmediate:
		return StatePausedHuman
	default:
		if exists && strings.TrimSpace(rec.RuntimeState) != "" {
			return RuntimeState(rec.RuntimeState)
		}
		return StateActive
	}
}

func buildCompletionSummary(
	iterID string,
	profile RunProfile,
	tasks []domain.Task,
	accepted map[string]store.BoardTaskAcceptanceBrief,
	usage store.TotalUsageSummary,
	held *store.HeldWork,
	stopReason string,
	stopDetail string,
	nextWakeAt int64,
	completedAt int64,
) CompletionSummary {
	sum := CompletionSummary{
		IterationID:        iterID,
		Active:             true,
		StopReason:         stopReason,
		StopDetail:         stopDetail,
		CompletedAt:        completedAt,
		TotalTasks:         len(tasks),
		NextWakeAt:         nextWakeAt,
		OnNewTaskAfterStop: profile.Stop.OnNewTaskAfterStop,
	}
	sum.setUsage(usage)

	for _, t := range tasks {
		switch t.Status {
		case domain.TaskAccepted:
			sum.SucceededCount++
			sum.SucceededTaskIDs = append(sum.SucceededTaskIDs, t.ID)
			if accepted[t.ID].AcceptedAnyway {
				sum.AcceptedAnyway = append(sum.AcceptedAnyway, cmp.Or(strings.TrimSpace(t.Title), t.ID))
			}
		case domain.TaskFailed:
			sum.FailedCount++
			sum.BlockedCount++
			sum.FailedTasks = append(sum.FailedTasks, TaskOutcomeItem{
				TaskID:    t.ID,
				Title:     t.Title,
				Status:    t.Status,
				Reason:    t.WaitReason,
				AttemptNo: t.CurrentAttempt,
			})
		case domain.TaskBlocked, domain.TaskPendingApproval, domain.TaskPendingAccept:
			sum.WaitingHumanCount++
			if t.Status == domain.TaskPendingAccept {
				sum.PendingAcceptCount++
			}
			if t.Status == domain.TaskBlocked {
				sum.BlockedCount++
			}
			sum.WaitingHumanTasks = append(sum.WaitingHumanTasks, TaskOutcomeItem{
				TaskID:    t.ID,
				Title:     t.Title,
				Status:    t.Status,
				Reason:    t.WaitReason,
				AttemptNo: t.CurrentAttempt,
			})
		case domain.TaskSkipped, domain.TaskCancelled:
			sum.SkippedOrCancelledCount++
		}
	}

	sum.setHeld(held)

	sum.NextStep = formatNextStep(sum, profile)
	sum.ReportKey = buildReportKey(iterID, sum)
	sum.SummaryText = formatSummaryText(sum)
	return sum
}

// buildReportKey is what makes a stop another one than the last that was recorded.
func buildReportKey(iterID string, sum CompletionSummary) string {
	var parts []string
	parts = append(parts, iterID, sum.StopReason)
	// Another evening is another stop. When an agent is tried next moves with every try, and says nothing new.
	if sum.StopReason == StopReasonOutsideTimeWindow || sum.StopReason == StopReasonDailyTokenLimit {
		parts = append(parts, fmt.Sprintf("wake=%d", sum.NextWakeAt))
	}
	parts = append(parts, fmt.Sprintf("ok=%d:pa=%d:blk=%d:wait=%d", sum.SucceededCount, sum.PendingAcceptCount, sum.BlockedCount, sum.WaitingHumanCount))
	var waitIDs []string
	for _, item := range sum.WaitingHumanTasks {
		waitIDs = append(waitIDs, fmt.Sprintf("%s#%d:%s", item.TaskID, item.AttemptNo, item.Status))
	}
	for _, item := range sum.FailedTasks {
		waitIDs = append(waitIDs, fmt.Sprintf("%s#%d:%s", item.TaskID, item.AttemptNo, item.Status))
	}
	sort.Strings(waitIDs)
	if len(waitIDs) > 0 {
		parts = append(parts, strings.Join(waitIDs, ","))
	}
	if sum.FallbackBranch != "" {
		parts = append(parts, "held")
	}
	return strings.Join(parts, "|")
}

func isEnLocale(locale string) bool {
	low := strings.ToLower(strings.TrimSpace(locale))
	return low != "" && low != "zh" && !strings.HasPrefix(low, "zh-") && !strings.HasPrefix(low, "zh_")
}

func formatNextStep(sum CompletionSummary, profile RunProfile) string {
	return FormatNextStepLocale(sum, profile, "zh-CN")
}

// FormatNextStepLocale formats the human-readable next-step line in "zh-CN" or "en".
func FormatNextStepLocale(sum CompletionSummary, profile RunProfile, locale string) string {
	en := isEnLocale(locale)
	if sum.NextWakeAt > 0 {
		loc := time.UTC
		if tz := strings.TrimSpace(profile.Limits.Timezone); tz != "" {
			if loaded, err := time.LoadLocation(tz); err == nil {
				loc = loaded
			}
		}
		at := time.UnixMilli(sum.NextWakeAt).In(loc).Format("2006-01-02 15:04")
		switch sum.StopReason {
		case StopReasonOutsideTimeWindow:
			if en {
				return fmt.Sprintf("Resumes automatically when the next window opens at %s", at)
			}
			return fmt.Sprintf("预计 %s 时段开启后自动继续", at)
		case StopReasonDailyTokenLimit:
			if en {
				return fmt.Sprintf("Resumes automatically after daily budget resets at %s", at)
			}
			return fmt.Sprintf("预计 %s 次日额度重置后继续", at)
		default:
			if en {
				return fmt.Sprintf("Resumes automatically at %s", at)
			}
			return fmt.Sprintf("预计 %s 自动继续", at)
		}
	}
	switch {
	case sum.StopReason == StopReasonGrantRevoked, sum.StopReason == StopReasonGrantMissing:
		if en {
			return "Goes on by itself once you authorize it again"
		}
		return "你重新授权后自动继续"
	case sum.StopReason == StopReasonNoApprovedPlan:
		if en {
			return "Goes on by itself once you approve the plan"
		}
		return "你批准计划后自动继续"
	case sum.StopReason == StopReasonWaitingHuman, sum.StopReason == StopReasonWaitingDependency:
		if en {
			return "Continues once you handle the pending items"
		}
		return "等你处理待定项后继续"
	case isNaturalStop(sum.StopReason):
		if en {
			return map[NewTaskAfterStopPolicy]string{
				AfterStopReject:       "Finished naturally (new tasks rejected after stop)",
				AfterStopReopen:       "Finished naturally (reopens automatically on new tasks)",
				AfterStopQueuePending: "Finished naturally (new tasks queued for review)",
			}[sum.OnNewTaskAfterStop]
		}
		return map[NewTaskAfterStopPolicy]string{
			AfterStopReject:       "已自然收尾（停后拒绝新任务）",
			AfterStopReopen:       "已自然收尾（来新任务自动重开）",
			AfterStopQueuePending: "已自然收尾（来新任务暂存待审）",
		}[sum.OnNewTaskAfterStop]
	default:
		return ""
	}
}

// StoppedForPerson says whether the iteration goes on only after the person has done something.
func StoppedForPerson(code string) bool {
	switch code {
	case StopReasonWaitingHuman, StopReasonGrantRevoked, StopReasonGrantMissing, StopReasonNoApprovedPlan:
		return true
	}
	return false
}

// StopReasonLabel is how a stop or limit code reads to the person.
func StopReasonLabel(code string) string {
	return StopReasonLabelLocale(code, "zh-CN")
}

// StopReasonLabelLocale returns the human-readable stop or limit reason in "zh-CN" or "en".
func StopReasonLabelLocale(code, locale string) string {
	if isEnLocale(locale) {
		switch code {
		case StopReasonQueueDrained:
			return "All checklist tasks finished"
		case StopReasonGoalAchieved:
			return "Goal verified as achieved"
		case StopReasonExploreExhausted:
			return "Autonomous exploration found no more work"
		case StopReasonDeadlineReached:
			return "Deadline reached"
		case StopReasonTaskLimitReached:
			return "Task limit reached"
		case StopReasonOutsideTimeWindow:
			return "Run time window ended"
		case StopReasonDailyTokenLimit:
			return "Daily token limit reached"
		case StopReasonWaitingHuman:
			return "No runnable tasks; waiting for your decision"
		case StopReasonWaitingDependency:
			return "Remaining tasks are blocked by upstream dependencies"
		case limits.CodeQuotaExhausted, limits.CodeQuotaBelowThreshold, limits.CodeAgentCooldown:
			return "Agent quota exhausted; waiting for recovery"
		case limits.CodeHostOffline, limits.CodeAgentUnavailable:
			return "Agent unavailable; waiting for recovery"
		case StopReasonGrantRevoked:
			return "The startup authorization was taken back"
		case StopReasonGrantMissing:
			return "Not authorized to start yet"
		case StopReasonNoWorker:
			return "No worker agent is available"
		case StopReasonNoApprovedPlan:
			return "The plan has not been approved yet"
		default:
			return "No runnable tasks right now"
		}
	}
	switch code {
	case StopReasonQueueDrained:
		return "清单任务全部完成"
	case StopReasonGoalAchieved:
		return "目标已核验达标"
	case StopReasonExploreExhausted:
		return "自主探索已无新任务"
	case StopReasonDeadlineReached:
		return "已到截止时间"
	case StopReasonTaskLimitReached:
		return "已达任务数上限"
	case StopReasonOutsideTimeWindow:
		return "运行时间窗口已结束"
	case StopReasonDailyTokenLimit:
		return "已达今日 token 上限"
	case StopReasonWaitingHuman:
		return "当前无可执行任务，等待你决定"
	case StopReasonWaitingDependency:
		return "剩余任务受上游阻塞，暂无可执行任务"
	case limits.CodeQuotaExhausted, limits.CodeQuotaBelowThreshold, limits.CodeAgentCooldown:
		return "智能体额度用完，等待恢复"
	case limits.CodeHostOffline, limits.CodeAgentUnavailable:
		return "智能体暂不可用，等待恢复"
	case StopReasonGrantRevoked:
		return "启动授权已收回"
	case StopReasonGrantMissing:
		return "还没有启动授权"
	case StopReasonNoWorker:
		return "没有可用的执行者"
	case StopReasonNoApprovedPlan:
		return "计划还没批准"
	default:
		return "暂无可执行任务"
	}
}

// isNaturalStop tells a finished iteration from one that only reports where it stands.
func isNaturalStop(code string) bool {
	switch code {
	case StopReasonQueueDrained, StopReasonGoalAchieved, StopReasonExploreExhausted, StopReasonDeadlineReached, StopReasonTaskLimitReached:
		return true
	default:
		return false
	}
}

func formatSummaryText(sum CompletionSummary) string {
	return FormatSummaryTextLocale(sum, "zh-CN")
}

// FormatSummaryTextLocale formats the completion or phase-report summary body in "zh-CN" or "en".
func FormatSummaryTextLocale(sum CompletionSummary, locale string) string {
	if isEnLocale(locale) {
		reasonLabel := StopReasonLabelLocale(sum.StopReason, locale)
		prefix := "Phase update"
		if isNaturalStop(sum.StopReason) {
			prefix = "Finished"
		}
		parts := []string{
			fmt.Sprintf("%s (%s): %d accepted, %d awaiting acceptance, %d blocked, %d waiting for you",
				prefix, reasonLabel, sum.SucceededCount, sum.PendingAcceptCount, sum.BlockedCount, sum.WaitingHumanCount),
		}
		if len(sum.AcceptedAnyway) > 0 {
			parts = append(parts, "Not passed by verification, accepted by you: "+strings.Join(sum.AcceptedAnyway, ", "))
		}
		var needsHuman []string
		for _, item := range sum.WaitingHumanTasks {
			if len(needsHuman) >= 3 {
				break
			}
			label := strings.TrimSpace(item.Title)
			if label == "" {
				label = item.TaskID
			}
			needsHuman = append(needsHuman, label)
		}
		if len(needsHuman) > 0 {
			parts = append(parts, "Needs your decision: "+strings.Join(needsHuman, ", "))
		}
		if strings.TrimSpace(sum.NextStep) != "" {
			parts = append(parts, "Next step: "+sum.NextStep)
		}
		parts = append(parts,
			fmt.Sprintf("Total usage: %d tokens (manager %d / worker %d / reviewer %d)",
				sum.Usage.TotalTokens, sum.Usage.ManagerTokens, sum.Usage.WorkerTokens, sum.Usage.ReviewerTokens),
		)
		if sum.Usage.UnknownTurnCount > 0 {
			parts = append(parts, fmt.Sprintf("%d turn(s) had unknown usage", sum.Usage.UnknownTurnCount))
		}
		return HeldSentence(sum, true) + strings.Join(parts, "; ") + "."
	}
	reasonLabel := StopReasonLabel(sum.StopReason)
	prefix := "阶段小结"
	if isNaturalStop(sum.StopReason) {
		prefix = "已自然收尾"
	}

	parts := []string{
		fmt.Sprintf("%s（%s）：已收 %d 件，待收 %d 件，受阻 %d 件，待你定 %d 件",
			prefix, reasonLabel, sum.SucceededCount, sum.PendingAcceptCount, sum.BlockedCount, sum.WaitingHumanCount),
	}
	if len(sum.AcceptedAnyway) > 0 {
		parts = append(parts, "未通过验收，人工收下："+strings.Join(sum.AcceptedAnyway, "、"))
	}
	var needsHuman []string
	for _, item := range sum.WaitingHumanTasks {
		if len(needsHuman) >= 3 {
			break
		}
		label := strings.TrimSpace(item.Title)
		if label == "" {
			label = item.TaskID
		}
		needsHuman = append(needsHuman, label)
	}
	if len(needsHuman) > 0 {
		parts = append(parts, "要你定："+strings.Join(needsHuman, "、"))
	}
	if strings.TrimSpace(sum.NextStep) != "" {
		parts = append(parts, "下一步："+sum.NextStep)
	}
	parts = append(parts,
		fmt.Sprintf("累计消耗 %d tokens（主智能体 %d / 执行 %d / 验收 %d）",
			sum.Usage.TotalTokens, sum.Usage.ManagerTokens, sum.Usage.WorkerTokens, sum.Usage.ReviewerTokens),
	)
	if sum.Usage.UnknownTurnCount > 0 {
		parts = append(parts, fmt.Sprintf("另有 %d 轮用量未知", sum.Usage.UnknownTurnCount))
	}
	return HeldSentence(sum, false) + strings.Join(parts, "；") + "。"
}

// DecodeSummary is the summary as it was recorded.
func DecodeSummary(rec store.CompletionSummaryRecord) *CompletionSummary {
	var sum CompletionSummary
	if strings.TrimSpace(rec.PayloadJSON) != "" && strings.TrimSpace(rec.PayloadJSON) != "{}" {
		_ = json.Unmarshal([]byte(rec.PayloadJSON), &sum)
	}
	sum.ID = rec.ID
	sum.IterationID = rec.IterationID
	sum.Active = rec.Active
	sum.StopReason = rec.StopReason
	sum.StopDetail = rec.StopDetail
	sum.CompletedAt = rec.CompletedAt
	sum.SucceededCount = rec.SucceededCount
	sum.FailedCount = rec.FailedCount
	sum.WaitingHumanCount = rec.WaitingHumanCount
	sum.SkippedOrCancelledCount = rec.SkippedOrCancelledCount
	sum.TotalTasks = rec.TotalTasks
	sum.OnNewTaskAfterStop = NewTaskAfterStopPolicy(rec.OnNewTaskAfterStop)
	sum.SummaryText = rec.SummaryText
	sum.Usage.TotalTokens = rec.TotalTokens
	sum.Usage.ManagerTokens = rec.ManagerTokens
	sum.Usage.WorkerTokens = rec.WorkerTokens
	sum.Usage.ReviewerTokens = rec.ReviewerTokens
	sum.Usage.UnknownTurnCount = rec.UnknownTurnCount
	return &sum
}
