package app

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"testing"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/runprofile"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// landed puts a landing of a task on record: on branch, or on the target branch when it is "".
func landed(t *testing.T, st *store.Store, iterID, task, branch string) {
	t.Helper()
	ctx := context.Background()
	id := fmt.Sprintf("land-%s-%s-%s", iterID, task, branch)
	if _, err := st.CreateLandingRun(ctx, store.LandingRun{
		ID: id, IterationID: iterID, TaskID: task, AttemptNo: 1, RepoKey: "k", Host: "local", RepoRoot: "/p", TargetRef: "main", State: store.LandingStateLanded, FinishedAt: st.NowMs(),
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.UpsertLandingCheckoutAttempt(ctx, store.LandingCheckoutAttempt{RunID: id, IterationID: iterID, TargetRef: "main", FallbackBranch: branch}); err != nil {
		t.Fatal(err)
	}
}

// All tasks are accepted, and two of them are on a branch of their own because a file of the person's was in the way.
func TestAnIterationThatIsDoneSaysWhatIsNotInTheTargetBranch(t *testing.T) {
	a, st := newD2cTestApp(t)
	ctx := context.Background()
	seedD2cIteration(t, st, "it", "Night")
	for _, id := range []string{"T1", "T2", "T3"} {
		if _, _, err := st.CreateTask(ctx, domain.Task{IterationID: "it", ID: id, Title: id, Source: domain.SourceManual, Status: domain.TaskAccepted, CurrentAttempt: 1}, "ev-"+id, "human:owner"); err != nil {
			t.Fatal(err)
		}
	}
	landed(t, st, "it", "T1", "")
	if _, err := st.UpsertLandingFallbackHold(ctx, store.LandingFallbackHold{
		IterationID: "it", RepoRoot: "/p", TargetRef: "main", FallbackBranch: "iteration/night", BlockingDir: "/p", BlockingReason: "overlap_files", BlockingFilesJSON: `["T2.txt"]`, LastTaskID: "T3",
	}); err != nil {
		t.Fatal(err)
	}
	landed(t, st, "it", "T2", "iteration/night")
	landed(t, st, "it", "T3", "iteration/night")
	prof, err := a.RunProfileManager()
	if err != nil {
		t.Fatal(err)
	}
	p := runprofile.DefaultProfile("it")
	p.Stop.WhenQueueDrained = true
	if _, err := prof.SetProfile(ctx, p); err != nil {
		t.Fatal(err)
	}
	if res, err := prof.Evaluate(ctx, "it", "test"); err != nil || !res.Completed || !strings.HasPrefix(res.Summary.SummaryText, "有 2 件在单独分支 iteration/night，还没进 main") {
		t.Fatalf("%+v, %v", res.Summary, err)
	}
	type held struct {
		Branch, TargetRef string
		TaskIDs           []string
	}
	view := func(method string, handler ViewMethodHandler, into any) {
		t.Helper()
		res, err := handler(ctx, humanViewReq(method, map[string]any{"iterationId": "it"}))
		if err != nil {
			t.Fatalf("%s: %v", method, err)
		}
		b, _ := json.Marshal(res)
		if err := json.Unmarshal(b, into); err != nil {
			t.Fatal(err)
		}
	}
	look := func() (all []*held, summary, inbox string) {
		t.Helper()
		var list struct{ Iterations []struct{ LandingHold *held } }
		var head struct{ Iteration struct{ LandingHold *held } }
		var out struct {
			LandingHold       *held
			CompletionSummary struct {
				SummaryText, FallbackBranch, FallbackTargetRef string
				FallbackTaskIDs                                []string
				WaitingHumanCount                              int
			}
		}
		var dec struct {
			Items []struct {
				Kind      string
				CanInline bool
				TaskIDs   []string
			}
		}
		view("ui.iterations.list", a.handleViewIterationsList, &list)
		view("ui.iteration.header", a.handleViewIterationHeader, &head)
		view("ui.iteration.outcomes", a.handleViewIterationOutcomes, &out)
		view("ui.decisions.list", a.handleUIDecisionsList, &dec)
		for _, d := range dec.Items {
			inbox += fmt.Sprintf("%s %v %v;", d.Kind, d.CanInline, d.TaskIDs)
		}
		s := out.CompletionSummary
		return []*held{list.Iterations[0].LandingHold, head.Iteration.LandingHold, out.LandingHold}, fmt.Sprintf("%d %s %s %v %s", s.WaitingHumanCount, s.FallbackBranch, s.FallbackTargetRef, s.FallbackTaskIDs, s.SummaryText), inbox
	}
	all, summary, inbox := look()
	for i, h := range all {
		if h == nil || h.Branch != "iteration/night" || h.TargetRef != "main" || !slices.Equal(h.TaskIDs, []string{"T2", "T3"}) {
			t.Fatalf("page %d: %+v", i, h)
		}
	}
	if !strings.HasPrefix(summary, "1 iteration/night main [T2 T3] 有 2 件在单独分支 iteration/night，还没进 main") || inbox != "landing_hold true [T2 T3];" {
		t.Fatalf("summary %q, inbox %q", summary, inbox)
	}

	// Merged back: what was written down then does not say so any more.
	if err := st.ResolveLandingFallbackHold(ctx, "it"); err != nil {
		t.Fatal(err)
	}
	all, summary, inbox = look()
	if all[0] != nil || all[1] != nil || all[2] != nil || inbox != "" || !strings.HasPrefix(summary, "0   [] 已自然收尾") {
		t.Fatalf("%v, summary %q, inbox %q", all, summary, inbox)
	}

	// The next one that has to wait is the only one that does.
	if _, err := st.UpsertLandingFallbackHold(ctx, store.LandingFallbackHold{IterationID: "it", RepoRoot: "/p", TargetRef: "main", FallbackBranch: "iteration/night", BlockingDir: "/p", BlockingReason: "overlap_files", CreatedAt: st.NowMs() + 1}); err != nil {
		t.Fatal(err)
	}
	if all, _, _ = look(); all[0] == nil || len(all[0].TaskIDs) != 0 {
		t.Fatalf("%+v", all[0])
	}
}
