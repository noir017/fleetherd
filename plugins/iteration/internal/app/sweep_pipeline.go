package app

import (
	"context"
	"errors"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

func init() {
	registerSweep("r1.sessions", OrderSweepLease, sweepSessions)
	registerSweep("r1.pipeline", OrderSweepPipeline, sweepPipeline)
	registerSweep("r1.reclaim", OrderSweepPipeline+50, func(_ context.Context, a *App, _ domain.Iteration) error {
		a.reclaimLanded()
		return nil
	})
}

// sweepSessions asks the gateway about the sessions on record as running: an end that was announced while the plugin
// could not deal with it would never be announced again. It also keeps the main agent's lease while its turn lasts.
func sweepSessions(ctx context.Context, a *App, it domain.Iteration) error {
	if _, err := a.TopicsClient(); err != nil {
		return nil
	}
	var errs []error
	if mgr, err := a.ExecutionManager(); err == nil {
		errs = append(errs, mgr.ReconcileIteration(ctx, it.ID))
	}
	if mgr, err := a.VerificationManager(); err == nil {
		errs = append(errs, mgr.ReconcileIteration(ctx, it.ID))
	}
	if mgr, err := a.ReworkManager(); err == nil {
		errs = append(errs, mgr.ReconcileIteration(ctx, it.ID))
	}
	if mgr, err := a.PlannerManager(); err == nil {
		errs = append(errs, mgr.ReconcileIteration(ctx, it.ID))
	}
	if mgr, err := a.SchedulerManager(); err == nil {
		errs = append(errs, mgr.SettleClaims(ctx, it.ID), mgr.AdoptRunning(ctx, it.ID))
	}
	return errors.Join(errs...)
}

// sweepPipeline gives every open task a job of its own, so that one that lands for minutes holds up nobody else.
func sweepPipeline(ctx context.Context, a *App, it domain.Iteration) error {
	st, err := a.Store()
	if err != nil {
		return err
	}
	tasks, err := st.ListTasks(ctx, it.ID)
	if err != nil {
		return err
	}
	for _, t := range tasks {
		if t.NeedsRecheck && (t.Status == domain.TaskAccepted || t.Status == domain.TaskQueued) {
			a.nudgeTask(it.ID, t.ID)
			continue
		}
		switch t.Status {
		case domain.TaskQueued, domain.TaskRunning, domain.TaskVerifying, domain.TaskPendingAccept, domain.TaskReopened, domain.TaskFailed, domain.TaskBlocked:
			if t.Status != domain.TaskQueued || t.CurrentAttempt > 0 {
				a.nudgeTask(it.ID, t.ID)
			}
		}
	}
	return nil
}

// nudgeTask takes one task as far as it goes, in the background, and then lets the iteration use what became free.
func (a *App) nudgeTask(iterationID, taskID string) {
	if iterationID == "" || taskID == "" {
		return
	}
	a.background().do("task:"+iterationID+"/"+taskID, func(ctx context.Context) {
		if a.background().held(iterationID) {
			return // the sweep comes back to it
		}
		coord, err := a.ReconcileCoordinator()
		if err != nil {
			return
		}
		moved, err := coord.SettleTask(ctx, iterationID, taskID)
		a.logSweepError("task "+iterationID+"/"+taskID, err)
		if moved {
			a.nudge(iterationID)
			a.publishTaskChanged(ctx, "task.settled", iterationID, taskID)
		}
	})
}

func (a *App) taskSettled(ctx context.Context, iterationID, taskID string) (bool, error) {
	coord, err := a.ReconcileCoordinator()
	if err != nil {
		return false, err
	}
	return coord.Settled(ctx, iterationID, taskID)
}

// recoverLandings brings every landing that was cut off to an end, also those of iterations that no longer run.
func (a *App) recoverLandings() {
	a.background().do("landings", func(ctx context.Context) {
		mgr, err := a.LandingManager()
		if err != nil {
			return
		}
		_, err = mgr.Recover(ctx)
		a.logSweepError("landings", err)
		a.reclaimLanded()
		if arts, err := a.artifactManager(); err == nil {
			a.logSweepError("snapshots", arts.DropStaleSnapshots(ctx))
		}
	})
}

func (a *App) reclaimLanded() {
	a.background().do("reclaim", func(ctx context.Context) {
		if mgr, err := a.LandingManager(); err == nil {
			a.logSweepError("reclaim", mgr.ReclaimLanded(ctx))
		}
	})
}
