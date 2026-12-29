package limits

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

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/recovery"
	"github.com/noir017/fleetherd/plugins/iteration/internal/roles"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// Dependencies wires storage and optional gateway collaborators into Manager.
type Dependencies struct {
	Store    *store.Store
	Health   HealthProvider
	Triggers TriggerScheduler
	Waker    Waker
	Recovery RecoveryHooks
	Now      func() time.Time
}

// Manager enforces I31 (time windows, deadline, max tasks) and I32 (daily token budgets,
// missing-usage visibility, and per-agent quota protection).
type Manager struct {
	store    *store.Store
	health   HealthProvider
	triggers TriggerScheduler
	waker    Waker
	recovery RecoveryHooks
	nowFn    func() time.Time

	cacheMu     sync.RWMutex
	healthCache map[string]gatewayplugin.AgentHealthRecord
}

// NewManager creates a run-limits and quota manager.
func NewManager(deps Dependencies) *Manager {
	nowFn := deps.Now
	if nowFn == nil && deps.Store != nil {
		st := deps.Store
		nowFn = func() time.Time { return time.UnixMilli(st.NowMs()).UTC() }
	}
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC() }
	}
	return &Manager{
		store:       deps.Store,
		health:      deps.Health,
		triggers:    deps.Triggers,
		waker:       deps.Waker,
		recovery:    deps.Recovery,
		nowFn:       nowFn,
		healthCache: make(map[string]gatewayplugin.AgentHealthRecord),
	}
}

func (m *Manager) now() time.Time {
	return m.nowFn().UTC()
}

// SetConfig validates and persists I31/I32 run limits for an iteration and updates its resume trigger.
func (m *Manager) SetConfig(ctx context.Context, cfg Config) (Config, error) {
	cfg.IterationID = strings.TrimSpace(cfg.IterationID)
	if cfg.IterationID == "" {
		return Config{}, fmt.Errorf("%w: iterationId is required", ErrInvalidInput)
	}
	_, tzName, err := ValidateTimezone(cfg.Timezone)
	if err != nil {
		return Config{}, err
	}
	cfg.Timezone = tzName
	if err := ValidateWindows(cfg.Windows); err != nil {
		return Config{}, err
	}
	if cfg.DeadlineAt < 0 || cfg.MaxTasks < 0 ||
		cfg.ManagerDailyTokenLimit < 0 || cfg.WorkerDailyTokenLimit < 0 || cfg.ReviewerDailyTokenLimit < 0 {
		return Config{}, fmt.Errorf("%w: limits must be non-negative", ErrInvalidInput)
	}
	if cfg.MinQuotaRemaining < 0 || cfg.MinQuotaRemaining > 1 {
		return Config{}, fmt.Errorf("%w: minQuotaRemaining must be within [0, 1]", ErrInvalidInput)
	}
	cleanAgentMin := make(map[string]float64, len(cfg.AgentMinQuotaRemaining))
	for rawID, v := range cfg.AgentMinQuotaRemaining {
		id := strings.TrimSpace(rawID)
		if id == "" {
			return Config{}, fmt.Errorf("%w: agentMinQuotaRemaining key cannot be empty", ErrInvalidInput)
		}
		if v < 0 || v > 1 {
			return Config{}, fmt.Errorf("%w: agentMinQuotaRemaining[%q] must be within [0, 1]", ErrInvalidInput, id)
		}
		cleanAgentMin[id] = v
	}

	winBytes, err := json.Marshal(cfg.Windows)
	if err != nil {
		return Config{}, fmt.Errorf("marshal windows: %w", err)
	}
	if len(cfg.Windows) == 0 {
		winBytes = []byte("[]")
	}
	agentMinBytes, err := json.Marshal(cleanAgentMin)
	if err != nil {
		return Config{}, fmt.Errorf("marshal agentMinQuotaRemaining: %w", err)
	}

	_, err = m.store.SaveRunLimits(ctx, store.RunLimitsRecord{
		IterationID:             cfg.IterationID,
		Timezone:                cfg.Timezone,
		WindowsJSON:             string(winBytes),
		DeadlineAt:              cfg.DeadlineAt,
		MaxTasks:                cfg.MaxTasks,
		ReviewerDailyTokenLimit: cfg.ReviewerDailyTokenLimit,
		MinQuotaRemaining:       cfg.MinQuotaRemaining,
		AgentMinQuotaJSON:       string(agentMinBytes),
	}, cfg.ManagerDailyTokenLimit, cfg.WorkerDailyTokenLimit, true)
	if err != nil {
		return Config{}, err
	}

	saved, err := m.GetConfig(ctx, cfg.IterationID)
	if err != nil {
		return Config{}, err
	}

	// Best-effort sync of resume trigger when the iteration is running.
	if it, getErr := m.store.GetIteration(ctx, cfg.IterationID); getErr == nil && it.Status == domain.IterationRunning {
		_ = m.syncIterationTrigger(ctx, it, saved, m.now())
	}
	return saved, nil
}

// GetConfig loads the merged I31/I32 configuration for an iteration.
func (m *Manager) GetConfig(ctx context.Context, iterationID string) (Config, error) {
	iterID := strings.TrimSpace(iterationID)
	if iterID == "" {
		return Config{}, fmt.Errorf("%w: iterationId is required", ErrInvalidInput)
	}
	it, err := m.store.GetIteration(ctx, iterID)
	if err != nil {
		return Config{}, err
	}
	rec, _, err := m.store.GetRunLimits(ctx, iterID)
	if err != nil {
		return Config{}, err
	}
	return configFromRecord(it, rec)
}

