package workspacemode

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"path"
	"path/filepath"
	"strings"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/workspaceclient"
	"github.com/noir017/fleetherd/plugins/iteration/internal/worktree"
)

// Manager unifies all three iteration workspace modes (shared_dir, isolated_dir, git_worktree)
// so dispatch, verification, and acceptance run through a single lifecycle.
type Manager struct {
	store    *store.Store
	ws       workspaceclient.Client
	worktree *worktree.Manager
	now      func() time.Time
}

// Dependencies configures Manager.
type Dependencies struct {
	Store    *store.Store
	WS       workspaceclient.Client
	Worktree *worktree.Manager
	Now      func() time.Time
}

func NewManager(deps Dependencies) *Manager {
	nowFn := deps.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	return &Manager{
		store:    deps.Store,
		ws:       deps.WS,
		worktree: deps.Worktree,
		now:      nowFn,
	}
}

func (m *Manager) newEvent(iterationID, taskID string, attemptNo int, kind, actor string, payload any) domain.Event {
	var buf [8]byte
	_, _ = rand.Read(buf[:])
	raw, _ := json.Marshal(payload)
	if strings.TrimSpace(actor) == "" {
		actor = "plugin:iteration"
	}
	return domain.Event{
		EventID:     "evt-ws-" + hex.EncodeToString(buf[:]),
		IterationID: iterationID,
		TaskID:      taskID,
		AttemptNo:   attemptNo,
		Kind:        kind,
		Actor:       actor,
		PayloadJSON: string(raw),
	}
}

// SetPolicy saves the iteration's workspace strategy.
// Enabling parallel execution on shared_dir requires a human actor and explicit conflict-risk acknowledgement.
func (m *Manager) SetPolicy(ctx context.Context, in SetPolicyInput) (store.WorkspacePolicy, error) {
	if strings.TrimSpace(in.IterationID) == "" || !in.Mode.Valid() {
		return store.WorkspacePolicy{}, fmt.Errorf("%w: iterationId and valid mode (shared_dir|isolated_dir|git_worktree) are required", ErrInvalidInput)
	}
	if _, err := m.store.GetIteration(ctx, in.IterationID); err != nil {
		return store.WorkspacePolicy{}, err
	}

	isolatedRootRel, err := validateManagedRootRel(in.IsolatedRootRel, store.DefaultIsolatedRootRel)
	if err != nil {
		return store.WorkspacePolicy{}, err
	}
	preservedRootRel, err := validateManagedRootRel(in.PreservedRootRel, store.DefaultPreservedRootRel)
	if err != nil {
		return store.WorkspacePolicy{}, err
	}

	allowParallel := in.AllowParallel
	riskAcked := in.AckConflictRisk
	notice := strings.TrimSpace(in.ConflictRiskNotice)

	switch in.Mode {
	case store.WorkspaceModeSharedDir:
		if allowParallel {
			if !isHumanActor(in.Actor) {
				return store.WorkspacePolicy{}, fmt.Errorf("%w: only a human may enable parallel execution on shared_dir", ErrHumanActorRequired)
			}
			if !riskAcked {
				return store.WorkspacePolicy{}, ErrParallelRiskNotAcked
			}
			if notice == "" {
				notice = DefaultConflictRiskNotice
			}
		} else {
			riskAcked = false
			if notice == "" {
				notice = DefaultSharedSerialNotice
			}
		}
	case store.WorkspaceModeIsolatedDir, store.WorkspaceModeGitWorktree:
		allowParallel = true
		riskAcked = false
	}

	saved, err := m.store.UpsertWorkspacePolicy(ctx, store.WorkspacePolicy{
		IterationID:        strings.TrimSpace(in.IterationID),
		Mode:               in.Mode,
		Host:               strings.TrimSpace(in.Host),
		BaseRoot:           strings.TrimSpace(in.BaseRoot),
		AllowParallel:      allowParallel,
		ParallelRiskAcked:  riskAcked,
		ConflictRiskNotice: notice,
		IsolatedRootRel:    isolatedRootRel,
		PreservedRootRel:   preservedRootRel,
		UpdatedBy:          strings.TrimSpace(in.Actor),
	})
	if err != nil {
		return store.WorkspacePolicy{}, err
	}

	_, _ = m.store.AppendEvent(ctx, m.newEvent(
		saved.IterationID, "", 0,
		"workspace.policy_updated", in.Actor,
		map[string]any{
			"mode":               saved.Mode,
			"host":               saved.Host,
			"baseRoot":           saved.BaseRoot,
			"allowParallel":      saved.AllowParallel,
			"parallelRiskAcked":  saved.ParallelRiskAcked,
			"conflictRiskNotice": saved.ConflictRiskNotice,
		},
	))
	return saved, nil
}

