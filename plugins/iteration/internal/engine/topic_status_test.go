package engine

import (
	"context"
	"strings"
	"testing"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func TestComputeTopicProgress(t *testing.T) {
	// Empty task list -> 0/0
	empty := computeTopicProgress(nil, nil)
	if empty != (topicProgress{}) {
		t.Fatalf("empty progress = %+v, want all zeros", empty)
	}
	text, enTip, zhTip := buildTopicStatusPayload(store.StateRunning, empty)
	if text != "0/0" {
		t.Fatalf("empty text = %q, want 0/0", text)
	}
	if !strings.Contains(enTip, "Remaining: 0 · Done: 0") || !strings.Contains(zhTip, "剩余：0 · 已完成：0") {
		t.Fatalf("unexpected empty tooltips: en=%q zh=%q", enTip, zhTip)
	}

	// Mix of done, cancelled, skipped, queued, in-progress, stuck, waiting-for-user, and reworked task
	tasks := []store.Task{
		{ID: "t1", Phase: store.PhaseDone, Approved: true},
		{ID: "t2", Phase: store.PhaseDone, Approved: true},
		{ID: "t3", Phase: store.PhaseCancelled, Approved: true},
		{ID: "t4", Phase: store.PhaseSkipped, Approved: true},
		{ID: "t5", Phase: store.PhaseWork, Approved: true},                                          // queued (remaining)
		{ID: "t6", Phase: store.PhaseWork, Approved: true},                                          // active run -> inProgress
		{ID: "t7", Phase: store.PhaseReview, Approved: true},                                        // review phase -> inProgress
		{ID: "t8", Phase: store.PhaseWork, Approved: true, WaitReason: WaitRunFailed},               // stuck
		{ID: "t9", Phase: store.PhaseDeliver, Approved: true, WaitReason: WaitMergeConflict},        // stuck
		{ID: "t10", Phase: store.PhaseWork, Approved: false},                                        // unapproved -> waitingUser
		{ID: "t11", Phase: store.PhaseAccept, Approved: true, WaitReason: WaitHumanAccept},          // waitingUser
		{ID: "t12", Phase: store.PhaseWork, Approved: true, Reworks: 1, WaitReason: ""},             // reworked back to work -> remaining (queued)
	}
	runs := []store.Run{
		{ID: "r1", Task: "t6", Role: store.RoleWork, EndedAt: 0},
		{ID: "r2", Task: "t1", Role: store.RoleWork, EndedAt: 1000},
	}

	p := computeTopicProgress(tasks, runs)
	// Done: t1, t2 = 2
	// Excluded: t3 (cancelled), t4 (skipped)
	// Remaining: t5, t6, t7, t8, t9, t10, t11, t12 = 8
	// InProgress: t6, t7 = 2
	// Stuck: t8, t9 = 2
	// WaitingUser: t10, t11 = 2
	if p.Remaining != 8 || p.Done != 2 || p.InProgress != 2 || p.Stuck != 2 || p.WaitingUser != 2 {
		t.Fatalf("got %+v, want Remaining=8 Done=2 InProgress=2 Stuck=2 WaitingUser=2", p)
	}
	text, enTip, zhTip = buildTopicStatusPayload(store.StatePaused, p)
	if text != "8/2" {
		t.Fatalf("text = %q, want 8/2", text)
	}
	if !strings.Contains(enTip, "State: Paused") || !strings.Contains(enTip, "In progress: 2 · Stuck: 2 · Waiting for you: 2") {
		t.Fatalf("enTip = %q", enTip)
	}
	if !strings.Contains(zhTip, "状态：已暂停") || !strings.Contains(zhTip, "进行中：2 · 卡住：2 · 等待处理：2") {
		t.Fatalf("zhTip = %q", zhTip)
	}
}

func TestStepTopicStatusDeduplicatesAndUpdatesOnChanges(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()

	it := store.Iteration{
		ID:          "it-status",
		CreateKey:   "k-status",
		State:       store.StatePaused,
		MainTopicID: "tp-main",
		Config: store.Config{
			Title:        "Status Test",
			Workspace:    WorkspaceDir,
			Host:         "local",
			Root:         r.root,
			Workers:      []store.Candidate{{Agent: "fake", Host: "local"}},
		},
	}
	if err := r.st.Tx(ctx, func(tx *store.Tx) error {
		if _, _, err := tx.InsertIteration(ctx, it); err != nil {
			return err
		}
		_, err := tx.AddTasks(ctx, it.ID, []store.NewTask{
			{SourceKey: "a", Spec: store.TaskSpec{Title: "A"}, Approved: true},
			{SourceKey: "b", Spec: store.TaskSpec{Title: "B"}, Approved: true},
		})
		return err
	}); err != nil {
		t.Fatalf("seed: %v", err)
	}
	r.gw.mu.Lock()
	r.gw.topics["tp-main"] = &fakeTopic{id: "tp-main", key: mainTopicKey(it.ID), role: sdk.ManagedTopicRolePrimary}
	r.gw.mu.Unlock()

	if err := r.eng.stepTopicStatus(ctx, it); err != nil {
		t.Fatalf("step 1: %v", err)
	}
	waitUntil(t, "initial 2/0 status synced", func() bool {
		r.gw.mu.Lock()
		defer r.gw.mu.Unlock()
		tp := r.gw.topics["tp-main"]
		return tp != nil && tp.status != nil && tp.status.Text.Default() == "2/0"
	})

	// Second pass with unchanged state must not resend
	if err := r.eng.stepTopicStatus(ctx, it); err != nil {
		t.Fatalf("step 2: %v", err)
	}
	r.gw.mu.Lock()
	callsAfterDup := len(r.gw.statusCalls)
	r.gw.mu.Unlock()
	if callsAfterDup != 1 {
		t.Fatalf("expected 1 SetTopicStatus call when unchanged, got %d", callsAfterDup)
	}

	// Mark t1 done, t2 cancelled -> 0/1
	if err := r.st.Tx(ctx, func(tx *store.Tx) error {
		if err := tx.UpdateTask(ctx, it.ID, "t1", store.TaskUpdate{Phase: store.PhaseDone}); err != nil {
			return err
		}
		return tx.UpdateTask(ctx, it.ID, "t2", store.TaskUpdate{Phase: store.PhaseCancelled})
	}); err != nil {
		t.Fatalf("update tasks: %v", err)
	}

	if err := r.eng.stepTopicStatus(ctx, it); err != nil {
		t.Fatalf("step 3: %v", err)
	}
	waitUntil(t, "updated 0/1 status synced", func() bool {
		r.gw.mu.Lock()
		defer r.gw.mu.Unlock()
		tp := r.gw.topics["tp-main"]
		return tp != nil && tp.status != nil && tp.status.Text.Default() == "0/1"
	})

	// Rework t1 back to work -> 1/0
	if err := r.st.Tx(ctx, func(tx *store.Tx) error {
		return tx.UpdateTask(ctx, it.ID, "t1", store.TaskUpdate{Phase: store.PhaseWork, Reworks: intp(1)})
	}); err != nil {
		t.Fatalf("rework task: %v", err)
	}

	if err := r.eng.stepTopicStatus(ctx, it); err != nil {
		t.Fatalf("step 4: %v", err)
	}
	waitUntil(t, "reworked 1/0 status synced", func() bool {
		r.gw.mu.Lock()
		defer r.gw.mu.Unlock()
		tp := r.gw.topics["tp-main"]
		return tp != nil && tp.status != nil && tp.status.Text.Default() == "1/0"
	})
}

func TestExistingCompletedPausedAndLegacyIterationsSyncOnWakeAll(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()

	// 1) Existing completed iteration with persistent MainTopicID
	completed := store.Iteration{
		ID:          "it-done",
		CreateKey:   "k-done",
		State:       store.StateCompleted,
		MainTopicID: "tp-done-main",
		Config: store.Config{
			Title:     "Done Iter",
			Workspace: WorkspaceDir,
			Host:      "local",
			Root:      r.root,
			Workers:   []store.Candidate{{Agent: "fake", Host: "local"}},
		},
	}
	// 2) Legacy iteration without MainTopicID (only a work run topic)
	legacy := store.Iteration{
		ID:          "it-legacy",
		CreateKey:   "k-legacy",
		State:       store.StatePaused,
		MainTopicID: "",
		Config: store.Config{
			Title:     "Legacy Iter",
			Workspace: WorkspaceDir,
			Host:      "local",
			Root:      r.root,
			Workers:   []store.Candidate{{Agent: "fake", Host: "local"}},
		},
	}

	if err := r.st.Tx(ctx, func(tx *store.Tx) error {
		if _, _, err := tx.InsertIteration(ctx, completed); err != nil {
			return err
		}
		if _, err := tx.AddTasks(ctx, completed.ID, []store.NewTask{
			{SourceKey: "d1", Spec: store.TaskSpec{Title: "D1"}, Approved: true},
		}); err != nil {
			return err
		}
		if err := tx.UpdateTask(ctx, completed.ID, "t1", store.TaskUpdate{Phase: store.PhaseDone}); err != nil {
			return err
		}

		if _, _, err := tx.InsertIteration(ctx, legacy); err != nil {
			return err
		}
		if _, err := tx.AddTasks(ctx, legacy.ID, []store.NewTask{
			{SourceKey: "l1", Spec: store.TaskSpec{Title: "L1"}, Approved: true},
			{SourceKey: "l2", Spec: store.TaskSpec{Title: "L2"}, Approved: true},
		}); err != nil {
			return err
		}
		if err := tx.UpdateTask(ctx, legacy.ID, "t1", store.TaskUpdate{Phase: store.PhaseDone}); err != nil {
			return err
		}
		return tx.InsertRun(ctx, store.Run{
			ID:        "run-legacy-1",
			IID:       legacy.ID,
			Task:      "t1",
			Role:      store.RoleWork,
			TopicKey:  "iter:it-legacy:t1:work",
			TopicID:   "tp-legacy-top",
			State:     store.RunCollected,
			StartedAt: 1000,
			EndedAt:   2000,
		})
	}); err != nil {
		t.Fatalf("seed: %v", err)
	}

	r.gw.mu.Lock()
	r.gw.topics["tp-done-main"] = &fakeTopic{id: "tp-done-main", key: mainTopicKey(completed.ID), role: sdk.ManagedTopicRolePrimary}
	r.gw.topics["tp-legacy-top"] = &fakeTopic{id: "tp-legacy-top", key: "iter:it-legacy:t1:work", role: sdk.ManagedTopicRoleWork}
	r.gw.mu.Unlock()

	r.eng.WakeAll()

	waitUntil(t, "completed & legacy iterations synced on WakeAll", func() bool {
		r.gw.mu.Lock()
		defer r.gw.mu.Unlock()
		d := r.gw.topics["tp-done-main"]
		l := r.gw.topics["tp-legacy-top"]
		return d != nil && d.status != nil && d.status.Text.Default() == "0/1" &&
			l != nil && l.status != nil && l.status.Text.Default() == "1/1"
	})

	// Check tooltips have localized Completed / Paused labels
	r.gw.mu.Lock()
	doneTip := r.gw.topics["tp-done-main"].status.Tooltip
	legacyTip := r.gw.topics["tp-legacy-top"].status.Tooltip
	r.gw.mu.Unlock()
	if doneTip == nil || !strings.Contains(doneTip.Resolve("en"), "State: Completed") || !strings.Contains(doneTip.Resolve("zh-CN"), "状态：已完成") {
		t.Fatalf("unexpected completed tooltip: %+v", doneTip)
	}
	if legacyTip == nil || !strings.Contains(legacyTip.Resolve("en"), "State: Paused") || !strings.Contains(legacyTip.Resolve("zh-CN"), "状态：已暂停") {
		t.Fatalf("unexpected legacy tooltip: %+v", legacyTip)
	}
}
