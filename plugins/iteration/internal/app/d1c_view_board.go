package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/acceptance"
	"github.com/noir017/fleetherd/plugins/iteration/internal/dag"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/lifecycle"
	"github.com/noir017/fleetherd/plugins/iteration/internal/limits"
	"github.com/noir017/fleetherd/plugins/iteration/internal/reconcile"
	"github.com/noir017/fleetherd/plugins/iteration/internal/roles"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func init() {
	registerModule("d1c_view_board", registerD1cViewBoard)
}

func registerD1cViewBoard(r *Registry, a *App) {
	r.RegisterViewMethod("ui.iteration.board", a.handleViewIterationBoard)
	r.RegisterViewMethod("ui.iteration.lifecycle.confirm.cancel", a.handleViewLifecycleConfirmCancel)
	r.RegisterViewMethod("ui.iteration.lifecycle.confirm.request", a.handleViewLifecycleConfirmRequest)
	r.RegisterViewMethod("ui.iteration.lifecycle.delete", a.handleViewLifecycleDelete)
	r.RegisterViewMethod("ui.iteration.lifecycle.pause-immediate", a.handleViewLifecyclePauseImmediate)
	r.RegisterViewMethod("ui.iteration.lifecycle.pause-scheduling", a.handleViewLifecyclePauseScheduling)
	r.RegisterViewMethod("ui.iteration.lifecycle.resume", a.handleViewLifecycleResume)
	r.RegisterViewMethod("ui.iteration.lifecycle.terminate", a.handleViewLifecycleTerminate)
	r.RegisterViewMethod("ui.iteration.task.accept", a.handleViewTaskAccept)
	r.RegisterViewMethod("ui.iteration.task.detail", a.handleViewTaskDetail)
	r.RegisterViewMethod("ui.iteration.task.mark-confirm", a.handleViewTaskMarkConfirm)
	r.RegisterViewMethod("ui.iteration.task.priority", a.handleViewTaskPriority)
	r.RegisterViewMethod("ui.iteration.task.reject", a.handleViewTaskReject)
	r.RegisterViewMethod("ui.iteration.task.reopen", a.handleViewTaskReopen)
	r.RegisterViewMethod("ui.iteration.task.skip", a.handleViewTaskSkip)
}

type boardColumnID string

const (
	boardColWaitingHuman boardColumnID = "waiting_human"
	boardColRunning      boardColumnID = "running"
	boardColVerifying    boardColumnID = "verifying"
	boardColQueued       boardColumnID = "queued"
	boardColBlocked      boardColumnID = "blocked"
	boardColDone         boardColumnID = "done"
)

var boardColumnOrder = []boardColumnID{
	boardColWaitingHuman,
	boardColRunning,
	boardColVerifying,
	boardColQueued,
	boardColBlocked,
	boardColDone,
}

// classifyTaskBoardColumn puts a task where the person looks for it. waits is whether it is waiting for them: a result
// that is being landed reads pending_accept too.
func classifyTaskBoardColumn(status domain.TaskStatus, waits bool) boardColumnID {
	switch status {
	case domain.TaskPendingApproval:
		return boardColWaitingHuman
	case domain.TaskPendingAccept:
		if !waits {
			return boardColVerifying
		}
		return boardColWaitingHuman
	case domain.TaskRunning:
		return boardColRunning
	case domain.TaskVerifying:
		return boardColVerifying
	case domain.TaskQueued, domain.TaskReopened:
		return boardColQueued
	case domain.TaskBlocked, domain.TaskFailed:
		return boardColBlocked
	case domain.TaskAccepted, domain.TaskSkipped, domain.TaskCancelled:
		return boardColDone
	default:
		return boardColQueued
	}
}

type boardLimitNotice struct {
	Kind     string   `json:"kind"` // paused_scheduling | paused_immediate | schedule_window | daily_token_limit | agent_quota | all_agents_unavailable
	Reason   string   `json:"reason,omitempty"`
	ResumeAt int64    `json:"resumeAt,omitempty"`
	Agents   []string `json:"agents,omitempty"`
	Scope    string   `json:"scope,omitempty"` // worker | manager | all
	Used     int64    `json:"used,omitempty"`
	Limit    int64    `json:"limit,omitempty"`

	Hold *landingHoldView `json:"hold,omitempty"`
}

type boardLifecycleView struct {
	Status               domain.IterationStatus        `json:"status"`
	ActivePause          *store.IterationPauseRecord   `json:"activePause,omitempty"`
	PendingConfirmations []store.IterationConfirmation `json:"pendingConfirmations,omitempty"`
	CanPauseScheduling   bool                          `json:"canPauseScheduling"`
	CanPauseImmediate    bool                          `json:"canPauseImmediate"`
	CanResume            bool                          `json:"canResume"`
	CanTerminate         bool                          `json:"canTerminate"`
	CanDelete            bool                          `json:"canDelete"`
	ActiveSessionCount   int                           `json:"activeSessionCount"`
	QueuedCount          int                           `json:"queuedCount"`
}

type boardTaskCard struct {
	ID                  string                           `json:"id"`
	Title               string                           `json:"title"`
	Status              domain.TaskStatus                `json:"status"`
	Column              boardColumnID                    `json:"column"`
	Priority            int                              `json:"priority"`
	Seq                 int64                            `json:"seq"`
	Version             int64                            `json:"version"`
	CurrentAttempt      int                              `json:"currentAttempt"`
	Source              domain.TaskSource                `json:"source"`
	Kind                domain.TaskKind                  `json:"kind"`
	WaitReason          string                           `json:"waitReason,omitempty"`
	NeedsRecheck        bool                             `json:"needsRecheck,omitempty"`
	RecheckReason       string                           `json:"recheckReason,omitempty"`
	RecheckSourceTaskID string                           `json:"recheckSourceTaskId,omitempty"`
	WaitingKind         string                           `json:"waitingKind,omitempty"` // accept | plan_approval | reopened
	WaitingSummary      string                           `json:"waitingSummary,omitempty"`
	WaitingTriggers     []acceptance.ConfirmationTrigger `json:"waitingTriggers,omitempty"`
	HumanConfirmMarked  bool                             `json:"humanConfirmMarked,omitempty"`
	CanAccept           bool                             `json:"canAccept"`
	CanReject           bool                             `json:"canReject"`
	CanMarkHumanConfirm bool                             `json:"canMarkHumanConfirm"`
	CanReorder          bool                             `json:"canReorder"`
	CanSkip             bool                             `json:"canSkip"`
	CanReopen           bool                             `json:"canReopen"`
	ActiveAgentID       string                           `json:"activeAgentId,omitempty"`
	ActiveTopicID       string                           `json:"activeTopicId,omitempty"`
	ReworkCount         int                              `json:"reworkCount,omitempty"`
	VerificationOutcome string                           `json:"verificationOutcome,omitempty"`
	AcceptedAnyway      bool                             `json:"acceptedAnyway,omitempty"`
	ChangedFileCount    int                              `json:"changedFileCount,omitempty"`
	UpdatedAt           int64                            `json:"updatedAt"`
	// Facts for the row, each from its own record: the run, what the plugin received, the check, the merge.
	LastRun       *boardRunBrief `json:"lastRun,omitempty"`
	HeadCommit    string         `json:"headCommit,omitempty"`
	VerifyTopicID string         `json:"verifyTopicId,omitempty"`
	VerifyAgentID string         `json:"verifyAgentId,omitempty"`
	VerifySummary string         `json:"verifySummary,omitempty"`
	AcceptStatus  string         `json:"acceptStatus,omitempty"`
	LandingStatus string         `json:"landingStatus,omitempty"`
	DependsOn     []string       `json:"dependsOn,omitempty"` // prerequisites not accepted yet
}

// boardRunBrief is the latest work attempt of a task. Delivered is true only when the plugin received the
// worker's result; Summary is what the worker submitted, never what it said in its conversation.
type boardRunBrief struct {
	AttemptNo     int    `json:"attemptNo"`
	AgentID       string `json:"agentId,omitempty"`
	TopicID       string `json:"topicId,omitempty"`
	State         string `json:"state"`
	OutcomeReason string `json:"outcomeReason,omitempty"`
	Failure       string `json:"failure,omitempty"`
	Delivered     bool   `json:"delivered"`
	Summary       string `json:"summary,omitempty"`
	FinishedAt    int64  `json:"finishedAt,omitempty"`
}

