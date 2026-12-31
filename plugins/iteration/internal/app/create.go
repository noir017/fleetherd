package app

import (
	"context"
	"encoding/json"
	"errors"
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
	"stop":         engine.StopList,
	"reworkLimit":  3,
}

type agentOption struct {
	AgentID      string `json:"agentId"`
	Host         string `json:"host"`
	Availability string `json:"availability"`
}

func (a *App) agents(ctx context.Context) ([]agentOption, error) {
	if a.listAgents != nil {
		return a.listAgents(ctx)
	}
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
	CreateKey    string             `json:"createKey"`
	Title        string             `json:"title"`
	Workspace    string             `json:"workspace,omitempty"`
	Manager      *store.Manager     `json:"manager,omitempty"`
	Schedules    []store.Schedule   `json:"schedules,omitempty"`
	Direction    string             `json:"direction,omitempty"`
	GoalCriteria string             `json:"goalCriteria,omitempty"`
	Constraints  string             `json:"constraints,omitempty"`
	Method       string             `json:"method,omitempty"`
	Stop         string             `json:"stop,omitempty"`
	Host         string             `json:"host,omitempty"`
	Root         string             `json:"root"`
	TargetBranch string             `json:"targetBranch"`
	Workers      []store.Candidate  `json:"workers"`
	Reviewers    []store.Candidate  `json:"reviewers,omitempty"`
	ReworkLimit  *int               `json:"reworkLimit,omitempty"`
	Concurrency  int                `json:"concurrency"`
	Verification string             `json:"verification,omitempty"`
	Acceptance   string             `json:"acceptance,omitempty"`
	PlanReview   string             `json:"planReview,omitempty"`
	Collab       string             `json:"collab,omitempty"`
	Commands     *store.Commands    `json:"commands,omitempty"`
	Limits       *store.Limits      `json:"limits,omitempty"`
	Tasks        []engine.TaskInput `json:"tasks,omitempty"`
	TasksText    string             `json:"tasksText,omitempty"`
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
	PreviewID   string             `json:"previewId,omitempty"`
	IterationID string             `json:"iterationId"`
	OK          bool               `json:"ok"`
	Issues      []*store.Msg       `json:"issues"`
	Repo        map[string]string  `json:"repo,omitempty"`
	Tag         string             `json:"tag,omitempty"`
	Worktrees   string             `json:"worktrees,omitempty"`
	Grant       any                `json:"grant,omitempty"`
	Tasks       []engine.TaskInput `json:"tasks"`
	Existing    *existingRef       `json:"existing,omitempty"`
}

