package engine

import (
	"context"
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
