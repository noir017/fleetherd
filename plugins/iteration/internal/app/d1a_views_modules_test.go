package app

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"sync"
	"testing"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func newTestViewApp(t *testing.T) (*App, *Registry) {
	t.Helper()
	now := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
	a := New(Options{
		Now: func() time.Time { return now },
	})
	reg := NewRegistry()
	registerModules(reg, a)

	dataDir := filepath.Join(t.TempDir(), "plugin-data", "iteration", "files")
	if err := a.initStorage(context.Background(), dataDir); err != nil {
		t.Fatalf("initStorage: %v", err)
	}
	t.Cleanup(func() {
		_ = a.stopViewHub(context.Background())
		_ = a.closeStorage()
	})
	return a, reg
}

func callView(t *testing.T, reg *Registry, req gatewayplugin.ViewCallRequest) (any, error) {
	t.Helper()
	raw, err := json.Marshal(req)
	if err != nil {
		t.Fatalf("marshal req: %v", err)
	}
	h := reg.Handlers()[gatewayplugin.MethodViewsCall]
	return h(context.Background(), raw)
}

func TestViewCallRequiresGatewayMintedHumanActor(t *testing.T) {
	_, reg := newTestViewApp(t)

	cases := []struct {
		name string
		ctx  gatewayplugin.ViewContext
	}{
		{"missing operator", gatewayplugin.ViewContext{Actor: "operator", View: IterationsViewID}},
		{"spoofed agent actor", gatewayplugin.ViewContext{Operator: "owner", Actor: "agent", View: IterationsViewID}},
		{"spoofed plugin actor", gatewayplugin.ViewContext{Operator: "owner", Actor: "plugin", View: IterationsViewID}},
		{"empty actor", gatewayplugin.ViewContext{Operator: "owner", Actor: "", View: IterationsViewID}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := callView(t, reg, gatewayplugin.ViewCallRequest{
				Instance: "inst-1",
				View:     IterationsViewID,
				Method:   "ui.iterations.list",
				Params:   json.RawMessage(`{"actor":"operator","operator":"owner"}`),
				Context:  tc.ctx,
			})
			var rpcErr *gatewayplugin.RPCError
			if !errors.As(err, &rpcErr) || rpcErr.Code != gatewayplugin.ErrCodePermissionDenied {
				t.Fatalf("expected ErrCodePermissionDenied, got %v", err)
			}
		})
	}
}

