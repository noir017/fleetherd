package landing

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/acceptance"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/gitrecord"
	"github.com/noir017/fleetherd/plugins/iteration/internal/keylock"
	"github.com/noir017/fleetherd/plugins/iteration/internal/recovery"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/workspacemode"
	"github.com/noir017/fleetherd/plugins/iteration/internal/worktree"
)

const mergeWorktreePrefix = ".worktrees/iter-merge-"

// postStarted is the status of a post command from before it runs until it has ended.
const postStarted = "started"

type Manager struct {
	store         *store.Store
	ws            WorkspaceClient
	gitRec        *gitrecord.Manager
	worktrees     *worktree.Manager
	grants        ScopeGrantReader
	reclaimLater  bool
	beforeAdvance func(ctx context.Context, run store.LandingRun) error
	onLanded      func(ctx context.Context, run store.LandingRun)

	// locks queues landings by host, repository and target branch; other repositories do not wait.
	locks keylock.Locks

	triesMu sync.Mutex
	tries   map[string]fallbackTry // by iteration
}

func NewManager(deps Dependencies) *Manager {
	return &Manager{
		store:         deps.Store,
		ws:            deps.Workspace,
		gitRec:        deps.GitRecord,
		worktrees:     deps.Worktree,
		grants:        deps.Grants,
		reclaimLater:  deps.ReclaimLater,
		beforeAdvance: deps.BeforeAdvance,
	}
}

// SetOnLanded registers a callback invoked after a landing run succeeds
// and before the task worktree is reclaimed.
func (m *Manager) SetOnLanded(fn func(ctx context.Context, run store.LandingRun)) {
	m.onLanded = fn
}

func (m *Manager) lockRepo(repoKey string) func() { return m.locks.Lock(repoKey) }

func (m *Manager) SetConfig(ctx context.Context, in Config) (Config, error) {
	if strings.TrimSpace(in.IterationID) == "" {
		return Config{}, fmt.Errorf("%w: iterationId is required", ErrInvalidInput)
	}
	reclaim := true
	if in.ReclaimTaskWorktree != nil {
		reclaim = *in.ReclaimTaskWorktree
	}
	prepJSON, _ := json.Marshal(nonNilSlice(in.PrepareCommands))
	checkJSON, _ := json.Marshal(nonNilSlice(in.CheckCommands))
	postJSON, _ := json.Marshal(nonNilSlice(in.PostCommands))
	saved, err := m.store.UpsertLandingConfig(ctx, store.LandingConfig{
		IterationID:         strings.TrimSpace(in.IterationID),
		Host:                strings.TrimSpace(in.Host),
		RepoRoot:            strings.TrimSpace(in.RepoRoot),
		TargetRef:           normalizeBranchShort(in.TargetRef),
		GrantID:             strings.TrimSpace(in.GrantID),
		PrepareCommandsJSON: string(prepJSON),
		CheckCommandsJSON:   string(checkJSON),
		PostCommandsJSON:    string(postJSON),
		PushEnabled:         in.PushEnabled,
		PushRemote:          strings.TrimSpace(in.PushRemote),
		MaxCASRetries:       in.MaxCASRetries,
		ReclaimTaskWorktree: reclaim,
	})
	if err != nil {
		return Config{}, err
	}
	return configFromStore(saved), nil
}

func (m *Manager) GetConfig(ctx context.Context, iterationID string) (Config, error) {
	if strings.TrimSpace(iterationID) == "" {
		return Config{}, fmt.Errorf("%w: iterationId is required", ErrInvalidInput)
	}
	cfg, err := m.store.GetLandingConfig(ctx, iterationID)
	if err != nil {
		return Config{}, err
	}
	return configFromStore(cfg), nil
}

func (m *Manager) GetRun(ctx context.Context, id string) (RunView, error) {
	run, err := m.store.GetLandingRun(ctx, id)
	if err != nil {
		return RunView{}, err
	}
	return viewFromRun(run), nil
}

func (m *Manager) GetLatestRun(ctx context.Context, iterationID, taskID string, attemptNo int) (RunView, error) {
	run, err := m.store.GetLatestLandingRun(ctx, iterationID, taskID, attemptNo)
	if err != nil {
		return RunView{}, err
	}
	return viewFromRun(run), nil
}

func (m *Manager) ListRuns(ctx context.Context, iterationID, taskID string, limit int) ([]RunView, error) {
	runs, err := m.store.ListLandingRuns(ctx, iterationID, taskID, limit)
	if err != nil {
		return nil, err
	}
	out := make([]RunView, 0, len(runs))
	for _, r := range runs {
		out = append(out, viewFromRun(r))
	}
	return out, nil
}

// PreAcceptHook returns the I26 acceptance.PreAcceptHook that lands Git worktree tasks
// before C4c finalizes acceptance and wakes downstream tasks.
func (m *Manager) PreAcceptHook() acceptance.PreAcceptHook {
	return preAcceptHook{mgr: m}
}

type preAcceptHook struct {
	mgr *Manager
}

func (h preAcceptHook) Name() string { return HookName }

func (h preAcceptHook) BeforeAccept(ctx context.Context, req acceptance.PreAcceptRequest) (acceptance.PreAcceptResult, error) {
	isGit, err := h.mgr.isGitWorktreeTask(ctx, req.IterationID, req.Task.ID, req.AttemptNo)
	if err != nil {
		return acceptance.PreAcceptResult{
			Allowed:     false,
			Reason:      "landing_lookup_failed",
			Detail:      err.Error(),
			NeedsRework: false,
		}, err
	}
	if !isGit {
		// Non-Git task (shared/isolated dir): let I27 / acceptance proceed untouched.
		return acceptance.PreAcceptResult{Allowed: true}, nil
	}
	res, err := h.mgr.Land(ctx, LandInput{
		IterationID: req.IterationID,
		TaskID:      req.Task.ID,
		AttemptNo:   req.AttemptNo,
		Actor:       req.Actor,
	})
	if err != nil {
		cls := classifyErr(err)
		return acceptance.PreAcceptResult{
			Allowed:     false,
			Reason:      "landing_error",
			Detail:      err.Error(),
			NeedsRework: res.NeedsRework,
			Retryable:   res.Retryable || cls.SafeToRetry || cls.MustReconcile,
		}, err
	}
	return acceptance.PreAcceptResult{
		Allowed:      res.Landed,
		Reason:       res.Reason,
		Detail:       res.Detail,
		NeedsRework:  res.NeedsRework,
		Retryable:    res.Retryable,
		WaitingHuman: res.WaitingHuman,
	}, nil
}

func (m *Manager) isGitWorktreeTask(ctx context.Context, iterationID, taskID string, attemptNo int) (bool, error) {
	if attemptNo > 0 {
		if _, err := m.store.GetWorktreeForAttemptOrLatest(ctx, iterationID, taskID, attemptNo); err == nil {
			return true, nil
		} else if !errors.Is(err, domain.ErrNotFound) {
			return false, err
		}
		if _, err := m.store.GetTaskGitRecord(ctx, iterationID, taskID, attemptNo); err == nil {
			return true, nil
		} else if !errors.Is(err, domain.ErrNotFound) {
			return false, err
		}
		return false, nil
	}
	if _, err := m.store.GetLatestTaskGitRecord(ctx, iterationID, taskID); err == nil {
		return true, nil
	} else if !errors.Is(err, domain.ErrNotFound) {
		return false, err
	}
	return false, nil
}

