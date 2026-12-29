package planreview

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"slices"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/dag"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

type Manager struct {
	st *store.Store
}

func NewManager(st *store.Store) *Manager {
	return &Manager{st: st}
}

type ProposeInput struct {
	IterationID     string         `json:"iterationId"`
	Snapshot        *PlanSnapshot  `json:"snapshot,omitempty"`
	Scope           *ScopeSnapshot `json:"scope,omitempty"`
	CreatedBy       string         `json:"createdBy,omitempty"`
	EventID         string         `json:"eventId,omitempty"`
	ForceNewVersion bool           `json:"forceNewVersion,omitempty"`
}

type ProposeResult struct {
	Version         store.PlanVersionRecord `json:"version"`
	Changed         bool                    `json:"changed"`
	RequiresHuman   bool                    `json:"requiresHuman"`
	HumanReasons    []string                `json:"humanReasons,omitempty"`
	Diff            PlanDiff                `json:"diff"`
	ActiveVersionNo int                     `json:"activeVersionNo"`
}

type DecideInput struct {
	IterationID         string `json:"iterationId"`
	VersionNo           int    `json:"versionNo"`
	ExpectedFingerprint string `json:"expectedFingerprint,omitempty"`
	HumanActor          string `json:"humanActor"`
	Note                string `json:"note,omitempty"`
	EventID             string `json:"eventId,omitempty"`
}

type DispatchableResult struct {
	Approved         bool                     `json:"approved"`
	ActiveVersionNo  int                      `json:"activeVersionNo"`
	ActiveVersion    *store.PlanVersionRecord `json:"activeVersion,omitempty"`
	ActiveSnapshot   *PlanSnapshot            `json:"activeSnapshot,omitempty"`
	PendingVersionNo int                      `json:"pendingVersionNo,omitempty"`
	ReviewPolicy     store.PlanReviewPolicy   `json:"reviewPolicy"`
}

func validateHumanActor(actor string) error {
	a := strings.TrimSpace(actor)
	if a == "" {
		return fmt.Errorf("%w: empty actor", ErrHumanActorRequired)
	}
	lower := strings.ToLower(a)
	for _, forbidden := range []string{"auto:", "plugin:", "agent:", "system:"} {
		if strings.HasPrefix(lower, forbidden) {
			return fmt.Errorf("%w: non-human actor %q cannot approve or reject plans", ErrHumanActorRequired, actor)
		}
	}
	return nil
}

func validateSnapshot(s PlanSnapshot) error {
	ids := make(map[string]struct{}, len(s.Tasks))
	for _, t := range s.Tasks {
		if !domain.StableIDRegexp.MatchString(t.ID) {
			return fmt.Errorf("%w: invalid task id %q", ErrInvalidPlanInput, t.ID)
		}
		if strings.TrimSpace(t.Title) == "" {
			return fmt.Errorf("%w: task %q title is required", ErrInvalidPlanInput, t.ID)
		}
		if _, dup := ids[t.ID]; dup {
			return fmt.Errorf("%w: duplicate task id %q", ErrInvalidPlanInput, t.ID)
		}
		if t.Kind != "" && !t.Kind.Valid() {
			return fmt.Errorf("%w: invalid task kind %q", ErrInvalidPlanInput, t.Kind)
		}
		if t.Source != "" && !t.Source.Valid() {
			return fmt.Errorf("%w: invalid task source %q", ErrInvalidPlanInput, t.Source)
		}
		if t.Status != "" && !t.Status.Valid() {
			return fmt.Errorf("%w: invalid task status %q", ErrInvalidPlanInput, t.Status)
		}
		ids[t.ID] = struct{}{}
	}
	edges := make([]dag.EdgeInput, len(s.Edges))
	for i, e := range s.Edges {
		edges[i] = dag.EdgeInput{TaskID: e.TaskID, DependsOnTaskID: e.DependsOnTaskID}
	}
	if err := dag.ValidateEdges(ids, edges); err != nil {
		return fmt.Errorf("%w: %v", ErrInvalidPlanInput, err)
	}
	return nil
}

