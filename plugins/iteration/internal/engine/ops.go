package engine

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// The management operations. The page, the bound tools, `fleetherd plugin-call` and the supervision service all
// call these, and authorize is the only place that says who may.

type ActorKind string

const (
	ActorHuman  ActorKind = "human"
	ActorAgent  ActorKind = "agent"
	ActorPlugin ActorKind = "plugin"
)

// Actor is who asks, as the gateway vouched for it: a person on the page, an agent's conversation, or a plugin.
type Actor struct {
	Kind  ActorKind
	ID    string
	Agent string
}

func (a Actor) Ref() store.ActorRef {
	return store.ActorRef{Kind: string(a.Kind), ID: a.ID, Agent: a.Agent}
}

func (a Actor) label() string { return string(a.Kind) + ":" + a.ID }

type Op string

const (
	OpView         Op = "view"
	OpAddTasks     Op = "tasks.add"
	OpDeliverTasks Op = "tasks.deliver"
	OpEditTask     Op = "task.edit"
	OpMoveTask     Op = "task.move"
	OpCancelTask   Op = "task.cancel"
	OpVerify       Op = "verify"
	OpInspect      Op = "inspect"
	OpAccept       Op = "accept"
	OpReject       Op = "reject"
	OpRetry        Op = "retry"
	OpApprove      Op = "approve"
	OpVerification Op = "verification"
	OpPause        Op = "pause"
	OpResume       Op = "resume"
	OpComplete     Op = "complete"
	OpTerminate    Op = "terminate"
	OpTakeover     Op = "takeover"
	OpHandback     Op = "handback"
	OpCreate       Op = "create"
	OpSettings     Op = "settings"
	OpMemoryWrite  Op = "memory.write"
)

// Stop modes: how an iteration decides when it is done.
const (
	StopList    = "list"
	StopGoal    = "goal"
	StopExplore = "explore"
)

// Collaboration levels a plugin caller is held to, per iteration.
const (
	CollabOff     = "off"
	CollabObserve = "observe"
	CollabAssist  = "assist"
	CollabManage  = "manage"
)

var collabRank = map[string]int{CollabOff: 0, CollabObserve: 1, CollabAssist: 2, CollabManage: 3}

// opRank is the collaboration level a plugin needs for an operation below manage; at manage a plugin may do
// anything a person or agent can.
var opRank = map[Op]int{OpView: 1, OpAddTasks: 2, OpVerify: 2, OpInspect: 2, OpMemoryWrite: 2}

// Refusal is an answer for the caller: Msg in words an agent can act on, Said as a code for the page.
type Refusal struct {
	Kind string
	Msg  string
	Said *store.Msg
}

const (
	RefusedDenied   = "denied"
	RefusedInvalid  = "invalid"
	RefusedNotFound = "not_found"
	RefusedStale    = "stale"
	RefusedConflict = "conflict"
)

func (r *Refusal) Error() string { return r.Msg }

func refuse(kind string, said *store.Msg, format string, args ...any) error {
	return &Refusal{Kind: kind, Msg: fmt.Sprintf(format, args...), Said: said}
}

// say is something said to a person: a code, and its values as name, value pairs.
func say(code string, kv ...any) *store.Msg {
	m := &store.Msg{Code: code}
	for i := 0; i+1 < len(kv); i += 2 {
		if m.Params == nil {
			m.Params = map[string]any{}
		}
		m.Params[fmt.Sprint(kv[i])] = kv[i+1]
	}
	return m
}

// Say is say for the plugin's front door.
func Say(code string, kv ...any) *store.Msg { return say(code, kv...) }

func sameMsg(a, b *store.Msg) bool {
	return string(mustJSON(a)) == string(mustJSON(b)) || (!a.Set() && !b.Set())
}

// unsaid clears a reason or a wait detail.
func unsaid() *store.Msg { return &store.Msg{} }

// Said is what a refusal says to a person, or a plain error said as it is.
func Said(err error) *store.Msg {
	var r *Refusal
	if errors.As(err, &r) && r.Said != nil {
		return r.Said
	}
	return say("error", "error", errText(err))
}

// authorize is the one place that says who may do what: a person or an agent anything, a plugin what the
// iteration's collaboration level allows (at manage, all operations).
func authorize(a Actor, it store.Iteration, op Op) error {
	switch a.Kind {
	case ActorHuman, ActorAgent:
		return nil
	case ActorPlugin:
		if op == OpDeliverTasks {
			return nil
		}
		level := it.Config.Collab
		if level == "" {
			level = CollabAssist
		}
		if level == CollabManage {
			return nil
		}
		if need, ok := opRank[op]; ok && collabRank[level] >= need {
			return nil
		}
		return refuse(RefusedDenied, say("denied"), "access denied or resource unavailable")
	}
	return refuse(RefusedDenied, say("denied"), "unknown caller")
}

