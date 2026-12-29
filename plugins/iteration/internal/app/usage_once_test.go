package app

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// Whatever the main agent is asked, a plan, a retrospective, a rework, counts towards its day, and counts once.
func TestEveryTurnOfTheMainAgentCountsOnce(t *testing.T) {
	ctx := context.Background()
	a := New(Options{})
	if err := a.initStorage(ctx, t.TempDir()); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = a.closeStorage() }()
	st, err := a.Store()
	if err != nil {
		t.Fatal(err)
	}
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	_, err = st.CreateIteration(ctx, domain.Iteration{ID: "it", Title: "t", Direction: "d", Status: domain.IterationRunning}, "e1", "test")
	must(err)
	_, _, err = st.CreateTask(ctx, domain.Task{IterationID: "it", ID: "T1", Title: "T1", Source: domain.SourceManual, Status: domain.TaskBlocked, CurrentAttempt: 1}, "e2", "test")
	must(err)
	// Its session is also the topic the work sessions hang under.
	_, err = st.UpsertManagerSession(ctx, store.ManagerSession{IterationID: "it", TopicID: "main", TopicKey: "main", AgentID: "m", ControlStatus: "active", Generation: 1})
	must(err)
	_, err = st.SaveDispatchConfig(ctx, store.DispatchConfig{IterationID: "it", ParentTopicID: "main", Host: "local", Cwd: "/x"})
	must(err)
	_, _, err = st.CreateRetrospectiveRun(ctx, store.RetrospectiveRun{IterationID: "it", OperationID: "op-r", State: store.RetroRunRunning, TopicID: "retro", TopicKey: "retro", TurnID: "turn-retro", AgentID: "m"})
	must(err)
	_, _, err = st.CreateReworkIntervention(ctx, store.ReworkIntervention{IterationID: "it", TaskID: "T1", InterventionNo: 1, OperationID: "op-i", TopicID: "rework", TopicKey: "rework", AgentID: "m", State: store.InterventionRunning})
	must(err)

	for i, topic := range []string{"main", "retro", "rework", "rework"} {
		turn, _ := json.Marshal(gatewayplugin.TopicTurnRecord{
			TopicID: topic, TurnID: "turn-" + topic, Status: gatewayplugin.TopicTurnStatusDone, EndedAt: time.Now().UnixMilli(),
			Usage: &gatewayplugin.TopicTurnUsage{Tokens: &gatewayplugin.TopicTurnTokenCount{Input: 90, Output: 10, Total: 100}},
		})
		raw, _ := json.Marshal(map[string]any{"subscriptionId": "s", "events": []gatewayplugin.PluginEvent{{
			ID: fmt.Sprint("ev-", i), Source: gatewayplugin.EventSourceGatewayTopics, Type: gatewayplugin.EventTopicTurnEnded, Object: topic, Data: turn,
		}}})
		_, err := a.handleEventsDeliver(ctx, raw)
		must(err)
	}
	day := time.Now().UTC().Format("2006-01-02")
	if used, err := st.SumDailyUsage(ctx, "it", domain.UsageScopeManager, day); err != nil || used != 300 {
		t.Fatalf("three turns of 100 make %d, %v", used, err)
	}
	if sess, err := st.GetManagerSession(ctx, "it"); err != nil || sess.SessionTokens != 100 {
		t.Fatalf("its session is taken to be %d long, %v", sess.SessionTokens, err)
	}
	if run, err := st.GetRetrospectiveRunByTopicID(ctx, "retro"); err != nil || run.TotalTokens != 100 {
		t.Fatalf("the retrospective says it used %d, %v", run.TotalTokens, err)
	}
	calls, err := st.ListManagerCalls(ctx, "it", 10)
	must(err)
	kinds := map[string]int64{}
	for _, c := range calls {
		if c.TotalTokens > 0 {
			kinds[c.Kind+" "+c.TopicID] += c.TotalTokens
		}
	}
	if len(kinds) != 3 || kinds["rework_intervention rework"] != 100 {
		t.Fatalf("history: %v", kinds)
	}
}
