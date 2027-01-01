/**
 * What `fleetherd usage` says of the page's records (usage.ts). The records are facts only; what
 * counts as awkward is decided here, so changing a threshold reads the days already kept anew.
 */
import { usageDay, type UsageCatalog, type UsageRecord } from './usage.js';

/** The thresholds behind "possibly awkward". */
export const AWKWARD = {
  /** This many clicks on one button, each this soon after the last. */
  repeatClicks: 3,
  repeatGapMs: 1000,
  /** A view closed again this soon. */
  briefViewMs: 3000,
  /** A topic left again this soon for the one before it. */
  bounceMs: 5000,
  /** A search nobody opened anything from in this long. */
  searchIdleMs: 60_000,
  /** The same thing tried again this soon after it failed. */
  retryMs: 30_000,
  /** The same few buttons in a row, this many times over, none later than the gap after the last. */
  sequenceSteps: [4, 3],
  sequenceTimes: 5,
  sequenceGapMs: 10_000,
} as const;

const TOP = 10;
const EXAMPLES = 3;

interface Found {
  what: string;
  times: number;
  examples: UsageRecord[];
}

class Tally {
  private readonly found = new Map<string, Found>();

  add(what: string, at: UsageRecord): void {
    const f = this.found.get(what) ?? { what, times: 0, examples: [] };
    f.times += 1;
    f.examples = [...f.examples, at].slice(-EXAMPLES);
    this.found.set(what, f);
  }

  top(n = TOP): Found[] {
    return [...this.found.values()].sort((a, b) => b.times - a.times || a.what.localeCompare(b.what)).slice(0, n);
  }
}

/** The value a share `q` of the sorted list does not exceed (nearest rank). */
function quantile(sorted: readonly number[], q: number): number {
  return sorted[Math.max(0, Math.ceil(sorted.length * q) - 1)] ?? 0;
}

