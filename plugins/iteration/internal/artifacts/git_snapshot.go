package artifacts

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"path"
	"sort"
	"strconv"
	"strings"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/workspaceclient"
)

const (
	readWorktreeDir    = ".worktrees"
	readWorktreePrefix = "iter-read-"
)

// startedAt tells the snapshots of this process from those a process before it left behind.
var startedAt = time.Now()

// snapshotOwner is the part of a snapshot's name that says whose it is: another gateway may work in the same repository.
func snapshotOwner(st *store.Store) string {
	sum := sha256.Sum256([]byte(st.DataDir()))
	return hex.EncodeToString(sum[:4])
}

// GitSnapshot is a temporary detached git worktree inside a repository workspace
// used to stat, hash, preview, or stream arbitrary (including large/binary) files
// from a landed commit across both local and remote hosts without buffering through git stdout.
type GitSnapshot struct {
	ws           workspaceclient.Client
	workspaceRef string
	host         string
	grantID      string
	worktreeRel  string
	closed       bool
}

// OpenGitSnapshot checks out commitSHA into a unique temporary detached worktree
// under .worktrees/iter-read-<owner>-<ms>-<hex>. Caller must call Close when finished; DropStaleSnapshots
// removes those that never were.
func OpenGitSnapshot(
	ctx context.Context,
	st *store.Store,
	ws workspaceclient.Client,
	workspaceRef, host, grantID, commitSHA string,
) (*GitSnapshot, error) {
	commitSHA = strings.TrimSpace(commitSHA)
	if commitSHA == "" {
		return nil, fmt.Errorf("%w: landed commit is required", ErrInvalidArtifact)
	}
	var buf [4]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return nil, fmt.Errorf("generate snapshot id: %w", err)
	}
	wtRel := path.Join(readWorktreeDir, fmt.Sprintf("%s%s-%d-%s", readWorktreePrefix, snapshotOwner(st), time.Now().UnixMilli(), hex.EncodeToString(buf[:])))
	res, err := ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
		WorkspaceRef: workspaceRef,
		Host:         host,
		GrantID:      grantID,
		Args:         []string{"worktree", "add", "--detach", wtRel, commitSHA},
	})
	if err != nil {
		return nil, fmt.Errorf("git worktree add snapshot: %w", err)
	}
	if res.ExitCode == nil || *res.ExitCode != 0 {
		msg := strings.TrimSpace(res.Stderr)
		if msg == "" {
			msg = strings.TrimSpace(res.Stdout)
		}
		return nil, fmt.Errorf("git worktree add snapshot failed: %s", msg)
	}
	return &GitSnapshot{
		ws:           ws,
		workspaceRef: workspaceRef,
		host:         host,
		grantID:      grantID,
		worktreeRel:  wtRel,
	}, nil
}

// Path resolves a repository-relative path inside the detached snapshot worktree.
func (s *GitSnapshot) Path(relPath string) string {
	clean := strings.TrimPrefix(path.Clean("/"+strings.ReplaceAll(strings.TrimSpace(relPath), "\\", "/")), "/")
	if clean == "" || clean == "." {
		return s.worktreeRel
	}
	return path.Join(s.worktreeRel, clean)
}

// Close removes the temporary detached worktree and prunes git worktree metadata.
func (s *GitSnapshot) Close(ctx context.Context) {
	if s == nil || s.closed || s.ws == nil {
		return
	}
	s.closed = true
	cleanCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 15*time.Second)
	defer cancel()
	_, _ = s.ws.Git(cleanCtx, gatewayplugin.WorkspaceGitParams{
		WorkspaceRef: s.workspaceRef,
		Host:         s.host,
		GrantID:      s.grantID,
		Args:         []string{"worktree", "remove", "--force", s.worktreeRel},
	})
	_, _ = s.ws.Git(cleanCtx, gatewayplugin.WorkspaceGitParams{
		WorkspaceRef: s.workspaceRef,
		Host:         s.host,
		GrantID:      s.grantID,
		Args:         []string{"worktree", "prune"},
	})
}

