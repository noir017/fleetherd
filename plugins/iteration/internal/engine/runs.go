package engine

import (
	"context"
	"errors"
	"fmt"
	"path"
	"strings"
	"unicode/utf16"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/gitops"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

const (
	WaitRunFailed     = "run_failed"
	WaitNeedsDecision = "needs_decision"
	WaitHumanAccept   = "human_accept"
	WaitMergeBlocked  = "merge_blocked"
	WaitMergeConflict = "merge_conflict"
	WaitWorkspace     = "workspace"
)

const maxPromptUnits = 65536

func occupies(state string) bool {
	switch state {
	case store.RunCollected, store.RunFailed, store.RunCancelled:
		return false
	}
	return true
}

// dispatch fills free slots with ready tasks. Each pick is a run row written in the same transaction that counted
// the slots, so a pass that runs again cannot hand the same task out twice.
func (e *Engine) dispatch(ctx context.Context, it store.Iteration) error {
	if len(it.Config.Workers) == 0 {
		return nil
	}
	var started []store.Run
	err := e.st.Tx(ctx, func(tx *store.Tx) error {
		active, err := tx.ActiveRuns(ctx, it.ID)
		if err != nil {
			return err
		}
		used := 0
		for _, r := range active {
			if r.Task != "" && occupies(r.State) {
				used++
			}
		}
		free := max(it.Config.Concurrency, 1) - used
		if free <= 0 {
			return nil
		}
		ready, err := tx.ReadyToWork(ctx, it.ID)
		if err != nil {
			return err
		}
		for _, t := range ready {
			if free == 0 {
				break
			}
			n, err := tx.CountRuns(ctx, it.ID, t.ID, store.RoleWork)
			if err != nil {
				return err
			}
			cand := it.Config.Workers[0]
			run := store.Run{
				ID: fmt.Sprintf("%s.%s.w%d", it.ID, t.ID, n+1), IID: it.ID, Task: t.ID, Role: store.RoleWork, Agent: cand.Agent,
				TopicKey: fmt.Sprintf("iter:%s:%s:work", it.ID, t.ID), State: store.RunPreparing, StartedAt: tx.Now(),
				Input: store.RunInput{SpecRev: t.SpecRev, Purpose: store.RoleWork, Candidate: cand, Host: it.Config.Host},
			}
			if err := tx.InsertRun(ctx, run); err != nil {
				return err
			}
			if _, err := tx.Record(ctx, store.HistoryEntry{IID: it.ID, Task: t.ID, EventKey: "run:" + run.ID, Actor: "plugin", Kind: "dispatched",
				Detail: mustJSON(map[string]string{"run": run.ID, "agent": cand.Agent})}); err != nil {
				return err
			}
			started = append(started, run)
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
	return nil
}

// stepRuns moves every unfinished run on by what it needs next.
func (e *Engine) stepRuns(ctx context.Context, it store.Iteration) error {
	runs, err := e.st.ActiveRuns(ctx, it.ID)
	if err != nil {
		return err
	}
	for _, r := range runs {
		e.spawnRun(it, r)
	}
	return nil
}

func (e *Engine) spawnRun(it store.Iteration, r store.Run) {
	if r.State == store.RunWorking && !e.dueForCheck(r.ID) {
		return
	}
	key := "run:" + r.ID
	e.spawn(it.ID, key, func(ctx context.Context) error {
		err := e.stepRun(ctx, r.ID)
		if err != nil && permanent(err) && (!gitRefused(err) || e.failuresOf(key) >= gitRetries) {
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
		if run.Task != "" {
			if err := tx.UpdateTask(ctx, run.IID, run.Task, store.TaskUpdate{Wait: str(WaitRunFailed), Detail: str(errText(cause))}); err != nil {
				return err
			}
		}
		_, err = tx.Record(ctx, store.HistoryEntry{IID: run.IID, Task: run.Task, EventKey: "failed:" + run.ID, Actor: "plugin", Kind: "run_failed",
			Detail: mustJSON(map[string]string{"run": run.ID, "state": from, "error": errText(cause)})})
		return err
	})
}

func worktreeRel(iid, task string) string { return ".worktrees/iter-" + iid + "-" + task }

// prepare gives the task a worktree of its own in the person's repository, from the target branch as it is now.
func (e *Engine) prepare(ctx context.Context, it store.Iteration, run store.Run) error {
	if it.Config.Workspace != WorkspaceWorktree {
		return fmt.Errorf("workspace %q is not supported yet", it.Config.Workspace)
	}
	lock := e.repoLock(it.Config.Host, it.Config.Root)
	lock.Lock()
	defer lock.Unlock()
	h, err := gitops.Repo{WS: e.gw, Host: it.Config.Host, Root: it.Config.Root, GrantID: it.GrantID}.Open(ctx)
	if err != nil {
		return err
	}
	defer h.Close()
	in := run.Input
	if in.BaseOID == "" {
		base, err := h.ResolveBranch(ctx, it.Config.TargetBranch)
		if err != nil {
			return err
		}
		in.BaseOID, in.Worktree, in.Branch = base, worktreeRel(it.ID, run.Task), BranchPrefix(it.ID)+run.Task
		in.Cwd = path.Join(h.Root(), in.Worktree)
		if err := e.update(ctx, run.ID, run.State, func(_ *store.Tx, r *store.Run) error { r.Input = in; return nil }); err != nil {
			return err
		}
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
	return e.update(ctx, run.ID, run.State, func(tx *store.Tx, r *store.Run) error {
		r.State = store.RunOpening
		_, err := tx.Record(ctx, store.HistoryEntry{IID: it.ID, Task: run.Task, EventKey: "worktree:" + run.ID, Actor: "plugin", Kind: "worktree",
			Detail: mustJSON(map[string]string{"path": in.Worktree, "branch": in.Branch, "base": in.BaseOID})})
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
	c := run.Input.Candidate
	res, err := e.gw.OpenWorkSession(ctx, sdk.OpenWorkSessionParams{
		OperationID: "open:" + run.ID, Key: run.TopicKey, AgentID: c.Agent, Title: clip(it.Config.Title+" · "+task.Spec.Title, 120),
		Cwd: run.Input.Cwd, Model: c.Model, Effort: c.Effort, GrantID: it.GrantID, ScopeID: it.ID, Purpose: run.Input.Purpose, Host: c.Host,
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
// answers with the turn it already started.
func (e *Engine) send(ctx context.Context, it store.Iteration, run store.Run) error {
	task, err := e.st.Task(ctx, it.ID, run.Task)
	if err != nil {
		return err
	}
	text := Brief(it, task, run)
	if n := len(utf16.Encode([]rune(text))); n > maxPromptUnits {
		return &gitops.Failed{Code: 0, Stderr: fmt.Sprintf("the task is %d UTF-16 units long, more than the %d a message can carry", n, maxPromptUnits)}
	}
	c := run.Input.Candidate
	res, err := e.gw.SendTopicMessage(ctx, sdk.SendTopicMessageParams{
		OperationID: "send:" + run.ID, TopicID: run.TopicID, Text: text, AgentID: c.Agent, Model: c.Model, Effort: c.Effort,
		GrantID: it.GrantID, ScopeID: it.ID, Purpose: run.Input.Purpose,
	})
	if err != nil {
		return err
	}
	return e.update(ctx, run.ID, run.State, func(tx *store.Tx, r *store.Run) error {
		r.TurnID, r.SentAt, r.State = res.TurnID, tx.Now(), store.RunWorking
		if last := r.Result.Last; last != nil && belongs(*r, *last) {
			if r.TurnSeq == 0 && last.TurnID == res.TurnID {
				r.TurnSeq = last.TurnSeq
			}
			if settled(last) {
				r.State = store.RunCollecting
			}
		}
		_, err := tx.Record(ctx, store.HistoryEntry{IID: it.ID, Task: run.Task, EventKey: "sent:" + run.ID, Actor: "plugin", Kind: "sent",
			Detail: mustJSON(map[string]string{"run": run.ID, "turnId": res.TurnID})})
		return err
	})
}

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
		if r.State == store.RunWorking && settled(&fact) {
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
