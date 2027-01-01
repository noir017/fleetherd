package engine

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// DecideInput is one decision on one task, bound to the task as the caller saw it (ExpectedRevision, optional) and
// to the version they decided on (OutputRev). The same RequestID from the same caller is done once.
type DecideInput struct {
	Iteration        string   `json:"iteration,omitempty"`
	Task             string   `json:"task,omitempty"`
	Tasks            []string `json:"tasks,omitempty"`
	OutputRev        int      `json:"outputRev,omitempty"`
	ExpectedRevision int      `json:"expectedRevision,omitempty"`
	Anyway           bool     `json:"anyway,omitempty"`
	Reason           string   `json:"reason,omitempty"`
	Verify           string   `json:"verify,omitempty"`
	RequestID        string   `json:"requestId,omitempty"`
}

// Changed is what a decision answers with: the rows it changed and how many decisions the iteration still waits for.
type Changed struct {
	Tasks []TaskRow `json:"tasks,omitempty"`
	Needs int       `json:"needs"`
}

func requestKey(it store.Iteration, a Actor, rid string) string {
	if rid = strings.TrimSpace(rid); rid == "" {
		return ""
	}
	return fmt.Sprintf("req:%s:%s:%s", it.ID, a.label(), rid)
}

// decide runs fn on one task in one transaction, once per request id, after checking the caller may and the task is
// as they saw it.
func (e *Engine) decide(ctx context.Context, a Actor, op Op, in DecideInput, fn func(tx *store.Tx, it store.Iteration, t store.Task) error) (Changed, error) {
	if err := e.bindIteration(ctx, a, &in.Iteration); err != nil {
		return Changed{}, err
	}
	if in.Iteration == "" || in.Task == "" {
		return Changed{}, refuse(RefusedInvalid, say("need_task"), "say which iteration and task")
	}
	it, err := e.iteration(ctx, a, in.Iteration, op)
	if err != nil {
		return Changed{}, err
	}
	key := requestKey(it, a, in.RequestID)
	err = e.st.Tx(ctx, func(tx *store.Tx) error {
		if key != "" {
			if seen, err := tx.Seen(ctx, key); err != nil || seen {
				return err
			}
		}
		t, err := tx.Task(ctx, it.ID, in.Task)
		if errors.Is(err, store.ErrNotFound) {
			return refuse(RefusedNotFound, say("no_task", "iteration", it.ID, "task", in.Task), "iteration %s has no task %q", it.ID, in.Task)
		}
		if err != nil {
			return err
		}
		if in.ExpectedRevision > 0 && in.ExpectedRevision != t.Revision {
			return refuse(RefusedStale, say("stale_task", "task", t.ID), "task %s changed since you looked at it; look again", t.ID)
		}
		if err := fn(tx, it, t); err != nil {
			return err
		}
		if key == "" {
			return nil
		}
		_, err = tx.Record(ctx, store.HistoryEntry{IID: it.ID, Task: t.ID, EventKey: key, Actor: a.label(), Kind: "request", Detail: mustJSON(map[string]string{"op": string(op)})})
		return err
	})
	if err != nil {
		return Changed{}, err
	}
	e.changed(it.ID)
	e.Wake(it.ID)
	return e.changedRows(ctx, it, in.Task)
}

// current is the version a decision is on: the task's current one, named.
func current(ctx context.Context, tx *store.Tx, it store.Iteration, t store.Task, rev int) (store.Output, error) {
	switch {
	case t.OutputRev == 0:
		return store.Output{}, refuse(RefusedInvalid, say("no_output", "task", t.ID), "task %s has no version yet", t.ID)
	case rev == 0:
		return store.Output{}, refuse(RefusedInvalid, say("need_version", "task", t.ID, "current", t.OutputRev), "say which version; the current one of task %s is %d", t.ID, t.OutputRev)
	case rev != t.OutputRev:
		return store.Output{}, refuse(RefusedStale, say("stale_version", "rev", rev, "task", t.ID, "current", t.OutputRev), "version %d of task %s was replaced by version %d; look at that one", rev, t.ID, t.OutputRev)
	}
	return tx.Output(ctx, it.ID, t.ID, rev)
}

func working(ctx context.Context, tx *store.Tx, it store.Iteration, task, role string) (bool, error) {
	runs, err := tx.ActiveRuns(ctx, it.ID)
	if err != nil {
		return false, err
	}
	for _, r := range runs {
		if r.Task == task && (role == "" || r.Role == role) {
			return true, nil
		}
	}
	return false, nil
}

func taken(o store.Output) bool {
	return o.Acceptance != nil && o.Acceptance.Decision == store.Accepted
}

