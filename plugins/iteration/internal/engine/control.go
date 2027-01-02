package engine

import (
	"context"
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
		if err := enqueueCompletionNotify(ctx, tx, it, "goal_completed", len(doneIDs), len(tasks)); err != nil {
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
		"planReview": c.PlanReview, "stop": c.Stop, "direction": c.Direction, "method": c.Method}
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
	if len(c.Commands.Check) > 0 {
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
