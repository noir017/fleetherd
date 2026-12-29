package retrospective

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"
	"github.com/noir017/fleetherd/sdk/go/memory"

	"github.com/noir017/fleetherd/plugins/iteration/internal/dag"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/itermemory"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planreview"
	"github.com/noir017/fleetherd/plugins/iteration/internal/roles"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

type Manager struct {
	st         *store.Store
	planReview *planreview.Manager
	memory     *itermemory.Manager
	topics     TopicsClient
	triggers   TriggerScheduler
	scheduler  SchedulerWaker
	avail      AvailabilityProvider

	mu    sync.Mutex
	locks map[string]*sync.Mutex
}

func NewManager(deps Dependencies) *Manager {
	pr := deps.PlanReview
	if pr == nil && deps.Store != nil {
		pr = planreview.NewManager(deps.Store)
	}
	return &Manager{
		st:         deps.Store,
		planReview: pr,
		memory:     deps.Memory,
		topics:     deps.Topics,
		triggers:   deps.Triggers,
		scheduler:  deps.Scheduler,
		avail:      deps.Availability,
		locks:      make(map[string]*sync.Mutex),
	}
}

func (m *Manager) lockIteration(iterationID string) func() {
	m.mu.Lock()
	lk, ok := m.locks[iterationID]
	if !ok {
		lk = &sync.Mutex{}
		m.locks[iterationID] = lk
	}
	m.mu.Unlock()
	lk.Lock()
	return lk.Unlock
}

func (m *Manager) dayKey(tzName string) string {
	loc := time.UTC
	if strings.TrimSpace(tzName) != "" {
		if l, err := time.LoadLocation(strings.TrimSpace(tzName)); err == nil {
			loc = l
		}
	}
	return time.UnixMilli(m.st.NowMs()).In(loc).Format("2006-01-02")
}

func (m *Manager) SaveConfig(ctx context.Context, in ConfigInput) (store.RetrospectiveConfig, error) {
	if strings.TrimSpace(in.IterationID) == "" {
		return store.RetrospectiveConfig{}, fmt.Errorf("%w: iterationId is required", ErrInvalidInput)
	}
	unlock := m.lockIteration(in.IterationID)
	defer unlock()

	cfg, _, err := m.st.GetRetrospectiveConfig(ctx, in.IterationID)
	if err != nil {
		return store.RetrospectiveConfig{}, err
	}
	if in.Enabled != nil {
		cfg.Enabled = *in.Enabled
	}
	if in.CompletedThreshold != nil {
		cfg.CompletedThreshold = *in.CompletedThreshold
	}
	if in.IntervalMs != nil {
		cfg.IntervalMs = *in.IntervalMs
	}
	if in.AnomalyThreshold != nil {
		cfg.AnomalyThreshold = *in.AnomalyThreshold
	}
	if in.AnomalyWindowMs != nil {
		cfg.AnomalyWindowMs = *in.AnomalyWindowMs
	}
	if in.LeaseTTLMs != nil {
		cfg.LeaseTTLMs = *in.LeaseTTLMs
	}
	if strings.TrimSpace(in.Timezone) != "" {
		cfg.Timezone = strings.TrimSpace(in.Timezone)
	}
	if strings.TrimSpace(in.Purpose) != "" {
		cfg.Purpose = strings.TrimSpace(in.Purpose)
	}

	saved, err := m.st.UpsertRetrospectiveConfig(ctx, cfg)
	if err != nil {
		return store.RetrospectiveConfig{}, err
	}
	m.syncIntervalTriggerBestEffort(ctx, saved.IterationID, saved)
	return saved, nil
}

func (m *Manager) GetConfig(ctx context.Context, iterationID string) (store.RetrospectiveConfig, bool, error) {
	return m.st.GetRetrospectiveConfig(ctx, iterationID)
}

func (m *Manager) Evaluate(ctx context.Context, req TriggerRequest) (TriggerResult, error) {
	if req.TriggerKind == "" {
		req.TriggerKind = "auto"
	}
	return m.Trigger(ctx, req)
}

func (m *Manager) Trigger(ctx context.Context, req TriggerRequest) (TriggerResult, error) {
	if strings.TrimSpace(req.IterationID) == "" {
		return TriggerResult{}, fmt.Errorf("%w: iterationId is required", ErrInvalidInput)
	}
	unlock := m.lockIteration(req.IterationID)
	defer unlock()
	return m.evaluateOrTriggerLocked(ctx, req)
}

