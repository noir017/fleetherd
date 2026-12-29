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
	"github.com/noir017/fleetherd/plugins/iteration/internal/limits"
	"github.com/noir017/fleetherd/plugins/iteration/internal/recovery"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/topicsclient"
)

func init() {
	registerModule("c7a", registerC7aModules)
}

func registerC7aModules(r *Registry, a *App) {
	r.UseCapabilities(
		gatewayplugin.CapabilityAgentsHealth,
		gatewayplugin.CapabilityEventsSubscribe,
		gatewayplugin.CapabilityTriggersManage,
		gatewayplugin.CapabilityTopicsManage,
	)
	r.Register("iteration.limits.set", a.handleLimitsSet)
	r.Register("iteration.limits.get", a.handleLimitsGet)
	r.Register("iteration.limits.status", a.handleLimitsStatus)
	r.Register("iteration.limits.usage.record", a.handleLimitsUsageRecord)
	r.Register("iteration.limits.usage.bind-topic", a.handleLimitsUsageBindTopic)
	r.Register("iteration.limits.check-manager", a.handleLimitsCheckManager)

	r.RegisterEventSource(
		gatewayplugin.EventSourceGatewayAgents,
		gatewayplugin.CapabilityEventsSubscribe,
		gatewayplugin.CapabilityAgentsHealth,
	)
	r.RegisterEventHandler("c7a.limits.agents", gatewayplugin.EventSourceGatewayAgents, OrderEventPrimary, a.handleC7aAgentEvent)
	// First of all: every turn of every role is entered here and nowhere else, and the others read the sum.
	r.RegisterEventHandler("c7a.limits.topics", gatewayplugin.EventSourceGatewayTopics, OrderEventPrimary-40, a.handleC7aTopicEvent)
	r.RegisterEventHandler("c7a.limits.triggers", gatewayplugin.TriggersEventSource, OrderEventPrimary+10, a.handleC7aTriggerEvent)

	r.RegisterStartup("c7a.limits.register-gates", OrderStartupReconcile+50, a.startupC7aLimits)
}

func (a *App) startupC7aLimits(ctx context.Context, _ *gatewayplugin.Plugin) error {
	limMgr, err := a.LimitsManager()
	if err != nil {
		return err
	}
	if schedMgr, schedErr := a.SchedulerManager(); schedErr == nil {
		schedMgr.RegisterGate(limMgr.DispatchGate())
	}
	return limMgr.ReconcileTriggers(ctx)
}

type pluginHealthProvider struct {
	app *App
}

func (h *pluginHealthProvider) GetAgentsHealth(ctx context.Context, agentIDs []string) ([]gatewayplugin.AgentHealthRecord, error) {
	p := h.app.Plugin()
	if p == nil || !p.HasCapability(gatewayplugin.CapabilityAgentsHealth) {
		return nil, nil
	}
	res, err := p.GetAgentsHealth(ctx, gatewayplugin.GetAgentsHealthParams{AgentIDs: agentIDs})
	if err != nil {
		return nil, err
	}
	return res.Agents, nil
}

type pluginLimitsTriggerScheduler struct {
	app *App
}

func (s *pluginLimitsTriggerScheduler) ScheduleResume(ctx context.Context, key string, at time.Time, payload map[string]any) error {
	p := s.app.Plugin()
	if p == nil || !p.HasCapability(gatewayplugin.CapabilityTriggersManage) {
		return nil
	}
	_, err := p.UpsertTrigger(ctx, gatewayplugin.UpsertTriggerParams{
		OperationID: fmt.Sprintf("op-limits-trigger:%s:%d", key, at.UnixMilli()),
		Key:         key,
		At:          at.UTC().Format(time.RFC3339),
		Payload:     payload,
	})
	return err
}

func (s *pluginLimitsTriggerScheduler) CancelResume(ctx context.Context, key string) error {
	p := s.app.Plugin()
	if p == nil || !p.HasCapability(gatewayplugin.CapabilityTriggersManage) {
		return nil
	}
	_, err := p.DeleteTrigger(ctx, gatewayplugin.MutateTriggerParams{
		OperationID: fmt.Sprintf("op-limits-trigger-del:%s", key),
		Key:         key,
	})
	return err
}

type appSchedulerWaker struct {
	app *App
}

func (w *appSchedulerWaker) Wake(ctx context.Context, req scheduler.WakeRequest) (scheduler.WakeResult, error) {
	schedMgr, err := w.app.SchedulerManager()
	if err != nil {
		return scheduler.WakeResult{}, err
	}
	return schedMgr.Wake(ctx, req)
}

type appRecoveryHooks struct {
	app *App
}

func (h *appRecoveryHooks) RecordAgentHealth(ctx context.Context, obs recovery.HealthObservation) (store.AgentHealthRecord, error) {
	recMgr, err := h.app.RecoveryManager()
	if err != nil {
		return store.AgentHealthRecord{}, err
	}
	return recMgr.RecordAgentHealth(ctx, obs)
}

func (h *appRecoveryHooks) TickRecovery(ctx context.Context, iterationID string, approvedAgents map[string]struct{}) (*recovery.RecoveryTickResult, error) {
	recMgr, err := h.app.RecoveryManager()
	if err != nil {
		return nil, err
	}
	return recMgr.TickRecovery(ctx, iterationID, approvedAgents)
}

type appLimitsHealthProbe struct {
	app *App
}