func configFromRecord(it domain.Iteration, rec store.RunLimitsRecord) (Config, error) {
	tz := strings.TrimSpace(rec.Timezone)
	if tz == "" {
		tz = "UTC"
	}
	var windows []TimeWindow
	if strings.TrimSpace(rec.WindowsJSON) != "" && rec.WindowsJSON != "[]" {
		if err := json.Unmarshal([]byte(rec.WindowsJSON), &windows); err != nil {
			return Config{}, fmt.Errorf("decode windows_json: %w", err)
		}
	}
	var agentMin map[string]float64
	if strings.TrimSpace(rec.AgentMinQuotaJSON) != "" && rec.AgentMinQuotaJSON != "{}" {
		if err := json.Unmarshal([]byte(rec.AgentMinQuotaJSON), &agentMin); err != nil {
			return Config{}, fmt.Errorf("decode agent_min_quota_json: %w", err)
		}
	}
	return Config{
		IterationID:             it.ID,
		Timezone:                tz,
		Windows:                 windows,
		DeadlineAt:              rec.DeadlineAt,
		MaxTasks:                rec.MaxTasks,
		ManagerDailyTokenLimit:  it.ManagerDailyTokenLimit,
		WorkerDailyTokenLimit:   it.WorkerDailyTokenLimit,
		ReviewerDailyTokenLimit: rec.ReviewerDailyTokenLimit,
		MinQuotaRemaining:       rec.MinQuotaRemaining,
		AgentMinQuotaRemaining:  agentMin,
		UpdatedAt:               rec.UpdatedAt,
	}, nil
}

// BindUsageTopic associates a managed topic (e.g. manager primary topic) with an iteration and usage scope.
func (m *Manager) BindUsageTopic(ctx context.Context, topicID, iterationID string, scope domain.UsageScope) error {
	return m.store.BindUsageTopic(ctx, topicID, iterationID, scope)
}

// RecordTurnUsage records one turn's reported or missing token usage idempotently.
// Missing usage is recorded explicitly as "unknown" (never coerced to 0 in usage_ledger).
func (m *Manager) RecordTurnUsage(ctx context.Context, in TurnUsageInput) (TurnUsageResult, error) {
	iterID := strings.TrimSpace(in.IterationID)
	if iterID == "" {
		return TurnUsageResult{}, fmt.Errorf("%w: iterationId is required", ErrInvalidInput)
	}
	if !in.Scope.Valid() {
		return TurnUsageResult{}, fmt.Errorf("%w: invalid scope %q", ErrInvalidInput, in.Scope)
	}
	idemKey := strings.TrimSpace(in.IdempotencyKey)
	if idemKey == "" {
		if strings.TrimSpace(in.TopicID) != "" && strings.TrimSpace(in.TurnID) != "" {
			idemKey = fmt.Sprintf("turn:%s:%s", strings.TrimSpace(in.TopicID), strings.TrimSpace(in.TurnID))
		} else {
			return TurnUsageResult{}, fmt.Errorf("%w: idempotencyKey (or topicId + turnId) is required", ErrInvalidInput)
		}
	}

	cfg, err := m.GetConfig(ctx, iterID)
	if err != nil {
		return TurnUsageResult{}, err
	}
	loc, _, err := ValidateTimezone(cfg.Timezone)
	if err != nil {
		loc = time.UTC
	}

	occurred := m.now()
	if in.OccurredAt > 0 {
		occurred = time.UnixMilli(in.OccurredAt).UTC()
	}
	dayKey := LocalDayKey(occurred, loc)

	rep := store.TurnUsageReport{
		IterationID:    iterID,
		Scope:          in.Scope,
		TaskID:         strings.TrimSpace(in.TaskID),
		AttemptNo:      in.AttemptNo,
		TopicID:        strings.TrimSpace(in.TopicID),
		TurnID:         strings.TrimSpace(in.TurnID),
		AgentID:        strings.TrimSpace(in.AgentID),
		DayKey:         dayKey,
		IdempotencyKey: idemKey,
		RecordedAt:     occurred.UnixMilli(),
	}

	var warning string
	if in.Usage == nil || in.Usage.Tokens == nil {
		rep.UsageStatus = UsageStatusUnknown
		warning = "turn usage unavailable from gateway/harness; recorded as unknown (not 0)"
	} else {
		tok := in.Usage.Tokens
		rep.InputTokens = int64(tok.Input)
		rep.OutputTokens = int64(tok.Output)
		rep.CacheReadTokens = int64(tok.CacheRead)
		rep.CacheWriteTokens = int64(tok.CacheWrite)
		rep.TotalTokens = int64(tok.Total)
		if rep.TotalTokens == 0 {
			rep.TotalTokens = rep.InputTokens + rep.OutputTokens + rep.CacheReadTokens + rep.CacheWriteTokens
		}
		rep.TokensShort = in.Usage.TokensShort
		if in.Usage.TokensShort {
			rep.UsageStatus = UsageStatusPartial
			warning = "turn usage reported as partial/short by harness"
		} else {
			rep.UsageStatus = UsageStatusKnown
		}
	}

	replayed, err := m.store.RecordTurnUsage(ctx, rep)
	if err != nil {
		return TurnUsageResult{}, err
	}

	if !replayed && rep.UsageStatus == UsageStatusUnknown {
		payload, _ := json.Marshal(map[string]any{
			"scope":   rep.Scope,
			"dayKey":  dayKey,
			"topicId": rep.TopicID,
			"turnId":  rep.TurnID,
			"agentId": rep.AgentID,
			"status":  UsageStatusUnknown,
		})
		_, _ = m.store.AppendEvent(ctx, domain.Event{
			EventID:     "limits-usage-unknown:" + idemKey,
			IterationID: iterID,
			TaskID:      rep.TaskID,
			AttemptNo:   rep.AttemptNo,
			Kind:        "limits.usage_unknown",
			Actor:       "plugin:iteration",
			PayloadJSON: string(payload),
			CreatedAt:   occurred.UnixMilli(),
		})
	}

	return TurnUsageResult{
		IterationID:    iterID,
		Scope:          in.Scope,
		DayKey:         dayKey,
		UsageStatus:    rep.UsageStatus,
		TotalTokens:    rep.TotalTokens,
		IdempotencyKey: idemKey,
		Replayed:       replayed,
		Warning:        warning,
	}, nil
}

