package app

import (
	"context"
	"database/sql"
	"testing"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// The board says what each record holds and no more: a run whose result never reached the plugin is not
// delivered, whatever commit its worktree ended on; a dependency counts until its task is accepted.
func TestD1cBoardRowFactsAndCurrentTasks(t *testing.T) {
	a, reg := newTestViewApp(t)
	ctx := context.Background()
	st, err := a.Store()
	if err != nil {
		t.Fatalf("Store: %v", err)
	}
	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID: "iter-facts", Title: "Facts", Status: domain.IterationRunning, MaxConcurrency: 2, VerificationMode: domain.VerifyAll,
	}, "ev-iter-facts", "human:owner"); err != nil {
		t.Fatalf("CreateIteration: %v", err)
	}
	for _, task := range []domain.Task{
		{IterationID: "iter-facts", ID: "S1", Title: "Stuck after work", Status: domain.TaskRunning, Source: domain.SourceManual, Priority: 5},
		{IterationID: "iter-facts", ID: "S2", Title: "Delivered", Status: domain.TaskVerifying, Source: domain.SourceManual},
		{IterationID: "iter-facts", ID: "S3", Title: "Waits for S1", Status: domain.TaskQueued, Source: domain.SourceManual},
	} {
		if _, _, err := st.CreateTask(ctx, task, "ev-"+task.ID, "human:owner"); err != nil {
			t.Fatalf("CreateTask %s: %v", task.ID, err)
		}
	}
	if err := st.WithTx(ctx, func(tx *sql.Tx) error {
		return st.ReplaceEdgesTx(ctx, tx, "iter-facts", []domain.TaskEdge{{IterationID: "iter-facts", TaskID: "S3", DependsOnTaskID: "S1"}})
	}); err != nil {
		t.Fatalf("ReplaceEdgesTx: %v", err)
	}
	for _, att := range []domain.TaskAttempt{
		{IterationID: "iter-facts", TaskID: "S1", Role: domain.RoleWorker, AgentID: "gwt", Status: domain.AttemptFailed},
		{IterationID: "iter-facts", TaskID: "S2", Role: domain.RoleWorker, AgentID: "cx", Status: domain.AttemptSucceeded, Summary: "Wrote the parser"},
	} {
		if _, _, err := st.CreateAttempt(ctx, att, "ev-att-"+att.TaskID, "system"); err != nil {
			t.Fatalf("CreateAttempt %s: %v", att.TaskID, err)
		}
	}
	for _, sess := range []store.AttemptSession{
		{IterationID: "iter-facts", TaskID: "S1", AttemptNo: 1, TopicKey: "tk-s1", TopicID: "topic-s1", AgentID: "gwt", Host: "local", Purpose: "work",
			OpenOperationID: "op-s1", State: store.SessionStateFailed, ControlStatus: "normal", OutcomeReason: "missing_receipt_exhausted"},
		{IterationID: "iter-facts", TaskID: "S2", AttemptNo: 1, TopicKey: "tk-s2", TopicID: "topic-s2", AgentID: "cx", Host: "local", Purpose: "work",
			OpenOperationID: "op-s2", State: store.SessionStateSucceeded, ControlStatus: "normal", OutcomeReason: "receipt_submitted",
			ReceiptID: "r-s2", ReceiptSummary: "Wrote the parser", ReceiptAt: 1000},
	} {
		if _, _, err := st.CreateAttemptSession(ctx, sess); err != nil {
			t.Fatalf("CreateAttemptSession %s: %v", sess.TaskID, err)
		}
	}
	if _, err := st.UpsertTaskGitRecord(ctx, store.TaskGitRecord{
		ID: "git-s1", IterationID: "iter-facts", TaskID: "S1", AttemptNo: 1, Host: "local", RepoRoot: "/tmp/repo",
		BaseCommit: "base000", HeadCommit: "7c6c01c6", ChangedFilesJSON: `["a","b","c","d"]`,
	}); err != nil {
		t.Fatalf("UpsertTaskGitRecord: %v", err)
	}

	board := mustCallViewJSON(t, reg, "ui.iteration.board", map[string]any{"iterationId": "iter-facts"})
	cards := map[string]map[string]any{}
	for _, col := range board["columns"].([]any) {
		for _, c := range col.(map[string]any)["tasks"].([]any) {
			card := c.(map[string]any)
			cards[card["id"].(string)] = card
		}
	}
	s1 := cards["S1"]
	run := s1["lastRun"].(map[string]any)
	if run["delivered"] != false || run["outcomeReason"] != "missing_receipt_exhausted" || run["topicId"] != "topic-s1" || run["agentId"] != "gwt" {
		t.Fatalf("S1 run: %v", run)
	}
	if _, has := run["summary"]; has {
		t.Fatalf("an undelivered run must carry no submitted summary: %v", run)
	}
	if s1["headCommit"] != "7c6c01c6" || int(s1["changedFileCount"].(float64)) != 4 {
		t.Fatalf("S1 git facts: %v", s1)
	}
	run2 := cards["S2"]["lastRun"].(map[string]any)
	if run2["delivered"] != true || run2["summary"] != "Wrote the parser" {
		t.Fatalf("S2 run: %v", run2)
	}
	deps := cards["S3"]["dependsOn"].([]any)
	if len(deps) != 1 || deps[0] != "S1" {
		t.Fatalf("S3 dependsOn: %v", cards["S3"]["dependsOn"])
	}
	if _, has := cards["S2"]["dependsOn"]; has {
		t.Fatalf("S2 has no prerequisites: %v", cards["S2"])
	}

	list := mustCallViewJSON(t, reg, "ui.iterations.list", map[string]any{})
	var current []any
	for _, it := range list["iterations"].([]any) {
		if row := it.(map[string]any); row["id"] == "iter-facts" {
			current, _ = row["current"].([]any)
		}
	}
	if len(current) != 2 {
		t.Fatalf("current tasks: %v", current)
	}
	first := current[0].(map[string]any)
	if first["id"] != "S1" || first["agentId"] != "gwt" || first["status"] != "running" {
		t.Fatalf("first current task: %v", first)
	}
	if second := current[1].(map[string]any); second["id"] != "S2" || second["status"] != "verifying" {
		t.Fatalf("second current task: %v", second)
	}
}
