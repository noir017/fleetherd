package engine

import (
	"context"
	"database/sql"
	"errors"
	"path/filepath"
	"testing"
	"time"

	_ "modernc.org/sqlite"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func hasHistoryKind(t *testing.T, st *store.Store, iid, task, kind string) bool {
	t.Helper()
	entries, err := st.History(context.Background(), iid, 0, 200)
	if err != nil {
		t.Fatal(err)
	}
	for _, h := range entries {
		if h.Task == task && h.Kind == kind {
			return true
		}
	}
	return false
}

func TestReviewPassThenDisconnectClearsWaitAndKeepsHistory(t *testing.T) {
	ctx := context.Background()

	t.Run("auto-accepted to done before reviewer disconnects", func(t *testing.T) {
		r := newRig(t)
		revErr := make(chan struct{})
		r.roles(committer, func(topic, cwd, prompt string) (string, error) {
			r.toolVerdict(topic, "pass", "verified on branch")
			<-revErr
			return "", errors.New("session disconnected")
		})
		it := r.begin(func(c *store.Config) {
			c.Verification = "all"
			c.Acceptance = "pick"
		}, titled("pass then disconnect")...)

		r.waitTask(it.ID, "t1", func(tk store.Task) bool { return tk.Phase == store.PhaseDone })
		close(revErr)

		waitFor(t, func() bool { return hasHistoryKind(t, r.st, it.ID, "t1", "run_failed") })

		tk, err := r.st.Task(ctx, it.ID, "t1")
		if err != nil {
			t.Fatal(err)
		}
		if tk.Phase != store.PhaseDone || tk.WaitReason != "" || tk.WaitDetail != nil {
			t.Fatalf("after pass+disconnect: phase=%s wait=%q detail=%v, want done with empty wait", tk.Phase, tk.WaitReason, tk.WaitDetail)
		}
		if isStuckTask(tk) {
			t.Fatalf("finished task must not be stuck: %+v", tk)
		}
		curIt, err := r.st.Iteration(ctx, it.ID)
		if err != nil {
			t.Fatal(err)
		}
		board, err := r.engine().Board(ctx, curIt)
		if err != nil {
			t.Fatal(err)
		}
		dec, err := r.engine().Decisions(ctx, person, it.ID)
		if err != nil {
			t.Fatal(err)
		}
		items := dec["items"].([]Decision)
		if board.Iteration.Needs != 0 || len(items) != 0 {
			t.Fatalf("finished task must not enter Needs/Decisions: needs=%d decisions=%d", board.Iteration.Needs, len(items))
		}
		if len(board.Tasks) != 1 || board.Tasks[0].WaitReason != "" || board.Tasks[0].WaitDetail != nil {
			t.Fatalf("board row kept wait: %+v", board.Tasks)
		}
	})

	t.Run("human accept wait preserved when reviewer disconnects after pass", func(t *testing.T) {
		r := newRig(t)
		revErr := make(chan struct{})
		r.roles(committer, func(topic, cwd, prompt string) (string, error) {
			r.toolVerdict(topic, "pass", "verified on branch")
			<-revErr
			return "", errors.New("session disconnected")
		})
		it := r.begin(func(c *store.Config) {
			c.Verification = "all"
			c.Acceptance = "all"
		}, titled("pass then disconnect waiting human")...)

		r.waitTask(it.ID, "t1", func(tk store.Task) bool {
			return tk.Phase == store.PhaseAccept && tk.WaitReason == WaitHumanAccept
		})
		close(revErr)

		waitFor(t, func() bool { return hasHistoryKind(t, r.st, it.ID, "t1", "run_failed") })

		tk, err := r.st.Task(ctx, it.ID, "t1")
		if err != nil {
			t.Fatal(err)
		}
		if tk.Phase != store.PhaseAccept || tk.WaitReason != WaitHumanAccept {
			t.Fatalf("after pass+disconnect in accept: phase=%s wait=%q, want accept/%s", tk.Phase, tk.WaitReason, WaitHumanAccept)
		}
	})
}

func TestReviewDisconnectThenPassClearsWait(t *testing.T) {
	ctx := context.Background()
	r := newRig(t)
	r.roles(committer, func(topic, cwd, prompt string) (string, error) {
		return "", errors.New("reviewer disconnected before verdict")
	})
	it := r.begin(func(c *store.Config) {
		c.Verification = "all"
		c.Acceptance = "pick"
	}, titled("disconnect then pass")...)

	r.waitTask(it.ID, "t1", func(tk store.Task) bool {
		return tk.Phase == store.PhaseReview && tk.WaitReason == WaitRunFailed
	})

	if _, err := r.engine().Verify(ctx, person, VerifyInput{
		Iteration: it.ID,
		Task:      "t1",
		Rev:       1,
		Decision:  "pass",
		Basis:     "verified manually",
	}); err != nil {
		t.Fatal(err)
	}

	r.waitTask(it.ID, "t1", func(tk store.Task) bool { return tk.Phase == store.PhaseDone })

	tk, err := r.st.Task(ctx, it.ID, "t1")
	if err != nil {
		t.Fatal(err)
	}
	if tk.WaitReason != "" || tk.WaitDetail != nil {
		t.Fatalf("after disconnect+pass: wait=%q detail=%v, want empty", tk.WaitReason, tk.WaitDetail)
	}
	if !hasHistoryKind(t, r.st, it.ID, "t1", "run_failed") {
		t.Fatalf("expected run_failed to remain in history")
	}
}

func TestAcceptAndReviewDisconnectConcurrently(t *testing.T) {
	ctx := context.Background()

	t.Run("accept while review run active then review disconnects", func(t *testing.T) {
		r := newRig(t)
		reviewStarted := make(chan struct{})
		releaseReview := make(chan struct{})
		r.roles(committer, func(topic, cwd, prompt string) (string, error) {
			close(reviewStarted)
			<-releaseReview
			return "", errors.New("review stream dropped")
		})
		it := r.begin(func(c *store.Config) {
			c.Verification = "all"
			c.Acceptance = "all"
		}, titled("accept vs disconnect")...)

		<-reviewStarted
		if _, err := r.engine().Accept(ctx, person, DecideInput{
			Iteration: it.ID,
			Task:      "t1",
			OutputRev: 1,
			Anyway:    true,
		}); err != nil {
			t.Fatal(err)
		}
		r.waitTask(it.ID, "t1", func(tk store.Task) bool { return tk.Phase == store.PhaseDone })

		close(releaseReview)
		waitFor(t, func() bool { return hasHistoryKind(t, r.st, it.ID, "t1", "run_failed") })

		tk, err := r.st.Task(ctx, it.ID, "t1")
		if err != nil {
			t.Fatal(err)
		}
		if tk.Phase != store.PhaseDone || tk.WaitReason != "" || tk.WaitDetail != nil {
			t.Fatalf("after accept+disconnect: phase=%s wait=%q detail=%v, want done with empty wait", tk.Phase, tk.WaitReason, tk.WaitDetail)
		}
	})

	t.Run("review disconnects first then person accepts anyway", func(t *testing.T) {
		r := newRig(t)
		r.roles(committer, func(topic, cwd, prompt string) (string, error) {
			return "", errors.New("review stream dropped")
		})
		it := r.begin(func(c *store.Config) {
			c.Verification = "all"
			c.Acceptance = "all"
		}, titled("disconnect then accept")...)

		r.waitTask(it.ID, "t1", func(tk store.Task) bool {
			return tk.Phase == store.PhaseReview && tk.WaitReason == WaitRunFailed
		})

		if _, err := r.engine().Accept(ctx, person, DecideInput{
			Iteration: it.ID,
			Task:      "t1",
			OutputRev: 1,
			Anyway:    true,
		}); err != nil {
			t.Fatal(err)
		}
		r.waitTask(it.ID, "t1", func(tk store.Task) bool { return tk.Phase == store.PhaseDone })

		tk, err := r.st.Task(ctx, it.ID, "t1")
		if err != nil {
			t.Fatal(err)
		}
		if tk.WaitReason != "" || tk.WaitDetail != nil {
			t.Fatalf("after disconnect+accept: wait=%q detail=%v, want empty", tk.WaitReason, tk.WaitDetail)
		}
	})
}

func TestCancelTaskClearsWaitReason(t *testing.T) {
	ctx := context.Background()
	r := newRig(t)
	r.roles(func(topic, cwd, prompt string) (string, error) {
		return "", errors.New("executor crashed")
	}, committer)
	it := r.begin(func(c *store.Config) {
		c.Verification = "pick"
	}, titled("fail then cancel")...)

	r.waitTask(it.ID, "t1", func(tk store.Task) bool {
		return tk.Phase == store.PhaseWork && tk.WaitReason == WaitRunFailed
	})

	if _, err := r.engine().CancelTask(ctx, person, CancelTaskInput{
		Iteration: it.ID,
		Task:      "t1",
		Reason:    "no longer needed",
	}); err != nil {
		t.Fatal(err)
	}

	tk, err := r.st.Task(ctx, it.ID, "t1")
	if err != nil {
		t.Fatal(err)
	}
	if tk.Phase != store.PhaseCancelled || tk.WaitReason != "" || tk.WaitDetail != nil || tk.WakeAt != 0 {
		t.Fatalf("after cancel: phase=%s wait=%q detail=%v wake=%d, want cancelled with empty wait", tk.Phase, tk.WaitReason, tk.WaitDetail, tk.WakeAt)
	}
	if isStuckTask(tk) {
		t.Fatalf("cancelled task must not be stuck")
	}
	curIt, err := r.st.Iteration(ctx, it.ID)
	if err != nil {
		t.Fatal(err)
	}
	board, err := r.engine().Board(ctx, curIt)
	if err != nil {
		t.Fatal(err)
	}
	dec, err := r.engine().Decisions(ctx, person, it.ID)
	if err != nil {
		t.Fatal(err)
	}
	items := dec["items"].([]Decision)
	if board.Iteration.Needs != 0 || len(items) != 0 {
		t.Fatalf("cancelled task must not enter Needs/Decisions: needs=%d decisions=%d", board.Iteration.Needs, len(items))
	}
}

func TestLegacyDBClearsStaleWaitOnFinishedTasks(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	now := int64(1_700_000_000_000)
	tick := func() int64 { now++; return now }

	// Seed a database and downgrade user_version to 5 with stale wait_reason on finished tasks.
	st, err := store.Open(dir, tick)
	if err != nil {
		t.Fatal(err)
	}
	if err := st.Tx(ctx, func(tx *store.Tx) error {
		if _, _, err := tx.InsertIteration(ctx, store.Iteration{
			ID: "i-legacy", CreateKey: "ck-legacy", State: store.StateRunning,
			Config: store.Config{Title: "legacy", Concurrency: 1},
		}); err != nil {
			return err
		}
		_, err := tx.AddTasks(ctx, "i-legacy", []store.NewTask{
			{SourceKey: "a", Spec: store.TaskSpec{Title: "done task"}, Approved: true},
			{SourceKey: "b", Spec: store.TaskSpec{Title: "cancelled task"}, Approved: true},
			{SourceKey: "c", Spec: store.TaskSpec{Title: "skipped task"}, Approved: true},
			{SourceKey: "d", Spec: store.TaskSpec{Title: "failed active task"}, Approved: true},
		})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.Close(); err != nil {
		t.Fatal(err)
	}

	raw, err := sql.Open("sqlite", "file:"+filepath.Join(dir, "iteration-v2.db"))
	if err != nil {
		t.Fatal(err)
	}
	detailJSON := `{"code":"run_error","params":{"error":"session dropped"}}`
	for _, stmt := range []string{
		`UPDATE tasks SET phase = 'done', wait_reason = 'run_failed', wait_detail = '` + detailJSON + `', wake_at = 1700000100000 WHERE iid = 'i-legacy' AND id = 't1'`,
		`UPDATE tasks SET phase = 'cancelled', wait_reason = 'run_failed', wait_detail = '` + detailJSON + `' WHERE iid = 'i-legacy' AND id = 't2'`,
		`UPDATE tasks SET phase = 'skipped', wait_reason = 'run_failed', wait_detail = '` + detailJSON + `' WHERE iid = 'i-legacy' AND id = 't3'`,
		`UPDATE tasks SET phase = 'work', wait_reason = 'run_failed', wait_detail = '` + detailJSON + `' WHERE iid = 'i-legacy' AND id = 't4'`,
		`PRAGMA user_version = 5`,
	} {
		if _, err := raw.ExecContext(ctx, stmt); err != nil {
			t.Fatalf("seed legacy db (%s): %v", stmt, err)
		}
	}
	if err := raw.Close(); err != nil {
		t.Fatal(err)
	}

	// Re-open with current store (triggers migration from v5) and inspect via Engine.
	st2, err := store.Open(dir, tick)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = st2.Close() }()

	eng := New(Options{Store: st2, Now: func() time.Time { return time.UnixMilli(tick()) }})

	for _, id := range []string{"t1", "t2", "t3"} {
		tk, err := st2.Task(ctx, "i-legacy", id)
		if err != nil {
			t.Fatal(err)
		}
		if tk.WaitReason != "" || tk.WaitDetail != nil || tk.WakeAt != 0 {
			t.Fatalf("migrated finished task %s still has wait: reason=%q detail=%v wake=%d", id, tk.WaitReason, tk.WaitDetail, tk.WakeAt)
		}
		if isStuckTask(tk) {
			t.Fatalf("migrated finished task %s must not be stuck", id)
		}
	}
	// Unfinished task t4 must keep its wait_reason.
	t4, err := st2.Task(ctx, "i-legacy", "t4")
	if err != nil {
		t.Fatal(err)
	}
	if t4.WaitReason != WaitRunFailed || t4.WaitDetail == nil {
		t.Fatalf("unfinished task t4 lost wait: reason=%q detail=%v", t4.WaitReason, t4.WaitDetail)
	}
	if !isStuckTask(t4) {
		t.Fatalf("unfinished failed task t4 should remain stuck")
	}

	it, err := st2.Iteration(ctx, "i-legacy")
	if err != nil {
		t.Fatal(err)
	}
	board, err := eng.Board(ctx, it)
	if err != nil {
		t.Fatal(err)
	}
	dec, err := eng.Decisions(ctx, person, "i-legacy")
	if err != nil {
		t.Fatal(err)
	}
	items := dec["items"].([]Decision)
	if board.Iteration.Needs != 1 || len(items) != 1 || items[0].ID != "i-legacy/t4" {
		t.Fatalf("unexpected Needs/Decisions: needs=%d decisions=%+v", board.Iteration.Needs, items)
	}
	for _, row := range board.Tasks {
		if row.ID == "t4" {
			if row.WaitReason != WaitRunFailed {
				t.Fatalf("t4 board row wait=%q, want %s", row.WaitReason, WaitRunFailed)
			}
			continue
		}
		if row.WaitReason != "" || row.WaitDetail != nil {
			t.Fatalf("finished board row %s still has wait: %+v", row.ID, row)
		}
	}

	detail, err := eng.TaskDetail(ctx, it, "t1", false)
	if err != nil {
		t.Fatal(err)
	}
	if detail.Phase != store.PhaseDone || detail.WaitReason != "" || detail.WaitDetail != nil {
		t.Fatalf("t1 detail row still has wait: %+v", detail.TaskRow)
	}
}