// HandleTopicTurnEnded captures usage from gateway.topics topic.turn.ended events for worker,
// reviewer, and manager topics.
func (m *Manager) HandleTopicTurnEnded(ctx context.Context, turn gatewayplugin.TopicTurnRecord) (bool, error) {
	topicID := strings.TrimSpace(turn.TopicID)
	turnID := strings.TrimSpace(turn.TurnID)
	if topicID == "" || turnID == "" {
		return false, nil
	}
	target, found, err := m.store.ResolveTopicUsageTarget(ctx, topicID)
	if err != nil || !found {
		return false, err
	}
	agentID := strings.TrimSpace(turn.AgentID)
	if agentID == "" {
		agentID = target.AgentID
	}
	occurredAt := turn.EndedAt
	if occurredAt <= 0 {
		occurredAt = m.now().UnixMilli()
	}
	_, err = m.RecordTurnUsage(ctx, TurnUsageInput{
		IterationID:    target.IterationID,
		Scope:          target.Scope,
		TaskID:         target.TaskID,
		AttemptNo:      target.AttemptNo,
		TopicID:        topicID,
		TurnID:         turnID,
		AgentID:        agentID,
		IdempotencyKey: fmt.Sprintf("turn:%s:%s", topicID, turnID),
		OccurredAt:     occurredAt,
		Usage:          turn.Usage,
	})
	if err != nil {
		return false, err
	}
	return true, nil
}

// CheckManagerBudget checks whether the manager agent is allowed to run under its separate daily token limit.
func (m *Manager) CheckManagerBudget(ctx context.Context, iterationID string) (ManagerBudgetDecision, error) {
	cfg, err := m.GetConfig(ctx, iterationID)
	if err != nil {
		return ManagerBudgetDecision{}, err
	}
	loc, _, err := ValidateTimezone(cfg.Timezone)
	if err != nil {
		return ManagerBudgetDecision{}, err
	}
	now := m.now()
	dayKey := LocalDayKey(now, loc)
	usageReport, err := m.buildDailyUsageReport(ctx, cfg, dayKey)
	if err != nil {
		return ManagerBudgetDecision{}, err
	}

	mgr := usageReport.Manager
	dec := ManagerBudgetDecision{
		IterationID: cfg.IterationID,
		DayKey:      dayKey,
		Allowed:     true,
		UsedTokens:  mgr.KnownTokens,
		DailyLimit:  cfg.ManagerDailyTokenLimit,
		UsageStatus: mgr.UsageStatus,
		Warning:     mgr.Warning,
	}
	if cfg.ManagerDailyTokenLimit > 0 && mgr.KnownTokens >= cfg.ManagerDailyTokenLimit {
		dec.Allowed = false
		dec.Code = CodeManagerTokenLimit
		dec.Reason = fmt.Sprintf("manager daily token budget reached (%d/%d on %s)", mgr.KnownTokens, cfg.ManagerDailyTokenLimit, dayKey)
		nextAt := NextLocalMidnight(now, loc).UnixMilli()
		if cfg.DeadlineAt == 0 || nextAt < cfg.DeadlineAt {
			dec.NextRunnableAt = nextAt
		}
		m.recordBudgetExceededEvent(ctx, cfg.IterationID, domain.UsageScopeManager, dayKey, mgr.KnownTokens, cfg.ManagerDailyTokenLimit, dec.NextRunnableAt, now.UnixMilli())
	}
	return dec, nil
}

// Status computes the complete I31/I32 status snapshot for an iteration at the current clock time.
func (m *Manager) Status(ctx context.Context, iterationID string) (Status, error) {
	cfg, err := m.GetConfig(ctx, iterationID)
	if err != nil {
		return Status{}, err
	}
	it, err := m.store.GetIteration(ctx, cfg.IterationID)
	if err != nil {
		return Status{}, err
	}
	humanPaused := it.Status == domain.IterationPausedScheduling || it.Status == domain.IterationPausedImmediate
	loc, _, err := ValidateTimezone(cfg.Timezone)
	if err != nil {
		return Status{}, err
	}
	now := m.now()
	nowMs := now.UnixMilli()
	dayKey := LocalDayKey(now, loc)

	usedTasks, err := m.store.CountIterationUsedTasks(ctx, cfg.IterationID)
	if err != nil {
		return Status{}, err
	}
	usageReport, err := m.buildDailyUsageReport(ctx, cfg, dayKey)
	if err != nil {
		return Status{}, err
	}

	inWin := InWindows(now, cfg.Windows, loc)
	eval := evaluateIterationLimits(cfg, loc, now, usedTasks, usageReport)

	agents, err := m.evaluateCandidateQuotas(ctx, cfg, nowMs)
	if err != nil {
		return Status{}, err
	}

	return Status{
		IterationID:     cfg.IterationID,
		IterationStatus: it.Status,
		HumanPaused:     humanPaused,
		Timezone:        cfg.Timezone,
		DayKey:          dayKey,
		EvaluatedAt:     nowMs,
		Allowed:         eval.allowed,
		BlockCode:       eval.code,
		BlockReason:     eval.reason,
		NextRunnableAt:  eval.nextRunnableAt,
		InTimeWindow:    inWin,
		DeadlineAt:      cfg.DeadlineAt,
		UsedTasks:       usedTasks,
		MaxTasks:        cfg.MaxTasks,
		Usage:           usageReport,
		Agents:          agents,
	}, nil
}

