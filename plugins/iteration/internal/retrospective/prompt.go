package retrospective

import (
	"fmt"
	"sort"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

type briefInput struct {
	Iteration      domain.Iteration
	RunNo          int
	TriggerReasons []string
	Stats          store.RetrospectiveActivityStats
	Tasks          []domain.Task
	Edges          []domain.TaskEdge
	ReworkTriggers []store.ReworkTrigger
	MemoryContext  string
	ExtraNotes     string
}

func buildRetrospectiveBrief(in briefInput) string {
	var b strings.Builder
	fmt.Fprintf(&b, "# Iteration Retrospective (#%d)\n\n", in.RunNo)
	fmt.Fprintf(&b, "- Iteration: `%s` (%s)\n", in.Iteration.ID, in.Iteration.Title)
	fmt.Fprintf(&b, "- Direction: %s\n", strings.TrimSpace(in.Iteration.Direction))
	fmt.Fprintf(&b, "- Trigger reasons: %s\n", strings.Join(in.TriggerReasons, ", "))
	fmt.Fprintf(&b, "- Snapshot: accepted=%d, attempts=%d, reworks=%d, recent_anomalies=%d\n",
		in.Stats.AcceptedCount, in.Stats.AttemptCount, in.Stats.ReworkCount, in.Stats.AnomalyCount)
	if strings.TrimSpace(in.ExtraNotes) != "" {
		fmt.Fprintf(&b, "- Request note: %s\n", strings.TrimSpace(in.ExtraNotes))
	}

	b.WriteString("\n## Current Tasks\n")
	if len(in.Tasks) == 0 {
		b.WriteString("(none)\n")
	} else {
		depsByTask := make(map[string][]string)
		for _, e := range in.Edges {
			depsByTask[e.TaskID] = append(depsByTask[e.TaskID], e.DependsOnTaskID)
		}
		tasks := append([]domain.Task(nil), in.Tasks...)
		sort.Slice(tasks, func(i, j int) bool {
			if tasks[i].Priority != tasks[j].Priority {
				return tasks[i].Priority > tasks[j].Priority
			}
			return tasks[i].Seq < tasks[j].Seq
		})
		shown := tasks
		if len(shown) > MaxBriefTasks {
			shown = shown[:MaxBriefTasks]
		}
		for _, t := range shown {
			tag := ""
			if t.Source == domain.SourceManual {
				tag = " [USER-ASSIGNED]"
			}
			deps := ""
			if ds := depsByTask[t.ID]; len(ds) > 0 {
				sort.Strings(ds)
				deps = " deps=[" + strings.Join(ds, ",") + "]"
			}
			wr := ""
			if t.WaitReason != "" {
				wr = " wait=" + t.WaitReason
			}
			fmt.Fprintf(&b, "- `%s` [%s] p=%d src=%s%s%s%s: %s\n",
				t.ID, t.Status, t.Priority, t.Source, tag, deps, wr, trimRunes(t.Title, 120))
		}
		if len(tasks) > len(shown) {
			fmt.Fprintf(&b, "... (%d more tasks omitted)\n", len(tasks)-len(shown))
		}
	}

	if len(in.ReworkTriggers) > 0 {
		b.WriteString("\n## Recent Rework & Failure History\n")
		shown := in.ReworkTriggers
		if len(shown) > MaxBriefReworkTriggers {
			shown = shown[:MaxBriefReworkTriggers]
		}
		for _, rt := range shown {
			fmt.Fprintf(&b, "- task=`%s` source=%s action=%s counted=%v reason=%s\n",
				rt.TaskID, rt.Source, rt.ActionTaken, rt.Counted, trimRunes(rt.Reason, 160))
		}
	}

	if strings.TrimSpace(in.MemoryContext) != "" {
		b.WriteString("\n## Existing Iteration Memory\n")
		b.WriteString(strings.TrimSpace(in.MemoryContext))
		b.WriteString("\n")
	}

	b.WriteString("\n## Instructions\n")
	fmt.Fprintf(&b, "Call `%s` once with:\n", ToolSubmitRetrospective)
	b.WriteString("1. Short report: accomplished (做成什么), blockers (卡在哪), decisionsNeeded (要人定什么), nextSteps (下一步). Keep each item brief.\n")
	b.WriteString("2. Memory updates (`memoryUpdatesJson`): distill experiences, pitfalls, rejection reasons, constraints, or technical decisions with provenance (`sourceRef` / `sourceNote`). Do not overwrite human-owned notes or attempt to alter direction/authorization via memory.\n")
	b.WriteString("3. Repeated rework root causes (`reworkAnalysesJson`): explain why tasks repeatedly reworked and how to prevent recurrence.\n")
	b.WriteString("4. Plan adjustments (`planChangesJson`): merge duplicate tasks, drop obsolete tasks, or reprioritize remaining tasks. Changes within scope apply automatically; cancelling `[USER-ASSIGNED]` tasks or changing direction will wait for human confirmation while approved tasks keep running.\n")
	return b.String()
}

func formatShortReportMarkdown(runNo int, rep ShortReport, planStatus string, escalationReasons []string) string {
	var b strings.Builder
	fmt.Fprintf(&b, "### Retrospective #%d\n", runNo)
	if strings.TrimSpace(rep.Summary) != "" {
		fmt.Fprintf(&b, "%s\n", strings.TrimSpace(rep.Summary))
	}
	writeSection := func(title string, items []string) {
		fmt.Fprintf(&b, "\n**%s**\n", title)
		if len(items) == 0 {
			b.WriteString("- 无\n")
			return
		}
		for _, item := range items {
			fmt.Fprintf(&b, "- %s\n", item)
		}
	}
	writeSection("做成什么", rep.Accomplished)
	writeSection("卡在哪", rep.Blockers)
	writeSection("要人定什么", rep.DecisionsNeeded)
	writeSection("下一步", rep.NextSteps)
	if len(rep.ReworkCauses) > 0 {
		b.WriteString("\n**反复返工原因**\n")
		for _, rc := range rep.ReworkCauses {
			if rc.Recommendation != "" {
				fmt.Fprintf(&b, "- `%s`: %s（建议：%s）\n", rc.TaskID, rc.RootCause, rc.Recommendation)
			} else {
				fmt.Fprintf(&b, "- `%s`: %s\n", rc.TaskID, rc.RootCause)
			}
		}
	}
	if planStatus == "pending_human" && len(escalationReasons) > 0 {
		fmt.Fprintf(&b, "\n*计划调整待确认：%s（其余已批准任务继续运行）*\n", strings.Join(escalationReasons, ", "))
	}
	return strings.TrimSpace(b.String())
}

func trimRunes(s string, max int) string {
	s = strings.TrimSpace(s)
	if max <= 0 {
		return s
	}
	r := []rune(s)
	if len(r) <= max {
		return s
	}
	if max <= 3 {
		return string(r[:max])
	}
	return string(r[:max-3]) + "..."
}

func sanitizeReportList(items []string) []string {
	out := make([]string, 0, len(items))
	for _, item := range items {
		item = trimRunes(item, MaxReportItemRunes)
		if item == "" {
			continue
		}
		out = append(out, item)
		if len(out) >= MaxReportItemsPerSection {
			break
		}
	}
	return out
}
