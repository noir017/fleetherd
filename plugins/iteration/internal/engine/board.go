package engine

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

type Counts struct {
	Total   int `json:"total"`
	Working int `json:"working"`
	Waiting int `json:"waiting"`
	Queued  int `json:"queued"`
	Done    int `json:"done"`
}

// LandingSummary is what waits on the iteration's fallback branch.
type LandingSummary struct {
	Pending   int        `json:"pending"`
	Branch    string     `json:"branch"`
	Reason    string     `json:"reason,omitempty"`
	Detail    *store.Msg `json:"detail,omitempty"`
	WaitUntil int64      `json:"waitUntil,omitempty"`
	Resolving bool       `json:"resolving,omitempty"`
	ManagerHandling bool `json:"managerHandling,omitempty"`
	Agent     string     `json:"agent,omitempty"`
	TopicID   string     `json:"topicId,omitempty"`
}

type Current struct {
	Task  string `json:"task"`
	Title string `json:"title"`
	Agent string `json:"agent,omitempty"`
}

type IterationSummary struct {
	ID           string          `json:"id"`
	Title        string          `json:"title"`
	State        string          `json:"state"`
	Reason       *store.Msg      `json:"reason,omitempty"`
	WaitUntil    int64           `json:"waitUntil,omitempty"`
	Stop         string          `json:"stop,omitempty"`
	GoalCriteria string          `json:"goalCriteria,omitempty"`
	Constraints  string          `json:"constraints,omitempty"`
	Workspace    string          `json:"workspace"`
	Host         string          `json:"host"`
	Root         string          `json:"root"`
	TargetBranch string          `json:"targetBranch,omitempty"`
	Tag          string          `json:"tag,omitempty"`
	BaselineOID  string          `json:"baselineOid,omitempty"`
	Concurrency  int             `json:"concurrency"`
	Verification string          `json:"verification"`
	Acceptance   string          `json:"acceptance"`
	ReworkLimit  int             `json:"reworkLimit"`
	Workers      []store.Candidate `json:"workers,omitempty"`
	Method       string          `json:"method,omitempty"`
	Counts       Counts          `json:"counts"`
	Needs        int             `json:"needs"`
	Current      *Current        `json:"current,omitempty"`
	Landing      *LandingSummary `json:"landing,omitempty"`
	Limits       *LimitsStatus   `json:"limits,omitempty"`
	MainTopicID  string          `json:"mainTopicId,omitempty"`
	Actions      []string        `json:"actions"`
	CreatedAt    int64           `json:"createdAt"`
	UpdatedAt    int64           `json:"updatedAt"`
}

// Landing is a task's output taken in and kept on the fallback branch, not on the target yet.
type Landing struct {
	State  string     `json:"state"`
	Branch string     `json:"branch"`
	Reason string     `json:"reason,omitempty"`
	Detail *store.Msg `json:"detail,omitempty"`
}

type GitSummary struct {
	Head       string `json:"head"`
	Commits    int    `json:"commits"`
	FilesTotal int    `json:"filesTotal"`
	DirtyTotal int    `json:"dirtyTotal,omitempty"`
}

type ReplySummary struct {
	Status string `json:"status"`
	Chars  int    `json:"chars"`
}

// StaleInput is a prerequisite whose output changed after this task's run was given it.
type StaleInput struct {
	Task    string `json:"task"`
	UsedRev int    `json:"usedRev"`
	NowRev  int    `json:"nowRev"`
}

