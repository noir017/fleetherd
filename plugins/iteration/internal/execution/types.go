package execution

import (
	"context"
	"errors"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

const (
	// SubmitResultToolName is the bound MCP tool name declared in fleetherd-gateway-plugin.json.
	SubmitResultToolName = "submit_result"
	// SubmitResultActionID is the sessions.call action ID backing submit_result.
	SubmitResultActionID = "worker.submit_result"
	// ExposedSubmitResultToolName is the full MCP tool name exposed to agents (<pluginId>_<toolName>).
	ExposedSubmitResultToolName = "iteration_submit_result"

	// DefaultMaxReminders caps how many follow-up nudges are sent when a turn finishes without calling submit_result.
	DefaultMaxReminders = 2
	// DefaultMaxPromptRunes caps the assembled task brief length (in UTF-8 runes).
	DefaultMaxPromptRunes = 16_000
	// MinPromptRunes prevents unworkably tiny prompt limits from stripping the submission contract.
	MinPromptRunes = 400
)

var (
	ErrInvalidInput      = errors.New("execution: invalid input")
	ErrSessionNotBound   = errors.New("execution: conversation is not bound to an iteration attempt")
	ErrAgentMismatch     = errors.New("execution: verified agent does not match bound attempt")
	ErrSessionClosed     = errors.New("execution: attempt session is closed or controlled by a human")
	ErrTopicsUnavailable = errors.New("execution: gateway topics client is unavailable")
)

// PrepareWorkspaceInput supplies attempt metadata to a unified workspace preparer
// covering shared_dir (I17), isolated_dir (I18), and git_worktree (I19).
type PrepareWorkspaceInput struct {
	IterationID string
	TaskID      string
	AttemptNo   int
	Host        string
	Cwd         string
	RepoRoot    string
	BaseRef     string
	UseWorktree bool
	GrantID     string
	Actor       string
}

// PreparedWorkspace describes the allocated directory and prompt guidance for one attempt.
type PreparedWorkspace struct {
	Cwd          string
	WorktreeRel  string
	PromptNotice string
}

// WorkspacePreparer prepares the working directory for a task attempt before opening a session.
type WorkspacePreparer interface {
	PrepareAttemptWorkspace(ctx context.Context, req PrepareWorkspaceInput) (*PreparedWorkspace, error)
}

// StartAttemptRequest launches one isolated work session for a single task attempt.
// Queue/concurrency selection (I10) and retry/failover selection (I28/I29) sit above this entry point.
type StartAttemptRequest struct {
	IterationID    string `json:"iterationId"`
	TaskID         string `json:"taskId"`
	AgentID        string `json:"agentId"`
	Model          string `json:"model,omitempty"`
	Thinking       string `json:"thinking,omitempty"`
	Host           string `json:"host,omitempty"`
	Cwd            string `json:"cwd,omitempty"`
	RepoRoot       string `json:"repoRoot,omitempty"`
	BaseRef        string `json:"baseRef,omitempty"`
	UseWorktree    bool   `json:"useWorktree,omitempty"`
	GrantID        string `json:"grantId,omitempty"`
	ScopeID        string `json:"scopeId,omitempty"`
	Purpose        string `json:"purpose,omitempty"`
	ParentTopicID  string `json:"parentTopicId,omitempty"`
	Platform       string `json:"platform,omitempty"`
	Channel        string `json:"channel,omitempty"`
	OperationID    string `json:"operationId,omitempty"`
	MaxReminders   *int   `json:"maxReminders,omitempty"`
	MaxPromptRunes int    `json:"maxPromptRunes,omitempty"`
	Actor          string `json:"actor,omitempty"`
	// ReuseTopicID prefers continuing an existing worker topic (I30 rework); falls back to a new topic if unusable.
	ReuseTopicID string `json:"reuseTopicId,omitempty"`
	// ExtraBrief appends rework feedback or revised guidance to the prompt (and serves as the continuation message on session reuse).
	ExtraBrief string `json:"extraBrief,omitempty"`
}

// StartAttemptResult summarizes the started (or idempotently replayed) attempt session.
type StartAttemptResult struct {
	Session         store.AttemptSession `json:"session"`
	Replayed        bool                 `json:"replayed"`
	ReusedSession   bool                 `json:"reusedSession,omitempty"`
	PromptTruncated bool                 `json:"promptTruncated,omitempty"`
	PromptRunes     int                  `json:"promptRunes,omitempty"`
	WorktreePath    string               `json:"worktreePath,omitempty"`
}

// SubmitArtifactInput describes one artifact reported by a worker via submit_result.
type SubmitArtifactInput struct {
	Kind      string `json:"kind"`
	Title     string `json:"title,omitempty"`
	RelPath   string `json:"relPath,omitempty"`
	CommitSHA string `json:"commitSha,omitempty"`
	LinkURL   string `json:"linkUrl,omitempty"`
}

// SubmitResultResponse is returned to the agent from the bound submit_result tool.
type SubmitResultResponse struct {
	Accepted     bool     `json:"accepted"`
	Deduplicated bool     `json:"deduplicated"`
	IterationID  string   `json:"iterationId"`
	TaskID       string   `json:"taskId"`
	AttemptNo    int      `json:"attemptNo"`
	ReceiptID    string   `json:"receiptId"`
	Status       string   `json:"status"`
	ArtifactRefs []string `json:"artifactRefs"`
}

// AttemptFinishedEvent notifies downstream consumers (I10 queue, I23 verification, I28 failure classification).
type AttemptFinishedEvent struct {
	IterationID       string                    `json:"iterationId"`
	TaskID            string                    `json:"taskId"`
	AttemptNo         int                       `json:"attemptNo"`
	TopicID           string                    `json:"topicId,omitempty"`
	AgentID           string                    `json:"agentId"`
	State             store.AttemptSessionState `json:"state"`
	OutcomeReason     string                    `json:"outcomeReason"`
	TurnFailureReason string                    `json:"turnFailureReason,omitempty"`
	Summary           string                    `json:"summary,omitempty"`
	ErrorMessage      string                    `json:"errorMessage,omitempty"`
	ReceiptID         string                    `json:"receiptId,omitempty"`
	ArtifactRefs      []string                  `json:"artifactRefs,omitempty"`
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
