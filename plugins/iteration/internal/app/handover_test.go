package app

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// permits is what the gateway keeps about permissions.
type permits struct {
	all     []gatewayplugin.ScopeGrant
	revoked func(grantID string)
}

func (p *permits) give(q gatewayplugin.RequestScopeGrantParams) gatewayplugin.ScopeGrant {
	g := gatewayplugin.ScopeGrant{GrantID: fmt.Sprintf("g%d", len(p.all)+1), ScopeID: q.ScopeID, Host: q.Host, Roots: q.Roots, Agents: q.Agents, Purposes: q.Purposes}
	p.all = append(p.all, g)
	return g
}

func (p *permits) inForce() (ids []string) {
	for _, g := range p.all {
		if g.RevokedAt == 0 {
			ids = append(ids, g.GrantID)
		}
	}
	return ids
}

func (p *permits) serve(a *App) {
	a.setService(d1bScopeGrantOverrideKey, d1bScopeGrantFn(func(_ context.Context, q gatewayplugin.RequestScopeGrantParams) (gatewayplugin.RequestScopeGrantResult, error) {
		return gatewayplugin.RequestScopeGrantResult{Grant: p.give(q)}, nil
	}))
	a.setService(d2cScopeListerKey, d2cScopeGrantsLister(func(_ context.Context, q gatewayplugin.ListScopeGrantsParams) (gatewayplugin.ListScopeGrantsResult, error) {
		var res gatewayplugin.ListScopeGrantsResult
		for _, g := range p.all {
			if g.ScopeID == q.ScopeID && (g.RevokedAt == 0 || q.IncludeRevoked) {
				res.Grants = append(res.Grants, g)
			}
		}
		return res, nil
	}))
	a.setService(c3cScopeGetterKey, c3cScopeGrantGetter(func(_ context.Context, q gatewayplugin.GetScopeGrantParams) (gatewayplugin.GetScopeGrantResult, error) {
		for _, g := range p.all {
			if g.GrantID == q.GrantID {
				return gatewayplugin.GetScopeGrantResult{Grant: g}, nil
			}
		}
		return gatewayplugin.GetScopeGrantResult{}, gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "no such grant", json.RawMessage(`{"reason":"grant_not_found"}`))
	}))
	a.setService(d2cScopeRevokerKey, d2cScopeGrantRevoker(func(_ context.Context, q gatewayplugin.RevokeScopeGrantParams) (gatewayplugin.RevokeScopeGrantResult, error) {
		for i := range p.all {
			if p.all[i].GrantID == q.GrantID {
				p.all[i].RevokedAt = 1
				if p.revoked != nil {
					p.revoked(q.GrantID)
				}
			}
		}
		return gatewayplugin.RevokeScopeGrantResult{GrantID: q.GrantID, Revoked: true}, nil
	}))
}

type handoverRig struct {
	*testing.T
	a   *App
	st  *store.Store
	reg *Registry
	p   *permits
	id  string
}

func (r *handoverRig) call(method string, over map[string]any) map[string]any {
	r.Helper()
	params := map[string]any{
		"template": "checklist", "title": "T", "host": "local", "directory": "/projects/one", "workspaceMode": "worktree", "targetBranch": "main",
		"checklistText": "T1: one\nT2: two -> T1", "maxConcurrency": 1, "verificationMode": "all", "acceptanceMode": "auto", "planReviewMode": "first_review",
		"roles": map[string]any{"worker": []any{map[string]any{"agentId": "a"}}, "reviewer": []any{map[string]any{"agentId": "v"}}, "manager": []any{}},
	}
	if r.id != "" {
		params["iterationId"] = r.id
	}
	for k, v := range over {
		params[k] = v
	}
	raw, _ := json.Marshal(params)
	res, err := callView(r.T, r.reg, gatewayplugin.ViewCallRequest{Instance: "page", View: IterationsViewID, Method: method, Params: raw, Context: d1bHumanCtx("tok")})
	if err != nil {
		r.Fatalf("%s: %v", method, err)
	}
	var out map[string]any
	b, _ := json.Marshal(res)
	_ = json.Unmarshal(b, &out)
	return out
}

