package engine

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"slices"
	"sort"
	"strings"
	"time"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// Why the main agent is woken.
const (
	WakeStart      = "start"
	WakeDone       = "done"
	WakeFacts      = "facts"
	WakeStuck      = "stuck"
	WakeRetroTasks = "retro_tasks"
	WakeInterval   = "interval"
)

const (
	managerBriefOutcomesCap = 10
	managerBriefSummaryCap  = 1000
	actionManagerReport     = "manager_report"
	managerReportMaxBytes   = 64000
)

func mainTopicKey(iid string) string              { return "iter:" + iid + ":main" }
func legacyManagerTopicKey(iid string) string     { return "iter:" + iid + ":manager" }
func managerRunTopicKey(iid, runID string) string { return "iter:" + iid + ":manager:" + runID }

func mainSyncSig(topicID, title string, m *store.Manager) string {
	if m == nil {
		return ""
	}
	return topicID + "\x00" + title + "\x00" + m.Agent + "\x00" + m.Model + "\x00" + m.Effort
}

// stepMainTopic ensures the persistent primary chat session for an iteration with a main agent,
// keeping it separate from temporary background management runs.
func (e *Engine) stepMainTopic(_ context.Context, it store.Iteration) {
	m := it.Config.Manager
	if m == nil || e.gw == nil || it.State == store.StateCreating || it.State == store.StateTerminated {
		return
	}
	if it.State == store.StateCompleted && it.MainTopicID == "" {
		return
	}
	want := mainSyncSig(it.MainTopicID, it.Config.Title, m)
	e.mu.Lock()
	synced := e.mainSync[it.ID]
	e.mu.Unlock()
	if it.MainTopicID != "" && synced == want {
		return
	}
	e.spawn(it.ID, "main-topic:"+it.ID, func(ctx context.Context) error { return e.ensureMainTopic(ctx, it.ID) })
}

func (e *Engine) ensureMainTopic(ctx context.Context, iid string) error {
	it, err := e.st.Iteration(ctx, iid)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return nil
		}
		return err
	}
	m := it.Config.Manager
	if m == nil || it.State == store.StateCreating || it.State == store.StateTerminated {
		return nil
	}
	if it.State == store.StateCompleted && it.MainTopicID == "" {
		return nil
	}
	key := mainTopicKey(it.ID)
	res, err := e.gw.EnsureTopic(ctx, sdk.EnsureTopicParams{
		OperationID: fmt.Sprintf("main:%s:r%d:v2", it.ID, it.Revision),
		Key:         key,
		Role:        sdk.ManagedTopicRolePrimary,
		AgentID:     m.Agent,
		Title:       clip(it.Config.Title, 120),
		Cwd:         it.Config.Root,
		Model:       m.Model,
		Effort:      m.Effort,
		Tools:       managerTools,
		ScopeID:     it.ID,
	})
	if err != nil && (rpcReason(err) == "operation_conflict" || isOutcomeUnknown(err)) {
		got, gerr := e.gw.GetTopic(ctx, sdk.GetTopicParams{Key: key})
		if gerr != nil {
			if sdk.IsGatewayRestarting(gerr) {
				return gerr
			}
			return errors.Join(err, gerr)
		}
		res.Topic = got.Topic
	} else if err != nil {
		if permanent(err) {
			e.logf("iteration %s: ensure main topic: %v", it.ID, err)
			e.mu.Lock()
			e.mainSync[it.ID] = mainSyncSig(it.MainTopicID, it.Config.Title, m)
			e.mu.Unlock()
			return nil
		}
		return err
	}
	topicID := res.Topic.TopicID
	if topicID != "" && it.MainTopicID != topicID {
		if err := e.st.SetMainTopicID(ctx, it.ID, topicID); err != nil {
			return err
		}
		_ = e.st.Tx(ctx, func(tx *store.Tx) error {
			_, err := tx.Record(ctx, store.HistoryEntry{
				IID:      it.ID,
				EventKey: "main-topic:" + topicID,
				Actor:    "plugin",
				Kind:     "main_topic",
				Detail:   mustJSON(map[string]any{"topicId": topicID, "agent": m.Agent, "created": res.Created}),
			})
			return err
		})
	}
	e.mu.Lock()
	e.mainSync[it.ID] = mainSyncSig(topicID, it.Config.Title, m)
	e.mu.Unlock()
	if topicID != "" {
		if got, err := e.gw.GetTopic(ctx, sdk.GetTopicParams{TopicID: topicID}); err == nil {
			for _, inb := range got.PendingInbound {
				if !inb.Consumed {
					_ = e.TopicInbound(ctx, "recover:"+inb.InboundID, inb)
				}
			}
		}
	}
	return nil
}

// TopicInbound dispatches a user message sent to an iteration's persistent main chat topic.
// It runs directly on the persistent topic without waiting for any background management run.
func (e *Engine) TopicInbound(ctx context.Context, eventID string, inb sdk.TopicInboundMessage) error {
	if inb.Consumed || inb.TopicID == "" || inb.InboundID == "" || e.gw == nil {
		return nil
	}
	it, err := e.st.IterationByMainTopic(ctx, inb.TopicID)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return nil
		}
		return err
	}
	if it.Config.Manager == nil || it.State == store.StateTerminated {
		return nil
	}
	var fresh bool
	if err := e.st.Tx(ctx, func(tx *store.Tx) error {
		var err error
		fresh, err = tx.Record(ctx, store.HistoryEntry{
			IID:      it.ID,
			EventKey: "inbound:" + inb.InboundID,
			Actor:    firstNonEmpty(inb.Sender, "person"),
			Kind:     "main_inbound",
			Detail:   mustJSON(map[string]any{"inboundId": inb.InboundID, "topicId": inb.TopicID}),
		})
		return err
	}); err != nil {
		return err
	}
	if !fresh && !strings.HasPrefix(eventID, "recover:") {
		return nil
	}
	e.spawn(it.ID, "inbound:"+inb.InboundID, func(ctx context.Context) error {
		lock := e.keyLock(e.begins, "main-inbound:"+it.ID)
		lock.Lock()
		defer lock.Unlock()

		cur, err := e.st.Iteration(ctx, it.ID)
		if err != nil {
			if errors.Is(err, store.ErrNotFound) {
				return nil
			}
			return err
		}
		if cur.Config.Manager == nil || cur.State == store.StateTerminated {
			return nil
		}
		m := *cur.Config.Manager
		if m.IdleResetMinutes > 0 {
			e.maybeIdleResetMain(ctx, cur, m, inb.TopicID, inb.InboundID, inb.At)
		}
		at := inb.At
		if now := e.nowMs(); at <= 0 || now > at {
			at = now
		}
		_ = e.st.SetMainLastActiveAt(ctx, cur.ID, at)

		_, err = e.gw.SendTopicMessage(ctx, sdk.SendTopicMessageParams{
			OperationID: "inbound:" + inb.InboundID,
			TopicID:     inb.TopicID,
			InboundID:   inb.InboundID,
			AgentID:     m.Agent,
			Model:       m.Model,
			Effort:      m.Effort,
			Queue:       true,
		})
		if err != nil && permanent(err) {
			e.logf("iteration %s: main inbound %s: %v", it.ID, inb.InboundID, err)
			return nil
		}
		if err != nil {
			e.mu.Lock()
			delete(e.mainSync, it.ID)
			e.mu.Unlock()
		}
		return err
	})
	return nil
}

