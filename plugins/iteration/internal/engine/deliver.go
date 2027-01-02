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

// blocked is a delivery git or the gateway refused as things stand. next is the commit the target was to move to,
// when it got that far: the version itself, or a merge of it onto the target.
type blocked struct {
	reason       string
	said         *store.Msg
	next         string
	conflict     *store.Conflict
	checkFailure *store.CheckFailure
}

func (b *blocked) Error() string {
	return fmt.Sprintf("%s: %s %v", b.reason, b.said.Code, b.said.Params)
}

func conflictSaid(c *gitops.Conflict) *store.Msg {
	return say(WaitMergeConflict, "files", strings.Join(c.Files, ", "), "error", clip(strings.TrimSpace(c.Stderr), 2000))
}

func conflictMsg(c store.Conflict) *store.Msg {
	return say(WaitMergeConflict, "files", strings.Join(c.Files, ", "), "error", c.Error)
}

func conflictUnchangedMsg(c store.Conflict) *store.Msg {
	return say(WaitMergeConflict, "files", strings.Join(c.Files, ", "), "error", c.Error, "unchanged", 1)
}

// FallbackBranch is the iteration's one branch for what was taken in while the target could not move.
func FallbackBranch(iid string) string { return BranchPrefix(iid) + "landing" }

func fallbackWorktree(iid string) string { return ".worktrees/iter-" + iid + "-landing" }

// deliver lands an accepted output on the target branch: the target already has it, or fast-forwards to it, or
// takes a merge commit made in a worktree of the plugin's own. The person's checkout only ever moves the way a
// fast-forward pull moves it. When the target cannot move, the output goes onto the fallback branch, after what is
// waiting there already; a real conflict waits for someone, and the task's branch stays as it is.
func (e *Engine) deliver(ctx context.Context, it store.Iteration, t store.Task) error {
	out, err := e.st.Output(ctx, it.ID, t.ID, t.OutputRev)
	if err != nil {
		return err
	}
	g := out.Manifest.Git
	if g == nil || g.Commits == 0 {
		return e.delivered(ctx, it, t, out.Rev, store.Delivery{Kind: "text"})
	}
	if e.landingBusy(ctx, it.ID) {
		return nil
	}
	lock := e.repoLock(it.Config.Host, it.Config.Root)
	lock.Lock()
	defer lock.Unlock()
	h, err := gitops.Repo{WS: e.gw, Host: it.Config.Host, Root: it.Config.Root, GrantID: it.GrantID}.Open(ctx)
	if err != nil {
		return err
	}
	defer h.Close()
	if pending, why, err := e.fallbackPending(ctx, h, it); err != nil {
		return err
	} else if pending {
		return e.keepOnFallback(ctx, h, it, t, out.Rev, g, g.Head, why)
	}
	msg := fmt.Sprintf("Merge iteration %s task %s: %s", it.ID, t.ID, clip(t.Spec.Title, 100))
	for range 3 {
		d, err := e.land(ctx, h, it, t.ID, g.Head, msg)
		var b *blocked
		switch {
		case errors.Is(err, errTargetMoved):
			continue
		case errors.As(err, &b) && b.reason == WaitMergeConflict && b.conflict != nil:
			c := *b.conflict
			c.Target = it.Config.TargetBranch
			c.Source = g.Branch
			c.SourceAt = g.Head
			c.Worktree = path.Join(h.Root(), worktreeRel(it.ID, t.ID))
			c.Goal = fmt.Sprintf("land task %s onto %s", t.ID, it.Config.TargetBranch)
			return e.returnConflict(ctx, it, t, out.Rev, c)
		case errors.As(err, &b) && b.reason == WaitCheckFailed && b.checkFailure != nil:
			cf := *b.checkFailure
			cf.Target = it.Config.TargetBranch
			cf.Source = g.Branch
			cf.SourceAt = g.Head
			cf.Worktree = path.Join(h.Root(), worktreeRel(it.ID, t.ID))
			cf.Goal = fmt.Sprintf("land task %s onto %s", t.ID, it.Config.TargetBranch)
			return e.returnCheckFailed(ctx, it, t, out.Rev, cf)
		case errors.As(err, &b) && b.reason == WaitMergeBlocked && b.next != "":
			return e.keepOnFallback(ctx, h, it, t, out.Rev, g, b.next, b)
		case errors.As(err, &b):
			return e.wait(ctx, it.ID, t.ID, b.reason, b.said)
		case err != nil:
			return err
		}
		return e.delivered(ctx, it, t, out.Rev, d)
	}
	return errTargetMoved
}

