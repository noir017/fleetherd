package scheduler_test

import (
	"context"
	"errors"
	"testing"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/execution"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func activeTasks(t *testing.T, st *store.Store) map[string]string {
	t.Helper()
	claims, err := st.ListActiveDispatchClaims(context.Background(), "iter-1")
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]string{}
	for _, c := range claims {
		out[c.TaskID] = c.AgentID
	}
	return out
}

func successor(task, op string) execution.StartAttemptRequest {
	return execution.StartAttemptRequest{IterationID: "iter-1", TaskID: task, AgentID: "worker-b", OperationID: op}
}

// A successor works in the slot of the one it takes over from; a task without one waits until a slot is free.
func TestStartInSlotKeepsTheHumanLimit(t *testing.T) {
	ctx := context.Background()
	st, _, pr, starter, sched := setupTestEnv(t, 1)
	addTasksAndApprove(t, st, pr, "iter-1", []domain.Task{{ID: "T1", Title: "1", Priority: 5}, {ID: "T2", Title: "2"}}, nil)
	if _, err := sched.Wake(ctx, scheduler.WakeRequest{IterationID: "iter-1"}); err != nil {
		t.Fatal(err)
	}

	res, err := sched.StartInSlot(ctx, successor("T1", "handoff-1"))
	if err != nil {
		t.Fatalf("successor of T1: %v", err)
	}
	if res.Session.AttemptNo != 2 {
		t.Fatalf("attempt = %d, want 2", res.Session.AttemptNo)
	}
	if got := activeTasks(t, st); len(got) != 1 || got["T1"] != "worker-b" {
		t.Fatalf("active slots = %v, want only T1 by worker-b", got)
	}

	if _, err := sched.StartInSlot(ctx, successor("T2", "retry-2")); !errors.Is(err, scheduler.ErrNoSlot) {
		t.Fatalf("T2 without a free slot: %v, want ErrNoSlot", err)
	}
	if n := starter.callCountFor("T2"); n != 0 {
		t.Fatalf("T2 was started %d times", n)
	}

	// The same request again, after a crash say, is the same attempt.
	again, err := sched.StartInSlot(ctx, successor("T1", "handoff-1"))
	if err != nil || again.Session.AttemptNo != 2 {
		t.Fatalf("repeated: %+v, %v", again, err)
	}
}

func TestStartInSlotGivesTheSlotBackWhenNothingStarted(t *testing.T) {
	ctx := context.Background()
	st, _, pr, starter, sched := setupTestEnv(t, 1)
	addTasksAndApprove(t, st, pr, "iter-1", []domain.Task{{ID: "T1", Title: "1"}, {ID: "T2", Title: "2"}}, nil)
	starter.failForTask["T1"] = errors.New("host is away")
	if _, err := sched.StartInSlot(ctx, successor("T1", "retry-1")); err == nil || errors.Is(err, scheduler.ErrNoSlot) {
		t.Fatalf("err = %v, want the starter's", err)
	}
	if got := activeTasks(t, st); len(got) != 0 {
		t.Fatalf("slots still taken: %v", got)
	}
	delete(starter.failForTask, "T1")
	if _, err := sched.StartInSlot(ctx, successor("T1", "retry-1")); err != nil {
		t.Fatalf("same operation again: %v", err)
	}
	if got := activeTasks(t, st); len(got) != 1 || got["T1"] == "" {
		t.Fatalf("active slots = %v", got)
	}
}

func TestStartInSlotAsksSlotGatesAndRespectsAPause(t *testing.T) {
	ctx := context.Background()
	st, _, pr, _, sched := setupTestEnv(t, 3)
	addTasksAndApprove(t, st, pr, "iter-1", []domain.Task{{ID: "T1", Title: "1"}, {ID: "T2", Title: "2"}}, nil)
	busy := true
	sched.RegisterGate(scheduler.NewSlotGate(scheduler.NewGateFunc("one_writer", func(context.Context, scheduler.DispatchGateContext) (scheduler.GateDecision, error) {
		if busy {
			return scheduler.DenyIteration("busy", "somebody writes there"), nil
		}
		return scheduler.AllowDecision(), nil
	})))
	if _, err := sched.StartInSlot(ctx, successor("T1", "r1")); !errors.Is(err, scheduler.ErrNoSlot) {
		t.Fatalf("err = %v, want ErrNoSlot", err)
	}
	busy = false
	if _, err := sched.StartInSlot(ctx, successor("T1", "r1")); err != nil {
		t.Fatal(err)
	}
	it, err := st.GetIteration(ctx, "iter-1")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.UpdateIterationStatus(ctx, "iter-1", it.Version, domain.IterationPausedScheduling, "ev-pause", "human:t"); err != nil {
		t.Fatal(err)
	}
	if _, err := sched.StartInSlot(ctx, successor("T2", "r2")); !errors.Is(err, scheduler.ErrNoSlot) {
		t.Fatalf("paused: err = %v, want ErrNoSlot", err)
	}
}
