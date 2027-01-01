package engine

import (
	"context"
	"fmt"
	"strings"
	"time"
	"unicode"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

const maxStatusTitleRunes = 60

// waitingForPerson are the waits only the person can end; every other one the main agent looks at first.
var waitingForPerson = map[string]bool{"approve": true, WaitNeedsDecision: true, WaitHumanAccept: true}

var stuckWords = map[string][2]string{
	WaitRunFailed:     {"the run did not succeed", "执行没成功"},
	WaitReviewMissing: {"the reviewer gave no verdict", "验收会话没交结论"},
	WaitReworkLimit:   {"rework limit reached", "返工到上限"},
	WaitMergeBlocked:  {"accepted, not landed", "已收下，没能合入"},
	WaitMergeConflict: {"landing hit a conflict", "合入有冲突"},
	WaitCheckFailed:   {"pre-merge check failed", "合入前检查未通过"},
	WaitCheckEnv:      {"pre-merge check environment error", "合入前检查环境异常"},
	WaitCheckDenied:   {"check command not authorized", "检查命令未授权"},
	WaitInputs:        {"inputs unreadable", "前置成果读不到"},
	"grant":           {"not granted", "授权不够"},
	"brief_too_long":  {"brief too long, not sent", "说明太长，没有发出"},
	"landing":         {"accepted, not landed", "已收下，尚未合入"},
}

// topicLine is what an iteration's row in the topic list says, in both languages.
type topicLine struct {
	en, zh string
	tip    [2]string
	warn   bool
}

func iterationStateLabels(it store.Iteration) (en, zh string) {
	switch it.State {
	case store.StateCreating:
		return "Creating", "创建中"
	case store.StateRunning:
		return "Running", "运行中"
	case store.StateDraining:
		return "Finishing", "收尾中"
	case store.StatePaused:
		return "Paused", "已暂停"
	case store.StateCompleted:
		if it.StateReason.Set() && isHardLimitReasonCode(it.StateReason.Code) {
			return "Limit reached", "已到限"
		}
		return "Completed", "已完成"
	case store.StateTerminated:
		return "Ended", "已终止"
	default:
		return it.State, it.State
	}
}

func phaseWords(phase string) (en, zh string) {
	switch phase {
	case store.PhaseReview:
		return "Reviewing", "验收中"
	case store.PhaseAccept:
		return "To accept", "待收下"
	case store.PhaseDeliver:
		return "Landing", "合回中"
	default:
		return "Working", "执行中"
	}
}

// statusTitle makes a task's title fit one line of a status: no control characters, and not past the limit.
func statusTitle(title string) string {
	title = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return ' '
		}
		return r
	}, title)
	rs := []rune(strings.Join(strings.Fields(title), " "))
	if len(rs) > maxStatusTitleRunes {
		return string(rs[:maxStatusTitleRunes-1]) + "…"
	}
	return string(rs)
}

// wakeWords says when a sleeping iteration goes on. The clock is named only in a zone the person chose: the
// plugin's own is the container's, which is not theirs.
func wakeWords(it store.Iteration, now time.Time) (en, zh string) {
	l := it.Config.Limits
	if it.WakeAt <= 0 || l == nil || l.Timezone == "" {
		return "Asleep", "休眠中"
	}
	loc, _ := limitLocation(l)
	at, today := time.UnixMilli(it.WakeAt).In(loc), now.In(loc)
	if at.YearDay() == today.YearDay() && at.Year() == today.Year() {
		return "Asleep until " + at.Format("15:04"), "休眠到 " + at.Format("15:04")
	}
	return "Asleep until " + at.Format("Jan 2 15:04"), "休眠到 " + at.Format("1月2日 15:04")
}

// workingTask is the task a row names: the one whose session started first, else the first past its work.
func (f *facts) workingTask(cur *Current) (store.Task, bool) {
	if cur != nil {
		return f.byID[cur.Task], true
	}
	for _, t := range f.tasks {
		if !store.IsFinishedPhase(t.Phase) && t.Phase != store.PhaseWork && t.WaitReason == "" && t.Approved {
			return t, true
		}
	}
	return store.Task{}, false
}

