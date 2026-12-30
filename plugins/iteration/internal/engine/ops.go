package engine

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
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
	OpVerify       Op = "verify"
	OpInspect      Op = "inspect"
	OpAccept       Op = "accept"
	OpReject       Op = "reject"
	OpRetry        Op = "retry"
	OpApprove      Op = "approve"
	OpVerification Op = "verification"
	OpMove         Op = "move"
	OpSkip         Op = "skip"
	OpPause        Op = "pause"
	OpResume       Op = "resume"
	OpTerminate    Op = "terminate"
	OpTakeover     Op = "takeover"
	OpHandback     Op = "handback"
	OpSettings     Op = "settings"
)

// Collaboration levels a plugin caller is held to, per iteration.
const (
	CollabOff     = "off"
	CollabObserve = "observe"
	CollabAssist  = "assist"
	CollabManage  = "manage"
)

var collabRank = map[string]int{CollabOff: 0, CollabObserve: 1, CollabAssist: 2, CollabManage: 3}

// opRank is the collaboration level a plugin needs for an operation; personal is what only a person decides: taking
// a version in, sending it back, approving a plan change, whether a task is reviewed, having a task to themselves,
// ending the iteration and changing its settings.
var opRank = map[Op]int{OpView: 1, OpAddTasks: 2, OpVerify: 2, OpInspect: 2, OpMove: 2, OpRetry: 3, OpSkip: 3, OpPause: 3, OpResume: 3}

var personal = map[Op]bool{OpAccept: true, OpReject: true, OpApprove: true, OpVerification: true, OpTakeover: true, OpHandback: true,
	OpTerminate: true, OpSettings: true}

// Refusal is an answer for the caller, in words they can act on. Code and Args, when set, say the same for a page
// to put into its own words.
type Refusal struct {
	Kind string
	Msg  string
	Code string
	Args map[string]any
}

const (
	RefusedDenied   = "denied"
	RefusedInvalid  = "invalid"
	RefusedNotFound = "not_found"
	RefusedStale    = "stale"
)

func (r *Refusal) Error() string { return r.Msg }

func refuse(kind, format string, args ...any) error {
	return &Refusal{Kind: kind, Msg: fmt.Sprintf(format, args...)}
}

// refuseCode is a refusal with a code and its facts; msg is the same in English, for callers that read text.
func refuseCode(kind, code string, args map[string]any, msg string) error {
	return &Refusal{Kind: kind, Msg: msg, Code: code, Args: args}
}

// authorize is the one place that says who may do what: a person anything, an agent what is not the person's own
// nor needs the manage level, a plugin what the iteration's collaboration level allows short of the person's own.
// A pause a person made is lifted only by a person.
func authorize(a Actor, it store.Iteration, op Op) error {
	if op == OpResume && a.Kind != ActorHuman && it.Control.PausedBy != nil && it.Control.PausedBy.Kind == string(ActorHuman) {
		return refuseCode(RefusedDenied, "paused_by_person", nil, "the person paused this iteration; only they resume it")
	}
	switch a.Kind {
	case ActorHuman:
		return nil
	case ActorAgent:
		if personal[op] || opRank[op] >= collabRank[CollabManage] {
			return refuse(RefusedDenied, "only the person decides that, on the iteration's page")
		}
		return nil
	case ActorPlugin:
		if personal[op] {
			return refuse(RefusedDenied, "access denied or resource unavailable")
		}
		level := it.Config.Collab
		if level == "" {
			level = CollabAssist
		}
		if need, ok := opRank[op]; ok && collabRank[level] >= need {
			return nil
		}
		return refuse(RefusedDenied, "access denied or resource unavailable")
	}
	return refuse(RefusedDenied, "unknown caller")
}

func (e *Engine) iteration(ctx context.Context, a Actor, iid string, op Op) (store.Iteration, error) {
	it, err := e.st.Iteration(ctx, iid)
	if errors.Is(err, store.ErrNotFound) {
		if a.Kind == ActorPlugin {
			return it, refuse(RefusedDenied, "access denied or resource unavailable")
		}
		return it, refuse(RefusedNotFound, "there is no iteration %q", iid)
	}
	if err != nil {
		return it, err
	}
	return it, authorize(a, it, op)
}

