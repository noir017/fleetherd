package app

import (
	"context"
	"encoding/json"
	"fmt"
	"path"
	"slices"
	"strings"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/session"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/version"
	"github.com/noir017/fleetherd/plugins/iteration/internal/workspaceclient"
)

// strayAtMost is how many files the person is told of, and how many are looked at to find them.
const (
	strayAtMost = 50
	strayLookAt = 500
)

// onMisplaced tells the person what an agent has left where it should not have been. When nobody can look, they are told
// of the directory at least; when it left nothing, there is nothing to tell.
func (a *App) onMisplaced(ctx context.Context, m session.Misplaced) {
	st, err := a.Store()
	if err != nil {
		return
	}
	dir := m.Cwd
	if cfg, _, err := st.GetDispatchConfig(ctx, m.IterationID); err == nil && dir == "" {
		dir = cfg.Cwd // the gateway does not say where the agent's own directory is; mostly it is this one
	}
	if dir == "" || path.Clean(dir) == path.Clean(m.WantCwd) {
		return
	}
	ws, err := a.WorkspaceClient()
	var files []string
	if err == nil {
		files, err = changedSince(ctx, ws, m.Host, dir, time.UnixMilli(m.Since))
	}
	_, _ = fmt.Fprintf(a.logger, "[%s] %s was opened in %q instead of %q; it was stopped and moved. Changed there since: %v (%v)\n", version.PluginID, m.Key, dir, m.WantCwd, files, err)
	if err == nil && len(files) == 0 {
		return
	}
	if err := st.SaveStrayFiles(ctx, store.StrayFiles{TopicKey: m.Key, IterationID: m.IterationID, Title: m.Title, Host: m.Host, Dir: dir, Files: files}); err != nil {
		a.logSweepError("tell of stray files", err)
		return
	}
	a.viewHub().NotifyStoreChange()
	_, _ = a.badgeHub().SyncNow(ctx)
}

// changedSince lists the files under dir that were written since then, those committed right onto its branch included.
// Without git it looks at the topmost levels only.
func changedSince(ctx context.Context, ws workspaceclient.Client, host, dir string, since time.Time) ([]string, error) {
	opened, err := ws.Open(ctx, gatewayplugin.WorkspaceOpenParams{Host: host, Root: dir})
	if err != nil {
		return nil, err
	}
	defer func() {
		_, _ = ws.Close(ctx, gatewayplugin.WorkspaceCloseParams{WorkspaceRef: opened.WorkspaceRef, Host: opened.Host})
	}()
	git := func(args ...string) (string, bool) {
		res, err := ws.Git(ctx, gatewayplugin.WorkspaceGitParams{WorkspaceRef: opened.WorkspaceRef, Host: opened.Host, Args: args})
		return res.Stdout, err == nil && res.ExitCode != nil && *res.ExitCode == 0
	}
	var found, look []string
	if out, ok := git("status", "--porcelain=v1", "-uall", "-z"); ok {
		for entry := range strings.SplitSeq(out, "\x00") {
			if len(entry) > 3 && entry[2] == ' ' {
				look = append(look, entry[3:])
			}
		}
		// Landings are merges, so what is on the branch by itself was put there directly.
		out, _ = git("log", "--first-parent", "--no-merges", "--since="+since.UTC().Format(time.RFC3339), "--name-only", "--format=")
		for line := range strings.Lines(out) {
			if line = strings.TrimSpace(line); line != "" {
				found = append(found, line)
			}
		}
	} else {
		look = topmost(ctx, ws, opened.WorkspaceRef, opened.Host)
	}
	for _, p := range look[:min(len(look), strayLookAt)] {
		if strings.HasPrefix(p, ".worktrees/") {
			continue
		}
		st, err := ws.Stat(ctx, gatewayplugin.WorkspaceStatParams{WorkspaceRef: opened.WorkspaceRef, Host: opened.Host, Path: p})
		if err == nil && st.MtimeMs != nil && int64(*st.MtimeMs) >= since.UnixMilli() && (st.Dir == nil || !*st.Dir) {
			found = append(found, p)
		}
	}
	slices.Sort(found)
	found = slices.Compact(found)
	return found[:min(len(found), strayAtMost)], nil
}

func topmost(ctx context.Context, ws workspaceclient.Client, ref, host string) []string {
	var files []string
	dirs := []string{"."}
	for depth := 0; depth < 3 && len(files) < strayLookAt; depth++ {
		var next []string
		for _, d := range dirs[:min(len(dirs), 50)] {
			res, err := ws.ListDir(ctx, gatewayplugin.WorkspaceListDirParams{WorkspaceRef: ref, Host: host, Path: d})
			if err != nil {
				continue
			}
			for _, e := range res.Entries {
				if p := path.Join(d, e.Name); !e.Dir {
					files = append(files, p)
				} else if !strings.HasPrefix(e.Name, ".") && e.Name != "node_modules" {
					next = append(next, p)
				}
			}
		}
		dirs = next
	}
	return files
}

func (a *App) handleUIStraySeen(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	if _, err := RequireHumanViewActor(req); err != nil {
		return nil, err
	}
	var p struct {
		RequestID string `json:"requestId"`
	}
	if err := json.Unmarshal(req.Params, &p); err != nil || strings.TrimSpace(p.RequestID) == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "requestId is required", nil)
	}
	st, err := a.Store()
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	if err := st.StrayFilesSeen(ctx, p.RequestID); err != nil {
		return nil, d2cMapStoreErr(err)
	}
	a.viewHub().NotifyStoreChange()
	_, _ = a.badgeHub().SyncNow(ctx)
	return map[string]any{"ok": true}, nil
}