// GetPolicy returns the iteration's workspace policy, synthesizing defaults from dispatch config when unset.
func (m *Manager) GetPolicy(ctx context.Context, iterationID string) (store.WorkspacePolicy, error) {
	p, err := m.store.GetWorkspacePolicy(ctx, iterationID)
	if err == nil {
		return p, nil
	}
	if !errors.Is(err, domain.ErrNotFound) {
		return store.WorkspacePolicy{}, err
	}
	cfg, hasCfg, cfgErr := m.store.GetDispatchConfig(ctx, iterationID)
	if cfgErr != nil {
		return store.WorkspacePolicy{}, cfgErr
	}
	out := store.WorkspacePolicy{
		IterationID:        iterationID,
		Mode:               store.WorkspaceModeSharedDir,
		Host:               "local",
		AllowParallel:      false,
		ConflictRiskNotice: DefaultSharedSerialNotice,
		IsolatedRootRel:    store.DefaultIsolatedRootRel,
		PreservedRootRel:   store.DefaultPreservedRootRel,
	}
	if hasCfg {
		if strings.TrimSpace(cfg.Host) != "" {
			out.Host = strings.TrimSpace(cfg.Host)
		}
		if cfg.UseWorktree {
			out.Mode = store.WorkspaceModeGitWorktree
			out.AllowParallel = true
			out.BaseRoot = store.NormalizeWorkspaceRoot(firstNonEmpty(cfg.RepoRoot, cfg.Cwd))
		} else {
			out.BaseRoot = store.NormalizeWorkspaceRoot(cfg.Cwd)
		}
	}
	return out, nil
}

// Prepare allocates or binds the working directory for one task attempt according to the
// iteration's workspace policy (shared_dir, isolated_dir, or git_worktree).
func (m *Manager) Prepare(ctx context.Context, in PrepareInput) (*PrepareResult, error) {
	if strings.TrimSpace(in.IterationID) == "" || strings.TrimSpace(in.TaskID) == "" || in.AttemptNo <= 0 {
		return nil, fmt.Errorf("%w: iterationId, taskId, and positive attemptNo are required", ErrInvalidInput)
	}

	// Idempotent reuse on replay or post-restart reconciliation.
	if existing, err := m.store.GetTaskWorkspace(ctx, in.IterationID, in.TaskID, in.AttemptNo); err == nil {
		if existing.Status == store.TaskWorkspaceStatusActive || existing.Status == store.TaskWorkspaceStatusPreserved {
			worktreeRel := ""
			if existing.Mode == store.WorkspaceModeGitWorktree {
				worktreeRel = existing.WorkDirRel
			}
			return &PrepareResult{
				Workspace:    existing,
				Reused:       true,
				WorktreeRel:  worktreeRel,
				PromptNotice: existing.InPlaceNotice,
			}, nil
		}
	} else if !errors.Is(err, domain.ErrNotFound) {
		return nil, err
	}

	policy, hasPolicy := store.WorkspacePolicy{}, false
	if p, err := m.store.GetWorkspacePolicy(ctx, in.IterationID); err == nil {
		policy = p
		hasPolicy = true
	} else if !errors.Is(err, domain.ErrNotFound) {
		return nil, err
	}

	mode := store.WorkspaceModeSharedDir
	if hasPolicy {
		mode = policy.Mode
	} else if in.UseWorktree {
		mode = store.WorkspaceModeGitWorktree
	} else if wt, wtErr := m.store.GetWorktreeByAttempt(ctx, in.IterationID, in.TaskID, in.AttemptNo); wtErr == nil {
		mode = store.WorkspaceModeGitWorktree
		if strings.TrimSpace(in.RepoRoot) == "" && strings.TrimSpace(wt.RepoRoot) != "" {
			in.RepoRoot = wt.RepoRoot
		}
		if strings.TrimSpace(in.Host) == "" && strings.TrimSpace(wt.Host) != "" {
			in.Host = wt.Host
		}
	}

	host := firstNonEmpty(in.Host, policy.Host, "local")
	baseRoot := store.NormalizeWorkspaceRoot(firstNonEmpty(policy.BaseRoot, in.Cwd, in.RepoRoot))
	if mode == store.WorkspaceModeGitWorktree {
		baseRoot = store.NormalizeWorkspaceRoot(firstNonEmpty(in.RepoRoot, policy.BaseRoot, in.Cwd))
	}

	iterSeg, err := sanitizeSegment(in.IterationID)
	if err != nil {
		return nil, err
	}
	taskSeg, err := sanitizeSegment(in.TaskID)
	if err != nil {
		return nil, err
	}
	recID := fmt.Sprintf("ws_%s_%s_a%d", iterSeg, taskSeg, in.AttemptNo)

	switch mode {
	case store.WorkspaceModeSharedDir:
		return m.prepareSharedDir(ctx, recID, in, policy, host, baseRoot)
	case store.WorkspaceModeIsolatedDir:
		return m.prepareIsolatedDir(ctx, recID, in, policy, host, baseRoot, iterSeg, taskSeg)
	case store.WorkspaceModeGitWorktree:
		return m.prepareGitWorktree(ctx, recID, in, host, baseRoot)
	default:
		return nil, fmt.Errorf("%w: unsupported workspace mode %q", ErrInvalidInput, mode)
	}
}

