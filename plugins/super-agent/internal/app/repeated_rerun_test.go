package app

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	sdk "github.com/noir017/fleetherd/sdk/go"
)

func TestRepeatedRerunDetectionAndMergedNotification(t *testing.T) {
	ctx := context.Background()
	g := newFakeGateway(t)
	g.addOrdinaryTopic("web:main/ord-loop", "Build Loop", "start build")
	g.mu.Lock()
	g.topics["web:main/ord-loop"].summary.ReconnectStalls = 3
	g.mu.Unlock()

	a, cleanup := g.startApp(t.TempDir(), nil, nil)
	defer cleanup()
	a.waitReady(ctx)
	st, err := a.requireStore()
	if err != nil {
		t.Fatalf("requireStore: %v", err)
	}

	// 1. Reusing t93 stalled-reconnect turn_failed event flags repeatedRerun in duty queue & prompt.
	a.onDutyTopicTurnEnded(ctx, sdk.TopicTurnRecord{
		TopicID:       "web:main/ord-loop",
		TurnID:        "turn-stall-1",
		AgentID:       "worker",
		Status:        sdk.TopicTurnStatusFailed,
		FailureReason: "other",
		Error:         "stopped reconnecting after 3 restarts with no new progress",
	})

	g.mu.Lock()
	sendCount := len(g.dutySends)
	var dutyPrompt string
	if sendCount > 0 {
		dutyPrompt = g.dutySends[0].Text
	}
	stopCount := len(g.stopCalls)
	g.mu.Unlock()

	if sendCount != 1 {
		t.Fatalf("expected 1 duty batch send, got %d", sendCount)
	}
	if !strings.Contains(dutyPrompt, "repeated rerun") || !strings.Contains(dutyPrompt, "NEVER auto-stop") {
		t.Fatalf("expected repeated rerun guidance in duty prompt, got:\n%s", dutyPrompt)
	}
	if stopCount != 0 {
		t.Fatalf("default must be report-only; expected 0 stop calls, got %d", stopCount)
	}

	// 2. Duty notifies primary topic twice for the same topic (even with alias topic ID) -> merged to 1 card!
	res1, err := a.emitTieredNotification(ctx, st, dutyNotifyRequest{
		Tier:      "important",
		AlertKey:  "repeated_rerun:web:main/ord-loop",
		TopicID:   "web:main/ord-loop",
		Summary:   "话题 web:main/ord-loop 连续 3 次重启续接无进展（reconnect_stalled），建议检查并按需停止当前回合。",
		OfferStop: true,
		NowMs:     100_000,
	})
	if err != nil {
		t.Fatalf("first notify failed: %v", err)
	}
	if res1["delivered"] != true || res1["merged"] != false {
		t.Fatalf("expected first notify delivered=true merged=false, got %+v", res1)
	}
	cardID, _ := res1["cardId"].(string)
	if cardID == "" {
		t.Fatalf("expected stop-offer cardId on first notify, got %+v", res1)
	}

	res2, err := a.emitTieredNotification(ctx, st, dutyNotifyRequest{
		Tier:      "important",
		AlertKey:  "repeated_rerun:web#main#ord-loop",
		TopicID:   "web#main#ord-loop",
		Summary:   "话题 web:main/ord-loop 连续 4 次重启续接无进展。",
		OfferStop: true,
		NowMs:     120_000,
	})
	if err != nil {
		t.Fatalf("second notify failed: %v", err)
	}
	if res2["merged"] != true || res2["delivered"] != false {
		t.Fatalf("expected second notify merged=true delivered=false, got %+v", res2)
	}

	g.mu.Lock()
	postedCards := append([]sdk.PostCardParams(nil), g.postedCards...)
	g.mu.Unlock()
	if len(postedCards) != 1 {
		t.Fatalf("expected exactly 1 notification card posted to primary topic, got %d", len(postedCards))
	}
	if len(postedCards[0].Actions) != 1 || postedCards[0].Actions[0].ID != cardActionStopTopic {
		t.Fatalf("expected stop-topic button on alert card, got %+v", postedCards[0].Actions)
	}

	// 3. Human clicks stop button on card -> calls topics.stop with cardActionToken, records receipt, updates card.
	cardEvData, _ := json.Marshal(sdk.CardActionEventData{
		CardID:      cardID,
		CardKey:     "repeated_rerun:web:t:main:ord-loop",
		TopicID:     "web:main/primary",
		MessageID:   "msg_crd_1",
		ActionID:    cardActionStopTopic,
		ActionLabel: "停止当前回合",
		Actor:       sdk.CardActor{Platform: "web", UserID: "operator"},
		ClickedAt:   time.Now().UTC().Format(time.RFC3339),
		ActionToken: "cat_human_clicked_token_123456",
	})
	a.handleCardEvent(ctx, sdk.PluginEvent{
		Source: sdk.CardsEventSource,
		Object: cardID,
		Type:   sdk.CardEventAction,
		Data:   cardEvData,
	})

	g.mu.Lock()
	stopCalls := append([]sdk.StopTopicParams(nil), g.stopCalls...)
	updatedCards := append([]sdk.UpdateCardParams(nil), g.updatedCards...)
	g.mu.Unlock()

	if len(stopCalls) != 1 {
		t.Fatalf("expected 1 topics.stop call from card click, got %d", len(stopCalls))
	}
	if stopCalls[0].TopicID != "web:main/ord-loop" || stopCalls[0].CardActionToken != "cat_human_clicked_token_123456" {
		t.Fatalf("unexpected stop call params: %+v", stopCalls[0])
	}
	if len(updatedCards) != 1 || !strings.Contains(updatedCards[0].StatusText, "已停止") {
		t.Fatalf("expected card status update after stop, got %+v", updatedCards)
	}

	rcpts, err := st.ListReceipts(ctx, "topic_stop", 10)
	if err != nil || len(rcpts) != 1 {
		t.Fatalf("expected 1 topic_stop receipt, got %+v (err=%v)", rcpts, err)
	}
	if !strings.Contains(rcpts[0].Detail, "requestedBy=card:web:operator") {
		t.Fatalf("expected requester in receipt detail, got %q", rcpts[0].Detail)
	}
}