// needsAnyway says a version is to be taken in against its review: it was sent back, or it had to be reviewed and
// has not passed.
func needsAnyway(c store.Config, t store.Task, o store.Output) bool {
	v := o.Review
	passed := v != nil && v.Decision == verdictPass
	return t.Phase == store.PhaseWork || (v != nil && !passed) || (needsReview(c, t) && !passed)
}

func refuseSelfDecide(ctx context.Context, tx *store.Tx, t store.Task, out store.Output, a Actor) error {
	if a.Kind != ActorAgent || a.ID == "" || out.RunID == "" {
		return nil
	}
	maker, err := tx.Run(ctx, out.RunID)
	if err != nil {
		return err
	}
	if maker.TopicID == a.ID {
		return refuse(RefusedDenied, say("self_decide", "task", t.ID), "the session that worked on task %s cannot decide on its own output", t.ID)
	}
	return nil
}

// Accept is the person taking one version in. A version review did not pass is taken in only "anyway", and the
// review stays as it was.
func (e *Engine) Accept(ctx context.Context, a Actor, in DecideInput) (Changed, error) {
	return e.decide(ctx, a, OpAccept, in, func(tx *store.Tx, it store.Iteration, t store.Task) error {
		out, err := current(ctx, tx, it, t, in.OutputRev)
		if err != nil || taken(out) {
			return err
		}
		if err := refuseSelfDecide(ctx, tx, t, out, a); err != nil {
			return err
		}
		if busy, err := working(ctx, tx, it, t.ID, store.RoleWork); err != nil || busy {
			return errors.Join(err, refuse(RefusedInvalid, say("being_worked_on", "task", t.ID), "task %s is being worked on again; take in the version that comes of it", t.ID))
		}
		if t.Phase != store.PhaseReview && t.Phase != store.PhaseAccept && t.Phase != store.PhaseWork {
			return refuse(RefusedInvalid, say("nothing_to_accept", "task", t.ID, "phase", t.Phase), "task %s is %s; there is nothing to take in", t.ID, t.Phase)
		}
		anyway := needsAnyway(it.Config, t, out)
		if anyway && !in.Anyway {
			return refuse(RefusedInvalid, say("not_passed", "rev", out.Rev, "task", t.ID), "version %d of task %s has not passed review; take it in anyway, or wait for a verdict", out.Rev, t.ID)
		}
		acc := &store.Acceptance{Decision: store.Accepted, By: a.Ref(), Anyway: anyway, At: tx.Now()}
		if err := tx.UpdateOutput(ctx, it.ID, t.ID, out.Rev, store.OutputUpdate{Acceptance: acc}); err != nil {
			return err
		}
		if err := tx.UpdateTask(ctx, it.ID, t.ID, store.TaskUpdate{Phase: store.PhaseDeliver}); err != nil {
			return err
		}
		_, err = tx.Record(ctx, store.HistoryEntry{IID: it.ID, Task: t.ID, EventKey: fmt.Sprintf("accepted:%s:%s:%d", it.ID, t.ID, out.Rev),
			Actor: a.label(), Kind: "accepted", Detail: mustJSON(map[string]any{"rev": out.Rev, "anyway": anyway})})
		return err
	})
}

// Reject is the person sending one version back to the session that made it, with their reason, which that
// session is sent as written. A version taken in already may be sent back too; that does not count as a rework.
func (e *Engine) Reject(ctx context.Context, a Actor, in DecideInput) (Changed, error) {
	reason := strings.TrimSpace(in.Reason)
	switch {
	case reason == "":
		return Changed{}, refuse(RefusedInvalid, say("need_reason"), "say why it goes back; the executor is sent your words")
	case len(reason) > maxText:
		return Changed{}, refuse(RefusedInvalid, say("too_long", "max", maxText, "field", "reason"), "the reason is longer than %d bytes", maxText)
	}
	return e.decide(ctx, a, OpReject, in, func(tx *store.Tx, it store.Iteration, t store.Task) error {
		out, err := current(ctx, tx, it, t, in.OutputRev)
		if err != nil {
			return err
		}
		if err := refuseSelfDecide(ctx, tx, t, out, a); err != nil {
			return err
		}
		if busy, err := working(ctx, tx, it, t.ID, store.RoleWork); err != nil || busy {
			return errors.Join(err, refuse(RefusedInvalid, say("being_worked_on", "task", t.ID), "task %s is being worked on again", t.ID))
		}
		counts := false
		switch {
		case t.Phase == store.PhaseReview || t.Phase == store.PhaseAccept:
			counts = true
		case t.Phase == store.PhaseDone || (t.Phase == store.PhaseDeliver && t.WaitReason != ""):
		case t.Phase == store.PhaseWork:
			return refuse(RefusedInvalid, say("already_sent_back", "rev", out.Rev, "task", t.ID), "version %d of task %s was sent back already", out.Rev, t.ID)
		default:
			return refuse(RefusedInvalid, say("busy_phase", "task", t.ID, "phase", t.Phase), "task %s is %s now; send it back once that is done", t.ID, t.Phase)
		}
		acc := &store.Acceptance{Decision: store.Rejected, By: a.Ref(), Reason: reason, At: tx.Now()}
		if err := tx.UpdateOutput(ctx, it.ID, t.ID, out.Rev, store.OutputUpdate{Acceptance: acc}); err != nil {
			return err
		}
		return sendBack(ctx, tx, it, t, out.Rev, a.Ref(), reason, counts)
	})
}

