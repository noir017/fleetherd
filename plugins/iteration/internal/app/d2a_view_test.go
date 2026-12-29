package app

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/limits"
	"github.com/noir017/fleetherd/plugins/iteration/internal/runprofile"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func TestD2aEvaluateFourTemplatesAndManagerRequirement(t *testing.T) {
	now := time.Date(2026, 12, 29, 9, 0, 0, 0, time.UTC)

	// 1. Goal template without manager must be rejected BEFORE start.
	goalNoMgr := d2aEvaluateCreateDraft(d2aCreateDraftInput{
		d1bCreateDraftInput: d1bCreateDraftInput{
			Template:      "goal",
			Title:         "Ship v2 auth",
			Direction:     "Migrate auth tokens to short-lived sessions with tests",
			Directory:     "/workspace/app",
			WorkspaceMode: "worktree",
			TargetBranch:  "main",
			Roles: d1bRolesInput{
				Worker:   []d1bRoleCandidateInput{{AgentID: "worker-a"}},
				Reviewer: []d1bRoleCandidateInput{{AgentID: "rev-a"}},
			},
		},
	}, now)
	if goalNoMgr.Valid {
		t.Fatalf("expected goal template without manager to fail pre-start validation")
	}
	if !goalNoMgr.ManagerRequirement.Required {
		t.Fatalf("expected managerRequirement.required=true for goal template")
	}
	foundMgrIssue := false
	for _, iss := range goalNoMgr.Issues {
		if iss.Code == "manager_required" {
			foundMgrIssue = true
		}
	}
	if !foundMgrIssue {
		t.Fatalf("expected manager_required issue, got %+v", goalNoMgr.Issues)
	}

	// 2. Shared directory with parallel enabled but without risk ack must be rejected.
	sharedNoAck := d2aEvaluateCreateDraft(d2aCreateDraftInput{
		d1bCreateDraftInput: d1bCreateDraftInput{
			Template:      "daemon",
			Title:         "Nightly watcher",
			Directory:     "/workspace/app",
			WorkspaceMode: "shared",
			Roles: d1bRolesInput{
				Worker:   []d1bRoleCandidateInput{{AgentID: "worker-a"}},
				Reviewer: []d1bRoleCandidateInput{{AgentID: "rev-a"}},
			},
		},
		WorkspaceAllowParallel:   true,
		WorkspaceAckConflictRisk: false,
	}, now)
	if sharedNoAck.Valid {
		t.Fatalf("expected shared_dir parallel without ackConflictRisk to be rejected")
	}

	// 3. Explore template with manager + direction + isolated dir should pass.
	exploreOK := d2aEvaluateCreateDraft(d2aCreateDraftInput{
		d1bCreateDraftInput: d1bCreateDraftInput{
			Template:      "explore",
			Title:         "Improve test coverage",
			Direction:     "Find untested edge cases in internal/app",
			Directory:     "/workspace/app",
			WorkspaceMode: "isolated",
			Roles: d1bRolesInput{
				Worker:   []d1bRoleCandidateInput{{AgentID: "worker-a"}},
				Reviewer: []d1bRoleCandidateInput{{AgentID: "rev-a"}},
				Manager:  []d1bRoleCandidateInput{{AgentID: "mgr-a"}},
			},
		},
		Sources: &runprofile.SourcesConfig{
			Manual:                 true,
			Explore:                true,
			ExploreMinReadyTasks:   2,
			ExploreBatchSize:       3,
			ExploreForbiddenScopes: []string{"deploy/**", "secrets/**"},
		},
		MaxTasks: 15,
	}, now)
	if !exploreOK.Valid {
		t.Fatalf("expected valid explore draft, got issues: %+v", exploreOK.Issues)
	}
	if !exploreOK.ManagerRequirement.Required {
		t.Fatalf("expected explore to require manager")
	}

	// 4. Daemon template with valid cron rule previews 5 runs and needs no manager.
	daemonOK := d2aEvaluateCreateDraft(d2aCreateDraftInput{
		d1bCreateDraftInput: d1bCreateDraftInput{
			Template:         "daemon",
			Title:            "Daily triage",
			Directory:        "/workspace/app",
			WorkspaceMode:    "shared",
			VerificationMode: "none",
			Roles: d1bRolesInput{
				Worker: []d1bRoleCandidateInput{{AgentID: "worker-a"}},
			},
		},
		Timezone: "Asia/Shanghai",
		ScheduleRules: []d2aScheduleRuleInput{
			{
				ID:        "daily-check",
				Mode:      "enqueue_task",
				Cron:      "0 9 * * 1-5",
				TaskTitle: "Check open issues",
			},
		},
	}, now)
	if !daemonOK.Valid {
		t.Fatalf("expected valid daemon draft, got issues: %+v", daemonOK.Issues)
	}
	if daemonOK.ManagerRequirement.Required {
		t.Fatalf("expected daemon without goal/explore to not require manager")
	}
	if len(daemonOK.SchedulePreviews) != 1 || !daemonOK.SchedulePreviews[0].Valid || len(daemonOK.SchedulePreviews[0].NextRuns) != 5 {
		t.Fatalf("expected 5 preview runs for daemon schedule, got %+v", daemonOK.SchedulePreviews)
	}
}

