package runprofile

import (
	"encoding/json"
	"fmt"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// setHeld puts down what is done but not in the target branch yet, or that all of it is there. It counts as one thing
// that waits for the person: the branch is merged back at once.
func (sum *CompletionSummary) setHeld(held *store.HeldWork) {
	if sum.FallbackBranch != "" {
		sum.WaitingHumanCount--
	}
	sum.FallbackBranch, sum.FallbackTargetRef, sum.FallbackTaskIDs = "", "", nil
	if held != nil && held.Branch != "" {
		sum.FallbackBranch, sum.FallbackTargetRef, sum.FallbackTaskIDs = held.Branch, held.TargetRef, held.TaskIDs
		sum.WaitingHumanCount++
	}
}

// HeldSentence is what a report begins with while not everything that is done is in the target branch; "" otherwise.
func HeldSentence(sum CompletionSummary, english bool) string {
	n := len(sum.FallbackTaskIDs)
	switch {
	case sum.FallbackBranch == "":
		return ""
	case english && n > 0:
		return fmt.Sprintf("%d finished task(s) are on their own branch %s, not in %s yet (one click under \"Needs Decision\" merges them). ", n, sum.FallbackBranch, sum.FallbackTargetRef)
	case english:
		return fmt.Sprintf("Finished work is on its own branch %s, not in %s yet (one click under \"Needs Decision\" merges it). ", sum.FallbackBranch, sum.FallbackTargetRef)
	case n > 0:
		return fmt.Sprintf("有 %d 件在单独分支 %s，还没进 %s（「等我定」里能一键并回）。", n, sum.FallbackBranch, sum.FallbackTargetRef)
	}
	return fmt.Sprintf("做完的活在单独分支 %s，还没进 %s（「等我定」里能一键并回）。", sum.FallbackBranch, sum.FallbackTargetRef)
}

// AsOfNow is a summary that was written down earlier with what is held now: the branch may have been merged back since.
func AsOfNow(rec store.CompletionSummaryRecord, held *store.HeldWork) (store.CompletionSummaryRecord, *CompletionSummary) {
	sum := decodeCompletionSummary(rec)
	if sum.FallbackBranch == "" && held == nil {
		return rec, sum
	}
	sum.setHeld(held)
	sum.SummaryText = HeldSentence(*sum, false) + formatSummaryText(*sum)
	payload, _ := json.Marshal(sum)
	rec.WaitingHumanCount, rec.SummaryText, rec.PayloadJSON = sum.WaitingHumanCount, sum.SummaryText, string(payload)
	return rec, sum
}
