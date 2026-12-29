package sources

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/planreview"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

const (
	IterationTasksServiceID  = "iteration.tasks"
	IterationTasksActionSub  = "submit"
	IterationTasksEventSub   = "task.submitted"
	SessionActionTasksSubmit = "tasks.submit"
)

// ServiceEventPublisher abstracts gateway services.publish for testability.
type ServiceEventPublisher interface {
	PublishServiceEvent(ctx context.Context, params gatewayplugin.ServicePublishParams, opts ...gatewayplugin.CallOptions) (gatewayplugin.ServicePublishResult, error)
}

// VerifiedCaller carries gateway-verified identity from services.invoke or sessions.call.
// It is never populated from untrusted caller params.
type VerifiedCaller struct {
	Kind         CallerKind `json:"kind"`
	ID           string     `json:"id"`
	Chain        []string   `json:"chain,omitempty"`
	OperationID  string     `json:"operationId,omitempty"`
	Conversation string     `json:"conversation,omitempty"`
	Platform     string     `json:"platform,omitempty"`
	Topic        string     `json:"topic,omitempty"`
	Host         string     `json:"host,omitempty"`
	Cwd          string     `json:"cwd,omitempty"`
	Session      string     `json:"session,omitempty"`
	Turn         int        `json:"turn,omitempty"`
}

func (c VerifiedCaller) Originator() string {
	return string(c.Kind) + ":" + strings.TrimSpace(c.ID)
}

type GrantSubmitterInput struct {
	IterationID  string            `json:"iterationId"`
	CallerKind   CallerKind        `json:"callerKind"`
	CallerID     string            `json:"callerId"`
	ScopeLabel   string            `json:"scopeLabel,omitempty"`
	AllowedKinds []domain.TaskKind `json:"allowedKinds,omitempty"`
	MaxPriority  *int              `json:"maxPriority,omitempty"`
	HumanActor   string            `json:"humanActor"`
}

type RevokeSubmitterInput struct {
	IterationID string     `json:"iterationId"`
	CallerKind  CallerKind `json:"callerKind"`
	CallerID    string     `json:"callerId"`
	HumanActor  string     `json:"humanActor"`
}

type ExternalSubmitInput struct {
	IterationID        string          `json:"iterationId"`
	ID                 string          `json:"id,omitempty"`
	Title              string          `json:"title"`
	Description        string          `json:"description,omitempty"`
	AcceptanceCriteria string          `json:"acceptanceCriteria,omitempty"`
	Kind               domain.TaskKind `json:"kind,omitempty"`
	Priority           int             `json:"priority,omitempty"`
	DedupKey           string          `json:"dedupKey,omitempty"`
	OperationID        string          `json:"operationId,omitempty"`
	RawRequest         string          `json:"rawRequest,omitempty"`

	// Explicit spoofing / scope-expansion trap fields: any attempt to set these is rejected.
	Source        domain.TaskSource `json:"source,omitempty"`
	UserAssigned  *bool             `json:"userAssigned,omitempty"`
	Originator    string            `json:"originator,omitempty"`
	Actor         string            `json:"actor,omitempty"`
	Direction     string            `json:"direction,omitempty"`
	Scope         json.RawMessage   `json:"scope,omitempty"`
	CancelTaskIDs []string          `json:"cancelTaskIds,omitempty"`
	ApprovedBy    string            `json:"approvedBy,omitempty"`
	SkipReview    bool              `json:"skipReview,omitempty"`
	AutoApprove   bool              `json:"autoApprove,omitempty"`
}

type ExternalSubmitResult struct {
	IterationID   string                       `json:"iterationId"`
	Task          domain.Task                  `json:"task"`
	Delivery      store.ExternalDeliveryRecord `json:"delivery"`
	Deduplicated  bool                         `json:"deduplicated,omitempty"`
	PlanVersionNo int                          `json:"planVersionNo,omitempty"`
	RequiresHuman bool                         `json:"requiresHuman,omitempty"`
	Dispatchable  bool                         `json:"dispatchable,omitempty"`
}