// TaskRow is one task as a list shows it. Actions are what the person can do with it now.
type TaskRow struct {
	ID            string            `json:"id"`
	Title         string            `json:"title"`
	Phase         string            `json:"phase"`
	WaitReason    string            `json:"waitReason,omitempty"`
	WaitDetail    *store.Msg        `json:"waitDetail,omitempty"`
	WaitUntil     int64             `json:"waitUntil,omitempty"`
	ManagerHandling bool            `json:"managerHandling,omitempty"`
	Approved      bool              `json:"approved"`
	Needs         []string          `json:"needs,omitempty"`
	Revision      int               `json:"revision"`
	SpecRev       int               `json:"specRev,omitempty"`
	Priority      int               `json:"priority"`
	Position      int               `json:"position"`
	Reworks       int               `json:"reworks"`
	Verify        string            `json:"verify,omitempty"`
	SelfAccept    bool              `json:"selfAccept,omitempty"`
	OutputRev     int               `json:"outputRev,omitempty"`
	Agent         string            `json:"agent,omitempty"`
	EffectiveAgent  string          `json:"effectiveAgent,omitempty"`
	EffectiveModel  string          `json:"effectiveModel,omitempty"`
	EffectiveMethod string          `json:"effectiveMethod,omitempty"`
	Overrides       []string        `json:"overrides,omitempty"`
	WorkTopicID   string            `json:"workTopicId,omitempty"`
	ReviewTopicID string            `json:"reviewTopicId,omitempty"`
	RunState      string            `json:"runState,omitempty"`
	Gaps          []string          `json:"gaps,omitempty"`
	Review        *store.Verdict    `json:"review,omitempty"`
	Accepted      bool              `json:"accepted,omitempty"`
	Acceptance    *store.Acceptance `json:"acceptance,omitempty"`
	Delivery      *store.Delivery   `json:"delivery,omitempty"`
	Landing       *Landing          `json:"landing,omitempty"`
	Git           *GitSummary       `json:"git,omitempty"`
	Reply         *ReplySummary     `json:"reply,omitempty"`
	StaleInputs   []StaleInput      `json:"staleInputs,omitempty"`
	Source        store.ActorRef    `json:"source"`
	Actions       []string          `json:"actions"`
}

type Board struct {
	Iteration   IterationSummary `json:"iteration"`
	Tasks       []TaskRow        `json:"tasks"`
	Omitted     *OmittedTasks    `json:"omitted,omitempty"`
	TaskOrder   []string         `json:"taskOrder,omitempty"`
	Seq         int64            `json:"seq"`
	Incremental bool             `json:"incremental,omitempty"`
	Unchanged   bool             `json:"unchanged,omitempty"`
}

// OmittedTasks summarizes finished tasks omitted from a default agent board view.
type OmittedTasks struct {
	Total     int    `json:"total"`
	Done      int    `json:"done"`
	Cancelled int    `json:"cancelled"`
	Skipped   int    `json:"skipped,omitempty"`
	Hint      string `json:"hint"`
}

type RunRow struct {
	ID        string `json:"id"`
	Role      string `json:"role"`
	Agent     string `json:"agent"`
	Model     string `json:"model,omitempty"`
	Method    string `json:"method,omitempty"`
	TopicID   string `json:"topicId,omitempty"`
	State     string `json:"state"`
	Cwd       string `json:"cwd,omitempty"`
	Branch    string `json:"branch,omitempty"`
	BaseOID   string `json:"baseOid,omitempty"`
	OutputRev int    `json:"outputRev,omitempty"`
	Reason    string `json:"reason,omitempty"`
	Brief     string `json:"brief,omitempty"`
	Error     string `json:"error,omitempty"`
	StartedAt int64  `json:"startedAt"`
	EndedAt   int64  `json:"endedAt,omitempty"`
}

type OutputView struct {
	store.Output
	Body string `json:"body,omitempty"`
}

type TaskDetail struct {
	TaskRow
	Spec    store.TaskSpec `json:"spec"`
	Outputs []OutputView   `json:"outputs"`
	Runs    []RunRow       `json:"runs"`
}

// facts is what an iteration's rows are made from, read once.
type facts struct {
	it      store.Iteration
	tasks   []store.Task
	runs    []store.Run
	outputs map[string]store.Output
	byID    map[string]store.Task
	handled map[string]bool
}

func outKey(task string, rev int) string { return task + "\x00" + strconv.Itoa(rev) }

func (e *Engine) facts(ctx context.Context, it store.Iteration) (*facts, error) {
	tasks, err := e.st.Tasks(ctx, it.ID)
	if err != nil {
		return nil, err
	}
	runs, err := e.st.IterationRuns(ctx, it.ID)
	if err != nil {
		return nil, err
	}
	outs, err := e.st.Outputs(ctx, it.ID)
	if err != nil {
		return nil, err
	}
	f := &facts{it: it, tasks: tasks, runs: runs, outputs: map[string]store.Output{}, byID: map[string]store.Task{}}
	for _, o := range outs {
		f.outputs[outKey(o.Task, o.Rev)] = o
	}
	for _, t := range tasks {
		f.byID[t.ID] = t
	}
	return f, nil
}

