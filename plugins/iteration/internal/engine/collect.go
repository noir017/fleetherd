package engine

import (
	"context"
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
	// GapNoCommits: a git task nobody reviews left a reply and no commit. Only a person takes it in or sends it back.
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
		hitLimit := last.FailureReason == "limit"
		if hitLimit || e.agentStatusOne(ctx, run.Agent).Unavailable {
			return e.failRunUnavailable(ctx, it, run, firstNonEmpty(last.Error, last.FailureReason, "agent unavailable"), hitLimit)
		}
		return e.failRun(ctx, run.ID, &sessionFailed{turnEnded("turn_failed", "the turn failed: ", last.Error)})
	case string(sdk.TopicTurnStatusStopped):
		if run.Result.PausedAt != 0 {
			return e.update(ctx, run.ID, store.RunCollecting, func(_ *store.Tx, r *store.Run) error {
				r.State = store.RunPaused
				return nil
			})
		}
		s := turnEnded("turn_stopped", "the turn stopped: ", last.Error)
		return e.failRun(ctx, run.ID, &s)
	}
	switch run.Role {
	case store.RoleReview:
		return e.collectReview(ctx, it, run)
	case store.RoleManager:
		return e.collectManager(ctx, it, run)
	case store.RoleLanding:
		return e.collectLanding(ctx, it, run)
	}
	reply, facts, err := e.readReply(ctx, run, last)
	if err != nil {
		return err
	}
	g, err := e.gitFacts(ctx, it, run.Input)
	if err != nil {
		return err
	}
	if unchangedFix(run.Input, g) {
		return e.update(ctx, run.ID, store.RunCollecting, func(tx *store.Tx, r *store.Run) error {
			r.State, r.EndedAt = store.RunCollected, tx.Now()
			if err := reopen(ctx, tx, it.ID); err != nil {
				return err
			}
			t, err := tx.Task(ctx, it.ID, run.Task)
			if err != nil || t.Phase == store.PhaseCancelled || t.Phase == store.PhaseSkipped {
				return err
			}
			return tx.UpdateTask(ctx, it.ID, run.Task, store.TaskUpdate{Phase: store.PhaseDeliver})
		})
	}
	m := manifest(facts, g, reply)
	if g != nil && g.Commits == 0 && strings.TrimSpace(reply) != "" {
		t, err := e.st.Task(ctx, it.ID, run.Task)
		if err != nil {
			return err
		}
		if !needsReview(it.Config, t) {
			m.Gaps = append(m.Gaps, GapNoCommits)
		}
	}
	return e.update(ctx, run.ID, store.RunCollecting, func(tx *store.Tx, r *store.Run) error {
		r.State, r.EndedAt = store.RunCollected, tx.Now()
		_, err := e.newOutput(ctx, tx, it, run.Task, run.ID, run.Input.SpecRev, m, reply)
		return err
	})
}

// unchangedFix reports whether a conflict or pre-merge check fix run ended without any new commit or worktree change.
func unchangedFix(in store.RunInput, g *store.GitFacts) bool {
if g == nil || g.DirtyTotal > 0 {
		return false
}
if in.Conflict != nil && in.Conflict.SourceAt != "" && g.Head == in.Conflict.SourceAt {
		return true
}
if in.CheckFailure != nil && in.CheckFailure.SourceAt != "" && g.Head == in.CheckFailure.SourceAt {
		return true
}
return false
}

