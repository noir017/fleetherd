package acceptance

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/artifacts"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/dag"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/verification"
)

type fakeHook struct {
	name   string
	calls  int
	last   PreAcceptRequest
	result PreAcceptResult
	err    error
}

func (h *fakeHook) Name() string { return h.name }

func (h *fakeHook) BeforeAccept(_ context.Context, req PreAcceptRequest) (PreAcceptResult, error) {
	h.calls++
	h.last = req
	return h.result, h.err
}

type fakeNLEvaluator struct {
	calls int
	res   NaturalLanguageEvalResult
	err   error
}

func (e *fakeNLEvaluator) Evaluate(_ context.Context, _ NaturalLanguageEvalRequest) (NaturalLanguageEvalResult, error) {
	e.calls++
	return e.res, e.err
}

func openTestEnv(t *testing.T) (
	*store.Store,
	*verification.Manager,
	*Manager,
	*[]string,
	*[]AcceptanceEvent,
	func(time.Duration),
) {
	t.Helper()
	now := time.Date(2026, 12, 29, 10, 0, 0, 0, time.UTC)
	advance := func(d time.Duration) { now = now.Add(d) }

	st, err := store.Open(context.Background(), t.TempDir(), store.Options{Now: func() time.Time { return now }})
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	wakes := &[]string{}
	events := &[]AcceptanceEvent{}

	vMgr := verification.NewManager(verification.Dependencies{
		Store: st,
	})
	aMgr := NewManager(Dependencies{
		Store:        st,
		Verification: vMgr,
		WakeDownstream: func(_ context.Context, iterID, taskID, reason string) {
			*wakes = append(*wakes, iterID+"/"+taskID+":"+reason)
		},
		OnDecision: func(_ context.Context, ev AcceptanceEvent) {
			*events = append(*events, ev)
		},
	})
	return st, vMgr, aMgr, wakes, events, advance
}

func seedIterAndTask(t *testing.T, st *store.Store, iterID, taskID string, verifyMode domain.VerificationMode) {
	t.Helper()
	ctx := context.Background()
	if _, err := st.GetIteration(ctx, iterID); errors.Is(err, domain.ErrNotFound) {
		if _, err := st.CreateIteration(ctx, domain.Iteration{
			ID:               iterID,
			Title:            "Iter " + iterID,
			Status:           domain.IterationRunning,
			MaxConcurrency:   2,
			VerificationMode: verifyMode,
		}, "evt-iter-"+iterID, "human:owner"); err != nil {
			t.Fatalf("create iteration: %v", err)
		}
	}
	if _, _, err := st.CreateTask(ctx, domain.Task{
		IterationID:    iterID,
		ID:             taskID,
		Title:          "Task " + taskID,
		Kind:           domain.TaskKindComplete,
		Source:         domain.SourceManual,
		Status:         domain.TaskPendingAccept,
		CurrentAttempt: 1,
	}, "evt-task-"+iterID+"-"+taskID, "human:owner"); err != nil {
		t.Fatalf("create task %s: %v", taskID, err)
	}
}

func seedArtifact(t *testing.T, st *store.Store, iterID, taskID, refID, kind, relPath, digest string) store.TaskArtifact {
	t.Helper()
	art, err := st.InsertArtifact(context.Background(), store.TaskArtifact{
		RefID:       refID,
		IterationID: iterID,
		TaskID:      taskID,
		AttemptNo:   1,
		Kind:        kind,
		RelPath:     relPath,
		Digest:      digest,
		Status:      store.ArtifactStatusVerified,
	})
	if err != nil {
		t.Fatalf("insert artifact %s: %v", refID, err)
	}
	return art
}

