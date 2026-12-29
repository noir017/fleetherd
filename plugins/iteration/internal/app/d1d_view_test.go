package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/dag"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planreview"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func d1dHumanCtx(op string) gatewayplugin.ViewContext {
	return gatewayplugin.ViewContext{
		Operator: op,
		Actor:    "operator",
		PluginID: "iteration",
		View:     IterationsViewID,
	}
}

func TestD1dViewDAGGetAndBlockingChains(t *testing.T) {
	a, reg := newTestViewApp(t)
	ctx := context.Background()
	st, err := a.Store()
	if err != nil {
		t.Fatalf("Store: %v", err)
	}

	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID:             "iter-dag",
		Title:          "DAG Iteration",
		Direction:      "Verify graph and blocking chains",
		Status:         domain.IterationRunning,
		MaxConcurrency: 2,
	}, "ev-dag-1", "human:owner"); err != nil {
		t.Fatalf("CreateIteration: %v", err)
	}

	tasks := []domain.Task{
		{IterationID: "iter-dag", ID: "T1", Title: "Setup DB", Source: domain.SourceManual, Status: domain.TaskFailed, Priority: 10},
		{IterationID: "iter-dag", ID: "T2", Title: "Build API", Source: domain.SourceManual, Status: domain.TaskQueued, Priority: 8},
		{IterationID: "iter-dag", ID: "T3", Title: "Build UI", Source: domain.SourceManual, Status: domain.TaskQueued, Priority: 6},
		{IterationID: "iter-dag", ID: "T4", Title: "Write Docs", Source: domain.SourceManual, Status: domain.TaskAccepted, Priority: 5},
	}
	for i, tk := range tasks {
		if _, _, err := st.CreateTask(ctx, tk, fmt.Sprintf("ev-t-%d", i), "human:owner"); err != nil {
			t.Fatalf("CreateTask %s: %v", tk.ID, err)
		}
	}
	if _, err := dag.ApplyUpdate(ctx, st, "iter-dag", dag.GraphUpdate{
		Add: []dag.EdgeInput{
			{TaskID: "T2", DependsOnTaskID: "T1"},
			{TaskID: "T3", DependsOnTaskID: "T2"},
			{TaskID: "T3", DependsOnTaskID: "T4"},
		},
	}, "ev-edges-1", "human:owner"); err != nil {
		t.Fatalf("ApplyUpdate: %v", err)
	}

	res, err := callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-1",
		View:     IterationsViewID,
		Method:   "ui.iteration.dag.get",
		Params:   json.RawMessage(`{"iterationId":"iter-dag"}`),
		Context:  d1dHumanCtx("alice"),
	})
	if err != nil {
		t.Fatalf("ui.iteration.dag.get: %v", err)
	}

	got := res.(uiDAGResponse)
	if got.Summary.TotalTasks != 4 || got.Summary.TotalEdges != 3 || got.Summary.LayerCount != 3 {
		t.Fatalf("unexpected summary: %+v", got.Summary)
	}
	if got.Summary.RecommendListMode {
		t.Fatalf("small graph should not recommend list mode")
	}

	byID := make(map[string]uiDAGNode, len(got.Nodes))
	for _, n := range got.Nodes {
		byID[n.ID] = n
	}
	if byID["T1"].Layer != 0 || byID["T2"].Layer != 1 || byID["T3"].Layer != 2 {
		t.Fatalf("unexpected layers: T1=%d T2=%d T3=%d", byID["T1"].Layer, byID["T2"].Layer, byID["T3"].Layer)
	}
	if byID["T1"].TransitiveDownstream != 2 {
		t.Fatalf("T1 transitiveDownstream = %d, want 2", byID["T1"].TransitiveDownstream)
	}
	if len(byID["T3"].BlockingChains) != 1 || len(byID["T3"].BlockingChains[0]) != 3 {
		t.Fatalf("expected blocking chain T1->T2->T3, got %+v", byID["T3"].BlockingChains)
	}
	chain := byID["T3"].BlockingChains[0]
	if chain[0].ID != "T1" || chain[0].Title != "Setup DB" || chain[1].ID != "T2" || chain[2].ID != "T3" {
		t.Fatalf("unexpected blocking chain contents: %+v", chain)
	}
}

