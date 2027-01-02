package app

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/super-agent/internal/store"
)

type fakeTopicState struct {
	summary  sdk.TopicSummary
	messages []sdk.TopicMessageItem
}

type fakeWorkTopic struct {
	summary   sdk.TopicSummary
	latest    *sdk.TopicTurnRecord
	collapsed bool
	line      string
}

type fakeGateway struct {
	t *testing.T

	mu             sync.Mutex
	topics         map[string]*fakeTopicState
	topicOrder     []string
	nextMsgID      int64
	dutySends      []sdk.SendTopicMessageParams
	deliveries     []sdk.DeliverTopicMessageParams
	ensureCalls    []sdk.EnsureTopicParams
	openCalls      []sdk.OpenWorkSessionParams
	workTopics     []*fakeWorkTopic
	resetCalls     []sdk.ResetTopicSessionParams
	sendFailLeft   int
	readGate       chan struct{} // while set, reading a topic waits until it is closed
	primaryControl sdk.TopicControlStatus // what topics.get says of the primary topic; refused while empty
	ensureFailLeft int
	onNewApp       func(a *App)
	triggerUpserts []sdk.UpsertTriggerParams
	triggerPauses  []sdk.MutateTriggerParams
	onAgentsHealth func()
	listPageMax    int
	listCalls      []sdk.ListTopicsParams
	failListOnce   bool
	presenceFn     func(sdk.GetHumanPresenceParams) sdk.HumanPresenceSnapshot
	pendingPermsFn func() []sdk.PendingPermissionView
	postedCards    []sdk.PostCardParams
	updatedCards   []sdk.UpdateCardParams
	stopCalls      []sdk.StopTopicParams
	stopFn         func(sdk.StopTopicParams) (sdk.StopTopicResult, *sdk.RPCError)

	gwToPlugin *io.PipeWriter
	pluginToGw *io.PipeReader
	writeMu    sync.Mutex

	respMu    sync.Mutex
	respChans map[string]chan map[string]any
	nextReqID int
}

func newFakeGateway(t *testing.T) *fakeGateway {
	t.Helper()
	return &fakeGateway{
		t:         t,
		topics:    make(map[string]*fakeTopicState),
		respChans: make(map[string]chan map[string]any),
	}
}

func (g *fakeGateway) addOrdinaryTopic(topicID, title string, msgs ...string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	ts := &fakeTopicState{
		summary: sdk.TopicSummary{
			TopicID:  topicID,
			AgentID:  "worker",
			Title:    title,
			Ordinary: true,
		},
	}
	g.topics[topicID] = ts
	g.topicOrder = append(g.topicOrder, topicID)
	for _, m := range msgs {
		g.nextMsgID++
		ts.messages = append(ts.messages, sdk.TopicMessageItem{
			ID:   g.nextMsgID,
			Role: "user",
			Kind: "normal",
			Text: m,
		})
	}
}

func (g *fakeGateway) appendMessage(topicID, role, text string) int64 {
	g.mu.Lock()
	defer g.mu.Unlock()
	ts := g.topics[topicID]
	if ts == nil {
		g.t.Fatalf("unknown topic %s", topicID)
	}
	g.nextMsgID++
	ts.messages = append(ts.messages, sdk.TopicMessageItem{
		ID:   g.nextMsgID,
		Role: role,
		Kind: "normal",
		Text: text,
	})
	return g.nextMsgID
}

func (g *fakeGateway) startApp(
	dataDir string,
	initCfg map[string]any,
	beforeStart func(ctx context.Context, p *sdk.Plugin),
) (*App, func()) {
	g.t.Helper()
	pr1, pw1 := io.Pipe()
	pr2, pw2 := io.Pipe()
	g.gwToPlugin = pw1
	g.pluginToGw = pr2

	a := New(io.Discard)
	g.mu.Lock()
	onNewApp := g.onNewApp
	g.mu.Unlock()
	if onNewApp != nil {
		onNewApp(a)
	}
	p, err := sdk.NewPlugin(sdk.Options{
		Reader:        pr1,
		Writer:        pw2,
		Logger:        io.Discard,
		PluginID:      PluginID,
		PluginVersion: PluginVersion,
		Handlers:      a.Handlers(),
		Capabilities: sdk.Capabilities{
			Required: RequiredCapabilities,
			Optional: OptionalCapabilities,
		},
		OnInitialized: func(ctx context.Context, plugin *sdk.Plugin) {
			if beforeStart != nil {
				beforeStart(ctx, plugin)
			}
			a.Start(context.WithoutCancel(ctx), plugin)
		},
		OnShutdown: func(context.Context) error {
			a.Stop()
			return nil
		},
	})
	if err != nil {
		g.t.Fatalf("NewPlugin: %v", err)
	}

	runDone := make(chan struct{})
	go func() {
		defer close(runDone)
		_ = p.Run()
	}()

	readerDone := make(chan struct{})
	go func() {
		defer close(readerDone)
		g.serveFrames(pr2)
	}()

	granted := append(append([]string{}, RequiredCapabilities...), OptionalCapabilities...)
	if initCfg == nil {
		initCfg = map[string]any{}
	}
	initRes := g.request("protocol.initialize", map[string]any{
		"apiVersion":     1,
		"pluginId":       PluginID,
		"gatewayVersion": "4.15.0",
		"dataDir":        dataDir,
		"capabilities":   map[string]any{"available": granted},
		"config":         initCfg,
	})
	if initRes["error"] != nil {
		g.t.Fatalf("protocol.initialize failed: %+v", initRes["error"])
	}
	g.notify("protocol.initialized", map[string]any{
		"grantedCapabilities": granted,
	})

	cleanup := func() {
		_ = g.request("protocol.shutdown", map[string]any{})
		_ = pw1.Close()
		_ = pw2.Close()
		<-runDone
		<-readerDone
	}
	return a, cleanup
}