type existingRef struct {
	ID     string     `json:"id"`
	State  string     `json:"state"`
	Reason *store.Msg `json:"reason,omitempty"`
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
func (a *App) buildPreview(ctx context.Context, eng *engine.Engine, actor engine.Actor, in createInput) (previewResult, *preview) {
	res := previewResult{Issues: []*store.Msg{}, Tasks: []engine.TaskInput{}}
	if strings.TrimSpace(in.CreateKey) == "" {
		res.Issues = append(res.Issues, engine.Say("no_create_key"))
		return res, nil
	}
	if it, err := eng.Store().IterationByCreateKey(ctx, in.CreateKey); err == nil {
		res.IterationID, res.Existing = it.ID, &existingRef{ID: it.ID, State: it.State, Reason: it.StateReason}
	}
	if res.IterationID == "" {
		res.IterationID = a.previews.idFor(in.CreateKey)
	}
	cfg, issues := a.config(ctx, in)
	res.Issues = append(res.Issues, issues...)
	tasks := in.Tasks
	if len(tasks) == 0 {
		tasks = engine.ParseTasks(in.TasksText)
	}
	if len(tasks) > 0 || (cfg.Stop == engine.StopList && cfg.Manager == nil) {
		if err := engine.CheckTasks(tasks, nil, cfg.Workers...); err != nil {
			res.Issues = append(res.Issues, engine.Said(err))
		}
	}
	res.Tasks = tasks
	if cfg.Root == "" || len(issues) > 0 {
		return res, nil
	}
	baseline, root, issue := a.readPlace(ctx, cfg)
	if issue != nil {
		res.Issues = append(res.Issues, issue)
		return res, nil
	}
	cfg.Root, cfg.CreatedBy = root, actor.ID
	res.Repo = map[string]string{"host": cfg.Host, "root": cfg.Root}
	if cfg.Workspace == engine.WorkspaceWorktree {
		res.Repo["targetBranch"], res.Repo["baseline"] = cfg.TargetBranch, baseline
		res.Tag = engine.TagName(res.IterationID)
		res.Worktrees = ".worktrees/iter-" + res.IterationID + "-<task>"
	}
	res.Grant = grantView(engine.GrantRequest(res.IterationID, cfg, baseline))
	if len(res.Issues) > 0 {
		return res, nil
	}
	pv := preview{ID: engine.NewID(), Operator: actor.ID, At: time.Now(), Plan: engine.Plan{ID: res.IterationID, CreateKey: in.CreateKey,
		Config: cfg, Tasks: engine.NewTasks(actor, cfg, in.CreateKey, tasks), Baseline: baseline, By: actor}}
	a.previews.put(pv)
	res.PreviewID, res.OK = pv.ID, true
	return res, &pv
}

func grantView(g sdk.RequestScopeGrantParams) map[string]any {
	out := map[string]any{"host": g.Host, "roots": g.Roots, "agents": g.Agents, "purposes": g.Purposes, "commands": g.Commands}
	if g.Git != nil {
		out["git"] = g.Git
	}
	return out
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
func (a *App) config(ctx context.Context, in createInput) (store.Config, []*store.Msg) {
	c := store.Config{Title: strings.TrimSpace(in.Title), Direction: strings.TrimSpace(in.Direction),
		GoalCriteria: strings.TrimSpace(in.GoalCriteria), Constraints: strings.TrimSpace(in.Constraints),
		Method: strings.TrimSpace(in.Method),
		Workspace: strings.TrimSpace(in.Workspace), Host: strings.TrimSpace(in.Host), Root: strings.TrimSpace(in.Root),
		TargetBranch: strings.TrimSpace(in.TargetBranch), Concurrency: in.Concurrency, Verification: in.Verification,
		Acceptance: in.Acceptance, PlanReview: in.PlanReview, Collab: in.Collab, Stop: strings.TrimSpace(in.Stop), ReworkLimit: 3}
	if c.Host == "" {
		c.Host = "local"
	}
	if in.ReworkLimit != nil {
		c.ReworkLimit = *in.ReworkLimit
	}
	for k, v := range map[*string]string{&c.Workspace: engine.WorkspaceWorktree, &c.Verification: "all", &c.Acceptance: "pick", &c.PlanReview: "first",
		&c.Collab: engine.CollabAssist, &c.Stop: engine.StopList} {
		if *k == "" {
			*k = v
		}
	}
	issues := formIssues(&c)
	issues = append(issues, scheduleIssues(&c, in.Schedules)...)
	normalizeCommands(&c, in.Commands)
	lim, limIssues := engine.NormalizeLimits(in.Limits)
	c.Limits = lim
	issues = append(issues, limIssues...)
	if len(in.Workers) == 0 {
		return c, append(issues, engine.Say("need_workers"))
	}
	known, err := a.agents(ctx)
	if err != nil {
		return c, append(issues, engine.Say("agents_unlisted", "error", err.Error()))
	}
	var bad []*store.Msg
	c.Workers, bad = candidates(known, c.Host, in.Workers)
	issues = append(issues, bad...)
	c.Reviewers, bad = candidates(known, c.Host, in.Reviewers)
	issues = append(issues, bad...)
	if m := in.Manager; m != nil && strings.TrimSpace(m.Agent) != "" {
		if m.WakeEveryMinutes < 0 {
			issues = append(issues, engine.Say("bad_wake_every"))
		}
		if m.ReviewEveryTasks < 0 {
			issues = append(issues, engine.Say("bad_review_every_tasks"))
		}
		var got []store.Candidate
		got, bad = candidates(known, c.Host, []store.Candidate{m.Candidate})
		issues = append(issues, bad...)
		if len(got) == 1 {
			var wakeOnStuck *bool
			if m.WakeOnStuck != nil {
				v := *m.WakeOnStuck
				wakeOnStuck = &v
			}
			c.Manager = &store.Manager{
				Candidate:        got[0],
				Instructions:     strings.TrimSpace(m.Instructions),
				WakeEveryMinutes: m.WakeEveryMinutes,
				ReviewEveryTasks: m.ReviewEveryTasks,
				WakeOnStuck:      wakeOnStuck,
			}
		}
	}
	if c.Stop == engine.StopGoal || c.Stop == engine.StopExplore {
		if c.Manager == nil {
			issues = append(issues, engine.Say("need_manager"))
		}
		if c.Direction == "" {
			if c.Stop == engine.StopGoal {
				issues = append(issues, engine.Say("need_goal"))
			} else {
				issues = append(issues, engine.Say("need_direction"))
			}
		}
	}
	return c, issues
}

// formIssues checks the plain fields of the form, and fixes what the way of working decides.
func formIssues(c *store.Config) []*store.Msg {
	var issues []*store.Msg
	add := func(code string, kv ...any) { issues = append(issues, engine.Say(code, kv...)) }
	switch {
	case c.Title == "":
		add("need_title")
	case len([]rune(c.Title)) > 200:
		add("title_long", "max", 200)
	}
	if c.Root == "" || !strings.HasPrefix(c.Root, "/") {
		add("need_root")
	}
	switch c.Workspace {
	case engine.WorkspaceDir:
		c.TargetBranch, c.Concurrency = "", 1
	case engine.WorkspaceWorktree:
		if !gitops.ValidBranch(c.TargetBranch) {
			add("bad_branch", "branch", c.TargetBranch)
		}
		if c.Concurrency < 1 || c.Concurrency > 16 {
			add("bad_concurrency", "min", 1, "max", 16)
		}
	default:
		add("bad_workspace")
	}
	if c.Stop == "" {
		c.Stop = engine.StopList
	}
	for _, ch := range []struct {
		field, v string
		allowed  []string
	}{
		{"verification", c.Verification, []string{"all", "pick", "none"}},
		{"acceptance", c.Acceptance, []string{"auto", "pick", "all"}},
		{"planReview", c.PlanReview, []string{"auto", "first", "each"}},
		{"collab", c.Collab, []string{engine.CollabOff, engine.CollabObserve, engine.CollabAssist, engine.CollabManage}},
		{"stop", c.Stop, []string{engine.StopList, engine.StopGoal, engine.StopExplore}},
	} {
		if !oneOf(ch.v, ch.allowed...) {
			add("bad_choice", "field", ch.field, "allowed", strings.Join(ch.allowed, ", "))
		}
	}
	if c.ReworkLimit < 0 || c.ReworkLimit > 100 {
		add("bad_rework_limit", "min", 0, "max", 100)
	}
	return issues
}

func normalizeCommands(c *store.Config, in *store.Commands) {
	if in == nil || c.Workspace != engine.WorkspaceWorktree {
		return
	}
	var check []string
	for _, raw := range in.Check {
		if s := strings.TrimSpace(raw); s != "" {
			check = append(check, s)
		}
	}
	c.Commands.Check = check
}

// scheduleIssues keeps the schedules that have five cron fields and a task; the gateway checks the cron itself when
// it is registered.
func scheduleIssues(c *store.Config, list []store.Schedule) []*store.Msg {
	var issues []*store.Msg
	for i, s := range list {
		s.Cron, s.Text = strings.TrimSpace(s.Cron), strings.TrimSpace(s.Text)
		if len(strings.Fields(s.Cron)) != 5 {
			issues = append(issues, engine.Say("bad_cron", "n", i+1, "cron", s.Cron))
		}
		if s.Text == "" {
			issues = append(issues, engine.Say("need_schedule_text", "n", i+1))
		}
		c.Schedules = append(c.Schedules, s)
	}
	return issues
}

// candidates keeps the agents that are there and work where the repository is, and says what is wrong with the rest.
func candidates(known []agentOption, host string, list []store.Candidate) ([]store.Candidate, []*store.Msg) {
	hosts := map[string]string{}
	for _, k := range known {
		hosts[k.AgentID] = k.Host
	}
	var out []store.Candidate
	var issues []*store.Msg
	for _, w := range list {
		h, ok := hosts[w.Agent]
		switch {
		case !ok:
			issues = append(issues, engine.Say("no_agent", "agent", w.Agent))
		case h != host:
			issues = append(issues, engine.Say("agent_elsewhere", "agent", w.Agent, "host", h, "want", host))
		default:
			w.Host = h
			w.Model = strings.TrimSpace(w.Model)
			w.Effort = strings.TrimSpace(w.Effort)
			out = append(out, w)
		}
	}
	return out, issues
}

// readPlace opens where the work is to be done, without a grant: a folder is only resolved; of a repository it reads
// where the target branch is.
func (a *App) readPlace(ctx context.Context, c store.Config) (oid, root string, issue *store.Msg) {
	h, err := gitops.Repo{WS: a.p, Host: c.Host, Root: c.Root}.Open(ctx)
	if err != nil {
		return "", "", engine.Say("cannot_open", "root", c.Root, "host", c.Host, "error", err.Error())
	}
	defer h.Close()
	if c.Workspace == engine.WorkspaceDir {
		return "", h.Root(), nil
	}
	top, err := h.TopLevel(ctx)
	if err != nil {
		return "", "", engine.Say("not_git", "root", c.Root, "error", err.Error())
	}
	if top != h.Root() {
		return "", "", engine.Say("not_repo_root", "root", c.Root, "top", top)
	}
	oid, err = h.ResolveBranch(ctx, c.TargetBranch)
	if err != nil {
		if f, ok := gitops.IsFailed(err); ok && f.Code == 1 {
			return "", "", engine.Say("no_branch", "branch", c.TargetBranch)
		}
		return "", "", engine.Say("cannot_open", "root", c.Root, "host", c.Host, "error", err.Error())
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
	Reason      *store.Msg     `json:"reason,omitempty"`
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
		plan = a.planOf(ctx, eng, it, actor)
	} else if !errors.Is(err, store.ErrNotFound) {
		return nil, a.rpcError(err)
	} else {
		pv, ok := a.previews.get(in.PreviewID)
		if !ok || pv.Plan.CreateKey != in.CreateKey || pv.Operator != actor.ID {
			return nil, a.rpcError(&engine.Refusal{Kind: engine.RefusedInvalid, Msg: "this preview is gone; preview again", Said: engine.Say("preview_gone")})
		}
		now, _, issue := a.readPlace(ctx, pv.Plan.Config)
		if issue != nil {
			return startResult{Reason: issue}, nil
		}
		if now != pv.Plan.Baseline {
			res := previewResult{IterationID: pv.Plan.ID, Issues: []*store.Msg{engine.Say("target_moved", "branch", pv.Plan.Config.TargetBranch,
				"from", short(pv.Plan.Baseline), "to", short(now))}}
			return startResult{Changed: true, Preview: &res}, nil
		}
		plan = pv.Plan
	}
	it, err := eng.Begin(ctx, plan, engine.Approval{ViewToken: req.Context.ApprovalToken})
	out := startResult{IterationID: it.ID, State: it.State, Reason: it.StateReason}
	if err != nil {
		if out.IterationID == "" {
			return nil, a.rpcError(err)
		}
		if !out.Reason.Set() {
			out.Reason = engine.Said(err)
		}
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
