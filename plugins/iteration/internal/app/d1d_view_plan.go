package app

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/dag"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planreview"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func init() {
	registerModule("d1d_view_plan", registerD1dViewPlan)
}

func registerD1dViewPlan(r *Registry, a *App) {
	r.RegisterViewMethod("ui.iteration.plan.approve", a.handleViewPlanApprove)
	r.RegisterViewMethod("ui.iteration.plan.edit_approve", a.handleViewPlanEditApprove)
	r.RegisterViewMethod("ui.iteration.plan.get", a.handleViewPlanGet)
	r.RegisterViewMethod("ui.iteration.plan.reject", a.handleViewPlanReject)
}

type uiPlanDiffCounts struct {
	Added           int `json:"added"`
	Updated         int `json:"updated"`
	Removed         int `json:"removed"`
	Cancelled       int `json:"cancelled"`
	EdgesAdded      int `json:"edgesAdded"`
	EdgesRemoved    int `json:"edgesRemoved"`
	CriteriaChanged int `json:"criteriaChanged"`
}

type uiPlanVersionSummary struct {
	VersionNo       int                     `json:"versionNo"`
	ParentVersionNo int                     `json:"parentVersionNo"`
	Status          store.PlanVersionStatus `json:"status"`
	ReviewPolicy    store.PlanReviewPolicy  `json:"reviewPolicy"`
	PlanFingerprint string                  `json:"planFingerprint"`
	RequiresHuman   bool                    `json:"requiresHuman"`
	HumanReasons    []string                `json:"humanReasons"`
	CreatedBy       string                  `json:"createdBy"`
	DecidedBy       string                  `json:"decidedBy,omitempty"`
	DecisionNote    string                  `json:"decisionNote,omitempty"`
	CreatedAt       int64                   `json:"createdAt"`
	DecidedAt       int64                   `json:"decidedAt,omitempty"`
	IsActive        bool                    `json:"isActive"`
	IsPending       bool                    `json:"isPending"`
	DiffCounts      uiPlanDiffCounts        `json:"diffCounts"`
}

type uiPlanTaskBrief struct {
	ID                 string            `json:"id"`
	Title              string            `json:"title"`
	Description        string            `json:"description,omitempty"`
	AcceptanceCriteria string            `json:"acceptanceCriteria,omitempty"`
	Priority           int               `json:"priority"`
	Source             domain.TaskSource `json:"source"`
	Status             domain.TaskStatus `json:"status"`
	UserAssigned       bool              `json:"userAssigned,omitempty"`
}

type uiPlanTaskChange struct {
	ID                         string            `json:"id"`
	Title                      string            `json:"title"`
	PreviousTitle              string            `json:"previousTitle,omitempty"`
	TitleChanged               bool              `json:"titleChanged,omitempty"`
	DescriptionChanged         bool              `json:"descriptionChanged,omitempty"`
	PreviousDescription        string            `json:"previousDescription,omitempty"`
	NextDescription            string            `json:"nextDescription,omitempty"`
	AcceptanceCriteriaChanged  bool              `json:"acceptanceCriteriaChanged,omitempty"`
	PreviousAcceptanceCriteria string            `json:"previousAcceptanceCriteria,omitempty"`
	NextAcceptanceCriteria     string            `json:"nextAcceptanceCriteria,omitempty"`
	PriorityChanged            bool              `json:"priorityChanged,omitempty"`
	PreviousPriority           int               `json:"previousPriority,omitempty"`
	NextPriority               int               `json:"nextPriority,omitempty"`
	StatusChanged              bool              `json:"statusChanged,omitempty"`
	PreviousStatus             domain.TaskStatus `json:"previousStatus,omitempty"`
	NextStatus                 domain.TaskStatus `json:"nextStatus,omitempty"`
}

type uiPlanEdgeDiff struct {
	TaskID          string `json:"taskId"`
	TaskTitle       string `json:"taskTitle"`
	DependsOnTaskID string `json:"dependsOnTaskId"`
	DependsOnTitle  string `json:"dependsOnTitle"`
}