// maybeIdleResetMain resets the main chat's underlying harness session before handling an incoming
// message when the main chat has been idle for at least IdleResetMinutes and is not currently busy.
func (e *Engine) maybeIdleResetMain(ctx context.Context, it store.Iteration, m store.Manager, topicID, opKey string, msgAt int64) {
	got, err := e.gw.GetTopic(ctx, sdk.GetTopicParams{TopicID: topicID})
	if err != nil {
		e.logf("iteration %s: inspect main topic before idle reset: %v", it.ID, err)
		return
	}
	if got.Topic.Busy {
		return
	}
	if got.Topic.BackgroundTasks != nil && *got.Topic.BackgroundTasks > 0 {
		return
	}
	lastActive := it.MainLastActiveAt
	if lt := got.LatestTurn; lt != nil {
		if lt.Status == sdk.TopicTurnStatusRunning {
			return
		}
		if got.Topic.BackgroundTasks == nil && lt.BackgroundTasks != nil && *lt.BackgroundTasks > 0 {
			return
		}
		if lt.EndedAt > lastActive {
			lastActive = lt.EndedAt
		}
		if lt.StartedAt > lastActive {
			lastActive = lt.StartedAt
		}
	}
	if lastActive <= 0 {
		return
	}
	now := e.nowMs()
	if msgAt > now {
		now = msgAt
	}
	idleMs := now - lastActive
	thresholdMs := (time.Duration(m.IdleResetMinutes) * e.minute).Milliseconds()
	if idleMs < thresholdMs {
		return
	}
	res, err := e.gw.ResetTopicSession(ctx, sdk.ResetTopicSessionParams{
		OperationID: "idle-reset:" + opKey,
		TopicID:     topicID,
	})
	if err != nil {
		if rpcReason(err) == "topic_busy" {
			return
		}
		e.logf("iteration %s: idle reset main topic %s: %v", it.ID, topicID, err)
		_ = e.st.Tx(ctx, func(tx *store.Tx) error {
			_, err := tx.Record(ctx, store.HistoryEntry{
				IID:      it.ID,
				EventKey: "idle-reset-fail:" + opKey,
				Actor:    "plugin",
				Kind:     "main_reset_failed",
				Detail: mustJSON(map[string]any{
					"topicId":          topicID,
					"inboundId":        opKey,
					"idleMinutes":      idleMs / int64(e.minute/time.Millisecond),
					"thresholdMinutes": m.IdleResetMinutes,
					"error":            err.Error(),
				}),
			})
			return err
		})
		return
	}
	_ = e.st.Tx(ctx, func(tx *store.Tx) error {
		_, err := tx.Record(ctx, store.HistoryEntry{
			IID:      it.ID,
			EventKey: "idle-reset:" + opKey,
			Actor:    "plugin",
			Kind:     "main_context_reset",
			Detail: mustJSON(map[string]any{
				"topicId":          topicID,
				"inboundId":        opKey,
				"idleMinutes":      idleMs / int64(e.minute/time.Millisecond),
				"thresholdMinutes": m.IdleResetMinutes,
				"generation":       res.Topic.Generation,
			}),
		})
		return err
	})
	_ = e.st.SetMainLastActiveAt(ctx, it.ID, now)
	notPersistent := false
	if _, cardErr := e.gw.PostCard(ctx, sdk.PostCardParams{
		OperationID: "idle-reset-card:" + opKey,
		TopicID:     topicID,
		Title:       "已自动清空上下文",
		Body:        fmt.Sprintf("主对话已空闲超过 %d 分钟，已自动开启新会话上下文（原聊天记录保留）。", m.IdleResetMinutes),
		Persistent:  &notPersistent,
	}); cardErr != nil {
		e.logf("iteration %s: post idle reset card: %v", it.ID, cardErr)
	}
}

func (e *Engine) noteMainTurnEnded(ctx context.Context, turn sdk.TopicTurnRecord) {
	if turn.TopicID == "" {
		return
	}
	it, err := e.st.IterationByMainTopic(ctx, turn.TopicID)
	if err != nil {
		return
	}
	at := turn.EndedAt
	if at <= 0 {
		at = e.nowMs()
	}
	_ = e.st.SetMainLastActiveAt(ctx, it.ID, at)
}

func finished(tasks []store.Task) bool {
	for _, t := range tasks {
		if t.Phase != store.PhaseDone && t.Phase != store.PhaseSkipped && t.Phase != store.PhaseCancelled {
			return false
		}
	}
	return true
}

// listMark is the task list as it stands: it changes whenever a task is added or changes.
func listMark(tasks []store.Task) string {
	sum := 0
	for _, t := range tasks {
		sum += t.Revision
	}
	return fmt.Sprintf("%d:%d", len(tasks), sum)
}

// factMark tracks task-list state and iteration direction/criteria/constraints/method for goal/explore modes.
func factMark(it store.Iteration, tasks []store.Task) string {
	h := sha256.Sum256([]byte(it.Config.Direction + "\x00" + it.Config.GoalCriteria + "\x00" + it.Config.Constraints + "\x00" + it.Config.Method))
	return fmt.Sprintf("l=%s;c=%s", listMark(tasks), hex.EncodeToString(h[:6]))
}

func markListPart(mark string) string {
	if !strings.HasPrefix(mark, "l=") {
		return mark
	}
	rest := strings.TrimPrefix(mark, "l=")
	part, _, _ := strings.Cut(rest, ";")
	return part
}

func countDone(tasks []store.Task) int {
	n := 0
	for _, t := range tasks {
		if t.Phase == store.PhaseDone {
			n++
		}
	}
	return n
}

// isStuckWaitReason reports whether a wait reason means a task stopped and needs intervention
// (excluding self-recovering quota/agent waits and explicit human-only acceptance).
func isStuckWaitReason(reason string) bool {
	switch reason {
	case WaitRunFailed, WaitReviewMissing, WaitReworkLimit, WaitNeedsDecision,
		WaitMergeBlocked, WaitMergeConflict, WaitCheckFailed, WaitCheckEnv,
		WaitCheckDenied, WaitInputs:
		return true
	default:
		return false
	}
}

func isStuckTask(t store.Task) bool {
	if t.Phase == store.PhaseDone || t.Phase == store.PhaseSkipped || t.Phase == store.PhaseCancelled {
		return false
	}
	return isStuckWaitReason(t.WaitReason)
}

