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
	if fix.SendRequest.Instructions == "" {
		t.Fatalf("expected sendRequest.instructions in topics-manage.json fixture")
	}
	if fix.TurnDone.Status != TopicTurnStatusDone || fix.TurnFailed.Status != TopicTurnStatusFailed || fix.TurnStopped.Status != TopicTurnStatusStopped {
		t.Fatalf("unexpected turn statuses: done=%s failed=%s stopped=%s", fix.TurnDone.Status, fix.TurnFailed.Status, fix.TurnStopped.Status)
	}

	inR, inW := io.Pipe()
	out := newFrameCaptureWriter()
	doneInit := make(chan struct{})
	var gotOpen OpenWorkSessionResult
	var gotSend SendTopicMessageResult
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
			gotSend, gotErr = plug.SendTopicMessage(ctx, fix.SendRequest)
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
	sendFrame := nextFrame()
	var sendReq struct {
		ID     any                    `json:"id"`
		Method string                 `json:"method"`
		Params SendTopicMessageParams `json:"params"`
	}
	if err := json.Unmarshal(sendFrame, &sendReq); err != nil {
		t.Fatalf("unmarshal send req: %v", err)
	}
	if sendReq.Method != MethodTopicsSend || sendReq.Params.Instructions != fix.SendRequest.Instructions {
		t.Fatalf("expected topics.send with instructions %q, got method=%s params=%+v", fix.SendRequest.Instructions, sendReq.Method, sendReq.Params)
	}
	writeLine(map[string]any{"jsonrpc": "2.0", "id": sendReq.ID, "result": fix.SendResult})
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
	if gotSend.Source != "user" || gotSend.TurnID != fix.SendResult.TurnID {
		t.Fatalf("unexpected gotSend: %+v", gotSend)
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

func TestTopicsSetToolsFixtureAndRPC(t *testing.T) {
	fixturePath := filepath.Join("..", "..", "protocol", "gateway-plugins", "v1", "payloads", "topics-manage.json")
	raw, err := os.ReadFile(fixturePath)
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	var fix struct {
		OpenWithToolsRequest OpenWorkSessionParams `json:"openWithToolsRequest"`
		OpenWithToolsResult  OpenWorkSessionResult `json:"openWithToolsResult"`
		SetToolsRequest      SetTopicToolsParams   `json:"setToolsRequest"`
		SetToolsResult       SetTopicToolsResult   `json:"setToolsResult"`
	}
	if err := json.Unmarshal(raw, &fix); err != nil {
		t.Fatalf("unmarshal fixture: %v", err)
	}
	if len(fix.OpenWithToolsResult.Topic.Tools) != 2 || fix.SetToolsResult.Tools[0] != "submit_result" {
		t.Fatalf("unexpected bound tools fixtures: %+v", fix)
	}

	inR, inW := io.Pipe()
	out := newFrameCaptureWriter()
	doneInit := make(chan struct{})
	var gotSet SetTopicToolsResult
	var gotCleared SetTopicToolsResult
	var gotErr error

	p, err := NewPlugin(Options{
		Reader:        inR,
		Writer:        out,
		PluginID:      "sample-plugin",
		PluginVersion: "1.0.0",
		Capabilities:  Capabilities{Required: []string{CapabilityTopicsManage}},
		OnInitialized: func(ctx context.Context, plug *Plugin) {
			defer close(doneInit)
			gotSet, gotErr = plug.SetTopicTools(ctx, fix.SetToolsRequest)
			if gotErr != nil {
				return
			}
			gotCleared, gotErr = plug.SetTopicTools(ctx, SetTopicToolsParams{
				OperationID: "op-clear-43",
				TopicID:     fix.SetToolsRequest.TopicID,
				Tools:       nil,
			})
		},
	})
	if err != nil {
		t.Fatalf("NewPlugin: %v", err)
	}
	runDone := make(chan RunResult, 1)
	go func() { runDone <- p.Run() }()

	writeLine := func(v any) {
		b, _ := json.Marshal(v)
		_, _ = inW.Write(append(b, '\n'))
	}
	seen := 0
	nextFrame := func() []byte {
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			frames := out.snapshot()
			if len(frames) > seen {
				f := []byte(frames[seen])
				seen++
				return f
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatalf("timed out waiting for frame %d", seen)
		return nil
	}
	writeLine(map[string]any{
		"jsonrpc": "2.0",
		"id":      "init-1",
		"method":  MethodInitialize,
		"params": map[string]any{
			"apiVersion":     APIVersion,
			"gatewayVersion": "4.2.0",
			"pluginId":       "sample-plugin",
			"capabilities":   map[string]any{"available": []string{CapabilityTopicsManage}},
		},
	})
	_ = nextFrame()
	writeLine(map[string]any{
		"jsonrpc": "2.0",
		"method":  MethodInitialized,
		"params":  map[string]any{"grantedCapabilities": []string{CapabilityTopicsManage}},
	})

	// First call: topics.set-tools with ["submit_result"]
	req1Frame := nextFrame()
	var req1 map[string]any
	_ = json.Unmarshal(req1Frame, &req1)
	if req1["method"] != MethodTopicsSetTools {
		t.Fatalf("expected %s, got %v", MethodTopicsSetTools, req1["method"])
	}
	writeLine(map[string]any{"jsonrpc": "2.0", "id": req1["id"], "result": fix.SetToolsResult})

	// Second call: nil slice normalized to []
	req2Frame := nextFrame()
	var req2 struct {
		ID     any             `json:"id"`
		Method string          `json:"method"`
		Params json.RawMessage `json:"params"`
	}
	_ = json.Unmarshal(req2Frame, &req2)
	var params2 map[string]json.RawMessage
	_ = json.Unmarshal(req2.Params, &params2)
	if string(params2["tools"]) != "[]" {
		t.Fatalf("expected nil tools slice to marshal as [], got %s", string(params2["tools"]))
	}
	writeLine(map[string]any{
		"jsonrpc": "2.0",
		"id":      req2.ID,
		"result":  SetTopicToolsResult{TopicID: fix.SetToolsRequest.TopicID, Tools: []string{}},
	})

	select {
	case <-doneInit:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for OnInitialized")
	}
	_ = inW.Close()
	<-runDone
	if gotErr != nil || len(gotSet.Tools) != 1 || len(gotCleared.Tools) != 0 {
		t.Fatalf("unexpected results: err=%v set=%+v cleared=%+v", gotErr, gotSet, gotCleared)
	}
}

func TestTopicsSetVisibilityFixtureAndRPC(t *testing.T) {
	fixturePath := filepath.Join("..", "..", "protocol", "gateway-plugins", "v1", "payloads", "topics-manage.json")
	raw, err := os.ReadFile(fixturePath)
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	var fix struct {
		SetVisibilityRequest   SetTopicVisibilityParams   `json:"setVisibilityRequest"`
		SetVisibilityResult    SetTopicVisibilityResult   `json:"setVisibilityResult"`
		VisibilityChangedEvent TopicVisibilityChangedEvent `json:"visibilityChangedEvent"`
	}
	if err := json.Unmarshal(raw, &fix); err != nil {
		t.Fatalf("unmarshal visibility fixture: %v", err)
	}
	if fix.SetVisibilityRequest.Visibility != TopicVisibilityCollapsed || fix.SetVisibilityResult.Visibility != TopicVisibilityCollapsed || !fix.SetVisibilityResult.Changed {
		t.Fatalf("unexpected setVisibility fixture: req=%+v res=%+v", fix.SetVisibilityRequest, fix.SetVisibilityResult)
	}
	if fix.VisibilityChangedEvent.Visibility != TopicVisibilityVisible || fix.VisibilityChangedEvent.TopicID == "" {
		t.Fatalf("unexpected visibilityChangedEvent fixture: %+v", fix.VisibilityChangedEvent)
	}

	inR, inW := io.Pipe()
	out := newFrameCaptureWriter()
	doneInit := make(chan struct{})
	var gotRes SetTopicVisibilityResult
	var gotErr error

	p, err := NewPlugin(Options{
		Reader:        inR,
		Writer:        out,
		PluginID:      "sample-plugin",
		PluginVersion: "1.0.0",
		Capabilities:  Capabilities{Required: []string{CapabilityTopicsManage}},
		OnInitialized: func(ctx context.Context, plug *Plugin) {
			defer close(doneInit)
			gotRes, gotErr = plug.SetTopicVisibility(ctx, fix.SetVisibilityRequest)
		},
	})
	if err != nil {
		t.Fatalf("NewPlugin: %v", err)
	}
	runDone := make(chan RunResult, 1)
	go func() { runDone <- p.Run() }()
	writeLine := func(v any) {
		b, _ := json.Marshal(v)
		_, _ = inW.Write(append(b, '\n'))
	}
	seen := 0
	nextFrame := func() []byte {
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			frames := out.snapshot()
			if len(frames) > seen {
				f := []byte(frames[seen])
				seen++
				return f
			}
			time.Sleep(5 * time.Millisecond)
		}
		t.Fatal("timed out waiting for frame")
		return nil
	}

	writeLine(map[string]any{
		"jsonrpc": "2.0",
		"id":      "init-1",
		"method":  MethodInitialize,
		"params": map[string]any{
			"apiVersion":     APIVersion,
			"gatewayVersion": "4.2.0",
			"pluginId":       "sample-plugin",
			"capabilities":   map[string]any{"available": []string{CapabilityTopicsManage}},
		},
	})
	_ = nextFrame()
	writeLine(map[string]any{
		"jsonrpc": "2.0",
		"method":  MethodInitialized,
		"params":  map[string]any{"grantedCapabilities": []string{CapabilityTopicsManage}},
	})

	reqFrame := nextFrame()
	var req map[string]any
	_ = json.Unmarshal(reqFrame, &req)
	if req["method"] != MethodTopicsSetVisibility {
		t.Fatalf("expected %s, got %v", MethodTopicsSetVisibility, req["method"])
	}
	writeLine(map[string]any{"jsonrpc": "2.0", "id": req["id"], "result": fix.SetVisibilityResult})

	select {
	case <-doneInit:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for OnInitialized")
	}
	_ = inW.Close()
	<-runDone
	if gotErr != nil || gotRes.Visibility != TopicVisibilityCollapsed || !gotRes.Changed {
		t.Fatalf("unexpected visibility result: err=%v res=%+v", gotErr, gotRes)
	}
}

func TestTopicBackgroundTasksFixture(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "protocol", "gateway-plugins", "v1", "payloads", "topics-manage.json"))
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	var fix struct {
		Waiting GetTopicResult    `json:"waitingOnCommandResult"`
		Ensured EnsureTopicResult `json:"ensureResult"`
	}
	if err := json.Unmarshal(raw, &fix); err != nil {
		t.Fatalf("unmarshal fixture: %v", err)
	}
	now, then := fix.Waiting.Topic.BackgroundTasks, fix.Waiting.LatestTurn.BackgroundTasks
	if now == nil || *now != 1 || then == nil || *then != 1 {
		t.Fatalf("background tasks of the topic %v and of its turn %v, want 1 and 1", now, then)
	}
	if fix.Ensured.Topic.BackgroundTasks != nil {
		t.Fatal("a topic the gateway cannot tell about must not read as one with none")
	}
}

