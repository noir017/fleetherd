package app

import (
	"context"
	"encoding/json"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

// decidesOnWork are the view methods by which the person has an iteration go on with something. The page of one that is
// terminated does not offer them; another page, opened before, still does.
var decidesOnWork = map[string]bool{
	"ui.d2a.settings.save":                    true,
	"ui.decisions.landing.merge":              true,
	"ui.decisions.task.decide":                true,
	"ui.iteration.dag.update":                 true,
	"ui.iteration.grants.reauthorize":         true,
	"ui.iteration.outcomes.accept-batch":      true,
	"ui.iteration.plan.approve":               true,
	"ui.iteration.plan.edit_approve":          true,
	"ui.iteration.plan.reject":                true,
	"ui.iteration.retrospective.trigger":      true,
	"ui.iteration.task.accept":                true,
	"ui.iteration.task.mark-confirm":          true,
	"ui.iteration.task.priority":              true,
	"ui.iteration.task.reject":                true,
	"ui.iteration.task.reopen":                true,
	"ui.iteration.task.skip":                  true,
	"ui.iteration.task.verification":          true,
	"ui.iteration.tasks.add":                  true,
	"ui.iteration.lifecycle.pause-immediate":  true,
	"ui.iteration.lifecycle.pause-scheduling": true,
}

func (a *App) refuseWhenOver(ctx context.Context, req *gatewayplugin.ViewCallRequest) error {
	if !decidesOnWork[req.Method] {
		return nil
	}
	var in struct {
		IterationID string `json:"iterationId"`
	}
	st, err := a.Store()
	if err != nil || json.Unmarshal(req.Params, &in) != nil || in.IterationID == "" {
		return nil // for the method to say
	}
	if it, err := st.GetIteration(ctx, in.IterationID); err == nil && it.Status == domain.IterationTerminated {
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iteration is terminated", nil)
	}
	return nil
}
