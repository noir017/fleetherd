package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/reconcile"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func init() {
	registerModule("c5d", registerC5dModules)
}

var c5dTrackedEventSources = []string{
	gatewayplugin.EventSourceGatewayTopics,
	gatewayplugin.TriggersEventSource,
	gatewayplugin.CardsEventSource,
}

func registerC5dModules(r *Registry, a *App) {
	r.UseCapabilities(gatewayplugin.CapabilityEventsSubscribe)

	r.Register("iteration.reconcile.run", a.handleReconcileRun)
	r.Register("iteration.reconcile.runs.list", a.handleReconcileRunsList)
	r.Register("iteration.reconcile.stale-writes.list", a.handleReconcileStaleWritesList)
	r.Register("iteration.reconcile.cursors.list", a.handleReconcileCursorsList)

	// Record latest cursor per event source (order 50 < OrderEventPrimary).
	r.RegisterEventHandler("c5d.cursor.topics", gatewayplugin.EventSourceGatewayTopics, OrderEventPrimary-50, a.recordEventCursor)
	r.RegisterEventHandler("c5d.cursor.triggers", gatewayplugin.TriggersEventSource, OrderEventPrimary-50, a.recordEventCursor)
	r.RegisterEventHandler("c5d.cursor.cards", gatewayplugin.CardsEventSource, OrderEventPrimary-50, a.recordEventCursor)

	// Resume from persisted event cursors BEFORE core.subscribe-events (100) so gateway replays missed in-buffer events.
	r.RegisterStartup("c5d.events.subscribe-resume", OrderStartupSubscribe-10, a.startupResumeEventCursors)
	// Stitch cross-stage pipeline gaps and reconcile planner after module reconciles (200..220) and before scheduler.recover (300).
	r.RegisterStartup("c5d.reconcile.pipeline", OrderStartupReconcile+30, a.startupReconcilePipeline)
	// Full convergence on runtime event gap.
	r.RegisterGapHandler("c5d.reconcile.gap", OrderStartupReconcile+30, a.gapReconcileC5d)
}

// ReconcileCoordinator returns the singleton reconcile.Coordinator wired to this App's managers.
func (a *App) ReconcileCoordinator() (*reconcile.Coordinator, error) {
	if v, ok := a.service("c5d.reconcile"); ok {
		return v.(*reconcile.Coordinator), nil
	}
	st, err := a.Store()
	if err != nil {
		return nil, err
	}
	execMgr, _ := a.ExecutionManager()
	verifyMgr, _ := a.VerificationManager()
	acceptMgr, _ := a.AcceptanceManager()
	reworkMgr, _ := a.ReworkManager()
	plannerMgr, _ := a.PlannerManager()
	lifecycleMgr, _ := a.LifecycleManager()
	schedMgr, _ := a.SchedulerManager()
	landingMgr, _ := a.LandingManager()
	limitsMgr, _ := a.LimitsManager()
	runProfileMgr, _ := a.RunProfileManager()
	if schedMgr != nil && limitsMgr != nil {
		schedMgr.RegisterGate(limitsMgr.DispatchGate())
	}
	var landingRec reconcile.LandingReconciler
	if landingMgr != nil {
		landingRec = &landingReconcilerAdapter{mgr: landingMgr}
	}

	coord := reconcile.NewCoordinator(reconcile.Dependencies{
		Store:        st,
		Execution:    execMgr,
		Verification: verifyMgr,
		Acceptance:   acceptMgr,
		Rework:       reworkMgr,
		Planner:      plannerMgr,
		Lifecycle:    lifecycleMgr,
		Scheduler:    schedMgr,
		Landing:      landingRec,
		Limits:       limitsMgr,
		RunProfile:   runProfileMgr,
	})
	return a.setService("c5d.reconcile", coord).(*reconcile.Coordinator), nil
}

func (a *App) recordEventCursor(ctx context.Context, ev gatewayplugin.PluginEvent) (bool, error) {
	coord, err := a.ReconcileCoordinator()
	if err != nil {
		return false, nil
	}
	_ = coord.RecordEventCursor(ctx, ev)
	// Return handled=false so downstream module handlers remain the authoritative event handlers.
	return false, nil
}

