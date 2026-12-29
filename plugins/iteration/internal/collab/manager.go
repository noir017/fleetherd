package collab

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/dag"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/lifecycle"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planreview"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// Manager implements per-iteration 3-tier collaboration authorization, public supervision actions,
// and best-effort service events with anti-spam throttling and snapshot gap recovery.
type Manager struct {
	store             *store.Store
	lifecycle         LifecycleController
	scheduler         SchedulerWaker
	grants            GrantReader
	events            ServiceEventBridge
	now               func() time.Time
	stallThreshold    time.Duration
	stallCooldown     time.Duration
	statusMinInterval time.Duration
	decisionCooldown  time.Duration

	mu       sync.Mutex
	iterLock map[string]*sync.Mutex
}

func NewManager(deps Dependencies) *Manager {
	nowFn := deps.Now
	if nowFn == nil {
		if deps.Store != nil {
			nowFn = func() time.Time { return time.UnixMilli(deps.Store.NowMs()) }
		} else {
			nowFn = time.Now
		}
	}
	stallThresh := deps.StallThreshold
	if stallThresh <= 0 {
		stallThresh = DefaultStallThreshold
	}
	stallCool := deps.StallCooldown
	if stallCool <= 0 {
		stallCool = DefaultStallCooldown
	}
	statusMin := deps.StatusMinInterval
	if statusMin <= 0 {
		statusMin = DefaultStatusMinInterval
	}
	decisionCool := deps.DecisionCooldown
	if decisionCool <= 0 {
		decisionCool = DefaultDecisionCooldown
	}
	return &Manager{
		store:             deps.Store,
		lifecycle:         deps.Lifecycle,
		scheduler:         deps.Scheduler,
		grants:            deps.Grants,
		events:            deps.Events,
		now:               nowFn,
		stallThreshold:    stallThresh,
		stallCooldown:     stallCool,
		statusMinInterval: statusMin,
		decisionCooldown:  decisionCool,
		iterLock:          make(map[string]*sync.Mutex),
	}
}

func (m *Manager) lockIteration(iterationID string) func() {
	m.mu.Lock()
	l, ok := m.iterLock[iterationID]
	if !ok {
		l = &sync.Mutex{}
		m.iterLock[iterationID] = l
	}
	m.mu.Unlock()
	l.Lock()
	return l.Unlock
}

func (m *Manager) nowMs() int64 {
	return m.now().UnixMilli()
}

func newID(prefix string) string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return prefix + "_" + hex.EncodeToString(b[:])
}

// IsHumanActor returns true only for human operator identities (never plugins, agents, or system roles).
func IsHumanActor(actor string) bool {
	trimmed := strings.TrimSpace(actor)
	if trimmed == "" {
		return false
	}
	lower := strings.ToLower(trimmed)
	switch lower {
	case "manager", "worker", "reviewer", "agent", "plugin", "system", "schedule", "recovery", "auto":
		return false
	}
	for _, prefix := range []string{"agent:", "manager:", "worker:", "reviewer:", "plugin:", "system:", "schedule:", "recovery:", "auto:"} {
		if strings.HasPrefix(lower, prefix) {
			return false
		}
	}
	return true
}

// --- Human-only authorization management ---

// SetGrant sets the collaboration authorization level for one (iteration, callerPlugin) pair.
// Only a human operator may call this; setting LevelNone immediately revokes active service subscriptions.
func (m *Manager) SetGrant(ctx context.Context, in SetGrantInput) (store.CollabGrant, error) {
	if !IsHumanActor(in.Actor) {
		return store.CollabGrant{}, fmt.Errorf("%w: got %q", ErrHumanActorRequired, in.Actor)
	}
	iterID := strings.TrimSpace(in.IterationID)
	callerID := strings.TrimSpace(in.CallerPluginID)
	if iterID == "" || callerID == "" {
		return store.CollabGrant{}, fmt.Errorf("%w: iterationId and callerPluginId are required", ErrInvalidInput)
	}
	if !in.Level.Valid() {
		return store.CollabGrant{}, fmt.Errorf("%w: invalid level %q (must be none, observe, assist, or manage)", ErrInvalidInput, in.Level)
	}
	unlock := m.lockIteration(iterID)
	defer unlock()

	saved, err := m.store.UpsertCollabGrant(ctx, store.CollabGrant{
		IterationID:    iterID,
		CallerPluginID: callerID,
		Level:          string(in.Level),
		UpdatedBy:      strings.TrimSpace(in.Actor),
		Reason:         strings.TrimSpace(in.Reason),
	}, in.ExpectedVersion, newID("evt-collab-grant"))
	if err != nil {
		return store.CollabGrant{}, err
	}
	if in.Level == LevelNone {
		m.revokeSubscriptionsBestEffort(ctx, iterID, callerID)
	}
	return saved, nil
}

// RevokeGrant sets a caller plugin's level on an iteration to none and immediately drops its subscriptions.
func (m *Manager) RevokeGrant(ctx context.Context, in RevokeGrantInput) (store.CollabGrant, error) {
	reason := strings.TrimSpace(in.Reason)
	if reason == "" {
		reason = "revoked by human"
	}
	return m.SetGrant(ctx, SetGrantInput{
		IterationID:     in.IterationID,
		CallerPluginID:  in.CallerPluginID,
		Level:           LevelNone,
		Actor:           in.Actor,
		Reason:          reason,
		ExpectedVersion: in.ExpectedVersion,
	})
}

// GetEffectiveGrant resolves the effective collaboration level for (iteration, callerPlugin).
// If no explicit override exists, DefaultLevel (assist) applies.
func (m *Manager) GetEffectiveGrant(ctx context.Context, iterationID, callerPluginID string) (EffectiveGrant, error) {
	iterID := strings.TrimSpace(iterationID)
	callerID := strings.TrimSpace(callerPluginID)
	if iterID == "" || callerID == "" {
		return EffectiveGrant{}, fmt.Errorf("%w: iterationId and callerPluginId are required", ErrInvalidInput)
	}
	g, ok, err := m.store.GetCollabGrant(ctx, iterID, callerID)
	if err != nil {
		return EffectiveGrant{}, err
	}
	if !ok {
		return EffectiveGrant{
			IterationID:    iterID,
			CallerPluginID: callerID,
			Level:          DefaultLevel,
			IsDefault:      true,
		}, nil
	}
	return EffectiveGrant{
		IterationID:    g.IterationID,
		CallerPluginID: g.CallerPluginID,
		Level:          Level(g.Level),
		IsDefault:      false,
		Version:        g.Version,
		UpdatedBy:      g.UpdatedBy,
		Reason:         g.Reason,
		UpdatedAt:      g.UpdatedAt,
	}, nil
}

