package nongitlanding

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/acceptance"
	"github.com/noir017/fleetherd/plugins/iteration/internal/artifacts"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/verification"
	"github.com/noir017/fleetherd/plugins/iteration/internal/workspacemode"
)

// Manager handles I27 non-Git acceptance landing (tamper check, deliverable preservation/cleanup)
// and completed work-session auto-collapse scheduling.
type Manager struct {
	store     *store.Store
	wsMode    *workspacemode.Manager
	artifacts *artifacts.Manager
	verify    *verification.Manager
	topics    TopicsClient
	now       func() time.Time

	mu sync.Mutex
}

func NewManager(deps Dependencies) *Manager {
	nowFn := deps.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	return &Manager{
		store:     deps.Store,
		wsMode:    deps.WorkspaceMode,
		artifacts: deps.Artifacts,
		verify:    deps.Verification,
		topics:    deps.Topics,
		now:       nowFn,
	}
}

func (m *Manager) SetConfig(ctx context.Context, in SetConfigInput) (store.NonGitLandingConfig, error) {
	in.IterationID = strings.TrimSpace(in.IterationID)
	if in.IterationID == "" {
		return store.NonGitLandingConfig{}, fmt.Errorf("%w: iterationId is required", ErrInvalidInput)
	}
	cur, err := m.store.GetNonGitLandingConfig(ctx, in.IterationID)
	if err != nil {
		return store.NonGitLandingConfig{}, err
	}
	if in.AutoCleanupIsolated != nil {
		cur.AutoCleanupIsolated = *in.AutoCleanupIsolated
	}
	if in.VerifyArtifactsAtAccept != nil {
		cur.VerifyArtifactsAtAccept = *in.VerifyArtifactsAtAccept
	}
	cur.UpdatedBy = strings.TrimSpace(in.Actor)
	cur.UpdatedAt = m.now().UnixMilli()
	return m.store.UpsertNonGitLandingConfig(ctx, cur)
}

func (m *Manager) GetConfig(ctx context.Context, iterationID string) (store.NonGitLandingConfig, error) {
	iterationID = strings.TrimSpace(iterationID)
	if iterationID == "" {
		return store.NonGitLandingConfig{}, fmt.Errorf("%w: iterationId is required", ErrInvalidInput)
	}
	return m.store.GetNonGitLandingConfig(ctx, iterationID)
}

func (m *Manager) GetLatestRun(ctx context.Context, iterationID, taskID string, attemptNo int) (store.NonGitLandingRun, error) {
	return m.store.GetLatestNonGitLandingRun(ctx, strings.TrimSpace(iterationID), strings.TrimSpace(taskID), attemptNo)
}

func (m *Manager) ListRuns(ctx context.Context, iterationID, taskID string, limit int) ([]store.NonGitLandingRun, error) {
	return m.store.ListNonGitLandingRuns(ctx, strings.TrimSpace(iterationID), strings.TrimSpace(taskID), limit)
}

// PreAcceptHook returns the I27 acceptance.PreAcceptHook that guards deliverables at the moment
// of acceptance and preserves/cleans non-Git workspaces without running Git merge.
func (m *Manager) PreAcceptHook() acceptance.PreAcceptHook {
	return preAcceptHook{mgr: m}
}

type preAcceptHook struct {
	mgr *Manager
}

func (h preAcceptHook) Name() string { return HookName }

func (h preAcceptHook) BeforeAccept(ctx context.Context, req acceptance.PreAcceptRequest) (acceptance.PreAcceptResult, error) {
	return h.mgr.beforeAccept(ctx, req)
}

