package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/artifacts"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/nongitlanding"
)

func init() {
	registerModule("c8c", registerC8cModules)
}

func registerC8cModules(r *Registry, a *App) {
	r.UseCapabilities(
		gatewayplugin.CapabilityTopicsManage,
		gatewayplugin.CapabilityWorkspaceFiles,
	)
	r.Register("iteration.nongit.landing.config.set", a.handleNonGitLandingConfigSet)
	r.Register("iteration.nongit.landing.config.get", a.handleNonGitLandingConfigGet)
	r.Register("iteration.nongit.landing.get", a.handleNonGitLandingGet)
	r.Register("iteration.nongit.landing.list", a.handleNonGitLandingList)
	r.Register("iteration.sessions.collapse.policy.set", a.handleSessionCollapsePolicySet)
	r.Register("iteration.sessions.collapse.policy.get", a.handleSessionCollapsePolicyGet)
	r.Register("iteration.sessions.collapse.sweep", a.handleSessionCollapseSweep)
	r.Register("iteration.sessions.collapse.list", a.handleSessionCollapseList)
	r.RegisterStartup("c8c.landing.init", OrderStartupRecover+20, a.initC8cNonGitLanding)
	r.RegisterShutdown("c8c.collapse.stop", 110, a.stopC8cCollapseSweeper)
}

type c8cTopicsAdapter struct {
	plug *gatewayplugin.Plugin
}

func (t c8cTopicsAdapter) GetTopic(ctx context.Context, params gatewayplugin.GetTopicParams) (gatewayplugin.GetTopicResult, error) {
	return t.plug.GetTopic(ctx, params)
}

func (t c8cTopicsAdapter) CloseTopic(ctx context.Context, params gatewayplugin.CloseTopicParams) (gatewayplugin.CloseTopicResult, error) {
	return t.plug.CloseTopic(ctx, params)
}

func (t c8cTopicsAdapter) SetTopicVisibility(ctx context.Context, params gatewayplugin.SetTopicVisibilityParams) (gatewayplugin.SetTopicVisibilityResult, error) {
	return t.plug.SetTopicVisibility(ctx, params)
}

type collapseSweeper struct {
	mu     sync.Mutex
	cancel context.CancelFunc
	wg     sync.WaitGroup
}

func (s *collapseSweeper) start(fn func(context.Context)) {
	s.mu.Lock()
	if s.cancel != nil {
		s.mu.Unlock()
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	s.cancel = cancel
	s.wg.Add(1)
	s.mu.Unlock()

	go func() {
		defer s.wg.Done()
		ticker := time.NewTicker(5 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				sweepCtx, sweepCancel := context.WithTimeout(ctx, 10*time.Second)
				fn(sweepCtx)
				sweepCancel()
			}
		}
	}()
}

func (s *collapseSweeper) stop() {
	s.mu.Lock()
	cancel := s.cancel
	s.cancel = nil
	s.mu.Unlock()
	if cancel != nil {
		cancel()
		s.wg.Wait()
	}
}

func (a *App) collapseSweeper() *collapseSweeper {
	if v, ok := a.service("c8c.collapse_sweeper"); ok {
		return v.(*collapseSweeper)
	}
	return a.setService("c8c.collapse_sweeper", &collapseSweeper{}).(*collapseSweeper)
}