func seedPassedVerification(t *testing.T, st *store.Store, iterID, taskID string, reqHuman bool, humanReason string) store.VerificationRun {
	t.Helper()
	ctx := context.Background()
	arts, err := st.ListArtifacts(ctx, iterID, taskID)
	if err != nil {
		t.Fatalf("list artifacts: %v", err)
	}
	_, snapJSON, manifestHash := verification.BuildArtifactSnapshot(arts)
	run, _, err := st.CreateVerificationRun(ctx, store.VerificationRun{
		IterationID:          iterID,
		TaskID:               taskID,
		AttemptNo:            1,
		PolicyMode:           domain.VerifyAll,
		DecisionSource:       "policy_all",
		Outcome:              store.VerificationPassed,
		AgentID:              "reviewer-a",
		OpenOperationID:      "op-verify-" + iterID + "-" + taskID + "-" + manifestHash[:8],
		ArtifactSnapshotJSON: snapJSON,
		ArtifactManifestHash: manifestHash,
		VerdictSummary:       "verified ok",
		RequestHumanAccept:   reqHuman,
		HumanAcceptReason:    humanReason,
	}, "evt-ver-"+iterID+"-"+taskID+"-"+manifestHash[:8], "reviewer:reviewer-a")
	if err != nil {
		t.Fatalf("create verification run: %v", err)
	}
	tk, err := st.GetTask(ctx, iterID, taskID)
	if err != nil {
		t.Fatalf("get task %s: %v", taskID, err)
	}
	if tk.Status != domain.TaskPendingAccept {
		if _, err := st.UpdateTaskStatus(ctx, iterID, taskID, tk.Version, domain.TaskPendingAccept, "", "evt-pa-"+iterID+"-"+taskID+"-"+manifestHash[:8], "reviewer:reviewer-a"); err != nil {
			t.Fatalf("move task %s to pending_accept: %v", taskID, err)
		}
	}
	return run
}

func TestMatchGlob(t *testing.T) {
	cases := []struct {
		pattern string
		target  string
		want    bool
	}{
		{"db/migrations/**", "db/migrations/0040_acceptance.sql", true},
		{"db/migrations/**", "db/migrations/sub/init.sql", true},
		{"db/migrations/**", "db/other/file.sql", false},
		{"**/*.sql", "a/b/c.sql", true},
		{"**/*.sql", "root.sql", true},
		{"auth/", "auth/login.go", true},
		{"auth/", "auth/sub/jwt.go", true},
		{"src/*/config.go", "src/app/config.go", true},
		{"src/*/config.go", "src/a/b/config.go", false},
		{"go.mod", "./go.mod", true},
	}
	for _, tc := range cases {
		if got := MatchGlob(tc.pattern, tc.target); got != tc.want {
			t.Errorf("MatchGlob(%q, %q) = %v, want %v", tc.pattern, tc.target, got, tc.want)
		}
	}
}