type ExternalManager struct {
	st        *store.Store
	pm        *planreview.Manager
	publisher ServiceEventPublisher
}

func NewExternalManager(st *store.Store, pm *planreview.Manager, publisher ServiceEventPublisher) *ExternalManager {
	if pm == nil && st != nil {
		pm = planreview.NewManager(st)
	}
	return &ExternalManager{
		st:        st,
		pm:        pm,
		publisher: publisher,
	}
}

func (m *ExternalManager) GrantSubmitter(ctx context.Context, in GrantSubmitterInput) (store.ExternalSubmitterRecord, error) {
	if strings.TrimSpace(in.IterationID) == "" {
		return store.ExternalSubmitterRecord{}, fmt.Errorf("%w: iterationId is required", ErrInvalidSourceInput)
	}
	if !in.CallerKind.Valid() {
		return store.ExternalSubmitterRecord{}, fmt.Errorf("%w: invalid callerKind %q", ErrInvalidSourceInput, in.CallerKind)
	}
	callerID := strings.TrimSpace(in.CallerID)
	if callerID == "" {
		return store.ExternalSubmitterRecord{}, fmt.Errorf("%w: callerId is required", ErrInvalidSourceInput)
	}
	if err := validateHumanActor(in.HumanActor); err != nil {
		return store.ExternalSubmitterRecord{}, err
	}

	kinds := in.AllowedKinds
	if len(kinds) == 0 {
		kinds = []domain.TaskKind{domain.TaskKindComplete, domain.TaskKindRequirement}
	}
	seenKinds := make(map[domain.TaskKind]struct{}, len(kinds))
	normalizedKinds := make([]domain.TaskKind, 0, len(kinds))
	for _, k := range kinds {
		if !k.Valid() {
			return store.ExternalSubmitterRecord{}, fmt.Errorf("%w: invalid allowed kind %q", ErrInvalidSourceInput, k)
		}
		if _, dup := seenKinds[k]; dup {
			continue
		}
		seenKinds[k] = struct{}{}
		normalizedKinds = append(normalizedKinds, k)
	}
	kindsBytes, err := json.Marshal(normalizedKinds)
	if err != nil {
		return store.ExternalSubmitterRecord{}, err
	}

	maxPrio := 0
	maxPrioSet := false
	if in.MaxPriority != nil {
		maxPrio = *in.MaxPriority
		maxPrioSet = true
	}

	var saved store.ExternalSubmitterRecord
	err = m.st.WithTx(ctx, func(tx *sql.Tx) error {
		if _, err := m.st.GetIterationTx(ctx, tx, in.IterationID); err != nil {
			return err
		}
		var txErr error
		saved, txErr = m.st.UpsertExternalSubmitterTx(ctx, tx, store.ExternalSubmitterRecord{
			IterationID:      in.IterationID,
			CallerKind:       string(in.CallerKind),
			CallerID:         callerID,
			ScopeLabel:       strings.TrimSpace(in.ScopeLabel),
			AllowedKindsJSON: string(kindsBytes),
			MaxPriority:      maxPrio,
			MaxPrioritySet:   maxPrioSet,
			GrantedBy:        strings.TrimSpace(in.HumanActor),
		})
		if txErr != nil {
			return txErr
		}
		_, txErr = m.st.AppendEventTx(ctx, tx, domain.Event{
			EventID:     fmt.Sprintf("ext-grant:%s:%s:%s:v%d", in.IterationID, in.CallerKind, callerID, saved.Version),
			IterationID: in.IterationID,
			Kind:        "external.submitter_granted",
			Actor:       strings.TrimSpace(in.HumanActor),
			PayloadJSON: fmt.Sprintf(`{"callerKind":%q,"callerId":%q,"scopeLabel":%q}`, in.CallerKind, callerID, saved.ScopeLabel),
		})
		return txErr
	})
	return saved, err
}