func TestPatrolDetectsConsecutiveEmptyRepliesAndReconnectStalls(t *testing.T) {
	ctx := context.Background()
	g := newFakeGateway(t)
	g.addOrdinaryTopic("web:main/ord-empty", "Empty Loop", "run task")
	g.addOrdinaryTopic("web:main/ord-stalls", "Stall Loop")
	g.mu.Lock()
	g.topics["web:main/ord-stalls"].summary.ReconnectStalls = 2
	g.mu.Unlock()

	a, cleanup := g.startApp(t.TempDir(), nil, nil)
	defer cleanup()
	a.waitReady(ctx)

	g.appendMessage("web:main/ord-empty", "assistant", "")
	g.appendMessage("web:main/ord-empty", "assistant", "   ")
	g.appendMessage("web:main/ord-empty", "assistant", "")

	res, err := a.runIncrementalPatrol(ctx, 200_000)
	if err != nil {
		t.Fatalf("runIncrementalPatrol: %v", err)
	}
	if res.Queued != 2 {
		t.Fatalf("expected 2 queued patrol events (empty replies + reconnectStalls), got %+v", res)
	}
	g.mu.Lock()
	sends := append([]sdk.SendTopicMessageParams(nil), g.dutySends...)
	g.mu.Unlock()
	if len(sends) != 1 {
		t.Fatalf("expected 1 duty batch send, got %d", len(sends))
	}
	if !strings.Contains(sends[0].Text, "consecutive_empty_replies") || !strings.Contains(sends[0].Text, "reconnect_stalled") {
		t.Fatalf("expected both repeated rerun signals in duty batch prompt, got:\n%s", sends[0].Text)
	}
}

