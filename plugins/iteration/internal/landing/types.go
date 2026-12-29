package landing

import (
	"context"
	"errors"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/gitrecord"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/workspaceclient"
	"github.com/noir017/fleetherd/plugins/iteration/internal/worktree"
)

const HookName = "i26.git.landing"

var (
	ErrInvalidInput         = errors.New("landing: invalid input")
	ErrWorkspaceUnavailable = errors.New("landing: workspace client is unavailable")
	ErrTargetBranchMissing  = errors.New("landing: target branch could not be determined")
)

// WorkspaceClient extends workspaceclient.Client with WorkspaceExec for running
// human-approved prepare/check/post commands inside the isolated merge worktree.
type WorkspaceClient interface {
	workspaceclient.Client
	Exec(ctx context.Context, params gatewayplugin.WorkspaceExecParams) (gatewayplugin.WorkspaceExecReceipt, error)
}

// ScopeGrantReader optionally inspects the active startup scope grant before writing a fallback branch.
type ScopeGrantReader interface {
	GetScopeGrant(ctx context.Context, params gatewayplugin.GetScopeGrantParams) (gatewayplugin.GetScopeGrantResult, error)
}

type Dependencies struct {
	Store     *store.Store
	Workspace WorkspaceClient
	GitRecord *gitrecord.Manager
	Worktree  *worktree.Manager
	Grants    ScopeGrantReader
	// BeforeAdvance is an optional test hook invoked right before atomic update-ref.
	BeforeAdvance func(ctx context.Context, run store.LandingRun) error
	// ReclaimLater leaves the task's worktree to ReclaimLanded: removing a big one takes seconds, and the tasks that
	// wait for this one need not wait for that.
	ReclaimLater bool
}

// Config holds per-iteration landing settings (I26).
type Config struct {
	IterationID         string   `json:"iterationId"`
	Host                string   `json:"host,omitempty"`
	RepoRoot            string   `json:"repoRoot,omitempty"`
	TargetRef           string   `json:"targetRef,omitempty"`
	GrantID             string   `json:"grantId,omitempty"`
	PrepareCommands     []string `json:"prepareCommands,omitempty"`
	CheckCommands       []string `json:"checkCommands,omitempty"`
	PostCommands        []string `json:"postCommands,omitempty"`
	PushEnabled         bool     `json:"pushEnabled,omitempty"`
	PushRemote          string   `json:"pushRemote,omitempty"`
	MaxCASRetries       int      `json:"maxCasRetries,omitempty"`
	ReclaimTaskWorktree *bool    `json:"reclaimTaskWorktree,omitempty"`
	UpdatedAt           int64    `json:"updatedAt,omitempty"`
}

// CommandResult captures the outcome of a single prepare, check, or post-merge command.
type CommandResult struct {
	Kind     string `json:"kind"`
	Command  string `json:"command"`
	Status   string `json:"status,omitempty"`
	ExitCode *int   `json:"exitCode,omitempty"`
	TimedOut bool   `json:"timedOut,omitempty"`
	Tail     string `json:"tail,omitempty"`
	Error    string `json:"error,omitempty"`
}

// RunView is the JSON-friendly view of a persisted LandingRun.
type RunView struct {
	ID               string             `json:"id"`
	IterationID      string             `json:"iterationId"`
	TaskID           string             `json:"taskId"`
	AttemptNo        int                `json:"attemptNo"`
	Host             string             `json:"host"`
	RepoRoot         string             `json:"repoRoot"`
	TargetRef        string             `json:"targetRef"`
	GrantID          string             `json:"grantId,omitempty"`
	TaskBranch       string             `json:"taskBranch,omitempty"`
	TaskHeadCommit   string             `json:"taskHeadCommit,omitempty"`
	RecordVersion    int64              `json:"recordVersion,omitempty"`
	BaseTargetCommit string             `json:"baseTargetCommit,omitempty"`
	MergedCommit     string             `json:"mergedCommit,omitempty"`
	LandedCommit     string             `json:"landedCommit,omitempty"`
	MergeWorktreeRel string             `json:"mergeWorktreeRel,omitempty"`
	State            store.LandingState `json:"state"`
	CASAttempts      int                `json:"casAttempts"`
	ConflictFiles    []string           `json:"conflictFiles,omitempty"`
	FailedCommand    string             `json:"failedCommand,omitempty"`
	FailureOutput    string             `json:"failureOutput,omitempty"`
	FailureReason    string             `json:"failureReason,omitempty"`
	PostResults      []CommandResult    `json:"postResults,omitempty"`
	PushAttempted    bool               `json:"pushAttempted,omitempty"`
	PushSucceeded    bool               `json:"pushSucceeded,omitempty"`
	PushError        string             `json:"pushError,omitempty"`
	WorktreeCleaned  bool               `json:"worktreeCleaned"`
	CreatedAt        int64              `json:"createdAt"`
	UpdatedAt        int64              `json:"updatedAt"`
	FinishedAt       int64              `json:"finishedAt,omitempty"`
}

type LandInput struct {
	IterationID string `json:"iterationId"`
	TaskID      string `json:"taskId"`
	AttemptNo   int    `json:"attemptNo,omitempty"`
	GrantID     string `json:"grantId,omitempty"`
	Actor       string `json:"actor,omitempty"`
}

type LandResult struct {
	Run            RunView `json:"run"`
	Landed         bool    `json:"landed"`
	AlreadyLanded  bool    `json:"alreadyLanded,omitempty"`
	FallbackBranch string  `json:"fallbackBranch,omitempty"`
	WaitingHuman   bool    `json:"waitingHuman,omitempty"`
	NeedsRework    bool    `json:"needsRework,omitempty"`
	Retryable      bool    `json:"retryable,omitempty"`
	Reason         string  `json:"reason,omitempty"`
	Detail         string  `json:"detail,omitempty"`
}

type RecoverReport struct {
	Checked          int      `json:"checked"`
	ConfirmedLanded  int      `json:"confirmedLanded"`
	MarkedFailed     int      `json:"markedFailed"`
	CleanedWorktrees int      `json:"cleanedWorktrees"`
	Errors           []string `json:"errors,omitempty"`
}
