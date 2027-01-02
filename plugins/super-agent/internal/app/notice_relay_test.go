package app

import (
	"context"
	"strings"
	"testing"
	"time"

	sdk "github.com/noir017/fleetherd/sdk/go"
)

func startRelayApp(t *testing.T, dataDir string, wait time.Duration) (*fakeGateway, *App, func()) {
	t.Helper()
	g := newFakeGateway(t)
	g.primaryControl = sdk.TopicControlStatusActive
	g.onNewApp = func(a *App) { a.noticeWait = wait }
	a, cleanup := g.startApp(dataDir, nil, nil)
	a.waitReady(context.Background())
	return g, a, cleanup
}

func (g *fakeGateway) endPrimary(a *App, status sdk.TopicTurnStatus, reply string) {
	a.onDutyTopicTurnEnded(context.Background(), sdk.TopicTurnRecord{
		TopicID: "web:main/primary", Status: status, Reply: reply, StartedAt: time.Now().UnixMilli(),
	})
}

const rawNotice = `迭代停了 5 件\n状态指纹：manager_failed|t69:review\n原因：网关重启\n- alertKey: iteration:x`

func TestNoticeIsToldByTheMainAgent(t *testing.T) {
	g, a, cleanup := startRelayApp(t, t.TempDir(), time.Hour)
	defer cleanup()
	failTopic(a, 1)
	duty := a.currentDutyTopicID()
	res := g.callActionFrom(duty, "duty.notify", map[string]any{"tier": "important", "summary": "长期迭代卡住", "detail": rawNotice})
	if res["delivered"] != true {
		t.Fatalf("expected the notice to count as delivered: %+v", res)
	}
	got := g.deliveredMessages()
	if len(got) != 1 || got[0].NoticeOnly || got[0].TopicID != "web:main/primary" || got[0].SourceTopicID == "" {
		t.Fatalf("expected one message to the main agent, got %+v", got)
	}
	for _, want := range []string{"长期迭代卡住", "迭代停了 5 件\n原因：网关重启", "](?t=duty-1)", "Only your reply reaches the user"} {
		if !strings.Contains(got[0].Text, want) {
			t.Errorf("the main agent was not given %q:\n%s", want, got[0].Text)
		}
	}
	for _, bad := range []string{"状态指纹", "manager_failed", "alertKey", `\n`} {
		if strings.Contains(got[0].Text, bad) {
			t.Errorf("internal field %q went along:\n%s", bad, got[0].Text)
		}
	}
	if shown := got[0].Display.Translations["zh-CN"]; !strings.HasPrefix(shown, "↳ [值班 ") || !strings.HasSuffix(shown, "(?t=duty-1) 交来一件事") {
		t.Errorf("the page shows one line in its place, got %q", shown)
	}

	// A turn that was under way when it came in does not settle it; the one that answers it does.
	st, _ := a.requireStore()
	a.onDutyTopicTurnEnded(context.Background(), sdk.TopicTurnRecord{TopicID: "web:main/primary", Status: sdk.TopicTurnStatusDone, Reply: "x", StartedAt: 1})
	if left, _ := st.ListNoticeRelays(context.Background()); len(left) != 1 {
		t.Fatalf("settled by an earlier turn, left=%d", len(left))
	}
	g.endPrimary(a, sdk.TopicTurnStatusDone, "长期迭代停了，要我重试吗？")
	if left, _ := st.ListNoticeRelays(context.Background()); len(left) != 0 || len(g.deliveredMessages()) != 1 {
		t.Fatalf("expected it told once, left=%d deliveries=%d", len(left), len(g.deliveredMessages()))
	}
}

func TestNoticeIsPostedWhenTheMainAgentDoesNotTellIt(t *testing.T) {
	posted := func(t *testing.T, g *fakeGateway, n int) {
		t.Helper()
		waitForCondition(t, 3*time.Second, "the notice is posted as it stands", func() bool { return len(g.deliveredMessages()) == n })
		last := g.deliveredMessages()[n-1]
		if !last.NoticeOnly || last.LocalizedText == nil || last.LocalizedText.Translations["zh-CN"] != "[重要] 磁盘快满了" {
			t.Fatalf("unexpected fallback: %+v", last)
		}
	}
	notify := map[string]any{"tier": "important", "summary": "磁盘快满了"}

	t.Run("its turn failed", func(t *testing.T) {
		g, a, cleanup := startRelayApp(t, t.TempDir(), time.Hour)
		defer cleanup()
		g.callAction("duty.notify", notify)
		g.endPrimary(a, sdk.TopicTurnStatusFailed, "")
		posted(t, g, 2)
		g.endPrimary(a, sdk.TopicTurnStatusFailed, "")
		if n := len(g.deliveredMessages()); n != 2 {
			t.Fatalf("posted twice: %d", n)
		}
	})
	t.Run("it did not answer in time", func(t *testing.T) {
		g, _, cleanup := startRelayApp(t, t.TempDir(), 50*time.Millisecond)
		defer cleanup()
		g.callAction("duty.notify", notify)
		posted(t, g, 2)
	})
	t.Run("it is paused", func(t *testing.T) {
		g, _, cleanup := startRelayApp(t, t.TempDir(), time.Hour)
		defer cleanup()
		g.mu.Lock()
		g.primaryControl = sdk.TopicControlStatusPaused
		g.mu.Unlock()
		g.callAction("duty.notify", notify)
		posted(t, g, 1)
	})
	t.Run("the plugin restarted in between", func(t *testing.T) {
		dir := t.TempDir()
		g, _, cleanup := startRelayApp(t, dir, time.Hour)
		g.callAction("duty.notify", notify)
		cleanup()
		g, _, cleanup = startRelayApp(t, dir, 50*time.Millisecond)
		defer cleanup()
		posted(t, g, 1)
	})
}

func TestUrgentNoticeDoesNotWaitForTheMainAgent(t *testing.T) {
	g, a, cleanup := startRelayApp(t, t.TempDir(), 50*time.Millisecond)
	defer cleanup()
	g.callAction("duty.notify", map[string]any{"tier": "urgent", "summary": "数据库挂了"})
	got := g.deliveredMessages()
	if len(got) != 2 || !got[0].Urgent || !got[0].NoticeOnly || got[1].NoticeOnly || !strings.Contains(got[1].Text, "sent the text above already") {
		t.Fatalf("expected the push first and the main agent after it, got %+v", got)
	}
	g.endPrimary(a, sdk.TopicTurnStatusFailed, "")
	time.Sleep(120 * time.Millisecond)
	if n := len(g.deliveredMessages()); n != 2 {
		t.Fatalf("an urgent notice was posted again: %d", n)
	}
}
