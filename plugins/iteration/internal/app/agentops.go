package app

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/engine"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// jsonFields are the form's lists and objects. A tool carries only plain values, so it sends one as JSON text under
// its name with Json after it.
var jsonFields = []string{"workers", "reviewers", "manager", "schedules", "commands", "limits", "tasks"}

func formFields(raw json.RawMessage) (map[string]json.RawMessage, error) {
	m := map[string]json.RawMessage{}
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &m); err != nil {
			return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "invalid params: "+err.Error(), nil)
		}
	}
	for _, f := range jsonFields {
		v, ok := m[f+"Json"]
		if !ok {
			continue
		}
		delete(m, f+"Json")
		var text string
		if err := json.Unmarshal(v, &text); err != nil || !json.Valid([]byte(text)) {
			return nil, &engine.Refusal{Kind: engine.RefusedInvalid, Msg: f + "Json is not JSON text", Said: engine.Say("bad_json", "field", f+"Json")}
		}
		m[f] = json.RawMessage(text)
	}
	return m, nil
}

func decodeForm(m map[string]json.RawMessage) (createInput, error) {
	var in createInput
	b, _ := json.Marshal(m)
	if err := json.Unmarshal(b, &in); err != nil {
		return in, &engine.Refusal{Kind: engine.RefusedInvalid, Msg: "invalid settings: " + err.Error(), Said: engine.Say("bad_form", "error", err.Error())}
	}
	return in, nil
}

type createResult struct {
	OK          bool           `json:"ok"`
	CreateKey   string         `json:"createKey"`
	IterationID string         `json:"iterationId,omitempty"`
	State       string         `json:"state,omitempty"`
	Reason      *store.Msg     `json:"reason,omitempty"`
	Preview     *previewResult `json:"preview,omitempty"`
}

// create is the page's preview and start in one call, a field not given taking the create page's default. With issues
// it starts nothing and answers with them; the grant is asked for in the call, with what the gateway gave it. The same
// create key again finishes the iteration it made.
func (a *App) create(ctx context.Context, eng *engine.Engine, c call, raw json.RawMessage) (any, error) {
	m, err := formFields(raw)
	if err != nil {
		return nil, err
	}
	for k, v := range createDefaults {
		if _, ok := m[k]; !ok {
			m[k], _ = json.Marshal(v)
		}
	}
	in, err := decodeForm(m)
	if err != nil {
		return nil, err
	}
	if in.CreateKey = strings.TrimSpace(in.CreateKey); in.CreateKey == "" {
		in.CreateKey = engine.NewID()
	}
	out := createResult{CreateKey: in.CreateKey}
	var plan engine.Plan
	if it, err := eng.Store().IterationByCreateKey(ctx, in.CreateKey); err == nil {
		plan = a.planOf(ctx, eng, it, c.actor)
	} else if !errors.Is(err, store.ErrNotFound) {
		return nil, err
	} else {
		res, pv := a.buildPreview(ctx, eng, c.actor, in)
		out.IterationID, out.Preview = res.IterationID, &res
		if pv == nil {
			return out, nil
		}
		plan = pv.Plan
	}
	it, err := eng.Begin(ctx, plan, c.approval)
	out.IterationID, out.State, out.Reason, out.OK = it.ID, it.State, it.StateReason, err == nil
	if err != nil {
		if out.IterationID == "" {
			return nil, err
		}
		if !out.Reason.Set() {
			out.Reason = engine.Said(err)
		}
	}
	return out, nil
}

// planOf is the start of an iteration made already, with the commit its tag is to name.
func (a *App) planOf(ctx context.Context, eng *engine.Engine, it store.Iteration, by engine.Actor) engine.Plan {
	plan := engine.Plan{ID: it.ID, CreateKey: it.CreateKey, Config: it.Config, By: by}
	if act, err := eng.Store().Action(ctx, "baseline:"+it.ID); err == nil {
		var want struct{ OID string }
		_ = json.Unmarshal(act.Expected, &want)
		plan.Baseline = want.OID
	}
	return plan
}