func stuckMark(t store.Task) string {
	return fmt.Sprintf("%s@r%d:%s", t.ID, t.Revision, t.WaitReason)
}

func legacyStuckMark(t store.Task) string {
	return fmt.Sprintf("%s@o%d:w%d", t.ID, t.OutputRev, t.Reworks)
}

func isTaskStuckHandled(t store.Task, handled map[string]bool) bool {
	return handled[stuckMark(t)] || (t.WaitReason == WaitReworkLimit && handled[legacyStuckMark(t)])
}

func isStuckLanding(l *LandingSummary) bool {
	if l == nil {
		return false
	}
	return !l.Resolving && l.Reason != WaitMergeConflict && l.Reason != WaitCheckFailed && !isAgentWait(l.Reason)
}

func landingStuckMark(l *LandingSummary) string {
	detailCode := ""
	if l.Detail.Set() {
		detailCode = l.Detail.Code
	}
	return fmt.Sprintf("landing@p%d:%s:%s", l.Pending, l.Reason, detailCode)
}

func handledStuckMarks(runs []store.Run) map[string]bool {
	handled := map[string]bool{}
	for _, r := range runs {
		if r.Role != store.RoleManager || !runSettled(r) {
			continue
		}
		for _, s := range r.Input.Stuck {
			handled[s] = true
		}
	}
	return handled
}

// managerCanHandleStuck reports whether the iteration's main agent can still handle an unhandled stuck
// task or blocked landing. When false, stuck items go straight to the person ("Needs you").
func managerCanHandleStuck(it store.Iteration) bool {
	m := it.Config.Manager
	if m == nil || !m.WakesOnStuck() || it.State != store.StateRunning {
		return false
	}
	if it.StateReason.Set() && (it.StateReason.Code == "manager_failed" || isManagerWaitCode(it.StateReason.Code)) {
		return false
	}
	return true
}

// runSettled reports whether a manager run actually finished (collected or failed), as opposed to still running
// or cancelled before starting (e.g. pause-now during opening), or interrupted by temporary unavailability/quota.
func runSettled(r store.Run) bool {
	return r.EndedAt != 0 && r.State != store.RunCancelled && !r.Result.Unavailable
}

func effectiveWakeReasons(in store.RunInput) []string {
	if len(in.WakeReasons) > 0 {
		return in.WakeReasons
	}
	if in.Wake != "" {
		return []string{in.Wake}
	}
	return nil
}

func isRetroRun(r store.Run) bool {
	for _, w := range effectiveWakeReasons(r.Input) {
		if w == WakeRetroTasks || w == WakeInterval {
			return true
		}
	}
	return false
}

func isRetroAnchor(r store.Run) bool {
	for _, w := range effectiveWakeReasons(r.Input) {
		switch w {
		case WakeStart, WakeDone, WakeFacts, WakeRetroTasks, WakeInterval:
			return true
		}
	}
	return false
}

// wakeManager records one temporary management run coalescing all currently due reasons; returns nil when a
// management run is already in flight.
func wakeManager(ctx context.Context, tx *store.Tx, it store.Iteration, reasons []string, mark string, stuck []string, doneCount int) (*store.Run, error) {
	if len(reasons) == 0 {
		return nil, nil
	}
	m := it.Config.Manager
	runs, err := tx.RoleRuns(ctx, it.ID, store.RoleManager)
	if err != nil {
		return nil, err
	}
	for _, r := range runs {
		if r.EndedAt == 0 {
			return nil, nil
		}
	}
	runID := fmt.Sprintf("%s.m%d", it.ID, len(runs)+1)
	topicKey := managerRunTopicKey(it.ID, runID)
	if len(runs) > 0 {
		last := runs[len(runs)-1]
		if last.State == store.RunFailed && last.Result.Unavailable && last.Agent == m.Agent && last.TopicKey != "" {
			topicKey = last.TopicKey
		}
	}
	primary := reasons[0]
	run := store.Run{ID: runID, IID: it.ID, Role: store.RoleManager, Agent: m.Agent, TopicKey: topicKey,
		State: store.RunOpening, StartedAt: tx.Now(),
		Input: store.RunInput{Purpose: store.RoleManager, Candidate: m.Candidate, Host: it.Config.Host, Tools: managerTools,
			Wake: primary, WakeReasons: slices.Clone(reasons), Mark: mark, Stuck: slices.Clone(stuck), DoneCount: doneCount,
			GrantID: it.GrantID}}
	if err := tx.InsertRun(ctx, run); err != nil {
		return nil, err
	}
	detail := map[string]any{"run": run.ID, "wake": primary, "reasons": reasons}
	if len(stuck) > 0 {
		detail["stuck"] = stuck
	}
	if isRetroRun(run) {
		detail["retrospective"] = true
	}
	_, err = tx.Record(ctx, store.HistoryEntry{IID: it.ID, EventKey: "run:" + run.ID, Actor: "plugin", Kind: "manager_woken",
		Detail: mustJSON(detail)})
	return &run, err
}