func (e *Engine) iteration(ctx context.Context, a Actor, iid string, op Op) (store.Iteration, error) {
	it, err := e.st.Iteration(ctx, iid)
	if errors.Is(err, store.ErrNotFound) {
		if a.Kind == ActorPlugin {
			return it, refuse(RefusedDenied, say("denied"), "access denied or resource unavailable")
		}
		return it, refuse(RefusedNotFound, say("no_iteration", "iteration", iid), "there is no iteration %q", iid)
	}
	if err != nil {
		return it, err
	}
	if err := authorize(a, it, op); err != nil {
		return it, err
	}
	if it.State == store.StateTerminated && op != OpView && op != OpVerify && op != OpTerminate {
		return it, refuse(RefusedInvalid, say("terminated", "iteration", it.ID), "iteration %s was ended", it.ID)
	}
	return it, nil
}

// HasIteration reports whether the named iteration exists.
func (e *Engine) HasIteration(ctx context.Context, iid string) bool {
	_, err := e.st.Iteration(ctx, iid)
	return err == nil
}

// DeliverySnapshot returns an iteration's board for service event subscribers regardless of legacy collab settings.
func (e *Engine) DeliverySnapshot(ctx context.Context, iid string) (any, error) {
	it, err := e.st.Iteration(ctx, iid)
	if errors.Is(err, store.ErrNotFound) {
		return nil, refuse(RefusedDenied, say("denied"), "access denied or resource unavailable")
	}
	if err != nil {
		return nil, err
	}
	return e.Board(ctx, it)
}

// binding is the run an agent's conversation was opened for, when the plugin opened it.
func (e *Engine) binding(ctx context.Context, a Actor) (*store.Run, error) {
	if a.Kind != ActorAgent || a.ID == "" {
		return nil, nil
	}
	runs, err := e.st.RunsByTopic(ctx, a.ID)
	if err != nil {
		return nil, err
	}
	if len(runs) > 0 {
		return &runs[len(runs)-1], nil
	}
	it, err := e.st.IterationByMainTopic(ctx, a.ID)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return nil, nil
		}
		return nil, err
	}
	return &store.Run{IID: it.ID, Role: store.RoleManager, TopicID: a.ID}, nil
}

// bindIteration names the iteration of the caller's session when they named none.
func (e *Engine) bindIteration(ctx context.Context, a Actor, iid *string) error {
	if *iid != "" {
		return nil
	}
	b, err := e.binding(ctx, a)
	if b != nil {
		*iid = b.IID
	}
	return err
}

type ViewInput struct {
	Iteration string `json:"iteration,omitempty"`
	Task      string `json:"task,omitempty"`
	Body      bool   `json:"body,omitempty"`
	SinceSeq  int64  `json:"sinceSeq,omitempty"`
}

// View answers with the iterations the caller may see, one iteration's board, or one task in full.
func (e *Engine) View(ctx context.Context, a Actor, in ViewInput) (any, error) {
	if b, err := e.binding(ctx, a); err != nil {
		return nil, err
	} else if b != nil && in.Iteration == "" {
		in.Iteration, in.Task = b.IID, firstNonEmpty(in.Task, b.Task)
	}
	if in.Iteration == "" {
		return e.listFor(ctx, a)
	}
	it, err := e.iteration(ctx, a, in.Iteration, OpView)
	if err != nil {
		return nil, err
	}
	if in.Task == "" {
		if in.SinceSeq > 0 {
			return e.BoardSince(ctx, it, in.SinceSeq)
		}
		return e.Board(ctx, it)
	}
	return e.TaskDetail(ctx, it, in.Task, in.Body)
}

func (e *Engine) listFor(ctx context.Context, a Actor) (map[string]any, error) {
	all, err := e.st.Iterations(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]IterationSummary, 0, len(all))
	for _, it := range all {
		if authorize(a, it, OpView) != nil {
			continue
		}
		s, err := e.summary(ctx, it, nil)
		if err != nil {
			return nil, err
		}
		out = append(out, s)
	}
	return map[string]any{"iterations": out}, nil
}

type TaskInput struct {
	Ref        string   `json:"ref,omitempty"`
	Title      string   `json:"title"`
	Body       string   `json:"body,omitempty"`
	Criteria   string   `json:"criteria,omitempty"`
	Agent      string   `json:"agent,omitempty"`
	Model      string   `json:"model,omitempty"`
	Method     string   `json:"method,omitempty"`
	Needs      []string `json:"needs,omitempty"`
	Verify     string   `json:"verify,omitempty"`
	SelfAccept bool     `json:"selfAccept,omitempty"`
	Priority   int      `json:"priority,omitempty"`
}

type AddInput struct {
	Iteration string      `json:"iteration,omitempty"`
	Tasks     []TaskInput `json:"tasks,omitempty"`
	Text      string      `json:"text,omitempty"`
	RequestID string      `json:"requestId,omitempty"`
	Delivery  bool        `json:"-"`
}

type AddResult struct {
	Tasks        []TaskRow `json:"tasks"`
	Needs        int       `json:"needs"`
	Deduplicated bool      `json:"deduplicated,omitempty"`
}

const (
	maxTitle = 300
	maxModel = 200
	maxText  = 60000
	maxBatch = 200
	minPriority = -1000
	maxPriority = 1000
)

