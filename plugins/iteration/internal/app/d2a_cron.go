package app

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"
	_ "time/tzdata"
)

type d2aScheduleRun struct {
	EpochMs   int64  `json:"epochMs"`
	Formatted string `json:"formatted"`
}

type d2aSchedulePreviewResult struct {
	Valid     bool             `json:"valid"`
	Timezone  string           `json:"timezone"`
	NextRuns  []d2aScheduleRun `json:"nextRuns"`
	Error     string           `json:"error,omitempty"`
	ErrorZh   string           `json:"errorZh,omitempty"`
}

var (
	d2aRelativeAtRe = regexp.MustCompile(`^\+(\d+)\s*([smhdSMHD])$`)
	d2aClockAtRe    = regexp.MustCompile(`^(\d{1,2}):(\d{2})$`)
	d2aWallAtRe     = regexp.MustCompile(`^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$`)
)

type d2aCronField struct {
	bits       uint64
	isWildcard bool
}

func (f d2aCronField) match(v int) bool {
	if v < 0 || v >= 64 {
		return false
	}
	return (f.bits & (uint64(1) << uint(v))) != 0
}

type d2aCronSpec struct {
	min   d2aCronField
	hour  d2aCronField
	dom   d2aCronField
	month d2aCronField
	dow   d2aCronField
}

var d2aMonthNames = map[string]int{
	"JAN": 1, "FEB": 2, "MAR": 3, "APR": 4, "MAY": 5, "JUN": 6,
	"JUL": 7, "AUG": 8, "SEP": 9, "OCT": 10, "NOV": 11, "DEC": 12,
}

var d2aDowNames = map[string]int{
	"SUN": 0, "MON": 1, "TUE": 2, "WED": 3, "THU": 4, "FRI": 5, "SAT": 6,
}

var d2aCronAliases = map[string]string{
	"@hourly":   "0 * * * *",
	"@daily":    "0 0 * * *",
	"@midnight": "0 0 * * *",
	"@weekly":   "0 0 * * 0",
	"@monthly":  "0 0 1 * *",
	"@yearly":   "0 0 1 1 *",
	"@annually": "0 0 1 1 *",
}

func d2aPreviewSchedule(cronExpr, atExpr, tz string, now time.Time, count int) d2aSchedulePreviewResult {
	cronExpr = strings.TrimSpace(cronExpr)
	atExpr = strings.TrimSpace(atExpr)
	tz = strings.TrimSpace(tz)
	if tz == "" {
		tz = "UTC"
	}
	if count <= 0 {
		count = 5
	}
	if count > 10 {
		count = 10
	}

	loc, err := time.LoadLocation(tz)
	if err != nil {
		return d2aSchedulePreviewResult{
			Valid:    false,
			Timezone: tz,
			NextRuns: []d2aScheduleRun{},
			Error:    fmt.Sprintf("Unknown timezone %q.", tz),
			ErrorZh:  fmt.Sprintf("无法识别时区「%s」。", tz),
		}
	}

	if (cronExpr == "" && atExpr == "") || (cronExpr != "" && atExpr != "") {
		return d2aSchedulePreviewResult{
			Valid:    false,
			Timezone: tz,
			NextRuns: []d2aScheduleRun{},
			Error:    "Provide either a cron rule or a one-time schedule, not both.",
			ErrorZh:  "请填写定时表达式或单次时间（二选一）。",
		}
	}

	if atExpr != "" {
		t, errEn, errZh := d2aParseAt(atExpr, loc, now)
		if errEn != "" {
			return d2aSchedulePreviewResult{
				Valid:    false,
				Timezone: tz,
				NextRuns: []d2aScheduleRun{},
				Error:    errEn,
				ErrorZh:  errZh,
			}
		}
		return d2aSchedulePreviewResult{
			Valid:    true,
			Timezone: tz,
			NextRuns: []d2aScheduleRun{{
				EpochMs:   t.UnixMilli(),
				Formatted: d2aFormatInZone(t, loc),
			}},
		}
	}

	spec, errEn, errZh := d2aParseCron(cronExpr)
	if errEn != "" {
		return d2aSchedulePreviewResult{
			Valid:    false,
			Timezone: tz,
			NextRuns: []d2aScheduleRun{},
			Error:    errEn,
			ErrorZh:  errZh,
		}
	}

	runs := d2aNextCronRuns(spec, loc, now, count)
	if len(runs) == 0 {
		return d2aSchedulePreviewResult{
			Valid:    false,
			Timezone: tz,
			NextRuns: []d2aScheduleRun{},
			Error:    "No upcoming run found within the next 4 years.",
			ErrorZh:  "未来 4 年内没有匹配的触发时间。",
		}
	}
	return d2aSchedulePreviewResult{
		Valid:    true,
		Timezone: tz,
		NextRuns: runs,
	}
}

