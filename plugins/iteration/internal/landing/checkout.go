package landing

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"path"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

const (
	BlockingReasonOverlapFiles        = "overlap_files"
	BlockingReasonOperationInProgress = "operation_in_progress"
	BlockingReasonCheckoutOutsideRoot = "checkout_outside_root"
	BlockingReasonCheckoutFFDenied    = "checkout_ff_not_granted"
	BlockingReasonTargetBranchBusy    = "target_branch_busy"
	BlockingReasonFallbackNotGranted  = "fallback_branch_not_granted"
	BlockingReasonMergeConflict       = "merge_conflict"
	BlockingReasonCheckFailed         = "check_failed"
)

var nonSlugRe = regexp.MustCompile(`[^a-z0-9]+`)

// FallbackBranchName computes a readable, git-safe fallback branch name such as "iteration/<slug>".
func FallbackBranchName(title, iterationID string) string {
	slug := strings.Trim(nonSlugRe.ReplaceAllString(strings.ToLower(strings.TrimSpace(title)), "-"), "-")
	if len(slug) > 40 {
		slug = strings.TrimRight(slug[:40], "-")
	}
	if slug == "" {
		slug = strings.Trim(nonSlugRe.ReplaceAllString(strings.ToLower(strings.TrimSpace(iterationID)), "-"), "-")
	}
	if slug == "" {
		slug = "fallback"
	}
	return "iteration/" + slug
}

type worktreeEntry struct {
	Path     string
	Head     string
	Branch   string // e.g. "refs/heads/main"
	Detached bool
	Bare     bool
}

type targetCheckout struct {
	Found          bool
	AbsPath        string
	RelPath        string // "." for repoRoot
	OutsideRoot    bool
	RebasingTarget bool
}

type checkoutInspection struct {
	CanFastForward bool
	CheckoutDir    string
	CheckoutRel    string
	Reason         string
	BlockingFiles  []string
	Detail         string
}

type FallbackHoldView struct {
	IterationID    string                   `json:"iterationId"`
	Host           string                   `json:"host"`
	RepoRoot       string                   `json:"repoRoot"`
	TargetRef      string                   `json:"targetRef"`
	FallbackBranch string                   `json:"fallbackBranch"`
	FallbackCommit string                   `json:"fallbackCommit"`
	BlockingDir    string                   `json:"blockingDir"`
	BlockingReason string                   `json:"blockingReason"`
	BlockingFiles  []string                 `json:"blockingFiles,omitempty"`
	Detail         string                   `json:"detail"`
	Status         store.FallbackHoldStatus `json:"status"`
	LastTaskID     string                   `json:"lastTaskId,omitempty"`
	LastAttemptNo  int                      `json:"lastAttemptNo,omitempty"`
	CreatedAt      int64                    `json:"createdAt"`
	UpdatedAt      int64                    `json:"updatedAt"`
	ResolvedAt     int64                    `json:"resolvedAt,omitempty"`
}

type MergeFallbackInput struct {
	IterationID string `json:"iterationId"`
	GrantID     string `json:"grantId,omitempty"`
	Actor       string `json:"actor,omitempty"`
}

type MergeFallbackResult struct {
	Merged         bool              `json:"merged"`
	StillBlocked   bool              `json:"stillBlocked,omitempty"`
	NeedsRework    bool              `json:"needsRework,omitempty"`
	LandedCommit   string            `json:"landedCommit,omitempty"`
	TargetRef      string            `json:"targetRef,omitempty"`
	FallbackBranch string            `json:"fallbackBranch,omitempty"`
	BlockingDir    string            `json:"blockingDir,omitempty"`
	BlockingReason string            `json:"blockingReason,omitempty"`
	BlockingFiles  []string          `json:"blockingFiles,omitempty"`
	ConflictFiles  []string          `json:"conflictFiles,omitempty"`
	Reason         string            `json:"reason,omitempty"`
	Detail         string            `json:"detail,omitempty"`
	Hold           *FallbackHoldView `json:"hold,omitempty"`
}

// CodePendingMerge is why a task that needs another one's work waits while that work is on the fallback branch only.
const CodePendingMerge = "pending_merge"

// PendingMerge is an accepted task whose landing went to the fallback branch and is not in its target branch yet.
type PendingMerge struct {
	TaskID         string `json:"taskId"`
	FallbackBranch string `json:"fallbackBranch"`
	TargetRef      string `json:"targetRef"`
	Commit         string `json:"commit"`
	Unknown        string `json:"unknown,omitempty"` // why git could not be asked: it counts as not merged
}

func (p PendingMerge) String() string {
	s := fmt.Sprintf("%s is on %s, pending merge into %s", p.TaskID, p.FallbackBranch, p.TargetRef)
	if p.Unknown != "" {
		s += " (cannot tell: " + p.Unknown + ")"
	}
	return s
}

// PendingMerge says whether what an accepted task landed waits on the fallback branch, not yet in its target branch.
// Only a landing that ended while the active hold was there can: before it, landing went to the target branch, and a
// hold is resolved once the target branch has all of its branch. Of that one, git is asked.
func (m *Manager) PendingMerge(ctx context.Context, iterationID, taskID string) (PendingMerge, bool) {
	task, err := m.store.GetTask(ctx, iterationID, taskID)
	if err != nil || task.Status != domain.TaskAccepted {
		return PendingMerge{}, false
	}
	run, err := m.store.GetLatestLandingRun(ctx, iterationID, taskID, task.CurrentAttempt)
	if err != nil || run.State != store.LandingStateLanded {
		return PendingMerge{}, false
	}
	hold, ok, err := m.store.GetActiveLandingFallbackHold(ctx, iterationID)
	if err == nil && (!ok || hold.TargetRef != run.TargetRef || run.FinishedAt < hold.CreatedAt) {
		return PendingMerge{}, false
	}
	p := PendingMerge{TaskID: taskID, FallbackBranch: hold.FallbackBranch, TargetRef: firstNonEmpty(hold.TargetRef, run.TargetRef), Commit: firstNonEmpty(run.TaskHeadCommit, run.LandedCommit)}
	if err != nil {
		p.Unknown = err.Error()
		return p, true
	}
	in, err := m.inTarget(ctx, hold, run, p.Commit)
	if err != nil {
		p.Unknown = err.Error()
	}
	return p, !in
}

func (m *Manager) inTarget(ctx context.Context, hold store.LandingFallbackHold, run store.LandingRun, commit string) (bool, error) {
	if m.ws == nil {
		return false, ErrWorkspaceUnavailable
	}
	cfg, err := m.resolveEffectiveConfig(ctx, run.IterationID, run.TaskID, run.AttemptNo, "")
	if err != nil {
		return false, err
	}
	opened, err := m.ws.Open(ctx, gatewayplugin.WorkspaceOpenParams{Host: hold.Host, Root: hold.RepoRoot, GrantID: cfg.GrantID})
	if err != nil {
		return false, err
	}
	defer func() {
		_, _ = m.ws.Close(ctx, gatewayplugin.WorkspaceCloseParams{WorkspaceRef: opened.WorkspaceRef, Host: opened.Host})
	}()
	return m.isAncestor(ctx, opened, commit, "refs/heads/"+hold.TargetRef, cfg.GrantID)
}

