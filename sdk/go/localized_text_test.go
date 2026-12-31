package gatewayplugin

import (
	"encoding/json"
	"testing"
)

func TestLocalizedTextMarshalUnmarshalAndResolve(t *testing.T) {
	plain := PlainText("Board")
	raw, err := json.Marshal(plain)
	if err != nil {
		t.Fatalf("marshal plain: %v", err)
	}
	if string(raw) != `"Board"` {
		t.Fatalf("expected \"Board\", got %s", raw)
	}

	loc := Localized("Board", map[string]string{"zh-CN": "看板", "fr": "Tableau"})
	if got := loc.Resolve("zh-CN"); got != "看板" {
		t.Fatalf("expected 看板, got %q", got)
	}
	if got := loc.Resolve("fr-CA"); got != "Tableau" {
		t.Fatalf("expected Tableau, got %q", got)
	}
	if got := loc.Resolve("ja"); got != "Board" {
		t.Fatalf("expected fallback Board, got %q", got)
	}

	rawLoc, err := json.Marshal(loc)
	if err != nil {
		t.Fatalf("marshal localized: %v", err)
	}
	var decoded LocalizedText
	if err := json.Unmarshal(rawLoc, &decoded); err != nil {
		t.Fatalf("unmarshal localized: %v", err)
	}
	if decoded.Resolve("zh-CN") != "看板" || decoded.Default() != "Board" {
		t.Fatalf("unexpected decoded value: %+v", decoded)
	}

	for _, bad := range []string{`{}`, `{"zh-CN":"无默认"}`, `{"default":"ok","zh_CN":"bad"}`, `123`} {
		var dst LocalizedText
		if err := json.Unmarshal([]byte(bad), &dst); err == nil {
			t.Fatalf("expected error for %s", bad)
		}
	}
}

func TestEntryItemLocalizedTitleRoundTrip(t *testing.T) {
	lt := Localized("Board (2)", map[string]string{"zh-CN": "看板 (2)"})
	item := EntryItem{ID: "board", Visible: true, TitleLocalized: &lt, Badge: 2}
	raw, err := json.Marshal(item)
	if err != nil {
		t.Fatalf("marshal entry item: %v", err)
	}
	var got EntryItem
	if err := json.Unmarshal(raw, &got); err != nil {
		t.Fatalf("unmarshal entry item: %v", err)
	}
	if got.Title != "Board (2)" || got.TitleLocalized == nil || got.TitleLocalized.Resolve("zh-CN") != "看板 (2)" {
		t.Fatalf("unexpected decoded entry item: %+v", got)
	}
}
