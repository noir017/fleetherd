package store_test

import (
	"context"
	"testing"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// A rework is begun under an operation, does not get off the ground, and gives its slot back. The task comes by a slot
// some other way, and then the same operation is tried again.
func TestAnOperationBegunBeforeGetsItsSlotBack(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	if _, err := st.CreateIteration(ctx, domain.Iteration{ID: "it", Title: "it", Status: domain.IterationRunning, MaxConcurrency: 1}, "ev", "human"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.CreateTask(ctx, domain.Task{IterationID: "it", ID: "T1", Title: "T1", Status: domain.TaskRunning, Source: domain.SourceManual}, "ev-t", "human"); err != nil {
		t.Fatal(err)
	}
	take := func(op string) store.DispatchClaim {
		t.Helper()
		c, ok, err := st.TakeDispatchSlot(ctx, store.SlotRequest{IterationID: "it", TaskID: "T1", AgentID: "w", OperationID: op, Limit: 1})
		if err != nil || !ok {
			t.Fatalf("take a slot for %s: ok=%v, %v", op, ok, err)
		}
		return c
	}
	first := take("rework")
	if _, _, err := st.ReleaseDispatchClaim(ctx, first.ID, store.ClaimStateFailed, "start_failed", "", "", "", "", "test"); err != nil {
		t.Fatal(err)
	}
	other := take("adopted")
	if _, err := st.MarkDispatchClaimDispatched(ctx, other.ID, 3, "web:main/t1"); err != nil {
		t.Fatal(err)
	}
	if again := take("rework"); again.ID != first.ID || again.State != store.ClaimStateClaimed {
		t.Fatalf("got claim %d (%s), want %d again", again.ID, again.State, first.ID)
	}
	active, err := st.ListActiveDispatchClaims(ctx, "it")
	if err != nil || len(active) != 1 {
		t.Fatalf("%d slots are held, want 1 (%v)", len(active), err)
	}
}