func (m *Manager) prepareSharedDir(
	ctx context.Context,
	recID string,
	in PrepareInput,
	policy store.WorkspacePolicy,
	host, baseRoot string,
) (*PrepareResult, error) {
	notice := buildSharedDirPromptNotice(baseRoot, policy.AllowParallel, policy.ConflictRiskNotice)

	var (
		baselineJSON      string
		baselineCaptured  int64
		baselineTruncated bool
	)
	if m.ws != nil && baseRoot != "" {
		snap, err := CaptureDirectorySnapshot(ctx, m.ws, host, baseRoot, strings.TrimSpace(in.GrantID), m.now().UnixMilli())
		if err != nil {
			return nil, fmt.Errorf("capture shared_dir baseline snapshot: %w", err)
		}
		raw, err := json.Marshal(snap)
		if err != nil {
			return nil, err
		}
		baselineJSON = string(raw)
		baselineCaptured = snap.CapturedAt
		baselineTruncated = snap.Truncated
	}

	saved, err := m.store.UpsertTaskWorkspace(ctx, store.TaskWorkspace{
		ID:                    recID,
		IterationID:           in.IterationID,
		TaskID:                in.TaskID,
		AttemptNo:             in.AttemptNo,
		Mode:                  store.WorkspaceModeSharedDir,
		Host:                  host,
		BaseRoot:              baseRoot,
		WorkDirRel:            "",
		WorkDirAbs:            baseRoot,
		GrantID:               strings.TrimSpace(in.GrantID),
		Status:                store.TaskWorkspaceStatusActive,
		AllowParallelSnapshot: policy.AllowParallel,
		InPlaceNotice:         notice,
		BaselineSnapshotJSON:  baselineJSON,
		BaselineCapturedAt:    baselineCaptured,
		BaselineTruncated:     baselineTruncated,
	})
	if err != nil {
		return nil, err
	}

	_, _ = m.store.AppendEvent(ctx, m.newEvent(
		in.IterationID, in.TaskID, in.AttemptNo,
		"workspace.prepared", in.Actor,
		map[string]any{
			"mode":          saved.Mode,
			"host":          saved.Host,
			"workDirAbs":    saved.WorkDirAbs,
			"allowParallel": saved.AllowParallelSnapshot,
			"hasBaseline":   baselineCaptured > 0,
		},
	))

	return &PrepareResult{
		Workspace:    saved,
		PromptNotice: notice,
	}, nil
}

