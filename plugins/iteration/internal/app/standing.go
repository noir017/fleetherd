package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/dag"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/limits"
	"github.com/noir017/fleetherd/plugins/iteration/internal/progress"
	"github.com/noir017/fleetherd/plugins/iteration/internal/rework"
	"github.com/noir017/fleetherd/plugins/iteration/internal/roles"
	"github.com/noir017/fleetherd/plugins/iteration/internal/runprofile"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/topicsclient"
	"github.com/noir017/fleetherd/plugins/iteration/internal/version"
)

// The standing rule: an iteration that is neither over nor paused can say at any moment what goes on in it, a turn that
// really runs, something that is due at a time, or something the person has to decide; and so can each job in it that is
// not done. What cannot has been forgotten by whoever was to see to it. After standingPatience its next step is worked
// out anew, and if that does not help either, it is put before the person and holds up nobody else.
//
// It is a net under everything else, not a way to get things done: what lands in it is a defect, and is logged as one.
const standingPatience = 2 * time.Minute

// The wait_reasons of what the net has put before the person. They say what it was at; the page has words for each.
const (
	stuckPrefix    = "waiting_human_stuck_"
	stuckIteration = "waiting_human_stuck_iteration"
)

func stuckAt(t domain.Task) string {
	switch t.Status {
	case domain.TaskQueued, domain.TaskReopened:
		return "waiting_human_stuck_start"
	case domain.TaskVerifying:
		return "waiting_human_stuck_review"
	case domain.TaskPendingAccept:
		return "waiting_human_stuck_accept"
	}
	return "waiting_human_stuck_work"
}

func init() {
	registerSweep("w1.standing", OrderSweepDispatch+90, sweepStanding)
}

// waitsFor is what a job, or an iteration, waits for. Kind "" is the case that must not last.
type waitsFor struct {
	Kind   string `json:"kind"`
	Detail string `json:"detail,omitempty"`
	Until  int64  `json:"until,omitempty"` // of waitTime
}

const (
	waitNothing = ""
	waitTurn    = "turn"   // an agent is at it
	waitSelf    = "plugin" // this plugin is: a landing takes minutes
	waitTime    = "time"   // it is due then
	waitAgents  = "agents" // for one of its agents to be back; each sweep asks
	waitJob     = "job"    // for another job, which answers for itself
	waitPerson  = "person"
	waitTasks   = "tasks" // an iteration that runs on without an end, with nothing left to do
)

// aMomentAgo is how long something that was only just begun is believed to go on without asking the gateway.
const aMomentAgo = time.Minute

// round is one look at an iteration.
type round struct {
	a        *App
	st       *store.Store
	it       domain.Iteration
	now      int64
	tasks    map[string]domain.Task
	order    []string
	graph    dag.ReadyReport
	sessions map[string]store.AttemptSession     // of the latest attempt
	runs     map[string]store.VerificationRun    // still open
	helps    map[string]store.ReworkIntervention // of the main agent, still open
	claims   map[string]store.DispatchClaim
	persons  []store.PendingDecisionRow
}

func (a *App) look(ctx context.Context, st *store.Store, it domain.Iteration) (*round, error) {
	r := &round{
		a: a, st: st, it: it, now: st.NowMs(), tasks: map[string]domain.Task{},
		sessions: map[string]store.AttemptSession{}, runs: map[string]store.VerificationRun{},
		helps: map[string]store.ReworkIntervention{}, claims: map[string]store.DispatchClaim{},
	}
	tasks, err := st.ListTasks(ctx, it.ID)
	if err != nil {
		return nil, err
	}
	for _, t := range tasks {
		r.tasks[t.ID] = t
		r.order = append(r.order, t.ID)
	}
	edges, err := st.ListEdges(ctx, it.ID)
	if err != nil {
		return nil, err
	}
	r.graph = dag.ComputeReady(tasks, edges)
	sessions, err := st.ListAttemptSessions(ctx, it.ID, "")
	if err != nil {
		return nil, err
	}
	for _, s := range sessions {
		if s.AttemptNo >= r.sessions[s.TaskID].AttemptNo {
			r.sessions[s.TaskID] = s
		}
	}
	runs, err := st.ListActiveVerificationRunsByIteration(ctx, it.ID)
	if err != nil {
		return nil, err
	}
	for _, v := range runs {
		r.runs[v.TaskID] = v
	}
	helps, err := st.ListActiveReworkInterventions(ctx)
	if err != nil {
		return nil, err
	}
	for _, h := range helps {
		if h.IterationID == it.ID {
			r.helps[h.TaskID] = h
		}
	}
	claims, err := st.ListActiveDispatchClaims(ctx, it.ID)
	if err != nil {
		return nil, err
	}
	for _, c := range claims {
		r.claims[c.TaskID] = c
	}
	r.persons, err = a.listPendingDecisions(ctx, st, it.ID)
	return r, err
}

