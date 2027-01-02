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

// Why a task waits. Every one of them waits for someone: a person, or any agent that may do what is needed.
const (
	WaitRunFailed     = "run_failed"
	WaitNeedsDecision = "needs_decision"
	WaitHumanAccept   = "human_accept"
	WaitReviewMissing = "review_missing"
	WaitReworkLimit   = "rework_limit"
	WaitMergeBlocked  = "merge_blocked"
	WaitMergeConflict = "merge_conflict"
	WaitCheckFailed   = "check_failed"
	WaitCheckEnv      = "check_env"
	WaitCheckDenied   = "check_denied"
	WaitInputs        = "inputs_unavailable"
	// WaitAgents: every candidate for the task's next session is unavailable. It ends by itself when one is back,
	// waits for nobody and holds no slot.
	WaitAgents = "agents_unavailable"
	// WaitQuota: every candidate for the task's next session is unavailable due to quota exhaustion or cooldown.
	// Like WaitAgents, it clears automatically on recovery, enters no decision queue, and holds no slot.
	WaitQuota = "quota"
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
func (e *Engine) dispatch(ctx context.Context, it store.Iteration, inFlightOnly bool) error {
	if len(it.Config.Workers) == 0 {
		return nil
	}
	if more, err := e.mayDispatch(ctx, it.ID, inFlightOnly); err != nil || !more {
		return err
	}
	hm := e.health(ctx, it)
	var started []store.Run
	var earliestWake int64
	var waitUpdated bool
	noteWake := func(at int64) {
		if at > 0 && (earliestWake == 0 || at < earliestWake) {
			earliestWake = at
		}
	}
	err := e.st.Tx(ctx, func(tx *store.Tx) error {
		wake, updated, err := agentsBack(ctx, tx, it, hm)
		if err != nil {
			return err
		}
		noteWake(wake)
		waitUpdated = waitUpdated || updated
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
		free := slots(it.Config) - used
		if free <= 0 {
			return nil
		}
		newTaskBudget := -1
		if !inFlightOnly && it.Config.Limits != nil && it.Config.Limits.MaxTasks > 0 {
			allTasks, err := tx.Tasks(ctx, it.ID)
			if err != nil {
				return err
			}
			activeByTask := make(map[string]bool, len(active))
			for _, r := range active {
				if r.Task != "" && occupies(r.State) {
					activeByTask[r.Task] = true
				}
			}
			doneOrInFlight := 0
			for _, t := range allTasks {
				switch t.Phase {
				case store.PhaseDone:
					doneOrInFlight++
				case store.PhaseSkipped, store.PhaseCancelled:
				default:
					if activeByTask[t.ID] || t.OutputRev > 0 {
						doneOrInFlight++
					}
				}
			}
			newTaskBudget = max(it.Config.Limits.MaxTasks-doneOrInFlight, 0)
		}
		ready, err := tx.Ready(ctx, it.ID)
		if err != nil {
			return err
		}
		for _, t := range ready {
			if free == 0 {
				break
			}
			if inFlightOnly && t.Phase != store.PhaseReview {
				continue
			}
			isNewWork := t.Phase == store.PhaseWork && t.OutputRev == 0
			if isNewWork && newTaskBudget == 0 {
				continue
			}
			run, wakeAt, err := planRun(ctx, tx, it, t, hm)
			if err != nil {
				return err
			}
			noteWake(wakeAt)
			if run == nil {
				waitUpdated = true
				continue
			}
			if err := tx.InsertRun(ctx, *run); err != nil {
				return err
			}
			detail := map[string]any{"run": run.ID, "role": run.Role, "agent": run.Agent, "rev": run.Input.OutputRev}
			if run.Input.Candidate.Model != "" {
				detail["model"] = run.Input.Candidate.Model
			}
			if _, err := tx.Record(ctx, store.HistoryEntry{IID: it.ID, Task: t.ID, EventKey: "run:" + run.ID, Actor: "plugin", Kind: "dispatched",
				Detail: mustJSON(detail)}); err != nil {
				return err
			}
			started = append(started, *run)
			free--
			if isNewWork && newTaskBudget > 0 {
				newTaskBudget--
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	if earliestWake > 0 {
		e.armWake(it.ID, earliestWake)
	}
	if len(started) > 0 || waitUpdated {
		e.changed(it.ID)
	}
	if len(started) > 0 {
		for _, r := range started {
			e.spawnRun(it, r)
		}
	}
	return nil
}

// slots is how many tasks may have a session at once: one at a time in a folder.
func slots(c store.Config) int {
	if c.Workspace == WorkspaceDir {
		return 1
	}
	return max(c.Concurrency, 1)
}

// mayDispatch says whether there is anything a pass could start: a ready task, or one waiting for its candidates.
func (e *Engine) mayDispatch(ctx context.Context, iid string, inFlightOnly bool) (bool, error) {
	more := false
	err := e.st.Tx(ctx, func(tx *store.Tx) error {
		ready, err := tx.Ready(ctx, iid)
		if err != nil {
			return err
		}
		for _, t := range ready {
			if !inFlightOnly || t.Phase == store.PhaseReview {
				more = true
				return nil
			}
		}
		tasks, err := tx.Tasks(ctx, iid)
		for _, t := range tasks {
			if isAgentWait(t.WaitReason) && (!inFlightOnly || t.Phase == store.PhaseReview) {
				more = true
			}
		}
		return err
	})
	return more, err
}

// candidates are who may take a task's sessions of a role, in the person's order.
func candidates(c store.Config, role string) []store.Candidate {
	if role == store.RoleReview && len(c.Reviewers) > 0 {
		return c.Reviewers
	}
	return c.Workers
}

// workCandidates resolves the ordered worker candidates for a single task: a task-pinned agent restricts execution
// to that candidate (inheriting its host/model/effort from iteration workers); a task-level model override applies
// to every returned candidate while preserving order and fallback.
func workCandidates(c store.Config, t store.Task) []store.Candidate {
	var list []store.Candidate
	if agent := strings.TrimSpace(t.Spec.Agent); agent != "" {
		found := false
		for _, w := range c.Workers {
			if w.Agent == agent {
				list = append(list, w)
				found = true
				break
			}
		}
		if !found {
			list = append(list, store.Candidate{Agent: agent, Host: c.Host})
		}
	} else {
		list = append(list, c.Workers...)
	}
	if model := strings.TrimSpace(t.Spec.Model); model != "" {
		for i := range list {
			list[i].Model = model
		}
	}
	return list
}

func taskCandidates(c store.Config, t store.Task, role string) []store.Candidate {
	if role == store.RoleReview {
		return candidates(c, role)
	}
	return workCandidates(c, t)
}

// agentsBack lets the tasks that waited for their candidates be picked again once one of them is available,
// and keeps recovery timestamps fresh for those still waiting.
func agentsBack(ctx context.Context, tx *store.Tx, it store.Iteration, hm healthMap) (int64, bool, error) {
	tasks, err := tx.Tasks(ctx, it.ID)
	if err != nil {
		return 0, false, err
	}
	var earliest int64
	updated := false
	for _, t := range tasks {
		if store.IsFinishedPhase(t.Phase) || !isAgentWait(t.WaitReason) {
			continue
		}
		role := store.RoleWork
		if t.Phase == store.PhaseReview {
			role = store.RoleReview
		}
		cands := taskCandidates(it.Config, t, role)
		anyUp := false
		for _, c := range cands {
			if !hm.isDown(c.Agent) {
				anyUp = true
				if err := tx.UpdateTask(ctx, it.ID, t.ID, store.TaskUpdate{Wait: str("")}); err != nil {
					return 0, false, err
				}
				updated = true
				break
			}
		}
		if !anyUp {
			reason, detail, wakeAt := hm.waitFor(cands, t.WaitReason == WaitQuota)
			if wakeAt > 0 && (earliest == 0 || wakeAt < earliest) {
				earliest = wakeAt
			}
			if reason != t.WaitReason || wakeAt != t.WakeAt || !sameMsg(detail, t.WaitDetail) {
				if err := tx.UpdateTask(ctx, it.ID, t.ID, store.TaskUpdate{Wait: str(reason), Detail: detail, WakeAt: int64p(wakeAt)}); err != nil {
					return 0, false, err
				}
				updated = true
			}
		}
	}
	return earliest, updated, nil
}

// pick chooses who takes a task's next session of a role: after a genuine failure the candidate after the one that
// failed, after a quota/unavailability interruption (or normal run) preferring the same candidate if it recovered,
// else the first; and from there the first one not known to be unavailable. ok is false when every candidate is
// unavailable.
func pick(cands []store.Candidate, last *store.Run, hm healthMap) (store.Candidate, bool) {
	start := 0
	if last != nil {
		for i, c := range cands {
			if c.Agent == last.Agent {
				start = i
				if last.State == store.RunFailed && !last.Result.Unavailable {
					start = i + 1
				}
			}
		}
	}
	for i := range cands {
		c := cands[(start+i)%len(cands)]
		if !hm.isDown(c.Agent) {
			return c, true
		}
	}
	return store.Candidate{}, false
}

// workTopicKey is the topic an executor works in: the task's own for the first candidate, one of its own for each
// other, since a topic stays with the agent it was opened for.
func workTopicKey(it store.Iteration, task, agent string) string {
	key := fmt.Sprintf("iter:%s:%s:work", it.ID, task)
	if len(it.Config.Workers) > 0 && agent != it.Config.Workers[0].Agent {
		key += ":" + agent
	}
	return key
}

// The tools a review session and the main agent are given; their actions are tool.*.
var (
	managerTools = []string{"view", "add_tasks", "edit_task", "verify", "accept", "reject"}
	reviewTools  = []string{"view", "verify"}
)

func toolsForRole(role string) []string {
	switch role {
	case store.RoleManager:
		return managerTools
	case store.RoleReview:
		return reviewTools
	default:
		return nil
	}
}

// planRun is the next run of a ready task: an executor's, going on in the task's worktree when it has one, or a
// reviewer's in a session of its own. nil when the task needs no session after all, or when every candidate is
// unavailable; then the task waits for one, and the others go on.
func planRun(ctx context.Context, tx *store.Tx, it store.Iteration, t store.Task, hm healthMap) (*store.Run, int64, error) {
	runs, err := tx.TaskRuns(ctx, it.ID, t.ID)
	if err != nil {
		return nil, 0, err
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
	if role == store.RoleReview && last != nil && last.Input.OutputRev != t.OutputRev {
		last = nil
	}
	cands := taskCandidates(it.Config, t, role)
	cand, ok := pick(cands, last, hm)
	if !ok {
		reason, detail, wakeAt := hm.waitFor(cands, false)
		return nil, wakeAt, tx.UpdateTask(ctx, it.ID, t.ID, store.TaskUpdate{Wait: str(reason), Detail: detail, WakeAt: int64p(wakeAt)})
	}
	if role == store.RoleReview {
		r, err := planReview(ctx, tx, it, t, n, last, cand)
		return r, 0, err
	}
	run := &store.Run{
		ID: fmt.Sprintf("%s.%s.w%d", it.ID, t.ID, n+1), IID: it.ID, Task: t.ID, Role: store.RoleWork, Agent: cand.Agent,
		TopicKey: workTopicKey(it, t.ID, cand.Agent), State: store.RunPreparing, StartedAt: tx.Now(),
		Input: store.RunInput{SpecRev: t.SpecRev, Purpose: store.RoleWork, Candidate: cand, Method: effectiveMethod(it.Config, t), Host: it.Config.Host, GrantID: it.GrantID},
	}
	if last != nil && last.Input.Worktree != "" {
		in := last.Input
		run.Input.Cwd, run.Input.Worktree, run.Input.Branch, run.Input.BaseOID, run.Input.BaseFrom = in.Cwd, in.Worktree, in.Branch, in.BaseOID, in.BaseFrom
		run.Input.Inputs = in.Inputs
	}
	if last != nil && last.State == store.RunFailed {
		run.Input.Failed = &store.Failed{Agent: last.Agent, Error: clip(firstNonEmpty(last.Result.Error, "no reason given"), 500), Unavailable: last.Result.Unavailable}
	}
	if t.OutputRev > 0 {
		out, err := tx.Output(ctx, it.ID, t.ID, t.OutputRev)
		if err != nil {
			return nil, 0, err
		}
		if out.Delivery != nil && out.Delivery.Conflict != nil {
			run.Input.Conflict = out.Delivery.Conflict
		} else if out.Delivery != nil && out.Delivery.CheckFailure != nil {
			run.Input.CheckFailure = out.Delivery.CheckFailure
		} else {
			run.Input.Return = returnOf(out)
		}
	}
	return run, 0, nil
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

func planReview(ctx context.Context, tx *store.Tx, it store.Iteration, t store.Task, n int, last *store.Run, cand store.Candidate) (*store.Run, error) {
	out, err := tx.Output(ctx, it.ID, t.ID, t.OutputRev)
	if err != nil {
		return nil, err
	}
	if out.Review != nil {
		return nil, nil
	}
	topicKey := fmt.Sprintf("iter:%s:%s:review:%d", it.ID, t.ID, n+1)
	if last != nil && last.State == store.RunFailed && last.Result.Unavailable && last.Agent == cand.Agent && last.TopicKey != "" {
		topicKey = last.TopicKey
	}
	run := &store.Run{
		ID: fmt.Sprintf("%s.%s.r%d", it.ID, t.ID, n+1), IID: it.ID, Task: t.ID, Role: store.RoleReview, Agent: cand.Agent,
		TopicKey: topicKey, State: store.RunPreparing, StartedAt: tx.Now(),
		Input: store.RunInput{SpecRev: t.SpecRev, Purpose: store.RoleReview, Candidate: cand, Host: it.Config.Host, OutputRev: out.Rev,
			Tools: reviewTools, GrantID: it.GrantID},
	}
	if g := out.Manifest.Git; g != nil {
		run.Input.Head, run.Input.Branch, run.Input.BaseOID = g.Head, g.Branch, g.Base
	}
	return run, nil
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
	if r.State == store.RunPaused && it.State == store.StatePaused && r.Result.TopicPaused {
		return
	}
	if r.State == store.RunWorking && !e.dueForCheck(r.ID) {
		return
	}
	key := "run:" + r.ID
	e.spawn(it.ID, key, func(ctx context.Context) error {
		err := e.stepRun(ctx, r.ID)
		if err != nil && permanent(err) && (!gitRefused(err) || e.failuresOf(key) >= gitRetries) {
			if st := e.agentStatusOne(ctx, r.Agent); st.Unavailable {
				return e.failRunUnavailable(ctx, it, r, err.Error(), false)
			}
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

func (e *Engine) clearChecked(runID string) {
	e.mu.Lock()
	delete(e.checked, runID)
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
	case store.RunPaused:
		if it.State == store.StatePaused {
			if !run.Result.TopicPaused && run.TopicID != "" {
				return e.pauseTopic(ctx, run)
			}
			return nil
		}
		if it.State == store.StateRunning {
			return e.resumeRun(ctx, it, run)
		}
		return nil
	case store.RunCollecting:
		return e.collect(ctx, it, run)
	}
	return nil
}

func (e *Engine) pauseTopic(ctx context.Context, run store.Run) error {
	if run.TopicID == "" {
		return nil
	}
	if _, err := e.gw.ControlTopic(ctx, sdk.ControlTopicParams{
		OperationID: fmt.Sprintf("pause:%s:%d", run.ID, run.Result.Resumes),
		TopicID:     run.TopicID,
		Action:      sdk.TopicControlActionPause,
		Reason:      "iteration paused",
	}); err != nil {
		return err
	}
	return e.update(ctx, run.ID, store.RunPaused, func(_ *store.Tx, r *store.Run) error {
		r.Result.TopicPaused = true
		return nil
	})
}

func (e *Engine) resumeRun(ctx context.Context, it store.Iteration, run store.Run) error {
	n := run.Result.Resumes + 1
	if _, err := e.gw.ControlTopic(ctx, sdk.ControlTopicParams{
		OperationID: fmt.Sprintf("resume:%s:%d", run.ID, n),
		TopicID:     run.TopicID,
		Action:      sdk.TopicControlActionResume,
		Reason:      "iteration resumed",
	}); err != nil {
		return err
	}
	var text string
	if run.SentAt == 0 {
		var err error
		if text, err = e.message(ctx, it, run); err != nil {
			return err
		}
	} else {
		text = resumeMessage(it, run)
		if run.Role != store.RoleManager {
			text = prependFollowUpPrefix(run.Input.Candidate.FollowUpPrefix, text)
		}
	}
	c := run.Input.Candidate
	res, err := e.gw.SendTopicMessage(ctx, sdk.SendTopicMessageParams{
		OperationID: fmt.Sprintf("resume-send:%s:%d", run.ID, n),
		TopicID:     run.TopicID, Text: text, AgentID: c.Agent, Model: c.Model, Effort: c.Effort,
		ChangesDir: run.Input.Cwd, GrantID: runGrant(it, run), ScopeID: it.ID, Purpose: run.Input.Purpose,
	})
	if err != nil {
		return err
	}
	e.clearChecked(run.ID)
	return e.update(ctx, run.ID, store.RunPaused, func(tx *store.Tx, r *store.Run) error {
		r.TurnID, r.TurnSeq, r.SentAt, r.State = res.TurnID, 0, tx.Now(), store.RunWorking
		r.Result.Last, r.Result.PausedAt, r.Result.TopicPaused, r.Result.Resumes = nil, 0, false, n
		_, err := tx.Record(ctx, store.HistoryEntry{IID: it.ID, Task: run.Task,
			EventKey: fmt.Sprintf("resumed:%s:%d", run.ID, n), Actor: "plugin", Kind: "sent",
			Detail: mustJSON(map[string]string{"run": run.ID, "turnId": res.TurnID})})
		return err
	})
}

func resumeMessage(it store.Iteration, run store.Run) string {
	switch run.Role {
	case store.RoleManager:
		return "The iteration has resumed; continue from where you left off."
	case store.RoleLanding:
		if run.Input.CheckFailure != nil {
			return fmt.Sprintf("Continue fixing the pre-merge check failure on branch %s in %s.", run.Input.Branch, run.Input.Cwd)
		}
		return fmt.Sprintf("Continue resolving the merge conflict on branch %s in %s.", run.Input.Branch, run.Input.Cwd)
	case store.RoleReview:
		msg := fmt.Sprintf("Continue reviewing %s version %d from where you left off.", run.Task, run.Input.OutputRev)
		if run.Input.Cwd != "" {
			msg += fmt.Sprintf("\n\nThe version to review is checked out, detached, at %s to look at.", run.Input.Cwd)
		}
		return msg
	default:
		msg := fmt.Sprintf("Continue %s from where you left off.", run.Task)
		if it.Config.Workspace != WorkspaceDir && run.Input.Cwd != "" {
			msg += fmt.Sprintf("\n\nYour work is still in %s on branch %s.", run.Input.Cwd, run.Input.Branch)
		}
		return msg
	}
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

// sessionFailed is a session that did not do its turn: the turn failed, or the gateway would not open the session or
// send to it. The next candidate is given the task.
type sessionFailed struct{ saidErr }

// saidErr is an error with what a person is told of it.
type saidErr struct {
	msg  string
	said *store.Msg
}

func (s *saidErr) Error() string { return s.msg }

func turnEnded(code, prefix, why string) saidErr {
	if strings.TrimSpace(why) == "" {
		return saidErr{msg: prefix + "no reason given", said: say(code)}
	}
	return saidErr{msg: prefix + why, said: say(code, "error", why)}
}

// failRun ends a run that cannot go on. When its session failed, the task goes to the next candidate, until each
// candidate has failed it once in a row; anything else, a stopped turn included, waits for someone.
func (e *Engine) failRun(ctx context.Context, runID string, cause error) error {
	retryLanding := false
	var landingIID string
	err := e.st.Tx(ctx, func(tx *store.Tx) error {
		run, err := tx.Run(ctx, runID)
		if err != nil || run.EndedAt != 0 || run.State == store.RunPaused {
			return err
		}
		from := run.State
		run.State, run.EndedAt, run.Result.Error = store.RunFailed, tx.Now(), errText(cause)
		if err := tx.SaveRun(ctx, run, from); err != nil {
			return err
		}
		reason, detail := WaitRunFailed, say("run_error", "error", errText(cause))
		var b *blocked
		var s *saidErr
		var sf *sessionFailed
		switch {
		case errors.As(cause, &b):
			reason, detail = b.reason, b.said
		case errors.As(cause, &sf):
			detail = sf.said
		case errors.As(cause, &s):
			detail = s.said
		}
		if run.Role == store.RoleManager {
			if err := tx.UpdateIteration(ctx, run.IID, store.IterationUpdate{Reason: say("manager_failed", "error", clip(errText(cause), 500))}); err != nil {
				return err
			}
		}
		if run.Role == store.RoleLanding {
			it, err := tx.Iteration(ctx, run.IID)
			if err != nil {
				return err
			}
			if sessionFailure(cause, from) {
				n, err := landingFailedInARow(ctx, tx, run)
				if err != nil {
					return err
				}
				if n < len(candidates(it.Config, store.RoleWork)) {
					retryLanding, landingIID = true, run.IID
				}
			}
			if !retryLanding {
				outs, err := tx.Outputs(ctx, run.IID)
				if err != nil {
					return err
				}
				for _, o := range outs {
					d := o.Delivery
					if !d.Pending() {
						continue
					}
					d.Fallback.Reason, d.Fallback.Detail = WaitMergeBlocked, detail
					if err := tx.UpdateOutput(ctx, run.IID, o.Task, o.Rev, store.OutputUpdate{Delivery: d}); err != nil {
						return err
					}
				}
			}
		}
		if run.Task != "" {
			it, err := tx.Iteration(ctx, run.IID)
			if err != nil {
				return err
			}
			task, err := tx.Task(ctx, run.IID, run.Task)
			if err != nil {
				return err
			}
			applies, err := runAffectsTask(ctx, tx, run, task)
			if err != nil {
				return err
			}
			if applies {
				u := store.TaskUpdate{Wait: &reason, Detail: detail}
				if sessionFailure(cause, from) {
					n, err := failedInARow(ctx, tx, run)
					if err != nil {
						return err
					}
					if n < len(taskCandidates(it.Config, task, run.Role)) {
						u = store.TaskUpdate{Wait: str("")}
					}
				}
				if err := tx.UpdateTask(ctx, run.IID, run.Task, u); err != nil {
					return err
				}
			}
		}
		_, err = tx.Record(ctx, store.HistoryEntry{IID: run.IID, Task: run.Task, EventKey: "failed:" + run.ID, Actor: "plugin", Kind: "run_failed",
			Detail: mustJSON(map[string]string{"run": run.ID, "state": from, "error": errText(cause)})})
		return err
	})
	if err == nil && retryLanding {
		e.retryLanding(landingIID)
		e.Wake(landingIID)
	}
	return err
}

// failRunUnavailable ends a run interrupted by quota exhaustion or temporary agent unavailability.
// Unlike failRun, it never counts toward genuine failure limits or rework counts, never enters human decisions,
// and immediately fails over to another available candidate (or waits with recovery time and auto-resumes).
func (e *Engine) failRunUnavailable(ctx context.Context, it store.Iteration, run store.Run, errMsg string, hitLimit bool) error {
	hm := e.health(ctx, it)
	if hitLimit && !hm.isDown(run.Agent) {
		hm[run.Agent] = agentStatus{
			Unavailable: true,
			Reasons:     []sdk.AgentUnavailableReason{sdk.AgentUnavailableQuotaExhausted},
		}
	}
	retryLanding := false
	var alarmAt int64
	var wakeNow bool
	err := e.st.Tx(ctx, func(tx *store.Tx) error {
		r, err := tx.Run(ctx, run.ID)
		if err != nil || r.EndedAt != 0 || r.State == store.RunPaused {
			return err
		}
		from := r.State
		r.State, r.EndedAt, r.Result.Error, r.Result.Unavailable = store.RunFailed, tx.Now(), errMsg, true
		if err := tx.SaveRun(ctx, r, from); err != nil {
			return err
		}
		curIt, err := tx.Iteration(ctx, r.IID)
		if err != nil {
			return err
		}
		var waitReason string
		var waitUntil int64
		switch r.Role {
		case store.RoleManager:
			if curIt.Config.Manager != nil {
				cands := []store.Candidate{curIt.Config.Manager.Candidate}
				reason, _, wakeAt := hm.waitFor(cands, hitLimit)
				waitReason, waitUntil = reason, wakeAt
				alarmAt = wakeAt
				if err := tx.UpdateIteration(ctx, r.IID, store.IterationUpdate{
					Reason: hm.managerWaitMsg(reason, curIt.Config.Manager.Agent),
					WakeAt: int64p(wakeAt),
				}); err != nil {
					return err
				}
			}
		case store.RoleLanding:
			cands := candidates(curIt.Config, store.RoleWork)
			anyUp := false
			for _, c := range cands {
				if !hm.isDown(c.Agent) {
					anyUp = true
					break
				}
			}
			if anyUp {
				retryLanding = true
				wakeNow = true
			} else {
				reason, detail, wakeAt := hm.waitFor(cands, hitLimit)
				waitReason, waitUntil = reason, wakeAt
				alarmAt = wakeAt
				outs, err := tx.Outputs(ctx, r.IID)
				if err != nil {
					return err
				}
				for _, o := range outs {
					d := o.Delivery
					if !d.Pending() {
						continue
					}
					d.Fallback.Reason, d.Fallback.Detail = reason, detail
					if err := tx.UpdateOutput(ctx, r.IID, o.Task, o.Rev, store.OutputUpdate{Delivery: d}); err != nil {
						return err
					}
				}
				if err := tx.UpdateIteration(ctx, r.IID, store.IterationUpdate{WakeAt: int64p(wakeAt)}); err != nil {
					return err
				}
			}
		default:
			if r.Task != "" {
				task, err := tx.Task(ctx, r.IID, r.Task)
				if err != nil {
					return err
				}
				applies, err := runAffectsTask(ctx, tx, r, task)
				if err != nil {
					return err
				}
				if !applies {
					break
				}
				cands := taskCandidates(curIt.Config, task, r.Role)
				anyUp := false
				for _, c := range cands {
					if !hm.isDown(c.Agent) {
						anyUp = true
						break
					}
				}
				if anyUp {
					if err := tx.UpdateTask(ctx, r.IID, r.Task, store.TaskUpdate{Wait: str("")}); err != nil {
						return err
					}
					wakeNow = true
				} else {
					reason, detail, wakeAt := hm.waitFor(cands, hitLimit)
					waitReason, waitUntil = reason, wakeAt
					alarmAt = wakeAt
					if err := tx.UpdateTask(ctx, r.IID, r.Task, store.TaskUpdate{
						Wait:   str(reason),
						Detail: detail,
						WakeAt: int64p(wakeAt),
					}); err != nil {
						return err
					}
				}
			}
		}
		hist := map[string]any{"run": r.ID, "role": r.Role, "agent": r.Agent, "state": from, "error": errMsg}
		if waitReason != "" {
			hist["waitReason"] = waitReason
		}
		if waitUntil > 0 {
			hist["waitUntil"] = waitUntil
		}
		_, err = tx.Record(ctx, store.HistoryEntry{
			IID:      r.IID,
			Task:     r.Task,
			EventKey: "unavailable:" + r.ID,
			Actor:    "plugin",
			Kind:     "run_unavailable",
			Detail:   mustJSON(hist),
		})
		return err
	})
	if err != nil {
		return err
	}
	if alarmAt > 0 {
		e.armWake(it.ID, alarmAt)
	}
	if retryLanding {
		e.retryLanding(it.ID)
	}
	e.changed(it.ID)
	if wakeNow {
		e.Wake(it.ID)
	}
	return nil
}

func runAffectsTask(ctx context.Context, tx *store.Tx, run store.Run, task store.Task) (bool, error) {
	if store.IsFinishedPhase(task.Phase) {
		return false, nil
	}
	switch run.Role {
	case store.RoleWork:
		return task.Phase == store.PhaseWork, nil
	case store.RoleReview:
		if task.Phase != store.PhaseReview || task.OutputRev != run.Input.OutputRev {
			return false, nil
		}
		if task.OutputRev > 0 {
			out, err := tx.Output(ctx, run.IID, task.ID, task.OutputRev)
			if err != nil {
				return false, err
			}
			if out.Review != nil {
				return false, nil
			}
		}
		return true, nil
	default:
		return true, nil
	}
}

func landingFailedInARow(ctx context.Context, tx *store.Tx, run store.Run) (int, error) {
	runs, err := tx.RoleRuns(ctx, run.IID, store.RoleLanding)
	if err != nil {
		return 0, err
	}
	n := 0
	for i := len(runs) - 1; i >= 0; i-- {
		r := runs[i]
		if r.Role != store.RoleLanding {
			continue
		}
		if r.State != store.RunFailed {
			break
		}
		if r.Result.Unavailable {
			continue
		}
		if run.Input.Conflict != nil && (r.Input.Conflict == nil ||
			r.Input.Conflict.TargetAt != run.Input.Conflict.TargetAt || r.Input.Conflict.SourceAt != run.Input.Conflict.SourceAt) {
			break
		}
		if run.Input.CheckFailure != nil && (r.Input.CheckFailure == nil ||
			r.Input.CheckFailure.TargetAt != run.Input.CheckFailure.TargetAt ||
			r.Input.CheckFailure.SourceAt != run.Input.CheckFailure.SourceAt ||
			r.Input.CheckFailure.Command != run.Input.CheckFailure.Command) {
			break
		}
		n++
	}
	return n, nil
}

func sessionFailure(cause error, state string) bool {
	var sf *sessionFailed
	var rpc *sdk.RPCError
	return errors.As(cause, &sf) || ((state == store.RunOpening || state == store.RunSending) && errors.As(cause, &rpc))
}

// failedInARow counts the task's latest runs of the run's role that failed, newest first; for a review, only those
// on the version it looked at.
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
		if r.State != store.RunFailed {
			break
		}
		if r.Result.Unavailable {
			continue
		}
		n++
	}
	return n, nil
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
	if it.Config.Workspace == WorkspaceDir {
		return e.prepareDir(ctx, it, run)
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
	first, err := e.firstPlace(ctx, run)
	if err != nil {
		return err
	}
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
	}
	if first {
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

// prepareDir readies a run in the person's folder: nothing to make, only what an executor's prerequisites said.
func (e *Engine) prepareDir(ctx context.Context, it store.Iteration, run store.Run) error {
	in := run.Input
	if run.Role == store.RoleWork {
		h, err := gitops.Repo{WS: e.gw, Host: it.Config.Host, Root: it.Config.Root, GrantID: it.GrantID}.Open(ctx)
		if err != nil {
			return err
		}
		defer h.Close()
		if in.Inputs, err = e.inputsFor(ctx, h, it, run.Task); err != nil {
			return err
		}
	}
	return e.update(ctx, run.ID, run.State, func(_ *store.Tx, r *store.Run) error {
		r.Input, r.State = in, store.RunOpening
		return nil
	})
}

// firstPlace says whether a run is the first to work in its task's worktree: then the worktree is the run's to make,
// and one found there half made, after a restart cut "worktree add" off, is made again rather than worked in.
func (e *Engine) firstPlace(ctx context.Context, run store.Run) (bool, error) {
	if run.Input.BaseOID == "" {
		return true, nil
	}
	runs, err := e.st.TaskRuns(ctx, run.IID, run.Task)
	if err != nil {
		return false, err
	}
	for _, r := range runs {
		if r.ID != run.ID && r.Role == store.RoleWork && r.Input.Worktree == run.Input.Worktree && r.StartedAt <= run.StartedAt {
			return false, nil
		}
	}
	return true, nil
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
		if _, err := h.Run(ctx, "", "worktree", "remove", "-f", "-f", in.Worktree); err != nil {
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

// runGrant is the grant a run's session goes under: the one it was planned under, for runs planned before they
// recorded it the iteration's.
func runGrant(it store.Iteration, run store.Run) string {
	return firstNonEmpty(run.Input.GrantID, it.GrantID)
}

// open opens the task's work session without a prompt; the gateway's ledger and the topic key make a repeat
// return the same session. The session works in the project's root, which outlives every worktree: its message
// says where to work.
func (e *Engine) open(ctx context.Context, it store.Iteration, run store.Run) error {
	title := "management"
	if run.Role == store.RoleManager {
		if reasons := effectiveWakeReasons(run.Input); len(reasons) > 0 {
			title = "management · " + strings.Join(reasons, "+")
		}
	}
	switch {
	case run.Role == store.RoleLanding:
		title = "landing conflict"
		if run.Input.CheckFailure != nil {
			title = "landing check failure"
		}
	case run.Task != "":
		task, err := e.st.Task(ctx, it.ID, run.Task)
		if err != nil {
			return err
		}
		title = task.Spec.Title
	}
	c := run.Input.Candidate
	res, err := e.gw.OpenWorkSession(ctx, sdk.OpenWorkSessionParams{
		OperationID: "open:" + run.ID, Key: run.TopicKey, AgentID: c.Agent, Title: clip(it.Config.Title+" · "+title, 120),
		Cwd: it.Config.Root, ChangesDir: run.Input.Cwd, Model: c.Model, Effort: c.Effort, GrantID: runGrant(it, run), ScopeID: it.ID, Purpose: run.Input.Purpose, Host: c.Host,
		Tools: toolsForRole(run.Role),
	})
	if err != nil && (rpcReason(err) == "operation_conflict" || isOutcomeUnknown(err)) {
		got, gerr := e.gw.GetTopic(ctx, sdk.GetTopicParams{Key: run.TopicKey})
		if gerr != nil {
			if sdk.IsGatewayRestarting(gerr) {
				return gerr
			}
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
	text, err := e.message(ctx, it, run)
	if err != nil {
		return err
	}
	c := run.Input.Candidate
	res, err := e.gw.SendTopicMessage(ctx, sdk.SendTopicMessageParams{
		OperationID: "send:" + run.ID, TopicID: run.TopicID, Text: text, AgentID: c.Agent, Model: c.Model, Effort: c.Effort,
		ChangesDir: run.Input.Cwd, GrantID: runGrant(it, run), ScopeID: it.ID, Purpose: run.Input.Purpose,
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
			Detail: mustJSON(map[string]string{"run": run.ID, "turnId": res.TurnID, "brief": r.Input.Brief})})
		return err
	})
}

// message is what the run's session is sent, as it is to go: whole, or a pointer to where it was written.
func (e *Engine) message(ctx context.Context, it store.Iteration, run store.Run) (string, error) {
	if run.Role == store.RoleManager {
		return e.managerMessage(ctx, it, run)
	}
	existing, err := e.isExistingSession(ctx, run)
	if err != nil {
		return "", err
	}
	var prefix string
	if existing {
		prefix = strings.TrimSpace(run.Input.Candidate.FollowUpPrefix)
	}
	var title string
	var text string
	if run.Role == store.RoleLanding {
		title = fmt.Sprintf("Land %s onto %s", run.Input.Branch, it.Config.TargetBranch)
		if run.Input.CheckFailure != nil {
			text = LandingCheckFailedBrief(it, run)
		} else {
			text = LandingConflictBrief(it, run)
		}
	} else {
		task, err := e.st.Task(ctx, it.ID, run.Task)
		if err != nil {
			return "", err
		}
		title = strings.TrimSpace(task.Spec.Title)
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
			var rc ReviewContext
			if out.Rev > 1 {
				all, err := e.st.TaskOutputs(ctx, it.ID, run.Task)
				if err != nil {
					return "", err
				}
				for _, o := range all {
					if o.Rev < out.Rev {
						rc.Prior = append(rc.Prior, o)
					}
				}
				rc.RejectionsNote = e.writeRejectionsNote(ctx, it, task, out, rc.Prior)
			}
			text = ReviewBrief(it, task, run, out, body, rc)
		case run.Input.Conflict != nil:
			text = ConflictBrief(it, task, run)
		case run.Input.CheckFailure != nil:
			text = CheckFailedBrief(it, task, run)
		case run.Input.Return != nil:
			text = ReworkBrief(it, task, run)
		default:
			text = Brief(it, task, run)
		}
	}
	if full := prependFollowUpPrefix(prefix, text); units(full) <= maxPromptUnits {
		return full, nil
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
		title, len([]rune(text)), where)
	if n < len(text) {
		note += fmt.Sprintf(" Only its first %d of %d bytes fit in the file.", n, len(text))
	}
	if s := placeLine(it, run); s != "" {
		note += "\n\n" + s
	}
	return prependFollowUpPrefix(prefix, note), nil
}

func (e *Engine) writeRejectionsNote(ctx context.Context, it store.Iteration, t store.Task, out store.Output, prior []store.Output) string {
	all := collectPriorRejections(prior)
	_, omitted := selectRejections(all, inlineRejections)
	if len(omitted) == 0 || it.Config.Root == "" {
		return ""
	}
	h, err := gitops.Repo{WS: e.gw, Host: it.Config.Host, Root: it.Config.Root, GrantID: it.GrantID}.Open(ctx)
	if err != nil {
		return ""
	}
	defer h.Close()
	rel := notesRel(it.ID, fmt.Sprintf("%s-v%d-rejections.md", t.ID, out.Rev))
	if _, err := h.WriteNote(ctx, rel, formatRejectionsDoc(t, all)); err != nil {
		return ""
	}
	return path.Join(h.Root(), rel)
}

func (e *Engine) isExistingSession(ctx context.Context, run store.Run) (bool, error) {
	if run.SentAt != 0 {
		return true, nil
	}
	if run.TopicID == "" {
		return false, nil
	}
	prior, err := e.st.RunsByTopic(ctx, run.TopicID)
	if err != nil {
		return false, err
	}
	for _, r := range prior {
		if r.ID != run.ID && r.SentAt != 0 {
			return true, nil
		}
	}
	return false, nil
}

func prependFollowUpPrefix(prefix, text string) string {
	p := strings.TrimSpace(prefix)
	if p == "" {
		return text
	}
	return p + "\n\n" + text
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

func turnTokens(u *sdk.TopicTurnUsage) (*int64, bool) {
	if u == nil || u.Tokens == nil {
		return nil, false
	}
	total := int64(u.Tokens.Total)
	if total == 0 {
		sum := int64(u.Tokens.Input + u.Tokens.Output + u.Tokens.CacheRead + u.Tokens.CacheWrite)
		if sum > 0 {
			total = sum
		}
	}
	return &total, u.TokensShort
}

func turnUsageKey(topicID, runID string, fact store.TurnFact) string {
	if fact.TurnID != "" {
		return topicID + ":id:" + fact.TurnID
	}
	if fact.TurnSeq > 0 {
		return fmt.Sprintf("%s:seq:%d", topicID, fact.TurnSeq)
	}
	return fmt.Sprintf("run:%s:end:%d", runID, fact.EndedAt)
}

// TurnEnded takes a topic.turn.ended fact for one of the plugin's topics. A repeat of the same event does nothing.
func (e *Engine) TurnEnded(ctx context.Context, eventID string, turn sdk.TopicTurnRecord) error {
	tokens, tokensShort := turnTokens(turn.Usage)
	fact := store.TurnFact{TurnID: turn.TurnID, TurnSeq: turn.TurnSeq, Status: string(turn.Status), Background: turn.BackgroundTasks,
		StartedAt: turn.StartedAt, EndedAt: turn.EndedAt, Error: firstNonEmpty(turn.Error, turn.FailureReason, turn.Refused), FailureReason: turn.FailureReason,
		Tokens: tokens, TokensShort: tokensShort}
	e.noteMainTurnEnded(ctx, turn)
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
		if err != nil || !belongs(r, fact) {
			return err
		}
		if err := tx.RecordTurnUsage(ctx, store.TurnUsageRecord{
			IID: r.IID, TurnKey: turnUsageKey(topicID, r.ID, fact), RunID: r.ID, TopicID: topicID,
			TurnID: fact.TurnID, TurnSeq: fact.TurnSeq, Agent: r.Agent, Role: r.Role,
			Tokens: fact.Tokens, TokensShort: fact.TokensShort, At: fact.EndedAt,
		}); err != nil {
			return err
		}
		if r.EndedAt != 0 || (r.State != store.RunSending && r.State != store.RunWorking) {
			return nil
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
	bg := got.Topic.BackgroundTasks
	if bg != nil && *bg > 0 {
		return nil
	}
	tokens, tokensShort := turnTokens(lt.Usage)
	fact := store.TurnFact{TurnID: lt.TurnID, TurnSeq: lt.TurnSeq, Status: string(lt.Status), Background: bg, StartedAt: lt.StartedAt,
		EndedAt: lt.EndedAt, Error: firstNonEmpty(lt.Error, lt.FailureReason, lt.Refused), FailureReason: lt.FailureReason,
		Tokens: tokens, TokensShort: tokensShort}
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
