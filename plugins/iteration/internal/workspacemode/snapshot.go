package workspacemode

import (
	"context"
	"encoding/json"
	"fmt"
	"path"
	"sort"
	"strings"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/workspaceclient"
)

var defaultSnapshotSkipDirs = map[string]bool{
	".git":           true,
	".worktrees":     true,
	".fleetherd-iter": true,
}

// CaptureDirectorySnapshot walks a non-git (or git) directory through gateway workspace.files
// and records deterministic file metadata (relPath, size, mtimeMs, sha256).
func CaptureDirectorySnapshot(
	ctx context.Context,
	ws workspaceclient.Client,
	host, root, grantID string,
	nowMs int64,
) (DirectorySnapshot, error) {
	if ws == nil {
		return DirectorySnapshot{}, ErrWorkspaceClientNeeded
	}
	opened, err := ws.Open(ctx, gatewayplugin.WorkspaceOpenParams{
		Host:    host,
		Root:    root,
		GrantID: grantID,
	})
	if err != nil {
		return DirectorySnapshot{}, fmt.Errorf("open workspace for snapshot: %w", err)
	}
	defer func() {
		_, _ = ws.Close(ctx, gatewayplugin.WorkspaceCloseParams{
			WorkspaceRef: opened.WorkspaceRef,
			Host:         opened.Host,
		})
	}()

	snap := DirectorySnapshot{
		CapturedAt: nowMs,
		Host:       opened.Host,
		Root:       store.NormalizeWorkspaceRoot(opened.Root),
		Files:      make([]FileEntry, 0),
	}

	var walk func(relDir string) error
	walk = func(relDir string) error {
		if snap.Truncated {
			return nil
		}
		listed, err := ws.ListDir(ctx, gatewayplugin.WorkspaceListDirParams{
			WorkspaceRef: opened.WorkspaceRef,
			Host:         opened.Host,
			Path:         relDir,
		})
		if err != nil {
			return fmt.Errorf("list dir %q: %w", relDir, err)
		}
		entries := append([]gatewayplugin.WorkspaceDirEntry(nil), listed.Entries...)
		sort.Slice(entries, func(i, j int) bool {
			return entries[i].Name < entries[j].Name
		})
		for _, entry := range entries {
			if snap.Truncated {
				return nil
			}
			// What a link leads to is where it is, or not in here at all: that would be refused.
			if entry.Link || entry.Dir && defaultSnapshotSkipDirs[entry.Name] {
				continue
			}
			childRel := entry.Name
			if relDir != "" {
				childRel = path.Join(relDir, entry.Name)
			}
			if entry.Dir {
				if err := walk(childRel); err != nil {
					return err
				}
				continue
			}
			if len(snap.Files) >= MaxSnapshotFiles {
				snap.Truncated = true
				return nil
			}
			st, err := ws.Stat(ctx, gatewayplugin.WorkspaceStatParams{
				WorkspaceRef:  opened.WorkspaceRef,
				Host:          opened.Host,
				Path:          childRel,
				IncludeSHA256: true,
			})
			if err != nil {
				return fmt.Errorf("stat %q: %w", childRel, err)
			}
			if !st.Exists {
				continue
			}
			var size int64
			if st.Size != nil {
				size = *st.Size
			}
			var mtimeMs int64
			if st.MtimeMs != nil {
				mtimeMs = int64(*st.MtimeMs)
			}
			snap.Files = append(snap.Files, FileEntry{
				RelPath: childRel,
				Size:    size,
				MtimeMs: mtimeMs,
				SHA256:  st.SHA256,
			})
		}
		return nil
	}

	if err := walk(""); err != nil {
		return DirectorySnapshot{}, err
	}
	sort.Slice(snap.Files, func(i, j int) bool {
		return snap.Files[i].RelPath < snap.Files[j].RelPath
	})
	snap.FileCount = len(snap.Files)
	return snap, nil
}

