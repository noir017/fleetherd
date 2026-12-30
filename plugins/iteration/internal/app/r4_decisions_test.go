package app

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/limits"
	"github.com/noir017/fleetherd/plugins/iteration/internal/recovery"
	"github.com/noir017/fleetherd/plugins/iteration/internal/rework"
	"github.com/noir017/fleetherd/plugins/iteration/internal/runprofile"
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

	// 5. Running iteration with revoked scope grant MUST appear as grant_reauth in UI decisions & badge.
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
	if len(decItems) != 1 || decItems[0].Kind != "grant_reauth" || decItems[0].Summary != "scope_grant_revoked" {
		t.Fatalf("expected 1 grant_reauth item for revoked grant, got %+v", decItems)
	}
}

func signalForFailureClass(class recovery.FailureClass) recovery.FailureSignal {
	switch class {
	case recovery.ClassTransient:
		return recovery.FailureSignal{ErrorMessage: "socket hang up"}
	case recovery.ClassAgentError:
		return recovery.FailureSignal{ErrorMessage: "Internal error"}
	case recovery.ClassSessionBroken:
		return recovery.FailureSignal{ErrorMessage: "prompt is too long"}
	case recovery.ClassNoResult:
		return recovery.FailureSignal{NoResult: true, ErrorMessage: "nothing handed in"}
	case recovery.ClassTaskFailed:
		return recovery.FailureSignal{ReportedByAgent: true, ErrorMessage: "agent reported impossible"}
	case recovery.ClassAgentQuota:
		return recovery.FailureSignal{ErrorMessage: "quota exceeded"}
	case recovery.ClassAgentUnavailable:
		return recovery.FailureSignal{ErrorMessage: "host offline"}
	case recovery.ClassAgentSignedOut:
		return recovery.FailureSignal{ErrorMessage: "not logged in"}
	case recovery.ClassNotAuthorized:
		return recovery.FailureSignal{NotAuthorized: true, ErrorMessage: "scope grant revoked"}
	case recovery.ClassEnvironment:
		return recovery.FailureSignal{ErrorMessage: "no space left on device"}
	case recovery.ClassPermission:
		return recovery.FailureSignal{TurnFailureReason: "permission_timeout", ErrorMessage: "permission denied"}
	case recovery.ClassCancelled:
		return recovery.FailureSignal{TurnFailureReason: "stopped", ErrorMessage: "stopped by user"}
	case recovery.ClassUnknownOutcome:
		return recovery.FailureSignal{
			TurnFailureReason:  "connection",
			ExternalEffectRisk: recovery.EffectExternalIrreversible,
			ActionKind:         "send_mail",
			ErrorMessage:       "disconnected after external send",
		}
	default:
		return recovery.FailureSignal{ErrorMessage: "unhandled class: " + string(class)}
	}
}

