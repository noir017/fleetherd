package app

import (
	"context"
	"encoding/json"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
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