// DropStaleSnapshots removes the snapshots a process before this one had open when it was killed, in every repository
// something has landed in lately.
func (m *Manager) DropStaleSnapshots(ctx context.Context) error {
	repos, err := m.store.ListLandedRepos(ctx, startedAt.AddDate(0, 0, -7).UnixMilli())
	if err != nil {
		return err
	}
	var errs []error
	for _, repo := range repos {
		if err := m.dropStaleSnapshotsIn(ctx, repo); err != nil {
			errs = append(errs, fmt.Errorf("%s: %w", repo.Root, err))
		}
	}
	return errors.Join(errs...)
}

func (m *Manager) dropStaleSnapshotsIn(ctx context.Context, repo store.LandedRepo) error {
	opened, cleanup, err := m.openWorkspace(ctx, repo.Host, repo.Root)
	if err != nil {
		return err
	}
	defer cleanup()
	st, err := m.ws.Stat(ctx, gatewayplugin.WorkspaceStatParams{WorkspaceRef: opened.WorkspaceRef, Host: opened.Host, Path: readWorktreeDir})
	if err != nil || !st.Exists {
		return err
	}
	listed, err := m.ws.ListDir(ctx, gatewayplugin.WorkspaceListDirParams{WorkspaceRef: opened.WorkspaceRef, Host: opened.Host, Path: readWorktreeDir})
	if err != nil {
		return err
	}
	mine := readWorktreePrefix + snapshotOwner(m.store) + "-"
	for _, e := range listed.Entries {
		rest, ok := strings.CutPrefix(e.Name, mine)
		at, _, _ := strings.Cut(rest, "-")
		if ms, err := strconv.ParseInt(at, 10, 64); !ok || err != nil || ms >= startedAt.UnixMilli() {
			continue
		}
		(&GitSnapshot{ws: m.ws, workspaceRef: opened.WorkspaceRef, host: opened.Host, worktreeRel: path.Join(readWorktreeDir, e.Name)}).Close(ctx)
	}
	return nil
}

// ResolveGitObject resolves <commitSHA>:<relPath> (or <commitSHA> when relPath is empty)
// to its git object ID and object type ("blob", "tree", or "commit").
func ResolveGitObject(
	ctx context.Context,
	ws workspaceclient.Client,
	workspaceRef, host, grantID, commitSHA, relPath string,
) (oid string, objType string, ok bool, err error) {
	spec := strings.TrimSpace(commitSHA)
	if spec == "" {
		return "", "", false, nil
	}
	cleanRel := strings.TrimPrefix(path.Clean("/"+strings.ReplaceAll(strings.TrimSpace(relPath), "\\", "/")), "/")
	if cleanRel != "" && cleanRel != "." {
		spec = spec + ":" + cleanRel
	}
	revRes, err := ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
		WorkspaceRef: workspaceRef,
		Host:         host,
		GrantID:      grantID,
		Args:         []string{"rev-parse", "--verify", spec},
	})
	if err != nil {
		return "", "", false, err
	}
	if revRes.ExitCode == nil || *revRes.ExitCode != 0 {
		return "", "", false, nil
	}
	oid = strings.TrimSpace(revRes.Stdout)
	if oid == "" {
		return "", "", false, nil
	}
	typeRes, err := ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
		WorkspaceRef: workspaceRef,
		Host:         host,
		GrantID:      grantID,
		Args:         []string{"cat-file", "-t", oid},
	})
	if err != nil {
		return "", "", false, err
	}
	if typeRes.ExitCode == nil || *typeRes.ExitCode != 0 {
		return "", "", false, nil
	}
	return oid, strings.TrimSpace(typeRes.Stdout), true, nil
}

