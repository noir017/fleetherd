package engine

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/gitops"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// Plan is a checked request to start an iteration: what the person saw on the preview, and the commit the
// baseline tag is to name.
type Plan struct {
	ID        string
	CreateKey string
	Config    store.Config
	Tasks     []store.NewTask
	Baseline  string
	By        Actor
}

func NewID() string {
	var b [5]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	return "i" + hex.EncodeToString(b[:])
}

func TagName(iid string) string { return "iteration/" + iid + "/start" }

func BranchPrefix(iid string) string { return "iter/" + iid + "/" }

// TagCommand is the one prepare command a person approves when starting a Git iteration. Its words come from the
// generated id and a commit id the gateway read back, never from what anyone typed.
func TagCommand(iid, oid string) string {
	return "git -c tag.gpgSign=false tag " + TagName(iid) + " " + oid
}

func purposes(c store.Config) []string {
	p := []string{store.RoleWork}
	if c.Verification != "none" || len(c.Reviewers) > 0 {
		p = append(p, store.RoleReview)
	}
	if c.Manager != nil {
		p = append(p, store.RoleManager)
	}
	return p
}

func agents(c store.Config) []string {
	seen := map[string]bool{}
	var out []string
	add := func(list ...store.Candidate) {
		for _, cand := range list {
			if !seen[cand.Agent] {
				seen[cand.Agent] = true
				out = append(out, cand.Agent)
			}
		}
	}
	add(c.Workers...)
	add(c.Reviewers...)
	if c.Manager != nil {
		add(c.Manager.Candidate)
	}
	return out
}

// GrantRequest is the scope a person approves once for the whole iteration.
func GrantRequest(iid string, c store.Config, baseline string) sdk.RequestScopeGrantParams {
	cmds := c.Commands
	if c.Workspace == WorkspaceWorktree {
		cmds.Prepare = append([]string{TagCommand(iid, baseline)}, cmds.Prepare...)
	}
	p := sdk.RequestScopeGrantParams{
		ScopeID:  iid,
		Title:    "Iteration: " + c.Title,
		Summary:  fmt.Sprintf("%d worker(s), up to %d at a time, in %s", len(c.Workers), max(c.Concurrency, 1), c.Root),
		Host:     c.Host,
		Roots:    []string{c.Root},
		Agents:   agents(c),
		Purposes: purposes(c),
		Commands: &sdk.ScopeGrantCommands{Prepare: cmds.Prepare, Check: cmds.Check, Post: cmds.Post},
	}
	if c.Workspace == WorkspaceWorktree {
		p.Git = &sdk.ScopeGrantGit{TargetBranches: []string{c.TargetBranch}, BranchPrefixes: []string{BranchPrefix(iid)}, AllowCheckoutFastForward: true}
	}
	return p
}

const (
	WorkspaceWorktree = "worktree"
	// WorkspaceDir: the sessions work in the person's folder itself, one task after another, and a task's output is
	// its reply. No tag, worktree or merge.
	WorkspaceDir = "dir"
)

// Approval is what a grant request carries: the one-time approval of a person who clicked Start on the page, or the
// token of the session call an agent is making, by which the gateway goes by that conversation's delegation.confirm.
type Approval struct {
	ViewToken string
	CallToken string
}