// Retry has the step a task waits at tried again: its session, its review, or its landing. At the rework limit it
// sends the version back once more.
func (e *Engine) Retry(ctx context.Context, a Actor, in DecideInput) (Changed, error) {
	return e.decide(ctx, a, OpRetry, in, func(tx *store.Tx, it store.Iteration, t store.Task) error {
		u := store.TaskUpdate{Wait: str("")}
		switch t.WaitReason {
		case WaitRunFailed, WaitReviewMissing, WaitInputs, WaitMergeBlocked, WaitCheckEnv, WaitCheckDenied:
		case WaitMergeConflict, WaitCheckFailed:
			if t.Phase == store.PhaseDeliver && t.OutputRev > 0 {
				if out, err := tx.Output(ctx, it.ID, t.ID, t.OutputRev); err == nil && out.Delivery != nil &&
					(out.Delivery.Conflict != nil || out.Delivery.CheckFailure != nil) {
					u.Phase = store.PhaseWork
				}
			}
		case WaitReworkLimit:
			u.Reworks = intp(t.Reworks + 1)
		case WaitNeedsDecision, WaitHumanAccept:
			return refuse(RefusedInvalid, say("waits_decision", "task", t.ID), "task %s waits for a decision: take its version in or send it back", t.ID)
		default:
			return refuse(RefusedInvalid, say("nothing_to_retry", "task", t.ID), "task %s is not waiting for anything to be tried again", t.ID)
		}
		if err := tx.UpdateTask(ctx, it.ID, t.ID, u); err != nil {
			return err
		}
		_, err := tx.Record(ctx, store.HistoryEntry{IID: it.ID, Task: t.ID, EventKey: fmt.Sprintf("retry:%s:%s:%d", it.ID, t.ID, tx.Now()), Actor: a.label(),
			Kind: "retried", Detail: mustJSON(map[string]string{"waited": t.WaitReason})})
		return err
	})
}

// SetVerification is the person's choice for one task: require, waive, or default to the iteration's setting. A
// version not taken in yet goes to review, or out of it, by the new choice.
func (e *Engine) SetVerification(ctx context.Context, a Actor, in DecideInput) (Changed, error) {
	v := in.Verify
	if v == "default" {
		v = ""
	}
	if v != "" && v != "require" && v != "waive" {
		return Changed{}, refuse(RefusedInvalid, say("bad_verify"), "verify is require, waive or default")
	}
	return e.decide(ctx, a, OpVerification, in, func(tx *store.Tx, it store.Iteration, t store.Task) error {
		spec := t.Spec
		spec.Verify = v
		u := store.TaskUpdate{Spec: &spec}
		t.Spec = spec
		if t.OutputRev > 0 && (t.Phase == store.PhaseReview || t.Phase == store.PhaseAccept) {
			out, err := tx.Output(ctx, it.ID, t.ID, t.OutputRev)
			if err != nil {
				return err
			}
			now := needsReview(it.Config, t)
			switch {
			case t.Phase == store.PhaseReview && !now:
				u.Phase = store.PhaseAccept
			case t.Phase == store.PhaseAccept && now && out.Review == nil && !taken(out):
				u.Phase = store.PhaseReview
			}
		}
		return tx.UpdateTask(ctx, it.ID, t.ID, u)
	})
}