// CheckPendingMerge is a dispatch gate: it holds back a task while work it needs is on the fallback branch only, and
// lets it through once the target branch has that work. Tasks that need none of it go on.
func (m *Manager) CheckPendingMerge(ctx context.Context, gctx scheduler.DispatchGateContext) (scheduler.GateDecision, error) {
	if gctx.Task == nil || gctx.Candidate != nil {
		return scheduler.AllowDecision(), nil
	}
	edges, err := m.store.ListEdges(ctx, gctx.Iteration.ID)
	if err != nil {
		return scheduler.GateDecision{}, err
	}
	var waits []string
	for _, e := range edges {
		if e.TaskID != gctx.Task.ID {
			continue
		}
		if p, pending := m.PendingMerge(ctx, gctx.Iteration.ID, e.DependsOnTaskID); pending {
			waits = append(waits, p.String())
		}
	}
	if len(waits) > 0 {
		return scheduler.DenyTask(CodePendingMerge, "waiting for work it needs to reach the target branch: "+strings.Join(waits, "; ")), nil
	}
	return scheduler.AllowDecision(), nil
}

func fallbackHoldFromStore(h store.LandingFallbackHold) FallbackHoldView {
	var files []string
	_ = json.Unmarshal([]byte(h.BlockingFilesJSON), &files)
	return FallbackHoldView{
		IterationID:    h.IterationID,
		Host:           h.Host,
		RepoRoot:       h.RepoRoot,
		TargetRef:      h.TargetRef,
		FallbackBranch: h.FallbackBranch,
		FallbackCommit: h.FallbackCommit,
		BlockingDir:    h.BlockingDir,
		BlockingReason: h.BlockingReason,
		BlockingFiles:  files,
		Detail:         h.Detail,
		Status:         h.Status,
		LastTaskID:     h.LastTaskID,
		LastAttemptNo:  h.LastAttemptNo,
		CreatedAt:      h.CreatedAt,
		UpdatedAt:      h.UpdatedAt,
		ResolvedAt:     h.ResolvedAt,
	}
}

func parseWorktreeListPorcelain(stdout string) []worktreeEntry {
	var entries []worktreeEntry
	var cur *worktreeEntry
	flush := func() {
		if cur != nil && cur.Path != "" {
			entries = append(entries, *cur)
		}
		cur = nil
	}
	for _, rawLine := range strings.Split(stdout, "\n") {
		line := strings.TrimRight(rawLine, "\r")
		if line == "" {
			flush()
			continue
		}
		if strings.HasPrefix(line, "worktree ") {
			flush()
			cur = &worktreeEntry{Path: strings.TrimSpace(strings.TrimPrefix(line, "worktree "))}
			continue
		}
		if cur == nil {
			continue
		}
		switch {
		case strings.HasPrefix(line, "HEAD "):
			cur.Head = strings.TrimSpace(strings.TrimPrefix(line, "HEAD "))
		case strings.HasPrefix(line, "branch "):
			cur.Branch = strings.TrimSpace(strings.TrimPrefix(line, "branch "))
		case line == "detached":
			cur.Detached = true
		case line == "bare":
			cur.Bare = true
		}
	}
	flush()
	return entries
}

func relativeToRoot(wtPath, root string) (rel string, outside bool) {
	normWT := path.Clean(strings.ReplaceAll(strings.TrimSpace(wtPath), "\\", "/"))
	normRoot := path.Clean(strings.ReplaceAll(strings.TrimSpace(root), "\\", "/"))
	if normWT == normRoot {
		return ".", false
	}
	prefix := normRoot
	if !strings.HasSuffix(prefix, "/") {
		prefix += "/"
	}
	if strings.HasPrefix(normWT, prefix) {
		return strings.TrimPrefix(normWT, prefix), false
	}
	return "", true
}

func (m *Manager) findTargetBranchCheckout(
	ctx context.Context,
	opened gatewayplugin.WorkspaceOpenResult,
	targetBranch string,
	grantID string,
) (targetCheckout, error) {
	res, err := m.ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
		WorkspaceRef: opened.WorkspaceRef,
		Host:         opened.Host,
		GrantID:      grantID,
		Args:         []string{"worktree", "list", "--porcelain"},
	})
	if err != nil {
		return targetCheckout{}, err
	}
	if res.ExitCode == nil || *res.ExitCode != 0 {
		return targetCheckout{}, fmt.Errorf("worktree list: %s", strings.TrimSpace(res.Stderr))
	}
	fullRef := "refs/heads/" + targetBranch
	entries := parseWorktreeListPorcelain(res.Stdout)
	for _, e := range entries {
		if e.Branch == fullRef {
			rel, outside := relativeToRoot(e.Path, opened.Root)
			return targetCheckout{
				Found:       true,
				AbsPath:     e.Path,
				RelPath:     rel,
				OutsideRoot: outside,
			}, nil
		}
	}
	// A worktree rebasing targetBranch appears as "detached" in worktree list,
	// with refs/heads/<targetBranch> recorded in rebase-merge/head-name or rebase-apply/head-name.
	for _, e := range entries {
		if !e.Detached {
			continue
		}
		rel, outside := relativeToRoot(e.Path, opened.Root)
		if outside {
			continue
		}
		if m.isWorktreeRebasingRef(ctx, opened, rel, fullRef, grantID) {
			return targetCheckout{
				Found:          true,
				AbsPath:        e.Path,
				RelPath:        rel,
				OutsideRoot:    false,
				RebasingTarget: true,
			}, nil
		}
	}
	return targetCheckout{}, nil
}

func (m *Manager) isWorktreeRebasingRef(
	ctx context.Context,
	opened gatewayplugin.WorkspaceOpenResult,
	relCwd string,
	fullRef string,
	grantID string,
) bool {
	res, err := m.ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
		WorkspaceRef: opened.WorkspaceRef,
		Host:         opened.Host,
		Cwd:          relCwd,
		GrantID:      grantID,
		Args:         []string{"rev-parse", "--git-path", "rebase-merge/head-name", "--git-path", "rebase-apply/head-name"},
	})
	if err != nil || res.ExitCode == nil || *res.ExitCode != 0 {
		return false
	}
	for _, line := range strings.Split(res.Stdout, "\n") {
		p := strings.TrimSpace(line)
		if p == "" {
			continue
		}
		relToRoot := resolveGitPathRelToRoot(opened.Root, relCwd, p)
		if relToRoot == "" {
			continue
		}
		rf, rerr := m.ws.ReadFile(ctx, gatewayplugin.WorkspaceReadFileParams{
			WorkspaceRef: opened.WorkspaceRef,
			Host:         opened.Host,
			Path:         relToRoot,
		})
		if rerr == nil && strings.TrimSpace(rf.Content) == fullRef {
			return true
		}
	}
	return false
}

func resolveGitPathRelToRoot(repoRoot, relCwd, gitPath string) string {
	p := strings.ReplaceAll(strings.TrimSpace(gitPath), "\\", "/")
	if p == "" {
		return ""
	}
	if strings.HasPrefix(p, "/") {
		rel, outside := relativeToRoot(p, repoRoot)
		if outside {
			return ""
		}
		return rel
	}
	if relCwd == "" || relCwd == "." {
		clean := path.Clean(p)
		if strings.HasPrefix(clean, "..") {
			return ""
		}
		return clean
	}
	clean := path.Clean(path.Join(relCwd, p))
	if strings.HasPrefix(clean, "..") {
		return ""
	}
	return clean
}