type uiPlanDiffDetail struct {
	DirectionChanged   bool               `json:"directionChanged"`
	PreviousDirection  string             `json:"previousDirection,omitempty"`
	NextDirection      string             `json:"nextDirection,omitempty"`
	AddedTasks         []uiPlanTaskBrief  `json:"addedTasks"`
	UpdatedTasks       []uiPlanTaskChange `json:"updatedTasks"`
	RemovedTasks       []uiPlanTaskBrief  `json:"removedTasks"`
	CancelledTasks     []uiPlanTaskBrief  `json:"cancelledTasks"`
	AddedEdges         []uiPlanEdgeDiff   `json:"addedEdges"`
	RemovedEdges       []uiPlanEdgeDiff   `json:"removedEdges"`
	ScopeExpanded      bool               `json:"scopeExpanded"`
	ExpandedAgents     []string           `json:"expandedAgents"`
	ExpandedRoots      []string           `json:"expandedRoots"`
	ExpandedPurposes   []string           `json:"expandedPurposes"`
	ExpandedCommands   []string           `json:"expandedCommands"`
	CriteriaChangedCnt int                `json:"criteriaChangedCount"`
}

type uiPlanSelectedDetail struct {
	Summary          uiPlanVersionSummary    `json:"summary"`
	Direction        string                  `json:"direction"`
	BaseVersionNo    int                     `json:"baseVersionNo"`
	Diff             uiPlanDiffDetail        `json:"diff"`
	EditableSnapshot planreview.PlanSnapshot `json:"editableSnapshot"`
}

type uiPlanResponse struct {
	IterationID        string                  `json:"iterationId"`
	ReviewPolicy       store.PlanReviewPolicy  `json:"reviewPolicy"`
	ActiveVersionNo    int                     `json:"activeVersionNo"`
	PendingVersionNo   int                     `json:"pendingVersionNo"`
	FirstApprovedAt    int64                   `json:"firstApprovedAt,omitempty"`
	FirstReviewPromise bool                    `json:"firstReviewPromise"`
	OldPlanRunning     bool                    `json:"oldPlanRunning"`
	Versions           []uiPlanVersionSummary  `json:"versions"`
	Selected           *uiPlanSelectedDetail   `json:"selected,omitempty"`
	Revision           int64                   `json:"revision"`
	LatestSeq          int64                   `json:"latestSeq"`
}

func (a *App) handleViewPlanGet(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	if _, err := RequireHumanViewActor(req); err != nil {
		return nil, err
	}
	var in struct {
		IterationID string `json:"iterationId"`
		VersionNo   int    `json:"versionNo,omitempty"`
	}
	if len(req.Params) > 0 {
		if err := json.Unmarshal(req.Params, &in); err != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid ui.iteration.plan.get params", nil)
		}
	}
	in.IterationID = strings.TrimSpace(in.IterationID)
	if in.IterationID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	return a.buildPlanView(ctx, in.IterationID, in.VersionNo)
}

func (a *App) handleViewPlanApprove(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	actor, err := RequireHumanViewActor(req)
	if err != nil {
		return nil, err
	}
	st, err := a.Store()
	if err != nil {
		return nil, err
	}
	var in struct {
		IterationID         string `json:"iterationId"`
		VersionNo           int    `json:"versionNo"`
		ExpectedFingerprint string `json:"expectedFingerprint"`
		Note                string `json:"note,omitempty"`
	}
	if len(req.Params) > 0 {
		if err := json.Unmarshal(req.Params, &in); err != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid ui.iteration.plan.approve params", nil)
		}
	}
	in.IterationID = strings.TrimSpace(in.IterationID)
	in.ExpectedFingerprint = strings.TrimSpace(in.ExpectedFingerprint)
	if in.IterationID == "" || in.VersionNo <= 0 || in.ExpectedFingerprint == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId, versionNo, and expectedFingerprint are required", nil)
	}

	mgr := planreview.NewManager(st)
	eventID := fmt.Sprintf("ui-plan-approve-%s-v%d-%d", in.IterationID, in.VersionNo, st.NowMs())
	if _, err := mgr.ApproveVersion(ctx, planreview.DecideInput{
		IterationID:         in.IterationID,
		VersionNo:           in.VersionNo,
		ExpectedFingerprint: in.ExpectedFingerprint,
		HumanActor:          actor,
		Note:                strings.TrimSpace(in.Note),
		EventID:             eventID,
	}); err != nil {
		return nil, mapC3aError(err)
	}

	if pm, pmErr := a.PlannerManager(); pmErr == nil && pm != nil {
		_, _ = pm.ApplyApprovedPlan(ctx, in.IterationID, actor)
	}
	a.triggerAutoWake(in.IterationID, "plan_approved")
	return a.buildPlanView(ctx, in.IterationID, in.VersionNo)
}