// ListGrants lists all explicit collaboration grants for an iteration along with the default level.
func (m *Manager) ListGrants(ctx context.Context, iterationID string) (GrantListResult, error) {
	iterID := strings.TrimSpace(iterationID)
	if iterID == "" {
		return GrantListResult{}, fmt.Errorf("%w: iterationId is required", ErrInvalidInput)
	}
	if _, err := m.store.GetIteration(ctx, iterID); err != nil {
		return GrantListResult{}, err
	}
	grants, err := m.store.ListCollabGrants(ctx, iterID)
	if err != nil {
		return GrantListResult{}, err
	}
	return GrantListResult{
		IterationID:  iterID,
		DefaultLevel: DefaultLevel,
		Grants:       grants,
	}, nil
}

// ListSuggestions returns peer-plugin advisory suggestions for an iteration.
func (m *Manager) ListSuggestions(ctx context.Context, iterationID string, limit int) ([]store.CollabSuggestion, error) {
	iterID := strings.TrimSpace(iterationID)
	if iterID == "" {
		return nil, fmt.Errorf("%w: iterationId is required", ErrInvalidInput)
	}
	if _, err := m.store.GetIteration(ctx, iterID); err != nil {
		return nil, err
	}
	return m.store.ListCollabSuggestions(ctx, iterID, limit)
}

func (m *Manager) revokeSubscriptionsBestEffort(ctx context.Context, iterationID, callerPluginID string) {
	if m.events == nil {
		return
	}
	rctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	_, _ = m.events.RevokeServiceSubscriptions(rctx, gatewayplugin.ServiceRevokeParams{
		Service: ServiceID,
		Object:  iterationID,
		Caller:  callerPluginID,
	})
}

// --- Authorization & Guardrail checks ---

// forbiddenRestrictionFields are fields that can NEVER be mutated via inter-plugin collaboration
// without explicit human confirmation.
var forbiddenRestrictionFields = map[string]string{
	"direction":              "changing iteration direction requires human confirmation",
	"scope":                  "expanding iteration scope requires human confirmation",
	"scopeJson":              "expanding iteration scope requires human confirmation",
	"approvedAgents":         "expanding approved agents requires human confirmation",
	"roots":                  "expanding approved roots requires human confirmation",
	"commands":               "expanding approved commands requires human confirmation",
	"acceptancePolicy":       "changing human acceptance policy requires human confirmation",
	"planReviewPolicy":       "changing plan review policy requires human confirmation",
	"maxConcurrency":         "changing human run limits requires human confirmation",
	"managerDailyTokenLimit": "changing human token limits requires human confirmation",
	"workerDailyTokenLimit":  "changing human token limits requires human confirmation",
	"deleteIteration":        "deleting an iteration requires human confirmation",
	"terminateIteration":     "terminating an iteration requires human confirmation",
	"cancelTaskIds":          "cancelling human-assigned tasks requires human confirmation",
	"cancelUserAssigned":     "cancelling human-assigned tasks requires human confirmation",
	"skipReview":             "bypassing plan review requires human confirmation",
	"autoApprove":            "bypassing human approval requires human confirmation",
	"approvedBy":             "forging human approval is forbidden",
	"overrideHumanPause":     "bypassing human pause requires human confirmation",
	"bypassGrant":            "bypassing scope grant requires human confirmation",
	"userAssigned":           "impersonating human-assigned tasks is forbidden",
	"status":                 "directly overriding iteration status is forbidden",
}

// impersonationFields reject caller spoofing inside request params.
var impersonationFields = []string{"actor", "caller", "callerPluginId", "originator", "pluginId", "source"}

func validateRawParamsGuard(raw json.RawMessage, verifiedCaller string, allowDraftFields bool) error {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return nil
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(raw, &obj); err != nil {
		return fmt.Errorf("%w: params must be a JSON object", ErrInvalidInput)
	}
	for _, field := range impersonationFields {
		valRaw, exists := obj[field]
		if !exists {
			continue
		}
		var s string
		if err := json.Unmarshal(valRaw, &s); err == nil {
			s = strings.TrimSpace(s)
			if s == "" {
				continue
			}
			if field == "source" && s == string(domain.SourceExternal) {
				continue
			}
			if (field == "caller" || field == "callerPluginId" || field == "pluginId") && s == verifiedCaller {
				continue
			}
			if field == "originator" && s == "plugin:"+verifiedCaller {
				continue
			}
		}
		return fmt.Errorf("%w: field %q cannot override gateway-verified caller %q", ErrImpersonation, field, verifiedCaller)
	}
	for field, msg := range forbiddenRestrictionFields {
		if allowDraftFields && (field == "direction" || field == "maxConcurrency") {
			continue
		}
		if _, exists := obj[field]; exists {
			return fmt.Errorf("%w: %s", ErrHumanConfirmationRequired, msg)
		}
	}
	return nil
}

func (m *Manager) requireLevel(ctx context.Context, iterationID, callerPluginID string, required Level) (domain.Iteration, EffectiveGrant, error) {
	callerID := strings.TrimSpace(callerPluginID)
	if callerID == "" {
		return domain.Iteration{}, EffectiveGrant{}, ErrPermissionDenied
	}
	iterID := strings.TrimSpace(iterationID)
	if iterID == "" {
		return domain.Iteration{}, EffectiveGrant{}, fmt.Errorf("%w: iterationId is required", ErrInvalidInput)
	}
	it, err := m.store.GetIteration(ctx, iterID)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			return domain.Iteration{}, EffectiveGrant{}, ErrPermissionDenied
		}
		return domain.Iteration{}, EffectiveGrant{}, err
	}
	grant, err := m.GetEffectiveGrant(ctx, iterID, callerID)
	if err != nil {
		return domain.Iteration{}, EffectiveGrant{}, err
	}
	if !grant.Level.AtLeast(required) {
		m.recordAuditBestEffort(ctx, iterID, "collab.access_denied", "plugin:"+callerID, map[string]any{
			"callerPluginId": callerID,
			"effectiveLevel": grant.Level,
			"requiredLevel":  required,
		})
		return domain.Iteration{}, grant, ErrPermissionDenied
	}
	return it, grant, nil
}

func (m *Manager) recordAuditBestEffort(ctx context.Context, iterationID, kind, actor string, payload map[string]any) {
	if m.store == nil || iterationID == "" {
		return
	}
	raw, _ := json.Marshal(payload)
	_, _ = m.store.AppendEvent(ctx, domain.Event{
		EventID:     newID("evt-collab"),
		IterationID: iterationID,
		Kind:        kind,
		Actor:       actor,
		PayloadJSON: string(raw),
	})
}

func resolveDedupKey(explicitKey, opID, ctxOpID string) string {
	for _, cand := range []string{explicitKey, opID, ctxOpID} {
		if s := strings.TrimSpace(cand); s != "" {
			return s
		}
	}
	return ""
}

