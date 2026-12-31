package engine

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func isFinishedPhase(phase string) bool {
	return phase == store.PhaseDone || phase == store.PhaseSkipped || phase == store.PhaseCancelled
}

// validateNeeds checks that newNeeds for taskID has no empty ids, self-dependencies, duplicate edges,
// missing tasks, or cycles in the resulting dependency graph. Returns a sorted copy on success.
func validateNeeds(taskID string, raw []string, tasks []store.Task) ([]string, error) {
	byID := make(map[string]store.Task, len(tasks))
	for _, t := range tasks {
		byID[t.ID] = t
	}
	seen := make(map[string]bool, len(raw))
	out := make([]string, 0, len(raw))
	for _, item := range raw {
		need := strings.TrimSpace(item)
		if need == "" {
			return nil, refuse(RefusedInvalid, say("missing_need", "task", taskID, "need", item), "task %s has an empty prerequisite", taskID)
		}
		if need == taskID {
			return nil, refuse(RefusedInvalid, say("self_need", "task", taskID), "task %s cannot depend on itself", taskID)
		}
		if seen[need] {
			return nil, refuse(RefusedInvalid, say("duplicate_need", "task", taskID, "need", need), "task %s lists prerequisite %q more than once", taskID, need)
		}
		if _, ok := byID[need]; !ok {
			return nil, refuse(RefusedInvalid, say("missing_need", "task", taskID, "need", need), "task %s depends on %q, which does not exist in this iteration", taskID, need)
		}
		seen[need] = true
		out = append(out, need)
	}
	// Check whether any new prerequisite can reach taskID along existing prerequisite edges.
	visited := make(map[string]bool, len(tasks))
	var dfs func(cur string) bool
	dfs = func(cur string) bool {
		if cur == taskID {
			return true
		}
		if visited[cur] {
			return false
		}
		visited[cur] = true
		for _, p := range byID[cur].Needs {
			if dfs(p) {
				return true
			}
		}
		return false
	}
	for _, need := range out {
		if dfs(need) {
			return nil, refuse(RefusedInvalid, say("cycle_need", "task", taskID, "need", need), "making task %s depend on %s would create a dependency cycle", taskID, need)
		}
	}
	slices.Sort(out)
	return out, nil
}

type MoveTaskInput struct {
	Iteration        string `json:"iteration,omitempty"`
	Task             string `json:"task,omitempty"`
	Before           string `json:"before,omitempty"`
	ExpectedRevision int    `json:"expectedRevision,omitempty"`
	RequestID        string `json:"requestId,omitempty"`
}

type MoveTaskResult struct {
	Iteration string `json:"iteration"`
	Task      string `json:"task"`
	Revision  int    `json:"revision"`
	Priority  int    `json:"priority"`
	Position  int    `json:"position"`
	Changed
}

