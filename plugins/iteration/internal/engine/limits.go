package engine

import (
	"context"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

const (
	LimitBlockedWindow       = "window"
	LimitBlockedDailyTokens  = "daily_tokens"
	LimitBlockedDeadline     = "deadline"
	LimitBlockedMaxTasks     = "max_tasks"
	LimitBlockedQuotaReserve = "quota_reserve"
)

// AgentQuotaInfo summarizes one agent's quota reserve state for an iteration.
type AgentQuotaInfo struct {
	Agent        string `json:"agent"`
	Status       string `json:"status"`                 // "ok" | "below_reserve" | "unknown"
	RemainingPct *int   `json:"remainingPct,omitempty"` // 0..100 when known
	ResetsAt     int64  `json:"resetsAt,omitempty"`     // epoch ms when known
}

// LimitsStatus reports live running-limit state and today's usage for Header, Board, and Settings.
type LimitsStatus struct {
	Active       bool             `json:"active"`
	BlockedBy    string           `json:"blockedBy,omitempty"`
	ResumeAt     int64            `json:"resumeAt,omitempty"`
	Timezone     string           `json:"timezone,omitempty"`
	TodayTokens  int64            `json:"todayTokens"`
	TodayTurns   int              `json:"todayTurns"`
	UnknownTurns int              `json:"unknownTurns,omitempty"`
	TasksDone    int              `json:"tasksDone"`
	QuotaStatus  string           `json:"quotaStatus,omitempty"` // "ok" | "below_reserve" | "unknown"
	QuotaAgents  []AgentQuotaInfo `json:"quotaAgents,omitempty"`
}

type limitEval struct {
	HardStop   bool
	TempWait   bool
	BlockedBy  string
	Reason     *store.Msg
	WakeAt     int64
	AlarmAt    int64
	TodayUsage store.UsageSummary
	TasksDone  int
	Timezone   string
}

func isTempLimitReasonCode(code string) bool {
	return code == "limit_window" || code == "limit_daily_tokens"
}

func isHardLimitReasonCode(code string) bool {
	return code == "limit_deadline" || code == "limit_max_tasks"
}

func isLimitReasonCode(code string) bool {
	return isTempLimitReasonCode(code) || isHardLimitReasonCode(code)
}

func parseClockHHMM(s string) (hour, min int, ok bool) {
	if len(s) != 5 || s[2] != ':' {
		return 0, 0, false
	}
	h, err1 := strconv.Atoi(s[:2])
	m, err2 := strconv.Atoi(s[3:])
	if err1 != nil || err2 != nil || h < 0 || h > 23 || m < 0 || m > 59 {
		return 0, 0, false
	}
	return h, m, true
}

// NormalizeLimits validates and normalizes a Limits configuration.
// Returns nil with no issues when all limits are unset/zero.
func NormalizeLimits(in *store.Limits) (*store.Limits, []*store.Msg) {
	if in == nil {
		return nil, nil
	}
	out := *in
	var issues []*store.Msg
	out.Timezone = strings.TrimSpace(out.Timezone)
	if out.Timezone != "" {
		if _, err := time.LoadLocation(out.Timezone); err != nil {
			issues = append(issues, say("bad_limit_timezone", "timezone", out.Timezone))
		}
	}
	if out.Window != nil {
		w := *out.Window
		w.Start = strings.TrimSpace(w.Start)
		w.End = strings.TrimSpace(w.End)
		if w.Start == "" && w.End == "" {
			out.Window = nil
		} else {
			sh, sm, ok1 := parseClockHHMM(w.Start)
			eh, em, ok2 := parseClockHHMM(w.End)
			if !ok1 || !ok2 || (sh == eh && sm == em) {
				issues = append(issues, say("bad_limit_window"))
			} else {
				w.Start = fmt.Sprintf("%02d:%02d", sh, sm)
				w.End = fmt.Sprintf("%02d:%02d", eh, em)
				out.Window = &w
			}
		}
	}
	if out.Deadline < 0 {
		issues = append(issues, say("bad_limit_deadline"))
	}
	if out.MaxTasks < 0 {
		issues = append(issues, say("bad_limit_max_tasks"))
	}
	if out.DailyTokenLimit < 0 {
		issues = append(issues, say("bad_limit_daily_tokens"))
	}
	if out.QuotaReservePct < 0 || out.QuotaReservePct > 99 {
		issues = append(issues, say("bad_limit_quota_reserve"))
	}
	if len(issues) > 0 {
		return nil, issues
	}
	if !out.Active() && out.Timezone == "" {
		return nil, nil
	}
	return &out, nil
}

func limitLocation(l *store.Limits) (*time.Location, string) {
	if l != nil && l.Timezone != "" {
		if loc, err := time.LoadLocation(l.Timezone); err == nil {
			return loc, l.Timezone
		}
	}
	return time.Local, time.Local.String()
}

func localDayBounds(now time.Time, loc *time.Location) (dayStart, nextMidnight time.Time) {
	lt := now.In(loc)
	y, m, d := lt.Date()
	dayStart = time.Date(y, m, d, 0, 0, 0, 0, loc)
	nextMidnight = time.Date(y, m, d+1, 0, 0, 0, 0, loc)
	return dayStart, nextMidnight
}

func evalWindow(now time.Time, w *store.TimeWindow, loc *time.Location) (allowed bool, nextOpen time.Time) {
	if w == nil {
		return true, time.Time{}
	}
	sh, sm, ok1 := parseClockHHMM(w.Start)
	eh, em, ok2 := parseClockHHMM(w.End)
	if !ok1 || !ok2 || (sh == eh && sm == em) {
		return true, time.Time{}
	}
	lt := now.In(loc)
	y, m, d := lt.Date()
	startToday := time.Date(y, m, d, sh, sm, 0, 0, loc)
	endToday := time.Date(y, m, d, eh, em, 0, 0, loc)
	if sh*60+sm < eh*60+em {
		// Same-day window: [startToday, endToday)
		if !lt.Before(startToday) && lt.Before(endToday) {
			return true, time.Time{}
		}
		if lt.Before(startToday) {
			return false, startToday
		}
		return false, time.Date(y, m, d+1, sh, sm, 0, 0, loc)
	}
	// Cross-midnight window: [00:00, endToday) U [startToday, 24:00)
	if lt.Before(endToday) || !lt.Before(startToday) {
		return true, time.Time{}
	}
	return false, startToday
}

func evaluateLimits(now time.Time, it store.Iteration, tasks []store.Task, usage store.UsageSummary) limitEval {
	l := it.Config.Limits
	loc, tzName := limitLocation(l)
	done := countDone(tasks)
	ev := limitEval{
		TodayUsage: usage,
		TasksDone:  done,
		Timezone:   tzName,
	}
	if !l.Active() {
		return ev
	}
	nowMs := now.UnixMilli()
	if l.Deadline > 0 {
		if nowMs >= l.Deadline {
			ev.HardStop = true
			ev.BlockedBy = LimitBlockedDeadline
			ev.Reason = say("limit_deadline", "deadline", time.UnixMilli(l.Deadline).In(loc).Format("2006-01-02 15:04"))
			return ev
		}
		ev.AlarmAt = l.Deadline
	}
	if l.MaxTasks > 0 && done >= l.MaxTasks {
		ev.HardStop = true
		ev.BlockedBy = LimitBlockedMaxTasks
		ev.Reason = say("limit_max_tasks", "done", done, "limit", l.MaxTasks)
		return ev
	}

	winBlocked := false
	var nextOpen time.Time
	if l.Window != nil {
		if ok, no := evalWindow(now, l.Window, loc); !ok {
			winBlocked = true
			nextOpen = no
		}
	}
	tokBlocked := l.DailyTokenLimit > 0 && usage.KnownTokens >= l.DailyTokenLimit
	if !winBlocked && !tokBlocked {
		return ev
	}

	_, nextMidnight := localDayBounds(now, loc)
	var resumeAt time.Time
	switch {
	case winBlocked && !tokBlocked:
		resumeAt = nextOpen
		ev.BlockedBy = LimitBlockedWindow
		ev.Reason = say("limit_window", "start", l.Window.Start, "end", l.Window.End)
	case !winBlocked && tokBlocked:
		resumeAt = nextMidnight
		if l.Window != nil {
			if ok, no := evalWindow(resumeAt, l.Window, loc); !ok {
				resumeAt = no
			}
		}
		ev.BlockedBy = LimitBlockedDailyTokens
		ev.Reason = say("limit_daily_tokens", "used", usage.KnownTokens, "limit", l.DailyTokenLimit)
	default:
		resumeAt = nextOpen
		if nextMidnight.After(resumeAt) {
			resumeAt = nextMidnight
		}
		if l.Window != nil {
			if ok, no := evalWindow(resumeAt, l.Window, loc); !ok {
				resumeAt = no
			}
		}
		ev.BlockedBy = LimitBlockedDailyTokens
		ev.Reason = say("limit_daily_tokens", "used", usage.KnownTokens, "limit", l.DailyTokenLimit)
	}
	ev.TempWait = true
	ev.WakeAt = resumeAt.UnixMilli()
	return ev
}

func (e *Engine) todayUsage(ctx context.Context, it store.Iteration) (store.UsageSummary, error) {
	loc, _ := limitLocation(it.Config.Limits)
	dayStart, nextMidnight := localDayBounds(e.now(), loc)
	return e.st.UsageBetween(ctx, it.ID, dayStart.UnixMilli(), nextMidnight.UnixMilli())
}

// stepLimits evaluates per-iteration running limits for running/draining iterations (never paused),
// updates iteration state/reason/wakeAt when needed, and arms wake timers.
func (e *Engine) stepLimits(ctx context.Context, it *store.Iteration) (limitEval, error) {
	if it.State != store.StateRunning && it.State != store.StateDraining {
		return limitEval{}, nil
	}
	tasks, err := e.st.Tasks(ctx, it.ID)
	if err != nil {
		return limitEval{}, err
	}
	usage, err := e.todayUsage(ctx, *it)
	if err != nil {
		return limitEval{}, err
	}
	ev := evaluateLimits(e.now(), *it, tasks, usage)
	if ev.AlarmAt > 0 {
		e.armWake(it.ID, ev.AlarmAt)
	}

	updated := false
	err = e.st.Tx(ctx, func(tx *store.Tx) error {
		cur, err := tx.Iteration(ctx, it.ID)
		if err != nil || (cur.State != store.StateRunning && cur.State != store.StateDraining) {
			return err
		}
		switch {
		case ev.HardStop:
			if cur.State != store.StateDraining || !sameMsg(cur.StateReason, ev.Reason) || cur.WakeAt != 0 {
				if err := tx.UpdateIteration(ctx, cur.ID, store.IterationUpdate{
					State:  store.StateDraining,
					Reason: ev.Reason,
					WakeAt: int64p(0),
				}); err != nil {
					return err
				}
				updated = true
			}
		case cur.State == store.StateDraining && cur.StateReason.Set() && isHardLimitReasonCode(cur.StateReason.Code):
			// Hard limit was lifted/extended while draining: return to running.
			u := store.IterationUpdate{State: store.StateRunning, Reason: unsaid(), WakeAt: int64p(0)}
			if ev.TempWait {
				u.Reason = ev.Reason
				u.WakeAt = int64p(ev.WakeAt)
			}
			if err := tx.UpdateIteration(ctx, cur.ID, u); err != nil {
				return err
			}
			updated = true
		case ev.TempWait && cur.State == store.StateRunning:
			if !sameMsg(cur.StateReason, ev.Reason) || cur.WakeAt != ev.WakeAt {
				if err := tx.UpdateIteration(ctx, cur.ID, store.IterationUpdate{
					Reason: ev.Reason,
					WakeAt: int64p(ev.WakeAt),
				}); err != nil {
					return err
				}
				updated = true
			}
		case !ev.TempWait && cur.State == store.StateRunning && cur.StateReason.Set() && isLimitReasonCode(cur.StateReason.Code):
			if err := tx.UpdateIteration(ctx, cur.ID, store.IterationUpdate{
				Reason: unsaid(),
				WakeAt: int64p(0),
			}); err != nil {
				return err
			}
			updated = true
		}
		return nil
	})
	if err != nil {
		return ev, err
	}
	if ev.TempWait && ev.WakeAt > 0 {
		e.armWake(it.ID, ev.WakeAt)
	}
	if updated {
		if fresh, ferr := e.st.Iteration(ctx, it.ID); ferr == nil {
			*it = fresh
		}
		e.changed(it.ID)
	}
	return ev, nil
}

// limitsStatus builds the live LimitsStatus for Board/Summary and SettingsView.
func (e *Engine) limitsStatus(ctx context.Context, it store.Iteration, tasks []store.Task, includeIfEmpty bool) *LimitsStatus {
	l := it.Config.Limits
	active := l.Active()
	usage, err := e.todayUsage(ctx, it)
	if err != nil {
		usage = store.UsageSummary{}
	}
	if !active && (!includeIfEmpty || usage.TotalTurns == 0) {
		return nil
	}
	ev := evaluateLimits(e.now(), it, tasks, usage)
	st := &LimitsStatus{
		Active:       active,
		BlockedBy:    ev.BlockedBy,
		ResumeAt:     ev.WakeAt,
		Timezone:     ev.Timezone,
		TodayTokens:  usage.KnownTokens,
		TodayTurns:   usage.TotalTurns,
		UnknownTurns: usage.UnknownTurns,
		TasksDone:    ev.TasksDone,
	}
	if it.State == store.StateCompleted && it.StateReason.Set() && isHardLimitReasonCode(it.StateReason.Code) {
		if it.StateReason.Code == "limit_deadline" {
			st.BlockedBy = LimitBlockedDeadline
		} else if it.StateReason.Code == "limit_max_tasks" {
			st.BlockedBy = LimitBlockedMaxTasks
		}
		st.ResumeAt = 0
	}
	if l != nil && l.QuotaReservePct > 0 {
		hm := e.health(ctx, it)
		ids := agents(it.Config)
		var qAgents []AgentQuotaInfo
		allBlocked := len(ids) > 0
		anyUnknown := false
		anyBlocked := false
		var earliestReset int64
		for _, id := range ids {
			as := hm[id]
			info := AgentQuotaInfo{Agent: id}
			switch {
			case as.QuotaUnknown:
				info.Status = "unknown"
				anyUnknown = true
				allBlocked = false
			case as.ReserveBlocked:
				info.Status = "below_reserve"
				info.RemainingPct = as.RemainingPct
				info.ResetsAt = as.Until
				anyBlocked = true
				if as.Until > 0 && (earliestReset == 0 || as.Until < earliestReset) {
					earliestReset = as.Until
				}
			default:
				info.Status = "ok"
				info.RemainingPct = as.RemainingPct
				allBlocked = false
			}
			qAgents = append(qAgents, info)
		}
		st.QuotaAgents = qAgents
		switch {
		case anyBlocked:
			st.QuotaStatus = "below_reserve"
		case anyUnknown:
			st.QuotaStatus = "unknown"
		case len(ids) > 0:
			st.QuotaStatus = "ok"
		}
		if st.BlockedBy == "" && allBlocked && anyBlocked && it.State == store.StateRunning {
			st.BlockedBy = LimitBlockedQuotaReserve
			st.ResumeAt = earliestReset
		}
	}
	return st
}
