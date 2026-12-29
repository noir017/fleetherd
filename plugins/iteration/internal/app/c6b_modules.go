package app

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/itermemory"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planner"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planreview"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/topicsclient"
)

func init() {
	registerModule("c6b", registerC6bModules)
}

func registerC6bModules(r *Registry, a *App) {
	r.UseCapabilities(
		gatewayplugin.CapabilityTopicsManage,
		gatewayplugin.CapabilitySessionsActions,
		gatewayplugin.CapabilityEventsSubscribe,
	)
	r.Register("iteration.manager.config.set", a.handleManagerConfigSet)
	r.Register("iteration.manager.config.get", a.handleManagerConfigGet)
	r.Register("iteration.manager.topic.ensure", a.handleManagerTopicEnsure)
	r.Register("iteration.manager.plan.trigger", a.handleManagerPlanTrigger)
	r.Register("iteration.manager.plan.apply", a.handleManagerPlanApply)
	r.Register("iteration.manager.goal.check", a.handleManagerGoalCheck)
	r.Register("iteration.manager.explore.trigger", a.handleManagerExploreTrigger)
	r.Register("iteration.manager.explore.reject", a.handleManagerExploreReject)
	r.Register("iteration.manager.usage.get", a.handleManagerUsageGet)
	r.Register("iteration.manager.usage.record", a.handleManagerUsageRecord)
	r.Register("iteration.manager.limit.set", a.handleManagerLimitSet)
	r.Register("iteration.manager.session.reset", a.handleManagerSessionReset)
	r.Register("iteration.manager.status", a.handleManagerStatus)

	r.RegisterSessionAction(planner.ActionProposePlan, a.handleC6bProposePlan)
	r.RegisterSessionAction(planner.ActionAssessGoal, a.handleC6bAssessGoal)
	r.RegisterSessionAction(planner.ActionProposeExploration, a.handleC6bProposeExploration)

	r.RegisterEventSource(
		gatewayplugin.EventSourceGatewayTopics,
		gatewayplugin.CapabilityEventsSubscribe,
		gatewayplugin.CapabilityTopicsManage,
	)
	r.RegisterEventHandler("c6b.manager.topics", gatewayplugin.EventSourceGatewayTopics, OrderEventPrimary+30, a.handleC6bTopicEvent)
}

type pluginPlannerTopicsAdapter struct {
	p *gatewayplugin.Plugin
}

func (c *pluginPlannerTopicsAdapter) EnsureTopic(ctx context.Context, params gatewayplugin.EnsureTopicParams) (gatewayplugin.EnsureTopicResult, error) {
	params.Title = topicsclient.TruncateTitle(params.Title)
	return c.p.EnsureTopic(ctx, params)
}

func (c *pluginPlannerTopicsAdapter) SendTopicMessage(ctx context.Context, params gatewayplugin.SendTopicMessageParams) (gatewayplugin.SendTopicMessageResult, error) {
	return c.p.SendTopicMessage(ctx, params)
}

func (c *pluginPlannerTopicsAdapter) GetTopic(ctx context.Context, params gatewayplugin.GetTopicParams) (gatewayplugin.GetTopicResult, error) {
	return c.p.GetTopic(ctx, params)
}

func (c *pluginPlannerTopicsAdapter) GetTopicTurn(ctx context.Context, params gatewayplugin.GetTopicTurnParams) (gatewayplugin.GetTopicTurnResult, error) {
	return c.p.GetTopicTurn(ctx, params)
}

func (c *pluginPlannerTopicsAdapter) SetTopicTools(ctx context.Context, params gatewayplugin.SetTopicToolsParams) (gatewayplugin.SetTopicToolsResult, error) {
	return c.p.SetTopicTools(ctx, params)
}

func (c *pluginPlannerTopicsAdapter) ResetTopicSession(ctx context.Context, params gatewayplugin.ResetTopicSessionParams) (gatewayplugin.ResetTopicSessionResult, error) {
	return c.p.ResetTopicSession(ctx, params)
}

