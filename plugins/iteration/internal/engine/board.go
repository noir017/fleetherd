package engine

import (
	"context"
	"errors"
	"strconv"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

type Counts struct {
	Total   int `json:"total"`
	Working int `json:"working"`
	Waiting int `json:"waiting"`
	Queued  int `json:"queued"`
	Done    int `json:"done"`
}

type IterationSummary struct {
	ID           string `json:"id"`
	Title        string `json:"title"`
	State        string `json:"state"`
	Reason       string `json:"reason,omitempty"`
	Host         string `json:"host"`
	Root         string `json:"root"`
	TargetBranch string `json:"targetBranch,omitempty"`
	Tag          string `json:"tag,omitempty"`
	BaselineOID  string `json:"baselineOid,omitempty"`
	Concurrency  int    `json:"concurrency"`
	Verification string `json:"verification"`
	Acceptance   string `json:"acceptance"`
	Counts       Counts `json:"counts"`
	CreatedAt    int64  `json:"createdAt"`
	UpdatedAt    int64  `json:"updatedAt"`
}

// TaskRow is one task as a list shows it.
type TaskRow struct {
	ID          string          `json:"id"`
	Title       string          `json:"title"`
	Phase       string          `json:"phase"`
	WaitReason  string          `json:"waitReason,omitempty"`
	WaitDetail  string          `json:"waitDetail,omitempty"`
	Approved    bool            `json:"approved"`
	Needs       []string        `json:"needs,omitempty"`
	Revision    int             `json:"revision"`
	OutputRev   int             `json:"outputRev,omitempty"`
	Agent       string          `json:"agent,omitempty"`
	WorkTopicID string          `json:"workTopicId,omitempty"`
	RunState    string          `json:"runState,omitempty"`
	Gaps        []string        `json:"gaps,omitempty"`
	Review      *store.Verdict  `json:"review,omitempty"`
	Accepted    bool            `json:"accepted,omitempty"`
	Delivery    *store.Delivery `json:"delivery,omitempty"`
	Source      store.ActorRef  `json:"source"`
}

type Board struct {
	Iteration IterationSummary `json:"iteration"`
	Tasks     []TaskRow        `json:"tasks"`
	Seq       int64            `json:"seq"`
}

type RunRow struct {
	ID        string `json:"id"`
	Role      string `json:"role"`
	Agent     string `json:"agent"`
	TopicID   string `json:"topicId,omitempty"`
	State     string `json:"state"`
	Cwd       string `json:"cwd,omitempty"`
	Branch    string `json:"branch,omitempty"`
	BaseOID   string `json:"baseOid,omitempty"`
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

func (e *Engine) summary(ctx context.Context, it store.Iteration, tasks []store.Task) (IterationSummary, error) {
	if tasks == nil {
		var err error
		if tasks, err = e.st.Tasks(ctx, it.ID); err != nil {
			return IterationSummary{}, err
		}
	}
	s := IterationSummary{ID: it.ID, Title: it.Config.Title, State: it.State, Reason: it.StateReason, Host: it.Config.Host, Root: it.Config.Root,
		TargetBranch: it.Config.TargetBranch, BaselineOID: it.BaselineOID, Concurrency: it.Config.Concurrency,
		Verification: it.Config.Verification, Acceptance: it.Config.Acceptance, CreatedAt: it.CreatedAt, UpdatedAt: it.UpdatedAt}
	if it.Config.Workspace == WorkspaceWorktree {
		s.Tag = TagName(it.ID)
	}
	runs, err := e.st.ActiveRuns(ctx, it.ID)
	if err != nil {
		return s, err
	}
	running := map[string]bool{}
	for _, r := range runs {
		running[r.Task] = true
	}
	for _, t := range tasks {
		s.Counts.Total++
		switch {
		case t.Phase == store.PhaseDone || t.Phase == store.PhaseSkipped || t.Phase == store.PhaseCancelled:
			s.Counts.Done++
		case t.WaitReason != "" || !t.Approved:
			s.Counts.Waiting++
		case running[t.ID] || t.Phase != store.PhaseWork:
			s.Counts.Working++
		default:
			s.Counts.Queued++
		}
	}
	return s, nil
}

func (e *Engine) Board(ctx context.Context, it store.Iteration) (Board, error) {
	tasks, err := e.st.Tasks(ctx, it.ID)
	if err != nil {
		return Board{}, err
	}
	sum, err := e.summary(ctx, it, tasks)
	if err != nil {
		return Board{}, err
	}
	runs, err := e.st.IterationRuns(ctx, it.ID)
	if err != nil {
		return Board{}, err
	}
	outs, err := e.st.Outputs(ctx, it.ID)
	if err != nil {
		return Board{}, err
	}
	lastRun := map[string]store.Run{}
	for _, r := range runs {
		if r.Role == store.RoleWork {
			lastRun[r.Task] = r
		}
	}
	current := map[string]store.Output{}
	for _, o := range outs {
		current[o.Task+"\x00"+itoa(o.Rev)] = o
	}
	b := Board{Iteration: sum, Tasks: make([]TaskRow, 0, len(tasks))}
	for _, t := range tasks {
		row := taskRow(t)
		if r, ok := lastRun[t.ID]; ok {
			row.Agent, row.WorkTopicID, row.RunState = r.Agent, r.TopicID, r.State
		}
		if o, ok := current[t.ID+"\x00"+itoa(t.OutputRev)]; ok && t.OutputRev > 0 {
			row.Gaps, row.Review, row.Accepted, row.Delivery = o.Manifest.Gaps, o.Review, o.Acceptance != nil, o.Delivery
		}
		b.Tasks = append(b.Tasks, row)
	}
	b.Seq, err = e.st.LatestSeq(ctx)
	return b, err
}

func taskRow(t store.Task) TaskRow {
	return TaskRow{ID: t.ID, Title: t.Spec.Title, Phase: t.Phase, WaitReason: t.WaitReason, WaitDetail: t.WaitDetail, Approved: t.Approved,
		Needs: t.Needs, Revision: t.Revision, OutputRev: t.OutputRev, Source: t.Spec.Source}
}

func (e *Engine) TaskDetail(ctx context.Context, it store.Iteration, id string, body bool) (TaskDetail, error) {
	t, err := e.st.Task(ctx, it.ID, id)
	if errors.Is(err, store.ErrNotFound) {
		return TaskDetail{}, refuse(RefusedNotFound, "iteration %s has no task %q", it.ID, id)
	}
	if err != nil {
		return TaskDetail{}, err
	}
	d := TaskDetail{TaskRow: taskRow(t), Spec: t.Spec, Outputs: []OutputView{}, Runs: []RunRow{}}
	runs, err := e.st.TaskRuns(ctx, it.ID, id)
	if err != nil {
		return d, err
	}
	for _, r := range runs {
		d.Runs = append(d.Runs, RunRow{ID: r.ID, Role: r.Role, Agent: r.Agent, TopicID: r.TopicID, State: r.State, Cwd: r.Input.Cwd,
			Branch: r.Input.Branch, BaseOID: r.Input.BaseOID, Error: r.Result.Error, StartedAt: r.StartedAt, EndedAt: r.EndedAt})
		if r.Role == store.RoleWork {
			d.Agent, d.WorkTopicID, d.RunState = r.Agent, r.TopicID, r.State
		}
	}
	for rev := 1; rev <= t.OutputRev; rev++ {
		o, err := e.st.Output(ctx, it.ID, id, rev)
		if errors.Is(err, store.ErrNotFound) {
			continue
		}
		if err != nil {
			return d, err
		}
		v := OutputView{Output: o}
		if body && rev == t.OutputRev {
			if v.Body, err = e.st.OutputBody(ctx, it.ID, id, rev); err != nil {
				return d, err
			}
		}
		if rev == t.OutputRev {
			d.Gaps, d.Review, d.Accepted, d.Delivery = o.Manifest.Gaps, o.Review, o.Acceptance != nil, o.Delivery
		}
		d.Outputs = append(d.Outputs, v)
	}
	return d, nil
}

func itoa(n int) string { return strconv.Itoa(n) }