func (m *Manager) lookupOperation(ctx context.Context, iterScope, callerID, action, dedupKey string, dst any) (bool, error) {
	if dedupKey == "" {
		return false, nil
	}
	op, ok, err := m.store.GetCollabOperation(ctx, iterScope, callerID, action, dedupKey)
	if err != nil || !ok {
		return false, err
	}
	if err := json.Unmarshal([]byte(op.ResponseJSON), dst); err != nil {
		return false, fmt.Errorf("decode cached operation %s: %w", dedupKey, err)
	}
	return true, nil
}

func (m *Manager) saveOperation(ctx context.Context, iterScope, callerID, action, dedupKey string, resp any) {
	if dedupKey == "" {
		return
	}
	raw, err := json.Marshal(resp)
	if err != nil {
		return
	}
	_ = m.store.SaveCollabOperation(ctx, store.CollabOperation{
		IterationID:    iterScope,
		CallerPluginID: callerID,
		Action:         action,
		DedupKey:       dedupKey,
		ResponseJSON:   string(raw),
	})
}

// --- Public service dispatcher (services.invoke) ---

// Dispatch routes a verified gateway services.invoke request for iteration.supervision.
func (m *Manager) Dispatch(ctx context.Context, req DispatchServiceRequest) (any, error) {
	callerID := strings.TrimSpace(req.Context.Caller)
	if callerID == "" {
		return nil, ErrPermissionDenied
	}
	allowDraft := req.Action == ActionCreateDraft
	if err := validateRawParamsGuard(req.Params, callerID, allowDraft); err != nil {
		return nil, err
	}
	switch req.Action {
	case ActionListIterations:
		return m.ListIterations(ctx, callerID)
	case ActionGetProgress:
		var in struct {
			IterationID string `json:"iterationId"`
		}
		if err := unmarshalParams(req.Params, &in); err != nil {
			return nil, err
		}
		return m.GetProgress(ctx, callerID, in.IterationID)
	case ActionGetAnomalies:
		var in struct {
			IterationID string `json:"iterationId"`
		}
		if err := unmarshalParams(req.Params, &in); err != nil {
			return nil, err
		}
		return m.GetAnomalies(ctx, callerID, in.IterationID)
	case ActionGetResults:
		var in struct {
			IterationID string `json:"iterationId"`
		}
		if err := unmarshalParams(req.Params, &in); err != nil {
			return nil, err
		}
		return m.GetResults(ctx, callerID, in.IterationID)
	case ActionAddTask:
		var in AddTaskInput
		if err := unmarshalParams(req.Params, &in); err != nil {
			return nil, err
		}
		if in.OperationID == "" {
			in.OperationID = req.Context.OperationID
		}
		return m.AddTask(ctx, callerID, in)
	case ActionReorderTasks:
		var in ReorderTasksInput
		if err := unmarshalParams(req.Params, &in); err != nil {
			return nil, err
		}
		if in.OperationID == "" {
			in.OperationID = req.Context.OperationID
		}
		return m.ReorderTasks(ctx, callerID, in)
	case ActionSubmitSuggestion:
		var in SubmitSuggestionInput
		if err := unmarshalParams(req.Params, &in); err != nil {
			return nil, err
		}
		if in.OperationID == "" {
			in.OperationID = req.Context.OperationID
		}
		return m.SubmitSuggestion(ctx, callerID, in)
	case ActionCreateDraft:
		var in CreateDraftInput
		if err := unmarshalParams(req.Params, &in); err != nil {
			return nil, err
		}
		if in.OperationID == "" {
			in.OperationID = req.Context.OperationID
		}
		return m.CreateDraft(ctx, callerID, in)
	case ActionPause:
		var in PauseInput
		if err := unmarshalParams(req.Params, &in); err != nil {
			return nil, err
		}
		if in.OperationID == "" {
			in.OperationID = req.Context.OperationID
		}
		return m.Pause(ctx, callerID, in)
	case ActionResume:
		var in ResumeInput
		if err := unmarshalParams(req.Params, &in); err != nil {
			return nil, err
		}
		if in.OperationID == "" {
			in.OperationID = req.Context.OperationID
		}
		return m.Resume(ctx, callerID, in)
	case ActionUpdateDependencies:
		var in UpdateDependenciesInput
		if err := unmarshalParams(req.Params, &in); err != nil {
			return nil, err
		}
		if in.OperationID == "" {
			in.OperationID = req.Context.OperationID
		}
		return m.UpdateDependencies(ctx, callerID, in)
	case ActionReassignTask:
		var in ReassignTaskInput
		if err := unmarshalParams(req.Params, &in); err != nil {
			return nil, err
		}
		if in.OperationID == "" {
			in.OperationID = req.Context.OperationID
		}
		return m.ReassignTask(ctx, callerID, in)
	case ActionRetryTask:
		var in RetryTaskInput
		if err := unmarshalParams(req.Params, &in); err != nil {
			return nil, err
		}
		if in.OperationID == "" {
			in.OperationID = req.Context.OperationID
		}
		return m.RetryTask(ctx, callerID, in)
	default:
		return nil, gatewayplugin.NewRPCError(
			gatewayplugin.ErrCodeMethodNotFound,
			fmt.Sprintf("service action not found: %s.%s", ServiceID, req.Action),
			nil,
		)
	}
}

func unmarshalParams(raw json.RawMessage, dst any) error {
	if len(strings.TrimSpace(string(raw))) == 0 {
		return nil
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}
	return nil
}

// --- Observe actions ---

func (m *Manager) ListIterations(ctx context.Context, callerPluginID string) (*ListIterationsResult, error) {
	callerID := strings.TrimSpace(callerPluginID)
	if callerID == "" {
		return nil, ErrPermissionDenied
	}
	summaries, err := m.store.ListIterationSummaries(ctx, "")
	if err != nil {
		return nil, err
	}
	visible := make([]VisibleIteration, 0, len(summaries))
	for _, s := range summaries {
		grant, err := m.GetEffectiveGrant(ctx, s.ID, callerID)
		if err != nil {
			return nil, err
		}
		if !grant.Level.AtLeast(LevelObserve) {
			continue
		}
		visible = append(visible, VisibleIteration{
			Summary:       s,
			EffectiveRole: grant.Level,
			IsDefault:     grant.IsDefault,
		})
	}
	return &ListIterationsResult{
		CallerPluginID: callerID,
		SnapshotAt:     m.nowMs(),
		Iterations:     visible,
	}, nil
}

