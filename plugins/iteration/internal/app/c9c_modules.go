package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/itermemory"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planreview"
	"github.com/noir017/fleetherd/plugins/iteration/internal/retrospective"
	"github.com/noir017/fleetherd/plugins/iteration/internal/topicsclient"
)

func init() {
	registerModule("c9c", registerC9cModules)
	registerSweep("c9c.retrospective", OrderSweepDispatch+50, sweepRetrospective)
}

func sweepRetrospective(ctx context.Context, a *App, it domain.Iteration) error {
	if _, err := a.TopicsClient(); err != nil {
		return nil
	}
	mgr, err := a.RetrospectiveManager()
	if err != nil {
		return err
	}
	cfg, _, err := mgr.GetConfig(ctx, it.ID)
	if err != nil || !cfg.Enabled {
		return err
	}
	_, err = mgr.Evaluate(ctx, retrospective.TriggerRequest{
		IterationID: it.ID,
		TriggerKind: "auto",
	})
	return err
}

func registerC9cModules(r *Registry, a *App) {
	r.UseCapabilities(
		gatewayplugin.CapabilityEventsSubscribe,
		gatewayplugin.CapabilityGrantsScope,
		gatewayplugin.CapabilitySessionsActions,
		gatewayplugin.CapabilityTopicsManage,
		gatewayplugin.CapabilityTriggersManage,
	)

	r.Register("iteration.retrospective.config.get", a.handleRetrospectiveConfigGet)
	r.Register("iteration.retrospective.config.set", a.handleRetrospectiveConfigSet)
	r.Register("iteration.retrospective.evaluate", a.handleRetrospectiveEvaluate)
	r.Register("iteration.retrospective.get", a.handleRetrospectiveGet)
	r.Register("iteration.retrospective.latest", a.handleRetrospectiveLatest)
	r.Register("iteration.retrospective.list", a.handleRetrospectiveList)
	r.Register("iteration.retrospective.plan.apply", a.handleRetrospectivePlanApply)
	r.Register("iteration.retrospective.reconcile", a.handleRetrospectiveReconcile)
	r.Register("iteration.retrospective.status", a.handleRetrospectiveStatus)
	r.Register("iteration.retrospective.trigger", a.handleRetrospectiveTrigger)

	r.RegisterSessionAction(retrospective.ActionSubmitRetrospective, a.detachedAction(a.handleC9cSubmitRetrospective))

	r.RegisterEventSource(
		gatewayplugin.EventSourceGatewayTopics,
		gatewayplugin.CapabilityEventsSubscribe,
		gatewayplugin.CapabilityTopicsManage,
	)
	r.RegisterEventSource(
		gatewayplugin.TriggersEventSource,
		gatewayplugin.CapabilityEventsSubscribe,
		gatewayplugin.CapabilityTriggersManage,
	)
	r.RegisterEventHandler("c9c.retrospective.topics", gatewayplugin.EventSourceGatewayTopics, OrderEventPrimary+40, a.handleC9cTopicEvent)
	r.RegisterEventHandler("c9c.retrospective.triggers", gatewayplugin.TriggersEventSource, OrderEventPrimary+20, a.handleC9cTriggerEvent)

	r.RegisterGapHandler("c9c.retrospective.reconcile", OrderStartupReconcile+40, a.reconcileC9c)
	r.RegisterStartup("c9c.retrospective.reconcile", OrderStartupReconcile+40, func(ctx context.Context, _ *gatewayplugin.Plugin) error {
		return a.reconcileC9c(ctx)
	})
}

type pluginRetroTopicsAdapter struct {
	p *gatewayplugin.Plugin
}

func (c *pluginRetroTopicsAdapter) OpenWorkSession(ctx context.Context, params gatewayplugin.OpenWorkSessionParams) (gatewayplugin.OpenWorkSessionResult, error) {
	params.Title = topicsclient.TruncateTitle(params.Title)
	return c.p.OpenWorkSession(ctx, params)
}

func (c *pluginRetroTopicsAdapter) GetTopic(ctx context.Context, params gatewayplugin.GetTopicParams) (gatewayplugin.GetTopicResult, error) {
	return c.p.GetTopic(ctx, params)
}

func (c *pluginRetroTopicsAdapter) GetTopicTurn(ctx context.Context, params gatewayplugin.GetTopicTurnParams) (gatewayplugin.GetTopicTurnResult, error) {
	return c.p.GetTopicTurn(ctx, params)
}

func (c *pluginRetroTopicsAdapter) SetTopicTools(ctx context.Context, params gatewayplugin.SetTopicToolsParams) (gatewayplugin.SetTopicToolsResult, error) {
	return c.p.SetTopicTools(ctx, params)
}

type pluginRetroTriggersAdapter struct {
	app *App
}

