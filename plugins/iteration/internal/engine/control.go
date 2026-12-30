package engine

import (
	"context"
	"errors"
	"fmt"
	"time"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// Why a task waits, added with the controls. run_stopped waits for someone; agents_unavailable ends by itself.
const (
	WaitRunStopped = "run_stopped"
	WaitAgents     = "agents_unavailable"
)

// selfEnding are the waits that end by themselves when their time comes; they are not decisions for anyone.
var selfEnding = map[string]bool{WaitAgents: true}

const (
	HoldViaPage  = "page"
	HoldViaTopic = "topic"
)

// IterationChanged is what an operation on a whole iteration answers with.
type IterationChanged struct {
	Iteration IterationSummary `json:"iteration"`
	Needs     int              `json:"needs"`
}

// steer runs fn on an iteration in one transaction, once per request id, after checking the caller may.
func (e *Engine) steer(ctx context.Context, a Actor, op Op, in DecideInput, fn func(tx *store.Tx, it store.Iteration) error) (IterationChanged, error) {
	if in.Iteration == "" {
		return IterationChanged{}, refuse(RefusedInvalid, "say which iteration")
	}
	it, err := e.iteration(ctx, a, in.Iteration, op)
	if err != nil {
		return IterationChanged{}, err
	}
	key := requestKey(it, a, in.RequestID)
	err = e.st.Tx(ctx, func(tx *store.Tx) error {
		if key != "" {
			if seen, err := tx.Seen(ctx, key); err != nil || seen {
				return err
			}
		}
		cur, err := tx.Iteration(ctx, it.ID)
		if err != nil {
			return err
		}
		if err := authorize(a, cur, op); err != nil {
			return err
		}
		if err := fn(tx, cur); err != nil {
			return err
		}
		if key == "" {
			return nil
		}
		_, err = tx.Record(ctx, store.HistoryEntry{IID: it.ID, EventKey: key, Actor: a.label(), Kind: "request", Detail: mustJSON(map[string]string{"op": string(op)})})
		return err
	})
	if err != nil {
		return IterationChanged{}, err
	}
	e.changed(it.ID)
	e.Wake(it.ID)
	return e.iterationRows(ctx, it.ID)
}

func (e *Engine) iterationRows(ctx context.Context, iid string) (IterationChanged, error) {
	it, err := e.st.Iteration(ctx, iid)
	if err != nil {
		return IterationChanged{}, err
	}
	f, err := e.facts(ctx, it)
	if err != nil {
		return IterationChanged{}, err
	}
	s, err := e.summary(ctx, it, f)
	return IterationChanged{Iteration: s, Needs: s.Needs}, err
}

// busyRuns counts the runs under way that are not a person's: the ones a pause waits for.
func busyRuns(ctx context.Context, tx *store.Tx, iid string) (int, error) {
	runs, err := tx.ActiveRuns(ctx, iid)
	if err != nil {
		return 0, err
	}
	n := 0
	for _, r := range runs {
		if r.Task == "" {
			n++
			continue
		}
		t, err := tx.Task(ctx, iid, r.Task)
		if err != nil {
			return 0, err
		}
		if t.Held == nil {
			n++
		}
	}
	return n, nil
}

// Pause stops new work. Without Now, the sessions under way finish and are taken in, and the iteration is paused once
// they have; with Now, they are stopped where they are, and their places and topics are kept. Nothing a timer or a
// restart does lifts a pause; Resume does.
func (e *Engine) Pause(ctx context.Context, a Actor, in DecideInput) (IterationChanged, error) {
	return e.steer(ctx, a, OpPause, in, func(tx *store.Tx, it store.Iteration) error {
		switch it.State {
		case store.StateCreating, store.StateTerminated:
			return refuseCode(RefusedInvalid, "not_running", map[string]any{"state": it.State}, fmt.Sprintf("iteration %s is %s; there is nothing to pause", it.ID, it.State))
		case store.StatePaused:
			if !in.Now || it.Control.PauseNow {
				return nil
			}
		}
		c := it.Control
		by := a.Ref()
		if c.PausedBy == nil || a.Kind == ActorHuman {
			c.PausedBy = &by
		}
		c.PauseNow, c.PausedAt = c.PauseNow || in.Now, tx.Now()
		state := store.StatePaused
		if !c.PauseNow {
			busy, err := busyRuns(ctx, tx, it.ID)
			if err != nil {
				return err
			}
			if busy > 0 {
				state = store.StateDraining
			}
		}
		if err := tx.UpdateIteration(ctx, it.ID, store.IterationUpdate{State: state, Reason: str(""), Control: &c}); err != nil {
			return err
		}
		_, err := tx.Record(ctx, store.HistoryEntry{IID: it.ID, EventKey: fmt.Sprintf("paused:%s:%d", it.ID, tx.Now()), Actor: a.label(), Kind: "paused",
			Detail: mustJSON(map[string]any{"now": c.PauseNow, "state": state})})
		return err
	})
}

// Resume lets a paused iteration work again. Sessions stopped by a pause at once are let go on and told to carry on.
func (e *Engine) Resume(ctx context.Context, a Actor, in DecideInput) (IterationChanged, error) {
	return e.steer(ctx, a, OpResume, in, func(tx *store.Tx, it store.Iteration) error {
		if it.State != store.StatePaused && it.State != store.StateDraining {
			if it.State == store.StateRunning || it.State == store.StateCompleted {
				return nil
			}
			return refuseCode(RefusedInvalid, "not_paused", map[string]any{"state": it.State}, fmt.Sprintf("iteration %s is %s, not paused", it.ID, it.State))
		}
		c := it.Control
		c.PausedBy, c.PauseNow, c.PausedAt = nil, false, 0
		if err := tx.UpdateIteration(ctx, it.ID, store.IterationUpdate{State: store.StateRunning, Reason: str(""), Control: &c}); err != nil {
			return err
		}
		_, err := tx.Record(ctx, store.HistoryEntry{IID: it.ID, EventKey: fmt.Sprintf("resumed:%s:%d", it.ID, tx.Now()), Actor: a.label(), Kind: "resumed",
			Detail: mustJSON(map[string]any{})})
		return err
	})
}

// Terminate ends an iteration for good: nothing is dispatched, sent, taken in or landed after, whatever a timer or a
// restart does. The sessions under way are stopped and their topics kept for the person to read and use; worktrees,
// branches, saved files and the baseline tag stay.
func (e *Engine) Terminate(ctx context.Context, a Actor, in DecideInput) (IterationChanged, error) {
	var stop []store.Run
	res, err := e.steer(ctx, a, OpTerminate, in, func(tx *store.Tx, it store.Iteration) error {
		if it.State == store.StateTerminated {
			return nil
		}
		runs, err := tx.ActiveRuns(ctx, it.ID)
		if err != nil {
			return err
		}
		for _, r := range runs {
			from := r.State
			if r.TopicID != "" && (r.State == store.RunWorking || r.State == store.RunSending || r.State == store.RunCollecting) {
				stop = append(stop, r)
			}
			r.State, r.EndedAt, r.Result.Stopped = store.RunCancelled, tx.Now(), "ended"
			if err := tx.SaveRun(ctx, r, from); err != nil {
				return err
			}
		}
		c := it.Control
		by := a.Ref()
		c.EndedBy, c.EndedAt = &by, tx.Now()
		if err := tx.UpdateIteration(ctx, it.ID, store.IterationUpdate{State: store.StateTerminated, Reason: str(""), Control: &c}); err != nil {
			return err
		}
		_, err = tx.Record(ctx, store.HistoryEntry{IID: it.ID, EventKey: "terminated:" + it.ID, Actor: a.label(), Kind: "terminated",
			Detail: mustJSON(map[string]any{"stopped": len(stop)})})
		return err
	})
	for _, r := range stop {
		cctx, cancel := context.WithTimeout(ctx, 20*time.Second)
		if _, err := e.gw.ControlTopic(cctx, sdk.ControlTopicParams{OperationID: "end:" + r.ID, TopicID: r.TopicID, Action: sdk.TopicControlActionPause,
			Reason: "the iteration was ended"}); err != nil {
			e.logf("iteration %s: stop the session of %s: %v", r.IID, r.ID, err)
		}
		cancel()
	}
	return res, err
}

// Takeover gives a task to the person: nothing automatic is done for it, its session is left as it is, and what
// happens in its topic is not taken in, until they hand it back.
func (e *Engine) Takeover(ctx context.Context, a Actor, in DecideInput) (Changed, error) {
	return e.decide(ctx, a, OpTakeover, in, func(tx *store.Tx, it store.Iteration, t store.Task) error {
		if t.Held != nil {
			return nil
		}
		if finished(t) {
			return refuseCode(RefusedInvalid, "task_finished", map[string]any{"task": t.ID, "phase": t.Phase}, fmt.Sprintf("task %s is %s", t.ID, t.Phase))
		}
		runs, err := tx.TaskRuns(ctx, it.ID, t.ID)
		if err != nil {
			return err
		}
		if lastTopic(runs, store.RoleWork) == "" {
			return refuseCode(RefusedInvalid, "no_session", map[string]any{"task": t.ID}, fmt.Sprintf("task %s has no session to take over yet", t.ID))
		}
		return hold(ctx, tx, it.ID, t.ID, &store.Hold{By: a.Ref(), Via: HoldViaPage, At: tx.Now()})
	})
}

// Handback gives a task back to the iteration, which looks at where it stands: a session under way goes on, a turn
// that ended is taken in, and with no session the task's place is read like Inspect does.
func (e *Engine) Handback(ctx context.Context, a Actor, in DecideInput) (Changed, error) {
	var inspect bool
	ch, err := e.decide(ctx, a, OpHandback, in, func(tx *store.Tx, it store.Iteration, t store.Task) error {
		switch {
		case t.Held == nil:
			return refuseCode(RefusedInvalid, "not_held", map[string]any{"task": t.ID}, fmt.Sprintf("task %s is not taken over", t.ID))
		case t.Held.Via == HoldViaTopic:
			return refuseCode(RefusedInvalid, "held_in_topic", map[string]any{"task": t.ID, "status": t.Held.Status},
				fmt.Sprintf("task %s is %s in its topic; hand it back there", t.ID, t.Held.Status))
		}
		var err error
		inspect, err = release(ctx, tx, it.ID, t.ID, a)
		return err
	})
	if err == nil && inspect {
		e.afterHandback(ctx, a, in.Iteration, in.Task)
		ch, err = e.changedRowsFor(ctx, in.Iteration, in.Task)
	}
	return ch, err
}

func (e *Engine) changedRowsFor(ctx context.Context, iid, task string) (Changed, error) {
	it, err := e.st.Iteration(ctx, iid)
	if err != nil {
		return Changed{}, err
	}
	return e.changedRows(ctx, it, task)
}

func hold(ctx context.Context, tx *store.Tx, iid, task string, h *store.Hold) error {
	if err := tx.UpdateTask(ctx, iid, task, store.TaskUpdate{Held: h}); err != nil {
		return err
	}
	_, err := tx.Record(ctx, store.HistoryEntry{IID: iid, Task: task, EventKey: fmt.Sprintf("held:%s:%s:%d", iid, task, tx.Now()),
		Actor: fmt.Sprintf("%s:%s", h.By.Kind, h.By.ID), Kind: "taken_over", Detail: mustJSON(h)})
	return err
}

// release takes a hold away. The task's session under way, if any, is looked at again before anything is sent to it;
// it says whether there is none, so the task's place is to be read instead.
func release(ctx context.Context, tx *store.Tx, iid, task string, a Actor) (bool, error) {
	if err := tx.UpdateTask(ctx, iid, task, store.TaskUpdate{Release: true}); err != nil {
		return false, err
	}
	if _, err := tx.Record(ctx, store.HistoryEntry{IID: iid, Task: task, EventKey: fmt.Sprintf("handback:%s:%s:%d", iid, task, tx.Now()),
		Actor: a.label(), Kind: "handed_back", Detail: mustJSON(map[string]any{})}); err != nil {
		return false, err
	}
	runs, err := tx.ActiveRuns(ctx, iid)
	if err != nil {
		return false, err
	}
	for _, r := range runs {
		if r.Task != task {
			continue
		}
		from := r.State
		r.Result.Recheck = true
		return false, tx.SaveRun(ctx, r, from)
	}
	return true, nil
}

// afterHandback reads the place of a task handed back with no session under way, as the person who handed it back.
func (e *Engine) afterHandback(ctx context.Context, a Actor, iid, task string) {
	e.forgetChecks(iid)
	if _, err := e.inspect(ctx, a, iid, task, true); err != nil {
		e.logf("iteration %s: read %s as it was handed back: %v", iid, task, err)
	}
}

func (e *Engine) forgetChecks(iid string) {
	e.mu.Lock()
	for id := range e.checked {
		delete(e.checked, id)
	}
	e.mu.Unlock()
	e.Wake(iid)
}

func finished(t store.Task) bool {
	return t.Phase == store.PhaseDone || t.Phase == store.PhaseSkipped || t.Phase == store.PhaseCancelled
}

func lastTopic(runs []store.Run, role string) string {
	for i := len(runs) - 1; i >= 0; i-- {
		if runs[i].Role == role && runs[i].TopicID != "" {
			return runs[i].TopicID
		}
	}
	return ""
}

// Skip sets a task aside for good. What needs it does not start; it waits for someone with the reason.
func (e *Engine) Skip(ctx context.Context, a Actor, in DecideInput) (Changed, error) {
	return e.decide(ctx, a, OpSkip, in, func(tx *store.Tx, it store.Iteration, t store.Task) error {
		if finished(t) {
			return nil
		}
		if busy, err := working(ctx, tx, it, t.ID, ""); err != nil || busy {
			return errors.Join(err, refuseCode(RefusedInvalid, "task_busy", map[string]any{"task": t.ID},
				fmt.Sprintf("a session is working on task %s; stop it, or let it end, first", t.ID)))
		}
		if err := tx.UpdateTask(ctx, it.ID, t.ID, store.TaskUpdate{Phase: store.PhaseSkipped, Release: true}); err != nil {
			return err
		}
		_, err := tx.Record(ctx, store.HistoryEntry{IID: it.ID, Task: t.ID, EventKey: fmt.Sprintf("skipped:%s:%s", it.ID, t.ID), Actor: a.label(),
			Kind: "skipped", Detail: mustJSON(map[string]any{"phase": t.Phase})})
		return err
	})
}

// Move puts a task in front of another in the order tasks are taken up, or last. Only the order changes.
func (e *Engine) Move(ctx context.Context, a Actor, in DecideInput) (Changed, error) {
	var moved []string
	ch, err := e.decide(ctx, a, OpMove, in, func(tx *store.Tx, it store.Iteration, t store.Task) error {
		all, err := tx.Tasks(ctx, it.ID)
		if err != nil {
			return err
		}
		order := make([]store.Task, 0, len(all))
		for _, x := range all {
			if x.ID != t.ID {
				order = append(order, x)
			}
		}
		at := len(order)
		if in.Before != "" {
			at = -1
			for i, x := range order {
				if x.ID == in.Before {
					at = i
				}
			}
			if at < 0 {
				return refuseCode(RefusedNotFound, "no_task", map[string]any{"task": in.Before}, fmt.Sprintf("iteration %s has no task %q", it.ID, in.Before))
			}
		}
		order = append(order[:at], append([]store.Task{t}, order[at:]...)...)
		for i, x := range order {
			if x.Position == i+1 {
				continue
			}
			pos := i + 1
			if err := tx.UpdateTask(ctx, it.ID, x.ID, store.TaskUpdate{Position: &pos}); err != nil {
				return err
			}
			moved = append(moved, x.ID)
		}
		return nil
	})
	if err != nil || len(moved) == 0 {
		return ch, err
	}
	it, err := e.st.Iteration(ctx, in.Iteration)
	if err != nil {
		return ch, err
	}
	return e.changedRows(ctx, it, moved...)
}

// TopicControl follows what a person does to one of the plugin's sessions in its topic. Taken over or paused there,
// the task is theirs; made active again, it is handed back; terminated, its run ends and the task waits for someone,
// and a session started for it after that is a new one.
func (e *Engine) TopicControl(ctx context.Context, eventID, topicID, status, actor string) error {
	if actor != string(sdk.TopicControlActorHuman) {
		return nil
	}
	runs, err := e.st.RunsByTopic(ctx, topicID)
	if err != nil || len(runs) == 0 {
		return err
	}
	run := runs[len(runs)-1]
	if run.Task == "" {
		return nil
	}
	person := Actor{Kind: ActorHuman, ID: "topic"}
	inspect := false
	changed := false
	err = e.st.Tx(ctx, func(tx *store.Tx) error {
		if ok, err := tx.Record(ctx, store.HistoryEntry{IID: run.IID, Task: run.Task, EventKey: "control:" + eventID, Actor: "human:topic", Kind: "topic_control",
			Detail: mustJSON(map[string]string{"topic": topicID, "status": status})}); err != nil || !ok {
			return err
		}
		t, err := tx.Task(ctx, run.IID, run.Task)
		if err != nil {
			return err
		}
		changed = true
		switch sdk.TopicControlStatus(status) {
		case sdk.TopicControlStatusTakenOver, sdk.TopicControlStatusPaused:
			if t.Held != nil && t.Held.Via == HoldViaTopic && t.Held.Status == status {
				return nil
			}
			return hold(ctx, tx, run.IID, run.Task, &store.Hold{By: person.Ref(), Via: HoldViaTopic, Status: status, At: tx.Now()})
		case sdk.TopicControlStatusActive:
			if t.Held == nil || t.Held.Via != HoldViaTopic {
				return nil
			}
			inspect, err = release(ctx, tx, run.IID, run.Task, person)
			return err
		case sdk.TopicControlStatusTerminated:
			return e.topicEnded(ctx, tx, run, t)
		}
		return nil
	})
	if err != nil || !changed {
		return err
	}
	if inspect {
		e.afterHandback(ctx, person, run.IID, run.Task)
	}
	e.forgetChecks(run.IID)
	e.changed(run.IID)
	return nil
}

func (e *Engine) topicEnded(ctx context.Context, tx *store.Tx, run store.Run, t store.Task) error {
	cur, err := tx.Run(ctx, run.ID)
	if err != nil {
		return err
	}
	if cur.EndedAt == 0 {
		from := cur.State
		cur.State, cur.EndedAt, cur.Result.Stopped = store.RunCancelled, tx.Now(), "topic_terminated"
		if err := tx.SaveRun(ctx, cur, from); err != nil {
			return err
		}
	} else if cur.Result.Stopped == "" {
		from := cur.State
		cur.Result.Stopped = "topic_terminated"
		if err := tx.SaveRun(ctx, cur, from); err != nil {
			return err
		}
	}
	if finished(t) {
		return tx.UpdateTask(ctx, run.IID, t.ID, store.TaskUpdate{Release: true})
	}
	return tx.UpdateTask(ctx, run.IID, t.ID, store.TaskUpdate{Release: true, Wait: str(WaitRunStopped),
		Args: map[string]any{"cause": "topic_terminated", "topic": run.TopicID, "run": run.ID}})
}

// GrantRevoked notes that a grant was taken back. The iterations it covered do nothing that needs it until a person
// grants them again; the others go on.
func (e *Engine) GrantRevoked(ctx context.Context, grantID string) error {
	its, err := e.st.Iterations(ctx)
	if err != nil {
		return err
	}
	for _, it := range its {
		if it.GrantID == grantID && it.Control.Revoked == 0 {
			if err := e.markRevoked(ctx, it.ID, grantID); err != nil {
				return err
			}
		}
	}
	return nil
}

func (e *Engine) markRevoked(ctx context.Context, iid, grantID string) error {
	done := false
	err := e.st.Tx(ctx, func(tx *store.Tx) error {
		it, err := tx.Iteration(ctx, iid)
		if err != nil || it.GrantID != grantID || it.Control.Revoked != 0 || it.State == store.StateTerminated {
			return err
		}
		c := it.Control
		c.Revoked, c.RevokedGrant = tx.Now(), grantID
		if err := tx.UpdateIteration(ctx, iid, store.IterationUpdate{Control: &c}); err != nil {
			return err
		}
		done = true
		_, err = tx.Record(ctx, store.HistoryEntry{IID: iid, EventKey: "revoked:" + grantID, Actor: "gateway", Kind: "grant_revoked",
			Detail: mustJSON(map[string]string{"grantId": grantID})})
		return err
	})
	if done {
		e.logf("iteration %s: grant %s was taken back; nothing that needs it is done until it is granted again", iid, grantID)
		e.changed(iid)
	}
	return err
}

// CheckGrants asks the gateway about the grant of every iteration still going, for one taken back while the plugin
// was not listening.
func (e *Engine) CheckGrants(ctx context.Context) {
	its, err := e.st.Iterations(ctx, store.StateCreating, store.StateRunning, store.StateDraining, store.StatePaused)
	if err != nil {
		e.logf("check grants: %v", err)
		return
	}
	for _, it := range its {
		if it.GrantID == "" || it.Control.Revoked != 0 {
			continue
		}
		if _, err := e.grantLive(ctx, it); err != nil && !errors.Is(err, errRevoked) {
			e.logf("iteration %s: check grant: %v", it.ID, err)
		}
	}
}

var errRevoked = errors.New("the iteration's grant was taken back")

// grantLive makes sure the iteration's grant still stands before the plugin asks the gateway for something under it:
// a session opened or sent to under a grant taken back would put a confirmation card in front of the person.
func (e *Engine) grantLive(ctx context.Context, it store.Iteration) (bool, error) {
	if it.Control.Revoked != 0 {
		return false, errRevoked
	}
	got, err := e.gw.GetScopeGrant(ctx, sdk.GetScopeGrantParams{GrantID: it.GrantID})
	if err != nil {
		if rpcReason(err) != "grant_not_found" {
			return false, err
		}
	} else if got.Grant.RevokedAt == 0 {
		return true, nil
	}
	if err := e.markRevoked(ctx, it.ID, it.GrantID); err != nil {
		return false, err
	}
	return false, errRevoked
}
