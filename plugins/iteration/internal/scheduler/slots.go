package scheduler

import (
	"context"
	"errors"
	"fmt"
	"math"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/execution"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// ErrNoSlot means that nothing was started because every work slot of the iteration (or its shared directory) is
// taken, or the iteration is not running. Leave the task as it is: the next sweep asks again.
var ErrNoSlot = errors.New("scheduler: no free work slot")

// SlotGate is a DispatchGate that every work session has to pass, a rework or a successor too, not only a task fresh
// from the queue.
type SlotGate interface {
	DispatchGate
	GuardsSlots()
}

type slotGate struct{ DispatchGate }

func (slotGate) GuardsSlots() {}

// NewSlotGate makes gate one that guards slots.
func NewSlotGate(gate DispatchGate) SlotGate { return slotGate{gate} }

// StartInSlot starts an attempt outside the ready queue: the task keeps the slot it holds, else takes a free one, else
// ErrNoSlot. req.OperationID makes it repeatable. When the attempt does not start, a slot taken for it is given back.
func (m *Manager) StartInSlot(ctx context.Context, req execution.StartAttemptRequest) (*execution.StartAttemptResult, error) {
	if m.starter == nil {
		return nil, ErrExecutionUnavailable
	}
	claim, err := m.takeSlot(ctx, req)
	if err != nil {
		return nil, err
	}
	res, err := m.open(ctx, req)
	if ctx.Err() != nil {
		return nil, errors.Join(ctx.Err(), err) // SettleClaims takes up what was begun
	}
	if err != nil {
		if _, _, rErr := m.store.ReleaseDispatchClaim(ctx, claim.ID, store.ClaimStateFailed, "start_failed", err.Error(), "", "", "", "plugin:iteration"); rErr != nil {
			return nil, fmt.Errorf("%w; give its slot back: %w", err, rErr)
		}
		return nil, err
	}
	_, err = m.store.SyncDispatchClaimForRecovery(ctx, store.RecoveryClaimSyncInput{
		IterationID: req.IterationID,
		TaskID:      req.TaskID,
		AgentID:     req.AgentID,
		Model:       req.Model,
		Thinking:    req.Thinking,
		AttemptNo:   res.Session.AttemptNo,
		TopicID:     res.Session.TopicID,
		OperationID: req.OperationID,
		Actor:       req.Actor,
	})
	if err == nil && res.Session.State.IsTerminal() {
		m.onEnded(req.IterationID, req.TaskID)
	}
	return res, err
}

// SlotStarter starts attempts through StartInSlot, for a package that knows only StartAttempt.
type SlotStarter struct{ M *Manager }

func (s SlotStarter) StartAttempt(ctx context.Context, req execution.StartAttemptRequest) (*execution.StartAttemptResult, error) {
	return s.M.StartInSlot(ctx, req)
}

// TakeSlot takes the slot StartAttempt will use, or returns ErrNoSlot.
func (s SlotStarter) TakeSlot(ctx context.Context, req execution.StartAttemptRequest) error {
	_, err := s.M.takeSlot(ctx, req)
	return err
}

func (m *Manager) takeSlot(ctx context.Context, req execution.StartAttemptRequest) (store.DispatchClaim, error) {
	unlock, err := m.lockIteration(ctx, req.IterationID)
	if err != nil {
		return store.DispatchClaim{}, err
	}
	defer unlock()
	it, err := m.store.GetIteration(ctx, req.IterationID)
	if err != nil {
		return store.DispatchClaim{}, err
	}
	active, err := m.store.ListActiveDispatchClaims(ctx, req.IterationID)
	if err != nil {
		return store.DispatchClaim{}, err
	}
	held := false
	for _, c := range active {
		held = held || c.TaskID == req.TaskID
	}
	m.slotMu.Lock()
	defer m.slotMu.Unlock()
	if !held {
		if blocked, err := m.slotGatesBlock(ctx, it, len(active)); err != nil {
			return store.DispatchClaim{}, err
		} else if blocked != nil {
			return store.DispatchClaim{}, ErrNoSlot
		}
	}
	claim, ok, err := m.store.TakeDispatchSlot(ctx, store.SlotRequest{
		IterationID: req.IterationID,
		TaskID:      req.TaskID,
		AgentID:     req.AgentID,
		Model:       req.Model,
		Thinking:    req.Thinking,
		OperationID: req.OperationID,
		Limit:       it.MaxConcurrency,
	})
	if err != nil {
		return store.DispatchClaim{}, err
	}
	if !ok {
		return store.DispatchClaim{}, ErrNoSlot
	}
	return claim, nil
}

// slotGatesBlock asks the gates that guard every work session. The caller holds slotMu.
func (m *Manager) slotGatesBlock(ctx context.Context, it domain.Iteration, active int) (*BlockedItem, error) {
	var guards []DispatchGate
	for _, g := range m.snapshotGates() {
		if _, ok := g.(SlotGate); ok {
			guards = append(guards, g)
		}
	}
	return evalGates(ctx, guards, DispatchGateContext{
		Iteration: it, ActiveClaims: active, Now: time.UnixMilli(m.store.NowMs()).UTC(),
	})
}

// AdoptRunning counts sessions at work that hold no slot: one whose permission request a person allowed goes on by
// itself, after its slot was given away while it waited. It is never refused, only counted from then on.
func (m *Manager) AdoptRunning(ctx context.Context, iterationID string) error {
	active, err := m.store.ListActiveAttemptSessions(ctx)
	if err != nil {
		return err
	}
	for _, sess := range active {
		if sess.IterationID != iterationID || (sess.State != store.SessionStateRunning && sess.State != store.SessionStateReminding) {
			continue
		}
		if err := m.adopt(ctx, sess); err != nil {
			return err
		}
	}
	return nil
}

func (m *Manager) adopt(ctx context.Context, sess store.AttemptSession) error {
	unlock, err := m.lockIteration(ctx, sess.IterationID)
	if err != nil {
		return err
	}
	defer unlock()
	task, err := m.store.GetTask(ctx, sess.IterationID, sess.TaskID)
	if err != nil || task.Status != domain.TaskRunning {
		return err
	}
	if _, err := m.store.GetActiveDispatchClaimByTask(ctx, sess.IterationID, sess.TaskID); !errors.Is(err, domain.ErrNotFound) {
		return err
	}
	cur, err := m.store.GetAttemptSession(ctx, sess.IterationID, sess.TaskID, sess.AttemptNo)
	if err != nil || cur.State.IsTerminal() {
		return err
	}
	claim, ok, err := m.store.TakeDispatchSlot(ctx, store.SlotRequest{
		IterationID: sess.IterationID, TaskID: sess.TaskID, AgentID: sess.AgentID, Model: sess.Model, Thinking: sess.Thinking,
		OperationID: fmt.Sprintf("iter-adopt:%s:%s:a%d", sess.IterationID, sess.TaskID, sess.AttemptNo),
		Limit:       math.MaxInt,
	})
	if err != nil || !ok {
		return err
	}
	_, err = m.store.MarkDispatchClaimDispatched(ctx, claim.ID, sess.AttemptNo, sess.TopicID)
	return err
}
