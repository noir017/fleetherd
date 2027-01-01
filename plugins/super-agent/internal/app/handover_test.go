package app

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/super-agent/internal/store"
)

func TestHandoverReportOfflineSummaryWithProxyDisabled(t *testing.T) {
	ctx := context.Background()
	gw := newFakeGateway(t)

	nowMs := int64(1_700_000_000_000)
	lastActMs := nowMs
	gw.presenceFn = func(p sdk.GetHumanPresenceParams) sdk.HumanPresenceSnapshot {
		thresh := p.OfflineThresholdMs
		if thresh <= 0 {
			thresh = 30 * 60_000
		}
		return sdk.HumanPresenceSnapshot{
			Known:          true,
			Offline:        nowMs-lastActMs >= thresh,
			LastActivityAt: lastActMs,
			LastSource:     "webui:pointer",
			LastPlatform:   "web",
			ServerNow:      nowMs,
		}
	}
	gw.pendingPermsFn = func() []sdk.PendingPermissionView {
		return []sdk.PendingPermissionView{
			{
				RequestID: "req-perm-secret-1",
				TopicID:   "web:main/th-perm",
				AgentID:   "worker-a",
				Summary:   "Run database migration script",
				AskedAt:   nowMs - 60_000,
			},
		}
	}

	// Proxy is explicitly disabled.
	a, cleanup := gw.startApp(t.TempDir(), map[string]any{
		"proxy": map[string]any{"enabled": false},
		"runtime": map[string]any{
			"offline_threshold_minutes": 30,
		},
	}, nil)
	defer cleanup()
	<-a.readyCh

	st, err := a.requireStore()
	if err != nil {
		t.Fatalf("requireStore: %v", err)
	}
	st.SetClock(func() int64 { return nowMs })

	// 1. User is active while online -> must arm the offline transition trigger even with proxy disabled.
	actOnline, _ := json.Marshal(sdk.HumanActivityEvent{
		Source:   "webui:pointer",
		Platform: "web",
		ActorID:  "u1",
		At:       nowMs,
	})
	a.onHumanActivity(ctx, sdk.PluginEvent{Source: sdk.EventSourceGatewayTopics, Type: sdk.EventHumanActivity, Data: actOnline})

	armedOfflineTrigger := false
	gw.mu.Lock()
	for _, trg := range gw.triggerUpserts {
		if trg.Key == OfflineProxyTriggerKey {
			armedOfflineTrigger = true
			break
		}
	}
	gw.mu.Unlock()
	if !armedOfflineTrigger {
		t.Fatalf("expected offline trigger %q to be armed even when proxy.enabled=false", OfflineProxyTriggerKey)
	}

	// 2. Advance fake clock past 30m offline threshold and fire the offline trigger.
	nowMs += 31 * 60_000
	a.handleOfflineProxyTriggerFired(ctx, sdk.TriggerFiredEventData{
		Key:     OfflineProxyTriggerKey,
		FiredAt: time.UnixMilli(nowMs).UTC().Format(time.RFC3339),
	})

	// 3. During offline period:
	//    - 1 nudge
	//    - 1 dispatched-then-completed task
	//    - 1 failure
	//    - 1 pending permission (returned by gw.pendingPermsFn)
	nowMs += 60_000
	_, _, _ = st.UpsertWatch(ctx, store.WatchRecord{
		TopicID:   "web:main/th-nudge",
		TopicLink: "?t=th-nudge",
		Title:     "Build pipeline",
		Status:    "active",
	})
	_, _, _ = st.RecordReceipt(ctx, store.Receipt{
		ID:     "intervene:nudge:web:main/th-nudge:1",
		Kind:   "duty_nudge",
		Target: "web:main/th-nudge",
		Status: "started",
		Detail: "Please share build progress",
	})

	nowMs += 60_000
	_, _, _ = st.UpsertWatch(ctx, store.WatchRecord{
		TopicID:   "web:main/th-task",
		WorkID:    "work-42",
		TopicLink: "?t=th-task",
		Title:     "Generate weekly report",
		Status:    "active",
	})
	_, _, _ = st.RecordReceipt(ctx, store.Receipt{
		ID:     "delegate:work-42",
		Kind:   "delegate",
		Target: "web:main/th-task",
		Status: "ok",
		Detail: "work-42",
	})
	nowMs += 60_000
	_, _, _ = st.MarkWatchCompleted(ctx, "web:main/th-task", 10, "report:work-42")
	_, _, _ = st.RecordReceipt(ctx, store.Receipt{
		ID:     "report:work-42",
		Kind:   "completion_report",
		Target: a.primaryTopicID(),
		Status: "ok",
		Detail: "web:main/th-task",
	})

	nowMs += 60_000
	_, _, _ = st.UpsertWatch(ctx, store.WatchRecord{
		TopicID:   "web:main/th-fail",
		TopicLink: "?t=th-fail",
		Title:     "Nightly backup",
		Status:    "active",
	})
	_, _, _ = st.EnqueueDutyEvent(ctx, store.DutyEvent{
		DedupeKey: "turn_failed:web:main/th-fail:turn-9",
		Kind:      "turn_failed",
		TopicID:   "web:main/th-fail",
		Summary:   "Disk full while writing archive",
	})

	// 4. User returns online -> primary topic receives 1 handover report with all three sections and topic links.
	nowMs += 60_000
	lastActMs = nowMs
	actReturn, _ := json.Marshal(sdk.HumanActivityEvent{
		Source:   "im:message",
		Platform: "telegram",
		ActorID:  "u1",
		At:       nowMs,
	})
	a.onHumanActivity(ctx, sdk.PluginEvent{Source: sdk.EventSourceGatewayTopics, Type: sdk.EventHumanActivity, Data: actReturn})

	var handovers []sdk.DeliverTopicMessageParams
	for _, d := range gw.deliveredMessages() {
		if d.Source == "super-agent:handover" {
			handovers = append(handovers, d)
		}
	}
	if len(handovers) != 1 {
		t.Fatalf("expected 1 handover delivery to primary topic, got %d", len(handovers))
	}
	h := handovers[0]
	if h.TopicID != a.primaryTopicID() {
		t.Fatalf("expected handover target %q, got %q", a.primaryTopicID(), h.TopicID)
	}

	// Verify both zh-CN and en (default) renderings contain all three sections, all four items, topic links, and no internal codes.
	zh := h.Text
	en := h.Text
	if h.LocalizedText != nil && !h.LocalizedText.IsEmpty() {
		zh = h.LocalizedText.Resolve("zh-CN")
		en = h.LocalizedText.Resolve("en")
	}
	for _, want := range []string{"做了什么", "出了什么问题", "等你决定", "?t=th-nudge", "?t=th-task", "?t=th-fail", "?t=th-perm", "Build pipeline", "Generate weekly report", "Nightly backup", "Run database migration script"} {
		if !strings.Contains(zh, want) {
			t.Errorf("zh-CN handover missing %q:\n%s", want, zh)
		}
	}
	for _, want := range []string{"What was done", "Problems", "Waiting for your decision", "?t=th-nudge", "?t=th-task", "?t=th-fail", "?t=th-perm"} {
		if !strings.Contains(en, want) {
			t.Errorf("en handover missing %q:\n%s", want, en)
		}
	}
	for _, forbidden := range []string{"req-perm-secret-1", "settled", "escalated"} {
		if strings.Contains(zh, forbidden) || strings.Contains(en, forbidden) {
			t.Errorf("handover leaked internal code %q:\nZH:\n%s\nEN:\n%s", forbidden, zh, en)
		}
	}
}

