package app

import (
	"context"
	"encoding/json"
	"errors"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/collab"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planreview"
	"github.com/noir017/fleetherd/plugins/iteration/internal/runprofile"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func TestR7AddTasksAfterStartWithoutManagerAndPlanReview(t *testing.T) {
	ctx := context.Background()

	startChecklist := func(t *testing.T, planReviewMode string) (*App, *Registry, string) {
		t.Helper()
		a, reg := newTestViewApp(t)
		a.setService(d1bScopeGrantOverrideKey, d1bScopeGrantFn(func(_ context.Context, p gatewayplugin.RequestScopeGrantParams) (gatewayplugin.RequestScopeGrantResult, error) {
			return gatewayplugin.RequestScopeGrantResult{
				Grant: gatewayplugin.ScopeGrant{GrantID: "grant-r7-add-" + p.ScopeID, ScopeID: p.ScopeID},
			}, nil
		}))
		payload, _ := json.Marshal(d2aCreateDraftInput{
			d1bCreateDraftInput: d1bCreateDraftInput{
				Template:         "checklist",
				Title:            "Checklist No Manager",
				Host:             "local",
				Directory:        t.TempDir(),
				WorkspaceMode:    "worktree",
				TargetBranch:     "main",
				ChecklistText:    "T1: Initial task",
				MaxConcurrency:   1,
				VerificationMode: "none",
				AcceptanceMode:   "auto",
				PlanReviewMode:   planReviewMode,
				Roles: d1bRolesInput{
					Worker: []d1bRoleCandidateInput{{AgentID: "worker-a"}},
				},
			},
			Timezone: "UTC",
		})
		res, err := callView(t, reg, gatewayplugin.ViewCallRequest{
			Instance: "inst-r7-add",
			View:     IterationsViewID,
			Method:   "ui.create.start",
			Params:   payload,
			Context:  d1bHumanCtx("tok-r7-add"),
		})
		if err != nil {
			t.Fatalf("start checklist: %v", err)
		}
		iterID := res.(map[string]any)["iterationId"].(string)
		return a, reg, iterID
	}

	t.Run("checklist without manager adds manual tasks with deps and auto-approves under first_review", func(t *testing.T) {
		a, reg, iterID := startChecklist(t, "first_review")
		addParams, _ := json.Marshal(map[string]any{
			"iterationId": iterID,
			"text":        "Follow-up task [after: T1]\nT9: Explicit task [after: T2]",
		})
		raw, err := callView(t, reg, gatewayplugin.ViewCallRequest{
			Instance: "inst-r7-add",
			View:     IterationsViewID,
			Method:   "ui.iteration.tasks.add",
			Params:   addParams,
			Context:  d1bHumanCtx(""),
		})
		if err != nil {
			t.Fatalf("ui.iteration.tasks.add failed: %v", err)
		}
		out := raw.(map[string]any)
		if out["addedCount"] != 2 {
			t.Fatalf("expected addedCount=2, got %#v", out)
		}
		if out["requiresHuman"] != false {
			t.Fatalf("expected requiresHuman=false under first_review after initial approval, got %#v", out)
		}

		st, _ := a.Store()
		tasks, err := st.ListTasks(ctx, iterID)
		if err != nil {
			t.Fatalf("ListTasks: %v", err)
		}
		if len(tasks) != 3 {
			t.Fatalf("expected 3 tasks total, got %d", len(tasks))
		}
		for _, tk := range tasks {
			if tk.Source != domain.SourceManual {
				t.Fatalf("task %s expected source=manual, got %s", tk.ID, tk.Source)
			}
		}
		edges, err := st.ListEdges(ctx, iterID)
		if err != nil {
			t.Fatalf("ListEdges: %v", err)
		}
		if len(edges) != 2 {
			t.Fatalf("expected 2 edges, got %+v", edges)
		}
	})

	t.Run("every_change plan review holds added tasks for human approval", func(t *testing.T) {
		a, reg, iterID := startChecklist(t, "every_change")
		addParams, _ := json.Marshal(map[string]any{
			"iterationId": iterID,
			"text":        "Extra gated task",
		})
		raw, err := callView(t, reg, gatewayplugin.ViewCallRequest{
			Instance: "inst-r7-add",
			View:     IterationsViewID,
			Method:   "ui.iteration.tasks.add",
			Params:   addParams,
			Context:  d1bHumanCtx(""),
		})
		if err != nil {
			t.Fatalf("ui.iteration.tasks.add failed: %v", err)
		}
		out := raw.(map[string]any)
		if out["requiresHuman"] != true {
			t.Fatalf("expected requiresHuman=true under every_change, got %#v", out)
		}
		st, _ := a.Store()
		verNo := out["planVersionNo"].(int)
		ver, err := st.GetPlanVersion(ctx, iterID, verNo)
		if err != nil {
			t.Fatalf("GetPlanVersion: %v", err)
		}
		if ver.Status != store.PlanVersionPendingApproval {
			t.Fatalf("expected pending_approval, got %s", ver.Status)
		}
	})

	t.Run("rejects duplicate ID, missing dependency, and terminated iteration", func(t *testing.T) {
		a, reg, iterID := startChecklist(t, "first_review")

		dupParams, _ := json.Marshal(map[string]any{"iterationId": iterID, "text": "T1: Duplicate"})
		if _, err := callView(t, reg, gatewayplugin.ViewCallRequest{
			Instance: "inst-r7-add", View: IterationsViewID, Method: "ui.iteration.tasks.add",
			Params: dupParams, Context: d1bHumanCtx(""),
		}); err == nil {
			t.Fatalf("expected duplicate task ID to be rejected")
		}

		badDep, _ := json.Marshal(map[string]any{"iterationId": iterID, "text": "Task [after: T999]"})
		if _, err := callView(t, reg, gatewayplugin.ViewCallRequest{
			Instance: "inst-r7-add", View: IterationsViewID, Method: "ui.iteration.tasks.add",
			Params: badDep, Context: d1bHumanCtx(""),
		}); err == nil {
			t.Fatalf("expected missing dependency to be rejected")
		}

		st, _ := a.Store()
		it, err := st.GetIteration(ctx, iterID)
		if err != nil {
			t.Fatalf("GetIteration: %v", err)
		}
		if _, err := st.UpdateIterationStatus(ctx, iterID, it.Version, domain.IterationTerminated, "r7:term", "human:test"); err != nil {
			t.Fatalf("terminate iteration: %v", err)
		}
		okParams, _ := json.Marshal(map[string]any{"iterationId": iterID, "text": "New task"})
		if _, err := callView(t, reg, gatewayplugin.ViewCallRequest{
			Instance: "inst-r7-add", View: IterationsViewID, Method: "ui.iteration.tasks.add",
			Params: okParams, Context: d1bHumanCtx(""),
		}); err == nil {
			t.Fatalf("expected adding tasks to terminated iteration to be rejected")
		}
	})
}

func addTasks(t *testing.T, reg *Registry, iterID, text string) map[string]any {
	t.Helper()
	params, _ := json.Marshal(map[string]any{"iterationId": iterID, "text": text})
	raw, err := callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst", View: IterationsViewID, Method: "ui.iteration.tasks.add", Params: params, Context: d1bHumanCtx(""),
	})
	if err != nil {
		t.Fatalf("add tasks: %v", err)
	}
	return raw.(map[string]any)
}

