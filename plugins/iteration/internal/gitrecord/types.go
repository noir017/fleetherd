package gitrecord

import (
	"errors"
)

var (
	ErrInvalidInput         = errors.New("gitrecord: invalid input")
	ErrWorkspaceUnavailable = errors.New("gitrecord: workspace client is unavailable")
	ErrGitCommandFailed     = errors.New("gitrecord: git command failed")
)

type ViolationCode string

const (
	ViolationUncommittedChanges ViolationCode = "uncommitted_changes"
	ViolationOutOfScope         ViolationCode = "out_of_scope"
	ViolationBaselineRewritten  ViolationCode = "baseline_rewritten"
	ViolationBaselineDrifted    ViolationCode = "baseline_drifted"
	ViolationBranchMismatch     ViolationCode = "branch_mismatch"
	ViolationHeadMismatch       ViolationCode = "head_mismatch"
	ViolationNoCommits          ViolationCode = "no_commits"
	ViolationWorktreeMissing    ViolationCode = "worktree_missing"
	ViolationVersionMismatch    ViolationCode = "version_mismatch"
	ViolationTargetMismatch     ViolationCode = "target_commit_mismatch"
)

type Violation struct {
	Code    ViolationCode `json:"code"`
	Message string        `json:"message"`
	Paths   []string      `json:"paths,omitempty"`
}

type CommitInfo struct {
	SHA        string   `json:"sha"`
	Parents    []string `json:"parents,omitempty"`
	Author     string   `json:"author,omitempty"`
	AuthoredAt int64    `json:"authoredAt,omitempty"`
	Subject    string   `json:"subject,omitempty"`
}

type CommittedFile struct {
	Path    string `json:"path"`
	OldPath string `json:"oldPath,omitempty"`
	Status  string `json:"status"`
}

type UncommittedFile struct {
	Path       string `json:"path"`
	OldPath    string `json:"oldPath,omitempty"`
	IndexCode  string `json:"indexCode"`
	WorkCode   string `json:"workCode"`
	Staged     bool   `json:"staged"`
	Unstaged   bool   `json:"unstaged"`
	Untracked  bool   `json:"untracked"`
}

// ScopePolicy controls allowed/denied changed paths and baseline constraints
// at iteration level (TaskID == "") or task level (TaskID != "").
type ScopePolicy struct {
	IterationID         string   `json:"iterationId"`
	TaskID              string   `json:"taskId,omitempty"`
	TargetRef           string   `json:"targetRef,omitempty"`
	AllowedPaths        []string `json:"allowedPaths"`
	DeniedPaths         []string `json:"deniedPaths"`
	RequireCommits      bool     `json:"requireCommits"`
	ForbidBaselineDrift bool     `json:"forbidBaselineDrift"`
	UpdatedAt           int64    `json:"updatedAt,omitempty"`
}

// CaptureInput triggers an authoritative git inspection for one task attempt.
// If Host/RepoRoot/BaseCommit are omitted, Manager loads them from the task_worktrees
// record created by I19 (guaranteeing per-attempt independent baselines).
type CaptureInput struct {
	IterationID         string   `json:"iterationId"`
	TaskID              string   `json:"taskId"`
	AttemptNo           int      `json:"attemptNo"`
	Host                string   `json:"host,omitempty"`
	RepoRoot            string   `json:"repoRoot,omitempty"`
	WorktreeRel         string   `json:"worktreeRel,omitempty"`
	Branch              string   `json:"branch,omitempty"`
	BaseRef             string   `json:"baseRef,omitempty"`
	BaseCommit          string   `json:"baseCommit,omitempty"`
	TargetRef           string   `json:"targetRef,omitempty"`
	GrantID             string   `json:"grantId,omitempty"`
	AllowedPaths        []string `json:"allowedPaths,omitempty"`
	DeniedPaths         []string `json:"deniedPaths,omitempty"`
	RequireCommits      *bool    `json:"requireCommits,omitempty"`
	ForbidBaselineDrift *bool    `json:"forbidBaselineDrift,omitempty"`
	// ReportedCommits holds optional agent self-reported SHAs for audit mismatch detection only.
	// They are never trusted as ground truth.
	ReportedCommits []string `json:"reportedCommits,omitempty"`
	Actor           string   `json:"actor,omitempty"`
}