func TestHandoverExcludesPreOfflineAndCapsPerSection(t *testing.T) {
	ctx := context.Background()
	gw := newFakeGateway(t)

	nowMs := int64(1_700_100_000_000)
	var perms []sdk.PendingPermissionView
	gw.pendingPermsFn = func() []sdk.PendingPermissionView { return perms }

	a, cleanup := gw.startApp(t.TempDir(), map[string]any{
		"proxy": map[string]any{"enabled": false},
	}, nil)
	defer cleanup()
	<-a.readyCh

	st, err := a.requireStore()
	if err != nil {
		t.Fatalf("requireStore: %v", err)
	}
	st.SetClock(func() int64 { return nowMs })

	// 1. Pre-offline records (before entering offline) must NOT appear in the handover report.
	_, _, _ = st.UpsertWatch(ctx, store.WatchRecord{
		TopicID:   "web:main/th-old",
		TopicLink: "?t=th-old",
		Title:     "Pre-offline old task",
		Status:    "active",
	})
	_, _, _ = st.RecordReceipt(ctx, store.Receipt{
		ID:     "intervene:nudge:old",
		Kind:   "duty_nudge",
		Target: "web:main/th-old",
		Status: "started",
		Detail: "old nudge",
	})
	_, _, _ = st.EnqueueDutyEvent(ctx, store.DutyEvent{
		DedupeKey: "turn_failed:old",
		Kind:      "turn_failed",
		TopicID:   "web:main/th-old",
		Summary:   "Pre-offline failure",
	})
	allows := true
	_ = st.RecordProxyAudit(ctx, store.ProxyAuditRecord{
		AuditID:   "aud-old",
		RequestID: "req-old",
		TopicID:   "web:main/th-old",
		AgentID:   "worker-a",
		Mode:      string(sdk.PermissionDecisionModeDutyProxy),
		Decision:  "select",
		Allows:    &allows,
		Reason:    "Pre-offline proxy decision",
		Outcome:   "settled",
		At:        nowMs,
	})

	// 2. Enter offline later.
	nowMs += 60 * 60_000
	offlineAt := nowMs
	_ = st.SavePresenceState(ctx, store.PresenceState{
		Offline:          true,
		OfflineEnteredAt: offlineAt,
		LastActivityAt:   offlineAt - 30*60_000,
	})

	// 3. Create 7 Done items (>5 cap), 6 Problem items (>5 cap), and 6 Waiting items (>5 cap).
	for i := 1; i <= 7; i++ {
		nowMs += 10_000
		tid := "web:main/th-done-" + string(rune('0'+i))
		_, _, _ = st.UpsertWatch(ctx, store.WatchRecord{
			TopicID:   tid,
			TopicLink: "?t=th-done-" + string(rune('0'+i)),
			Title:     "Done Item " + string(rune('0'+i)),
			Status:    "active",
		})
		_, _, _ = st.RecordReceipt(ctx, store.Receipt{
			ID:     "intervene:nudge:" + tid,
			Kind:   "duty_nudge",
			Target: tid,
			Status: "started",
		})
	}
	for i := 1; i <= 6; i++ {
		nowMs += 10_000
		tid := "web:main/th-prob-" + string(rune('0'+i))
		_, _, _ = st.UpsertWatch(ctx, store.WatchRecord{
			TopicID:   tid,
			TopicLink: "?t=th-prob-" + string(rune('0'+i)),
			Title:     "Problem Item " + string(rune('0'+i)),
			Status:    "active",
		})
		_, _, _ = st.EnqueueDutyEvent(ctx, store.DutyEvent{
			DedupeKey: "turn_failed:" + tid,
			Kind:      "turn_failed",
			TopicID:   tid,
			Summary:   "Failure " + string(rune('0'+i)),
		})
	}
	for i := 1; i <= 6; i++ {
		nowMs += 10_000
		perms = append(perms, sdk.PendingPermissionView{
			RequestID: "req-wait-" + string(rune('0'+i)),
			TopicID:   "web:main/th-wait-" + string(rune('0'+i)),
			AgentID:   "worker-a",
			Summary:   "Permission " + string(rune('0'+i)),
			AskedAt:   nowMs,
		})
	}

	// 4. Return online.
	nowMs += 60_000
	actReturn, _ := json.Marshal(sdk.HumanActivityEvent{Source: "webui:keyboard", Platform: "web", ActorID: "u1", At: nowMs})
	a.onHumanActivity(ctx, sdk.PluginEvent{Source: sdk.EventSourceGatewayTopics, Type: sdk.EventHumanActivity, Data: actReturn})

	var handovers []sdk.DeliverTopicMessageParams
	for _, d := range gw.deliveredMessages() {
		if d.Source == "super-agent:handover" {
			handovers = append(handovers, d)
		}
	}
	if len(handovers) != 1 {
		t.Fatalf("expected 1 handover delivery, got %d", len(handovers))
	}
	zh := handovers[0].LocalizedText.Resolve("zh-CN")
	en := handovers[0].LocalizedText.Resolve("en")

	// Pre-offline records must be excluded.
	for _, old := range []string{"Pre-offline old task", "Pre-offline failure", "Pre-offline proxy decision", "?t=th-old"} {
		if strings.Contains(zh, old) || strings.Contains(en, old) {
			t.Errorf("pre-offline item %q leaked into handover:\nZH:\n%s\nEN:\n%s", old, zh, en)
		}
	}

	// Most recent 5 kept per section; omitted counts explicitly stated.
	if !strings.Contains(zh, "另有 2 条未列出") || !strings.Contains(en, "and 2 more not listed") {
		t.Errorf("expected Done section to state 2 omitted items:\nZH:\n%s\nEN:\n%s", zh, en)
	}
	if !strings.Contains(zh, "另有 1 条未列出") || !strings.Contains(en, "and 1 more not listed") {
		t.Errorf("expected Problems/Waiting sections to state 1 omitted item:\nZH:\n%s\nEN:\n%s", zh, en)
	}
	if !strings.Contains(zh, "Done Item 7") || strings.Contains(zh, "Done Item 1") {
		t.Errorf("expected Done section to keep newest items (7..3) and drop oldest (1..2):\n%s", zh)
	}
}

