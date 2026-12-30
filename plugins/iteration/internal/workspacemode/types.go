package workspacemode

import (
	"errors"
	"fmt"
	"path"
	"regexp"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

const (
	// DefaultConflictRiskNotice is persisted and shown when parallel execution is enabled on a shared directory.
	DefaultConflictRiskNotice = "Shared-directory parallel mode enabled: concurrent tasks write in place to the same directory and may overwrite each other's files. Rejecting a task does not roll back already-written files."

	// DefaultSharedSerialNotice is persisted in the policy for standard serial shared-directory mode.
	DefaultSharedSerialNotice = "Shared-directory serial mode: one task runs at a time in this directory to prevent overwrite conflicts. Writes happen in place and rejecting a task does not roll back already-written files."

	// MaxSnapshotFiles caps the number of files indexed in a single shared-directory baseline/diff scan.
	MaxSnapshotFiles = 2000
)

var (
	ErrInvalidInput          = errors.New("workspacemode: invalid input")
	ErrHumanActorRequired    = errors.New("workspacemode: human actor required")
	ErrParallelRiskNotAcked  = errors.New("workspacemode: enabling parallel execution on shared_dir requires explicit conflict risk acknowledgement")
	ErrWorkspaceClientNeeded = errors.New("workspacemode: workspace client with file operations is unavailable")
	ErrUnsafeWorkspacePath   = errors.New("workspacemode: unsafe workspace path outside managed prefix")
	ErrCleanupNotAllowed     = errors.New("workspacemode: cleanup is only allowed for managed isolated_dir workspaces")
	ErrDeliverableTampered   = errors.New("workspacemode: deliverable digest mismatch during preservation")
	ErrDeliverablesUnpreserved = errors.New("workspacemode: deliverables must be preserved before cleanup")
	// ErrCopyUnverified is a copy that does not read back as what was copied: saving is tried again, the work stands.
	ErrCopyUnverified = errors.New("workspacemode: a kept copy does not read back as the original")
)

var safeSegmentRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)

func sanitizeSegment(s string) (string, error) {
	trimmed := strings.TrimSpace(s)
	if !safeSegmentRe.MatchString(trimmed) || strings.Contains(trimmed, "..") {
		return "", fmt.Errorf("%w: invalid path segment %q", ErrInvalidInput, s)
	}
	return trimmed, nil
}

func validateManagedRootRel(rel, fallback string) (string, error) {
	trimmed := strings.TrimSpace(rel)
	if trimmed == "" {
		trimmed = fallback
	}
	norm := strings.ReplaceAll(trimmed, "\\", "/")
	if strings.HasPrefix(norm, "/") {
		return "", fmt.Errorf("%w: managed root %q must be relative", ErrUnsafeWorkspacePath, rel)
	}
	clean := path.Clean(norm)
	if clean == "." || clean == ".." || strings.HasPrefix(clean, "../") || strings.Contains(clean, "/../") {
		return "", fmt.Errorf("%w: managed root %q escapes base root", ErrUnsafeWorkspacePath, rel)
	}
	return clean, nil
}

// ValidateManagedIsolatedRelPath verifies that rel matches the exact managed isolated-dir path
// `<isolatedRootRel>/<iter>/<task>/a<attempt>` so cleanup can never touch user files or sibling tasks.
func ValidateManagedIsolatedRelPath(isolatedRootRel, iterationID, taskID string, attemptNo int, rel string) error {
	if attemptNo <= 0 {
		return fmt.Errorf("%w: attemptNo must be positive", ErrInvalidInput)
	}
	rootRel, err := validateManagedRootRel(isolatedRootRel, store.DefaultIsolatedRootRel)
	if err != nil {
		return err
	}
	iterSeg, err := sanitizeSegment(iterationID)
	if err != nil {
		return err
	}
	taskSeg, err := sanitizeSegment(taskID)
	if err != nil {
		return err
	}
	expected := path.Join(rootRel, iterSeg, taskSeg, fmt.Sprintf("a%d", attemptNo))
	clean := path.Clean(strings.ReplaceAll(strings.TrimSpace(rel), "\\", "/"))
	if clean != expected {
		return fmt.Errorf("%w: %q does not match expected managed path %q", ErrUnsafeWorkspacePath, rel, expected)
	}
	return nil
}

