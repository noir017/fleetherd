package engine

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// SettingsResult answers a change of settings: the settings as they are now, or what keeps the change from being
// made, in which case nothing was changed.
type SettingsResult struct {
	OK      bool         `json:"ok"`
	Issues  []*store.Msg `json:"issues"`
	Changed []string     `json:"changed"`
	SettingsView
}

// Reconfigure changes an iteration's settings, running or not. edit is given the iteration as it is and returns the
// settings it is to have, or what is wrong with them. Where the work is done stays where it was created. When the
// new settings need what the iteration's grant does not name, an agent, a purpose or a target branch, a new grant is
// asked for in this call; sessions under way keep the one they were started under, and what changed is used from
// the next session on.
func (e *Engine) Reconfigure(ctx context.Context, a Actor, iid string, approval Approval,
	edit func(it store.Iteration) (store.Config, []*store.Msg)) (SettingsResult, error) {
	return e.ReconfigureWithRevision(ctx, a, iid, 0, approval, edit)
}

// ReconfigureWithRevision is Reconfigure with an optional optimistic concurrency check: when expectedRevision > 0
// and the iteration's revision has moved on, the change is refused as stale.
func (e *Engine) ReconfigureWithRevision(ctx context.Context, a Actor, iid string, expectedRevision int64, approval Approval,
	edit func(it store.Iteration) (store.Config, []*store.Msg)) (SettingsResult, error) {
	if err := e.bindIteration(ctx, a, &iid); err != nil {
		return SettingsResult{}, err
	}
	if iid == "" {
		return SettingsResult{}, refuse(RefusedInvalid, say("need_iteration"), "say which iteration")
	}
	if _, err := e.iteration(ctx, a, iid, OpSettings); err != nil {
		return SettingsResult{}, err
	}
	lock := e.keyLock(e.begins, "settings:"+iid)
	lock.Lock()
	defer lock.Unlock()
	it, err := e.iteration(ctx, a, iid, OpSettings)
	if err != nil {
		return SettingsResult{}, err
	}
	if expectedRevision > 0 && it.Revision != expectedRevision {
		return SettingsResult{}, refuse(RefusedStale, say("stale_iteration", "iteration", it.ID, "expected", expectedRevision, "actual", it.Revision),
			"iteration %s changed since revision %d (current revision is %d); read settings again", it.ID, expectedRevision, it.Revision)
	}
	next, issues := edit(it)
	if len(issues) > 0 {
		return SettingsResult{Issues: issues, Changed: []string{}}, nil
	}
	if next.Workspace != it.Config.Workspace || next.Host != it.Config.Host || next.Root != it.Config.Root {
		return SettingsResult{}, refuse(RefusedInvalid, say("place_fixed", "iteration", it.ID),
			"iteration %s works where it was created; start another iteration to work elsewhere", it.ID)
	}
	next.Commands.Prepare, next.Commands.Post = it.Config.Commands.Prepare, it.Config.Commands.Post
	next.CreatedBy, next.Stop, next.ScheduleGen = it.Config.CreatedBy, it.Config.Stop, it.Config.ScheduleGen
	if !slices.Equal(next.Schedules, it.Config.Schedules) {
		next.ScheduleGen++
	}
	changed := changedFields(it.Config, next)
	if len(changed) > 0 {
		if err := e.reconfigure(ctx, a, it, next, changed, approval); err != nil {
			return SettingsResult{}, err
		}
	}
	view, err := e.Settings(ctx, a, IterationInput{Iteration: it.ID})
	return SettingsResult{OK: true, Issues: []*store.Msg{}, Changed: changed, SettingsView: view}, err
}

