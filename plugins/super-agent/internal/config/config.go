package config

import (
	"encoding/json"
	"fmt"
	"strings"
)

const (
	DefaultPrimaryTitle            = "Super Agent"
	DefaultOfflineThresholdMinutes = 30
	DefaultPatrolIntervalMinutes   = 30
	DefaultArchiveDelayHours       = 24
	DefaultMaxConcurrentWork       = 3
	DefaultMaxAutoRetries          = 3
	DefaultNudgeIntervalMinutes    = 30
	DefaultAlertMergeWindowMinutes = 30
	DefaultCollabDepth             = "assist"
	DefaultProxyScope              = "work_sessions"
)

// RoleSpec holds raw agent/model/effort settings for one role.
type RoleSpec struct {
	Agent  string `json:"agent"`
	Model  string `json:"model"`
	Effort string `json:"effort"`
}

// EffectiveRole shows the resolved role values after inheritance from main.
type EffectiveRole struct {
	Agent     string `json:"agent"`
	Model     string `json:"model"`
	Effort    string `json:"effort"`
	Inherited bool   `json:"inherited"`
}

// RuntimeConfig holds operational thresholds from §7.
type RuntimeConfig struct {
	OfflineThresholdMinutes int `json:"offlineThresholdMinutes"`
	PatrolIntervalMinutes   int `json:"patrolIntervalMinutes"`
	ArchiveDelayHours       int `json:"archiveDelayHours"`
	MaxConcurrentWork       int `json:"maxConcurrentWork"`
	MaxAutoRetries          int `json:"maxAutoRetries"`
	NudgeIntervalMinutes    int `json:"nudgeIntervalMinutes"`
}

// SubscriptionConfig controls which gateway events feed the duty queue.
type SubscriptionConfig struct {
	FocusEvents       bool `json:"focusEvents"`
	ExecutionFailures bool `json:"executionFailures"`
	ScheduleFailures  bool `json:"scheduleFailures"`
	PatrolEnabled     bool `json:"patrolEnabled"`
}

// NotificationConfig controls alert deduplication and delivery tiers.
type NotificationConfig struct {
	AlertMergeWindowMinutes int `json:"alertMergeWindowMinutes"`
}

// CollaborationConfig controls Super Agent's default intervention depth on external sources.
type CollaborationConfig struct {
	DefaultDepth string `json:"defaultDepth"`
}

// ProxyConfig controls offline permission proxy approval (off by default).
type ProxyConfig struct {
	Enabled        bool     `json:"enabled"`
	Scope          string   `json:"scope"`
	AllowedAgents  []string `json:"allowedAgents"`
	ExcludedAgents []string `json:"excludedAgents"`
}

// Config is the validated Super Agent settings snapshot.
type Config struct {
	Revision      int                 `json:"revision"`
	PrimaryTitle  string              `json:"primaryTitle"`
	Main          RoleSpec            `json:"main"`
	Duty          RoleSpec            `json:"duty"`
	Work          RoleSpec            `json:"work"`
	Runtime       RuntimeConfig       `json:"runtime"`
	Subscriptions SubscriptionConfig  `json:"subscriptions"`
	Notifications NotificationConfig  `json:"notifications"`
	Collaboration CollaborationConfig `json:"collaboration"`
	Proxy         ProxyConfig         `json:"proxy"`
}

// ResolvedRoles holds effective main/duty/work role bindings.
type ResolvedRoles struct {
	Main EffectiveRole `json:"main"`
	Duty EffectiveRole `json:"duty"`
	Work EffectiveRole `json:"work"`
}

// Defaults returns the baseline §7 configuration.
func Defaults() Config {
	return Config{
		PrimaryTitle: DefaultPrimaryTitle,
		Runtime: RuntimeConfig{
			OfflineThresholdMinutes: DefaultOfflineThresholdMinutes,
			PatrolIntervalMinutes:   DefaultPatrolIntervalMinutes,
			ArchiveDelayHours:       DefaultArchiveDelayHours,
			MaxConcurrentWork:       DefaultMaxConcurrentWork,
			MaxAutoRetries:          DefaultMaxAutoRetries,
			NudgeIntervalMinutes:    DefaultNudgeIntervalMinutes,
		},
		Subscriptions: SubscriptionConfig{
			FocusEvents:       true,
			ExecutionFailures: true,
			ScheduleFailures:  true,
			PatrolEnabled:     true,
		},
		Notifications: NotificationConfig{
			AlertMergeWindowMinutes: DefaultAlertMergeWindowMinutes,
		},
		Collaboration: CollaborationConfig{
			DefaultDepth: DefaultCollabDepth,
		},
		Proxy: ProxyConfig{
			Enabled:        false,
			Scope:          DefaultProxyScope,
			AllowedAgents:  []string{},
			ExcludedAgents: []string{},
		},
	}
}

