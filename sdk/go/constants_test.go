package gatewayplugin

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

type constantsFile struct {
	APIVersion int `json:"apiVersion"`
	Framing    struct {
		Format        string `json:"format"`
		Encoding      string `json:"encoding"`
		Delimiter     string `json:"delimiter"`
		MaxFrameBytes int    `json:"maxFrameBytes"`
	} `json:"framing"`
	RequestID struct {
		MaxStringBytes int   `json:"maxStringBytes"`
		MinInt         int64 `json:"minInt"`
		MaxInt         int64 `json:"maxInt"`
	} `json:"requestId"`
	TimeoutsMs struct {
		Handshake      int64 `json:"handshake"`
		DefaultRequest int64 `json:"defaultRequest"`
		Shutdown       int64 `json:"shutdown"`
		ExitGrace      int64 `json:"exitGrace"`
	} `json:"timeoutsMs"`
	Patterns struct {
		PluginID   string `json:"pluginId"`
		Capability string `json:"capability"`
		Method     string `json:"method"`
	} `json:"patterns"`
	Methods struct {
		Initialize  string `json:"initialize"`
		Initialized string `json:"initialized"`
		Ping        string `json:"ping"`
		Cancel      string `json:"cancel"`
		Shutdown    string `json:"shutdown"`
		Exit        string `json:"exit"`
	} `json:"methods"`
	ErrorCodes map[string]struct {
		Code      int    `json:"code"`
		Retryable string `json:"retryable"`
	} `json:"errorCodes"`
}

