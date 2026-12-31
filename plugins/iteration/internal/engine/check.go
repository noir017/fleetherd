package engine

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"path"
	"strings"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/gitops"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

type checkState struct {
	Candidate string `json:"candidate,omitempty"`
	ExecID    string `json:"execId,omitempty"`
	Status    string `json:"status,omitempty"`
	ExitCode  *int   `json:"exitCode,omitempty"`
	Output    string `json:"output,omitempty"`
	Truncated bool   `json:"truncated,omitempty"`
}

func hashCommand(cmd string) string {
	sum := sha256.Sum256([]byte(cmd))
	return hex.EncodeToString(sum[:])
}

func commandsHash(cmds []string) string {
	if len(cmds) == 0 {
		return ""
	}
	h := sha256.New()
	for _, c := range cmds {
		h.Write([]byte(c))
		h.Write([]byte{0})
	}
	return hex.EncodeToString(h.Sum(nil))
}

func checkActionID(iid, base, head, cmd string) string {
	return fmt.Sprintf("check:%s:%s:%s:%s", iid, base, head, hashCommand(cmd)[:16])
}

func checkExecID(iid, base, head, cmd string, attempt int) string {
	return fmt.Sprintf("chk-%s-%s-%s-%s-%d", iid, short(base), short(head), hashCommand(cmd)[:12], attempt)
}

func isPermissionDenied(err error) bool {
	var rpc *sdk.RPCError
	return errors.As(err, &rpc) && rpc.Code == sdk.ErrCodePermissionDenied
}

func checkFailedMsg(cf store.CheckFailure) *store.Msg {
	exit := -1
	if cf.ExitCode != nil {
		exit = *cf.ExitCode
	}
	return say(WaitCheckFailed, "command", cf.Command, "exit", exit, "output", clip(strings.TrimSpace(cf.Output), 2000))
}

func checkFailedUnchangedMsg(cf store.CheckFailure) *store.Msg {
	exit := -1
	if cf.ExitCode != nil {
		exit = *cf.ExitCode
	}
	return say(WaitCheckFailed, "command", cf.Command, "exit", exit, "output", clip(strings.TrimSpace(cf.Output), 2000), "unchanged", 1)
}

func checkEnvMsg(cmd string, status sdk.WorkspaceExecStatus, exitCode *int, output string) *store.Msg {
	exit := -1
	if exitCode != nil {
		exit = *exitCode
	}
	return say(WaitCheckEnv, "command", cmd, "status", string(status), "exit", exit, "output", clip(strings.TrimSpace(output), 2000))
}

func (e *Engine) checksAlreadyPassed(ctx context.Context, it store.Iteration, base, head string) (bool, error) {
	cmds := it.Config.Commands.Check
	if len(cmds) == 0 {
		return true, nil
	}
	for _, cmd := range cmds {
		act, err := e.st.Action(ctx, checkActionID(it.ID, base, head, cmd))
		if errors.Is(err, store.ErrNotFound) {
			return false, nil
		}
		if err != nil {
			return false, err
		}
		if act.State != store.ActionDone {
			return false, nil
		}
	}
	return true, nil
}

func (e *Engine) removeWorktreeIfPresent(ctx context.Context, h *gitops.Handle, rel string) error {
	wts, err := h.Worktrees(ctx)
	if err != nil {
		return err
	}
	want := path.Join(h.Root(), rel)
	for _, wt := range wts {
		if wt.Path == want {
			if err := h.RemoveWorktree(ctx, rel, true); err != nil {
				return err
			}
		}
	}
	return nil
}

// reconcileInFlightChecks checks persisted check actions for (base, head) before touching mergeWorktree.
// If any check is still running on the gateway (or receipt lookup fails transiently), it returns a non-blocked error
// so mergeWorktree stays intact. Completed receipts are settled here without re-running workspace.exec.
func (e *Engine) reconcileInFlightChecks(ctx context.Context, h *gitops.Handle, it store.Iteration, taskID, base, head string) (bool, string, error) {
	cmds := it.Config.Commands.Check
	allPassed := true
	savedCand := ""
	for _, cmd := range cmds {
		actID := checkActionID(it.ID, base, head, cmd)
		act, err := e.st.Action(ctx, actID)
		if errors.Is(err, store.ErrNotFound) {
			allPassed = false
			continue
		}
		if err != nil {
			return false, "", err
		}
		var prev checkState
		_ = json.Unmarshal(act.Result, &prev)
		if prev.Candidate != "" && savedCand == "" {
			savedCand = prev.Candidate
		}
		switch act.State {
		case store.ActionDone:
			continue
		case store.ActionRunning:
			return false, "", fmt.Errorf("check %s is already running", actID)
		}
		if act.State == store.ActionReady && act.Attempts > 0 && prev.ExecID != "" &&
			(prev.Status == "" || prev.Status == string(sdk.WorkspaceExecStatusRunning)) {
			rec, rerr := h.Receipt(ctx, prev.ExecID)
			switch {
			case rerr == nil:
				if rec.Status == sdk.WorkspaceExecStatusRunning {
					return false, "", fmt.Errorf("check %s is still running", prev.ExecID)
				}
				cand := firstNonEmpty(prev.Candidate, head)
				if err := e.settleCheck(ctx, it, taskID, actID, base, head, cand, cmd, prev.ExecID, rec); err != nil {
					return false, "", err
				}
				continue
			case rpcReason(rerr) == "exec_not_found":
				allPassed = false
			default:
				return false, "", rerr
			}
		}
		allPassed = false
	}
	return allPassed, savedCand, nil
}

