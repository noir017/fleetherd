package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// A new authorization replaces the ones before it. What is under way goes on under the new one: every call names the
// permission of now. When the iteration moves to another directory with it, what was begun in the one before cannot go
// on: it is stopped, and the person says whether it is to be done in the new one. What is just landing there is let
// through first. Only then is the old one taken back.

const (
	movedAway = "directory_changed"
	// codeChangingDirectory is why nothing is begun meanwhile.
	codeChangingDirectory = "changing_directory"
)

func init() {
	registerSweep("w2.handover", OrderSweepLease-50, func(_ context.Context, a *App, it domain.Iteration) error {
		a.handOver(it.ID)
		return nil
	})
	registerHousekeeping("w2.handover", func(ctx context.Context, a *App) error {
		st, err := a.Store()
		if err != nil {
			return err
		}
		ids, err := st.ListGrantHandovers(ctx)
		for _, id := range ids {
			a.handOver(id)
		}
		return err
	})
}

func (a *App) handOver(iterationID string) {
	st, err := a.Store()
	if err != nil {
		return
	}
	if _, due, err := st.GetGrantHandover(a.background().context(), iterationID); err != nil || !due {
		return
	}
	a.background().do("grants:"+iterationID, func(ctx context.Context) {
		a.logSweepError("handover "+iterationID, a.takeBackOldGrants(ctx, st, iterationID))
	})
}

func (a *App) takeBackOldGrants(ctx context.Context, st *store.Store, iterationID string) error {
	h, due, err := st.GetGrantHandover(ctx, iterationID)
	if err != nil || !due || a.background().held(iterationID) {
		return err // held: the settings are being saved
	}
	left, err := st.LeftBehind(ctx, iterationID)
	if err != nil {
		return err
	}
	for _, task := range left {
		a.nudgeTask(iterationID, task) // comes back here
	}
	if len(left) > 0 {
		return nil
	}
	inForce, _, ok := a.checkIterationScopeGrant(ctx, st, iterationID)
	lister, revoker := a.scopeGrantsLister(), a.scopeGrantRevoker()
	if !ok || lister == nil || revoker == nil {
		return nil // nothing has taken their place
	}
	res, err := lister(ctx, gatewayplugin.ListScopeGrantsParams{ScopeID: iterationID})
	if err != nil {
		return err
	}
	var old []string
	for _, g := range res.Grants {
		if g.RevokedAt == 0 && g.GrantID != "" && g.GrantID != inForce {
			old = append(old, g.GrantID)
		}
	}
	if err := a.leaveQuietly(ctx, st, h, old); err != nil {
		return err
	}
	defer a.hold(ctx, iterationID)()
	for _, id := range old {
		if _, err := revoker(ctx, gatewayplugin.RevokeScopeGrantParams{OperationID: "iter-superseded:" + id, GrantID: id}); err != nil {
			return err
		}
		payload, _ := json.Marshal(map[string]any{"grantId": id, "revoked": true, "reason": "superseded", "by": inForce})
		if _, err := st.AppendEvent(ctx, domain.Event{
			EventID: "ev-scope-superseded:" + id, IterationID: iterationID, Kind: "grant.scope.revoked", Actor: "plugin:iteration", PayloadJSON: string(payload),
		}); err != nil {
			return err
		}
	}
	if len(old) > 0 {
		a.publishGrantStateChanged(ctx, iterationID, "grant.scope.revoked")
	}
	return st.EndGrantHandover(ctx, h)
}

func (a *App) leaveQuietly(ctx context.Context, st *store.Store, h store.GrantHandover, old []string) error {
	landings, err := a.LandingManager()
	if err != nil {
		return err
	}
	if err := landings.Quiet(ctx, h.IterationID); err != nil || h.FromDir == "" {
		return err
	}
	last := ""
	if len(old) > 0 {
		last = old[len(old)-1]
	}
	if err := landings.LeaveDirectory(ctx, h.IterationID, last); err != nil {
		return err
	}
	return st.HasLeft(ctx, h)
}

