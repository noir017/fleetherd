package planner

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planreview"
)

func (e *testEnv) must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func (e *testEnv) endTurn(t *testing.T, id string, status gatewayplugin.TopicTurnStatus) {
	t.Helper()
	sess, err := e.st.GetManagerSession(context.Background(), id)
	e.must(t, err)
	e.advance(time.Second)
	emitTurnEnded(t, e.mgr, sess.TopicID, sess.ActiveTurnID, status, 0, 0)
	e.advance(time.Second)
}

// What the person wrote when they sent the plan back reaches the main agent, once for each time they do.
func TestAPlanThatWasSentBackIsRedone(t *testing.T) {
	env, ctx, id := newTestEnv(t), context.Background(), "it"
	env.seedIteration(t, id, "write three texts")
	boss := gatewayplugin.SessionActionContext{Conversation: env.topics.topicID, Agent: "mgr-agent"}
	propose := func(tasks string) {
		t.Helper()
		_, err := env.mgr.HandleProposePlan(ctx, json.RawMessage(`{"tasks":`+tasks+`}`), boss)
		env.must(t, err)
	}
	sendBack := func(version int, note string) {
		t.Helper()
		v, err := env.pr.GetVersion(ctx, id, version)
		env.must(t, err)
		_, err = env.pr.RejectVersion(ctx, planreview.DecideInput{IterationID: id, VersionNo: version, ExpectedFingerprint: v.PlanFingerprint, HumanActor: "human:alice", Note: note})
		env.must(t, err)
		env.advance(time.Second)
	}
	look := func(want int) {
		t.Helper()
		env.must(t, env.mgr.ReconcileIteration(ctx, id))
		if env.topics.sendCalls != want {
			t.Fatalf("the main agent was asked %d times, want %d", env.topics.sendCalls, want)
		}
	}

	_, err := env.mgr.TriggerPlan(ctx, TriggerRequest{IterationID: id})
	env.must(t, err)
	propose(`[{"id":"A","title":"a","acceptanceCriteria":"a"},{"id":"B","title":"b","acceptanceCriteria":"b"},{"id":"C","title":"c","acceptanceCriteria":"c"}]`)
	env.endTurn(t, id, gatewayplugin.TopicTurnStatusDone)
	look(1) // the person has not looked yet

	sendBack(1, "two of them, not three; B quotes A")
	look(2)
	if p := env.topics.lastPrompt; !strings.Contains(p, "version 1") || !strings.Contains(p, "two of them, not three; B quotes A") || !strings.Contains(p, "`iteration_propose_plan`") {
		t.Fatalf("the remark is not in what the main agent was asked:\n%s", p)
	}
	env.endTurn(t, id, gatewayplugin.TopicTurnStatusFailed)
	look(2) // that turn came to nothing: again, but not at once
	env.advance(2 * time.Minute)
	look(3)
	propose(`[{"id":"B","title":"b quotes a","acceptanceCriteria":"b"}]`)
	env.endTurn(t, id, gatewayplugin.TopicTurnStatusDone)
	look(3)

	sendBack(2, "one is enough")
	look(4)
	if p := env.topics.lastPrompt; !strings.Contains(p, "one is enough") || strings.Contains(p, "two of them") {
		t.Fatalf("not the latest remark:\n%s", p)
	}
	env.endTurn(t, id, gatewayplugin.TopicTurnStatusDone) // it leaves it at that
	env.advance(2 * time.Hour)
	look(4)
}

// A plan the main agent did not make is not its to redo.
func TestAPlanOfThePersonThatWasTurnedDownIsLeftAlone(t *testing.T) {
	env, ctx, id := newTestEnv(t), context.Background(), "it"
	env.seedIteration(t, id, "x")
	_, err := env.mgr.EnsurePrimaryTopic(ctx, EnsureTopicRequest{IterationID: id})
	env.must(t, err)
	p, err := env.pr.ProposeVersion(ctx, planreview.ProposeInput{IterationID: id, CreatedBy: "human:alice", Snapshot: &planreview.PlanSnapshot{Direction: "x", Tasks: []planreview.TaskSnapshot{{ID: "A", Title: "a"}}}})
	env.must(t, err)
	_, err = env.pr.RejectVersion(ctx, planreview.DecideInput{IterationID: id, VersionNo: p.Version.VersionNo, ExpectedFingerprint: p.Version.PlanFingerprint, HumanActor: "human:alice", Note: "no"})
	env.must(t, err)
	env.must(t, env.mgr.ReconcileIteration(ctx, id))
	if env.topics.sendCalls != 0 {
		t.Fatalf("the main agent was asked %d times", env.topics.sendCalls)
	}
}