func TestModesAutoOnDemandAllConfirm(t *testing.T) {
	ctx := context.Background()
	st, _, aMgr, wakes, _, _ := openTestEnv(t)

	// 1. Auto mode: passes verification -> auto-accepts immediately and wakes downstream.
	seedIterAndTask(t, st, "iter-auto", "T1", domain.VerifyAll)
	seedArtifact(t, st, "iter-auto", "T1", "art-1", store.ArtifactKindFile, "docs/readme.md", "sha256:aaa")
	seedPassedVerification(t, st, "iter-auto", "T1", false, "")

	if _, err := aMgr.SetPolicy(ctx, store.AcceptancePolicy{
		IterationID: "iter-auto",
		Mode:        store.AcceptanceAuto,
	}, "human:owner", ""); err != nil {
		t.Fatalf("set auto policy: %v", err)
	}

	res, err := aMgr.ProcessTask(ctx, ProcessRequest{IterationID: "iter-auto", TaskID: "T1", SkipArtifactRecheck: true})
	if err != nil {
		t.Fatalf("process auto: %v", err)
	}
	if !res.Accepted || res.WaitingHuman || res.Task.Status != domain.TaskAccepted || !res.WokeSched {
		t.Fatalf("expected auto-accept + wake, got %+v", res)
	}
	if len(*wakes) != 1 {
		t.Fatalf("expected 1 wake, got %v", *wakes)
	}

	// In auto mode, human explicit per-task mark STILL requires human confirmation.
	seedIterAndTask(t, st, "iter-auto", "T2", domain.VerifyAll)
	seedArtifact(t, st, "iter-auto", "T2", "art-2", store.ArtifactKindFile, "docs/b.md", "sha256:bbb")
	seedPassedVerification(t, st, "iter-auto", "T2", false, "")
	if _, err := aMgr.SetHumanTaskOverride(ctx, "iter-auto", "T2", store.TaskAcceptHumanRequire, "check manually", "human:owner", ""); err != nil {
		t.Fatalf("human mark T2: %v", err)
	}
	res2, err := aMgr.ProcessTask(ctx, ProcessRequest{IterationID: "iter-auto", TaskID: "T2", SkipArtifactRecheck: true})
	if err != nil {
		t.Fatalf("process auto with human mark: %v", err)
	}
	if res2.Accepted || !res2.WaitingHuman || res2.Task.Status != domain.TaskPendingAccept {
		t.Fatalf("expected human mark to hold task even in auto mode, got %+v", res2)
	}

	// 2. All-confirm mode: every task waits for human.
	seedIterAndTask(t, st, "iter-all", "T1", domain.VerifyAll)
	seedArtifact(t, st, "iter-all", "T1", "art-all-1", store.ArtifactKindFile, "notes.txt", "sha256:ccc")
	seedPassedVerification(t, st, "iter-all", "T1", false, "")
	if _, err := aMgr.SetPolicy(ctx, store.AcceptancePolicy{
		IterationID: "iter-all",
		Mode:        store.AcceptanceAllConfirm,
	}, "human:owner", ""); err != nil {
		t.Fatalf("set all_confirm policy: %v", err)
	}
	resAll, err := aMgr.ProcessTask(ctx, ProcessRequest{IterationID: "iter-all", TaskID: "T1", SkipArtifactRecheck: true})
	if err != nil {
		t.Fatalf("process all_confirm: %v", err)
	}
	if resAll.Accepted || !resAll.WaitingHuman || len(resAll.Evaluation.Triggers) == 0 || resAll.Evaluation.Triggers[0].Code != "policy_all_confirm" {
		t.Fatalf("expected all_confirm to wait for human, got %+v", resAll)
	}
}

