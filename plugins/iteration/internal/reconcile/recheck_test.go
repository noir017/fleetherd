package reconcile_test

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/dag"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/recovery"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// say hands a task in with the given words: with no file and no commit, they are its result.
func (n *deafNode) say(task, words string) {
	n.t.Helper()
	ctx := context.Background()
	no, err := n.st.GetLatestAttemptNo(ctx, "it", task)
	if err != nil {
		n.t.Fatal(err)
	}
	sess, err := n.st.GetAttemptSession(ctx, "it", task, no)
	if err != nil {
		n.t.Fatal(err)
	}
	if _, err := n.exec.HandleSubmitResult(ctx, json.RawMessage(fmt.Sprintf(`{"summary":%q,"receiptId":"%s-%d"}`, words, task, no)),
		gatewayplugin.SessionActionContext{Conversation: sess.TopicID, Agent: "w"}); err != nil {
		n.t.Fatalf("hand in %s: %v", task, err)
	}
	n.gw.markTurnDone(sess.TopicID)
}

func (n *deafNode) done(task, words string) {
	n.t.Helper()
	n.say(task, words)
	n.settle(task)
	n.verdict(task, passes)
	n.settle(task)
	n.want(task, domain.TaskAccepted)
}

// given records what a task's attempt was given, as the handoff does when the attempt is started.
func (n *deafNode) given(task string, attempt int, from map[string]int) {
	n.t.Helper()
	var b []store.TaskHandoffBinding
	for up, no := range from {
		b = append(b, store.TaskHandoffBinding{IterationID: "it", TaskID: task, AttemptNo: attempt, UpstreamTaskID: up, UpstreamAttemptNo: no})
	}
	if err := n.st.ReplaceHandoffBindings(context.Background(), "it", task, attempt, b); err != nil {
		n.t.Fatal(err)
	}
}

// chain is T1 and T2 -> T1, both accepted, with T3 -> T2 waiting, and T1 opened again.
func chain(t *testing.T) *deafNode {
	t.Helper()
	ctx := context.Background()
	n := newDeafNode(t, 1, "T1", "T2", "T3")
	if _, err := dag.ApplyUpdate(ctx, n.st, "it", dag.GraphUpdate{Add: []dag.EdgeInput{{TaskID: "T2", DependsOnTaskID: "T1"}, {TaskID: "T3", DependsOnTaskID: "T2"}}}, "ev-dag", "human"); err != nil {
		t.Fatal(err)
	}
	n.wake()
	n.done("T1", "one")
	n.wake()
	n.given("T2", 1, map[string]int{"T1": 1})
	n.done("T2", "two")
	t1 := n.want("T1", domain.TaskAccepted)
	if _, err := dag.ReopenTask(ctx, n.st, "it", "T1", t1.Version, "again", "ev-reopen", "human"); err != nil {
		t.Fatal(err)
	}
	n.settle("T1")
	if n.settle("T2") {
		t.Fatal("T1 is being done over: nothing can be said about T2 yet")
	}
	return n
}

func (n *deafNode) ready(task string) bool {
	n.t.Helper()
	n.wake()
	got, err := n.st.GetTask(context.Background(), "it", task)
	if err != nil {
		n.t.Fatal(err)
	}
	return got.Status == domain.TaskRunning
}

func TestWhatStandsOnATaskDoneOverCountsWhenItCameOutTheSame(t *testing.T) {
	n := chain(t)
	n.done("T1", "one")
	reviews := len(runsOf(n, "T2"))
	n.settle("T2")
	if t2 := n.want("T2", domain.TaskAccepted); t2.NeedsRecheck || len(runsOf(n, "T2")) != reviews {
		t.Fatalf("want it to count as it is, marked %v, %d reviews", t2.NeedsRecheck, len(runsOf(n, "T2")))
	}
	if !n.ready("T3") {
		t.Fatal("T3 does not go on")
	}
}

func TestWhatStandsOnATaskDoneOverIsVerifiedOnceWhenItChanged(t *testing.T) {
	n := chain(t)
	n.done("T1", "one, differently")
	if n.ready("T3") {
		t.Fatal("T3 began on a T2 nobody has looked at again")
	}
	n.settle("T2")
	n.want("T2", domain.TaskVerifying)
	n.verdict("T2", passes)
	n.settle("T2")
	t2 := n.want("T2", domain.TaskAccepted)
	if t2.NeedsRecheck || t2.CurrentAttempt != 1 {
		t.Fatalf("want the same attempt accepted, marked %v, attempt %d", t2.NeedsRecheck, t2.CurrentAttempt)
	}
	for range 3 {
		if n.settle("T2") {
			t.Fatal("it was looked at again more than once")
		}
	}
	if !n.ready("T3") {
		t.Fatal("T3 does not go on")
	}
}

