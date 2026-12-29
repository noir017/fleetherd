package app

import (
	"bytes"
	"context"
	"encoding/json"
	"strings"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func TestF4bEarlyGrantBufferedAndReplayedWithoutNotFoundLog(t *testing.T) {
	a, _ := newTestViewApp(t)
	var logBuf bytes.Buffer
	a.logger = &logBuf
	ctx := context.Background()
	st, err := a.Store()
	if err != nil {
		t.Fatalf("Store: %v", err)
	}

	// 1. grant.approved arrives BEFORE iteration exists (startup race).
	evData, _ := json.Marshal(map[string]any{
		"grant": map[string]any{
			"grantId": "grant-early-1",
			"scopeId": "iter-early-1",
		},
	})
	handled, err := a.handleC3cGrantEvent(ctx, gatewayplugin.PluginEvent{
		Source: "gateway.grants",
		Object: "grant-early-1",
		Type:   "grant.approved",
		Data:   evData,
	})
	if err != nil || !handled {
		t.Fatalf("handleC3cGrantEvent = (%v, %v), want (true, nil)", handled, err)
	}
	if strings.Contains(logBuf.String(), "not found") {
		t.Fatalf("unexpected not-found log on early grant: %s", logBuf.String())
	}

	// 2. Iteration is created later + dispatch config saved with empty grantId.
	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID:     "iter-early-1",
		Title:  "Early Grant",
		Status: domain.IterationRunning,
	}, "test", "ev-early-1"); err != nil {
		t.Fatalf("CreateIteration: %v", err)
	}
	if _, err := st.SaveDispatchConfig(ctx, store.DispatchConfig{
		IterationID: "iter-early-1",
		Host:        "local",
		Cwd:         "/tmp/early",
		GrantID:     "",
		ScopeID:     "iter-early-1",
		Purpose:     "work",
	}); err != nil {
		t.Fatalf("SaveDispatchConfig: %v", err)
	}

	// 3. Replaying pending grant persists grant-early-1 to store.
	replayed := a.replayPendingGrantEvent(ctx, "iter-early-1", false)
	if replayed != "grant-early-1" {
		t.Fatalf("replayPendingGrantEvent = %q, want grant-early-1", replayed)
	}
	if got := st.ResolveIterationGrant(ctx, "iter-early-1", "", "", "work").GrantID; got != "grant-early-1" {
		t.Fatalf("resolved grantId = %q, want grant-early-1", got)
	}
}

func TestF4bGrantRevokedCancelsBufferedAndClearsPersisted(t *testing.T) {
	a, _ := newTestViewApp(t)
	ctx := context.Background()
	st, err := a.Store()
	if err != nil {
		t.Fatalf("Store: %v", err)
	}

	// Buffered early grant followed by revoke before iteration creation cancels the buffer.
	approveEv, _ := json.Marshal(map[string]any{
		"grant": map[string]any{"grantId": "grant-buf", "scopeId": "iter-buf"},
	})
	revokeEv, _ := json.Marshal(map[string]any{
		"grant": map[string]any{"grantId": "grant-buf", "scopeId": "iter-buf"},
	})
	_, _ = a.handleC3cGrantEvent(ctx, gatewayplugin.PluginEvent{
		Source: "gateway.grants", Object: "grant-buf", Type: "grant.approved", Data: approveEv,
	})
	_, _ = a.handleC3cGrantEvent(ctx, gatewayplugin.PluginEvent{
		Source: "gateway.grants", Object: "grant-buf", Type: "grant.revoked", Data: revokeEv,
	})
	if replayed := a.replayPendingGrantEvent(ctx, "iter-buf", false); replayed != "" {
		t.Fatalf("expected revoked buffered grant to be canceled, got %q", replayed)
	}

	// Persisted grant cleared on matching grant.revoked, preserved on mismatched revoke.
	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID: "iter-rev", Title: "Revoke Test", Status: domain.IterationRunning,
	}, "test", "ev-rev"); err != nil {
		t.Fatalf("CreateIteration: %v", err)
	}
	if _, err := st.SaveDispatchConfig(ctx, store.DispatchConfig{
		IterationID: "iter-rev", Host: "local", Cwd: "/tmp/rev", GrantID: "grant-v2", ScopeID: "iter-rev", Purpose: "work",
	}); err != nil {
		t.Fatalf("SaveDispatchConfig: %v", err)
	}

	staleRevoke, _ := json.Marshal(map[string]any{
		"grant": map[string]any{"grantId": "grant-v1", "scopeId": "iter-rev"},
	})
	_, _ = a.handleC3cGrantEvent(ctx, gatewayplugin.PluginEvent{
		Source: "gateway.grants", Object: "grant-v1", Type: "grant.revoked", Data: staleRevoke,
	})
	if got := st.ResolveIterationGrant(ctx, "iter-rev", "", "", "work").GrantID; got != "grant-v2" {
		t.Fatalf("stale revoke must not clear grant-v2, got %q", got)
	}

	matchRevoke, _ := json.Marshal(map[string]any{
		"grant": map[string]any{"grantId": "grant-v2", "scopeId": "iter-rev"},
	})
	_, _ = a.handleC3cGrantEvent(ctx, gatewayplugin.PluginEvent{
		Source: "gateway.grants", Object: "grant-v2", Type: "grant.revoked", Data: matchRevoke,
	})
	if got := st.ResolveIterationGrant(ctx, "iter-rev", "", "", "work").GrantID; got != "" {
		t.Fatalf("matching revoke should clear grant-v2, got %q", got)
	}
}