func (m *Manager) inspectCheckoutForMerge(
	ctx context.Context,
	opened gatewayplugin.WorkspaceOpenResult,
	wt targetCheckout,
	baseCommit string,
	mergedCommit string,
	grantID string,
) (checkoutInspection, error) {
	if wt.OutsideRoot {
		return checkoutInspection{
			CanFastForward: false,
			CheckoutDir:    wt.AbsPath,
			Reason:         BlockingReasonCheckoutOutsideRoot,
			Detail:         fmt.Sprintf("target branch is checked out in %s which is outside authorized workspace root %s", wt.AbsPath, opened.Root),
		}, nil
	}
	if wt.RebasingTarget {
		return checkoutInspection{
			CanFastForward: false,
			CheckoutDir:    wt.AbsPath,
			CheckoutRel:    wt.RelPath,
			Reason:         BlockingReasonOperationInProgress,
			Detail:         fmt.Sprintf("directory %s is currently rebasing the target branch; finish or abort the rebase, then merge back", wt.AbsPath),
		}, nil
	}
	// Check for in-progress git operations (merge, rebase, cherry-pick, revert, bisect).
	stateRes, err := m.ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
		WorkspaceRef: opened.WorkspaceRef,
		Host:         opened.Host,
		Cwd:          wt.RelPath,
		GrantID:      grantID,
		Args: []string{
			"rev-parse",
			"--git-path", "MERGE_HEAD",
			"--git-path", "REBASE_HEAD",
			"--git-path", "CHERRY_PICK_HEAD",
			"--git-path", "REVERT_HEAD",
			"--git-path", "BISECT_LOG",
			"--git-path", "rebase-merge",
			"--git-path", "rebase-apply",
		},
	})
	if err == nil && stateRes.ExitCode != nil && *stateRes.ExitCode == 0 {
		for _, line := range strings.Split(stateRes.Stdout, "\n") {
			relToRoot := resolveGitPathRelToRoot(opened.Root, wt.RelPath, line)
			if relToRoot == "" {
				continue
			}
			st, serr := m.ws.Stat(ctx, gatewayplugin.WorkspaceStatParams{
				WorkspaceRef: opened.WorkspaceRef,
				Host:         opened.Host,
				Path:         relToRoot,
			})
			if serr == nil && st.Exists {
				return checkoutInspection{
					CanFastForward: false,
					CheckoutDir:    wt.AbsPath,
					CheckoutRel:    wt.RelPath,
					Reason:         BlockingReasonOperationInProgress,
					Detail:         fmt.Sprintf("directory %s has an in-progress git merge/rebase/conflict (%s); finish or abort it, then merge back", wt.AbsPath, path.Base(relToRoot)),
				}, nil
			}
		}
	}
	if unmerged := m.listConflictedFiles(ctx, opened, wt.RelPath, grantID); len(unmerged) > 0 {
		sort.Strings(unmerged)
		return checkoutInspection{
			CanFastForward: false,
			CheckoutDir:    wt.AbsPath,
			CheckoutRel:    wt.RelPath,
			Reason:         BlockingReasonOperationInProgress,
			BlockingFiles:  unmerged,
			Detail:         fmt.Sprintf("directory %s has unresolved merge conflicts in %s; resolve them, then merge back", wt.AbsPath, strings.Join(unmerged, ", ")),
		}, nil
	}

	// List files touched by baseCommit..mergedCommit.
	diffRes, err := m.ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
		WorkspaceRef: opened.WorkspaceRef,
		Host:         opened.Host,
		GrantID:      grantID,
		Args:         []string{"diff", "--name-only", baseCommit, mergedCommit},
	})
	if err != nil {
		return checkoutInspection{}, err
	}
	if diffRes.ExitCode == nil || *diffRes.ExitCode != 0 {
		return checkoutInspection{}, fmt.Errorf("git diff --name-only: %s", strings.TrimSpace(diffRes.Stderr))
	}
	incomingFiles := parseNameLines(diffRes.Stdout)

	// List all modified, staged, and untracked files in the checked-out directory.
	statusRes, err := m.ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
		WorkspaceRef: opened.WorkspaceRef,
		Host:         opened.Host,
		Cwd:          wt.RelPath,
		GrantID:      grantID,
		Args:         []string{"status", "--porcelain=v1", "-uall", "--ignored=matching"},
	})
	if err != nil {
		return checkoutInspection{}, err
	}
	if statusRes.ExitCode == nil || *statusRes.ExitCode != 0 {
		return checkoutInspection{}, fmt.Errorf("git status: %s", strings.TrimSpace(statusRes.Stderr))
	}
	dirty, ignored := splitIgnored(statusRes.Stdout)
	overlaps := findOverlappingPaths(incomingFiles, parsePorcelainPaths(dirty))
	for _, f := range m.ignoredInTheWay(ctx, opened, wt.RelPath, incomingFiles, ignored) {
		if !slices.Contains(overlaps, f) {
			overlaps = append(overlaps, f)
		}
	}
	sort.Strings(overlaps)
	if len(overlaps) > 0 {
		return checkoutInspection{
			CanFastForward: false,
			CheckoutDir:    wt.AbsPath,
			CheckoutRel:    wt.RelPath,
			Reason:         BlockingReasonOverlapFiles,
			BlockingFiles:  overlaps,
			Detail:         formatOverlapDetail(wt.AbsPath, overlaps),
		}, nil
	}

	return checkoutInspection{
		CanFastForward: true,
		CheckoutDir:    wt.AbsPath,
		CheckoutRel:    wt.RelPath,
	}, nil
}

func formatOverlapDetail(dir string, files []string) string {
	return fmt.Sprintf(
		"directory %s has uncommitted or untracked changes overlapping incoming files (%s); commit, stash, or move them, then merge back",
		dir,
		strings.Join(files, ", "),
	)
}

// splitIgnored takes the files git ignores out of its status: an ignored directory ends in "/".
func splitIgnored(stdout string) (dirty string, ignored []string) {
	var keep []string
	for _, line := range strings.Split(stdout, "\n") {
		if rest, ok := strings.CutPrefix(strings.TrimRight(line, "\r"), "!! "); ok {
			if p := strings.TrimSpace(rest); len(p) >= 2 && p[0] == '"' && p[len(p)-1] == '"' {
				dir := strings.HasSuffix(p, "/\"")
				if p = unquoteGitPath(p); dir {
					p += "/"
				}
				ignored = append(ignored, p)
			} else {
				ignored = append(ignored, strings.ReplaceAll(p, "\\", "/"))
			}
			continue
		}
		keep = append(keep, line)
	}
	return strings.Join(keep, "\n"), ignored
}

// ignoredInTheWay lists the incoming files that would replace a file the person has and git ignores. Git takes such a
// file for one nobody needs; it is somebody's all the same. In an ignored directory only a file that is there counts.
func (m *Manager) ignoredInTheWay(ctx context.Context, opened gatewayplugin.WorkspaceOpenResult, dir string, incoming, ignored []string) []string {
	var out []string
	for _, inc := range incoming {
		for _, ig := range ignored {
			name := strings.TrimSuffix(ig, "/")
			if strings.HasSuffix(ig, "/") && strings.HasPrefix(inc, name+"/") {
				st, err := m.ws.Stat(ctx, gatewayplugin.WorkspaceStatParams{WorkspaceRef: opened.WorkspaceRef, Host: opened.Host, Path: path.Join(dir, inc)})
				if err == nil && !st.Exists {
					continue
				}
			} else if !pathsCollide(inc, name) {
				continue
			}
			out = append(out, inc)
			break
		}
	}
	return out
}

