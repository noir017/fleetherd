import type { SchedulePanelRefusal, SchedulePanelTask } from '../../../../workbench.js';
import { type MessageKey, t as tr } from '../../i18n/index.js';

/**
 * Everything the panel says about a task's time and shape, in the page's own language.
 *
 * The daemon still sends `when` / `run` (core/schedule.ts's chat sentences, in English) but the page
 * builds its own from the raw fields (`cron` / `at` / `tz` / `session` …): a chat sentence glued to
 * the page's labels was half English on a Chinese page. One stamp shape everywhere — `12-11 Thu 10:30`
 * with Today / Tomorrow / Yesterday for the near days and the year only when it is not this one — and
 * every stamp is read in the task's own zone, the one its schedule is written in.
 */

export type QuickPresetKind = 'daily' | 'weekly' | 'interval' | 'cron';

export interface QuickPresetState {
  readonly kind: QuickPresetKind;
  readonly time: string;
  readonly dow: string;
  readonly every: number;
  readonly unit: 'm' | 'h';
}

export function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** The cron shapes the task form has a quick control for; anything else is `kind: 'cron'`. */
export function parseQuickPreset(cron: string): QuickPresetState {
  const base: QuickPresetState = { kind: 'cron', time: '09:00', dow: '1', every: 30, unit: 'm' };
  const s = cron.trim();
  const daily = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*$/.exec(s);
  if (daily) {
    const m = Number(daily[1]);
    const h = Number(daily[2]);
    if (m >= 0 && m <= 59 && h >= 0 && h <= 23) {
      return { ...base, kind: 'daily', time: `${pad2(h)}:${pad2(m)}` };
    }
  }
  const weekly = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+([0-6])$/.exec(s);
  if (weekly) {
    const m = Number(weekly[1]);
    const h = Number(weekly[2]);
    if (m >= 0 && m <= 59 && h >= 0 && h <= 23) {
      return { ...base, kind: 'weekly', time: `${pad2(h)}:${pad2(m)}`, dow: weekly[3]! };
    }
  }
  const minStep = /^\*\/(\d{1,2})\s+\*\s+\*\s+\*\s+\*$/.exec(s);
  if (minStep) {
    const every = Number(minStep[1]);
    if (every >= 1 && every <= 59) return { ...base, kind: 'interval', every, unit: 'm' };
  }
  const hrStep = /^0\s+\*\/(\d{1,2})\s+\*\s+\*\s+\*$/.exec(s);
  if (hrStep) {
    const every = Number(hrStep[1]);
    if (every >= 1 && every <= 23) return { ...base, kind: 'interval', every, unit: 'h' };
  }
  return base;
}

const DOW_KEYS: readonly MessageKey[] = ['sched.dow0', 'sched.dow1', 'sched.dow2', 'sched.dow3', 'sched.dow4', 'sched.dow5', 'sched.dow6'];
const MON_KEYS: readonly MessageKey[] = [
  'sched.mon0',
  'sched.mon1',
  'sched.mon2',
  'sched.mon3',
  'sched.mon4',
  'sched.mon5',
  'sched.mon6',
  'sched.mon7',
  'sched.mon8',
  'sched.mon9',
  'sched.mon10',
  'sched.mon11',
];

export function dowName(dow: number): string {
  const key = DOW_KEYS[((dow % 7) + 7) % 7];
  return key ? tr(key) : '';
}

export function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  } catch {
    return '';
  }
}

interface ZonedParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly dow: number;
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const partFormatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(tz: string): Intl.DateTimeFormat {
  let f = partFormatters.get(tz);
  if (!f) {
    const opts: Intl.DateTimeFormatOptions = {
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      weekday: 'short',
      hourCycle: 'h23',
    };
    try {
      f = new Intl.DateTimeFormat('en-US', tz ? { ...opts, timeZone: tz } : opts);
    } catch {
      // An id this browser's Intl does not know: the browser's own zone, never a crash.
      f = new Intl.DateTimeFormat('en-US', opts);
    }
    partFormatters.set(tz, f);
  }
  return f;
}

export function zonedParts(epoch: number, tz?: string): ZonedParts {
  const parts = formatterFor(tz ?? '').formatToParts(new Date(epoch));
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';
  return {
    year: Number(get('year')),
    month: Number(get('month')),
    day: Number(get('day')),
    hour: Number(get('hour')) % 24,
    minute: Number(get('minute')),
    dow: Math.max(0, WEEKDAYS.indexOf(get('weekday'))),
  };
}

function dayNumber(p: ZonedParts): number {
  return Math.round(Date.UTC(p.year, p.month - 1, p.day) / 86_400_000);
}

