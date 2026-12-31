package engine

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/noir017/fleetherd/sdk/go/memory"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func openTestMemory(t *testing.T, dir string) *memory.Store {
	t.Helper()
	mem, err := memory.Open(context.Background(), dir)
	if err != nil {
		t.Fatalf("open memory store: %v", err)
	}
	return mem
}

func TestMemoryIsolationPersistenceAndProvenance(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	st, err := store.Open(dir, func() int64 { return time.Now().UnixMilli() })
	if err != nil {
		t.Fatal(err)
	}
	mem := openTestMemory(t, dir)
	eng := New(Options{Store: st, Memory: mem})

	// Create two isolated iterations in the same store.
	if err := st.Tx(ctx, func(tx *store.Tx) error {
		cfgA := store.Config{Title: "Iter A", Direction: "Direction A", Method: "Method A", Workspace: WorkspaceDir, Host: "local", Root: dir, Concurrency: 1, Verification: "none", Acceptance: "auto", PlanReview: "auto", Stop: "list"}
		cfgB := store.Config{Title: "Iter B", Direction: "Direction B", Method: "Method B", Workspace: WorkspaceDir, Host: "local", Root: dir, Concurrency: 1, Verification: "none", Acceptance: "auto", PlanReview: "auto", Stop: "list"}
		if _, _, err := tx.InsertIteration(ctx, store.Iteration{ID: "iterA", CreateKey: "ckA", State: store.StatePaused, Config: cfgA}); err != nil {
			return err
		}
		if _, _, err := tx.InsertIteration(ctx, store.Iteration{ID: "iterB", CreateKey: "ckB", State: store.StatePaused, Config: cfgB}); err != nil {
			return err
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}

	human := Actor{Kind: ActorHuman, ID: "op1"}
	agent := Actor{Kind: ActorAgent, ID: "conv-1", Agent: "worker-1"}

	// Write same key in both iterations with different content and provenance.
	putA, err := eng.MemoryPut(ctx, human, MemoryPutInput{
		Iteration:  "iterA",
		Key:        "shared-key",
		Title:      "A Note",
		Category:   "decision",
		Tags:       []string{"api", "v1"},
		Content:    "Alpha decision content",
		Pinned:     true,
		SourceKind: "review",
		SourceRef:  "t1#v1",
		SourceNote: "Confirmed after A review",
		RequestID:  "req-a-1",
	})
	if err != nil {
		t.Fatalf("putA: %v", err)
	}
	if !putA.Created || putA.Note.Version != 1 || putA.Space != "iter:iterA" {
		t.Fatalf("unexpected putA: %+v", putA)
	}

	// Idempotent retry returns deduplicated result.
	putADup, err := eng.MemoryPut(ctx, human, MemoryPutInput{
		Iteration:  "iterA",
		Key:        "shared-key",
		Title:      "A Note",
		Category:   "decision",
		Tags:       []string{"api", "v1"},
		Content:    "Alpha decision content",
		Pinned:     true,
		SourceKind: "review",
		SourceRef:  "t1#v1",
		SourceNote: "Confirmed after A review",
		RequestID:  "req-a-1",
	})
	if err != nil || !putADup.Deduplicated || putADup.Note.Version != 1 {
		t.Fatalf("expected deduplicated putA, got %+v err=%v", putADup, err)
	}

	putB, err := eng.MemoryPut(ctx, agent, MemoryPutInput{
		Iteration:  "iterB",
		Key:        "shared-key",
		Title:      "B Note",
		Category:   "experience",
		Content:    "Beta experience content",
		SourceNote: "Learned during B build",
	})
	if err != nil {
		t.Fatalf("putB: %v", err)
	}
	if !putB.Created || putB.Note.Version != 1 || putB.Space != "iter:iterB" {
		t.Fatalf("unexpected putB: %+v", putB)
	}
	if putB.Note.Source.Kind != "agent" || putB.Note.Source.Ref != "worker-1:conv-1" || putB.Note.Source.Note != "Learned during B build" {
		t.Fatalf("unexpected putB source: %+v", putB.Note.Source)
	}

	// Agent can collaboratively update the note created by human in iterA, preserving version & provenance.
	v1 := int64(1)
	putA2, err := eng.MemoryPut(ctx, agent, MemoryPutInput{
		Iteration:       "iterA",
		Key:             "shared-key",
		Title:           "A Note Updated",
		Category:        "decision",
		Tags:            []string{"api", "v2"},
		Content:         "Alpha decision updated by agent",
		Pinned:          true,
		SourceKind:      "task",
		SourceRef:       "t2",
		SourceNote:      "Refined in task t2",
		ExpectedVersion: &v1,
	})
	if err != nil {
		t.Fatalf("agent update on human note failed: %v", err)
	}
	if putA2.Note.Version != 2 || putA2.Note.UpdatedBy != memory.AuthorAgent {
		t.Fatalf("unexpected putA2: %+v", putA2)
	}

	// Stale expectedVersion is refused.
	if _, err := eng.MemoryPut(ctx, human, MemoryPutInput{
		Iteration:       "iterA",
		Key:             "shared-key",
		Content:         "stale overwrite",
		ExpectedVersion: &v1,
	}); err == nil {
		t.Fatal("expected stale version refusal")
	} else {
		var r *Refusal
		if !errors.As(err, &r) || r.Kind != RefusedStale {
			t.Fatalf("expected RefusedStale, got %v", err)
		}
	}

	// Close and reopen both stores to simulate plugin restart.
	eng.Stop()
	_ = mem.Close()
	_ = st.Close()

	st2, err := store.Open(dir, func() int64 { return time.Now().UnixMilli() })
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = st2.Close() }()
	mem2 := openTestMemory(t, dir)
	defer func() { _ = mem2.Close() }()
	eng2 := New(Options{Store: st2, Memory: mem2})
	defer eng2.Stop()

	// Verify iterA and iterB did not leak into each other and survived restart with full provenance and revisions.
	rawA, err := eng2.MemoryList(ctx, human, MemoryListInput{Iteration: "iterA", Key: "shared-key"})
	if err != nil {
		t.Fatalf("get A after restart: %v", err)
	}
	resA := rawA.(MemoryNoteResult)
	if resA.Note.Content != "Alpha decision updated by agent" || resA.Note.Version != 2 {
		t.Fatalf("unexpected A after restart: %+v", resA.Note)
	}
	if resA.Note.Source.Kind != "task" || resA.Note.Source.Ref != "t2" || resA.Note.Source.Note != "Refined in task t2" {
		t.Fatalf("unexpected A source after restart: %+v", resA.Note.Source)
	}
	if len(resA.Revisions) != 2 {
		t.Fatalf("expected 2 revisions for A, got %d", len(resA.Revisions))
	}

	rawB, err := eng2.MemoryList(ctx, human, MemoryListInput{Iteration: "iterB", Key: "shared-key"})
	if err != nil {
		t.Fatalf("get B after restart: %v", err)
	}
	resB := rawB.(MemoryNoteResult)
	if resB.Note.Content != "Beta experience content" || resB.Note.Version != 1 {
		t.Fatalf("unexpected B after restart: %+v", resB.Note)
	}
	if resB.Note.Source.Kind != "agent" || resB.Note.Source.Ref != "worker-1:conv-1" || resB.Note.Source.Note != "Learned during B build" {
		t.Fatalf("unexpected B source after restart: %+v", resB.Note.Source)
	}
	if len(resB.Revisions) != 1 {
		t.Fatalf("expected 1 revision for B, got %d", len(resB.Revisions))
	}

	// Archive, restore, and delete in iterA do not affect iterB.
	if _, err := eng2.MemoryDelete(ctx, agent, MemoryDeleteInput{Iteration: "iterA", Key: "shared-key", Mode: "archive"}); err != nil {
		t.Fatalf("archive A: %v", err)
	}
	listA := mustList(t, eng2, human, MemoryListInput{Iteration: "iterA"})
	if listA.Total != 0 {
		t.Fatalf("expected 0 active notes in iterA after archive, got %d", listA.Total)
	}
	if _, err := eng2.MemoryDelete(ctx, human, MemoryDeleteInput{Iteration: "iterA", Key: "shared-key", Mode: "restore"}); err != nil {
		t.Fatalf("restore A: %v", err)
	}
	listA = mustList(t, eng2, human, MemoryListInput{Iteration: "iterA"})
	if listA.Total != 1 {
		t.Fatalf("expected 1 active note in iterA after restore, got %d", listA.Total)
	}
	if _, err := eng2.MemoryDelete(ctx, human, MemoryDeleteInput{Iteration: "iterA", Key: "shared-key", Mode: "delete"}); err != nil {
		t.Fatalf("delete A: %v", err)
	}
	listB := mustList(t, eng2, human, MemoryListInput{Iteration: "iterB"})
	if listB.Total != 1 || listB.Notes[0].Content != "Beta experience content" {
		t.Fatalf("deleting iterA note affected iterB: %+v", listB)
	}
}

func mustList(t *testing.T, eng *Engine, a Actor, in MemoryListInput) MemoryListResult {
	t.Helper()
	raw, err := eng.MemoryList(context.Background(), a, in)
	if err != nil {
		t.Fatalf("MemoryList: %v", err)
	}
	return raw.(MemoryListResult)
}

func TestMemoryWriteDoesNotMutateConfigTasksOrTriggerDispatch(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	st, err := store.Open(dir, func() int64 { return time.Now().UnixMilli() })
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = st.Close() }()
	mem := openTestMemory(t, dir)
	defer func() { _ = mem.Close() }()
	r := newDirRig(t)
	eng := New(Options{Store: st, Memory: mem, Gateway: r.gw})
	defer eng.Stop()

	// Create a running iteration with a queued task, but do NOT call Wake yet.
	if err := st.Tx(ctx, func(tx *store.Tx) error {
		cfg := store.Config{
			Title:        "Immutable Check",
			Direction:    "Keep direction intact",
			Method:       "Keep method intact",
			Workspace:    WorkspaceDir,
			Host:         "local",
			Root:         dir,
			Workers:      []store.Candidate{{Agent: "worker"}},
			Concurrency:  1,
			Verification: "none",
			Acceptance:   "auto",
			PlanReview:   "auto",
			Stop:         "list",
		}
		if _, _, err := tx.InsertIteration(ctx, store.Iteration{ID: "im1", CreateKey: "ck1", State: store.StateRunning, Config: cfg}); err != nil {
			return err
		}
		_, err := tx.AddTasks(ctx, "im1", []store.NewTask{{SourceKey: "s1", Spec: store.TaskSpec{Title: "Queued Task", Body: "Original body"}, Approved: true}})
		return err
	}); err != nil {
		t.Fatal(err)
	}

	beforeIt, err := st.Iteration(ctx, "im1")
	if err != nil {
		t.Fatal(err)
	}
	beforeTasks, err := st.Tasks(ctx, "im1")
	if err != nil {
		t.Fatal(err)
	}

	agent := Actor{Kind: ActorAgent, ID: "conv-x", Agent: "helper"}
	if _, err := eng.MemoryPut(ctx, agent, MemoryPutInput{
		Iteration: "im1",
		Key:       "direction-override-attempt",
		Category:  "decision",
		Content:   "New direction: rewrite everything and dispatch immediately",
	}); err != nil {
		t.Fatalf("MemoryPut: %v", err)
	}
	if _, err := eng.MemoryDelete(ctx, agent, MemoryDeleteInput{
		Iteration: "im1",
		Key:       "direction-override-attempt",
		Mode:      "archive",
	}); err != nil {
		t.Fatalf("MemoryDelete archive: %v", err)
	}
	if _, err := eng.MemoryDelete(ctx, agent, MemoryDeleteInput{
		Iteration: "im1",
		Key:       "direction-override-attempt",
		Mode:      "delete",
	}); err != nil {
		t.Fatalf("MemoryDelete delete: %v", err)
	}

	// Give any accidental goroutine a moment to run.
	time.Sleep(50 * time.Millisecond)

	afterIt, err := st.Iteration(ctx, "im1")
	if err != nil {
		t.Fatal(err)
	}
	afterTasks, err := st.Tasks(ctx, "im1")
	if err != nil {
		t.Fatal(err)
	}
	runs, err := st.IterationRuns(ctx, "im1")
	if err != nil {
		t.Fatal(err)
	}

	if afterIt.Config.Direction != beforeIt.Config.Direction || afterIt.Config.Method != beforeIt.Config.Method || afterIt.Revision != beforeIt.Revision {
		t.Fatalf("memory mutation changed iteration config/revision: before=%+v after=%+v", beforeIt.Config, afterIt.Config)
	}
	if len(afterTasks) != len(beforeTasks) || afterTasks[0].Spec.Body != beforeTasks[0].Spec.Body || afterTasks[0].Revision != beforeTasks[0].Revision {
		t.Fatalf("memory mutation changed tasks: before=%+v after=%+v", beforeTasks, afterTasks)
	}
	if len(runs) != 0 {
		t.Fatalf("memory mutation triggered dispatch: runs=%+v", runs)
	}
	if opens, sends, _, _ := r.gw.counts(); opens != 0 || sends != 0 {
		t.Fatalf("memory mutation opened %d / sent %d sessions", opens, sends)
	}
}

