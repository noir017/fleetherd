package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/collab"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planreview"
	"github.com/noir017/fleetherd/plugins/iteration/internal/runprofile"
	"github.com/noir017/fleetherd/plugins/iteration/internal/sources"
)

func init() {
	registerModule("c6a", registerC6aModules)
}

func registerC6aModules(r *Registry, a *App) {
	r.UseCapabilities(
		gatewayplugin.CapabilityTriggersManage,
		gatewayplugin.CapabilityServicesProvide,
		gatewayplugin.CapabilitySessionsActions,
		gatewayplugin.CapabilityEventsSubscribe,
	)
	// I13: Schedule source management & gateway trigger event delivery.
	r.Register("iteration.schedule.upsert", a.handleScheduleUpsert)
	r.Register("iteration.schedule.get", a.handleScheduleGet)
	r.Register("iteration.schedule.list", a.handleScheduleList)
	r.Register("iteration.schedule.pause", a.handleSchedulePause)
	r.Register("iteration.schedule.resume", a.handleScheduleResume)
	r.Register("iteration.schedule.delete", a.handleScheduleDelete)
	r.Register("iteration.schedule.fire", a.handleScheduleFire)
	r.Register("iteration.schedule.occurrences", a.handleScheduleOccurrences)

	// I14: External agent & plugin delivery + authorization management.
	r.Register("iteration.external.grant", a.handleExternalGrant)
	r.Register("iteration.external.revoke", a.handleExternalRevoke)
	r.Register("iteration.external.list", a.handleExternalList)
	r.Register("iteration.external.submit", a.handleExternalSubmit)
	r.Register("iteration.external.deliveries", a.handleExternalDeliveries)
	r.Register(gatewayplugin.MethodServicesInvoke, a.handleServiceInvoke)
	r.RegisterSessionAction(sources.SessionActionTasksSubmit, a.detachedAction(a.handleC6aSessionCall))
	r.RegisterEventSource(
		gatewayplugin.TriggersEventSource,
		gatewayplugin.CapabilityEventsSubscribe,
		gatewayplugin.CapabilityTriggersManage,
	)
	r.RegisterEventHandler("c6a.schedule.triggers", gatewayplugin.TriggersEventSource, OrderEventFallback, a.handleC6aTriggerEvent)
}

func (a *App) handleC6aTriggerEvent(ctx context.Context, ev gatewayplugin.PluginEvent) (bool, error) {
	if ev.Type != gatewayplugin.TriggerEventFired {
		return false, nil
	}
	var data gatewayplugin.TriggerFiredEventData
	if err := json.Unmarshal(ev.Data, &data); err != nil {
		return false, nil
	}
	if strings.HasPrefix(data.Key, "recovery:") {
		return false, nil
	}
	schedMgr, err := a.scheduleManager()
	if err != nil {
		return false, err
	}
	res, err := schedMgr.HandleTriggerFired(ctx, data)
	if err != nil {
		return false, nil
	}
	a.afterScheduleTriggerFired(ctx, res)
	a.nudgeAll() // whatever it brought, a sleeping iteration included
	return true, nil
}

func (a *App) afterScheduleTriggerFired(ctx context.Context, res sources.TriggerFireResult) {
	if res.IterationID == "" || res.Deduplicated || res.SkippedInactive || res.SkippedOverlap || res.Coalesced {
		return
	}
	if res.Outcome == "enqueued" || res.Woken {
		taskID := ""
		if res.Task != nil {
			taskID = res.Task.ID
		}
		if profMgr, err := a.RunProfileManager(); err == nil {
			_, _ = profMgr.HandleNewTaskArrived(ctx, runprofile.NewTaskArrivedRequest{
				IterationID: res.IterationID,
				Source:      domain.SourceSchedule,
				TaskID:      taskID,
				Actor:       sources.ScheduleOriginator(res.RuleID),
				Reason:      "schedule_trigger:" + res.RuleID,
			})
		}
	}
	if res.Dispatchable || res.Woken {
		a.triggerAutoWake(res.IterationID, "schedule_trigger")
	}
}

func mapC6aError(err error) error {
	switch {
	case errors.Is(err, domain.ErrNotFound),
		errors.Is(err, domain.ErrInvalidInput),
		errors.Is(err, sources.ErrInvalidSourceInput):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	case errors.Is(err, sources.ErrUnauthorizedCaller),
		errors.Is(err, sources.ErrImpersonation),
		errors.Is(err, sources.ErrScopeViolation),
		errors.Is(err, sources.ErrHumanActorRequired):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodePermissionDenied, err.Error(), nil)
	default:
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
}

