package app

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/limits"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planner"
	"github.com/noir017/fleetherd/plugins/iteration/internal/runprofile"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
)

func init() {
	registerModule("c7b", registerC7bModules)
}

func registerC7bModules(r *Registry, a *App) {
	r.Register("iteration.profile.presets", a.handleProfilePresets)
	r.Register("iteration.profile.apply-preset", a.handleProfileApplyPreset)
	r.Register("iteration.profile.set", a.handleProfileSet)
	r.Register("iteration.profile.get", a.handleProfileGet)
	r.Register("iteration.profile.validate-start", a.handleProfileValidateStart)
	r.Register("iteration.profile.start", a.handleProfileStart)
	r.Register("iteration.profile.evaluate", a.handleProfileEvaluate)
	r.Register("iteration.profile.new-task", a.handleProfileNewTask)
	r.Register("iteration.profile.status", a.handleProfileStatus)
	r.Register("iteration.profile.summary", a.handleProfileSummary)

}

type appPlannerCaller struct {
	app *App
}

func (c *appPlannerCaller) TriggerPlan(ctx context.Context, req planner.TriggerRequest) (planner.TriggerResult, error) {
	pm, err := c.app.PlannerManager()
	if err != nil {
		return planner.TriggerResult{}, err
	}
	return pm.TriggerPlan(ctx, req)
}

func (c *appPlannerCaller) TriggerGoalCheck(ctx context.Context, req planner.TriggerRequest) (planner.TriggerResult, error) {
	pm, err := c.app.PlannerManager()
	if err != nil {
		return planner.TriggerResult{}, err
	}
	return pm.TriggerGoalCheck(ctx, req)
}

func (c *appPlannerCaller) TriggerExplore(ctx context.Context, req planner.TriggerRequest) (planner.TriggerResult, error) {
	pm, err := c.app.PlannerManager()
	if err != nil {
		return planner.TriggerResult{}, err
	}
	return pm.TriggerExplore(ctx, req)
}

type appLimitsService struct {
	app *App
}

func (s *appLimitsService) SetConfig(ctx context.Context, cfg limits.Config) (limits.Config, error) {
	lm, err := s.app.LimitsManager()
	if err != nil {
		return limits.Config{}, err
	}
	return lm.SetConfig(ctx, cfg)
}

func (s *appLimitsService) GetConfig(ctx context.Context, iterationID string) (limits.Config, error) {
	lm, err := s.app.LimitsManager()
	if err != nil {
		return limits.Config{}, err
	}
	return lm.GetConfig(ctx, iterationID)
}

func (s *appLimitsService) Status(ctx context.Context, iterationID string) (limits.Status, error) {
	lm, err := s.app.LimitsManager()
	if err != nil {
		return limits.Status{}, err
	}
	return lm.Status(ctx, iterationID)
}

func (s *appLimitsService) WakeWhenAllowed(ctx context.Context, iterationID string, nextRunnableAt int64, code, reason string) error {
	lm, err := s.app.LimitsManager()
	if err != nil {
		return err
	}
	return lm.WakeWhenAllowed(ctx, iterationID, nextRunnableAt, code, reason)
}

// RunProfileManager returns the singleton runprofile.Manager wired to store, limits, scheduler, planner, and triggers.
func (a *App) RunProfileManager() (*runprofile.Manager, error) {
	if v, ok := a.service("c7b.runprofile"); ok {
		return v.(*runprofile.Manager), nil
	}
	st, err := a.Store()
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	mgr := runprofile.NewManager(runprofile.Dependencies{
		Store:       st,
		Limits:      &appLimitsService{app: a},
		Waker:       &appSchedulerWaker{app: a},
		Planner:     &appPlannerCaller{app: a},
		Triggers:    &pluginLimitsTriggerScheduler{app: a},
		OnCompleted: a.onIterationCompleted,
		OnReport:    a.onIterationWrapUpReport,
		Settled:     a.taskSettled,
		Now:         a.opts.Now,
	})
	return a.setService("c7b.runprofile", mgr).(*runprofile.Manager), nil
}

