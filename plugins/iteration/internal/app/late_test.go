package app

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/recovery"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// until lets time pass until somebody whose name begins with who is at work. Whoever is asked before that does the job, or
// cannot when it is the main agent that is to be asked.
func (l *life) until(who string) *gateTopic {
	l.t.Helper()
	for range 40 {
		l.deliver()
		l.sweep()
		for _, r := range l.running() {
			if strings.Contains(r.sum.Key, ":retro:") {
				l.finishAs(r, "nothing")
				continue
			}
			if strings.HasPrefix(r.sum.AgentID, who) {
				return r
			}
			l.finishAs(r, map[bool]string{false: "good", true: "cannot"}[who == "b"])
		}
		l.now = l.now.Add(15 * time.Second)
	}
	l.fail("%s never got to work: %v", who, l.states())
	return nil
}

func (l *life) wantDone() {
	l.t.Helper()
	for range 80 {
		l.deliver()
		l.sweep()
		for _, r := range l.running() {
			l.finish(r, true)
		}
		l.now = l.now.Add(15 * time.Second)
	}
	for _, t := range l.tasks() {
		if t.Status != domain.TaskAccepted {
			l.fail("%s is %s(%s), want it done", t.ID, t.Status, t.WaitReason)
		}
	}
	if l.caught() != "" {
		l.fail("the net had to catch: %s", l.caught())
	}
}

func (l *life) wantNobodyAsked() {
	l.t.Helper()
	if rows, err := l.a.listPendingDecisions(l.ctx, l.store(), "it"); err != nil || len(rows) > 0 {
		l.fail("the person is asked: %+v %v", rows, err)
	}
}

// News of a turn that ended, or of a topic that was closed, comes late and more than once. The session has been given
// something else to do since, and that goes on.
func TestLateNewsIsNotTakenForWhatGoesOnNow(t *testing.T) {
	for _, who := range []string{"w", "r", "b"} {
		t.Run(who, func(t *testing.T) {
			l := startLife(t, 1, domain.VerifyAll, 1, true, "T1: a")
			defer l.end()
			top := l.until(who)
			var ended []gatewayplugin.PluginEvent
			for n := range 2 { // the gateway is restarted under it, twice
				l.g.end(top, gatewayplugin.TopicTurnStatusFailed, "restart", "")
				ended = append(ended, l.g.events[len(l.g.events)-1])
				l.deliver()
				l.sweep()
				if top.said != n+2 || !top.sum.Busy {
					l.fail("it was told %d things and busy is %v, want it told again, %d", top.said, top.sum.Busy, n+1)
				}
			}
			turn := top.turn.TurnID
			for range 3 {
				l.g.tell(gatewayplugin.EventTopicClosed, top.sum.TopicID, map[string]string{"topicId": top.sum.TopicID})
				l.g.events = append(l.g.events, ended...)
				l.deliver()
				l.now = l.now.Add(15 * time.Second)
				l.sweep()
			}
			if top.said != 3 || top.turn.TurnID != turn || len(l.running()) != 1 {
				l.fail("late news: told %d things, in turn %s, %d at work; want 3, %s, 1", top.said, top.turn.TurnID, len(l.running()), turn)
			}
			if who != "b" { // a task the main agent looks at is listed as such
				l.wantNobodyAsked()
			}
			l.wantDone()
		})
	}
}

// A rework goes on in the session of the attempt before. What is told late about that attempt's turn, or of its closing, is
// not about the rework.
func TestLateNewsOfTheAttemptBeforeIsNotOfTheRework(t *testing.T) {
	l := startLife(t, 1, domain.VerifyAll, 1, false, "T1: a")
	defer l.end()
	top := l.until("w")
	l.finish(top, true)
	old := l.g.events
	l.g.events = nil
	l.finishAs(l.until("r"), "reject")
	again := l.until("w")
	if again != top || l.tasks()[0].CurrentAttempt != 2 {
		l.fail("the rework is attempt #%d in %s", l.tasks()[0].CurrentAttempt, again.sum.Key)
	}
	said, turn := top.said, top.turn.TurnID
	for range 3 {
		l.g.tell(gatewayplugin.EventTopicClosed, top.sum.TopicID, map[string]string{"topicId": top.sum.TopicID})
		l.g.events = append(l.g.events, old...)
		l.deliver()
		l.now = l.now.Add(15 * time.Second)
		l.sweep()
	}
	if top.said != said || top.turn.TurnID != turn || len(l.running()) != 1 {
		l.fail("told %d things, in turn %s, %d at work; want %d, %s, 1", top.said, top.turn.TurnID, len(l.running()), said, turn)
	}
	l.wantNobodyAsked()
	l.wantDone()
}