func (g *fakeGateway) writeJSON(v any) {
	b, err := json.Marshal(v)
	if err != nil {
		g.t.Fatalf("marshal frame: %v", err)
	}
	g.writeMu.Lock()
	defer g.writeMu.Unlock()
	_, _ = g.gwToPlugin.Write(append(b, '\n'))
}

func (g *fakeGateway) notify(method string, params any) {
	g.writeJSON(map[string]any{
		"jsonrpc": "2.0",
		"method":  method,
		"params":  params,
	})
}

func (g *fakeGateway) request(method string, params any) map[string]any {
	g.respMu.Lock()
	g.nextReqID++
	id := g.nextReqID
	key := fmt.Sprintf("%d", id)
	ch := make(chan map[string]any, 1)
	g.respChans[key] = ch
	g.respMu.Unlock()

	g.writeJSON(map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"method":  method,
		"params":  params,
	})
	return <-ch
}

func (g *fakeGateway) callAction(action string, params map[string]any) map[string]any {
	g.t.Helper()
	return g.callActionFrom("web:main/th-1", action, params)
}

func (g *fakeGateway) callActionFrom(topicID, action string, params map[string]any) map[string]any {
	g.t.Helper()
	if params == nil {
		params = map[string]any{}
	}
	resp := g.request(sdk.MethodSessionsCall, map[string]any{
		"action": action,
		"params": params,
		"context": map[string]any{
			"conversation": store.CanonicalConversationKey(topicID),
			"platform":     "web",
			"topic":        topicID,
			"agent":        "main-butler",
			"turn":         1,
		},
	})
	if resp["error"] != nil {
		g.t.Fatalf("sessions.call %s failed: %+v", action, resp["error"])
	}
	res, _ := resp["result"].(map[string]any)
	return res
}

func (g *fakeGateway) sendSettingsChanged(revision int, values map[string]any) map[string]any {
	g.t.Helper()
	resp := g.request("settings.changed", map[string]any{
		"revision": revision,
		"values":   values,
	})
	if resp["error"] != nil {
		g.t.Fatalf("settings.changed rev=%d failed: %+v", revision, resp["error"])
	}
	res, _ := resp["result"].(map[string]any)
	return res
}

func (g *fakeGateway) serveFrames(r io.Reader) {
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 64*1024), 4*1024*1024)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" {
			continue
		}
		var frame map[string]any
		if err := json.Unmarshal([]byte(line), &frame); err != nil {
			continue
		}
		if _, hasMethod := frame["method"]; hasMethod {
			go g.handlePluginRPC(frame)
			continue
		}
		if idRaw, ok := frame["id"]; ok {
			key := fmt.Sprintf("%v", idRaw)
			g.respMu.Lock()
			ch := g.respChans[key]
			delete(g.respChans, key)
			g.respMu.Unlock()
			if ch != nil {
				ch <- frame
			}
		}
	}
}