func (a *App) handleViewPlanReject(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	actor, err := RequireHumanViewActor(req)
	if err != nil {
		return nil, err
	}
	st, err := a.Store()
	if err != nil {
		return nil, err
	}
	var in struct {
		IterationID         string `json:"iterationId"`
		VersionNo           int    `json:"versionNo"`
		ExpectedFingerprint string `json:"expectedFingerprint"`
		Note                string `json:"note"`
	}
	if len(req.Params) > 0 {
		if err := json.Unmarshal(req.Params, &in); err != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid ui.iteration.plan.reject params", nil)
		}
	}
	in.IterationID = strings.TrimSpace(in.IterationID)
	in.ExpectedFingerprint = strings.TrimSpace(in.ExpectedFingerprint)
	in.Note = strings.TrimSpace(in.Note)
	if in.IterationID == "" || in.VersionNo <= 0 || in.ExpectedFingerprint == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId, versionNo, and expectedFingerprint are required", nil)
	}
	if in.Note == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "rejection note is required", nil)
	}

	mgr := planreview.NewManager(st)
	eventID := fmt.Sprintf("ui-plan-reject-%s-v%d-%d", in.IterationID, in.VersionNo, st.NowMs())
	if _, err := mgr.RejectVersion(ctx, planreview.DecideInput{
		IterationID:         in.IterationID,
		VersionNo:           in.VersionNo,
		ExpectedFingerprint: in.ExpectedFingerprint,
		HumanActor:          actor,
		Note:                in.Note,
		EventID:             eventID,
	}); err != nil {
		return nil, mapC3aError(err)
	}
	a.triggerAutoWake(in.IterationID, "plan_sent_back") // the main agent's turn: planner.ReconcileIteration
	return a.buildPlanView(ctx, in.IterationID, in.VersionNo)
}

