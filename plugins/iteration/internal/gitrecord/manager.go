package gitrecord

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/workspaceclient"
)

// Manager inspects real git state for task attempts, persists authoritative commit/scope/baseline
// records in SQLite, and validates direct-acceptance / merge readiness for C4d (I26).
type Manager struct {
	store *store.Store
	ws    workspaceclient.Client
}

func NewManager(st *store.Store, ws workspaceclient.Client) *Manager {
	return &Manager{store: st, ws: ws}
}

func (m *Manager) SetScopePolicy(ctx context.Context, in ScopePolicy) (ScopePolicy, error) {
	if strings.TrimSpace(in.IterationID) == "" {
		return ScopePolicy{}, fmt.Errorf("%w: iterationId is required", ErrInvalidInput)
	}
	allowed, err := NormalizeScopePatterns(in.AllowedPaths)
	if err != nil {
		return ScopePolicy{}, err
	}
	denied, err := NormalizeScopePatterns(in.DeniedPaths)
	if err != nil {
		return ScopePolicy{}, err
	}
	allowedJSON, _ := json.Marshal(allowed)
	deniedJSON, _ := json.Marshal(denied)

	saved, err := m.store.UpsertGitScopePolicy(ctx, store.GitScopePolicy{
		IterationID:         strings.TrimSpace(in.IterationID),
		TaskID:              strings.TrimSpace(in.TaskID),
		TargetRef:           strings.TrimSpace(in.TargetRef),
		AllowedPathsJSON:    string(allowedJSON),
		DeniedPathsJSON:     string(deniedJSON),
		RequireCommits:      in.RequireCommits,
		ForbidBaselineDrift: in.ForbidBaselineDrift,
	})
	if err != nil {
		return ScopePolicy{}, err
	}
	return decodeScopePolicy(saved), nil
}

func (m *Manager) GetScopePolicy(ctx context.Context, iterationID, taskID string) (ScopePolicy, bool, error) {
	if strings.TrimSpace(iterationID) == "" {
		return ScopePolicy{}, false, fmt.Errorf("%w: iterationId is required", ErrInvalidInput)
	}
	saved, err := m.store.GetGitScopePolicy(ctx, strings.TrimSpace(iterationID), strings.TrimSpace(taskID))
	if errors.Is(err, domain.ErrNotFound) {
		return ScopePolicy{
			IterationID:  strings.TrimSpace(iterationID),
			TaskID:       strings.TrimSpace(taskID),
			AllowedPaths: []string{},
			DeniedPaths:  []string{},
		}, false, nil
	}
	if err != nil {
		return ScopePolicy{}, false, err
	}
	return decodeScopePolicy(saved), true, nil
}

// ResolveEffectivePolicy merges iteration-level and task-level policies.
// Denied paths are unioned so task-level overrides can never bypass iteration-level denials.
func (m *Manager) ResolveEffectivePolicy(ctx context.Context, iterationID, taskID string) (ScopePolicy, error) {
	eff := ScopePolicy{
		IterationID:  iterationID,
		TaskID:       taskID,
		AllowedPaths: []string{},
		DeniedPaths:  []string{},
	}
	iterPol, hasIter, err := m.GetScopePolicy(ctx, iterationID, "")
	if err != nil {
		return ScopePolicy{}, err
	}
	if hasIter {
		eff.TargetRef = iterPol.TargetRef
		eff.AllowedPaths = append(eff.AllowedPaths, iterPol.AllowedPaths...)
		eff.DeniedPaths = append(eff.DeniedPaths, iterPol.DeniedPaths...)
		eff.RequireCommits = iterPol.RequireCommits
		eff.ForbidBaselineDrift = iterPol.ForbidBaselineDrift
	}
	if strings.TrimSpace(taskID) != "" {
		taskPol, hasTask, err := m.GetScopePolicy(ctx, iterationID, taskID)
		if err != nil {
			return ScopePolicy{}, err
		}
		if hasTask {
			if taskPol.TargetRef != "" {
				eff.TargetRef = taskPol.TargetRef
			}
			if len(taskPol.AllowedPaths) > 0 {
				eff.AllowedPaths = append([]string(nil), taskPol.AllowedPaths...)
			}
			if len(taskPol.DeniedPaths) > 0 {
				eff.DeniedPaths = append(eff.DeniedPaths, taskPol.DeniedPaths...)
			}
			if taskPol.RequireCommits {
				eff.RequireCommits = true
			}
			if taskPol.ForbidBaselineDrift {
				eff.ForbidBaselineDrift = true
			}
		}
	}
	var normErr error
	eff.AllowedPaths, normErr = NormalizeScopePatterns(eff.AllowedPaths)
	if normErr != nil {
		return ScopePolicy{}, normErr
	}
	eff.DeniedPaths, normErr = NormalizeScopePatterns(eff.DeniedPaths)
	if normErr != nil {
		return ScopePolicy{}, normErr
	}
	return eff, nil
}