// Land runs serialized pre-merge checks and atomic CAS target-branch landing for one task attempt.
func (m *Manager) Land(ctx context.Context, in LandInput) (LandResult, error) {
	if strings.TrimSpace(in.IterationID) == "" || strings.TrimSpace(in.TaskID) == "" {
		return LandResult{}, fmt.Errorf("%w: iterationId and taskId are required", ErrInvalidInput)
	}
	if m.ws == nil {
		return LandResult{}, ErrWorkspaceUnavailable
	}
	if m.gitRec == nil {
		return LandResult{}, fmt.Errorf("%w: gitrecord manager is required", ErrInvalidInput)
	}

	attemptNo := in.AttemptNo
	if attemptNo <= 0 {
		task, err := m.store.GetTask(ctx, in.IterationID, in.TaskID)
		if err != nil {
			return LandResult{}, err
		}
		attemptNo = task.CurrentAttempt
	}
	if attemptNo <= 0 {
		return LandResult{}, fmt.Errorf("%w: positive attemptNo is required", ErrInvalidInput)
	}

	// Fast-path idempotency: if this exact (iteration, task, attempt) already landed
	// (even if its worktree was subsequently reclaimed), return immediately without
	// re-recording or re-verifying the removed worktree.
	if prev, perr := m.store.GetLatestLandingRun(ctx, in.IterationID, in.TaskID, attemptNo); perr == nil && prev.State == store.LandingStateLanded {
		return LandResult{
			Run:           viewFromRun(prev),
			Landed:        true,
			AlreadyLanded: true,
			Detail:        fmt.Sprintf("already landed %s onto %s", shortSHA(prev.LandedCommit), prev.TargetRef),
		}, nil
	}

	cfg, err := m.resolveEffectiveConfig(ctx, in.IterationID, in.TaskID, attemptNo, in.GrantID)
	if err != nil {
		return LandResult{}, err
	}

	// Ensure a C4b git record exists before running VerifyForMerge.
	rec, err := m.ensureGitRecord(ctx, in.IterationID, in.TaskID, attemptNo, cfg)
	if err != nil {
		return LandResult{}, err
	}

	targetBranch := normalizeBranchShort(cfg.TargetRef)
	if targetBranch == "" {
		targetBranch = normalizeBranchShort(rec.TargetRef)
	}
	if targetBranch == "" {
		targetBranch = normalizeBranchShort(rec.BaseRef)
	}
	host := firstNonEmpty(cfg.Host, rec.Host, "local")
	repoRoot := firstNonEmpty(cfg.RepoRoot, rec.RepoRoot)
	if repoRoot == "" {
		return LandResult{}, fmt.Errorf("%w: repoRoot is required", ErrInvalidInput)
	}

	// If targetBranch is still empty or "HEAD", resolve symbolic-ref on the repository root.
	if targetBranch == "" || targetBranch == "HEAD" {
		resolved, rerr := m.resolveRepoDefaultBranch(ctx, host, repoRoot, cfg.GrantID)
		if rerr != nil || resolved == "" {
			return LandResult{}, fmt.Errorf("%w: %v", ErrTargetBranchMissing, rerr)
		}
		targetBranch = resolved
	}

	policy, err := m.gitRec.ResolveEffectivePolicy(ctx, in.IterationID, in.TaskID)
	if err != nil {
		return LandResult{}, err
	}
	// C4b authoritative pre-merge verification (live recheck against worktree).
	live := true
	var verRes gitrecord.VerifyResult
	var verErr error
	verify := func() {
		verRes, verErr = m.gitRec.VerifyForMerge(ctx, gitrecord.VerifyInput{
			IterationID: in.IterationID,
			TaskID:      in.TaskID,
			AttemptNo:   attemptNo,
			GrantID:     cfg.GrantID,
			LiveRecheck: &live,
		})
	}
	// It looks at the task's own worktree, which nobody has to queue for, unless what lands before this one counts.
	if !policy.ForbidBaselineDrift {
		verify()
	}

	repoKey := host + "\x00" + repoRoot + "\x00" + targetBranch
	unlock := m.lockRepo(repoKey)
	defer unlock()

	if err := m.undoLeftLocked(ctx, repoKey, cfg.GrantID); errors.Is(err, errCheckoutBusy) {
		return LandResult{}, err
	}
	// One that was cut off is brought to an end first: it may have reached the branch after all.
	if prev, perr := m.store.GetLatestLandingRun(ctx, in.IterationID, in.TaskID, attemptNo); perr == nil &&
		(!prev.State.IsTerminal() || prev.MergeWorktreeRel != "" && !prev.WorktreeCleaned) {
		var rep RecoverReport
		m.recoverOneLocked(ctx, prev, &rep)
		if len(rep.Errors) > 0 {
			return LandResult{}, errors.New(strings.Join(rep.Errors, "; "))
		}
	}

	// While it queued, the person may have given a new permission and the one from before been taken back.
	if in.GrantID == "" {
		if now, err := m.resolveEffectiveConfig(ctx, in.IterationID, in.TaskID, attemptNo, ""); err == nil {
			cfg.GrantID = now.GrantID
		}
	}

	// Idempotency: if this exact (iteration, task, attempt, head) already landed, return immediately.
	if prev, perr := m.store.GetLatestLandingRun(ctx, in.IterationID, in.TaskID, attemptNo); perr == nil {
		if prev.State == store.LandingStateLanded && (prev.TaskHeadCommit == "" || prev.TaskHeadCommit == rec.HeadCommit) {
			return LandResult{
				Run:           viewFromRun(prev),
				Landed:        true,
				AlreadyLanded: true,
				Detail:        fmt.Sprintf("already landed %s onto %s", shortSHA(prev.LandedCommit), prev.TargetRef),
			}, nil
		}
	}

	if policy.ForbidBaselineDrift {
		verify()
	}
	if verErr != nil {
		return LandResult{}, verErr
	}

	runID := newLandingRunID(in.IterationID, in.TaskID, attemptNo)
	run := store.LandingRun{
		ID:             runID,
		IterationID:    in.IterationID,
		TaskID:         in.TaskID,
		AttemptNo:      attemptNo,
		RepoKey:        repoKey,
		Host:           host,
		RepoRoot:       repoRoot,
		TargetRef:      targetBranch,
		GrantID:        cfg.GrantID,
		TaskBranch:     verRes.Record.Branch,
		TaskHeadCommit: verRes.Record.HeadCommit,
		RecordVersion:  verRes.Record.RecordVersion,
		State:          store.LandingStateQueued,
	}
	run, err = m.store.CreateLandingRun(ctx, run)
	if err != nil {
		return LandResult{}, err
	}

	if !verRes.Allowed {
		msgs := make([]string, 0, len(verRes.Violations))
		for _, v := range verRes.Violations {
			msgs = append(msgs, fmt.Sprintf("%s: %s", v.Code, v.Message))
		}
		detail := strings.Join(msgs, "; ")
		if detail == "" {
			detail = "git record verification rejected merge"
		}
		run.State = store.LandingStateFailedVerify
		run.FailureReason = "git_verify_failed"
		run.FailureOutput = detail
		run.WorktreeCleaned = true
		run.FinishedAt = m.store.NowMs()
		run, _ = m.store.UpdateLandingRun(ctx, run)
		m.emitLandingEvent(ctx, "landing.failed", run, map[string]any{
			"reason":     run.FailureReason,
			"detail":     detail,
			"violations": verRes.Violations,
		})
		return LandResult{
			Run:         viewFromRun(run),
			Landed:      false,
			NeedsRework: true,
			Reason:      "git_verify_failed",
			Detail:      detail,
		}, nil
	}

	if err := m.keepUncommitted(ctx, run, in.Actor); err != nil {
		res, rErr := m.failRunError(ctx, run, "preserve_failed", err)
		res.NeedsRework = errors.Is(err, workspacemode.ErrDeliverableTampered)
		return res, rErr
	}

	return m.executeLandingLocked(ctx, run, cfg, verRes.Record)
}

// keepUncommitted saves what the attempt handed in and did not commit: once it is accepted its worktree is removed.
func (m *Manager) keepUncommitted(ctx context.Context, run store.LandingRun, actor string) error {
	if m.worktrees == nil {
		return nil
	}
	keep := workspacemode.NewManager(workspacemode.Dependencies{Store: m.store, WS: m.worktrees.Client()})
	_, err := keep.PreserveDeliverables(ctx, run.IterationID, run.TaskID, run.AttemptNo, actor)
	if errors.Is(err, domain.ErrNotFound) { // not a worktree an agent was given to work in
		return nil
	}
	return err
}