// Begin records the iteration and asks the gateway for its grant, before the caller's call returns. A second call
// with the same create key gets the iteration the first one made.
func (e *Engine) Begin(ctx context.Context, p Plan, approval Approval) (store.Iteration, error) {
	lock := e.keyLock(e.begins, p.CreateKey)
	lock.Lock()
	defer lock.Unlock()
	var it store.Iteration
	err := e.st.Tx(ctx, func(tx *store.Tx) error {
		var created bool
		var err error
		it, created, err = tx.InsertIteration(ctx, store.Iteration{ID: p.ID, CreateKey: p.CreateKey, State: store.StateCreating, Config: p.Config})
		if err != nil {
			return err
		}
		if !created {
			return retryBaseline(ctx, tx, it)
		}
		if _, err := tx.AddTasks(ctx, it.ID, p.Tasks); err != nil {
			return err
		}
		if p.Config.Workspace == WorkspaceWorktree {
			if err := tx.PutAction(ctx, store.Action{ID: "baseline:" + it.ID, IID: it.ID, Kind: "baseline", State: store.ActionReady,
				Expected: mustJSON(map[string]string{"oid": p.Baseline, "tag": TagName(it.ID)}),
				Request:  mustJSON(map[string]string{"command": TagCommand(it.ID, p.Baseline)})}); err != nil {
				return err
			}
		}
		_, err = tx.Record(ctx, store.HistoryEntry{IID: it.ID, EventKey: "created:" + it.ID, Actor: p.By.label(), Kind: "created",
			Detail: mustJSON(map[string]any{"baseline": p.Baseline, "tasks": len(p.Tasks)})})
		return err
	})
	if err != nil {
		return it, err
	}
	if it.State != store.StateCreating || it.GrantID != "" {
		e.Wake(it.ID)
		return it, nil
	}
	grantID, err := e.grant(ctx, it, p.Baseline, p.By, approval)
	if err != nil {
		reason := say("grant_failed", "error", errText(err))
		if errors.Is(err, errStartNeeded) {
			reason = say("start_needed")
		}
		_ = e.st.Tx(ctx, func(tx *store.Tx) error {
			return tx.UpdateIteration(ctx, it.ID, store.IterationUpdate{Reason: reason})
		})
		it.StateReason = reason
		e.changed(it.ID)
		return it, err
	}
	err = e.st.Tx(ctx, func(tx *store.Tx) error {
		if err := tx.UpdateIteration(ctx, it.ID, store.IterationUpdate{GrantID: &grantID, Reason: unsaid()}); err != nil {
			return err
		}
		_, err := tx.Record(ctx, store.HistoryEntry{IID: it.ID, EventKey: "grant:" + grantID, Actor: p.By.label(), Kind: "granted",
			Detail: mustJSON(map[string]string{"grantId": grantID})})
		return err
	})
	if err != nil {
		return it, err
	}
	it.GrantID, it.StateReason = grantID, nil
	if p.Config.Workspace != WorkspaceWorktree {
		if err := e.st.Tx(ctx, func(tx *store.Tx) error {
			return tx.UpdateIteration(ctx, it.ID, store.IterationUpdate{State: store.StateRunning})
		}); err != nil {
			return it, err
		}
		it.State = store.StateRunning
	}
	e.changed(it.ID)
	e.Wake(it.ID)
	return it, nil
}

var errStartNeeded = errors.New("the person has to start it from the page")

// grant reuses a grant already made for this iteration (a crash after it was approved), or asks for one. A person on
// the page asks only with the approval their click carries; an agent asks with what it has, and without a token the
// gateway asks the person on its card.
func (e *Engine) grant(ctx context.Context, it store.Iteration, baseline string, by Actor, approval Approval) (string, error) {
	if got, err := e.gw.GetScopeGrant(ctx, sdk.GetScopeGrantParams{ScopeID: it.ID}); err == nil && got.Grant.GrantID != "" && got.Grant.RevokedAt == 0 {
		return got.Grant.GrantID, nil
	}
	if by.Kind == ActorHuman && approval.ViewToken == "" {
		return "", errStartNeeded
	}
	return e.requestGrant(ctx, GrantRequest(it.ID, it.Config, baseline), approval)
}

func (e *Engine) requestGrant(ctx context.Context, req sdk.RequestScopeGrantParams, approval Approval) (string, error) {
	req.OperationID = "grant:" + req.ScopeID + ":" + NewID()[1:]
	req.ApprovalToken, req.SessionCallToken = approval.ViewToken, approval.CallToken
	res, err := e.gw.RequestScopeGrant(ctx, req)
	if err != nil {
		return "", err
	}
	return res.Grant.GrantID, nil
}

