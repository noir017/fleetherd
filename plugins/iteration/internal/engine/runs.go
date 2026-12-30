package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"path"
	"strings"
	"time"
	"unicode/utf16"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/gitops"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// Why a task waits. Every one of them waits for someone: a person, or any agent that may do what is needed.
const (
	WaitRunFailed     = "run_failed"
	WaitNeedsDecision = "needs_decision"
	WaitHumanAccept   = "human_accept"
	WaitReviewMissing = "review_missing"
	WaitReworkLimit   = "rework_limit"
	WaitMergeBlocked  = "merge_blocked"
	WaitMergeConflict = "merge_conflict"
	WaitInputs        = "inputs_unavailable"
)

const maxPromptUnits = 65536

func occupies(state string) bool {
	switch state {
	case store.RunCollected, store.RunFailed, store.RunCancelled:
		return false
	}
	return true
}

// dispatch fills free slots with tasks that wait for an executor or a reviewer. Each pick is a run row written in
// the same transaction that counted the slots, so a pass that runs again cannot hand the same task out twice.
func (e *Engine) dispatch(ctx context.Context, it store.Iteration) error {
	if len(it.Config.Workers) == 0 || it.State != store.StateRunning || it.Control.Revoked != 0 {
		return nil
	}
	if n, err := e.readyCount(ctx, it.ID); err != nil || n == 0 {
		return err
	}
	health := e.availability(ctx, it)
	var started []store.Run
	err := e.st.Tx(ctx, func(tx *store.Tx) error {
		if _, err := tx.Wakeable(ctx, it.ID, WaitAgents); err != nil {
			return err
		}
		active, err := tx.ActiveRuns(ctx, it.ID)
		if err != nil {
			return err
		}
		used, sharedBusy := 0, false
		for _, r := range active {
			if r.Task != "" && occupies(r.State) {
				used++
				sharedBusy = sharedBusy || r.Role == store.RoleWork
			}
		}
		serial := it.Config.Workspace == WorkspaceShared && !it.Config.SharedParallel
		free := max(it.Config.Concurrency, 1) - used
		if free <= 0 {
			return nil
		}
		ready, err := tx.Ready(ctx, it.ID)
		if err != nil {
			return err
		}
		for _, t := range ready {
			if free == 0 {
				break
			}
			if serial && sharedBusy && t.Phase == store.PhaseWork {
				continue
			}
			run, err := e.planRun(ctx, tx, it, t, health)
			if err != nil {
				return err
			}
			if run == nil {
				continue
			}
			sharedBusy = sharedBusy || run.Role == store.RoleWork
			if err := tx.InsertRun(ctx, *run); err != nil {
				return err
			}
			if _, err := tx.Record(ctx, store.HistoryEntry{IID: it.ID, Task: t.ID, EventKey: "run:" + run.ID, Actor: "plugin", Kind: "dispatched",
				Detail: mustJSON(map[string]any{"run": run.ID, "role": run.Role, "agent": run.Agent, "rev": run.Input.OutputRev})}); err != nil {
				return err
			}
			started = append(started, *run)
			free--
		}
		return nil
	})
	if err != nil {
		return err
	}
	if len(started) > 0 {
		e.changed(it.ID)
		for _, r := range started {
			e.spawnRun(it, r)
		}
	}
	e.wakeAtNext(ctx, it.ID)
	return nil
}

func (e *Engine) readyCount(ctx context.Context, iid string) (int, error) {
	n := 0
	err := e.st.Tx(ctx, func(tx *store.Tx) error {
		ready, err := tx.Ready(ctx, iid)
		n = len(ready)
		if n == 0 {
			var woke int64
			woke, err = tx.Wakeable(ctx, iid, WaitAgents)
			n = int(woke)
		}
		return err
	})
	return n, err
}

// wakeAtNext has the iteration looked at again when the first of its tasks that waits for a time may go on.
func (e *Engine) wakeAtNext(ctx context.Context, iid string) {
	tasks, err := e.st.Tasks(ctx, iid)
	if err != nil {
		return
	}
	now, next := e.nowMs(), int64(0)
	for _, t := range tasks {
		if t.WakeAt > now && (next == 0 || t.WakeAt < next) {
			next = t.WakeAt
		}
	}
	if next > 0 {
		e.later(iid, time.Duration(next-now)*time.Millisecond+50*time.Millisecond)
	}
}

// The tools a review session is given; their actions are tool.*.
var reviewTools = []string{"view", "add_tasks", "verify"}