func (s *pluginRetroTriggersAdapter) ScheduleInterval(ctx context.Context, key string, at time.Time, payload map[string]any) error {
	p := s.app.Plugin()
	if p == nil || !p.HasCapability(gatewayplugin.CapabilityTriggersManage) {
		return nil
	}
	_, err := p.UpsertTrigger(ctx, gatewayplugin.UpsertTriggerParams{
		OperationID: fmt.Sprintf("op-retro-trigger:%s:%d", key, at.UnixMilli()),
		Key:         key,
		At:          at.UTC().Format(time.RFC3339),
		Payload:     payload,
	})
	return err
}

func (s *pluginRetroTriggersAdapter) CancelInterval(ctx context.Context, key string) error {
	p := s.app.Plugin()
	if p == nil || !p.HasCapability(gatewayplugin.CapabilityTriggersManage) {
		return nil
	}
	_, err := p.DeleteTrigger(ctx, gatewayplugin.MutateTriggerParams{
		OperationID: fmt.Sprintf("op-retro-trigger-del:%s", key),
		Key:         key,
	})
	return err
}

// RetrospectiveManager returns the singleton retrospective.Manager wired to this App's services.
func (a *App) RetrospectiveManager() (*retrospective.Manager, error) {
	if v, ok := a.service("c9c.retrospective"); ok {
		return v.(*retrospective.Manager), nil
	}
	st, err := a.Store()
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	var memMgr *itermemory.Manager
	if mem, memErr := a.MemoryStore(); memErr == nil && mem != nil {
		memMgr = itermemory.NewManager(st, mem)
	}
	var topicsClient retrospective.TopicsClient
	if p := a.Plugin(); p != nil {
		topicsClient = &pluginRetroTopicsAdapter{p: p}
	}
	mgr := retrospective.NewManager(retrospective.Dependencies{
		Store:        st,
		PlanReview:   planreview.NewManager(st),
		Memory:       memMgr,
		Topics:       topicsClient,
		Triggers:     &pluginRetroTriggersAdapter{app: a},
		Scheduler:    nudgeWaker{a},
		Availability: retrospective.AvailabilityFunc(a.agentAvailabilityStates),
	})
	return a.setService("c9c.retrospective", mgr).(*retrospective.Manager), nil
}

func mapC9cError(err error) error {
	switch {
	case errors.Is(err, domain.ErrNotFound),
		errors.Is(err, domain.ErrInvalidInput),
		errors.Is(err, retrospective.ErrInvalidInput),
		errors.Is(err, retrospective.ErrPlanNotPending),
		errors.Is(err, planreview.ErrInvalidPlanInput),
		errors.Is(err, planreview.ErrPlanNotApproved):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	case errors.Is(err, retrospective.ErrSessionNotBound),
		errors.Is(err, retrospective.ErrAgentMismatch),
		errors.Is(err, retrospective.ErrRunAlreadyClosed):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodePermissionDenied, err.Error(), nil)
	default:
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
}

func (a *App) reconcileC9c(ctx context.Context) error {
	mgr, err := a.RetrospectiveManager()
	if err != nil {
		return err
	}
	_, err = mgr.Reconcile(ctx)
	return err
}

// triggerRetrospectiveEvaluate asynchronously evaluates retrospective triggers (completed_count,
// anomaly_burst) without blocking the caller's RPC or event handler.
func (a *App) triggerRetrospectiveEvaluate(iterationID, triggerKind string) {
	iterID := strings.TrimSpace(iterationID)
	if iterID == "" || a.Plugin() == nil {
		return
	}
	a.background().do("retro:"+iterID, func(ctx context.Context) {
		evalCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
		defer cancel()
		mgr, err := a.RetrospectiveManager()
		if err != nil {
			return
		}
		if _, err := mgr.Evaluate(evalCtx, retrospective.TriggerRequest{
			IterationID: iterID,
			TriggerKind: triggerKind,
		}); err != nil && evalCtx.Err() == nil {
			_, _ = fmt.Fprintf(a.logger, "[iteration] retrospective evaluate (%s, kind=%s) failed: %v\n", iterID, triggerKind, err)
		}
	})
}

func (a *App) handleC9cTopicEvent(ctx context.Context, ev gatewayplugin.PluginEvent) (bool, error) {
	mgr, err := a.RetrospectiveManager()
	if err != nil {
		return false, err
	}
	return mgr.HandleTopicEvent(ctx, ev)
}

func (a *App) handleC9cTriggerEvent(ctx context.Context, ev gatewayplugin.PluginEvent) (bool, error) {
	mgr, err := a.RetrospectiveManager()
	if err != nil {
		return false, err
	}
	return mgr.HandleTriggerEvent(ctx, ev)
}

