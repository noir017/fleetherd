package recovery

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

var (
	ErrInvalidInput = errors.New("recovery: invalid input")
)

// FailureClass is what kind of trouble a failure is; next.go says what follows each.
type FailureClass string

const (
	ClassTransient        FailureClass = "transient"
	ClassSilent           FailureClass = "silent"
	ClassAgentError       FailureClass = "agent_error"
	ClassSessionBroken    FailureClass = "session_broken"
	ClassNoResult         FailureClass = "no_result"
	ClassTaskFailed       FailureClass = "task_failed"
	ClassAgentQuota       FailureClass = "agent_quota"
	ClassAgentUnavailable FailureClass = "agent_unavailable"
	ClassAgentSignedOut   FailureClass = "agent_signed_out"
	ClassNotAuthorized    FailureClass = "not_authorized"
	ClassEnvironment      FailureClass = "environment"
	ClassPermission       FailureClass = "permission"
	ClassCancelled        FailureClass = "cancelled"
	ClassUnknownOutcome   FailureClass = "unknown_outcome"
)

// ExternalEffectRisk describes whether the interrupted step could have already produced
// an external side effect that must not be blindly repeated.
type ExternalEffectRisk int

const (
	EffectNone                 ExternalEffectRisk = 0
	EffectLocalWorkspace       ExternalEffectRisk = 1
	EffectExternalIrreversible ExternalEffectRisk = 2
)

// FailureSignal carries all observed error/context signals from a failed turn or RPC call.
type FailureSignal struct {
	TurnFailureReason       string             `json:"turnFailureReason,omitempty"`
	ErrorMessage            string             `json:"errorMessage,omitempty"`
	RPCCode                 int                `json:"rpcCode,omitempty"` // read from ErrorMessage when 0
	OperationID             string             `json:"operationId,omitempty"`
	DisconnectedAfterSubmit bool               `json:"disconnectedAfterSubmit,omitempty"`
	ExternalEffectRisk      ExternalEffectRisk `json:"externalEffectRisk,omitempty"`
	ActionKind              string             `json:"actionKind,omitempty"`
	ResetsAtMs              int64              `json:"resetsAtMs,omitempty"`
	RetryAfterMs            int64              `json:"retryAfterMs,omitempty"`

	ReportedByAgent bool `json:"reportedByAgent,omitempty"` // ErrorMessage is the agent's own account of the job
	NoResult        bool `json:"noResult,omitempty"`        // it ended without handing anything in, reminders included
	NotAuthorized   bool `json:"notAuthorized,omitempty"`   // the iteration has no permission at the moment
	Retryable       bool `json:"retryable,omitempty"`       // whoever reports it knows that trying again may help
}

// Classification is the deterministic output of Classify.
type Classification struct {
	Class         FailureClass `json:"class"`
	Reason        string       `json:"reason"`
	SafeToRetry   bool         `json:"safeToRetry"`
	MustReconcile bool         `json:"mustReconcile"`
	ResetsAtMs    int64        `json:"resetsAtMs,omitempty"`
	RetryAfterMs  int64        `json:"retryAfterMs,omitempty"`
}

// Policy holds the waiting times. How often something is tried is in next.go.
type Policy struct {
	InitialBackoff             time.Duration
	MaxBackoff                 time.Duration
	QuotaCooldownDefault       time.Duration
	UnavailableCooldownDefault time.Duration
	RecoveryCheckIntervals     []time.Duration
}

// DefaultPolicy returns bounded, non-tight-polling defaults for I28/I29.
func DefaultPolicy() Policy {
	return Policy{
		InitialBackoff:             30 * time.Second,
		MaxBackoff:                 15 * time.Minute,
		QuotaCooldownDefault:       15 * time.Minute,
		UnavailableCooldownDefault: 5 * time.Minute,
		RecoveryCheckIntervals: []time.Duration{
			5 * time.Minute,
			15 * time.Minute,
			30 * time.Minute,
			60 * time.Minute,
		},
	}
}

func (p Policy) normalized() Policy {
	def := DefaultPolicy()
	if p.InitialBackoff <= 0 {
		p.InitialBackoff = def.InitialBackoff
	}
	if p.MaxBackoff < p.InitialBackoff {
		p.MaxBackoff = max(def.MaxBackoff, p.InitialBackoff)
	}
	if p.QuotaCooldownDefault <= 0 {
		p.QuotaCooldownDefault = def.QuotaCooldownDefault
	}
	if p.UnavailableCooldownDefault <= 0 {
		p.UnavailableCooldownDefault = def.UnavailableCooldownDefault
	}
	if len(p.RecoveryCheckIntervals) == 0 {
		p.RecoveryCheckIntervals = def.RecoveryCheckIntervals
	}
	return p
}