// planRun is the next run of a ready task: an executor's, going on in the task's session and place when it has
// them, or a reviewer's in a session of its own. nil when the task needs no session after all, or when no candidate
// is available; then the task waits, holding no slot, until one may be.
func (e *Engine) planRun(ctx context.Context, tx *store.Tx, it store.Iteration, t store.Task, health map[string]avail) (*store.Run, error) {
	runs, err := tx.TaskRuns(ctx, it.ID, t.ID)
	if err != nil {
		return nil, err
	}
	var last *store.Run
	n := 0
	role := store.RoleWork
	if t.Phase == store.PhaseReview {
		role = store.RoleReview
	}
	for i := range runs {
		if runs[i].Role == role {
			n++
			last = &runs[i]
		}
	}
	cands, prefer := it.Config.Workers, ""
	if role == store.RoleReview && len(it.Config.Reviewers) > 0 {
		cands = it.Config.Reviewers
	}
	if role == store.RoleWork && last != nil {
		prefer = last.Agent
	}
	cand, until, ok := pickCandidate(cands, prefer, health, tx.Now())
	if !ok {
		down := make([]string, 0, len(cands))
		for _, c := range cands {
			down = append(down, c.Agent)
		}
		return nil, tx.UpdateTask(ctx, it.ID, t.ID, store.TaskUpdate{Wait: str(WaitAgents), WakeAt: &until,
			Args: map[string]any{"role": role, "agents": down, "until": until}})
	}
	if role == store.RoleReview {
		return planReview(ctx, tx, it, t, n, cand)
	}
	run := &store.Run{
		ID: fmt.Sprintf("%s.%s.w%d", it.ID, t.ID, n+1), IID: it.ID, Task: t.ID, Role: store.RoleWork, Agent: cand.Agent,
		TopicKey: workTopicKey(it, t.ID, cand.Agent, runs), State: store.RunPreparing, StartedAt: tx.Now(),
		Input: store.RunInput{SpecRev: t.SpecRev, Purpose: store.RoleWork, Candidate: cand, Host: it.Config.Host},
	}
	if last != nil && (last.Input.Worktree != "" || last.Input.Cwd != "") {
		in := last.Input
		run.Input.Cwd, run.Input.Worktree, run.Input.Branch, run.Input.BaseOID, run.Input.BaseFrom = in.Cwd, in.Worktree, in.Branch, in.BaseOID, in.BaseFrom
		run.Input.Inputs = in.Inputs
		if it.Config.Workspace == WorkspaceDir {
			run.Input.Baseline, run.Input.BaselineDone, run.Input.BaselineCut = in.Baseline, in.BaselineDone, in.BaselineCut
		}
		if last.State == store.RunFailed {
			run.Input.After = firstNonEmpty(last.Result.Error, "no reason given")
		}
		if last.Agent != cand.Agent {
			run.Input.Prev = last.Agent
		}
	}
	if t.OutputRev > 0 {
		out, err := tx.Output(ctx, it.ID, t.ID, t.OutputRev)
		if err != nil {
			return nil, err
		}
		run.Input.Return = returnOf(out)
	}
	return run, nil
}

// returnOf is the latest sending back of a version: the person's, else the verifier's.
func returnOf(o store.Output) *store.Return {
	if a := o.Acceptance; a != nil && a.Decision == store.Rejected {
		return &store.Return{Rev: o.Rev, By: a.By, Text: a.Reason}
	}
	if v := o.Review; v != nil && v.Decision == verdictReject {
		return &store.Return{Rev: o.Rev, By: v.By, Text: v.Basis}
	}
	return nil
}

// workTopicKey is the topic an executor works in: the task's own, one per agent after the first, and a new one after a
// person ended the old one in its topic, since an ended topic is never worked in again.
func workTopicKey(it store.Iteration, task, agent string, runs []store.Run) string {
	key := fmt.Sprintf("iter:%s:%s:work", it.ID, task)
	if len(it.Config.Workers) > 0 && agent != it.Config.Workers[0].Agent {
		key += ":" + agent
	}
	ended := func(k string) bool {
		for _, r := range runs {
			if r.TopicKey == k && r.Result.Stopped == "topic_terminated" {
				return true
			}
		}
		return false
	}
	base := key
	for n := 2; ended(key); n++ {
		key = fmt.Sprintf("%s:%d", base, n)
	}
	return key
}

func planReview(ctx context.Context, tx *store.Tx, it store.Iteration, t store.Task, n int, cand store.Candidate) (*store.Run, error) {
	out, err := tx.Output(ctx, it.ID, t.ID, t.OutputRev)
	if err != nil {
		return nil, err
	}
	if out.Review != nil {
		return nil, nil
	}
	run := &store.Run{
		ID: fmt.Sprintf("%s.%s.r%d", it.ID, t.ID, n+1), IID: it.ID, Task: t.ID, Role: store.RoleReview, Agent: cand.Agent,
		TopicKey: fmt.Sprintf("iter:%s:%s:review:%d", it.ID, t.ID, n+1), State: store.RunPreparing, StartedAt: tx.Now(),
		Input: store.RunInput{SpecRev: t.SpecRev, Purpose: store.RoleReview, Candidate: cand, Host: it.Config.Host, OutputRev: out.Rev,
			Tools: reviewTools},
	}
	if g := out.Manifest.Git; g != nil {
		run.Input.Head, run.Input.Branch, run.Input.BaseOID = g.Head, g.Branch, g.Base
	}
	return run, nil
}

type avail struct {
	down  bool
	until int64
}

// availability asks the gateway, once a pass, which candidates are known to be unavailable and until when. One it
// cannot tell about counts as available.
func (e *Engine) availability(ctx context.Context, it store.Iteration) map[string]avail {
	out := map[string]avail{}
	ids := agents(it.Config)
	if len(ids) == 0 {
		return out
	}
	res, err := e.gw.GetAgentsHealth(ctx, sdk.GetAgentsHealthParams{AgentIDs: ids})
	if err != nil {
		return out
	}
	for _, r := range res.Agents {
		if r.Availability != sdk.AgentAvailabilityUnavailable {
			continue
		}
		a := avail{down: true}
		if r.CooldownUntil != nil {
			a.until = *r.CooldownUntil
		}
		for _, q := range r.Quota {
			if q.ResetsAt != nil && (a.until == 0 || *q.ResetsAt < a.until) {
				a.until = *q.ResetsAt
			}
		}
		out[r.AgentID] = a
	}
	return out
}

const recheckAgents = 5 * time.Minute

