package handoff

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"path"
	"sort"
	"strings"
	"unicode/utf8"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/artifacts"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/workspaceclient"
)

const (
	DefaultMaxSummaryRunes = 800
	DefaultMaxReadBytes    = 256 * 1024
	MaxAllowedReadBytes    = 512 * 1024
)

var (
	ErrInvalidInput            = errors.New("invalid handoff input")
	ErrCrossIterationRef       = artifacts.ErrCrossIterationRef
	ErrNotDirectPrerequisite   = errors.New("artifact does not belong to a direct prerequisite")
	ErrStaleHandoff            = errors.New("stale prerequisite handoff")
	ErrUpstreamReopened        = errors.New("upstream prerequisite was reopened")
	ErrPrerequisiteNotAccepted = errors.New("upstream prerequisite is not accepted")
	ErrArtifactSuperseded      = errors.New("artifact belongs to a superseded version or attempt")
	ErrArtifactMissing         = errors.New("artifact is missing")
	ErrArtifactReplaced        = errors.New("artifact content was replaced")
	ErrWorkspaceUnavailable    = errors.New("workspace client is unavailable")
)

// GetTaskInputsRequest configures downstream task input assembly for I08 and RPC callers.
type GetTaskInputsRequest struct {
	IterationID     string `json:"iterationId"`
	TaskID          string `json:"taskId"`
	BindAttemptNo   int    `json:"bindAttemptNo,omitempty"`
	MaxSummaryRunes int    `json:"maxSummaryRunes,omitempty"`
	SkipVerify      bool   `json:"skipVerify,omitempty"`
}

// ArtifactEntry is a stable reference to an upstream artifact without inlining full content.
type ArtifactEntry struct {
	RefID         string `json:"refId"`
	Kind          string `json:"kind"`
	Title         string `json:"title,omitempty"`
	AttemptNo     int    `json:"attemptNo"`
	Digest        string `json:"digest"`
	RelPath       string `json:"relPath,omitempty"`
	CommitSHA     string `json:"commitSha,omitempty"`
	LinkURL       string `json:"linkUrl,omitempty"`
	SizeBytes     int64  `json:"sizeBytes,omitempty"`
	FileCount     int    `json:"fileCount,omitempty"`
	Status        string `json:"status"`
	NeedsRepair   bool   `json:"needsRepair,omitempty"`
	LastCheckNote string `json:"lastCheckNote,omitempty"`
	StagedPath    string `json:"stagedPath,omitempty"`
	InWorkspace   bool   `json:"inWorkspace,omitempty"`
	Oversized     bool   `json:"oversized,omitempty"`
	ReadablePath  string `json:"readablePath,omitempty"`
	ManifestPath  string `json:"manifestPath,omitempty"`
}

// PrerequisiteDelivery holds the accepted summary and artifact entry points of one direct prerequisite.
type PrerequisiteDelivery struct {
	TaskID               string          `json:"taskId"`
	Title                string          `json:"title"`
	TaskVersion          int64           `json:"taskVersion"`
	AttemptNo            int             `json:"attemptNo"`
	Summary              string          `json:"summary"`
	SummaryTruncated     bool            `json:"summaryTruncated,omitempty"`
	SummaryOriginalRunes int             `json:"summaryOriginalRunes,omitempty"`
	TruncationNote       string          `json:"truncationNote,omitempty"`
	Artifacts            []ArtifactEntry `json:"artifacts"`
}

// ExcludedPrerequisite explains why a direct prerequisite was not delivered.
type ExcludedPrerequisite struct {
	TaskID       string            `json:"taskId"`
	Title        string            `json:"title,omitempty"`
	Status       domain.TaskStatus `json:"status"`
	NeedsRecheck bool              `json:"needsRecheck,omitempty"`
	Reason       string            `json:"reason"`
}

// TaskInputs is the complete handoff payload handed to a downstream task before execution.
type TaskInputs struct {
	IterationID         string                 `json:"iterationId"`
	TaskID              string                 `json:"taskId"`
	BoundAttemptNo      int                    `json:"boundAttemptNo,omitempty"`
	NeedsRecheck        bool                   `json:"needsRecheck,omitempty"`
	RecheckReason       string                 `json:"recheckReason,omitempty"`
	RecheckSourceTaskID string                 `json:"recheckSourceTaskId,omitempty"`
	HasStaleInputs      bool                   `json:"hasStaleInputs,omitempty"`
	Prerequisites       []PrerequisiteDelivery `json:"prerequisites"`
	Excluded            []ExcludedPrerequisite `json:"excluded,omitempty"`
	Warnings            []string               `json:"warnings,omitempty"`
}

