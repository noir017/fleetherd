package runprofile

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/limits"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
)

func TestNoReportBeforeTheFirstHoursHaveBegun(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t, time.Date(2026, 12, 29, 20, 0, 0, 0, time.UTC))
	seedDraftIteration(t, ctx, h.st, "it", "", false)
	addTask(t, ctx, h.st, "it", "T1", domain.SourceManual, domain.TaskQueued)
	addTask(t, ctx, h.st, "it", "T2", domain.SourceManual, domain.TaskQueued)
	if _, err := h.profMgr.ApplyPreset(ctx, "it", PresetChecklist, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := h.limMgr.SetConfig(ctx, limits.Config{IterationID: "it", Timezone: "UTC", Windows: []limits.TimeWindow{{Start: "23:00", End: "08:00"}}}); err != nil {
		t.Fatal(err)
	}
	started, err := h.profMgr.StartIteration(ctx, StartRequest{IterationID: "it", Actor: "human:alice"})
	if err != nil {
		t.Fatal(err)
	}
	if started.Evaluation.RuntimeState != StateWaitingLimit || started.Evaluation.Report != nil {
		t.Fatalf("its hours have not begun, so they have not ended: %+v", started.Evaluation)
	}
	finishTask(t, ctx, h.st, "it", "T1", domain.TaskAccepted)
	res, err := h.profMgr.Evaluate(ctx, "it", "window_end")
	if err != nil {
		t.Fatal(err)
	}
	if res.Report == nil || res.Report.StopReason != StopReasonOutsideTimeWindow {
		t.Fatalf("after work was done the end of its hours is reported, got %+v", res.Report)
	}
}

type blockedWaker struct{ code string }

func (w *blockedWaker) Wake(context.Context, scheduler.WakeRequest) (scheduler.WakeResult, error) {
	return scheduler.WakeResult{Blocked: []scheduler.BlockedItem{{Code: w.code, Scope: scheduler.GateScopeIteration}}}, nil
}

func TestEveryWayDispatchIsBlockedSaysWhy(t *testing.T) {
	ctx := context.Background()
	for _, tc := range []struct{ code, zh, next string }{
		{StopReasonGrantRevoked, "启动授权已收回", "重新授权"},
		{StopReasonGrantMissing, "还没有启动授权", "重新授权"},
		{StopReasonNoWorker, "没有可用的执行者", ""},
		{StopReasonNoApprovedPlan, "计划还没批准", "批准计划"},
	} {
		h := newHarness(t, time.Date(2026, 12, 29, 2, 0, 0, 0, time.UTC))
		seedDraftIteration(t, ctx, h.st, "it", "", false)
		addTask(t, ctx, h.st, "it", "T1", domain.SourceManual, domain.TaskQueued)
		if _, err := h.profMgr.ApplyPreset(ctx, "it", PresetChecklist, nil); err != nil {
			t.Fatal(err)
		}
		h.profMgr.waker = &blockedWaker{tc.code}
		res, err := h.profMgr.StartIteration(ctx, StartRequest{IterationID: "it", Actor: "human:alice"})
		if err != nil {
			t.Fatal(err)
		}
		rep := res.Evaluation.Report
		if rep == nil || !strings.Contains(rep.SummaryText, tc.zh) || !strings.Contains(rep.NextStep, tc.next) {
			t.Fatalf("%s: %+v", tc.code, rep)
		}
		if en := StopReasonLabelLocale(tc.code, "en"); en == StopReasonLabelLocale("", "en") {
			t.Fatalf("%s has no English words", tc.code)
		}
	}

	h := newHarness(t, time.Date(2026, 12, 29, 2, 0, 0, 0, time.UTC))
	seedDraftIteration(t, ctx, h.st, "it", "", false)
	addTask(t, ctx, h.st, "it", "T1", domain.SourceManual, domain.TaskQueued)
	if _, err := h.profMgr.ApplyPreset(ctx, "it", PresetChecklist, nil); err != nil {
		t.Fatal(err)
	}
	h.profMgr.waker = &blockedWaker{codeSharedDirBusy}
	res, err := h.profMgr.StartIteration(ctx, StartRequest{IterationID: "it", Actor: "human:alice"})
	if err != nil {
		t.Fatal(err)
	}
	if res.Evaluation.Report != nil {
		t.Fatalf("waiting its turn in a shared directory is no stop: %+v", res.Evaluation.Report)
	}
}

func TestTryingAnAgentAgainIsNoNewStop(t *testing.T) {
	sum := CompletionSummary{StopReason: limits.CodeQuotaExhausted, NextWakeAt: 1000}
	first := buildReportKey("it", sum)
	sum.NextWakeAt = 2000
	if buildReportKey("it", sum) != first {
		t.Fatal("only the time of the next try has changed")
	}
	sum.StopReason = StopReasonOutsideTimeWindow
	first = buildReportKey("it", sum)
	sum.NextWakeAt = 3000
	if buildReportKey("it", sum) == first {
		t.Fatal("the end of another night's hours is another stop")
	}
}

func TestWhatTheLastTurnUsedIsCountedAfterTheStop(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t, time.Date(2026, 12, 29, 2, 0, 0, 0, time.UTC))
	seedDraftIteration(t, ctx, h.st, "it", "", false)
	addTask(t, ctx, h.st, "it", "T1", domain.SourceManual, domain.TaskQueued)
	if _, err := h.profMgr.ApplyPreset(ctx, "it", PresetChecklist, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := h.profMgr.StartIteration(ctx, StartRequest{IterationID: "it", Actor: "human:alice"}); err != nil {
		t.Fatal(err)
	}
	finishTask(t, ctx, h.st, "it", "T1", domain.TaskAccepted)
	if res, err := h.profMgr.Evaluate(ctx, "it", "accepted"); err != nil || !res.Completed {
		t.Fatalf("expected completion, got %+v, %v", res, err)
	}
	owed, err := h.st.ListOwedReportCards(ctx)
	if err != nil || len(owed) != 1 {
		t.Fatalf("one card is owed, got %d, %v", len(owed), err)
	}
	if err := h.st.MarkReportCardSent(ctx, owed[0].ID); err != nil {
		t.Fatal(err)
	}
	spend := func(key string) {
		t.Helper()
		if _, err := h.st.RecordUsage(ctx, domain.UsageRecord{IterationID: "it", Scope: domain.UsageScopeReviewer, DayKey: "2026-12-29", TotalTokens: 1200, IdempotencyKey: key}); err != nil {
			t.Fatal(err)
		}
		if err := h.profMgr.CountLateUsage(ctx); err != nil {
			t.Fatal(err)
		}
	}
	spend("the reviewer's turn ends")
	owed, _ = h.st.ListOwedReportCards(ctx)
	if len(owed) != 1 || owed[0].ReviewerTokens != 1200 || !strings.Contains(owed[0].SummaryText, "1200") {
		t.Fatalf("the card is owed again with the right figures, got %+v", owed)
	}
	if err := h.st.MarkReportCardSent(ctx, owed[0].ID); err != nil {
		t.Fatal(err)
	}
	h.clk.Advance(time.Hour)
	spend("a question the person asks an hour later")
	if owed, _ = h.st.ListOwedReportCards(ctx); len(owed) != 0 {
		t.Fatalf("what is used an hour later is not what the iteration took: %+v", owed)
	}
}
