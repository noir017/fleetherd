package engine

import (
	"context"
	"slices"
	"testing"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func intPtr(v int) *int          { return &v }
func strsPtr(v ...string) *[]string { s := append([]string{}, v...); return &s }

func openTestStore(t *testing.T) (*store.Store, string, func() int64) {
	t.Helper()
	dir := t.TempDir()
	var now int64 = 1_700_000_000_000
	clock := func() int64 { now++; return now }
	st, err := store.Open(dir, clock)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return st, dir, clock
}

func seedPlanIteration(t *testing.T, st *store.Store, state string, tasks []store.NewTask) {
	t.Helper()
	ctx := context.Background()
	if err := st.Tx(ctx, func(tx *store.Tx) error {
		cfg := store.Config{
			Title:        "plan-ops",
			Workspace:    WorkspaceDir,
			Collab:       CollabManage,
			PlanReview:   "auto",
			Verification: "none",
			Acceptance:   "auto",
			Concurrency:  2,
			Stop:         "list",
		}
		if _, _, err := tx.InsertIteration(ctx, store.Iteration{ID: "i1", CreateKey: "k1", State: state, Config: cfg}); err != nil {
			return err
		}
		_, err := tx.AddTasks(ctx, "i1", tasks)
		return err
	}); err != nil {
		t.Fatal(err)
	}
}

func readyIDs(t *testing.T, st *store.Store, iid string, limit int) []string {
	t.Helper()
	var ids []string
	if err := st.Tx(context.Background(), func(tx *store.Tx) error {
		tasks, err := tx.Ready(context.Background(), iid)
		if err != nil {
			return err
		}
		for _, task := range tasks {
			if len(ids) >= limit {
				break
			}
			ids = append(ids, task.ID)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	return ids
}

func taskOrderIDs(t *testing.T, st *store.Store, iid string) []string {
	t.Helper()
	tasks, err := st.Tasks(context.Background(), iid)
	if err != nil {
		t.Fatal(err)
	}
	ids := make([]string, len(tasks))
	for i, task := range tasks {
		ids[i] = task.ID
	}
	return ids
}

func TestDynamicDependenciesPriorityMoveAndDispatchOrder(t *testing.T) {
	st, dir, clock := openTestStore(t)
	seedPlanIteration(t, st, store.StatePaused, []store.NewTask{
		{SourceKey: "a", Spec: store.TaskSpec{Title: "A", Source: store.ActorRef{Kind: "human", ID: "owner"}}, Approved: true},
		{SourceKey: "b", Spec: store.TaskSpec{Title: "B", Source: store.ActorRef{Kind: "human", ID: "owner"}}, Approved: true},
		{SourceKey: "c", Spec: store.TaskSpec{Title: "C", Source: store.ActorRef{Kind: "agent", ID: "web:agent", Agent: "cc"}}, Approved: true},
		{SourceKey: "d", Spec: store.TaskSpec{Title: "D", Source: store.ActorRef{Kind: "human", ID: "owner"}}, Approved: true},
	})
	eng := New(Options{Store: st})
	ctx := context.Background()
	human := Actor{Kind: ActorHuman, ID: "owner"}
	agent := Actor{Kind: ActorAgent, ID: "web:mgr", Agent: "cc"}

	// Initially t1 (A) and t2 (B) are first two ready tasks (parallel).
	if got := readyIDs(t, st, "i1", 2); !slices.Equal(got, []string{"t1", "t2"}) {
		t.Fatalf("initial ready(2) = %v, want [t1 t2]", got)
	}

	// Add prerequisite t1, t2 to t3 (C) and raise t4 (D) priority so D runs ahead of B.
	r1, err := eng.EditTask(ctx, agent, EditTaskInput{
		Iteration: "i1", Task: "t3", Needs: strsPtr("t2", "t1"), ExpectedRevision: 1, RequestID: "dep-1",
	})
	if err != nil {
		t.Fatalf("edit needs: %v", err)
	}
	if !slices.Equal(r1.Needs, []string{"t1", "t2"}) || r1.Revision != 2 || r1.SpecRev != 2 {
		t.Fatalf("edit needs result: %+v", r1)
	}
	// Idempotent replay of requestId.
	if replay, err := eng.EditTask(ctx, agent, EditTaskInput{
		Iteration: "i1", Task: "t3", Needs: strsPtr("t2", "t1"), ExpectedRevision: 1, RequestID: "dep-1",
	}); err != nil || replay.Revision != 2 {
		t.Fatalf("edit needs replay: %+v %v", replay, err)
	}

	// Raise t4 priority -> Ready(2) should now dispatch t4 first, then t1.
	r2, err := eng.EditTask(ctx, human, EditTaskInput{
		Iteration: "i1", Task: "t4", Priority: intPtr(10), ExpectedRevision: 1,
	})
	if err != nil {
		t.Fatalf("edit priority: %v", err)
	}
	if r2.Priority != 10 || r2.SpecRev != 1 || r2.Revision != 2 {
		t.Fatalf("priority edit should bump revision but not specRev: %+v", r2)
	}
	if got := readyIDs(t, st, "i1", 2); !slices.Equal(got, []string{"t4", "t1"}) {
		t.Fatalf("after priority bump ready(2) = %v, want [t4 t1]", got)
	}

	// Move t2 before t4 -> t2 priority adjusts to >= t4.Priority and moves ahead of t4.
	mv, err := eng.MoveTask(ctx, human, MoveTaskInput{
		Iteration: "i1", Task: "t2", Before: "t4", ExpectedRevision: 1, RequestID: "mv-1",
	})
	if err != nil {
		t.Fatalf("move t2 before t4: %v", err)
	}
	if mv.Priority < 10 || mv.Revision != 2 {
		t.Fatalf("move result: %+v", mv)
	}
	if got := readyIDs(t, st, "i1", 2); !slices.Equal(got, []string{"t2", "t4"}) {
		t.Fatalf("after move t2 before t4 ready(2) = %v, want [t2 t4]", got)
	}

	// Move t2 to the end (Before == "") -> t2 drops to <= last priority and goes last.
	mvEnd, err := eng.MoveTask(ctx, agent, MoveTaskInput{
		Iteration: "i1", Task: "t2", Before: "", ExpectedRevision: mv.Revision,
	})
	if err != nil {
		t.Fatalf("move t2 to end: %v", err)
	}
	if order := taskOrderIDs(t, st, "i1"); order[len(order)-1] != "t2" {
		t.Fatalf("after move to end order = %v, want t2 last (mvEnd=%+v)", order, mvEnd)
	}

	// Remove t3's prerequisites (clear to []) -> t3 becomes ready immediately, and preserves original source & approved.
	r3, err := eng.EditTask(ctx, human, EditTaskInput{
		Iteration: "i1", Task: "t3", Needs: strsPtr(), ExpectedRevision: r1.Revision,
	})
	if err != nil {
		t.Fatalf("clear needs: %v", err)
	}
	t3Cur, err := st.Task(ctx, "i1", "t3")
	if err != nil || len(r3.Needs) != 0 || t3Cur.Spec.Source.ID != "web:agent" || !t3Cur.Approved {
		t.Fatalf("clear needs did not preserve metadata: r3=%+v task=%+v err=%v", r3, t3Cur, err)
	}
	if got := readyIDs(t, st, "i1", 4); !slices.Contains(got, "t3") {
		t.Fatalf("t3 should be ready after clearing needs, ready=%v", got)
	}

	// Persistence across store reopen.
	_ = st.Close()
	st2, err := store.Open(dir, clock)
	if err != nil {
		t.Fatal(err)
	}
	defer st2.Close()
	t3After, err := st2.Task(ctx, "i1", "t3")
	if err != nil || len(t3After.Needs) != 0 || t3After.Revision != r3.Revision {
		t.Fatalf("after reopen t3=%+v err=%v", t3After, err)
	}
	t4After, err := st2.Task(ctx, "i1", "t4")
	if err != nil || t4After.Priority != 10 {
		t.Fatalf("after reopen t4=%+v err=%v", t4After, err)
	}
}

func TestInvalidGraphAndRevisionWritesLeaveGraphUnchanged(t *testing.T) {
	st, _, _ := openTestStore(t)
	seedPlanIteration(t, st, store.StatePaused, []store.NewTask{
		{SourceKey: "a", Spec: store.TaskSpec{Title: "A"}, Approved: true},
		{SourceKey: "b", Spec: store.TaskSpec{Title: "B"}, Approved: true, Needs: []string{"t1"}},
		{SourceKey: "c", Spec: store.TaskSpec{Title: "C"}, Approved: true, Needs: []string{"t2"}},
	})
	eng := New(Options{Store: st})
	ctx := context.Background()
	actor := Actor{Kind: ActorHuman, ID: "owner"}

	// Snapshot original state.
	origTasks, err := st.Tasks(ctx, "i1")
	if err != nil {
		t.Fatal(err)
	}

	// 1. Missing prerequisite
	_, err = eng.EditTask(ctx, actor, EditTaskInput{Iteration: "i1", Task: "t3", Needs: strsPtr("t999")})
	refusedAs(t, err, RefusedInvalid, "does not exist")

	// 2. Self dependency
	_, err = eng.EditTask(ctx, actor, EditTaskInput{Iteration: "i1", Task: "t2", Needs: strsPtr("t2")})
	refusedAs(t, err, RefusedInvalid, "cannot depend on itself")

	// 3. Duplicate edge
	_, err = eng.EditTask(ctx, actor, EditTaskInput{Iteration: "i1", Task: "t3", Needs: strsPtr("t1", "t1")})
	refusedAs(t, err, RefusedInvalid, "more than once")

	// 4. Direct cycle (t1 -> t2 while t2 -> t1)
	_, err = eng.EditTask(ctx, actor, EditTaskInput{Iteration: "i1", Task: "t1", Needs: strsPtr("t2")})
	refusedAs(t, err, RefusedInvalid, "cycle")

	// 5. Multi-hop cycle (t1 -> t3 while t3 -> t2 -> t1)
	_, err = eng.EditTask(ctx, actor, EditTaskInput{Iteration: "i1", Task: "t1", Needs: strsPtr("t3")})
	refusedAs(t, err, RefusedInvalid, "cycle")

	// 6. Priority out of range
	_, err = eng.EditTask(ctx, actor, EditTaskInput{Iteration: "i1", Task: "t1", Priority: intPtr(1001)})
	refusedAs(t, err, RefusedInvalid, "priority must be between")

	// 7. Stale expectedRevision on edit, move, cancel
	_, err = eng.EditTask(ctx, actor, EditTaskInput{Iteration: "i1", Task: "t3", Priority: intPtr(5), ExpectedRevision: 99})
	refusedAs(t, err, RefusedStale, "changed since you looked at it")
	_, err = eng.MoveTask(ctx, actor, MoveTaskInput{Iteration: "i1", Task: "t3", Before: "t1", ExpectedRevision: 99})
	refusedAs(t, err, RefusedStale, "changed since you looked at it")
	_, err = eng.CancelTask(ctx, actor, CancelTaskInput{Iteration: "i1", Task: "t3", ExpectedRevision: 99})
	refusedAs(t, err, RefusedStale, "changed since you looked at it")

	// 8. Move self or missing before
	_, err = eng.MoveTask(ctx, actor, MoveTaskInput{Iteration: "i1", Task: "t1", Before: "t1"})
	refusedAs(t, err, RefusedInvalid, "before itself")
	_, err = eng.MoveTask(ctx, actor, MoveTaskInput{Iteration: "i1", Task: "t1", Before: "t999"})
	refusedAs(t, err, RefusedNotFound, "has no task")

	// Verify graph is completely unchanged.
	afterTasks, err := st.Tasks(ctx, "i1")
	if err != nil {
		t.Fatal(err)
	}
	for i := range origTasks {
		if !slices.Equal(origTasks[i].Needs, afterTasks[i].Needs) ||
			origTasks[i].Priority != afterTasks[i].Priority ||
			origTasks[i].Position != afterTasks[i].Position ||
			origTasks[i].Revision != afterTasks[i].Revision ||
			origTasks[i].Phase != afterTasks[i].Phase {
			t.Fatalf("task %s mutated after refused writes: before=%+v after=%+v", origTasks[i].ID, origTasks[i], afterTasks[i])
		}
	}
}

func TestCancelInFlightAndQueuedDoesNotSatisfyDownstreamAndPreservesState(t *testing.T) {
	st, dir, clock := openTestStore(t)
	seedPlanIteration(t, st, store.StateRunning, []store.NewTask{
		{SourceKey: "a", Spec: store.TaskSpec{Title: "A", Source: store.ActorRef{Kind: "human", ID: "owner"}}, Approved: true},
		{SourceKey: "b", Spec: store.TaskSpec{Title: "B (depends on A)"}, Approved: true, Needs: []string{"t1"}},
		{SourceKey: "c", Spec: store.TaskSpec{Title: "C (unrelated)"}, Approved: true},
	})
	ctx := context.Background()
	// Put t1 in flight with an active run and an earlier output to confirm preservation.
	if err := st.Tx(ctx, func(tx *store.Tx) error {
		if err := tx.InsertRun(ctx, store.Run{
			ID: "r1", IID: "i1", Task: "t1", Role: store.RoleWork, Agent: "cc",
			TopicID: "topic-t1", State: store.RunWorking, StartedAt: tx.Now(),
		}); err != nil {
			return err
		}
		if err := tx.InsertOutput(ctx, store.Output{
			IID: "i1", Task: "t1", RunID: "r1", Rev: 1,
			Manifest: store.Manifest{Reply: store.ReplyFacts{Status: "complete", Chars: 12}},
		}); err != nil {
			return err
		}
		return tx.UpdateTask(ctx, "i1", "t1", store.TaskUpdate{OutputRev: intPtr(1)})
	}); err != nil {
		t.Fatal(err)
	}

	gw := newFakeGateway(t, t.TempDir())
	eng := New(Options{Store: st, Gateway: gw})
	actor := Actor{Kind: ActorHuman, ID: "owner"}

	// While t1 is in flight, changing t1's needs or moving t1 is refused.
	_, err := eng.EditTask(ctx, actor, EditTaskInput{Iteration: "i1", Task: "t1", Needs: strsPtr("t3")})
	refusedAs(t, err, RefusedInvalid, "in flight")
	_, err = eng.MoveTask(ctx, actor, MoveTaskInput{Iteration: "i1", Task: "t1", Before: "t3"})
	refusedAs(t, err, RefusedInvalid, "in flight")

	// Cancel in-flight t1.
	res, err := eng.CancelTask(ctx, actor, CancelTaskInput{
		Iteration: "i1", Task: "t1", Reason: "no longer needed", ExpectedRevision: 2, RequestID: "can-1",
	})
	if err != nil {
		t.Fatalf("cancel t1: %v", err)
	}
	t1Cancelled, err := st.Task(ctx, "i1", "t1")
	if err != nil || res.Phase != store.PhaseCancelled || !slices.Equal(res.Downstream, []string{"t2"}) || t1Cancelled.Spec.Source.ID != "owner" || !t1Cancelled.Approved || t1Cancelled.OutputRev != 1 {
		t.Fatalf("cancel result: res=%+v task=%+v err=%v", res, t1Cancelled, err)
	}

	// Idempotent second cancel returns same state without error.
	res2, err := eng.CancelTask(ctx, actor, CancelTaskInput{Iteration: "i1", Task: "t1"})
	if err != nil || res2.Phase != store.PhaseCancelled {
		t.Fatalf("idempotent cancel: %+v %v", res2, err)
	}

	// Active run was marked cancelled.
	runs, err := st.TaskRuns(ctx, "i1", "t1")
	if err != nil || len(runs) != 1 || runs[0].State != store.RunCancelled || runs[0].EndedAt == 0 {
		t.Fatalf("runs after cancel: %+v err=%v", runs, err)
	}

	// Downstream t2 MUST NOT become ready; unrelated t3 IS ready.
	if got := readyIDs(t, st, "i1", 4); !slices.Equal(got, []string{"t3"}) {
		t.Fatalf("ready after cancelling t1 = %v, want [t3] (t2 must remain blocked)", got)
	}

	// Late verdict on cancelled task is ignored without changing phase.
	_, err = eng.Verify(ctx, Actor{Kind: ActorAgent, ID: "web:rev", Agent: "cc"}, VerifyInput{
		Iteration: "i1", Task: "t1", Decision: "pass", Basis: "late verdict", Rev: 1,
	})
	if err != nil {
		t.Fatalf("late verify: %v", err)
	}
	t1After, err := st.Task(ctx, "i1", "t1")
	if err != nil || t1After.Phase != store.PhaseCancelled {
		t.Fatalf("t1 phase after late verify = %q, want cancelled", t1After.Phase)
	}

	// Existing output and history are preserved across reopen.
	_ = st.Close()
	st2, err := store.Open(dir, clock)
	if err != nil {
		t.Fatal(err)
	}
	defer st2.Close()
	out, err := st2.Output(ctx, "i1", "t1", 1)
	if err != nil || out.Rev != 1 {
		t.Fatalf("output after reopen: %+v err=%v", out, err)
	}
	hist, err := st2.History(ctx, "i1", 0, 20)
	if err != nil {
		t.Fatal(err)
	}
	var sawCancelled bool
	for _, h := range hist {
		if h.Kind == "task_cancelled" && h.Task == "t1" {
			sawCancelled = true
		}
	}
	if !sawCancelled {
		t.Fatalf("missing task_cancelled history entry: %+v", hist)
	}
}