// Record is the persisted, authoritative git snapshot for one task attempt.
// C4d (I26) consumes this record directly before running pre-merge checks and landing.
type Record struct {
	ID                  string            `json:"id"`
	IterationID         string            `json:"iterationId"`
	TaskID              string            `json:"taskId"`
	AttemptNo           int               `json:"attemptNo"`
	WorktreeID          string            `json:"worktreeId,omitempty"`
	Host                string            `json:"host"`
	RepoRoot            string            `json:"repoRoot"`
	WorktreeRel         string            `json:"worktreeRel,omitempty"`
	Branch              string            `json:"branch,omitempty"`
	ObservedBranch      string            `json:"observedBranch,omitempty"`
	BaseRef             string            `json:"baseRef,omitempty"`
	BaseCommit          string            `json:"baseCommit"`
	TargetRef           string            `json:"targetRef,omitempty"`
	TargetRefCommit     string            `json:"targetRefCommit,omitempty"`
	MergeBaseCommit     string            `json:"mergeBaseCommit,omitempty"`
	HeadCommit          string            `json:"headCommit"`
	BaselineIntact      bool              `json:"baselineIntact"`
	BaselineDrifted     bool              `json:"baselineDrifted"`
	Commits             []CommitInfo      `json:"commits"`
	CommittedFiles      []CommittedFile   `json:"committedFiles"`
	UncommittedFiles    []UncommittedFile `json:"uncommittedFiles"`
	ChangedFiles        []string          `json:"changedFiles"`
	OutOfScopeFiles     []string          `json:"outOfScopeFiles"`
	ScopeAllowed        []string          `json:"scopeAllowed"`
	ScopeDenied         []string          `json:"scopeDenied"`
	ReportedCommits     []string          `json:"reportedCommits,omitempty"`
	ReportedMismatch    bool              `json:"reportedMismatch"`
	DirectAcceptAllowed bool              `json:"directAcceptAllowed"`
	PreserveWorktree    bool              `json:"preserveWorktree"`
	Violations          []Violation       `json:"violations"`
	RecordVersion       int64             `json:"recordVersion"`
	RecordedAt          int64             `json:"recordedAt"`
	UpdatedAt           int64             `json:"updatedAt"`
}

// VerifyInput is called by C4d (I26) or I25 before direct acceptance / merge landing.
type VerifyInput struct {
	IterationID           string `json:"iterationId"`
	TaskID                string `json:"taskId"`
	AttemptNo             int    `json:"attemptNo,omitempty"`
	ExpectedRecordVersion int64  `json:"expectedRecordVersion,omitempty"`
	ExpectedHeadCommit    string `json:"expectedHeadCommit,omitempty"`
	ExpectedTargetCommit  string `json:"expectedTargetCommit,omitempty"`
	GrantID               string `json:"grantId,omitempty"`
	// LiveRecheck defaults to true when nil so silent post-capture mutations are caught.
	LiveRecheck *bool `json:"liveRecheck,omitempty"`
}

// VerifyResult tells C4d (I26) and I25 whether direct acceptance/merge may proceed
// or must be rejected while keeping the worktree intact for rework.
type VerifyResult struct {
	Allowed             bool        `json:"allowed"`
	ReworkRequired      bool        `json:"reworkRequired"`
	PreserveWorktree    bool        `json:"preserveWorktree"`
	LiveChecked         bool        `json:"liveChecked"`
	Record              Record      `json:"record"`
	CurrentHeadCommit   string      `json:"currentHeadCommit,omitempty"`
	CurrentTargetCommit string      `json:"currentTargetCommit,omitempty"`
	OutOfScopeFiles     []string    `json:"outOfScopeFiles"`
	Violations          []Violation `json:"violations"`
}