func TestHandoverEmptyOfflineDedupMultiDeviceAndRestart(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()

	// Part A: Empty offline period -> NO report sent.
	gw1 := newFakeGateway(t)
	nowMs := int64(1_700_200_000_000)
	a1, cleanup1 := gw1.startApp(dataDir, map[string]any{"proxy": map[string]any{"enabled": false}}, nil)
	<-a1.readyCh
	st1, err := a1.requireStore()
	if err != nil {
		t.Fatalf("requireStore: %v", err)
	}
	st1.SetClock(func() int64 { return nowMs })

	_ = st1.SavePresenceState(ctx, store.PresenceState{
		Offline:          true,
		OfflineEnteredAt: nowMs,
		LastActivityAt:   nowMs - 30*60_000,
	})
	nowMs += 60_000
	actEmpty, _ := json.Marshal(sdk.HumanActivityEvent{Source: "im:message", Platform: "telegram", ActorID: "u1", At: nowMs})
	a1.onHumanActivity(ctx, sdk.PluginEvent{Source: sdk.EventSourceGatewayTopics, Type: sdk.EventHumanActivity, Data: actEmpty})

	for _, d := range gw1.deliveredMessages() {
		if d.Source == "super-agent:handover" {
			t.Fatalf("expected NO handover report when nothing happened offline, got: %s", d.Text)
		}
	}
	if rcpts, _ := st1.ListReceipts(ctx, "handover_report", 10); len(rcpts) != 0 {
		t.Fatalf("expected 0 handover_report receipts for empty offline period, got %d", len(rcpts))
	}

	// Part B: Non-empty offline period -> 2 devices return -> only 1 report.
	nowMs += 60 * 60_000
	offline2 := nowMs
	_ = st1.SavePresenceState(ctx, store.PresenceState{
		Offline:          true,
		OfflineEnteredAt: offline2,
		LastActivityAt:   offline2 - 30*60_000,
	})
	nowMs += 60_000
	_, _, _ = st1.RecordReceipt(ctx, store.Receipt{
		ID:     "intervene:retry:web:main/th-r1:1",
		Kind:   "duty_retry",
		Target: "web:main/th-r1",
		Status: "started",
	})

	nowMs += 60_000
	actDev1, _ := json.Marshal(sdk.HumanActivityEvent{Source: "im:message", Platform: "telegram", ActorID: "u1", At: nowMs})
	a1.onHumanActivity(ctx, sdk.PluginEvent{Source: sdk.EventSourceGatewayTopics, Type: sdk.EventHumanActivity, Data: actDev1})

	nowMs += 1_000
	actDev2, _ := json.Marshal(sdk.HumanActivityEvent{Source: "webui:pointer", Platform: "web", ActorID: "u1", At: nowMs})
	a1.onHumanActivity(ctx, sdk.PluginEvent{Source: sdk.EventSourceGatewayTopics, Type: sdk.EventHumanActivity, Data: actDev2})

	countHandovers := func(g *fakeGateway) int {
		n := 0
		for _, d := range g.deliveredMessages() {
			if d.Source == "super-agent:handover" {
				n++
			}
		}
		return n
	}
	if got := countHandovers(gw1); got != 1 {
		t.Fatalf("expected exactly 1 handover across 2 return devices, got %d", got)
	}
	cleanup1()

	// Part C: Restart plugin against same SQLite dataDir -> no duplicate handover.
	gw2 := newFakeGateway(t)
	gw2.presenceFn = func(sdk.GetHumanPresenceParams) sdk.HumanPresenceSnapshot {
		return sdk.HumanPresenceSnapshot{
			Known:          true,
			Offline:        false,
			LastActivityAt: nowMs,
			LastSource:     "webui:pointer",
			LastPlatform:   "web",
			ServerNow:      nowMs + 5_000,
		}
	}
	a2, cleanup2 := gw2.startApp(dataDir, map[string]any{"proxy": map[string]any{"enabled": false}}, nil)
	defer cleanup2()
	<-a2.readyCh
	st2, err := a2.requireStore()
	if err != nil {
		t.Fatalf("requireStore after restart: %v", err)
	}
	if _, err := a2.syncPresenceAndHandover(ctx, nowMs+5_000); err != nil {
		t.Fatalf("syncPresenceAndHandover after restart: %v", err)
	}
	// Even if emitHandoverReport is invoked again for the same offline2 timestamp, receipt idempotency blocks it.
	if sent := a2.emitHandoverReport(ctx, st2, offline2, nowMs+5_000); sent {
		t.Fatal("expected receipt idempotency to prevent duplicate handover after restart")
	}
	if got := countHandovers(gw2); got != 0 {
		t.Fatalf("expected 0 handovers after restart for already-reported offline period, got %d", got)
	}
}

