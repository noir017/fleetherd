package app

import (
	"context"
	"encoding/json"
	"fmt"
	"path"
	"strings"
	"time"
	_ "time/tzdata"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/dag"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/ingest"
	"github.com/noir017/fleetherd/plugins/iteration/internal/limits"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planreview"
	"github.com/noir017/fleetherd/plugins/iteration/internal/roles"
	"github.com/noir017/fleetherd/plugins/iteration/internal/runprofile"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
	"github.com/noir017/fleetherd/plugins/iteration/internal/sources"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/workspacemode"
)

type d2aScheduleRuleInput struct {
	ID                     string `json:"id"`
	Mode                   string `json:"mode,omitempty"`
	Cron                   string `json:"cron,omitempty"`
	At                     string `json:"at,omitempty"`
	TZ                     string `json:"tz,omitempty"`
	OverlapPolicy          string `json:"overlapPolicy,omitempty"`
	TaskTitle              string `json:"taskTitle,omitempty"`
	TaskDescription        string `json:"taskDescription,omitempty"`
	TaskAcceptanceCriteria string `json:"taskAcceptanceCriteria,omitempty"`
	TaskPriority           int    `json:"taskPriority,omitempty"`
}

type d2aScheduleRulePreview struct {
	ID        string           `json:"id"`
	Valid     bool             `json:"valid"`
	Timezone  string           `json:"timezone"`
	NextRuns  []d2aScheduleRun `json:"nextRuns"`
	Error     string           `json:"error,omitempty"`
	ErrorZh   string           `json:"errorZh,omitempty"`
}

type d2aCreateDraftInput struct {
	d1bCreateDraftInput
	Sources                  *runprofile.SourcesConfig `json:"sources,omitempty"`
	Stop                     *runprofile.StopConfig    `json:"stop,omitempty"`
	Timezone                 string                    `json:"timezone,omitempty"`
	Windows                  []limits.TimeWindow       `json:"windows,omitempty"`
	DeadlineAt               int64                     `json:"deadlineAt,omitempty"`
	MaxTasks                 int                       `json:"maxTasks,omitempty"`
	ReviewerDailyTokenLimit  int64                     `json:"reviewerDailyTokenLimit,omitempty"`
	MinQuotaRemaining        float64                   `json:"minQuotaRemaining,omitempty"`
	WorkspaceAllowParallel   bool                      `json:"workspaceAllowParallel,omitempty"`
	WorkspaceAckConflictRisk bool                      `json:"workspaceAckConflictRisk,omitempty"`
	ScheduleRules            []d2aScheduleRuleInput    `json:"scheduleRules,omitempty"`
}

type d2aTemplateOption struct {
	ID                    string                   `json:"id"`
	Enabled               bool                     `json:"enabled"`
	ComingSoon            bool                     `json:"comingSoon"`
	RequiresManager       bool                     `json:"requiresManager"`
	Sources               runprofile.SourcesConfig `json:"sources"`
	Stop                  runprofile.StopConfig    `json:"stop"`
	Limits                limits.Config            `json:"limits"`
	EditableFields        []string                 `json:"editableFields"`
}

type d2aPreviewResult struct {
	d1bPreviewResult
	Sources                  runprofile.SourcesConfig      `json:"sources"`
	Stop                     runprofile.StopConfig         `json:"stop"`
	Timezone                 string                        `json:"timezone"`
	MaxTasks                 int                           `json:"maxTasks"`
	ReviewerDailyTokenLimit  int64                         `json:"reviewerDailyTokenLimit"`
	WorkspaceAllowParallel   bool                          `json:"workspaceAllowParallel"`
	WorkspaceAckConflictRisk bool                          `json:"workspaceAckConflictRisk"`
	ManagerRequirement       runprofile.ManagerRequirement `json:"managerRequirement"`
	SchedulePreviews         []d2aScheduleRulePreview      `json:"schedulePreviews,omitempty"`
	Warnings                 []string                      `json:"warnings,omitempty"`
}

func d2aBuildMetaTemplates() []d2aTemplateOption {
	presets := runprofile.ListPresets()
	out := make([]d2aTemplateOption, 0, len(presets))
	for _, p := range presets {
		out = append(out, d2aTemplateOption{
			ID:              string(p.ID),
			Enabled:         true,
			ComingSoon:      false,
			RequiresManager: p.NeedsManagerByDefault,
			Sources:         p.Sources,
			Stop:            p.Stop,
			Limits:          p.Limits,
			EditableFields:  p.EditableFields,
		})
	}
	return out
}