func (m *Manager) prepareIsolatedDir(
	ctx context.Context,
	recID string,
	in PrepareInput,
	policy store.WorkspacePolicy,
	host, baseRoot, iterSeg, taskSeg string,
) (*PrepareResult, error) {
	if baseRoot == "" {
		return nil, fmt.Errorf("%w: isolated_dir requires a baseRoot or cwd", ErrInvalidInput)
	}
	isolatedRootRel, err := validateManagedRootRel(policy.IsolatedRootRel, store.DefaultIsolatedRootRel)
	if err != nil {
		return nil, err
	}
	workDirRel := path.Join(isolatedRootRel, iterSeg, taskSeg, fmt.Sprintf("a%d", in.AttemptNo))
	if err := ValidateManagedIsolatedRelPath(isolatedRootRel, in.IterationID, in.TaskID, in.AttemptNo, workDirRel); err != nil {
		return nil, err
	}

	fc, err := m.fileOpsClient()
	if err != nil {
		return nil, err
	}
	opened, err := fc.Open(ctx, gatewayplugin.WorkspaceOpenParams{
		Host:    host,
		Root:    baseRoot,
		GrantID: strings.TrimSpace(in.GrantID),
	})
	if err != nil {
		return nil, fmt.Errorf("open base workspace for isolated_dir: %w", err)
	}
	defer func() {
		_, _ = fc.Close(ctx, gatewayplugin.WorkspaceCloseParams{
			WorkspaceRef: opened.WorkspaceRef,
			Host:         opened.Host,
		})
	}()

	before, err := m.lastIsolatedDir(ctx, in)
	if err != nil {
		return nil, err
	}
	kept := false
	if before != nil && before.Status != store.TaskWorkspaceStatusCleaned && before.Host == opened.Host {
		st, err := fc.Stat(ctx, gatewayplugin.WorkspaceStatParams{WorkspaceRef: opened.WorkspaceRef, Host: opened.Host, Path: before.WorkDirRel})
		if err != nil {
			return nil, fmt.Errorf("look for the directory of attempt #%d: %w", before.AttemptNo, err)
		}
		// A link in its place leads to somebody else's files: this attempt begins anew.
		if kept = st.Exists && st.LeadsTo == ""; kept {
			workDirRel = before.WorkDirRel
		}
	}

	if _, err := fc.Mkdirp(ctx, gatewayplugin.WorkspacePathParams{
		WorkspaceRef: opened.WorkspaceRef,
		Host:         opened.Host,
		Path:         workDirRel,
		NoLinks:      true,
		Own:          !kept,
	}); err != nil {
		return nil, fmt.Errorf("mkdirp isolated_dir %q: %w", workDirRel, err)
	}
	restored, tooLarge := 0, []string(nil)
	if before != nil && !kept {
		if restored, tooLarge, err = m.restoreDeliverables(ctx, fc, *before, opened, workDirRel); err != nil {
			return nil, err
		}
	}

	resolvedBase := store.NormalizeWorkspaceRoot(opened.Root)
	if err := worktree.EnsureGitInfoExclude(ctx, m.ws, opened.Host, resolvedBase, in.GrantID, worktree.DefaultGitExcludePatterns...); err != nil {
		log.Printf("[iteration] keep %s out of git status: %v", isolatedRootRel, err)
	}
	var workDirAbs string
	if opened.Host == "local" {
		workDirAbs = store.NormalizeWorkspaceRoot(filepath.Join(resolvedBase, filepath.FromSlash(workDirRel)))
	} else {
		workDirAbs = path.Join(resolvedBase, workDirRel)
	}

	notice := fmt.Sprintf(
		"Workspace mode: isolated_dir. Your dedicated working directory is %s. Write all deliverables ONLY inside this directory (never write to the parent project directory) and declare them in submit_result so they are preserved before temporary cleanup. Direct prerequisite outputs are staged read-only under %s/<task>/ when present.",
		workDirAbs, worktree.StagedInputsRel,
	)
	switch {
	case kept:
		notice += fmt.Sprintf(" It is the directory of attempt #%d, with everything that was left in it: look at what is there and go on from it.", before.AttemptNo)
	case before != nil:
		notice += fmt.Sprintf(" It is new: the directory of attempt #%d is gone. %d of the deliverables that were kept from it are in here again.", before.AttemptNo, restored)
		if len(tooLarge) > 0 {
			notice += fmt.Sprintf(" Too large to be copied, read them where they are kept: %s.", strings.Join(tooLarge, ", "))
		}
	}

	rec := store.TaskWorkspace{
		ID:            recID,
		IterationID:   in.IterationID,
		TaskID:        in.TaskID,
		AttemptNo:     in.AttemptNo,
		Mode:          store.WorkspaceModeIsolatedDir,
		Host:          opened.Host,
		BaseRoot:      resolvedBase,
		WorkDirRel:    workDirRel,
		WorkDirAbs:    workDirAbs,
		GrantID:       strings.TrimSpace(in.GrantID),
		Status:        store.TaskWorkspaceStatusActive,
		InPlaceNotice: notice,
	}
	// What is in the directory before the work begins: the rest is the task's own. One that goes on is compared with what
	// it held when it was made, else what the attempts before left in it would pass for the user's.
	if kept {
		rec.BaselineSnapshotJSON, rec.BaselineCapturedAt, rec.BaselineTruncated = before.BaselineSnapshotJSON, before.BaselineCapturedAt, before.BaselineTruncated
	} else if snap, err := CaptureDirectorySnapshot(ctx, fc, opened.Host, workDirAbs, rec.GrantID, m.now().UnixMilli()); err != nil {
		log.Printf("[iteration] no baseline of %s; all in it counts as the task's: %v", workDirAbs, err)
	} else if raw, err := json.Marshal(snap); err == nil {
		rec.BaselineSnapshotJSON, rec.BaselineCapturedAt, rec.BaselineTruncated = string(raw), snap.CapturedAt, snap.Truncated
	}
	saved, err := m.store.UpsertTaskWorkspace(ctx, rec)
	if err != nil {
		return nil, err
	}

	_, _ = m.store.AppendEvent(ctx, m.newEvent(
		in.IterationID, in.TaskID, in.AttemptNo,
		"workspace.prepared", in.Actor,
		map[string]any{
			"mode":       saved.Mode,
			"host":       saved.Host,
			"workDirRel": saved.WorkDirRel,
			"workDirAbs": saved.WorkDirAbs,
			"kept":       kept,
			"restored":   restored,
		},
	))

	return &PrepareResult{
		Workspace:    saved,
		Reused:       kept,
		PromptNotice: notice,
	}, nil
}

