package app

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

func init() {
	registerModule("d1a_view_detail", registerD1aViewDetail)
}

func registerD1aViewDetail(r *Registry, a *App) {
	r.RegisterViewMethod("ui.iteration.header", a.handleViewIterationHeader)
}

func (a *App) handleViewIterationHeader(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	st, err := a.Store()
	if err != nil {
		return nil, err
	}
	var in struct {
		IterationID string `json:"iterationId"`
	}
	if len(req.Params) > 0 {
		if err := json.Unmarshal(req.Params, &in); err != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid ui.iteration.header params", nil)
		}
	}
	in.IterationID = strings.TrimSpace(in.IterationID)
	if in.IterationID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	dayKey, tz := a.iterationDayKey(ctx, st, in.IterationID)
	summary, err := st.GetIterationSummary(ctx, in.IterationID, dayKey)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iteration not found", nil)
		}
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, "failed to load iteration header", nil)
	}
	waiting, err := a.waiting(ctx, st, in.IterationID)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, "failed to list what waits for you", nil)
	}
	summary.WaitingHumanCount = len(waiting[in.IterationID])
	held, err := st.HeldWork(ctx, in.IterationID)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, "failed to list what is not in the target branch", nil)
	}
	summary.LandingHold = held[in.IterationID]
	latestSeq, err := st.LatestEventSeq(ctx)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, "failed to read event cursor", nil)
	}
	return map[string]any{
		"iteration": summary,
		"timezone":  tz,
		"revision":  a.viewHub().Revision(),
		"latestSeq": latestSeq,
	}, nil
}