func (g *fakeGateway) handlePluginRPC(frame map[string]any) {
	method, _ := frame["method"].(string)
	id := frame["id"]
	paramsBytes, _ := json.Marshal(frame["params"])

	reply := func(result any) {
		g.writeJSON(map[string]any{
			"jsonrpc": "2.0",
			"id":      id,
			"result":  result,
		})
	}

	switch method {
	case sdk.MethodInstructionsGet:
		reply(sdk.ActiveInstructionsView{})
	case sdk.MethodAgentsHealth:
		g.mu.Lock()
		hook := g.onAgentsHealth
		g.mu.Unlock()
		if hook != nil {
			hook()
		}
		reply(sdk.GetAgentsHealthResult{
			Agents: []sdk.AgentHealthRecord{
				{AgentID: "main-butler", Availability: sdk.AgentAvailabilityAvailable},
				{AgentID: "duty-worker", Availability: sdk.AgentAvailabilityAvailable},
			},
		})
	case sdk.MethodEventsSubscribe:
		reply(map[string]any{})
	case sdk.MethodTopicsEnsure:
		var p sdk.EnsureTopicParams
		_ = json.Unmarshal(paramsBytes, &p)
		g.mu.Lock()
		g.ensureCalls = append(g.ensureCalls, p)
		shouldFail := false
		if g.ensureFailLeft > 0 {
			g.ensureFailLeft--
			shouldFail = true
		}
		g.mu.Unlock()
		if shouldFail {
			g.writeJSON(map[string]any{
				"jsonrpc": "2.0",
				"id":      id,
				"error": map[string]any{
					"code":    sdk.ErrCodeInternalError,
					"message": "temporary ensure primary failure",
				},
			})
			return
		}
		reply(sdk.EnsureTopicResult{
			Topic: sdk.TopicSummary{
				TopicID: "web:main/primary",
				Key:     p.Key,
				Role:    p.Role,
				AgentID: p.AgentID,
				Title:   p.Title,
			},
		})
	case sdk.MethodTopicsList:
		var p sdk.ListTopicsParams
		_ = json.Unmarshal(paramsBytes, &p)
		g.mu.Lock()
		g.listCalls = append(g.listCalls, p)
		if g.failListOnce && p.IncludeOrdinary {
			g.failListOnce = false
			g.mu.Unlock()
			g.writeJSON(map[string]any{
				"jsonrpc": "2.0",
				"id":      id,
				"error": map[string]any{
					"code":    sdk.ErrCodeInternalError,
					"message": "Response for topics.list exceeded maximum frame size",
					"data":    map[string]any{"reason": "frame_too_large", "method": sdk.MethodTopicsList},
				},
			})
			return
		}
		out := make([]sdk.TopicSummary, 0, len(g.topicOrder))
		for _, tid := range g.topicOrder {
			ts := g.topics[tid]
			if ts.summary.Ordinary && !p.IncludeOrdinary {
				continue
			}
			out = append(out, ts.summary)
		}
		for _, wt := range g.workTopics {
			out = append(out, wt.summary)
		}
		pageMax := g.listPageMax
		g.mu.Unlock()
		if p.Limit > 0 || p.Cursor != "" {
			sort.Slice(out, func(i, j int) bool { return out[i].TopicID < out[j].TopicID })
			if p.Cursor != "" {
				filtered := out[:0]
				for _, item := range out {
					if item.TopicID > p.Cursor {
						filtered = append(filtered, item)
					}
				}
				out = filtered
			}
			limit := p.Limit
			if limit <= 0 {
				limit = 100
			}
			if pageMax > 0 && pageMax < limit {
				limit = pageMax
			}
			nextCursor := ""
			if len(out) > limit {
				out = out[:limit]
				nextCursor = out[len(out)-1].TopicID
			}
			reply(sdk.ListTopicsResult{Topics: out, NextCursor: nextCursor})
			return
		}
		reply(sdk.ListTopicsResult{Topics: out})
	case sdk.MethodTopicsReadMessages:
		g.mu.Lock()
		gate := g.readGate
		g.mu.Unlock()
		if gate != nil {
			<-gate
		}
		var raw map[string]any
		_ = json.Unmarshal(paramsBytes, &raw)
		topicID, _ := raw["topicId"].(string)
		limit := 50
		if lv, ok := raw["limit"].(float64); ok && int(lv) > 0 {
			limit = int(lv)
		}
		includeTools, _ := raw["includeTools"].(bool)
		sinceVal, hasSince := raw["sinceMessageId"].(float64)
		since := int64(sinceVal)

		g.mu.Lock()
		ts := g.topics[topicID]
		var selected []sdk.TopicMessageItem
		var nextID int64
		hasMore := false
		if ts != nil {
			if hasSince {
				nextID = since
				var after []sdk.TopicMessageItem
				for _, m := range ts.messages {
					if m.ID > since {
						after = append(after, m)
					}
				}
				if len(after) > limit {
					hasMore = true
					after = after[:limit]
				}
				for _, m := range after {
					if m.ID > nextID {
						nextID = m.ID
					}
					if !includeTools && m.Role == "tool" {
						continue
					}
					selected = append(selected, m)
				}
			} else {
				// Tail read: mirrors gateway HistoryStore.read(key, { limit }).
				start := len(ts.messages) - limit
				if start < 0 {
					start = 0
				}
				tail := ts.messages[start:]
				for _, m := range tail {
					if m.ID > nextID {
						nextID = m.ID
					}
					if !includeTools && m.Role == "tool" {
						continue
					}
					selected = append(selected, m)
				}
			}
		}
		g.mu.Unlock()
		reply(sdk.ReadTopicMessagesResult{
			TopicID:       topicID,
			Messages:      selected,
			NextMessageID: nextID,
			HasMore:       hasMore,
		})
	case sdk.MethodTopicsOpen:
		var p sdk.OpenWorkSessionParams
		_ = json.Unmarshal(paramsBytes, &p)
		g.mu.Lock()
		g.openCalls = append(g.openCalls, p)
		var wt *fakeWorkTopic
		for _, t := range g.workTopics {
			if t.summary.Key == p.Key {
				wt = t
			}
		}
		created := wt == nil
		if created {
			wt = &fakeWorkTopic{summary: sdk.TopicSummary{
				TopicID:       fmt.Sprintf("web:main/duty-%d", len(g.workTopics)+1),
				Key:           p.Key,
				Role:          sdk.ManagedTopicRoleWork,
				AgentID:       p.AgentID,
				ControlStatus: sdk.TopicControlStatusActive,
			}}
			g.workTopics = append(g.workTopics, wt)
		}
		wt.summary.Title = p.Title
		summary := wt.summary
		g.mu.Unlock()
		reply(sdk.OpenWorkSessionResult{Topic: summary, Created: created})
	case sdk.MethodTopicsGet:
		var p sdk.GetTopicParams
		_ = json.Unmarshal(paramsBytes, &p)
		wt := g.workTopic(p.TopicID)
		g.mu.Lock()
		primary := g.primaryControl
		g.mu.Unlock()
		if primary != "" && p.TopicID == "web:main/primary" {
			reply(sdk.GetTopicResult{Topic: sdk.TopicSummary{TopicID: p.TopicID, ControlStatus: primary}})
			return
		}
		if wt == nil {
			g.writeJSON(map[string]any{"jsonrpc": "2.0", "id": id, "error": map[string]any{
				"code": sdk.ErrCodePermissionDenied, "message": "not owned", "data": map[string]any{"reason": "not_topic_owner"},
			}})
			return
		}
		g.mu.Lock()
		res := sdk.GetTopicResult{Topic: wt.summary, LatestTurn: wt.latest}
		g.mu.Unlock()
		reply(res)
	case sdk.MethodTopicsSetStatus:
		var p sdk.SetTopicStatusParams
		_ = json.Unmarshal(paramsBytes, &p)
		if wt := g.workTopic(p.TopicID); wt != nil {
			g.mu.Lock()
			wt.line = ""
			if p.Text != nil {
				wt.line = p.Text.Plain
			}
			g.mu.Unlock()
		}
		reply(map[string]any{"topicId": p.TopicID, "changed": true})
	case sdk.MethodTopicsSetVisibility:
		var p sdk.SetTopicVisibilityParams
		_ = json.Unmarshal(paramsBytes, &p)
		if wt := g.workTopic(p.TopicID); wt != nil {
			g.mu.Lock()
			wt.collapsed = p.Visibility == sdk.TopicVisibilityCollapsed
			g.mu.Unlock()
		}
		reply(sdk.SetTopicVisibilityResult{Visibility: p.Visibility, Changed: true})
	case sdk.MethodTopicsSend:
		var p sdk.SendTopicMessageParams
		_ = json.Unmarshal(paramsBytes, &p)
		g.mu.Lock()
		fail := g.sendFailLeft > 0
		if fail {
			g.sendFailLeft--
		} else {
			g.dutySends = append(g.dutySends, p)
		}
		g.mu.Unlock()
		if fail {
			g.writeJSON(map[string]any{"jsonrpc": "2.0", "id": id, "error": map[string]any{
				"code": sdk.ErrCodeInternalError, "message": "temporary send failure",
			}})
			return
		}
		reply(sdk.SendTopicMessageResult{TopicID: p.TopicID, Status: "started"})
	case sdk.MethodTopicsDeliver:
		var p sdk.DeliverTopicMessageParams
		_ = json.Unmarshal(paramsBytes, &p)
		g.mu.Lock()
		g.deliveries = append(g.deliveries, p)
		g.mu.Unlock()
		reply(sdk.DeliverTopicMessageResult{TopicID: p.TopicID, Status: "delivered"})
	case sdk.MethodTopicsReset:
		var p sdk.ResetTopicSessionParams
		_ = json.Unmarshal(paramsBytes, &p)
		g.mu.Lock()
		g.resetCalls = append(g.resetCalls, p)
		g.mu.Unlock()
		reply(map[string]any{"topicId": p.TopicID, "generation": 1})
	case sdk.MethodTopicsStop:
		var p sdk.StopTopicParams
		_ = json.Unmarshal(paramsBytes, &p)
		g.mu.Lock()
		g.stopCalls = append(g.stopCalls, p)
		fn := g.stopFn
		g.mu.Unlock()
		if fn != nil {
			res, rpcErr := fn(p)
			if rpcErr != nil {
				g.writeJSON(map[string]any{
					"jsonrpc": "2.0",
					"id":      id,
					"error": map[string]any{
						"code":    rpcErr.Code,
						"message": rpcErr.Message,
					},
				})
				return
			}
			reply(res)
			return
		}
		reply(sdk.StopTopicResult{
			TopicID:         p.TopicID,
			ConversationKey: p.TopicID,
			Status:          "stopped",
			Stopped:         true,
			Outcome:         "running",
			Actor:           "session:web:t:main:th-1",
			StoppedAt:       1_700_000_000_000,
		})
	case sdk.MethodCardsPost:
		var p sdk.PostCardParams
		_ = json.Unmarshal(paramsBytes, &p)
		g.mu.Lock()
		g.postedCards = append(g.postedCards, p)
		cardIdx := len(g.postedCards)
		g.mu.Unlock()
		reply(sdk.PostCardResult{
			Card: sdk.CardSummary{
				CardID:        fmt.Sprintf("crd_%04d", cardIdx),
				PluginID:      PluginID,
				CardKey:       p.CardKey,
				TopicID:       p.TopicID,
				MessageID:     fmt.Sprintf("msg_crd_%d", cardIdx),
				Title:         p.Title,
				State:         sdk.CardStateOpen,
				Version:       1,
				CloseOnAction: true,
			},
			Created: true,
		})
	case sdk.MethodCardsUpdate:
		var p sdk.UpdateCardParams
		_ = json.Unmarshal(paramsBytes, &p)
		g.mu.Lock()
		g.updatedCards = append(g.updatedCards, p)
		g.mu.Unlock()
		reply(sdk.GetCardResult{
			Card: sdk.CardSummary{
				CardID:   p.CardID,
				PluginID: PluginID,
				State:    sdk.CardStateResolved,
				Version:  2,
			},
		})
	case sdk.MethodTopicsPresence:
		var p sdk.GetHumanPresenceParams
		_ = json.Unmarshal(paramsBytes, &p)
		g.mu.Lock()
		fn := g.presenceFn
		g.mu.Unlock()
		if fn != nil {
			reply(fn(p))
		} else {
			reply(map[string]any{"online": true})
		}
	case sdk.MethodTopicsPermissions:
		g.mu.Lock()
		fn := g.pendingPermsFn
		g.mu.Unlock()
		var perms []sdk.PendingPermissionView
		if fn != nil {
			perms = fn()
		}
		reply(sdk.ListPendingPermissionsResult{Permissions: perms})
	case sdk.MethodTriggersUpsert:
		var p sdk.UpsertTriggerParams
		_ = json.Unmarshal(paramsBytes, &p)
		g.mu.Lock()
		g.triggerUpserts = append(g.triggerUpserts, p)
		g.mu.Unlock()
		reply(sdk.UpsertTriggerResult{
			Trigger: sdk.TriggerSummary{TriggerID: "trg-" + p.Key, Key: p.Key},
		})
	case sdk.MethodTriggersPause:
		var p sdk.MutateTriggerParams
		_ = json.Unmarshal(paramsBytes, &p)
		g.mu.Lock()
		g.triggerPauses = append(g.triggerPauses, p)
		g.mu.Unlock()
		reply(map[string]any{"paused": true})
	default:
		reply(map[string]any{})
	}
}

