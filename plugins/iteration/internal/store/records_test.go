package store

import (
	"context"
	"slices"
	"testing"
)

func openTestStore(t *testing.T) *Store {
	t.Helper()
	var now int64 = 1_700_000_000_000
	st, err := Open(t.TempDir(), func() int64 { now++; return now })
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return st
}

func readyIDs(t *testing.T, st *Store, iid string) []string {
	t.Helper()
	var ids []string
	if err := st.Tx(context.Background(), func(tx *Tx) error {
		ready, err := tx.Ready(context.Background(), iid)
		if err != nil {
			return err
		}
		for _, task := range ready {
			ids = append(ids, task.ID)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	return ids
}

func TestReadyPrioritizesReviewOverWorkAtSamePriority(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	rev1 := 1

	seed := func(iid string, batch []NewTask) {
		t.Helper()
		if err := st.Tx(ctx, func(tx *Tx) error {
			if _, _, err := tx.InsertIteration(ctx, Iteration{
				ID: iid, CreateKey: "ck-" + iid, State: StateRunning,
				Config: Config{Title: iid, Concurrency: 1},
			}); err != nil {
				return err
			}
			_, err := tx.AddTasks(ctx, iid, batch)
			return err
		}); err != nil {
			t.Fatal(err)
		}
	}

	t.Run("later review precedes earlier work at same priority", func(t *testing.T) {
		seed("i-review-first", []NewTask{
			{SourceKey: "a", Spec: TaskSpec{Title: "A"}, Approved: true},
			{SourceKey: "b", Spec: TaskSpec{Title: "B"}, Approved: true},
			{SourceKey: "c", Spec: TaskSpec{Title: "C"}, Approved: true},
		})
		if err := st.Tx(ctx, func(tx *Tx) error {
			return tx.UpdateTask(ctx, "i-review-first", "t3", TaskUpdate{Phase: PhaseReview, OutputRev: &rev1})
		}); err != nil {
			t.Fatal(err)
		}
		// With one free slot, t3 (waiting for review at pos 3) is picked before t1 (waiting for work at pos 1).
		if got := readyIDs(t, st, "i-review-first"); !slices.Equal(got, []string{"t3", "t1", "t2"}) {
			t.Fatalf("Ready() = %v, want [t3 t1 t2]", got)
		}
	})

	t.Run("higher priority work stays ahead of lower priority review", func(t *testing.T) {
		seed("i-prio", []NewTask{
			{SourceKey: "a", Spec: TaskSpec{Title: "A"}, Approved: true},
			{SourceKey: "b", Spec: TaskSpec{Title: "B"}, Priority: 10, Approved: true},
			{SourceKey: "c", Spec: TaskSpec{Title: "C"}, Approved: true},
			{SourceKey: "d", Spec: TaskSpec{Title: "D"}, Priority: 10, Approved: true},
		})
		if err := st.Tx(ctx, func(tx *Tx) error {
			if err := tx.UpdateTask(ctx, "i-prio", "t3", TaskUpdate{Phase: PhaseReview, OutputRev: &rev1}); err != nil {
				return err
			}
			return tx.UpdateTask(ctx, "i-prio", "t4", TaskUpdate{Phase: PhaseReview, OutputRev: &rev1})
		}); err != nil {
			t.Fatal(err)
		}
		// Priority 10 group: t4 (review) before t2 (work); then priority 0 group: t3 (review) before t1 (work).
		if got := readyIDs(t, st, "i-prio"); !slices.Equal(got, []string{"t4", "t2", "t3", "t1"}) {
			t.Fatalf("Ready() = %v, want [t4 t2 t3 t1]", got)
		}
		// If only t2 has higher priority (work) and t3/t4 are priority 0 reviews, t2 still goes first.
		p0 := 0
		if err := st.Tx(ctx, func(tx *Tx) error {
			return tx.UpdateTask(ctx, "i-prio", "t4", TaskUpdate{Priority: &p0})
		}); err != nil {
			t.Fatal(err)
		}
		if got := readyIDs(t, st, "i-prio"); !slices.Equal(got, []string{"t2", "t3", "t4", "t1"}) {
			t.Fatalf("Ready() with higher-priority work = %v, want [t2 t3 t4 t1]", got)
		}
	})

	t.Run("multiple review tasks keep position order", func(t *testing.T) {
		seed("i-multi-review", []NewTask{
			{SourceKey: "a", Spec: TaskSpec{Title: "A"}, Approved: true},
			{SourceKey: "b", Spec: TaskSpec{Title: "B"}, Approved: true},
			{SourceKey: "c", Spec: TaskSpec{Title: "C"}, Approved: true},
			{SourceKey: "d", Spec: TaskSpec{Title: "D"}, Approved: true},
		})
		if err := st.Tx(ctx, func(tx *Tx) error {
			if err := tx.UpdateTask(ctx, "i-multi-review", "t2", TaskUpdate{Phase: PhaseReview, OutputRev: &rev1}); err != nil {
				return err
			}
			return tx.UpdateTask(ctx, "i-multi-review", "t4", TaskUpdate{Phase: PhaseReview, OutputRev: &rev1})
		}); err != nil {
			t.Fatal(err)
		}
		if got := readyIDs(t, st, "i-multi-review"); !slices.Equal(got, []string{"t2", "t4", "t1", "t3"}) {
			t.Fatalf("Ready() = %v, want [t2 t4 t1 t3]", got)
		}
		// Moving t4 to an earlier position puts t4 ahead of t2 among reviews.
		if err := st.Tx(ctx, func(tx *Tx) error {
			return tx.SetTaskPosition(ctx, "i-multi-review", "t4", 1)
		}); err != nil {
			t.Fatal(err)
		}
		if got := readyIDs(t, st, "i-multi-review"); !slices.Equal(got, []string{"t4", "t2", "t1", "t3"}) {
			t.Fatalf("Ready() after position move = %v, want [t4 t2 t1 t3]", got)
		}
	})

	t.Run("without review tasks order is unchanged", func(t *testing.T) {
		seed("i-work-only", []NewTask{
			{SourceKey: "a", Spec: TaskSpec{Title: "A"}, Approved: true},
			{SourceKey: "b", Spec: TaskSpec{Title: "B"}, Priority: 5, Approved: true},
			{SourceKey: "c", Spec: TaskSpec{Title: "C"}, Approved: true},
			{SourceKey: "d", Spec: TaskSpec{Title: "D"}, Priority: 5, Approved: true},
		})
		if got := readyIDs(t, st, "i-work-only"); !slices.Equal(got, []string{"t2", "t4", "t1", "t3"}) {
			t.Fatalf("Ready() = %v, want [t2 t4 t1 t3]", got)
		}
	})

	t.Run("unmet prerequisites and waiting tasks remain excluded", func(t *testing.T) {
		seed("i-blocked", []NewTask{
			{SourceKey: "a", Ref: "a", Spec: TaskSpec{Title: "A"}, Approved: true},
			{SourceKey: "b", Spec: TaskSpec{Title: "B"}, Needs: []string{"a"}, Approved: true},
			{SourceKey: "c", Spec: TaskSpec{Title: "C"}, Approved: true},
			{SourceKey: "d", Spec: TaskSpec{Title: "D"}, Approved: true},
			{SourceKey: "e", Spec: TaskSpec{Title: "E"}, Approved: true},
			{SourceKey: "f", Spec: TaskSpec{Title: "F"}, Approved: false},
		})
		waitReason := "run_failed"
		if err := st.Tx(ctx, func(tx *Tx) error {
			// t3 is waiting in review -> excluded.
			if err := tx.UpdateTask(ctx, "i-blocked", "t3", TaskUpdate{Phase: PhaseReview, OutputRev: &rev1, Wait: &waitReason}); err != nil {
				return err
			}
			// t4 is waiting in work -> excluded.
			if err := tx.UpdateTask(ctx, "i-blocked", "t4", TaskUpdate{Wait: &waitReason}); err != nil {
				return err
			}
			// t5 is ready for review -> included first.
			return tx.UpdateTask(ctx, "i-blocked", "t5", TaskUpdate{Phase: PhaseReview, OutputRev: &rev1})
		}); err != nil {
			t.Fatal(err)
		}
		// t2 has unmet prerequisite t1; t3/t4 are waiting; t6 is unapproved. Only t5 (review) and t1 (work) are ready.
		if got := readyIDs(t, st, "i-blocked"); !slices.Equal(got, []string{"t5", "t1"}) {
			t.Fatalf("Ready() = %v, want [t5 t1]", got)
		}
	})
}

func TestUpdateTaskClearsWaitOnFinishedPhases(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	if err := st.Tx(ctx, func(tx *Tx) error {
		if _, _, err := tx.InsertIteration(ctx, Iteration{
			ID: "i-fin", CreateKey: "ck-fin", State: StateRunning,
			Config: Config{Title: "fin", Concurrency: 1},
		}); err != nil {
			return err
		}
		_, err := tx.AddTasks(ctx, "i-fin", []NewTask{
			{SourceKey: "a", Spec: TaskSpec{Title: "done"}, Approved: true},
			{SourceKey: "b", Spec: TaskSpec{Title: "cancelled"}, Approved: true},
			{SourceKey: "c", Spec: TaskSpec{Title: "skipped"}, Approved: true},
		})
		return err
	}); err != nil {
		t.Fatal(err)
	}

	wait := "run_failed"
	wake := int64(1_700_000_999_000)
	detail := &Msg{Code: "run_error", Params: map[string]any{"error": "boom"}}
	cases := []struct {
		id    string
		phase string
	}{
		{"t1", PhaseDone},
		{"t2", PhaseCancelled},
		{"t3", PhaseSkipped},
	}
	for _, tc := range cases {
		if err := st.Tx(ctx, func(tx *Tx) error {
			if err := tx.UpdateTask(ctx, "i-fin", tc.id, TaskUpdate{Wait: &wait, Detail: detail, WakeAt: &wake}); err != nil {
				return err
			}
			// Even if Wait/Detail/WakeAt are passed alongside a finished phase, they must be cleared.
			return tx.UpdateTask(ctx, "i-fin", tc.id, TaskUpdate{Phase: tc.phase, Wait: &wait, Detail: detail, WakeAt: &wake})
		}); err != nil {
			t.Fatal(err)
		}
		got, err := st.Task(ctx, "i-fin", tc.id)
		if err != nil {
			t.Fatal(err)
		}
		if got.Phase != tc.phase || got.WaitReason != "" || got.WaitDetail != nil || got.WakeAt != 0 {
			t.Fatalf("task %s after %s: phase=%s wait=%q detail=%v wake=%d", tc.id, tc.phase, got.Phase, got.WaitReason, got.WaitDetail, got.WakeAt)
		}
	}
}
