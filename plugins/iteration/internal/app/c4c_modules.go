package app

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/acceptance"
	"github.com/noir017/fleetherd/plugins/iteration/internal/artifacts"
	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/retrospective"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func init() {
	registerModule("c4c", registerC4cModules)
}

func registerC4cModules(r *Registry, a *App) {
	r.Register("iteration.acceptance.policy.set", a.handleAcceptancePolicySet)
	r.Register("iteration.acceptance.policy.get", a.handleAcceptancePolicyGet)
	r.Register("iteration.acceptance.override.human", a.handleAcceptanceOverrideHuman)
	r.Register("iteration.acceptance.escalate", a.handleAcceptanceEscalate)
	r.Register("iteration.acceptance.nl.judgment", a.handleAcceptanceNLJudgment)
	r.Register("iteration.acceptance.evaluate", a.handleAcceptanceEvaluate)
	r.Register("iteration.acceptance.process", a.handleAcceptanceProcess)
	r.Register("iteration.acceptance.human.accept", a.handleAcceptanceHumanAccept)
	r.Register("iteration.acceptance.human.reject", a.handleAcceptanceHumanReject)
	r.Register("iteration.acceptance.get", a.handleAcceptanceGet)
	r.Register("iteration.acceptance.list", a.handleAcceptanceList)
	r.Register("iteration.acceptance.freshness", a.handleAcceptanceFreshness)
}

func mapC4cError(err error) error {
	switch {
	case errors.Is(err, domain.ErrNotFound),
		errors.Is(err, domain.ErrInvalidInput),
		errors.Is(err, acceptance.ErrInvalidInput),
		errors.Is(err, acceptance.ErrReasonRequired),
		errors.Is(err, acceptance.ErrVerificationRequired),
		errors.Is(err, acceptance.ErrArtifactNotVerified),
		errors.Is(err, acceptance.ErrIterationTerminated),
		errors.Is(err, acceptance.ErrTaskNotReadyForAccept):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	case errors.Is(err, acceptance.ErrStaleAcceptance):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), json.RawMessage(`{"code":"stale_acceptance"}`))
	case errors.Is(err, acceptance.ErrLandingFailed):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), json.RawMessage(`{"code":"landing_failed"}`))
	case errors.Is(err, acceptance.ErrHumanActorRequired):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodePermissionDenied, err.Error(), nil)
	default:
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
}

// AcceptanceManager returns the singleton acceptance.Manager wired to this App's store,
// verification manager, artifacts manager, and scheduler wake callback.
func (a *App) AcceptanceManager() (*acceptance.Manager, error) {
	if v, ok := a.service("c4c.accept"); ok {
		return v.(*acceptance.Manager), nil
	}
	st, err := a.Store()
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	verifyMgr, err := a.VerificationManager()
	if err != nil {
		return nil, err
	}
	ws, _ := a.WorkspaceClient()
	var artMgr *artifacts.Manager
	if ws != nil {
		artMgr = artifacts.NewManager(st, ws)
	}
	mgr := acceptance.NewManager(acceptance.Dependencies{
		Store:          st,
		Verification:   verifyMgr,
		Artifacts:      artMgr,
		WakeDownstream: a.wakeSchedulerAfterAccept,
		OnDecision:     a.onAcceptanceDecision,
	})
	return a.setService("c4c.accept", mgr).(*acceptance.Manager), nil
}

// A click waits this long for the landing it sets off. A longer one goes on in the background.
const landingPatience = 15 * time.Second

type humanAcceptDone struct {
	res *acceptance.ProcessResult
	err error
}

// acceptByHuman accepts the tasks one after the other. What has not landed when the patience is over is answered with
// Landing set; the board shows how it ended.
func (a *App) acceptByHuman(ctx context.Context, reqs []acceptance.HumanAcceptRequest) ([]humanAcceptDone, error) {
	mgr, err := a.AcceptanceManager()
	if err != nil {
		return nil, err
	}
	done := make([]humanAcceptDone, len(reqs))
	var pending []int
	// All of them are written down before the first one lands: closing the page or a restart loses none.
	for i, req := range reqs {
		res, err := mgr.RecordHumanAccept(ctx, req)
		done[i] = humanAcceptDone{res, err}
		if res == nil && err == nil {
			pending = append(pending, i)
		}
	}
	if len(pending) == 0 {
		return done, nil
	}
	var mu sync.Mutex
	wait, cancel := context.WithTimeout(ctx, landingPatience)
	defer cancel()
	_, _ = detached(wait, a, func(ctx context.Context) (struct{}, error) {
		for _, idx := range pending {
			res, err := mgr.HumanAccept(ctx, reqs[idx])
			mu.Lock()
			done[idx] = humanAcceptDone{res, err}
			mu.Unlock()
		}
		return struct{}{}, nil
	})
	mu.Lock()
	defer mu.Unlock()
	out := append([]humanAcceptDone(nil), done...)
	for _, idx := range pending {
		if out[idx].res == nil && out[idx].err == nil {
			out[idx].res = &acceptance.ProcessResult{Landing: true}
		}
	}
	return out, nil
}