func (f *facts) current(t store.Task) (store.Output, bool) {
	o, ok := f.outputs[outKey(t.ID, t.OutputRev)]
	return o, ok && t.OutputRev > 0
}

func (f *facts) handledStuck() map[string]bool {
	if f.handled == nil {
		f.handled = handledStuckMarks(f.runs)
	}
	return f.handled
}

func (f *facts) taskManagerHandling(t store.Task) bool {
	if !isStuckTask(t) || !managerCanHandleStuck(f.it) {
		return false
	}
	return !isTaskStuckHandled(t, f.handledStuck())
}

func (f *facts) landingManagerHandling(l *LandingSummary) bool {
	if !isStuckLanding(l) || !managerCanHandleStuck(f.it) {
		return false
	}
	return !f.handledStuck()[landingStuckMark(l)]
}

func (f *facts) managerHandlingKinds() []string {
	var out []string
	for _, t := range f.tasks {
		if f.taskManagerHandling(t) {
			out = append(out, t.WaitReason)
		}
	}
	if l := f.landing(); l != nil && l.ManagerHandling {
		out = append(out, "landing")
	}
	return out
}

// row is a task as the person sees it, with what they can do with it now.
func (f *facts) row(t store.Task) TaskRow {
	waitReason, waitDetail := t.WaitReason, t.WaitDetail
	if store.IsFinishedPhase(t.Phase) {
		waitReason, waitDetail = "", nil
	}
	row := TaskRow{ID: t.ID, Title: t.Spec.Title, Phase: t.Phase, WaitReason: waitReason, WaitDetail: waitDetail, Approved: t.Approved,
		ManagerHandling: f.taskManagerHandling(t),
		Needs: t.Needs, Revision: t.Revision, SpecRev: t.SpecRev, Priority: t.Priority, Position: t.Position, Reworks: t.Reworks, Verify: t.Spec.Verify, SelfAccept: t.Spec.SelfAccept,
		OutputRev: t.OutputRev, Source: t.Spec.Source}
	if isAgentWait(waitReason) && t.WakeAt > 0 {
		row.WaitUntil = t.WakeAt
	}
	if cands := workCandidates(f.it.Config, t); len(cands) > 0 {
		row.EffectiveAgent, row.EffectiveModel = cands[0].Agent, cands[0].Model
	}
	row.EffectiveMethod = effectiveMethod(f.it.Config, t)
	if strings.TrimSpace(t.Spec.Agent) != "" {
		row.Overrides = append(row.Overrides, "agent")
	}
	if strings.TrimSpace(t.Spec.Model) != "" {
		row.Overrides = append(row.Overrides, "model")
	}
	if strings.TrimSpace(t.Spec.Method) != "" {
		row.Overrides = append(row.Overrides, "method")
	}
	active := false
	var lastWork *store.Run
	for i := range f.runs {
		r := f.runs[i]
		if r.Task != t.ID {
			continue
		}
		if r.EndedAt == 0 {
			active, row.RunState = true, r.State
		}
		switch r.Role {
		case store.RoleWork:
			row.Agent, row.WorkTopicID = r.Agent, r.TopicID
			if row.RunState == "" || r.EndedAt == 0 {
				row.RunState = r.State
			}
			lastWork = &f.runs[i]
		case store.RoleReview:
			if r.TopicID != "" {
				row.ReviewTopicID = r.TopicID
			}
		}
	}
	o, ok := f.current(t)
	if ok {
		row.Gaps, row.Review, row.Acceptance, row.Delivery = o.Manifest.Gaps, o.Review, o.Acceptance, o.Delivery
		row.Accepted = taken(o)
		row.Reply = &ReplySummary{Status: o.Manifest.Reply.Status, Chars: o.Manifest.Reply.Chars}
		if g := o.Manifest.Git; g != nil {
			row.Git = &GitSummary{Head: g.Head, Commits: g.Commits, FilesTotal: g.FilesTotal, DirtyTotal: g.DirtyTotal}
		}
		if d := o.Delivery; d.Pending() {
			row.Landing = &Landing{State: "pending", Branch: d.Fallback.Branch, Reason: d.Fallback.Reason, Detail: d.Fallback.Detail}
		}
	}
	if lastWork != nil {
		row.StaleInputs = f.stale(lastWork.Input.Inputs)
	}
	row.Actions = actions(f.it.Config, t, o, ok, active)
	switch {
	case f.it.State == store.StateTerminated:
		row.Actions = keep(row.Actions, "diff")
	case f.it.Config.Workspace == WorkspaceDir:
		row.Actions = slices.DeleteFunc(row.Actions, func(a string) bool { return a == "inspect" || a == "diff" })
	}
	return row
}