func mapC8cError(err error) error {
	switch {
	case errors.Is(err, domain.ErrNotFound),
		errors.Is(err, domain.ErrInvalidInput),
		errors.Is(err, nongitlanding.ErrInvalidInput),
		errors.Is(err, nongitlanding.ErrArtifactTampered):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	default:
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
}

// NonGitLandingManager returns the singleton nongitlanding.Manager and ensures its
// PreAcceptHook and acceptance decision listener are attached to AcceptanceManager.
func (a *App) NonGitLandingManager() (*nongitlanding.Manager, error) {
	if v, ok := a.service("c8c.nongit_landing"); ok {
		mgr := v.(*nongitlanding.Manager)
		a.attachNonGitLandingHooks(mgr)
		return mgr, nil
	}
	st, err := a.Store()
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	wsModeMgr, err := a.WorkspaceModeManager()
	if err != nil {
		return nil, err
	}
	verifyMgr, err := a.VerificationManager()
	if err != nil {
		return nil, err
	}
	ws, _ := a.WorkspaceClient()
	var artMgr *artifacts.Manager
	if ws != nil {
		artMgr = artifacts.NewManager(st, ws)
	}
	var topicsClient nongitlanding.TopicsClient
	if p := a.Plugin(); p != nil {
		topicsClient = c8cTopicsAdapter{plug: p}
	}
	mgr := nongitlanding.NewManager(nongitlanding.Dependencies{
		Store:         st,
		WorkspaceMode: wsModeMgr,
		Artifacts:     artMgr,
		Verification:  verifyMgr,
		Topics:        topicsClient,
		Now:           a.opts.Now,
	})
	stored := a.setService("c8c.nongit_landing", mgr).(*nongitlanding.Manager)
	a.attachNonGitLandingHooks(stored)
	return stored, nil
}

func (a *App) attachNonGitLandingHooks(mgr *nongitlanding.Manager) {
	if mgr == nil {
		return
	}
	acceptMgr, err := a.AcceptanceManager()
	if err != nil || acceptMgr == nil {
		return
	}
	acceptMgr.RegisterPreAcceptHook(mgr.PreAcceptHook())
	acceptMgr.RegisterDecisionListener(nongitlanding.DecisionListenerName, mgr.HandleAcceptanceDecision)
}

func (a *App) initC8cNonGitLanding(ctx context.Context, p *gatewayplugin.Plugin) error {
	mgr, err := a.NonGitLandingManager()
	if err != nil {
		return err
	}
	if _, err := mgr.SweepDueCollapses(ctx, ""); err != nil {
		_, _ = fmt.Fprintf(a.logger, "[iteration] c8c startup collapse sweep warning: %v\n", err)
	}
	if p != nil {
		a.collapseSweeper().start(func(sweepCtx context.Context) {
			if _, serr := mgr.SweepDueCollapses(sweepCtx, ""); serr != nil {
				_, _ = fmt.Fprintf(a.logger, "[iteration] c8c collapse sweep warning: %v\n", serr)
			}
		})
	}
	return nil
}

func (a *App) stopC8cCollapseSweeper(_ context.Context) error {
	if v, ok := a.service("c8c.collapse_sweeper"); ok {
		v.(*collapseSweeper).stop()
	}
	return nil
}

func (a *App) handleNonGitLandingConfigSet(ctx context.Context, raw json.RawMessage) (any, error) {
	var in nongitlanding.SetConfigInput
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid nongit landing config params", nil)
	}
	mgr, err := a.NonGitLandingManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.SetConfig(ctx, in)
	if err != nil {
		return nil, mapC8cError(err)
	}
	return res, nil
}

func (a *App) handleNonGitLandingConfigGet(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	mgr, err := a.NonGitLandingManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.GetConfig(ctx, in.IterationID)
	if err != nil {
		return nil, mapC8cError(err)
	}
	return res, nil
}

func (a *App) handleNonGitLandingGet(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
		TaskID      string `json:"taskId"`
		AttemptNo   int    `json:"attemptNo,omitempty"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" || in.TaskID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId and taskId are required", nil)
	}
	mgr, err := a.NonGitLandingManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.GetLatestRun(ctx, in.IterationID, in.TaskID, in.AttemptNo)
	if err != nil {
		return nil, mapC8cError(err)
	}
	return res, nil
}

func (a *App) handleNonGitLandingList(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
		TaskID      string `json:"taskId,omitempty"`
		Limit       int    `json:"limit,omitempty"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	mgr, err := a.NonGitLandingManager()
	if err != nil {
		return nil, err
	}
	items, err := mgr.ListRuns(ctx, in.IterationID, in.TaskID, in.Limit)
	if err != nil {
		return nil, mapC8cError(err)
	}
	return map[string]any{"runs": items}, nil
}

func (a *App) handleSessionCollapsePolicySet(ctx context.Context, raw json.RawMessage) (any, error) {
	var in nongitlanding.SetCollapsePolicyInput
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid session collapse policy params", nil)
	}
	mgr, err := a.NonGitLandingManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.SetCollapsePolicy(ctx, in)
	if err != nil {
		return nil, mapC8cError(err)
	}
	return res, nil
}

func (a *App) handleSessionCollapsePolicyGet(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	mgr, err := a.NonGitLandingManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.GetCollapsePolicy(ctx, in.IterationID)
	if err != nil {
		return nil, mapC8cError(err)
	}
	return res, nil
}

func (a *App) handleSessionCollapseSweep(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId,omitempty"`
	}
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &in)
	}
	mgr, err := a.NonGitLandingManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.SweepDueCollapses(ctx, in.IterationID)
	if err != nil {
		return nil, mapC8cError(err)
	}
	return res, nil
}

func (a *App) handleSessionCollapseList(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
		Status      string `json:"status,omitempty"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	mgr, err := a.NonGitLandingManager()
	if err != nil {
		return nil, err
	}
	items, err := mgr.ListCollapseStates(ctx, in.IterationID, in.Status)
	if err != nil {
		return nil, mapC8cError(err)
	}
	return map[string]any{
		"sessions": items,
		"gatewaySidebar": map[string]any{
			"supported": true,
			"rpc":       gatewayplugin.MethodTopicsSetVisibility,
		},
	}, nil
}