// Capture inspects real git state for the given task attempt and persists the authoritative record.
// Agent-reported commit SHAs are checked for audit discrepancy only and never trusted.
func (m *Manager) Capture(ctx context.Context, in CaptureInput) (Record, error) {
	if m.ws == nil {
		return Record{}, ErrWorkspaceUnavailable
	}
	iterID := strings.TrimSpace(in.IterationID)
	taskID := strings.TrimSpace(in.TaskID)
	if iterID == "" || taskID == "" || in.AttemptNo <= 0 {
		return Record{}, fmt.Errorf("%w: iterationId, taskId, and positive attemptNo are required", ErrInvalidInput)
	}

	// Resolve per-attempt worktree record (I19) to guarantee independent baselines for concurrent tasks.
	var (
		worktreeID  string
		host        = strings.TrimSpace(in.Host)
		repoRoot    = strings.TrimSpace(in.RepoRoot)
		worktreeRel = strings.TrimSpace(in.WorktreeRel)
		branch      = strings.TrimSpace(in.Branch)
		baseRef     = strings.TrimSpace(in.BaseRef)
		baseCommit  = strings.TrimSpace(in.BaseCommit)
	)
	if wt, wtErr := m.store.GetWorktreeForAttemptOrLatest(ctx, iterID, taskID, in.AttemptNo); wtErr == nil {
		worktreeID = wt.ID
		if host == "" {
			host = wt.Host
		}
		if repoRoot == "" {
			repoRoot = wt.RepoRoot
		}
		if worktreeRel == "" {
			worktreeRel = wt.WorktreeRel
		}
		if branch == "" {
			branch = wt.Branch
		}
		if baseRef == "" {
			baseRef = wt.BaseRef
		}
		if baseCommit == "" {
			baseCommit = wt.BaseCommit
		}
	} else if !errors.Is(wtErr, domain.ErrNotFound) {
		return Record{}, wtErr
	}

	if host == "" || repoRoot == "" || baseCommit == "" {
		return Record{}, fmt.Errorf("%w: host, repoRoot, and baseCommit are required (or must exist in task_worktrees)", ErrInvalidInput)
	}

	effPol, err := m.ResolveEffectivePolicy(ctx, iterID, taskID)
	if err != nil {
		return Record{}, err
	}
	targetRef := strings.TrimSpace(in.TargetRef)
	if targetRef == "" {
		targetRef = effPol.TargetRef
	}
	if targetRef == "" {
		targetRef = baseRef
	}

	allowed := effPol.AllowedPaths
	if len(in.AllowedPaths) > 0 {
		allowed, err = NormalizeScopePatterns(in.AllowedPaths)
		if err != nil {
			return Record{}, err
		}
	}
	denied := append([]string(nil), effPol.DeniedPaths...)
	if len(in.DeniedPaths) > 0 {
		denied = append(denied, in.DeniedPaths...)
		denied, err = NormalizeScopePatterns(denied)
		if err != nil {
			return Record{}, err
		}
	}
	requireCommits := effPol.RequireCommits
	if in.RequireCommits != nil {
		requireCommits = *in.RequireCommits
	}
	forbidDrift := effPol.ForbidBaselineDrift
	if in.ForbidBaselineDrift != nil {
		forbidDrift = *in.ForbidBaselineDrift
	}

	snap, err := probeGit(ctx, m.ws, probeTarget{
		Host:        host,
		RepoRoot:    repoRoot,
		WorktreeRel: worktreeRel,
		BaseRef:     baseRef,
		BaseCommit:  baseCommit,
		TargetRef:   targetRef,
		GrantID:     strings.TrimSpace(in.GrantID),
	})
	if err != nil {
		return Record{}, err
	}

	outOfScope := EvaluateScope(snap.ChangedFiles, allowed, denied)
	violations := evaluateViolations(snap, branch, outOfScope, requireCommits, forbidDrift)
	directAcceptAllowed := len(violations) == 0

	reportedCommits := normalizeReportedCommits(in.ReportedCommits)
	reportedMismatch := detectReportedMismatch(reportedCommits, snap)

	rec := Record{
		ID:                  fmt.Sprintf("gitrec_%s_%s_a%d", iterID, taskID, in.AttemptNo),
		IterationID:         iterID,
		TaskID:              taskID,
		AttemptNo:           in.AttemptNo,
		WorktreeID:          worktreeID,
		Host:                host,
		RepoRoot:            repoRoot,
		WorktreeRel:         worktreeRel,
		Branch:              branch,
		ObservedBranch:      snap.ObservedBranch,
		BaseRef:             baseRef,
		BaseCommit:          baseCommit,
		TargetRef:           targetRef,
		TargetRefCommit:     snap.TargetRefCommit,
		MergeBaseCommit:     snap.MergeBaseCommit,
		HeadCommit:          snap.HeadCommit,
		BaselineIntact:      snap.BaselineIntact,
		BaselineDrifted:     snap.BaselineDrifted,
		Commits:             snap.Commits,
		CommittedFiles:      snap.CommittedFiles,
		UncommittedFiles:    snap.UncommittedFiles,
		ChangedFiles:        snap.ChangedFiles,
		OutOfScopeFiles:     outOfScope,
		ScopeAllowed:        allowed,
		ScopeDenied:         denied,
		ReportedCommits:     reportedCommits,
		ReportedMismatch:    reportedMismatch,
		DirectAcceptAllowed: directAcceptAllowed,
		// Always preserve the worktree when violations exist so rework keeps full context.
		PreserveWorktree: !directAcceptAllowed,
		Violations:       violations,
	}

	saved, err := m.store.UpsertTaskGitRecord(ctx, encodeRecord(rec))
	if err != nil {
		return Record{}, err
	}
	decoded := decodeRecord(saved)

	eventKind := "git_record.captured"
	if !decoded.DirectAcceptAllowed {
		eventKind = "git_record.rejected"
	}
	actor := strings.TrimSpace(in.Actor)
	if actor == "" {
		actor = "system"
	}
	payload, _ := json.Marshal(map[string]any{
		"recordId":            decoded.ID,
		"recordVersion":       decoded.RecordVersion,
		"baseCommit":          decoded.BaseCommit,
		"headCommit":          decoded.HeadCommit,
		"commitCount":         len(decoded.Commits),
		"changedFileCount":    len(decoded.ChangedFiles),
		"uncommittedCount":    len(decoded.UncommittedFiles),
		"outOfScopeCount":     len(decoded.OutOfScopeFiles),
		"baselineIntact":      decoded.BaselineIntact,
		"baselineDrifted":     decoded.BaselineDrifted,
		"reportedMismatch":    decoded.ReportedMismatch,
		"directAcceptAllowed": decoded.DirectAcceptAllowed,
		"preserveWorktree":    decoded.PreserveWorktree,
		"violations":          decoded.Violations,
	})
	_, _ = m.store.AppendEvent(ctx, domain.Event{
		IterationID: iterID,
		TaskID:      taskID,
		AttemptNo:   in.AttemptNo,
		Kind:        eventKind,
		Actor:       actor,
		PayloadJSON: string(payload),
	})

	return decoded, nil
}

