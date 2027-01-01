package config

import (
	"encoding/json"
	"testing"
)

func TestDefaultsAndRoleInheritance(t *testing.T) {
	cfg := Defaults()
	if cfg.Runtime.OfflineThresholdMinutes != 30 ||
		cfg.Runtime.PatrolIntervalMinutes != 30 ||
		cfg.Runtime.ArchiveDelayHours != 24 ||
		cfg.Runtime.MaxConcurrentWork != 3 ||
		cfg.Runtime.MaxAutoRetries != 3 ||
		cfg.Runtime.NudgeIntervalMinutes != 30 ||
		cfg.Collaboration.DefaultDepth != "assist" {
		t.Fatalf("unexpected §7 defaults: %+v %+v", cfg.Runtime, cfg.Collaboration)
	}

	cfg.Main = RoleSpec{Agent: "claude", Model: "sonnet", Effort: "medium"}
	roles := cfg.ResolveRoles("fallback")
	if roles.Main.Agent != "claude" || roles.Main.Model != "sonnet" || roles.Main.Effort != "medium" {
		t.Fatalf("unexpected main role: %+v", roles.Main)
	}
	if !roles.Duty.Inherited || roles.Duty.Agent != "claude" || roles.Duty.Model != "sonnet" || roles.Duty.Effort != "medium" {
		t.Fatalf("duty should inherit main: %+v", roles.Duty)
	}
	if !roles.Work.Inherited || roles.Work.Agent != "claude" || roles.Work.Model != "sonnet" || roles.Work.Effort != "medium" {
		t.Fatalf("work should inherit main: %+v", roles.Work)
	}

	cfg.Work = RoleSpec{Agent: "codex", Effort: "high"}
	roles = cfg.ResolveRoles("fallback")
	if roles.Work.Inherited || roles.Work.Agent != "codex" || roles.Work.Model != "sonnet" || roles.Work.Effort != "high" {
		t.Fatalf("work should override agent/effort and inherit model: %+v", roles.Work)
	}
}

func TestParseMapValidation(t *testing.T) {
	raw := map[string]json.RawMessage{
		"roles.main.agent":                json.RawMessage(`"agent-a"`),
		"roles.duty.effort":               json.RawMessage(`"low"`),
		"runtime.archive_delay_hours":     json.RawMessage(`0`),
		"runtime.max_concurrent_work":     json.RawMessage(`5`),
		"runtime.patrol_interval_minutes": json.RawMessage(`15`),
	}
	cfg, err := ParseMap(2, raw)
	if err != nil {
		t.Fatalf("ParseMap: %v", err)
	}
	if cfg.Revision != 2 || cfg.Main.Agent != "agent-a" || cfg.Duty.Effort != "low" || cfg.Runtime.ArchiveDelayHours != 0 || cfg.Runtime.MaxConcurrentWork != 5 {
		t.Fatalf("unexpected parsed config: %+v", cfg)
	}

	bad := map[string]json.RawMessage{
		"roles.duty.effort": json.RawMessage(`"extreme"`),
	}
	if _, err := ParseMap(3, bad); err == nil {
		t.Fatal("expected invalid effort error")
	}

	badRange := map[string]json.RawMessage{
		"runtime.max_concurrent_work": json.RawMessage(`99`),
	}
	if _, err := ParseMap(4, badRange); err == nil {
		t.Fatal("expected out-of-range error")
	}

	badNegativeArchive := map[string]json.RawMessage{
		"runtime.archive_delay_hours": json.RawMessage(`-1`),
	}
	if _, err := ParseMap(5, badNegativeArchive); err == nil {
		t.Fatal("expected negative archive_delay_hours error")
	}

	okDepth, err := ParseMap(6, map[string]json.RawMessage{
		"collaboration.default_depth": json.RawMessage(`"observe"`),
	})
	if err != nil || okDepth.Collaboration.DefaultDepth != "observe" {
		t.Fatalf("expected valid collaboration.default_depth=observe, got %+v err=%v", okDepth.Collaboration, err)
	}
	if _, err := ParseMap(7, map[string]json.RawMessage{
		"collaboration.default_depth": json.RawMessage(`"admin"`),
	}); err == nil {
		t.Fatal("expected invalid collaboration.default_depth error")
	}
}
