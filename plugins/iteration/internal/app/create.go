package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/engine"
	"github.com/noir017/fleetherd/plugins/iteration/internal/gitops"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// Defaults for the create page.
var createDefaults = map[string]any{
	"workspace":    engine.WorkspaceWorktree,
	"host":         "local",
	"targetBranch": "main",
	"concurrency":  2,
	"verification": "all",
	"acceptance":   "pick",
	"planReview":   "first",
	"collab":       engine.CollabAssist,
	"reworkLimit":  3,
}

type agentOption struct {
	AgentID      string `json:"agentId"`
	Host         string `json:"host"`
	Availability string `json:"availability"`
}

func (a *App) agents(ctx context.Context) ([]agentOption, error) {
	res, err := a.p.GetAgentsHealth(ctx, sdk.GetAgentsHealthParams{})
	if err != nil {
		return nil, err
	}
	out := make([]agentOption, 0, len(res.Agents))
	for _, r := range res.Agents {
		host := r.Host
		if host == "" {
			host = "local"
		}
		out = append(out, agentOption{AgentID: r.AgentID, Host: host, Availability: string(r.Availability)})
	}
	return out, nil
}

func (a *App) createMeta(ctx context.Context) (any, error) {
	agents, err := a.agents(ctx)
	if err != nil {
		a.logf("agents: %v", err)
		agents = []agentOption{}
	}
	return map[string]any{"agents": agents, "defaults": createDefaults}, nil
}

// createInput is the create form. CreateKey is made once by the page per form, so a second click is the same
// request.
type createInput struct {
	CreateKey      string             `json:"createKey"`
	Title          string             `json:"title"`
	Direction      string             `json:"direction,omitempty"`
	Method         string             `json:"method,omitempty"`
	Host           string             `json:"host,omitempty"`
	Workspace      string             `json:"workspace,omitempty"`
	SharedParallel bool               `json:"sharedParallel,omitempty"`
	Root           string             `json:"root"`
	TargetBranch   string             `json:"targetBranch"`
	Workers        []store.Candidate  `json:"workers"`
	Reviewers      []store.Candidate  `json:"reviewers,omitempty"`
	ReworkLimit    *int               `json:"reworkLimit,omitempty"`
	Concurrency    int                `json:"concurrency"`
	Verification   string             `json:"verification,omitempty"`
	Acceptance     string             `json:"acceptance,omitempty"`
	PlanReview     string             `json:"planReview,omitempty"`
	Collab         string             `json:"collab,omitempty"`
	Tasks          []engine.TaskInput `json:"tasks,omitempty"`
	TasksText      string             `json:"tasksText,omitempty"`
}

type preview struct {
	ID       string
	Operator string
	Plan     engine.Plan
	At       time.Time
}

type previews struct {
	mu   sync.Mutex
	byID map[string]preview
	ids  map[string]keyedID
}

type keyedID struct {
	id string
	at time.Time
}

func newPreviews() *previews { return &previews{byID: map[string]preview{}, ids: map[string]keyedID{}} }

const previewLife = 2 * time.Hour

// idFor keeps one iteration id per create key while the page is open, so every preview of a form names the tag
// the start will make.
func (p *previews) idFor(createKey string) string {
	p.mu.Lock()
	defer p.mu.Unlock()
	if k, ok := p.ids[createKey]; ok {
		p.ids[createKey] = keyedID{id: k.id, at: time.Now()}
		return k.id
	}
	id := engine.NewID()
	p.ids[createKey] = keyedID{id: id, at: time.Now()}
	return id
}

func (p *previews) put(pv preview) {
	p.mu.Lock()
	defer p.mu.Unlock()
	for id, old := range p.byID {
		if time.Since(old.At) > previewLife {
			delete(p.byID, id)
		}
	}
	for key, k := range p.ids {
		if time.Since(k.at) > previewLife {
			delete(p.ids, key)
		}
	}
	p.byID[pv.ID] = pv
}

func (p *previews) get(id string) (preview, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	pv, ok := p.byID[id]
	return pv, ok && time.Since(pv.At) <= previewLife
}

type previewResult struct {
	PreviewID   string   `json:"previewId,omitempty"`
	IterationID string   `json:"iterationId"`
	OK          bool     `json:"ok"`
	Issues      []string `json:"issues"`
	// IssueList is Issues again, each with a code and its facts where the plugin has one.
	IssueList []issue            `json:"issueList"`
	Repo      map[string]string  `json:"repo,omitempty"`
	Tag       string             `json:"tag,omitempty"`
	Worktrees string             `json:"worktrees,omitempty"`
	Grant     any                `json:"grant,omitempty"`
	Tasks     []engine.TaskInput `json:"tasks"`
	Existing  *existingRef       `json:"existing,omitempty"`
}