// listRow omits fields repeated across every row or long review prose; expanding a task reads them via TaskDetail.
func (f *facts) listRow(t store.Task) TaskRow {
	row := f.row(t)
	row.EffectiveMethod = ""
	if row.Review != nil && row.Review.Basis != "" {
		v := *row.Review
		v.Basis = ""
		row.Review = &v
	}
	return row
}

func keep(list []string, allowed ...string) []string {
	out := []string{}
	for _, a := range list {
		if slices.Contains(allowed, a) {
			out = append(out, a)
		}
	}
	return out
}

// stale lists the prerequisites whose current version is not the one a run was given.
func (f *facts) stale(inputs []store.InputRef) []StaleInput {
	var out []StaleInput
	for _, in := range inputs {
		p, ok := f.byID[in.Task]
		if ok && p.OutputRev != in.Rev {
			out = append(out, StaleInput{Task: in.Task, UsedRev: in.Rev, NowRev: p.OutputRev})
		}
	}
	return out
}

// actions are what the person may do with a task as it stands; the page shows these and nothing else.
func actions(c store.Config, t store.Task, o store.Output, hasOut, active bool) []string {
	out := []string{}
	add := func(a ...string) { out = append(out, a...) }
	add("edit")
	if !t.Approved {
		add("approve")
	}
	if hasOut && o.Manifest.Git != nil && o.Manifest.Git.Commits > 0 {
		add("diff")
	}
	if t.Phase == store.PhaseDone || t.Phase == store.PhaseSkipped || t.Phase == store.PhaseCancelled {
		if t.Phase == store.PhaseDone && hasOut && !active {
			add("reject", "inspect")
		}
		return out
	}
	if !taken(o) {
		add("verification")
	}
	if t.Phase == store.PhaseWork && !active {
		add("move")
	}
	if !(t.Phase == store.PhaseDeliver && t.WaitReason == "") {
		add("cancel")
	}
	switch t.WaitReason {
	case WaitRunFailed, WaitReviewMissing, WaitInputs, WaitMergeBlocked, WaitMergeConflict, WaitCheckFailed, WaitCheckEnv, WaitCheckDenied, WaitReworkLimit:
		add("retry")
	}
	if active || !hasOut {
		if !active && t.Phase == store.PhaseWork && t.OutputRev == 0 && t.WaitReason == WaitRunFailed {
			add("inspect")
		}
		return out
	}
	switch t.Phase {
	case store.PhaseReview, store.PhaseAccept:
		if o.Review == nil {
			add("verify")
		}
		if needsAnyway(c, t, o) {
			add("accept_anyway")
		} else {
			add("accept")
		}
		add("reject")
	case store.PhaseWork:
		if !taken(o) {
			add("accept_anyway")
		}
	case store.PhaseDeliver:
		if t.WaitReason != "" {
			add("reject")
		}
	}
	return append(out, "inspect")
}

// progress counts the tasks by where they stand, and names the one whose session started first.
func (f *facts) progress() (Counts, *Current) {
	var c Counts
	var cur *Current
	running := map[string]store.Run{}
	for _, r := range f.runs {
		if r.EndedAt == 0 && r.Task != "" {
			if _, ok := running[r.Task]; !ok {
				running[r.Task] = r
			}
		}
	}
	var first *store.Run
	for _, t := range f.tasks {
		c.Total++
		r, busy := running[t.ID]
		switch {
		case t.Phase == store.PhaseDone || t.Phase == store.PhaseSkipped || t.Phase == store.PhaseCancelled:
			c.Done++
		case t.WaitReason != "" || !t.Approved:
			c.Waiting++
		case busy || t.Phase != store.PhaseWork:
			c.Working++
		default:
			c.Queued++
		}
		if busy && (first == nil || r.StartedAt < first.StartedAt) {
			first = &r
			cur = &Current{Task: t.ID, Title: t.Spec.Title, Agent: r.Agent}
		}
	}
	return c, cur
}