// pickCandidate takes the preferred candidate when it is available, else the first available one in the order the
// person gave. With none, it says when to look again: the earliest time one is said to come back, or in a while.
func pickCandidate(cands []store.Candidate, prefer string, health map[string]avail, now int64) (store.Candidate, int64, bool) {
	up := func(c store.Candidate) bool { h, known := health[c.Agent]; return !known || !h.down }
	for _, c := range cands {
		if c.Agent == prefer && up(c) {
			return c, 0, true
		}
	}
	until := int64(0)
	for _, c := range cands {
		if up(c) {
			return c, 0, true
		}
		if h := health[c.Agent]; h.until > now && (until == 0 || h.until < until) {
			until = h.until
		}
	}
	if until == 0 {
		until = now + recheckAgents.Milliseconds()
	}
	return store.Candidate{}, until, false
}

// stepRuns moves every unfinished run on by what it needs next. A run whose task a person holds is left to them.
// Paused at once, the sessions still at work are stopped and nothing else moves; with the grant taken back, nothing
// that needs it is asked for, and only the sessions at work are looked at.
func (e *Engine) stepRuns(ctx context.Context, it store.Iteration) error {
	runs, err := e.st.ActiveRuns(ctx, it.ID)
	if err != nil {
		return err
	}
	now := it.State == store.StatePaused && it.Control.PauseNow
	for _, r := range runs {
		if r.Task != "" {
			t, err := e.st.Task(ctx, it.ID, r.Task)
			if err != nil {
				return err
			}
			if t.Held != nil {
				continue
			}
		}
		switch {
		case now:
			if r.State == store.RunWorking && r.TopicID != "" && !r.Result.Paused {
				run := r
				e.spawn(it.ID, "pause:"+r.ID, func(ctx context.Context) error { return e.pauseTopic(ctx, it, run) })
			}
		case it.State == store.StatePaused:
		case it.Control.Revoked != 0:
			if r.State == store.RunWorking {
				e.spawnRun(it, r)
			}
		default:
			e.spawnRun(it, r)
		}
	}
	return nil
}

// pauseTopic stops a session at work when its iteration is paused at once. Its turn ends stopped, which leaves the
// run to be told to carry on once the iteration is resumed.
func (e *Engine) pauseTopic(ctx context.Context, it store.Iteration, r store.Run) error {
	res, err := e.gw.ControlTopic(ctx, sdk.ControlTopicParams{OperationID: fmt.Sprintf("pause:%s:%d", r.ID, it.Control.PausedAt), TopicID: r.TopicID,
		Action: sdk.TopicControlActionPause, Reason: "the iteration was paused"})
	if err != nil && rpcReason(err) != "forbidden" {
		return err
	}
	if err != nil {
		return e.heldInTopic(ctx, r.ID, sdk.NewRPCError(sdk.ErrCodePermissionDenied, err.Error(), mustJSON(map[string]string{"controlStatus": string(sdk.TopicControlStatusTakenOver)})))
	}
	return e.st.Tx(ctx, func(tx *store.Tx) error {
		cur, err := tx.Run(ctx, r.ID)
		if err != nil || cur.EndedAt != 0 || cur.Result.Paused {
			return err
		}
		from := cur.State
		cur.Result.Paused = true
		_, rerr := tx.Record(ctx, store.HistoryEntry{IID: it.ID, Task: r.Task, EventKey: fmt.Sprintf("paused:%s:%d", r.ID, it.Control.PausedAt), Actor: "plugin",
			Kind: "session_paused", Detail: mustJSON(map[string]any{"run": r.ID, "topic": r.TopicID, "stopped": res.Stopped, "background": res.BackgroundStopped})})
		if rerr != nil {
			return rerr
		}
		return tx.SaveRun(ctx, cur, from)
	})
}

// resumeTopic lets a session paused by the plugin take work again.
func (e *Engine) resumeTopic(ctx context.Context, it store.Iteration, r store.Run) error {
	_, err := e.gw.ControlTopic(ctx, sdk.ControlTopicParams{OperationID: fmt.Sprintf("resume:%s:%d", r.ID, r.Result.Sends), TopicID: r.TopicID,
		Action: sdk.TopicControlActionResume, Reason: "the iteration goes on"})
	if err != nil && rpcReason(err) != "forbidden" {
		return err
	}
	return e.update(ctx, r.ID, r.State, func(tx *store.Tx, cur *store.Run) error {
		cur.Result.Paused = false
		if err != nil && cur.Task != "" {
			return hold(ctx, tx, it.ID, cur.Task, &store.Hold{By: store.ActorRef{Kind: string(ActorHuman), ID: "topic"}, Via: HoldViaTopic,
				Status: string(sdk.TopicControlStatusPaused), At: tx.Now()})
		}
		return nil
	})
}

func (e *Engine) spawnRun(it store.Iteration, r store.Run) {
	if r.State == store.RunWorking && !e.dueForCheck(r.ID) {
		return
	}
	key := "run:" + r.ID
	e.spawn(it.ID, key, func(ctx context.Context) error {
		err := e.stepRun(ctx, r.ID)
		switch {
		case err == nil, errors.Is(err, errRevoked):
			return err
		case rpcReason(err) == "control_blocked":
			return e.heldInTopic(ctx, r.ID, err)
		case rpcReason(err) == "grant_revoked":
			return err
		case permanent(err) && (!gitRefused(err) || e.failuresOf(key) >= gitRetries):
			return e.failRun(ctx, r.ID, err)
		}
		return err
	})
}