func d2aFormatInZone(t time.Time, loc *time.Location) string {
	z := t.In(loc)
	if z.Second() != 0 {
		return z.Format("2006-01-02 15:04:05")
	}
	return z.Format("2006-01-02 15:04")
}

func d2aParseAt(raw string, loc *time.Location, now time.Time) (time.Time, string, string) {
	s := strings.TrimSpace(raw)
	if m := d2aRelativeAtRe.FindStringSubmatch(s); m != nil {
		n, _ := strconv.Atoi(m[1])
		if n <= 0 {
			return time.Time{}, "Relative time offset must be positive.", "相对时间必须大于 0。"
		}
		var d time.Duration
		switch strings.ToLower(m[2]) {
		case "s":
			d = time.Duration(n) * time.Second
		case "m":
			d = time.Duration(n) * time.Minute
		case "h":
			d = time.Duration(n) * time.Hour
		case "d":
			d = time.Duration(n) * 24 * time.Hour
		}
		return now.Add(d), "", ""
	}
	if m := d2aClockAtRe.FindStringSubmatch(s); m != nil {
		h, _ := strconv.Atoi(m[1])
		mi, _ := strconv.Atoi(m[2])
		if h > 23 || mi > 59 {
			return time.Time{}, "Clock time must be between 00:00 and 23:59.", "时间需在 00:00 到 23:59 之间。"
		}
		z := now.In(loc)
		cand := time.Date(z.Year(), z.Month(), z.Day(), h, mi, 0, 0, loc)
		if !cand.After(now) {
			cand = time.Date(z.Year(), z.Month(), z.Day()+1, h, mi, 0, 0, loc)
		}
		return cand, "", ""
	}
	if m := d2aWallAtRe.FindStringSubmatch(s); m != nil {
		y, _ := strconv.Atoi(m[1])
		mo, _ := strconv.Atoi(m[2])
		d, _ := strconv.Atoi(m[3])
		h, _ := strconv.Atoi(m[4])
		mi, _ := strconv.Atoi(m[5])
		sec := 0
		if m[6] != "" {
			sec, _ = strconv.Atoi(m[6])
		}
		if mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || sec > 59 {
			return time.Time{}, "Invalid date or time value.", "日期或时间格式有误。"
		}
		return time.Date(y, time.Month(mo), d, h, mi, sec, 0, loc), "", ""
	}
	if t, err := time.Parse(time.RFC3339, s); err == nil {
		return t, "", ""
	}
	return time.Time{},
		"Use +30m, 08:00, 2026-10-01 08:00, or an ISO timestamp with timezone.",
		"请填写 +30m、08:00、2026-10-01 08:00 或带时区的 ISO 时间。"
}

func d2aParseCron(expr string) (d2aCronSpec, string, string) {
	trimmed := strings.TrimSpace(expr)
	if strings.HasPrefix(trimmed, "@") {
		mapped, ok := d2aCronAliases[strings.ToLower(trimmed)]
		if !ok {
			return d2aCronSpec{},
				fmt.Sprintf("Unsupported schedule shortcut %q.", trimmed),
				fmt.Sprintf("不支持的快捷写法「%s」，可用 @hourly、@daily、@weekly、@monthly。", trimmed)
		}
		trimmed = mapped
	}
	fields := strings.Fields(trimmed)
	if len(fields) != 5 {
		return d2aCronSpec{},
			"Use a 5-field cron expression (minute hour day month weekday), e.g. 0 9 * * 1-5.",
			"请填写 5 段定时表达式（分 时 日 月 星期），例如 0 9 * * 1-5。"
	}
	minF, err := d2aParseCronField(fields[0], 0, 59, nil, false)
	if err != nil {
		return d2aCronSpec{}, "Invalid minute field: " + err.Error(), "分钟字段有误：" + err.Error()
	}
	hourF, err := d2aParseCronField(fields[1], 0, 23, nil, false)
	if err != nil {
		return d2aCronSpec{}, "Invalid hour field: " + err.Error(), "小时字段有误：" + err.Error()
	}
	domF, err := d2aParseCronField(fields[2], 1, 31, nil, false)
	if err != nil {
		return d2aCronSpec{}, "Invalid day-of-month field: " + err.Error(), "日期字段有误：" + err.Error()
	}
	monthF, err := d2aParseCronField(fields[3], 1, 12, d2aMonthNames, false)
	if err != nil {
		return d2aCronSpec{}, "Invalid month field: " + err.Error(), "月份字段有误：" + err.Error()
	}
	dowF, err := d2aParseCronField(fields[4], 0, 7, d2aDowNames, true)
	if err != nil {
		return d2aCronSpec{}, "Invalid weekday field: " + err.Error(), "星期字段有误：" + err.Error()
	}
	return d2aCronSpec{min: minF, hour: hourF, dom: domF, month: monthF, dow: dowF}, "", ""
}