func (m *Manager) executeLandingLocked(
	ctx context.Context,
	run store.LandingRun,
	cfg Config,
	rec gitrecord.Record,
) (LandResult, error) {
	opened, err := m.ws.Open(ctx, gatewayplugin.WorkspaceOpenParams{
		Host:    run.Host,
		Root:    run.RepoRoot,
		GrantID: run.GrantID,
	})
	if err != nil {
		return m.failRunError(ctx, run, "workspace_open_failed", err)
	}
	defer func() {
		_, _ = m.ws.Close(ctx, gatewayplugin.WorkspaceCloseParams{
			WorkspaceRef: opened.WorkspaceRef,
			Host:         opened.Host,
		})
	}()

	maxRetries := cfg.MaxCASRetries
	if maxRetries <= 0 {
		maxRetries = 3
	}
	fullRef := "refs/heads/" + run.TargetRef

	var activeHold *store.LandingFallbackHold
	if h, ok, herr := m.store.GetActiveLandingFallbackHold(ctx, run.IterationID); herr == nil && ok && h.TargetRef == run.TargetRef {
		activeHold = &h
	}

	for attempt := 0; attempt <= maxRetries; attempt++ {
		run.CASAttempts = attempt + 1
		baseTarget, err := m.resolveRefCommit(ctx, opened, fullRef, run.GrantID)
		if err != nil {
			return m.failRunError(ctx, run, "target_ref_resolve_failed", err)
		}
		run.BaseTargetCommit = baseTarget

		// Crash/idempotency guard: if task's commit is already an ancestor of targetRef
		// (and differs from baseCommit, meaning it was already merged), do not duplicate.
		if rec.HeadCommit != "" && rec.HeadCommit != rec.BaseCommit {
			if isAnc, aerr := m.isAncestor(ctx, opened, rec.HeadCommit, baseTarget, run.GrantID); aerr == nil && isAnc {
				run.LandedCommit = baseTarget
				run.WorktreeCleaned = true
				return m.finishAfterLanded(ctx, opened, run, cfg)
			}
		}

		mergeRel := fmt.Sprintf("%s%s-r%d", mergeWorktreePrefix, run.ID, attempt+1)
		run.MergeWorktreeRel = mergeRel
		run.WorktreeCleaned = false
		run.State = store.LandingStateMerging
		run, err = m.store.UpdateLandingRun(ctx, run)
		if err != nil {
			return LandResult{}, err
		}

		// Create isolated detached merge worktree at current targetRef commit.
		addRes, err := m.ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
			WorkspaceRef: opened.WorkspaceRef,
			Host:         opened.Host,
			GrantID:      run.GrantID,
			Args:         []string{"worktree", "add", "--detach", mergeRel, baseTarget},
		})
		if err != nil || addRes.ExitCode == nil || *addRes.ExitCode != 0 {
			m.cleanupMergeWorktree(ctx, opened, mergeRel, run.GrantID)
			run.WorktreeCleaned = true
			if err != nil {
				return m.failRunError(ctx, run, "merge_worktree_add_failed", err)
			}
			return m.failRunError(ctx, run, "merge_worktree_add_failed", errors.New(strings.TrimSpace(addRes.Stderr)))
		}

		// Merge task's commit inside the isolated merge worktree (never touching user's checkout).
		if activeHold != nil && activeHold.FallbackBranch != "" {
			fbTip, fberr := m.resolveRefCommit(ctx, opened, "refs/heads/"+activeHold.FallbackBranch, run.GrantID)
			if fberr != nil && !errors.Is(fberr, errRefGone) {
				m.cleanupMergeWorktree(ctx, opened, mergeRel, run.GrantID)
				run.WorktreeCleaned = true
				return m.failRunError(ctx, run, "fallback_ref_unreadable", fberr)
			}
			if fberr == nil && fbTip != "" {
				fbInTarget, _ := m.isAncestor(ctx, opened, fbTip, baseTarget, run.GrantID)
				fbInTask, _ := m.isAncestor(ctx, opened, fbTip, run.TaskHeadCommit, run.GrantID)
				if !fbInTarget && !fbInTask {
					fbMsg := fmt.Sprintf("Merge fallback branch %s into %s", activeHold.FallbackBranch, run.TargetRef)
					fbRes, fbErr := m.ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
						WorkspaceRef: opened.WorkspaceRef,
						Host:         opened.Host,
						Cwd:          mergeRel,
						GrantID:      run.GrantID,
						Args:         []string{"merge", "--no-ff", "--no-edit", "-m", fbMsg, fbTip},
					})
					if fbErr != nil {
						m.cleanupMergeWorktree(ctx, opened, mergeRel, run.GrantID)
						run.WorktreeCleaned = true
						return m.failRunError(ctx, run, "git_merge_rpc_error", fbErr)
					}
					if fbRes.ExitCode == nil || *fbRes.ExitCode != 0 {
						conflicts := m.listConflictedFiles(ctx, opened, mergeRel, run.GrantID)
						m.cleanupMergeWorktree(ctx, opened, mergeRel, run.GrantID)
						run.WorktreeCleaned = true
						return m.failRunConflict(ctx, run, conflicts, trimOutput(fbRes.Stdout+"\n"+fbRes.Stderr))
					}
				}
			}
		}
		mergeMsg := fmt.Sprintf("Merge task %s (attempt %d) into %s", run.TaskID, run.AttemptNo, run.TargetRef)
		mergeRes, mergeErr := m.ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
			WorkspaceRef: opened.WorkspaceRef,
			Host:         opened.Host,
			Cwd:          mergeRel,
			GrantID:      run.GrantID,
			Args:         []string{"merge", "--no-ff", "--no-edit", "-m", mergeMsg, run.TaskHeadCommit},
		})
		if mergeErr != nil {
			m.cleanupMergeWorktree(ctx, opened, mergeRel, run.GrantID)
			run.WorktreeCleaned = true
			return m.failRunError(ctx, run, "git_merge_rpc_error", mergeErr)
		}
		if mergeRes.ExitCode == nil || *mergeRes.ExitCode != 0 {
			conflicts := m.listConflictedFiles(ctx, opened, mergeRel, run.GrantID)
			m.cleanupMergeWorktree(ctx, opened, mergeRel, run.GrantID)
			run.WorktreeCleaned = true
			return m.failRunConflict(ctx, run, conflicts, trimOutput(mergeRes.Stdout+"\n"+mergeRes.Stderr))
		}

		// Record the merged commit SHA before running checks.
		mergedSHA, err := m.resolveHeadInDir(ctx, opened, mergeRel, run.GrantID)
		if err != nil {
			m.cleanupMergeWorktree(ctx, opened, mergeRel, run.GrantID)
			run.WorktreeCleaned = true
			return m.failRunError(ctx, run, "resolve_merged_head_failed", err)
		}
		run.MergedCommit = mergedSHA
		run.State = store.LandingStateChecking
		run, err = m.store.UpdateLandingRun(ctx, run)
		if err != nil {
			m.cleanupMergeWorktree(ctx, opened, mergeRel, run.GrantID)
			return LandResult{}, err
		}

		// Run human-approved prepare + check commands inside the merge worktree.
		if failedCmd, failedOut, needsRework, retryable, reason := m.runPreMergeCommands(ctx, opened, mergeRel, run.GrantID, cfg); reason != "" {
			m.cleanupMergeWorktree(ctx, opened, mergeRel, run.GrantID)
			run.WorktreeCleaned = true
			return m.failRunCheck(ctx, run, failedCmd, failedOut, needsRework, retryable, reason)
		}

		// F5: Check whether targetBranch is checked out in any worktree (including repo root).
		wt, wtErr := m.findTargetBranchCheckout(ctx, opened, run.TargetRef, run.GrantID)
		if wtErr != nil {
			m.cleanupMergeWorktree(ctx, opened, mergeRel, run.GrantID)
			run.WorktreeCleaned = true
			return m.failRunError(ctx, run, "worktree_list_failed", wtErr)
		}

		if !wt.Found {
			// Target branch is not checked out anywhere: advance ref via CAS update-ref as before.
			run.State = store.LandingStateAdvancing
			run, err = m.store.UpdateLandingRun(ctx, run)
			if err != nil {
				m.cleanupMergeWorktree(ctx, opened, mergeRel, run.GrantID)
				return LandResult{}, err
			}
			if m.beforeAdvance != nil {
				if hookErr := m.beforeAdvance(ctx, run); hookErr != nil {
					m.cleanupMergeWorktree(ctx, opened, mergeRel, run.GrantID)
					run.WorktreeCleaned = true
					return m.failRunError(ctx, run, "before_advance_hook_error", hookErr)
				}
			}

			updRes, updErr := m.ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
				WorkspaceRef: opened.WorkspaceRef,
				Host:         opened.Host,
				GrantID:      run.GrantID,
				Args:         []string{"update-ref", fullRef, mergedSHA, baseTarget},
			})
			m.cleanupMergeWorktree(ctx, opened, mergeRel, run.GrantID)
			run.WorktreeCleaned = true

			if updErr != nil {
				return m.failRunError(ctx, run, "git_update_ref_rpc_error", updErr)
			}
			if updRes.ExitCode != nil && *updRes.ExitCode == 0 {
				if activeHold != nil {
					m.cleanupFallbackBranchAfterMerge(ctx, opened, run.IterationID, activeHold.FallbackBranch, mergedSHA, run.GrantID)
				}
				run.LandedCommit = mergedSHA
				run.State = store.LandingStatePostRunning
				run, err = m.store.UpdateLandingRun(ctx, run)
				if err != nil {
					return LandResult{}, err
				}
				return m.finishAfterLanded(ctx, opened, run, cfg)
			}

			latestTarget, _ := m.resolveRefCommit(ctx, opened, fullRef, run.GrantID)
			if latestTarget != "" && latestTarget != baseTarget && attempt < maxRetries {
				continue
			}
			out := trimOutput(updRes.Stderr + "\n" + updRes.Stdout)
			run.State = store.LandingStateFailedCAS
			run.FailureReason = "cas_race_exhausted"
			run.FailureOutput = out
			run.FinishedAt = m.store.NowMs()
			run, _ = m.store.UpdateLandingRun(ctx, run)
			m.emitLandingEvent(ctx, "landing.failed", run, map[string]any{
				"reason":      run.FailureReason,
				"casAttempts": run.CASAttempts,
				"output":      out,
			})
			return LandResult{
				Run:         viewFromRun(run),
				Landed:      false,
				NeedsRework: false,
				Retryable:   true,
				Reason:      run.FailureReason,
				Detail:      fmt.Sprintf("target branch %s moved concurrently (%d attempts): %s", run.TargetRef, run.CASAttempts, out),
			}, nil
		}

		// Target branch IS checked out in wt: inspect before updating.
		insp, inspErr := m.inspectCheckoutForMerge(ctx, opened, wt, baseTarget, mergedSHA, run.GrantID)
		if inspErr != nil {
			m.cleanupMergeWorktree(ctx, opened, mergeRel, run.GrantID)
			run.WorktreeCleaned = true
			return m.failRunError(ctx, run, "checkout_inspect_failed", inspErr)
		}
		if !insp.CanFastForward {
			m.cleanupMergeWorktree(ctx, opened, mergeRel, run.GrantID)
			run.WorktreeCleaned = true
			return m.landOnFallbackBranchLocked(ctx, opened, run, cfg, insp, mergedSHA, activeHold)
		}

		// Persist checkout attempt + advancing state before fast-forwarding the checked-out worktree.
		_ = m.store.UpsertLandingCheckoutAttempt(ctx, store.LandingCheckoutAttempt{
			RunID:        run.ID,
			IterationID:  run.IterationID,
			CheckoutDir:  insp.CheckoutRel,
			TargetRef:    run.TargetRef,
			BaseCommit:   baseTarget,
			MergedCommit: mergedSHA,
		})
		run.State = store.LandingStateAdvancing
		run, err = m.store.UpdateLandingRun(ctx, run)
		if err != nil {
			m.cleanupMergeWorktree(ctx, opened, mergeRel, run.GrantID)
			return LandResult{}, err
		}
		if m.beforeAdvance != nil {
			if hookErr := m.beforeAdvance(ctx, run); hookErr != nil {
				m.cleanupMergeWorktree(ctx, opened, mergeRel, run.GrantID)
				run.WorktreeCleaned = true
				return m.failRunError(ctx, run, "before_advance_hook_error", hookErr)
			}
		}

		ffRes, ffErr := m.fastForward(ctx, opened, store.CheckoutUndo{
			RepoKey: run.RepoKey, MergedCommit: mergedSHA, IterationID: run.IterationID,
			Host: run.Host, RepoRoot: run.RepoRoot, CheckoutDir: insp.CheckoutRel,
		}, run.TargetRef, run.GrantID)
		m.cleanupMergeWorktree(ctx, opened, mergeRel, run.GrantID)
		run.WorktreeCleaned = true

		if ffErr == nil && ffRes.ExitCode != nil && *ffRes.ExitCode == 0 {
			if activeHold != nil {
				m.cleanupFallbackBranchAfterMerge(ctx, opened, run.IterationID, activeHold.FallbackBranch, mergedSHA, run.GrantID)
			}
			run.LandedCommit = mergedSHA
			run.State = store.LandingStatePostRunning
			run, err = m.store.UpdateLandingRun(ctx, run)
			if err != nil {
				return LandResult{}, err
			}
			return m.finishAfterLanded(ctx, opened, run, cfg)
		}

		// Another git at work in the checkout for a moment, or nobody knows: there is nothing for a person to clear.
		if errors.Is(ffErr, errCheckoutBusy) {
			return m.failRunError(ctx, run, "checkout_busy", ffErr)
		}
		if ffErr != nil && !isPermissionDeniedErr(ffErr) {
			return m.failRunError(ctx, run, "git_merge_rpc_error", ffErr)
		}

		// Check whether targetRef moved concurrently (human committed on targetBranch): retry from latest.
		latestTarget, _ := m.resolveRefCommit(ctx, opened, fullRef, run.GrantID)
		if latestTarget != "" && latestTarget != baseTarget && attempt < maxRetries {
			continue
		}

		// TOCTOU block (overlap/operation started between check and merge --ff-only, or ff denied):
		// never touch user's files; fall back to separate iteration branch.
		reInsp, _ := m.inspectCheckoutForMerge(ctx, opened, wt, baseTarget, mergedSHA, run.GrantID)
		if reInsp.CanFastForward {
			reInsp = classifyCheckoutFFFailure(wt, baseTarget, latestTarget, ffErr, ffRes.Stderr, ffRes.Stdout)
		}
		return m.landOnFallbackBranchLocked(ctx, opened, run, cfg, reInsp, mergedSHA, activeHold)
	}

	return LandResult{}, fmt.Errorf("landing: unexpected CAS loop exit")
}

