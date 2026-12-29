package app

import (
	"context"
	"errors"
	"path"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/handoff"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// recheckInputs is reconcile.RecheckInputs. The directory the result was made in is often gone by now: a worktree is made
// again from the branch it landed on, and what was kept of an isolated directory is looked at where it is kept.
func (a *App) recheckInputs(ctx context.Context, task domain.Task, sess store.AttemptSession) (workDir, inputs string, err error) {
	st, err := a.Store()
	if err != nil {
		return "", "", err
	}
	hand, err := a.HandoffManager()
	if err != nil {
		return "", "", err
	}
	workDir = sess.Cwd
	stage := true
	ws, err := st.GetTaskWorkspace(ctx, task.IterationID, task.ID, sess.AttemptNo)
	switch {
	case err != nil && !errors.Is(err, domain.ErrNotFound):
		return "", "", err
	case err == nil && ws.Mode == store.WorkspaceModeIsolatedDir && ws.Status == store.TaskWorkspaceStatusCleaned:
		workDir, stage = path.Join(ws.BaseRoot, ws.PreservedDirRel), false
	case ws.Mode == store.WorkspaceModeGitWorktree || strings.TrimSpace(sess.WorktreeRelPath) != "":
		wts, err := a.worktreeManager()
		if err != nil {
			return "", "", err
		}
		if err := wts.Restore(ctx, task.IterationID, task.ID, sess.Cwd); err != nil {
			if ctx.Err() != nil {
				return "", "", err
			}
			a.logSweepError("look again at "+task.IterationID+"/"+task.ID, err)
			workDir, stage = "", false
		}
	}
	cfg, _, err := st.GetDispatchConfig(ctx, task.IterationID)
	if err != nil {
		return "", "", err
	}
	if strings.TrimSpace(workDir) == "" {
		workDir = cfg.Cwd
	}
	given, err := hand.GetTaskInputs(ctx, handoff.GetTaskInputsRequest{IterationID: task.IterationID, TaskID: task.ID, BindAttemptNo: sess.AttemptNo})
	if err != nil {
		return "", "", err
	}
	if stage && len(given.Prerequisites) > 0 {
		host := sess.Host
		if host == "" {
			host = "local"
		}
		if staged, err := hand.StageTaskInputs(ctx, handoff.StageInputsRequest{
			Host: host, WorkDir: workDir, RepoRoot: cfg.RepoRoot, GrantID: cfg.GrantID, Inputs: given,
		}); err == nil {
			given = staged
		} else if ctx.Err() != nil {
			return "", "", err
		}
	}
	return workDir, handoff.FormatPromptInputs(given), nil
}
