package runprofile

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func TestEvaluateWaitsForGoalCheckTurnEndBeforeCompletion(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t, time.Date(2026, 12, 29, 10, 0, 0, 0, time.UTC))
	seedDraftIteration(t, ctx, h.st, "it-gc", "Ship clean W5", true)
	addTask(t, ctx, h.st, "it-gc", "T1", domain.SourceManual, domain.TaskQueued)
	if _, err := h.profMgr.ApplyPreset(ctx, "it-gc", PresetGoal, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := h.profMgr.StartIteration(ctx, StartRequest{IterationID: "it-gc", Actor: "human:alice"}); err != nil {
		t.Fatal(err)
	}
	finishTask(t, ctx, h.st, "it-gc", "T1", domain.TaskAccepted)

	// Simulate manager calling manager_goal_check(achieved=true) while its turn is still active
	// (usage for this final goal_check turn is not recorded until EventTopicTurnEnded).
	if _, err := h.st.UpsertManagerSession(ctx, store.ManagerSession{
		IterationID:  "it-gc",
		TopicID:      "topic-gc",
		TopicKey:     "web:main/topic-gc",
		ActiveTurnID: "turn-gc-final",
		GoalAchieved: true,
		GoalSummary:  "All goals met",
	}); err != nil {
		t.Fatal(err)
	}

	res, err := h.profMgr.Evaluate(ctx, "it-gc", "goal_check_tool")
	if err != nil {
		t.Fatalf("Evaluate while turn active: %v", err)
	}
	if res.Completed || res.RuntimeState != StateVerifyingGoal {
		t.Fatalf("expected StateVerifyingGoal while goal_check turn is still active, got completed=%v state=%s", res.Completed, res.RuntimeState)
	}

	// Now EventTopicTurnEnded records the final goal_check turn's tokens and clears ActiveTurnID.
	if _, err := h.st.RecordUsage(ctx, domain.UsageRecord{
		IterationID:    "it-gc",
		Scope:          domain.UsageScopeManager,
		DayKey:         h.st.TodayDayKey(),
		TotalTokens:    12345,
		IdempotencyKey: "usage-gc-final",
	}); err != nil {
		t.Fatal(err)
	}
	sess, err := h.st.GetManagerSession(ctx, "it-gc")
	if err != nil {
		t.Fatal(err)
	}
	sess.ActiveTurnID = ""
	if _, err := h.st.SaveManagerSession(ctx, sess); err != nil {
		t.Fatal(err)
	}

	res2, err := h.profMgr.Evaluate(ctx, "it-gc", "turn_ended")
	if err != nil {
		t.Fatalf("Evaluate after turn ended: %v", err)
	}
	if !res2.Completed {
		t.Fatalf("expected Completed after goal_check turn ended, got %+v", res2)
	}
	if res2.Summary == nil || res2.Summary.Usage.ManagerTokens < 12345 {
		t.Fatalf("expected completion summary to include final goal_check tokens (>=12345), got %+v", res2.Summary)
	}
}

func TestLocaleSummaryFormatting(t *testing.T) {
	sum := CompletionSummary{
		IterationID:       "iter-demo",
		StopReason:        "waiting_human",
		SucceededCount:    2,
		WaitingHumanCount: 1,
		TotalTasks:        3,
		Usage: CompletionUsageSummary{
			ManagerTokens:  1000,
			WorkerTokens:   2000,
			ReviewerTokens: 300,
			TotalTokens:    3300,
		},
	}
	en := FormatSummaryTextLocale(sum, "en")
	if !strings.Contains(en, "waiting for your decision") || !strings.Contains(en, "Total usage:") {
		t.Fatalf("expected English summary, got %q", en)
	}
	zh := FormatSummaryTextLocale(sum, "zh-CN")
	if !strings.Contains(zh, "等待你决定") || !strings.Contains(zh, "累计消耗") {
		t.Fatalf("expected Chinese summary, got %q", zh)
	}
	twSum := CompletionSummary{StopReason: "outside_time_window", NextWakeAt: 1767000000000}
	if got := FormatNextStepLocale(twSum, RunProfile{}, "en"); !strings.Contains(strings.ToLower(got), "window") && !strings.Contains(strings.ToLower(got), "resume") {
		t.Fatalf("unexpected en next step: %q", got)
	}
	if got := FormatNextStepLocale(twSum, RunProfile{}, "zh-CN"); !strings.Contains(got, "时段") && !strings.Contains(got, "自动继续") {
		t.Fatalf("unexpected zh next step: %q", got)
	}
}
