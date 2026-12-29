package gitrecord

import (
	"context"
	"fmt"
	"sort"
	"strconv"
	"strings"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/workspaceclient"
)

type probeTarget struct {
	Host        string
	RepoRoot    string
	WorktreeRel string
	BaseRef     string
	BaseCommit  string
	TargetRef   string
	GrantID     string
}

type probeSnapshot struct {
	HeadCommit       string
	ObservedBranch   string
	BaselineIntact   bool
	MergeBaseCommit  string
	TargetRefCommit  string
	BaselineDrifted  bool
	Commits          []CommitInfo
	CommittedFiles   []CommittedFile
	UncommittedFiles []UncommittedFile
	ChangedFiles     []string
	WorktreeMissing  bool
}

func runGit(
	ctx context.Context,
	ws workspaceclient.Client,
	workspaceRef, host, cwd string,
	args ...string,
) (gatewayplugin.WorkspaceGitResult, error) {
	return ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
		WorkspaceRef: workspaceRef,
		Host:         host,
		Cwd:          cwd,
		Args:         args,
	})
}

func gitSucceeded(res gatewayplugin.WorkspaceGitResult) bool {
	return res.ExitCode != nil && *res.ExitCode == 0
}

func probeGit(ctx context.Context, ws workspaceclient.Client, target probeTarget) (probeSnapshot, error) {
	opened, err := ws.Open(ctx, gatewayplugin.WorkspaceOpenParams{
		Host:    target.Host,
		Root:    target.RepoRoot,
		GrantID: target.GrantID,
	})
	if err != nil {
		return probeSnapshot{}, fmt.Errorf("open workspace: %w", err)
	}
	defer func() {
		_, _ = ws.Close(ctx, gatewayplugin.WorkspaceCloseParams{
			WorkspaceRef: opened.WorkspaceRef,
			Host:         opened.Host,
		})
	}()

	cwd := "."
	if strings.TrimSpace(target.WorktreeRel) != "" {
		st, statErr := ws.Stat(ctx, gatewayplugin.WorkspaceStatParams{
			WorkspaceRef: opened.WorkspaceRef,
			Host:         opened.Host,
			Path:         target.WorktreeRel,
		})
		if statErr != nil {
			return probeSnapshot{}, fmt.Errorf("stat worktree: %w", statErr)
		}
		if !st.Exists {
			return probeSnapshot{
				WorktreeMissing:  true,
				Commits:          []CommitInfo{},
				CommittedFiles:   []CommittedFile{},
				UncommittedFiles: []UncommittedFile{},
				ChangedFiles:     []string{},
			}, nil
		}
		cwd = target.WorktreeRel
	}

	headRes, err := runGit(ctx, ws, opened.WorkspaceRef, opened.Host, cwd, "rev-parse", "--verify", "HEAD^{commit}")
	if err != nil {
		return probeSnapshot{}, fmt.Errorf("rev-parse HEAD: %w", err)
	}
	if !gitSucceeded(headRes) {
		return probeSnapshot{}, fmt.Errorf("%w: rev-parse HEAD: %s", ErrGitCommandFailed, strings.TrimSpace(headRes.Stderr))
	}
	headCommit := strings.TrimSpace(headRes.Stdout)

	observedBranch := ""
	branchRes, err := runGit(ctx, ws, opened.WorkspaceRef, opened.Host, cwd, "symbolic-ref", "--quiet", "--short", "HEAD")
	if err == nil && gitSucceeded(branchRes) {
		observedBranch = strings.TrimSpace(branchRes.Stdout)
	}

	// Check whether recorded baseCommit is still an ancestor of HEAD.
	ancRes, err := runGit(ctx, ws, opened.WorkspaceRef, opened.Host, cwd, "merge-base", "--is-ancestor", target.BaseCommit, "HEAD")
	if err != nil {
		return probeSnapshot{}, fmt.Errorf("merge-base --is-ancestor: %w", err)
	}
	baselineIntact := gitSucceeded(ancRes)

	mergeBaseCommit := ""
	if baselineIntact {
		mergeBaseCommit = target.BaseCommit
	} else {
		mbRes, mbErr := runGit(ctx, ws, opened.WorkspaceRef, opened.Host, cwd, "merge-base", target.BaseCommit, "HEAD")
		if mbErr == nil && gitSucceeded(mbRes) {
			mergeBaseCommit = strings.TrimSpace(mbRes.Stdout)
		}
	}

	// Inspect targetRef (or baseRef) at repo root to detect baseline drift.
	targetRefCommit := ""
	baselineDrifted := false
	checkRef := strings.TrimSpace(target.TargetRef)
	if checkRef == "" {
		checkRef = strings.TrimSpace(target.BaseRef)
	}
	if checkRef != "" {
		refRes, refErr := runGit(ctx, ws, opened.WorkspaceRef, opened.Host, ".", "rev-parse", "--verify", checkRef+"^{commit}")
		if refErr == nil && gitSucceeded(refRes) {
			targetRefCommit = strings.TrimSpace(refRes.Stdout)
			if targetRefCommit != "" && targetRefCommit != target.BaseCommit {
				baselineDrifted = true
			}
		}
	}

	// Collect commits from baseline (or merge-base when history was rewritten) to HEAD.
	diffBase := target.BaseCommit
	if !baselineIntact {
		diffBase = mergeBaseCommit
	}

	commits := []CommitInfo{}
	if diffBase != "" {
		logRes, logErr := runGit(
			ctx, ws, opened.WorkspaceRef, opened.Host, cwd,
			"log", "--reverse", "--format=%H%x1f%P%x1f%an%x1f%at%x1f%s", diffBase+"..HEAD",
		)
		if logErr != nil {
			return probeSnapshot{}, fmt.Errorf("git log: %w", logErr)
		}
		if !gitSucceeded(logRes) {
			return probeSnapshot{}, fmt.Errorf("%w: git log: %s", ErrGitCommandFailed, strings.TrimSpace(logRes.Stderr))
		}
		commits = parseCommitLog(logRes.Stdout)
	} else {
		logRes, logErr := runGit(
			ctx, ws, opened.WorkspaceRef, opened.Host, cwd,
			"log", "--reverse", "-n", "50", "--format=%H%x1f%P%x1f%an%x1f%at%x1f%s", "HEAD",
		)
		if logErr == nil && gitSucceeded(logRes) {
			commits = parseCommitLog(logRes.Stdout)
		}
	}

	// Collect committed file changes between diffBase and HEAD.
	committedFiles := []CommittedFile{}
	if diffBase != "" && diffBase != headCommit {
		diffRes, diffErr := runGit(
			ctx, ws, opened.WorkspaceRef, opened.Host, cwd,
			"diff", "--name-status", "--find-renames", "-z", diffBase+"..HEAD",
		)
		if diffErr != nil {
			return probeSnapshot{}, fmt.Errorf("git diff: %w", diffErr)
		}
		if !gitSucceeded(diffRes) {
			return probeSnapshot{}, fmt.Errorf("%w: git diff: %s", ErrGitCommandFailed, strings.TrimSpace(diffRes.Stderr))
		}
		committedFiles = parseDiffNameStatusZ(diffRes.Stdout)
	}

	// Collect all uncommitted changes (staged, unstaged, untracked).
	statusRes, err := runGit(
		ctx, ws, opened.WorkspaceRef, opened.Host, cwd,
		"status", "--porcelain=v1", "-uall", "-z",
	)
	if err != nil {
		return probeSnapshot{}, fmt.Errorf("git status: %w", err)
	}
	if !gitSucceeded(statusRes) {
		return probeSnapshot{}, fmt.Errorf("%w: git status: %s", ErrGitCommandFailed, strings.TrimSpace(statusRes.Stderr))
	}
	uncommittedFiles := parsePorcelainStatusZ(statusRes.Stdout)

	changedFiles := collectAllChangedPaths(committedFiles, uncommittedFiles)

	return probeSnapshot{
		HeadCommit:       headCommit,
		ObservedBranch:   observedBranch,
		BaselineIntact:   baselineIntact,
		MergeBaseCommit:  mergeBaseCommit,
		TargetRefCommit:  targetRefCommit,
		BaselineDrifted:  baselineDrifted,
		Commits:          commits,
		CommittedFiles:   committedFiles,
		UncommittedFiles: uncommittedFiles,
		ChangedFiles:     changedFiles,
	}, nil
}