// manifest puts what a run left together, with the gaps a person or an agent has to weigh.
func manifest(facts store.ReplyFacts, g *store.GitFacts, reply string) store.Manifest {
	m := store.Manifest{Reply: facts, Git: g}
	if g != nil && g.DirtyTotal > 0 {
		m.Gaps = append(m.Gaps, GapUncommitted)
	}
	switch facts.Status {
	case string(sdk.TopicFullReplyStatusUnavailable):
		m.Gaps = append(m.Gaps, GapReplyUnavailable)
	case string(sdk.TopicFullReplyStatusTruncated):
		m.Gaps = append(m.Gaps, GapReplyTruncated)
	}
	if strings.TrimSpace(reply) == "" && (g == nil || g.Commits == 0) && (g == nil || g.DirtyTotal == 0) {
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
	if t.Phase == store.PhaseCancelled || t.Phase == store.PhaseSkipped {
		return 0, nil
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
			Detail: say("no_verdict", "rev", t.OutputRev)}); err != nil {
			return err
		}
		_, err = tx.Record(ctx, store.HistoryEntry{IID: it.ID, Task: t.ID, EventKey: "noverdict:" + run.ID, Actor: "plugin", Kind: "review_missing",
			Detail: mustJSON(map[string]any{"run": run.ID, "rev": t.OutputRev})})
		return err
	})
}

// collectLanding ends a fallback-branch conflict-resolution session and immediately retries landing onto target.
func (e *Engine) collectLanding(ctx context.Context, it store.Iteration, run store.Run) error {
	err := e.update(ctx, run.ID, store.RunCollecting, func(tx *store.Tx, r *store.Run) error {
		r.State, r.EndedAt = store.RunCollected, tx.Now()
		_, err := tx.Record(ctx, store.HistoryEntry{
			IID: it.ID, EventKey: "landing_done:" + run.ID, Actor: "plugin", Kind: "landing_resolved",
			Detail: mustJSON(map[string]string{"run": run.ID}),
		})
		return err
	})
	if err == nil {
		e.retryLanding(it.ID)
		e.changed(it.ID)
		e.Wake(it.ID)
	}
	return err
}

// gapsCleared says a version's gaps were weighed by a passing verdict: anyone's, but a person's when the task is not
// reviewed and there is no commit to it.
func gapsCleared(c store.Config, t store.Task, o store.Output) bool {
	if o.Review == nil || o.Review.Decision != verdictPass {
		return false
	}
	return o.Review.By.Kind == string(ActorHuman) || !personOnly(c, t, o)
}

// personOnly: a version with no commit, of a task nobody reviews, is the person's alone to decide on; an agent's
// verdict on it is recorded and moves nothing.
func personOnly(c store.Config, t store.Task, o store.Output) bool {
	if needsReview(c, t) {
		return false
	}
	for _, g := range o.Manifest.Gaps {
		if g == GapNoCommits {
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
	base := in.BaseOID
	if ok, err := h.IsAncestor(ctx, base, head); err != nil {
		return nil, err
	} else if !ok {
		targetAt := ""
		if in.Conflict != nil && in.Conflict.TargetAt != "" {
			targetAt = in.Conflict.TargetAt
		} else if in.CheckFailure != nil && in.CheckFailure.TargetAt != "" {
			targetAt = in.CheckFailure.TargetAt
		}
		if targetAt != "" {
			if ok2, err2 := h.IsAncestor(ctx, targetAt, head); err2 == nil && ok2 {
				base = targetAt
				g.Base = base
			} else {
				return nil, &gitops.Failed{Args: []string{"merge-base"}, Stderr: fmt.Sprintf("%s in %s no longer has the base %s in its history", head, in.Worktree, in.BaseOID)}
			}
		} else {
			return nil, &gitops.Failed{Args: []string{"merge-base"}, Stderr: fmt.Sprintf("%s in %s no longer has the base %s in its history", head, in.Worktree, in.BaseOID)}
		}
	}
	if g.Commits, err = h.CountCommits(ctx, base, head); err != nil {
		return nil, err
	}
	files, err := h.ChangedFiles(ctx, base, head)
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
			return tx.UpdateTask(ctx, it.ID, t.ID, store.TaskUpdate{Wait: str(WaitNeedsDecision), Detail: say("gaps", "gaps", strings.Join(out.Manifest.Gaps, ","))})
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