func d2aWorkspaceModeToStore(ws string) store.WorkspaceMode {
	switch strings.TrimSpace(ws) {
	case d1bWorkspaceShared, string(store.WorkspaceModeSharedDir):
		return store.WorkspaceModeSharedDir
	case d1bWorkspaceIsolated, string(store.WorkspaceModeIsolatedDir):
		return store.WorkspaceModeIsolatedDir
	default:
		return store.WorkspaceModeGitWorktree
	}
}

func d2aWorkspaceModeFromStore(ws store.WorkspaceMode) string {
	switch ws {
	case store.WorkspaceModeSharedDir:
		return d1bWorkspaceShared
	case store.WorkspaceModeIsolatedDir:
		return d1bWorkspaceIsolated
	default:
		return d1bWorkspaceWorktree
	}
}

func d2aNormalizeWorkspaceMode(raw string) string {
	switch strings.TrimSpace(raw) {
	case "", d1bWorkspaceWorktree, string(store.WorkspaceModeGitWorktree):
		return d1bWorkspaceWorktree
	case d1bWorkspaceShared, string(store.WorkspaceModeSharedDir):
		return d1bWorkspaceShared
	case d1bWorkspaceIsolated, string(store.WorkspaceModeIsolatedDir):
		return d1bWorkspaceIsolated
	default:
		return strings.TrimSpace(raw)
	}
}

func d2aResolveProfileInputs(in d2aCreateDraftInput) (runprofile.PresetID, runprofile.SourcesConfig, runprofile.StopConfig, string) {
	tpl := runprofile.PresetID(strings.TrimSpace(in.Template))
	if tpl == "" {
		tpl = runprofile.PresetChecklist
	}
	preset, ok := runprofile.GetPreset(tpl)
	if !ok {
		preset, _ = runprofile.GetPreset(runprofile.PresetChecklist)
	}

	src := preset.Sources
	if in.Sources != nil {
		src = *in.Sources
	}
	src.GoalCriteria = strings.TrimSpace(src.GoalCriteria)
	src.ExploreAllowedScopes = sortedUnique(src.ExploreAllowedScopes)
	src.ExploreForbiddenScopes = sortedUnique(src.ExploreForbiddenScopes)

	stopCfg := preset.Stop
	if in.Stop != nil {
		stopCfg = *in.Stop
	}
	if stopCfg.OnNewTaskAfterStop == "" {
		stopCfg.OnNewTaskAfterStop = preset.Stop.OnNewTaskAfterStop
	}

	tz := strings.TrimSpace(in.Timezone)
	if tz == "" {
		tz = preset.Limits.Timezone
	}
	if tz == "" {
		tz = "UTC"
	}
	return tpl, src, stopCfg, tz
}

