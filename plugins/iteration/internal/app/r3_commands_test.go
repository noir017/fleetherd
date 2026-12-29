package app

import (
	"context"
	"encoding/json"
	"reflect"
	"testing"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"
)

func TestR3CommandsSingleSourceOfTruthAndPersistence(t *testing.T) {
	ctx := context.Background()
	a, _ := newTestViewApp(t)

	var capturedGrant gatewayplugin.RequestScopeGrantParams
	a.setService(d1bScopeGrantOverrideKey, d1bScopeGrantFn(func(_ context.Context, p gatewayplugin.RequestScopeGrantParams) (gatewayplugin.RequestScopeGrantResult, error) {
		capturedGrant = p
		return gatewayplugin.RequestScopeGrantResult{
			Grant: gatewayplugin.ScopeGrant{
				GrantID: "grant-r3-cmds",
				ScopeID: p.ScopeID,
				Host:    p.Host,
				Roots:   p.Roots,
				Agents:  p.Agents,
			},
		}, nil
	}))

	draft := d2aCreateDraftInput{
		d1bCreateDraftInput: d1bCreateDraftInput{
			Title:         "Commands Persistence Check",
			Host:          "local",
			Directory:     "/tmp/r3-repo",
			WorkspaceMode: d1bWorkspaceWorktree,
			TargetBranch:  "main",
			VerificationMode: "none",
			ChecklistText: "T1: verify commands\n",
			Roles: d1bRolesInput{
				Worker: []d1bRoleCandidateInput{{AgentID: "worker-a"}},
			},
			Commands: d1bCommandsInput{
				Prepare: []string{"  echo prep  ", ""},
				Check:   []string{"echo check"},
				Post:    []string{"echo post"},
			},
		},
	}

	preview := d2aEvaluateCreateDraft(draft, time.Now())
	if !preview.Valid {
		t.Fatalf("expected valid preview, got issues=%+v", preview.Issues)
	}

	raw, _ := json.Marshal(draft)
	resAny, err := a.d2aHandleViewCreateStart(ctx, &gatewayplugin.ViewCallRequest{
		Params:  raw,
		Context: d1bHumanCtx("tok-1"),
	})
	if err != nil {
		t.Fatalf("start failed: %v", err)
	}
	iterID := resAny.(map[string]any)["iterationId"].(string)

	// 1) Grant commands must equal preview commands.
	if capturedGrant.Commands == nil {
		t.Fatalf("expected grant commands to be populated")
	}
	if !reflect.DeepEqual(capturedGrant.Commands.Prepare, preview.Summary.Commands.Prepare) ||
		!reflect.DeepEqual(capturedGrant.Commands.Check, preview.Summary.Commands.Check) ||
		!reflect.DeepEqual(capturedGrant.Commands.Post, preview.Summary.Commands.Post) {
		t.Fatalf("grant commands %+v != preview commands %+v", capturedGrant.Commands, preview.Summary.Commands)
	}

	// 2) Persisted landing_configs must equal preview commands.
	lMgr, err := a.LandingManager()
	if err != nil {
		t.Fatalf("LandingManager: %v", err)
	}
	lCfg, err := lMgr.GetConfig(ctx, iterID)
	if err != nil {
		t.Fatalf("GetConfig: %v", err)
	}
	if !reflect.DeepEqual(lCfg.PrepareCommands, preview.Summary.Commands.Prepare) ||
		!reflect.DeepEqual(lCfg.CheckCommands, preview.Summary.Commands.Check) ||
		!reflect.DeepEqual(lCfg.PostCommands, preview.Summary.Commands.Post) {
		t.Fatalf("landing_configs commands (%v, %v, %v) != preview (%+v)",
			lCfg.PrepareCommands, lCfg.CheckCommands, lCfg.PostCommands, preview.Summary.Commands)
	}

	// 3) settings.get must return commands.
	getRaw, _ := json.Marshal(map[string]any{"iterationId": iterID})
	gotAny, err := a.handleViewD2aSettingsGet(ctx, &gatewayplugin.ViewCallRequest{Params: getRaw})
	if err != nil {
		t.Fatalf("settings.get failed: %v", err)
	}
	gotMap := gotAny.(map[string]any)
	gotCmds, ok := gotMap["commands"].(d1bCommandsInput)
	if !ok {
		t.Fatalf("expected commands in settings.get response, got %T", gotMap["commands"])
	}
	if !reflect.DeepEqual(gotCmds, preview.Summary.Commands) {
		t.Fatalf("settings.get commands %+v != preview %+v", gotCmds, preview.Summary.Commands)
	}

	// 4) settings.save omitting commands must preserve existing commands without reauth.
	saveNoCmdsRaw, _ := json.Marshal(map[string]any{
		"iterationId":    iterID,
		"title":          "Commands Persistence Check Renamed",
		"host":           "local",
		"directory":      "/tmp/r3-repo",
		"workspaceMode":  d1bWorkspaceWorktree,
		"targetBranch":   "main",
		"verificationMode": "none",
		"maxConcurrency": 3,
		"roles": map[string]any{
			"worker": []map[string]any{{"agentId": "worker-a"}},
		},
	})
	saveResAny, err := a.handleViewD2aSettingsSave(ctx, &gatewayplugin.ViewCallRequest{
		Params:  saveNoCmdsRaw,
		Context: d1bHumanCtx(""),
	})
	if err != nil {
		t.Fatalf("settings.save (no commands) failed: %v", err)
	}
	if saveResAny.(map[string]any)["reauthorized"].(bool) {
		t.Fatalf("expected no reauth when commands omitted and scope unchanged")
	}
	lCfgAfter, err := lMgr.GetConfig(ctx, iterID)
	if err != nil {
		t.Fatalf("GetConfig after save: %v", err)
	}
	if !reflect.DeepEqual(lCfgAfter.CheckCommands, []string{"echo check"}) {
		t.Fatalf("expected check commands preserved, got %v", lCfgAfter.CheckCommands)
	}

	// 5) settings.save updating commands must trigger reauth and update landing_configs.
	saveNewCmdsRaw, _ := json.Marshal(map[string]any{
		"iterationId":   iterID,
		"title":         "Commands Persistence Check Renamed",
		"host":          "local",
		"directory":     "/tmp/r3-repo",
		"workspaceMode": d1bWorkspaceWorktree,
		"targetBranch":  "main",
		"verificationMode": "none",
		"roles": map[string]any{
			"worker": []map[string]any{{"agentId": "worker-a"}},
		},
		"commands": map[string]any{
			"prepare": []string{"echo prep2"},
			"check":   []string{"echo check2"},
			"post":    []string{"echo post2"},
		},
	})
	saveRes2Any, err := a.handleViewD2aSettingsSave(ctx, &gatewayplugin.ViewCallRequest{
		Params:  saveNewCmdsRaw,
		Context: d1bHumanCtx("tok-2"),
	})
	if err != nil {
		t.Fatalf("settings.save (updated commands) failed: %v", err)
	}
	if !saveRes2Any.(map[string]any)["reauthorized"].(bool) {
		t.Fatalf("expected reauth when commands changed")
	}
	lCfgUpdated, err := lMgr.GetConfig(ctx, iterID)
	if err != nil {
		t.Fatalf("GetConfig after update: %v", err)
	}
	if !reflect.DeepEqual(lCfgUpdated.PrepareCommands, []string{"echo prep2"}) ||
		!reflect.DeepEqual(lCfgUpdated.CheckCommands, []string{"echo check2"}) ||
		!reflect.DeepEqual(lCfgUpdated.PostCommands, []string{"echo post2"}) {
		t.Fatalf("expected updated landing commands, got %+v", lCfgUpdated)
	}
}