func (a *App) onIterationCompleted(ctx context.Context, it domain.Iteration, summary runprofile.CompletionSummary) {
	a.postIterationReport(ctx, it, summary, true)
}

func (a *App) onIterationWrapUpReport(ctx context.Context, it domain.Iteration, summary runprofile.CompletionSummary) {
	a.postIterationReport(ctx, it, summary, false)
}

var gatewayCardKeyRe = regexp.MustCompile(`^[a-zA-Z0-9._:/-]{1,128}$`)

// buildSafeCardKey produces a deterministic card key that satisfies the gateway's
// CARD_KEY_RE (^[a-zA-Z0-9._:/-]{1,128}$) and leaves room for the "op-" OperationID prefix.
func buildSafeCardKey(prefix, rawKey string) string {
	const maxCardKeyLen = 124
	candidate := prefix + strings.TrimSpace(rawKey)
	if len(candidate) <= maxCardKeyLen && gatewayCardKeyRe.MatchString(candidate) {
		return candidate
	}
	digest := sha256.Sum256([]byte(candidate))
	safePrefix := prefix
	if !gatewayCardKeyRe.MatchString(safePrefix) {
		safePrefix = "iter:"
	}
	return safePrefix + hex.EncodeToString(digest[:16])
}

func (a *App) postIterationReport(ctx context.Context, it domain.Iteration, summary runprofile.CompletionSummary, completed bool) {
	st, err := a.Store()
	if err != nil {
		return
	}
	if p := a.Plugin(); p != nil && p.HasCapability(gatewayplugin.CapabilityUiCards) {
		candidates := make([]string, 0, 2)
		if mainTopic := st.GetIterationMainTopicID(ctx, it.ID); mainTopic != "" {
			candidates = append(candidates, mainTopic)
		}
		if attemptTopic := st.GetIterationLatestAttemptTopicID(ctx, it.ID); attemptTopic != "" {
			if len(candidates) == 0 || candidates[0] != attemptTopic {
				candidates = append(candidates, attemptTopic)
			}
		}
		locale := a.UILocale()
		en := locale == "en"
		cardSummary := summary
		if en {
			var profile runprofile.RunProfile
			if mgr, mgrErr := a.RunProfileManager(); mgrErr == nil {
				if got, pErr := mgr.GetProfile(ctx, it.ID); pErr == nil {
					profile = got
				}
			}
			cardSummary.NextStep = runprofile.FormatNextStepLocale(cardSummary, profile, locale)
			cardSummary.SummaryText = runprofile.FormatSummaryTextLocale(cardSummary, locale)
		}
		title := strings.TrimSpace(it.Title)
		if title == "" {
			title = it.ID
		}
		opKey := buildSafeCardKey("iter-completed:", it.ID)
		cardTitle := fmt.Sprintf("迭代已完成：%s", title)
		if en {
			cardTitle = fmt.Sprintf("Iteration completed: %s", title)
		}
		tone := gatewayplugin.CardToneSuccess
		if !completed {
			key := strings.TrimSpace(cardSummary.ReportKey)
			if key == "" {
				key = it.ID + ":" + cardSummary.StopReason
			}
			opKey = buildSafeCardKey("iter-report:", key)
			cardTitle = fmt.Sprintf("迭代阶段汇报：%s", title)
			if en {
				cardTitle = fmt.Sprintf("Iteration update: %s", title)
			}
			tone = gatewayplugin.CardToneInfo
			if cardSummary.WaitingHumanCount > 0 || cardSummary.BlockedCount > 0 {
				tone = gatewayplugin.CardToneWarning
			}
		}
		var rows []gatewayplugin.CardRow
		if en {
			rows = []gatewayplugin.CardRow{
				{Label: "Progress", Value: fmt.Sprintf("%d accepted / %d awaiting acceptance / %d blocked (%d total)", cardSummary.SucceededCount, cardSummary.PendingAcceptCount, cardSummary.BlockedCount, cardSummary.TotalTasks)},
				{Label: "Reason", Value: runprofile.StopReasonLabelLocale(cardSummary.StopReason, locale)},
				{Label: "Usage", Value: fmt.Sprintf("%d tokens", cardSummary.Usage.TotalTokens)},
			}
			if cardSummary.WaitingHumanCount > 0 {
				rows = append(rows, gatewayplugin.CardRow{Label: "Needs you", Value: fmt.Sprintf("%d item(s)", cardSummary.WaitingHumanCount)})
			}
			if strings.TrimSpace(cardSummary.NextStep) != "" {
				rows = append(rows, gatewayplugin.CardRow{Label: "Next step", Value: cardSummary.NextStep})
			}
		} else {
			rows = []gatewayplugin.CardRow{
				{Label: "进展", Value: fmt.Sprintf("已收 %d / 待收 %d / 受阻 %d（共 %d）", cardSummary.SucceededCount, cardSummary.PendingAcceptCount, cardSummary.BlockedCount, cardSummary.TotalTasks)},
				{Label: "原因", Value: runprofile.StopReasonLabelLocale(cardSummary.StopReason, "zh-CN")},
				{Label: "用量", Value: fmt.Sprintf("%d tokens", cardSummary.Usage.TotalTokens)},
			}
			if cardSummary.WaitingHumanCount > 0 {
				rows = append(rows, gatewayplugin.CardRow{Label: "待你定", Value: fmt.Sprintf("%d 项", cardSummary.WaitingHumanCount)})
			}
			if strings.TrimSpace(cardSummary.NextStep) != "" {
				rows = append(rows, gatewayplugin.CardRow{Label: "下一步", Value: cardSummary.NextStep})
			}
		}
		if len(candidates) == 0 {
			fmt.Fprintf(a.logger, "[iteration] post report card skipped (iteration=%s cardKey=%s): no target topic\n", it.ID, opKey)
		}
		for _, topicID := range candidates {
			_, postErr := p.PostCard(ctx, gatewayplugin.PostCardParams{
				OperationID: "op-" + opKey,
				TopicID:     topicID,
				CardKey:     opKey,
				Title:       cardTitle,
				Body:        cardSummary.SummaryText,
				Tone:        tone,
				Rows:        rows,
			})
			if postErr == nil {
				break
			}
			fmt.Fprintf(a.logger, "[iteration] post report card failed (iteration=%s topic=%s cardKey=%s): %v\n", it.ID, topicID, opKey, postErr)
		}
	}
	reason := "iteration.completed"
	if !completed {
		reason = "iteration.wrap_up_report"
	}
	latestSeq, _ := st.LatestEventSeq(ctx)
	_, _ = a.PublishUIEvent(ctx, "state.changed", map[string]any{
		"reason":      reason,
		"iterationId": it.ID,
		"stopReason":  summary.StopReason,
		"revision":    a.viewHub().Revision(),
		"latestSeq":   latestSeq,
	})
	if cm, cmErr := a.CollabManager(); cmErr == nil && cm != nil {
		_, _ = cm.EvaluateEvents(ctx, it.ID)
	}
}

