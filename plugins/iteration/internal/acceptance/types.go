package acceptance

import (
	"context"
	"errors"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/verification"
)

var (
	ErrInvalidInput          = errors.New("acceptance: invalid input")
	ErrHumanActorRequired    = errors.New("acceptance: human actor is required")
	ErrReasonRequired        = errors.New("acceptance: rejection reason is required")
	ErrVerificationRequired  = errors.New("acceptance: valid passing or waived verification is required before acceptance")
	ErrStaleAcceptance       = errors.New("acceptance: artifacts or attempt changed; old acceptance or approval is invalid")
	ErrArtifactNotVerified   = errors.New("acceptance: one or more artifacts are missing or modified")
	ErrLandingFailed         = errors.New("acceptance: pre-accept check or landing failed")
	ErrIterationTerminated   = errors.New("the iteration is terminated: nothing of it is accepted or done over any more")
	ErrTaskNotReadyForAccept = errors.New("acceptance: task is not ready for acceptance")
)

// ConfirmationTrigger explains one specific reason a task must wait for human confirmation.
type ConfirmationTrigger struct {
	Code   string `json:"code"`   // policy_all_confirm | human_marked | path_requires_human | path_outside_auto_accept | kind_requires_human | nl_rule_matched | nl_rule_uncertain | reviewer_escalated | manager_escalated
	Source string `json:"source"` // policy | human | path | kind | natural_language | reviewer | manager
	Detail string `json:"detail"`
}

// PolicyEvaluation is the resolved I25 acceptance decision for a task and its current artifact version.
type PolicyEvaluation struct {
	IterationID          string                               `json:"iterationId"`
	TaskID               string                               `json:"taskId"`
	PolicyMode           store.AcceptanceMode                 `json:"policyMode"`
	VerificationOutcome  store.VerificationOutcome            `json:"verificationOutcome,omitempty"`
	RequiresHuman        bool                                 `json:"requiresHuman"`
	AutoAcceptAllowed    bool                                 `json:"autoAcceptAllowed"`
	Triggers             []ConfirmationTrigger                `json:"triggers,omitempty"`
	ArtifactManifestHash string                               `json:"artifactManifestHash,omitempty"`
	Artifacts            []verification.ArtifactSnapshotEntry `json:"artifacts,omitempty"`
	ChangedFiles         []string                             `json:"changedFiles,omitempty"`
}

// PreAcceptRequest carries the verified task, artifacts, and decision context to I26/I27 landing hooks.
type PreAcceptRequest struct {
	IterationID          string                               `json:"iterationId"`
	Task                 domain.Task                          `json:"task"`
	AttemptNo            int                                  `json:"attemptNo"`
	VerificationNo       int                                  `json:"verificationNo"`
	VerificationOutcome  store.VerificationOutcome            `json:"verificationOutcome"`
	PolicyMode           store.AcceptanceMode                 `json:"policyMode"`
	DecisionSource       string                               `json:"decisionSource"` // auto_policy | human_accept
	Actor                string                               `json:"actor"`
	ArtifactManifestHash string                               `json:"artifactManifestHash"`
	Artifacts            []verification.ArtifactSnapshotEntry `json:"artifacts,omitempty"`
	ChangedFiles         []string                             `json:"changedFiles,omitempty"`
}

// PreAcceptResult reports whether the pre-accept check and landing succeeded.
type PreAcceptResult struct {
	Allowed      bool   `json:"allowed"`
	Reason       string `json:"reason,omitempty"`
	Detail       string `json:"detail,omitempty"`
	NeedsRework  bool   `json:"needsRework,omitempty"`
	Retryable    bool   `json:"retryable,omitempty"`
	WaitingHuman bool   `json:"waitingHuman,omitempty"`
}

// PreAcceptHook runs immediately before a task is finalized as accepted (both auto-accept and human accept).
// Downstream packages I26 (Git pre-merge check & landing) and I27 (non-Git acceptance landing) plug in here.
type PreAcceptHook interface {
	Name() string
	BeforeAccept(ctx context.Context, req PreAcceptRequest) (PreAcceptResult, error)
}

// NaturalLanguageEvalRequest provides task and artifact context to evaluate a human's one-sentence rule.
type NaturalLanguageEvalRequest struct {
	IterationID          string                               `json:"iterationId"`
	Task                 domain.Task                          `json:"task"`
	Rule                 string                               `json:"rule"`
	ArtifactManifestHash string                               `json:"artifactManifestHash"`
	Artifacts            []verification.ArtifactSnapshotEntry `json:"artifacts,omitempty"`
	ChangedFiles         []string                             `json:"changedFiles,omitempty"`
}

// NaturalLanguageEvalResult reports whether the one-sentence rule requires human confirmation.
type NaturalLanguageEvalResult struct {
	Judgment store.NLRuleJudgment `json:"judgment"` // matched | not_matched | uncertain
	Reason   string               `json:"reason,omitempty"`
}

