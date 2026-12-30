package app

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"testing"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func humanViewCtx() gatewayplugin.ViewContext {
	return gatewayplugin.ViewContext{
		Actor:    "operator",
		Operator: "owner",
		View:     IterationsViewID,
	}
}

func mustCallViewJSON(t *testing.T, reg *Registry, method string, params any) map[string]any {
	t.Helper()
	rawParams, err := json.Marshal(params)
	if err != nil {
		t.Fatalf("marshal params: %v", err)
	}
	res, err := callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-d1c",
		View:     IterationsViewID,
		Method:   method,
		Params:   rawParams,
		Context:  humanViewCtx(),
	})
	if err != nil {
		t.Fatalf("callView(%s): %v", method, err)
	}
	b, err := json.Marshal(res)
	if err != nil {
		t.Fatalf("marshal result: %v", err)
	}
	var out map[string]any
	if err := json.Unmarshal(b, &out); err != nil {
		t.Fatalf("unmarshal result: %v", err)
	}
	return out
}

func TestD1cBoardBucketsLimitsAndScale(t *testing.T) {
	a, reg := newTestViewApp(t)
	ctx := context.Background()
	st, err := a.Store()
	if err != nil {
		t.Fatalf("Store: %v", err)
	}

	_, err = st.CreateIteration(ctx, domain.Iteration{
		ID:                    "iter-board",
		Title:                 "Board Iteration",
		Direction:             "Ship D1c board",
		Status:                domain.IterationRunning,
		MaxConcurrency:        3,
		VerificationMode:      domain.VerifyAll,
		WorkerDailyTokenLimit: 1000,
	}, "ev-iter-board", "human:owner")
	if err != nil {
		t.Fatalf("CreateIteration: %v", err)
	}

	// Exceed daily worker token limit so daily_token_limit restriction triggers.
	if _, err := st.RecordUsage(ctx, domain.UsageRecord{
		IterationID:    "iter-board",
		Scope:          domain.UsageScopeWorker,
		DayKey:         st.TodayDayKey(),
		InputTokens:    600,
		OutputTokens:   500,
		TotalTokens:    1100,
		IdempotencyKey: "u-limit-1",
	}); err != nil {
		t.Fatalf("RecordUsage: %v", err)
	}

	// Mark all worker candidates in cooldown with quota failure.
	if err := st.SaveRoleCandidates(ctx, "iter-board", []domain.RoleCandidate{
		{Role: domain.RoleWorker, Ordinal: 0, AgentID: "worker-a"},
	}); err != nil {
		t.Fatalf("SaveRoleCandidates: %v", err)
	}
	futureMs := st.NowMs() + int64(30*time.Minute/time.Millisecond)
	if _, err := st.UpsertAgentHealth(ctx, store.AgentHealthRecord{
		AgentID:         store.AgentIn("iter-board", "worker-a"),
		Status:          "cooldown",
		FailureCategory: "agent_quota",
		Reason:          "quota exhausted",
		CooldownUntil:   futureMs,
	}); err != nil {
		t.Fatalf("UpsertAgentHealth: %v", err)
	}

	// Seed one task in each bucket + 250 queued tasks to test scale.
	seedTasks := []domain.Task{
		{IterationID: "iter-board", ID: "T-wait", Title: "Need human accept", Status: domain.TaskPendingAccept, Source: domain.SourceManual, Priority: 50, WaitReason: "human_marked"},
		{IterationID: "iter-board", ID: "T-run", Title: "Running task", Status: domain.TaskRunning, Source: domain.SourceManual, Priority: 40},
		{IterationID: "iter-board", ID: "T-ver", Title: "Verifying task", Status: domain.TaskVerifying, Source: domain.SourceManual, Priority: 30},
		{IterationID: "iter-board", ID: "T-blk", Title: "Blocked task", Status: domain.TaskBlocked, Source: domain.SourceManual, Priority: 20, WaitReason: "rework exhausted"},
		{IterationID: "iter-board", ID: "T-done", Title: "Accepted task", Status: domain.TaskAccepted, Source: domain.SourceManual, Priority: 10},
	}
	for i, tk := range seedTasks {
		if _, _, err := st.CreateTask(ctx, tk, fmt.Sprintf("ev-seed-%d", i), "human:owner"); err != nil {
			t.Fatalf("CreateTask %s: %v", tk.ID, err)
		}
	}
	putAcceptance(t, st, "iter-board", "T-wait", store.AcceptanceStatusPendingHuman)
	for i := 0; i < 250; i++ {
		tk := domain.Task{
			IterationID: "iter-board",
			ID:          fmt.Sprintf("T-q-%03d", i),
			Title:       fmt.Sprintf("Queued item %d", i),
			Status:      domain.TaskQueued,
			Source:      domain.SourceManual,
			Priority:    1,
		}
		if _, _, err := st.CreateTask(ctx, tk, fmt.Sprintf("ev-q-%d", i), "human:owner"); err != nil {
			t.Fatalf("CreateTask queued %d: %v", i, err)
		}
	}

	out := mustCallViewJSON(t, reg, "ui.iteration.board", map[string]any{"iterationId": "iter-board"})
	cols := out["columns"].([]any)
	if len(cols) != 6 {
		t.Fatalf("expected 6 columns, got %d", len(cols))
	}
	firstCol := cols[0].(map[string]any)
	if firstCol["id"] != "waiting_human" {
		t.Fatalf("expected waiting_human column first, got %v", firstCol["id"])
	}
	if int(firstCol["count"].(float64)) != 1 {
		t.Fatalf("expected 1 waiting_human task, got %v", firstCol["count"])
	}
	queuedCol := cols[3].(map[string]any)
	if queuedCol["id"] != "queued" || int(queuedCol["count"].(float64)) != 250 {
		t.Fatalf("expected queued column with 250 tasks, got %v", queuedCol)
	}

	limits := out["limits"].([]any)
	kinds := make(map[string]bool)
	for _, raw := range limits {
		m := raw.(map[string]any)
		kinds[m["kind"].(string)] = true
	}
	if !kinds["daily_token_limit"] {
		t.Fatalf("expected daily_token_limit notice, got %v", limits)
	}
	if !kinds["agent_quota"] {
		t.Fatalf("expected agent_quota notice, got %v", limits)
	}
}