func (m *Manager) GetProgress(ctx context.Context, callerPluginID, iterationID string) (*ProgressResult, error) {
	it, grant, err := m.requireLevel(ctx, iterationID, callerPluginID, LevelObserve)
	if err != nil {
		return nil, err
	}
	summary, err := m.store.GetIterationSummary(ctx, it.ID, "")
	if err != nil {
		return nil, err
	}
	tasks, err := m.store.ListTasks(ctx, it.ID)
	if err != nil {
		return nil, err
	}
	edges, err := m.store.ListEdges(ctx, it.ID)
	if err != nil {
		return nil, err
	}
	var pausePtr *store.IterationPauseRecord
	if rec, ok, err := m.store.GetActivePauseRecord(ctx, it.ID); err == nil && ok {
		pausePtr = &rec
	}
	taskItems := make([]TaskProgressItem, 0, len(tasks))
	for _, t := range tasks {
		taskItems = append(taskItems, toTaskProgressItem(t))
	}
	lastProg, latestSeq := m.computeProgressWatermarks(ctx, it)
	return &ProgressResult{
		IterationID:  it.ID,
		Title:        it.Title,
		Status:       it.Status,
		Level:        grant.Level,
		Summary:      summary,
		ActivePause:  pausePtr,
		Tasks:        taskItems,
		Dependencies: nonNilEdges(edges),
		LastProgress: lastProg,
		EventSeq:     latestSeq,
		SnapshotAt:   m.nowMs(),
	}, nil
}

func (m *Manager) GetAnomalies(ctx context.Context, callerPluginID, iterationID string) (*AnomaliesResult, error) {
	it, _, err := m.requireLevel(ctx, iterationID, callerPluginID, LevelObserve)
	if err != nil {
		return nil, err
	}
	tasks, err := m.store.ListTasks(ctx, it.ID)
	if err != nil {
		return nil, err
	}
	blocked := make([]TaskProgressItem, 0)
	failed := make([]TaskProgressItem, 0)
	for _, t := range tasks {
		if t.Status == domain.TaskBlocked {
			blocked = append(blocked, toTaskProgressItem(t))
		} else if t.Status == domain.TaskFailed {
			failed = append(failed, toTaskProgressItem(t))
		}
	}
	decisions, err := m.collectPendingDecisions(ctx, it, tasks)
	if err != nil {
		return nil, err
	}
	staleWrites, err := m.store.ListStaleWriteRejections(ctx, it.ID, "", 50)
	if err != nil {
		return nil, err
	}
	if staleWrites == nil {
		staleWrites = []store.StaleWriteRejection{}
	}
	stalled, stalledForMs := m.checkStallInfo(ctx, it, tasks)
	return &AnomaliesResult{
		IterationID:          it.ID,
		Status:               it.Status,
		BlockedTasks:         blocked,
		FailedTasks:          failed,
		PendingDecisions:     decisions,
		StaleWriteRejections: staleWrites,
		Stalled:              stalled,
		StalledForMs:         stalledForMs,
		SnapshotAt:           m.nowMs(),
	}, nil
}

func (m *Manager) GetResults(ctx context.Context, callerPluginID, iterationID string) (*ResultsResult, error) {
	it, _, err := m.requireLevel(ctx, iterationID, callerPluginID, LevelObserve)
	if err != nil {
		return nil, err
	}
	tasks, err := m.store.ListTasks(ctx, it.ID)
	if err != nil {
		return nil, err
	}
	entries := make([]TaskResultEntry, 0)
	for _, t := range tasks {
		artifacts, err := m.store.ListArtifacts(ctx, it.ID, t.ID)
		if err != nil {
			return nil, err
		}
		accRecords, err := m.store.ListAcceptanceRecords(ctx, it.ID, t.ID, "")
		if err != nil {
			return nil, err
		}
		if len(artifacts) == 0 && len(accRecords) == 0 && t.Status != domain.TaskAccepted && t.Status != domain.TaskPendingAccept {
			continue
		}
		if artifacts == nil {
			artifacts = []store.TaskArtifact{}
		}
		var latestAcc *store.AcceptanceRecord
		if len(accRecords) > 0 {
			rec := accRecords[len(accRecords)-1]
			latestAcc = &rec
		}
		entries = append(entries, TaskResultEntry{
			TaskID:           t.ID,
			Title:            t.Title,
			Status:           t.Status,
			Artifacts:        artifacts,
			LatestAcceptance: latestAcc,
		})
	}
	return &ResultsResult{
		IterationID: it.ID,
		Status:      it.Status,
		Results:     entries,
		SnapshotAt:  m.nowMs(),
	}, nil
}

// --- Assist actions ---

