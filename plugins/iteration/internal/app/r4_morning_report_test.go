package app

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/limits"
	"github.com/noir017/fleetherd/plugins/iteration/internal/runprofile"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func TestR4MorningReportWindowEndAndStuckDedup(t *testing.T) {
	ctx := context.Background()
	fixedNow := time.Date(2026, 12, 29, 10, 0, 0, 0, time.UTC)

	st, err := store.Open(ctx, t.TempDir(), store.Options{Now: func() time.Time { return fixedNow }})
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	a := New(Options{Now: func() time.Time { return fixedNow }})
	a.store = st

	seedD2cIteration(t, st, "iter-morning", "Overnight refactor")
	it, err := st.GetIteration(ctx, "iter-morning")
	if err != nil {
		t.Fatalf("get iteration: %v", err)
	}

	// Seed 4 tasks: 1 accepted, 1 pending_accept, 1 blocked, 1 queued.
	for _, spec := range []struct {
		id, title string
		status    domain.TaskStatus
		wait      string
	}{
		{"t-acc", "Auth cleanup", domain.TaskAccepted, ""},
		{"t-pa", "API docs", domain.TaskPendingAccept, "ready for human review"},
		{"t-blk", "Schema migration", domain.TaskBlocked, "needs manual decision"},
		{"t-q", "Cache layer", domain.TaskQueued, ""},
	} {
		if _, _, err := st.CreateTask(ctx, domain.Task{
			ID:          spec.id,
			IterationID: it.ID,
			Title:       spec.title,
			Kind:        domain.TaskKindComplete,
			Status:      spec.status,
			WaitReason:  spec.wait,
			Source:      domain.SourceManual,
		}, "ev-create-"+spec.id, "human:owner"); err != nil {
			t.Fatalf("create task %s: %v", spec.id, err)
		}
	}

	// Record token usage.
	if _, err := st.RecordUsage(ctx, domain.UsageRecord{
		IterationID:    it.ID,
		Scope:          domain.UsageScopeWorker,
		TaskID:         "t-acc",
		DayKey:         "2026-12-29",
		InputTokens:    1200,
		OutputTokens:   800,
		TotalTokens:    2000,
		IdempotencyKey: "usage-morning-1",
		RecordedAt:     fixedNow.UnixMilli(),
	}); err != nil {
		t.Fatalf("record usage: %v", err)
	}

	limMgr := limits.NewManager(limits.Dependencies{
		Store: st,
		Now:   func() time.Time { return fixedNow },
	})
	if _, err := limMgr.SetConfig(ctx, limits.Config{
		IterationID: it.ID,
		Timezone:    "UTC",
		Windows: []limits.TimeWindow{
			{Start: "22:00", End: "06:00"},
		},
	}); err != nil {
		t.Fatalf("set limits: %v", err)
	}

	var reports []runprofile.CompletionSummary
	rpMgr := runprofile.NewManager(runprofile.Dependencies{
		Store:  st,
		Limits: limMgr,
		Now:    func() time.Time { return fixedNow },
		OnReport: func(_ context.Context, _ domain.Iteration, sum runprofile.CompletionSummary) {
			reports = append(reports, sum)
		},
	})

	// 1. First Evaluate outside time window -> emits 1 report.
	res1, err := rpMgr.Evaluate(ctx, it.ID, "window_end")
	if err != nil {
		t.Fatalf("evaluate 1: %v", err)
	}
	if res1.RuntimeState != runprofile.StateWaitingLimit || res1.WaitReason != limits.CodeOutsideTimeWindow {
		t.Fatalf("expected waiting_limit/outside_time_window, got %s/%s", res1.RuntimeState, res1.WaitReason)
	}
	if res1.Report == nil {
		t.Fatalf("expected morning report on window end, got nil")
	}
	if len(reports) != 1 {
		t.Fatalf("expected 1 OnReport notification, got %d", len(reports))
	}
	rep := res1.Report
	if rep.SucceededCount != 1 || rep.PendingAcceptCount != 1 || rep.BlockedCount != 1 || rep.WaitingHumanCount != 2 {
		t.Fatalf("unexpected counts: %+v", rep)
	}
	if rep.Usage.TotalTokens != 2000 || rep.NextWakeAt == 0 || rep.NextStep == "" {
		t.Fatalf("missing tokens/nextWakeAt/nextStep: %+v", rep)
	}
	if !strings.Contains(rep.SummaryText, "已收 1 件") || !strings.Contains(rep.SummaryText, "待收 1 件") || !strings.Contains(rep.SummaryText, "受阻 1 件") {
		t.Fatalf("summaryText missing core counts: %q", rep.SummaryText)
	}

	// 2. Second Evaluate in same state -> MUST NOT duplicate report or notification.
	res2, err := rpMgr.Evaluate(ctx, it.ID, "window_end_retry")
	if err != nil {
		t.Fatalf("evaluate 2: %v", err)
	}
	if !res2.ReportAlreadySent {
		t.Fatalf("expected ReportAlreadySent=true on repeated evaluate")
	}
	if len(reports) != 1 {
		t.Fatalf("expected OnReport still 1 (no duplicate), got %d", len(reports))
	}

	// 3. Outcomes view exposes the morning report cleanly.
	outRaw, err := a.handleViewIterationOutcomes(ctx, humanViewReq("ui.iteration.outcomes", map[string]any{
		"iterationId": it.ID,
	}))
	if err != nil {
		t.Fatalf("outcomes view: %v", err)
	}
	outMap := outRaw.(map[string]any)
	sum, ok := outMap["completionSummary"].(*outcomesCompletionSummary)
	if !ok || sum == nil {
		t.Fatalf("expected completionSummary in outcomes view, got %T %v", outMap["completionSummary"], outMap["completionSummary"])
	}
	if sum.StopReason != runprofile.StopReasonOutsideTimeWindow || sum.PendingAcceptCount != 1 || sum.BlockedCount != 1 || sum.NextStep == "" {
		t.Fatalf("unexpected outcomes summary: %+v", sum)
	}

	// 4. Now remove queued task & time window -> stuck waiting_human -> emits a new report once.
	if _, err := st.UpdateTaskStatus(ctx, it.ID, "t-q", 1, domain.TaskCancelled, "", "ev-cancel-q", "human:owner"); err != nil {
		t.Fatalf("cancel t-q: %v", err)
	}
	if _, err := limMgr.SetConfig(ctx, limits.Config{IterationID: it.ID, Timezone: "UTC"}); err != nil {
		t.Fatalf("clear limits: %v", err)
	}
	res3, err := rpMgr.Evaluate(ctx, it.ID, "stuck_check")
	if err != nil {
		t.Fatalf("evaluate 3: %v", err)
	}
	if res3.RuntimeState != runprofile.StateWaitingHuman || res3.Report == nil || res3.Report.StopReason != runprofile.StopReasonWaitingHuman {
		t.Fatalf("expected waiting_human report, got state=%s report=%+v", res3.RuntimeState, res3.Report)
	}
	if len(reports) != 2 {
		t.Fatalf("expected 2 OnReport notifications after state change, got %d", len(reports))
	}
	// Repeated stuck evaluate does not duplicate.
	if _, err := rpMgr.Evaluate(ctx, it.ID, "stuck_check_2"); err != nil {
		t.Fatalf("evaluate 4: %v", err)
	}
	if len(reports) != 2 {
		t.Fatalf("expected 2 OnReport notifications (deduped), got %d", len(reports))
	}
}
