package planner

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// askAgain is what the main agent has to be asked although the plan is as it left it.
type askAgain struct{ about, instructions string }

// whatToAskAgain: the person sent the main agent's plan back, or with every task done it found the goal not reached or
// gave evidence for it that did not hold. Each is asked once; a turn that came to nothing does not count.
func (m *Manager) whatToAskAgain(ctx context.Context, it domain.Iteration) (*askAgain, error) {
	back, err := m.sentBack(ctx, it)
	if err != nil {
		return nil, err
	}
	if back != nil {
		return &askAgain{
			about: fmt.Sprintf("\n## Your Plan Was Sent Back\nThe person read version %d of your plan and did not approve it; nothing new in it is being done. What they wrote, word for word:\n%s\n",
				back.VersionNo, strings.TrimSpace(back.DecisionNote)),
			instructions: "\n## Instructions\nWork what the person wrote into the plan and submit it again in ONE `iteration_propose_plan` call; it goes through plan review as before. The tasks above that are `pending_approval` are still proposed: change one by giving its id again, drop one with `cancelTaskIdsJson`.\n",
		}, nil
	}
	unmet, since, err := m.unmetGoal(ctx, it)
	if err != nil || unmet == nil {
		return nil, err
	}
	if asked, err := m.askedSince(ctx, it, since); err != nil || asked {
		return nil, err
	}
	if unmet.ClaimedAchieved {
		about := "\n## The Goal Is Not Reached Yet\nYou said the goal is reached, but the evidence did not hold, so it is not taken as reached. What you said:\n" +
			strings.TrimSpace(unmet.Summary) + "\nWhat did not hold: " + unmet.RejectionReason + "\n"
		if missing := missingOf(unmet); len(missing) > 0 {
			about += "What you said is missing:\n- " + strings.Join(missing, "\n- ") + "\n"
		}
		return &askAgain{
			about:        about,
			instructions: "\n## Instructions\nIf the goal is reached, call `iteration_assess_goal` again with evidence that holds: accepted tasks, recorded artifacts, commands that passed. If something is still missing, plan only that: add the tasks that bring it about, under new ids, with explicit dependencies and concrete acceptance criteria, in ONE `iteration_propose_plan` call. Tasks that are accepted stay as they are.\n",
		}, nil
	}
	about := "\n## The Goal Is Not Reached Yet\nEvery task is done, and you found that the goal is not reached. What you said:\n" + strings.TrimSpace(unmet.Summary) + "\n"
	if missing := missingOf(unmet); len(missing) > 0 {
		about += "What is missing:\n- " + strings.Join(missing, "\n- ") + "\n"
	}
	return &askAgain{
		about:        about,
		instructions: "\n## Instructions\nPlan what is missing: add the tasks that bring it about, under new ids, with explicit dependencies and concrete acceptance criteria, in ONE `iteration_propose_plan` call. Stay within the direction. Once they are done, the goal is looked at again. If it turns out to be reached after all, call `iteration_assess_goal` with the evidence instead.\n",
	}, nil
}

// askedSince: the main agent was asked for a plan since then, and its turn ended well.
func (m *Manager) askedSince(ctx context.Context, it domain.Iteration, since int64) (bool, error) {
	n, last, err := m.st.CountManagerInvocationsSince(ctx, it.ID, RunKindDecompose, since-1)
	return n > 0 && it.LastPlannedAt >= last, err
}

// sentBack returns the plan of the main agent that the person sent back and that it was not asked to redo yet.
func (m *Manager) sentBack(ctx context.Context, it domain.Iteration) (*store.PlanVersionRecord, error) {
	versions, err := m.st.ListPlanVersions(ctx, it.ID)
	if err != nil || len(versions) == 0 {
		return nil, err
	}
	last := versions[0]
	if last.Status != store.PlanVersionRejected || !strings.HasPrefix(last.CreatedBy, "agent:") {
		return nil, nil
	}
	if asked, err := m.askedSince(ctx, it, last.DecidedAt); err != nil || asked {
		return nil, err
	}
	return &last, nil
}

func (m *Manager) redoSentBackPlan(ctx context.Context, iterationID string) error {
	it, err := m.st.GetIteration(ctx, iterationID)
	if err != nil {
		return err
	}
	if back, err := m.sentBack(ctx, it); err != nil || back == nil {
		return err
	}
	_, err = m.TriggerPlan(ctx, TriggerRequest{IterationID: iterationID, Reason: "plan_sent_back"})
	return err
}

// unmetGoal returns what the main agent said when it last looked at the goal and found it not reached, or said it was
// reached with evidence that did not hold, while the plan is still the one it looked at, and when it was asked to look.
func (m *Manager) unmetGoal(ctx context.Context, it domain.Iteration) (*store.ManagerGoalAssessment, int64, error) {
	if it.LastPlannedFingerprint != it.PlanFingerprint {
		return nil, 0, nil
	}
	_, looked, err := m.st.CountManagerInvocationsSince(ctx, it.ID, RunKindGoalCheck, 0)
	if err != nil || looked == 0 {
		return nil, 0, err
	}
	all, err := m.st.ListGoalAssessments(ctx, it.ID, 1)
	if err != nil || len(all) == 0 || all[0].VerifiedAchieved || all[0].CreatedAt < looked {
		return nil, 0, err
	}
	return &all[0], looked, nil
}

// GoalLacks is what the main agent said is missing to the goal, in its own words, and why the evidence did not hold when
// it said the goal is reached; "" when there is no such thing.
func (m *Manager) GoalLacks(ctx context.Context, it domain.Iteration) (string, error) {
	unmet, _, err := m.unmetGoal(ctx, it)
	if err != nil || unmet == nil {
		return "", err
	}
	lacks := append([]string{strings.TrimSpace(unmet.Summary)}, missingOf(unmet)...)
	if unmet.ClaimedAchieved {
		lacks = append(lacks, unmet.RejectionReason)
	}
	return strings.Join(lacks, " / "), nil
}

func missingOf(a *store.ManagerGoalAssessment) []string {
	var missing []string
	_ = json.Unmarshal([]byte(a.MissingCriteriaJSON), &missing) // written by HandleAssessGoal
	return missing
}
