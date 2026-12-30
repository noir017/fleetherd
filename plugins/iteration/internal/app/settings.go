package app

import (
	"context"
	"encoding/json"
	"fmt"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/engine"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// issue is one thing that keeps a form from going through: in English, and as a code with its facts for the page.
type issue struct {
	Text string         `json:"text"`
	Code string         `json:"code,omitempty"`
	Args map[string]any `json:"args,omitempty"`
}

func coded(code string, args map[string]any, format string, a ...any) issue {
	return issue{Text: fmt.Sprintf(format, a...), Code: code, Args: args}
}

type settingsInput struct {
	Iteration        string          `json:"iteration"`
	Settings         json.RawMessage `json:"settings"`
	Regrant          bool            `json:"regrant,omitempty"`
	ExpectedRevision int64           `json:"expectedRevision,omitempty"`
}

type settingsResult struct {
	OK      bool                    `json:"ok"`
	Issues  []issue                 `json:"issues"`
	Preview *engine.SettingsPreview `json:"preview,omitempty"`
	Applied *engine.SettingsApplied `json:"applied,omitempty"`
}

// settings previews or applies new settings. Only the fields sent change; the rest stay as they are. Applying with a
// grant to ask for uses the person's approval that comes with this call.
func (a *App) settings(ctx context.Context, actor engine.Actor, req sdk.ViewCallRequest, apply bool) (any, error) {
	in, err := decoded[settingsInput](req.Params)
	if err != nil {
		return nil, err
	}
	eng, err := a.engine(ctx)
	if err != nil {
		return nil, err
	}
	cur, err := eng.SettingsGet(ctx, actor, in.Iteration)
	if err != nil {
		return nil, a.rpcError(err)
	}
	it, err := eng.Store().Iteration(ctx, in.Iteration)
	if err != nil {
		return nil, a.rpcError(err)
	}
	s := cur.Settings
	if len(in.Settings) > 0 {
		if err := json.Unmarshal(in.Settings, &s); err != nil {
			return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "invalid settings: "+err.Error(), nil)
		}
	}
	res := settingsResult{Issues: a.checkSettings(ctx, it.Config, &s)}
	if len(res.Issues) > 0 {
		return res, nil
	}
	if !apply {
		p, err := eng.SettingsPreview(ctx, actor, in.Iteration, s, in.Regrant)
		if err != nil {
			return nil, a.rpcError(err)
		}
		res.OK, res.Preview = true, &p
		return res, nil
	}
	done, err := eng.SettingsApply(ctx, actor, in.Iteration, s, in.Regrant, in.ExpectedRevision, req.Context.ApprovalToken)
	if err != nil {
		return nil, a.rpcError(err)
	}
	res.OK, res.Applied = true, &done
	return res, nil
}

// checkSettings says what is wrong with settings, and fills in the host of each candidate that is fine.
func (a *App) checkSettings(ctx context.Context, c store.Config, s *engine.Settings) []issue {
	var out []issue
	if s.Concurrency < 1 || s.Concurrency > 16 {
		out = append(out, coded("concurrency_range", map[string]any{"min": 1, "max": 16}, "run 1 to 16 tasks at a time"))
	}
	if !oneOf(s.Verification, "all", "pick", "none") {
		out = append(out, coded("verification_value", nil, "review is all, pick or none"))
	}
	if !oneOf(s.Acceptance, "auto", "pick", "all") {
		out = append(out, coded("acceptance_value", nil, "taking work in is auto, pick or all"))
	}
	if s.ReworkLimit < 0 || s.ReworkLimit > 100 {
		out = append(out, coded("rework_limit_range", map[string]any{"min": 0, "max": 100}, "the rework limit is 0 to 100"))
	}
	if !oneOf(s.PlanReview, "auto", "first", "each") {
		out = append(out, coded("plan_review_value", nil, "plan review is auto, first or each"))
	}
	if !oneOf(s.Collab, engine.CollabOff, engine.CollabObserve, engine.CollabAssist, engine.CollabManage) {
		out = append(out, coded("collab_value", nil, "collaboration is off, observe, assist or manage"))
	}
	if len(s.Workers) == 0 {
		return append(out, coded("no_workers", nil, "choose who does the work"))
	}
	known, err := a.agents(ctx)
	if err != nil {
		return append(out, coded("agents_unlisted", map[string]any{"error": err.Error()}, "the gateway did not list its agents: %v", err))
	}
	var bad []issue
	s.Workers, bad = checkCandidates(known, c.Host, s.Workers)
	out = append(out, bad...)
	s.Reviewers, bad = checkCandidates(known, c.Host, s.Reviewers)
	return append(out, bad...)
}

func checkCandidates(known []agentOption, host string, list []store.Candidate) ([]store.Candidate, []issue) {
	hosts := map[string]string{}
	for _, k := range known {
		hosts[k.AgentID] = k.Host
	}
	var out []store.Candidate
	var issues []issue
	for _, w := range list {
		h, ok := hosts[w.Agent]
		switch {
		case !ok:
			issues = append(issues, coded("unknown_agent", map[string]any{"agent": w.Agent}, "there is no agent %q", w.Agent))
		case h != host:
			issues = append(issues, coded("agent_elsewhere", map[string]any{"agent": w.Agent, "host": h, "want": host},
				"agent %q works on %s, not on %s where the work is", w.Agent, h, host))
		default:
			w.Host = h
			out = append(out, w)
		}
	}
	return out, issues
}