func (m *ExternalManager) RevokeSubmitter(ctx context.Context, in RevokeSubmitterInput) (store.ExternalSubmitterRecord, error) {
	if strings.TrimSpace(in.IterationID) == "" {
		return store.ExternalSubmitterRecord{}, fmt.Errorf("%w: iterationId is required", ErrInvalidSourceInput)
	}
	if !in.CallerKind.Valid() || strings.TrimSpace(in.CallerID) == "" {
		return store.ExternalSubmitterRecord{}, fmt.Errorf("%w: valid callerKind and callerId are required", ErrInvalidSourceInput)
	}
	if err := validateHumanActor(in.HumanActor); err != nil {
		return store.ExternalSubmitterRecord{}, err
	}
	callerID := strings.TrimSpace(in.CallerID)
	var revoked store.ExternalSubmitterRecord
	err := m.st.WithTx(ctx, func(tx *sql.Tx) error {
		var txErr error
		revoked, txErr = m.st.RevokeExternalSubmitterTx(ctx, tx, in.IterationID, string(in.CallerKind), callerID, strings.TrimSpace(in.HumanActor))
		if txErr != nil {
			return txErr
		}
		_, txErr = m.st.AppendEventTx(ctx, tx, domain.Event{
			EventID:     fmt.Sprintf("ext-revoke:%s:%s:%s:v%d", in.IterationID, in.CallerKind, callerID, revoked.Version),
			IterationID: in.IterationID,
			Kind:        "external.submitter_revoked",
			Actor:       strings.TrimSpace(in.HumanActor),
			PayloadJSON: fmt.Sprintf(`{"callerKind":%q,"callerId":%q}`, in.CallerKind, callerID),
		})
		return txErr
	})
	return revoked, err
}

func (m *ExternalManager) ListSubmitters(ctx context.Context, iterationID string) ([]store.ExternalSubmitterRecord, error) {
	if _, err := m.st.GetIteration(ctx, iterationID); err != nil {
		return nil, err
	}
	return m.st.ListExternalSubmitters(ctx, iterationID)
}

func (m *ExternalManager) ListDeliveries(ctx context.Context, iterationID string, limit int) ([]store.ExternalDeliveryRecord, error) {
	if _, err := m.st.GetIteration(ctx, iterationID); err != nil {
		return nil, err
	}
	return m.st.ListExternalDeliveries(ctx, iterationID, limit)
}

func hasNonEmptyJSONObject(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) || bytes.Equal(trimmed, []byte("{}")) {
		return false
	}
	return true
}

func checkAntiSpoofAndScope(caller VerifiedCaller, in ExternalSubmitInput) error {
	if in.Source != "" && in.Source != domain.SourceExternal {
		return fmt.Errorf("%w: external delivery cannot claim source=%q", ErrImpersonation, in.Source)
	}
	if in.UserAssigned != nil && *in.UserAssigned {
		return fmt.Errorf("%w: external delivery cannot set userAssigned=true", ErrImpersonation)
	}
	canonical := caller.Originator()
	if orig := strings.TrimSpace(in.Originator); orig != "" && orig != canonical {
		return fmt.Errorf("%w: originator %q does not match verified caller %q", ErrImpersonation, orig, canonical)
	}
	if act := strings.TrimSpace(in.Actor); act != "" && act != canonical {
		return fmt.Errorf("%w: actor %q does not match verified caller %q", ErrImpersonation, act, canonical)
	}

	if strings.TrimSpace(in.Direction) != "" {
		return fmt.Errorf("%w: external delivery cannot modify iteration direction", ErrScopeViolation)
	}
	if hasNonEmptyJSONObject(in.Scope) {
		return fmt.Errorf("%w: external delivery cannot expand or modify scope", ErrScopeViolation)
	}
	if len(in.CancelTaskIDs) > 0 {
		return fmt.Errorf("%w: external delivery cannot cancel tasks", ErrScopeViolation)
	}
	if strings.TrimSpace(in.ApprovedBy) != "" || in.SkipReview || in.AutoApprove {
		return fmt.Errorf("%w: external delivery cannot bypass plan review or self-approve", ErrScopeViolation)
	}
	return nil
}

