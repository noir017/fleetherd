package app

import (
	"context"
	"encoding/json"
	"errors"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func d1bHumanCtx(token string) gatewayplugin.ViewContext {
	return gatewayplugin.ViewContext{
		Operator:      "owner",
		Actor:         "operator",
		PluginID:      "iteration",
		View:          IterationsViewID,
		ApprovalToken: token,
	}
}

func TestViewCreateMetaReturnsTemplatesAndAgents(t *testing.T) {
	a, reg := newTestViewApp(t)
	a.setService(d1bAgentsHealthOverrideKey, d1bAgentsHealthFn(func(_ context.Context) ([]gatewayplugin.AgentHealthRecord, bool, error) {
		return []gatewayplugin.AgentHealthRecord{
			{AgentID: "codex-b", Availability: gatewayplugin.AgentAvailabilityAvailable, HostStatus: gatewayplugin.AgentHostStatusOnline, QuotaStatus: gatewayplugin.AgentQuotaStatusKnown},
			{AgentID: "claude-a", Availability: gatewayplugin.AgentAvailabilityUnavailable, HostStatus: gatewayplugin.AgentHostStatusLocal, QuotaStatus: gatewayplugin.AgentQuotaStatusUnknown},
		}, true, nil
	}))

	res, err := callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-1",
		View:     IterationsViewID,
		Method:   "ui.create.meta",
		Context:  d1bHumanCtx(""),
	})
	if err != nil {
		t.Fatalf("ui.create.meta: %v", err)
	}

	b, _ := json.Marshal(res)
	var out struct {
		Agents          []d1bAgentOption    `json:"agents"`
		AgentsAvailable bool                `json:"agentsAvailable"`
		Templates       []d1bTemplateOption `json:"templates"`
		Defaults        map[string]any      `json:"defaults"`
	}
	if err := json.Unmarshal(b, &out); err != nil {
		t.Fatalf("unmarshal meta: %v", err)
	}
	if !out.AgentsAvailable || len(out.Agents) != 2 || out.Agents[0].AgentID != "claude-a" || out.Agents[1].AgentID != "codex-b" {
		t.Fatalf("unexpected agents: %+v", out.Agents)
	}
	if len(out.Templates) != 4 {
		t.Fatalf("expected 4 templates, got %d", len(out.Templates))
	}
	wantIDs := []string{"checklist", "goal", "daemon", "explore"}
	for i, want := range wantIDs {
		if out.Templates[i].ID != want {
			t.Fatalf("template[%d] = %q, want %q", i, out.Templates[i].ID, want)
		}
	}
	if out.Templates[0].ID != "checklist" || !out.Templates[0].Enabled || out.Templates[0].RequiresManager {
		t.Fatalf("unexpected checklist template: %+v", out.Templates[0])
	}
	for _, tpl := range out.Templates[1:] {
		if tpl.Enabled || !tpl.ComingSoon {
			t.Fatalf("expected reserved template %s to be comingSoon & disabled, got %+v", tpl.ID, tpl)
		}
	}
	if out.Defaults["workspaceMode"] != "worktree" || out.Defaults["targetBranch"] != "main" || out.Defaults["timezone"] != "UTC" {
		t.Fatalf("unexpected defaults: %+v", out.Defaults)
	}
}

