import { addDisposableListener } from '../../base/dom.js';
import { type Disposable, DisposableStore } from '../../base/lifecycle.js';
import { getLocale, t as tr, type MessageKey } from '../../i18n/index.js';
import { text } from '../../services/api.js';
import { zonedParts } from '../schedules/describe.js';
import { displayParents } from './group.js';
import type { RunRow, SubtreeRunInfo, Topic, TopicAgeInfo } from './types.js';

export const AGE_TICK_MS = 30000;

export const MONTH_KEYS: readonly MessageKey[] = [
  'age.month0',
  'age.month1',
  'age.month2',
  'age.month3',
  'age.month4',
  'age.month5',
  'age.month6',
  'age.month7',
  'age.month8',
  'age.month9',
  'age.month10',
  'age.month11',
];

export function schedAgo(at: number | null | undefined, now = Date.now()): string {
  if (!at) return '';
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 60) return tr('age.secAgo', { n: s });
  if (s < 3600) return tr('age.minAgo', { n: Math.round(s / 60) });
  if (s < 86400) return tr('age.hourAgo', { n: Math.round(s / 3600) });
  return tr('age.dayAgo', { n: Math.round(s / 86400) });
}

export function durText(ms: number): string {
  const m = Math.floor(Math.max(0, ms) / 60000);
  if (m < 1) return '<1m';
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  const d = Math.floor(h / 24);
  const rh = h % 24;
  return `${d}d${rh ? `${rh}h` : ''}`;
}

export function ageText(ms: number, done: boolean): string {
  const d = durText(ms);
  return done ? tr('age.ago', { dur: d }) : d;
}

type OnTheWall = Pick<ReturnType<typeof zonedParts>, 'year' | 'month' | 'day' | 'hour' | 'minute'>;

const localParts = (d: Date): OnTheWall => ({ year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(), hour: d.getHours(), minute: d.getMinutes() });

/** By the reader's own clock, or by that of the zone `tz`. */
export function ageClock(at: number, now = new Date(), tz?: string): string {
  const read = (d: Date): OnTheWall => (tz ? zonedParts(d.getTime(), tz) : localParts(d));
  const [d, today] = [read(new Date(at)), read(now)];
  const hm = `${d.hour < 10 ? '0' : ''}${d.hour}:${d.minute < 10 ? '0' : ''}${d.minute}`;
  if (d.year === today.year && d.month === today.month && d.day === today.day) return hm;
  const mn = tr(MONTH_KEYS[d.month - 1] ?? 'age.month0');
  if (getLocale() === 'zh-CN') return `${d.year === today.year ? '' : `${d.year}年`}${mn}${d.day}日 ${hm}`;
  const day = `${mn.slice(0, 3)} ${d.day}`;
  return `${d.year === today.year ? day : `${day}, ${d.year}`} ${hm}`;
}

const displayChildrenIndexCache = new WeakMap<readonly RunRow[], { len: number; byParent: Map<string, RunRow[]> }>();
const directChildrenIndexCache = new WeakMap<readonly RunRow[], { len: number; byParent: Map<string, RunRow[]> }>();

/** The topics right under each one; indexed once per list, because every row of a list asks. */
export function childrenByParent<T extends RunRow>(topics: readonly T[], includeGrouped: boolean): ReadonlyMap<string, readonly T[]>;
export function childrenByParent(topics: readonly RunRow[], includeGrouped: boolean): ReadonlyMap<string, readonly RunRow[]> {
  const cache = includeGrouped ? displayChildrenIndexCache : directChildrenIndexCache;
  const cached = cache.get(topics);
  if (cached && cached.len === topics.length) return cached.byParent;
  const byParent = new Map<string, RunRow[]>();
  const parents = includeGrouped ? displayParents(topics) : null;
  for (const t of topics) {
    const p = parents ? parents.get(t.id) : t.parent;
    if (!p) continue;
    let list = byParent.get(p);
    if (!list) {
      list = [];
      byParent.set(p, list);
    }
    list.push(t);
  }
  cache.set(topics, { len: topics.length, byParent });
  return byParent;
}

