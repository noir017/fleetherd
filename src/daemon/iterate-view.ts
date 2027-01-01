import type { Config } from '../config/schema.js';
import type { ConversationAddress } from '../core/conversation.js';
import { localeOf } from '../core/i18n/index.js';
import { tIterate, tIterateOn } from '../core/i18n/iterate.js';
import type { EntryState } from '../core/iterate-list.js';
import { outcomeMessageKey, summarizeRecords } from '../core/iterate-outcome.js';
import { settingLines } from '../core/iterate-typed.js';
import { summarizeSubagents } from '../core/iterate-subagents.js';
import { dailyTokenUsage } from '../core/iterate-tally.js';
import { totalUsageLines } from '../core/iterate-usage.js';
import { holdsAll, needsDirection, jobOf, lineNo, linesOf, phaseOf, placeOf, roleAt, ROLES, waitingItems, type IterateRecord, type Iteration, type JobRole, type Role } from '../core/iterate.js';
import { toPick, waitNow, type Step, type Steps } from '../core/iterate-due.js';
import { budgetUntil } from '../core/iterate-when.js';
import { formatDay, formatInZone, zonedToEpoch } from '../core/schedule.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import type { IteratePanelRow } from './iterate-panel-types.js';
import type { IterateStore } from './iterate-store.js';

/** An iteration as one line: on the page's list and its topic, and for `fleetherd iterate list` and `show`. Nothing here changes one. */

/** Internal text response shape for legacy IterateService helpers. */
export interface IterateTextResult {
  text: string;
  refused?: true;
}

/** Internal row shape for legacy IterateService helpers. */
export interface IterateRow {
  id: string;
  name: string;
  project: string;
  status: string;
  now: string;
  job: string;
  waiting: number;
  asks: number;
  topic: string;
}

/** Internal list response shape for legacy IterateService helpers. */
export interface IterateListResult {
  iterations: IterateRow[];
}

/** Internal show response shape for legacy IterateService helpers. */
export interface IterateShowResult {
  iteration: IterateRow;
  direction?: string;
  page?: string;
  withheld?: string;
  settings?: string[];
  usage?: string[];
  shelf: string[];
  records: string[];
}

export interface IterateSource {
  readonly deps: {
    readonly config: Config;
    readonly store: IterateStore;
    readonly platforms: ReadonlyMap<string, PlatformAdapter>;
    readonly tz: string;
    readonly clock: { now(): number };
  };
  stepsNow(it: Iteration): Steps;
  roleNow(it: Iteration, role: Role): string;
  /** What it has to merge waits for another iteration of the project. */
  waitsToMerge(id: string): boolean;
  /** Whether a sub-agent topic in this iteration currently has an active turn running. */
  isTopicRunning?(it: Iteration, thread: string): boolean;
}

type Waits = Pick<IteratePanelRow, 'wait'>;

function waitOf(step: Step, queued: boolean): Waits {
  if (step.do === 'merge' && queued) return { wait: { why: 'queue' } };
  if (step.do !== 'wait') return {};
  return { wait: { why: step.why, ...(step.role ? { role: roleAt(step.role) } : {}), ...(step.until !== undefined ? { until: step.until } : {}) } };
}

/** What in place takes the place of the direction and of the merge. */
function placeOfOwn(it: Iteration): Pick<IteratePanelRow, 'held' | 'ready'> {
  if (it.status === 'draft') return needsDirection(it) ? {} : { ready: true };
  const e = it.status === 'running' ? holdsAll(it) : undefined;
  return e ? { held: { n: e.n, title: e.title, at: e.doneAt ?? e.at, ...(e.shelf === 'blocked' && e.note ? { note: e.note } : {}) } } : {};
}

function projectOf({ project: { host, dir, branch } }: Iteration): IteratePanelRow['project'] {
  return { ...(host !== 'local' ? { host } : {}), dir, ...(branch !== undefined ? { branch } : {}) };
}