// lastIsolatedDir returns the directory record of the attempt before this one, nil when there is none.
func (m *Manager) lastIsolatedDir(ctx context.Context, in PrepareInput) (*store.TaskWorkspace, error) {
	all, err := m.store.ListTaskWorkspaces(ctx, in.IterationID, in.TaskID, "")
	if err != nil {
		return nil, err
	}
	var last *store.TaskWorkspace
	for i := range all {
		ws := &all[i]
		if ws.Mode == store.WorkspaceModeIsolatedDir && ws.AttemptNo < in.AttemptNo && (last == nil || ws.AttemptNo > last.AttemptNo) {
			last = ws
		}
	}
	return last, nil
}

func (m *Manager) prepareGitWorktree(
	ctx context.Context,
	recID string,
	in PrepareInput,
	host, repoRoot string,
) (*PrepareResult, error) {
	if preserved := strings.TrimSpace(in.Cwd); preserved != "" && preserved != repoRoot {
		if wts, wErr := m.store.ListWorktrees(ctx, in.IterationID); wErr == nil {
			for i := len(wts) - 1; i >= 0; i-- {
				wt := wts[i]
				if wt.TaskID != in.TaskID || wt.Status != store.WorktreeStatusActive {
					continue
				}
				if wt.WorktreeAbs == preserved || (wt.WorktreeRel != "" && strings.HasSuffix(filepath.ToSlash(preserved), "/"+filepath.ToSlash(wt.WorktreeRel))) {
					if m.worktree != nil {
						if ok, err := m.worktree.InPlace(ctx, wt); err != nil {
							return nil, err
						} else if !ok {
							break // begun anew in a worktree of its own
						}
					}
					notice := fmt.Sprintf(
						"Workspace mode: git_worktree (preserved from attempt #%d). You are resuming in the preserved git worktree on branch %s. Inspect existing files/commits and commit your changes before submitting results.",
						wt.AttemptNo, wt.Branch,
					)
					saved, err := m.store.UpsertTaskWorkspace(ctx, store.TaskWorkspace{
						ID:            recID,
						IterationID:   in.IterationID,
						TaskID:        in.TaskID,
						AttemptNo:     in.AttemptNo,
						Mode:          store.WorkspaceModeGitWorktree,
						Host:          wt.Host,
						BaseRoot:      wt.RepoRoot,
						WorkDirRel:    wt.WorktreeRel,
						WorkDirAbs:    wt.WorktreeAbs,
						GrantID:       strings.TrimSpace(in.GrantID),
						Status:        store.TaskWorkspaceStatusActive,
						InPlaceNotice: notice,
					})
					if err != nil {
						return nil, err
					}
					return &PrepareResult{
						Workspace:    saved,
						Reused:       true,
						WorktreeRel:  wt.WorktreeRel,
						PromptNotice: notice,
					}, nil
				}
			}
		}
	}
	if m.worktree == nil {
		return nil, fmt.Errorf("%w: worktree manager is unavailable", ErrInvalidInput)
	}
	wt, err := m.worktree.Create(ctx, worktree.CreateInput{
		IterationID: in.IterationID,
		TaskID:      in.TaskID,
		AttemptNo:   in.AttemptNo,
		Host:        host,
		RepoRoot:    repoRoot,
		BaseRef:     strings.TrimSpace(in.BaseRef),
	})
	if err != nil {
		return nil, fmt.Errorf("create worktree: %w", err)
	}

	cwd := wt.WorktreeAbs
	if strings.TrimSpace(cwd) == "" {
		if host == "local" {
			cwd = filepath.Join(repoRoot, filepath.FromSlash(wt.WorktreeRel))
		} else {
			cwd = path.Join(repoRoot, wt.WorktreeRel)
		}
	}

	notice := fmt.Sprintf(
		"Workspace mode: git_worktree. You are working in an isolated git worktree on branch %s (base %s). Commit your changes before submitting results.",
		wt.Branch, wt.BaseCommit,
	)

	saved, err := m.store.UpsertTaskWorkspace(ctx, store.TaskWorkspace{
		ID:            recID,
		IterationID:   in.IterationID,
		TaskID:        in.TaskID,
		AttemptNo:     in.AttemptNo,
		Mode:          store.WorkspaceModeGitWorktree,
		Host:          wt.Host,
		BaseRoot:      wt.RepoRoot,
		WorkDirRel:    wt.WorktreeRel,
		WorkDirAbs:    cwd,
		GrantID:       strings.TrimSpace(in.GrantID),
		Status:        store.TaskWorkspaceStatusActive,
		InPlaceNotice: notice,
	})
	if err != nil {
		return nil, err
	}

	return &PrepareResult{
		Workspace:    saved,
		WorktreeRel:  wt.WorktreeRel,
		PromptNotice: notice,
	}, nil
}

