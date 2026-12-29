package app

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/limits"
)

func TestR7WorkWindowsDeadlineMaxTasksCreateAndSettings(t *testing.T) {
	ctx := context.Background()
	a, reg := newTestViewApp(t)
	a.setService(d1bScopeGrantOverrideKey, d1bScopeGrantFn(func(_ context.Context, p gatewayplugin.RequestScopeGrantParams) (gatewayplugin.RequestScopeGrantResult, error) {
		return gatewayplugin.RequestScopeGrantResult{
			Grant: gatewayplugin.ScopeGrant{GrantID: "grant-r7-lim-" + p.ScopeID, ScopeID: p.ScopeID},
		}, nil
	}))
	dir := t.TempDir()

	deadline := time.Date(2027, 3, 15, 18, 30, 0, 0, time.UTC).UnixMilli()
	createParams, _ := json.Marshal(map[string]any{
		"template":      "checklist",
		"title":         "R7 Limits Test",
		"host":          "local",
		"directory":     dir,
		"workspaceMode": "isolated",
		"roles": map[string]any{
			"worker":   []map[string]any{{"agentId": "codex"}},
			"reviewer": []map[string]any{{"agentId": "claude"}},
		},
		"checklistText": "- First task",
		"timezone":      "Asia/Shanghai",
		"windows": []map[string]any{
			{"daysOfWeek": []int{1, 2, 3, 4, 5}, "start": "09:00", "end": "12:00"},
			{"daysOfWeek": []int{1, 2, 3, 4, 5}, "start": "14:00", "end": "18:00"},
		},
		"deadlineAt": deadline,
		"maxTasks":   25,
	})
	rawCreate, err := callView(t, reg, gatewayplugin.ViewCallRequest{Instance: "inst-r7-lim", View: IterationsViewID, Method: "ui.create.start", Params: createParams, Context: d1bHumanCtx("tok-lim-start")})
	if err != nil {
		t.Fatalf("create start failed: %v", err)
	}
	createMap := rawCreate.(map[string]any)
	iterID := createMap["iterationId"].(string)

	// Read back via ui.d2a.settings.get
	getParams, _ := json.Marshal(map[string]any{"iterationId": iterID})
	rawGet, err := callView(t, reg, gatewayplugin.ViewCallRequest{Instance: "inst-r7-lim", View: IterationsViewID, Method: "ui.d2a.settings.get", Params: getParams, Context: d1bHumanCtx("tok-lim-get")})
	if err != nil {
		t.Fatalf("settings.get failed: %v", err)
	}
	getBytes, _ := json.Marshal(rawGet)
	var got struct {
		Timezone   string              `json:"timezone"`
		Windows    []limits.TimeWindow `json:"windows"`
		DeadlineAt int64               `json:"deadlineAt"`
		MaxTasks   int                 `json:"maxTasks"`
	}
	if err := json.Unmarshal(getBytes, &got); err != nil {
		t.Fatalf("unmarshal settings.get: %v", err)
	}
	if got.Timezone != "Asia/Shanghai" {
		t.Fatalf("expected timezone Asia/Shanghai, got %q", got.Timezone)
	}
	if len(got.Windows) != 2 || got.Windows[0].Start != "09:00" || got.Windows[1].End != "18:00" {
		t.Fatalf("unexpected windows: %+v", got.Windows)
	}
	if got.DeadlineAt != deadline {
		t.Fatalf("expected deadlineAt %d, got %d", deadline, got.DeadlineAt)
	}
	if got.MaxTasks != 25 {
		t.Fatalf("expected maxTasks 25, got %d", got.MaxTasks)
	}

	// Update via ui.d2a.settings.save and verify no reauth is needed
	newDeadline := time.Date(2027, 4, 1, 20, 0, 0, 0, time.UTC).UnixMilli()
	saveParams, _ := json.Marshal(map[string]any{
		"iterationId":   iterID,
		"template":      "checklist",
		"title":         "R7 Limits Test",
		"host":          "local",
		"directory":     dir,
		"workspaceMode": "isolated",
		"roles": map[string]any{
			"worker":   []map[string]any{{"agentId": "codex"}},
			"reviewer": []map[string]any{{"agentId": "claude"}},
		},
		"timezone": "America/New_York",
		"windows": []map[string]any{
			{"daysOfWeek": []int{0, 6}, "start": "10:00", "end": "16:00"},
		},
		"deadlineAt": newDeadline,
		"maxTasks":   10,
	})
	rawSave, err := callView(t, reg, gatewayplugin.ViewCallRequest{Instance: "inst-r7-lim", View: IterationsViewID, Method: "ui.d2a.settings.save", Params: saveParams, Context: d1bHumanCtx("tok-lim-save")})
	if err != nil {
		t.Fatalf("settings.save failed: %v", err)
	}
	saveMap := rawSave.(map[string]any)
	if reauth, _ := saveMap["reauthorized"].(bool); reauth {
		t.Fatalf("changing timezone/windows/deadline/maxTasks should not require reauthorization")
	}

	st, _ := a.Store()
	cfg, ok, err := st.GetRunLimits(ctx, iterID)
	if err != nil || !ok {
		t.Fatalf("GetRunLimits failed: ok=%v err=%v", ok, err)
	}
	if cfg.Timezone != "America/New_York" || cfg.DeadlineAt != newDeadline || cfg.MaxTasks != 10 {
		t.Fatalf("persisted limits mismatch: %+v", cfg)
	}
	var parsedWins []limits.TimeWindow
	if err := json.Unmarshal([]byte(cfg.WindowsJSON), &parsedWins); err != nil || len(parsedWins) != 1 {
		t.Fatalf("persisted windows mismatch: %q err=%v", cfg.WindowsJSON, err)
	}
}