// Approve lets tasks an agent or a plugin added, waiting for the person under plan review, be worked on.
func (e *Engine) Approve(ctx context.Context, a Actor, in DecideInput) (Changed, error) {
	ids := in.Tasks
	if len(ids) == 0 && in.Task != "" {
		ids = []string{in.Task}
	}
	if len(ids) == 0 {
		return Changed{}, refuse(RefusedInvalid, say("need_tasks"), "say which tasks")
	}
	var out Changed
	for i, id := range ids {
		step := in
		step.Task, step.RequestID = id, ""
		if in.RequestID != "" {
			step.RequestID = fmt.Sprintf("%s/%d", in.RequestID, i)
		}
		ch, err := e.decide(ctx, a, OpApprove, step, func(tx *store.Tx, it store.Iteration, t store.Task) error {
			if t.Approved {
				return nil
			}
			yes := true
			if err := tx.UpdateTask(ctx, it.ID, t.ID, store.TaskUpdate{Approved: &yes}); err != nil {
				return err
			}
			_, err := tx.Record(ctx, store.HistoryEntry{IID: it.ID, Task: t.ID, EventKey: fmt.Sprintf("approved:%s:%s", it.ID, t.ID), Actor: a.label(),
				Kind: "approved", Detail: mustJSON(map[string]string{})})
			return err
		})
		if err != nil {
			return out, err
		}
		out.Tasks, out.Needs = append(out.Tasks, ch.Tasks...), ch.Needs
	}
	return out, nil
}

// Inspect reads a task's worktree as it stands, with no session, and makes what is new there the next version,
// which then goes to review or acceptance like any other. Nothing new, nothing changes.
func (e *Engine) Inspect(ctx context.Context, a Actor, in DecideInput) (Changed, error) {
	if in.Iteration == "" || in.Task == "" {
		return Changed{}, refuse(RefusedInvalid, say("need_task"), "say which iteration and task")
	}
	it, err := e.iteration(ctx, a, in.Iteration, OpInspect)
	if err != nil {
		return Changed{}, err
	}
	t, err := e.st.Task(ctx, it.ID, in.Task)
	if errors.Is(err, store.ErrNotFound) {
		return Changed{}, refuse(RefusedNotFound, say("no_task", "iteration", it.ID, "task", in.Task), "iteration %s has no task %q", it.ID, in.Task)
	} else if err != nil {
		return Changed{}, err
	}
	runs, err := e.st.TaskRuns(ctx, it.ID, t.ID)
	if err != nil {
		return Changed{}, err
	}
	var last *store.Run
	for i := range runs {
		if runs[i].EndedAt == 0 {
			return Changed{}, refuse(RefusedInvalid, say("session_working", "task", t.ID), "a session is working on task %s; what it leaves is read when it ends", t.ID)
		}
		if runs[i].Role == store.RoleWork && runs[i].Input.Worktree != "" {
			last = &runs[i]
		}
	}
	if last == nil {
		return Changed{}, refuse(RefusedInvalid, say("no_worktree", "task", t.ID), "task %s has no worktree to read yet", t.ID)
	}
	g, err := e.gitFacts(ctx, it, last.Input)
	if err != nil {
		return Changed{}, refuse(RefusedInvalid, say("worktree_unreadable", "task", t.ID, "error", fmt.Sprint(err)), "the worktree of task %s cannot be read: %v", t.ID, err)
	}
	if t.OutputRev > 0 {
		if cur, err := e.st.Output(ctx, it.ID, t.ID, t.OutputRev); err == nil && sameGit(cur.Manifest.Git, g) {
			return e.changedRows(ctx, it, t.ID)
		}
	}
	m := manifest(store.ReplyFacts{Status: "none"}, g, "")
	ref := a.Ref()
	m.Inspected = &ref
	err = e.st.Tx(ctx, func(tx *store.Tx) error {
		now, err := tx.Task(ctx, it.ID, t.ID)
		if err != nil {
			return err
		}
		if now.Revision != t.Revision {
			return refuse(RefusedStale, say("stale_task", "task", t.ID), "task %s changed meanwhile; look again", t.ID)
		}
		_, err = e.newOutput(ctx, tx, it, t.ID, last.ID, t.SpecRev, m, "")
		return err
	})
	if err != nil {
		return Changed{}, err
	}
	e.changed(it.ID)
	e.Wake(it.ID)
	return e.changedRows(ctx, it, t.ID)
}

func sameGit(a, b *store.GitFacts) bool {
	if a == nil || b == nil {
		return a == b
	}
	return a.Head == b.Head && a.DirtyTotal == b.DirtyTotal && strings.Join(a.Dirty, "\x00") == strings.Join(b.Dirty, "\x00")
}

// RetryLanding has the fallback branch tried against the target at once.
func (e *Engine) RetryLanding(ctx context.Context, a Actor, iid string) (Changed, error) {
	if err := e.bindIteration(ctx, a, &iid); err != nil {
		return Changed{}, err
	}
	if iid == "" {
		return Changed{}, refuse(RefusedInvalid, say("need_iteration"), "say which iteration")
	}
	it, err := e.iteration(ctx, a, iid, OpRetry)
	if err != nil {
		return Changed{}, err
	}
	e.mu.Lock()
	e.landing[it.ID] = landMemo{asked: true}
	e.mu.Unlock()
	e.Wake(it.ID)
	return e.changedRows(ctx, it)
}