func hasWorker(workers []store.Candidate, agent string) bool {
	for _, w := range workers {
		if w.Agent == agent {
			return true
		}
	}
	return false
}

func workerNames(workers []store.Candidate) string {
	names := make([]string, 0, len(workers))
	for _, w := range workers {
		if !slices.Contains(names, w.Agent) {
			names = append(names, w.Agent)
		}
	}
	return strings.Join(names, ", ")
}

// CheckTasks validates a batch against the tasks already there: titles, sizes, choices, and that every need names
// an existing task or an earlier one of the batch.
func CheckTasks(list []TaskInput, existing []store.Task, workers ...store.Candidate) error {
	if len(list) == 0 {
		return refuse(RefusedInvalid, say("no_tasks"), "no tasks given")
	}
	if len(list) > maxBatch {
		return refuse(RefusedInvalid, say("too_many_tasks", "max", maxBatch), "at most %d tasks at once", maxBatch)
	}
	known := map[string]bool{}
	for _, t := range existing {
		known[t.ID] = true
	}
	for i, t := range list {
		n := i + 1
		switch {
		case strings.TrimSpace(t.Title) == "":
			return refuse(RefusedInvalid, say("task_no_title", "n", n), "task %d has no title", n)
		case len([]rune(t.Title)) > maxTitle:
			return refuse(RefusedInvalid, say("task_title_long", "n", n, "max", maxTitle), "task %d: the title is longer than %d characters", n, maxTitle)
		case len([]rune(strings.TrimSpace(t.Model))) > maxModel:
			return refuse(RefusedInvalid, say("too_long", "max", maxModel, "field", "model"), "task %d: the model is longer than %d characters", n, maxModel)
		case len(t.Body)+len(t.Criteria)+len(t.Method) > maxText:
			return refuse(RefusedInvalid, say("task_long", "n", n, "max", maxText), "task %d is longer than %d bytes", n, maxText)
		case t.Verify != "" && t.Verify != "require" && t.Verify != "waive":
			return refuse(RefusedInvalid, say("task_bad_verify", "n", n), "task %d: verify is require, waive, or left out", n)
		case t.Priority < minPriority || t.Priority > maxPriority:
			return refuse(RefusedInvalid, say("bad_priority", "min", minPriority, "max", maxPriority), "task %d: priority must be between %d and %d", n, minPriority, maxPriority)
		}
		if agent := strings.TrimSpace(t.Agent); agent != "" && len(workers) > 0 && !hasWorker(workers, agent) {
			return refuse(RefusedInvalid, say("task_bad_agent", "agent", agent, "workers", workerNames(workers)),
				"task %d: agent %q is not among this iteration's worker candidates (%s)", n, agent, workerNames(workers))
		}
		seenNeed := map[string]bool{}
		for _, need := range t.Needs {
			if t.Ref != "" && need == t.Ref {
				return refuse(RefusedInvalid, say("self_need", "task", t.Ref), "task %d cannot depend on itself (%q)", n, need)
			}
			if seenNeed[need] {
				return refuse(RefusedInvalid, say("duplicate_need", "task", fmt.Sprintf("#%d", n), "need", need), "task %d lists prerequisite %q more than once", n, need)
			}
			seenNeed[need] = true
			if !known[need] {
				return refuse(RefusedInvalid, say("task_bad_need", "n", n, "need", need), "task %d needs %q, which is neither a task of this iteration nor an earlier one in this batch", n, need)
			}
		}
		if t.Ref != "" {
			if known[t.Ref] {
				return refuse(RefusedInvalid, say("task_bad_ref", "n", n, "ref", t.Ref), "task %d: ref %q is used twice or names an existing task", n, t.Ref)
			}
			known[t.Ref] = true
		}
	}
	return nil
}

// NewTasks turns checked input into records. What a person adds, or a schedule they wrote, is approved; what an agent
// or a plugin adds waits for the person only when every plan change is to be reviewed.
func NewTasks(a Actor, c store.Config, request string, list []TaskInput) []store.NewTask {
	return NewTasksFor(a, c, request, list, nil)
}

// tasksApproved reports whether a batch added by a is auto-approved under c.PlanReview.
// In goal/explore mode with planReview="first", agent/plugin batches wait for approval until at least one task
// has been approved; subsequent batches are auto-approved.
func tasksApproved(a Actor, c store.Config, existing []store.Task) bool {
	if a.Kind == ActorHuman || a.Kind == ActorSchedule {
		return true
	}
	switch c.PlanReview {
	case "each":
		return false
	case "first":
		if c.Stop == StopGoal || c.Stop == StopExplore {
			for _, t := range existing {
				if t.Approved {
					return true
				}
			}
			return false
		}
		return true
	default:
		return true
	}
}