// over: nothing is left to do about a task. An accepted one is not, while it is to be looked at again.
func over(t domain.Task) bool {
	return t.Status == domain.TaskAccepted && !t.NeedsRecheck || t.Status == domain.TaskSkipped || t.Status == domain.TaskCancelled
}

// person returns what the person is asked about a task; "" is the iteration as a whole.
func (r *round) person(taskID string) (waitsFor, bool) {
	for _, p := range r.persons {
		if p.TaskID == taskID && p.Kind != "landing_hold" && p.Kind != "suggestion" && p.Kind != "stray_files" && !(taskID == "" && p.WaitCode == stuckIteration) {
			return waitsFor{Kind: waitPerson, Detail: p.Kind + ": " + p.Summary}, true
		}
	}
	return waitsFor{}, false
}

// topic says what goes on in a session on record as at work, going by the gateway: that a session is paused may be on
// record here long after it was given back.
func (r *round) topic(ctx context.Context, topicID, what string, since int64) (waitsFor, error) {
	if r.now-since < aMomentAgo.Milliseconds() {
		return waitsFor{Kind: waitTurn, Detail: what}, nil
	}
	if topicID == "" {
		return waitsFor{}, nil // it never came to be
	}
	topics, err := r.a.TopicsClient()
	if err != nil {
		return waitsFor{}, err
	}
	got, err := topics.GetTopic(ctx, gatewayplugin.GetTopicParams{TopicID: topicID})
	if topicsclient.IsNoSuchTopic(err) {
		return waitsFor{}, nil
	}
	if err != nil {
		return waitsFor{}, err
	}
	switch {
	case !got.Topic.PausedAll && got.Topic.ControlStatus == gatewayplugin.TopicControlStatusPaused && got.Topic.PausedBy == gatewayplugin.TopicControlActorPlugin:
		return waitsFor{Detail: what + " was paused by the plugin, and the iteration goes on"}, nil
	case got.Topic.PausedAll, got.Topic.ControlStatus == gatewayplugin.TopicControlStatusPaused, got.Topic.ControlStatus == gatewayplugin.TopicControlStatusTakenOver:
		return waitsFor{Kind: waitPerson, Detail: what + " is held by the person"}, nil
	case got.Topic.PendingPermission != nil:
		return waitsFor{Kind: waitPerson, Detail: what + " asks for a permission"}, nil
	case got.Topic.Busy, got.LatestTurn != nil && got.LatestTurn.Status == gatewayplugin.TopicTurnStatusRunning:
		return waitsFor{Kind: waitTurn, Detail: what}, nil
	}
	return waitsFor{}, nil
}

// atWork: somebody has the task, an agent or this plugin.
func (r *round) atWork(ctx context.Context, t domain.Task) (waitsFor, error) {
	if s := r.sessions[t.ID]; s.TaskID != "" && !s.State.IsTerminal() {
		return r.topic(ctx, s.TopicID, fmt.Sprintf("work session #%d", s.AttemptNo), s.UpdatedAt)
	}
	if v := r.runs[t.ID]; v.TaskID != "" {
		return r.topic(ctx, v.TopicID, fmt.Sprintf("verification #%d", v.VerificationNo), v.UpdatedAt)
	}
	if h := r.helps[t.ID]; h.TaskID != "" {
		w, err := r.topic(ctx, h.TopicID, fmt.Sprintf("the main agent's look at it #%d", h.InterventionNo), h.UpdatedAt)
		if err == nil && w.Kind == waitNothing {
			// Between two of its turns it rests, for longer each time (rework.tryAgainLocked).
			if r.now-h.UpdatedAt < time.Hour.Milliseconds() {
				w = waitsFor{Kind: waitAgents, Detail: h.AgentID}
			}
		}
		return w, err
	}
	if c := r.claims[t.ID]; c.State == store.ClaimStateClaimed && r.now-c.UpdatedAt < aMomentAgo.Milliseconds() {
		return waitsFor{Kind: waitTurn, Detail: "its session is being opened"}, nil
	}
	if took := r.a.background().runningFor("task:" + r.it.ID + "/" + t.ID); took > longerThanALook {
		return waitsFor{Kind: waitSelf, Detail: "since " + took.Round(time.Second).String()}, nil
	}
	return waitsFor{}, nil
}

