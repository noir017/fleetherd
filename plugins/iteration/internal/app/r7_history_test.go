package app

import (
	"context"
	"encoding/json"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"
)

func TestR7HistoryManagerCallsZeroWhenManagerNeverCalled(t *testing.T) {
	a, reg := newTestViewApp(t)
	a.setService(d1bScopeGrantOverrideKey, d1bScopeGrantFn(func(_ context.Context, p gatewayplugin.RequestScopeGrantParams) (gatewayplugin.RequestScopeGrantResult, error) {
		return gatewayplugin.RequestScopeGrantResult{
			Grant: gatewayplugin.ScopeGrant{GrantID: "grant-r7-hist-" + p.ScopeID, ScopeID: p.ScopeID},
		}, nil
	}))

	dir := t.TempDir()
	startPayload, _ := json.Marshal(map[string]any{
		"template":      "checklist",
		"title":         "No Manager History Test",
		"host":          "local",
		"directory":     dir,
		"workspaceMode": "isolated",
		"roles": map[string]any{
			"worker":   []map[string]any{{"agentId": "codex"}},
			"reviewer": []map[string]any{{"agentId": "claude"}},
		},
		"checklistText": "- First task",
	})
	rawStart, err := callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-r7-hist",
		View:     IterationsViewID,
		Method:   "ui.create.start",
		Params:   startPayload,
		Context:  d1bHumanCtx("tok-hist-start"),
	})
	if err != nil {
		t.Fatalf("create.start failed: %v", err)
	}
	iterID := rawStart.(map[string]any)["iterationId"].(string)

	histParams, _ := json.Marshal(map[string]any{"iterationId": iterID})
	rawHist, err := callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-r7-hist",
		View:     IterationsViewID,
		Method:   "ui.iteration.history.list",
		Params:   histParams,
		Context:  d1bHumanCtx("tok-hist-list"),
	})
	if err != nil {
		t.Fatalf("history.list failed: %v", err)
	}
	histBytes, _ := json.Marshal(rawHist)
	var got struct {
		ManagerCalls []map[string]any `json:"managerCalls"`
	}
	if err := json.Unmarshal(histBytes, &got); err != nil {
		t.Fatalf("unmarshal history: %v", err)
	}
	if len(got.ManagerCalls) != 0 {
		t.Fatalf("expected 0 manager calls for checklist iteration without manager, got %d: %+v", len(got.ManagerCalls), got.ManagerCalls)
	}
}