func (g *fakeGateway) dutyMessages() []sdk.SendTopicMessageParams {
	g.mu.Lock()
	defer g.mu.Unlock()
	out := make([]sdk.SendTopicMessageParams, len(g.dutySends))
	copy(out, g.dutySends)
	return out
}

func (g *fakeGateway) deliveredMessages() []sdk.DeliverTopicMessageParams {
	g.mu.Lock()
	defer g.mu.Unlock()
	out := make([]sdk.DeliverTopicMessageParams, len(g.deliveries))
	copy(out, g.deliveries)
	return out
}

func (g *fakeGateway) workTopic(topicID string) *fakeWorkTopic {
	g.mu.Lock()
	defer g.mu.Unlock()
	for _, t := range g.workTopics {
		if store.SameTopicID(t.summary.TopicID, topicID) {
			return t
		}
	}
	return nil
}

func (g *fakeGateway) finishDutyTurn(a *App) {
	a.onDutyTopicTurnEnded(context.Background(), sdk.TopicTurnRecord{
		TopicID: a.currentDutyTopicID(),
		TurnID:  "duty-turn",
		Status:  sdk.TopicTurnStatusDone,
		Reply:   "ok",
	})
}

func TestPatrolFirstEnableDoesNotBackfill(t *testing.T) {
	gw := newFakeGateway(t)
	gw.addOrdinaryTopic("web:main/old-1", "Old 1", "old-1a", "old-1b")
	gw.addOrdinaryTopic("web:main/old-2", "Old 2", "old-2a")
	gw.addOrdinaryTopic("web:main/old-3", "Old 3", "old-3a", "old-3b", "old-3c")
	longMsgs := make([]string, 70)
	for i := range longMsgs {
		longMsgs[i] = fmt.Sprintf("long-old-%d", i+1)
	}
	gw.addOrdinaryTopic("web:main/old-long", "Old Long", longMsgs...)

	dataDir := t.TempDir()
	a, cleanup := gw.startApp(dataDir, map[string]any{
		"roles.main.agent":            "main-butler",
		"roles.duty.agent":            "duty-worker",
		"subscriptions.patrol_enabled": true,
	}, nil)
	defer cleanup()

	a.waitReady(context.Background())

	for round := 1; round <= 2; round++ {
		res := gw.callAction("duty.patrol", nil)
		if res["changed"] != float64(0) || res["queued"] != float64(0) || res["woke"] != false {
			t.Fatalf("round %d: expected changed=0 queued=0 woke=false, got %+v", round, res)
		}
		pending, processing, done, err := a.st.CountDutyEvents(context.Background())
		if err != nil {
			t.Fatalf("CountDutyEvents: %v", err)
		}
		if pending != 0 || processing != 0 || done != 0 {
			t.Fatalf("round %d: expected 0 duty events in store, got pending=%d processing=%d done=%d", round, pending, processing, done)
		}
		if msgs := gw.dutyMessages(); len(msgs) != 0 {
			t.Fatalf("round %d: expected 0 messages sent to duty agent, got %d: %+v", round, len(msgs), msgs)
		}
	}
}

