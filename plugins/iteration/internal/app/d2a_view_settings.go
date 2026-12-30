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
	"github.com/noir017/fleetherd/plugins/iteration/internal/roles"
	"github.com/noir017/fleetherd/plugins/iteration/internal/runprofile"
	"github.com/noir017/fleetherd/plugins/iteration/internal/sources"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/workspacemode"
)

type d2aSettingsUpdateInput struct {
	IterationID string `json:"iterationId"`
	d2aCreateDraftInput
	ExplicitCommands            *d1bCommandsInput `json:"commands,omitempty"`
	SessionCollapseEnabled      *bool             `json:"sessionCollapseEnabled,omitempty"`
	SessionCollapseDelaySeconds *int              `json:"sessionCollapseDelaySeconds,omitempty"`
}

type d2aUsageScopeView struct {
	Scope             string `json:"scope"`
	KnownTokens       int64  `json:"knownTokens"`
	InputTokens       int64  `json:"inputTokens"`
	OutputTokens      int64  `json:"outputTokens"`
	ReportedTurns     int    `json:"reportedTurns"`
	UnknownUsageTurns int    `json:"unknownUsageTurns"`
	PartialUsageTurns int    `json:"partialUsageTurns"`
	UsageStatus       string `json:"usageStatus"` // none | known | partial | unknown
	DailyLimit        int64  `json:"dailyLimit"`
	Exceeded          bool   `json:"exceeded"`
	Warning           string `json:"warning,omitempty"`
}

type d2aManagerInvocationView struct {
	ID           int64  `json:"id"`
	RunKind      string `json:"runKind"`
	ReasonCode   string `json:"reasonCode"`
	ReasonDetail string `json:"reasonDetail,omitempty"`
	TurnID       string `json:"turnId,omitempty"`
	InvokedAt    int64  `json:"invokedAt"`
}

func (a *App) handleViewD2aSchedulePreview(_ context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	var in struct {
		Cron  string `json:"cron"`
		At    string `json:"at"`
		TZ    string `json:"tz"`
		Count int    `json:"count"`
	}
	if len(req.Params) > 0 {
		if err := json.Unmarshal(req.Params, &in); err != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid schedule preview params", nil)
		}
	}
	return d2aPreviewSchedule(in.Cron, in.At, in.TZ, time.Now(), in.Count), nil
}

func (a *App) buildScopeBaseline(ctx context.Context, st *store.Store, iterID string) d1bScopeBaseline {
	base := d1bScopeBaseline{Host: "local"}
	if dc, ok, err := st.GetDispatchConfig(ctx, iterID); err == nil && ok {
		if strings.TrimSpace(dc.Host) != "" {
			base.Host = dc.Host
		}
		base.Directory = dc.Cwd
		base.TargetBranch = dc.BaseRef
		base.Agents = sortedUnique(dc.ApprovedAgents)
	}
	if wp, err := st.GetWorkspacePolicy(ctx, iterID); err == nil {
		if strings.TrimSpace(wp.Host) != "" {
			base.Host = wp.Host
		}
		if strings.TrimSpace(wp.BaseRoot) != "" {
			base.Directory = wp.BaseRoot
		}
	}
	if len(base.Agents) == 0 {
		if cands, err := st.ListRoleCandidates(ctx, iterID); err == nil {
			ids := make([]string, 0, len(cands))
			for _, c := range cands {
				ids = append(ids, c.AgentID)
			}
			base.Agents = sortedUnique(ids)
		}
	}
	base.Commands = loadLandingCommands(ctx, st, iterID)
	return base
}

