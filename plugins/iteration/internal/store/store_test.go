package store_test

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func fixedClock(start int64) func() time.Time {
	cur := start
	return func() time.Time {
		t := time.UnixMilli(cur)
		cur += 1000
		return t
	}
}

func openTestStore(t *testing.T) *store.Store {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "plugin-data", "iteration", "files")
	st, err := store.Open(context.Background(), dir, store.Options{Now: fixedClock(1_700_000_000_000)})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return st
}

// I01: isolated storage, symlink refusal, idempotent reopen, legacy data untouched.
func TestStoreIsolationAndSecurity(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()

	// Create a simulated legacy iteration directory alongside plugin-data and verify it is never touched.
	legacyDir := filepath.Join(root, "iterations")
	if err := os.MkdirAll(legacyDir, 0o700); err != nil {
		t.Fatal(err)
	}
	legacyFile := filepath.Join(legacyDir, "legacy.json")
	legacyPayload := []byte(`{"legacy":"do-not-touch"}`)
	if err := os.WriteFile(legacyFile, legacyPayload, 0o600); err != nil {
		t.Fatal(err)
	}
	legacyStatBefore, err := os.Stat(legacyFile)
	if err != nil {
		t.Fatal(err)
	}

	// Reject empty and relative paths.
	if _, err := store.Open(ctx, ""); !errors.Is(err, domain.ErrInvalidDataDir) {
		t.Fatalf("expected ErrInvalidDataDir for empty path, got %v", err)
	}
	if _, err := store.Open(ctx, "relative/path"); !errors.Is(err, domain.ErrInvalidDataDir) {
		t.Fatalf("expected ErrInvalidDataDir for relative path, got %v", err)
	}

	// Reject symlinked dataDir.
	realTarget := filepath.Join(root, "real-target")
	if err := os.MkdirAll(realTarget, 0o700); err != nil {
		t.Fatal(err)
	}
	symDir := filepath.Join(root, "sym-data")
	if err := os.Symlink(realTarget, symDir); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Open(ctx, symDir); !errors.Is(err, domain.ErrSymlinkRefused) {
		t.Fatalf("expected ErrSymlinkRefused for symlink dataDir, got %v", err)
	}

	// Open valid isolated dataDir and verify permissions + migrations.
	dataDir := filepath.Join(root, "plugin-data", "iteration", "files")
	st, err := store.Open(ctx, dataDir, store.Options{Now: fixedClock(1_700_000_000_000)})
	if err != nil {
		t.Fatalf("Open valid dataDir: %v", err)
	}
	ver, err := st.SchemaVersion(ctx)
	if err != nil || ver < 2 {
		t.Fatalf("SchemaVersion = (%d, %v), want (>= 2, nil)", ver, err)
	}
	if fi, err := os.Stat(filepath.Dir(st.DBPath())); err != nil || fi.Mode().Perm() != 0o700 {
		t.Fatalf("store dir perm = %v (err=%v), want 0700", fi.Mode().Perm(), err)
	}
	if fi, err := os.Stat(st.DBPath()); err != nil || fi.Mode().Perm() != 0o600 {
		t.Fatalf("db file perm = %v (err=%v), want 0600", fi.Mode().Perm(), err)
	}
	if err := st.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}

	// Reopening is idempotent.
	st2, err := store.Open(ctx, dataDir, store.Options{Now: fixedClock(1_700_000_010_000)})
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}
	defer st2.Close()
	if ver2, err := st2.SchemaVersion(ctx); err != nil || ver2 != ver {
		t.Fatalf("reopen SchemaVersion = (%d, %v), want (%d, nil)", ver2, err, ver)
	}

	// Verify legacy file was not modified.
	legacyStatAfter, err := os.Stat(legacyFile)
	if err != nil {
		t.Fatal(err)
	}
	if !legacyStatAfter.ModTime().Equal(legacyStatBefore.ModTime()) || legacyStatAfter.Size() != legacyStatBefore.Size() {
		t.Fatalf("legacy file was modified unexpectedly")
	}
}