// OperationStatus mirrors gateway operations.get statuses.
type OperationStatus string

const (
	OperationRunning   OperationStatus = "running"
	OperationSucceeded OperationStatus = "succeeded"
	OperationFailed    OperationStatus = "failed"
	OperationUnknown   OperationStatus = "unknown"
	OperationNotFound  OperationStatus = "not_found"
)

// OperationRecord is the subset of gateway operations.get needed for I28 reconciliation.
type OperationRecord struct {
	Status  OperationStatus `json:"status"`
	Method  string          `json:"method,omitempty"`
	Result  json.RawMessage `json:"result,omitempty"`
	Message string          `json:"message,omitempty"`
}

// OperationsClient queries the gateway's operations.get capability.
type OperationsClient interface {
	GetOperation(ctx context.Context, operationID string) (OperationRecord, error)
}

// HealthObservation reports an observed or probed agent availability state.
type HealthObservation struct {
	AgentID       string `json:"agentId"`
	Available     bool   `json:"available"`
	Status        string `json:"status,omitempty"` // available | quota_exhausted | unavailable
	Reason        string `json:"reason,omitempty"`
	CooldownUntil int64  `json:"cooldownUntil,omitempty"`
	// QuotaSeenAt is of when the gateway knows that there is quota left; 0 when it cannot read this agent's quota.
	QuotaSeenAt int64 `json:"quotaSeenAt,omitempty"`
}

// HealthProbe is the read-only seam for a future gateway agents.health capability.
// When nil, recovery uses low-frequency cooldown expiry + single-task canary resume.
type HealthProbe interface {
	CheckAgent(ctx context.Context, agentID string) (HealthObservation, bool, error)
}

// TriggerScheduler schedules low-frequency wakeup triggers without busy polling.
type TriggerScheduler interface {
	ScheduleAt(ctx context.Context, key string, at time.Time, payload map[string]any) error
}

// DispatchRequest asks for one stage of a job to be done again.
type DispatchRequest struct {
	IterationID     string               `json:"iterationId"`
	TaskID          string               `json:"taskId"`
	Stage           store.RecoveryStage  `json:"stage"`
	Candidate       domain.RoleCandidate `json:"candidate"` // empty for RecoveryStageLand
	PreservedCwd    string               `json:"preservedCwd,omitempty"`
	WorktreeRelPath string               `json:"worktreeRelPath,omitempty"`
	OperationID     string               `json:"operationId"` // the same for the same step, however often it is asked for
	HandoffBrief    string               `json:"handoffBrief,omitempty"`
	ResumeReason    string               `json:"resumeReason"`
}

// DispatchResult reports the dispatched attempt details.
type DispatchResult struct {
	AttemptNo int    `json:"attemptNo"`
	TopicID   string `json:"topicId,omitempty"`
	Replayed  bool   `json:"replayed,omitempty"`
}

// ErrNotNow: nothing was started and nothing went wrong (no free slot, no permission, the gateway is going away). Asked
// again later. An Escalator says it too.
var ErrNotNow = errors.New("recovery: cannot be started right now")

// Dispatcher does one stage of a job again. It is called without recovery's lock held. A try that ended at once is still
// a try: its failure comes back through HandleFailure. An error means that there was none.
type Dispatcher interface {
	Dispatch(ctx context.Context, req DispatchRequest) (DispatchResult, error)
}

// Escalation is a failure that recovery hands on: to rework, the manager agent or the person.
type Escalation struct {
	IterationID string
	TaskID      string
	Stage       store.RecoveryStage
	AttemptNo   int
	To          Last // LastRework, LastManager or LastPerson
	Class       FailureClass
	Code        string // wait_reason of the task when it ends with the person
	Reason      string // one sentence for whoever gets it
	Detail      string // the error as it was reported
}

// EscalationResult says what became of it. KeepSlot: a worker is at it again, in the slot the task held.
type EscalationResult struct {
	KeepSlot bool
}

// Escalator takes an Escalation; the same one twice has one effect. It is called without recovery's lock held.
type Escalator interface {
	Escalate(ctx context.Context, e Escalation) (EscalationResult, error)
}

// SiteSnapshot captures preserved workspace, git, artifact, and prior-attempt state for a successor.
type SiteSnapshot struct {
	IterationID       string   `json:"iterationId"`
	TaskID            string   `json:"taskId"`
	PreviousAttemptNo int      `json:"previousAttemptNo"`
	PreviousAgentID   string   `json:"previousAgentId,omitempty"`
	PreviousTopicID   string   `json:"previousTopicId,omitempty"`
	PreviousSummary   string   `json:"previousSummary,omitempty"`
	Host              string   `json:"host,omitempty"`
	Cwd               string   `json:"cwd,omitempty"`
	WorktreeRelPath   string   `json:"worktreeRelPath,omitempty"`
	GitHead           string   `json:"gitHead,omitempty"`
	GitStatus         string   `json:"gitStatus,omitempty"`
	RecentCommits     []string `json:"recentCommits,omitempty"`
	Artifacts         []string `json:"artifacts,omitempty"`
	InspectionNote    string   `json:"inspectionNote,omitempty"`
}

