package app

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"sort"
	"strings"
	"time"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/super-agent/internal/store"
)

const handoverMaxItemsPerSection = 5

type handoverEntry struct {
	Timestamp int64
	Key       string
	ZH        string
	EN        string
}

type handoverReport struct {
	Done     []handoverEntry
	Problems []handoverEntry
	Waiting  []handoverEntry
}

func (r handoverReport) isEmpty() bool {
	return len(r.Done) == 0 && len(r.Problems) == 0 && len(r.Waiting) == 0
}

type handoverTopicIndex struct {
	links  map[string]string
	titles map[string]string
}

func newHandoverTopicIndex(watches []store.WatchRecord, records []store.WorkRecord, sessions []store.WorkSession) *handoverTopicIndex {
	idx := &handoverTopicIndex{
		links:  make(map[string]string),
		titles: make(map[string]string),
	}
	register := func(topicID, convKey, title, link string) {
		keys := handoverTopicKeys(topicID, convKey)
		for _, k := range keys {
			if link != "" && idx.links[k] == "" {
				idx.links[k] = link
			}
			if title != "" && idx.titles[k] == "" {
				idx.titles[k] = title
			}
		}
	}
	for _, w := range watches {
		register(w.TopicID, w.ConversationKey, strings.TrimSpace(w.Title), strings.TrimSpace(w.TopicLink))
	}
	for _, ws := range sessions {
		register(ws.TopicID, "", strings.TrimSpace(ws.Title), "")
	}
	for _, wr := range records {
		register(wr.TopicID, "", strings.TrimSpace(wr.Title), extractMetaLink(wr.Meta))
	}
	return idx
}

func handoverTopicKeys(topicID, convKey string) []string {
	seen := make(map[string]struct{}, 3)
	out := make([]string, 0, 3)
	add := func(s string) {
		s = strings.TrimSpace(s)
		if s == "" {
			return
		}
		if _, ok := seen[s]; !ok {
			seen[s] = struct{}{}
			out = append(out, s)
		}
	}
	add(topicID)
	add(convKey)
	if ck := store.CanonicalConversationKey(topicID); ck != "" {
		add(ck)
	}
	return out
}

func (idx *handoverTopicIndex) linkFor(topicID string) string {
	topicID = strings.TrimSpace(topicID)
	if topicID == "" {
		return ""
	}
	for _, k := range handoverTopicKeys(topicID, "") {
		if link := idx.links[k]; link != "" {
			return link
		}
	}
	return deriveTopicLink(topicID)
}

func (idx *handoverTopicIndex) labelFor(topicID, fallback string) string {
	for _, k := range handoverTopicKeys(topicID, "") {
		if title := idx.titles[k]; title != "" {
			return sanitizeHandoverInline(title, 60)
		}
	}
	if s := sanitizeHandoverInline(fallback, 60); s != "" {
		return s
	}
	return ""
}

func deriveTopicLink(topicID string) string {
	topicID = strings.TrimSpace(topicID)
	if topicID == "" {
		return ""
	}
	if strings.HasPrefix(topicID, "?t=") || strings.HasPrefix(topicID, "http://") || strings.HasPrefix(topicID, "https://") {
		return topicID
	}
	if i := strings.LastIndex(topicID, "/"); i >= 0 && i+1 < len(topicID) {
		return "?t=" + url.QueryEscape(topicID[i+1:])
	}
	if i := strings.LastIndex(topicID, "#"); i >= 0 && i+1 < len(topicID) {
		return "?t=" + url.QueryEscape(topicID[i+1:])
	}
	parts := strings.Split(topicID, ":")
	if len(parts) >= 4 && parts[1] == "t" && parts[len(parts)-1] != "" {
		return "?t=" + url.QueryEscape(parts[len(parts)-1])
	}
	return topicID
}