func TestHandoverProxyEnabledIncludesDecisionsAndRevokesImmediately(t *testing.T) {
	ctx := context.Background()
	gw := newFakeGateway(t)

	nowMs := int64(1_700_300_000_000)
	a, cleanup := gw.startApp(t.TempDir(), map[string]any{
		"proxy": map[string]any{"enabled": true, "scope": "work_sessions"},
	}, nil)
	defer cleanup()
	<-a.readyCh

	st, err := a.requireStore()
	if err != nil {
		t.Fatalf("requireStore: %v", err)
	}
	st.SetClock(func() int64 { return nowMs })

	offlineAt := nowMs
	_ = st.SavePresenceState(ctx, store.PresenceState{
		Offline:          true,
		OfflineEnteredAt: offlineAt,
		LastActivityAt:   offlineAt - 30*60_000,
	})
	_, _, _ = st.UpsertWatch(ctx, store.WatchRecord{
		TopicID:   "web:main/th-proxy-work",
		TopicLink: "?t=th-proxy-work",
		Title:     "Run unit test suite",
		Status:    "active",
	})
	// Pending permission_proxy duty event must be immediately revoked on return.
	_, _, _ = st.EnqueueDutyEvent(ctx, store.DutyEvent{
		DedupeKey: "perm_proxy:req-queued-1",
		Kind:      dutyKindPermissionProxy,
		TopicID:   "web:main/th-proxy-work",
		Summary:   "queued proxy event",
	})

	nowMs += 60_000
	allows := true
	_ = st.RecordProxyAudit(ctx, store.ProxyAuditRecord{
		AuditID:   "aud-proxy-1",
		RequestID: "req-proxy-internal-99",
		TopicID:   "web:main/th-proxy-work",
		AgentID:   "worker-a",
		Mode:      string(sdk.PermissionDecisionModeDutyProxy),
		Decision:  "select",
		OptionID:  "allow-once",
		Allows:    &allows,
		Reason:    "Safe read-only test command",
		Outcome:   "settled",
		At:        nowMs,
	})

	nowMs += 60_000
	actReturn, _ := json.Marshal(sdk.HumanActivityEvent{Source: "im:message", Platform: "telegram", ActorID: "u1", At: nowMs})
	a.onHumanActivity(ctx, sdk.PluginEvent{Source: sdk.EventSourceGatewayTopics, Type: sdk.EventHumanActivity, Data: actReturn})

	// 1. Proxy eligibility revoked immediately.
	pending, _, _, _ := st.CountDutyEvents(ctx)
	if pending != 0 {
		t.Fatalf("expected queued permission_proxy events to be immediately revoked on return, got %d", pending)
	}

	// 2. Handover report contains the proxy decision with clean wording and topic link, without internal codes.
	var handovers []sdk.DeliverTopicMessageParams
	for _, d := range gw.deliveredMessages() {
		if d.Source == "super-agent:handover" {
			handovers = append(handovers, d)
		}
	}
	if len(handovers) != 1 {
		t.Fatalf("expected 1 handover delivery, got %d", len(handovers))
	}
	zh := handovers[0].LocalizedText.Resolve("zh-CN")
	en := handovers[0].LocalizedText.Resolve("en")
	for _, want := range []string{"代审已批准", "Run unit test suite", "Safe read-only test command", "?t=th-proxy-work"} {
		if !strings.Contains(zh, want) {
			t.Errorf("zh handover missing %q:\n%s", want, zh)
		}
	}
	for _, want := range []string{"Proxy approved", "Run unit test suite", "Safe read-only test command", "?t=th-proxy-work"} {
		if !strings.Contains(en, want) {
			t.Errorf("en handover missing %q:\n%s", want, en)
		}
	}
	for _, forbidden := range []string{"req-proxy-internal-99", "settled", "escalated", "allow-once"} {
		if strings.Contains(zh, forbidden) || strings.Contains(en, forbidden) {
			t.Errorf("handover leaked internal code %q:\nZH:\n%s\nEN:\n%s", forbidden, zh, en)
		}
	}
}

