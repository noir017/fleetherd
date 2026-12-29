package handoff

import (
	"context"
	"encoding/base64"
	"fmt"
	"path"
	"path/filepath"
	"sort"
	"strings"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/artifacts"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/workspaceclient"
	"github.com/noir017/fleetherd/plugins/iteration/internal/worktree"
)

const (
	// DefaultStageMaxFileBytes is the single-file staging cap: what can be copied at all. Larger files are listed in
	// MANIFEST.md with a readable path.
	DefaultStageMaxFileBytes = workspaceclient.MaxFileBytes
	// DefaultStageMaxTotalBytes is the total staged bytes cap per task attempt (10 MiB).
	DefaultStageMaxTotalBytes = 10 * 1024 * 1024
	maxStageDirEntries        = 2000
)

// StageInputsRequest configures materializing accepted direct-prerequisite artifacts into worktree.StagedInputsRel/<task>/.
type StageInputsRequest struct {
	Host          string
	WorkDir       string
	RepoRoot      string
	GrantID       string
	Inputs        TaskInputs
	MaxFileBytes  int64
	MaxTotalBytes int64
}

// StageTaskInputs materializes accepted direct-prerequisite artifacts into read-only worktree.StagedInputsRel/<task>/
// inside WorkDir before the worker starts. Files already present with matching digest in WorkDir
// are referenced in place; oversized files are recorded in its MANIFEST.md with readable paths.
func (m *Manager) StageTaskInputs(ctx context.Context, req StageInputsRequest) (TaskInputs, error) {
	out := req.Inputs
	if len(out.Prerequisites) == 0 || m.ws == nil || strings.TrimSpace(req.WorkDir) == "" {
		return out, nil
	}
	fc, ok := m.ws.(workspaceclient.FileOpsClient)
	if !ok {
		return out, nil
	}

	host := strings.TrimSpace(req.Host)
	if host == "" {
		host = "local"
	}
	workDir := strings.TrimSpace(req.WorkDir)
	maxFileBytes := req.MaxFileBytes
	if maxFileBytes <= 0 || maxFileBytes > workspaceclient.MaxFileBytes {
		maxFileBytes = DefaultStageMaxFileBytes
	}
	maxTotalBytes := req.MaxTotalBytes
	if maxTotalBytes <= 0 {
		maxTotalBytes = DefaultStageMaxTotalBytes
	}

	if host == "local" {
		worktree.MakeLocalTreeWritable(filepath.Join(workDir, worktree.StagedInputsRel))
	}

	openedDst, err := fc.Open(ctx, gatewayplugin.WorkspaceOpenParams{
		Host:    host,
		Root:    workDir,
		GrantID: strings.TrimSpace(req.GrantID),
	})
	if err != nil {
		return out, fmt.Errorf("open target workspace for staging inputs: %w", err)
	}
	defer func() {
		_, _ = fc.Close(ctx, gatewayplugin.WorkspaceCloseParams{
			WorkspaceRef: openedDst.WorkspaceRef,
			Host:         openedDst.Host,
		})
	}()

	stagedAny := false
	var totalStaged int64

	for pi := range out.Prerequisites {
		p := &out.Prerequisites[pi]
		depSeg := sanitizeStageSegment(p.TaskID)
		depDir := path.Join(worktree.StagedInputsRel, depSeg)
		manifestRel := path.Join(depDir, "MANIFEST.md")

		depHasFiles := false
		var manifestLines []string
		manifestLines = append(manifestLines,
			fmt.Sprintf("# Prerequisite %s: %s (attempt #%d)", p.TaskID, p.Title, p.AttemptNo),
			"",
		)
		if strings.TrimSpace(p.Summary) != "" {
			manifestLines = append(manifestLines, "## Summary", "", strings.TrimSpace(p.Summary), "")
		}
		manifestLines = append(manifestLines, "## Artifacts", "")

		for ai := range p.Artifacts {
			entry := &p.Artifacts[ai]
			switch entry.Kind {
			case store.ArtifactKindGitCommit:
				manifestLines = append(manifestLines, fmt.Sprintf("- [git_commit] %s (refId=%s)", entry.CommitSHA, entry.RefID))
				continue
			case store.ArtifactKindLink:
				manifestLines = append(manifestLines, fmt.Sprintf("- [link] %s (refId=%s)", entry.LinkURL, entry.RefID))
				continue
			}
			if entry.NeedsRepair {
				manifestLines = append(manifestLines, fmt.Sprintf("- [%s] %s (unavailable: %s)", entry.Kind, entry.RelPath, entry.LastCheckNote))
				continue
			}

			art, gErr := m.store.GetArtifact(ctx, entry.RefID)
			if gErr != nil {
				out.Warnings = append(out.Warnings, fmt.Sprintf("stage %s/%s: %v", p.TaskID, entry.RefID, gErr))
				continue
			}

			// Skip copying when the artifact is already present in WorkDir with matching content.
			if inPlace, checkErr := m.artifactAlreadyInWorkspace(ctx, fc, openedDst, workDir, art, maxFileBytes); checkErr == nil && inPlace {
				entry.StagedPath = art.RelPath
				entry.InWorkspace = true
				manifestLines = append(manifestLines, fmt.Sprintf("- [%s] `%s` (already in workspace)", art.Kind, art.RelPath))
				continue
			}

			cleanRel, relErr := cleanStageRelPath(art.RelPath)
			if relErr != nil {
				out.Warnings = append(out.Warnings, fmt.Sprintf("stage %s/%s: %v", p.TaskID, entry.RefID, relErr))
				continue
			}

			if !depHasFiles {
				_ = removeStageDir(ctx, fc, openedDst.WorkspaceRef, openedDst.Host, depDir)
			}

			switch art.Kind {
			case store.ArtifactKindFile:
				written, oversized, sizeBytes, sErr := m.stageSingleFile(
					ctx, fc, openedDst, req.GrantID, art, path.Join(depDir, cleanRel), maxFileBytes, maxTotalBytes-totalStaged,
				)
				if sErr != nil {
					out.Warnings = append(out.Warnings, fmt.Sprintf("stage %s/%s (%s): %v", p.TaskID, entry.RefID, art.RelPath, sErr))
					continue
				}
				depHasFiles = true
				entry.SizeBytes = sizeBytes
				if oversized {
					entry.Oversized = true
					entry.ReadablePath = buildReadablePath(art)
					entry.ManifestPath = manifestRel
					manifestLines = append(manifestLines, fmt.Sprintf(
						"- [file] `%s` — oversized (%d bytes, not copied); readable at: `%s`",
						art.RelPath, sizeBytes, entry.ReadablePath,
					))
				} else {
					totalStaged += written
					entry.StagedPath = path.Join(depDir, cleanRel)
					manifestLines = append(manifestLines, fmt.Sprintf("- [file] `%s` (%d bytes, read-only)", entry.StagedPath, written))
				}

			case store.ArtifactKindDirectory:
				written, copiedCount, oversizedFiles, sErr := m.stageDirectory(
					ctx, fc, openedDst, req.GrantID, art, path.Join(depDir, cleanRel), maxFileBytes, maxTotalBytes-totalStaged,
				)
				if sErr != nil {
					out.Warnings = append(out.Warnings, fmt.Sprintf("stage %s/%s (%s): %v", p.TaskID, entry.RefID, art.RelPath, sErr))
					continue
				}
				depHasFiles = true
				totalStaged += written
				if copiedCount > 0 {
					entry.StagedPath = path.Join(depDir, cleanRel)
				}
				if len(oversizedFiles) > 0 {
					entry.Oversized = true
					entry.ReadablePath = buildReadablePath(art)
					entry.ManifestPath = manifestRel
					manifestLines = append(manifestLines, fmt.Sprintf(
						"- [directory] `%s` (%d file(s) staged, %d oversized not copied; full dir readable at: `%s`)",
						path.Join(depDir, cleanRel), copiedCount, len(oversizedFiles), entry.ReadablePath,
					))
					for _, ov := range oversizedFiles {
						manifestLines = append(manifestLines, fmt.Sprintf("  - oversized: `%s`", ov))
					}
				} else {
					manifestLines = append(manifestLines, fmt.Sprintf("- [directory] `%s` (%d file(s), read-only)", entry.StagedPath, copiedCount))
				}
			}
		}

		if depHasFiles {
			if _, mkErr := fc.Mkdirp(ctx, gatewayplugin.WorkspacePathParams{
				WorkspaceRef: openedDst.WorkspaceRef,
				Host:         openedDst.Host,
				Path:         depDir,
			}); mkErr == nil {
				// What was handed over may itself be called MANIFEST.md, and is not written over.
				manifestRel = freeStagePath(ctx, fc, openedDst, manifestRel)
				for ai := range p.Artifacts {
					if p.Artifacts[ai].ManifestPath != "" {
						p.Artifacts[ai].ManifestPath = manifestRel
					}
				}
				if _, wErr := fc.WriteFile(ctx, gatewayplugin.WorkspaceWriteFileParams{
					WorkspaceRef: openedDst.WorkspaceRef,
					Host:         openedDst.Host,
					Path:         manifestRel,
					Content:      strings.Join(manifestLines, "\n") + "\n",
					Encoding:     "utf8",
					Expect:       gatewayplugin.WorkspaceWriteExpect{Force: true},
				}); wErr != nil {
					out.Warnings = append(out.Warnings, fmt.Sprintf("stage %s: %v", manifestRel, wErr))
				}
			}
			stagedAny = true
		}
	}

	if stagedAny {
		repoRoot := strings.TrimSpace(req.RepoRoot)
		if repoRoot != "" {
			_ = worktree.EnsureGitInfoExclude(ctx, m.ws, host, repoRoot, req.GrantID, worktree.DefaultGitExcludePatterns...)
		}
		if host == "local" {
			worktree.MakeLocalTreeReadOnly(filepath.Join(workDir, worktree.StagedInputsRel))
		}
	}

	return out, nil
}

