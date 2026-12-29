package app

import (
	"context"
	"database/sql"
	"fmt"
	"testing"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// TestR4PendingDecisionsExhaustiveHumanBlockingStates enforces that EVERY status
// that cannot advance without a human (tasks, pending plans, permission waits,
// landing fallback holds, and missing/revoked grants) appears in "waiting for me".
// If a future change adds a new human-blocking TaskStatus without wiring it into
// ListPendingDecisions, this test fails.
func TestR4PendingDecisionsExhaustiveHumanBlockingStates(t *testing.T) {
	ctx := context.Background()
	a, st := newD2cTestApp(t)
	now := time.Unix(1735500000, 0).UnixMilli()

	// 1. Exhaustively check every TaskStatus in domain.AllTaskStatuses().
	allStatuses := domain.AllTaskStatuses()
	if len(allStatuses) == 0 {
		t.Fatal("AllTaskStatuses() must not be empty")
	}
	seenStatus := make(map[domain.TaskStatus]bool, len(allStatuses))
	for i, status := range allStatuses {
		if !status.Valid() {
			t.Fatalf("AllTaskStatuses() contains invalid status %q", status)
		}
		if seenStatus[status] {
			t.Fatalf("AllTaskStatuses() contains duplicate status %q", status)
		}
		seenStatus[status] = true

		iterID := fmt.Sprintf("iter-st-%d", i)
		seedD2cIteration(t, st, iterID, "Status "+string(status))
		taskID := fmt.Sprintf("T-%d", i)
		waitReason := ""
		if status == domain.TaskFailed {
			waitReason = "start_failed: workspace root outside authorized roots"
		} else if domain.TaskStatusNeedsHuman(status) {
			waitReason = "needs human for " + string(status)
		}
		if _, _, err := st.CreateTask(ctx, domain.Task{
			IterationID: iterID,
			ID:          taskID,
			Title:       "Task " + string(status),
			Source:      domain.SourceManual,
			Status:      status,
			WaitReason:  waitReason,
			CreatedAt:   now + int64(i*1000),
			UpdatedAt:   now + int64(i*1000),
		}, "human:tester", fmt.Sprintf("ev-st-%d", i)); err != nil {
			t.Fatalf("CreateTask(%s): %v", status, err)
		}

		items, err := st.ListPendingDecisions(ctx, iterID)
		if err != nil {
			t.Fatalf("ListPendingDecisions(%s): %v", status, err)
		}
		found := false
		for _, it := range items {
			if it.TaskID == taskID {
				found = true
				break
			}
		}
		want := domain.TaskStatusNeedsHuman(status)
		if found != want {
			t.Fatalf("TaskStatus %q: needsHuman=%v, but foundInPendingDecisions=%v (items=%+v)", status, want, found, items)
		}
	}

	// 2. Plan version in PlanVersionPendingApproval MUST appear as plan_review.
	seedD2cIteration(t, st, "iter-plan", "Pending Plan")
	if err := st.WithTx(ctx, func(tx *sql.Tx) error {
		_, err := st.CreatePlanVersionTx(ctx, tx, store.PlanVersionRecord{
			IterationID:      "iter-plan",
			Status:           store.PlanVersionPendingApproval,
			ReviewPolicy:     store.PlanReviewEveryChange,
			PlanFingerprint:  "fp-pending-1",
			Direction:        "Expand scope to include auth",
			HumanReasonsJSON: `["every_change"]`,
			SnapshotJSON:     `{}`,
			CreatedBy:        "manager:boss",
		}, "ev-plan-pending", "plan.version_pending_approval", "manager:boss")
		return err
	}); err != nil {
		t.Fatalf("CreatePlanVersionTx: %v", err)
	}
	planItems, err := st.ListPendingDecisions(ctx, "iter-plan")
	if err != nil {
		t.Fatalf("ListPendingDecisions(iter-plan): %v", err)
	}
	if len(planItems) != 1 || planItems[0].Kind != "plan_review" || planItems[0].VersionNo != 1 {
		t.Fatalf("expected 1 plan_review item for PlanVersionPendingApproval, got %+v", planItems)
	}

	// 3. Active permission wait MUST appear as permission.
	seedD2cIteration(t, st, "iter-perm", "Waiting Permission")
	if _, _, err := st.CreateTask(ctx, domain.Task{
		IterationID: "iter-perm",
		ID:          "T-PERM",
		Title:       "Run migration",
		Source:      domain.SourceManual,
		Status:      domain.TaskBlocked,
		WaitReason:  "waiting_permission",
		CreatedAt:   now + 60000,
		UpdatedAt:   now + 60000,
	}, "human:tester", "ev-perm-task"); err != nil {
		t.Fatalf("CreateTask perm: %v", err)
	}
	if _, _, err := st.RecordPermissionWaiting(ctx, store.PermissionWait{
		RequestID:   "req-perm-1",
		IterationID: "iter-perm",
		TaskID:      "T-PERM",
		AttemptNo:   1,
		TopicID:     "web:main/perm1",
		AgentID:     "worker-a",
		Summary:     "Allow bash command",
		Status:      store.PermissionWaitWaiting,
		AskedAt:     now + 60000,
	}); err != nil {
		t.Fatalf("RecordPermissionWaiting: %v", err)
	}
	permItems, err := st.ListPendingDecisions(ctx, "iter-perm")
	if err != nil {
		t.Fatalf("ListPendingDecisions(iter-perm): %v", err)
	}
	if len(permItems) != 1 || permItems[0].Kind != "permission" || permItems[0].RequestID != "req-perm-1" {
		t.Fatalf("expected 1 permission item (deduped with blocked), got %+v", permItems)
	}

	// 4. Active landing fallback hold MUST appear as landing_hold.
	seedD2cIteration(t, st, "iter-hold", "Landing Hold")
	if _, err := st.UpsertLandingFallbackHold(ctx, store.LandingFallbackHold{
		IterationID:       "iter-hold",
		Host:              "local",
		RepoRoot:          "/repo",
		TargetRef:         "main",
		FallbackBranch:    "iteration/iter-hold",
		FallbackCommit:    "abc1234",
		BlockingDir:       "/repo",
		BlockingReason:    "target_branch_busy",
		BlockingFilesJSON: "[]",
		Detail:            "target branch kept moving",
		LastTaskID:        "T-1",
		Status:            store.FallbackHoldStatusActive,
		CreatedAt:         now + 70000,
		UpdatedAt:         now + 70000,
	}); err != nil {
		t.Fatalf("UpsertLandingFallbackHold: %v", err)
	}
	holdItems, err := st.ListPendingDecisions(ctx, "iter-hold")
	if err != nil {
		t.Fatalf("ListPendingDecisions(iter-hold): %v", err)
	}
	if len(holdItems) != 1 || holdItems[0].Kind != "landing_hold" || holdItems[0].BlockingReason != "target_branch_busy" {
		t.Fatalf("expected 1 landing_hold item, got %+v", holdItems)
	}

	// 5. Running iteration with revoked scope grant MUST appear as grant_required in UI decisions & badge.
	seedD2cIteration(t, st, "iter-revoked", "Revoked Grant")
	a.setService(d2cScopeListerKey, d2cScopeGrantsLister(func(_ context.Context, p gatewayplugin.ListScopeGrantsParams) (gatewayplugin.ListScopeGrantsResult, error) {
		if p.ScopeID == "iter-revoked" {
			return gatewayplugin.ListScopeGrantsResult{
				Grants: []gatewayplugin.ScopeGrant{
					{
						GrantID:   "grant-old",
						ScopeID:   "iter-revoked",
						RevokedAt: now + 80000,
					},
				},
			}, nil
		}
		return gatewayplugin.ListScopeGrantsResult{
			Grants: []gatewayplugin.ScopeGrant{
				{
					GrantID: "grant-ok-" + p.ScopeID,
					ScopeID: p.ScopeID,
				},
			},
		}, nil
	}))
	decRes, err := a.handleUIDecisionsList(ctx, humanViewReq("ui.decisions.list", map[string]any{
		"iterationId": "iter-revoked",
	}))
	if err != nil {
		t.Fatalf("handleUIDecisionsList(iter-revoked): %v", err)
	}
	decMap := decRes.(map[string]any)
	decItems := decMap["items"].([]store.PendingDecisionRow)
	if len(decItems) != 1 || decItems[0].Kind != "grant_required" || decItems[0].Summary != "scope_grant_revoked" {
		t.Fatalf("expected 1 grant_required item for revoked grant, got %+v", decItems)
	}
}