func mapC7bError(err error) error {
	switch {
	case errors.Is(err, runprofile.ErrManagerRequired):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), json.RawMessage(`{"reason":"manager_required"}`))
	case errors.Is(err, runprofile.ErrStartValidationFailed):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), json.RawMessage(`{"reason":"start_validation_failed"}`))
	case errors.Is(err, runprofile.ErrIterationTerminated):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), json.RawMessage(`{"reason":"iteration_terminated"}`))
	case errors.Is(err, runprofile.ErrUnknownPreset),
		errors.Is(err, runprofile.ErrInvalidInput),
		errors.Is(err, runprofile.ErrInvalidTransition),
		errors.Is(err, domain.ErrNotFound),
		errors.Is(err, domain.ErrInvalidInput),
		errors.Is(err, limits.ErrInvalidInput):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	default:
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
}

func (a *App) handleProfilePresets(_ context.Context, _ json.RawMessage) (any, error) {
	return map[string]any{"presets": runprofile.ListPresets()}, nil
}

func (a *App) handleProfileApplyPreset(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string                       `json:"iterationId"`
		PresetID    runprofile.PresetID          `json:"presetId"`
		Overrides   *runprofile.ProfileOverrides `json:"overrides,omitempty"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid apply-preset params", nil)
	}
	mgr, err := a.RunProfileManager()
	if err != nil {
		return nil, err
	}
	profile, err := mgr.ApplyPreset(ctx, in.IterationID, in.PresetID, in.Overrides)
	if err != nil {
		return nil, mapC7bError(err)
	}
	a.triggerAutoWake(profile.IterationID, "profile_preset_applied")
	return map[string]any{
		"profile":            profile,
		"managerRequirement": runprofile.ComputeManagerRequirement(profile),
	}, nil
}

func (a *App) handleProfileSet(ctx context.Context, raw json.RawMessage) (any, error) {
	var in runprofile.RunProfile
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid profile set params", nil)
	}
	mgr, err := a.RunProfileManager()
	if err != nil {
		return nil, err
	}
	profile, err := mgr.SetProfile(ctx, in)
	if err != nil {
		return nil, mapC7bError(err)
	}
	a.triggerAutoWake(profile.IterationID, "profile_updated")
	return map[string]any{
		"profile":            profile,
		"managerRequirement": runprofile.ComputeManagerRequirement(profile),
	}, nil
}

func (a *App) handleProfileGet(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid profile get params", nil)
	}
	mgr, err := a.RunProfileManager()
	if err != nil {
		return nil, err
	}
	profile, err := mgr.GetProfile(ctx, in.IterationID)
	if err != nil {
		return nil, mapC7bError(err)
	}
	return map[string]any{
		"profile":            profile,
		"managerRequirement": runprofile.ComputeManagerRequirement(profile),
	}, nil
}

func (a *App) handleProfileValidateStart(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid validate-start params", nil)
	}
	mgr, err := a.RunProfileManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.ValidateBeforeStart(ctx, in.IterationID)
	if err != nil {
		return nil, mapC7bError(err)
	}
	return res, nil
}

func (a *App) handleProfileStart(ctx context.Context, raw json.RawMessage) (any, error) {
	var in runprofile.StartRequest
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid profile start params", nil)
	}
	mgr, err := a.RunProfileManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.StartIteration(ctx, in)
	if err != nil {
		return nil, mapC7bError(err)
	}
	return res, nil
}

func (a *App) handleProfileEvaluate(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
		Reason      string `json:"reason,omitempty"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid profile evaluate params", nil)
	}
	mgr, err := a.RunProfileManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.Evaluate(ctx, in.IterationID, in.Reason)
	if err != nil {
		return nil, mapC7bError(err)
	}
	return res, nil
}

func (a *App) handleProfileNewTask(ctx context.Context, raw json.RawMessage) (any, error) {
	var in runprofile.NewTaskArrivedRequest
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid profile new-task params", nil)
	}
	mgr, err := a.RunProfileManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.HandleNewTaskArrived(ctx, in)
	if err != nil {
		return nil, mapC7bError(err)
	}
	return res, nil
}

func (a *App) handleProfileStatus(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid profile status params", nil)
	}
	mgr, err := a.RunProfileManager()
	if err != nil {
		return nil, err
	}
	snap, err := mgr.Status(ctx, in.IterationID)
	if err != nil {
		return nil, mapC7bError(err)
	}
	return snap, nil
}

func (a *App) handleProfileSummary(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid profile summary params", nil)
	}
	mgr, err := a.RunProfileManager()
	if err != nil {
		return nil, err
	}
	active, history, err := mgr.GetSummaries(ctx, in.IterationID)
	if err != nil {
		return nil, mapC7bError(err)
	}
	return map[string]any{
		"active":  active,
		"history": history,
	}, nil
}

// Compile-time check that scheduler.WakeRequest is referenced cleanly.
var _ = scheduler.WakeRequest{}