func (m *Manager) artifactAlreadyInWorkspace(
	ctx context.Context,
	fc workspaceclient.FileOpsClient,
	openedDst gatewayplugin.WorkspaceOpenResult,
	workDir string,
	art store.TaskArtifact,
	maxFileBytes int64,
) (bool, error) {
	if strings.TrimSpace(art.RelPath) == "" {
		return false, nil
	}
	st, err := fc.Stat(ctx, gatewayplugin.WorkspaceStatParams{
		WorkspaceRef:  openedDst.WorkspaceRef,
		Host:          openedDst.Host,
		Path:          art.RelPath,
		IncludeSHA256: art.Kind == store.ArtifactKindFile && art.Digest != "",
	})
	if err != nil || !st.Exists {
		return false, err
	}
	isDir := st.Dir != nil && *st.Dir
	sameRoot := store.NormalizeWorkspaceRoot(art.WorkspaceRoot) == store.NormalizeWorkspaceRoot(workDir)
	switch art.Kind {
	case store.ArtifactKindFile:
		if isDir {
			return false, nil
		}
		if sameRoot && art.LandedCommit == "" {
			return true, nil
		}
		if art.Digest != "" && st.SHA256 != "" {
			return st.SHA256 == art.Digest, nil
		}
		sizeBytes := statSize(st)
		if art.Digest != "" && sizeBytes <= maxFileBytes {
			rf, rErr := fc.ReadFile(ctx, gatewayplugin.WorkspaceReadFileParams{
				WorkspaceRef: openedDst.WorkspaceRef,
				Host:         openedDst.Host,
				Path:         art.RelPath,
				MaxBytes:     int(maxFileBytes),
				Encoding:     "base64",
			})
			if rErr == nil && rf.SHA256 == art.Digest {
				return true, nil
			}
		}
		return false, nil
	case store.ArtifactKindDirectory:
		if !isDir {
			return false, nil
		}
		return sameRoot || art.LandedCommit != "", nil
	default:
		return false, nil
	}
}