// Get returns the persisted git record for a specific task attempt.
func (m *Manager) Get(ctx context.Context, iterationID, taskID string, attemptNo int) (Record, error) {
	if strings.TrimSpace(iterationID) == "" || strings.TrimSpace(taskID) == "" || attemptNo <= 0 {
		return Record{}, fmt.Errorf("%w: iterationId, taskId, and positive attemptNo are required", ErrInvalidInput)
	}
	saved, err := m.store.GetTaskGitRecord(ctx, strings.TrimSpace(iterationID), strings.TrimSpace(taskID), attemptNo)
	if err != nil {
		return Record{}, err
	}
	return decodeRecord(saved), nil
}

// GetLatestByTask returns the highest-attempt persisted git record for a task.
func (m *Manager) GetLatestByTask(ctx context.Context, iterationID, taskID string) (Record, error) {
	if strings.TrimSpace(iterationID) == "" || strings.TrimSpace(taskID) == "" {
		return Record{}, fmt.Errorf("%w: iterationId and taskId are required", ErrInvalidInput)
	}
	saved, err := m.store.GetLatestTaskGitRecord(ctx, strings.TrimSpace(iterationID), strings.TrimSpace(taskID))
	if err != nil {
		return Record{}, err
	}
	return decodeRecord(saved), nil
}