// onAcceptanceDecision only has the task looked at; a rework that follows is read from the record. See SettleTask.
func (a *App) onAcceptanceDecision(_ context.Context, ev acceptance.AcceptanceEvent) {
	if ev.Status == store.AcceptanceStatusRejected || ev.Status == store.AcceptanceStatusLandingFailed {
		a.triggerRetrospectiveEvaluate(ev.IterationID, retrospective.ReasonAnomalyBurst)
	}
	a.nudgeTask(ev.IterationID, ev.TaskID)
}

func (a *App) wakeSchedulerAfterAccept(ctx context.Context, iterationID, taskID, reason string) {
	if reason != "task_waiting_human" {
		a.triggerRetrospectiveEvaluate(iterationID, retrospective.ReasonCompletedCount)
	}
	a.nudge(iterationID)
	a.publishTaskChanged(ctx, "task.accepted", iterationID, taskID)
}

func (a *App) publishTaskChanged(ctx context.Context, reason, iterationID, taskID string) {
	st, err := a.Store()
	if err != nil {
		return
	}
	latestSeq, _ := st.LatestEventSeq(ctx)
	_, _ = a.PublishUIEvent(ctx, "state.changed", map[string]any{
		"reason":      reason,
		"iterationId": iterationID,
		"taskId":      taskID,
		"revision":    a.viewHub().Revision(),
		"latestSeq":   latestSeq,
	})
}

func (a *App) handleAcceptancePolicySet(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID         string               `json:"iterationId"`
		Mode                store.AcceptanceMode `json:"mode"`
		RequireHumanPaths   []string             `json:"requireHumanPaths,omitempty"`
		AutoAcceptPaths     []string             `json:"autoAcceptPaths,omitempty"`
		RequireHumanKinds   []string             `json:"requireHumanKinds,omitempty"`
		NaturalLanguageRule string               `json:"naturalLanguageRule,omitempty"`
		Actor               string               `json:"actor"`
		EventID             string               `json:"eventId,omitempty"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid acceptance policy params", nil)
	}
	mgr, err := a.AcceptanceManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.SetPolicy(ctx, store.AcceptancePolicy{
		IterationID:         in.IterationID,
		Mode:                in.Mode,
		RequireHumanPaths:   in.RequireHumanPaths,
		AutoAcceptPaths:     in.AutoAcceptPaths,
		RequireHumanKinds:   in.RequireHumanKinds,
		NaturalLanguageRule: in.NaturalLanguageRule,
	}, in.Actor, in.EventID)
	if err != nil {
		return nil, mapC4cError(err)
	}
	return res, nil
}

func (a *App) handleAcceptancePolicyGet(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	mgr, err := a.AcceptanceManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.GetPolicy(ctx, in.IterationID)
	if err != nil {
		return nil, mapC4cError(err)
	}
	return res, nil
}

func (a *App) handleAcceptanceOverrideHuman(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string                            `json:"iterationId"`
		TaskID      string                            `json:"taskId"`
		Decision    store.TaskAcceptanceHumanDecision `json:"decision"`
		Reason      string                            `json:"reason,omitempty"`
		Actor       string                            `json:"actor"`
		EventID     string                            `json:"eventId,omitempty"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid human override params", nil)
	}
	mgr, err := a.AcceptanceManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.SetHumanTaskOverride(ctx, in.IterationID, in.TaskID, in.Decision, in.Reason, in.Actor, in.EventID)
	if err != nil {
		return nil, mapC4cError(err)
	}
	return res, nil
}

