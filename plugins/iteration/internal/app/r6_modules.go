package app

import (
	"context"
	"fmt"
	"sync"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/landing"
	"github.com/noir017/fleetherd/plugins/iteration/internal/worktree"
)

const (
	r6SweepInterval          = 10 * time.Second
	r6OrphanWorktreeGraceAge = 60 * time.Second
	r6SweeperKey             = "r6.maintenance_sweeper"
)

func init() {
	registerModule("r6", registerR6Modules)
}

func registerR6Modules(r *Registry, a *App) {
	r.RegisterStartup("r6.sweep.start", OrderStartupRecover+110, func(ctx context.Context, _ *gatewayplugin.Plugin) error {
		a.r6Sweeper().start(func(sweepCtx context.Context) {
			a.runR6MaintenanceSweep(sweepCtx)
		})
		return nil
	})
	r.RegisterShutdown("r6.sweep.stop", OrderShutdownStopBG+5, func(context.Context) error {
		if v, ok := a.service(r6SweeperKey); ok {
			v.(*r6MaintenanceSweeper).stop()
		}
		return nil
	})
}

type r6MaintenanceSweeper struct {
	mu     sync.Mutex
	cancel context.CancelFunc
	done   chan struct{}
}

func (s *r6MaintenanceSweeper) start(fn func(context.Context)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.cancel != nil {
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	s.cancel = cancel
	s.done = done
	go func() {
		defer close(done)
		fn(ctx)
		t := time.NewTicker(r6SweepInterval)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				fn(ctx)
			}
		}
	}()
}

func (s *r6MaintenanceSweeper) stop() {
	s.mu.Lock()
	cancel := s.cancel
	done := s.done
	s.cancel = nil
	s.done = nil
	s.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	if done != nil {
		<-done
	}
}

func (a *App) r6Sweeper() *r6MaintenanceSweeper {
	if v, ok := a.service(r6SweeperKey); ok {
		return v.(*r6MaintenanceSweeper)
	}
	return a.setService(r6SweeperKey, &r6MaintenanceSweeper{}).(*r6MaintenanceSweeper)
}

// runR6MaintenanceSweep handles cross-iteration periodic maintenance:
// 1. Auto-merges active fallback branches back into their target branch (including completed iterations).
// 2. Reclaims orphaned worktrees left behind if a crash happened between attempt creation and session creation.
func (a *App) runR6MaintenanceSweep(ctx context.Context) {
	st, err := a.Store()
	if err != nil {
		return
	}

	// 1. Auto merge-back for active fallback holds (running or completed iterations).
	if holds, hErr := st.ListActiveLandingFallbackHolds(ctx, ""); hErr == nil && len(holds) > 0 {
		if lMgr, lErr := a.LandingManager(); lErr == nil {
			for _, h := range holds {
				if ctx.Err() != nil {
					return
				}
				res, mErr := lMgr.MergeFallback(ctx, landing.MergeFallbackInput{
					IterationID: h.IterationID,
					Actor:       "system:r6_fallback_sweep",
				})
				if mErr == nil && res.Merged {
					latestSeq, _ := st.LatestEventSeq(ctx)
					_, _ = a.PublishUIEvent(ctx, "state.changed", map[string]any{
						"reason":      "landing.fallback_merged",
						"iterationId": h.IterationID,
						"revision":    a.viewHub().Revision(),
						"latestSeq":   latestSeq,
					})
				}
			}
		}
	}

	// 2. Reclaim orphaned worktrees (attempt created without session, past grace window).
	cutoff := st.NowMs() - r6OrphanWorktreeGraceAge.Milliseconds()
	if orphans, oErr := st.ListOrphanWorktrees(ctx, cutoff); oErr == nil && len(orphans) > 0 {
		if wtMgr, wErr := a.worktreeManager(); wErr == nil {
			for _, wt := range orphans {
				if ctx.Err() != nil {
					return
				}
				if _, rErr := wtMgr.Reclaim(ctx, worktree.ReclaimInput{
					IterationID: wt.IterationID,
					TaskID:      wt.TaskID,
					AttemptNo:   wt.AttemptNo,
				}); rErr != nil {
					_, _ = fmt.Fprintf(a.logger, "[iteration] r6 orphan worktree reclaim %s warning: %v\n", wt.ID, rErr)
				}
			}
		}
	}
}