func newHandoverRig(t *testing.T) *handoverRig {
	t.Helper()
	a, reg := newTestViewApp(t)
	st, err := a.Store()
	if err != nil {
		t.Fatal(err)
	}
	r := &handoverRig{T: t, a: a, st: st, reg: reg, p: &permits{}}
	r.p.serve(a)
	r.id = r.call("ui.create.start", nil)["iterationId"].(string)
	return r
}

// begun has T1 under way, as the scheduler and the opened session leave it.
func (r *handoverRig) begun() {
	r.Helper()
	ctx := context.Background()
	if _, _, err := r.st.CreateAttempt(ctx, domain.TaskAttempt{IterationID: r.id, TaskID: "T1", AttemptNo: 1, Role: domain.RoleWorker, AgentID: "a", Status: domain.AttemptStarting}, "ev-a1", "test"); err != nil {
		r.Fatal(err)
	}
	if _, _, err := r.st.CreateAttemptSession(ctx, store.AttemptSession{
		IterationID: r.id, TaskID: "T1", AttemptNo: 1, TopicKey: "k1", AgentID: "a", Host: "local", Cwd: "/projects/one/.worktrees/x", GrantID: "g1", OpenOperationID: "op1", State: store.SessionStateOpening,
	}); err != nil {
		r.Fatal(err)
	}
	task, err := r.st.GetTask(ctx, r.id, "T1")
	if err == nil {
		_, err = r.st.UpdateTaskStatus(ctx, r.id, "T1", task.Version, domain.TaskRunning, "", "ev-run", "test")
	}
	if err != nil {
		r.Fatal(err)
	}
}

func (r *handoverRig) only(want string) {
	r.Helper()
	if got := r.p.inForce(); !slices.Equal(got, []string{want}) {
		r.Fatalf("in force: %v, want %s alone", got, want)
	}
	if cfg, _, err := r.st.GetDispatchConfig(context.Background(), r.id); err != nil || cfg.GrantID != want {
		r.Fatalf("used: %q, %v", cfg.GrantID, err)
	}
}

func TestANewPermissionTakesThePlaceOfTheOneBefore(t *testing.T) {
	r := newHandoverRig(t)
	r.only("g1")
	r.begun()
	res := r.call("ui.d2a.settings.save", map[string]any{"roles": map[string]any{"worker": []any{map[string]any{"agentId": "b"}}, "reviewer": []any{map[string]any{"agentId": "v"}}, "manager": []any{}}})
	r.only("g2")
	if len(res["leftBehind"].([]any)) != 0 {
		t.Fatalf("%v", res)
	}
	if sess, err := r.st.GetAttemptSession(context.Background(), r.id, "T1", 1); err != nil || sess.State.IsTerminal() {
		t.Fatalf("what was under way in the same directory goes on: %+v, %v", sess, err)
	}
	r.call("ui.iteration.grants.reauthorize", nil)
	r.only("g3")
}

// Iterations from before have two: the first sweep takes the older one back.
func TestPermissionsThatWereLeftInForceAreTakenBack(t *testing.T) {
	r := newHandoverRig(t)
	ctx := context.Background()
	r.p.give(gatewayplugin.RequestScopeGrantParams{ScopeID: r.id, Agents: []string{"a", "v"}})
	r.p.give(gatewayplugin.RequestScopeGrantParams{ScopeID: "another", Agents: []string{"a"}})
	if err := r.st.SyncIterationGrantID(ctx, r.id, "g2", r.id); err != nil {
		t.Fatal(err)
	}
	if err := housekeeping["w2.handover"](ctx, r.a); err != nil {
		t.Fatal(err)
	}
	if got := r.p.inForce(); !slices.Equal(got, []string{"g2", "g3"}) {
		t.Fatalf("in force: %v", got)
	}
	if ids, err := r.st.ListGrantHandovers(ctx); err != nil || len(ids) != 0 {
		t.Fatalf("still to do: %v, %v", ids, err)
	}
}