func (a *App) scheduleManager() (*sources.ScheduleManager, error) {
	st, err := a.Store()
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	var tc sources.TriggerClient
	if p := a.Plugin(); p != nil && p.HasCapability(gatewayplugin.CapabilityTriggersManage) {
		tc = p
	}
	return sources.NewScheduleManager(st, planreview.NewManager(st), tc), nil
}

func (a *App) externalManager() (*sources.ExternalManager, error) {
	st, err := a.Store()
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	var pub sources.ServiceEventPublisher
	if p := a.Plugin(); p != nil && p.HasCapability("services.provide") {
		pub = p
	}
	return sources.NewExternalManager(st, planreview.NewManager(st), pub), nil
}

func (a *App) handleScheduleUpsert(ctx context.Context, raw json.RawMessage) (any, error) {
	var in sources.UpsertScheduleRuleInput
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid schedule upsert params", nil)
	}
	mgr, err := a.scheduleManager()
	if err != nil {
		return nil, err
	}
	rule, created, err := mgr.UpsertRule(ctx, in)
	if err != nil {
		return nil, mapC6aError(err)
	}
	return map[string]any{"rule": rule, "created": created}, nil
}

func (a *App) handleScheduleGet(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
		ID          string `json:"id"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" || in.ID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId and id are required", nil)
	}
	mgr, err := a.scheduleManager()
	if err != nil {
		return nil, err
	}
	rule, err := mgr.GetRule(ctx, in.IterationID, in.ID)
	if err != nil {
		return nil, mapC6aError(err)
	}
	return map[string]any{"rule": rule}, nil
}

func (a *App) handleScheduleList(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	mgr, err := a.scheduleManager()
	if err != nil {
		return nil, err
	}
	rules, err := mgr.ListRules(ctx, in.IterationID)
	if err != nil {
		return nil, mapC6aError(err)
	}
	return map[string]any{"rules": rules}, nil
}

func (a *App) handleSchedulePause(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
		ID          string `json:"id"`
		OperationID string `json:"operationId,omitempty"`
		Actor       string `json:"actor,omitempty"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" || in.ID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId and id are required", nil)
	}
	mgr, err := a.scheduleManager()
	if err != nil {
		return nil, err
	}
	rule, err := mgr.PauseRule(ctx, in.IterationID, in.ID, in.OperationID, in.Actor)
	if err != nil {
		return nil, mapC6aError(err)
	}
	return map[string]any{"rule": rule}, nil
}

func (a *App) handleScheduleResume(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
		ID          string `json:"id"`
		OperationID string `json:"operationId,omitempty"`
		Actor       string `json:"actor,omitempty"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" || in.ID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId and id are required", nil)
	}
	mgr, err := a.scheduleManager()
	if err != nil {
		return nil, err
	}
	rule, err := mgr.ResumeRule(ctx, in.IterationID, in.ID, in.OperationID, in.Actor)
	if err != nil {
		return nil, mapC6aError(err)
	}
	return map[string]any{"rule": rule}, nil
}

func (a *App) handleScheduleDelete(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
		ID          string `json:"id"`
		OperationID string `json:"operationId,omitempty"`
		Actor       string `json:"actor,omitempty"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" || in.ID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId and id are required", nil)
	}
	mgr, err := a.scheduleManager()
	if err != nil {
		return nil, err
	}
	deleted, err := mgr.DeleteRule(ctx, in.IterationID, in.ID, in.OperationID, in.Actor)
	if err != nil {
		return nil, mapC6aError(err)
	}
	return map[string]any{"deleted": deleted}, nil
}

func (a *App) handleScheduleFire(ctx context.Context, raw json.RawMessage) (any, error) {
	var ev gatewayplugin.TriggerFiredEventData
	if err := json.Unmarshal(raw, &ev); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid trigger fired payload", nil)
	}
	mgr, err := a.scheduleManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.HandleTriggerFired(ctx, ev)
	if err != nil {
		return nil, mapC6aError(err)
	}
	a.afterScheduleTriggerFired(ctx, res)
	return res, nil
}