func deriveExternalDedupKey(caller VerifiedCaller, in ExternalSubmitInput) string {
	if k := strings.TrimSpace(in.DedupKey); k != "" {
		return k
	}
	if k := strings.TrimSpace(in.OperationID); k != "" {
		return "op:" + k
	}
	if k := strings.TrimSpace(caller.OperationID); k != "" {
		return "op:" + k
	}
	if k := strings.TrimSpace(in.ID); k != "" {
		return "id:" + k
	}
	h := sha256.New()
	_, _ = fmt.Fprintf(h, "%s|%s|%s|%s", caller.Kind, caller.ID, strings.TrimSpace(in.Title), strings.TrimSpace(in.Description))
	return "hash:" + hex.EncodeToString(h.Sum(nil))[:16]
}

func deriveExternalTaskID(iterationID string, caller VerifiedCaller, dedupKey string) string {
	h := sha256.New()
	_, _ = fmt.Fprintf(h, "%s|external|%s|%s|%s", iterationID, caller.Kind, caller.ID, dedupKey)
	return "TE-" + hex.EncodeToString(h.Sum(nil))[:12]
}

func kindAllowed(allowedJSON string, kind domain.TaskKind) bool {
	var allowed []domain.TaskKind
	if err := json.Unmarshal([]byte(allowedJSON), &allowed); err != nil || len(allowed) == 0 {
		return true
	}
	for _, k := range allowed {
		if k == kind {
			return true
		}
	}
	return false
}