func TestViewCreateParseChecklistValidAndErrors(t *testing.T) {
	_, reg := newTestViewApp(t)

	// Valid mixed plain lines, explicit IDs, dependencies, comments, and JSONL
	validText := `# Comment line
- Setup repository
T2: Add database schema [after: T1]
T3: Build API -> T2
{"id":"T4","title":"Write docs","dependsOn":["T2","T3"],"priority":2}`

	rawParams, _ := json.Marshal(map[string]string{"text": validText})
	res, err := callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-1",
		View:     IterationsViewID,
		Method:   "ui.create.parseChecklist",
		Params:   rawParams,
		Context:  d1bHumanCtx(""),
	})
	if err != nil {
		t.Fatalf("parseChecklist valid: %v", err)
	}
	var parsed d1bParseResult
	b, _ := json.Marshal(res)
	_ = json.Unmarshal(b, &parsed)
	if !parsed.Valid || len(parsed.Tasks) != 4 || len(parsed.Edges) != 4 || len(parsed.Errors) != 0 {
		t.Fatalf("unexpected valid parse result: %+v", parsed)
	}
	if parsed.Tasks[0].ID != "T1" || parsed.Tasks[0].Title != "Setup repository" || parsed.Tasks[0].Line != 2 {
		t.Fatalf("unexpected first task: %+v", parsed.Tasks[0])
	}
	if parsed.Tasks[3].ID != "T4" || parsed.Tasks[3].Priority != 2 || parsed.Tasks[3].Line != 5 {
		t.Fatalf("unexpected jsonl task: %+v", parsed.Tasks[3])
	}

	// Error cases with exact 1-based line numbers
	badText := `T1: First task
{bad json}
T1: Duplicate id
T2: Self dep -> T2
T3: Missing dep [after: T99]`
	badParams, _ := json.Marshal(map[string]string{"text": badText})
	res, err = callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-1",
		View:     IterationsViewID,
		Method:   "ui.create.parseChecklist",
		Params:   badParams,
		Context:  d1bHumanCtx(""),
	})
	if err != nil {
		t.Fatalf("parseChecklist errors: %v", err)
	}
	b, _ = json.Marshal(res)
	var badParsed d1bParseResult
	_ = json.Unmarshal(b, &badParsed)
	if badParsed.Valid {
		t.Fatalf("expected invalid parse result")
	}
	wantCodes := map[string]int{
		"invalid_json":       2,
		"duplicate_id":       3,
		"self_dependency":    4,
		"missing_dependency": 5,
	}
	found := map[string]int{}
	for _, e := range badParsed.Errors {
		found[e.Code] = e.Line
	}
	for code, line := range wantCodes {
		if found[code] != line {
			t.Fatalf("expected error %s at line %d, got %+v", code, line, badParsed.Errors)
		}
	}

	// Cycle detection
	cycleText := "A: First -> B\nB: Second -> A"
	cycleParams, _ := json.Marshal(map[string]string{"text": cycleText})
	res, err = callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-1",
		View:     IterationsViewID,
		Method:   "ui.create.parseChecklist",
		Params:   cycleParams,
		Context:  d1bHumanCtx(""),
	})
	if err != nil {
		t.Fatalf("parseChecklist cycle: %v", err)
	}
	b, _ = json.Marshal(res)
	var cycleParsed d1bParseResult
	_ = json.Unmarshal(b, &cycleParsed)
	if cycleParsed.Valid || len(cycleParsed.Errors) == 0 || cycleParsed.Errors[0].Code != "dependency_cycle" || cycleParsed.Errors[0].Line == 0 {
		t.Fatalf("expected dependency_cycle error with line number, got %+v", cycleParsed)
	}
}