func parseNameLines(stdout string) []string {
	var out []string
	for _, raw := range strings.Split(stdout, "\n") {
		p := unquoteGitPath(strings.TrimSpace(raw))
		if p != "" {
			out = append(out, p)
		}
	}
	return out
}

func parsePorcelainPaths(stdout string) []string {
	var out []string
	for _, raw := range strings.Split(stdout, "\n") {
		line := strings.TrimRight(raw, "\r")
		if len(line) < 4 {
			continue
		}
		body := line[3:]
		if idx := strings.Index(body, " -> "); idx >= 0 {
			p1 := unquoteGitPath(body[:idx])
			p2 := unquoteGitPath(body[idx+4:])
			if p1 != "" {
				out = append(out, p1)
			}
			if p2 != "" {
				out = append(out, p2)
			}
			continue
		}
		if p := unquoteGitPath(body); p != "" {
			out = append(out, p)
		}
	}
	return out
}

func unquoteGitPath(p string) string {
	p = strings.TrimSpace(p)
	if len(p) >= 2 && p[0] == '"' && p[len(p)-1] == '"' {
		if uq, err := strconv.Unquote(p); err == nil {
			p = uq
		}
	}
	p = strings.TrimSuffix(strings.ReplaceAll(p, "\\", "/"), "/")
	return p
}

func findOverlappingPaths(incoming, dirty []string) []string {
	seen := make(map[string]struct{})
	var overlaps []string
	for _, inc := range incoming {
		for _, d := range dirty {
			if pathsCollide(inc, d) {
				if _, ok := seen[inc]; !ok {
					seen[inc] = struct{}{}
					overlaps = append(overlaps, inc)
				}
				break
			}
		}
	}
	sort.Strings(overlaps)
	return overlaps
}

func pathsCollide(a, b string) bool {
	if a == "" || b == "" {
		return false
	}
	return a == b || strings.HasPrefix(a, b+"/") || strings.HasPrefix(b, a+"/")
}

func parseOverwriteFilesFromStderr(stderr string) []string {
	var out []string
	inBlock := false
	for _, raw := range strings.Split(stderr, "\n") {
		line := strings.TrimRight(raw, "\r")
		if strings.Contains(line, "would be overwritten by merge") || strings.Contains(line, "would lose untracked files in them") {
			inBlock = true
			continue
		}
		if !inBlock {
			continue
		}
		if strings.HasPrefix(line, "\t") {
			if f := strings.TrimSpace(line); f != "" {
				out = append(out, f)
			}
			continue
		}
		inBlock = false
	}
	sort.Strings(out)
	return out
}

func (m *Manager) resolveFallbackBranchName(ctx context.Context, iterationID string) string {
	if hold, ok, err := m.store.GetActiveLandingFallbackHold(ctx, iterationID); err == nil && ok && hold.FallbackBranch != "" {
		return hold.FallbackBranch
	}
	title := ""
	if it, err := m.store.GetIteration(ctx, iterationID); err == nil {
		title = it.Title
	}
	return FallbackBranchName(title, iterationID)
}

// cleanupFallbackBranchAfterMerge deletes the fallback branch once target has all that is on it. When that cannot be
// told, the branch and the hold stay for the next sweep.
func (m *Manager) cleanupFallbackBranchAfterMerge(
	ctx context.Context,
	opened gatewayplugin.WorkspaceOpenResult,
	iterationID, fallbackBranch, target, grantID string,
) {
	tip, err := m.resolveRefCommit(ctx, opened, "refs/heads/"+fallbackBranch, grantID)
	if err != nil && !errors.Is(err, errRefGone) {
		return
	}
	if err == nil {
		if in, aerr := m.isAncestor(ctx, opened, tip, target, grantID); aerr != nil || !in {
			return
		}
		_, _ = m.ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
			WorkspaceRef: opened.WorkspaceRef,
			Host:         opened.Host,
			GrantID:      grantID,
			Args:         []string{"branch", "-D", fallbackBranch},
		})
	}
	_ = m.store.ResolveLandingFallbackHold(ctx, iterationID)
}