// gitRetries is how often git saying no is tried again before a person is asked: a lock someone else held
// goes away by itself, and nothing here removes it.
const gitRetries = 3

func gitRefused(err error) bool {
	_, ok := gitops.IsFailed(err)
	return ok
}

func (e *Engine) failuresOf(key string) int {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.failures[key]
}

func (e *Engine) dueForCheck(runID string) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	last, ok := e.checked[runID]
	return !ok || e.now().Sub(last) >= e.every
}

func (e *Engine) markChecked(runID string) {
	e.mu.Lock()
	e.checked[runID] = e.now()
	e.mu.Unlock()
}

func (e *Engine) stepRun(ctx context.Context, runID string) error {
	var run store.Run
	var it store.Iteration
	if err := e.st.Tx(ctx, func(tx *store.Tx) error {
		var err error
		if run, err = tx.Run(ctx, runID); err != nil {
			return err
		}
		it, err = tx.Iteration(ctx, run.IID)
		return err
	}); err != nil {
		return err
	}
	if run.EndedAt != 0 {
		return nil
	}
	if run.Result.Paused && it.State != store.StatePaused {
		return e.resumeTopic(ctx, it, run)
	}
	if run.Result.Recheck {
		return e.recheck(ctx, run)
	}
	switch run.State {
	case store.RunPreparing:
		return e.prepare(ctx, it, run)
	case store.RunOpening:
		return e.open(ctx, it, run)
	case store.RunSending:
		return e.send(ctx, it, run)
	case store.RunWorking:
		return e.check(ctx, run)
	case store.RunCollecting:
		return e.collect(ctx, it, run)
	}
	return nil
}

// update changes a run as it is in the store now, provided it is still in state from, together with whatever
// else has to change with it.
func (e *Engine) update(ctx context.Context, runID, from string, change func(tx *store.Tx, run *store.Run) error) error {
	return e.st.Tx(ctx, func(tx *store.Tx) error {
		run, err := tx.Run(ctx, runID)
		if err != nil {
			return err
		}
		if run.State != from || run.EndedAt != 0 {
			return fmt.Errorf("run %s moved on from %s meanwhile", runID, from)
		}
		if err := change(tx, &run); err != nil {
			return err
		}
		return tx.SaveRun(ctx, run, from)
	})
}

// turnFailed is a turn the agent ended in failure: tried again by itself a few times, it is not the task's fault.
type turnFailed struct{ msg string }

func (t *turnFailed) Error() string { return t.msg }

// failRetries is how many runs of one role in a row may fail on a turn that failed before the task waits for
// someone; retryDelay is how long it waits before each try, times the failures so far.
const (
	failRetries = 3
	retryDelay  = 15 * time.Second
)

// failRun ends a run that cannot go on. A turn that failed is tried again by itself after a while, up to failRetries
// runs in a row; anything else, or one failure too many, waits for someone.
func (e *Engine) failRun(ctx context.Context, runID string, cause error) error {
	return e.st.Tx(ctx, func(tx *store.Tx) error {
		run, err := tx.Run(ctx, runID)
		if err != nil || run.EndedAt != 0 {
			return err
		}
		from := run.State
		run.State, run.EndedAt, run.Result.Error = store.RunFailed, tx.Now(), errText(cause)
		if err := tx.SaveRun(ctx, run, from); err != nil {
			return err
		}
		reason, detail := WaitRunFailed, errText(cause)
		var b *blocked
		if errors.As(cause, &b) {
			reason, detail = b.reason, b.detail
		}
		if run.Task != "" {
			u := store.TaskUpdate{Wait: &reason, Detail: &detail}
			var tf *turnFailed
			if errors.As(cause, &tf) {
				n, err := failedInARow(ctx, tx, run)
				if err != nil {
					return err
				}
				if n < failRetries {
					wake := tx.Now() + int64(n)*retryDelay.Milliseconds()
					u = store.TaskUpdate{WakeAt: &wake}
				}
			}
			if err := tx.UpdateTask(ctx, run.IID, run.Task, u); err != nil {
				return err
			}
		}
		_, err = tx.Record(ctx, store.HistoryEntry{IID: run.IID, Task: run.Task, EventKey: "failed:" + run.ID, Actor: "plugin", Kind: "run_failed",
			Detail: mustJSON(map[string]string{"run": run.ID, "state": from, "error": errText(cause)})})
		return err
	})
}

// failedInARow counts the task's latest runs of the run's role that failed, newest first; a review counts only those
// for the version it looked at.
func failedInARow(ctx context.Context, tx *store.Tx, run store.Run) (int, error) {
	runs, err := tx.TaskRuns(ctx, run.IID, run.Task)
	if err != nil {
		return 0, err
	}
	n := 0
	for i := len(runs) - 1; i >= 0; i-- {
		r := runs[i]
		if r.Role != run.Role || (r.Role == store.RoleReview && r.Input.OutputRev != run.Input.OutputRev) {
			continue
		}
		if r.State != store.RunFailed || r.Result.Stopped != "" {
			break
		}
		n++
	}
	return n, nil
}

