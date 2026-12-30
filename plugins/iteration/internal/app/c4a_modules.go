package app

import (
	"context"
	"encoding/json"
	"errors"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/artifacts"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/retrospective"
	"github.com/noir017/fleetherd/plugins/iteration/internal/roles"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/verification"
)

func init() {
	registerModule("c4a", registerC4aModules)
}

func registerC4aModules(r *Registry, a *App) {
	r.UseCapabilities(
		gatewayplugin.CapabilityTopicsManage,
		gatewayplugin.CapabilityGrantsScope,
		gatewayplugin.CapabilitySessionsActions,
		gatewayplugin.CapabilityEventsSubscribe,
	)
	r.Register("iteration.verification.policy.set", a.handleVerificationPolicySet)
	r.Register("iteration.verification.policy.get", a.handleVerificationPolicyGet)
	r.Register("iteration.verification.override.human", a.handleVerificationOverrideHuman)
	r.Register("iteration.verification.override.manager", a.handleVerificationOverrideManager)
	r.Register("iteration.verification.evaluate", a.handleVerificationEvaluate)
	r.Register("iteration.verification.start", a.handleVerificationStart)
	r.Register("iteration.verification.get", a.handleVerificationGet)
	r.Register("iteration.verification.list", a.handleVerificationList)
	r.Register("iteration.verification.freshness", a.handleVerificationFreshness)
	r.Register("iteration.verification.invalidate", a.handleVerificationInvalidate)
	r.Register("iteration.verification.reconcile", a.handleVerificationReconcile)
	r.RegisterSessionAction(verification.SubmitVerificationActionID, a.detachedAction(a.handleC4aSessionCall))
	r.RegisterEventSource(
		gatewayplugin.EventSourceGatewayTopics,
		gatewayplugin.CapabilityEventsSubscribe,
		gatewayplugin.CapabilityTopicsManage,
	)
	r.RegisterEventHandler("c4a.verification.topics", gatewayplugin.EventSourceGatewayTopics, OrderEventPrimary+10, a.handleC4aTopicEvent)
	r.RegisterGapHandler("c4a.verification.reconcile", OrderStartupReconcile+10, a.reconcileC4a)
	r.RegisterStartup("c4a.verification.reconcile", OrderStartupReconcile+10, func(ctx context.Context, p *gatewayplugin.Plugin) error {
		if !p.HasCapability(gatewayplugin.CapabilityEventsSubscribe) || !p.HasCapability(gatewayplugin.CapabilityTopicsManage) {
			return nil
		}
		return a.reconcileC4a(ctx)
	})
}

func (a *App) handleC4aTopicEvent(ctx context.Context, ev gatewayplugin.PluginEvent) (bool, error) {
	mgr, err := a.VerificationManager()
	if err != nil {
		return false, err
	}
	if err := mgr.HandleTopicEvent(ctx, ev); err != nil {
		return false, err
	}
	return false, nil
}

func (a *App) reconcileC4a(ctx context.Context) error {
	mgr, err := a.VerificationManager()
	if err != nil {
		return err
	}
	_, err = mgr.Reconcile(ctx)
	return err
}

func mapC4aError(err error) error {
	switch {
	case errors.Is(err, domain.ErrNotFound),
		errors.Is(err, domain.ErrInvalidInput),
		errors.Is(err, verification.ErrInvalidInput),
		errors.Is(err, verification.ErrMissingEvidence),
		errors.Is(err, verification.ErrInvalidEvidence),
		errors.Is(err, verification.ErrArtifactNotVerified),
		errors.Is(err, verification.ErrNoReviewer),
		errors.Is(err, verification.ErrNoReviewerAvailable):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	case errors.Is(err, verification.ErrStaleVerification):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), json.RawMessage(`{"code":"stale_verification"}`))
	case errors.Is(err, verification.ErrHumanActorRequired),
		errors.Is(err, verification.ErrManagerDecisionNotAllowed),
		errors.Is(err, verification.ErrSessionNotBound),
		errors.Is(err, verification.ErrAgentMismatch),
		errors.Is(err, verification.ErrSessionClosed),
		errors.Is(err, roles.ErrUnapprovedAgent):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodePermissionDenied, err.Error(), nil)
	default:
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
}