func (m *Manager) evaluateOrTriggerLocked(ctx context.Context, req TriggerRequest) (TriggerResult, error) {
	res := TriggerResult{IterationID: req.IterationID}
	triggerKey := strings.TrimSpace(req.TriggerKey)
	triggerKind := strings.TrimSpace(req.TriggerKind)
	if triggerKind == "" {
		triggerKind = "auto"
	}

	// Idempotent deduplication by triggerKey (prevents duplicate calls on replayed events/restarts).
	if triggerKey != "" {
		if prev, found, err := m.st.GetRetrospectiveTrigger(ctx, req.IterationID, triggerKey); err != nil {
			return res, err
		} else if found {
			res.Action = "replayed"
			res.Replayed = true
			res.Skipped = prev.Outcome == "skipped"
			res.SkipReason = prev.SkipReason
			res.Coalesced = prev.Outcome == "coalesced"
			res.RunNo = prev.RunNo
			return res, nil
		}
	}

	it, err := m.st.GetIteration(ctx, req.IterationID)
	if err != nil {
		return res, err
	}
	if it.Status == domain.IterationDraft || it.Status == domain.IterationCompleted ||
		it.Status == domain.IterationTerminated || it.Status == domain.IterationPausedImmediate {
		return m.recordSkipped(ctx, req.IterationID, triggerKey, triggerKind, "iteration_"+string(it.Status), res)
	}

	cfg, _, err := m.st.GetRetrospectiveConfig(ctx, req.IterationID)
	if err != nil {
		return res, err
	}
	state, _, err := m.st.GetRetrospectiveState(ctx, req.IterationID)
	if err != nil {
		return res, err
	}

	// No manager configured => no retrospective (keep programmatic stats only, 0 calls).
	managers, err := m.listManagerCandidates(ctx, req.IterationID)
	if err != nil {
		return res, err
	}
	if len(managers) == 0 {
		stats, _ := m.st.QueryRetrospectiveActivityStats(ctx, req.IterationID, m.anomalySince(state, cfg))
		res.ProgrammaticNote = fmt.Sprintf("no manager configured; programmatic snapshot: accepted=%d, attempts=%d, reworks=%d, anomalies=%d",
			stats.AcceptedCount, stats.AttemptCount, stats.ReworkCount, stats.AnomalyCount)
		return m.recordSkipped(ctx, req.IterationID, triggerKey, triggerKind, "no_manager_configured", res)
	}

	isHuman := triggerKind == ReasonHuman
	if !isHuman && !cfg.Enabled {
		return m.recordSkipped(ctx, req.IterationID, triggerKey, triggerKind, "retrospective_disabled", res)
	}

	now := m.st.NowMs()
	anomalySince := m.anomalySince(state, cfg)
	stats, err := m.st.QueryRetrospectiveActivityStats(ctx, req.IterationID, anomalySince)
	if err != nil {
		return res, err
	}

	// Evaluate ALL trigger conditions together so simultaneous triggers coalesce into ONE run.
	reasons := m.collectSatisfiedReasons(it, cfg, state, stats, now, isHuman)
	if len(reasons) == 0 {
		return m.recordSkipped(ctx, req.IterationID, triggerKey, triggerKind, "no_trigger_satisfied", res)
	}
	res.TriggerReasons = reasons

	// If a retrospective run is already active (opening/running), coalesce into it (0 new calls).
	if active, hasActive, err := m.st.GetActiveRetrospectiveRun(ctx, req.IterationID); err != nil {
		return res, err
	} else if hasActive {
		leaseStatus, _ := m.st.GetPlannerLease(ctx, req.IterationID)
		if leaseStatus.Active || active.State == store.RetroRunOpening {
			merged, mErr := m.st.MergeRetrospectiveTriggerReasons(ctx, req.IterationID, active.RunNo, reasons)
			if mErr == nil {
				var mergedReasons []string
				_ = json.Unmarshal([]byte(merged.TriggerReasonsJSON), &mergedReasons)
				res.TriggerReasons = mergedReasons
			}
			_, _, _ = m.st.RecordRetrospectiveTrigger(ctx, store.RetrospectiveTriggerRecord{
				IterationID: req.IterationID,
				TriggerKey:  triggerKey,
				TriggerKind: triggerKind,
				Outcome:     "coalesced",
				RunNo:       active.RunNo,
			})
			res.Action = "coalesced"
			res.Coalesced = true
			res.RunNo = active.RunNo
			res.TopicID = active.TopicID
			res.AgentID = active.AgentID
			return res, nil
		}
		// Previous active run's lease expired (e.g., crash); close it as failed before starting a new one.
		_, _ = m.st.FailRetrospectiveRun(ctx, req.IterationID, active.RunNo, "stale_lease_expired")
	}

	// Skip if nothing new happened since the last retrospective (0 cost, 0 manager calls).
	hasNew := hasNewActivity(state, stats)
	if !hasNew && !req.Force {
		// Advance next interval trigger so the timer doesn't spin on idle iterations.
		if cfg.Enabled && cfg.IntervalMs > 0 {
			m.scheduleNextInterval(ctx, req.IterationID, state, now+cfg.IntervalMs)
		}
		return m.recordSkipped(ctx, req.IterationID, triggerKey, triggerKind, "nothing_new", res)
	}

	if !isHuman {
		if at, err := m.afterFailures(ctx, req.IterationID); err != nil {
			return res, err
		} else if now < at {
			return m.recordSkipped(ctx, req.IterationID, triggerKey, triggerKind, "failed_recently", res)
		}
	}

	// Enforce separate manager daily token cap (never blocks workers).
	dayKey := m.dayKey(cfg.Timezone)
	usedTokens, err := m.st.SumDailyUsage(ctx, req.IterationID, domain.UsageScopeManager, dayKey)
	if err != nil {
		return res, err
	}
	res.DailyUsageTokens = usedTokens
	res.DailyLimitTokens = it.ManagerDailyTokenLimit
	if it.ManagerDailyTokenLimit > 0 && usedTokens >= it.ManagerDailyTokenLimit {
		return m.recordSkipped(ctx, req.IterationID, triggerKey, triggerKind, "manager_daily_token_limit_reached", res)
	}

	if m.topics == nil {
		return res, ErrTopicsUnavailable
	}

	// Select an approved, available manager candidate.
	dispatchCfg, _, err := m.st.GetDispatchConfig(ctx, req.IterationID)
	if err != nil {
		return res, err
	}
	approved := resolveApprovedAgents(dispatchCfg)
	avail := m.loadAvailability(ctx, req.IterationID)
	sel, selErr := roles.SelectCandidate(managers, avail, approved)
	if selErr != nil {
		return m.recordSkipped(ctx, req.IterationID, triggerKey, triggerKind, "manager_unavailable", res)
	}

	// Acquire C3c single-active-planner lease (shared with planner and rework interventions).
	nextRunNo := state.LastRetroRunNo + 1
	if existingRuns, lErr := m.st.ListRetrospectiveRuns(ctx, req.IterationID, 1); lErr == nil && len(existingRuns) > 0 {
		if existingRuns[0].RunNo >= nextRunNo {
			nextRunNo = existingRuns[0].RunNo + 1
		}
	}
	plannerSessionID := fmt.Sprintf("retro:%s:r%d", req.IterationID, nextRunNo)
	leaseTTL := time.Duration(cfg.LeaseTTLMs) * time.Millisecond
	if leaseTTL <= 0 {
		leaseTTL = time.Duration(store.DefaultRetroLeaseTTLMs) * time.Millisecond
	}
	lease, leaseErr := m.st.AcquirePlannerLease(ctx, req.IterationID, plannerSessionID, leaseTTL)
	if leaseErr != nil {
		if errors.Is(leaseErr, store.ErrPlannerLeaseHeld) {
			status, _ := m.st.GetPlannerLease(ctx, req.IterationID)
			res.LeaseHeldBy = status.SessionID
			return m.recordSkipped(ctx, req.IterationID, triggerKey, triggerKind, "planner_lease_held", res)
		}
		return res, fmt.Errorf("acquire planner lease: %w", leaseErr)
	}

	reasonsJSON, _ := json.Marshal(reasons)
	digestPrefix := stats.StateDigest
	if len(digestPrefix) > 12 {
		digestPrefix = digestPrefix[:12]
	}
	opID := fmt.Sprintf("retro-op:%s:r%d:%s", req.IterationID, nextRunNo, digestPrefix)
	topicKey := fmt.Sprintf("iter:%s:retro:%d", req.IterationID, nextRunNo)

	run, replayedRun, err := m.st.CreateRetrospectiveRun(ctx, store.RetrospectiveRun{
		IterationID:        req.IterationID,
		RunNo:              nextRunNo,
		OperationID:        opID,
		State:              store.RetroRunOpening,
		TriggerReasonsJSON: string(reasonsJSON),
		StateDigest:        stats.StateDigest,
		CompletedCountSnap: stats.AcceptedCount,
		AnomalyCountSnap:   stats.AnomalyCount,
		PlannerSessionID:   plannerSessionID,
		PlannerLeaseToken:  lease.Token,
		TopicKey:           topicKey,
		AgentID:            sel.Candidate.AgentID,
		Model:              sel.Candidate.Model,
		Thinking:           sel.Candidate.Thinking,
		StartedAt:          now,
	})
	if err != nil {
		_, _ = m.st.ReleasePlannerLease(ctx, req.IterationID, plannerSessionID, lease.Token)
		return res, err
	}
	if replayedRun {
		_, _ = m.st.ReleasePlannerLease(ctx, req.IterationID, plannerSessionID, lease.Token)
		res.Action = "replayed"
		res.Replayed = true
		res.RunNo = run.RunNo
		res.TopicID = run.TopicID
		res.AgentID = run.AgentID
		return res, nil
	}

	// Build retrospective brief with tasks, edges, rework history, and C9b memory.
	tasks, _ := m.st.ListTasks(ctx, req.IterationID)
	edges, _ := m.st.ListEdges(ctx, req.IterationID)
	reworks, _ := m.st.ListAllReworkTriggersForIteration(ctx, req.IterationID, MaxBriefReworkTriggers)
	memCtx := ""
	if m.memory != nil {
		if selMem, mErr := m.memory.SelectForManager(ctx, itermemory.ManagerContextRequest{
			IterationID: req.IterationID,
			MaxBytes:    DefaultManagerContextBytes,
			MaxItems:    DefaultManagerContextItems,
		}); mErr == nil && selMem != nil {
			memCtx = selMem.Formatted
		}
	}
	brief := buildRetrospectiveBrief(briefInput{
		Iteration:      it,
		RunNo:          run.RunNo,
		TriggerReasons: reasons,
		Stats:          stats,
		Tasks:          tasks,
		Edges:          edges,
		ReworkTriggers: reworks,
		MemoryContext:  memCtx,
		ExtraNotes:     req.ExtraNotes,
	})

	purpose := strings.TrimSpace(cfg.Purpose)
	if purpose == "" {
		if mgrCfg, found, _ := m.st.GetManagerConfig(ctx, req.IterationID); found && strings.TrimSpace(mgrCfg.Purpose) != "" {
			purpose = mgrCfg.Purpose
		} else {
			purpose = store.DefaultRetroPurpose
		}
	}
	grant := m.st.ResolveIterationGrant(ctx, req.IterationID, dispatchCfg.GrantID, dispatchCfg.ScopeID, purpose)
	parentTopicID := dispatchCfg.ParentTopicID
	if strings.TrimSpace(parentTopicID) == "" {
		parentTopicID = grant.ParentTopicID
	}
	opened, openErr := m.topics.OpenWorkSession(ctx, gatewayplugin.OpenWorkSessionParams{
		OperationID:   opID,
		Key:           topicKey,
		AgentID:       sel.Candidate.AgentID,
		ParentTopicID: parentTopicID,
		Platform:      dispatchCfg.Platform,
		Channel:       dispatchCfg.Channel,
		Title:         fmt.Sprintf("Retrospective #%d", run.RunNo),
		Cwd:           dispatchCfg.Cwd,
		Model:         sel.Candidate.Model,
		Effort:        sel.Candidate.Thinking,
		Prompt:        brief,
		GrantID:       grant.GrantID,
		ScopeID:       grant.ScopeID,
		Purpose:       grant.Purpose,
		Host:          dispatchCfg.Host,
		Tools:         []string{ToolSubmitRetrospective},
	})
	if openErr != nil {
		_, _ = m.st.ReleasePlannerLease(ctx, req.IterationID, plannerSessionID, lease.Token)
		_, _ = m.st.FailRetrospectiveRun(ctx, req.IterationID, run.RunNo, openErr.Error())
		return res, fmt.Errorf("open retrospective session: %w", openErr)
	}

	openedTurnID := ""
	if len(opened.Turn) > 0 {
		var turnInfo struct {
			TurnID string `json:"turnId"`
		}
		if json.Unmarshal(opened.Turn, &turnInfo) == nil {
			openedTurnID = turnInfo.TurnID
		}
	}
	_, err = m.st.BindRetrospectiveTopic(ctx, req.IterationID, run.RunNo, opened.Topic.TopicID, openedTurnID)
	if err != nil {
		return res, err
	}
	_, _, _ = m.st.RecordRetrospectiveTrigger(ctx, store.RetrospectiveTriggerRecord{
		IterationID: req.IterationID,
		TriggerKey:  triggerKey,
		TriggerKind: triggerKind,
		Outcome:     "started",
		RunNo:       run.RunNo,
	})

	res.Action = "started"
	res.RunNo = run.RunNo
	res.TopicID = opened.Topic.TopicID
	res.AgentID = sel.Candidate.AgentID
	return res, nil
}