func TestOnDemandTriggersAndHumanRestrictionSecurity(t *testing.T) {
	ctx := context.Background()
	st, _, aMgr, _, _, _ := openTestEnv(t)

	seedIterAndTask(t, st, "iter-od", "T-clean", domain.VerifyAll)
	seedArtifact(t, st, "iter-od", "T-clean", "art-c", store.ArtifactKindFile, "docs/guide.md", "sha256:111")
	seedPassedVerification(t, st, "iter-od", "T-clean", false, "")

	// Non-human actor CANNOT change policy or human override.
	if _, err := aMgr.SetPolicy(ctx, store.AcceptancePolicy{
		IterationID: "iter-od",
		Mode:        store.AcceptanceAuto,
	}, "manager:mgr-1", ""); !errors.Is(err, ErrHumanActorRequired) {
		t.Fatalf("expected ErrHumanActorRequired for manager SetPolicy, got %v", err)
	}
	if _, err := aMgr.SetHumanTaskOverride(ctx, "iter-od", "T-clean", store.TaskAcceptHumanUnset, "try clear", "agent:worker-1", ""); !errors.Is(err, ErrHumanActorRequired) {
		t.Fatalf("expected ErrHumanActorRequired for agent SetHumanTaskOverride, got %v", err)
	}

	// Human configures on_demand with path, kind, and NL rules.
	if _, err := aMgr.SetPolicy(ctx, store.AcceptancePolicy{
		IterationID:         "iter-od",
		Mode:                store.AcceptanceOnDemand,
		RequireHumanPaths:   []string{"db/migrations/**", "auth/**"},
		AutoAcceptPaths:     []string{"docs/**", "internal/**"},
		RequireHumanKinds:   []string{store.ArtifactKindLink},
		NaturalLanguageRule: "涉及生产配置或外部发布需人工确认",
	}, "human:owner", ""); err != nil {
		t.Fatalf("set on_demand policy: %v", err)
	}

	// Without NL evaluator or judgment -> fails closed (nl_rule_uncertain).
	resUncertain, err := aMgr.ProcessTask(ctx, ProcessRequest{IterationID: "iter-od", TaskID: "T-clean", SkipArtifactRecheck: true})
	if err != nil {
		t.Fatalf("process uncertain NL: %v", err)
	}
	if !resUncertain.WaitingHuman || resUncertain.Accepted {
		t.Fatalf("expected uncertain NL rule to fail closed to human, got %+v", resUncertain)
	}

	// With NL evaluator saying not_matched -> T-clean (docs/guide.md, kind=file) auto-accepts!
	nlEval := &fakeNLEvaluator{res: NaturalLanguageEvalResult{Judgment: store.NLRuleNotMatched, Reason: "docs only"}}
	aMgr.SetNLEvaluator(nlEval)
	resClean, err := aMgr.ProcessTask(ctx, ProcessRequest{IterationID: "iter-od", TaskID: "T-clean", SkipArtifactRecheck: true})
	if err != nil {
		t.Fatalf("process clean on_demand: %v", err)
	}
	if !resClean.Accepted || resClean.WaitingHuman {
		t.Fatalf("expected clean on_demand task to auto-accept, got %+v", resClean)
	}

	// Conflict test: NL says not_matched, BUT path hits requireHumanPaths AND kind hits requireHumanKinds AND manager escalated -> waits for human with ALL triggers!
	seedIterAndTask(t, st, "iter-od", "T-conflict", domain.VerifyAll)
	seedArtifact(t, st, "iter-od", "T-conflict", "art-mig", store.ArtifactKindFile, "db/migrations/0099.sql", "sha256:222")
	seedArtifact(t, st, "iter-od", "T-conflict", "art-link", store.ArtifactKindLink, "", "sha256:333")
	seedPassedVerification(t, st, "iter-od", "T-conflict", true, "reviewer spotted migration")
	if _, err := aMgr.EscalateToHuman(ctx, "iter-od", "T-conflict", "manager", "manager double-check", "manager:mgr-1", "", ""); err != nil {
		t.Fatalf("manager escalate: %v", err)
	}

	resConflict, err := aMgr.ProcessTask(ctx, ProcessRequest{IterationID: "iter-od", TaskID: "T-conflict", SkipArtifactRecheck: true})
	if err != nil {
		t.Fatalf("process conflict: %v", err)
	}
	if resConflict.Accepted || !resConflict.WaitingHuman {
		t.Fatalf("expected conflict task to wait for human, got %+v", resConflict)
	}
	codes := map[string]bool{}
	for _, tr := range resConflict.Evaluation.Triggers {
		codes[tr.Code] = true
	}
	for _, want := range []string{"path_requires_human", "path_outside_auto_accept", "kind_requires_human", "reviewer_escalated", "manager_escalated"} {
		if !codes[want] {
			t.Fatalf("expected trigger %q in %+v", want, resConflict.Evaluation.Triggers)
		}
	}
}

func TestWaivedVerificationStillGoesThroughAcceptance(t *testing.T) {
	ctx := context.Background()
	st, vMgr, aMgr, _, _, _ := openTestEnv(t)

	seedIterAndTask(t, st, "iter-waive", "T-waive", domain.VerifyNone)
	seedArtifact(t, st, "iter-waive", "T-waive", "art-w", store.ArtifactKindFile, "src/a.go", "sha256:www")
	if _, err := vMgr.SetPolicy(ctx, store.VerificationPolicy{
		IterationID: "iter-waive",
		Mode:        domain.VerifyNone,
	}, "human:owner", ""); err != nil {
		t.Fatalf("set verify none: %v", err)
	}

	// Under all_confirm, waived task MUST still wait for human (cannot bypass acceptance).
	if _, err := aMgr.SetPolicy(ctx, store.AcceptancePolicy{
		IterationID: "iter-waive",
		Mode:        store.AcceptanceAllConfirm,
	}, "human:owner", ""); err != nil {
		t.Fatalf("set all_confirm: %v", err)
	}
	res, err := aMgr.ProcessTask(ctx, ProcessRequest{IterationID: "iter-waive", TaskID: "T-waive", SkipArtifactRecheck: true})
	if err != nil {
		t.Fatalf("process waived under all_confirm: %v", err)
	}
	if res.Accepted || !res.WaitingHuman || res.Record.VerificationOutcome != store.VerificationWaived {
		t.Fatalf("expected waived task to wait under all_confirm with outcome=waived, got %+v", res)
	}

	// Required verification cannot be bypassed.
	seedIterAndTask(t, st, "iter-req", "T-unverified", domain.VerifyAll)
	if _, err := aMgr.ProcessTask(ctx, ProcessRequest{IterationID: "iter-req", TaskID: "T-unverified", SkipArtifactRecheck: true}); !errors.Is(err, ErrVerificationRequired) {
		t.Fatalf("expected ErrVerificationRequired for unverified task, got %v", err)
	}
}