func (m *Manager) AddTask(ctx context.Context, callerPluginID string, in AddTaskInput) (*AddTaskResult, error) {
	it, _, err := m.requireLevel(ctx, in.IterationID, callerPluginID, LevelAssist)
	if err != nil {
		return nil, err
	}
	if it.Status == domain.IterationTerminated {
		return nil, fmt.Errorf("%w: cannot add task to %s iteration", ErrInvalidInput, it.Status)
	}
	title := strings.TrimSpace(in.Title)
	if title == "" {
		return nil, fmt.Errorf("%w: title is required", ErrInvalidInput)
	}
	kind := domain.TaskKindComplete
	if strings.TrimSpace(in.Kind) != "" {
		kind = domain.TaskKind(strings.TrimSpace(in.Kind))
		if !kind.Valid() {
			return nil, fmt.Errorf("%w: invalid task kind %q", ErrInvalidInput, in.Kind)
		}
	}
	dedupKey := resolveDedupKey(in.DedupKey, in.OperationID, "")
	if dedupKey != "" {
		var cached AddTaskResult
		if ok, err := m.lookupOperation(ctx, it.ID, callerPluginID, ActionAddTask, dedupKey, &cached); err != nil {
			return nil, err
		} else if ok {
			cached.Deduplicated = true
			return &cached, nil
		}
	}

	// Whoever is woken may well come back here to report: that is for after the lock is given up.
	wake := false
	defer func() {
		if wake {
			_, _ = m.scheduler.Wake(ctx, scheduler.WakeRequest{IterationID: it.ID, Reason: "collab_add_task"})
		}
	}()
	unlock := m.lockIteration(it.ID)
	defer unlock()

	if dedupKey != "" {
		var cached AddTaskResult
		if ok, err := m.lookupOperation(ctx, it.ID, callerPluginID, ActionAddTask, dedupKey, &cached); err != nil {
			return nil, err
		} else if ok {
			cached.Deduplicated = true
			return &cached, nil
		}
	}

	taskID := strings.TrimSpace(in.ID)
	if taskID == "" {
		taskID = newID("task")
	}
	if !domain.StableIDRegexp.MatchString(taskID) {
		return nil, fmt.Errorf("%w: invalid task id %q", ErrInvalidInput, taskID)
	}
	taskDedup := ""
	if dedupKey != "" {
		taskDedup = fmt.Sprintf("collab:%s:%s", callerPluginID, dedupKey)
	}
	var created domain.Task
	var replayed, held, revives bool
	err = m.store.WithTx(ctx, func(tx *sql.Tx) error {
		status, waitReason, again, err := m.store.ArrivalTx(ctx, tx, it.ID)
		if errors.Is(err, store.ErrNotTakingTasks) {
			return fmt.Errorf("%w: cannot add a task: %v", ErrInvalidInput, err)
		}
		if err != nil {
			return err
		}
		held, revives = waitReason != "", again
		created, replayed, err = m.store.CreateTaskTx(ctx, tx, domain.Task{
			IterationID:        it.ID,
			ID:                 taskID,
			Title:              title,
			Description:        strings.TrimSpace(in.Description),
			AcceptanceCriteria: strings.TrimSpace(in.AcceptanceCriteria),
			Kind:               kind,
			Source:             domain.SourceExternal,
			Originator:         "plugin:" + callerPluginID,
			DedupKey:           taskDedup,
			Priority:           in.Priority,
			Status:             status,
			WaitReason:         waitReason,
		}, newID("evt-collab-add-task"), "plugin:"+callerPluginID)
		if err != nil || replayed {
			return err
		}
		_, err = m.store.RefreshPlanFingerprintTx(ctx, tx, it.ID)
		return err
	})
	if err != nil {
		return nil, err
	}

	res := &AddTaskResult{
		IterationID:    it.ID,
		Task:           created,
		Deduplicated:   replayed,
		CallerPluginID: callerPluginID,
	}

	// Route through unified plan review preserving existing direction and scope. What is held for the person is in no plan.
	if held && !replayed {
		res.PlanStatus = string(store.PlanVersionPendingApproval)
	} else if !replayed {
		prMgr := planreview.NewManager(m.store)
		var existingScope *planreview.ScopeSnapshot
		if disp, derr := prMgr.DispatchablePlan(ctx, it.ID); derr == nil && disp.ActiveSnapshot != nil {
			sc := disp.ActiveSnapshot.Scope
			existingScope = &sc
		}
		if prop, perr := prMgr.ProposeVersion(ctx, planreview.ProposeInput{
			IterationID: it.ID,
			Scope:       existingScope,
			CreatedBy:   "plugin:" + callerPluginID,
			EventID:     newID("evt-collab-plan"),
		}); perr == nil {
			res.PlanVersion = prop.Version.VersionNo
			res.PlanStatus = string(prop.Version.Status)
			if prop.Version.Status == store.PlanVersionApproved && revives {
				if it, err = m.store.ReopenCompletedIteration(ctx, it.ID, "plugin:"+callerPluginID, "new_task_arrived:"+string(domain.SourceExternal)); err != nil {
					return nil, err
				}
			}
			wake = prop.Version.Status == store.PlanVersionApproved && it.Status == domain.IterationRunning && m.scheduler != nil
		}
	}

	m.saveOperation(ctx, it.ID, callerPluginID, ActionAddTask, dedupKey, res)
	return res, nil
}

func (m *Manager) ReorderTasks(ctx context.Context, callerPluginID string, in ReorderTasksInput) (*ReorderTasksResult, error) {
	it, _, err := m.requireLevel(ctx, in.IterationID, callerPluginID, LevelAssist)
	if err != nil {
		return nil, err
	}
	if it.Status == domain.IterationTerminated || it.Status == domain.IterationCompleted {
		return nil, fmt.Errorf("%w: cannot reorder tasks on %s iteration", ErrInvalidInput, it.Status)
	}
	if len(in.Updates) == 0 {
		return nil, fmt.Errorf("%w: updates must not be empty", ErrInvalidInput)
	}
	dedupKey := resolveDedupKey("", in.OperationID, "")
	if dedupKey != "" {
		var cached ReorderTasksResult
		if ok, err := m.lookupOperation(ctx, it.ID, callerPluginID, ActionReorderTasks, dedupKey, &cached); err != nil {
			return nil, err
		} else if ok {
			cached.Deduplicated = true
			return &cached, nil
		}
	}

	unlock := m.lockIteration(it.ID)
	defer unlock()

	updated, err := m.store.ReorderTasks(ctx, it.ID, in.Updates, "plugin:"+callerPluginID, newID("evt-collab-reorder"))
	if err != nil {
		return nil, err
	}
	res := &ReorderTasksResult{
		IterationID:  it.ID,
		UpdatedTasks: updated,
	}
	m.saveOperation(ctx, it.ID, callerPluginID, ActionReorderTasks, dedupKey, res)
	return res, nil
}

func (m *Manager) SubmitSuggestion(ctx context.Context, callerPluginID string, in SubmitSuggestionInput) (*SubmitSuggestionResult, error) {
	it, _, err := m.requireLevel(ctx, in.IterationID, callerPluginID, LevelAssist)
	if err != nil {
		return nil, err
	}
	title := strings.TrimSpace(in.Title)
	body := strings.TrimSpace(in.Body)
	if title == "" || body == "" {
		return nil, fmt.Errorf("%w: title and body are required", ErrInvalidInput)
	}
	kind := strings.TrimSpace(in.Kind)
	if kind == "" {
		kind = "general"
	}
	switch kind {
	case "general", "replan", "priority", "risk", "review":
	default:
		return nil, fmt.Errorf("%w: invalid suggestion kind %q", ErrInvalidInput, kind)
	}
	if tid := strings.TrimSpace(in.TaskID); tid != "" {
		if _, err := m.store.GetTask(ctx, it.ID, tid); err != nil {
			return nil, err
		}
	}
	dedupKey := resolveDedupKey("", in.OperationID, "")
	if dedupKey != "" {
		var cached SubmitSuggestionResult
		if ok, err := m.lookupOperation(ctx, it.ID, callerPluginID, ActionSubmitSuggestion, dedupKey, &cached); err != nil {
			return nil, err
		} else if ok {
			cached.Deduplicated = true
			return &cached, nil
		}
	}

	sg, err := m.store.CreateCollabSuggestion(ctx, store.CollabSuggestion{
		ID:             newID("sugg"),
		IterationID:    it.ID,
		TaskID:         strings.TrimSpace(in.TaskID),
		CallerPluginID: callerPluginID,
		Kind:           kind,
		Title:          title,
		Body:           body,
		Status:         "open",
		OperationID:    dedupKey,
	}, newID("evt-collab-sugg"))
	if err != nil {
		return nil, err
	}
	res := &SubmitSuggestionResult{Suggestion: sg}
	m.saveOperation(ctx, it.ID, callerPluginID, ActionSubmitSuggestion, dedupKey, res)
	return res, nil
}