function clockOf(p: ZonedParts): string {
  return `${pad2(p.hour)}:${pad2(p.minute)}`;
}

/** `sched.dateStyle` is locale data: `numeric` writes `12-07` / `2027-01-05`, `name` writes `Dec 7` / `Jan 5 2027`. */
function dateOf(p: ZonedParts, withYear: boolean): string {
  if (tr('sched.dateStyle') === 'numeric') {
    const md = `${pad2(p.month)}-${pad2(p.day)}`;
    return withYear ? `${p.year}-${md}` : md;
  }
  const md = `${tr(MON_KEYS[p.month - 1] ?? 'sched.mon0')} ${p.day}`;
  return withYear ? `${md} ${p.year}` : md;
}

function nearDayWord(diff: number): string {
  if (diff === 0) return tr('sched.today');
  if (diff === 1) return tr('sched.tomorrow');
  if (diff === -1) return tr('sched.yesterday');
  return '';
}

/** `12-11 Thu 10:30`, `Tomorrow 10:30`, `2027-01-05 Tue 10:30` — the one stamp shape of the panel. */
export function formatStamp(epoch: number, nowMs: number, tz?: string): string {
  const p = zonedParts(epoch, tz);
  const n = zonedParts(nowMs, tz);
  const near = nearDayWord(dayNumber(p) - dayNumber(n));
  if (near) return tr('sched.stampNear', { day: near, time: clockOf(p) });
  return tr('sched.stamp', { date: dateOf(p, p.year !== n.year), dow: dowName(p.dow), time: clockOf(p) });
}

/** A day heading: Today / Yesterday, else `12-07 Sun`. */
export function formatDayLabel(epoch: number, nowMs: number, tz?: string): string {
  const p = zonedParts(epoch, tz);
  const n = zonedParts(nowMs, tz);
  const diff = dayNumber(p) - dayNumber(n);
  if (diff === 0 || diff === -1) return nearDayWord(diff);
  return tr('sched.dayLabel', { date: dateOf(p, p.year !== n.year), dow: dowName(p.dow) });
}

/** Today / Yesterday, else the bare date (`12-07`): where the time follows and a weekday is too much. */
export function formatShortDay(epoch: number, nowMs: number, tz?: string): string {
  const p = zonedParts(epoch, tz);
  const n = zonedParts(nowMs, tz);
  return nearDayWord(dayNumber(p) - dayNumber(n)) || dateOf(p, p.year !== n.year);
}

export function formatClockOnly(epoch: number, tz?: string): string {
  return clockOf(zonedParts(epoch, tz));
}

/** At most two units, the larger first: `1d 18h`, `3h 20m`, `45m` (`1天18小时` in Chinese). */
function formatSpan(totalSec: number, withSeconds: boolean): string {
  const d = Math.floor(totalSec / 86400);
  const h = Math.floor((totalSec % 86400) / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (d > 0) return h > 0 ? tr('sched.spanDH', { d, h }) : tr('sched.spanD', { d });
  if (h > 0) return m > 0 ? tr('sched.spanHM', { h, m }) : tr('sched.spanH', { h });
  if (m > 0) return withSeconds && s > 0 && m < 10 ? tr('sched.spanMS', { m, s }) : tr('sched.spanM', { m });
  return tr('sched.spanS', { s });
}

/** A countdown: minutes are its finest unit once it is a minute away, since the list repaints on a poll. */
export function formatTimeLeft(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  return formatSpan(sec < 60 ? sec : Math.round(sec / 60) * 60, false);
}

/** How long a run took. */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  return formatSpan(Math.round(ms / 1000), true);
}

function describeCron(cron: string): string {
  const s = cron.trim();
  const preset = parseQuickPreset(s);
  if (preset.kind === 'daily') return tr('sched.cronDaily', { time: preset.time });
  if (preset.kind === 'weekly') return tr('sched.cronWeekly', { dow: dowName(Number(preset.dow)), time: preset.time });
  if (preset.kind === 'interval') {
    if (preset.unit === 'h') return preset.every === 1 ? tr('sched.cronEveryHour') : tr('sched.cronEveryHours', { n: preset.every });
    return preset.every === 1 ? tr('sched.cronEveryMinute') : tr('sched.cronEveryMins', { n: preset.every });
  }
  const weekdays = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+1-5$/.exec(s);
  if (weekdays && Number(weekdays[1]) <= 59 && Number(weekdays[2]) <= 23) {
    return tr('sched.cronWeekdays', { time: `${pad2(Number(weekdays[2]))}:${pad2(Number(weekdays[1]))}` });
  }
  const hourly = /^(\d{1,2})\s+\*\s+\*\s+\*\s+\*$/.exec(s);
  if (hourly && Number(hourly[1]) <= 59) {
    const m = Number(hourly[1]);
    return m === 0 ? tr('sched.cronEveryHour') : tr('sched.cronHourlyAt', { mm: pad2(m) });
  }
  if (s === '* * * * *') return tr('sched.cronEveryMinute');
  return s;
}