func (m *Manager) finishAfterLanded(
	ctx context.Context,
	opened gatewayplugin.WorkspaceOpenResult,
	run store.LandingRun,
	cfg Config,
) (LandResult, error) {
	// Run human-approved post-merge commands. Failures are recorded, NEVER rolled back. Each is written down before it
	// runs: after a crash the ones that ran are not run again, and of the one that was running nobody knows the end.
	var postResults []CommandResult
	_ = json.Unmarshal([]byte(run.PostResultsJSON), &postResults)
	savePost := func() error {
		postJSON, _ := json.Marshal(postResults)
		run.PostResultsJSON = string(postJSON)
		saved, err := m.store.UpdateLandingRun(ctx, run)
		if err == nil {
			run = saved
		}
		return err
	}
	if n := len(postResults); n > 0 && postResults[n-1].Status == postStarted {
		postResults[n-1].Status = "error"
		postResults[n-1].Error = "interrupted by a restart; not run again"
		m.emitLandingEvent(ctx, "landing.post_failed", run, map[string]any{
			"command": postResults[n-1].Command, "error": postResults[n-1].Error,
		})
	}
	ran := len(postResults)
	for _, cmd := range cfg.PostCommands {
		if cmd = strings.TrimSpace(cmd); cmd == "" {
			continue
		}
		if ran > 0 {
			ran--
			continue
		}
		postResults = append(postResults, CommandResult{Kind: "post", Command: cmd, Status: postStarted})
		if err := savePost(); err != nil {
			return LandResult{}, err
		}
		receipt, err := m.ws.Exec(ctx, gatewayplugin.WorkspaceExecParams{
			WorkspaceRef: opened.WorkspaceRef,
			Host:         opened.Host,
			Cwd:          ".",
			Kind:         gatewayplugin.WorkspaceExecPost,
			Command:      cmd,
			GrantID:      run.GrantID,
		})
		if ctx.Err() != nil {
			return LandResult{}, ctx.Err()
		}
		cr := CommandResult{Kind: "post", Command: cmd}
		if err != nil {
			cr.Status = "error"
			cr.Error = err.Error()
		} else {
			cr.Status = string(receipt.Status)
			cr.ExitCode = receipt.ExitCode
			cr.TimedOut = receipt.TimedOut
			cr.Tail = trimOutput(receipt.Tail)
			if receipt.TimedOut {
				cr.Error = "command timed out"
			} else if receipt.ExitCode == nil || *receipt.ExitCode != 0 {
				cr.Error = fmt.Sprintf("exit code %v", exitCodeVal(receipt.ExitCode))
			}
		}
		postResults[len(postResults)-1] = cr
		if err := savePost(); err != nil {
			return LandResult{}, err
		}
		if cr.Error != "" {
			m.emitLandingEvent(ctx, "landing.post_failed", run, map[string]any{
				"command": cmd,
				"error":   cr.Error,
				"tail":    cr.Tail,
			})
		}
	}

	// Optional push to remote: NEVER done unless human explicitly approved PushEnabled.
	if cfg.PushEnabled && !run.PushAttempted {
		remote := firstNonEmpty(cfg.PushRemote, "origin")
		refspec := fmt.Sprintf("refs/heads/%s:refs/heads/%s", run.TargetRef, run.TargetRef)
		run.PushAttempted = true
		if err := savePost(); err != nil {
			return LandResult{}, err
		}
		pushRes, pushErr := m.ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
			WorkspaceRef: opened.WorkspaceRef,
			Host:         opened.Host,
			GrantID:      run.GrantID,
			Args:         []string{"push", remote, refspec},
		})
		if pushErr != nil {
			run.PushSucceeded = false
			run.PushError = pushErr.Error()
		} else if pushRes.ExitCode == nil || *pushRes.ExitCode != 0 {
			run.PushSucceeded = false
			run.PushError = trimOutput(pushRes.Stderr + "\n" + pushRes.Stdout)
		} else {
			run.PushSucceeded = true
		}
		if !run.PushSucceeded {
			m.emitLandingEvent(ctx, "landing.push_failed", run, map[string]any{
				"remote": remote,
				"branch": run.TargetRef,
				"error":  run.PushError,
			})
		}
	}

	run.State = store.LandingStateLanded
	run.FinishedAt = m.store.NowMs()
	var err error
	run, err = m.store.UpdateLandingRun(ctx, run)
	if err != nil {
		return LandResult{}, err
	}

	m.emitLandingEvent(ctx, "landing.succeeded", run, map[string]any{
		"targetRef":     run.TargetRef,
		"landedCommit":  run.LandedCommit,
		"pushAttempted": run.PushAttempted,
		"pushSucceeded": run.PushSucceeded,
	})

	if m.onLanded != nil {
		m.onLanded(ctx, run)
	}

	if !m.reclaimLater {
		m.reclaimAttempt(ctx, run.IterationID, run.TaskID, run.AttemptNo, cfg)
	}

	return LandResult{
		Run:    viewFromRun(run),
		Landed: true,
		Detail: fmt.Sprintf("landed %s onto %s", shortSHA(run.LandedCommit), run.TargetRef),
	}, nil
}