// longerThanALook: every sweep looks at every open task, which takes a moment. Whoever is at one for longer has found
// something to do.
const longerThanALook = 5 * time.Second

// task says what t waits for. whole means that it is the iteration as a whole that nobody sees to, not this task.
func (r *round) task(ctx context.Context, t domain.Task) (w waitsFor, whole bool, err error) {
	if w, ok := r.person(t.ID); ok {
		return w, false, nil
	}
	if w, err := r.atWork(ctx, t); err != nil || w.Kind != waitNothing {
		return w, false, err
	}
	// Without the permission nothing is begun, and a session that was cut off is not told to go on either.
	for _, p := range r.persons {
		if p.Kind == "grant_reauth" {
			return waitsFor{Kind: waitPerson, Detail: p.Kind + ": " + p.Summary}, false, nil
		}
	}
	rec, err := r.st.GetTaskRecovery(ctx, r.it.ID, t.ID)
	if err != nil && !errors.Is(err, domain.ErrNotFound) {
		return waitsFor{}, false, err
	}
	stage := store.RecoveryStageWork
	if err == nil && rec.State.Waits() {
		if stage = rec.Stage; rec.NextRetryAt > r.now {
			return waitsFor{Kind: waitTime, Detail: rec.FailureReason, Until: rec.NextRetryAt}, false, nil
		}
		if rec.State == store.RecoveryStateWaitingAuthorization {
			w, _ := r.person("")
			return w, false, nil
		}
	}

	switch t.Status {
	case domain.TaskAccepted: // to be looked at again, once all it was built on is there
		w, _ := r.dependency(t)
		return w, false, nil
	case domain.TaskQueued:
		if w, ok := r.dependency(t); !ok {
			return w, false, nil
		}
		return r.ready(ctx, t, rec.State.Waits())
	case domain.TaskReopened, domain.TaskRunning, domain.TaskFailed:
		if len(r.claims) >= r.it.MaxConcurrency && r.claims[t.ID].TaskID == "" {
			return waitsFor{Kind: waitJob, Detail: "every slot is taken"}, false, nil
		}
		// Whether it is to be tried again, sent back to its worker or put to the main agent: with those out, that waits.
		if stage != store.RecoveryStageReview {
			if w, err := r.agents(ctx, t.ID, domain.RoleWorker); err != nil || w.Kind != waitNothing || t.Status == domain.TaskReopened || rec.State.Waits() {
				return w, false, err
			}
			mgr, err := r.a.ReworkManager()
			if err != nil {
				return waitsFor{}, false, err
			}
			if next, err := mgr.ManagerIsNext(ctx, r.it.ID, t.ID); err != nil {
				return waitsFor{}, false, err
			} else if next || rec.State == store.RecoveryStateExhausted {
				w, err := r.agents(ctx, t.ID, domain.RoleManager)
				return w, false, err
			}
		}
	case domain.TaskVerifying:
		if len(r.runs) >= r.it.MaxConcurrency && r.runs[t.ID].TaskID == "" {
			return waitsFor{Kind: waitJob, Detail: "every reviewer's slot is taken"}, false, nil
		}
		w, err := r.agents(ctx, t.ID, domain.RoleReviewer)
		return w, false, err
	case domain.TaskPendingApproval:
		w, _ := r.person("")
		return w, false, nil
	}
	if stage == store.RecoveryStageReview {
		w, err := r.agents(ctx, t.ID, domain.RoleReviewer)
		return w, false, err
	}
	return waitsFor{}, false, nil
}

