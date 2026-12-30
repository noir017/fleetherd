package workspacemode

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"path"
	"slices"
	"strings"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/workspaceclient"
)

func (m *Manager) fileOpsClient() (workspaceclient.FileOpsClient, error) {
	if m.ws == nil {
		return nil, ErrWorkspaceClientNeeded
	}
	fc, ok := m.ws.(workspaceclient.FileOpsClient)
	if !ok {
		return nil, ErrWorkspaceClientNeeded
	}
	return fc, nil
}

// PreserveDeliverables copies all file/directory artifacts produced in an isolated task directory
// into a managed preservation directory and relocates their stable task_artifacts records so that
// downstream readers and verifiers continue resolving every refId after temporary cleanup.
// Of a git worktree it takes only what the branch does not have; the rest lands. With nothing registered and new files in
// an isolated directory nothing is marked saved: Unsaved names them, and they stay where they are.
func (m *Manager) PreserveDeliverables(
	ctx context.Context,
	iterationID, taskID string,
	attemptNo int,
	actor string,
) (PreserveResult, error) {
	wsRec, err := m.store.GetTaskWorkspace(ctx, iterationID, taskID, attemptNo)
	if err != nil {
		return PreserveResult{}, err
	}
	inWorktree := wsRec.Mode != store.WorkspaceModeIsolatedDir
	if inWorktree {
		// The record may say shared_dir: so does one of an attempt that went on in the worktree after a restart.
		wt, err := m.store.GetWorktreeForAttemptOrLatest(ctx, iterationID, taskID, attemptNo)
		if errors.Is(err, domain.ErrNotFound) {
			return PreserveResult{}, fmt.Errorf("%w: workspace mode is %s (expected isolated_dir or a git worktree)", ErrInvalidInput, wsRec.Mode)
		}
		if err != nil {
			return PreserveResult{}, err
		}
		wsRec.Host, wsRec.BaseRoot, wsRec.WorkDirRel, wsRec.WorkDirAbs = wt.Host, wt.RepoRoot, wt.WorktreeRel, wt.WorktreeAbs
		// The permission may have been given anew since.
		wsRec.GrantID = m.store.ResolveIterationGrant(ctx, iterationID, "", "", "").GrantID
	}
	if wsRec.PreservedAt > 0 && wsRec.PreservedDirRel != "" {
		var prev []PreservedArtifact
		if strings.TrimSpace(wsRec.PreservedArtifactsJSON) != "" {
			_ = json.Unmarshal([]byte(wsRec.PreservedArtifactsJSON), &prev)
		}
		return PreserveResult{
			Workspace:       wsRec,
			PreservedDirRel: wsRec.PreservedDirRel,
			PreservedDirAbs: path.Join(wsRec.BaseRoot, wsRec.PreservedDirRel),
			Artifacts:       prev,
			AlreadyDone:     true,
		}, nil
	}

	fc, err := m.fileOpsClient()
	if err != nil {
		return PreserveResult{}, err
	}

	policy, pErr := m.store.GetWorkspacePolicy(ctx, iterationID)
	preservedRootRel := store.DefaultPreservedRootRel
	if pErr == nil && strings.TrimSpace(policy.PreservedRootRel) != "" {
		preservedRootRel = policy.PreservedRootRel
	}
	preservedRootRel, err = validateManagedRootRel(preservedRootRel, store.DefaultPreservedRootRel)
	if err != nil {
		return PreserveResult{}, err
	}
	iterSeg, err := sanitizeSegment(iterationID)
	if err != nil {
		return PreserveResult{}, err
	}
	taskSeg, err := sanitizeSegment(taskID)
	if err != nil {
		return PreserveResult{}, err
	}
	preservedDirRel := path.Join(preservedRootRel, iterSeg, taskSeg, fmt.Sprintf("a%d", attemptNo))
	preservedDirAbs := path.Join(wsRec.BaseRoot, preservedDirRel)

	allArtifacts, err := m.store.ListArtifacts(ctx, iterationID, taskID)
	if err != nil {
		return PreserveResult{}, err
	}

	attemptArtifacts := make([]store.TaskArtifact, 0, len(allArtifacts))
	skippedNonFile := 0
	for _, art := range allArtifacts {
		if art.AttemptNo != 0 && art.AttemptNo != attemptNo {
			continue
		}
		if art.Kind != store.ArtifactKindFile && art.Kind != store.ArtifactKindDirectory {
			skippedNonFile++
			continue
		}
		attemptArtifacts = append(attemptArtifacts, art)
	}

	openedBase, err := fc.Open(ctx, gatewayplugin.WorkspaceOpenParams{
		Host:    wsRec.Host,
		Root:    wsRec.BaseRoot,
		GrantID: wsRec.GrantID,
	})
	if err != nil {
		return PreserveResult{}, fmt.Errorf("open base workspace for preservation: %w", err)
	}
	defer func() {
		_, _ = fc.Close(ctx, gatewayplugin.WorkspaceCloseParams{
			WorkspaceRef: openedBase.WorkspaceRef,
			Host:         openedBase.Host,
		})
	}()

	if inWorktree {
		attemptArtifacts = slices.DeleteFunc(attemptArtifacts, func(art store.TaskArtifact) bool {
			root := cmp.Or(store.NormalizeWorkspaceRoot(art.WorkspaceRoot), wsRec.WorkDirAbs)
			rel, own := workspaceclient.RelWithin(path.Join(openedBase.Root, wsRec.WorkDirRel), path.Join(root, art.RelPath))
			return !own || committed(ctx, fc, openedBase, wsRec.WorkDirRel, "./"+rel)
		})
		if len(attemptArtifacts) == 0 {
			return PreserveResult{Workspace: wsRec, SkippedNonFile: skippedNonFile}, nil
		}
	} else if len(attemptArtifacts) == 0 {
		// Nothing handed in by name: what the attempt wrote is its only copy, and it stays where it is.
		left, err := m.leftovers(ctx, fc, openedBase, wsRec, nil)
		if err != nil {
			return PreserveResult{}, err
		}
		if left.any() {
			return PreserveResult{Workspace: wsRec, SkippedNonFile: skippedNonFile, Unsaved: left.files, Unchecked: left.unchecked}, nil
		}
	}

	if _, err := fc.Mkdirp(ctx, gatewayplugin.WorkspacePathParams{
		WorkspaceRef: openedBase.WorkspaceRef,
		Host:         openedBase.Host,
		Path:         preservedDirRel,
		NoLinks:      true,
	}); err != nil {
		return PreserveResult{}, fmt.Errorf("mkdirp preserved root: %w", err)
	}

	preserved, err := m.keepDeliverables(ctx, fc, wsRec, openedBase, preservedDirRel, attemptArtifacts)
	if err != nil {
		return PreserveResult{}, err
	}
	for _, art := range preserved {
		if art.PreservedRoot == art.OrigWorkspace {
			continue
		}
		if _, err := m.store.RelocateArtifactLocation(
			ctx,
			art.RefID,
			wsRec.Host,
			art.PreservedRoot,
			art.PreservedRelPath,
			"preserved_before_isolated_cleanup",
		); err != nil {
			return PreserveResult{}, fmt.Errorf("relocate preserved artifact %s: %w", art.RefID, err)
		}
	}

	preservedJSON, err := json.Marshal(preserved)
	if err != nil {
		return PreserveResult{}, err
	}
	updated, err := m.store.UpdateTaskWorkspacePreserved(ctx, iterationID, taskID, attemptNo, preservedDirRel, string(preservedJSON))
	if err != nil {
		return PreserveResult{}, err
	}

	_, _ = m.store.AppendEvent(ctx, m.newEvent(
		iterationID, taskID, attemptNo,
		"workspace.deliverables_preserved", actor,
		map[string]any{
			"preservedDirRel": preservedDirRel,
			"artifactCount":   len(preserved),
			"skippedNonFile":  skippedNonFile,
		},
	))

	return PreserveResult{
		Workspace:       updated,
		PreservedDirRel: preservedDirRel,
		PreservedDirAbs: preservedDirAbs,
		Artifacts:       preserved,
		SkippedNonFile:  skippedNonFile,
	}, nil
}