type iterEvalResult struct {
	allowed        bool
	code           string
	reason         string
	nextRunnableAt int64
}

func evaluateIterationLimits(
	cfg Config,
	loc *time.Location,
	now time.Time,
	usedTasks int,
	usage DailyUsageReport,
) iterEvalResult {
	nowMs := now.UnixMilli()

	if cfg.DeadlineAt > 0 && nowMs >= cfg.DeadlineAt {
		return iterEvalResult{
			allowed: false,
			code:    CodeDeadlineReached,
			reason:  fmt.Sprintf("iteration deadline reached at %s", time.UnixMilli(cfg.DeadlineAt).In(loc).Format(time.RFC3339)),
		}
	}

	if cfg.MaxTasks > 0 && usedTasks >= cfg.MaxTasks {
		return iterEvalResult{
			allowed: false,
			code:    CodeTaskLimitReached,
			reason:  fmt.Sprintf("iteration task limit reached (%d/%d)", usedTasks, cfg.MaxTasks),
		}
	}

	if len(cfg.Windows) > 0 && !InWindows(now, cfg.Windows, loc) {
		var nextMs int64
		if nextOpen, ok := NextWindowOpen(now, cfg.Windows, loc); ok {
			cand := nextOpen.UnixMilli()
			if cfg.DeadlineAt == 0 || cand < cfg.DeadlineAt {
				nextMs = cand
			}
		}
		return iterEvalResult{
			allowed:        false,
			code:           CodeOutsideTimeWindow,
			reason:         fmt.Sprintf("outside configured run time window (%s)", cfg.Timezone),
			nextRunnableAt: nextMs,
		}
	}

	if cfg.WorkerDailyTokenLimit > 0 && usage.ExecutionTotalTokens >= cfg.WorkerDailyTokenLimit {
		nextCycle := NextLocalMidnight(now, loc)
		if len(cfg.Windows) > 0 && !InWindows(nextCycle, cfg.Windows, loc) {
			if nextOpen, ok := NextWindowOpen(nextCycle, cfg.Windows, loc); ok {
				nextCycle = nextOpen
			}
		}
		var nextMs int64
		cand := nextCycle.UnixMilli()
		if cfg.DeadlineAt == 0 || cand < cfg.DeadlineAt {
			nextMs = cand
		}
		return iterEvalResult{
			allowed:        false,
			code:           CodeDailyTokenLimit,
			reason:         fmt.Sprintf("daily execution token budget reached (%d/%d on %s)", usage.ExecutionTotalTokens, cfg.WorkerDailyTokenLimit, usage.DayKey),
			nextRunnableAt: nextMs,
		}
	}

	return iterEvalResult{allowed: true}
}

func (m *Manager) buildDailyUsageReport(ctx context.Context, cfg Config, dayKey string) (DailyUsageReport, error) {
	raw, err := m.store.SummarizeDailyUsage(ctx, cfg.IterationID, dayKey)
	if err != nil {
		return DailyUsageReport{}, err
	}

	mgr := buildScopeSummary(raw[domain.UsageScopeManager], cfg.ManagerDailyTokenLimit)
	wrk := buildScopeSummary(raw[domain.UsageScopeWorker], 0)
	rev := buildScopeSummary(raw[domain.UsageScopeReviewer], cfg.ReviewerDailyTokenLimit)

	execTotal := wrk.KnownTokens + rev.KnownTokens
	execExceeded := cfg.WorkerDailyTokenLimit > 0 && execTotal >= cfg.WorkerDailyTokenLimit
	if cfg.WorkerDailyTokenLimit > 0 {
		wrk.DailyLimit = cfg.WorkerDailyTokenLimit
		wrk.Exceeded = execExceeded
	}

	totalUnknown := mgr.UnknownUsageTurns + wrk.UnknownUsageTurns + rev.UnknownUsageTurns
	totalPartial := mgr.PartialUsageTurns + wrk.PartialUsageTurns + rev.PartialUsageTurns
	hasUnknown := totalUnknown > 0 || totalPartial > 0
	var unknownWarn string
	if totalUnknown > 0 && totalPartial > 0 {
		unknownWarn = fmt.Sprintf("%d turn(s) have unknown token usage and %d turn(s) have partial usage; unknown turns are not counted as 0", totalUnknown, totalPartial)
	} else if totalUnknown > 0 {
		unknownWarn = fmt.Sprintf("%d turn(s) have unknown token usage; unknown turns are not counted as 0", totalUnknown)
	} else if totalPartial > 0 {
		unknownWarn = fmt.Sprintf("%d turn(s) have partial/short token usage", totalPartial)
	}

	return DailyUsageReport{
		DayKey:               dayKey,
		Manager:              mgr,
		Worker:               wrk,
		Reviewer:             rev,
		ExecutionTotalTokens: execTotal,
		ExecutionDailyLimit:  cfg.WorkerDailyTokenLimit,
		ExecutionExceeded:    execExceeded,
		HasUnknownUsage:      hasUnknown,
		UnknownUsageWarning:  unknownWarn,
	}, nil
}