// settingsFields are what a change of settings may name: the settings of the create form. Tasks are added with
// tasks.add.
var settingsFields = map[string]bool{"title": true, "workspace": true, "host": true, "root": true, "targetBranch": true, "workers": true,
	"reviewers": true, "manager": true, "schedules": true, "concurrency": true, "verification": true, "acceptance": true, "planReview": true,
	"reworkLimit": true, "collab": true, "direction": true, "goalCriteria": true, "constraints": true, "method": true, "commands": true, "limits": true}

// settings changes the settings named and keeps the rest; the new settings are checked as the create form is. Named
// with nothing to change, it answers with the settings as they are.
func (a *App) settings(ctx context.Context, eng *engine.Engine, c call, raw json.RawMessage) (any, error) {
	m, err := formFields(raw)
	if err != nil {
		return nil, err
	}
	var iid string
	if v, ok := m["iteration"]; ok {
		if err := json.Unmarshal(v, &iid); err != nil {
			return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "iteration is an id", nil)
		}
		delete(m, "iteration")
	}
	var expectedRevision int64
	if v, ok := m["expectedRevision"]; ok {
		if err := json.Unmarshal(v, &expectedRevision); err != nil || expectedRevision < 0 {
			return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "expectedRevision is a non-negative integer", nil)
		}
		delete(m, "expectedRevision")
	}
	for k := range m {
		if !settingsFields[k] {
			return nil, &engine.Refusal{Kind: engine.RefusedInvalid, Msg: "there is no setting " + k + "; tasks are added with tasks.add",
				Said: engine.Say("no_setting", "field", k)}
		}
	}
	var formErr error
	res, err := eng.ReconfigureWithRevision(ctx, c.actor, iid, expectedRevision, c.approval, func(it store.Iteration) (store.Config, []*store.Msg) {
		in, err := decodeForm(mergeForm(it.Config, m))
		if err != nil {
			formErr = err
			return it.Config, []*store.Msg{engine.Said(err)}
		}
		cfg, issues := a.config(ctx, in)
		if len(issues) == 0 && cfg.Workspace == engine.WorkspaceWorktree && cfg.TargetBranch != it.Config.TargetBranch {
			if _, _, issue := a.readPlace(ctx, cfg); issue != nil {
				issues = append(issues, issue)
			}
		}
		return cfg, issues
	})
	if formErr != nil {
		return nil, formErr
	}
	return res, err
}

// mergeForm is the create form filled with an iteration's settings, the fields given put over it.
func mergeForm(c store.Config, given map[string]json.RawMessage) map[string]json.RawMessage {
	limit := c.ReworkLimit
	form := createInput{Title: c.Title, Workspace: c.Workspace, Direction: c.Direction, GoalCriteria: c.GoalCriteria, Constraints: c.Constraints,
		Method: c.Method, Stop: c.Stop, Host: c.Host, Root: c.Root,
		TargetBranch: c.TargetBranch, Workers: c.Workers, Reviewers: c.Reviewers, ReworkLimit: &limit, Concurrency: c.Concurrency,
		Verification: c.Verification, Acceptance: c.Acceptance, PlanReview: c.PlanReview, Collab: c.Collab, Schedules: c.Schedules}
	if c.Manager != nil {
		m := *c.Manager
		form.Manager = &m
	}
	if len(c.Commands.Prepare) > 0 || len(c.Commands.Check) > 0 || len(c.Commands.Post) > 0 {
		cmds := c.Commands
		form.Commands = &cmds
	}
	if c.Limits != nil && (c.Limits.Active() || c.Limits.Timezone != "") {
		lim := *c.Limits
		if c.Limits.Window != nil {
			w := *c.Limits.Window
			lim.Window = &w
		}
		form.Limits = &lim
	}
	m := map[string]json.RawMessage{}
	b, _ := json.Marshal(form)
	_ = json.Unmarshal(b, &m)
	for k, v := range given {
		m[k] = v
	}
	return m
}