// PlannerManager returns the singleton planner.Manager wired to this App's store,
// plan review, memory, topics, and scheduler services.
func (a *App) PlannerManager() (*planner.Manager, error) {
	if v, ok := a.service("c6b.planner"); ok {
		return v.(*planner.Manager), nil
	}
	st, err := a.Store()
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	var memMgr *itermemory.Manager
	if mem, memErr := a.MemoryStore(); memErr == nil && mem != nil {
		memMgr = itermemory.NewManager(st, mem)
	}
	var topicsClient planner.TopicsClient
	if p := a.Plugin(); p != nil {
		topicsClient = &pluginPlannerTopicsAdapter{p: p}
	}
	var schedWaker planner.SchedulerWaker
	if sm, smErr := a.SchedulerManager(); smErr == nil && sm != nil {
		schedWaker = sm
	}
	mgr := planner.NewManager(planner.Dependencies{
		Store:        st,
		PlanReview:   planreview.NewManager(st),
		Memory:       memMgr,
		Topics:       topicsClient,
		Scheduler:    schedWaker,
		Availability: scheduler.AgentAvailabilityFunc(a.agentAvailabilityStates),
	})
	return a.setService("c6b.planner", mgr).(*planner.Manager), nil
}

func mapC6bError(err error) error {
	switch {
	case errors.Is(err, domain.ErrNotFound),
		errors.Is(err, domain.ErrInvalidInput),
		errors.Is(err, planner.ErrInvalidInput),
		errors.Is(err, planreview.ErrInvalidPlanInput),
		errors.Is(err, planreview.ErrPlanNotApproved):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	case errors.Is(err, planner.ErrSessionNotBound),
		errors.Is(err, planner.ErrAgentMismatch),
		errors.Is(err, planner.ErrSessionClosed),
		errors.Is(err, planner.ErrLeaseMismatch):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodePermissionDenied, err.Error(), nil)
	case errors.Is(err, planner.ErrTopicsUnavailable),
		errors.Is(err, planner.ErrNoManagerCandidate):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	default:
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
}

func (a *App) handleC6bTopicEvent(ctx context.Context, ev gatewayplugin.PluginEvent) (bool, error) {
	mgr, err := a.PlannerManager()
	if err != nil {
		return false, err
	}
	return mgr.HandleTopicEvent(ctx, ev)
}

func (a *App) handleC6bProposePlan(ctx context.Context, req *gatewayplugin.SessionCallRequest) (any, error) {
	mgr, err := a.PlannerManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.HandleProposePlan(ctx, req.Params, req.Context)
	if err != nil {
		return nil, mapC6bError(err)
	}
	return res, nil
}

func (a *App) handleC6bAssessGoal(ctx context.Context, req *gatewayplugin.SessionCallRequest) (any, error) {
	mgr, err := a.PlannerManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.HandleAssessGoal(ctx, req.Params, req.Context)
	if err != nil {
		return nil, mapC6bError(err)
	}
	if res.GoalAchieved && res.IterationID != "" {
		go func(iterID string) {
			bgCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			if rpMgr, rpErr := a.RunProfileManager(); rpErr == nil {
				_, _ = rpMgr.Evaluate(bgCtx, iterID, "goal_achieved")
			}
		}(res.IterationID)
	}
	return res, nil
}

func (a *App) handleC6bProposeExploration(ctx context.Context, req *gatewayplugin.SessionCallRequest) (any, error) {
	mgr, err := a.PlannerManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.HandleProposeExploration(ctx, req.Params, req.Context)
	if err != nil {
		return nil, mapC6bError(err)
	}
	return res, nil
}

func (a *App) handleManagerConfigSet(ctx context.Context, raw json.RawMessage) (any, error) {
	var in store.ManagerConfig
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid manager config params", nil)
	}
	mgr, err := a.PlannerManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.SaveConfig(ctx, in)
	if err != nil {
		return nil, mapC6bError(err)
	}
	return res, nil
}

func (a *App) handleManagerConfigGet(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	mgr, err := a.PlannerManager()
	if err != nil {
		return nil, err
	}
	cfg, found, err := mgr.GetConfig(ctx, in.IterationID)
	if err != nil {
		return nil, mapC6bError(err)
	}
	return map[string]any{"found": found, "config": cfg}, nil
}