func TestD1dViewDAGUpdateAndCycleRejection(t *testing.T) {
	a, reg := newTestViewApp(t)
	ctx := context.Background()
	st, err := a.Store()
	if err != nil {
		t.Fatalf("Store: %v", err)
	}
	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID:        "iter-cyc",
		Title:     "Cycle Check",
		Direction: "Test add/remove/cycle",
		Status:    domain.IterationRunning,
	}, "ev-c-0", "human:owner"); err != nil {
		t.Fatalf("CreateIteration: %v", err)
	}
	for _, tk := range []domain.Task{
		{IterationID: "iter-cyc", ID: "A", Title: "Alpha", Source: domain.SourceManual, Status: domain.TaskQueued},
		{IterationID: "iter-cyc", ID: "B", Title: "Beta", Source: domain.SourceManual, Status: domain.TaskQueued},
		{IterationID: "iter-cyc", ID: "C", Title: "Gamma", Source: domain.SourceManual, Status: domain.TaskQueued},
	} {
		if _, _, err := st.CreateTask(ctx, tk, "ev-ct-"+tk.ID, "human:owner"); err != nil {
			t.Fatalf("CreateTask: %v", err)
		}
	}

	// Add valid chain A -> B -> C
	res, err := callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-1",
		View:     IterationsViewID,
		Method:   "ui.iteration.dag.update",
		Params:   json.RawMessage(`{"iterationId":"iter-cyc","add":[{"taskId":"B","dependsOnTaskId":"A"},{"taskId":"C","dependsOnTaskId":"B"}]}`),
		Context:  d1dHumanCtx("alice"),
	})
	if err != nil {
		t.Fatalf("valid add edges failed: %v", err)
	}
	if got := res.(uiDAGResponse); len(got.Edges) != 2 {
		t.Fatalf("expected 2 edges, got %d", len(got.Edges))
	}

	// Reject cycle C -> A (i.e. A depends on C) and report exact cycle nodes
	_, err = callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-1",
		View:     IterationsViewID,
		Method:   "ui.iteration.dag.update",
		Params:   json.RawMessage(`{"iterationId":"iter-cyc","add":[{"taskId":"A","dependsOnTaskId":"C"}]}`),
		Context:  d1dHumanCtx("alice"),
	})
	var rpcErr *gatewayplugin.RPCError
	if !errors.As(err, &rpcErr) || rpcErr.Code != gatewayplugin.ErrCodeInvalidParams {
		t.Fatalf("expected invalid params for cycle, got %v", err)
	}
	var errData struct {
		Code  string         `json:"code"`
		Cycle []uiDAGTaskRef `json:"cycle"`
	}
	if err := json.Unmarshal(rpcErr.Data, &errData); err != nil {
		t.Fatalf("unmarshal cycle data: %v", err)
	}
	if errData.Code != "dag_cycle" || len(errData.Cycle) < 3 {
		t.Fatalf("expected dag_cycle with >=3 nodes, got %+v", errData)
	}

	// Stored edges remain intact after cycle rejection
	storedEdges, err := st.ListEdges(ctx, "iter-cyc")
	if err != nil || len(storedEdges) != 2 {
		t.Fatalf("stored edges should stay 2 after cycle rejection, got %d (err=%v)", len(storedEdges), err)
	}

	// Remove edge B -> C
	res, err = callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-1",
		View:     IterationsViewID,
		Method:   "ui.iteration.dag.update",
		Params:   json.RawMessage(`{"iterationId":"iter-cyc","remove":[{"taskId":"C","dependsOnTaskId":"B"}]}`),
		Context:  d1dHumanCtx("alice"),
	})
	if err != nil {
		t.Fatalf("remove edge failed: %v", err)
	}
	if got := res.(uiDAGResponse); len(got.Edges) != 1 {
		t.Fatalf("expected 1 edge after remove, got %d", len(got.Edges))
	}

	// Non-human actor rejected
	_, err = callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-1",
		View:     IterationsViewID,
		Method:   "ui.iteration.dag.update",
		Params:   json.RawMessage(`{"iterationId":"iter-cyc","add":[{"taskId":"C","dependsOnTaskId":"A"}]}`),
		Context:  gatewayplugin.ViewContext{Operator: "bot", Actor: "agent", View: IterationsViewID},
	})
	if !errors.As(err, &rpcErr) || rpcErr.Code != gatewayplugin.ErrCodePermissionDenied {
		t.Fatalf("expected permission denied for non-human actor, got %v", err)
	}
}

