package engine

import (
	"context"
	"errors"
	"fmt"
	"strings"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/gitops"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

const (
	GapUncommitted      = "uncommitted_changes"
	GapNothingDelivered = "nothing_delivered"
	GapReplyUnavailable = "reply_unavailable"
	GapReplyTruncated   = "reply_truncated"
	// GapNoCommits: a git task nobody reviews left a reply and no commit. Only a person takes it in.
	GapNoCommits = "no_commits"
)

const listCap = 200

// collect takes what a finished turn left: its whole reply and the commits in the task's worktree. One output
// version is written per run, whatever came first, tool or reply, and however often this runs.
func (e *Engine) collect(ctx context.Context, it store.Iteration, run store.Run) error {
	last := run.Result.Last
	if last == nil {
		return fmt.Errorf("run %s has no ended turn to collect", run.ID)
	}
	switch last.Status {
	case string(sdk.TopicTurnStatusFailed):
		return e.failRun(ctx, run.ID, &turnFailed{msg: "the turn failed: " + firstNonEmpty(last.Error, "no reason given")})
	case string(sdk.TopicTurnStatusStopped):
		return e.stopRun(ctx, run.ID, "turn_stopped")
	}
	if run.Role == store.RoleReview {
		return e.collectReview(ctx, it, run)
	}
	reply, facts, err := e.readReply(ctx, run, last)
	if err != nil {
		return err
	}
	g, ff, gaps, err := e.leftBehind(ctx, it, run.Task, run.Input, run.ID, nil)
	if err != nil {
		return err
	}
	m := manifest(facts, g, ff, reply)
	m.Gaps = append(m.Gaps, gaps...)
	if g != nil && g.Commits == 0 && strings.TrimSpace(reply) != "" {
		t, err := e.st.Task(ctx, it.ID, run.Task)
		if err != nil {
			return err
		}
		if !needsReview(it.Config, t) {
			m.Gaps = append(m.Gaps, GapNoCommits)
		}
	}
	if it.Config.Workspace == WorkspaceShared && ff != nil {
		if all, err := e.st.IterationRuns(ctx, it.ID); err != nil {
			return err
		} else if overlapped(all, run, e.nowMs()) {
			m.Gaps = append(m.Gaps, GapSharedOverlap)
		}
	}
	return e.update(ctx, run.ID, store.RunCollecting, func(tx *store.Tx, r *store.Run) error {
		r.State, r.EndedAt = store.RunCollected, tx.Now()
		_, err := e.newOutput(ctx, tx, it, run.Task, run.ID, run.Input.SpecRev, m, reply)
		return err
	})
}

// errUnchanged says a place holds nothing other than the version it is compared with.
var errUnchanged = errors.New("nothing changed")

// leftBehind reads what a run left in its place: commits in a worktree, or the files changed in a directory, saved
// under key. With same given, a directory whose changes are those of same is reported as errUnchanged, unsaved.
func (e *Engine) leftBehind(ctx context.Context, it store.Iteration, task string, in store.RunInput, key string, same *store.FileFacts) (*store.GitFacts, *store.FileFacts, []string, error) {
	if it.Config.Workspace == WorkspaceWorktree {
		g, err := e.gitFacts(ctx, it, in)
		return g, nil, nil, err
	}
	ff, gaps, err := e.placeFacts(ctx, it, task, in, key, same)
	return nil, ff, gaps, err
}

// manifest puts what a run left together, with the gaps a person or an agent has to weigh.
func manifest(facts store.ReplyFacts, g *store.GitFacts, ff *store.FileFacts, reply string) store.Manifest {
	m := store.Manifest{Reply: facts, Git: g, Files: ff}
	if g != nil && g.DirtyTotal > 0 {
		m.Gaps = append(m.Gaps, GapUncommitted)
	}
	switch facts.Status {
	case string(sdk.TopicFullReplyStatusUnavailable):
		m.Gaps = append(m.Gaps, GapReplyUnavailable)
	case string(sdk.TopicFullReplyStatusTruncated):
		m.Gaps = append(m.Gaps, GapReplyTruncated)
	}
	if strings.TrimSpace(reply) == "" && (g == nil || g.Commits == 0) && (g == nil || g.DirtyTotal == 0) && (ff == nil || ff.ChangedTotal+ff.RemovedTotal == 0) {
		m.Gaps = append(m.Gaps, GapNothingDelivered)
	}
	return m
}

// newOutput writes the next version of a task's output and moves the task on to review or acceptance.
func (e *Engine) newOutput(ctx context.Context, tx *store.Tx, it store.Iteration, task, runID string, specRev int, m store.Manifest, reply string) (int, error) {
	if err := reopen(ctx, tx, it.ID); err != nil {
		return 0, err
	}
	t, err := tx.Task(ctx, it.ID, task)
	if err != nil {
		return 0, err
	}
	rev, err := tx.MaxOutputRev(ctx, it.ID, task)
	if err != nil {
		return 0, err
	}
	rev++
	if err := tx.InsertOutput(ctx, store.Output{IID: it.ID, Task: task, Rev: rev, RunID: runID, SpecRev: specRev, Manifest: m, Body: reply}); err != nil {
		return 0, err
	}
	phase := store.PhaseAccept
	if needsReview(it.Config, t) {
		phase = store.PhaseReview
	}
	if err := tx.UpdateTask(ctx, it.ID, task, store.TaskUpdate{Phase: phase, OutputRev: intp(rev)}); err != nil {
		return 0, err
	}
	_, err = tx.Record(ctx, store.HistoryEntry{IID: it.ID, Task: task, EventKey: fmt.Sprintf("output:%s:%s:%d", it.ID, task, rev), Actor: "plugin", Kind: "output",
		Detail: mustJSON(map[string]any{"rev": rev, "run": runID, "manifest": m})})
	return rev, err
}

// collectReview ends a review run. The verdict comes by a tool, the page or plugin-call, whenever it comes; a
// session that ended without one leaves the task waiting for it, and nothing is read from its reply.
func (e *Engine) collectReview(ctx context.Context, it store.Iteration, run store.Run) error {
	return e.update(ctx, run.ID, store.RunCollecting, func(tx *store.Tx, r *store.Run) error {
		r.State, r.EndedAt = store.RunCollected, tx.Now()
		t, err := tx.Task(ctx, it.ID, run.Task)
		if err != nil {
			return err
		}
		if t.Phase != store.PhaseReview || t.OutputRev != run.Input.OutputRev || t.WaitReason != "" {
			return nil
		}
		out, err := tx.Output(ctx, it.ID, t.ID, t.OutputRev)
		if err != nil || out.Review != nil {
			return err
		}
		if err := tx.UpdateTask(ctx, it.ID, t.ID, store.TaskUpdate{Wait: str(WaitReviewMissing),
			Detail: str(fmt.Sprintf("the review session ended without a verdict on version %d", t.OutputRev))}); err != nil {
			return err
		}
		_, err = tx.Record(ctx, store.HistoryEntry{IID: it.ID, Task: t.ID, EventKey: "noverdict:" + run.ID, Actor: "plugin", Kind: "review_missing",
			Detail: mustJSON(map[string]any{"run": run.ID, "rev": t.OutputRev})})
		return err
	})
}

// gapsCleared says a version's gaps were weighed by a passing verdict: anyone's, but a person's when the task is not
// reviewed and there is no commit to it.
func gapsCleared(c store.Config, t store.Task, o store.Output) bool {
	if o.Review == nil || o.Review.Decision != verdictPass {
		return false
	}
	return o.Review.By.Kind == string(ActorHuman) || !personOnly(c, t, o)
}

// personOnly: a version of a task nobody reviews, with no commit, is the person's alone to decide on.
func personOnly(c store.Config, t store.Task, o store.Output) bool {
	return hasGap(o, GapNoCommits) && !needsReview(c, t)
}

func hasGap(o store.Output, gap string) bool {
	for _, g := range o.Manifest.Gaps {
		if g == gap {
			return true
		}
	}
	return false
}

// needsReview: the choice made for the task, else the iteration's setting; with "pick", a task nobody chose for
// is not reviewed.
func needsReview(c store.Config, t store.Task) bool {
	switch t.Spec.Verify {
	case "require":
		return true
	case "waive":
		return false
	}
	return c.Verification == "all"
}

func (e *Engine) readReply(ctx context.Context, run store.Run, last *store.TurnFact) (string, store.ReplyFacts, error) {
	p := sdk.GetTopicTurnParams{TopicID: run.TopicID, IncludeFullReply: true}
	if last.TurnSeq > 0 {
		seq := last.TurnSeq
		p.TurnSeq = &seq
	} else {
		p.TurnID = last.TurnID
	}
	got, err := e.gw.GetTopicTurn(ctx, p)
	if err != nil {
		return "", store.ReplyFacts{}, err
	}
	facts := store.ReplyFacts{Status: string(got.FullReplyStatus), TopicID: run.TopicID, TurnSeq: last.TurnSeq}
	text := ""
	if got.FullReply != nil {
		text = *got.FullReply
	}
	if facts.Status == "" {
		facts.Status = string(sdk.TopicFullReplyStatusUnavailable)
	}
	facts.Chars = len([]rune(text))
	return text, facts, nil
}

func (e *Engine) gitFacts(ctx context.Context, it store.Iteration, in store.RunInput) (*store.GitFacts, error) {
	if in.Worktree == "" {
		return nil, nil
	}
	h, err := gitops.Repo{WS: e.gw, Host: it.Config.Host, Root: it.Config.Root, GrantID: it.GrantID}.Open(ctx)
	if err != nil {
		return nil, err
	}
	defer h.Close()
	head, err := h.Commit(ctx, in.Worktree, "HEAD")
	if err != nil {
		return nil, err
	}
	dirty, err := h.Status(ctx, in.Worktree)
	if err != nil {
		return nil, err
	}
	g := &store.GitFacts{Branch: in.Branch, Base: in.BaseOID, Head: head, DirtyTotal: len(dirty), Dirty: capList(dirty)}
	if head == in.BaseOID {
		return g, nil
	}
	if ok, err := h.IsAncestor(ctx, in.BaseOID, head); err != nil {
		return nil, err
	} else if !ok {
		return nil, &gitops.Failed{Args: []string{"merge-base"}, Stderr: fmt.Sprintf("%s in %s no longer has the base %s in its history", head, in.Worktree, in.BaseOID)}
	}
	if g.Commits, err = h.CountCommits(ctx, in.BaseOID, head); err != nil {
		return nil, err
	}
	files, err := h.ChangedFiles(ctx, in.BaseOID, head)
	if err != nil {
		return nil, err
	}
	g.FilesTotal, g.Files = len(files), capList(files)
	return g, nil
}

func capList(l []string) []string {
	if len(l) > listCap {
		return l[:listCap]
	}
	return l
}

// stepDeliveries takes in what the settings let through, and lands what was taken in, one repository at a time.
func (e *Engine) stepDeliveries(ctx context.Context, it store.Iteration) error {
	tasks, err := e.st.Tasks(ctx, it.ID)
	if err != nil {
		return err
	}
	for _, t := range tasks {
		e.stepTidy(ctx, it, t)
		if t.WaitReason != "" {
			continue
		}
		switch t.Phase {
		case store.PhaseAccept:
			if err := e.accept(ctx, it, t); err != nil {
				return err
			}
		case store.PhaseDeliver:
			task := t
			e.spawn(it.ID, "deliver:"+it.ID+"/"+t.ID, func(ctx context.Context) error { return e.deliver(ctx, it, task) })
		}
	}
	return nil
}

// accept passes an output on to delivery when nobody has to look at it first; otherwise it says what it waits for.
// Gaps wait for a decision unless a review passed this version; the person takes it in themselves when the task
// says so, when every version is theirs to take, or, with "pick", when the verifier asked for them.
func (e *Engine) accept(ctx context.Context, it store.Iteration, t store.Task) error {
	out, err := e.st.Output(ctx, it.ID, t.ID, t.OutputRev)
	if err != nil {
		return err
	}
	moved := false
	err = e.st.Tx(ctx, func(tx *store.Tx) error {
		fresh, err := tx.Task(ctx, it.ID, t.ID)
		if err != nil || fresh.Revision != t.Revision {
			return err
		}
		switch {
		case len(out.Manifest.Gaps) > 0 && !gapsCleared(it.Config, fresh, out):
			return tx.UpdateTask(ctx, it.ID, t.ID, store.TaskUpdate{Wait: str(WaitNeedsDecision), Detail: str(strings.Join(out.Manifest.Gaps, ","))})
		case t.Spec.SelfAccept || it.Config.Acceptance == "all" || (it.Config.Acceptance == "pick" && out.Review != nil && out.Review.AskPerson):
			return tx.UpdateTask(ctx, it.ID, t.ID, store.TaskUpdate{Wait: str(WaitHumanAccept)})
		}
		acc := &store.Acceptance{Decision: store.Accepted, By: store.ActorRef{Kind: "plugin", ID: "auto"}, Auto: true, At: tx.Now()}
		if err := tx.UpdateOutput(ctx, it.ID, t.ID, out.Rev, store.OutputUpdate{Acceptance: acc}); err != nil {
			return err
		}
		if err := tx.UpdateTask(ctx, it.ID, t.ID, store.TaskUpdate{Phase: store.PhaseDeliver}); err != nil {
			return err
		}
		moved = true
		_, err = tx.Record(ctx, store.HistoryEntry{IID: it.ID, Task: t.ID, EventKey: fmt.Sprintf("accepted:%s:%s:%d", it.ID, t.ID, out.Rev),
			Actor: "plugin", Kind: "accepted", Detail: mustJSON(map[string]any{"rev": out.Rev, "auto": true})})
		return err
	})
	if err == nil {
		e.changed(it.ID)
		if moved {
			e.Wake(it.ID)
		}
	}
	return err
}
