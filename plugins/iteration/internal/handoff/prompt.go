package handoff

import (
	"fmt"
	"strings"
)

// FormatPromptInputs renders a compact, deterministic summary-and-reference block for I08.
// Full artifact contents are never embedded; downstream sessions read them on demand by refId.
func FormatPromptInputs(in TaskInputs) string {
	if len(in.Prerequisites) == 0 && !in.NeedsRecheck && len(in.Warnings) == 0 {
		return ""
	}
	var b strings.Builder
	b.WriteString("Direct prerequisite outputs (accepted versions only; fetch artifact content on demand by refId):\n")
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
			loc := a.RelPath
			if a.Kind == "git_commit" {
				loc = a.CommitSHA
			} else if a.Kind == "link" {
				loc = a.LinkURL
			}
			line := fmt.Sprintf("- [%s] refId=%s", a.Kind, a.RefID)
			if a.Title != "" {
				line += fmt.Sprintf(" title=%q", a.Title)
			}
			if loc != "" {
				line += fmt.Sprintf(" loc=%s", loc)
			}
			if a.NeedsRepair {
				line += fmt.Sprintf(" status=%s (needs_repair: %s)", a.Status, a.LastCheckNote)
			}
			b.WriteString(line + "\n")
		}
	}
	return strings.TrimSpace(b.String())
}
