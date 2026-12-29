package gatewayplugin

import (
	"context"
	"encoding/json"
	"fmt"
)

const (
	// CapabilityAgentsHealth grants read-only access to gateway agent availability, cooldown, and quota snapshots.
	CapabilityAgentsHealth = "agents.health"
	// EventSourceGatewayAgents is the built-in event source for agent availability and quota changes.
	EventSourceGatewayAgents = "gateway.agents"

	// MethodAgentsHealth queries current read-only health and quota snapshots for configured agents.
	MethodAgentsHealth = "agents.health"

	// EventAgentAvailabilityChanged is published when an agent's availability, host status, or cooldown state changes.
	EventAgentAvailabilityChanged = "agent.availability_changed"
	// EventAgentQuotaChanged is published when an agent's observed quota remaining or reset times change.
	EventAgentQuotaChanged = "agent.quota_changed"
)

// AgentHostStatus describes host reachability for an agent.
type AgentHostStatus string

const (
	AgentHostStatusLocal   AgentHostStatus = "local"
	AgentHostStatusOnline  AgentHostStatus = "online"
	AgentHostStatusOffline AgentHostStatus = "offline"
	AgentHostStatusUnknown AgentHostStatus = "unknown"
)

// AgentAvailabilityStatus describes overall agent availability derived from gateway state.
type AgentAvailabilityStatus string

const (
	AgentAvailabilityAvailable   AgentAvailabilityStatus = "available"
	AgentAvailabilityUnavailable AgentAvailabilityStatus = "unavailable"
	AgentAvailabilityUnknown     AgentAvailabilityStatus = "unknown"
)

// AgentQuotaStatus indicates whether the gateway holds a quota reading for the agent.
type AgentQuotaStatus string

const (
	AgentQuotaStatusKnown   AgentQuotaStatus = "known"
	AgentQuotaStatusUnknown AgentQuotaStatus = "unknown"
)

// AgentUnavailableReason explains why an agent is currently unavailable.
type AgentUnavailableReason string

const (
	AgentUnavailableHostOffline    AgentUnavailableReason = "host_offline"
	AgentUnavailableCooldown       AgentUnavailableReason = "cooldown"
	AgentUnavailableQuotaExhausted AgentUnavailableReason = "quota_exhausted"
)

// AgentQuotaPool is a sanitized read-only quota pool reading (no account names, emails, or secrets).
type AgentQuotaPool struct {
	ID        string  `json:"id"`
	Remaining float64 `json:"remaining"`
	ResetsAt  *int64  `json:"resetsAt,omitempty"`
	ReadAt    *int64  `json:"readAt,omitempty"`
}

// AgentHealthRecord is a read-only snapshot of an agent's host reachability, availability, cooldown, and quota.
type AgentHealthRecord struct {
	AgentID            string                   `json:"agentId"`
	Host               string                   `json:"host,omitempty"`
	HostStatus         AgentHostStatus          `json:"hostStatus"`
	HostOnline         *bool                    `json:"hostOnline,omitempty"`
	Availability       AgentAvailabilityStatus  `json:"availability"`
	Available          *bool                    `json:"available,omitempty"`
	UnavailableReasons []AgentUnavailableReason `json:"unavailableReasons,omitempty"`
	CoolingDown        bool                     `json:"coolingDown"`
	CooldownUntil      *int64                   `json:"cooldownUntil,omitempty"`
	QuotaStatus        AgentQuotaStatus         `json:"quotaStatus"`
	Quota              []AgentQuotaPool         `json:"quota,omitempty"`
}

// GetAgentsHealthParams optionally filters agents.health to specific agent IDs.
type GetAgentsHealthParams struct {
	AgentIDs []string `json:"agentIds,omitempty"`
}

// GetAgentsHealthResult is returned by agents.health and gateway.agents snapshots.
type GetAgentsHealthResult struct {
	Agents []AgentHealthRecord `json:"agents"`
}

// AgentAvailabilityChangedEventData is the payload of agent.availability_changed events.
type AgentAvailabilityChangedEventData struct {
	AgentID              string                  `json:"agentId"`
	PreviousAvailability AgentAvailabilityStatus `json:"previousAvailability"`
	Agent                AgentHealthRecord       `json:"agent"`
}

// AgentQuotaChangedEventData is the payload of agent.quota_changed events.
type AgentQuotaChangedEventData struct {
	AgentID string            `json:"agentId"`
	Agent   AgentHealthRecord `json:"agent"`
}

// GetAgentsHealth queries read-only availability, cooldown, and quota snapshots from the gateway.
func (p *Plugin) GetAgentsHealth(ctx context.Context, params GetAgentsHealthParams) (GetAgentsHealthResult, error) {
	wireParams := map[string]any{}
	if len(params.AgentIDs) > 0 {
		wireParams["agentIds"] = params.AgentIDs
	}
	raw, err := p.Call(ctx, MethodAgentsHealth, wireParams)
	if err != nil {
		return GetAgentsHealthResult{}, err
	}
	var out GetAgentsHealthResult
	if err := json.Unmarshal(raw, &out); err != nil {
		return GetAgentsHealthResult{}, fmt.Errorf("gatewayplugin: decode %s result: %w", MethodAgentsHealth, err)
	}
	return out, nil
}