func (m *Manager) beforeAccept(ctx context.Context, req acceptance.PreAcceptRequest) (acceptance.PreAcceptResult, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	attemptNo := req.AttemptNo
	if attemptNo <= 0 {
		attemptNo = req.Task.CurrentAttempt
	}
	if attemptNo <= 0 {
		return acceptance.PreAcceptResult{Allowed: true}, nil
	}
	if _, wtErr := m.store.GetWorktreeForAttemptOrLatest(ctx, req.IterationID, req.Task.ID, attemptNo); wtErr == nil {
		// Git worktree tasks are landed by C4d (I26).
		return acceptance.PreAcceptResult{Allowed: true}, nil
	}
	if _, grErr := m.store.GetTaskGitRecord(ctx, req.IterationID, req.Task.ID, attemptNo); grErr == nil {
		// Git worktree tasks (including rework attempts whose reused worktree was just reclaimed by C4d) are landed by C4d (I26).
		return acceptance.PreAcceptResult{Allowed: true}, nil
	}
	if runs, rErr := m.store.ListLandingRuns(ctx, req.IterationID, req.Task.ID, 20); rErr == nil {
		for _, r := range runs {
			if r.AttemptNo == attemptNo && r.State == store.LandingStateLanded {
				return acceptance.PreAcceptResult{Allowed: true}, nil
			}
		}
	}

	wsRec, err := m.store.GetTaskWorkspace(ctx, req.IterationID, req.Task.ID, attemptNo)
	if errors.Is(err, domain.ErrNotFound) {
		// No managed non-git workspace record (e.g. pure unit test or git worktree without C8a record): pass through.
		return acceptance.PreAcceptResult{Allowed: true}, nil
	}
	if err != nil {
		return acceptance.PreAcceptResult{
			Allowed: false,
			Reason:  "workspace_lookup_failed",
			Detail:  err.Error(),
		}, err
	}
	if wsRec.Mode == store.WorkspaceModeGitWorktree {
		// Git worktree tasks are landed by C4d (I26).
		return acceptance.PreAcceptResult{Allowed: true}, nil
	}

	cfg, err := m.store.GetNonGitLandingConfig(ctx, req.IterationID)
	if err != nil {
		return acceptance.PreAcceptResult{
			Allowed: false,
			Reason:  "config_lookup_failed",
			Detail:  err.Error(),
		}, err
	}

	// 1. Acceptance-moment tamper / change guard.
	if cfg.VerifyArtifactsAtAccept && m.artifacts != nil {
		if reason, detail := m.verifyArtifactsAtAcceptLocked(ctx, req, attemptNo); reason != "" {
			if m.verify != nil {
				_, _ = m.verify.InvalidateForRework(ctx, req.IterationID, req.Task.ID, detail, req.Actor)
			}
			m.recordLandingRunLocked(ctx, store.NonGitLandingRun{
				ID:                   m.newRunID(req.IterationID, req.Task.ID, attemptNo),
				IterationID:          req.IterationID,
				TaskID:               req.Task.ID,
				AttemptNo:            attemptNo,
				WorkspaceMode:        wsRec.Mode,
				Status:               store.NonGitLandingStatusTampered,
				Reason:               reason,
				Detail:               detail,
				Actor:                req.Actor,
				ArtifactManifestHash: req.ArtifactManifestHash,
			}, "nongit.landing.tampered")
			return acceptance.PreAcceptResult{
				Allowed:     false,
				Reason:      reason,
				Detail:      detail,
				NeedsRework: true,
			}, nil
		}
	}

	run := store.NonGitLandingRun{
		ID:                   m.newRunID(req.IterationID, req.Task.ID, attemptNo),
		IterationID:          req.IterationID,
		TaskID:               req.Task.ID,
		AttemptNo:            attemptNo,
		WorkspaceMode:        wsRec.Mode,
		Status:               store.NonGitLandingStatusLanded,
		Actor:                req.Actor,
		ArtifactManifestHash: req.ArtifactManifestHash,
	}

	switch wsRec.Mode {
	case store.WorkspaceModeIsolatedDir:
		if m.wsMode == nil {
			return acceptance.PreAcceptResult{
				Allowed: false,
				Reason:  "workspace_manager_unavailable",
				Detail:  ErrWorkspaceUnavailable.Error(),
			}, ErrWorkspaceUnavailable
		}
		preserved, perr := m.wsMode.PreserveDeliverables(ctx, req.IterationID, req.Task.ID, attemptNo, req.Actor)
		if perr != nil {
			if errors.Is(perr, workspacemode.ErrDeliverableTampered) {
				if m.verify != nil {
					_, _ = m.verify.InvalidateForRework(ctx, req.IterationID, req.Task.ID, perr.Error(), req.Actor)
				}
				run.Status = store.NonGitLandingStatusTampered
				run.Reason = "artifact_changed_at_accept"
				run.Detail = perr.Error()
				m.recordLandingRunLocked(ctx, run, "nongit.landing.tampered")
				return acceptance.PreAcceptResult{
					Allowed:     false,
					Reason:      "artifact_changed_at_accept",
					Detail:      perr.Error(),
					NeedsRework: true,
				}, nil
			}
			run.Status = store.NonGitLandingStatusFailed
			run.Reason = "preserve_failed"
			run.Detail = perr.Error()
			m.recordLandingRunLocked(ctx, run, "nongit.landing.failed")
			return acceptance.PreAcceptResult{
				Allowed:   false,
				Reason:    "preserve_failed",
				Detail:    perr.Error(),
				Retryable: true,
			}, perr
		}
		run.PreservedDirRel = preserved.PreservedDirRel
		run.PreservedCount = len(preserved.Artifacts)
		detail := fmt.Sprintf("isolated_dir preserved %d deliverable(s) to %s", run.PreservedCount, run.PreservedDirRel)
		if note := preserved.Note(); note != "" {
			detail = "isolated_dir: " + note
		}

		if cfg.AutoCleanupIsolated {
			autoPreserve := false
			cleanRes, cerr := m.wsMode.CleanupIsolatedDir(ctx, workspacemode.CleanupInput{
				IterationID:  req.IterationID,
				TaskID:       req.Task.ID,
				AttemptNo:    attemptNo,
				AutoPreserve: &autoPreserve,
				Actor:        req.Actor,
			})
			if cerr != nil {
				detail += fmt.Sprintf(" (cleanup warning: %v)", cerr)
			} else if cleanRes.KeptAt != "" {
				if preserved.Note() == "" {
					detail += "; " + cleanRes.Note()
				}
			} else if cleanRes.Workspace.Status == store.TaskWorkspaceStatusCleaned || cleanRes.AlreadyCleaned {
				run.CleanedIsolated = true
				detail += "; isolated temp dir cleaned"
			}
		}
		run.Detail = detail
		m.recordLandingRunLocked(ctx, run, "nongit.landing.succeeded")
		return acceptance.PreAcceptResult{
			Allowed: true,
			Detail:  detail,
		}, nil

	case store.WorkspaceModeSharedDir:
		detail := "shared_dir deliverables verified in place"
		if m.wsMode != nil {
			if diff, derr := m.wsMode.ComputeDiff(ctx, req.IterationID, req.Task.ID, attemptNo); derr == nil {
				if raw, merr := json.Marshal(diff); merr == nil {
					run.DiffSummaryJSON = string(raw)
				}
				detail = fmt.Sprintf("shared_dir accepted in place (added=%d modified=%d deleted=%d)",
					len(diff.Added), len(diff.Modified), len(diff.Deleted))
			}
		}
		run.Detail = detail
		m.recordLandingRunLocked(ctx, run, "nongit.landing.succeeded")
		return acceptance.PreAcceptResult{
			Allowed: true,
			Detail:  detail,
		}, nil

	default:
		return acceptance.PreAcceptResult{Allowed: true}, nil
	}
}

