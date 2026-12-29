package runprofile

import (
	"fmt"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/limits"
)

var allEditableFields = []string{
	"sources.manual",
	"sources.goalDecompose",
	"sources.explore",
	"sources.schedule",
	"sources.external",
	"sources.goalCriteria",
	"sources.exploreMinReadyTasks",
	"sources.exploreBatchSize",
	"sources.exploreAllowedScopes",
	"sources.exploreForbiddenScopes",
	"stop.whenQueueDrained",
	"stop.whenGoalAchieved",
	"stop.whenExploreExhausted",
	"stop.exploreMaxEmptyPasses",
	"stop.whenLimitsReached",
	"stop.sleepWhenIdle",
	"stop.onNewTaskAfterStop",
	"limits.timezone",
	"limits.windows",
	"limits.deadlineAt",
	"limits.maxTasks",
	"limits.managerDailyTokenLimit",
	"limits.workerDailyTokenLimit",
	"limits.reviewerDailyTokenLimit",
	"limits.minQuotaRemaining",
	"limits.agentMinQuota",
}

// ListPresets returns the four pre-filled templates in canonical UI display order.
// Every field filled by a preset remains independently editable after selection.
func ListPresets() []PresetTemplate {
	return []PresetTemplate{
		presetChecklist(),
		presetGoal(),
		presetDaemon(),
		presetExplore(),
	}
}

func GetPreset(id PresetID) (PresetTemplate, bool) {
	switch id {
	case PresetChecklist:
		return presetChecklist(), true
	case PresetGoal:
		return presetGoal(), true
	case PresetDaemon:
		return presetDaemon(), true
	case PresetExplore:
		return presetExplore(), true
	default:
		return PresetTemplate{}, false
	}
}

func BuildProfileFromPreset(iterationID string, id PresetID) (RunProfile, error) {
	tpl, ok := GetPreset(id)
	if !ok {
		return RunProfile{}, fmt.Errorf("%w: %q", ErrUnknownPreset, id)
	}
	lim := tpl.Limits
	lim.IterationID = strings.TrimSpace(iterationID)
	return RunProfile{
		IterationID: strings.TrimSpace(iterationID),
		PresetID:    tpl.ID,
		Sources:     tpl.Sources,
		Stop:        tpl.Stop,
		Limits:      lim,
	}, nil
}

func DefaultProfile(iterationID string) RunProfile {
	p, _ := BuildProfileFromPreset(iterationID, PresetChecklist)
	p.PresetID = ""
	return p
}

func presetChecklist() PresetTemplate {
	return PresetTemplate{
		ID:          PresetChecklist,
		Name:        "清单",
		Description: "按给定任务清单执行，全部完成后自然收尾；不需要主智能体。",
		Sources: SourcesConfig{
			Manual: true,
		},
		Stop: StopConfig{
			WhenQueueDrained:   true,
			WhenLimitsReached:  true,
			OnNewTaskAfterStop: AfterStopReject,
		},
		Limits: limits.Config{
			Timezone: "UTC",
		},
		NeedsManagerByDefault: false,
		AfterStopDescription:  "停下后拒绝新任务入队，需要新建迭代或由人工显式重开。",
		EditableFields:        append([]string(nil), allEditableFields...),
	}
}

func presetGoal() PresetTemplate {
	return PresetTemplate{
		ID:          PresetGoal,
		Name:        "目标",
		Description: "由主智能体按目标拆解任务，队列清空后拿证据核对目标，核验达标才自然收尾。",
		Sources: SourcesConfig{
			Manual:        true,
			GoalDecompose: true,
		},
		Stop: StopConfig{
			WhenGoalAchieved:   true,
			WhenLimitsReached:  true,
			OnNewTaskAfterStop: AfterStopQueuePending,
		},
		Limits: limits.Config{
			Timezone: "UTC",
		},
		NeedsManagerByDefault: true,
		AfterStopDescription:  "达标停下后来新任务先记为待审核（pending_approval），不自动推翻已核验达标，待人确认后重开。",
		EditableFields:        append([]string(nil), allEditableFields...),
	}
}