// standing is the one thing worth saying about an iteration now, the most pressing first.
func (f *facts) standing(c Counts, cur *Current, asks int, stuck []string, now time.Time) (en, zh string) {
	it := f.it
	switch it.State {
	case store.StateCreating, store.StateCompleted, store.StateTerminated:
		return iterationStateLabels(it)
	}
	if asks > 0 {
		return fmt.Sprintf("%d waiting for you", asks), fmt.Sprintf("等你处理 %d 件", asks)
	}
	if it.State == store.StatePaused {
		return iterationStateLabels(it)
	}
	if len(stuck) > 0 {
		en, zh = "Stuck", "卡住"
		if len(stuck) > 1 {
			en, zh = fmt.Sprintf("%d stuck", len(stuck)), fmt.Sprintf("%d 件卡住", len(stuck))
		}
		if w, ok := stuckWords[stuck[0]]; ok {
			en, zh = en+": "+w[0], zh+"："+w[1]
		}
		return en, zh
	}
	if t, ok := f.workingTask(cur); ok && c.Working > 0 {
		en, zh = phaseWords(t.Phase)
		if c.Working > 1 {
			en, zh = fmt.Sprintf("%d in progress", c.Working), fmt.Sprintf("%d 件在做", c.Working)
		}
		title := statusTitle(t.Spec.Title)
		return en + ": " + title, zh + "：" + title
	}
	code := ""
	if it.StateReason.Set() {
		code = it.StateReason.Code
	}
	if isTempLimitReasonCode(code) {
		return wakeWords(it, now)
	}
	for _, t := range f.tasks {
		if store.IsFinishedPhase(t.Phase) || !isAgentWait(t.WaitReason) {
			continue
		}
		code = t.WaitReason
		break
	}
	switch code {
	case WaitQuota, "manager_quota", "manager_quota_reserve":
		return "Waiting for quota", "等额度"
	case WaitAgents, "manager_agents_unavailable":
		return "Waiting for an agent", "等可用的 agent"
	}
	if c.Queued > 0 && it.State == store.StateRunning {
		return fmt.Sprintf("%d queued", c.Queued), fmt.Sprintf("%d 件排队", c.Queued)
	}
	return iterationStateLabels(it)
}

// topicLine puts how far an iteration is and where it stands into one line: done/total first while it goes on,
// the state first once it has ended.
func (f *facts) topicLine(now time.Time) topicLine {
	c, cur := f.progress()
	asks, stuck := 0, []string(nil)
	for _, d := range f.decisions() {
		if waitingForPerson[d.Kind] {
			asks++
		} else {
			stuck = append(stuck, d.Kind)
		}
	}
	en, zh := f.standing(c, cur, asks, stuck, now)
	ended := f.it.State == store.StateCompleted || f.it.State == store.StateTerminated
	if c.Total > 0 {
		count := fmt.Sprintf("%d/%d", c.Done, c.Total)
		if ended {
			en, zh = en+" · "+count, zh+" · "+count
		} else {
			en, zh = count+" · "+en, count+" · "+zh
		}
	}
	stateEN, stateZH := iterationStateLabels(f.it)
	return topicLine{en: en, zh: zh, warn: asks > 0 && !ended, tip: [2]string{
		fmt.Sprintf("State: %s\nDone: %d of %d\nIn progress: %d · Queued: %d · Stuck: %d · Waiting for you: %d",
			stateEN, c.Done, c.Total, c.Working, c.Queued, len(stuck), asks),
		fmt.Sprintf("状态：%s\n已完成：%d / %d\n进行中：%d · 排队：%d · 卡住：%d · 等你处理：%d",
			stateZH, c.Done, c.Total, c.Working, c.Queued, len(stuck), asks),
	}}
}

