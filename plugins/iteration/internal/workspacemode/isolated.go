package workspacemode

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"path"
	"path/filepath"
	"sort"
	"strings"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/workspaceclient"
	"github.com/noir017/fleetherd/plugins/iteration/internal/worktree"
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
	if wsRec.Mode != store.WorkspaceModeIsolatedDir {
		return PreserveResult{}, fmt.Errorf("%w: workspace mode is %s (expected isolated_dir)", ErrInvalidInput, wsRec.Mode)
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

	if _, err := fc.Mkdirp(ctx, gatewayplugin.WorkspacePathParams{
		WorkspaceRef: openedBase.WorkspaceRef,
		Host:         openedBase.Host,
		Path:         preservedDirRel,
	}); err != nil {
		return PreserveResult{}, fmt.Errorf("mkdirp preserved root: %w", err)
	}

	preserved := make([]PreservedArtifact, 0, len(attemptArtifacts))
	for _, art := range attemptArtifacts {
		artSrcRoot := store.NormalizeWorkspaceRoot(art.WorkspaceRoot)
		if artSrcRoot == "" {
			artSrcRoot = wsRec.WorkDirAbs
		}
		artPreservedRootRel := path.Join(preservedDirRel, art.RefID)
		artPreservedRootAbs := path.Join(openedBase.Root, artPreservedRootRel)

		switch art.Kind {
		case store.ArtifactKindFile:
			if err := copyFileAcrossWorkspace(ctx, fc, wsRec.Host, wsRec.GrantID, artSrcRoot, art.RelPath, openedBase.WorkspaceRef, path.Join(artPreservedRootRel, art.RelPath), art.Digest); err != nil {
				return PreserveResult{}, fmt.Errorf("preserve file artifact %s: %w", art.RefID, err)
			}
		case store.ArtifactKindDirectory:
			if err := copyDirAcrossWorkspace(ctx, fc, wsRec.Host, wsRec.GrantID, artSrcRoot, art.RelPath, openedBase.WorkspaceRef, path.Join(artPreservedRootRel, art.RelPath)); err != nil {
				return PreserveResult{}, fmt.Errorf("preserve directory artifact %s: %w", art.RefID, err)
			}
		}

		if _, err := m.store.RelocateArtifactLocation(
			ctx,
			art.RefID,
			wsRec.Host,
			artPreservedRootAbs,
			art.RelPath,
			"preserved_before_isolated_cleanup",
		); err != nil {
			return PreserveResult{}, fmt.Errorf("relocate preserved artifact %s: %w", art.RefID, err)
		}

		preserved = append(preserved, PreservedArtifact{
			RefID:            art.RefID,
			Kind:             art.Kind,
			Title:            art.Title,
			OrigWorkspace:    artSrcRoot,
			OrigRelPath:      art.RelPath,
			PreservedRoot:    artPreservedRootAbs,
			PreservedRelPath: art.RelPath,
			Digest:           art.Digest,
			SizeBytes:        art.SizeBytes,
			FileCount:        art.FileCount,
		})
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

// CleanupIsolatedDir safely removes a managed isolated task directory without ever touching
// user directories or sibling tasks. Unpreserved deliverables are preserved first by default.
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

	st, err := fc.Stat(ctx, gatewayplugin.WorkspaceStatParams{
		WorkspaceRef: openedBase.WorkspaceRef,
		Host:         openedBase.Host,
		Path:         wsRec.WorkDirRel,
	})
	if err != nil {
		return CleanupResult{}, fmt.Errorf("stat isolated dir: %w", err)
	}

	removedFiles, removedDirs := 0, 0
	if st.Exists {
		if wsRec.Host == "local" && strings.TrimSpace(wsRec.WorkDirAbs) != "" {
			worktree.MakeLocalTreeWritable(filepath.Join(wsRec.WorkDirAbs, worktree.StagedInputsRel))
		}
		rf, rd, err := removeDirRecursive(ctx, fc, openedBase.WorkspaceRef, openedBase.Host, wsRec.WorkDirRel)
		if err != nil {
			return CleanupResult{}, fmt.Errorf("remove isolated dir %q: %w", wsRec.WorkDirRel, err)
		}
		removedFiles = rf
		removedDirs = rd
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
			"removedFiles": removedFiles,
			"removedDirs":  removedDirs,
			"preserved":    preserveRes != nil || wsRec.PreservedAt > 0,
		},
	))

	return CleanupResult{
		Workspace:    updated,
		Preserved:    preserveRes,
		RemovedFiles: removedFiles,
		RemovedDirs:  removedDirs,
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

// restoreDeliverables puts what was kept of an attempt back where it was, in a new directory.
func (m *Manager) restoreDeliverables(
	ctx context.Context, fc workspaceclient.FileOpsClient, from store.TaskWorkspace, dstRef, dstRel, grantID string,
) (int, error) {
	var kept []PreservedArtifact
	if from.PreservedAt == 0 || json.Unmarshal([]byte(from.PreservedArtifactsJSON), &kept) != nil {
		return 0, nil
	}
	for _, art := range kept {
		var err error
		to := path.Join(dstRel, art.OrigRelPath)
		if art.Kind == store.ArtifactKindDirectory {
			err = copyDirAcrossWorkspace(ctx, fc, from.Host, grantID, art.PreservedRoot, art.PreservedRelPath, dstRef, to)
		} else {
			err = copyFileAcrossWorkspace(ctx, fc, from.Host, grantID, art.PreservedRoot, art.PreservedRelPath, dstRef, to, art.Digest)
		}
		if err != nil {
			return 0, fmt.Errorf("bring back %s of attempt #%d: %w", art.OrigRelPath, from.AttemptNo, err)
		}
	}
	return len(kept), nil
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

func copyFileAcrossWorkspace(
	ctx context.Context,
	fc workspaceclient.FileOpsClient,
	host, grantID, srcRoot, srcRel, dstWorkspaceRef, dstRel, expectedSHA256 string,
) error {
	openedSrc, err := fc.Open(ctx, gatewayplugin.WorkspaceOpenParams{
		Host:    host,
		Root:    srcRoot,
		GrantID: grantID,
	})
	if err != nil {
		return fmt.Errorf("open source workspace: %w", err)
	}
	defer func() {
		_, _ = fc.Close(ctx, gatewayplugin.WorkspaceCloseParams{
			WorkspaceRef: openedSrc.WorkspaceRef,
			Host:         openedSrc.Host,
		})
	}()

	readRes, err := fc.ReadFile(ctx, gatewayplugin.WorkspaceReadFileParams{
		WorkspaceRef: openedSrc.WorkspaceRef,
		Host:         openedSrc.Host,
		Path:         srcRel,
		Encoding:     "base64",
	})
	if err != nil {
		return fmt.Errorf("read source file %q: %w", srcRel, err)
	}

	actualSHA := strings.TrimSpace(readRes.SHA256)
	if actualSHA == "" {
		rawBytes, decErr := base64.StdEncoding.DecodeString(readRes.Content)
		if decErr != nil {
			return fmt.Errorf("decode base64 content for %q: %w", srcRel, decErr)
		}
		sum := sha256.Sum256(rawBytes)
		actualSHA = hex.EncodeToString(sum[:])
	}
	if expectedSHA256 != "" && actualSHA != expectedSHA256 {
		return fmt.Errorf("%w: %s expected=%s actual=%s", ErrDeliverableTampered, srcRel, expectedSHA256, actualSHA)
	}

	if parent := path.Dir(dstRel); parent != "." && parent != "" {
		if _, err := fc.Mkdirp(ctx, gatewayplugin.WorkspacePathParams{
			WorkspaceRef: dstWorkspaceRef,
			Host:         openedSrc.Host,
			Path:         parent,
		}); err != nil {
			return fmt.Errorf("mkdirp %q: %w", parent, err)
		}
	}

	enc := readRes.Encoding
	if enc == "" {
		enc = "base64"
	}
	if _, err := fc.WriteFile(ctx, gatewayplugin.WorkspaceWriteFileParams{
		WorkspaceRef: dstWorkspaceRef,
		Host:         openedSrc.Host,
		Path:         dstRel,
		Content:      readRes.Content,
		Encoding:     enc,
		Expect:       gatewayplugin.WorkspaceWriteExpect{Force: true},
	}); err != nil {
		return fmt.Errorf("write preserved file %q: %w", dstRel, err)
	}
	return nil
}

func copyDirAcrossWorkspace(
	ctx context.Context,
	fc workspaceclient.FileOpsClient,
	host, grantID, srcRoot, srcRel, dstWorkspaceRef, dstRel string,
) error {
	openedSrc, err := fc.Open(ctx, gatewayplugin.WorkspaceOpenParams{
		Host:    host,
		Root:    srcRoot,
		GrantID: grantID,
	})
	if err != nil {
		return fmt.Errorf("open source dir workspace: %w", err)
	}
	defer func() {
		_, _ = fc.Close(ctx, gatewayplugin.WorkspaceCloseParams{
			WorkspaceRef: openedSrc.WorkspaceRef,
			Host:         openedSrc.Host,
		})
	}()

	if _, err := fc.Mkdirp(ctx, gatewayplugin.WorkspacePathParams{
		WorkspaceRef: dstWorkspaceRef,
		Host:         openedSrc.Host,
		Path:         dstRel,
	}); err != nil {
		return fmt.Errorf("mkdirp dst dir %q: %w", dstRel, err)
	}

	var walk func(curSrcRel, curDstRel string) error
	walk = func(curSrcRel, curDstRel string) error {
		listed, err := fc.ListDir(ctx, gatewayplugin.WorkspaceListDirParams{
			WorkspaceRef: openedSrc.WorkspaceRef,
			Host:         openedSrc.Host,
			Path:         curSrcRel,
		})
		if err != nil {
			return fmt.Errorf("list dir %q: %w", curSrcRel, err)
		}
		entries := append([]gatewayplugin.WorkspaceDirEntry(nil), listed.Entries...)
		sort.Slice(entries, func(i, j int) bool { return entries[i].Name < entries[j].Name })
		for _, entry := range entries {
			childSrc := path.Join(curSrcRel, entry.Name)
			childDst := path.Join(curDstRel, entry.Name)
			if entry.Dir {
				if _, err := fc.Mkdirp(ctx, gatewayplugin.WorkspacePathParams{
					WorkspaceRef: dstWorkspaceRef,
					Host:         openedSrc.Host,
					Path:         childDst,
				}); err != nil {
					return fmt.Errorf("mkdirp %q: %w", childDst, err)
				}
				if err := walk(childSrc, childDst); err != nil {
					return err
				}
				continue
			}
			readRes, err := fc.ReadFile(ctx, gatewayplugin.WorkspaceReadFileParams{
				WorkspaceRef: openedSrc.WorkspaceRef,
				Host:         openedSrc.Host,
				Path:         childSrc,
				Encoding:     "base64",
			})
			if err != nil {
				return fmt.Errorf("read %q: %w", childSrc, err)
			}
			enc := readRes.Encoding
			if enc == "" {
				enc = "base64"
			}
			if _, err := fc.WriteFile(ctx, gatewayplugin.WorkspaceWriteFileParams{
				WorkspaceRef: dstWorkspaceRef,
				Host:         openedSrc.Host,
				Path:         childDst,
				Content:      readRes.Content,
				Encoding:     enc,
				Expect:       gatewayplugin.WorkspaceWriteExpect{Force: true},
			}); err != nil {
				return fmt.Errorf("write %q: %w", childDst, err)
			}
		}
		return nil
	}
	return walk(srcRel, dstRel)
}

func removeDirRecursive(
	ctx context.Context,
	fc workspaceclient.FileOpsClient,
	workspaceRef, host, targetRel string,
) (removedFiles int, removedDirs int, err error) {
	listed, err := fc.ListDir(ctx, gatewayplugin.WorkspaceListDirParams{
		WorkspaceRef: workspaceRef,
		Host:         host,
		Path:         targetRel,
	})
	if err != nil {
		return 0, 0, fmt.Errorf("list %q: %w", targetRel, err)
	}
	for _, entry := range listed.Entries {
		childRel := path.Join(targetRel, entry.Name)
		if entry.Dir {
			rf, rd, err := removeDirRecursive(ctx, fc, workspaceRef, host, childRel)
			if err != nil {
				return removedFiles + rf, removedDirs + rd, err
			}
			removedFiles += rf
			removedDirs += rd
			continue
		}
		res, err := fc.Remove(ctx, gatewayplugin.WorkspacePathParams{
			WorkspaceRef: workspaceRef,
			Host:         host,
			Path:         childRel,
		})
		if err != nil {
			return removedFiles, removedDirs, fmt.Errorf("remove file %q: %w", childRel, err)
		}
		if res.Removed {
			removedFiles++
		}
	}
	res, err := fc.Remove(ctx, gatewayplugin.WorkspacePathParams{
		WorkspaceRef: workspaceRef,
		Host:         host,
		Path:         targetRel,
	})
	if err != nil {
		return removedFiles, removedDirs, fmt.Errorf("remove dir %q: %w", targetRel, err)
	}
	if res.NotEmpty {
		return removedFiles, removedDirs, fmt.Errorf("directory %q remained non-empty after cleanup", targetRel)
	}
	if res.Removed {
		removedDirs++
	}
	return removedFiles, removedDirs, nil
}