func TestHumanAcceptRejectVersionBindingAndStaleInvalidation(t *testing.T) {
	ctx := context.Background()
	st, _, aMgr, wakes, _, _ := openTestEnv(t)

	seedIterAndTask(t, st, "iter-v", "T1", domain.VerifyAll)
	seedIterAndTask(t, st, "iter-v", "T2", domain.VerifyAll)
	if _, err := dag.ApplyUpdate(ctx, st, "iter-v", dag.GraphUpdate{
		Add: []dag.EdgeInput{{TaskID: "T2", DependsOnTaskID: "T1"}},
	}, "evt-dep-t2-t1", "human:owner"); err != nil {
		t.Fatalf("add dep: %v", err)
	}
	art := seedArtifact(t, st, "iter-v", "T1", "art-v1", store.ArtifactKindFile, "report.md", "sha256:v1")
	ver := seedPassedVerification(t, st, "iter-v", "T1", false, "")

	if _, err := aMgr.SetPolicy(ctx, store.AcceptancePolicy{
		IterationID: "iter-v",
		Mode:        store.AcceptanceAllConfirm,
	}, "human:owner", ""); err != nil {
		t.Fatalf("set policy: %v", err)
	}

	// Agent cannot accept or reject.
	if _, err := aMgr.HumanAccept(ctx, HumanAcceptRequest{IterationID: "iter-v", TaskID: "T1", Actor: "manager:mgr-1", SkipArtifactRecheck: true}); !errors.Is(err, ErrHumanActorRequired) {
		t.Fatalf("expected ErrHumanActorRequired for agent HumanAccept, got %v", err)
	}
	if _, err := aMgr.HumanReject(ctx, HumanRejectRequest{IterationID: "iter-v", TaskID: "T1", Actor: "human:alice", Reason: "  "}); !errors.Is(err, ErrReasonRequired) {
		t.Fatalf("expected ErrReasonRequired for empty reject reason, got %v", err)
	}

	// Stale manifest hash rejected on HumanAccept.
	if _, err := aMgr.HumanAccept(ctx, HumanAcceptRequest{
		IterationID:          "iter-v",
		TaskID:               "T1",
		Actor:                "human:alice",
		ExpectedManifestHash: "wrong-hash",
		SkipArtifactRecheck:  true,
	}); !errors.Is(err, ErrStaleAcceptance) {
		t.Fatalf("expected ErrStaleAcceptance on wrong manifest hash, got %v", err)
	}

	// Valid human accept succeeds, records actor/time/version, wakes downstream.
	accRes, err := aMgr.HumanAccept(ctx, HumanAcceptRequest{
		IterationID:          "iter-v",
		TaskID:               "T1",
		Actor:                "human:alice",
		Reason:               "looks good",
		ExpectedManifestHash: ver.ArtifactManifestHash,
		SkipArtifactRecheck:  true,
	})
	if err != nil {
		t.Fatalf("human accept: %v", err)
	}
	if !accRes.Accepted || accRes.Record.DecidedBy != "human:alice" || accRes.Record.DecidedAt == 0 || accRes.Record.ArtifactManifestHash != ver.ArtifactManifestHash {
		t.Fatalf("unexpected human accept record: %+v", accRes.Record)
	}
	if len(*wakes) != 1 {
		t.Fatalf("expected 1 wake after human accept, got %v", *wakes)
	}

	// Artifact set mutates AFTER acceptance -> CheckAcceptanceFreshness invalidates old acceptance & marks downstream T2 needs_recheck!
	_ = art
	seedArtifact(t, st, "iter-v", "T1", "art-v2-added", store.ArtifactKindFile, "report.md", "sha256:v2-mutated")
	fresh, err := aMgr.CheckAcceptanceFreshness(ctx, "iter-v", "T1")
	if err != nil {
		t.Fatalf("check acceptance freshness: %v", err)
	}
	if fresh.Valid || !fresh.Stale || fresh.Status != store.AcceptanceStatusInvalidated {
		t.Fatalf("expected stale invalidated acceptance, got %+v", fresh)
	}
	t1, _ := st.GetTask(ctx, "iter-v", "T1")
	if t1.Status != domain.TaskReopened {
		t.Fatalf("expected T1 reopened after post-accept artifact mutation, got %s", t1.Status)
	}
	t2, _ := st.GetTask(ctx, "iter-v", "T2")
	if !t2.NeedsRecheck {
		t.Fatalf("expected downstream T2 marked needs_recheck after T1 acceptance invalidated")
	}

	// Human reject with reason records who/when/reason/version and moves task to reopened without waking downstream.
	seedIterAndTask(t, st, "iter-v", "T3", domain.VerifyAll)
	seedArtifact(t, st, "iter-v", "T3", "art-v3", store.ArtifactKindFile, "draft.md", "sha256:d3")
	seedPassedVerification(t, st, "iter-v", "T3", false, "")
	rejRes, err := aMgr.HumanReject(ctx, HumanRejectRequest{
		IterationID: "iter-v",
		TaskID:      "T3",
		Actor:       "human:bob",
		Reason:      "missing edge-case section",
	})
	if err != nil {
		t.Fatalf("human reject: %v", err)
	}
	if rejRes.Record.Status != store.AcceptanceStatusRejected || rejRes.Record.DecidedBy != "human:bob" || rejRes.Record.Reason != "missing edge-case section" || !rejRes.NeedsRework {
		t.Fatalf("unexpected reject result: %+v", rejRes)
	}
	if rejRes.Task.Status != domain.TaskReopened {
		t.Fatalf("expected rejected task reopened, got %s", rejRes.Task.Status)
	}
	if len(*wakes) != 1 {
		t.Fatalf("human reject must NOT wake downstream, wakes=%v", *wakes)
	}
}