// stopRun ends a run whose turn somebody stopped, not the plugin: nothing is tried again until someone says so.
func (e *Engine) stopRun(ctx context.Context, runID, cause string) error {
	return e.st.Tx(ctx, func(tx *store.Tx) error {
		run, err := tx.Run(ctx, runID)
		if err != nil || run.EndedAt != 0 {
			return err
		}
		from := run.State
		run.State, run.EndedAt, run.Result.Stopped, run.Result.Error = store.RunFailed, tx.Now(), cause, "the turn was stopped"
		if err := tx.SaveRun(ctx, run, from); err != nil {
			return err
		}
		if run.Task != "" {
			if err := tx.UpdateTask(ctx, run.IID, run.Task, store.TaskUpdate{Wait: str(WaitRunStopped),
				Args: map[string]any{"cause": cause, "run": run.ID, "topic": run.TopicID}}); err != nil {
				return err
			}
		}
		_, err = tx.Record(ctx, store.HistoryEntry{IID: run.IID, Task: run.Task, EventKey: "stopped:" + run.ID, Actor: "plugin", Kind: "run_stopped",
			Detail: mustJSON(map[string]string{"run": run.ID, "cause": cause})})
		return err
	})
}

// heldInTopic takes the gateway refusing to send because a person paused or took over the topic as what it is: the
// task is theirs until they let it go there.
func (e *Engine) heldInTopic(ctx context.Context, runID string, cause error) error {
	var data struct {
		ControlStatus string `json:"controlStatus"`
	}
	var rpc *sdk.RPCError
	if errors.As(cause, &rpc) && len(rpc.Data) > 0 {
		_ = json.Unmarshal(rpc.Data, &data)
	}
	run, err := e.st.Run(ctx, runID)
	if err != nil {
		return err
	}
	switch sdk.TopicControlStatus(data.ControlStatus) {
	case sdk.TopicControlStatusPaused, sdk.TopicControlStatusTakenOver:
	case sdk.TopicControlStatusTerminated:
		return e.st.Tx(ctx, func(tx *store.Tx) error {
			t, err := tx.Task(ctx, run.IID, run.Task)
			if err != nil {
				return err
			}
			return e.topicEnded(ctx, tx, run, t)
		})
	default:
		return cause
	}
	return e.st.Tx(ctx, func(tx *store.Tx) error {
		t, err := tx.Task(ctx, run.IID, run.Task)
		if err != nil || t.Held != nil {
			return err
		}
		return hold(ctx, tx, run.IID, run.Task, &store.Hold{By: store.ActorRef{Kind: string(ActorHuman), ID: "topic"}, Via: HoldViaTopic,
			Status: data.ControlStatus, At: tx.Now()})
	})
}

// recheck looks at the topic of a run whose task was handed back: what the person did there since the run began is
// what is taken in, and a session at work is waited for. With nothing done there, the run goes on as it was.
func (e *Engine) recheck(ctx context.Context, run store.Run) error {
	var lt *sdk.TopicTurnRecord
	busy := false
	if run.TopicID != "" {
		got, err := e.gw.GetTopic(ctx, sdk.GetTopicParams{TopicID: run.TopicID})
		if err != nil {
			return err
		}
		lt, busy = got.LatestTurn, got.Topic.Busy
		if lt != nil && got.Topic.BackgroundTasks != nil {
			lt.BackgroundTasks = got.Topic.BackgroundTasks
		}
	}
	e.markChecked(run.ID)
	return e.update(ctx, run.ID, run.State, func(_ *store.Tx, r *store.Run) error {
		r.Result.Recheck = false
		if lt == nil || lt.StartedAt < r.StartedAt || r.State == store.RunPreparing || r.State == store.RunOpening {
			return nil
		}
		fact := store.TurnFact{TurnID: lt.TurnID, TurnSeq: lt.TurnSeq, Status: string(lt.Status), Background: lt.BackgroundTasks, StartedAt: lt.StartedAt,
			EndedAt: lt.EndedAt, Error: firstNonEmpty(lt.Error, lt.FailureReason, lt.Refused)}
		r.TurnID, r.TurnSeq, r.Result.Resume = lt.TurnID, lt.TurnSeq, false
		if r.SentAt == 0 {
			r.SentAt = lt.StartedAt
		}
		r.State = store.RunWorking
		if !busy && settled(&fact) {
			r.Result.Last, r.State = &fact, store.RunCollecting
		}
		return nil
	})
}

func worktreeRel(iid, task string) string { return ".worktrees/iter-" + iid + "-" + task }

func reviewRel(iid, task string, rev int) string {
	return fmt.Sprintf(".worktrees/iter-%s-%s-v%d", iid, task, rev)
}

// notesRel is where the plugin writes what a session is to read but is too long for its message: beside the
// worktrees, outside every one of them, so no task's output takes it in.
func notesRel(iid, name string) string { return ".worktrees/iter-" + iid + "-notes/" + name }