func TestViewCreatePreviewValidationAndReauthRules(t *testing.T) {
	_, reg := newTestViewApp(t)

	// Missing required fields
	emptyParams, _ := json.Marshal(d1bCreateDraftInput{
		Template:      "checklist",
		Directory:     "relative/path",
		WorkspaceMode: "worktree",
	})
	res, err := callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-1",
		View:     IterationsViewID,
		Method:   "ui.create.preview",
		Params:   emptyParams,
		Context:  d1bHumanCtx(""),
	})
	if err != nil {
		t.Fatalf("preview empty: %v", err)
	}
	b, _ := json.Marshal(res)
	var prev d1bPreviewResult
	_ = json.Unmarshal(b, &prev)
	if prev.Valid {
		t.Fatalf("expected invalid preview")
	}
	codes := map[string]bool{}
	for _, iss := range prev.Issues {
		codes[iss.Code] = true
	}
	for _, want := range []string{"title_required", "directory_not_absolute", "branch_required", "checklist_empty", "worker_required"} {
		if !codes[want] {
			t.Fatalf("expected issue %s, got %+v", want, prev.Issues)
		}
	}

	// Checklist does NOT require manager; verify=none does NOT require reviewer
	validNoMgr, _ := json.Marshal(d1bCreateDraftInput{
		Template:         "checklist",
		Title:            "Ship v1",
		Directory:        "/tmp/repo",
		WorkspaceMode:    "worktree",
		TargetBranch:     "main",
		ChecklistText:    "Task one\nTask two",
		VerificationMode: "none",
		Roles: d1bRolesInput{
			Worker: []d1bRoleCandidateInput{{AgentID: "worker-1"}},
		},
		PreviousScope: &d1bScopeBaseline{
			Host:         "local",
			Directory:    "/tmp/repo",
			TargetBranch: "main",
			Agents:       []string{"worker-1"},
		},
	})
	res, err = callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-1",
		View:     IterationsViewID,
		Method:   "ui.create.preview",
		Params:   validNoMgr,
		Context:  d1bHumanCtx(""),
	})
	if err != nil {
		t.Fatalf("preview validNoMgr: %v", err)
	}
	b, _ = json.Marshal(res)
	var validPrev d1bPreviewResult
	_ = json.Unmarshal(b, &validPrev)
	if !validPrev.Valid {
		t.Fatalf("expected valid preview without manager/reviewer when verify=none, got issues: %+v", validPrev.Issues)
	}
	if validPrev.BaselineImpact == nil || validPrev.BaselineImpact.NeedsReauth {
		t.Fatalf("expected no reauth needed when scope unchanged, got %+v", validPrev.BaselineImpact)
	}

	// Expanding commands or agents triggers reauth
	expanded, _ := json.Marshal(d1bCreateDraftInput{
		Template:         "checklist",
		Title:            "Ship v1",
		Directory:        "/tmp/repo",
		WorkspaceMode:    "worktree",
		TargetBranch:     "release",
		ChecklistText:    "Task one",
		VerificationMode: "all",
		Roles: d1bRolesInput{
			Worker:   []d1bRoleCandidateInput{{AgentID: "worker-1"}},
			Reviewer: []d1bRoleCandidateInput{{AgentID: "reviewer-1"}},
		},
		Commands: d1bCommandsInput{Check: []string{"npm test"}},
		PreviousScope: &d1bScopeBaseline{
			Host:         "local",
			Directory:    "/tmp/repo",
			TargetBranch: "main",
			Agents:       []string{"worker-1"},
		},
	})
	res, err = callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-1",
		View:     IterationsViewID,
		Method:   "ui.create.preview",
		Params:   expanded,
		Context:  d1bHumanCtx(""),
	})
	if err != nil {
		t.Fatalf("preview expanded: %v", err)
	}
	b, _ = json.Marshal(res)
	var expPrev d1bPreviewResult
	_ = json.Unmarshal(b, &expPrev)
	if !expPrev.Valid || expPrev.BaselineImpact == nil || !expPrev.BaselineImpact.NeedsReauth {
		t.Fatalf("expected needsReauth=true, got %+v", expPrev)
	}
	if len(expPrev.BaselineImpact.ChangedFields) != 3 {
		t.Fatalf("expected 3 changed fields (targetBranch, agents, commands), got %+v", expPrev.BaselineImpact.ChangedFields)
	}
}

