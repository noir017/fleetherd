package app

import (
	"context"
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/super-agent/internal/config"
	"github.com/noir017/fleetherd/plugins/super-agent/internal/store"
)

func TestRequiredDepthForAction(t *testing.T) {
	cases := []struct {
		action   string
		explicit string
		params   string
		want     string
	}{
		{"manage.view", "", "", store.DepthObserve},
		{"manage.settings", "", `{"iteration":"i1"}`, store.DepthObserve},
		{"manage.settings", "", `{"iteration":"i1","concurrency":2}`, store.DepthManage},
		{"manage.tasks.add", "", "", store.DepthAssist},
		{"manage.task.move", "", "", store.DepthAssist},
		{"manage.task.edit", "", `{"iteration":"i1","task":"t1","priority":10}`, store.DepthAssist},
		{"manage.task.edit", "", `{"iteration":"i1","task":"t1","needs":["t0"]}`, store.DepthManage},
		{"manage.task.edit", "", `{"iteration":"i1","task":"t1","agent":"worker-2"}`, store.DepthManage},
		{"manage.pause", "", "", store.DepthManage},
		{"manage.resume", "", "", store.DepthManage},
		{"manage.retry", "", "", store.DepthAssist},
		{"manage.landing.retry", "", "", store.DepthManage},
		{"manage.task.cancel", "", "", store.DepthManage},
		{"manage.accept", "", "", store.DepthManage},
		{"manage.inspect", "", "", store.DepthManage},
		{"custom.unknown", "", "", store.DepthManage},
		{"custom.read", "observe", "", store.DepthObserve},
	}
	for _, tc := range cases {
		got, err := RequiredDepthForAction(tc.action, tc.explicit, json.RawMessage(tc.params))
		if err != nil {
			t.Fatalf("RequiredDepthForAction(%q): %v", tc.action, err)
		}
		if got != tc.want {
			t.Errorf("RequiredDepthForAction(%q, %q, %s) = %q, want %q", tc.action, tc.explicit, tc.params, got, tc.want)
		}
	}
}

func TestCollabDepthGateAndOfflineSnapshot(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(filepath.Join(t.TempDir(), "sa.db"))
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	defer func() { _ = st.Close() }()

	a := New(nil)
	a.st = st
	a.cfg = config.Defaults()

	// Default depth is assist: view & add allowed, pause denied.
	checkRaw, _ := json.Marshal(map[string]any{"source": "iteration", "targetRef": "i1", "action": "manage.tasks.add"})
	res, err := a.actionCollabCheck(ctx, checkRaw, sdk.SessionActionContext{})
	if err != nil {
		t.Fatalf("check assist add: %v", err)
	}
	if !res.(map[string]any)["allowed"].(bool) {
		t.Fatalf("expected manage.tasks.add allowed under default assist")
	}

	pauseCheckRaw, _ := json.Marshal(map[string]any{"source": "iteration", "targetRef": "i1", "action": "manage.pause"})
	res, _ = a.actionCollabCheck(ctx, pauseCheckRaw, sdk.SessionActionContext{})
	if res.(map[string]any)["allowed"].(bool) {
		t.Fatalf("expected manage.pause denied under default assist")
	}

	// Raise to manage, queue manage.pause, then lower to observe -> queued action invalidated.
	setManage, _ := json.Marshal(map[string]any{"source": "iteration", "targetRef": "i1", "depth": "manage"})
	if _, err := a.actionCollabPolicySet(ctx, setManage, sdk.SessionActionContext{}); err != nil {
		t.Fatalf("set manage: %v", err)
	}
	qRaw, _ := json.Marshal(map[string]any{
		"source": "iteration", "targetRef": "i1", "action": "manage.pause", "dedupeKey": "p1",
	})
	qRes, err := a.actionCollabActionQueue(ctx, qRaw, sdk.SessionActionContext{})
	if err != nil || !qRes.(map[string]any)["queued"].(bool) {
		t.Fatalf("queue pause: res=%+v err=%v", qRes, err)
	}
	actID := qRes.(map[string]any)["action"].(store.CollabAction).ID

	setObserve, _ := json.Marshal(map[string]any{"source": "iteration", "targetRef": "i1", "depth": "observe"})
	dropRes, err := a.actionCollabPolicySet(ctx, setObserve, sdk.SessionActionContext{})
	if err != nil {
		t.Fatalf("set observe: %v", err)
	}
	if dropRes.(map[string]any)["invalidatedCount"].(int) != 1 {
		t.Fatalf("expected 1 invalidated action, got %+v", dropRes)
	}
	takeRaw, _ := json.Marshal(map[string]any{"id": actID})
	takeRes, _ := a.actionCollabActionTake(ctx, takeRaw, sdk.SessionActionContext{})
	if takeRes.(map[string]any)["allowed"].(bool) || takeRes.(map[string]any)["status"].(string) != "invalidated" {
		t.Fatalf("expected take refused with invalidated, got %+v", takeRes)
	}

	// Snapshot + offline reporting preserves timestamp.
	snapRec, _ := json.Marshal(map[string]any{
		"source": "iteration", "targetRef": "i1", "status": "blocked",
		"summary": "task t2 blocked", "capturedAtMs": int64(1_700_000_000_000),
	})
	if _, err := a.actionSourceSnapshotRecord(ctx, snapRec, sdk.SessionActionContext{}); err != nil {
		t.Fatalf("record snapshot: %v", err)
	}
	snapGet, _ := json.Marshal(map[string]any{
		"source": "iteration", "targetRef": "i1", "available": false, "unavailableReason": "plugin_unavailable",
	})
	offRes, err := a.actionSourceSnapshotGet(ctx, snapGet, sdk.SessionActionContext{})
	if err != nil {
		t.Fatalf("get offline snapshot: %v", err)
	}
	msg := offRes.(map[string]any)["message"].(string)
	if !strings.Contains(msg, "2023-11-14T22:13:20Z") || !strings.Contains(msg, "unavailable") {
		t.Fatalf("expected offline message with timestamp, got %q", msg)
	}
}