func (a *App) handleViewD2aSettingsGet(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	st, err := a.Store()
	if err != nil {
		return nil, err
	}
	var in struct {
		IterationID string `json:"iterationId"`
	}
	if len(req.Params) == 0 || json.Unmarshal(req.Params, &in) != nil || strings.TrimSpace(in.IterationID) == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	iterID := strings.TrimSpace(in.IterationID)

	it, err := st.GetIteration(ctx, iterID)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iteration not found", nil)
		}
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}

	profile := runprofile.DefaultProfile(iterID)
	if rpMgr, rpErr := a.RunProfileManager(); rpErr == nil {
		if got, gErr := rpMgr.GetProfile(ctx, iterID); gErr == nil {
			profile = got
		}
	}
	if profile.Limits.ManagerDailyTokenLimit == 0 && it.ManagerDailyTokenLimit > 0 {
		profile.Limits.ManagerDailyTokenLimit = it.ManagerDailyTokenLimit
	}
	if profile.Limits.WorkerDailyTokenLimit == 0 && it.WorkerDailyTokenLimit > 0 {
		profile.Limits.WorkerDailyTokenLimit = it.WorkerDailyTokenLimit
	}
	if strings.TrimSpace(profile.Limits.Timezone) == "" {
		profile.Limits.Timezone = "UTC"
	}

	wsMode := d1bWorkspaceWorktree
	wsAllowParallel := false
	wsAckRisk := false
	host := "local"
	dir := ""
	targetBranch := "main"
	grantID := ""

	if dc, ok, dcErr := st.GetDispatchConfig(ctx, iterID); dcErr == nil && ok {
		if strings.TrimSpace(dc.Host) != "" {
			host = dc.Host
		}
		dir = dc.Cwd
		if strings.TrimSpace(dc.BaseRef) != "" {
			targetBranch = dc.BaseRef
		}
		grantID = dc.GrantID
		if !dc.UseWorktree {
			wsMode = d1bWorkspaceShared
		}
	}
	if wp, wpErr := st.GetWorkspacePolicy(ctx, iterID); wpErr == nil {
		wsMode = d2aWorkspaceModeFromStore(wp.Mode)
		wsAllowParallel = wp.AllowParallel
		wsAckRisk = wp.AllowParallel && wp.ConflictRiskNotice != ""
		if strings.TrimSpace(wp.Host) != "" {
			host = wp.Host
		}
		if strings.TrimSpace(wp.BaseRoot) != "" {
			dir = wp.BaseRoot
		}
	}

	roleRows, _ := st.ListRoleCandidates(ctx, iterID)
	rolesOut := d1bRolesInput{
		Worker:   make([]d1bRoleCandidateInput, 0),
		Reviewer: make([]d1bRoleCandidateInput, 0),
		Manager:  make([]d1bRoleCandidateInput, 0),
	}
	for _, r := range roleRows {
		item := d1bRoleCandidateInput{AgentID: r.AgentID, Model: r.Model, Thinking: r.Thinking}
		switch r.Role {
		case domain.RoleWorker:
			rolesOut.Worker = append(rolesOut.Worker, item)
		case domain.RoleReviewer:
			rolesOut.Reviewer = append(rolesOut.Reviewer, item)
		case domain.RoleManager:
			rolesOut.Manager = append(rolesOut.Manager, item)
		}
	}

	allowManagerDecide := false
	if pol, pErr := st.GetVerificationPolicy(ctx, iterID); pErr == nil {
		allowManagerDecide = pol.AllowManagerDecide
	}
	acceptMode := string(store.AcceptanceOnDemand)
	if accMgr, aErr := a.AcceptanceManager(); aErr == nil {
		if pol, pErr := accMgr.GetPolicy(ctx, iterID); pErr == nil && pol.Mode != "" {
			acceptMode = string(pol.Mode)
		}
	}
	planReviewMode := string(store.PlanReviewFirstReview)
	if prMgr, prErr := a.planReviewManager(); prErr == nil {
		if pol, pErr := prMgr.GetPolicy(ctx, iterID); pErr == nil && pol.ReviewPolicy != "" {
			planReviewMode = string(pol.ReviewPolicy)
		}
	}
	collapseEnabled := true
	collapseDelaySeconds := store.DefaultSessionCollapseDelaySeconds
	if cPol, cErr := st.GetSessionCollapsePolicy(ctx, iterID); cErr == nil {
		collapseEnabled = cPol.Enabled
		collapseDelaySeconds = cPol.DelaySeconds
	}

	schedRules := make([]d2aScheduleRuleInput, 0)
	if recs, sErr := st.ListScheduleRules(ctx, iterID); sErr == nil {
		for _, r := range recs {
			schedRules = append(schedRules, d2aScheduleRuleInput{
				ID:                     r.ID,
				Mode:                   r.Mode,
				Cron:                   r.Cron,
				At:                     r.At,
				TZ:                     r.TZ,
				OverlapPolicy:          r.OverlapPolicy,
				TaskTitle:              r.TaskTitle,
				TaskDescription:        r.TaskDescription,
				TaskAcceptanceCriteria: r.TaskAcceptanceCriteria,
				TaskPriority:           r.TaskPriority,
			})
		}
	}

	agents, agentsAvailable := a.fetchAvailableAgents(ctx)
	baseline := a.buildScopeBaseline(ctx, st, iterID)
	mgrReq := runprofile.ComputeManagerRequirement(profile)
	latestSeq, _ := st.LatestEventSeq(ctx)

	return map[string]any{
		"iterationId":                 it.ID,
		"status":                      string(it.Status),
		"template":                    string(profile.PresetID),
		"title":                       it.Title,
		"direction":                   it.Direction,
		"host":                        host,
		"directory":                   dir,
		"workspaceMode":               wsMode,
		"workspaceAllowParallel":      wsAllowParallel,
		"workspaceAckConflictRisk":    wsAckRisk,
		"targetBranch":                targetBranch,
		"grantId":                     grantID,
		"commands":                    baseline.Commands,
		"maxConcurrency":              it.MaxConcurrency,
		"verificationMode":            string(it.VerificationMode),
		"allowManagerDecide":          allowManagerDecide,
		"acceptanceMode":              acceptMode,
		"planReviewMode":              planReviewMode,
		"sessionCollapseEnabled":      collapseEnabled,
		"sessionCollapseDelaySeconds": collapseDelaySeconds,
		"roles":                       rolesOut,
		"sources":                     profile.Sources,
		"stop":                        profile.Stop,
		"timezone":                    profile.Limits.Timezone,
		"windows":                     profile.Limits.Windows,
		"deadlineAt":                  profile.Limits.DeadlineAt,
		"maxTasks":                    profile.Limits.MaxTasks,
		"managerDailyTokenLimit":      profile.Limits.ManagerDailyTokenLimit,
		"workerDailyTokenLimit":       profile.Limits.WorkerDailyTokenLimit,
		"reviewerDailyTokenLimit":     profile.Limits.ReviewerDailyTokenLimit,
		"minQuotaRemaining":           profile.Limits.MinQuotaRemaining,
		"scheduleRules":               schedRules,
		"scopeBaseline":               baseline,
		"managerRequirement":          mgrReq,
		"requiresReauth":              []string{"agents", "directory", "targetBranch", "commands"},
		"noReauthNeeded":              []string{"maxConcurrency", "dailyLimits", "policies", "sources", "stop", "schedules", "title"},
		"agents":                      agents,
		"agentsAvailable":             agentsAvailable,
		"revision":                    a.viewHub().Revision(),
		"latestSeq":                   latestSeq,
	}, nil
}