function waitingMeta(it: Iteration): Pick<IteratePanelRow, 'waiting' | 'waitingAt' | 'blocked'> {
  const waiting = waitingItems(it);
  const waitingAt = waiting.reduce<number | undefined>((min, e) => {
    if (e.shelf === 'blocked') return min;
    const at = e.doneAt ?? e.at;
    return min === undefined || at < min ? at : min;
  }, undefined);
  const blocked = waiting
    .filter((e) => e.shelf === 'blocked')
    .map((e) => ({ n: e.n, title: e.title, at: e.doneAt ?? e.at, ...(e.note ? { note: e.note } : {}) }));
  return {
    waiting: waiting.length,
    ...(waitingAt !== undefined ? { waitingAt } : {}),
    ...(blocked.length ? { blocked } : {}),
  };
}

function subagentsOf(source: IterateSource, it: Iteration): IteratePanelRow['subagents'] {
  const live = source.isTopicRunning ? { isRunning: (thread: string) => source.isTopicRunning!(it, thread) } : undefined;
  return summarizeSubagents(it, source.deps.store.records(it.id), live);
}

export function rowOf(source: IterateSource, it: Iteration): IteratePanelRow {
  const topics: IteratePanelRow['topics'] = {};
  const tree = source.deps.platforms.get(it.platform)?.topics;
  const there = (a: ConversationAddress): boolean => tree?.hasThread(a) !== false;
  for (const role of ROLES) {
    const a = placeOf(it, role);
    if (a?.thread && there(a)) topics[role] = a.thread;
  }
  const steps = source.stepsNow(it);
  const job = jobOf(it);
  const count = (state: EntryState): number => it.entries.filter((e) => e.state === state).length;
  const today = formatDay(source.deps.clock.now(), source.deps.tz);
  // Of the things that go on side by side it tells of the one `phase` does.
  const wait = waitOf(job ? overall(steps) : it.pick ? steps.pick : waitNow(steps), source.waitsToMerge(it.id));
  return {
    id: it.id,
    name: it.name,
    project: projectOf(it),
    status: it.status,
    topics,
    round: it.round.n,
    phase: phaseOf(it),
    ...wait,
    ...(it.pause ? { pause: it.pause } : {}),
    ...(job ? { item: { n: job.n, title: job.title, sentBack: job.sentBack, since: job.startedAt ?? job.at } } : {}),
    ...waitingMeta(it),
    ...placeOfOwn(it),
    ...(it.answered ? { answered: it.answered } : {}),
    asks: it.asks.map(({ direction, ...a }) => ({ ...a, ...(direction !== undefined ? { direction: true as const } : {}) })),
    lines: linesNow(it, steps, source.waitsToMerge(it.id), there),
    ...(linesOf(it) > 1 ? { atOnce: linesOf(it) } : {}),
    ...pickOf(it, there),
    ...(it.after ? { after: it.after } : {}),
    counts: { candidate: count('candidate'), rough: count('rough'), queued: count('queued'), doing: count('doing'), waiting: count('waiting'), doneToday: doneToday(source, it) },
    subagents: subagentsOf(source, it),
    todayTokens: dailyTokenUsage(it.spent, it.settings.dailyTokenBudget, today),
    ...(it.status === 'running' && !it.pick && toPick(it) && budgetUntil(it, source.deps.tz, source.deps.clock.now()) === undefined ? { canPick: true as const } : {}),
    tz: source.deps.tz,
  };
}

function pickOf({ status, pick, round }: Iteration, there: (at: ConversationAddress) => boolean): Pick<IteratePanelRow, 'pick'> {
  if (status !== 'running' || !pick) return {};
  return { pick: { since: round.at, ...(pick.topic?.thread && there(pick.topic) ? { topic: pick.topic.thread } : {}) } };
}

/** Of several under way, one that is at something is what the whole is at; else what the first waits for. */
const overall = ({ line, beside }: Steps): Step => [line, ...(beside?.lines ?? []).map((l) => l.step)].find((s) => s.do !== 'wait' || s.why === 'turn') ?? line;