func TestTurnedDownThenItIsReworkedLikeAnyOther(t *testing.T) {
	n := chain(t)
	n.done("T1", "one, differently")
	n.settle("T2")
	n.verdict("T2", `{"verdict":"reject","summary":"does not fit","findings":["adapt it"]}`)
	n.settle("T2")
	if t2 := n.want("T2", domain.TaskRunning); t2.CurrentAttempt != 2 {
		t.Fatalf("want a rework, got attempt %d", t2.CurrentAttempt)
	}
}

// T2 may have had an effect outside, a mail that was sent: nothing is begun with it, and the person is asked.
func TestWhatMayHaveHadAnEffectOutsideIsLeftToThePerson(t *testing.T) {
	ctx := context.Background()
	n := chain(t)
	if _, err := n.st.UpsertTaskRecovery(ctx, store.TaskRecoveryRecord{IterationID: "it", TaskID: "T2", ExternalEffectRisk: int(recovery.EffectExternalIrreversible)}); err != nil {
		t.Fatal(err)
	}
	n.done("T1", "one, differently")
	n.settle("T2")
	n.settle("T2")
	if t2 := n.want("T2", domain.TaskBlocked); t2.WaitReason != "unknown_external_outcome_needs_human" || len(runsOf(n, "T2")) != 1 {
		t.Fatalf("it waits for %q, %d reviews", t2.WaitReason, len(runsOf(n, "T2")))
	}
	rows, err := n.st.ListPendingDecisions(ctx, "it")
	if err != nil || len(rows) != 1 || rows[0].TaskID != "T2" {
		t.Fatalf("the person is asked %+v, %v", rows, err)
	}
}

// What T2 stood on was skipped instead of being done over: that is no result, and T2 waits.
func TestASkippedPrerequisiteDoesNotEndARecheck(t *testing.T) {
	n := chain(t)
	t1 := n.want("T1", domain.TaskRunning)
	if _, err := n.st.UpdateTaskStatus(context.Background(), "it", "T1", t1.Version, domain.TaskSkipped, "", "", "human"); err != nil {
		t.Fatal(err)
	}
	if n.settle("T2") || !n.want("T2", domain.TaskAccepted).NeedsRecheck || n.ready("T3") {
		t.Fatal("a skipped task counts as done")
	}
}

// The person accepted it, by the rules that ask them about everything. The same result is not put to them twice.
func TestThePersonIsNotAskedTwiceAboutTheSameResult(t *testing.T) {
	ctx := context.Background()
	n := chain(t)
	n.done("T1", "one, differently")
	if _, err := n.accept.SetPolicy(ctx, store.AcceptancePolicy{IterationID: "it", Mode: store.AcceptanceAllConfirm}, "human", ""); err != nil {
		t.Fatal(err)
	}
	n.settle("T2")
	n.verdict("T2", passes)
	n.settle("T2")
	n.want("T2", domain.TaskAccepted)
	if rec, err := n.st.GetLatestAcceptanceRecord(ctx, "it", "T2"); err != nil || rec.DecisionSource != "recheck" {
		t.Fatalf("%+v, %v", rec, err)
	}
}

// T2 was at work, with the first result of T1, while T1 was done over: it is looked at once it is accepted.
func TestATaskThatWorkedWithWhatIsGoneIsLookedAtAfterwards(t *testing.T) {
	ctx := context.Background()
	n := newDeafNode(t, 2, "T1", "T2")
	if _, err := dag.ApplyUpdate(ctx, n.st, "it", dag.GraphUpdate{Add: []dag.EdgeInput{{TaskID: "T2", DependsOnTaskID: "T1"}}}, "ev-dag", "human"); err != nil {
		t.Fatal(err)
	}
	n.wake()
	n.done("T1", "one")
	n.wake()
	n.given("T2", 1, map[string]int{"T1": 1})
	t1 := n.want("T1", domain.TaskAccepted)
	if _, err := dag.ReopenTask(ctx, n.st, "it", "T1", t1.Version, "again", "ev-reopen", "human"); err != nil {
		t.Fatal(err)
	}
	n.settle("T1")
	n.done("T1", "one, differently")
	n.say("T2", "two")
	n.settle("T2")
	n.verdict("T2", passes)
	n.settle("T2") // accepted, on what is no longer there
	n.settle("T2")
	n.want("T2", domain.TaskVerifying)
	if runs := runsOf(n, "T2"); len(runs) != 2 {
		t.Fatalf("%d reviews, want a second one", len(runs))
	}
}

func runsOf(n *deafNode, task string) []store.VerificationRun {
	n.t.Helper()
	runs, err := n.st.ListVerificationRuns(context.Background(), "it", task)
	if err != nil {
		n.t.Fatal(err)
	}
	return runs
}