// The person takes the new one back: an older one without today's agents does not step in for it.
func TestAPermissionWithoutTheAgentsOfNowIsNone(t *testing.T) {
	r := newHandoverRig(t)
	ctx := context.Background()
	if err := r.st.SaveRoleCandidates(ctx, r.id, []domain.RoleCandidate{{Role: domain.RoleWorker, AgentID: "b"}}); err != nil {
		t.Fatal(err)
	}
	if _, err := r.st.ClearIterationGrantID(ctx, r.id, "g1"); err != nil {
		t.Fatal(err)
	}
	if id, _, ok := r.a.checkIterationScopeGrant(ctx, r.st, r.id); ok {
		t.Fatalf("%s is taken for a permission to have b work", id)
	}
	if d := r.a.listGrantReauthDecisions(ctx, r.st, r.id); len(d) != 1 {
		t.Fatalf("the person is not asked: %+v", d)
	}
}

func TestWhatWasUnderWayInTheDirectoryBeforeIsLeftToThePerson(t *testing.T) {
	ctx := context.Background()
	for _, tc := range []struct {
		status domain.TaskStatus
		over   bool
	}{
		{domain.TaskRunning, true}, {domain.TaskVerifying, true}, {domain.TaskPendingAccept, true}, {domain.TaskReopened, true}, {domain.TaskBlocked, true}, {domain.TaskFailed, true},
		{domain.TaskAccepted, false}, {domain.TaskSkipped, false},
	} {
		t.Run(string(tc.status), func(t *testing.T) {
			r := newHandoverRig(t)
			r.begun()
			task, err := r.st.GetTask(ctx, r.id, "T1")
			if err == nil && tc.status != task.Status {
				task, err = r.st.UpdateTaskStatus(ctx, r.id, "T1", task.Version, tc.status, "why", "ev-to", "test")
			}
			if err != nil {
				t.Fatal(err)
			}
			res := r.call("ui.d2a.settings.save", map[string]any{"directory": "/projects/two"})
			if over := fmt.Sprint(res["leftBehind"]) == "[T1]"; over != tc.over {
				t.Fatalf("the person is told %v", res["leftBehind"])
			}
			r.only("g2")
			got, err := r.st.GetTask(ctx, r.id, "T1")
			if err != nil {
				t.Fatal(err)
			}
			sess, err := r.st.GetAttemptSession(ctx, r.id, "T1", 1)
			if err != nil {
				t.Fatal(err)
			}
			if !tc.over {
				if got.Status != tc.status {
					t.Fatalf("%s became %s", tc.status, got.Status)
				}
				return
			}
			if got.Status != domain.TaskBlocked || got.WaitReason != movedAway || got.CurrentAttempt != 1 || sess.State != store.SessionStateStopped {
				t.Fatalf("%s (%s), attempt %d, session %s", got.Status, got.WaitReason, got.CurrentAttempt, sess.State)
			}
			if rows, err := r.a.listPendingDecisions(ctx, r.st, r.id); err != nil || len(rows) != 1 || rows[0].TaskID != "T1" || rows[0].Summary != movedAway {
				t.Fatalf("the person is asked %+v, %v", rows, err)
			}
			anyway, _ := json.Marshal(map[string]any{"iterationId": r.id, "taskId": "T1", "reason": "fine"})
			if _, err := callView(t, r.reg, gatewayplugin.ViewCallRequest{Instance: "page", View: IterationsViewID, Method: "ui.iteration.task.accept", Params: anyway, Context: d1bHumanCtx("tok")}); err == nil {
				t.Fatal("what is in the directory before was accepted")
			}
			evs, err := r.st.ListEvents(ctx, r.id, 0, 500)
			if err != nil || !slices.ContainsFunc(evs, func(e domain.Event) bool {
				return e.Kind == "task.left_behind" && strings.Contains(e.PayloadJSON, "/projects/one") && strings.Contains(e.PayloadJSON, "/projects/two")
			}) {
				t.Fatalf("not in the history, %v", err)
			}
			if r.a.leavesDirectory(ctx, r.st, r.id) {
				t.Fatal("nothing can be begun")
			}
			r.call("ui.iteration.task.reopen", map[string]any{"taskId": "T1"})
			if got, err = r.st.GetTask(ctx, r.id, "T1"); err != nil || got.Status != domain.TaskQueued && got.CurrentAttempt < 2 {
				t.Fatalf("opened again it is %s (%s), attempt %d, %v", got.Status, got.WaitReason, got.CurrentAttempt, err)
			}
		})
	}
}
