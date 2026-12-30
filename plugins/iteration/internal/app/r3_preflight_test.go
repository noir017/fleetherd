package app

import (
	"context"
	"encoding/json"
	"errors"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"
)

type fakePreflightWS struct {
	openErr   error
	gitFn     func(args []string) (gatewayplugin.WorkspaceGitResult, error)
	closed    int
	openHosts []string
}

func (f *fakePreflightWS) Open(_ context.Context, params gatewayplugin.WorkspaceOpenParams) (gatewayplugin.WorkspaceOpenResult, error) {
	f.openHosts = append(f.openHosts, params.Host)
	if f.openErr != nil {
		return gatewayplugin.WorkspaceOpenResult{}, f.openErr
	}
	return gatewayplugin.WorkspaceOpenResult{WorkspaceRef: "ws-preflight", Host: params.Host, Root: params.Root}, nil
}

func (f *fakePreflightWS) Close(_ context.Context, _ gatewayplugin.WorkspaceCloseParams) (gatewayplugin.WorkspaceCloseResult, error) {
	f.closed++
	return gatewayplugin.WorkspaceCloseResult{Closed: true}, nil
}

func (f *fakePreflightWS) Git(_ context.Context, params gatewayplugin.WorkspaceGitParams) (gatewayplugin.WorkspaceGitResult, error) {
	if f.gitFn != nil {
		return f.gitFn(params.Args)
	}
	zero := 0
	return gatewayplugin.WorkspaceGitResult{ExitCode: &zero, Stdout: "true\n"}, nil
}

func r3IntPtr(v int) *int { return &v }

func r3ValidDraftWithRoles(host, dir, mode, branch string, workers, reviewers []string) map[string]any {
	workerList := make([]map[string]any, 0, len(workers))
	for _, id := range workers {
		workerList = append(workerList, map[string]any{"agentId": id})
	}
	reviewerList := make([]map[string]any, 0, len(reviewers))
	for _, id := range reviewers {
		reviewerList = append(reviewerList, map[string]any{"agentId": id})
	}
	verifyMode := "none"
	if len(reviewers) > 0 {
		verifyMode = "all"
	}
	return map[string]any{
		"template":         "checklist",
		"title":            "Preflight Check",
		"host":             host,
		"directory":        dir,
		"workspaceMode":    mode,
		"targetBranch":     branch,
		"checklistText":    "T1: do work",
		"verificationMode": verifyMode,
		"roles": map[string]any{
			"worker":   workerList,
			"reviewer": reviewerList,
			"manager":  []map[string]any{},
		},
	}
}

func r3ValidDraft(dir, mode, branch, agentID string) map[string]any {
	return r3ValidDraftWithRoles("local", dir, mode, branch, []string{agentID}, nil)
}