// dependency: ok when all that t builds on is there. What is not answers for itself.
func (r *round) dependency(t domain.Task) (w waitsFor, ok bool) {
	for _, d := range r.graph.Info[t.ID].Unsatisfied {
		if _, there := r.tasks[d.TaskID]; !there {
			return waitsFor{}, false
		}
		w = waitsFor{Kind: waitJob, Detail: d.TaskID}
	}
	return w, w.Kind == waitNothing && !t.NeedsRecheck
}

// ready: nothing is missing, so what keeps t back is what keeps the dispatcher from handing it out.
func (r *round) ready(ctx context.Context, t domain.Task, planned bool) (waitsFor, bool, error) {
	sched, err := r.a.SchedulerManager()
	if err != nil {
		return waitsFor{}, false, err
	}
	why, err := sched.WhyNot(ctx, r.it.ID, t.ID)
	if err != nil {
		return waitsFor{}, false, err
	}
	if why != nil && strings.HasPrefix(why.Code, "recovery_") && planned {
		w, err := r.agents(ctx, t.ID, domain.RoleWorker) // recovery hands it out, and waits for the same
		return w, false, err
	}
	switch {
	case why == nil:
		return waitsFor{}, false, nil
	case why.Code == scheduler.CodeSlotsFull, why.Code == "shared_dir_serial_busy":
		return waitsFor{Kind: waitJob, Detail: why.Reason}, false, nil
	case why.Code == scheduler.CodeNoWorker:
		w, err := r.agents(ctx, t.ID, domain.RoleWorker)
		return w, false, err
	}
	lim, err := r.a.LimitsManager()
	if err != nil {
		return waitsFor{}, false, err
	}
	if st, err := lim.Status(ctx, r.it.ID); err != nil {
		return waitsFor{}, false, err
	} else if !st.Allowed && st.NextRunnableAt > r.now {
		return waitsFor{Kind: waitTime, Detail: st.BlockCode, Until: st.NextRunnableAt}, false, nil
	}
	if w, ok := r.person(""); ok { // the permission, or the plan
		return w, false, nil
	}
	if why.Code == codeChangingDirectory {
		for id := range r.tasks { // what is just landing there is let through
			if took := r.a.background().runningFor("task:" + r.it.ID + "/" + id); took > longerThanALook {
				return waitsFor{Kind: waitJob, Detail: id}, false, nil
			}
		}
	}
	return waitsFor{Detail: why.Code + ": " + why.Reason}, why.Scope == scheduler.GateScopeIteration, nil
}

// agents: whether a task waits for one of its agents to be back. With one there that could begin, it does not.
func (r *round) agents(ctx context.Context, taskID string, role domain.RoleName) (waitsFor, error) {
	all, err := r.st.ListRoleCandidates(ctx, r.it.ID)
	if err != nil {
		return waitsFor{}, err
	}
	rec, err := r.a.RecoveryManager()
	if err != nil {
		return waitsFor{}, err
	}
	states, err := rec.AgentStates(ctx)
	if err != nil {
		return waitsFor{}, err
	}
	lim, err := r.a.LimitsManager()
	if err != nil {
		return waitsFor{}, err
	}
	var out waitsFor
	for _, c := range all {
		if c.Role != role {
			continue
		}
		if st := roles.For(r.it.ID+"/"+taskID, states)[c.AgentID]; st.Status != "" && st.Status != roles.AgentAvailable && st.Early == 0 {
			out = waitsFor{Kind: waitAgents, Detail: c.AgentID + ": " + st.Reason}
			continue
		}
		obs, known, err := lim.CheckAgent(ctx, c.AgentID)
		if err != nil {
			return waitsFor{}, err
		}
		if known && !obs.Available {
			out = waitsFor{Kind: waitAgents, Detail: c.AgentID + ": " + obs.Reason, Until: obs.CooldownUntil}
			continue
		}
		return waitsFor{}, nil
	}
	return out, nil
}