func (p *appLimitsHealthProbe) CheckAgent(ctx context.Context, agentID string) (recovery.HealthObservation, bool, error) {
	limMgr, err := p.app.LimitsManager()
	if err != nil {
		return recovery.HealthObservation{}, false, nil
	}
	return limMgr.CheckAgent(ctx, agentID)
}

// LimitsManager returns the singleton limits.Manager wired to this App's store, gateway health,
// trigger scheduler, and scheduler waker, and ensures its DispatchGate is registered.
func (a *App) LimitsManager() (*limits.Manager, error) {
	if v, ok := a.service("c7a.limits"); ok {
		return v.(*limits.Manager), nil
	}
	st, err := a.Store()
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	mgr := limits.NewManager(limits.Dependencies{
		Store:    st,
		Health:   &pluginHealthProvider{app: a},
		Triggers: &pluginLimitsTriggerScheduler{app: a},
		Waker:    nudgeWaker{a},
		Recovery: &appRecoveryHooks{app: a},
		Now:      a.opts.Now,
	})
	stored := a.setService("c7a.limits", mgr).(*limits.Manager)
	if schedMgr, schedErr := a.SchedulerManager(); schedErr == nil {
		schedMgr.RegisterGate(stored.DispatchGate())
	}
	return stored, nil
}

func (a *App) handleC7aAgentEvent(ctx context.Context, ev gatewayplugin.PluginEvent) (bool, error) {
	mgr, err := a.LimitsManager()
	if err != nil {
		return false, err
	}
	return mgr.HandleAgentHealthEvent(ctx, ev)
}

func (a *App) handleC7aTopicEvent(ctx context.Context, ev gatewayplugin.PluginEvent) (bool, error) {
	turn, ok := topicsclient.EndedTurn(ev)
	if !ok {
		return false, nil
	}
	mgr, err := a.LimitsManager()
	if err != nil {
		return false, err
	}
	return mgr.HandleTopicTurnEnded(ctx, turn)
}

func (a *App) countTurn(ctx context.Context, turn gatewayplugin.TopicTurnRecord) {
	mgr, err := a.LimitsManager()
	if err == nil {
		_, err = mgr.HandleTopicTurnEnded(ctx, turn)
	}
	a.logSweepError("usage", err)
}

func (a *App) handleC7aTriggerEvent(ctx context.Context, ev gatewayplugin.PluginEvent) (bool, error) {
	if ev.Type != gatewayplugin.TriggerEventFired {
		return false, nil
	}
	var data gatewayplugin.TriggerFiredEventData
	if err := json.Unmarshal(ev.Data, &data); err != nil {
		return false, nil
	}
	if !strings.HasPrefix(data.Key, limits.ResumeTriggerPrefix) {
		return false, nil
	}
	mgr, err := a.LimitsManager()
	if err != nil {
		return false, err
	}
	return mgr.HandleTriggerFired(ctx, data)
}

func mapC7aError(err error) error {
	switch {
	case errors.Is(err, domain.ErrNotFound),
		errors.Is(err, domain.ErrInvalidInput),
		errors.Is(err, limits.ErrInvalidInput):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	default:
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
}

func (a *App) handleLimitsSet(ctx context.Context, raw json.RawMessage) (any, error) {
	var in limits.Config
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid limits config params", nil)
	}
	mgr, err := a.LimitsManager()
	if err != nil {
		return nil, err
	}
	cfg, err := mgr.SetConfig(ctx, in)
	if err != nil {
		return nil, mapC7aError(err)
	}
	a.triggerAutoWake(cfg.IterationID, "limits_updated")
	return map[string]any{"config": cfg}, nil
}

func (a *App) handleLimitsGet(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid limits get params", nil)
	}
	mgr, err := a.LimitsManager()
	if err != nil {
		return nil, err
	}
	cfg, err := mgr.GetConfig(ctx, in.IterationID)
	if err != nil {
		return nil, mapC7aError(err)
	}
	return map[string]any{"config": cfg}, nil
}

func (a *App) handleLimitsStatus(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid limits status params", nil)
	}
	mgr, err := a.LimitsManager()
	if err != nil {
		return nil, err
	}
	st, err := mgr.Status(ctx, in.IterationID)
	if err != nil {
		return nil, mapC7aError(err)
	}
	return map[string]any{"status": st}, nil
}

func (a *App) handleLimitsUsageRecord(ctx context.Context, raw json.RawMessage) (any, error) {
	var in limits.TurnUsageInput
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid usage record params", nil)
	}
	mgr, err := a.LimitsManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.RecordTurnUsage(ctx, in)
	if err != nil {
		return nil, mapC7aError(err)
	}
	return res, nil
}

func (a *App) handleLimitsUsageBindTopic(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		TopicID     string            `json:"topicId"`
		IterationID string            `json:"iterationId"`
		Scope       domain.UsageScope `json:"scope"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid bind-topic params", nil)
	}
	mgr, err := a.LimitsManager()
	if err != nil {
		return nil, err
	}
	if err := mgr.BindUsageTopic(ctx, in.TopicID, in.IterationID, in.Scope); err != nil {
		return nil, mapC7aError(err)
	}
	return map[string]any{"ok": true}, nil
}

func (a *App) handleLimitsCheckManager(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid check-manager params", nil)
	}
	mgr, err := a.LimitsManager()
	if err != nil {
		return nil, err
	}
	dec, err := mgr.CheckManagerBudget(ctx, in.IterationID)
	if err != nil {
		return nil, mapC7aError(err)
	}
	return dec, nil
}