func d2aEvaluateCreateDraft(in d2aCreateDraftInput, now time.Time) d2aPreviewResult {
	tpl, src, stopCfg, tz := d2aResolveProfileInputs(in)
	title := strings.TrimSpace(in.Title)
	direction := strings.TrimSpace(in.Direction)
	host := strings.TrimSpace(in.Host)
	if host == "" {
		host = "local"
	}
	dir := strings.TrimSpace(in.Directory)
	if dir != "" && strings.HasPrefix(dir, "/") {
		dir = path.Clean(dir)
	}
	wsMode := d2aNormalizeWorkspaceMode(in.WorkspaceMode)
	branch := strings.TrimSpace(in.TargetBranch)
	maxConc := in.MaxConcurrency
	if maxConc <= 0 {
		if wsMode == d1bWorkspaceShared && !in.WorkspaceAllowParallel {
			maxConc = 1
		} else {
			maxConc = 2
		}
	}
	verifyMode := domain.VerificationMode(strings.TrimSpace(in.VerificationMode))
	if verifyMode == "" {
		verifyMode = domain.VerifyAll
	}
	acceptMode := store.AcceptanceMode(strings.TrimSpace(in.AcceptanceMode))
	if acceptMode == "" {
		acceptMode = store.AcceptanceOnDemand
	}
	planMode := store.PlanReviewPolicy(strings.TrimSpace(in.PlanReviewMode))
	if planMode == "" {
		planMode = store.PlanReviewFirstReview
	}

	cmds := cleanCommands(in.Commands)
	parsed := parseChecklistText(in.ChecklistText)
	roleCfg := toRolesConfig(in.Roles)
	issues := make([]d1bValidationIssue, 0)

	if !tpl.Valid() {
		issues = append(issues, d1bValidationIssue{
			Field:     "template",
			Code:      "template_invalid",
			Message:   "Choose one of the four templates: checklist, goal, daemon, or explore.",
			MessageZh: "请选择有效的模板：清单、目标、常驻或探索。",
		})
	}
	if title == "" {
		issues = append(issues, d1bValidationIssue{
			Field:     "title",
			Code:      "title_required",
			Message:   "Enter a name for this iteration.",
			MessageZh: "请填写迭代名称。",
		})
	}
	if dir == "" {
		issues = append(issues, d1bValidationIssue{
			Field:     "directory",
			Code:      "directory_required",
			Message:   "Enter the project directory path.",
			MessageZh: "请填写项目目录路径。",
		})
	} else if !isAbsoluteDir(dir) {
		issues = append(issues, d1bValidationIssue{
			Field:     "directory",
			Code:      "directory_not_absolute",
			Message:   "Project directory must be an absolute path.",
			MessageZh: "项目目录请填写绝对路径（如 /workspace/app）。",
		})
	}
	if wsMode != d1bWorkspaceWorktree && wsMode != d1bWorkspaceShared && wsMode != d1bWorkspaceIsolated {
		issues = append(issues, d1bValidationIssue{
			Field:     "workspaceMode",
			Code:      "invalid_workspace_mode",
			Message:   "Choose a valid workspace mode.",
			MessageZh: "请选择有效的工作目录方式。",
		})
	}
	if wsMode == d1bWorkspaceWorktree && branch == "" {
		issues = append(issues, d1bValidationIssue{
			Field:     "targetBranch",
			Code:      "branch_required",
			Message:   "Enter the target branch for Git worktrees.",
			MessageZh: "使用工作树时请填写目标分支（如 main）。",
		})
	}
	if wsMode == d1bWorkspaceShared && in.WorkspaceAllowParallel && !in.WorkspaceAckConflictRisk {
		issues = append(issues, d1bValidationIssue{
			Field:     "workspaceAllowParallel",
			Code:      "shared_parallel_risk_unacked",
			Message:   "Confirm that concurrent tasks in a shared directory may overwrite each other's files.",
			MessageZh: "共用同一目录开启并行时，请先确认已知晓并发可能互相覆盖文件。",
		})
	}
	if !src.Manual && !src.GoalDecompose && !src.Explore && !src.Schedule && !src.External {
		issues = append(issues, d1bValidationIssue{
			Field:     "sources",
			Code:      "no_source_enabled",
			Message:   "Enable at least one task source.",
			MessageZh: "请至少开启一种任务来源。",
		})
	}

	checklistOnly := src.Manual && !src.GoalDecompose && !src.Explore && !src.Schedule && !src.External
	if checklistOnly && len(parsed.Tasks) == 0 && len(parsed.Errors) == 0 {
		issues = append(issues, d1bValidationIssue{
			Field:     "checklistText",
			Code:      "checklist_empty",
			Message:   "Add at least one task to the checklist.",
			MessageZh: "请至少填写一件任务。",
		})
	}
	if len(parsed.Errors) > 0 {
		issues = append(issues, d1bValidationIssue{
			Field:     "checklistText",
			Code:      "checklist_invalid",
			Message:   fmt.Sprintf("Fix %d error(s) in the checklist before starting.", len(parsed.Errors)),
			MessageZh: fmt.Sprintf("清单中有 %d 处格式或依赖错误，请先修正。", len(parsed.Errors)),
		})
	}

	if (src.GoalDecompose || stopCfg.WhenGoalAchieved) && direction == "" && src.GoalCriteria == "" {
		issues = append(issues, d1bValidationIssue{
			Field:     "direction",
			Code:      "goal_required",
			Message:   "Describe the goal or completion criteria so the manager knows what to plan.",
			MessageZh: "请填写目标或完成标准，让主智能体知道要拆解什么。",
		})
	}
	if src.Explore && direction == "" {
		issues = append(issues, d1bValidationIssue{
			Field:     "direction",
			Code:      "explore_direction_required",
			Message:   "Describe the exploration direction before starting.",
			MessageZh: "开启自主探索时，请先填写探索方向。",
		})
	}
	if src.ExploreMinReadyTasks < 0 {
		issues = append(issues, d1bValidationIssue{
			Field:     "sources.exploreMinReadyTasks",
			Code:      "invalid_explore_min_ready",
			Message:   "Low-queue threshold cannot be negative.",
			MessageZh: "快没活阈值不能为负数。",
		})
	}
	if src.ExploreBatchSize < 0 || src.ExploreBatchSize > 50 {
		issues = append(issues, d1bValidationIssue{
			Field:     "sources.exploreBatchSize",
			Code:      "invalid_explore_batch_size",
			Message:   "Tasks per exploration batch must be between 1 and 50.",
			MessageZh: "每次探索找活件数请在 1 到 50 之间。",
		})
	}

	if _, tzErr := time.LoadLocation(tz); tzErr != nil {
		issues = append(issues, d1bValidationIssue{
			Field:     "timezone",
			Code:      "invalid_timezone",
			Message:   fmt.Sprintf("Unknown timezone %q.", tz),
			MessageZh: fmt.Sprintf("无法识别时区「%s」。", tz),
		})
	}
	if maxConc > 32 {
		issues = append(issues, d1bValidationIssue{
			Field:     "maxConcurrency",
			Code:      "concurrency_too_high",
			Message:   "Concurrency must be between 1 and 32.",
			MessageZh: "同时执行件数请设在 1 到 32 之间。",
		})
	}
	if !verifyMode.Valid() {
		issues = append(issues, d1bValidationIssue{
			Field:     "verificationMode",
			Code:      "invalid_verification_mode",
			Message:   "Choose a valid verification mode.",
			MessageZh: "请选择有效的验收方式。",
		})
	}
	if !acceptMode.Valid() {
		issues = append(issues, d1bValidationIssue{
			Field:     "acceptanceMode",
			Code:      "invalid_acceptance_mode",
			Message:   "Choose a valid acceptance mode.",
			MessageZh: "请选择有效的接收方式。",
		})
	}
	if !planMode.Valid() {
		issues = append(issues, d1bValidationIssue{
			Field:     "planReviewMode",
			Code:      "invalid_plan_review_mode",
			Message:   "Choose a valid plan review mode.",
			MessageZh: "请选择有效的计划审核方式。",
		})
	}
	if in.WorkerDailyTokenLimit < 0 || in.ManagerDailyTokenLimit < 0 || in.ReviewerDailyTokenLimit < 0 || in.MaxTasks < 0 {
		issues = append(issues, d1bValidationIssue{
			Field:     "limits",
			Code:      "negative_limit",
			Message:   "Limits cannot be negative.",
			MessageZh: "各项上限不能为负数。",
		})
	}
	if in.MinQuotaRemaining < 0 || in.MinQuotaRemaining > 1 {
		issues = append(issues, d1bValidationIssue{
			Field:     "limits.minQuotaRemaining",
			Code:      "invalid_min_quota",
			Message:   "Minimum remaining quota ratio must be between 0 and 1.",
			MessageZh: "最低剩余额度比例请在 0 到 1 之间。",
		})
	}
	if !stopCfg.OnNewTaskAfterStop.Valid() {
		issues = append(issues, d1bValidationIssue{
			Field:     "stop.onNewTaskAfterStop",
			Code:      "invalid_after_stop_policy",
			Message:   "Choose a valid policy for new tasks after stop.",
			MessageZh: "请选择有效的停后新任务处理方式。",
		})
	}

	// Validate schedule rules and build next-run previews.
	schedPreviews := make([]d2aScheduleRulePreview, 0, len(in.ScheduleRules))
	seenRuleIDs := make(map[string]struct{}, len(in.ScheduleRules))
	for idx, rule := range in.ScheduleRules {
		rid := strings.TrimSpace(rule.ID)
		if rid == "" {
			rid = fmt.Sprintf("sched-%d", idx+1)
		}
		if !domain.StableIDRegexp.MatchString(rid) {
			issues = append(issues, d1bValidationIssue{
				Field:     fmt.Sprintf("scheduleRules[%d].id", idx),
				Code:      "invalid_schedule_id",
				Message:   fmt.Sprintf("Schedule rule #%d ID %q has invalid characters.", idx+1, rid),
				MessageZh: fmt.Sprintf("第 %d 条定时规则的编号「%s」格式不合法。", idx+1, rid),
			})
		}
		if _, dup := seenRuleIDs[rid]; dup {
			issues = append(issues, d1bValidationIssue{
				Field:     fmt.Sprintf("scheduleRules[%d].id", idx),
				Code:      "duplicate_schedule_id",
				Message:   fmt.Sprintf("Duplicate schedule rule ID %q.", rid),
				MessageZh: fmt.Sprintf("定时规则编号「%s」重复。", rid),
			})
		}
		seenRuleIDs[rid] = struct{}{}

		ruleTZ := strings.TrimSpace(rule.TZ)
		if ruleTZ == "" {
			ruleTZ = tz
		}
		prev := d2aPreviewSchedule(rule.Cron, rule.At, ruleTZ, now, 5)
		schedPreviews = append(schedPreviews, d2aScheduleRulePreview{
			ID:       rid,
			Valid:    prev.Valid,
			Timezone: prev.Timezone,
			NextRuns: prev.NextRuns,
			Error:    prev.Error,
			ErrorZh:  prev.ErrorZh,
		})
		if src.Schedule && !prev.Valid {
			issues = append(issues, d1bValidationIssue{
				Field:     fmt.Sprintf("scheduleRules[%d]", idx),
				Code:      "invalid_schedule_rule",
				Message:   fmt.Sprintf("Schedule rule #%d: %s", idx+1, prev.Error),
				MessageZh: fmt.Sprintf("第 %d 条定时规则：%s", idx+1, prev.ErrorZh),
			})
		}
		mode := strings.TrimSpace(rule.Mode)
		if mode == "" {
			mode = string(sources.ScheduleModeEnqueueTask)
		}
		if src.Schedule && mode == string(sources.ScheduleModeEnqueueTask) && strings.TrimSpace(rule.TaskTitle) == "" {
			issues = append(issues, d1bValidationIssue{
				Field:     fmt.Sprintf("scheduleRules[%d].taskTitle", idx),
				Code:      "schedule_task_title_required",
				Message:   fmt.Sprintf("Schedule rule #%d needs a task title.", idx+1),
				MessageZh: fmt.Sprintf("第 %d 条定时规则需要填写生成的任务标题。", idx+1),
			})
		}
	}

	profile := runprofile.RunProfile{
		PresetID: tpl,
		Sources:  src,
		Stop:     stopCfg,
		Limits: limits.Config{
			Timezone:                tz,
			Windows:                 in.Windows,
			DeadlineAt:              in.DeadlineAt,
			MaxTasks:                in.MaxTasks,
			ManagerDailyTokenLimit:  in.ManagerDailyTokenLimit,
			WorkerDailyTokenLimit:   in.WorkerDailyTokenLimit,
			ReviewerDailyTokenLimit: in.ReviewerDailyTokenLimit,
			MinQuotaRemaining:       in.MinQuotaRemaining,
		},
	}
	mgrReq := runprofile.ComputeManagerRequirement(profile)

	if err := roles.ValidateConfig(roleCfg, roles.Requirements{
		VerificationMode: verifyMode,
		NeedsManager:     mgrReq.Required,
	}); err != nil {
		addedRoleIssue := false
		if len(roleCfg.Worker) == 0 {
			addedRoleIssue = true
			issues = append(issues, d1bValidationIssue{
				Field:     "roles.worker",
				Code:      "worker_required",
				Message:   "Select at least one worker agent.",
				MessageZh: "请至少选择 1 个干活的智能体。",
			})
		}
		if verifyMode != domain.VerifyNone && len(roleCfg.Reviewer) == 0 {
			addedRoleIssue = true
			issues = append(issues, d1bValidationIssue{
				Field:     "roles.reviewer",
				Code:      "reviewer_required",
				Message:   "Select at least one reviewer agent, or switch verification to None.",
				MessageZh: "当前需要验收，请至少选择 1 个验收智能体，或把验收方式改为「不验」。",
			})
		}
		if mgrReq.Required && len(roleCfg.Manager) == 0 {
			addedRoleIssue = true
			enReasons := d2aManagerReasonsEn(mgrReq.Reasons)
			zhReasons := d2aManagerReasonsZh(mgrReq.Reasons)
			issues = append(issues, d1bValidationIssue{
				Field:     "roles.manager",
				Code:      "manager_required",
				Message:   fmt.Sprintf("Select a manager agent before starting (required by: %s).", strings.Join(enReasons, ", ")),
				MessageZh: fmt.Sprintf("当前开启的功能需要主智能体（%s），请先选择至少 1 个主智能体再启动。", strings.Join(zhReasons, "、")),
			})
		}
		if !addedRoleIssue {
			issues = append(issues, d1bValidationIssue{
				Field:     "roles",
				Code:      "roles_invalid",
				Message:   err.Error(),
				MessageZh: fmt.Sprintf("角色配置有误：%v", err),
			})
		}
	}

	authorizedAgents := collectAuthorizedAgents(roleCfg)
	purposes := domain.StartupGrantPurposes(verifyMode != domain.VerifyNone, len(roleCfg.Manager) > 0)

	summary := d1bPreviewSummary{
		Title:                  title,
		Template:               string(tpl),
		TaskCount:              len(parsed.Tasks),
		EdgeCount:              len(parsed.Edges),
		Host:                   host,
		Directory:              dir,
		WorkspaceMode:          wsMode,
		TargetBranch:           branch,
		Agents:                 authorizedAgents,
		Purposes:               purposes,
		Commands:               cmds,
		MaxConcurrency:         maxConc,
		WorkerDailyTokenLimit:  in.WorkerDailyTokenLimit,
		ManagerDailyTokenLimit: in.ManagerDailyTokenLimit,
		VerificationMode:       string(verifyMode),
		AcceptanceMode:         string(acceptMode),
		PlanReviewMode:         string(planMode),
	}

	var impact *d1bReauthImpact
	if in.PreviousScope != nil {
		impact = computeReauthImpact(*in.PreviousScope, summary)
	}

	return d2aPreviewResult{
		d1bPreviewResult: d1bPreviewResult{
			Valid:          len(issues) == 0,
			Issues:         issues,
			Parsed:         parsed,
			Summary:        summary,
			RequiresReauth: []string{"agents", "directory", "targetBranch", "commands"},
			NoReauthNeeded: []string{"maxConcurrency", "dailyLimits", "policies", "sources", "stop", "schedules", "title"},
			BaselineImpact: impact,
		},
		Sources:                  src,
		Stop:                     stopCfg,
		Timezone:                 tz,
		MaxTasks:                 in.MaxTasks,
		ReviewerDailyTokenLimit:  in.ReviewerDailyTokenLimit,
		WorkspaceAllowParallel:   wsMode == d1bWorkspaceShared && in.WorkspaceAllowParallel,
		WorkspaceAckConflictRisk: wsMode == d1bWorkspaceShared && in.WorkspaceAckConflictRisk,
		ManagerRequirement:       mgrReq,
		SchedulePreviews:         schedPreviews,
		Warnings:                 collectUnmatchedScopeWarnings(host, dir, src.ExploreAllowedScopes, src.ExploreForbiddenScopes),
	}
}