func (e *Engine) summary(ctx context.Context, it store.Iteration, f *facts) (IterationSummary, error) {
	if f == nil {
		var err error
		if f, err = e.facts(ctx, it); err != nil {
			return IterationSummary{}, err
		}
	}
	s := IterationSummary{ID: it.ID, Title: it.Config.Title, State: it.State, Reason: it.StateReason,
		WaitUntil: it.WakeAt,
		Stop: it.Config.Stop, GoalCriteria: it.Config.GoalCriteria, Constraints: it.Config.Constraints, Workspace: it.Config.Workspace,
		Host: it.Config.Host, Root: it.Config.Root,
		TargetBranch: it.Config.TargetBranch, BaselineOID: it.BaselineOID, Concurrency: it.Config.Concurrency,
		Verification: it.Config.Verification, Acceptance: it.Config.Acceptance, ReworkLimit: it.Config.ReworkLimit,
		Workers: it.Config.Workers, Method: it.Config.Method, Actions: []string{},
		CreatedAt: it.CreatedAt, UpdatedAt: it.UpdatedAt}
	if it.Config.Workspace == WorkspaceWorktree {
		s.Tag = TagName(it.ID)
	}
	for _, r := range f.runs {
		if r.Role == store.RoleManager && r.TopicKey == legacyManagerTopicKey(it.ID) && r.TopicID != "" {
			s.MainTopicID = r.TopicID
		}
	}
	if it.MainTopicID != "" {
		s.MainTopicID = it.MainTopicID
	}
	s.Counts, s.Current = f.progress()
	s.Landing = f.landing()
	s.Limits = e.limitsStatus(ctx, it, f.tasks, false)
	items := f.decisions()
	s.Needs = len(items)
	s.Actions = iterationActions(it, s.Landing != nil)
	return s, nil
}

func landingSummary(it store.Iteration, outputs []store.Output, runs []store.Run) *LandingSummary {
	var l *LandingSummary
	for _, o := range outputs {
		if d := o.Delivery; d.Pending() {
			if l == nil {
				l = &LandingSummary{Branch: d.Fallback.Branch}
			}
			l.Pending++
			l.Reason, l.Detail = d.Fallback.Reason, d.Fallback.Detail
			if isAgentWait(l.Reason) && it.WakeAt > 0 {
				l.WaitUntil = it.WakeAt
			}
		}
	}
	if l != nil {
		for _, r := range runs {
			if r.Role != store.RoleLanding {
				continue
			}
			if r.EndedAt == 0 {
				l.Resolving = true
				l.Agent = r.Agent
				if r.TopicID != "" {
					l.TopicID = r.TopicID
				}
			} else if !l.Resolving && r.TopicID != "" {
				l.TopicID = r.TopicID
			}
		}
	}
	return l
}

func (f *facts) landing() *LandingSummary {
	outs := make([]store.Output, 0, len(f.outputs))
	for _, o := range f.outputs {
		outs = append(outs, o)
	}
	l := landingSummary(f.it, outs, f.runs)
	if l != nil {
		l.ManagerHandling = f.landingManagerHandling(l)
	}
	return l
}

// Decision is one thing an iteration waits for someone to decide or do.
type Decision struct {
	ID             string     `json:"id"`
	Iteration      string     `json:"iteration"`
	IterationTitle string     `json:"iterationTitle"`
	Kind           string     `json:"kind"`
	Since          int64      `json:"since"`
	Detail         *store.Msg `json:"detail,omitempty"`
	Row            *TaskRow   `json:"row,omitempty"`
	Actions        []string   `json:"actions"`
}

