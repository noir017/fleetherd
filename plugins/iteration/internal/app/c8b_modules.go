package app

import (
	"context"
	"encoding/json"
	"errors"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/handoff"
)

func init() {
	registerModule("c8b", registerC8bModules)
}

func registerC8bModules(r *Registry, a *App) {
	r.UseCapabilities(gatewayplugin.CapabilityWorkspaceFiles)
	r.Register("iteration.handoff.inputs", a.handleHandoffInputs)
	r.Register("iteration.handoff.check", a.handleHandoffCheck)
	r.Register("iteration.handoff.read", a.handleHandoffRead)
}

func mapC8bError(err error) error {
	switch {
	case errors.Is(err, handoff.ErrCrossIterationRef),
		errors.Is(err, handoff.ErrNotDirectPrerequisite):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodePermissionDenied, err.Error(), nil)
	case errors.Is(err, handoff.ErrStaleHandoff):
		reason := "stale_handoff"
		switch {
		case errors.Is(err, handoff.ErrUpstreamReopened):
			reason = "upstream_reopened"
		case errors.Is(err, handoff.ErrPrerequisiteNotAccepted):
			reason = "prerequisite_not_accepted"
		case errors.Is(err, handoff.ErrArtifactSuperseded):
			reason = "artifact_superseded"
		case errors.Is(err, handoff.ErrArtifactMissing):
			reason = "artifact_missing"
		case errors.Is(err, handoff.ErrArtifactReplaced):
			reason = "artifact_replaced"
		}
		data, _ := json.Marshal(map[string]any{"reason": reason})
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), data)
	case errors.Is(err, domain.ErrNotFound),
		errors.Is(err, handoff.ErrInvalidInput):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, err.Error(), nil)
	case errors.Is(err, handoff.ErrWorkspaceUnavailable):
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeCapabilityUnavailable, err.Error(), nil)
	default:
		return gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
}

// HandoffManager returns a handoff.Manager bound to this App's store and workspace client.
func (a *App) HandoffManager() (*handoff.Manager, error) {
	st, err := a.Store()
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	ws, _ := a.WorkspaceClient()
	return handoff.NewManager(st, ws), nil
}

func (a *App) handleHandoffInputs(ctx context.Context, raw json.RawMessage) (any, error) {
	var req handoff.GetTaskInputsRequest
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid handoff inputs params", nil)
	}
	mgr, err := a.HandoffManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.GetTaskInputs(ctx, req)
	if err != nil {
		return nil, mapC8bError(err)
	}
	return res, nil
}

func (a *App) handleHandoffCheck(ctx context.Context, raw json.RawMessage) (any, error) {
	var req handoff.CheckFreshnessRequest
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid handoff check params", nil)
	}
	mgr, err := a.HandoffManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.CheckFreshness(ctx, req)
	if err != nil {
		return nil, mapC8bError(err)
	}
	return res, nil
}

func (a *App) handleHandoffRead(ctx context.Context, raw json.RawMessage) (any, error) {
	var req handoff.ReadArtifactRequest
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid handoff read params", nil)
	}
	mgr, err := a.HandoffManager()
	if err != nil {
		return nil, err
	}
	res, err := mgr.ReadArtifact(ctx, req)
	if err != nil {
		return nil, mapC8bError(err)
	}
	return res, nil
}
