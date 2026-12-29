package gatewayplugin

import (
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"testing"
	"time"
)

type topicsFixture struct {
	EnsureRequest EnsureTopicParams      `json:"ensureRequest"`
	EnsureResult  EnsureTopicResult      `json:"ensureResult"`
	OpenRequest   OpenWorkSessionParams  `json:"openRequest"`
	OpenResult    OpenWorkSessionResult  `json:"openResult"`
	SendRequest   SendTopicMessageParams `json:"sendRequest"`
	SendResult    SendTopicMessageResult `json:"sendResult"`
	TurnDone      TopicTurnRecord        `json:"turnDone"`
	TurnFailed    TopicTurnRecord        `json:"turnFailed"`
	TurnStopped   TopicTurnRecord        `json:"turnStopped"`
	InboundEvent  TopicInboundMessage    `json:"inboundEvent"`
	CloseRequest  CloseTopicParams       `json:"closeRequest"`
	CloseResult   CloseTopicResult       `json:"closeResult"`
	ControlRequest   ControlTopicParams      `json:"controlRequest"`
	ControlResult    ControlTopicResult      `json:"controlResult"`
	PauseAllRequest  PauseAllTopicsParams    `json:"pauseAllRequest"`
	PauseAllResult   PauseAllTopicsResult    `json:"pauseAllResult"`
	ResumeAllRequest PauseAllTopicsParams    `json:"resumeAllRequest"`
	ResumeAllResult  PauseAllTopicsResult    `json:"resumeAllResult"`
	ResetRequest     ResetTopicSessionParams `json:"resetRequest"`
	ResetResult      ResetTopicSessionResult `json:"resetResult"`
}

