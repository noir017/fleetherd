package app

import (
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/runprofile"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// r7OptionValues is the single canonical option value catalog shared with web/src/core/option-values.json.
type r7OptionValues struct {
	AcceptanceMode   []string `json:"acceptanceMode"`
	VerificationMode []string `json:"verificationMode"`
	PlanReviewMode   []string `json:"planReviewMode"`
	WorkspaceMode    []string `json:"workspaceMode"`
	AfterStopPolicy  []string `json:"afterStopPolicy"`
	ScheduleMode     []string `json:"scheduleMode"`
	ScheduleKind     []string `json:"scheduleKind"`
	ScheduleOverlap  []string `json:"scheduleOverlap"`
	Template         []string `json:"template"`
}

func canonicalOptionValues() r7OptionValues {
	return r7OptionValues{
		AcceptanceMode: []string{
			string(store.AcceptanceOnDemand),
			string(store.AcceptanceAllConfirm),
			string(store.AcceptanceAuto),
		},
		VerificationMode: []string{
			string(domain.VerifyAll),
			string(domain.VerifyOnDemand),
			string(domain.VerifyNone),
		},
		PlanReviewMode: []string{
			string(store.PlanReviewFirstReview),
			string(store.PlanReviewEveryChange),
			string(store.PlanReviewAuto),
		},
		WorkspaceMode: []string{
			d1bWorkspaceWorktree,
			d1bWorkspaceShared,
			d1bWorkspaceIsolated,
		},
		AfterStopPolicy: []string{
			string(runprofile.AfterStopReject),
			string(runprofile.AfterStopQueuePending),
			string(runprofile.AfterStopReopen),
		},
		ScheduleMode: []string{
			"enqueue_task",
			"wake_iteration",
		},
		ScheduleKind: []string{
			"cron",
			"at",
		},
		ScheduleOverlap: []string{
			"skip",
			"coalesce",
		},
		Template: []string{
			string(runprofile.PresetChecklist),
			string(runprofile.PresetGoal),
			string(runprofile.PresetDaemon),
			string(runprofile.PresetExplore),
		},
	}
}
