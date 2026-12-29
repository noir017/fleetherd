package rework

import (
	"context"
	"errors"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/execution"
	"github.com/noir017/fleetherd/plugins/iteration/internal/recovery"
	"github.com/noir017/fleetherd/plugins/iteration/internal/roles"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/verification"
)

const (
	// DefaultMaxReworks is the default number of automatic rework attempts before manager intervention.
	DefaultMaxReworks = store.DefaultMaxReworks
	// DefaultMaxManagerInterventions is the default number of manager intervention attempts before blocking for human.
	DefaultMaxManagerInterventions = store.DefaultMaxManagerInterventions

	// SubmitInterventionToolName is the bound MCP tool name declared in fleetherd-gateway-plugin.json.
	SubmitInterventionToolName = "submit_rework_intervention"
	// SubmitInterventionActionID is the sessions.call action ID backing submit_rework_intervention.
	SubmitInterventionActionID = "manager.submit_intervention"
	// ExposedSubmitInterventionToolName is the full MCP tool name exposed to manager agents.
	ExposedSubmitInterventionToolName = "iteration_submit_rework_intervention"

	DefaultManagerPurpose = domain.PurposeManager
	DefaultLeaseTTL       = 10 * time.Minute
	DefaultMaxReminders   = 2
)

var (
	ErrInvalidInput      = errors.New("rework: invalid input")
	ErrSessionNotBound   = errors.New("rework: conversation is not bound to a manager intervention")
	ErrAgentMismatch     = errors.New("rework: verified agent does not match bound manager")
	ErrSessionClosed     = errors.New("rework: manager intervention session is closed")
	ErrTopicsUnavailable = errors.New("rework: gateway topics client is unavailable")
	ErrUnapprovedWorker  = errors.New("rework: target worker is not an approved worker candidate for this iteration")
)

type TriggerSource string

const (
	SourceVerificationRejected TriggerSource = "verification_rejected"
	SourceHumanRejected        TriggerSource = "human_rejected"
	SourceLandingFailed        TriggerSource = "landing_failed"
	SourceExecutionFailed      TriggerSource = "execution_failed"
)

func (s TriggerSource) Valid() bool {
	switch s {
	case SourceVerificationRejected, SourceHumanRejected, SourceLandingFailed, SourceExecutionFailed:
		return true
	default:
		return false
	}
}

type Action string

const (
	ActionRework             Action = "rework"
	ActionManagerIntervene   Action = "manager_intervene"
	ActionManagerLeaseHeld   Action = "manager_lease_held"
	ActionBlockedHuman       Action = "blocked_human"
	ActionIgnoredNonCounting Action = "ignored_non_counting"
	ActionDeduplicated       Action = "deduplicated"
	ActionIterationPaused    Action = "iteration_paused"
	ActionIterationEnded     Action = "iteration_ended"
)

type InterventionAction string

const (
	InterventionReassign       InterventionAction = "reassign"
	InterventionSplit          InterventionAction = "split"
	InterventionChangeApproach InterventionAction = "change_approach"
	InterventionEscalate       InterventionAction = "escalate"
)

func (a InterventionAction) Valid() bool {
	switch a {
	case InterventionReassign, InterventionSplit, InterventionChangeApproach, InterventionEscalate:
		return true
	default:
		return false
	}
}

// TriedEntry summarizes one rework or manager-intervention attempt for the human block report.
type TriedEntry struct {
	Kind      string   `json:"kind"` // rework | manager_intervention
	Number    int      `json:"number"`
	Source    string   `json:"source,omitempty"`
	AgentID   string   `json:"agentId,omitempty"`
	Action    string   `json:"action,omitempty"`
	Summary   string   `json:"summary,omitempty"`
	Findings  []string `json:"findings,omitempty"`
	AttemptNo int      `json:"attemptNo,omitempty"`
}

// BlockReport explains clearly to the human why a task is blocked: where it is stuck,
// what was already tried, and what decision is required from the human.
type BlockReport struct {
	IterationID    string       `json:"iterationId"`
	TaskID         string       `json:"taskId"`
	Reason         string       `json:"reason"`
	StuckOn        string       `json:"stuckOn"`
	Tried          []TriedEntry `json:"tried"`
	DecisionNeeded string       `json:"decisionNeeded"`
	BlockedAt      int64        `json:"blockedAt"`
}

// TriggerInput describes a rejection or failure event that may trigger rework, manager intervention, or human block.
type TriggerInput struct {
	IterationID          string                      `json:"iterationId"`
	TaskID               string                      `json:"taskId"`
	TriggerKey           string                      `json:"triggerKey"`
	Source               TriggerSource               `json:"source"`
	AttemptNo            int                         `json:"attemptNo,omitempty"`
	VerificationNo       int                         `json:"verificationNo,omitempty"`
	AcceptanceNo         int                         `json:"acceptanceNo,omitempty"`
	Summary              string                      `json:"summary,omitempty"`
	Reason               string                      `json:"reason,omitempty"`
	Findings             []string                    `json:"findings,omitempty"`
	Evidence             []verification.EvidenceItem `json:"evidence,omitempty"`
	ArtifactManifestHash string                      `json:"artifactManifestHash,omitempty"`
	FailureSignal        *recovery.FailureSignal     `json:"failureSignal,omitempty"`
	// To skips what comes before it: recovery.LastManager the rework, recovery.LastPerson the main agent too.
	To recovery.Last `json:"to,omitempty"`
	// WaitReason is the task's wait_reason when it ends with the person, and Decision what they have to decide or do.
	WaitReason     string   `json:"waitReason,omitempty"`
	Decision       string   `json:"decision,omitempty"`
	ApprovedAgents []string `json:"approvedAgents,omitempty"`
	ManagerPurpose string   `json:"managerPurpose,omitempty"`
	Actor          string   `json:"actor,omitempty"`
}