// I02: transactional rollback on interruption, optimistic version lock, replay idempotency, reserved slots.
func TestTransactionsOptimisticLockAndReplay(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)

	it, err := st.CreateIteration(ctx, domain.Iteration{
		ID:                     "iter-1",
		Title:                  "Overnight run",
		Direction:              "Ship C1 cleanly",
		MaxConcurrency:         2,
		ManagerDailyTokenLimit: 100_000,
		WorkerDailyTokenLimit:  500_000,
	}, "ev-iter-1", "user")
	if err != nil {
		t.Fatalf("CreateIteration: %v", err)
	}
	if it.Version != 1 || it.ManagerDailyTokenLimit != 100_000 || it.WorkerDailyTokenLimit != 500_000 {
		t.Fatalf("unexpected iteration: %+v", it)
	}

	// Simulate write interruption mid-transaction: must roll back both task and event.
	simErr := errors.New("simulated crash before commit")
	err = st.WithTx(ctx, func(tx *sql.Tx) error {
		_, _, err := st.CreateTaskTx(ctx, tx, domain.Task{
			IterationID: "iter-1",
			ID:          "T-rolled-back",
			Title:       "Should not exist",
			Source:      domain.SourceManual,
		}, "ev-rolled-back", "user")
		if err != nil {
			return err
		}
		return simErr
	})
	if !errors.Is(err, simErr) {
		t.Fatalf("expected simErr, got %v", err)
	}
	if _, err := st.GetTask(ctx, "iter-1", "T-rolled-back"); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("expected rolled back task to not exist, got %v", err)
	}
	evs, err := st.ListEvents(ctx, "iter-1", 0, 50)
	if err != nil || len(evs) != 1 {
		t.Fatalf("expected only 1 event after rollback, got %d (err=%v)", len(evs), err)
	}

	// Create task and verify optimistic locking rejects stale version.
	task, dup, err := st.CreateTask(ctx, domain.Task{
		IterationID: "iter-1",
		ID:          "T1",
		Title:       "Build skeleton",
		Source:      domain.SourceManual,
	}, "ev-t1-create", "user")
	if err != nil || dup || task.Version != 1 {
		t.Fatalf("CreateTask = (%+v, %v, %v)", task, dup, err)
	}

	updated, err := st.UpdateTaskStatus(ctx, "iter-1", "T1", 1, domain.TaskRunning, "", "ev-t1-run", "scheduler")
	if err != nil || updated.Version != 2 || updated.Status != domain.TaskRunning {
		t.Fatalf("UpdateTaskStatus = (%+v, %v)", updated, err)
	}

	// Old version (1) must NOT overwrite new state (2).
	if _, err := st.UpdateTaskStatus(ctx, "iter-1", "T1", 1, domain.TaskFailed, "stale", "ev-t1-stale", "worker"); !errors.Is(err, domain.ErrVersionConflict) {
		t.Fatalf("expected ErrVersionConflict, got %v", err)
	}
	cur, err := st.GetTask(ctx, "iter-1", "T1")
	if err != nil || cur.Version != 2 || cur.Status != domain.TaskRunning {
		t.Fatalf("task state mutated by stale write: %+v (err=%v)", cur, err)
	}

	// Attempt creation + operation_id replay idempotency (exact side-effect count = 1).
	att1, replayed, err := st.CreateAttempt(ctx, domain.TaskAttempt{
		IterationID: "iter-1",
		TaskID:      "T1",
		Role:        domain.RoleWorker,
		AgentID:     "codex",
		OperationID: "op-start-t1-1",
	}, "ev-att-1", "scheduler")
	if err != nil || replayed || att1.AttemptNo != 1 {
		t.Fatalf("CreateAttempt 1 = (%+v, %v, %v)", att1, replayed, err)
	}
	attReplay, replayed, err := st.CreateAttempt(ctx, domain.TaskAttempt{
		IterationID: "iter-1",
		TaskID:      "T1",
		Role:        domain.RoleWorker,
		AgentID:     "codex",
		OperationID: "op-start-t1-1",
	}, "ev-att-1-dup", "scheduler")
	if err != nil || !replayed || attReplay.AttemptNo != 1 {
		t.Fatalf("CreateAttempt replay = (%+v, %v, %v)", attReplay, replayed, err)
	}
	attempts, err := st.ListAttempts(ctx, "iter-1", "T1")
	if err != nil || len(attempts) != 1 {
		t.Fatalf("expected exactly 1 attempt after replay, got %d", len(attempts))
	}

	// Stale attempt version cannot overwrite newer attempt status.
	att2, err := st.UpdateAttemptStatus(ctx, "iter-1", "T1", 1, 1, domain.AttemptSucceeded, "done", "", "ev-att-done", "worker")
	if err != nil || att2.Version != 2 {
		t.Fatalf("UpdateAttemptStatus = (%+v, %v)", att2, err)
	}
	if _, err := st.UpdateAttemptStatus(ctx, "iter-1", "T1", 1, 1, domain.AttemptFailed, "", "late fail", "ev-att-late", "worker"); !errors.Is(err, domain.ErrVersionConflict) {
		t.Fatalf("expected ErrVersionConflict on attempt, got %v", err)
	}

	// Event replay idempotency.
	replayed, err = st.AppendEvent(ctx, domain.Event{
		EventID:     "ev-att-done",
		IterationID: "iter-1",
		TaskID:      "T1",
		Kind:        "attempt.status_changed",
	})
	if err != nil || !replayed {
		t.Fatalf("expected replayed=true for duplicate event_id, got (%v, %v)", replayed, err)
	}

	// Separate manager vs worker daily usage tracking + idempotent replay.
	if r, err := st.RecordUsage(ctx, domain.UsageRecord{
		IterationID:    "iter-1",
		Scope:          domain.UsageScopeManager,
		DayKey:         "2026-12-28",
		InputTokens:    1200,
		OutputTokens:   300,
		IdempotencyKey: "usage-mgr-1",
	}); err != nil || r {
		t.Fatalf("RecordUsage manager: (%v, %v)", r, err)
	}
	// Replay same idempotency key: must not double-count.
	if r, err := st.RecordUsage(ctx, domain.UsageRecord{
		IterationID:    "iter-1",
		Scope:          domain.UsageScopeManager,
		DayKey:         "2026-12-28",
		InputTokens:    1200,
		OutputTokens:   300,
		IdempotencyKey: "usage-mgr-1",
	}); err != nil || !r {
		t.Fatalf("RecordUsage manager replay: (%v, %v)", r, err)
	}
	if _, err := st.RecordUsage(ctx, domain.UsageRecord{
		IterationID:    "iter-1",
		Scope:          domain.UsageScopeWorker,
		TaskID:         "T1",
		AttemptNo:      1,
		DayKey:         "2026-12-28",
		InputTokens:    5000,
		OutputTokens:   1000,
		IdempotencyKey: "usage-wrk-1",
	}); err != nil {
		t.Fatalf("RecordUsage worker: %v", err)
	}

	mgrSum, err := st.SumDailyUsage(ctx, "iter-1", domain.UsageScopeManager, "2026-12-28")
	if err != nil || mgrSum != 1500 {
		t.Fatalf("manager usage = (%d, %v), want 1500", mgrSum, err)
	}
	wrkSum, err := st.SumDailyUsage(ctx, "iter-1", domain.UsageScopeWorker, "2026-12-28")
	if err != nil || wrkSum != 6000 {
		t.Fatalf("worker usage = (%d, %v), want 6000", wrkSum, err)
	}
}