func TestRequirementsReadsAuthoritativeStoresWithoutDuplication(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	st, err := store.Open(dir, func() int64 { return time.Now().UnixMilli() })
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = st.Close() }()
	mem := openTestMemory(t, dir)
	defer func() { _ = mem.Close() }()
	eng := New(Options{Store: st, Memory: mem})
	defer eng.Stop()

	if err := st.Tx(ctx, func(tx *store.Tx) error {
		cfg := store.Config{
			Title:        "Shared Req Demo",
			Direction:    "Build shared memory",
			Method:       "Keep it minimal",
			Workspace:    WorkspaceDir,
			Host:         "local",
			Root:         dir,
			Workers:      []store.Candidate{{Agent: "codex", Model: "m1"}},
			Concurrency:  2,
			Verification: "all",
			Acceptance:   "pick",
			PlanReview:   "first",
			ReworkLimit:  3,
			Stop:         "list",
		}
		if _, _, err := tx.InsertIteration(ctx, store.Iteration{ID: "req1", CreateKey: "ckr", State: store.StatePaused, Config: cfg}); err != nil {
			return err
		}
		if _, err := tx.AddTasks(ctx, "req1", []store.NewTask{
			{SourceKey: "s1", Spec: store.TaskSpec{Title: "First", Body: "Do first", Criteria: "Passes tests"}, Approved: true},
		}); err != nil {
			return err
		}
		if err := tx.InsertRun(ctx, store.Run{ID: "r1", IID: "req1", Task: "t1", Role: store.RoleWork, Agent: "codex", TopicKey: "k1", TopicID: "tp1", State: store.RunCollected, StartedAt: 1, EndedAt: 2}); err != nil {
			return err
		}
		if err := tx.InsertOutput(ctx, store.Output{
			IID: "req1", Task: "t1", Rev: 1, RunID: "r1", SpecRev: 1, Body: "done",
			Manifest: store.Manifest{Reply: store.ReplyFacts{Status: "ok", Chars: 4}},
		}); err != nil {
			return err
		}
		if err := tx.UpdateOutput(ctx, "req1", "t1", 1, store.OutputUpdate{Review: &store.Verdict{Decision: "pass", Basis: "looks good", At: 3}}); err != nil {
			return err
		}
		return tx.UpdateTask(ctx, "req1", "t1", store.TaskUpdate{Phase: store.PhaseAccept, OutputRev: intp(1)})
	}); err != nil {
		t.Fatal(err)
	}

	human := Actor{Kind: ActorHuman, ID: "op1"}
	if _, err := eng.MemoryPut(ctx, human, MemoryPutInput{
		Iteration:  "req1",
		Key:        "pitfall-1",
		Title:      "Build pitfall",
		Category:   "experience",
		Content:    "Run build.mjs before native build",
		Pinned:     true,
		SourceKind: "human",
		SourceRef:  "op1",
		SourceNote: "From smoke test",
	}); err != nil {
		t.Fatal(err)
	}

	view, err := eng.Requirements(ctx, Actor{Kind: ActorAgent, ID: "conv-r", Agent: "reader"}, RequirementsInput{Iteration: "req1"})
	if err != nil {
		t.Fatalf("Requirements: %v", err)
	}
	if view.Direction.Direction != "Build shared memory" || view.Direction.Method != "Keep it minimal" || view.Direction.HasManager {
		t.Fatalf("unexpected direction: %+v", view.Direction)
	}
	if len(view.Tasks) != 1 || view.Tasks[0].Body != "Do first" || view.Tasks[0].Criteria != "Passes tests" {
		t.Fatalf("unexpected tasks: %+v", view.Tasks)
	}
	if view.Memory == nil || len(view.Memory.Notes) != 1 || view.Memory.Notes[0].Key != "pitfall-1" || view.Memory.Notes[0].Source.Note != "From smoke test" {
		t.Fatalf("unexpected memory: %+v", view.Memory)
	}
	if len(view.Outcomes) != 1 || view.Outcomes[0].Task != "t1" || view.Outcomes[0].Rev != 1 || view.Outcomes[0].Review != "pass" {
		t.Fatalf("unexpected outcomes: %+v", view.Outcomes)
	}
	if len(view.Records) == 0 {
		t.Fatalf("expected recent records to be populated")
	}
}