func TestViewCreateStartAtomicityAndFullPersistence(t *testing.T) {
	a, reg := newTestViewApp(t)
	ctx := context.Background()
	st, err := a.Store()
	if err != nil {
		t.Fatalf("Store: %v", err)
	}

	validDraft := d1bCreateDraftInput{
		Template:               "checklist",
		Title:                  "Checklist Launch",
		Direction:              "Run two tasks cleanly",
		Host:                   "local",
		Directory:              "/tmp/demo-repo",
		WorkspaceMode:          "worktree",
		TargetBranch:           "main",
		ChecklistText:          "T1: Build feature\nT2: Write tests -> T1",
		MaxConcurrency:         2,
		VerificationMode:       "all",
		AcceptanceMode:         "on_demand",
		PlanReviewMode:         "first_review",
		WorkerDailyTokenLimit:  50000,
		ManagerDailyTokenLimit: 10000,
		Commands: d1bCommandsInput{
			Prepare: []string{"npm ci"},
			Check:   []string{"npm test"},
		},
		Roles: d1bRolesInput{
			Worker:   []d1bRoleCandidateInput{{AgentID: "worker-1"}, {AgentID: "worker-2"}},
			Reviewer: []d1bRoleCandidateInput{{AgentID: "reviewer-1"}},
		},
	}
	rawDraft, _ := json.Marshal(validDraft)

	// 1. Non-human actor rejected before touching grants or DB
	_, err = callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-1",
		View:     IterationsViewID,
		Method:   "ui.create.start",
		Params:   rawDraft,
		Context:  gatewayplugin.ViewContext{Operator: "owner", Actor: "agent", View: IterationsViewID},
	})
	var rpcErr *gatewayplugin.RPCError
	if !errors.As(err, &rpcErr) || rpcErr.Code != gatewayplugin.ErrCodePermissionDenied {
		t.Fatalf("expected PERMISSION_DENIED for non-human actor, got %v", err)
	}

	denyGrant := true
	var capturedGrant gatewayplugin.RequestScopeGrantParams
	a.setService(d1bScopeGrantOverrideKey, d1bScopeGrantFn(func(_ context.Context, p gatewayplugin.RequestScopeGrantParams) (gatewayplugin.RequestScopeGrantResult, error) {
		if denyGrant {
			return gatewayplugin.RequestScopeGrantResult{}, gatewayplugin.NewRPCError(gatewayplugin.ErrCodePermissionDenied, "denied", nil)
		}
		capturedGrant = p
		return gatewayplugin.RequestScopeGrantResult{
			Grant: gatewayplugin.ScopeGrant{
				GrantID:  "grant-xyz",
				PluginID: "iteration",
				ScopeID:  p.ScopeID,
				Host:     p.Host,
				Roots:    p.Roots,
				Agents:   p.Agents,
				Purposes: p.Purposes,
			},
		}, nil
	}))

	// 2. Denied scope grant creates 0 iterations in DB
	_, err = callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-1",
		View:     IterationsViewID,
		Method:   "ui.create.start",
		Params:   rawDraft,
		Context:  d1bHumanCtx("tok-denied"),
	})
	if !errors.As(err, &rpcErr) || rpcErr.Code != gatewayplugin.ErrCodePermissionDenied {
		t.Fatalf("expected PERMISSION_DENIED when grant fails, got %v", err)
	}
	iters, _ := st.ListIterationSummaries(ctx, st.TodayDayKey())
	if len(iters) != 0 {
		t.Fatalf("expected 0 iterations after denied grant, got %d", len(iters))
	}

	// 3. Approved scope grant forwards ApprovalToken and persists everything
	denyGrant = false

	res, err := callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-1",
		View:     IterationsViewID,
		Method:   "ui.create.start",
		Params:   rawDraft,
		Context:  d1bHumanCtx("tok-live-123"),
	})
	if err != nil {
		t.Fatalf("ui.create.start happy path: %v", err)
	}
	if capturedGrant.ApprovalToken != "tok-live-123" {
		t.Fatalf("expected ApprovalToken forwarded, got %q", capturedGrant.ApprovalToken)
	}
	if capturedGrant.Commands == nil || len(capturedGrant.Commands.Check) != 1 || capturedGrant.Commands.Check[0] != "npm test" {
		t.Fatalf("expected commands forwarded in scope grant, got %+v", capturedGrant.Commands)
	}

	b, _ := json.Marshal(res)
	var startOut struct {
		IterationID string `json:"iterationId"`
		GrantID     string `json:"grantId"`
		Status      string `json:"status"`
		TaskCount   int    `json:"taskCount"`
	}
	_ = json.Unmarshal(b, &startOut)
	if startOut.IterationID == "" || startOut.GrantID != "grant-xyz" || startOut.Status != string(domain.IterationRunning) || startOut.TaskCount != 2 {
		t.Fatalf("unexpected startOut: %+v", startOut)
	}

	// Verify DB state: tasks, edges, roles, dispatch config, plan version approved
	tasks, err := st.ListTasks(ctx, startOut.IterationID)
	if err != nil || len(tasks) != 2 {
		t.Fatalf("expected 2 persisted tasks, got %d (err=%v)", len(tasks), err)
	}
	edges, err := st.ListEdges(ctx, startOut.IterationID)
	if err != nil || len(edges) != 1 || edges[0].TaskID != "T2" || edges[0].DependsOnTaskID != "T1" {
		t.Fatalf("expected 1 edge T2->T1, got %+v (err=%v)", edges, err)
	}
	cands, err := st.ListRoleCandidates(ctx, startOut.IterationID)
	if err != nil || len(cands) != 3 {
		t.Fatalf("expected 3 role candidates, got %d (err=%v)", len(cands), err)
	}
	dCfg, ok, err := st.GetDispatchConfig(ctx, startOut.IterationID)
	if err != nil || !ok || dCfg.GrantID != "grant-xyz" || !dCfg.UseWorktree || dCfg.BaseRef != "main" {
		t.Fatalf("unexpected dispatch config: %+v (ok=%v err=%v)", dCfg, ok, err)
	}
	pv, err := st.GetPlanSettings(ctx, startOut.IterationID)
	if err != nil || pv.ActiveVersionNo != 1 || pv.ReviewPolicy != store.PlanReviewFirstReview {
		t.Fatalf("unexpected plan settings: %+v (err=%v)", pv, err)
	}
	rpMgr, err := a.RunProfileManager()
	if err != nil {
		t.Fatalf("RunProfileManager: %v", err)
	}
	rp, err := rpMgr.GetProfile(ctx, startOut.IterationID)
	if err != nil {
		t.Fatalf("GetProfile: %v", err)
	}
	if rp.PresetID != "checklist" || !rp.Sources.Manual || !rp.Stop.WhenQueueDrained || !rp.Stop.WhenLimitsReached || rp.Stop.OnNewTaskAfterStop != "reject" || rp.Limits.Timezone != "UTC" {
		t.Fatalf("unexpected checklist run profile: %+v", rp)
	}
}

