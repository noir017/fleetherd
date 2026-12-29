package verification

import (
	"errors"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

const (
	// SubmitVerificationToolName is the bound MCP tool name declared in fleetherd-gateway-plugin.json.
	SubmitVerificationToolName = "submit_verification"
	// SubmitVerificationActionID is the sessions.call action ID backing submit_verification.
	SubmitVerificationActionID = "reviewer.submit_verdict"
	// ExposedSubmitVerificationToolName is the full MCP tool name exposed to agents (<pluginId>_<toolName>).
	ExposedSubmitVerificationToolName = "iteration_submit_verification"

	// DefaultVerificationPurpose is the startup scope grant purpose used for clean reviewer sessions.
	DefaultVerificationPurpose = "review"
	// DefaultMaxReminders caps follow-up nudges if a reviewer turn ends without calling submit_verification.
	DefaultMaxReminders = 2
	// DefaultMaxPromptRunes caps the assembled verification brief length (in UTF-8 runes).
	DefaultMaxPromptRunes = 16_000
	// MinPromptRunes prevents tiny prompt limits from stripping the verdict submission contract.
	MinPromptRunes = 400
)

var (
	ErrInvalidInput              = errors.New("verification: invalid input")
	ErrHumanActorRequired        = errors.New("verification: human actor is required")
	ErrManagerDecisionNotAllowed = errors.New("verification: manager verification decision is not enabled for this iteration")
	ErrMissingEvidence           = errors.New("verification: passing verdict requires verifiable evidence")
	ErrInvalidEvidence           = errors.New("verification: invalid or unverifiable evidence")
	ErrStaleVerification         = errors.New("verification: artifacts changed since verification snapshot; old verdict is invalid")
	ErrArtifactNotVerified       = errors.New("verification: one or more artifacts are missing or modified")
	ErrSessionNotBound           = errors.New("verification: conversation is not bound to a verification run")
	ErrAgentMismatch             = errors.New("verification: verified agent does not match bound reviewer")
	ErrSessionClosed             = errors.New("verification: verification session is closed or controlled by a human")
	ErrTopicsUnavailable         = errors.New("verification: gateway topics client is unavailable")
	// ErrNoReviewerAvailable: those there are rest; ErrNoReviewer: there is none that may do it.
	ErrNoReviewerAvailable = errors.New("verification: no reviewer candidate available")
	ErrNoReviewer          = errors.New("verification: no approved reviewer is configured")
	// ErrNoSlot means as many reviewers are at work as the person allows. The task stays in verifying and is asked for again.
	ErrNoSlot = errors.New("verification: no free reviewer slot")
)

type PolicyAction string

const (
	ActionRequire        PolicyAction = "require_verification"
	ActionWaive          PolicyAction = "waive"
	ActionPendingManager PolicyAction = "pending_manager_decision"
)

// PolicyEvaluation is the resolved I23 verification decision for one task.
type PolicyEvaluation struct {
	IterationID          string                  `json:"iterationId"`
	TaskID               string                  `json:"taskId"`
	PolicyMode           domain.VerificationMode `json:"policyMode"`
	Action               PolicyAction            `json:"action"`
	DecisionSource       string                  `json:"decisionSource"`
	DecisionReason       string                  `json:"decisionReason,omitempty"`
	HumanOverrodeManager bool                    `json:"humanOverrodeManager,omitempty"`
}

// ArtifactSnapshotEntry freezes one artifact's identity and version digest for a verification run.
type ArtifactSnapshotEntry struct {
	RefID     string `json:"refId"`
	Kind      string `json:"kind"`
	Title     string `json:"title,omitempty"`
	RelPath   string `json:"relPath,omitempty"`
	CommitSHA string `json:"commitSha,omitempty"`
	LinkURL   string `json:"linkUrl,omitempty"`
	Digest    string `json:"digest"`
	SizeBytes int64  `json:"sizeBytes,omitempty"`
	MtimeMs   int64  `json:"mtimeMs,omitempty"`
}

// EvidenceItem represents one verifiable proof submitted by a reviewer.
type EvidenceItem struct {
	Kind           string `json:"kind"` // command | test_result | artifact_check | file_excerpt | link
	ArtifactRef    string `json:"artifactRef,omitempty"`
	ArtifactDigest string `json:"artifactDigest,omitempty"`
	Command        string `json:"command,omitempty"`
	ExitCode       *int   `json:"exitCode,omitempty"`
	Location       string `json:"location,omitempty"`
	LinkURL        string `json:"linkUrl,omitempty"`
	Summary        string `json:"summary"`
}

// StartVerificationRequest triggers I23 policy evaluation and, if required, I24 clean verification session launch.
type StartVerificationRequest struct {
	IterationID    string   `json:"iterationId"`
	TaskID         string   `json:"taskId"`
	AttemptNo      int      `json:"attemptNo,omitempty"`
	AgentID        string   `json:"agentId,omitempty"`
	Model          string   `json:"model,omitempty"`
	Thinking       string   `json:"thinking,omitempty"`
	ApprovedAgents []string `json:"approvedAgents,omitempty"`
	Host           string   `json:"host,omitempty"`
	Cwd            string   `json:"cwd,omitempty"`
	GrantID        string   `json:"grantId,omitempty"`
	ScopeID        string   `json:"scopeId,omitempty"`
	Purpose        string   `json:"purpose,omitempty"`
	ParentTopicID  string   `json:"parentTopicId,omitempty"`
	Platform       string   `json:"platform,omitempty"`
	Channel        string   `json:"channel,omitempty"`
	OperationID    string   `json:"operationId,omitempty"`
	MaxReminders   *int     `json:"maxReminders,omitempty"`
	MaxPromptRunes int      `json:"maxPromptRunes,omitempty"`
	Actor          string   `json:"actor,omitempty"`
	// RecheckNote is for a result that was accepted before and is looked at again: why, and what is new. What was handed
	// in is not compared with what is there now: it has landed, and others have built on it since.
	RecheckNote string `json:"-"`
	// SkipArtifactRecheck skips live workspace stat/git checks when no workspace client is configured in unit tests.
	SkipArtifactRecheck bool `json:"skipArtifactRecheck,omitempty"`
}

// StartVerificationResult returns the policy evaluation and the created/replayed verification run (if any).
type StartVerificationResult struct {
	Evaluation      PolicyEvaluation       `json:"evaluation"`
	Run             *store.VerificationRun `json:"run,omitempty"`
	Waived          bool                   `json:"waived,omitempty"`
	PendingManager  bool                   `json:"pendingManager,omitempty"`
	Replayed        bool                   `json:"replayed,omitempty"`
	PromptTruncated bool                   `json:"promptTruncated,omitempty"`
	PromptRunes     int                    `json:"promptRunes,omitempty"`
}

// SubmitVerdictResponse is returned to the reviewer agent from the bound submit_verification tool.
type SubmitVerdictResponse struct {
	Accepted             bool                      `json:"accepted"`
	Deduplicated         bool                      `json:"deduplicated"`
	IterationID          string                    `json:"iterationId"`
	TaskID               string                    `json:"taskId"`
	VerificationNo       int                       `json:"verificationNo"`
	VerdictID            string                    `json:"verdictId"`
	Outcome              store.VerificationOutcome `json:"outcome"`
	ArtifactManifestHash string                    `json:"artifactManifestHash"`
	RequestHumanAccept   bool                      `json:"requestHumanAccept,omitempty"`
}

// FreshnessResult reports whether a task's latest verification verdict is still valid for the current artifacts.
// Downstream I25 (acceptance) calls GetEffectiveVerification / CheckFreshness before accepting a task.
type FreshnessResult struct {
	Valid                bool                      `json:"valid"`
	Stale                bool                      `json:"stale"`
	Waived               bool                      `json:"waived"`
	Passed               bool                      `json:"passed"`
	Outcome              store.VerificationOutcome `json:"outcome,omitempty"`
	Reason               string                    `json:"reason,omitempty"`
	CurrentManifestHash  string                    `json:"currentManifestHash,omitempty"`
	VerifiedManifestHash string                    `json:"verifiedManifestHash,omitempty"`
	Run                  *store.VerificationRun    `json:"run,omitempty"`
	// ArtifactsChecked says every artifact was compared with what is on disk for this very answer.
	ArtifactsChecked bool `json:"-"`
}

// VerificationCompletedEvent notifies downstream consumers (I25 acceptance, I30 rework).
type VerificationCompletedEvent struct {
	IterationID          string                    `json:"iterationId"`
	TaskID               string                    `json:"taskId"`
	AttemptNo            int                       `json:"attemptNo"`
	VerificationNo       int                       `json:"verificationNo"`
	PolicyMode           domain.VerificationMode   `json:"policyMode"`
	DecisionSource       string                    `json:"decisionSource"`
	Outcome              store.VerificationOutcome `json:"outcome"`
	OutcomeReason        string                    `json:"outcomeReason,omitempty"`
	TurnFailureReason    string                    `json:"turnFailureReason,omitempty"`
	TopicID              string                    `json:"topicId,omitempty"`
	AgentID              string                    `json:"agentId,omitempty"`
	VerdictID            string                    `json:"verdictId,omitempty"`
	Summary              string                    `json:"summary,omitempty"`
	Evidence             []EvidenceItem            `json:"evidence,omitempty"`
	Findings             []string                  `json:"findings,omitempty"`
	RequestHumanAccept   bool                      `json:"requestHumanAccept,omitempty"`
	HumanAcceptReason    string                    `json:"humanAcceptReason,omitempty"`
	ArtifactManifestHash string                    `json:"artifactManifestHash,omitempty"`
	ArtifactRefs         []string                  `json:"artifactRefs,omitempty"`
}

// ReconcileReport summarizes recovery actions performed across plugin or gateway restarts.
type ReconcileReport struct {
	Checked           int `json:"checked"`
	Reattached        int `json:"reattached"`
	Reminded          int `json:"reminded"`
	Finished          int `json:"finished"`
	StillRunning      int `json:"stillRunning"`
	PausedOrTakenOver int `json:"pausedOrTakenOver"`
	Errors            int `json:"errors"`
}
