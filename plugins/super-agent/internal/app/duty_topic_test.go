package app

import (
	"context"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/super-agent/internal/store"
)

func startDutyApp(t *testing.T, dataDir string) (*fakeGateway, *App, func()) {
	t.Helper()
	g := newFakeGateway(t)
	a, cleanup := g.startApp(dataDir, nil, nil)
	a.waitReady(context.Background())
	return g, a, cleanup
}

// failTopic queues a duty event, as a failed turn in an ordinary topic does.
func failTopic(a *App, n int) {
	a.onDutyTopicTurnEnded(context.Background(), sdk.TopicTurnRecord{
		TopicID: "web:main/worker", TurnID: fmt.Sprintf("turn-%d", n), AgentID: "worker",
		Status: sdk.TopicTurnStatusFailed, FailureReason: "error", Error: "boom",
	})
}

func (g *fakeGateway) endDuty(a *App, status sdk.TopicTurnStatus) {
	a.onDutyTopicTurnEnded(context.Background(), sdk.TopicTurnRecord{TopicID: a.currentDutyTopicID(), TurnID: "d", Status: status, Reply: "ok"})
}

func (g *fakeGateway) dutyView(topicID string) (title string, collapsed bool) {
	wt := g.workTopic(topicID)
	if wt == nil {
		g.t.Fatalf("no work topic %s", topicID)
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if wt.line != "" {
		return wt.summary.Title + " | " + wt.line, wt.collapsed
	}
	return wt.summary.Title, wt.collapsed
}

func TestEachDutyBatchGetsItsOwnTopic(t *testing.T) {
	g, a, cleanup := startDutyApp(t, t.TempDir())
	defer cleanup()
	st, _ := a.requireStore()
	ctx := context.Background()

	failTopic(a, 1)
	first := a.currentDutyTopicID()
	// Arrives while the first batch is under way: it waits, and no second session is opened beside it.
	failTopic(a, 2)
	if n := len(g.dutyMessages()); n != 1 {
		t.Fatalf("expected one batch under way, got %d", n)
	}
	notice := g.callActionFrom(first, "duty.notify", map[string]any{"tier": "important", "summary": "CI 一直红，要你决定"})
	if notice["delivered"] != true {
		t.Fatalf("notice not delivered: %+v", notice)
	}
	if text := g.deliveredMessages()[0].Text; !strings.Contains(text, "](?t=duty-1)") {
		t.Fatalf("the notice must link the batch it came from, got %q", text)
	}
	g.endDuty(a, sdk.TopicTurnStatusDone)

	second := a.currentDutyTopicID()
	if second == first {
		t.Fatal("the second batch must have a topic of its own")
	}
	sends := g.dutyMessages()
	if len(sends) != 2 || sends[1].TopicID != second || !strings.Contains(sends[1].Text, "turn failed") {
		t.Fatalf("second batch not sent to its own topic: %+v", sends)
	}
	if len(g.resetCalls) != 0 {
		t.Fatalf("a new topic needs no reset, got %d", len(g.resetCalls))
	}
	title, collapsed := g.dutyView(first)
	if !strings.HasPrefix(title, "值班 ") || !strings.HasSuffix(title, " | CI 一直红，要你决定") || strings.Contains(title, "·") || collapsed {
		t.Fatalf("a batch with a notice says so and stays in the list: title=%q collapsed=%v", title, collapsed)
	}

	g.endDuty(a, sdk.TopicTurnStatusDone)
	title, collapsed = g.dutyView(second)
	if !strings.HasSuffix(title, " · 无新通知") || !collapsed {
		t.Fatalf("a batch without notices is put away at once: title=%q collapsed=%v", title, collapsed)
	}

	// The one with a notice goes after the archive delay.
	if pending, _ := st.HasPendingDutyTopicArchives(ctx); !pending {
		t.Fatal("expected the first topic to wait for its archive time")
	}
	a.sweepDueArchives(ctx, time.Now().Add(23*time.Hour).UnixMilli())
	if _, collapsed = g.dutyView(first); collapsed {
		t.Fatal("put away before its time")
	}
	a.sweepDueArchives(ctx, time.Now().Add(25*time.Hour).UnixMilli())
	if title, collapsed = g.dutyView(first); !collapsed || !strings.HasSuffix(title, " · CI 一直红，要你决定") {
		t.Fatalf("expected the first topic to be put away after the delay, its title saying how it ended: %q", title)
	}
}

func TestEarlierDutyTopicsStayDutys(t *testing.T) {
	g, a, cleanup := startDutyApp(t, t.TempDir())
	defer cleanup()
	ctx := context.Background()
	failTopic(a, 1)
	first := a.currentDutyTopicID()
	g.endDuty(a, sdk.TopicTurnStatusDone)
	failTopic(a, 2)

	// A failed turn there, a person's question say, neither ends the batch under way nor queues an event.
	a.onDutyTopicTurnEnded(ctx, sdk.TopicTurnRecord{TopicID: first, TurnID: "chat", Status: sdk.TopicTurnStatusFailed, Error: "x"})
	st, _ := a.requireStore()
	if pending, processing, _, _ := st.CountDutyEvents(ctx); pending != 0 || processing != 1 {
		t.Fatalf("expected the second batch untouched, pending=%d processing=%d", pending, processing)
	}
	// It still may not answer permission requests in the user's name.
	raw := []byte(`{"requestId":"r1","decision":"approve","reason":"x","mode":"chat_user"}`)
	if _, err := a.actionPermissionDecide(ctx, raw, sdk.SessionActionContext{Topic: first}); err == nil || !strings.Contains(err.Error(), "locked to duty_proxy") {
		t.Fatalf("expected an earlier duty topic to stay locked to duty_proxy, got %v", err)
	}
}

func TestFailedDutyBatchLeavesOneTopic(t *testing.T) {
	g, a, cleanup := startDutyApp(t, t.TempDir())
	defer cleanup()
	for n := 1; n <= 3; n++ {
		failTopic(a, n)
		g.endDuty(a, sdk.TopicTurnStatusFailed)
	}
	if len(g.workTopics) != 1 || len(g.resetCalls) != 2 {
		t.Fatalf("an agent that is down must not leave a topic per batch: topics=%d resets=%d", len(g.workTopics), len(g.resetCalls))
	}
	title, collapsed := g.dutyView(a.currentDutyTopicID())
	if strings.Contains(title, "·") || !strings.HasSuffix(title, " | 出错，没做完") || collapsed {
		t.Fatalf("unexpected failed topic: title=%q collapsed=%v", title, collapsed)
	}

	// A message that could not be sent leaves the topic for the next batch too, and the events in the queue.
	g.mu.Lock()
	g.sendFailLeft = 1
	g.mu.Unlock()
	failTopic(a, 4)
	st, _ := a.requireStore()
	if pending, _, _, _ := st.CountDutyEvents(context.Background()); pending != 1 {
		t.Fatalf("expected the event back in the queue, pending=%d", pending)
	}
	failTopic(a, 5)
	g.endDuty(a, sdk.TopicTurnStatusDone)
	if title, collapsed = g.dutyView(a.currentDutyTopicID()); len(g.workTopics) != 1 || !collapsed || !strings.HasSuffix(title, "无新通知") {
		t.Fatalf("expected the same topic to end well: topics=%d title=%q collapsed=%v", len(g.workTopics), title, collapsed)
	}
}

func TestDutyHeldByPersonAndReleasedByTermination(t *testing.T) {
	g, a, cleanup := startDutyApp(t, t.TempDir())
	defer cleanup()
	ctx := context.Background()
	failTopic(a, 1)
	first := a.currentDutyTopicID()
	a.onDutyControlChanged(ctx, first, "takeover", "taken_over", nil)
	g.endDuty(a, sdk.TopicTurnStatusDone)
	failTopic(a, 2)
	if len(g.dutyMessages()) != 1 {
		t.Fatal("a topic taken over must hold the next batch")
	}
	a.onDutyControlChanged(ctx, first, "handback", "active", nil)
	if len(g.dutyMessages()) != 2 {
		t.Fatal("handing it back must let the next batch start")
	}

	// Terminated in the middle: no turn event follows, and duty goes on with the next batch.
	failTopic(a, 3)
	a.onDutyControlChanged(ctx, a.currentDutyTopicID(), "terminate", "terminated", nil)
	if len(g.dutyMessages()) != 3 || len(g.workTopics) != 3 {
		t.Fatalf("expected a third batch in a third topic, sends=%d topics=%d", len(g.dutyMessages()), len(g.workTopics))
	}
}

func TestDutyTopicsAcrossRestartAndUpgrade(t *testing.T) {
	dataDir := t.TempDir()
	g, a, cleanup := startDutyApp(t, dataDir)
	failTopic(a, 1)
	running := a.currentDutyTopicID()
	cleanup()

	// Still at work when the plugin is back: the batch is waited for, not started over.
	restart := func(edit func(*fakeWorkTopic)) (*fakeGateway, *App, func()) {
		next := newFakeGateway(t)
		for _, wt := range g.workTopics {
			c := *wt
			next.workTopics = append(next.workTopics, &c)
		}
		edit(next.workTopic(running))
		b, stop := next.startApp(dataDir, nil, nil)
		b.waitReady(context.Background())
		return next, b, stop
	}
	g, a, cleanup = restart(func(wt *fakeWorkTopic) { wt.summary.Busy = true })
	failTopic(a, 2)
	if len(g.dutyMessages()) != 0 {
		t.Fatal("a second batch started beside the one still under way")
	}
	cleanup()

	// It ended while the plugin was away: its events are done, and the one that waited gets a topic of its own.
	g, a, cleanup = restart(func(wt *fakeWorkTopic) {
		wt.summary.Busy = false
		wt.latest = &sdk.TopicTurnRecord{Status: sdk.TopicTurnStatusDone, Reply: "ok"}
	})
	waitForCondition(t, 3*time.Second, "the waiting event is handed out", func() bool { return len(g.dutyMessages()) == 1 })
	if title, collapsed := g.dutyView(running); !strings.HasSuffix(title, "无新通知") || !collapsed {
		t.Fatalf("the batch that ended meanwhile was not concluded: title=%q collapsed=%v", title, collapsed)
	}
	st, _ := a.requireStore()
	if n, _ := st.CountRunningWorkSessions(context.Background()); n != 0 {
		t.Fatalf("duty topics were taken for background work after a restart: %d", n)
	}
	if a.currentDutyTopicID() == running {
		t.Fatal("the waiting event went to the old topic")
	}
	g.endDuty(a, sdk.TopicTurnStatusDone)
	cleanup()

	// The one topic of 4.22 becomes history: put away, and never written to again.
	old := newFakeGateway(t)
	old.workTopics = []*fakeWorkTopic{{summary: sdk.TopicSummary{TopicID: "web:main/old", Key: DutyTopicKey, Role: sdk.ManagedTopicRoleWork, Title: "值班", CreatedAt: 1}}}
	oldDir := t.TempDir()
	seed, err := store.Open(filepath.Join(oldDir, "super-agent.db"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := seed.UpsertWorkSession(context.Background(), store.WorkSession{WorkKey: DutyTopicKey, TopicID: "web:main/old", Status: "running"}); err != nil {
		t.Fatal(err)
	}
	_ = seed.Close()
	b, stop := old.startApp(oldDir, nil, nil)
	defer stop()
	b.waitReady(context.Background())
	bst, _ := b.requireStore()
	if n, err := bst.CountRunningWorkSessions(context.Background()); err != nil || n != 0 {
		t.Fatalf("duty must not take a place of background work: running=%d err=%v", n, err)
	}
	waitForCondition(t, 3*time.Second, "the shared topic is put away", func() bool {
		_, collapsed := old.dutyView("web:main/old")
		return collapsed
	})
	failTopic(b, 1)
	if sends := old.dutyMessages(); len(sends) != 1 || store.SameTopicID(sends[0].TopicID, "web:main/old") {
		t.Fatalf("expected a new topic for the next batch, got %+v", sends)
	}
}