func TestD1dViewDAGDenseGraphRecommendsListMode(t *testing.T) {
	a, reg := newTestViewApp(t)
	ctx := context.Background()
	st, err := a.Store()
	if err != nil {
		t.Fatalf("Store: %v", err)
	}
	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID:        "iter-dense",
		Title:     "Dense 105 Tasks",
		Direction: "Scale test",
		Status:    domain.IterationRunning,
	}, "ev-d-0", "human:owner"); err != nil {
		t.Fatalf("CreateIteration: %v", err)
	}
	for i := 1; i <= 105; i++ {
		if _, _, err := st.CreateTask(ctx, domain.Task{
			IterationID: "iter-dense",
			ID:          fmt.Sprintf("T%03d", i),
			Title:       fmt.Sprintf("Task %d", i),
			Source:      domain.SourceGoal,
			Status:      domain.TaskQueued,
		}, fmt.Sprintf("ev-d-%d", i), "human:owner"); err != nil {
			t.Fatalf("CreateTask %d: %v", i, err)
		}
	}
	res, err := callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-1",
		View:     IterationsViewID,
		Method:   "ui.iteration.dag.get",
		Params:   json.RawMessage(`{"iterationId":"iter-dense"}`),
		Context:  d1dHumanCtx("alice"),
	})
	if err != nil {
		t.Fatalf("ui.iteration.dag.get(dense): %v", err)
	}
	got := res.(uiDAGResponse)
	if !got.Summary.RecommendListMode || got.Summary.TotalTasks != 105 || got.Summary.DenseReason != "many_tasks" {
		t.Fatalf("expected recommendListMode for 105 tasks, got %+v", got.Summary)
	}
}

