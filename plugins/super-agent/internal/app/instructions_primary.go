package app

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strings"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/super-agent/internal/store"
)

// DefaultBehavioralInstructions is used when the operator has not saved custom behavioral instructions yet.
const DefaultBehavioralInstructions = "这是 Super Agent 管家话题，用户在这里交办任务和询问进展。\n" +
	"查看可用操作：运行 `fleetherd plugin-actions super-agent`；调用操作：运行 `fleetherd plugin-call super-agent <action> [json]`（无命令行、走外部 MCP 的会话改用 `plugins` 工具，传 `op: \"actions\"` / `op: \"call\"` 与 `plugin: \"super-agent\"`）。\n" +
	"用户交办的任务通过 `tasks.delegate` 创建普通话题并跟进。"

func instrDeliveredKey(topicID string) string {
	return "instr_delivered:" + store.CanonicalConversationKey(topicID)
}

func instrDeliveredValue(agentID, fingerprint string) string {
	agentID = strings.TrimSpace(agentID)
	if agentID == "" {
		return fingerprint
	}
	return agentID + "|" + fingerprint
}

func formatInstructionsBlock(content string) string {
	trimmed := strings.TrimSpace(content)
	if trimmed == "" {
		return ""
	}
	return "[Behavioral Instructions]\n" + trimmed
}

func prependInstructions(block, body string) string {
	if strings.TrimSpace(block) == "" {
		return body
	}
	if strings.TrimSpace(body) == "" {
		return block
	}
	return block + "\n\n" + body
}

func (a *App) currentInstructions() sdk.ActiveInstructionsView {
	a.mu.RLock()
	defer a.mu.RUnlock()
	return a.instructions
}

// effectiveInstructions refreshes the gateway's active (confirmed) instructions and returns the
// effective text and a stable version fingerprint. Unconfirmed proposals are never returned.
func (a *App) effectiveInstructions(ctx context.Context) (string, string) {
	a.refreshInstructions(ctx)
	instr := a.currentInstructions()
	if trimmed := strings.TrimSpace(instr.Content); trimmed != "" {
		sha := strings.TrimSpace(instr.SHA256)
		if sha == "" {
			sum := sha256.Sum256([]byte(trimmed))
			sha = hex.EncodeToString(sum[:])
		}
		return trimmed, fmt.Sprintf("v%d:%s", instr.ActiveVersion, sha)
	}
	if instr.ActiveVersion == 0 {
		sum := sha256.Sum256([]byte(DefaultBehavioralInstructions))
		return DefaultBehavioralInstructions, "v0:default:" + hex.EncodeToString(sum[:])
	}
	return "", ""
}

// instructionsForNewSession returns the formatted instructions block and fingerprint for a brand-new session.
func (a *App) instructionsForNewSession(ctx context.Context) (string, string) {
	content, fp := a.effectiveInstructions(ctx)
	if content == "" {
		return "", ""
	}
	return formatInstructionsBlock(content), fp
}

// instructionsForTopic returns the formatted instructions block and fingerprint if this topic has not yet
// received the current active instruction version in its current session (for the target agent).
func (a *App) instructionsForTopic(ctx context.Context, topicID, agentID string) (string, string) {
	topicID = strings.TrimSpace(topicID)
	if topicID == "" {
		return "", ""
	}
	content, fp := a.effectiveInstructions(ctx)
	if content == "" {
		return "", ""
	}
	want := instrDeliveredValue(agentID, fp)
	if st, err := a.requireStore(); err == nil {
		if prev, ok, merr := st.GetMeta(ctx, instrDeliveredKey(topicID)); merr == nil && ok && prev == want {
			return "", ""
		}
	}
	return formatInstructionsBlock(content), fp
}

func (a *App) markInstructionsDelivered(ctx context.Context, topicID, agentID, fingerprint string) {
	topicID = strings.TrimSpace(topicID)
	if topicID == "" || fingerprint == "" {
		return
	}
	if st, err := a.requireStore(); err == nil {
		_ = st.SetMeta(ctx, instrDeliveredKey(topicID), instrDeliveredValue(agentID, fingerprint))
	}
}