// prepareCandidate builds the exact candidate commit M (via fast-forward or detached merge) and, when check
// commands are configured, runs them inside the isolated detached worktree before any branch ref moves.
func (e *Engine) prepareCandidate(ctx context.Context, h *gitops.Handle, it store.Iteration, taskID, base, head, msg string, allowFF bool) (string, *store.CheckSummary, error) {
	ff := false
	if allowFF {
		var err error
		ff, err = h.IsAncestor(ctx, base, head)
		if err != nil {
			return "", nil, err
		}
	}
	cmds := it.Config.Commands.Check
	if ff && len(cmds) == 0 {
		return head, nil, nil
	}

	rel := mergeWorktree(it.ID)
	reusableCandidate := ""
	if len(cmds) > 0 {
		allPassed, savedCand, err := e.reconcileInFlightChecks(ctx, h, it, taskID, base, head)
		if err != nil {
			var b *blocked
			if errors.As(err, &b) {
				if rerr := e.removeWorktreeIfPresent(context.WithoutCancel(ctx), h, rel); rerr != nil {
					e.logf("iteration %s: remove %s: %v", it.ID, rel, rerr)
				}
			}
			return "", nil, err
		}
		if allPassed {
			cand := head
			if !ff {
				cand = ""
				if savedCand != "" {
					if oid, err := h.Commit(ctx, "", savedCand); err == nil && oid != "" {
						cand = oid
					}
				}
			}
			if cand != "" {
				if rerr := e.removeWorktreeIfPresent(context.WithoutCancel(ctx), h, rel); rerr != nil {
					e.logf("iteration %s: remove %s: %v", it.ID, rel, rerr)
				}
				return cand, &store.CheckSummary{Candidate: cand, Count: len(cmds)}, nil
			}
		}
		if !ff && savedCand != "" {
			if oid, err := h.Commit(ctx, "", savedCand); err == nil && oid != "" {
				reusableCandidate = oid
			}
		}
	}

	if err := e.removeWorktreeIfPresent(ctx, h, rel); err != nil {
		return "", nil, err
	}

	start := base
	if ff {
		start = head
	} else if reusableCandidate != "" {
		start = reusableCandidate
	}
	if err := h.AddDetached(ctx, rel, start); err != nil {
		return "", nil, err
	}
	keepWorktree := false
	defer func() {
		if keepWorktree {
			return
		}
		if err := h.RemoveWorktree(context.WithoutCancel(ctx), rel, true); err != nil {
			e.logf("iteration %s: remove %s: %v", it.ID, rel, err)
		}
	}()

	candidate := head
	if !ff {
		if reusableCandidate != "" {
			candidate = reusableCandidate
		} else {
			oid, err := h.MergeInto(ctx, rel, head, msg, false)
			if c, ok := gitops.IsConflict(err); ok {
				return "", nil, &blocked{
					reason: WaitMergeConflict,
					said:   conflictSaid(c),
					conflict: &store.Conflict{
						TargetAt: base,
						SourceAt: head,
						Files:    c.Files,
						Error:    clip(strings.TrimSpace(c.Stderr), 2000),
					},
				}
			}
			if err != nil {
				return "", nil, err
			}
			candidate = oid
		}
	}

	if len(cmds) == 0 {
		return candidate, nil, nil
	}
	if err := e.runCandidateChecks(ctx, h, it, taskID, rel, base, head, candidate); err != nil {
		var b *blocked
		if !errors.As(err, &b) {
			keepWorktree = true
		}
		return "", nil, err
	}
	return candidate, &store.CheckSummary{Candidate: candidate, Count: len(cmds)}, nil
}