func TestTopicTurnFullReplyFixture(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "protocol", "gateway-plugins", "v1", "payloads", "topics-manage.json"))
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	var fix struct {
		Req         GetTopicTurnParams `json:"getTurnFullReplyRequest"`
		Complete    GetTopicTurnResult `json:"getTurnFullReplyCompleteResult"`
		Empty       GetTopicTurnResult `json:"getTurnFullReplyEmptyResult"`
		Truncated   GetTopicTurnResult `json:"getTurnFullReplyTruncatedResult"`
		Unavailable GetTopicTurnResult `json:"getTurnFullReplyUnavailableResult"`
	}
	if err := json.Unmarshal(raw, &fix); err != nil {
		t.Fatalf("unmarshal fixture: %v", err)
	}
	if !fix.Req.IncludeFullReply || fix.Req.TurnSeq == nil || *fix.Req.TurnSeq != 1 {
		t.Fatalf("unexpected request fixture: %+v", fix.Req)
	}
	if fix.Complete.FullReplyStatus != TopicFullReplyStatusComplete || fix.Complete.FullReply == nil || *fix.Complete.FullReply != "Full reply from history." {
		t.Fatalf("unexpected complete result: %+v", fix.Complete)
	}
	if fix.Empty.FullReplyStatus != TopicFullReplyStatusEmpty || fix.Empty.FullReply == nil || *fix.Empty.FullReply != "" {
		t.Fatalf("unexpected empty result: %+v", fix.Empty)
	}
	if fix.Truncated.FullReplyStatus != TopicFullReplyStatusTruncated || fix.Truncated.FullReply == nil || *fix.Truncated.FullReply == "" {
		t.Fatalf("unexpected truncated result: %+v", fix.Truncated)
	}
	if fix.Unavailable.FullReplyStatus != TopicFullReplyStatusUnavailable || fix.Unavailable.FullReply != nil || fix.Unavailable.Turn != nil {
		t.Fatalf("unexpected unavailable result: %+v", fix.Unavailable)
	}
}