func (a *App) handleViewPlanEditApprove(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	actor, err := RequireHumanViewActor(req)
	if err != nil {
		return nil, err
	}
	st, err := a.Store()
	if err != nil {
		return nil, err
	}
	var in struct {
		IterationID         string                  `json:"iterationId"`
		VersionNo           int                     `json:"versionNo"`
		ExpectedFingerprint string                  `json:"expectedFingerprint"`
		Snapshot            planreview.PlanSnapshot `json:"snapshot"`
		Note                string                  `json:"note,omitempty"`
	}
	if len(req.Params) > 0 {
		if err := json.Unmarshal(req.Params, &in); err != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid ui.iteration.plan.edit_approve params", nil)
		}
	}
	in.IterationID = strings.TrimSpace(in.IterationID)
	in.ExpectedFingerprint = strings.TrimSpace(in.ExpectedFingerprint)
	if in.IterationID == "" || in.VersionNo <= 0 || in.ExpectedFingerprint == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId, versionNo, and expectedFingerprint are required", nil)
	}
	if err := validateEditedSnapshot(in.Snapshot); err != nil {
		if errors.Is(err, dag.ErrCycleDetected) || errors.Is(err, dag.ErrSelfDependency) ||
			errors.Is(err, dag.ErrDuplicateEdge) || errors.Is(err, dag.ErrMissingTask) {
			return nil, a.mapDAGViewError(ctx, in.IterationID, err)
		}
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	}

	var newVersionNo int
	err = st.WithTx(ctx, func(tx *sql.Tx) error {
		if _, err := st.GetIterationTx(ctx, tx, in.IterationID); err != nil {
			return err
		}
		pendingRec, err := st.GetPlanVersionTx(ctx, tx, in.IterationID, in.VersionNo)
		if err != nil {
			return err
		}
		if pendingRec.Status != store.PlanVersionPendingApproval {
			return fmt.Errorf("%w: plan version %d has status %q", domain.ErrVersionConflict, in.VersionNo, pendingRec.Status)
		}
		if pendingRec.PlanFingerprint != in.ExpectedFingerprint {
			return fmt.Errorf("%w: plan version %d fingerprint mismatch", domain.ErrVersionConflict, in.VersionNo)
		}

		settings, err := st.GetPlanSettingsTx(ctx, tx, in.IterationID)
		if err != nil {
			return err
		}

		var baseSnap *planreview.PlanSnapshot
		if settings.ActiveVersionNo > 0 {
			activeRec, err := st.GetPlanVersionTx(ctx, tx, in.IterationID, settings.ActiveVersionNo)
			if err != nil {
				return err
			}
			var decoded planreview.PlanSnapshot
			if err := json.Unmarshal([]byte(activeRec.SnapshotJSON), &decoded); err != nil {
				return fmt.Errorf("decode active plan snapshot: %w", err)
			}
			baseSnap = &decoded
		}

		fp := planreview.ComputeSnapshotFingerprint(in.Snapshot)
		diff := planreview.DiffSnapshots(baseSnap, in.Snapshot)
		snapBytes, err := json.Marshal(in.Snapshot)
		if err != nil {
			return err
		}
		diffBytes, err := json.Marshal(diff)
		if err != nil {
			return err
		}

		note := strings.TrimSpace(in.Note)
		if note == "" {
			note = fmt.Sprintf("edited from v%d and approved", in.VersionNo)
		}
		now := st.NowMs()
		eventID := fmt.Sprintf("ui-plan-edit-approve-%s-v%d-%d", in.IterationID, in.VersionNo, now)
		created, err := st.CreatePlanVersionTx(ctx, tx, store.PlanVersionRecord{
			IterationID:      in.IterationID,
			ParentVersionNo:  settings.ActiveVersionNo,
			Status:           store.PlanVersionApproved,
			ReviewPolicy:     settings.ReviewPolicy,
			PlanFingerprint:  fp,
			Direction:        strings.TrimSpace(in.Snapshot.Direction),
			SnapshotJSON:     string(snapBytes),
			DiffJSON:         string(diffBytes),
			RequiresHuman:    true,
			HumanReasonsJSON: pendingRec.HumanReasonsJSON,
			CreatedBy:        actor,
			DecidedBy:        actor,
			DecisionNote:     note,
			DecidedAt:        now,
		}, eventID, "plan.version_edited_and_approved", actor)
		if err != nil {
			return err
		}
		newVersionNo = created.VersionNo

		if _, err := tx.ExecContext(ctx, `
			UPDATE plan_versions
			SET status = ?, decided_by = ?, decision_note = ?, decided_at = ?
			WHERE iteration_id = ? AND version_no < ? AND status = ?
		`, string(store.PlanVersionSuperseded), actor,
			fmt.Sprintf("edited and approved as v%d", created.VersionNo), now,
			in.IterationID, created.VersionNo, string(store.PlanVersionPendingApproval)); err != nil {
			return fmt.Errorf("supersede pending versions: %w", err)
		}

		settings.ActiveVersionNo = created.VersionNo
		if settings.FirstApprovedAt == 0 {
			settings.FirstApprovedAt = now
		}
		if _, err := st.UpsertPlanSettingsTx(ctx, tx, settings); err != nil {
			return err
		}
		return st.GoOnWithApprovedPlanTx(ctx, tx, in.IterationID, actor)
	})
	if err != nil {
		return nil, mapC3aError(err)
	}

	if pm, pmErr := a.PlannerManager(); pmErr == nil && pm != nil {
		_, _ = pm.ApplyApprovedPlan(ctx, in.IterationID, actor)
	}
	a.triggerAutoWake(in.IterationID, "plan_edit_approved")
	return a.buildPlanView(ctx, in.IterationID, newVersionNo)
}