// committed says whether git has all of rel, a path in the worktree dir, as it is there now. A link or a repository in it
// is not: git has only where it points. Neither is what git cannot be asked about.
func committed(ctx context.Context, fc workspaceclient.Client, base gatewayplugin.WorkspaceOpenResult, dir, rel string) bool {
	ask := func(args ...string) (string, bool) {
		res, err := fc.Git(ctx, gatewayplugin.WorkspaceGitParams{WorkspaceRef: base.WorkspaceRef, Host: base.Host, Cwd: dir, Args: append(args, "--", rel)})
		return res.Stdout, err == nil && res.ExitCode != nil && *res.ExitCode == 0
	}
	files, ok := ask("ls-files", "-s")
	files = "\n" + files
	if !ok || files == "\n" || strings.Contains(files, "\n120000 ") || strings.Contains(files, "\n160000 ") {
		return false
	}
	loose, ok := ask("status", "--porcelain=v1", "--ignored", "-unormal")
	return ok && loose == ""
}

// CleanupIsolatedDir safely removes a managed isolated task directory without ever touching
// user directories or sibling tasks. Unpreserved deliverables are preserved first by default.
// A directory with a file in it that is saved nowhere else stays where it is (KeptAt).
func (m *Manager) CleanupIsolatedDir(ctx context.Context, in CleanupInput) (CleanupResult, error) {
	wsRec, err := m.store.GetTaskWorkspace(ctx, in.IterationID, in.TaskID, in.AttemptNo)
	if err != nil {
		return CleanupResult{}, err
	}
	if wsRec.Mode != store.WorkspaceModeIsolatedDir {
		return CleanupResult{}, fmt.Errorf("%w: mode=%s", ErrCleanupNotAllowed, wsRec.Mode)
	}
	if wsRec.Status == store.TaskWorkspaceStatusCleaned {
		return CleanupResult{
			Workspace:      wsRec,
			AlreadyCleaned: true,
		}, nil
	}

	policy, pErr := m.store.GetWorkspacePolicy(ctx, in.IterationID)
	isolatedRootRel := store.DefaultIsolatedRootRel
	if pErr == nil && strings.TrimSpace(policy.IsolatedRootRel) != "" {
		isolatedRootRel = policy.IsolatedRootRel
	}
	owner, err := m.firstInDir(ctx, wsRec)
	if err != nil {
		return CleanupResult{}, err
	}
	if err := ValidateManagedIsolatedRelPath(isolatedRootRel, wsRec.IterationID, wsRec.TaskID, owner, wsRec.WorkDirRel); err != nil {
		return CleanupResult{}, err
	}

	autoPreserve := true
	if in.AutoPreserve != nil {
		autoPreserve = *in.AutoPreserve
	}

	var preserveRes *PreserveResult
	if wsRec.PreservedAt == 0 {
		hasUnpreserved, err := m.hasUnpreservedFileArtifacts(ctx, wsRec)
		if err != nil {
			return CleanupResult{}, err
		}
		if hasUnpreserved {
			if in.RequirePreserved && !autoPreserve {
				return CleanupResult{}, ErrDeliverablesUnpreserved
			}
			if autoPreserve {
				res, pErr := m.PreserveDeliverables(ctx, in.IterationID, in.TaskID, in.AttemptNo, in.Actor)
				if pErr != nil {
					return CleanupResult{}, fmt.Errorf("auto-preserve before cleanup: %w", pErr)
				}
				preserveRes = &res
				wsRec = res.Workspace
			} else {
				return CleanupResult{}, ErrDeliverablesUnpreserved
			}
		}
	}

	fc, err := m.fileOpsClient()
	if err != nil {
		return CleanupResult{}, err
	}
	openedBase, err := fc.Open(ctx, gatewayplugin.WorkspaceOpenParams{
		Host:    wsRec.Host,
		Root:    wsRec.BaseRoot,
		GrantID: wsRec.GrantID,
	})
	if err != nil {
		return CleanupResult{}, fmt.Errorf("open base workspace for cleanup: %w", err)
	}
	defer func() {
		_, _ = fc.Close(ctx, gatewayplugin.WorkspaceCloseParams{
			WorkspaceRef: openedBase.WorkspaceRef,
			Host:         openedBase.Host,
		})
	}()

	// What is kept is looked at again right before: a copy may have gone, a file may have come or changed since.
	var kept []PreservedArtifact
	if wsRec.PreservedAt > 0 {
		_ = json.Unmarshal([]byte(wsRec.PreservedArtifactsJSON), &kept)
	}
	left, err := m.leftovers(ctx, fc, openedBase, wsRec, kept)
	if err != nil {
		return CleanupResult{}, fmt.Errorf("before removing %q: %w", wsRec.WorkDirRel, err)
	}
	if left.any() {
		_, _ = m.store.AppendEvent(ctx, m.newEvent(
			in.IterationID, in.TaskID, in.AttemptNo,
			"workspace.isolated_kept", in.Actor,
			map[string]any{
				"workDirAbs": wsRec.WorkDirAbs,
				"files":      left.files[:min(len(left.files), maxListedLeftovers)],
				"fileCount":  len(left.files),
				"unchecked":  left.unchecked,
			},
		))
		return CleanupResult{Workspace: wsRec, Preserved: preserveRes, KeptAt: wsRec.WorkDirAbs, Unsaved: left.files, Unchecked: left.unchecked}, nil
	}

	gone, err := fc.RemoveTree(ctx, gatewayplugin.WorkspacePathParams{WorkspaceRef: openedBase.WorkspaceRef, Host: openedBase.Host, Path: wsRec.WorkDirRel})
	if err != nil {
		return CleanupResult{}, fmt.Errorf("remove isolated dir %q: %w", wsRec.WorkDirRel, err)
	}
	if gone.Left != "" {
		return CleanupResult{}, fmt.Errorf("some of isolated dir %q cannot be deleted: %s", wsRec.WorkDirRel, gone.Left)
	}

	updated, err := m.store.UpdateTaskWorkspaceCleaned(ctx, in.IterationID, in.TaskID, in.AttemptNo)
	if err != nil {
		return CleanupResult{}, err
	}

	_, _ = m.store.AppendEvent(ctx, m.newEvent(
		in.IterationID, in.TaskID, in.AttemptNo,
		"workspace.isolated_cleaned", in.Actor,
		map[string]any{
			"workDirRel":   wsRec.WorkDirRel,
			"removedFiles": gone.Files,
			"removedDirs":  gone.Dirs,
			"preserved":    preserveRes != nil || wsRec.PreservedAt > 0,
		},
	))

	return CleanupResult{
		Workspace:    updated,
		Preserved:    preserveRes,
		RemovedFiles: gone.Files,
		RemovedDirs:  gone.Dirs,
	}, nil
}

