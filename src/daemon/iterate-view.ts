import type { Config } from '../config/schema.js';
import { localeOf } from '../core/i18n/index.js';
import { totalUsageLines } from '../core/iterate-usage.js';
import { placeOf, ROLES, waitingItems, type IterateRecord, type Iteration, type Step } from '../core/iterate.js';
import { formatDay } from '../core/schedule.js';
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
  const wait = step.do === 'wait' ? { wait: { why: step.why, ...(step.role ? { role: step.role } : {}), ...(step.until !== undefined ? { until: step.until } : {}) } } : {};
  return {
    id: it.id,
    name: it.name,
    project: { ...(it.project.host !== 'local' ? { host: it.project.host } : {}), dir: it.project.dir, branch: it.project.branch },
    status: it.status,
    topics,
    round: it.round.n,
    phase: it.phase,
    ...wait,
    ...(it.pause ? { pause: it.pause } : {}),
    ...(it.item ? { item: { n: it.item.n, title: it.item.title, sentBack: it.item.sentBack, since: it.item.startedAt } } : {}),
    waiting: waitingItems(it).length,
    ...(it.answered ? { answered: it.answered } : {}),
    asks: it.asks.map(({ direction, ...a }) => ({ ...a, ...(direction !== undefined ? { direction: true as const } : {}) })),
    lines: linesOf(it, topics, wait),
    ...(it.status === 'running' && it.phase === 'choose' ? { pick: { since: it.round.at, ...(topics.main ? { topic: topics.main } : {}) } } : {}),
    counts: { candidate: 0, rough: 0, queued: 0, doing: it.item ? 1 : 0, waiting: it.shelf.length, doneToday: doneToday(source, it) },
  };
}

function linesOf(it: Iteration, { main: _main, ...topics }: IteratePanelRow['topics'], wait: Pick<IteratePanelRow, 'wait'>): IteratePanelRow['lines'] {
  const { item, phase } = it;
  if (!item || phase === 'choose' || phase === 'wrap' || phase === 'rest') return [];
  return [{ n: item.n, title: item.title, phase, since: item.startedAt, sentBack: item.sentBack, ...wait, topics }];
}

function doneToday({ deps }: IterateSource, it: Iteration): number {
  const today = formatDay(deps.clock.now(), deps.tz);
  return deps.store.records(it.id).filter((r) => (r.outcome === 'landed' || r.outcome === 'waiting') && formatDay(r.at, deps.tz) === today).length;
}

function lineOf(source: IterateSource, it: Iteration): IterateRow {
  const row = rowOf(source, it);
  const main = it.topics.main;
  const waits = row.wait ? `${row.wait.why}${row.wait.role ? ` (${row.wait.role})` : ''}` : '';
  return {
    id: it.id,
    name: it.name,
    project: `${it.project.host}:${it.project.dir}`,
    status: it.pause ? `${it.status} (${it.pause.why})` : it.status,
    now: it.status === 'running' ? [row.phase, waits].filter(Boolean).join(', ') : '',
    job: it.item ? `#${it.item.n} ${it.item.title}` : '',
    waiting: row.waiting,
    asks: it.asks.length,
    topic: main?.thread ? `${it.platform}:${main.channel}/${main.thread}` : '',
  };
}

export function listResult(source: IterateSource): IterateListResult {
  return { iterations: source.deps.store.list().map((it) => lineOf(source, it)) };
}

/** `withheld`: why whoever asks does not get to see the direction and the status page. */
export function showResult(source: IterateSource, it: Iteration, withheld?: string): IterateShowResult {
  const record = (r: IterateRecord): string => `${r.key.startsWith('r') ? r.key : `#${r.key}`} ${r.outcome}: ${r.title}`;
  return {
    iteration: lineOf(source, it),
    ...(withheld ? { withheld } : { direction: it.direction.text, page: it.page?.text ?? '' }),
    usage: totalUsageLines(it.spent, localeOf(source.deps.config), source.deps.tz),
    shelf: waitingItems(it).map((i) => `#${i.n} ${i.title}`),
    records: [...it.recent].reverse().map(record),
  };
}
