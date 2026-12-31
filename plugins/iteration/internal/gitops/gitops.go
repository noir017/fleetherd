// Package gitops runs the git commands the iteration needs through the gateway's workspace methods. It reports
// facts and errors and never decides what a task's state is.
package gitops

import (
	"context"
	"errors"
	"fmt"
	"path"
	"regexp"
	"strconv"
	"strings"
	"time"

	sdk "github.com/noir017/fleetherd/sdk/go"
)

// Workspace is the part of the gateway this package uses; *sdk.Plugin has it.
type Workspace interface {
	WorkspaceOpen(ctx context.Context, params sdk.WorkspaceOpenParams, opts ...sdk.CallOptions) (sdk.WorkspaceOpenResult, error)
	WorkspaceClose(ctx context.Context, params sdk.WorkspaceCloseParams, opts ...sdk.CallOptions) (sdk.WorkspaceCloseResult, error)
	WorkspaceGit(ctx context.Context, params sdk.WorkspaceGitParams, opts ...sdk.CallOptions) (sdk.WorkspaceGitResult, error)
	WorkspaceExec(ctx context.Context, params sdk.WorkspaceExecParams, opts ...sdk.CallOptions) (sdk.WorkspaceExecReceipt, error)
	WorkspaceExecReceipt(ctx context.Context, params sdk.WorkspaceExecReceiptParams, opts ...sdk.CallOptions) (sdk.WorkspaceExecReceipt, error)
}