func buildScopeSummary(u store.ScopeDailyUsage, limit int64) ScopeUsageSummary {
	status := UsageStatusNone
	var warning string
	switch {
	case u.UnknownUsageTurns > 0 && u.ReportedTurns == 0 && u.TotalTokens == 0:
		status = UsageStatusUnknown
		warning = fmt.Sprintf("%d turn(s) reported unknown usage (not 0)", u.UnknownUsageTurns)
	case u.UnknownUsageTurns > 0 || u.PartialUsageTurns > 0:
		status = UsageStatusPartial
		warning = fmt.Sprintf("%d unknown and %d partial usage turn(s)", u.UnknownUsageTurns, u.PartialUsageTurns)
	case u.ReportedTurns > 0 || u.TotalTokens > 0:
		status = UsageStatusKnown
	}
	return ScopeUsageSummary{
		Scope:             u.Scope,
		KnownTokens:       u.TotalTokens,
		InputTokens:       u.InputTokens,
		OutputTokens:      u.OutputTokens,
		ReportedTurns:     u.ReportedTurns,
		UnknownUsageTurns: u.UnknownUsageTurns,
		PartialUsageTurns: u.PartialUsageTurns,
		UsageStatus:       status,
		DailyLimit:        limit,
		Exceeded:          limit > 0 && u.TotalTokens >= limit,
		Warning:           warning,
	}
}

// DispatchGate returns a scheduler.DispatchGate enforcing I31 (iteration scope) and I32
// (iteration daily token budget + candidate quota protection).
func (m *Manager) DispatchGate() scheduler.DispatchGate {
	return scheduler.NewGateFunc(GateName, m.checkDispatchGate)
}

func (m *Manager) checkDispatchGate(ctx context.Context, gctx scheduler.DispatchGateContext) (scheduler.GateDecision, error) {
	if gctx.Iteration.Status != domain.IterationRunning {
		return scheduler.AllowDecision(), nil
	}
	now := gctx.Now
	if now.IsZero() {
		now = m.now()
	}
	now = now.UTC()

	rec, exists, err := m.store.GetRunLimits(ctx, gctx.Iteration.ID)
	if err != nil {
		return scheduler.GateDecision{}, err
	}
	if !exists && gctx.Iteration.WorkerDailyTokenLimit == 0 && gctx.Iteration.ManagerDailyTokenLimit == 0 {
		// Still check gateway quota_exhausted for candidates if health provider is wired.
		if gctx.Task != nil && gctx.Candidate != nil {
			return m.checkCandidateQuota(ctx, Config{IterationID: gctx.Iteration.ID}, gctx.Candidate.AgentID, now)
		}
		return scheduler.AllowDecision(), nil
	}

	cfg, err := configFromRecord(gctx.Iteration, rec)
	if err != nil {
		return scheduler.GateDecision{}, err
	}

	// Candidate-scope check: per-agent quota protection.
	if gctx.Task != nil && gctx.Candidate != nil {
		return m.checkCandidateQuota(ctx, cfg, gctx.Candidate.AgentID, now)
	}
	// Task-scope check: enforce maxTasks within a multi-slot Wake batch.
	if gctx.Task != nil {
		if cfg.MaxTasks > 0 {
			usedTasks, err := m.store.CountIterationUsedTasks(ctx, gctx.Iteration.ID)
			if err != nil {
				return scheduler.GateDecision{}, err
			}
			activeClaims, err := m.store.ListActiveDispatchClaims(ctx, gctx.Iteration.ID)
			if err != nil {
				return scheduler.GateDecision{}, err
			}
			plannedInBatch := gctx.ActiveClaims - len(activeClaims)
			if plannedInBatch < 0 {
				plannedInBatch = 0
			}
			if usedTasks+plannedInBatch >= cfg.MaxTasks {
				reason := fmt.Sprintf("iteration task limit reached (%d/%d)", usedTasks+plannedInBatch, cfg.MaxTasks)
				return scheduler.DenyIteration(CodeTaskLimitReached, reason), nil
			}
		}
		return scheduler.AllowDecision(), nil
	}

	// Iteration-scope check: deadline, max tasks, time window, daily execution token budget.
	loc, _, err := ValidateTimezone(cfg.Timezone)
	if err != nil {
		return scheduler.GateDecision{}, err
	}
	usedTasks, err := m.store.CountIterationUsedTasks(ctx, gctx.Iteration.ID)
	if err != nil {
		return scheduler.GateDecision{}, err
	}
	dayKey := LocalDayKey(now, loc)
	usageReport, err := m.buildDailyUsageReport(ctx, cfg, dayKey)
	if err != nil {
		return scheduler.GateDecision{}, err
	}

	eval := evaluateIterationLimits(cfg, loc, now, usedTasks, usageReport)
	if !eval.allowed {
		_ = m.WakeWhenAllowed(ctx, gctx.Iteration.ID, eval.nextRunnableAt, eval.code, eval.reason)
		m.recordIterationBlockEvent(ctx, gctx.Iteration.ID, eval, usageReport, now.UnixMilli())
		return scheduler.DenyIteration(eval.code, eval.reason), nil
	}

	_ = m.WakeWhenAllowed(ctx, gctx.Iteration.ID, 0, "", "")
	return scheduler.AllowDecision(), nil
}

