package app

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/runprofile"
)

func TestC7bModuleRPCsEndToEnd(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 7, 2, 10, 0, 0, 0, time.UTC)
	a := New(Options{Now: func() time.Time { return now }})
	if err := a.initStorage(ctx, t.TempDir()); err != nil {
		t.Fatalf("initStorage: %v", err)
	}
	t.Cleanup(func() { _ = a.closeStorage() })

	// 1. iteration.profile.presets returns all 4 presets.
	presetsRaw, err := a.handleProfilePresets(ctx, nil)
	if err != nil {
		t.Fatalf("handleProfilePresets: %v", err)
	}
	b, _ := json.Marshal(presetsRaw)
	var presetsResp struct {
		Presets []runprofile.PresetTemplate `json:"presets"`
	}
	if err := json.Unmarshal(b, &presetsResp); err != nil || len(presetsResp.Presets) != 4 {
		t.Fatalf("expected 4 presets, got %d err=%v", len(presetsResp.Presets), err)
	}

	// 2. Seed a draft iteration without manager -> goal preset fails validate-start, checklist succeeds.
	st, err := a.Store()
	if err != nil {
		t.Fatalf("Store: %v", err)
	}
	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID:               "iter-rpc",
		Title:            "RPC Test",
		Direction:        "ship feature",
		Status:           domain.IterationDraft,
		MaxConcurrency:   1,
		VerificationMode: domain.VerifyNone,
	}, "ev-create-iter-rpc", "human:alice"); err != nil {
		t.Fatalf("CreateIteration: %v", err)
	}
	if err := st.SaveRoleCandidates(ctx, "iter-rpc", []domain.RoleCandidate{
		{Role: domain.RoleWorker, Ordinal: 1, AgentID: "worker-a"},
	}); err != nil {
		t.Fatalf("SaveRoleCandidates: %v", err)
	}

	if _, err := a.handleProfileApplyPreset(ctx, json.RawMessage(`{"iterationId":"iter-rpc","presetId":"goal"}`)); err != nil {
		t.Fatalf("apply-preset goal: %v", err)
	}
	valRaw, err := a.handleProfileValidateStart(ctx, json.RawMessage(`{"iterationId":"iter-rpc"}`))
	if err != nil {
		t.Fatalf("validate-start: %v", err)
	}
	val := valRaw.(runprofile.StartValidationResult)
	if val.Valid || !val.ManagerRequirement.Required {
		t.Fatalf("expected invalid without manager for goal preset, got %+v", val)
	}

	// Switch to checklist -> validate-start passes and start completes cleanly with 0 tasks.
	if _, err := a.handleProfileApplyPreset(ctx, json.RawMessage(`{"iterationId":"iter-rpc","presetId":"checklist"}`)); err != nil {
		t.Fatalf("apply-preset checklist: %v", err)
	}
	startRaw, err := a.handleProfileStart(ctx, json.RawMessage(`{"iterationId":"iter-rpc","actor":"human:alice"}`))
	if err != nil {
		t.Fatalf("profile.start: %v", err)
	}
	startRes := startRaw.(runprofile.StartResult)
	if startRes.Status != domain.IterationCompleted || startRes.Evaluation == nil || startRes.Evaluation.Summary == nil {
		t.Fatalf("expected completed empty checklist with summary, got %+v", startRes)
	}

	sumRaw, err := a.handleProfileSummary(ctx, json.RawMessage(`{"iterationId":"iter-rpc"}`))
	if err != nil {
		t.Fatalf("profile.summary: %v", err)
	}
	sumMap := sumRaw.(map[string]any)
	if sumMap["active"] == nil {
		t.Fatalf("expected active completion summary, got %+v", sumMap)
	}
}
