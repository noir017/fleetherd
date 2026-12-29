package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/acceptance"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planreview"
	"github.com/noir017/fleetherd/plugins/iteration/internal/retrospective"
	"github.com/noir017/fleetherd/plugins/iteration/internal/rework"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/verification"
)

func init() {
	registerModule("c5c", registerC5cModules)
}

func registerC5cModules(r *Registry, a *App) {
	r.UseCapabilities(
		gatewayplugin.CapabilityTopicsManage,
		gatewayplugin.CapabilityGrantsScope,
		gatewayplugin.CapabilitySessionsActions,
		gatewayplugin.CapabilityEventsSubscribe,
	)
	r.Register("iteration.rework.policy.set", a.handleReworkPolicySet)
	r.Register("iteration.rework.policy.get", a.handleReworkPolicyGet)
	r.Register("iteration.rework.override.set", a.handleReworkOverrideSet)
	r.Register("iteration.rework.handle", a.handleReworkTrigger)
	r.Register("iteration.rework.get", a.handleReworkGet)
	r.Register("iteration.rework.triggers.list", a.handleReworkTriggersList)
	r.Register("iteration.rework.interventions.list", a.handleReworkInterventionsList)
	r.Register("iteration.rework.reconcile", a.handleReworkReconcile)
	r.RegisterSessionAction(rework.SubmitInterventionActionID, a.handleC5cSessionCall)
	r.RegisterEventSource(
		gatewayplugin.EventSourceGatewayTopics,
		gatewayplugin.CapabilityEventsSubscribe,
		gatewayplugin.CapabilityTopicsManage,
	)
	r.RegisterEventHandler("c5c.rework.topics", gatewayplugin.EventSourceGatewayTopics, OrderEventPrimary+20, a.handleC5cTopicEvent)
	r.RegisterGapHandler("c5c.rework.reconcile", OrderStartupReconcile+20, a.reconcileC5c)
	r.RegisterStartup("c5c.rework.reconcile", OrderStartupReconcile+20, func(ctx context.Context, p *gatewayplugin.Plugin) error {
		if !p.HasCapability(gatewayplugin.CapabilityEventsSubscribe) || !p.HasCapability(gatewayplugin.CapabilityTopicsManage) {
			return nil
		}
		return a.reconcileC5c(ctx)
	})
}

func mapC5cError(err error) error {
	switch {
	case errors.Is(err, domain.ErrNotFound),
		errors.Is(err, domain.ErrInvalidInput),
		errors.Is(err, rework.ErrInvalidInput):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	case errors.Is(err, rework.ErrSessionNotBound),
		errors.Is(err, rework.ErrAgentMismatch),
		errors.Is(err, rework.ErrSessionClosed),
		errors.Is(err, rework.ErrUnapprovedWorker):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodePermissionDenied, err.Error(), nil)
	default:
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
}

// ReworkManager returns the singleton rework.Manager wired to this App's stores and managers.
func (a *App) ReworkManager() (*rework.Manager, error) {
	if v, ok := a.service("c5c.rework"); ok {
		return v.(*rework.Manager), nil
	}
	st, err := a.Store()
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	topics, _ := a.TopicsClient()
	execMgr, _ := a.ExecutionManager()
	verifyMgr, _ := a.VerificationManager()
	schedMgr, _ := a.SchedulerManager()

	var starter rework.WorkerStarter
	if execMgr != nil {
		starter = execMgr
	}
	var verifier rework.VerifierInvalidator
	if verifyMgr != nil {
		verifier = verifyMgr
	}
	var lease rework.PlannerLeaseClient
	if schedMgr != nil {
		lease = schedMgr
	}

	mgr := rework.NewManager(rework.Dependencies{
		Store:        st,
		Topics:       topics,
		Starter:      starter,
		Verifier:     verifier,
		Lease:        lease,
		PlanReview:   planreview.NewManager(st),
		Availability: rework.AvailabilityFunc(a.agentAvailabilityStates),
		WakeScheduler: func(ctx context.Context, iterationID, reason string) {
			if schedMgr != nil {
				_, _ = schedMgr.Wake(ctx, scheduler.WakeRequest{
					IterationID: iterationID,
					Reason:      reason,
				})
			}
		},
		Now: a.opts.Now,
	})
	return a.setService("c5c.rework", mgr).(*rework.Manager), nil
}

