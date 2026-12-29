package worktree

import (
	"context"
	"encoding/base64"
	"io/fs"
	"os"
	"path/filepath"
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

// MakeLocalTreeWritable restores write permissions on a local directory tree so read-only
// staged inputs can be overwritten or removed during cleanup.
func MakeLocalTreeWritable(absDir string) {
	if strings.TrimSpace(absDir) == "" {
		return
	}
	if _, err := os.Stat(absDir); err != nil {
		return
	}
	_ = filepath.WalkDir(absDir, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			_ = os.Chmod(p, 0o755)
			return nil
		}
		if d.IsDir() {
			_ = os.Chmod(p, 0o755)
		} else {
			_ = os.Chmod(p, 0o644)
		}
		return nil
	})
}

// MakeLocalTreeReadOnly sets a local directory tree read-only (files 0444, dirs 0555)
// bottom-up so child files are chmodded before their parent directories lose write bits.
func MakeLocalTreeReadOnly(absDir string) {
	if strings.TrimSpace(absDir) == "" {
		return
	}
	if _, err := os.Stat(absDir); err != nil {
		return
	}
	var dirs []string
	_ = filepath.WalkDir(absDir, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if d.IsDir() {
			dirs = append(dirs, p)
		} else {
			_ = os.Chmod(p, 0o444)
		}
		return nil
	})
	for i := len(dirs) - 1; i >= 0; i-- {
		_ = os.Chmod(dirs[i], 0o555)
	}
}