func (m *Manager) HandleSubmitRetrospective(
	ctx context.Context,
	rawParams json.RawMessage,
	sessCtx gatewayplugin.SessionActionContext,
) (SubmitRetrospectiveResult, error) {
	var run store.RetrospectiveRun
	var err error
	candidates := []string{strings.TrimSpace(sessCtx.Conversation), strings.TrimSpace(sessCtx.Topic)}
	found := false
	for _, cand := range candidates {
		if cand == "" {
			continue
		}
		run, err = m.st.GetRetrospectiveRunByTopicID(ctx, cand)
		if err == nil {
			found = true
			break
		}
		if !errors.Is(err, domain.ErrNotFound) {
			return SubmitRetrospectiveResult{}, err
		}
	}
	if !found {
		return SubmitRetrospectiveResult{}, ErrSessionNotBound
	}

	unlock := m.lockIteration(run.IterationID)
	defer unlock()

	// Reload under lock.
	run, err = m.st.GetRetrospectiveRun(ctx, run.IterationID, run.RunNo)
	if err != nil {
		return SubmitRetrospectiveResult{}, err
	}
	if sessCtx.Agent != "" && run.AgentID != "" && sessCtx.Agent != run.AgentID {
		return SubmitRetrospectiveResult{}, ErrAgentMismatch
	}
	if run.State == store.RetroRunCompleted {
		var rep ShortReport
		var memRes []MemoryUpdateResult
		var esc []string
		_ = json.Unmarshal([]byte(run.ReportJSON), &rep)
		_ = json.Unmarshal([]byte(run.MemoryResultsJSON), &memRes)
		_ = json.Unmarshal([]byte(run.EscalationReasonsJSON), &esc)
		return SubmitRetrospectiveResult{
			IterationID:       run.IterationID,
			RunNo:             run.RunNo,
			Replayed:          true,
			Report:            rep,
			ReportMarkdown:    run.ReportMarkdown,
			MemoryResults:     memRes,
			PlanStatus:        run.PlanStatus,
			PlanVersionNo:     run.PlanVersionNo,
			EscalationReasons: esc,
		}, nil
	}
	if !run.State.IsActive() {
		return SubmitRetrospectiveResult{}, ErrRunAlreadyClosed
	}

	var in SubmitRetrospectiveInput
	if len(rawParams) > 0 {
		if err := json.Unmarshal(rawParams, &in); err != nil {
			return SubmitRetrospectiveResult{}, fmt.Errorf("%w: invalid submit_retrospective params: %v", ErrInvalidInput, err)
		}
	}

	accomplished, err := parseStringArrayJSON(in.AccomplishedJson, "accomplishedJson")
	if err != nil {
		return SubmitRetrospectiveResult{}, err
	}
	blockers, err := parseStringArrayJSON(in.BlockersJson, "blockersJson")
	if err != nil {
		return SubmitRetrospectiveResult{}, err
	}
	decisions, err := parseStringArrayJSON(in.DecisionsJson, "decisionsJson")
	if err != nil {
		return SubmitRetrospectiveResult{}, err
	}
	nextSteps, err := parseStringArrayJSON(in.NextStepsJson, "nextStepsJson")
	if err != nil {
		return SubmitRetrospectiveResult{}, err
	}

	var memUpdates []MemoryUpdateInput
	if strings.TrimSpace(in.MemoryUpdatesJson) != "" {
		if err := json.Unmarshal([]byte(in.MemoryUpdatesJson), &memUpdates); err != nil {
			return SubmitRetrospectiveResult{}, fmt.Errorf("%w: invalid memoryUpdatesJson: %v", ErrInvalidInput, err)
		}
	}
	var reworkAnalyses []ReworkAnalysis
	if strings.TrimSpace(in.ReworkAnalysesJson) != "" {
		if err := json.Unmarshal([]byte(in.ReworkAnalysesJson), &reworkAnalyses); err != nil {
			return SubmitRetrospectiveResult{}, fmt.Errorf("%w: invalid reworkAnalysesJson: %v", ErrInvalidInput, err)
		}
	}
	var planChanges PlanChangesInput
	if strings.TrimSpace(in.PlanChangesJson) != "" {
		if err := json.Unmarshal([]byte(in.PlanChangesJson), &planChanges); err != nil {
			return SubmitRetrospectiveResult{}, fmt.Errorf("%w: invalid planChangesJson: %v", ErrInvalidInput, err)
		}
	}

	// 1. Apply memory updates via C9b with provenance (respecting human protection & authority boundaries).
	memResults := m.applyMemoryUpdates(ctx, run.IterationID, run.RunNo, memUpdates)

	// 2. Apply plan changes through C3a plan review.
	planStatus := "none"
	planVersionNo := 0
	var escalationReasons []string
	if !planChanges.IsEmpty() {
		ps, pv, esc, pErr := m.processPlanChanges(ctx, run.IterationID, run.RunNo, planChanges)
		if pErr != nil {
			return SubmitRetrospectiveResult{}, pErr
		}
		planStatus = ps
		planVersionNo = pv
		escalationReasons = esc
	}

	// 3. Build concise report (accomplished / blockers / decisionsNeeded / nextSteps).
	report := ShortReport{
		Summary:         trimRunes(in.Summary, MaxReportSummaryRunes),
		Accomplished:    sanitizeReportList(accomplished),
		Blockers:        sanitizeReportList(blockers),
		DecisionsNeeded: sanitizeReportList(decisions),
		NextSteps:       sanitizeReportList(nextSteps),
		ReworkCauses:    reworkAnalyses,
	}
	reportMD := formatShortReportMarkdown(run.RunNo, report, planStatus, escalationReasons)

	// 4. Record manager token usage if provided directly in tool payload.
	cfg, _, _ := m.st.GetRetrospectiveConfig(ctx, run.IterationID)
	totalTok := in.TotalTokens
	if totalTok == 0 {
		totalTok = in.InputTokens + in.OutputTokens
	}
	if totalTok > 0 {
		_, _ = m.st.RecordUsage(ctx, domain.UsageRecord{
			IterationID:    run.IterationID,
			Scope:          domain.UsageScopeManager,
			SessionID:      run.PlannerSessionID,
			DayKey:         m.dayKey(cfg.Timezone),
			InputTokens:    in.InputTokens,
			OutputTokens:   in.OutputTokens,
			TotalTokens:    totalTok,
			IdempotencyKey: fmt.Sprintf("retro-submit:%s:r%d", run.IterationID, run.RunNo),
		})
	}

	// 5. Recompute post-retrospective activity stats so watermark reflects any auto-applied plan changes.
	now := m.st.NowMs()
	postStats, err := m.st.QueryRetrospectiveActivityStats(ctx, run.IterationID, now)
	if err != nil {
		return SubmitRetrospectiveResult{}, err
	}
	var triggerReasons []string
	_ = json.Unmarshal([]byte(run.TriggerReasonsJSON), &triggerReasons)
	hadAnomaly := false
	for _, r := range triggerReasons {
		if r == ReasonAnomalyBurst {
			hadAnomaly = true
			break
		}
	}
	var nextIntervalAt int64
	if cfg.Enabled && cfg.IntervalMs > 0 {
		nextIntervalAt = now + cfg.IntervalMs
	}

	repJSON, _ := json.Marshal(report)
	memJSON, _ := json.Marshal(memResults)
	rewJSON, _ := json.Marshal(reworkAnalyses)
	planJSON, _ := json.Marshal(planChanges)
	escJSON, _ := json.Marshal(escalationReasons)

	_, err = m.st.CompleteRetrospectiveRun(ctx, store.CompleteRetrospectiveInput{
		IterationID:           run.IterationID,
		RunNo:                 run.RunNo,
		ReportJSON:            string(repJSON),
		ReportMarkdown:        reportMD,
		MemoryResultsJSON:     string(memJSON),
		ReworkAnalysesJSON:    string(rewJSON),
		PlanChangesJSON:       string(planJSON),
		PlanVersionNo:         planVersionNo,
		PlanStatus:            planStatus,
		EscalationReasonsJSON: string(escJSON),
		InputTokens:           in.InputTokens,
		OutputTokens:          in.OutputTokens,
		TotalTokens:           totalTok,
		StateDigest:           postStats.StateDigest,
		CompletedCount:        postStats.AcceptedCount,
		MaxEventSeq:           postStats.MaxEventSeq,
		HadAnomalyReason:      hadAnomaly,
		NextIntervalTriggerAt: nextIntervalAt,
	})
	if err != nil {
		return SubmitRetrospectiveResult{}, err
	}

	// 6. Release single-active-planner lease and detach bound tool.
	m.releaseLeaseBestEffort(ctx, run)
	if m.topics != nil && run.TopicID != "" {
		_, _ = m.topics.SetTopicTools(ctx, gatewayplugin.SetTopicToolsParams{
			OperationID: fmt.Sprintf("retro-revoke:%s:%d", run.IterationID, run.RunNo),
			TopicID:     run.TopicID,
			Tools:       []string{},
		})
	}

	// 7. Schedule next interval trigger & wake scheduler (never waits for human to read report).
	if nextIntervalAt > 0 && m.triggers != nil {
		_ = m.triggers.ScheduleInterval(ctx, IntervalTriggerKey(run.IterationID), time.UnixMilli(nextIntervalAt), map[string]any{
			"iterationId": run.IterationID,
			"kind":        ReasonInterval,
		})
	}
	if planStatus == "auto_applied" {
		m.wakeSchedulerBestEffort(ctx, run.IterationID, "retrospective_plan_applied")
	}

	return SubmitRetrospectiveResult{
		IterationID:       run.IterationID,
		RunNo:             run.RunNo,
		Report:            report,
		ReportMarkdown:    reportMD,
		MemoryResults:     memResults,
		PlanStatus:        planStatus,
		PlanVersionNo:     planVersionNo,
		EscalationReasons: escalationReasons,
	}, nil
}