func (m *Manager) landOnFallbackBranchLocked(
	ctx context.Context,
	opened gatewayplugin.WorkspaceOpenResult,
	run store.LandingRun,
	cfg Config,
	insp checkoutInspection,
	mergedOnTargetSHA string,
	activeHold *store.LandingFallbackHold,
) (LandResult, error) {
	fallbackBranch := m.resolveFallbackBranchName(ctx, run.IterationID)
	fullFallbackRef := "refs/heads/" + fallbackBranch

	if ok, authReason := m.isFallbackBranchAuthorized(ctx, run.GrantID, fallbackBranch); !ok {
		return m.waitForHumanLandingLocked(ctx, run, insp, fallbackBranch, authReason), nil
	}

	existingTip, existErr := m.resolveRefCommit(ctx, opened, fullFallbackRef, run.GrantID)
	var landedFallbackSHA string

	if existErr != nil || existingTip == "" {
		// First time falling back: create fallbackBranch pointing to mergedOnTargetSHA.
		_ = m.store.UpsertLandingCheckoutAttempt(ctx, store.LandingCheckoutAttempt{
			RunID:          run.ID,
			IterationID:    run.IterationID,
			CheckoutDir:    insp.CheckoutRel,
			TargetRef:      run.TargetRef,
			BaseCommit:     run.BaseTargetCommit,
			MergedCommit:   mergedOnTargetSHA,
			FallbackBranch: fallbackBranch,
		})
		brRes, brErr := m.ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
			WorkspaceRef: opened.WorkspaceRef,
			Host:         opened.Host,
			GrantID:      run.GrantID,
			Args:         []string{"branch", fallbackBranch, mergedOnTargetSHA},
		})
		if brErr != nil {
			if isPermissionDeniedErr(brErr) {
				return m.waitForHumanLandingLocked(ctx, run, insp, fallbackBranch, brErr.Error()), nil
			}
			return m.failRunError(ctx, run, "fallback_branch_create_failed", brErr)
		}
		if brRes.ExitCode == nil || *brRes.ExitCode != 0 {
			return m.failRunError(ctx, run, "fallback_branch_create_failed", errors.New(strings.TrimSpace(brRes.Stderr)))
		}
		landedFallbackSHA = mergedOnTargetSHA
	} else {
		// Fallback branch already exists: merge task onto fallbackBranch in an isolated merge worktree.
		if isAnc, aerr := m.isAncestor(ctx, opened, run.TaskHeadCommit, existingTip, run.GrantID); aerr == nil && isAnc {
			landedFallbackSHA = existingTip
		} else {
			fbRel := fmt.Sprintf("%s%s-fb", mergeWorktreePrefix, run.ID)
			addRes, err := m.ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
				WorkspaceRef: opened.WorkspaceRef,
				Host:         opened.Host,
				GrantID:      run.GrantID,
				Args:         []string{"worktree", "add", "--detach", fbRel, existingTip},
			})
			if err != nil || addRes.ExitCode == nil || *addRes.ExitCode != 0 {
				m.cleanupMergeWorktree(ctx, opened, fbRel, run.GrantID)
				if err != nil {
					return m.failRunError(ctx, run, "fallback_worktree_add_failed", err)
				}
				return m.failRunError(ctx, run, "fallback_worktree_add_failed", errors.New(strings.TrimSpace(addRes.Stderr)))
			}
			mergeMsg := fmt.Sprintf("Merge task %s (attempt %d) into %s", run.TaskID, run.AttemptNo, fallbackBranch)
			mRes, mErr := m.ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
				WorkspaceRef: opened.WorkspaceRef,
				Host:         opened.Host,
				Cwd:          fbRel,
				GrantID:      run.GrantID,
				Args:         []string{"merge", "--no-ff", "--no-edit", "-m", mergeMsg, run.TaskHeadCommit},
			})
			if mErr != nil {
				m.cleanupMergeWorktree(ctx, opened, fbRel, run.GrantID)
				return m.failRunError(ctx, run, "fallback_merge_rpc_error", mErr)
			}
			if mRes.ExitCode == nil || *mRes.ExitCode != 0 {
				conflicts := m.listConflictedFiles(ctx, opened, fbRel, run.GrantID)
				m.cleanupMergeWorktree(ctx, opened, fbRel, run.GrantID)
				return m.failRunConflict(ctx, run, conflicts, trimOutput(mRes.Stdout+"\n"+mRes.Stderr))
			}
			fbMergedSHA, err := m.resolveHeadInDir(ctx, opened, fbRel, run.GrantID)
			if err != nil {
				m.cleanupMergeWorktree(ctx, opened, fbRel, run.GrantID)
				return m.failRunError(ctx, run, "fallback_head_resolve_failed", err)
			}
			if failedCmd, failedOut, needsRework, retryable, reason := m.runPreMergeCommands(ctx, opened, fbRel, run.GrantID, cfg); reason != "" {
				m.cleanupMergeWorktree(ctx, opened, fbRel, run.GrantID)
				return m.failRunCheck(ctx, run, failedCmd, failedOut, needsRework, retryable, reason)
			}
			_ = m.store.UpsertLandingCheckoutAttempt(ctx, store.LandingCheckoutAttempt{
				RunID:          run.ID,
				IterationID:    run.IterationID,
				CheckoutDir:    insp.CheckoutRel,
				TargetRef:      run.TargetRef,
				BaseCommit:     existingTip,
				MergedCommit:   fbMergedSHA,
				FallbackBranch: fallbackBranch,
			})
			updRes, updErr := m.ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
				WorkspaceRef: opened.WorkspaceRef,
				Host:         opened.Host,
				GrantID:      run.GrantID,
				Args:         []string{"update-ref", fullFallbackRef, fbMergedSHA, existingTip},
			})
			m.cleanupMergeWorktree(ctx, opened, fbRel, run.GrantID)
			if updErr != nil {
				if isPermissionDeniedErr(updErr) {
					return m.waitForHumanLandingLocked(ctx, run, insp, fallbackBranch, updErr.Error()), nil
				}
				return m.failRunError(ctx, run, "fallback_update_ref_failed", updErr)
			}
			if updRes.ExitCode == nil || *updRes.ExitCode != 0 {
				return m.failRunError(ctx, run, "fallback_update_ref_failed", errors.New(trimOutput(updRes.Stderr+"\n"+updRes.Stdout)))
			}
			landedFallbackSHA = fbMergedSHA
		}
	}

	filesJSON, _ := json.Marshal(nonNilSlice(insp.BlockingFiles))
	detail := insp.Detail
	if detail == "" {
		detail = fmt.Sprintf("target branch %s could not be fast-forwarded in %s (%s); landed on %s", run.TargetRef, insp.CheckoutDir, insp.Reason, fallbackBranch)
	}
	hold, _ := m.store.UpsertLandingFallbackHold(ctx, store.LandingFallbackHold{
		IterationID:       run.IterationID,
		Host:              run.Host,
		RepoRoot:          run.RepoRoot,
		TargetRef:         run.TargetRef,
		FallbackBranch:    fallbackBranch,
		FallbackCommit:    landedFallbackSHA,
		BlockingDir:       insp.CheckoutDir,
		BlockingReason:    insp.Reason,
		BlockingFilesJSON: string(filesJSON),
		Detail:            detail,
		Status:            store.FallbackHoldStatusActive,
		LastTaskID:        run.TaskID,
		LastAttemptNo:     run.AttemptNo,
	})
	_ = activeHold

	m.emitLandingEvent(ctx, "landing.fallback_hold", run, map[string]any{
		"fallbackBranch": fallbackBranch,
		"fallbackCommit": landedFallbackSHA,
		"blockingDir":    insp.CheckoutDir,
		"blockingReason": insp.Reason,
		"blockingFiles":  insp.BlockingFiles,
		"detail":         detail,
	})

	run.LandedCommit = landedFallbackSHA
	run.State = store.LandingStatePostRunning
	run, err := m.store.UpdateLandingRun(ctx, run)
	if err != nil {
		return LandResult{}, err
	}
	// Do not push targetRef when landed on fallback branch.
	cfgNoPush := cfg
	cfgNoPush.PushEnabled = false
	res, err := m.finishAfterLanded(ctx, opened, run, cfgNoPush)
	if err != nil {
		return LandResult{}, err
	}
	res.FallbackBranch = hold.FallbackBranch
	res.Detail = fmt.Sprintf("landed %s onto fallback branch %s, pending merge into %s (blocked in %s); tasks that need it wait until then", shortSHA(landedFallbackSHA), hold.FallbackBranch, run.TargetRef, insp.CheckoutDir)
	return res, nil
}

// GetFallbackHold returns the current fallback hold for an iteration, if any.
func (m *Manager) GetFallbackHold(ctx context.Context, iterationID string) (FallbackHoldView, bool, error) {
	h, ok, err := m.store.GetActiveLandingFallbackHold(ctx, iterationID)
	if err != nil || !ok {
		return FallbackHoldView{}, false, err
	}
	return fallbackHoldFromStore(h), true, nil
}

