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
}

func landingHoldFrom(h store.LandingFallbackHold) *landingHoldView {
	v := &landingHoldView{Branch: h.FallbackBranch, TargetRef: h.TargetRef, Dir: h.BlockingDir, Reason: h.BlockingReason}
	_ = json.Unmarshal([]byte(h.BlockingFilesJSON), &v.Files)
	return v
}

func activeLandingHold(ctx context.Context, st *store.Store, iterationID string) *landingHoldView {
	if h, ok, err := st.GetActiveLandingFallbackHold(ctx, iterationID); err == nil && ok {
		return landingHoldFrom(h)
	}
	return nil
}