// firstInDir returns the number of the attempt the directory was made for; later ones went on in it.
func (m *Manager) firstInDir(ctx context.Context, ws store.TaskWorkspace) (int, error) {
	all, err := m.store.ListTaskWorkspaces(ctx, ws.IterationID, ws.TaskID, "")
	if err != nil {
		return 0, err
	}
	first := ws.AttemptNo
	for _, o := range all {
		if o.Mode == ws.Mode && o.Host == ws.Host && o.WorkDirRel == ws.WorkDirRel {
			first = min(first, o.AttemptNo)
		}
	}
	return first, nil
}

// restoreDeliverables puts what was kept of an attempt back where it was, in a new directory. What is too large to be
// copied stays where it is kept, and its path is returned.
func (m *Manager) restoreDeliverables(
	ctx context.Context, fc workspaceclient.FileOpsClient, from store.TaskWorkspace, base gatewayplugin.WorkspaceOpenResult, dstRel string,
) (restored int, tooLarge []string, err error) {
	var kept []PreservedArtifact
	if from.PreservedAt == 0 || json.Unmarshal([]byte(from.PreservedArtifactsJSON), &kept) != nil {
		return 0, nil, nil
	}
	c := carrier{fc: fc, src: base, dst: base}
	c.large = func(srcRel, _ string) error {
		if abs := path.Join(base.Root, srcRel); !slices.Contains(tooLarge, abs) {
			tooLarge = append(tooLarge, abs)
		}
		return nil
	}
	for _, art := range kept {
		srcRel, inside := workspaceclient.RelWithin(base.Root, path.Join(art.PreservedRoot, art.PreservedRelPath))
		if !inside || art.PreservedRoot == art.OrigWorkspace {
			continue
		}
		c.within, _ = workspaceclient.RelWithin(base.Root, art.PreservedRoot)
		if err := c.artifact(ctx, art.Kind, srcRel, path.Join(dstRel, art.OrigRelPath), art.Digest); err != nil {
			return 0, nil, fmt.Errorf("bring back %s of attempt #%d: %w", art.OrigRelPath, from.AttemptNo, err)
		}
		restored++
	}
	return restored, tooLarge, nil
}

func (m *Manager) hasUnpreservedFileArtifacts(ctx context.Context, wsRec store.TaskWorkspace) (bool, error) {
	all, err := m.store.ListArtifacts(ctx, wsRec.IterationID, wsRec.TaskID)
	if err != nil {
		return false, err
	}
	for _, art := range all {
		if art.AttemptNo != 0 && art.AttemptNo != wsRec.AttemptNo {
			continue
		}
		if art.Kind == store.ArtifactKindFile || art.Kind == store.ArtifactKindDirectory {
			return true, nil
		}
	}
	return false, nil
}