// prepare gets a run's place ready. An executor's first run gets a worktree of its own from the target branch as it
// is now, or from the fallback branch when a prerequisite is only there; a later one goes on where the earlier one
// worked. A reviewer gets a detached checkout of the version it looks at.
func (e *Engine) prepare(ctx context.Context, it store.Iteration, run store.Run) error {
	if it.Config.Workspace != WorkspaceWorktree {
		return e.preparePlace(ctx, it, run)
	}
	lock := e.repoLock(it.Config.Host, it.Config.Root)
	lock.Lock()
	defer lock.Unlock()
	h, err := gitops.Repo{WS: e.gw, Host: it.Config.Host, Root: it.Config.Root, GrantID: it.GrantID}.Open(ctx)
	if err != nil {
		return err
	}
	defer h.Close()
	if run.Role == store.RoleReview {
		return e.prepareReview(ctx, h, it, run)
	}
	in := run.Input
	if in.BaseOID == "" {
		inputs, err := e.inputsFor(ctx, h, it, run.Task)
		if err != nil {
			return err
		}
		base, from, err := e.baseFor(ctx, h, it, inputs)
		if err != nil {
			return err
		}
		in.BaseOID, in.BaseFrom, in.Inputs = base, from, inputs
		in.Worktree, in.Branch = worktreeRel(it.ID, run.Task), BranchPrefix(it.ID)+run.Task
		in.Cwd = path.Join(h.Root(), in.Worktree)
		if err := e.update(ctx, run.ID, run.State, func(_ *store.Tx, r *store.Run) error { r.Input = in; return nil }); err != nil {
			return err
		}
		whole, err := e.ownWorktree(ctx, h, in)
		if err != nil {
			return err
		}
		if !whole {
			if err := h.AddWorktree(ctx, in.Worktree, in.Branch, in.BaseOID); err != nil {
				return err
			}
		}
	} else if err := e.reopenWorktree(ctx, h, in); err != nil {
		return err
	}
	return e.update(ctx, run.ID, run.State, func(tx *store.Tx, r *store.Run) error {
		r.State = store.RunOpening
		_, err := tx.Record(ctx, store.HistoryEntry{IID: it.ID, Task: run.Task, EventKey: "worktree:" + run.ID, Actor: "plugin", Kind: "worktree",
			Detail: mustJSON(map[string]string{"path": in.Worktree, "branch": in.Branch, "base": in.BaseOID, "from": in.BaseFrom})})
		return err
	})
}

// reopenWorktree makes sure a task that goes on has its worktree. One that was cleaned away is made again on the
// task's branch at the commit the branch is at; the gateway lets a branch be checked out only as it is made.
func (e *Engine) reopenWorktree(ctx context.Context, h *gitops.Handle, in store.RunInput) error {
	wts, err := h.Worktrees(ctx)
	if err != nil {
		return err
	}
	for _, wt := range wts {
		if wt.Path == in.Cwd {
			if wt.Branch != in.Branch {
				return &gitops.Failed{Args: []string{"worktree", "list"}, Stderr: fmt.Sprintf("%s is on %q now, not %s; it is left as it is", in.Worktree, wt.Branch, in.Branch)}
			}
			return nil
		}
		if wt.Branch == in.Branch {
			return &gitops.Failed{Args: []string{"worktree", "list"}, Stderr: fmt.Sprintf("%s is checked out at %s; it is left as it is", in.Branch, wt.Path)}
		}
	}
	at, err := h.RefOID(ctx, "refs/heads/"+in.Branch)
	if err != nil {
		return err
	}
	if at == "" {
		at = in.BaseOID
	} else if err := h.DeleteBranch(ctx, in.Branch); err != nil {
		return err
	}
	e.logf("%s was gone; making it again at %s", in.Worktree, short(at))
	return h.AddWorktree(ctx, in.Worktree, in.Branch, at)
}

func (e *Engine) prepareReview(ctx context.Context, h *gitops.Handle, it store.Iteration, run store.Run) error {
	in := run.Input
	if in.Head != "" {
		in.Worktree = reviewRel(it.ID, run.Task, in.OutputRev)
		in.Cwd = path.Join(h.Root(), in.Worktree)
		there, err := h.Exists(ctx, in.Worktree)
		if err != nil {
			return err
		}
		if !there {
			if err := h.AddDetached(ctx, in.Worktree, in.Head); err != nil {
				return err
			}
		}
	}
	return e.update(ctx, run.ID, run.State, func(tx *store.Tx, r *store.Run) error {
		r.Input, r.State = in, store.RunOpening
		_, err := tx.Record(ctx, store.HistoryEntry{IID: it.ID, Task: run.Task, EventKey: "checkout:" + run.ID, Actor: "plugin", Kind: "review_checkout",
			Detail: mustJSON(map[string]any{"path": in.Worktree, "head": in.Head, "rev": in.OutputRev})})
		return err
	})
}

// ownWorktree looks at what is at the task's worktree path before any session has worked there. A whole one, on
// the task's branch at the base with nothing changed, is used. One that a cut-off "worktree add" left half made is
// taken down with its branch, both the plugin's own and holding no work, so it can be made again. Anything else is
// left as it is and reported.
func (e *Engine) ownWorktree(ctx context.Context, h *gitops.Handle, in store.RunInput) (bool, error) {
	wts, err := h.Worktrees(ctx)
	if err != nil {
		return false, err
	}
	for _, wt := range wts {
		if wt.Path != in.Cwd {
			continue
		}
		if wt.Branch != in.Branch || wt.Head != in.BaseOID {
			return false, &gitops.Failed{Args: []string{"worktree", "list"},
				Stderr: fmt.Sprintf("%s is already a worktree on %q at %s, not this task's new one; it is left as it is", in.Worktree, wt.Branch, short(wt.Head))}
		}
		if dirty, err := h.Status(ctx, in.Worktree); err == nil && len(dirty) == 0 {
			return true, nil
		}
		e.logf("%s was left half made; making it again", in.Worktree)
		if err := h.RemoveWorktree(ctx, in.Worktree, true); err != nil {
			return false, err
		}
		break
	}
	if oid, err := h.RefOID(ctx, "refs/heads/"+in.Branch); err != nil {
		return false, err
	} else if oid != "" {
		if oid != in.BaseOID {
			return false, &gitops.Failed{Args: []string{"branch"}, Stderr: fmt.Sprintf("branch %s is at %s, not at the base %s; it is left as it is", in.Branch, short(oid), short(in.BaseOID))}
		}
		if _, err := h.Run(ctx, "", "branch", "-D", in.Branch); err != nil {
			return false, err
		}
	}
	return false, nil
}