func (a *App) clearInstructionsDelivered(ctx context.Context, topicID string) {
	topicID = strings.TrimSpace(topicID)
	if topicID == "" {
		return
	}
	if st, err := a.requireStore(); err == nil {
		_ = st.SetMeta(ctx, instrDeliveredKey(topicID), "")
	}
}

// handlePrimaryTopicInbound handles topic.inbound events belonging to the pinned primary topic.
// Returns true if the event belonged to the primary topic.
func (a *App) handlePrimaryTopicInbound(ctx context.Context, ev sdk.PluginEvent) bool {
	var inb sdk.TopicInboundMessage
	if err := json.Unmarshal(ev.Data, &inb); err != nil || inb.TopicID == "" {
		return false
	}
	primaryID := a.primaryTopicID()
	if primaryID == "" || !store.SameTopicID(inb.TopicID, primaryID) {
		return false
	}
	a.dispatchPrimaryInbound(ctx, inb)
	return true
}

// replayPendingPrimaryInbounds drains any unconsumed inbound messages queued on the primary topic while the plugin was offline.
func (a *App) replayPendingPrimaryInbounds(ctx context.Context) {
	p := a.currentPlugin()
	primaryID := a.primaryTopicID()
	if p == nil || primaryID == "" || !p.HasCapability(sdk.CapabilityTopicsManage) {
		return
	}
	got, err := p.GetTopic(ctx, sdk.GetTopicParams{TopicID: primaryID})
	if err != nil {
		a.logf("replay primary pending inbound failed: %v", err)
		return
	}
	for _, inb := range got.PendingInbound {
		if inb.Consumed || inb.InboundID == "" {
			continue
		}
		if inb.TopicID == "" {
			inb.TopicID = primaryID
		}
		a.dispatchPrimaryInbound(ctx, inb)
	}
}

func (a *App) dispatchPrimaryInbound(ctx context.Context, inb sdk.TopicInboundMessage) {
	if inb.Consumed || inb.TopicID == "" || inb.InboundID == "" {
		return
	}
	p := a.currentPlugin()
	if p == nil || !p.HasCapability(sdk.CapabilityTopicsManage) {
		return
	}

	a.primaryInboundMu.Lock()
	defer a.primaryInboundMu.Unlock()

	if a.primaryDispatched != nil && a.primaryDispatched[inb.InboundID] {
		return
	}
	st, _ := a.requireStore()
	receiptID := "primary_inbound:" + inb.InboundID
	if st != nil {
		if prev, ok, err := st.GetMeta(ctx, receiptID); err == nil && ok && prev == "1" {
			return
		}
	}

	roles := a.resolvedRoles()
	instrBlock, fp := a.instructionsForTopic(ctx, inb.TopicID, roles.Main.Agent)
	res, err := p.SendTopicMessage(ctx, sdk.SendTopicMessageParams{
		OperationID:  "primary-inbound:" + inb.InboundID,
		TopicID:      inb.TopicID,
		InboundID:    inb.InboundID,
		Instructions: instrBlock,
		AgentID:      roles.Main.Agent,
		Model:        roles.Main.Model,
		Effort:       roles.Main.Effort,
	})
	if err != nil {
		a.logf("dispatch primary inbound %s failed: %v", inb.InboundID, err)
		return
	}

	if a.primaryDispatched == nil {
		a.primaryDispatched = make(map[string]bool)
	}
	if len(a.primaryDispatched) >= 512 {
		clear(a.primaryDispatched)
	}
	a.primaryDispatched[inb.InboundID] = true
	if st != nil {
		_ = st.SetMeta(ctx, receiptID, "1")
		_, _, _ = st.RecordReceipt(ctx, store.Receipt{
			ID:     receiptID,
			Kind:   "primary_inbound",
			Target: inb.TopicID,
			Status: firstNonEmpty(res.Status, "started"),
			Detail: truncateSummary(inb.Text, 120),
		})
	}
	if !res.Deduplicated && fp != "" {
		a.markInstructionsDelivered(ctx, inb.TopicID, firstNonEmpty(res.AgentID, roles.Main.Agent), fp)
	}
}
