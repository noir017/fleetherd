package app

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	_ "modernc.org/sqlite"

	sdk "github.com/noir017/fleetherd/sdk/go"
	"github.com/noir017/fleetherd/sdk/go/memory"

	"github.com/noir017/fleetherd/plugins/iteration/internal/engine"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

const executorTopic = "web#main#exec"

// newApp has one paused iteration whose task t1 has output version 1, made in executorTopic; paused, so nothing
// asks the gateway.
func newApp(t *testing.T) (*App, *store.Store) {
	t.Helper()
	dir := t.TempDir()
	st, err := store.Open(dir, func() int64 { return time.Now().UnixMilli() })
	if err != nil {
		t.Fatal(err)
	}
	mem, err := memory.Open(context.Background(), dir)
	if err != nil {
		t.Fatal(err)
	}
	eng := engine.New(engine.Options{Store: st, Memory: mem})
	a := New(io.Discard)
	a.st, a.mem, a.eng = st, mem, eng
	close(a.ready)
	t.Cleanup(func() { eng.Stop(); _ = st.Close(); _ = mem.Close() })
	ctx := context.Background()
	err = st.Tx(ctx, func(tx *store.Tx) error {
		cfg := store.Config{Title: "demo", Workspace: engine.WorkspaceWorktree, PlanReview: "first", Stop: "list"}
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

func TestTheSupervisionServiceRecordsPluginActorAndRejectsUnauthenticated(t *testing.T) {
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
	if _, err := invoke(a, "super", "progress.get", "", map[string]any{"iteration": "i1"}); err != nil {
		t.Fatalf("a plugin reads: %v", err)
	}
	if _, err := invoke(a, "super", "task.add", "op3", map[string]any{"iteration": "i1", "text": "x"}); err != nil {
		t.Fatalf("a plugin adds: %v", err)
	}
	// Missing caller or callToken is refused before entering the engine.
	if _, err := a.serviceInvoke(context.Background(), raw(map[string]any{
		"service": SupervisionService, "action": "progress.get", "params": map[string]any{"iteration": "i1"},
		"context": map[string]any{"caller": "", "chain": []string{}, "deadlineMs": 5000, "callToken": "tok"},
	})); err == nil {
		t.Fatal("empty caller should be refused")
	}
	if _, err := a.serviceInvoke(context.Background(), raw(map[string]any{
		"service": SupervisionService, "action": "progress.get", "params": map[string]any{"iteration": "i1"},
		"context": map[string]any{"caller": "super", "chain": []string{"super"}, "deadlineMs": 5000, "callToken": ""},
	})); err == nil {
		t.Fatal("missing callToken should be refused")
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

// Any gateway-authenticated plugin can accept versions and read settings through the supervision service.
func TestAuthenticatedPluginAcceptsAndReadsSettingsThroughTheService(t *testing.T) {
	a, st := newApp(t)
	if _, err := invoke(a, "super", "task.accept", "acc1", map[string]any{"iteration": "i1", "task": "t1", "outputRev": 1, "anyway": true}); err != nil {
		t.Fatalf("authenticated plugin could not take a version in: %v", err)
	}
	if out, _ := st.Output(context.Background(), "i1", "t1", 1); out.Acceptance == nil || out.Acceptance.By.Kind != "plugin" || out.Acceptance.By.ID != "super" {
		t.Fatalf("acceptance actor not recorded: %+v", out.Acceptance)
	}
	res, err := invoke(a, "super", "iteration.settings", "", map[string]any{"iteration": "i1"})
	if err != nil {
		t.Fatalf("authenticated plugin could not read the settings: %v", err)
	}
	if _, hasCollab := res.(engine.SettingsResult).Config["collab"]; hasCollab {
		t.Fatalf("settings config should not include collab: %+v", res.(engine.SettingsResult).Config)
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
		Acceptance: "pick", PlanReview: "first"}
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

func TestAuthenticatedPluginCanTerminateIteration(t *testing.T) {
	a, st := newApp(t)
	ctx := context.Background()
	if _, err := invoke(a, "super", "iteration.terminate", "op2", map[string]any{"iteration": "i1"}); err != nil {
		t.Fatalf("authenticated plugin could not end it: %v", err)
	}
	if it, _ := st.Iteration(ctx, "i1"); it.State != store.StateTerminated {
		t.Fatal(it.State)
	}
}

// What a manage action says it takes names every field its tool takes, so plugin-actions does not fall behind the tools.
func TestManageActionsSayEveryFieldTheirToolTakes(t *testing.T) {
	raw, err := os.ReadFile("../../fleetherd-gateway-plugin.json")
	if err != nil {
		t.Fatal(err)
	}
	var m struct {
		Contributes struct {
			SessionActions []struct{ ID, Params string } `json:"sessionActions"`
			Tools          []struct {
				Action      string
				InputSchema struct {
					Properties map[string]json.RawMessage
				} `json:"inputSchema"`
			}
		}
	}
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	params := map[string]string{}
	for _, a := range m.Contributes.SessionActions {
		if strings.HasPrefix(a.ID, "manage.") {
			if a.Params == "" {
				t.Errorf("%s says nothing of what it takes", a.ID)
			}
			params[a.ID] = a.Params
		}
	}
	word := regexp.MustCompile(`[A-Za-z]+`)
	for _, tool := range m.Contributes.Tools {
		id := "manage." + strings.TrimPrefix(tool.Action, "tool.")
		said := map[string]bool{}
		for _, w := range word.FindAllString(params[id], -1) {
			said[w] = true
		}
		for field := range tool.InputSchema.Properties {
			if name := strings.TrimSuffix(field, "Json"); !said[name] {
				t.Errorf("%s does not say it takes %s, which %s takes", id, name, tool.Action)
			}
		}
	}
}

func TestEditTaskThroughAllEntrances(t *testing.T) {
	a, st := newApp(t)
	ctx := context.Background()

	// 1. Agent via manage.task.edit
	out1, err := session(a, "web#main#other", "manage.task.edit", map[string]any{
		"iteration": "i1", "task": "t1", "body": "agent body", "criteria": "agent criteria",
	})
	if err != nil {
		t.Fatalf("manage.task.edit: %v", err)
	}
	r1 := out1.(engine.EditTaskResult)
	if r1.Spec.Body != "agent body" || r1.Spec.Criteria != "agent criteria" || r1.SpecRev != 2 {
		t.Fatalf("manage.task.edit result: %+v", r1)
	}

	// 2. Bound session via tool.task.edit (iteration omitted, bound from session)
	out2, err := session(a, executorTopic, "tool.task.edit", map[string]any{
		"task": "t1", "body": "", "expectedRevision": r1.Revision,
	})
	if err != nil {
		t.Fatalf("tool.task.edit: %v", err)
	}
	r2 := out2.(engine.EditTaskResult)
	if r2.Spec.Body != "" || r2.Spec.Criteria != "agent criteria" || r2.SpecRev != 3 {
		t.Fatalf("tool.task.edit result: %+v", r2)
	}

	// 3. Stale expectedRevision via viewCall
	_, err = a.viewCallRaw(ctx, raw(map[string]any{
		"instance": "x", "view": ViewPage, "method": "ui.iteration.task.edit",
		"params":  map[string]any{"iteration": "i1", "task": "t1", "criteria": "stale", "expectedRevision": r1.Revision},
		"context": map[string]any{"operator": "owner", "actor": "operator", "view": ViewPage},
	}))
	var rpcErr *sdk.RPCError
	var errData struct{ Reason, Code string }
	if !errors.As(err, &rpcErr) || rpcErr.Code != sdk.ErrCodeInvalidParams || json.Unmarshal(rpcErr.Data, &errData) != nil || errData.Reason != engine.RefusedStale {
		t.Fatalf("expected stale refusal, got: %v", err)
	}

	// 4. Human via ui.iteration.task.edit with fresh expectedRevision
	out3, err := a.viewCallRaw(ctx, raw(map[string]any{
		"instance": "x", "view": ViewPage, "method": "ui.iteration.task.edit",
		"params":  map[string]any{"iteration": "i1", "task": "t1", "criteria": "human criteria", "expectedRevision": r2.Revision},
		"context": map[string]any{"operator": "owner", "actor": "operator", "view": ViewPage},
	}))
	if err != nil {
		t.Fatalf("ui.iteration.task.edit: %v", err)
	}
	r3 := out3.(engine.EditTaskResult)
	if r3.Spec.Body != "" || r3.Spec.Criteria != "human criteria" {
		t.Fatalf("ui.iteration.task.edit result: %+v", r3)
	}

	// 5. Supervision service: authenticated plugin edits directly.
	out4, err := invoke(a, "super", "task.edit", "op-edit-2", map[string]any{
		"iteration": "i1", "task": "t1", "body": "plugin body", "expectedRevision": r3.Revision,
	})
	if err != nil || out4.(engine.EditTaskResult).Spec.Body != "plugin body" {
		t.Fatalf("plugin task.edit: %+v %v", out4, err)
	}

	// 6. Per-task agent/model/method overrides via add + edit (agent & human viewCall) and clearing back to defaults.
	if err := st.Tx(ctx, func(tx *store.Tx) error {
		it, _ := tx.Iteration(ctx, "i1")
		it.Config.Workers = []store.Candidate{{Agent: "cc", Model: "m-cc"}, {Agent: "cx", Model: "m-cx"}}
		it.Config.Method = "iter-default-method"
		return tx.UpdateIteration(ctx, "i1", store.IterationUpdate{Config: &it.Config})
	}); err != nil {
		t.Fatal(err)
	}
	addOut, err := session(a, "web#main#other", "manage.tasks.add", map[string]any{
		"iteration": "i1",
		"tasks":     []map[string]any{{"title": "override task", "agent": "cx", "model": "m-override", "method": "task-method"}},
	})
	if err != nil {
		t.Fatalf("manage.tasks.add override: %v", err)
	}
	addedRes := addOut.(engine.AddResult)
	if len(addedRes.Tasks) != 1 || addedRes.Tasks[0].EffectiveAgent != "cx" || addedRes.Tasks[0].EffectiveModel != "m-override" || addedRes.Tasks[0].EffectiveMethod != "task-method" {
		t.Fatalf("added override task row: %+v", addedRes.Tasks)
	}
	tid := addedRes.Tasks[0].ID
	clearOut, err := a.viewCallRaw(ctx, raw(map[string]any{
		"instance": "x", "view": ViewPage, "method": "ui.iteration.task.edit",
		"params":  map[string]any{"iteration": "i1", "task": tid, "agent": "", "model": "", "method": ""},
		"context": map[string]any{"operator": "owner", "actor": "operator", "view": ViewPage},
	}))
	if err != nil {
		t.Fatalf("ui.iteration.task.edit clear overrides: %v", err)
	}
	cleared := clearOut.(engine.EditTaskResult)
	if cleared.Spec.Agent != "" || cleared.Spec.Model != "" || cleared.Spec.Method != "" ||
		len(cleared.Tasks) != 1 || cleared.Tasks[0].EffectiveAgent != "cc" || cleared.Tasks[0].EffectiveModel != "m-cc" || cleared.Tasks[0].EffectiveMethod != "iter-default-method" {
		t.Fatalf("cleared overrides result: %+v", cleared)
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
	// Manager retrospective and stuck-wake fields round-trip cleanly through settings merge.
	in2, err := decodeForm(mergeForm(cur, map[string]json.RawMessage{
		"manager": raw(map[string]any{"agent": "boss", "instructions": "retro", "wakeEveryMinutes": 360, "reviewEveryTasks": 10, "wakeOnStuck": false}),
	}))
	if err != nil || in2.Manager == nil || in2.Manager.WakeEveryMinutes != 360 || in2.Manager.ReviewEveryTasks != 10 || in2.Manager.WakesOnStuck() {
		t.Fatalf("merged manager settings %+v %v", in2.Manager, err)
	}
}

func TestTasksSubmitDeliveryDedupConflictAuthAndEvents(t *testing.T) {
	a, _ := newApp(t)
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

	// Event subscription authorization allows existing iterations.
	ctx := context.Background()
	authRaw, err := a.serviceAuthorize(ctx, raw(map[string]any{
		"service": TasksService, "event": EventTaskSubmitted, "object": "i1",
		"context": map[string]any{"caller": "feeder", "chain": []string{"feeder"}, "deadlineMs": 5000, "callToken": "tok"},
	}))
	if err != nil {
		t.Fatalf("authorize: %v", err)
	}
	if authRaw.(map[string]any)["allow"] != true {
		t.Fatalf("authorize: got %+v, want allow=true", authRaw)
	}
	// Missing iteration is still refused by submit and authorize.
	if _, err := invokeService(a, TasksService, "feeder", "submit", "op-missing", map[string]any{
		"iteration": "no-such-iter", "deliveryId": "del-missing", "tasks": []map[string]any{{"title": "nope"}},
	}); rpcCode(err) != sdk.ErrCodePermissionDenied {
		t.Fatalf("missing iteration should deny submit, got: %v", err)
	}
	if authMissing, err := a.serviceAuthorize(ctx, raw(map[string]any{
		"service": TasksService, "event": EventTaskSubmitted, "object": "no-such-iter",
		"context": map[string]any{"caller": "feeder", "chain": []string{"feeder"}, "deadlineMs": 5000, "callToken": "tok"},
	})); err != nil || authMissing.(map[string]any)["allow"] != false {
		t.Fatalf("authorize missing iteration: got %+v %v, want allow=false", authMissing, err)
	}
}

func TestTasksSubmitMatchesAgentPlanReview(t *testing.T) {
	a, st := newApp(t)
	ctx := context.Background()
	agentAdd := func(iid, title string) engine.AddResult {
		t.Helper()
		out, err := a.sessionCall(ctx, raw(map[string]any{
			"action": "manage.tasks.add",
			"params": map[string]any{"iteration": iid, "tasks": []map[string]any{{"title": title}}},
			"context": map[string]any{
				"platform":     "web",
				"conversation": "web#main#agent1",
				"agent":        "other",
				"callToken":    "tok",
			},
		}))
		if err != nil {
			t.Fatalf("agent add (%s): %v", iid, err)
		}
		return out.(engine.AddResult)
	}
	pluginAdd := func(iid, deliveryID, title string) engine.AddResult {
		t.Helper()
		out, err := invokeService(a, TasksService, "feeder", "submit", "", map[string]any{
			"iteration": iid, "deliveryId": deliveryID, "tasks": []map[string]any{{"title": title}},
		})
		if err != nil {
			t.Fatalf("plugin submit (%s): %v", iid, err)
		}
		return out.(engine.AddResult)
	}

	for _, tc := range []struct {
		mode         string
		wantApproved bool
	}{
		{"auto", true},
		{"first", true},
		{"each", false},
	} {
		agentIID := "i-agent-" + tc.mode
		pluginIID := "i-plugin-" + tc.mode
		if err := st.Tx(ctx, func(tx *store.Tx) error {
			for _, id := range []string{agentIID, pluginIID} {
				cfg := store.Config{Title: id, Workspace: engine.WorkspaceWorktree, PlanReview: tc.mode, Stop: "list"}
				if _, _, err := tx.InsertIteration(ctx, store.Iteration{ID: id, CreateKey: "ck-" + id, State: store.StatePaused, Config: cfg}); err != nil {
					return err
				}
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}

		// 1. Empty-list initial batch: agent and plugin must produce identical approval state.
		a1 := agentAdd(agentIID, "initial")
		p1 := pluginAdd(pluginIID, "init-"+tc.mode, "initial")
		if a1.Tasks[0].Approved != tc.wantApproved || p1.Tasks[0].Approved != a1.Tasks[0].Approved {
			t.Fatalf("mode=%s empty initial batch: agent=%v plugin=%v want=%v",
				tc.mode, a1.Tasks[0].Approved, p1.Tasks[0].Approved, tc.wantApproved)
		}

		// Ensure an approved task exists before testing subsequent additions.
		yes := true
		if err := st.Tx(ctx, func(tx *store.Tx) error {
			if err := tx.UpdateTask(ctx, agentIID, a1.Tasks[0].ID, store.TaskUpdate{Approved: &yes}); err != nil {
				return err
			}
			return tx.UpdateTask(ctx, pluginIID, p1.Tasks[0].ID, store.TaskUpdate{Approved: &yes})
		}); err != nil {
			t.Fatal(err)
		}

		// 2. Subsequent addition: agent and plugin must still produce identical approval state.
		a2 := agentAdd(agentIID, "followup")
		p2 := pluginAdd(pluginIID, "follow-"+tc.mode, "followup")
		if a2.Tasks[0].Approved != tc.wantApproved || p2.Tasks[0].Approved != a2.Tasks[0].Approved {
			t.Fatalf("mode=%s subsequent add: agent=%v plugin=%v want=%v",
				tc.mode, a2.Tasks[0].Approved, p2.Tasks[0].Approved, tc.wantApproved)
		}
	}
}

func TestCommandsCheckSettingsFromPageAndAgent(t *testing.T) {
	m, err := formFields(raw(map[string]any{"title": "t", "commandsJson": `{"check":["go test ./...","  ","npm run lint"]}`}))
	if err != nil {
		t.Fatal(err)
	}
	in, err := decodeForm(m)
	if err != nil || in.Commands == nil || len(in.Commands.Check) != 3 {
		t.Fatalf("decoded commands: %+v %v", in.Commands, err)
	}
	cfg := store.Config{Workspace: engine.WorkspaceWorktree}
	normalizeCommands(&cfg, in.Commands)
	if len(cfg.Commands.Check) != 2 || cfg.Commands.Check[0] != "go test ./..." || cfg.Commands.Check[1] != "npm run lint" {
		t.Fatalf("normalized commands: %+v", cfg.Commands)
	}
	dirCfg := store.Config{Workspace: engine.WorkspaceDir}
	normalizeCommands(&dirCfg, in.Commands)
	if len(dirCfg.Commands.Check) != 0 {
		t.Fatalf("dir mode must ignore check commands: %+v", dirCfg.Commands)
	}
	if pageOps["ui.iteration.settings"] != "settings" {
		t.Fatalf("ui.iteration.settings not mapped in pageOps")
	}
}

func TestPlanAdjustmentsThroughAllEntrances(t *testing.T) {
	a, st := newApp(t)
	ctx := context.Background()
	// Add two more queued tasks t2, t3 in i1.
	if err := st.Tx(ctx, func(tx *store.Tx) error {
		_, err := tx.AddTasks(ctx, "i1", []store.NewTask{
			{SourceKey: "s2", Spec: store.TaskSpec{Title: "second"}, Approved: true},
			{SourceKey: "s3", Spec: store.TaskSpec{Title: "third"}, Approved: true},
		})
		return err
	}); err != nil {
		t.Fatal(err)
	}

	// 1. Bound tool edit_task with needsJson & priority.
	out1, err := session(a, executorTopic, "tool.task.edit", map[string]any{
		"task": "t3", "needsJson": `["t2"]`, "priority": 7, "expectedRevision": 1,
	})
	if err != nil {
		t.Fatalf("tool.task.edit needsJson: %v", err)
	}
	r1 := out1.(engine.EditTaskResult)
	if len(r1.Needs) != 1 || r1.Needs[0] != "t2" || r1.Priority != 7 {
		t.Fatalf("tool.task.edit result: %+v", r1)
	}
	// Bad needsJson is refused cleanly.
	if _, err := session(a, executorTopic, "tool.task.edit", map[string]any{
		"task": "t3", "needsJson": "not-json",
	}); rpcCode(err) != sdk.ErrCodeInvalidParams {
		t.Fatalf("bad needsJson should fail with InvalidParams, got: %v", err)
	}

	// 2. Agent manage.task.move reorders t3 before t2.
	mvOut, err := session(a, "web#main#other", "manage.task.move", map[string]any{
		"iteration": "i1", "task": "t3", "before": "t2", "expectedRevision": r1.Revision,
	})
	if err != nil {
		t.Fatalf("manage.task.move: %v", err)
	}
	mv := mvOut.(engine.MoveTaskResult)
	if mv.Task != "t3" || mv.Revision != r1.Revision+1 {
		t.Fatalf("manage.task.move result: %+v", mv)
	}

	// 3. Human ui.iteration.task.move moves t3 to end.
	mv2Out, err := a.viewCallRaw(ctx, raw(map[string]any{
		"instance": "x", "view": ViewPage, "method": "ui.iteration.task.move",
		"params":  map[string]any{"iteration": "i1", "task": "t3", "before": "", "expectedRevision": mv.Revision},
		"context": map[string]any{"operator": "owner", "actor": "operator", "view": ViewPage},
	}))
	if err != nil {
		t.Fatalf("ui.iteration.task.move: %v", err)
	}
	mv2 := mv2Out.(engine.MoveTaskResult)

	// 4. Supervision service: authenticated plugin moves task directly.
	if _, err := invoke(a, "super", "task.move", "op-mv-2", map[string]any{
		"iteration": "i1", "task": "t3", "before": "t2", "expectedRevision": mv2.Revision,
	}); err != nil {
		t.Fatalf("plugin task.move: %v", err)
	}

	// 5. Human ui.iteration.task.cancel cancels t2 and reports downstream t3.
	canOut, err := a.viewCallRaw(ctx, raw(map[string]any{
		"instance": "x", "view": ViewPage, "method": "ui.iteration.task.cancel",
		"params":  map[string]any{"iteration": "i1", "task": "t2", "reason": "dropped", "expectedRevision": 1},
		"context": map[string]any{"operator": "owner", "actor": "operator", "view": ViewPage},
	}))
	if err != nil {
		t.Fatalf("ui.iteration.task.cancel: %v", err)
	}
	can := canOut.(engine.CancelTaskResult)
	if can.Phase != store.PhaseCancelled || len(can.Downstream) != 1 || can.Downstream[0] != "t3" {
		t.Fatalf("ui.iteration.task.cancel result: %+v", can)
	}
}

func TestPersistentMainTopicBindingAndSettingsExpectedRevision(t *testing.T) {
	a, st := newApp(t)
	ctx := context.Background()
	const mainTopic = "web#main#persistent"
	if err := st.SetMainTopicID(ctx, "i1", mainTopic); err != nil {
		t.Fatal(err)
	}

	// Bound main topic can call tool.view without naming iteration.
	out, err := session(a, mainTopic, "tool.view", map[string]any{})
	if err != nil {
		t.Fatalf("tool.view from main topic: %v", err)
	}
	board := out.(engine.Board)
	if board.Iteration.ID != "i1" || board.Iteration.MainTopicID != mainTopic {
		t.Fatalf("unexpected board from main topic: %+v", board.Iteration)
	}

	// Settings read from main topic returns current revision.
	it, _ := st.Iteration(ctx, "i1")
	// Stale expectedRevision is refused before touching config.
	_, err = session(a, mainTopic, "tool.settings", map[string]any{
		"expectedRevision": it.Revision + 99,
		"direction":        "should fail",
	})
	if rpcCode(err) != sdk.ErrCodeInvalidParams || !strings.Contains(err.Error(), "changed since revision") {
		t.Fatalf("expected stale revision refusal, got: %v", err)
	}
	after, _ := st.Iteration(ctx, "i1")
	if after.Config.Direction != "" {
		t.Fatalf("stale settings call mutated direction: %q", after.Config.Direction)
	}
}

func TestMemoryAndRequirementsAcrossEntrances(t *testing.T) {
	a, _ := newApp(t)
	ctx := context.Background()

	// 1. Page puts a memory note.
	putOut, err := a.viewCallRaw(ctx, raw(map[string]any{
		"instance": "x", "view": ViewPage, "method": "ui.iteration.memory.put",
		"params": map[string]any{
			"iteration": "i1", "key": "env-rule", "title": "Env rule", "category": "experience",
			"tags": []string{"build"}, "content": "Always run --check first", "pinned": true,
			"sourceNote": "Recorded from page",
		},
		"context": map[string]any{"operator": "owner", "actor": "operator", "view": ViewPage},
	}))
	if err != nil {
		t.Fatalf("ui.iteration.memory.put: %v", err)
	}
	put := putOut.(engine.MemoryPutResult)
	if !put.Created || put.Note.Version != 1 || put.Note.Source.Note != "Recorded from page" {
		t.Fatalf("unexpected put: %+v", put)
	}

	// 2. Agent updates via bound tool (using tagsJson) and reads via manage.requirements.
	updOut, err := a.sessionCall(ctx, raw(map[string]any{
		"action": "tool.memory.put",
		"params": map[string]any{
			"key": "env-rule", "title": "Env rule", "category": "experience",
			"tagsJson": `["build","ci"]`, "content": "Always run --check and --native",
			"sourceKind": "task", "sourceRef": "t1", "sourceNote": "Verified by executor",
			"expectedVersion": 1,
		},
		"context": map[string]any{"platform": "web", "conversation": executorTopic, "agent": "worker"},
	}))
	if err != nil {
		t.Fatalf("tool.memory.put: %v", err)
	}
	upd := updOut.(engine.MemoryPutResult)
	if upd.Note.Version != 2 || len(upd.Note.Tags) != 2 {
		t.Fatalf("unexpected tool.memory.put: %+v", upd)
	}

	reqOut, err := a.sessionCall(ctx, raw(map[string]any{
		"action":  "manage.requirements",
		"params":  map[string]any{"iteration": "i1", "tagsJson": `["ci"]`},
		"context": map[string]any{"platform": "web", "conversation": "web#main#other", "agent": "helper"},
	}))
	if err != nil {
		t.Fatalf("manage.requirements: %v", err)
	}
	req := reqOut.(engine.RequirementsView)
	if req.Iteration != "i1" || len(req.Tasks) != 1 || len(req.Outcomes) != 1 || req.Memory == nil || len(req.Memory.Notes) != 1 {
		t.Fatalf("unexpected manage.requirements: %+v", req)
	}

	// 3. Supervision service: authenticated plugin can read and write memory/requirements.
	if _, err := invoke(a, "super", "memory.list", "op-ml-1", map[string]any{"iteration": "i1"}); err != nil {
		t.Fatalf("plugin memory.list: %v", err)
	}
	if _, err := invoke(a, "super", "iteration.requirements", "op-rq-1", map[string]any{"iteration": "i1"}); err != nil {
		t.Fatalf("plugin iteration.requirements: %v", err)
	}
	putPlugin, err := invoke(a, "super", "memory.put", "op-mp-1", map[string]any{"iteration": "i1", "key": "k2", "content": "from plugin"})
	if err != nil {
		t.Fatalf("plugin memory.put: %v", err)
	}
	if note := putPlugin.(engine.MemoryPutResult).Note; note.Source.Kind != "plugin" || note.Source.Ref != "super" {
		t.Fatalf("plugin memory source not recorded: %+v", note.Source)
	}
}

func TestSettingsExpectedRevisionAndPageRoundTrip(t *testing.T) {
	a, st := newApp(t)
	ctx := context.Background()
	a.listAgents = func(context.Context) ([]agentOption, error) {
		return []agentOption{
			{AgentID: "worker", Host: "local", Availability: "online"},
			{AgentID: "reviewer", Host: "local", Availability: "online"},
		}, nil
	}
	if err := st.Tx(ctx, func(tx *store.Tx) error {
		it, err := tx.Iteration(ctx, "i1")
		if err != nil {
			return err
		}
		it.Config.Workspace = engine.WorkspaceDir
		it.Config.Host = "local"
		it.Config.Root = t.TempDir()
		it.Config.Workers = []store.Candidate{{Agent: "worker", Host: "local"}}
		it.Config.Verification = "none"
		it.Config.Acceptance = "auto"
		it.Config.Concurrency = 1
		return tx.UpdateIteration(ctx, "i1", store.IterationUpdate{Config: &it.Config})
	}); err != nil {
		t.Fatal(err)
	}

	// 1. Read current settings via ui.iteration.settings.
	readOut, err := a.viewCallRaw(ctx, raw(map[string]any{
		"instance": "x", "view": ViewPage, "method": "ui.iteration.settings",
		"params":  map[string]any{"iteration": "i1"},
		"context": map[string]any{"operator": "owner", "actor": "operator", "view": ViewPage},
	}))
	if err != nil {
		t.Fatalf("read settings: %v", err)
	}
	got := readOut.(engine.SettingsResult)
	if !got.OK || got.Revision < 1 {
		t.Fatalf("unexpected initial settings: %+v", got)
	}
	rev1 := got.Revision

	// 2. Save with matching expectedRevision succeeds and bumps revision.
	updOut, err := a.viewCallRaw(ctx, raw(map[string]any{
		"instance": "x", "view": ViewPage, "method": "ui.iteration.settings",
		"params": map[string]any{
			"iteration": "i1", "expectedRevision": rev1,
			"title": "Renamed", "direction": "New goal", "reworkLimit": 7, "verification": "none",
		},
		"context": map[string]any{"operator": "owner", "actor": "operator", "view": ViewPage, "approvalToken": "approval-token-0123456789"},
	}))
	if err != nil {
		t.Fatalf("update settings: %v", err)
	}
	upd := updOut.(engine.SettingsResult)
	if !upd.OK || upd.Revision != rev1+1 || upd.Config["title"] != "Renamed" || upd.Config["direction"] != "New goal" {
		t.Fatalf("unexpected updated settings: %+v", upd)
	}

	// 3. Stale expectedRevision is refused without modifying settings.
	if _, err := a.viewCallRaw(ctx, raw(map[string]any{
		"instance": "x", "view": ViewPage, "method": "ui.iteration.settings",
		"params": map[string]any{
			"iteration": "i1", "expectedRevision": rev1, "title": "Stale overwrite",
		},
		"context": map[string]any{"operator": "owner", "actor": "operator", "view": ViewPage},
	})); err == nil {
		t.Fatal("expected stale revision refusal")
	} else if !strings.Contains(err.Error(), "changed since revision") {
		t.Fatalf("unexpected error: %v", err)
	}

	// 4. Agent manage.settings reads the exact same saved settings.
	agentOut, err := session(a, "web#main#other", "manage.settings", map[string]any{"iteration": "i1"})
	if err != nil {
		t.Fatalf("manage.settings read: %v", err)
	}
	agentRes := agentOut.(engine.SettingsResult)
	if agentRes.Revision != upd.Revision || agentRes.Config["title"] != "Renamed" || agentRes.Config["direction"] != "New goal" || agentRes.Config["verification"] != "none" {
		t.Fatalf("manage.settings mismatch: %+v", agentRes)
	}
}

func TestGoalAndExploreConfigAndCompleteOp(t *testing.T) {
	// 1. Create form validation for stop values.
	baseCfg := store.Config{
		Title: "Goal run", Workspace: engine.WorkspaceDir, Host: "local", Root: "/r",
		Workers: []store.Candidate{{Agent: "worker"}}, Stop: engine.StopGoal,
		Concurrency: 1, Verification: "none", Acceptance: "auto",
		PlanReview: "auto", ReworkLimit: 3,
		Direction: "Deliver feature X", GoalCriteria: "All tests green", Constraints: "No breaking changes",
	}
	if got := formIssues(&baseCfg); len(got) != 0 {
		t.Fatalf("valid goal form should have no issues, got %+v", got)
	}
	exploreCfg := baseCfg
	exploreCfg.Stop = engine.StopExplore
	if got := formIssues(&exploreCfg); len(got) != 0 {
		t.Fatalf("valid explore form should have no issues, got %+v", got)
	}
	badStop := baseCfg
	badStop.Stop = "bogus"
	if got := formIssues(&badStop); len(got) == 0 || got[0].Code != "bad_choice" {
		t.Fatalf("invalid stop mode should report bad_choice, got %+v", got)
	}

	// 2. App-level complete operation across session/tool/service/page entrances.
	a, st := newApp(t)
	ctx := context.Background()
	if err := st.Tx(ctx, func(tx *store.Tx) error {
		it, _ := tx.Iteration(ctx, "i1")
		it.Config.Workspace = engine.WorkspaceDir
		it.Config.Stop = engine.StopGoal
		it.Config.Direction = "Ship feature X"
		it.Config.GoalCriteria = "At least one accepted deliverable"
		it.Config.Constraints = "Keep API backwards-compatible"
		return tx.UpdateIteration(ctx, "i1", store.IterationUpdate{State: store.StateRunning, Config: &it.Config})
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := session(a, "web#main#other", "manage.accept", map[string]any{"iteration": "i1", "task": "t1", "outputRev": 1}); err != nil {
		t.Fatalf("manage.accept: %v", err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		tk, err := st.Task(ctx, "i1", "t1")
		if err != nil {
			t.Fatalf("read task t1: %v", err)
		}
		if tk.Phase == store.PhaseDone {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("t1 did not reach done after accept (phase=%s)", tk.Phase)
		}
		time.Sleep(10 * time.Millisecond)
	}

	// Bad evidenceJson is rejected with InvalidParams.
	if _, err := session(a, executorTopic, "tool.complete", map[string]any{
		"basis": "done", "evidenceJson": "not-json",
	}); rpcCode(err) != sdk.ErrCodeInvalidParams {
		t.Fatalf("bad evidenceJson should fail with InvalidParams, got %v", err)
	}

	// Non-human complete without evidence is refused.
	if _, err := session(a, "web#main#other", "manage.complete", map[string]any{
		"iteration": "i1", "basis": "done without evidence",
	}); rpcCode(err) != sdk.ErrCodeInvalidParams {
		t.Fatalf("manage.complete without evidence should fail, got %v", err)
	}

	// Settings and requirements expose stop, goalCriteria, constraints.
	reqOut, err := session(a, "web#main#other", "manage.requirements", map[string]any{"iteration": "i1"})
	if err != nil {
		t.Fatalf("manage.requirements: %v", err)
	}
	req := reqOut.(engine.RequirementsView)
	if req.Direction.Stop != engine.StopGoal || req.Direction.GoalCriteria != "At least one accepted deliverable" || req.Direction.Constraints != "Keep API backwards-compatible" {
		t.Fatalf("unexpected requirements direction: %+v", req.Direction)
	}

	// Complete succeeds with valid evidenceJson via tool.complete.
	compOut, err := session(a, executorTopic, "tool.complete", map[string]any{
		"basis":        "Feature X verified and accepted",
		"evidenceJson": `["t1@v1"]`,
	})
	if err != nil {
		t.Fatalf("tool.complete: %v", err)
	}
	comp := compOut.(engine.IterationChanged)
	if comp.Iteration.State != store.StateCompleted {
		t.Fatalf("unexpected complete result: %+v", comp)
	}
	if pageOps["ui.iteration.complete"] != "complete" {
		t.Fatalf("ui.iteration.complete not mapped in pageOps")
	}
}

func TestLimitsSettingsAndValidation(t *testing.T) {
	a, st := newApp(t)
	ctx := context.Background()
	a.listAgents = func(context.Context) ([]agentOption, error) {
		return []agentOption{
			{AgentID: "worker", Host: "local", Availability: "online"},
		}, nil
	}
	if err := st.Tx(ctx, func(tx *store.Tx) error {
		it, err := tx.Iteration(ctx, "i1")
		if err != nil {
			return err
		}
		it.Config.Workspace = engine.WorkspaceDir
		it.Config.Host = "local"
		it.Config.Root = t.TempDir()
		it.Config.Workers = []store.Candidate{{Agent: "worker", Host: "local"}}
		it.Config.Verification = "none"
		it.Config.Acceptance = "auto"
		it.Config.Concurrency = 1
		return tx.UpdateIteration(ctx, "i1", store.IterationUpdate{Config: &it.Config})
	}); err != nil {
		t.Fatal(err)
	}
	pageCall := func(method string, params map[string]any) (any, error) {
		return a.viewCallRaw(ctx, raw(map[string]any{
			"instance": "x", "view": ViewPage, "method": method, "params": params,
			"context": map[string]any{"operator": "owner", "actor": "operator", "view": ViewPage},
		}))
	}

	// 1. Page UI updates limits and gets back limitsStatus.
	out, err := pageCall("ui.iteration.settings", map[string]any{
		"iteration": "i1",
		"limits": map[string]any{
			"window":          map[string]any{"start": "23:00", "end": "07:00"},
			"maxTasks":        5,
			"dailyTokenLimit": 200000,
			"quotaReservePct": 15,
			"timezone":        "America/New_York",
		},
	})
	if err != nil {
		t.Fatalf("ui.iteration.settings limits: %v", err)
	}
	res := out.(engine.SettingsResult)
	if !res.OK || len(res.Issues) != 0 {
		t.Fatalf("expected ok, got %+v", res)
	}
	if res.LimitsStatus == nil || res.LimitsStatus.Timezone != "America/New_York" {
		t.Fatalf("expected LimitsStatus with America/New_York, got %+v", res.LimitsStatus)
	}

	// 2. Agent manage.settings reads and updates limits; tool.settings accepts limitsJson.
	agentOut, err := session(a, "web#main#other", "manage.settings", map[string]any{"iteration": "i1"})
	if err != nil {
		t.Fatalf("manage.settings read: %v", err)
	}
	agentRes := agentOut.(engine.SettingsResult)
	if agentRes.Config["limits"] == nil || agentRes.LimitsStatus == nil {
		t.Fatalf("expected limits in manage.settings: %+v", agentRes)
	}
	toolOut, err := session(a, executorTopic, "tool.settings", map[string]any{
		"limitsJson": `{"maxTasks":3,"dailyTokenLimit":100000,"timezone":"Asia/Shanghai"}`,
	})
	if err != nil {
		t.Fatalf("tool.settings limitsJson: %v", err)
	}
	toolRes := toolOut.(engine.SettingsResult)
	if !toolRes.OK || toolRes.LimitsStatus == nil || toolRes.LimitsStatus.Timezone != "Asia/Shanghai" {
		t.Fatalf("unexpected tool.settings result: %+v", toolRes)
	}

	// 3. Invalid limits are rejected with structured codes.
	badCases := []struct {
		name   string
		limits map[string]any
		code   string
	}{
		{"bad window", map[string]any{"window": map[string]any{"start": "09:00", "end": "09:00"}}, "bad_limit_window"},
		{"bad timezone", map[string]any{"timezone": "Mars/Phobos"}, "bad_limit_timezone"},
		{"bad quota", map[string]any{"quotaReservePct": 100}, "bad_limit_quota_reserve"},
		{"bad maxTasks", map[string]any{"maxTasks": -1}, "bad_limit_max_tasks"},
		{"bad dailyTokenLimit", map[string]any{"dailyTokenLimit": -5}, "bad_limit_daily_tokens"},
		{"bad deadline", map[string]any{"deadline": -10}, "bad_limit_deadline"},
	}
	for _, tc := range badCases {
		badOut, err := pageCall("ui.iteration.settings", map[string]any{
			"iteration": "i1",
			"limits":    tc.limits,
		})
		if err != nil {
			t.Fatalf("%s: unexpected rpc err: %v", tc.name, err)
		}
		badRes := badOut.(engine.SettingsResult)
		if badRes.OK || len(badRes.Issues) == 0 || badRes.Issues[0].Code != tc.code {
			t.Fatalf("%s: want issue %s, got %+v", tc.name, tc.code, badRes.Issues)
		}
	}

	// 4. Clearing limits with null restores unlimited state.
	clrOut, err := pageCall("ui.iteration.settings", map[string]any{
		"iteration": "i1",
		"limits":    nil,
	})
	if err != nil {
		t.Fatalf("clear limits: %v", err)
	}
	clrRes := clrOut.(engine.SettingsResult)
	if !clrRes.OK || clrRes.Config["limits"] != nil {
		t.Fatalf("expected cleared limits, got %+v", clrRes.Config["limits"])
	}
}

// Legacy iterations storing collab=off/observe/assist/manage in SQLite all behave identically for plugin calls,
// matching regular agent calls, while recording the plugin caller identity and silently ignoring collab params.
func TestLegacyStoredCollabValuesBehaveIdenticallyToAgentCalls(t *testing.T) {
	dir := t.TempDir()
	st, err := store.Open(dir, func() int64 { return time.Now().UnixMilli() })
	if err != nil {
		t.Fatal(err)
	}
	mem, err := memory.Open(context.Background(), dir)
	if err != nil {
		t.Fatal(err)
	}
	eng := engine.New(engine.Options{Store: st, Memory: mem})
	a := New(io.Discard)
	a.st, a.mem, a.eng = st, mem, eng
	close(a.ready)
	t.Cleanup(func() { eng.Stop(); _ = st.Close(); _ = mem.Close() })

	ctx := context.Background()
	rawDB, err := sql.Open("sqlite", filepath.Join(dir, "iteration-v2.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = rawDB.Close() })

	levels := []string{"off", "observe", "assist", "manage"}
	// Create one iteration per legacy collab value plus one baseline for a regular agent call.
	ids := make([]string, 0, len(levels)+1)
	for _, level := range levels {
		ids = append(ids, "i-"+level)
	}
	ids = append(ids, "i-agent")

	if err := st.Tx(ctx, func(tx *store.Tx) error {
		for _, id := range ids {
			cfg := store.Config{Title: id, Workspace: engine.WorkspaceDir, Host: "local", Root: dir, PlanReview: "first", Stop: "list"}
			if _, _, err := tx.InsertIteration(ctx, store.Iteration{ID: id, CreateKey: "ck-" + id, State: store.StatePaused, Config: cfg}); err != nil {
				return err
			}
			if _, err := tx.AddTasks(ctx, id, []store.NewTask{{SourceKey: "s1", Spec: store.TaskSpec{Title: "first"}, Approved: true}}); err != nil {
				return err
			}
			if err := tx.InsertRun(ctx, store.Run{ID: "r-" + id, IID: id, Task: "t1", Role: store.RoleWork, Agent: "fake", TopicKey: "k-" + id, TopicID: "t-" + id,
				State: store.RunCollected, StartedAt: 1, EndedAt: 2}); err != nil {
				return err
			}
			if err := tx.InsertOutput(ctx, store.Output{IID: id, Task: "t1", Rev: 1, RunID: "r-" + id, SpecRev: 1, Body: "output"}); err != nil {
				return err
			}
			if err := tx.UpdateTask(ctx, id, "t1", store.TaskUpdate{Phase: store.PhaseAccept, OutputRev: intp(1)}); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}

	// Inject legacy "collab" JSON fields directly into SQLite config rows.
	for _, level := range levels {
		iid := "i-" + level
		var cfgJSON string
		if err := rawDB.QueryRowContext(ctx, `SELECT config FROM iterations WHERE id = ?`, iid).Scan(&cfgJSON); err != nil {
			t.Fatalf("read raw config %s: %v", iid, err)
		}
		var m map[string]any
		if err := json.Unmarshal([]byte(cfgJSON), &m); err != nil {
			t.Fatal(err)
		}
		m["collab"] = level
		patched, _ := json.Marshal(m)
		if _, err := rawDB.ExecContext(ctx, `UPDATE iterations SET config = ? WHERE id = ?`, string(patched), iid); err != nil {
			t.Fatalf("inject legacy collab=%s: %v", level, err)
		}
	}

	// Run the same sequence of operations via a regular agent on i-agent.
	agentAdded, err := session(a, "web#main#agent", "manage.tasks.add", map[string]any{"iteration": "i-agent", "text": "added"})
	if err != nil {
		t.Fatalf("agent manage.tasks.add: %v", err)
	}
	agentEdited, err := session(a, "web#main#agent", "manage.task.edit", map[string]any{"iteration": "i-agent", "task": "t2", "body": "edited"})
	if err != nil {
		t.Fatalf("agent manage.task.edit: %v", err)
	}
	agentVerified, err := session(a, "web#main#agent", "manage.verify", map[string]any{"iteration": "i-agent", "task": "t1", "rev": 1, "decision": "pass", "basis": "ok"})
	if err != nil {
		t.Fatalf("agent manage.verify: %v", err)
	}
	agentMem, err := session(a, "web#main#agent", "manage.memory.put", map[string]any{"iteration": "i-agent", "key": "k1", "content": "note"})
	if err != nil {
		t.Fatalf("agent manage.memory.put: %v", err)
	}
	agentSettings, err := session(a, "web#main#agent", "manage.settings", map[string]any{"iteration": "i-agent", "collab": "off"})
	if err != nil {
		t.Fatalf("agent manage.settings with legacy collab param should ignore it: %v", err)
	}
	if _, hasCollab := agentSettings.(engine.SettingsResult).Config["collab"]; hasCollab {
		t.Fatalf("agent settings should omit collab: %+v", agentSettings.(engine.SettingsResult).Config)
	}

	// Run the exact same operations via an authenticated plugin across all 4 legacy stored collab values.
	for _, level := range levels {
		iid := "i-" + level
		if _, err := invoke(a, "super-plugin", "progress.get", "", map[string]any{"iteration": iid}); err != nil {
			t.Fatalf("collab=%s progress.get: %v", level, err)
		}
		pAdded, err := invoke(a, "super-plugin", "task.add", "op-add-"+level, map[string]any{"iteration": iid, "text": "added"})
		if err != nil {
			t.Fatalf("collab=%s task.add: %v", level, err)
		}
		if len(pAdded.(engine.AddResult).Tasks) != len(agentAdded.(engine.AddResult).Tasks) ||
			pAdded.(engine.AddResult).Tasks[0].Approved != agentAdded.(engine.AddResult).Tasks[0].Approved ||
			pAdded.(engine.AddResult).Tasks[0].Source.Kind != "plugin" || pAdded.(engine.AddResult).Tasks[0].Source.ID != "super-plugin" {
			t.Fatalf("collab=%s task.add mismatch: %+v", level, pAdded)
		}
		pEdited, err := invoke(a, "super-plugin", "task.edit", "op-edit-"+level, map[string]any{"iteration": iid, "task": "t2", "body": "edited"})
		if err != nil {
			t.Fatalf("collab=%s task.edit: %v", level, err)
		}
		if pEdited.(engine.EditTaskResult).Spec.Body != agentEdited.(engine.EditTaskResult).Spec.Body {
			t.Fatalf("collab=%s task.edit mismatch: %+v", level, pEdited)
		}
		pVerified, err := invoke(a, "super-plugin", "task.verify", "op-ver-"+level, map[string]any{"iteration": iid, "task": "t1", "rev": 1, "decision": "pass", "basis": "ok"})
		if err != nil {
			t.Fatalf("collab=%s task.verify: %v", level, err)
		}
		if pVerified.(engine.VerifyResult).Rev != agentVerified.(engine.VerifyResult).Rev {
			t.Fatalf("collab=%s task.verify mismatch: %+v", level, pVerified)
		}
		pMem, err := invoke(a, "super-plugin", "memory.put", "op-mem-"+level, map[string]any{"iteration": iid, "key": "k1", "content": "note"})
		if err != nil {
			t.Fatalf("collab=%s memory.put: %v", level, err)
		}
		if pMem.(engine.MemoryPutResult).Note.Content != agentMem.(engine.MemoryPutResult).Note.Content ||
			pMem.(engine.MemoryPutResult).Note.Source.Kind != "plugin" || pMem.(engine.MemoryPutResult).Note.Source.Ref != "super-plugin" {
			t.Fatalf("collab=%s memory.put mismatch: %+v", level, pMem)
		}
		pSettings, err := invoke(a, "super-plugin", "iteration.settings", "op-set-"+level, map[string]any{"iteration": iid, "collab": "manage"})
		if err != nil {
			t.Fatalf("collab=%s iteration.settings with legacy collab param: %v", level, err)
		}
		if _, hasCollab := pSettings.(engine.SettingsResult).Config["collab"]; hasCollab {
			t.Fatalf("collab=%s settings should omit collab: %+v", level, pSettings.(engine.SettingsResult).Config)
		}
		pSub, err := invokeService(a, TasksService, "feeder-plugin", "submit", "op-sub-"+level, map[string]any{
			"iteration": iid, "deliveryId": "del-" + level, "tasks": []map[string]any{{"title": "delivered"}},
		})
		if err != nil || len(pSub.(engine.AddResult).Tasks) != 1 || pSub.(engine.AddResult).Tasks[0].Source.ID != "feeder-plugin" {
			t.Fatalf("collab=%s iteration.tasks submit: %+v %v", level, pSub, err)
		}
		if _, err := invoke(a, "super-plugin", "task.cancel", "op-can-"+level, map[string]any{"iteration": iid, "task": "t2"}); err != nil {
			t.Fatalf("collab=%s task.cancel: %v", level, err)
		}
		if _, err := invoke(a, "super-plugin", "task.accept", "op-acc-"+level, map[string]any{"iteration": iid, "task": "t1", "outputRev": 1}); err != nil {
			t.Fatalf("collab=%s task.accept: %v", level, err)
		}
		if _, err := invoke(a, "super-plugin", "iteration.terminate", "op-term-"+level, map[string]any{"iteration": iid}); err != nil {
			t.Fatalf("collab=%s iteration.terminate: %v", level, err)
		}
	}

	// Passing collab in create form JSON is also silently ignored.
	createFields, err := formFields(raw(map[string]any{"title": "legacy", "collab": "off"}))
	if err != nil {
		t.Fatalf("formFields with legacy collab: %v", err)
	}
	if _, err := decodeForm(createFields); err != nil {
		t.Fatalf("decodeForm with legacy collab: %v", err)
	}
}

func TestFollowUpPrefixConfigValidationAndManagerStrip(t *testing.T) {
	known := []agentOption{
		{AgentID: "w1", Host: "local"},
		{AgentID: "r1", Host: "local"},
		{AgentID: "mgr", Host: "local"},
	}
	workers, issues := candidates(known, "local", []store.Candidate{{Agent: "w1", FollowUpPrefix: "  [worker-prefix]  "}})
	if len(issues) != 0 {
		t.Fatalf("unexpected issues: %+v", issues)
	}
	if workers[0].FollowUpPrefix != "[worker-prefix]" {
		t.Fatalf("worker prefix = %q, want %q", workers[0].FollowUpPrefix, "[worker-prefix]")
	}
	reviewers, issues := candidates(known, "local", []store.Candidate{{Agent: "r1", FollowUpPrefix: " [reviewer-prefix] "}})
	if len(issues) != 0 {
		t.Fatalf("unexpected reviewer issues: %+v", issues)
	}
	if reviewers[0].FollowUpPrefix != "[reviewer-prefix]" {
		t.Fatalf("reviewer prefix = %q, want %q", reviewers[0].FollowUpPrefix, "[reviewer-prefix]")
	}

	cfg := store.Config{
		Title:        "prefix test",
		Workspace:    engine.WorkspaceDir,
		Host:         "local",
		Root:         "/tmp/repo",
		Workers:      workers,
		Reviewers:    reviewers,
		Verification: "all",
		Acceptance:   "auto",
		PlanReview:   "auto",
		ReworkLimit:  2,
		Stop:         engine.StopList,
	}

	// Setting and clearing prefix via mergeForm round-trips cleanly.
	fields, err := formFields(raw(map[string]any{
		"workers":   []map[string]any{{"agent": "w1", "followUpPrefix": ""}},
		"reviewers": []map[string]any{{"agent": "r1"}},
	}))
	if err != nil {
		t.Fatal(err)
	}
	merged, err := decodeForm(mergeForm(cfg, fields))
	if err != nil {
		t.Fatal(err)
	}
	clearedW, _ := candidates(known, "local", merged.Workers)
	clearedR, _ := candidates(known, "local", merged.Reviewers)
	if clearedW[0].FollowUpPrefix != "" || clearedR[0].FollowUpPrefix != "" {
		t.Fatalf("expected cleared prefixes, got workers=%+v reviewers=%+v", clearedW, clearedR)
	}
	// Unrelated settings update preserves existing followUpPrefix.
	titleOnly, err := formFields(raw(map[string]any{"title": "renamed"}))
	if err != nil {
		t.Fatal(err)
	}
	kept, err := decodeForm(mergeForm(cfg, titleOnly))
	if err != nil {
		t.Fatal(err)
	}
	if kept.Workers[0].FollowUpPrefix != "[worker-prefix]" || kept.Reviewers[0].FollowUpPrefix != "[reviewer-prefix]" {
		t.Fatalf("expected preserved prefixes, got workers=%+v reviewers=%+v", kept.Workers, kept.Reviewers)
	}
}