func (a *App) onVerificationRejectedForRework(ctx context.Context, ev verification.VerificationCompletedEvent) {
	if ev.Outcome != store.VerificationRejected {
		return
	}
	mgr, err := a.ReworkManager()
	if err != nil {
		return
	}
	reason := ev.Summary
	if reason == "" {
		reason = ev.OutcomeReason
	}
	if _, err := mgr.HandleTrigger(ctx, rework.TriggerInput{
		IterationID:          ev.IterationID,
		TaskID:               ev.TaskID,
		TriggerKey:           fmt.Sprintf("verify:%s:%s:v%d", ev.IterationID, ev.TaskID, ev.VerificationNo),
		Source:               rework.SourceVerificationRejected,
		AttemptNo:            ev.AttemptNo,
		VerificationNo:       ev.VerificationNo,
		Summary:              ev.Summary,
		Reason:               reason,
		Findings:             ev.Findings,
		Evidence:             ev.Evidence,
		ArtifactManifestHash: ev.ArtifactManifestHash,
		Actor:                "verification",
	}); err != nil {
		_, _ = fmt.Fprintf(a.logger, "[iteration] rework after verification rejection (%s/%s#v%d) failed: %v\n",
			ev.IterationID, ev.TaskID, ev.VerificationNo, err)
	}
	a.triggerRetrospectiveEvaluate(ev.IterationID, retrospective.ReasonAnomalyBurst)
}

func (a *App) onAcceptanceDecisionForRework(ctx context.Context, ev acceptance.AcceptanceEvent) {
	var source rework.TriggerSource
	switch ev.Status {
	case store.AcceptanceStatusRejected:
		source = rework.SourceHumanRejected
	case store.AcceptanceStatusLandingFailed:
		if !ev.NeedsRework {
			return
		}
		source = rework.SourceLandingFailed
	default:
		return
	}
	mgr, err := a.ReworkManager()
	if err != nil {
		return
	}
	actor := ev.Actor
	if actor == "" {
		actor = "acceptance"
	}
	if _, err := mgr.HandleTrigger(ctx, rework.TriggerInput{
		IterationID:          ev.IterationID,
		TaskID:               ev.TaskID,
		TriggerKey:           fmt.Sprintf("acceptance:%s:%s:a%d:%s", ev.IterationID, ev.TaskID, ev.AcceptanceNo, ev.Status),
		Source:               source,
		AttemptNo:            ev.AttemptNo,
		VerificationNo:       ev.VerificationNo,
		Summary:              ev.Reason,
		Reason:               ev.Reason,
		ArtifactManifestHash: ev.ArtifactManifestHash,
		Actor:                actor,
	}); err != nil {
		_, _ = fmt.Fprintf(a.logger, "[iteration] rework after acceptance %s (%s/%s#a%d) failed: %v\n",
			ev.Status, ev.IterationID, ev.TaskID, ev.AcceptanceNo, err)
	}
	a.triggerRetrospectiveEvaluate(ev.IterationID, retrospective.ReasonAnomalyBurst)
}

func (a *App) handleC5cTopicEvent(ctx context.Context, ev gatewayplugin.PluginEvent) (bool, error) {
	mgr, err := a.ReworkManager()
	if err != nil {
		return false, err
	}
	if err := mgr.HandleTopicEvent(ctx, ev); err != nil {
		return false, err
	}
	return false, nil
}

func (a *App) reconcileC5c(ctx context.Context) error {
	mgr, err := a.ReworkManager()
	if err != nil {
		return err
	}
	_, err = mgr.Reconcile(ctx)
	return err
}

