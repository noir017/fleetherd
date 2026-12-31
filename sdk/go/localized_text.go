package gatewayplugin

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
)

var localeTagRe = regexp.MustCompile(`^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$`)

// LocalizedText represents either a plain string or a locale map with a required "default" key.
type LocalizedText struct {
	Plain        string
	Translations map[string]string
}

// PlainText creates a LocalizedText that marshals as a plain JSON string.
func PlainText(s string) LocalizedText {
	return LocalizedText{Plain: s}
}

// Localized creates a LocalizedText that marshals as a JSON object with a "default" key.
func Localized(defaultText string, locales map[string]string) LocalizedText {
	m := make(map[string]string, len(locales)+1)
	for k, v := range locales {
		m[k] = v
	}
	m["default"] = defaultText
	return LocalizedText{Translations: m}
}

// IsValidLocaleKey reports whether key is "default" or a valid BCP-47 locale tag.
func IsValidLocaleKey(key string) bool {
	if key == "__proto__" || key == "constructor" || key == "prototype" {
		return false
	}
	return key == "default" || localeTagRe.MatchString(key)
}

// IsEmpty reports whether no plain text or translations are set.
func (t LocalizedText) IsEmpty() bool {
	return t.Plain == "" && len(t.Translations) == 0
}

// Default returns the plain string or the "default" translation.
func (t LocalizedText) Default() string {
	if len(t.Translations) > 0 {
		return t.Translations["default"]
	}
	return t.Plain
}

// Resolve picks the best translation for locale, falling back through parent subtags to default.
func (t LocalizedText) Resolve(locale string) string {
	if len(t.Translations) == 0 {
		return t.Plain
	}
	normalized := strings.ReplaceAll(strings.TrimSpace(locale), "_", "-")
	for candidate := normalized; candidate != ""; {
		if hit, ok := lookupLocaleCaseInsensitive(t.Translations, candidate); ok {
			return hit
		}
		idx := strings.LastIndex(candidate, "-")
		if idx <= 0 {
			break
		}
		candidate = candidate[:idx]
	}
	return t.Translations["default"]
}

func lookupLocaleCaseInsensitive(m map[string]string, target string) (string, bool) {
	if v, ok := m[target]; ok {
		return v, true
	}
	lower := strings.ToLower(target)
	for k, v := range m {
		if k != "default" && strings.ToLower(k) == lower {
			return v, true
		}
	}
	return "", false
}

// MarshalJSON encodes a plain string as a JSON string and a translation map as a JSON object.
func (t LocalizedText) MarshalJSON() ([]byte, error) {
	if len(t.Translations) > 0 {
		if def, ok := t.Translations["default"]; !ok || strings.TrimSpace(def) == "" {
			return nil, errors.New(`localized text map must include a non-empty "default" key`)
		}
		for k, v := range t.Translations {
			if !IsValidLocaleKey(k) {
				return nil, fmt.Errorf("invalid locale key %q", k)
			}
			if strings.TrimSpace(v) == "" {
				return nil, fmt.Errorf("localized text value for %q must not be blank", k)
			}
		}
		return json.Marshal(t.Translations)
	}
	return json.Marshal(t.Plain)
}

// UnmarshalJSON decodes either a JSON string or a JSON object with a required "default" key.
func (t *LocalizedText) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		*t = LocalizedText{}
		return nil
	}
	if trimmed[0] == '"' {
		var s string
		if err := json.Unmarshal(trimmed, &s); err != nil {
			return err
		}
		*t = LocalizedText{Plain: s}
		return nil
	}
	if trimmed[0] == '{' {
		var m map[string]string
		if err := json.Unmarshal(trimmed, &m); err != nil {
			return err
		}
		if def, ok := m["default"]; !ok || strings.TrimSpace(def) == "" {
			return errors.New(`localized text object must include a non-empty "default" key`)
		}
		for k, v := range m {
			if !IsValidLocaleKey(k) {
				return fmt.Errorf("invalid locale key %q", k)
			}
			if strings.TrimSpace(v) == "" {
				return fmt.Errorf("localized text value for %q must not be blank", k)
			}
		}
		*t = LocalizedText{Translations: m}
		return nil
	}
	return errors.New("localized text must be a JSON string or object")
}
