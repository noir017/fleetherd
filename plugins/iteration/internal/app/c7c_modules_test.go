package app

import (
	"context"
	"encoding/json"
	"errors"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func TestC7cModuleRPCsAndEventRouting(t *testing.T) {
	ctx := context.Background()
	a := New(Options{DataDirOverride: t.TempDir()})
	if err := a.initStorage(ctx, a.opts.DataDirOverride); err != nil {
		t.Fatalf("init storage: %v", err)
	}
	defer func() { _ = a.closeStorage() }()
	st, err := a.Store()
	if err != nil {
		t.Fatalf("store: %v", err)
	}

	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID:               "iter-c7c",
		Title:            "C7c App Wiring",
		Status:           domain.IterationRunning,
		MaxConcurrency:   1,
		VerificationMode: domain.VerifyNone,
	}, "evt-iter", "human"); err != nil {
		t.Fatalf("create iteration: %v", err)
	}
	if _, _, err := st.CreateTask(ctx, domain.Task{
		IterationID: "iter-c7c",
		ID:          "T1",
		Title:       "Task 1",
		Source:      domain.SourceManual,
		Kind:        domain.TaskKindComplete,
		Status:      domain.TaskQueued,
	}, "evt-t1", "human"); err != nil {
		t.Fatalf("create task: %v", err)
	}
	if _, _, err := st.CreateAttempt(ctx, domain.TaskAttempt{
		IterationID: "iter-c7c",
		TaskID:      "T1",
		AttemptNo:   1,
		Role:        domain.RoleWorker,
		AgentID:     "worker-a",
		Status:      domain.AttemptStarting,
		OperationID: "op-att-1",
	}, "evt-att-1", "plugin:iteration"); err != nil {
		t.Fatalf("create attempt: %v", err)
	}
	if _, _, err := st.CreateAttemptSession(ctx, store.AttemptSession{
		IterationID:     "iter-c7c",
		TaskID:          "T1",
		AttemptNo:       1,
		AgentID:         "worker-a",
		TopicKey:        "iter:iter-c7c:task:T1:a1",
		OpenOperationID: "op-sess-1",
		State:           store.SessionStateOpening,
	}); err != nil {
		t.Fatalf("create session: %v", err)
	}
	if _, err := st.BindAttemptSessionTopic(ctx, "iter-c7c", "T1", 1, "web:t:main:th-c7c", "turn-1", "evt-bind", "plugin:iteration"); err != nil {
		t.Fatalf("bind topic: %v", err)
	}

	// 1. Deliver topic.permission.waiting via registered event handler.
	waitPayload, _ := json.Marshal(gatewayplugin.TopicPermissionPending{
		RequestID: "perm-app-1",
		TopicID:   "web:t:main:th-c7c",
		AgentID:   "worker-a",
		Summary:   "Bash: echo hi",
		AskedAt:   1000,
	})
	handled, err := a.handleC7cTopicEvent(ctx, gatewayplugin.PluginEvent{
		Source: gatewayplugin.EventSourceGatewayTopics,
		Type:   gatewayplugin.EventTopicPermissionWaiting,
		Object: "web:t:main:th-c7c",
		Data:   waitPayload,
	})
	if err != nil || !handled {
		t.Fatalf("handle waiting event: handled=%v err=%v", handled, err)
	}

	// 2. Query via iteration.permissions.list and iteration.permissions.get.
	listRaw, err := a.handlePermissionsList(ctx, json.RawMessage(`{"iterationId":"iter-c7c"}`))
	if err != nil {
		t.Fatalf("permissions list: %v", err)
	}
	listMap := listRaw.(map[string]any)
	items := listMap["permissions"].([]store.PermissionWait)
	if len(items) != 1 || items[0].RequestID != "perm-app-1" || items[0].Status != store.PermissionWaitWaiting {
		t.Fatalf("unexpected list result: %+v", items)
	}

	// 3. Deliver denied resolution, then verify non-human retry is rejected with ErrCodePermissionDenied.
	resPayload, _ := json.Marshal(gatewayplugin.TopicPermissionResolution{
		RequestID:  "perm-app-1",
		TopicID:    "web:t:main:th-c7c",
		AgentID:    "worker-a",
		Summary:    "Bash: echo hi",
		Outcome:    gatewayplugin.TopicPermissionOutcomeDenied,
		AskedAt:    1000,
		ResolvedAt: 2000,
	})
	if _, err := a.handleC7cTopicEvent(ctx, gatewayplugin.PluginEvent{
		Source: gatewayplugin.EventSourceGatewayTopics,
		Type:   gatewayplugin.EventTopicPermissionResolved,
		Object: "web:t:main:th-c7c",
		Data:   resPayload,
	}); err != nil {
		t.Fatalf("handle resolved event: %v", err)
	}

	_, err = a.handlePermissionsRetry(ctx, json.RawMessage(`{"iterationId":"iter-c7c","taskId":"T1","actor":"manager"}`))
	var rpcErr *gatewayplugin.RPCError
	if !errors.As(err, &rpcErr) || rpcErr.Code != gatewayplugin.ErrCodePermissionDenied {
		t.Fatalf("expected permission denied RPC error for manager actor, got %v", err)
	}
}