func TestTopicsOrdinaryAndFollowFixtures(t *testing.T) {
	fixturePath := filepath.Join("..", "..", "protocol", "gateway-plugins", "v1", "payloads", "topics-manage.json")
	raw, err := os.ReadFile(fixturePath)
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	var fix struct {
		CreateReq CreateOrdinaryTopicParams `json:"createOrdinaryRequest"`
		CreateRes CreateOrdinaryTopicResult `json:"createOrdinaryResult"`
		ReadReq   ReadTopicMessagesParams   `json:"readMessagesRequest"`
		ReadRes   ReadTopicMessagesResult   `json:"readMessagesResult"`
		DeliverReq DeliverTopicMessageParams `json:"deliverRequest"`
		DeliverRes DeliverTopicMessageResult `json:"deliverResult"`
	}
	if err := json.Unmarshal(raw, &fix); err != nil {
		t.Fatalf("unmarshal fixture: %v", err)
	}
	if fix.CreateReq.WorkID != "work-101" || fix.CreateRes.Link != "?t=th-201" || fix.CreateRes.AgentID != "worker-default" {
		t.Fatalf("unexpected createOrdinary fixture: %+v / %+v", fix.CreateReq, fix.CreateRes)
	}
	if fix.ReadReq.SinceMessageID != 10 || fix.ReadReq.IncludeTools || fix.ReadRes.NextMessageID != 11 || len(fix.ReadRes.Messages) != 1 {
		t.Fatalf("unexpected readMessages fixture: %+v / %+v", fix.ReadReq, fix.ReadRes)
	}
	if fix.DeliverReq.Source != "super-agent:follow" || fix.DeliverRes.Status != "queued" || fix.DeliverRes.WorkID != "work-101" {
		t.Fatalf("unexpected deliver fixture: %+v / %+v", fix.DeliverReq, fix.DeliverRes)
	}
}