// SetPolicyInput configures an iteration's workspace mode and options.
type SetPolicyInput struct {
	IterationID        string              `json:"iterationId"`
	Mode               store.WorkspaceMode `json:"mode"`
	Host               string              `json:"host,omitempty"`
	BaseRoot           string              `json:"baseRoot,omitempty"`
	AllowParallel      bool                `json:"allowParallel,omitempty"`
	AckConflictRisk    bool                `json:"ackConflictRisk,omitempty"`
	ConflictRiskNotice string              `json:"conflictRiskNotice,omitempty"`
	IsolatedRootRel    string              `json:"isolatedRootRel,omitempty"`
	PreservedRootRel   string              `json:"preservedRootRel,omitempty"`
	Actor              string              `json:"actor,omitempty"`
}

// PrepareInput describes one attempt that needs a working directory prepared before opening a session.
type PrepareInput struct {
	IterationID string `json:"iterationId"`
	TaskID      string `json:"taskId"`
	AttemptNo   int    `json:"attemptNo"`
	Host        string `json:"host,omitempty"`
	Cwd         string `json:"cwd,omitempty"`
	RepoRoot    string `json:"repoRoot,omitempty"`
	BaseRef     string `json:"baseRef,omitempty"`
	UseWorktree bool   `json:"useWorktree,omitempty"`
	GrantID     string `json:"grantId,omitempty"`
	Actor       string `json:"actor,omitempty"`
}

// PrepareResult returns the allocated directory and prompt guidance for the worker brief.
type PrepareResult struct {
	Workspace    store.TaskWorkspace `json:"workspace"`
	Reused       bool                `json:"reused"`
	WorktreeRel  string              `json:"worktreeRel,omitempty"`
	PromptNotice string              `json:"promptNotice,omitempty"`
}

// FileEntry captures the state of one file in a non-git directory snapshot.
type FileEntry struct {
	RelPath string `json:"relPath"`
	Size    int64  `json:"size"`
	MtimeMs int64  `json:"mtimeMs"`
	SHA256  string `json:"sha256,omitempty"`
}

// DirectorySnapshot is a deterministic listing of files in a shared directory before or after execution.
type DirectorySnapshot struct {
	CapturedAt int64       `json:"capturedAt"`
	Host       string      `json:"host"`
	Root       string      `json:"root"`
	FileCount  int         `json:"fileCount"`
	Truncated  bool        `json:"truncated,omitempty"`
	Files      []FileEntry `json:"files"`
}

// FileModification records before/after metadata for a modified file in a shared directory.
type FileModification struct {
	RelPath string    `json:"relPath"`
	Before  FileEntry `json:"before"`
	After   FileEntry `json:"after"`
}

// WorkspaceDiff summarizes actual filesystem changes made during a shared-directory attempt.
type WorkspaceDiff struct {
	IterationID       string             `json:"iterationId"`
	TaskID            string             `json:"taskId"`
	AttemptNo         int                `json:"attemptNo"`
	Mode              store.WorkspaceMode `json:"mode"`
	Host              string             `json:"host"`
	Root              string             `json:"root"`
	BaselineAt        int64              `json:"baselineAt"`
	ComparedAt        int64              `json:"comparedAt"`
	BaselineTruncated bool               `json:"baselineTruncated,omitempty"`
	CurrentTruncated  bool               `json:"currentTruncated,omitempty"`
	Added             []FileEntry        `json:"added,omitempty"`
	Modified          []FileModification `json:"modified,omitempty"`
	Deleted           []FileEntry        `json:"deleted,omitempty"`
	HasChanges        bool               `json:"hasChanges"`
	Summary           string             `json:"summary"`
}