// List returns persisted git records for an iteration (optionally filtered by taskID).
func (m *Manager) List(ctx context.Context, iterationID, taskID string) ([]Record, error) {
	if strings.TrimSpace(iterationID) == "" {
		return nil, fmt.Errorf("%w: iterationId is required", ErrInvalidInput)
	}
	rows, err := m.store.ListTaskGitRecords(ctx, strings.TrimSpace(iterationID), strings.TrimSpace(taskID))
	if err != nil {
		return nil, err
	}
	out := make([]Record, 0, len(rows))
	for _, r := range rows {
		out = append(out, decodeRecord(r))
	}
	return out, nil
}

// VerifyForMerge validates whether a recorded task attempt is eligible for direct acceptance / merge.
// C4d (I26) calls this before running pre-merge checks and landing to the target branch.
// Any violation rejects direct acceptance and sets PreserveWorktree = true so the rework workspace stays intact.
func (m *Manager) VerifyForMerge(ctx context.Context, in VerifyInput) (VerifyResult, error) {
	iterID := strings.TrimSpace(in.IterationID)
	taskID := strings.TrimSpace(in.TaskID)
	if iterID == "" || taskID == "" {
		return VerifyResult{}, fmt.Errorf("%w: iterationId and taskId are required", ErrInvalidInput)
	}

	var (
		rec Record
		err error
	)
	if in.AttemptNo > 0 {
		rec, err = m.Get(ctx, iterID, taskID, in.AttemptNo)
	} else {
		rec, err = m.GetLatestByTask(ctx, iterID, taskID)
	}
	if err != nil {
		return VerifyResult{}, err
	}

	violations := append([]Violation(nil), rec.Violations...)
	outOfScope := append([]string(nil), rec.OutOfScopeFiles...)
	currentHead := rec.HeadCommit
	currentTarget := rec.TargetRefCommit

	if in.ExpectedRecordVersion > 0 && rec.RecordVersion != in.ExpectedRecordVersion {
		violations = appendUniqueViolation(violations, Violation{
			Code:    ViolationVersionMismatch,
			Message: fmt.Sprintf("expected git record version %d, got %d", in.ExpectedRecordVersion, rec.RecordVersion),
		})
	}
	if expHead := strings.TrimSpace(in.ExpectedHeadCommit); expHead != "" && rec.HeadCommit != expHead {
		violations = appendUniqueViolation(violations, Violation{
			Code:    ViolationHeadMismatch,
			Message: fmt.Sprintf("expected head commit %s, recorded %s", expHead, rec.HeadCommit),
		})
	}

	liveRecheck := true
	if in.LiveRecheck != nil {
		liveRecheck = *in.LiveRecheck
	}
	if liveRecheck {
		if m.ws == nil {
			return VerifyResult{}, ErrWorkspaceUnavailable
		}
		effPol, polErr := m.ResolveEffectivePolicy(ctx, iterID, taskID)
		if polErr != nil {
			return VerifyResult{}, polErr
		}
		snap, probeErr := probeGit(ctx, m.ws, probeTarget{
			Host:        rec.Host,
			RepoRoot:    rec.RepoRoot,
			WorktreeRel: rec.WorktreeRel,
			BaseRef:     rec.BaseRef,
			BaseCommit:  rec.BaseCommit,
			TargetRef:   rec.TargetRef,
			GrantID:     strings.TrimSpace(in.GrantID),
		})
		if probeErr != nil {
			return VerifyResult{}, probeErr
		}
		currentHead = snap.HeadCommit
		currentTarget = snap.TargetRefCommit

		liveOutOfScope := EvaluateScope(snap.ChangedFiles, rec.ScopeAllowed, rec.ScopeDenied)
		if len(liveOutOfScope) > 0 {
			outOfScope = mergeUniqueStrings(outOfScope, liveOutOfScope)
		}
		liveViolations := evaluateViolations(snap, rec.Branch, liveOutOfScope, effPol.RequireCommits, effPol.ForbidBaselineDrift)
		for _, v := range liveViolations {
			violations = appendUniqueViolation(violations, v)
		}
		if !snap.WorktreeMissing && rec.HeadCommit != "" && snap.HeadCommit != rec.HeadCommit {
			violations = appendUniqueViolation(violations, Violation{
				Code:    ViolationHeadMismatch,
				Message: fmt.Sprintf("live HEAD %s differs from recorded head commit %s", snap.HeadCommit, rec.HeadCommit),
			})
		}
	}

	if expTarget := strings.TrimSpace(in.ExpectedTargetCommit); expTarget != "" && currentTarget != "" && currentTarget != expTarget {
		violations = appendUniqueViolation(violations, Violation{
			Code:    ViolationTargetMismatch,
			Message: fmt.Sprintf("target ref %s moved to %s (expected %s)", rec.TargetRef, currentTarget, expTarget),
		})
	}

	allowed := len(violations) == 0
	return VerifyResult{
		Allowed:             allowed,
		ReworkRequired:      !allowed,
		PreserveWorktree:    !allowed,
		LiveChecked:         liveRecheck,
		Record:              rec,
		CurrentHeadCommit:   currentHead,
		CurrentTargetCommit: currentTarget,
		OutOfScopeFiles:     outOfScope,
		Violations:          violations,
	}, nil
}