// stepManager evaluates all on-demand and retrospective wake conditions from durable state, coalesces any
// simultaneous reasons into a single temporary management run, and enforces at most one in-flight manager run.
func (e *Engine) stepManager(ctx context.Context, it store.Iteration) error {
	m := it.Config.Manager
	if m == nil {
		return nil
	}
	hm := e.health(ctx, it)
	var started *store.Run
	var due time.Time
	var waitWakeAt int64
	var stateUpdated bool
	err := e.st.Tx(ctx, func(tx *store.Tx) error {
		cur, err := tx.Iteration(ctx, it.ID)
		if err != nil || cur.State != store.StateRunning || cur.Config.Manager == nil {
			return err
		}
		cfg := cur.Config.Manager
		runs, err := tx.RoleRuns(ctx, it.ID, store.RoleManager)
		if err != nil {
			return err
		}
		for _, r := range runs {
			if r.EndedAt == 0 {
				return nil
			}
		}
		tasks, err := tx.Tasks(ctx, it.ID)
		if err != nil {
			return err
		}
		activeRuns, err := tx.ActiveRuns(ctx, it.ID)
		if err != nil {
			return err
		}
		outs, err := tx.Outputs(ctx, it.ID)
		if err != nil {
			return err
		}
		landRuns, err := tx.RoleRuns(ctx, it.ID, store.RoleLanding)
		if err != nil {
			return err
		}
		landing := landingSummary(cur, outs, landRuns)
		pendingLand := 0
		if landing != nil {
			pendingLand = landing.Pending
		}
		reasons, mark, stuck, doneCount, nextDue := e.managerReasons(cur, cfg, tasks, runs, activeRuns, landing)
		due = nextDue
		if len(reasons) == 0 {
			if cur.StateReason.Set() && isManagerWaitCode(cur.StateReason.Code) {
				if err := tx.UpdateIteration(ctx, it.ID, store.IterationUpdate{Reason: unsaid(), WakeAt: int64p(0)}); err != nil {
					return err
				}
				stateUpdated = true
			}
			if cur.Config.Stop == StopExplore || cur.Config.Stop == StopGoal {
				allDone := finished(tasks) && len(activeRuns) == 0 && pendingLand == 0
				hasSettled := false
				for _, r := range runs {
					if runSettled(r) {
						hasSettled = true
						break
					}
				}
				if allDone && hasSettled {
					wantCode := "goal_waiting"
					if cur.Config.Stop == StopExplore {
						wantCode = "explore_sleeping"
					}
					if !cur.StateReason.Set() || cur.StateReason.Code != wantCode {
						if err := tx.UpdateIteration(ctx, it.ID, store.IterationUpdate{Reason: say(wantCode)}); err != nil {
							return err
						}
						stateUpdated = true
					}
					if cur.Config.Stop == StopExplore {
						fm := factMark(cur, tasks)
						_, err = tx.Record(ctx, store.HistoryEntry{
							IID:      it.ID,
							EventKey: "explore-sleep:" + it.ID + ":" + fm,
							Actor:    "plugin",
							Kind:     "explore_sleeping",
							Detail:   mustJSON(map[string]any{"mark": fm, "tasks": len(tasks)}),
						})
						return err
					}
				} else if !allDone && cur.StateReason.Set() && (cur.StateReason.Code == "explore_sleeping" || cur.StateReason.Code == "goal_waiting") {
					if err := tx.UpdateIteration(ctx, it.ID, store.IterationUpdate{Reason: unsaid()}); err != nil {
						return err
					}
					stateUpdated = true
				}
			}
			return nil
		}
		if hm.isDown(cfg.Agent) {
			reason, _, wakeAt := hm.waitFor([]store.Candidate{cfg.Candidate}, false)
			waitWakeAt = wakeAt
			mgrReason := hm.managerWaitMsg(reason, cfg.Agent)
			if !sameMsg(mgrReason, cur.StateReason) || cur.WakeAt != wakeAt {
				if err := tx.UpdateIteration(ctx, it.ID, store.IterationUpdate{Reason: mgrReason, WakeAt: int64p(wakeAt)}); err != nil {
					return err
				}
				stateUpdated = true
			}
			return nil
		}
		if (cur.StateReason.Set() && (cur.StateReason.Code == "explore_sleeping" || cur.StateReason.Code == "goal_waiting" || isManagerWaitCode(cur.StateReason.Code))) || cur.WakeAt > 0 {
			if err := tx.UpdateIteration(ctx, it.ID, store.IterationUpdate{Reason: unsaid(), WakeAt: int64p(0)}); err != nil {
				return err
			}
			stateUpdated = true
		}
		started, err = wakeManager(ctx, tx, cur, reasons, mark, stuck, doneCount)
		return err
	})
	if err != nil {
		return err
	}
	if waitWakeAt > 0 {
		e.armWake(it.ID, waitWakeAt)
	}
	if stateUpdated && started == nil {
		e.changed(it.ID)
	}
	if started != nil {
		e.changed(it.ID)
		e.spawnRun(it, *started)
	}
	if !due.IsZero() {
		e.alarm(it.ID, due)
	}
	return nil
}

func (e *Engine) managerReasons(it store.Iteration, m *store.Manager, tasks []store.Task, runs, activeRuns []store.Run, landing *LandingSummary) (reasons []string, mark string, stuck []string, doneCount int, due time.Time) {
	pendingLand := 0
	if landing != nil {
		pendingLand = landing.Pending
	}
	doneCount = countDone(tasks)
	var settled []store.Run
	handledMark := map[string]bool{}
	handledStuck := map[string]bool{}
	var lastRetroAt int64
	lastRetroDone := 0
	lastHandledMark := ""
	for _, r := range runs {
		if !runSettled(r) {
			continue
		}
		settled = append(settled, r)
		if r.Input.Mark != "" {
			handledMark[r.Input.Mark] = true
			lastHandledMark = r.Input.Mark
		}
		for _, s := range r.Input.Stuck {
			handledStuck[s] = true
		}
		if isRetroAnchor(r) {
			lastRetroAt = r.EndedAt
			lastRetroDone = r.Input.DoneCount
		}
	}

	collectStuck := func() []string {
		if !m.WakesOnStuck() {
			return nil
		}
		var out []string
		for _, t := range tasks {
			if !isStuckTask(t) {
				continue
			}
			if isTaskStuckHandled(t, handledStuck) {
				continue
			}
			out = append(out, stuckMark(t))
		}
		if isStuckLanding(landing) {
			lm := landingStuckMark(landing)
			if !handledStuck[lm] {
				out = append(out, lm)
			}
		}
		return out
	}

	if len(settled) == 0 {
		reasons = append(reasons, WakeStart)
		if finished(tasks) && len(activeRuns) == 0 && pendingLand == 0 {
			if it.Config.Stop == StopGoal || it.Config.Stop == StopExplore {
				mark = factMark(it, tasks)
			} else if it.Config.Stop == StopList {
				mark = listMark(tasks)
			}
		}
		if s := collectStuck(); len(s) > 0 {
			reasons = append(reasons, WakeStuck)
			stuck = s
		}
		return reasons, mark, stuck, doneCount, due
	}

	if finished(tasks) && len(activeRuns) == 0 && pendingLand == 0 {
		switch it.Config.Stop {
		case StopList:
			lm := listMark(tasks)
			if !handledMark[lm] {
				reasons = append(reasons, WakeDone)
				mark = lm
			}
		case StopGoal, StopExplore:
			fm := factMark(it, tasks)
			if !handledMark[fm] {
				if lastHandledMark == "" || markListPart(lastHandledMark) != listMark(tasks) {
					reasons = append(reasons, WakeDone)
				} else {
					reasons = append(reasons, WakeFacts)
				}
				mark = fm
			}
		}
	}
	if s := collectStuck(); len(s) > 0 {
		reasons = append(reasons, WakeStuck)
		stuck = s
	}
	if m.ReviewEveryTasks > 0 && doneCount-lastRetroDone >= m.ReviewEveryTasks {
		reasons = append(reasons, WakeRetroTasks)
	}
	if m.WakeEveryMinutes > 0 {
		anchor := lastRetroAt
		if anchor == 0 {
			anchor = settled[len(settled)-1].EndedAt
		}
		at := time.UnixMilli(anchor).Add(time.Duration(m.WakeEveryMinutes) * e.minute)
		if !e.now().Before(at) {
			reasons = append(reasons, WakeInterval)
		} else if len(reasons) == 0 {
			due = at
		}
	}
	return reasons, mark, stuck, doneCount, due
}