func validateEditedSnapshot(s planreview.PlanSnapshot) error {
	ids := make(map[string]struct{}, len(s.Tasks))
	for _, t := range s.Tasks {
		if !domain.StableIDRegexp.MatchString(t.ID) {
			return fmt.Errorf("%w: invalid task id %q", planreview.ErrInvalidPlanInput, t.ID)
		}
		if strings.TrimSpace(t.Title) == "" {
			return fmt.Errorf("%w: task %q title is required", planreview.ErrInvalidPlanInput, t.ID)
		}
		if _, dup := ids[t.ID]; dup {
			return fmt.Errorf("%w: duplicate task id %q", planreview.ErrInvalidPlanInput, t.ID)
		}
		ids[t.ID] = struct{}{}
	}
	edges := make([]dag.EdgeInput, len(s.Edges))
	for i, e := range s.Edges {
		edges[i] = dag.EdgeInput{TaskID: e.TaskID, DependsOnTaskID: e.DependsOnTaskID}
	}
	return dag.ValidateEdges(ids, edges)
}

func (a *App) buildPlanView(ctx context.Context, iterationID string, requestedVersion int) (uiPlanResponse, error) {
	st, err := a.Store()
	if err != nil {
		return uiPlanResponse{}, err
	}
	if _, err := st.GetIteration(ctx, iterationID); err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			return uiPlanResponse{}, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iteration not found", nil)
		}
		return uiPlanResponse{}, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, "failed to load iteration", nil)
	}
	settings, err := st.GetPlanSettings(ctx, iterationID)
	if err != nil {
		return uiPlanResponse{}, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, "failed to load plan settings", nil)
	}
	versions, err := st.ListPlanVersions(ctx, iterationID)
	if err != nil {
		return uiPlanResponse{}, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, "failed to list plan versions", nil)
	}
	latestSeq, err := st.LatestEventSeq(ctx)
	if err != nil {
		return uiPlanResponse{}, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, "failed to read event cursor", nil)
	}

	byVersion := make(map[int]store.PlanVersionRecord, len(versions))
	pendingVersionNo := 0
	for _, v := range versions {
		byVersion[v.VersionNo] = v
		if v.Status == store.PlanVersionPendingApproval && v.VersionNo > pendingVersionNo {
			pendingVersionNo = v.VersionNo
		}
	}

	summaries := make([]uiPlanVersionSummary, 0, len(versions))
	for _, v := range versions {
		baseRec := resolveBaseVersion(v, byVersion)
		detail := computeDetailedPlanDiff(baseRec, v)
		summaries = append(summaries, buildVersionSummary(v, settings.ActiveVersionNo, detail))
	}

	selectedVerNo := requestedVersion
	if selectedVerNo <= 0 {
		switch {
		case pendingVersionNo > 0:
			selectedVerNo = pendingVersionNo
		case settings.ActiveVersionNo > 0:
			selectedVerNo = settings.ActiveVersionNo
		case len(versions) > 0:
			selectedVerNo = versions[0].VersionNo
		}
	}

	var selected *uiPlanSelectedDetail
	if rec, ok := byVersion[selectedVerNo]; ok {
		baseRec := resolveBaseVersion(rec, byVersion)
		detail := computeDetailedPlanDiff(baseRec, rec)
		var snap planreview.PlanSnapshot
		_ = json.Unmarshal([]byte(rec.SnapshotJSON), &snap)
		if snap.Tasks == nil {
			snap.Tasks = make([]planreview.TaskSnapshot, 0)
		}
		if snap.Edges == nil {
			snap.Edges = make([]planreview.EdgeSnapshot, 0)
		}
		baseVerNo := 0
		if baseRec != nil {
			baseVerNo = baseRec.VersionNo
		}
		selected = &uiPlanSelectedDetail{
			Summary:          buildVersionSummary(rec, settings.ActiveVersionNo, detail),
			Direction:        rec.Direction,
			BaseVersionNo:    baseVerNo,
			Diff:             detail,
			EditableSnapshot: snap,
		}
	}

	return uiPlanResponse{
		IterationID:        iterationID,
		ReviewPolicy:       settings.ReviewPolicy,
		ActiveVersionNo:    settings.ActiveVersionNo,
		PendingVersionNo:   pendingVersionNo,
		FirstApprovedAt:    settings.FirstApprovedAt,
		FirstReviewPromise: settings.ReviewPolicy == store.PlanReviewFirstReview && settings.FirstApprovedAt == 0,
		OldPlanRunning:     pendingVersionNo > 0 && settings.ActiveVersionNo > 0,
		Versions:           summaries,
		Selected:           selected,
		Revision:           a.viewHub().Revision(),
		LatestSeq:          latestSeq,
	}, nil
}