// NewTasksFor turns checked input into records, taking existing tasks into account for planReview="first".
func NewTasksFor(a Actor, c store.Config, request string, list []TaskInput, existing []store.Task) []store.NewTask {
	approved := tasksApproved(a, c, existing)
	out := make([]store.NewTask, 0, len(list))
	for i, t := range list {
		out = append(out, store.NewTask{
			SourceKey: fmt.Sprintf("%s:%s:%d", a.label(), request, i),
			Ref:       t.Ref,
			Spec: store.TaskSpec{Title: strings.TrimSpace(t.Title), Body: strings.TrimSpace(t.Body), Criteria: strings.TrimSpace(t.Criteria),
				Agent: strings.TrimSpace(t.Agent), Model: strings.TrimSpace(t.Model), Method: strings.TrimSpace(t.Method),
				Source: a.Ref(), Verify: t.Verify, SelfAccept: t.SelfAccept},
			Priority: t.Priority,
			Approved: approved,
			Needs:    t.Needs,
		})
	}
	return out
}

func randomRequest() string {
	var b [6]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b[:])
}

func tasksDigest(list []TaskInput) string {
	type norm struct {
		Ref        string   `json:"ref,omitempty"`
		Title      string   `json:"title"`
		Body       string   `json:"body,omitempty"`
		Criteria   string   `json:"criteria,omitempty"`
		Agent      string   `json:"agent,omitempty"`
		Model      string   `json:"model,omitempty"`
		Method     string   `json:"method,omitempty"`
		Needs      []string `json:"needs,omitempty"`
		Verify     string   `json:"verify,omitempty"`
		SelfAccept bool     `json:"selfAccept,omitempty"`
		Priority   int      `json:"priority,omitempty"`
	}
	items := make([]norm, len(list))
	for i, t := range list {
		needs := t.Needs
		if len(needs) == 0 {
			needs = nil
		}
		items[i] = norm{
			Ref:        t.Ref,
			Title:      strings.TrimSpace(t.Title),
			Body:       strings.TrimSpace(t.Body),
			Criteria:   strings.TrimSpace(t.Criteria),
			Agent:      strings.TrimSpace(t.Agent),
			Model:      strings.TrimSpace(t.Model),
			Method:     strings.TrimSpace(t.Method),
			Needs:      needs,
			Verify:     t.Verify,
			SelfAccept: t.SelfAccept,
			Priority:   t.Priority,
		}
	}
	sum := sha256.Sum256(mustJSON(items))
	return hex.EncodeToString(sum[:])
}

// AddTasks adds tasks to an iteration. The same request id from the same caller with the same tasks returns the
// original result; different tasks under the same request id are refused as a conflict.
func (e *Engine) AddTasks(ctx context.Context, a Actor, in AddInput) (AddResult, error) {
	if b, err := e.binding(ctx, a); err != nil {
		return AddResult{}, err
	} else if b != nil && in.Iteration == "" {
		in.Iteration = b.IID
	}
	if in.Iteration == "" {
		return AddResult{}, refuse(RefusedInvalid, say("need_iteration"), "say which iteration")
	}
	op := OpAddTasks
	if in.Delivery {
		op = OpDeliverTasks
	}
	it, err := e.iteration(ctx, a, in.Iteration, op)
	if err != nil {
		return AddResult{}, err
	}
	list := in.Tasks
	if len(list) == 0 && strings.TrimSpace(in.Text) != "" {
		list = ParseTasks(in.Text)
	}
	explicit := strings.TrimSpace(in.RequestID)
	request := explicit
	if request == "" {
		request = randomRequest()
	}
	digest := tasksDigest(list)
	eventKey := fmt.Sprintf("added:%s:%s:%s", it.ID, a.label(), request)
	var ids []string
	var replayed bool
	err = e.st.Tx(ctx, func(tx *store.Tx) error {
		if explicit != "" {
			prev, err := tx.HistoryByKey(ctx, eventKey)
			if err == nil {
				var detail struct {
					Tasks  []string `json:"tasks"`
					Digest string   `json:"digest"`
				}
				if err := json.Unmarshal(prev.Detail, &detail); err != nil {
					return err
				}
				if detail.Digest != "" && detail.Digest != digest {
					return refuse(RefusedConflict, say("delivery_conflict", "requestId", request),
						"request %q was already used with different tasks", request)
				}
				ids, replayed = detail.Tasks, true
				return nil
			}
			if !errors.Is(err, store.ErrNotFound) {
				return err
			}
		}
		existing, err := tx.Tasks(ctx, it.ID)
		if err != nil {
			return err
		}
		if err := CheckTasks(list, existing, it.Config.Workers...); err != nil {
			return err
		}
		added, err := tx.AddTasks(ctx, it.ID, NewTasksFor(a, it.Config, request, list, existing))
		if err != nil {
			return err
		}
		if err := reopen(ctx, tx, it.ID); err != nil {
			return err
		}
		if cur, cerr := tx.Iteration(ctx, it.ID); cerr == nil && cur.StateReason.Set() &&
			(cur.StateReason.Code == "explore_sleeping" || cur.StateReason.Code == "goal_waiting") {
			if err := tx.UpdateIteration(ctx, it.ID, store.IterationUpdate{Reason: unsaid()}); err != nil {
				return err
			}
		}
		ids = make([]string, len(added))
		for i, t := range added {
			ids[i] = t.ID
		}
		_, err = tx.Record(ctx, store.HistoryEntry{IID: it.ID, EventKey: eventKey, Actor: a.label(),
			Kind: "tasks_added", Detail: mustJSON(map[string]any{"tasks": ids, "digest": digest})})
		return err
	})
	if err != nil {
		return AddResult{}, err
	}
	if !replayed {
		e.changed(it.ID)
		e.Wake(it.ID)
	}
	ch, err := e.changedRows(ctx, it, ids...)
	return AddResult{Tasks: ch.Tasks, Needs: ch.Needs, Deduplicated: replayed}, err
}