func evaluateViolations(
	snap probeSnapshot,
	expectedBranch string,
	outOfScope []string,
	requireCommits bool,
	forbidBaselineDrift bool,
) []Violation {
	violations := make([]Violation, 0)
	if snap.WorktreeMissing {
		return append(violations, Violation{
			Code:    ViolationWorktreeMissing,
			Message: "task worktree directory is missing",
		})
	}
	if !snap.BaselineIntact {
		violations = append(violations, Violation{
			Code:    ViolationBaselineRewritten,
			Message: "recorded baseline commit is no longer an ancestor of HEAD (history rewritten)",
		})
	}
	if expectedBranch != "" && snap.ObservedBranch != expectedBranch {
		violations = append(violations, Violation{
			Code:    ViolationBranchMismatch,
			Message: fmt.Sprintf("expected branch %q, observed %q", expectedBranch, snap.ObservedBranch),
		})
	}
	if len(snap.UncommittedFiles) > 0 {
		paths := make([]string, 0, len(snap.UncommittedFiles))
		for _, u := range snap.UncommittedFiles {
			paths = append(paths, u.Path)
		}
		violations = append(violations, Violation{
			Code:    ViolationUncommittedChanges,
			Message: fmt.Sprintf("worktree has %d uncommitted change(s)", len(snap.UncommittedFiles)),
			Paths:   paths,
		})
	}
	if len(outOfScope) > 0 {
		violations = append(violations, Violation{
			Code:    ViolationOutOfScope,
			Message: fmt.Sprintf("%d changed file(s) outside allowed scope", len(outOfScope)),
			Paths:   outOfScope,
		})
	}
	if forbidBaselineDrift && snap.BaselineDrifted {
		violations = append(violations, Violation{
			Code:    ViolationBaselineDrifted,
			Message: fmt.Sprintf("target baseline moved to %s", snap.TargetRefCommit),
		})
	}
	if requireCommits && len(snap.Commits) == 0 {
		violations = append(violations, Violation{
			Code:    ViolationNoCommits,
			Message: "no commits recorded above baseline",
		})
	}
	return violations
}