func TestR3PreflightBlocksInvalidPreviewAndStart(t *testing.T) {
	cases := []struct {
		name      string
		host      string
		ws        *fakePreflightWS
		agents    []gatewayplugin.AgentHealthRecord
		mode      string
		branch    string
		agentID   string
		reviewers []string
		wantCode  string
		wantValid bool
	}{
		{
			name: "directory_not_found",
			ws: &fakePreflightWS{
				openErr: gatewayplugin.NewRPCError(gatewayplugin.ErrCodeInvalidParams, "workspace root does not exist: /tmp/nope", json.RawMessage(`{"reason":"root_not_directory"}`)),
			},
			mode:     "worktree",
			branch:   "main",
			agentID:  "w1",
			wantCode: "directory_not_found",
		},
		{
			name: "directory_outside_authorized_roots",
			ws: &fakePreflightWS{
				openErr: gatewayplugin.NewRPCError(gatewayplugin.ErrCodePermissionDenied, `workspace root "/outside" on "local" is outside authorized roots`, json.RawMessage(`{"reason":"unauthorized_root"}`)),
			},
			mode:     "worktree",
			branch:   "main",
			agentID:  "w1",
			wantCode: "directory_outside_authorized_roots",
		},
		{
			name: "directory_not_git_repo_in_worktree_mode",
			ws: &fakePreflightWS{
				gitFn: func(args []string) (gatewayplugin.WorkspaceGitResult, error) {
					return gatewayplugin.WorkspaceGitResult{ExitCode: r3IntPtr(128), Stderr: "not a git repository"}, nil
				},
			},
			mode:     "worktree",
			branch:   "main",
			agentID:  "w1",
			wantCode: "directory_not_git_repo",
		},
		{
			name: "non_git_allowed_in_shared_mode",
			ws: &fakePreflightWS{
				gitFn: func(args []string) (gatewayplugin.WorkspaceGitResult, error) {
					return gatewayplugin.WorkspaceGitResult{}, errors.New("should not call git in shared mode")
				},
			},
			agents: []gatewayplugin.AgentHealthRecord{
				{AgentID: "w1", Host: "local", HostStatus: gatewayplugin.AgentHostStatusLocal, Availability: gatewayplugin.AgentAvailabilityAvailable},
			},
			mode:      "shared",
			branch:    "",
			agentID:   "w1",
			wantValid: true,
		},
		{
			name: "target_branch_not_found",
			ws: &fakePreflightWS{
				gitFn: func(args []string) (gatewayplugin.WorkspaceGitResult, error) {
					if len(args) >= 2 && args[1] == "--is-inside-work-tree" {
						return gatewayplugin.WorkspaceGitResult{ExitCode: r3IntPtr(0), Stdout: "true\n"}, nil
					}
					return gatewayplugin.WorkspaceGitResult{ExitCode: r3IntPtr(1)}, nil
				},
			},
			mode:     "worktree",
			branch:   "release",
			agentID:  "w1",
			wantCode: "target_branch_not_found",
		},
		{
			name: "agent_on_different_host",
			ws:   &fakePreflightWS{},
			agents: []gatewayplugin.AgentHealthRecord{
				{AgentID: "w-remote", Host: "box-b", HostStatus: gatewayplugin.AgentHostStatusOnline, Availability: gatewayplugin.AgentAvailabilityAvailable},
			},
			mode:     "worktree",
			branch:   "main",
			agentID:  "w-remote",
			wantCode: "agent_host_mismatch",
		},
		{
			name: "agent_not_configured",
			ws:   &fakePreflightWS{},
			agents: []gatewayplugin.AgentHealthRecord{
				{AgentID: "w1", Host: "local", HostStatus: gatewayplugin.AgentHostStatusLocal, Availability: gatewayplugin.AgentAvailabilityAvailable},
			},
			mode:     "worktree",
			branch:   "main",
			agentID:  "ghost",
			wantCode: "agent_not_found",
		},
		{
			name: "happy_path_worktree",
			ws:   &fakePreflightWS{},
			agents: []gatewayplugin.AgentHealthRecord{
				{AgentID: "w1", Host: "local", HostStatus: gatewayplugin.AgentHostStatusLocal, Availability: gatewayplugin.AgentAvailabilityAvailable},
			},
			mode:      "worktree",
			branch:    "main",
			agentID:   "w1",
			wantValid: true,
		},
		{
			name: "happy_path_remote_same_host",
			host: "devbox",
			ws:   &fakePreflightWS{},
			agents: []gatewayplugin.AgentHealthRecord{
				{AgentID: "w-remote", Host: "devbox", HostStatus: gatewayplugin.AgentHostStatusOnline, Availability: gatewayplugin.AgentAvailabilityAvailable},
				{AgentID: "r-remote", Host: "devbox", HostStatus: gatewayplugin.AgentHostStatusOnline, Availability: gatewayplugin.AgentAvailabilityAvailable},
			},
			mode:      "worktree",
			branch:    "main",
			agentID:   "w-remote",
			reviewers: []string{"r-remote"},
			wantValid: true,
		},
		{
			name: "mixed_remote_worker_and_local_reviewer",
			host: "devbox",
			ws:   &fakePreflightWS{},
			agents: []gatewayplugin.AgentHealthRecord{
				{AgentID: "w-remote", Host: "devbox", HostStatus: gatewayplugin.AgentHostStatusOnline, Availability: gatewayplugin.AgentAvailabilityAvailable},
				{AgentID: "r-local", Host: "local", HostStatus: gatewayplugin.AgentHostStatusLocal, Availability: gatewayplugin.AgentAvailabilityAvailable},
			},
			mode:      "worktree",
			branch:    "main",
			agentID:   "w-remote",
			reviewers: []string{"r-local"},
			wantCode:  "agent_host_mismatch",
		},
		{
			name: "mixed_two_remote_hosts",
			host: "devbox",
			ws:   &fakePreflightWS{},
			agents: []gatewayplugin.AgentHealthRecord{
				{AgentID: "w-remote", Host: "devbox", HostStatus: gatewayplugin.AgentHostStatusOnline, Availability: gatewayplugin.AgentAvailabilityAvailable},
				{AgentID: "r-other", Host: "box-b", HostStatus: gatewayplugin.AgentHostStatusOnline, Availability: gatewayplugin.AgentAvailabilityAvailable},
			},
			mode:      "worktree",
			branch:    "main",
			agentID:   "w-remote",
			reviewers: []string{"r-other"},
			wantCode:  "agent_host_mismatch",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			a, reg := newTestViewApp(t)
			a.setService(r3PreflightWSOverrideKey, r3PreflightWorkspace(tc.ws))
			if tc.agents != nil {
				agents := tc.agents
				a.setService(d1bAgentsHealthOverrideKey, d1bAgentsHealthFn(func(_ context.Context) ([]gatewayplugin.AgentHealthRecord, bool, error) {
					return agents, true, nil
				}))
			}
			var capturedGrantHost string
			a.setService(d1bScopeGrantOverrideKey, d1bScopeGrantFn(func(_ context.Context, params gatewayplugin.RequestScopeGrantParams) (gatewayplugin.RequestScopeGrantResult, error) {
				capturedGrantHost = params.Host
				return gatewayplugin.RequestScopeGrantResult{
					Grant: gatewayplugin.ScopeGrant{
						GrantID:  "grant-test",
						PluginID: "iteration",
						ScopeID:  params.ScopeID,
						Host:     params.Host,
						Roots:    params.Roots,
						Agents:   params.Agents,
						Purposes: params.Purposes,
					},
				}, nil
			}))
			targetHost := tc.host
			if targetHost == "" {
				targetHost = "local"
			}
			params, _ := json.Marshal(r3ValidDraftWithRoles(targetHost, "/repo", tc.mode, tc.branch, []string{tc.agentID}, tc.reviewers))

			pvRaw, err := callView(t, reg, gatewayplugin.ViewCallRequest{
				Instance: "inst-1",
				View:     IterationsViewID,
				Method:   "ui.create.preview",
				Params:   params,
				Context:  d1bHumanCtx(""),
			})
			if err != nil {
				t.Fatalf("ui.create.preview: %v", err)
			}
			var pv d2aPreviewResult
			b, _ := json.Marshal(pvRaw)
			if err := json.Unmarshal(b, &pv); err != nil {
				t.Fatalf("unmarshal preview: %v", err)
			}
			if pv.Valid != tc.wantValid {
				t.Fatalf("preview.Valid = %v, want %v (issues=%+v)", pv.Valid, tc.wantValid, pv.Issues)
			}
			if !tc.wantValid {
				found := false
				for _, iss := range pv.Issues {
					if iss.Code == tc.wantCode {
						found = true
						if iss.Message == "" || iss.MessageZh == "" {
							t.Fatalf("issue %+v missing EN/ZH message", iss)
						}
					}
				}
				if !found {
					t.Fatalf("expected issue code %q, got %+v", tc.wantCode, pv.Issues)
				}

				_, startErr := callView(t, reg, gatewayplugin.ViewCallRequest{
					Instance: "inst-1",
					View:     IterationsViewID,
					Method:   "ui.create.start",
					Params:   params,
					Context:  d1bHumanCtx("tok-1"),
				})
				if startErr == nil {
					t.Fatalf("expected ui.create.start to fail for %s, got nil", tc.name)
				}
			} else {
				if pv.Summary.Host != targetHost {
					t.Fatalf("preview.Summary.Host = %q, want %q", pv.Summary.Host, targetHost)
				}
				if len(tc.ws.openHosts) == 0 || tc.ws.openHosts[0] != targetHost {
					t.Fatalf("workspace Open hosts = %v, want %q", tc.ws.openHosts, targetHost)
				}
				if _, startErr := callView(t, reg, gatewayplugin.ViewCallRequest{
					Instance: "inst-1",
					View:     IterationsViewID,
					Method:   "ui.create.start",
					Params:   params,
					Context:  d1bHumanCtx("tok-1"),
				}); startErr != nil {
					t.Fatalf("expected ui.create.start to succeed for %s, got %v", tc.name, startErr)
				}
				if capturedGrantHost != targetHost {
					t.Fatalf("scope grant Host = %q, want %q", capturedGrantHost, targetHost)
				}
			}
		})
	}
}