type EditTaskInput struct {
	Iteration        string    `json:"iteration,omitempty"`
	Task             string    `json:"task,omitempty"`
	Body             *string   `json:"body,omitempty"`
	Criteria         *string   `json:"criteria,omitempty"`
	Agent            *string   `json:"agent,omitempty"`
	Model            *string   `json:"model,omitempty"`
	Method           *string   `json:"method,omitempty"`
	Needs            *[]string `json:"needs,omitempty"`
	Priority         *int      `json:"priority,omitempty"`
	ExpectedRevision int       `json:"expectedRevision,omitempty"`
	RequestID        string    `json:"requestId,omitempty"`
}

type EditTaskResult struct {
	Iteration string         `json:"iteration"`
	Task      string         `json:"task"`
	Revision  int            `json:"revision"`
	SpecRev   int            `json:"specRev"`
	Spec      store.TaskSpec `json:"spec"`
	Needs     []string       `json:"needs,omitempty"`
	Priority  int            `json:"priority"`
	Position  int            `json:"position"`
	Changed
}

// EditTask updates a task's body, acceptance criteria, prerequisites and/or priority in place, leaving unset fields,
// id, source, approval, outputs, phase and rework count untouched.
func (e *Engine) EditTask(ctx context.Context, a Actor, in EditTaskInput) (EditTaskResult, error) {
	if err := e.bindIteration(ctx, a, &in.Iteration); err != nil {
		return EditTaskResult{}, err
	}
	if in.Iteration == "" || in.Task == "" {
		return EditTaskResult{}, refuse(RefusedInvalid, say("need_task"), "say which iteration and task")
	}
	if in.Body == nil && in.Criteria == nil && in.Agent == nil && in.Model == nil && in.Method == nil && in.Needs == nil && in.Priority == nil {
		return EditTaskResult{}, refuse(RefusedInvalid, say("nothing_to_edit"), "give body, criteria, agent, model, method, needs, or priority to update")
	}
	if in.Priority != nil && (*in.Priority < minPriority || *in.Priority > maxPriority) {
		return EditTaskResult{}, refuse(RefusedInvalid, say("bad_priority", "min", minPriority, "max", maxPriority), "priority must be between %d and %d", minPriority, maxPriority)
	}
	it, err := e.iteration(ctx, a, in.Iteration, OpEditTask)
	if err != nil {
		return EditTaskResult{}, err
	}
	key := requestKey(it, a, in.RequestID)
	res := EditTaskResult{Iteration: it.ID, Task: in.Task}
	var updated bool
	var wake bool
	var scheduleChanged bool
	err = e.st.Tx(ctx, func(tx *store.Tx) error {
		if key != "" {
			if seen, err := tx.Seen(ctx, key); err != nil {
				return err
			} else if seen {
				t, err := tx.Task(ctx, it.ID, in.Task)
				if err != nil {
					return err
				}
				res.Revision, res.SpecRev, res.Spec, res.Needs, res.Priority, res.Position = t.Revision, t.SpecRev, t.Spec, t.Needs, t.Priority, t.Position
				return nil
			}
		}
		t, err := tx.Task(ctx, it.ID, in.Task)
		if errors.Is(err, store.ErrNotFound) {
			return refuse(RefusedNotFound, say("no_task", "iteration", it.ID, "task", in.Task), "iteration %s has no task %q", it.ID, in.Task)
		}
		if err != nil {
			return err
		}
		if in.ExpectedRevision > 0 && in.ExpectedRevision != t.Revision {
			return refuse(RefusedStale, say("stale_task", "task", t.ID), "task %s changed since you looked at it; look again", t.ID)
		}
		spec := t.Spec
		specChanged := false
		var fields []string
		if in.Body != nil {
			if body := strings.TrimSpace(*in.Body); body != spec.Body {
				spec.Body = body
				fields = append(fields, "body")
				specChanged = true
			}
		}
		if in.Criteria != nil {
			if crit := strings.TrimSpace(*in.Criteria); crit != spec.Criteria {
				spec.Criteria = crit
				fields = append(fields, "criteria")
				specChanged = true
			}
		}
		if in.Agent != nil {
			agent := strings.TrimSpace(*in.Agent)
			if agent != "" && !hasWorker(it.Config.Workers, agent) {
				return refuse(RefusedInvalid, say("task_bad_agent", "agent", agent, "workers", workerNames(it.Config.Workers)),
					"agent %q is not among this iteration's worker candidates (%s)", agent, workerNames(it.Config.Workers))
			}
			if agent != spec.Agent {
				spec.Agent = agent
				fields = append(fields, "agent")
				specChanged = true
			}
		}
		if in.Model != nil {
			model := strings.TrimSpace(*in.Model)
			if len([]rune(model)) > maxModel {
				return refuse(RefusedInvalid, say("too_long", "max", maxModel, "field", "model"), "the model is longer than %d characters", maxModel)
			}
			if model != spec.Model {
				spec.Model = model
				fields = append(fields, "model")
				specChanged = true
			}
		}
		if in.Method != nil {
			if method := strings.TrimSpace(*in.Method); method != spec.Method {
				spec.Method = method
				fields = append(fields, "method")
				specChanged = true
			}
		}
		if len(spec.Body)+len(spec.Criteria)+len(spec.Method) > maxText {
			return refuse(RefusedInvalid, say("task_edit_long", "task", t.ID, "max", maxText), "task %s text is longer than %d bytes", t.ID, maxText)
		}
		newNeeds := t.Needs
		needsChanged := false
		if in.Needs != nil {
			if isFinishedPhase(t.Phase) {
				return refuse(RefusedInvalid, say("task_finished", "task", t.ID, "phase", t.Phase), "task %s is already %s; its dependencies cannot be changed", t.ID, t.Phase)
			}
			if t.Phase != store.PhaseWork {
				return refuse(RefusedInvalid, say("task_in_flight", "task", t.ID, "phase", t.Phase), "task %s is in %s; its dependencies cannot be changed while in flight", t.ID, t.Phase)
			}
			if busy, err := working(ctx, tx, it, t.ID, ""); err != nil {
				return err
			} else if busy {
				return refuse(RefusedInvalid, say("task_in_flight", "task", t.ID, "phase", t.Phase), "task %s has an active session; its dependencies cannot be changed while in flight", t.ID)
			}
			all, err := tx.Tasks(ctx, it.ID)
			if err != nil {
				return err
			}
			validated, err := validateNeeds(t.ID, *in.Needs, all)
			if err != nil {
				return err
			}
			if !slices.Equal(validated, t.Needs) {
				newNeeds = validated
				needsChanged = true
				fields = append(fields, "needs")
			}
		}
		newPriority := t.Priority
		priorityChanged := false
		if in.Priority != nil {
			if isFinishedPhase(t.Phase) {
				return refuse(RefusedInvalid, say("task_finished", "task", t.ID, "phase", t.Phase), "task %s is already %s; its priority cannot be changed", t.ID, t.Phase)
			}
			if *in.Priority != t.Priority {
				newPriority = *in.Priority
				priorityChanged = true
				fields = append(fields, "priority")
			}
		}
		if len(fields) > 0 {
			if needsChanged {
				if err := tx.ReplaceNeeds(ctx, it.ID, t.ID, newNeeds); err != nil {
					return err
				}
			}
			u := store.TaskUpdate{}
			if specChanged {
				u.Spec = &spec
			}
			if specChanged || needsChanged {
				u.BumpSpecRev = true
			}
			if priorityChanged {
				u.Priority = &newPriority
			}
			if t.WaitReason == WaitAgents && slices.Contains(fields, "agent") {
				u.Wait = str("")
				wake = true
			}
			if err := tx.UpdateTask(ctx, it.ID, t.ID, u); err != nil {
				return err
			}
			nextRev, nextSpecRev := t.Revision+1, t.SpecRev
			if u.BumpSpecRev {
				nextSpecRev++
			}
			detail := map[string]any{"fields": strings.Join(fields, ","), "revision": nextRev, "specRev": nextSpecRev}
			if needsChanged {
				detail["needs"] = strings.Join(newNeeds, ",")
			}
			if priorityChanged {
				detail["priority"] = newPriority
			}
			if _, err := tx.Record(ctx, store.HistoryEntry{
				IID:      it.ID,
				Task:     t.ID,
				EventKey: fmt.Sprintf("task_edited:%s:%s:%d", it.ID, t.ID, nextRev),
				Actor:    a.label(),
				Kind:     "task_edited",
				Detail:   mustJSON(detail),
			}); err != nil {
				return err
			}
			res.Revision, res.SpecRev, res.Spec, res.Needs, res.Priority, res.Position = nextRev, nextSpecRev, spec, newNeeds, newPriority, t.Position
			updated = true
			scheduleChanged = needsChanged || priorityChanged
		} else {
			res.Revision, res.SpecRev, res.Spec, res.Needs, res.Priority, res.Position = t.Revision, t.SpecRev, t.Spec, t.Needs, t.Priority, t.Position
		}
		if key == "" {
			return nil
		}
		_, err = tx.Record(ctx, store.HistoryEntry{IID: it.ID, Task: t.ID, EventKey: key, Actor: a.label(), Kind: "request", Detail: mustJSON(map[string]string{"op": string(OpEditTask)})})
		return err
	})
	if err != nil {
		return EditTaskResult{}, err
	}
	if updated {
		e.changed(it.ID)
		if wake || scheduleChanged {
			e.Wake(it.ID)
		}
	}
	res.Changed, err = e.changedRows(ctx, it, in.Task)
	return res, err
}