// The main agent finds the goal not reached: it is asked to plan what it said is missing, once for each time it looks.
func TestWhatTheGoalLacksIsPlanned(t *testing.T) {
	env, ctx, id := newTestEnv(t), context.Background(), "it"
	env.seedIteration(t, id, "write three texts and an index")
	boss := gatewayplugin.SessionActionContext{Conversation: env.topics.topicID, Agent: "mgr-agent"}
	accepted := func(taskID string) {
		t.Helper()
		task, err := env.st.GetTask(ctx, id, taskID)
		env.must(t, err)
		_, err = env.st.UpdateTaskStatus(ctx, id, taskID, task.Version, domain.TaskAccepted, "", "ev-"+taskID, "plugin:iteration")
		env.must(t, err)
	}
	check := func() TriggerResult {
		t.Helper()
		res, err := env.mgr.TriggerGoalCheck(ctx, TriggerRequest{IterationID: id})
		env.must(t, err)
		return res
	}
	notYet := func(missing string) {
		t.Helper()
		_, err := env.mgr.HandleAssessGoal(ctx, json.RawMessage(`{"achieved":false,"summary":"not there yet","missingCriteria":["`+missing+`"]}`), boss)
		env.must(t, err)
	}
	lacks := func() string {
		t.Helper()
		it, err := env.st.GetIteration(ctx, id)
		env.must(t, err)
		s, err := env.mgr.GoalLacks(ctx, it)
		env.must(t, err)
		return s
	}

	_, _, err := env.st.CreateTask(ctx, domain.Task{IterationID: id, ID: "A", Title: "a", Source: domain.SourceGoal, Status: domain.TaskQueued}, "ev", "agent:mgr-agent")
	env.must(t, err)
	accepted("A")
	_, err = env.mgr.EnsurePrimaryTopic(ctx, EnsureTopicRequest{IterationID: id})
	env.must(t, err)
	_, err = env.pr.SetPolicy(ctx, id, "auto", "human:alice", "")
	env.must(t, err)

	if res := check(); !res.Invoked || res.RunKind != RunKindGoalCheck {
		t.Fatalf("first look: %+v", res)
	}
	notYet("an index page docs/index.md")
	env.endTurn(t, id, gatewayplugin.TopicTurnStatusDone)

	res := check()
	if !res.Invoked || res.RunKind != RunKindDecompose || !strings.Contains(env.topics.lastPrompt, "an index page docs/index.md") || !strings.Contains(env.topics.lastPrompt, "`iteration_propose_plan`") {
		t.Fatalf("it was not asked for what is missing: %+v\n%s", res, env.topics.lastPrompt)
	}
	_, err = env.mgr.HandleProposePlan(ctx, json.RawMessage(`{"tasks":[{"id":"I","title":"index","acceptanceCriteria":"there"}]}`), boss)
	env.must(t, err)
	env.endTurn(t, id, gatewayplugin.TopicTurnStatusDone)
	accepted("I")

	// Done, so it looks again; this time it plans nothing, and only says once more what is missing.
	if res := check(); !res.Invoked || res.RunKind != RunKindGoalCheck {
		t.Fatalf("second look: %+v", res)
	}
	notYet("a title")
	env.endTurn(t, id, gatewayplugin.TopicTurnStatusDone)
	if res := check(); !res.Invoked || res.RunKind != RunKindDecompose {
		t.Fatalf("not asked again after the second look: %+v", res)
	}
	notYet("a title, still")
	env.endTurn(t, id, gatewayplugin.TopicTurnStatusDone)
	calls := env.topics.sendCalls
	env.advance(2 * time.Hour)
	if res := check(); res.Invoked || res.SkipReason != "plan_unchanged" || env.topics.sendCalls != calls {
		t.Fatalf("asked more than once: %+v", res)
	}
	if got := lacks(); got != "not there yet / a title, still" {
		t.Fatalf("what is missing: %q", got)
	}
}