func (m *Manager) verifyArtifactsAtAcceptLocked(
	ctx context.Context,
	req acceptance.PreAcceptRequest,
	attemptNo int,
) (reason string, detail string) {
	all, err := m.store.ListArtifacts(ctx, req.IterationID, req.Task.ID)
	if err != nil {
		return "artifact_list_failed", err.Error()
	}
	attemptArts := make([]store.TaskArtifact, 0, len(all))
	for _, a := range all {
		if a.AttemptNo == 0 || a.AttemptNo == attemptNo {
			attemptArts = append(attemptArts, a)
		}
	}

	expectedDigests := make(map[string]string, len(req.Artifacts))
	for _, entry := range req.Artifacts {
		expectedDigests[entry.RefID] = entry.Digest
	}

	verified := make([]store.TaskArtifact, 0, len(attemptArts))
	for _, a := range attemptArts {
		vr, verr := m.artifacts.Verify(ctx, artifacts.VerifyInput{
			IterationID: req.IterationID,
			RefID:       a.RefID,
		})
		if verr != nil {
			return "artifact_changed_at_accept", fmt.Sprintf("artifact %s verification error at acceptance: %v", a.RefID, verr)
		}
		if vr.NeedsRepair || vr.Status != store.ArtifactStatusVerified {
			return "artifact_changed_at_accept", fmt.Sprintf("artifact %s changed or missing at acceptance (status=%s, reason=%s); re-verification required", a.RefID, vr.Status, vr.Reason)
		}
		if expDigest, ok := expectedDigests[a.RefID]; ok && expDigest != "" && vr.Artifact.Digest != expDigest {
			return "artifact_changed_at_accept", fmt.Sprintf("artifact %s digest changed at acceptance (expected=%s actual=%s); re-verification required", a.RefID, expDigest, vr.Artifact.Digest)
		}
		verified = append(verified, vr.Artifact)
	}

	if req.ArtifactManifestHash != "" {
		_, _, curHash := verification.BuildArtifactSnapshot(verified)
		if curHash != req.ArtifactManifestHash {
			return "artifact_changed_at_accept", fmt.Sprintf("artifact manifest changed at acceptance (expected=%s actual=%s); re-verification required", req.ArtifactManifestHash, curHash)
		}
	}
	return "", ""
}