func (m *Manager) applyMemoryUpdates(ctx context.Context, iterID string, runNo int, updates []MemoryUpdateInput) []MemoryUpdateResult {
	results := make([]MemoryUpdateResult, 0, len(updates))
	if len(updates) == 0 || m.memory == nil {
		return results
	}
	defaultRef := fmt.Sprintf("retro:%s:r%d", iterID, runNo)
	for i, u := range updates {
		action := strings.ToLower(strings.TrimSpace(u.Action))
		if action == "" {
			action = "put"
		}
		key := strings.TrimSpace(u.Key)
		ref := strings.TrimSpace(u.SourceRef)
		if ref == "" {
			ref = defaultRef
		}
		src := memory.Source{
			Kind: itermemory.SourceRetrospective,
			Ref:  ref,
			Note: strings.TrimSpace(u.SourceNote),
		}
		idem := fmt.Sprintf("retro:%s:r%d:mem:%d:%s", iterID, runNo, i, key)

		var writeRes *memory.WriteResult
		var err error
		switch action {
		case "archive":
			writeRes, err = m.memory.Archive(ctx, itermemory.MutateRequest{
				IterationID:    iterID,
				Key:            key,
				Actor:          itermemory.ActorManager,
				Source:         src,
				IdempotencyKey: idem,
			})
		default:
			cat := itermemory.Category(strings.TrimSpace(u.Category))
			if cat == "" {
				cat = itermemory.CategoryExperience
			}
			writeRes, err = m.memory.Put(ctx, itermemory.PutRequest{
				IterationID:    iterID,
				Key:            key,
				Category:       cat,
				Title:          strings.TrimSpace(u.Title),
				Content:        strings.TrimSpace(u.Content),
				Actor:          itermemory.ActorManager,
				Source:         src,
				IdempotencyKey: idem,
			})
		}

		res := MemoryUpdateResult{
			Key:      key,
			Category: u.Category,
			Action:   action,
		}
		if err != nil {
			switch {
			case errors.Is(err, memory.ErrHumanOwned):
				res.Skipped = "human_owned"
			case errors.Is(err, itermemory.ErrAuthorityBoundary):
				res.Skipped = "authority_boundary"
			default:
				res.Skipped = err.Error()
			}
		} else if writeRes != nil {
			res.Applied = true
			res.Version = int(writeRes.Note.Version)
			res.Category = writeRes.Note.Category
		}
		results = append(results, res)
	}
	return results
}

