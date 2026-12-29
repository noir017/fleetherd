package artifacts

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/url"
	"path"
	"path/filepath"
	"sort"
	"strings"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/workspaceclient"
)

const maxDirectoryWalkEntries = 2000

var (
	ErrInvalidArtifact   = errors.New("invalid artifact input")
	ErrCrossIterationRef = errors.New("artifact does not belong to requested iteration")
)

type RegisterInput struct {
	IterationID   string `json:"iterationId"`
	TaskID        string `json:"taskId"`
	AttemptNo     int    `json:"attemptNo,omitempty"`
	Kind          string `json:"kind"`
	Title         string `json:"title,omitempty"`
	Host          string `json:"host,omitempty"`
	WorkspaceRoot string `json:"workspaceRoot,omitempty"`
	RelPath       string `json:"relPath,omitempty"`
	CommitSHA     string `json:"commitSha,omitempty"`
	LinkURL       string `json:"linkUrl,omitempty"`
}

type VerifyInput struct {
	IterationID string `json:"iterationId"`
	RefID       string `json:"refId"`
}

type VerifyResult struct {
	Artifact    store.TaskArtifact `json:"artifact"`
	Status      string             `json:"status"`
	NeedsRepair bool               `json:"needsRepair"`
	Reason      string             `json:"reason,omitempty"`
}

type Manager struct {
	store *store.Store
	ws    workspaceclient.Client
}

func NewManager(st *store.Store, ws workspaceclient.Client) *Manager {
	return &Manager{store: st, ws: ws}
}

func newRefID() (string, error) {
	var buf [12]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return "", fmt.Errorf("generate artifact ref id: %w", err)
	}
	return "art_" + hex.EncodeToString(buf[:]), nil
}

func validateRelativePath(rel string) (string, error) {
	trimmed := strings.TrimSpace(rel)
	if trimmed == "" || strings.ContainsRune(trimmed, 0) {
		return "", fmt.Errorf("%w: relPath is required", ErrInvalidArtifact)
	}
	normalized := strings.ReplaceAll(trimmed, "\\", "/")
	if strings.HasPrefix(normalized, "/") || strings.HasPrefix(normalized, "~/") || (len(normalized) >= 2 && normalized[1] == ':') {
		return "", fmt.Errorf("%w: relPath %q is outside the task working directory (absolute paths are not allowed; write deliverables inside your working directory and submit relative paths)", ErrInvalidArtifact, rel)
	}
	clean := path.Clean(normalized)
	if clean == "." || clean == ".." || strings.HasPrefix(clean, "../") {
		return "", fmt.Errorf("%w: relPath %q escapes the task working directory; write deliverables inside your working directory and submit relative paths", ErrInvalidArtifact, rel)
	}
	return clean, nil
}

// ensureLocalPathContained rejects symlinks or resolved paths that point outside workspaceRoot.
func ensureLocalPathContained(host, workspaceRoot, rel string) error {
	if host != "" && host != "local" {
		return nil
	}
	if strings.TrimSpace(workspaceRoot) == "" {
		return nil
	}
	rootEval, err := filepath.EvalSymlinks(workspaceRoot)
	if err != nil {
		rootEval = filepath.Clean(workspaceRoot)
	}
	targetAbs := filepath.Join(workspaceRoot, filepath.FromSlash(rel))
	targetEval, err := filepath.EvalSymlinks(targetAbs)
	if err != nil {
		return nil
	}
	relCheck, err := filepath.Rel(rootEval, targetEval)
	if err != nil || relCheck == ".." || strings.HasPrefix(relCheck, ".."+string(filepath.Separator)) {
		return fmt.Errorf("%w: artifact %q resolves outside the task working directory (%s)", ErrInvalidArtifact, rel, workspaceRoot)
	}
	return nil
}

func validateLinkURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	u, err := url.Parse(trimmed)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return "", fmt.Errorf("%w: linkUrl must be a valid http(s) URL", ErrInvalidArtifact)
	}
	return u.String(), nil
}

