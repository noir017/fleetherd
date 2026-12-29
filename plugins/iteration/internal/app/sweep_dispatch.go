package app

import (
	"context"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
)

func init() {
	registerSweep("r1.dispatch", OrderSweepDispatch, sweepDispatch)
}

// sweepDispatch fills free slots, and lets the run profile see whether the iteration is done, waits, or sleeps.
func sweepDispatch(ctx context.Context, a *App, it domain.Iteration) error {
	st, err := a.Store()
	if err != nil {
		return err
	}
	if _, ok, err := st.GetRunProfile(ctx, it.ID); err != nil {
		return err
	} else if ok {
		mgr, err := a.RunProfileManager()
		if err != nil {
			return err
		}
		res, err := mgr.Evaluate(ctx, it.ID, "sweep")
		if err == nil {
			a.standing().remember(it.ID, res)
		}
		return err
	}
	mgr, err := a.SchedulerManager()
	if err != nil {
		return err
	}
	_, err = mgr.Wake(ctx, scheduler.WakeRequest{IterationID: it.ID, Reason: "sweep"})
	return err
}
