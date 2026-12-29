package app

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/acceptance"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

type uiGrantsReauthorizeParams struct {
	IterationID string `json:"iterationId"`
}

func (a *App) buildReauthorizeGrantParams(
	ctx context.Context,
	st *store.Store,
	iterID string,
	approvalToken string,
) (gatewayplugin.RequestScopeGrantParams, error) {
	it, err := st.GetIteration(ctx, iterID)
	if err != nil {
		return gatewayplugin.RequestScopeGrantParams{}, d2cMapStoreErr(err)
	}

	host := "local"
	dir := ""
	targetBranch := "main"
	wsMode := d1bWorkspaceWorktree
	var agents []string

	if dc, ok, dcErr := st.GetDispatchConfig(ctx, iterID); dcErr == nil && ok {
		if strings.TrimSpace(dc.Host) != "" {
			host = dc.Host
		}
		dir = dc.Cwd
		if strings.TrimSpace(dc.BaseRef) != "" {
			targetBranch = dc.BaseRef
		}
		if !dc.UseWorktree {
			wsMode = d1bWorkspaceShared
		}
		agents = append(agents, dc.ApprovedAgents...)
	}
	if wp, wpErr := st.GetWorkspacePolicy(ctx, iterID); wpErr == nil {
		wsMode = d2aWorkspaceModeFromStore(wp.Mode)
		if strings.TrimSpace(wp.Host) != "" {
			host = wp.Host
		}
		if strings.TrimSpace(wp.BaseRoot) != "" {
			dir = wp.BaseRoot
		}
	}

	hasReviewer := false
	hasManager := false
	if roleRows, rErr := st.ListRoleCandidates(ctx, iterID); rErr == nil {
		for _, r := range roleRows {
			agents = append(agents, r.AgentID)
			switch r.Role {
			case domain.RoleReviewer:
				hasReviewer = true
			case domain.RoleManager:
				hasManager = true
			}
		}
	}
	agents = sortedUnique(agents)
	if len(agents) == 0 || strings.TrimSpace(dir) == "" {
		return gatewayplugin.RequestScopeGrantParams{}, gatewayplugin.NewRPCError(
			gatewayplugin.ErrCodeInvalidParams,
			"iteration is missing directory or agents configuration for re-authorization",
			nil,
		)
	}

	purposes := []string{"work"}
	if hasReviewer || it.VerificationMode != domain.VerifyNone {
		purposes = append(purposes, "verify")
	}
	if hasManager {
		purposes = append(purposes, "plan", "retrospect")
	} else if rpMgr, rpErr := a.RunProfileManager(); rpErr == nil {
		if prof, pErr := rpMgr.GetProfile(ctx, iterID); pErr == nil {
			if prof.Sources.GoalDecompose || prof.Sources.Explore || prof.Stop.WhenGoalAchieved {
				purposes = append(purposes, "plan", "retrospect")
			}
		}
	}
	purposes = sortedUnique(purposes)

	cmds := loadLandingCommands(ctx, st, iterID)
	summary := d1bPreviewSummary{
		Title:         it.Title,
		Host:          host,
		Directory:     dir,
		WorkspaceMode: wsMode,
		TargetBranch:  targetBranch,
		Commands:      cmds,
		Purposes:      purposes,
	}

	grantParams := gatewayplugin.RequestScopeGrantParams{
		OperationID:   fmt.Sprintf("iter-reauth:%s:%d", iterID, time.Now().UnixMilli()),
		ScopeID:       iterID,
		Title:         truncateTopicTitle(it.Title),
		Summary:       "Re-authorize startup scope with current settings",
		Host:          host,
		Roots:         []string{dir},
		Agents:        agents,
		Purposes:      purposes,
		ApprovalToken: strings.TrimSpace(approvalToken),
		Commands:      buildScopeGrantCommands(cmds),
		Git:           buildStartupGitGrant(summary, iterID),
	}
	return grantParams, nil
}

func isGrantRevokedWaitReason(waitReason string) bool {
	lower := strings.ToLower(strings.TrimSpace(waitReason))
	if lower == "" {
		return false
	}
	return strings.Contains(lower, "revoked") ||
		strings.Contains(lower, "grant_revoked") ||
		strings.Contains(lower, "scope_grant")
}

// recoverTasksAfterGrantApproved retries tasks whose landing was blocked by a
// revoked startup grant so they can land cleanly once re-authorized.
func (a *App) recoverTasksAfterGrantApproved(ctx context.Context, iterID, actor string) int {
	st, err := a.Store()
	if err != nil {
		return 0
	}
	tasks, err := st.ListTasks(ctx, iterID)
	if err != nil {
		return 0
	}
	accMgr, accErr := a.AcceptanceManager()
	if accErr != nil || accMgr == nil {
		return 0
	}
	recovered := 0
	for _, t := range tasks {
		if t.Status != domain.TaskPendingAccept {
			continue
		}
		if !strings.HasPrefix(t.WaitReason, "landing_failed:") || !isGrantRevokedWaitReason(t.WaitReason) {
			continue
		}
		if t.CurrentAttempt <= 0 {
			continue
		}
		evID := fmt.Sprintf("r3:reauth:accept:%s:%s:%d", iterID, t.ID, time.Now().UnixMilli())
		res, pErr := accMgr.ProcessTask(ctx, acceptance.ProcessRequest{
			IterationID: iterID,
			TaskID:      t.ID,
			EventID:     evID,
		})
		if pErr == nil && res != nil && res.Task.Status == domain.TaskAccepted {
			recovered++
		}
	}
	return recovered
}