/** Each on its line, in the order of those. */
function linesNow(it: Iteration, { line, beside }: Steps, queued: boolean, there: (at: ConversationAddress) => boolean): IteratePanelRow['lines'] {
  const all = it.lines.flatMap((l) => {
    const job = jobOf(it, l.n);
    return job ? [{ job, phase: l.phase, step: beside?.lines.find((b) => b.n === l.n)?.step ?? line }] : [];
  });
  return all
    .sort((a, b) => lineNo(a.job) - lineNo(b.job))
    .map(({ job, phase, step }) => {
      const open = (role: JobRole): Partial<Record<JobRole, string>> => {
        const at = job.topics?.[role];
        return at?.thread && there(at) ? { [role]: at.thread } : {};
      };
      const topics = { ...open('worker'), ...open('reviewer'), ...(job.pickedIn ? { pick: job.pickedIn } : {}) };
      return { n: job.n, title: job.title, phase, since: job.startedAt ?? job.at, sentBack: job.sentBack, ...waitOf(step, queued), topics, ...(job.priorTopics?.length ? { priorTopics: job.priorTopics } : {}) };
    });
}

function doneToday({ deps }: IterateSource, it: Iteration): number {
  const [y = 0, m = 0, day = 0] = formatDay(deps.clock.now(), deps.tz).split('-').map(Number);
  // Asked again with every change, of records that go into the thousands: one number to hold each against.
  const midnight = zonedToEpoch(y, m, day, 0, 0, 0, deps.tz);
  return summarizeRecords(deps.store.records(it.id), midnight).done;
}

function listRow(source: IterateSource, it: Iteration): IterateRow {
  const row = rowOf(source, it);
  const main = it.topics.main;
  const locale = localeOf(source.deps.config);
  const waits = row.wait ? formatWait(row.wait, locale, source.deps.tz) : '';
  return {
    id: it.id,
    name: it.name,
    project: `${it.project.host}:${it.project.dir}`,
    status: it.pause ? `${it.status} (${it.pause.why})` : it.status,
    now:
      it.status === 'running'
        ? [row.lines.length > 1 ? row.lines.map((l) => `#${l.n} ${l.phase}`).join(', ') : row.phase, waits, row.lines.length && row.pick ? 'choose' : ''].filter(Boolean).join(', ')
        : it.status === 'draft' && row.wait?.why === 'quota'
          ? waits
          : '',
    job: row.lines.map((l) => `#${l.n} ${l.title}`).join('; '),
    waiting: row.waiting,
    asks: it.asks.length,
    topic: main?.thread ? `${it.platform}:${main.channel}/${main.thread}` : '',
  };
}

function formatWait(wait: NonNullable<IteratePanelRow['wait']>, locale: ReturnType<typeof localeOf>, tz: string): string {
  if (wait.why === 'quota' && wait.until !== undefined) {
    const who = tIterate(locale, `who.${wait.role ?? 'main'}`);
    return tIterate(locale, 'wait.quota', { who, time: `${formatInZone(wait.until, tz)} (${tz})` });
  }
  return `${wait.why}${wait.role ? ` (${wait.role})` : ''}`;
}

export function listResult(source: IterateSource): IterateListResult {
  return { iterations: source.deps.store.list().map((it) => listRow(source, it)) };
}

/** `withheld`: why whoever asks does not get to see the direction, the status page and the settings, which say how its work is checked. */
export function showResult(source: IterateSource, it: Iteration, withheld?: string): IterateShowResult {
  const locale = localeOf(source.deps.config);
  const record = (r: IterateRecord): string => `${r.key.startsWith('r') ? r.key : `#${r.key}`} ${tIterateOn(locale, it.project.branch, outcomeMessageKey(r))}: ${r.title}`;
  return {
    iteration: listRow(source, it),
    ...(withheld
      ? { withheld }
      : {
          direction: it.direction.text,
          page: it.page?.text ?? '',
          settings: settingLines(it, { main: source.roleNow(it, 'main'), worker: source.roleNow(it, 'worker'), reviewer: source.roleNow(it, 'reviewer') }),
        }),
    usage: totalUsageLines(it.spent, locale, source.deps.tz),
    shelf: waitingItems(it).map((i) => `#${i.n} ${i.title}`),
    records: [...it.recent].reverse().map(record),
  };
}