func TestViewCreateDraftSaveRestoreAndClear(t *testing.T) {
	_, reg := newTestViewApp(t)
	ctx := d1bHumanCtx("")

	if _, err := callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-d",
		View:     IterationsViewID,
		Method:   "ui.create.draft.save",
		Params:   json.RawMessage(`{"title":"Halfway Draft","checklistText":"T1: Step 1"}`),
		Context:  ctx,
	}); err != nil {
		t.Fatalf("draft.save: %v", err)
	}

	metaRes, err := callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-d",
		View:     IterationsViewID,
		Method:   "ui.create.meta",
		Context:  ctx,
	})
	if err != nil {
		t.Fatalf("ui.create.meta: %v", err)
	}
	b, _ := json.Marshal(metaRes)
	var metaOut struct {
		Draft struct {
			Title         string `json:"title"`
			ChecklistText string `json:"checklistText"`
		} `json:"draft"`
	}
	if err := json.Unmarshal(b, &metaOut); err != nil {
		t.Fatalf("unmarshal meta: %v", err)
	}
	if metaOut.Draft.Title != "Halfway Draft" || metaOut.Draft.ChecklistText != "T1: Step 1" {
		t.Fatalf("expected restored draft in meta, got %+v", metaOut.Draft)
	}

	if _, err := callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-d",
		View:     IterationsViewID,
		Method:   "ui.create.draft.clear",
		Context:  ctx,
	}); err != nil {
		t.Fatalf("draft.clear: %v", err)
	}

	metaRes2, _ := callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-d",
		View:     IterationsViewID,
		Method:   "ui.create.meta",
		Context:  ctx,
	})
	b2, _ := json.Marshal(metaRes2)
	var metaOut2 struct {
		Draft json.RawMessage `json:"draft"`
	}
	_ = json.Unmarshal(b2, &metaOut2)
	if string(metaOut2.Draft) != "null" && len(metaOut2.Draft) > 0 {
		t.Fatalf("expected cleared draft to be null, got %s", string(metaOut2.Draft))
	}
}