func TestTopicsManageFixtureAndRPCs(t *testing.T) {
	fixturePath := filepath.Join("..", "..", "protocol", "gateway-plugins", "v1", "payloads", "topics-manage.json")
	raw, err := os.ReadFile(fixturePath)
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	var fix topicsFixture
	if err := json.Unmarshal(raw, &fix); err != nil {
		t.Fatalf("unmarshal fixture: %v", err)
	}
	if fix.EnsureResult.Topic.Role != ManagedTopicRolePrimary || !fix.EnsureResult.Created {
		t.Fatalf("unexpected ensureResult: %+v", fix.EnsureResult)
	}
	if fix.OpenResult.Topic.Role != ManagedTopicRoleWork || fix.OpenResult.Topic.Model != "model-fast" {
		t.Fatalf("unexpected openResult: %+v", fix.OpenResult)
	}
	if fix.TurnDone.Status != TopicTurnStatusDone || fix.TurnFailed.Status != TopicTurnStatusFailed || fix.TurnStopped.Status != TopicTurnStatusStopped {
		t.Fatalf("unexpected turn statuses: done=%s failed=%s stopped=%s", fix.TurnDone.Status, fix.TurnFailed.Status, fix.TurnStopped.Status)
	}

	inR, inW := io.Pipe()
	out := newFrameCaptureWriter()
	doneInit := make(chan struct{})
	var gotOpen OpenWorkSessionResult
	var gotTurn GetTopicTurnResult
	var gotClose CloseTopicResult
	var gotControl ControlTopicResult
	var gotPauseAll PauseAllTopicsResult
	var gotResumeAll PauseAllTopicsResult
	var gotReset ResetTopicSessionResult
	var gotErr error

	p, err := NewPlugin(Options{
		Reader:        inR,
		Writer:        out,
		PluginID:      "sample-plugin",
		PluginVersion: "1.0.0",
		Capabilities:  Capabilities{Required: []string{CapabilityTopicsManage}},
		OnInitialized: func(ctx context.Context, plug *Plugin) {
			defer close(doneInit)
			gotOpen, gotErr = plug.OpenWorkSession(ctx, fix.OpenRequest)
			if gotErr != nil {
				return
			}
			gotTurn, gotErr = plug.GetTopicTurn(ctx, GetTopicTurnParams{TopicID: gotOpen.Topic.TopicID, TurnID: fix.TurnDone.TurnID})
			if gotErr != nil {
				return
			}
			gotClose, gotErr = plug.CloseTopic(ctx, fix.CloseRequest)
			if gotErr != nil {
				return
			}
			gotControl, gotErr = plug.ControlTopic(ctx, fix.ControlRequest)
			if gotErr != nil {
				return
			}
			gotPauseAll, gotErr = plug.PauseAllTopics(ctx, fix.PauseAllRequest)
			if gotErr != nil {
				return
			}
			gotResumeAll, gotErr = plug.ResumeAllTopics(ctx, fix.ResumeAllRequest)
			if gotErr != nil {
				return
			}
			gotReset, gotErr = plug.ResetTopicSession(ctx, fix.ResetRequest)
		},
	})
	if err != nil {
		t.Fatalf("NewPlugin: %v", err)
	}

	runDone := make(chan RunResult, 1)
	go func() {
		runDone <- p.Run()
	}()

	writeLine := func(v any) {
		b, err := json.Marshal(v)
		if err != nil {
			t.Fatalf("marshal: %v", err)
		}
		if _, err := inW.Write(append(b, '\n')); err != nil {
			t.Fatalf("write: %v", err)
		}
	}

	writeLine(map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  MethodInitialize,
		"params": map[string]any{
			"apiVersion":     APIVersion,
			"gatewayVersion": "4.0.0",
			"pluginId":       "sample-plugin",
			"capabilities":   map[string]any{"available": []string{CapabilityTopicsManage}},
		},
	})
	nextFrame := func() []byte {
		select {
		case line := <-out.lineCh:
			return []byte(line)
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for frame")
			return nil
		}
	}
	_ = nextFrame()

	writeLine(map[string]any{
		"jsonrpc": "2.0",
		"method":  MethodInitialized,
		"params":  map[string]any{"grantedCapabilities": []string{CapabilityTopicsManage}},
	})

	// Respond to topics.open, topics.turn, topics.close
	replyNext := func(expectedMethod string, result any) {
		frame := nextFrame()
		var req map[string]any
		if err := json.Unmarshal(frame, &req); err != nil {
			t.Fatalf("unmarshal req: %v", err)
		}
		if req["method"] != expectedMethod {
			t.Fatalf("expected method %s, got %v", expectedMethod, req["method"])
		}
		writeLine(map[string]any{
			"jsonrpc": "2.0",
			"id":      req["id"],
			"result":  result,
		})
	}

	replyNext(MethodTopicsOpen, fix.OpenResult)
	replyNext(MethodTopicsGetTurn, GetTopicTurnResult{Turn: &fix.TurnDone})
	replyNext(MethodTopicsClose, fix.CloseResult)
	replyNext(MethodTopicsControl, fix.ControlResult)
	replyNext(MethodTopicsPauseAll, fix.PauseAllResult)
	replyNext(MethodTopicsResumeAll, fix.ResumeAllResult)
	replyNext(MethodTopicsReset, fix.ResetResult)

	select {
	case <-doneInit:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for OnInitialized")
	}
	_ = inW.Close()
	<-runDone

	if gotErr != nil {
		t.Fatalf("RPC sequence failed: %v", gotErr)
	}
	if gotOpen.Topic.TopicID != fix.OpenResult.Topic.TopicID || !gotOpen.Created {
		t.Fatalf("unexpected gotOpen: %+v", gotOpen)
	}
	if gotTurn.Turn == nil || gotTurn.Turn.Reply != fix.TurnDone.Reply {
		t.Fatalf("unexpected gotTurn: %+v", gotTurn)
	}
	if !gotClose.Closed {
		t.Fatalf("expected closed=true")
	}
	if gotControl.Topic.ControlStatus != TopicControlStatusPaused || !gotControl.Changed {
		t.Fatalf("unexpected gotControl: %+v", gotControl)
	}
	if !gotPauseAll.PausedAll || gotResumeAll.PausedAll {
		t.Fatalf("unexpected pauseAll/resumeAll: %+v / %+v", gotPauseAll, gotResumeAll)
	}
	if gotReset.Generation != 1 || gotReset.SessionID != "sess-new-001" {
		t.Fatalf("unexpected gotReset: %+v", gotReset)
	}
}