func TestD1dViewPlanDiffApproveRejectAndEditApprove(t *testing.T) {
	a, reg := newTestViewApp(t)
	ctx := context.Background()
	st, err := a.Store()
	if err != nil {
		t.Fatalf("Store: %v", err)
	}
	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID:        "iter-plan",
		Title:     "Plan Review Flow",
		Direction: "Ship v1 API",
		Status:    domain.IterationRunning,
	}, "ev-p-0", "human:owner"); err != nil {
		t.Fatalf("CreateIteration: %v", err)
	}

	mgr := planreview.NewManager(st)
	// v1 pending first_review
	p1, err := mgr.ProposeVersion(ctx, planreview.ProposeInput{
		IterationID: "iter-plan",
		CreatedBy:   "agent:manager",
		Snapshot: &planreview.PlanSnapshot{
			Direction: "Ship v1 API",
			Tasks: []planreview.TaskSnapshot{
				{ID: "T1", Title: "Design schema", AcceptanceCriteria: "Schema passes review", Source: domain.SourceManual, Priority: 10},
				{ID: "T2", Title: "Build endpoint", AcceptanceCriteria: "Unit tests green", Source: domain.SourceGoal, Priority: 5},
			},
			Edges: []planreview.EdgeSnapshot{
				{TaskID: "T2", DependsOnTaskID: "T1"},
			},
		},
	})
	if err != nil || !p1.RequiresHuman {
		t.Fatalf("ProposeVersion v1: err=%v requiresHuman=%v", err, p1.RequiresHuman)
	}

	// Read plan view: firstReviewPromise=true, oldPlanRunning=false
	res, err := callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-1",
		View:     IterationsViewID,
		Method:   "ui.iteration.plan.get",
		Params:   json.RawMessage(`{"iterationId":"iter-plan"}`),
		Context:  d1dHumanCtx("owner"),
	})
	if err != nil {
		t.Fatalf("ui.iteration.plan.get v1: %v", err)
	}
	v1View := res.(uiPlanResponse)
	if !v1View.FirstReviewPromise || v1View.OldPlanRunning || v1View.PendingVersionNo != 1 {
		t.Fatalf("unexpected v1 plan view flags: %+v", v1View)
	}

	// Reject stale fingerprint on approve
	_, err = callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-1",
		View:     IterationsViewID,
		Method:   "ui.iteration.plan.approve",
		Params:   json.RawMessage(`{"iterationId":"iter-plan","versionNo":1,"expectedFingerprint":"stale-fp"}`),
		Context:  d1dHumanCtx("owner"),
	})
	var rpcErr *gatewayplugin.RPCError
	if !errors.As(err, &rpcErr) || rpcErr.Code != gatewayplugin.ErrCodeInvalidParams {
		t.Fatalf("expected version conflict on stale fp, got %v", err)
	}

	// Approve v1 with valid fingerprint
	approveParams, _ := json.Marshal(map[string]any{
		"iterationId":         "iter-plan",
		"versionNo":           1,
		"expectedFingerprint": p1.Version.PlanFingerprint,
		"note":                "Looks good",
	})
	res, err = callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-1",
		View:     IterationsViewID,
		Method:   "ui.iteration.plan.approve",
		Params:   approveParams,
		Context:  d1dHumanCtx("owner"),
	})
	if err != nil {
		t.Fatalf("approve v1 failed: %v", err)
	}
	afterApprove := res.(uiPlanResponse)
	if afterApprove.ActiveVersionNo != 1 || afterApprove.FirstReviewPromise {
		t.Fatalf("after v1 approve expected active=1 and firstReviewPromise=false, got %+v", afterApprove)
	}

	// Propose v2 with direction change + criteria change + added task + edge change -> requires human while v1 keeps running
	p2, err := mgr.ProposeVersion(ctx, planreview.ProposeInput{
		IterationID: "iter-plan",
		CreatedBy:   "agent:manager",
		Snapshot: &planreview.PlanSnapshot{
			Direction: "Ship v1 API and CLI",
			Tasks: []planreview.TaskSnapshot{
				{ID: "T1", Title: "Design schema", AcceptanceCriteria: "Schema passes review and migration test", Source: domain.SourceManual, Priority: 10},
				{ID: "T2", Title: "Build endpoint", AcceptanceCriteria: "Unit tests green", Source: domain.SourceGoal, Priority: 5},
				{ID: "T3", Title: "Add CLI wrapper", AcceptanceCriteria: "CLI smoke passes", Source: domain.SourceGoal, Priority: 3},
			},
			Edges: []planreview.EdgeSnapshot{
				{TaskID: "T2", DependsOnTaskID: "T1"},
				{TaskID: "T3", DependsOnTaskID: "T2"},
			},
		},
	})
	if err != nil || !p2.RequiresHuman {
		t.Fatalf("ProposeVersion v2: err=%v requiresHuman=%v", err, p2.RequiresHuman)
	}

	res, err = callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-1",
		View:     IterationsViewID,
		Method:   "ui.iteration.plan.get",
		Params:   json.RawMessage(`{"iterationId":"iter-plan"}`),
		Context:  d1dHumanCtx("owner"),
	})
	if err != nil {
		t.Fatalf("plan.get v2: %v", err)
	}
	v2View := res.(uiPlanResponse)
	if !v2View.OldPlanRunning || v2View.ActiveVersionNo != 1 || v2View.PendingVersionNo != 2 {
		t.Fatalf("expected old plan v1 running while v2 pending, got active=%d pending=%d oldRunning=%v",
			v2View.ActiveVersionNo, v2View.PendingVersionNo, v2View.OldPlanRunning)
	}
	if v2View.Selected == nil || !v2View.Selected.Diff.DirectionChanged || v2View.Selected.Diff.CriteriaChangedCnt != 1 || len(v2View.Selected.Diff.AddedTasks) != 1 || len(v2View.Selected.Diff.AddedEdges) != 1 {
		t.Fatalf("unexpected v2 diff detail: %+v", v2View.Selected)
	}

	// Reject v2 without note -> rejected
	rejectNoNote, _ := json.Marshal(map[string]any{
		"iterationId":         "iter-plan",
		"versionNo":           2,
		"expectedFingerprint": p2.Version.PlanFingerprint,
		"note":                "",
	})
	if _, err := callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-1",
		View:     IterationsViewID,
		Method:   "ui.iteration.plan.reject",
		Params:   rejectNoNote,
		Context:  d1dHumanCtx("owner"),
	}); err == nil {
		t.Fatalf("expected reject without note to fail")
	}

	// Reject v2 with note -> v1 still active
	rejectParams, _ := json.Marshal(map[string]any{
		"iterationId":         "iter-plan",
		"versionNo":           2,
		"expectedFingerprint": p2.Version.PlanFingerprint,
		"note":                "CLI scope too large for now",
	})
	res, err = callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-1",
		View:     IterationsViewID,
		Method:   "ui.iteration.plan.reject",
		Params:   rejectParams,
		Context:  d1dHumanCtx("owner"),
	})
	if err != nil {
		t.Fatalf("reject v2 failed: %v", err)
	}
	afterReject := res.(uiPlanResponse)
	if afterReject.ActiveVersionNo != 1 || afterReject.PendingVersionNo != 0 {
		t.Fatalf("after reject expected active=1 pending=0, got %+v", afterReject)
	}

	// Propose v3, then edit & approve into v4
	p3, err := mgr.ProposeVersion(ctx, planreview.ProposeInput{
		IterationID: "iter-plan",
		CreatedBy:   "agent:manager",
		Snapshot: &planreview.PlanSnapshot{
			Direction: "Ship v1 API with metrics",
			Tasks: []planreview.TaskSnapshot{
				{ID: "T1", Title: "Design schema", AcceptanceCriteria: "Schema passes review", Source: domain.SourceManual, Priority: 10},
				{ID: "T2", Title: "Build endpoint", AcceptanceCriteria: "Unit tests green", Source: domain.SourceGoal, Priority: 5},
			},
			Edges: []planreview.EdgeSnapshot{
				{TaskID: "T2", DependsOnTaskID: "T1"},
			},
		},
	})
	if err != nil || !p3.RequiresHuman {
		t.Fatalf("ProposeVersion v3: err=%v requiresHuman=%v", err, p3.RequiresHuman)
	}

	editParams, _ := json.Marshal(map[string]any{
		"iterationId":         "iter-plan",
		"versionNo":           3,
		"expectedFingerprint": p3.Version.PlanFingerprint,
		"note":                "Tightened acceptance criteria",
		"snapshot": planreview.PlanSnapshot{
			Direction: "Ship v1 API with basic metrics",
			Tasks: []planreview.TaskSnapshot{
				{ID: "T1", Title: "Design schema", AcceptanceCriteria: "Schema passes review + lint", Source: domain.SourceManual, Priority: 10},
				{ID: "T2", Title: "Build endpoint", AcceptanceCriteria: "Unit + integration tests green", Source: domain.SourceGoal, Priority: 5},
			},
			Edges: []planreview.EdgeSnapshot{
				{TaskID: "T2", DependsOnTaskID: "T1"},
			},
		},
	})
	res, err = callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-1",
		View:     IterationsViewID,
		Method:   "ui.iteration.plan.edit_approve",
		Params:   editParams,
		Context:  d1dHumanCtx("owner"),
	})
	if err != nil {
		t.Fatalf("edit_approve v3 failed: %v", err)
	}
	afterEdit := res.(uiPlanResponse)
	if afterEdit.ActiveVersionNo != 4 || afterEdit.PendingVersionNo != 0 {
		t.Fatalf("after edit_approve expected active=4 pending=0, got active=%d pending=%d", afterEdit.ActiveVersionNo, afterEdit.PendingVersionNo)
	}
	if afterEdit.Selected == nil || afterEdit.Selected.Summary.DecidedBy != "human:owner" {
		t.Fatalf("expected decidedBy=human:owner, got %+v", afterEdit.Selected)
	}
	// Verify v3 was marked superseded
	v3Rec, err := st.GetPlanVersion(ctx, "iter-plan", 3)
	if err != nil || v3Rec.Status != store.PlanVersionSuperseded {
		t.Fatalf("expected v3 superseded, got %+v (err=%v)", v3Rec, err)
	}
}
