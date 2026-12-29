package app

import (
	"testing"
	"time"
)

func TestD2aPreviewScheduleCronAndAt(t *testing.T) {
	now := time.Date(2026, 12, 29, 8, 30, 0, 0, time.UTC)

	res := d2aPreviewSchedule("0 9 * * 1-5", "", "UTC", now, 3)
	if !res.Valid {
		t.Fatalf("expected valid cron, got err=%s", res.Error)
	}
	if len(res.NextRuns) != 3 {
		t.Fatalf("want 3 next runs, got %d", len(res.NextRuns))
	}
	if res.NextRuns[0].Formatted != "2026-12-29 09:00" {
		t.Fatalf("want first run 2026-12-29 09:00, got %s", res.NextRuns[0].Formatted)
	}
	if res.NextRuns[1].Formatted != "2026-12-30 09:00" {
		t.Fatalf("want second run 2026-12-30 09:00, got %s", res.NextRuns[1].Formatted)
	}

	alias := d2aPreviewSchedule("@daily", "", "Asia/Shanghai", now, 2)
	if !alias.Valid || len(alias.NextRuns) != 2 {
		t.Fatalf("expected valid @daily in Asia/Shanghai, got %+v", alias)
	}
	if alias.NextRuns[0].Formatted != "2026-12-30 00:00" {
		t.Fatalf("want 2026-12-30 00:00, got %s", alias.NextRuns[0].Formatted)
	}

	atRes := d2aPreviewSchedule("", "+30m", "UTC", now, 5)
	if !atRes.Valid || len(atRes.NextRuns) != 1 || atRes.NextRuns[0].Formatted != "2026-12-29 09:00" {
		t.Fatalf("unexpected relative at preview: %+v", atRes)
	}

	// Reject 6-field cron and invalid timezone.
	sixField := d2aPreviewSchedule("0 0 9 * * *", "", "UTC", now, 3)
	if sixField.Valid {
		t.Fatalf("expected 6-field cron to be rejected")
	}
	badTZ := d2aPreviewSchedule("0 9 * * *", "", "Mars/Olympus", now, 3)
	if badTZ.Valid {
		t.Fatalf("expected invalid timezone to be rejected")
	}
}
