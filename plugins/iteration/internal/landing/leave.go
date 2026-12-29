package landing

import (
	"context"
	"encoding/json"
	"fmt"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// Quiet waits until nothing of the iteration is landing any more under a permission it had before.
func (m *Manager) Quiet(ctx context.Context, iterationID string) error {
	runs, err := m.store.ListIncompleteLandingRuns(ctx)
	if err != nil {
		return err
	}
	for _, run := range runs {
		if run.IterationID == iterationID {
			m.lockRepo(run.RepoKey)()
		}
	}
	return nil
}

// LeaveDirectory puts in order what the iteration has in a repository it does not work in any more, as long as it still
// may: grantID is the permission it had there. What is on the fallback branch and does not go into the target branch
// now stays there, for the person.
func (m *Manager) LeaveDirectory(ctx context.Context, iterationID, grantID string) error {
	if m.ws == nil {
		return nil
	}
	cfg, err := m.resolveEffectiveConfig(ctx, iterationID, "", 0, "")
	if err != nil {
		return err
	}
	left := func(host, root string) bool { return host != firstNonEmpty(cfg.Host, "local") || root != cfg.RepoRoot }
	_ = m.ReclaimLanded(ctx)
	undos, err := m.store.ListCheckoutUndos(ctx, iterationID, "")
	if err != nil {
		return err
	}
	for _, u := range undos {
		if left(u.Host, u.RepoRoot) {
			unlock := m.lockRepo(u.RepoKey)
			_ = m.undoLeftLocked(ctx, u.RepoKey, grantID)
			unlock()
		}
	}
	hold, ok, err := m.store.GetActiveLandingFallbackHold(ctx, iterationID)
	if err != nil || !ok || !left(hold.Host, hold.RepoRoot) {
		return err
	}
	if res, err := m.MergeFallback(ctx, MergeFallbackInput{IterationID: iterationID, GrantID: grantID, Actor: "plugin:iteration"}); err == nil && res.Merged {
		return nil
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	return m.leaveFallback(ctx, hold)
}

func (m *Manager) leaveFallback(ctx context.Context, hold store.LandingFallbackHold) error {
	payload, _ := json.Marshal(map[string]any{"summary": hold.FallbackBranch + " (" + hold.RepoRoot + ")"})
	if _, err := m.store.AppendEvent(ctx, domain.Event{
		EventID:     fmt.Sprintf("landing.fallback_left:%s:%s:%d", hold.IterationID, hold.FallbackBranch, hold.CreatedAt),
		IterationID: hold.IterationID, Kind: "landing.fallback_left", Actor: "plugin:iteration", PayloadJSON: string(payload),
	}); err != nil {
		return err
	}
	return m.store.ResolveLandingFallbackHold(ctx, hold.IterationID)
}