func (m *Manager) processPlanChanges(
	ctx context.Context,
	iterID string,
	runNo int,
	changes PlanChangesInput,
) (planStatus string, versionNo int, escalationReasons []string, err error) {
	it, err := m.st.GetIteration(ctx, iterID)
	if err != nil {
		return "", 0, nil, err
	}
	tasks, err := m.st.ListTasks(ctx, iterID)
	if err != nil {
		return "", 0, nil, err
	}
	edges, err := m.st.ListEdges(ctx, iterID)
	if err != nil {
		return "", 0, nil, err
	}

	taskByID := make(map[string]domain.Task, len(tasks))
	for _, t := range tasks {
		taskByID[t.ID] = t
	}

	// Track remapped task IDs for duplicate merges so downstream edges stay valid.
	remap := make(map[string]string)
	cancelSet := make(map[string]struct{})
	updatedTasks := make(map[string]domain.Task)

	for _, mg := range changes.MergeDuplicates {
		keepID := strings.TrimSpace(mg.KeepTaskID)
		keepTask, ok := taskByID[keepID]
		if !ok {
			return "", 0, nil, fmt.Errorf("%w: mergeDuplicates keepTaskId %q not found", ErrInvalidInput, keepID)
		}
		if strings.TrimSpace(mg.MergedTitle) != "" {
			keepTask.Title = strings.TrimSpace(mg.MergedTitle)
		}
		if strings.TrimSpace(mg.MergedDescription) != "" {
			keepTask.Description = strings.TrimSpace(mg.MergedDescription)
		}
		if strings.TrimSpace(mg.MergedAcceptanceCriteria) != "" {
			keepTask.AcceptanceCriteria = strings.TrimSpace(mg.MergedAcceptanceCriteria)
		}
		taskByID[keepID] = keepTask
		updatedTasks[keepID] = keepTask

		for _, remID := range mg.RemoveTaskIDs {
			remID = strings.TrimSpace(remID)
			if remID == "" || remID == keepID {
				continue
			}
			remTask, exists := taskByID[remID]
			if !exists {
				continue
			}
			remTask.Status = domain.TaskCancelled
			taskByID[remID] = remTask
			cancelSet[remID] = struct{}{}
			remap[remID] = keepID
		}
	}

	for _, drop := range changes.DropObsolete {
		id := strings.TrimSpace(drop.TaskID)
		t, ok := taskByID[id]
		if !ok {
			continue
		}
		t.Status = domain.TaskCancelled
		taskByID[id] = t
		cancelSet[id] = struct{}{}
	}

	for _, rp := range changes.Reprioritize {
		id := strings.TrimSpace(rp.TaskID)
		t, ok := taskByID[id]
		if !ok {
			continue
		}
		t.Priority = rp.Priority
		taskByID[id] = t
		updatedTasks[id] = t
	}

	var addedEdges []domain.TaskEdge
	for _, add := range changes.AddTasks {
		id := strings.TrimSpace(add.ID)
		title := strings.TrimSpace(add.Title)
		if id == "" || title == "" {
			return "", 0, nil, fmt.Errorf("%w: addTasks entries require id and title", ErrInvalidInput)
		}
		nt := domain.Task{
			IterationID:        iterID,
			ID:                 id,
			Title:              title,
			Description:        strings.TrimSpace(add.Description),
			AcceptanceCriteria: strings.TrimSpace(add.AcceptanceCriteria),
			Kind:               domain.TaskKindComplete,
			Source:             domain.SourceGoal,
			Priority:           add.Priority,
			Status:             domain.TaskQueued,
		}
		taskByID[id] = nt
		updatedTasks[id] = nt
		for _, dep := range add.DependsOn {
			dep = strings.TrimSpace(dep)
			if dep != "" {
				addedEdges = append(addedEdges, domain.TaskEdge{
					IterationID:     iterID,
					TaskID:          id,
					DependsOnTaskID: dep,
				})
			}
		}
	}

	// Build updated edge set (remapping merged duplicates, dropping edges on cancelled tasks).
	edgeKeySet := make(map[string]struct{})
	var nextEdges []domain.TaskEdge
	addEdge := func(taskID, depID string) {
		if r, ok := remap[taskID]; ok {
			taskID = r
		}
		if r, ok := remap[depID]; ok {
			depID = r
		}
		if taskID == "" || depID == "" || taskID == depID {
			return
		}
		if _, cancelled := cancelSet[taskID]; cancelled {
			return
		}
		if _, cancelled := cancelSet[depID]; cancelled {
			return
		}
		k := taskID + "->" + depID
		if _, dup := edgeKeySet[k]; dup {
			return
		}
		edgeKeySet[k] = struct{}{}
		nextEdges = append(nextEdges, domain.TaskEdge{
			IterationID:     iterID,
			TaskID:          taskID,
			DependsOnTaskID: depID,
		})
	}
	for _, e := range edges {
		addEdge(e.TaskID, e.DependsOnTaskID)
	}
	for _, e := range addedEdges {
		addEdge(e.TaskID, e.DependsOnTaskID)
	}
	for _, e := range changes.UpdateEdges {
		addEdge(strings.TrimSpace(e.TaskID), strings.TrimSpace(e.DependsOnTaskID))
	}

	// Validate DAG acyclicity before proposing to C3a.
	validTaskIDs := make(map[string]struct{}, len(taskByID))
	for id := range taskByID {
		validTaskIDs[id] = struct{}{}
	}
	dagEdges := make([]dag.EdgeInput, 0, len(nextEdges))
	for _, e := range nextEdges {
		dagEdges = append(dagEdges, dag.EdgeInput{TaskID: e.TaskID, DependsOnTaskID: e.DependsOnTaskID})
	}
	if err := dag.ValidateEdges(validTaskIDs, dagEdges); err != nil {
		return "", 0, nil, fmt.Errorf("%w: invalid retrospective DAG: %v", ErrInvalidInput, err)
	}

	// Build C3a PlanSnapshot.
	nextDirection := it.Direction
	if strings.TrimSpace(changes.Direction) != "" {
		nextDirection = strings.TrimSpace(changes.Direction)
	}
	snapTasks := make([]planreview.TaskSnapshot, 0, len(taskByID))
	for _, t := range taskByID {
		snapTasks = append(snapTasks, planreview.TaskSnapshot{
			ID:                 t.ID,
			Title:              t.Title,
			Description:        t.Description,
			AcceptanceCriteria: t.AcceptanceCriteria,
			Kind:               t.Kind,
			Source:             t.Source,
			Priority:           t.Priority,
			Status:             t.Status,
			UserAssigned:       t.Source == domain.SourceManual,
		})
	}
	sort.Slice(snapTasks, func(i, j int) bool { return snapTasks[i].ID < snapTasks[j].ID })

	snapEdges := make([]planreview.EdgeSnapshot, 0, len(nextEdges))
	for _, e := range nextEdges {
		snapEdges = append(snapEdges, planreview.EdgeSnapshot{
			TaskID:          e.TaskID,
			DependsOnTaskID: e.DependsOnTaskID,
		})
	}

	// Carry forward existing active plan scope so retrospective doesn't falsely report scope shrinkage/expansion.
	var scope planreview.ScopeSnapshot
	if disp, dErr := m.planReview.DispatchablePlan(ctx, iterID); dErr == nil && disp.ActiveVersion != nil {
		var prevSnap planreview.PlanSnapshot
		if json.Unmarshal([]byte(disp.ActiveVersion.SnapshotJSON), &prevSnap) == nil {
			scope = prevSnap.Scope
		}
	}

	summary := strings.TrimSpace(changes.Summary)
	if summary == "" {
		summary = fmt.Sprintf("Retrospective #%d plan adjustments", runNo)
	}
	_ = summary
	snap := planreview.PlanSnapshot{
		Direction: nextDirection,
		Tasks:     snapTasks,
		Edges:     snapEdges,
		Scope:     scope,
	}
	propRes, err := m.planReview.ProposeVersion(ctx, planreview.ProposeInput{
		IterationID: iterID,
		CreatedBy:   "manager:retrospective",
		Snapshot:    &snap,
	})
	if err != nil {
		return "", 0, nil, fmt.Errorf("propose retrospective plan: %w", err)
	}

	if !propRes.RequiresHuman {
		cancelIDs := make([]string, 0, len(cancelSet))
		for id := range cancelSet {
			cancelIDs = append(cancelIDs, id)
		}
		sort.Strings(cancelIDs)
		upserts := make([]domain.Task, 0, len(updatedTasks))
		for _, t := range updatedTasks {
			upserts = append(upserts, t)
		}
		sort.Slice(upserts, func(i, j int) bool { return upserts[i].ID < upserts[j].ID })

		dirChange := ""
		if nextDirection != it.Direction {
			dirChange = nextDirection
		}
		if err := m.st.ApplyRetrospectivePlanMutation(ctx, store.RetrospectivePlanMutation{
			IterationID:  iterID,
			Direction:    dirChange,
			CancelIDs:    cancelIDs,
			UpsertTasks:  upserts,
			ReplaceEdges: nextEdges,
			Actor:        "manager:retrospective",
			EventID:      fmt.Sprintf("retro-plan-apply:%s:r%d:v%d", iterID, runNo, propRes.Version.VersionNo),
		}); err != nil {
			return "", 0, nil, err
		}
		return "auto_applied", propRes.Version.VersionNo, nil, nil
	}

	// Needs human confirmation: leave live tasks & direction untouched so existing approved plan keeps running.
	return "pending_human", propRes.Version.VersionNo, propRes.HumanReasons, nil
}