const boardTextLimit = 280

func clipBoardText(s string) string {
	s = strings.TrimSpace(s)
	r := []rune(s)
	if len(r) <= boardTextLimit {
		return s
	}
	return string(r[:boardTextLimit-1]) + "…"
}

func boardRunOf(att store.BoardTaskAttemptBrief) *boardRunBrief {
	if att.AttemptNo == 0 {
		return nil
	}
	summary := att.ReceiptSummary
	if summary == "" && att.ReceiptAt > 0 {
		summary = att.AttemptSummary
	}
	failure := att.TurnFailureReason
	if failure == "" {
		failure = att.ErrorMessage
	}
	return &boardRunBrief{
		AttemptNo:     att.AttemptNo,
		AgentID:       att.AgentID,
		TopicID:       att.TopicID,
		State:         att.State,
		OutcomeReason: att.OutcomeReason,
		Failure:       clipBoardText(failure),
		Delivered:     att.ReceiptAt > 0,
		Summary:       clipBoardText(summary),
		FinishedAt:    att.FinishedAt,
	}
}

func unmetPrerequisites(edges []domain.TaskEdge, tasks []domain.Task) map[string][]string {
	byID := make(map[string]domain.Task, len(tasks))
	for _, t := range tasks {
		byID[t.ID] = t
	}
	out := make(map[string][]string)
	for _, e := range edges {
		dep, ok := byID[e.DependsOnTaskID]
		if ok && dep.Status == domain.TaskAccepted && !dep.NeedsRecheck {
			continue
		}
		out[e.TaskID] = append(out[e.TaskID], e.DependsOnTaskID)
	}
	return out
}

type boardColumnView struct {
	ID    boardColumnID   `json:"id"`
	Count int             `json:"count"`
	Tasks []boardTaskCard `json:"tasks"`
}

type taskAttemptView struct {
	AttemptNo     int    `json:"attemptNo"`
	Role          string `json:"role"`
	AgentID       string `json:"agentId"`
	Model         string `json:"model,omitempty"`
	Thinking      string `json:"thinking,omitempty"`
	Status        string `json:"status"`
	SessionState  string `json:"sessionState,omitempty"`
	ControlStatus string `json:"controlStatus,omitempty"`
	TopicID       string `json:"topicId,omitempty"`
	Summary       string `json:"summary,omitempty"`
	ErrorMessage  string `json:"errorMessage,omitempty"`
	OutcomeReason string `json:"outcomeReason,omitempty"`
	StartedAt     int64  `json:"startedAt"`
	FinishedAt    int64  `json:"finishedAt,omitempty"`
}

type reworkReasonView struct {
	Source    string `json:"source"` // verification_rejected | human_rejected | reopened | rework
	AttemptNo int    `json:"attemptNo,omitempty"`
	Reason    string `json:"reason"`
	Actor     string `json:"actor,omitempty"`
	CreatedAt int64  `json:"createdAt"`
}

type verificationView struct {
	VerificationNo    int      `json:"verificationNo"`
	AttemptNo         int      `json:"attemptNo"`
	Outcome           string   `json:"outcome"`
	DecisionSource    string   `json:"decisionSource,omitempty"`
	AgentID           string   `json:"agentId,omitempty"`
	TopicID           string   `json:"topicId,omitempty"`
	Summary           string   `json:"summary,omitempty"`
	OutcomeReason     string   `json:"outcomeReason,omitempty"`
	Evidence          []string `json:"evidence,omitempty"`
	Findings          []string `json:"findings,omitempty"`
	RequestHuman      bool     `json:"requestHuman,omitempty"`
	HumanAcceptReason string   `json:"humanAcceptReason,omitempty"`
	InvalidatedReason string   `json:"invalidatedReason,omitempty"`
	CreatedAt         int64    `json:"createdAt"`
	FinishedAt        int64    `json:"finishedAt,omitempty"`
}

type acceptanceView struct {
	AcceptanceNo   int                              `json:"acceptanceNo"`
	AttemptNo      int                              `json:"attemptNo"`
	Status         string                           `json:"status"`
	PolicyMode     string                           `json:"policyMode,omitempty"`
	DecisionSource string                           `json:"decisionSource,omitempty"`
	AcceptedAnyway bool                             `json:"acceptedAnyway,omitempty"`
	DecidedBy      string                           `json:"decidedBy,omitempty"`
	Reason         string                           `json:"reason,omitempty"`
	Triggers       []acceptance.ConfirmationTrigger `json:"triggers,omitempty"`
	LandingStatus  string                           `json:"landingStatus,omitempty"`
	LandingDetail  string                           `json:"landingDetail,omitempty"`
	CreatedAt      int64                            `json:"createdAt"`
	DecidedAt      int64                            `json:"decidedAt,omitempty"`
}

type taskWorktreeSummary struct {
	Branch          string   `json:"branch,omitempty"`
	BaseRef         string   `json:"baseRef,omitempty"`
	TargetRef       string   `json:"targetRef,omitempty"`
	HeadCommit      string   `json:"headCommit,omitempty"`
	OutOfScopeFiles []string `json:"outOfScopeFiles,omitempty"`
}

func computeTaskCapabilities(
	iterStatus domain.IterationStatus,
	task domain.Task,
) (canAccept, canReject, canMarkHumanConfirm, canReorder, canSkip, canReopen bool) {
	if iterStatus == domain.IterationTerminated {
		return false, false, false, false, false, false
	}
	canAccept = task.Status == domain.TaskPendingAccept
	canReject = task.Status == domain.TaskPendingAccept
	canMarkHumanConfirm = task.Status != domain.TaskAccepted &&
		task.Status != domain.TaskSkipped &&
		task.Status != domain.TaskCancelled
	canReorder = task.Status == domain.TaskQueued ||
		task.Status == domain.TaskPendingApproval ||
		task.Status == domain.TaskReopened ||
		task.Status == domain.TaskBlocked
	canSkip = task.Status != domain.TaskAccepted &&
		task.Status != domain.TaskSkipped &&
		task.Status != domain.TaskCancelled &&
		task.Status != domain.TaskRunning &&
		task.Status != domain.TaskVerifying
	canReopen = task.Status == domain.TaskAccepted ||
		task.Status == domain.TaskSkipped ||
		task.Status == domain.TaskFailed ||
		task.Status == domain.TaskBlocked ||
		task.Status == domain.TaskCancelled ||
		task.Status == domain.TaskReopened
	return
}

func computeWaitingInfo(
	task domain.Task,
	accBrief store.BoardTaskAcceptanceBrief,
	override store.TaskAcceptanceOverride,
	waits bool,
) (kind, summary string, triggers []acceptance.ConfirmationTrigger) {
	if task.Status == domain.TaskPendingAccept && !waits {
		return "landing", "", nil
	}
	if accBrief.TriggersJSON != "" {
		_ = json.Unmarshal([]byte(accBrief.TriggersJSON), &triggers)
	}
	switch task.Status {
	case domain.TaskPendingAccept:
		kind = "accept"
		if len(triggers) > 0 && strings.TrimSpace(triggers[0].Detail) != "" {
			summary = strings.TrimSpace(triggers[0].Detail)
		} else if override.HumanDecision == store.TaskAcceptHumanRequire && strings.TrimSpace(override.HumanReason) != "" {
			summary = strings.TrimSpace(override.HumanReason)
		} else if override.AgentEscalated && strings.TrimSpace(override.AgentEscalationReason) != "" {
			summary = strings.TrimSpace(override.AgentEscalationReason)
		} else if strings.TrimSpace(accBrief.Reason) != "" {
			summary = strings.TrimSpace(accBrief.Reason)
		} else {
			summary = strings.TrimSpace(task.WaitReason)
		}
	case domain.TaskPendingApproval:
		kind = "plan_approval"
		summary = strings.TrimSpace(task.WaitReason)
	case domain.TaskReopened:
		kind = "reopened"
		summary = strings.TrimSpace(task.WaitReason)
	case domain.TaskBlocked, domain.TaskFailed:
		kind = "blocked"
		summary = strings.TrimSpace(task.WaitReason)
	}
	return kind, summary, triggers
}

