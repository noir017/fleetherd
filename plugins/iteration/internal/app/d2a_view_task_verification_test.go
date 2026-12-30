package app

import (
	"context"
	"database/sql"
	"encoding/json"
	"strings"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/execution"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/verification"
)

func onDemandDraft(dir string, allowManagerDecide *bool) d2aCreateDraftInput {
	return d2aCreateDraftInput{
		d1bCreateDraftInput: d1bCreateDraftInput{
			Template:           "checklist",
			Title:              "On demand",
			Host:               "local",
			Directory:          dir,
			WorkspaceMode:      "worktree",
			TargetBranch:       "main",
			ChecklistText:      "T1: First\nT2: Second",
			MaxConcurrency:     1,
			VerificationMode:   "on_demand",
			AllowManagerDecide: allowManagerDecide,
			AcceptanceMode:     "on_demand",
			PlanReviewMode:     "first_review",
			Roles: d1bRolesInput{
				Worker:   []d1bRoleCandidateInput{{AgentID: "worker-a"}},
				Reviewer: []d1bRoleCandidateInput{{AgentID: "reviewer-a"}},
			},
		},
		Timezone: "UTC",
	}
}

// Case 3: on demand, the main agent may decide, the person wants one task verified. Saving the settings again keeps
// both, only that task gets a reviewer, and the one the main agent has not decided on is not waived.
func TestSavingSettingsKeepsWhatThePersonChoseAboutVerification(t *testing.T) {
	ctx := context.Background()
	a, reg := newTestViewApp(t)
	topics := &fakeC3cTopics{}
	a.mu.Lock()
	a.topics = topics
	a.mu.Unlock()
	a.setService(d1bScopeGrantOverrideKey, d1bScopeGrantFn(func(_ context.Context, p gatewayplugin.RequestScopeGrantParams) (gatewayplugin.RequestScopeGrantResult, error) {
		return gatewayplugin.RequestScopeGrantResult{Grant: gatewayplugin.ScopeGrant{GrantID: "grant-" + p.ScopeID, ScopeID: p.ScopeID}}, nil
	}))
	st, err := a.Store()
	if err != nil {
		t.Fatal(err)
	}
	view := func(method string, params any, token string) (map[string]any, error) {
		t.Helper()
		raw, _ := json.Marshal(params)
		out, err := callView(t, reg, gatewayplugin.ViewCallRequest{Instance: "inst-a2", View: IterationsViewID, Method: method, Params: raw, Context: d1bHumanCtx(token)})
		if err != nil {
			return nil, err
		}
		return out.(map[string]any), nil
	}

	dir := t.TempDir()
	yes := true
	started, err := view("ui.create.start", onDemandDraft(dir, &yes), "tok-start")
	if err != nil {
		t.Fatalf("start: %v", err)
	}
	iterID := started["iterationId"].(string)
	if started["allowManagerDecide"] != true {
		t.Fatalf("create does not say the main agent may decide: %#v", started)
	}

	if _, err := view("ui.iteration.task.verification", map[string]any{"iterationId": iterID, "taskId": "T1", "decision": "maybe"}, ""); err == nil {
		t.Fatal("a decision that is none of require | waive | default was taken")
	}
	set, err := view("ui.iteration.task.verification", map[string]any{"iterationId": iterID, "taskId": "T1", "decision": "require", "reason": "touches the build"}, "")
	if err != nil {
		t.Fatalf("task verification: %v", err)
	}
	if ev := set["evaluation"].(verification.PolicyEvaluation); ev.Action != verification.ActionRequire {
		t.Fatalf("T1 after the person asked for it: %+v", ev)
	}

	save := onDemandDraft(dir, nil)
	save.ChecklistText = ""
	save.Title = "On demand, renamed"
	if _, err := view("ui.d2a.settings.save", d2aSettingsUpdateInput{IterationID: iterID, d2aCreateDraftInput: save}, ""); err != nil {
		t.Fatalf("settings.save: %v", err)
	}
	pol, err := st.GetVerificationPolicy(ctx, iterID)
	if err != nil {
		t.Fatal(err)
	}
	if pol.Mode != domain.VerifyOnDemand || !pol.AllowManagerDecide {
		t.Fatalf("saving the settings changed the policy: %+v", pol)
	}
	ov, err := st.GetTaskVerificationOverride(ctx, iterID, "T1")
	if err != nil || ov.HumanDecision != store.TaskVerifyRequire {
		t.Fatalf("saving the settings dropped the choice for T1: %+v %v", ov, err)
	}
	got, err := view("ui.d2a.settings.get", map[string]any{"iterationId": iterID}, "")
	if err != nil || got["allowManagerDecide"] != true {
		t.Fatalf("settings.get: %v %v", got["allowManagerDecide"], err)
	}

	handlers := reg.Handlers()
	verify := func(taskID string) *verification.StartVerificationResult {
		t.Helper()
		raw, _ := json.Marshal(verification.StartVerificationRequest{IterationID: iterID, TaskID: taskID, Host: "local", Cwd: dir, SkipArtifactRecheck: true})
		res, err := handlers["iteration.verification.start"](ctx, raw)
		if err != nil {
			t.Fatalf("verification.start %s: %v", taskID, err)
		}
		return res.(*verification.StartVerificationResult)
	}
	if r := verify("T1"); r.Run == nil || r.Run.Outcome != store.VerificationRunning {
		t.Fatalf("T1 has no reviewer: %+v", r)
	}
	if r := verify("T2"); !r.PendingManager || r.Run != nil || r.Waived {
		t.Fatalf("T2, undecided, was not left waiting for the main agent: %+v", r)
	}
	if st2, _ := a.onTaskAttemptSucceeded(ctx, domain.Iteration{}, execution.AttemptFinishedEvent{IterationID: iterID, TaskID: "T2", State: store.SessionStateSucceeded}); st2 != domain.TaskVerifying {
		t.Fatalf("T2 done goes to %s, not to waiting for the decision", st2)
	}
	runs := map[string]int{}
	for _, id := range []string{"T1", "T2"} {
		list, err := st.ListVerificationRuns(ctx, iterID, id)
		if err != nil {
			t.Fatal(err)
		}
		runs[id] = len(list)
	}
	topics.mu.Lock()
	reviewers := 0
	for _, p := range topics.opened {
		if p.AgentID == "reviewer-a" {
			reviewers++
		}
	}
	topics.mu.Unlock()
	if runs["T1"] != 1 || runs["T2"] != 0 || reviewers != 1 {
		t.Fatalf("verification runs %v, reviewer sessions %d", runs, reviewers)
	}

	// What the person sends changes; what they do not send stays.
	no := false
	save.AllowManagerDecide = &no
	if _, err := view("ui.d2a.settings.save", d2aSettingsUpdateInput{IterationID: iterID, d2aCreateDraftInput: save}, ""); err != nil {
		t.Fatalf("settings.save: %v", err)
	}
	if pol, _ := st.GetVerificationPolicy(ctx, iterID); pol.AllowManagerDecide {
		t.Fatalf("the person turned it off and it stayed on: %+v", pol)
	}
	if _, err := view("ui.iteration.task.verification", map[string]any{"iterationId": iterID, "taskId": "T1", "decision": "default"}, ""); err != nil {
		t.Fatal(err)
	}
	if ov, _ := st.GetTaskVerificationOverride(ctx, iterID, "T1"); ov.HumanDecision != store.TaskVerifyUnset {
		t.Fatalf("default did not clear the choice: %+v", ov)
	}
}