func parseCommitLog(raw string) []CommitInfo {
	out := make([]CommitInfo, 0)
	for _, line := range strings.Split(raw, "\n") {
		line = strings.TrimRight(line, "\r")
		if strings.TrimSpace(line) == "" {
			continue
		}
		parts := strings.Split(line, "\x1f")
		if len(parts) < 5 {
			continue
		}
		sha := strings.TrimSpace(parts[0])
		if sha == "" {
			continue
		}
		var parents []string
		if p := strings.TrimSpace(parts[1]); p != "" {
			parents = strings.Fields(p)
		}
		authoredAt, _ := strconv.ParseInt(strings.TrimSpace(parts[3]), 10, 64)
		out = append(out, CommitInfo{
			SHA:        sha,
			Parents:    parents,
			Author:     parts[2],
			AuthoredAt: authoredAt,
			Subject:    parts[4],
		})
	}
	return out
}

func parseDiffNameStatusZ(raw string) []CommittedFile {
	out := make([]CommittedFile, 0)
	if raw == "" {
		return out
	}
	tokens := strings.Split(raw, "\x00")
	for i := 0; i < len(tokens); {
		status := tokens[i]
		i++
		if status == "" {
			continue
		}
		code := status[:1]
		if (code == "R" || code == "C") && i+1 < len(tokens) {
			oldPath := tokens[i]
			newPath := tokens[i+1]
			i += 2
			out = append(out, CommittedFile{
				Path:    newPath,
				OldPath: oldPath,
				Status:  code,
			})
			continue
		}
		if i < len(tokens) {
			p := tokens[i]
			i++
			out = append(out, CommittedFile{
				Path:   p,
				Status: code,
			})
		}
	}
	return out
}