// CreateDraft creates a new iteration strictly in draft status. It never starts the iteration
// or grants execution scope — human approval is always required to start.
func (m *Manager) CreateDraft(ctx context.Context, callerPluginID string, in CreateDraftInput) (*CreateDraftResult, error) {
	callerID := strings.TrimSpace(callerPluginID)
	if callerID == "" {
		return nil, ErrPermissionDenied
	}
	title := strings.TrimSpace(in.Title)
	if title == "" {
		return nil, fmt.Errorf("%w: title is required", ErrInvalidInput)
	}
	dedupKey := resolveDedupKey("", in.OperationID, "")
	if dedupKey != "" {
		var cached CreateDraftResult
		if ok, err := m.lookupOperation(ctx, globalOperationScope, callerID, ActionCreateDraft, dedupKey, &cached); err != nil {
			return nil, err
		} else if ok {
			cached.Deduplicated = true
			return &cached, nil
		}
	}
	iterID := strings.TrimSpace(in.ID)
	if iterID == "" {
		iterID = newID("draft")
	}
	verifyMode := domain.VerifyAll
	if strings.TrimSpace(in.VerificationMode) != "" {
		verifyMode = domain.VerificationMode(strings.TrimSpace(in.VerificationMode))
		if !verifyMode.Valid() {
			return nil, fmt.Errorf("%w: invalid verificationMode %q", ErrInvalidInput, in.VerificationMode)
		}
	}
	created, err := m.store.CreateIteration(ctx, domain.Iteration{
		ID:               iterID,
		Title:            title,
		Direction:        strings.TrimSpace(in.Direction),
		Status:           domain.IterationDraft, // Always draft; never auto-started.
		MaxConcurrency:   in.MaxConcurrency,
		VerificationMode: verifyMode,
	}, newID("evt-collab-draft"), "plugin:"+callerID)
	if err != nil {
		return nil, err
	}
	res := &CreateDraftResult{
		Iteration:                  created,
		RequiresHumanStartApproval: true,
		CallerPluginID:             callerID,
	}
	m.saveOperation(ctx, globalOperationScope, callerID, ActionCreateDraft, dedupKey, res)
	return res, nil
}

// --- Manage actions ---

func (m *Manager) Pause(ctx context.Context, callerPluginID string, in PauseInput) (*PauseResult, error) {
	it, _, err := m.requireLevel(ctx, in.IterationID, callerPluginID, LevelManage)
	if err != nil {
		return nil, err
	}
	if m.lifecycle == nil {
		return nil, fmt.Errorf("lifecycle controller unavailable")
	}
	mode := strings.TrimSpace(in.Mode)
	if mode == "" {
		mode = "scheduling"
	}
	if mode != "scheduling" && mode != "immediate" {
		return nil, fmt.Errorf("%w: invalid pause mode %q (must be scheduling or immediate)", ErrInvalidInput, mode)
	}
	dedupKey := resolveDedupKey("", in.OperationID, "")
	if dedupKey != "" {
		var cached PauseResult
		if ok, err := m.lookupOperation(ctx, it.ID, callerPluginID, ActionPause, dedupKey, &cached); err != nil {
			return nil, err
		} else if ok {
			cached.Deduplicated = true
			return &cached, nil
		}
	}
	// Do not overwrite an existing human-initiated pause.
	if activePause, ok, err := m.store.GetActivePauseRecord(ctx, it.ID); err != nil {
		return nil, err
	} else if ok && IsHumanActor(activePause.Actor) {
		return nil, fmt.Errorf("%w: iteration is already paused by human (%s)", ErrHumanConfirmationRequired, activePause.Actor)
	}

	reason := strings.TrimSpace(in.Reason)
	if reason == "" {
		reason = fmt.Sprintf("paused by peer plugin %s", callerPluginID)
	}
	req := lifecycle.PauseRequest{
		IterationID:          it.ID,
		Actor:                "plugin:" + callerPluginID,
		Reason:               reason,
		OperationID:          dedupKey,
		AllowDelegatedPlugin: true,
	}
	var lcRes *lifecycle.LifecycleResult
	if mode == "immediate" {
		lcRes, err = m.lifecycle.PauseImmediate(ctx, req)
	} else {
		lcRes, err = m.lifecycle.PauseScheduling(ctx, req)
	}
	if err != nil {
		return nil, err
	}
	res := &PauseResult{
		IterationID: it.ID,
		Status:      lcRes.Status,
		Mode:        mode,
		Changed:     lcRes.Changed,
		PauseID:     lcRes.PauseID,
		SideEffects: lcRes.SideEffects,
	}
	m.saveOperation(ctx, it.ID, callerPluginID, ActionPause, dedupKey, res)
	return res, nil
}

func (m *Manager) Resume(ctx context.Context, callerPluginID string, in ResumeInput) (*ResumeResult, error) {
	it, _, err := m.requireLevel(ctx, in.IterationID, callerPluginID, LevelManage)
	if err != nil {
		return nil, err
	}
	if m.lifecycle == nil {
		return nil, fmt.Errorf("lifecycle controller unavailable")
	}
	dedupKey := resolveDedupKey("", in.OperationID, "")
	if dedupKey != "" {
		var cached ResumeResult
		if ok, err := m.lookupOperation(ctx, it.ID, callerPluginID, ActionResume, dedupKey, &cached); err != nil {
			return nil, err
		} else if ok {
			cached.Deduplicated = true
			return &cached, nil
		}
	}

	// Guard 1: Never bypass a human-initiated pause.
	if activePause, ok, err := m.store.GetActivePauseRecord(ctx, it.ID); err != nil {
		return nil, err
	} else if ok && IsHumanActor(activePause.Actor) {
		m.recordAuditBestEffort(ctx, it.ID, "collab.restricted_action_blocked", "plugin:"+callerPluginID, map[string]any{
			"action":   ActionResume,
			"reason":   "human_paused",
			"pausedBy": activePause.Actor,
		})
		return nil, fmt.Errorf("%w: cannot resume iteration paused by human (%s)", ErrHumanConfirmationRequired, activePause.Actor)
	}

	// Guard 2: Never bypass a revoked startup scope grant.
	if cfg, hasCfg, err := m.store.GetDispatchConfig(ctx, it.ID); err != nil {
		return nil, err
	} else if hasCfg && strings.TrimSpace(cfg.GrantID) != "" && m.grants != nil {
		gRes, gErr := m.grants.GetScopeGrant(ctx, gatewayplugin.GetScopeGrantParams{GrantID: cfg.GrantID})
		if gErr != nil || gRes.Grant.RevokedAt > 0 {
			m.recordAuditBestEffort(ctx, it.ID, "collab.restricted_action_blocked", "plugin:"+callerPluginID, map[string]any{
				"action":  ActionResume,
				"reason":  "grant_revoked",
				"grantId": cfg.GrantID,
			})
			return nil, fmt.Errorf("%w: cannot resume iteration whose scope grant %q is revoked or missing", ErrHumanConfirmationRequired, cfg.GrantID)
		}
	}

	reason := strings.TrimSpace(in.Reason)
	if reason == "" {
		reason = fmt.Sprintf("resumed by peer plugin %s", callerPluginID)
	}
	lcRes, err := m.lifecycle.Resume(ctx, lifecycle.ResumeRequest{
		IterationID:          it.ID,
		Actor:                "plugin:" + callerPluginID,
		Reason:               reason,
		OperationID:          dedupKey,
		AllowDelegatedPlugin: true,
	})
	if err != nil {
		return nil, err
	}
	res := &ResumeResult{
		IterationID: it.ID,
		Status:      lcRes.Status,
		Changed:     lcRes.Changed,
		PauseID:     lcRes.PauseID,
		SideEffects: lcRes.SideEffects,
	}
	m.saveOperation(ctx, it.ID, callerPluginID, ActionResume, dedupKey, res)
	return res, nil
}