func presetDaemon() PresetTemplate {
	return PresetTemplate{
		ID:          PresetDaemon,
		Name:        "常驻",
		Description: "接收手动、定时与外部投递任务；没活时休眠不空转，来新活自动唤醒；不需要主智能体。",
		Sources: SourcesConfig{
			Manual:   true,
			Schedule: true,
			External: true,
		},
		Stop: StopConfig{
			WhenLimitsReached:  true,
			SleepWhenIdle:      true,
			OnNewTaskAfterStop: AfterStopReopen,
		},
		Limits: limits.Config{
			Timezone: "UTC",
		},
		NeedsManagerByDefault: false,
		AfterStopDescription:  "空闲休眠或非人工终止收尾后，来新任务自动唤醒/重开（人工终止的迭代绝不复活）。",
		EditableFields:        append([]string(nil), allEditableFields...),
	}
}

func presetExplore() PresetTemplate {
	return PresetTemplate{
		ID:          PresetExplore,
		Name:        "探索",
		Description: "就绪任务不足时由主智能体按方向与范围自主找活，受任务上限与退避保护约束，无新活或到限后自然收尾。",
		Sources: SourcesConfig{
			Manual:               true,
			Explore:              true,
			ExploreMinReadyTasks: 2,
			ExploreBatchSize:     3,
		},
		Stop: StopConfig{
			WhenExploreExhausted:  true,
			ExploreMaxEmptyPasses: 1,
			WhenLimitsReached:     true,
			OnNewTaskAfterStop:    AfterStopQueuePending,
		},
		Limits: limits.Config{
			Timezone: "UTC",
			MaxTasks: 20,
		},
		NeedsManagerByDefault: true,
		AfterStopDescription:  "探索到限或无新活收尾后，来新任务暂存待人决定，避免无上限继续探索。",
		EditableFields:        append([]string(nil), allEditableFields...),
	}
}

// ComputeManagerRequirement determines purely from enabled settings (never from PresetID)
// whether a manager role candidate is required.
func ComputeManagerRequirement(profile RunProfile) ManagerRequirement {
	var reasons []string
	var labels []string
	if profile.Sources.GoalDecompose {
		reasons = append(reasons, "sources.goalDecompose")
		labels = append(labels, "目标拆解")
	}
	if profile.Sources.Explore {
		reasons = append(reasons, "sources.explore")
		labels = append(labels, "自主探索")
	}
	if profile.Stop.WhenGoalAchieved {
		reasons = append(reasons, "stop.whenGoalAchieved")
		labels = append(labels, "目标达标核对")
	}
	if len(reasons) == 0 {
		return ManagerRequirement{
			Required: false,
			Message:  "当前配置未启用依赖主智能体的功能，无需配置主智能体。",
		}
	}
	return ManagerRequirement{
		Required: true,
		Reasons:  reasons,
		Message:  fmt.Sprintf("已启用 %s，启动前必须至少配置 1 个主智能体候选。", strings.Join(labels, "、")),
	}
}

// NormalizeProfile fills safe defaults on zero-valued sub-fields without changing user choices.
func NormalizeProfile(profile RunProfile) RunProfile {
	if profile.Sources.Explore {
		if profile.Sources.ExploreMinReadyTasks <= 0 {
			profile.Sources.ExploreMinReadyTasks = 2
		}
		if profile.Sources.ExploreBatchSize <= 0 {
			profile.Sources.ExploreBatchSize = 3
		}
	}
	if profile.Stop.WhenExploreExhausted && profile.Stop.ExploreMaxEmptyPasses <= 0 {
		profile.Stop.ExploreMaxEmptyPasses = 1
	}
	if profile.Stop.OnNewTaskAfterStop == "" {
		if profile.Stop.SleepWhenIdle {
			profile.Stop.OnNewTaskAfterStop = AfterStopReopen
		} else {
			profile.Stop.OnNewTaskAfterStop = AfterStopReject
		}
	}
	if strings.TrimSpace(profile.Limits.Timezone) == "" {
		profile.Limits.Timezone = "UTC"
	}
	profile.Limits.IterationID = strings.TrimSpace(profile.IterationID)
	return profile
}

