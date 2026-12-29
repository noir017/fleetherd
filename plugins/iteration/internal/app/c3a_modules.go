package app

import (
	"context"
	"encoding/json"
	"errors"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planreview"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func init() {
	registerModule("c3a", registerC3aModules)
}

func registerC3aModules(r *Registry, a *App) {
	r.Register("iteration.plan.policy.set", a.handlePlanPolicySet)
	r.Register("iteration.plan.policy.get", a.handlePlanPolicyGet)
	r.Register("iteration.plan.propose", a.handlePlanPropose)
	r.Register("iteration.plan.approve", a.handlePlanApprove)
	r.Register("iteration.plan.reject", a.handlePlanReject)
	r.Register("iteration.plan.get", a.handlePlanGet)
	r.Register("iteration.plan.list", a.handlePlanList)
	r.Register("iteration.plan.dispatchable", a.handlePlanDispatchable)
}

func mapC3aError(err error) error {
	switch {
	case errors.Is(err, domain.ErrNotFound),
		errors.Is(err, domain.ErrInvalidInput),
		errors.Is(err, planreview.ErrInvalidPlanInput):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	case errors.Is(err, domain.ErrVersionConflict):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), json.RawMessage(`{"code":"version_conflict"}`))
	case errors.Is(err, planreview.ErrHumanActorRequired):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodePermissionDenied, err.Error(), nil)
	default:
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
}

func (a *App) planReviewManager() (*planreview.Manager, error) {
	st, err := a.Store()
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	return planreview.NewManager(st), nil
}

func (a *App) handlePlanPolicySet(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string                 `json:"iterationId"`
		Policy      store.PlanReviewPolicy `json:"policy"`
		Actor       string                 `json:"actor,omitempty"`
		EventID     string                 `json:"eventId,omitempty"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid plan policy params", nil)
	}
	mgr, err := a.planReviewManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.SetPolicy(ctx, in.IterationID, in.Policy, in.Actor, in.EventID)
	if err != nil {
		return nil, mapC3aError(err)
	}
	a.triggerAutoWake(in.IterationID, "plan_policy_set")
	return res, nil
}

func (a *App) handlePlanPolicyGet(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	mgr, err := a.planReviewManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.GetPolicy(ctx, in.IterationID)
	if err != nil {
		return nil, mapC3aError(err)
	}
	return res, nil
}

func (a *App) handlePlanPropose(ctx context.Context, raw json.RawMessage) (any, error) {
	var in planreview.ProposeInput
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid plan propose params", nil)
	}
	mgr, err := a.planReviewManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.ProposeVersion(ctx, in)
	if err != nil {
		return nil, mapC3aError(err)
	}
	if !res.RequiresHuman {
		a.triggerAutoWake(in.IterationID, "plan_auto_approved")
	}
	return res, nil
}

func (a *App) handlePlanApprove(ctx context.Context, raw json.RawMessage) (any, error) {
	var in planreview.DecideInput
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid plan approve params", nil)
	}
	mgr, err := a.planReviewManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.ApproveVersion(ctx, in)
	if err != nil {
		return nil, mapC3aError(err)
	}
	a.triggerAutoWake(in.IterationID, "plan_approved")
	return res, nil
}

func (a *App) handlePlanReject(ctx context.Context, raw json.RawMessage) (any, error) {
	var in planreview.DecideInput
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid plan reject params", nil)
	}
	mgr, err := a.planReviewManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.RejectVersion(ctx, in)
	if err != nil {
		return nil, mapC3aError(err)
	}
	return res, nil
}

func (a *App) handlePlanGet(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
		VersionNo   int    `json:"versionNo"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" || in.VersionNo <= 0 {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId and positive versionNo are required", nil)
	}
	mgr, err := a.planReviewManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.GetVersion(ctx, in.IterationID, in.VersionNo)
	if err != nil {
		return nil, mapC3aError(err)
	}
	return res, nil
}

func (a *App) handlePlanList(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	mgr, err := a.planReviewManager()
	if err != nil {
		return nil, err
	}
	items, err := mgr.ListVersions(ctx, in.IterationID)
	if err != nil {
		return nil, mapC3aError(err)
	}
	return map[string]any{"versions": items}, nil
}

func (a *App) handlePlanDispatchable(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	mgr, err := a.planReviewManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.DispatchablePlan(ctx, in.IterationID)
	if err != nil {
		return nil, mapC3aError(err)
	}
	return res, nil
}