func statSize(st gatewayplugin.WorkspaceStatResult) int64 {
	if st.Size == nil {
		return 0
	}
	return *st.Size
}

func (m *Manager) stageSingleFile(
	ctx context.Context,
	fc workspaceclient.FileOpsClient,
	openedDst gatewayplugin.WorkspaceOpenResult,
	grantID string,
	art store.TaskArtifact,
	dstRel string,
	maxFileBytes, remainingBytes int64,
) (written int64, oversized bool, sizeBytes int64, err error) {
	openedSrc, cleanupSrc, err := m.openWorkspace(ctx, art.Host, art.WorkspaceRoot)
	if err != nil {
		return 0, false, 0, err
	}
	defer cleanupSrc()

	readPath := art.RelPath
	if art.LandedCommit != "" {
		snap, sErr := artifacts.OpenGitSnapshot(ctx, m.store, m.ws, openedSrc.WorkspaceRef, openedSrc.Host, grantID, art.LandedCommit)
		if sErr != nil {
			return 0, false, 0, sErr
		}
		defer snap.Close(ctx)
		readPath = snap.Path(art.RelPath)
	}

	st, err := fc.Stat(ctx, gatewayplugin.WorkspaceStatParams{
		WorkspaceRef: openedSrc.WorkspaceRef,
		Host:         openedSrc.Host,
		Path:         readPath,
	})
	if err != nil {
		return 0, false, 0, err
	}
	if !st.Exists || (st.Dir != nil && *st.Dir) {
		return 0, false, 0, fmt.Errorf("source file %q not found", art.RelPath)
	}
	sizeBytes = statSize(st)
	if sizeBytes > maxFileBytes || sizeBytes > remainingBytes {
		return 0, true, sizeBytes, nil
	}

	rf, err := fc.ReadFile(ctx, gatewayplugin.WorkspaceReadFileParams{
		WorkspaceRef: openedSrc.WorkspaceRef,
		Host:         openedSrc.Host,
		Path:         readPath,
		MaxBytes:     int(maxFileBytes),
		Encoding:     "base64",
	})
	if err != nil {
		return 0, false, sizeBytes, err
	}
	if err := writeStagedFile(ctx, fc, openedDst, dstRel, rf); err != nil {
		return 0, false, sizeBytes, err
	}
	return sizeBytes, false, sizeBytes, nil
}

