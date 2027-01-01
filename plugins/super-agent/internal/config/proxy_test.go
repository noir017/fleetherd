package config

import (
	"encoding/json"
	"testing"
)

func TestProxyDefaultsAndParsing(t *testing.T) {
	def := Defaults()
	if def.Proxy.Enabled {
		t.Fatal("proxy.enabled must default to false")
	}
	if def.Proxy.Scope != "work_sessions" {
		t.Fatalf("proxy.scope default = %q, want work_sessions", def.Proxy.Scope)
	}
	if def.Runtime.OfflineThresholdMinutes != 30 {
		t.Fatalf("offline_threshold_minutes default = %d, want 30", def.Runtime.OfflineThresholdMinutes)
	}

	cfg, err := ParseMap(2, map[string]json.RawMessage{
		"proxy.enabled":                     json.RawMessage(`true`),
		"proxy.scope":                       json.RawMessage(`"agents"`),
		"proxy.allowed_agents":              json.RawMessage(`"claude, codex, claude"`),
		"proxy.excluded_agents":             json.RawMessage(`["gemini","private-bot"]`),
		"runtime.offline_threshold_minutes": json.RawMessage(`45`),
	})
	if err != nil {
		t.Fatalf("ParseMap: %v", err)
	}
	if !cfg.Proxy.Enabled || cfg.Proxy.Scope != "agents" || cfg.Runtime.OfflineThresholdMinutes != 45 {
		t.Fatalf("unexpected parsed proxy cfg: %+v", cfg.Proxy)
	}
	if len(cfg.Proxy.AllowedAgents) != 2 || cfg.Proxy.AllowedAgents[0] != "claude" || cfg.Proxy.AllowedAgents[1] != "codex" {
		t.Fatalf("unexpected allowed_agents: %v", cfg.Proxy.AllowedAgents)
	}
	if len(cfg.Proxy.ExcludedAgents) != 2 || cfg.Proxy.ExcludedAgents[0] != "gemini" || cfg.Proxy.ExcludedAgents[1] != "private-bot" {
		t.Fatalf("unexpected excluded_agents: %v", cfg.Proxy.ExcludedAgents)
	}

	// Unknown scope fails closed with a validation error.
	if _, err := ParseMap(3, map[string]json.RawMessage{"proxy.scope": json.RawMessage(`"everything"`)}); err == nil {
		t.Fatal("expected error for invalid proxy.scope")
	}
}
