package recovery

import (
	"context"
	"errors"
	"fmt"
	"strings"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// ReconcileUnknownOutcome checks local receipts, gateway operation ledger, and live topic state
// before deciding whether an uncertain step succeeded, is still running, can be retried, or needs a human.
func (m *Manager) ReconcileUnknownOutcome(ctx context.Context, req HandleFailureRequest) (ReconcileResult, error) {
	// 1. Check persisted attempt session & receipt first: worker may have committed right before disconnect.
	if req.AttemptNo > 0 {
		if sess, err := m.store.GetAttemptSession(ctx, req.IterationID, req.TaskID, req.AttemptNo); err == nil {
			if sess.ReceiptID != "" {
				if sess.State == store.SessionStateSucceeded {
					return ReconcileResult{
						Verdict:     VerdictSucceeded,
						Evidence:    fmt.Sprintf("attempt #%d already recorded succeeded receipt %s", req.AttemptNo, sess.ReceiptID),
						ReceiptID:   sess.ReceiptID,
						OperationID: req.Signal.OperationID,
						SafeToRetry: false,
					}, nil
				}
				if sess.State == store.SessionStateFailed {
					return ReconcileResult{
						Verdict:     VerdictNotCommitted,
						Evidence:    fmt.Sprintf("attempt #%d recorded failed receipt %s", req.AttemptNo, sess.ReceiptID),
						ReceiptID:   sess.ReceiptID,
						OperationID: req.Signal.OperationID,
						SafeToRetry: !isIrreversibleEffect(req.Signal),
					}, nil
				}
			}
			if req.TopicID == "" && sess.TopicID != "" {
				req.TopicID = sess.TopicID
			}
		} else if !errors.Is(err, domain.ErrNotFound) {
			return ReconcileResult{}, err
		}
	}

	// 2. Check gateway operations.get ledger if we have an operationId.
	opID := strings.TrimSpace(req.Signal.OperationID)
	if opID != "" && m.ops != nil {
		opRec, err := m.ops.GetOperation(ctx, opID)
		if err == nil {
			switch opRec.Status {
			case OperationSucceeded:
				return ReconcileResult{
					Verdict:     VerdictSucceeded,
					Evidence:    fmt.Sprintf("gateway operation %s confirmed succeeded", opID),
					OperationID: opID,
					SafeToRetry: false,
				}, nil
			case OperationRunning:
				return ReconcileResult{
					Verdict:     VerdictStillRunning,
					Evidence:    fmt.Sprintf("gateway operation %s is still running", opID),
					OperationID: opID,
					SafeToRetry: false,
				}, nil
			case OperationFailed:
				return ReconcileResult{
					Verdict:     VerdictNotCommitted,
					Evidence:    fmt.Sprintf("gateway operation %s confirmed failed: %s", opID, strings.TrimSpace(opRec.Message)),
					OperationID: opID,
					SafeToRetry: !isIrreversibleEffect(req.Signal),
				}, nil
			}
		}
	}

	// 3. Check live topic/turn status on the gateway if topicId is known.
	if req.TopicID != "" && m.topics != nil {
		topicRes, err := m.topics.GetTopic(ctx, gatewayplugin.GetTopicParams{TopicID: req.TopicID})
		if err == nil {
			if topicRes.Topic.Busy || (topicRes.LatestTurn != nil && topicRes.LatestTurn.Status == gatewayplugin.TopicTurnStatusRunning) {
				return ReconcileResult{
					Verdict:     VerdictStillRunning,
					Evidence:    fmt.Sprintf("topic %s is still running on gateway", req.TopicID),
					OperationID: opID,
					SafeToRetry: false,
				}, nil
			}
			if topicRes.LatestTurn != nil && topicRes.LatestTurn.Status == gatewayplugin.TopicTurnStatusDone {
				// Turn completed on gateway without a local receipt: if irreversible external effect is possible,
				// never blindly re-run the external action — escalate for human verification.
				if isIrreversibleEffect(req.Signal) {
					return ReconcileResult{
						Verdict:     VerdictNeedsHuman,
						Evidence:    fmt.Sprintf("topic %s turn completed without receipt for irreversible external action", req.TopicID),
						OperationID: opID,
						SafeToRetry: false,
					}, nil
				}
			}
		}
	}

	// 4. For irreversible external side effects whose outcome remains unconfirmed,
	// refuse blind retry and escalate to human verification.
	if isIrreversibleEffect(req.Signal) {
		return ReconcileResult{
			Verdict:     VerdictNeedsHuman,
			Evidence:    "outcome of potentially irreversible external action could not be verified; refusing blind retry",
			OperationID: opID,
			SafeToRetry: false,
		}, nil
	}

	// 5. Local/idempotent work with no confirmed receipt and no running turn:
	// safe to retry/continue after inspecting the workspace site.
	return ReconcileResult{
		Verdict:     VerdictNotCommitted,
		Evidence:    "no committed receipt or running operation found; local workspace can be inspected and continued",
		OperationID: opID,
		SafeToRetry: true,
	}, nil
}