func TestPreAcceptLandingHookSeam(t *testing.T) {
	ctx := context.Background()
	st, _, aMgr, wakes, events, _ := openTestEnv(t)

	seedIterAndTask(t, st, "iter-land", "T1", domain.VerifyAll)
	seedArtifact(t, st, "iter-land", "T1", "art-l1", store.ArtifactKindFile, "main.go", "sha256:l1")
	seedPassedVerification(t, st, "iter-land", "T1", false, "")
	if _, err := aMgr.SetPolicy(ctx, store.AcceptancePolicy{
		IterationID: "iter-land",
		Mode:        store.AcceptanceAuto,
	}, "human:owner", ""); err != nil {
		t.Fatalf("set policy: %v", err)
	}

	// 1. Hook denies landing (e.g. I26 pre-merge check failed / conflict) -> task stays pending_accept, no wake!
	hook := &fakeHook{
		name: "git-pre-merge",
		result: PreAcceptResult{
			Allowed:     false,
			Reason:      "merge_conflict",
			Detail:      "conflict on main.go",
			NeedsRework: true,
		},
	}
	aMgr.RegisterPreAcceptHook(hook)

	resFail, err := aMgr.ProcessTask(ctx, ProcessRequest{IterationID: "iter-land", TaskID: "T1", SkipArtifactRecheck: true})
	if !errors.Is(err, ErrLandingFailed) {
		t.Fatalf("expected ErrLandingFailed, got %v", err)
	}
	if hook.calls != 1 || resFail.Accepted || !resFail.NeedsRework || resFail.Task.Status != domain.TaskPendingAccept {
		t.Fatalf("expected landing failure to keep task pending_accept, got %+v", resFail)
	}
	if len(*wakes) != 0 {
		t.Fatalf("failed landing must NOT wake downstream, wakes=%v", *wakes)
	}
	if len(*events) != 1 || (*events)[0].Status != store.AcceptanceStatusLandingFailed || !(*events)[0].NeedsRework {
		t.Fatalf("expected landing_failed event with NeedsRework=true, got %+v", *events)
	}

	// 2. Hook succeeds -> task becomes accepted and downstream wakes!
	hook.result = PreAcceptResult{Allowed: true, Detail: "fast-forward merged to main"}
	resOK, err := aMgr.ProcessTask(ctx, ProcessRequest{IterationID: "iter-land", TaskID: "T1", SkipArtifactRecheck: true})
	if err != nil {
		t.Fatalf("process after hook fixed: %v", err)
	}
	if !resOK.Accepted || resOK.Task.Status != domain.TaskAccepted || resOK.Record.LandingStatus != "succeeded" || len(*wakes) != 1 {
		t.Fatalf("expected accepted + landing succeeded + wake, got %+v wakes=%v", resOK, *wakes)
	}
}