func collectUnmatchedScopeWarnings(host, dir string, allowed, forbidden []string) []string {
	h := strings.TrimSpace(host)
	if h != "" && h != "local" {
		return nil
	}
	var warnings []string
	for _, pat := range domain.FindUnmatchedScopePatterns(dir, allowed) {
		warnings = append(warnings, fmt.Sprintf("允许范围规则 %q 未匹配仓库内任何路径", pat))
	}
	for _, pat := range domain.FindUnmatchedScopePatterns(dir, forbidden) {
		warnings = append(warnings, fmt.Sprintf("禁止范围规则 %q 未匹配仓库内任何路径", pat))
	}
	return warnings
}

func d2aManagerReasonsEn(reasons []string) []string {
	out := make([]string, 0, len(reasons))
	for _, r := range reasons {
		switch r {
		case "sources.goalDecompose":
			out = append(out, "goal decomposition")
		case "sources.explore":
			out = append(out, "autonomous exploration")
		case "stop.whenGoalAchieved":
			out = append(out, "goal verification")
		default:
			out = append(out, r)
		}
	}
	return out
}

func d2aManagerReasonsZh(reasons []string) []string {
	out := make([]string, 0, len(reasons))
	for _, r := range reasons {
		switch r {
		case "sources.goalDecompose":
			out = append(out, "目标拆解")
		case "sources.explore":
			out = append(out, "自主探索")
		case "stop.whenGoalAchieved":
			out = append(out, "目标核对")
		default:
			out = append(out, r)
		}
	}
	return out
}