// alarm wakes an iteration at a time, once however often it is asked for.
func (e *Engine) alarm(iid string, at time.Time) {
	e.mu.Lock()
	if old, ok := e.alarms[iid]; ok && !old.After(at) {
		e.mu.Unlock()
		return
	}
	e.alarms[iid] = at
	e.wg.Add(1)
	e.mu.Unlock()
	go func() {
		defer e.wg.Done()
		t := time.NewTimer(max(at.Sub(e.now()), 0))
		defer t.Stop()
		select {
		case <-e.ctx.Done():
		case <-t.C:
			e.mu.Lock()
			if e.alarms[iid].Equal(at) {
				delete(e.alarms, iid)
			}
			e.mu.Unlock()
			e.Wake(iid)
		}
	}()
}

// listDone decides what a finished list comes to, in finishIfDone's transaction: with no main agent, the iteration
// is finished; with one, it is finished once a turn the agent was woken for on this very list has ended, and until
// then the agent is woken for it.
func listDone(ctx context.Context, tx *store.Tx, it store.Iteration, tasks []store.Task, hm healthMap) (bool, *store.Run, int64, bool, error) {
	if it.Config.Manager == nil {
		return true, nil, 0, false, nil
	}
	mark := listMark(tasks)
	runs, err := tx.RoleRuns(ctx, it.ID, store.RoleManager)
	if err != nil {
		return false, nil, 0, false, err
	}
	for _, r := range runs {
		if runSettled(r) && r.Input.Mark == mark {
			return true, nil, 0, false, nil
		}
	}
	if it.State != store.StateRunning {
		return false, nil, 0, false, nil
	}
	if hm.isDown(it.Config.Manager.Agent) {
		reason, _, wakeAt := hm.waitFor([]store.Candidate{it.Config.Manager.Candidate}, false)
		mgrReason := hm.managerWaitMsg(reason, it.Config.Manager.Agent)
		updated := false
		if !sameMsg(mgrReason, it.StateReason) || it.WakeAt != wakeAt {
			if err := tx.UpdateIteration(ctx, it.ID, store.IterationUpdate{Reason: mgrReason, WakeAt: int64p(wakeAt)}); err != nil {
				return false, nil, 0, false, err
			}
			updated = true
		}
		return false, nil, wakeAt, updated, nil
	}
	if (it.StateReason.Set() && isManagerWaitCode(it.StateReason.Code)) || it.WakeAt > 0 {
		if err := tx.UpdateIteration(ctx, it.ID, store.IterationUpdate{Reason: unsaid(), WakeAt: int64p(0)}); err != nil {
			return false, nil, 0, false, err
		}
	}
	run, err := wakeManager(ctx, tx, it, []string{WakeDone}, mark, nil, countDone(tasks))
	return false, run, 0, false, err
}

// collectManager ends the main agent's turn and records its reply summary and basis in iteration history without
// automatically mutating direction, settings, or tasks from prose suggestions.
func (e *Engine) collectManager(ctx context.Context, it store.Iteration, run store.Run) error {
	var reply string
	var facts store.ReplyFacts
	if run.Result.Last != nil {
		var err error
		reply, facts, err = e.readReply(ctx, run, run.Result.Last)
		if err != nil {
			e.logf("iteration %s: read manager reply for %s: %v", it.ID, run.ID, err)
			facts = store.ReplyFacts{Status: string(sdk.TopicFullReplyStatusUnavailable), TopicID: run.TopicID, TurnSeq: run.Result.Last.TurnSeq}
		}
	}
	summary := clip(strings.TrimSpace(reply), managerBriefSummaryCap)
	reasons := effectiveWakeReasons(run.Input)
	detail := map[string]any{
		"run":           run.ID,
		"topicId":       run.TopicID,
		"wake":          run.Input.Wake,
		"reasons":       reasons,
		"retrospective": isRetroRun(run),
		"replyStatus":   facts.Status,
		"replyChars":    facts.Chars,
	}
	if facts.TurnSeq > 0 {
		detail["turnSeq"] = facts.TurnSeq
	}
	if len(run.Input.Stuck) > 0 {
		detail["stuck"] = run.Input.Stuck
	}
	if summary != "" {
		detail["summary"] = summary
	}
	actor := Actor{Kind: ActorAgent, ID: firstNonEmpty(run.TopicID, run.Agent), Agent: run.Agent}.label()
	return e.update(ctx, run.ID, store.RunCollecting, func(tx *store.Tx, r *store.Run) error {
		r.State, r.EndedAt = store.RunCollected, tx.Now()
		if _, err := tx.Record(ctx, store.HistoryEntry{
			IID:      it.ID,
			EventKey: "manager_done:" + run.ID,
			Actor:    actor,
			Kind:     "manager_completed",
			Detail:   mustJSON(detail),
		}); err != nil {
			return err
		}
		if strings.TrimSpace(reply) != "" && run.TopicKey != legacyManagerTopicKey(it.ID) {
			if cur, err := tx.Iteration(ctx, it.ID); err == nil && cur.Config.Manager != nil && cur.State != store.StateTerminated && (cur.MainTopicID == "" || run.TopicID != cur.MainTopicID) {
				req := managerReportReq{
					RunID:   run.ID,
					TopicID: run.TopicID,
					Reasons: reasons,
					Text:    formatManagerReport(run, reasons, reply),
					Agent:   cur.Config.Manager.Agent,
					Model:   cur.Config.Manager.Model,
					Effort:  cur.Config.Manager.Effort,
				}
				if err := tx.PutAction(ctx, store.Action{
					ID:      "manager-report:" + run.ID,
					IID:     it.ID,
					Kind:    actionManagerReport,
					State:   store.ActionReady,
					Request: mustJSON(req),
				}); err != nil {
					return err
				}
			}
		}
		cur, err := tx.Iteration(ctx, it.ID)
		if err != nil || ((!cur.StateReason.Set() || (cur.StateReason.Code != "manager_failed" && !isManagerWaitCode(cur.StateReason.Code))) && cur.WakeAt == 0) {
			return err
		}
		return tx.UpdateIteration(ctx, it.ID, store.IterationUpdate{Reason: unsaid(), WakeAt: int64p(0)})
	})
}

type managerReportReq struct {
	RunID   string   `json:"runId"`
	TopicID string   `json:"topicId,omitempty"`
	Reasons []string `json:"reasons,omitempty"`
	Text    string   `json:"text"`
	Agent   string   `json:"agent,omitempty"`
	Model   string   `json:"model,omitempty"`
	Effort  string   `json:"effort,omitempty"`
}

func wakeReasonLabel(reason string) string {
	switch reason {
	case WakeStart:
		return "start"
	case WakeDone:
		return "all tasks done"
	case WakeFacts:
		return "new facts"
	case WakeStuck:
		return "task stuck"
	case WakeRetroTasks:
		return "stage retrospective"
	case WakeInterval:
		return "scheduled interval"
	default:
		return reason
	}
}