func (a *App) evaluateSettingsUpdate(ctx context.Context, st *store.Store, in d2aSettingsUpdateInput) (d2aPreviewResult, error) {
	iterID := strings.TrimSpace(in.IterationID)
	if iterID == "" {
		return d2aPreviewResult{}, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	if _, err := st.GetIteration(ctx, iterID); err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			return d2aPreviewResult{}, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iteration not found", nil)
		}
		return d2aPreviewResult{}, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}

	baseline := a.buildScopeBaseline(ctx, st, iterID)
	draft := in.d2aCreateDraftInput
	if in.ExplicitCommands != nil {
		draft.Commands = *in.ExplicitCommands
	} else {
		draft.Commands = baseline.Commands
	}
	draft.PreviousScope = &baseline
	// For an already-created iteration, existing tasks live in the DB rather than checklistText.
	if strings.TrimSpace(draft.ChecklistText) == "" {
		draft.ChecklistText = "existing-task: placeholder"
	}
	res := d2aEvaluateCreateDraft(draft, time.Now())
	if draft.AllowManagerDecide == nil {
		if pol, err := st.GetVerificationPolicy(ctx, iterID); err == nil {
			res.AllowManagerDecide = pol.AllowManagerDecide
		}
	}
	// Clear synthetic checklist count from preview summary for settings update.
	res.Summary.TaskCount = 0
	res.Summary.EdgeCount = 0
	return res, nil
}