type existingRef struct {
	ID     string `json:"id"`
	State  string `json:"state"`
	Reason string `json:"reason,omitempty"`
}

func (a *App) createPreview(ctx context.Context, actor engine.Actor, raw json.RawMessage) (any, error) {
	var in createInput
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "invalid form: "+err.Error(), nil)
	}
	eng, err := a.engine(ctx)
	if err != nil {
		return nil, err
	}
	res, _ := a.buildPreview(ctx, eng, actor, in)
	return res, nil
}

// buildPreview checks the form and reads the target branch, and writes nothing anywhere: no git, no database row.
func (a *App) buildPreview(ctx context.Context, eng *engine.Engine, actor engine.Actor, in createInput) (res previewResult, _ *preview) {
	res = previewResult{Issues: []string{}, IssueList: []issue{}, Tasks: []engine.TaskInput{}}
	defer func() {
		for _, s := range res.Issues[len(res.IssueList):] {
			res.IssueList = append(res.IssueList, issue{Text: s})
		}
	}()
	if strings.TrimSpace(in.CreateKey) == "" {
		res.Issues = append(res.Issues, "the page sent no create key")
		return res, nil
	}
	if it, err := eng.Store().IterationByCreateKey(ctx, in.CreateKey); err == nil {
		res.IterationID, res.Existing = it.ID, &existingRef{ID: it.ID, State: it.State, Reason: it.StateReason}
	}
	if res.IterationID == "" {
		res.IterationID = a.previews.idFor(in.CreateKey)
	}
	cfg, issues, codedIssues := a.config(ctx, in)
	for _, ci := range codedIssues {
		res.Issues, res.IssueList = append(res.Issues, ci.Text), append(res.IssueList, ci)
	}
	res.Issues = append(res.Issues, issues...)
	tasks := in.Tasks
	if len(tasks) == 0 {
		tasks = engine.ParseTasks(in.TasksText)
	}
	if err := engine.CheckTasks(tasks, nil); err != nil {
		res.Issues = append(res.Issues, err.Error())
	}
	res.Tasks = tasks
	if cfg.Root == "" || len(issues)+len(codedIssues) > 0 {
		return res, nil
	}
	var baseline, root string
	var err error
	if cfg.Workspace == engine.WorkspaceWorktree {
		baseline, root, err = a.readTarget(ctx, cfg)
	} else {
		var ci *issue
		root, ci = a.readPlace(ctx, cfg)
		if ci != nil {
			res.Issues, res.IssueList = append(res.Issues, ci.Text), append(res.IssueList, *ci)
			return res, nil
		}
	}
	if err != nil {
		res.Issues = append(res.Issues, err.Error())
		return res, nil
	}
	cfg.Root, cfg.CreatedBy = root, actor.ID
	res.Repo = map[string]string{"host": cfg.Host, "root": cfg.Root, "targetBranch": cfg.TargetBranch, "baseline": baseline, "workspace": cfg.Workspace}
	switch cfg.Workspace {
	case engine.WorkspaceWorktree:
		res.Tag = engine.TagName(res.IterationID)
		res.Worktrees = ".worktrees/iter-" + res.IterationID + "-<task>"
	case engine.WorkspaceDir:
		res.Worktrees = ".worktrees/iter-" + res.IterationID + "-<task>"
	}
	grant := engine.GrantRequest(res.IterationID, cfg, baseline)
	res.Grant = map[string]any{"host": grant.Host, "roots": grant.Roots, "agents": grant.Agents, "purposes": grant.Purposes,
		"commands": grant.Commands, "git": grant.Git}
	if len(res.Issues) > 0 {
		return res, nil
	}
	pv := preview{ID: engine.NewID(), Operator: actor.ID, At: time.Now(), Plan: engine.Plan{ID: res.IterationID, CreateKey: in.CreateKey,
		Config: cfg, Tasks: engine.NewTasks(actor, cfg, in.CreateKey, tasks), Baseline: baseline, By: actor}}
	a.previews.put(pv)
	res.PreviewID, res.OK = pv.ID, true
	return res, &pv
}

func oneOf(v string, allowed ...string) bool {
	for _, a := range allowed {
		if v == a {
			return true
		}
	}
	return false
}