func (a *App) handleAcceptanceEscalate(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID  string `json:"iterationId"`
		TaskID       string `json:"taskId"`
		Role         string `json:"role"`
		Reason       string `json:"reason"`
		Actor        string `json:"actor"`
		ManifestHash string `json:"manifestHash,omitempty"`
		EventID      string `json:"eventId,omitempty"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid escalation params", nil)
	}
	mgr, err := a.AcceptanceManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.EscalateToHuman(ctx, in.IterationID, in.TaskID, in.Role, in.Reason, in.Actor, in.ManifestHash, in.EventID)
	if err != nil {
		return nil, mapC4cError(err)
	}
	a.triggerRetrospectiveEvaluate(in.IterationID, retrospective.ReasonAnomalyBurst)
	return res, nil
}

func (a *App) handleAcceptanceNLJudgment(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID  string               `json:"iterationId"`
		TaskID       string               `json:"taskId"`
		Judgment     store.NLRuleJudgment `json:"judgment"`
		Reason       string               `json:"reason,omitempty"`
		Actor        string               `json:"actor"`
		ManifestHash string               `json:"manifestHash,omitempty"`
		EventID      string               `json:"eventId,omitempty"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid natural language judgment params", nil)
	}
	mgr, err := a.AcceptanceManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.RecordNLJudgment(ctx, in.IterationID, in.TaskID, in.Judgment, in.Reason, in.Actor, in.ManifestHash, in.EventID)
	if err != nil {
		return nil, mapC4cError(err)
	}
	return res, nil
}

func (a *App) handleAcceptanceEvaluate(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID  string   `json:"iterationId"`
		TaskID       string   `json:"taskId"`
		ChangedFiles []string `json:"changedFiles,omitempty"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" || in.TaskID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId and taskId are required", nil)
	}
	mgr, err := a.AcceptanceManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.EvaluateTask(ctx, in.IterationID, in.TaskID, in.ChangedFiles)
	if err != nil {
		return nil, mapC4cError(err)
	}
	return res, nil
}

func (a *App) handleAcceptanceProcess(ctx context.Context, raw json.RawMessage) (any, error) {
	var in acceptance.ProcessRequest
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid acceptance process params", nil)
	}
	mgr, err := a.AcceptanceManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.ProcessTask(ctx, in)
	if err != nil {
		return nil, mapC4cError(err)
	}
	return res, nil
}

func (a *App) handleAcceptanceHumanAccept(ctx context.Context, raw json.RawMessage) (any, error) {
	var in acceptance.HumanAcceptRequest
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid human accept params", nil)
	}
	done, err := a.acceptByHuman(ctx, []acceptance.HumanAcceptRequest{in})
	if err != nil {
		return nil, err
	}
	if done[0].err != nil {
		return nil, mapC4cError(done[0].err)
	}
	return done[0].res, nil
}

func (a *App) handleAcceptanceHumanReject(ctx context.Context, raw json.RawMessage) (any, error) {
	var in acceptance.HumanRejectRequest
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid human reject params", nil)
	}
	mgr, err := a.AcceptanceManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.HumanReject(ctx, in)
	if err != nil {
		return nil, mapC4cError(err)
	}
	return res, nil
}

func (a *App) handleAcceptanceGet(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID  string `json:"iterationId"`
		TaskID       string `json:"taskId"`
		AcceptanceNo int    `json:"acceptanceNo,omitempty"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" || in.TaskID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId and taskId are required", nil)
	}
	mgr, err := a.AcceptanceManager()
	if err != nil {
		return nil, err
	}
	if in.AcceptanceNo > 0 {
		res, err := mgr.GetRecord(ctx, in.IterationID, in.TaskID, in.AcceptanceNo)
		if err != nil {
			return nil, mapC4cError(err)
		}
		return res, nil
	}
	res, err := mgr.GetLatestRecord(ctx, in.IterationID, in.TaskID)
	if err != nil {
		return nil, mapC4cError(err)
	}
	return res, nil
}

func (a *App) handleAcceptanceList(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string                 `json:"iterationId"`
		TaskID      string                 `json:"taskId,omitempty"`
		Status      store.AcceptanceStatus `json:"status,omitempty"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	mgr, err := a.AcceptanceManager()
	if err != nil {
		return nil, err
	}
	items, err := mgr.ListRecords(ctx, in.IterationID, in.TaskID, in.Status)
	if err != nil {
		return nil, mapC4cError(err)
	}
	return map[string]any{"records": items}, nil
}

func (a *App) handleAcceptanceFreshness(ctx context.Context, raw json.RawMessage) (any, error) {
	var in struct {
		IterationID string `json:"iterationId"`
		TaskID      string `json:"taskId"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.IterationID == "" || in.TaskID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId and taskId are required", nil)
	}
	mgr, err := a.AcceptanceManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.CheckAcceptanceFreshness(ctx, in.IterationID, in.TaskID)
	if err != nil {
		return nil, mapC4cError(err)
	}
	return res, nil
}
