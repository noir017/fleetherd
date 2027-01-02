package engine

import (
	"context"
	"strings"
	"testing"
	"time"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func waitNotifyCount(t *testing.T, r *rig, want int, timeout time.Duration) []sdk.NotifyParams {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		calls := r.gw.notifiedCalls()
		if len(calls) >= want {
			return calls
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %d completion notifications; got %d", want, len(r.gw.notifiedCalls()))
	return nil
}

func TestCompletionNotifyNoManagerRestartAndReopen(t *testing.T) {
	r := newRig(t)
	it := r.begin(func(cfg *store.Config) {
		cfg.Title = "Auth Refactor"
	}, TaskInput{Title: "task one"})
	r.waitState(it.ID, store.StateCompleted, 10*time.Second)

	calls := waitNotifyCount(t, r, 1, 5*time.Second)
	first := calls[0]
	if first.Title.Resolve("en") != "Iteration completed: Auth Refactor" {
		t.Fatalf("unexpected en title: %q", first.Title.Resolve("en"))
	}
	if first.Title.Resolve("zh-CN") != "迭代已完成：Auth Refactor" {
		t.Fatalf("unexpected zh-CN title: %q", first.Title.Resolve("zh-CN"))
	}
	if first.Body == nil || !strings.Contains(first.Body.Resolve("en"), "1/1") {
		t.Fatalf("unexpected body: %+v", first.Body)
	}
	if first.Topic != "" {
		t.Fatalf("expected empty topic without manager, got %q", first.Topic)
	}
	if first.Tag != "iteration:"+it.ID {
		t.Fatalf("expected iteration tag, got %q", first.Tag)
	}
	if first.OpenView == nil || first.OpenView.View != "iterations" || first.OpenView.Params["iteration"] != it.ID {
		t.Fatalf("unexpected openView: %+v", first.OpenView)
	}

	// Restarting the engine must not resend the already-sent notification.
	r.stop()
	r.start()
	r.eng.Wake(it.ID)
	time.Sleep(120 * time.Millisecond)
	if got := len(r.gw.notifiedCalls()); got != 1 {
		t.Fatalf("expected no duplicate notification after restart, got %d", got)
	}

	// Reopening by adding a task and completing again must send a second notification with a new ID.
	if _, err := r.eng.AddTasks(context.Background(), Actor{Kind: ActorHuman, ID: "owner"}, AddInput{
		Iteration: it.ID,
		Tasks:     []TaskInput{{Title: "task two"}},
	}); err != nil {
		t.Fatalf("AddTasks: %v", err)
	}
	r.waitState(it.ID, store.StateCompleted, 10*time.Second)

	calls = waitNotifyCount(t, r, 2, 5*time.Second)
	second := calls[1]
	if second.ID == first.ID || second.OperationID == first.OperationID {
		t.Fatalf("expected distinct ID/OperationID for second completion round: first=%+v second=%+v", first, second)
	}
	if second.Body == nil || !strings.Contains(second.Body.Resolve("en"), "2/2") {
		t.Fatalf("unexpected second body: %+v", second.Body)
	}
}

func TestCompletionNotifyWithManagerSetsMainTopicForDedupe(t *testing.T) {
	r := newRig(t)
	it := r.begin(func(cfg *store.Config) {
		cfg.Title = "Managed Release"
		cfg.Manager = &store.Manager{Candidate: store.Candidate{Agent: "claude"}}
	}, TaskInput{Title: "ship it"})
	done := r.waitState(it.ID, store.StateCompleted, 15*time.Second)
	if done.MainTopicID == "" {
		t.Fatal("expected manager iteration to have MainTopicID")
	}

	calls := waitNotifyCount(t, r, 1, 5*time.Second)
	got := calls[0]
	if got.Topic != done.MainTopicID {
		t.Fatalf("expected Topic=%q for main-chat dedupe, got %q", done.MainTopicID, got.Topic)
	}
	if got.Tag != "" {
		t.Fatalf("expected empty Tag when Topic is set so WebUI tags by main topic, got %q", got.Tag)
	}
	time.Sleep(120 * time.Millisecond)
	if n := len(r.gw.notifiedCalls()); n != 1 {
		t.Fatalf("expected single completion notification for managed iteration, got %d", n)
	}
}

func TestCompletionNotifyHardLimitMaxTasks(t *testing.T) {
	r := newRig(t)
	it := r.begin(func(cfg *store.Config) {
		cfg.Title = "Limited Batch"
		cfg.Limits = &store.Limits{MaxTasks: 1}
	}, TaskInput{Title: "first"}, TaskInput{Title: "second"})
	r.waitState(it.ID, store.StateCompleted, 10*time.Second)

	calls := waitNotifyCount(t, r, 1, 5*time.Second)
	got := calls[0]
	if got.Title.Resolve("en") != "Iteration ended: Limited Batch" {
		t.Fatalf("unexpected hard-limit en title: %q", got.Title.Resolve("en"))
	}
	if got.Body == nil || !strings.Contains(got.Body.Resolve("en"), "task limit") || !strings.Contains(got.Body.Resolve("zh-CN"), "任务上限") {
		t.Fatalf("unexpected hard-limit body: %+v", got.Body)
	}
}

func TestCompletionNotifyCapabilityUnavailableSkipsCleanly(t *testing.T) {
	r := newRig(t)
	r.gw.notifyHook = func(sdk.NotifyParams) error {
		return sdk.NewRPCError(sdk.ErrCodeCapabilityUnavailable, "ui.notifications unavailable", nil)
	}
	it := r.begin(func(cfg *store.Config) {
		cfg.Title = "Old Gateway"
	}, TaskInput{Title: "only task"})
	r.waitState(it.ID, store.StateCompleted, 10*time.Second)

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		acts, err := r.st.ReadyActions(context.Background(), it.ID, actionCompletionNotify)
		if err == nil && len(acts) == 0 {
			return
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatal("expected completion_notify action to finish cleanly on CAPABILITY_UNAVAILABLE")
}