func TestHandoverPreservesOutcomeAfterDueArchiveAndRestart(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	gw1 := newFakeGateway(t)

	nowMs := int64(1_700_400_000_000)
	a1, cleanup1 := gw1.startApp(dataDir, map[string]any{
		"proxy.enabled":               false,
		"runtime.archive_delay_hours": 24,
	}, nil)
	<-a1.readyCh

	st1, err := a1.requireStore()
	if err != nil {
		cleanup1()
		t.Fatalf("requireStore: %v", err)
	}
	st1.SetClock(func() int64 { return nowMs })

	offlineAt := nowMs
	_ = st1.SavePresenceState(ctx, store.PresenceState{
		Offline:          true,
		OfflineEnteredAt: offlineAt,
		LastActivityAt:   offlineAt - 10*60_000,
	})

	nowMs += 60_000
	wsDone, err := st1.UpsertWorkSession(ctx, store.WorkSession{
		WorkKey:   "wk-due-done",
		TopicID:   "web:main/th-due-done",
		Title:     "Build release bundle",
		AgentID:   "worker-a",
		Status:    "running",
		CreatedAt: nowMs,
	})
	if err != nil {
		cleanup1()
		t.Fatalf("upsert wsDone: %v", err)
	}
	wsFail, err := st1.UpsertWorkSession(ctx, store.WorkSession{
		WorkKey:   "wk-due-fail",
		TopicID:   "web:main/th-due-fail",
		Title:     "Deploy staging",
		AgentID:   "worker-b",
		Status:    "running",
		CreatedAt: nowMs,
	})
	if err != nil {
		cleanup1()
		t.Fatalf("upsert wsFail: %v", err)
	}

	nowMs += 5 * 60_000
	if _, err := a1.finishWorkSession(ctx, wsDone, "completed", "Bundle ready", false, nowMs); err != nil {
		cleanup1()
		t.Fatalf("finish wsDone: %v", err)
	}
	if _, err := a1.finishWorkSession(ctx, wsFail, "failed", "missing staging token", false, nowMs); err != nil {
		cleanup1()
		t.Fatalf("finish wsFail: %v", err)
	}

	// Advance past 24h archive delay and run sweepDueArchives.
	nowMs += 25 * int64(time.Hour/time.Millisecond)
	archivedKeys := a1.sweepDueArchives(ctx, nowMs)
	if len(archivedKeys) != 2 {
		cleanup1()
		t.Fatalf("expected 2 due work sessions archived, got %v", archivedKeys)
	}

	// Check handover report right after due archive.
	rep := a1.buildHandoverReport(ctx, st1, offlineAt, nowMs)
	loc := formatHandoverReport(rep)
	zh := loc.Resolve("zh-CN")
	en := loc.Resolve("en")
	for _, want := range []string{
		"做了什么",
		"派出任务「Build release bundle」— 已完成",
		"派出任务「Deploy staging」— 失败",
		"出了什么问题",
		"执行失败「Deploy staging」：missing staging token",
		"?t=th-due-done",
		"?t=th-due-fail",
	} {
		if !strings.Contains(zh, want) {
			cleanup1()
			t.Fatalf("zh handover after due archive missing %q:\n%s", want, zh)
		}
	}
	if strings.Contains(zh, "已归档") {
		cleanup1()
		t.Fatalf("zh handover after due archive should not lose outcome to 已归档:\n%s", zh)
	}
	for _, want := range []string{
		"What was done",
		`Dispatched task "Build release bundle" — completed`,
		`Dispatched task "Deploy staging" — failed`,
		"Problems",
		`Failed on "Deploy staging": missing staging token`,
	} {
		if !strings.Contains(en, want) {
			cleanup1()
			t.Fatalf("en handover after due archive missing %q:\n%s", want, en)
		}
	}

	// Restart plugin on the same dataDir, then return from offline and verify emitted handover.
	cleanup1()

	gw2 := newFakeGateway(t)
	a2, cleanup2 := gw2.startApp(dataDir, map[string]any{
		"proxy.enabled":               false,
		"runtime.archive_delay_hours": 24,
	}, nil)
	defer cleanup2()
	<-a2.readyCh

	nowMs += 60_000
	actReturn, _ := json.Marshal(sdk.HumanActivityEvent{Source: "web:message", Platform: "web", ActorID: "u1", At: nowMs})
	a2.onHumanActivity(ctx, sdk.PluginEvent{Source: sdk.EventSourceGatewayTopics, Type: sdk.EventHumanActivity, Data: actReturn})

	var handovers []sdk.DeliverTopicMessageParams
	for _, d := range gw2.deliveredMessages() {
		if d.Source == "super-agent:handover" {
			handovers = append(handovers, d)
		}
	}
	if len(handovers) != 1 {
		t.Fatalf("expected 1 handover after restart, got %d", len(handovers))
	}
	zhAfterRestart := handovers[0].LocalizedText.Resolve("zh-CN")
	for _, want := range []string{
		"派出任务「Build release bundle」— 已完成",
		"派出任务「Deploy staging」— 失败",
		"出了什么问题",
		"执行失败「Deploy staging」：missing staging token",
	} {
		if !strings.Contains(zhAfterRestart, want) {
			t.Fatalf("zh handover after restart missing %q:\n%s", want, zhAfterRestart)
		}
	}
	if strings.Contains(zhAfterRestart, "已归档") {
		t.Fatalf("zh handover after restart should not degrade to 已归档:\n%s", zhAfterRestart)
	}
}