func (a *App) handleViewD2aSettingsPreview(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	st, err := a.Store()
	if err != nil {
		return nil, err
	}
	var in d2aSettingsUpdateInput
	if len(req.Params) == 0 || json.Unmarshal(req.Params, &in) != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid settings preview params", nil)
	}
	return a.evaluateSettingsUpdate(ctx, st, in)
}

func (a *App) handleViewD2aSettingsSave(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	actor, err := RequireHumanViewActor(req)
	if err != nil {
		return nil, err
	}
	st, err := a.Store()
	if err != nil {
		return nil, err
	}
	var in d2aSettingsUpdateInput
	if len(req.Params) == 0 || json.Unmarshal(req.Params, &in) != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid settings save params", nil)
	}
	iterID := strings.TrimSpace(in.IterationID)

	preview, err := a.evaluateSettingsUpdate(ctx, st, in)
	if err != nil {
		return nil, err
	}
	if !preview.Valid {
		msg := "settings validation failed"
		if len(preview.Issues) > 0 {
			msg = preview.Issues[0].Message
		}
		errData, _ := json.Marshal(map[string]any{
			"issues":             preview.Issues,
			"managerRequirement": preview.ManagerRequirement,
		})
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, msg, errData)
	}

	reauthNeeded := preview.BaselineImpact != nil && preview.BaselineImpact.NeedsReauth
	agentIDs := make([]string, 0, len(preview.Summary.Agents))
	for _, ag := range preview.Summary.Agents {
		agentIDs = append(agentIDs, ag.AgentID)
	}

	defer a.handOver(iterID)
	defer a.hold(ctx, iterID)()
	grantID := ""
	if dc, ok, dcErr := st.GetDispatchConfig(ctx, iterID); dcErr == nil && ok {
		grantID = dc.GrantID
	}
	if _, _, hasActiveGrant := a.checkIterationScopeGrant(ctx, st, iterID); !hasActiveGrant {
		reauthNeeded = true
	}

	if reauthNeeded {
		reauthSummary := "Re-authorize startup scope"
		if preview.BaselineImpact != nil && len(preview.BaselineImpact.ChangedFields) > 0 {
			reauthSummary = fmt.Sprintf("Updated settings re-authorization (%s)", strings.Join(preview.BaselineImpact.ChangedFields, ", "))
		}
		grantParams := gatewayplugin.RequestScopeGrantParams{
			OperationID:   fmt.Sprintf("iter-reauth:%s:%d", iterID, time.Now().UnixMilli()),
			ScopeID:       iterID,
			Title:         truncateTopicTitle(preview.Summary.Title),
			Summary:       reauthSummary,
			Host:          preview.Summary.Host,
			Roots:         []string{preview.Summary.Directory},
			Agents:        agentIDs,
			Purposes:      preview.Summary.Purposes,
			ApprovalToken: strings.TrimSpace(req.Context.ApprovalToken),
		}
		grantParams.Commands = buildScopeGrantCommands(preview.Summary.Commands)
		grantParams.Git = buildStartupGitGrant(preview.Summary, iterID)
		grantRes, gErr := a.requestStartupScopeGrant(ctx, grantParams)
		if gErr != nil {
			return nil, gErr
		}
		grantID = grantRes.Grant.GrantID
	}
	leftBehind := []string{}
	if was := a.buildScopeBaseline(ctx, st, iterID); was.Directory != "" &&
		(was.Directory != preview.Summary.Directory || was.Host != preview.Summary.Host) {
		if err := st.MoveIteration(ctx, iterID, was.Host, was.Directory); err != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, fmt.Sprintf("move the iteration: %v", err), nil)
		}
		left, err := st.LeftBehind(ctx, iterID)
		if err != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, fmt.Sprintf("move the iteration: %v", err), nil)
		}
		leftBehind = append(leftBehind, left...)
	}

	if _, err := st.UpdateIterationSettings(ctx, iterID, store.IterationSettingsPatch{
		Title:                  preview.Summary.Title,
		Direction:              strings.TrimSpace(in.Direction),
		MaxConcurrency:         preview.Summary.MaxConcurrency,
		VerificationMode:       domain.VerificationMode(preview.Summary.VerificationMode),
		ManagerDailyTokenLimit: preview.Summary.ManagerDailyTokenLimit,
		WorkerDailyTokenLimit:  preview.Summary.WorkerDailyTokenLimit,
	}, actor); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}

	if rpMgr, rpErr := a.RunProfileManager(); rpErr == nil {
		profile := runprofile.RunProfile{
			IterationID: iterID,
			PresetID:    runprofile.PresetID(preview.Summary.Template),
			Sources:     preview.Sources,
			Stop:        preview.Stop,
			Limits: limits.Config{
				IterationID:             iterID,
				Timezone:                preview.Timezone,
				Windows:                 in.Windows,
				DeadlineAt:              in.DeadlineAt,
				MaxTasks:                preview.MaxTasks,
				ManagerDailyTokenLimit:  preview.Summary.ManagerDailyTokenLimit,
				WorkerDailyTokenLimit:   preview.Summary.WorkerDailyTokenLimit,
				ReviewerDailyTokenLimit: preview.ReviewerDailyTokenLimit,
				MinQuotaRemaining:       in.MinQuotaRemaining,
			},
		}
		if _, err := rpMgr.SetProfile(ctx, profile); err != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, fmt.Sprintf("save run profile: %v", err), nil)
		}
	}

	if wsMgr, wsErr := a.WorkspaceModeManager(); wsErr == nil {
		if _, err := wsMgr.SetPolicy(ctx, workspacemode.SetPolicyInput{
			IterationID:     iterID,
			Mode:            d2aWorkspaceModeToStore(preview.Summary.WorkspaceMode),
			Host:            preview.Summary.Host,
			BaseRoot:        preview.Summary.Directory,
			AllowParallel:   preview.WorkspaceAllowParallel,
			AckConflictRisk: preview.WorkspaceAckConflictRisk,
			Actor:           actor,
		}); err != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, fmt.Sprintf("save workspace policy: %v", err), nil)
		}
	}

	roleCfg := toRolesConfig(in.Roles)
	if err := st.SaveRoleCandidates(ctx, iterID, roles.Flatten(roleCfg)); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, fmt.Sprintf("save roles: %v", err), nil)
	}

	if len(roleCfg.Manager) > 0 || preview.Sources.GoalDecompose || preview.Sources.Explore || preview.Stop.WhenGoalAchieved {
		mcfg, _, _ := st.GetManagerConfig(ctx, iterID)
		if mcfg.IterationID == "" {
			mcfg = store.DefaultManagerConfig(iterID)
		}
		mcfg.Cwd = preview.Summary.Directory
		if grantID != "" {
			mcfg.GrantID = grantID
		}
		mcfg.ScopeID = iterID
		mcfg.Purpose = domain.PurposeManager
		mcfg.GoalEnabled = preview.Sources.GoalDecompose || preview.Stop.WhenGoalAchieved
		mcfg.GoalCriteria = preview.Sources.GoalCriteria
		mcfg.ExploreEnabled = preview.Sources.Explore
		if preview.Sources.ExploreMinReadyTasks > 0 {
			mcfg.ExploreMinReadyTasks = preview.Sources.ExploreMinReadyTasks
		}
		if preview.Sources.ExploreBatchSize > 0 {
			mcfg.ExploreBatchSize = preview.Sources.ExploreBatchSize
		}
		mcfg.ExploreDirection = strings.TrimSpace(in.Direction)
		mcfg.ExploreAllowedScopes = preview.Sources.ExploreAllowedScopes
		mcfg.ExploreForbiddenScopes = preview.Sources.ExploreForbiddenScopes
		mcfg.Timezone = preview.Timezone
		if _, err := st.UpsertManagerConfig(ctx, mcfg); err != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, fmt.Sprintf("save manager config: %v", err), nil)
		}
	}

	if _, err := saveVerificationPolicy(ctx, st, iterID, preview.Summary.VerificationMode, in.AllowManagerDecide, actor, fmt.Sprintf("d2a:vpolicy:%s:%d", iterID, time.Now().UnixMilli())); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, fmt.Sprintf("save verification policy: %v", err), nil)
	}
	if accMgr, aErr := a.AcceptanceManager(); aErr == nil {
		_, _ = accMgr.SetPolicy(ctx, store.AcceptancePolicy{
			IterationID: iterID,
			Mode:        store.AcceptanceMode(preview.Summary.AcceptanceMode),
			UpdatedBy:   actor,
		}, actor, fmt.Sprintf("d2a:apolicy:%s:%d", iterID, time.Now().UnixMilli()))
	}
	if prMgr, prErr := a.planReviewManager(); prErr == nil {
		_, _ = prMgr.SetPolicy(ctx, iterID, store.PlanReviewPolicy(preview.Summary.PlanReviewMode), actor, fmt.Sprintf("d2a:prpolicy:%s:%d", iterID, time.Now().UnixMilli()))
	}
	if in.SessionCollapseEnabled != nil || in.SessionCollapseDelaySeconds != nil {
		cPol, _ := st.GetSessionCollapsePolicy(ctx, iterID)
		cPol.IterationID = iterID
		if in.SessionCollapseEnabled != nil {
			cPol.Enabled = *in.SessionCollapseEnabled
		}
		if in.SessionCollapseDelaySeconds != nil && *in.SessionCollapseDelaySeconds >= 0 {
			cPol.DelaySeconds = *in.SessionCollapseDelaySeconds
		}
		cPol.UpdatedBy = actor
		cPol.UpdatedAt = time.Now().UnixMilli()
		_, _ = st.UpsertSessionCollapsePolicy(ctx, cPol)
	}

	if schedMgr, sErr := a.SchedulerManager(); sErr == nil {
		dc, _, _ := st.GetDispatchConfig(ctx, iterID)
		dc.IterationID = iterID
		dc.Host = preview.Summary.Host
		dc.Cwd = preview.Summary.Directory
		dc.RepoRoot = preview.Summary.Directory
		dc.BaseRef = preview.Summary.TargetBranch
		dc.UseWorktree = preview.Summary.WorkspaceMode == d1bWorkspaceWorktree
		if grantID != "" {
			dc.GrantID = grantID
		}
		dc.ScopeID = iterID
		if dc.Purpose == "" {
			dc.Purpose = "work"
		}
		dc.ApprovedAgents = agentIDs
		dc.HasApprovedAgents = true
		_, _ = schedMgr.SaveDispatchConfig(ctx, dc)
	}
	if err := persistLandingConfigFromSummary(ctx, a, iterID, grantID, preview.Summary); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	if grantID != "" {
		_ = st.SyncIterationGrantID(ctx, iterID, grantID, iterID)
	}

	// Sync schedule rules: upsert current list, delete removed rules.
	if schedSrcMgr, sErr := a.scheduleManager(); sErr == nil {
		existing, _ := st.ListScheduleRules(ctx, iterID)
		keep := make(map[string]struct{}, len(in.ScheduleRules))
		for idx, rule := range in.ScheduleRules {
			rid := strings.TrimSpace(rule.ID)
			if rid == "" {
				rid = fmt.Sprintf("sched-%d", idx+1)
			}
			keep[rid] = struct{}{}
			ruleTZ := strings.TrimSpace(rule.TZ)
			if ruleTZ == "" {
				ruleTZ = preview.Timezone
			}
			mode := sources.ScheduleMode(strings.TrimSpace(rule.Mode))
			if mode == "" {
				mode = sources.ScheduleModeEnqueueTask
			}
			overlap := sources.OverlapPolicy(strings.TrimSpace(rule.OverlapPolicy))
			if overlap == "" {
				overlap = sources.OverlapSkip
			}
			if _, _, uErr := schedSrcMgr.UpsertRule(ctx, sources.UpsertScheduleRuleInput{
				IterationID:            iterID,
				ID:                     rid,
				Mode:                   mode,
				Cron:                   strings.TrimSpace(rule.Cron),
				At:                     strings.TrimSpace(rule.At),
				TZ:                     ruleTZ,
				OverlapPolicy:          overlap,
				TaskTitle:              strings.TrimSpace(rule.TaskTitle),
				TaskDescription:        strings.TrimSpace(rule.TaskDescription),
				TaskAcceptanceCriteria: strings.TrimSpace(rule.TaskAcceptanceCriteria),
				TaskPriority:           rule.TaskPriority,
				Actor:                  actor,
			}); uErr != nil {
				return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, fmt.Sprintf("save schedule rule %s: %v", rid, uErr), nil)
			}
		}
		for _, old := range existing {
			if _, ok := keep[old.ID]; !ok {
				_, _ = schedSrcMgr.DeleteRule(ctx, iterID, old.ID, fmt.Sprintf("d2a:delsched:%s:%s:%d", iterID, old.ID, time.Now().UnixMilli()), actor)
			}
		}
	}

	latestSeq, _ := st.LatestEventSeq(ctx)
	_, _ = a.PublishUIEvent(ctx, "state.changed", map[string]any{
		"reason":      "iteration.settings_updated",
		"iterationId": iterID,
		"revision":    a.viewHub().Revision(),
		"latestSeq":   latestSeq,
	})
	a.triggerAutoWake(iterID, "settings_saved")
	if retroMgr, rErr := a.RetrospectiveManager(); rErr == nil {
		retroMgr.EnsureIntervalScheduled(ctx, iterID)
	}

	changedFields := []string{}
	if preview.BaselineImpact != nil {
		changedFields = preview.BaselineImpact.ChangedFields
	}
	return map[string]any{
		"iterationId":   iterID,
		"saved":         true,
		"reauthorized":  reauthNeeded,
		"leftBehind":   leftBehind,
		"changedFields": changedFields,
		"grantId":       grantID,
		"warnings":      preview.Warnings,
		"revision":      a.viewHub().Revision(),
		"latestSeq":     latestSeq,
	}, nil
}