var errGoingDown = gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "the gateway is restarting; send it again in a minute", nil)

// A session is closed while its agent is at it, or while something is on its way to it, or the gateway goes down then. That is no failure of the agent:
// it is told its job again, with the tools that the closing took away.
func TestASessionClosedUnderItsAgentIsToldAgain(t *testing.T) {
	for _, who := range []string{"w", "r", "b"} {
		for _, when := range []string{"at work", "as it is told again", "as the gateway goes down"} {
			t.Run(who+" "+when, func(t *testing.T) {
				l := startLife(t, 1, domain.VerifyAll, 1, true, "T1: a")
				defer l.end()
				top := l.until(who)
				tools := top.sum.Tools
				if when == "at work" {
					_, _ = l.g.CloseTopic(l.ctx, gatewayplugin.CloseTopicParams{TopicID: top.sum.TopicID})
				} else {
					l.g.end(top, gatewayplugin.TopicTurnStatusFailed, "restart", "")
					once := true
					l.g.fault = func(call string, after bool) error {
						if call == "send" && once {
							once = false
							if when == "as it is told again" {
								top.sum.Tools = nil
								return denied("topic_closed")
							}
							return errGoingDown
						}
						return nil
					}
				}
				for range 3 {
					l.deliver()
					l.sweep()
					l.now = l.now.Add(15 * time.Second)
				}
				l.g.fault = func(string, bool) error { return nil }
				if !top.sum.Busy || top.said != 2 || !slices.Equal(top.sum.Tools, tools) {
					l.fail("busy %v, told %d things, tools %v; want it at work again with %v", top.sum.Busy, top.said, top.sum.Tools, tools)
				}
				if h, err := l.store().GetAgentHealth(l.ctx, store.AgentIn("it", top.sum.AgentID)); err == nil && who != "b" && h.FailedJob != "" {
					l.fail("it counts against the agent: %+v", h)
				}
				l.wantDone()
			})
		}
	}
}

// An agent's turn ends with nothing handed in. It is not asked for it: a worker's try has failed and is done over, a
// reviewer has not managed. If the plugin was restarted under that turn it does not count, and the agent is told again.
func TestATurnThatEndsWithNothingHandedInIsAFailedTry(t *testing.T) {
	for _, who := range []string{"w", "r"} {
		for _, restarted := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s, restarted %v", who, restarted), func(t *testing.T) {
				l := startLife(t, 1, domain.VerifyAll, 1, true, "T1: a")
				defer l.end()
				top := l.until(who)
				if restarted {
					l.kill()
					l.now = l.now.Add(time.Second)
				}
				l.g.end(top, gatewayplugin.TopicTurnStatusDone, "", "")
				if restarted {
					l.reboot()
				}
				l.quietly(30 * time.Second)
				runs := l.running()
				if len(runs) != 1 {
					l.fail("%d at work", len(runs))
				}
				attempt, reviews := l.tasks()[0].CurrentAttempt, 0
				if all, err := l.store().ListVerificationRuns(context.Background(), "it", "T1"); err == nil {
					reviews = len(all)
				}
				switch {
				case restarted && (runs[0] != top || top.said != 2 || attempt != 1 || reviews > 1):
					l.fail("told %d things, attempt #%d, %d reviews; want it told again", top.said, attempt, reviews)
				case !restarted && who == "w" && attempt != 2, !restarted && who == "r" && (attempt != 1 || reviews != 2):
					l.fail("attempt #%d, %d reviews; want another try", attempt, reviews)
				}
				l.wantDone()
			})
		}
	}
}