func TestR7DailyUsageDayKeyMatchesIterationTimezone(t *testing.T) {
	ctx := context.Background()
	a, reg := newTestViewApp(t)
	a.setService(d1bScopeGrantOverrideKey, d1bScopeGrantFn(func(_ context.Context, p gatewayplugin.RequestScopeGrantParams) (gatewayplugin.RequestScopeGrantResult, error) {
		return gatewayplugin.RequestScopeGrantResult{
			Grant: gatewayplugin.ScopeGrant{GrantID: "grant-r7-tz-" + p.ScopeID, ScopeID: p.ScopeID},
		}, nil
	}))
	dir := t.TempDir()

	st, _ := a.Store()
	now := time.UnixMilli(st.NowMs()).UTC()
	utcDay := now.Format("2006-01-02")
	tzName := "Pacific/Kiritimati"
	loc, err := time.LoadLocation(tzName)
	if err != nil {
		t.Fatalf("LoadLocation: %v", err)
	}
	if limits.LocalDayKey(now, loc) == utcDay {
		tzName = "Pacific/Pago_Pago"
		loc, err = time.LoadLocation(tzName)
		if err != nil {
			t.Fatalf("LoadLocation: %v", err)
		}
	}
	expectedDay := limits.LocalDayKey(now, loc)
	if expectedDay == utcDay {
		t.Fatalf("expected chosen timezone %s dayKey to differ from UTC %s", tzName, utcDay)
	}

	createParams, _ := json.Marshal(map[string]any{
		"template":      "checklist",
		"title":         "R7 TZ Rollover",
		"host":          "local",
		"directory":     dir,
		"workspaceMode": "isolated",
		"roles": map[string]any{
			"worker":   []map[string]any{{"agentId": "codex"}},
			"reviewer": []map[string]any{{"agentId": "claude"}},
		},
		"checklistText": "- Task 1",
		"timezone":      tzName,
	})
	rawCreate, err := callView(t, reg, gatewayplugin.ViewCallRequest{Instance: "inst-r7-tz", View: IterationsViewID, Method: "ui.create.start", Params: createParams, Context: d1bHumanCtx("tok-tz-start")})
	if err != nil {
		t.Fatalf("create start failed: %v", err)
	}
	iterID := rawCreate.(map[string]any)["iterationId"].(string)

	if _, err := st.RecordUsage(ctx, domain.UsageRecord{
		IdempotencyKey: "u-shanghai",
		IterationID:    iterID,
		Scope:          domain.UsageScopeWorker,
		DayKey:         expectedDay,
		InputTokens:    1000,
		OutputTokens:   500,
		TotalTokens:    1500,
	}); err != nil {
		t.Fatalf("RecordUsage shanghai: %v", err)
	}
	if _, err := st.RecordUsage(ctx, domain.UsageRecord{
		IdempotencyKey: "u-utc-yesterday",
		IterationID:    iterID,
		Scope:          domain.UsageScopeWorker,
		DayKey:         utcDay,
		InputTokens:    9000,
		OutputTokens:   9000,
		TotalTokens:    18000,
	}); err != nil {
		t.Fatalf("RecordUsage utc: %v", err)
	}

	reqParams, _ := json.Marshal(map[string]any{"iterationId": iterID})
	rawHeader, err := callView(t, reg, gatewayplugin.ViewCallRequest{Instance: "inst-r7-tz", View: IterationsViewID, Method: "ui.iteration.header", Params: reqParams, Context: d1bHumanCtx("tok-tz-hdr")})
	if err != nil {
		t.Fatalf("header failed: %v", err)
	}
	hdrBytes, _ := json.Marshal(rawHeader)
	var hdr struct {
		Timezone  string `json:"timezone"`
		Iteration struct {
			TodayUsage struct {
				DayKey       string `json:"dayKey"`
				WorkerTokens int64  `json:"workerTokens"`
			} `json:"todayUsage"`
		} `json:"iteration"`
	}
	_ = json.Unmarshal(hdrBytes, &hdr)
	if hdr.Timezone != tzName {
		t.Fatalf("expected header timezone %s, got %q", tzName, hdr.Timezone)
	}
	if hdr.Iteration.TodayUsage.DayKey != expectedDay {
		t.Fatalf("expected header dayKey %s, got %q", expectedDay, hdr.Iteration.TodayUsage.DayKey)
	}
	if hdr.Iteration.TodayUsage.WorkerTokens != 1500 {
		t.Fatalf("expected header workerTokens 1500, got %d", hdr.Iteration.TodayUsage.WorkerTokens)
	}

	rawUsage, err := callView(t, reg, gatewayplugin.ViewCallRequest{Instance: "inst-r7-tz", View: IterationsViewID, Method: "ui.d2a.usage.get", Params: reqParams, Context: d1bHumanCtx("tok-tz-usage")})
	if err != nil {
		t.Fatalf("usage.get failed: %v", err)
	}
	usageMap := rawUsage.(map[string]any)
	if usageMap["dayKey"] != expectedDay || usageMap["timezone"] != tzName {
		t.Fatalf("usage.get mismatch: dayKey=%v timezone=%v", usageMap["dayKey"], usageMap["timezone"])
	}
}
