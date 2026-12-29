package app

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"
	"github.com/noir017/fleetherd/sdk/go/memory"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/itermemory"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func newD2cTestApp(t *testing.T) (*App, *store.Store) {
	t.Helper()
	ctx := context.Background()
	a := New(Options{
		Now: func() time.Time { return time.Unix(1735450000, 0).UTC() },
	})
	if err := a.initStorage(ctx, t.TempDir()); err != nil {
		t.Fatalf("initStorage: %v", err)
	}
	t.Cleanup(func() { _ = a.closeStorage() })
	st, err := a.Store()
	if err != nil {
		t.Fatalf("Store: %v", err)
	}
	return a, st
}

func humanViewReq(method string, params any) *gatewayplugin.ViewCallRequest {
	raw, _ := json.Marshal(params)
	return &gatewayplugin.ViewCallRequest{
		View:   IterationsViewID,
		Method: method,
		Params: raw,
		Context: gatewayplugin.ViewContext{
			Operator: "alice",
			Actor:    "operator",
		},
	}
}

func nonHumanViewReq(method string, params any) *gatewayplugin.ViewCallRequest {
	raw, _ := json.Marshal(params)
	return &gatewayplugin.ViewCallRequest{
		View:   IterationsViewID,
		Method: method,
		Params: raw,
		Context: gatewayplugin.ViewContext{
			Operator: "bot",
			Actor:    "plugin",
		},
	}
}

func seedD2cIteration(t *testing.T, st *store.Store, id, title string) {
	t.Helper()
	ctx := context.Background()
	now := time.Unix(1735450000, 0).UnixMilli()
	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID:               id,
		Title:            title,
		Direction:        "Ship " + title,
		Status:           domain.IterationRunning,
		MaxConcurrency:   2,
		VerificationMode: domain.VerificationMode("all"),
		CreatedAt:        now,
		UpdatedAt:        now,
	}, "human:alice", "ev-create-"+id); err != nil {
		t.Fatalf("CreateIteration %s: %v", id, err)
	}
}

func TestD2cRejectsNonHumanViewActor(t *testing.T) {
	a, st := newD2cTestApp(t)
	seedD2cIteration(t, st, "iter-auth", "Auth Guard")

	for _, tc := range []struct {
		name string
		fn   func(context.Context, *gatewayplugin.ViewCallRequest) (any, error)
		arg  any
	}{
		{"memory.list", a.handleUIIterationMemoryList, map[string]any{"iterationId": "iter-auth"}},
		{"memory.put", a.handleUIIterationMemoryPut, map[string]any{"iterationId": "iter-auth", "key": "k", "content": "v"}},
		{"history.list", a.handleUIIterationHistoryList, map[string]any{"iterationId": "iter-auth"}},
		{"grants.get", a.handleUIIterationGrantsGet, map[string]any{"iterationId": "iter-auth"}},
		{"grants.revoke", a.handleUIIterationGrantsRevokeScope, map[string]any{"iterationId": "iter-auth", "grantId": "g1"}},
		{"decisions.list", a.handleUIDecisionsList, map[string]any{}},
		{"decisions.suggest", a.handleUIDecisionsSuggestionDecide, map[string]any{"suggestionId": "s1", "decision": "dismissed"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := tc.fn(context.Background(), nonHumanViewReq(tc.name, tc.arg)); err == nil {
				t.Fatalf("expected permission denied for non-human actor on %s", tc.name)
			}
		})
	}
}