// ReconcileVerdict summarizes the result of reconciling an unknown-outcome failure.
type ReconcileVerdict string

const (
	VerdictSucceeded    ReconcileVerdict = "succeeded"
	VerdictStillRunning ReconcileVerdict = "still_running"
	VerdictNotCommitted ReconcileVerdict = "not_committed"
	VerdictNeedsHuman   ReconcileVerdict = "needs_human"
)

// ReconcileResult describes what reconciliation discovered and whether retrying is safe.
type ReconcileResult struct {
	Verdict     ReconcileVerdict `json:"verdict"`
	Evidence    string           `json:"evidence"`
	ReceiptID   string           `json:"receiptId,omitempty"`
	OperationID string           `json:"operationId,omitempty"`
	SafeToRetry bool             `json:"safeToRetry"`
}

// HandleFailureRequest is the entry point when an attempt or dispatch fails.
type HandleFailureRequest struct {
	IterationID    string              `json:"iterationId"`
	TaskID         string              `json:"taskId"`
	AttemptNo      int                 `json:"attemptNo"`
	AgentID        string              `json:"agentId"`
	Role           domain.RoleName     `json:"role,omitempty"`
	Stage          store.RecoveryStage `json:"stage,omitempty"` // from Role when empty
	TopicID        string              `json:"topicId,omitempty"`
	Host           string              `json:"host,omitempty"`
	Cwd            string              `json:"cwd,omitempty"`
	WorktreeRel    string              `json:"worktreeRel,omitempty"`
	ApprovedAgents map[string]struct{} `json:"-"`
	Signal         FailureSignal       `json:"signal"`
	Actor          string              `json:"actor,omitempty"`
}

// HandleFailureResult describes the exact recovery decision taken.
type HandleFailureResult struct {
	Action         string                   `json:"action"`
	Classification Classification           `json:"classification"`
	Reconcile      *ReconcileResult         `json:"reconcile,omitempty"`
	NextCandidate  *domain.RoleCandidate    `json:"nextCandidate,omitempty"`
	Dispatched     *DispatchResult          `json:"dispatched,omitempty"`
	KeepSlot       bool                     `json:"keepSlot"` // the job goes on in the slot it holds; otherwise the slot is free
	HandoffBrief   string                   `json:"handoffBrief,omitempty"`
	SiteSnapshot   *SiteSnapshot            `json:"siteSnapshot,omitempty"`
	NextRetryAt    int64                    `json:"nextRetryAt,omitempty"`
	NextCheckAt    int64                    `json:"nextCheckAt,omitempty"`
	TaskStatus     domain.TaskStatus        `json:"taskStatus,omitempty"`
	Recovery       store.TaskRecoveryRecord `json:"recovery"`
}

// RecoveryTickResult summarizes work performed during one low-frequency recovery tick.
type RecoveryTickResult struct {
	RetriedTasks     []string `json:"retriedTasks,omitempty"`
	RecoveredAgents  []string `json:"recoveredAgents,omitempty"`
	ResumedTasks     []string `json:"resumedTasks,omitempty"`
	StillWaiting     []string `json:"stillWaiting,omitempty"`
	NextCheckAt      int64    `json:"nextCheckAt,omitempty"`
	ProbeChecksRun   int      `json:"probeChecksRun"`
	DispatchFailures int      `json:"dispatchFailures"`
}

// PluginOperationsClient calls gateway operations.get over a live gatewayplugin.Plugin.
type PluginOperationsClient struct {
	Plugin *gatewayplugin.Plugin
}

// GetOperation queries the gateway's operations.get capability.
func (c *PluginOperationsClient) GetOperation(ctx context.Context, operationID string) (OperationRecord, error) {
	if c == nil || c.Plugin == nil {
		return OperationRecord{Status: OperationUnknown}, nil
	}
	raw, err := c.Plugin.Call(ctx, "operations.get", map[string]any{"operationId": operationID})
	if err != nil {
		return OperationRecord{}, err
	}
	var wire struct {
		Status string          `json:"status"`
		Method string          `json:"method"`
		Result json.RawMessage `json:"result"`
		Error  *struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(raw, &wire); err != nil {
		return OperationRecord{}, err
	}
	rec := OperationRecord{
		Status: OperationStatus(wire.Status),
		Method: wire.Method,
		Result: wire.Result,
	}
	if wire.Error != nil {
		rec.Message = wire.Error.Message
	}
	return rec, nil
}