func formatBlockReportDetail(blockReportJSON, skipSummary string) string {
	if strings.TrimSpace(blockReportJSON) == "" {
		return ""
	}
	var br struct {
		Reason         string `json:"reason"`
		StuckOn        string `json:"stuckOn"`
		DecisionNeeded string `json:"decisionNeeded"`
	}
	if err := json.Unmarshal([]byte(blockReportJSON), &br); err != nil {
		return ""
	}
	skip := strings.TrimSpace(skipSummary)
	parts := make([]string, 0, 3)
	add := func(s string) {
		s = strings.TrimSpace(s)
		if s == "" || s == skip {
			return
		}
		for _, p := range parts {
			if p == s {
				return
			}
		}
		parts = append(parts, s)
	}
	add(br.Reason)
	add(br.StuckOn)
	add(br.DecisionNeeded)
	return strings.Join(parts, " · ")
}

func parseStringArrayJSON(raw string) []string {
	raw = strings.TrimSpace(raw)
	if raw == "" || raw == "[]" || raw == "null" {
		return nil
	}
	var out []string
	if err := json.Unmarshal([]byte(raw), &out); err != nil {
		return nil
	}
	return out
}

func parseEvidenceOrFindingsJSON(raw string) []string {
	raw = strings.TrimSpace(raw)
	if raw == "" || raw == "[]" || raw == "null" {
		return nil
	}
	var direct []string
	if err := json.Unmarshal([]byte(raw), &direct); err == nil {
		return direct
	}
	var objects []map[string]any
	if err := json.Unmarshal([]byte(raw), &objects); err == nil && len(objects) > 0 {
		out := make([]string, 0, len(objects))
		for _, obj := range objects {
			if s := firstNonEmptyString(obj, "summary", "detail", "message", "description", "command", "title", "path", "ref"); s != "" {
				out = append(out, s)
			}
		}
		return out
	}
	return nil
}

func firstNonEmptyString(m map[string]any, keys ...string) string {
	for _, k := range keys {
		if v, ok := m[k]; ok {
			if s, ok := v.(string); ok && strings.TrimSpace(s) != "" {
				return strings.TrimSpace(s)
			}
		}
	}
	return ""
}

func (a *App) computeBoardLimits(
	ctx context.Context,
	st *store.Store,
	summary store.IterationSummary,
	lifeStatus *lifecycle.LifecycleStatus,
	nowMs int64,
) []boardLimitNotice {
	notices := make([]boardLimitNotice, 0)

	if summary.Status == domain.IterationRunning || summary.Status == domain.IterationDraft {
		if _, denyCode, ok := a.checkIterationScopeGrant(ctx, st, summary.ID); !ok {
			reason := "missing"
			if denyCode == "scope_grant_revoked" {
				reason = "revoked"
			}
			notices = append(notices, boardLimitNotice{
				Kind:   "waiting_for_grant",
				Reason: reason,
			})
		}
	}

	if summary.Status == domain.IterationPausedScheduling {
		reason := ""
		if lifeStatus != nil && lifeStatus.ActivePause != nil {
			reason = lifeStatus.ActivePause.Reason
		}
		notices = append(notices, boardLimitNotice{
			Kind:   "paused_scheduling",
			Reason: reason,
		})
	} else if summary.Status == domain.IterationPausedImmediate {
		reason := ""
		if lifeStatus != nil && lifeStatus.ActivePause != nil {
			reason = lifeStatus.ActivePause.Reason
		}
		notices = append(notices, boardLimitNotice{
			Kind:   "paused_immediate",
			Reason: reason,
		})
	}

	if hold, held, err := st.GetActiveLandingFallbackHold(ctx, summary.ID); err == nil && held && summary.Status != domain.IterationTerminated {
		notices = append(notices, boardLimitNotice{Kind: "landing_hold", Hold: landingHoldFrom(ctx, st, hold)})
	}

	nextDayUTC := func(dayKey string) int64 {
		t, err := time.Parse("2006-01-02", dayKey)
		if err != nil {
			return 0
		}
		return t.UTC().Add(24 * time.Hour).UnixMilli()
	}

	nowTime := time.UnixMilli(nowMs)
	limitLoc := time.UTC
	if rl, rlFound, rlErr := st.GetRunLimits(ctx, summary.ID); rlErr == nil && rlFound {
		if loc, tzName, tErr := limits.ValidateTimezone(rl.Timezone); tErr == nil {
			limitLoc = loc
			var windows []limits.TimeWindow
			if strings.TrimSpace(rl.WindowsJSON) != "" && rl.WindowsJSON != "[]" {
				_ = json.Unmarshal([]byte(rl.WindowsJSON), &windows)
			}
			if len(windows) > 0 && !limits.InWindows(nowTime, windows, loc) {
				var resumeAt int64
				if nextOpen, ok := limits.NextWindowOpen(nowTime, windows, loc); ok {
					resumeAt = nextOpen.UnixMilli()
				}
				notices = append(notices, boardLimitNotice{
					Kind:     "outside_time_window",
					Reason:   tzName,
					ResumeAt: resumeAt,
				})
			}
		}
		if rl.DeadlineAt > 0 && nowMs >= rl.DeadlineAt {
			notices = append(notices, boardLimitNotice{
				Kind:     "deadline_reached",
				ResumeAt: rl.DeadlineAt,
			})
		}
		if rl.MaxTasks > 0 && (summary.DoneCount >= rl.MaxTasks || rl.LastBlockCode == limits.CodeTaskLimitReached) {
			notices = append(notices, boardLimitNotice{
				Kind:  "max_tasks_reached",
				Used:  int64(summary.DoneCount),
				Limit: int64(rl.MaxTasks),
			})
		}
	}

	nextMidnightMs := limits.NextLocalMidnight(nowTime, limitLoc).UnixMilli()
	if nextMidnightMs <= 0 {
		nextMidnightMs = nextDayUTC(summary.TodayUsage.DayKey)
	}

	execTokens := summary.TodayUsage.WorkerTokens + summary.TodayUsage.ReviewerTokens
	if summary.TodayUsage.WorkerDailyLimit > 0 && execTokens >= summary.TodayUsage.WorkerDailyLimit {
		notices = append(notices, boardLimitNotice{
			Kind:     "daily_token_limit",
			Scope:    "worker",
			Used:     execTokens,
			Limit:    summary.TodayUsage.WorkerDailyLimit,
			ResumeAt: nextMidnightMs,
		})
	}
	if summary.TodayUsage.ManagerDailyLimit > 0 && summary.TodayUsage.ManagerTokens >= summary.TodayUsage.ManagerDailyLimit {
		notices = append(notices, boardLimitNotice{
			Kind:     "daily_token_limit",
			Scope:    "manager",
			Used:     summary.TodayUsage.ManagerTokens,
			Limit:    summary.TodayUsage.ManagerDailyLimit,
			ResumeAt: nextMidnightMs,
		})
	}

	if rolesList, err := st.ListRoleCandidates(ctx, summary.ID); err == nil {
		workerIDs := make([]string, 0)
		seen := make(map[string]struct{})
		for _, rc := range rolesList {
			if rc.Role == domain.RoleWorker {
				if _, ok := seen[rc.AgentID]; !ok {
					seen[rc.AgentID] = struct{}{}
					workerIDs = append(workerIDs, rc.AgentID)
				}
			}
		}
		if len(workerIDs) > 0 {
			healthByID, hErr := st.AgentHealthIn(ctx, summary.ID, nowMs)
			if hErr == nil {
				var quotaAgents []string
				var unavailableAgents []string
				var earliestQuotaResume int64
				var earliestAnyResume int64
				availableCount := 0
				for _, agentID := range workerIDs {
					h, ok := healthByID[agentID]
					if !ok || h.Status == "" || h.Status == string(roles.AgentAvailable) || h.Status == "healthy" {
						availableCount++
						continue
					}
					resumeAt := h.CooldownUntil
					if resumeAt == 0 || (h.NextCheckAt > 0 && h.NextCheckAt < resumeAt) {
						resumeAt = h.NextCheckAt
					}
					if resumeAt > 0 && resumeAt <= nowMs && h.Status != string(roles.AgentUnavailable) {
						availableCount++
						continue
					}
					if h.Status == string(roles.AgentQuotaExhausted) || h.FailureCategory == "agent_quota" || strings.Contains(strings.ToLower(h.Reason), "quota") {
						quotaAgents = append(quotaAgents, agentID)
						if resumeAt > 0 && (earliestQuotaResume == 0 || resumeAt < earliestQuotaResume) {
							earliestQuotaResume = resumeAt
						}
					} else {
						unavailableAgents = append(unavailableAgents, agentID)
					}
					if resumeAt > 0 && (earliestAnyResume == 0 || resumeAt < earliestAnyResume) {
						earliestAnyResume = resumeAt
					}
				}
				if availableCount == 0 {
					kind := "all_agents_unavailable"
					if len(quotaAgents) == len(workerIDs) && len(quotaAgents) > 0 {
						kind = "agent_quota"
					}
					notices = append(notices, boardLimitNotice{
						Kind:     kind,
						Agents:   workerIDs,
						ResumeAt: earliestAnyResume,
					})
				} else if len(quotaAgents) > 0 {
					notices = append(notices, boardLimitNotice{
						Kind:     "agent_quota",
						Agents:   quotaAgents,
						ResumeAt: earliestQuotaResume,
					})
				}
			}
		}
	}

	if rules, err := st.ListScheduleRules(ctx, summary.ID); err == nil {
		var earliestNext int64
		var cronHint string
		for _, r := range rules {
			if !r.Enabled {
				continue
			}
			if r.At != "" {
				if ts, pErr := time.Parse(time.RFC3339, r.At); pErr == nil && ts.UnixMilli() > nowMs {
					if earliestNext == 0 || ts.UnixMilli() < earliestNext {
						earliestNext = ts.UnixMilli()
					}
				}
			} else if r.Cron != "" && cronHint == "" {
				cronHint = r.Cron
			}
		}
		if summary.ActiveCount == 0 && summary.QueuedCount == 0 && summary.WaitingHumanCount == 0 && (earliestNext > 0 || cronHint != "") {
			notices = append(notices, boardLimitNotice{
				Kind:     "schedule_window",
				Reason:   cronHint,
				ResumeAt: earliestNext,
			})
		}
	}

	return notices
}