// VerificationManager returns the singleton verification.Manager bound to this App's initialized stores and clients.
func (a *App) VerificationManager() (*verification.Manager, error) {
	if v, ok := a.service("c4a.verify"); ok {
		return v.(*verification.Manager), nil
	}
	st, err := a.Store()
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	ws, _ := a.WorkspaceClient()
	topics, _ := a.TopicsClient()
	var artMgr *artifacts.Manager
	if ws != nil {
		artMgr = artifacts.NewManager(st, ws)
	}
	opener, _ := a.SessionOpener()
	mgr := verification.NewManager(verification.Dependencies{
		Store:        st,
		Topics:       topics,
		Artifacts:    artMgr,
		Workspace:    a.verificationWorkspaceAdapter(),
		OnCompleted:  a.onVerificationCompleted,
		Sessions:     opener,
		OnOpened:     a.onSessionOpened,
		Availability: a.agentAvailabilityStates,
		Trial:        a.agentTrial,
	})
	return a.setService("c4a.verify", mgr).(*verification.Manager), nil
}

// onVerificationCompleted only has the task looked at: what follows a verdict (acceptance, landing, rework, recovery)
// is read from the database by the coordinator's SettleTask, in the background.
func (a *App) onVerificationCompleted(ctx context.Context, ev verification.VerificationCompletedEvent) {
	if (ev.Outcome == store.VerificationPassed || ev.Outcome == store.VerificationRejected) && ev.AgentID != "" {
		if rMgr, rErr := a.RecoveryManager(); rErr == nil && rMgr != nil {
			_ = rMgr.RecordAgentSuccess(ctx, ev.IterationID, ev.AgentID)
		}
	}
	if ev.Outcome == store.VerificationRejected {
		a.triggerRetrospectiveEvaluate(ev.IterationID, retrospective.ReasonAnomalyBurst)
	}
	a.nudgeTask(ev.IterationID, ev.TaskID)
}

func (a *App) handleC4aSessionCall(ctx context.Context, req *gatewayplugin.SessionCallRequest) (any, error) {
	mgr, err := a.VerificationManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.HandleSubmitVerdict(ctx, req.Params, req.Context)
	if err != nil {
		return nil, mapC4aError(err)
	}
	return res, nil
}

func (a *App) handleVerificationPolicySet(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID         string                  `json:"iterationId"`
		Mode                domain.VerificationMode `json:"mode,omitempty"`
		AllowManagerDecide  *bool                   `json:"allowManagerDecide,omitempty"`
		UnifiedRequirements *string                 `json:"unifiedRequirements,omitempty"`
		Actor               string                  `json:"actor,omitempty"`
		EventID             string                  `json:"eventId,omitempty"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid verification policy params", nil)
	}
	mgr, err := a.VerificationManager()
	if err != nil {
		return nil, err
	}
	// Only the fields sent change; the manager still decides who may change them.
	pol, err := mgr.GetPolicy(ctx, in.IterationID)
	if err != nil {
		return nil, mapC4aError(err)
	}
	if in.Mode != "" {
		pol.Mode = in.Mode
	}
	if in.AllowManagerDecide != nil {
		pol.AllowManagerDecide = *in.AllowManagerDecide
	}
	if in.UnifiedRequirements != nil {
		pol.UnifiedRequirements = *in.UnifiedRequirements
	}
	res, err := mgr.SetPolicy(ctx, pol, in.Actor, in.EventID)
	if err != nil {
		return nil, mapC4aError(err)
	}
	return res, nil
}

func (a *App) handleVerificationPolicyGet(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	mgr, err := a.VerificationManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.GetPolicy(ctx, in.IterationID)
	if err != nil {
		return nil, mapC4aError(err)
	}
	return res, nil
}

func (a *App) handleVerificationOverrideHuman(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string                         `json:"iterationId"`
		TaskID      string                         `json:"taskId"`
		Decision    store.TaskVerificationDecision `json:"decision"`
		Reason      string                         `json:"reason,omitempty"`
		Actor       string                         `json:"actor,omitempty"`
		EventID     string                         `json:"eventId,omitempty"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid human override params", nil)
	}
	mgr, err := a.VerificationManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.SetHumanTaskOverride(ctx, in.IterationID, in.TaskID, in.Decision, in.Reason, in.Actor, in.EventID)
	if err != nil {
		return nil, mapC4aError(err)
	}
	return res, nil
}