// TestR4RecoveryPlansTableWaitingHumanInDecisions reads recovery/next.go's plans table directly
// and verifies that EVERY (stage, FailureClass) whose plan ends up waiting on a human (or sets Tell)
// appears in "waiting for me", while auto-recovering waits do not.
func TestR4RecoveryPlansTableWaitingHumanInDecisions(t *testing.T) {
	ctx := context.Background()
	classes := recovery.AllFailureClasses()
	if len(classes) == 0 {
		t.Fatal("recovery.AllFailureClasses() must not be empty")
	}
	stages := []store.RecoveryStage{
		store.RecoveryStageWork,
		store.RecoveryStageReview,
		store.RecoveryStageLand,
	}

	for _, stage := range stages {
		for _, class := range classes {
			plan := recovery.PlanFor(stage, class)
			// An agent that is out is waited for, when nobody else is there to have it.
			wantInDecisions := plan.Last != recovery.LastWait && !plan.Benched || plan.Tell

			t.Run(fmt.Sprintf("%s/%s", stage, class), func(t *testing.T) {
				a, st := newD2cTestApp(t)
				now := time.Unix(1735500000, 0).UnixMilli()
				iterID := fmt.Sprintf("iter-%s-%s", stage, class)
				seedD2cIteration(t, st, iterID, "Recovery "+string(stage)+" "+string(class))

				// Configure 0 rework rounds and no manager so LastRework/LastManager reach the human terminal state immediately.
				if _, err := st.UpsertReworkPolicy(ctx, store.ReworkPolicy{
					IterationID:             iterID,
					MaxReworks:              0,
					MaxManagerInterventions: 0,
				}); err != nil {
					t.Fatalf("UpsertReworkPolicy: %v", err)
				}

				if plan.Last == recovery.LastPermission {
					// Simulate revoked scope grant so listPendingDecisions surfaces grant_reauth.
					a.setService(d2cScopeListerKey, d2cScopeGrantsLister(func(_ context.Context, p gatewayplugin.ListScopeGrantsParams) (gatewayplugin.ListScopeGrantsResult, error) {
						return gatewayplugin.ListScopeGrantsResult{
							Grants: []gatewayplugin.ScopeGrant{{
								GrantID:   "grant-revoked",
								ScopeID:   p.ScopeID,
								RevokedAt: now,
							}},
						}, nil
					}))
				} else {
					a.setService(d2cScopeListerKey, d2cScopeGrantsLister(func(_ context.Context, p gatewayplugin.ListScopeGrantsParams) (gatewayplugin.ListScopeGrantsResult, error) {
						return gatewayplugin.ListScopeGrantsResult{
							Grants: []gatewayplugin.ScopeGrant{{
								GrantID: "grant-ok",
								ScopeID: p.ScopeID,
							}},
						}, nil
					}))
				}

				initStatus := domain.TaskRunning
				role := domain.RoleWorker
				if stage == store.RecoveryStageReview {
					initStatus = domain.TaskVerifying
					role = domain.RoleReviewer
				} else if stage == store.RecoveryStageLand {
					initStatus = domain.TaskPendingAccept
				}
				taskID := "T1"
				if _, _, err := st.CreateTask(ctx, domain.Task{
					IterationID: iterID,
					ID:          taskID,
					Title:       "Task for " + string(class),
					Source:      domain.SourceManual,
					Status:      initStatus,
					CreatedAt:   now,
					UpdatedAt:   now,
				}, "human:tester", "ev-create-"+iterID); err != nil {
					t.Fatalf("CreateTask: %v", err)
				}

				recMgr, err := a.RecoveryManager()
				if err != nil {
					t.Fatalf("RecoveryManager: %v", err)
				}
				sig := signalForFailureClass(class)
				// Exhaust same-agent retries so HandleFailure reaches Handover/Last/Tell.
				for attempt := 1; attempt <= plan.Retries+2; attempt++ {
					if stage == store.RecoveryStageLand {
						putAcceptance(t, st, iterID, taskID, store.AcceptanceStatusLandingFailed) // one for each landing that fails
					}
					res, herr := recMgr.HandleFailure(ctx, recovery.HandleFailureRequest{
						IterationID: iterID,
						TaskID:      taskID,
						AttemptNo:   attempt,
						AgentID:     "worker-a",
						Stage:       stage,
						Role:        role,
						Actor:       "recovery",
						Signal:      sig,
					})
					if herr != nil {
						t.Fatalf("HandleFailure(attempt=%d): %v", attempt, herr)
					}
					if res.Recovery.State != store.RecoveryStateBackoffWaiting && !strings.Contains(res.Action, "retry") {
						break
					}
				}

				items, err := a.listPendingDecisions(ctx, st, iterID)
				if err != nil {
					t.Fatalf("listPendingDecisions: %v", err)
				}
				found := len(items) > 0
				if found != wantInDecisions {
					task, _ := st.GetTask(ctx, iterID, taskID)
					t.Fatalf("stage=%s class=%s plan=%+v: wantInDecisions=%v, got=%v (taskStatus=%s waitReason=%q items=%+v)",
						stage, class, plan, wantInDecisions, found, task.Status, task.WaitReason, items)
				}
			})
		}
	}
}