func buildSharedDirPromptNotice(baseRoot string, allowParallel bool, customNotice string) string {
	var b strings.Builder
	b.WriteString("Workspace mode: shared_dir (in-place execution).")
	if baseRoot != "" {
		fmt.Fprintf(&b, " You are writing directly in place inside %s (a git repository is not required).", baseRoot)
	} else {
		b.WriteString(" You are writing directly in place inside the shared directory (a git repository is not required).")
	}
	if allowParallel {
		b.WriteString(" WARNING: Parallel execution is explicitly enabled on this shared directory; other concurrent tasks may write to the same directory and overwrite overlapping files.")
	} else {
		b.WriteString(" This directory is serialized (one active task at a time).")
	}
	b.WriteString(" Rejecting a result does not automatically roll back files already written in place; keep edits minimal and list all deliverables clearly in submit_result.")
	if trimmed := strings.TrimSpace(customNotice); trimmed != "" && trimmed != DefaultSharedSerialNotice && trimmed != DefaultConflictRiskNotice {
		b.WriteString(" Note: " + trimmed)
	}
	return b.String()
}

// BuildSharedDirGate returns a scheduler.DispatchGate enforcing I17:
// shared_dir defaults to serial execution scoped strictly to its (host, baseRoot) directory,
// never blocking other iterations that work in different directories.
func (m *Manager) BuildSharedDirGate() scheduler.DispatchGate {
	return scheduler.NewSlotGate(scheduler.NewGateFunc("shared_dir_serial", func(ctx context.Context, gctx scheduler.DispatchGateContext) (scheduler.GateDecision, error) {
		// Evaluate at iteration scope and task scope (when claiming a batch); skip per-candidate repeats.
		if gctx.Candidate != nil {
			return scheduler.AllowDecision(), nil
		}

		policy, err := m.store.GetWorkspacePolicy(ctx, gctx.Iteration.ID)
		if errors.Is(err, domain.ErrNotFound) {
			return scheduler.AllowDecision(), nil
		}
		if err != nil {
			return scheduler.GateDecision{}, err
		}
		if policy.Mode != store.WorkspaceModeSharedDir {
			return scheduler.AllowDecision(), nil
		}
		if policy.AllowParallel {
			return scheduler.AllowDecision(), nil
		}

		// Serial within this iteration (including tasks already planned in the current Wake batch).
		if gctx.ActiveClaims >= 1 {
			return scheduler.DenyIteration(
				"shared_dir_serial_busy",
				fmt.Sprintf("shared directory %s (%s) runs serially by default; %d task(s) already active", policy.BaseRoot, policy.Host, gctx.ActiveClaims),
			), nil
		}

		// Serial across iterations sharing the exact same (host, baseRoot), without blocking other directories.
		if gctx.Task == nil && policy.BaseRoot != "" {
			owners, err := m.store.ListActiveSharedDirOwners(ctx, policy.Host, policy.BaseRoot)
			if err != nil {
				return scheduler.GateDecision{}, err
			}
			if len(owners) > 0 {
				owner := owners[0]
				return scheduler.DenyIteration(
					"shared_dir_serial_busy",
					fmt.Sprintf("shared directory %s (%s) is occupied by %s/%s", policy.BaseRoot, policy.Host, owner.IterationID, owner.TaskID),
				), nil
			}
		}

		return scheduler.AllowDecision(), nil
	}))
}

