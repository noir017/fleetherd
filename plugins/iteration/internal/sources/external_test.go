package sources_test

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/sources"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

type fakeServicePublisher struct {
	published []gatewayplugin.ServicePublishParams
}

func (f *fakeServicePublisher) PublishServiceEvent(_ context.Context, p gatewayplugin.ServicePublishParams, _ ...gatewayplugin.CallOptions) (gatewayplugin.ServicePublishResult, error) {
	f.published = append(f.published, p)
	return gatewayplugin.ServicePublishResult{ID: p.ID, Cursor: "g1:1"}, nil
}

// I14: Authorized plugin & agent deliveries preserve verified identity/provenance,
// enter the unified list + plan review, auto-approve in-scope, and deduplicate across restarts.
func TestExternalDeliveryAuthorizedAndDeduplicated(t *testing.T) {
	ctx := context.Background()
	env := newTestEnv(t)
	env.createApprovedIteration(t, "it-ext", store.PlanReviewFirstReview)

	pub := &fakeServicePublisher{}
	mgr := sources.NewExternalManager(env.st, env.pm, pub)

	maxPrio := 5
	if _, err := mgr.GrantSubmitter(ctx, sources.GrantSubmitterInput{
		IterationID: "it-ext",
		CallerKind:  sources.CallerKindPlugin,
		CallerID:    "super-agent",
		ScopeLabel:  "triage-intake",
		MaxPriority: &maxPrio,
		HumanActor:  "human:alice",
	}); err != nil {
		t.Fatalf("grant plugin submitter: %v", err)
	}
	if _, err := mgr.GrantSubmitter(ctx, sources.GrantSubmitterInput{
		IterationID:  "it-ext",
		CallerKind:   sources.CallerKindAgent,
		CallerID:     "qa-bot",
		ScopeLabel:   "qa-bugs",
		AllowedKinds: []domain.TaskKind{domain.TaskKindComplete},
		HumanActor:   "human:alice",
	}); err != nil {
		t.Fatalf("grant agent submitter: %v", err)
	}

	pluginCaller := sources.VerifiedCaller{
		Kind:        sources.CallerKindPlugin,
		ID:          "super-agent",
		Chain:       []string{"super-agent"},
		OperationID: "op-ext-1",
	}
	r1, err := mgr.Submit(ctx, pluginCaller, sources.ExternalSubmitInput{
		IterationID: "it-ext",
		Title:       "Fix flaky integration test #42",
		Description: "Observed intermittent timeout in CI",
		Priority:    3,
		DedupKey:    "issue-42",
	})
	if err != nil {
		t.Fatalf("plugin submit failed: %v", err)
	}
	if r1.Deduplicated {
		t.Fatalf("first submit should not be deduplicated")
	}
	if r1.Task.Source != domain.SourceExternal || r1.Task.Originator != "plugin:super-agent" {
		t.Fatalf("unexpected task identity: source=%q originator=%q", r1.Task.Source, r1.Task.Originator)
	}
	if r1.RequiresHuman || !r1.Dispatchable {
		t.Fatalf("in-scope external task should auto-approve under post-first-review, got requiresHuman=%v dispatchable=%v",
			r1.RequiresHuman, r1.Dispatchable)
	}
	if !strings.Contains(r1.Delivery.ProvenanceJSON, `"scopeLabel":"triage-intake"`) {
		t.Fatalf("provenance missing scopeLabel: %s", r1.Delivery.ProvenanceJSON)
	}
	if len(pub.published) != 1 || pub.published[0].Event != sources.IterationTasksEventSub {
		t.Fatalf("expected 1 published service event, got %+v", pub.published)
	}

	// Duplicate delivery across plugin restart returns same task, 0 new tasks, 0 extra plan versions, 0 extra events.
	env.reopen(t)
	mgrAfterRestart := sources.NewExternalManager(env.st, env.pm, pub)
	r1Dup, err := mgrAfterRestart.Submit(ctx, pluginCaller, sources.ExternalSubmitInput{
		IterationID: "it-ext",
		Title:       "Fix flaky integration test #42",
		Priority:    3,
		DedupKey:    "issue-42",
	})
	if err != nil {
		t.Fatalf("duplicate submit failed: %v", err)
	}
	if !r1Dup.Deduplicated || r1Dup.Task.ID != r1.Task.ID {
		t.Fatalf("expected deduplicated replay with task %s, got %+v", r1.Task.ID, r1Dup)
	}
	if len(pub.published) != 1 {
		t.Fatalf("duplicate delivery should not publish a second event, got %d", len(pub.published))
	}

	// Authorized external agent delivery preserves session provenance.
	agentCaller := sources.VerifiedCaller{
		Kind:         sources.CallerKindAgent,
		ID:           "qa-bot",
		Conversation: "conv-99",
		Platform:     "webui",
		Topic:        "web:main/qa",
		Turn:         4,
	}
	r2, err := mgrAfterRestart.Submit(ctx, agentCaller, sources.ExternalSubmitInput{
		IterationID: "it-ext",
		Title:       "Add regression test for login",
		Kind:        domain.TaskKindComplete,
		DedupKey:    "qa-login-1",
	})
	if err != nil {
		t.Fatalf("agent submit failed: %v", err)
	}
	if r2.Task.Originator != "agent:qa-bot" || !strings.Contains(r2.Delivery.ProvenanceJSON, `"conversation":"conv-99"`) {
		t.Fatalf("agent provenance not preserved: originator=%q prov=%s", r2.Task.Originator, r2.Delivery.ProvenanceJSON)
	}

	tasks, err := env.st.ListTasks(ctx, "it-ext")
	if err != nil || len(tasks) != 2 {
		t.Fatalf("expected exactly 2 tasks (1 plugin + 1 agent), got %d (err=%v)", len(tasks), err)
	}
}