func (e *Engine) runCandidateChecks(ctx context.Context, h *gitops.Handle, it store.Iteration, taskID, rel, base, head, candidate string) error {
	for _, cmd := range it.Config.Commands.Check {
		if err := e.runOneCheck(ctx, h, it, taskID, rel, base, head, candidate, cmd); err != nil {
			return err
		}
	}
	return nil
}

func (e *Engine) runOneCheck(ctx context.Context, h *gitops.Handle, it store.Iteration, taskID, rel, base, head, candidate, cmd string) error {
	actID := checkActionID(it.ID, base, head, cmd)
	var act store.Action
	err := e.st.Tx(ctx, func(tx *store.Tx) error {
		if err := tx.PutAction(ctx, store.Action{
			ID: actID, IID: it.ID, Task: taskID, Kind: "check", State: store.ActionReady,
			Expected: mustJSON(map[string]string{"base": base, "head": head, "candidate": candidate, "command": cmd}),
			Request:  mustJSON(map[string]any{}),
		}); err != nil {
			return err
		}
		var err error
		act, err = tx.Action(ctx, actID)
		return err
	})
	if err != nil {
		return err
	}
	if act.State == store.ActionDone {
		return nil
	}

	// If a previous attempt was in flight when the plugin restarted or lost contact, check its gateway receipt
	// before starting another execution.
	if act.State == store.ActionReady && act.Attempts > 0 {
		var prev checkState
		_ = json.Unmarshal(act.Result, &prev)
		if prev.ExecID != "" && (prev.Status == "" || prev.Status == string(sdk.WorkspaceExecStatusRunning)) {
			rec, rerr := h.Receipt(ctx, prev.ExecID)
			switch {
			case rerr == nil:
				if rec.Status == sdk.WorkspaceExecStatusRunning {
					return fmt.Errorf("check %s is still running", prev.ExecID)
				}
				return e.settleCheck(ctx, it, taskID, actID, base, head, candidate, cmd, prev.ExecID, rec)
			case rpcReason(rerr) == "exec_not_found":
				// Gateway restarted or never received the exec; fall through to start a fresh attempt.
			default:
				return rerr
			}
		}
	}

	var execID string
	err = e.st.Tx(ctx, func(tx *store.Tx) error {
		ok, err := tx.Claim(ctx, actID)
		if err != nil {
			return err
		}
		if !ok {
			return fmt.Errorf("check %s is already running", actID)
		}
		cur, err := tx.Action(ctx, actID)
		if err != nil {
			return err
		}
		execID = checkExecID(it.ID, base, head, cmd, cur.Attempts)
		return tx.FinishAction(ctx, actID, store.ActionRunning, checkState{
			Candidate: candidate, ExecID: execID, Status: string(sdk.WorkspaceExecStatusRunning),
		}, 0)
	})
	if err != nil {
		return err
	}

	res, err := h.Exec(ctx, sdk.WorkspaceExecCheck, rel, cmd, execID)
	if err != nil {
		if isPermissionDenied(err) {
			_ = e.st.Tx(ctx, func(tx *store.Tx) error {
				return tx.FinishAction(ctx, actID, store.ActionReady, checkState{Candidate: candidate, ExecID: execID, Status: "denied"}, 0)
			})
			return &blocked{
				reason: WaitCheckDenied,
				said:   say(WaitCheckDenied, "command", cmd, "error", clip(errText(err), 1000)),
			}
		}
		// Keep Status="running" and return to ActionReady so the next wake checks receipt before re-running.
		_ = e.st.Tx(ctx, func(tx *store.Tx) error {
			return tx.FinishAction(ctx, actID, store.ActionReady, checkState{
				Candidate: candidate, ExecID: execID, Status: string(sdk.WorkspaceExecStatusRunning),
			}, 0)
		})
		return err
	}
	return e.settleCheck(ctx, it, taskID, actID, base, head, candidate, cmd, execID, res)
}

