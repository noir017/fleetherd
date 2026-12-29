package nongitlanding

import (
	"context"
	"errors"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/artifacts"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/verification"
	"github.com/noir017/fleetherd/plugins/iteration/internal/workspacemode"
)

const (
	// HookName is the acceptance.PreAcceptHook name registered by C8c (I27).
	HookName = "c8c.nongit_landing"
	// DecisionListenerName is the acceptance decision listener name registered by C8c (I27).
	DecisionListenerName = "c8c.nongit_decision"
)

var (
	ErrInvalidInput         = errors.New("nongitlanding: invalid input")
	ErrWorkspaceUnavailable = errors.New("nongitlanding: workspace mode manager unavailable")
	ErrArtifactTampered     = errors.New("nongitlanding: deliverable changed at acceptance; re-verification required")
)

// TopicsClient is the minimal gateway topics subset used by completed work-session auto-collapse.
type TopicsClient interface {
	GetTopic(ctx context.Context, params gatewayplugin.GetTopicParams) (gatewayplugin.GetTopicResult, error)
	CloseTopic(ctx context.Context, params gatewayplugin.CloseTopicParams) (gatewayplugin.CloseTopicResult, error)
	SetTopicVisibility(ctx context.Context, params gatewayplugin.SetTopicVisibilityParams) (gatewayplugin.SetTopicVisibilityResult, error)
}

// Dependencies wires the non-git landing and work-session auto-collapse manager.
type Dependencies struct {
	Store         *store.Store
	WorkspaceMode *workspacemode.Manager
	Artifacts     *artifacts.Manager
	Verification  *verification.Manager
	Topics        TopicsClient
	Now           func() time.Time
}

// SetConfigInput updates per-iteration non-git acceptance landing behavior.
type SetConfigInput struct {
	IterationID             string `json:"iterationId"`
	AutoCleanupIsolated     *bool  `json:"autoCleanupIsolated,omitempty"`
	VerifyArtifactsAtAccept *bool  `json:"verifyArtifactsAtAccept,omitempty"`
	Actor                   string `json:"actor,omitempty"`
}

// SetCollapsePolicyInput configures automatic collapse of completed work sessions.
type SetCollapsePolicyInput struct {
	IterationID  string `json:"iterationId"`
	Enabled      *bool  `json:"enabled,omitempty"`
	DelaySeconds *int   `json:"delaySeconds,omitempty"`
	Actor        string `json:"actor,omitempty"`
}

// CollapseSweepResult summarizes one sweep of due work-session collapses.
type CollapseSweepResult struct {
	Checked        int                          `json:"checked"`
	Collapsed      []store.SessionCollapseState `json:"collapsed,omitempty"`
	Exempted       []store.SessionCollapseState `json:"exempted,omitempty"`
	Errors         []string                     `json:"errors,omitempty"`
	GatewaySidebar struct {
		Supported          bool   `json:"supported"`
		MissingGatewayRPC  string `json:"missingGatewayRpc,omitempty"`
		CurrentFallbackRPC string `json:"currentFallbackRpc,omitempty"`
	} `json:"gatewaySidebar"`
}
