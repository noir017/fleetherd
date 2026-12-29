package recovery

import (
	"regexp"
	"strconv"
	"strings"
	"time"
)

var (
	epochReset    = regexp.MustCompile(`(?i)(?:limit|reset)[^|\n]*\|\s*(\d{10}|\d{13})\b`)
	relativeReset = regexp.MustCompile(`(?i)(?:resets?|try again|retry|available again)\s+(?:in|after)\s+((?:\d+(?:\.\d+)?\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b[\s,]*(?:and\s+)?)+)`)
	relativePart  = regexp.MustCompile(`(?i)(\d+(?:\.\d+)?)\s*(d|h|m|s)`)
	isoReset      = regexp.MustCompile(`(?i)(?:resets?|again)\s+(?:at\s+|on\s+)?(\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d))`)
	clockReset    = regexp.MustCompile(`(?i)(?:resets?|again)\s+(?:at\s+|on\s+)?(?:(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:at\s+)?)?(\d{1,2})(?::(\d\d))?\s*(am|pm)?(?:\s*\(([A-Za-z_]+(?:/[A-Za-z_+\-0-9]+)*)\))?`)
)

var months = map[string]time.Month{
	"jan": 1, "feb": 2, "mar": 3, "apr": 4, "may": 5, "jun": 6, "jul": 7, "aug": 8, "sep": 9, "oct": 10, "nov": 11, "dec": 12,
}

// resetMargin is added to a time an agent names: it is written to the minute, and clocks differ.
const resetMargin = time.Minute

// parseReset finds the time a limit says it ends at ("resets 3pm", "resets Dec 31 at 3pm (Europe/Berlin)", "try again
// in 2h 15m", "limit reached|1798540000"). A clock time without a zone is this machine's.
func parseReset(text string, now time.Time) (time.Time, bool) {
	at, ok := findReset(text, now)
	if !ok || at.After(now.Add(32*24*time.Hour)) {
		return time.Time{}, false
	}
	return at.Add(resetMargin), true
}

func findReset(text string, now time.Time) (time.Time, bool) {
	if m := epochReset.FindStringSubmatch(text); m != nil {
		n, _ := strconv.ParseInt(m[1], 10, 64)
		if len(m[1]) == 13 {
			n /= 1000
		}
		at := time.Unix(n, 0)
		return at, at.After(now)
	}
	if m := relativeReset.FindStringSubmatch(text); m != nil {
		var d time.Duration
		for _, p := range relativePart.FindAllStringSubmatch(m[1], -1) {
			n, _ := strconv.ParseFloat(p[1], 64)
			unit := map[string]time.Duration{"d": 24 * time.Hour, "h": time.Hour, "m": time.Minute, "s": time.Second}[strings.ToLower(p[2])]
			d += time.Duration(n * float64(unit))
		}
		return now.Add(d), d > 0
	}
	if m := isoReset.FindStringSubmatch(text); m != nil {
		for _, layout := range []string{time.RFC3339Nano, "2006-01-02T15:04Z07:00", "2006-01-02T15:04:05Z0700"} {
			if at, err := time.Parse(layout, m[1]); err == nil {
				return at, at.After(now)
			}
		}
		return time.Time{}, false
	}
	return clockTime(clockReset.FindStringSubmatch(text), now)
}

func clockTime(m []string, now time.Time) (time.Time, bool) {
	if m == nil {
		return time.Time{}, false
	}
	month, day, half := months[strings.ToLower(m[1])], m[2], strings.ToLower(m[5])
	hour, _ := strconv.Atoi(m[3])
	minute, _ := strconv.Atoi(m[4])
	// "resets 5" alone is not a time.
	if half == "" && m[4] == "" || hour > 23 || minute > 59 || half != "" && (hour < 1 || hour > 12) {
		return time.Time{}, false
	}
	if half != "" {
		hour %= 12
		if half == "pm" {
			hour += 12
		}
	}
	loc := now.Location()
	if m[6] != "" {
		if l, err := time.LoadLocation(m[6]); err == nil {
			loc = l
		}
	}
	local := now.In(loc)
	if month != 0 {
		d, _ := strconv.Atoi(day)
		at := time.Date(local.Year(), month, d, hour, minute, 0, 0, loc)
		if at.Before(now.Add(-24 * time.Hour)) {
			at = at.AddDate(1, 0, 0)
		}
		return at, at.After(now)
	}
	at := time.Date(local.Year(), local.Month(), local.Day(), hour, minute, 0, 0, loc)
	if !at.After(now) {
		at = at.AddDate(0, 0, 1)
	}
	// A limit that names only the hour ends within the day; one most of a day ahead has just gone by.
	return at, at.Sub(now) <= 12*time.Hour
}