func TestD1cTaskDetailAndActions(t *testing.T) {
	a, reg := newTestViewApp(t)
	ctx := context.Background()
	st, err := a.Store()
	if err != nil {
		t.Fatalf("Store: %v", err)
	}

	_, err = st.CreateIteration(ctx, domain.Iteration{
		ID:               "iter-act",
		Title:            "Action Iteration",
		Direction:        "Verify task actions",
		Status:           domain.IterationRunning,
		MaxConcurrency:   2,
		VerificationMode: domain.VerifyNone,
	}, "ev-iter-act", "human:owner")
	if err != nil {
		t.Fatalf("CreateIteration: %v", err)
	}

	_, _, err = st.CreateTask(ctx, domain.Task{
		IterationID:        "iter-act",
		ID:                 "T1",
		Title:              "Parent task",
		Description:        "Implement feature A",
		AcceptanceCriteria: "Unit tests pass",
		Status:             domain.TaskAccepted,
		Source:             domain.SourceManual,
		Priority:           10,
	}, "ev-t1", "human:owner")
	if err != nil {
		t.Fatalf("CreateTask T1: %v", err)
	}
	_, _, err = st.CreateTask(ctx, domain.Task{
		IterationID: "iter-act",
		ID:          "T2",
		Title:       "Downstream task",
		Status:      domain.TaskQueued,
		Source:      domain.SourceManual,
		Priority:    5,
	}, "ev-t2", "human:owner")
	if err != nil {
		t.Fatalf("CreateTask T2: %v", err)
	}
	if err := st.WithTx(ctx, func(tx *sql.Tx) error {
		return st.ReplaceEdgesTx(ctx, tx, "iter-act", []domain.TaskEdge{
			{IterationID: "iter-act", TaskID: "T2", DependsOnTaskID: "T1"},
		})
	}); err != nil {
		t.Fatalf("ReplaceEdgesTx: %v", err)
	}

	// Add attempt + session + git record so task detail has attempts, topicId, changedFiles.
	if _, _, err := st.CreateAttempt(ctx, domain.TaskAttempt{
		IterationID: "iter-act",
		TaskID:      "T1",
		Role:        domain.RoleWorker,
		AgentID:     "worker-1",
		Model:       "gpt-5",
		Status:      domain.AttemptSucceeded,
		Summary:     "Implemented A",
	}, "ev-att-1", "system"); err != nil {
		t.Fatalf("CreateAttempt: %v", err)
	}
	if _, _, err := st.CreateAttemptSession(ctx, store.AttemptSession{
		IterationID:     "iter-act",
		TaskID:          "T1",
		AttemptNo:       1,
		TopicKey:        "tk-1",
		TopicID:         "topic-work-1",
		AgentID:         "worker-1",
		Host:            "local",
		Purpose:         "work",
		OpenOperationID: "op-open-1",
		State:           store.SessionStateSucceeded,
		ControlStatus:   "normal",
	}); err != nil {
		t.Fatalf("CreateAttemptSession: %v", err)
	}
	if _, err := st.UpsertTaskGitRecord(ctx, store.TaskGitRecord{
		ID:               "git-1",
		IterationID:      "iter-act",
		TaskID:           "T1",
		AttemptNo:        1,
		Host:             "local",
		RepoRoot:         "/tmp/repo",
		Branch:           "iter/t1",
		BaseCommit:       "abc123",
		HeadCommit:       "def456",
		ChangedFilesJSON: `["src/a.ts","src/b.ts"]`,
	}); err != nil {
		t.Fatalf("UpsertTaskGitRecord: %v", err)
	}

	detail := mustCallViewJSON(t, reg, "ui.iteration.task.detail", map[string]any{
		"iterationId": "iter-act",
		"taskId":      "T1",
	})
	attempts := detail["attempts"].([]any)
	if len(attempts) != 1 || attempts[0].(map[string]any)["topicId"] != "topic-work-1" {
		t.Fatalf("unexpected attempts: %v", attempts)
	}
	changed := detail["changedFiles"].([]any)
	if len(changed) != 2 {
		t.Fatalf("expected 2 changed files, got %v", changed)
	}
	downstream := detail["affectedDownstream"].([]any)
	if len(downstream) != 1 || downstream[0] != "T2" {
		t.Fatalf("expected downstream [T2], got %v", downstream)
	}

	// Mark T2 as requiring human confirmation.
	mustCallViewJSON(t, reg, "ui.iteration.task.mark-confirm", map[string]any{
		"iterationId":  "iter-act",
		"taskId":       "T2",
		"requireHuman": true,
		"reason":       "Double check output",
	})
	ovr, err := st.GetTaskAcceptanceOverride(ctx, "iter-act", "T2")
	if err != nil || ovr.HumanDecision != store.TaskAcceptHumanRequire {
		t.Fatalf("expected require_human override, got %+v err=%v", ovr, err)
	}

	// Adjust priority of T2.
	prioOut := mustCallViewJSON(t, reg, "ui.iteration.task.priority", map[string]any{
		"iterationId": "iter-act",
		"taskId":      "T2",
		"priority":    99,
	})
	if int(prioOut["task"].(map[string]any)["priority"].(float64)) != 99 {
		t.Fatalf("expected priority 99, got %v", prioOut["task"])
	}

	// Reopen accepted T1 -> T1 becomes reopened, downstream T2 marked needs_recheck.
	t1Cur, err := st.GetTask(ctx, "iter-act", "T1")
	if err != nil {
		t.Fatalf("get T1: %v", err)
	}
	reopenOut := mustCallViewJSON(t, reg, "ui.iteration.task.reopen", map[string]any{
		"iterationId":     "iter-act",
		"taskId":          "T1",
		"expectedVersion": t1Cur.Version,
		"reason":          "Missed edge case",
	})
	if reopenOut["task"].(map[string]any)["status"] != "reopened" {
		t.Fatalf("expected reopened status, got %v", reopenOut["task"])
	}
	t2After, err := st.GetTask(ctx, "iter-act", "T2")
	if err != nil || !t2After.NeedsRecheck {
		t.Fatalf("expected T2 marked needs_recheck, got %+v err=%v", t2After, err)
	}

	// Skip T2.
	skipOut := mustCallViewJSON(t, reg, "ui.iteration.task.skip", map[string]any{
		"iterationId": "iter-act",
		"taskId":      "T2",
		"reason":      "Not needed now",
	})
	if skipOut["task"].(map[string]any)["status"] != "skipped" {
		t.Fatalf("expected skipped status, got %v", skipOut["task"])
	}

	// Reject without reason must fail.
	rawBad, _ := json.Marshal(map[string]any{"iterationId": "iter-act", "taskId": "T1", "reason": "   "})
	if _, err := callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-d1c",
		View:     IterationsViewID,
		Method:   "ui.iteration.task.reject",
		Params:   rawBad,
		Context:  humanViewCtx(),
	}); err == nil {
		t.Fatalf("expected reject without reason to fail")
	}

	// Non-human actor must be rejected on write endpoints.
	rawSkip, _ := json.Marshal(map[string]any{"iterationId": "iter-act", "taskId": "T1"})
	if _, err := callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-d1c",
		View:     IterationsViewID,
		Method:   "ui.iteration.task.skip",
		Params:   rawSkip,
		Context: gatewayplugin.ViewContext{
			Actor:    "agent",
			Operator: "worker-1",
			View:     IterationsViewID,
		},
	}); err == nil {
		t.Fatalf("expected spoofed agent actor to be rejected")
	}
}

