package store_test

import (
	"context"
	"testing"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func TestResolveSyncAndClearIterationGrantID(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)

	_, err := st.CreateIteration(ctx, domain.Iteration{
		ID:     "iter-g1",
		Title:  "Grant Resolution Test",
		Status: domain.IterationRunning,
	}, "test", "ev-create-g1")
	if err != nil {
		t.Fatalf("CreateIteration: %v", err)
	}
	_, err = st.SaveDispatchConfig(ctx, store.DispatchConfig{
		IterationID: "iter-g1",
		Host:        "local",
		Cwd:         "/tmp/work",
		GrantID:     "",
		ScopeID:     "",
		Purpose:     "work",
	})
	if err != nil {
		t.Fatalf("SaveDispatchConfig: %v", err)
	}
	_, err = st.UpsertManagerConfig(ctx, store.ManagerConfig{
		IterationID: "iter-g1",
		Cwd:         "/tmp/work",
		GrantID:     "",
		ScopeID:     "",
	})
	if err != nil {
		t.Fatalf("UpsertManagerConfig: %v", err)
	}
	_, err = st.UpsertLandingConfig(ctx, store.LandingConfig{
		IterationID: "iter-g1",
		Host:        "local",
		RepoRoot:    "/tmp/work",
		TargetRef:   "main",
		GrantID:     "",
	})
	if err != nil {
		t.Fatalf("UpsertLandingConfig: %v", err)
	}

	// Sync writes grant_id across all three tables and populates empty scope_id.
	if err := st.SyncIterationGrantID(ctx, "iter-g1", "grant-1", "iter-g1"); err != nil {
		t.Fatalf("SyncIterationGrantID: %v", err)
	}
	dcfg, ok, err := st.GetDispatchConfig(ctx, "iter-g1")
	if err != nil || !ok || dcfg.GrantID != "grant-1" || dcfg.ScopeID != "iter-g1" {
		t.Fatalf("dispatch config after sync = (%+v, %v, %v)", dcfg, ok, err)
	}
	mcfg, ok, err := st.GetManagerConfig(ctx, "iter-g1")
	if err != nil || !ok || mcfg.GrantID != "grant-1" || mcfg.ScopeID != "iter-g1" {
		t.Fatalf("manager config after sync = (%+v, %v, %v)", mcfg, ok, err)
	}
	lcfg, err := st.GetLandingConfig(ctx, "iter-g1")
	if err != nil || lcfg.GrantID != "grant-1" {
		t.Fatalf("landing config after sync = (%+v, %v)", lcfg, err)
	}

	// ResolveIterationGrant prefers override > dispatch.
	res := st.ResolveIterationGrant(ctx, "iter-g1", "", "", "work")
	if res.GrantID != "grant-1" || res.ScopeID != "iter-g1" {
		t.Fatalf("ResolveIterationGrant = %+v", res)
	}
	override := st.ResolveIterationGrant(ctx, "iter-g1", "grant-override", "", "work")
	if override.GrantID != "grant-override" || override.ScopeID != "iter-g1" {
		t.Fatalf("ResolveIterationGrant override = %+v", override)
	}

	// Out-of-order revoke for an older grant must NOT clear grant-1.
	affected, err := st.ClearIterationGrantID(ctx, "iter-g1", "grant-old")
	if err != nil {
		t.Fatalf("ClearIterationGrantID(old): %v", err)
	}
	if len(affected) != 0 {
		t.Fatalf("expected 0 affected for mismatched grant, got %v", affected)
	}
	if got := st.ResolveIterationGrant(ctx, "iter-g1", "", "", "work").GrantID; got != "grant-1" {
		t.Fatalf("expected grant-1 preserved, got %q", got)
	}

	// Matching revoke clears all three tables.
	affected, err = st.ClearIterationGrantID(ctx, "iter-g1", "grant-1")
	if err != nil {
		t.Fatalf("ClearIterationGrantID(grant-1): %v", err)
	}
	if len(affected) != 1 || affected[0] != "iter-g1" {
		t.Fatalf("expected affected=[iter-g1], got %v", affected)
	}
	if got := st.ResolveIterationGrant(ctx, "iter-g1", "", "", "work").GrantID; got != "" {
		t.Fatalf("expected empty grant after clear, got %q", got)
	}
	if lcfg, err := st.GetLandingConfig(ctx, "iter-g1"); err != nil || lcfg.GrantID != "" {
		t.Fatalf("expected landing grant cleared, got (%+v, %v)", lcfg, err)
	}

	// Sync again, then clear by grantID alone (empty iterationID) across tables.
	if err := st.SyncIterationGrantID(ctx, "iter-g1", "grant-2", "iter-g1"); err != nil {
		t.Fatalf("SyncIterationGrantID(grant-2): %v", err)
	}
	affected, err = st.ClearIterationGrantID(ctx, "", "grant-2")
	if err != nil {
		t.Fatalf("ClearIterationGrantID(by grantID): %v", err)
	}
	if len(affected) != 1 || affected[0] != "iter-g1" {
		t.Fatalf("expected affected=[iter-g1], got %v", affected)
	}
	if got := st.ResolveIterationGrant(ctx, "iter-g1", "", "", "work").GrantID; got != "" {
		t.Fatalf("expected empty grant after cross-table clear, got %q", got)
	}
}
