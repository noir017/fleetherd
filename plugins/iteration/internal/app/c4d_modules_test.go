package app

import (
	"context"
	"encoding/json"
	"path/filepath"
	"testing"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/landing"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func TestC4dLandingConfigAndHookRegistration(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(ctx, filepath.Join(t.TempDir(), "data"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })

	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID:               "iter-c4d",
		Title:            "C4d RPC test",
		Status:           domain.IterationRunning,
		MaxConcurrency:   2,
		VerificationMode: domain.VerifyNone,
	}, "ev-init", "test"); err != nil {
		t.Fatal(err)
	}

	a := New(Options{})
	a.store = st

	// Set config via RPC handler.
	setRaw, _ := json.Marshal(landing.Config{
		IterationID:     "iter-c4d",
		Host:            "local",
		RepoRoot:        "/tmp/example-repo",
		TargetRef:       "main",
		GrantID:         "grant-1",
		PrepareCommands: []string{"echo prep"},
		CheckCommands:   []string{"echo check"},
		PostCommands:    []string{"echo post"},
		PushEnabled:     false,
	})
	if _, err := a.handleLandingConfigSet(ctx, setRaw); err != nil {
		t.Fatalf("handleLandingConfigSet: %v", err)
	}

	// Get config via RPC handler.
	getRaw, _ := json.Marshal(map[string]any{"iterationId": "iter-c4d"})
	got, err := a.handleLandingConfigGet(ctx, getRaw)
	if err != nil {
		t.Fatalf("handleLandingConfigGet: %v", err)
	}
	m, ok := got.(map[string]any)
	if !ok || m["found"] != true {
		t.Fatalf("expected found=true, got %#v", got)
	}

	// Startup hook runs cleanly and lists empty runs.
	if err := a.initC4dLanding(ctx, nil); err != nil {
		t.Fatalf("initC4dLanding: %v", err)
	}
	listRaw, _ := json.Marshal(map[string]any{"iterationId": "iter-c4d"})
	listed, err := a.handleLandingList(ctx, listRaw)
	if err != nil {
		t.Fatalf("handleLandingList: %v", err)
	}
	lm, ok := listed.(map[string]any)
	if !ok {
		t.Fatalf("unexpected list response: %#v", listed)
	}
	runs, ok := lm["runs"].([]landing.RunView)
	if !ok || len(runs) != 0 {
		t.Fatalf("expected 0 runs, got %#v", lm["runs"])
	}
}