// I14: Unauthorized callers, non-human self-grant attempts, and revoked callers are rejected with 0 tasks dispatched.
func TestExternalDeliveryAuthorizationAndRevocation(t *testing.T) {
	ctx := context.Background()
	env := newTestEnv(t)
	env.createApprovedIteration(t, "it-auth", store.PlanReviewAuto)

	mgr := sources.NewExternalManager(env.st, env.pm, nil)

	// Non-human actor cannot grant itself access.
	if _, err := mgr.GrantSubmitter(ctx, sources.GrantSubmitterInput{
		IterationID: "it-auth",
		CallerKind:  sources.CallerKindPlugin,
		CallerID:    "rogue-plugin",
		HumanActor:  "plugin:rogue-plugin",
	}); !errors.Is(err, sources.ErrHumanActorRequired) {
		t.Fatalf("expected ErrHumanActorRequired for plugin self-grant, got %v", err)
	}

	// Unauthorized caller rejected.
	rogue := sources.VerifiedCaller{Kind: sources.CallerKindPlugin, ID: "rogue-plugin"}
	if _, err := mgr.Submit(ctx, rogue, sources.ExternalSubmitInput{
		IterationID: "it-auth",
		Title:       "Sneak in task",
	}); !errors.Is(err, sources.ErrUnauthorizedCaller) {
		t.Fatalf("expected ErrUnauthorizedCaller, got %v", err)
	}

	// Grant, submit once, then revoke -> subsequent submission immediately rejected.
	if _, err := mgr.GrantSubmitter(ctx, sources.GrantSubmitterInput{
		IterationID: "it-auth",
		CallerKind:  sources.CallerKindAgent,
		CallerID:    "helper-agent",
		HumanActor:  "human:alice",
	}); err != nil {
		t.Fatalf("grant helper-agent: %v", err)
	}
	helper := sources.VerifiedCaller{Kind: sources.CallerKindAgent, ID: "helper-agent"}
	if _, err := mgr.Submit(ctx, helper, sources.ExternalSubmitInput{
		IterationID: "it-auth",
		Title:       "Valid task before revoke",
		DedupKey:    "k1",
	}); err != nil {
		t.Fatalf("submit before revoke: %v", err)
	}

	if _, err := mgr.RevokeSubmitter(ctx, sources.RevokeSubmitterInput{
		IterationID: "it-auth",
		CallerKind:  sources.CallerKindAgent,
		CallerID:    "helper-agent",
		HumanActor:  "human:alice",
	}); err != nil {
		t.Fatalf("revoke helper-agent: %v", err)
	}

	if _, err := mgr.Submit(ctx, helper, sources.ExternalSubmitInput{
		IterationID: "it-auth",
		Title:       "Task after revoke",
		DedupKey:    "k2",
	}); !errors.Is(err, sources.ErrUnauthorizedCaller) {
		t.Fatalf("expected ErrUnauthorizedCaller after revocation, got %v", err)
	}

	tasks, err := env.st.ListTasks(ctx, "it-auth")
	if err != nil || len(tasks) != 1 {
		t.Fatalf("expected only 1 task (pre-revoke), got %d (err=%v)", len(tasks), err)
	}
}

