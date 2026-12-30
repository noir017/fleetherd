package engine

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/gitops"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// landMemo is the last try at bringing the fallback branch back: while neither branch moved, the merge commit made
// then is used again, and a conflict is not tried again.
type landMemo struct {
	target, tip, next string
	conflict          bool
	at                time.Time
}

// pendingLanding counts the outputs kept on the fallback branch and not on the target yet, and says why.
func (e *Engine) pendingLanding(ctx context.Context, it store.Iteration) (int, string, error) {
	outs, err := e.st.Outputs(ctx, it.ID)
	if err != nil {
		return 0, "", err
	}
	n, why := 0, ""
	for _, o := range outs {
		if o.Delivery.Pending() {
			n++
			why = o.Delivery.Fallback.Detail
		}
	}
	if n == 0 {
		return 0, "", nil
	}
	return n, fmt.Sprintf("%d taken in and kept on %s, not yet in %s: %s", n, FallbackBranch(it.ID), it.Config.TargetBranch, why), nil
}

// stepLanding tries to bring the fallback branch back into the target now and then while something waits there.
func (e *Engine) stepLanding(ctx context.Context, it store.Iteration) error {
	n, _, err := e.pendingLanding(ctx, it)
	if err != nil || n == 0 {
		return err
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
	lock := e.repoLock(it.Config.Host, it.Config.Root)
	lock.Lock()
	defer lock.Unlock()
	h, err := gitops.Repo{WS: e.gw, Host: it.Config.Host, Root: it.Config.Root, GrantID: it.GrantID}.Open(ctx)
	if err != nil {
		return err
	}
	defer h.Close()
	branch := FallbackBranch(it.ID)
	memo := landMemo{at: e.now()}
	defer func() {
		e.mu.Lock()
		e.landing[it.ID] = memo
		e.mu.Unlock()
	}()
	tip, err := h.RefOID(ctx, "refs/heads/"+branch)
	if err != nil {
		return err
	}
	if tip == "" {
		return e.notLanded(ctx, it, WaitMergeBlocked, branch+" is gone; what was kept there is still on each task's own branch")
	}
	e.mu.Lock()
	last := e.landing[it.ID]
	e.mu.Unlock()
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
		if last.target == target && last.tip == tip && last.conflict {
			memo.conflict = true
			return nil
		}
		next := ""
		if last.target == target && last.tip == tip {
			next = last.next
		}
		to, err := e.landTip(ctx, h, it, target, tip, next, &memo)
		var b *blocked
		switch {
		case errors.Is(err, errTargetMoved):
			last = landMemo{}
			continue
		case errors.As(err, &b):
			memo.conflict = b.reason == WaitMergeConflict
			return e.notLanded(ctx, it, b.reason, conflictDetail(b))
		case err != nil:
			return err
		}
		return e.markLanded(ctx, h, it, to)
	}
	return errTargetMoved
}

// landTip moves the target to have the fallback tip, through the merge commit next when one was made already.
func (e *Engine) landTip(ctx context.Context, h *gitops.Handle, it store.Iteration, target, tip, next string, memo *landMemo) (string, error) {
	if next == "" {
		ff, err := h.IsAncestor(ctx, target, tip)
		if err != nil {
			return "", err
		}
		next = tip
		if !ff {
			msg := fmt.Sprintf("Merge %s into %s", FallbackBranch(it.ID), it.Config.TargetBranch)
			if next, err = e.mergeCommit(ctx, h, it, target, tip, msg); err != nil {
				return "", err
			}
		}
	}
	memo.next = next
	if _, err := e.moveTarget(ctx, h, it.Config.TargetBranch, target, next); err != nil {
		return "", err
	}
	return h.ResolveBranch(ctx, it.Config.TargetBranch)
}

// notLanded writes down, once per change, why what waits on the fallback branch is not in the target yet.
func (e *Engine) notLanded(ctx context.Context, it store.Iteration, reason, detail string) error {
	changed := false
	err := e.st.Tx(ctx, func(tx *store.Tx) error {
		outs, err := tx.Outputs(ctx, it.ID)
		if err != nil {
			return err
		}
		for _, o := range outs {
			d := o.Delivery
			if !d.Pending() || (d.Fallback.Reason == reason && d.Fallback.Detail == detail) {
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
			Detail: mustJSON(map[string]string{"reason": reason, "detail": detail})})
		return err
	})
	if changed {
		e.changed(it.ID)
	}
	return err
}

// markLanded records, for every output kept on the fallback branch, that the target has it now.
func (e *Engine) markLanded(ctx context.Context, h *gitops.Handle, it store.Iteration, to string) error {
	outs, err := e.st.Outputs(ctx, it.ID)
	if err != nil {
		return err
	}
	var landed []store.Output
	for _, o := range outs {
		if !o.Delivery.Pending() || o.Manifest.Git == nil {
			continue
		}
		if in, err := h.IsAncestor(ctx, o.Manifest.Git.Head, to); err != nil {
			return err
		} else if in {
			landed = append(landed, o)
		}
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
