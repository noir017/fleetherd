package engine

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func setupIdleResetRig(t *testing.T, idleMinutes int) (*rig, *fakeClock, store.Iteration, string) {
	t.Helper()
	r := newRig(t)
	clk := newFakeClock(time.Date(2026, 12, 31, 10, 0, 0, 0, time.UTC))
	r.now = clk.Now
	r.gw.now = clk.Now
	r.restart()

	p := r.withManager(r.plan("idle-k", "sample task"), 0)
	p.Config.Manager.IdleResetMinutes = idleMinutes
	// Let the initial setup task and start wake finish silently so mainTopicID starts with 0 turns and no in-flight background reports.
	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		if r.gw.agentOf(topic) == "boss" {
			return "", nil
		}
		return committer(topic, cwd, prompt)
	}
	it, err := r.eng.Begin(context.Background(), p, Approval{ViewToken: "approval-token-0123456789"})
	if err != nil {
		t.Fatal(err)
	}
	var mainTopicID string
	waitFor(t, func() bool {
		cur, err := r.st.Iteration(context.Background(), it.ID)
		if err == nil && cur.MainTopicID != "" {
			mainTopicID = cur.MainTopicID
			return true
		}
		return false
	})
	r.waitState(it.ID, store.StateCompleted, 15*time.Second)
	waitFor(t, func() bool {
		runs, err := r.st.ActiveRuns(context.Background(), it.ID)
		return err == nil && len(runs) == 0
	})
	r.gw.agent = committer
	return r, clk, it, mainTopicID
}

func TestMainChatIdleResetControllableClock(t *testing.T) {
	r, clk, it, mainTopicID := setupIdleResetRig(t, 10)
	ctx := context.Background()

	var mu sync.Mutex
	var gotPrompts []string
	var turn2Hold chan struct{}
	var turn2Entered chan struct{}

	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		tp := r.gw.topic(topic)
		if tp.id == mainTopicID {
			mu.Lock()
			gotPrompts = append(gotPrompts, prompt)
			hold := turn2Hold
			entered := turn2Entered
			mu.Unlock()
			if prompt == "msg-2" && hold != nil {
				close(entered)
				<-hold
			}
			return "reply:" + prompt, nil
		}
		return committer(topic, cwd, prompt)
	}

	sendAndWait := func(text string, wantTurns int) {
		inb := r.gw.pushInbound(mainTopicID, "alice", text)
		if err := r.eng.TopicInbound(ctx, "evt-"+inb.InboundID, inb); err != nil {
			t.Fatal(err)
		}
		waitFor(t, func() bool {
			tp := r.gw.topic(mainTopicID)
			r.gw.mu.Lock()
			defer r.gw.mu.Unlock()
			return len(tp.turns) >= wantTurns && !tp.busy
		})
	}

	// 1. First message ever: no prior activity -> no reset.
	sendAndWait("msg-1", 1)
	if len(r.gw.resets) != 0 {
		t.Fatalf("first message triggered %d resets, want 0", len(r.gw.resets))
	}

	// 2. Advance 5 minutes (< 10m threshold) -> send msg-2, which runs for 8 minutes before finishing.
	clk.Advance(5 * time.Minute)
	turn2Hold = make(chan struct{})
	turn2Entered = make(chan struct{})
	inb2 := r.gw.pushInbound(mainTopicID, "alice", "msg-2")
	if err := r.eng.TopicInbound(ctx, "evt-"+inb2.InboundID, inb2); err != nil {
		t.Fatal(err)
	}
	<-turn2Entered
	// Turn 2 finishes 8 minutes later (at T0+13m).
	clk.Advance(8 * time.Minute)
	close(turn2Hold)
	waitFor(t, func() bool {
		cur, _ := r.st.Iteration(ctx, it.ID)
		return cur.MainLastActiveAt == clk.Now().UnixMilli()
	})
	if len(r.gw.resets) != 0 {
		t.Fatalf("below-threshold message triggered %d resets, want 0", len(r.gw.resets))
	}

	// 3. Advance 6 minutes after turn 2 ended (T0+19m; 14m since msg-2 sent, but only 6m since turn 2 ended) -> no reset.
	clk.Advance(6 * time.Minute)
	sendAndWait("msg-3", 3)
	if len(r.gw.resets) != 0 {
		t.Fatalf("message 6m after turn end triggered %d resets, want 0", len(r.gw.resets))
	}

	// 4. Advance 11 minutes (> 10m threshold) -> send msg-4 -> MUST reset once before delivering msg-4.
	clk.Advance(11 * time.Minute)
	sendAndWait("msg-4", 4)

	r.gw.mu.Lock()
	resets := append([]sdk.ResetTopicSessionParams(nil), r.gw.resets...)
	cards := append([]sdk.PostCardParams(nil), r.gw.cards...)
	gen := r.gw.topics[mainTopicID].generation
	r.gw.mu.Unlock()

	if len(resets) != 1 {
		t.Fatalf("expected 1 reset after idle threshold, got %d", len(resets))
	}
	if resets[0].TopicID != mainTopicID || gen != 1 {
		t.Fatalf("unexpected reset target/generation: %+v gen=%d", resets[0], gen)
	}
	if len(cards) != 1 || cards[0].TopicID != mainTopicID {
		t.Fatalf("expected 1 user-visible notice card in main topic, got %+v", cards)
	}

	mu.Lock()
	got := append([]string(nil), gotPrompts...)
	mu.Unlock()
	if strings.Join(got, ",") != "msg-1,msg-2,msg-3,msg-4" {
		t.Fatalf("unexpected prompts delivered: %v", got)
	}

	// 5. After reset, main topic still binds to the same iteration and can query tasks via View.
	res, err := r.eng.View(ctx, Actor{Kind: ActorAgent, ID: mainTopicID, Agent: "boss"}, ViewInput{})
	if err != nil {
		t.Fatalf("View from main topic after reset failed: %v", err)
	}
	board, ok := res.(Board)
	if !ok || board.Iteration.ID != it.ID || len(board.Tasks) != 0 || board.Omitted == nil || board.Omitted.Done != 1 {
		t.Fatalf("unexpected board after reset: %#v", res)
	}
	resAll, err := r.eng.View(ctx, Actor{Kind: ActorAgent, ID: mainTopicID, Agent: "boss"}, ViewInput{All: true})
	if err != nil {
		t.Fatalf("View(all=true) from main topic after reset failed: %v", err)
	}
	boardAll, ok := resAll.(Board)
	if !ok || boardAll.Iteration.ID != it.ID || len(boardAll.Tasks) != 1 || boardAll.Omitted != nil {
		t.Fatalf("unexpected all=true board after reset: %#v", resAll)
	}
}