// CheckFreshnessRequest verifies whether a downstream task attempt's bound inputs are still valid.
type CheckFreshnessRequest struct {
	IterationID string `json:"iterationId"`
	TaskID      string `json:"taskId"`
	AttemptNo   int    `json:"attemptNo"`
	SkipVerify  bool   `json:"skipVerify,omitempty"`
}

// FreshnessIssue describes one detected upstream change or artifact mismatch.
type FreshnessIssue struct {
	Code           string `json:"code"`
	UpstreamTaskID string `json:"upstreamTaskId,omitempty"`
	RefID          string `json:"refId,omitempty"`
	Detail         string `json:"detail"`
}

// FreshnessReport reports whether a downstream task's bound upstream inputs remain valid.
type FreshnessReport struct {
	IterationID         string           `json:"iterationId"`
	TaskID              string           `json:"taskId"`
	AttemptNo           int              `json:"attemptNo"`
	Fresh               bool             `json:"fresh"`
	NeedsRecheck        bool             `json:"needsRecheck,omitempty"`
	RecheckReason       string           `json:"recheckReason,omitempty"`
	RecheckSourceTaskID string           `json:"recheckSourceTaskId,omitempty"`
	Issues              []FreshnessIssue `json:"issues,omitempty"`
}

// ReadArtifactRequest fetches content for one direct prerequisite artifact on demand.
type ReadArtifactRequest struct {
	IterationID string `json:"iterationId"`
	TaskID      string `json:"taskId"`
	AttemptNo   int    `json:"attemptNo,omitempty"`
	RefID       string `json:"refId"`
	SubPath     string `json:"subPath,omitempty"`
	MaxBytes    int    `json:"maxBytes,omitempty"`
}

// ReadArtifactResult returns verified on-demand content or directory/link entry info.
type ReadArtifactResult struct {
	RefID     string                            `json:"refId"`
	TaskID    string                            `json:"taskId"`
	AttemptNo int                               `json:"attemptNo"`
	Kind      string                            `json:"kind"`
	Title     string                            `json:"title,omitempty"`
	Digest    string                            `json:"digest"`
	RelPath   string                            `json:"relPath,omitempty"`
	CommitSHA string                            `json:"commitSha,omitempty"`
	LinkURL   string                            `json:"linkUrl,omitempty"`
	Content   string                            `json:"content,omitempty"`
	Encoding  string                            `json:"encoding,omitempty"`
	Truncated bool                              `json:"truncated,omitempty"`
	Entries   []gatewayplugin.WorkspaceDirEntry `json:"entries,omitempty"`
}

// Manager coordinates accepted prerequisite delivery, freshness checks, and on-demand artifact reads.
type Manager struct {
	store     *store.Store
	ws        workspaceclient.Client
	artifacts *artifacts.Manager
}

// NewManager creates a handoff Manager. ws may be nil when only summary/link metadata is needed.
func NewManager(st *store.Store, ws workspaceclient.Client) *Manager {
	var artMgr *artifacts.Manager
	if ws != nil {
		artMgr = artifacts.NewManager(st, ws)
	}
	return &Manager{
		store:     st,
		ws:        ws,
		artifacts: artMgr,
	}
}