func (a *App) handleViewIterationBoard(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	if _, err := RequireHumanViewActor(req); err != nil {
		return nil, err
	}
	st, err := a.Store()
	if err != nil {
		return nil, err
	}
	var in struct {
		IterationID string `json:"iterationId"`
	}
	if len(req.Params) > 0 {
		if err := json.Unmarshal(req.Params, &in); err != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid ui.iteration.board params", nil)
		}
	}
	in.IterationID = strings.TrimSpace(in.IterationID)
	if in.IterationID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}

	dayKey, _ := a.iterationDayKey(ctx, st, in.IterationID)
	summary, err := st.GetIterationSummary(ctx, in.IterationID, dayKey)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iteration not found", nil)
		}
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, "failed to load iteration", nil)
	}

	waiting, err := a.waiting(ctx, st, in.IterationID)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, "failed to list what waits for you", nil)
	}
	summary.WaitingHumanCount = len(waiting[in.IterationID])

	tasks, err := st.ListTasks(ctx, in.IterationID)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, "failed to list tasks", nil)
	}
	attemptBriefs, err := st.ListLatestAttemptBriefsByIteration(ctx, in.IterationID)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, "failed to load attempt briefs", nil)
	}
	verifyBriefs, err := st.ListLatestVerificationBriefsByIteration(ctx, in.IterationID)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, "failed to load verification briefs", nil)
	}
	acceptBriefs, err := st.ListLatestAcceptanceBriefsByIteration(ctx, in.IterationID)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, "failed to load acceptance briefs", nil)
	}
	overrides, err := st.ListTaskAcceptanceOverridesByIteration(ctx, in.IterationID)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, "failed to load task overrides", nil)
	}
	gitBriefs, err := st.ListLatestGitBriefsByIteration(ctx, in.IterationID)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, "failed to load git changed files", nil)
	}
	edges, err := st.ListEdges(ctx, in.IterationID)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, "failed to load dependencies", nil)
	}
	unmet := unmetPrerequisites(edges, tasks)

	var lifeStatus *lifecycle.LifecycleStatus
	if lifeMgr, lErr := a.LifecycleManager(); lErr == nil {
		if ls, sErr := lifeMgr.Status(ctx, in.IterationID); sErr == nil {
			lifeStatus = ls
		}
	}

	colTasks := make(map[boardColumnID][]boardTaskCard, len(boardColumnOrder))
	for _, cid := range boardColumnOrder {
		colTasks[cid] = make([]boardTaskCard, 0)
	}

	for _, t := range tasks {
		waits := waiting.task(t.IterationID, t.ID)
		col := classifyTaskBoardColumn(t.Status, waits)
		att := attemptBriefs[t.ID]
		ver := verifyBriefs[t.ID]
		acc := acceptBriefs[t.ID]
		ovr := overrides[t.ID]

		canAccept, canReject, canMark, canReorder, canSkip, canReopen := computeTaskCapabilities(summary.Status, t)
		wKind, wSummary, wTriggers := computeWaitingInfo(t, acc, ovr, waits)

		git := gitBriefs[t.ID]
		changedCount := len(parseStringArrayJSON(git.ChangedFilesJSON))
		headCommit := ""
		if git.HeadCommit != "" && git.HeadCommit != git.BaseCommit {
			headCommit = git.HeadCommit
		}
		if changedCount == 0 {
			changedCount = len(parseStringArrayJSON(acc.ChangedFilesJSON))
		}

		card := boardTaskCard{
			ID:                  t.ID,
			Title:               t.Title,
			Status:              t.Status,
			Column:              col,
			Priority:            t.Priority,
			Seq:                 t.Seq,
			Version:             t.Version,
			CurrentAttempt:      t.CurrentAttempt,
			Source:              t.Source,
			Kind:                t.Kind,
			WaitReason:          t.WaitReason,
			NeedsRecheck:        t.NeedsRecheck,
			RecheckReason:       t.RecheckReason,
			RecheckSourceTaskID: t.RecheckSourceID,
			WaitingKind:         wKind,
			WaitingSummary:      wSummary,
			WaitingTriggers:     wTriggers,
			HumanConfirmMarked:  ovr.HumanDecision == store.TaskAcceptHumanRequire,
			CanAccept:           canAccept,
			CanReject:           canReject,
			CanMarkHumanConfirm: canMark,
			CanReorder:          canReorder,
			CanSkip:             canSkip,
			CanReopen:           canReopen,
			ActiveAgentID:       att.AgentID,
			ActiveTopicID:       att.TopicID,
			ReworkCount:         ver.RejectedCount + acc.RejectedCount,
			AcceptedAnyway:      acc.AcceptedAnyway,
			VerificationOutcome: string(ver.Outcome),
			ChangedFileCount:    changedCount,
			UpdatedAt:           t.UpdatedAt,
			LastRun:             boardRunOf(att),
			HeadCommit:          headCommit,
			VerifyTopicID:       ver.TopicID,
			VerifyAgentID:       ver.AgentID,
			VerifySummary:       clipBoardText(ver.VerdictSummary),
			AcceptStatus:        string(acc.Status),
			LandingStatus:       acc.LandingStatus,
			DependsOn:           unmet[t.ID],
		}
		colTasks[col] = append(colTasks[col], card)
	}

	columns := make([]boardColumnView, 0, len(boardColumnOrder))
	for _, cid := range boardColumnOrder {
		items := colTasks[cid]
		columns = append(columns, boardColumnView{
			ID:    cid,
			Count: len(items),
			Tasks: items,
		})
	}

	lifeView := boardLifecycleView{
		Status:             summary.Status,
		CanPauseScheduling: summary.Status == domain.IterationRunning,
		CanPauseImmediate:  summary.Status == domain.IterationRunning || summary.Status == domain.IterationPausedScheduling,
		CanResume:          summary.Status == domain.IterationPausedScheduling || summary.Status == domain.IterationPausedImmediate,
		CanTerminate:       summary.Status != domain.IterationTerminated,
		CanDelete:          true,
		ActiveSessionCount: summary.ActiveCount,
		QueuedCount:        summary.QueuedCount,
	}
	if lifeStatus != nil {
		lifeView.ActivePause = lifeStatus.ActivePause
		lifeView.PendingConfirmations = lifeStatus.PendingConfirmations
	}

	limits := a.computeBoardLimits(ctx, st, summary, lifeStatus, st.NowMs())
	mainTopicID := st.GetIterationMainTopicID(ctx, in.IterationID)
	latestSeq, err := st.LatestEventSeq(ctx)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, "failed to read event cursor", nil)
	}

	return map[string]any{
		"iteration":   summary,
		"lifecycle":   lifeView,
		"limits":      limits,
		"columns":     columns,
		"mainTopicId": mainTopicID,
		"revision":    a.viewHub().Revision(),
		"latestSeq":   latestSeq,
	}, nil
}

