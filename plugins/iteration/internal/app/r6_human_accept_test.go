package app

import (
	"context"
	"encoding/json"
	"sync"
	"testing"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/acceptance"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

type r6HookFunc func(context.Context, acceptance.PreAcceptRequest) (acceptance.PreAcceptResult, error)

func (f r6HookFunc) Name() string { return "slow-land" }

func (f r6HookFunc) BeforeAccept(ctx context.Context, req acceptance.PreAcceptRequest) (acceptance.PreAcceptResult, error) {
	return f(ctx, req)
}

// E1a #12: Closing the page right after clicking Accept (cancelling the caller ctx) must never abort
// landing, and every entry point (including batch and RPC) records every human accept upfront before landing.
func TestR6HumanAcceptRecordsUpfrontAndSurvivesCallerCancel(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	a := New(Options{DataDirOverride: dataDir})
	if err := a.initStorage(ctx, dataDir); err != nil {
		t.Fatalf("initStorage: %v", err)
	}
	// Enable real background goroutines (not inline test mode) so detached() runs on background ctx.
	bg := newLiveBackground(t)
	bg.start(ctx)
	a.setService(backgroundKey, bg)

	st, err := a.Store()
	if err != nil {
		t.Fatalf("Store: %v", err)
	}
	iterID := "iter-r6-accept"
	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID:               iterID,
		Title:            "Accept Cancel Test",
		Status:           domain.IterationRunning,
		MaxConcurrency:   2,
		VerificationMode: domain.VerifyNone,
	}, "evt-iter", "human:owner"); err != nil {
		t.Fatalf("CreateIteration: %v", err)
	}
	if _, err := st.UpsertAcceptancePolicy(ctx, store.AcceptancePolicy{
		IterationID: iterID,
		Mode:        store.AcceptanceAllConfirm,
		UpdatedBy:   "human:owner",
	}, "evt-pol"); err != nil {
		t.Fatalf("SaveAcceptancePolicy: %v", err)
	}
	for _, id := range []string{"A1", "A2", "A3"} {
		if _, _, err := st.CreateTask(ctx, domain.Task{
			IterationID:    iterID,
			ID:             id,
			Title:          "Task " + id,
			Kind:           domain.TaskKindComplete,
			Source:         domain.SourceManual,
			Status:         domain.TaskPendingAccept,
			CurrentAttempt: 1,
		}, "evt-"+id, "human:owner"); err != nil {
			t.Fatalf("CreateTask %s: %v", id, err)
		}
		if _, _, err := st.CreateAcceptanceRecord(ctx, store.AcceptanceRecord{
			IterationID:    iterID,
			TaskID:         id,
			AttemptNo:      1,
			PolicyMode:     store.AcceptanceAllConfirm,
			Status:         store.AcceptanceStatusPendingHuman,
			DecisionSource: "policy",
			DecidedBy:      "system:acceptance",
			TriggersJSON:   "[]",
		}, store.TaskAcceptanceUpdate{}, "acceptance.pending_human", "evt-acc-"+id, "system:acceptance"); err != nil {
			t.Fatalf("CreateAcceptanceRecord %s: %v", id, err)
		}
	}

	mgr, err := a.AcceptanceManager()
	if err != nil {
		t.Fatalf("AcceptanceManager: %v", err)
	}

	hookStarted := make(chan string, 8)
	release := make(chan struct{})
	release3 := make(chan struct{})
	var mu sync.Mutex
	hookCalls := map[string]int{}
	mgr.RegisterPreAcceptHook(r6HookFunc(func(hctx context.Context, req acceptance.PreAcceptRequest) (acceptance.PreAcceptResult, error) {
		mu.Lock()
		hookCalls[req.Task.ID]++
		mu.Unlock()
		hookStarted <- req.Task.ID
		waitCh := release
		if req.Task.ID == "A3" {
			waitCh = release3
		}
		select {
		case <-waitCh:
			return acceptance.PreAcceptResult{Allowed: true}, nil
		case <-hctx.Done():
			return acceptance.PreAcceptResult{Allowed: false, Detail: hctx.Err().Error()}, hctx.Err()
		}
	}))

	// 1. Batch accept A1 & A2, cancel caller ctx as soon as A1's landing starts.
	reqCtx, cancelReq := context.WithCancel(ctx)
	doneCh := make(chan []humanAcceptDone, 1)
	go func() {
		res, _ := a.acceptByHuman(reqCtx, []acceptance.HumanAcceptRequest{
			{IterationID: iterID, TaskID: "A1", Actor: "human:owner"},
			{IterationID: iterID, TaskID: "A2", Actor: "human:owner"},
		})
		doneCh <- res
	}()

	select {
	case first := <-hookStarted:
		if first != "A1" {
			t.Fatalf("expected A1 hook first, got %s", first)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for A1 landing hook")
	}

	// Both A1 AND A2 must be recorded in human_accepts BEFORE A1 finishes landing.
	// (A1's landing is still blocked on <-release while A2 finishes RecordHumanAccept.)
	recDeadline := time.Now().Add(2 * time.Second)
	for _, id := range []string{"A1", "A2"} {
		for {
			if _, ok, gErr := st.GetHumanAccept(ctx, iterID, id); gErr == nil && ok {
				break
			}
			if time.Now().After(recDeadline) {
				t.Fatalf("expected %s recorded in human_accepts upfront before A1 finishes landing", id)
			}
			time.Sleep(5 * time.Millisecond)
		}
	}

	// Simulate user closing the page immediately.
	cancelReq()
	select {
	case res := <-doneCh:
		if len(res) != 2 || res[0].res == nil || !res[0].res.Landing || res[1].res == nil || !res[1].res.Landing {
			t.Fatalf("expected Landing=true on caller cancel, got %+v", res)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("acceptByHuman did not return after caller ctx cancel")
	}

	// Release landing: both A1 and A2 must finish accepting in the background!
	close(release)
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		t1, _ := st.GetTask(ctx, iterID, "A1")
		t2, _ := st.GetTask(ctx, iterID, "A2")
		if t1.Status == domain.TaskAccepted && t2.Status == domain.TaskAccepted {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	for _, id := range []string{"A1", "A2"} {
		tk, gErr := st.GetTask(ctx, iterID, id)
		if gErr != nil || tk.Status != domain.TaskAccepted {
			t.Fatalf("expected %s accepted after background landing, status=%v err=%v", id, tk.Status, gErr)
		}
		if _, stillOpen, _ := st.GetHumanAccept(ctx, iterID, id); stillOpen {
			t.Fatalf("expected %s human_accepts cleared after accept", id)
		}
	}

	// 2. RPC entry point handleAcceptanceHumanAccept also survives caller cancel.
	// Drain A2 notification from hookStarted first.
	select {
	case <-hookStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("missing A2 hookStarted")
	}
	raw3, _ := json.Marshal(acceptance.HumanAcceptRequest{IterationID: iterID, TaskID: "A3", Actor: "human:owner"})
	reqCtx3, cancelReq3 := context.WithCancel(ctx)
	rpcDone := make(chan struct{})
	go func() {
		_, _ = a.handleAcceptanceHumanAccept(reqCtx3, raw3)
		close(rpcDone)
	}()
	select {
	case id := <-hookStarted:
		if id != "A3" {
			t.Fatalf("expected A3 hook, got %s", id)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for A3 landing hook")
	}
	cancelReq3()
	<-rpcDone
	close(release3)
	deadline = time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		t3, _ := st.GetTask(ctx, iterID, "A3")
		if t3.Status == domain.TaskAccepted {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if t3, _ := st.GetTask(ctx, iterID, "A3"); t3.Status != domain.TaskAccepted {
		t.Fatalf("expected A3 accepted via RPC after caller cancel, got %s", t3.Status)
	}

	mu.Lock()
	defer mu.Unlock()
	for _, id := range []string{"A1", "A2", "A3"} {
		if hookCalls[id] != 1 {
			t.Fatalf("expected hook called once for %s, got %d", id, hookCalls[id])
		}
	}
}
