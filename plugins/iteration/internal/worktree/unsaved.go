package worktree

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"path"
	"slices"
	"strings"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/workspaceclient"
)

// ErrUnsavedWork is a worktree with something in it that git does not have and that was not kept elsewhere: it stays,
// and so does its branch.
var ErrUnsavedWork = errors.New("worktree holds work that is neither committed nor kept")

// maxListedUnsaved is how many of them an event names; the count says the rest.
const maxListedUnsaved = 50

// keptFile is what is read here of what workspacemode records of a kept deliverable.
type keptFile struct {
	Kind             string `json:"kind"`
	OrigWorkspace    string `json:"origWorkspace"`
	OrigRelPath      string `json:"origRelPath"`
	PreservedRoot    string `json:"preservedRoot"`
	PreservedRelPath string `json:"preservedRelPath"`
}

// unsaved lists what is in the worktree that git has not got, modified, staged or untracked, and that no kept copy reads
// the same as. What git ignores is cache, not work, and does not count.
// The plugin's own directories in it are nobody's work. A worktree git does not know any more is not looked into: what
// is done with it is as before.
func (m *Manager) unsaved(ctx context.Context, opened gatewayplugin.WorkspaceOpenResult, wt store.TaskWorktree) ([]string, error) {
	git := func(args ...string) (string, bool, error) {
		res, err := m.ws.Git(ctx, gatewayplugin.WorkspaceGitParams{WorkspaceRef: opened.WorkspaceRef, Host: opened.Host, Cwd: wt.WorktreeRel, Args: args})
		if err != nil {
			return "", false, err
		}
		return res.Stdout, res.ExitCode != nil && *res.ExitCode == 0, nil
	}
	top, ok, err := git("rev-parse", "--show-toplevel")
	var refused *gatewayplugin.RPCError
	if err != nil && !errors.As(err, &refused) {
		return nil, fmt.Errorf("look at the worktree %s: %w", wt.WorktreeRel, err)
	}
	if err != nil || !ok || !strings.HasSuffix(strings.TrimSpace(top), "/"+wt.WorktreeRel) {
		return nil, nil
	}
	out, ok, err := git("status", "--porcelain=v1", "-z", "-unormal")
	if err != nil {
		return nil, fmt.Errorf("git status in %s: %w", wt.WorktreeRel, err)
	}
	if !ok {
		return nil, fmt.Errorf("%w: git status in %s", ErrGitCommandFailed, wt.WorktreeRel)
	}
	kept := m.keptIn(ctx, wt)
	var left []string
	fields := strings.Split(out, "\x00")
	for i := 0; i < len(fields); i++ {
		entry := fields[i]
		if len(entry) < 4 {
			continue
		}
		if strings.ContainsAny(entry[:2], "RC") {
			i++ // where it came from
		}
		rel := entry[3:]
		if ours(rel) {
			continue
		}
		safe, err := m.keptAs(ctx, opened, wt, rel, kept)
		if err != nil {
			return nil, err
		}
		if !safe {
			left = append(left, rel)
		}
	}
	slices.Sort(left)
	return left, nil
}

func ours(rel string) bool {
	for _, p := range DefaultGitExcludePatterns {
		if strings.HasPrefix("/"+rel, p) {
			return true
		}
	}
	return false
}

// keptIn gathers what was kept of the worktree by the attempts that worked in it.
func (m *Manager) keptIn(ctx context.Context, wt store.TaskWorktree) []keptFile {
	all, err := m.store.ListTaskWorkspaces(ctx, wt.IterationID, wt.TaskID, "")
	if err != nil {
		return nil
	}
	var kept []keptFile
	for _, ws := range all {
		if ws.PreservedAt == 0 || ws.WorkDirRel != wt.WorktreeRel && path.Clean(ws.WorkDirAbs) != path.Clean(wt.WorktreeAbs) {
			continue
		}
		var some []keptFile
		if json.Unmarshal([]byte(ws.PreservedArtifactsJSON), &some) == nil {
			kept = append(kept, some...)
		}
	}
	return kept
}

