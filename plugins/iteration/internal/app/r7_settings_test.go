package app

import (
	"context"
	"encoding/json"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"
)

func TestR7PostStartSettingsVerifyAcceptAndCommands(t *testing.T) {
	a, reg := newTestViewApp(t)
	var grantParams []gatewayplugin.RequestScopeGrantParams
	a.setService(d1bScopeGrantOverrideKey, d1bScopeGrantFn(func(_ context.Context, p gatewayplugin.RequestScopeGrantParams) (gatewayplugin.RequestScopeGrantResult, error) {
		grantParams = append(grantParams, p)
		return gatewayplugin.RequestScopeGrantResult{
			Grant: gatewayplugin.ScopeGrant{GrantID: "grant-r7-set-" + p.ScopeID, ScopeID: p.ScopeID},
		}, nil
	}))

	dir := t.TempDir()
	startPayload, _ := json.Marshal(d2aCreateDraftInput{
		d1bCreateDraftInput: d1bCreateDraftInput{
			Template:         "checklist",
			Title:            "Settings Edit Test",
			Host:             "local",
			Directory:        dir,
			WorkspaceMode:    "worktree",
			TargetBranch:     "main",
			ChecklistText:    "T1: Task one",
			MaxConcurrency:   1,
			VerificationMode: "all",
			AcceptanceMode:   "on_demand",
			PlanReviewMode:   "first_review",
			Roles: d1bRolesInput{
				Worker:   []d1bRoleCandidateInput{{AgentID: "worker-a"}},
				Reviewer: []d1bRoleCandidateInput{{AgentID: "reviewer-a"}},
			},
		},
		Timezone: "UTC",
	})
	rawStart, err := callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-r7-set",
		View:     IterationsViewID,
		Method:   "ui.create.start",
		Params:   startPayload,
		Context:  d1bHumanCtx("tok-start"),
	})
	if err != nil {
		t.Fatalf("start: %v", err)
	}
	iterID := rawStart.(map[string]any)["iterationId"].(string)
	if len(grantParams) != 1 {
		t.Fatalf("expected 1 startup grant, got %d", len(grantParams))
	}

	// 1. Change verificationMode -> none and acceptanceMode -> all_confirm: no reauth needed.
	savePolicies, _ := json.Marshal(d2aSettingsUpdateInput{
		IterationID: iterID,
		d2aCreateDraftInput: d2aCreateDraftInput{
			d1bCreateDraftInput: d1bCreateDraftInput{
				Template:         "checklist",
				Title:            "Settings Edit Test",
				Host:             "local",
				Directory:        dir,
				WorkspaceMode:    "worktree",
				TargetBranch:     "main",
				MaxConcurrency:   1,
				VerificationMode: "none",
				AcceptanceMode:   "all_confirm",
				PlanReviewMode:   "first_review",
				Roles: d1bRolesInput{
					Worker:   []d1bRoleCandidateInput{{AgentID: "worker-a"}},
					Reviewer: []d1bRoleCandidateInput{{AgentID: "reviewer-a"}},
				},
			},
			Timezone: "UTC",
		},
	})
	rawSave1, err := callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-r7-set",
		View:     IterationsViewID,
		Method:   "ui.d2a.settings.save",
		Params:   savePolicies,
		Context:  d1bHumanCtx(""),
	})
	if err != nil {
		t.Fatalf("save verification/acceptance mode: %v", err)
	}
	if rawSave1.(map[string]any)["reauthorized"] != false {
		t.Fatalf("expected reauthorized=false for policy change, got %#v", rawSave1)
	}

	getParams, _ := json.Marshal(map[string]any{"iterationId": iterID})
	rawGet, err := callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-r7-set",
		View:     IterationsViewID,
		Method:   "ui.d2a.settings.get",
		Params:   getParams,
		Context:  d1bHumanCtx(""),
	})
	if err != nil {
		t.Fatalf("settings.get: %v", err)
	}
	gotMap := rawGet.(map[string]any)
	if gotMap["verificationMode"] != "none" || gotMap["acceptanceMode"] != "all_confirm" {
		t.Fatalf("expected verificationMode=none acceptanceMode=all_confirm, got %v / %v", gotMap["verificationMode"], gotMap["acceptanceMode"])
	}

	// 2. Change commands -> requires re-authorization and passes new commands in grant.
	saveCmds, _ := json.Marshal(d2aSettingsUpdateInput{
		IterationID: iterID,
		d2aCreateDraftInput: d2aCreateDraftInput{
			d1bCreateDraftInput: d1bCreateDraftInput{
				Template:         "checklist",
				Title:            "Settings Edit Test",
				Host:             "local",
				Directory:        dir,
				WorkspaceMode:    "worktree",
				TargetBranch:     "main",
				MaxConcurrency:   1,
				VerificationMode: "none",
				AcceptanceMode:   "all_confirm",
				PlanReviewMode:   "first_review",
				Commands: d1bCommandsInput{
					Prepare: []string{"npm ci"},
					Check:   []string{"npm test"},
					Post:    []string{"echo merged"},
				},
				Roles: d1bRolesInput{
					Worker:   []d1bRoleCandidateInput{{AgentID: "worker-a"}},
					Reviewer: []d1bRoleCandidateInput{{AgentID: "reviewer-a"}},
				},
			},
			Timezone: "UTC",
		},
	})
	rawSave2, err := callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-r7-set",
		View:     IterationsViewID,
		Method:   "ui.d2a.settings.save",
		Params:   saveCmds,
		Context:  d1bHumanCtx("tok-reauth-cmds"),
	})
	if err != nil {
		t.Fatalf("save commands: %v", err)
	}
	if rawSave2.(map[string]any)["reauthorized"] != true {
		t.Fatalf("expected reauthorized=true for command change, got %#v", rawSave2)
	}
	if len(grantParams) != 2 || grantParams[1].Commands == nil || len(grantParams[1].Commands.Check) != 1 || grantParams[1].Commands.Check[0] != "npm test" {
		t.Fatalf("expected second grant with check command, got %+v", grantParams)
	}
}
