package engine

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func TestBoardOmitsRepeatedMethodAndReviewBasisWhileTaskDetailKeepsThem(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()
	p := r.plan("k-slim", "first task", "second task")
	p.Config.Method = "shared iteration method " + strings.Repeat("x", 500)
	it, err := r.eng.Begin(ctx, p, Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		t.Fatal(err)
	}
	it = r.waitState(it.ID, store.StateCompleted, 20e9)

	// Attach a review verdict with long basis on t1.
	reviewer := Actor{Kind: ActorAgent, ID: "web:reviewer", Agent: "other"}
	longBasis := "detailed review basis " + strings.Repeat("y", 400)
	if _, err := r.eng.Verify(ctx, reviewer, VerifyInput{Iteration: it.ID, Task: "t1", Rev: 1, Decision: "pass", Basis: longBasis}); err != nil {
		t.Fatal(err)
	}

	human := Actor{Kind: ActorHuman, ID: "me"}
	rawBoard, err := r.eng.View(ctx, human, ViewInput{Iteration: it.ID})
	if err != nil {
		t.Fatal(err)
	}
	b := rawBoard.(Board)
	if b.Iteration.Method != p.Config.Method {
		t.Fatalf("board iteration method missing: %q", b.Iteration.Method)
	}
	if len(b.Tasks) != 2 {
		t.Fatalf("want 2 tasks, got %d", len(b.Tasks))
	}
	for _, row := range b.Tasks {
		if row.EffectiveMethod != "" {
			t.Fatalf("board row %s should omit effectiveMethod, got %q", row.ID, row.EffectiveMethod)
		}
		if row.Review != nil && row.Review.Basis != "" {
			t.Fatalf("board row %s should omit review.basis, got %q", row.ID, row.Review.Basis)
		}
	}
	if b.Tasks[0].Review == nil || b.Tasks[0].Review.Decision != "pass" {
		t.Fatalf("board row t1 should keep review decision, got %+v", b.Tasks[0].Review)
	}

	rawDetail, err := r.eng.View(ctx, human, ViewInput{Iteration: it.ID, Task: "t1"})
	if err != nil {
		t.Fatal(err)
	}
	d := rawDetail.(TaskDetail)
	if d.EffectiveMethod != p.Config.Method {
		t.Fatalf("task detail should keep effectiveMethod, got %q", d.EffectiveMethod)
	}
	if d.Review == nil || d.Review.Basis != longBasis {
		t.Fatalf("task detail should keep full review.basis, got %+v", d.Review)
	}
	if len(d.Outputs) == 0 || d.Outputs[0].Review == nil || d.Outputs[0].Review.Basis != longBasis {
		t.Fatalf("task detail outputs should keep full review.basis, got %+v", d.Outputs)
	}
}

func TestBoardSinceIncrementalAndUnchanged(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()
	p := r.plan("k-inc", "task 1", "task 2", "task 3", "task 4")
	it, err := r.eng.Begin(ctx, p, Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		t.Fatal(err)
	}
	it = r.waitState(it.ID, store.StateCompleted, 20e9)

	human := Actor{Kind: ActorHuman, ID: "me"}
	rawFull, err := r.eng.View(ctx, human, ViewInput{Iteration: it.ID})
	if err != nil {
		t.Fatal(err)
	}
	full := rawFull.(Board)
	if full.Incremental || full.Unchanged || len(full.Tasks) != 4 {
		t.Fatalf("unexpected initial board: %+v", full)
	}

	// Same seq -> unchanged.
	rawUnchanged, err := r.eng.View(ctx, human, ViewInput{Iteration: it.ID, SinceSeq: full.Seq})
	if err != nil {
		t.Fatal(err)
	}
	unchanged := rawUnchanged.(Board)
	if !unchanged.Unchanged || unchanged.Seq != full.Seq || len(unchanged.Tasks) != 0 {
		t.Fatalf("want unchanged board, got %+v", unchanged)
	}

	// Edit one task -> incremental board with only that row + taskOrder.
	newBody := "updated body"
	if _, err := r.eng.EditTask(ctx, human, EditTaskInput{Iteration: it.ID, Task: "t2", Body: &newBody}); err != nil {
		t.Fatal(err)
	}
	rawInc, err := r.eng.View(ctx, human, ViewInput{Iteration: it.ID, SinceSeq: full.Seq})
	if err != nil {
		t.Fatal(err)
	}
	inc := rawInc.(Board)
	if !inc.Incremental || inc.Unchanged {
		t.Fatalf("want incremental board, got incremental=%v unchanged=%v", inc.Incremental, inc.Unchanged)
	}
	if len(inc.Tasks) != 1 || inc.Tasks[0].ID != "t2" || inc.Tasks[0].SpecRev <= full.Tasks[1].SpecRev {
		t.Fatalf("want only t2 in incremental tasks with bumped specRev, got %+v", inc.Tasks)
	}
	if len(inc.TaskOrder) != 4 || inc.TaskOrder[1] != "t2" {
		t.Fatalf("want 4-item taskOrder, got %+v", inc.TaskOrder)
	}
		if inc.Seq <= full.Seq {
			t.Fatalf("want seq > %d, got %d", full.Seq, inc.Seq)
		}
	}