func (m *Manager) checkCandidateQuota(ctx context.Context, cfg Config, agentID string, now time.Time) (scheduler.GateDecision, error) {
	agentID = strings.TrimSpace(agentID)
	if agentID == "" {
		return scheduler.AllowDecision(), nil
	}
	rec := m.fetchAgentHealth(ctx, agentID)
	threshold := cfg.ThresholdForAgent(agentID)
	nowMs := now.UnixMilli()
	obs, denyCode, snap := EvaluateAgentHealth(agentID, rec, threshold, nowMs)
	if obs.Available || denyCode == "" {
		return scheduler.AllowDecision(), nil
	}

	if denyCode == CodeQuotaExhausted || denyCode == CodeQuotaBelowThreshold {
		m.recordQuotaProtectedEvent(ctx, cfg.IterationID, snap, denyCode, nowMs)
	}

	resumeAt := obs.CooldownUntil
	if snap.ResetsAt != nil && *snap.ResetsAt > nowMs && (resumeAt == 0 || *snap.ResetsAt < resumeAt) {
		resumeAt = *snap.ResetsAt
	}
	if resumeAt > nowMs && (cfg.DeadlineAt == 0 || resumeAt < cfg.DeadlineAt) {
		_ = m.armOrCancelResumeTrigger(ctx, cfg.IterationID, resumeAt, denyCode)
	}
	reason := obs.Reason
	if reason == "" {
		reason = denyCode
	}
	return scheduler.DenyCandidate(denyCode, reason), nil
}

// CheckAgent implements recovery.HealthProbe using G1 agents.health and cached gateway.agents events.
// Unknown readings are treated as available; low quota or offline hosts mark the candidate unavailable
// so failover switches to the next priority candidate proactively.
func (m *Manager) CheckAgent(ctx context.Context, agentID string) (recovery.HealthObservation, bool, error) {
	agentID = strings.TrimSpace(agentID)
	if agentID == "" {
		return recovery.HealthObservation{
			AgentID:   agentID,
			Available: true,
			Status:    string(roles.AgentAvailable),
			Reason:    "unknown_treated_as_available",
		}, false, nil
	}
	rec := m.fetchAgentHealth(ctx, agentID)
	if rec == nil && m.health == nil {
		return recovery.HealthObservation{
			AgentID:   agentID,
			Available: true,
			Status:    string(roles.AgentAvailable),
			Reason:    "unknown_treated_as_available",
		}, false, nil
	}
	threshold := m.strictestThresholdForAgent(ctx, agentID)
	obs, _, _ := EvaluateAgentHealth(agentID, rec, threshold, m.now().UnixMilli())
	return obs, true, nil
}

func (m *Manager) strictestThresholdForAgent(ctx context.Context, agentID string) float64 {
	if m.store == nil {
		return 0
	}
	ids, err := m.store.ListRunningIterationIDs(ctx)
	if err != nil {
		return 0
	}
	var maxThreshold float64
	for _, iterID := range ids {
		cfg, err := m.GetConfig(ctx, iterID)
		if err != nil {
			continue
		}
		if t := cfg.ThresholdForAgent(agentID); t > maxThreshold {
			maxThreshold = t
		}
	}
	return maxThreshold
}

func (m *Manager) fetchAgentHealth(ctx context.Context, agentID string) *gatewayplugin.AgentHealthRecord {
	if m.health != nil {
		records, err := m.health.GetAgentsHealth(ctx, []string{agentID})
		if err == nil {
			m.cacheMu.Lock()
			for _, r := range records {
				m.healthCache[r.AgentID] = r
			}
			m.cacheMu.Unlock()
			for i := range records {
				if records[i].AgentID == agentID {
					r := records[i]
					return &r
				}
			}
			return nil
		}
	}
	m.cacheMu.RLock()
	defer m.cacheMu.RUnlock()
	if cached, ok := m.healthCache[agentID]; ok {
		r := cached
		return &r
	}
	return nil
}

func (m *Manager) evaluateCandidateQuotas(ctx context.Context, cfg Config, nowMs int64) ([]AgentQuotaSnapshot, error) {
	seen := make(map[string]struct{})
	cands, err := m.store.ListRoleCandidates(ctx, cfg.IterationID)
	if err != nil {
		return nil, err
	}
	for _, c := range cands {
		seen[c.AgentID] = struct{}{}
	}
	for id := range cfg.AgentMinQuotaRemaining {
		seen[id] = struct{}{}
	}
	if len(seen) == 0 {
		return nil, nil
	}

	ids := make([]string, 0, len(seen))
	for id := range seen {
		ids = append(ids, id)
	}
	sort.Strings(ids)

	byID := make(map[string]gatewayplugin.AgentHealthRecord, len(ids))
	if m.health != nil {
		if records, err := m.health.GetAgentsHealth(ctx, ids); err == nil {
			m.cacheMu.Lock()
			for _, r := range records {
				m.healthCache[r.AgentID] = r
				byID[r.AgentID] = r
			}
			m.cacheMu.Unlock()
		}
	}
	m.cacheMu.RLock()
	for _, id := range ids {
		if _, ok := byID[id]; !ok {
			if cached, ok := m.healthCache[id]; ok {
				byID[id] = cached
			}
		}
	}
	m.cacheMu.RUnlock()

	out := make([]AgentQuotaSnapshot, 0, len(ids))
	for _, id := range ids {
		var recPtr *gatewayplugin.AgentHealthRecord
		if rec, ok := byID[id]; ok {
			r := rec
			recPtr = &r
		}
		out = append(out, EvaluateAgentQuota(id, recPtr, cfg.ThresholdForAgent(id), nowMs))
	}
	return out, nil
}

