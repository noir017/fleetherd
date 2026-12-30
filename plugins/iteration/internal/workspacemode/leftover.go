package workspacemode

import (
	"context"
	"fmt"
	"path"
	"slices"
	"strings"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/workspaceclient"
)

// maxListedLeftovers is how many of them an event or a note names; the count says the rest.
const maxListedLeftovers = 50

// leftover is what changed in a task's own directory during the attempt and is kept nowhere else.
type leftover struct {
	files     []string // from the directory
	unchecked bool     // more files than one look takes: not all could be compared
}

func (l leftover) any() bool { return len(l.files) > 0 || l.unchecked }

// leftovers compares the directory with what it held when the attempt began and with what was kept of it. A file that is
// new or changed since is safe only where a kept copy of it, outside the directory, reads the same as it does now.
func (m *Manager) leftovers(
	ctx context.Context, fc workspaceclient.FileOpsClient, base gatewayplugin.WorkspaceOpenResult, ws store.TaskWorkspace, kept []PreservedArtifact,
) (leftover, error) {
	now, err := CaptureDirectorySnapshot(ctx, fc, ws.Host, ws.WorkDirAbs, ws.GrantID, m.now().UnixMilli())
	if err != nil {
		return leftover{}, fmt.Errorf("look over %s: %w", ws.WorkDirAbs, err)
	}
	var before DirectorySnapshot
	if strings.TrimSpace(ws.BaselineSnapshotJSON) != "" {
		if before, err = decodeSnapshot(ws.BaselineSnapshotJSON); err != nil {
			return leftover{}, err
		}
	}
	diff := DiffSnapshots(ws, before, now)
	changed := slices.Clone(diff.Added)
	for _, mod := range diff.Modified {
		changed = append(changed, mod.After)
	}
	out := leftover{unchecked: now.Truncated}
	dirs := []string{ws.WorkDirAbs, now.Root}
	for _, f := range changed {
		safe, err := keptCopy(ctx, fc, base, dirs, f, kept)
		if err != nil {
			return leftover{}, err
		}
		if !safe {
			out.files = append(out.files, f.RelPath)
		}
	}
	slices.Sort(out.files)
	return out, nil
}

// keptCopy says whether f, a file in the directory, has a copy outside it that reads as f does now.
func keptCopy(
	ctx context.Context, fc workspaceclient.FileOpsClient, base gatewayplugin.WorkspaceOpenResult, dirs []string, f FileEntry, kept []PreservedArtifact,
) (bool, error) {
	for _, k := range kept {
		at, ok := copyOf(k, dirs, f.RelPath)
		if !ok || slices.ContainsFunc(dirs, func(dir string) bool { _, in := workspaceclient.RelWithin(dir, at); return in }) {
			continue
		}
		rel, inBase := workspaceclient.RelWithin(base.Root, at)
		if !inBase {
			continue
		}
		st, err := fc.Stat(ctx, gatewayplugin.WorkspaceStatParams{WorkspaceRef: base.WorkspaceRef, Host: base.Host, Path: rel, IncludeSHA256: true})
		if err != nil {
			return false, fmt.Errorf("stat %q: %w", rel, err)
		}
		if st.Exists && sameFile(f, st) {
			return true, nil
		}
	}
	return false, nil
}

// copyOf is where k keeps rel, a file of the directory at one of dirs, if it does.
func copyOf(k PreservedArtifact, dirs []string, rel string) (string, bool) {
	for _, dir := range dirs {
		orig, ok := workspaceclient.RelWithin(dir, path.Join(k.OrigWorkspace, k.OrigRelPath))
		if !ok {
			continue
		}
		sub, in := workspaceclient.RelWithin(orig, rel)
		if !in || sub != "." && k.Kind != store.ArtifactKindDirectory {
			continue
		}
		return path.Join(k.PreservedRoot, k.PreservedRelPath, sub), true
	}
	return "", false
}

// sameFile compares digests; the gateway gives none of a very large file, which is kept as a second name of the same one.
func sameFile(f FileEntry, st gatewayplugin.WorkspaceStatResult) bool {
	if f.SHA256 != "" && st.SHA256 != "" {
		return f.SHA256 == st.SHA256
	}
	return st.Size != nil && *st.Size == f.Size && st.MtimeMs != nil && int64(*st.MtimeMs) == f.MtimeMs
}

// listed names the first of files for a note, and says how many more there are.
func listed(files []string, unchecked bool) string {
	shown := files[:min(len(files), 10)]
	s := strings.Join(shown, ", ")
	if more := len(files) - len(shown); more > 0 {
		s += fmt.Sprintf(" and %d more", more)
	}
	if unchecked {
		s = strings.TrimPrefix(s+"; ", "; ") + fmt.Sprintf("more than %d files, not all compared", MaxSnapshotFiles)
	}
	return s
}

// Note says, for a task's record, why its directory stays and where it is.
func (r CleanupResult) Note() string {
	if r.KeptAt == "" {
		return ""
	}
	return fmt.Sprintf("isolated dir kept at %s: %d file(s) in it are saved nowhere else (%s)", r.KeptAt, len(r.Unsaved), listed(r.Unsaved, r.Unchecked))
}

// Note says, for a task's record, what was left unsaved and where it stays.
func (r PreserveResult) Note() string {
	if len(r.Unsaved) == 0 && !r.Unchecked {
		return ""
	}
	return fmt.Sprintf("no deliverable was registered; %d new file(s) stay in %s (%s)", len(r.Unsaved), r.Workspace.WorkDirAbs, listed(r.Unsaved, r.Unchecked))
}