func TestAgentViewDefaultsToUnfinishedTasks(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()
	err := r.st.Tx(ctx, func(tx *store.Tx) error {
		cfg := store.Config{Title: "mixed", Workspace: WorkspaceWorktree, PlanReview: "first", Stop: "list"}
		if _, _, err := tx.InsertIteration(ctx, store.Iteration{ID: "i-mix", CreateKey: "k-mix", State: store.StatePaused, Config: cfg}); err != nil {
			return err
		}
		_, err := tx.AddTasks(ctx, "i-mix", []store.NewTask{
			{SourceKey: "s1", Spec: store.TaskSpec{Title: "done one"}, Approved: true},
			{SourceKey: "s2", Spec: store.TaskSpec{Title: "done two"}, Approved: true},
			{SourceKey: "s3", Spec: store.TaskSpec{Title: "cancelled one"}, Approved: true},
			{SourceKey: "s4", Spec: store.TaskSpec{Title: "working one"}, Approved: true},
			{SourceKey: "s5", Spec: store.TaskSpec{Title: "review one"}, Approved: true},
			{SourceKey: "s6", Spec: store.TaskSpec{Title: "stuck one"}, Approved: true},
		})
		if err != nil {
			return err
		}
		if err := tx.UpdateTask(ctx, "i-mix", "t1", store.TaskUpdate{Phase: store.PhaseDone}); err != nil {
			return err
		}
		if err := tx.UpdateTask(ctx, "i-mix", "t2", store.TaskUpdate{Phase: store.PhaseDone}); err != nil {
			return err
		}
		if err := tx.UpdateTask(ctx, "i-mix", "t3", store.TaskUpdate{Phase: store.PhaseCancelled}); err != nil {
			return err
		}
		if err := tx.UpdateTask(ctx, "i-mix", "t5", store.TaskUpdate{Phase: store.PhaseReview}); err != nil {
			return err
		}
		stuck := WaitRunFailed
		return tx.UpdateTask(ctx, "i-mix", "t6", store.TaskUpdate{Wait: &stuck})
	})
	if err != nil {
		t.Fatal(err)
	}

	agent := Actor{Kind: ActorAgent, ID: "web#main#agent", Agent: "cc"}
	rawDefault, err := r.eng.View(ctx, agent, ViewInput{Iteration: "i-mix"})
	if err != nil {
		t.Fatal(err)
	}
	def := rawDefault.(Board)
	if len(def.Tasks) != 3 {
		t.Fatalf("default agent view should return only 3 unfinished tasks, got %d", len(def.Tasks))
	}
	gotIDs := []string{def.Tasks[0].ID, def.Tasks[1].ID, def.Tasks[2].ID}
	if strings.Join(gotIDs, ",") != "t4,t5,t6" {
		t.Fatalf("default agent view task IDs = %v, want [t4 t5 t6]", gotIDs)
	}
	if def.Omitted == nil {
		t.Fatalf("default agent view missing omitted summary")
	}
	if def.Omitted.Total != 3 || def.Omitted.Done != 2 || def.Omitted.Cancelled != 1 || def.Omitted.Skipped != 0 {
		t.Fatalf("unexpected omitted counts: %+v", def.Omitted)
	}
	if !strings.Contains(def.Omitted.Hint, "--all") || !strings.Contains(def.Omitted.Hint, "all=true") {
		t.Fatalf("omitted hint should explain how to see all tasks, got %q", def.Omitted.Hint)
	}
	if def.Iteration.Counts.Total != 6 || def.Iteration.Counts.Done != 3 {
		t.Fatalf("iteration counts should reflect full iteration, got %+v", def.Iteration.Counts)
	}

	// Agent view with All: true matches the full board returned to the web UI (ActorHuman).
	rawAll, err := r.eng.View(ctx, agent, ViewInput{Iteration: "i-mix", All: true})
	if err != nil {
		t.Fatal(err)
	}
	allBoard := rawAll.(Board)
	if allBoard.Omitted != nil {
		t.Fatalf("all=true board should not include omitted summary, got %+v", allBoard.Omitted)
	}
	if len(allBoard.Tasks) != 6 {
		t.Fatalf("all=true board want 6 tasks, got %d", len(allBoard.Tasks))
	}

	human := Actor{Kind: ActorHuman, ID: "me"}
	rawHuman, err := r.eng.View(ctx, human, ViewInput{Iteration: "i-mix"})
	if err != nil {
		t.Fatal(err)
	}
	humanBoard := rawHuman.(Board)
	if humanBoard.Omitted != nil || len(humanBoard.Tasks) != 6 {
		t.Fatalf("human board should return all 6 tasks without omitted, got len=%d omitted=%+v", len(humanBoard.Tasks), humanBoard.Omitted)
	}
	allJSON, _ := json.Marshal(allBoard)
	humanJSON, _ := json.Marshal(humanBoard)
	if string(allJSON) != string(humanJSON) {
		t.Fatalf("agent all=true board differs from human board:\nall:   %s\nhuman: %s", allJSON, humanJSON)
	}

	// Viewing a specific finished task (done or cancelled) still works directly.
	for _, tid := range []string{"t1", "t3"} {
		rawDetail, err := r.eng.View(ctx, agent, ViewInput{Iteration: "i-mix", Task: tid})
		if err != nil {
			t.Fatalf("view finished task %s: %v", tid, err)
		}
		d, ok := rawDetail.(TaskDetail)
		if !ok || d.ID != tid {
			t.Fatalf("view finished task %s returned %#v", tid, rawDetail)
		}
	}
}