// config reads the form into settings and lists what keeps it from starting.
func (a *App) config(ctx context.Context, in createInput) (store.Config, []string, []issue) {
	c := store.Config{Title: strings.TrimSpace(in.Title), Direction: strings.TrimSpace(in.Direction), Method: strings.TrimSpace(in.Method),
		Workspace: strings.TrimSpace(in.Workspace), Host: strings.TrimSpace(in.Host), Root: strings.TrimSpace(in.Root),
		TargetBranch: strings.TrimSpace(in.TargetBranch), Concurrency: in.Concurrency, Verification: in.Verification,
		Acceptance: in.Acceptance, PlanReview: in.PlanReview, Collab: in.Collab, Stop: "list", ReworkLimit: 3, SharedParallel: in.SharedParallel}
	if c.Workspace == "" {
		c.Workspace = engine.WorkspaceWorktree
	}
	var codedIssues []issue
	if !oneOf(c.Workspace, engine.WorkspaceWorktree, engine.WorkspaceDir, engine.WorkspaceShared, engine.WorkspaceText) {
		codedIssues = append(codedIssues, coded("workspace_value", map[string]any{"workspace": c.Workspace}, "the workspace is worktree, dir, shared or text"))
	}
	if c.Workspace != engine.WorkspaceWorktree {
		c.TargetBranch = ""
	}
	if c.Host == "" {
		c.Host = "local"
	}
	if in.ReworkLimit != nil {
		c.ReworkLimit = *in.ReworkLimit
	}
	for k, v := range map[*string]string{&c.Verification: "all", &c.Acceptance: "pick", &c.PlanReview: "first", &c.Collab: engine.CollabAssist} {
		if *k == "" {
			*k = v
		}
	}
	var issues []string
	switch {
	case c.Title == "":
		issues = append(issues, "give the iteration a title")
	case len([]rune(c.Title)) > 200:
		issues = append(issues, "the title is longer than 200 characters")
	}
	if c.Root == "" || !strings.HasPrefix(c.Root, "/") {
		issues = append(issues, "say where the repository is, as an absolute path")
	}
	if c.Workspace == engine.WorkspaceWorktree && !gitops.ValidBranch(c.TargetBranch) {
		issues = append(issues, fmt.Sprintf("%q is not a branch name this plugin takes", c.TargetBranch))
	}
	if c.Concurrency < 1 || c.Concurrency > 16 {
		issues = append(issues, "run 1 to 16 tasks at a time")
	}
	if !oneOf(c.Verification, "all", "pick", "none") {
		issues = append(issues, "review is all, pick or none")
	}
	if !oneOf(c.Acceptance, "auto", "pick", "all") {
		issues = append(issues, "taking work in is auto, pick or all")
	}
	if c.ReworkLimit < 0 || c.ReworkLimit > 100 {
		issues = append(issues, "the rework limit is 0 to 100")
	}
	if !oneOf(c.PlanReview, "auto", "first", "each") {
		issues = append(issues, "plan review is auto, first or each")
	}
	if !oneOf(c.Collab, engine.CollabOff, engine.CollabObserve, engine.CollabAssist, engine.CollabManage) {
		issues = append(issues, "collaboration is off, observe, assist or manage")
	}
	if len(in.Workers) == 0 {
		return c, append(issues, "choose who does the work"), codedIssues
	}
	known, err := a.agents(ctx)
	if err != nil {
		return c, append(issues, "the gateway did not list its agents: "+err.Error()), codedIssues
	}
	var bad []string
	c.Workers, bad = candidates(known, c.Host, in.Workers)
	issues = append(issues, bad...)
	c.Reviewers, bad = candidates(known, c.Host, in.Reviewers)
	return c, append(issues, bad...), codedIssues
}

// readPlace opens a directory for a non-git iteration without a grant and makes sure it is one.
func (a *App) readPlace(ctx context.Context, c store.Config) (string, *issue) {
	h, err := gitops.Repo{WS: a.p, Host: c.Host, Root: c.Root}.Open(ctx)
	if err != nil {
		ci := coded("root_unreachable", map[string]any{"root": c.Root, "host": c.Host, "error": err.Error()}, "cannot open %s on %s: %v", c.Root, c.Host, err)
		return "", &ci
	}
	defer h.Close()
	st, err := a.p.WorkspaceStat(ctx, sdk.WorkspaceStatParams{WorkspaceRef: h.Ref(), Host: c.Host, Path: "."})
	if err != nil || !st.Exists || st.Dir == nil || !*st.Dir {
		ci := coded("root_not_dir", map[string]any{"root": c.Root}, "%s is not a directory", c.Root)
		return "", &ci
	}
	return h.Root(), nil
}