// ListGitDir lists direct children of a directory tree at <commitSHA>:<dirRel> via git ls-tree.
func ListGitDir(
	ctx context.Context,
	ws workspaceclient.Client,
	workspaceRef, host, grantID, commitSHA, dirRel string,
) ([]gatewayplugin.WorkspaceDirEntry, bool, error) {
	_, objType, ok, err := ResolveGitObject(ctx, ws, workspaceRef, host, grantID, commitSHA, dirRel)
	if err != nil {
		return nil, false, err
	}
	if !ok || objType != "tree" {
		return nil, false, nil
	}
	cleanRel := strings.TrimPrefix(path.Clean("/"+strings.ReplaceAll(strings.TrimSpace(dirRel), "\\", "/")), "/")
	spec := strings.TrimSpace(commitSHA)
	if cleanRel != "" && cleanRel != "." {
		spec = spec + ":" + cleanRel
	}
	res, err := ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
		WorkspaceRef: workspaceRef,
		Host:         host,
		GrantID:      grantID,
		Args:         []string{"ls-tree", spec},
	})
	if err != nil {
		return nil, false, err
	}
	if res.ExitCode == nil || *res.ExitCode != 0 {
		return nil, false, nil
	}
	entries := make([]gatewayplugin.WorkspaceDirEntry, 0)
	for _, rawLine := range strings.Split(res.Stdout, "\n") {
		line := strings.TrimRight(rawLine, "\r")
		if line == "" {
			continue
		}
		meta, rawName, found := strings.Cut(line, "\t")
		if !found {
			continue
		}
		fields := strings.Fields(meta)
		if len(fields) < 3 {
			continue
		}
		name := unquoteGitPath(rawName)
		entries = append(entries, gatewayplugin.WorkspaceDirEntry{
			Name: name,
			Dir:  fields[1] == "tree",
		})
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].Name < entries[j].Name })
	return entries, true, nil
}

// unquoteGitPath decodes git's C-style quoted pathnames (including UTF-8 octal escapes).
func unquoteGitPath(s string) string {
	if len(s) < 2 || s[0] != '"' || s[len(s)-1] != '"' {
		return s
	}
	inner := s[1 : len(s)-1]
	out := make([]byte, 0, len(inner))
	for i := 0; i < len(inner); i++ {
		if inner[i] != '\\' || i+1 >= len(inner) {
			out = append(out, inner[i])
			continue
		}
		i++
		switch inner[i] {
		case 'a':
			out = append(out, '\a')
		case 'b':
			out = append(out, '\b')
		case 'f':
			out = append(out, '\f')
		case 'n':
			out = append(out, '\n')
		case 'r':
			out = append(out, '\r')
		case 't':
			out = append(out, '\t')
		case 'v':
			out = append(out, '\v')
		case '\\', '"':
			out = append(out, inner[i])
		default:
			if inner[i] >= '0' && inner[i] <= '7' && i+2 < len(inner) &&
				inner[i+1] >= '0' && inner[i+1] <= '7' &&
				inner[i+2] >= '0' && inner[i+2] <= '7' {
				if v, err := strconv.ParseUint(inner[i:i+3], 8, 8); err == nil {
					out = append(out, byte(v))
					i += 2
					continue
				}
			}
			out = append(out, '\\', inner[i])
		}
	}
	return string(out)
}

func shortCommitSHA(sha string) string {
	sha = strings.TrimSpace(sha)
	if len(sha) > 12 {
		return sha[:12]
	}
	return sha
}

func dedupCommits(commits ...string) []string {
	seen := make(map[string]struct{}, len(commits))
	out := make([]string, 0, len(commits))
	for _, c := range commits {
		c = strings.TrimSpace(c)
		if c == "" {
			continue
		}
		if _, ok := seen[c]; ok {
			continue
		}
		seen[c] = struct{}{}
		out = append(out, c)
	}
	return out
}