func parsePorcelainStatusZ(raw string) []UncommittedFile {
	out := make([]UncommittedFile, 0)
	if raw == "" {
		return out
	}
	tokens := strings.Split(raw, "\x00")
	for i := 0; i < len(tokens); {
		entry := tokens[i]
		i++
		if len(entry) < 4 {
			continue
		}
		x := entry[0]
		y := entry[1]
		filePath := entry[3:]
		oldPath := ""
		if (x == 'R' || x == 'C' || y == 'R' || y == 'C') && i < len(tokens) {
			oldPath = tokens[i]
			i++
		}
		untracked := x == '?' && y == '?'
		staged := !untracked && x != ' '
		unstaged := !untracked && y != ' '
		out = append(out, UncommittedFile{
			Path:      filePath,
			OldPath:   oldPath,
			IndexCode: string(x),
			WorkCode:  string(y),
			Staged:    staged,
			Unstaged:  unstaged,
			Untracked: untracked,
		})
	}
	return out
}

func collectAllChangedPaths(committed []CommittedFile, uncommitted []UncommittedFile) []string {
	seen := make(map[string]struct{})
	add := func(p string) {
		p = strings.TrimSpace(p)
		if p == "" {
			return
		}
		if norm, err := NormalizeRepoPath(p); err == nil {
			p = norm
		}
		seen[p] = struct{}{}
	}
	for _, f := range committed {
		add(f.Path)
		add(f.OldPath)
	}
	for _, f := range uncommitted {
		add(f.Path)
		add(f.OldPath)
	}
	out := make([]string, 0, len(seen))
	for p := range seen {
		out = append(out, p)
	}
	sort.Strings(out)
	return out
}