func TestConstantsMatchSpecFile(t *testing.T) {
	path := filepath.Join("..", "..", "protocol", "gateway-plugins", "v1", "constants.json")
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("failed to read %s: %v", path, err)
	}

	// Verify exact key counts in every nested object so removed or extra keys fail the test.
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(data, &raw); err != nil {
		t.Fatalf("failed to decode top-level constants.json: %v", err)
	}
	assertKeyCount := func(name string, obj json.RawMessage, want int) {
		t.Helper()
		var m map[string]json.RawMessage
		if err := json.Unmarshal(obj, &m); err != nil {
			t.Fatalf("failed to decode %s as object: %v", name, err)
		}
		if len(m) != want {
			t.Fatalf("%s has %d keys, want %d", name, len(m), want)
		}
	}
	if len(raw) != 7 {
		t.Fatalf("constants.json has %d top-level keys, want 7", len(raw))
	}
	assertKeyCount("framing", raw["framing"], 4)
	assertKeyCount("requestId", raw["requestId"], 3)
	assertKeyCount("timeoutsMs", raw["timeoutsMs"], 4)
	assertKeyCount("patterns", raw["patterns"], 3)
	assertKeyCount("methods", raw["methods"], 6)

	var spec constantsFile
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&spec); err != nil {
		t.Fatalf("strict decode of constants.json failed: %v", err)
	}

	if APIVersion != spec.APIVersion {
		t.Errorf("APIVersion = %d, want %d", APIVersion, spec.APIVersion)
	}
	if FramingFormat != spec.Framing.Format {
		t.Errorf("FramingFormat = %q, want %q", FramingFormat, spec.Framing.Format)
	}
	if FramingEncoding != spec.Framing.Encoding {
		t.Errorf("FramingEncoding = %q, want %q", FramingEncoding, spec.Framing.Encoding)
	}
	if FrameDelimiter != spec.Framing.Delimiter {
		t.Errorf("FrameDelimiter = %q, want %q", FrameDelimiter, spec.Framing.Delimiter)
	}
	if MaxFrameBytes != spec.Framing.MaxFrameBytes {
		t.Errorf("MaxFrameBytes = %d, want %d", MaxFrameBytes, spec.Framing.MaxFrameBytes)
	}

	if MaxRequestIDStringBytes != spec.RequestID.MaxStringBytes {
		t.Errorf("MaxRequestIDStringBytes = %d, want %d", MaxRequestIDStringBytes, spec.RequestID.MaxStringBytes)
	}
	if MinRequestIDInt != spec.RequestID.MinInt {
		t.Errorf("MinRequestIDInt = %d, want %d", MinRequestIDInt, spec.RequestID.MinInt)
	}
	if MaxRequestIDInt != spec.RequestID.MaxInt {
		t.Errorf("MaxRequestIDInt = %d, want %d", MaxRequestIDInt, spec.RequestID.MaxInt)
	}

	if HandshakeTimeout != time.Duration(spec.TimeoutsMs.Handshake)*time.Millisecond {
		t.Errorf("HandshakeTimeout = %v, want %dms", HandshakeTimeout, spec.TimeoutsMs.Handshake)
	}
	if DefaultRequestTimeout != time.Duration(spec.TimeoutsMs.DefaultRequest)*time.Millisecond {
		t.Errorf("DefaultRequestTimeout = %v, want %dms", DefaultRequestTimeout, spec.TimeoutsMs.DefaultRequest)
	}
	if ShutdownTimeout != time.Duration(spec.TimeoutsMs.Shutdown)*time.Millisecond {
		t.Errorf("ShutdownTimeout = %v, want %dms", ShutdownTimeout, spec.TimeoutsMs.Shutdown)
	}
	if ExitGraceTimeout != time.Duration(spec.TimeoutsMs.ExitGrace)*time.Millisecond {
		t.Errorf("ExitGraceTimeout = %v, want %dms", ExitGraceTimeout, spec.TimeoutsMs.ExitGrace)
	}

	if PluginIDPattern != spec.Patterns.PluginID || PluginIDRegexp.String() != spec.Patterns.PluginID {
		t.Errorf("PluginIDPattern = %q, want %q", PluginIDPattern, spec.Patterns.PluginID)
	}
	if CapabilityPattern != spec.Patterns.Capability || CapabilityRegexp.String() != spec.Patterns.Capability {
		t.Errorf("CapabilityPattern = %q, want %q", CapabilityPattern, spec.Patterns.Capability)
	}
	if MethodPattern != spec.Patterns.Method || MethodRegexp.String() != spec.Patterns.Method {
		t.Errorf("MethodPattern = %q, want %q", MethodPattern, spec.Patterns.Method)
	}

	if MethodInitialize != spec.Methods.Initialize {
		t.Errorf("MethodInitialize = %q, want %q", MethodInitialize, spec.Methods.Initialize)
	}
	if MethodInitialized != spec.Methods.Initialized {
		t.Errorf("MethodInitialized = %q, want %q", MethodInitialized, spec.Methods.Initialized)
	}
	if MethodPing != spec.Methods.Ping {
		t.Errorf("MethodPing = %q, want %q", MethodPing, spec.Methods.Ping)
	}
	if MethodCancel != spec.Methods.Cancel {
		t.Errorf("MethodCancel = %q, want %q", MethodCancel, spec.Methods.Cancel)
	}
	if MethodShutdown != spec.Methods.Shutdown {
		t.Errorf("MethodShutdown = %q, want %q", MethodShutdown, spec.Methods.Shutdown)
	}
	if MethodExit != spec.Methods.Exit {
		t.Errorf("MethodExit = %q, want %q", MethodExit, spec.Methods.Exit)
	}

	sdkSpecs := ErrorSpecs()
	if len(sdkSpecs) != len(spec.ErrorCodes) {
		t.Fatalf("ErrorSpecs len = %d, want %d", len(sdkSpecs), len(spec.ErrorCodes))
	}
	seen := make(map[string]bool, len(sdkSpecs))
	for _, s := range sdkSpecs {
		seen[s.Name] = true
		want, ok := spec.ErrorCodes[s.Name]
		if !ok {
			t.Errorf("SDK defines unexpected error code %q", s.Name)
			continue
		}
		if s.Code != want.Code {
			t.Errorf("error %s code = %d, want %d", s.Name, s.Code, want.Code)
		}
		if string(s.Retryable) != want.Retryable {
			t.Errorf("error %s retryable = %q, want %q", s.Name, s.Retryable, want.Retryable)
		}
		byName, ok := ErrorSpecByName(s.Name)
		if !ok || byName != s {
			t.Errorf("ErrorSpecByName(%q) = %+v, %v", s.Name, byName, ok)
		}
		byCode, ok := ErrorSpecByCode(s.Code)
		if !ok || byCode != s {
			t.Errorf("ErrorSpecByCode(%d) = %+v, %v", s.Code, byCode, ok)
		}
	}
	for name := range spec.ErrorCodes {
		if !seen[name] {
			t.Errorf("SDK is missing error code %q from constants.json", name)
		}
	}
}