var (
	oidRe    = regexp.MustCompile(`^[0-9a-f]{40}([0-9a-f]{24})?$`)
	branchRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$`)
)

func IsOID(s string) bool { return oidRe.MatchString(s) }

// ValidBranch is a conservative subset of git's branch name rules: what is not in it is refused, not cleaned.
func ValidBranch(b string) bool {
	if !branchRe.MatchString(b) || strings.Contains(b, "..") || strings.Contains(b, "//") || strings.HasSuffix(b, "/") ||
		strings.HasSuffix(b, ".lock") || strings.HasSuffix(b, ".") || strings.Contains(b, "/.") {
		return false
	}
	return true
}

// Failed is a git command that ran and said no.
type Failed struct {
	Args   []string
	Code   int
	Stderr string
}

func (f *Failed) Error() string {
	return fmt.Sprintf("git %s: exit %d: %s", strings.Join(f.Args, " "), f.Code, strings.TrimSpace(f.Stderr))
}

func IsFailed(err error) (*Failed, bool) {
	var f *Failed
	ok := errors.As(err, &f)
	return f, ok
}

// Repo is one repository on one host, reached under a grant (or none, before there is one).
type Repo struct {
	WS      Workspace
	Host    string
	Root    string
	GrantID string
}

// Handle is an open workspace for a few commands in a row.
type Handle struct {
	r   Repo
	ref string
}

func (r Repo) Open(ctx context.Context) (*Handle, error) {
	res, err := r.WS.WorkspaceOpen(ctx, sdk.WorkspaceOpenParams{Host: r.Host, Root: r.Root, GrantID: r.GrantID})
	if err != nil {
		return nil, err
	}
	r.Root = res.Root
	return &Handle{r: r, ref: res.WorkspaceRef}, nil
}

// Root is the repository root as the gateway resolved it.
func (h *Handle) Root() string { return h.r.Root }

func (h *Handle) Close() {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, _ = h.r.WS.WorkspaceClose(ctx, sdk.WorkspaceCloseParams{WorkspaceRef: h.ref, Host: h.r.Host})
}

// Run runs one git command in cwd (relative to the root, "" for the root) and returns its stdout.
func (h *Handle) Run(ctx context.Context, cwd string, args ...string) (string, error) {
	res, err := h.git(ctx, cwd, args)
	if err != nil {
		return "", err
	}
	if res.ExitCode == nil || *res.ExitCode != 0 {
		return res.Stdout, failure(args, res)
	}
	return res.Stdout, nil
}

func (h *Handle) git(ctx context.Context, cwd string, args []string) (sdk.WorkspaceGitResult, error) {
	if cwd == "" {
		cwd = "."
	}
	return h.r.WS.WorkspaceGit(ctx, sdk.WorkspaceGitParams{
		WorkspaceRef: h.ref, Host: h.r.Host, Cwd: cwd, Args: args, GrantID: h.r.GrantID, TimeoutMs: 120000,
	}, sdk.CallOptions{Timeout: 130 * time.Second})
}

func failure(args []string, res sdk.WorkspaceGitResult) error {
	code := -1
	if res.ExitCode != nil {
		code = *res.ExitCode
	}
	msg := res.Stderr
	if res.SpawnError != "" {
		msg = res.SpawnError
	}
	if res.TimedOut {
		msg = "timed out " + msg
	}
	return &Failed{Args: args, Code: code, Stderr: msg}
}

func (h *Handle) TopLevel(ctx context.Context) (string, error) {
	out, err := h.Run(ctx, "", "rev-parse", "--show-toplevel")
	return strings.TrimSpace(out), err
}

// ResolveBranch gives the full commit id a local branch points at.
func (h *Handle) ResolveBranch(ctx context.Context, branch string) (string, error) {
	if !ValidBranch(branch) {
		return "", fmt.Errorf("%q is not a branch name this plugin accepts", branch)
	}
	return h.Commit(ctx, "", "refs/heads/"+branch)
}

// Commit resolves a revision to the full id of a commit.
func (h *Handle) Commit(ctx context.Context, cwd, rev string) (string, error) {
	out, err := h.Run(ctx, cwd, "rev-parse", "--verify", "--quiet", rev+"^{commit}")
	oid := strings.TrimSpace(out)
	if err != nil {
		return "", err
	}
	if !IsOID(oid) {
		return "", fmt.Errorf("rev-parse %s gave %q", rev, oid)
	}
	return oid, nil
}

// RefOID reads what a full ref names, without peeling it; "" when there is no such ref.
func (h *Handle) RefOID(ctx context.Context, ref string) (string, error) {
	res, err := h.git(ctx, "", []string{"show-ref", "--verify", ref})
	if err != nil {
		return "", err
	}
	if res.ExitCode != nil && *res.ExitCode == 1 {
		return "", nil
	}
	if res.ExitCode == nil || *res.ExitCode != 0 {
		if strings.Contains(res.Stderr, "not a valid ref") {
			return "", nil
		}
		return "", failure([]string{"show-ref", "--verify", ref}, res)
	}
	fields := strings.Fields(res.Stdout)
	if len(fields) == 0 || !IsOID(fields[0]) {
		return "", fmt.Errorf("show-ref %s gave %q", ref, res.Stdout)
	}
	return fields[0], nil
}

// IsAncestor answers merge-base --is-ancestor: whether a is in b's history.
func (h *Handle) IsAncestor(ctx context.Context, a, b string) (bool, error) {
	args := []string{"merge-base", "--is-ancestor", a, b}
	res, err := h.git(ctx, "", args)
	if err != nil {
		return false, err
	}
	switch {
	case res.ExitCode != nil && *res.ExitCode == 0:
		return true, nil
	case res.ExitCode != nil && *res.ExitCode == 1:
		return false, nil
	}
	return false, failure(args, res)
}

// Rebased says whether each commit head has on top of base is on to as well, the way a rebase leaves it: the same
// change or, where a conflict was resolved, the same author, time and subject.
func (h *Handle) Rebased(ctx context.Context, base, head, to string) (bool, error) {
	args := []string{"log", "--no-merges", "--cherry-mark", "--left-right", "--format=%m%an <%ae> %at %s", head + "..." + to, "^" + base}
	res, err := h.git(ctx, "", args)
	if err != nil {
		return false, err
	}
	if res.ExitCode == nil || *res.ExitCode != 0 {
		return false, failure(args, res)
	}
	if res.Truncated {
		return false, nil
	}
	same, own, there := false, []string{}, map[string]bool{}
	for _, line := range strings.Split(res.Stdout, "\n") {
		switch {
		case strings.HasPrefix(line, "="):
			same = true
		case strings.HasPrefix(line, "<"):
			own = append(own, line[1:])
		case strings.HasPrefix(line, ">"):
			there[line[1:]] = true
		}
	}
	for _, c := range own {
		if !there[c] {
			return false, nil
		}
	}
	return same || len(own) > 0, nil
}

type Worktree struct {
	Path     string
	Head     string
	Branch   string
	Detached bool
	Bare     bool
}

func (h *Handle) Worktrees(ctx context.Context) ([]Worktree, error) {
	out, err := h.Run(ctx, "", "worktree", "list", "--porcelain")
	if err != nil {
		return nil, err
	}
	return ParseWorktrees(out), nil
}

func ParseWorktrees(out string) []Worktree {
	var list []Worktree
	var cur *Worktree
	for _, line := range strings.Split(out, "\n") {
		key, val, _ := strings.Cut(strings.TrimRight(line, "\r"), " ")
		switch key {
		case "worktree":
			list = append(list, Worktree{Path: val})
			cur = &list[len(list)-1]
		case "HEAD":
			if cur != nil {
				cur.Head = val
			}
		case "branch":
			if cur != nil {
				cur.Branch = strings.TrimPrefix(val, "refs/heads/")
			}
		case "detached":
			if cur != nil {
				cur.Detached = true
			}
		case "bare":
			if cur != nil {
				cur.Bare = true
			}
		}
	}
	return list
}

func (h *Handle) AddWorktree(ctx context.Context, rel, branch, base string) error {
	_, err := h.Run(ctx, "", "worktree", "add", "-b", branch, rel, base)
	return err
}

func (h *Handle) AddDetached(ctx context.Context, rel, oid string) error {
	_, err := h.Run(ctx, "", "worktree", "add", "--detach", rel, oid)
	return err
}

func (h *Handle) RemoveWorktree(ctx context.Context, rel string, force bool) error {
	args := []string{"worktree", "remove"}
	if force {
		args = append(args, "--force")
	}
	_, err := h.Run(ctx, "", append(args, rel)...)
	return err
}

// Status lists what is not committed in cwd, untracked files one by one, ignored ones left out.
func (h *Handle) Status(ctx context.Context, cwd string) ([]string, error) {
	out, err := h.Run(ctx, cwd, "status", "--porcelain=v1", "-z", "--untracked-files=all")
	if err != nil {
		return nil, err
	}
	var entries []string
	parts := strings.Split(out, "\x00")
	for i := 0; i < len(parts); i++ {
		p := parts[i]
		if len(p) < 4 {
			continue
		}
		entries = append(entries, p)
		if p[0] == 'R' || p[0] == 'C' {
			i++
		}
	}
	return entries, nil
}

func (h *Handle) CountCommits(ctx context.Context, base, head string) (int, error) {
	out, err := h.Run(ctx, "", "rev-list", "--count", head, "^"+base)
	if err != nil {
		return 0, err
	}
	return strconv.Atoi(strings.TrimSpace(out))
}

func (h *Handle) ChangedFiles(ctx context.Context, base, head string) ([]string, error) {
	out, err := h.Run(ctx, "", "diff", "--name-only", "-z", base, head)
	if err != nil {
		return nil, err
	}
	var files []string
	for _, f := range strings.Split(out, "\x00") {
		if f != "" {
			files = append(files, f)
		}
	}
	return files, nil
}

// Conflict is a merge git could not make: the files it left unmerged, and what it said. The merge was aborted.
type Conflict struct {
	*Failed
	Files []string
}

func (c *Conflict) Unwrap() error { return c.Failed }

func IsConflict(err error) (*Conflict, bool) {
	var c *Conflict
	ok := errors.As(err, &c)
	return c, ok
}

// MergeInto merges oid into what is checked out at cwd and gives the commit it ends at. ff lets git fast-forward
// when it can; otherwise every merge makes a commit. A merge git cannot make is aborted and reported as a Conflict.
func (h *Handle) MergeInto(ctx context.Context, cwd, oid, message string, ff bool) (string, error) {
	mode := "--no-ff"
	if ff {
		mode = "--ff"
	}
	if _, err := h.Run(ctx, cwd, "merge", mode, "--no-edit", "-m", message, oid); err != nil {
		f, ok := IsFailed(err)
		if !ok {
			return "", err
		}
		files, _ := h.Unmerged(ctx, cwd)
		_, _ = h.Run(ctx, cwd, "merge", "--abort")
		return "", &Conflict{Failed: f, Files: files}
	}
	return h.Commit(ctx, cwd, "HEAD")
}

// Unmerged lists the files a merge left in conflict at cwd.
func (h *Handle) Unmerged(ctx context.Context, cwd string) ([]string, error) {
	out, err := h.Run(ctx, cwd, "diff", "--name-only", "-z", "--diff-filter=U")
	if err != nil {
		return nil, err
	}
	var files []string
	for _, f := range strings.Split(out, "\x00") {
		if f != "" {
			files = append(files, f)
		}
	}
	return files, nil
}

func (h *Handle) DeleteBranch(ctx context.Context, branch string) error {
	_, err := h.Run(ctx, "", "branch", "-D", branch)
	return err
}

// Rebasing names the branch a rebase under way at cwd is rewriting, "" when there is none. Such a branch looks as if
// nobody had it checked out, and moving it then would be lost when the rebase finishes.
func (h *Handle) Rebasing(ctx context.Context, cwd string) (string, error) {
	out, err := h.Run(ctx, cwd, "rev-parse", "--git-path", "rebase-merge/head-name", "--git-path", "rebase-apply/head-name")
	if err != nil {
		return "", err
	}
	for _, p := range strings.Split(out, "\n") {
		p = strings.TrimSpace(p)
		if p == "" {
			continue
		}
		if !strings.HasPrefix(p, "/") {
			p = path.Join(h.Root(), cwd, p)
		}
		if ok, err := h.Exists(ctx, p); err != nil || !ok {
			if errors.Is(err, errNoFiles) {
				return "", err
			}
			continue
		}
		name, err := h.ReadText(ctx, p, 4096)
		if err != nil {
			return "", err
		}
		return strings.TrimPrefix(strings.TrimSpace(name), "refs/heads/"), nil
	}
	return "", nil
}

// UpdateBranch moves a branch nobody has checked out from old to new, only if it is still at old.
func (h *Handle) UpdateBranch(ctx context.Context, branch, newOID, oldOID string) error {
	_, err := h.Run(ctx, "", "update-ref", "refs/heads/"+branch, newOID, oldOID)
	return err
}

// FastForwardCheckout moves the branch checked out at cwd to oid the way git does on a pull: files someone changed
// there are kept, and git refuses when a change would touch them.
func (h *Handle) FastForwardCheckout(ctx context.Context, cwd, oid string) error {
	_, err := h.Run(ctx, cwd, "merge", "--ff-only", "--no-overwrite-ignore", oid)
	return err
}

// Exec runs a command the person approved, once per exec id.
func (h *Handle) Exec(ctx context.Context, kind sdk.WorkspaceExecKind, cwd, command, execID string) (sdk.WorkspaceExecReceipt, error) {
	if cwd == "" {
		cwd = "."
	}
	return h.r.WS.WorkspaceExec(ctx, sdk.WorkspaceExecParams{
		WorkspaceRef: h.ref, Host: h.r.Host, Cwd: cwd, Kind: kind, Command: command, ExecID: execID, GrantID: h.r.GrantID, TimeoutMs: 120000,
	}, sdk.CallOptions{Timeout: 130 * time.Second})
}

func (h *Handle) Receipt(ctx context.Context, execID string) (sdk.WorkspaceExecReceipt, error) {
	return h.r.WS.WorkspaceExecReceipt(ctx, sdk.WorkspaceExecReceiptParams{ExecID: execID})
}