// reclaimAttempt removes, as far as it can, the worktree an attempt worked in, unless the iteration keeps them.
func (m *Manager) reclaimAttempt(ctx context.Context, iterationID, taskID string, attemptNo int, cfg Config) {
	if m.worktrees == nil || cfg.ReclaimTaskWorktree != nil && !*cfg.ReclaimTaskWorktree {
		return
	}
	if wt, err := m.store.GetWorktreeForAttemptOrLatest(ctx, iterationID, taskID, attemptNo); err == nil {
		attemptNo = wt.AttemptNo
	}
	_, _ = m.worktrees.Reclaim(ctx, worktree.ReclaimInput{IterationID: iterationID, TaskID: taskID, AttemptNo: attemptNo})
}

// LandAndReclaim is for a landing that is asked for by itself: no acceptance follows after which the worktree would go.
func (m *Manager) LandAndReclaim(ctx context.Context, in LandInput) (LandResult, error) {
	res, err := m.Land(ctx, in)
	if err != nil || !res.Landed || !m.reclaimLater {
		return res, err
	}
	if cfg, cErr := m.resolveEffectiveConfig(ctx, in.IterationID, in.TaskID, res.Run.AttemptNo, in.GrantID); cErr == nil {
		m.reclaimAttempt(ctx, in.IterationID, in.TaskID, res.Run.AttemptNo, cfg)
	}
	return res, nil
}

// ReclaimLanded removes the worktrees of tasks that are landed and accepted, whenever that was.
func (m *Manager) ReclaimLanded(ctx context.Context) error {
	if m.worktrees == nil {
		return nil
	}
	list, err := m.store.ListReclaimableWorktrees(ctx)
	if err != nil {
		return err
	}
	var errs []error
	for _, wt := range list {
		if _, err := m.worktrees.Reclaim(ctx, worktree.ReclaimInput{IterationID: wt.IterationID, TaskID: wt.TaskID, AttemptNo: wt.AttemptNo}); err != nil {
			errs = append(errs, fmt.Errorf("worktree %s: %w", wt.WorktreeRel, err))
		}
	}
	return errors.Join(errs...)
}

// Recover reconciles any landing runs interrupted by a gateway/plugin crash:
// cleans leftover merge worktrees, confirms whether the commit already reached targetRef
// (avoiding duplicate landings), and closes out half-states.
func (m *Manager) Recover(ctx context.Context) (RecoverReport, error) {
	return m.RecoverIteration(ctx, "")
}

// RecoverIteration reconciles interrupted landing runs for a single iteration
// (or all iterations when iterationID is empty).
func (m *Manager) RecoverIteration(ctx context.Context, iterationID string) (RecoverReport, error) {
	var report RecoverReport
	if m.ws == nil {
		return report, nil
	}
	if err := m.undoLeft(ctx, iterationID); err != nil {
		report.Errors = append(report.Errors, err.Error())
	}
	runs, err := m.store.ListIncompleteLandingRuns(ctx)
	if err != nil {
		return report, err
	}
	for _, run := range runs {
		if iterationID != "" && run.IterationID != iterationID {
			continue
		}
		m.recoverOne(ctx, run, &report)
	}
	return report, nil
}

// CleanupIterationMergeWorktrees waits for any in-flight landing on the iteration's repo
// and removes any uncleaned temporary merge worktrees before lifecycle revokes the scope grant.
func (m *Manager) CleanupIterationMergeWorktrees(ctx context.Context, iterationID string) int {
	iterID := strings.TrimSpace(iterationID)
	if iterID == "" || m.ws == nil {
		return 0
	}
	_ = m.undoLeft(ctx, iterID)
	runs, err := m.store.ListLandingRuns(ctx, iterID, "", 200)
	if err != nil || len(runs) == 0 {
		return 0
	}
	cleaned := 0
	seenRepos := make(map[string]struct{})
	for _, run := range runs {
		if run.RepoKey != "" {
			if _, ok := seenRepos[run.RepoKey]; !ok {
				seenRepos[run.RepoKey] = struct{}{}
				unlock := m.lockRepo(run.RepoKey)
				cleaned += m.cleanupIterationRunsLocked(ctx, iterID, run.RepoKey)
				unlock()
			}
		}
	}
	return cleaned
}