func TestTopicsSetStatusFixtureAndRPC(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "protocol", "gateway-plugins", "v1", "payloads", "topics-manage.json"))
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	var fix struct {
		SetStatusRequest   SetTopicStatusParams `json:"setStatusRequest"`
		SetStatusResult    SetTopicStatusResult `json:"setStatusResult"`
		ClearStatusRequest SetTopicStatusParams `json:"clearStatusRequest"`
		ClearStatusResult  SetTopicStatusResult `json:"clearStatusResult"`
	}
	if err := json.Unmarshal(raw, &fix); err != nil {
		t.Fatalf("unmarshal status fixture: %v", err)
	}
	if fix.SetStatusRequest.Text == nil || fix.SetStatusRequest.Text.Default() != "30/32 · 2 waiting for you" || fix.SetStatusRequest.Tooltip == nil || fix.SetStatusRequest.Tone != TopicStatusToneWarn {
		t.Fatalf("unexpected setStatusRequest: %+v", fix.SetStatusRequest)
	}
	if fix.SetStatusResult.Status == nil || !fix.SetStatusResult.Changed || fix.SetStatusResult.Status.Text.Default() != "30/32 · 2 waiting for you" || fix.SetStatusResult.Status.Tone != TopicStatusToneWarn {
		t.Fatalf("unexpected setStatusResult: %+v", fix.SetStatusResult)
	}
	if fix.ClearStatusRequest.Text != nil || fix.ClearStatusResult.Status != nil || !fix.ClearStatusResult.Changed {
		t.Fatalf("unexpected clearStatus fixture: req=%+v res=%+v", fix.ClearStatusRequest, fix.ClearStatusResult)
	}

	inR, inW := io.Pipe()
	out := newFrameCaptureWriter()
	doneInit := make(chan struct{})
	var gotSet, gotCleared SetTopicStatusResult
	var gotErr error

	p, err := NewPlugin(Options{
		Reader:        inR,
		Writer:        out,
		PluginID:      "sample-plugin",
		PluginVersion: "1.0.0",
		Capabilities:  Capabilities{Required: []string{CapabilityTopicsManage}},
		OnInitialized: func(ctx context.Context, plug *Plugin) {
			defer close(doneInit)
			gotSet, gotErr = plug.SetTopicStatus(ctx, fix.SetStatusRequest)
			if gotErr != nil {
				return
			}
			gotCleared, gotErr = plug.SetTopicStatus(ctx, fix.ClearStatusRequest)
		},
	})
	if err != nil {
		t.Fatalf("NewPlugin: %v", err)
	}
	runDone := make(chan RunResult, 1)
	go func() { runDone <- p.Run() }()
	writeLine := func(v any) {
		b, _ := json.Marshal(v)
		_, _ = inW.Write(append(b, '\n'))
	}
	seen := 0
	nextFrame := func() []byte {
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			frames := out.snapshot()
			if len(frames) > seen {
				f := []byte(frames[seen])
				seen++
				return f
			}
			time.Sleep(5 * time.Millisecond)
		}
		t.Fatalf("timeout waiting for frame #%d", seen+1)
		return nil
	}
	writeLine(map[string]any{
		"jsonrpc": "2.0",
		"id":      "init-1",
		"method":  MethodInitialize,
		"params": map[string]any{
			"apiVersion":     APIVersion,
			"gatewayVersion": "4.2.0",
			"pluginId":       "sample-plugin",
			"capabilities":   map[string]any{"available": []string{CapabilityTopicsManage}},
		},
	})
	_ = nextFrame() // initialize
	writeLine(map[string]any{
		"jsonrpc": "2.0",
		"method":  MethodInitialized,
		"params":  map[string]any{"grantedCapabilities": []string{CapabilityTopicsManage}},
	})

	for i, res := range []any{fix.SetStatusResult, fix.ClearStatusResult} {
		rawReq := nextFrame()
		var req struct {
			ID     any    `json:"id"`
			Method string `json:"method"`
		}
		if err := json.Unmarshal(rawReq, &req); err != nil {
			t.Fatalf("decode req #%d: %v", i, err)
		}
		if req.Method != MethodTopicsSetStatus {
			t.Fatalf("expected %s, got %s", MethodTopicsSetStatus, req.Method)
		}
		writeLine(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": res})
	}

	select {
	case <-doneInit:
	case <-time.After(2 * time.Second):
		t.Fatal("timeout waiting for SetTopicStatus calls")
	}
	_ = inW.Close()
	<-runDone
	if gotErr != nil || !gotSet.Changed || gotSet.Status == nil || gotSet.Status.Text.Default() != "30/32 · 2 waiting for you" || gotSet.Status.Tone != TopicStatusToneWarn || gotCleared.Status != nil || !gotCleared.Changed {
		t.Fatalf("unexpected results: err=%v set=%+v cleared=%+v", gotErr, gotSet, gotCleared)
	}
}