func (e *Engine) reconfigure(ctx context.Context, a Actor, it store.Iteration, next store.Config, changed []string, approval Approval) error {
	grantID := it.GrantID
	if it.GrantID != "" {
		var err error
		if grantID, err = e.grantFor(ctx, it, GrantRequest(it.ID, next, e.baselineOf(ctx, it)), approval); err != nil {
			return err
		}
	}
	err := e.st.Tx(ctx, func(tx *store.Tx) error {
		u := store.IterationUpdate{Config: &next}
		if grantID != it.GrantID {
			u.GrantID = &grantID
		}
		if err := tx.UpdateIteration(ctx, it.ID, u); err != nil {
			return err
		}
		if grantID != it.GrantID || slices.Contains(changed, "commands") {
			if tasks, terr := tx.Tasks(ctx, it.ID); terr == nil {
				for _, t := range tasks {
					if t.Phase == store.PhaseDeliver && (t.WaitReason == WaitCheckDenied || t.WaitReason == WaitCheckEnv) {
						if err := tx.UpdateTask(ctx, it.ID, t.ID, store.TaskUpdate{Wait: str("")}); err != nil {
							return err
						}
					}
				}
			}
		}
		detail := map[string]any{"changed": changed}
		if grantID != it.GrantID {
			detail["grantId"] = grantID
		}
		_, err := tx.Record(ctx, store.HistoryEntry{IID: it.ID, EventKey: fmt.Sprintf("settings:%s:%s:%d", it.ID, a.label(), tx.Now()), Actor: a.label(),
			Kind: "settings", Detail: mustJSON(detail)})
		return err
	})
	if err != nil {
		return err
	}
	for n := len(next.Schedules); n < len(it.Config.Schedules); n++ {
		key := unscheduledKey(it.ID, n, next.ScheduleGen)
		if _, err := e.gw.DeleteTrigger(ctx, sdk.MutateTriggerParams{OperationID: key, Key: triggerKey(it.ID, n)}); err != nil {
			e.logf("iteration %s: take away schedule %d: %v", it.ID, n, err)
		}
	}
	if grantID != it.GrantID || slices.Contains(changed, "commands") {
		e.retryLanding(it.ID)
	}
	e.changed(it.ID)
	e.Wake(it.ID)
	return nil
}

// baselineOf is the commit the iteration's tag names, or is to name while it is being made.
func (e *Engine) baselineOf(ctx context.Context, it store.Iteration) string {
	if it.BaselineOID != "" || it.Config.Workspace != WorkspaceWorktree {
		return it.BaselineOID
	}
	act, err := e.st.Action(ctx, "baseline:"+it.ID)
	if err != nil {
		return ""
	}
	var want struct{ OID string }
	_ = json.Unmarshal(act.Expected, &want)
	return want.OID
}

// grantFor is a grant that covers what the settings need: the iteration's, else the latest one made for it (approved
// after a call that did not wait for it), else a new one asked for now.
func (e *Engine) grantFor(ctx context.Context, it store.Iteration, want sdk.RequestScopeGrantParams, approval Approval) (string, error) {
	for _, q := range []sdk.GetScopeGrantParams{{GrantID: it.GrantID}, {ScopeID: it.ID}} {
		if got, err := e.gw.GetScopeGrant(ctx, q); err == nil && covers(got.Grant, want) {
			return got.Grant.GrantID, nil
		}
	}
	return e.requestGrant(ctx, want, approval)
}

// covers says whether a grant names every agent, purpose and target branch a request asks for.
func covers(g sdk.ScopeGrant, want sdk.RequestScopeGrantParams) bool {
	if g.GrantID == "" || g.RevokedAt != 0 || !subset(want.Agents, g.Agents) || !subset(want.Purposes, g.Purposes) {
		return false
	}
	if want.Git != nil && (g.Git == nil || !subset(want.Git.TargetBranches, g.Git.TargetBranches)) {
		return false
	}
	if want.Commands != nil {
		if !commandHashesCover(want.Commands.Prepare, g.CommandHashes.Prepare) ||
			!commandHashesCover(want.Commands.Check, g.CommandHashes.Check) ||
			!commandHashesCover(want.Commands.Post, g.CommandHashes.Post) {
			return false
		}
	}
	return true
}

func commandHashesCover(wantCmds, haveHashes []string) bool {
	for _, cmd := range wantCmds {
		if !slices.Contains(haveHashes, hashCommand(cmd)) {
			return false
		}
	}
	return true
}

func subset(want, have []string) bool {
	for _, w := range want {
		if !slices.Contains(have, w) {
			return false
		}
	}
	return true
}

// changedFields names the settings that differ, as the settings view names them.
func changedFields(old, next store.Config) []string {
	var a, b map[string]json.RawMessage
	_ = json.Unmarshal(mustJSON(old), &a)
	_ = json.Unmarshal(mustJSON(next), &b)
	out := []string{}
	for k, v := range b {
		if k != "scheduleGen" && string(a[k]) != string(v) {
			out = append(out, k)
		}
	}
	for k := range a {
		if _, ok := b[k]; !ok {
			out = append(out, k)
		}
	}
	slices.Sort(out)
	return out
}