// RejectionNotice documents that rejecting a shared-directory task does not undo in-place writes.
type RejectionNotice struct {
	IterationID    string              `json:"iterationId"`
	TaskID         string              `json:"taskId"`
	AttemptNo      int                 `json:"attemptNo"`
	Mode           store.WorkspaceMode `json:"mode"`
	Host           string              `json:"host"`
	WorkDir        string              `json:"workDir"`
	WritesRetained bool                `json:"writesRetained"`
	RejectReason   string              `json:"rejectReason,omitempty"`
	Notice         string              `json:"notice"`
	Diff           *WorkspaceDiff      `json:"diff,omitempty"`
}

// PreservedArtifact records one deliverable copied out of an isolated directory before cleanup.
type PreservedArtifact struct {
	RefID            string `json:"refId"`
	Kind             string `json:"kind"`
	Title            string `json:"title,omitempty"`
	OrigWorkspace    string `json:"origWorkspace"`
	OrigRelPath      string `json:"origRelPath"`
	PreservedRoot    string `json:"preservedRoot"`
	PreservedRelPath string `json:"preservedRelPath"`
	Digest           string `json:"digest"`
	SizeBytes        int64  `json:"sizeBytes"`
	FileCount        int    `json:"fileCount"`
}

// PreserveResult summarizes deliverables preserved from an isolated directory.
type PreserveResult struct {
	Workspace       store.TaskWorkspace `json:"workspace"`
	PreservedDirRel string              `json:"preservedDirRel"`
	PreservedDirAbs string              `json:"preservedDirAbs"`
	Artifacts       []PreservedArtifact `json:"artifacts"`
	SkippedNonFile  int                 `json:"skippedNonFile"`
	AlreadyDone     bool                `json:"alreadyDone,omitempty"`
	// Unsaved are files the attempt left in its directory that are kept nowhere else; nothing is marked saved then.
	Unsaved   []string `json:"unsaved,omitempty"`
	Unchecked bool     `json:"unchecked,omitempty"` // too many files in the directory to look at all of them
}

// CleanupInput controls safe cleanup of a managed isolated task directory.
type CleanupInput struct {
	IterationID      string `json:"iterationId"`
	TaskID           string `json:"taskId"`
	AttemptNo        int    `json:"attemptNo"`
	AutoPreserve     *bool  `json:"autoPreserve,omitempty"`
	RequirePreserved bool   `json:"requirePreserved,omitempty"`
	Actor            string `json:"actor,omitempty"`
}

// CleanupResult summarizes isolated directory removal.
type CleanupResult struct {
	Workspace      store.TaskWorkspace `json:"workspace"`
	Preserved      *PreserveResult     `json:"preserved,omitempty"`
	RemovedFiles   int                 `json:"removedFiles"`
	RemovedDirs    int                 `json:"removedDirs"`
	AlreadyCleaned bool                `json:"alreadyCleaned,omitempty"`
	// KeptAt is the directory, left where it is because of Unsaved.
	KeptAt    string   `json:"keptAt,omitempty"`
	Unsaved   []string `json:"unsaved,omitempty"`
	Unchecked bool     `json:"unchecked,omitempty"`
}

// ReconcileReport summarizes post-restart workspace ownership verification.
type ReconcileReport struct {
	Checked     int `json:"checked"`
	Reachable   int `json:"reachable"`
	Missing     int `json:"missing"`
	Errors      int `json:"errors"`
}

func isHumanActor(actor string) bool {
	trimmed := strings.TrimSpace(actor)
	if trimmed == "" {
		return false
	}
	lower := strings.ToLower(trimmed)
	if lower == "human" || lower == "user" || lower == "operator" {
		return true
	}
	return strings.HasPrefix(lower, "human:") || strings.HasPrefix(lower, "user:") || strings.HasPrefix(lower, "operator:")
}
