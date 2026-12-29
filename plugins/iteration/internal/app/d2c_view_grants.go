package app

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strings"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

type uiGrantsGetParams struct {
	IterationID string `json:"iterationId"`
}

type uiGrantsRevokeScopeParams struct {
	IterationID string `json:"iterationId"`
	GrantID     string `json:"grantId"`
	Reason      string `json:"reason,omitempty"`
}

type d2cScopeGrantsLister func(ctx context.Context, params gatewayplugin.ListScopeGrantsParams) (gatewayplugin.ListScopeGrantsResult, error)
type d2cScopeGrantRevoker func(ctx context.Context, params gatewayplugin.RevokeScopeGrantParams) (gatewayplugin.RevokeScopeGrantResult, error)

const (
	d2cScopeListerKey  = "d2c.scope_lister"
	d2cScopeRevokerKey = "d2c.scope_revoker"
)

func (a *App) scopeGrantsLister() d2cScopeGrantsLister {
	if v, ok := a.service(d2cScopeListerKey); ok {
		if fn, ok := v.(d2cScopeGrantsLister); ok {
			return fn
		}
	}
	if p := a.Plugin(); p != nil && p.HasCapability(gatewayplugin.CapabilityGrantsScope) {
		return p.ListScopeGrants
	}
	return nil
}

func (a *App) scopeGrantRevoker() d2cScopeGrantRevoker {
	if v, ok := a.service(d2cScopeRevokerKey); ok {
		if fn, ok := v.(d2cScopeGrantRevoker); ok {
			return fn
		}
	}
	if p := a.Plugin(); p != nil && p.HasCapability(gatewayplugin.CapabilityGrantsScope) {
		return p.RevokeScopeGrant
	}
	return nil
}

type uiScopeGrantView struct {
	GrantID       string                                `json:"grantId"`
	ScopeID       string                                `json:"scopeId,omitempty"`
	Host          string                                `json:"host"`
	Roots         []string                              `json:"roots"`
	Agents        []string                              `json:"agents"`
	Purposes      []string                              `json:"purposes"`
	Commands      store.ScopeCommandMetadata            `json:"commands"`
	CommandHashes gatewayplugin.ScopeGrantCommandHashes `json:"commandHashes"`
	Git           *gatewayplugin.ScopeGrantGit          `json:"git,omitempty"`
	ApprovedBy    string                                `json:"approvedBy"`
	CreatedAt     int64                                 `json:"createdAt"`
	UpdatedAt     int64                                 `json:"updatedAt"`
	RevokedAt     int64                                 `json:"revokedAt,omitempty"`
	Active        bool                                  `json:"active"`
}

func (a *App) handleUIIterationGrantsGet(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	if _, err := RequireHumanViewActor(req); err != nil {
		return nil, err
	}
	var p uiGrantsGetParams
	if len(req.Params) > 0 {
		if err := json.Unmarshal(req.Params, &p); err != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid grants get params", nil)
		}
	}
	iterID := strings.TrimSpace(p.IterationID)
	if iterID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId is required", nil)
	}
	st, err := a.Store()
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	if _, err := st.GetIteration(ctx, iterID); err != nil {
		return nil, d2cMapStoreErr(err)
	}

	cmdMeta := st.LoadScopeCommandMetadata(ctx, iterID)
	landingCmds := loadLandingCommands(ctx, st, iterID)
	scopeGrants := make([]uiScopeGrantView, 0)
	scopeAvailable := false
	if lister := a.scopeGrantsLister(); lister != nil {
		scopeAvailable = true
		res, lerr := lister(ctx, gatewayplugin.ListScopeGrantsParams{
			ScopeID:        iterID,
			IncludeRevoked: true,
		})
		if lerr == nil {
			for _, g := range res.Grants {
				roots := g.Roots
				if roots == nil {
					roots = []string{}
				}
				agents := g.Agents
				if agents == nil {
					agents = []string{}
				}
				purposes := g.Purposes
				if purposes == nil {
					purposes = []string{}
				}
				scopeGrants = append(scopeGrants, uiScopeGrantView{
					GrantID:       g.GrantID,
					ScopeID:       g.ScopeID,
					Host:          g.Host,
					Roots:         roots,
					Agents:        agents,
					Purposes:      purposes,
					Commands:      resolveGrantCommands(g.CommandHashes, cmdMeta, landingCmds),
					CommandHashes: g.CommandHashes,
					Git:           g.Git,
					ApprovedBy:    g.ApprovedBy,
					CreatedAt:     g.CreatedAt,
					UpdatedAt:     g.UpdatedAt,
					RevokedAt:     g.RevokedAt,
					Active:        g.RevokedAt == 0,
				})
			}
		}
	}

	collabGrants, err := st.ListCollabGrants(ctx, iterID)
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	if collabGrants == nil {
		collabGrants = []store.CollabGrant{}
	}

	return map[string]any{
		"iterationId":        iterID,
		"scopeAvailable":     scopeAvailable,
		"scopeGrants":        scopeGrants,
		"collabGrants":       collabGrants,
		"defaultCollabLevel": "assist",
		"revision":           a.viewHub().Revision(),
		"latestSeq":          a.d2cLatestEventSeq(ctx),
	}, nil
}

