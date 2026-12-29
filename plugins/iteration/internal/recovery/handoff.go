package recovery

import (
	"context"
	"fmt"
	"strings"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"
)

// InspectSite captures the preserved workspace, git state, artifacts, and prior attempt summary
// so a successor candidate knows exactly what was already completed.
func (m *Manager) InspectSite(ctx context.Context, req HandleFailureRequest) SiteSnapshot {
	snap := SiteSnapshot{
		IterationID:       req.IterationID,
		TaskID:            req.TaskID,
		PreviousAttemptNo: req.AttemptNo,
		PreviousAgentID:   req.AgentID,
		PreviousTopicID:   req.TopicID,
		Host:              req.Host,
		Cwd:               req.Cwd,
		WorktreeRelPath:   req.WorktreeRel,
	}

	// Fill missing context from persisted attempt session & worktree records.
	if req.AttemptNo > 0 {
		if sess, err := m.store.GetAttemptSession(ctx, req.IterationID, req.TaskID, req.AttemptNo); err == nil {
			if snap.PreviousTopicID == "" {
				snap.PreviousTopicID = sess.TopicID
			}
			if snap.Host == "" {
				snap.Host = sess.Host
			}
			if snap.Cwd == "" {
				snap.Cwd = sess.Cwd
			}
			if snap.WorktreeRelPath == "" {
				snap.WorktreeRelPath = sess.WorktreeRelPath
			}
			if snap.PreviousSummary == "" {
				snap.PreviousSummary = sess.ReceiptSummary
			}
		}
		if wt, err := m.store.GetWorktreeByAttempt(ctx, req.IterationID, req.TaskID, req.AttemptNo); err == nil {
			if snap.Cwd == "" {
				snap.Cwd = wt.WorktreeAbs
			}
			if snap.WorktreeRelPath == "" {
				snap.WorktreeRelPath = wt.WorktreeRel
			}
			if snap.Host == "" {
				snap.Host = wt.Host
			}
		}
		if att, err := m.store.GetAttempt(ctx, req.IterationID, req.TaskID, req.AttemptNo); err == nil {
			if snap.PreviousSummary == "" {
				snap.PreviousSummary = att.Summary
			}
		}
	}

	if arts, err := m.store.ListArtifacts(ctx, req.IterationID, req.TaskID); err == nil && len(arts) > 0 {
		snap.Artifacts = make([]string, 0, len(arts))
		for _, a := range arts {
			label := a.RefID
			if a.RelPath != "" {
				label = fmt.Sprintf("%s (%s: %s)", a.RefID, a.Kind, a.RelPath)
			} else if a.CommitSHA != "" {
				label = fmt.Sprintf("%s (%s: %s)", a.RefID, a.Kind, a.CommitSHA)
			} else if a.LinkURL != "" {
				label = fmt.Sprintf("%s (%s: %s)", a.RefID, a.Kind, a.LinkURL)
			}
			snap.Artifacts = append(snap.Artifacts, label)
		}
	}

	if m.ws == nil || strings.TrimSpace(snap.Cwd) == "" {
		return snap
	}

	host := snap.Host
	if host == "" {
		host = "local"
	}
	grant := m.store.ResolveIterationGrant(ctx, req.IterationID, "", "", "")
	opened, err := m.ws.Open(ctx, gatewayplugin.WorkspaceOpenParams{
		Host:    host,
		Root:    snap.Cwd,
		GrantID: grant.GrantID,
	})
	if err != nil {
		snap.InspectionNote = fmt.Sprintf("workspace inspection unavailable: %v", err)
		return snap
	}
	defer func() {
		_, _ = m.ws.Close(ctx, gatewayplugin.WorkspaceCloseParams{WorkspaceRef: opened.WorkspaceRef})
	}()

	if headRes, err := m.ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
		WorkspaceRef: opened.WorkspaceRef,
		Args:         []string{"rev-parse", "--short", "HEAD"},
		GrantID:      grant.GrantID,
	}); err == nil && exitCodeZero(headRes.ExitCode) {
		snap.GitHead = strings.TrimSpace(headRes.Stdout)
	}
	if statusRes, err := m.ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
		WorkspaceRef: opened.WorkspaceRef,
		Args:         []string{"status", "--porcelain"},
		GrantID:      grant.GrantID,
	}); err == nil && exitCodeZero(statusRes.ExitCode) {
		snap.GitStatus = strings.TrimSpace(statusRes.Stdout)
	}
	if logRes, err := m.ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
		WorkspaceRef: opened.WorkspaceRef,
		Args:         []string{"log", "-n", "5", "--oneline"},
		GrantID:      grant.GrantID,
	}); err == nil && exitCodeZero(logRes.ExitCode) {
		for _, line := range strings.Split(strings.TrimSpace(logRes.Stdout), "\n") {
			if l := strings.TrimSpace(line); l != "" {
				snap.RecentCommits = append(snap.RecentCommits, l)
			}
		}
	}
	return snap
}

func exitCodeZero(code *int) bool {
	return code != nil && *code == 0
}

// FormatHandoffBrief builds the structured handoff instructions for the successor candidate.
func FormatHandoffBrief(snap SiteSnapshot, fromAgent, toAgent, reason string) string {
	var b strings.Builder
	b.WriteString("## Handoff Context (Continue Existing Work)\n")
	fmt.Fprintf(&b, "- Previous agent `%s` stopped (%s); `%s` is taking over from attempt #%d.\n",
		fromAgent, reason, toAgent, snap.PreviousAttemptNo)
	if snap.Cwd != "" {
		fmt.Fprintf(&b, "- Preserved working directory: `%s`\n", snap.Cwd)
	}
	if snap.PreviousTopicID != "" {
		fmt.Fprintf(&b, "- Prior conversation reference: `%s`\n", snap.PreviousTopicID)
	}
	if snap.PreviousSummary != "" {
		fmt.Fprintf(&b, "- Prior progress summary: %s\n", snap.PreviousSummary)
	}
	if snap.GitHead != "" {
		fmt.Fprintf(&b, "- Current Git HEAD: `%s`\n", snap.GitHead)
	}
	if len(snap.RecentCommits) > 0 {
		b.WriteString("- Recent commits:\n")
		for _, c := range snap.RecentCommits {
			fmt.Fprintf(&b, "  - %s\n", c)
		}
	}
	if snap.GitStatus != "" {
		b.WriteString("- Uncommitted workspace changes:\n")
		for _, line := range strings.Split(snap.GitStatus, "\n") {
			if l := strings.TrimSpace(line); l != "" {
				fmt.Fprintf(&b, "  - %s\n", l)
			}
		}
	}
	if len(snap.Artifacts) > 0 {
		b.WriteString("- Existing artifacts:\n")
		for _, a := range snap.Artifacts {
			fmt.Fprintf(&b, "  - %s\n", a)
		}
	}
	b.WriteString("- **Instruction**: Inspect the preserved workspace, git history, and existing artifacts first to verify what is already completed. Continue only the remaining unfinished work; do NOT redo completed steps.\n")
	return b.String()
}
