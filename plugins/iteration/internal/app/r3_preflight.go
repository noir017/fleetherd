package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"
)

const r3PreflightWSOverrideKey = "r3.preflight_ws"

type r3PreflightWorkspace interface {
	Open(ctx context.Context, params gatewayplugin.WorkspaceOpenParams) (gatewayplugin.WorkspaceOpenResult, error)
	Close(ctx context.Context, params gatewayplugin.WorkspaceCloseParams) (gatewayplugin.WorkspaceCloseResult, error)
	Git(ctx context.Context, params gatewayplugin.WorkspaceGitParams) (gatewayplugin.WorkspaceGitResult, error)
}

type r3PluginPreflightWS struct {
	p *gatewayplugin.Plugin
}

func (w r3PluginPreflightWS) Open(ctx context.Context, params gatewayplugin.WorkspaceOpenParams) (gatewayplugin.WorkspaceOpenResult, error) {
	return w.p.WorkspaceOpen(ctx, params)
}

func (w r3PluginPreflightWS) Close(ctx context.Context, params gatewayplugin.WorkspaceCloseParams) (gatewayplugin.WorkspaceCloseResult, error) {
	return w.p.WorkspaceClose(ctx, params)
}

func (w r3PluginPreflightWS) Git(ctx context.Context, params gatewayplugin.WorkspaceGitParams) (gatewayplugin.WorkspaceGitResult, error) {
	return w.p.WorkspaceGit(ctx, params)
}

func (a *App) preflightWorkspace() r3PreflightWorkspace {
	if raw, ok := a.service(r3PreflightWSOverrideKey); ok {
		if ws, ok := raw.(r3PreflightWorkspace); ok && ws != nil {
			return ws
		}
	}
	p := a.Plugin()
	if p == nil || !p.HasCapability(gatewayplugin.CapabilityWorkspaceFiles) {
		return nil
	}
	return r3PluginPreflightWS{p: p}
}

func (a *App) applyCreatePreflight(ctx context.Context, res *d2aPreviewResult) {
	if res == nil {
		return
	}
	issues := a.runCreatePreflight(ctx, res.Summary)
	if len(issues) == 0 {
		return
	}
	res.Issues = append(res.Issues, issues...)
	res.Valid = false
}

func (a *App) runCreatePreflight(ctx context.Context, summary d1bPreviewSummary) []d1bValidationIssue {
	var issues []d1bValidationIssue

	host := strings.TrimSpace(summary.Host)
	if host == "" {
		host = "local"
	}
	dir := strings.TrimSpace(summary.Directory)

	if dir != "" {
		if ws := a.preflightWorkspace(); ws != nil {
			issues = append(issues, preflightDirectory(ctx, ws, host, dir, summary.WorkspaceMode, summary.TargetBranch)...)
		}
	}

	if len(summary.Agents) > 0 {
		if agents, ok := a.fetchAvailableAgents(ctx); ok {
			issues = append(issues, preflightAgentsOnHost(host, summary.Agents, agents)...)
		}
	}

	return issues
}

func preflightDirectory(ctx context.Context, ws r3PreflightWorkspace, host, dir, workspaceMode, targetBranch string) []d1bValidationIssue {
	opened, err := ws.Open(ctx, gatewayplugin.WorkspaceOpenParams{
		Host: host,
		Root: dir,
	})
	if err != nil {
		return []d1bValidationIssue{classifyWorkspaceOpenIssue(host, dir, err)}
	}
	defer func() {
		_, _ = ws.Close(ctx, gatewayplugin.WorkspaceCloseParams{
			WorkspaceRef: opened.WorkspaceRef,
			Host:         opened.Host,
		})
	}()

	isWorktree := strings.TrimSpace(workspaceMode) == "" || strings.TrimSpace(workspaceMode) == d1bWorkspaceWorktree
	if !isWorktree {
		return nil
	}

	gitRes, gitErr := ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
		WorkspaceRef: opened.WorkspaceRef,
		Cwd:          ".",
		Args:         []string{"rev-parse", "--is-inside-work-tree"},
	})
	if gitErr != nil || !r3GitOK(gitRes) || strings.TrimSpace(gitRes.Stdout) != "true" {
		return []d1bValidationIssue{{
			Field:     "directory",
			Code:      "directory_not_git_repo",
			Message:   fmt.Sprintf("Directory %q is not a git repository (required for worktree mode).", dir),
			MessageZh: fmt.Sprintf("目录 %q 不是 git 仓库（工作树模式要求必须是 git 仓库）。", dir),
		}}
	}

	branch := strings.TrimSpace(targetBranch)
	if branch != "" {
		brRes, brErr := ws.Git(ctx, gatewayplugin.WorkspaceGitParams{
			WorkspaceRef: opened.WorkspaceRef,
			Cwd:          ".",
			Args:         []string{"rev-parse", "--verify", "--quiet", "refs/heads/" + branch},
		})
		if brErr != nil || !r3GitOK(brRes) {
			return []d1bValidationIssue{{
				Field:     "targetBranch",
				Code:      "target_branch_not_found",
				Message:   fmt.Sprintf("Target branch %q does not exist in %q.", branch, dir),
				MessageZh: fmt.Sprintf("目标分支 %q 在仓库 %q 中不存在。", branch, dir),
			}}
		}
	}

	return nil
}

