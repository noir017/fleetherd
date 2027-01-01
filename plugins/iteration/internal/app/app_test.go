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
	eng := engine.New(engine.Options{Store: st})
	a := New(io.Discard)
	a.st, a.eng = st, eng
	close(a.ready)
	t.Cleanup(func() { eng.Stop(); _ = st.Close() })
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
	for name, table := range map[string]map[string]string{"page": pageOps, "session": sessionOps} {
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
		Capabilities struct {
			Required []string `json:"required"`
			Optional []string `json:"optional"`
		} `json:"capabilities"`
		Contributes struct {
			SessionActions []struct{ ID string } `json:"sessionActions"`
			Tools          []struct{ Action string }
		}
		Services json.RawMessage `json:"services"`
	}
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	if len(m.Services) != 0 {
		t.Errorf("manifest must not declare inter-plugin services, got %s", string(m.Services))
	}
	for _, capName := range append(append([]string{}, m.Capabilities.Required...), m.Capabilities.Optional...) {
		if capName == "services.provide" {
			t.Errorf("manifest must not declare capability %s", capName)
		}
	}
	for _, capName := range Capabilities {
		if capName == "services.provide" {
			t.Errorf("app.Capabilities must not declare %s", capName)
		}
	}
	a := New(io.Discard)
	handlers, err := a.Handlers()
	if err != nil {
		t.Fatal(err)
	}
	for _, method := range []string{sdk.MethodServicesInvoke, sdk.MethodServicesAuthorize, sdk.MethodServicesSnapshot} {
		if _, ok := handlers[method]; ok {
			t.Errorf("Handlers() must not register %s", method)
		}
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

// Every manage.* action is covered by contributes.cli ("iterations"), documents its parameters in one place only
// (either CLI args/options or sessionActions[].params for JSON-stdin commands), and covers every field its bound tool takes.
func TestManageActionsSayEveryFieldTheirToolTakes(t *testing.T) {
	raw, err := os.ReadFile("../../fleetherd-gateway-plugin.json")
	if err != nil {
		t.Fatal(err)
	}
	var m struct {
		Contributes struct {
			SessionActions []struct{ ID, Params string } `json:"sessionActions"`
			CLI            *struct {
				Name        string `json:"name"`
				Subcommands []struct {
					Name    string `json:"name"`
					Action  string `json:"action"`
					Args    []struct{ Name, Param string } `json:"args"`
					Options []struct{ Name, Param string } `json:"options"`
				} `json:"subcommands"`
			} `json:"cli"`
			Tools []struct {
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
	if m.Contributes.CLI == nil || m.Contributes.CLI.Name != "iterations" {
		t.Fatalf("expected contributes.cli.name=iterations, got %+v", m.Contributes.CLI)
	}

	cliFields := map[string]map[string]bool{}
	cliCovered := map[string]bool{}
	for _, sub := range m.Contributes.CLI.Subcommands {
		cliCovered[sub.Action] = true
		if cliFields[sub.Action] == nil {
			cliFields[sub.Action] = map[string]bool{}
		}
		for _, a := range sub.Args {
			key := a.Param
			if key == "" {
				key = a.Name
			}
			cliFields[sub.Action][key] = true
		}
		for _, o := range sub.Options {
			key := o.Param
			if key == "" {
				key = o.Name
			}
			cliFields[sub.Action][key] = true
		}
	}

	jsonStdinActions := map[string]bool{"manage.create": true, "manage.settings": true}
	declaredManage := map[string]bool{}
	params := map[string]string{}
	for _, a := range m.Contributes.SessionActions {
		if !strings.HasPrefix(a.ID, "manage.") {
			continue
		}
		declaredManage[a.ID] = true
		if !cliCovered[a.ID] {
			t.Errorf("%s has no subcommand in contributes.cli", a.ID)
		}
		if jsonStdinActions[a.ID] {
			if a.Params == "" {
				t.Errorf("%s takes JSON stdin and must document params in sessionActions", a.ID)
			}
		} else if a.Params != "" {
			t.Errorf("%s duplicates params in sessionActions; keep param docs in contributes.cli only", a.ID)
		}
		params[a.ID] = a.Params
	}
	for id := range sessionOps {
		if strings.HasPrefix(id, "manage.") && !declaredManage[id] {
			t.Errorf("sessionOps action %s is missing from manifest sessionActions", id)
		}
	}

	word := regexp.MustCompile(`[A-Za-z]+`)
	for _, tool := range m.Contributes.Tools {
		id := "manage." + strings.TrimPrefix(tool.Action, "tool.")
		said := map[string]bool{}
		for k := range cliFields[id] {
			said[k] = true
		}
		for _, w := range word.FindAllString(params[id], -1) {
			said[w] = true
		}
		for field := range tool.InputSchema.Properties {
			if name := strings.TrimSuffix(field, "Json"); !said[name] {
				t.Errorf("%s does not declare %s in contributes.cli or params, which %s takes", id, name, tool.Action)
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

	// 5. Per-task agent/model/method overrides via add + edit (agent & human viewCall) and clearing back to defaults.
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
		if strings.HasPrefix(k, "tool.") && sessionOps["manage."+strings.TrimPrefix(k, "tool.")] != op {
			t.Errorf("%s has no manage.* counterpart", k)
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
	_, err = session(a, executorTopic, "manage.settings", map[string]any{"iteration": "i1", "workersJson": "[{"})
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
		"manager": raw(map[string]any{"agent": "boss", "instructions": "retro", "wakeEveryMinutes": 360, "reviewEveryTasks": 10, "wakeOnStuck": false, "idleResetMinutes": 45}),
	}))
	if err != nil || in2.Manager == nil || in2.Manager.WakeEveryMinutes != 360 || in2.Manager.ReviewEveryTasks != 10 || in2.Manager.WakesOnStuck() || in2.Manager.IdleResetMinutes != 45 {
		t.Fatalf("merged manager settings %+v %v", in2.Manager, err)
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
	_ = mv2Out.(engine.MoveTaskResult)

	// 4. Human ui.iteration.task.cancel cancels t2 and reports downstream t3.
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
	_, err = session(a, mainTopic, "manage.settings", map[string]any{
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

func TestRemovedMemoryAndRequirementsAreRejectedAndLegacyHistoryLoads(t *testing.T) {
	a, st := newApp(t)
	ctx := context.Background()

	for _, method := range []string{
		"ui.iteration.memory.list",
		"ui.iteration.memory.put",
		"ui.iteration.memory.delete",
		"ui.iteration.requirements",
	} {
		if _, err := a.viewCallRaw(ctx, raw(map[string]any{
			"instance": "x", "view": ViewPage, "method": method,
			"params":  map[string]any{"iteration": "i1"},
			"context": map[string]any{"operator": "owner", "actor": "operator", "view": ViewPage},
		})); rpcCode(err) != sdk.ErrCodeMethodNotFound {
			t.Fatalf("view method %s should be removed, got %v", method, err)
		}
	}

	for _, action := range []string{
		"manage.memory.list",
		"manage.memory.put",
		"manage.memory.delete",
		"manage.requirements",
		"tool.memory.list",
		"tool.memory.put",
		"tool.memory.delete",
		"tool.requirements",
	} {
		if _, err := a.sessionCall(ctx, raw(map[string]any{
			"action":  action,
			"params":  map[string]any{"iteration": "i1"},
			"context": map[string]any{"platform": "web", "conversation": executorTopic, "agent": "worker"},
		})); rpcCode(err) != sdk.ErrCodeMethodNotFound {
			t.Fatalf("session action %s should be removed, got %v", action, err)
		}
	}

	// Legacy memory history entries remain readable through ui.iteration.history.list.
	if err := st.Tx(ctx, func(tx *store.Tx) error {
		for _, kind := range []string{"memory_put", "memory_archived", "memory_restored", "memory_deleted"} {
			if _, err := tx.Record(ctx, store.HistoryEntry{
				IID:      "i1",
				EventKey: "legacy:" + kind,
				Actor:    "human:owner",
				Kind:     kind,
				Detail:   json.RawMessage(`{"key":"old-note","version":1}`),
			}); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	histOut, err := a.viewCallRaw(ctx, raw(map[string]any{
		"instance": "x", "view": ViewPage, "method": "ui.iteration.history.list",
		"params":  map[string]any{"iteration": "i1", "limit": 20},
		"context": map[string]any{"operator": "owner", "actor": "operator", "view": ViewPage},
	}))
	if err != nil {
		t.Fatalf("ui.iteration.history.list with legacy memory entries: %v", err)
	}
	var hist struct {
		Items []struct {
			Kind string `json:"kind"`
		} `json:"items"`
	}
	b, err := json.Marshal(histOut)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b, &hist); err != nil {
		t.Fatal(err)
	}
	found := map[string]bool{}
	for _, item := range hist.Items {
		found[item.Kind] = true
	}
	for _, kind := range []string{"memory_put", "memory_archived", "memory_restored", "memory_deleted"} {
		if !found[kind] {
			t.Fatalf("legacy history kind %s missing from %+v", kind, hist.Items)
		}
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

	// 2. App-level complete operation across session/tool/page entrances.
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
	if _, err := session(a, executorTopic, "manage.complete", map[string]any{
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

	// Settings expose stop, goalCriteria, constraints.
	setOut, err := a.viewCallRaw(ctx, raw(map[string]any{
		"instance": "x", "view": ViewPage, "method": "ui.iteration.settings.get",
		"params":  map[string]any{"iteration": "i1"},
		"context": map[string]any{"operator": "owner", "actor": "operator", "view": ViewPage},
	}))
	if err != nil {
		t.Fatalf("ui.iteration.settings.get: %v", err)
	}
	setCfg := setOut.(engine.SettingsView).Config
	if setCfg["stop"] != engine.StopGoal || setCfg["goalCriteria"] != "At least one accepted deliverable" || setCfg["constraints"] != "Keep API backwards-compatible" {
		t.Fatalf("unexpected settings config: %+v", setCfg)
	}

	// Complete succeeds with valid evidenceJson via manage.complete.
	compOut, err := session(a, executorTopic, "manage.complete", map[string]any{
		"basis":        "Feature X verified and accepted",
		"evidenceJson": `["t1@v1"]`,
	})
	if err != nil {
		t.Fatalf("manage.complete: %v", err)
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
	toolOut, err := session(a, executorTopic, "manage.settings", map[string]any{
		"limitsJson": `{"maxTasks":3,"dailyTokenLimit":100000,"timezone":"Asia/Shanghai"}`,
	})
	if err != nil {
		t.Fatalf("manage.settings limitsJson: %v", err)
	}
	toolRes := toolOut.(engine.SettingsResult)
	if !toolRes.OK || toolRes.LimitsStatus == nil || toolRes.LimitsStatus.Timezone != "Asia/Shanghai" {
		t.Fatalf("unexpected manage.settings result: %+v", toolRes)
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

// Legacy iterations storing collab=off/observe/assist/manage in SQLite all behave identically for agent calls,
// silently ignoring legacy collab fields and params.
func TestLegacyStoredCollabValuesBehaveIdenticallyToAgentCalls(t *testing.T) {
	dir := t.TempDir()
	st, err := store.Open(dir, func() int64 { return time.Now().UnixMilli() })
	if err != nil {
		t.Fatal(err)
	}
	eng := engine.New(engine.Options{Store: st})
	a := New(io.Discard)
	a.st, a.eng = st, eng
	close(a.ready)
	t.Cleanup(func() { eng.Stop(); _ = st.Close() })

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
	agentSettings, err := session(a, "web#main#agent", "manage.settings", map[string]any{"iteration": "i-agent", "collab": "off"})
	if err != nil {
		t.Fatalf("agent manage.settings with legacy collab param should ignore it: %v", err)
	}
	if _, hasCollab := agentSettings.(engine.SettingsResult).Config["collab"]; hasCollab {
		t.Fatalf("agent settings should omit collab: %+v", agentSettings.(engine.SettingsResult).Config)
	}

	// Run the exact same operations via manage.* across all 4 legacy stored collab values.
	for _, level := range levels {
		iid := "i-" + level
		if _, err := session(a, "web#main#agent", "manage.view", map[string]any{"iteration": iid}); err != nil {
			t.Fatalf("collab=%s manage.view: %v", level, err)
		}
		pAdded, err := session(a, "web#main#agent", "manage.tasks.add", map[string]any{"iteration": iid, "text": "added"})
		if err != nil {
			t.Fatalf("collab=%s manage.tasks.add: %v", level, err)
		}
		if len(pAdded.(engine.AddResult).Tasks) != len(agentAdded.(engine.AddResult).Tasks) ||
			pAdded.(engine.AddResult).Tasks[0].Approved != agentAdded.(engine.AddResult).Tasks[0].Approved {
			t.Fatalf("collab=%s manage.tasks.add mismatch: %+v", level, pAdded)
		}
		pEdited, err := session(a, "web#main#agent", "manage.task.edit", map[string]any{"iteration": iid, "task": "t2", "body": "edited"})
		if err != nil {
			t.Fatalf("collab=%s manage.task.edit: %v", level, err)
		}
		if pEdited.(engine.EditTaskResult).Spec.Body != agentEdited.(engine.EditTaskResult).Spec.Body {
			t.Fatalf("collab=%s manage.task.edit mismatch: %+v", level, pEdited)
		}
		pVerified, err := session(a, "web#main#agent", "manage.verify", map[string]any{"iteration": iid, "task": "t1", "rev": 1, "decision": "pass", "basis": "ok"})
		if err != nil {
			t.Fatalf("collab=%s manage.verify: %v", level, err)
		}
		if pVerified.(engine.VerifyResult).Rev != agentVerified.(engine.VerifyResult).Rev {
			t.Fatalf("collab=%s manage.verify mismatch: %+v", level, pVerified)
		}
		pSettings, err := session(a, "web#main#agent", "manage.settings", map[string]any{"iteration": iid, "collab": "manage"})
		if err != nil {
			t.Fatalf("collab=%s manage.settings with legacy collab param: %v", level, err)
		}
		if _, hasCollab := pSettings.(engine.SettingsResult).Config["collab"]; hasCollab {
			t.Fatalf("collab=%s settings should omit collab: %+v", level, pSettings.(engine.SettingsResult).Config)
		}
		if _, err := session(a, "web#main#agent", "manage.task.cancel", map[string]any{"iteration": iid, "task": "t2"}); err != nil {
			t.Fatalf("collab=%s manage.task.cancel: %v", level, err)
		}
		if _, err := session(a, "web#main#agent", "manage.accept", map[string]any{"iteration": iid, "task": "t1", "outputRev": 1}); err != nil {
			t.Fatalf("collab=%s manage.accept: %v", level, err)
		}
		if _, err := session(a, "web#main#agent", "manage.terminate", map[string]any{"iteration": iid}); err != nil {
			t.Fatalf("collab=%s manage.terminate: %v", level, err)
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

func TestWebUIMethodsSupportedByBackend(t *testing.T) {
	webSrc := filepath.Join("..", "..", "web", "src")
	entries, err := os.ReadDir(webSrc)
	if err != nil {
		t.Fatalf("read web/src: %v", err)
	}
	re := regexp.MustCompile(`['"\x60](ui\.[a-z0-9._]+)['"\x60]`)
	found := map[string][]string{}
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || !strings.HasSuffix(name, ".ts") || strings.HasSuffix(name, ".test.ts") {
			continue
		}
		b, err := os.ReadFile(filepath.Join(webSrc, name))
		if err != nil {
			t.Fatalf("read %s: %v", name, err)
		}
		for _, m := range re.FindAllStringSubmatch(string(b), -1) {
			method := m[1]
			if strings.HasSuffix(method, ".") {
				continue
			}
			found[method] = append(found[method], name)
		}
	}
	// control.ts constructs ui.iteration.${action} from SIDE_CONTROLS ('pause' | 'pause_now' -> 'pause', 'resume', 'terminate').
	for _, dyn := range []string{"ui.iteration.pause", "ui.iteration.resume", "ui.iteration.terminate"} {
		found[dyn] = append(found[dyn], "control.ts")
	}
	if len(found) < 20 {
		t.Fatalf("expected >= 20 ui.* methods in web/src, found %d: %v", len(found), found)
	}

	supported := map[string]bool{
		"ui.create.meta":    true,
		"ui.create.preview": true,
		"ui.create.start":   true,
	}
	for method := range pageOps {
		supported[method] = true
	}

	var missing []string
	for method, files := range found {
		if !supported[method] {
			missing = append(missing, method+" ("+strings.Join(files, ",")+")")
		}
	}
	if len(missing) > 0 {
		t.Fatalf("web UI calls unsupported backend methods: %s", strings.Join(missing, "; "))
	}
}

func TestLegacyCommandsPrepareAndPostIgnoredOnUpgrade(t *testing.T) {
	dir := t.TempDir()
	st, err := store.Open(dir, func() int64 { return time.Now().UnixMilli() })
	if err != nil {
		t.Fatal(err)
	}
	eng := engine.New(engine.Options{Store: st})
	a := New(io.Discard)
	a.st, a.eng = st, eng
	close(a.ready)
	t.Cleanup(func() { eng.Stop(); _ = st.Close() })

	ctx := context.Background()
	if err := st.Tx(ctx, func(tx *store.Tx) error {
		if _, _, err := tx.InsertIteration(ctx, store.Iteration{
			ID: "i1", CreateKey: "k-legacy", State: store.StatePaused,
			Config: store.Config{
				Title: "legacy", Workspace: engine.WorkspaceWorktree, Host: "local", Root: dir, TargetBranch: "main",
				Workers: []store.Candidate{{Agent: "worker", Host: "local"}},
				Verification: "none", Acceptance: "auto", PlanReview: "auto", Concurrency: 1, Stop: engine.StopList,
			},
			BaselineOID: "abc1234",
		}); err != nil {
			return err
		}
		if _, err := tx.AddTasks(ctx, "i1", []store.NewTask{{SourceKey: "s-skip", Spec: store.TaskSpec{Title: "legacy skipped"}, Approved: true}}); err != nil {
			return err
		}
		return tx.UpdateTask(ctx, "i1", "t1", store.TaskUpdate{Phase: store.PhaseSkipped})
	}); err != nil {
		t.Fatal(err)
	}
	rawDB, err := sql.Open("sqlite", filepath.Join(dir, "iteration-v2.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = rawDB.Close() })

	// Inject legacy commands.prepare and commands.post into stored config JSON.
	var cfgRaw string
	if err := rawDB.QueryRowContext(ctx, `SELECT config FROM iterations WHERE id = 'i1'`).Scan(&cfgRaw); err != nil {
		t.Fatal(err)
	}
	var cfgMap map[string]any
	if err := json.Unmarshal([]byte(cfgRaw), &cfgMap); err != nil {
		t.Fatal(err)
	}
	cfgMap["commands"] = map[string]any{
		"prepare": []string{"echo legacy-prepare"},
		"check":   []string{"go test ./..."},
		"post":    []string{"echo legacy-post"},
	}
	updatedCfg, err := json.Marshal(cfgMap)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := rawDB.ExecContext(ctx, `UPDATE iterations SET config = ? WHERE id = 'i1'`, string(updatedCfg)); err != nil {
		t.Fatal(err)
	}

	out, err := a.viewCallRaw(ctx, raw(map[string]any{
		"instance": "x", "view": ViewPage, "method": "ui.iteration.settings.get",
		"params":  map[string]any{"iteration": "i1"},
		"context": map[string]any{"operator": "owner", "actor": "operator", "view": ViewPage},
	}))
	if err != nil {
		t.Fatalf("ui.iteration.settings.get: %v", err)
	}
	sv := out.(engine.SettingsView)
	cmdsBytes, _ := json.Marshal(sv.Config["commands"])
	var cmdsMap map[string]any
	_ = json.Unmarshal(cmdsBytes, &cmdsMap)
	if _, has := cmdsMap["prepare"]; has {
		t.Fatalf("settings.Config.commands must not expose prepare, got %s", cmdsBytes)
	}
	if _, has := cmdsMap["post"]; has {
		t.Fatalf("settings.Config.commands must not expose post, got %s", cmdsBytes)
	}
	if checks, _ := cmdsMap["check"].([]any); len(checks) != 1 || checks[0] != "go test ./..." {
		t.Fatalf("settings.Config.commands.check lost on upgrade: %s", cmdsBytes)
	}

	// GrantRequest still carries the baseline tag command in Prepare and check commands in Check, without legacy prepare/post.
	it, err := st.Iteration(ctx, "i1")
	if err != nil {
		t.Fatal(err)
	}
	gr := engine.GrantRequest("i1", it.Config, "abc1234")
	if gr.Commands == nil || len(gr.Commands.Prepare) != 1 || gr.Commands.Prepare[0] != engine.TagCommand("i1", "abc1234") {
		t.Fatalf("grant prepare should contain only baseline tag command, got %+v", gr.Commands)
	}
	if len(gr.Commands.Check) != 1 || gr.Commands.Check[0] != "go test ./..." {
		t.Fatalf("grant check = %+v, want [go test ./...]", gr.Commands.Check)
	}
	if len(gr.Commands.Post) != 0 {
		t.Fatalf("grant post should be empty, got %+v", gr.Commands.Post)
	}

	// Legacy skipped task still renders on board.
	boardOut, err := a.viewCallRaw(ctx, raw(map[string]any{
		"instance": "x", "view": ViewPage, "method": "ui.iteration.board",
		"params":  map[string]any{"iteration": "i1"},
		"context": map[string]any{"operator": "owner", "actor": "operator", "view": ViewPage},
	}))
	if err != nil {
		t.Fatalf("ui.iteration.board: %v", err)
	}
	boardJSON, _ := json.Marshal(boardOut)
	if !strings.Contains(string(boardJSON), `"id":"t1"`) || !strings.Contains(string(boardJSON), `"phase":"skipped"`) {
		t.Fatalf("legacy skipped task missing from board: %s", boardJSON)
	}
}

func TestManifestBoundToolsAndNoOrphanToolActions(t *testing.T) {
	rawManifest, err := os.ReadFile("../../fleetherd-gateway-plugin.json")
	if err != nil {
		t.Fatal(err)
	}
	var m struct {
		Contributes struct {
			SessionActions []struct{ ID string } `json:"sessionActions"`
			Tools          []struct {
				Name   string `json:"name"`
				Action string `json:"action"`
				Scope  string `json:"scope"`
			} `json:"tools"`
		} `json:"contributes"`
	}
	if err := json.Unmarshal(rawManifest, &m); err != nil {
		t.Fatal(err)
	}

	wantTools := []string{"view", "add_tasks", "edit_task", "verify", "accept", "reject"}
	gotTools := make([]string, 0, len(m.Contributes.Tools))
	toolActions := map[string]bool{}
	for _, tool := range m.Contributes.Tools {
		gotTools = append(gotTools, tool.Name)
		toolActions[tool.Action] = true
		if tool.Scope != "bound" {
			t.Errorf("tool %s has scope %q, want bound", tool.Name, tool.Scope)
		}
	}
	if strings.Join(gotTools, ",") != strings.Join(wantTools, ",") {
		t.Fatalf("manifest tools = %v, want %v", gotTools, wantTools)
	}

	for _, sa := range m.Contributes.SessionActions {
		if strings.HasPrefix(sa.ID, "tool.") && !toolActions[sa.ID] {
			t.Errorf("orphan tool action %s in manifest does not match any declared tool", sa.ID)
		}
	}
	for k := range sessionOps {
		if strings.HasPrefix(k, "tool.") && !toolActions[k] {
			t.Errorf("orphan tool action %s in sessionOps does not match any declared tool", k)
		}
	}

	a, _ := newApp(t)
	ctx := context.Background()
	removedTools := []string{
		"tool.task.move",
		"tool.task.cancel",
		"tool.approve",
		"tool.verification",
		"tool.retry",
		"tool.landing.retry",
		"tool.pause",
		"tool.resume",
		"tool.complete",
		"tool.terminate",
		"tool.create",
		"tool.settings",
	}
	for _, action := range removedTools {
		if _, err := a.sessionCall(ctx, raw(map[string]any{
			"action":  action,
			"params":  map[string]any{"iteration": "i1"},
			"context": map[string]any{"platform": "web", "conversation": executorTopic, "agent": "worker"},
		})); rpcCode(err) != sdk.ErrCodeMethodNotFound {
			t.Errorf("removed action %s should return MethodNotFound, got %v", action, err)
		}
		manageAction := "manage." + strings.TrimPrefix(action, "tool.")
		if _, ok := sessionOps[manageAction]; !ok {
			t.Errorf("manage action %s must remain in sessionOps", manageAction)
		}
	}
}

func TestManageViewAndPageBoardFiltering(t *testing.T) {
	a, st := newApp(t)
	ctx := context.Background()
	err := st.Tx(ctx, func(tx *store.Tx) error {
		if _, err := tx.AddTasks(ctx, "i1", []store.NewTask{
			{SourceKey: "s2", Spec: store.TaskSpec{Title: "done task"}, Approved: true},
			{SourceKey: "s3", Spec: store.TaskSpec{Title: "cancelled task"}, Approved: true},
		}); err != nil {
			return err
		}
		if err := tx.UpdateTask(ctx, "i1", "t2", store.TaskUpdate{Phase: store.PhaseDone}); err != nil {
			return err
		}
		return tx.UpdateTask(ctx, "i1", "t3", store.TaskUpdate{Phase: store.PhaseCancelled})
	})
	if err != nil {
		t.Fatal(err)
	}

	// manage.view and tool.view default to unfinished tasks only.
	for _, action := range []string{"manage.view", "tool.view"} {
		out, err := session(a, "web#main#agent", action, map[string]any{"iteration": "i1"})
		if err != nil {
			t.Fatalf("%s default: %v", action, err)
		}
		b := out.(engine.Board)
		if len(b.Tasks) != 1 || b.Tasks[0].ID != "t1" {
			t.Fatalf("%s default tasks = %+v, want only t1", action, b.Tasks)
		}
		if b.Omitted == nil || b.Omitted.Total != 2 || b.Omitted.Done != 1 || b.Omitted.Cancelled != 1 {
			t.Fatalf("%s default omitted = %+v", action, b.Omitted)
		}

		outAll, err := session(a, "web#main#agent", action, map[string]any{"iteration": "i1", "all": true})
		if err != nil {
			t.Fatalf("%s all=true: %v", action, err)
		}
		bAll := outAll.(engine.Board)
		if len(bAll.Tasks) != 3 || bAll.Omitted != nil {
			t.Fatalf("%s all=true: len=%d omitted=%+v", action, len(bAll.Tasks), bAll.Omitted)
		}
	}

	// Single finished task is still directly viewable via manage.view.
	outDone, err := session(a, "web#main#agent", "manage.view", map[string]any{"iteration": "i1", "task": "t2"})
	if err != nil {
		t.Fatalf("manage.view finished task: %v", err)
	}
	if outDone.(engine.TaskDetail).ID != "t2" {
		t.Fatalf("unexpected finished task detail: %+v", outDone)
	}

	// Web UI ui.iteration.board still returns all tasks without omitted.
	pageOut, err := a.viewCallRaw(ctx, raw(map[string]any{
		"instance": "x", "view": ViewPage, "method": "ui.iteration.board",
		"params":  map[string]any{"iteration": "i1"},
		"context": map[string]any{"operator": "owner", "actor": "operator", "view": ViewPage},
	}))
	if err != nil {
		t.Fatalf("ui.iteration.board: %v", err)
	}
	pageBoard := pageOut.(engine.Board)
	if len(pageBoard.Tasks) != 3 || pageBoard.Omitted != nil {
		t.Fatalf("ui.iteration.board should return all 3 tasks without omitted, got len=%d omitted=%+v", len(pageBoard.Tasks), pageBoard.Omitted)
	}
}

func TestManagerIdleResetMinutesConfigAndSettings(t *testing.T) {
	a, st := newApp(t)
	a.listAgents = func(context.Context) ([]agentOption, error) {
		return []agentOption{
			{AgentID: "worker", Host: "local", Availability: "available"},
			{AgentID: "boss", Host: "local", Availability: "available"},
		}, nil
	}
	ctx := context.Background()
	if err := st.Tx(ctx, func(tx *store.Tx) error {
		_, _, err := tx.InsertIteration(ctx, store.Iteration{
			ID: "i-idle", CreateKey: "k-idle", State: store.StatePaused,
			Config: store.Config{
				Title: "demo", Workspace: engine.WorkspaceDir, Host: "local", Root: "/tmp",
				Workers: []store.Candidate{{Agent: "worker"}},
				Manager: &store.Manager{Candidate: store.Candidate{Agent: "boss"}, Instructions: "watch"},
				Concurrency: 1, Verification: "none", Acceptance: "auto", PlanReview: "first", ReworkLimit: 3, Stop: engine.StopList,
			},
		})
		return err
	}); err != nil {
		t.Fatal(err)
	}

	// 1. config rejects negative idleResetMinutes.
	_, issues := a.config(ctx, createInput{
		Title:        "t",
		Root:         "/tmp",
		TargetBranch: "main",
		Concurrency:  1,
		Workers:      []store.Candidate{{Agent: "worker"}},
		Manager:      &store.Manager{Candidate: store.Candidate{Agent: "boss"}, IdleResetMinutes: -5},
	})
	foundBad := false
	for _, iss := range issues {
		if iss.Code == "bad_idle_reset" {
			foundBad = true
		}
	}
	if !foundBad {
		t.Fatalf("expected bad_idle_reset issue for negative value, got %+v", issues)
	}

	// 2. manage.settings can set, read back, disable (0), and reject negative idleResetMinutes.
	setOut, err := session(a, "web#main#agent", "manage.settings", map[string]any{
		"iteration": "i-idle",
		"manager":   map[string]any{"agent": "boss", "instructions": "watch", "idleResetMinutes": 30},
	})
	if err != nil {
		t.Fatalf("manage.settings set idleResetMinutes: %v", err)
	}
	var setRes struct {
		OK     bool         `json:"ok"`
		Issues []*store.Msg `json:"issues"`
		Config store.Config `json:"config"`
	}
	if err := json.Unmarshal(raw(setOut), &setRes); err != nil {
		t.Fatal(err)
	}
	if !setRes.OK || setRes.Config.Manager == nil || setRes.Config.Manager.IdleResetMinutes != 30 {
		t.Fatalf("expected ok=true idleResetMinutes=30 after set, got ok=%v issues=%+v mgr=%+v", setRes.OK, setRes.Issues, setRes.Config.Manager)
	}

	readOut, err := session(a, "web#main#agent", "manage.settings", map[string]any{"iteration": "i-idle"})
	if err != nil {
		t.Fatalf("manage.settings read: %v", err)
	}
	var readRes struct {
		Config store.Config `json:"config"`
	}
	if err := json.Unmarshal(raw(readOut), &readRes); err != nil {
		t.Fatal(err)
	}
	if readRes.Config.Manager == nil || readRes.Config.Manager.IdleResetMinutes != 30 {
		t.Fatalf("expected idleResetMinutes=30 on read, got %+v", readRes.Config.Manager)
	}

	// Disable with 0.
	offOut, err := session(a, "web#main#agent", "manage.settings", map[string]any{
		"iteration": "i-idle",
		"manager":   map[string]any{"agent": "boss", "instructions": "watch", "idleResetMinutes": 0},
	})
	if err != nil {
		t.Fatalf("manage.settings disable idleResetMinutes: %v", err)
	}
	var offRes struct {
		OK     bool         `json:"ok"`
		Config store.Config `json:"config"`
	}
	if err := json.Unmarshal(raw(offOut), &offRes); err != nil {
		t.Fatal(err)
	}
	if !offRes.OK || offRes.Config.Manager == nil || offRes.Config.Manager.IdleResetMinutes != 0 {
		t.Fatalf("expected ok=true idleResetMinutes=0 after disable, got ok=%v mgr=%+v", offRes.OK, offRes.Config.Manager)
	}

	// Reject negative via manage.settings.
	negOut, err := session(a, "web#main#agent", "manage.settings", map[string]any{
		"iteration": "i-idle",
		"manager":   map[string]any{"agent": "boss", "instructions": "watch", "idleResetMinutes": -1},
	})
	if err != nil {
		t.Fatalf("manage.settings negative call err: %v", err)
	}
	var negRes struct {
		OK     bool         `json:"ok"`
		Issues []*store.Msg `json:"issues"`
	}
	if err := json.Unmarshal(raw(negOut), &negRes); err != nil {
		t.Fatal(err)
	}
	if negRes.OK || len(negRes.Issues) == 0 || negRes.Issues[0].Code != "bad_idle_reset" {
		t.Fatalf("expected ok=false bad_idle_reset for negative value, got ok=%v issues=%+v", negRes.OK, negRes.Issues)
	}
}