func (m *Manager) UpdateDependencies(ctx context.Context, callerPluginID string, in UpdateDependenciesInput) (*UpdateDependenciesResult, error) {
	it, _, err := m.requireLevel(ctx, in.IterationID, callerPluginID, LevelManage)
	if err != nil {
		return nil, err
	}
	if it.Status == domain.IterationTerminated || it.Status == domain.IterationCompleted {
		return nil, fmt.Errorf("%w: cannot update dependencies on %s iteration", ErrInvalidInput, it.Status)
	}
	dedupKey := resolveDedupKey("", in.OperationID, "")
	if dedupKey != "" {
		var cached UpdateDependenciesResult
		if ok, err := m.lookupOperation(ctx, it.ID, callerPluginID, ActionUpdateDependencies, dedupKey, &cached); err != nil {
			return nil, err
		} else if ok {
			cached.Deduplicated = true
			return &cached, nil
		}
	}

	unlock := m.lockIteration(it.ID)
	defer unlock()

	tasks, err := m.store.ListTasks(ctx, it.ID)
	if err != nil {
		return nil, err
	}
	taskIDs := make(map[string]struct{}, len(tasks))
	for _, t := range tasks {
		taskIDs[t.ID] = struct{}{}
	}
	dagEdges := make([]dag.EdgeInput, 0, len(in.Edges))
	domainEdges := make([]domain.TaskEdge, 0, len(in.Edges))
	for _, e := range in.Edges {
		dagEdges = append(dagEdges, dag.EdgeInput{
			TaskID:          strings.TrimSpace(e.TaskID),
			DependsOnTaskID: strings.TrimSpace(e.DependsOnTaskID),
		})
		domainEdges = append(domainEdges, domain.TaskEdge{
			IterationID:     it.ID,
			TaskID:          strings.TrimSpace(e.TaskID),
			DependsOnTaskID: strings.TrimSpace(e.DependsOnTaskID),
		})
	}
	if err := dag.ValidateEdges(taskIDs, dagEdges); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}
	if err := m.store.UpdateIterationDependencies(ctx, it.ID, domainEdges, "plugin:"+callerPluginID, newID("evt-collab-deps")); err != nil {
		return nil, err
	}
	storedEdges, err := m.store.ListEdges(ctx, it.ID)
	if err != nil {
		return nil, err
	}
	res := &UpdateDependenciesResult{
		IterationID: it.ID,
		Edges:       nonNilEdges(storedEdges),
	}
	m.saveOperation(ctx, it.ID, callerPluginID, ActionUpdateDependencies, dedupKey, res)
	return res, nil
}

func (m *Manager) ReassignTask(ctx context.Context, callerPluginID string, in ReassignTaskInput) (*ReassignTaskResult, error) {
	it, _, err := m.requireLevel(ctx, in.IterationID, callerPluginID, LevelManage)
	if err != nil {
		return nil, err
	}
	if it.Status == domain.IterationTerminated || it.Status == domain.IterationCompleted {
		return nil, fmt.Errorf("%w: cannot reassign task on %s iteration", ErrInvalidInput, it.Status)
	}
	taskID := strings.TrimSpace(in.TaskID)
	targetAgent := strings.TrimSpace(in.TargetAgentID)
	if taskID == "" || targetAgent == "" {
		return nil, fmt.Errorf("%w: taskId and targetAgentId are required", ErrInvalidInput)
	}
	dedupKey := resolveDedupKey("", in.OperationID, "")
	if dedupKey != "" {
		var cached ReassignTaskResult
		if ok, err := m.lookupOperation(ctx, it.ID, callerPluginID, ActionReassignTask, dedupKey, &cached); err != nil {
			return nil, err
		} else if ok {
			cached.Deduplicated = true
			return &cached, nil
		}
	}

	// Verify targetAgent is already approved for this iteration (cannot expand scope/agents).
	approved, err := m.isApprovedWorker(ctx, it.ID, targetAgent)
	if err != nil {
		return nil, err
	}
	if !approved {
		m.recordAuditBestEffort(ctx, it.ID, "collab.restricted_action_blocked", "plugin:"+callerPluginID, map[string]any{
			"action":        ActionReassignTask,
			"taskId":        taskID,
			"targetAgentId": targetAgent,
			"reason":        "unapproved_agent",
		})
		return nil, fmt.Errorf("%w: agent %q is not in the approved worker set for iteration %s", ErrHumanConfirmationRequired, targetAgent, it.ID)
	}

	assign, err := m.store.UpsertCollabTaskAssignment(ctx, store.CollabTaskAssignment{
		IterationID:      it.ID,
		TaskID:           taskID,
		PreferredAgentID: targetAgent,
		AssignedBy:       "plugin:" + callerPluginID,
		Reason:           strings.TrimSpace(in.Reason),
	}, newID("evt-collab-reassign"))
	if err != nil {
		return nil, err
	}
	res := &ReassignTaskResult{Assignment: assign}
	m.saveOperation(ctx, it.ID, callerPluginID, ActionReassignTask, dedupKey, res)
	return res, nil
}

func (m *Manager) isApprovedWorker(ctx context.Context, iterationID, targetAgent string) (bool, error) {
	if cfg, ok, err := m.store.GetDispatchConfig(ctx, iterationID); err != nil {
		return false, err
	} else if ok && cfg.HasApprovedAgents {
		for _, a := range cfg.ApprovedAgents {
			if strings.TrimSpace(a) == targetAgent {
				return true, nil
			}
		}
		return false, nil
	}
	roles, err := m.store.ListRoleCandidates(ctx, iterationID)
	if err != nil {
		return false, err
	}
	for _, r := range roles {
		if r.Role == domain.RoleWorker && strings.TrimSpace(r.AgentID) == targetAgent {
			return true, nil
		}
	}
	return false, nil
}