// fallbackPending tells whether the fallback branch holds work the target does not have yet, and why it is there.
func (e *Engine) fallbackPending(ctx context.Context, h *gitops.Handle, it store.Iteration) (bool, *blocked, error) {
	tip, err := h.RefOID(ctx, "refs/heads/"+FallbackBranch(it.ID))
	if err != nil || tip == "" {
		return false, nil, err
	}
	target, err := h.ResolveBranch(ctx, it.Config.TargetBranch)
	if err != nil {
		return false, nil, err
	}
	in, err := h.IsAncestor(ctx, tip, target)
	if err != nil || in {
		return false, nil, err
	}
	why := &blocked{reason: WaitMergeBlocked, said: say("fallback_ahead", "branch", FallbackBranch(it.ID))}
	if outs, err := e.st.Outputs(ctx, it.ID); err == nil {
		for _, o := range outs {
			if o.Delivery.Pending() {
				why.reason, why.said = o.Delivery.Fallback.Reason, o.Delivery.Fallback.Detail
			}
		}
	}
	return true, why, nil
}

// keepOnFallback puts next onto the fallback branch in the plugin's own checkout of it: a fast-forward while the
// branch has nothing the target lacks, else a merge after what is there.
func (e *Engine) keepOnFallback(ctx context.Context, h *gitops.Handle, it store.Iteration, t store.Task, rev int, g *store.GitFacts, next string, why *blocked) error {
	branch, rel := FallbackBranch(it.ID), fallbackWorktree(it.ID)
	tip, err := h.RefOID(ctx, "refs/heads/"+branch)
	if err != nil {
		return err
	}
	from, err := h.ResolveBranch(ctx, it.Config.TargetBranch)
	if err != nil {
		return err
	}
	var checkSum *store.CheckSummary
	handleBlocked := func(targetAt string, err error) (bool, error) {
		var b *blocked
		if !errors.As(err, &b) {
			return false, err
		}
		switch {
		case b.reason == WaitMergeConflict && b.conflict != nil:
			cf := *b.conflict
			cf.Target = branch
			cf.TargetAt = targetAt
			cf.Source = g.Branch
			cf.SourceAt = g.Head
			cf.Worktree = path.Join(h.Root(), worktreeRel(it.ID, t.ID))
			cf.Goal = fmt.Sprintf("merge task %s onto fallback branch %s (target %s cannot move right now)", t.ID, branch, it.Config.TargetBranch)
			cf.Fallback = true
			return true, e.returnConflict(ctx, it, t, rev, cf)
		case b.reason == WaitCheckFailed && b.checkFailure != nil:
			cf := *b.checkFailure
			cf.Target = branch
			cf.TargetAt = targetAt
			cf.Source = g.Branch
			cf.SourceAt = g.Head
			cf.Worktree = path.Join(h.Root(), worktreeRel(it.ID, t.ID))
			cf.Goal = fmt.Sprintf("merge task %s onto fallback branch %s (target %s cannot move right now)", t.ID, branch, it.Config.TargetBranch)
			cf.Fallback = true
			return true, e.returnCheckFailed(ctx, it, t, rev, cf)
		default:
			return true, e.wait(ctx, it.ID, t.ID, b.reason, b.said)
		}
	}
	if tip == "" {
		candidate, sum, err := e.prepareCandidate(ctx, h, it, t.ID, next, next, "", true)
		if err != nil {
			if handled, herr := handleBlocked(from, err); handled {
				return herr
			}
			return err
		}
		checkSum = sum
		if err := e.fallbackCheckout(ctx, h, it, branch, rel, candidate); err != nil {
			return err
		}
		tip = candidate
	} else {
		if in, err := h.IsAncestor(ctx, next, tip); err != nil {
			return err
		} else if !in {
			msg := fmt.Sprintf("Keep iteration %s task %s: %s", it.ID, t.ID, clip(t.Spec.Title, 100))
			candidate, sum, err := e.prepareCandidate(ctx, h, it, t.ID, tip, next, msg, true)
			if err != nil {
				if handled, herr := handleBlocked(tip, err); handled {
					return herr
				}
				return err
			}
			checkSum = sum
			if err := e.fallbackCheckout(ctx, h, it, branch, rel, tip); err != nil {
				return err
			}
			tip, err = h.MergeInto(ctx, rel, candidate, msg, true)
			if err != nil {
				return err
			}
		} else if err := e.fallbackCheckout(ctx, h, it, branch, rel, tip); err != nil {
			return err
		}
	}
	d := store.Delivery{Kind: "git", Target: it.Config.TargetBranch, From: from, Method: "fallback",
		Fallback: &store.Fallback{Branch: branch, Tip: tip, Reason: why.reason, Detail: why.said}, Check: checkSum}
	return e.delivered(ctx, it, t, rev, d)
}

