package rework

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/recovery"
	"github.com/noir017/fleetherd/plugins/iteration/internal/roles"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

var errClosed = gatewayplugin.NewRPCError(gatewayplugin.ErrCodeConnectionClosed, "Connection closed", nil)

func (e *testEnv) task(t *testing.T, id string) domain.Task {
	t.Helper()
	task, err := e.st.GetTask(context.Background(), "iter-1", id)
	if err != nil {
		t.Fatal(err)
	}
	return task
}

func (e *testEnv) reconcile(t *testing.T) ReconcileReport {
	t.Helper()
	rep, err := e.mgr.Reconcile(context.Background())
	if err != nil || rep.Errors > 0 {
		t.Fatalf("reconcile: %+v, %v", rep, err)
	}
	return rep
}

var failedWork = TriggerInput{
	IterationID: "iter-1", TaskID: "T1", TriggerKey: "work:iter-1:T1:a1", Source: SourceExecutionFailed, AttemptNo: 1, Reason: "keeps ending in an error",
}

func TestAFailureCanGoStraightToTheMainAgentOrThePerson(t *testing.T) {
	ctx := context.Background()
	env := newTestEnv(t, true)
	env.seedTaskWithAttempt(t, "T1")
	toManager := failedWork
	toManager.To = recovery.LastManager
	if res, err := env.mgr.HandleTrigger(ctx, toManager); err != nil || res.Action != ActionManagerIntervene || res.ReworkCount != 0 {
		t.Fatalf("to the main agent: %+v, %v", res, err)
	}

	env = newTestEnv(t, true)
	env.seedTaskWithAttempt(t, "T1")
	toPerson := failedWork
	toPerson.To, toPerson.WaitReason, toPerson.Decision = recovery.LastPerson, "waiting_human_environment", "Set a git identity."
	for range 2 {
		res, err := env.mgr.HandleTrigger(ctx, toPerson)
		if err != nil || res.BlockReport == nil || res.BlockReport.DecisionNeeded != "Set a git identity." || res.ReworkCount != 0 || res.ManagerInterventions != 0 {
			t.Fatalf("to the person: %+v, %v", res, err)
		}
	}
	if task := env.task(t, "T1"); task.Status != domain.TaskBlocked || task.WaitReason != "waiting_human_environment" {
		t.Fatalf("%s(%s)", task.Status, task.WaitReason)
	}
}

// Everybody out of quota is no reason to wake the person: nothing is counted or written down until one is back.
func TestWithEveryAgentRestingAReworkWaitsForThem(t *testing.T) {
	ctx := context.Background()
	env := newTestEnv(t, true)
	env.seedTaskWithAttempt(t, "T1")
	out := map[string]roles.AgentAvailability{}
	env.mgr.availability = AvailabilityFunc(func(context.Context, string) (map[string]roles.AgentAvailability, error) { return out, nil })
	for _, id := range []string{"worker-a", "worker-b", "manager-1"} {
		out[id] = roles.AgentAvailability{Status: roles.AgentQuotaExhausted}
	}
	before := env.task(t, "T1")
	for _, to := range []recovery.Last{"", recovery.LastManager} {
		in := failedWork
		in.To = to
		if _, err := env.mgr.HandleTrigger(ctx, in); !errors.Is(err, recovery.ErrNotNow) {
			t.Fatalf("to %q: want ErrNotNow, got %v", to, err)
		}
	}
	if now := env.task(t, "T1"); now.Status != before.Status || now.WaitReason != before.WaitReason {
		t.Fatalf("the task was touched: %s(%s)", now.Status, now.WaitReason)
	}
	delete(out, "worker-b")
	if res, err := env.mgr.HandleTrigger(ctx, failedWork); err != nil || res.AgentID != "worker-b" || res.ReworkCount != 1 {
		t.Fatalf("one is back: %+v, %v", res, err)
	}
}