func TestPatrolCapturesMessagesAfterEnableBeforeFirstPatrolAndNewTopics(t *testing.T) {
	gw := newFakeGateway(t)
	gw.addOrdinaryTopic("web:main/existing", "Existing", "old-before-enable-1", "old-before-enable-2")

	dataDir := t.TempDir()
	a, cleanup := gw.startApp(dataDir, map[string]any{
		"roles.main.agent":            "main-butler",
		"roles.duty.agent":            "duty-worker",
		"subscriptions.patrol_enabled": true,
	}, nil)
	defer cleanup()

	a.waitReady(context.Background())

	// Messages arriving AFTER enable but BEFORE the first patrol, plus a brand-new topic.
	gw.appendMessage("web:main/existing", "user", "fresh-after-enable")
	gw.addOrdinaryTopic("web:main/new-topic", "New Topic", "brand-new-topic-msg")

	res := gw.callAction("duty.patrol", nil)
	if res["changed"] != float64(2) || res["queued"] != float64(2) || res["woke"] != true {
		t.Fatalf("expected changed=2 queued=2 woke=true, got %+v", res)
	}
	pending, processing, done, err := a.st.CountDutyEvents(context.Background())
	if err != nil {
		t.Fatalf("CountDutyEvents: %v", err)
	}
	if pending+processing+done != 2 {
		t.Fatalf("expected 2 queued duty events, got pending=%d processing=%d done=%d", pending, processing, done)
	}
	msgs := gw.dutyMessages()
	if len(msgs) != 1 {
		t.Fatalf("expected 1 duty batch message, got %d", len(msgs))
	}
	prompt := msgs[0].Text
	if !strings.Contains(prompt, "fresh-after-enable") || !strings.Contains(prompt, "brand-new-topic-msg") {
		t.Fatalf("duty prompt missing post-enable messages: %s", prompt)
	}
	if strings.Contains(prompt, "old-before-enable") {
		t.Fatalf("duty prompt leaked pre-enable message: %s", prompt)
	}
	if !strings.Contains(prompt, "web:main/existing (Existing) has 1 new message(s)") {
		t.Fatalf("expected existing topic delta count to be 1 (excluding pre-enable messages), got: %s", prompt)
	}
}