// ParseTasks reads a plain list: each line that does not start with a space is a task, list marks taken off;
// the indented lines under it are its body.
func ParseTasks(text string) []TaskInput {
	var out []TaskInput
	for _, line := range strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		if (line[0] == ' ' || line[0] == '\t') && len(out) > 0 {
			last := &out[len(out)-1]
			last.Body = strings.TrimSpace(last.Body + "\n" + strings.TrimSpace(line))
			continue
		}
		out = append(out, TaskInput{Title: stripMark(strings.TrimSpace(line))})
	}
	return out
}

func stripMark(s string) string {
	for _, p := range []string{"- [ ] ", "- [x] ", "* [ ] ", "- ", "* ", "+ "} {
		if strings.HasPrefix(s, p) {
			return strings.TrimSpace(s[len(p):])
		}
	}
	i := 0
	for i < len(s) && s[i] >= '0' && s[i] <= '9' {
		i++
	}
	if i > 0 && i < len(s) && (s[i] == '.' || s[i] == ')') && i+1 < len(s) && s[i+1] == ' ' {
		return strings.TrimSpace(s[i+2:])
	}
	return s
}

type VerifyInput struct {
	Iteration string `json:"iteration,omitempty"`
	Task      string `json:"task,omitempty"`
	Rev       int    `json:"rev,omitempty"`
	Decision  string `json:"decision"`
	Basis     string `json:"basis,omitempty"`
	AskPerson bool   `json:"askPerson,omitempty"`
}

