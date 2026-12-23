import type { Role } from '../../../../../core/iterate.js';
import type { IterateMark, IteratePanelRow } from '../../../../workbench.js';
import { t as tr, type MessageKey } from '../../i18n/index.js';
import { ageClock } from '../topics/age.js';

/**
 * An iteration's state in the reader's words, for the topic row, the strip over the composer, the
 * list and the page alike. The daemon sends codes and times only (platform/workbench.ts).
 */

/** `run` at work · `wait` nothing moves for now · `attn` it needs the person · `idle` not running. */
export type IterateTone = 'run' | 'wait' | 'attn' | 'idle';

interface IterateTopicLike {
  readonly id: string;
  readonly iterate?: IterateMark;
}

/** The iteration a topic belongs to: its own row, or for the other two topics the main one's. */
export function iterateRowOf(topic: IterateTopicLike | null | undefined, topics: readonly IterateTopicLike[]): IteratePanelRow | undefined {
  const mark = topic?.iterate;
  if (!mark) return undefined;
  return mark.row ?? topics.find((t) => t.iterate?.id === mark.id && t.iterate.row)?.iterate?.row;
}

export function iterateIn(topics: readonly unknown[]): IteratePanelRow[] {
  return (topics as readonly IterateTopicLike[]).flatMap((t) => t.iterate?.row ?? []);
}

/** How many things wait for the person across them: jobs to accept, questions, a pause that is not theirs. */
export function iterateBadge(rows: readonly IteratePanelRow[]): number | null {
  return rows.reduce((n, r) => n + r.waiting + r.asks.length + (r.status === 'paused' && iterateNeeds(r) && !r.asks.length ? 1 : 0), 0) || null;
}

/** It waits for a word from the person: a question, or a pause that is not their own. */
export function iterateNeeds(row: IteratePanelRow): boolean {
  return row.asks.length > 0 || (row.status === 'paused' && row.pause?.why !== 'person');
}

/** It only waits for a time that a person can cut short (core/iterate.ts `go`): not for a quota, nor for the person to finish. */
export function iterateCanGo(row: IteratePanelRow): boolean {
  return row.status === 'running' && row.wait?.until !== undefined && (row.wait.why === 'retry' || row.phase === 'rest');
}

function iterateElapsed(ms: number): string {
  const m = Math.max(0, Math.floor(ms / 60_000));
  if (m < 1) return tr('iter.justNow');
  if (m < 60) return tr('iter.minutes', { m });
  return tr('iter.hours', { h: Math.floor(m / 60), m: m % 60 });
}

/** How long the job in hand has taken, but beside a time that is waited for, where it would read as part of that. */
export function iterateFor(row: IteratePanelRow, now: number): string {
  return row.status === 'running' && row.item && row.wait?.until === undefined ? iterateElapsed(now - row.item.since) : '';
}

export function iterateRole(role: Role | undefined): string {
  return role === 'worker' ? tr('iter.who.worker') : role === 'reviewer' ? tr('iter.who.reviewer') : tr('iter.who.main');
}

const STEPS = {
  choose: 'iter.step.choose',
  prepare: 'iter.step.prepare',
  work: 'iter.step.work',
  check: 'iter.step.check',
  merge: 'iter.step.merge',
  wrap: 'iter.step.wrap',
  rest: 'iter.step.rest',
} as const satisfies Record<IteratePanelRow['phase'], MessageKey>;

const PAUSES = {
  person: 'iter.pause.person',
  stopped: 'iter.pause.stopped',
  shelf: 'iter.pause.shelf',
  errors: 'iter.pause.errors',
  fruitless: 'iter.pause.fruitless',
  foreign: 'iter.pause.foreign',
  agent: 'iter.pause.agent',
  topic: 'iter.pause.topic',
} as const satisfies Record<NonNullable<IteratePanelRow['pause']>['why'], MessageKey>;

const WAITS: Readonly<Partial<Record<NonNullable<IteratePanelRow['wait']>['why'], MessageKey>>> = {
  quota: 'iter.wait.quota',
  retry: 'iter.wait.retry',
  quiet: 'iter.wait.quiet',
  none: 'iter.wait.none',
  trouble: 'iter.wait.trouble',
  fruitless: 'iter.wait.fruitless',
};

export function pauseText(row: IteratePanelRow): string {
  return row.pause ? tr(PAUSES[row.pause.why], { branch: row.project.branch }) : '';
}

function waitText(row: IteratePanelRow, now: number): string | undefined {
  const { why, role, until } = row.wait ?? {};
  if (why === 'machine') return tr('iter.wait.machine');
  if (why === 'busy') return tr('iter.wait.busy', { who: iterateRole(role) });
  const key = why && until !== undefined && until > now ? WAITS[why] : undefined;
  return key && until !== undefined ? tr(key, { who: iterateRole(role), time: ageClock(until, new Date(now)) }) : undefined;
}

/** The main agent is at the direction page, or about to be; `wait.why` is `draft` once nobody is. */
export function iterateDrafting(row: IteratePanelRow): boolean {
  return row.status === 'draft' && row.wait?.why !== 'draft';
}

function draftState(row: IteratePanelRow, now: number): { tone: IterateTone; text: string } {
  const waits = waitText(row, now);
  if (waits) return { tone: 'wait', text: waits };
  const drafting = iterateDrafting(row);
  return { tone: drafting ? 'run' : 'attn', text: tr(drafting ? 'iter.drafting' : 'iter.draftReady') };
}

/** Where it stands, in a few words: `Being checked`, `Paused: you paused it`. */
export function iterateState(row: IteratePanelRow, now: number): { tone: IterateTone; text: string } {
  if (row.status === 'ended') return { tone: 'idle', text: tr('iter.ended') };
  if (row.status === 'paused') {
    return { tone: iterateNeeds(row) ? 'attn' : 'idle', text: tr('iter.pausedWhy', { why: pauseText(row) }) };
  }
  if (row.status === 'draft') return draftState(row, now);
  const waits = waitText(row, now);
  if (waits) return { tone: 'wait', text: waits };
  const redo = row.phase === 'work' && (row.item?.sentBack ?? 0) > 0;
  return { tone: row.phase === 'rest' ? 'wait' : 'run', text: tr(redo ? 'iter.step.redo' : STEPS[row.phase]) };
}

export function iterateJob(row: IteratePanelRow): string {
  return row.item ? tr('iter.job', { n: row.item.n }) : '';
}

export function iterateWaiting(row: IteratePanelRow): string {
  return row.waiting > 0 ? tr('iter.waiting', { count: row.waiting }) : '';
}

/** One line for a row of a list: the job, where it stands, and how many wait to be taken. */
export function iterateLine(row: IteratePanelRow, now: number): string {
  return [iterateJob(row), iterateState(row, now).text, iterateWaiting(row)].filter(Boolean).join(' · ');
}