func (e *Engine) settleCheck(ctx context.Context, it store.Iteration, taskID, actID, base, head, candidate, cmd, execID string,
	rec sdk.WorkspaceExecReceipt) error {
	output := firstNonEmpty(rec.Tail, rec.SpawnError)
	truncated := rec.Bytes > int64(len(rec.Tail))
	st := checkState{
		Candidate: candidate,
		ExecID:    execID,
		Status:    string(rec.Status),
		ExitCode:  rec.ExitCode,
		Output:    clip(strings.TrimSpace(output), 4000),
		Truncated: truncated,
	}
	if rec.Status == sdk.WorkspaceExecStatusCompleted && rec.ExitCode != nil && *rec.ExitCode == 0 {
		return e.st.Tx(ctx, func(tx *store.Tx) error {
			if err := tx.FinishAction(ctx, actID, store.ActionDone, st, 0); err != nil {
				return err
			}
			_, err := tx.Record(ctx, store.HistoryEntry{
				IID: it.ID, Task: taskID, EventKey: "check_pass:" + actID, Actor: "plugin", Kind: "check_passed",
				Detail: mustJSON(map[string]any{"candidate": candidate, "command": cmd, "execId": execID}),
			})
			return err
		})
	}
	if err := e.st.Tx(ctx, func(tx *store.Tx) error {
		return tx.FinishAction(ctx, actID, store.ActionReady, st, 0)
	}); err != nil {
		return err
	}
	if isCheckEnvFailure(rec.Status, rec.ExitCode) {
		return &blocked{
			reason: WaitCheckEnv,
			said:   checkEnvMsg(cmd, rec.Status, rec.ExitCode, output),
		}
	}
	cf := store.CheckFailure{
		TargetAt:  base,
		SourceAt:  head,
		Candidate: candidate,
		Command:   cmd,
		Status:    string(rec.Status),
		ExitCode:  rec.ExitCode,
		Output:    st.Output,
		Truncated: truncated,
		ExecID:    execID,
	}
	return &blocked{
		reason:       WaitCheckFailed,
		said:         checkFailedMsg(cf),
		checkFailure: &cf,
	}
}

func isCheckEnvFailure(status sdk.WorkspaceExecStatus, exitCode *int) bool {
	switch status {
	case sdk.WorkspaceExecStatusSpawnError, sdk.WorkspaceExecStatusTimedOut, sdk.WorkspaceExecStatusCancelled:
		return true
	}
	if exitCode == nil {
		return true
	}
	code := *exitCode
	return code == 126 || code == 127 || code > 128
}

// returnCheckFailed sends a task back to work to fix a pre-merge check failure without spending a quality rework.
// If the previous work run was already sent to fix a check failure on the same commit and produced no new commit,
// it stops in "Needs you" instead of looping.
func (e *Engine) returnCheckFailed(ctx context.Context, it store.Iteration, t store.Task, rev int, cf store.CheckFailure) error {
	moved, waited := false, false
	err := e.st.Tx(ctx, func(tx *store.Tx) error {
		cur, err := tx.Task(ctx, it.ID, t.ID)
		if err != nil {
			return err
		}
		if cur.Phase != store.PhaseDeliver || cur.OutputRev != rev {
			return nil
		}
		var lastWork *store.Run
		if runs, err := tx.TaskRuns(ctx, it.ID, t.ID); err == nil {
			for i := len(runs) - 1; i >= 0; i-- {
				if runs[i].Role != store.RoleWork {
					continue
				}
				if lastWork == nil {
					r := runs[i]
					lastWork = &r
				}
				if runs[i].Input.Cwd != "" {
					cf.Worktree = runs[i].Input.Cwd
					break
				}
			}
		}
		d := store.Delivery{Kind: "check_failed", Target: cf.Target, From: cf.TargetAt, CheckFailure: &cf, At: tx.Now()}
		if err := tx.UpdateOutput(ctx, it.ID, t.ID, rev, store.OutputUpdate{Delivery: &d}); err != nil {
			return err
		}
		if lastWork != nil && lastWork.State == store.RunCollected &&
			lastWork.Input.CheckFailure != nil && lastWork.Input.CheckFailure.SourceAt == cf.SourceAt {
			detail := checkFailedUnchangedMsg(cf)
			if err := tx.UpdateTask(ctx, it.ID, t.ID, store.TaskUpdate{Wait: str(WaitCheckFailed), Detail: detail}); err != nil {
				return err
			}
			waited = true
			_, err = tx.Record(ctx, store.HistoryEntry{
				IID: it.ID, Task: t.ID, EventKey: fmt.Sprintf("wait:%s:%s:%s:%d", it.ID, t.ID, WaitCheckFailed, tx.Now()),
				Actor: "plugin", Kind: "waiting", Detail: mustJSON(map[string]any{"reason": WaitCheckFailed, "detail": detail}),
			})
			return err
		}
		if err := tx.UpdateTask(ctx, it.ID, t.ID, store.TaskUpdate{Phase: store.PhaseWork}); err != nil {
			return err
		}
		moved = true
		_, err = tx.Record(ctx, store.HistoryEntry{
			IID: it.ID, Task: t.ID, EventKey: fmt.Sprintf("checkfail:%s:%s:%d", it.ID, t.ID, rev),
			Actor: "plugin", Kind: "check_failed", Detail: mustJSON(map[string]any{"rev": rev, "checkFailure": cf}),
		})
		return err
	})
	if err == nil && (moved || waited) {
		e.changed(it.ID)
		if moved {
			e.Wake(it.ID)
		}
	}
	return err
}
