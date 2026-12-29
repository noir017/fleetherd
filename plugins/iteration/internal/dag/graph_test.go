package dag_test

import (
	"context"
	"errors"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/dag"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func setupGraphStore(t *testing.T, taskIDs ...string) *store.Store {
	t.Helper()
	ctx := context.Background()
	dir := filepath.Join(t.TempDir(), "files")
	st, err := store.Open(ctx, dir, store.Options{Now: func() time.Time { return time.UnixMilli(1_700_000_000_000) }})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if _, err := st.CreateIteration(ctx, domain.Iteration{ID: "it", Title: "DAG"}, "ev-it", "user"); err != nil {
		t.Fatal(err)
	}
	for _, id := range taskIDs {
		if _, _, err := st.CreateTask(ctx, domain.Task{
			IterationID: "it",
			ID:          id,
			Title:       "Task " + id,
			Source:      domain.SourceManual,
		}, "ev-create-"+id, "user"); err != nil {
			t.Fatal(err)
		}
	}
	return st
}

// I04: reject missing nodes, self-loops, duplicates, direct & indirect cycles while keeping original graph intact.
func TestDAGValidationAndAtomicity(t *testing.T) {
	ctx := context.Background()
	st := setupGraphStore(t, "A", "B", "C")

	// Establish valid baseline: A -> B -> C.
	baseline, err := dag.ApplyUpdate(ctx, st, "it", dag.GraphUpdate{
		Add: []dag.EdgeInput{
			{TaskID: "B", DependsOnTaskID: "A"},
			{TaskID: "C", DependsOnTaskID: "B"},
		},
	}, "ev-dag-1", "user")
	if err != nil || len(baseline) != 2 {
		t.Fatalf("baseline ApplyUpdate = (%d edges, %v)", len(baseline), err)
	}

	cases := []struct {
		name    string
		upd     dag.GraphUpdate
		wantErr error
	}{
		{
			name:    "missing_node",
			upd:     dag.GraphUpdate{Add: []dag.EdgeInput{{TaskID: "C", DependsOnTaskID: "Z"}}},
			wantErr: dag.ErrMissingTask,
		},
		{
			name:    "self_loop",
			upd:     dag.GraphUpdate{Add: []dag.EdgeInput{{TaskID: "A", DependsOnTaskID: "A"}}},
			wantErr: dag.ErrSelfDependency,
		},
		{
			name:    "duplicate_existing_edge",
			upd:     dag.GraphUpdate{Add: []dag.EdgeInput{{TaskID: "B", DependsOnTaskID: "A"}}},
			wantErr: dag.ErrDuplicateEdge,
		},
		{
			name: "duplicate_in_batch",
			upd: dag.GraphUpdate{
				ReplaceAll: true,
				Add: []dag.EdgeInput{
					{TaskID: "C", DependsOnTaskID: "A"},
					{TaskID: "C", DependsOnTaskID: "A"},
				},
			},
			wantErr: dag.ErrDuplicateEdge,
		},
		{
			name:    "indirect_cycle",
			upd:     dag.GraphUpdate{Add: []dag.EdgeInput{{TaskID: "A", DependsOnTaskID: "C"}}},
			wantErr: dag.ErrCycleDetected,
		},
		{
			name:    "direct_cycle",
			upd:     dag.GraphUpdate{Add: []dag.EdgeInput{{TaskID: "A", DependsOnTaskID: "B"}}},
			wantErr: dag.ErrCycleDetected,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := dag.ApplyUpdate(ctx, st, "it", tc.upd, "ev-fail-"+tc.name, "user"); !errors.Is(err, tc.wantErr) {
				t.Fatalf("ApplyUpdate(%s) err = %v, want %v", tc.name, err, tc.wantErr)
			}
			after, err := st.ListEdges(ctx, "it")
			if err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(after, baseline) {
				t.Fatalf("graph mutated on rejected update %s: got %+v, want %+v", tc.name, after, baseline)
			}
		})
	}
}

