package engine

import (
	"context"
	"fmt"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

type topicProgress struct {
	Remaining   int
	Done        int
	InProgress  int
	Stuck       int
	WaitingUser int
}

// computeTopicProgress summarizes task progress for an iteration's top-level sidebar topic row.
// Cancelled and skipped tasks are excluded from both Remaining and Done.
func computeTopicProgress(tasks []store.Task, runs []store.Run) topicProgress {
	runningTask := make(map[string]bool)
	for _, r := range runs {
		if r.EndedAt == 0 && r.Task != "" {
			runningTask[r.Task] = true
		}
	}
	var p topicProgress
	for _, t := range tasks {
		switch t.Phase {
		case store.PhaseDone:
			p.Done++
			continue
		case store.PhaseCancelled, store.PhaseSkipped:
			continue
		}
		p.Remaining++
		switch {
		case t.WaitReason == WaitNeedsDecision || t.WaitReason == WaitHumanAccept || (!t.Approved && t.Phase == store.PhaseWork && t.WaitReason == ""):
			p.WaitingUser++
		case t.WaitReason != "":
			p.Stuck++
		case runningTask[t.ID] || t.Phase != store.PhaseWork:
			p.InProgress++
		}
	}
	return p
}

func iterationStateLabels(state string) (en, zh string) {
	switch state {
	case store.StateCreating:
		return "Creating", "创建中"
	case store.StateRunning:
		return "Running", "运行中"
	case store.StateDraining:
		return "Finishing", "收尾中"
	case store.StatePaused:
		return "Paused", "已暂停"
	case store.StateCompleted:
		return "Completed", "已完成"
	case store.StateTerminated:
		return "Ended", "已终止"
	default:
		return state, state
	}
}

func buildTopicStatusPayload(state string, p topicProgress) (text string, enTip, zhTip string) {
	text = fmt.Sprintf("%d/%d", p.Remaining, p.Done)
	stateEN, stateZH := iterationStateLabels(state)
	enTip = fmt.Sprintf(
		"State: %s\nRemaining: %d · Done: %d\nIn progress: %d · Stuck: %d · Waiting for you: %d",
		stateEN, p.Remaining, p.Done, p.InProgress, p.Stuck, p.WaitingUser,
	)
	zhTip = fmt.Sprintf(
		"状态：%s\n剩余：%d · 已完成：%d\n进行中：%d · 卡住：%d · 等待处理：%d",
		stateZH, p.Remaining, p.Done, p.InProgress, p.Stuck, p.WaitingUser,
	)
	return text, enTip, zhTip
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

// stepTopicStatus keeps the iteration's top-level sidebar topic status ("remaining/done") and
// localized hover tooltip in sync with current task counts and iteration state.
func (e *Engine) stepTopicStatus(ctx context.Context, it store.Iteration) error {
	if e.gw == nil {
		return nil
	}
	runs, err := e.st.IterationRuns(ctx, it.ID)
	if err != nil {
		return err
	}
	topicID := topLevelTopicID(it, runs)
	if topicID == "" {
		return nil
	}
	tasks, err := e.st.Tasks(ctx, it.ID)
	if err != nil {
		return err
	}
	p := computeTopicProgress(tasks, runs)
	textStr, enTip, zhTip := buildTopicStatusPayload(it.State, p)
	sig := topicID + "\x00" + textStr + "\x00" + enTip + "\x00" + zhTip

	e.mu.Lock()
	synced := e.statusSync[it.ID] == sig
	prevTopicID := e.statusTopic[it.ID]
	e.mu.Unlock()
	if synced {
		return nil
	}

	textLT := sdk.PlainText(textStr)
	tipLT := sdk.Localized(enTip, map[string]string{"zh-CN": zhTip})
	params := sdk.SetTopicStatusParams{
		TopicID: topicID,
		Text:    &textLT,
		Tooltip: &tipLT,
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