func TestR4HumanAcceptSuppressesPendingDecisionAndBlockReportUsed(t *testing.T) {
	ctx := context.Background()
	_, st := newD2cTestApp(t)
	now := time.Unix(1735500000, 0).UnixMilli()
	seedD2cIteration(t, st, "iter-ha", "Human Accept & Block Report")

	// 1. Task in pending_accept with active human_accepts row must NOT appear in "waiting for me".
	if _, _, err := st.CreateTask(ctx, domain.Task{
		IterationID: "iter-ha",
		ID:          "T-PA",
		Title:       "Landing in background",
		Source:      domain.SourceManual,
		Status:      domain.TaskPendingAccept,
		WaitReason:  "awaiting_human_accept",
		CreatedAt:   now,
		UpdatedAt:   now,
	}, "human:tester", "ev-ha-1"); err != nil {
		t.Fatalf("CreateTask T-PA: %v", err)
	}
	if _, _, err := st.CreateAcceptanceRecord(ctx, store.AcceptanceRecord{
		IterationID: "iter-ha",
		TaskID:      "T-PA",
		AttemptNo:   1,
		PolicyMode:  store.AcceptanceAllConfirm,
		Status:      store.AcceptanceStatusPendingHuman,
		Reason:      "needs human check",
	}, store.TaskAcceptanceUpdate{}, "acceptance.pending_human", "ev-ha-ar-1", "system"); err != nil {
		t.Fatalf("CreateAcceptanceRecord: %v", err)
	}
	items, err := st.ListPendingDecisions(ctx, "iter-ha")
	if err != nil || len(items) != 1 {
		t.Fatalf("expected 1 pending decision before human accept, got %+v (err=%v)", items, err)
	}
	if err := st.PutHumanAccept(ctx, store.HumanAccept{
		IterationID: "iter-ha",
		TaskID:      "T-PA",
		AttemptNo:   1,
		Actor:       "human:alice",
		Reason:      "looks good",
	}); err != nil {
		t.Fatalf("PutHumanAccept: %v", err)
	}
	items, err = st.ListPendingDecisions(ctx, "iter-ha")
	if err != nil || len(items) != 0 {
		t.Fatalf("expected 0 pending decisions while human_accepts is landing, got %+v (err=%v)", items, err)
	}

	// 2. Blocked task reads R2's block_report_json (reason + stuckOn + decisionNeeded), and is also hidden if human_accepts exists.
	if _, _, err := st.CreateTask(ctx, domain.Task{
		IterationID: "iter-ha",
		ID:          "T-BLK",
		Title:       "Disk full task",
		Source:      domain.SourceManual,
		Status:      domain.TaskBlocked,
		WaitReason:  "waiting_human_environment",
		CreatedAt:   now + 1000,
		UpdatedAt:   now + 1000,
	}, "human:tester", "ev-ha-2"); err != nil {
		t.Fatalf("CreateTask T-BLK: %v", err)
	}
	repJSON, _ := json.Marshal(rework.BlockReport{
		IterationID:    "iter-ha",
		TaskID:         "T-BLK",
		Reason:         "disk full on /workspace",
		StuckOn:        "git commit failed",
		DecisionNeeded: "Free disk space and retry.",
	})
	if _, _, _, err := st.RecordReworkDecision(ctx, store.RecordReworkDecisionInput{
		IterationID:     "iter-ha",
		TaskID:          "T-BLK",
		TriggerKey:      "trig-blk-1",
		Source:          "execution_failed",
		ActionTaken:     "blocked_human",
		NewState:        store.ReworkStateBlockedHuman,
		Reason:          "disk full",
		BlockReportJSON: string(repJSON),
		EventKind:       "rework.blocked_human",
		Actor:           "recovery",
	}); err != nil {
		t.Fatalf("RecordReworkDecision: %v", err)
	}
	items, err = st.ListPendingDecisions(ctx, "iter-ha")
	if err != nil || len(items) != 1 {
		t.Fatalf("expected 1 blocked decision, got %+v (err=%v)", items, err)
	}
	if items[0].Summary != "disk full on /workspace" || !strings.Contains(items[0].Detail, "Free disk space and retry.") {
		t.Fatalf("expected block_report_json in summary/detail, got summary=%q detail=%q", items[0].Summary, items[0].Detail)
	}
	if err := st.PutHumanAccept(ctx, store.HumanAccept{
		IterationID: "iter-ha",
		TaskID:      "T-BLK",
		AttemptNo:   1,
		Actor:       "human:alice",
		Reason:      "override accept",
	}); err != nil {
		t.Fatalf("PutHumanAccept(T-BLK): %v", err)
	}
	items, err = st.ListPendingDecisions(ctx, "iter-ha")
	if err != nil || len(items) != 0 {
		t.Fatalf("expected 0 decisions after override human_accepts recorded, got %+v (err=%v)", items, err)
	}
}