// ComputeDiff compares the current files in a shared_dir workspace against its pre-attempt baseline snapshot.
func (m *Manager) ComputeDiff(ctx context.Context, iterationID, taskID string, attemptNo int) (WorkspaceDiff, error) {
	wsRec, err := m.store.GetTaskWorkspace(ctx, iterationID, taskID, attemptNo)
	if err != nil {
		return WorkspaceDiff{}, err
	}
	if wsRec.Mode != store.WorkspaceModeSharedDir {
		return WorkspaceDiff{}, fmt.Errorf("%w: diff is only supported for shared_dir workspaces (got %s)", ErrInvalidInput, wsRec.Mode)
	}
	baseline, err := decodeSnapshot(wsRec.BaselineSnapshotJSON)
	if err != nil {
		return WorkspaceDiff{}, err
	}
	current, err := CaptureDirectorySnapshot(ctx, m.ws, wsRec.Host, wsRec.WorkDirAbs, wsRec.GrantID, m.now().UnixMilli())
	if err != nil {
		return WorkspaceDiff{}, fmt.Errorf("capture current shared_dir snapshot: %w", err)
	}
	diff := DiffSnapshots(wsRec, baseline, current)
	diffJSON, err := json.Marshal(diff)
	if err != nil {
		return WorkspaceDiff{}, err
	}
	if _, err := m.store.UpdateTaskWorkspaceDiff(ctx, iterationID, taskID, attemptNo, string(diffJSON)); err != nil {
		return WorkspaceDiff{}, err
	}
	return diff, nil
}

// BuildRejectionNotice produces an explicit notice for shared_dir rejections explaining that
// in-place writes remain on disk along with the recorded diff for rework/review.
func (m *Manager) BuildRejectionNotice(
	ctx context.Context,
	iterationID, taskID string,
	attemptNo int,
	rejectReason, actor string,
) (RejectionNotice, error) {
	wsRec, err := m.store.GetTaskWorkspace(ctx, iterationID, taskID, attemptNo)
	if err != nil {
		return RejectionNotice{}, err
	}

	var diffPtr *WorkspaceDiff
	if wsRec.Mode == store.WorkspaceModeSharedDir {
		if m.ws != nil && strings.TrimSpace(wsRec.BaselineSnapshotJSON) != "" {
			if d, dErr := m.ComputeDiff(ctx, iterationID, taskID, attemptNo); dErr == nil {
				diffPtr = &d
			}
		}
		if diffPtr == nil && strings.TrimSpace(wsRec.LastDiffJSON) != "" {
			var cached WorkspaceDiff
			if json.Unmarshal([]byte(wsRec.LastDiffJSON), &cached) == nil {
				diffPtr = &cached
			}
		}
	}

	writesRetained := wsRec.Mode == store.WorkspaceModeSharedDir
	notice := fmt.Sprintf("Task %s attempt #%d was rejected.", taskID, attemptNo)
	if writesRetained {
		notice = fmt.Sprintf(
			"Task %s attempt #%d was rejected in shared_dir (%s). In-place writes already made to the directory are NOT automatically rolled back; inspect the recorded file diff before reworking or accepting subsequent changes.",
			taskID, attemptNo, wsRec.WorkDirAbs,
		)
	}
	if strings.TrimSpace(rejectReason) != "" {
		notice += " Reason: " + strings.TrimSpace(rejectReason)
	}

	res := RejectionNotice{
		IterationID:    iterationID,
		TaskID:         taskID,
		AttemptNo:      attemptNo,
		Mode:           wsRec.Mode,
		Host:           wsRec.Host,
		WorkDir:        wsRec.WorkDirAbs,
		WritesRetained: writesRetained,
		RejectReason:   strings.TrimSpace(rejectReason),
		Notice:         notice,
		Diff:           diffPtr,
	}

	_, _ = m.store.AppendEvent(ctx, m.newEvent(
		iterationID, taskID, attemptNo,
		"workspace.rejection_notice", actor,
		map[string]any{
			"mode":           wsRec.Mode,
			"writesRetained": writesRetained,
			"rejectReason":   res.RejectReason,
			"hasDiff":        diffPtr != nil,
		},
	))
	return res, nil
}