export function seconds(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 60_000)} min`;
}

function moment(t: number): string {
  const d = new Date(t);
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${usageDay(t).slice(5)} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

function button(r: UsageRecord): string {
  return `${r.area ?? 'page'} › ${r.name ?? '?'}`;
}

function byPage(records: readonly UsageRecord[]): UsageRecord[][] {
  const pages = new Map<string, UsageRecord[]>();
  for (const r of records) {
    const list = pages.get(r.page);
    if (list) list.push(r);
    else pages.set(r.page, [r]);
  }
  return [...pages.values()];
}

/**
 * What was still open when a page's records end, which is every page closed or put away: its time on
 * show until then, the hidden stretches left out. A view that was closed brings its own (`ms`).
 */
function stillOpen(page: readonly UsageRecord[]): Map<string, number> {
  const open = new Map<string, number>();
  let since: number | undefined = page[0]?.t;
  const pass = (t: number): void => {
    if (since !== undefined) for (const [name, ms] of open) open.set(name, ms + t - since);
    since = t;
  };
  for (const r of page) {
    if (since !== undefined) pass(r.t);
    if (r.kind === 'page' && r.op === 'hide') since = undefined;
    else if (r.kind === 'page' && r.op === 'show') since = r.t;
    else if (r.kind === 'view' && r.name) {
      if (r.op === 'open') open.set(r.name, 0);
      else open.delete(r.name);
    }
  }
  return open;
}

// ── Most used, and never used ────────────────────────────────────────────────

function used(records: readonly UsageRecord[], catalog: UsageCatalog | undefined): string[] {
  const clicks = new Tally();
  const commands = new Tally();
  const views = new Map<string, { opened: number; ms: number }>();
  for (const r of records) {
    if (r.kind === 'click') clicks.add(button(r), r);
    else if (r.kind === 'command') commands.add(r.name ?? '?', r);
    else if (r.kind === 'view' && r.name) {
      const v = views.get(r.name) ?? { opened: 0, ms: 0 };
      if (r.op === 'open') v.opened += 1;
      else v.ms += r.ms ?? 0;
      views.set(r.name, v);
    }
  }
  for (const page of byPage(records)) {
    for (const [name, ms] of stillOpen(page)) {
      const v = views.get(name);
      if (v) v.ms += ms;
    }
  }
  const counted = (list: Found[]): string[] => list.map((f) => `  ${f.times}× ${f.what}`);
  const shown = [...views].sort(([, a], [, b]) => b.opened - a.opened).slice(0, TOP);
  const never = (known: readonly string[] | undefined, seen: (name: string) => boolean): string =>
    (known ?? []).filter((name) => !seen(name)).join(', ') || 'none';
  const ran = new Set(records.filter((r) => r.kind === 'command').map((r) => r.name));
  return [
    'Most used',
    ' Buttons',
    ...counted(clicks.top()),
    ' Commands',
    ...counted(commands.top()),
    ' Views (opened, time on show)',
    ...shown.map(([name, v]) => `  ${v.opened}× ${name}, ${seconds(v.ms)}`),
    ...(catalog
      ? [
          `Not used once (of what ${catalog.version} has)`,
          `  Commands: ${never(catalog.commands, (n) => ran.has(n))}`,
          `  Views: ${never(catalog.views, (n) => views.has(n))}`,
        ]
      : ['Not used once: unknown, no page has sent its list of commands and views yet']),
  ];
}

// ── Slow ─────────────────────────────────────────────────────────────────────

/** What was waited for: only things that got there, since the rest have no time to speak of. */
function waits(r: UsageRecord): Array<readonly [string, number]> {
  if (r.ms === undefined || r.ok === false) return [];
  const until = (what: string): Array<readonly [string, number]> => [
    [`${what}: something to read`, r.first ?? r.ms!],
    [`${what}: up to date`, r.ms!],
  ];
  if (r.kind === 'switch') return until('Switch topic');
  if (r.kind === 'page' && r.op === 'load') return until('Open the page');
  if (r.kind === 'send') return [['Send a message: taken by the gateway', r.ms]];
  if (r.kind === 'command') return [[`Command ${r.name ?? '?'}`, r.ms]];
  if (r.kind === 'request') return [[`Request ${r.name ?? '?'} (only those over 1 s are kept)`, r.ms]];
  return [];
}

function slow(records: readonly UsageRecord[]): string[] {
  const all = new Map<string, number[]>();
  for (const r of records) {
    for (const [what, ms] of waits(r)) {
      const key = `${what}, ${r.device}`;
      const list = all.get(key);
      if (list) list.push(ms);
      else all.set(key, [ms]);
    }
  }
  const rows = [...all].map(([what, list]) => {
    const sorted = list.sort((a, b) => a - b);
    return { what, n: sorted.length, p50: quantile(sorted, 0.5), p90: quantile(sorted, 0.9) };
  });
  // Commands that answer at once are most of them, and no news.
  const worth = rows.filter((r) => !r.what.startsWith('Command ') || r.p90 >= 300);
  worth.sort((a, b) => b.p90 - a.p90);
  const left = records.filter((r) => r.kind === 'switch' && r.ok === false).length;
  return [
    'Slowest (median, 90th percentile)',
    ...worth.slice(0, 15).map((r) => `  ${seconds(r.p50)}, ${seconds(r.p90)} (${r.n}×) ${r.what}`),
    ...(left ? [`  Left for another topic before it was up to date: ${left}×`] : []),
  ];
}

// ── Failures ─────────────────────────────────────────────────────────────────

/** What a failure is called, which is also what a second try at it is matched by. */
function failure(r: UsageRecord): string | undefined {
  if (r.ok !== false) return undefined;
  if (r.kind === 'request') return `request ${r.name ?? '?'}: ${r.status ? `HTTP ${r.status}` : 'no answer'}`;
  if (r.kind === 'command') return `command ${r.name ?? '?'}`;
  if (r.kind === 'send') return 'send a message';
  if (r.kind === 'page') return `page error ${r.name ?? '?'}${r.area ? ` at ${r.area}` : ''}`;
  return undefined;
}

function counts(title: string, rows: readonly Found[]): string[] {
  return [
    title,
    ...rows.map((f) => {
      const at = f.examples.map((e) => moment(e.t) + (e.topic ? ` ${e.topic}` : '')).join('; ');
      return `  ${f.times}× ${f.what} (${at})`;
    }),
    ...(rows.length ? [] : ['  none']),
  ];
}

// ── Possibly awkward ─────────────────────────────────────────────────────────

function repeats(page: readonly UsageRecord[], out: Tally): void {
  const clicks = page.filter((r) => r.kind === 'click');
  let run = 1;
  for (let i = 1; i <= clicks.length; i++) {
    const prev = clicks[i - 1]!;
    const here = clicks[i];
    if (here && button(here) === button(prev) && here.t - prev.t <= AWKWARD.repeatGapMs) {
      run += 1;
      continue;
    }
    if (run >= AWKWARD.repeatClicks) out.add(button(prev), prev);
    run = 1;
  }
}

/** Areas that only open and close views: a click there is not a use of the view. */
const BARS = new Set(['activity-bar', 'tab-bar', 'status-bar']);

/** Closed soon with nothing pressed in between. A phone's drawer closes as soon as a topic is picked in it. */
function briefViews(page: readonly UsageRecord[], out: Tally): void {
  page.forEach((r, i) => {
    if (r.kind !== 'view' || r.op !== 'close' || (r.ms ?? Infinity) >= AWKWARD.briefViewMs) return;
    let since = i - 1;
    while (since >= 0 && !(page[since]!.kind === 'view' && page[since]!.op === 'open' && page[since]!.name === r.name)) since -= 1;
    const put = page.slice(since + 1, i).some((x) => x.kind === 'click' && !BARS.has(x.area ?? '') && !x.name?.includes('close'));
    if (since >= 0 && !put) out.add(r.name ?? '?', r);
  });
}

function bounces(page: readonly UsageRecord[], out: Tally): void {
  const switches = page.filter((r) => r.kind === 'switch');
  for (let i = 2; i < switches.length; i++) {
    const [back, away, here] = [switches[i - 2]!, switches[i - 1]!, switches[i]!];
    // A record is made once the topic is there, so the time in between is the time spent on it.
    if (here.topic === back.topic && here.topic !== away.topic && here.t - (here.ms ?? 0) - away.t <= AWKWARD.bounceMs) {
      out.add('to a topic and straight back', here);
    }
  }
}

function searches(page: readonly UsageRecord[], out: Tally, until: number): void {
  page.forEach((r, i) => {
    if (r.kind !== 'search') return;
    if (!r.n) return out.add(`${r.name ?? '?'}: nothing found`, r);
    // Still time to pick one when the records end.
    if (until - r.t < AWKWARD.searchIdleMs) return;
    const next = page.slice(i + 1).find((x) => (x.kind === 'search' || x.kind === 'pick') && x.name === r.name);
    // Searched again meanwhile: that one is what counts.
    if (!next || next.t - r.t > AWKWARD.searchIdleMs) out.add(`${r.name ?? '?'}: nothing opened`, r);
  });
}

function retries(page: readonly UsageRecord[], out: Tally): void {
  const sameThing = (r: UsageRecord): string => `${r.kind} ${r.name ?? ''} ${r.kind === 'send' ? (r.topic ?? '') : ''}`;
  page.forEach((r, i) => {
    if (r.kind === 'page' || failure(r) === undefined) return;
    const again = page.slice(i + 1).find((x) => sameThing(x) === sameThing(r));
    if (again && again.t - (again.ms ?? 0) - r.t <= AWKWARD.retryMs) out.add(failure(r)!, r);
  });
}

function sequences(pages: readonly UsageRecord[][], steps: number): Found[] {
  const out = new Tally();
  for (const page of pages) {
    const clicks = page.filter((r) => r.kind === 'click');
    for (let i = 0; i + steps <= clicks.length; i++) {
      const part = clicks.slice(i, i + steps);
      const close = part.every((r, k) => k === 0 || r.t - part[k - 1]!.t <= AWKWARD.sequenceGapMs);
      if (close && new Set(part.map(button)).size > 1) out.add(part.map(button).join(' → '), part[0]!);
    }
  }
  return out.top(50).filter((f) => f.times >= AWKWARD.sequenceTimes);
}

/** The longer first; a piece of one already listed only when it is as common again on its own. */
function repeatedSequences(pages: readonly UsageRecord[][]): Found[] {
  const kept: Found[] = [];
  for (const steps of AWKWARD.sequenceSteps) {
    for (const f of sequences(pages, steps)) {
      if (!kept.some((k) => k.what.includes(f.what) && f.times - k.times < AWKWARD.sequenceTimes)) kept.push(f);
    }
  }
  return kept.slice(0, TOP);
}

function awkward(records: readonly UsageRecord[]): string[] {
  const pages = byPage(records);
  const until = records[records.length - 1]?.t ?? 0;
  const each = (look: (page: readonly UsageRecord[], out: Tally) => void): Found[] => {
    const out = new Tally();
    for (const page of pages) look(page, out);
    return out.top();
  };
  return [
    'Possibly awkward (times, last examples with their topic)',
    ...counts(' Pressed again and again', each(repeats)),
    ...counts(' Opened and closed at once', each(briefViews)),
    ...counts(' Back and forth', each(bounces)),
    ...counts(' Searches that led nowhere', each((page, out) => searches(page, out, until))),
    ...counts(' Tried again right after failing', each(retries)),
    ...counts(' The same steps over and over', repeatedSequences(pages)),
  ];
}

export function usageReport(records: readonly UsageRecord[], catalog: UsageCatalog | undefined): string {
  const phones = records.filter((r) => r.device === 'phone').length;
  const failures = new Tally();
  for (const r of records) {
    const what = failure(r);
    if (what) failures.add(what, r);
  }
  const first = records[0];
  const last = records[records.length - 1];
  return [
    `${records.length} events, ${first && last ? `${moment(first.t)} to ${moment(last.t)}` : 'none'}; ` +
      `${new Set(records.map((r) => r.page)).size} openings of the page, ${phones} events from a phone`,
    '',
    ...used(records, catalog),
    '',
    ...slow(records),
    '',
    ...counts('Failed', failures.top()),
    '',
    ...awkward(records),
  ].join('\n');
}
