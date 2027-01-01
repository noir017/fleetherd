package gatewayplugin

import (
	"context"
	"encoding/json"
	"fmt"
)

const (
	// CapabilityInstructionsManage grants read and proposal-submission access to a plugin's gateway-owned behavioral instructions.
	CapabilityInstructionsManage = "instructions.manage"

	// MethodInstructionsGet reads the currently active behavioral instructions for the calling plugin.
	MethodInstructionsGet = "instructions.get"
	// MethodInstructionsPropose submits a draft instruction change proposal awaiting gateway-verified confirmation.
	MethodInstructionsPropose = "instructions.propose"
	// MethodInstructionsProposals lists instruction proposals for the calling plugin.
	MethodInstructionsProposals = "instructions.proposals"
	// MethodInstructionsVersions lists applied instruction versions for the calling plugin.
	MethodInstructionsVersions = "instructions.versions"
)

// InstructionProposalStatus describes the lifecycle state of an instruction proposal.
type InstructionProposalStatus string

const (
	InstructionProposalPending    InstructionProposalStatus = "pending"
	InstructionProposalApplied    InstructionProposalStatus = "applied"
	InstructionProposalRejected   InstructionProposalStatus = "rejected"
	InstructionProposalExpired    InstructionProposalStatus = "expired"
	InstructionProposalSuperseded InstructionProposalStatus = "superseded"
)

// ActiveInstructionsView is returned by instructions.get.
type ActiveInstructionsView struct {
	PluginID      string `json:"pluginId"`
	ActiveVersion int    `json:"activeVersion"`
	Content       string `json:"content"`
	SHA256        string `json:"sha256"`
	UpdatedAt     int64  `json:"updatedAt"`
	PendingCount  int    `json:"pendingCount"`
}

// InstructionProposalRecord represents a pending or resolved instruction change proposal.
type InstructionProposalRecord struct {
	ID                   string                    `json:"id"`
	BaseVersion          int                       `json:"baseVersion"`
	BaseSHA256           string                    `json:"baseSha256"`
	ProposedContent      string                    `json:"proposedContent"`
	ProposedSHA256       string                    `json:"proposedSha256"`
	Diff                 string                    `json:"diff"`
	Reason               string                    `json:"reason"`
	Proposer             string                    `json:"proposer"`
	ProposerRole         string                    `json:"proposerRole"`
	ProposerConversation string                    `json:"proposerConversationId,omitempty"`
	ProposerTurn         *int                      `json:"proposerTurn,omitempty"`
	CreatedAt            int64                     `json:"createdAt"`
	ExpiresAt            int64                     `json:"expiresAt"`
	Status               InstructionProposalStatus `json:"status"`
	ResolvedAt           *int64                    `json:"resolvedAt,omitempty"`
	ResolvedBy           string                    `json:"resolvedBy,omitempty"`
	ResolutionReason     string                    `json:"resolutionReason,omitempty"`
	AppliedVersion       *int                      `json:"appliedVersion,omitempty"`
}

// InstructionVersionEntry records an applied behavioral instruction version.
type InstructionVersionEntry struct {
	Version      int    `json:"version"`
	Content      string `json:"content"`
	SHA256       string `json:"sha256"`
	Reason       string `json:"reason"`
	Actor        string `json:"actor"`
	AppliedAt    int64  `json:"appliedAt"`
	ProposalID   string `json:"proposalId,omitempty"`
	RollbackFrom *int   `json:"rollbackFrom,omitempty"`
}

// ProposeInstructionsParams configures an instructions.propose call.
type ProposeInstructionsParams struct {
	Content                string `json:"content"`
	Reason                 string `json:"reason"`
	BaseVersion            *int   `json:"baseVersion,omitempty"`
	TTLMs                  *int64 `json:"ttlMs,omitempty"`
	ProposerRole           string `json:"proposerRole,omitempty"`
	ProposerConversationID string `json:"proposerConversationId,omitempty"`
	ProposerTurn           *int   `json:"proposerTurn,omitempty"`
}