// MergeFallback merges an iteration's active fallback branch back into its target branch
// once the human has resolved the blocking condition in their checked-out directory.
func (m *Manager) MergeFallback(ctx context.Context, in MergeFallbackInput) (MergeFallbackResult, error) {
	iterID := strings.TrimSpace(in.IterationID)
	if iterID == "" {
		return MergeFallbackResult{}, fmt.Errorf("%w: iterationId is required", ErrInvalidInput)
	}
	if m.ws == nil {
		return MergeFallbackResult{}, ErrWorkspaceUnavailable
	}
	hold, ok, err := m.store.GetActiveLandingFallbackHold(ctx, iterID)
	if err != nil {
		return MergeFallbackResult{}, err
	}
	if !ok {
		return MergeFallbackResult{}, domain.ErrNotFound
	}
	cfg, err := m.resolveEffectiveConfig(ctx, iterID, hold.LastTaskID, hold.LastAttemptNo, in.GrantID)
	if err != nil {
		return MergeFallbackResult{}, err
	}
	repoKey := hold.Host + "\x00" + hold.RepoRoot + "\x00" + hold.TargetRef
	unlock := m.lockRepo(repoKey)
	defer unlock()

	// Re-read under lock.
	hold, ok, err = m.store.GetActiveLandingFallbackHold(ctx, iterID)
	if err != nil {
		return MergeFallbackResult{}, err
	}
	if !ok {
		return MergeFallbackResult{Merged: true, TargetRef: hold.TargetRef}, nil
	}

	if err := m.undoLeftLocked(ctx, repoKey, cfg.GrantID); errors.Is(err, errCheckoutBusy) {
		return MergeFallbackResult{}, err
	}
	opened, err := m.ws.Open(ctx, gatewayplugin.WorkspaceOpenParams{
		Host:    hold.Host,
		Root:    hold.RepoRoot,
		GrantID: cfg.GrantID,
	})
	if err != nil {
		return MergeFallbackResult{}, err
	}
	defer func() {
		_, _ = m.ws.Close(ctx, gatewayplugin.WorkspaceCloseParams{
			WorkspaceRef: opened.WorkspaceRef,
			Host:         opened.Host,
		})
	}()

	fullTarget := "refs/heads/" + hold.TargetRef
	fullFallback := "refs/heads/" + hold.FallbackBranch
	maxRetries := cfg.MaxCASRetries
	if maxRetries <= 0 {
		maxRetries = 3
	}

	for attempt := 0; attempt <= maxRetries; attempt++ {
		baseTarget, err := m.resolveRefCommit(ctx, opened, fullTarget, cfg.GrantID)
		if err != nil {
			return MergeFallbackResult{}, err
		}
		fbTip, err := m.resolveRefCommit(ctx, opened, fullFallback, cfg.GrantID)
		if err != nil && !errors.Is(err, errRefGone) {
			return MergeFallbackResult{}, err
		}
		if err != nil {
			// Fallback branch already removed; resolve hold.
			_ = m.store.ResolveLandingFallbackHold(ctx, iterID)
			return MergeFallbackResult{Merged: true, LandedCommit: baseTarget, TargetRef: hold.TargetRef, FallbackBranch: hold.FallbackBranch}, nil
		}
		if isAnc, aerr := m.isAncestor(ctx, opened, fbTip, baseTarget, cfg.GrantID); aerr == nil && isAnc {
			m.cleanupFallbackBranchAfterMerge(ctx, opened, iterID, hold.FallbackBranch, baseTarget, cfg.GrantID)
			return MergeFallbackResult{Merged: true, LandedCommit: baseTarget, TargetRef: hold.TargetRef, FallbackBranch: hold.FallbackBranch}, nil
		}

		mergeRel := fmt.Sprintf("%sfb-%s-r%d", mergeWorktreePrefix, randHex(4), attempt+1)
		addRes, err := m.ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
			WorkspaceRef: opened.WorkspaceRef,
			Host:         opened.Host,
			GrantID:      cfg.GrantID,
			Args:         []string{"worktree", "add", "--detach", mergeRel, baseTarget},
		})
		if err != nil || addRes.ExitCode == nil || *addRes.ExitCode != 0 {
			m.cleanupMergeWorktree(ctx, opened, mergeRel, cfg.GrantID)
			if err != nil {
				return MergeFallbackResult{}, err
			}
			return MergeFallbackResult{}, errors.New(strings.TrimSpace(addRes.Stderr))
		}

		mergeMsg := fmt.Sprintf("Merge %s into %s", hold.FallbackBranch, hold.TargetRef)
		mergeRes, mergeErr := m.ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
			WorkspaceRef: opened.WorkspaceRef,
			Host:         opened.Host,
			Cwd:          mergeRel,
			GrantID:      cfg.GrantID,
			Args:         []string{"merge", "--no-ff", "--no-edit", "-m", mergeMsg, fbTip},
		})
		if mergeErr != nil {
			m.cleanupMergeWorktree(ctx, opened, mergeRel, cfg.GrantID)
			return MergeFallbackResult{}, mergeErr
		}
		if mergeRes.ExitCode == nil || *mergeRes.ExitCode != 0 {
			conflicts := m.listConflictedFiles(ctx, opened, mergeRel, cfg.GrantID)
			m.cleanupMergeWorktree(ctx, opened, mergeRel, cfg.GrantID)
			detail := fmt.Sprintf("merge conflict merging %s into %s: %s", hold.FallbackBranch, hold.TargetRef, strings.Join(conflicts, ", "))
			if len(conflicts) == 0 {
				detail = "merge failed: " + trimOutput(mergeRes.Stdout+"\n"+mergeRes.Stderr)
			}
			hv := m.stillHeld(ctx, hold, fbTip, checkoutInspection{
				CheckoutDir: hold.BlockingDir, Reason: BlockingReasonMergeConflict, BlockingFiles: conflicts, Detail: detail,
			})
			return MergeFallbackResult{
				Merged:         false,
				NeedsRework:    true,
				TargetRef:      hold.TargetRef,
				FallbackBranch: hold.FallbackBranch,
				ConflictFiles:  conflicts,
				Reason:         "merge_conflict",
				Detail:         detail,
				Hold:           &hv,
			}, nil
		}

		mergedSHA, err := m.resolveHeadInDir(ctx, opened, mergeRel, cfg.GrantID)
		if err != nil {
			m.cleanupMergeWorktree(ctx, opened, mergeRel, cfg.GrantID)
			return MergeFallbackResult{}, err
		}
		if failedCmd, failedOut, needsRework, _, reason := m.runPreMergeCommands(ctx, opened, mergeRel, cfg.GrantID, cfg); reason != "" {
			m.cleanupMergeWorktree(ctx, opened, mergeRel, cfg.GrantID)
			detail := fmt.Sprintf("pre-merge check failed (%s): %s", failedCmd, failedOut)
			hv := m.stillHeld(ctx, hold, fbTip, checkoutInspection{
				CheckoutDir: hold.BlockingDir, Reason: BlockingReasonCheckFailed, Detail: detail,
			})
			return MergeFallbackResult{
				Merged:         false,
				NeedsRework:    needsRework,
				TargetRef:      hold.TargetRef,
				FallbackBranch: hold.FallbackBranch,
				Reason:         reason,
				Detail:         detail,
				Hold:           &hv,
			}, nil
		}

		wt, wtErr := m.findTargetBranchCheckout(ctx, opened, hold.TargetRef, cfg.GrantID)
		if wtErr != nil {
			m.cleanupMergeWorktree(ctx, opened, mergeRel, cfg.GrantID)
			return MergeFallbackResult{}, wtErr
		}
		var advErr error
		var advExit *int
		var advStderr string
		var blockedInsp *checkoutInspection

		if !wt.Found {
			updRes, uerr := m.ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
				WorkspaceRef: opened.WorkspaceRef,
				Host:         opened.Host,
				GrantID:      cfg.GrantID,
				Args:         []string{"update-ref", fullTarget, mergedSHA, baseTarget},
			})
			advErr, advExit, advStderr = uerr, updRes.ExitCode, updRes.Stderr
		} else {
			insp, ierr := m.inspectCheckoutForMerge(ctx, opened, wt, baseTarget, mergedSHA, cfg.GrantID)
			if ierr != nil {
				m.cleanupMergeWorktree(ctx, opened, mergeRel, cfg.GrantID)
				return MergeFallbackResult{}, ierr
			}
			if !insp.CanFastForward {
				blockedInsp = &insp
			} else {
				ffRes, ferr := m.fastForward(ctx, opened, store.CheckoutUndo{
					RepoKey: repoKey, MergedCommit: mergedSHA, IterationID: iterID,
					Host: hold.Host, RepoRoot: hold.RepoRoot, CheckoutDir: insp.CheckoutRel,
				}, hold.TargetRef, cfg.GrantID)
				advErr, advExit, advStderr = ferr, ffRes.ExitCode, ffRes.Stderr
				if advErr != nil && !isPermissionDeniedErr(advErr) {
					m.cleanupMergeWorktree(ctx, opened, mergeRel, cfg.GrantID)
					return MergeFallbackResult{}, advErr
				}
				if advErr != nil || advExit == nil || *advExit != 0 {
					latestTarget, _ := m.resolveRefCommit(ctx, opened, fullTarget, cfg.GrantID)
					if latestTarget != "" && latestTarget != baseTarget && attempt < maxRetries {
						m.cleanupMergeWorktree(ctx, opened, mergeRel, cfg.GrantID)
						continue
					}
					reInsp, _ := m.inspectCheckoutForMerge(ctx, opened, wt, baseTarget, mergedSHA, cfg.GrantID)
					if !reInsp.CanFastForward {
						blockedInsp = &reInsp
					} else {
						insp := classifyCheckoutFFFailure(wt, baseTarget, latestTarget, advErr, advStderr, "")
						blockedInsp = &insp
					}
				}
			}
		}

		m.cleanupMergeWorktree(ctx, opened, mergeRel, cfg.GrantID)

		if blockedInsp != nil {
			hv := m.stillHeld(ctx, hold, fbTip, *blockedInsp)
			return MergeFallbackResult{
				Merged:         false,
				StillBlocked:   true,
				TargetRef:      hold.TargetRef,
				FallbackBranch: hold.FallbackBranch,
				BlockingDir:    blockedInsp.CheckoutDir,
				BlockingReason: blockedInsp.Reason,
				BlockingFiles:  blockedInsp.BlockingFiles,
				Reason:         blockedInsp.Reason,
				Detail:         blockedInsp.Detail,
				Hold:           &hv,
			}, nil
		}

		if advErr == nil && advExit != nil && *advExit == 0 {
			m.cleanupFallbackBranchAfterMerge(ctx, opened, iterID, hold.FallbackBranch, mergedSHA, cfg.GrantID)
			rawPayload, _ := json.Marshal(map[string]any{
				"targetRef":      hold.TargetRef,
				"fallbackBranch": hold.FallbackBranch,
				"landedCommit":   mergedSHA,
			})
			_, _ = m.store.AppendEvent(ctx, domain.Event{
				EventID:     fmt.Sprintf("landing.fallback_merged:%s:%s", iterID, randHex(4)),
				IterationID: iterID,
				Kind:        "landing.fallback_merged",
				Actor:       firstNonEmpty(in.Actor, "human"),
				PayloadJSON: string(rawPayload),
			})
			return MergeFallbackResult{
				Merged:         true,
				LandedCommit:   mergedSHA,
				TargetRef:      hold.TargetRef,
				FallbackBranch: hold.FallbackBranch,
				Detail:         fmt.Sprintf("merged %s into %s (%s)", hold.FallbackBranch, hold.TargetRef, shortSHA(mergedSHA)),
			}, nil
		}

		latestTarget, _ := m.resolveRefCommit(ctx, opened, fullTarget, cfg.GrantID)
		if latestTarget != "" && latestTarget != baseTarget && attempt < maxRetries {
			continue
		}
		if advErr != nil {
			return MergeFallbackResult{}, advErr
		}
		return MergeFallbackResult{}, errors.New(trimOutput(advStderr))
	}

	return MergeFallbackResult{}, fmt.Errorf("landing: fallback merge CAS retries exhausted")
}