func (m *Manager) inspectGitBackedArtifact(ctx context.Context, art store.TaskArtifact) (string, string, error) {
	opened, cleanup, err := m.openWorkspace(ctx, art.Host, art.WorkspaceRoot)
	if err != nil {
		return unavailable(err)
	}
	defer cleanup()

	switch art.Kind {
	case store.ArtifactKindGitCommit:
		_, objType, ok, err := ResolveGitObject(ctx, m.ws, opened.WorkspaceRef, opened.Host, "", art.CommitSHA, "")
		if err != nil {
			return "", "", err
		}
		if !ok || objType != "commit" {
			return store.ArtifactStatusMissing, "git commit object is missing", nil
		}
		return store.ArtifactStatusVerified, "", nil

	case store.ArtifactKindFile, store.ArtifactKindDirectory:
		wantType := "blob"
		if art.Kind == store.ArtifactKindDirectory {
			wantType = "tree"
		}
		oid, objType, ok, err := ResolveGitObject(ctx, m.ws, opened.WorkspaceRef, opened.Host, "", art.LandedCommit, art.RelPath)
		if err != nil {
			return "", "", err
		}
		if !ok || objType != wantType {
			return store.ArtifactStatusMissing, fmt.Sprintf("git object %s:%s is missing", shortCommitSHA(art.LandedCommit), art.RelPath), nil
		}
		if art.LandedObjectID != "" {
			if oid != art.LandedObjectID {
				return store.ArtifactStatusReplaced, fmt.Sprintf("git object changed: expected %s, got %s", art.LandedObjectID, oid), nil
			}
			return store.ArtifactStatusVerified, "", nil
		}
		// Fallback when LandedObjectID is unset: verify exact SHA-256 via detached snapshot.
		snap, err := OpenGitSnapshot(ctx, m.store, m.ws, opened.WorkspaceRef, opened.Host, "", art.LandedCommit)
		if err != nil {
			return store.ArtifactStatusMissing, fmt.Sprintf("open git snapshot: %v", err), nil
		}
		defer snap.Close(ctx)
		if art.Kind == store.ArtifactKindFile {
			st, err := m.ws.Stat(ctx, gatewayplugin.WorkspaceStatParams{
				WorkspaceRef:  opened.WorkspaceRef,
				Host:          opened.Host,
				Path:          snap.Path(art.RelPath),
				IncludeSHA256: true,
			})
			if err != nil {
				return "", "", err
			}
			if !st.Exists || (st.Dir != nil && *st.Dir) {
				return store.ArtifactStatusMissing, "file is missing in git snapshot", nil
			}
			if st.SHA256 != art.Digest {
				return store.ArtifactStatusReplaced, fmt.Sprintf("digest changed: expected %s, got %s", art.Digest, st.SHA256), nil
			}
			return store.ArtifactStatusVerified, "", nil
		}
		digest, _, _, exists, err := m.computeDirectoryDigest(ctx, opened, snap.Path(art.RelPath))
		if err != nil {
			return "", "", err
		}
		if !exists {
			return store.ArtifactStatusMissing, "directory is missing in git snapshot", nil
		}
		if digest != art.Digest {
			return store.ArtifactStatusReplaced, "directory contents changed in git snapshot", nil
		}
		return store.ArtifactStatusVerified, "", nil
	default:
		return store.ArtifactStatusNeedsRepair, fmt.Sprintf("unknown artifact kind %q", art.Kind), nil
	}
}

// RepointTaskArtifactsOnLanding repoints all matching file, directory, and git_commit
// artifacts for a landed task to the landed commit (or task head commit if the merge
// commit modified the same file) in the main repository before the task worktree is reclaimed.
func (m *Manager) RepointTaskArtifactsOnLanding(ctx context.Context, run store.LandingRun) (int, error) {
	if m == nil || m.store == nil || m.ws == nil {
		return 0, nil
	}
	if strings.TrimSpace(run.RepoRoot) == "" {
		return 0, nil
	}
	candidates := dedupCommits(run.LandedCommit, run.TaskHeadCommit)
	if len(candidates) == 0 {
		return 0, nil
	}
	arts, err := m.store.ListArtifacts(ctx, run.IterationID, run.TaskID)
	if err != nil {
		return 0, err
	}
	var targets []store.TaskArtifact
	for _, art := range arts {
		if art.LandedCommit != "" {
			continue
		}
		if art.Kind != store.ArtifactKindFile && art.Kind != store.ArtifactKindDirectory && art.Kind != store.ArtifactKindGitCommit {
			continue
		}
		targets = append(targets, art)
	}
	if len(targets) == 0 {
		return 0, nil
	}
	host := strings.TrimSpace(run.Host)
	if host == "" {
		host = "local"
	}
	opened, err := m.ws.Open(ctx, gatewayplugin.WorkspaceOpenParams{
		Host:    host,
		Root:    run.RepoRoot,
		GrantID: run.GrantID,
	})
	if err != nil {
		return 0, err
	}
	defer func() {
		_, _ = m.ws.Close(ctx, gatewayplugin.WorkspaceCloseParams{
			WorkspaceRef: opened.WorkspaceRef,
			Host:         opened.Host,
		})
	}()

	snapshots := make(map[string]*GitSnapshot)
	defer func() {
		for _, snap := range snapshots {
			snap.Close(ctx)
		}
	}()

	repointed := 0
	for _, art := range targets {
		if _, ok, _ := m.tryRepointArtifactInRepo(ctx, opened, run.GrantID, art, candidates, snapshots); ok {
			repointed++
		}
	}
	return repointed, nil
}

