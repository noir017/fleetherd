package planreview

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"sort"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

var (
	ErrInvalidPlanInput     = errors.New("invalid plan input")
	ErrHumanActorRequired   = errors.New("human actor is required to decide plan version")
	ErrPlanNotApproved      = errors.New("plan version is not approved")
)

const (
	TriggerFirstReview       = "first_review"
	TriggerEveryChange       = "every_change"
	TriggerDirectionChanged  = "direction_changed"
	TriggerUserTaskCancelled = "user_task_cancelled"
	TriggerScopeExpanded     = "scope_expanded"
)

type TaskSnapshot struct {
	ID                 string            `json:"id"`
	Title              string            `json:"title"`
	Description        string            `json:"description,omitempty"`
	AcceptanceCriteria string            `json:"acceptanceCriteria,omitempty"`
	Kind               domain.TaskKind   `json:"kind,omitempty"`
	Source             domain.TaskSource `json:"source,omitempty"`
	Priority           int               `json:"priority,omitempty"`
	Status             domain.TaskStatus `json:"status,omitempty"`
	UserAssigned       bool              `json:"userAssigned,omitempty"`
}

func (t TaskSnapshot) IsUserAssigned() bool {
	return t.UserAssigned || t.Source == domain.SourceManual
}

type EdgeSnapshot struct {
	TaskID          string `json:"taskId"`
	DependsOnTaskID string `json:"dependsOnTaskId"`
}

type ScopeSnapshot struct {
	Agents   []string `json:"agents,omitempty"`
	Roots    []string `json:"roots,omitempty"`
	Purposes []string `json:"purposes,omitempty"`
	Commands []string `json:"commands,omitempty"`
}

type PlanSnapshot struct {
	Direction string         `json:"direction"`
	Tasks     []TaskSnapshot `json:"tasks"`
	Edges     []EdgeSnapshot `json:"edges,omitempty"`
	Scope     ScopeSnapshot  `json:"scope,omitempty"`
}

type PlanDiff struct {
	DirectionChanged   bool           `json:"directionChanged,omitempty"`
	PreviousDirection  string         `json:"previousDirection,omitempty"`
	NextDirection      string         `json:"nextDirection,omitempty"`
	AddedTasks         []string       `json:"addedTasks,omitempty"`
	UpdatedTasks       []string       `json:"updatedTasks,omitempty"`
	RemovedTasks       []string       `json:"removedTasks,omitempty"`
	CancelledTasks     []string       `json:"cancelledTasks,omitempty"`
	CancelledUserTasks []string       `json:"cancelledUserTasks,omitempty"`
	AddedEdges         []EdgeSnapshot `json:"addedEdges,omitempty"`
	RemovedEdges       []EdgeSnapshot `json:"removedEdges,omitempty"`
	ScopeExpanded      bool           `json:"scopeExpanded,omitempty"`
	ExpandedAgents     []string       `json:"expandedAgents,omitempty"`
	ExpandedRoots      []string       `json:"expandedRoots,omitempty"`
	ExpandedPurposes   []string       `json:"expandedPurposes,omitempty"`
	ExpandedCommands   []string       `json:"expandedCommands,omitempty"`
}

func normalizeStringList(items []string) []string {
	if len(items) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(items))
	out := make([]string, 0, len(items))
	for _, raw := range items {
		v := strings.TrimSpace(raw)
		if v == "" {
			continue
		}
		if _, dup := seen[v]; dup {
			continue
		}
		seen[v] = struct{}{}
		out = append(out, v)
	}
	sort.Strings(out)
	if len(out) == 0 {
		return nil
	}
	return out
}