// topLevelTopicID picks the sidebar group anchor topic for an iteration, matching WebUI's
// display-group anchor order: persistent primary topic -> legacy manager topic -> earliest active
// (non-collapsed) run topic -> earliest run topic.
func topLevelTopicID(it store.Iteration, runs []store.Run) string {
	if it.MainTopicID != "" {
		return it.MainTopicID
	}
	legacyKey := legacyManagerTopicKey(it.ID)
	for _, r := range runs {
		if r.Role == store.RoleManager && r.TopicKey == legacyKey && r.TopicID != "" {
			return r.TopicID
		}
	}
	type topicInfo struct {
		id        string
		active    bool
		createdAt int64
	}
	byID := make(map[string]*topicInfo)
	for _, r := range runs {
		if r.TopicID == "" {
			continue
		}
		info := byID[r.TopicID]
		if info == nil {
			info = &topicInfo{id: r.TopicID, createdAt: r.StartedAt}
			byID[r.TopicID] = info
		}
		if r.EndedAt == 0 {
			info.active = true
		}
		if r.StartedAt > 0 && (info.createdAt == 0 || r.StartedAt < info.createdAt) {
			info.createdAt = r.StartedAt
		}
	}
	var best *topicInfo
	for _, info := range byID {
		if best == nil {
			best = info
			continue
		}
		if info.active != best.active {
			if info.active {
				best = info
			}
			continue
		}
		if info.createdAt != best.createdAt {
			if info.createdAt < best.createdAt {
				best = info
			}
			continue
		}
		if info.id < best.id {
			best = info
		}
	}
	if best != nil {
		return best.id
	}
	return ""
}

// stepTopicStatus keeps what the iteration's top-level row in the topic list says in step with its tasks and state.
func (e *Engine) stepTopicStatus(ctx context.Context, it store.Iteration) error {
	if e.gw == nil {
		return nil
	}
	f, err := e.facts(ctx, it)
	if err != nil {
		return err
	}
	topicID := topLevelTopicID(it, f.runs)
	if topicID == "" {
		return nil
	}
	line := f.topicLine(e.now())
	sig := strings.Join([]string{topicID, line.en, line.zh, line.tip[0], line.tip[1], fmt.Sprint(line.warn)}, "\x00")

	e.mu.Lock()
	synced := e.statusSync[it.ID] == sig
	prevTopicID := e.statusTopic[it.ID]
	e.mu.Unlock()
	if synced {
		return nil
	}

	textLT := sdk.Localized(line.en, map[string]string{"zh-CN": line.zh})
	tipLT := sdk.Localized(line.tip[0], map[string]string{"zh-CN": line.tip[1]})
	params := sdk.SetTopicStatusParams{
		TopicID: topicID,
		Text:    &textLT,
		Tooltip: &tipLT,
	}
	if line.warn {
		params.Tone = sdk.TopicStatusToneWarn
	}
	e.spawn(it.ID, "status:"+it.ID, func(ctx context.Context) error {
		return e.applyTopicStatus(ctx, it.ID, prevTopicID, topicID, sig, params)
	})
	return nil
}

func (e *Engine) applyTopicStatus(ctx context.Context, iid, prevTopicID, topicID, sig string, params sdk.SetTopicStatusParams) error {
	if prevTopicID != "" && prevTopicID != topicID {
		if _, err := e.gw.SetTopicStatus(ctx, sdk.SetTopicStatusParams{TopicID: prevTopicID}); err != nil && !isPermanentStatusRefusal(err) {
			return err
		}
	}
	_, err := e.gw.SetTopicStatus(ctx, params)
	if err == nil {
		e.mu.Lock()
		e.statusSync[iid] = sig
		e.statusTopic[iid] = topicID
		e.mu.Unlock()
		return nil
	}
	if isPermanentStatusRefusal(err) {
		e.logf("iteration %s: set topic status %s: %v", iid, topicID, err)
		e.mu.Lock()
		e.statusSync[iid] = sig
		e.mu.Unlock()
		return nil
	}
	return err
}

func isPermanentStatusRefusal(err error) bool {
	if permanent(err) {
		return true
	}
	switch rpcReason(err) {
	case "not_topic_owner", "not_found", "topic_not_found":
		return true
	default:
		return false
	}
}