func (m *Manager) SetPolicy(
	ctx context.Context,
	iterationID string,
	policy store.PlanReviewPolicy,
	actor, eventID string,
) (store.PlanSettings, error) {
	if strings.TrimSpace(iterationID) == "" {
		return store.PlanSettings{}, fmt.Errorf("%w: iterationId is required", ErrInvalidPlanInput)
	}
	return m.st.SetPlanReviewPolicy(ctx, iterationID, policy, eventID, actor)
}

func (m *Manager) GetPolicy(ctx context.Context, iterationID string) (store.PlanSettings, error) {
	if strings.TrimSpace(iterationID) == "" {
		return store.PlanSettings{}, fmt.Errorf("%w: iterationId is required", ErrInvalidPlanInput)
	}
	return m.st.GetPlanSettings(ctx, iterationID)
}

// ProposeVersion records a new plan version and evaluates whether it takes effect
// automatically or waits for human confirmation while the previous approved version keeps running.
func (m *Manager) ProposeVersion(ctx context.Context, in ProposeInput) (ProposeResult, error) {
	if strings.TrimSpace(in.IterationID) == "" {
		return ProposeResult{}, fmt.Errorf("%w: iterationId is required", ErrInvalidPlanInput)
	}

	var res ProposeResult
	err := m.st.WithTx(ctx, func(tx *sql.Tx) error {
		it, err := m.st.GetIterationTx(ctx, tx, in.IterationID)
		if err != nil {
			return err
		}
		settings, err := m.st.GetPlanSettingsTx(ctx, tx, in.IterationID)
		if err != nil {
			return err
		}

		var nextSnap PlanSnapshot
		if in.Snapshot != nil {
			nextSnap = *in.Snapshot
		} else {
			nextSnap, err = m.captureSnapshotFromDBTx(ctx, tx, it, in.Scope)
			if err != nil {
				return err
			}
		}
		if err := validateSnapshot(nextSnap); err != nil {
			return err
		}
		nextSnap = normalizeSnapshot(nextSnap)
		fp := ComputeSnapshotFingerprint(nextSnap)

		var baseSnap *PlanSnapshot
		var activeRec store.PlanVersionRecord
		if settings.ActiveVersionNo > 0 {
			activeRec, err = m.st.GetPlanVersionTx(ctx, tx, in.IterationID, settings.ActiveVersionNo)
			if err != nil {
				return err
			}
			var decoded PlanSnapshot
			if err := json.Unmarshal([]byte(activeRec.SnapshotJSON), &decoded); err != nil {
				return fmt.Errorf("decode active plan snapshot: %w", err)
			}
			baseSnap = &decoded
			if activeRec.PlanFingerprint == fp && !in.ForceNewVersion {
				res = ProposeResult{
					Version:         activeRec,
					Changed:         false,
					RequiresHuman:   false,
					ActiveVersionNo: settings.ActiveVersionNo,
				}
				return nil
			}
		}

		diff := DiffSnapshots(baseSnap, nextSnap)
		hasHumanApproval := settings.FirstApprovedAt > 0
		requiresHuman, reasons := EvaluateReview(settings.ReviewPolicy, hasHumanApproval, diff)

		snapBytes, err := json.Marshal(nextSnap)
		if err != nil {
			return fmt.Errorf("marshal plan snapshot: %w", err)
		}
		diffBytes, err := json.Marshal(diff)
		if err != nil {
			return fmt.Errorf("marshal plan diff: %w", err)
		}
		reasonsBytes, err := json.Marshal(reasons)
		if err != nil {
			return fmt.Errorf("marshal human reasons: %w", err)
		}

		rec := store.PlanVersionRecord{
			IterationID:      in.IterationID,
			ParentVersionNo:  settings.ActiveVersionNo,
			ReviewPolicy:     settings.ReviewPolicy,
			PlanFingerprint:  fp,
			Direction:        nextSnap.Direction,
			SnapshotJSON:     string(snapBytes),
			DiffJSON:         string(diffBytes),
			RequiresHuman:    requiresHuman,
			HumanReasonsJSON: string(reasonsBytes),
			CreatedBy:        in.CreatedBy,
		}

		eventKind := "plan.version_pending_approval"
		if requiresHuman {
			rec.Status = store.PlanVersionPendingApproval
		} else {
			rec.Status = store.PlanVersionApproved
			rec.DecidedBy = "auto:" + string(settings.ReviewPolicy)
			eventKind = "plan.version_auto_approved"
		}

		created, err := m.st.CreatePlanVersionTx(ctx, tx, rec, in.EventID, eventKind, in.CreatedBy)
		if err != nil {
			return err
		}

		if !requiresHuman {
			settings.ActiveVersionNo = created.VersionNo
			if _, err := m.st.UpsertPlanSettingsTx(ctx, tx, settings); err != nil {
				return err
			}
		}

		res = ProposeResult{
			Version:         created,
			Changed:         true,
			RequiresHuman:   requiresHuman,
			HumanReasons:    reasons,
			Diff:            diff,
			ActiveVersionNo: settings.ActiveVersionNo,
		}
		return nil
	})
	if err != nil {
		return ProposeResult{}, err
	}
	return res, nil
}