export function subtreeRun(id: string, topics: readonly RunRow[], includeGrouped = true): SubtreeRunInfo {
  const byParent = childrenByParent(topics, includeGrouped);
  if (!byParent.has(id)) return { busy: false, turns: false, since: 0 };
  let turns = false;
  let waiting = false;
  let since = 0;
  const stack: string[] = [id];
  const seen: Record<string, boolean> = {};
  while (stack.length) {
    const p = stack.pop();
    if (!p || seen[p]) continue;
    seen[p] = true;
    const kids = byParent.get(p);
    if (!kids) continue;
    for (const t of kids) {
      if (t.running) {
        turns = true;
        if (t.runningSince && (!since || t.runningSince < since)) since = t.runningSince;
      } else if ((t.bg ?? 0) > 0) {
        // Background work below is the job still going (a sub-agent waiting to be woken by it).
        waiting = true;
      }
      stack.push(t.id);
    }
  }
  return { busy: turns || waiting, turns, since };
}

export function topicAge(t: Topic, topics: readonly Topic[]): TopicAgeInfo | null {
  if (t.running) return t.runningSince ? { at: t.runningSince, run: true } : null;
  const below = subtreeRun(t.id, topics);
  if (below.busy) return below.since ? { at: below.since, run: true } : null;
  const at = t.outcome && t.outcome.at ? t.outcome.at : t.msgCount ? t.lastAt : 0;
  return at ? { at, run: false } : null;
}

/** When a topic was last active: the time its row says, so that a list in this order reads as one. A row that says none goes by `lastAt`. */
export function lastActive(t: Topic, topics: readonly Topic[]): number {
  return topicAge(t, topics)?.at ?? t.lastAt;
}

export function ageHtml(t: Topic, topics: readonly Topic[], now = Date.now()): string {
  const a = topicAge(t, topics);
  if (!a) return '';
  return (
    `<span class="topic-age${a.run ? ' run' : ''}" data-age="${text(a.at)}"` +
    ` data-age-run="${a.run ? '1' : '0'}"` +
    ` title="${text(tr(a.run ? 'age.started' : 'age.ended', { when: ageClock(a.at, new Date(now)) }))}">` +
    `${text(ageText(now - a.at, !a.run))}</span>`
  );
}

export interface AgeTicker extends Disposable {
  paintAges(): void;
  armAgeTick(): void;
  attach(): Disposable;
}

export function createAgeTicker(doc: Document = document, nowFn: () => number = () => Date.now()): AgeTicker {
  let timer: ReturnType<typeof setInterval> | null = null;
  const listeners = new DisposableStore();

  function paintAges(): void {
    const nodes = doc.querySelectorAll<HTMLElement>('.topic-age');
    const now = nowFn();
    const nowDate = new Date(now);
    for (const n of nodes) {
      const at = Number(n.getAttribute('data-age')) || 0;
      if (!at) continue;
      const run = n.getAttribute('data-age-run') === '1';
      n.textContent = ageText(now - at, !run);
      n.title = tr(run ? 'age.started' : 'age.ended', { when: ageClock(at, nowDate) });
    }
  }

  function armAgeTick(): void {
    const want = Boolean(doc.querySelector('.topic-age')) && doc.visibilityState !== 'hidden';
    if (want && !timer) {
      timer = setInterval(paintAges, AGE_TICK_MS);
    } else if (!want && timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  function attach(): Disposable {
    return listeners.add(
      addDisposableListener(doc, 'visibilitychange', () => {
        if (doc.visibilityState !== 'hidden') paintAges();
        armAgeTick();
      }),
    );
  }

  function dispose(): void {
    listeners.dispose();
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return { paintAges, armAgeTick, attach, dispose };
}