// NaturalLanguageRuleEvaluator optionally evaluates a human's one-sentence acceptance rule.
// If nil or if it returns uncertain / error, policy evaluation fails closed and waits for the human.
type NaturalLanguageRuleEvaluator interface {
	Evaluate(ctx context.Context, req NaturalLanguageEvalRequest) (NaturalLanguageEvalResult, error)
}

// AcceptanceEvent notifies downstream packages (I27, I30, UI) of acceptance state changes.
type AcceptanceEvent struct {
	IterationID          string                    `json:"iterationId"`
	TaskID               string                    `json:"taskId"`
	AcceptanceNo         int                       `json:"acceptanceNo"`
	AttemptNo            int                       `json:"attemptNo"`
	VerificationNo       int                       `json:"verificationNo"`
	VerificationOutcome  store.VerificationOutcome `json:"verificationOutcome,omitempty"`
	PolicyMode           store.AcceptanceMode      `json:"policyMode"`
	Status               store.AcceptanceStatus    `json:"status"`
	DecisionSource       string                    `json:"decisionSource,omitempty"`
	Actor                string                    `json:"actor,omitempty"`
	DecidedAt            int64                     `json:"decidedAt,omitempty"`
	Reason               string                    `json:"reason,omitempty"`
	Triggers             []ConfirmationTrigger     `json:"triggers,omitempty"`
	ArtifactManifestHash string                    `json:"artifactManifestHash,omitempty"`
	AutoAccepted         bool                      `json:"autoAccepted,omitempty"`
	NeedsRework          bool                      `json:"needsRework,omitempty"`
	Retryable            bool                      `json:"retryable,omitempty"`
	AffectedDownstream   []string                  `json:"affectedDownstream,omitempty"`
}

// ProcessRequest triggers acceptance evaluation and execution for one task.
type ProcessRequest struct {
	IterationID  string   `json:"iterationId"`
	TaskID       string   `json:"taskId"`
	ChangedFiles []string `json:"changedFiles,omitempty"`
	EventID      string   `json:"eventId,omitempty"`
	// SkipArtifactRecheck skips live workspace stat/git verification when no workspace client is wired in tests.
	SkipArtifactRecheck bool `json:"skipArtifactRecheck,omitempty"`
}

// ProcessResult summarizes the outcome of evaluating and processing acceptance.
type ProcessResult struct {
	Evaluation   PolicyEvaluation       `json:"evaluation"`
	Record       store.AcceptanceRecord `json:"record"`
	Task         domain.Task            `json:"task"`
	Accepted     bool                   `json:"accepted"`
	Landing      bool                   `json:"landing,omitempty"` // said yes, and it is still being landed
	WaitingHuman bool                   `json:"waitingHuman"`
	LandingError string                 `json:"landingError,omitempty"`
	NeedsRework  bool                   `json:"needsRework,omitempty"`
	WokeSched    bool                   `json:"wokeScheduler,omitempty"`
}

// HumanAcceptRequest records an explicit human approval for a specific artifact version.
type HumanAcceptRequest struct {
	IterationID          string   `json:"iterationId"`
	TaskID               string   `json:"taskId"`
	Actor                string   `json:"actor"`
	Reason               string   `json:"reason,omitempty"`
	OverrideVerification bool     `json:"overrideVerification,omitempty"`
	ExpectedManifestHash string   `json:"expectedManifestHash,omitempty"`
	ChangedFiles         []string `json:"changedFiles,omitempty"`
	EventID              string   `json:"eventId,omitempty"`
	SkipArtifactRecheck  bool     `json:"skipArtifactRecheck,omitempty"`
}

// HumanRejectRequest records an explicit human rejection with a required reason for a specific artifact version.
type HumanRejectRequest struct {
	IterationID          string `json:"iterationId"`
	TaskID               string `json:"taskId"`
	Actor                string `json:"actor"`
	Reason               string `json:"reason"`
	ExpectedManifestHash string `json:"expectedManifestHash,omitempty"`
	EventID              string `json:"eventId,omitempty"`
	SkipArtifactRecheck  bool   `json:"skipArtifactRecheck,omitempty"`
}

// FreshnessResult reports whether a task's latest acceptance record still matches the current artifact version.
type FreshnessResult struct {
	Valid                bool                    `json:"valid"`
	Stale                bool                    `json:"stale"`
	Status               store.AcceptanceStatus  `json:"status,omitempty"`
	Reason               string                  `json:"reason,omitempty"`
	CurrentManifestHash  string                  `json:"currentManifestHash,omitempty"`
	AcceptedManifestHash string                  `json:"acceptedManifestHash,omitempty"`
	AffectedDownstream   []string                `json:"affectedDownstream,omitempty"`
	Record               *store.AcceptanceRecord `json:"record,omitempty"`
}
