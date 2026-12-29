package recovery

import (
	"testing"
	"time"
	_ "time/tzdata"
)

func TestParseReset(t *testing.T) {
	berlin, _ := time.LoadLocation("Europe/Berlin")
	now := time.Date(2026, 12, 29, 11, 20, 0, 0, time.UTC)
	for _, tc := range []struct {
		text string
		want time.Time // zero: no time in it
	}{
		{"You've hit your session limit · resets 3pm", time.Date(2026, 12, 29, 15, 0, 0, 0, time.UTC)},
		{"You've hit your limit · resets 3:30pm (Europe/Berlin)", time.Date(2026, 12, 29, 15, 30, 0, 0, berlin)},
		{"limit reached, resets at 14:05", time.Date(2026, 12, 29, 14, 5, 0, 0, time.UTC)},
		{"weekly limit · resets Dec 31 at 9am", time.Date(2026, 12, 31, 9, 0, 0, 0, time.UTC)},
		{"weekly limit · resets Jan 2, 9am", time.Date(2027, 1, 2, 9, 0, 0, 0, time.UTC)},
		{"Claude AI usage limit reached|1798549200", time.Unix(1798549200, 0)},
		{"quota exceeded, try again in 2h 15m", now.Add(2*time.Hour + 15*time.Minute)},
		{"rate limited; retry after 30 seconds", now.Add(30 * time.Second)},
		{"limit resets at 2026-12-29T18:00:00Z", time.Date(2026, 12, 29, 18, 0, 0, 0, time.UTC)},
		// Named only by the hour and gone by a minute ago: that was it, not tomorrow's.
		{"session limit · resets 11am", time.Time{}},
		{"You have hit your usage limit (429 quota_exhausted). Please try again later.", time.Time{}},
		{"resets 5", time.Time{}},
		{"resets 25:00", time.Time{}},
		{"usage limit reached|1600000000", time.Time{}},
	} {
		got, ok := parseReset(tc.text, now)
		if tc.want.IsZero() {
			if ok {
				t.Errorf("%q: got %v, want none", tc.text, got)
			}
			continue
		}
		if want := tc.want.Add(resetMargin); !ok || !got.Equal(want) {
			t.Errorf("%q: got %v %v, want %v", tc.text, got, ok, want)
		}
	}
}