func TestMainChatIdleResetDisabledNeverResets(t *testing.T) {
	r, clk, _, mainTopicID := setupIdleResetRig(t, 0)
	ctx := context.Background()

	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		if topic == mainTopicID {
			return "ok", nil
		}
		return committer(topic, cwd, prompt)
	}

	inb1 := r.gw.pushInbound(mainTopicID, "alice", "hello")
	if err := r.eng.TopicInbound(ctx, "evt-1", inb1); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool {
		r.gw.mu.Lock()
		defer r.gw.mu.Unlock()
		return len(r.gw.topics[mainTopicID].turns) == 1 && !r.gw.topics[mainTopicID].busy
	})

	clk.Advance(3 * time.Hour)
	inb2 := r.gw.pushInbound(mainTopicID, "alice", "still here")
	if err := r.eng.TopicInbound(ctx, "evt-2", inb2); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool {
		r.gw.mu.Lock()
		defer r.gw.mu.Unlock()
		return len(r.gw.topics[mainTopicID].turns) == 2 && !r.gw.topics[mainTopicID].busy
	})

	if len(r.gw.resets) != 0 {
		t.Fatalf("disabled idle reset triggered %d resets, want 0", len(r.gw.resets))
	}
}

func TestMainChatIdleResetSkipsWhenBusyOrBackgroundTasks(t *testing.T) {
	r, clk, _, mainTopicID := setupIdleResetRig(t, 5)
	ctx := context.Background()

	hold := make(chan struct{})
	entered := make(chan struct{}, 2)
	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		if topic == mainTopicID {
			if prompt == "long-turn" {
				entered <- struct{}{}
				<-hold
			}
			return "ok", nil
		}
		return committer(topic, cwd, prompt)
	}

	// Start a long-running turn.
	inb1 := r.gw.pushInbound(mainTopicID, "alice", "long-turn")
	if err := r.eng.TopicInbound(ctx, "evt-1", inb1); err != nil {
		t.Fatal(err)
	}
	<-entered

	// Advance past threshold while turn is still running -> must NOT reset.
	clk.Advance(15 * time.Minute)
	inb2 := r.gw.pushInbound(mainTopicID, "alice", "while-busy")
	if err := r.eng.TopicInbound(ctx, "evt-2", inb2); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool {
		r.gw.mu.Lock()
		defer r.gw.mu.Unlock()
		return len(r.gw.topics[mainTopicID].turns) == 2
	})
	close(hold)
	waitFor(t, func() bool {
		r.gw.mu.Lock()
		defer r.gw.mu.Unlock()
		return !r.gw.topics[mainTopicID].busy
	})
	if len(r.gw.resets) != 0 {
		t.Fatalf("busy topic triggered %d resets, want 0", len(r.gw.resets))
	}

	// Now set unfinished background tasks on the topic and advance past threshold -> must NOT reset.
	r.gw.mu.Lock()
	r.gw.topics[mainTopicID].bgTasks = 1
	r.gw.mu.Unlock()
	clk.Advance(15 * time.Minute)
	inb3 := r.gw.pushInbound(mainTopicID, "alice", "while-bg")
	if err := r.eng.TopicInbound(ctx, "evt-3", inb3); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool {
		r.gw.mu.Lock()
		defer r.gw.mu.Unlock()
		return len(r.gw.topics[mainTopicID].turns) == 3 && !r.gw.topics[mainTopicID].busy
	})
	if len(r.gw.resets) != 0 {
		t.Fatalf("topic with background tasks triggered %d resets, want 0", len(r.gw.resets))
	}
}