func (m *Manager) cleanupIterationRunsLocked(ctx context.Context, iterID, repoKey string) int {
	runs, err := m.store.ListLandingRuns(ctx, iterID, "", 200)
	if err != nil {
		return 0
	}
	cleaned := 0
	for _, run := range runs {
		if run.RepoKey != repoKey || run.MergeWorktreeRel == "" || run.WorktreeCleaned {
			continue
		}
		opened, err := m.ws.Open(ctx, gatewayplugin.WorkspaceOpenParams{
			Host:    run.Host,
			Root:    run.RepoRoot,
			GrantID: run.GrantID,
		})
		if err != nil {
			continue
		}
		m.cleanupMergeWorktree(ctx, opened, run.MergeWorktreeRel, run.GrantID)
		_, _ = m.ws.Close(ctx, gatewayplugin.WorkspaceCloseParams{
			WorkspaceRef: opened.WorkspaceRef,
			Host:         opened.Host,
		})
		run.WorktreeCleaned = true
		_, _ = m.store.UpdateLandingRun(ctx, run)
		cleaned++
	}
	return cleaned
}

// recoverOne waits its turn in the repository's queue and then reads the run again: it may be one that is landing right
// now in this very process, and was finished by the time the queue came to this.
func (m *Manager) recoverOne(ctx context.Context, run store.LandingRun, report *RecoverReport) {
	defer m.lockRepo(run.RepoKey)()
	run, err := m.store.GetLandingRun(ctx, run.ID)
	if err != nil {
		report.Errors = append(report.Errors, err.Error())
		return
	}
	if run.State.IsTerminal() && (run.MergeWorktreeRel == "" || run.WorktreeCleaned) {
		return
	}
	report.Checked++
	m.recoverOneLocked(ctx, run, report)
}

func (m *Manager) recoverOneLocked(ctx context.Context, run store.LandingRun, report *RecoverReport) {
	opened, err := m.ws.Open(ctx, gatewayplugin.WorkspaceOpenParams{
		Host:    run.Host,
		Root:    run.RepoRoot,
		GrantID: run.GrantID,
	})
	if err != nil {
		report.Errors = append(report.Errors, fmt.Sprintf("%s: open workspace: %v", run.ID, err))
		return
	}
	defer func() {
		_, _ = m.ws.Close(ctx, gatewayplugin.WorkspaceCloseParams{
			WorkspaceRef: opened.WorkspaceRef,
			Host:         opened.Host,
		})
	}()

	if run.MergeWorktreeRel != "" && !run.WorktreeCleaned {
		m.cleanupMergeWorktree(ctx, opened, run.MergeWorktreeRel, run.GrantID)
		run.WorktreeCleaned = true
		report.CleanedWorktrees++
	}

	if run.State.IsTerminal() {
		_, _ = m.store.UpdateLandingRun(ctx, run)
		return
	}

	fullRef := "refs/heads/" + run.TargetRef
	checkoutAttempt, hasAttempt, _ := m.store.GetLandingCheckoutAttempt(ctx, run.ID)
	landedOnFallback := false
	if hasAttempt && checkoutAttempt.FallbackBranch != "" {
		fullRef = "refs/heads/" + checkoutAttempt.FallbackBranch
		landedOnFallback = true
	}
	currentTarget, err := m.resolveRefCommit(ctx, opened, fullRef, run.GrantID)
	if err != nil {
		report.Errors = append(report.Errors, fmt.Sprintf("%s: resolve %s: %v", run.ID, fullRef, err))
		return
	}

	// Determine whether the merge commit actually reached targetRef before the crash.
	landed := false
	checkCommit := run.MergedCommit
	if hasAttempt && checkoutAttempt.MergedCommit != "" {
		checkCommit = checkoutAttempt.MergedCommit
	}
	if checkCommit != "" {
		if currentTarget == checkCommit {
			landed = true
		} else if isAnc, aerr := m.isAncestor(ctx, opened, checkCommit, currentTarget, run.GrantID); aerr == nil && isAnc {
			landed = true
		}
	}
	if !landed && run.State == store.LandingStatePostRunning && run.LandedCommit != "" {
		landed = true
	}

	if landed {
		if run.LandedCommit == "" {
			run.LandedCommit = firstNonEmpty(checkCommit, currentTarget)
		}
		cfg, _ := m.resolveEffectiveConfig(ctx, run.IterationID, run.TaskID, run.AttemptNo, run.GrantID)
		if landedOnFallback {
			cfg.PushEnabled = false
		} else if hold, ok, _ := m.store.GetActiveLandingFallbackHold(ctx, run.IterationID); ok && hold.TargetRef == run.TargetRef {
			if hold.FallbackCommit != "" {
				if isAnc, aerr := m.isAncestor(ctx, opened, hold.FallbackCommit, currentTarget, run.GrantID); aerr == nil && isAnc {
					m.cleanupFallbackBranchAfterMerge(ctx, opened, run.IterationID, hold.FallbackBranch, currentTarget, run.GrantID)
				}
			}
		}
		if _, ferr := m.finishAfterLanded(ctx, opened, run, cfg); ferr != nil {
			report.Errors = append(report.Errors, fmt.Sprintf("%s: finish after recovery: %v", run.ID, ferr))
			return
		}
		report.ConfirmedLanded++
		return
	}

	// Did not land before crash: mark failed cleanly with no half-state.
	run.State = store.LandingStateFailedError
	run.FailureReason = "interrupted_before_landing"
	run.FailureOutput = "landing interrupted by process restart before target branch advanced"
	run.FinishedAt = m.store.NowMs()
	if _, uerr := m.store.UpdateLandingRun(ctx, run); uerr != nil {
		report.Errors = append(report.Errors, fmt.Sprintf("%s: mark failed: %v", run.ID, uerr))
		return
	}
	m.emitLandingEvent(ctx, "landing.failed", run, map[string]any{
		"reason": run.FailureReason,
		"output": run.FailureOutput,
	})
	report.MarkedFailed++
}

func (m *Manager) runPreMergeCommands(
	ctx context.Context,
	opened gatewayplugin.WorkspaceOpenResult,
	mergeRel string,
	grantID string,
	cfg Config,
) (failedCmd, failedOut string, needsRework, retryable bool, reason string) {
	type step struct {
		kind gatewayplugin.WorkspaceExecKind
		cmd  string
	}
	var steps []step
	for _, c := range cfg.PrepareCommands {
		if t := strings.TrimSpace(c); t != "" {
			steps = append(steps, step{kind: gatewayplugin.WorkspaceExecPrepare, cmd: t})
		}
	}
	for _, c := range cfg.CheckCommands {
		if t := strings.TrimSpace(c); t != "" {
			steps = append(steps, step{kind: gatewayplugin.WorkspaceExecCheck, cmd: t})
		}
	}
	for _, st := range steps {
		receipt, err := m.ws.Exec(ctx, gatewayplugin.WorkspaceExecParams{
			WorkspaceRef: opened.WorkspaceRef,
			Host:         opened.Host,
			Cwd:          mergeRel,
			Kind:         st.kind,
			Command:      st.cmd,
			GrantID:      grantID,
		})
		if err != nil {
			cls := classifyErr(err)
			if cls.SafeToRetry || cls.MustReconcile {
				return st.cmd, err.Error(), false, true, "check_exec_transient_error"
			}
			return st.cmd, err.Error(), false, false, "check_exec_denied"
		}
		if receipt.TimedOut {
			return st.cmd, trimOutput(receipt.Tail + "\n(command timed out)"), true, false, "check_timed_out"
		}
		if receipt.ExitCode == nil || *receipt.ExitCode != 0 {
			out := trimOutput(receipt.Tail)
			if out == "" {
				out = fmt.Sprintf("exit code %v", exitCodeVal(receipt.ExitCode))
			}
			return st.cmd, out, true, false, "check_failed"
		}
	}
	return "", "", false, false, ""
}