func (a *App) handleViewTaskDetail(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	if _, err := RequireHumanViewActor(req); err != nil {
		return nil, err
	}
	st, err := a.Store()
	if err != nil {
		return nil, err
	}
	var in struct {
		IterationID string `json:"iterationId"`
		TaskID      string `json:"taskId"`
	}
	if len(req.Params) > 0 {
		if err := json.Unmarshal(req.Params, &in); err != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid ui.iteration.task.detail params", nil)
		}
	}
	in.IterationID = strings.TrimSpace(in.IterationID)
	in.TaskID = strings.TrimSpace(in.TaskID)
	if in.IterationID == "" || in.TaskID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId and taskId are required", nil)
	}

	it, err := st.GetIteration(ctx, in.IterationID)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iteration not found", nil)
		}
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, "failed to load iteration", nil)
	}
	task, err := st.GetTask(ctx, in.IterationID, in.TaskID)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "task not found", nil)
		}
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, "failed to load task", nil)
	}

	attemptsRaw, _ := st.ListAttempts(ctx, in.IterationID, in.TaskID)
	sessionsRaw, _ := st.ListAttemptSessions(ctx, in.IterationID, in.TaskID)
	sessionByAttempt := make(map[int]store.AttemptSession, len(sessionsRaw))
	for _, s := range sessionsRaw {
		sessionByAttempt[s.AttemptNo] = s
	}

	attemptByNo := make(map[int]taskAttemptView, len(attemptsRaw)+len(sessionsRaw))
	for _, att := range attemptsRaw {
		v := taskAttemptView{
			AttemptNo:    att.AttemptNo,
			Role:         string(att.Role),
			AgentID:      att.AgentID,
			Model:        att.Model,
			Thinking:     att.Thinking,
			Status:       string(att.Status),
			Summary:      att.Summary,
			ErrorMessage: att.ErrorMessage,
			StartedAt:    att.StartedAt,
			FinishedAt:   att.FinishedAt,
		}
		if sess, ok := sessionByAttempt[att.AttemptNo]; ok {
			v.SessionState = string(sess.State)
			v.ControlStatus = sess.ControlStatus
			v.TopicID = sess.TopicID
			v.OutcomeReason = sess.OutcomeReason
			if v.Summary == "" {
				v.Summary = sess.ReceiptSummary
			}
		}
		attemptByNo[att.AttemptNo] = v
	}
	for _, sess := range sessionsRaw {
		if _, exists := attemptByNo[sess.AttemptNo]; !exists {
			attemptByNo[sess.AttemptNo] = taskAttemptView{
				AttemptNo:     sess.AttemptNo,
				Role:          string(domain.RoleWorker),
				AgentID:       sess.AgentID,
				Model:         sess.Model,
				Thinking:      sess.Thinking,
				Status:        string(sess.State),
				SessionState:  string(sess.State),
				ControlStatus: sess.ControlStatus,
				TopicID:       sess.TopicID,
				Summary:       sess.ReceiptSummary,
				OutcomeReason: sess.OutcomeReason,
				StartedAt:     sess.CreatedAt,
				FinishedAt:    sess.FinishedAt,
			}
		}
	}
	attempts := make([]taskAttemptView, 0, len(attemptByNo))
	for _, v := range attemptByNo {
		attempts = append(attempts, v)
	}
	sort.Slice(attempts, func(i, j int) bool { return attempts[i].AttemptNo < attempts[j].AttemptNo })

	verRuns, _ := st.ListVerificationRuns(ctx, in.IterationID, in.TaskID)
	verifications := make([]verificationView, 0, len(verRuns))
	reworkReasons := make([]reworkReasonView, 0)
	for _, vr := range verRuns {
		evList := parseEvidenceOrFindingsJSON(vr.EvidenceJSON)
		findList := parseEvidenceOrFindingsJSON(vr.FindingsJSON)
		verifications = append(verifications, verificationView{
			VerificationNo:    vr.VerificationNo,
			AttemptNo:         vr.AttemptNo,
			Outcome:           string(vr.Outcome),
			DecisionSource:    vr.DecisionSource,
			AgentID:           vr.AgentID,
			TopicID:           vr.TopicID,
			Summary:           vr.VerdictSummary,
			OutcomeReason:     vr.OutcomeReason,
			Evidence:          evList,
			Findings:          findList,
			RequestHuman:      vr.RequestHumanAccept,
			HumanAcceptReason: vr.HumanAcceptReason,
			InvalidatedReason: vr.InvalidatedReason,
			CreatedAt:         vr.CreatedAt,
			FinishedAt:        vr.FinishedAt,
		})
		if vr.Outcome == store.VerificationRejected || vr.Outcome == store.VerificationFailed {
			reason := strings.TrimSpace(vr.VerdictSummary)
			if reason == "" {
				reason = strings.TrimSpace(vr.OutcomeReason)
			}
			if reason == "" && len(findList) > 0 {
				reason = strings.Join(findList, "; ")
			}
			if reason != "" {
				ts := vr.FinishedAt
				if ts == 0 {
					ts = vr.UpdatedAt
				}
				reworkReasons = append(reworkReasons, reworkReasonView{
					Source:    "verification_rejected",
					AttemptNo: vr.AttemptNo,
					Reason:    reason,
					Actor:     vr.AgentID,
					CreatedAt: ts,
				})
			}
		}
	}

	accRecs, _ := st.ListAcceptanceRecords(ctx, in.IterationID, in.TaskID, "")
	acceptances := make([]acceptanceView, 0, len(accRecs))
	var latestAccBrief store.BoardTaskAcceptanceBrief
	for _, ar := range accRecs {
		var trigs []acceptance.ConfirmationTrigger
		if ar.TriggersJSON != "" {
			_ = json.Unmarshal([]byte(ar.TriggersJSON), &trigs)
		}
		acceptances = append(acceptances, acceptanceView{
			AcceptanceNo:   ar.AcceptanceNo,
			AttemptNo:      ar.AttemptNo,
			Status:         string(ar.Status),
			PolicyMode:     string(ar.PolicyMode),
			DecisionSource: ar.DecisionSource,
			AcceptedAnyway: ar.AcceptedAnyway(),
			DecidedBy:      ar.DecidedBy,
			Reason:         ar.Reason,
			Triggers:       trigs,
			LandingStatus:  ar.LandingStatus,
			LandingDetail:  ar.LandingDetail,
			CreatedAt:      ar.CreatedAt,
			DecidedAt:      ar.DecidedAt,
		})
		latestAccBrief = store.BoardTaskAcceptanceBrief{
			TaskID:           ar.TaskID,
			Status:           ar.Status,
			Reason:           ar.Reason,
			TriggersJSON:     ar.TriggersJSON,
			ChangedFilesJSON: ar.ChangedFilesJSON,
		}
		if ar.Status == store.AcceptanceStatusRejected && strings.TrimSpace(ar.Reason) != "" {
			ts := ar.DecidedAt
			if ts == 0 {
				ts = ar.UpdatedAt
			}
			reworkReasons = append(reworkReasons, reworkReasonView{
				Source:    "human_rejected",
				AttemptNo: ar.AttemptNo,
				Reason:    strings.TrimSpace(ar.Reason),
				Actor:     ar.DecidedBy,
				CreatedAt: ts,
			})
		}
	}

	if events, evErr := st.ListEvents(ctx, in.IterationID, 0, 500); evErr == nil {
		for _, ev := range events {
			if ev.TaskID != in.TaskID {
				continue
			}
			if ev.Kind == "task.reopened" || strings.HasPrefix(ev.Kind, "rework.") {
				var payload map[string]any
				_ = json.Unmarshal([]byte(ev.PayloadJSON), &payload)
				reason := firstNonEmptyString(payload, "reason", "waitReason", "stuckOn", "detail")
				if reason != "" {
					src := "rework"
					if ev.Kind == "task.reopened" {
						src = "reopened"
					}
					reworkReasons = append(reworkReasons, reworkReasonView{
						Source:    src,
						AttemptNo: ev.AttemptNo,
						Reason:    reason,
						Actor:     ev.Actor,
						CreatedAt: ev.CreatedAt,
					})
				}
			}
		}
	}
	sort.Slice(reworkReasons, func(i, j int) bool { return reworkReasons[i].CreatedAt < reworkReasons[j].CreatedAt })

	changedSet := make(map[string]struct{})
	changedFiles := make([]string, 0)
	addChanged := func(paths []string) {
		for _, p := range paths {
			p = strings.TrimSpace(p)
			if p == "" {
				continue
			}
			if _, ok := changedSet[p]; !ok {
				changedSet[p] = struct{}{}
				changedFiles = append(changedFiles, p)
			}
		}
	}

	var wtSummary *taskWorktreeSummary
	if gitRec, gErr := st.GetLatestTaskGitRecord(ctx, in.IterationID, in.TaskID); gErr == nil {
		addChanged(parseStringArrayJSON(gitRec.ChangedFilesJSON))
		wtSummary = &taskWorktreeSummary{
			Branch:          gitRec.Branch,
			BaseRef:         gitRec.BaseRef,
			TargetRef:       gitRec.TargetRef,
			HeadCommit:      gitRec.HeadCommit,
			OutOfScopeFiles: parseStringArrayJSON(gitRec.OutOfScopeFilesJSON),
		}
	}
	addChanged(parseStringArrayJSON(latestAccBrief.ChangedFilesJSON))
	if arts, aErr := st.ListArtifacts(ctx, in.IterationID, in.TaskID); aErr == nil {
		for _, art := range arts {
			if art.Kind == "file" && art.RelPath != "" {
				addChanged([]string{art.RelPath})
			}
		}
	}
	sort.Strings(changedFiles)

	ovr, _ := st.GetTaskAcceptanceOverride(ctx, in.IterationID, in.TaskID)
	canAccept, canReject, canMark, canReorder, canSkip, canReopen := computeTaskCapabilities(it.Status, task)
	waiting, err := a.waiting(ctx, st, in.IterationID)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, "failed to list what waits for you", nil)
	}
	waits := waiting.task(in.IterationID, in.TaskID)
	wKind, wSummary, wTriggers := computeWaitingInfo(task, latestAccBrief, ovr, waits)
	wDetail := ""
	if task.Status == domain.TaskBlocked || task.Status == domain.TaskFailed {
		if rs, rErr := st.GetTaskReworkState(ctx, in.IterationID, in.TaskID); rErr == nil {
			wDetail = formatBlockReportDetail(rs.BlockReportJSON, wSummary)
		}
		if wDetail == "" && len(attempts) > 0 {
			if lastErr := strings.TrimSpace(attempts[len(attempts)-1].ErrorMessage); lastErr != "" && lastErr != wSummary {
				wDetail = lastErr
			}
		}
	}

	var affectedDownstream []string
	if edges, eErr := st.ListEdges(ctx, in.IterationID); eErr == nil {
		affectedDownstream = computeDownstreamIDs(in.TaskID, edges)
	}

	latestSeq, err := st.LatestEventSeq(ctx)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, "failed to read event cursor", nil)
	}

	return map[string]any{
		"task":                task,
		"column":              classifyTaskBoardColumn(task.Status, waits),
		"humanConfirmMarked":  ovr.HumanDecision == store.TaskAcceptHumanRequire,
		"humanConfirmReason":  ovr.HumanReason,
		"canAccept":           canAccept,
		"canAcceptAnyway":     it.Status != domain.IterationTerminated && (task.Status == domain.TaskBlocked || task.Status == domain.TaskFailed) && task.CurrentAttempt > 0 && task.WaitReason != movedAway,
		"canReject":           canReject,
		"canMarkHumanConfirm": canMark,
		"canReorder":          canReorder,
		"canSkip":             canSkip,
		"canReopen":           canReopen,
		"waitingKind":         wKind,
		"waitingSummary":      wSummary,
		"waitingDetail":       wDetail,
		"waitingTriggers":     wTriggers,
		"attempts":            attempts,
		"reworkReasons":       reworkReasons,
		"verifications":       verifications,
		"acceptances":         acceptances,
		"changedFiles":        changedFiles,
		"worktree":            wtSummary,
		"affectedDownstream":  affectedDownstream,
		"revision":            a.viewHub().Revision(),
		"latestSeq":           latestSeq,
	}, nil
}

