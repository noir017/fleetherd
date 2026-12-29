package worktree

import (
	"context"
	"errors"
	"fmt"
	"path"
	"path/filepath"
	"regexp"
	"strings"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/workspaceclient"
)

const managedWorktreePrefix = ".worktrees/iter-"

var safeSegmentRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)

var (
	ErrInvalidWorktreeInput = errors.New("invalid worktree input")
	ErrUnsafeWorktreePath   = errors.New("unsafe worktree path outside managed prefix")
	ErrGitCommandFailed     = errors.New("git command failed")
)

type CreateInput struct {
	IterationID string `json:"iterationId"`
	TaskID      string `json:"taskId"`
	AttemptNo   int    `json:"attemptNo"`
	Host        string `json:"host"`
	RepoRoot    string `json:"repoRoot"`
	BaseRef     string `json:"baseRef,omitempty"`
}

type ReclaimInput struct {
	IterationID string `json:"iterationId"`
	TaskID      string `json:"taskId"`
	AttemptNo   int    `json:"attemptNo"`
}

type Manager struct {
	store *store.Store
	ws    workspaceclient.Client
}

func NewManager(st *store.Store, ws workspaceclient.Client) *Manager {
	return &Manager{store: st, ws: ws}
}

func sanitizeSegment(s string) (string, error) {
	trimmed := strings.TrimSpace(s)
	if !safeSegmentRe.MatchString(trimmed) || strings.Contains(trimmed, "..") {
		return "", fmt.Errorf("%w: invalid identifier %q", ErrInvalidWorktreeInput, s)
	}
	return trimmed, nil
}

// ValidateManagedRelPath enforces that a worktree path stays strictly inside .worktrees/iter-*
// so reclaim can never touch the user's working tree or sibling tasks.
func ValidateManagedRelPath(rel string) error {
	clean := path.Clean(strings.ReplaceAll(rel, "\\", "/"))
	if strings.HasPrefix(clean, "/") || strings.Contains(clean, "..") || !strings.HasPrefix(clean, managedWorktreePrefix) {
		return fmt.Errorf("%w: %q", ErrUnsafeWorktreePath, rel)
	}
	return nil
}

// BranchPrefix returns the scoped git branch prefix used for an iteration's task worktrees.
func BranchPrefix(iterationID string) string {
	if seg, err := sanitizeSegment(iterationID); err == nil {
		return fmt.Sprintf("iter/%s/", seg)
	}
	return "iter/"
}

func (m *Manager) Create(ctx context.Context, in CreateInput) (store.TaskWorktree, error) {
	if in.AttemptNo <= 0 || strings.TrimSpace(in.Host) == "" || strings.TrimSpace(in.RepoRoot) == "" {
		return store.TaskWorktree{}, fmt.Errorf("%w: host, repoRoot, and positive attemptNo are required", ErrInvalidWorktreeInput)
	}
	iterSeg, err := sanitizeSegment(in.IterationID)
	if err != nil {
		return store.TaskWorktree{}, err
	}
	taskSeg, err := sanitizeSegment(in.TaskID)
	if err != nil {
		return store.TaskWorktree{}, err
	}

	// Idempotent return if this attempt's active worktree already exists.
	if existing, err := m.store.GetWorktreeByAttempt(ctx, in.IterationID, in.TaskID, in.AttemptNo); err == nil {
		if existing.Status == store.WorktreeStatusActive {
			return existing, nil
		}
	} else if !errors.Is(err, domain.ErrNotFound) {
		return store.TaskWorktree{}, err
	}

	opened, err := m.ws.Open(ctx, gatewayplugin.WorkspaceOpenParams{
		Host: in.Host,
		Root: in.RepoRoot,
	})
	if err != nil {
		return store.TaskWorktree{}, fmt.Errorf("open workspace: %w", err)
	}
	defer func() {
		_, _ = m.ws.Close(ctx, gatewayplugin.WorkspaceCloseParams{
			WorkspaceRef: opened.WorkspaceRef,
			Host:         opened.Host,
		})
	}()

	baseRef := strings.TrimSpace(in.BaseRef)
	if baseRef == "" {
		baseRef = "HEAD"
	}
	// F5: If landing fell back to a separate iteration branch because the target branch's
	// checkout was blocked, base subsequent task worktrees on the fallback branch so work continues.
	if hold, ok, herr := m.store.GetActiveLandingFallbackHold(ctx, in.IterationID); herr == nil && ok && hold.FallbackBranch != "" {
		normBase := strings.TrimPrefix(baseRef, "refs/heads/")
		if baseRef == "HEAD" || normBase == hold.TargetRef {
			baseRef = hold.FallbackBranch
		}
	}
	baseRes, err := m.ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
		WorkspaceRef: opened.WorkspaceRef,
		Host:         opened.Host,
		Args:         []string{"rev-parse", "--verify", baseRef + "^{commit}"},
	})
	if err != nil {
		return store.TaskWorktree{}, fmt.Errorf("resolve base commit: %w", err)
	}
	if baseRes.ExitCode == nil || *baseRes.ExitCode != 0 {
		return store.TaskWorktree{}, fmt.Errorf("%w: rev-parse %s: %s", ErrGitCommandFailed, baseRef, strings.TrimSpace(baseRes.Stderr))
	}
	baseCommit := strings.TrimSpace(baseRes.Stdout)

	worktreeRel := fmt.Sprintf("%s%s-%s-a%d", managedWorktreePrefix, iterSeg, taskSeg, in.AttemptNo)
	if err := ValidateManagedRelPath(worktreeRel); err != nil {
		return store.TaskWorktree{}, err
	}
	_ = EnsureGitInfoExclude(ctx, m.ws, in.Host, in.RepoRoot, "", DefaultGitExcludePatterns...)
	branch := fmt.Sprintf("iter/%s/%s/a%d", iterSeg, taskSeg, in.AttemptNo)
	id := fmt.Sprintf("wt_%s_%s_a%d", iterSeg, taskSeg, in.AttemptNo)

	addRes, err := m.ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
		WorkspaceRef: opened.WorkspaceRef,
		Host:         opened.Host,
		Args:         []string{"worktree", "add", "-b", branch, worktreeRel, baseCommit},
	})
	if err != nil {
		return store.TaskWorktree{}, fmt.Errorf("git worktree add: %w", err)
	}
	if addRes.ExitCode == nil || *addRes.ExitCode != 0 {
		return store.TaskWorktree{}, fmt.Errorf("%w: worktree add %s: %s", ErrGitCommandFailed, worktreeRel, strings.TrimSpace(addRes.Stderr))
	}

	worktreeAbs := path.Join(opened.Root, worktreeRel)
	wt := store.TaskWorktree{
		ID:          id,
		IterationID: in.IterationID,
		TaskID:      in.TaskID,
		AttemptNo:   in.AttemptNo,
		Host:        opened.Host,
		RepoRoot:    opened.Root,
		WorktreeRel: worktreeRel,
		WorktreeAbs: worktreeAbs,
		Branch:      branch,
		BaseRef:     baseRef,
		BaseCommit:  baseCommit,
		Status:      store.WorktreeStatusActive,
	}
	saved, err := m.store.CreateWorktree(ctx, wt)
	if err != nil {
		// Roll back created worktree on DB failure.
		_, _ = m.ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
			WorkspaceRef: opened.WorkspaceRef,
			Host:         opened.Host,
			Args:         []string{"worktree", "remove", "--force", worktreeRel},
		})
		_, _ = m.ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
			WorkspaceRef: opened.WorkspaceRef,
			Host:         opened.Host,
			Args:         []string{"branch", "-D", branch},
		})
		return store.TaskWorktree{}, err
	}
	return saved, nil
}

