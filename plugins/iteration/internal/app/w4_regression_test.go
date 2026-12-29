package app

import (
	"context"
	"strings"
	"testing"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func TestW4OutcomesDedupesArtifactsAndReturnsWaitingDecisions(t *testing.T) {
	a, reg := newTestViewApp(t)
	ctx := context.Background()
	st, err := a.Store()
	if err != nil {
		t.Fatalf("Store: %v", err)
	}

	iterID := "iter-w4-out"
	_, err = st.CreateIteration(ctx, domain.Iteration{
		ID:               iterID,
		Title:            "W4 Outcomes Test",
		Direction:        "Verify dedupe and waiting decisions",
		Status:           domain.IterationRunning,
		VerificationMode: domain.VerifyAll,
	}, "ev-w4-iter", "human:owner")
	if err != nil {
		t.Fatalf("CreateIteration: %v", err)
	}
	task, _, err := st.CreateTask(ctx, domain.Task{
		IterationID: iterID,
		ID:          "t-blk",
		Title:       "Write FAQ",
		Status:      domain.TaskQueued,
		Source:      domain.SourceManual,
		Kind:        domain.TaskKindComplete,
	}, "ev-w4-t1", "human:owner")
	if err != nil {
		t.Fatalf("CreateTask: %v", err)
	}
	_, err = st.UpdateTaskStatus(ctx, iterID, task.ID, task.Version, domain.TaskBlocked, "waiting_human_no_manager", "ev-w4-blk", "plugin:iteration")
	if err != nil {
		t.Fatalf("UpdateTaskStatus: %v", err)
	}
	_, _, _, err = st.RecordReworkDecision(ctx, store.RecordReworkDecisionInput{
		IterationID:     iterID,
		TaskID:          task.ID,
		TriggerKey:      "w4-trig",
		Source:          "verification_rejected",
		NewState:        store.ReworkState("blocked"),
		ActionTaken:     "block",
		Reason:          "Choose FAQ tone: formal or casual?",
		BlockReportJSON: `{"reason":"Choose FAQ tone: formal or casual?","stuckOn":"Reviewer rejected draft 3 times","decisionNeeded":"Pick formal or casual tone"}`,
	})
	if err != nil {
		t.Fatalf("RecordReworkDecision: %v", err)
	}

	for attempt := 1; attempt <= 3; attempt++ {
		if _, _, err := st.CreateAttempt(ctx, domain.TaskAttempt{
			IterationID: iterID,
			TaskID:      task.ID,
			AttemptNo:   attempt,
			Role:        domain.RoleWorker,
			AgentID:     "worker",
			Status:      domain.AttemptRunning,
		}, "ev-w4-att-"+string(rune('0'+attempt)), "plugin:iteration"); err != nil {
			t.Fatalf("CreateAttempt %d: %v", attempt, err)
		}
		if _, err := st.InsertArtifact(ctx, store.TaskArtifact{
			RefID:         "ref-file-" + string(rune('0'+attempt)),
			IterationID:   iterID,
			TaskID:        task.ID,
			AttemptNo:     attempt,
			Kind:          store.ArtifactKindFile,
			Title:         "out/faq.md",
			Host:          "local",
			WorkspaceRoot: "/tmp/ws",
			RelPath:       "out/faq.md",
			Digest:        "digest-" + string(rune('0'+attempt)),
			SizeBytes:     128,
			Status:        store.ArtifactStatusVerified,
		}); err != nil {
			t.Fatalf("InsertArtifact file %d: %v", attempt, err)
		}
		if _, err := st.InsertArtifact(ctx, store.TaskArtifact{
			RefID:       "ref-commit-" + string(rune('0'+attempt)),
			IterationID: iterID,
			TaskID:      task.ID,
			AttemptNo:   attempt,
			Kind:        store.ArtifactKindGitCommit,
			Title:       "faq commit",
			CommitSHA:   "sha000" + string(rune('0'+attempt)),
			Digest:      "sha000" + string(rune('0'+attempt)),
			Status:      store.ArtifactStatusVerified,
		}); err != nil {
			t.Fatalf("InsertArtifact commit %d: %v", attempt, err)
		}
	}

	res := mustCallViewJSON(t, reg, "ui.iteration.outcomes", map[string]any{"iterationId": iterID})
	wds, ok := res["waitingDecisions"].([]any)
	if !ok || len(wds) != 1 {
		t.Fatalf("expected 1 waitingDecision, got %#v", res["waitingDecisions"])
	}
	wd := wds[0].(map[string]any)
	if wd["kind"] != "blocked" || !strings.Contains(wd["detail"].(string), "Pick formal or casual tone") {
		t.Fatalf("unexpected waitingDecision: %#v", wd)
	}

	tasks := res["tasks"].([]any)
	if len(tasks) != 1 {
		t.Fatalf("expected 1 task, got %d", len(tasks))
	}
	tv := tasks[0].(map[string]any)
	arts := tv["artifacts"].([]any)
	if len(arts) != 2 {
		t.Fatalf("expected 2 deduplicated artifacts (latest file + latest commit), got %d: %#v", len(arts), arts)
	}
	for _, rawA := range arts {
		am := rawA.(map[string]any)
		if int(am["attemptNo"].(float64)) != 3 {
			t.Fatalf("expected latest attemptNo=3, got %#v", am)
		}
	}
	counts := res["counts"].(map[string]any)
	if int(counts["artifactCount"].(float64)) != 2 {
		t.Fatalf("expected counts.artifactCount=2, got %#v", counts["artifactCount"])
	}
	if tv["waitingForHuman"] != true || tv["canReopen"] != true {
		t.Fatalf("expected waitingForHuman=true and canReopen=true, got %#v", tv)
	}
	if !strings.Contains(tv["waitDetail"].(string), "Pick formal or casual tone") {
		t.Fatalf("expected waitDetail to carry decisionNeeded, got %#v", tv["waitDetail"])
	}
}

func TestW4BlockedTaskDetailAndReopenHint(t *testing.T) {
	a, reg := newTestViewApp(t)
	ctx := context.Background()
	st, err := a.Store()
	if err != nil {
		t.Fatalf("Store: %v", err)
	}

	iterID := "iter-w4-detail"
	_, err = st.CreateIteration(ctx, domain.Iteration{
		ID:               iterID,
		Title:            "W4 Detail Test",
		Direction:        "Verify blocked detail and reopen hint",
		Status:           domain.IterationRunning,
		VerificationMode: domain.VerifyAll,
	}, "ev-w4-d-iter", "human:owner")
	if err != nil {
		t.Fatalf("CreateIteration: %v", err)
	}
	task, _, err := st.CreateTask(ctx, domain.Task{
		IterationID: iterID,
		ID:          "t-blk",
		Title:       "Blocked task",
		Status:      domain.TaskQueued,
		Source:      domain.SourceManual,
		Kind:        domain.TaskKindComplete,
	}, "ev-w4-d-t1", "human:owner")
	if err != nil {
		t.Fatalf("CreateTask: %v", err)
	}
	_, err = st.UpdateTaskStatus(ctx, iterID, task.ID, task.Version, domain.TaskBlocked, "waiting_human_no_manager", "ev-w4-d-blk", "plugin:iteration")
	if err != nil {
		t.Fatalf("UpdateTaskStatus: %v", err)
	}
	_, _, _, err = st.RecordReworkDecision(ctx, store.RecordReworkDecisionInput{
		IterationID:     iterID,
		TaskID:          task.ID,
		TriggerKey:      "w4-d-trig",
		Source:          "verification_rejected",
		NewState:        store.ReworkState("blocked"),
		ActionTaken:     "block",
		Reason:          "API schema ambiguity",
		BlockReportJSON: `{"reason":"API schema ambiguity","stuckOn":"Option A vs Option B","decisionNeeded":"Choose Option A or B"}`,
	})
	if err != nil {
		t.Fatalf("RecordReworkDecision: %v", err)
	}

	detail := mustCallViewJSON(t, reg, "ui.iteration.task.detail", map[string]any{
		"iterationId": iterID,
		"taskId":      task.ID,
	})
	if detail["waitingKind"] != "blocked" {
		t.Fatalf("expected waitingKind=blocked, got %#v", detail["waitingKind"])
	}
	if detail["waitingSummary"] != "waiting_human_no_manager" {
		t.Fatalf("expected waitingSummary=waiting_human_no_manager, got %#v", detail["waitingSummary"])
	}
	wd, _ := detail["waitingDetail"].(string)
	if !strings.Contains(wd, "Choose Option A or B") {
		t.Fatalf("expected waitingDetail to contain block report decisionNeeded, got %q", wd)
	}

	reopenRes := mustCallViewJSON(t, reg, "ui.iteration.task.reopen", map[string]any{
		"iterationId": iterID,
		"taskId":      task.ID,
		"reason":      "Choose Option B and keep backward compat",
	})
	updated := reopenRes["task"].(map[string]any)
	if updated["status"] != string(domain.TaskQueued) {
		t.Fatalf("expected reopened status=queued, got %#v", updated["status"])
	}
	hint, err := st.GetTaskHumanHint(ctx, iterID, task.ID)
	if err != nil {
		t.Fatalf("GetTaskHumanHint: %v", err)
	}
	if hint != "Choose Option B and keep backward compat" {
		t.Fatalf("expected saved human hint, got %q", hint)
	}
	// Refused: what was said before stays.
	if _, err := a.handleViewTaskReopen(ctx, humanViewReq("ui.iteration.task.reopen", map[string]any{
		"iterationId": iterID, "taskId": task.ID, "reason": "something else",
	})); err == nil {
		t.Fatal("a queued task cannot be reopened")
	}
	if hint, _ := st.GetTaskHumanHint(ctx, iterID, task.ID); hint != "Choose Option B and keep backward compat" {
		t.Fatalf("a refused reopening changed what was said to %q", hint)
	}
}