func TestD1cLifecyclePauseResumeTerminateDelete(t *testing.T) {
	a, reg := newTestViewApp(t)
	ctx := context.Background()
	st, err := a.Store()
	if err != nil {
		t.Fatalf("Store: %v", err)
	}

	_, err = st.CreateIteration(ctx, domain.Iteration{
		ID:               "iter-life",
		Title:            "Lifecycle Iteration",
		Direction:        "Test lifecycle",
		Status:           domain.IterationRunning,
		MaxConcurrency:   2,
		VerificationMode: domain.VerifyNone,
	}, "ev-iter-life", "human:owner")
	if err != nil {
		t.Fatalf("CreateIteration: %v", err)
	}

	// 1. Pause scheduling -> Resume
	ps := mustCallViewJSON(t, reg, "ui.iteration.lifecycle.pause-scheduling", map[string]any{
		"iterationId": "iter-life",
		"reason":      "Finish current work",
	})
	if ps["result"].(map[string]any)["status"] != "paused_scheduling" {
		t.Fatalf("expected paused_scheduling, got %v", ps)
	}

	// 2. Escalate to pause immediate -> Resume
	pi := mustCallViewJSON(t, reg, "ui.iteration.lifecycle.pause-immediate", map[string]any{
		"iterationId": "iter-life",
		"reason":      "Stop right away",
	})
	if pi["result"].(map[string]any)["status"] != "paused_immediate" {
		t.Fatalf("expected paused_immediate, got %v", pi)
	}

	resumed := mustCallViewJSON(t, reg, "ui.iteration.lifecycle.resume", map[string]any{
		"iterationId": "iter-life",
	})
	if resumed["result"].(map[string]any)["status"] != "running" {
		t.Fatalf("expected running after resume, got %v", resumed)
	}

	// 3. Terminate without confirmation must fail.
	rawUnconfirmed, _ := json.Marshal(map[string]any{
		"iterationId": "iter-life",
		"confirmed":   false,
	})
	if _, err := callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-d1c",
		View:     IterationsViewID,
		Method:   "ui.iteration.lifecycle.terminate",
		Params:   rawUnconfirmed,
		Context:  humanViewCtx(),
	}); err == nil {
		t.Fatalf("expected unconfirmed terminate to fail")
	}

	// 4. Request confirmation -> Terminate
	confTerm := mustCallViewJSON(t, reg, "ui.iteration.lifecycle.confirm.request", map[string]any{
		"iterationId": "iter-life",
		"action":      "terminate",
		"reason":      "Done for today",
	})
	termConfID := confTerm["confirmation"].(map[string]any)["confirmationId"].(string)
	termRes := mustCallViewJSON(t, reg, "ui.iteration.lifecycle.terminate", map[string]any{
		"iterationId":    "iter-life",
		"confirmationId": termConfID,
		"confirmed":      true,
		"reason":         "Done for today",
	})
	if termRes["result"].(map[string]any)["status"] != "terminated" {
		t.Fatalf("expected terminated, got %v", termRes)
	}

	// 5. Request confirmation -> Delete
	confDel := mustCallViewJSON(t, reg, "ui.iteration.lifecycle.confirm.request", map[string]any{
		"iterationId": "iter-life",
		"action":      "delete",
		"reason":      "Clean up",
	})
	delConfID := confDel["confirmation"].(map[string]any)["confirmationId"].(string)
	delRes := mustCallViewJSON(t, reg, "ui.iteration.lifecycle.delete", map[string]any{
		"iterationId":    "iter-life",
		"confirmationId": delConfID,
		"confirmed":      true,
		"reason":         "Clean up",
	})
	if delRes["result"].(map[string]any)["deleted"] != true {
		t.Fatalf("expected deleted=true, got %v", delRes)
	}
}
