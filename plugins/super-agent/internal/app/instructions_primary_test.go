package app

import (
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"regexp"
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
	gw := newFakeGateway(t)
	a, cleanup := gw.startApp(t.TempDir(), map[string]any{
		"subscriptions.patrol_enabled": false,
	}, nil)
	defer cleanup()
	a.waitReady(ctx)

	prompt := a.formatDutyBatchPrompt(ctx, a.st, "batch-1", []store.DutyEvent{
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
		"summary",
		"tier",
		"targetTopicId",
		"text",
		"fleetherd plugin-actions super-agent",
		"plugins",
	} {
		if !strings.Contains(prompt, want) {
			t.Errorf("duty batch prompt missing %q:\n%s", want, prompt)
		}
	}

	re := regexp.MustCompile("fleetherd plugin-call super-agent (duty\\.notify|duty\\.intervene) '([^']+)'")
	matches := re.FindAllStringSubmatch(prompt, -1)
	if len(matches) == 0 {
		t.Fatalf("expected copyable JSON examples in duty batch prompt:\n%s", prompt)
	}

	sawUrgentNotify := false
	sawIntervene := false
	for _, m := range matches {
		action, rawJSON := m[1], m[2]
		var parsed map[string]any
		if err := json.Unmarshal([]byte(rawJSON), &parsed); err != nil {
			t.Fatalf("invalid JSON example for %s (%q): %v", action, rawJSON, err)
		}
		switch action {
		case "duty.notify":
			gw.mu.Lock()
			beforeDeliveries := len(gw.deliveries)
			gw.mu.Unlock()

			resAny, err := a.actionDutyNotify(ctx, json.RawMessage(rawJSON), sdk.SessionActionContext{})
			if err != nil {
				t.Fatalf("duty.notify with prompt example %s failed: %v", rawJSON, err)
			}
			res, _ := resAny.(map[string]any)
			tier, _ := parsed["tier"].(string)
			if tier == "" {
				tier = "normal"
			}
			if res["tier"] != tier {
				t.Fatalf("duty.notify example %s: got tier=%v, want %q", rawJSON, res["tier"], tier)
			}
			if tier == "urgent" {
				sawUrgentNotify = true
				if res["delivered"] != true {
					t.Fatalf("urgent duty.notify example did not deliver: %+v", res)
				}
				gw.mu.Lock()
				deliveries := append([]sdk.DeliverTopicMessageParams(nil), gw.deliveries[beforeDeliveries:]...)
				gw.mu.Unlock()
				if len(deliveries) != 1 || !deliveries[0].Urgent || !deliveries[0].NoticeOnly || deliveries[0].Source != "super-agent:duty:urgent" {
					t.Fatalf("urgent duty.notify example did not reach push tier: %+v", deliveries)
				}
			}
		case "duty.intervene":
			sawIntervene = true
			gw.mu.Lock()
			beforeDeliveries := len(gw.deliveries)
			gw.mu.Unlock()

			resAny, err := a.actionDutyIntervene(ctx, json.RawMessage(rawJSON), sdk.SessionActionContext{})
			if err != nil {
				t.Fatalf("duty.intervene with prompt example %s failed: %v", rawJSON, err)
			}
			res, _ := resAny.(map[string]any)
			if res["allowed"] != true {
				t.Fatalf("duty.intervene example %s was not allowed: %+v", rawJSON, res)
			}
			gw.mu.Lock()
			deliveries := append([]sdk.DeliverTopicMessageParams(nil), gw.deliveries[beforeDeliveries:]...)
			gw.mu.Unlock()
			if len(deliveries) != 1 || deliveries[0].TopicID != parsed["targetTopicId"] || deliveries[0].Text != parsed["text"] {
				t.Fatalf("duty.intervene example did not deliver expected payload: %+v", deliveries)
			}
		}
	}
	if !sawUrgentNotify {
		t.Fatalf("expected an urgent duty.notify JSON example in prompt:\n%s", prompt)
	}
	if !sawIntervene {
		t.Fatalf("expected a duty.intervene JSON example in prompt:\n%s", prompt)
	}
}

func TestDefaultBehavioralInstructionsMatchesManifest(t *testing.T) {
	manifestPath := filepath.Join("..", "..", "fleetherd-gateway-plugin.json")
	raw, err := os.ReadFile(manifestPath)
	if err != nil {
		t.Fatalf("ReadFile(%s): %v", manifestPath, err)
	}
	var manifest struct {
		Contributes struct {
			DefaultInstructions string `json:"defaultInstructions"`
		} `json:"contributes"`
	}
	if err := json.Unmarshal(raw, &manifest); err != nil {
		t.Fatalf("Unmarshal manifest: %v", err)
	}
	if manifest.Contributes.DefaultInstructions != DefaultBehavioralInstructions {
		t.Fatalf("manifest defaultInstructions differs from DefaultBehavioralInstructions:\nmanifest=%q\ncode=%q",
			manifest.Contributes.DefaultInstructions, DefaultBehavioralInstructions)
	}
	if strings.Contains(DefaultBehavioralInstructions, "这是 Super Agent 管家话题") {
		t.Fatalf("DefaultBehavioralInstructions must not claim the current session is the primary topic: %q", DefaultBehavioralInstructions)
	}
	if !strings.HasPrefix(DefaultBehavioralInstructions, "用户在 Super Agent 管家话题里交办任务和询问进展。") {
		t.Fatalf("unexpected DefaultBehavioralInstructions opening sentence: %q", DefaultBehavioralInstructions)
	}
}