// whole says what the iteration itself waits for when none of its tasks is left to do.
func (r *round) whole(ctx context.Context) (waitsFor, error) {
	if w, ok := r.person(""); ok {
		return w, nil
	}
	if s, err := r.st.GetManagerSession(ctx, r.it.ID); err == nil && s.ActiveTurnID != "" {
		return r.topic(ctx, s.TopicID, "the main agent", s.UpdatedAt)
	} else if err != nil && !errors.Is(err, domain.ErrNotFound) {
		return waitsFor{}, err
	} else if err == nil && s.ControlStatus != "" && s.ControlStatus != string(gatewayplugin.TopicControlStatusActive) {
		return waitsFor{Kind: waitPerson, Detail: "the main topic is " + s.ControlStatus}, nil
	}
	last, ok := r.a.standing().evaluated(r.it.ID)
	switch {
	case !ok:
		if _, has, err := r.st.GetRunProfile(ctx, r.it.ID); err != nil || !has {
			return waitsFor{Kind: waitTasks, Detail: "no end was set"}, err
		}
	case last.NextWakeAt > r.now:
		return waitsFor{Kind: waitTime, Detail: last.WaitReason, Until: last.NextWakeAt}, nil
	case last.RuntimeState == runprofile.StateSleeping && last.WaitReason == "idle_waiting_for_tasks":
		return waitsFor{Kind: waitTasks}, nil
	case last.WaitReason == "manager_daily_token_limit_reached":
		return waitsFor{Kind: waitTime, Detail: last.WaitReason, Until: r.now + 24*time.Hour.Milliseconds()}, nil
	}
	if lim, err := r.a.LimitsManager(); err != nil {
		return waitsFor{}, err
	} else if st, err := lim.Status(ctx, r.it.ID); err != nil {
		return waitsFor{}, err
	} else if !st.Allowed && st.NextRunnableAt > r.now && st.BlockCode != limits.CodeDeadlineReached {
		return waitsFor{Kind: waitTime, Detail: st.BlockCode, Until: st.NextRunnableAt}, nil
	}
	return waitsFor{Detail: string(last.RuntimeState) + " " + last.WaitReason + " " + last.ManagerSkipReason}, nil
}

const standingKey = "w1.standing"

// standingWatch remembers since when nobody has been at something. It begins anew with the plugin.
type standingWatch struct {
	mu     sync.Mutex
	seen   map[string]*unseen
	raised map[string]store.PendingDecisionRow // iterations that are stuck as a whole
	evals  map[string]runprofile.EvaluateResult
	looked map[string]time.Duration
}

type unseen struct {
	since     time.Duration
	last      time.Duration // when it was found so last: a task that was done meanwhile, or a pause, begins it anew
	rethought time.Duration // 0: not yet
}

func (a *App) standing() *standingWatch {
	if v, ok := a.service(standingKey); ok {
		return v.(*standingWatch)
	}
	return a.setService(standingKey, &standingWatch{
		seen: map[string]*unseen{}, raised: map[string]store.PendingDecisionRow{}, evals: map[string]runprofile.EvaluateResult{}, looked: map[string]time.Duration{},
	}).(*standingWatch)
}

func (w *standingWatch) evaluated(iterationID string) (runprofile.EvaluateResult, bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	res, ok := w.evals[iterationID]
	return res, ok
}

func (w *standingWatch) remember(iterationID string, res runprofile.EvaluateResult) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.evals[iterationID] = res
}

type verdict int

const (
	verdictWait verdict = iota
	verdictRethink
	verdictRaise
)

// judge notes that nobody was at key now, and says what is to be done about it.
func (w *standingWatch) judge(key string, now time.Duration) (verdict, time.Duration) {
	w.mu.Lock()
	defer w.mu.Unlock()
	s := w.seen[key]
	if s != nil && now-s.last >= standingPatience {
		s = nil
	}
	if s != nil {
		s.last = now
	}
	switch {
	case s == nil:
		w.seen[key] = &unseen{since: now, last: now}
	case s.rethought == 0 && now-s.since >= standingPatience:
		s.rethought = now
		return verdictRethink, now - s.since
	case s.rethought != 0 && now-s.rethought >= standingPatience:
		delete(w.seen, key)
		return verdictRaise, now - s.since
	}
	return verdictWait, 0
}