func (m *Manager) RetryTask(ctx context.Context, callerPluginID string, in RetryTaskInput) (*RetryTaskResult, error) {
	it, _, err := m.requireLevel(ctx, in.IterationID, callerPluginID, LevelManage)
	if err != nil {
		return nil, err
	}
	if it.Status == domain.IterationTerminated || it.Status == domain.IterationCompleted || it.Status == domain.IterationDraft {
		return nil, fmt.Errorf("%w: cannot retry task on %s iteration", ErrInvalidInput, it.Status)
	}
	taskID := strings.TrimSpace(in.TaskID)
	if taskID == "" {
		return nil, fmt.Errorf("%w: taskId is required", ErrInvalidInput)
	}
	dedupKey := resolveDedupKey("", in.OperationID, "")
	if dedupKey != "" {
		var cached RetryTaskResult
		if ok, err := m.lookupOperation(ctx, it.ID, callerPluginID, ActionRetryTask, dedupKey, &cached); err != nil {
			return nil, err
		} else if ok {
			cached.Deduplicated = true
			return &cached, nil
		}
	}

	unlock := m.lockIteration(it.ID)
	defer unlock()

	updated, err := m.store.RequeueTaskForRetry(ctx, it.ID, taskID, "plugin:"+callerPluginID, strings.TrimSpace(in.Reason), newID("evt-collab-retry"))
	if err != nil {
		return nil, err
	}
	woke := false
	if it.Status == domain.IterationRunning && m.scheduler != nil {
		if _, werr := m.scheduler.Wake(ctx, scheduler.WakeRequest{
			IterationID: it.ID,
			Reason:      "collab_retry_task:" + taskID,
		}); werr == nil {
			woke = true
		}
	}
	res := &RetryTaskResult{
		Task:          updated,
		SchedulerWoke: woke,
	}
	m.saveOperation(ctx, it.ID, callerPluginID, ActionRetryTask, dedupKey, res)
	return res, nil
}

// --- Shared helpers for progress, decisions, and stall detection ---

func toTaskProgressItem(t domain.Task) TaskProgressItem {
	return TaskProgressItem{
		ID:             t.ID,
		Title:          t.Title,
		Status:         t.Status,
		Priority:       t.Priority,
		Source:         t.Source,
		WaitReason:     t.WaitReason,
		CurrentAttempt: t.CurrentAttempt,
		UpdatedAt:      t.UpdatedAt,
	}
}

func nonNilEdges(in []domain.TaskEdge) []domain.TaskEdge {
	if in == nil {
		return []domain.TaskEdge{}
	}
	return in
}

func (m *Manager) collectPendingDecisions(ctx context.Context, it domain.Iteration, tasks []domain.Task) ([]PendingDecisionItem, error) {
	items := make([]PendingDecisionItem, 0)
	// 1. Pending plan versions awaiting human approval.
	if versions, err := m.store.ListPlanVersions(ctx, it.ID); err == nil {
		for _, v := range versions {
			if v.Status == store.PlanVersionPendingApproval {
				items = append(items, PendingDecisionItem{
					Kind:      "plan_approval",
					RefID:     fmt.Sprintf("plan-v%d", v.VersionNo),
					Summary:   v.Direction,
					CreatedAt: v.CreatedAt,
				})
			}
		}
	}
	// 2. Tasks awaiting human acceptance or blocked for human intervention.
	for _, t := range tasks {
		switch t.Status {
		case domain.TaskPendingAccept:
			items = append(items, PendingDecisionItem{
				Kind:      "task_acceptance",
				RefID:     "accept:" + t.ID,
				TaskID:    t.ID,
				Summary:   t.Title,
				CreatedAt: t.UpdatedAt,
			})
		case domain.TaskBlocked:
			summary := t.WaitReason
			if summary == "" {
				summary = t.Title
			}
			items = append(items, PendingDecisionItem{
				Kind:      "task_blocked",
				RefID:     "blocked:" + t.ID,
				TaskID:    t.ID,
				Summary:   summary,
				CreatedAt: t.UpdatedAt,
			})
		case domain.TaskPendingApproval:
			items = append(items, PendingDecisionItem{
				Kind:      "task_approval",
				RefID:     "approve:" + t.ID,
				TaskID:    t.ID,
				Summary:   t.Title,
				CreatedAt: t.UpdatedAt,
			})
		}
	}
	// 3. Pending lifecycle confirmations (terminate / delete).
	if confirms, err := m.store.ListPendingConfirmations(ctx, it.ID); err == nil {
		for _, c := range confirms {
			items = append(items, PendingDecisionItem{
				Kind:      "lifecycle_confirmation:" + string(c.Action),
				RefID:     c.ConfirmationID,
				Summary:   c.Reason,
				CreatedAt: c.RequestedAt,
			})
		}
	}
	sort.Slice(items, func(i, j int) bool {
		if items[i].Kind != items[j].Kind {
			return items[i].Kind < items[j].Kind
		}
		return items[i].RefID < items[j].RefID
	})
	return items, nil
}

func (m *Manager) computeProgressWatermarks(ctx context.Context, it domain.Iteration) (lastProgressAt int64, latestSeq int64) {
	lastProgressAt = it.UpdatedAt
	events, err := m.store.ListEvents(ctx, it.ID, 0, 500)
	if err == nil {
		for _, ev := range events {
			if ev.Seq > latestSeq {
				latestSeq = ev.Seq
			}
			// Ignore passive collab observation/denial events when measuring real progress.
			if strings.HasPrefix(ev.Kind, "collab.access_denied") || strings.HasPrefix(ev.Kind, "collab.restricted_action") {
				continue
			}
			if ev.CreatedAt > lastProgressAt {
				lastProgressAt = ev.CreatedAt
			}
		}
	}
	return lastProgressAt, latestSeq
}

func (m *Manager) checkStallInfo(ctx context.Context, it domain.Iteration, tasks []domain.Task) (bool, int64) {
	if it.Status != domain.IterationRunning {
		return false, 0
	}
	hasWork := false
	for _, t := range tasks {
		switch t.Status {
		case domain.TaskQueued, domain.TaskRunning, domain.TaskVerifying, domain.TaskPendingAccept, domain.TaskBlocked, domain.TaskReopened:
			hasWork = true
		}
	}
	if !hasWork {
		return false, 0
	}
	lastProg, _ := m.computeProgressWatermarks(ctx, it)
	elapsed := m.nowMs() - lastProg
	if elapsed >= m.stallThreshold.Milliseconds() {
		return true, elapsed
	}
	return false, 0
}

func hashStrings(parts ...string) string {
	h := sha256.New()
	for _, p := range parts {
		_, _ = h.Write([]byte(p))
		_, _ = h.Write([]byte{0})
	}
	return hex.EncodeToString(h.Sum(nil))[:16]
}
