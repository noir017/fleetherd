package worktree

import (
	"context"
	"encoding/base64"
	"fmt"
	"io/fs"
	"os"
	"strings"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/workspaceclient"
)

// StagedInputsRel is where a task finds what the tasks before it made. It lies in the plugin's own directory: a plain
// "inputs" may well be the repository's, and would then become read-only and hidden from git.
const StagedInputsRel = ".fleetherd-iter/inputs"

// DefaultGitExcludePatterns are added to .git/info/exclude (never .gitignore)
// so managed worktrees, isolated dirs, and staged prerequisite inputs never dirty git status.
var DefaultGitExcludePatterns = []string{
	"/.worktrees/",
	"/.fleetherd-iter/",
}

// EnsureGitInfoExclude idempotently appends patterns to <repoRoot>/.git/info/exclude
// without touching the repository's tracked .gitignore.
func EnsureGitInfoExclude(
	ctx context.Context,
	ws workspaceclient.Client,
	host, repoRoot, grantID string,
	patterns ...string,
) error {
	if ws == nil || strings.TrimSpace(repoRoot) == "" || len(patterns) == 0 {
		return nil
	}
	fc, ok := ws.(workspaceclient.FileOpsClient)
	if !ok {
		return nil
	}
	if strings.TrimSpace(host) == "" {
		host = "local"
	}

	opened, err := fc.Open(ctx, gatewayplugin.WorkspaceOpenParams{
		Host:    host,
		Root:    repoRoot,
		GrantID: strings.TrimSpace(grantID),
	})
	if err != nil {
		return err
	}
	defer func() {
		_, _ = fc.Close(ctx, gatewayplugin.WorkspaceCloseParams{
			WorkspaceRef: opened.WorkspaceRef,
			Host:         opened.Host,
		})
	}()

	gitStat, err := fc.Stat(ctx, gatewayplugin.WorkspaceStatParams{
		WorkspaceRef: opened.WorkspaceRef,
		Host:         opened.Host,
		Path:         ".git",
	})
	if err != nil || !gitStat.Exists || gitStat.Dir == nil || !*gitStat.Dir {
		return nil
	}

	if _, err := fc.Mkdirp(ctx, gatewayplugin.WorkspacePathParams{
		WorkspaceRef: opened.WorkspaceRef,
		Host:         opened.Host,
		Path:         ".git/info",
	}); err != nil {
		return err
	}

	existing := ""
	expect := gatewayplugin.WorkspaceWriteExpect{Missing: true}
	excludeStat, statErr := fc.Stat(ctx, gatewayplugin.WorkspaceStatParams{
		WorkspaceRef: opened.WorkspaceRef,
		Host:         opened.Host,
		Path:         ".git/info/exclude",
	})
	if statErr == nil && excludeStat.Exists && (excludeStat.Dir == nil || !*excludeStat.Dir) {
		rf, err := fc.ReadFile(ctx, gatewayplugin.WorkspaceReadFileParams{
			WorkspaceRef: opened.WorkspaceRef,
			Host:         opened.Host,
			Path:         ".git/info/exclude",
			Encoding:     "base64",
		})
		if err != nil {
			return err
		}
		raw, err := base64.StdEncoding.DecodeString(rf.Content)
		if err != nil {
			return err
		}
		existing = string(raw)
		expect = gatewayplugin.WorkspaceWriteExpect{Size: &rf.Size, MtimeMs: &rf.MtimeMs, SHA256: rf.SHA256}
	}

	lines := make(map[string]struct{})
	for _, line := range strings.Split(existing, "\n") {
		lines[strings.TrimSpace(line)] = struct{}{}
	}
	var toAdd []string
	for _, p := range patterns {
		p = strings.TrimSpace(p)
		if p == "" {
			continue
		}
		if _, has := lines[p]; !has {
			lines[p] = struct{}{}
			toAdd = append(toAdd, p)
		}
	}
	if len(toAdd) == 0 {
		return nil
	}

	var b strings.Builder
	b.WriteString(existing)
	if len(existing) > 0 && !strings.HasSuffix(existing, "\n") {
		b.WriteByte('\n')
	}
	for _, p := range toAdd {
		b.WriteString(p)
		b.WriteByte('\n')
	}

	_, err = fc.WriteFile(ctx, gatewayplugin.WorkspaceWriteFileParams{
		WorkspaceRef: opened.WorkspaceRef,
		Host:         opened.Host,
		Path:         ".git/info/exclude",
		Content:      b.String(),
		Encoding:     "utf8",
		Expect:       expect,
	})
	return err
}

// MakeLocalTreeReadOnly keeps the files under rel, a directory in workDir, from being changed. The directories stay
// writable: one that is not could not even be deleted by the person it belongs to. No link is followed, on the way there
// or in there: what it leads to is not the plugin's.
func MakeLocalTreeReadOnly(workDir, rel string) {
	if strings.TrimSpace(workDir) == "" {
		return
	}
	dir, err := os.OpenRoot(workDir)
	for _, name := range strings.Split(rel, "/") {
		if err != nil {
			return
		}
		dir, err = openRealDir(dir, name)
	}
	if err != nil {
		return
	}
	defer func() { _ = dir.Close() }()
	_ = fs.WalkDir(dir.FS(), ".", func(p string, d fs.DirEntry, err error) error {
		if err == nil && d.Type().IsRegular() {
			_ = dir.Chmod(p, 0o444)
		}
		return nil
	})
}

// openRealDir opens a directory in another one, which it closes; not one behind a link.
func openRealDir(in *os.Root, name string) (*os.Root, error) {
	defer func() { _ = in.Close() }()
	at, err := in.Lstat(name)
	if err != nil {
		return nil, err
	}
	dir, err := in.OpenRoot(name)
	if err != nil {
		return nil, err
	}
	if is, err := dir.Stat("."); err != nil || !os.SameFile(at, is) {
		_ = dir.Close()
		return nil, fmt.Errorf("%s is not a directory of its own", name)
	}
	return dir, nil
}
