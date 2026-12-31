package engine

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// IterationInput names one iteration for an operation on the whole of it.
type IterationInput struct {
	Iteration string `json:"iteration"`
	RequestID string `json:"requestId,omitempty"`
}

// PauseInput is Pause's input: Now stops sessions under way instead of waiting for them to finish.
type PauseInput struct {
	IterationInput
	Now bool `json:"now,omitempty"`
}

// CompleteInput is Complete's input: declaring a goal-mode iteration complete with verifiable outcome evidence.
type CompleteInput struct {
	IterationInput
	Basis    string   `json:"basis"`
	Evidence []string `json:"evidence,omitempty"`
}

// IterationChanged answers an operation on a whole iteration: where it stands now.
type IterationChanged struct {
	Iteration IterationSummary `json:"iteration"`
	Tasks     []TaskRow        `json:"tasks"`
	Needs     int              `json:"needs"`
}

// steer runs fn on one iteration in one transaction, once per request id, after checking the caller may.
func (e *Engine) steer(ctx context.Context, a Actor, op Op, in IterationInput, fn func(tx *store.Tx, it store.Iteration) error) (IterationChanged, error) {
	if err := e.bindIteration(ctx, a, &in.Iteration); err != nil {
		return IterationChanged{}, err
	}
	if in.Iteration == "" {
		return IterationChanged{}, refuse(RefusedInvalid, say("need_iteration"), "say which iteration")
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
	if it, err = e.st.Iteration(ctx, it.ID); err != nil {
		return IterationChanged{}, err
	}
	f, err := e.facts(ctx, it)
	if err != nil {
		return IterationChanged{}, err
	}
	sum, err := e.summary(ctx, it, f)
	return IterationChanged{Iteration: sum, Tasks: []TaskRow{}, Needs: sum.Needs}, err
}

func (e *Engine) recordControl(ctx context.Context, tx *store.Tx, a Actor, it store.Iteration, kind string) error {
	_, err := tx.Record(ctx, store.HistoryEntry{IID: it.ID, EventKey: fmt.Sprintf("%s:%s:%d", kind, it.ID, tx.Now()), Actor: a.label(), Kind: kind,
		Detail: mustJSON(map[string]string{"from": it.State})})
	return err
}

// Pause stops new sessions. Without Now, sessions under way finish and are taken in as usual; with Now, they are
// stopped where they stand without failing their tasks and continue in the same sessions on Resume. Nothing but
// Resume lifts it, a restart included.
func (e *Engine) Pause(ctx context.Context, a Actor, in PauseInput) (IterationChanged, error) {
	var toPause []store.Run
	res, err := e.steer(ctx, a, OpPause, in.IterationInput, func(tx *store.Tx, it store.Iteration) error {
		switch it.State {
		case store.StatePaused:
			if !in.Now {
				return nil
			}
		case store.StateRunning, store.StateDraining:
		default:
			return refuse(RefusedInvalid, say("not_running", "iteration", it.ID, "state", it.State), "iteration %s is %s; there is nothing to pause", it.ID, it.State)
		}
		if in.Now {
			runs, err := tx.ActiveRuns(ctx, it.ID)
			if err != nil {
				return err
			}
			for _, r := range runs {
				if r.Result.Takeover != nil {
					continue
				}
				switch r.State {
				case store.RunPreparing, store.RunOpening:
					from := r.State
					r.State, r.EndedAt, r.Result.Error = store.RunCancelled, tx.Now(), "the iteration was paused before the session was sent its task"
					if err := tx.SaveRun(ctx, r, from); err != nil {
						return err
					}
				case store.RunSending, store.RunWorking:
					from := r.State
					r.State, r.Result.PausedAt, r.Result.TopicPaused = store.RunPaused, tx.Now(), false
					if err := tx.SaveRun(ctx, r, from); err != nil {
						return err
					}
					toPause = append(toPause, r)
				}
			}
		}
		if it.State != store.StatePaused {
			u := store.IterationUpdate{State: store.StatePaused, WakeAt: int64p(0)}
			if it.StateReason.Set() && isTempLimitReasonCode(it.StateReason.Code) {
				u.Reason = unsaid()
			}
			if err := tx.UpdateIteration(ctx, it.ID, u); err != nil {
				return err
			}
		}
		prefix := "paused"
		if in.Now {
			prefix = "paused-now"
		}
		_, err := tx.Record(ctx, store.HistoryEntry{IID: it.ID, EventKey: fmt.Sprintf("%s:%s:%d", prefix, it.ID, tx.Now()), Actor: a.label(), Kind: "paused",
			Detail: mustJSON(map[string]any{"from": it.State, "now": in.Now})})
		return err
	})
	if err != nil {
		return res, err
	}
	for _, r := range toPause {
		if err := e.pauseTopic(ctx, r); err != nil {
			e.logf("iteration %s: pause topic %s: %v", r.IID, r.TopicID, err)
		}
	}
	return res, nil
}

// Resume lets a paused iteration start sessions again.
func (e *Engine) Resume(ctx context.Context, a Actor, in IterationInput) (IterationChanged, error) {
	return e.steer(ctx, a, OpResume, in, func(tx *store.Tx, it store.Iteration) error {
		switch it.State {
		case store.StateRunning:
			return nil
		case store.StatePaused, store.StateDraining:
		default:
			return refuse(RefusedInvalid, say("not_paused", "iteration", it.ID, "state", it.State), "iteration %s is %s, not paused", it.ID, it.State)
		}
		if err := tx.UpdateIteration(ctx, it.ID, store.IterationUpdate{State: store.StateRunning}); err != nil {
			return err
		}
		return e.recordControl(ctx, tx, a, it, "resumed")
	})
}

// Complete ends a goal-driven iteration once every task is settled, accepted and landed, and verifiable
// outcome references support the completion judgment. Never auto-completes on an empty list or reply end.
func (e *Engine) Complete(ctx context.Context, a Actor, in CompleteInput) (IterationChanged, error) {
	return e.steer(ctx, a, OpComplete, in.IterationInput, func(tx *store.Tx, it store.Iteration) error {
		if it.Config.Stop != StopGoal {
			return refuse(RefusedInvalid, say("not_goal_iteration", "iteration", it.ID, "stop", it.Config.Stop),
				"iteration %s uses stop mode %q; only goal iterations can be completed explicitly", it.ID, it.Config.Stop)
		}
		if it.State == store.StateCompleted {
			return nil
		}
		if it.State != store.StateRunning && it.State != store.StateDraining {
			return refuse(RefusedInvalid, say("not_running", "iteration", it.ID, "state", it.State),
				"iteration %s is %s; cannot mark goal completed", it.ID, it.State)
		}
		basis := strings.TrimSpace(in.Basis)
		if basis == "" {
			return refuse(RefusedInvalid, say("need_goal_basis"), "goal completion needs a basis explaining how the outcomes meet the criteria")
		}
		if len(basis) > maxText {
			return refuse(RefusedInvalid, say("too_long", "field", "basis", "max", maxText), "basis is longer than %d bytes", maxText)
		}
		activeRuns, err := tx.ActiveRuns(ctx, it.ID)
		if err != nil {
			return err
		}
		for _, r := range activeRuns {
			if r.Role != store.RoleManager || (r.TopicID != "" && r.TopicID != a.ID) {
				return refuse(RefusedInvalid, say("goal_active_runs", "iteration", it.ID),
					"iteration %s still has an active %s run; wait until all work finishes before completing the goal", it.ID, r.Role)
			}
		}
		tasks, err := tx.Tasks(ctx, it.ID)
		if err != nil {
			return err
		}
		outs, err := tx.Outputs(ctx, it.ID)
		if err != nil {
			return err
		}
		byID := make(map[string]store.Task, len(tasks))
		for _, t := range tasks {
			byID[t.ID] = t
		}
		curOut := make(map[string]store.Output, len(tasks))
		for _, o := range outs {
			if o.Delivery.Pending() {
				return refuse(RefusedInvalid, say("goal_landing_pending", "iteration", it.ID),
					"iteration %s still has accepted output waiting to land on the target branch", it.ID)
			}
			if t, ok := byID[o.Task]; ok && o.Rev == t.OutputRev {
				curOut[o.Task] = o
			}
		}
		var doneIDs []string
		doneRev := make(map[string]int)
		for _, t := range tasks {
			if !t.Approved || t.WaitReason != "" || (t.Phase != store.PhaseDone && t.Phase != store.PhaseSkipped && t.Phase != store.PhaseCancelled) {
				return refuse(RefusedInvalid, say("goal_tasks_pending", "task", t.ID, "phase", t.Phase),
					"task %s is not finished (phase=%s, approved=%v, wait=%q); cannot complete goal while tasks remain pending", t.ID, t.Phase, t.Approved, t.WaitReason)
			}
			if t.Phase == store.PhaseDone {
				o, ok := curOut[t.ID]
				if t.OutputRev <= 0 || !ok || !taken(o) || o.Delivery.Pending() {
					return refuse(RefusedInvalid, say("goal_unaccepted_output", "task", t.ID),
						"task %s has no accepted output; cannot complete goal", t.ID)
				}
				for _, need := range t.Needs {
					dep, ok := byID[need]
					if !ok || dep.Phase != store.PhaseDone {
						return refuse(RefusedInvalid, say("goal_unresolved_needs", "task", t.ID, "need", need),
							"task %s depends on %s which is not done", t.ID, need)
					}
				}
				doneIDs = append(doneIDs, t.ID)
				doneRev[t.ID] = o.Rev
			}
		}
		if len(doneIDs) == 0 {
			return refuse(RefusedInvalid, say("goal_no_outcomes", "iteration", it.ID),
				"iteration %s has no completed, accepted task outcomes yet; cannot complete goal on an empty list", it.ID)
		}
		var evidence []string
		for _, raw := range in.Evidence {
			if s := strings.TrimSpace(raw); s != "" {
				evidence = append(evidence, s)
			}
		}
		if len(evidence) == 0 {
			if a.Kind == ActorHuman {
				evidence = doneIDs
			} else {
				return refuse(RefusedInvalid, say("need_goal_evidence"),
					"goal completion must cite at least one completed, accepted task id in evidence")
			}
		}
		for _, ref := range evidence {
			tid, revPart, hasRev := strings.Cut(ref, "@v")
			rev, ok := doneRev[tid]
			if !ok {
				return refuse(RefusedInvalid, say("goal_bad_evidence", "ref", ref),
					"evidence %q does not name a completed, accepted task in iteration %s", ref, it.ID)
			}
			if hasRev {
				wantRev, err := strconv.Atoi(revPart)
				if err != nil || wantRev != rev {
					return refuse(RefusedInvalid, say("goal_bad_evidence", "ref", ref),
						"evidence %q does not match accepted output rev v%d of task %s", ref, rev, tid)
				}
			}
		}
		if err := tx.UpdateIteration(ctx, it.ID, store.IterationUpdate{State: store.StateCompleted, Reason: unsaid(), WakeAt: int64p(0)}); err != nil {
			return err
		}
		_, err = tx.Record(ctx, store.HistoryEntry{
			IID:      it.ID,
			EventKey: fmt.Sprintf("goal-completed:%s:%d", it.ID, tx.Now()),
			Actor:    a.label(),
			Kind:     "goal_completed",
			Detail:   mustJSON(map[string]any{"basis": basis, "evidence": evidence, "tasks": len(tasks), "done": len(doneIDs)}),
		})
		return err
	})
}

// Terminate ends an iteration for good. A session already sent its task goes on, and what it leaves is recorded but
// never taken in or landed; one not sent yet is called off. Its schedules are taken away, and nothing, a restart, a
// schedule or a new task, makes it run again.
func (e *Engine) Terminate(ctx context.Context, a Actor, in IterationInput) (IterationChanged, error) {
	return e.steer(ctx, a, OpTerminate, in, func(tx *store.Tx, it store.Iteration) error {
		if it.State == store.StateTerminated {
			return nil
		}
		runs, err := tx.ActiveRuns(ctx, it.ID)
		if err != nil {
			return err
		}
		for _, r := range runs {
			if r.Result.Takeover != nil {
				continue
			}
			if r.State != store.RunPreparing && r.State != store.RunOpening && r.State != store.RunPaused {
				continue
			}
			from := r.State
			r.State, r.EndedAt, r.Result.Error = store.RunCancelled, tx.Now(), "the iteration was ended before the session was sent its task"
			if err := tx.SaveRun(ctx, r, from); err != nil {
				return err
			}
		}
		if err := tx.UpdateIteration(ctx, it.ID, store.IterationUpdate{State: store.StateTerminated, Reason: unsaid(), WakeAt: int64p(0)}); err != nil {
			return err
		}
		return e.recordControl(ctx, tx, a, it, "terminated")
	})
}

// iterationActions are what the person can do with an iteration as it stands.
func iterationActions(it store.Iteration, landing bool) []string {
	out := []string{}
	switch it.State {
	case store.StateRunning, store.StateDraining:
		out = append(out, "pause", "pause_now", "terminate", "settings")
	case store.StatePaused:
		out = append(out, "resume", "terminate", "settings")
	case store.StateTerminated:
		return out
	default:
		out = append(out, "terminate", "settings")
	}
	if landing {
		out = append(out, "retry_landing")
	}
	return out
}

// SettingsView is an iteration's settings as the person chose them, and the grant they approved for it.
type SettingsView struct {
	Revision     int64          `json:"revision"`
	Config       map[string]any `json:"config"`
	Grant        map[string]any `json:"grant"`
	LimitsStatus *LimitsStatus  `json:"limitsStatus,omitempty"`
}

// Settings shows what an iteration was set up with; nothing here changes it.
func (e *Engine) Settings(ctx context.Context, a Actor, in IterationInput) (SettingsView, error) {
	if err := e.bindIteration(ctx, a, &in.Iteration); err != nil {
		return SettingsView{}, err
	}
	if in.Iteration == "" {
		return SettingsView{}, refuse(RefusedInvalid, say("need_iteration"), "say which iteration")
	}
	it, err := e.iteration(ctx, a, in.Iteration, OpView)
	if err != nil {
		return SettingsView{}, err
	}
	c := it.Config
	cfg := map[string]any{"title": c.Title, "workspace": c.Workspace, "host": c.Host, "root": c.Root, "workers": c.Workers,
		"concurrency": slots(c), "verification": c.Verification, "acceptance": c.Acceptance, "reworkLimit": c.ReworkLimit,
		"planReview": c.PlanReview, "collab": c.Collab, "stop": c.Stop, "direction": c.Direction, "method": c.Method}
	if c.GoalCriteria != "" {
		cfg["goalCriteria"] = c.GoalCriteria
	}
	if c.Constraints != "" {
		cfg["constraints"] = c.Constraints
	}
	if c.TargetBranch != "" {
		cfg["targetBranch"] = c.TargetBranch
	}
	if len(c.Reviewers) > 0 {
		cfg["reviewers"] = c.Reviewers
	}
	if c.Manager != nil {
		cfg["manager"] = c.Manager
	}
	if len(c.Schedules) > 0 {
		cfg["schedules"] = c.Schedules
	}
	if len(c.Commands.Prepare) > 0 || len(c.Commands.Check) > 0 || len(c.Commands.Post) > 0 {
		cfg["commands"] = c.Commands
	}
	if c.Limits != nil && (c.Limits.Active() || c.Limits.Timezone != "") {
		cfg["limits"] = c.Limits
	}
	g := GrantRequest(it.ID, c, it.BaselineOID)
	grant := map[string]any{"roots": g.Roots, "agents": g.Agents, "purposes": g.Purposes, "commands": g.Commands}
	if it.GrantID == "" {
		grant["state"] = "missing"
	} else if got, err := e.gw.GetScopeGrant(ctx, sdk.GetScopeGrantParams{ScopeID: it.ID}); err == nil {
		grant["state"] = "active"
		if got.Grant.RevokedAt != 0 {
			grant["state"] = "revoked"
		}
	}
	tasks, _ := e.st.Tasks(ctx, it.ID)
	return SettingsView{Revision: it.Revision, Config: cfg, Grant: grant, LimitsStatus: e.limitsStatus(ctx, it, tasks, true)}, nil
}

// SessionInput identifies one active session to take over or hand back: by task, topicId, or role.
type SessionInput struct {
	Iteration string `json:"iteration,omitempty"`
	Task      string `json:"task,omitempty"`
	TopicID   string `json:"topicId,omitempty"`
	Role      string `json:"role,omitempty"`
	Reason    string `json:"reason,omitempty"`
	RequestID string `json:"requestId,omitempty"`
}

// SessionChanged answers Takeover and Handback with the session's state and the updated task rows.
type SessionChanged struct {
	Iteration string          `json:"iteration"`
	Task      string          `json:"task,omitempty"`
	RunID     string          `json:"runId"`
	TopicID   string          `json:"topicId"`
	Role      string          `json:"role"`
	TakenOver *store.Takeover `json:"takenOver,omitempty"`
	Outcome   string          `json:"outcome,omitempty"`
	Tasks     []TaskRow       `json:"tasks,omitempty"`
	Needs     int             `json:"needs"`
}

// ControlEvent is the gateway's topic.control.changed payload.
type ControlEvent struct {
	TopicID       string                 `json:"topicId"`
	Action        string                 `json:"action"`
	Actor         sdk.TopicControlActor  `json:"actor"`
	ControlStatus sdk.TopicControlStatus `json:"controlStatus"`
	Reason        string                 `json:"reason,omitempty"`
}

func (e *Engine) findSessionRun(ctx context.Context, a Actor, op Op, in *SessionInput) (store.Iteration, store.Run, error) {
	in.TopicID = strings.TrimSpace(in.TopicID)
	in.Task = strings.TrimSpace(in.Task)
	in.Role = strings.TrimSpace(in.Role)
	if in.TopicID != "" {
		runs, err := e.st.RunsByTopic(ctx, in.TopicID)
		if err != nil {
			return store.Iteration{}, store.Run{}, err
		}
		var found *store.Run
		for i := len(runs) - 1; i >= 0; i-- {
			if runs[i].EndedAt == 0 {
				found = &runs[i]
				break
			}
		}
		if found == nil {
			return store.Iteration{}, store.Run{}, refuse(RefusedInvalid, say("no_active_session"), "no active session for topic %s", in.TopicID)
		}
		if in.Iteration == "" {
			in.Iteration = found.IID
		} else if in.Iteration != found.IID {
			return store.Iteration{}, store.Run{}, refuse(RefusedNotFound, say("no_active_session"), "topic %s does not belong to iteration %s", in.TopicID, in.Iteration)
		}
		it, err := e.iteration(ctx, a, in.Iteration, op)
		if err != nil {
			return store.Iteration{}, store.Run{}, err
		}
		return it, *found, nil
	}
	if err := e.bindIteration(ctx, a, &in.Iteration); err != nil {
		return store.Iteration{}, store.Run{}, err
	}
	if in.Iteration == "" {
		return store.Iteration{}, store.Run{}, refuse(RefusedInvalid, say("need_iteration"), "say which iteration")
	}
	it, err := e.iteration(ctx, a, in.Iteration, op)
	if err != nil {
		return store.Iteration{}, store.Run{}, err
	}
	runs, err := e.st.ActiveRuns(ctx, it.ID)
	if err != nil {
		return store.Iteration{}, store.Run{}, err
	}
	var matched *store.Run
	for i := len(runs) - 1; i >= 0; i-- {
		r := runs[i]
		if r.TopicID == "" {
			continue
		}
		if in.Task != "" && r.Task != in.Task {
			continue
		}
		if in.Role != "" && r.Role != in.Role {
			continue
		}
		if in.Task == "" && in.Role == "" {
			return store.Iteration{}, store.Run{}, refuse(RefusedInvalid, say("need_task"), "say which task, role, or topicId")
		}
		matched = &r
		break
	}
	if matched == nil {
		return store.Iteration{}, store.Run{}, refuse(RefusedInvalid, say("no_active_session"), "no active session found")
	}
	return it, *matched, nil
}

// Takeover hands control of one active session to a person or an agent. Automated plugin operations on that session
// stop immediately while human chat remains open; other sessions and iteration pause state are unaffected.
func (e *Engine) Takeover(ctx context.Context, a Actor, in SessionInput) (SessionChanged, error) {
	it, target, err := e.findSessionRun(ctx, a, OpTakeover, &in)
	if err != nil {
		return SessionChanged{}, err
	}
	if it.State == store.StateTerminated {
		return SessionChanged{}, refuse(RefusedInvalid, say("terminated", "iteration", it.ID), "iteration %s is terminated", it.ID)
	}
	key := requestKey(it, a, in.RequestID)
	reason := strings.TrimSpace(in.Reason)
	var updated store.Run
	needsTopicSync := false
	err = e.st.Tx(ctx, func(tx *store.Tx) error {
		if key != "" {
			if seen, err := tx.Seen(ctx, key); err != nil || seen {
				var rerr error
				updated, rerr = tx.Run(ctx, target.ID)
				if err != nil {
					return err
				}
				return rerr
			}
		}
		r, err := tx.Run(ctx, target.ID)
		if err != nil {
			return err
		}
		if r.EndedAt != 0 || r.TopicID == "" {
			return refuse(RefusedInvalid, say("no_active_session"), "session %s is no longer active", target.ID)
		}
		if r.Result.Takeover == nil {
			r.Result.Takeovers++
			r.Result.Takeover = &store.Takeover{By: a.Ref(), At: tx.Now(), Reason: reason, TopicSynced: false, PriorTurnID: r.TurnID}
			if err := tx.SaveRun(ctx, r, r.State); err != nil {
				return err
			}
			if _, err := tx.Record(ctx, store.HistoryEntry{IID: it.ID, Task: r.Task,
				EventKey: fmt.Sprintf("takeover:%s:%d", r.ID, r.Result.Takeovers), Actor: a.label(), Kind: "session_taken_over",
				Detail: mustJSON(map[string]any{"run": r.ID, "topicId": r.TopicID, "role": r.Role, "reason": reason})}); err != nil {
				return err
			}
			needsTopicSync = true
		} else if !r.Result.Takeover.TopicSynced {
			needsTopicSync = true
		}
		updated = r
		if key == "" {
			return nil
		}
		_, err = tx.Record(ctx, store.HistoryEntry{IID: it.ID, Task: r.Task, EventKey: key, Actor: a.label(), Kind: "request",
			Detail: mustJSON(map[string]string{"op": string(OpTakeover), "run": r.ID})})
		return err
	})
	if err != nil {
		return SessionChanged{}, err
	}
	if needsTopicSync {
		if err := e.takeoverTopic(ctx, updated); err != nil {
			e.logf("iteration %s: takeover topic %s: %v", it.ID, updated.TopicID, err)
		} else if cur, rerr := e.st.Run(ctx, updated.ID); rerr == nil {
			updated = cur
		}
	}
	e.changed(it.ID)
	return e.sessionChanged(ctx, it, updated, "taken_over")
}

func (e *Engine) takeoverTopic(ctx context.Context, run store.Run) error {
	if run.TopicID == "" || run.Result.Takeover == nil {
		return nil
	}
	reason := run.Result.Takeover.Reason
	if reason == "" {
		reason = "session taken over"
	}
	if _, err := e.gw.ControlTopic(ctx, sdk.ControlTopicParams{
		OperationID: fmt.Sprintf("takeover:%s:%d", run.ID, run.Result.Takeovers),
		TopicID:     run.TopicID,
		Action:      sdk.TopicControlActionTakeover,
		Reason:      reason,
	}); err != nil {
		return err
	}
	return e.st.Tx(ctx, func(tx *store.Tx) error {
		r, err := tx.Run(ctx, run.ID)
		if err != nil || r.EndedAt != 0 || r.Result.Takeover == nil {
			return err
		}
		r.Result.Takeover.TopicSynced = true
		return tx.SaveRun(ctx, r, r.State)
	})
}

func (e *Engine) syncTakenOver(ctx context.Context, runID string, a Actor, reason string) error {
	var iid string
	err := e.st.Tx(ctx, func(tx *store.Tx) error {
		r, err := tx.Run(ctx, runID)
		if err != nil || r.EndedAt != 0 {
			return err
		}
		iid = r.IID
		if r.Result.Takeover != nil {
			if !r.Result.Takeover.TopicSynced {
				r.Result.Takeover.TopicSynced = true
				return tx.SaveRun(ctx, r, r.State)
			}
			return nil
		}
		r.Result.Takeovers++
		r.Result.Takeover = &store.Takeover{By: a.Ref(), At: tx.Now(), Reason: strings.TrimSpace(reason), TopicSynced: true, PriorTurnID: r.TurnID}
		if err := tx.SaveRun(ctx, r, r.State); err != nil {
			return err
		}
		_, err = tx.Record(ctx, store.HistoryEntry{IID: r.IID, Task: r.Task,
			EventKey: fmt.Sprintf("takeover:%s:%d", r.ID, r.Result.Takeovers), Actor: a.label(), Kind: "session_taken_over",
			Detail: mustJSON(map[string]any{"run": r.ID, "topicId": r.TopicID, "role": r.Role, "reason": strings.TrimSpace(reason)})})
		return err
	})
	if err == nil && iid != "" {
		e.changed(iid)
	}
	return err
}

// Handback returns a taken-over session to automated control after reconciling its current progress and outputs so
// nothing is lost or executed twice. Handing back while the iteration is paused never starts new tasks.
func (e *Engine) Handback(ctx context.Context, a Actor, in SessionInput) (SessionChanged, error) {
	it, target, err := e.findSessionRun(ctx, a, OpHandback, &in)
	if err != nil {
		return SessionChanged{}, err
	}
	key := requestKey(it, a, in.RequestID)
	if key != "" {
		seen := false
		if err := e.st.Tx(ctx, func(tx *store.Tx) error {
			var serr error
			seen, serr = tx.Seen(ctx, key)
			return serr
		}); err != nil {
			return SessionChanged{}, err
		}
		if seen {
			cur, rerr := e.st.Run(ctx, target.ID)
			if rerr != nil {
				return SessionChanged{}, rerr
			}
			return e.sessionChanged(ctx, it, cur, "")
		}
	}
	if target.Result.Takeover == nil {
		return SessionChanged{}, refuse(RefusedInvalid, say("not_taken_over"), "session %s is not taken over", target.ID)
	}
	reason := strings.TrimSpace(in.Reason)
	if target.TopicID != "" {
		ctrlReason := reason
		if ctrlReason == "" {
			ctrlReason = "session handed back"
		}
		if _, err := e.gw.ControlTopic(ctx, sdk.ControlTopicParams{
			OperationID: fmt.Sprintf("handback:%s:%d", target.ID, target.Result.Takeovers),
			TopicID:     target.TopicID,
			Action:      sdk.TopicControlActionHandback,
			Reason:      ctrlReason,
		}); err != nil && rpcReason(err) != "invalid_transition" {
			return SessionChanged{}, err
		}
	}
	updated, outcome, err := e.reconcileHandback(ctx, it, target.ID, a, reason, key)
	if err != nil {
		return SessionChanged{}, err
	}
	e.changed(it.ID)
	e.Wake(it.ID)
	return e.sessionChanged(ctx, it, updated, outcome)
}

// ControlChanged syncs direct human takeover/handback actions performed on the gateway topic toolbar.
func (e *Engine) ControlChanged(ctx context.Context, ev ControlEvent) error {
	if ev.TopicID == "" || ev.Actor == sdk.TopicControlActorPlugin {
		return nil
	}
	runs, err := e.st.RunsByTopic(ctx, ev.TopicID)
	if err != nil || len(runs) == 0 {
		return err
	}
	var active *store.Run
	for i := len(runs) - 1; i >= 0; i-- {
		if runs[i].EndedAt == 0 {
			active = &runs[i]
			break
		}
	}
	if active == nil {
		return nil
	}
	actor := Actor{Kind: ActorHuman}
	switch {
	case ev.Action == string(sdk.TopicControlActionTakeover) || ev.ControlStatus == sdk.TopicControlStatusTakenOver:
		return e.syncTakenOver(ctx, active.ID, actor, ev.Reason)
	case ev.Action == string(sdk.TopicControlActionHandback):
		if active.Result.Takeover == nil {
			return nil
		}
		it, err := e.st.Iteration(ctx, active.IID)
		if err != nil {
			return err
		}
		if _, _, err := e.reconcileHandback(ctx, it, active.ID, actor, ev.Reason, ""); err != nil {
			return err
		}
		e.changed(it.ID)
		e.Wake(it.ID)
		return nil
	default:
		return nil
	}
}

func (e *Engine) reconcileHandback(ctx context.Context, it store.Iteration, runID string, a Actor, reason, reqKey string) (store.Run, string, error) {
	run, err := e.st.Run(ctx, runID)
	if err != nil {
		return store.Run{}, "", err
	}
	if run.EndedAt != 0 || run.Result.Takeover == nil {
		return run, "", nil
	}
	// Check live gateway topic state before deciding whether work is in-flight, already finished, or needs resuming.
	var got *sdk.GetTopicResult
	if run.TopicID != "" {
		res, gerr := e.gw.GetTopic(ctx, sdk.GetTopicParams{TopicID: run.TopicID})
		if gerr != nil {
			return store.Run{}, "", gerr
		}
		got = &res
	}
	var gitState *store.GitFacts
	if run.Role == store.RoleWork && it.Config.Workspace == WorkspaceWorktree && run.Input.Worktree != "" {
		if g, gerr := e.gitFacts(ctx, it, run.Input); gerr == nil {
			gitState = g
		}
	}
	var updated store.Run
	outcome := ""
	err = e.st.Tx(ctx, func(tx *store.Tx) error {
		curIt, err := tx.Iteration(ctx, it.ID)
		if err != nil {
			return err
		}
		r, err := tx.Run(ctx, runID)
		if err != nil {
			return err
		}
		if r.EndedAt != 0 || r.Result.Takeover == nil {
			updated = r
			return nil
		}
		from := r.State
		seq := r.Result.Takeovers
		priorTurnID := r.Result.Takeover.PriorTurnID
		r.Result.Takeover = nil

		priorAborted := priorTurnID != "" && got != nil && got.LatestTurn != nil &&
			got.LatestTurn.TurnID == priorTurnID && got.LatestTurn.Status == sdk.TopicTurnStatusRunning
		busy := got != nil && (got.Topic.Busy ||
			(got.LatestTurn != nil && got.LatestTurn.Status == sdk.TopicTurnStatusRunning) ||
			(got.Topic.BackgroundTasks != nil && *got.Topic.BackgroundTasks > 0)) && !priorAborted

		var doneFact *store.TurnFact
		if !busy && got != nil && got.LatestTurn != nil && got.LatestTurn.Status == sdk.TopicTurnStatusDone {
			lt := got.LatestTurn
			bg := lt.BackgroundTasks
			if got.Topic.BackgroundTasks != nil {
				bg = got.Topic.BackgroundTasks
			}
			tokens, tokensShort := turnTokens(lt.Usage)
			f := store.TurnFact{TurnID: lt.TurnID, TurnSeq: lt.TurnSeq, Status: string(lt.Status), Background: bg,
				StartedAt: lt.StartedAt, EndedAt: lt.EndedAt, Error: firstNonEmpty(lt.Error, lt.FailureReason, lt.Refused),
				Tokens: tokens, TokensShort: tokensShort}
			if belongs(r, f) && settled(&f) {
				doneFact = &f
				if err := tx.RecordTurnUsage(ctx, store.TurnUsageRecord{
					IID: curIt.ID, TurnKey: turnUsageKey(r.TopicID, r.ID, f), RunID: r.ID, TopicID: r.TopicID,
					TurnID: f.TurnID, TurnSeq: f.TurnSeq, Agent: r.Agent, Role: r.Role,
					Tokens: f.Tokens, TokensShort: f.TokensShort, At: f.EndedAt,
				}); err != nil {
					return err
				}
			}
		}

		alreadyRecorded := false
		if r.Role == store.RoleWork && r.Task != "" {
			outs, oerr := tx.Outputs(ctx, curIt.ID)
			if oerr != nil {
				return oerr
			}
			for _, o := range outs {
				if o.Task == r.Task && o.RunID == r.ID {
					alreadyRecorded = true
					break
				}
			}
		}
		reviewRecorded := false
		if r.Role == store.RoleReview && r.Task != "" && r.Input.OutputRev > 0 {
			if out, oerr := tx.Output(ctx, curIt.ID, r.Task, r.Input.OutputRev); oerr == nil && out.Review != nil {
				reviewRecorded = true
			} else if oerr != nil && !errors.Is(oerr, store.ErrNotFound) {
				return oerr
			}
		}

		worktreeHasCommits := r.Role == store.RoleWork && it.Config.Workspace == WorkspaceWorktree &&
			gitState != nil && gitState.Commits > 0 && hasNewGitCommits(ctx, tx, curIt.ID, r.Task, gitState.Head)
		canCollectDone := doneFact != nil && r.Role != store.RoleReview &&
			(r.Role != store.RoleWork || it.Config.Workspace != WorkspaceWorktree || worktreeHasCommits)
		switch {
		case alreadyRecorded || reviewRecorded:
			r.State, r.EndedAt = store.RunCollected, tx.Now()
			r.Result.PausedAt, r.Result.TopicPaused = 0, false
			outcome = "collected"
		case busy:
			r.State = store.RunWorking
			r.Result.PausedAt, r.Result.TopicPaused = 0, false
			if got.LatestTurn != nil {
				if got.LatestTurn.TurnID != "" {
					r.TurnID = got.LatestTurn.TurnID
				}
				if got.LatestTurn.TurnSeq > 0 {
					r.TurnSeq = got.LatestTurn.TurnSeq
				}
			}
			outcome = "working"
		case canCollectDone:
			r.Result.Last = doneFact
			r.State = store.RunCollecting
			r.Result.PausedAt, r.Result.TopicPaused = 0, false
			outcome = "collecting"
		case worktreeHasCommits:
			r.State, r.EndedAt = store.RunCollected, tx.Now()
			r.Result.PausedAt, r.Result.TopicPaused = 0, false
			m := manifest(store.ReplyFacts{Status: "none"}, gitState, "")
			if _, err := e.newOutput(ctx, tx, curIt, r.Task, r.ID, r.Input.SpecRev, m, ""); err != nil {
				return err
			}
			outcome = "collected"
		default:
			r.State = store.RunPaused
			r.Result.PausedAt = tx.Now()
			r.Result.TopicPaused = false
			if curIt.State == store.StateRunning {
				outcome = "resuming"
			} else {
				outcome = "paused"
			}
		}

		if err := tx.SaveRun(ctx, r, from); err != nil {
			return err
		}
		if _, err := tx.Record(ctx, store.HistoryEntry{IID: curIt.ID, Task: r.Task,
			EventKey: fmt.Sprintf("handback:%s:%d", r.ID, seq), Actor: a.label(), Kind: "session_handed_back",
			Detail: mustJSON(map[string]any{"run": r.ID, "topicId": r.TopicID, "role": r.Role, "outcome": outcome, "reason": reason})}); err != nil {
			return err
		}
		if reqKey != "" {
			if _, err := tx.Record(ctx, store.HistoryEntry{IID: curIt.ID, Task: r.Task, EventKey: reqKey, Actor: a.label(), Kind: "request",
				Detail: mustJSON(map[string]string{"op": string(OpHandback), "run": r.ID})}); err != nil {
				return err
			}
		}
		updated = r
		return nil
	})
	if err != nil {
		return store.Run{}, "", err
	}
	if outcome == "working" {
		e.clearChecked(updated.ID)
	}
	return updated, outcome, nil
}

func hasNewGitCommits(ctx context.Context, tx *store.Tx, iid, taskID, head string) bool {
	if head == "" {
		return false
	}
	t, err := tx.Task(ctx, iid, taskID)
	if err != nil || t.OutputRev == 0 {
		return true
	}
	out, err := tx.Output(ctx, iid, taskID, t.OutputRev)
	if err != nil || out.Manifest.Git == nil {
		return true
	}
	return out.Manifest.Git.Head != head
}

func (e *Engine) sessionChanged(ctx context.Context, it store.Iteration, r store.Run, outcome string) (SessionChanged, error) {
	var ids []string
	if r.Task != "" {
		ids = []string{r.Task}
	}
	ch, err := e.changedRows(ctx, it, ids...)
	if err != nil {
		return SessionChanged{}, err
	}
	return SessionChanged{
		Iteration: it.ID,
		Task:      r.Task,
		RunID:     r.ID,
		TopicID:   r.TopicID,
		Role:      r.Role,
		TakenOver: r.Result.Takeover,
		Outcome:   outcome,
		Tasks:     ch.Tasks,
		Needs:     ch.Needs,
	}, nil
}