// GetTaskInputs builds the input bundle for a downstream task from its accepted direct prerequisites only.
// Non-accepted direct prerequisites and transitive (grandparent) ancestors are never included.
// When req.BindAttemptNo > 0, the exact accepted upstream versions and artifact digests are persisted
// so later reopen or replacement can be detected by CheckFreshness and ReadArtifact.
func (m *Manager) GetTaskInputs(ctx context.Context, req GetTaskInputsRequest) (TaskInputs, error) {
	if strings.TrimSpace(req.IterationID) == "" || strings.TrimSpace(req.TaskID) == "" {
		return TaskInputs{}, fmt.Errorf("%w: iterationId and taskId are required", ErrInvalidInput)
	}
	if req.BindAttemptNo < 0 {
		return TaskInputs{}, fmt.Errorf("%w: bindAttemptNo cannot be negative", ErrInvalidInput)
	}

	task, err := m.store.GetTask(ctx, req.IterationID, req.TaskID)
	if err != nil {
		return TaskInputs{}, err
	}

	maxRunes := req.MaxSummaryRunes
	if maxRunes <= 0 {
		maxRunes = DefaultMaxSummaryRunes
	}

	directIDs, err := m.store.ListDirectPrerequisiteIDs(ctx, req.IterationID, req.TaskID)
	if err != nil {
		return TaskInputs{}, err
	}

	result := TaskInputs{
		IterationID:         req.IterationID,
		TaskID:              req.TaskID,
		BoundAttemptNo:      req.BindAttemptNo,
		NeedsRecheck:        task.NeedsRecheck,
		RecheckReason:       task.RecheckReason,
		RecheckSourceTaskID: task.RecheckSourceID,
		HasStaleInputs:      task.NeedsRecheck,
		Prerequisites:       make([]PrerequisiteDelivery, 0, len(directIDs)),
	}
	if task.NeedsRecheck {
		result.Warnings = append(result.Warnings,
			fmt.Sprintf("task %s is marked needs_recheck (source=%s): %s", task.ID, task.RecheckSourceID, task.RecheckReason))
	}

	type loadedPrereq struct {
		task domain.Task
	}
	loaded := make([]loadedPrereq, 0, len(directIDs))
	for _, depID := range directIDs {
		dep, err := m.store.GetTask(ctx, req.IterationID, depID)
		if err != nil {
			return TaskInputs{}, err
		}
		loaded = append(loaded, loadedPrereq{task: dep})
	}
	sort.Slice(loaded, func(i, j int) bool {
		if loaded[i].task.Seq != loaded[j].task.Seq {
			return loaded[i].task.Seq < loaded[j].task.Seq
		}
		return loaded[i].task.ID < loaded[j].task.ID
	})

	bindings := make([]store.TaskHandoffBinding, 0, len(loaded))
	for _, item := range loaded {
		dep := item.task
		if dep.Status != domain.TaskAccepted || dep.NeedsRecheck {
			reason := "not_accepted"
			if dep.Status == domain.TaskReopened {
				reason = "reopened"
				result.HasStaleInputs = true
				result.Warnings = append(result.Warnings,
					fmt.Sprintf("direct prerequisite %s was reopened and excluded from inputs", dep.ID))
			} else if dep.NeedsRecheck {
				reason = "needs_recheck"
				result.HasStaleInputs = true
				result.Warnings = append(result.Warnings,
					fmt.Sprintf("direct prerequisite %s needs recheck and was excluded from inputs", dep.ID))
			}
			result.Excluded = append(result.Excluded, ExcludedPrerequisite{
				TaskID:       dep.ID,
				Title:        dep.Title,
				Status:       dep.Status,
				NeedsRecheck: dep.NeedsRecheck,
				Reason:       reason,
			})
			continue
		}

		acceptedAttempt, rawSummary, err := m.resolveAcceptedAttempt(ctx, req.IterationID, dep)
		if err != nil {
			return TaskInputs{}, err
		}

		summary, truncated, origRunes, truncNote := truncateSummary(rawSummary, maxRunes)
		allArts, err := m.store.ListArtifacts(ctx, req.IterationID, dep.ID)
		if err != nil {
			return TaskInputs{}, err
		}

		entries := make([]ArtifactEntry, 0, len(allArts))
		for _, art := range allArts {
			if art.AttemptNo != acceptedAttempt {
				continue
			}
			if !req.SkipVerify && m.artifacts != nil {
				vRes, vErr := m.artifacts.Verify(ctx, artifacts.VerifyInput{
					IterationID: req.IterationID,
					RefID:       art.RefID,
				})
				if vErr != nil {
					return TaskInputs{}, vErr
				}
				art = vRes.Artifact
			}
			needsRepair := art.Status != store.ArtifactStatusVerified
			if needsRepair {
				result.HasStaleInputs = true
				result.Warnings = append(result.Warnings,
					fmt.Sprintf("prerequisite %s artifact %s is %s (%s)", dep.ID, art.RefID, art.Status, art.LastCheckNote))
			}
			entries = append(entries, toArtifactEntry(art))
			if req.BindAttemptNo > 0 {
				bindings = append(bindings, store.TaskHandoffBinding{
					IterationID:         req.IterationID,
					TaskID:              req.TaskID,
					AttemptNo:           req.BindAttemptNo,
					UpstreamTaskID:      dep.ID,
					UpstreamTaskVersion: dep.Version,
					UpstreamAttemptNo:   acceptedAttempt,
					ArtifactRefID:       art.RefID,
					ArtifactDigest:      art.Digest,
				})
			}
		}

		if req.BindAttemptNo > 0 && len(entries) == 0 {
			bindings = append(bindings, store.TaskHandoffBinding{
				IterationID:         req.IterationID,
				TaskID:              req.TaskID,
				AttemptNo:           req.BindAttemptNo,
				UpstreamTaskID:      dep.ID,
				UpstreamTaskVersion: dep.Version,
				UpstreamAttemptNo:   acceptedAttempt,
			})
		}

		result.Prerequisites = append(result.Prerequisites, PrerequisiteDelivery{
			TaskID:               dep.ID,
			Title:                dep.Title,
			TaskVersion:          dep.Version,
			AttemptNo:            acceptedAttempt,
			Summary:              summary,
			SummaryTruncated:     truncated,
			SummaryOriginalRunes: origRunes,
			TruncationNote:       truncNote,
			Artifacts:            entries,
		})
	}

	if req.BindAttemptNo > 0 {
		if err := m.store.ReplaceHandoffBindings(ctx, req.IterationID, req.TaskID, req.BindAttemptNo, bindings); err != nil {
			return TaskInputs{}, err
		}
	}

	return result, nil
}

