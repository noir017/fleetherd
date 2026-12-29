package sources

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planreview"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

var (
	ErrInvalidSourceInput = errors.New("invalid source input")
	ErrUnauthorizedCaller = errors.New("unauthorized external caller")
	ErrImpersonation      = errors.New("impersonation rejected")
	ErrScopeViolation     = errors.New("scope or authority violation")
	ErrHumanActorRequired = errors.New("human actor is required")
)

type ScheduleMode string

const (
	ScheduleModeEnqueueTask   ScheduleMode = "enqueue_task"
	ScheduleModeWakeIteration ScheduleMode = "wake_iteration"
)

func (m ScheduleMode) Valid() bool {
	switch m {
	case ScheduleModeEnqueueTask, ScheduleModeWakeIteration:
		return true
	default:
		return false
	}
}

type OverlapPolicy string

const (
	OverlapSkip     OverlapPolicy = "skip"
	OverlapCoalesce OverlapPolicy = "coalesce"
)

func (p OverlapPolicy) Valid() bool {
	switch p {
	case OverlapSkip, OverlapCoalesce:
		return true
	default:
		return false
	}
}

type CallerKind string

const (
	CallerKindPlugin CallerKind = "plugin"
	CallerKindAgent  CallerKind = "agent"
)

func (k CallerKind) Valid() bool {
	switch k {
	case CallerKindPlugin, CallerKindAgent:
		return true
	default:
		return false
	}
}

func validateHumanActor(actor string) error {
	a := strings.TrimSpace(actor)
	if a == "" {
		return fmt.Errorf("%w: empty actor", ErrHumanActorRequired)
	}
	lower := strings.ToLower(a)
	for _, forbidden := range []string{"auto:", "plugin:", "agent:", "system:", "schedule:"} {
		if strings.HasPrefix(lower, forbidden) {
			return fmt.Errorf("%w: non-human actor %q is not permitted", ErrHumanActorRequired, actor)
		}
	}
	return nil
}

// proposeInScopePlan submits the updated task list through the unified plan review pipeline
// while preserving the active approved plan's Scope so in-scope additions auto-approve under
// auto / post-first-review policies without human clicks.
// arrived is how a task came in: see store.ArrivalTx.
type arrived struct{ held, revives bool }

// goOn has an iteration that was done go on with the task that was brought to it, once that is in its plan. With a plan
// that still waits for the person, their yes does (store.DecidePlanVersionTx).
func (a arrived) goOn(ctx context.Context, st *store.Store, pm *planreview.Manager, task domain.Task, actor string) (dispatchable bool, err error) {
	if a.held {
		return false, nil
	}
	ok, _, err := pm.CanDispatchTask(ctx, task.IterationID, task.ID)
	if err != nil || !ok || !a.revives {
		return ok, err
	}
	_, err = st.ReopenCompletedIteration(ctx, task.IterationID, actor, "new_task_arrived:"+string(task.Source))
	return true, err
}

func proposeInScopePlan(
	ctx context.Context,
	pm *planreview.Manager,
	iterationID, createdBy, eventID string,
) (planreview.ProposeResult, bool, error) {
	var preservedScope *planreview.ScopeSnapshot
	dp, err := pm.DispatchablePlan(ctx, iterationID)
	if err != nil {
		return planreview.ProposeResult{}, false, err
	}
	if dp.ActiveSnapshot != nil {
		s := dp.ActiveSnapshot.Scope
		preservedScope = &s
	}

	res, err := pm.ProposeVersion(ctx, planreview.ProposeInput{
		IterationID: iterationID,
		Scope:       preservedScope,
		CreatedBy:   createdBy,
		EventID:     eventID,
	})
	if err != nil {
		return planreview.ProposeResult{}, false, err
	}
	return res, !res.RequiresHuman && res.ActiveVersionNo > 0, nil
}