func r3GitOK(res gatewayplugin.WorkspaceGitResult) bool {
	if res.ExitCode == nil {
		return true
	}
	return *res.ExitCode == 0
}

func classifyWorkspaceOpenIssue(host, dir string, err error) d1bValidationIssue {
	reason := extractRPCReason(err)
	msg := err.Error()
	lower := strings.ToLower(msg)

	switch {
	case reason == "unknown_host" || strings.Contains(lower, "is not configured or reachable"):
		return d1bValidationIssue{
			Field:     "host",
			Code:      "host_unreachable",
			Message:   fmt.Sprintf("Host %q is not configured or reachable.", host),
			MessageZh: fmt.Sprintf("主机 %q 未配置或不可达。", host),
		}
	case reason == "unauthorized_root" || strings.Contains(lower, "outside authorized roots"):
		return d1bValidationIssue{
			Field:     "directory",
			Code:      "directory_outside_authorized_roots",
			Message:   fmt.Sprintf("Directory %q on %q is outside the gateway's authorized roots.", dir, host),
			MessageZh: fmt.Sprintf("目录 %q（主机 %q）不在网关允许的范围内。", dir, host),
		}
	case strings.Contains(lower, "is not a directory"):
		return d1bValidationIssue{
			Field:     "directory",
			Code:      "directory_not_dir",
			Message:   fmt.Sprintf("Path %q on %q is not a directory.", dir, host),
			MessageZh: fmt.Sprintf("路径 %q（主机 %q）不是目录。", dir, host),
		}
	case reason == "root_not_directory" || strings.Contains(lower, "does not exist") || strings.Contains(lower, "not a reachable directory"):
		return d1bValidationIssue{
			Field:     "directory",
			Code:      "directory_not_found",
			Message:   fmt.Sprintf("Directory %q does not exist on %q.", dir, host),
			MessageZh: fmt.Sprintf("目录 %q 在主机 %q 上不存在。", dir, host),
		}
	default:
		return d1bValidationIssue{
			Field:     "directory",
			Code:      "directory_unavailable",
			Message:   fmt.Sprintf("Directory %q on %q cannot be opened: %s", dir, host, msg),
			MessageZh: fmt.Sprintf("无法打开目录 %q（主机 %q）：%s", dir, host, msg),
		}
	}
}

func extractRPCReason(err error) string {
	var rpcErr *gatewayplugin.RPCError
	if !errors.As(err, &rpcErr) || len(rpcErr.Data) == 0 {
		return ""
	}
	var payload struct {
		Reason string `json:"reason"`
	}
	if json.Unmarshal(rpcErr.Data, &payload) != nil {
		return ""
	}
	return strings.TrimSpace(payload.Reason)
}

func preflightAgentsOnHost(targetHost string, selected []d1bAuthorizedAgent, available []d1bAgentOption) []d1bValidationIssue {
	byID := make(map[string]d1bAgentOption, len(available))
	for _, ag := range available {
		byID[strings.TrimSpace(ag.AgentID)] = ag
	}

	seen := make(map[string]struct{}, len(selected))
	var issues []d1bValidationIssue
	for _, sel := range selected {
		id := strings.TrimSpace(sel.AgentID)
		if id == "" {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}

		opt, exists := byID[id]
		if !exists {
			issues = append(issues, d1bValidationIssue{
				Field:     "roles",
				Code:      "agent_not_found",
				Message:   fmt.Sprintf("Selected agent %q is not configured on this gateway.", id),
				MessageZh: fmt.Sprintf("所选智能体 %q 未在当前网关配置。", id),
			})
			continue
		}

		agentHost := resolveAgentHost(opt)
		if agentHost != "" && agentHost != targetHost {
			issues = append(issues, d1bValidationIssue{
				Field:     "roles",
				Code:      "agent_host_mismatch",
				Message:   fmt.Sprintf("Selected agent %q runs on %q, not on %q.", id, agentHost, targetHost),
				MessageZh: fmt.Sprintf("所选智能体 %q 在主机 %q 上，不在目标主机 %q 上。", id, agentHost, targetHost),
			})
		}
	}
	return issues
}

func resolveAgentHost(opt d1bAgentOption) string {
	if h := strings.TrimSpace(opt.Host); h != "" {
		return h
	}
	if opt.HostStatus == gatewayplugin.AgentHostStatusLocal {
		return "local"
	}
	if idx := strings.LastIndex(opt.AgentID, "@"); idx > 0 && idx < len(opt.AgentID)-1 {
		return strings.TrimSpace(opt.AgentID[idx+1:])
	}
	if opt.HostStatus != "" && opt.HostStatus != gatewayplugin.AgentHostStatusLocal {
		return "remote"
	}
	return ""
}