func sha256String(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func (m *Manager) Register(ctx context.Context, in RegisterInput) (store.TaskArtifact, error) {
	if strings.TrimSpace(in.IterationID) == "" || strings.TrimSpace(in.TaskID) == "" {
		return store.TaskArtifact{}, fmt.Errorf("%w: iterationId and taskId are required", ErrInvalidArtifact)
	}
	// Verify task exists in this exact iteration before creating an artifact reference.
	if _, err := m.store.GetTask(ctx, in.IterationID, in.TaskID); err != nil {
		return store.TaskArtifact{}, err
	}

	refID, err := newRefID()
	if err != nil {
		return store.TaskArtifact{}, err
	}

	art := store.TaskArtifact{
		RefID:       refID,
		IterationID: in.IterationID,
		TaskID:      in.TaskID,
		AttemptNo:   in.AttemptNo,
		Kind:        in.Kind,
		Title:       strings.TrimSpace(in.Title),
		Status:      store.ArtifactStatusVerified,
	}

	switch in.Kind {
	case store.ArtifactKindFile:
		if err := m.populateFileArtifact(ctx, &art, in); err != nil {
			return store.TaskArtifact{}, err
		}
	case store.ArtifactKindDirectory:
		if err := m.populateDirectoryArtifact(ctx, &art, in); err != nil {
			return store.TaskArtifact{}, err
		}
	case store.ArtifactKindGitCommit:
		if err := m.populateGitCommitArtifact(ctx, &art, in); err != nil {
			return store.TaskArtifact{}, err
		}
	case store.ArtifactKindLink:
		normalizedURL, err := validateLinkURL(in.LinkURL)
		if err != nil {
			return store.TaskArtifact{}, err
		}
		art.LinkURL = normalizedURL
		art.Digest = sha256String(normalizedURL)
	default:
		return store.TaskArtifact{}, fmt.Errorf("%w: unsupported artifact kind %q", ErrInvalidArtifact, in.Kind)
	}

	return m.store.InsertArtifact(ctx, art)
}

func (m *Manager) Verify(ctx context.Context, in VerifyInput) (VerifyResult, error) {
	art, err := m.store.GetArtifact(ctx, in.RefID)
	if err != nil {
		return VerifyResult{}, err
	}
	if art.IterationID != in.IterationID {
		return VerifyResult{}, ErrCrossIterationRef
	}

	status, note, err := m.inspectArtifact(ctx, art)
	if err != nil {
		return VerifyResult{}, err
	}
	if status == store.ArtifactStatusMissing && art.LandedCommit == "" &&
		(art.Kind == store.ArtifactKindFile || art.Kind == store.ArtifactKindDirectory || art.Kind == store.ArtifactKindGitCommit) {
		if backfilled, ok, berr := m.BackfillArtifact(ctx, art); berr == nil && ok {
			art = backfilled
			status, note, err = m.inspectArtifact(ctx, art)
			if err != nil {
				return VerifyResult{}, err
			}
		}
	}
	updated, err := m.store.UpdateArtifactVerification(ctx, art.RefID, status, note)
	if err != nil {
		return VerifyResult{}, err
	}
	return VerifyResult{
		Artifact:    updated,
		Status:      status,
		NeedsRepair: status != store.ArtifactStatusVerified,
		Reason:      note,
	}, nil
}

func (m *Manager) Get(ctx context.Context, iterationID, refID string) (store.TaskArtifact, error) {
	art, err := m.store.GetArtifact(ctx, refID)
	if err != nil {
		return store.TaskArtifact{}, err
	}
	if art.IterationID != iterationID {
		return store.TaskArtifact{}, ErrCrossIterationRef
	}
	return art, nil
}

func (m *Manager) List(ctx context.Context, iterationID, taskID string) ([]store.TaskArtifact, error) {
	return m.store.ListArtifacts(ctx, iterationID, taskID)
}

func (m *Manager) openWorkspace(ctx context.Context, host, root string) (gatewayplugin.WorkspaceOpenResult, func(), error) {
	if strings.TrimSpace(host) == "" || strings.TrimSpace(root) == "" {
		return gatewayplugin.WorkspaceOpenResult{}, func() {}, fmt.Errorf("%w: host and workspaceRoot are required", ErrInvalidArtifact)
	}
	opened, err := m.ws.Open(ctx, gatewayplugin.WorkspaceOpenParams{Host: host, Root: root})
	if err != nil {
		return gatewayplugin.WorkspaceOpenResult{}, func() {}, err
	}
	cleanup := func() {
		_, _ = m.ws.Close(ctx, gatewayplugin.WorkspaceCloseParams{
			WorkspaceRef: opened.WorkspaceRef,
			Host:         opened.Host,
		})
	}
	return opened, cleanup, nil
}

func (m *Manager) populateFileArtifact(ctx context.Context, art *store.TaskArtifact, in RegisterInput) error {
	rel, err := validateRelativePath(in.RelPath)
	if err != nil {
		return err
	}
	opened, cleanup, err := m.openWorkspace(ctx, in.Host, in.WorkspaceRoot)
	if err != nil {
		return err
	}
	defer cleanup()

	st, err := m.ws.Stat(ctx, gatewayplugin.WorkspaceStatParams{
		WorkspaceRef:  opened.WorkspaceRef,
		Host:          opened.Host,
		Path:          rel,
		IncludeSHA256: true,
	})
	if err != nil {
		return err
	}
	if !st.Exists || (st.Dir != nil && *st.Dir) {
		return fmt.Errorf("%w: file %q does not exist", ErrInvalidArtifact, rel)
	}
	if err := ensureLocalPathContained(opened.Host, opened.Root, rel); err != nil {
		return err
	}
	art.Host = opened.Host
	art.WorkspaceRoot = opened.Root
	art.RelPath = rel
	art.Digest = st.SHA256
	if st.Size != nil {
		art.SizeBytes = *st.Size
	}
	if st.MtimeMs != nil {
		art.MtimeMs = int64(*st.MtimeMs)
	}
	art.FileCount = 1
	return nil
}

func (m *Manager) populateDirectoryArtifact(ctx context.Context, art *store.TaskArtifact, in RegisterInput) error {
	rel, err := validateRelativePath(in.RelPath)
	if err != nil {
		return err
	}
	opened, cleanup, err := m.openWorkspace(ctx, in.Host, in.WorkspaceRoot)
	if err != nil {
		return err
	}
	defer cleanup()

	digest, fileCount, totalBytes, exists, err := m.computeDirectoryDigest(ctx, opened, rel)
	if err != nil {
		return err
	}
	if !exists {
		return fmt.Errorf("%w: directory %q does not exist", ErrInvalidArtifact, rel)
	}
	if err := ensureLocalPathContained(opened.Host, opened.Root, rel); err != nil {
		return err
	}
	art.Host = opened.Host
	art.WorkspaceRoot = opened.Root
	art.RelPath = rel
	art.Digest = digest
	art.FileCount = fileCount
	art.SizeBytes = totalBytes
	return nil
}

func (m *Manager) populateGitCommitArtifact(ctx context.Context, art *store.TaskArtifact, in RegisterInput) error {
	commitRef := strings.TrimSpace(in.CommitSHA)
	if commitRef == "" {
		return fmt.Errorf("%w: commitSha is required", ErrInvalidArtifact)
	}
	opened, cleanup, err := m.openWorkspace(ctx, in.Host, in.WorkspaceRoot)
	if err != nil {
		return err
	}
	defer cleanup()

	res, err := m.ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
		WorkspaceRef: opened.WorkspaceRef,
		Host:         opened.Host,
		Args:         []string{"rev-parse", "--verify", commitRef + "^{commit}"},
	})
	if err != nil {
		return err
	}
	if res.ExitCode == nil || *res.ExitCode != 0 {
		return fmt.Errorf("%w: commit %q not found", ErrInvalidArtifact, commitRef)
	}
	sha := strings.TrimSpace(res.Stdout)
	art.Host = opened.Host
	art.WorkspaceRoot = opened.Root
	art.CommitSHA = sha
	art.Digest = sha
	return nil
}

