package app

import (
	"context"
	"strings"
	"time"
	_ "time/tzdata"

	"github.com/noir017/fleetherd/plugins/iteration/internal/limits"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// iterationDayKey resolves the active YYYY-MM-DD day key and IANA timezone for an iteration
// so header, board, and usage views all roll over daily usage on the exact same timezone.
func (a *App) iterationDayKey(ctx context.Context, st *store.Store, iterID string) (string, string) {
	if limMgr, err := a.LimitsManager(); err == nil {
		if status, sErr := limMgr.Status(ctx, iterID); sErr == nil {
			tz := strings.TrimSpace(status.Timezone)
			if tz == "" {
				tz = "UTC"
			}
			if strings.TrimSpace(status.DayKey) != "" {
				return status.DayKey, tz
			}
		}
	}
	tz := "UTC"
	if cfg, ok, err := st.GetRunLimits(ctx, iterID); err == nil && ok {
		if trimmed := strings.TrimSpace(cfg.Timezone); trimmed != "" {
			tz = trimmed
		}
	}
	loc, err := time.LoadLocation(tz)
	if err != nil {
		return st.TodayDayKey(), "UTC"
	}
	return limits.LocalDayKey(time.UnixMilli(st.NowMs()).UTC(), loc), tz
}
