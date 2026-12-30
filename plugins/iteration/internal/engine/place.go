package engine

import (
	"context"
	"errors"
	"path"

	"github.com/noir017/fleetherd/plugins/iteration/internal/gitops"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// The places a non-git iteration works in: a directory of each task's own under the chosen root, the root itself
// shared by every task, or the root with nothing collected from it but the reply.
const (
	WorkspaceDir    = "dir"
	WorkspaceShared = "shared"
	WorkspaceText   = "text"
)

// Gaps a directory output can have.
const (
	GapFilesIncomplete = "files_incomplete"
	GapSharedOverlap   = "shared_overlap"
)

// fileCap is how many files of one directory are looked at; past it the listing is cut short and said to be.
const fileCap = 1000

// sharedSkip are the top-level entries of a shared directory that are nobody's task output: git's and the plugin's.
var sharedSkip = map[string]bool{".git": true, ".worktrees": true}

// outRel is where the files a run changed are saved, beside the worktrees and outside every task's place.
func outRel(iid, task, key string) string {
	return ".worktrees/iter-" + iid + "-out/" + task + "/" + key
}

func (e *Engine) openPlace(ctx context.Context, it store.Iteration) (*gitops.Handle, error) {
	return gitops.Repo{WS: e.gw, Host: it.Config.Host, Root: it.Config.Root, GrantID: it.GrantID}.Open(ctx)
}

// preparePlace gets a non-git run's place ready: a task's own directory made once, a shared one used as it is, and
// what is in either listed before work starts. A reviewer looks at the saved copies of the version it is given.
func (e *Engine) preparePlace(ctx context.Context, it store.Iteration, run store.Run) error {
	h, err := e.openPlace(ctx, it)
	if err != nil {
		return err
	}
	defer h.Close()
	in := run.Input
	if run.Role == store.RoleReview {
		in.Cwd = h.Root()
		if out, err := e.st.Output(ctx, it.ID, run.Task, in.OutputRev); err == nil && out.Manifest.Files != nil && out.Manifest.Files.Place != "" {
			in.Cwd = out.Manifest.Files.Place
		}
		return e.update(ctx, run.ID, run.State, func(_ *store.Tx, r *store.Run) error { r.Input, r.State = in, store.RunOpening; return nil })
	}
	first := in.Cwd == ""
	switch it.Config.Workspace {
	case WorkspaceDir:
		in.Worktree = worktreeRel(it.ID, run.Task)
		in.Cwd = path.Join(h.Root(), in.Worktree)
		if !in.BaselineDone {
			if err := h.MakeOwnDir(ctx, in.Worktree); err != nil {
				return err
			}
		}
	default:
		in.Cwd = h.Root()
	}
	if first {
		if in.Inputs, err = e.inputsFor(ctx, h, it, run.Task); err != nil {
			return err
		}
	}
	if it.Config.Workspace != WorkspaceText && !in.BaselineDone {
		dir, skip := ".", sharedSkip
		if it.Config.Workspace == WorkspaceDir {
			dir, skip = in.Worktree, nil
		}
		list, whole, err := h.Walk(ctx, dir, skip, fileCap)
		if err != nil {
			return err
		}
		in.Baseline, in.BaselineDone, in.BaselineCut = fileFacts(list), true, !whole
	}
	return e.update(ctx, run.ID, run.State, func(tx *store.Tx, r *store.Run) error {
		r.Input, r.State = in, store.RunOpening
		_, err := tx.Record(ctx, store.HistoryEntry{IID: it.ID, Task: run.Task, EventKey: "place:" + run.ID, Actor: "plugin", Kind: "place",
			Detail: mustJSON(map[string]any{"cwd": in.Cwd, "workspace": it.Config.Workspace, "baseline": len(in.Baseline), "cut": in.BaselineCut})})
		return err
	})
}

func fileFacts(list []gitops.Entry) []store.FileFact {
	out := make([]store.FileFact, len(list))
	for i, e := range list {
		out[i] = store.FileFact{Path: e.Path, Size: e.Size, Mtime: e.Mtime}
	}
	return out
}

// changedSince lists what is new or changed in a directory since its baseline, and what went away. Size and
// modification time tell; nothing is read.
func changedSince(base []store.FileFact, now []gitops.Entry, whole bool) (changed []store.FileFact, removed []string) {
	was := make(map[string]store.FileFact, len(base))
	for _, f := range base {
		was[f.Path] = f
	}
	seen := make(map[string]bool, len(now))
	for _, e := range now {
		seen[e.Path] = true
		old, ok := was[e.Path]
		if ok && old.Size == e.Size && old.Mtime == e.Mtime {
			continue
		}
		changed = append(changed, store.FileFact{Path: e.Path, Size: e.Size, Mtime: e.Mtime, New: !ok})
	}
	if whole {
		for _, f := range base {
			if !seen[f.Path] {
				removed = append(removed, f.Path)
			}
		}
	}
	return changed, removed
}

// placeFacts reads what a run changed in its directory and saves each changed file, read back and checked, under a
// place named by key. Nothing in the directory is deleted or changed. A copy that reads back different is made again
// once; it is the original that changed if it still does not match, and the collection is tried again later.
func (e *Engine) placeFacts(ctx context.Context, it store.Iteration, task string, in store.RunInput, key string, same *store.FileFacts) (*store.FileFacts, []string, error) {
	if it.Config.Workspace == WorkspaceText || !in.BaselineDone {
		return nil, nil, nil
	}
	h, err := e.openPlace(ctx, it)
	if err != nil {
		return nil, nil, err
	}
	defer h.Close()
	dir, skip := ".", sharedSkip
	if it.Config.Workspace == WorkspaceDir {
		dir, skip = in.Worktree, nil
	}
	list, whole, err := h.Walk(ctx, dir, skip, fileCap)
	if err != nil {
		return nil, nil, err
	}
	changed, removed := changedSince(in.Baseline, list, whole && !in.BaselineCut)
	if same != nil && sameChanges(same, changed, removed) {
		return nil, nil, errUnchanged
	}
	ff := &store.FileFacts{Dir: path.Join(h.Root(), dir), ChangedTotal: len(changed), Removed: capList(removed), RemovedTotal: len(removed)}
	var gaps []string
	if !whole || in.BaselineCut {
		gaps = append(gaps, GapFilesIncomplete)
	}
	if len(changed) == 0 {
		return ff, gaps, nil
	}
	place := outRel(it.ID, task, key)
	ff.Place = path.Join(h.Root(), place)
	for i := range changed {
		f := &changed[i]
		if err := saveFile(ctx, h, path.Join(dir, f.Path), path.Join(place, f.Path), f); err != nil {
			return nil, nil, err
		}
	}
	if len(changed) > listCap {
		changed = changed[:listCap]
	}
	ff.Changed = changed
	return ff, gaps, nil
}

func sameChanges(f *store.FileFacts, changed []store.FileFact, removed []string) bool {
	if f.ChangedTotal != len(changed) || f.RemovedTotal != len(removed) || len(f.Changed) != len(changed) {
		return false
	}
	for i, c := range changed {
		if o := f.Changed[i]; o.Path != c.Path || o.Size != c.Size || o.Mtime != c.Mtime {
			return false
		}
	}
	return true
}

func saveFile(ctx context.Context, h *gitops.Handle, from, to string, f *store.FileFact) error {
	for try := 0; ; try++ {
		sum, err := h.Digest(ctx, from)
		if err != nil {
			return err
		}
		linked, err := h.CopyFile(ctx, from, to, sum, f.Size)
		var mm *gitops.CopyMismatch
		if errors.As(err, &mm) && try == 0 {
			continue
		}
		if err != nil {
			return err
		}
		f.SHA256, f.Linked = sum, linked
		return nil
	}
}

// overlapped says whether another executor worked in the shared directory while this run did, so what changed
// there is not this run's alone.
func overlapped(runs []store.Run, run store.Run, until int64) bool {
	for _, r := range runs {
		if r.ID == run.ID || r.Role != store.RoleWork || r.Input.Cwd != run.Input.Cwd {
			continue
		}
		if r.StartedAt < until && (r.EndedAt == 0 || r.EndedAt > run.StartedAt) {
			return true
		}
	}
	return false
}

// tidyDir takes away a finished task's own directory once everything in it is what was saved: the files it started
// with, unchanged, and the delivered version's files as they were saved. Anything else keeps it, written down once.
func (e *Engine) tidyDir(ctx context.Context, it store.Iteration, work store.Run, out store.Output) (map[string]any, error) {
	h, err := e.openPlace(ctx, it)
	if err != nil {
		return nil, err
	}
	defer h.Close()
	there, err := h.Exists(ctx, work.Input.Worktree)
	if err != nil || !there {
		return map[string]any{"result": "already_gone"}, err
	}
	list, whole, err := h.Walk(ctx, work.Input.Worktree, nil, fileCap)
	if err != nil {
		return nil, err
	}
	f := out.Manifest.Files
	switch {
	case !whole || work.Input.BaselineCut:
		return map[string]any{"result": "kept_not_all_read", "cap": fileCap}, nil
	case f == nil || f.ChangedTotal > len(f.Changed):
		return map[string]any{"result": "kept_not_all_saved"}, nil
	}
	want := map[string]store.FileFact{}
	for _, b := range work.Input.Baseline {
		want[b.Path] = b
	}
	for _, p := range f.Removed {
		delete(want, p)
	}
	for _, c := range f.Changed {
		want[c.Path] = c
	}
	for _, e := range list {
		w, ok := want[e.Path]
		if !ok || w.Size != e.Size || w.Mtime != e.Mtime {
			return map[string]any{"result": "kept_changed", "file": e.Path}, nil
		}
		delete(want, e.Path)
	}
	if len(want) > 0 {
		return map[string]any{"result": "kept_missing", "files": len(want)}, nil
	}
	left, err := h.RemoveTree(ctx, work.Input.Worktree)
	if err != nil {
		return nil, err
	}
	if left != "" {
		return map[string]any{"result": "partly_removed", "left": left}, nil
	}
	return map[string]any{"result": "removed"}, nil
}