type VerifyResult struct {
	Iteration string `json:"iteration"`
	Task      string `json:"task"`
	Rev       int    `json:"rev"`
	Decision  string `json:"decision"`
	Self      bool   `json:"self"`
	Changed
}

// Verify records a verdict on one version of one task's output, with who gave it, and moves the task on when the
// version is the current one and not taken in yet: a pass to acceptance, a reject back to its executor. A session the
// plugin opened for the task need not say which; anyone else names the version they looked at, and a newer one
// makes theirs void.
func (e *Engine) Verify(ctx context.Context, a Actor, in VerifyInput) (VerifyResult, error) {
	b, err := e.binding(ctx, a)
	if err != nil {
		return VerifyResult{}, err
	}
	if b != nil && in.Iteration == "" {
		in.Iteration = b.IID
	}
	bound := b != nil && b.Task != "" && in.Iteration == b.IID && (in.Task == "" || in.Task == b.Task)
	if bound {
		in.Iteration, in.Task = b.IID, b.Task
		if in.Rev == 0 && b.Role == store.RoleReview {
			in.Rev = b.Input.OutputRev
		}
	}
	switch {
	case in.Iteration == "" || in.Task == "":
		return VerifyResult{}, refuse(RefusedInvalid, say("need_task"), "say which iteration and task")
	case in.Decision != verdictPass && in.Decision != verdictReject:
		return VerifyResult{}, refuse(RefusedInvalid, say("bad_decision"), "decision is pass or reject")
	case strings.TrimSpace(in.Basis) == "":
		return VerifyResult{}, refuse(RefusedInvalid, say("need_basis"), "a verdict needs its basis: what was checked and what it showed, or what is wrong")
	case len(in.Basis) > maxText:
		return VerifyResult{}, refuse(RefusedInvalid, say("too_long", "max", maxText, "field", "basis"), "the basis is longer than %d bytes", maxText)
	}
	it, err := e.iteration(ctx, a, in.Iteration, OpVerify)
	if err != nil {
		return VerifyResult{}, err
	}
	res := VerifyResult{Iteration: it.ID, Task: in.Task, Decision: in.Decision}
	err = e.st.Tx(ctx, func(tx *store.Tx) error {
		task, err := tx.Task(ctx, it.ID, in.Task)
		if errors.Is(err, store.ErrNotFound) {
			return refuse(RefusedNotFound, say("no_task", "iteration", it.ID, "task", in.Task), "iteration %s has no task %q", it.ID, in.Task)
		}
		if err != nil {
			return err
		}
		rev := in.Rev
		if rev == 0 && bound {
			rev = task.OutputRev
		}
		switch {
		case task.OutputRev == 0:
			return refuse(RefusedInvalid, say("no_output", "task", task.ID), "task %s has no output to verify yet; it is collected when its executor's turn ends", task.ID)
		case rev == 0:
			return refuse(RefusedInvalid, say("need_version", "current", task.OutputRev, "task", task.ID), "say which version you verified; the current one is %d", task.OutputRev)
		case rev > task.OutputRev || rev < 0:
			return refuse(RefusedInvalid, say("no_version", "task", task.ID, "rev", rev, "current", task.OutputRev), "task %s has no version %d; the current one is %d", task.ID, rev, task.OutputRev)
		case rev != task.OutputRev:
			return refuse(RefusedStale, say("stale_version", "rev", rev, "task", task.ID, "current", task.OutputRev), "version %d of task %s was replaced by version %d; verify that one", rev, task.ID, task.OutputRev)
		}
		out, err := tx.Output(ctx, it.ID, task.ID, rev)
		if err != nil {
			return err
		}
		maker, err := tx.Run(ctx, out.RunID)
		if err != nil {
			return err
		}
		v := &store.Verdict{Decision: in.Decision, Basis: strings.TrimSpace(in.Basis), By: a.Ref(), Self: a.Kind == ActorAgent && maker.TopicID == a.ID,
			AskPerson: in.AskPerson, At: tx.Now()}
		if err := tx.UpdateOutput(ctx, it.ID, task.ID, rev, store.OutputUpdate{Review: v}); err != nil {
			return err
		}
		res.Rev, res.Self = rev, v.Self
		if _, err = tx.Record(ctx, store.HistoryEntry{IID: it.ID, Task: task.ID, EventKey: fmt.Sprintf("verdict:%s:%s:%d:%s:%d", it.ID, task.ID, rev, a.label(), tx.Now()),
			Actor: a.label(), Kind: "verdict", Detail: mustJSON(map[string]any{"rev": rev, "verdict": v})}); err != nil {
			return err
		}
		return applyVerdict(ctx, tx, it, task, out, v)
	})
	if err != nil {
		return VerifyResult{}, err
	}
	e.changed(it.ID)
	e.Wake(it.ID)
	res.Changed, err = e.changedRows(ctx, it, in.Task)
	return res, err
}