// CheckFreshness compares a downstream attempt's bound inputs against live upstream task and artifact state.
func (m *Manager) CheckFreshness(ctx context.Context, req CheckFreshnessRequest) (FreshnessReport, error) {
	if strings.TrimSpace(req.IterationID) == "" || strings.TrimSpace(req.TaskID) == "" {
		return FreshnessReport{}, fmt.Errorf("%w: iterationId and taskId are required", ErrInvalidInput)
	}
	if req.AttemptNo <= 0 {
		return FreshnessReport{}, fmt.Errorf("%w: attemptNo must be > 0", ErrInvalidInput)
	}

	task, err := m.store.GetTask(ctx, req.IterationID, req.TaskID)
	if err != nil {
		return FreshnessReport{}, err
	}

	report := FreshnessReport{
		IterationID:         req.IterationID,
		TaskID:              req.TaskID,
		AttemptNo:           req.AttemptNo,
		Fresh:               true,
		NeedsRecheck:        task.NeedsRecheck,
		RecheckReason:       task.RecheckReason,
		RecheckSourceTaskID: task.RecheckSourceID,
	}
	if task.NeedsRecheck {
		report.Fresh = false
		report.Issues = append(report.Issues, FreshnessIssue{
			Code:           "task_needs_recheck",
			UpstreamTaskID: task.RecheckSourceID,
			Detail:         task.RecheckReason,
		})
	}

	directIDs, err := m.store.ListDirectPrerequisiteIDs(ctx, req.IterationID, req.TaskID)
	if err != nil {
		return FreshnessReport{}, err
	}
	directSet := make(map[string]struct{}, len(directIDs))
	for _, id := range directIDs {
		directSet[id] = struct{}{}
	}

	bindings, err := m.store.ListHandoffBindings(ctx, req.IterationID, req.TaskID, req.AttemptNo)
	if err != nil {
		return FreshnessReport{}, err
	}

	checkedTasks := make(map[string]bool)
	for _, b := range bindings {
		if !checkedTasks[b.UpstreamTaskID] {
			checkedTasks[b.UpstreamTaskID] = true
			if _, ok := directSet[b.UpstreamTaskID]; !ok {
				report.Fresh = false
				report.Issues = append(report.Issues, FreshnessIssue{
					Code:           "dependency_removed",
					UpstreamTaskID: b.UpstreamTaskID,
					Detail:         fmt.Sprintf("task %s is no longer a direct prerequisite", b.UpstreamTaskID),
				})
				continue
			}
			dep, err := m.store.GetTask(ctx, req.IterationID, b.UpstreamTaskID)
			if err != nil {
				return FreshnessReport{}, err
			}
			if dep.Status == domain.TaskReopened {
				report.Fresh = false
				report.Issues = append(report.Issues, FreshnessIssue{
					Code:           "upstream_reopened",
					UpstreamTaskID: dep.ID,
					Detail:         fmt.Sprintf("prerequisite %s was reopened (status=%s)", dep.ID, dep.Status),
				})
				continue
			}
			if dep.Status != domain.TaskAccepted || dep.NeedsRecheck {
				report.Fresh = false
				report.Issues = append(report.Issues, FreshnessIssue{
					Code:           "upstream_status_changed",
					UpstreamTaskID: dep.ID,
					Detail:         fmt.Sprintf("prerequisite %s is no longer accepted (status=%s, needsRecheck=%v)", dep.ID, dep.Status, dep.NeedsRecheck),
				})
				continue
			}
			curAttempt, _, err := m.resolveAcceptedAttempt(ctx, req.IterationID, dep)
			if err != nil {
				return FreshnessReport{}, err
			}
			if curAttempt != b.UpstreamAttemptNo {
				report.Fresh = false
				report.Issues = append(report.Issues, FreshnessIssue{
					Code:           "upstream_attempt_changed",
					UpstreamTaskID: dep.ID,
					Detail:         fmt.Sprintf("prerequisite %s accepted attempt changed from %d to %d", dep.ID, b.UpstreamAttemptNo, curAttempt),
				})
			} else if dep.Version != b.UpstreamTaskVersion {
				report.Fresh = false
				report.Issues = append(report.Issues, FreshnessIssue{
					Code:           "upstream_version_changed",
					UpstreamTaskID: dep.ID,
					Detail:         fmt.Sprintf("prerequisite %s version changed from %d to %d", dep.ID, b.UpstreamTaskVersion, dep.Version),
				})
			}
		}

		if b.ArtifactRefID == "" {
			continue
		}
		art, err := m.store.GetArtifact(ctx, b.ArtifactRefID)
		if errors.Is(err, domain.ErrNotFound) {
			report.Fresh = false
			report.Issues = append(report.Issues, FreshnessIssue{
				Code:           "artifact_removed",
				UpstreamTaskID: b.UpstreamTaskID,
				RefID:          b.ArtifactRefID,
				Detail:         "bound artifact record no longer exists",
			})
			continue
		}
		if err != nil {
			return FreshnessReport{}, err
		}
		if !req.SkipVerify && m.artifacts != nil {
			vRes, vErr := m.artifacts.Verify(ctx, artifacts.VerifyInput{
				IterationID: req.IterationID,
				RefID:       art.RefID,
			})
			if vErr != nil {
				return FreshnessReport{}, vErr
			}
			art = vRes.Artifact
		}
		if art.Digest != b.ArtifactDigest {
			report.Fresh = false
			report.Issues = append(report.Issues, FreshnessIssue{
				Code:           "artifact_replaced",
				UpstreamTaskID: b.UpstreamTaskID,
				RefID:          art.RefID,
				Detail:         fmt.Sprintf("bound digest %s differs from current digest %s", b.ArtifactDigest, art.Digest),
			})
		} else if art.Status != store.ArtifactStatusVerified {
			report.Fresh = false
			code := "artifact_" + art.Status
			report.Issues = append(report.Issues, FreshnessIssue{
				Code:           code,
				UpstreamTaskID: b.UpstreamTaskID,
				RefID:          art.RefID,
				Detail:         art.LastCheckNote,
			})
		}
	}

	return report, nil
}

