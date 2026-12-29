package limits

import (
	"fmt"
	"strconv"
	"strings"
	"time"
	_ "time/tzdata"
)

// ValidateTimezone loads an IANA timezone name (defaulting empty to "UTC").
func ValidateTimezone(tz string) (*time.Location, string, error) {
	trimmed := strings.TrimSpace(tz)
	if trimmed == "" {
		return time.UTC, "UTC", nil
	}
	loc, err := time.LoadLocation(trimmed)
	if err != nil {
		return nil, "", fmt.Errorf("%w: invalid timezone %q: %v", ErrInvalidInput, trimmed, err)
	}
	return loc, trimmed, nil
}

// ParseClockMinutes parses "HH:MM" into minutes since midnight.
// When allow24 is true, "24:00" is accepted as 1440.
func ParseClockMinutes(s string, allow24 bool) (int, error) {
	trimmed := strings.TrimSpace(s)
	parts := strings.Split(trimmed, ":")
	if len(parts) != 2 || len(parts[0]) != 2 || len(parts[1]) != 2 {
		return 0, fmt.Errorf("%w: clock time %q must be HH:MM", ErrInvalidInput, s)
	}
	h, err := strconv.Atoi(parts[0])
	if err != nil {
		return 0, fmt.Errorf("%w: invalid hour in %q", ErrInvalidInput, s)
	}
	m, err := strconv.Atoi(parts[1])
	if err != nil {
		return 0, fmt.Errorf("%w: invalid minute in %q", ErrInvalidInput, s)
	}
	if allow24 && h == 24 && m == 0 {
		return 24 * 60, nil
	}
	if h < 0 || h > 23 || m < 0 || m > 59 {
		return 0, fmt.Errorf("%w: clock time %q out of range", ErrInvalidInput, s)
	}
	return h*60 + m, nil
}

type parsedWindow struct {
	days     [7]bool
	startMin int
	endMin   int
}

func parseWindows(windows []TimeWindow) ([]parsedWindow, error) {
	out := make([]parsedWindow, 0, len(windows))
	for i, w := range windows {
		startMin, err := ParseClockMinutes(w.Start, false)
		if err != nil {
			return nil, fmt.Errorf("windows[%d].start: %w", i, err)
		}
		endMin, err := ParseClockMinutes(w.End, true)
		if err != nil {
			return nil, fmt.Errorf("windows[%d].end: %w", i, err)
		}
		if startMin == endMin {
			return nil, fmt.Errorf("%w: windows[%d] start and end cannot be equal (%s)", ErrInvalidInput, i, w.Start)
		}
		var days [7]bool
		if len(w.DaysOfWeek) == 0 {
			for d := 0; d < 7; d++ {
				days[d] = true
			}
		} else {
			for _, d := range w.DaysOfWeek {
				if d < 0 || d > 6 {
					return nil, fmt.Errorf("%w: windows[%d] dayOfWeek %d must be 0..6", ErrInvalidInput, i, d)
				}
				days[d] = true
			}
		}
		out = append(out, parsedWindow{
			days:     days,
			startMin: startMin,
			endMin:   endMin,
		})
	}
	return out, nil
}

// ValidateWindows verifies all time windows in a config.
func ValidateWindows(windows []TimeWindow) error {
	_, err := parseWindows(windows)
	return err
}

func inParsedWindow(local time.Time, w parsedWindow) bool {
	curMin := local.Hour()*60 + local.Minute()
	wd := int(local.Weekday())
	if w.startMin < w.endMin {
		return w.days[wd] && curMin >= w.startMin && curMin < w.endMin
	}
	// Overnight window crossing midnight: e.g., 22:00 -> 06:00.
	if w.days[wd] && curMin >= w.startMin {
		return true
	}
	prevWD := (wd + 6) % 7
	return w.days[prevWD] && curMin < w.endMin
}

func inAnyParsedWindow(t time.Time, windows []parsedWindow, loc *time.Location) bool {
	if len(windows) == 0 {
		return true
	}
	local := t.In(loc)
	for _, w := range windows {
		if inParsedWindow(local, w) {
			return true
		}
	}
	return false
}