// decisions lists what waits for someone: every waiting task, every task waiting for approval, and work kept on
// the fallback branch.
func (f *facts) decisions() []Decision {
	var out []Decision
	for _, t := range f.tasks {
		if store.IsFinishedPhase(t.Phase) {
			continue
		}
		kind := t.WaitReason
		since := t.UpdatedAt
		if kind == "" && !t.Approved && t.Phase == store.PhaseWork {
			kind = "approve"
		}
		if kind == "" || isAgentWait(kind) {
			continue
		}
		if f.taskManagerHandling(t) {
			continue
		}
		row := f.row(t)
		out = append(out, Decision{ID: f.it.ID + "/" + t.ID, Iteration: f.it.ID, IterationTitle: f.it.Config.Title, Kind: kind, Since: since,
			Detail: t.WaitDetail, Row: &row, Actions: row.Actions})
	}
	if l := f.landing(); isStuckLanding(l) && !l.ManagerHandling {
		out = append(out, Decision{ID: f.it.ID + "/landing", Iteration: f.it.ID, IterationTitle: f.it.Config.Title, Kind: "landing",
			Since: f.it.UpdatedAt, Detail: l.Detail, Actions: []string{"retry_landing"}})
	}
	return out
}

// Decisions lists what waits for someone in one iteration, or in every one the caller may see.
func (e *Engine) Decisions(ctx context.Context, a Actor, iid string) (map[string]any, error) {
	var its []store.Iteration
	if iid != "" {
		it, err := e.iteration(ctx, a, iid, OpView)
		if err != nil {
			return nil, err
		}
		its = []store.Iteration{it}
	} else {
		all, err := e.st.Iterations(ctx)
		if err != nil {
			return nil, err
		}
		for _, it := range all {
			if authorize(a, it, OpView) == nil && it.State != store.StateTerminated {
				its = append(its, it)
			}
		}
	}
	items := []Decision{}
	for _, it := range its {
		f, err := e.facts(ctx, it)
		if err != nil {
			return nil, err
		}
		items = append(items, f.decisions()...)
	}
	seq, err := e.st.LatestSeq(ctx)
	return map[string]any{"items": items, "seq": seq}, err
}

func (e *Engine) Board(ctx context.Context, it store.Iteration) (Board, error) {
	return e.board(ctx, it, true)
}

func (e *Engine) board(ctx context.Context, it store.Iteration, includeFinished bool) (Board, error) {
	f, err := e.facts(ctx, it)
	if err != nil {
		return Board{}, err
	}
	sum, err := e.summary(ctx, it, f)
	if err != nil {
		return Board{}, err
	}
	b := Board{Iteration: sum, Tasks: make([]TaskRow, 0, len(f.tasks))}
	if includeFinished {
		for _, t := range f.tasks {
			b.Tasks = append(b.Tasks, f.listRow(t))
		}
	} else {
		omitted := &OmittedTasks{
			Hint: fmt.Sprintf("Finished tasks are omitted by default; pass --all (`iterations view %s --all`) or all=true to see all tasks, or specify a task ID to view any task.", it.ID),
		}
		for _, t := range f.tasks {
			if store.IsFinishedPhase(t.Phase) {
				omitted.Total++
				switch t.Phase {
				case store.PhaseDone:
					omitted.Done++
				case store.PhaseCancelled:
					omitted.Cancelled++
				case store.PhaseSkipped:
					omitted.Skipped++
				}
				continue
			}
			b.Tasks = append(b.Tasks, f.listRow(t))
		}
		b.Omitted = omitted
	}
	b.Seq, err = e.st.LatestSeq(ctx)
	return b, err
}