func (m *Manager) stageDirectory(
	ctx context.Context,
	fc workspaceclient.FileOpsClient,
	openedDst gatewayplugin.WorkspaceOpenResult,
	grantID string,
	art store.TaskArtifact,
	dstDirRel string,
	maxFileBytes, remainingBytes int64,
) (written int64, copiedCount int, oversizedFiles []string, err error) {
	openedSrc, cleanupSrc, err := m.openWorkspace(ctx, art.Host, art.WorkspaceRoot)
	if err != nil {
		return 0, 0, nil, err
	}
	defer cleanupSrc()

	srcRoot := art.RelPath
	if art.LandedCommit != "" {
		snap, sErr := artifacts.OpenGitSnapshot(ctx, m.store, m.ws, openedSrc.WorkspaceRef, openedSrc.Host, grantID, art.LandedCommit)
		if sErr != nil {
			return 0, 0, nil, sErr
		}
		defer snap.Close(ctx)
		srcRoot = snap.Path(art.RelPath)
	}

	files, walkErr := listSourceDirFiles(ctx, fc, openedSrc.WorkspaceRef, openedSrc.Host, srcRoot)
	if walkErr != nil {
		return 0, 0, nil, walkErr
	}
	for _, sub := range files {
		srcPath := path.Join(srcRoot, sub)
		st, stErr := fc.Stat(ctx, gatewayplugin.WorkspaceStatParams{
			WorkspaceRef: openedSrc.WorkspaceRef,
			Host:         openedSrc.Host,
			Path:         srcPath,
		})
		if stErr != nil || !st.Exists || (st.Dir != nil && *st.Dir) {
			continue
		}
		sz := statSize(st)
		if sz > maxFileBytes || written+sz > remainingBytes {
			oversizedFiles = append(oversizedFiles, fmt.Sprintf("%s (%d bytes)", path.Join(art.RelPath, sub), sz))
			continue
		}
		rf, rErr := fc.ReadFile(ctx, gatewayplugin.WorkspaceReadFileParams{
			WorkspaceRef: openedSrc.WorkspaceRef,
			Host:         openedSrc.Host,
			Path:         srcPath,
			MaxBytes:     int(maxFileBytes),
			Encoding:     "base64",
		})
		if rErr != nil {
			oversizedFiles = append(oversizedFiles, fmt.Sprintf("%s (%d bytes)", path.Join(art.RelPath, sub), sz))
			continue
		}
		if wErr := writeStagedFile(ctx, fc, openedDst, path.Join(dstDirRel, sub), rf); wErr != nil {
			return written, copiedCount, oversizedFiles, wErr
		}
		written += sz
		copiedCount++
	}
	return written, copiedCount, oversizedFiles, nil
}

func writeStagedFile(
	ctx context.Context,
	fc workspaceclient.FileOpsClient,
	openedDst gatewayplugin.WorkspaceOpenResult,
	dstRel string,
	rf gatewayplugin.WorkspaceReadFileResult,
) error {
	parent := path.Dir(dstRel)
	if parent != "" && parent != "." {
		if _, err := fc.Mkdirp(ctx, gatewayplugin.WorkspacePathParams{
			WorkspaceRef: openedDst.WorkspaceRef,
			Host:         openedDst.Host,
			Path:         parent,
		}); err != nil {
			return err
		}
	}
	enc := rf.Encoding
	content := rf.Content
	if enc != "base64" && enc != "utf8" {
		enc = "base64"
		content = base64.StdEncoding.EncodeToString([]byte(rf.Content))
	}
	_, err := fc.WriteFile(ctx, gatewayplugin.WorkspaceWriteFileParams{
		WorkspaceRef: openedDst.WorkspaceRef,
		Host:         openedDst.Host,
		Path:         dstRel,
		Content:      content,
		Encoding:     enc,
		Expect:       gatewayplugin.WorkspaceWriteExpect{Force: true},
	})
	return err
}