func TestPatrolToggleOffToOnDoesNotBackfillGap(t *testing.T) {
	gw := newFakeGateway(t)
	gw.addOrdinaryTopic("web:main/t1", "T1", "before-start")

	dataDir := t.TempDir()
	a, cleanup := gw.startApp(dataDir, map[string]any{
		"roles.main.agent":            "main-butler",
		"roles.duty.agent":            "duty-worker",
		"subscriptions.patrol_enabled": false,
	}, nil)
	defer cleanup()

	a.waitReady(context.Background())

	// Messages arrive while patrol is disabled.
	gw.appendMessage("web:main/t1", "user", "during-disabled-gap")
	gw.addOrdinaryTopic("web:main/t2", "T2", "created-while-disabled")

	// Enable patrol via settings.changed.
	gw.sendSettingsChanged(1, map[string]any{
		"roles.main.agent":            "main-butler",
		"roles.duty.agent":            "duty-worker",
		"subscriptions.patrol_enabled": true,
	})

	// First patrol after enabling must not backfill messages from the disabled period.
	res1 := gw.callAction("duty.patrol", nil)
	if res1["changed"] != float64(0) || res1["queued"] != float64(0) || res1["woke"] != false {
		t.Fatalf("expected no backfill after false->true, got %+v", res1)
	}
	if msgs := gw.dutyMessages(); len(msgs) != 0 {
		t.Fatalf("expected 0 duty messages after false->true, got %d: %+v", len(msgs), msgs)
	}

	// Message arriving AFTER enabling patrol IS discovered.
	gw.appendMessage("web:main/t1", "user", "after-patrol-enabled")
	res2 := gw.callAction("duty.patrol", nil)
	if res2["changed"] != float64(1) || res2["queued"] != float64(1) || res2["woke"] != true {
		t.Fatalf("expected 1 new message after enable, got %+v", res2)
	}
	msgs := gw.dutyMessages()
	if len(msgs) != 1 || !strings.Contains(msgs[0].Text, "after-patrol-enabled") || strings.Contains(msgs[0].Text, "during-disabled-gap") {
		t.Fatalf("unexpected duty messages: %+v", msgs)
	}
	gw.finishDutyTurn(a)

	// Toggle true -> false, add messages during disabled window, then false -> true again.
	gw.sendSettingsChanged(2, map[string]any{
		"roles.main.agent":            "main-butler",
		"roles.duty.agent":            "duty-worker",
		"subscriptions.patrol_enabled": false,
	})
	gw.appendMessage("web:main/t1", "user", "second-disabled-gap")
	gw.sendSettingsChanged(3, map[string]any{
		"roles.main.agent":            "main-butler",
		"roles.duty.agent":            "duty-worker",
		"subscriptions.patrol_enabled": true,
	})
	res3 := gw.callAction("duty.patrol", nil)
	if res3["changed"] != float64(0) || res3["queued"] != float64(0) || res3["woke"] != false {
		t.Fatalf("expected no backfill on second false->true, got %+v", res3)
	}
	if len(gw.dutyMessages()) != 1 {
		t.Fatalf("expected duty message count to stay 1, got %d", len(gw.dutyMessages()))
	}
}

func TestPatrolNormalRestartResumesWithoutLossOrDuplication(t *testing.T) {
	gw := newFakeGateway(t)
	gw.addOrdinaryTopic("web:main/t1", "T1", "old-1", "old-2")
	dataDir := t.TempDir()

	a1, cleanup1 := gw.startApp(dataDir, map[string]any{
		"roles.main.agent":            "main-butler",
		"roles.duty.agent":            "duty-worker",
		"subscriptions.patrol_enabled": true,
	}, nil)
	a1.waitReady(context.Background())

	gw.appendMessage("web:main/t1", "user", "before-restart-msg")
	res1 := gw.callAction("duty.patrol", nil)
	if res1["queued"] != float64(1) || res1["woke"] != true {
		t.Fatalf("pre-restart patrol: %+v", res1)
	}
	gw.finishDutyTurn(a1)
	cleanup1()

	// While plugin is stopped, a new message arrives on t1 and a new topic t2 is created.
	gw.appendMessage("web:main/t1", "user", "missed-during-restart")
	gw.addOrdinaryTopic("web:main/t2", "T2", "new-topic-during-restart")

	a2, cleanup2 := gw.startApp(dataDir, map[string]any{
		"roles.main.agent":            "main-butler",
		"roles.duty.agent":            "duty-worker",
		"subscriptions.patrol_enabled": true,
	}, nil)
	defer cleanup2()
	a2.waitReady(context.Background())

	res2 := gw.callAction("duty.patrol", nil)
	if res2["changed"] != float64(2) || res2["queued"] != float64(2) || res2["woke"] != true {
		t.Fatalf("post-restart patrol expected changed=2 queued=2 woke=true, got %+v", res2)
	}
	msgs := gw.dutyMessages()
	if len(msgs) != 2 {
		t.Fatalf("expected 2 total duty messages (1 before + 1 after restart), got %d", len(msgs))
	}
	afterPrompt := msgs[1].Text
	if !strings.Contains(afterPrompt, "missed-during-restart") || !strings.Contains(afterPrompt, "new-topic-during-restart") {
		t.Fatalf("post-restart duty prompt missing messages: %s", afterPrompt)
	}
	if strings.Contains(afterPrompt, "before-restart-msg") || strings.Contains(afterPrompt, "old-1") {
		t.Fatalf("post-restart duty prompt repeated old messages: %s", afterPrompt)
	}

	// Next patrol must be clean (no duplicates).
	gw.finishDutyTurn(a2)
	res3 := gw.callAction("duty.patrol", nil)
	if res3["changed"] != float64(0) || res3["queued"] != float64(0) || res3["woke"] != false {
		t.Fatalf("expected clean follow-up patrol, got %+v", res3)
	}
}

