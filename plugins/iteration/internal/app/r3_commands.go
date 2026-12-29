package app

import (
	"context"
	"encoding/json"
	"fmt"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/landing"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// buildScopeGrantCommands converts cleaned preview commands into the gateway
// scope-grant payload so preview, grant approval, and landing_configs share a
// single source of truth.
func buildScopeGrantCommands(in d1bCommandsInput) *gatewayplugin.ScopeGrantCommands {
	cmds := cleanCommands(in)
	if len(cmds.Prepare) == 0 && len(cmds.Check) == 0 && len(cmds.Post) == 0 {
		return nil
	}
	return &gatewayplugin.ScopeGrantCommands{
		Prepare: cmds.Prepare,
		Check:   cmds.Check,
		Post:    cmds.Post,
	}
}

func loadLandingCommands(ctx context.Context, st *store.Store, iterID string) d1bCommandsInput {
	if st == nil {
		return d1bCommandsInput{}
	}
	cfg, err := st.GetLandingConfig(ctx, iterID)
	if err != nil {
		return d1bCommandsInput{}
	}
	var prep, check, post []string
	_ = json.Unmarshal([]byte(cfg.PrepareCommandsJSON), &prep)
	_ = json.Unmarshal([]byte(cfg.CheckCommandsJSON), &check)
	_ = json.Unmarshal([]byte(cfg.PostCommandsJSON), &post)
	return cleanCommands(d1bCommandsInput{
		Prepare: prep,
		Check:   check,
		Post:    post,
	})
}

func persistLandingConfigFromSummary(ctx context.Context, a *App, iterID, grantID string, summary d1bPreviewSummary) error {
	landingMgr, err := a.LandingManager()
	if err != nil {
		return err
	}
	cmds := cleanCommands(summary.Commands)
	cfg := landing.Config{
		IterationID:     iterID,
		Host:            summary.Host,
		RepoRoot:        summary.Directory,
		TargetRef:       summary.TargetBranch,
		GrantID:         grantID,
		PrepareCommands: cmds.Prepare,
		CheckCommands:   cmds.Check,
		PostCommands:    cmds.Post,
	}
	if prev, gErr := landingMgr.GetConfig(ctx, iterID); gErr == nil {
		cfg.PushEnabled = prev.PushEnabled
		cfg.PushRemote = prev.PushRemote
		cfg.MaxCASRetries = prev.MaxCASRetries
		cfg.ReclaimTaskWorktree = prev.ReclaimTaskWorktree
	}
	if _, err := landingMgr.SetConfig(ctx, cfg); err != nil {
		return fmt.Errorf("save landing config: %w", err)
	}
	return nil
}
