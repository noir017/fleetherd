package app

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/runprofile"
)

func TestR7OptionValuesSingleSourceMatchesWebJSON(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "web", "src", "core", "option-values.json"))
	if err != nil {
		t.Fatalf("read web option-values.json: %v", err)
	}
	var fromWeb r7OptionValues
	if err := json.Unmarshal(raw, &fromWeb); err != nil {
		t.Fatalf("unmarshal option-values.json: %v", err)
	}
	want := canonicalOptionValues()
	if !reflect.DeepEqual(fromWeb, want) {
		t.Fatalf("web option-values.json drifted from Go canonicalOptionValues():\nweb: %+v\ngo:  %+v", fromWeb, want)
	}
}

func TestR7EveryCanonicalOptionCanStartIteration(t *testing.T) {
	opts := canonicalOptionValues()

	runStart := func(t *testing.T, mutate func(in *d2aCreateDraftInput)) {
		t.Helper()
		a, reg := newTestViewApp(t)
		a.setService(d1bScopeGrantOverrideKey, d1bScopeGrantFn(func(_ context.Context, p gatewayplugin.RequestScopeGrantParams) (gatewayplugin.RequestScopeGrantResult, error) {
			return gatewayplugin.RequestScopeGrantResult{
				Grant: gatewayplugin.ScopeGrant{GrantID: "grant-r7-" + p.ScopeID, ScopeID: p.ScopeID},
			}, nil
		}))
		in := d2aCreateDraftInput{
			d1bCreateDraftInput: d1bCreateDraftInput{
				Template:         "checklist",
				Title:            "R7 Option Test",
				Host:             "local",
				Directory:        t.TempDir(),
				WorkspaceMode:    "worktree",
				TargetBranch:     "main",
				ChecklistText:    "P1: One task",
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
		}
		mutate(&in)
		payload, err := json.Marshal(in)
		if err != nil {
			t.Fatalf("marshal input: %v", err)
		}
		res, err := callView(t, reg, gatewayplugin.ViewCallRequest{
			Instance: "inst-r7",
			View:     IterationsViewID,
			Method:   "ui.create.start",
			Params:   payload,
			Context:  d1bHumanCtx("tok-r7-opt"),
		})
		if err != nil {
			t.Fatalf("ui.create.start failed: %v", err)
		}
		out, ok := res.(map[string]any)
		if !ok || out["iterationId"] == "" {
			t.Fatalf("expected iterationId in response, got %#v", res)
		}
	}

	for _, mode := range opts.AcceptanceMode {
		t.Run("acceptanceMode="+mode, func(t *testing.T) {
			runStart(t, func(in *d2aCreateDraftInput) { in.AcceptanceMode = mode })
		})
	}
	for _, mode := range opts.VerificationMode {
		t.Run("verificationMode="+mode, func(t *testing.T) {
			runStart(t, func(in *d2aCreateDraftInput) { in.VerificationMode = mode })
		})
	}
	for _, mode := range opts.PlanReviewMode {
		t.Run("planReviewMode="+mode, func(t *testing.T) {
			runStart(t, func(in *d2aCreateDraftInput) { in.PlanReviewMode = mode })
		})
	}
	for _, mode := range opts.WorkspaceMode {
		t.Run("workspaceMode="+mode, func(t *testing.T) {
			runStart(t, func(in *d2aCreateDraftInput) { in.WorkspaceMode = mode })
		})
	}
	for _, policy := range opts.AfterStopPolicy {
		t.Run("afterStopPolicy="+policy, func(t *testing.T) {
			runStart(t, func(in *d2aCreateDraftInput) {
				in.Stop = &runprofile.StopConfig{
					WhenQueueDrained:   true,
					OnNewTaskAfterStop: runprofile.NewTaskAfterStopPolicy(policy),
				}
			})
		})
	}

	// Failure case: legacy invalid acceptanceMode "all" must be rejected.
	t.Run("invalid acceptanceMode=all rejected", func(t *testing.T) {
		a, reg := newTestViewApp(t)
		a.setService(d1bScopeGrantOverrideKey, d1bScopeGrantFn(func(_ context.Context, p gatewayplugin.RequestScopeGrantParams) (gatewayplugin.RequestScopeGrantResult, error) {
			return gatewayplugin.RequestScopeGrantResult{
				Grant: gatewayplugin.ScopeGrant{GrantID: "grant-r7-" + p.ScopeID, ScopeID: p.ScopeID},
			}, nil
		}))
		in := d2aCreateDraftInput{
			d1bCreateDraftInput: d1bCreateDraftInput{
				Template:         "checklist",
				Title:            "Bad Mode",
				Host:             "local",
				Directory:        t.TempDir(),
				WorkspaceMode:    "worktree",
				TargetBranch:     "main",
				ChecklistText:    "P1: One task",
				MaxConcurrency:   1,
				VerificationMode: "all",
				AcceptanceMode:   "all",
				PlanReviewMode:   "first_review",
				Roles: d1bRolesInput{
					Worker:   []d1bRoleCandidateInput{{AgentID: "worker-a"}},
					Reviewer: []d1bRoleCandidateInput{{AgentID: "reviewer-a"}},
				},
			},
			Timezone: "UTC",
		}
		payload, _ := json.Marshal(in)
		_, err := callView(t, reg, gatewayplugin.ViewCallRequest{
			Instance: "inst-r7",
			View:     IterationsViewID,
			Method:   "ui.create.start",
			Params:   payload,
			Context:  d1bHumanCtx("tok-r7-bad"),
		})
		if err == nil {
			t.Fatalf("expected invalid acceptanceMode='all' to be rejected")
		}
	})
}