// ReadArtifact enforces iteration isolation, direct-prerequisite scope, accepted currency,
// binding freshness, and live digest integrity before returning artifact content on demand.
func (m *Manager) ReadArtifact(ctx context.Context, req ReadArtifactRequest) (ReadArtifactResult, error) {
	if strings.TrimSpace(req.IterationID) == "" || strings.TrimSpace(req.TaskID) == "" || strings.TrimSpace(req.RefID) == "" {
		return ReadArtifactResult{}, fmt.Errorf("%w: iterationId, taskId, and refId are required", ErrInvalidInput)
	}

	if _, err := m.store.GetTask(ctx, req.IterationID, req.TaskID); err != nil {
		return ReadArtifactResult{}, err
	}

	art, err := m.store.GetArtifact(ctx, req.RefID)
	if err != nil {
		return ReadArtifactResult{}, err
	}
	if art.IterationID != req.IterationID {
		return ReadArtifactResult{}, ErrCrossIterationRef
	}

	directIDs, err := m.store.ListDirectPrerequisiteIDs(ctx, req.IterationID, req.TaskID)
	if err != nil {
		return ReadArtifactResult{}, err
	}
	isDirect := false
	for _, id := range directIDs {
		if id == art.TaskID {
			isDirect = true
			break
		}
	}
	if !isDirect {
		return ReadArtifactResult{}, fmt.Errorf("%w: task %s does not directly depend on %s", ErrNotDirectPrerequisite, req.TaskID, art.TaskID)
	}

	upstream, err := m.store.GetTask(ctx, req.IterationID, art.TaskID)
	if err != nil {
		return ReadArtifactResult{}, err
	}
	if upstream.Status == domain.TaskReopened {
		return ReadArtifactResult{}, fmt.Errorf("%w: %w: task %s", ErrStaleHandoff, ErrUpstreamReopened, upstream.ID)
	}
	if upstream.Status != domain.TaskAccepted || upstream.NeedsRecheck {
		return ReadArtifactResult{}, fmt.Errorf("%w: %w: task %s status=%s needsRecheck=%v",
			ErrStaleHandoff, ErrPrerequisiteNotAccepted, upstream.ID, upstream.Status, upstream.NeedsRecheck)
	}

	acceptedAttempt, _, err := m.resolveAcceptedAttempt(ctx, req.IterationID, upstream)
	if err != nil {
		return ReadArtifactResult{}, err
	}
	if art.AttemptNo != acceptedAttempt {
		return ReadArtifactResult{}, fmt.Errorf("%w: %w: artifact attempt %d != accepted attempt %d",
			ErrStaleHandoff, ErrArtifactSuperseded, art.AttemptNo, acceptedAttempt)
	}

	if req.AttemptNo > 0 {
		if err := m.checkBindingCurrency(ctx, req.IterationID, req.TaskID, req.AttemptNo, upstream, acceptedAttempt, art); err != nil {
			return ReadArtifactResult{}, err
		}
	}

	if art.Kind != store.ArtifactKindLink {
		if m.artifacts == nil || m.ws == nil {
			return ReadArtifactResult{}, ErrWorkspaceUnavailable
		}
		vRes, err := m.artifacts.Verify(ctx, artifacts.VerifyInput{
			IterationID: req.IterationID,
			RefID:       art.RefID,
		})
		if err != nil {
			return ReadArtifactResult{}, err
		}
		art = vRes.Artifact
		if vRes.Status == store.ArtifactStatusMissing {
			return ReadArtifactResult{}, fmt.Errorf("%w: %w: %s", ErrStaleHandoff, ErrArtifactMissing, vRes.Reason)
		}
		if vRes.Status == store.ArtifactStatusReplaced {
			return ReadArtifactResult{}, fmt.Errorf("%w: %w: %s", ErrStaleHandoff, ErrArtifactReplaced, vRes.Reason)
		}
		if vRes.Status != store.ArtifactStatusVerified {
			return ReadArtifactResult{}, fmt.Errorf("%w: artifact status is %s: %s", ErrStaleHandoff, vRes.Status, vRes.Reason)
		}
	}

	maxBytes := req.MaxBytes
	if maxBytes <= 0 {
		maxBytes = DefaultMaxReadBytes
	}
	if maxBytes > MaxAllowedReadBytes {
		maxBytes = MaxAllowedReadBytes
	}

	out := ReadArtifactResult{
		RefID:     art.RefID,
		TaskID:    art.TaskID,
		AttemptNo: art.AttemptNo,
		Kind:      art.Kind,
		Title:     art.Title,
		Digest:    art.Digest,
		RelPath:   art.RelPath,
		CommitSHA: art.CommitSHA,
		LinkURL:   art.LinkURL,
	}

	switch art.Kind {
	case store.ArtifactKindLink:
		return out, nil

	case store.ArtifactKindFile:
		opened, cleanup, err := m.openWorkspace(ctx, art.Host, art.WorkspaceRoot)
		if err != nil {
			return ReadArtifactResult{}, err
		}
		defer cleanup()

		readPath := art.RelPath
		if art.LandedCommit != "" {
			snap, err := artifacts.OpenGitSnapshot(ctx, m.store, m.ws, opened.WorkspaceRef, opened.Host, "", art.LandedCommit)
			if err != nil {
				return ReadArtifactResult{}, fmt.Errorf("%w: %w: %v", ErrStaleHandoff, ErrArtifactMissing, err)
			}
			defer snap.Close(ctx)
			readPath = snap.Path(art.RelPath)
		}

		rf, err := m.ws.ReadFile(ctx, gatewayplugin.WorkspaceReadFileParams{
			WorkspaceRef: opened.WorkspaceRef,
			Host:         opened.Host,
			Path:         readPath,
			MaxBytes:     maxBytes,
			Encoding:     "base64",
		})
		if err != nil {
			return ReadArtifactResult{}, err
		}
		if rf.SHA256 != "" && rf.SHA256 != art.Digest {
			_, _ = m.store.UpdateArtifactVerification(ctx, art.RefID, store.ArtifactStatusReplaced,
				fmt.Sprintf("digest changed during read: expected %s, got %s", art.Digest, rf.SHA256))
			return ReadArtifactResult{}, fmt.Errorf("%w: %w: digest mismatch during read", ErrStaleHandoff, ErrArtifactReplaced)
		}
		out.Content, out.Encoding = normalizeReadContent(rf)
		return out, nil

	case store.ArtifactKindDirectory:
		opened, cleanup, err := m.openWorkspace(ctx, art.Host, art.WorkspaceRoot)
		if err != nil {
			return ReadArtifactResult{}, err
		}
		defer cleanup()

		if strings.TrimSpace(req.SubPath) == "" {
			if art.LandedCommit != "" {
				entries, ok, err := artifacts.ListGitDir(ctx, m.ws, opened.WorkspaceRef, opened.Host, "", art.LandedCommit, art.RelPath)
				if err != nil {
					return ReadArtifactResult{}, err
				}
				if !ok {
					return ReadArtifactResult{}, fmt.Errorf("%w: %w: directory missing in git commit", ErrStaleHandoff, ErrArtifactMissing)
				}
				out.Entries = entries
				return out, nil
			}
			listed, err := m.ws.ListDir(ctx, gatewayplugin.WorkspaceListDirParams{
				WorkspaceRef: opened.WorkspaceRef,
				Host:         opened.Host,
				Path:         art.RelPath,
			})
			if err != nil {
				return ReadArtifactResult{}, err
			}
			entries := append([]gatewayplugin.WorkspaceDirEntry(nil), listed.Entries...)
			sort.Slice(entries, func(i, j int) bool { return entries[i].Name < entries[j].Name })
			out.Entries = entries
			return out, nil
		}

		sub, err := validateSubPath(req.SubPath)
		if err != nil {
			return ReadArtifactResult{}, err
		}
		targetRel := path.Join(art.RelPath, sub)
		readPath := targetRel
		if art.LandedCommit != "" {
			snap, err := artifacts.OpenGitSnapshot(ctx, m.store, m.ws, opened.WorkspaceRef, opened.Host, "", art.LandedCommit)
			if err != nil {
				return ReadArtifactResult{}, fmt.Errorf("%w: %w: %v", ErrStaleHandoff, ErrArtifactMissing, err)
			}
			defer snap.Close(ctx)
			readPath = snap.Path(targetRel)
		}
		rf, err := m.ws.ReadFile(ctx, gatewayplugin.WorkspaceReadFileParams{
			WorkspaceRef: opened.WorkspaceRef,
			Host:         opened.Host,
			Path:         readPath,
			MaxBytes:     maxBytes,
			Encoding:     "base64",
		})
		if err != nil {
			return ReadArtifactResult{}, err
		}
		out.RelPath = targetRel
		out.Content, out.Encoding = normalizeReadContent(rf)
		return out, nil

	case store.ArtifactKindGitCommit:
		opened, cleanup, err := m.openWorkspace(ctx, art.Host, art.WorkspaceRoot)
		if err != nil {
			return ReadArtifactResult{}, err
		}
		defer cleanup()

		res, err := m.ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
			WorkspaceRef: opened.WorkspaceRef,
			Host:         opened.Host,
			Args:         []string{"show", "--stat", "--no-color", art.CommitSHA},
		})
		if err != nil {
			return ReadArtifactResult{}, err
		}
		if res.ExitCode == nil || *res.ExitCode != 0 {
			return ReadArtifactResult{}, fmt.Errorf("%w: %w: git show failed", ErrStaleHandoff, ErrArtifactMissing)
		}
		content := res.Stdout
		if len(content) > maxBytes {
			content = content[:maxBytes]
			out.Truncated = true
		}
		out.Content = content
		out.Encoding = "utf-8"
		return out, nil

	default:
		return ReadArtifactResult{}, fmt.Errorf("%w: unsupported artifact kind %q", ErrInvalidInput, art.Kind)
	}
}

