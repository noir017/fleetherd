package gatewayplugin

import (
	"context"
	"encoding/json"
	"fmt"
)

const (
	// CapabilityGrantsScope is the capability for unified human-approved startup scope grants.
	CapabilityGrantsScope = "grants.scope"
	// EventSourceGatewayGrants is the event source for startup scope grant lifecycle events.
	EventSourceGatewayGrants = "gateway.grants"

	MethodGrantsRequest = "grants.request"
	MethodGrantsGet     = "grants.get"
	MethodGrantsList    = "grants.list"
	MethodGrantsRevoke  = "grants.revoke"

	EventGrantApproved = "grant.approved"
	EventGrantRevoked  = "grant.revoked"
)

type ScopeGrantCommands struct {
	Prepare []string `json:"prepare,omitempty"`
	Check   []string `json:"check,omitempty"`
	Post    []string `json:"post,omitempty"`
}

type ScopeGrantCommandHashes struct {
	Prepare []string `json:"prepare"`
	Check   []string `json:"check"`
	Post    []string `json:"post"`
}

type ScopeGrantGit struct {
	TargetBranches           []string `json:"targetBranches,omitempty"`
	BranchPrefixes           []string `json:"branchPrefixes,omitempty"`
	AllowCheckoutFastForward bool     `json:"allowCheckoutFastForward,omitempty"`
	AllowPush                bool     `json:"allowPush,omitempty"`
	PushRemotes              []string `json:"pushRemotes,omitempty"`
}

type ScopeGrant struct {
	GrantID       string                  `json:"grantId"`
	PluginID      string                  `json:"pluginId"`
	ScopeID       string                  `json:"scopeId,omitempty"`
	Host          string                  `json:"host"`
	Roots         []string                `json:"roots"`
	Agents        []string                `json:"agents"`
	Purposes      []string                `json:"purposes"`
	Git           *ScopeGrantGit          `json:"git,omitempty"`
	CommandHashes ScopeGrantCommandHashes `json:"commandHashes"`
	ApprovedBy    string                  `json:"approvedBy"`
	CreatedAt     int64                   `json:"createdAt"`
	UpdatedAt     int64                   `json:"updatedAt"`
	RevokedAt     int64                   `json:"revokedAt,omitempty"`
}

type RequestScopeGrantParams struct {
	OperationID      string              `json:"operationId"`
	ScopeID          string              `json:"scopeId"`
	Title            string              `json:"title,omitempty"`
	Summary          string              `json:"summary,omitempty"`
	Host             string              `json:"host,omitempty"`
	Roots            []string            `json:"roots,omitempty"`
	Agents           []string            `json:"agents,omitempty"`
	Purposes         []string            `json:"purposes,omitempty"`
	Commands         *ScopeGrantCommands `json:"commands,omitempty"`
	Git              *ScopeGrantGit      `json:"git,omitempty"`
	ParentTopicID    string              `json:"parentTopicId,omitempty"`
	Platform         string              `json:"platform,omitempty"`
	Channel          string              `json:"channel,omitempty"`
	ApprovalToken    string              `json:"approvalToken,omitempty"`
	SessionCallToken string              `json:"sessionCallToken,omitempty"`
}

type RequestScopeGrantResult struct {
	Grant ScopeGrant `json:"grant"`
}

type GetScopeGrantParams struct {
	GrantID string `json:"grantId,omitempty"`
	ScopeID string `json:"scopeId,omitempty"`
}

type GetScopeGrantResult struct {
	Grant ScopeGrant `json:"grant"`
}

type ListScopeGrantsParams struct {
	ScopeID        string `json:"scopeId,omitempty"`
	IncludeRevoked bool   `json:"includeRevoked,omitempty"`
}

type ListScopeGrantsResult struct {
	Grants []ScopeGrant `json:"grants"`
}

type RevokeScopeGrantParams struct {
	OperationID string `json:"operationId"`
	GrantID     string `json:"grantId"`
}

type RevokeScopeGrantResult struct {
	GrantID string `json:"grantId"`
	Revoked bool   `json:"revoked"`
}

// RequestScopeGrant posts a human confirmation card in the gateway to approve a unified startup scope grant.
func (p *Plugin) RequestScopeGrant(ctx context.Context, params RequestScopeGrantParams) (RequestScopeGrantResult, error) {
	var out RequestScopeGrantResult
	raw, err := p.Call(ctx, MethodGrantsRequest, params)
	if err != nil {
		return out, err
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return out, fmt.Errorf("decode %s: %w", MethodGrantsRequest, err)
	}
	return out, nil
}

// GetScopeGrant looks up a startup scope grant owned by this plugin.
func (p *Plugin) GetScopeGrant(ctx context.Context, params GetScopeGrantParams) (GetScopeGrantResult, error) {
	var out GetScopeGrantResult
	raw, err := p.Call(ctx, MethodGrantsGet, params)
	if err != nil {
		return out, err
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return out, fmt.Errorf("decode %s: %w", MethodGrantsGet, err)
	}
	return out, nil
}

// ListScopeGrants lists startup scope grants owned by this plugin.
func (p *Plugin) ListScopeGrants(ctx context.Context, params ListScopeGrantsParams) (ListScopeGrantsResult, error) {
	var out ListScopeGrantsResult
	raw, err := p.Call(ctx, MethodGrantsList, params)
	if err != nil {
		return out, err
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return out, fmt.Errorf("decode %s: %w", MethodGrantsList, err)
	}
	return out, nil
}

// RevokeScopeGrant revokes a startup scope grant owned by this plugin (sessions, roots, and commands together).
func (p *Plugin) RevokeScopeGrant(ctx context.Context, params RevokeScopeGrantParams) (RevokeScopeGrantResult, error) {
	var out RevokeScopeGrantResult
	raw, err := p.Call(ctx, MethodGrantsRevoke, params)
	if err != nil {
		return out, err
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return out, fmt.Errorf("decode %s: %w", MethodGrantsRevoke, err)
	}
	return out, nil
}
