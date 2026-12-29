package app

import (
	"context"
	"encoding/json"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// landingHoldView is work that is landed but waits on a branch of its own. The board, the results and "waiting for me"
// all show it from here, and the page words it in one place (core/landing-hold.ts).
type landingHoldView struct {
	Branch    string   `json:"branch"`
	TargetRef string   `json:"targetRef"`
	Dir       string   `json:"dir,omitempty"`
	Reason    string   `json:"reason"`
	Files     []string `json:"files,omitempty"`
	TaskIDs   []string `json:"taskIds"`
}

func landingHoldFrom(ctx context.Context, st *store.Store, h store.LandingFallbackHold) *landingHoldView {
	v := &landingHoldView{Branch: h.FallbackBranch, TargetRef: h.TargetRef, Dir: h.BlockingDir, Reason: h.BlockingReason, TaskIDs: []string{}}
	_ = json.Unmarshal([]byte(h.BlockingFilesJSON), &v.Files)
	if ids, err := st.HeldTasks(ctx, h); err == nil && ids != nil {
		v.TaskIDs = ids
	}
	return v
}

func activeLandingHold(ctx context.Context, st *store.Store, iterationID string) *landingHoldView {
	if h, ok, err := st.GetActiveLandingFallbackHold(ctx, iterationID); err == nil && ok {
		return landingHoldFrom(ctx, st, h)
	}
	return nil
}