// DiffSnapshots compares a pre-execution baseline snapshot against a current directory snapshot.
func DiffSnapshots(
	wsRec store.TaskWorkspace,
	baseline DirectorySnapshot,
	current DirectorySnapshot,
) WorkspaceDiff {
	baseMap := make(map[string]FileEntry, len(baseline.Files))
	for _, f := range baseline.Files {
		baseMap[f.RelPath] = f
	}
	currMap := make(map[string]FileEntry, len(current.Files))
	for _, f := range current.Files {
		currMap[f.RelPath] = f
	}

	diff := WorkspaceDiff{
		IterationID:       wsRec.IterationID,
		TaskID:            wsRec.TaskID,
		AttemptNo:         wsRec.AttemptNo,
		Mode:              wsRec.Mode,
		Host:              wsRec.Host,
		Root:              wsRec.WorkDirAbs,
		BaselineAt:        baseline.CapturedAt,
		ComparedAt:        current.CapturedAt,
		BaselineTruncated: baseline.Truncated,
		CurrentTruncated:  current.Truncated,
	}

	for _, cur := range current.Files {
		prev, existed := baseMap[cur.RelPath]
		if !existed {
			diff.Added = append(diff.Added, cur)
			continue
		}
		if fileChanged(prev, cur) {
			diff.Modified = append(diff.Modified, FileModification{
				RelPath: cur.RelPath,
				Before:  prev,
				After:   cur,
			})
		}
	}
	for _, prev := range baseline.Files {
		if _, exists := currMap[prev.RelPath]; !exists {
			diff.Deleted = append(diff.Deleted, prev)
		}
	}

	sort.Slice(diff.Added, func(i, j int) bool { return diff.Added[i].RelPath < diff.Added[j].RelPath })
	sort.Slice(diff.Modified, func(i, j int) bool { return diff.Modified[i].RelPath < diff.Modified[j].RelPath })
	sort.Slice(diff.Deleted, func(i, j int) bool { return diff.Deleted[i].RelPath < diff.Deleted[j].RelPath })

	diff.HasChanges = len(diff.Added) > 0 || len(diff.Modified) > 0 || len(diff.Deleted) > 0
	diff.Summary = FormatDiffSummary(diff)
	return diff
}

func fileChanged(before, after FileEntry) bool {
	if before.SHA256 != "" && after.SHA256 != "" {
		return before.SHA256 != after.SHA256
	}
	return before.Size != after.Size || before.MtimeMs != after.MtimeMs
}

// FormatDiffSummary renders a concise, deterministic human- and reviewer-readable summary of file changes.
func FormatDiffSummary(diff WorkspaceDiff) string {
	if !diff.HasChanges {
		return "No file changes detected relative to pre-attempt baseline."
	}
	var b strings.Builder
	fmt.Fprintf(&b, "Shared-directory changes vs. pre-attempt baseline: +%d added, ~%d modified, -%d deleted.",
		len(diff.Added), len(diff.Modified), len(diff.Deleted))
	if diff.BaselineTruncated || diff.CurrentTruncated {
		b.WriteString(" (Note: directory scan hit file cap; listing may be partial.)")
	}
	const maxPerCategory = 20
	appendList := func(label string, items []string) {
		if len(items) == 0 {
			return
		}
		b.WriteString("\n" + label + ":")
		limit := len(items)
		if limit > maxPerCategory {
			limit = maxPerCategory
		}
		for i := 0; i < limit; i++ {
			b.WriteString("\n- " + items[i])
		}
		if len(items) > maxPerCategory {
			fmt.Fprintf(&b, "\n- ... (%d more)", len(items)-maxPerCategory)
		}
	}

	added := make([]string, 0, len(diff.Added))
	for _, f := range diff.Added {
		added = append(added, fmt.Sprintf("%s (%d bytes)", f.RelPath, f.Size))
	}
	modified := make([]string, 0, len(diff.Modified))
	for _, m := range diff.Modified {
		modified = append(modified, fmt.Sprintf("%s (%d -> %d bytes)", m.RelPath, m.Before.Size, m.After.Size))
	}
	deleted := make([]string, 0, len(diff.Deleted))
	for _, f := range diff.Deleted {
		deleted = append(deleted, fmt.Sprintf("%s (was %d bytes)", f.RelPath, f.Size))
	}
	appendList("Added", added)
	appendList("Modified", modified)
	appendList("Deleted", deleted)
	return b.String()
}

func decodeSnapshot(raw string) (DirectorySnapshot, error) {
	if strings.TrimSpace(raw) == "" {
		return DirectorySnapshot{}, fmt.Errorf("%w: baseline snapshot is empty", ErrInvalidInput)
	}
	var snap DirectorySnapshot
	if err := json.Unmarshal([]byte(raw), &snap); err != nil {
		return DirectorySnapshot{}, fmt.Errorf("decode baseline snapshot: %w", err)
	}
	return snap, nil
}