func listSourceDirFiles(
	ctx context.Context,
	fc workspaceclient.FileOpsClient,
	wsRef, host, rootRel string,
) ([]string, error) {
	type item struct {
		abs string
		sub string
	}
	queue := []item{{abs: rootRel, sub: ""}}
	var files []string
	seen := 0
	for len(queue) > 0 {
		cur := queue[0]
		queue = queue[1:]
		res, err := fc.ListDir(ctx, gatewayplugin.WorkspaceListDirParams{
			WorkspaceRef: wsRef,
			Host:         host,
			Path:         cur.abs,
		})
		if err != nil {
			return nil, err
		}
		for _, e := range res.Entries {
			seen++
			if seen > maxStageDirEntries {
				return files, nil
			}
			nextSub := e.Name
			if cur.sub != "" {
				nextSub = path.Join(cur.sub, e.Name)
			}
			nextAbs := path.Join(cur.abs, e.Name)
			if e.Dir {
				queue = append(queue, item{abs: nextAbs, sub: nextSub})
			} else {
				files = append(files, nextSub)
			}
		}
	}
	sort.Strings(files)
	return files, nil
}

// freeStagePath returns rel, or the first of rel-1, rel-2 ... (before its extension) where nothing is.
func freeStagePath(ctx context.Context, fc workspaceclient.FileOpsClient, ws gatewayplugin.WorkspaceOpenResult, rel string) string {
	ext := path.Ext(rel)
	free := rel
	for n := 1; ; n++ {
		st, err := fc.Stat(ctx, gatewayplugin.WorkspaceStatParams{WorkspaceRef: ws.WorkspaceRef, Host: ws.Host, Path: free})
		if err != nil || !st.Exists {
			return free
		}
		free = fmt.Sprintf("%s-%d%s", strings.TrimSuffix(rel, ext), n, ext)
	}
}

func removeStageDir(ctx context.Context, fc workspaceclient.FileOpsClient, wsRef, host, rel string) error {
	st, err := fc.Stat(ctx, gatewayplugin.WorkspaceStatParams{
		WorkspaceRef: wsRef,
		Host:         host,
		Path:         rel,
	})
	if err != nil || !st.Exists {
		return err
	}
	if st.Dir == nil || !*st.Dir {
		_, err = fc.Remove(ctx, gatewayplugin.WorkspacePathParams{WorkspaceRef: wsRef, Host: host, Path: rel})
		return err
	}
	res, err := fc.ListDir(ctx, gatewayplugin.WorkspaceListDirParams{WorkspaceRef: wsRef, Host: host, Path: rel})
	if err != nil {
		return err
	}
	for _, e := range res.Entries {
		child := path.Join(rel, e.Name)
		if e.Dir {
			_ = removeStageDir(ctx, fc, wsRef, host, child)
		} else {
			_, _ = fc.Remove(ctx, gatewayplugin.WorkspacePathParams{WorkspaceRef: wsRef, Host: host, Path: child})
		}
	}
	_, err = fc.Remove(ctx, gatewayplugin.WorkspacePathParams{WorkspaceRef: wsRef, Host: host, Path: rel})
	return err
}

func sanitizeStageSegment(taskID string) string {
	var b strings.Builder
	for _, r := range strings.TrimSpace(taskID) {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' || r == '.' {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	s := strings.Trim(b.String(), ".")
	if s == "" || s == "." || s == ".." {
		return "task"
	}
	return s
}

func cleanStageRelPath(rel string) (string, error) {
	norm := strings.ReplaceAll(strings.TrimSpace(rel), "\\", "/")
	if norm == "" || strings.HasPrefix(norm, "/") {
		return "", fmt.Errorf("invalid relative artifact path %q", rel)
	}
	clean := path.Clean(norm)
	if clean == "." || clean == ".." || strings.HasPrefix(clean, "../") {
		return "", fmt.Errorf("artifact path %q escapes inputs dir", rel)
	}
	return clean, nil
}

func buildReadablePath(art store.TaskArtifact) string {
	if art.LandedCommit != "" {
		short := art.LandedCommit
		if len(short) > 12 {
			short = short[:12]
		}
		return fmt.Sprintf("git -C %s show %s:%s", art.WorkspaceRoot, short, art.RelPath)
	}
	if art.WorkspaceRoot != "" {
		return path.Join(art.WorkspaceRoot, art.RelPath)
	}
	return art.RelPath
}