// stillHeld writes down why the fallback branch is not back yet, if that is news.
func (m *Manager) stillHeld(ctx context.Context, hold store.LandingFallbackHold, fallbackTip string, why checkoutInspection) FallbackHoldView {
	filesJSON, _ := json.Marshal(nonNilSlice(why.BlockingFiles))
	next := hold
	next.FallbackCommit, next.BlockingDir, next.BlockingReason = fallbackTip, why.CheckoutDir, why.Reason
	next.BlockingFilesJSON, next.Detail = string(filesJSON), why.Detail
	if next != hold {
		if saved, err := m.store.UpsertLandingFallbackHold(ctx, next); err == nil {
			next = saved
		}
	}
	return fallbackHoldFromStore(next)
}

const (
	fallbackRetryFirst = time.Minute
	fallbackRetryMax   = time.Hour
)

// fallbackTry is the last merge back that did not go through although nothing in the person's directory was in its way.
type fallbackTry struct {
	tips string // of both branches: once either has moved it is worth trying again
	wait time.Duration
	next int64
}

// RetryFallback is MergeFallback for the periodic sweep, which may ask all night long. It looks at the person's
// directory first and leaves it at that while it is in the way: merging, and running their checks, is for when there is
// a chance. A conflict or a failed check is tried again when a branch has moved, else after longer and longer waits.
func (m *Manager) RetryFallback(ctx context.Context, iterationID, actor string) (MergeFallbackResult, error) {
	if m.ws == nil {
		return MergeFallbackResult{}, ErrWorkspaceUnavailable
	}
	hold, ok, err := m.store.GetActiveLandingFallbackHold(ctx, iterationID)
	if err != nil || !ok {
		return MergeFallbackResult{}, err
	}
	unlock := m.lockRepo(hold.Host + "\x00" + hold.RepoRoot + "\x00" + hold.TargetRef)
	var tips string
	var clear bool
	if hold, ok, err = m.store.GetActiveLandingFallbackHold(ctx, iterationID); err == nil && ok {
		tips, clear, err = m.fallbackClear(ctx, hold)
	}
	unlock()
	if err != nil || !ok || !clear {
		return MergeFallbackResult{StillBlocked: true, TargetRef: hold.TargetRef, FallbackBranch: hold.FallbackBranch}, err
	}
	now := m.store.NowMs()
	m.triesMu.Lock()
	last := m.tries[iterationID]
	m.triesMu.Unlock()
	if last.tips == tips && now < last.next {
		return MergeFallbackResult{StillBlocked: true, TargetRef: hold.TargetRef, FallbackBranch: hold.FallbackBranch}, nil
	}
	res, err := m.MergeFallback(ctx, MergeFallbackInput{IterationID: iterationID, Actor: actor})
	m.triesMu.Lock()
	defer m.triesMu.Unlock()
	if err == nil && res.Merged {
		delete(m.tries, iterationID)
		return res, nil
	}
	wait := fallbackRetryFirst
	if last.tips == tips {
		wait = min(2*last.wait, fallbackRetryMax)
	}
	if m.tries == nil {
		m.tries = map[string]fallbackTry{}
	}
	m.tries[iterationID] = fallbackTry{tips: tips, wait: wait, next: now + wait.Milliseconds()}
	return res, err
}

// fallbackClear says whether the directory with the target branch would take what is on the fallback branch, changing
// nothing but the reason on record.
func (m *Manager) fallbackClear(ctx context.Context, hold store.LandingFallbackHold) (tips string, clear bool, err error) {
	cfg, err := m.resolveEffectiveConfig(ctx, hold.IterationID, hold.LastTaskID, hold.LastAttemptNo, "")
	if err != nil {
		return "", false, err
	}
	opened, err := m.ws.Open(ctx, gatewayplugin.WorkspaceOpenParams{Host: hold.Host, Root: hold.RepoRoot, GrantID: cfg.GrantID})
	if err != nil {
		return "", false, err
	}
	defer func() {
		_, _ = m.ws.Close(ctx, gatewayplugin.WorkspaceCloseParams{WorkspaceRef: opened.WorkspaceRef, Host: opened.Host})
	}()
	target, err := m.resolveRefCommit(ctx, opened, "refs/heads/"+hold.TargetRef, cfg.GrantID)
	if err != nil {
		return "", false, err
	}
	fallback, err := m.resolveRefCommit(ctx, opened, "refs/heads/"+hold.FallbackBranch, cfg.GrantID)
	if errors.Is(err, errRefGone) {
		return target, true, nil // removed by the person: MergeFallback closes the hold
	}
	if err != nil {
		return "", false, err
	}
	tips = target + " " + fallback
	wt, err := m.findTargetBranchCheckout(ctx, opened, hold.TargetRef, cfg.GrantID)
	if err != nil || !wt.Found {
		return tips, err == nil, err
	}
	base := target
	if res, gErr := m.ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
		WorkspaceRef: opened.WorkspaceRef, Host: opened.Host, GrantID: cfg.GrantID, Args: []string{"merge-base", target, fallback},
	}); gErr == nil && res.ExitCode != nil && *res.ExitCode == 0 {
		base = strings.TrimSpace(res.Stdout)
	}
	insp, err := m.inspectCheckoutForMerge(ctx, opened, wt, base, fallback, cfg.GrantID)
	if err != nil {
		return tips, false, err
	}
	if !insp.CanFastForward {
		m.stillHeld(ctx, hold, fallback, insp)
	}
	return tips, insp.CanFastForward, nil
}