func TestTheMainAgentsSessionCutOffWhileOpeningIsOpened(t *testing.T) {
	ctx := context.Background()
	env := newTestEnv(t, true)
	env.seedTaskWithAttempt(t, "T1")
	env.topics.openErr = errClosed
	in := failedWork
	in.To = recovery.LastManager
	if res, err := env.mgr.HandleTrigger(ctx, in); err != nil || res.Action != ActionManagerIntervene || res.TopicID != "" {
		t.Fatalf("cut off: %+v, %v", res, err)
	}
	env.reconcile(t)
	if task := env.task(t, "T1"); task.WaitReason != "manager_intervention_active" {
		t.Fatalf("the gateway is still away: %s(%s)", task.Status, task.WaitReason)
	}
	env.topics.openErr = nil
	env.reconcile(t)
	iv, err := env.st.GetReworkIntervention(ctx, "iter-1", "T1", 1)
	if err != nil || iv.State != store.InterventionRunning || iv.TopicID == "" {
		t.Fatalf("%+v, %v", iv, err)
	}
	if ivs, _ := env.st.ListReworkInterventions(ctx, "iter-1", "T1"); len(ivs) != 1 {
		t.Fatalf("one intervention, got %d", len(ivs))
	}
}

func TestADecisionNobodyStartedIsStartedLater(t *testing.T) {
	ctx := context.Background()
	for _, action := range []string{actionReworkDecided, actionManagerDecided} {
		env := newTestEnv(t, true)
		env.seedTaskWithAttempt(t, "T1")
		if _, _, _, err := env.st.RecordReworkDecision(ctx, store.RecordReworkDecisionInput{
			IterationID: "iter-1", TaskID: "T1", TriggerKey: failedWork.TriggerKey, Source: string(failedWork.Source), Counted: true,
			IncrementRework: action == actionReworkDecided, IncrementManager: action == actionManagerDecided,
			ActionTaken: action, NewState: store.ReworkStateReworking, Reason: "killed right here", FindingsJSON: "[]", EvidenceJSON: "[]",
			TaskStatus: domain.TaskRunning, EventKind: "rework.started", Actor: "test",
		}); err != nil {
			t.Fatal(err)
		}
		if key, err := env.mgr.Unfinished(ctx, "iter-1", "T1"); err != nil || key != failedWork.TriggerKey {
			t.Fatalf("%s: unfinished = %q, %v", action, key, err)
		}
		opened := len(env.topics.openCalls)
		for range 2 {
			if err := env.mgr.Resume(ctx, "iter-1", "T1"); err != nil {
				t.Fatalf("%s: %v", action, err)
			}
		}
		st, _ := env.st.GetTaskReworkState(ctx, "iter-1", "T1")
		sent := len(env.topics.openCalls) - opened + len(env.topics.sendCalls)
		if key, _ := env.mgr.Unfinished(ctx, "iter-1", "T1"); key != "" || sent != 1 || st.ReworkCount+st.ManagerInterventions != 1 {
			t.Fatalf("%s: unfinished %q, sent %d, counts %d+%d", action, key, sent, st.ReworkCount, st.ManagerInterventions)
		}
	}
}