func TestHandoverPreservesOutcomeWithZeroArchiveDelayAndReopen(t *testing.T) {
	ctx := context.Background()
	gw := newFakeGateway(t)

	nowMs := int64(1_700_500_000_000)
	a, cleanup := gw.startApp(t.TempDir(), map[string]any{
		"proxy.enabled":               false,
		"runtime.archive_delay_hours": 0,
	}, nil)
	defer cleanup()
	<-a.readyCh

	st, err := a.requireStore()
	if err != nil {
		t.Fatalf("requireStore: %v", err)
	}
	st.SetClock(func() int64 { return nowMs })

	offlineAt := nowMs
	_ = st.SavePresenceState(ctx, store.PresenceState{
		Offline:          true,
		OfflineEnteredAt: offlineAt,
		LastActivityAt:   offlineAt - 10*60_000,
	})

	nowMs += 60_000
	wsDone, _ := st.UpsertWorkSession(ctx, store.WorkSession{
		WorkKey:   "wk-zero-done",
		TopicID:   "web:main/th-zero-done",
		Title:     "Generate changelog",
		AgentID:   "worker-a",
		Status:    "running",
		CreatedAt: nowMs,
	})
	wsFail, _ := st.UpsertWorkSession(ctx, store.WorkSession{
		WorkKey:   "wk-zero-fail",
		TopicID:   "web:main/th-zero-fail",
		Title:     "Publish artifact",
		AgentID:   "worker-b",
		Status:    "running",
		CreatedAt: nowMs,
	})
	// Legacy pre-upgrade archived record without outcome must keep "已归档" (do not guess).
	_, _ = st.UpsertWorkSession(ctx, store.WorkSession{
		WorkKey:     "wk-legacy-archived",
		TopicID:     "web:main/th-legacy-arch",
		Title:       "Legacy task",
		AgentID:     "worker-c",
		Status:      "archived",
		Visibility:  "collapsed",
		CompletedAt: nowMs,
		ArchivedAt:  nowMs,
		CreatedAt:   nowMs,
	})

	nowMs += 5 * 60_000
	resDone, err := a.finishWorkSession(ctx, wsDone, "completed", "Done", false, nowMs)
	if err != nil || resDone["archived"] != true {
		t.Fatalf("expected immediate archive for wsDone, res=%v err=%v", resDone, err)
	}
	resFail, err := a.finishWorkSession(ctx, wsFail, "failed", "registry auth expired", false, nowMs)
	if err != nil || resFail["archived"] != true {
		t.Fatalf("expected immediate archive for wsFail, res=%v err=%v", resFail, err)
	}

	rep := a.buildHandoverReport(ctx, st, offlineAt, nowMs)
	loc := formatHandoverReport(rep)
	zh := loc.Resolve("zh-CN")
	en := loc.Resolve("en")
	for _, want := range []string{
		"派出任务「Generate changelog」— 已完成",
		"派出任务「Publish artifact」— 失败",
		"派出任务「Legacy task」— 已归档",
		"出了什么问题",
		"执行失败「Publish artifact」：registry auth expired",
	} {
		if !strings.Contains(zh, want) {
			t.Fatalf("zh handover with zero archive delay missing %q:\n%s", want, zh)
		}
	}
	for _, want := range []string{
		`Dispatched task "Generate changelog" — completed`,
		`Dispatched task "Publish artifact" — failed`,
		`Dispatched task "Legacy task" — archived`,
		`Failed on "Publish artifact": registry auth expired`,
	} {
		if !strings.Contains(en, want) {
			t.Fatalf("en handover with zero archive delay missing %q:\n%s", want, en)
		}
	}

	// Reopen the failed archived session with a prompt, then complete it -> new outcome wins.
	nowMs += 60_000
	reopenRaw, _ := json.Marshal(map[string]any{"workKey": "wk-zero-fail", "prompt": "retry after token refresh"})
	if _, err := a.actionWorkReopen(ctx, reopenRaw, sdk.SessionActionContext{}); err != nil {
		t.Fatalf("actionWorkReopen: %v", err)
	}
	reloaded, ok, err := st.GetWorkSession(ctx, "wk-zero-fail")
	if err != nil || !ok {
		t.Fatalf("GetWorkSession after reopen: ok=%v err=%v", ok, err)
	}
	nowMs += 60_000
	if _, err := a.finishWorkSession(ctx, reloaded, "completed", "Published successfully", false, nowMs); err != nil {
		t.Fatalf("finishWorkSession after reopen: %v", err)
	}

	rep2 := a.buildHandoverReport(ctx, st, offlineAt, nowMs)
	zh2 := formatHandoverReport(rep2).Resolve("zh-CN")
	if !strings.Contains(zh2, "派出任务「Publish artifact」— 已完成") {
		t.Fatalf("expected reopened-then-completed task to show 已完成:\n%s", zh2)
	}
	if len(rep2.Problems) != 0 || strings.Contains(zh2, "执行失败「Publish artifact」") {
		t.Fatalf("expected reopened-then-completed task not to remain in Problems:\n%s", zh2)
	}
}