func TestTopicsPresenceAndPermissionFixtures(t *testing.T) {
	fixturePath := filepath.Join("..", "..", "protocol", "gateway-plugins", "v1", "payloads", "topics-manage.json")
	raw, err := os.ReadFile(fixturePath)
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	var fix struct {
		PresenceRequest         GetHumanPresenceParams       `json:"presenceRequest"`
		PresenceResult          HumanPresenceSnapshot        `json:"presenceResult"`
		HumanActivityEvent      HumanActivityEvent           `json:"humanActivityEvent"`
		PermissionsRequest      ListPendingPermissionsParams `json:"permissionsRequest"`
		PermissionsResult       ListPendingPermissionsResult `json:"permissionsResult"`
		PermissionDecideRequest DecidePermissionParams       `json:"permissionDecideRequest"`
		PermissionDecideResult  DecidePermissionResult       `json:"permissionDecideResult"`
	}
	if err := json.Unmarshal(raw, &fix); err != nil {
		t.Fatalf("unmarshal presence/permission fixtures: %v", err)
	}
	if !fix.PresenceResult.Known || !fix.PresenceResult.Offline || fix.PresenceRequest.OfflineThresholdMs != 1800000 {
		t.Fatalf("unexpected presence fixture: req=%+v res=%+v", fix.PresenceRequest, fix.PresenceResult)
	}
	if fix.HumanActivityEvent.Source != "im:message" || fix.HumanActivityEvent.At == 0 {
		t.Fatalf("unexpected humanActivityEvent fixture: %+v", fix.HumanActivityEvent)
	}
	if len(fix.PermissionsResult.Permissions) != 1 || len(fix.PermissionsResult.Permissions[0].Options) != 2 {
		t.Fatalf("unexpected permissionsResult fixture: %+v", fix.PermissionsResult)
	}
	if fix.PermissionDecideRequest.Mode != PermissionDecisionModeDutyProxy || fix.PermissionDecideRequest.Policy == nil || !fix.PermissionDecideRequest.Policy.Enabled {
		t.Fatalf("unexpected permissionDecideRequest fixture: %+v", fix.PermissionDecideRequest)
	}
	if !fix.PermissionDecideResult.OK || fix.PermissionDecideResult.Outcome != "settled" || fix.PermissionDecideResult.Audit == nil {
		t.Fatalf("unexpected permissionDecideResult fixture: %+v", fix.PermissionDecideResult)
	}
}