// BackfillArtifact attempts to relocate a single non-git-backed artifact whose worktree
// was already reclaimed by matching it against a landed landing_run or task_git_record.
func (m *Manager) BackfillArtifact(ctx context.Context, art store.TaskArtifact) (store.TaskArtifact, bool, error) {
	if m == nil || m.store == nil || m.ws == nil {
		return art, false, nil
	}
	if art.LandedCommit != "" {
		return art, false, nil
	}
	if art.Kind != store.ArtifactKindFile && art.Kind != store.ArtifactKindDirectory && art.Kind != store.ArtifactKindGitCommit {
		return art, false, nil
	}

	host, repoRoot, grantID, candidates, ok := m.resolveBackfillRepoAndCommits(ctx, art)
	if !ok {
		return art, false, nil
	}
	opened, err := m.ws.Open(ctx, gatewayplugin.WorkspaceOpenParams{
		Host:    host,
		Root:    repoRoot,
		GrantID: grantID,
	})
	if err != nil {
		return art, false, err
	}
	defer func() {
		_, _ = m.ws.Close(ctx, gatewayplugin.WorkspaceCloseParams{
			WorkspaceRef: opened.WorkspaceRef,
			Host:         opened.Host,
		})
	}()

	snapshots := make(map[string]*GitSnapshot)
	defer func() {
		for _, snap := range snapshots {
			snap.Close(ctx)
		}
	}()
	return m.tryRepointArtifactInRepo(ctx, opened, grantID, art, candidates, snapshots)
}

// BackfillLandedArtifacts scans non-repointed artifacts (optionally scoped to iterationID)
// whose tasks have a landed run (or whose worktree is already gone) and repoints them to git.
func (m *Manager) BackfillLandedArtifacts(ctx context.Context, iterationID string) (int, error) {
	if m == nil || m.store == nil || m.ws == nil {
		return 0, nil
	}
	arts, err := m.store.ListArtifactsForGitBackfill(ctx, iterationID)
	if err != nil {
		return 0, err
	}
	repointed := 0
	for _, art := range arts {
		hasLanded := false
		if runs, rerr := m.store.ListLandingRuns(ctx, art.IterationID, art.TaskID, 10); rerr == nil {
			for _, r := range runs {
				if r.State == store.LandingStateLanded && r.RepoRoot != "" {
					hasLanded = true
					break
				}
			}
		}
		if !hasLanded {
			opened, cleanup, oerr := m.openWorkspace(ctx, art.Host, art.WorkspaceRoot)
			if oerr == nil {
				cleanup()
				_ = opened
				continue
			}
		}
		if _, ok, _ := m.BackfillArtifact(ctx, art); ok {
			repointed++
		}
	}
	return repointed, nil
}

