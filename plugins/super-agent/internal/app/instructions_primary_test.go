package app

import (
	"context"
	"io"
	"path/filepath"
	"strings"
	"testing"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/super-agent/internal/store"
)

func TestInstructionsDeliveryTracking(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(filepath.Join(t.TempDir(), "sa.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()

	a := New(io.Discard)
	a.st = st

	// 1. Default instructions when activeVersion == 0 and no custom content is saved.
	block, fp := a.instructionsForTopic(ctx, "web:main/primary", "main-butler")
	if !strings.Contains(block, DefaultBehavioralInstructions) {
		t.Fatalf("expected default instructions in block, got %q", block)
	}
	if fp == "" {
		t.Fatal("expected non-empty fingerprint for default instructions")
	}

	// 2. Once marked delivered, second turn on same topic does NOT repeat instructions.
	a.markInstructionsDelivered(ctx, "web:main/primary", "main-butler", fp)
	block2, fp2 := a.instructionsForTopic(ctx, "web:main/primary", "main-butler")
	if block2 != "" || fp2 != "" {
		t.Fatalf("expected empty on second turn, got block=%q fp=%q", block2, fp2)
	}

	// 2b. Switching agent on the same topic re-delivers instructions once, then does not repeat.
	swBlock, swFP := a.instructionsForTopic(ctx, "web:main/primary", "worker-a")
	if !strings.Contains(swBlock, DefaultBehavioralInstructions) || swFP != fp {
		t.Fatalf("expected default instructions after agent switch, got block=%q fp=%q", swBlock, swFP)
	}
	a.markInstructionsDelivered(ctx, "web:main/primary", "worker-a", swFP)
	if again, _ := a.instructionsForTopic(ctx, "web:main/primary", "worker-a"); again != "" {
		t.Fatalf("expected no repeat on second turn for switched agent, got %q", again)
	}

	// 3. Another topic (e.g. work or duty) still receives the instructions on its first turn.
	workBlock, workFP := a.instructionsForTopic(ctx, "web:main/work-1", "worker-a")
	if !strings.Contains(workBlock, DefaultBehavioralInstructions) || workFP != fp {
		t.Fatalf("expected default instructions for work topic, got block=%q fp=%q", workBlock, workFP)
	}
	a.markInstructionsDelivered(ctx, "web:main/work-1", "worker-a", workFP)

	// 4. Version change causes instructions to be delivered once again, then not repeated.
	a.mu.Lock()
	a.instructions = sdk.ActiveInstructionsView{
		ActiveVersion: 1,
		Content:       "Always verify tests before reporting.",
		SHA256:        "sha-v1",
	}
	a.mu.Unlock()

	v1Block, v1FP := a.instructionsForTopic(ctx, "web:main/primary", "worker-a")
	if !strings.Contains(v1Block, "Always verify tests before reporting.") {
		t.Fatalf("expected v1 instructions, got %q", v1Block)
	}
	if v1FP == fp {
		t.Fatal("expected v1 fingerprint to differ from default fingerprint")
	}
	a.markInstructionsDelivered(ctx, "web:main/primary", "worker-a", v1FP)
	if again, _ := a.instructionsForTopic(ctx, "web:main/primary", "worker-a"); again != "" {
		t.Fatalf("expected v1 not to repeat on next turn, got %q", again)
	}

	// 5. Clearing delivered state (session reset) re-delivers current active instructions once.
	a.clearInstructionsDelivered(ctx, "web:main/primary")
	afterReset, _ := a.instructionsForTopic(ctx, "web:main/primary", "worker-a")
	if !strings.Contains(afterReset, "Always verify tests before reporting.") {
		t.Fatalf("expected instructions after session reset, got %q", afterReset)
	}
}

func TestDutyBatchPromptIncludesActionableCommands(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(filepath.Join(t.TempDir(), "sa.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()

	a := New(io.Discard)
	a.st = st

	prompt := a.formatDutyBatchPrompt(ctx, st, "batch-1", []store.DutyEvent{
		{
			Kind:    "patrol_delta",
			TopicID: "web:main/t-1",
			Summary: "Ordinary topic web:main/t-1 has 1 new message(s)",
		},
	})
	for _, want := range []string{
		"fleetherd plugin-call super-agent <action>",
		"duty.notify",
		"duty.intervene",
		"fleetherd plugin-actions super-agent",
		"plugins",
	} {
		if !strings.Contains(prompt, want) {
			t.Errorf("duty batch prompt missing %q:\n%s", want, prompt)
		}
	}
}