func computeDownstreamIDs(sourceID string, edges []domain.TaskEdge) []string {
	adj := make(map[string][]string)
	for _, e := range edges {
		adj[e.DependsOnTaskID] = append(adj[e.DependsOnTaskID], e.TaskID)
	}
	visited := make(map[string]struct{})
	queue := append([]string(nil), adj[sourceID]...)
	var out []string
	for len(queue) > 0 {
		cur := queue[0]
		queue = queue[1:]
		if _, seen := visited[cur]; seen {
			continue
		}
		visited[cur] = struct{}{}
		out = append(out, cur)
		queue = append(queue, adj[cur]...)
	}
	sort.Strings(out)
	return out
}

func (a *App) handleViewTaskAccept(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	actor, err := RequireHumanViewActor(req)
	if err != nil {
		return nil, err
	}
	var in struct {
		IterationID          string `json:"iterationId"`
		TaskID               string `json:"taskId"`
		Reason               string `json:"reason,omitempty"`
		OverrideVerification bool   `json:"overrideVerification,omitempty"`
	}
	if err := json.Unmarshal(req.Params, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid ui.iteration.task.accept params", nil)
	}
	done, err := a.acceptByHuman(ctx, []acceptance.HumanAcceptRequest{{
		IterationID:          strings.TrimSpace(in.IterationID),
		TaskID:               strings.TrimSpace(in.TaskID),
		Actor:                actor,
		Reason:               strings.TrimSpace(in.Reason),
		OverrideVerification: in.OverrideVerification,
	}})
	if err != nil {
		return nil, err
	}
	if done[0].err != nil {
		return nil, mapC4cError(done[0].err)
	}
	res := done[0].res
	st, _ := a.Store()
	var latestSeq int64
	if st != nil {
		latestSeq, _ = st.LatestEventSeq(ctx)
	}
	return map[string]any{
		"result":    res,
		"revision":  a.viewHub().Revision(),
		"latestSeq": latestSeq,
	}, nil
}

func (a *App) handleViewTaskReject(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	actor, err := RequireHumanViewActor(req)
	if err != nil {
		return nil, err
	}
	var in struct {
		IterationID string `json:"iterationId"`
		TaskID      string `json:"taskId"`
		Reason      string `json:"reason"`
	}
	if err := json.Unmarshal(req.Params, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid ui.iteration.task.reject params", nil)
	}
	in.Reason = strings.TrimSpace(in.Reason)
	if in.Reason == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "rejection reason is required", nil)
	}
	mgr, err := a.AcceptanceManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.HumanReject(ctx, acceptance.HumanRejectRequest{
		IterationID: strings.TrimSpace(in.IterationID),
		TaskID:      strings.TrimSpace(in.TaskID),
		Actor:       actor,
		Reason:      in.Reason,
	})
	if err != nil {
		return nil, mapC4cError(err)
	}
	st, _ := a.Store()
	var latestSeq int64
	if st != nil {
		latestSeq, _ = st.LatestEventSeq(ctx)
	}
	return map[string]any{
		"result":    res,
		"revision":  a.viewHub().Revision(),
		"latestSeq": latestSeq,
	}, nil
}

