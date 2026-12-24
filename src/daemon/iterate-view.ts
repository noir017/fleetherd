import type { Config } from '../config/schema.js';
import { localeOf } from '../core/i18n/index.js';
import type { EntryState } from '../core/iterate-list.js';
import { totalUsageLines } from '../core/iterate-usage.js';
import { jobOf, lineOf, phaseOf, placeOf, ROLES, waitingItems, type IterateRecord, type Iteration } from '../core/iterate.js';
import type { Step } from '../core/iterate-due.js';
import { formatDay, zonedToEpoch } from '../core/schedule.js';
import type { IterateListResult, IterateRow, IterateShowResult } from '../ipc/protocol.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import type { IteratePanelRow } from '../platform/workbench.js';
import type { IterateStore } from './iterate-store.js';

/** An iteration as one line: on the page's list and its topic, and for `fleetherd iterate list` and `show`. Nothing here changes one. */

export interface IterateSource {
  readonly deps: {
    readonly config: Config;
    readonly store: IterateStore;
    readonly platforms: ReadonlyMap<string, PlatformAdapter>;
    readonly tz: string;
    readonly clock: { now(): number };
  };
  stepNow(it: Iteration): Step;
}

export function rowOf(source: IterateSource, it: Iteration): IteratePanelRow {
  const topics: IteratePanelRow['topics'] = {};
  const tree = source.deps.platforms.get(it.platform)?.topics;
  for (const role of ROLES) {
    const a = placeOf(it, role);
    if (a?.thread && tree?.hasThread(a) !== false) topics[role] = a.thread;
  }
  const step = source.stepNow(it);
  const job = jobOf(it);
  const count = (state: EntryState): number => it.entries.filter((e) => e.state === state).length;
  const wait = step.do === 'wait' ? { wait: { why: step.why, ...(step.role ? { role: step.role } : {}), ...(step.until !== undefined ? { until: step.until } : {}) } } : {};
  return {
    id: it.id,
    name: it.name,
    project: { ...(it.project.host !== 'local' ? { host: it.project.host } : {}), dir: it.project.dir, branch: it.project.branch },
    status: it.status,
    topics,
    round: it.round.n,
    phase: phaseOf(it),
    ...wait,
    ...(it.pause ? { pause: it.pause } : {}),
    ...(job ? { item: { n: job.n, title: job.title, sentBack: job.sentBack, since: job.startedAt ?? job.at } } : {}),
    waiting: waitingItems(it).length,
    ...(it.answered ? { answered: it.answered } : {}),
    asks: it.asks.map(({ direction, ...a }) => ({ ...a, ...(direction !== undefined ? { direction: true as const } : {}) })),
    lines: linesOf(it, topics, wait),
    ...(it.status === 'running' && it.phase === 'choose' ? { pick: { since: it.round.at, ...(topics.main ? { topic: topics.main } : {}) } } : {}),
    counts: { candidate: count('candidate'), rough: count('rough'), queued: count('queued'), doing: count('doing'), waiting: count('waiting'), doneToday: doneToday(source, it) },
  };
}

function linesOf(it: Iteration, { main: _main, ...topics }: IteratePanelRow['topics'], wait: Pick<IteratePanelRow, 'wait'>): IteratePanelRow['lines'] {
  const job = jobOf(it);
  const line = job && lineOf(it, job.n);
  return line ? [{ n: job.n, title: job.title, phase: line.phase, since: job.startedAt ?? job.at, sentBack: job.sentBack, ...wait, topics }] : [];
}

function doneToday({ deps }: IterateSource, it: Iteration): number {
  const [y = 0, m = 0, day = 0] = formatDay(deps.clock.now(), deps.tz).split('-').map(Number);
  // Asked again with every change, of records that go into the thousands: one number to hold each against.
  const midnight = zonedToEpoch(y, m, day, 0, 0, 0, deps.tz);
  return deps.store.records(it.id).filter((r) => r.at >= midnight && (r.outcome === 'landed' || r.outcome === 'waiting')).length;
}

function listRow(source: IterateSource, it: Iteration): IterateRow {
  const row = rowOf(source, it);
  const main = it.topics.main;
  const waits = row.wait ? `${row.wait.why}${row.wait.role ? ` (${row.wait.role})` : ''}` : '';
  return {
    id: it.id,
    name: it.name,
    project: `${it.project.host}:${it.project.dir}`,
    status: it.pause ? `${it.status} (${it.pause.why})` : it.status,
    now: it.status === 'running' ? [row.phase, waits].filter(Boolean).join(', ') : '',
    job: row.item ? `#${row.item.n} ${row.item.title}` : '',
    waiting: row.waiting,
    asks: it.asks.length,
    topic: main?.thread ? `${it.platform}:${main.channel}/${main.thread}` : '',
  };
}

export function listResult(source: IterateSource): IterateListResult {
  return { iterations: source.deps.store.list().map((it) => listRow(source, it)) };
}

/** `withheld`: why whoever asks does not get to see the direction and the status page. */
export function showResult(source: IterateSource, it: Iteration, withheld?: string): IterateShowResult {
  const record = (r: IterateRecord): string => `${r.key.startsWith('r') ? r.key : `#${r.key}`} ${r.outcome}: ${r.title}`;
  return {
    iteration: listRow(source, it),
    ...(withheld ? { withheld } : { direction: it.direction.text, page: it.page?.text ?? '' }),
    usage: totalUsageLines(it.spent, localeOf(source.deps.config), source.deps.tz),
    shelf: waitingItems(it).map((i) => `#${i.n} ${i.title}`),
    records: [...it.recent].reverse().map(record),
  };
}