func TestPatrolUpgradeFrom4150WithLegacyCursorsDoesNotBackfill(t *testing.T) {
	gw := newFakeGateway(t)
	longMsgs := make([]string, 120)
	for i := range longMsgs {
		longMsgs[i] = fmt.Sprintf("legacy-long-%d", i+1)
	}
	gw.addOrdinaryTopic("web:main/legacy-long", "Legacy Long", longMsgs...)
	gw.addOrdinaryTopic("web:main/legacy-unseen", "Legacy Unseen", "unseen-old-1", "unseen-old-2")

	// Pre-populate SQLite DB as 4.15.0 would leave it: partial cursor at 50, no baseline meta.
	dataDir := t.TempDir()
	st, err := store.Open(filepath.Join(dataDir, "super-agent.db"))
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	if _, err := st.SetCursor(context.Background(), patrolCursorPrefix+"web:main/legacy-long", "50", nil); err != nil {
		t.Fatalf("SetCursor: %v", err)
	}
	if err := st.Close(); err != nil {
		t.Fatalf("store.Close: %v", err)
	}

	a, cleanup := gw.startApp(dataDir, map[string]any{
		"roles.main.agent":            "main-butler",
		"roles.duty.agent":            "duty-worker",
		"subscriptions.patrol_enabled": true,
	}, nil)
	defer cleanup()
	a.waitReady(context.Background())

	res1 := gw.callAction("duty.patrol", nil)
	if res1["changed"] != float64(0) || res1["queued"] != float64(0) || res1["woke"] != false {
		t.Fatalf("upgrade patrol must not backfill legacy cursors, got %+v", res1)
	}
	if msgs := gw.dutyMessages(); len(msgs) != 0 {
		t.Fatalf("expected 0 duty messages after upgrade, got %d: %+v", len(msgs), msgs)
	}

	// New message after upgrade IS detected.
	gw.appendMessage("web:main/legacy-long", "user", "brand-new-after-upgrade")
	res2 := gw.callAction("duty.patrol", nil)
	if res2["changed"] != float64(1) || res2["queued"] != float64(1) || res2["woke"] != true {
		t.Fatalf("expected 1 new message after upgrade, got %+v", res2)
	}
	msgs := gw.dutyMessages()
	if len(msgs) != 1 || !strings.Contains(msgs[0].Text, "brand-new-after-upgrade") || strings.Contains(msgs[0].Text, "legacy-long-51") {
		t.Fatalf("unexpected duty messages after upgrade: %+v", msgs)
	}
}

func TestSettingsChangedDuringStartupIsNotOverwrittenByInitialConfig(t *testing.T) {
	gw := newFakeGateway(t)
	startEntered := make(chan struct{})
	releaseStart := make(chan struct{})

	a, cleanup := gw.startApp(
		t.TempDir(),
		map[string]any{
			"primary.title":               "旧标题",
			"roles.main.agent":            "old-main",
			"roles.duty.agent":            "old-duty",
			"subscriptions.patrol_enabled": true,
		},
		func(_ context.Context, _ *sdk.Plugin) {
			close(startEntered)
			<-releaseStart
		},
	)
	defer cleanup()

	<-startEntered
	// settings.changed (rev 1) arrives and completes BEFORE Start writes initial config (rev 0).
	changedRes := gw.sendSettingsChanged(1, map[string]any{
		"primary.title":               "新标题",
		"roles.main.agent":            "new-main",
		"roles.duty.agent":            "new-duty",
		"subscriptions.patrol_enabled": false,
	})
	if changedRes["applied"] != true || changedRes["revision"] != float64(1) {
		t.Fatalf("unexpected settings.changed result: %+v", changedRes)
	}

	close(releaseStart)
	a.waitReady(context.Background())

	cfg := a.currentConfig()
	if cfg.Revision != 1 {
		t.Fatalf("cfg.Revision = %d, want 1 (stale initial config overwrote newer settings)", cfg.Revision)
	}
	if cfg.Subscriptions.PatrolEnabled {
		t.Fatalf("PatrolEnabled = true, want false from rev 1")
	}
	roles := a.resolvedRoles()
	if roles.Main.Agent != "new-main" || roles.Duty.Agent != "new-duty" {
		t.Fatalf("resolved roles = %+v, want main=new-main duty=new-duty", roles)
	}

	gw.mu.Lock()
	ensureCalls := append([]sdk.EnsureTopicParams(nil), gw.ensureCalls...)
	triggerUpserts := append([]sdk.UpsertTriggerParams(nil), gw.triggerUpserts...)
	triggerPauses := append([]sdk.MutateTriggerParams(nil), gw.triggerPauses...)
	gw.mu.Unlock()

	if len(ensureCalls) == 0 {
		t.Fatal("expected at least one topics.ensure call")
	}
	lastEnsure := ensureCalls[len(ensureCalls)-1]
	if lastEnsure.AgentID != "new-main" || lastEnsure.Title != "新标题" {
		t.Fatalf("last topics.ensure = %+v, want agentId=new-main title=新标题", lastEnsure)
	}
	if len(triggerUpserts) != 0 {
		t.Fatalf("expected 0 patrol trigger upserts when rev 1 disabled patrol, got %+v", triggerUpserts)
	}
	if len(triggerPauses) == 0 {
		t.Fatal("expected patrol trigger pause when rev 1 disabled patrol")
	}
}

