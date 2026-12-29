package app

import (
	"context"
	"log"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/artifacts"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/workspaceclient"
)

func init() {
	registerModule("f4c", registerF4cModules)
}

func registerF4cModules(r *Registry, a *App) {
	r.RegisterStartup("f4c.artifacts.init", OrderStartupRecover+20, a.initF4cArtifacts)
}

func (a *App) initF4cArtifacts(_ context.Context, _ *gatewayplugin.Plugin) error {
	if a.Plugin() == nil {
		return nil
	}
	st, err := a.Store()
	if err != nil {
		return nil
	}
	ws, err := a.WorkspaceClient()
	if err != nil {
		return nil
	}
	artMgr := artifacts.NewManager(st, ws)

	if landingMgr, lerr := a.LandingManager(); lerr == nil && landingMgr != nil {
		landingMgr.SetOnLanded(func(cbCtx context.Context, run store.LandingRun) {
			if _, rerr := artMgr.RepointTaskArtifactsOnLanding(cbCtx, run); rerr != nil {
				log.Printf("[iteration] repoint landed artifacts iter=%s task=%s: %v", run.IterationID, run.TaskID, rerr)
			}
		})
	}

	// Nobody has to wait for it: an artifact that is asked about before its turn comes is looked up in git right then.
	a.background().do("artifacts", func(ctx context.Context) {
		if n, berr := artMgr.BackfillLandedArtifacts(ctx, ""); berr != nil {
			a.logSweepError("artifacts", berr)
		} else if n > 0 {
			log.Printf("[iteration] startup artifact git backfill repointed %d artifact(s)", n)
		}
	})
	return nil
}

func (a *App) tryBackfillArtifact(
	ctx context.Context,
	st *store.Store,
	ws workspaceclient.Client,
	art store.TaskArtifact,
) (store.TaskArtifact, bool) {
	if st == nil || ws == nil || art.LandedCommit != "" {
		return art, false
	}
	artMgr := artifacts.NewManager(st, ws)
	updated, ok, err := artMgr.BackfillArtifact(ctx, art)
	if err != nil || !ok {
		return art, false
	}
	return updated, true
}