func TestTaskVerificationChoiceIsThePersonsOnly(t *testing.T) {
	_, reg := newTestViewApp(t)
	raw, _ := json.Marshal(map[string]any{"iterationId": "it", "taskId": "T1", "decision": "waive"})
	_, err := callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-a2", View: IterationsViewID, Method: "ui.iteration.task.verification", Params: raw,
		Context: gatewayplugin.ViewContext{Operator: "owner", Actor: "agent", View: IterationsViewID},
	})
	if err == nil {
		t.Fatal("an agent set a task's verification")
	}
}

func TestPatchVerificationPolicyKeepsWhatItDoesNotName(t *testing.T) {
	ctx := context.Background()
	a, _ := newTestViewApp(t)
	st, err := a.Store()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateIteration(ctx, domain.Iteration{ID: "it", Title: "x", Status: domain.IterationRunning, VerificationMode: domain.VerifyAll}, "ev", "human:me"); err != nil {
		t.Fatal(err)
	}
	if _, err := st.SetVerificationPolicy(ctx, store.VerificationPolicy{IterationID: "it", Mode: domain.VerifyOnDemand, AllowManagerDecide: true, UnifiedRequirements: "run the tests", UpdatedBy: "human:me"}, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := saveVerificationPolicy(ctx, st, "it", "all", nil, "human:me", ""); err != nil {
		t.Fatal(err)
	}
	pol, err := st.GetVerificationPolicy(ctx, "it")
	if err != nil || pol.Mode != domain.VerifyAll || !pol.AllowManagerDecide || pol.UnifiedRequirements != "run the tests" {
		t.Fatalf("policy: %+v %v", pol, err)
	}
	if _, err := saveVerificationPolicy(ctx, st, "it", "sometimes", nil, "human:me", ""); err == nil {
		t.Fatal("an invalid mode was saved")
	}
	if pol2, _ := st.GetVerificationPolicy(ctx, "it"); pol2.Mode != domain.VerifyAll {
		t.Fatalf("a refused save changed the policy: %+v", pol2)
	}
}

func TestTaskVerificationChoiceIsRefusedOnATerminatedIteration(t *testing.T) {
	ctx := context.Background()
	a, reg := newTestViewApp(t)
	st, err := a.Store()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateIteration(ctx, domain.Iteration{ID: "it-over", Title: "x", Status: domain.IterationTerminated, VerificationMode: domain.VerifyAll}, "ev", "human:me"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.CreateTask(ctx, domain.Task{IterationID: "it-over", ID: "T1", Title: "one", Source: domain.SourceManual}, "ev-t1", "human:me"); err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(map[string]any{"iterationId": "it-over", "taskId": "T1", "decision": "waive"})
	_, err = callView(t, reg, gatewayplugin.ViewCallRequest{Instance: "inst-a2", View: IterationsViewID, Method: "ui.iteration.task.verification", Params: raw, Context: d1bHumanCtx("")})
	if err == nil || !strings.Contains(err.Error(), "terminated") {
		t.Fatalf("a terminated iteration took a verification choice: %v", err)
	}
	if ov, _ := st.GetTaskVerificationOverride(ctx, "it-over", "T1"); ov.HumanDecision != store.TaskVerifyUnset {
		t.Fatalf("the choice was written: %+v", ov)
	}
}

func TestVerificationPolicyRPCChangesOnlyWhatItIsSent(t *testing.T) {
	ctx := context.Background()
	a, reg := newTestViewApp(t)
	st, err := a.Store()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateIteration(ctx, domain.Iteration{ID: "it-rpc", Title: "x", Status: domain.IterationRunning, VerificationMode: domain.VerifyAll}, "ev", "human:me"); err != nil {
		t.Fatal(err)
	}
	set := reg.Handlers()["iteration.verification.policy.set"]
	call := func(params string) error {
		t.Helper()
		_, err := set(ctx, json.RawMessage(params))
		return err
	}
	policy := func() store.VerificationPolicy {
		t.Helper()
		p, err := st.GetVerificationPolicy(ctx, "it-rpc")
		if err != nil {
			t.Fatal(err)
		}
		return p
	}
	if err := call(`{"iterationId":"it-rpc","mode":"on_demand","allowManagerDecide":true,"unifiedRequirements":"run the tests","actor":"human:me"}`); err != nil {
		t.Fatal(err)
	}
	if err := call(`{"iterationId":"it-rpc","mode":"all","actor":"human:me"}`); err != nil {
		t.Fatal(err)
	}
	if p := policy(); p.Mode != domain.VerifyAll || !p.AllowManagerDecide || p.UnifiedRequirements != "run the tests" {
		t.Fatalf("setting the mode changed the rest: %+v", p)
	}
	if err := call(`{"iterationId":"it-rpc","allowManagerDecide":false,"actor":"human:me"}`); err != nil {
		t.Fatal(err)
	}
	if p := policy(); p.Mode != domain.VerifyAll || p.AllowManagerDecide || p.UnifiedRequirements != "run the tests" {
		t.Fatalf("turning the main agent's say off: %+v", p)
	}
	if err := call(`{"iterationId":"it-rpc","mode":"none","actor":"agent:mgr"}`); err == nil {
		t.Fatal("an agent changed the policy")
	}
	if p := policy(); p.Mode != domain.VerifyAll {
		t.Fatalf("a refused call changed the policy: %+v", p)
	}
}

func TestSettingsSaveReportsAPolicyThatCouldNotBeWritten(t *testing.T) {
	ctx := context.Background()
	a, reg := newTestViewApp(t)
	a.setService(d1bScopeGrantOverrideKey, d1bScopeGrantFn(func(_ context.Context, p gatewayplugin.RequestScopeGrantParams) (gatewayplugin.RequestScopeGrantResult, error) {
		return gatewayplugin.RequestScopeGrantResult{Grant: gatewayplugin.ScopeGrant{GrantID: "grant-" + p.ScopeID, ScopeID: p.ScopeID}}, nil
	}))
	st, err := a.Store()
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	raw, _ := json.Marshal(onDemandDraft(dir, nil))
	started, err := callView(t, reg, gatewayplugin.ViewCallRequest{Instance: "inst-a2", View: IterationsViewID, Method: "ui.create.start", Params: raw, Context: d1bHumanCtx("tok-start")})
	if err != nil {
		t.Fatalf("start: %v", err)
	}
	iterID := started.(map[string]any)["iterationId"].(string)
	if err := st.WithTx(ctx, func(tx *sql.Tx) error {
		for _, ev := range []string{"INSERT", "UPDATE"} {
			if _, err := tx.ExecContext(ctx, "CREATE TRIGGER refuse_policy_"+ev+" BEFORE "+ev+" ON verification_policies BEGIN SELECT RAISE(ABORT, 'policy write refused'); END"); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	save := onDemandDraft(dir, nil)
	save.ChecklistText = ""
	save.VerificationMode = "all"
	raw, _ = json.Marshal(d2aSettingsUpdateInput{IterationID: iterID, d2aCreateDraftInput: save})
	_, err = callView(t, reg, gatewayplugin.ViewCallRequest{Instance: "inst-a2", View: IterationsViewID, Method: "ui.d2a.settings.save", Params: raw, Context: d1bHumanCtx("")})
	if err == nil || !strings.Contains(err.Error(), "policy write refused") {
		t.Fatalf("settings.save swallowed the failed policy write: %v", err)
	}
}