// HandleResult reports the deterministic action taken for a rework trigger.
type HandleResult struct {
	IterationID          string                `json:"iterationId"`
	TaskID               string                `json:"taskId"`
	TriggerKey           string                `json:"triggerKey"`
	Action               Action                `json:"action"`
	Deduplicated         bool                  `json:"deduplicated,omitempty"`
	Counted              bool                  `json:"counted"`
	ReworkCount          int                   `json:"reworkCount"`
	MaxReworks           int                   `json:"maxReworks"`
	ManagerInterventions int                   `json:"managerInterventions"`
	MaxManager           int                   `json:"maxManagerInterventions"`
	ReusedSession        bool                  `json:"reusedSession,omitempty"`
	AttemptNo            int                   `json:"attemptNo,omitempty"`
	InterventionNo       int                   `json:"interventionNo,omitempty"`
	TopicID              string                `json:"topicId,omitempty"`
	AgentID              string                `json:"agentId,omitempty"`
	PlannerLeaseToken    string                `json:"plannerLeaseToken,omitempty"`
	FailureClass         recovery.FailureClass `json:"failureClass,omitempty"`
	BlockReport          *BlockReport          `json:"blockReport,omitempty"`
}

// SplitSubtaskSpec describes one subtask proposed when the manager splits a stuck task.
type SplitSubtaskSpec struct {
	ID                 string   `json:"id"`
	Title              string   `json:"title"`
	Description        string   `json:"description,omitempty"`
	AcceptanceCriteria string   `json:"acceptanceCriteria,omitempty"`
	DependsOn          []string `json:"dependsOn,omitempty"`
	Priority           *int     `json:"priority,omitempty"`
}

// SubmitInterventionResponse is returned to the manager agent from submit_rework_intervention.
type SubmitInterventionResponse struct {
	Accepted           bool               `json:"accepted"`
	Deduplicated       bool               `json:"deduplicated"`
	IterationID        string             `json:"iterationId"`
	TaskID             string             `json:"taskId"`
	InterventionNo     int                `json:"interventionNo"`
	DecisionID         string             `json:"decisionId"`
	Action             InterventionAction `json:"action"`
	DispatchedAttempt  int                `json:"dispatchedAttempt,omitempty"`
	DispatchedTopicID  string             `json:"dispatchedTopicId,omitempty"`
	CreatedSubtasks    []string           `json:"createdSubtasks,omitempty"`
	PendingPlanApprove bool               `json:"pendingPlanApproval,omitempty"`
	BlockReport        *BlockReport       `json:"blockReport,omitempty"`
}

// ReconcileReport summarizes recovery of active manager intervention sessions after restart.
type ReconcileReport struct {
	Checked      int `json:"checked"`
	StillRunning int `json:"stillRunning"`
	Reminded     int `json:"reminded"`
	Failed       int `json:"failed"`
	Errors       int `json:"errors"`
}

// WorkerStarter abstracts execution.Manager.StartAttempt for rework dispatch.
type WorkerStarter interface {
	StartAttempt(ctx context.Context, req execution.StartAttemptRequest) (*execution.StartAttemptResult, error)
}

// SlotTaker is what a WorkerStarter also is when work slots are limited: TakeSlot takes the slot the attempt will run
// in, or says there is none. Taking it twice for the same operation is taking it once.
type SlotTaker interface {
	TakeSlot(ctx context.Context, req execution.StartAttemptRequest) error
}

// VerifierInvalidator abstracts verification.Manager.InvalidateForRework.
type VerifierInvalidator interface {
	InvalidateForRework(ctx context.Context, iterationID, taskID, reason, actor string) (int, error)
}

// PlannerLeaseClient abstracts C3c's single-active-planner lease.
type PlannerLeaseClient interface {
	AcquirePlannerLease(ctx context.Context, iterationID, sessionID string, ttl time.Duration) (store.PlannerLease, error)
	ReleasePlannerLease(ctx context.Context, iterationID, sessionID, token string) (bool, error)
}

// AvailabilityProvider returns runtime agent availability states for role selection.
type AvailabilityProvider interface {
	States(ctx context.Context, iterationID string) (map[string]roles.AgentAvailability, error)
}

type AvailabilityFunc func(ctx context.Context, iterationID string) (map[string]roles.AgentAvailability, error)

func (f AvailabilityFunc) States(ctx context.Context, iterationID string) (map[string]roles.AgentAvailability, error) {
	return f(ctx, iterationID)
}