func (a *App) handleViewTaskMarkConfirm(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	actor, err := RequireHumanViewActor(req)
	if err != nil {
		return nil, err
	}
	var in struct {
		IterationID  string `json:"iterationId"`
		TaskID       string `json:"taskId"`
		RequireHuman bool   `json:"requireHuman"`
		Reason       string `json:"reason,omitempty"`
	}
	if err := json.Unmarshal(req.Params, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid ui.iteration.task.mark-confirm params", nil)
	}
	mgr, err := a.AcceptanceManager()
	if err != nil {
		return nil, err
	}
	decision := store.TaskAcceptHumanUnset
	if in.RequireHuman {
		decision = store.TaskAcceptHumanRequire
	}
	ovr, err := mgr.SetHumanTaskOverride(
		ctx,
		strings.TrimSpace(in.IterationID),
		strings.TrimSpace(in.TaskID),
		decision,
		strings.TrimSpace(in.Reason),
		actor,
		fmt.Sprintf("ui-mark-confirm:%s:%s:%d", in.IterationID, in.TaskID, time.Now().UnixNano()),
	)
	if err != nil {
		return nil, mapC4cError(err)
	}
	st, _ := a.Store()
	var latestSeq int64
	if st != nil {
		latestSeq, _ = st.LatestEventSeq(ctx)
	}
	return map[string]any{
		"override":  ovr,
		"revision":  a.viewHub().Revision(),
		"latestSeq": latestSeq,
	}, nil
}

func (a *App) handleViewTaskPriority(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	actor, err := RequireHumanViewActor(req)
	if err != nil {
		return nil, err
	}
	st, err := a.Store()
	if err != nil {
		return nil, err
	}
	var in struct {
		IterationID     string `json:"iterationId"`
		TaskID          string `json:"taskId"`
		Priority        int    `json:"priority"`
		ExpectedVersion int64  `json:"expectedVersion,omitempty"`
	}
	if err := json.Unmarshal(req.Params, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid ui.iteration.task.priority params", nil)
	}
	in.IterationID = strings.TrimSpace(in.IterationID)
	in.TaskID = strings.TrimSpace(in.TaskID)
	if in.IterationID == "" || in.TaskID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId and taskId are required", nil)
	}
	it, err := st.GetIteration(ctx, in.IterationID)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iteration not found", nil)
		}
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	if it.Status == domain.IterationTerminated {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iteration is terminated", nil)
	}
	updated, err := st.UpdateTaskPriority(
		ctx,
		in.IterationID,
		in.TaskID,
		in.ExpectedVersion,
		in.Priority,
		fmt.Sprintf("ui-priority:%s:%s:%d", in.IterationID, in.TaskID, st.NowMs()),
		actor,
	)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) || errors.Is(err, domain.ErrVersionConflict) {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
		}
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	latestSeq, _ := st.LatestEventSeq(ctx)
	return map[string]any{
		"task":      updated,
		"revision":  a.viewHub().Revision(),
		"latestSeq": latestSeq,
	}, nil
}

func (a *App) handleViewTaskSkip(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	actor, err := RequireHumanViewActor(req)
	if err != nil {
		return nil, err
	}
	st, err := a.Store()
	if err != nil {
		return nil, err
	}
	var in struct {
		IterationID     string `json:"iterationId"`
		TaskID          string `json:"taskId"`
		Reason          string `json:"reason,omitempty"`
		ExpectedVersion int64  `json:"expectedVersion,omitempty"`
	}
	if err := json.Unmarshal(req.Params, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid ui.iteration.task.skip params", nil)
	}
	in.IterationID = strings.TrimSpace(in.IterationID)
	in.TaskID = strings.TrimSpace(in.TaskID)
	if in.IterationID == "" || in.TaskID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId and taskId are required", nil)
	}
	it, err := st.GetIteration(ctx, in.IterationID)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iteration not found", nil)
	}
	if it.Status == domain.IterationTerminated {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iteration is terminated", nil)
	}
	cur, err := st.GetTask(ctx, in.IterationID, in.TaskID)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "task not found", nil)
	}
	_, _, _, _, canSkip, _ := computeTaskCapabilities(it.Status, cur)
	if !canSkip {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, fmt.Sprintf("task in status %q cannot be skipped", cur.Status), nil)
	}
	ver := cur.Version
	if in.ExpectedVersion > 0 {
		ver = in.ExpectedVersion
	}
	reason := strings.TrimSpace(in.Reason)
	if reason == "" {
		reason = "skipped by operator"
	}
	updated, err := st.UpdateTaskStatus(
		ctx,
		in.IterationID,
		in.TaskID,
		ver,
		domain.TaskSkipped,
		reason,
		fmt.Sprintf("ui-skip:%s:%s:%d", in.IterationID, in.TaskID, st.NowMs()),
		actor,
	)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	}
	latestSeq, _ := st.LatestEventSeq(ctx)
	return map[string]any{
		"task":      updated,
		"revision":  a.viewHub().Revision(),
		"latestSeq": latestSeq,
	}, nil
}

func (a *App) handleViewTaskReopen(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	actor, err := RequireHumanViewActor(req)
	if err != nil {
		return nil, err
	}
	st, err := a.Store()
	if err != nil {
		return nil, err
	}
	var in struct {
		IterationID     string `json:"iterationId"`
		TaskID          string `json:"taskId"`
		Reason          string `json:"reason,omitempty"`
		ExpectedVersion int64  `json:"expectedVersion,omitempty"`
	}
	if err := json.Unmarshal(req.Params, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid ui.iteration.task.reopen params", nil)
	}
	in.IterationID = strings.TrimSpace(in.IterationID)
	in.TaskID = strings.TrimSpace(in.TaskID)
	if in.IterationID == "" || in.TaskID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId and taskId are required", nil)
	}
	it, err := st.GetIteration(ctx, in.IterationID)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iteration not found", nil)
	}
	if it.Status == domain.IterationTerminated {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iteration is terminated", nil)
	}
	cur, err := st.GetTask(ctx, in.IterationID, in.TaskID)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "task not found", nil)
	}
	_, _, _, _, _, canReopen := computeTaskCapabilities(it.Status, cur)
	if !canReopen {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, fmt.Sprintf("task in status %q cannot be reopened", cur.Status), nil)
	}
	ver := cur.Version
	if in.ExpectedVersion > 0 {
		ver = in.ExpectedVersion
	}
	reason := strings.TrimSpace(in.Reason)
	unsay := func() {}
	if reason == "" {
		reason = "reopened by operator"
	} else {
		// Before the task is free again: the scheduler may hand it out at once, and its brief has to say this.
		before, hErr := st.GetTaskHumanHint(ctx, in.IterationID, in.TaskID)
		if hErr == nil {
			hErr = st.SetTaskHumanHint(ctx, in.IterationID, in.TaskID, reason)
		}
		if hErr != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, fmt.Sprintf("keep what was said: %v", hErr), nil)
		}
		unsay = func() { _ = st.SetTaskHumanHint(ctx, in.IterationID, in.TaskID, before) }
	}
	eventID := fmt.Sprintf("ui-reopen:%s:%s:%d", in.IterationID, in.TaskID, st.NowMs())

	var updated domain.Task
	var affected []string
	if cur.Status == domain.TaskAccepted {
		res, rErr := dag.ReopenTask(ctx, st, in.IterationID, in.TaskID, ver, reason, eventID, actor)
		if rErr != nil {
			unsay()
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, rErr.Error(), nil)
		}
		updated = res.Task
		affected = res.AffectedDownstream
	} else {
		next := domain.TaskQueued
		if rMgr, rErr := a.RecoveryManager(); rErr == nil {
			// Work that is done and could only not be verified is not done over.
			reviewOnly, fErr := rMgr.PersonGoesOn(ctx, in.IterationID, in.TaskID)
			if fErr != nil {
				unsay()
				return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, fErr.Error(), nil)
			}
			if cur.Status == domain.TaskBlocked && (reviewOnly || cur.WaitReason == reconcile.WaitNoReviewer) {
				next = domain.TaskVerifying
			}
		}
		var uErr error
		updated, uErr = st.UpdateTaskStatus(ctx, in.IterationID, in.TaskID, ver, next, "", eventID, actor)
		if uErr != nil {
			unsay()
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, uErr.Error(), nil)
		}
	}
	if it.Status == domain.IterationCompleted {
		if it, err = st.ReopenCompletedIteration(ctx, in.IterationID, actor, "task reopened: "+reason); err != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, fmt.Sprintf("reopen the iteration: %v", err), nil)
		}
	}
	if it.Status == domain.IterationRunning {
		a.nudge(in.IterationID)
	}

	latestSeq, _ := st.LatestEventSeq(ctx)
	return map[string]any{
		"task":               updated,
		"affectedDownstream": affected,
		"revision":           a.viewHub().Revision(),
		"latestSeq":          latestSeq,
	}, nil
}

