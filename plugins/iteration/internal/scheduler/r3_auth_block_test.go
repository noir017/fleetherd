package scheduler_test

import (
	"context"
	"errors"
	"testing"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func TestR3AuthOrCardFailureBlocksTaskAndUsesPrimaryTopic(t *testing.T) {
	ctx := context.Background()
	st, _, pr, starter, sched := setupTestEnv(t, 1)

	// Seed a primary manager topic for iter-1; dispatch config has empty ParentTopicID.
	if _, err := st.UpsertManagerSession(ctx, store.ManagerSession{
		IterationID:   "iter-1",
		TopicID:       "topic-primary-iter-1",
		TopicKey:      "iteration:iter-1:manager",
		AgentID:       "boss",
		ControlStatus: "active",
		Generation:    1,
	}); err != nil {
		t.Fatalf("UpsertManagerSession: %v", err)
	}

	addTasksAndApprove(t, st, pr, "iter-1", []domain.Task{
		{ID: "T1", Title: "Out of scope task", Priority: 10},
	}, nil)

	starter.failForTask["T1"] = errors.New("open work session: failed to post confirmation card")

	if _, err := sched.Wake(ctx, scheduler.WakeRequest{IterationID: "iter-1"}); err != nil {
		t.Fatalf("wake: %v", err)
	}

	starter.mu.Lock()
	if len(starter.calls) != 1 {
		starter.mu.Unlock()
		t.Fatalf("expected 1 StartAttempt call, got %d", len(starter.calls))
	}
	gotParent := starter.calls[0].ParentTopicID
	starter.mu.Unlock()

	if gotParent != "topic-primary-iter-1" {
		t.Fatalf("ParentTopicID = %q, want %q", gotParent, "topic-primary-iter-1")
	}

	task, err := st.GetTask(ctx, "iter-1", "T1")
	if err != nil {
		t.Fatalf("GetTask: %v", err)
	}
	if task.Status != domain.TaskBlocked || task.WaitReason != "waiting_human_authorization" {
		t.Fatalf("task = (%s, %q), want (blocked, waiting_human_authorization)", task.Status, task.WaitReason)
	}

	decisions, err := st.ListPendingDecisions(ctx, "iter-1")
	if err != nil {
		t.Fatalf("ListPendingDecisions: %v", err)
	}
	found := false
	for _, d := range decisions {
		if d.Kind == "blocked" && d.TaskID == "T1" {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("expected blocked T1 in ListPendingDecisions, got %+v", decisions)
	}
}