// keptAs says whether rel, from the worktree, has a copy outside it that reads the same: every file in it, if it is a
// directory. A directory is looked into only when something was kept of it.
func (m *Manager) keptAs(ctx context.Context, opened gatewayplugin.WorkspaceOpenResult, wt store.TaskWorktree, rel string, kept []keptFile) (bool, error) {
	dir := strings.HasSuffix(rel, "/")
	rel = path.Clean(rel)
	if !dir {
		return m.fileKept(ctx, opened, wt, rel, kept)
	}
	if !slices.ContainsFunc(kept, func(k keptFile) bool {
		orig, ok := workspaceclient.RelWithin(wt.WorktreeAbs, path.Join(k.OrigWorkspace, k.OrigRelPath))
		_, under := workspaceclient.RelWithin(orig, rel)
		_, over := workspaceclient.RelWithin(rel, orig)
		return ok && (under || over)
	}) {
		return false, nil
	}
	safe := true
	err := workspaceclient.Walk(ctx, m.ws, opened, path.Join(wt.WorktreeRel, rel), workspaceclient.WalkOptions{Within: wt.WorktreeRel, Limit: maxWalked}, func(sub, _ string) error {
		ok, err := m.fileKept(ctx, opened, wt, path.Join(rel, sub), kept)
		if err == nil && !ok {
			safe = false
			return errStop
		}
		return err
	})
	if errors.Is(err, errStop) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return safe, nil
}

var errStop = errors.New("stop")

// maxWalked is more than a deliverable directory has in it.
const maxWalked = 20000

func (m *Manager) fileKept(ctx context.Context, opened gatewayplugin.WorkspaceOpenResult, wt store.TaskWorktree, rel string, kept []keptFile) (bool, error) {
	stat := func(abs string) (gatewayplugin.WorkspaceStatResult, error) {
		in, ok := workspaceclient.RelWithin(opened.Root, abs)
		if !ok {
			return gatewayplugin.WorkspaceStatResult{}, nil
		}
		return m.ws.Stat(ctx, gatewayplugin.WorkspaceStatParams{WorkspaceRef: opened.WorkspaceRef, Host: opened.Host, Path: in, IncludeSHA256: true})
	}
	var here *gatewayplugin.WorkspaceStatResult
	for _, k := range kept {
		orig, ok := workspaceclient.RelWithin(wt.WorktreeAbs, path.Join(k.OrigWorkspace, k.OrigRelPath))
		if !ok {
			continue
		}
		sub, in := workspaceclient.RelWithin(orig, rel)
		if !in || sub != "." && k.Kind != store.ArtifactKindDirectory {
			continue
		}
		at := path.Join(k.PreservedRoot, k.PreservedRelPath, sub)
		if _, inside := workspaceclient.RelWithin(wt.WorktreeAbs, at); inside {
			continue
		}
		if here == nil {
			st, err := stat(path.Join(wt.WorktreeAbs, rel))
			if err != nil {
				return false, fmt.Errorf("stat %s: %w", rel, err)
			}
			here = &st
		}
		there, err := stat(at)
		if err != nil {
			return false, fmt.Errorf("stat %s: %w", at, err)
		}
		if here.Exists && there.Exists && here.SHA256 != "" && here.SHA256 == there.SHA256 {
			return true, nil
		}
	}
	return false, nil
}

// noteKept says once, for every different set of files, that the worktree stays and why.
func (m *Manager) noteKept(ctx context.Context, wt store.TaskWorktree, left []string) {
	sum := sha256.Sum256([]byte(strings.Join(left, "\x00")))
	payload, _ := json.Marshal(map[string]any{
		"worktreeAbs": wt.WorktreeAbs,
		"branch":      wt.Branch,
		"files":       left[:min(len(left), maxListedUnsaved)],
		"fileCount":   len(left),
	})
	_, _ = m.store.AppendEvent(ctx, domain.Event{
		EventID:     fmt.Sprintf("worktree.kept:%s:%s", wt.ID, hex.EncodeToString(sum[:8])),
		IterationID: wt.IterationID,
		TaskID:      wt.TaskID,
		AttemptNo:   wt.AttemptNo,
		Kind:        "worktree.kept",
		Actor:       "plugin:iteration",
		PayloadJSON: string(payload),
	})
}

func listedUnsaved(left []string) string {
	shown := left[:min(len(left), 10)]
	s := strings.Join(shown, ", ")
	if more := len(left) - len(shown); more > 0 {
		s += fmt.Sprintf(" and %d more", more)
	}
	return s
}