// binding is the run an agent's conversation was opened for, when the plugin opened it.
func (e *Engine) binding(ctx context.Context, a Actor) (*store.Run, error) {
	if a.Kind != ActorAgent || a.ID == "" {
		return nil, nil
	}
	runs, err := e.st.RunsByTopic(ctx, a.ID)
	if err != nil || len(runs) == 0 {
		return nil, err
	}
	return &runs[len(runs)-1], nil
}

type ViewInput struct {
	Iteration string `json:"iteration,omitempty"`
	Task      string `json:"task,omitempty"`
	Body      bool   `json:"body,omitempty"`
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
}

type AddResult struct {
	Tasks []TaskRow `json:"tasks"`
	Needs int       `json:"needs"`
}

const (
	maxTitle = 300
	maxText  = 60000
	maxBatch = 200
)

// CheckTasks validates a batch against the tasks already there: titles, sizes, choices, and that every need names
// an existing task or an earlier one of the batch.
func CheckTasks(list []TaskInput, existing []store.Task) error {
	if len(list) == 0 {
		return refuse(RefusedInvalid, "no tasks given")
	}
	if len(list) > maxBatch {
		return refuse(RefusedInvalid, "at most %d tasks at once", maxBatch)
	}
	known := map[string]bool{}
	for _, t := range existing {
		known[t.ID] = true
	}
	for i, t := range list {
		n := i + 1
		switch {
		case strings.TrimSpace(t.Title) == "":
			return refuse(RefusedInvalid, "task %d has no title", n)
		case len([]rune(t.Title)) > maxTitle:
			return refuse(RefusedInvalid, "task %d: the title is longer than %d characters", n, maxTitle)
		case len(t.Body)+len(t.Criteria) > maxText:
			return refuse(RefusedInvalid, "task %d is longer than %d bytes", n, maxText)
		case t.Verify != "" && t.Verify != "require" && t.Verify != "waive":
			return refuse(RefusedInvalid, "task %d: verify is require, waive, or left out", n)
		}
		for _, need := range t.Needs {
			if !known[need] {
				return refuse(RefusedInvalid, "task %d needs %q, which is neither a task of this iteration nor an earlier one in this batch", n, need)
			}
		}
		if t.Ref != "" {
			if known[t.Ref] {
				return refuse(RefusedInvalid, "task %d: ref %q is used twice or names an existing task", n, t.Ref)
			}
			known[t.Ref] = true
		}
	}
	return nil
}

