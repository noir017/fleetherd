package app

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"strings"
	"testing"
	"time"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/engine"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

const executorTopic = "web#main#exec"

// newApp has one paused iteration whose task t1 has output version 1, made in executorTopic; paused, so nothing
// asks the gateway.
func newApp(t *testing.T) (*App, *store.Store) {
	t.Helper()
	st, err := store.Open(t.TempDir(), func() int64 { return time.Now().UnixMilli() })
	if err != nil {
		t.Fatal(err)
	}
	eng := engine.New(engine.Options{Store: st})
	a := New(io.Discard)
	a.st, a.eng = st, eng
	close(a.ready)
	t.Cleanup(func() { eng.Stop(); _ = st.Close() })
	ctx := context.Background()
	err = st.Tx(ctx, func(tx *store.Tx) error {
		cfg := store.Config{Title: "demo", Workspace: engine.WorkspaceWorktree, Collab: engine.CollabAssist, PlanReview: "first", Stop: "list"}
		if _, _, err := tx.InsertIteration(ctx, store.Iteration{ID: "i1", CreateKey: "k", State: store.StatePaused, Config: cfg}); err != nil {
			return err
		}
		if _, err := tx.AddTasks(ctx, "i1", []store.NewTask{{SourceKey: "s", Spec: store.TaskSpec{Title: "one"}, Approved: true}}); err != nil {
			return err
		}
		if err := tx.InsertRun(ctx, store.Run{ID: "r1", IID: "i1", Task: "t1", Role: store.RoleWork, Agent: "fake", TopicKey: "k1", TopicID: executorTopic,
			State: store.RunCollected, StartedAt: 1, EndedAt: 2}); err != nil {
			return err
		}
		if err := tx.InsertOutput(ctx, store.Output{IID: "i1", Task: "t1", Rev: 1, RunID: "r1", SpecRev: 1, Body: "the reply"}); err != nil {
			return err
		}
		return tx.UpdateTask(ctx, "i1", "t1", store.TaskUpdate{Phase: store.PhaseAccept, OutputRev: intp(1)})
	})
	if err != nil {
		t.Fatal(err)
	}
	return a, st
}

func intp(n int) *int { return &n }

func raw(v any) json.RawMessage {
	b, _ := json.Marshal(v)
	return b
}

func rpcCode(err error) int {
	var r *sdk.RPCError
	if errors.As(err, &r) {
		return r.Code
	}
	return 0
}

func invoke(a *App, caller, action, opID string, params any) (any, error) {
	return a.serviceInvoke(context.Background(), raw(map[string]any{"service": SupervisionService, "action": action, "params": params,
		"context": map[string]any{"caller": caller, "chain": []string{caller}, "deadlineMs": 5000, "callToken": "tok", "operationId": opID}}))
}

func invokeService(a *App, service, caller, action, opID string, params any) (any, error) {
	return a.serviceInvoke(context.Background(), raw(map[string]any{"service": service, "action": action, "params": params,
		"context": map[string]any{"caller": caller, "chain": []string{caller}, "deadlineMs": 5000, "callToken": "tok", "operationId": opID}}))
}

func session(a *App, conversation, action string, params any) (any, error) {
	return a.sessionCall(context.Background(), raw(map[string]any{"action": action, "params": params,
		"context": map[string]any{"conversation": conversation, "platform": "web", "agent": "fake"}}))
}

func TestEverySessionEntranceIsTheSameOperation(t *testing.T) {
	a, _ := newApp(t)
	for _, action := range []string{"tool.verify", "manage.verify"} {
		out, err := session(a, executorTopic, action, map[string]any{"decision": "pass", "basis": "re-ran it"})
		if err != nil {
			t.Fatalf("%s: %v", action, err)
		}
		if v := out.(engine.VerifyResult); !v.Self || v.Task != "t1" || v.Rev != 1 {
			t.Fatalf("%s: %+v", action, v)
		}
	}
	out, err := session(a, executorTopic, "manage.view", map[string]any{"body": true})
	if err != nil || out.(engine.TaskDetail).Outputs[0].Body != "the reply" {
		t.Fatalf("a bound session sees its own task: %+v %v", out, err)
	}
	_, err = session(a, "web#main#other", "manage.verify", map[string]any{"iteration": "i1", "task": "t1", "decision": "pass", "basis": "x"})
	if rpcCode(err) != sdk.ErrCodeInvalidParams || !strings.Contains(err.Error(), "current one is 1") {
		t.Fatalf("an unbound caller names no version: %v", err)
	}
	added, err := session(a, "web#main#other", "tool.tasks.add", map[string]any{"iteration": "i1", "tasksJson": `[{"title":"two","needs":["t1"]}]`})
	if err != nil || added.(engine.AddResult).Tasks[0].Needs[0] != "t1" {
		t.Fatalf("tasks as JSON text, as a tool sends them: %+v %v", added, err)
	}
}