// MoveTask changes a task's queue position (placing it before Before, or at the end if Before is empty).
// When moving across priority bands, the moved task's priority adjusts only as needed so dispatch order
// (priority DESC, position, seq) matches the requested placement. Other tasks keep their revision and spec_rev.
func (e *Engine) MoveTask(ctx context.Context, a Actor, in MoveTaskInput) (MoveTaskResult, error) {
	if err := e.bindIteration(ctx, a, &in.Iteration); err != nil {
		return MoveTaskResult{}, err
	}
	if in.Iteration == "" || in.Task == "" {
		return MoveTaskResult{}, refuse(RefusedInvalid, say("need_task"), "say which iteration and task")
	}
	before := strings.TrimSpace(in.Before)
	if before == in.Task {
		return MoveTaskResult{}, refuse(RefusedInvalid, say("move_self", "task", in.Task), "cannot move task %s before itself", in.Task)
	}
	it, err := e.iteration(ctx, a, in.Iteration, OpMoveTask)
	if err != nil {
		return MoveTaskResult{}, err
	}
	key := requestKey(it, a, in.RequestID)
	res := MoveTaskResult{Iteration: it.ID, Task: in.Task}
	var changedIDs []string
	var updated bool
	err = e.st.Tx(ctx, func(tx *store.Tx) error {
		if key != "" {
			if seen, err := tx.Seen(ctx, key); err != nil {
				return err
			} else if seen {
				t, err := tx.Task(ctx, it.ID, in.Task)
				if err != nil {
					return err
				}
				res.Revision, res.Priority, res.Position = t.Revision, t.Priority, t.Position
				changedIDs = []string{t.ID}
				return nil
			}
		}
		all, err := tx.Tasks(ctx, it.ID)
		if err != nil {
			return err
		}
		curIdx := -1
		for i, t := range all {
			if t.ID == in.Task {
				curIdx = i
				break
			}
		}
		if curIdx < 0 {
			return refuse(RefusedNotFound, say("no_task", "iteration", it.ID, "task", in.Task), "iteration %s has no task %q", it.ID, in.Task)
		}
		target := all[curIdx]
		if in.ExpectedRevision > 0 && in.ExpectedRevision != target.Revision {
			return refuse(RefusedStale, say("stale_task", "task", target.ID), "task %s changed since you looked at it; look again", target.ID)
		}
		if isFinishedPhase(target.Phase) {
			return refuse(RefusedInvalid, say("task_finished", "task", target.ID, "phase", target.Phase), "task %s is already %s; its order cannot be changed", target.ID, target.Phase)
		}
		if target.Phase != store.PhaseWork {
			return refuse(RefusedInvalid, say("task_in_flight", "task", target.ID, "phase", target.Phase), "task %s is in %s; its order cannot be changed while in flight", target.ID, target.Phase)
		}
		active, err := tx.ActiveRuns(ctx, it.ID)
		if err != nil {
			return err
		}
		for _, r := range active {
			if r.Task == target.ID {
				return refuse(RefusedInvalid, say("task_in_flight", "task", target.ID, "phase", target.Phase), "task %s has an active session; its order cannot be changed while in flight", target.ID)
			}
		}
		rest := make([]store.Task, 0, len(all)-1)
		for i, t := range all {
			if i != curIdx {
				rest = append(rest, t)
			}
		}
		insertAt := len(rest)
		if before != "" {
			found := -1
			for i, t := range rest {
				if t.ID == before {
					found = i
					break
				}
			}
			if found < 0 {
				return refuse(RefusedNotFound, say("no_task", "iteration", it.ID, "task", before), "iteration %s has no task %q", it.ID, before)
			}
			insertAt = found
		}
		ordered := make([]store.Task, 0, len(all))
		ordered = append(ordered, rest[:insertAt]...)
		ordered = append(ordered, target)
		ordered = append(ordered, rest[insertAt:]...)

		newPriority := target.Priority
		if insertAt+1 < len(ordered) && newPriority < ordered[insertAt+1].Priority {
			newPriority = ordered[insertAt+1].Priority
		}
		if insertAt > 0 && newPriority > ordered[insertAt-1].Priority {
			newPriority = ordered[insertAt-1].Priority
		}
		newPos := insertAt + 1
		moved := insertAt != curIdx || newPriority != target.Priority || newPos != target.Position
		if moved {
			for i, t := range ordered {
				pos := i + 1
				if t.ID == target.ID {
					continue
				}
				if t.Position != pos {
					if err := tx.SetTaskPosition(ctx, it.ID, t.ID, pos); err != nil {
						return err
					}
					changedIDs = append(changedIDs, t.ID)
				}
			}
			u := store.TaskUpdate{Position: &newPos}
			if newPriority != target.Priority {
				u.Priority = &newPriority
			}
			if err := tx.UpdateTask(ctx, it.ID, target.ID, u); err != nil {
				return err
			}
			nextRev := target.Revision + 1
			detail := map[string]any{"position": newPos, "priority": newPriority, "revision": nextRev}
			if before != "" {
				detail["before"] = before
			}
			if _, err := tx.Record(ctx, store.HistoryEntry{
				IID:      it.ID,
				Task:     target.ID,
				EventKey: fmt.Sprintf("task_moved:%s:%s:%d", it.ID, target.ID, nextRev),
				Actor:    a.label(),
				Kind:     "task_moved",
				Detail:   mustJSON(detail),
			}); err != nil {
				return err
			}
			res.Revision, res.Priority, res.Position = nextRev, newPriority, newPos
			changedIDs = append([]string{target.ID}, changedIDs...)
			updated = true
		} else {
			res.Revision, res.Priority, res.Position = target.Revision, target.Priority, target.Position
			changedIDs = []string{target.ID}
		}
		if key == "" {
			return nil
		}
		_, err = tx.Record(ctx, store.HistoryEntry{IID: it.ID, Task: target.ID, EventKey: key, Actor: a.label(), Kind: "request", Detail: mustJSON(map[string]string{"op": string(OpMoveTask)})})
		return err
	})
	if err != nil {
		return MoveTaskResult{}, err
	}
	if updated {
		e.changed(it.ID)
		e.Wake(it.ID)
	}
	res.Changed, err = e.changedRows(ctx, it, changedIDs...)
	return res, err
}

type CancelTaskInput struct {
	Iteration        string `json:"iteration,omitempty"`
	Task             string `json:"task,omitempty"`
	Reason           string `json:"reason,omitempty"`
	ExpectedRevision int    `json:"expectedRevision,omitempty"`
	RequestID        string `json:"requestId,omitempty"`
}

type CancelTaskResult struct {
	Iteration     string   `json:"iteration"`
	Task          string   `json:"task"`
	Phase         string   `json:"phase"`
	Revision      int      `json:"revision"`
	CancelledRuns int      `json:"cancelledRuns,omitempty"`
	Downstream    []string `json:"downstream,omitempty"`
	Changed
}

