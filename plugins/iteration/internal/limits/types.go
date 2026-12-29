package limits

import (
	"context"
	"errors"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/recovery"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

const (
	GateName            = "run_limits_and_quota"
	ResumeTriggerPrefix = "limits:resume:"

	CodeOutsideTimeWindow   = "outside_time_window"
	CodeDeadlineReached     = "deadline_reached"
	CodeTaskLimitReached    = "task_limit_reached"
	CodeDailyTokenLimit     = "daily_token_limit"
	CodeManagerTokenLimit   = "manager_daily_token_limit"
	CodeQuotaExhausted      = "quota_exhausted"
	CodeQuotaBelowThreshold = "quota_below_threshold"
	CodeHostOffline         = "host_offline"
	CodeAgentCooldown       = "agent_cooldown"
	CodeAgentUnavailable    = "agent_unavailable"

	UsageStatusNone    = "none"
	UsageStatusKnown   = "known"
	UsageStatusPartial = "partial"
	UsageStatusUnknown = "unknown"
)

var (
	ErrInvalidInput = errors.New("limits: invalid input")
)

// TimeWindow defines a recurring local-time allowed window in the iteration's timezone.
// If End < Start (e.g. Start="22:00", End="06:00"), the window crosses midnight into the next day.
// Empty DaysOfWeek applies to every day of the week (0=Sunday .. 6=Saturday).
type TimeWindow struct {
	DaysOfWeek []int  `json:"daysOfWeek,omitempty"`
	Start      string `json:"start"`
	End        string `json:"end"`
}

// Config holds I31 (time windows, deadline, max tasks) and I32 (daily token budgets, quota protection) settings.
type Config struct {
	IterationID             string             `json:"iterationId"`
	Timezone                string             `json:"timezone,omitempty"`
	Windows                 []TimeWindow       `json:"windows,omitempty"`
	DeadlineAt              int64              `json:"deadlineAt,omitempty"`
	MaxTasks                int                `json:"maxTasks,omitempty"`
	ManagerDailyTokenLimit  int64              `json:"managerDailyTokenLimit,omitempty"`
	WorkerDailyTokenLimit   int64              `json:"workerDailyTokenLimit,omitempty"`
	ReviewerDailyTokenLimit int64              `json:"reviewerDailyTokenLimit,omitempty"`
	MinQuotaRemaining       float64            `json:"minQuotaRemaining,omitempty"`
	AgentMinQuotaRemaining  map[string]float64 `json:"agentMinQuotaRemaining,omitempty"`
	UpdatedAt               int64              `json:"updatedAt,omitempty"`
}

// ScopeUsageSummary reports daily token usage and completeness for a single role scope.
type ScopeUsageSummary struct {
	Scope             domain.UsageScope `json:"scope"`
	KnownTokens       int64             `json:"knownTokens"`
	InputTokens       int64             `json:"inputTokens"`
	OutputTokens      int64             `json:"outputTokens"`
	ReportedTurns     int               `json:"reportedTurns"`
	UnknownUsageTurns int               `json:"unknownUsageTurns"`
	PartialUsageTurns int               `json:"partialUsageTurns"`
	UsageStatus       string            `json:"usageStatus"` // none | known | partial | unknown
	DailyLimit        int64             `json:"dailyLimit,omitempty"`
	Exceeded          bool              `json:"exceeded"`
	Warning           string            `json:"warning,omitempty"`
}

// DailyUsageReport aggregates separate daily usage across manager, worker, and reviewer scopes.
type DailyUsageReport struct {
	DayKey               string            `json:"dayKey"`
	Manager              ScopeUsageSummary `json:"manager"`
	Worker               ScopeUsageSummary `json:"worker"`
	Reviewer             ScopeUsageSummary `json:"reviewer"`
	ExecutionTotalTokens int64             `json:"executionTotalTokens"`
	ExecutionDailyLimit  int64             `json:"executionDailyLimit,omitempty"`
	ExecutionExceeded    bool              `json:"executionExceeded"`
	HasUnknownUsage      bool              `json:"hasUnknownUsage"`
	UnknownUsageWarning  string            `json:"unknownUsageWarning,omitempty"`
}

// AgentQuotaSnapshot describes one candidate agent's evaluated quota status.
// Unknown quota is explicitly marked QuotaStatus="unknown" and MinRemaining=nil (never 0).
type AgentQuotaSnapshot struct {
	AgentID      string                                `json:"agentId"`
	HostStatus   gatewayplugin.AgentHostStatus         `json:"hostStatus,omitempty"`
	Availability gatewayplugin.AgentAvailabilityStatus `json:"availability,omitempty"`
	QuotaStatus  gatewayplugin.AgentQuotaStatus        `json:"quotaStatus"`
	MinRemaining *float64                              `json:"minRemaining,omitempty"`
	Threshold    float64                               `json:"threshold,omitempty"`
	Protected    bool                                  `json:"protected"`
	Exhausted    bool                                  `json:"exhausted"`
	ResetsAt     *int64                                `json:"resetsAt,omitempty"`
	Pools        []gatewayplugin.AgentQuotaPool        `json:"pools,omitempty"`
	Note         string                                `json:"note,omitempty"`
}

// Status summarizes the current I31/I32 evaluation for an iteration at a point in time.
type Status struct {
	IterationID     string                 `json:"iterationId"`
	IterationStatus domain.IterationStatus `json:"iterationStatus,omitempty"`
	HumanPaused     bool                   `json:"humanPaused"`
	Timezone        string                 `json:"timezone"`
	DayKey          string                 `json:"dayKey"`
	EvaluatedAt     int64                  `json:"evaluatedAt"`
	Allowed         bool                   `json:"allowed"`
	BlockCode       string                 `json:"blockCode,omitempty"`
	BlockReason     string                 `json:"blockReason,omitempty"`
	NextRunnableAt  int64                  `json:"nextRunnableAt,omitempty"`
	InTimeWindow    bool                   `json:"inTimeWindow"`
	DeadlineAt      int64                  `json:"deadlineAt,omitempty"`
	UsedTasks       int                    `json:"usedTasks"`
	MaxTasks        int                    `json:"maxTasks,omitempty"`
	Usage           DailyUsageReport       `json:"usage"`
	Agents          []AgentQuotaSnapshot   `json:"agents,omitempty"`
}

// ManagerBudgetDecision reports whether the manager agent is within its separate daily token limit.
type ManagerBudgetDecision struct {
	IterationID    string `json:"iterationId"`
	DayKey         string `json:"dayKey"`
	Allowed        bool   `json:"allowed"`
	Code           string `json:"code,omitempty"`
	Reason         string `json:"reason,omitempty"`
	UsedTokens     int64  `json:"usedTokens"`
	DailyLimit     int64  `json:"dailyLimit,omitempty"`
	UsageStatus    string `json:"usageStatus"`
	Warning        string `json:"warning,omitempty"`
	NextRunnableAt int64  `json:"nextRunnableAt,omitempty"`
}

// TurnUsageInput supplies a completed turn's usage (or nil when the harness/gateway reported no usage).
type TurnUsageInput struct {
	IterationID    string                        `json:"iterationId"`
	Scope          domain.UsageScope             `json:"scope"`
	TaskID         string                        `json:"taskId,omitempty"`
	AttemptNo      int                           `json:"attemptNo,omitempty"`
	TopicID        string                        `json:"topicId,omitempty"`
	TurnID         string                        `json:"turnId,omitempty"`
	AgentID        string                        `json:"agentId,omitempty"`
	IdempotencyKey string                        `json:"idempotencyKey,omitempty"`
	OccurredAt     int64                         `json:"occurredAt,omitempty"`
	Usage          *gatewayplugin.TopicTurnUsage `json:"usage,omitempty"`
}

// TurnUsageResult summarizes the outcome of recording one turn's usage.
type TurnUsageResult struct {
	IterationID    string            `json:"iterationId"`
	Scope          domain.UsageScope `json:"scope"`
	DayKey         string            `json:"dayKey"`
	UsageStatus    string            `json:"usageStatus"` // known | partial | unknown
	TotalTokens    int64             `json:"totalTokens,omitempty"`
	IdempotencyKey string            `json:"idempotencyKey"`
	Replayed       bool              `json:"replayed"`
	Warning        string            `json:"warning,omitempty"`
}

// HealthProvider queries read-only agent health and quota snapshots from the gateway (G1).
type HealthProvider interface {
	GetAgentsHealth(ctx context.Context, agentIDs []string) ([]gatewayplugin.AgentHealthRecord, error)
}

// TriggerScheduler schedules and cancels one-shot resume triggers via gateway triggers.manage.
type TriggerScheduler interface {
	ScheduleResume(ctx context.Context, key string, at time.Time, payload map[string]any) error
	CancelResume(ctx context.Context, key string) error
}

// Waker resumes scheduling for an iteration when a time window, daily cycle, or quota resets.
type Waker interface {
	Wake(ctx context.Context, req scheduler.WakeRequest) (scheduler.WakeResult, error)
}

// RecoveryHooks bridges gateway.agents health events to C5a recovery without waiting for low-frequency ticks.
type RecoveryHooks interface {
	RecordAgentHealth(ctx context.Context, obs recovery.HealthObservation) (store.AgentHealthRecord, error)
	TickRecovery(ctx context.Context, iterationID string, approvedAgents map[string]struct{}) (*recovery.RecoveryTickResult, error)
}