func normalizeReadContent(rf gatewayplugin.WorkspaceReadFileResult) (content, encoding string) {
	if rf.Encoding == "base64" {
		if raw, err := base64.StdEncoding.DecodeString(rf.Content); err == nil && utf8.Valid(raw) && !bytes.ContainsRune(raw, 0) {
			return string(raw), "utf8"
		}
		return rf.Content, "base64"
	}
	return rf.Content, rf.Encoding
}

func (m *Manager) checkBindingCurrency(
	ctx context.Context,
	iterationID, taskID string,
	attemptNo int,
	upstream domain.Task,
	acceptedAttempt int,
	art store.TaskArtifact,
) error {
	bindings, err := m.store.ListHandoffBindings(ctx, iterationID, taskID, attemptNo)
	if err != nil {
		return err
	}
	if len(bindings) == 0 {
		return nil
	}
	for _, b := range bindings {
		if b.UpstreamTaskID != upstream.ID || b.ArtifactRefID != art.RefID {
			continue
		}
		if b.UpstreamTaskVersion != upstream.Version || b.UpstreamAttemptNo != acceptedAttempt {
			return fmt.Errorf("%w: %w: upstream %s changed since handoff binding (bound v%d/a%d, live v%d/a%d)",
				ErrStaleHandoff, ErrArtifactSuperseded, upstream.ID,
				b.UpstreamTaskVersion, b.UpstreamAttemptNo, upstream.Version, acceptedAttempt)
		}
		if b.ArtifactDigest != art.Digest {
			return fmt.Errorf("%w: %w: artifact digest changed since handoff binding", ErrStaleHandoff, ErrArtifactReplaced)
		}
		return nil
	}
	return fmt.Errorf("%w: %w: artifact %s was not part of attempt %d handoff binding",
		ErrStaleHandoff, ErrArtifactSuperseded, art.RefID, attemptNo)
}