func (m *Manager) captureSnapshotFromDBTx(
	ctx context.Context,
	tx *sql.Tx,
	it domain.Iteration,
	scope *ScopeSnapshot,
) (PlanSnapshot, error) {
	tasks, err := m.st.ListTasksTx(ctx, tx, it.ID)
	if err != nil {
		return PlanSnapshot{}, err
	}
	edges, err := m.st.ListEdgesTx(ctx, tx, it.ID)
	if err != nil {
		return PlanSnapshot{}, err
	}
	// What somebody brought after the stop is not planned until the person lets it in.
	held := map[string]bool{}
	for _, t := range tasks {
		held[t.ID] = t.Status == domain.TaskPendingApproval && t.WaitReason == store.WaitArrivedAfterStop
	}
	tasks = slices.DeleteFunc(tasks, func(t domain.Task) bool { return held[t.ID] })
	edges = slices.DeleteFunc(edges, func(e domain.TaskEdge) bool { return held[e.TaskID] || held[e.DependsOnTaskID] })
	snap := PlanSnapshot{
		Direction: it.Direction,
		Tasks:     make([]TaskSnapshot, len(tasks)),
		Edges:     make([]EdgeSnapshot, len(edges)),
	}
	for i, t := range tasks {
		snap.Tasks[i] = TaskSnapshot{
			ID:                 t.ID,
			Title:              t.Title,
			Description:        t.Description,
			AcceptanceCriteria: t.AcceptanceCriteria,
			Kind:               t.Kind,
			Source:             t.Source,
			Priority:           t.Priority,
			Status:             t.Status,
			UserAssigned:       t.Source == domain.SourceManual,
		}
	}
	for i, e := range edges {
		snap.Edges[i] = EdgeSnapshot{TaskID: e.TaskID, DependsOnTaskID: e.DependsOnTaskID}
	}
	if scope != nil {
		snap.Scope = *scope
	}
	return snap, nil
}

func (m *Manager) ApproveVersion(ctx context.Context, in DecideInput) (store.PlanVersionRecord, error) {
	return m.decide(ctx, in, true)
}

func (m *Manager) RejectVersion(ctx context.Context, in DecideInput) (store.PlanVersionRecord, error) {
	return m.decide(ctx, in, false)
}