func (m *Manager) computeDirectoryDigest(
	ctx context.Context,
	opened gatewayplugin.WorkspaceOpenResult,
	dirRel string,
) (string, int, int64, bool, error) {
	st, err := m.ws.Stat(ctx, gatewayplugin.WorkspaceStatParams{
		WorkspaceRef: opened.WorkspaceRef,
		Host:         opened.Host,
		Path:         dirRel,
	})
	if err != nil {
		return "", 0, 0, false, err
	}
	if !st.Exists || st.Dir == nil || !*st.Dir {
		return "", 0, 0, false, nil
	}

	var lines []string
	var totalBytes int64
	var walk func(cur string) error
	walk = func(cur string) error {
		listed, err := m.ws.ListDir(ctx, gatewayplugin.WorkspaceListDirParams{
			WorkspaceRef: opened.WorkspaceRef,
			Host:         opened.Host,
			Path:         cur,
		})
		if err != nil {
			return err
		}
		entries := append([]gatewayplugin.WorkspaceDirEntry(nil), listed.Entries...)
		sort.Slice(entries, func(i, j int) bool { return entries[i].Name < entries[j].Name })
		for _, entry := range entries {
			if len(lines) >= maxDirectoryWalkEntries {
				return fmt.Errorf("%w: directory exceeds %d entries", ErrInvalidArtifact, maxDirectoryWalkEntries)
			}
			child := path.Join(cur, entry.Name)
			if entry.Dir {
				if err := walk(child); err != nil {
					return err
				}
				continue
			}
			fst, err := m.ws.Stat(ctx, gatewayplugin.WorkspaceStatParams{
				WorkspaceRef:  opened.WorkspaceRef,
				Host:          opened.Host,
				Path:          child,
				IncludeSHA256: true,
			})
			if err != nil {
				return err
			}
			var sz int64
			if fst.Size != nil {
				sz = *fst.Size
			}
			totalBytes += sz
			relChild := strings.TrimPrefix(child, dirRel+"/")
			lines = append(lines, fmt.Sprintf("%s:%d:%s", relChild, sz, fst.SHA256))
		}
		return nil
	}
	if err := walk(dirRel); err != nil {
		return "", 0, 0, false, err
	}
	sort.Strings(lines)
	return sha256String(strings.Join(lines, "\n")), len(lines), totalBytes, true, nil
}