/** The zone a task's times are read in, worth saying only when it is not the browser's. */
export function foreignZone(t: Pick<SchedulePanelTask, 'tz'>): string {
  const tz = t.tz ?? '';
  return tz && tz !== browserTimeZone() ? tz : '';
}

/** `Daily at 08:00`, `Once, Thu Dec 11, 10:30`, `Every 30 min (America/New_York)`; the raw cron when it has no plainer form. */
export function describeSchedule(t: SchedulePanelTask, nowMs: number): string {
  let text: string;
  if (t.cron !== undefined) text = describeCron(t.cron);
  else if (t.at !== undefined) text = tr('sched.whenOnce', { when: formatStamp(t.at, nowMs, t.tz) });
  else return t.when;
  const zone = foreignZone(t);
  return zone ? tr('sched.inZone', { when: text, tz: zone }) : text;
}

/** Where a run's conversation is: a topic of its own each run, one a day, the target topic, or none. */
export function describeSession(t: Pick<SchedulePanelTask, 'kind' | 'session'>): string {
  if (t.session === 'new') return tr('sched.sessNew');
  if (t.session === 'daily') return tr('sched.sessDaily');
  if (t.session === 'fixed') return tr('sched.sessFixed');
  return t.kind === 'bash' ? tr('sched.sessDirect') : '';
}

/** Who runs it: the agent (and its model), or the command's machine and time limit. */
export function describeRunner(t: SchedulePanelTask): string {
  if (t.kind === 'bash') {
    const bits = [tr('sched.runBash'), t.host || tr('taskPage.gatewayMachine')];
    if (t.timeoutMs) bits.push(tr('sched.timeoutOf', { d: formatDuration(t.timeoutMs) }));
    return bits.join(' · ');
  }
  const agent = t.agent ?? '';
  return t.model ? `${agent} · ${t.model}` : agent;
}

/** A bash task's wake rule, or nothing. */
export function describeWake(t: SchedulePanelTask): string {
  if (t.kind !== 'bash' || !t.wakeOn) return '';
  const count = t.wakeMax !== undefined ? `${t.wakes ?? 0}/${t.wakeMax}` : String(t.wakes ?? 0);
  return tr('sched.wakeRule', { rule: t.wakeOn, count });
}

/** The iteration a task's results go to, by name where it still has one, and that it is over. */
export function describeIterate(it: NonNullable<SchedulePanelTask['iterate']>): string {
  if (it.state === 'gone') return tr('sched.iterateGone', { id: it.id });
  return it.state === 'ended' ? tr('sched.iterateEnded', { name: it.name }) : it.name;
}

/** The state as a word: running, active, paused, expired, done. */
export function taskStateWord(t: Pick<SchedulePanelTask, 'state' | 'running'>): string {
  if (t.running) return tr('sched.statusRunning');
  if (t.state === 'paused') return tr('sched.statusPaused');
  if (t.state === 'expired') return tr('sched.stateExpired');
  if (t.state === 'done') return tr('sched.stateDone');
  return tr('sched.statusActive');
}

function isFixedWindowRefusal(v: unknown): v is SchedulePanelRefusal {
  if (!v || typeof v !== 'object') return false;
  const r = v as Record<string, unknown>;
  return (
    r.code === 'fixed-window' &&
    (r.kind === 'agent' || r.kind === 'bash') &&
    typeof r.edited === 'boolean' &&
    typeof r.expiresAt === 'number' &&
    typeof r.tz === 'string'
  );
}

export function formatScheduleRefusal(refusal: unknown, nowMs: number): string | undefined {
  if (!isFixedWindowRefusal(refusal)) return undefined;
  const stamp = formatStamp(refusal.expiresAt, nowMs, refusal.tz);
  const zone = foreignZone({ tz: refusal.tz });
  const until = zone ? tr('sched.inZone', { when: stamp, tz: zone }) : stamp;
  const key: MessageKey =
    refusal.kind === 'bash'
      ? refusal.edited
        ? 'taskPage.fixedWakeWindowEditErr'
        : 'taskPage.fixedWakeWindowErr'
      : refusal.edited
        ? 'taskPage.fixedWindowEditErr'
        : 'taskPage.fixedWindowErr';
  return tr(key, { until });
}