func appendUniqueViolation(existing []Violation, candidate Violation) []Violation {
	for i := range existing {
		if existing[i].Code == candidate.Code {
			if len(candidate.Paths) > 0 {
				existing[i].Paths = mergeUniqueStrings(existing[i].Paths, candidate.Paths)
			}
			return existing
		}
	}
	return append(existing, candidate)
}

func mergeUniqueStrings(a, b []string) []string {
	seen := make(map[string]struct{}, len(a)+len(b))
	out := make([]string, 0, len(a)+len(b))
	for _, s := range a {
		if _, ok := seen[s]; !ok {
			seen[s] = struct{}{}
			out = append(out, s)
		}
	}
	for _, s := range b {
		if _, ok := seen[s]; !ok {
			seen[s] = struct{}{}
			out = append(out, s)
		}
	}
	return out
}

func normalizeReportedCommits(raw []string) []string {
	if len(raw) == 0 {
		return []string{}
	}
	out := make([]string, 0, len(raw))
	for _, sha := range raw {
		s := strings.TrimSpace(sha)
		if s != "" {
			out = append(out, s)
		}
	}
	return out
}

func detectReportedMismatch(reported []string, snap probeSnapshot) bool {
	if len(reported) == 0 {
		return false
	}
	actualSet := make(map[string]struct{}, len(snap.Commits))
	for _, c := range snap.Commits {
		actualSet[c.SHA] = struct{}{}
	}
	if len(reported) != len(snap.Commits) {
		return true
	}
	for _, sha := range reported {
		if _, ok := actualSet[sha]; !ok {
			return true
		}
	}
	return false
}

func decodeScopePolicy(s store.GitScopePolicy) ScopePolicy {
	var allowed, denied []string
	_ = json.Unmarshal([]byte(s.AllowedPathsJSON), &allowed)
	_ = json.Unmarshal([]byte(s.DeniedPathsJSON), &denied)
	if allowed == nil {
		allowed = []string{}
	}
	if denied == nil {
		denied = []string{}
	}
	return ScopePolicy{
		IterationID:         s.IterationID,
		TaskID:              s.TaskID,
		TargetRef:           s.TargetRef,
		AllowedPaths:        allowed,
		DeniedPaths:         denied,
		RequireCommits:      s.RequireCommits,
		ForbidBaselineDrift: s.ForbidBaselineDrift,
		UpdatedAt:           s.UpdatedAt,
	}
}