func TestTopicsListPaginationFixture(t *testing.T) {
	fixturePath := filepath.Join("..", "..", "protocol", "gateway-plugins", "v1", "payloads", "topics-manage.json")
	raw, err := os.ReadFile(fixturePath)
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	var fix struct {
		ListRequest ListTopicsParams `json:"listRequest"`
		ListResult  ListTopicsResult `json:"listResult"`
	}
	if err := json.Unmarshal(raw, &fix); err != nil {
		t.Fatalf("unmarshal list pagination fixture: %v", err)
	}
	if !fix.ListRequest.IncludeOrdinary || fix.ListRequest.Limit != 100 || fix.ListRequest.Cursor != "web:t:main:th-100" {
		t.Fatalf("unexpected listRequest fixture: %+v", fix.ListRequest)
	}
	if len(fix.ListResult.Topics) != 1 || fix.ListResult.NextCursor != "web:t:main:th-101" {
		t.Fatalf("unexpected listResult fixture: %+v", fix.ListResult)
	}
}

func TestDeliverTopicMessageParamsLocalizedJSON(t *testing.T) {
	lt := Localized("Offline Handover", map[string]string{"zh-CN": "离线期间交接汇报"})
	in := DeliverTopicMessageParams{
		OperationID:   "handover:100",
		TopicID:       "web:main/th-1",
		Text:          lt.Default(),
		LocalizedText: &lt,
		Source:        "super-agent:handover",
	}
	raw, err := json.Marshal(in)
	if err != nil {
		t.Fatalf("marshal localized deliver: %v", err)
	}
	var out DeliverTopicMessageParams
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("unmarshal localized deliver: %v", err)
	}
	if out.LocalizedText == nil || out.LocalizedText.Resolve("zh-CN") != "离线期间交接汇报" || out.LocalizedText.Resolve("en") != "Offline Handover" {
		t.Fatalf("unexpected localized round-trip: %+v", out)
	}

	plain := DeliverTopicMessageParams{
		TopicID: "web:main/th-1",
		Text:    "plain update",
		Source:  "super-agent:follow",
	}
	rawPlain, err := json.Marshal(plain)
	if err != nil {
		t.Fatalf("marshal plain deliver: %v", err)
	}
	var outPlain DeliverTopicMessageParams
	if err := json.Unmarshal(rawPlain, &outPlain); err != nil {
		t.Fatalf("unmarshal plain deliver: %v", err)
	}
	if outPlain.LocalizedText != nil || outPlain.Text != "plain update" {
		t.Fatalf("unexpected plain round-trip: %+v", outPlain)
	}
}

func TestStopTopicFixtureAndRPC(t *testing.T) {
fixturePath := filepath.Join("..", "..", "protocol", "gateway-plugins", "v1", "payloads", "topics-stop.json")
raw, err := os.ReadFile(fixturePath)
if err != nil {
	t.Fatalf("read topics-stop fixture: %v", err)
}
var fix struct {
	StopBySessionRequest StopTopicParams `json:"stopBySessionRequest"`
	StopByCardRequest    StopTopicParams `json:"stopByCardRequest"`
	StopResultStopped    StopTopicResult `json:"stopResultStopped"`
	StopResultIdle       StopTopicResult `json:"stopResultIdle"`
}
if err := json.Unmarshal(raw, &fix); err != nil {
	t.Fatalf("unmarshal topics-stop fixture: %v", err)
}
if fix.StopBySessionRequest.TopicID != "web:t:main:th-101" || fix.StopBySessionRequest.SessionCallToken == "" {
	t.Fatalf("unexpected stopBySessionRequest: %+v", fix.StopBySessionRequest)
}
if fix.StopByCardRequest.CardActionToken == "" {
	t.Fatalf("unexpected stopByCardRequest: %+v", fix.StopByCardRequest)
}
if !fix.StopResultStopped.Stopped || fix.StopResultStopped.Status != "stopped" || fix.StopResultStopped.SubAgentsStopped != 1 {
	t.Fatalf("unexpected stopResultStopped: %+v", fix.StopResultStopped)
}
if fix.StopResultIdle.Stopped || fix.StopResultIdle.Status != "idle" {
	t.Fatalf("unexpected stopResultIdle: %+v", fix.StopResultIdle)
}
}