func formatManagerReport(run store.Run, reasons []string, reply string) string {
	labels := make([]string, 0, len(reasons))
	for _, r := range reasons {
		if r != "" {
			labels = append(labels, wakeReasonLabel(r))
		}
	}
	why := strings.Join(labels, ", ")
	if why == "" {
		why = "management check"
	}
	var header string
	if run.TopicID != "" {
		header = fmt.Sprintf("Background management session report (wake: %s; session: %s; run: %s). Relay this to the user; do not redo what the background session already did.", why, run.TopicID, run.ID)
	} else {
		header = fmt.Sprintf("Background management session report (wake: %s; run: %s). Relay this to the user; do not redo what the background session already did.", why, run.ID)
	}
	body := strings.TrimSpace(reply)
	full := header + "\n\n" + body
	if len(full) <= managerReportMaxBytes {
		return full
	}
	suffix := "\n\n[truncated]"
	if run.TopicID != "" {
		suffix = fmt.Sprintf("\n\n[truncated; see full reply in session %s]", run.TopicID)
	}
	budget := managerReportMaxBytes - len(header) - 2 - len(suffix)
	if budget < 0 {
		budget = 0
	}
	var b strings.Builder
	b.WriteString(header)
	b.WriteString("\n\n")
	written := 0
	for _, r := range body {
		rl := len(string(r))
		if written+rl > budget {
			break
		}
		b.WriteRune(r)
		written += rl
	}
	b.WriteString(suffix)
	return b.String()
}

// stepManagerReports dispatches pending background management reports to the iteration's persistent main chat.
func (e *Engine) stepManagerReports(ctx context.Context, it store.Iteration) error {
	if e.gw == nil || it.State == store.StateCreating || it.State == store.StateTerminated {
		return nil
	}
	acts, err := e.st.ReadyActions(ctx, it.ID, actionManagerReport)
	if err != nil || len(acts) == 0 {
		return err
	}
	if it.MainTopicID == "" {
		if it.Config.Manager == nil || it.State == store.StateCompleted {
			return e.st.Tx(ctx, func(tx *store.Tx) error {
				for _, act := range acts {
					_ = tx.FinishAction(ctx, act.ID, store.ActionDone, map[string]any{"skipped": "no_main_topic"}, 0)
				}
				return nil
			})
		}
		return nil
	}
	for _, act := range acts {
		actID := act.ID
		e.spawn(it.ID, "manager-report:"+actID, func(ctx context.Context) error {
			return e.sendManagerReport(ctx, it.ID, actID)
		})
	}
	return nil
}

func (e *Engine) sendManagerReport(ctx context.Context, iid, actID string) error {
	lock := e.keyLock(e.begins, "main-inbound:"+iid)
	lock.Lock()
	defer lock.Unlock()

	var cur store.Iteration
	var req managerReportReq
	var attempts int
	claimed := false
	err := e.st.Tx(ctx, func(tx *store.Tx) error {
		var err error
		cur, err = tx.Iteration(ctx, iid)
		if err != nil {
			if errors.Is(err, store.ErrNotFound) {
				return nil
			}
			return err
		}
		act, err := tx.Action(ctx, actID)
		if err != nil {
			if errors.Is(err, store.ErrNotFound) {
				return nil
			}
			return err
		}
		if act.State != store.ActionReady {
			return nil
		}
		if cur.State == store.StateTerminated || cur.Config.Manager == nil {
			return tx.FinishAction(ctx, actID, store.ActionDone, map[string]any{"skipped": "no_main_chat"}, 0)
		}
		if cur.MainTopicID == "" {
			if cur.State == store.StateCompleted {
				return tx.FinishAction(ctx, actID, store.ActionDone, map[string]any{"skipped": "no_main_topic"}, 0)
			}
			return nil
		}
		ok, err := tx.Claim(ctx, actID)
		if err != nil || !ok {
			return err
		}
		if err := jsonUnmarshal(act.Request, &req); err != nil {
			return tx.FinishAction(ctx, actID, store.ActionFailed, map[string]any{"error": err.Error(), "permanent": true}, 0)
		}
		if strings.TrimSpace(req.Text) == "" || (req.TopicID != "" && req.TopicID == cur.MainTopicID) {
			return tx.FinishAction(ctx, actID, store.ActionDone, map[string]any{"skipped": "empty_or_self"}, 0)
		}
		attempts = act.Attempts + 1
		claimed = true
		return nil
	})
	if err != nil || !claimed {
		return err
	}

	m := *cur.Config.Manager
	if m.IdleResetMinutes > 0 {
		e.maybeIdleResetMain(ctx, cur, m, cur.MainTopicID, "mr:"+req.RunID, e.nowMs())
	}
	agent := firstNonEmpty(req.Agent, m.Agent)
	res, sendErr := e.gw.SendTopicMessage(ctx, sdk.SendTopicMessageParams{
		OperationID: "manager-report:" + req.RunID,
		TopicID:     cur.MainTopicID,
		Text:        req.Text,
		AgentID:     agent,
		Model:       req.Model,
		Effort:      req.Effort,
		Queue:       true,
	})
	if sendErr != nil {
		if sdk.IsGatewayRestarting(sendErr) {
			_ = e.st.Tx(ctx, func(tx *store.Tx) error {
				return tx.ReleaseAction(ctx, actID)
			})
			return sendErr
		}
		isPerm := permanent(sendErr)
		nextState := store.ActionReady
		evKey := fmt.Sprintf("manager-report-err:%s:%d", req.RunID, attempts)
		if isPerm {
			nextState = store.ActionFailed
			evKey = "manager-report-failed:" + req.RunID
		}
		detail := map[string]any{
			"run":         req.RunID,
			"topicId":     req.TopicID,
			"mainTopicId": cur.MainTopicID,
			"reasons":     req.Reasons,
			"error":       errText(sendErr),
			"attempt":     attempts,
			"permanent":   isPerm,
		}
		_ = e.st.Tx(ctx, func(tx *store.Tx) error {
			_ = tx.FinishAction(ctx, actID, nextState, detail, 0)
			_, err := tx.Record(ctx, store.HistoryEntry{
				IID:      cur.ID,
				EventKey: evKey,
				Actor:    "plugin",
				Kind:     "manager_report_failed",
				Detail:   mustJSON(detail),
			})
			return err
		})
		if isPerm {
			e.logf("iteration %s: manager report %s failed permanently: %v", cur.ID, req.RunID, sendErr)
			return nil
		}
		return sendErr
	}

	_ = e.st.SetMainLastActiveAt(ctx, cur.ID, e.nowMs())
	detail := map[string]any{
		"run":          req.RunID,
		"topicId":      req.TopicID,
		"mainTopicId":  cur.MainTopicID,
		"reasons":      req.Reasons,
		"turnId":       res.TurnID,
		"status":       res.Status,
		"deduplicated": res.Deduplicated,
	}
	return e.st.Tx(ctx, func(tx *store.Tx) error {
		if err := tx.FinishAction(ctx, actID, store.ActionDone, detail, 0); err != nil {
			return err
		}
		_, err := tx.Record(ctx, store.HistoryEntry{
			IID:      cur.ID,
			EventKey: "manager-report-sent:" + req.RunID,
			Actor:    "plugin",
			Kind:     "manager_report_sent",
			Detail:   mustJSON(detail),
		})
		return err
	})
}

