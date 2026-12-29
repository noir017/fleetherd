package app

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/noir017/fleetherd/plugins/iteration/internal/acceptance"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/recovery"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// A page that was open before the iteration was terminated has its buttons still.
func TestNothingIsDecidedAboutATerminatedIteration(t *testing.T) {
	a, st := newD2cTestApp(t)
	ctx := context.Background()
	seedD2cIteration(t, st, "iter-over", "Over")
	if _, _, err := st.CreateTask(ctx, domain.Task{
		IterationID: "iter-over", ID: "T1", Title: "one", Source: domain.SourceManual, Status: domain.TaskPendingAccept, CurrentAttempt: 1,
	}, "ev-over-t1", "human:owner"); err != nil {
		t.Fatal(err)
	}
	it, err := st.GetIteration(ctx, "iter-over")
	if err == nil {
		_, err = st.UpdateIterationStatus(ctx, it.ID, it.Version, domain.IterationTerminated, "ev-over", "human:owner")
	}
	if err != nil {
		t.Fatal(err)
	}
	for method := range decidesOnWork {
		req := humanViewReq(method, map[string]any{"iterationId": "iter-over", "taskId": "T1", "reason": "late", "suggestionId": "s", "overrideVerification": true})
		req.Instance = "page"
		raw, _ := json.Marshal(req)
		if _, err := a.handleViewsCall(ctx, raw); err == nil || !strings.Contains(err.Error(), "iteration is terminated") {
			t.Errorf("%s: %v", method, err)
		}
	}
	mgr, err := a.AcceptanceManager()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.HumanAccept(ctx, acceptance.HumanAcceptRequest{IterationID: "iter-over", TaskID: "T1", Actor: "human:owner", Reason: "late", OverrideVerification: true}); err == nil {
		t.Error("accepted")
	}
	if _, err := mgr.HumanReject(ctx, acceptance.HumanRejectRequest{IterationID: "iter-over", TaskID: "T1", Actor: "human:owner", Reason: "late"}); err == nil {
		t.Error("rejected")
	}
	if task, err := st.GetTask(ctx, "iter-over", "T1"); err != nil || task.Status != domain.TaskPendingAccept {
		t.Fatalf("%+v, %v", task, err)
	}
}

type oneBadLanding struct{ failed bool }

func (*oneBadLanding) Name() string { return "one-bad-landing" }
func (l *oneBadLanding) BeforeAccept(context.Context, acceptance.PreAcceptRequest) (acceptance.PreAcceptResult, error) {
	if !l.failed {
		l.failed = true
		return acceptance.PreAcceptResult{Reason: "checkout_busy", Detail: "the branch is locked", Retryable: true}, nil
	}
	return acceptance.PreAcceptResult{Allowed: true}, nil
}

func TestTheReasonToAcceptAnywayOutlivesAFailedLanding(t *testing.T) {
	a, st := newD2cTestApp(t)
	ctx := context.Background()
	seedD2cIteration(t, st, "iter-why", "Why")
	if _, _, err := st.CreateTask(ctx, domain.Task{
		IterationID: "iter-why", ID: "T1", Title: "one", Source: domain.SourceManual, Status: domain.TaskBlocked, CurrentAttempt: 1,
	}, "ev-why-t1", "human:owner"); err != nil {
		t.Fatal(err)
	}
	mgr, err := a.AcceptanceManager()
	if err != nil {
		t.Fatal(err)
	}
	mgr.RegisterPreAcceptHook(&oneBadLanding{})
	req := acceptance.HumanAcceptRequest{IterationID: "iter-why", TaskID: "T1", Actor: "human:owner", Reason: "the reviewer misread it"}
	if _, err := mgr.HumanAccept(ctx, req); err == nil {
		t.Fatal("this test needs the landing to fail")
	}
	if _, err := (&executionDispatcher{app: a}).land(ctx, recovery.DispatchRequest{IterationID: "iter-why", TaskID: "T1"}); err != nil {
		t.Fatal(err)
	}
	if kept, ok, err := st.GetHumanAccept(ctx, "iter-why", "T1"); err != nil || (ok && kept.Reason != req.Reason) {
		t.Fatalf("%+v, %v, %v", kept, ok, err)
	} else if !ok { // landed by now
		if rec, err := st.GetLatestAcceptanceRecord(ctx, "iter-why", "T1"); err != nil || rec.Status != store.AcceptanceStatusAccepted || rec.Reason != req.Reason {
			t.Fatalf("%+v, %v", rec, err)
		}
	}
}