func TestProcessTaskPreAcceptHookWaitingHumanKeepsPendingHumanWithoutLandingFailed(t *testing.T) {
	ctx := context.Background()
	st, _, aMgr, wakes, events, _ := openTestEnv(t)
	seedIterAndTask(t, st, "iter-wait", "T1", domain.VerifyAll)
	seedArtifact(t, st, "iter-wait", "T1", "art-w1", store.ArtifactKindFile, "shared.txt", "sha256:w1")
	seedPassedVerification(t, st, "iter-wait", "T1", false, "")
	if _, err := aMgr.SetPolicy(ctx, store.AcceptancePolicy{
		IterationID: "iter-wait",
		Mode:        store.AcceptanceAuto,
	}, "human:owner", ""); err != nil {
		t.Fatalf("set policy: %v", err)
	}

	hook := &fakeHook{
		name: "i26.git.landing",
		result: PreAcceptResult{
			Allowed:      false,
			WaitingHuman: true,
			Reason:       "fallback_branch_not_granted",
			Detail:       "overlap on shared.txt and fallback branch not in startup grant",
		},
	}
	aMgr.RegisterPreAcceptHook(hook)

	// Auto-process must hold task in pending_human (NOT landing_failed, NOT error, NOT rework).
	res, err := aMgr.ProcessTask(ctx, ProcessRequest{IterationID: "iter-wait", TaskID: "T1", SkipArtifactRecheck: true})
	if err != nil {
		t.Fatalf("expected nil error for waiting_human hook, got %v", err)
	}
	if res.Accepted || !res.WaitingHuman || res.NeedsRework {
		t.Fatalf("expected WaitingHuman=true Accepted=false NeedsRework=false, got %+v", res)
	}
	if res.Record.Status != store.AcceptanceStatusPendingHuman || res.Record.LandingStatus != "waiting_human" {
		t.Fatalf("expected pending_human + waiting_human landing status, got %+v", res.Record)
	}
	if res.Task.Status != domain.TaskPendingAccept || !strings.HasPrefix(res.Task.WaitReason, "awaiting_human_accept:") {
		t.Fatalf("expected pending_accept with awaiting_human_accept wait reason, got status=%s wait=%q", res.Task.Status, res.Task.WaitReason)
	}
	if len(*wakes) != 0 {
		t.Fatalf("waiting_human must not wake downstream, wakes=%v", *wakes)
	}
	if len(*events) != 1 || (*events)[0].Status != store.AcceptanceStatusPendingHuman || (*events)[0].NeedsRework {
		t.Fatalf("expected pending_human event without rework, got %+v", *events)
	}

	// Idempotent re-process does not duplicate records.
	res2, err := aMgr.ProcessTask(ctx, ProcessRequest{IterationID: "iter-wait", TaskID: "T1", SkipArtifactRecheck: true})
	if err != nil || !res2.WaitingHuman || res2.Record.AcceptanceNo != res.Record.AcceptanceNo {
		t.Fatalf("expected idempotent waiting_human record, got res2=%+v err=%v", res2, err)
	}

	// Once resolved, human accepts and downstream wakes.
	hook.result = PreAcceptResult{Allowed: true, Detail: "fast-forward merged to main"}
	resOK, err := aMgr.HumanAccept(ctx, HumanAcceptRequest{
		IterationID:         "iter-wait",
		TaskID:              "T1",
		Actor:               "human:owner",
		SkipArtifactRecheck: true,
	})
	if err != nil {
		t.Fatalf("HumanAccept after resolution: %v", err)
	}
	if !resOK.Accepted || resOK.Task.Status != domain.TaskAccepted || len(*wakes) != 1 {
		t.Fatalf("expected accepted + wake after resolution, got %+v wakes=%v", resOK, *wakes)
	}
}

