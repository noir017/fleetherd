package handoff

import (
	"fmt"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/worktree"
)

// FormatPromptInputs renders a compact, deterministic summary-and-path block for direct prerequisites.
// Materialized files are placed read-only under worktree.StagedInputsRel (or referenced in place when already in the working tree).
func FormatPromptInputs(in TaskInputs) string {
	if len(in.Prerequisites) == 0 && !in.NeedsRecheck && len(in.Warnings) == 0 {
		return ""
	}
	var b strings.Builder
	b.WriteString("Direct prerequisite outputs (accepted versions only; each at the path given, relative to your working directory; what lies under " + worktree.StagedInputsRel + "/ is read-only — do not modify or commit it):\n")
	if in.NeedsRecheck {
		fmt.Fprintf(&b, "- Warning: task marked needs_recheck (source=%s): %s\n", in.RecheckSourceTaskID, in.RecheckReason)
	}
	for _, w := range in.Warnings {
		fmt.Fprintf(&b, "- Warning: %s\n", w)
	}
	for _, p := range in.Prerequisites {
		fmt.Fprintf(&b, "\n### %s (%s, attempt #%d)\n", p.TaskID, p.Title, p.AttemptNo)
		if p.Summary != "" {
			fmt.Fprintf(&b, "Summary: %s\n", p.Summary)
			if p.SummaryTruncated && p.TruncationNote != "" && !strings.Contains(p.Summary, "truncated") {
				fmt.Fprintf(&b, "Note: %s\n", p.TruncationNote)
			}
		} else {
			b.WriteString("Summary: (none)\n")
		}
		if len(p.Artifacts) == 0 {
			b.WriteString("Artifacts: (none)\n")
			continue
		}
		b.WriteString("Artifacts:\n")
		for _, a := range p.Artifacts {
			line := fmt.Sprintf("- [%s]", a.Kind)
			if a.Title != "" {
				line += fmt.Sprintf(" %q", a.Title)
			}
			switch {
			case a.Kind == "git_commit":
				line += fmt.Sprintf(" commit=%s", a.CommitSHA)
			case a.Kind == "link":
				line += fmt.Sprintf(" url=%s", a.LinkURL)
			case a.Oversized:
				if a.StagedPath != "" {
					line += fmt.Sprintf(" path=%s (partial; oversized files in manifest=%s; full readable at: %s)", a.StagedPath, a.ManifestPath, a.ReadablePath)
				} else {
					line += fmt.Sprintf(" oversized (%d bytes; manifest=%s; readable at: %s)", a.SizeBytes, a.ManifestPath, a.ReadablePath)
				}
			case a.InWorkspace && a.StagedPath != "":
				line += fmt.Sprintf(" path=%s (already in working directory)", a.StagedPath)
			case a.StagedPath != "":
				line += fmt.Sprintf(" path=%s (read-only)", a.StagedPath)
			case a.RelPath != "":
				line += fmt.Sprintf(" path=%s", a.RelPath)
			}
			if a.RefID != "" {
				line += fmt.Sprintf(" (refId=%s)", a.RefID)
			}
			if a.NeedsRepair {
				line += fmt.Sprintf(" status=%s (needs_repair: %s)", a.Status, a.LastCheckNote)
			}
			b.WriteString(line + "\n")
		}
	}
	return strings.TrimSpace(b.String())
}