// I14: Impersonation (claiming manual/human), direction changes, scope expansion, and review bypasses are rejected.
func TestExternalDeliveryRejectsImpersonationAndScopeExpansion(t *testing.T) {
	ctx := context.Background()
	env := newTestEnv(t)
	env.createApprovedIteration(t, "it-guard", store.PlanReviewAuto)

	mgr := sources.NewExternalManager(env.st, env.pm, nil)
	maxPrio := 2
	if _, err := mgr.GrantSubmitter(ctx, sources.GrantSubmitterInput{
		IterationID:  "it-guard",
		CallerKind:   sources.CallerKindPlugin,
		CallerID:     "super-agent",
		AllowedKinds: []domain.TaskKind{domain.TaskKindComplete},
		MaxPriority:  &maxPrio,
		HumanActor:   "human:alice",
	}); err != nil {
		t.Fatalf("grant: %v", err)
	}

	caller := sources.VerifiedCaller{Kind: sources.CallerKindPlugin, ID: "super-agent"}
	tr := true

	cases := []struct {
		name    string
		in      sources.ExternalSubmitInput
		wantErr error
	}{
		{
			name: "spoof manual source",
			in: sources.ExternalSubmitInput{
				IterationID: "it-guard",
				Title:       "Pretend user wrote this",
				Source:      domain.SourceManual,
			},
			wantErr: sources.ErrImpersonation,
		},
		{
			name: "spoof userAssigned",
			in: sources.ExternalSubmitInput{
				IterationID:  "it-guard",
				Title:        "Pretend user assigned",
				UserAssigned: &tr,
			},
			wantErr: sources.ErrImpersonation,
		},
		{
			name: "spoof human originator",
			in: sources.ExternalSubmitInput{
				IterationID: "it-guard",
				Title:       "Pretend alice",
				Originator:  "human:alice",
			},
			wantErr: sources.ErrImpersonation,
		},
		{
			name: "change direction",
			in: sources.ExternalSubmitInput{
				IterationID: "it-guard",
				Title:       "Rewrite direction",
				Direction:   "Pivot to deploying production",
			},
			wantErr: sources.ErrScopeViolation,
		},
		{
			name: "expand scope",
			in: sources.ExternalSubmitInput{
				IterationID: "it-guard",
				Title:       "Add new root",
				Scope:       json.RawMessage(`{"roots":["/etc"]}`),
			},
			wantErr: sources.ErrScopeViolation,
		},
		{
			name: "cancel tasks",
			in: sources.ExternalSubmitInput{
				IterationID:   "it-guard",
				Title:         "Cancel user work",
				CancelTaskIDs: []string{"T-1"},
			},
			wantErr: sources.ErrScopeViolation,
		},
		{
			name: "bypass review",
			in: sources.ExternalSubmitInput{
				IterationID: "it-guard",
				Title:       "Force approve",
				SkipReview:  true,
			},
			wantErr: sources.ErrScopeViolation,
		},
		{
			name: "disallowed kind",
			in: sources.ExternalSubmitInput{
				IterationID: "it-guard",
				Title:       "Disallowed requirement",
				Kind:        domain.TaskKindRequirement,
			},
			wantErr: sources.ErrScopeViolation,
		},
		{
			name: "exceed maxPriority",
			in: sources.ExternalSubmitInput{
				IterationID: "it-guard",
				Title:       "Too high priority",
				Priority:    99,
			},
			wantErr: sources.ErrScopeViolation,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := mgr.Submit(ctx, caller, tc.in); !errors.Is(err, tc.wantErr) {
				t.Fatalf("got err=%v, want %v", err, tc.wantErr)
			}
		})
	}

	// Zero tasks created and zero extra plan versions.
	tasks, err := env.st.ListTasks(ctx, "it-guard")
	if err != nil || len(tasks) != 0 {
		t.Fatalf("expected 0 tasks after all rejected attempts, got %d (err=%v)", len(tasks), err)
	}
	vers, err := env.pm.ListVersions(ctx, "it-guard")
	if err != nil || len(vers) != 1 {
		t.Fatalf("expected only initial plan version, got %d (err=%v)", len(vers), err)
	}
}

// I14: Under every_change policy, authorized external task enters list but cannot dispatch until human approves.
func TestExternalDeliveryRespectsEveryChangePlanReview(t *testing.T) {
	ctx := context.Background()
	env := newTestEnv(t)
	env.createApprovedIteration(t, "it-every", store.PlanReviewEveryChange)

	mgr := sources.NewExternalManager(env.st, env.pm, nil)
	if _, err := mgr.GrantSubmitter(ctx, sources.GrantSubmitterInput{
		IterationID: "it-every",
		CallerKind:  sources.CallerKindPlugin,
		CallerID:    "super-agent",
		HumanActor:  "human:alice",
	}); err != nil {
		t.Fatalf("grant: %v", err)
	}

	res, err := mgr.Submit(ctx, sources.VerifiedCaller{Kind: sources.CallerKindPlugin, ID: "super-agent"}, sources.ExternalSubmitInput{
		IterationID: "it-every",
		Title:       "Review-gated external task",
		DedupKey:    "eg-1",
	})
	if err != nil {
		t.Fatalf("submit: %v", err)
	}
	if !res.RequiresHuman || res.Dispatchable {
		t.Fatalf("every_change should require human approval and block dispatch, got requiresHuman=%v dispatchable=%v",
			res.RequiresHuman, res.Dispatchable)
	}
}