// applyVerdict moves a task on by a verdict on its current version, while that version is not taken in.
func applyVerdict(ctx context.Context, tx *store.Tx, it store.Iteration, t store.Task, out store.Output, v *store.Verdict) error {
	if (out.Acceptance != nil && out.Acceptance.Decision == store.Accepted) || it.State == store.StateTerminated || t.Phase == store.PhaseCancelled || t.Phase == store.PhaseSkipped {
		return nil
	}
	if personOnly(it.Config, t, out) && v.By.Kind != string(ActorHuman) {
		return nil
	}
	switch {
	case t.Phase == store.PhaseReview && v.Decision == verdictPass:
		return tx.UpdateTask(ctx, it.ID, t.ID, store.TaskUpdate{Phase: store.PhaseAccept})
	case t.Phase == store.PhaseAccept && v.Decision == verdictPass && t.WaitReason == WaitNeedsDecision:
		return tx.UpdateTask(ctx, it.ID, t.ID, store.TaskUpdate{Wait: str("")})
	case (t.Phase == store.PhaseReview || t.Phase == store.PhaseAccept) && v.Decision == verdictReject:
		return sendBack(ctx, tx, it, t, out.Rev, v.By, v.Basis, true)
	}
	return nil
}

// sendBack returns a task to its executor. A return of a version not yet taken in counts towards the rework limit;
// at the limit the task waits for someone instead. A return of one already taken in, because it did not land or
// was found wanting later, does not count.
func sendBack(ctx context.Context, tx *store.Tx, it store.Iteration, t store.Task, rev int, by store.ActorRef, text string, counts bool) error {
	if err := reopen(ctx, tx, it.ID); err != nil {
		return err
	}
	reworks := t.Reworks
	detail := map[string]any{"rev": rev, "by": by, "text": text, "counts": counts}
	if counts && reworks >= it.Config.ReworkLimit {
		if err := tx.UpdateTask(ctx, it.ID, t.ID, store.TaskUpdate{Phase: store.PhaseWork, Wait: str(WaitReworkLimit), Detail: say(WaitReworkLimit, "reworks", reworks)}); err != nil {
			return err
		}
		_, err := tx.Record(ctx, store.HistoryEntry{IID: it.ID, Task: t.ID, EventKey: fmt.Sprintf("limit:%s:%s:%d", it.ID, t.ID, rev), Actor: "plugin",
			Kind: "rework_limit", Detail: mustJSON(detail)})
		return err
	}
	if counts {
		reworks++
	}
	if err := tx.UpdateTask(ctx, it.ID, t.ID, store.TaskUpdate{Phase: store.PhaseWork, Reworks: &reworks}); err != nil {
		return err
	}
	_, err := tx.Record(ctx, store.HistoryEntry{IID: it.ID, Task: t.ID, EventKey: fmt.Sprintf("returned:%s:%s:%d:%d", it.ID, t.ID, rev, tx.Now()),
		Actor: fmt.Sprintf("%s:%s", by.Kind, by.ID), Kind: "returned", Detail: mustJSON(detail)})
	return err
}

// reopen puts a finished iteration back to work when something new is to be done in it.
func reopen(ctx context.Context, tx *store.Tx, iid string) error {
	cur, err := tx.Iteration(ctx, iid)
	if err != nil || cur.State != store.StateCompleted {
		return err
	}
	return tx.UpdateIteration(ctx, iid, store.IterationUpdate{State: store.StateRunning, Reason: unsaid()})
}