// ResolveRoles resolves duty and work by inheriting unset fields from main.
// fallbackMainAgent is used when roles.main.agent is empty.
func (c Config) ResolveRoles(fallbackMainAgent string) ResolvedRoles {
	mainAgent := strings.TrimSpace(c.Main.Agent)
	if mainAgent == "" {
		mainAgent = strings.TrimSpace(fallbackMainAgent)
	}
	mainRole := EffectiveRole{
		Agent:     mainAgent,
		Model:     strings.TrimSpace(c.Main.Model),
		Effort:    strings.TrimSpace(c.Main.Effort),
		Inherited: false,
	}
	return ResolvedRoles{
		Main: mainRole,
		Duty: resolveChild(c.Duty, mainRole),
		Work: resolveChild(c.Work, mainRole),
	}
}

func resolveChild(raw RoleSpec, parent EffectiveRole) EffectiveRole {
	agent := strings.TrimSpace(raw.Agent)
	model := strings.TrimSpace(raw.Model)
	effort := strings.TrimSpace(raw.Effort)
	inherited := agent == "" && model == "" && effort == ""
	if agent == "" {
		agent = parent.Agent
	}
	if model == "" {
		model = parent.Model
	}
	if effort == "" {
		effort = parent.Effort
	}
	return EffectiveRole{
		Agent:     agent,
		Model:     model,
		Effort:    effort,
		Inherited: inherited,
	}
}

// ParseMap decodes a gateway settings map into a validated Config.
func ParseMap(revision int, raw map[string]json.RawMessage) (Config, error) {
	cfg := Defaults()
	cfg.Revision = revision
	if len(raw) == 0 {
		return cfg, nil
	}

	var err error
	if v, ok := raw["primary.title"]; ok {
		s, e := decodeString(v, "primary.title")
		if e != nil {
			return cfg, e
		}
		if strings.TrimSpace(s) != "" {
			cfg.PrimaryTitle = strings.TrimSpace(s)
		}
	}

	if cfg.Main, err = parseRole(raw, "roles.main"); err != nil {
		return cfg, err
	}
	if cfg.Duty, err = parseRole(raw, "roles.duty"); err != nil {
		return cfg, err
	}
	if cfg.Work, err = parseRole(raw, "roles.work"); err != nil {
		return cfg, err
	}

	intFields := []struct {
		key      string
		min, max int
		dst      *int
	}{
		{"runtime.offline_threshold_minutes", 1, 1440, &cfg.Runtime.OfflineThresholdMinutes},
		{"runtime.patrol_interval_minutes", 1, 1440, &cfg.Runtime.PatrolIntervalMinutes},
		{"runtime.archive_delay_hours", 0, 720, &cfg.Runtime.ArchiveDelayHours},
		{"runtime.max_concurrent_work", 1, 20, &cfg.Runtime.MaxConcurrentWork},
		{"runtime.max_auto_retries", 0, 20, &cfg.Runtime.MaxAutoRetries},
		{"runtime.nudge_interval_minutes", 1, 1440, &cfg.Runtime.NudgeIntervalMinutes},
		{"notifications.alert_merge_window_minutes", 1, 1440, &cfg.Notifications.AlertMergeWindowMinutes},
	}
	for _, f := range intFields {
		v, ok := raw[f.key]
		if !ok {
			continue
		}
		n, e := decodeInt(v, f.key, f.min, f.max)
		if e != nil {
			return cfg, e
		}
		*f.dst = n
	}

	boolFields := []struct {
		key string
		dst *bool
	}{
		{"subscriptions.focus_events", &cfg.Subscriptions.FocusEvents},
		{"subscriptions.execution_failures", &cfg.Subscriptions.ExecutionFailures},
		{"subscriptions.schedule_failures", &cfg.Subscriptions.ScheduleFailures},
		{"subscriptions.patrol_enabled", &cfg.Subscriptions.PatrolEnabled},
		{"proxy.enabled", &cfg.Proxy.Enabled},
	}
	for _, f := range boolFields {
		v, ok := raw[f.key]
		if !ok {
			continue
		}
		b, e := decodeBool(v, f.key)
		if e != nil {
			return cfg, e
		}
		*f.dst = b
	}
	if v, ok := raw["collaboration.default_depth"]; ok {
		s, e := decodeString(v, "collaboration.default_depth")
		if e != nil {
			return cfg, e
		}
		if e := validateCollabDepth(s, "collaboration.default_depth"); e != nil {
			return cfg, e
		}
		cfg.Collaboration.DefaultDepth = s
	}
	if v, ok := raw["proxy.scope"]; ok {
		s, e := decodeString(v, "proxy.scope")
		if e != nil {
			return cfg, e
		}
		if e := validateProxyScope(s, "proxy.scope"); e != nil {
			return cfg, e
		}
		cfg.Proxy.Scope = s
	}
	if v, ok := raw["proxy.allowed_agents"]; ok {
		list, e := decodeStringList(v, "proxy.allowed_agents")
		if e != nil {
			return cfg, e
		}
		cfg.Proxy.AllowedAgents = list
	}
	if v, ok := raw["proxy.excluded_agents"]; ok {
		list, e := decodeStringList(v, "proxy.excluded_agents")
		if e != nil {
			return cfg, e
		}
		cfg.Proxy.ExcludedAgents = list
	}
	return cfg, nil
}