func resolveGrantCommands(
	hashes gatewayplugin.ScopeGrantCommandHashes,
	planMeta store.ScopeCommandMetadata,
	landing d1bCommandsInput,
) store.ScopeCommandMetadata {
	byHash := make(map[string]string)
	register := func(list []string) {
		for _, raw := range list {
			if raw == "" {
				continue
			}
			sum := sha256.Sum256([]byte(raw))
			byHash[hex.EncodeToString(sum[:])] = raw
			if trimmed := strings.TrimSpace(raw); trimmed != "" && trimmed != raw {
				tsum := sha256.Sum256([]byte(trimmed))
				if _, exists := byHash[hex.EncodeToString(tsum[:])]; !exists {
					byHash[hex.EncodeToString(tsum[:])] = trimmed
				}
			}
		}
	}
	register(landing.Prepare)
	register(landing.Check)
	register(landing.Post)
	register(planMeta.Prepare)
	register(planMeta.Check)
	register(planMeta.Post)

	resolveList := func(list []string) []string {
		out := make([]string, 0, len(list))
		for _, h := range list {
			norm := strings.ToLower(strings.TrimSpace(h))
			if norm == "" {
				continue
			}
			if cmd, ok := byHash[norm]; ok {
				out = append(out, cmd)
				continue
			}
			short := norm
			if len(short) > 8 {
				short = short[:8]
			}
			out = append(out, "hash:"+short)
		}
		return out
	}

	return store.ScopeCommandMetadata{
		Prepare: resolveList(hashes.Prepare),
		Check:   resolveList(hashes.Check),
		Post:    resolveList(hashes.Post),
	}
}

func (a *App) handleUIIterationGrantsRevokeScope(ctx context.Context, req *gatewayplugin.ViewCallRequest) (any, error) {
	actor, err := RequireHumanViewActor(req)
	if err != nil {
		return nil, err
	}
	var p uiGrantsRevokeScopeParams
	if len(req.Params) > 0 {
		if err := json.Unmarshal(req.Params, &p); err != nil {
			return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "invalid revoke scope params", nil)
		}
	}
	iterID := strings.TrimSpace(p.IterationID)
	grantID := strings.TrimSpace(p.GrantID)
	if iterID == "" || grantID == "" {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "iterationId and grantId are required", nil)
	}
	st, err := a.Store()
	if err != nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInternalError, err.Error(), nil)
	}
	if _, err := st.GetIteration(ctx, iterID); err != nil {
		return nil, d2cMapStoreErr(err)
	}
	revoker := a.scopeGrantRevoker()
	if revoker == nil {
		return nil, gatewayplugin.NewRPCError(gatewayplugin.ErrCodePermissionDenied, "grants.scope capability is not available", nil)
	}

	nowMs := st.NowMs()
	res, err := revoker(ctx, gatewayplugin.RevokeScopeGrantParams{
		OperationID: fmt.Sprintf("op-ui-revoke:%s:%s:%d", iterID, grantID, nowMs),
		GrantID:     grantID,
	})
	if err != nil {
		return nil, err
	}
	a.pendingGrantBuf().record(iterID, grantID, true)
	_, _ = st.ClearIterationGrantID(ctx, iterID, grantID)

	payload, _ := json.Marshal(map[string]any{
		"grantId": grantID,
		"revoked": res.Revoked,
		"reason":  strings.TrimSpace(p.Reason),
	})
	_, _ = st.AppendEvent(ctx, domain.Event{
		EventID:     fmt.Sprintf("ev-scope-revoke:%s:%s:%d", iterID, grantID, nowMs),
		IterationID: iterID,
		Kind:        "grant.scope.revoked",
		Actor:       actor,
		PayloadJSON: string(payload),
		CreatedAt:   nowMs,
	})
	a.viewHub().NotifyStoreChange()

	return map[string]any{
		"grantId":   res.GrantID,
		"revoked":   res.Revoked,
		"revision":  a.viewHub().Revision(),
		"latestSeq": a.d2cLatestEventSeq(ctx),
	}, nil
}