func resolveBaseVersion(cur store.PlanVersionRecord, byVersion map[int]store.PlanVersionRecord) *store.PlanVersionRecord {
	if cur.ParentVersionNo > 0 {
		if parent, ok := byVersion[cur.ParentVersionNo]; ok {
			return &parent
		}
	}
	return nil
}

func buildVersionSummary(v store.PlanVersionRecord, activeVerNo int, diff uiPlanDiffDetail) uiPlanVersionSummary {
	var reasons []string
	if v.HumanReasonsJSON != "" {
		_ = json.Unmarshal([]byte(v.HumanReasonsJSON), &reasons)
	}
	if reasons == nil {
		reasons = make([]string, 0)
	}
	return uiPlanVersionSummary{
		VersionNo:       v.VersionNo,
		ParentVersionNo: v.ParentVersionNo,
		Status:          v.Status,
		ReviewPolicy:    v.ReviewPolicy,
		PlanFingerprint: v.PlanFingerprint,
		RequiresHuman:   v.RequiresHuman,
		HumanReasons:    reasons,
		CreatedBy:       v.CreatedBy,
		DecidedBy:       v.DecidedBy,
		DecisionNote:    v.DecisionNote,
		CreatedAt:       v.CreatedAt,
		DecidedAt:       v.DecidedAt,
		IsActive:        v.VersionNo == activeVerNo,
		IsPending:       v.Status == store.PlanVersionPendingApproval,
		DiffCounts: uiPlanDiffCounts{
			Added:           len(diff.AddedTasks),
			Updated:         len(diff.UpdatedTasks),
			Removed:         len(diff.RemovedTasks),
			Cancelled:       len(diff.CancelledTasks),
			EdgesAdded:      len(diff.AddedEdges),
			EdgesRemoved:    len(diff.RemovedEdges),
			CriteriaChanged: diff.CriteriaChangedCnt,
		},
	}
}