// Get retrieves the workspace allocation record for one attempt.
func (m *Manager) Get(ctx context.Context, iterationID, taskID string, attemptNo int) (store.TaskWorkspace, error) {
	if attemptNo <= 0 {
		return m.store.GetLatestTaskWorkspace(ctx, iterationID, taskID)
	}
	return m.store.GetTaskWorkspace(ctx, iterationID, taskID, attemptNo)
}

// List returns workspace allocations for an iteration (optionally filtered by taskId and status).
func (m *Manager) List(ctx context.Context, iterationID, taskID, status string) ([]store.TaskWorkspace, error) {
	return m.store.ListTaskWorkspaces(ctx, iterationID, taskID, status)
}

// ResolveOwner identifies which iteration/task/attempt owns a given (host, dirPath), surviving restarts.
func (m *Manager) ResolveOwner(ctx context.Context, host, dirPath string) ([]store.TaskWorkspace, error) {
	return m.store.FindTaskWorkspacesByDir(ctx, host, dirPath)
}

// Reconcile checks active workspace allocations after a plugin or gateway restart without deleting or recreating them.
func (m *Manager) Reconcile(ctx context.Context) (ReconcileReport, error) {
	active, err := m.store.ListTaskWorkspaces(ctx, "", "", store.TaskWorkspaceStatusActive)
	if err != nil {
		return ReconcileReport{}, err
	}
	var report ReconcileReport
	for _, wsRec := range active {
		report.Checked++
		if m.ws == nil || wsRec.WorkDirAbs == "" {
			continue
		}
		opened, err := m.ws.Open(ctx, gatewayplugin.WorkspaceOpenParams{
			Host:    wsRec.Host,
			Root:    wsRec.BaseRoot,
			GrantID: wsRec.GrantID,
		})
		if err != nil {
			report.Errors++
			continue
		}
		statPath := wsRec.WorkDirRel
		if statPath == "" {
			statPath = "."
		}
		st, statErr := m.ws.Stat(ctx, gatewayplugin.WorkspaceStatParams{
			WorkspaceRef: opened.WorkspaceRef,
			Host:         opened.Host,
			Path:         statPath,
		})
		_, _ = m.ws.Close(ctx, gatewayplugin.WorkspaceCloseParams{
			WorkspaceRef: opened.WorkspaceRef,
			Host:         opened.Host,
		})
		if statErr != nil {
			report.Errors++
			continue
		}
		if st.Exists {
			report.Reachable++
		} else {
			report.Missing++
		}
	}
	return report, nil
}

// ResolveVerificationContext provides the actual working directory and (for shared_dir) a live
// baseline-vs-current file change summary for clean reviewer sessions.
func (m *Manager) ResolveVerificationContext(ctx context.Context, iterationID, taskID string, attemptNo int) (workDir string, changesSummary string, err error) {
	wsRec, err := m.Get(ctx, iterationID, taskID, attemptNo)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			return "", "", nil
		}
		return "", "", err
	}
	workDir = wsRec.WorkDirAbs
	if wsRec.Mode == store.WorkspaceModeSharedDir && strings.TrimSpace(wsRec.BaselineSnapshotJSON) != "" {
		if m.ws != nil {
			diff, dErr := m.ComputeDiff(ctx, wsRec.IterationID, wsRec.TaskID, wsRec.AttemptNo)
			if dErr == nil {
				changesSummary = diff.Summary
			}
		} else if strings.TrimSpace(wsRec.LastDiffJSON) != "" {
			var cached WorkspaceDiff
			if json.Unmarshal([]byte(wsRec.LastDiffJSON), &cached) == nil {
				changesSummary = cached.Summary
			}
		}
	}
	return workDir, changesSummary, nil
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if trimmed := strings.TrimSpace(v); trimmed != "" {
			return trimmed
		}
	}
	return ""
}