func TestStaleSettingsRevisionDoesNotOverwriteNewerRevision(t *testing.T) {
	gw := newFakeGateway(t)
	a, cleanup := gw.startApp(t.TempDir(), map[string]any{
		"roles.main.agent":            "init-main",
		"subscriptions.patrol_enabled": true,
	}, nil)
	defer cleanup()
	a.waitReady(context.Background())

	// Apply rev 2 first, then deliver a stale rev 1 out of order.
	res2 := gw.sendSettingsChanged(2, map[string]any{
		"roles.main.agent":            "rev2-main",
		"subscriptions.patrol_enabled": false,
	})
	if res2["applied"] != true || res2["revision"] != float64(2) {
		t.Fatalf("rev 2 result = %+v", res2)
	}
	res1 := gw.sendSettingsChanged(1, map[string]any{
		"roles.main.agent":            "rev1-stale-main",
		"subscriptions.patrol_enabled": true,
	})
	if res1["applied"] != false || res1["revision"] != float64(2) {
		t.Fatalf("stale rev 1 should be ignored, got %+v", res1)
	}
	cfg := a.currentConfig()
	if cfg.Revision != 2 || cfg.Main.Agent != "rev2-main" || cfg.Subscriptions.PatrolEnabled {
		t.Fatalf("stale rev 1 mutated config: %+v", cfg)
	}
}

func TestPatrolPaginatesTopicsListAndRecoversFromFailedBaselineSeed(t *testing.T) {
	gw := newFakeGateway(t)
	gw.listPageMax = 3
	gw.failListOnce = true // Startup baseline seed fails once; baseline must stay unseeded.
	for i := 1; i <= 10; i++ {
		gw.addOrdinaryTopic(
			fmt.Sprintf("web:main/ord-%02d", i),
			fmt.Sprintf("Topic %02d", i),
			fmt.Sprintf("old-msg-%02d", i),
		)
	}

	dataDir := t.TempDir()
	a, cleanup := gw.startApp(dataDir, map[string]any{
		"roles.main.agent":            "main-butler",
		"roles.duty.agent":            "duty-worker",
		"subscriptions.patrol_enabled": true,
	}, nil)
	defer cleanup()
	a.waitReady(context.Background())

	// Startup seed failed because list returned frame_too_large: baseline must NOT be marked seeded.
	st, err := a.requireStore()
	if err != nil {
		t.Fatalf("requireStore: %v", err)
	}
	if a.isPatrolBaselineSeeded(context.Background(), st) {
		t.Fatal("baseline should not be marked seeded after topics.list failure")
	}

	// First patrol after failed seed must build baseline across multiple pages and NOT backfill old messages.
	res1 := gw.callAction("duty.patrol", nil)
	if res1["scanned"] != float64(10) || res1["changed"] != float64(0) || res1["queued"] != float64(0) || res1["woke"] != false {
		t.Fatalf("baseline recovery patrol must scan 10 with 0 changes, got %+v", res1)
	}
	if !a.isPatrolBaselineSeeded(context.Background(), st) {
		t.Fatal("baseline should be marked seeded after paginated recovery")
	}
	if msgs := gw.dutyMessages(); len(msgs) != 0 {
		t.Fatalf("expected 0 duty messages after baseline recovery, got %d", len(msgs))
	}

	// New message arrives in one topic; next paginated patrol picks up only that topic.
	gw.appendMessage("web:main/ord-07", "user", "fresh-event-on-07")
	res2 := gw.callAction("duty.patrol", nil)
	if res2["scanned"] != float64(10) || res2["changed"] != float64(1) || res2["queued"] != float64(1) || res2["woke"] != true {
		t.Fatalf("incremental patrol expected scanned=10 changed=1 queued=1 woke=true, got %+v", res2)
	}
	msgs := gw.dutyMessages()
	if len(msgs) != 1 || !strings.Contains(msgs[0].Text, "fresh-event-on-07") || strings.Contains(msgs[0].Text, "old-msg-") {
		t.Fatalf("unexpected duty prompt: %+v", msgs)
	}
}

func TestPatrolOutlivesTheEventThatAskedForIt(t *testing.T) {
	gw := newFakeGateway(t)
	gw.addOrdinaryTopic("web:main/a", "A", "old")
	gw.addOrdinaryTopic("web:main/b", "B", "old")
	a, cleanup := gw.startApp(t.TempDir(), nil, nil)
	defer cleanup()
	a.waitReady(context.Background())
	gw.appendMessage("web:main/a", "agent", "new in a")
	gw.appendMessage("web:main/b", "agent", "new in b")

	gate := make(chan struct{})
	gw.mu.Lock()
	gw.readGate = gate
	listed := len(gw.listCalls)
	gw.mu.Unlock()
	data, _ := json.Marshal(sdk.TriggerFiredEventData{Key: PatrolTriggerKey})
	fire := func() {
		// The gateway gives up on an event after 30 s, which ends the context it is handled under.
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan struct{})
		go func() {
			a.handleTriggerEvent(ctx, sdk.PluginEvent{Type: sdk.TriggerEventFired, Data: data})
			close(done)
		}()
		select {
		case <-done:
		case <-time.After(3 * time.Second):
			t.Error("the event waited for the whole patrol")
		}
		cancel()
	}
	fire()
	fire() // one patrol at a time
	close(gate)

	waitForCondition(t, 3*time.Second, "every topic is looked at", func() bool { return len(gw.dutyMessages()) == 1 })
	text := gw.dutyMessages()[0].Text
	if !strings.Contains(text, "new in a") || !strings.Contains(text, "new in b") {
		t.Fatalf("expected both topics in the batch:\n%s", text)
	}
	gw.mu.Lock()
	defer gw.mu.Unlock()
	if n := len(gw.listCalls) - listed; n != 1 {
		t.Fatalf("expected one patrol, topics were listed %d times", n)
	}
}