func TestAFailedTurnOfTheMainAgentIsNotItsAnswer(t *testing.T) {
	ctx := context.Background()
	start := func(t *testing.T) (*testEnv, string, func(status gatewayplugin.TopicTurnStatus, reason, text string)) {
		env := newTestEnv(t, true)
		env.seedTaskWithAttempt(t, "T1")
		in := failedWork
		in.To = recovery.LastManager
		res, err := env.mgr.HandleTrigger(ctx, in)
		if err != nil {
			t.Fatal(err)
		}
		n := 0
		return env, res.TopicID, func(status gatewayplugin.TopicTurnStatus, reason, text string) {
			n++
			env.topics.latestTurns[res.TopicID] = &gatewayplugin.TopicTurnRecord{
				TurnID: strings.Repeat("t", n), Status: status, FailureReason: reason, Error: text, EndedAt: env.now.UnixMilli(),
			}
		}
	}

	t.Run("an overloaded service", func(t *testing.T) {
		env, _, ended := start(t)
		for try := 1; try <= maxManagerTries; try++ {
			ended(gatewayplugin.TopicTurnStatusFailed, "", "API Error: 529 overloaded_error")
			env.reconcile(t)
			if len(env.topics.sendCalls) != try-1 {
				t.Fatalf("try %d: asked again without a wait", try)
			}
			env.now = env.now.Add(5 * time.Minute)
			env.reconcile(t)
			if len(env.topics.sendCalls) != try || !strings.Contains(env.topics.sendCalls[try-1].Text, "keeps ending in an error") {
				t.Fatalf("try %d: want the whole question again, got %+v", try, env.topics.sendCalls)
			}
		}
		ended(gatewayplugin.TopicTurnStatusFailed, "", "API Error: 529 overloaded_error")
		env.reconcile(t)
		if task := env.task(t, "T1"); task.WaitReason != "waiting_human_manager_failed" {
			t.Fatalf("in the end the person: %s(%s)", task.Status, task.WaitReason)
		}
	})
	t.Run("out of quota", func(t *testing.T) {
		env, _, ended := start(t)
		out := map[string]roles.AgentAvailability{}
		env.mgr.availability = AvailabilityFunc(func(context.Context, string) (map[string]roles.AgentAvailability, error) { return out, nil })
		env.mgr.onAgentFailed = func(_ context.Context, id string, _ recovery.FailureSignal) {
			out[id] = roles.AgentAvailability{Status: roles.AgentQuotaExhausted}
		}
		ended(gatewayplugin.TopicTurnStatusFailed, "limit", "session limit")
		for range 5 {
			env.reconcile(t)
			env.now = env.now.Add(time.Hour)
		}
		if len(env.topics.sendCalls) != 0 || env.task(t, "T1").WaitReason != "manager_intervention_active" {
			t.Fatalf("while it rests: %d sent, %s", len(env.topics.sendCalls), env.task(t, "T1").WaitReason)
		}
		clear(out)
		if env.reconcile(t); len(env.topics.sendCalls) != 1 {
			t.Fatalf("it is back: %d sent", len(env.topics.sendCalls))
		}
	})
	t.Run("a gateway that is away, or was restarted", func(t *testing.T) {
		env, topic, _ := start(t)
		env.topics.getErr = errClosed
		if rep, err := env.mgr.Reconcile(ctx); err != nil || rep.Errors != 1 || env.task(t, "T1").WaitReason != "manager_intervention_active" {
			t.Fatalf("away: %+v, %v, %s", rep, err, env.task(t, "T1").WaitReason)
		}
		env.topics.getErr = nil
		delete(env.topics.latestTurns, topic)
		if env.reconcile(t); len(env.topics.sendCalls) != 1 {
			t.Fatalf("restarted: %d sent", len(env.topics.sendCalls))
		}
	})
	t.Run("paused or taken over by the person, and given back", func(t *testing.T) {
		for _, held := range []string{`"controlStatus":"paused"`, `"controlStatus":"taken_over"`, `"controlStatus":"active","pausedAll":true`} {
			env, topic, ended := start(t)
			tell := func(what string) {
				t.Helper()
				if err := env.mgr.HandleTopicEvent(ctx, gatewayplugin.PluginEvent{Type: gatewayplugin.EventTopicControlChanged, Object: topic, Data: []byte(`{"actor":"human",` + what + `}`)}); err != nil {
					t.Fatal(err)
				}
			}
			tell(held)
			ended(gatewayplugin.TopicTurnStatusStopped, "", "")
			tell(`"controlStatus":"active"`)
			delete(env.topics.latestTurns, topic) // its new turn
			if w := env.task(t, "T1").WaitReason; w != "manager_intervention_active" || len(env.topics.sendCalls) != 1 {
				t.Fatalf("%s: %s, %d sent", held, w, len(env.topics.sendCalls))
			}
		}
	})
	t.Run("stopped by the person", func(t *testing.T) {
		env, _, ended := start(t)
		ended(gatewayplugin.TopicTurnStatusStopped, "", "")
		env.reconcile(t)
		if w := env.task(t, "T1").WaitReason; w != "waiting_human_manager_failed" || len(env.topics.sendCalls) != 0 {
			t.Fatalf("%s, %d sent", w, len(env.topics.sendCalls))
		}
	})
}