// candidates keeps the agents that are there and work where the repository is, and says what is wrong with the rest.
func candidates(known []agentOption, host string, list []store.Candidate) ([]store.Candidate, []string) {
	hosts := map[string]string{}
	for _, k := range known {
		hosts[k.AgentID] = k.Host
	}
	var out []store.Candidate
	var issues []string
	for _, w := range list {
		h, ok := hosts[w.Agent]
		switch {
		case !ok:
			issues = append(issues, fmt.Sprintf("there is no agent %q", w.Agent))
		case h != host:
			issues = append(issues, fmt.Sprintf("agent %q works on %s, not on %s where the repository is", w.Agent, h, host))
		default:
			w.Host = h
			out = append(out, w)
		}
	}
	return out, issues
}

// readTarget opens the repository without a grant and reads where the target branch is.
func (a *App) readTarget(ctx context.Context, c store.Config) (oid, root string, err error) {
	h, err := gitops.Repo{WS: a.p, Host: c.Host, Root: c.Root}.Open(ctx)
	if err != nil {
		return "", "", fmt.Errorf("cannot open %s on %s: %w", c.Root, c.Host, err)
	}
	defer h.Close()
	top, err := h.TopLevel(ctx)
	if err != nil {
		return "", "", fmt.Errorf("%s is not a git repository: %w", c.Root, err)
	}
	if top != h.Root() {
		return "", "", fmt.Errorf("%s is inside the repository %s; choose its root", c.Root, top)
	}
	oid, err = h.ResolveBranch(ctx, c.TargetBranch)
	if err != nil {
		if f, ok := gitops.IsFailed(err); ok && f.Code == 1 {
			return "", "", fmt.Errorf("the repository has no branch %s with a commit on it; choose another", c.TargetBranch)
		}
		return "", "", err
	}
	return oid, h.Root(), nil
}

type startInput struct {
	CreateKey string `json:"createKey"`
	PreviewID string `json:"previewId"`
}

type startResult struct {
	IterationID string         `json:"iterationId,omitempty"`
	State       string         `json:"state,omitempty"`
	Reason      string         `json:"reason,omitempty"`
	Changed     bool           `json:"changed,omitempty"`
	Preview     *previewResult `json:"preview,omitempty"`
}

// createStart starts what the person previewed. If the target branch moved since, it starts nothing and shows the
// new preview; a start that is repeated, or that comes back after a refused grant, finishes the same iteration.
func (a *App) createStart(ctx context.Context, actor engine.Actor, req sdk.ViewCallRequest) (any, error) {
	var in startInput
	if err := json.Unmarshal(req.Params, &in); err != nil || in.CreateKey == "" {
		return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "createKey and previewId are needed", nil)
	}
	eng, err := a.engine(ctx)
	if err != nil {
		return nil, err
	}
	var plan engine.Plan
	if it, err := eng.Store().IterationByCreateKey(ctx, in.CreateKey); err == nil {
		plan = engine.Plan{ID: it.ID, CreateKey: it.CreateKey, Config: it.Config, By: actor}
		if act, err := eng.Store().Action(ctx, "baseline:"+it.ID); err == nil {
			var want struct{ OID string }
			_ = json.Unmarshal(act.Expected, &want)
			plan.Baseline = want.OID
		}
	} else if !errors.Is(err, store.ErrNotFound) {
		return nil, a.rpcError(err)
	} else {
		pv, ok := a.previews.get(in.PreviewID)
		if !ok || pv.Plan.CreateKey != in.CreateKey || pv.Operator != actor.ID {
			return nil, sdk.NewRPCError(sdk.ErrCodeInvalidParams, "this preview is gone; preview again", nil)
		}
		now, _, err := a.readTarget(ctx, pv.Plan.Config)
		if err != nil {
			return startResult{Reason: err.Error()}, nil
		}
		if now != pv.Plan.Baseline {
			res := previewResult{IterationID: pv.Plan.ID, Issues: []string{fmt.Sprintf("%s moved from %s to %s since the preview; look again before starting",
				pv.Plan.Config.TargetBranch, short(pv.Plan.Baseline), short(now))}}
			return startResult{Changed: true, Preview: &res}, nil
		}
		plan = pv.Plan
	}
	it, err := eng.Begin(ctx, plan, req.Context.ApprovalToken)
	out := startResult{IterationID: it.ID, State: it.State, Reason: it.StateReason}
	if err != nil {
		if out.IterationID == "" {
			return nil, a.rpcError(err)
		}
		out.Reason = firstNonEmpty(out.Reason, err.Error())
	}
	return out, nil
}

func short(oid string) string {
	if len(oid) > 12 {
		return oid[:12]
	}
	return oid
}

func firstNonEmpty(s ...string) string {
	for _, v := range s {
		if v != "" {
			return v
		}
	}
	return ""
}
