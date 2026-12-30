package reconcile

import (
	"context"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/acceptance"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/execution"
	"github.com/noir017/fleetherd/plugins/iteration/internal/lifecycle"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planner"
	"github.com/noir017/fleetherd/plugins/iteration/internal/rework"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/verification"
)

// LandingReconciler is the extension seam reserved for C4d (merge/landing).
// Once C4d lands, it can register a LandingReconciler with the coordinator so
// startup and event-gap reconciliation automatically converge in-flight landings
// (e.g. pending_landing / conflict-resolution sessions) before scheduler wake.
type LandingReconciler interface {
	Name() string
	ReconcileLanding(ctx context.Context, iterationID string) (LandingReconcileStats, error)
}

// LandingReconcileStats summarizes C4d landing reconciliation work for one iteration.
type LandingReconcileStats struct {
	Checked  int `json:"checked"`
	Resumed  int `json:"resumed"`
	Finished int `json:"finished"`
	Errors   int `json:"errors"`
}

// LimitsReconciler is the extension seam for C7a run-limits trigger reconciliation.
type LimitsReconciler interface {
	ReconcileTriggers(ctx context.Context) error
}

// RunProfileReconciler is the extension seam for C7b run-profile startup/gap reconciliation.
type RunProfileReconciler interface {
	ReconcileStartup(ctx context.Context) error
}

// Dependencies holds the store and sibling module managers orchestrated by Coordinator.
type Dependencies struct {
	Store        *store.Store
	Execution    *execution.Manager
	Verification *verification.Manager
	Acceptance   *acceptance.Manager
	Rework       *rework.Manager
	Planner      *planner.Manager
	Lifecycle    *lifecycle.Manager
	Scheduler    *scheduler.Manager
	Landing      LandingReconciler
	Limits       LimitsReconciler
	RunProfile   RunProfileReconciler
	AskRecovery  AskRecovery
	// RecheckInputs may be nil: then an accepted result is looked at where it was made.
	RecheckInputs RecheckInputs
	LeaveBehind     LeaveBehind
	Now           func() time.Time
}

// LeaveBehind calls off all there is of a task that is left behind (store.IsLeftBehind) and puts it before the person.
type LeaveBehind func(ctx context.Context, task domain.Task) error

// Report summarizes one full or pipeline reconciliation pass.
type Report struct {
	TriggerKind          string                        `json:"triggerKind"`
	Reason               string                        `json:"reason,omitempty"`
	Execution            *execution.ReconcileReport    `json:"execution,omitempty"`
	Verification         *verification.ReconcileReport `json:"verification,omitempty"`
	Rework               *rework.ReconcileReport       `json:"rework,omitempty"`
	Planner              *planner.ReconcileReport      `json:"planner,omitempty"`
	Lifecycle            *lifecycle.StartupReconcileReport `json:"lifecycle,omitempty"`
	Scheduler            *scheduler.RecoverReport      `json:"scheduler,omitempty"`
	VerificationsStarted int                           `json:"verificationsStarted"`
	AcceptancesProcessed int                           `json:"acceptancesProcessed"`
	ReworksTriggered     int                           `json:"reworksTriggered"`
	Landing              LandingReconcileStats         `json:"landing,omitempty"`
	LimitsReconciled     bool                          `json:"limitsReconciled,omitempty"`
	RunProfileReconciled bool                          `json:"runProfileReconciled,omitempty"`
	Errors               int                           `json:"errors"`
}

// SubscribeFunc abstracts gateway events.subscribe({ source, after? }).
type SubscribeFunc func(ctx context.Context, source, afterCursor string) (newCursor string, err error)

// ResumeReport summarizes cursor-based event subscription catch-up on startup.
type ResumeReport struct {
	Resumed int `json:"resumed"`
	Skipped int `json:"skipped"`
	Errors  int `json:"errors"`
}