// StuckContext holds concrete evidence for a task that stopped and needs attention.
type StuckContext struct {
	Task          store.Task
	Output        *store.Output
	WorkTopicID   string
	ReviewTopicID string
	ReturnReason  string
	Commands      []string
}

// ManagerContext bundles the on-demand context sent to a fresh temporary management session.
type OutcomeRef struct {
	Task       string `json:"task"`
	Rev        int    `json:"rev"`
	Phase      string `json:"phase"`
	Accepted   bool   `json:"accepted,omitempty"`
	Review     string `json:"review,omitempty"`
	Delivery   string `json:"delivery,omitempty"`
	GitHead    string `json:"gitHead,omitempty"`
	GitBranch  string `json:"gitBranch,omitempty"`
	ReplyChars int    `json:"replyChars,omitempty"`
	CreatedAt  int64  `json:"createdAt"`
}

type ManagerContext struct {
	Summary   IterationSummary
	Decisions []Decision
	Stuck     []StuckContext
	Outcomes  []OutcomeRef
}

func (e *Engine) managerMessage(ctx context.Context, it store.Iteration, run store.Run) (string, error) {
	f, err := e.facts(ctx, it)
	if err != nil {
		return "", err
	}
	s, err := e.summary(ctx, it, f)
	if err != nil {
		return "", err
	}
	mc := ManagerContext{
		Summary:   s,
		Decisions: f.decisions(),
	}
	for _, t := range f.tasks {
		if isStuckTask(t) {
			mc.Stuck = append(mc.Stuck, stuckContextOf(f, t))
		}
		if o, ok := f.current(t); ok {
			ref := OutcomeRef{
				Task:       t.ID,
				Rev:        o.Rev,
				Phase:      t.Phase,
				Accepted:   o.Acceptance != nil && o.Acceptance.Decision == store.Accepted,
				ReplyChars: o.Manifest.Reply.Chars,
				CreatedAt:  o.CreatedAt,
			}
			if o.Review != nil {
				ref.Review = o.Review.Decision
			}
			if o.Delivery != nil {
				ref.Delivery = o.Delivery.Kind
			}
			if o.Manifest.Git != nil {
				ref.GitHead = o.Manifest.Git.Head
				ref.GitBranch = o.Manifest.Git.Branch
			}
			mc.Outcomes = append(mc.Outcomes, ref)
		}
	}
	if len(mc.Outcomes) > managerBriefOutcomesCap {
		mc.Outcomes = mc.Outcomes[len(mc.Outcomes)-managerBriefOutcomesCap:]
	}
	return ManagerBrief(it, run, mc), nil
}

func stuckContextOf(f *facts, t store.Task) StuckContext {
	sc := StuckContext{Task: t}
	var out store.Output
	hasOut := false
	if o, ok := f.current(t); ok {
		cp := o
		out = o
		hasOut = true
		sc.Output = &cp
		if o.Acceptance != nil && o.Acceptance.Decision == store.Rejected && strings.TrimSpace(o.Acceptance.Reason) != "" {
			sc.ReturnReason = strings.TrimSpace(o.Acceptance.Reason)
		} else if o.Review != nil && o.Review.Decision == verdictReject && strings.TrimSpace(o.Review.Basis) != "" {
			sc.ReturnReason = strings.TrimSpace(o.Review.Basis)
		}
	}
	for _, r := range f.runs {
		if r.Task != t.ID || r.TopicID == "" {
			continue
		}
		switch r.Role {
		case store.RoleWork:
			sc.WorkTopicID = r.TopicID
		case store.RoleReview:
			sc.ReviewTopicID = r.TopicID
		}
	}
	sc.Commands = stuckCommands(f.it.Config, t, out, hasOut)
	return sc
}

func stuckCommands(c store.Config, t store.Task, o store.Output, hasOut bool) []string {
	var cmds []string
	for _, a := range actions(c, t, o, hasOut, false) {
		switch a {
		case "retry":
			cmds = append(cmds, "iterations retry")
		case "verify":
			cmds = append(cmds, "verify / iterations verify")
		case "accept":
			cmds = append(cmds, "accept / iterations accept")
		case "accept_anyway":
			cmds = append(cmds, "accept (anyway=true) / iterations accept --anyway")
		case "reject":
			cmds = append(cmds, "reject / iterations reject")
		case "inspect":
			cmds = append(cmds, "iterations inspect")
		case "verification":
			cmds = append(cmds, "iterations verification")
		case "cancel":
			cmds = append(cmds, "iterations cancel")
		}
	}
	return cmds
}