func TestViewListAndDetailHeaderEndpoints(t *testing.T) {
	a, reg := newTestViewApp(t)
	ctx := context.Background()
	st, err := a.Store()
	if err != nil {
		t.Fatalf("Store: %v", err)
	}

	humanCtx := gatewayplugin.ViewContext{
		Operator: "owner",
		Actor:    "operator",
		PluginID: "iteration",
		View:     IterationsViewID,
	}

	// Empty list
	res, err := callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-1",
		View:     IterationsViewID,
		Method:   "ui.iterations.list",
		Context:  humanCtx,
	})
	if err != nil {
		t.Fatalf("ui.iterations.list(empty): %v", err)
	}
	m := res.(map[string]any)
	rawBytes, _ := json.Marshal(m["iterations"])
	if string(rawBytes) != "[]" {
		t.Fatalf("expected empty iterations array, got %s", string(rawBytes))
	}

	// Seed one iteration + tasks + usage
	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID:             "iter-alpha",
		Title:          "Alpha Release",
		Direction:      "Build D1a UI shell",
		Status:         domain.IterationRunning,
		MaxConcurrency: 2,
	}, "ev-1", "human:owner"); err != nil {
		t.Fatalf("CreateIteration: %v", err)
	}
	if _, _, err := st.CreateTask(ctx, domain.Task{
		IterationID: "iter-alpha",
		ID:          "T1",
		Title:       "Working",
		Source:      domain.SourceManual,
		Status:      domain.TaskRunning,
	}, "ev-2", "human:owner"); err != nil {
		t.Fatalf("CreateTask T1: %v", err)
	}
	if _, _, err := st.CreateTask(ctx, domain.Task{
		IterationID: "iter-alpha",
		ID:          "T2",
		Title:       "Needs human",
		Source:      domain.SourceManual,
		Status:      domain.TaskPendingAccept,
	}, "ev-3", "human:owner"); err != nil {
		t.Fatalf("CreateTask T2: %v", err)
	}
	putAcceptance(t, st, "iter-alpha", "T2", store.AcceptanceStatusPendingHuman)
	if _, err := st.RecordUsage(ctx, domain.UsageRecord{
		IterationID:    "iter-alpha",
		Scope:          domain.UsageScopeWorker,
		DayKey:         st.TodayDayKey(),
		TotalTokens:    3200,
		IdempotencyKey: "u-1",
	}); err != nil {
		t.Fatalf("RecordUsage: %v", err)
	}

	res, err = callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-1",
		View:     IterationsViewID,
		Method:   "ui.iterations.list",
		Context:  humanCtx,
	})
	if err != nil {
		t.Fatalf("ui.iterations.list: %v", err)
	}
	var listOut struct {
		Iterations []struct {
			ID                string `json:"id"`
			Title             string `json:"title"`
			ActiveCount       int    `json:"activeCount"`
			WaitingHumanCount int    `json:"waitingHumanCount"`
			TodayUsage        struct {
				TotalTokens int64 `json:"totalTokens"`
			} `json:"todayUsage"`
		} `json:"iterations"`
		LatestSeq int64 `json:"latestSeq"`
	}
	b, _ := json.Marshal(res)
	if err := json.Unmarshal(b, &listOut); err != nil {
		t.Fatalf("unmarshal listOut: %v", err)
	}
	if len(listOut.Iterations) != 1 || listOut.Iterations[0].ActiveCount != 1 ||
		listOut.Iterations[0].WaitingHumanCount != 1 || listOut.Iterations[0].TodayUsage.TotalTokens != 3200 {
		t.Fatalf("unexpected listOut: %+v", listOut)
	}

	// Detail header
	hRes, err := callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-1",
		View:     IterationsViewID,
		Method:   "ui.iteration.header",
		Params:   json.RawMessage(`{"iterationId":"iter-alpha"}`),
		Context:  humanCtx,
	})
	if err != nil {
		t.Fatalf("ui.iteration.header: %v", err)
	}
	hb, _ := json.Marshal(hRes)
	var headerOut struct {
		Iteration struct {
			ID    string `json:"id"`
			Title string `json:"title"`
		} `json:"iteration"`
	}
	_ = json.Unmarshal(hb, &headerOut)
	if headerOut.Iteration.ID != "iter-alpha" || headerOut.Iteration.Title != "Alpha Release" {
		t.Fatalf("unexpected headerOut: %+v", headerOut)
	}

	// Missing iteration rejected
	_, err = callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-1",
		View:     IterationsViewID,
		Method:   "ui.iteration.header",
		Params:   json.RawMessage(`{"iterationId":"does-not-exist"}`),
		Context:  humanCtx,
	})
	var rpcErr *gatewayplugin.RPCError
	if !errors.As(err, &rpcErr) || rpcErr.Code != gatewayplugin.ErrCodeInvalidParams {
		t.Fatalf("expected ErrCodeInvalidParams for missing iteration, got %v", err)
	}
}