// fallbackCheckout makes sure the plugin's checkout of the fallback branch is there. The gateway lets a branch of
// the iteration be checked out only as it is made, so a branch whose checkout was taken away is made again at the
// commit it was at.
func (e *Engine) fallbackCheckout(ctx context.Context, h *gitops.Handle, it store.Iteration, branch, rel, start string) error {
	wts, err := h.Worktrees(ctx)
	if err != nil {
		return err
	}
	for _, wt := range wts {
		if wt.Path == path.Join(h.Root(), rel) {
			if wt.Branch != branch {
				return &gitops.Failed{Args: []string{"worktree", "list"}, Stderr: fmt.Sprintf("%s is on %q, not %s; it is left as it is", rel, wt.Branch, branch)}
			}
			return nil
		}
	}
	at, err := h.RefOID(ctx, "refs/heads/"+branch)
	if err != nil {
		return err
	}
	if at != "" {
		for _, wt := range wts {
			if wt.Branch == branch {
				return &gitops.Failed{Args: []string{"worktree", "list"}, Stderr: fmt.Sprintf("%s is checked out at %s; it is left as it is", branch, wt.Path)}
			}
		}
		if err := h.DeleteBranch(ctx, branch); err != nil {
			return err
		}
		start = at
	}
	return h.AddWorktree(ctx, rel, branch, start)
}