func (a *App) handleC5cSessionCall(ctx context.Context, req *gatewayplugin.SessionCallRequest) (any, error) {
	mgr, err := a.ReworkManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.HandleSubmitIntervention(ctx, req.Params, req.Context)
	if err != nil {
		return nil, mapC5cError(err)
	}
	return res, nil
}

func (a *App) handleReworkPolicySet(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID             string `json:"iterationId"`
		MaxReworks              *int   `json:"maxReworks"`
		MaxManagerInterventions *int   `json:"maxManagerInterventions"`
		Actor                   string `json:"actor"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid rework policy params", nil)
	}
	mgr, err := a.ReworkManager()
	if err != nil {
		return nil, err
	}
	cur, err := mgr.GetPolicy(ctx, in.IterationID)
	if err != nil {
		return nil, mapC5cError(err)
	}
	maxRew := cur.MaxReworks
	maxMgr := cur.MaxManagerInterventions
	if in.MaxReworks != nil {
		maxRew = *in.MaxReworks
	}
	if in.MaxManagerInterventions != nil {
		maxMgr = *in.MaxManagerInterventions
	}
	res, err := mgr.SetPolicy(ctx, in.IterationID, maxRew, maxMgr, in.Actor)
	if err != nil {
		return nil, mapC5cError(err)
	}
	return res, nil
}

func (a *App) handleReworkPolicyGet(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid rework policy get params", nil)
	}
	mgr, err := a.ReworkManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.GetPolicy(ctx, in.IterationID)
	if err != nil {
		return nil, mapC5cError(err)
	}
	return res, nil
}

func (a *App) handleReworkOverrideSet(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID             string `json:"iterationId"`
		TaskID                  string `json:"taskId"`
		MaxReworks              *int   `json:"maxReworks"`
		MaxManagerInterventions *int   `json:"maxManagerInterventions"`
		Actor                   string `json:"actor"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid rework override params", nil)
	}
	mgr, err := a.ReworkManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.SetTaskOverrides(ctx, in.IterationID, in.TaskID, in.MaxReworks, in.MaxManagerInterventions, in.Actor)
	if err != nil {
		return nil, mapC5cError(err)
	}
	return res, nil
}

func (a *App) handleReworkTrigger(ctx context.Context, raw json.RawMessage) (any, error) {
	var in rework.TriggerInput
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid rework trigger params", nil)
	}
	mgr, err := a.ReworkManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.HandleTrigger(ctx, in)
	if err != nil {
		return nil, mapC5cError(err)
	}
	return res, nil
}

func (a *App) handleReworkGet(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
		TaskID      string `json:"taskId"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid rework get params", nil)
	}
	mgr, err := a.ReworkManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.GetState(ctx, in.IterationID, in.TaskID)
	if err != nil {
		return nil, mapC5cError(err)
	}
	return res, nil
}

func (a *App) handleReworkTriggersList(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
		TaskID      string `json:"taskId"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid rework triggers list params", nil)
	}
	mgr, err := a.ReworkManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.ListTriggers(ctx, in.IterationID, in.TaskID)
	if err != nil {
		return nil, mapC5cError(err)
	}
	return map[string]any{"triggers": res}, nil
}

func (a *App) handleReworkInterventionsList(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
		TaskID      string `json:"taskId"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid rework interventions list params", nil)
	}
	mgr, err := a.ReworkManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.ListInterventions(ctx, in.IterationID, in.TaskID)
	if err != nil {
		return nil, mapC5cError(err)
	}
	return map[string]any{"interventions": res}, nil
}

func (a *App) handleReworkReconcile(ctx context.Context, _ json.RawMessage) (any, error) {
	mgr, err := a.ReworkManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.Reconcile(ctx)
	if err != nil {
		return nil, mapC5cError(err)
	}
	return res, nil
}