func TestProcessTaskSkipsArtifactRecheckWhenAlreadyLanded(t *testing.T) {
	ctx := context.Background()
	st, vMgr, _, wakes, _, _ := openTestEnv(t)

	// Wire an artifacts.Manager without a workspace client so any live recheck fails.
	artMgr := artifacts.NewManager(st, nil)
	aMgr := NewManager(Dependencies{
		Store:        st,
		Verification: vMgr,
		Artifacts:    artMgr,
		WakeDownstream: func(_ context.Context, iterID, taskID, reason string) {
			*wakes = append(*wakes, iterID+"/"+taskID+":"+reason)
		},
	})

	iterID := "iter-landed-skip"
	seedIterAndTask(t, st, iterID, "T1", domain.VerifyAll)
	art := seedArtifact(t, st, iterID, "T1", "art-landed-1", store.ArtifactKindFile, "a.txt", "sha256:landed")
	_, _, hash := verification.BuildArtifactSnapshot([]store.TaskArtifact{art})
	seedPassedVerification(t, st, iterID, "T1", false, "")
	if _, err := aMgr.SetPolicy(ctx, store.AcceptancePolicy{
		IterationID: iterID,
		Mode:        store.AcceptanceAuto,
	}, "human:owner", ""); err != nil {
		t.Fatalf("SetPolicy: %v", err)
	}

	// Without a landed run, ProcessTask rechecks the artifact and fails because the workspace is unavailable.
	if _, err := aMgr.ProcessTask(ctx, ProcessRequest{
		IterationID:         iterID,
		TaskID:              "T1",
		SkipArtifactRecheck: false,
	}); !errors.Is(err, ErrArtifactNotVerified) {
		t.Fatalf("expected ErrArtifactNotVerified before landing, got %v", err)
	}

	// Re-seed fresh passed verification and pending_accept, now with a landed run for attempt 1.
	if _, _, err := st.CreateVerificationRun(ctx, store.VerificationRun{
		IterationID:          iterID,
		TaskID:               "T1",
		AttemptNo:            1,
		VerificationNo:       2,
		PolicyMode:           domain.VerifyAll,
		DecisionSource:       "policy",
		TopicKey:             "iter:verify:landed-skip-2",
		OpenOperationID:      "op-landed-skip-v2",
		Outcome:              store.VerificationPassed,
		ArtifactManifestHash: hash,
	}, "evt-v-landed-skip-2", "system"); err != nil {
		t.Fatalf("CreateVerificationRun #2: %v", err)
	}
	curTask, err := st.GetTask(ctx, iterID, "T1")
	if err != nil {
		t.Fatalf("GetTask: %v", err)
	}
	if _, err := st.UpdateTaskStatus(ctx, iterID, "T1", curTask.Version, domain.TaskPendingAccept, "", "evt-reset-pa", "system"); err != nil {
		t.Fatalf("UpdateTaskStatus: %v", err)
	}
	if _, err := st.CreateLandingRun(ctx, store.LandingRun{
		ID:           "land-skip-1",
		IterationID:  iterID,
		TaskID:       "T1",
		AttemptNo:    1,
		State:        store.LandingStateLanded,
		TargetRef:    "main",
		LandedCommit: "deadbeef",
	}); err != nil {
		t.Fatalf("CreateLandingRun: %v", err)
	}

	// Already landed: buildVerifiedArtifactsLocked must skip recheck and accept cleanly.
	res, err := aMgr.ProcessTask(ctx, ProcessRequest{
		IterationID:         iterID,
		TaskID:              "T1",
		SkipArtifactRecheck: false,
	})
	if err != nil {
		t.Fatalf("ProcessTask after landing: %v", err)
	}
	if !res.Accepted || res.Task.Status != domain.TaskAccepted || len(*wakes) != 1 {
		t.Fatalf("expected accepted + downstream wake without recheck, got %+v wakes=%v", res, *wakes)
	}
}