// I05: diamond dependency waits for both accepted branches, failure doesn't block independent tasks, reopen marks downstream.
func TestReadySetBlockingChainsAndReopenImpact(t *testing.T) {
	ctx := context.Background()
	st := setupGraphStore(t, "A", "B", "C", "D", "E")

	// Diamond: A -> B, A -> C, B -> D, C -> D; E is independent.
	if _, err := dag.ApplyUpdate(ctx, st, "it", dag.GraphUpdate{
		Add: []dag.EdgeInput{
			{TaskID: "B", DependsOnTaskID: "A"},
			{TaskID: "C", DependsOnTaskID: "A"},
			{TaskID: "D", DependsOnTaskID: "B"},
			{TaskID: "D", DependsOnTaskID: "C"},
		},
	}, "ev-diamond", "user"); err != nil {
		t.Fatal(err)
	}

	readyIDs := func() ([]string, dag.ReadyReport) {
		tasks, err := st.ListTasks(ctx, "it")
		if err != nil {
			t.Fatal(err)
		}
		edges, err := st.ListEdges(ctx, "it")
		if err != nil {
			t.Fatal(err)
		}
		rep := dag.ComputeReady(tasks, edges)
		var ids []string
		for _, r := range rep.Ready {
			ids = append(ids, r.ID)
		}
		return ids, rep
	}

	// Initially only A and independent E are ready.
	ids, rep := readyIDs()
	if !reflect.DeepEqual(ids, []string{"A", "E"}) {
		t.Fatalf("initial ready = %v, want [A E]", ids)
	}
	if len(rep.Info["D"].BlockingChains) != 2 {
		t.Fatalf("D blocking chains = %v, want 2 paths through B and C", rep.Info["D"].BlockingChains)
	}

	// Accept A -> B, C, E ready; D still blocked.
	if _, err := st.UpdateTaskStatus(ctx, "it", "A", 1, domain.TaskAccepted, "", "ev-a-acc", "user"); err != nil {
		t.Fatal(err)
	}
	ids, _ = readyIDs()
	if !reflect.DeepEqual(ids, []string{"B", "C", "E"}) {
		t.Fatalf("after A accepted ready = %v, want [B C E]", ids)
	}

	// B accepted, C pending_accept (not accepted!) -> D must NOT be ready yet.
	if _, err := st.UpdateTaskStatus(ctx, "it", "B", 1, domain.TaskAccepted, "", "ev-b-acc", "user"); err != nil {
		t.Fatal(err)
	}
	if _, err := st.UpdateTaskStatus(ctx, "it", "C", 1, domain.TaskPendingAccept, "", "ev-c-pa", "user"); err != nil {
		t.Fatal(err)
	}
	ids, _ = readyIDs()
	if !reflect.DeepEqual(ids, []string{"E"}) {
		t.Fatalf("with C pending_accept ready = %v, want [E]", ids)
	}

	// C fails -> D stays blocked, independent E is STILL ready.
	if _, err := st.UpdateTaskStatus(ctx, "it", "C", 2, domain.TaskFailed, "test fail", "ev-c-fail", "worker"); err != nil {
		t.Fatal(err)
	}
	ids, rep = readyIDs()
	if !reflect.DeepEqual(ids, []string{"E"}) {
		t.Fatalf("with C failed ready = %v, want [E]", ids)
	}
	if !reflect.DeepEqual(rep.Info["D"].BlockingChains, [][]string{{"C", "D"}}) {
		t.Fatalf("D blocking chain = %v, want [[C D]]", rep.Info["D"].BlockingChains)
	}

	// C recovers and is accepted -> D becomes ready!
	if _, err := st.UpdateTaskStatus(ctx, "it", "C", 3, domain.TaskAccepted, "", "ev-c-acc", "user"); err != nil {
		t.Fatal(err)
	}
	ids, _ = readyIDs()
	if !reflect.DeepEqual(ids, []string{"D", "E"}) {
		t.Fatalf("after both B and C accepted ready = %v, want [D E]", ids)
	}

	// Accept D, then reopen A -> B, C, D must all be marked NeedsRecheck; E must remain clean.
	if _, err := st.UpdateTaskStatus(ctx, "it", "D", 1, domain.TaskAccepted, "", "ev-d-acc", "user"); err != nil {
		t.Fatal(err)
	}

	// Reject reopening non-accepted task E.
	if _, err := dag.ReopenTask(ctx, st, "it", "E", 1, "bad reopen", "ev-reopen-e", "user"); !errors.Is(err, dag.ErrNotReopenable) {
		t.Fatalf("expected ErrNotReopenable for queued task E, got %v", err)
	}
	// Reject reopening A with stale version 1 (A is at version 2).
	if _, err := dag.ReopenTask(ctx, st, "it", "A", 1, "stale", "ev-reopen-stale", "user"); !errors.Is(err, domain.ErrVersionConflict) {
		t.Fatalf("expected ErrVersionConflict for stale reopen, got %v", err)
	}

	reopenRes, err := dag.ReopenTask(ctx, st, "it", "A", 2, "spec changed", "ev-reopen-a", "user")
	if err != nil {
		t.Fatalf("ReopenTask A: %v", err)
	}
	if reopenRes.Task.Status != domain.TaskReopened {
		t.Fatalf("A status = %q, want reopened", reopenRes.Task.Status)
	}
	if !reflect.DeepEqual(reopenRes.AffectedDownstream, []string{"B", "C", "D"}) {
		t.Fatalf("affected downstream = %v, want [B C D]", reopenRes.AffectedDownstream)
	}
	for _, id := range []string{"B", "C", "D"} {
		tk, err := st.GetTask(ctx, "it", id)
		if err != nil || !tk.NeedsRecheck || tk.RecheckSourceID != "A" {
			t.Fatalf("task %s not marked for recheck: %+v (err=%v)", id, tk, err)
		}
	}
	tkE, err := st.GetTask(ctx, "it", "E")
	if err != nil || tkE.NeedsRecheck {
		t.Fatalf("independent task E should not be marked for recheck: %+v", tkE)
	}
}