// Another process may be in the file at the moment it is opened, a backup, or whoever reads it after a crash.
func TestOpenWaitsForWhoeverIsInTheFile(t *testing.T) {
	ctx, dir := context.Background(), t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "store"), 0o700); err != nil {
		t.Fatal(err)
	}
	other, err := sql.Open("sqlite", filepath.Join(dir, "store", "iteration.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	other.SetMaxOpenConns(1)
	for _, q := range []string{"CREATE TABLE theirs (x)", "BEGIN EXCLUSIVE"} {
		if _, err := other.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	time.AfterFunc(300*time.Millisecond, func() { _, _ = other.Exec("COMMIT") })
	st, err := store.Open(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	_ = st.Close()
}

// A transaction that reads first and then writes is refused on the spot while somebody else writes, unless it asked for
// the write lock to begin with; then it waits, as everything else does.
func TestATransactionWaitsWhileSomebodyElseWrites(t *testing.T) {
	ctx, dir := context.Background(), t.TempDir()
	st, err := store.Open(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	other, err := sql.Open("sqlite", filepath.Join(dir, "store", "iteration.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	other.SetMaxOpenConns(1)
	if _, err := other.Exec("BEGIN IMMEDIATE"); err != nil {
		t.Fatal(err)
	}
	time.AfterFunc(200*time.Millisecond, func() { _, _ = other.Exec("COMMIT") })
	if _, err := st.CreateIteration(ctx, domain.Iteration{ID: "it", Title: "it", Status: domain.IterationRunning}, "ev", "human"); err != nil {
		t.Fatalf("it did not wait: %v", err)
	}

	// The driver drops a connection whose query was cut off. The next one is no different.
	cut, cancel := context.WithCancel(ctx)
	cancel()
	_ = st.WithTx(cut, func(*sql.Tx) error { return nil })
	if _, _, err := st.CreateTask(ctx, domain.Task{IterationID: "nowhere", ID: "T", Title: "T"}, "ev-t", "human"); err == nil {
		t.Fatal("a task of no iteration was taken: foreign keys are off")
	}
}