func normalizeSnapshot(in PlanSnapshot) PlanSnapshot {
	out := PlanSnapshot{
		Direction: strings.TrimSpace(in.Direction),
		Tasks:     make([]TaskSnapshot, len(in.Tasks)),
		Edges:     make([]EdgeSnapshot, len(in.Edges)),
		Scope: ScopeSnapshot{
			Agents:   normalizeStringList(in.Scope.Agents),
			Roots:    normalizeStringList(in.Scope.Roots),
			Purposes: normalizeStringList(in.Scope.Purposes),
			Commands: normalizeStringList(in.Scope.Commands),
		},
	}
	for i, t := range in.Tasks {
		if t.Kind == "" {
			t.Kind = domain.TaskKindComplete
		}
		if t.Source == "" {
			t.Source = domain.SourceGoal
		}
		if t.Status == "" {
			t.Status = domain.TaskQueued
		}
		if t.Source == domain.SourceManual {
			t.UserAssigned = true
		}
		out.Tasks[i] = t
	}
	sort.Slice(out.Tasks, func(i, j int) bool {
		return out.Tasks[i].ID < out.Tasks[j].ID
	})
	copy(out.Edges, in.Edges)
	sort.Slice(out.Edges, func(i, j int) bool {
		if out.Edges[i].TaskID != out.Edges[j].TaskID {
			return out.Edges[i].TaskID < out.Edges[j].TaskID
		}
		return out.Edges[i].DependsOnTaskID < out.Edges[j].DependsOnTaskID
	})
	return out
}

// ComputeSnapshotFingerprint computes a deterministic SHA-256 over direction, tasks, edges, and scope.
func ComputeSnapshotFingerprint(in PlanSnapshot) string {
	s := normalizeSnapshot(in)
	h := sha256.New()
	_, _ = fmt.Fprintf(h, "dir:%d:%s\n", len(s.Direction), s.Direction)
	for _, t := range s.Tasks {
		_, _ = fmt.Fprintf(
			h,
			"task:%s|%s|%s|%s|%s|%s|%d|%s|%t\n",
			t.ID, t.Title, t.Description, t.AcceptanceCriteria,
			t.Kind, t.Source, t.Priority, t.Status, t.IsUserAssigned(),
		)
	}
	for _, e := range s.Edges {
		_, _ = fmt.Fprintf(h, "edge:%s->%s\n", e.DependsOnTaskID, e.TaskID)
	}
	_, _ = fmt.Fprintf(h, "scope:agents=%s|roots=%s|purposes=%s|commands=%s\n",
		strings.Join(s.Scope.Agents, ","),
		strings.Join(s.Scope.Roots, ","),
		strings.Join(s.Scope.Purposes, ","),
		strings.Join(s.Scope.Commands, ","),
	)
	return hex.EncodeToString(h.Sum(nil))
}

func taskSignature(t TaskSnapshot) string {
	return fmt.Sprintf("%s|%s|%s|%s|%s|%d|%s|%t",
		t.Title, t.Description, t.AcceptanceCriteria, t.Kind, t.Source, t.Priority, t.Status, t.IsUserAssigned())
}

func isCancelledStatus(st domain.TaskStatus) bool {
	return st == domain.TaskCancelled || st == domain.TaskSkipped
}

func setAdditions(base, next []string) []string {
	if len(next) == 0 {
		return nil
	}
	existing := make(map[string]struct{}, len(base))
	for _, v := range base {
		existing[v] = struct{}{}
	}
	var added []string
	for _, v := range next {
		if _, ok := existing[v]; !ok {
			added = append(added, v)
		}
	}
	sort.Strings(added)
	return added
}