func TestD2cMemoryCRUDConflictAndIsolation(t *testing.T) {
	ctx := context.Background()
	a, st := newD2cTestApp(t)
	seedD2cIteration(t, st, "iter-a", "Iter A")
	seedD2cIteration(t, st, "iter-b", "Iter B")

	// Human creates a constraint note in iter-a.
	putRes, err := a.handleUIIterationMemoryPut(ctx, humanViewReq("ui.iteration.memory.put", map[string]any{
		"iterationId": "iter-a",
		"key":         "api-compat",
		"title":       "Keep API backwards compatible",
		"category":    "constraint",
		"content":     "Do not break v1 endpoints.",
		"pinned":      true,
	}))
	if err != nil {
		t.Fatalf("memory.put: %v", err)
	}
	putMap := putRes.(map[string]any)
	note := putMap["note"].(memory.Note)
	if !note.HumanProtected || note.Version != 1 {
		t.Fatalf("expected humanProtected=true version=1, got %+v", note)
	}

	// Agent creates a note in iter-b; iter-a listing must not see iter-b notes.
	mgr, err := a.MemoryManager()
	if err != nil {
		t.Fatalf("MemoryManager: %v", err)
	}
	if _, err := mgr.Put(ctx, itermemory.PutRequest{
		IterationID: "iter-b",
		Key:         "other-note",
		Title:       "Other iter note",
		Category:    itermemory.CategoryExperience,
		Content:     "Isolated to iter-b",
		Actor:       itermemory.ActorManager,
		ActorID:     "agent:mgr",
		Source:      memory.Source{Kind: itermemory.SourceReview, Ref: "rev-1"},
	}); err != nil {
		t.Fatalf("mgr.Put iter-b: %v", err)
	}

	listRes, err := a.handleUIIterationMemoryList(ctx, humanViewReq("ui.iteration.memory.list", map[string]any{
		"iterationId": "iter-a",
		"category":    "constraint",
	}))
	if err != nil {
		t.Fatalf("memory.list: %v", err)
	}
	notes := listRes.(map[string]any)["notes"].([]memory.Note)
	if len(notes) != 1 || notes[0].Key != "api-compat" {
		t.Fatalf("expected only iter-a constraint note, got %+v", notes)
	}

	// Concurrent edit: update to v2 first, then attempt stale v1 write -> must return version_conflict with latest.
	v1 := int64(1)
	if _, err := a.handleUIIterationMemoryPut(ctx, humanViewReq("ui.iteration.memory.put", map[string]any{
		"iterationId":     "iter-a",
		"key":             "api-compat",
		"title":           "Keep API backwards compatible",
		"category":        "constraint",
		"content":         "Updated content v2",
		"expectedVersion": &v1,
	})); err != nil {
		t.Fatalf("memory.put v2: %v", err)
	}

	_, conflictErr := a.handleUIIterationMemoryPut(ctx, humanViewReq("ui.iteration.memory.put", map[string]any{
		"iterationId":     "iter-a",
		"key":             "api-compat",
		"title":           "Keep API backwards compatible",
		"category":        "constraint",
		"content":         "Stale overwrite attempt",
		"expectedVersion": &v1,
	}))
	if conflictErr == nil {
		t.Fatalf("expected version_conflict error on stale expectedVersion")
	}
	rpcErr, ok := conflictErr.(*gatewayplugin.RPCError)
	if !ok {
		t.Fatalf("expected *gatewayplugin.RPCError, got %T", conflictErr)
	}
	var dataMap map[string]any
	_ = json.Unmarshal(rpcErr.Data, &dataMap)
	if dataMap["code"] != "version_conflict" || dataMap["latest"] == nil {
		t.Fatalf("expected version_conflict with latest note, got %+v", dataMap)
	}

	// Get note with revisions.
	getRes, err := a.handleUIIterationMemoryGet(ctx, humanViewReq("ui.iteration.memory.get", map[string]any{
		"iterationId": "iter-a",
		"key":         "api-compat",
	}))
	if err != nil {
		t.Fatalf("memory.get: %v", err)
	}
	revs := getRes.(map[string]any)["revisions"].([]memory.Revision)
	if len(revs) < 2 {
		t.Fatalf("expected >= 2 revisions, got %d", len(revs))
	}

	// Delete note.
	if _, err := a.handleUIIterationMemoryDelete(ctx, humanViewReq("ui.iteration.memory.delete", map[string]any{
		"iterationId": "iter-a",
		"key":         "api-compat",
	})); err != nil {
		t.Fatalf("memory.delete: %v", err)
	}
}

