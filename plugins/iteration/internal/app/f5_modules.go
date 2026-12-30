package app

import (
	"context"
	"encoding/json"
	"strings"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/landing"
	"github.com/noir017/fleetherd/plugins/iteration/internal/worktree"
)

func init() {
	registerModule("f5", registerF5Modules)
}

func registerF5Modules(r *Registry, a *App) {
	r.Register("iteration.landing.fallback.get", a.handleLandingFallbackGet)
	r.Register("iteration.landing.fallback.merge", a.handleLandingFallbackMerge)
	r.RegisterViewMethod("ui.decisions.landing.merge", a.handleUIDecisionsLandingMerge)
}

// buildStartupGitGrant constructs the startup scope git grant, enabling
// grant-scoped fast-forward checkout updates for Git worktree mode and
// authorizing both the target branch and its readable fallback branch.
func buildStartupGitGrant(summary d1bPreviewSummary, iterID string) *gatewayplugin.ScopeGrantGit {
	target := strings.TrimSpace(summary.TargetBranch)
	if target == "" {
		return nil
	}
	branches := []string{target}
	isWorktree := summary.WorkspaceMode == "" || summary.WorkspaceMode == d1bWorkspaceWorktree
	if isWorktree {
		if fb := landing.FallbackBranchName(summary.Title, iterID); fb != "" && fb != target {
			branches = append(branches, fb)
		}
		return &gatewayplugin.ScopeGrantGit{
			TargetBranches:           branches,
			BranchPrefixes:           []string{worktree.BranchPrefix(iterID)},
			AllowCheckoutFastForward: true,
		}
	}
	return &gatewayplugin.ScopeGrantGit{
		TargetBranches: branches,
	}
}

func (a *App) populateCheckoutPreview(ctx context.Context, summary *d1bPreviewSummary) {
	if summary == nil {
		return
	}
	isWorktree := summary.WorkspaceMode == "" || summary.WorkspaceMode == d1bWorkspaceWorktree
	if !isWorktree || strings.TrimSpace(summary.Directory) == "" || strings.TrimSpace(summary.TargetBranch) == "" {
		return
	}
	summary.FallbackBranch = landing.FallbackBranchName(summary.Title, "")
	if mgr, err := a.LandingManager(); err == nil && mgr != nil {
		if dir, perr := mgr.ProbeTargetCheckout(ctx, summary.Host, summary.Directory, summary.TargetBranch); perr == nil && strings.TrimSpace(dir) != "" {
			summary.CheckoutUpdateDir = dir
			return
		}
	}
	summary.CheckoutUpdateDir = summary.Directory
}

func (a *App) handleLandingFallbackGet(ctx context.Context, params json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
	}
	if err := json.Unmarshal(params, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid landing fallback get params", nil)
	}
	if strings.TrimSpace(in.IterationID) == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	mgr, err := a.LandingManager()
	if err != nil {
		return nil, err
	}
	hold, active, err := mgr.GetFallbackHold(ctx, in.IterationID)
	if err != nil {
		return nil, mapC4dError(err)
	}
	return map[string]any{
		"active": active,
		"hold":   hold,
	}, nil
}

func (a *App) handleLandingFallbackMerge(ctx context.Context, params json.RawMessage) (any, error) {
	var in landing.MergeFallbackInput
	if err := json.Unmarshal(params, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid landing fallback merge params", nil)
	}
	if strings.TrimSpace(in.IterationID) == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	mgr, err := a.LandingManager()
	if err != nil {
		return nil, err
	}
	res, err := a.mergeFallback(ctx, mgr, in)
	if err != nil {
		return nil, mapC4dError(err)
	}
	a.viewHub().NotifyStoreChange()
	_, _ = a.badgeHub().SyncNow(ctx)
	return res, nil
}

// mergeFallback waits for the merge as long as a click does; a longer one goes on in the background.
func (a *App) mergeFallback(ctx context.Context, mgr *landing.Manager, in landing.MergeFallbackInput) (landing.MergeFallbackResult, error) {
	wait, cancel := context.WithTimeout(ctx, landingPatience)
	defer cancel()
	res, err := detached(wait, a, func(ctx context.Context) (landing.MergeFallbackResult, error) {
		res, err := mgr.MergeFallback(ctx, in)
		if err == nil && res.Merged {
			a.reportMergedBack(ctx, in.IterationID)
			a.nudge(in.IterationID) // what waited for it to be merged can start
		}
		a.viewHub().NotifyStoreChange()
		return res, err
	})
	if wait.Err() != nil && ctx.Err() == nil {
		return landing.MergeFallbackResult{Reason: "in_progress", Detail: "still being merged; this goes on in the background"}, nil
	}
	return res, err
}

func (a *App) handleUIDecisionsLandingMerge(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	actor, err := RequireHumanViewActor(req)
	if err != nil {
		return nil, err
	}
	var in struct {
		IterationID string `json:"iterationId"`
	}
	if len(req.Params) > 0 {
		if err := json.Unmarshal(req.Params, &in); err != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid landing merge params", nil)
		}
	}
	if strings.TrimSpace(in.IterationID) == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	mgr, err := a.LandingManager()
	if err != nil {
		return nil, err
	}
	res, err := a.mergeFallback(ctx, mgr, landing.MergeFallbackInput{
		IterationID: strings.TrimSpace(in.IterationID),
		Actor:       actor,
	})
	if err != nil {
		return nil, mapC4dError(err)
	}
	a.viewHub().NotifyStoreChange()
	_, _ = a.badgeHub().SyncNow(ctx)
	return map[string]any{
		"result":    res,
		"revision":  a.viewHub().Revision(),
		"latestSeq": a.d2cLatestEventSeq(ctx),
	}, nil
}