// Pausing at once stops the turn. Whenever the plugin comes to hear of that, or if it never does, once the person has let
// the iteration go on it is the pause that stopped it, not the person, and the work is taken up again.
func TestATurnStoppedByAPauseIsTakenUpAgain(t *testing.T) {
	for _, who := range []string{"w", "r"} {
		for _, how := range []string{"in order", "late", "winding down", "winding down, plugin killed", "killed in the resume"} {
			t.Run(who+" "+how, func(t *testing.T) {
				l := startLife(t, 1, domain.VerifyAll, 1, false, "T1: a")
				defer l.end()
				top := l.until(who)
				l.now = l.now.Add(5 * time.Second)
				slow := strings.HasPrefix(how, "winding down")
				l.g.windsDown = slow
				if err := l.view("ui.iteration.lifecycle.pause-immediate", map[string]any{"iterationId": "it"}); err != nil {
					t.Fatal(err)
				}
				if top.sum.Busy != slow {
					l.fail("busy is %v after the pause", top.sum.Busy)
				}
				l.now = l.now.Add(3 * time.Second)
				told := l.g.events
				if how == "in order" {
					l.deliver()
				}
				l.g.events = nil
				resume := func() {
					defer func() { _ = recover() }()
					_ = l.view("ui.iteration.lifecycle.resume", map[string]any{"iterationId": "it"})
				}
				if how == "killed in the resume" {
					l.g.fault = func(call string, _ bool) error {
						if call == "send" {
							panic("killed")
						}
						return nil
					}
					resume()
					l.g.fault = func(string, bool) error { return nil }
					l.now = l.now.Add(3 * time.Second)
					l.reboot()
				}
				resume()
				l.now = l.now.Add(time.Second)
				if how == "late" {
					l.g.events = append(l.g.events, told...)
				}
				if slow {
					l.g.end(top, gatewayplugin.TopicTurnStatusStopped, "", "")
				}
				if how == "winding down, plugin killed" {
					l.reboot()
				}
				for range 4 {
					l.deliver()
					l.sweep()
					l.now = l.now.Add(15 * time.Second)
				}
				l.wantNobodyAsked()
				if n := len(l.running()); n != 1 || l.tasks()[0].CurrentAttempt != 1 {
					l.fail("%d are at work in attempt #%d, want the same one again: %v", n, l.tasks()[0].CurrentAttempt, l.states())
				}
				l.wantDone()
			})
		}
	}
}

// Whoever is done does not stay on as a process, also when nobody heard of its end.
func TestThoseWhoAreDoneAreSentHome(t *testing.T) {
	l := startLife(t, 1, domain.VerifyAll, 1, false, "T1: a\nT2: b")
	defer l.end()
	top := l.until("w")
	l.finish(top, true)
	l.g.events = nil // the plugin was away
	l.reboot()
	if n := l.g.closed[top.sum.TopicID]; n > 1 {
		l.fail("closed %d times", n)
	}
	for range 4 {
		l.now = l.now.Add(15 * time.Second)
		l.sweep()
	}
	if l.g.closed[top.sum.TopicID] == 0 {
		l.fail("the session of T1 was left open")
	}
	if other := l.until("w"); other == top || l.g.closed[other.sum.TopicID] > 0 {
		l.fail("one that is at work was closed")
	}
	l.wantDone()
	closed := fmt.Sprint(l.g.closed)
	for _, top := range l.g.topics {
		if l.g.closed[top.sum.TopicID] == 0 {
			l.fail("%s was left open", top.sum.Key)
		}
	}
	for range 8 {
		l.now = l.now.Add(15 * time.Second)
		l.sweep()
	}
	if now := fmt.Sprint(l.g.closed); now != closed {
		l.fail("closed over and over: %s, then %s", closed, now)
	}
}

// noEntry is a gate that says no to a task, or with "" to all of the iteration, and is nobody's: neither a time, nor an
// agent, nor the person makes it say yes.
func noEntry(to string) scheduler.DispatchGate {
	return scheduler.NewGateFunc("no_entry", func(_ context.Context, in scheduler.DispatchGateContext) (scheduler.GateDecision, error) {
		switch {
		case to == "" && in.Task == nil:
			return scheduler.DenyIteration("no_entry", "for no reason"), nil
		case to != "" && in.Task != nil && in.Task.ID == to:
			return scheduler.DenyTask("no_entry", "for no reason"), nil
		}
		return scheduler.AllowDecision(), nil
	})
}