func d2aParseCronField(raw string, minVal, maxVal int, names map[string]int, isDow bool) (d2aCronField, error) {
	if raw == "*" {
		var bits uint64
		hi := maxVal
		if isDow {
			hi = 6
		}
		for v := minVal; v <= hi; v++ {
			bits |= uint64(1) << uint(v)
		}
		return d2aCronField{bits: bits, isWildcard: true}, nil
	}

	var bits uint64
	parts := strings.Split(raw, ",")
	for _, part := range parts {
		part = strings.TrimSpace(part)
		if part == "" {
			return d2aCronField{}, fmt.Errorf("empty list item")
		}
		step := 1
		rangeStr := part
		if strings.Contains(part, "/") {
			seg := strings.Split(part, "/")
			if len(seg) != 2 {
				return d2aCronField{}, fmt.Errorf("bad step %q", part)
			}
			rangeStr = seg[0]
			s, err := strconv.Atoi(seg[1])
			if err != nil || s <= 0 {
				return d2aCronField{}, fmt.Errorf("step must be positive in %q", part)
			}
			step = s
		}

		var lo, hi int
		if rangeStr == "*" {
			lo = minVal
			hi = maxVal
			if isDow {
				hi = 6
			}
		} else if strings.Contains(rangeStr, "-") {
			bounds := strings.Split(rangeStr, "-")
			if len(bounds) != 2 {
				return d2aCronField{}, fmt.Errorf("bad range %q", rangeStr)
			}
			var err error
			lo, err = d2aParseCronAtom(bounds[0], minVal, maxVal, names)
			if err != nil {
				return d2aCronField{}, err
			}
			hi, err = d2aParseCronAtom(bounds[1], minVal, maxVal, names)
			if err != nil {
				return d2aCronField{}, err
			}
			if lo > hi {
				return d2aCronField{}, fmt.Errorf("range start %d > end %d", lo, hi)
			}
		} else {
			v, err := d2aParseCronAtom(rangeStr, minVal, maxVal, names)
			if err != nil {
				return d2aCronField{}, err
			}
			lo = v
			if strings.Contains(part, "/") {
				hi = maxVal
				if isDow {
					hi = 6
				}
			} else {
				hi = v
			}
		}

		for v := lo; v <= hi; v += step {
			actual := v
			if isDow && actual == 7 {
				actual = 0
			}
			bits |= uint64(1) << uint(actual)
		}
	}
	if bits == 0 {
		return d2aCronField{}, fmt.Errorf("empty match set")
	}
	return d2aCronField{bits: bits, isWildcard: false}, nil
}

func d2aParseCronAtom(raw string, minVal, maxVal int, names map[string]int) (int, error) {
	s := strings.TrimSpace(strings.ToUpper(raw))
	if names != nil {
		if v, ok := names[s]; ok {
			return v, nil
		}
	}
	v, err := strconv.Atoi(s)
	if err != nil {
		return 0, fmt.Errorf("invalid value %q", raw)
	}
	if v < minVal || v > maxVal {
		return 0, fmt.Errorf("value %d out of range [%d,%d]", v, minVal, maxVal)
	}
	return v, nil
}

func d2aNextCronRuns(spec d2aCronSpec, loc *time.Location, now time.Time, count int) []d2aScheduleRun {
	cur := now.In(loc).Truncate(time.Minute).Add(time.Minute)
	limit := cur.AddDate(4, 0, 0)
	runs := make([]d2aScheduleRun, 0, count)

	for len(runs) < count && cur.Before(limit) {
		if !spec.month.match(int(cur.Month())) {
			cur = time.Date(cur.Year(), cur.Month()+1, 1, 0, 0, 0, 0, loc)
			continue
		}
		domOK := spec.dom.match(cur.Day())
		dowOK := spec.dow.match(int(cur.Weekday()))
		dayOK := false
		if spec.dom.isWildcard && spec.dow.isWildcard {
			dayOK = true
		} else if spec.dom.isWildcard {
			dayOK = dowOK
		} else if spec.dow.isWildcard {
			dayOK = domOK
		} else {
			dayOK = domOK || dowOK
		}
		if !dayOK {
			cur = time.Date(cur.Year(), cur.Month(), cur.Day()+1, 0, 0, 0, 0, loc)
			continue
		}
		if !spec.hour.match(cur.Hour()) {
			cur = time.Date(cur.Year(), cur.Month(), cur.Day(), cur.Hour()+1, 0, 0, 0, loc)
			continue
		}
		if !spec.min.match(cur.Minute()) {
			cur = cur.Add(time.Minute)
			continue
		}
		runs = append(runs, d2aScheduleRun{
			EpochMs:   cur.UnixMilli(),
			Formatted: d2aFormatInZone(cur, loc),
		})
		cur = cur.Add(time.Minute)
	}
	return runs
}