// baseline puts the iteration's tag on the commit the person approved, once, and checks it is there.
func (e *Engine) baseline(ctx context.Context, iid string) error {
	it, err := e.st.Iteration(ctx, iid)
	if err != nil || it.State != store.StateCreating || it.GrantID == "" {
		return err
	}
	act, err := e.st.Action(ctx, "baseline:"+iid)
	if err != nil {
		return err
	}
	if act.State == store.ActionFailed {
		return nil
	}
	var want struct{ OID, Tag string }
	if err := json.Unmarshal(act.Expected, &want); err != nil {
		return err
	}
	var req struct{ Command string }
	if err := json.Unmarshal(act.Request, &req); err != nil {
		return err
	}
	h, err := gitops.Repo{WS: e.gw, Host: it.Config.Host, Root: it.Config.Root, GrantID: it.GrantID}.Open(ctx)
	if err != nil {
		return err
	}
	defer h.Close()
	have, err := h.RefOID(ctx, "refs/tags/"+want.Tag)
	if err != nil {
		return err
	}
	if have == "" {
		var claimed bool
		if err := e.st.Tx(ctx, func(tx *store.Tx) error {
			var err error
			claimed, err = tx.Claim(ctx, act.ID)
			return err
		}); err != nil || !claimed {
			return err
		}
		receipt, execErr := h.Exec(ctx, sdk.WorkspaceExecPrepare, "", req.Command, fmt.Sprintf("baseline-%s-%d", iid, act.Attempts+1))
		if have, err = h.RefOID(ctx, "refs/tags/"+want.Tag); err != nil {
			return errors.Join(execErr, err)
		}
		if have == "" {
			why := receiptText(receipt, execErr)
			next := store.ActionReady
			if (execErr != nil && permanent(execErr)) || (execErr == nil && receipt.Status != sdk.WorkspaceExecStatusRunning) {
				next = store.ActionFailed
			}
			if err := e.st.Tx(ctx, func(tx *store.Tx) error {
				if err := tx.FinishAction(ctx, act.ID, next, map[string]string{"error": why}, 0); err != nil {
					return err
				}
				return tx.UpdateIteration(ctx, iid, store.IterationUpdate{Reason: say("baseline_failed", "error", why)})
			}); err != nil {
				return err
			}
			if next == store.ActionReady {
				return fmt.Errorf("baseline tag: %s", why)
			}
			return nil
		}
	}
	if have != want.OID {
		why := fmt.Sprintf("tag %s already names %s, not %s; it is left as it is", want.Tag, have, want.OID)
		return e.st.Tx(ctx, func(tx *store.Tx) error {
			if err := tx.FinishAction(ctx, act.ID, store.ActionFailed, map[string]string{"error": why, "found": have}, 0); err != nil {
				return err
			}
			return tx.UpdateIteration(ctx, iid, store.IterationUpdate{Reason: say("tag_taken", "tag", want.Tag, "found", have, "want", want.OID)})
		})
	}
	return e.st.Tx(ctx, func(tx *store.Tx) error {
		if err := tx.FinishAction(ctx, act.ID, store.ActionDone, map[string]string{"oid": have}, 0); err != nil {
			return err
		}
		if err := tx.UpdateIteration(ctx, iid, store.IterationUpdate{State: store.StateRunning, Reason: unsaid(), BaselineOID: &have}); err != nil {
			return err
		}
		_, err := tx.Record(ctx, store.HistoryEntry{IID: iid, EventKey: "baseline:" + iid, Actor: "plugin", Kind: "baseline",
			Detail: mustJSON(map[string]string{"tag": want.Tag, "oid": have})})
		return err
	})
}

// retryBaseline lets a person who starts the same creation again have a refused tag tried once more.
func retryBaseline(ctx context.Context, tx *store.Tx, it store.Iteration) error {
	if it.State != store.StateCreating {
		return nil
	}
	act, err := tx.Action(ctx, "baseline:"+it.ID)
	if errors.Is(err, store.ErrNotFound) || (err == nil && act.State != store.ActionFailed) {
		return nil
	}
	if err != nil {
		return err
	}
	return tx.FinishAction(ctx, act.ID, store.ActionReady, act.Result, 0)
}

func receiptText(r sdk.WorkspaceExecReceipt, err error) string {
	if err != nil {
		return errText(err)
	}
	parts := []string{string(r.Status)}
	if r.ExitCode != nil {
		parts = append(parts, fmt.Sprintf("exit %d", *r.ExitCode))
	}
	if t := strings.TrimSpace(r.Tail); t != "" {
		parts = append(parts, t)
	}
	if r.SpawnError != "" {
		parts = append(parts, r.SpawnError)
	}
	return strings.Join(parts, ": ")
}

func mustJSON(v any) json.RawMessage {
	b, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	return b
}

func jsonUnmarshal(b []byte, v any) error { return json.Unmarshal(b, v) }