// HandleAgentHealthEvent updates cached agent health from gateway.agents events and wakes
// running iterations when an agent's quota or availability recovers.
func (m *Manager) HandleAgentHealthEvent(ctx context.Context, ev gatewayplugin.PluginEvent) (bool, error) {
	if ev.Source != "" && ev.Source != gatewayplugin.EventSourceGatewayAgents {
		return false, nil
	}

	var rec gatewayplugin.AgentHealthRecord
	switch ev.Type {
	case gatewayplugin.EventAgentAvailabilityChanged:
		var data gatewayplugin.AgentAvailabilityChangedEventData
		if err := json.Unmarshal(ev.Data, &data); err != nil {
			return false, nil
		}
		rec = data.Agent
		if rec.AgentID == "" {
			rec.AgentID = data.AgentID
		}
	case gatewayplugin.EventAgentQuotaChanged:
		var data gatewayplugin.AgentQuotaChangedEventData
		if err := json.Unmarshal(ev.Data, &data); err != nil {
			return false, nil
		}
		rec = data.Agent
		if rec.AgentID == "" {
			rec.AgentID = data.AgentID
		}
	default:
		return false, nil
	}
	if rec.AgentID == "" {
		return false, nil
	}

	m.cacheMu.Lock()
	m.healthCache[rec.AgentID] = rec
	m.cacheMu.Unlock()

	nowMs := m.now().UnixMilli()
	baseObs, _, _ := EvaluateAgentHealth(rec.AgentID, &rec, 0, nowMs)

	if !baseObs.Available {
		if m.recovery != nil {
			_, _ = m.recovery.RecordAgentHealth(ctx, baseObs)
		}
		return true, nil
	}

	// Agent is available (or unknown, which is treated as available): clear local cooldown and
	// immediately resume waiting recovery tasks and queued scheduler tasks without waiting for low-frequency ticks.
	if m.recovery != nil {
		_, _ = m.recovery.RecordAgentHealth(ctx, recovery.HealthObservation{
			AgentID:   rec.AgentID,
			Available: true,
			Status:    string(roles.AgentAvailable),
			Reason:    "gateway_event_recovered",
		})
	}

	ids, err := m.store.ListRunningIterationIDs(ctx)
	if err != nil {
		return true, nil
	}
	for _, iterID := range ids {
		cfg, cfgErr := m.GetConfig(ctx, iterID)
		if cfgErr == nil {
			iterObs, _, _ := EvaluateAgentHealth(rec.AgentID, &rec, cfg.ThresholdForAgent(rec.AgentID), nowMs)
			if !iterObs.Available {
				continue
			}
		}
		if m.recovery != nil {
			var approved map[string]struct{}
			if dcfg, ok, dErr := m.store.GetDispatchConfig(ctx, iterID); dErr == nil && ok && dcfg.HasApprovedAgents {
				approved = make(map[string]struct{}, len(dcfg.ApprovedAgents))
				for _, a := range dcfg.ApprovedAgents {
					if trimmed := strings.TrimSpace(a); trimmed != "" {
						approved[trimmed] = struct{}{}
					}
				}
			}
			_, _ = m.recovery.TickRecovery(ctx, iterID, approved)
		}
		if m.waker != nil {
			_, _ = m.waker.Wake(ctx, scheduler.WakeRequest{
				IterationID: iterID,
				Reason:      "agent_health_recovered:" + rec.AgentID,
				Actor:       "plugin:iteration",
			})
		}
	}
	return true, nil
}

// HandleTriggerFired resumes scheduling automatically when a limits:resume:<iterationId> trigger fires.
func (m *Manager) HandleTriggerFired(ctx context.Context, data gatewayplugin.TriggerFiredEventData) (bool, error) {
	if !strings.HasPrefix(data.Key, ResumeTriggerPrefix) {
		return false, nil
	}
	iterID := strings.TrimPrefix(data.Key, ResumeTriggerPrefix)
	if iterID == "" {
		return false, nil
	}
	it, err := m.store.GetIteration(ctx, iterID)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			return true, nil
		}
		return true, err
	}
	// Never wake a human-paused or non-running iteration when a time-window or daily-reset trigger fires.
	if it.Status != domain.IterationRunning {
		return true, nil
	}
	if m.waker == nil {
		return true, nil
	}
	_, err = m.waker.Wake(ctx, scheduler.WakeRequest{
		IterationID: iterID,
		Reason:      "limits_resume",
		Actor:       "plugin:iteration",
	})
	if err != nil {
		return true, err
	}
	return true, nil
}

// ReconcileTriggers re-arms or clears resume triggers for all running iterations after restart.
func (m *Manager) ReconcileTriggers(ctx context.Context) error {
	ids, err := m.store.ListRunningIterationIDs(ctx)
	if err != nil {
		return err
	}
	now := m.now()
	for _, iterID := range ids {
		it, err := m.store.GetIteration(ctx, iterID)
		if err != nil {
			continue
		}
		cfg, err := m.GetConfig(ctx, iterID)
		if err != nil {
			continue
		}
		_ = m.syncIterationTrigger(ctx, it, cfg, now)
	}
	return nil
}