func (a *App) handleVerificationOverrideManager(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string                         `json:"iterationId"`
		TaskID      string                         `json:"taskId"`
		Decision    store.TaskVerificationDecision `json:"decision"`
		Reason      string                         `json:"reason,omitempty"`
		Actor       string                         `json:"actor,omitempty"`
		EventID     string                         `json:"eventId,omitempty"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid manager decision params", nil)
	}
	mgr, err := a.VerificationManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.SetManagerTaskDecision(ctx, in.IterationID, in.TaskID, in.Decision, in.Reason, in.Actor, in.EventID)
	if err != nil {
		return nil, mapC4aError(err)
	}
	return res, nil
}

func (a *App) handleVerificationEvaluate(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
		TaskID      string `json:"taskId"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" || in.TaskID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId and taskId are required", nil)
	}
	mgr, err := a.VerificationManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.EvaluateTaskPolicy(ctx, in.IterationID, in.TaskID)
	if err != nil {
		return nil, mapC4aError(err)
	}
	return res, nil
}

func (a *App) handleVerificationStart(ctx context.Context, raw json.RawMessage) (any, error) {
	var in verification.StartVerificationRequest
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid verification start params", nil)
	}
	mgr, err := a.VerificationManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.StartVerification(ctx, in)
	if err != nil {
		return nil, mapC4aError(err)
	}
	return res, nil
}

func (a *App) handleVerificationGet(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID    string `json:"iterationId"`
		TaskID         string `json:"taskId"`
		VerificationNo int    `json:"verificationNo"`
		TopicID        string `json:"topicId"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid verification get params", nil)
	}
	mgr, err := a.VerificationManager()
	if err != nil {
		return nil, err
	}
	if in.TopicID != "" {
		res, err := mgr.GetRunByTopicID(ctx, in.TopicID)
		if err != nil {
			return nil, mapC4aError(err)
		}
		return res, nil
	}
	if in.IterationID == "" || in.TaskID == "" || in.VerificationNo <= 0 {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "either topicId or (iterationId, taskId, verificationNo) is required", nil)
	}
	res, err := mgr.GetRun(ctx, in.IterationID, in.TaskID, in.VerificationNo)
	if err != nil {
		return nil, mapC4aError(err)
	}
	return res, nil
}

func (a *App) handleVerificationList(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
		TaskID      string `json:"taskId,omitempty"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	mgr, err := a.VerificationManager()
	if err != nil {
		return nil, err
	}
	items, err := mgr.ListRuns(ctx, in.IterationID, in.TaskID)
	if err != nil {
		return nil, mapC4aError(err)
	}
	return map[string]any{"runs": items}, nil
}

func (a *App) handleVerificationFreshness(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
		TaskID      string `json:"taskId"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" || in.TaskID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId and taskId are required", nil)
	}
	mgr, err := a.VerificationManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.CheckVerdictFreshness(ctx, in.IterationID, in.TaskID)
	if err != nil {
		return nil, mapC4aError(err)
	}
	return res, nil
}

func (a *App) handleVerificationInvalidate(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
		TaskID      string `json:"taskId"`
		Reason      string `json:"reason,omitempty"`
		Actor       string `json:"actor,omitempty"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" || in.TaskID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId and taskId are required", nil)
	}
	mgr, err := a.VerificationManager()
	if err != nil {
		return nil, err
	}
	count, err := mgr.InvalidateForRework(ctx, in.IterationID, in.TaskID, in.Reason, in.Actor)
	if err != nil {
		return nil, mapC4aError(err)
	}
	return map[string]any{"invalidated": count}, nil
}

func (a *App) handleVerificationReconcile(ctx context.Context, _ json.RawMessage) (any, error) {
	mgr, err := a.VerificationManager()
	if err != nil {
		return nil, err
	}
	report, err := mgr.Reconcile(ctx)
	if err != nil {
		return nil, mapC4aError(err)
	}
	return report, nil
}
