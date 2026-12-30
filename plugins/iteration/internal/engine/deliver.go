package engine

import (
	"context"
	"errors"
	"fmt"
	"path"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/gitops"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

var errTargetMoved = errors.New("the target branch moved meanwhile")

// blocked is a delivery git or the gateway refused as things stand: it waits for someone, and nothing is retried.
type blocked struct {
	reason string
	detail string
}

func (b *blocked) Error() string { return b.reason + ": " + b.detail }

// deliver lands an accepted output on the target branch: the target already has it, or fast-forwards to it, or
// takes a merge commit made in a worktree of the plugin's own. The person's checkout only ever moves the way a
// fast-forward pull moves it.
func (e *Engine) deliver(ctx context.Context, it store.Iteration, t store.Task) error {
	out, err := e.st.Output(ctx, it.ID, t.ID, t.OutputRev)
	if err != nil {
		return err
	}
	g := out.Manifest.Git
	if g == nil || g.Commits == 0 {
		return e.delivered(ctx, it, t, out.Rev, store.Delivery{Kind: "text"})
	}
	lock := e.repoLock(it.Config.Host, it.Config.Root)
	lock.Lock()
	defer lock.Unlock()
	h, err := gitops.Repo{WS: e.gw, Host: it.Config.Host, Root: it.Config.Root, GrantID: it.GrantID}.Open(ctx)
	if err != nil {
		return err
	}
	defer h.Close()
	for range 3 {
		d, err := e.land(ctx, h, it, t, g.Head)
		var b *blocked
		switch {
		case errors.Is(err, errTargetMoved):
			continue
		case errors.As(err, &b):
			return e.wait(ctx, it.ID, t.ID, b.reason, b.detail)
		case err != nil:
			return err
		}
		return e.delivered(ctx, it, t, out.Rev, d)
	}
	return errTargetMoved
}

func (e *Engine) land(ctx context.Context, h *gitops.Handle, it store.Iteration, t store.Task, head string) (store.Delivery, error) {
	target := it.Config.TargetBranch
	d := store.Delivery{Kind: "git", Target: target}
	from, err := h.ResolveBranch(ctx, target)
	if err != nil {
		return d, err
	}
	d.From = from
	if in, err := h.IsAncestor(ctx, head, from); err != nil {
		return d, err
	} else if in {
		d.To, d.Method = from, "already"
		return d, nil
	}
	ff, err := h.IsAncestor(ctx, from, head)
	if err != nil {
		return d, err
	}
	next := head
	if !ff {
		if next, err = e.mergeCommit(ctx, h, it, t, from, head); err != nil {
			return d, err
		}
	}
	if d.Method, err = e.moveTarget(ctx, h, target, from, next); err != nil {
		return d, err
	}
	to, err := h.ResolveBranch(ctx, target)
	if err != nil {
		return d, err
	}
	if in, err := h.IsAncestor(ctx, head, to); err != nil || !in {
		return d, errors.Join(err, fmt.Errorf("%s does not have %s after moving it", target, head))
	}
	d.To = to
	return d, nil
}

func mergeWorktree(iid string) string { return ".worktrees/iter-" + iid + "-merge" }

// mergeCommit merges head onto base in a detached worktree of the plugin's own, and removes that worktree after.
func (e *Engine) mergeCommit(ctx context.Context, h *gitops.Handle, it store.Iteration, t store.Task, base, head string) (string, error) {
	rel := mergeWorktree(it.ID)
	wts, err := h.Worktrees(ctx)
	if err != nil {
		return "", err
	}
	for _, wt := range wts {
		if wt.Path == path.Join(h.Root(), rel) {
			if err := h.RemoveWorktree(ctx, rel, true); err != nil {
				return "", err
			}
		}
	}
	if err := h.AddDetached(ctx, rel, base); err != nil {
		return "", err
	}
	defer func() {
		if err := h.RemoveWorktree(context.WithoutCancel(ctx), rel, true); err != nil {
			e.logf("iteration %s: remove %s: %v", it.ID, rel, err)
		}
	}()
	msg := fmt.Sprintf("Merge iteration %s task %s: %s", it.ID, t.ID, clip(t.Spec.Title, 100))
	oid, err := h.MergeInto(ctx, rel, head, msg)
	if f, ok := gitops.IsFailed(err); ok {
		return "", &blocked{reason: WaitMergeConflict, detail: clip(strings.TrimSpace(f.Stderr), 2000)}
	}
	return oid, err
}

// moveTarget moves the target branch from old to next: by a fast-forward where it is checked out, else by a
// compare-and-swap of the ref.
func (e *Engine) moveTarget(ctx context.Context, h *gitops.Handle, target, old, next string) (string, error) {
	wts, err := h.Worktrees(ctx)
	if err != nil {
		return "", err
	}
	method, cwd := "update-ref", ""
	for _, wt := range wts {
		if wt.Branch != target {
			continue
		}
		method = "checkout-ff"
		switch {
		case wt.Path == h.Root():
			cwd = "."
		case strings.HasPrefix(wt.Path, h.Root()+"/"):
			cwd = strings.TrimPrefix(wt.Path, h.Root()+"/")
		default:
			return method, &blocked{reason: WaitMergeBlocked, detail: fmt.Sprintf("%s is checked out at %s, outside %s", target, wt.Path, h.Root())}
		}
	}
	if method == "checkout-ff" {
		err = h.FastForwardCheckout(ctx, cwd, next)
	} else {
		err = h.UpdateBranch(ctx, target, next, old)
	}
	if err == nil {
		return method, nil
	}
	now, rerr := h.ResolveBranch(ctx, target)
	if rerr == nil && now != old {
		return method, errTargetMoved
	}
	if permanent(err) {
		return method, &blocked{reason: WaitMergeBlocked, detail: clip(errText(err), 2000)}
	}
	return method, err
}

func (e *Engine) delivered(ctx context.Context, it store.Iteration, t store.Task, rev int, d store.Delivery) error {
	return e.st.Tx(ctx, func(tx *store.Tx) error {
		cur, err := tx.Task(ctx, it.ID, t.ID)
		if err != nil {
			return err
		}
		if cur.Phase != store.PhaseDeliver || cur.OutputRev != rev {
			return nil
		}
		d.At = tx.Now()
		if err := tx.UpdateOutput(ctx, it.ID, t.ID, rev, store.OutputUpdate{Delivery: &d}); err != nil {
			return err
		}
		if err := tx.UpdateTask(ctx, it.ID, t.ID, store.TaskUpdate{Phase: store.PhaseDone}); err != nil {
			return err
		}
		_, err = tx.Record(ctx, store.HistoryEntry{IID: it.ID, Task: t.ID, EventKey: fmt.Sprintf("delivered:%s:%s:%d", it.ID, t.ID, rev),
			Actor: "plugin", Kind: "delivered", Detail: mustJSON(map[string]any{"rev": rev, "delivery": d})})
		return err
	})
}

func (e *Engine) wait(ctx context.Context, iid, task, reason, detail string) error {
	return e.st.Tx(ctx, func(tx *store.Tx) error {
		if err := tx.UpdateTask(ctx, iid, task, store.TaskUpdate{Wait: &reason, Detail: &detail}); err != nil {
			return err
		}
		_, err := tx.Record(ctx, store.HistoryEntry{IID: iid, Task: task, EventKey: fmt.Sprintf("wait:%s:%s:%s:%d", iid, task, reason, tx.Now()),
			Actor: "plugin", Kind: "waiting", Detail: mustJSON(map[string]string{"reason": reason, "detail": detail})})
		return err
	})
}

// finishIfDone ends a list iteration once every task is done, skipped or cancelled and nothing is under way.
func (e *Engine) finishIfDone(ctx context.Context, it store.Iteration) error {
	if it.Config.Stop != "list" {
		return nil
	}
	finished := false
	err := e.st.Tx(ctx, func(tx *store.Tx) error {
		tasks, err := tx.Tasks(ctx, it.ID)
		if err != nil || len(tasks) == 0 {
			return err
		}
		for _, t := range tasks {
			if t.Phase != store.PhaseDone && t.Phase != store.PhaseSkipped && t.Phase != store.PhaseCancelled {
				return nil
			}
		}
		runs, err := tx.ActiveRuns(ctx, it.ID)
		if err != nil || len(runs) > 0 {
			return err
		}
		cur, err := tx.Iteration(ctx, it.ID)
		if err != nil || (cur.State != store.StateRunning && cur.State != store.StateDraining) {
			return err
		}
		if err := tx.UpdateIteration(ctx, it.ID, store.IterationUpdate{State: store.StateCompleted, Reason: str("")}); err != nil {
			return err
		}
		finished = true
		_, err = tx.Record(ctx, store.HistoryEntry{IID: it.ID, EventKey: "completed:" + it.ID, Actor: "plugin", Kind: "completed",
			Detail: mustJSON(map[string]int{"tasks": len(tasks)})})
		return err
	})
	if finished {
		e.changed(it.ID)
	}
	return err
}
