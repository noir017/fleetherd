package app

import (
	"context"
	"testing"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func TestF5BuildStartupGitGrant(t *testing.T) {
	wtSummary := d1bPreviewSummary{
		Title:         "Payments Refactor",
		WorkspaceMode: d1bWorkspaceWorktree,
		TargetBranch:  "main",
	}
	g := buildStartupGitGrant(wtSummary, "iter-1")
	if g == nil {
		t.Fatal("expected non-nil git grant")
	}
	if !g.AllowCheckoutFastForward {
		t.Fatal("expected AllowCheckoutFastForward=true for worktree mode")
	}
	if len(g.TargetBranches) != 2 || g.TargetBranches[0] != "main" || g.TargetBranches[1] != "iteration/payments-refactor" {
		t.Fatalf("unexpected target branches: %#v", g.TargetBranches)
	}
	if len(g.BranchPrefixes) != 1 || g.BranchPrefixes[0] != "iter/iter-1/" {
		t.Fatalf("unexpected branch prefixes: %#v", g.BranchPrefixes)
	}

	sharedSummary := d1bPreviewSummary{
		Title:         "Shared Mode",
		WorkspaceMode: "shared",
		TargetBranch:  "main",
	}
	gShared := buildStartupGitGrant(sharedSummary, "iter-2")
	if gShared == nil || gShared.AllowCheckoutFastForward {
		t.Fatalf("expected AllowCheckoutFastForward=false for shared mode, got %#v", gShared)
	}
}

func TestF5DecisionsListIncludesLandingHold(t *testing.T) {
	ctx := context.Background()
	a, st := newD2cTestApp(t)
	_, err := st.CreateIteration(ctx, domain.Iteration{
		ID:               "iter-hold-1",
		Title:            "Night Run",
		Status:           domain.IterationRunning,
		VerificationMode: domain.VerifyNone,
	}, "ev-create-hold", "human:tester")
	if err != nil {
		t.Fatalf("CreateIteration: %v", err)
	}
	_, err = st.UpsertLandingFallbackHold(ctx, store.LandingFallbackHold{
		IterationID:       "iter-hold-1",
		Host:              "local",
		RepoRoot:          "/repo/demo",
		TargetRef:         "main",
		FallbackBranch:    "iteration/night-run",
		FallbackCommit:    "abc1234",
		BlockingDir:       "/repo/demo",
		BlockingReason:    "overlap_files",
		BlockingFilesJSON: `["app.txt"]`,
		Detail:            "directory /repo/demo has uncommitted changes overlapping app.txt",
		Status:            store.FallbackHoldStatusActive,
		LastTaskID:        "T1",
		LastAttemptNo:     1,
	})
	if err != nil {
		t.Fatalf("UpsertLandingFallbackHold: %v", err)
	}

	resAny, err := a.handleUIDecisionsList(ctx, humanViewReq("ui.decisions.list", map[string]any{}))
	if err != nil {
		t.Fatalf("handleUIDecisionsList: %v", err)
	}
	res := resAny.(map[string]any)
	counts := res["countsByKind"].(map[string]int)
	if counts["landing_hold"] != 1 {
		t.Fatalf("expected landing_hold count=1, got %#v", counts)
	}
	items := res["items"].([]store.PendingDecisionRow)
	if len(items) != 1 {
		t.Fatalf("expected 1 pending decision, got %d", len(items))
	}
	it := items[0]
	if it.Kind != "landing_hold" || it.FallbackBranch != "iteration/night-run" || it.BlockingDir != "/repo/demo" {
		t.Fatalf("unexpected pending decision item: %+v", it)
	}
	if len(it.Reasons) != 1 || it.Reasons[0] != "app.txt" {
		t.Fatalf("expected blocking file app.txt in reasons, got %#v", it.Reasons)
	}
}

func TestF5PreviewPopulatesCheckoutUpdateDir(t *testing.T) {
	ctx := context.Background()
	a, _ := newD2cTestApp(t)
	resAny, err := a.handleViewCreatePreview(ctx, humanViewReq("ui.create.preview", map[string]any{
		"template":      "checklist",
		"title":         "Checkout Preview",
		"directory":     "/tmp/demo-repo",
		"workspaceMode": "worktree",
		"targetBranch":  "main",
		"checklistText": "T1: First task",
		"roles": map[string]any{
			"worker": []map[string]any{{"agentId": "claude"}},
		},
	}))
	if err != nil {
		t.Fatalf("handleViewCreatePreview: %v", err)
	}
	res := resAny.(d2aPreviewResult)
	if res.Summary.CheckoutUpdateDir != "/tmp/demo-repo" {
		t.Fatalf("expected CheckoutUpdateDir=/tmp/demo-repo, got %q", res.Summary.CheckoutUpdateDir)
	}
	if res.Summary.FallbackBranch != "iteration/checkout-preview" {
		t.Fatalf("expected FallbackBranch=iteration/checkout-preview, got %q", res.Summary.FallbackBranch)
	}
}