// land moves the target to have head, or reports why it cannot.
func (e *Engine) land(ctx context.Context, h *gitops.Handle, it store.Iteration, taskID, head, msg string) (store.Delivery, error) {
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
	next, checkSum, err := e.prepareCandidate(ctx, h, it, taskID, from, head, msg, true)
	if err != nil {
		return d, err
	}
	d.Check = checkSum
	if d.Method, err = e.moveTarget(ctx, h, target, from, next); err != nil {
		var b *blocked
		if errors.As(err, &b) {
			b.next = next
		}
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

// moveTarget moves the target branch from old to next: by a fast-forward where it is checked out, else by a
// compare-and-swap of the ref. A target a rebase is rewriting is left alone.
func (e *Engine) moveTarget(ctx context.Context, h *gitops.Handle, target, old, next string) (string, error) {
	wts, err := h.Worktrees(ctx)
	if err != nil {
		return "", err
	}
	method, cwd := "update-ref", ""
	for _, wt := range wts {
		rel, inside := relTo(h.Root(), wt.Path)
		if wt.Detached && inside {
			if b, err := h.Rebasing(ctx, rel); err != nil {
				return method, err
			} else if b == target {
				return method, &blocked{reason: WaitMergeBlocked, said: say("rebase_under_way", "branch", target, "path", wt.Path)}
			}
		}
		if wt.Branch != target {
			continue
		}
		method = "checkout-ff"
		if !inside {
			return method, &blocked{reason: WaitMergeBlocked, said: say("checked_out_outside", "branch", target, "path", wt.Path, "root", h.Root())}
		}
		cwd = rel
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
		return method, &blocked{reason: WaitMergeBlocked, said: say("git_refused", "error", clip(errText(err), 2000))}
	}
	return method, err
}

func relTo(root, p string) (string, bool) {
	switch {
	case p == root:
		return ".", true
	case strings.HasPrefix(p, root+"/"):
		return strings.TrimPrefix(p, root+"/"), true
	}
	return "", false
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

// returnConflict sends a task back to work to resolve a git merge conflict without spending a quality rework.
// If the previous work run was already sent to resolve a conflict on the same commit and produced no new commit,
// it stops in "Needs you" instead of looping.
func (e *Engine) returnConflict(ctx context.Context, it store.Iteration, t store.Task, rev int, c store.Conflict) error {
	moved, waited := false, false
	err := e.st.Tx(ctx, func(tx *store.Tx) error {
		cur, err := tx.Task(ctx, it.ID, t.ID)
		if err != nil {
			return err
		}
		if cur.Phase != store.PhaseDeliver || cur.OutputRev != rev {
			return nil
		}
		var lastWork *store.Run
		if runs, err := tx.TaskRuns(ctx, it.ID, t.ID); err == nil {
			for i := len(runs) - 1; i >= 0; i-- {
				if runs[i].Role != store.RoleWork {
					continue
				}
				if lastWork == nil {
					r := runs[i]
					lastWork = &r
				}
				if runs[i].Input.Cwd != "" {
					c.Worktree = runs[i].Input.Cwd
					break
				}
			}
		}
		d := store.Delivery{Kind: "conflict", Target: c.Target, From: c.TargetAt, Conflict: &c, At: tx.Now()}
		if err := tx.UpdateOutput(ctx, it.ID, t.ID, rev, store.OutputUpdate{Delivery: &d}); err != nil {
			return err
		}
		if lastWork != nil && lastWork.State == store.RunCollected &&
			lastWork.Input.Conflict != nil && lastWork.Input.Conflict.SourceAt == c.SourceAt {
			detail := conflictUnchangedMsg(c)
			if err := tx.UpdateTask(ctx, it.ID, t.ID, store.TaskUpdate{Wait: str(WaitMergeConflict), Detail: detail}); err != nil {
				return err
			}
			waited = true
			_, err = tx.Record(ctx, store.HistoryEntry{IID: it.ID, Task: t.ID, EventKey: fmt.Sprintf("wait:%s:%s:%s:%d", it.ID, t.ID, WaitMergeConflict, tx.Now()),
				Actor: "plugin", Kind: "waiting", Detail: mustJSON(map[string]any{"reason": WaitMergeConflict, "detail": detail})})
			return err
		}
		if err := tx.UpdateTask(ctx, it.ID, t.ID, store.TaskUpdate{Phase: store.PhaseWork}); err != nil {
			return err
		}
		moved = true
		_, err = tx.Record(ctx, store.HistoryEntry{IID: it.ID, Task: t.ID, EventKey: fmt.Sprintf("conflict:%s:%s:%d", it.ID, t.ID, rev),
			Actor: "plugin", Kind: "merge_conflict", Detail: mustJSON(map[string]any{"rev": rev, "conflict": c})})
		return err
	})
	if err == nil && (moved || waited) {
		e.changed(it.ID)
		if moved {
			e.Wake(it.ID)
		}
	}
	return err
}

func (e *Engine) wait(ctx context.Context, iid, task, reason string, detail *store.Msg) error {
	return e.st.Tx(ctx, func(tx *store.Tx) error {
		if err := tx.UpdateTask(ctx, iid, task, store.TaskUpdate{Wait: &reason, Detail: detail}); err != nil {
			return err
		}
		_, err := tx.Record(ctx, store.HistoryEntry{IID: iid, Task: task, EventKey: fmt.Sprintf("wait:%s:%s:%s:%d", iid, task, reason, tx.Now()),
			Actor: "plugin", Kind: "waiting", Detail: mustJSON(map[string]any{"reason": reason, "detail": detail})})
		return err
	})
}

// finishIfDone ends a list iteration once every task is done, skipped or cancelled, nothing is under way and
// nothing waits on the fallback branch; until then the reason says what it still waits for.
func (e *Engine) finishIfDone(ctx context.Context, it store.Iteration) error {
	if it.State == store.StateDraining && it.StateReason.Set() && isHardLimitReasonCode(it.StateReason.Code) {
		return e.finishDrainingLimit(ctx, it)
	}
	if it.Config.Stop != "list" {
		return nil
	}
	tasks, err := e.st.Tasks(ctx, it.ID)
	if err != nil || (len(tasks) == 0 && it.Config.Manager == nil) || !finished(tasks) {
		return err
	}
	runs, err := e.st.ActiveRuns(ctx, it.ID)
	if err != nil || len(runs) > 0 {
		return err
	}
	if n, why, err := e.pendingLanding(ctx, it); err != nil || n > 0 {
		if err == nil && !sameMsg(why, it.StateReason) {
			err = e.st.Tx(ctx, func(tx *store.Tx) error { return tx.UpdateIteration(ctx, it.ID, store.IterationUpdate{Reason: why}) })
			e.changed(it.ID)
		}
		return err
	}
	e.tidyAll(ctx, it, tasks)
	var hm healthMap
	if it.Config.Manager != nil && it.State == store.StateRunning {
		hm = e.health(ctx, it)
	}
	ended := false
	stateUpdated := false
	var waitWakeAt int64
	var woke *store.Run
	err = e.st.Tx(ctx, func(tx *store.Tx) error {
		cur, err := tx.Iteration(ctx, it.ID)
		if err != nil || (cur.State != store.StateRunning && cur.State != store.StateDraining) {
			return err
		}
		if active, err := tx.ActiveRuns(ctx, it.ID); err != nil || len(active) > 0 {
			return err
		}
		now, err := tx.Tasks(ctx, it.ID)
		if err != nil || !finished(now) {
			return err
		}
		done, run, wakeAt, updated, err := listDone(ctx, tx, cur, now, hm)
		if err != nil || !done {
			woke = run
			waitWakeAt = wakeAt
			stateUpdated = updated
			return err
		}
		u := store.IterationUpdate{State: store.StateCompleted, WakeAt: int64p(0)}
		if cur.StateReason.Set() && cur.StateReason.Code == "landing_pending" {
			u.Reason = unsaid()
		}
		if err := tx.UpdateIteration(ctx, it.ID, u); err != nil {
			return err
		}
		if err := enqueueCompletionNotify(ctx, tx, cur, "completed", countDone(now), len(now)); err != nil {
			return err
		}
		ended = true
		_, err = tx.Record(ctx, store.HistoryEntry{IID: it.ID, EventKey: fmt.Sprintf("completed:%s:%d", it.ID, tx.Now()), Actor: "plugin", Kind: "completed",
			Detail: mustJSON(map[string]int{"tasks": len(tasks)})})
		return err
	})
	if waitWakeAt > 0 {
		e.armWake(it.ID, waitWakeAt)
	}
	if ended || stateUpdated {
		e.changed(it.ID)
	}
	if ended {
		e.Wake(it.ID)
	}
	if woke != nil {
		e.changed(it.ID)
		e.spawnRun(it, *woke)
	}
	return err
}

// finishDrainingLimit winds down a draining iteration after a hard limit (deadline or max_tasks)
// once all in-flight runs, pending reviews/deliveries, and fallback landings have settled.
func (e *Engine) finishDrainingLimit(ctx context.Context, it store.Iteration) error {
	runs, err := e.st.ActiveRuns(ctx, it.ID)
	if err != nil || len(runs) > 0 {
		return err
	}
	tasks, err := e.st.Tasks(ctx, it.ID)
	if err != nil {
		return err
	}
	for _, t := range tasks {
		if t.Phase == store.PhaseReview || t.Phase == store.PhaseAccept || t.Phase == store.PhaseDeliver {
			return nil
		}
	}
	if n, _, err := e.pendingLanding(ctx, it); err != nil || n > 0 {
		return err
	}
	e.tidyAll(ctx, it, tasks)
	ended := false
	err = e.st.Tx(ctx, func(tx *store.Tx) error {
		cur, err := tx.Iteration(ctx, it.ID)
		if err != nil || cur.State != store.StateDraining || !cur.StateReason.Set() || !isHardLimitReasonCode(cur.StateReason.Code) {
			return err
		}
		if active, err := tx.ActiveRuns(ctx, it.ID); err != nil || len(active) > 0 {
			return err
		}
		if err := tx.UpdateIteration(ctx, it.ID, store.IterationUpdate{
			State:  store.StateCompleted,
			WakeAt: int64p(0),
		}); err != nil {
			return err
		}
		if err := enqueueCompletionNotify(ctx, tx, cur, cur.StateReason.Code, countDone(tasks), len(tasks)); err != nil {
			return err
		}
		ended = true
		_, err = tx.Record(ctx, store.HistoryEntry{
			IID:      it.ID,
			EventKey: fmt.Sprintf("limit-reached:%s:%d", it.ID, tx.Now()),
			Actor:    "plugin",
			Kind:     "limit_reached",
			Detail:   mustJSON(map[string]any{"reason": cur.StateReason.Code, "done": countDone(tasks), "tasks": len(tasks)}),
		})
		return err
	})
	if ended {
		e.changed(it.ID)
		e.Wake(it.ID)
	}
	return err
}