func (m *Manager) failRunConflict(ctx context.Context, run store.LandingRun, conflicts []string, output string) (LandResult, error) {
	if len(conflicts) == 0 {
		// Git did not get as far as merging (no identity to commit with, a full disk): nothing the worker could rework.
		return m.failRunError(ctx, run, "merge_failed", errors.New("git merge failed: "+output))
	}
	conflictsJSON, _ := json.Marshal(nonNilSlice(conflicts))
	run.State = store.LandingStateFailedConflict
	run.ConflictFilesJSON = string(conflictsJSON)
	run.FailureReason = "merge_conflict"
	run.FailureOutput = output
	run.FinishedAt = m.store.NowMs()
	run, _ = m.store.UpdateLandingRun(ctx, run)
	detail := fmt.Sprintf("merge conflict in %s", strings.Join(conflicts, ", "))
	m.emitLandingEvent(ctx, "landing.failed", run, map[string]any{
		"reason":        "merge_conflict",
		"conflictFiles": conflicts,
		"output":        output,
	})
	return LandResult{
		Run:         viewFromRun(run),
		Landed:      false,
		NeedsRework: true,
		Reason:      "merge_conflict",
		Detail:      detail,
	}, nil
}

func (m *Manager) failRunCheck(
	ctx context.Context,
	run store.LandingRun,
	failedCmd, failedOut string,
	needsRework, retryable bool,
	reason string,
) (LandResult, error) {
	run.State = store.LandingStateFailedCheck
	run.FailedCommand = failedCmd
	run.FailureReason = reason
	run.FailureOutput = failedOut
	run.FinishedAt = m.store.NowMs()
	run, _ = m.store.UpdateLandingRun(ctx, run)
	detail := fmt.Sprintf("pre-merge check failed (%s): %s", failedCmd, failedOut)
	m.emitLandingEvent(ctx, "landing.failed", run, map[string]any{
		"reason":  reason,
		"command": failedCmd,
		"output":  failedOut,
	})
	return LandResult{
		Run:         viewFromRun(run),
		Landed:      false,
		NeedsRework: needsRework,
		Retryable:   retryable,
		Reason:      reason,
		Detail:      detail,
	}, nil
}

func (m *Manager) failRunError(ctx context.Context, run store.LandingRun, reason string, err error) (LandResult, error) {
	cls := classifyErr(err)
	retryable := cls.SafeToRetry || cls.MustReconcile
	run.State = store.LandingStateFailedError
	run.FailureReason = reason
	run.FailureOutput = err.Error()
	run.FinishedAt = m.store.NowMs()
	run, _ = m.store.UpdateLandingRun(ctx, run)
	m.emitLandingEvent(ctx, "landing.failed", run, map[string]any{
		"reason":    reason,
		"output":    err.Error(),
		"retryable": retryable,
	})
	return LandResult{
		Run:         viewFromRun(run),
		Landed:      false,
		NeedsRework: false,
		Retryable:   retryable,
		Reason:      reason,
		Detail:      err.Error(),
	}, nil
}

func (m *Manager) resolveEffectiveConfig(ctx context.Context, iterationID, taskID string, attemptNo int, overrideGrantID string) (Config, error) {
	var cfg Config
	if saved, err := m.store.GetLandingConfig(ctx, iterationID); err == nil {
		cfg = configFromStore(saved)
	} else if !errors.Is(err, domain.ErrNotFound) {
		return Config{}, err
	}
	cfg.IterationID = iterationID
	if strings.TrimSpace(overrideGrantID) != "" {
		cfg.GrantID = strings.TrimSpace(overrideGrantID)
	}
	if cfg.GrantID == "" || cfg.RepoRoot == "" || cfg.Host == "" {
		if dcfg, ok, err := m.store.GetDispatchConfig(ctx, iterationID); err == nil && ok {
			if cfg.GrantID == "" {
				cfg.GrantID = strings.TrimSpace(dcfg.GrantID)
			}
			if cfg.RepoRoot == "" {
				cfg.RepoRoot = strings.TrimSpace(dcfg.RepoRoot)
			}
			if cfg.Host == "" {
				cfg.Host = strings.TrimSpace(dcfg.Host)
			}
			if cfg.TargetRef == "" {
				cfg.TargetRef = normalizeBranchShort(dcfg.BaseRef)
			}
		}
	}
	if cfg.RepoRoot == "" || cfg.Host == "" || cfg.TargetRef == "" {
		if wt, err := m.store.GetWorktreeForAttemptOrLatest(ctx, iterationID, taskID, attemptNo); err == nil {
			if cfg.Host == "" {
				cfg.Host = wt.Host
			}
			if cfg.RepoRoot == "" {
				cfg.RepoRoot = wt.RepoRoot
			}
			if cfg.TargetRef == "" {
				cfg.TargetRef = normalizeBranchShort(wt.BaseRef)
			}
		}
	}
	// F5: If an active fallback hold exists, never let a task worktree's fallback BaseRef
	// shadow the real targetRef; always attempt to land back onto hold.TargetRef first.
	if hold, ok, err := m.store.GetActiveLandingFallbackHold(ctx, iterationID); err == nil && ok && hold.TargetRef != "" {
		if cfg.TargetRef == "" || cfg.TargetRef == hold.FallbackBranch {
			cfg.TargetRef = hold.TargetRef
		}
	}
	return cfg, nil
}

func (m *Manager) ensureGitRecord(ctx context.Context, iterationID, taskID string, attemptNo int, cfg Config) (gitrecord.Record, error) {
	rec, err := m.gitRec.Get(ctx, iterationID, taskID, attemptNo)
	if err == nil {
		return rec, nil
	}
	if !errors.Is(err, domain.ErrNotFound) {
		return gitrecord.Record{}, err
	}
	return m.gitRec.Capture(ctx, gitrecord.CaptureInput{
		IterationID: iterationID,
		TaskID:      taskID,
		AttemptNo:   attemptNo,
		Host:        cfg.Host,
		RepoRoot:    cfg.RepoRoot,
		TargetRef:   cfg.TargetRef,
		GrantID:     cfg.GrantID,
	})
}

func (m *Manager) resolveRepoDefaultBranch(ctx context.Context, host, repoRoot, grantID string) (string, error) {
	opened, err := m.ws.Open(ctx, gatewayplugin.WorkspaceOpenParams{
		Host:    host,
		Root:    repoRoot,
		GrantID: grantID,
	})
	if err != nil {
		return "", err
	}
	defer func() {
		_, _ = m.ws.Close(ctx, gatewayplugin.WorkspaceCloseParams{
			WorkspaceRef: opened.WorkspaceRef,
			Host:         opened.Host,
		})
	}()
	res, err := m.ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
		WorkspaceRef: opened.WorkspaceRef,
		Host:         opened.Host,
		GrantID:      grantID,
		Args:         []string{"symbolic-ref", "--short", "HEAD"},
	})
	if err != nil {
		return "", err
	}
	if res.ExitCode == nil || *res.ExitCode != 0 {
		return "", errors.New(strings.TrimSpace(res.Stderr))
	}
	return normalizeBranchShort(res.Stdout), nil
}

// errRefGone is git saying outright that a ref does not exist. Any other failure to read one says nothing about it.
var errRefGone = errors.New("no such ref")