func extractMetaLink(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var m map[string]any
	if json.Unmarshal(raw, &m) != nil {
		return ""
	}
	for _, k := range []string{"link", "topicLink", "url"} {
		if v, ok := m[k].(string); ok && strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

func sanitizeHandoverInline(s string, maxRunes int) string {
	s = strings.ReplaceAll(s, "\r", " ")
	s = strings.ReplaceAll(s, "\n", " ")
	s = strings.ReplaceAll(s, "\t", " ")
	s = strings.Join(strings.Fields(s), " ")
	if idx := strings.Index(s, " (reason:"); idx > 0 {
		s = strings.TrimSpace(s[:idx])
	}
	if idx := strings.Index(s, " (original topic and agent kept"); idx > 0 {
		s = strings.TrimSpace(s[:idx])
	}
	if maxRunes > 0 {
		s = truncateSummary(s, maxRunes)
	}
	return strings.TrimSpace(s)
}

func formatWithLink(textZH, textEN, link string) (string, string) {
	if link == "" {
		return textZH, textEN
	}
	return fmt.Sprintf("%s（%s）", textZH, link), fmt.Sprintf("%s (%s)", textEN, link)
}

func handoverWorkSessionStatus(ws store.WorkSession) string {
	if ws.Status == "archived" && (ws.Outcome == "completed" || ws.Outcome == "failed") {
		return ws.Outcome
	}
	return ws.Status
}

func handoverOutcomeLabels(status string) (string, string) {
	switch strings.ToLower(strings.TrimSpace(status)) {
	case "completed", "done":
		return "已完成", "completed"
	case "failed", "error":
		return "失败", "failed"
	case "paused":
		return "已暂停", "paused"
	case "taken_over":
		return "已接管", "taken over"
	case "terminated", "stopped":
		return "已终止", "stopped"
	case "archived":
		return "已归档", "archived"
	case "active", "running", "open", "in_progress":
		return "进行中", "in progress"
	default:
		return "已记录", "recorded"
	}
}

func handoverDeliveryOutcomeLabels(status string) (string, string) {
	switch strings.ToLower(strings.TrimSpace(status)) {
	case "started", "queued", "delivered", "posted", "ok", "succeeded", "sent":
		return "已发出", "sent"
	case "failed", "error", "undelivered":
		return "发送失败", "failed"
	default:
		return "已处理", "processed"
	}
}

func addHandoverEntry(dst map[string]handoverEntry, e handoverEntry) {
	if e.Key == "" || (e.ZH == "" && e.EN == "") {
		return
	}
	if prev, exists := dst[e.Key]; exists && prev.Timestamp >= e.Timestamp {
		return
	}
	dst[e.Key] = e
}

func finalizeHandoverEntries(m map[string]handoverEntry) []handoverEntry {
	out := make([]handoverEntry, 0, len(m))
	for _, e := range m {
		out = append(out, e)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Timestamp != out[j].Timestamp {
			return out[i].Timestamp > out[j].Timestamp
		}
		return out[i].Key < out[j].Key
	})
	return out
}

func (a *App) buildHandoverReport(ctx context.Context, st *store.Store, offlineSince, nowMs int64) handoverReport {
	if nowMs <= 0 {
		nowMs = time.Now().UnixMilli()
	}
	receipts, _ := st.ListReceiptsSince(ctx, offlineSince, 500)
	watches, _ := st.ListWatches(ctx, "", 200)
	records, _ := st.ListWorkRecords(ctx, "", 200)
	sessions, _ := st.ListWorkSessions(ctx, "", 200)
	dutyEvents, _ := st.ListDutyEventsSince(ctx, offlineSince, 500)
	interventions, _ := st.ListDutyInterventions(ctx, 200)
	alerts, _ := st.ListAlertStates(ctx, 200)
	pendingNotes, _ := st.ListPendingNotifications(ctx, 200)
	inflightOps, _ := st.ListInflightOps(ctx, "needs_retry", 100)
	audits, _ := st.ListProxyAuditsSince(ctx, offlineSince, 200)

	var pendingPerms []sdk.PendingPermissionView
	if p := a.currentPlugin(); p != nil && p.HasCapability(sdk.CapabilityTopicsManage) {
		if listed, err := p.ListPendingPermissions(ctx, sdk.ListPendingPermissionsParams{}); err == nil {
			for _, perm := range listed.Permissions {
				if perm.ExpiresAt > 0 && nowMs >= perm.ExpiresAt {
					continue
				}
				pendingPerms = append(pendingPerms, perm)
			}
		}
	}

	idx := newHandoverTopicIndex(watches, records, sessions)
	doneMap := make(map[string]handoverEntry)
	probMap := make(map[string]handoverEntry)
	waitMap := make(map[string]handoverEntry)

	// Track completion receipts and watches/sessions by canonical topic for unified task outcomes.
	watchByKey := make(map[string]store.WatchRecord)
	for _, w := range watches {
		for _, k := range handoverTopicKeys(w.TopicID, w.ConversationKey) {
			watchByKey[k] = w
		}
	}
	workRecByID := make(map[string]store.WorkRecord)
	for _, wr := range records {
		workRecByID[wr.ID] = wr
	}
	completedTopics := make(map[string]int64)
	for _, r := range receipts {
		if r.Kind == "completion_report" && r.CreatedAt >= offlineSince {
			for _, k := range handoverTopicKeys(r.Detail, "") {
				if r.CreatedAt > completedTopics[k] {
					completedTopics[k] = r.CreatedAt
				}
			}
		}
	}

	quotaTopics := make(map[string]bool)

	// 1. Receipts created during offline window.
	for _, r := range receipts {
		if r.CreatedAt < offlineSince {
			continue
		}
		switch r.Kind {
		case "duty_nudge", "duty_retry":
			topicID := strings.TrimSpace(r.Target)
			label := idx.labelFor(topicID, "")
			if label == "" {
				label = "任务话题"
			}
			labelEN := idx.labelFor(topicID, "task topic")
			outZH, outEN := handoverDeliveryOutcomeLabels(r.Status)
			actionZH, actionEN := "催办", "Nudged"
			if r.Kind == "duty_retry" {
				actionZH, actionEN = "重试", "Retried"
			}
			zh := fmt.Sprintf("%s「%s」— %s", actionZH, label, outZH)
			en := fmt.Sprintf("%s %q — %s", actionEN, labelEN, outEN)
			zh, en = formatWithLink(zh, en, idx.linkFor(topicID))
			addHandoverEntry(doneMap, handoverEntry{
				Timestamp: r.CreatedAt,
				Key:       "receipt:" + r.ID,
				ZH:        zh,
				EN:        en,
			})

		case "delegate":
			topicID := strings.TrimSpace(r.Target)
			canon := firstNonEmpty(store.CanonicalConversationKey(topicID), topicID)
			status := "active"
			ts := r.CreatedAt
			if w, ok := watchByKey[canon]; ok {
				status = w.Status
				if w.ReportedAt > ts {
					ts = w.ReportedAt
				}
				if w.UpdatedAt > ts {
					ts = w.UpdatedAt
				}
			}
			if wr, ok := workRecByID[strings.TrimSpace(r.Detail)]; ok && wr.Status != "" {
				if wr.Status == "completed" || wr.Status == "failed" {
					status = wr.Status
				}
				if wr.UpdatedAt > ts {
					ts = wr.UpdatedAt
				}
			}
			if cts := completedTopics[canon]; cts > 0 {
				status = "completed"
				if cts > ts {
					ts = cts
				}
			}
			labelZH := idx.labelFor(topicID, "新任务")
			labelEN := idx.labelFor(topicID, "new task")
			outZH, outEN := handoverOutcomeLabels(status)
			zh, en := formatWithLink(
				fmt.Sprintf("派出任务「%s」— %s", labelZH, outZH),
				fmt.Sprintf("Dispatched task %q — %s", labelEN, outEN),
				idx.linkFor(topicID),
			)
			addHandoverEntry(doneMap, handoverEntry{
				Timestamp: ts,
				Key:       "task:" + canon,
				ZH:        zh,
				EN:        en,
			})

		case "quota_exhausted":
			topicID := strings.TrimSpace(r.Target)
			canon := firstNonEmpty(store.CanonicalConversationKey(topicID), topicID)
			quotaTopics[canon] = true
			labelZH := idx.labelFor(topicID, "相关话题")
			labelEN := idx.labelFor(topicID, "affected topic")
			reason := extractQuotaReason(r.Detail)
			zh := fmt.Sprintf("额度耗尽「%s」", labelZH)
			en := fmt.Sprintf("Quota exhausted on %q", labelEN)
			if reason != "" {
				zh += "：" + reason
				en += ": " + reason
			}
			zh, en = formatWithLink(zh, en, idx.linkFor(topicID))
			addHandoverEntry(probMap, handoverEntry{
				Timestamp: r.CreatedAt,
				Key:       "quota:" + canon,
				ZH:        zh,
				EN:        en,
			})
			wZH, wEN := formatWithLink(
				fmt.Sprintf("额度耗尽待处理「%s」", labelZH),
				fmt.Sprintf("Quota exhausted, needs your decision on %q", labelEN),
				idx.linkFor(topicID),
			)
			addHandoverEntry(waitMap, handoverEntry{
				Timestamp: r.CreatedAt,
				Key:       "wait_quota:" + canon,
				ZH:        wZH,
				EN:        wEN,
			})
		}
	}

	// 2. Delegated watches (with WorkID) or watches completed/reported during offline.
	for _, w := range watches {
		isDelegated := strings.TrimSpace(w.WorkID) != ""
		ts := int64(0)
		if isDelegated && w.CreatedAt >= offlineSince {
			ts = w.CreatedAt
		}
		if w.ReportedAt >= offlineSince && w.ReportedAt > ts {
			ts = w.ReportedAt
		}
		if ts == 0 {
			continue
		}
		canon := firstNonEmpty(store.CanonicalConversationKey(w.TopicID), w.TopicID)
		if _, already := doneMap["task:"+canon]; already {
			continue
		}
		labelZH := idx.labelFor(w.TopicID, "跟进任务")
		labelEN := idx.labelFor(w.TopicID, "watched task")
		outZH, outEN := handoverOutcomeLabels(w.Status)
		prefixZH, prefixEN := "跟进任务", "Watched task"
		if isDelegated {
			prefixZH, prefixEN = "派出任务", "Dispatched task"
		}
		zh, en := formatWithLink(
			fmt.Sprintf("%s「%s」— %s", prefixZH, labelZH, outZH),
			fmt.Sprintf("%s %q — %s", prefixEN, labelEN, outEN),
			idx.linkFor(w.TopicID),
		)
		addHandoverEntry(doneMap, handoverEntry{
			Timestamp: ts,
			Key:       "task:" + canon,
			ZH:        zh,
			EN:        en,
		})
	}

	// 3. Background work sessions created/completed/failed during offline.
	for _, ws := range sessions {
		canon := firstNonEmpty(store.CanonicalConversationKey(ws.TopicID), ws.WorkKey)
		effStatus := handoverWorkSessionStatus(ws)
		if ws.CreatedAt >= offlineSince || ws.CompletedAt >= offlineSince {
			ts := ws.UpdatedAt
			if ws.CompletedAt > ts {
				ts = ws.CompletedAt
			}
			labelZH := idx.labelFor(ws.TopicID, firstNonEmpty(ws.Title, "后台任务"))
			labelEN := idx.labelFor(ws.TopicID, firstNonEmpty(ws.Title, "background task"))
			outZH, outEN := handoverOutcomeLabels(effStatus)
			zh, en := formatWithLink(
				fmt.Sprintf("派出任务「%s」— %s", labelZH, outZH),
				fmt.Sprintf("Dispatched task %q — %s", labelEN, outEN),
				idx.linkFor(ws.TopicID),
			)
			addHandoverEntry(doneMap, handoverEntry{
				Timestamp: ts,
				Key:       "task:" + canon,
				ZH:        zh,
				EN:        en,
			})
		}
		failTS := ws.CompletedAt
		if failTS == 0 {
			failTS = ws.UpdatedAt
		}
		if effStatus == "failed" && failTS >= offlineSince {
			labelZH := idx.labelFor(ws.TopicID, firstNonEmpty(ws.Title, "后台任务"))
			labelEN := idx.labelFor(ws.TopicID, firstNonEmpty(ws.Title, "background task"))
			reason := sanitizeHandoverInline(ws.ResultSummary, 90)
			zh := fmt.Sprintf("执行失败「%s」", labelZH)
			en := fmt.Sprintf("Failed on %q", labelEN)
			if reason != "" {
				zh += "：" + reason
				en += ": " + reason
			}
			zh, en = formatWithLink(zh, en, idx.linkFor(ws.TopicID))
			addHandoverEntry(probMap, handoverEntry{
				Timestamp: failTS,
				Key:       "fail:" + canon,
				ZH:        zh,
				EN:        en,
			})
		}
	}

	// 4. Proxy decisions made during offline (never leak internal codes or request IDs).
	for _, rec := range audits {
		if rec.At < offlineSince || rec.Mode != string(sdk.PermissionDecisionModeDutyProxy) {
			continue
		}
		labelZH := idx.labelFor(rec.TopicID, firstNonEmpty(rec.AgentID, "权限请求"))
		labelEN := idx.labelFor(rec.TopicID, firstNonEmpty(rec.AgentID, "permission request"))
		var actZH, actEN string
		switch rec.Outcome {
		case "settled":
			if rec.Allows != nil && *rec.Allows {
				actZH, actEN = "代审已批准", "Proxy approved"
			} else {
				actZH, actEN = "代审已拒绝", "Proxy denied"
			}
		case "escalated":
			actZH, actEN = "代审转人工确认", "Escalated for your decision"
		default:
			actZH, actEN = "代审未生效", "Proxy decision did not apply"
		}
		reason := sanitizeHandoverInline(rec.Reason, 90)
		zh := fmt.Sprintf("%s「%s」", actZH, labelZH)
		en := fmt.Sprintf("%s on %q", actEN, labelEN)
		if reason != "" {
			zh += "：" + reason
			en += ": " + reason
		}
		zh, en = formatWithLink(zh, en, idx.linkFor(rec.TopicID))
		addHandoverEntry(doneMap, handoverEntry{
			Timestamp: rec.At,
			Key:       "proxy:" + firstNonEmpty(rec.AuditID, fmt.Sprintf("%s:%d", rec.TopicID, rec.At)),
			ZH:        zh,
			EN:        en,
		})
	}

	// 5. Quota exhaustion from duty_interventions (in case receipt wasn't written).
	for _, iv := range interventions {
		if !iv.QuotaExhausted || iv.QuotaAt < offlineSince {
			continue
		}
		canon := firstNonEmpty(store.CanonicalConversationKey(iv.TargetKey), iv.TargetKey)
		quotaTopics[canon] = true
		labelZH := idx.labelFor(iv.TargetKey, "相关话题")
		labelEN := idx.labelFor(iv.TargetKey, "affected topic")
		reason := sanitizeHandoverInline(iv.QuotaError, 90)
		zh := fmt.Sprintf("额度耗尽「%s」", labelZH)
		en := fmt.Sprintf("Quota exhausted on %q", labelEN)
		if reason != "" {
			zh += "：" + reason
			en += ": " + reason
		}
		zh, en = formatWithLink(zh, en, idx.linkFor(iv.TargetKey))
		addHandoverEntry(probMap, handoverEntry{
			Timestamp: iv.QuotaAt,
			Key:       "quota:" + canon,
			ZH:        zh,
			EN:        en,
		})
		wZH, wEN := formatWithLink(
			fmt.Sprintf("额度耗尽待处理「%s」", labelZH),
			fmt.Sprintf("Quota exhausted, needs your decision on %q", labelEN),
			idx.linkFor(iv.TargetKey),
		)
		addHandoverEntry(waitMap, handoverEntry{
			Timestamp: iv.QuotaAt,
			Key:       "wait_quota:" + canon,
			ZH:        wZH,
			EN:        wEN,
		})
	}

	// 6. Failure events from duty_queue.
	for _, ev := range dutyEvents {
		if ev.CreatedAt < offlineSince {
			continue
		}
		if ev.Kind != "turn_failed" && ev.Kind != "schedule_failed" {
			continue
		}
		canon := firstNonEmpty(store.CanonicalConversationKey(ev.TopicID), ev.TopicID, fmt.Sprintf("ev-%d", ev.ID))
		if quotaTopics[canon] {
			continue
		}
		labelZH := idx.labelFor(ev.TopicID, "相关话题")
		labelEN := idx.labelFor(ev.TopicID, "affected topic")
		reason := sanitizeHandoverInline(ev.Summary, 90)
		prefixZH, prefixEN := "执行失败", "Failed"
		if ev.Kind == "schedule_failed" {
			prefixZH, prefixEN = "定时任务失败", "Scheduled run failed"
		}
		zh := fmt.Sprintf("%s「%s」", prefixZH, labelZH)
		en := fmt.Sprintf("%s on %q", prefixEN, labelEN)
		if reason != "" {
			zh += "：" + reason
			en += ": " + reason
		}
		zh, en = formatWithLink(zh, en, idx.linkFor(ev.TopicID))
		addHandoverEntry(probMap, handoverEntry{
			Timestamp: ev.CreatedAt,
			Key:       "fail:" + canon,
			ZH:        zh,
			EN:        en,
		})
	}

	// 7. Failed or blocked work_records updated during offline.
	for _, wr := range records {
		if wr.UpdatedAt < offlineSince {
			continue
		}
		canon := firstNonEmpty(store.CanonicalConversationKey(wr.TopicID), wr.ID)
		switch strings.ToLower(strings.TrimSpace(wr.Status)) {
		case "failed":
			labelZH := idx.labelFor(wr.TopicID, wr.Title)
			labelEN := idx.labelFor(wr.TopicID, wr.Title)
			reason := sanitizeHandoverInline(wr.Summary, 90)
			zh := fmt.Sprintf("执行失败「%s」", labelZH)
			en := fmt.Sprintf("Failed on %q", labelEN)
			if reason != "" {
				zh += "：" + reason
				en += ": " + reason
			}
			zh, en = formatWithLink(zh, en, idx.linkFor(wr.TopicID))
			addHandoverEntry(probMap, handoverEntry{
				Timestamp: wr.UpdatedAt,
				Key:       "fail:" + canon,
				ZH:        zh,
				EN:        en,
			})
		case "blocked", "needs_decision", "waiting_human":
			labelZH := idx.labelFor(wr.TopicID, wr.Title)
			labelEN := idx.labelFor(wr.TopicID, wr.Title)
			detail := sanitizeHandoverInline(wr.Summary, 90)
			zh := fmt.Sprintf("未解决问题「%s」", labelZH)
			en := fmt.Sprintf("Unresolved issue on %q", labelEN)
			if detail != "" {
				zh += "：" + detail
				en += ": " + detail
			}
			zh, en = formatWithLink(zh, en, idx.linkFor(wr.TopicID))
			addHandoverEntry(waitMap, handoverEntry{
				Timestamp: wr.UpdatedAt,
				Key:       "wait_work:" + canon,
				ZH:        zh,
				EN:        en,
			})
		}
	}

	// 8. Important and urgent alerts (alert_state + pending_notifications).
	seenAlertKeys := make(map[string]bool)
	for _, pn := range pendingNotes {
		ts := pn.UpdatedAt
		if pn.CreatedAt > ts {
			ts = pn.CreatedAt
		}
		if ts < offlineSince {
			continue
		}
		if pn.Tier != "important" && pn.Tier != "urgent" {
			continue
		}
		if strings.HasPrefix(pn.AlertKey, "quota_exhausted:") {
			continue
		}
		seenAlertKeys[pn.AlertKey] = true
		tierZH, tierEN := "重要提醒", "Important alert"
		if pn.Tier == "urgent" {
			tierZH, tierEN = "紧急提醒", "Urgent alert"
		}
		summary := sanitizeHandoverInline(pn.Summary, 100)
		link := idx.linkFor(pn.TopicID)
		zh, en := formatWithLink(
			fmt.Sprintf("%s：%s", tierZH, summary),
			fmt.Sprintf("%s: %s", tierEN, summary),
			link,
		)
		addHandoverEntry(probMap, handoverEntry{
			Timestamp: ts,
			Key:       "alert:" + pn.AlertKey,
			ZH:        zh,
			EN:        en,
		})
		wZH, wEN := formatWithLink(
			fmt.Sprintf("待处理问题：%s", summary),
			fmt.Sprintf("Unresolved alert: %s", summary),
			link,
		)
		addHandoverEntry(waitMap, handoverEntry{
			Timestamp: ts,
			Key:       "wait_alert:" + pn.AlertKey,
			ZH:        wZH,
			EN:        wEN,
		})
	}
	for _, al := range alerts {
		if al.LastNotifiedAt < offlineSince {
			continue
		}
		if al.Tier != "important" && al.Tier != "urgent" {
			continue
		}
		if seenAlertKeys[al.AlertKey] || strings.HasPrefix(al.AlertKey, "quota_exhausted:") {
			continue
		}
		seenAlertKeys[al.AlertKey] = true
		tierZH, tierEN := "重要提醒", "Important alert"
		if al.Tier == "urgent" {
			tierZH, tierEN = "紧急提醒", "Urgent alert"
		}
		summary := sanitizeHandoverInline(al.Summary, 100)
		link := ""
		if tid := extractTopicFromAlertKey(al.AlertKey); tid != "" {
			link = idx.linkFor(tid)
		}
		zh, en := formatWithLink(
			fmt.Sprintf("%s：%s", tierZH, summary),
			fmt.Sprintf("%s: %s", tierEN, summary),
			link,
		)
		addHandoverEntry(probMap, handoverEntry{
			Timestamp: al.LastNotifiedAt,
			Key:       "alert:" + al.AlertKey,
			ZH:        zh,
			EN:        en,
		})
	}

	// 9. Unresolved inflight ops needing retry decision.
	for _, op := range inflightOps {
		if op.UpdatedAt < offlineSince {
			continue
		}
		topicID := strings.TrimSpace(op.TargetTopicID)
		labelZH := idx.labelFor(topicID, firstNonEmpty(op.PayloadSummary, "待重试操作"))
		labelEN := idx.labelFor(topicID, firstNonEmpty(op.PayloadSummary, "operation needing retry"))
		zh, en := formatWithLink(
			fmt.Sprintf("待确认重试「%s」", labelZH),
			fmt.Sprintf("Needs retry decision on %q", labelEN),
			idx.linkFor(topicID),
		)
		addHandoverEntry(waitMap, handoverEntry{
			Timestamp: op.UpdatedAt,
			Key:       "wait_op:" + op.OperationID,
			ZH:        zh,
			EN:        en,
		})
	}

	// 10. Still-pending permission requests (never expose RequestID).
	for i, perm := range pendingPerms {
		labelZH := idx.labelFor(perm.TopicID, firstNonEmpty(perm.AgentID, "权限请求"))
		labelEN := idx.labelFor(perm.TopicID, firstNonEmpty(perm.AgentID, "permission request"))
		summary := sanitizeHandoverInline(perm.Summary, 100)
		zh := fmt.Sprintf("待确认权限「%s」", labelZH)
		en := fmt.Sprintf("Pending permission on %q", labelEN)
		if summary != "" {
			zh += "：" + summary
			en += ": " + summary
		}
		zh, en = formatWithLink(zh, en, idx.linkFor(perm.TopicID))
		ts := perm.AskedAt
		if ts <= 0 {
			ts = nowMs - int64(i)
		}
		addHandoverEntry(waitMap, handoverEntry{
			Timestamp: ts,
			Key:       fmt.Sprintf("perm:%s:%d", firstNonEmpty(perm.RequestID, perm.TopicID), i),
			ZH:        zh,
			EN:        en,
		})
	}

	return handoverReport{
		Done:     finalizeHandoverEntries(doneMap),
		Problems: finalizeHandoverEntries(probMap),
		Waiting:  finalizeHandoverEntries(waitMap),
	}
}

func extractQuotaReason(detail string) string {
	s := strings.TrimSpace(detail)
	if idx := strings.Index(s, "reason="); idx >= 0 {
		s = s[idx+len("reason="):]
	}
	if idx := strings.Index(s, " (kept original"); idx > 0 {
		s = s[:idx]
	}
	return sanitizeHandoverInline(s, 90)
}

func extractTopicFromAlertKey(alertKey string) string {
	for _, prefix := range []string{"topic:", "quota_exhausted:", "watch:", "work:"} {
		if strings.HasPrefix(alertKey, prefix) {
			return strings.TrimPrefix(alertKey, prefix)
		}
	}
	return ""
}

func formatHandoverReport(r handoverReport) sdk.LocalizedText {
	var zh, en strings.Builder
	zh.WriteString("离线期间交接汇报\n\n")
	en.WriteString("Offline Handover Summary\n\n")

	writeSection := func(b *strings.Builder, heading string, items []handoverEntry, isZH bool) {
		b.WriteString("### ")
		b.WriteString(heading)
		b.WriteString("\n")
		if len(items) == 0 {
			if isZH {
				b.WriteString("- 无\n")
			} else {
				b.WriteString("- None\n")
			}
			return
		}
		shown := items
		omitted := 0
		if len(shown) > handoverMaxItemsPerSection {
			omitted = len(shown) - handoverMaxItemsPerSection
			shown = shown[:handoverMaxItemsPerSection]
		}
		for _, item := range shown {
			b.WriteString("- ")
			if isZH {
				b.WriteString(item.ZH)
			} else {
				b.WriteString(item.EN)
			}
			b.WriteString("\n")
		}
		if omitted > 0 {
			if isZH {
				fmt.Fprintf(b, "- ……另有 %d 条未列出\n", omitted)
			} else {
				fmt.Fprintf(b, "- ...and %d more not listed\n", omitted)
			}
		}
	}

	writeSection(&zh, "做了什么", r.Done, true)
	zh.WriteString("\n")
	writeSection(&zh, "出了什么问题", r.Problems, true)
	zh.WriteString("\n")
	writeSection(&zh, "等你决定", r.Waiting, true)

	writeSection(&en, "What was done", r.Done, false)
	en.WriteString("\n")
	writeSection(&en, "Problems", r.Problems, false)
	en.WriteString("\n")
	writeSection(&en, "Waiting for your decision", r.Waiting, false)

	return sdk.Localized(strings.TrimSpace(en.String()), map[string]string{
		"zh-CN": strings.TrimSpace(zh.String()),
	})
}