func (l *life) gateKeeper() *scheduler.Manager {
	l.t.Helper()
	m, err := l.a.SchedulerManager()
	if err != nil {
		l.t.Fatal(err)
	}
	return m
}

// stuck lets time pass, everybody who is asked doing the job, until the net has put something before the person.
func (l *life) stuck() (store.PendingDecisionRow, time.Duration) {
	l.t.Helper()
	start := l.now
	for range 40 {
		l.deliver()
		l.sweep()
		for _, r := range l.running() {
			l.finish(r, true)
		}
		rows, err := l.a.listPendingDecisions(l.ctx, l.store(), "it")
		if err != nil {
			l.t.Fatal(err)
		}
		if i := slices.IndexFunc(rows, func(r store.PendingDecisionRow) bool { return strings.HasPrefix(r.WaitCode, stuckPrefix) }); i >= 0 {
			return rows[i], l.now.Sub(start)
		}
		l.now = l.now.Add(15 * time.Second)
	}
	l.fail("never put before the person: %v", l.states())
	return store.PendingDecisionRow{}, 0
}

// The net itself: what cannot say what it waits for is put before the person after two minutes. The other tasks go on.
func TestWhatNobodySeesToIsPutBeforeThePerson(t *testing.T) {
	l := startLife(t, 1, domain.VerifyNone, 1, false, "T1: a\nT2: b\nT3: c")
	defer l.end()
	l.gateKeeper().RegisterGate(noEntry("T2"))
	row, after := l.stuck()
	if row.TaskID != "T2" || row.WaitCode != "waiting_human_stuck_start" || after < 2*time.Minute || after > 3*time.Minute {
		l.fail("after %s: %+v", after, row)
	}
	if got := l.states(); got[0] != "T1 accepted()" || got[2] != "T3 accepted()" {
		l.fail("the others did not go on: %v", got)
	}
	if said := l.caught(); !strings.Contains(said, "no_entry: for no reason") || !strings.Contains(said, "T2") {
		l.fail("the log does not say where it was: %s", said)
	}
	l.gateKeeper().UnregisterGate("no_entry")
	if err := l.view("ui.iteration.task.reopen", map[string]any{"iterationId": "it", "taskId": "T2"}); err != nil {
		t.Fatal(err)
	}
	l.log.Reset()
	l.wantDone()
}

func TestAnIterationNobodySeesToIsPutBeforeThePerson(t *testing.T) {
	l := startLife(t, 1, domain.VerifyNone, 1, false, "T1: a\nT2: b")
	defer l.end()
	l.gateKeeper().RegisterGate(noEntry(""))
	row, after := l.stuck()
	if row.TaskID != "" || row.WaitCode != stuckIteration || row.IterationID != "it" || !strings.Contains(l.caught(), "no_entry") || after < 2*time.Minute || after > 3*time.Minute {
		l.fail("after %s: %+v", after, row)
	}
	l.gateKeeper().UnregisterGate("no_entry")
	l.log.Reset()
	l.wantDone()
	l.wantNobodyAsked()
}