// open opens the task's work session without a prompt; the gateway's ledger and the topic key make a repeat
// return the same session.
func (e *Engine) open(ctx context.Context, it store.Iteration, run store.Run) error {
	task, err := e.st.Task(ctx, it.ID, run.Task)
	if err != nil {
		return err
	}
	if _, err := e.grantLive(ctx, it); err != nil {
		return err
	}
	c := run.Input.Candidate
	res, err := e.gw.OpenWorkSession(ctx, sdk.OpenWorkSessionParams{
		OperationID: "open:" + run.ID, Key: run.TopicKey, AgentID: c.Agent, Title: clip(it.Config.Title+" · "+task.Spec.Title, 120),
		Cwd: it.Config.Root, Model: c.Model, Effort: c.Effort, GrantID: it.GrantID, ScopeID: it.ID, Purpose: run.Input.Purpose, Host: c.Host,
		Tools: run.Input.Tools,
	})
	if err != nil && rpcReason(err) == "operation_conflict" {
		got, gerr := e.gw.GetTopic(ctx, sdk.GetTopicParams{Key: run.TopicKey})
		if gerr != nil {
			return errors.Join(err, gerr)
		}
		res.Topic = got.Topic
	} else if err != nil {
		return err
	}
	return e.update(ctx, run.ID, run.State, func(tx *store.Tx, r *store.Run) error {
		r.TopicID, r.State = res.Topic.TopicID, store.RunSending
		_, err := tx.Record(ctx, store.HistoryEntry{IID: it.ID, Task: run.Task, EventKey: "opened:" + run.ID, Actor: "plugin", Kind: "session",
			Detail: mustJSON(map[string]any{"topicId": res.Topic.TopicID, "agent": c.Agent, "created": res.Created})})
		return err
	})
}

// send hands the task to the session. The operation id is the run's own: sent again after a restart, the gateway
// answers with the turn it already started. A message too long to send is written beside the worktrees, and the
// session is told where.
func (e *Engine) send(ctx context.Context, it store.Iteration, run store.Run) error {
	if _, err := e.grantLive(ctx, it); err != nil {
		return err
	}
	text, err := e.message(ctx, it, run)
	if err != nil {
		return err
	}
	op := "send:" + run.ID
	if run.Result.Sends > 0 {
		op = fmt.Sprintf("send:%s:%d", run.ID, run.Result.Sends)
	}
	c := run.Input.Candidate
	res, err := e.gw.SendTopicMessage(ctx, sdk.SendTopicMessageParams{
		OperationID: op, TopicID: run.TopicID, Text: text, AgentID: c.Agent, Model: c.Model, Effort: c.Effort,
		GrantID: it.GrantID, ScopeID: it.ID, Purpose: run.Input.Purpose,
	})
	if err != nil {
		return err
	}
	return e.update(ctx, run.ID, run.State, func(tx *store.Tx, r *store.Run) error {
		resumed := r.Result.Resume
		r.TurnID, r.SentAt, r.State = res.TurnID, tx.Now(), store.RunWorking
		r.Result.Sends, r.Result.Resume = r.Result.Sends+1, false
		if resumed {
			r.TurnSeq = 0
		}
		if last := r.Result.Last; last != nil && last.TurnID == res.TurnID {
			if r.TurnSeq == 0 {
				r.TurnSeq = last.TurnSeq
			}
			if settled(last) {
				r.State = store.RunCollecting
			}
		} else if last != nil && (resumed || !belongs(*r, *last)) {
			r.Result.Last = nil
		} else if last != nil && settled(last) {
			r.State = store.RunCollecting
		}
		_, err := tx.Record(ctx, store.HistoryEntry{IID: it.ID, Task: run.Task, EventKey: op, Actor: "plugin", Kind: "sent",
			Detail: mustJSON(map[string]any{"run": run.ID, "turnId": res.TurnID, "brief": r.Input.Brief, "resume": resumed})})
		return err
	})
}

// message is what the run's session is sent, as it is to go: whole, or a pointer to where it was written.
func (e *Engine) message(ctx context.Context, it store.Iteration, run store.Run) (string, error) {
	task, err := e.st.Task(ctx, it.ID, run.Task)
	if err != nil {
		return "", err
	}
	var text string
	switch {
	case run.Role == store.RoleReview:
		out, err := e.st.Output(ctx, it.ID, run.Task, run.Input.OutputRev)
		if err != nil {
			return "", err
		}
		body, err := e.st.OutputBody(ctx, it.ID, run.Task, run.Input.OutputRev)
		if err != nil {
			return "", err
		}
		text = ReviewBrief(it, task, run, out, body)
	case run.Result.Resume:
		text = ResumeNote()
	case run.Input.Return != nil:
		text = ReworkBrief(it, task, run)
	default:
		text = Brief(it, task, run)
	}
	if units(text) <= maxPromptUnits {
		return text, nil
	}
	rel := notesRel(it.ID, run.ID+".md")
	h, err := gitops.Repo{WS: e.gw, Host: it.Config.Host, Root: it.Config.Root, GrantID: it.GrantID}.Open(ctx)
	if err != nil {
		return "", err
	}
	defer h.Close()
	n, err := h.WriteNote(ctx, rel, text)
	if err != nil {
		return "", err
	}
	where := path.Join(h.Root(), rel)
	if err := e.update(ctx, run.ID, run.State, func(_ *store.Tx, r *store.Run) error { r.Input.Brief = where; return nil }); err != nil {
		return "", err
	}
	note := fmt.Sprintf("%s\n\nThis task's message is %d characters, more than one message carries; it is written in full in %s. Read it there first.",
		strings.TrimSpace(task.Spec.Title), len([]rune(text)), where)
	if n < len(text) {
		note += fmt.Sprintf(" Only its first %d of %d bytes fit in the file.", n, len(text))
	}
	return note, nil
}