// ApplyApprovedPlan applies a retrospective's pending_human plan version after a human approved it via C3a.
func (m *Manager) ApplyApprovedPlan(ctx context.Context, iterationID string, runNo int, actor string) (store.RetrospectiveRun, error) {
	unlock := m.lockIteration(iterationID)
	defer unlock()

	run, err := m.st.GetRetrospectiveRun(ctx, iterationID, runNo)
	if err != nil {
		return store.RetrospectiveRun{}, err
	}
	if run.PlanStatus == "applied" || run.PlanStatus == "auto_applied" {
		return run, nil
	}
	if run.PlanStatus != "pending_human" || run.PlanVersionNo <= 0 {
		return store.RetrospectiveRun{}, ErrPlanNotPending
	}
	ver, err := m.planReview.GetVersion(ctx, iterationID, run.PlanVersionNo)
	if err != nil {
		return store.RetrospectiveRun{}, err
	}
	if ver.Status != store.PlanVersionApproved {
		return store.RetrospectiveRun{}, fmt.Errorf("%w: plan version %d status is %s", planreview.ErrPlanNotApproved, ver.VersionNo, ver.Status)
	}

	var snap planreview.PlanSnapshot
	if err := json.Unmarshal([]byte(ver.SnapshotJSON), &snap); err != nil {
		return store.RetrospectiveRun{}, fmt.Errorf("decode approved snapshot: %w", err)
	}

	var cancelIDs []string
	var upserts []domain.Task
	for _, ts := range snap.Tasks {
		if ts.Status == domain.TaskCancelled {
			cancelIDs = append(cancelIDs, ts.ID)
			continue
		}
		upserts = append(upserts, domain.Task{
			IterationID:        iterationID,
			ID:                 ts.ID,
			Title:              ts.Title,
			Description:        ts.Description,
			AcceptanceCriteria: ts.AcceptanceCriteria,
			Kind:               ts.Kind,
			Source:             ts.Source,
			Priority:           ts.Priority,
			Status:             ts.Status,
		})
	}
	edges := make([]domain.TaskEdge, 0, len(snap.Edges))
	for _, e := range snap.Edges {
		edges = append(edges, domain.TaskEdge{
			IterationID:     iterationID,
			TaskID:          e.TaskID,
			DependsOnTaskID: e.DependsOnTaskID,
		})
	}
	if strings.TrimSpace(actor) == "" {
		actor = "human"
	}
	if err := m.st.ApplyRetrospectivePlanMutation(ctx, store.RetrospectivePlanMutation{
		IterationID:  iterationID,
		Direction:    snap.Direction,
		CancelIDs:    cancelIDs,
		UpsertTasks:  upserts,
		ReplaceEdges: edges,
		Actor:        actor,
		EventID:      fmt.Sprintf("retro-plan-human-apply:%s:r%d:v%d", iterationID, runNo, ver.VersionNo),
	}); err != nil {
		return store.RetrospectiveRun{}, err
	}

	updated, err := m.st.UpdateRetrospectiveRunPlanStatus(ctx, iterationID, runNo, "applied")
	if err != nil {
		return store.RetrospectiveRun{}, err
	}
	m.wakeSchedulerBestEffort(ctx, iterationID, "retrospective_approved_plan_applied")
	return updated, nil
}

// HandleTopicEvent handles gateway.topics events (specifically topic.turn.ended) for retrospective topics.
func (m *Manager) HandleTopicEvent(ctx context.Context, ev gatewayplugin.PluginEvent) (bool, error) {
	if ev.Type != gatewayplugin.EventTopicTurnEnded {
		return false, nil
	}
	var payload struct {
		TopicID string                        `json:"topicId"`
		Turn    gatewayplugin.TopicTurnRecord `json:"turn"`
	}
	if err := json.Unmarshal(ev.Data, &payload); err != nil {
		return false, nil
	}
	topicID := strings.TrimSpace(payload.TopicID)
	if topicID == "" {
		topicID = strings.TrimSpace(payload.Turn.TopicID)
	}
	if topicID == "" {
		return false, nil
	}
	run, err := m.st.GetRetrospectiveRunByTopicID(ctx, topicID)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			return false, nil
		}
		return false, err
	}

	unlock := m.lockIteration(run.IterationID)
	defer unlock()

	run, err = m.st.GetRetrospectiveRun(ctx, run.IterationID, run.RunNo)
	if err != nil {
		return true, err
	}

	// Record manager token usage idempotently by turnId.
	if payload.Turn.Usage != nil && payload.Turn.Usage.Tokens != nil && payload.Turn.Usage.Tokens.Total > 0 {
		inTok := int64(payload.Turn.Usage.Tokens.Input)
		outTok := int64(payload.Turn.Usage.Tokens.Output)
		tok := int64(payload.Turn.Usage.Tokens.Total)
		cfg, _, _ := m.st.GetRetrospectiveConfig(ctx, run.IterationID)
		idemKey := fmt.Sprintf("retro-turn:%s:%s", run.IterationID, payload.Turn.TurnID)
		if payload.Turn.TurnID == "" {
			idemKey = fmt.Sprintf("retro-turn:%s:r%d:ev:%s", run.IterationID, run.RunNo, ev.ID)
		}
		replayed, uErr := m.st.RecordUsage(ctx, domain.UsageRecord{
			IterationID:    run.IterationID,
			Scope:          domain.UsageScopeManager,
			SessionID:      run.PlannerSessionID,
			DayKey:         m.dayKey(cfg.Timezone),
			InputTokens:    inTok,
			OutputTokens:   outTok,
			TotalTokens:    tok,
			IdempotencyKey: idemKey,
		})
		if uErr == nil && !replayed {
			_ = m.st.RecordRetrospectiveRunTokens(ctx, run.IterationID, run.RunNo, inTok, outTok, tok)
		}
	}

	// If the turn finished without submitting submit_retrospective, fail cleanly and release lease.
	if run.State.IsActive() {
		reason := fmt.Sprintf("turn ended (%s) without submit_retrospective", payload.Turn.Status)
		_, _ = m.st.FailRetrospectiveRun(ctx, run.IterationID, run.RunNo, reason)
		m.releaseLeaseBestEffort(ctx, run)
	}
	return true, nil
}