func (m *Manager) decide(ctx context.Context, in DecideInput, approve bool) (store.PlanVersionRecord, error) {
	if strings.TrimSpace(in.IterationID) == "" || in.VersionNo <= 0 {
		return store.PlanVersionRecord{}, fmt.Errorf("%w: iterationId and positive versionNo are required", ErrInvalidPlanInput)
	}
	if err := validateHumanActor(in.HumanActor); err != nil {
		return store.PlanVersionRecord{}, err
	}
	var decided store.PlanVersionRecord
	err := m.st.WithTx(ctx, func(tx *sql.Tx) error {
		var err error
		decided, err = m.st.DecidePlanVersionTx(
			ctx, tx, in.IterationID, in.VersionNo, in.ExpectedFingerprint,
			approve, strings.TrimSpace(in.HumanActor), in.Note, in.EventID,
		)
		return err
	})
	if err != nil {
		return store.PlanVersionRecord{}, err
	}
	return decided, nil
}

func (m *Manager) GetVersion(ctx context.Context, iterationID string, versionNo int) (store.PlanVersionRecord, error) {
	return m.st.GetPlanVersion(ctx, iterationID, versionNo)
}

func (m *Manager) ListVersions(ctx context.Context, iterationID string) ([]store.PlanVersionRecord, error) {
	if _, err := m.st.GetIteration(ctx, iterationID); err != nil {
		return nil, err
	}
	return m.st.ListPlanVersions(ctx, iterationID)
}

// DispatchablePlan returns the active approved plan version for dispatch.
// While a newer version is pending_approval, this continues returning the previously approved version.
func (m *Manager) DispatchablePlan(ctx context.Context, iterationID string) (DispatchableResult, error) {
	var out DispatchableResult
	err := m.st.WithTx(ctx, func(tx *sql.Tx) error {
		if _, err := m.st.GetIterationTx(ctx, tx, iterationID); err != nil {
			return err
		}
		settings, err := m.st.GetPlanSettingsTx(ctx, tx, iterationID)
		if err != nil {
			return err
		}
		pendingVer, err := m.st.LatestPendingPlanVersionTx(ctx, tx, iterationID)
		if err != nil {
			return err
		}
		out = DispatchableResult{
			Approved:         settings.ActiveVersionNo > 0,
			ActiveVersionNo:  settings.ActiveVersionNo,
			PendingVersionNo: pendingVer,
			ReviewPolicy:     settings.ReviewPolicy,
		}
		if settings.ActiveVersionNo > 0 {
			rec, err := m.st.GetPlanVersionTx(ctx, tx, iterationID, settings.ActiveVersionNo)
			if err != nil {
				return err
			}
			var snap PlanSnapshot
			if err := json.Unmarshal([]byte(rec.SnapshotJSON), &snap); err != nil {
				return fmt.Errorf("decode active plan snapshot: %w", err)
			}
			out.ActiveVersion = &rec
			out.ActiveSnapshot = &snap
		}
		return nil
	})
	if err != nil {
		return DispatchableResult{}, err
	}
	return out, nil
}

// CanDispatchTask reports whether taskID is permitted to run under the currently active approved plan.
// Unapproved plans (or tasks introduced only in a pending_approval version) return false.
func (m *Manager) CanDispatchTask(ctx context.Context, iterationID, taskID string) (bool, string, error) {
	dp, err := m.DispatchablePlan(ctx, iterationID)
	if err != nil {
		return false, "", err
	}
	if !dp.Approved || dp.ActiveSnapshot == nil {
		return false, "no_approved_plan", nil
	}
	for _, t := range dp.ActiveSnapshot.Tasks {
		if t.ID == taskID {
			if isCancelledStatus(t.Status) {
				return false, "task_cancelled_in_active_plan", nil
			}
			return true, "", nil
		}
	}
	if dp.PendingVersionNo > 0 {
		return false, "task_pending_plan_approval", nil
	}
	return false, "task_not_in_active_plan", nil
}
