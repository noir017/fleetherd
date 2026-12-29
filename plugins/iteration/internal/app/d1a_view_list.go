package app

import (
	"context"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"
)

func init() {
	registerModule("d1a_view_list", registerD1aViewList)
}

func registerD1aViewList(r *Registry, a *App) {
	r.RegisterViewMethod("ui.iterations.list", a.handleViewIterationsList)
}

func (a *App) handleViewIterationsList(ctx context.Context, _ *gatewayplugin.ViewCallRequest) (any, error) {
	st, err := a.Store()
	if err != nil {
		return nil, err
	}
	dayKey := st.TodayDayKey()
	items, err := st.ListIterationSummaries(ctx, dayKey)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, "failed to list iterations", nil)
	}
	waiting, err := a.waiting(ctx, st, "")
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, "failed to list what waits for you", nil)
	}
	held, err := st.HeldWork(ctx, "")
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, "failed to list what is not in the target branch", nil)
	}
	for i := range items {
		items[i].WaitingHumanCount = len(waiting[items[i].ID])
		items[i].LandingHold = held[items[i].ID]
	}
	latestSeq, err := st.LatestEventSeq(ctx)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, "failed to read event cursor", nil)
	}
	return map[string]any{
		"iterations":  items,
		"todayDayKey": dayKey,
		"revision":    a.viewHub().Revision(),
		"latestSeq":   latestSeq,
	}, nil
}