// NewTasks turns checked input into records. What a person adds is approved; what an agent or a plugin adds waits
// for the person only when every plan change is to be reviewed.
func NewTasks(a Actor, c store.Config, request string, list []TaskInput) []store.NewTask {
	approved := a.Kind == ActorHuman || c.PlanReview != "each"
	out := make([]store.NewTask, 0, len(list))
	for i, t := range list {
		out = append(out, store.NewTask{
			SourceKey: fmt.Sprintf("%s:%s:%d", a.label(), request, i),
			Ref:       t.Ref,
			Spec: store.TaskSpec{Title: strings.TrimSpace(t.Title), Body: strings.TrimSpace(t.Body), Criteria: strings.TrimSpace(t.Criteria),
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

// AddTasks adds tasks to an iteration. The same request id from the same caller adds them once.
func (e *Engine) AddTasks(ctx context.Context, a Actor, in AddInput) (AddResult, error) {
	if b, err := e.binding(ctx, a); err != nil {
		return AddResult{}, err
	} else if b != nil && in.Iteration == "" {
		in.Iteration = b.IID
	}
	if in.Iteration == "" {
		return AddResult{}, refuse(RefusedInvalid, "say which iteration")
	}
	it, err := e.iteration(ctx, a, in.Iteration, OpAddTasks)
	if err != nil {
		return AddResult{}, err
	}
	if it.State == store.StateTerminated {
		return AddResult{}, refuse(RefusedInvalid, "iteration %s was ended; nothing is added to it", it.ID)
	}
	list := in.Tasks
	if len(list) == 0 && strings.TrimSpace(in.Text) != "" {
		list = ParseTasks(in.Text)
	}
	request := strings.TrimSpace(in.RequestID)
	if request == "" {
		request = randomRequest()
	}
	var added []store.Task
	err = e.st.Tx(ctx, func(tx *store.Tx) error {
		existing, err := tx.Tasks(ctx, it.ID)
		if err != nil {
			return err
		}
		if err := CheckTasks(list, existing); err != nil {
			return err
		}
		if added, err = tx.AddTasks(ctx, it.ID, NewTasks(a, it.Config, request, list)); err != nil {
			return err
		}
		if err := reopen(ctx, tx, it.ID); err != nil {
			return err
		}
		ids := make([]string, len(added))
		for i, t := range added {
			ids[i] = t.ID
		}
		_, err = tx.Record(ctx, store.HistoryEntry{IID: it.ID, EventKey: fmt.Sprintf("added:%s:%s:%s", it.ID, a.label(), request), Actor: a.label(),
			Kind: "tasks_added", Detail: mustJSON(map[string]any{"tasks": ids})})
		return err
	})
	if err != nil {
		return AddResult{}, err
	}
	e.changed(it.ID)
	e.Wake(it.ID)
	ids := make([]string, len(added))
	for i, t := range added {
		ids[i] = t.ID
	}
	ch, err := e.changedRows(ctx, it, ids...)
	return AddResult{Tasks: ch.Tasks, Needs: ch.Needs}, err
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
	bound := b != nil && b.Task != "" && (in.Iteration == "" || in.Iteration == b.IID) && (in.Task == "" || in.Task == b.Task)
	if bound {
		in.Iteration, in.Task = b.IID, b.Task
		if in.Rev == 0 && b.Role == store.RoleReview {
			in.Rev = b.Input.OutputRev
		}
	}
	switch {
	case in.Iteration == "" || in.Task == "":
		return VerifyResult{}, refuse(RefusedInvalid, "say which iteration and task")
	case in.Decision != verdictPass && in.Decision != verdictReject:
		return VerifyResult{}, refuse(RefusedInvalid, "decision is pass or reject")
	case strings.TrimSpace(in.Basis) == "":
		return VerifyResult{}, refuse(RefusedInvalid, "a verdict needs its basis: what was checked and what it showed, or what is wrong")
	case len(in.Basis) > maxText:
		return VerifyResult{}, refuse(RefusedInvalid, "the basis is longer than %d bytes", maxText)
	}
	it, err := e.iteration(ctx, a, in.Iteration, OpVerify)
	if err != nil {
		return VerifyResult{}, err
	}
	res := VerifyResult{Iteration: it.ID, Task: in.Task, Decision: in.Decision}
	err = e.st.Tx(ctx, func(tx *store.Tx) error {
		task, err := tx.Task(ctx, it.ID, in.Task)
		if errors.Is(err, store.ErrNotFound) {
			return refuse(RefusedNotFound, "iteration %s has no task %q", it.ID, in.Task)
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
			return refuse(RefusedInvalid, "task %s has no output to verify yet; it is collected when its executor's turn ends", task.ID)
		case rev == 0:
			return refuse(RefusedInvalid, "say which version you verified; the current one is %d", task.OutputRev)
		case rev > task.OutputRev || rev < 0:
			return refuse(RefusedInvalid, "task %s has no version %d; the current one is %d", task.ID, rev, task.OutputRev)
		case rev != task.OutputRev:
			return refuse(RefusedStale, "version %d of task %s was replaced by version %d; verify that one", rev, task.ID, task.OutputRev)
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
	if out.Acceptance != nil && out.Acceptance.Decision == store.Accepted {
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
		why := fmt.Sprintf("sent back %d time(s) already, the limit set for this iteration", reworks)
		if err := tx.UpdateTask(ctx, it.ID, t.ID, store.TaskUpdate{Phase: store.PhaseWork, Wait: str(WaitReworkLimit), Detail: &why}); err != nil {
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
	return tx.UpdateIteration(ctx, iid, store.IterationUpdate{State: store.StateRunning, Reason: str("")})
}
