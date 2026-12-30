package landing

import (
	"context"
	"errors"
	"fmt"
	"strings"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/recovery"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// errCheckoutBusy says that another git is at work in the directory: it is asked again when that one is done.
var errCheckoutBusy = errors.New("another git is at work in the directory")

// errLeftToPerson says that they have changed what was to be taken back.
var errLeftToPerson = errors.New("changed since")

func busyGit(output string) bool {
	return recovery.Classify(recovery.SignalFromError(errors.New(output))).Class == recovery.ClassTransient
}

// fastForward moves the directory the person has the target branch in on to merged, or leaves it as it was. Git does
// not see to that itself: it updates the files first and the branch last, and stops in between when the branch is locked.
func (m *Manager) fastForward(
	ctx context.Context, opened gatewayplugin.WorkspaceOpenResult, u store.CheckoutUndo, target, grantID string,
) (gatewayplugin.WorkspaceGitResult, error) {
	if lock := m.gitLock(ctx, opened, u.CheckoutDir, target, grantID); lock != "" {
		return gatewayplugin.WorkspaceGitResult{}, fmt.Errorf("%w: '%s': File exists", errCheckoutBusy, lock)
	}
	if err := m.store.SaveCheckoutUndo(ctx, u); err != nil {
		return gatewayplugin.WorkspaceGitResult{}, err
	}
	// Git takes a file it ignores for one nobody needs, and writes over it.
	res, err := m.gitIn(ctx, opened, u.CheckoutDir, grantID, "merge", "--ff-only", "--no-overwrite-ignore", u.MergedCommit)
	if isPermissionDeniedErr(err) || err == nil && res.ExitCode != nil && *res.ExitCode == 0 {
		_ = m.store.DropCheckoutUndo(ctx, u)
		return res, err
	}
	if uerr := m.undo(ctx, opened, u, grantID); uerr != nil && !errors.Is(uerr, errLeftToPerson) {
		return res, uerr
	}
	if err == nil && busyGit(res.Stderr) {
		return res, fmt.Errorf("%w: %s", errCheckoutBusy, trimOutput(res.Stderr))
	}
	return res, err
}

// undo takes back what a fast-forward that did not get through left in the directory, and forgets about it. What the
// person has changed, staged or committed since stays. When they have changed one of those very files git touches
// nothing, and it is left to them: it shows as a change of theirs that is in the way.
func (m *Manager) undo(ctx context.Context, opened gatewayplugin.WorkspaceOpenResult, u store.CheckoutUndo, grantID string) error {
	res, err := m.gitIn(ctx, opened, u.CheckoutDir, grantID, "merge-base", "--is-ancestor", u.MergedCommit, "HEAD")
	if err != nil {
		return err
	}
	if res.ExitCode != nil && *res.ExitCode == 0 { // it got through after all
		return m.store.DropCheckoutUndo(ctx, u)
	}
	if res.ExitCode == nil || *res.ExitCode != 1 {
		return errors.New(trimOutput(res.Stderr))
	}
	_, _ = m.gitIn(ctx, opened, u.CheckoutDir, grantID, "status", "--porcelain=v1") // a file only touched is not a changed one
	res, err = m.gitIn(ctx, opened, u.CheckoutDir, grantID, "read-tree", "-m", "-u", u.MergedCommit, "HEAD")
	switch {
	case err != nil:
		return err
	case res.ExitCode != nil && *res.ExitCode == 0:
		return m.store.DropCheckoutUndo(ctx, u)
	case busyGit(res.Stderr):
		return fmt.Errorf("%w: %s", errCheckoutBusy, trimOutput(res.Stderr))
	}
	return fmt.Errorf("%w: %s", errLeftToPerson, trimOutput(res.Stderr))
}

// undoLeftLocked is undo for the ones that were cut off, of one target branch.
func (m *Manager) undoLeftLocked(ctx context.Context, repoKey, grantID string) error {
	list, err := m.store.ListCheckoutUndos(ctx, "", repoKey)
	if err != nil {
		return err
	}
	var errs []error
	for _, u := range list {
		opened, err := m.ws.Open(ctx, gatewayplugin.WorkspaceOpenParams{Host: u.Host, Root: u.RepoRoot, GrantID: grantID})
		if err == nil {
			err = m.undo(ctx, opened, u, grantID)
			_, _ = m.ws.Close(ctx, gatewayplugin.WorkspaceCloseParams{WorkspaceRef: opened.WorkspaceRef, Host: opened.Host})
		}
		errs = append(errs, err)
	}
	return errors.Join(errs...)
}

// undoLeft goes over all of an iteration's, or everybody's.
func (m *Manager) undoLeft(ctx context.Context, iterationID string) error {
	list, err := m.store.ListCheckoutUndos(ctx, iterationID, "")
	if err != nil {
		return err
	}
	var errs []error
	for _, u := range list {
		unlock := m.lockRepo(u.RepoKey)
		grant := m.store.ResolveIterationGrant(ctx, u.IterationID, "", "", "")
		errs = append(errs, m.undoLeftLocked(ctx, u.RepoKey, grant.GrantID))
		unlock()
	}
	return errors.Join(errs...)
}

// gitLock names the lock another git holds on what a fast-forward changes, if there is one.
func (m *Manager) gitLock(ctx context.Context, opened gatewayplugin.WorkspaceOpenResult, dir, target, grantID string) string {
	res, err := m.gitIn(ctx, opened, dir, grantID,
		"rev-parse", "--git-path", "index.lock", "--git-path", "HEAD.lock", "--git-path", "refs/heads/"+target+".lock")
	if err != nil || res.ExitCode == nil || *res.ExitCode != 0 {
		return ""
	}
	for _, line := range strings.Split(res.Stdout, "\n") {
		rel := resolveGitPathRelToRoot(opened.Root, dir, line)
		if rel == "" {
			continue
		}
		if st, err := m.ws.Stat(ctx, gatewayplugin.WorkspaceStatParams{WorkspaceRef: opened.WorkspaceRef, Host: opened.Host, Path: rel}); err == nil && st.Exists {
			return rel
		}
	}
	return ""
}

func (m *Manager) gitIn(
	ctx context.Context, opened gatewayplugin.WorkspaceOpenResult, dir, grantID string, args ...string,
) (gatewayplugin.WorkspaceGitResult, error) {
	return m.ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
		WorkspaceRef: opened.WorkspaceRef, Host: opened.Host, Cwd: dir, GrantID: grantID, Args: args,
	})
}