func computeDetailedPlanDiff(baseRec *store.PlanVersionRecord, cur store.PlanVersionRecord) uiPlanDiffDetail {
	var curSnap planreview.PlanSnapshot
	_ = json.Unmarshal([]byte(cur.SnapshotJSON), &curSnap)

	var baseSnap *planreview.PlanSnapshot
	if baseRec != nil {
		var decoded planreview.PlanSnapshot
		if err := json.Unmarshal([]byte(baseRec.SnapshotJSON), &decoded); err == nil {
			baseSnap = &decoded
		}
	}

	rawDiff := planreview.DiffSnapshots(baseSnap, curSnap)

	curTasks := make(map[string]planreview.TaskSnapshot, len(curSnap.Tasks))
	for _, t := range curSnap.Tasks {
		curTasks[t.ID] = t
	}
	prevTasks := make(map[string]planreview.TaskSnapshot)
	if baseSnap != nil {
		for _, t := range baseSnap.Tasks {
			prevTasks[t.ID] = t
		}
	}
	titleOf := func(id string) string {
		if t, ok := curTasks[id]; ok && t.Title != "" {
			return t.Title
		}
		if t, ok := prevTasks[id]; ok && t.Title != "" {
			return t.Title
		}
		return id
	}
	toBrief := func(t planreview.TaskSnapshot) uiPlanTaskBrief {
		return uiPlanTaskBrief{
			ID:                 t.ID,
			Title:              t.Title,
			Description:        t.Description,
			AcceptanceCriteria: t.AcceptanceCriteria,
			Priority:           t.Priority,
			Source:             t.Source,
			Status:             t.Status,
			UserAssigned:       t.IsUserAssigned(),
		}
	}

	out := uiPlanDiffDetail{
		DirectionChanged:  rawDiff.DirectionChanged,
		PreviousDirection: rawDiff.PreviousDirection,
		NextDirection:     rawDiff.NextDirection,
		AddedTasks:        make([]uiPlanTaskBrief, 0, len(rawDiff.AddedTasks)),
		UpdatedTasks:      make([]uiPlanTaskChange, 0, len(rawDiff.UpdatedTasks)),
		RemovedTasks:      make([]uiPlanTaskBrief, 0, len(rawDiff.RemovedTasks)),
		CancelledTasks:    make([]uiPlanTaskBrief, 0, len(rawDiff.CancelledTasks)),
		AddedEdges:        make([]uiPlanEdgeDiff, 0, len(rawDiff.AddedEdges)),
		RemovedEdges:      make([]uiPlanEdgeDiff, 0, len(rawDiff.RemovedEdges)),
		ScopeExpanded:     rawDiff.ScopeExpanded,
		ExpandedAgents:    nonNilStrings(rawDiff.ExpandedAgents),
		ExpandedRoots:     nonNilStrings(rawDiff.ExpandedRoots),
		ExpandedPurposes:  nonNilStrings(rawDiff.ExpandedPurposes),
		ExpandedCommands:  nonNilStrings(rawDiff.ExpandedCommands),
	}

	for _, id := range rawDiff.AddedTasks {
		if t, ok := curTasks[id]; ok {
			out.AddedTasks = append(out.AddedTasks, toBrief(t))
		}
	}
	for _, id := range rawDiff.RemovedTasks {
		if t, ok := prevTasks[id]; ok {
			out.RemovedTasks = append(out.RemovedTasks, toBrief(t))
		}
	}
	for _, id := range rawDiff.CancelledTasks {
		if t, ok := curTasks[id]; ok {
			out.CancelledTasks = append(out.CancelledTasks, toBrief(t))
		}
	}
	for _, id := range rawDiff.UpdatedTasks {
		oldT := prevTasks[id]
		newT := curTasks[id]
		ch := uiPlanTaskChange{
			ID:                         id,
			Title:                      newT.Title,
			PreviousTitle:              oldT.Title,
			TitleChanged:               oldT.Title != newT.Title,
			DescriptionChanged:         oldT.Description != newT.Description,
			PreviousDescription:        oldT.Description,
			NextDescription:            newT.Description,
			AcceptanceCriteriaChanged:  oldT.AcceptanceCriteria != newT.AcceptanceCriteria,
			PreviousAcceptanceCriteria: oldT.AcceptanceCriteria,
			NextAcceptanceCriteria:     newT.AcceptanceCriteria,
			PriorityChanged:            oldT.Priority != newT.Priority,
			PreviousPriority:           oldT.Priority,
			NextPriority:               newT.Priority,
			StatusChanged:              oldT.Status != newT.Status,
			PreviousStatus:             oldT.Status,
			NextStatus:                 newT.Status,
		}
		if ch.AcceptanceCriteriaChanged {
			out.CriteriaChangedCnt++
		}
		out.UpdatedTasks = append(out.UpdatedTasks, ch)
	}
	for _, e := range rawDiff.AddedEdges {
		out.AddedEdges = append(out.AddedEdges, uiPlanEdgeDiff{
			TaskID:          e.TaskID,
			TaskTitle:       titleOf(e.TaskID),
			DependsOnTaskID: e.DependsOnTaskID,
			DependsOnTitle:  titleOf(e.DependsOnTaskID),
		})
	}
	for _, e := range rawDiff.RemovedEdges {
		out.RemovedEdges = append(out.RemovedEdges, uiPlanEdgeDiff{
			TaskID:          e.TaskID,
			TaskTitle:       titleOf(e.TaskID),
			DependsOnTaskID: e.DependsOnTaskID,
			DependsOnTitle:  titleOf(e.DependsOnTaskID),
		})
	}
	return out
}

func nonNilStrings(in []string) []string {
	if in == nil {
		return make([]string, 0)
	}
	return in
}
