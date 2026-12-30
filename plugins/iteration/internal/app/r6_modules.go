package app

import (
	"context"
	"errors"
	"fmt"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

func init() {
	registerHousekeeping("r6.fallback", mergeFallbacksBack)
	registerHousekeeping("r1.reclaim", func(_ context.Context, a *App) error {
		a.reclaimLanded()
		return nil
	})
}

// mergeFallbacksBack takes what waits on a branch of its own to the target branch once the person's directory is out of
// the way, also after the iteration is done. Paused or terminated, it is left where it is.
func mergeFallbacksBack(ctx context.Context, a *App) error {
	st, err := a.Store()
	if err != nil {
		return err
	}
	holds, err := st.ListActiveLandingFallbackHolds(ctx, "")
	if err != nil || len(holds) == 0 {
		return err
	}
	mgr, err := a.LandingManager()
	if err != nil {
		return err
	}
	var errs []error
	for _, h := range holds {
		it, err := st.GetIteration(ctx, h.IterationID)
		if err != nil || it.Status != domain.IterationRunning && it.Status != domain.IterationCompleted {
			continue
		}
		res, err := mgr.RetryFallback(ctx, h.IterationID, "system:fallback")
		if err != nil {
			errs = append(errs, fmt.Errorf("merge %s back: %w", h.FallbackBranch, err))
		}
		if res.Merged {
			a.reportMergedBack(ctx, h.IterationID)
			a.nudge(h.IterationID) // what waited for it to be merged can start
			a.viewHub().NotifyStoreChange()
			_, _ = a.badgeHub().SyncNow(ctx)
		}
	}
	return errors.Join(errs...)
}
