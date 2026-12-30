package engine

import (
	"context"
	"fmt"

	"github.com/noir017/fleetherd/plugins/iteration/internal/gitops"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// stepTidy has the worktrees of finished tasks looked at once each.
func (e *Engine) stepTidy(ctx context.Context, it store.Iteration, t store.Task) {
	if t.Phase != store.PhaseDone {
		return
	}
	if done, err := e.tidied(ctx, it, t); err != nil || done {
		return
	}
	task := t
	e.spawn(it.ID, "tidy:"+it.ID+"/"+t.ID, func(ctx context.Context) error { return e.tidy(ctx, it, task) })
}

func tidyKey(runID string) string { return "tidy:" + runID }

// tidied says whether every place of the task's runs was looked at already.
func (e *Engine) tidied(ctx context.Context, it store.Iteration, t store.Task) (bool, error) {
	runs, err := e.st.TaskRuns(ctx, it.ID, t.ID)
	if err != nil {
		return false, err
	}
	for _, r := range placesOf(runs) {
		if seen, err := e.st.Seen(ctx, tidyKey(r.ID)); err != nil || !seen {
			return false, err
		}
	}
	return true, nil
}

// placesOf lists the runs whose place is the plugin's to take away: the last executor's worktree, and each
// reviewer's checkout.
func placesOf(runs []store.Run) []store.Run {
	var out []store.Run
	var work *store.Run
	for i := range runs {
		r := runs[i]
		switch {
		case r.EndedAt == 0:
			return nil
		case r.Input.Worktree == "":
		case r.Role == store.RoleReview:
			out = append(out, r)
		case r.Role == store.RoleWork:
			work = &runs[i]
		}
	}
	if work != nil {
		out = append(out, *work)
	}
	return out
}

func (e *Engine) tidyAll(ctx context.Context, it store.Iteration, tasks []store.Task) {
	for _, t := range tasks {
		if t.Phase != store.PhaseDone {
			continue
		}
		if done, err := e.tidied(ctx, it, t); err == nil && !done {
			if err := e.tidy(ctx, it, t); err != nil {
				e.logf("iteration %s: tidy %s: %v", it.ID, t.ID, err)
			}
		}
	}
}

// tidy takes away a finished task's worktree and its reviewers' checkouts, each only when what it holds is kept
// on a branch: nothing committed since the version delivered and nothing left uncommitted. Files git ignores do
// not keep it. Whatever else is found stays, and is written down once.
func (e *Engine) tidy(ctx context.Context, it store.Iteration, t store.Task) error {
	runs, err := e.st.TaskRuns(ctx, it.ID, t.ID)
	if err != nil {
		return err
	}
	out, err := e.st.Output(ctx, it.ID, t.ID, t.OutputRev)
	if err != nil || out.Delivery == nil {
		return err
	}
	lock := e.repoLock(it.Config.Host, it.Config.Root)
	lock.Lock()
	defer lock.Unlock()
	h, err := gitops.Repo{WS: e.gw, Host: it.Config.Host, Root: it.Config.Root, GrantID: it.GrantID}.Open(ctx)
	if err != nil {
		return err
	}
	defer h.Close()
	wts, err := h.Worktrees(ctx)
	if err != nil {
		return err
	}
	there := map[string]bool{}
	for _, wt := range wts {
		there[wt.Path] = true
	}
	for _, r := range placesOf(runs) {
		if seen, err := e.st.Seen(ctx, tidyKey(r.ID)); err != nil || seen {
			if err != nil {
				return err
			}
			continue
		}
		keep := r.Input.Head
		if r.Role == store.RoleWork && out.Manifest.Git != nil {
			keep = out.Manifest.Git.Head
		}
		what, err := e.takeAway(ctx, h, r.Input, keep, there[r.Input.Cwd])
		if err != nil {
			return err
		}
		if err := e.st.Tx(ctx, func(tx *store.Tx) error {
			_, err := tx.Record(ctx, store.HistoryEntry{IID: it.ID, Task: t.ID, EventKey: tidyKey(r.ID), Actor: "plugin", Kind: "tidy",
				Detail: mustJSON(map[string]string{"path": r.Input.Worktree, "result": what})})
			return err
		}); err != nil {
			return err
		}
	}
	return nil
}

func (e *Engine) takeAway(ctx context.Context, h *gitops.Handle, in store.RunInput, keep string, there bool) (string, error) {
	if !there {
		return "already gone", nil
	}
	head, err := h.Commit(ctx, in.Worktree, "HEAD")
	if err != nil {
		return "", err
	}
	if keep != "" && head != keep {
		return fmt.Sprintf("kept: it is at %s, not at %s that was delivered", short(head), short(keep)), nil
	}
	dirty, err := h.Status(ctx, in.Worktree)
	if err != nil {
		return "", err
	}
	if len(dirty) > 0 {
		return fmt.Sprintf("kept: %d change(s) not committed: %s", len(dirty), list(dirty, len(dirty), 10)), nil
	}
	if err := h.RemoveWorktree(ctx, in.Worktree, true); err != nil {
		return "", err
	}
	return "removed", nil
}