func TestR4SweepDispatchTriggersMorningReportOnce(t *testing.T) {
	ctx := context.Background()
	fixedNow := time.Date(2026, 12, 29, 8, 5, 0, 0, time.UTC) // outside 22:00-08:00 window
	a, st := newD2cTestApp(t)
	a.opts.Now = func() time.Time { return fixedNow }

	seedD2cIteration(t, st, "iter-sweep-rep", "Overnight Sweep Report")
	profMgr, err := a.RunProfileManager()
	if err != nil {
		t.Fatalf("RunProfileManager: %v", err)
	}
	if _, err := profMgr.ApplyPreset(ctx, "iter-sweep-rep", runprofile.PresetChecklist, &runprofile.ProfileOverrides{
		Limits: &limits.Config{
			IterationID: "iter-sweep-rep",
			Windows: []limits.TimeWindow{{
				DaysOfWeek: []int{0, 1, 2, 3, 4, 5, 6},
				Start:      "22:00",
				End:        "08:00",
			}},
			Timezone: "UTC",
		},
	}); err != nil {
		t.Fatalf("ApplyPreset: %v", err)
	}
	if _, _, err := st.CreateTask(ctx, domain.Task{
		IterationID: "iter-sweep-rep",
		ID:          "T1",
		Title:       "Completed overnight task",
		Source:      domain.SourceManual,
		Status:      domain.TaskAccepted,
		CreatedAt:   fixedNow.Add(-time.Hour).UnixMilli(),
		UpdatedAt:   fixedNow.Add(-10 * time.Minute).UnixMilli(),
	}, "human:tester", "ev-sr-1"); err != nil {
		t.Fatalf("CreateTask: %v", err)
	}
	if _, _, err := st.CreateTask(ctx, domain.Task{
		IterationID: "iter-sweep-rep",
		ID:          "T2",
		Title:       "Remaining task",
		Source:      domain.SourceManual,
		Status:      domain.TaskQueued,
		CreatedAt:   fixedNow.Add(-time.Hour).UnixMilli(),
		UpdatedAt:   fixedNow.Add(-10 * time.Minute).UnixMilli(),
	}, "human:tester", "ev-sr-2"); err != nil {
		t.Fatalf("CreateTask T2: %v", err)
	}

	it, err := st.GetIteration(ctx, "iter-sweep-rep")
	if err != nil {
		t.Fatalf("GetIteration: %v", err)
	}
	// Run sweepDispatch twice: first writes wrap-up summary, second must deduplicate.
	if err := sweepDispatch(ctx, a, it); err != nil {
		t.Fatalf("sweepDispatch #1: %v", err)
	}
	sum1, ok, err := st.GetActiveCompletionSummary(ctx, "iter-sweep-rep")
	if err != nil || !ok {
		t.Fatalf("expected wrap-up summary after sweepDispatch #1, ok=%v err=%v", ok, err)
	}
	if sum1.StopReason != "outside_time_window" || sum1.SucceededCount != 1 {
		t.Fatalf("unexpected wrap-up summary: %+v", sum1)
	}
	if err := sweepDispatch(ctx, a, it); err != nil {
		t.Fatalf("sweepDispatch #2: %v", err)
	}
	sum2, ok, err := st.GetActiveCompletionSummary(ctx, "iter-sweep-rep")
	if err != nil || !ok || sum2.ID != sum1.ID {
		t.Fatalf("expected deduplicated summary on sweep #2 (id=%d), got %+v (err=%v)", sum1.ID, sum2, err)
	}
}