func (a *App) startupResumeEventCursors(ctx context.Context, p *gatewayplugin.Plugin) error {
	if p == nil || !p.HasCapability(gatewayplugin.CapabilityEventsSubscribe) {
		return nil
	}
	coord, err := a.ReconcileCoordinator()
	if err != nil {
		return nil
	}
	_, err = coord.ResumeSubscriptions(ctx, c5dTrackedEventSources, func(callCtx context.Context, source, afterCursor string) (string, error) {
		raw, callErr := p.Call(callCtx, gatewayplugin.MethodEventsSubscribe, map[string]any{
			"source": source,
			"after":  afterCursor,
		})
		if callErr != nil {
			return "", callErr
		}
		var res struct {
			Cursor string `json:"cursor"`
		}
		_ = json.Unmarshal(raw, &res)
		return res.Cursor, nil
	})
	if err != nil {
		_, _ = fmt.Fprintf(a.logger, "[iteration] resume event cursors failed: %v\n", err)
	}
	return nil
}

func (a *App) startupReconcilePipeline(ctx context.Context, _ *gatewayplugin.Plugin) error {
	coord, err := a.ReconcileCoordinator()
	if err != nil {
		return err
	}
	_, err = coord.ReconcilePipeline(ctx, "startup", "plugin_startup")
	return err
}

func (a *App) gapReconcileC5d(ctx context.Context) error {
	st, err := a.Store()
	if err == nil {
		_ = st.RecordEventGap(ctx, "_gap", "", "events_deliver_gap")
	}
	coord, err := a.ReconcileCoordinator()
	if err != nil {
		return err
	}
	// Submodule gap handlers (c3b, c4a, c5c) already ran at orders 200..220;
	// run lifecycle -> planner + cross-stage stitch + C4d landing -> C7a limits -> scheduler recover -> C7b runprofile.
	if lc, lErr := a.LifecycleManager(); lErr == nil {
		_, _ = lc.ReconcileStartup(ctx)
	}
	if _, rErr := coord.ReconcilePipeline(ctx, "gap", "events_deliver_gap"); rErr != nil {
		return rErr
	}
	if limMgr, limErr := a.LimitsManager(); limErr == nil {
		if sched, sErr := a.SchedulerManager(); sErr == nil {
			sched.RegisterGate(limMgr.DispatchGate())
		}
		_ = limMgr.ReconcileTriggers(ctx)
	}
	if sched, sErr := a.SchedulerManager(); sErr == nil {
		_, _ = sched.Recover(ctx)
	}
	if rpMgr, rpErr := a.RunProfileManager(); rpErr == nil {
		_ = rpMgr.ReconcileStartup(ctx)
	}
	return nil
}

func (a *App) handleReconcileRun(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		Reason string `json:"reason"`
	}
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &in)
	}
	coord, err := a.ReconcileCoordinator()
	if err != nil {
		return nil, mapC5dError(err)
	}
	rep, err := coord.ReconcileAll(ctx, "manual", in.Reason)
	if err != nil {
		return nil, mapC5dError(err)
	}
	return rep, nil
}

func (a *App) handleReconcileRunsList(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		Limit int `json:"limit"`
	}
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &in)
	}
	st, err := a.Store()
	if err != nil {
		return nil, mapC5dError(err)
	}
	runs, err := st.ListReconcileRuns(ctx, in.Limit)
	if err != nil {
		return nil, mapC5dError(err)
	}
	if runs == nil {
		runs = []store.ReconcileRunRecord{}
	}
	return map[string]any{"runs": runs}, nil
}

func (a *App) handleReconcileStaleWritesList(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
		TaskID      string `json:"taskId"`
		Limit       int    `json:"limit"`
	}
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &in)
	}
	st, err := a.Store()
	if err != nil {
		return nil, mapC5dError(err)
	}
	items, err := st.ListStaleWriteRejections(ctx, in.IterationID, in.TaskID, in.Limit)
	if err != nil {
		return nil, mapC5dError(err)
	}
	if items == nil {
		items = []store.StaleWriteRejection{}
	}
	return map[string]any{"rejections": items}, nil
}

func (a *App) handleReconcileCursorsList(ctx context.Context, _ json.RawMessage) (any, error) {
	st, err := a.Store()
	if err != nil {
		return nil, mapC5dError(err)
	}
	cursors, err := st.ListEventCursors(ctx)
	if err != nil {
		return nil, mapC5dError(err)
	}
	if cursors == nil {
		cursors = []store.EventCursor{}
	}
	return map[string]any{"cursors": cursors}, nil
}

func mapC5dError(err error) error {
	if err == nil {
		return nil
	}
	switch {
	case errors.Is(err, domain.ErrNotFound), errors.Is(err, domain.ErrInvalidInput):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	default:
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
}