// ParseInitJSON decodes the raw protocol.initialize config JSON object.
func ParseInitJSON(raw json.RawMessage) (Config, error) {
	if len(raw) == 0 || string(raw) == "null" {
		return Defaults(), nil
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(raw, &m); err != nil {
		return Defaults(), fmt.Errorf("decode initial config: %w", err)
	}
	return ParseMap(0, m)
}

func parseRole(raw map[string]json.RawMessage, prefix string) (RoleSpec, error) {
	var spec RoleSpec
	var err error
	if v, ok := raw[prefix+".agent"]; ok {
		if spec.Agent, err = decodeString(v, prefix+".agent"); err != nil {
			return spec, err
		}
	}
	if v, ok := raw[prefix+".model"]; ok {
		if spec.Model, err = decodeString(v, prefix+".model"); err != nil {
			return spec, err
		}
	}
	if v, ok := raw[prefix+".effort"]; ok {
		if spec.Effort, err = decodeString(v, prefix+".effort"); err != nil {
			return spec, err
		}
		if err = validateEffort(spec.Effort, prefix+".effort"); err != nil {
			return spec, err
		}
	}
	return spec, nil
}

func validateEffort(v, key string) error {
	switch strings.TrimSpace(v) {
	case "", "low", "medium", "high":
		return nil
	default:
		return fmt.Errorf("%s must be one of \"\", low, medium, high (got %q)", key, v)
	}
}

func validateCollabDepth(v, key string) error {
	switch strings.TrimSpace(v) {
	case "off", "observe", "assist", "manage":
		return nil
	default:
		return fmt.Errorf("%s must be one of off, observe, assist, manage (got %q)", key, v)
	}
}

func validateProxyScope(v, key string) error {
	switch strings.TrimSpace(v) {
	case "work_sessions", "agents", "all_except":
		return nil
	default:
		return fmt.Errorf("%s must be one of work_sessions, agents, all_except (got %q)", key, v)
	}
}

func decodeStringList(raw json.RawMessage, key string) ([]string, error) {
	var arr []string
	if err := json.Unmarshal(raw, &arr); err == nil {
		return normalizeAgentList(arr), nil
	}
	var csv string
	if err := json.Unmarshal(raw, &csv); err == nil {
		return normalizeAgentList(strings.Split(csv, ",")), nil
	}
	return nil, fmt.Errorf("%s must be a comma-separated string or string array", key)
}

func normalizeAgentList(items []string) []string {
	out := make([]string, 0, len(items))
	seen := make(map[string]struct{}, len(items))
	for _, raw := range items {
		s := strings.TrimSpace(raw)
		if s == "" {
			continue
		}
		if _, ok := seen[s]; ok {
			continue
		}
		seen[s] = struct{}{}
		out = append(out, s)
	}
	return out
}

func decodeString(raw json.RawMessage, key string) (string, error) {
	var s string
	if err := json.Unmarshal(raw, &s); err != nil {
		return "", fmt.Errorf("%s must be a string", key)
	}
	return strings.TrimSpace(s), nil
}

func decodeInt(raw json.RawMessage, key string, minVal, maxVal int) (int, error) {
	var n int
	if err := json.Unmarshal(raw, &n); err != nil {
		return 0, fmt.Errorf("%s must be an integer", key)
	}
	if n < minVal || n > maxVal {
		return 0, fmt.Errorf("%s must be between %d and %d (got %d)", key, minVal, maxVal, n)
	}
	return n, nil
}

func decodeBool(raw json.RawMessage, key string) (bool, error) {
	var b bool
	if err := json.Unmarshal(raw, &b); err != nil {
		return false, fmt.Errorf("%s must be a boolean", key)
	}
	return b, nil
}
