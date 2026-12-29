package planreview_test

import (
	"context"
	"errors"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planreview"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func openTestStore(t *testing.T) (*store.Store, string, func(time.Duration)) {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "plugin-data", "iteration", "files")
	now := time.UnixMilli(1_700_000_000_000)
	st, err := store.Open(context.Background(), dir, store.Options{
		Now: func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return st, dir, func(d time.Duration) { now = now.Add(d) }
}

func seedIteration(t *testing.T, st *store.Store, id, direction string) {
	t.Helper()
	_, err := st.CreateIteration(context.Background(), domain.Iteration{
		ID:        id,
		Title:     "Test Iteration " + id,
		Direction: direction,
		Status:    domain.IterationRunning,
	}, "ev-create-"+id, "owner-1")
	if err != nil {
		t.Fatalf("create iteration: %v", err)
	}
}

func baseSnapshot() planreview.PlanSnapshot {
	return planreview.PlanSnapshot{
		Direction: "Improve checkout reliability",
		Tasks: []planreview.TaskSnapshot{
			{
				ID:     "t-user-1",
				Title:  "Fix retry backoff",
				Source: domain.SourceManual,
				Status: domain.TaskQueued,
			},
			{
				ID:     "t-goal-1",
				Title:  "Add unit tests",
				Source: domain.SourceGoal,
				Status: domain.TaskQueued,
			},
		},
		Edges: []planreview.EdgeSnapshot{
			{TaskID: "t-goal-1", DependsOnTaskID: "t-user-1"},
		},
		Scope: planreview.ScopeSnapshot{
			Agents:   []string{"coder-a"},
			Roots:    []string{"/workspace/app"},
			Purposes: []string{"execute"},
			Commands: []string{"npm test"},
		},
	}
}

// I09: default policy is first_review; unapproved v1 cannot dispatch; post-approval in-scope edits auto-apply;
// direction change, user-task cancellation, and scope expansion always require human confirmation while old plan keeps running.
func TestFirstReviewDefaultAndHardEscalations(t *testing.T) {
	ctx := context.Background()
	st, dir, advance := openTestStore(t)
	seedIteration(t, st, "iter-1", "Improve checkout reliability")
	mgr := planreview.NewManager(st)

	// 1. Default policy is first_review.
	settings, err := mgr.GetPolicy(ctx, "iter-1")
	if err != nil {
		t.Fatalf("get policy: %v", err)
	}
	if settings.ReviewPolicy != store.PlanReviewFirstReview {
		t.Fatalf("default policy = %q, want %q", settings.ReviewPolicy, store.PlanReviewFirstReview)
	}

	// 2. Propose v1 -> pending_approval (first_review), cannot dispatch.
	v1Snap := baseSnapshot()
	p1, err := mgr.ProposeVersion(ctx, planreview.ProposeInput{
		IterationID: "iter-1",
		Snapshot:    &v1Snap,
		CreatedBy:   "agent:manager",
		EventID:     "ev-p1",
	})
	if err != nil {
		t.Fatalf("propose v1: %v", err)
	}
	if !p1.RequiresHuman || p1.Version.Status != store.PlanVersionPendingApproval || p1.Version.VersionNo != 1 {
		t.Fatalf("unexpected v1 result: %+v", p1)
	}
	if !slices.Contains(p1.HumanReasons, planreview.TriggerFirstReview) {
		t.Fatalf("expected first_review trigger, got %v", p1.HumanReasons)
	}
	if p1.ActiveVersionNo != 0 {
		t.Fatalf("activeVersionNo = %d, want 0 before approval", p1.ActiveVersionNo)
	}

	ok, reason, err := mgr.CanDispatchTask(ctx, "iter-1", "t-user-1")
	if err != nil || ok || reason != "no_approved_plan" {
		t.Fatalf("CanDispatchTask before approval = (%v, %q, %v), want (false, no_approved_plan, nil)", ok, reason, err)
	}

	// Non-human actor cannot self-approve.
	if _, err := mgr.ApproveVersion(ctx, planreview.DecideInput{
		IterationID: "iter-1",
		VersionNo:   1,
		HumanActor:  "plugin:iteration",
	}); !errors.Is(err, planreview.ErrHumanActorRequired) {
		t.Fatalf("expected ErrHumanActorRequired for plugin actor, got %v", err)
	}

	// 3. Human approves v1 -> activeVersionNo becomes 1, tasks dispatchable.
	advance(time.Second)
	approved1, err := mgr.ApproveVersion(ctx, planreview.DecideInput{
		IterationID:         "iter-1",
		VersionNo:           1,
		ExpectedFingerprint: p1.Version.PlanFingerprint,
		HumanActor:          "owner-1",
		Note:                "looks good",
		EventID:             "ev-approve-1",
	})
	if err != nil {
		t.Fatalf("approve v1: %v", err)
	}
	if approved1.Status != store.PlanVersionApproved {
		t.Fatalf("approved1 status = %q, want approved", approved1.Status)
	}
	if ok, _, err := mgr.CanDispatchTask(ctx, "iter-1", "t-user-1"); err != nil || !ok {
		t.Fatalf("expected t-user-1 dispatchable after v1 approval: (%v, %v)", ok, err)
	}

	// 4. In-scope addition & adjustment after first review -> auto-approves as v2.
	advance(time.Second)
	v2Snap := baseSnapshot()
	v2Snap.Tasks = append(v2Snap.Tasks, planreview.TaskSnapshot{
		ID:       "t-goal-2",
		Title:    "Add metrics counter",
		Source:   domain.SourceGoal,
		Priority: 2,
		Status:   domain.TaskQueued,
	})
	p2, err := mgr.ProposeVersion(ctx, planreview.ProposeInput{
		IterationID: "iter-1",
		Snapshot:    &v2Snap,
		CreatedBy:   "agent:manager",
		EventID:     "ev-p2",
	})
	if err != nil {
		t.Fatalf("propose v2: %v", err)
	}
	if p2.RequiresHuman || p2.Version.Status != store.PlanVersionApproved || p2.ActiveVersionNo != 2 {
		t.Fatalf("expected v2 auto-approved, got %+v", p2)
	}
	if ok, _, err := mgr.CanDispatchTask(ctx, "iter-1", "t-goal-2"); err != nil || !ok {
		t.Fatalf("expected t-goal-2 dispatchable immediately: (%v, %v)", ok, err)
	}

	// 5. Hard trigger #1: changing direction -> pending_approval v3; v2 keeps running!
	advance(time.Second)
	v3Snap := v2Snap
	v3Snap.Direction = "Rewrite entire billing engine in Rust"
	v3Snap.Tasks = append(slices.Clone(v2Snap.Tasks), planreview.TaskSnapshot{
		ID:     "t-rust-1",
		Title:  "Scaffold Rust crate",
		Source: domain.SourceGoal,
		Status: domain.TaskQueued,
	})
	p3, err := mgr.ProposeVersion(ctx, planreview.ProposeInput{
		IterationID: "iter-1",
		Snapshot:    &v3Snap,
		CreatedBy:   "agent:manager",
		EventID:     "ev-p3",
	})
	if err != nil {
		t.Fatalf("propose v3: %v", err)
	}
	if !p3.RequiresHuman || p3.Version.Status != store.PlanVersionPendingApproval {
		t.Fatalf("expected v3 pending_approval, got %+v", p3)
	}
	if !slices.Contains(p3.HumanReasons, planreview.TriggerDirectionChanged) {
		t.Fatalf("expected direction_changed reason, got %v", p3.HumanReasons)
	}
	if p3.ActiveVersionNo != 2 {
		t.Fatalf("expected activeVersionNo to remain 2 while v3 waits, got %d", p3.ActiveVersionNo)
	}
	// Old approved v2 tasks still dispatchable; unapproved v3 task is blocked!
	if ok, _, err := mgr.CanDispatchTask(ctx, "iter-1", "t-goal-2"); err != nil || !ok {
		t.Fatalf("old plan task t-goal-2 must remain dispatchable: (%v, %v)", ok, err)
	}
	if ok, reason, err := mgr.CanDispatchTask(ctx, "iter-1", "t-rust-1"); err != nil || ok || reason != "task_pending_plan_approval" {
		t.Fatalf("unapproved v3 task t-rust-1 = (%v, %q, %v), want (false, task_pending_plan_approval, nil)", ok, reason, err)
	}

	// 6. Hard trigger #2: cancelling user-explicitly-assigned task -> pending_approval v4.
	advance(time.Second)
	v4Snap := v2Snap
	v4Tasks := slices.Clone(v2Snap.Tasks)
	v4Tasks[0].Status = domain.TaskCancelled // t-user-1 (SourceManual)
	v4Snap.Tasks = v4Tasks
	p4, err := mgr.ProposeVersion(ctx, planreview.ProposeInput{
		IterationID: "iter-1",
		Snapshot:    &v4Snap,
		CreatedBy:   "agent:manager",
		EventID:     "ev-p4",
	})
	if err != nil {
		t.Fatalf("propose v4: %v", err)
	}
	if !p4.RequiresHuman || !slices.Contains(p4.HumanReasons, planreview.TriggerUserTaskCancelled) {
		t.Fatalf("expected user_task_cancelled trigger, got %+v", p4)
	}
	if p4.ActiveVersionNo != 2 {
		t.Fatalf("activeVersionNo should stay 2, got %d", p4.ActiveVersionNo)
	}

	// 7. Hard trigger #3: expanding authorization scope -> pending_approval v5.
	advance(time.Second)
	v5Snap := v2Snap
	v5Snap.Scope.Agents = []string{"coder-a", "coder-b"}
	v5Snap.Scope.Commands = []string{"npm test", "npm run deploy"}
	p5, err := mgr.ProposeVersion(ctx, planreview.ProposeInput{
		IterationID: "iter-1",
		Snapshot:    &v5Snap,
		CreatedBy:   "agent:manager",
		EventID:     "ev-p5",
	})
	if err != nil {
		t.Fatalf("propose v5: %v", err)
	}
	if !p5.RequiresHuman || !slices.Contains(p5.HumanReasons, planreview.TriggerScopeExpanded) {
		t.Fatalf("expected scope_expanded trigger, got %+v", p5)
	}
	if p5.ActiveVersionNo != 2 {
		t.Fatalf("activeVersionNo should stay 2, got %d", p5.ActiveVersionNo)
	}

	// Stale fingerprint approval fails with ErrVersionConflict.
	if _, err := mgr.ApproveVersion(ctx, planreview.DecideInput{
		IterationID:         "iter-1",
		VersionNo:           5,
		ExpectedFingerprint: "wrong-fingerprint",
		HumanActor:          "owner-1",
	}); !errors.Is(err, domain.ErrVersionConflict) {
		t.Fatalf("expected ErrVersionConflict on stale fingerprint, got %v", err)
	}

	// Rejecting v4 keeps v2 active.
	if rej, err := mgr.RejectVersion(ctx, planreview.DecideInput{
		IterationID: "iter-1",
		VersionNo:   4,
		HumanActor:  "owner-1",
		Note:        "keep user task",
		EventID:     "ev-reject-4",
	}); err != nil || rej.Status != store.PlanVersionRejected {
		t.Fatalf("reject v4 = (%+v, %v)", rej, err)
	}

	// Approving v5 advances activeVersionNo to 5 and supersedes older pending v3.
	if app5, err := mgr.ApproveVersion(ctx, planreview.DecideInput{
		IterationID: "iter-1",
		VersionNo:   5,
		HumanActor:  "owner-1",
		EventID:     "ev-approve-5",
	}); err != nil || app5.Status != store.PlanVersionApproved {
		t.Fatalf("approve v5 = (%+v, %v)", app5, err)
	}
	v3After, err := mgr.GetVersion(ctx, "iter-1", 3)
	if err != nil || v3After.Status != store.PlanVersionSuperseded {
		t.Fatalf("expected v3 superseded after approving v5, got (%+v, %v)", v3After, err)
	}

	// Restart persistence: reopen SQLite store and verify all 5 versions and activeVersionNo=5 survive.
	if err := st.Close(); err != nil {
		t.Fatalf("close store: %v", err)
	}
	st2, err := store.Open(ctx, dir)
	if err != nil {
		t.Fatalf("reopen store: %v", err)
	}
	defer st2.Close()
	mgr2 := planreview.NewManager(st2)
	dp, err := mgr2.DispatchablePlan(ctx, "iter-1")
	if err != nil {
		t.Fatalf("dispatchable after restart: %v", err)
	}
	if !dp.Approved || dp.ActiveVersionNo != 5 || dp.PendingVersionNo != 0 {
		t.Fatalf("unexpected dispatchable state after restart: %+v", dp)
	}
	versions, err := mgr2.ListVersions(ctx, "iter-1")
	if err != nil || len(versions) != 5 {
		t.Fatalf("ListVersions after restart = (len=%d, %v), want 5", len(versions), err)
	}
}

// I09: every_change requires human confirmation on every change; auto auto-applies in-scope changes
// but STILL escalates direction change, user-task cancellation, and scope expansion.
func TestEveryChangeAndAutoPolicies(t *testing.T) {
	ctx := context.Background()
	st, _, _ := openTestStore(t)
	mgr := planreview.NewManager(st)

	// --- every_change ---
	seedIteration(t, st, "iter-every", "Ship v1")
	if _, err := mgr.SetPolicy(ctx, "iter-every", store.PlanReviewEveryChange, "owner-1", "ev-pol-every"); err != nil {
		t.Fatalf("set policy every_change: %v", err)
	}
	s1 := baseSnapshot()
	p1, err := mgr.ProposeVersion(ctx, planreview.ProposeInput{IterationID: "iter-every", Snapshot: &s1, CreatedBy: "agent:manager"})
	if err != nil || !p1.RequiresHuman {
		t.Fatalf("every_change v1: %+v, err=%v", p1, err)
	}
	if _, err := mgr.ApproveVersion(ctx, planreview.DecideInput{IterationID: "iter-every", VersionNo: 1, HumanActor: "owner-1"}); err != nil {
		t.Fatalf("approve every_change v1: %v", err)
	}
	// Routine in-scope addition STILL requires human approval under every_change.
	s2 := baseSnapshot()
	s2.Tasks = append(s2.Tasks, planreview.TaskSnapshot{ID: "t-goal-extra", Title: "Polish logs", Source: domain.SourceGoal})
	p2, err := mgr.ProposeVersion(ctx, planreview.ProposeInput{IterationID: "iter-every", Snapshot: &s2, CreatedBy: "agent:manager"})
	if err != nil || !p2.RequiresHuman || !slices.Contains(p2.HumanReasons, planreview.TriggerEveryChange) {
		t.Fatalf("every_change v2 must require human approval: %+v, err=%v", p2, err)
	}
	if p2.ActiveVersionNo != 1 {
		t.Fatalf("activeVersionNo = %d, want 1", p2.ActiveVersionNo)
	}

	// --- auto ---
	seedIteration(t, st, "iter-auto", "Ship v1")
	if _, err := mgr.SetPolicy(ctx, "iter-auto", store.PlanReviewAuto, "owner-1", "ev-pol-auto"); err != nil {
		t.Fatalf("set policy auto: %v", err)
	}
	a1 := baseSnapshot()
	ap1, err := mgr.ProposeVersion(ctx, planreview.ProposeInput{IterationID: "iter-auto", Snapshot: &a1, CreatedBy: "agent:manager"})
	if err != nil || ap1.RequiresHuman || ap1.ActiveVersionNo != 1 {
		t.Fatalf("auto v1 should auto-approve: %+v, err=%v", ap1, err)
	}
	// In-scope addition auto-approves.
	a2 := baseSnapshot()
	a2.Tasks = append(a2.Tasks, planreview.TaskSnapshot{ID: "t-goal-auto", Title: "Auto task", Source: domain.SourceGoal})
	ap2, err := mgr.ProposeVersion(ctx, planreview.ProposeInput{IterationID: "iter-auto", Snapshot: &a2, CreatedBy: "agent:manager"})
	if err != nil || ap2.RequiresHuman || ap2.ActiveVersionNo != 2 {
		t.Fatalf("auto v2 in-scope should auto-approve: %+v, err=%v", ap2, err)
	}
	// Removing user-explicitly-assigned task STILL escalates even under auto!
	a3 := a2
	a3.Tasks = a2.Tasks[1:] // remove t-user-1 (SourceManual)
	a3.Edges = nil
	ap3, err := mgr.ProposeVersion(ctx, planreview.ProposeInput{IterationID: "iter-auto", Snapshot: &a3, CreatedBy: "agent:manager"})
	if err != nil || !ap3.RequiresHuman || !slices.Contains(ap3.HumanReasons, planreview.TriggerUserTaskCancelled) {
		t.Fatalf("auto v3 removing user task must require human confirmation: %+v, err=%v", ap3, err)
	}
	if ap3.ActiveVersionNo != 2 {
		t.Fatalf("activeVersionNo should stay 2 while v3 awaits human, got %d", ap3.ActiveVersionNo)
	}
}

// I09: rejects cyclic plans and supports capturing snapshots directly from DB tasks/edges.
func TestValidationAndDBSnapshotCapture(t *testing.T) {
	ctx := context.Background()
	st, _, _ := openTestStore(t)
	seedIteration(t, st, "iter-db", "DB snapshot direction")
	if _, _, err := st.CreateTask(ctx, domain.Task{
		IterationID: "iter-db",
		ID:          "t-db-1",
		Title:       "Manual DB task",
		Source:      domain.SourceManual,
	}, "ev-t1", "owner-1"); err != nil {
		t.Fatalf("create task: %v", err)
	}

	mgr := planreview.NewManager(st)
	// Cyclic snapshot is rejected.
	cyclic := planreview.PlanSnapshot{
		Direction: "Bad cycle",
		Tasks: []planreview.TaskSnapshot{
			{ID: "a", Title: "A"},
			{ID: "b", Title: "B"},
		},
		Edges: []planreview.EdgeSnapshot{
			{TaskID: "a", DependsOnTaskID: "b"},
			{TaskID: "b", DependsOnTaskID: "a"},
		},
	}
	if _, err := mgr.ProposeVersion(ctx, planreview.ProposeInput{
		IterationID: "iter-db",
		Snapshot:    &cyclic,
	}); !errors.Is(err, planreview.ErrInvalidPlanInput) {
		t.Fatalf("expected ErrInvalidPlanInput for cycle, got %v", err)
	}

	// Capture from DB when Snapshot is nil.
	res, err := mgr.ProposeVersion(ctx, planreview.ProposeInput{
		IterationID: "iter-db",
		CreatedBy:   "agent:manager",
	})
	if err != nil {
		t.Fatalf("propose from DB: %v", err)
	}
	if res.Version.VersionNo != 1 || !res.RequiresHuman {
		t.Fatalf("unexpected DB proposal result: %+v", res)
	}
}