func (w *standingWatch) fine(key string) {
	w.mu.Lock()
	defer w.mu.Unlock()
	delete(w.seen, key)
	delete(w.raised, key)
}

// clock is real time, whatever becomes of the time of day; without a gateway (unit tests) it is the test's.
func (a *App) standingClock(st *store.Store) time.Duration {
	if a.background().inline {
		return time.Duration(st.NowMs()) * time.Millisecond
	}
	return progress.Clock()
}

// looksEvery keeps the rule from being checked with every nudge.
const looksEvery = 10 * time.Second

func sweepStanding(ctx context.Context, a *App, it domain.Iteration) error {
	st, err := a.Store()
	if err != nil {
		return err
	}
	w, now := a.standing(), a.standingClock(st)
	w.mu.Lock()
	if last, ok := w.looked[it.ID]; ok && now-last < looksEvery {
		w.mu.Unlock()
		return nil
	}
	w.looked[it.ID] = now
	w.mu.Unlock()
	if a.pausedAll(ctx) {
		// The person holds everything. Whether they still do is asked anew: the news that it is over may be lost.
		a.askAboutPauseAll()
		return nil
	}

	r, err := a.look(ctx, st, it)
	if err != nil {
		return err
	}
	var errs []error
	open, stuck := 0, waitsFor{}
	wholeStuck := false
	for _, id := range r.order {
		t := r.tasks[id]
		if over(t) {
			continue
		}
		open++
		wait, whole, err := r.task(ctx, t)
		if err != nil {
			errs = append(errs, err) // nobody could look: that says nothing about the task
			continue
		}
		key := it.ID + "/" + id
		if wait.Kind != waitNothing || whole {
			w.fine(key)
			if whole {
				wholeStuck, stuck = true, wait
			}
			continue
		}
		errs = append(errs, a.nobodySeesTo(ctx, st, r, t, wait, now))
	}
	if open == 0 {
		if stuck, err = r.whole(ctx); err != nil {
			return errors.Join(append(errs, err)...)
		}
		wholeStuck = stuck.Kind == waitNothing
	}
	if key := it.ID + "/"; !wholeStuck {
		w.fine(key)
	} else if v, after := w.judge(key, now); v == verdictRethink {
		a.logStanding(it.ID, "", after, stuck.Detail, "looked over again")
		a.nudge(it.ID)
	} else if v == verdictRaise {
		a.logStanding(it.ID, "", after, stuck.Detail, "put before the person")
		w.mu.Lock()
		w.raised[key] = store.PendingDecisionRow{
			ID: "stuck:" + it.ID, Kind: "blocked", IterationID: it.ID, IterationTitle: it.Title, TargetTab: "board",
			Summary: stuckIteration, WaitCode: stuckIteration, CreatedAt: st.NowMs(),
		}
		w.mu.Unlock()
		a.viewHub().NotifyStoreChange()
		_, _ = a.badgeHub().SyncNow(ctx)
	}
	return errors.Join(errs...)
}

// nobodySeesTo deals with one task that cannot say what it waits for.
func (a *App) nobodySeesTo(ctx context.Context, st *store.Store, r *round, t domain.Task, wait waitsFor, now time.Duration) error {
	v, after := a.standing().judge(r.it.ID+"/"+t.ID, now)
	if v == verdictWait {
		return nil
	}
	at := r.stoppedAt(ctx, t, wait)
	coord, err := a.ReconcileCoordinator()
	if err != nil {
		return err
	}
	did, err := coord.Rethink(ctx, r.it.ID, t.ID)
	if err != nil {
		return err
	}
	if v == verdictRethink {
		if did == "" {
			did = "looked over again"
		}
		a.logStanding(r.it.ID, t.ID, after, at, did)
		a.nudgeTask(r.it.ID, t.ID)
		a.nudge(r.it.ID)
		return nil
	}
	a.logStanding(r.it.ID, t.ID, after, at, "put before the person")
	rep, _ := json.Marshal(rework.BlockReport{
		IterationID: r.it.ID, TaskID: t.ID, BlockedAt: st.NowMs(), StuckOn: at,
		Reason:         fmt.Sprintf("Nothing has gone on with it for %s, nothing was due, and working out its next step anew did not help.", after.Round(time.Minute)),
		DecisionNeeded: "Have it done again, or skip it. The other tasks go on.",
	})
	_, err = st.UpdateTaskReworkDirective(ctx, r.it.ID, t.ID, store.ReworkStateBlockedHuman, "", "", "", "", string(rep),
		domain.TaskBlocked, stuckAt(t), "task.stuck", fmt.Sprintf("evt-stuck:%s:%s:%d", r.it.ID, t.ID, st.NowMs()), "plugin:iteration")
	return err
}

