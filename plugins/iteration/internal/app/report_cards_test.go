package app

import (
	"context"
	"regexp"
	"strings"
	"testing"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/limits"
	"github.com/noir017/fleetherd/plugins/iteration/internal/runprofile"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func stopped(t *testing.T, st *store.Store, iterID, reason, key string, at int64) store.CompletionSummaryRecord {
	t.Helper()
	rec, _, err := st.SaveWrapUpSummary(context.Background(), store.CompletionSummaryRecord{
		IterationID: iterID, StopReason: reason, CompletedAt: at, PayloadJSON: `{"reportKey":"` + key + `"}`,
	}, key)
	if err != nil {
		t.Fatalf("SaveWrapUpSummary: %v", err)
	}
	return rec
}

func owedCards(t *testing.T, st *store.Store) []store.CompletionSummaryRecord {
	t.Helper()
	owed, err := st.ListOwedReportCards(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	return owed
}

// CARD_KEY_RE in src/daemon/plugins/cards.ts.
var gatewayCardKey = regexp.MustCompile(`^[a-zA-Z0-9._:/-]{1,128}$`)

func TestReportCardStaysOwedUntilItIsPosted(t *testing.T) {
	ctx := context.Background()
	a, st := newD2cTestApp(t)
	iterID := "iter-" + strings.Repeat("x", 59)
	seedD2cIteration(t, st, iterID, strings.Repeat("long ", 80))
	if _, err := st.SaveDispatchConfig(ctx, store.DispatchConfig{IterationID: iterID, ParentTopicID: "main-topic"}); err != nil {
		t.Fatal(err)
	}
	rec := stopped(t, st, iterID, runprofile.StopReasonWaitingHuman, "k1", 1000)
	it, err := st.GetIteration(ctx, iterID)
	if err != nil {
		t.Fatal(err)
	}

	var asked []gatewayplugin.PostCardParams
	answer := error(gatewayplugin.NewRPCError(gatewayplugin.ErrCodeCapabilityUnavailable, "platform is not available", nil))
	post := func(_ context.Context, p gatewayplugin.PostCardParams) (gatewayplugin.PostCardResult, error) {
		asked = append(asked, p)
		return gatewayplugin.PostCardResult{}, answer
	}
	if err := a.postReportCard(ctx, st, post, it, rec); err == nil {
		t.Fatal("a card that was refused is no success")
	}
	if len(owedCards(t, st)) != 1 {
		t.Fatal("a card that was refused has to stay owed")
	}
	answer = nil
	if err := a.postReportCard(ctx, st, post, it, owedCards(t, st)[0]); err != nil {
		t.Fatal(err)
	}
	if n := len(owedCards(t, st)); n != 0 {
		t.Fatalf("%d cards owed after it was posted", n)
	}
	if len(asked) != 2 || asked[0].TopicID != "main-topic" || asked[1].TopicID != "main-topic" {
		t.Fatalf("expected two tries in the main topic, got %+v", asked)
	}
	// The gateway keeps the failure of an operation for days, and updates the card of a key it knows.
	if asked[0].CardKey != asked[1].CardKey || asked[0].OperationID == asked[1].OperationID {
		t.Fatalf("a second try needs the same card and a new operation: %+v", asked)
	}
	for _, id := range []string{asked[0].CardKey, asked[0].OperationID} {
		if !gatewayCardKey.MatchString(id) {
			t.Fatalf("the gateway does not take %q", id)
		}
	}
	if n := len([]rune(asked[0].Title)); n > 200 {
		t.Fatalf("title of %d characters; the gateway takes 200", n)
	}
}

func TestReportCardIsDueOncePerStop(t *testing.T) {
	ctx := context.Background()
	_, st := newD2cTestApp(t)
	seedD2cIteration(t, st, "it", "Night")
	if _, _, err := st.CreateTask(ctx, domain.Task{IterationID: "it", ID: "T1", Title: "one", Kind: domain.TaskKindComplete, Source: domain.SourceManual, Status: domain.TaskQueued}, "ev-t1", "human:alice"); err != nil {
		t.Fatal(err)
	}
	tell := func(rec store.CompletionSummaryRecord) {
		t.Helper()
		if got := owedCards(t, st); len(got) != 1 || got[0].ID != rec.ID {
			t.Fatalf("expected the card of stop %d to be owed, got %+v", rec.ID, got)
		}
		if err := st.MarkReportCardSent(ctx, rec.ID); err != nil {
			t.Fatal(err)
		}
	}
	tell(stopped(t, st, "it", "waiting_human", "3 wait", 1000))
	stopped(t, st, "it", "waiting_human", "3 wait", 2000)
	if n := len(owedCards(t, st)); n != 0 {
		t.Fatal("the same stop told twice")
	}
	stopped(t, st, "it", "waiting_human", "2 wait", 3000)
	if n := len(owedCards(t, st)); n != 0 {
		t.Fatal("the person took one of three, which is no news to them")
	}
	tell(stopped(t, st, "it", "outside_time_window", "a night", 4000))
	if _, _, err := st.CreateAttempt(ctx, domain.TaskAttempt{IterationID: "it", TaskID: "T1", AttemptNo: 1, Role: domain.RoleWorker, AgentID: "w", Status: domain.AttemptRunning, StartedAt: 5000}, "ev-a1", "plugin:iteration"); err != nil {
		t.Fatal(err)
	}
	tell(stopped(t, st, "it", "outside_time_window", "next night", 6000))
}

func TestReportCardSpeaksThePersonsLanguageAfterARestart(t *testing.T) {
	ctx, dir := context.Background(), t.TempDir()
	open := func() *App {
		a := New(Options{Now: func() time.Time { return time.Unix(1735450000, 0) }})
		if err := a.initStorage(ctx, dir); err != nil {
			t.Fatal(err)
		}
		return a
	}
	a := open()
	if _, err := a.handleViewSync(ctx, humanViewReq("ui.sync", map[string]any{"locale": "en-US"})); err != nil {
		t.Fatal(err)
	}
	if err := a.closeStorage(); err != nil {
		t.Fatal(err)
	}
	a = open()
	defer func() { _ = a.closeStorage() }()
	st, err := a.Store()
	if err != nil {
		t.Fatal(err)
	}
	seedD2cIteration(t, st, "it", "Night")
	it, _ := st.GetIteration(ctx, "it")
	card := a.reportCard(ctx, it, stopped(t, st, "it", runprofile.StopReasonGrantRevoked, "k", 1000))
	if card.Title != "Iteration update: Night" || card.Rows[1].Value != "The startup authorization was taken back" {
		t.Fatalf("not in the language the page was in: %+v", card)
	}
	if card.Tone != gatewayplugin.CardToneWarning {
		t.Fatalf("a stop that waits for the person is a warning, got %s", card.Tone)
	}
}

func TestUsagePageCountsEveryCallOfTheMainAgent(t *testing.T) {
	ctx := context.Background()
	_, st := newD2cTestApp(t)
	seedD2cIteration(t, st, "it", "Night")
	if _, _, err := st.CreateRetrospectiveRun(ctx, store.RetrospectiveRun{IterationID: "it", OperationID: "retro-1", AgentID: "mgr"}); err != nil {
		t.Fatal(err)
	}
	loc, err := time.LoadLocation("Asia/Shanghai")
	if err != nil {
		t.Fatal(err)
	}
	today := limits.LocalDayKey(time.UnixMilli(st.NowMs()), loc)
	count := func(day string) int {
		t.Helper()
		list, n, err := st.ListManagerInvocations(ctx, "it", day, loc, 50)
		if err != nil || len(list) != n {
			t.Fatalf("ListManagerInvocations: %d of %d, %v", len(list), n, err)
		}
		return n
	}
	if n := count(today); n != 0 {
		t.Fatalf("a retrospective that has not begun counted %d", n)
	}
	if _, err := st.BindRetrospectiveTopic(ctx, "it", 1, "topic-retro", "turn-1"); err != nil {
		t.Fatal(err)
	}
	if n := count(today); n != 1 {
		t.Fatalf("one retrospective, %d calls", n)
	}
	if n := count("2024-01-01"); n != 0 {
		t.Fatalf("counted on another day: %d", n)
	}
}