// HandleTriggerEvent handles gateway.triggers events for retrospective interval timers.
func (m *Manager) HandleTriggerEvent(ctx context.Context, ev gatewayplugin.PluginEvent) (bool, error) {
	if ev.Type != gatewayplugin.TriggerEventFired {
		return false, nil
	}
	var payload gatewayplugin.TriggerFiredEventData
	if err := json.Unmarshal(ev.Data, &payload); err != nil {
		return false, nil
	}
	key := strings.TrimSpace(payload.Key)
	if !strings.HasPrefix(key, IntervalTriggerKeyPrefix) || !strings.HasSuffix(key, IntervalTriggerKeySuffix) {
		return false, nil
	}
	iterID := strings.TrimSuffix(strings.TrimPrefix(key, IntervalTriggerKeyPrefix), IntervalTriggerKeySuffix)
	if iterID == "" {
		return false, nil
	}
	dedupKey := "trigger:" + ev.ID
	if ev.ID == "" {
		dedupKey = fmt.Sprintf("trigger:%s:%s", key, payload.FiredAt)
	}
	_, err := m.Evaluate(ctx, TriggerRequest{
		IterationID: iterID,
		TriggerKind: ReasonInterval,
		TriggerKey:  dedupKey,
		Actor:       "trigger:interval",
	})
	return true, err
}

// Reconcile recovers active retrospective runs after restart and ensures interval triggers are armed
// without causing duplicate retrospective invocations.
func (m *Manager) Reconcile(ctx context.Context) (ReconcileReport, error) {
	var rep ReconcileReport

	actives, err := m.st.ListActiveRetrospectiveRuns(ctx)
	if err != nil {
		return rep, err
	}
	for _, run := range actives {
		rep.ActiveChecked++
		unlock := m.lockIteration(run.IterationID)
		cur, gErr := m.st.GetRetrospectiveRun(ctx, run.IterationID, run.RunNo)
		if gErr != nil || !cur.State.IsActive() {
			unlock()
			continue
		}
		stillLive := false
		if m.topics != nil && cur.TopicID != "" && cur.TurnID != "" {
			if turnRes, tErr := m.topics.GetTopicTurn(ctx, gatewayplugin.GetTopicTurnParams{
				TopicID: cur.TopicID,
				TurnID:  cur.TurnID,
			}); tErr == nil && turnRes.Turn != nil {
				st := turnRes.Turn.Status
				if st == gatewayplugin.TopicTurnStatusRunning {
					stillLive = true
				} else if turnRes.Turn.Usage != nil && turnRes.Turn.Usage.Tokens != nil && turnRes.Turn.Usage.Tokens.Total > 0 {
					inTok := int64(turnRes.Turn.Usage.Tokens.Input)
					outTok := int64(turnRes.Turn.Usage.Tokens.Output)
					tok := int64(turnRes.Turn.Usage.Tokens.Total)
					cfg, _, _ := m.st.GetRetrospectiveConfig(ctx, cur.IterationID)
					_, _ = m.st.RecordUsage(ctx, domain.UsageRecord{
						IterationID:    cur.IterationID,
						Scope:          domain.UsageScopeManager,
						SessionID:      cur.PlannerSessionID,
						DayKey:         m.dayKey(cfg.Timezone),
						InputTokens:    inTok,
						OutputTokens:   outTok,
						TotalTokens:    tok,
						IdempotencyKey: fmt.Sprintf("retro-turn:%s:%s", cur.IterationID, cur.TurnID),
					})
				}
			}
		} else {
			// Without a topics client (e.g. unit test), trust active lease TTL.
			if leaseStatus, lErr := m.st.GetPlannerLease(ctx, cur.IterationID); lErr == nil && leaseStatus.Active {
				stillLive = true
			}
		}
		if stillLive {
			rep.ActiveStillRunning++
		} else {
			_, _ = m.st.FailRetrospectiveRun(ctx, cur.IterationID, cur.RunNo, "reconciled_inactive_turn")
			m.releaseLeaseBestEffort(ctx, cur)
			rep.ActiveFailed++
		}
		unlock()
	}

	// Ensure interval triggers are armed for running iterations with retrospective enabled + manager configured.
	if m.triggers != nil {
		running, rErr := m.st.ListRunningIterations(ctx)
		if rErr == nil {
			for _, it := range running {
				cfg, _, cErr := m.st.GetRetrospectiveConfig(ctx, it.ID)
				if cErr != nil || !cfg.Enabled || cfg.IntervalMs <= 0 {
					continue
				}
				managers, mErr := m.listManagerCandidates(ctx, it.ID)
				if mErr != nil || len(managers) == 0 {
					continue
				}
				if m.syncIntervalTriggerBestEffort(ctx, it.ID, cfg) {
					rep.TriggersScheduled++
				}
			}
		}
	}
	return rep, nil
}

// EnsureIntervalScheduled arms the periodic retrospective interval trigger for a running
// iteration when retrospective is enabled and at least one manager candidate is configured.
func (m *Manager) EnsureIntervalScheduled(ctx context.Context, iterationID string) bool {
	if m.triggers == nil || strings.TrimSpace(iterationID) == "" {
		return false
	}
	cfg, _, err := m.st.GetRetrospectiveConfig(ctx, iterationID)
	if err != nil || !cfg.Enabled || cfg.IntervalMs <= 0 {
		return false
	}
	managers, err := m.listManagerCandidates(ctx, iterationID)
	if err != nil || len(managers) == 0 {
		return false
	}
	return m.syncIntervalTriggerBestEffort(ctx, iterationID, cfg)
}

func (m *Manager) GetStatus(ctx context.Context, iterationID string) (StatusView, error) {
	it, err := m.st.GetIteration(ctx, iterationID)
	if err != nil {
		return StatusView{}, err
	}
	cfg, _, err := m.st.GetRetrospectiveConfig(ctx, iterationID)
	if err != nil {
		return StatusView{}, err
	}
	state, _, err := m.st.GetRetrospectiveState(ctx, iterationID)
	if err != nil {
		return StatusView{}, err
	}
	managers, err := m.listManagerCandidates(ctx, iterationID)
	if err != nil {
		return StatusView{}, err
	}
	stats, err := m.st.QueryRetrospectiveActivityStats(ctx, iterationID, m.anomalySince(state, cfg))
	if err != nil {
		return StatusView{}, err
	}
	usedTokens, _ := m.st.SumDailyUsage(ctx, iterationID, domain.UsageScopeManager, m.dayKey(cfg.Timezone))

	view := StatusView{
		IterationID:            iterationID,
		HasManager:             len(managers) > 0,
		Config:                 cfg,
		State:                  state,
		CompletedSinceLast:     stats.AcceptedCount - state.LastCompletedCount,
		AnomaliesInWindow:      stats.AnomalyCount,
		HasNewActivity:         hasNewActivity(state, stats),
		ManagerDailyUsage:      usedTokens,
		ManagerDailyTokenLimit: it.ManagerDailyTokenLimit,
		NextIntervalAt:         state.NextIntervalTriggerAt,
	}
	if active, ok, err := m.st.GetActiveRetrospectiveRun(ctx, iterationID); err == nil && ok {
		view.ActiveRun = &active
	}
	if latest, ok, err := m.st.GetLatestCompletedRetrospectiveRun(ctx, iterationID); err == nil && ok {
		view.LatestCompletedRun = &latest
	}
	return view, nil
}

func (m *Manager) ListRuns(ctx context.Context, iterationID string, limit int) ([]store.RetrospectiveRun, error) {
	return m.st.ListRetrospectiveRuns(ctx, iterationID, limit)
}

func (m *Manager) GetRun(ctx context.Context, iterationID string, runNo int) (store.RetrospectiveRun, error) {
	return m.st.GetRetrospectiveRun(ctx, iterationID, runNo)
}

func (m *Manager) GetLatestReport(ctx context.Context, iterationID string) (*store.RetrospectiveRun, error) {
	run, ok, err := m.st.GetLatestCompletedRetrospectiveRun(ctx, iterationID)
	if err != nil || !ok {
		return nil, err
	}
	return &run, nil
}

// --- Internal helpers ---