// ProposeInstructionsResult is returned by instructions.propose.
type ProposeInstructionsResult struct {
	Proposal InstructionProposalRecord `json:"proposal"`
}

// ListInstructionProposalsParams optionally filters proposals by status.
type ListInstructionProposalsParams struct {
	Status InstructionProposalStatus `json:"status,omitempty"`
}

// ListInstructionProposalsResult is returned by instructions.proposals.
type ListInstructionProposalsResult struct {
	Proposals []InstructionProposalRecord `json:"proposals"`
}

// ListInstructionVersionsResult is returned by instructions.versions.
type ListInstructionVersionsResult struct {
	Versions []InstructionVersionEntry `json:"versions"`
}

// GetInstructions returns the plugin's currently active behavioral instructions from the gateway.
func (p *Plugin) GetInstructions(ctx context.Context) (ActiveInstructionsView, error) {
	raw, err := p.Call(ctx, MethodInstructionsGet, map[string]any{})
	if err != nil {
		return ActiveInstructionsView{}, err
	}
	var out ActiveInstructionsView
	if err := json.Unmarshal(raw, &out); err != nil {
		return ActiveInstructionsView{}, fmt.Errorf("gatewayplugin: decode %s result: %w", MethodInstructionsGet, err)
	}
	return out, nil
}

// ProposeInstructions submits a new behavioral instruction proposal awaiting gateway-verified confirmation.
func (p *Plugin) ProposeInstructions(ctx context.Context, params ProposeInstructionsParams) (ProposeInstructionsResult, error) {
	wire := map[string]any{
		"content": params.Content,
		"reason":  params.Reason,
	}
	if params.BaseVersion != nil {
		wire["baseVersion"] = *params.BaseVersion
	}
	if params.TTLMs != nil {
		wire["ttlMs"] = *params.TTLMs
	}
	if params.ProposerRole != "" {
		wire["proposerRole"] = params.ProposerRole
	}
	if params.ProposerConversationID != "" {
		wire["proposerConversationId"] = params.ProposerConversationID
	}
	if params.ProposerTurn != nil {
		wire["proposerTurn"] = *params.ProposerTurn
	}
	raw, err := p.Call(ctx, MethodInstructionsPropose, wire)
	if err != nil {
		return ProposeInstructionsResult{}, err
	}
	var out ProposeInstructionsResult
	if err := json.Unmarshal(raw, &out); err != nil {
		return ProposeInstructionsResult{}, fmt.Errorf("gatewayplugin: decode %s result: %w", MethodInstructionsPropose, err)
	}
	return out, nil
}

// ListInstructionProposals lists behavioral instruction proposals for the plugin.
func (p *Plugin) ListInstructionProposals(ctx context.Context, params ListInstructionProposalsParams) (ListInstructionProposalsResult, error) {
	wire := map[string]any{}
	if params.Status != "" {
		wire["status"] = params.Status
	}
	raw, err := p.Call(ctx, MethodInstructionsProposals, wire)
	if err != nil {
		return ListInstructionProposalsResult{}, err
	}
	var out ListInstructionProposalsResult
	if err := json.Unmarshal(raw, &out); err != nil {
		return ListInstructionProposalsResult{}, fmt.Errorf("gatewayplugin: decode %s result: %w", MethodInstructionsProposals, err)
	}
	return out, nil
}

// ListInstructionVersions lists applied behavioral instruction versions for the plugin.
func (p *Plugin) ListInstructionVersions(ctx context.Context) (ListInstructionVersionsResult, error) {
	raw, err := p.Call(ctx, MethodInstructionsVersions, map[string]any{})
	if err != nil {
		return ListInstructionVersionsResult{}, err
	}
	var out ListInstructionVersionsResult
	if err := json.Unmarshal(raw, &out); err != nil {
		return ListInstructionVersionsResult{}, fmt.Errorf("gatewayplugin: decode %s result: %w", MethodInstructionsVersions, err)
	}
	return out, nil
}