// HandleAcceptanceDecision reacts to acceptance decisions:
// - Rejected shared_dir tasks emit a non-rollback diff notice.
// - Pending-human tasks keep their work session visible (exempt).
// - Accepted tasks schedule or immediately execute completed work-session auto-collapse.
func (m *Manager) HandleAcceptanceDecision(ctx context.Context, ev acceptance.AcceptanceEvent) {
	switch ev.Status {
	case store.AcceptanceStatusRejected:
		if m.wsMode != nil && ev.AttemptNo > 0 {
			if wsRec, err := m.store.GetTaskWorkspace(ctx, ev.IterationID, ev.TaskID, ev.AttemptNo); err == nil &&
				wsRec.Mode == store.WorkspaceModeSharedDir {
				_, _ = m.wsMode.BuildRejectionNotice(ctx, ev.IterationID, ev.TaskID, ev.AttemptNo, ev.Reason, ev.Actor)
			}
		}
		if ev.AttemptNo > 0 {
			_, _ = m.markSessionExempt(ctx, ev.IterationID, ev.TaskID, ev.AttemptNo, store.SessionCollapseExemptAbnormal)
		}
	case store.AcceptanceStatusPendingHuman:
		if ev.AttemptNo > 0 {
			_, _ = m.markSessionExempt(ctx, ev.IterationID, ev.TaskID, ev.AttemptNo, store.SessionCollapseExemptWaitingHuman)
		}
	case store.AcceptanceStatusAccepted:
		if ev.AttemptNo > 0 {
			_, _ = m.ScheduleOrCollapseSession(ctx, ev.IterationID, ev.TaskID, ev.AttemptNo, ev.Actor)
		}
		if runs, err := m.store.ListVerificationRuns(ctx, ev.IterationID, ev.TaskID); err == nil {
			for _, vr := range runs {
				if vr.TopicID != "" && vr.Outcome.IsTerminal() && vr.Outcome != store.VerificationFailed {
					_, _ = m.ScheduleOrCollapseReviewSession(ctx, ev.IterationID, ev.TaskID, vr.VerificationNo, ev.Actor)
				}
			}
		}
	}
}

func (m *Manager) recordLandingRunLocked(ctx context.Context, run store.NonGitLandingRun, eventKind string) {
	now := m.now().UnixMilli()
	if run.CreatedAt == 0 {
		run.CreatedAt = now
	}
	run.UpdatedAt = now
	_, _ = m.store.CreateNonGitLandingRun(ctx, run)
	payloadBytes, _ := json.Marshal(map[string]any{
		"runId":           run.ID,
		"workspaceMode":   run.WorkspaceMode,
		"status":          run.Status,
		"reason":          run.Reason,
		"detail":          run.Detail,
		"preservedDirRel": run.PreservedDirRel,
		"preservedCount":  run.PreservedCount,
		"cleanedIsolated": run.CleanedIsolated,
	})
	_, _ = m.store.AppendEvent(ctx, domain.Event{
		EventID:     fmt.Sprintf("ev-%s-%d", run.ID, now),
		IterationID: run.IterationID,
		TaskID:      run.TaskID,
		AttemptNo:   run.AttemptNo,
		Kind:        eventKind,
		Actor:       run.Actor,
		PayloadJSON: string(payloadBytes),
		CreatedAt:   now,
	})
}

func (m *Manager) newRunID(iterID, taskID string, attemptNo int) string {
	return fmt.Sprintf("ngl-%s-%s-a%d-%d", iterID, taskID, attemptNo, m.now().UnixNano())
}