func anomalyWindow(cfg store.RetrospectiveConfig) int64 {
	if cfg.AnomalyWindowMs > 0 {
		return cfg.AnomalyWindowMs
	}
	return store.DefaultRetroAnomalyWindowMs
}

func (m *Manager) anomalySince(state store.RetrospectiveState, cfg store.RetrospectiveConfig) int64 {
	since := m.st.NowMs() - anomalyWindow(cfg)
	if since < 0 {
		since = 0
	}
	if state.LastRetroAt > since {
		since = state.LastRetroAt
	}
	if state.LastAnomalyRetroAt > since {
		since = state.LastAnomalyRetroAt
	}
	return since
}

func (m *Manager) collectSatisfiedReasons(
	it domain.Iteration,
	cfg store.RetrospectiveConfig,
	state store.RetrospectiveState,
	stats store.RetrospectiveActivityStats,
	now int64,
	isHuman bool,
) []string {
	var reasons []string
	if cfg.Enabled {
		if cfg.CompletedThreshold > 0 && (stats.AcceptedCount-state.LastCompletedCount) >= cfg.CompletedThreshold {
			reasons = append(reasons, ReasonCompletedCount)
		}
		if cfg.IntervalMs > 0 {
			baseline := state.LastRetroAt
			if baseline == 0 {
				baseline = it.CreatedAt
			}
			if now-baseline >= cfg.IntervalMs {
				reasons = append(reasons, ReasonInterval)
			}
		}
		// Once per window: one job that fails all the way through its reworks is not worth looking back at twice.
		if cfg.AnomalyThreshold > 0 && stats.AnomalyCount >= cfg.AnomalyThreshold &&
			(state.LastAnomalyRetroAt == 0 || now-state.LastAnomalyRetroAt >= anomalyWindow(cfg)) {
			reasons = append(reasons, ReasonAnomalyBurst)
		}
	}
	if isHuman {
		reasons = append(reasons, ReasonHuman)
	}
	sort.Strings(reasons)
	return reasons
}

func hasNewActivity(state store.RetrospectiveState, stats store.RetrospectiveActivityStats) bool {
	if state.LastRetroRunNo > 0 {
		return stats.StateDigest != state.LastStateDigest
	}
	return stats.AcceptedCount > 0 || stats.AttemptCount > 0 || stats.ReworkCount > 0 || stats.AnomalyCount > 0
}

func (m *Manager) recordSkipped(
	ctx context.Context,
	iterID, triggerKey, triggerKind, reason string,
	res TriggerResult,
) (TriggerResult, error) {
	res.Action = "skipped"
	res.Skipped = true
	res.SkipReason = reason
	if triggerKey != "" {
		_, _, _ = m.st.RecordRetrospectiveTrigger(ctx, store.RetrospectiveTriggerRecord{
			IterationID: iterID,
			TriggerKey:  triggerKey,
			TriggerKind: triggerKind,
			Outcome:     "skipped",
			SkipReason:  reason,
		})
	}
	return res, nil
}

const (
	failedRetroRest    = time.Hour
	failedRetroRestMax = 8 * time.Hour
)

// afterFailures is when a retrospective may be tried again by itself: the reason for one that failed is still there on
// the next sweep, and an agent that cannot do it would be asked all night.
func (m *Manager) afterFailures(ctx context.Context, iterationID string) (int64, error) {
	runs, err := m.st.ListRetrospectiveRuns(ctx, iterationID, 8)
	if err != nil {
		return 0, err
	}
	rest := time.Duration(0)
	for _, r := range runs { // the latest first
		if r.State != store.RetroRunFailed {
			break
		}
		if rest = min(2*rest, failedRetroRestMax); rest == 0 {
			rest = failedRetroRest
		}
	}
	if rest == 0 {
		return 0, nil
	}
	return max(runs[0].FinishedAt, runs[0].StartedAt) + rest.Milliseconds(), nil
}

func (m *Manager) listManagerCandidates(ctx context.Context, iterationID string) ([]domain.RoleCandidate, error) {
	all, err := m.st.ListRoleCandidates(ctx, iterationID)
	if err != nil {
		return nil, err
	}
	var out []domain.RoleCandidate
	for _, r := range all {
		if r.Role == domain.RoleManager {
			out = append(out, r)
		}
	}
	return out, nil
}

func (m *Manager) loadAvailability(ctx context.Context, iterationID string) map[string]roles.AgentAvailability {
	if m.avail == nil {
		return nil
	}
	st, err := m.avail.States(ctx, iterationID)
	if err != nil {
		return nil
	}
	return st
}

func resolveApprovedAgents(cfg store.DispatchConfig) map[string]struct{} {
	if len(cfg.ApprovedAgents) == 0 {
		return nil
	}
	out := make(map[string]struct{}, len(cfg.ApprovedAgents))
	for _, id := range cfg.ApprovedAgents {
		if id = strings.TrimSpace(id); id != "" {
			out[id] = struct{}{}
		}
	}
	return out
}

func (m *Manager) releaseLeaseBestEffort(ctx context.Context, run store.RetrospectiveRun) {
	if run.PlannerSessionID != "" && run.PlannerLeaseToken != "" {
		_, _ = m.st.ReleasePlannerLease(ctx, run.IterationID, run.PlannerSessionID, run.PlannerLeaseToken)
	}
}

func (m *Manager) wakeSchedulerBestEffort(ctx context.Context, iterationID, reason string) {
	if m.scheduler == nil {
		return
	}
	_, _ = m.scheduler.Wake(ctx, scheduler.WakeRequest{
		IterationID: iterationID,
		Reason:      reason,
	})
}

func (m *Manager) scheduleNextInterval(ctx context.Context, iterationID string, state store.RetrospectiveState, nextAt int64) {
	state.IterationID = iterationID
	state.NextIntervalTriggerAt = nextAt
	_, _ = m.st.UpsertRetrospectiveState(ctx, state)
	if m.triggers != nil {
		_ = m.triggers.ScheduleInterval(ctx, IntervalTriggerKey(iterationID), time.UnixMilli(nextAt), map[string]any{
			"iterationId": iterationID,
			"kind":        ReasonInterval,
		})
	}
}

func (m *Manager) syncIntervalTriggerBestEffort(ctx context.Context, iterationID string, cfg store.RetrospectiveConfig) bool {
	if m.triggers == nil {
		return false
	}
	key := IntervalTriggerKey(iterationID)
	if !cfg.Enabled || cfg.IntervalMs <= 0 {
		_ = m.triggers.CancelInterval(ctx, key)
		return false
	}
	it, err := m.st.GetIteration(ctx, iterationID)
	if err != nil || it.Status != domain.IterationRunning {
		return false
	}
	managers, err := m.listManagerCandidates(ctx, iterationID)
	if err != nil || len(managers) == 0 {
		return false
	}
	state, _, _ := m.st.GetRetrospectiveState(ctx, iterationID)
	baseline := state.LastRetroAt
	if baseline == 0 {
		baseline = it.CreatedAt
	}
	nextAt := baseline + cfg.IntervalMs
	now := m.st.NowMs()
	if nextAt < now {
		nextAt = now + cfg.IntervalMs
	}
	state.IterationID = iterationID
	state.NextIntervalTriggerAt = nextAt
	_, _ = m.st.UpsertRetrospectiveState(ctx, state)
	if err := m.triggers.ScheduleInterval(ctx, key, time.UnixMilli(nextAt), map[string]any{
		"iterationId": iterationID,
		"kind":        ReasonInterval,
	}); err != nil {
		return false
	}
	return true
}

func parseStringArrayJSON(raw, fieldName string) ([]string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return []string{}, nil
	}
	var out []string
	if err := json.Unmarshal([]byte(raw), &out); err != nil {
		return nil, fmt.Errorf("%w: invalid %s: %v", ErrInvalidInput, fieldName, err)
	}
	return out, nil
}