func (m *Manager) resolveRefCommit(ctx context.Context, opened gatewayplugin.WorkspaceOpenResult, fullRef, grantID string) (string, error) {
	res, err := m.ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
		WorkspaceRef: opened.WorkspaceRef,
		Host:         opened.Host,
		GrantID:      grantID,
		Args:         []string{"rev-parse", "--verify", fullRef + "^{commit}"},
	})
	if err != nil {
		return "", err
	}
	if res.ExitCode == nil || *res.ExitCode != 0 {
		err := fmt.Errorf("rev-parse %s: %s", fullRef, strings.TrimSpace(res.Stderr))
		// rev-parse says the same of a ref it cannot read; this one warns.
		list, lErr := m.gitIn(ctx, opened, "", grantID, "for-each-ref", "--format=%(refname)", fullRef)
		switch {
		case lErr != nil || list.ExitCode == nil || *list.ExitCode != 0 || list.Stderr != "":
			return "", err
		case list.Stdout == "":
			return "", fmt.Errorf("%w: %w", errRefGone, err)
		}
		return "", fmt.Errorf("git could not read %s, which is there", fullRef)
	}
	return strings.TrimSpace(res.Stdout), nil
}

func (m *Manager) resolveHeadInDir(ctx context.Context, opened gatewayplugin.WorkspaceOpenResult, cwd, grantID string) (string, error) {
	res, err := m.ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
		WorkspaceRef: opened.WorkspaceRef,
		Host:         opened.Host,
		Cwd:          cwd,
		GrantID:      grantID,
		Args:         []string{"rev-parse", "--verify", "HEAD^{commit}"},
	})
	if err != nil {
		return "", err
	}
	if res.ExitCode == nil || *res.ExitCode != 0 {
		return "", fmt.Errorf("rev-parse HEAD: %s", strings.TrimSpace(res.Stderr))
	}
	return strings.TrimSpace(res.Stdout), nil
}

func (m *Manager) isAncestor(ctx context.Context, opened gatewayplugin.WorkspaceOpenResult, ancestor, descendant, grantID string) (bool, error) {
	res, err := m.ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
		WorkspaceRef: opened.WorkspaceRef,
		Host:         opened.Host,
		GrantID:      grantID,
		Args:         []string{"merge-base", "--is-ancestor", ancestor, descendant},
	})
	if err != nil {
		return false, err
	}
	return res.ExitCode != nil && *res.ExitCode == 0, nil
}

func (m *Manager) listConflictedFiles(ctx context.Context, opened gatewayplugin.WorkspaceOpenResult, cwd, grantID string) []string {
	res, err := m.ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
		WorkspaceRef: opened.WorkspaceRef,
		Host:         opened.Host,
		Cwd:          cwd,
		GrantID:      grantID,
		Args:         []string{"diff", "--name-only", "--diff-filter=U"},
	})
	if err != nil || res.ExitCode == nil || *res.ExitCode != 0 {
		return nil
	}
	var out []string
	for _, line := range strings.Split(res.Stdout, "\n") {
		if t := strings.TrimSpace(line); t != "" {
			out = append(out, t)
		}
	}
	return out
}

func (m *Manager) cleanupMergeWorktree(ctx context.Context, opened gatewayplugin.WorkspaceOpenResult, mergeRel, grantID string) {
	if !strings.HasPrefix(mergeRel, mergeWorktreePrefix) || strings.Contains(mergeRel, "..") {
		return
	}
	_, _ = m.ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
		WorkspaceRef: opened.WorkspaceRef,
		Host:         opened.Host,
		GrantID:      grantID,
		Args:         []string{"worktree", "remove", "--force", mergeRel},
	})
	_, _ = m.ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
		WorkspaceRef: opened.WorkspaceRef,
		Host:         opened.Host,
		GrantID:      grantID,
		Args:         []string{"worktree", "prune"},
	})
}

func (m *Manager) emitLandingEvent(ctx context.Context, kind string, run store.LandingRun, payload map[string]any) {
	if payload == nil {
		payload = map[string]any{}
	}
	payload["landingRunId"] = run.ID
	payload["state"] = run.State
	payload["targetRef"] = run.TargetRef
	raw, _ := json.Marshal(payload)
	_, _ = m.store.AppendEvent(ctx, domain.Event{
		EventID:     fmt.Sprintf("%s:%s:%s", kind, run.ID, randHex(4)),
		IterationID: run.IterationID,
		TaskID:      run.TaskID,
		AttemptNo:   run.AttemptNo,
		Kind:        kind,
		Actor:       "system:landing",
		PayloadJSON: string(raw),
	})
}

func configFromStore(s store.LandingConfig) Config {
	var prep, check, post []string
	_ = json.Unmarshal([]byte(s.PrepareCommandsJSON), &prep)
	_ = json.Unmarshal([]byte(s.CheckCommandsJSON), &check)
	_ = json.Unmarshal([]byte(s.PostCommandsJSON), &post)
	reclaim := s.ReclaimTaskWorktree
	return Config{
		IterationID:         s.IterationID,
		Host:                s.Host,
		RepoRoot:            s.RepoRoot,
		TargetRef:           s.TargetRef,
		GrantID:             s.GrantID,
		PrepareCommands:     prep,
		CheckCommands:       check,
		PostCommands:        post,
		PushEnabled:         s.PushEnabled,
		PushRemote:          s.PushRemote,
		MaxCASRetries:       s.MaxCASRetries,
		ReclaimTaskWorktree: &reclaim,
		UpdatedAt:           s.UpdatedAt,
	}
}

func viewFromRun(r store.LandingRun) RunView {
	var conflicts []string
	_ = json.Unmarshal([]byte(r.ConflictFilesJSON), &conflicts)
	var postResults []CommandResult
	_ = json.Unmarshal([]byte(r.PostResultsJSON), &postResults)
	return RunView{
		ID:               r.ID,
		IterationID:      r.IterationID,
		TaskID:           r.TaskID,
		AttemptNo:        r.AttemptNo,
		Host:             r.Host,
		RepoRoot:         r.RepoRoot,
		TargetRef:        r.TargetRef,
		GrantID:          r.GrantID,
		TaskBranch:       r.TaskBranch,
		TaskHeadCommit:   r.TaskHeadCommit,
		RecordVersion:    r.RecordVersion,
		BaseTargetCommit: r.BaseTargetCommit,
		MergedCommit:     r.MergedCommit,
		LandedCommit:     r.LandedCommit,
		MergeWorktreeRel: r.MergeWorktreeRel,
		State:            r.State,
		CASAttempts:      r.CASAttempts,
		ConflictFiles:    conflicts,
		FailedCommand:    r.FailedCommand,
		FailureOutput:    r.FailureOutput,
		FailureReason:    r.FailureReason,
		PostResults:      postResults,
		PushAttempted:    r.PushAttempted,
		PushSucceeded:    r.PushSucceeded,
		PushError:        r.PushError,
		WorktreeCleaned:  r.WorktreeCleaned,
		CreatedAt:        r.CreatedAt,
		UpdatedAt:        r.UpdatedAt,
		FinishedAt:       r.FinishedAt,
	}
}

func normalizeBranchShort(ref string) string {
	t := strings.TrimSpace(ref)
	return strings.TrimPrefix(t, "refs/heads/")
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if t := strings.TrimSpace(v); t != "" {
			return t
		}
	}
	return ""
}

func nonNilSlice(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}

func shortSHA(sha string) string {
	if len(sha) > 10 {
		return sha[:10]
	}
	return sha
}

func trimOutput(s string) string {
	t := strings.TrimSpace(s)
	const maxLen = 4096
	if len(t) > maxLen {
		return t[len(t)-maxLen:]
	}
	return t
}

func exitCodeVal(p *int) int {
	if p == nil {
		return -1
	}
	return *p
}

func newLandingRunID(iterID, taskID string, attemptNo int) string {
	return fmt.Sprintf("land_%s_%s_a%d_%s", sanitizeID(iterID), sanitizeID(taskID), attemptNo, randHex(4))
}

func sanitizeID(s string) string {
	var b strings.Builder
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		}
	}
	if b.Len() == 0 {
		return "x"
	}
	if b.Len() > 20 {
		return b.String()[:20]
	}
	return b.String()
}

func randHex(n int) string {
	buf := make([]byte, n)
	_, _ = rand.Read(buf)
	return hex.EncodeToString(buf)
}

func classifyErr(err error) recovery.Classification {
	return recovery.Classify(recovery.SignalFromError(err))
}