// finishedIteration is one whose only task was accepted and that is done, with a setting for what comes after.
func finishedIteration(t *testing.T, a *App, id, afterStop string) *store.Store {
	t.Helper()
	ctx := context.Background()
	st, err := a.Store()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateIteration(ctx, domain.Iteration{ID: id, Title: id, Status: domain.IterationRunning, VerificationMode: domain.VerifyNone, MaxConcurrency: 1}, "ev-"+id, "human"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.CreateTask(ctx, domain.Task{IterationID: id, ID: "T1", Title: "one", Kind: domain.TaskKindComplete, Source: domain.SourceManual, Status: domain.TaskAccepted}, "ev-"+id+"-T1", "human"); err != nil {
		t.Fatal(err)
	}
	pr, err := a.planReviewManager()
	if err != nil {
		t.Fatal(err)
	}
	v, err := pr.ProposeVersion(ctx, planreview.ProposeInput{IterationID: id, CreatedBy: "human", EventID: "plan-" + id})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pr.ApproveVersion(ctx, planreview.DecideInput{IterationID: id, VersionNo: v.Version.VersionNo, ExpectedFingerprint: v.Version.PlanFingerprint, HumanActor: "human:me", EventID: "yes-" + id}); err != nil {
		t.Fatal(err)
	}
	prof, err := a.RunProfileManager()
	if err != nil {
		t.Fatal(err)
	}
	p := runprofile.DefaultProfile(id)
	p.Stop.OnNewTaskAfterStop = runprofile.NewTaskAfterStopPolicy(afterStop)
	if _, err := prof.SetProfile(ctx, p); err != nil {
		t.Fatal(err)
	}
	if _, err := prof.Evaluate(ctx, id, "test"); err != nil {
		t.Fatal(err)
	}
	if it, _ := st.GetIteration(ctx, id); it.Status != domain.IterationCompleted {
		t.Fatalf("%s should be done, is %s", id, it.Status)
	}
	return st
}

// What the person adds after the end is done, whatever "new work after it stopped" says.
func TestWhatThePersonAddsAfterTheEndIsDone(t *testing.T) {
	ctx := context.Background()
	for _, setting := range []string{"reject", "queue_pending", "reopen"} {
		t.Run(setting, func(t *testing.T) {
			a, reg := newTestViewApp(t)
			st := finishedIteration(t, a, "it", setting)
			out := addTasks(t, reg, "it", "T2: later\nT3: after that [after: T2]")
			if out["iterationStatus"] != domain.IterationRunning || out["requiresHuman"] != false || out["needsReauth"] != false {
				t.Fatalf("want it running again, got %v", out)
			}
			pr, _ := a.planReviewManager()
			if ok, why, err := pr.CanDispatchTask(ctx, "it", "T2"); !ok || err != nil {
				t.Fatalf("T2 cannot begin: %s, %v", why, err)
			}
			if tk, _ := st.GetTask(ctx, "it", "T2"); tk.Status != domain.TaskQueued {
				t.Fatalf("T2 is %s", tk.Status)
			}
		})
	}
}

// Without an authorization nothing would begin: that is what the person is told, not that all is well.
func TestAddingWithoutAuthorizationSaysSo(t *testing.T) {
	a, reg := newTestViewApp(t)
	finishedIteration(t, a, "it", "reject")
	a.setService(c3cScopeGetterKey, c3cScopeGrantGetter(func(context.Context, gatewayplugin.GetScopeGrantParams) (gatewayplugin.GetScopeGrantResult, error) {
		return gatewayplugin.GetScopeGrantResult{Grant: gatewayplugin.ScopeGrant{RevokedAt: 1}}, nil
	}))
	if out := addTasks(t, reg, "it", "T2: later"); out["needsReauth"] != true {
		t.Fatalf("want it said that a new authorization is needed, got %v", out)
	}
}

// What others bring after the end goes by the setting: refused, done at once, or held in the inbox for a yes or a no.
func TestWhatOthersBringAfterTheEndGoesByTheSetting(t *testing.T) {
	ctx := context.Background()
	bring := func(t *testing.T, a *App, title string) error {
		mgr, err := a.CollabManager()
		if err != nil {
			t.Fatal(err)
		}
		st, _ := a.Store()
		if _, err := st.UpsertCollabGrant(ctx, store.CollabGrant{IterationID: "it", CallerPluginID: "other", Level: "assist", UpdatedBy: "human"}, 0, "ev-grant-"+title); err != nil {
			t.Fatal(err)
		}
		_, err = mgr.AddTask(ctx, "other", collab.AddTaskInput{IterationID: "it", ID: "T2", Title: title})
		return err
	}
	inbox := func(t *testing.T, reg *Registry) []store.PendingDecisionRow {
		raw, err := callView(t, reg, gatewayplugin.ViewCallRequest{Instance: "inst", View: IterationsViewID, Method: "ui.decisions.list", Params: json.RawMessage(`{}`), Context: d1bHumanCtx("")})
		if err != nil {
			t.Fatal(err)
		}
		return raw.(map[string]any)["items"].([]store.PendingDecisionRow)
	}
	status := func(st *store.Store) (domain.IterationStatus, domain.TaskStatus) {
		it, _ := st.GetIteration(ctx, "it")
		tk, _ := st.GetTask(ctx, "it", "T2")
		return it.Status, tk.Status
	}

	t.Run("reject", func(t *testing.T) {
		a, _ := newTestViewApp(t)
		st := finishedIteration(t, a, "it", "reject")
		if err := bring(t, a, "x"); err == nil {
			t.Fatal("want it refused")
		}
		if it, tk := status(st); it != domain.IterationCompleted || tk != "" {
			t.Fatalf("%s, %s", it, tk)
		}
	})
	t.Run("reopen", func(t *testing.T) {
		a, _ := newTestViewApp(t)
		st := finishedIteration(t, a, "it", "reopen")
		if err := bring(t, a, "x"); err != nil {
			t.Fatal(err)
		}
		if it, tk := status(st); it != domain.IterationRunning || tk != domain.TaskQueued {
			t.Fatalf("%s, %s", it, tk)
		}
	})
	for decision, want := range map[string]struct {
		it   domain.IterationStatus
		task domain.TaskStatus
	}{"accepted": {domain.IterationRunning, domain.TaskQueued}, "dismissed": {domain.IterationCompleted, domain.TaskCancelled}} {
		t.Run("queue_pending, "+decision, func(t *testing.T) {
			a, reg := newTestViewApp(t)
			st := finishedIteration(t, a, "it", "queue_pending")
			if err := bring(t, a, "x"); err != nil {
				t.Fatal(err)
			}
			if it, tk := status(st); it != domain.IterationCompleted || tk != domain.TaskPendingApproval {
				t.Fatalf("held: %s, %s", it, tk)
			}
			items := inbox(t, reg)
			if len(items) != 1 || items[0].TaskID != "T2" || !items[0].CanInline {
				t.Fatalf("want it in the inbox with an answer to give, got %+v", items)
			}
			params, _ := json.Marshal(map[string]any{"iterationId": "it", "taskId": "T2", "decision": decision})
			if _, err := callView(t, reg, gatewayplugin.ViewCallRequest{Instance: "inst", View: IterationsViewID, Method: "ui.decisions.task.decide", Params: params, Context: d1bHumanCtx("")}); err != nil {
				t.Fatal(err)
			}
			if it, tk := status(st); it != want.it || tk != want.task {
				t.Fatalf("%s: %s, %s", decision, it, tk)
			}
			if left := inbox(t, reg); len(left) != 0 {
				t.Fatalf("still in the inbox: %+v", left)
			}
		})
	}
	// The person's own addition has the iteration run again, and does not let in what is held.
	t.Run("held while the person adds", func(t *testing.T) {
		a, reg := newTestViewApp(t)
		st := finishedIteration(t, a, "it", "queue_pending")
		if err := bring(t, a, "x"); err != nil {
			t.Fatal(err)
		}
		addTasks(t, reg, "it", "T3: mine")
		pr, _ := a.planReviewManager()
		held, _, _ := pr.CanDispatchTask(ctx, "it", "T2")
		mine, _, _ := pr.CanDispatchTask(ctx, "it", "T3")
		if it, tk := status(st); it != domain.IterationRunning || tk != domain.TaskPendingApproval || held || !mine {
			t.Fatalf("%s, held %s (may begin: %v), mine may begin: %v", it, tk, held, mine)
		}
	})
}

// A task that comes in the moment the iteration is found to be done is not left in a finished one.
func TestATaskThatComesAtTheEndKeepsItGoing(t *testing.T) {
	ctx := context.Background()
	a, _ := newTestViewApp(t)
	st := finishedIteration(t, a, "it", "reopen")
	it, err := st.ReopenCompletedIteration(ctx, "it", "human", "test")
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.CreateTask(ctx, domain.Task{IterationID: "it", ID: "T2", Title: "two", Kind: domain.TaskKindComplete, Source: domain.SourceExternal, Status: domain.TaskQueued}, "ev-T2", "other"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.SaveCompletionSummaryAndComplete(ctx, store.CompletionSummaryRecord{IterationID: "it", StopReason: "queue_drained", PlanFingerprint: it.PlanFingerprint}, "plugin:iteration"); !errors.Is(err, domain.ErrVersionConflict) {
		t.Fatalf("want it refused, got %v", err)
	}
}