func formatWaitDetail(m *store.Msg) string {
	if !m.Set() {
		return ""
	}
	if len(m.Params) == 0 {
		return m.Code
	}
	keys := make([]string, 0, len(m.Params))
	for k := range m.Params {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	parts := make([]string, 0, len(keys))
	for _, k := range keys {
		v := strings.TrimSpace(fmt.Sprint(m.Params[k]))
		if v == "" {
			continue
		}
		parts = append(parts, fmt.Sprintf("%s=%s", k, clip(v, 300)))
	}
	if len(parts) == 0 {
		return m.Code
	}
	return m.Code + " (" + strings.Join(parts, ", ") + ")"
}

// ManagerBrief is what a fresh temporary management session is sent: the person's instructions, latest confirmed
// direction/criteria/constraints/method, coalesced wake reasons, stuck-task context, progress, and evidence entry points.
func ManagerBrief(it store.Iteration, run store.Run, mc ManagerContext) string {
	var b strings.Builder
	if m := it.Config.Manager; m != nil && strings.TrimSpace(m.Instructions) != "" {
		b.WriteString(strings.TrimSpace(m.Instructions) + "\n\n")
	}
	stopMode := it.Config.Stop
	if stopMode == "" {
		stopMode = StopList
	}
	fmt.Fprintf(&b, "Iteration %q (%s, mode %s, settings revision %d) now:", it.Config.Title, it.ID, stopMode, it.Revision)
	if d := strings.TrimSpace(it.Config.Direction); d != "" {
		b.WriteString("\n- Its direction:\n" + indent(d))
	}
	if gc := strings.TrimSpace(it.Config.GoalCriteria); gc != "" {
		b.WriteString("\n- Goal completion criteria:\n" + indent(gc))
	}
	if cs := strings.TrimSpace(it.Config.Constraints); cs != "" {
		b.WriteString("\n- Exploration/execution constraints:\n" + indent(cs))
	}
	if method := strings.TrimSpace(it.Config.Method); method != "" {
		b.WriteString("\n- Its method:\n" + indent(method))
	}
	for _, w := range effectiveWakeReasons(run.Input) {
		switch w {
		case WakeStart:
			switch stopMode {
			case StopGoal:
				b.WriteString("\n- It has just started in goal-driven mode. Decompose the goal into concrete tasks with add_tasks; an empty list will not complete the goal.")
			case StopExplore:
				b.WriteString("\n- It has just started in continuous exploration mode. Add initial exploration tasks within the direction and constraints, or end your reply without adding tasks to sleep until new facts arrive.")
			default:
				b.WriteString("\n- It has just started.")
			}
		case WakeDone:
			switch stopMode {
			case StopGoal:
				fmt.Fprintf(&b, "\n- Every task on the current list is finished. Inspect the actual outcomes with view. If the goal is not yet met or evidence is insufficient, add the next batch of tasks with add_tasks. Only run `iterations complete %s --basis \"...\" --evidence <taskId>` once every goal criterion is verified against completed, accepted outcomes; ending your reply alone will not complete the goal.", it.ID)
			case StopExplore:
				b.WriteString("\n- Every task on the current list is finished. Review the outcomes against the direction and constraints. Add follow-up tasks if worthwhile; otherwise end your reply without adding tasks to sleep until new facts arrive.")
			default:
				b.WriteString("\n- Every task on its list is done. If no task is added before this turn ends, the iteration is finished.")
			}
		case WakeFacts:
			fmt.Fprintf(&b, "\n- New facts arrived (updated direction, criteria, constraints, or method) while waiting/sleeping. Re-evaluate and add tasks (or run `iterations complete %s --basis \"...\" --evidence <taskId>` in goal mode if verified), or end your reply without adding tasks to remain idle.", it.ID)
		case WakeStuck:
			switch {
			case len(mc.Stuck) > 0 && isStuckLanding(mc.Summary.Landing):
				b.WriteString("\n- One or more tasks and final landing onto the target branch are stuck and need attention.")
			case isStuckLanding(mc.Summary.Landing):
				b.WriteString("\n- Final landing onto the target branch is stuck and needs attention.")
			default:
				b.WriteString("\n- One or more tasks are stuck and need attention.")
			}
		case WakeRetroTasks:
			fmt.Fprintf(&b, "\n- Stage retrospective is due: %d task(s) completed (configured every %d completed task(s)).", run.Input.DoneCount, it.Config.Manager.ReviewEveryTasks)
		case WakeInterval:
			fmt.Fprintf(&b, "\n- You are woken every %d minute(s); this is one of those times (stage retrospective).", it.Config.Manager.WakeEveryMinutes)
		}
	}
	c := mc.Summary.Counts
	fmt.Fprintf(&b, "\n- Tasks: %d in all, %d being worked on, %d queued, %d waiting, %d done.", c.Total, c.Working, c.Queued, c.Waiting, c.Done)
	fmt.Fprintf(&b, "\n- This is a fresh temporary management session; when updating settings pass expectedRevision=%d so newer user changes are not overwritten.", it.Revision)
	if stopMode == StopGoal {
		b.WriteString("\n- Your reply is saved as a record only and will not automatically change user direction, add tasks, or complete the goal; use the bound tools (view, add_tasks, edit_task, verify, accept, reject) or `iterations` (e.g. `iterations complete`, `iterations retry`; run `iterations --help`) for any action you decide to take.")
	} else {
		b.WriteString("\n- Your reply is saved as a record only and will not automatically change user direction or add tasks; use the bound tools (view, add_tasks, edit_task, verify, accept, reject) or `iterations` (e.g. `iterations retry`; run `iterations --help`) for any action you decide to take.")
	}
	if len(mc.Stuck) > 0 {
		b.WriteString("\n- Stuck tasks needing attention (inspect context and decide how to handle):")
		for _, sc := range mc.Stuck {
			t := sc.Task
			fmt.Fprintf(&b, "\n  - task %s %q (phase=%s, reason=%s, rev %d, specRev %d, outputRev %d, reworks %d/%d)",
				t.ID, t.Spec.Title, t.Phase, t.WaitReason, t.Revision, t.SpecRev, t.OutputRev, t.Reworks, it.Config.ReworkLimit)
			if d := formatWaitDetail(t.WaitDetail); d != "" {
				fmt.Fprintf(&b, "; detail: %s", d)
			}
			if sc.ReturnReason != "" {
				fmt.Fprintf(&b, "; last return: %s", clip(sc.ReturnReason, 300))
			}
			if sc.WorkTopicID != "" {
				fmt.Fprintf(&b, "; workTopic=%s", sc.WorkTopicID)
			}
			if sc.ReviewTopicID != "" {
				fmt.Fprintf(&b, "; reviewTopic=%s", sc.ReviewTopicID)
			}
			if sc.Output != nil && sc.Output.Manifest.Git != nil {
				g := sc.Output.Manifest.Git
				fmt.Fprintf(&b, "; branch=%s head=%s", g.Branch, short(g.Head))
				if g.DirtyTotal > 0 {
					fmt.Fprintf(&b, "; uncommitted=%d (%s)", g.DirtyTotal, list(g.Dirty, g.DirtyTotal, 20))
				}
			}
			if len(sc.Commands) > 0 {
				fmt.Fprintf(&b, "; commands: %s", strings.Join(sc.Commands, ", "))
			}
		}
	}
	if l := mc.Summary.Landing; isStuckLanding(l) {
		b.WriteString("\n- Final landing is stuck and needs attention:")
		fmt.Fprintf(&b, "\n  - fallback branch %s -> target %s (%d pending, reason=%s)",
			l.Branch, it.Config.TargetBranch, l.Pending, firstNonEmpty(l.Reason, WaitMergeBlocked))
		if d := formatWaitDetail(l.Detail); d != "" {
			fmt.Fprintf(&b, "; detail: %s", d)
		}
		if l.TopicID != "" {
			fmt.Fprintf(&b, "; landingTopic=%s", l.TopicID)
		}
		fmt.Fprintf(&b, "; command: iterations landing-retry %s", it.ID)
	}
	if len(mc.Outcomes) > 0 {
		fmt.Fprintf(&b, "\n- Recent outcomes (inspect details/diff via view):")
		for _, o := range mc.Outcomes {
			fmt.Fprintf(&b, "\n  - task %s v%d (%s", o.Task, o.Rev, o.Phase)
			if o.Review != "" {
				fmt.Fprintf(&b, ", review=%s", o.Review)
			}
			if o.Accepted {
				b.WriteString(", accepted")
			}
			if o.GitHead != "" {
				fmt.Fprintf(&b, ", head=%s", short(o.GitHead))
			}
			b.WriteString(")")
		}
	}
	if len(mc.Decisions) > 0 {
		b.WriteString("\n- Waiting for a person to decide or do something:")
		for i, d := range mc.Decisions {
			if i == 30 {
				fmt.Fprintf(&b, "\n  - and %d more", len(mc.Decisions)-i)
				break
			}
			if d.Row != nil {
				fmt.Fprintf(&b, "\n  - task %s %q: %s", d.Row.ID, d.Row.Title, d.Kind)
			} else {
				fmt.Fprintf(&b, "\n  - %s", d.Kind)
			}
		}
	}
	return b.String()
}
