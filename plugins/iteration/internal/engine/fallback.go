package engine

import (
	"context"
	"errors"
	"fmt"
	"path"
	"strings"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/gitops"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// landMemo is the last try at bringing the fallback branch back: while neither branch moved, the merge commit made
// then is used again, and a conflict is not tried again.
type landMemo struct {
	target, tip, next, cmdsHash string
	conflict                    bool
	at                          time.Time
	// asked is set while someone's retry waits to be carried out; only that sends the same conflict out again.
	asked bool
}

// pendingLanding counts the outputs kept on the fallback branch and not on the target yet, and says why.
func (e *Engine) pendingLanding(ctx context.Context, it store.Iteration) (int, *store.Msg, error) {
	outs, err := e.st.Outputs(ctx, it.ID)
	if err != nil {
		return 0, nil, err
	}
	n := 0
	for _, o := range outs {
		if o.Delivery.Pending() {
			n++
		}
	}
	if n == 0 {
		return 0, nil, nil
	}
	return n, say("landing_pending", "count", n, "branch", FallbackBranch(it.ID), "target", it.Config.TargetBranch), nil
}

// stepLanding tries to bring the fallback branch back into the target now and then while something waits there.
func (e *Engine) stepLanding(ctx context.Context, it store.Iteration) error {
	n, _, err := e.pendingLanding(ctx, it)
	if err != nil || n == 0 {
		return err
	}
	if e.landingBusy(ctx, it.ID) {
		return nil
	}
	e.mu.Lock()
	m, ok := e.landing[it.ID]
	due := !ok || e.now().Sub(m.at) >= e.every
	e.mu.Unlock()
	if !due {
		e.later(it.ID, e.every-e.now().Sub(m.at))
		return nil
	}
	e.spawn(it.ID, "landback:"+it.ID, func(ctx context.Context) error { return e.landBack(ctx, it) })
	return nil
}

// RetryLanding has the fallback branch tried again at once, conflict or not.
func (e *Engine) retryLanding(iid string) {
	e.mu.Lock()
	delete(e.landing, iid)
	e.mu.Unlock()
}

func (e *Engine) landBack(ctx context.Context, it store.Iteration) error {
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
	branch := FallbackBranch(it.ID)
	curHash := commandsHash(it.Config.Commands.Check)
	e.mu.Lock()
	last := e.landing[it.ID]
	delete(e.landing, it.ID)
	e.mu.Unlock()
	asked := last.asked
	memo := landMemo{at: e.now(), cmdsHash: curHash}
	defer func() {
		e.mu.Lock()
		if !e.landing[it.ID].asked {
			e.landing[it.ID] = memo
		}
		e.mu.Unlock()
	}()
	tip, err := h.RefOID(ctx, "refs/heads/"+branch)
	if err != nil {
		return err
	}
	if tip == "" {
		return e.notLanded(ctx, it, WaitMergeBlocked, say("fallback_gone", "branch", branch))
	}
	for range 3 {
		target, err := h.ResolveBranch(ctx, it.Config.TargetBranch)
		if err != nil {
			return err
		}
		memo.target, memo.tip = target, tip
		if in, err := h.IsAncestor(ctx, tip, target); err != nil {
			return err
		} else if in {
			return e.markLanded(ctx, h, it, target)
		}
		if last.target == target && last.tip == tip && last.cmdsHash == curHash && last.conflict {
			memo.conflict = true
			return nil
		}
		next := ""
		if last.target == target && last.tip == tip && last.cmdsHash == curHash {
			next = last.next
		}
		to, err := e.landTip(ctx, h, it, target, tip, next, &memo)
		var b *blocked
		switch {
		case errors.Is(err, errTargetMoved):
			last = landMemo{}
			continue
		case errors.As(err, &b) && b.reason == WaitMergeConflict && b.conflict != nil:
			rel := fallbackWorktree(it.ID)
			if cerr := e.fallbackCheckout(ctx, h, it, branch, rel, tip); cerr != nil {
				// A session may have left its rebase half done there; that is still the conflict to resolve.
				if on, rerr := h.Rebasing(ctx, rel); rerr != nil || on != branch {
					return cerr
				}
			}
			c := *b.conflict
			c.Target = it.Config.TargetBranch
			c.TargetAt = target
			c.Source = branch
			c.SourceAt = tip
			c.Worktree = path.Join(h.Root(), rel)
			c.Goal = fmt.Sprintf("land fallback branch %s onto %s", branch, it.Config.TargetBranch)
			c.Fallback = true
			memo.conflict = true
			_, derr := e.dispatchLandingFix(ctx, it, &c, nil, asked)
			return derr
		case errors.As(err, &b) && b.reason == WaitCheckFailed && b.checkFailure != nil:
			rel := fallbackWorktree(it.ID)
			if cerr := e.fallbackCheckout(ctx, h, it, branch, rel, tip); cerr != nil {
				return cerr
			}
			cf := *b.checkFailure
			cf.Target = it.Config.TargetBranch
			cf.TargetAt = target
			cf.Source = branch
			cf.SourceAt = tip
			cf.Worktree = path.Join(h.Root(), rel)
			cf.Goal = fmt.Sprintf("land fallback branch %s onto %s", branch, it.Config.TargetBranch)
			cf.Fallback = true
			memo.conflict = true
			_, derr := e.dispatchLandingFix(ctx, it, nil, &cf, asked)
			return derr
		case errors.As(err, &b):
			memo.conflict = b.reason == WaitMergeConflict || b.reason == WaitCheckFailed || b.reason == WaitCheckEnv || b.reason == WaitCheckDenied
			return e.notLanded(ctx, it, b.reason, b.said)
		case err != nil:
			return err
		}
		return e.markLanded(ctx, h, it, to)
	}
	return errTargetMoved
}

// landTip moves the target to have the fallback tip, through the merge commit next when one was made already.
func (e *Engine) landTip(ctx context.Context, h *gitops.Handle, it store.Iteration, target, tip, next string, memo *landMemo) (string, error) {
	if next != "" {
		if ok, err := e.checksAlreadyPassed(ctx, it, target, tip); err != nil {
			return "", err
		} else if !ok {
			next = ""
		}
	}
	if next == "" {
		msg := fmt.Sprintf("Merge %s into %s", FallbackBranch(it.ID), it.Config.TargetBranch)
		var err error
		if next, _, err = e.prepareCandidate(ctx, h, it, "", target, tip, msg, true); err != nil {
			return "", err
		}
	}
	memo.next = next
	if _, err := e.moveTarget(ctx, h, it.Config.TargetBranch, target, next); err != nil {
		return "", err
	}
	return h.ResolveBranch(ctx, it.Config.TargetBranch)
}

// notLanded writes down, once per change, why what waits on the fallback branch is not in the target yet.
func (e *Engine) notLanded(ctx context.Context, it store.Iteration, reason string, detail *store.Msg) error {
	changed := false
	err := e.st.Tx(ctx, func(tx *store.Tx) error {
		outs, err := tx.Outputs(ctx, it.ID)
		if err != nil {
			return err
		}
		for _, o := range outs {
			d := o.Delivery
			if !d.Pending() || (d.Fallback.Reason == reason && sameMsg(d.Fallback.Detail, detail)) {
				continue
			}
			d.Fallback.Reason, d.Fallback.Detail = reason, detail
			if err := tx.UpdateOutput(ctx, it.ID, o.Task, o.Rev, store.OutputUpdate{Delivery: d}); err != nil {
				return err
			}
			changed = true
		}
		if !changed {
			return nil
		}
		_, err = tx.Record(ctx, store.HistoryEntry{IID: it.ID, EventKey: fmt.Sprintf("landing:%s:%d", it.ID, tx.Now()), Actor: "plugin", Kind: "landing_waits",
			Detail: mustJSON(map[string]any{"reason": reason, "detail": detail})})
		return err
	})
	if changed {
		e.changed(it.ID)
		e.Wake(it.ID)
	}
	return err
}

// markLanded records, for every output kept on the fallback branch, that the target has it now. One that cannot be
// found there, as it is or rebased, waits for someone.
func (e *Engine) markLanded(ctx context.Context, h *gitops.Handle, it store.Iteration, to string) (err error) {
	outs, err := e.st.Outputs(ctx, it.ID)
	if err != nil {
		return err
	}
	var landed []store.Output
	var missing []string
	for _, o := range outs {
		if !o.Delivery.Pending() || o.Manifest.Git == nil {
			continue
		}
		g := o.Manifest.Git
		in, err := h.IsAncestor(ctx, g.Head, to)
		if err == nil && !in {
			in, err = h.Rebased(ctx, g.Base, g.Head, to)
		}
		if err != nil {
			return err
		}
		if in {
			landed = append(landed, o)
		} else {
			missing = append(missing, fmt.Sprintf("%s at %s", o.Task, short(g.Head)))
		}
	}
	if len(missing) > 0 {
		defer func() {
			if err == nil {
				err = e.notLanded(ctx, it, WaitMergeBlocked, say("inputs_missing", "target", it.Config.TargetBranch,
					"fallback", FallbackBranch(it.ID), "missing", strings.Join(missing, ", ")))
			}
		}()
	}
	if len(landed) == 0 {
		return nil
	}
	err = e.st.Tx(ctx, func(tx *store.Tx) error {
		for _, o := range landed {
			d := *o.Delivery
			f := *d.Fallback
			f.LandedTo, f.LandedAt = to, tx.Now()
			d.Fallback, d.To = &f, to
			if err := tx.UpdateOutput(ctx, it.ID, o.Task, o.Rev, store.OutputUpdate{Delivery: &d}); err != nil {
				return err
			}
			if _, err := tx.Record(ctx, store.HistoryEntry{IID: it.ID, Task: o.Task, EventKey: fmt.Sprintf("landed:%s:%s:%d", it.ID, o.Task, o.Rev),
				Actor: "plugin", Kind: "landed", Detail: mustJSON(map[string]any{"rev": o.Rev, "to": to, "from": f.Branch})}); err != nil {
				return err
			}
		}
		return nil
	})
	if err == nil {
		e.changed(it.ID)
		e.Wake(it.ID)
	}
	return err
}

func (e *Engine) landingBusy(ctx context.Context, iid string) bool {
	runs, err := e.st.ActiveRuns(ctx, iid)
	if err != nil {
		return false
	}
	for _, r := range runs {
		if r.Role == store.RoleLanding {
			return true
		}
	}
	return false
}

func landingTopicKey(it store.Iteration, agent string) string {
	key := fmt.Sprintf("iter:%s:landing", it.ID)
	if len(it.Config.Workers) > 0 && agent != it.Config.Workers[0].Agent {
		key += ":" + agent
	}
	return key
}

// dispatchLandingFix hands a fallback-branch-to-target merge conflict or pre-merge check failure to an executor
// agent working in the fallback worktree. Idempotent per failure scene: plugin restarts and duplicate notifications
// do not dispatch a second run for the same scene. A session that ended without resolving it leaves it to someone,
// whose retry (asked) sends it out once more.
func (e *Engine) dispatchLandingFix(ctx context.Context, it store.Iteration, c *store.Conflict, cf *store.CheckFailure, asked bool) (bool, error) {
	reason, detail, worktree, sourceAt := WaitMergeConflict, (*store.Msg)(nil), "", ""
	histKind := "landing_conflict"
	if c != nil {
		detail, worktree, sourceAt = conflictMsg(*c), c.Worktree, c.SourceAt
	} else if cf != nil {
		reason, detail, worktree, sourceAt = WaitCheckFailed, checkFailedMsg(*cf), cf.Worktree, cf.SourceAt
		histKind = "landing_check_failed"
	}
	if len(it.Config.Workers) == 0 {
		return false, e.notLanded(ctx, it, reason, detail)
	}
	hm := e.health(ctx, it)
	var started *store.Run
	var noAgentReason string
	var noAgent *store.Msg
	var waitWakeAt int64
	unresolved := false
	sameScene := func(in store.RunInput) bool {
		if c != nil {
			return in.Conflict != nil && in.Conflict.TargetAt == c.TargetAt && in.Conflict.SourceAt == c.SourceAt
		}
		if cf != nil {
			return in.CheckFailure != nil && in.CheckFailure.TargetAt == cf.TargetAt && in.CheckFailure.SourceAt == cf.SourceAt && in.CheckFailure.Command == cf.Command
		}
		return false
	}
	err := e.st.Tx(ctx, func(tx *store.Tx) error {
		cur, err := tx.Iteration(ctx, it.ID)
		if err != nil || (cur.State != store.StateRunning && cur.State != store.StateDraining) {
			return err
		}
		runs, err := tx.RoleRuns(ctx, it.ID, store.RoleLanding)
		if err != nil {
			return err
		}
		var last *store.Run
		n := 0
		for i := range runs {
			r := runs[i]
			if r.Role != store.RoleLanding {
				continue
			}
			if r.EndedAt == 0 {
				return nil
			}
			n++
			last = &runs[i]
		}
		if last != nil && sameScene(last.Input) {
			if last.State == store.RunCollected && !asked {
				unresolved = true
				return nil
			}
			failedSame := 0
			for i := len(runs) - 1; i >= 0; i-- {
				r := runs[i]
				if r.Role != store.RoleLanding {
					continue
				}
				if r.State != store.RunFailed || !sameScene(r.Input) {
					break
				}
				if r.Result.Unavailable {
					continue
				}
				failedSame++
			}
			if failedSame >= len(it.Config.Workers) {
				return nil
			}
		}
		cands := candidates(it.Config, store.RoleWork)
		cand, ok := pick(cands, last, hm)
		if !ok {
			noAgentReason, noAgent, waitWakeAt = hm.waitFor(cands, false)
			return nil
		}
		branch, rel := FallbackBranch(it.ID), fallbackWorktree(it.ID)
		run := store.Run{
			ID: fmt.Sprintf("%s.landing.%d", it.ID, n+1), IID: it.ID, Role: store.RoleLanding, Agent: cand.Agent,
			TopicKey: landingTopicKey(it, cand.Agent), State: store.RunOpening, StartedAt: tx.Now(),
			Input: store.RunInput{
				Purpose: store.RoleWork, Candidate: cand, Host: it.Config.Host, GrantID: it.GrantID,
				Worktree: rel, Cwd: worktree, Branch: branch, BaseOID: sourceAt,
				Conflict: c, CheckFailure: cf,
			},
		}
		if last != nil && last.State == store.RunFailed {
			run.Input.Failed = &store.Failed{Agent: last.Agent, Error: clip(firstNonEmpty(last.Result.Error, "no reason given"), 500), Unavailable: last.Result.Unavailable}
		}
		if err := tx.InsertRun(ctx, run); err != nil {
			return err
		}
		outs, err := tx.Outputs(ctx, it.ID)
		if err != nil {
			return err
		}
		for _, o := range outs {
			d := o.Delivery
			if !d.Pending() {
				continue
			}
			d.Fallback.Reason, d.Fallback.Detail = reason, detail
			if err := tx.UpdateOutput(ctx, it.ID, o.Task, o.Rev, store.OutputUpdate{Delivery: d}); err != nil {
				return err
			}
		}
		histDetail := map[string]any{"run": run.ID, "agent": run.Agent}
		if c != nil {
			histDetail["conflict"] = *c
		}
		if cf != nil {
			histDetail["checkFailure"] = *cf
		}
		if _, err := tx.Record(ctx, store.HistoryEntry{
			IID: it.ID, EventKey: "run:" + run.ID, Actor: "plugin", Kind: histKind,
			Detail: mustJSON(histDetail),
		}); err != nil {
			return err
		}
		started = &run
		return nil
	})
	if err != nil {
		return false, err
	}
	if unresolved {
		if c != nil {
			detail = conflictUnchangedMsg(*c)
		} else if cf != nil {
			detail = checkFailedUnchangedMsg(*cf)
		}
		return false, e.notLanded(ctx, it, WaitMergeBlocked, detail)
	}
	if noAgent != nil {
		if waitWakeAt > 0 {
			e.armWake(it.ID, waitWakeAt)
			_ = e.st.Tx(ctx, func(tx *store.Tx) error {
				return tx.UpdateIteration(ctx, it.ID, store.IterationUpdate{WakeAt: int64p(waitWakeAt)})
			})
		}
		return false, e.notLanded(ctx, it, noAgentReason, noAgent)
	}
	if started != nil {
		e.changed(it.ID)
		e.spawnRun(it, *started)
		return true, nil
	}
	return false, nil
}