func TestViewHubLivePushAndReconnectCatchUp(t *testing.T) {
	a, reg := newTestViewApp(t)
	ctx := context.Background()
	st, err := a.Store()
	if err != nil {
		t.Fatalf("Store: %v", err)
	}

	hub := a.viewHub()
	hub.debounce = 5 * time.Millisecond
	var (
		mu      sync.Mutex
		emitted []gatewayplugin.UIEmitParams
	)
	hub.setEmitter(func(_ context.Context, params gatewayplugin.UIEmitParams) (gatewayplugin.UIEmitResult, error) {
		mu.Lock()
		emitted = append(emitted, params)
		mu.Unlock()
		return gatewayplugin.UIEmitResult{Delivered: 1}, nil
	})
	hub.attachStore()

	// No open instances -> mutation must NOT emit
	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID:    "iter-quiet",
		Title: "Quiet",
	}, "ev-q1", "human:owner"); err != nil {
		t.Fatalf("CreateIteration quiet: %v", err)
	}
	time.Sleep(30 * time.Millisecond)
	mu.Lock()
	if len(emitted) != 0 {
		mu.Unlock()
		t.Fatalf("expected 0 emits with no open instances, got %d", len(emitted))
	}
	mu.Unlock()

	// Open a view instance via views.open
	openRaw, _ := json.Marshal(gatewayplugin.ViewOpenRequest{
		Instance: "inst-live",
		View:     IterationsViewID,
		Context:  gatewayplugin.ViewContext{Operator: "owner", Actor: "operator", View: IterationsViewID},
	})
	if _, err := reg.Handlers()[gatewayplugin.MethodViewsOpen](ctx, openRaw); err != nil {
		t.Fatalf("views.open: %v", err)
	}

	// Mutate store -> must push state.changed
	if _, err := st.UpdateIterationStatus(ctx, "iter-quiet", 1, domain.IterationRunning, "ev-q2", "human:owner"); err != nil {
		t.Fatalf("UpdateIterationStatus: %v", err)
	}
	deadline := time.Now().Add(500 * time.Millisecond)
	for time.Now().Before(deadline) {
		mu.Lock()
		n := len(emitted)
		mu.Unlock()
		if n > 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	mu.Lock()
	if len(emitted) != 2 || emitted[0].View != IterationsViewID || emitted[1].View != IterationsSideViewID ||
		emitted[0].Event != "state.changed" || emitted[1].Event != "state.changed" {
		mu.Unlock()
		t.Fatalf("expected state.changed to the page and side views, got %+v", emitted)
	}
	mu.Unlock()

	// Reconnect catch-up via ui.sync
	syncRes, err := callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-live",
		View:     IterationsViewID,
		Method:   "ui.sync",
		Params:   json.RawMessage(`{"sinceSeq":1,"sinceRevision":1}`),
		Context:  gatewayplugin.ViewContext{Operator: "owner", Actor: "operator", View: IterationsViewID},
	})
	if err != nil {
		t.Fatalf("ui.sync: %v", err)
	}
	sb, _ := json.Marshal(syncRes)
	var syncOut struct {
		Revision       int64          `json:"revision"`
		LatestSeq      int64          `json:"latestSeq"`
		Events         []domain.Event `json:"events"`
		ResyncRequired bool           `json:"resyncRequired"`
	}
	_ = json.Unmarshal(sb, &syncOut)
	if !syncOut.ResyncRequired || len(syncOut.Events) != 1 || syncOut.Events[0].Kind != "iteration.status_changed" {
		t.Fatalf("unexpected ui.sync output: %+v", syncOut)
	}

	// Close instance -> subsequent mutation does not emit
	closeRaw, _ := json.Marshal(gatewayplugin.ViewCloseRequest{
		Instance: "inst-live",
		View:     IterationsViewID,
		Reason:   "closed",
	})
	_, _ = reg.Handlers()[gatewayplugin.MethodViewsClose](ctx, closeRaw)
	if _, err := st.UpdateIterationStatus(ctx, "iter-quiet", 2, domain.IterationPausedScheduling, "ev-q3", "human:owner"); err != nil {
		t.Fatalf("UpdateIterationStatus 2: %v", err)
	}
	time.Sleep(30 * time.Millisecond)
	mu.Lock()
	if len(emitted) != 2 {
		mu.Unlock()
		t.Fatalf("expected no additional emits after close, got %d", len(emitted))
	}
	mu.Unlock()
}

func TestViewsAssetServesOneBundleForBothViews(t *testing.T) {
	a := New(Options{})
	for _, view := range []string{IterationsViewID, IterationsSideViewID} {
		raw, _ := json.Marshal(gatewayplugin.ViewAssetRequest{View: view, Part: gatewayplugin.ViewPartJS})
		res, err := a.handleViewsAsset(context.Background(), raw)
		if err != nil {
			t.Fatalf("%s js: %v", view, err)
		}
		if _, ok := res.(gatewayplugin.ViewAssetResponse); !ok {
			t.Fatalf("%s js: unexpected %T", view, res)
		}
	}
	raw, _ := json.Marshal(gatewayplugin.ViewAssetRequest{View: "other", Part: gatewayplugin.ViewPartJS})
	if _, err := a.handleViewsAsset(context.Background(), raw); err == nil {
		t.Fatal("expected an unknown view to be refused")
	}
	raw, _ = json.Marshal(gatewayplugin.ViewAssetRequest{View: IterationsViewID, Part: gatewayplugin.ViewPartFile, Name: "../embed.go"})
	if _, err := a.handleViewsAsset(context.Background(), raw); err == nil {
		t.Fatal("expected a path to be refused")
	}
	openRaw, _ := json.Marshal(gatewayplugin.ViewOpenRequest{
		Instance: "side-1",
		View:     IterationsSideViewID,
		Context:  gatewayplugin.ViewContext{Operator: "owner", Actor: "operator", View: IterationsSideViewID},
	})
	if _, err := a.handleViewsOpen(context.Background(), openRaw); err != nil {
		t.Fatalf("side view open: %v", err)
	}
	if !a.viewHub().HasOpenInstances() {
		t.Fatal("the side view instance should get pushes")
	}
}