func (a *App) handleScheduleOccurrences(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
		RuleID      string `json:"ruleId,omitempty"`
		Limit       int    `json:"limit,omitempty"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	mgr, err := a.scheduleManager()
	if err != nil {
		return nil, err
	}
	items, err := mgr.ListOccurrences(ctx, in.IterationID, in.RuleID, in.Limit)
	if err != nil {
		return nil, mapC6aError(err)
	}
	return map[string]any{"occurrences": items}, nil
}

func (a *App) handleExternalGrant(ctx context.Context, raw json.RawMessage) (any, error) {
	var in sources.GrantSubmitterInput
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid external grant params", nil)
	}
	mgr, err := a.externalManager()
	if err != nil {
		return nil, err
	}
	rec, err := mgr.GrantSubmitter(ctx, in)
	if err != nil {
		return nil, mapC6aError(err)
	}
	return map[string]any{"submitter": rec}, nil
}

func (a *App) handleExternalRevoke(ctx context.Context, raw json.RawMessage) (any, error) {
	var in sources.RevokeSubmitterInput
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid external revoke params", nil)
	}
	mgr, err := a.externalManager()
	if err != nil {
		return nil, err
	}
	rec, err := mgr.RevokeSubmitter(ctx, in)
	if err != nil {
		return nil, mapC6aError(err)
	}
	return map[string]any{"submitter": rec}, nil
}

func (a *App) handleExternalList(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	mgr, err := a.externalManager()
	if err != nil {
		return nil, err
	}
	items, err := mgr.ListSubmitters(ctx, in.IterationID)
	if err != nil {
		return nil, mapC6aError(err)
	}
	return map[string]any{"submitters": items}, nil
}

func (a *App) handleExternalSubmit(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		Caller sources.VerifiedCaller      `json:"caller"`
		Task   sources.ExternalSubmitInput `json:"task"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid external submit params", nil)
	}
	mgr, err := a.externalManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.Submit(ctx, in.Caller, in.Task)
	if err != nil {
		return nil, mapC6aError(err)
	}
	a.nudge(in.Task.IterationID)
	return res, nil
}

func (a *App) handleExternalDeliveries(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
		Limit       int    `json:"limit,omitempty"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	mgr, err := a.externalManager()
	if err != nil {
		return nil, err
	}
	items, err := mgr.ListDeliveries(ctx, in.IterationID, in.Limit)
	if err != nil {
		return nil, mapC6aError(err)
	}
	return map[string]any{"deliveries": items}, nil
}

func (a *App) handleServiceInvoke(ctx context.Context, raw json.RawMessage) (any, error) {
	req, err := gatewayplugin.ParseServiceInvokeRequest(raw)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	}
	if req.Service == collab.ServiceID {
		return a.handleCollabServiceInvoke(ctx, req)
	}
	if req.Service != sources.IterationTasksServiceID || req.Action != sources.IterationTasksActionSub {
		return nil, gatewayplugin.NewRPCError(
			gatewayplugin.ErrCodeMethodNotFound,
			fmt.Sprintf("service action not found: %s.%s", req.Service, req.Action),
			nil,
		)
	}
	var in sources.ExternalSubmitInput
	if err := json.Unmarshal(req.Params, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid iteration.tasks.submit params", nil)
	}
	mgr, err := a.externalManager()
	if err != nil {
		return nil, err
	}
	caller := sources.VerifiedCaller{
		Kind:        sources.CallerKindPlugin,
		ID:          req.Context.Caller,
		Chain:       req.Context.Chain,
		OperationID: req.Context.OperationID,
	}
	res, err := mgr.Submit(ctx, caller, in)
	if err != nil {
		return nil, mapC6aError(err)
	}
	a.nudge(in.IterationID)
	return res, nil
}

func (a *App) handleC6aSessionCall(ctx context.Context, req *gatewayplugin.SessionCallRequest) (any, error) {
	var in sources.ExternalSubmitInput
	if err := json.Unmarshal(req.Params, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid tasks.submit params", nil)
	}
	mgr, err := a.externalManager()
	if err != nil {
		return nil, err
	}
	caller := sources.VerifiedCaller{
		Kind:         sources.CallerKindAgent,
		ID:           req.Context.Agent,
		Conversation: req.Context.Conversation,
		Platform:     req.Context.Platform,
		Topic:        req.Context.Topic,
		Host:         req.Context.Host,
		Cwd:          req.Context.Cwd,
		Session:      req.Context.Session,
		Turn:         req.Context.Turn,
	}
	res, err := mgr.Submit(ctx, caller, in)
	if err != nil {
		return nil, mapC6aError(err)
	}
	a.nudge(in.IterationID)
	return res, nil
}
