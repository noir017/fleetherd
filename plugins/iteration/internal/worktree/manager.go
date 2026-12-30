package worktree

import (
	"context"
	"errors"
	"fmt"
	"path"
	"regexp"
	"strings"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/topicsclient"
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

// Client is what the worktrees are made with.
func (m *Manager) Client() workspaceclient.Client { return m.ws }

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
	leftover := false
	if existing, err := m.store.GetWorktreeByAttempt(ctx, in.IterationID, in.TaskID, in.AttemptNo); err == nil {
		if existing.Status == store.WorktreeStatusActive {
			// Nor is it made anew under the same name: what is there may be all that is left of the work.
			if ok, err := m.InPlace(ctx, existing); err != nil {
				return store.TaskWorktree{}, err
			} else if !ok {
				return store.TaskWorktree{}, fmt.Errorf("%w: %s is not the worktree that was made there any more", ErrUnsafeWorktreePath, existing.WorktreeAbs)
			}
			return existing, nil
		}
		leftover = existing.Status == store.WorktreeStatusCreating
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

	removeHalf := func() {
		_ = m.removeWorktreeDir(ctx, opened, worktreeRel)
		_, _ = m.ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
			WorkspaceRef: opened.WorkspaceRef,
			Host:         opened.Host,
			Args:         []string{"branch", "-D", branch},
		})
		_ = m.store.DeleteWorktree(ctx, id)
	}
	if leftover {
		removeHalf()
	}
	wt, err := m.store.CreateWorktree(ctx, store.TaskWorktree{
		ID:          id,
		IterationID: in.IterationID,
		TaskID:      in.TaskID,
		AttemptNo:   in.AttemptNo,
		Host:        opened.Host,
		RepoRoot:    opened.Root,
		WorktreeRel: worktreeRel,
		WorktreeAbs: path.Join(opened.Root, worktreeRel),
		Branch:      branch,
		BaseRef:     baseRef,
		BaseCommit:  baseCommit,
		Status:      store.WorktreeStatusCreating,
	})
	if err != nil {
		return store.TaskWorktree{}, err
	}
	addRes, err := m.ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
		WorkspaceRef: opened.WorkspaceRef,
		Host:         opened.Host,
		Args:         []string{"worktree", "add", "-b", branch, worktreeRel, baseCommit},
	})
	if err != nil {
		if ctx.Err() == nil { // cut off, git may still be at it: the record stays, and what is there goes next time
			removeHalf()
		}
		return store.TaskWorktree{}, fmt.Errorf("git worktree add: %w", err)
	}
	if addRes.ExitCode == nil || *addRes.ExitCode != 0 {
		_ = m.store.DeleteWorktree(ctx, id)
		return store.TaskWorktree{}, fmt.Errorf("%w: worktree add %s: %s", ErrGitCommandFailed, worktreeRel, strings.TrimSpace(addRes.Stderr))
	}
	if err := m.store.MarkWorktreeActive(ctx, id); err != nil {
		removeHalf()
		return store.TaskWorktree{}, err
	}
	wt.Status = store.WorktreeStatusActive
	return wt, nil
}

// InPlace reports whether wt is still where it was made. The agent before may have put a link in its place, or taken the
// repository out of it: whoever goes on there would work in somebody else's files.
func (m *Manager) InPlace(ctx context.Context, wt store.TaskWorktree) (bool, error) {
	opened, err := m.ws.Open(ctx, gatewayplugin.WorkspaceOpenParams{Host: wt.Host, Root: wt.RepoRoot})
	if err != nil {
		return false, fmt.Errorf("open workspace: %w", err)
	}
	defer func() {
		_, _ = m.ws.Close(ctx, gatewayplugin.WorkspaceCloseParams{WorkspaceRef: opened.WorkspaceRef, Host: opened.Host})
	}()
	res, err := m.ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
		WorkspaceRef: opened.WorkspaceRef, Host: opened.Host, Cwd: wt.WorktreeRel, Args: []string{"rev-parse", "--show-toplevel"},
	})
	var refused *gatewayplugin.RPCError
	if err != nil && (topicsclient.IsUnsure(err) || !errors.As(err, &refused)) {
		return false, fmt.Errorf("look at the worktree %s: %w", wt.WorktreeRel, err)
	}
	// Refused, it leads out of the repository; git names the directory it is really in.
	return err == nil && res.ExitCode != nil && *res.ExitCode == 0 &&
		strings.HasSuffix(strings.TrimSpace(res.Stdout), "/"+wt.WorktreeRel), nil
}

// removeWorktreeDir removes a worktree of ours; the second --force is for one git had not finished making.
func (m *Manager) removeWorktreeDir(ctx context.Context, opened gatewayplugin.WorkspaceOpenResult, rel string) error {
	res, err := m.ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
		WorkspaceRef: opened.WorkspaceRef,
		Host:         opened.Host,
		Args:         []string{"worktree", "remove", "--force", "--force", rel},
	})
	if err != nil {
		return fmt.Errorf("git worktree remove: %w", err)
	}
	if res.ExitCode == nil || *res.ExitCode != 0 {
		return fmt.Errorf("%w: worktree remove %s: %s", ErrGitCommandFailed, rel, strings.TrimSpace(res.Stderr))
	}
	return nil
}

// Reclaim removes the worktree of an attempt and its branch. One with something in it that git does not have and that
// was not kept stays, with its branch, and ErrUnsavedWork says where it is.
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
	// A link in its place that leads out of the project: the gateway deletes it as the link it is.
	swapped := topicsclient.Reason(err) == "path_outside_workspace"
	if err != nil && !swapped {
		return store.TaskWorktree{}, fmt.Errorf("stat worktree: %w", err)
	}
	if st.Exists && !swapped {
		left, err := m.unsaved(ctx, opened, wt)
		if err != nil {
			return store.TaskWorktree{}, err
		}
		if len(left) > 0 {
			m.noteKept(ctx, wt, left)
			return wt, fmt.Errorf("%w: %s (branch %s) keeps %s", ErrUnsavedWork, wt.WorktreeAbs, wt.Branch, listedUnsaved(left))
		}
	}
	if st.Exists || swapped {
		if err := m.removeWorktreeDir(ctx, opened, wt.WorktreeRel); err != nil {
			return store.TaskWorktree{}, err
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

// Restore makes the worktree that was at dir once more, from its base branch as it is now, after it was reclaimed: the
// result that landed is to be looked at again together with what came after it. One that is still there is left alone, and
// a directory that is none of our worktrees is not found. It is reclaimed again like any other.
func (m *Manager) Restore(ctx context.Context, iterationID, taskID, dir string) error {
	all, err := m.store.ListWorktrees(ctx, iterationID)
	if err != nil {
		return err
	}
	for _, wt := range all {
		if wt.TaskID != taskID || path.Clean(wt.WorktreeAbs) != path.Clean(dir) {
			continue
		}
		if wt.Status == store.WorktreeStatusReclaimed {
			if err := m.store.DeleteWorktree(ctx, wt.ID); err != nil {
				return err
			}
		}
		_, err := m.Create(ctx, CreateInput{
			IterationID: wt.IterationID, TaskID: wt.TaskID, AttemptNo: wt.AttemptNo, Host: wt.Host, RepoRoot: wt.RepoRoot, BaseRef: wt.BaseRef,
		})
		return err
	}
	return fmt.Errorf("%w: worktree %s of task %s", domain.ErrNotFound, dir, taskID)
}

func (m *Manager) List(ctx context.Context, iterationID string) ([]store.TaskWorktree, error) {
	return m.store.ListWorktrees(ctx, iterationID)
}