// CancelTask cancels a non-finished task, cancelling any active runs and preserving source, approval,
// dependencies, outputs and history. Cancellation never satisfies downstream dependencies.
func (e *Engine) CancelTask(ctx context.Context, a Actor, in CancelTaskInput) (CancelTaskResult, error) {
	if err := e.bindIteration(ctx, a, &in.Iteration); err != nil {
		return CancelTaskResult{}, err
	}
	if in.Iteration == "" || in.Task == "" {
		return CancelTaskResult{}, refuse(RefusedInvalid, say("need_task"), "say which iteration and task")
	}
	reason := strings.TrimSpace(in.Reason)
	if len(reason) > maxText {
		return CancelTaskResult{}, refuse(RefusedInvalid, say("too_long", "max", maxText, "field", "reason"), "the reason is longer than %d bytes", maxText)
	}
	it, err := e.iteration(ctx, a, in.Iteration, OpCancelTask)
	if err != nil {
		return CancelTaskResult{}, err
	}
	key := requestKey(it, a, in.RequestID)
	res := CancelTaskResult{Iteration: it.ID, Task: in.Task}
	var topicsToPause []store.Run
	var updated bool
	err = e.st.Tx(ctx, func(tx *store.Tx) error {
		if key != "" {
			if seen, err := tx.Seen(ctx, key); err != nil {
				return err
			} else if seen {
				t, err := tx.Task(ctx, it.ID, in.Task)
				if err != nil {
					return err
				}
				res.Phase, res.Revision = t.Phase, t.Revision
				return nil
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
		if t.Phase == store.PhaseCancelled {
			res.Phase, res.Revision = t.Phase, t.Revision
			return nil
		}
		if t.Phase == store.PhaseDone || t.Phase == store.PhaseSkipped {
			return refuse(RefusedInvalid, say("cannot_cancel_finished", "task", t.ID, "phase", t.Phase), "task %s is already %s and cannot be cancelled", t.ID, t.Phase)
		}
		if t.Phase == store.PhaseDeliver && t.WaitReason == "" {
			return refuse(RefusedInvalid, say("busy_phase", "task", t.ID, "phase", t.Phase), "task %s is %s now; cancel once that finishes", t.ID, t.Phase)
		}
		runs, err := tx.TaskRuns(ctx, it.ID, t.ID)
		if err != nil {
			return err
		}
		cancelledRuns := 0
		for _, r := range runs {
			if r.EndedAt != 0 {
				continue
			}
			from := r.State
			r.State, r.EndedAt, r.Result.Error = store.RunCancelled, tx.Now(), "task cancelled"
			if err := tx.SaveRun(ctx, r, from); err != nil {
				return err
			}
			cancelledRuns++
			if r.TopicID != "" && (from == store.RunSending || from == store.RunWorking) {
				topicsToPause = append(topicsToPause, r)
			}
		}
		if err := tx.UpdateTask(ctx, it.ID, t.ID, store.TaskUpdate{Phase: store.PhaseCancelled}); err != nil {
			return err
		}
		all, err := tx.Tasks(ctx, it.ID)
		if err != nil {
			return err
		}
		var downstream []string
		for _, other := range all {
			if slices.Contains(other.Needs, t.ID) {
				downstream = append(downstream, other.ID)
			}
		}
		nextRev := t.Revision + 1
		detail := map[string]any{"from": t.Phase, "revision": nextRev}
		if reason != "" {
			detail["reason"] = reason
		}
		if cancelledRuns > 0 {
			detail["cancelledRuns"] = cancelledRuns
		}
		if len(downstream) > 0 {
			detail["downstream"] = strings.Join(downstream, ",")
		}
		if _, err := tx.Record(ctx, store.HistoryEntry{
			IID:      it.ID,
			Task:     t.ID,
			EventKey: fmt.Sprintf("task_cancelled:%s:%s:%d", it.ID, t.ID, nextRev),
			Actor:    a.label(),
			Kind:     "task_cancelled",
			Detail:   mustJSON(detail),
		}); err != nil {
			return err
		}
		res.Phase, res.Revision, res.CancelledRuns, res.Downstream = store.PhaseCancelled, nextRev, cancelledRuns, downstream
		updated = true
		if key == "" {
			return nil
		}
		_, err = tx.Record(ctx, store.HistoryEntry{IID: it.ID, Task: t.ID, EventKey: key, Actor: a.label(), Kind: "request", Detail: mustJSON(map[string]string{"op": string(OpCancelTask)})})
		return err
	})
	if err != nil {
		return CancelTaskResult{}, err
	}
	for _, r := range topicsToPause {
		if _, err := e.gw.ControlTopic(ctx, sdk.ControlTopicParams{
			OperationID: fmt.Sprintf("cancel:%s", r.ID),
			TopicID:     r.TopicID,
			Action:      sdk.TopicControlActionPause,
			Reason:      "task cancelled",
		}); err != nil {
			e.logf("iteration %s: pause cancelled task topic %s: %v", r.IID, r.TopicID, err)
		}
	}
	if updated {
		e.changed(it.ID)
		e.Wake(it.ID)
	}
	res.Changed, err = e.changedRows(ctx, it, in.Task)
	return res, err
}
