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
)

const listCap = 200

// collect takes what a finished turn left: its whole reply and the commits in the task's worktree. One output
// version is written per run, whatever came first, tool or reply, and however often this runs.
func (e *Engine) collect(ctx context.Context, it store.Iteration, run store.Run) error {
	last := run.Result.Last
	if last == nil {
		return fmt.Errorf("run %s has no ended turn to collect", run.ID)
	}
	if last.Status == string(sdk.TopicTurnStatusFailed) || last.Status == string(sdk.TopicTurnStatusStopped) {
		return e.failRun(ctx, run.ID, fmt.Errorf("the turn %s: %s", last.Status, firstNonEmpty(last.Error, "no reason given")))
	}
	reply, facts, err := e.readReply(ctx, run, last)
	if err != nil {
		return err
	}
	g, err := e.gitFacts(ctx, it, run)
	if err != nil {
		return err
	}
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
	return e.update(ctx, run.ID, store.RunCollecting, func(tx *store.Tx, r *store.Run) error {
		task, err := tx.Task(ctx, it.ID, run.Task)
		if err != nil {
			return err
		}
		rev, err := tx.MaxOutputRev(ctx, it.ID, run.Task)
		if err != nil {
			return err
		}
		rev++
		if err := tx.InsertOutput(ctx, store.Output{IID: it.ID, Task: run.Task, Rev: rev, RunID: run.ID, SpecRev: run.Input.SpecRev, Manifest: m, Body: reply}); err != nil {
			return err
		}
		r.State, r.EndedAt = store.RunCollected, tx.Now()
		phase := store.PhaseAccept
		if needsReview(it.Config, task) {
			phase = store.PhaseReview
		}
		if err := tx.UpdateTask(ctx, it.ID, run.Task, store.TaskUpdate{Phase: phase, OutputRev: intp(rev)}); err != nil {
			return err
		}
		_, err = tx.Record(ctx, store.HistoryEntry{IID: it.ID, Task: run.Task, EventKey: "output:" + run.ID, Actor: "plugin", Kind: "output",
			Detail: mustJSON(map[string]any{"rev": rev, "run": run.ID, "manifest": m})})
		return err
	})
}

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

func (e *Engine) gitFacts(ctx context.Context, it store.Iteration, run store.Run) (*store.GitFacts, error) {
	if run.Input.Worktree == "" {
		return nil, nil
	}
	h, err := gitops.Repo{WS: e.gw, Host: it.Config.Host, Root: it.Config.Root, GrantID: it.GrantID}.Open(ctx)
	if err != nil {
		return nil, err
	}
	defer h.Close()
	head, err := h.Commit(ctx, run.Input.Worktree, "HEAD")
	if err != nil {
		return nil, err
	}
	dirty, err := h.Status(ctx, run.Input.Worktree)
	if err != nil {
		return nil, err
	}
	g := &store.GitFacts{Branch: run.Input.Branch, Base: run.Input.BaseOID, Head: head, DirtyTotal: len(dirty), Dirty: capList(dirty)}
	if head == run.Input.BaseOID {
		return g, nil
	}
	if ok, err := h.IsAncestor(ctx, run.Input.BaseOID, head); err != nil {
		return nil, err
	} else if !ok {
		return nil, &gitops.Failed{Args: []string{"merge-base"}, Stderr: fmt.Sprintf("%s in %s no longer has the base %s in its history", head, run.Input.Worktree, run.Input.BaseOID)}
	}
	if g.Commits, err = h.CountCommits(ctx, run.Input.BaseOID, head); err != nil {
		return nil, err
	}
	files, err := h.ChangedFiles(ctx, run.Input.BaseOID, head)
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
func (e *Engine) accept(ctx context.Context, it store.Iteration, t store.Task) error {
	out, err := e.st.Output(ctx, it.ID, t.ID, t.OutputRev)
	if err != nil {
		return err
	}
	err = e.st.Tx(ctx, func(tx *store.Tx) error {
		fresh, err := tx.Task(ctx, it.ID, t.ID)
		if err != nil || fresh.Revision != t.Revision {
			return err
		}
		if len(out.Manifest.Gaps) > 0 {
			return tx.UpdateTask(ctx, it.ID, t.ID, store.TaskUpdate{Wait: str(WaitNeedsDecision), Detail: str(strings.Join(out.Manifest.Gaps, ","))})
		}
		if t.Spec.SelfAccept || it.Config.Acceptance == "all" {
			return tx.UpdateTask(ctx, it.ID, t.ID, store.TaskUpdate{Wait: str(WaitHumanAccept)})
		}
		acc := &store.Acceptance{By: store.ActorRef{Kind: "plugin", ID: "auto"}, Auto: true, At: tx.Now()}
		if err := tx.UpdateOutput(ctx, it.ID, t.ID, out.Rev, store.OutputUpdate{Acceptance: acc}); err != nil {
			return err
		}
		if err := tx.UpdateTask(ctx, it.ID, t.ID, store.TaskUpdate{Phase: store.PhaseDeliver}); err != nil {
			return err
		}
		_, err = tx.Record(ctx, store.HistoryEntry{IID: it.ID, Task: t.ID, EventKey: fmt.Sprintf("accepted:%s:%s:%d", it.ID, t.ID, out.Rev),
			Actor: "plugin", Kind: "accepted", Detail: mustJSON(map[string]any{"rev": out.Rev, "auto": true})})
		return err
	})
	if err == nil {
		e.changed(it.ID)
		e.Wake(it.ID)
	}
	return err
}