func TestD2cHistoryAndOptionalRetrospective(t *testing.T) {
	ctx := context.Background()
	a, st := newD2cTestApp(t)
	seedD2cIteration(t, st, "iter-hist", "History Test")

	now := time.Unix(1735450000, 0).UnixMilli()
	if _, _, err := st.CreateTask(ctx, domain.Task{
		IterationID: "iter-hist",
		ID:          "T-1",
		Title:       "Build API",
		Source:      domain.SourceManual,
		Status:      domain.TaskRunning,
		CreatedAt:   now,
		UpdatedAt:   now,
	}, "human:alice", "ev-task-1"); err != nil {
		t.Fatalf("CreateTask: %v", err)
	}
	if _, err := st.AppendEvent(ctx, domain.Event{
		EventID:     "ev-work-1",
		IterationID: "iter-hist",
		TaskID:      "T-1",
		AttemptNo:   1,
		Kind:        "execution.started",
		Actor:       "worker:codex",
		PayloadJSON: `{"topicId":"web:main/work0001"}`,
		CreatedAt:   now + 1000,
	}); err != nil {
		t.Fatalf("AppendEvent: %v", err)
	}

	// Seed a real C9c retrospective run and verify history reads it directly.
	createdRun, _, err := st.CreateRetrospectiveRun(ctx, store.RetrospectiveRun{
		IterationID:        "iter-hist",
		OperationID:        "op-retro-1",
		State:              store.RetroRunRunning,
		TriggerReasonsJSON: `["completed_count","human"]`,
		TopicID:            "web:main/retro001",
		AgentID:            "claude",
		Model:              "claude-sonnet",
		StartedAt:          now + 2000,
	})
	if err != nil {
		t.Fatalf("CreateRetrospectiveRun: %v", err)
	}
	if _, err := st.CompleteRetrospectiveRun(ctx, store.CompleteRetrospectiveInput{
		IterationID:    "iter-hist",
		RunNo:          createdRun.RunNo,
		ReportMarkdown: "### 做成什么\n- 完成 API 构建\n\n### 下一步\n- 补齐集成测试",
		ReportJSON:     `{"summary":"API 已完成"}`,
		PlanStatus:     "none",
	}); err != nil {
		t.Fatalf("CompleteRetrospectiveRun: %v", err)
	}
	if err := st.SetRetrospectiveRunTokens(ctx, "iter-hist", createdRun.RunNo, 1200, 450, 1650); err != nil {
		t.Fatal(err)
	}

	res, err := a.handleUIIterationHistoryList(ctx, humanViewReq("ui.iteration.history.list", map[string]any{
		"iterationId": "iter-hist",
		"taskId":      "T-1",
	}))
	if err != nil {
		t.Fatalf("history.list: %v", err)
	}
	m := res.(map[string]any)
	evs := m["events"].([]store.HistoryEventRow)
	if len(evs) == 0 || evs[0].TopicID != "web:main/work0001" {
		t.Fatalf("expected event with topicId web:main/work0001, got %+v", evs)
	}
	retros := m["retrospectives"].([]store.RetrospectiveReportRow)
	if len(retros) != 1 {
		t.Fatalf("expected 1 retrospective report from C9c store, got %d", len(retros))
	}
	if retros[0].RunNo != createdRun.RunNo || retros[0].TopicID != "web:main/retro001" || retros[0].TotalTokens != 1650 || len(retros[0].TriggerReasons) != 2 {
		t.Fatalf("unexpected retrospective report row: %+v", retros[0])
	}
	if !strings.Contains(retros[0].ReportMarkdown, "完成 API 构建") {
		t.Fatalf("expected reportMarkdown content, got %q", retros[0].ReportMarkdown)
	}
}

func TestD2cGrantsListAndRevoke(t *testing.T) {
	ctx := context.Background()
	a, st := newD2cTestApp(t)
	seedD2cIteration(t, st, "iter-grant", "Grant Test")

	var revokedID string
	a.setService(d2cScopeListerKey, d2cScopeGrantsLister(func(_ context.Context, p gatewayplugin.ListScopeGrantsParams) (gatewayplugin.ListScopeGrantsResult, error) {
		return gatewayplugin.ListScopeGrantsResult{
			Grants: []gatewayplugin.ScopeGrant{
				{
					GrantID:    "grant-123",
					ScopeID:    p.ScopeID,
					Host:       "local",
					Roots:      []string{"/repo"},
					Agents:     []string{"codex", "claude"},
					Purposes:   []string{"worker", "reviewer"},
					ApprovedBy: "human",
					CreatedAt:  1735450000000,
				},
			},
		}, nil
	}))
	a.setService(d2cScopeRevokerKey, d2cScopeGrantRevoker(func(_ context.Context, p gatewayplugin.RevokeScopeGrantParams) (gatewayplugin.RevokeScopeGrantResult, error) {
		revokedID = p.GrantID
		return gatewayplugin.RevokeScopeGrantResult{GrantID: p.GrantID, Revoked: true}, nil
	}))

	res, err := a.handleUIIterationGrantsGet(ctx, humanViewReq("ui.iteration.grants.get", map[string]any{
		"iterationId": "iter-grant",
	}))
	if err != nil {
		t.Fatalf("grants.get: %v", err)
	}
	grants := res.(map[string]any)["scopeGrants"].([]uiScopeGrantView)
	if len(grants) != 1 || grants[0].GrantID != "grant-123" || !grants[0].Active {
		t.Fatalf("unexpected scopeGrants: %+v", grants)
	}

	if _, err := a.handleUIIterationGrantsRevokeScope(ctx, humanViewReq("ui.iteration.grants.revoke-scope", map[string]any{
		"iterationId": "iter-grant",
		"grantId":     "grant-123",
		"reason":      "done for tonight",
	})); err != nil {
		t.Fatalf("grants.revoke-scope: %v", err)
	}
	if revokedID != "grant-123" {
		t.Fatalf("expected revoker to receive grant-123, got %q", revokedID)
	}
}