// T1 holds the only slot, and nobody is at it or was: it is put before the person, and T2 gets the slot.
func TestWhatNobodyIsAtHoldsNoSlot(t *testing.T) {
	l := startLife(t, 1, domain.VerifyNone, 1, false, "T1: a\nT2: b")
	defer l.end()
	top := l.until("w")
	delete(l.g.topics, top.sum.TopicID)
	if err := l.store().WithTx(l.ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(l.ctx, `DELETE FROM attempt_sessions WHERE task_id='T1'`)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if row, after := l.stuck(); row.TaskID != "T1" || row.WaitCode != "waiting_human_stuck_work" || after > 3*time.Minute {
		l.fail("after %s: %+v", after, row)
	}
	if r := l.until("w"); !strings.Contains(r.sum.Key, "T2") {
		l.fail("%s was begun", r.sum.Key)
	}
}

// A review that was turned down waits for a worker, and they all rest. That is something to wait for, not a job left lying.
func TestAReworkWaitsForWorkersWhoRest(t *testing.T) {
	l := startLife(t, 1, domain.VerifyAll, 1, false, "T1: a")
	defer l.end()
	top := l.until("r")
	mgr, err := l.a.RecoveryManager()
	if err != nil {
		t.Fatal(err)
	}
	for _, w := range []string{"w1", "w2"} {
		for range 4 { // it has had its tries
			if _, err := mgr.NoteAgentFailed(l.ctx, recovery.AgentFailure{AgentID: w, Job: "it/T9", Signal: recovery.FailureSignal{ErrorMessage: "fetch failed"}}); err != nil {
				t.Fatal(err)
			}
		}
	}
	l.finishAs(top, "reject")
	for range 40 {
		l.deliver()
		l.sweep()
		l.now = l.now.Add(15 * time.Second)
	}
	if len(l.running()) != 0 || l.caught() != "" {
		l.fail("%d at work while everybody rests; the net: %s", len(l.running()), l.caught())
	}
	l.wantNobodyAsked()
	l.now = l.now.Add(time.Hour)
	l.wantDone()
}

// On record a review is paused; the gateway let it go on long ago, and its turn has ended. What is on record may have been
// told late: the gateway is asked, and the review is not taken for one that waits for the person.
func TestAPauseThatIsOnlyOnRecordHoldsUpNothing(t *testing.T) {
	l := startLife(t, 1, domain.VerifyAll, 1, false, "T1: a")
	defer l.end()
	top := l.until("r")
	l.g.end(top, gatewayplugin.TopicTurnStatusFailed, "limit", "usage limit")
	l.g.events = nil
	if err := l.store().WithTx(l.ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(l.ctx, `UPDATE verification_runs SET outcome='paused', control_status='paused'`)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	for range 40 {
		l.deliver()
		l.sweep()
		for _, r := range l.running() {
			l.finish(r, true)
		}
		l.now = l.now.Add(15 * time.Second)
	}
	l.wantNobodyAsked()
	l.log.Reset()
	l.wantDone()
}

// quietly lets time pass with nobody doing anything, and wants the net to have nothing to say.
func (l *life) quietly(d time.Duration) {
	l.t.Helper()
	for until := l.now.Add(d); l.now.Before(until); l.now = l.now.Add(15 * time.Second) {
		l.deliver()
		l.sweep()
	}
	if l.caught() != "" {
		l.fail("the net had to catch: %s", l.caught())
	}
}

// The person ends a reviewer's session, which leaves the task to them. Opened again, it is reviewed: the work is there.
func TestATaskWhoseReviewWasEndedIsReviewedWhenItIsOpenedAgain(t *testing.T) {
	l := startLife(t, 1, domain.VerifyAll, 1, false, "T1: a")
	defer l.end()
	l.g.control(l.until("r"), "terminate", "human")
	l.quietly(time.Minute)
	if s := l.tasks()[0]; s.Status != domain.TaskBlocked {
		l.fail("it is %s, and the person has just ended it", s.Status)
	}
	if err := l.view("ui.iteration.task.reopen", map[string]any{"iterationId": "it", "taskId": "T1"}); err != nil {
		t.Fatal(err)
	}
	l.quietly(30 * time.Second)
	if r := l.running(); len(r) != 1 || r[0].sum.AgentID[0] != 'r' {
		l.fail("at work: %d", len(r))
	}
	l.wantDone()
	if n := l.tasks()[0].CurrentAttempt; n != 1 {
		l.fail("the work was done %d times", n)
	}
}

// A person, and nobody else, may take what no verification has passed, with a reason. It says so wherever it is shown.
func TestWhatIsAcceptedAnywaySaysSoEverywhere(t *testing.T) {
	l := startLife(t, 1, domain.VerifyAll, 1, false, "T1: a")
	defer l.end()
	l.g.control(l.until("r"), "terminate", "human")
	l.quietly(time.Minute)
	accept := func(reason string) error {
		return l.view("ui.iteration.task.accept", map[string]any{"iterationId": "it", "taskId": "T1", "reason": reason})
	}
	if accept("") == nil {
		l.fail("it was accepted without a reason")
	}
	raw, _ := json.Marshal(map[string]any{"iterationId": "it", "taskId": "T1", "reason": "fine"})
	for _, actor := range []string{"agent", "plugin", ""} {
		if _, err := callView(t, l.reg, gatewayplugin.ViewCallRequest{Instance: "i", View: IterationsViewID, Method: "ui.iteration.task.accept", Params: raw, Context: gatewayplugin.ViewContext{Actor: actor, Operator: "x"}}); err == nil {
			l.fail("%q may accept it", actor)
		}
	}
	if err := accept("fine by me"); err != nil {
		t.Fatal(err)
	}
	l.quietly(30 * time.Second)
	show := func(method string) string {
		raw, _ := json.Marshal(map[string]any{"iterationId": "it", "taskId": "T1"})
		out, err := callView(t, l.reg, gatewayplugin.ViewCallRequest{Instance: "i", View: IterationsViewID, Method: method, Params: raw, Context: humanViewCtx()})
		if err != nil {
			t.Fatal(err)
		}
		said, _ := json.Marshal(out)
		return string(said)
	}
	if said := show("ui.iteration.board"); !strings.Contains(said, `"acceptedAnyway":true`) {
		l.fail("the board: %s", said)
	}
	if said := show("ui.iteration.task.detail"); !strings.Contains(said, `"acceptedAnyway":true`) || !strings.Contains(said, "fine by me") {
		l.fail("the task: %s", said)
	}
	if said := show("ui.iteration.outcomes"); strings.Count(said, `"acceptedAnyway":`) != 2 || !strings.Contains(said, "未通过验收，人工收下：a") {
		l.fail("the report: %s", said)
	}
}

// T1 is skipped: that does not satisfy T2, which waits for it until the person has it done after all.
func TestWhatBuildsOnASkippedTaskWaitsForIt(t *testing.T) {
	l := startLife(t, 1, domain.VerifyNone, 2, false, "T0: a\nT1: b -> T0\nT2: c -> T1")
	defer l.end()
	first := l.until("w")
	if err := l.view("ui.iteration.task.skip", map[string]any{"iterationId": "it", "taskId": "T1"}); err != nil {
		t.Fatal(err)
	}
	l.finish(first, true)
	l.quietly(20 * time.Minute)
	if n := len(l.running()); n != 0 || l.status() != domain.IterationRunning {
		l.fail("%d at work, the iteration is %s", n, l.status())
	}
	if err := l.view("ui.iteration.task.reopen", map[string]any{"iterationId": "it", "taskId": "T1"}); err != nil {
		t.Fatal(err)
	}
	l.quietly(30 * time.Second)
	if r := l.running(); len(r) != 1 || !strings.Contains(r[0].sum.Key, "T1") {
		l.fail("%d at work, want T1 alone", len(r))
	}
	l.wantDone()
}

// Everything is paused from the main topic, for as long as the person likes. That it is over may never be told.
func TestPauseAllIsNoJobLeftLying(t *testing.T) {
	l := startLife(t, 1, domain.VerifyAll, 1, false, "T1: a\nT2: b")
	defer l.end()
	l.until("w")
	l.g.events = nil
	l.g.pauseAll(true)
	slices.Reverse(l.g.events) // the turn that was stopped is told of before the pause that stopped it
	l.quietly(20 * time.Minute)
	l.wantNobodyAsked()
	l.g.pauseAll(false)
	l.g.events = nil
	l.quietly(time.Minute)
	if len(l.running()) != 1 {
		l.fail("%d at work after it is over", len(l.running()))
	}
	l.wantDone()
}

// A permission is taken back while an agent starts under it: it does not get its work, and does once it is allowed again.
func TestAnAgentThatStartsWhenThePermissionGoesIsToldLater(t *testing.T) {
	for _, who := range []string{"w", "r", "b"} {
		t.Run(who, func(t *testing.T) {
			l := startLife(t, 1, domain.VerifyAll, 1, true, "T1: a")
			defer l.end()
			top := l.until(who)
			top.turn.StartedAt = l.g.ms()
			if err := l.view("ui.iteration.grants.revoke-scope", map[string]any{"iterationId": "it", "grantId": l.g.inForce()}); err != nil {
				t.Fatal(err)
			}
			l.quietly(10 * time.Minute)
			if len(l.running()) != 0 || len(l.g.cards) > 0 {
				l.fail("%d at work without a permission, cards %v", len(l.running()), l.g.cards)
			}
			l.allowAgain()
			l.quietly(30 * time.Second)
			if r := l.running(); len(r) != 1 || r[0] != top {
				l.fail("%d at work after it is back", len(r))
			}
			l.wantDone()
		})
	}
}

// The plugin is killed right after it has put a review on record, and before what it is to be opened with. Nobody has been
// asked for anything: it is begun again, and no reviewer is thought the worse of.
func TestAReviewThatWasNeverAskedForIsBegunAgain(t *testing.T) {
	l := startLife(t, 1, domain.VerifyAll, 1, false, "T1: a")
	defer l.end()
	top := l.until("r")
	delete(l.g.topics, top.sum.TopicID)
	delete(l.g.byKey, top.sum.Key)
	for _, q := range []string{`UPDATE verification_runs SET outcome = 'opening', topic_id = '', last_turn_id = ''`, `DELETE FROM session_openings WHERE topic_key LIKE '%:v1'`} {
		if err := l.store().WithTx(l.ctx, func(tx *sql.Tx) error { _, err := tx.ExecContext(l.ctx, q); return err }); err != nil {
			t.Fatal(err)
		}
	}
	l.now = l.now.Add(time.Minute)
	l.reboot()
	l.quietly(30 * time.Second)
	if r := l.running(); len(r) != 1 || r[0].sum.AgentID != "r1" {
		l.fail("%d at work, want r1", len(r))
	}
	health, err := l.store().ListAgentHealth(l.ctx)
	if err != nil || slices.ContainsFunc(health, func(h store.AgentHealthRecord) bool { return h.FailedJob != "" || h.FailureCategory != "" }) {
		l.fail("counted against somebody: %+v %v", health, err)
	}
	l.wantNobodyAsked()
	l.wantDone()
}

// Killed between the two, a session that is on record without what it is to be opened with could only be given up on.
func TestWhatASessionIsOpenedWithIsWrittenDownFirst(t *testing.T) {
	l := startLife(t, 1, domain.VerifyNone, 2, false, "T1: a")
	defer l.end()
	exec := func(q string) {
		t.Helper()
		if err := l.store().WithTx(l.ctx, func(tx *sql.Tx) error { _, err := tx.ExecContext(l.ctx, q); return err }); err != nil {
			t.Fatal(err)
		}
	}
	exec(`CREATE TRIGGER gone BEFORE INSERT ON attempt_sessions BEGIN SELECT RAISE(ABORT, 'the plugin is killed here'); END`)
	if err := l.view("ui.iteration.tasks.add", map[string]any{"iterationId": "it", "text": "T2: b"}); err != nil {
		t.Fatal(err)
	}
	l.sweep()
	exec(`DROP TRIGGER gone`)
	if _, err := l.store().GetSessionOpening(l.ctx, "iter:it:task:T2:a1"); err != nil {
		t.Fatalf("the session came first: %v", err)
	}
	l.wantDone()
}

// The person has paused the only session there may be, or taken it over. Whatever comes after it waits, and they are told
// what for; given back, it goes on, and the row is gone.
func TestASessionThePersonHoldsIsOnTheirList(t *testing.T) {
	for _, what := range []string{"pause", "takeover"} {
		for _, who := range []string{"w", "r"} {
			t.Run(what+" "+who, func(t *testing.T) {
				l := startLife(t, 1, domain.VerifyAll, 1, false, "T1: a\nT2: b")
				defer l.end()
				top := l.until(who)
				l.g.control(top, what, "human")
				l.quietly(20 * time.Minute)
				rows, err := l.a.listPendingDecisions(l.ctx, l.store(), "it")
				if err != nil || len(rows) != 1 || rows[0].Kind != "held_session" || rows[0].TaskID != "T1" || rows[0].TopicID != top.sum.TopicID {
					l.fail("the person is told %+v, %v", rows, err)
				}
				l.giveBack(top)
				l.quietly(30 * time.Second)
				l.wantNobodyAsked()
				l.wantDone()
			})
		}
	}
}