// Submit accepts a task delivered by an authorized external plugin or agent.
// Identity is strictly taken from caller (gateway-verified); impersonation, unauthorized/revoked
// callers, direction changes, and scope expansion are rejected before creating or dispatching any task.
func (m *ExternalManager) Submit(ctx context.Context, caller VerifiedCaller, in ExternalSubmitInput) (ExternalSubmitResult, error) {
	if !caller.Kind.Valid() || strings.TrimSpace(caller.ID) == "" {
		return ExternalSubmitResult{}, fmt.Errorf("%w: missing verified caller identity", ErrUnauthorizedCaller)
	}
	caller.ID = strings.TrimSpace(caller.ID)

	if strings.TrimSpace(in.IterationID) == "" {
		return ExternalSubmitResult{}, fmt.Errorf("%w: iterationId is required", ErrInvalidSourceInput)
	}

	if err := checkAntiSpoofAndScope(caller, in); err != nil {
		m.recordRejectionBestEffort(ctx, in.IterationID, caller, err.Error())
		return ExternalSubmitResult{}, err
	}

	title := strings.TrimSpace(in.Title)
	if title == "" {
		return ExternalSubmitResult{}, fmt.Errorf("%w: title is required", ErrInvalidSourceInput)
	}
	kind := in.Kind
	if kind == "" {
		kind = domain.TaskKindComplete
	}
	if !kind.Valid() {
		return ExternalSubmitResult{}, fmt.Errorf("%w: invalid kind %q", ErrInvalidSourceInput, kind)
	}
	if id := strings.TrimSpace(in.ID); id != "" && !domain.StableIDRegexp.MatchString(id) {
		return ExternalSubmitResult{}, fmt.Errorf("%w: invalid task id %q", ErrInvalidSourceInput, id)
	}

	dedupKey := deriveExternalDedupKey(caller, in)
	originator := caller.Originator()

	var (
		res           ExternalSubmitResult
		needsPlanSync bool
		scopeLabel    string
		arrival       arrived
	)

	err := m.st.WithTx(ctx, func(tx *sql.Tx) error {
		it, err := m.st.GetIterationTx(ctx, tx, in.IterationID)
		if err != nil {
			return err
		}
		if it.Status == domain.IterationTerminated {
			return fmt.Errorf("%w: iteration %q is %s", ErrScopeViolation, in.IterationID, it.Status)
		}

		// Authorization is checked BEFORE deduplication so revoked callers are immediately blocked.
		grant, err := m.st.GetExternalSubmitterTx(ctx, tx, in.IterationID, string(caller.Kind), caller.ID)
		if err != nil {
			if errors.Is(err, domain.ErrNotFound) {
				return fmt.Errorf("%w: caller %s is not authorized for iteration %s", ErrUnauthorizedCaller, originator, in.IterationID)
			}
			return err
		}
		if grant.Status != "active" {
			return fmt.Errorf("%w: caller %s authorization was revoked", ErrUnauthorizedCaller, originator)
		}
		if !kindAllowed(grant.AllowedKindsJSON, kind) {
			return fmt.Errorf("%w: caller %s is not allowed to submit task kind %q", ErrScopeViolation, originator, kind)
		}
		if grant.MaxPrioritySet && in.Priority > grant.MaxPriority {
			return fmt.Errorf("%w: priority %d exceeds caller %s maxPriority %d", ErrScopeViolation, in.Priority, originator, grant.MaxPriority)
		}
		scopeLabel = grant.ScopeLabel

		// Deduplicate repeated deliveries from the same authorized caller.
		if existingDel, delErr := m.st.GetExternalDeliveryTx(ctx, tx, in.IterationID, string(caller.Kind), caller.ID, dedupKey); delErr == nil {
			existingTask, tErr := m.st.GetTaskTx(ctx, tx, in.IterationID, existingDel.TaskID)
			if tErr != nil {
				return tErr
			}
			res = ExternalSubmitResult{
				IterationID:   in.IterationID,
				Task:          existingTask,
				Delivery:      existingDel,
				Deduplicated:  true,
				PlanVersionNo: existingDel.PlanVersionNo,
				RequiresHuman: existingDel.RequiresHuman,
			}
			return nil
		} else if !errors.Is(delErr, domain.ErrNotFound) {
			return delErr
		}

		status, waitReason, revives, err := m.st.ArrivalTx(ctx, tx, in.IterationID)
		if errors.Is(err, store.ErrNotTakingTasks) {
			return fmt.Errorf("%w: %v", ErrScopeViolation, err)
		}
		if err != nil {
			return err
		}
		arrival = arrived{held: waitReason != "", revives: revives}

		provenanceBytes, _ := json.Marshal(map[string]any{
			"callerKind":   caller.Kind,
			"callerId":     caller.ID,
			"originator":   originator,
			"scopeLabel":   scopeLabel,
			"chain":        caller.Chain,
			"operationId":  caller.OperationID,
			"conversation": caller.Conversation,
			"platform":     caller.Platform,
			"topic":        caller.Topic,
			"host":         caller.Host,
			"cwd":          caller.Cwd,
			"session":      caller.Session,
			"turn":         caller.Turn,
		})

		rawReq := strings.TrimSpace(in.RawRequest)
		if rawReq == "" {
			rawPayload, _ := json.Marshal(map[string]any{
				"source":      domain.SourceExternal,
				"originator":  originator,
				"scopeLabel":  scopeLabel,
				"title":       title,
				"description": in.Description,
				"dedupKey":    dedupKey,
			})
			rawReq = string(rawPayload)
		}

		taskID := strings.TrimSpace(in.ID)
		if taskID == "" {
			taskID = deriveExternalTaskID(in.IterationID, caller, dedupKey)
		}
		taskDedupKey := fmt.Sprintf("external:%s:%s:%s", caller.Kind, caller.ID, dedupKey)

		created, _, err := m.st.CreateTaskTx(ctx, tx, domain.Task{
			IterationID:        in.IterationID,
			ID:                 taskID,
			Title:              title,
			Description:        in.Description,
			AcceptanceCriteria: in.AcceptanceCriteria,
			Kind:               kind,
			Source:             domain.SourceExternal,
			RawRequest:         rawReq,
			Originator:         originator,
			DedupKey:           taskDedupKey,
			Priority:           in.Priority,
			Status:             status,
			WaitReason:         waitReason,
		}, fmt.Sprintf("ext-task:%s:%s:%s:%s", in.IterationID, caller.Kind, caller.ID, dedupKey), originator)
		if err != nil {
			return err
		}
		if _, err := m.st.RefreshPlanFingerprintTx(ctx, tx, in.IterationID); err != nil {
			return err
		}

		delRec, err := m.st.InsertExternalDeliveryTx(ctx, tx, store.ExternalDeliveryRecord{
			IterationID:    in.IterationID,
			CallerKind:     string(caller.Kind),
			CallerID:       caller.ID,
			DedupKey:       dedupKey,
			Originator:     originator,
			ScopeLabel:     scopeLabel,
			ProvenanceJSON: string(provenanceBytes),
			TaskID:         created.ID,
		})
		if err != nil {
			return err
		}

		needsPlanSync = true
		res = ExternalSubmitResult{
			IterationID: in.IterationID,
			Task:        created,
			Delivery:    delRec,
		}
		return nil
	})
	if err != nil {
		if errors.Is(err, ErrUnauthorizedCaller) || errors.Is(err, ErrScopeViolation) || errors.Is(err, ErrImpersonation) {
			m.recordRejectionBestEffort(ctx, in.IterationID, caller, err.Error())
		}
		return ExternalSubmitResult{}, err
	}

	if needsPlanSync && m.pm != nil {
		propRes, _, err := proposeInScopePlan(
			ctx,
			m.pm,
			in.IterationID,
			originator,
			fmt.Sprintf("ext-plan:%s:%s:%s:%s", in.IterationID, caller.Kind, caller.ID, dedupKey),
		)
		if err != nil {
			return ExternalSubmitResult{}, err
		}
		_ = m.st.UpdateExternalDeliveryPlan(ctx, in.IterationID, string(caller.Kind), caller.ID, dedupKey, propRes.Version.VersionNo, propRes.RequiresHuman || arrival.held)
		canDispatch, err := arrival.goOn(ctx, m.st, m.pm, res.Task, originator)
		if err != nil {
			return ExternalSubmitResult{}, err
		}
		res.PlanVersionNo = propRes.Version.VersionNo
		res.RequiresHuman = propRes.RequiresHuman || arrival.held
		res.Dispatchable = canDispatch
		res.Delivery.PlanVersionNo = propRes.Version.VersionNo
		res.Delivery.RequiresHuman = res.RequiresHuman

		if m.publisher != nil {
			_, _ = m.publisher.PublishServiceEvent(ctx, gatewayplugin.ServicePublishParams{
				Service: IterationTasksServiceID,
				Event:   IterationTasksEventSub,
				Object:  in.IterationID,
				ID:      fmt.Sprintf("ext-sub:%s:%s", in.IterationID, res.Task.ID),
				Data: map[string]any{
					"iterationId":   in.IterationID,
					"taskId":        res.Task.ID,
					"originator":    originator,
					"scopeLabel":    scopeLabel,
					"planVersionNo": res.PlanVersionNo,
					"requiresHuman": res.RequiresHuman,
					"dispatchable":  res.Dispatchable,
				},
			})
		}
	} else if m.pm != nil {
		canDispatch, _, err := m.pm.CanDispatchTask(ctx, in.IterationID, res.Task.ID)
		if err == nil {
			res.Dispatchable = canDispatch
		}
	}

	return res, nil
}

func (m *ExternalManager) recordRejectionBestEffort(ctx context.Context, iterationID string, caller VerifiedCaller, reason string) {
	if strings.TrimSpace(iterationID) == "" {
		return
	}
	_ = m.st.WithTx(ctx, func(tx *sql.Tx) error {
		if _, err := m.st.GetIterationTx(ctx, tx, iterationID); err != nil {
			return err
		}
		payload, _ := json.Marshal(map[string]any{
			"callerKind": caller.Kind,
			"callerId":   caller.ID,
			"reason":     reason,
		})
		_, err := m.st.AppendEventTx(ctx, tx, domain.Event{
			EventID:     fmt.Sprintf("ext-reject:%s:%s:%s:%d", iterationID, caller.Kind, caller.ID, m.st.NowMs()),
			IterationID: iterationID,
			Kind:        "external.delivery_rejected",
			Actor:       caller.Originator(),
			PayloadJSON: string(payload),
		})
		return err
	})
}