// ProbeTargetCheckout inspects which directory (if any) currently has targetBranch checked out
// so the pre-start authorization preview can tell the user which directory will be fast-forwarded.
func (m *Manager) ProbeTargetCheckout(ctx context.Context, host, repoRoot, targetBranch string) (string, error) {
	if m.ws == nil || strings.TrimSpace(repoRoot) == "" || strings.TrimSpace(targetBranch) == "" {
		return "", nil
	}
	if strings.TrimSpace(host) == "" {
		host = "local"
	}
	opened, err := m.ws.Open(ctx, gatewayplugin.WorkspaceOpenParams{
		Host: host,
		Root: repoRoot,
	})
	if err != nil {
		return "", err
	}
	defer func() {
		_, _ = m.ws.Close(ctx, gatewayplugin.WorkspaceCloseParams{
			WorkspaceRef: opened.WorkspaceRef,
			Host:         opened.Host,
		})
	}()
	wt, err := m.findTargetBranchCheckout(ctx, opened, normalizeBranchShort(targetBranch), "")
	if err != nil || !wt.Found {
		return "", err
	}
	return wt.AbsPath, nil
}

func (m *Manager) isFallbackBranchAuthorized(ctx context.Context, grantID, fallbackBranch string) (bool, string) {
	grantID = strings.TrimSpace(grantID)
	if grantID == "" || m.grants == nil {
		return true, ""
	}
	gRes, err := m.grants.GetScopeGrant(ctx, gatewayplugin.GetScopeGrantParams{GrantID: grantID})
	if err != nil {
		return true, ""
	}
	if gRes.Grant.RevokedAt > 0 {
		return false, fmt.Sprintf("startup grant %s has been revoked", grantID)
	}
	want := normalizeBranchShort(fallbackBranch)
	if gRes.Grant.Git != nil {
		for _, b := range gRes.Grant.Git.TargetBranches {
			if normalizeBranchShort(b) == want {
				return true, ""
			}
		}
	}
	return false, fmt.Sprintf("fallback branch %s is not authorized in startup grant %s", fallbackBranch, grantID)
}

func isPermissionDeniedErr(err error) bool {
	if err == nil {
		return false
	}
	var rpcErr *gatewayplugin.RPCError
	if errors.As(err, &rpcErr) && rpcErr.Code == gatewayplugin.ErrCodePermissionDenied {
		return true
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "not authorized in grant") ||
		strings.Contains(msg, "permission denied") ||
		strings.Contains(msg, "rpc error -32008")
}

func (m *Manager) waitForHumanLandingLocked(
	ctx context.Context,
	run store.LandingRun,
	insp checkoutInspection,
	fallbackBranch string,
	authReason string,
) LandResult {
	// The permission was taken back while it was at it. Nobody has to clear anything: once it is given again, recovery
	// lands the task again.
	if strings.Contains(authReason, "has been revoked") {
		res, _ := m.failRunError(ctx, run, "not_authorized", errors.New(authReason))
		return res
	}
	baseDetail := strings.TrimSpace(insp.Detail)
	if baseDetail == "" {
		baseDetail = fmt.Sprintf("target branch %s could not be fast-forwarded in %s (%s)", run.TargetRef, insp.CheckoutDir, insp.Reason)
	}
	detail := fmt.Sprintf(
		"%s; fallback branch %s is not included in the current startup grant (%s). Resolve the checkout overlap or re-authorize the iteration, then accept this task; other independent tasks continue running.",
		baseDetail,
		fallbackBranch,
		strings.TrimSpace(authReason),
	)
	run.State = store.LandingStateWaitingHuman
	run.FailureReason = BlockingReasonFallbackNotGranted
	run.FailureOutput = detail
	run.FinishedAt = m.store.NowMs()
	run, _ = m.store.UpdateLandingRun(ctx, run)
	m.emitLandingEvent(ctx, "landing.waiting_human", run, map[string]any{
		"blockingDir":    insp.CheckoutDir,
		"blockingReason": insp.Reason,
		"blockingFiles":  insp.BlockingFiles,
		"fallbackBranch": fallbackBranch,
		"reason":         BlockingReasonFallbackNotGranted,
		"detail":         detail,
	})
	return LandResult{
		Run:          viewFromRun(run),
		Landed:       false,
		WaitingHuman: true,
		NeedsRework:  false,
		Retryable:    false,
		Reason:       BlockingReasonFallbackNotGranted,
		Detail:       detail,
	}
}

// classifyCheckoutFFFailure distinguishes the three reasons a checkout fast-forward
// can fail so fallback holds never blame missing grants when the target branch was busy
// or local uncommitted changes overlapped.
func classifyCheckoutFFFailure(
	wt targetCheckout,
	baseTarget, latestTarget string,
	ffErr error,
	stderr, stdout string,
) checkoutInspection {
	if files := parseOverwriteFilesFromStderr(stderr); len(files) > 0 {
		return checkoutInspection{
			CanFastForward: false,
			CheckoutDir:    wt.AbsPath,
			CheckoutRel:    wt.RelPath,
			Reason:         BlockingReasonOverlapFiles,
			BlockingFiles:  files,
			Detail:         formatOverlapDetail(wt.AbsPath, files),
		}
	}
	combined := strings.ToLower(stderr + "\n" + stdout)
	if (latestTarget != "" && latestTarget != baseTarget) ||
		strings.Contains(combined, "not possible to fast-forward") ||
		strings.Contains(combined, "index.lock") ||
		strings.Contains(combined, "cannot lock ref") {
		detail := fmt.Sprintf("目标分支持续有新提交，多次重试仍无法快进合并（基线 %s，当前 %s）", shortSHA(baseTarget), shortSHA(latestTarget))
		if latestTarget == "" || latestTarget == baseTarget {
			detail = "目标分支持续有新提交或正在写入，暂时无法快进合并"
		}
		return checkoutInspection{
			CanFastForward: false,
			CheckoutDir:    wt.AbsPath,
			CheckoutRel:    wt.RelPath,
			Reason:         BlockingReasonTargetBranchBusy,
			Detail:         detail,
		}
	}
	errDetail := trimOutput(stderr + "\n" + stdout)
	if ffErr != nil {
		errDetail = ffErr.Error()
	}
	return checkoutInspection{
		CanFastForward: false,
		CheckoutDir:    wt.AbsPath,
		CheckoutRel:    wt.RelPath,
		Reason:         BlockingReasonCheckoutFFDenied,
		Detail:         errDetail,
	}
}