func (a *App) handleViewD2aUsageGet(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	st, err := a.Store()
	if err != nil {
		return nil, err
	}
	var in struct {
		IterationID string `json:"iterationId"`
	}
	if len(req.Params) == 0 || json.Unmarshal(req.Params, &in) != nil || strings.TrimSpace(in.IterationID) == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	iterID := strings.TrimSpace(in.IterationID)

	it, err := st.GetIteration(ctx, iterID)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iteration not found", nil)
		}
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}

	dayKey := st.TodayDayKey()
	tz := "UTC"
	var managerView, workerView, reviewerView d2aUsageScopeView
	managerView.Scope = string(domain.UsageScopeManager)
	workerView.Scope = string(domain.UsageScopeWorker)
	reviewerView.Scope = string(domain.UsageScopeReviewer)
	managerView.UsageStatus = limits.UsageStatusNone
	workerView.UsageStatus = limits.UsageStatusNone
	reviewerView.UsageStatus = limits.UsageStatusNone

	hasUnknown := false
	nextRunnableAt := int64(0)
	if limMgr, lErr := a.LimitsManager(); lErr == nil {
		if status, sErr := limMgr.Status(ctx, iterID); sErr == nil {
			dayKey = status.DayKey
			tz = status.Timezone
			nextRunnableAt = status.NextRunnableAt
			hasUnknown = status.Usage.HasUnknownUsage
			managerView = mapScopeUsage(status.Usage.Manager)
			workerView = mapScopeUsage(status.Usage.Worker)
			reviewerView = mapScopeUsage(status.Usage.Reviewer)
		}
	}
	if managerView.DailyLimit == 0 && it.ManagerDailyTokenLimit > 0 {
		managerView.DailyLimit = it.ManagerDailyTokenLimit
		if managerView.KnownTokens >= managerView.DailyLimit {
			managerView.Exceeded = true
		}
	}
	if workerView.DailyLimit == 0 && it.WorkerDailyTokenLimit > 0 {
		workerView.DailyLimit = it.WorkerDailyTokenLimit
		if workerView.KnownTokens >= workerView.DailyLimit {
			workerView.Exceeded = true
		}
	}

	loc, err := time.LoadLocation(tz)
	if err != nil {
		loc = time.UTC
	}
	invs, totalToday, err := st.ListManagerInvocations(ctx, iterID, dayKey, loc, 50)
	if err != nil {
		a.logSweepError("list manager calls", err)
		invs = []store.ManagerInvocationRecord{}
		totalToday = 0
	}
	invViews := make([]d2aManagerInvocationView, 0, len(invs))
	for _, r := range invs {
		invViews = append(invViews, d2aManagerInvocationView{
			ID:           r.ID,
			RunKind:      r.RunKind,
			ReasonCode:   r.ReasonCode,
			ReasonDetail: r.ReasonDetail,
			TurnID:       r.TurnID,
			InvokedAt:    r.InvokedAt,
		})
	}

	latestSeq, _ := st.LatestEventSeq(ctx)
	return map[string]any{
		"iterationId":             iterID,
		"dayKey":                  dayKey,
		"timezone":                tz,
		"manager":                 managerView,
		"worker":                  workerView,
		"reviewer":                reviewerView,
		"managerLimitReached":     managerView.Exceeded,
		"plannedTasksKeepRunning": true,
		"hasUnknownUsage":         hasUnknown,
		"nextRunnableAt":          nextRunnableAt,
		"managerInvocationsToday": totalToday,
		"managerInvocations":      invViews,
		"revision":                a.viewHub().Revision(),
		"latestSeq":               latestSeq,
	}, nil
}

func mapScopeUsage(s limits.ScopeUsageSummary) d2aUsageScopeView {
	return d2aUsageScopeView{
		Scope:             string(s.Scope),
		KnownTokens:       s.KnownTokens,
		InputTokens:       s.InputTokens,
		OutputTokens:      s.OutputTokens,
		ReportedTurns:     s.ReportedTurns,
		UnknownUsageTurns: s.UnknownUsageTurns,
		PartialUsageTurns: s.PartialUsageTurns,
		UsageStatus:       s.UsageStatus,
		DailyLimit:        s.DailyLimit,
		Exceeded:          s.Exceeded,
		Warning:           s.Warning,
	}
}
