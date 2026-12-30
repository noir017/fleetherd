package app

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func init() {
	registerModule("d2a_view_task_verification", registerD2aViewTaskVerification)
}

func registerD2aViewTaskVerification(r *Registry, a *App) {
	r.RegisterViewMethod("ui.iteration.task.verification", a.handleViewTaskVerification)
}

// saveVerificationPolicy writes the mode the person submitted, and whether the main agent may decide only when they sent
// it: per-task choices and everything else stored stay as they were.
func saveVerificationPolicy(
	ctx context.Context,
	st *store.Store,
	iterationID, mode string,
	allowManagerDecide *bool,
	actor, eventID string,
) (store.VerificationPolicy, error) {
	m := domain.VerificationMode(mode)
	return st.PatchVerificationPolicy(ctx, iterationID, store.VerificationPolicyPatch{
		Mode:               &m,
		AllowManagerDecide: allowManagerDecide,
		UpdatedBy:          actor,
	}, eventID)
}

var taskVerificationChoices = map[string]store.TaskVerificationDecision{
	"require": store.TaskVerifyRequire,
	"waive":   store.TaskVerifyWaive,
	"default": store.TaskVerifyUnset,
}

// handleViewTaskVerification sets one task to be verified, not verified, or to follow the iteration's setting.
func (a *App) handleViewTaskVerification(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	actor, err := RequireHumanViewActor(req)
	if err != nil {
		return nil, err
	}
	var in struct {
		IterationID string `json:"iterationId"`
		TaskID      string `json:"taskId"`
		Decision    string `json:"decision"`
		Reason      string `json:"reason,omitempty"`
	}
	if len(req.Params) == 0 || json.Unmarshal(req.Params, &in) != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid ui.iteration.task.verification params", nil)
	}
	iterID, taskID := strings.TrimSpace(in.IterationID), strings.TrimSpace(in.TaskID)
	decision, ok := taskVerificationChoices[strings.TrimSpace(in.Decision)]
	if iterID == "" || taskID == "" || !ok {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId, taskId and decision (require | waive | default) are required", nil)
	}
	mgr, err := a.VerificationManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.SetHumanTaskOverride(ctx, iterID, taskID, decision, strings.TrimSpace(in.Reason), actor,
		fmt.Sprintf("ui-task-verification:%s:%s:%d", iterID, taskID, time.Now().UnixNano()))
	if err != nil {
		return nil, mapC4aError(err)
	}
	a.nudgeTask(iterID, taskID)
	a.publishTaskChanged(ctx, "task.verification_choice", iterID, taskID)
	var latestSeq int64
	if st, sErr := a.Store(); sErr == nil {
		latestSeq, _ = st.LatestEventSeq(ctx)
	}
	return map[string]any{
		"override":   res.Override,
		"evaluation": res.Evaluation,
		"revision":   a.viewHub().Revision(),
		"latestSeq":  latestSeq,
	}, nil
}