// ValidateProfile checks structural consistency of the three composable groups.
func ValidateProfile(profile RunProfile, direction string) []ValidationIssue {
	var issues []ValidationIssue
	if profile.PresetID != "" && !profile.PresetID.Valid() {
		issues = append(issues, ValidationIssue{
			Code:    "invalid_preset",
			Field:   "presetId",
			Message: fmt.Sprintf("未知模板 %q", profile.PresetID),
		})
	}
	if !profile.Sources.Manual && !profile.Sources.GoalDecompose && !profile.Sources.Explore &&
		!profile.Sources.Schedule && !profile.Sources.External {
		issues = append(issues, ValidationIssue{
			Code:    "no_task_source",
			Field:   "sources",
			Message: "至少启用一种任务来源（manual/goalDecompose/explore/schedule/external）。",
		})
	}
	if !profile.Stop.OnNewTaskAfterStop.Valid() {
		issues = append(issues, ValidationIssue{
			Code:    "invalid_after_stop_policy",
			Field:   "stop.onNewTaskAfterStop",
			Message: fmt.Sprintf("停后新任务策略无效：%q（仅支持 reject、reopen、queue_pending）", profile.Stop.OnNewTaskAfterStop),
		})
	}
	if !profile.Stop.WhenQueueDrained && !profile.Stop.WhenGoalAchieved &&
		!profile.Stop.WhenExploreExhausted && !profile.Stop.WhenLimitsReached &&
		!profile.Stop.SleepWhenIdle {
		issues = append(issues, ValidationIssue{
			Code:    "no_stop_or_sleep_policy",
			Field:   "stop",
			Message: "至少启用一种结束条件或空闲休眠（sleepWhenIdle）。",
		})
	}
	if profile.Sources.Explore && strings.TrimSpace(direction) == "" {
		issues = append(issues, ValidationIssue{
			Code:    "explore_requires_direction",
			Field:   "direction",
			Message: "开启自主探索时必须设置迭代方向（direction），避免无边界探索。",
		})
	}
	if profile.Stop.WhenGoalAchieved &&
		strings.TrimSpace(profile.Sources.GoalCriteria) == "" &&
		strings.TrimSpace(direction) == "" {
		issues = append(issues, ValidationIssue{
			Code:    "goal_requires_criteria_or_direction",
			Field:   "sources.goalCriteria",
			Message: "开启目标达标停止条件时，必须提供目标条件（goalCriteria）或迭代方向（direction）。",
		})
	}
	if profile.Sources.ExploreMinReadyTasks < 0 || profile.Sources.ExploreBatchSize < 0 {
		issues = append(issues, ValidationIssue{
			Code:    "invalid_explore_knobs",
			Field:   "sources",
			Message: "探索就绪阈值与单批数量不能为负数。",
		})
	}
	if profile.Stop.ExploreMaxEmptyPasses < 0 {
		issues = append(issues, ValidationIssue{
			Code:    "invalid_explore_max_empty",
			Field:   "stop.exploreMaxEmptyPasses",
			Message: "探索连续空轮上限不能为负数。",
		})
	}
	if _, _, err := limits.ValidateTimezone(profile.Limits.Timezone); err != nil {
		issues = append(issues, ValidationIssue{
			Code:    "invalid_timezone",
			Field:   "limits.timezone",
			Message: err.Error(),
		})
	}
	if err := limits.ValidateWindows(profile.Limits.Windows); err != nil {
		issues = append(issues, ValidationIssue{
			Code:    "invalid_windows",
			Field:   "limits.windows",
			Message: err.Error(),
		})
	}
	if profile.Limits.MaxTasks < 0 || profile.Limits.DeadlineAt < 0 ||
		profile.Limits.ManagerDailyTokenLimit < 0 || profile.Limits.WorkerDailyTokenLimit < 0 ||
		profile.Limits.ReviewerDailyTokenLimit < 0 {
		issues = append(issues, ValidationIssue{
			Code:    "invalid_limits",
			Field:   "limits",
			Message: "运行限制数值不能为负数。",
		})
	}
	return issues
}
