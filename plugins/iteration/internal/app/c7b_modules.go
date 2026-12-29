package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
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

// reportMergedBack corrects the report of an iteration that was done before all of it was in the target branch.
func (a *App) reportMergedBack(ctx context.Context, iterationID string) {
	st, err := a.Store()
	if err != nil {
		return
	}
	it, err := st.GetIteration(ctx, iterationID)
	if err != nil || it.Status != domain.IterationCompleted {
		return
	}
	if rec, ok, err := st.GetActiveCompletionSummary(ctx, iterationID); err == nil && ok {
		_, sum := runprofile.AsOfNow(rec, nil)
		a.postReport(ctx, it, *sum, true, fmt.Sprintf(":back:%d", sum.CompletedAt))
	}
}

func (a *App) postIterationReport(ctx context.Context, it domain.Iteration, summary runprofile.CompletionSummary, completed bool) {
	again := ""
	if summary.FallbackBranch != "" {
		again = fmt.Sprintf(":held:%d", summary.CompletedAt)
	}
	a.postReport(ctx, it, summary, completed, again)
}

// postReport puts the report into the main topic. again tells one operation from another when the same card says
// something else now.
func (a *App) postReport(ctx context.Context, it domain.Iteration, summary runprofile.CompletionSummary, completed bool, again string) {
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
		title := strings.TrimSpace(it.Title)
		if title == "" {
			title = it.ID
		}
		opKey := "iter-completed:" + it.ID
		cardTitle := fmt.Sprintf("迭代已完成：%s", title)
		tone := gatewayplugin.CardToneSuccess
		if !completed {
			key := strings.TrimSpace(summary.ReportKey)
			if key == "" {
				key = it.ID + ":" + summary.StopReason
			}
			opKey = "iter-report:" + key
			cardTitle = fmt.Sprintf("迭代阶段汇报：%s", title)
			tone = gatewayplugin.CardToneInfo
			if summary.WaitingHumanCount > 0 || summary.BlockedCount > 0 {
				tone = gatewayplugin.CardToneWarning
			}
		}
		if summary.FallbackBranch != "" {
			tone = gatewayplugin.CardToneWarning
		}
		rows := []gatewayplugin.CardRow{
			{Label: "进展", Value: fmt.Sprintf("已收 %d / 待收 %d / 受阻 %d（共 %d）", summary.SucceededCount, summary.PendingAcceptCount, summary.BlockedCount, summary.TotalTasks)},
			{Label: "原因", Value: runprofile.StopReasonLabel(summary.StopReason)},
			{Label: "用量", Value: fmt.Sprintf("%d tokens", summary.Usage.TotalTokens)},
		}
		if summary.WaitingHumanCount > 0 {
			rows = append(rows, gatewayplugin.CardRow{Label: "待你定", Value: fmt.Sprintf("%d 项", summary.WaitingHumanCount)})
		}
		if strings.TrimSpace(summary.NextStep) != "" {
			rows = append(rows, gatewayplugin.CardRow{Label: "下一步", Value: summary.NextStep})
		}
		for _, topicID := range candidates {
			_, postErr := p.PostCard(ctx, gatewayplugin.PostCardParams{
				OperationID: "op-" + opKey + again,
				TopicID:     topicID,
				CardKey:     opKey,
				Title:       cardTitle,
				Body:        summary.SummaryText,
				Tone:        tone,
				Rows:        rows,
			})
			if postErr == nil {
				break
			}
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