// InWindows reports whether instant t falls within at least one allowed window in loc.
// An empty windows slice means always allowed.
func InWindows(t time.Time, windows []TimeWindow, loc *time.Location) bool {
	if len(windows) == 0 {
		return true
	}
	if loc == nil {
		loc = time.UTC
	}
	parsed, err := parseWindows(windows)
	if err != nil {
		return false
	}
	return inAnyParsedWindow(t, parsed, loc)
}

// LocalDayKey returns the YYYY-MM-DD calendar date of t in loc.
func LocalDayKey(t time.Time, loc *time.Location) string {
	if loc == nil {
		loc = time.UTC
	}
	return t.In(loc).Format("2006-01-02")
}

// NextLocalMidnight returns the exact instant of the next local midnight (00:00 of the next
// calendar day in loc), correctly handling DST 23-hour and 25-hour days.
func NextLocalMidnight(now time.Time, loc *time.Location) time.Time {
	if loc == nil {
		loc = time.UTC
	}
	local := now.In(loc)
	y, m, d := local.Date()
	return time.Date(y, m, d+1, 0, 0, 0, 0, loc)
}

// NextWindowOpen computes the earliest instant strictly after now at which any window in windows
// is open in loc. Handles midnight crossings, day-of-week filters, DST spring-forward gaps,
// and DST fall-back repeated hours.
func NextWindowOpen(now time.Time, windows []TimeWindow, loc *time.Location) (time.Time, bool) {
	if len(windows) == 0 {
		return now, true
	}
	if loc == nil {
		loc = time.UTC
	}
	parsed, err := parseWindows(windows)
	if err != nil {
		return time.Time{}, false
	}
	if inAnyParsedWindow(now, parsed, loc) {
		return now, true
	}

	localNow := now.In(loc)
	y, m, d := localNow.Date()
	var earliest time.Time

	consider := func(cand time.Time) {
		if !cand.After(now) {
			return
		}
		if !inAnyParsedWindow(cand, parsed, loc) {
			return
		}
		if earliest.IsZero() || cand.Before(earliest) {
			earliest = cand
		}
	}

	for dayOffset := 0; dayOffset <= 8; dayOffset++ {
		dayDate := time.Date(y, m, d+dayOffset, 12, 0, 0, 0, loc)
		wd := int(dayDate.Weekday())
		cy, cm, cd := dayDate.Date()

		for _, w := range parsed {
			if !w.days[wd] {
				continue
			}
			sh, sm := w.startMin/60, w.startMin%60
			cand := time.Date(cy, cm, cd, sh, sm, 0, 0, loc)

			// If wall clock doesn't match (sh, sm), (sh, sm) fell inside a DST spring-forward gap.
			// Find the exact transition minute where the window becomes active.
			if cand.Hour()*60+cand.Minute() != w.startMin {
				if snapped, ok := findFirstActiveInRange(cand.Add(-2*time.Hour), cand.Add(2*time.Hour), now, parsed, loc); ok {
					consider(snapped)
				}
				continue
			}

			consider(cand)

			// Handle DST fall-back repeated hour: if cand <= now, the same wall-clock minute
			// may occur again 1 hour later after the clock falls back.
			if !cand.After(now) {
				later := cand.Add(time.Hour)
				if later.In(loc).Hour()*60+later.In(loc).Minute() == w.startMin {
					consider(later)
				}
			}
		}
	}

	if earliest.IsZero() {
		return time.Time{}, false
	}
	return earliest, true
}

// findFirstActiveInRange binary-searches [lo, hi] at 1-minute resolution for the earliest instant > now
// where inAnyParsedWindow is true.
func findFirstActiveInRange(lo, hi, now time.Time, parsed []parsedWindow, loc *time.Location) (time.Time, bool) {
	if !lo.After(now) {
		lo = now.Truncate(time.Minute).Add(time.Minute)
	}
	if hi.Before(lo) {
		return time.Time{}, false
	}
	// Linear scan over at most 240 minutes is trivial and immune to non-monotonicity across fall-back.
	for cur := lo; !cur.After(hi); cur = cur.Add(time.Minute) {
		if inAnyParsedWindow(cur, parsed, loc) {
			return cur, true
		}
	}
	return time.Time{}, false
}