// DiffSnapshots computes the structured diff between a base approved plan (may be nil) and a proposed plan.
func DiffSnapshots(base *PlanSnapshot, nextRaw PlanSnapshot) PlanDiff {
	next := normalizeSnapshot(nextRaw)
	if base == nil {
		diff := PlanDiff{NextDirection: next.Direction}
		for _, t := range next.Tasks {
			diff.AddedTasks = append(diff.AddedTasks, t.ID)
		}
		diff.AddedEdges = append(diff.AddedEdges, next.Edges...)
		return diff
	}

	prev := normalizeSnapshot(*base)
	diff := PlanDiff{
		PreviousDirection: prev.Direction,
		NextDirection:     next.Direction,
		DirectionChanged:  prev.Direction != next.Direction,
	}

	prevTasks := make(map[string]TaskSnapshot, len(prev.Tasks))
	for _, t := range prev.Tasks {
		prevTasks[t.ID] = t
	}
	nextTasks := make(map[string]TaskSnapshot, len(next.Tasks))
	for _, t := range next.Tasks {
		nextTasks[t.ID] = t
	}

	for _, t := range next.Tasks {
		old, existed := prevTasks[t.ID]
		if !existed {
			diff.AddedTasks = append(diff.AddedTasks, t.ID)
			continue
		}
		if isCancelledStatus(t.Status) && !isCancelledStatus(old.Status) {
			diff.CancelledTasks = append(diff.CancelledTasks, t.ID)
			if old.IsUserAssigned() {
				diff.CancelledUserTasks = append(diff.CancelledUserTasks, t.ID)
			}
			continue
		}
		if taskSignature(old) != taskSignature(t) {
			diff.UpdatedTasks = append(diff.UpdatedTasks, t.ID)
		}
	}

	for _, old := range prev.Tasks {
		if _, stillPresent := nextTasks[old.ID]; !stillPresent {
			diff.RemovedTasks = append(diff.RemovedTasks, old.ID)
			if old.IsUserAssigned() && !isCancelledStatus(old.Status) {
				diff.CancelledUserTasks = append(diff.CancelledUserTasks, old.ID)
			}
		}
	}

	prevEdges := make(map[EdgeSnapshot]struct{}, len(prev.Edges))
	for _, e := range prev.Edges {
		prevEdges[e] = struct{}{}
	}
	nextEdges := make(map[EdgeSnapshot]struct{}, len(next.Edges))
	for _, e := range next.Edges {
		nextEdges[e] = struct{}{}
		if _, ok := prevEdges[e]; !ok {
			diff.AddedEdges = append(diff.AddedEdges, e)
		}
	}
	for _, e := range prev.Edges {
		if _, ok := nextEdges[e]; !ok {
			diff.RemovedEdges = append(diff.RemovedEdges, e)
		}
	}

	diff.ExpandedAgents = setAdditions(prev.Scope.Agents, next.Scope.Agents)
	diff.ExpandedRoots = setAdditions(prev.Scope.Roots, next.Scope.Roots)
	diff.ExpandedPurposes = setAdditions(prev.Scope.Purposes, next.Scope.Purposes)
	diff.ExpandedCommands = setAdditions(prev.Scope.Commands, next.Scope.Commands)
	diff.ScopeExpanded = len(diff.ExpandedAgents) > 0 ||
		len(diff.ExpandedRoots) > 0 ||
		len(diff.ExpandedPurposes) > 0 ||
		len(diff.ExpandedCommands) > 0

	sort.Strings(diff.CancelledUserTasks)
	return diff
}

// EvaluateReview determines whether a proposed plan version requires human confirmation
// under the configured review policy and hard escalation rules.
func EvaluateReview(policy store.PlanReviewPolicy, hasHumanApproval bool, diff PlanDiff) (bool, []string) {
	var reasons []string
	// Hard triggers ALWAYS require human confirmation under all policies (including auto and post-first-review).
	if diff.DirectionChanged {
		reasons = append(reasons, TriggerDirectionChanged)
	}
	if len(diff.CancelledUserTasks) > 0 {
		reasons = append(reasons, TriggerUserTaskCancelled)
	}
	if diff.ScopeExpanded {
		reasons = append(reasons, TriggerScopeExpanded)
	}

	switch policy {
	case store.PlanReviewEveryChange:
		reasons = append(reasons, TriggerEveryChange)
	case store.PlanReviewFirstReview, "":
		if !hasHumanApproval {
			reasons = append(reasons, TriggerFirstReview)
		}
	case store.PlanReviewAuto:
		// In-scope changes auto-approve; hard triggers above still apply.
	}

	return len(reasons) > 0, reasons
}