func TestD2aStartTemplatesAndPostStartSettingsAndUsage(t *testing.T) {
	a, reg := newTestViewApp(t)
	grantCalls := 0
	a.setService(d1bScopeGrantOverrideKey, d1bScopeGrantFn(func(_ context.Context, p gatewayplugin.RequestScopeGrantParams) (gatewayplugin.RequestScopeGrantResult, error) {
		grantCalls++
		return gatewayplugin.RequestScopeGrantResult{
			Grant: gatewayplugin.ScopeGrant{
				GrantID: "grant-d2a-" + p.ScopeID,
				ScopeID: p.ScopeID,
			},
		}, nil
	}))

	// Start a Goal iteration with manager + isolated dir + separate manager limit.
	startPayload, _ := json.Marshal(d2aCreateDraftInput{
		d1bCreateDraftInput: d1bCreateDraftInput{
			Template:               "goal",
			Title:                  "Refactor billing",
			Direction:              "Split billing ledger cleanly and add unit tests",
			Directory:              "/workspace/billing",
			WorkspaceMode:          "isolated",
			VerificationMode:       "all",
			AcceptanceMode:         "on_demand",
			PlanReviewMode:         "first_review",
			WorkerDailyTokenLimit:  50000,
			ManagerDailyTokenLimit: 10000,
			Roles: d1bRolesInput{
				Worker:   []d1bRoleCandidateInput{{AgentID: "worker-a"}},
				Reviewer: []d1bRoleCandidateInput{{AgentID: "rev-a"}},
				Manager:  []d1bRoleCandidateInput{{AgentID: "mgr-a"}},
			},
		},
		Sources: &runprofile.SourcesConfig{
			Manual:        true,
			GoalDecompose: true,
			GoalCriteria:  "All ledger tests pass with zero regressions",
		},
		ReviewerDailyTokenLimit: 15000,
	})
	rawStart, err := callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-d2a",
		View:     IterationsViewID,
		Method:   "ui.create.start",
		Params:   startPayload,
		Context:  d1bHumanCtx("tok-goal-1"),
	})
	if err != nil {
		t.Fatalf("start goal iteration failed: %v", err)
	}
	var started struct {
		IterationID string `json:"iterationId"`
		Template    string `json:"template"`
		Status      string `json:"status"`
	}
	b, _ := json.Marshal(rawStart)
	_ = json.Unmarshal(b, &started)
	if started.IterationID == "" || started.Template != "goal" || started.Status != "running" {
		t.Fatalf("unexpected start response: %+v", started)
	}
	if grantCalls != 1 {
		t.Fatalf("expected 1 startup grant call, got %d", grantCalls)
	}

	// Read back settings via ui.d2a.settings.get.
	getParams, _ := json.Marshal(map[string]any{"iterationId": started.IterationID})
	rawGet, err := callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-d2a",
		View:     IterationsViewID,
		Method:   "ui.d2a.settings.get",
		Params:   getParams,
		Context:  d1bHumanCtx(""),
	})
	if err != nil {
		t.Fatalf("settings.get failed: %v", err)
	}
	var gotSettings struct {
		WorkspaceMode          string `json:"workspaceMode"`
		ManagerDailyTokenLimit int64  `json:"managerDailyTokenLimit"`
		ReviewerDailyTokenLimit int64 `json:"reviewerDailyTokenLimit"`
	}
	gb, _ := json.Marshal(rawGet)
	_ = json.Unmarshal(gb, &gotSettings)
	if gotSettings.WorkspaceMode != "isolated" || gotSettings.ManagerDailyTokenLimit != 10000 || gotSettings.ReviewerDailyTokenLimit != 15000 {
		t.Fatalf("unexpected loaded settings: %+v", gotSettings)
	}

	// Save non-reauth change (raise manager daily limit only) -> MUST NOT trigger reauth grant.
	saveNoReauth, _ := json.Marshal(d2aSettingsUpdateInput{
		IterationID: started.IterationID,
		d2aCreateDraftInput: d2aCreateDraftInput{
			d1bCreateDraftInput: d1bCreateDraftInput{
				Template:               "goal",
				Title:                  "Refactor billing",
				Direction:              "Split billing ledger cleanly and add unit tests",
				Directory:              "/workspace/billing",
				WorkspaceMode:          "isolated",
				VerificationMode:       "all",
				AcceptanceMode:         "on_demand",
				PlanReviewMode:         "first_review",
				WorkerDailyTokenLimit:  50000,
				ManagerDailyTokenLimit: 25000,
				Roles: d1bRolesInput{
					Worker:   []d1bRoleCandidateInput{{AgentID: "worker-a"}},
					Reviewer: []d1bRoleCandidateInput{{AgentID: "rev-a"}},
					Manager:  []d1bRoleCandidateInput{{AgentID: "mgr-a"}},
				},
			},
			Sources: &runprofile.SourcesConfig{
				Manual:        true,
				GoalDecompose: true,
				GoalCriteria:  "All ledger tests pass with zero regressions",
			},
		},
	})
	rawSave1, err := callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-d2a",
		View:     IterationsViewID,
		Method:   "ui.d2a.settings.save",
		Params:   saveNoReauth,
		Context:  d1bHumanCtx(""),
	})
	if err != nil {
		t.Fatalf("settings.save (no reauth) failed: %v", err)
	}
	var saveRes1 struct {
		Saved        bool `json:"saved"`
		Reauthorized bool `json:"reauthorized"`
	}
	sb1, _ := json.Marshal(rawSave1)
	_ = json.Unmarshal(sb1, &saveRes1)
	if !saveRes1.Saved || saveRes1.Reauthorized || grantCalls != 1 {
		t.Fatalf("expected no reauth on limit-only change, got %+v grantCalls=%d", saveRes1, grantCalls)
	}

	// Save reauth change (add a new worker agent) -> MUST trigger reauth grant.
	saveWithReauth, _ := json.Marshal(d2aSettingsUpdateInput{
		IterationID: started.IterationID,
		d2aCreateDraftInput: d2aCreateDraftInput{
			d1bCreateDraftInput: d1bCreateDraftInput{
				Template:               "goal",
				Title:                  "Refactor billing",
				Direction:              "Split billing ledger cleanly and add unit tests",
				Directory:              "/workspace/billing",
				WorkspaceMode:          "isolated",
				VerificationMode:       "all",
				AcceptanceMode:         "on_demand",
				PlanReviewMode:         "first_review",
				WorkerDailyTokenLimit:  50000,
				ManagerDailyTokenLimit: 1000,
				Roles: d1bRolesInput{
					Worker:   []d1bRoleCandidateInput{{AgentID: "worker-a"}, {AgentID: "worker-b"}},
					Reviewer: []d1bRoleCandidateInput{{AgentID: "rev-a"}},
					Manager:  []d1bRoleCandidateInput{{AgentID: "mgr-a"}},
				},
			},
			Sources: &runprofile.SourcesConfig{
				Manual:        true,
				GoalDecompose: true,
				GoalCriteria:  "All ledger tests pass with zero regressions",
			},
		},
	})
	rawSave2, err := callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-d2a",
		View:     IterationsViewID,
		Method:   "ui.d2a.settings.save",
		Params:   saveWithReauth,
		Context:  d1bHumanCtx("tok-reauth-2"),
	})
	if err != nil {
		t.Fatalf("settings.save (with reauth) failed: %v", err)
	}
	var saveRes2 struct {
		Saved        bool     `json:"saved"`
		Reauthorized bool     `json:"reauthorized"`
		ChangedFields []string `json:"changedFields"`
	}
	sb2, _ := json.Marshal(rawSave2)
	_ = json.Unmarshal(sb2, &saveRes2)
	if !saveRes2.Saved || !saveRes2.Reauthorized || grantCalls != 2 {
		t.Fatalf("expected reauth on agent change, got %+v grantCalls=%d", saveRes2, grantCalls)
	}

	// Record separate manager/worker/reviewer usage (including unknown reviewer usage) + manager invocations.
	st, _ := a.Store()
	limMgr, _ := a.LimitsManager()
	dayKey := st.TodayDayKey()
	_, _ = limMgr.RecordTurnUsage(context.Background(), limits.TurnUsageInput{
		IterationID: started.IterationID,
		Scope:       domain.UsageScopeManager,
		TurnID:      "m-turn-1",
		TopicID:     "t-mgr",
		Usage:       &gatewayplugin.TopicTurnUsage{Tokens: &gatewayplugin.TopicTurnTokenCount{Input: 700, Output: 500, Total: 1200}},
	})
	_, _ = limMgr.RecordTurnUsage(context.Background(), limits.TurnUsageInput{
		IterationID: started.IterationID,
		Scope:       domain.UsageScopeWorker,
		TurnID:      "w-turn-1",
		TopicID:     "t-work",
		Usage:       &gatewayplugin.TopicTurnUsage{Tokens: &gatewayplugin.TopicTurnTokenCount{Input: 2000, Output: 1000, Total: 3000}},
	})
	_, _ = limMgr.RecordTurnUsage(context.Background(), limits.TurnUsageInput{
		IterationID: started.IterationID,
		Scope:       domain.UsageScopeReviewer,
		TurnID:      "r-turn-1",
		TopicID:     "t-rev",
		Usage:       nil, // unknown usage
	})
	_, _ = st.RecordManagerInvocation(context.Background(), store.ManagerInvocationRecord{
		IterationID:  started.IterationID,
		DayKey:       dayKey,
		RunKind:      "decompose",
		ReasonCode:   "decompose",
		ReasonDetail: "initial goal breakdown",
		TurnID:       "m-turn-1",
	})
	_, _ = st.RecordManagerInvocation(context.Background(), store.ManagerInvocationRecord{
		IterationID:  started.IterationID,
		DayKey:       dayKey,
		RunKind:      "goal_check",
		ReasonCode:   "goal_check",
		ReasonDetail: "verify completion evidence",
		TurnID:       "m-turn-2",
	})

	rawUsage, err := callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-d2a",
		View:     IterationsViewID,
		Method:   "ui.d2a.usage.get",
		Params:   getParams,
		Context:  d1bHumanCtx(""),
	})
	if err != nil {
		t.Fatalf("usage.get failed: %v", err)
	}
	var usageRes struct {
		Manager                 d2aUsageScopeView          `json:"manager"`
		Worker                  d2aUsageScopeView          `json:"worker"`
		Reviewer                d2aUsageScopeView          `json:"reviewer"`
		ManagerLimitReached     bool                       `json:"managerLimitReached"`
		PlannedTasksKeepRunning bool                       `json:"plannedTasksKeepRunning"`
		HasUnknownUsage         bool                       `json:"hasUnknownUsage"`
		ManagerInvocationsToday int                        `json:"managerInvocationsToday"`
		ManagerInvocations      []d2aManagerInvocationView `json:"managerInvocations"`
	}
	ub, _ := json.Marshal(rawUsage)
	_ = json.Unmarshal(ub, &usageRes)

	if usageRes.Manager.KnownTokens != 1200 || !usageRes.ManagerLimitReached || !usageRes.PlannedTasksKeepRunning {
		t.Fatalf("unexpected manager usage: %+v", usageRes)
	}
	if usageRes.Worker.KnownTokens != 3000 || usageRes.Worker.Exceeded {
		t.Fatalf("unexpected worker usage: %+v", usageRes.Worker)
	}
	if usageRes.Reviewer.UsageStatus != "unknown" || !usageRes.HasUnknownUsage {
		t.Fatalf("expected reviewer unknown usage, got %+v", usageRes.Reviewer)
	}
	if usageRes.ManagerInvocationsToday != 2 || len(usageRes.ManagerInvocations) != 2 {
		t.Fatalf("expected 2 manager invocations today, got %d / %+v", usageRes.ManagerInvocationsToday, usageRes.ManagerInvocations)
	}
}