func TestF4bCheckIterationScopeGrantAndBoardNotice(t *testing.T) {
	a, reg := newTestViewApp(t)
	ctx := context.Background()
	st, err := a.Store()
	if err != nil {
		t.Fatalf("Store: %v", err)
	}

	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID: "iter-gate", Title: "Gate & Notice", Status: domain.IterationRunning,
	}, "test", "ev-gate"); err != nil {
		t.Fatalf("CreateIteration: %v", err)
	}
	if _, err := st.SaveDispatchConfig(ctx, store.DispatchConfig{
		IterationID: "iter-gate", Host: "local", Cwd: "/tmp/gate", GrantID: "", ScopeID: "iter-gate", Purpose: "work",
	}); err != nil {
		t.Fatalf("SaveDispatchConfig: %v", err)
	}

	// Missing grant -> checkIterationScopeGrant returns scope_grant_missing, board shows waiting_for_grant.
	_, denyCode, ok := a.checkIterationScopeGrant(ctx, st, "iter-gate")
	if ok || denyCode != "scope_grant_missing" {
		t.Fatalf("checkIterationScopeGrant(missing) = (%q, %v), want (scope_grant_missing, false)", denyCode, ok)
	}
	board := mustCallViewJSON(t, reg, "ui.iteration.board", map[string]any{"iterationId": "iter-gate"})
	limits, _ := board["limits"].([]any)
	foundWaiting := false
	for _, raw := range limits {
		m, _ := raw.(map[string]any)
		if m["kind"] == "waiting_for_grant" && m["reason"] == "missing" {
			foundWaiting = true
		}
	}
	if !foundWaiting {
		t.Fatalf("expected waiting_for_grant(missing) in board limits, got %+v", limits)
	}

	// Simulate gateway reporting a revoked grant -> returns scope_grant_revoked and board reason=revoked.
	mockGrants := []gatewayplugin.ScopeGrant{
		{GrantID: "grant-revoked-1", ScopeID: "iter-gate", RevokedAt: 12345},
	}
	a.setService(d2cScopeListerKey, d2cScopeGrantsLister(func(_ context.Context, _ gatewayplugin.ListScopeGrantsParams) (gatewayplugin.ListScopeGrantsResult, error) {
		return gatewayplugin.ListScopeGrantsResult{Grants: mockGrants}, nil
	}))
	a.setService(c3cScopeGetterKey, c3cScopeGrantGetter(func(_ context.Context, p gatewayplugin.GetScopeGrantParams) (gatewayplugin.GetScopeGrantResult, error) {
		for _, g := range mockGrants {
			if g.GrantID == p.GrantID {
				return gatewayplugin.GetScopeGrantResult{Grant: g}, nil
			}
		}
		return gatewayplugin.GetScopeGrantResult{Grant: gatewayplugin.ScopeGrant{GrantID: p.GrantID, ScopeID: "iter-gate", RevokedAt: 12345}}, nil
	}))
	_, denyCode, ok = a.checkIterationScopeGrant(ctx, st, "iter-gate")
	if ok || denyCode != "scope_grant_revoked" {
		t.Fatalf("checkIterationScopeGrant(revoked) = (%q, %v), want (scope_grant_revoked, false)", denyCode, ok)
	}

	// Simulate gateway reporting a new active grant -> checkIterationScopeGrant self-heals & board clears notice.
	mockGrants = append(mockGrants, gatewayplugin.ScopeGrant{GrantID: "grant-active-2", ScopeID: "iter-gate", RevokedAt: 0})
	gid, denyCode, ok := a.checkIterationScopeGrant(ctx, st, "iter-gate")
	if !ok || denyCode != "" || gid != "grant-active-2" {
		t.Fatalf("checkIterationScopeGrant(active) = (%q, %q, %v), want (grant-active-2, '', true)", gid, denyCode, ok)
	}
	boardAfter := mustCallViewJSON(t, reg, "ui.iteration.board", map[string]any{"iterationId": "iter-gate"})
	limitsAfter, _ := boardAfter["limits"].([]any)
	for _, raw := range limitsAfter {
		m, _ := raw.(map[string]any)
		if m["kind"] == "waiting_for_grant" {
			t.Fatalf("unexpected waiting_for_grant after active grant: %+v", limitsAfter)
		}
	}
}
