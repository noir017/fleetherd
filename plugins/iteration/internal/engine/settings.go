package engine

import (
	"context"
	"fmt"
	"reflect"
	"slices"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// Settings is what a person may change about an iteration once it runs.
type Settings struct {
	Direction      string            `json:"direction"`
	Method         string            `json:"method"`
	Workers        []store.Candidate `json:"workers"`
	Reviewers      []store.Candidate `json:"reviewers"`
	Concurrency    int               `json:"concurrency"`
	SharedParallel bool              `json:"sharedParallel"`
	Verification   string            `json:"verification"`
	Acceptance     string            `json:"acceptance"`
	PlanReview     string            `json:"planReview"`
	ReworkLimit    int               `json:"reworkLimit"`
	Collab         string            `json:"collab"`
}

func SettingsOf(c store.Config) Settings {
	return Settings{Direction: c.Direction, Method: c.Method, Workers: c.Workers, Reviewers: c.Reviewers, Concurrency: c.Concurrency,
		SharedParallel: c.SharedParallel, Verification: c.Verification, Acceptance: c.Acceptance, PlanReview: c.PlanReview,
		ReworkLimit: c.ReworkLimit, Collab: c.Collab}
}

// With is the iteration's settings with s put in.
func (s Settings) With(c store.Config) store.Config {
	c.Direction, c.Method, c.Workers, c.Reviewers, c.Concurrency = s.Direction, s.Method, s.Workers, s.Reviewers, s.Concurrency
	c.SharedParallel, c.Verification, c.Acceptance, c.PlanReview = s.SharedParallel, s.Verification, s.Acceptance, s.PlanReview
	c.ReworkLimit, c.Collab = s.ReworkLimit, s.Collab
	return c
}

// Change is one setting as it was and as it would be.
type Change struct {
	Field string `json:"field"`
	From  any    `json:"from"`
	To    any    `json:"to"`
}

func changes(a, b Settings) []Change {
	out := []Change{}
	va, vb, t := reflect.ValueOf(a), reflect.ValueOf(b), reflect.TypeOf(a)
	for i := range t.NumField() {
		if !reflect.DeepEqual(va.Field(i).Interface(), vb.Field(i).Interface()) {
			out = append(out, Change{Field: t.Field(i).Tag.Get("json"), From: va.Field(i).Interface(), To: vb.Field(i).Interface()})
		}
	}
	return out
}

// GrantNeed says whether settings need the person to grant the iteration again, and why: its grant was taken back,
// the new settings reach further than it does, or the person asked for it.
type GrantNeed struct {
	Needed  bool     `json:"needed"`
	Why     string   `json:"why,omitempty"`
	Agents  []string `json:"agents,omitempty"`
	Purpose []string `json:"purposes,omitempty"`
}

func (e *Engine) grantNeed(ctx context.Context, it store.Iteration, c store.Config, regrant bool) GrantNeed {
	req := GrantRequest(it.ID, c, it.BaselineOID)
	need := GrantNeed{Agents: req.Agents, Purpose: req.Purposes}
	switch {
	case it.Control.Revoked != 0 || it.GrantID == "":
		need.Needed, need.Why = true, "revoked"
	case regrant:
		need.Needed, need.Why = true, "asked"
	default:
		got, err := e.gw.GetScopeGrant(ctx, sdk.GetScopeGrantParams{GrantID: it.GrantID})
		if err != nil || got.Grant.RevokedAt != 0 {
			need.Needed, need.Why = true, "revoked"
		} else if !subset(req.Agents, got.Grant.Agents) || !subset(req.Purposes, got.Grant.Purposes) {
			need.Needed, need.Why = true, "wider"
		}
	}
	return need
}

func subset(a, b []string) bool {
	for _, x := range a {
		if !slices.Contains(b, x) {
			return false
		}
	}
	return true
}

type SettingsView struct {
	Settings Settings  `json:"settings"`
	Revision int64     `json:"revision"`
	Grant    GrantView `json:"grant"`
}

type GrantView struct {
	ID       string   `json:"id,omitempty"`
	Revoked  int64    `json:"revoked,omitempty"`
	Agents   []string `json:"agents,omitempty"`
	Purposes []string `json:"purposes,omitempty"`
}

func (e *Engine) SettingsGet(ctx context.Context, a Actor, iid string) (SettingsView, error) {
	it, err := e.iteration(ctx, a, iid, OpSettings)
	if err != nil {
		return SettingsView{}, err
	}
	v := SettingsView{Settings: SettingsOf(it.Config), Revision: it.Revision, Grant: GrantView{ID: it.GrantID, Revoked: it.Control.Revoked}}
	if it.GrantID != "" {
		if got, err := e.gw.GetScopeGrant(ctx, sdk.GetScopeGrantParams{GrantID: it.GrantID}); err == nil {
			v.Grant.Agents, v.Grant.Purposes = got.Grant.Agents, got.Grant.Purposes
			if got.Grant.RevokedAt != 0 && v.Grant.Revoked == 0 {
				v.Grant.Revoked = got.Grant.RevokedAt
			}
		}
	}
	return v, nil
}

type SettingsPreview struct {
	Changes []Change  `json:"changes"`
	Grant   GrantNeed `json:"grant"`
}

// SettingsPreview says what applying s would change, and whether the person has to grant the iteration again. It
// writes nothing.
func (e *Engine) SettingsPreview(ctx context.Context, a Actor, iid string, s Settings, regrant bool) (SettingsPreview, error) {
	it, err := e.iteration(ctx, a, iid, OpSettings)
	if err != nil {
		return SettingsPreview{}, err
	}
	return SettingsPreview{Changes: changes(SettingsOf(it.Config), s), Grant: e.grantNeed(ctx, it, s.With(it.Config), regrant)}, nil
}

type SettingsApplied struct {
	IterationChanged
	Changes []Change `json:"changes"`
	GrantID string   `json:"grantId,omitempty"`
}

// SettingsApply puts new settings in. When they need a grant, the person's approval in this call asks the gateway
// for one, and the old one is taken back after; a grant taken back is given anew the same way. A lower concurrency
// stops nothing under way; review settings move tasks not decided yet into or out of review.
func (e *Engine) SettingsApply(ctx context.Context, a Actor, iid string, s Settings, regrant bool, expected int64, token string) (SettingsApplied, error) {
	it, err := e.iteration(ctx, a, iid, OpSettings)
	if err != nil {
		return SettingsApplied{}, err
	}
	if it.State == store.StateTerminated {
		return SettingsApplied{}, refuseCode(RefusedInvalid, "ended", nil, fmt.Sprintf("iteration %s was ended", it.ID))
	}
	if expected > 0 && expected != it.Revision {
		return SettingsApplied{}, refuseCode(RefusedStale, "changed", nil, "the iteration changed since you looked at it; look again")
	}
	next := s.With(it.Config)
	need := e.grantNeed(ctx, it, next, regrant)
	grantID := it.GrantID
	if need.Needed {
		if token == "" {
			return SettingsApplied{}, refuseCode(RefusedDenied, "approval_needed", nil, "granting the iteration again needs the person on its page")
		}
		req := GrantRequest(it.ID, next, it.BaselineOID)
		if next.Workspace == WorkspaceWorktree && it.State != store.StateCreating {
			req.Commands.Prepare = req.Commands.Prepare[1:]
		}
		req.OperationID, req.ApprovalToken = "grant:"+it.ID+":"+NewID()[1:], token
		got, err := e.gw.RequestScopeGrant(ctx, req)
		if err != nil {
			return SettingsApplied{}, err
		}
		grantID = got.Grant.GrantID
	}
	ch := changes(SettingsOf(it.Config), s)
	err = e.st.Tx(ctx, func(tx *store.Tx) error {
		cur, err := tx.Iteration(ctx, it.ID)
		if err != nil {
			return err
		}
		c := cur.Control
		if need.Needed {
			c.Revoked, c.RevokedGrant = 0, ""
		}
		if err := tx.UpdateIteration(ctx, it.ID, store.IterationUpdate{Config: &next, GrantID: &grantID, Control: &c}); err != nil {
			return err
		}
		if err := reviewAgain(ctx, tx, it.ID, next); err != nil {
			return err
		}
		_, err = tx.Record(ctx, store.HistoryEntry{IID: it.ID, EventKey: fmt.Sprintf("settings:%s:%d", it.ID, tx.Now()), Actor: a.label(), Kind: "settings",
			Detail: mustJSON(map[string]any{"changes": ch, "grant": need, "grantId": grantID})})
		return err
	})
	if err != nil {
		return SettingsApplied{}, err
	}
	if need.Needed && it.GrantID != "" && it.GrantID != grantID && it.Control.Revoked == 0 {
		if _, err := e.gw.RevokeScopeGrant(ctx, sdk.RevokeScopeGrantParams{OperationID: "revoke:" + it.GrantID, GrantID: it.GrantID}); err != nil {
			e.logf("iteration %s: take back the old grant %s: %v", it.ID, it.GrantID, err)
		}
	}
	e.changed(it.ID)
	e.Recheck()
	rows, err := e.iterationRows(ctx, it.ID)
	return SettingsApplied{IterationChanged: rows, Changes: ch, GrantID: grantID}, err
}

// reviewAgain moves the tasks whose current version is not decided on yet into or out of review by the settings.
func reviewAgain(ctx context.Context, tx *store.Tx, iid string, c store.Config) error {
	tasks, err := tx.Tasks(ctx, iid)
	if err != nil {
		return err
	}
	for _, t := range tasks {
		if t.OutputRev == 0 || t.Held != nil || (t.Phase != store.PhaseReview && t.Phase != store.PhaseAccept) {
			continue
		}
		it := store.Iteration{ID: iid, Config: c}
		if busy, err := working(ctx, tx, it, t.ID, ""); err != nil || busy {
			if err != nil {
				return err
			}
			continue
		}
		out, err := tx.Output(ctx, iid, t.ID, t.OutputRev)
		if err != nil {
			return err
		}
		now := needsReview(c, t)
		switch {
		case t.Phase == store.PhaseReview && !now && out.Review == nil:
			err = tx.UpdateTask(ctx, iid, t.ID, store.TaskUpdate{Phase: store.PhaseAccept})
		case t.Phase == store.PhaseAccept && now && out.Review == nil && !taken(out) && t.WaitReason != WaitHumanAccept:
			err = tx.UpdateTask(ctx, iid, t.ID, store.TaskUpdate{Phase: store.PhaseReview})
		}
		if err != nil {
			return err
		}
	}
	return nil
}
