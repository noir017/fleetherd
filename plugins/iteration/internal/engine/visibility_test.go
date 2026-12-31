package engine

import (
	"context"
	"encoding/json"
	"testing"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func TestStepTopicVisibilities_RolesReopenAndMainTopic(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()

	// Seed an iteration with a persistent main topic and a task.
	it := store.Iteration{
		ID:          "it-vis",
		CreateKey:   "ck-vis",
		State:       store.StatePaused,
		MainTopicID: "tp-main",
		Config: store.Config{
			Title:     "Visibility Test Iter",
			Workspace: WorkspaceWorktree,
			Host:      "local",
			Root:      r.root,
		},
		CreatedAt: 1000,
		UpdatedAt: 1000,
	}
	var t1ID, t2ID string
	if err := r.st.Tx(ctx, func(tx *store.Tx) error {
		if _, _, err := tx.InsertIteration(ctx, it); err != nil {
			return err
		}
		added, err := tx.AddTasks(ctx, it.ID, []store.NewTask{
			{SourceKey: "k1", Spec: store.TaskSpec{Title: "Implement auth"}, Approved: false},
			{SourceKey: "k2", Spec: store.TaskSpec{Title: "Active task"}, Approved: false},
		})
		if err != nil {
			return err
		}
		t1ID, t2ID = added[0].ID, added[1].ID
		return nil
	}); err != nil {
		t.Fatalf("seed iteration/task: %v", err)
	}

	// Register topics on fakeGateway.
	r.gw.mu.Lock()
	for _, entry := range []struct {
		id   string
		key  string
		role sdk.ManagedTopicRole
	}{
		{"tp-main", mainTopicKey(it.ID), sdk.ManagedTopicRolePrimary},
		{"tp-work", "iter:it-vis:t1:work", sdk.ManagedTopicRoleWork},
		{"tp-review", "iter:it-vis:t1:review", sdk.ManagedTopicRoleWork},
		{"tp-mgr", "iter:it-vis:manager:run-m1", sdk.ManagedTopicRoleWork},
		{"tp-land", "iter:it-vis:t1:landing", sdk.ManagedTopicRoleWork},
		{"tp-active", "iter:it-vis:t1:work-active", sdk.ManagedTopicRoleWork},
	} {
		r.gw.topics[entry.id] = &fakeTopic{
			id:         entry.id,
			key:        entry.key,
			role:       entry.role,
			scopeID:    it.ID,
			visibility: sdk.TopicVisibilityVisible,
		}
		r.gw.byKey[entry.key] = entry.id
	}
	r.gw.mu.Unlock()

	// Seed runs: finished work, finished review, finished temp manager, finished landing,
	// active work, and a run on main topic (must NOT be collapsed).
	seedRuns := []store.Run{
		{ID: "run-main", IID: it.ID, Role: store.RoleManager, TopicKey: mainTopicKey(it.ID), TopicID: "tp-main", State: store.RunCollected, StartedAt: 100, EndedAt: 200},
		{ID: "run-w1", IID: it.ID, Task: t1ID, Role: store.RoleWork, TopicKey: "iter:it-vis:t1:work", TopicID: "tp-work", State: store.RunCollected, StartedAt: 100, EndedAt: 300},
		{ID: "run-r1", IID: it.ID, Task: t1ID, Role: store.RoleReview, TopicKey: "iter:it-vis:t1:review", TopicID: "tp-review", State: store.RunCollected, StartedAt: 310, EndedAt: 400},
		{ID: "run-m1", IID: it.ID, Role: store.RoleManager, TopicKey: "iter:it-vis:manager:run-m1", TopicID: "tp-mgr", State: store.RunCollected, Input: store.RunInput{Purpose: "periodic"}, StartedAt: 410, EndedAt: 500},
		{ID: "run-l1", IID: it.ID, Task: t1ID, Role: store.RoleLanding, TopicKey: "iter:it-vis:t1:landing", TopicID: "tp-land", State: store.RunCollected, StartedAt: 510, EndedAt: 600},
		{ID: "run-a1", IID: it.ID, Task: t2ID, Role: store.RoleWork, TopicKey: "iter:it-vis:t2:work", TopicID: "tp-active", State: store.RunWorking, StartedAt: 610, EndedAt: 0},
	}
	if err := r.st.Tx(ctx, func(tx *store.Tx) error {
		for _, run := range seedRuns {
			if err := tx.InsertRun(ctx, run); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatalf("seed runs: %v", err)
	}

	if err := r.eng.stepTopicVisibilities(ctx, it); err != nil {
		t.Fatalf("stepTopicVisibilities: %v", err)
	}
	waitUntil(t, "finished topics collapsed", func() bool {
		r.gw.mu.Lock()
		defer r.gw.mu.Unlock()
		return r.gw.topics["tp-work"].visibility == sdk.TopicVisibilityCollapsed &&
			r.gw.topics["tp-review"].visibility == sdk.TopicVisibilityCollapsed &&
			r.gw.topics["tp-mgr"].visibility == sdk.TopicVisibilityCollapsed &&
			r.gw.topics["tp-land"].visibility == sdk.TopicVisibilityCollapsed
	})

	r.gw.mu.Lock()
	if r.gw.topics["tp-main"].visibility != sdk.TopicVisibilityVisible {
		t.Fatalf("main topic should stay visible, got %q", r.gw.topics["tp-main"].visibility)
	}
	if r.gw.topics["tp-active"].visibility != sdk.TopicVisibilityVisible {
		t.Fatalf("active topic should stay visible, got %q", r.gw.topics["tp-active"].visibility)
	}
	wFin := r.gw.topics["tp-work"].finished
	rFin := r.gw.topics["tp-review"].finished
	mFin := r.gw.topics["tp-mgr"].finished
	lFin := r.gw.topics["tp-land"].finished
	r.gw.mu.Unlock()

	wantTitle := t1ID + " Implement auth"
	if wFin == nil || wFin.Badge != store.RoleWork || wFin.Title != wantTitle || wFin.FinishedAt != 300 {
		t.Fatalf("unexpected work finished summary: %+v", wFin)
	}
	if rFin == nil || rFin.Badge != store.RoleReview || rFin.Title != wantTitle || rFin.FinishedAt != 400 {
		t.Fatalf("unexpected review finished summary: %+v", rFin)
	}
	if mFin == nil || mFin.Badge != store.RoleManager || mFin.Title != "Visibility Test Iter · periodic" || mFin.FinishedAt != 500 {
		t.Fatalf("unexpected manager finished summary: %+v", mFin)
	}
	if lFin == nil || lFin.Badge != store.RoleLanding || lFin.Title != wantTitle || lFin.FinishedAt != 600 {
		t.Fatalf("unexpected landing finished summary: %+v", lFin)
	}

	// Rework: a second active run opens on tp-work -> must restore visibility to visible!
	if err := r.st.Tx(ctx, func(tx *store.Tx) error {
		return tx.InsertRun(ctx, store.Run{
			ID: "run-w2", IID: it.ID, Task: t1ID, Role: store.RoleWork,
			TopicKey: "iter:it-vis:t1:work", TopicID: "tp-work",
			State: store.RunWorking, StartedAt: 700, EndedAt: 0,
		})
	}); err != nil {
		t.Fatalf("seed rework run: %v", err)
	}
	if err := r.eng.stepTopicVisibilities(ctx, it); err != nil {
		t.Fatalf("stepTopicVisibilities rework: %v", err)
	}
	waitUntil(t, "rework topic restored to visible", func() bool {
		r.gw.mu.Lock()
		defer r.gw.mu.Unlock()
		return r.gw.topics["tp-work"].visibility == sdk.TopicVisibilityVisible &&
			r.gw.topics["tp-work"].finished == nil
	})

	// Finish the rework run -> collapses again with updated FinishedAt!
	if err := r.st.Tx(ctx, func(tx *store.Tx) error {
		return tx.SaveRun(ctx, store.Run{
			ID: "run-w2", IID: it.ID, Task: t1ID, Role: store.RoleWork,
			TopicKey: "iter:it-vis:t1:work", TopicID: "tp-work",
			State: store.RunCollected, StartedAt: 700, EndedAt: 900,
		}, store.RunWorking)
	}); err != nil {
		t.Fatalf("finish rework run: %v", err)
	}
	if err := r.eng.stepTopicVisibilities(ctx, it); err != nil {
		t.Fatalf("stepTopicVisibilities rework finish: %v", err)
	}
	waitUntil(t, "rework topic collapsed again", func() bool {
		r.gw.mu.Lock()
		defer r.gw.mu.Unlock()
		return r.gw.topics["tp-work"].visibility == sdk.TopicVisibilityCollapsed &&
			r.gw.topics["tp-work"].finished != nil &&
			r.gw.topics["tp-work"].finished.FinishedAt == 900
	})
}

func TestStepTopicVisibilities_PermanentRefusalDoesNotLoop(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()

	it := store.Iteration{
		ID:        "it-refuse",
		CreateKey: "ck-refuse",
		State:     store.StateCompleted,
		Config:    store.Config{Title: "Refuse Iter", Workspace: WorkspaceWorktree, Host: "local", Root: r.root},
		CreatedAt: 1000,
		UpdatedAt: 1000,
	}
	if err := r.st.Tx(ctx, func(tx *store.Tx) error {
		if _, _, err := tx.InsertIteration(ctx, it); err != nil {
			return err
		}
		return tx.InsertRun(ctx, store.Run{
			ID: "run-f1", IID: it.ID, Role: store.RoleWork,
			TopicKey: "iter:it-refuse:t1:work", TopicID: "tp-failed",
			State: store.RunFailed, StartedAt: 100, EndedAt: 200,
		})
	}); err != nil {
		t.Fatalf("seed: %v", err)
	}

	calls := 0
	r.gw.mu.Lock()
	r.gw.topics["tp-failed"] = &fakeTopic{
		id: "tp-failed", key: "iter:it-refuse:t1:work", role: sdk.ManagedTopicRoleWork, visibility: sdk.TopicVisibilityVisible,
	}
	r.gw.visErr = func(p sdk.SetTopicVisibilityParams) error {
		calls++
		return sdk.NewRPCError(sdk.ErrCodeInvalidParams, "cannot collapse failed topic", json.RawMessage(`{"reason":"topic_failed"}`))
	}
	r.gw.mu.Unlock()

	if err := r.eng.stepTopicVisibilities(ctx, it); err != nil {
		t.Fatalf("step 1: %v", err)
	}
	waitUntil(t, "permanent refusal recorded in visSync", func() bool {
		r.eng.mu.Lock()
		defer r.eng.mu.Unlock()
		return r.eng.visSync["tp-failed"] != ""
	})
	// Second pass should be a no-op (already recorded in visSync).
	if err := r.eng.stepTopicVisibilities(ctx, it); err != nil {
		t.Fatalf("step 2: %v", err)
	}
	r.gw.mu.Lock()
	gotCalls := calls
	r.gw.mu.Unlock()
	if gotCalls != 1 {
		t.Fatalf("expected 1 SetTopicVisibility attempt on permanent refusal, got %d", gotCalls)
	}
}