func (m *Manager) resolveBackfillRepoAndCommits(
	ctx context.Context,
	art store.TaskArtifact,
) (host, repoRoot, grantID string, commits []string, ok bool) {
	if runs, err := m.store.ListLandingRuns(ctx, art.IterationID, art.TaskID, 20); err == nil {
		var fallback *store.LandingRun
		for i := range runs {
			r := &runs[i]
			if r.State != store.LandingStateLanded || strings.TrimSpace(r.RepoRoot) == "" {
				continue
			}
			if r.AttemptNo == art.AttemptNo {
				h := strings.TrimSpace(r.Host)
				if h == "" {
					h = firstNonEmptyStr(art.Host, "local")
				}
				return h, r.RepoRoot, r.GrantID, dedupCommits(r.LandedCommit, r.TaskHeadCommit), true
			}
			if fallback == nil {
				fallback = r
			}
		}
		if fallback != nil {
			h := strings.TrimSpace(fallback.Host)
			if h == "" {
				h = firstNonEmptyStr(art.Host, "local")
			}
			return h, fallback.RepoRoot, fallback.GrantID, dedupCommits(fallback.LandedCommit, fallback.TaskHeadCommit), true
		}
	}

	if rec, err := m.store.GetTaskGitRecord(ctx, art.IterationID, art.TaskID, art.AttemptNo); err == nil && strings.TrimSpace(rec.RepoRoot) != "" {
		cands := dedupCommits(rec.HeadCommit, art.CommitSHA)
		if len(cands) > 0 {
			return firstNonEmptyStr(rec.Host, art.Host, "local"), rec.RepoRoot, "", cands, true
		}
	}
	if rec, err := m.store.GetLatestTaskGitRecord(ctx, art.IterationID, art.TaskID); err == nil && strings.TrimSpace(rec.RepoRoot) != "" {
		cands := dedupCommits(rec.HeadCommit, art.CommitSHA)
		if len(cands) > 0 {
			return firstNonEmptyStr(rec.Host, art.Host, "local"), rec.RepoRoot, "", cands, true
		}
	}
	return "", "", "", nil, false
}

func (m *Manager) tryRepointArtifactInRepo(
	ctx context.Context,
	opened gatewayplugin.WorkspaceOpenResult,
	grantID string,
	art store.TaskArtifact,
	candidates []string,
	snapshots map[string]*GitSnapshot,
) (store.TaskArtifact, bool, error) {
	switch art.Kind {
	case store.ArtifactKindGitCommit:
		commit := strings.TrimSpace(art.CommitSHA)
		if commit == "" {
			return art, false, nil
		}
		oid, objType, ok, err := ResolveGitObject(ctx, m.ws, opened.WorkspaceRef, opened.Host, grantID, commit, "")
		if err != nil || !ok || objType != "commit" {
			return art, false, err
		}
		updated, err := m.store.RelocateArtifactToGitCommit(
			ctx, art.RefID, opened.Host, opened.Root, oid, oid,
			store.ArtifactStatusVerified, fmt.Sprintf("repointed to git commit %s", shortCommitSHA(oid)),
		)
		if err != nil {
			return art, false, err
		}
		return updated, true, nil

	case store.ArtifactKindFile, store.ArtifactKindDirectory:
		wantType := "blob"
		if art.Kind == store.ArtifactKindDirectory {
			wantType = "tree"
		}
		for _, commit := range candidates {
			oid, objType, ok, err := ResolveGitObject(ctx, m.ws, opened.WorkspaceRef, opened.Host, grantID, commit, art.RelPath)
			if err != nil || !ok || objType != wantType {
				continue
			}
			snap, exists := snapshots[commit]
			if !exists {
				snap, err = OpenGitSnapshot(ctx, m.store, m.ws, opened.WorkspaceRef, opened.Host, grantID, commit)
				if err != nil {
					continue
				}
				snapshots[commit] = snap
			}
			matched := false
			if art.Kind == store.ArtifactKindFile {
				st, serr := m.ws.Stat(ctx, gatewayplugin.WorkspaceStatParams{
					WorkspaceRef:  opened.WorkspaceRef,
					Host:          opened.Host,
					Path:          snap.Path(art.RelPath),
					IncludeSHA256: true,
				})
				if serr == nil && st.Exists && (st.Dir == nil || !*st.Dir) && st.SHA256 == art.Digest {
					matched = true
				}
			} else {
				digest, _, _, dirExists, derr := m.computeDirectoryDigest(ctx, opened, snap.Path(art.RelPath))
				if derr == nil && dirExists && digest == art.Digest {
					matched = true
				}
			}
			if !matched {
				continue
			}
			updated, uerr := m.store.RelocateArtifactToGitCommit(
				ctx, art.RefID, opened.Host, opened.Root, commit, oid,
				store.ArtifactStatusVerified, fmt.Sprintf("repointed to landed commit %s", shortCommitSHA(commit)),
			)
			if uerr != nil {
				return art, false, uerr
			}
			return updated, true, nil
		}
	}
	return art, false, nil
}

func firstNonEmptyStr(vals ...string) string {
	for _, v := range vals {
		if t := strings.TrimSpace(v); t != "" {
			return t
		}
	}
	return ""
}