func (a *App) handleC9cSubmitRetrospective(ctx context.Context, req *gatewayplugin.SessionCallRequest) (any, error) {
	mgr, err := a.RetrospectiveManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.HandleSubmitRetrospective(ctx, req.Params, req.Context)
	if err != nil {
		return nil, mapC9cError(err)
	}
	return res, nil
}

func (a *App) handleRetrospectiveConfigSet(ctx context.Context, params json.RawMessage) (any, error) {
	var in retrospective.ConfigInput
	if err := json.Unmarshal(params, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	}
	mgr, err := a.RetrospectiveManager()
	if err != nil {
		return nil, err
	}
	cfg, err := mgr.SaveConfig(ctx, in)
	if err != nil {
		return nil, mapC9cError(err)
	}
	return map[string]any{"config": cfg}, nil
}

func (a *App) handleRetrospectiveConfigGet(ctx context.Context, params json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
	}
	if err := json.Unmarshal(params, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	}
	mgr, err := a.RetrospectiveManager()
	if err != nil {
		return nil, err
	}
	cfg, found, err := mgr.GetConfig(ctx, in.IterationID)
	if err != nil {
		return nil, mapC9cError(err)
	}
	return map[string]any{"config": cfg, "configured": found}, nil
}

func (a *App) handleRetrospectiveEvaluate(ctx context.Context, params json.RawMessage) (any, error) {
	var in retrospective.TriggerRequest
	if err := json.Unmarshal(params, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	}
	mgr, err := a.RetrospectiveManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.Evaluate(ctx, in)
	if err != nil {
		return nil, mapC9cError(err)
	}
	return res, nil
}

func (a *App) handleRetrospectiveTrigger(ctx context.Context, params json.RawMessage) (any, error) {
	var in retrospective.TriggerRequest
	if err := json.Unmarshal(params, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	}
	if in.TriggerKind == "" {
		in.TriggerKind = retrospective.ReasonHuman
	}
	mgr, err := a.RetrospectiveManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.Trigger(ctx, in)
	if err != nil {
		return nil, mapC9cError(err)
	}
	return res, nil
}

func (a *App) handleRetrospectiveStatus(ctx context.Context, params json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
	}
	if err := json.Unmarshal(params, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	}
	mgr, err := a.RetrospectiveManager()
	if err != nil {
		return nil, err
	}
	view, err := mgr.GetStatus(ctx, in.IterationID)
	if err != nil {
		return nil, mapC9cError(err)
	}
	return view, nil
}

func (a *App) handleRetrospectiveList(ctx context.Context, params json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
		Limit       int    `json:"limit"`
	}
	if err := json.Unmarshal(params, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	}
	mgr, err := a.RetrospectiveManager()
	if err != nil {
		return nil, err
	}
	runs, err := mgr.ListRuns(ctx, in.IterationID, in.Limit)
	if err != nil {
		return nil, mapC9cError(err)
	}
	return map[string]any{"runs": runs}, nil
}

func (a *App) handleRetrospectiveGet(ctx context.Context, params json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
		RunNo       int    `json:"runNo"`
	}
	if err := json.Unmarshal(params, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	}
	mgr, err := a.RetrospectiveManager()
	if err != nil {
		return nil, err
	}
	run, err := mgr.GetRun(ctx, in.IterationID, in.RunNo)
	if err != nil {
		return nil, mapC9cError(err)
	}
	return map[string]any{"run": run}, nil
}

func (a *App) handleRetrospectiveLatest(ctx context.Context, params json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
	}
	if err := json.Unmarshal(params, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	}
	mgr, err := a.RetrospectiveManager()
	if err != nil {
		return nil, err
	}
	run, err := mgr.GetLatestReport(ctx, in.IterationID)
	if err != nil {
		return nil, mapC9cError(err)
	}
	return map[string]any{"run": run}, nil
}

func (a *App) handleRetrospectivePlanApply(ctx context.Context, params json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
		RunNo       int    `json:"runNo"`
		Actor       string `json:"actor"`
	}
	if err := json.Unmarshal(params, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	}
	mgr, err := a.RetrospectiveManager()
	if err != nil {
		return nil, err
	}
	run, err := mgr.ApplyApprovedPlan(ctx, in.IterationID, in.RunNo, in.Actor)
	if err != nil {
		return nil, mapC9cError(err)
	}
	return map[string]any{"run": run}, nil
}

func (a *App) handleRetrospectiveReconcile(ctx context.Context, _ json.RawMessage) (any, error) {
	mgr, err := a.RetrospectiveManager()
	if err != nil {
		return nil, err
	}
	rep, err := mgr.Reconcile(ctx)
	if err != nil {
		return nil, mapC9cError(err)
	}
	return rep, nil
}