func TestMainChatIdleResetConcurrentBurstResetsOnce(t *testing.T) {
	r, clk, _, mainTopicID := setupIdleResetRig(t, 5)
	ctx := context.Background()

	var mu sync.Mutex
	var got []string
	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		if topic == mainTopicID {
			mu.Lock()
			got = append(got, prompt)
			mu.Unlock()
			return "ok", nil
		}
		return committer(topic, cwd, prompt)
	}

	inb0 := r.gw.pushInbound(mainTopicID, "alice", "seed")
	if err := r.eng.TopicInbound(ctx, "evt-0", inb0); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool {
		r.gw.mu.Lock()
		defer r.gw.mu.Unlock()
		return len(r.gw.topics[mainTopicID].turns) == 1 && !r.gw.topics[mainTopicID].busy
	})

	// Advance past idle threshold, then fire 3 messages concurrently while reset is slightly delayed.
	clk.Advance(10 * time.Minute)
	r.gw.resetHook = func(sdk.ResetTopicSessionParams) error {
		time.Sleep(40 * time.Millisecond)
		return nil
	}
	inb1 := r.gw.pushInbound(mainTopicID, "alice", "burst-1")
	inb2 := r.gw.pushInbound(mainTopicID, "alice", "burst-2")
	inb3 := r.gw.pushInbound(mainTopicID, "alice", "burst-3")

	var wg sync.WaitGroup
	for _, inb := range []sdk.TopicInboundMessage{inb1, inb2, inb3} {
		inb := inb
		wg.Add(1)
		go func() {
			defer wg.Done()
			_ = r.eng.TopicInbound(ctx, "evt-"+inb.InboundID, inb)
		}()
	}
	wg.Wait()

	waitFor(t, func() bool {
		mu.Lock()
		defer mu.Unlock()
		return len(got) == 4
	})

	r.gw.mu.Lock()
	resetCount := len(r.gw.resets)
	r.gw.mu.Unlock()
	if resetCount != 1 {
		t.Fatalf("concurrent burst triggered %d resets, want 1", resetCount)
	}
	mu.Lock()
	seen := map[string]int{}
	for _, s := range got {
		seen[s]++
	}
	mu.Unlock()
	for _, want := range []string{"seed", "burst-1", "burst-2", "burst-3"} {
		if seen[want] != 1 {
			t.Fatalf("prompt %q delivered %d times, want 1 (all=%v)", want, seen[want], got)
		}
	}
}