// unavailable tells a workspace that is gone from one nobody could reach just now: only the first is about the artifact.
func unavailable(err error) (string, string, error) {
	var rpc *gatewayplugin.RPCError
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) || errors.As(err, &rpc) &&
		(rpc.Code == gatewayplugin.ErrCodeConnectionClosed || rpc.Code == gatewayplugin.ErrCodeRequestCancelled || rpc.Code == gatewayplugin.ErrCodeRequestTimeout) {
		return "", "", err
	}
	return store.ArtifactStatusMissing, fmt.Sprintf("workspace unavailable: %v", err), nil
}

func (m *Manager) inspectArtifact(ctx context.Context, art store.TaskArtifact) (string, string, error) {
	switch art.Kind {
	case store.ArtifactKindLink:
		if _, err := validateLinkURL(art.LinkURL); err != nil {
			return store.ArtifactStatusMissing, "invalid or empty link url", nil
		}
		return store.ArtifactStatusVerified, "", nil
	}
	if art.LandedCommit != "" {
		return m.inspectGitBackedArtifact(ctx, art)
	}

	switch art.Kind {
	case store.ArtifactKindFile:
		opened, cleanup, err := m.openWorkspace(ctx, art.Host, art.WorkspaceRoot)
		if err != nil {
			return unavailable(err)
		}
		defer cleanup()
		st, err := m.ws.Stat(ctx, gatewayplugin.WorkspaceStatParams{
			WorkspaceRef:  opened.WorkspaceRef,
			Host:          opened.Host,
			Path:          art.RelPath,
			IncludeSHA256: true,
		})
		if err != nil {
			return "", "", err
		}
		if !st.Exists || (st.Dir != nil && *st.Dir) {
			return store.ArtifactStatusMissing, "file is missing", nil
		}
		if st.SHA256 != art.Digest {
			return store.ArtifactStatusReplaced, fmt.Sprintf("digest changed: expected %s, got %s", art.Digest, st.SHA256), nil
		}
		return store.ArtifactStatusVerified, "", nil

	case store.ArtifactKindDirectory:
		opened, cleanup, err := m.openWorkspace(ctx, art.Host, art.WorkspaceRoot)
		if err != nil {
			return unavailable(err)
		}
		defer cleanup()
		digest, _, _, exists, err := m.computeDirectoryDigest(ctx, opened, art.RelPath)
		if err != nil {
			return "", "", err
		}
		if !exists {
			return store.ArtifactStatusMissing, "directory is missing", nil
		}
		if digest != art.Digest {
			return store.ArtifactStatusReplaced, "directory contents changed", nil
		}
		return store.ArtifactStatusVerified, "", nil

	case store.ArtifactKindGitCommit:
		opened, cleanup, err := m.openWorkspace(ctx, art.Host, art.WorkspaceRoot)
		if err != nil {
			return unavailable(err)
		}
		defer cleanup()
		res, err := m.ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
			WorkspaceRef: opened.WorkspaceRef,
			Host:         opened.Host,
			Args:         []string{"cat-file", "-t", art.CommitSHA},
		})
		if err != nil {
			return "", "", err
		}
		if res.ExitCode == nil || *res.ExitCode != 0 || strings.TrimSpace(res.Stdout) != "commit" {
			return store.ArtifactStatusMissing, "git commit object is missing", nil
		}
		return store.ArtifactStatusVerified, "", nil

	default:
		return store.ArtifactStatusNeedsRepair, fmt.Sprintf("unknown artifact kind %q", art.Kind), nil
	}
}
