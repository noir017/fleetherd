package reconcile_test

import (
	"context"
	"encoding/json"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/reconcile"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func (n *deafNode) setTask(id string, status domain.TaskStatus, why string) {
	n.t.Helper()
	task, err := n.st.GetTask(context.Background(), "it", id)
	if err == nil {
		_, err = n.st.UpdateTaskStatus(context.Background(), "it", id, task.Version, status, why, "", "test")
	}
	if err != nil {
		n.t.Fatal(err)
	}
}

func (n *deafNode) decided(id string, state store.RecoveryState, no int) {
	n.t.Helper()
	rec, _ := n.st.GetTaskRecovery(context.Background(), "it", id)
	rec.IterationID, rec.TaskID, rec.Stage, rec.State, rec.LastAttemptNo = "it", id, store.RecoveryStageWork, state, no
	if _, err := n.st.UpsertTaskRecovery(context.Background(), rec); err != nil {
		n.t.Fatal(err)
	}
}

func (n *deafNode) turnFailed(topicID, text string) {
	n.t.Helper()
	turn := gatewayplugin.TopicTurnRecord{TopicID: topicID, TurnID: "turn-x", Status: gatewayplugin.TopicTurnStatusFailed, Error: text}
	n.gw.ended(turn)
	data, _ := json.Marshal(turn)
	if err := n.exec.HandleTopicEvent(context.Background(), gatewayplugin.PluginEvent{
		Source: gatewayplugin.EventSourceGatewayTopics, Type: gatewayplugin.EventTopicTurnEnded, Object: topicID, Data: data,
	}); err != nil {
		n.t.Fatal(err)
	}
}

// A failure is asked about until somebody has it: whoever was killed, or could not hand it on, is not the end of it.
func TestAFailureNobodyDecidedAboutIsAskedAboutAgain(t *testing.T) {
	n := newDeafNode(t, 1, "T1")
	n.wake()
	sess, err := n.st.GetAttemptSession(context.Background(), "it", "T1", 1)
	if err != nil {
		t.Fatal(err)
	}
	n.turnFailed(sess.TopicID, "Internal error")
	n.settle("T1")
	n.want("T1", domain.TaskFailed)
	ask := func(want int, when string) {
		t.Helper()
		n.asked = nil
		n.settle("T1")
		if len(n.asked) != want {
			t.Fatalf("%s: asked %d times, want %d", when, len(n.asked), want)
		}
	}
	ask(1, "nothing on record")
	n.decided("T1", store.RecoveryStateExhausted, 1)
	ask(1, "to be handed on, and nobody took it")
	n.decided("T1", store.RecoveryStateBackoffWaiting, 1)
	ask(0, "waiting for its time")
	n.decided("T1", store.RecoveryStateNormal, 1)
	ask(1, "dropped")

	// One that an older version left as failed, before a start that fails had a session on record.
	n = newDeafNode(t, 1, "T1")
	n.setTask("T1", domain.TaskFailed, "start_failed")
	ask(1, "from before")
	if f := n.asked[0]; f.Stage != reconcile.StageWork || f.OutcomeReason != "start_failed" {
		t.Fatalf("asked about %+v", f)
	}
}

// Killed between recovery's decision and giving the slot back: the task waits in the queue and holds nobody up.
func TestATaskPutOffDoesNotKeepItsSlot(t *testing.T) {
	n := newDeafNode(t, 1, "T1", "T2")
	n.wake()
	sess, err := n.st.GetAttemptSession(context.Background(), "it", "T1", 1)
	if err != nil {
		t.Fatal(err)
	}
	n.turnFailed(sess.TopicID, "Internal error")
	n.decided("T1", store.RecoveryStateBackoffWaiting, 1)
	n.setTask("T1", domain.TaskQueued, "transient_backoff_retry_1")
	n.settle("T1")
	if n.want("T1", domain.TaskQueued); n.slots() != 0 {
		t.Fatalf("%d slots taken", n.slots())
	}
}

func TestWithoutAReviewerThePersonIsToldAndAddingOneIsEnough(t *testing.T) {
	ctx := context.Background()
	n := newDeafNode(t, 1, "T1")
	worker := domain.RoleCandidate{Role: domain.RoleWorker, AgentID: "w"}
	if err := n.st.SaveRoleCandidates(ctx, "it", []domain.RoleCandidate{worker}); err != nil {
		t.Fatal(err)
	}
	n.wake()
	n.handIn("T1")
	for range 2 {
		n.settle("T1")
		if got := n.want("T1", domain.TaskBlocked); got.WaitReason != "waiting_human_no_reviewer" {
			t.Fatalf("wait reason %q", got.WaitReason)
		}
	}
	if err := n.st.SaveRoleCandidates(ctx, "it", []domain.RoleCandidate{worker, {Role: domain.RoleReviewer, AgentID: "r"}}); err != nil {
		t.Fatal(err)
	}
	n.settle("T1")
	n.verdict("T1", passes)
	n.settle("T1")
	n.want("T1", domain.TaskAccepted)
}