// Case 5: the main agent says the goal is reached, but the evidence does not hold. It is asked once more and told what
// did not hold; the same assessment is not asked about at every look, and what was accepted is not done again.
func TestAGoalClaimWhoseEvidenceFailedIsAskedAboutOnce(t *testing.T) {
	env, ctx, id := newTestEnv(t), context.Background(), "it"
	env.seedIteration(t, id, "write three texts and an index")
	boss := gatewayplugin.SessionActionContext{Conversation: env.topics.topicID, Agent: "mgr-agent"}
	for _, taskID := range []string{"A", "B", "C"} {
		_, _, err := env.st.CreateTask(ctx, domain.Task{IterationID: id, ID: taskID, Title: "text " + taskID, Source: domain.SourceGoal, Status: domain.TaskQueued}, "ev-"+taskID, "agent:mgr-agent")
		env.must(t, err)
		task, err := env.st.GetTask(ctx, id, taskID)
		env.must(t, err)
		_, err = env.st.UpdateTaskStatus(ctx, id, taskID, task.Version, domain.TaskAccepted, "", "ev-acc-"+taskID, "plugin:iteration")
		env.must(t, err)
	}
	_, err := env.mgr.EnsurePrimaryTopic(ctx, EnsureTopicRequest{IterationID: id})
	env.must(t, err)
	check := func() TriggerResult {
		t.Helper()
		res, err := env.mgr.TriggerGoalCheck(ctx, TriggerRequest{IterationID: id})
		env.must(t, err)
		return res
	}
	claim := func() AssessGoalResult {
		t.Helper()
		res, err := env.mgr.HandleAssessGoal(ctx, json.RawMessage(`{"achieved":true,"summary":"all done","evidence":[{"kind":"artifact","artifactRef":"art-index","summary":"the index"}]}`), boss)
		env.must(t, err)
		return res
	}

	if res := check(); !res.Invoked || res.RunKind != RunKindGoalCheck {
		t.Fatalf("first look: %+v", res)
	}
	if res := claim(); res.Accepted || res.GoalAchieved || res.RejectionReason != "evidence_artifact_not_found:art-index" {
		t.Fatalf("the claim was taken: %+v", res)
	}
	env.endTurn(t, id, gatewayplugin.TopicTurnStatusDone)
	it, err := env.st.GetIteration(ctx, id)
	env.must(t, err)
	if lacks, _ := env.mgr.GoalLacks(ctx, it); !strings.Contains(lacks, "evidence_artifact_not_found:art-index") {
		t.Fatalf("what is lacking is not shown: %q", lacks)
	}

	res := check()
	p := env.topics.lastPrompt
	if !res.Invoked || res.RunKind != RunKindDecompose || !strings.Contains(p, "the evidence did not hold") ||
		!strings.Contains(p, "evidence_artifact_not_found:art-index") || !strings.Contains(p, "`iteration_assess_goal`") {
		t.Fatalf("it was not told what did not hold: %+v\n%s", res, p)
	}
	claim() // it says the same again
	env.endTurn(t, id, gatewayplugin.TopicTurnStatusDone)

	calls := env.topics.sendCalls
	for i := 0; i < 3; i++ {
		env.advance(2 * time.Hour)
		if res := check(); res.Invoked || res.SkipReason != "plan_unchanged" {
			t.Fatalf("look %d asked again: %+v", i, res)
		}
	}
	if env.topics.sendCalls != calls {
		t.Fatalf("the main agent was asked %d more times", env.topics.sendCalls-calls)
	}
	tasks, err := env.st.ListTasks(ctx, id)
	env.must(t, err)
	for _, task := range tasks {
		if task.Status != domain.TaskAccepted || task.CurrentAttempt != 0 {
			t.Fatalf("an accepted task is done again: %+v", task)
		}
	}
	if len(env.starter.started) != 0 {
		t.Fatalf("work was started: %v", env.starter.started)
	}
	sess, err := env.st.GetManagerSession(ctx, id)
	env.must(t, err)
	if sess.GoalAchieved {
		t.Fatal("the goal is taken as reached")
	}
}
