package app

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/verification"
)

func TestC4aManifestDeclaresVerificationTool(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "fleetherd-gateway-plugin.json"))
	if err != nil {
		t.Fatalf("read manifest: %v", err)
	}
	var manifest struct {
		Contributes struct {
			SessionActions []struct {
				ID string `json:"id"`
			} `json:"sessionActions"`
			Tools []struct {
				Name   string `json:"name"`
				Action string `json:"action"`
				Scope  string `json:"scope"`
			} `json:"tools"`
		} `json:"contributes"`
	}
	if err := json.Unmarshal(raw, &manifest); err != nil {
		t.Fatalf("parse manifest: %v", err)
	}
	foundAction := false
	for _, a := range manifest.Contributes.SessionActions {
		if a.ID == verification.SubmitVerificationActionID {
			foundAction = true
		}
	}
	if !foundAction {
		t.Fatalf("manifest missing sessionAction %q", verification.SubmitVerificationActionID)
	}
	foundTool := false
	for _, tool := range manifest.Contributes.Tools {
		if tool.Name == verification.SubmitVerificationToolName {
			foundTool = true
			if tool.Action != verification.SubmitVerificationActionID || tool.Scope != "bound" {
				t.Fatalf("submit_verification tool = %+v, want action=%s scope=bound", tool, verification.SubmitVerificationActionID)
			}
		}
	}
	if !foundTool {
		t.Fatalf("manifest missing tool %q", verification.SubmitVerificationToolName)
	}
}

func TestC4aAppRPCFlow(t *testing.T) {
	ctx := context.Background()
	a := New(Options{DataDirOverride: t.TempDir()})
	if err := a.initStorage(ctx, a.opts.DataDirOverride); err != nil {
		t.Fatalf("initStorage: %v", err)
	}
	t.Cleanup(func() { _ = a.closeStorage() })

	st, _ := a.Store()
	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID:               "iter-rpc",
		Title:            "RPC Verification Test",
		Status:           domain.IterationRunning,
		VerificationMode: domain.VerifyAll,
	}, "evt-rpc-1", "human:alice"); err != nil {
		t.Fatalf("create iteration: %v", err)
	}
	if _, _, err := st.CreateTask(ctx, domain.Task{
		IterationID: "iter-rpc",
		ID:          "T1",
		Title:       "Task 1",
		Kind:        domain.TaskKindComplete,
		Source:      domain.SourceManual,
		Status:      domain.TaskRunning,
	}, "evt-rpc-t1", "human:alice"); err != nil {
		t.Fatalf("create task: %v", err)
	}

	reg := NewRegistry()
	registerModules(reg, a)
	handlers := reg.Handlers()

	// 1. Set policy to on_demand with allowManagerDecide=true.
	if _, err := handlers["iteration.verification.policy.set"](ctx, json.RawMessage(`{
		"iterationId":"iter-rpc",
		"mode":"on_demand",
		"allowManagerDecide":true,
		"unifiedRequirements":"Must pass vet",
		"actor":"human:alice"
	}`)); err != nil {
		t.Fatalf("policy.set: %v", err)
	}

	// 2. Manager decides waive -> human overrides to require -> evaluate returns require.
	if _, err := handlers["iteration.verification.override.manager"](ctx, json.RawMessage(`{
		"iterationId":"iter-rpc",
		"taskId":"T1",
		"decision":"waive",
		"reason":"trivial",
		"actor":"manager:m1"
	}`)); err != nil {
		t.Fatalf("override.manager: %v", err)
	}
	if _, err := handlers["iteration.verification.override.human"](ctx, json.RawMessage(`{
		"iterationId":"iter-rpc",
		"taskId":"T1",
		"decision":"require",
		"reason":"must check",
		"actor":"human:alice"
	}`)); err != nil {
		t.Fatalf("override.human: %v", err)
	}
	evalAny, err := handlers["iteration.verification.evaluate"](ctx, json.RawMessage(`{
		"iterationId":"iter-rpc",
		"taskId":"T1"
	}`))
	if err != nil {
		t.Fatalf("evaluate: %v", err)
	}
	eval := evalAny.(verification.PolicyEvaluation)
	if eval.Action != verification.ActionRequire || !eval.HumanOverrodeManager {
		t.Fatalf("evaluate = %+v, want require with humanOverrodeManager=true", eval)
	}

	// 3. Unbound session call to reviewer.submit_verdict returns PermissionDenied.
	callRaw, _ := json.Marshal(gatewayplugin.SessionCallRequest{
		Action: verification.SubmitVerificationActionID,
		Params: json.RawMessage(`{"verdict":"pass","summary":"ok"}`),
		Context: gatewayplugin.SessionActionContext{
			Conversation: "unbound-topic",
			Agent:        "reviewer-a",
		},
	})
	if _, err := handlers[gatewayplugin.MethodSessionsCall](ctx, callRaw); err == nil {
		t.Fatalf("expected error for unbound reviewer.submit_verdict call")
	}
}