// stoppedAt puts in words where a task was left lying.
func (r *round) stoppedAt(ctx context.Context, t domain.Task, wait waitsFor) string {
	parts := []string{string(t.Status)}
	if t.WaitReason != "" {
		parts[0] += "(" + t.WaitReason + ")"
	}
	if s := r.sessions[t.ID]; s.TaskID != "" {
		parts = append(parts, fmt.Sprintf("work session #%d %s %s", s.AttemptNo, s.State, s.OutcomeReason))
	}
	if t.CurrentAttempt > r.sessions[t.ID].AttemptNo {
		parts = append(parts, fmt.Sprintf("attempt #%d without a session", t.CurrentAttempt))
	}
	if v, err := r.st.GetLatestVerificationRun(ctx, r.it.ID, t.ID); err == nil {
		parts = append(parts, fmt.Sprintf("verification #%d of attempt #%d %s %s", v.VerificationNo, v.AttemptNo, v.Outcome, v.OutcomeReason))
	}
	if acc, err := r.st.GetLatestAcceptanceRecord(ctx, r.it.ID, t.ID); err == nil {
		parts = append(parts, fmt.Sprintf("acceptance #%d %s %s", acc.AcceptanceNo, acc.Status, acc.Reason))
	}
	if c := r.claims[t.ID]; c.TaskID != "" {
		parts = append(parts, fmt.Sprintf("holds a slot (%s, attempt #%d)", c.State, c.AttemptNo))
	}
	if rec, err := r.st.GetTaskRecovery(ctx, r.it.ID, t.ID); err == nil && rec.State != store.RecoveryStateNormal {
		parts = append(parts, fmt.Sprintf("recovery %s of %s #%d", rec.State, rec.Stage, rec.LastAttemptNo))
	}
	if _, ok := r.dependency(t); !ok {
		for _, d := range r.graph.Info[t.ID].Unsatisfied {
			recheck := ""
			if d.NeedsRecheck {
				recheck = ", to be looked at again"
			}
			parts = append(parts, fmt.Sprintf("builds on %s, which is %s%s", d.TaskID, d.Status, recheck))
		}
		if t.NeedsRecheck {
			parts = append(parts, "is to be looked at again itself")
		}
	}
	if wait.Detail != "" {
		parts = append(parts, wait.Detail)
	}
	return strings.Join(slices.DeleteFunc(parts, func(s string) bool { return s == "" }), ", ")
}

func (a *App) logStanding(iterationID, taskID string, after time.Duration, at, did string) {
	what := "iteration " + iterationID
	if taskID != "" {
		what = "task " + iterationID + "/" + taskID
	}
	_, _ = fmt.Fprintf(a.logger, "[%s] %s waited for nobody for %s: %s. It was %s.\n", version.PluginID, what, after.Round(time.Second), at, did)
}

// stuckIterations are the rows of "waiting for me" that no task stands for.
func (a *App) stuckIterations(ctx context.Context, st *store.Store, filter string) []store.PendingDecisionRow {
	w := a.standing()
	w.mu.Lock()
	rows := make([]store.PendingDecisionRow, 0, len(w.raised))
	for _, r := range w.raised {
		rows = append(rows, r)
	}
	w.mu.Unlock()
	for i := range rows {
		if mgr, err := a.PlannerManager(); err == nil {
			if it, err := st.GetIteration(ctx, rows[i].IterationID); err == nil {
				rows[i].Detail, _ = mgr.GoalLacks(ctx, it)
			}
		}
	}
	return slices.DeleteFunc(rows, func(r store.PendingDecisionRow) bool {
		it, err := st.GetIteration(ctx, r.IterationID)
		return filter != "" && filter != r.IterationID || err != nil || it.Status != domain.IterationRunning
	})
}