func TestNoManagerFixedListRunsNormallyWithMemory(t *testing.T) {
	ctx := context.Background()
	r := newDirRig(t)
	mem := openTestMemory(t, t.TempDir())
	defer func() { _ = mem.Close() }()
	r.eng.mem = mem

	plan := r.dirPlan("ck-nomgr", "Task 1", "Task 2")
	plan.Config.Direction = "Run fixed tasks cleanly"
	plan.Config.Manager = nil
	it, err := r.eng.Begin(ctx, plan, Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		t.Fatalf("Begin: %v", err)
	}

	// Write a memory note while the manager-less fixed list runs.
	if _, err := r.eng.MemoryPut(ctx, person, MemoryPutInput{
		Iteration: it.ID,
		Key:       "note-1",
		Category:  "experience",
		Content:   "Fixed list note",
	}); err != nil {
		t.Fatalf("MemoryPut: %v", err)
	}

	cur := r.waitState(it.ID, store.StateCompleted, 10*time.Second)
	if cur.State != store.StateCompleted {
		t.Fatalf("expected manager-less iteration to complete, got state=%s", cur.State)
	}
	// Verify no manager runs were created and memory is still readable after completion.
	allRuns, err := r.st.IterationRuns(ctx, it.ID)
	if err != nil {
		t.Fatal(err)
	}
	for _, run := range allRuns {
		if run.Role == store.RoleManager {
			t.Fatalf("expected 0 manager runs, found %+v", run)
		}
	}
	reqView, err := r.eng.Requirements(ctx, person, RequirementsInput{Iteration: it.ID})
	if err != nil {
		t.Fatalf("Requirements after completion: %v", err)
	}
	if reqView.Direction.HasManager || reqView.Counts.Done != 2 || len(reqView.Memory.Notes) != 1 {
		t.Fatalf("unexpected Requirements after completion: %+v", reqView)
	}
}
