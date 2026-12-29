package app

import (
	"context"
	"encoding/json"
	"reflect"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func TestR3ReauthorizeFromGrantsAndDecisions(t *testing.T) {
	ctx := context.Background()
	a, reg := newTestViewApp(t)

	grantSeq := 0
	revoked := false
	var lastGrantReq gatewayplugin.RequestScopeGrantParams

	a.setService(d1bScopeGrantOverrideKey, d1bScopeGrantFn(func(_ context.Context, p gatewayplugin.RequestScopeGrantParams) (gatewayplugin.RequestScopeGrantResult, error) {
		grantSeq++
		revoked = false
		lastGrantReq = p
		return gatewayplugin.RequestScopeGrantResult{
			Grant: gatewayplugin.ScopeGrant{
				GrantID: "grant-r3-" + string(rune('0'+grantSeq)),
				ScopeID: p.ScopeID,
				Host:    p.Host,
				Roots:   p.Roots,
				Agents:  p.Agents,
			},
		}, nil
	}))
	a.setService(d2cScopeListerKey, d2cScopeGrantsLister(func(_ context.Context, p gatewayplugin.ListScopeGrantsParams) (gatewayplugin.ListScopeGrantsResult, error) {
		revAt := int64(0)
		if revoked {
			revAt = 12345
		}
		return gatewayplugin.ListScopeGrantsResult{
			Grants: []gatewayplugin.ScopeGrant{{
				GrantID:   "grant-r3-" + string(rune('0'+grantSeq)),
				ScopeID:   p.ScopeID,
				Host:      "local",
				RevokedAt: revAt,
			}},
		}, nil
	}))
	a.setService(d2cScopeRevokerKey, d2cScopeGrantRevoker(func(_ context.Context, p gatewayplugin.RevokeScopeGrantParams) (gatewayplugin.RevokeScopeGrantResult, error) {
		revoked = true
		return gatewayplugin.RevokeScopeGrantResult{GrantID: p.GrantID, Revoked: true}, nil
	}))

	draft := d2aCreateDraftInput{
		d1bCreateDraftInput: d1bCreateDraftInput{
			Title:            "Reauth Flow",
			Host:             "local",
			Directory:        "/tmp/r3-reauth",
			WorkspaceMode:    d1bWorkspaceWorktree,
			TargetBranch:     "main",
			VerificationMode: "none",
			ChecklistText:    "T1: work\n",
			Roles: d1bRolesInput{
				Worker: []d1bRoleCandidateInput{{AgentID: "worker-a"}},
			},
			Commands: d1bCommandsInput{
				Check: []string{"echo ok"},
			},
		},
	}
	raw, _ := json.Marshal(draft)
	startRes, err := callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-1",
		View:     IterationsViewID,
		Method:   "ui.create.start",
		Params:   raw,
		Context:  d1bHumanCtx("tok-1"),
	})
	if err != nil {
		t.Fatalf("start failed: %v", err)
	}
	iterID := startRes.(map[string]any)["iterationId"].(string)
	firstGrantID := startRes.(map[string]any)["grantId"].(string)

	// Revoke grant and clear stored grant ID (as gateway.grants event handler does).
	revokeRaw, _ := json.Marshal(map[string]any{"iterationId": iterID, "grantId": firstGrantID})
	if _, err := callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-1",
		View:     IterationsViewID,
		Method:   "ui.iteration.grants.revoke-scope",
		Params:   revokeRaw,
		Context:  d1bHumanCtx(""),
	}); err != nil {
		t.Fatalf("revoke failed: %v", err)
	}
	st, _ := a.Store()
	_, _ = st.ClearIterationGrantID(ctx, iterID, firstGrantID)

	// Decisions list must surface grant_reauth for this iteration.
	decAny, err := callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-1",
		View:     IterationsViewID,
		Method:   "ui.decisions.list",
		Context:  d1bHumanCtx(""),
	})
	if err != nil {
		t.Fatalf("decisions.list failed: %v", err)
	}
	decItems := decAny.(map[string]any)["items"].([]store.PendingDecisionRow)
	foundReauth := false
	for _, it := range decItems {
		if it.Kind == "grant_reauth" && it.IterationID == iterID {
			foundReauth = true
		}
	}
	if !foundReauth {
		t.Fatalf("expected grant_reauth decision for %s, got %+v", iterID, decItems)
	}

	// One-click reauthorize restores grant with same commands and clears decision.
	reauthRaw, _ := json.Marshal(map[string]any{"iterationId": iterID})
	reauthAny, err := callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-1",
		View:     IterationsViewID,
		Method:   "ui.iteration.grants.reauthorize",
		Params:   reauthRaw,
		Context:  d1bHumanCtx("tok-2"),
	})
	if err != nil {
		t.Fatalf("reauthorize failed: %v", err)
	}
	newGrantID := reauthAny.(map[string]any)["grantId"].(string)
	if newGrantID == "" || newGrantID == firstGrantID {
		t.Fatalf("expected fresh grantId, got %q (first=%q)", newGrantID, firstGrantID)
	}
	if want := domain.StartupGrantPurposes(false, false); !reflect.DeepEqual(lastGrantReq.Purposes, want) {
		t.Fatalf("reauthorize purposes = %v, want %v", lastGrantReq.Purposes, want)
	}
	if lastGrantReq.Commands == nil || !reflect.DeepEqual(lastGrantReq.Commands.Check, []string{"echo ok"}) {
		t.Fatalf("expected reauthorize to preserve commands, got %+v", lastGrantReq.Commands)
	}

	// Decisions list must no longer include grant_reauth.
	decAfterAny, err := callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-1",
		View:     IterationsViewID,
		Method:   "ui.decisions.list",
		Context:  d1bHumanCtx(""),
	})
	if err != nil {
		t.Fatalf("decisions.list after reauth failed: %v", err)
	}
	for _, it := range decAfterAny.(map[string]any)["items"].([]store.PendingDecisionRow) {
		if it.Kind == "grant_reauth" && it.IterationID == iterID {
			t.Fatalf("expected grant_reauth decision cleared after reauthorize")
		}
	}

	// A reviewer added later is covered too, under the purpose review sessions are opened with.
	reviewed := domain.RoleCandidate{Role: domain.RoleReviewer, AgentID: "worker-a"}
	if err := st.SaveRoleCandidates(ctx, iterID, []domain.RoleCandidate{reviewed}); err != nil {
		t.Fatalf("save reviewer: %v", err)
	}
	withReview, err := a.buildReauthorizeGrantParams(ctx, st, iterID, "tok-3")
	if err != nil {
		t.Fatalf("build params: %v", err)
	}
	if want := domain.StartupGrantPurposes(true, false); !reflect.DeepEqual(withReview.Purposes, want) {
		t.Fatalf("reauthorize purposes with a reviewer = %v, want %v", withReview.Purposes, want)
	}
}