func (a *App) handleViewLifecyclePauseScheduling(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	actor, err := RequireHumanViewActor(req)
	if err != nil {
		return nil, err
	}
	var in struct {
		IterationID string `json:"iterationId"`
		Reason      string `json:"reason,omitempty"`
	}
	if err := json.Unmarshal(req.Params, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid pause-scheduling params", nil)
	}
	mgr, err := a.LifecycleManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.PauseScheduling(ctx, lifecycle.PauseRequest{
		IterationID: strings.TrimSpace(in.IterationID),
		Actor:       actor,
		Reason:      strings.TrimSpace(in.Reason),
	})
	if err != nil {
		return nil, mapC5bError(err)
	}
	return a.wrapViewResult(ctx, map[string]any{"result": res})
}

func (a *App) handleViewLifecyclePauseImmediate(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	actor, err := RequireHumanViewActor(req)
	if err != nil {
		return nil, err
	}
	var in struct {
		IterationID string `json:"iterationId"`
		Reason      string `json:"reason,omitempty"`
	}
	if err := json.Unmarshal(req.Params, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid pause-immediate params", nil)
	}
	mgr, err := a.LifecycleManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.PauseImmediate(ctx, lifecycle.PauseRequest{
		IterationID: strings.TrimSpace(in.IterationID),
		Actor:       actor,
		Reason:      strings.TrimSpace(in.Reason),
	})
	if err != nil {
		return nil, mapC5bError(err)
	}
	return a.wrapViewResult(ctx, map[string]any{"result": res})
}

func (a *App) handleViewLifecycleResume(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	actor, err := RequireHumanViewActor(req)
	if err != nil {
		return nil, err
	}
	var in struct {
		IterationID string `json:"iterationId"`
		Reason      string `json:"reason,omitempty"`
	}
	if err := json.Unmarshal(req.Params, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid resume params", nil)
	}
	mgr, err := a.LifecycleManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.Resume(ctx, lifecycle.ResumeRequest{
		IterationID: strings.TrimSpace(in.IterationID),
		Actor:       actor,
		Reason:      strings.TrimSpace(in.Reason),
	})
	if err != nil {
		return nil, mapC5bError(err)
	}
	return a.wrapViewResult(ctx, map[string]any{"result": res})
}

func (a *App) handleViewLifecycleConfirmRequest(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	actor, err := RequireHumanViewActor(req)
	if err != nil {
		return nil, err
	}
	var in struct {
		IterationID string                   `json:"iterationId"`
		Action      store.ConfirmationAction `json:"action"`
		Reason      string                   `json:"reason,omitempty"`
		TopicID     string                   `json:"topicId,omitempty"`
		SkipCard    bool                     `json:"skipCard,omitempty"`
		TTLSeconds  int64                    `json:"ttlSeconds,omitempty"`
	}
	if err := json.Unmarshal(req.Params, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid confirm.request params", nil)
	}
	var topicID string
	if !in.SkipCard {
		topicID = strings.TrimSpace(in.TopicID)
		if topicID == "" {
			topicID = strings.TrimSpace(req.Context.Topic)
		}
		if topicID == "" {
			if st, sErr := a.Store(); sErr == nil {
				topicID = st.GetIterationMainTopicID(ctx, strings.TrimSpace(in.IterationID))
			}
		}
	}
	mgr, err := a.LifecycleManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.RequestConfirmation(ctx, lifecycle.ConfirmRequest{
		IterationID: strings.TrimSpace(in.IterationID),
		Action:      in.Action,
		Actor:       actor,
		Reason:      strings.TrimSpace(in.Reason),
		TopicID:     topicID,
		TTLSeconds:  in.TTLSeconds,
	})
	if err != nil {
		return nil, mapC5bError(err)
	}
	return a.wrapViewResult(ctx, map[string]any{
		"confirmation": res.Confirmation,
		"cardPosted":   res.CardPosted,
		"topicId":      topicID,
	})
}

func (a *App) handleViewLifecycleConfirmCancel(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	actor, err := RequireHumanViewActor(req)
	if err != nil {
		return nil, err
	}
	var in struct {
		ConfirmationID string `json:"confirmationId"`
	}
	if err := json.Unmarshal(req.Params, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid confirm.cancel params", nil)
	}
	mgr, err := a.LifecycleManager()
	if err != nil {
		return nil, err
	}
	conf, err := mgr.CancelConfirmation(ctx, strings.TrimSpace(in.ConfirmationID), actor)
	if err != nil {
		return nil, mapC5bError(err)
	}
	return a.wrapViewResult(ctx, map[string]any{"confirmation": conf})
}

func (a *App) handleViewLifecycleTerminate(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	actor, err := RequireHumanViewActor(req)
	if err != nil {
		return nil, err
	}
	var in struct {
		IterationID    string `json:"iterationId"`
		ConfirmationID string `json:"confirmationId"`
		Confirmed      bool   `json:"confirmed"`
		Reason         string `json:"reason,omitempty"`
	}
	if err := json.Unmarshal(req.Params, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid terminate params", nil)
	}
	mgr, err := a.LifecycleManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.Terminate(ctx, lifecycle.TerminateRequest{
		IterationID:    strings.TrimSpace(in.IterationID),
		Actor:          actor,
		Reason:         strings.TrimSpace(in.Reason),
		ConfirmationID: strings.TrimSpace(in.ConfirmationID),
		Confirmed:      in.Confirmed,
	})
	if err != nil {
		return nil, mapC5bError(err)
	}
	return a.wrapViewResult(ctx, map[string]any{"result": res})
}

func (a *App) handleViewLifecycleDelete(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	actor, err := RequireHumanViewActor(req)
	if err != nil {
		return nil, err
	}
	var in struct {
		IterationID    string `json:"iterationId"`
		ConfirmationID string `json:"confirmationId"`
		Confirmed      bool   `json:"confirmed"`
		Reason         string `json:"reason,omitempty"`
	}
	if err := json.Unmarshal(req.Params, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid delete params", nil)
	}
	mgr, err := a.LifecycleManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.Delete(ctx, lifecycle.DeleteRequest{
		IterationID:    strings.TrimSpace(in.IterationID),
		Actor:          actor,
		Reason:         strings.TrimSpace(in.Reason),
		ConfirmationID: strings.TrimSpace(in.ConfirmationID),
		Confirmed:      in.Confirmed,
	})
	if err != nil {
		return nil, mapC5bError(err)
	}
	return a.wrapViewResult(ctx, map[string]any{"result": res})
}

func (a *App) wrapViewResult(ctx context.Context, payload map[string]any) (map[string]any, error) {
	st, _ := a.Store()
	var latestSeq int64
	if st != nil {
		latestSeq, _ = st.LatestEventSeq(ctx)
	}
	payload["revision"] = a.viewHub().Revision()
	payload["latestSeq"] = latestSeq
	return payload, nil
}
