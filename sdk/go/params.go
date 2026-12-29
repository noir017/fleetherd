package gatewayplugin

import (
	"bytes"
	"encoding/json"
	"unicode/utf8"
)

// SettingListItem represents one object entry inside a `type: "list"` gateway plugin setting.
type SettingListItem map[string]any

// SettingsChangedParams is the payload delivered by the gateway for `settings.changed`.
type SettingsChangedParams struct {
	Revision int                        `json:"revision"`
	Values   map[string]json.RawMessage `json:"values"`
}

func parseParamsObject(raw json.RawMessage) (map[string]json.RawMessage, bool) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return map[string]json.RawMessage{}, true
	}
	if trimmed[0] != '{' {
		return nil, false
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &fields); err != nil {
		return nil, false
	}
	if fields == nil {
		return nil, false
	}
	return fields, true
}

func decodeCapabilityArray(raw json.RawMessage) ([]string, bool) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '[' {
		return nil, false
	}
	var elems []json.RawMessage
	if err := json.Unmarshal(trimmed, &elems); err != nil {
		return nil, false
	}
	out := make([]string, 0, len(elems))
	for _, elem := range elems {
		s, ok := decodeJSONString(elem)
		if !ok || !CapabilityRegexp.MatchString(s) {
			return nil, false
		}
		out = append(out, s)
	}
	return out, true
}

type parsedInitializeParams struct {
	apiVersion     int
	pluginID       string
	gatewayVersion string
	availableCaps  []string
	config         json.RawMessage
	dataDir        string
	hasDataDir     bool
	dataSocket     string
	hasDataSocket  bool
}

// parseInitializeParams validates protocol.initialize params using exact case-sensitive keys.
// It checks apiVersion before all other fields so an unsupported version yields -32006 even if other fields changed.
func parseInitializeParams(raw json.RawMessage) (parsedInitializeParams, int, string) {
	fields, ok := parseParamsObject(raw)
	if !ok {
		return parsedInitializeParams{}, ErrCodeInvalidParams, "Invalid initialize params"
	}

	rawVer, hasVer := fields["apiVersion"]
	if !hasVer {
		return parsedInitializeParams{}, ErrCodeInvalidParams, "Missing apiVersion"
	}
	apiVer, ok := decodeJSONInt(rawVer)
	if !ok || apiVer <= 0 {
		return parsedInitializeParams{}, ErrCodeInvalidParams, "Invalid apiVersion"
	}
	if apiVer != APIVersion {
		return parsedInitializeParams{}, ErrCodeUnsupportedAPIVersion, "Unsupported apiVersion"
	}

	rawPluginID, hasPluginID := fields["pluginId"]
	if !hasPluginID {
		return parsedInitializeParams{}, ErrCodeInvalidParams, "Missing pluginId"
	}
	pluginID, ok := decodeJSONString(rawPluginID)
	if !ok || !PluginIDRegexp.MatchString(pluginID) {
		return parsedInitializeParams{}, ErrCodeInvalidParams, "Invalid pluginId"
	}

	rawGWVer, hasGWVer := fields["gatewayVersion"]
	if !hasGWVer {
		return parsedInitializeParams{}, ErrCodeInvalidParams, "Missing gatewayVersion"
	}
	gwVer, ok := decodeJSONString(rawGWVer)
	if !ok || len(gwVer) == 0 || !utf8.ValidString(gwVer) {
		return parsedInitializeParams{}, ErrCodeInvalidParams, "Invalid gatewayVersion"
	}

	rawCaps, hasCaps := fields["capabilities"]
	if !hasCaps {
		return parsedInitializeParams{}, ErrCodeInvalidParams, "Missing capabilities"
	}
	capFields, ok := parseParamsObject(rawCaps)
	if !ok {
		return parsedInitializeParams{}, ErrCodeInvalidParams, "Invalid capabilities"
	}
	rawAvail, hasAvail := capFields["available"]
	if !hasAvail {
		return parsedInitializeParams{}, ErrCodeInvalidParams, "Missing capabilities.available"
	}
	availCaps, ok := decodeCapabilityArray(rawAvail)
	if !ok {
		return parsedInitializeParams{}, ErrCodeInvalidParams, "Invalid capabilities.available"
	}

	cfg := json.RawMessage("{}")
	if rawCfg, hasCfg := fields["config"]; hasCfg {
		trimmedCfg := bytes.TrimSpace(rawCfg)
		if len(trimmedCfg) == 0 || trimmedCfg[0] != '{' || !json.Valid(trimmedCfg) {
			return parsedInitializeParams{}, ErrCodeInvalidParams, "Invalid config"
		}
		cfg = cloneBytes(trimmedCfg)
	}

	var dataDir string
	var hasDataDir bool
	if rawDataDir, exists := fields["dataDir"]; exists {
		d, ok := decodeJSONString(rawDataDir)
		if !ok || len(d) == 0 || !utf8.ValidString(d) {
			return parsedInitializeParams{}, ErrCodeInvalidParams, "Invalid dataDir"
		}
		dataDir = d
		hasDataDir = true
	}

	var dataSocket string
	var hasDataSocket bool
	if rawDataSocket, exists := fields["dataSocket"]; exists {
		s, ok := decodeJSONString(rawDataSocket)
		if !ok || len(s) == 0 || !utf8.ValidString(s) {
			return parsedInitializeParams{}, ErrCodeInvalidParams, "Invalid dataSocket"
		}
		dataSocket = s
		hasDataSocket = true
	}

	return parsedInitializeParams{
		apiVersion:     apiVer,
		pluginID:       pluginID,
		gatewayVersion: gwVer,
		availableCaps:  availCaps,
		config:         cfg,
		dataDir:        dataDir,
		hasDataDir:     hasDataDir,
		dataSocket:     dataSocket,
		hasDataSocket:  hasDataSocket,
	}, 0, ""
}

func parseInitializedParams(raw json.RawMessage) ([]string, bool) {
	fields, ok := parseParamsObject(raw)
	if !ok {
		return nil, false
	}
	rawGranted, hasGranted := fields["grantedCapabilities"]
	if !hasGranted {
		return nil, false
	}
	return decodeCapabilityArray(rawGranted)
}

func parsePingParams(raw json.RawMessage) (payload string, hasPayload bool, ok bool) {
	fields, valid := parseParamsObject(raw)
	if !valid {
		return "", false, false
	}
	rawPayload, exists := fields["payload"]
	if !exists {
		return "", false, true
	}
	s, valid := decodeJSONString(rawPayload)
	if !valid {
		return "", false, false
	}
	return s, true, true
}

func parseCancelParams(raw json.RawMessage) (id json.RawMessage, reason string, ok bool) {
	fields, valid := parseParamsObject(raw)
	if !valid {
		return nil, "", false
	}
	rawID, hasID := fields["id"]
	if !hasID {
		return nil, "", false
	}
	normID, err := normalizeRequestID(rawID)
	if err != nil {
		return nil, "", false
	}
	if rawReason, hasReason := fields["reason"]; hasReason {
		r, valid := decodeJSONString(rawReason)
		if !valid {
			return nil, "", false
		}
		reason = r
	}
	return normID, reason, true
}

func parseShutdownParams(raw json.RawMessage) (reason string, ok bool) {
	fields, valid := parseParamsObject(raw)
	if !valid {
		return "", false
	}
	if rawReason, hasReason := fields["reason"]; hasReason {
		r, valid := decodeJSONString(rawReason)
		if !valid {
			return "", false
		}
		reason = r
	}
	return reason, true
}