func (a *App) d2aHandleViewCreateStart(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	actor, err := RequireHumanViewActor(req)
	if err != nil {
		return nil, err
	}
	var in d2aCreateDraftInput
	if len(req.Params) == 0 || json.Unmarshal(req.Params, &in) != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid start iteration params", nil)
	}

	preview := d2aEvaluateCreateDraft(in, time.Now())
	if !preview.Valid {
		msg := "iteration configuration is incomplete"
		if len(preview.Issues) > 0 {
			msg = preview.Issues[0].Message
		}
		errData, _ := json.Marshal(map[string]any{
			"issues":             preview.Issues,
			"parsed":             preview.Parsed,
			"managerRequirement": preview.ManagerRequirement,
		})
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, msg, errData)
	}

	st, err := a.Store()
	if err != nil {
		return nil, err
	}

	iterID := generateIterationID()
	agentIDs := make([]string, 0, len(preview.Summary.Agents))
	for _, ag := range preview.Summary.Agents {
		agentIDs = append(agentIDs, ag.AgentID)
	}

	grantSummary := fmt.Sprintf("%s iteration", preview.Summary.Template)
	if preview.Summary.TaskCount > 0 {
		grantSummary = fmt.Sprintf("%s iteration (%d tasks)", preview.Summary.Template, preview.Summary.TaskCount)
	}

	grantParams := gatewayplugin.RequestScopeGrantParams{
		OperationID:   "iter-start:" + iterID,
		ScopeID:       iterID,
		Title:         preview.Summary.Title,
		Summary:       grantSummary,
		Host:          preview.Summary.Host,
		Roots:         []string{preview.Summary.Directory},
		Agents:        agentIDs,
		Purposes:      preview.Summary.Purposes,
		ApprovalToken: strings.TrimSpace(req.Context.ApprovalToken),
	}
	if len(preview.Summary.Commands.Prepare) > 0 || len(preview.Summary.Commands.Check) > 0 || len(preview.Summary.Commands.Post) > 0 {
		grantParams.Commands = &gatewayplugin.ScopeGrantCommands{
			Prepare: preview.Summary.Commands.Prepare,
			Check:   preview.Summary.Commands.Check,
			Post:    preview.Summary.Commands.Post,
		}
	}
	grantParams.Git = buildStartupGitGrant(preview.Summary, iterID)

	grantRes, err := a.requestStartupScopeGrant(ctx, grantParams)
	if err != nil {
		return nil, err
	}

	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID:                     iterID,
		Title:                  preview.Summary.Title,
		Direction:              strings.TrimSpace(in.Direction),
		Status:                 domain.IterationDraft,
		MaxConcurrency:         preview.Summary.MaxConcurrency,
		VerificationMode:       domain.VerificationMode(preview.Summary.VerificationMode),
		ManagerDailyTokenLimit: preview.Summary.ManagerDailyTokenLimit,
		WorkerDailyTokenLimit:  preview.Summary.WorkerDailyTokenLimit,
	}, "d2a:create:"+iterID, actor); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}

	// Persist full composable RunProfile (sources + stop + limits).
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

	// Persist workspace mode policy (git_worktree / shared_dir / isolated_dir).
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

	// Import initial checklist tasks when provided.
	if len(preview.Parsed.Tasks) > 0 {
		taskInputs := make([]ingest.TaskInput, 0, len(preview.Parsed.Tasks))
		for _, t := range preview.Parsed.Tasks {
			taskInputs = append(taskInputs, ingest.TaskInput{
				Line:               t.Line,
				ID:                 t.ID,
				Title:              t.Title,
				Description:        t.Description,
				AcceptanceCriteria: t.AcceptanceCriteria,
				Kind:               domain.TaskKindComplete,
				Source:             domain.SourceManual,
				Priority:           t.Priority,
				Originator:         actor,
				Status:             domain.TaskQueued,
			})
		}
		if _, err := ingest.BatchImport(ctx, st, ingest.ImportRequest{
			IterationID: iterID,
			DefaultSrc:  domain.SourceManual,
			Actor:       actor,
			EventPrefix: "d2a:import:" + iterID,
			Items:       taskInputs,
		}); err != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, fmt.Sprintf("import tasks: %v", err), nil)
		}
		if len(preview.Parsed.Edges) > 0 {
			if _, err := dag.ApplyUpdate(ctx, st, iterID, dag.GraphUpdate{
				Add: preview.Parsed.Edges,
			}, "d2a:dag:"+iterID, actor); err != nil {
				return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, fmt.Sprintf("apply dependencies: %v", err), nil)
			}
		}
	}

	roleCfg := toRolesConfig(in.Roles)
	if err := st.SaveRoleCandidates(ctx, iterID, roles.Flatten(roleCfg)); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, fmt.Sprintf("save roles: %v", err), nil)
	}

	// Persist manager config when manager is configured or goal/explore is enabled.
	if len(roleCfg.Manager) > 0 || preview.Sources.GoalDecompose || preview.Sources.Explore || preview.Stop.WhenGoalAchieved {
		mcfg := store.DefaultManagerConfig(iterID)
		mcfg.Cwd = preview.Summary.Directory
		mcfg.GrantID = grantRes.Grant.GrantID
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

	if vMgr, err := a.VerificationManager(); err == nil {
		if _, err := vMgr.SetPolicy(ctx, store.VerificationPolicy{
			IterationID: iterID,
			Mode:        domain.VerificationMode(preview.Summary.VerificationMode),
			UpdatedBy:   actor,
		}, actor, "d2a:vpolicy:"+iterID); err != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, fmt.Sprintf("set verification policy: %v", err), nil)
		}
	}

	if accMgr, err := a.AcceptanceManager(); err == nil {
		if _, err := accMgr.SetPolicy(ctx, store.AcceptancePolicy{
			IterationID: iterID,
			Mode:        store.AcceptanceMode(preview.Summary.AcceptanceMode),
			UpdatedBy:   actor,
		}, actor, "d2a:apolicy:"+iterID); err != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, fmt.Sprintf("set acceptance policy: %v", err), nil)
		}
	}

	prMgr, err := a.planReviewManager()
	if err != nil {
		return nil, err
	}
	if _, err := prMgr.SetPolicy(ctx, iterID, store.PlanReviewPolicy(preview.Summary.PlanReviewMode), actor, "d2a:prpolicy:"+iterID); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, fmt.Sprintf("set plan review policy: %v", err), nil)
	}
	// Approve initial human-provided checklist tasks at startup; for goal/explore without initial tasks,
	// leave the first manager-proposed plan to go through the configured plan review mode (default first_review).
	if len(preview.Parsed.Tasks) > 0 {
		allCmds := flattenCommands(preview.Summary.Commands)
		proposeRes, err := prMgr.ProposeVersion(ctx, planreview.ProposeInput{
			IterationID: iterID,
			Scope: &planreview.ScopeSnapshot{
				Agents:   agentIDs,
				Roots:    []string{preview.Summary.Directory},
				Purposes: preview.Summary.Purposes,
				Commands: allCmds,
			},
			CreatedBy:       actor,
			EventID:         "d2a:plan:propose:" + iterID,
			ForceNewVersion: true,
		})
		if err != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, fmt.Sprintf("propose initial plan: %v", err), nil)
		}
		if proposeRes.Version.Status != store.PlanVersionApproved {
			if _, err := prMgr.ApproveVersion(ctx, planreview.DecideInput{
				IterationID:         iterID,
				VersionNo:           proposeRes.Version.VersionNo,
				ExpectedFingerprint: proposeRes.Version.PlanFingerprint,
				HumanActor:          actor,
				Note:                "approved via startup preview",
				EventID:             "d2a:plan:approve:" + iterID,
			}); err != nil {
				return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, fmt.Sprintf("approve initial plan: %v", err), nil)
			}
		}
	}

	// Persist schedule rules if configured.
	scheduleCount := 0
	if preview.Sources.Schedule && len(in.ScheduleRules) > 0 {
		if schedSrcMgr, sErr := a.scheduleManager(); sErr == nil {
			for idx, rule := range in.ScheduleRules {
				rid := strings.TrimSpace(rule.ID)
				if rid == "" {
					rid = fmt.Sprintf("sched-%d", idx+1)
				}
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
				scheduleCount++
			}
		}
	}

	schedMgr, err := a.SchedulerManager()
	if err != nil {
		return nil, err
	}
	dispatchCfg := store.DispatchConfig{
		IterationID:       iterID,
		Host:              preview.Summary.Host,
		Cwd:               preview.Summary.Directory,
		RepoRoot:          preview.Summary.Directory,
		BaseRef:           preview.Summary.TargetBranch,
		UseWorktree:       preview.Summary.WorkspaceMode == d1bWorkspaceWorktree,
		GrantID:           grantRes.Grant.GrantID,
		ScopeID:           iterID,
		Purpose:           "work",
		ApprovedAgents:    agentIDs,
		HasApprovedAgents: true,
	}
	if _, err := schedMgr.SaveDispatchConfig(ctx, dispatchCfg); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, fmt.Sprintf("save dispatch config: %v", err), nil)
	}

	curIter, err := st.GetIteration(ctx, iterID)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, fmt.Sprintf("reload iteration: %v", err), nil)
	}
	updated, err := st.UpdateIterationStatus(ctx, iterID, curIter.Version, domain.IterationRunning, "d2a:start:"+iterID, actor)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, fmt.Sprintf("mark iteration running: %v", err), nil)
	}
	a.replayPendingGrantEvent(ctx, iterID, false)
	if retroMgr, rErr := a.RetrospectiveManager(); rErr == nil {
		retroMgr.EnsureIntervalScheduled(ctx, iterID)
	}

	dispatchedCount := 0
	if len(preview.Parsed.Tasks) > 0 {
		wakeRes, wakeErr := schedMgr.Wake(ctx, scheduler.WakeRequest{
			IterationID: iterID,
			Reason:      "iteration_started",
			Actor:       actor,
		})
		if wakeErr == nil {
			dispatchedCount = len(wakeRes.Dispatched)
		}
	} else if rpMgr, rpErr := a.RunProfileManager(); rpErr == nil {
		// Best-effort evaluate for goal/explore/daemon (triggers planner decompose/explore or enters sleep).
		_, _ = rpMgr.Evaluate(ctx, iterID, actor)
	}

	latestSeq, _ := st.LatestEventSeq(ctx)
	a.createDraftStore().Clear(actor)
	_, _ = a.PublishUIEvent(ctx, "state.changed", map[string]any{
		"reason":      "iteration.started",
		"iterationId": iterID,
		"revision":    a.viewHub().Revision(),
		"latestSeq":   latestSeq,
	})

	return map[string]any{
		"iterationId":     updated.ID,
		"grantId":         grantRes.Grant.GrantID,
		"status":          string(updated.Status),
		"template":        preview.Summary.Template,
		"taskCount":       preview.Summary.TaskCount,
		"dispatchedCount": dispatchedCount,
		"scheduleCount":   scheduleCount,
		"warnings":        preview.Warnings,
		"revision":        a.viewHub().Revision(),
		"latestSeq":       latestSeq,
	}, nil
}