func TestD2cDecisionsAggregationAndSidebarBadgeSync(t *testing.T) {
	ctx := context.Background()
	a, st := newD2cTestApp(t)
	seedD2cIteration(t, st, "iter-1", "Alpha")
	seedD2cIteration(t, st, "iter-2", "Beta")

	now := time.Unix(1735450000, 0).UnixMilli()
	// 1. Blocked task in iter-1.
	if _, _, err := st.CreateTask(ctx, domain.Task{
		IterationID: "iter-1",
		ID:          "T-BLK",
		Title:       "Fix flaky test",
		Source:      domain.SourceManual,
		Status:      domain.TaskBlocked,
		WaitReason:  "Needs API key decision",
		CreatedAt:   now,
		UpdatedAt:   now,
	}, "human:alice", "ev-blk-1"); err != nil {
		t.Fatalf("CreateTask blocked: %v", err)
	}

	// 2. Open suggestion in iter-2.
	if _, err := st.CreateCollabSuggestion(ctx, store.CollabSuggestion{
		ID:             "sug-1",
		IterationID:    "iter-2",
		CallerPluginID: "super-agent",
		Kind:           "priority",
		Title:          "Prioritize auth migration",
		Body:           "Blocking downstream services.",
		Status:         "open",
		CreatedAt:      now + 500,
		UpdatedAt:      now + 500,
	}, "ev-sug-open"); err != nil {
		t.Fatalf("CreateCollabSuggestion: %v", err)
	}

	// Track sidebar badge calls.
	var pushedBadges []any
	a.badgeHub().setEntriesFn(func(_ context.Context, p gatewayplugin.SetEntriesParams) (gatewayplugin.SetEntriesResult, error) {
		if len(p.Items) > 0 {
			pushedBadges = append(pushedBadges, p.Items[0].Badge)
		}
		return gatewayplugin.SetEntriesResult{OK: true, Count: len(p.Items)}, nil
	})

	count, err := a.badgeHub().SyncNow(ctx)
	if err != nil {
		t.Fatalf("SyncNow: %v", err)
	}
	if count != 2 {
		t.Fatalf("expected 2 pending decisions, got %d", count)
	}
	if len(pushedBadges) != 1 || pushedBadges[0] != 2 {
		t.Fatalf("expected sidebar badge 2, got %+v", pushedBadges)
	}

	// List decisions across all iterations.
	decRes, err := a.handleUIDecisionsList(ctx, humanViewReq("ui.decisions.list", map[string]any{}))
	if err != nil {
		t.Fatalf("decisions.list: %v", err)
	}
	decMap := decRes.(map[string]any)
	if decMap["totalCount"].(int) != 2 {
		t.Fatalf("expected totalCount=2, got %v", decMap["totalCount"])
	}

	// Dismiss suggestion inline -> count drops to 1 and sidebar badge updates to 1.
	if _, err := a.handleUIDecisionsSuggestionDecide(ctx, humanViewReq("ui.decisions.suggestion.decide", map[string]any{
		"suggestionId": "sug-1",
		"decision":     "dismissed",
		"reason":       "Not needed now",
	})); err != nil {
		t.Fatalf("suggestion.decide: %v", err)
	}
	if len(pushedBadges) < 2 || pushedBadges[len(pushedBadges)-1] != 1 {
		t.Fatalf("expected updated sidebar badge 1, got %+v", pushedBadges)
	}

	// Resolve blocked task -> count drops to 0 and sidebar badge becomes nil (hidden).
	if _, err := st.RequeueTaskForRetry(ctx, "iter-1", "T-BLK", "human:alice", "resolved", "ev-retry-1"); err != nil {
		t.Fatalf("RequeueTaskForRetry: %v", err)
	}
	countAfter, err := a.badgeHub().SyncNow(ctx)
	if err != nil {
		t.Fatalf("SyncNow after clear: %v", err)
	}
	if countAfter != 0 {
		t.Fatalf("expected 0 pending decisions, got %d", countAfter)
	}
	if pushedBadges[len(pushedBadges)-1] != nil {
		t.Fatalf("expected nil badge when count == 0, got %+v", pushedBadges[len(pushedBadges)-1])
	}
}