func (m *Manager) syncIterationTrigger(ctx context.Context, it domain.Iteration, cfg Config, now time.Time) error {
	loc, _, err := ValidateTimezone(cfg.Timezone)
	if err != nil {
		return err
	}
	usedTasks, err := m.store.CountIterationUsedTasks(ctx, it.ID)
	if err != nil {
		return err
	}
	usageReport, err := m.buildDailyUsageReport(ctx, cfg, LocalDayKey(now, loc))
	if err != nil {
		return err
	}
	eval := evaluateIterationLimits(cfg, loc, now, usedTasks, usageReport)
	if !eval.allowed {
		_ = m.store.UpdateRunLimitsBlockState(ctx, it.ID, eval.nextRunnableAt, eval.code, eval.reason)
		return m.armOrCancelResumeTrigger(ctx, it.ID, eval.nextRunnableAt, eval.code)
	}
	_ = m.store.UpdateRunLimitsBlockState(ctx, it.ID, 0, "", "")
	return m.armOrCancelResumeTrigger(ctx, it.ID, 0, "")
}

// WakeWhenAllowed has the iteration wakened at the moment what keeps it from starting anything ends; the sweep would
// only come to it some time after. Without a code nothing keeps it. Asking again for the same costs nothing.
func (m *Manager) WakeWhenAllowed(ctx context.Context, iterationID string, nextRunnableAt int64, code, reason string) error {
	if rec, _, err := m.store.GetRunLimits(ctx, iterationID); err == nil && rec.NextRunnableAt == nextRunnableAt && rec.LastBlockCode == code {
		return nil
	}
	if err := m.armOrCancelResumeTrigger(ctx, iterationID, nextRunnableAt, code); err != nil {
		return err
	}
	return m.store.UpdateRunLimitsBlockState(ctx, iterationID, nextRunnableAt, code, reason)
}

func (m *Manager) armOrCancelResumeTrigger(ctx context.Context, iterationID string, nextRunnableAt int64, reason string) error {
	if m.triggers == nil {
		return nil
	}
	key := ResumeTriggerPrefix + iterationID
	if nextRunnableAt <= 0 {
		return m.triggers.CancelResume(ctx, key)
	}
	return m.triggers.ScheduleResume(ctx, key, time.UnixMilli(nextRunnableAt).UTC(), map[string]any{
		"iterationId": iterationID,
		"reason":      reason,
	})
}

func (m *Manager) recordIterationBlockEvent(ctx context.Context, iterID string, eval iterEvalResult, usage DailyUsageReport, nowMs int64) {
	switch eval.code {
	case CodeDailyTokenLimit:
		m.recordBudgetExceededEvent(ctx, iterID, domain.UsageScopeWorker, usage.DayKey, usage.ExecutionTotalTokens, usage.ExecutionDailyLimit, eval.nextRunnableAt, nowMs)
	case CodeDeadlineReached, CodeTaskLimitReached, CodeOutsideTimeWindow:
		evID := fmt.Sprintf("limits-%s:%s:%s:%d", eval.code, iterID, usage.DayKey, eval.nextRunnableAt)
		payload, _ := json.Marshal(map[string]any{
			"code":           eval.code,
			"reason":         eval.reason,
			"nextRunnableAt": eval.nextRunnableAt,
		})
		_, _ = m.store.AppendEvent(ctx, domain.Event{
			EventID:     evID,
			IterationID: iterID,
			Kind:        "limits." + eval.code,
			Actor:       "plugin:iteration",
			PayloadJSON: string(payload),
			CreatedAt:   nowMs,
		})
	}
}

func (m *Manager) recordBudgetExceededEvent(ctx context.Context, iterID string, scope domain.UsageScope, dayKey string, used, limit, nextAt, nowMs int64) {
	payload, _ := json.Marshal(map[string]any{
		"scope":          scope,
		"dayKey":         dayKey,
		"usedTokens":     used,
		"dailyLimit":     limit,
		"nextRunnableAt": nextAt,
	})
	_, _ = m.store.AppendEvent(ctx, domain.Event{
		EventID:     fmt.Sprintf("limits-budget:%s:%s:%s", iterID, scope, dayKey),
		IterationID: iterID,
		Kind:        "limits.budget_exceeded",
		Actor:       "plugin:iteration",
		PayloadJSON: string(payload),
		CreatedAt:   nowMs,
	})
}

func (m *Manager) recordQuotaProtectedEvent(ctx context.Context, iterID string, snap AgentQuotaSnapshot, code string, nowMs int64) {
	var resetsAt int64
	if snap.ResetsAt != nil {
		resetsAt = *snap.ResetsAt
	}
	payload, _ := json.Marshal(map[string]any{
		"agentId":      snap.AgentID,
		"code":         code,
		"quotaStatus":  snap.QuotaStatus,
		"minRemaining": snap.MinRemaining,
		"threshold":    snap.Threshold,
		"resetsAt":     resetsAt,
		"note":         snap.Note,
	})
	_, _ = m.store.AppendEvent(ctx, domain.Event{
		EventID:     fmt.Sprintf("limits-quota:%s:%s:%s:%d", iterID, snap.AgentID, code, resetsAt),
		IterationID: iterID,
		Kind:        "limits.quota_protected",
		Actor:       "plugin:iteration",
		PayloadJSON: string(payload),
		CreatedAt:   nowMs,
	})
}