func TestTheSupervisionServiceGoesByTheIterationsLevel(t *testing.T) {
	a, st := newApp(t)
	if _, err := invoke(a, "super", "task.verify", "op1", map[string]any{"iteration": "i1", "task": "t1", "rev": 1, "decision": "reject", "basis": "no test"}); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if _, err := invoke(a, "super", "task.add", "op2", map[string]any{"iteration": "i1", "text": "from the supervisor"}); err != nil {
			t.Fatal(err)
		}
	}
	tasks, _ := st.Tasks(context.Background(), "i1")
	if len(tasks) != 2 || tasks[1].Spec.Source.Kind != "plugin" || tasks[1].Spec.Source.ID != "super" {
		t.Fatalf("the same operation id adds once, as the plugin: %+v", tasks)
	}
	res, err := invoke(a, "super", "results.get", "", map[string]any{"iteration": "i1", "task": "t1"})
	if err != nil || res.(engine.TaskDetail).Outputs[0].Body != "the reply" || res.(engine.TaskDetail).Review.By.ID != "super" {
		t.Fatalf("%+v %v", res, err)
	}
	ctx := context.Background()
	if err := st.Tx(ctx, func(tx *store.Tx) error {
		it, _ := tx.Iteration(ctx, "i1")
		it.Config.Collab = engine.CollabObserve
		return tx.UpdateIteration(ctx, "i1", store.IterationUpdate{Config: &it.Config})
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := invoke(a, "super", "progress.get", "", map[string]any{"iteration": "i1"}); err != nil {
		t.Fatalf("an observer reads: %v", err)
	}
	_, err = invoke(a, "super", "task.add", "op3", map[string]any{"iteration": "i1", "text": "x"})
	if rpcCode(err) != sdk.ErrCodePermissionDenied {
		t.Fatalf("an observer adds: %v", err)
	}
	_, err = invoke(a, "super", "progress.get", "", map[string]any{"iteration": "missing"})
	if rpcCode(err) != sdk.ErrCodePermissionDenied || !strings.Contains(err.Error(), "access denied or resource unavailable") {
		t.Fatalf("a missing iteration looks like a refused one: %v", err)
	}
}

func TestThePageNeedsAPerson(t *testing.T) {
	a, _ := newApp(t)
	call := func(actor string) error {
		_, err := a.viewCallRaw(context.Background(), raw(map[string]any{"instance": "x", "view": ViewPage, "method": "ui.iteration.task.verify",
			"params":  map[string]any{"iteration": "i1", "task": "t1", "rev": 1, "decision": "pass", "basis": "looked"},
			"context": map[string]any{"operator": "owner", "actor": actor, "view": ViewPage}}))
		return err
	}
	if rpcCode(call("plugin")) != sdk.ErrCodePermissionDenied {
		t.Fatal("a view call not made by a person went through")
	}
	if err := call("operator"); err != nil {
		t.Fatal(err)
	}
}

// Every entrance names an operation there is, and the manifest declares what the gateway routes to the plugin.
func TestEveryEntranceLeadsToAnOperationTheManifestDeclares(t *testing.T) {
	for name, table := range map[string]map[string]string{"page": pageOps, "session": sessionOps, "service": serviceOps} {
		for k, op := range table {
			if operations[op] == nil {
				t.Errorf("%s %s leads to %q, which is no operation", name, k, op)
			}
		}
	}
	raw, err := os.ReadFile("../../fleetherd-gateway-plugin.json")
	if err != nil {
		t.Fatal(err)
	}
	var m struct {
		Contributes struct {
			SessionActions []struct{ ID string } `json:"sessionActions"`
			Tools          []struct{ Action string }
		}
		Services struct {
			Provides []struct {
				ID      string
				Actions []struct{ ID string }
				Events  []struct{ ID string }
			}
		}
	}
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	declared := map[string]bool{}
	for _, a := range m.Contributes.SessionActions {
		declared[a.ID] = true
	}
	for k := range sessionOps {
		if !declared[k] {
			t.Errorf("session action %s is not in the manifest", k)
		}
	}
	for _, tool := range m.Contributes.Tools {
		if _, ok := sessionOps[tool.Action]; !ok {
			t.Errorf("tool action %s is answered by nothing", tool.Action)
		}
	}
	byService := map[string]map[string]bool{}
	eventsByService := map[string]map[string]bool{}
	for _, svc := range m.Services.Provides {
		byService[svc.ID] = map[string]bool{}
		for _, a := range svc.Actions {
			byService[svc.ID][a.ID] = true
		}
		eventsByService[svc.ID] = map[string]bool{}
		for _, ev := range svc.Events {
			eventsByService[svc.ID][ev.ID] = true
		}
	}
	for k := range serviceOps {
		if !byService[SupervisionService][k] {
			t.Errorf("service action %s is not in the manifest", k)
		}
	}
	if !byService[TasksService]["submit"] {
		t.Errorf("service action %s/submit is not in the manifest", TasksService)
	}
	if !eventsByService[TasksService][EventTaskSubmitted] {
		t.Errorf("service event %s/%s is not in the manifest", TasksService, EventTaskSubmitted)
	}
}

func TestTheFormFixesWhatAFolderDecides(t *testing.T) {
	c := store.Config{Title: "t", Workspace: engine.WorkspaceDir, Root: "/data/notes", TargetBranch: "main", Concurrency: 4, Verification: "all",
		Acceptance: "pick", PlanReview: "first", Collab: engine.CollabAssist}
	if issues := formIssues(&c); len(issues) != 0 {
		t.Fatalf("issues %s", raw(issues))
	}
	if c.TargetBranch != "" || c.Concurrency != 1 {
		t.Fatalf("a folder kept branch %q and concurrency %d", c.TargetBranch, c.Concurrency)
	}
	c.Workspace = "elsewhere"
	if issues := formIssues(&c); len(issues) != 1 || issues[0].Code != "bad_workspace" {
		t.Fatalf("issues %s", raw(issues))
	}
	issues := scheduleIssues(&c, []store.Schedule{{Cron: "0 3 * * *", Text: " nightly "}, {Cron: "daily", Text: ""}})
	if len(issues) != 2 || issues[0].Code != "bad_cron" || issues[0].Params["n"] != 2 || issues[1].Code != "need_schedule_text" {
		t.Fatalf("issues %s", raw(issues))
	}
	if c.Schedules[0].Text != "nightly" {
		t.Fatalf("schedules %s", raw(c.Schedules))
	}
}

func TestARefusalCarriesItsCode(t *testing.T) {
	a, _ := newApp(t)
	_, err := session(a, executorTopic, "manage.verify", map[string]any{"iteration": "i1", "task": "t1", "rev": 1, "decision": "maybe", "basis": "x"})
	var r *sdk.RPCError
	if !errors.As(err, &r) {
		t.Fatalf("err %v", err)
	}
	var data struct{ Reason, Code string }
	if json.Unmarshal(r.Data, &data) != nil || data.Reason != engine.RefusedInvalid || data.Code != "bad_decision" {
		t.Fatalf("data %s", r.Data)
	}
}

func TestPausingIsThePersonsOrAManagingPlugins(t *testing.T) {
	a, st := newApp(t)
	if _, err := invoke(a, "super", "iteration.resume", "op1", map[string]any{"iteration": "i1"}); rpcCode(err) != sdk.ErrCodePermissionDenied {
		t.Fatalf("an assisting plugin resumed: %v", err)
	}
	ctx := context.Background()
	if err := st.Tx(ctx, func(tx *store.Tx) error {
		it, err := tx.Iteration(ctx, "i1")
		if err != nil {
			return err
		}
		it.Config.Collab = engine.CollabManage
		return tx.UpdateIteration(ctx, "i1", store.IterationUpdate{Config: &it.Config})
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := invoke(a, "super", "iteration.terminate", "op2", map[string]any{"iteration": "i1"}); err != nil {
		t.Fatalf("a managing plugin could not end it: %v", err)
	}
	if it, _ := st.Iteration(ctx, "i1"); it.State != store.StateTerminated {
		t.Fatal(it.State)
	}
}

func TestThePluginAsksForWhatItsManifestLists(t *testing.T) {
	raw, err := os.ReadFile("../../fleetherd-gateway-plugin.json")
	if err != nil {
		t.Fatal(err)
	}
	var m struct {
		Capabilities struct{ Optional []string } `json:"capabilities"`
	}
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	if strings.Join(m.Capabilities.Optional, ",") != strings.Join(Capabilities, ",") {
		t.Fatalf("manifest %v, asked for %v", m.Capabilities.Optional, Capabilities)
	}
}

// An agent reaches every operation a person has, through plugin-call and through the bound tools alike.
func TestAnAgentDoesWhatThePageDoes(t *testing.T) {
	a, st := newApp(t)
	pageOnly := map[string]bool{"view": true, "decisions": true, "history": true, "diff": true, "settings.get": true}
	reached := map[string]bool{}
	for k, op := range sessionOps {
		reached[op] = true
		if strings.HasPrefix(k, "manage.") && sessionOps["tool."+strings.TrimPrefix(k, "manage.")] != op && op != "inspect" {
			t.Errorf("%s has no bound tool", k)
		}
	}
	for _, op := range pageOps {
		if !reached[op] && !pageOnly[op] {
			t.Errorf("the page does %s and an agent cannot", op)
		}
	}
	if _, err := session(a, "web#main#other", "tool.reject", map[string]any{"iteration": "i1", "task": "t1", "outputRev": 1, "reason": "say more"}); err != nil {
		t.Fatal(err)
	}
	if _, err := session(a, "web#main#other", "manage.terminate", map[string]any{"iteration": "i1"}); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if it, _ := st.Iteration(ctx, "i1"); it.State != store.StateTerminated {
		t.Fatal(it.State)
	}
	if out, _ := st.Output(ctx, "i1", "t1", 1); out.Acceptance == nil || out.Acceptance.By.ID != "web#main#other" {
		t.Fatalf("sent back by %+v", out.Acceptance)
	}
}

func TestSettingsTakeTheFormsFieldsOnly(t *testing.T) {
	a, _ := newApp(t)
	_, err := session(a, executorTopic, "manage.settings", map[string]any{"iteration": "i1", "tasks": []any{map[string]any{"title": "x"}}})
	var r *sdk.RPCError
	var data struct{ Code string }
	if !errors.As(err, &r) || json.Unmarshal(r.Data, &data) != nil || data.Code != "no_setting" {
		t.Fatalf("a task list given as a setting: %v", err)
	}
	_, err = session(a, executorTopic, "tool.settings", map[string]any{"iteration": "i1", "workersJson": "[{"})
	if !errors.As(err, &r) || json.Unmarshal(r.Data, &data) != nil || data.Code != "bad_json" {
		t.Fatalf("workersJson that is not JSON: %v", err)
	}
}

func TestAToolsJSONTextIsTheFormsList(t *testing.T) {
	m, err := formFields(raw(map[string]any{"title": "t", "workersJson": `[{"agent":"a","model":"m"}]`, "managerJson": "null", "tasksJson": `[{"title":"one"}]`}))
	if err != nil {
		t.Fatal(err)
	}
	in, err := decodeForm(m)
	if err != nil || len(in.Workers) != 1 || in.Workers[0].Model != "m" || in.Manager != nil || in.Tasks[0].Title != "one" {
		t.Fatalf("%+v %v", in, err)
	}
	cur := store.Config{Title: "old", Workspace: engine.WorkspaceWorktree, Host: "local", Root: "/r", TargetBranch: "main", ReworkLimit: 3,
		Workers: []store.Candidate{{Agent: "a"}}, Manager: &store.Manager{Candidate: store.Candidate{Agent: "boss"}, Instructions: "look"},
		Schedules: []store.Schedule{{Cron: "0 3 * * *", Text: "nightly"}}, Concurrency: 2}
	in, err = decodeForm(mergeForm(cur, map[string]json.RawMessage{"concurrency": raw(4), "manager": raw(nil)}))
	if err != nil || in.Concurrency != 4 || in.Manager != nil || in.Title != "old" || *in.ReworkLimit != 3 || in.Schedules[0].Text != "nightly" ||
		in.Root != "/r" || in.Workers[0].Agent != "a" {
		t.Fatalf("merged %+v %v", in, err)
	}
	if cur.Manager == nil || cur.Concurrency != 2 {
		t.Fatal("the settings merged into were changed")
	}
}

func TestTasksSubmitDeliveryDedupConflictAuthAndEvents(t *testing.T) {
	a, st := newApp(t)
	var published []sdk.ServicePublishParams
	a.publish = func(_ context.Context, params sdk.ServicePublishParams) error {
		published = append(published, params)
		return nil
	}

	// Submit two tasks with needs/ref and spoofed source fields: caller identity must come from gateway context.
	params := map[string]any{
		"iteration":  "i1",
		"deliveryId": "del-1",
		"source":     map[string]any{"kind": "human", "id": "spoofed"},
		"caller":     "spoofed-plugin",
		"actor":      "human:owner",
		"tasks": []map[string]any{
			{"ref": "a", "title": "First delivered", "body": "details", "criteria": "passes"},
			{"title": "Second delivered", "needs": []string{"a"}},
		},
	}
	res1, err := invokeService(a, TasksService, "feeder", "submit", "op-1", params)
	if err != nil {
		t.Fatalf("first submit: %v", err)
	}
	add1 := res1.(engine.AddResult)
	if len(add1.Tasks) != 2 || add1.Deduplicated {
		t.Fatalf("first submit result: %+v", add1)
	}
	if add1.Tasks[0].Source.Kind != "plugin" || add1.Tasks[0].Source.ID != "feeder" {
		t.Fatalf("caller identity not taken from gateway: %+v", add1.Tasks[0].Source)
	}
	if len(add1.Tasks[1].Needs) != 1 || add1.Tasks[1].Needs[0] != add1.Tasks[0].ID {
		t.Fatalf("needs ref not resolved: %+v", add1.Tasks[1].Needs)
	}
	if len(published) != 1 || published[0].Service != TasksService || published[0].Event != EventTaskSubmitted || published[0].Object != "i1" {
		t.Fatalf("published events: %+v", published)
	}
	evData := published[0].Data.(map[string]any)
	if evData["iteration"] != "i1" || evData["deliveryId"] != "del-1" || evData["caller"] != "feeder" {
		t.Fatalf("event data: %+v", evData)
	}

	// Same caller + same deliveryId + same content: deduplicated, returns original tasks, no second event.
	res2, err := invokeService(a, TasksService, "feeder", "submit", "op-2", params)
	if err != nil {
		t.Fatalf("duplicate submit: %v", err)
	}
	add2 := res2.(engine.AddResult)
	if !add2.Deduplicated || len(add2.Tasks) != 2 || add2.Tasks[0].ID != add1.Tasks[0].ID || add2.Tasks[1].ID != add1.Tasks[1].ID {
		t.Fatalf("duplicate submit mismatch: %+v", add2)
	}
	if len(published) != 1 {
		t.Fatalf("duplicate submit emitted another event: %+v", published)
	}

	// Same caller + same deliveryId + different content: conflict error.
	conflictParams := map[string]any{
		"iteration":  "i1",
		"deliveryId": "del-1",
		"tasks":      []map[string]any{{"title": "Different title"}},
	}
	_, err = invokeService(a, TasksService, "feeder", "submit", "op-3", conflictParams)
	var rpcErr *sdk.RPCError
	var errData struct{ Reason, Code string }
	if !errors.As(err, &rpcErr) || rpcErr.Code != sdk.ErrCodeInvalidParams || json.Unmarshal(rpcErr.Data, &errData) != nil || errData.Reason != engine.RefusedConflict {
		t.Fatalf("expected conflict refusal, got: %v", err)
	}

	// Different caller + same deliveryId: independent namespace, succeeds.
	res3, err := invokeService(a, TasksService, "other-feeder", "submit", "op-4", conflictParams)
	if err != nil {
		t.Fatalf("other caller same deliveryId: %v", err)
	}
	if add3 := res3.(engine.AddResult); len(add3.Tasks) != 1 || add3.Tasks[0].Source.ID != "other-feeder" {
		t.Fatalf("other caller result: %+v", add3)
	}

	// Collaboration off / observe must reject submit; authorize allows observe and rejects off/missing.
	ctx := context.Background()
	for _, level := range []string{engine.CollabObserve, engine.CollabOff} {
		if err := st.Tx(ctx, func(tx *store.Tx) error {
			it, _ := tx.Iteration(ctx, "i1")
			it.Config.Collab = level
			return tx.UpdateIteration(ctx, "i1", store.IterationUpdate{Config: &it.Config})
		}); err != nil {
			t.Fatal(err)
		}
		_, err := invokeService(a, TasksService, "feeder", "submit", "op-5", map[string]any{
			"iteration": "i1", "deliveryId": "del-" + level, "tasks": []map[string]any{{"title": "blocked"}},
		})
		if rpcCode(err) != sdk.ErrCodePermissionDenied {
			t.Fatalf("collab=%s should deny submit, got: %v", level, err)
		}
		authRaw, err := a.serviceAuthorize(ctx, raw(map[string]any{
			"service": TasksService, "event": EventTaskSubmitted, "object": "i1",
			"context": map[string]any{"caller": "feeder", "chain": []string{"feeder"}, "deadlineMs": 5000, "callToken": "tok"},
		}))
		if err != nil {
			t.Fatalf("authorize collab=%s: %v", level, err)
		}
		wantAllow := level == engine.CollabObserve
		if authRaw.(map[string]any)["allow"] != wantAllow {
			t.Fatalf("authorize collab=%s: got %+v, want allow=%v", level, authRaw, wantAllow)
		}
	}
}

func TestTasksSubmitRespectsPlanReviewFirstAndEach(t *testing.T) {
	a, st := newApp(t)
	ctx := context.Background()
	// Create two fresh empty iterations: one with planReview=first, one with planReview=each.
	if err := st.Tx(ctx, func(tx *store.Tx) error {
		for _, tc := range []struct{ id, pr string }{{"ifirst", "first"}, {"ieach", "each"}} {
			cfg := store.Config{Title: tc.id, Workspace: engine.WorkspaceWorktree, Collab: engine.CollabAssist, PlanReview: tc.pr, Stop: "list"}
			if _, _, err := tx.InsertIteration(ctx, store.Iteration{ID: tc.id, CreateKey: "ck-" + tc.id, State: store.StatePaused, Config: cfg}); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}

	// Under planReview=first with no approved tasks yet, plugin-submitted tasks wait for approval.
	rFirst, err := invokeService(a, TasksService, "feeder", "submit", "", map[string]any{
		"iteration": "ifirst", "deliveryId": "f1", "tasks": []map[string]any{{"title": "first batch"}},
	})
	if err != nil || rFirst.(engine.AddResult).Tasks[0].Approved {
		t.Fatalf("planReview=first initial batch must wait for approval: %+v %v", rFirst, err)
	}
	// Once a task is approved, subsequent submissions under planReview=first are approved automatically.
	yes := true
	if err := st.Tx(ctx, func(tx *store.Tx) error {
		return tx.UpdateTask(ctx, "ifirst", rFirst.(engine.AddResult).Tasks[0].ID, store.TaskUpdate{Approved: &yes})
	}); err != nil {
		t.Fatal(err)
	}
	rFirst2, err := invokeService(a, TasksService, "feeder", "submit", "", map[string]any{
		"iteration": "ifirst", "deliveryId": "f2", "tasks": []map[string]any{{"title": "second batch"}},
	})
	if err != nil || !rFirst2.(engine.AddResult).Tasks[0].Approved {
		t.Fatalf("planReview=first after approval should be approved: %+v %v", rFirst2, err)
	}

	// Under planReview=each, submitted tasks wait for approval even after an approved task exists.
	if err := st.Tx(ctx, func(tx *store.Tx) error {
		_, err := tx.AddTasks(ctx, "ieach", []store.NewTask{{SourceKey: "human:1", Spec: store.TaskSpec{Title: "seed"}, Approved: true}})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	rEach, err := invokeService(a, TasksService, "feeder", "submit", "", map[string]any{
		"iteration": "ieach", "deliveryId": "e1", "tasks": []map[string]any{{"title": "each batch"}},
	})
	if err != nil || rEach.(engine.AddResult).Tasks[0].Approved {
		t.Fatalf("planReview=each must wait for approval: %+v %v", rEach, err)
	}
}
