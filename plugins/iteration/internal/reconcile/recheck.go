package reconcile

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/recovery"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// A task is marked needs_recheck when something before it is opened again. Nobody has to come back to it: once all it
// was given is accepted, one that has yet to be done just joins the queue again, and one that was accepted counts as it
// is if what it was given came out the same, else it is verified once more, in the same attempt. Only a verdict against
// it leads to a rework, as any other does. What may have had an effect outside is the person's to decide.

// RecheckInputs gets ready for looking at an accepted result again: it hands the task what is accepted now, which counts
// as what it was given from then on, and returns the directory to look in and the words that say what is in there.
type RecheckInputs func(ctx context.Context, task domain.Task, sess store.AttemptSession) (workDir, inputs string, err error)

// recheckDue reports whether a marked task's turn has come.
func (c *Coordinator) recheckDue(ctx context.Context, task domain.Task) (bool, error) {
	if !task.NeedsRecheck || task.Status != domain.TaskQueued && task.Status != domain.TaskAccepted {
		return false, nil
	}
	deps, err := c.prerequisites(ctx, task)
	if err != nil {
		return false, err
	}
	for _, d := range deps {
		if d.Status != domain.TaskAccepted || d.NeedsRecheck {
			return false, nil
		}
	}
	return true, nil
}

func (c *Coordinator) prerequisites(ctx context.Context, task domain.Task) ([]domain.Task, error) {
	ids, err := c.store.ListDirectPrerequisiteIDs(ctx, task.IterationID, task.ID)
	if err != nil {
		return nil, err
	}
	out := make([]domain.Task, 0, len(ids))
	for _, id := range ids {
		d, err := c.store.GetTask(ctx, task.IterationID, id)
		if err != nil {
			return nil, err
		}
		out = append(out, d)
	}
	return out, nil
}

func (c *Coordinator) recheck(ctx context.Context, s taskState) error {
	if s.task.Status == domain.TaskQueued {
		return c.store.SettleRecheck(ctx, s.task, "to_be_done")
	}
	changed, err := c.changedInputs(ctx, s.task)
	if err != nil {
		return err
	}
	if len(changed) == 0 {
		return c.keepAsItIs(ctx, s.task, "unchanged")
	}
	rec, err := c.store.GetLatestAcceptanceRecord(ctx, s.task.IterationID, s.task.ID)
	if err != nil && !errors.Is(err, domain.ErrNotFound) {
		return err
	}
	if rec.DecisionSource == "human_override_accept" {
		return c.keepAsItIs(ctx, s.task, "accepted_anyway") // the person's word, given over the reviewer's
	}
	status, wait := domain.TaskVerifying, ""
	risk, err := c.store.GetTaskRecovery(ctx, s.task.IterationID, s.task.ID)
	if err != nil && !errors.Is(err, domain.ErrNotFound) {
		return err
	}
	if risk.ExternalEffectRisk == int(recovery.EffectExternalIrreversible) || risk.State == store.RecoveryStateWaitingHumanReconcile {
		status, wait = domain.TaskBlocked, "unknown_external_outcome_needs_human" // a verdict against it would have it done over
	}
	return c.store.BeginRecheck(ctx, s.task, changed, status, wait)
}

func (c *Coordinator) keepAsItIs(ctx context.Context, task domain.Task, why string) error {
	// Before the mark goes: what it was given counts as the version there is now, or it would be marked again.
	if err := c.store.RebindHandoff(ctx, task.IterationID, task.ID, task.CurrentAttempt); err != nil {
		return err
	}
	return c.store.SettleRecheck(ctx, task, why)
}

// changedInputs returns the prerequisites whose result is not what the task's latest attempt was given.
func (c *Coordinator) changedInputs(ctx context.Context, task domain.Task) ([]string, error) {
	deps, err := c.prerequisites(ctx, task)
	if err != nil {
		return nil, err
	}
	bound, err := c.store.ListHandoffBindings(ctx, task.IterationID, task.ID, task.CurrentAttempt)
	if err != nil {
		return nil, err
	}
	given := map[string]int{}
	for _, b := range bound {
		given[b.UpstreamTaskID] = b.UpstreamAttemptNo
	}
	var changed []string
	for _, d := range deps {
		was, known := given[d.ID]
		if d.Status != domain.TaskAccepted || known && was == d.CurrentAttempt {
			continue
		}
		same := false
		if known {
			if same, err = c.sameResult(ctx, d, was); err != nil {
				return nil, err
			}
		}
		if !same {
			changed = append(changed, d.ID)
		}
	}
	return changed, nil
}

// sameResult compares what a task handed in with attempt `was` with what it handed in last. In a repository each attempt
// begins on top of what landed before it, so the later ones came to the same if they changed nothing. Only when there is
// neither a file nor a commit does what it said count.
func (c *Coordinator) sameResult(ctx context.Context, task domain.Task, was int) (bool, error) {
	inGit := false
	for no := was + 1; no <= task.CurrentAttempt; no++ {
		rec, err := c.store.GetTaskGitRecord(ctx, task.IterationID, task.ID, no)
		if errors.Is(err, domain.ErrNotFound) {
			continue
		}
		if err != nil {
			return false, err
		}
		inGit = true
		var files []json.RawMessage
		if err := json.Unmarshal([]byte(rec.ChangedFilesJSON), &files); err != nil || len(files) > 0 {
			return false, nil
		}
	}
	all, err := c.store.ListArtifacts(ctx, task.IterationID, task.ID)
	if err != nil {
		return false, err
	}
	handedIn := func(no int) []string {
		var out []string
		for _, a := range all {
			if a.AttemptNo == no && a.CommitSHA == "" {
				out = append(out, strings.Join([]string{a.Kind, a.RelPath, a.LinkURL, a.Digest}, "|"))
			}
		}
		slices.Sort(out)
		return out
	}
	before, now := handedIn(was), handedIn(task.CurrentAttempt)
	if !slices.Equal(before, now) {
		return false, nil
	}
	if inGit || len(now) > 0 {
		return true, nil
	}
	said := func(no int) (string, error) {
		sess, err := c.store.GetAttemptSession(ctx, task.IterationID, task.ID, no)
		if errors.Is(err, domain.ErrNotFound) {
			return "", nil
		}
		return strings.TrimSpace(sess.ReceiptSummary), err
	}
	a, err := said(was)
	if err != nil {
		return false, err
	}
	b, err := said(task.CurrentAttempt)
	return a == b, err
}

// recheckNote tells the reviewer why something that was accepted is in front of them again.
func recheckNote(rec store.AcceptanceRecord, inputs string) string {
	note := fmt.Sprintf("This result was verified and accepted before, and has not changed. Since then %s, which it was built on, was done over and came out different. "+
		"Judge whether the result still meets its requirements together with that; if it does not, say what has to be adapted.",
		strings.ReplaceAll(strings.TrimPrefix(rec.InvalidatedReason, store.PrerequisiteChanged), ",", ", "))
	if inputs = strings.TrimSpace(inputs); inputs != "" {
		note += "\n\n" + inputs
	}
	return note
}