func units(s string) int { return len(utf16.Encode([]rune(s))) }

func settled(f *store.TurnFact) bool {
	if f == nil || f.Status == string(sdk.TopicTurnStatusRunning) || f.Status == "" {
		return false
	}
	return f.Background == nil || *f.Background == 0
}

// belongs tells whether a turn of the run's topic is the run's own: the one it started, or one after it.
func belongs(run store.Run, f store.TurnFact) bool {
	switch {
	case run.TurnID != "" && f.TurnID == run.TurnID:
		return true
	case run.TurnSeq > 0 && f.TurnSeq > 0:
		return f.TurnSeq >= run.TurnSeq
	case run.SentAt > 0 && f.StartedAt > 0:
		return f.StartedAt >= run.SentAt-sendSlackMs
	case f.StartedAt > 0:
		return f.StartedAt >= run.StartedAt
	}
	return false
}

const sendSlackMs = 5000

// TurnEnded takes a topic.turn.ended fact for one of the plugin's topics. A repeat of the same event does nothing.
func (e *Engine) TurnEnded(ctx context.Context, eventID string, turn sdk.TopicTurnRecord) error {
	fact := store.TurnFact{TurnID: turn.TurnID, TurnSeq: turn.TurnSeq, Status: string(turn.Status), Background: turn.BackgroundTasks,
		StartedAt: turn.StartedAt, EndedAt: turn.EndedAt, Error: firstNonEmpty(turn.Error, turn.FailureReason, turn.Refused)}
	return e.noteTurn(ctx, "evt:"+eventID, turn.TopicID, fact)
}

func (e *Engine) noteTurn(ctx context.Context, key, topicID string, fact store.TurnFact) error {
	runs, err := e.st.RunsByTopic(ctx, topicID)
	if err != nil || len(runs) == 0 {
		return err
	}
	run := runs[len(runs)-1]
	noted := false
	err = e.st.Tx(ctx, func(tx *store.Tx) error {
		r, err := tx.Run(ctx, run.ID)
		if err != nil || r.EndedAt != 0 || (r.State != store.RunSending && r.State != store.RunWorking) || !belongs(r, fact) {
			return err
		}
		it, err := tx.Iteration(ctx, r.IID)
		if err != nil {
			return err
		}
		held := false
		if r.Task != "" {
			t, err := tx.Task(ctx, r.IID, r.Task)
			if err != nil {
				return err
			}
			held = t.Held != nil
		}
		if last := r.Result.Last; last != nil && last.TurnSeq > fact.TurnSeq && fact.TurnSeq > 0 {
			return nil
		}
		if ok, err := tx.Record(ctx, store.HistoryEntry{IID: r.IID, Task: r.Task, EventKey: key, Actor: "gateway", Kind: "turn_ended",
			Detail: mustJSON(map[string]any{"run": r.ID, "turn": fact})}); err != nil || !ok {
			return err
		}
		from := r.State
		r.Result.Last = &fact
		if r.Result.FirstSeq == 0 {
			r.Result.FirstSeq = fact.TurnSeq
		}
		if r.TurnSeq == 0 && r.TurnID != "" && fact.TurnID == r.TurnID {
			r.TurnSeq = fact.TurnSeq
		}
		cut := fact.Status == string(sdk.TopicTurnStatusStopped) && r.State == store.RunWorking &&
			(r.Result.Paused || (it.State == store.StatePaused && it.Control.PauseNow))
		switch {
		case held:
		case cut:
			r.State, r.Result.Resume = store.RunSending, true
		case r.State == store.RunWorking && settled(&fact):
			r.State = store.RunCollecting
		}
		noted = true
		return tx.SaveRun(ctx, r, from)
	})
	if err == nil && noted {
		e.Wake(run.IID)
	}
	return err
}

// check asks the gateway about a working session no event has settled: after a restart, a gap, or a long quiet.
func (e *Engine) check(ctx context.Context, run store.Run) error {
	e.markChecked(run.ID)
	got, err := e.gw.GetTopic(ctx, sdk.GetTopicParams{TopicID: run.TopicID})
	if err != nil {
		return err
	}
	lt := got.LatestTurn
	if lt == nil || got.Topic.Busy || lt.Status == sdk.TopicTurnStatusRunning {
		return nil
	}
	bg := lt.BackgroundTasks
	if got.Topic.BackgroundTasks != nil {
		bg = got.Topic.BackgroundTasks
	}
	fact := store.TurnFact{TurnID: lt.TurnID, TurnSeq: lt.TurnSeq, Status: string(lt.Status), Background: bg, StartedAt: lt.StartedAt,
		EndedAt: lt.EndedAt, Error: firstNonEmpty(lt.Error, lt.FailureReason, lt.Refused)}
	return e.noteTurn(ctx, fmt.Sprintf("check:%s:%d:%s", run.ID, lt.TurnSeq, lt.TurnID), run.TopicID, fact)
}

func firstNonEmpty(s ...string) string {
	for _, v := range s {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}

func clip(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n-1]) + "…"
}