// leaveBehind is reconcile.LeaveBehind.
func (a *App) leaveBehind(ctx context.Context, task domain.Task) error {
	st, err := a.Store()
	if err != nil {
		return err
	}
	h, _, err := st.GetGrantHandover(ctx, task.IterationID)
	if err != nil {
		return err
	}
	accept, err := a.AcceptanceManager()
	if err != nil {
		return err
	}
	// Whoever is landing it right now is let through, and it counts.
	defer accept.Alone(task.IterationID, task.ID)()
	if left, err := st.IsLeftBehind(ctx, task.IterationID, task.ID); err != nil || !left {
		return err
	}
	reason := fmt.Sprintf("the iteration has moved from %s to another directory", h.FromDir)
	exec, err := a.ExecutionManager()
	if err != nil {
		return err
	}
	verify, err := a.VerificationManager()
	if err != nil {
		return err
	}
	rework, err := a.ReworkManager()
	if err != nil {
		return err
	}
	if err := errors.Join(
		exec.CallOff(ctx, task.IterationID, task.ID, movedAway, reason),
		verify.CallOff(ctx, task.IterationID, task.ID, reason),
		rework.CallOff(ctx, task.IterationID, task.ID, reason),
	); err != nil {
		return err
	}
	now, _, err := st.GetDispatchConfig(ctx, task.IterationID)
	if err != nil {
		return err
	}
	if err := st.LeaveTaskBehind(ctx, task.IterationID, task.ID, h.FromDir, now.Cwd, movedAway, "plugin:iteration"); err != nil {
		return err
	}
	a.handOver(task.IterationID)
	return nil
}

// leavesDirectory: nothing is begun until everything about the directory before is settled.
func (a *App) leavesDirectory(ctx context.Context, st *store.Store, iterationID string) bool {
	h, due, err := st.GetGrantHandover(ctx, iterationID)
	return err != nil || due && h.FromDir != ""
}

// agentRemoved is what topicsclient.Granted asks.
func (a *App) agentRemoved(ctx context.Context, grantID, agentID string) bool {
	getter, lister := a.scopeGrantGetter(), a.scopeGrantsLister()
	if getter == nil || lister == nil {
		return false
	}
	now, err := getter(ctx, gatewayplugin.GetScopeGrantParams{GrantID: grantID})
	if err != nil || slices.Contains(now.Grant.Agents, agentID) {
		return false
	}
	all, err := lister(ctx, gatewayplugin.ListScopeGrantsParams{ScopeID: now.Grant.ScopeID, IncludeRevoked: true})
	return err == nil && slices.ContainsFunc(all.Grants, func(g gatewayplugin.ScopeGrant) bool { return slices.Contains(g.Agents, agentID) })
}

// sessionTools is what topicsclient.Resending asks.
func (a *App) sessionTools(ctx context.Context, topicKey string) []string {
	st, err := a.Store()
	if err != nil {
		return nil
	}
	rec, err := st.GetSessionOpening(ctx, topicKey)
	var p gatewayplugin.OpenWorkSessionParams
	if err != nil || json.Unmarshal([]byte(rec.ParamsJSON), &p) != nil {
		return nil
	}
	return p.Tools
}

func (a *App) agentsInUse(ctx context.Context, st *store.Store, iterationID string) []string {
	rows, err := st.ListRoleCandidates(ctx, iterationID)
	if err != nil {
		return nil
	}
	out := make([]string, 0, len(rows))
	for _, r := range rows {
		out = append(out, strings.TrimSpace(r.AgentID))
	}
	return out
}

func coversAgents(granted, needed []string) bool {
	for _, id := range needed {
		if len(granted) > 0 && !slices.Contains(granted, id) {
			return false
		}
	}
	return true
}