// BoardSince returns only the tasks that changed since sinceSeq when the delta is small, or falls back to a full Board.
func (e *Engine) BoardSince(ctx context.Context, it store.Iteration, sinceSeq int64) (Board, error) {
	if sinceSeq <= 0 {
		return e.Board(ctx, it)
	}
	latest, err := e.st.LatestSeq(ctx)
	if err != nil {
		return Board{}, err
	}
	if latest <= sinceSeq {
		return Board{Seq: latest, Unchanged: true}, nil
	}
	entries, err := e.st.History(ctx, it.ID, sinceSeq, 201)
	if err != nil {
		return Board{}, err
	}
	if len(entries) == 0 {
		return Board{Seq: latest, Unchanged: true}, nil
	}
	full := len(entries) > 200
	changed := map[string]bool{}
	if !full {
		for _, ent := range entries {
			if ent.Kind == "settings" || ent.Kind == "terminated" || ent.Kind == "paused" || ent.Kind == "resumed" ||
				ent.Kind == "manager_woken" || ent.Kind == "manager_completed" || (ent.Kind == "run_failed" && ent.Task == "") {
				full = true
				break
			}
			if ent.Task != "" {
				changed[ent.Task] = true
			}
		}
	}
	f, err := e.facts(ctx, it)
	if err != nil {
		return Board{}, err
	}
	sum, err := e.summary(ctx, it, f)
	if err != nil {
		return Board{}, err
	}
	if !full && len(changed) > 0 {
		for _, t := range f.tasks {
			if changed[t.ID] {
				continue
			}
			for _, dep := range t.Needs {
				if changed[dep] {
					changed[t.ID] = true
					break
				}
			}
		}
	}
	if full || len(changed) > 25 || (len(f.tasks) > 0 && len(changed)*2 > len(f.tasks)) {
		b := Board{Iteration: sum, Tasks: make([]TaskRow, 0, len(f.tasks)), Seq: latest}
		for _, t := range f.tasks {
			b.Tasks = append(b.Tasks, f.listRow(t))
		}
		return b, nil
	}
	order := make([]string, len(f.tasks))
	rows := make([]TaskRow, 0, len(changed))
	for i, t := range f.tasks {
		order[i] = t.ID
		if changed[t.ID] {
			rows = append(rows, f.listRow(t))
		}
	}
	return Board{Iteration: sum, Tasks: rows, TaskOrder: order, Seq: latest, Incremental: true}, nil
}

// changedRows answers a write with the rows it changed and what the iteration still waits for.
func (e *Engine) changedRows(ctx context.Context, it store.Iteration, ids ...string) (Changed, error) {
	f, err := e.facts(ctx, it)
	if err != nil {
		return Changed{}, err
	}
	out := Changed{Needs: len(f.decisions())}
	for _, id := range ids {
		if t, ok := f.byID[id]; ok {
			out.Tasks = append(out.Tasks, f.row(t))
		}
	}
	return out, nil
}

func (e *Engine) TaskDetail(ctx context.Context, it store.Iteration, id string, body bool) (TaskDetail, error) {
	f, err := e.facts(ctx, it)
	if err != nil {
		return TaskDetail{}, err
	}
	t, ok := f.byID[id]
	if !ok {
		return TaskDetail{}, refuse(RefusedNotFound, say("no_task", "iteration", it.ID, "task", id), "iteration %s has no task %q", it.ID, id)
	}
	d := TaskDetail{TaskRow: f.row(t), Spec: t.Spec, Outputs: []OutputView{}, Runs: []RunRow{}}
	for _, r := range f.runs {
		if r.Task != id {
			continue
		}
		row := RunRow{ID: r.ID, Role: r.Role, Agent: r.Agent, Model: r.Input.Candidate.Model, Method: r.Input.Method, TopicID: r.TopicID, State: r.State, Cwd: r.Input.Cwd, Branch: r.Input.Branch,
			BaseOID: r.Input.BaseOID, OutputRev: r.Input.OutputRev, Brief: r.Input.Brief, Error: r.Result.Error, StartedAt: r.StartedAt, EndedAt: r.EndedAt}
		if ret := r.Input.Return; ret != nil {
			row.OutputRev, row.Reason = ret.Rev, ret.Text
		}
		d.Runs = append(d.Runs, row)
	}
	for rev := 1; rev <= t.OutputRev; rev++ {
		o, ok := f.outputs[outKey(id, rev)]
		if !ok {
			continue
		}
		v := OutputView{Output: o}
		if body && rev == t.OutputRev {
			if v.Body, err = e.st.OutputBody(ctx, it.ID, id, rev); err != nil && !errors.Is(err, store.ErrNotFound) {
				return d, err
			}
		}
		d.Outputs = append(d.Outputs, v)
	}
	return d, nil
}

// actorRef reads back a history entry's actor label.
func actorRef(label string) store.ActorRef {
	kind, id, _ := strings.Cut(label, ":")
	return store.ActorRef{Kind: kind, ID: id}
}
