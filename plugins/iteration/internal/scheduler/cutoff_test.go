package scheduler_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/execution"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// cutStarter gets as far as its stage and is then cut off: the caller's context ends, and nothing more is written.
type cutStarter struct {
	*fakeStarter
	cut   context.CancelFunc // nil: goes on to the end
	stage string             // "before", "attempt" or "session"
}

func (c *cutStarter) StartAttempt(ctx context.Context, req execution.StartAttemptRequest) (*execution.StartAttemptResult, error) {
	if c.cut == nil {
		return c.fakeStarter.StartAttempt(ctx, req)
	}
	cut := c.cut
	c.cut = nil
	defer cut()
	switch c.stage {
	case "attempt":
		_, _, _ = c.st.CreateAttempt(ctx, domain.TaskAttempt{
			IterationID: req.IterationID, TaskID: req.TaskID, Role: domain.RoleWorker, AgentID: req.AgentID, OperationID: req.OperationID,
		}, "evt-cut", "test")
	case "session":
		return c.fakeStarter.StartAttempt(ctx, req)
	}
	return nil, errors.New("cut off")
}

func taskOf(t *testing.T, st *store.Store, id string) domain.Task {
	t.Helper()
	task, err := st.GetTask(context.Background(), "iter-1", id)
	if err != nil {
		t.Fatal(err)
	}
	return task
}

func claimsOf(t *testing.T, st *store.Store) []store.DispatchClaim {
	t.Helper()
	claims, err := st.ListActiveDispatchClaims(context.Background(), "iter-1")
	if err != nil {
		t.Fatal(err)
	}
	return claims
}

// A start that is let go of in the middle leaves its claim behind. Without a restart the slot was never given back, and
// the task read as running with nobody at work.
func TestAStartThatWasCutOffIsTakenUpByTheNextSweep(t *testing.T) {
	for _, stage := range []string{"before", "attempt", "session"} {
		t.Run(stage, func(t *testing.T) {
			bg := context.Background()
			st, clk, pr, fake, _ := setupTestEnv(t, 1)
			addTasksAndApprove(t, st, pr, "iter-1", []domain.Task{{ID: "T1", Title: "1"}}, nil)
			ctx, cancel := context.WithCancel(bg)
			sched := scheduler.NewManager(scheduler.Dependencies{Store: st, PlanReview: pr, Starter: &cutStarter{fakeStarter: fake, cut: cancel, stage: stage}})
			if _, err := sched.Wake(ctx, scheduler.WakeRequest{IterationID: "iter-1"}); err == nil {
				t.Fatal("cut off, yet no error")
			}
			if err := sched.SettleClaims(bg, "iter-1"); err != nil || len(claimsOf(t, st)) != 1 {
				t.Fatalf("whoever takes a claim has a moment to start with it: %v, %v", claimsOf(t, st), err)
			}
			clk.Advance(time.Minute)
			if err := sched.SettleClaims(bg, "iter-1"); err != nil {
				t.Fatal(err)
			}
			if _, err := sched.Wake(bg, scheduler.WakeRequest{IterationID: "iter-1"}); err != nil {
				t.Fatal(err)
			}
			if got := claimsOf(t, st); len(got) != 1 || got[0].State != store.ClaimStateDispatched || taskOf(t, st, "T1").Status != domain.TaskRunning {
				t.Fatalf("claims %+v, task %s; want it at work in one slot", got, taskOf(t, st, "T1").Status)
			}
			if n := fake.callCountFor("T1"); n != 1 {
				t.Fatalf("a session was opened %d times, want once", n)
			}
		})
	}
}

// The plugin was killed while the session of a retry was being opened: its task still waits in the queue. The session is
// taken up, and what it hands in goes on to be verified instead of the task being handed out once more.
func TestARetryWhoseStartWasNotRecordedIsNotHandedOutAgain(t *testing.T) {
	ctx := context.Background()
	for _, handedInBefore := range []bool{false, true} {
		st, _, pr, fake, _ := setupTestEnv(t, 1)
		addTasksAndApprove(t, st, pr, "iter-1", []domain.Task{{ID: "T1", Title: "1"}}, nil)
		sched := scheduler.NewManager(scheduler.Dependencies{Store: st, PlanReview: pr, Starter: fake, KeepFailedClaims: true})
		cut, cancel := context.WithCancel(ctx)
		dying := scheduler.NewManager(scheduler.Dependencies{Store: st, PlanReview: pr, Starter: &cutStarter{fakeStarter: fake, cut: cancel, stage: "session"}})
		if _, err := dying.StartInSlot(cut, successor("T1", "iter-next:1")); err == nil {
			t.Fatal("cut off, yet no error")
		}
		if got := taskOf(t, st, "T1").Status; got != domain.TaskQueued {
			t.Fatalf("task is %s; the case is that of one that still waits", got)
		}
		handIn := func() {
			if _, _, err := st.RecordAttemptReceipt(ctx, store.RecordAttemptReceiptInput{
				IterationID: "iter-1", TaskID: "T1", AttemptNo: 1, ReceiptKey: "r", Status: "succeeded", Summary: "done",
			}); err != nil {
				t.Fatal(err)
			}
		}
		if handedInBefore {
			handIn()
		}
		if _, err := sched.RecoverClaims(ctx); err != nil {
			t.Fatal(err)
		}
		if !handedInBefore {
			if got := taskOf(t, st, "T1").Status; got != domain.TaskRunning {
				t.Fatalf("task is %s with its session at work", got)
			}
			handIn()
			if _, err := sched.FinishAttempt(ctx, execution.AttemptFinishedEvent{IterationID: "iter-1", TaskID: "T1", AttemptNo: 1, State: store.SessionStateSucceeded}); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := sched.Wake(ctx, scheduler.WakeRequest{IterationID: "iter-1"}); err != nil {
			t.Fatal(err)
		}
		if got := taskOf(t, st, "T1").Status; got != domain.TaskPendingAccept || fake.callCountFor("T1") != 1 {
			t.Fatalf("handed in before the restart: %v; task is %s after %d sessions, want it handed on after one", handedInBefore, got, fake.callCountFor("T1"))
		}
	}
}