func (a *App) handleManagerTopicEnsure(ctx context.Context, raw json.RawMessage) (any, error) {
	var in planner.EnsureTopicRequest
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid manager topic ensure params", nil)
	}
	mgr, err := a.PlannerManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.EnsurePrimaryTopic(ctx, in)
	if err != nil {
		return nil, mapC6bError(err)
	}
	return res, nil
}

func (a *App) handleManagerPlanTrigger(ctx context.Context, raw json.RawMessage) (any, error) {
	var in planner.TriggerRequest
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid manager plan trigger params", nil)
	}
	mgr, err := a.PlannerManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.TriggerPlan(ctx, in)
	if err != nil {
		return nil, mapC6bError(err)
	}
	return res, nil
}

func (a *App) handleManagerPlanApply(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
		Actor       string `json:"actor,omitempty"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	mgr, err := a.PlannerManager()
	if err != nil {
		return nil, err
	}
	dispatched, err := mgr.ApplyApprovedPlan(ctx, in.IterationID, in.Actor)
	if err != nil {
		return nil, mapC6bError(err)
	}
	return map[string]any{"applied": true, "dispatched": dispatched}, nil
}

func (a *App) handleManagerGoalCheck(ctx context.Context, raw json.RawMessage) (any, error) {
	var in planner.TriggerRequest
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid manager goal check params", nil)
	}
	mgr, err := a.PlannerManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.TriggerGoalCheck(ctx, in)
	if err != nil {
		return nil, mapC6bError(err)
	}
	return res, nil
}

func (a *App) handleManagerExploreTrigger(ctx context.Context, raw json.RawMessage) (any, error) {
	var in planner.TriggerRequest
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid manager explore trigger params", nil)
	}
	mgr, err := a.PlannerManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.TriggerExplore(ctx, in)
	if err != nil {
		return nil, mapC6bError(err)
	}
	return res, nil
}

func (a *App) handleManagerExploreReject(ctx context.Context, raw json.RawMessage) (any, error) {
	var in planner.RejectExploreInput
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid manager explore reject params", nil)
	}
	mgr, err := a.PlannerManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.RecordExplorationRejection(ctx, in)
	if err != nil {
		return nil, mapC6bError(err)
	}
	return res, nil
}

func (a *App) handleManagerUsageGet(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	mgr, err := a.PlannerManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.GetManagerUsage(ctx, in.IterationID)
	if err != nil {
		return nil, mapC6bError(err)
	}
	return res, nil
}

func (a *App) handleManagerUsageRecord(ctx context.Context, raw json.RawMessage) (any, error) {
	var in planner.RecordUsageInput
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid manager usage record params", nil)
	}
	mgr, err := a.PlannerManager()
	if err != nil {
		return nil, err
	}
	replayed, status, err := mgr.RecordManagerUsage(ctx, in)
	if err != nil {
		return nil, mapC6bError(err)
	}
	return map[string]any{"replayed": replayed, "usage": status}, nil
}

func (a *App) handleManagerLimitSet(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID            string `json:"iterationId"`
		ManagerDailyTokenLimit int64  `json:"managerDailyTokenLimit"`
		Actor                  string `json:"actor,omitempty"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	mgr, err := a.PlannerManager()
	if err != nil {
		return nil, err
	}
	it, err := mgr.SetManagerDailyTokenLimit(ctx, in.IterationID, in.ManagerDailyTokenLimit, in.Actor)
	if err != nil {
		return nil, mapC6bError(err)
	}
	a.triggerAutoWake(it.ID, "manager_limit_set")
	return it, nil
}

func (a *App) handleManagerSessionReset(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
		Reason      string `json:"reason,omitempty"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	mgr, err := a.PlannerManager()
	if err != nil {
		return nil, err
	}
	sess, err := mgr.ResetSession(ctx, in.IterationID, in.Reason)
	if err != nil {
		return nil, mapC6bError(err)
	}
	return sess, nil
}

func (a *App) handleManagerStatus(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	mgr, err := a.PlannerManager()
	if err != nil {
		return nil, err
	}
	st, err := mgr.GetStatus(ctx, in.IterationID)
	if err != nil {
		return nil, mapC6bError(err)
	}
	return st, nil
}