func (a *App) listGrantReauthDecisions(ctx context.Context, st *store.Store, filterIterID string) []store.PendingDecisionRow {
	var iters []domain.Iteration
	if filterIterID != "" {
		it, err := st.GetIteration(ctx, filterIterID)
		if err != nil {
			return nil
		}
		iters = []domain.Iteration{it}
	} else {
		if list, err := st.ListRunningIterations(ctx); err == nil {
			iters = append(iters, list...)
		}
		for _, status := range []domain.IterationStatus{domain.IterationPausedScheduling, domain.IterationPausedImmediate} {
			if ids, err := st.ListIterationIDsByStatus(ctx, status); err == nil {
				for _, id := range ids {
					if it, gErr := st.GetIteration(ctx, id); gErr == nil {
						iters = append(iters, it)
					}
				}
			}
		}
	}
	var out []store.PendingDecisionRow
	for _, it := range iters {
		if it.Status != domain.IterationRunning &&
			it.Status != domain.IterationPausedScheduling &&
			it.Status != domain.IterationPausedImmediate {
			continue
		}
		_, denyCode, hasGrant := a.checkIterationScopeGrant(ctx, st, it.ID)
		if hasGrant {
			continue
		}
		if denyCode != "scope_grant_revoked" {
			if _, hasDC, dcErr := st.GetDispatchConfig(ctx, it.ID); dcErr != nil || !hasDC {
				continue
			}
		}
		summary := "Startup authorization was revoked"
		if denyCode != "scope_grant_revoked" {
			summary = "Startup authorization is missing"
		}
		out = append(out, store.PendingDecisionRow{
			ID:             "grant-reauth:" + it.ID,
			Kind:           "grant_reauth",
			IterationID:    it.ID,
			IterationTitle: it.Title,
			Summary:        summary,
			CanInline:      true,
			TargetTab:      "grants",
			CreatedAt:      it.UpdatedAt,
		})
	}
	return out
}

func (a *App) handleUIIterationGrantsReauthorize(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	actor, err := RequireHumanViewActor(req)
	if err != nil {
		return nil, err
	}
	var p uiGrantsReauthorizeParams
	if len(req.Params) > 0 {
		if err := json.Unmarshal(req.Params, &p); err != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid reauthorize params", nil)
		}
	}
	iterID := strings.TrimSpace(p.IterationID)
	if iterID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	st, err := a.Store()
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}

	grantParams, err := a.buildReauthorizeGrantParams(ctx, st, iterID, req.Context.ApprovalToken)
	if err != nil {
		return nil, err
	}
	grantRes, err := a.requestStartupScopeGrant(ctx, grantParams)
	if err != nil {
		return nil, err
	}
	grantID := strings.TrimSpace(grantRes.Grant.GrantID)
	if grantID != "" {
		_ = st.SyncIterationGrantID(ctx, iterID, grantID, iterID)
	}

	payload, _ := json.Marshal(map[string]any{
		"grantId": grantID,
		"reason":  "reauthorized_by_human",
	})
	_, _ = st.AppendEvent(ctx, domain.Event{
		EventID:     fmt.Sprintf("ui-reauth-scope:%s:%s", iterID, grantID),
		IterationID: iterID,
		Kind:        "grant.scope.reauthorized",
		Actor:       actor,
		PayloadJSON: string(payload),
	})

	recovered := a.recoverTasksAfterGrantApproved(ctx, iterID, actor)

	dispatched := 0
	if schedMgr, sErr := a.SchedulerManager(); sErr == nil && schedMgr != nil {
		if wakeRes, wErr := schedMgr.Wake(ctx, scheduler.WakeRequest{
			IterationID: iterID,
			Reason:      "grant_reauthorized",
			Actor:       actor,
		}); wErr == nil {
			dispatched = len(wakeRes.Dispatched)
		}
	}

	a.publishGrantStateChanged(ctx, iterID, "grant.scope.reauthorized")

	return map[string]any{
		"iterationId":     iterID,
		"grantId":         grantID,
		"reauthorized":    true,
		"recoveredTasks":  recovered,
		"dispatchedCount": dispatched,
		"revision":        a.viewHub().Revision(),
		"latestSeq":       a.d2cLatestEventSeq(ctx),
	}, nil
}

// truncateTopicTitle keeps topic/grant titles within the gateway's 256-char limit
// while preserving UTF-8 rune boundaries.
func truncateTopicTitle(raw string) string {
	s := strings.TrimSpace(raw)
	const maxRunes = 200
	runes := []rune(s)
	if len(runes) <= maxRunes {
		return s
	}
	return strings.TrimSpace(string(runes[:maxRunes-1])) + "…"
}
