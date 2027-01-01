package app

import (
	"context"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"unicode/utf8"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/super-agent/internal/store"
)

func TestTruncateSummaryUTF8ChineseAndEmoji(t *testing.T) {
	input := "中文任务摘要：排查缓存超时问题🚀🎉🔥，并修复重连逻辑✅全部测试通过！"
	for _, max := range []int{0, 1, 2, 3, 5, 10, 16, 17, 18, 25, 100} {
		got := truncateSummary(input, max)
		if !utf8.ValidString(got) {
			t.Fatalf("truncateSummary(max=%d) produced invalid UTF-8: %q", max, got)
		}
		if max == 0 && got != "" {
			t.Fatalf("expected empty string for max=0, got %q", got)
		}
		if max > 0 && max < utf8.RuneCountInString(input) {
			if !strings.HasSuffix(got, "...") {
				t.Fatalf("expected ellipsis suffix for max=%d, got %q", max, got)
			}
			prefix := strings.TrimSuffix(got, "...")
			if utf8.RuneCountInString(prefix) != max {
				t.Fatalf("expected %d runes before ellipsis, got %d (%q)", max, utf8.RuneCountInString(prefix), got)
			}
		}
	}

	// Verify round-trip through SQLite (WorkRecord and DutyEvent) preserves valid UTF-8.
	st, err := store.Open(filepath.Join(t.TempDir(), "utf8.db"))
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	defer func() { _ = st.Close() }()
	ctx := context.Background()

	truncated := truncateSummary(input, 17)
	if _, err := st.UpsertWorkRecord(ctx, store.WorkRecord{
		ID:      "work-utf8",
		Title:   "中文测试",
		Status:  "completed",
		Summary: truncated,
		TopicID: "web:main/utf8-1",
		Role:    "ordinary",
	}); err != nil {
		t.Fatalf("UpsertWorkRecord: %v", err)
	}
	rec, ok, err := st.GetWorkRecord(ctx, "work-utf8")
	if err != nil || !ok {
		t.Fatalf("GetWorkRecord: ok=%v err=%v", ok, err)
	}
	if !utf8.ValidString(rec.Summary) || rec.Summary != truncated {
		t.Fatalf("DB work record summary invalid or corrupted: %q", rec.Summary)
	}

	ev, _, err := st.EnqueueDutyEvent(ctx, store.DutyEvent{
		DedupeKey: "utf8-test",
		Kind:      "turn_failed",
		TopicID:   "web#main#utf8-1",
		Summary:   truncateSummary("任务失败："+input, 20),
	})
	if err != nil {
		t.Fatalf("EnqueueDutyEvent: %v", err)
	}
	gotEv, ok, err := st.GetDutyEvent(ctx, ev.ID)
	if err != nil || !ok {
		t.Fatalf("GetDutyEvent: ok=%v err=%v", ok, err)
	}
	if !utf8.ValidString(gotEv.Summary) {
		t.Fatalf("DB duty event summary invalid UTF-8: %q", gotEv.Summary)
	}
}

func TestDuplicateTurnEndedReportsOnceAndMatchesLegacyWatch(t *testing.T) {
	gw := newFakeGateway(t)
	gw.addOrdinaryTopic("web:main/dup-1", "重复事件测试", "已完成：任务交付完成🎉")
	a, cancel := gw.startApp(t.TempDir(), map[string]any{}, nil)
	defer cancel()
	a.waitReady(context.Background())

	st, err := a.requireStore()
	if err != nil {
		t.Fatalf("requireStore: %v", err)
	}
	ctx := context.Background()

	// Insert a legacy-format watch row (web:main/dup-1 with empty conversation_key).
	if _, _, err := st.UpsertWatch(ctx, store.WatchRecord{
		TopicID:       "web:main/dup-1",
		WorkID:        "work-dup-1",
		Level:         "focus",
		SourceTopicID: "web:main/primary",
		TopicLink:     "?t=dup-1",
		Title:         "重复事件测试",
		Status:        "active",
	}); err != nil {
		t.Fatalf("UpsertWatch: %v", err)
	}

	turn := sdk.TopicTurnRecord{
		TopicID: "web#main#dup-1",
		TurnID:  "turn-dup-1",
		Status:  sdk.TopicTurnStatusDone,
		Reply:   "已完成：任务交付完成🎉",
	}

	// Fire 4 concurrent + 1 sequential duplicate turn-ended events using web#main#<id> format.
	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			a.onDutyTopicTurnEnded(ctx, turn)
		}()
	}
	wg.Wait()
	a.onDutyTopicTurnEnded(ctx, turn)

	delivered := gw.deliveredMessages()
	if len(delivered) != 1 {
		t.Fatalf("expected exactly 1 completion report, got %d: %+v", len(delivered), delivered)
	}
	if !strings.Contains(delivered[0].Text, "?t=dup-1") {
		t.Fatalf("report missing original topic link: %q", delivered[0].Text)
	}
	if !utf8.ValidString(delivered[0].Text) {
		t.Fatalf("report text is invalid UTF-8: %q", delivered[0].Text)
	}

	w, ok, err := st.GetWatch(ctx, "web#main#dup-1")
	if err != nil || !ok || w.Status != "completed" {
		t.Fatalf("expected completed watch, got ok=%v status=%s err=%v", ok, w.Status, err)
	}
}