func TestActionTopicsStopSessionAndIdleAndGatewayRefusal(t *testing.T) {
	ctx := context.Background()
	g := newFakeGateway(t)
	a, cleanup := g.startApp(t.TempDir(), nil, nil)
	defer cleanup()
	a.waitReady(ctx)
	st, err := a.requireStore()
	if err != nil {
		t.Fatalf("requireStore: %v", err)
	}

	// 1. Human in primary topic stops running ordinary topic.
	g.mu.Lock()
	g.stopFn = func(p sdk.StopTopicParams) (sdk.StopTopicResult, *sdk.RPCError) {
		if p.SessionCallToken != "sct_human_primary_token_1234" {
			return sdk.StopTopicResult{}, sdk.NewRPCError(sdk.ErrCodePermissionDenied, "work_session_forbidden", nil)
		}
		return sdk.StopTopicResult{
			TopicID:         p.TopicID,
			ConversationKey: "web:t:main:ord-1",
			Status:          "stopped",
			Stopped:         true,
			Outcome:         "running",
			Actor:           "session:web:t:main:primary",
			StoppedAt:       300_000,
		}, nil
	}
	g.mu.Unlock()

	raw, _ := json.Marshal(map[string]any{"topicId": "web:main/ord-1", "reason": "user asked in primary"})
	outAny, err := a.actionTopicsStop(ctx, raw, sdk.SessionActionContext{
		Conversation: "web:t:main:primary",
		CallToken:    "sct_human_primary_token_1234",
	})
	if err != nil {
		t.Fatalf("actionTopicsStop failed: %v", err)
	}
	out := outAny.(map[string]any)
	if out["stopped"] != true || out["status"] != "stopped" {
		t.Fatalf("expected stopped=true status=stopped, got %+v", out)
	}

	// 2. Idle topic returns truthful idle response.
	g.mu.Lock()
	g.stopFn = func(p sdk.StopTopicParams) (sdk.StopTopicResult, *sdk.RPCError) {
		return sdk.StopTopicResult{
			TopicID:         p.TopicID,
			ConversationKey: "web:t:main:ord-idle",
			Status:          "idle",
			Stopped:         false,
			Outcome:         "idle",
			Actor:           "session:web:t:main:primary",
			StoppedAt:       301_000,
		}, nil
	}
	g.mu.Unlock()

	rawIdle, _ := json.Marshal(map[string]any{"topicId": "web:main/ord-idle"})
	idleAny, err := a.actionTopicsStop(ctx, rawIdle, sdk.SessionActionContext{
		Conversation: "web:t:main:primary",
		CallToken:    "sct_human_primary_token_1234",
	})
	if err != nil {
		t.Fatalf("actionTopicsStop idle failed: %v", err)
	}
	idleOut := idleAny.(map[string]any)
	if idleOut["stopped"] != false || idleOut["status"] != "idle" || !strings.Contains(idleOut["message"].(string), "没有运行中") {
		t.Fatalf("expected truthful idle response, got %+v", idleOut)
	}

	// 3. Gateway refusal (e.g. duty session self-call) surfaces error and does not record a fake receipt.
	g.mu.Lock()
	g.stopFn = func(p sdk.StopTopicParams) (sdk.StopTopicResult, *sdk.RPCError) {
		return sdk.StopTopicResult{}, sdk.NewRPCError(sdk.ErrCodePermissionDenied, "duty and background work sessions cannot stop ordinary topics", nil)
	}
	g.mu.Unlock()

	if _, err := a.actionTopicsStop(ctx, raw, sdk.SessionActionContext{
		Conversation: "web:t:main:duty",
		CallToken:    "sct_duty_session_token_9999",
	}); err == nil {
		t.Fatal("expected gateway permission_denied error for duty session call")
	}

	rcpts, err := st.ListReceipts(ctx, "topic_stop", 10)
	if err != nil || len(rcpts) != 2 {
		t.Fatalf("expected exactly 2 topic_stop receipts (stopped + idle, not failed refusal), got %d (err=%v)", len(rcpts), err)
	}
}