func TestMainChatIdleResetRestartRecoveryResetsOnce(t *testing.T) {
	r, clk, _, mainTopicID := setupIdleResetRig(t, 5)
	ctx := context.Background()

	var mu sync.Mutex
	var got []string
	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		if topic == mainTopicID {
			mu.Lock()
			got = append(got, prompt)
			mu.Unlock()
			return "ok", nil
		}
		return committer(topic, cwd, prompt)
	}

	inb0 := r.gw.pushInbound(mainTopicID, "alice", "before-restart")
	if err := r.eng.TopicInbound(ctx, "evt-0", inb0); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool {
		r.gw.mu.Lock()
		defer r.gw.mu.Unlock()
		return len(r.gw.topics[mainTopicID].turns) == 1 && !r.gw.topics[mainTopicID].busy
	})

	// Advance past idle threshold; queue inbound, simulate restart before inbound is dispatched.
	clk.Advance(10 * time.Minute)
	inb1 := r.gw.pushInbound(mainTopicID, "alice", "after-restart")
	// Pre-populate the gateway ledger as if reset succeeded right before crash, then restart plugin.
	if _, err := r.gw.ResetTopicSession(ctx, sdk.ResetTopicSessionParams{
		OperationID: "idle-reset:" + inb1.InboundID,
		TopicID:     mainTopicID,
		Reason:      "idle_timeout",
	}); err != nil {
		t.Fatal(err)
	}
	r.restart()

	waitFor(t, func() bool {
		mu.Lock()
		defer mu.Unlock()
		return len(got) == 2
	})

	r.gw.mu.Lock()
	resetCount := len(r.gw.resets)
	r.gw.mu.Unlock()
	if resetCount != 1 {
		t.Fatalf("restart recovery triggered %d resets, want 1", resetCount)
	}
	mu.Lock()
	last := got[len(got)-1]
	mu.Unlock()
	if last != "after-restart" {
		t.Fatalf("expected after-restart delivered once, got %v", got)
	}
}

func TestMainChatIdleResetFailureStillDeliversAndRecords(t *testing.T) {
	r, clk, it, mainTopicID := setupIdleResetRig(t, 5)
	ctx := context.Background()

	var mu sync.Mutex
	var got []string
	r.gw.agent = func(topic, cwd, prompt string) (string, error) {
		if topic == mainTopicID {
			mu.Lock()
			got = append(got, prompt)
			mu.Unlock()
			return "ok", nil
		}
		return committer(topic, cwd, prompt)
	}

	inb0 := r.gw.pushInbound(mainTopicID, "alice", "first")
	if err := r.eng.TopicInbound(ctx, "evt-0", inb0); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool {
		r.gw.mu.Lock()
		defer r.gw.mu.Unlock()
		return len(r.gw.topics[mainTopicID].turns) == 1 && !r.gw.topics[mainTopicID].busy
	})

	clk.Advance(10 * time.Minute)
	r.gw.resetHook = func(sdk.ResetTopicSessionParams) error {
		return errors.New("harness session create failed")
	}

	inb1 := r.gw.pushInbound(mainTopicID, "alice", "must-deliver")
	if err := r.eng.TopicInbound(ctx, "evt-1", inb1); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool {
		mu.Lock()
		defer mu.Unlock()
		return len(got) == 2
	})

	// Failure must be recorded in iteration history.
	entries, err := r.st.History(ctx, it.ID, 0, 100)
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, h := range entries {
		if h.Kind == "main_reset_failed" && strings.Contains(string(h.Detail), "harness session create failed") {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("expected main_reset_failed history entry, got %+v", entries)
	}
}

func TestMainChatIdleResetProceedsAfterBackgroundTasksFinish(t *testing.T) {
	r, clk, _, mainTopicID := setupIdleResetRig(t, 5)
	ctx := context.Background()
	baseTurns := 0

	// Complete turn 1 while a background task is active so LatestTurn.BackgroundTasks snapshots 1.
	r.gw.mu.Lock()
	r.gw.topics[mainTopicID].bgTasks = 1
	r.gw.mu.Unlock()

	inb0 := r.gw.pushInbound(mainTopicID, "alice", "start-bg")
	if err := r.eng.TopicInbound(ctx, "evt-0", inb0); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool {
		r.gw.mu.Lock()
		defer r.gw.mu.Unlock()
		return len(r.gw.topics[mainTopicID].turns) == baseTurns+1 && !r.gw.topics[mainTopicID].busy
	})

	// Background task finishes later without triggering a new turn:
	// live Topic.BackgroundTasks is now 0, while LatestTurn.BackgroundTasks remains 1.
	r.gw.mu.Lock()
	r.gw.topics[mainTopicID].bgTasks = 0
	r.gw.mu.Unlock()

	clk.Advance(10 * time.Minute)
	inb1 := r.gw.pushInbound(mainTopicID, "alice", "after-bg-done")
	if err := r.eng.TopicInbound(ctx, "evt-1", inb1); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool {
		r.gw.mu.Lock()
		defer r.gw.mu.Unlock()
		return len(r.gw.topics[mainTopicID].turns) == baseTurns+2 && !r.gw.topics[mainTopicID].busy
	})

	r.gw.mu.Lock()
	gen := r.gw.topics[mainTopicID].generation
	resets := len(r.gw.resets)
	r.gw.mu.Unlock()
	if gen != 1 || resets != 1 {
		t.Fatalf("after background tasks finished, got generation=%d resets=%d, want 1 and 1", gen, resets)
	}
}