func encodeRecord(r Record) store.TaskGitRecord {
	mustJSON := func(v any) string {
		b, err := json.Marshal(v)
		if err != nil || string(b) == "null" {
			return "[]"
		}
		return string(b)
	}
	return store.TaskGitRecord{
		ID:                   r.ID,
		IterationID:          r.IterationID,
		TaskID:               r.TaskID,
		AttemptNo:            r.AttemptNo,
		WorktreeID:           r.WorktreeID,
		Host:                 r.Host,
		RepoRoot:             r.RepoRoot,
		WorktreeRel:          r.WorktreeRel,
		Branch:               r.Branch,
		ObservedBranch:       r.ObservedBranch,
		BaseRef:              r.BaseRef,
		BaseCommit:           r.BaseCommit,
		TargetRef:            r.TargetRef,
		TargetRefCommit:      r.TargetRefCommit,
		MergeBaseCommit:      r.MergeBaseCommit,
		HeadCommit:           r.HeadCommit,
		BaselineIntact:       r.BaselineIntact,
		BaselineDrifted:      r.BaselineDrifted,
		CommitsJSON:          mustJSON(r.Commits),
		CommittedFilesJSON:   mustJSON(r.CommittedFiles),
		UncommittedFilesJSON: mustJSON(r.UncommittedFiles),
		ChangedFilesJSON:     mustJSON(r.ChangedFiles),
		OutOfScopeFilesJSON:  mustJSON(r.OutOfScopeFiles),
		ScopeAllowedJSON:     mustJSON(r.ScopeAllowed),
		ScopeDeniedJSON:      mustJSON(r.ScopeDenied),
		ReportedCommitsJSON:  mustJSON(r.ReportedCommits),
		ReportedMismatch:     r.ReportedMismatch,
		DirectAcceptAllowed:  r.DirectAcceptAllowed,
		PreserveWorktree:     r.PreserveWorktree,
		ViolationsJSON:       mustJSON(r.Violations),
		RecordVersion:        r.RecordVersion,
		RecordedAt:           r.RecordedAt,
		UpdatedAt:            r.UpdatedAt,
	}
}

func decodeRecord(s store.TaskGitRecord) Record {
	rec := Record{
		ID:                  s.ID,
		IterationID:         s.IterationID,
		TaskID:              s.TaskID,
		AttemptNo:           s.AttemptNo,
		WorktreeID:          s.WorktreeID,
		Host:                s.Host,
		RepoRoot:            s.RepoRoot,
		WorktreeRel:         s.WorktreeRel,
		Branch:              s.Branch,
		ObservedBranch:      s.ObservedBranch,
		BaseRef:             s.BaseRef,
		BaseCommit:          s.BaseCommit,
		TargetRef:           s.TargetRef,
		TargetRefCommit:     s.TargetRefCommit,
		MergeBaseCommit:     s.MergeBaseCommit,
		HeadCommit:          s.HeadCommit,
		BaselineIntact:      s.BaselineIntact,
		BaselineDrifted:     s.BaselineDrifted,
		ReportedMismatch:    s.ReportedMismatch,
		DirectAcceptAllowed: s.DirectAcceptAllowed,
		PreserveWorktree:    s.PreserveWorktree,
		RecordVersion:       s.RecordVersion,
		RecordedAt:          s.RecordedAt,
		UpdatedAt:           s.UpdatedAt,
		Commits:             []CommitInfo{},
		CommittedFiles:      []CommittedFile{},
		UncommittedFiles:    []UncommittedFile{},
		ChangedFiles:        []string{},
		OutOfScopeFiles:     []string{},
		ScopeAllowed:        []string{},
		ScopeDenied:         []string{},
		ReportedCommits:     []string{},
		Violations:          []Violation{},
	}
	_ = json.Unmarshal([]byte(s.CommitsJSON), &rec.Commits)
	_ = json.Unmarshal([]byte(s.CommittedFilesJSON), &rec.CommittedFiles)
	_ = json.Unmarshal([]byte(s.UncommittedFilesJSON), &rec.UncommittedFiles)
	_ = json.Unmarshal([]byte(s.ChangedFilesJSON), &rec.ChangedFiles)
	_ = json.Unmarshal([]byte(s.OutOfScopeFilesJSON), &rec.OutOfScopeFiles)
	_ = json.Unmarshal([]byte(s.ScopeAllowedJSON), &rec.ScopeAllowed)
	_ = json.Unmarshal([]byte(s.ScopeDeniedJSON), &rec.ScopeDenied)
	_ = json.Unmarshal([]byte(s.ReportedCommitsJSON), &rec.ReportedCommits)
	_ = json.Unmarshal([]byte(s.ViolationsJSON), &rec.Violations)
	return rec
}