func (m *Manager) Reclaim(ctx context.Context, in ReclaimInput) (store.TaskWorktree, error) {
	wt, err := m.store.GetWorktreeByAttempt(ctx, in.IterationID, in.TaskID, in.AttemptNo)
	if err != nil {
		return store.TaskWorktree{}, err
	}
	if wt.Status == store.WorktreeStatusReclaimed {
		return wt, nil
	}
	if err := ValidateManagedRelPath(wt.WorktreeRel); err != nil {
		return store.TaskWorktree{}, err
	}
	expectedPrefix := fmt.Sprintf("iter/%s/%s/", wt.IterationID, wt.TaskID)
	if !strings.HasPrefix(wt.Branch, expectedPrefix) {
		return store.TaskWorktree{}, fmt.Errorf("%w: unexpected branch %q", ErrUnsafeWorktreePath, wt.Branch)
	}

	opened, err := m.ws.Open(ctx, gatewayplugin.WorkspaceOpenParams{
		Host: wt.Host,
		Root: wt.RepoRoot,
	})
	if err != nil {
		return store.TaskWorktree{}, fmt.Errorf("open workspace: %w", err)
	}
	defer func() {
		_, _ = m.ws.Close(ctx, gatewayplugin.WorkspaceCloseParams{
			WorkspaceRef: opened.WorkspaceRef,
			Host:         opened.Host,
		})
	}()

	st, err := m.ws.Stat(ctx, gatewayplugin.WorkspaceStatParams{
		WorkspaceRef: opened.WorkspaceRef,
		Host:         opened.Host,
		Path:         wt.WorktreeRel,
	})
	if err != nil {
		return store.TaskWorktree{}, fmt.Errorf("stat worktree: %w", err)
	}
	if st.Exists {
		if wt.Host == "local" {
			wtAbs := wt.WorktreeAbs
			if strings.TrimSpace(wtAbs) == "" {
				wtAbs = filepath.Join(wt.RepoRoot, filepath.FromSlash(wt.WorktreeRel))
			}
			MakeLocalTreeWritable(filepath.Join(wtAbs, "inputs"))
		}
		remRes, err := m.ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
			WorkspaceRef: opened.WorkspaceRef,
			Host:         opened.Host,
			Args:         []string{"worktree", "remove", "--force", wt.WorktreeRel},
		})
		if err != nil {
			return store.TaskWorktree{}, fmt.Errorf("git worktree remove: %w", err)
		}
		if remRes.ExitCode == nil || *remRes.ExitCode != 0 {
			return store.TaskWorktree{}, fmt.Errorf("%w: worktree remove %s: %s", ErrGitCommandFailed, wt.WorktreeRel, strings.TrimSpace(remRes.Stderr))
		}
	}

	_, _ = m.ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
		WorkspaceRef: opened.WorkspaceRef,
		Host:         opened.Host,
		Args:         []string{"worktree", "prune"},
	})
	_, _ = m.ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
		WorkspaceRef: opened.WorkspaceRef,
		Host:         opened.Host,
		Args:         []string{"branch", "-D", wt.Branch},
	})

	return m.store.MarkWorktreeReclaimed(ctx, wt.ID)
}

func (m *Manager) List(ctx context.Context, iterationID string) ([]store.TaskWorktree, error) {
	return m.store.ListWorktrees(ctx, iterationID)
}