func (m *Manager) resolveAcceptedAttempt(ctx context.Context, iterationID string, dep domain.Task) (int, string, error) {
	attempts, err := m.store.ListAttempts(ctx, iterationID, dep.ID)
	if err != nil {
		return 0, "", err
	}
	if len(attempts) == 0 {
		return dep.CurrentAttempt, "", nil
	}
	if dep.CurrentAttempt > 0 {
		for _, a := range attempts {
			if a.AttemptNo == dep.CurrentAttempt {
				return a.AttemptNo, a.Summary, nil
			}
		}
	}
	for i := len(attempts) - 1; i >= 0; i-- {
		if attempts[i].Status == domain.AttemptSucceeded {
			return attempts[i].AttemptNo, attempts[i].Summary, nil
		}
	}
	last := attempts[len(attempts)-1]
	return last.AttemptNo, last.Summary, nil
}

func (m *Manager) openWorkspace(ctx context.Context, host, root string) (gatewayplugin.WorkspaceOpenResult, func(), error) {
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

func toArtifactEntry(art store.TaskArtifact) ArtifactEntry {
	return ArtifactEntry{
		RefID:         art.RefID,
		Kind:          art.Kind,
		Title:         art.Title,
		AttemptNo:     art.AttemptNo,
		Digest:        art.Digest,
		RelPath:       art.RelPath,
		CommitSHA:     art.CommitSHA,
		LinkURL:       art.LinkURL,
		SizeBytes:     art.SizeBytes,
		FileCount:     art.FileCount,
		Status:        art.Status,
		NeedsRepair:   art.Status != store.ArtifactStatusVerified,
		LastCheckNote: art.LastCheckNote,
	}
}

func truncateSummary(raw string, maxRunes int) (summary string, truncated bool, origRunes int, note string) {
	trimmed := strings.TrimSpace(raw)
	origRunes = utf8.RuneCountInString(trimmed)
	if origRunes <= maxRunes {
		return trimmed, false, origRunes, ""
	}
	runes := []rune(trimmed)
	suffix := fmt.Sprintf("... [truncated: %d chars total]", origRunes)
	suffixRunes := utf8.RuneCountInString(suffix)
	note = fmt.Sprintf("summary truncated from %d to %d chars", origRunes, maxRunes)
	if maxRunes > suffixRunes {
		return string(runes[:maxRunes-suffixRunes]) + suffix, true, origRunes, note
	}
	return string(runes[:maxRunes]), true, origRunes, note
}

func validateSubPath(sub string) (string, error) {
	trimmed := strings.TrimSpace(sub)
	if trimmed == "" || strings.ContainsRune(trimmed, 0) {
		return "", fmt.Errorf("%w: subPath is invalid", ErrInvalidInput)
	}
	normalized := strings.ReplaceAll(trimmed, "\\", "/")
	if strings.HasPrefix(normalized, "/") {
		return "", fmt.Errorf("%w: subPath must be relative", ErrInvalidInput)
	}
	clean := path.Clean(normalized)
	if clean == "." || clean == ".." || strings.HasPrefix(clean, "../") {
		return "", fmt.Errorf("%w: subPath %q escapes artifact directory", ErrInvalidInput, sub)
	}
	return clean, nil
}
