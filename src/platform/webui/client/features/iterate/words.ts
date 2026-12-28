import type { Outcome, Role } from '../../../../../core/iterate.js';
import { interpretRecord, type OutcomeSubject, type RecordKind } from '../../../../../core/iterate-outcome.js';
import type { IterateMark, IteratePanelLine, IteratePanelRow } from '../../../../workbench.js';
import { t as tr, type MessageKey } from '../../i18n/index.js';
import { foreignZone } from '../schedules/describe.js';
import { ageClock } from '../topics/age.js';

/**
 * An iteration's state in the reader's words, for the topic row, the strip over the composer, the
 * list and the page alike. The daemon sends codes and times only (platform/workbench.ts).
 */

/** `run` at work · `wait` nothing moves for now · `attn` it needs the person · `idle` not running. */
export type IterateTone = 'run' | 'wait' | 'attn' | 'idle';

interface IterateTopicLike {
  readonly id: string;
  readonly title?: string;
  readonly iterate?: IterateMark;
}

/** What one of its topics says of an iteration. `done`: the topic is for this job, and nobody works on it any more. */
export interface IterateHere {
  readonly row: IteratePanelRow;
  readonly done?: { readonly n?: number; readonly name: string; readonly state: NonNullable<IterateMark['state']> };
}

/** The iteration a topic belongs to: its own row, or for a job's topics the main one's. */
export function iterateRowOf(topic: IterateTopicLike | null | undefined, topics: readonly IterateTopicLike[]): IteratePanelRow | undefined {
  const mark = topic?.iterate;
  if (!mark) return undefined;
  return mark.row ?? topics.find((t) => t.iterate?.id === mark.id && t.iterate.row)?.iterate?.row;
}

/** Which iteration a topic is one of, by its row. */
export function iterateIdOf(topic: unknown): string | undefined {
  return (topic as IterateTopicLike).iterate?.id;
}

/** The jobs under way, with one alone also in a row that names only that. */
export const iterateJobs = (row: IteratePanelRow): ReadonlyArray<Pick<IteratePanelLine, 'n' | 'title'>> => (row.lines?.length ? row.lines : row.item ? [row.item] : []);

const several = (row: IteratePanelRow): boolean => iterateJobs(row).length > 1;

/** The iteration as if this line were all of it: where a line stands is said in the same words. */
export function iterateOnLine(row: IteratePanelRow, line: IteratePanelLine): IteratePanelRow {
  const { n, title, sentBack, since, phase, wait, topics } = line;
  return { ...row, phase, wait, item: { n, title, sentBack, since }, lines: [line], topics: { ...(row.topics.main ? { main: row.topics.main } : {}), ...topics } };
}

/** The iteration as the topic of job `n` has it, while that is under way. */
function underWay(row: IteratePanelRow, n: number | undefined): IteratePanelRow | undefined {
  const line = several(row) ? row.lines.find((l) => l.n === n) : undefined;
  if (line) return iterateOnLine(row, line);
  return n === undefined || n === row.item?.n ? row : undefined;
}

export function iterateHere(topic: IterateTopicLike | null | undefined, topics: readonly IterateTopicLike[]): IterateHere | undefined {
  const row = iterateRowOf(topic, topics);
  const mark = topic?.iterate;
  if (!row || !mark) return undefined;
  const { job: n, state } = mark;
  // Where jobs are picked it is about that, whatever else goes on.
  if (mark.role === 'pick' && !state) return { row: { ...row, name: topic.title || row.name, phase: 'choose', item: undefined, wait: undefined } };
  const at = state === undefined ? underWay(row, n) : undefined;
  if (at) return { row: at };
  // Its worker's topic is named after the job, its reviewer's only after the number. A job with no
  // state is taken to wait: besides the one under way, only those that do are kept in the list.
  const named = n === undefined ? topic : topics.find((t) => t.iterate?.id === mark.id && t.iterate.job === n && t.iterate.role === 'worker');
  const name = named?.title || (n === undefined ? row.name : tr('iter.job', { n }));
  return { row, done: { ...(n === undefined ? {} : { n }), name, state: state ?? 'waiting' } };
}

export function iterateIn(topics: readonly unknown[]): IteratePanelRow[] {
  return (topics as readonly IterateTopicLike[]).flatMap((t) => t.iterate?.row ?? []);
}

/** How many things wait for the person across them: jobs to accept, questions, a pause that is not theirs. */
export function iterateBadge(rows: readonly IteratePanelRow[]): number | null {
  return rows.reduce((n, r) => n + r.waiting + r.asks.length + (r.status === 'paused' && iterateNeeds(r) && !r.asks.length ? 1 : 0), 0) || null;
}

/** It waits for a word from the person: a question, a pause that is not their own, or a job nothing goes on without. */
export function iterateNeeds(row: IteratePanelRow): boolean {
  return row.asks.length > 0 || row.held !== undefined || (row.status === 'paused' && row.pause?.why !== 'person');
}

/** It only waits for a time that a person can cut short (core/iterate.ts `go`): not for a quota, nor for the person to finish. */
export function iterateCanGo(row: IteratePanelRow): boolean {
  if (row.status !== 'running' || !row.wait) return false;
  // Not a wait of the loop's own: it has jobs looked for, where there is something to look for or to write out.
  if (byClock(row)) return row.phase === 'rest' && row.canPick === true;
  return row.wait.until !== undefined && row.wait.why !== 'quota' && row.wait.why !== 'budget' && (row.wait.why === 'retry' || row.phase === 'rest');
}

/** It waits for a time that was set, when to look for jobs, its hours, or that of a job; or it looks for none by itself. */
const byClock = ({ wait }: IteratePanelRow): boolean => wait?.why === 'look' || wait?.why === 'rough' || wait?.why === 'hours' || (wait?.why === 'turn' && wait.until !== undefined);

/** What the button for that says. */
export const iterateGo = (row: IteratePanelRow): string => tr(byClock(row) ? 'iter.when.go' : 'iter.go');

function iterateElapsed(ms: number): string {
  const m = Math.max(0, Math.floor(ms / 60_000));
  if (m < 1) return tr('iter.justNow');
  if (m < 60) return tr('iter.minutes', { m });
  return tr('iter.hours', { h: Math.floor(m / 60), m: m % 60 });
}

/** How long the job in hand, or the picking of one, has taken, but beside a time that is waited for, where it would read as part of that. */
export function iterateFor(row: IteratePanelRow, now: number): string {
  const at = several(row) ? undefined : (row.item ?? row.pick);
  return row.status === 'running' && at && row.wait?.until === undefined ? iterateElapsed(now - at.since) : '';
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
  rest: 'iter.step.rest',
} as const satisfies Record<IteratePanelRow['phase'], MessageKey>;

const PAUSES = {
  person: 'iter.pause.person',
  main: 'iter.pause.main',
  stopped: 'iter.pause.stopped',
  shelf: 'iter.pause.shelf',
  errors: 'iter.pause.errors',
  fruitless: 'iter.pause.fruitless',
  foreign: 'iter.pause.foreign',
  agent: 'iter.pause.agent',
  topic: 'iter.pause.topic',
  after: 'iter.pause.after',
  quota: 'iter.pause.quota',
} as const satisfies Record<NonNullable<IteratePanelRow['pause']>['why'], MessageKey>;

const WAITS: Readonly<Partial<Record<NonNullable<IteratePanelRow['wait']>['why'], MessageKey>>> = {
  quota: 'iter.wait.quota',
  budget: 'iter.wait.budget',
  retry: 'iter.wait.retry',
  quiet: 'iter.wait.quiet',
  none: 'iter.wait.none',
  trouble: 'iter.wait.trouble',
  fruitless: 'iter.wait.fruitless',
  hours: 'iter.when.hours',
  look: 'iter.when.look',
  rough: 'iter.when.rough',
  turn: 'iter.when.job',
};

/** What is said otherwise where jobs are done in the directory itself, which has no branch. What only the page says of it is in in-place.ts: this is in the first script. */
const IN_PLACE: Readonly<Partial<Record<MessageKey, MessageKey>>> = {
  'iter.out.landed': 'iter.here.done',
  'iter.state.waiting': 'iter.here.waiting',
  'iter.state.accepted': 'iter.here.done',
  'iter.state.blocked': 'iter.here.blocked',
  'iter.state.rework': 'iter.here.rework',
  'iter.wait.entry': 'iter.here.entry',
  'iter.waiting': 'iter.here.count',
};

/** Something that is said of an iteration, by the branch its work goes into: none where there is none. */
export const trOn = (branch: string | undefined, key: MessageKey, params: Readonly<Record<string, string | number>> = {}): string => tr(branch === undefined ? (IN_PLACE[key] ?? key) : key, { branch: branch ?? '', ...params });

export function pauseText(row: IteratePanelRow): string {
  const { pause } = row;
  if (!pause) return '';
  const say = (why: keyof typeof PAUSES): string => trOn(row.project.branch, PAUSES[why]);
  return pause.over ? tr('iter.pause.over', { why: say(pause.why), before: say(pause.over.why) }) : say(pause.why);
}

/** A time by the clock of the gateway's schedules, which is named where it is not the reader's. */
export function iterateTime(at: number, now: number, tz: string): string {
  const time = ageClock(at, new Date(now), tz);
  return foreignZone({ tz }) ? tr('iter.inZone', { time, tz }) : time;
}

function waitText(row: IteratePanelRow, now: number): string | undefined {
  const { why, role, until } = row.wait ?? {};
  if (why === 'machine') return tr('iter.wait.machine');
  if (why === 'stopped') return tr('iter.wait.stopped');
  if (why === 'queue') return tr('iter.wait.queue');
  if (why === 'busy') return tr('iter.wait.busy', { who: iterateRole(role) });
  if (why === 'look' && until === undefined) return tr('iter.when.never');
  const time = until !== undefined && until > now ? iterateTime(until, now, row.tz) : undefined;
  if (why === 'entry') return time === undefined || row.project.branch === undefined ? trOn(row.project.branch, 'iter.wait.entry') : tr('iter.wait.entryRest', { time });
  const key = why && time !== undefined ? WAITS[why] : undefined;
  return key && time !== undefined ? tr(key, { who: iterateRole(role), time }) : undefined;
}

/** The main agent is at the direction page, or about to be; `wait.why` is `draft` once nobody is. */
export function iterateDrafting(row: IteratePanelRow): boolean {
  return row.status === 'draft' && row.wait?.why !== 'draft';
}

function draftState(row: IteratePanelRow, now: number): { tone: IterateTone; text: string } {
  const waits = waitText(row, now);
  if (waits) return { tone: 'wait', text: waits };
  const drafting = iterateDrafting(row);
  return { tone: drafting ? 'run' : 'attn', text: tr(drafting ? 'iter.drafting' : row.ready ? 'iter.here.ready' : 'iter.draftReady') };
}

/** Where it stands, in a few words: `Being checked`, `Paused: you paused it`. */
export function iterateState(row: IteratePanelRow, now: number): { tone: IterateTone; text: string } {
  if (row.status === 'ended') return { tone: 'idle', text: tr('iter.ended') };
  if (row.status === 'paused') {
    return { tone: iterateNeeds(row) ? 'attn' : 'idle', text: tr('iter.pausedWhy', { why: pauseText(row) }) };
  }
  if (row.status === 'draft') return draftState(row, now);
  const waits = waitText(row, now);
  if (waits) return { tone: row.wait?.why === 'stopped' ? 'attn' : 'wait', text: waits };
  if (several(row)) return { tone: 'run', text: tr('iter.several', { count: row.lines.length }) };
  const redo = row.phase === 'work' && (row.item?.sentBack ?? 0) > 0;
  return { tone: row.phase === 'rest' ? 'wait' : 'run', text: tr(redo ? 'iter.step.redo' : STEPS[row.phase]) };
}

const DONE = {
  waiting: { tone: 'wait', text: 'iter.state.waiting' },
  accepted: { tone: 'run', text: 'iter.state.accepted' },
  blocked: { tone: 'attn', text: 'iter.state.blocked' },
  rework: { tone: 'wait', text: 'iter.state.rework' },
  over: { tone: 'idle', text: 'iter.state.over' },
} as const satisfies Record<NonNullable<IterateMark['state']>, { tone: IterateTone; text: MessageKey }>;

/** Where the job of a topic stands, or in the main topic the iteration. */
export function iterateStateHere({ row, done }: IterateHere, now: number): { tone: IterateTone; text: string } {
  return done ? { tone: DONE[done.state].tone, text: trOn(row.project.branch, DONE[done.state].text) } : iterateState(row, now);
}

/** What came of a job, or of a round without one. */
export function iterateOutcome(outcome: Outcome, branch: string | undefined): string {
  return trOn(branch, `iter.out.${outcome}`);
}

const KIND_OUTCOME_LABEL: Readonly<Record<RecordKind, { key: MessageKey; onBranch?: true }>> = {
  undelivered_blocked: { key: 'iter.out.undeliveredBlocked' },
  unverified_blocked: { key: 'iter.out.unverifiedBlocked' },
  bypassed_undelivered: { key: 'iter.out.bypassedUndelivered' },
  bypassed_unverified: { key: 'iter.out.bypassedUnverified' },
  legacy_unverified: { key: 'iter.out.legacyUnverified' },
  rejected_unchecked: { key: 'iterate.check.rejected' },
  delivered_waiting: { key: 'iter.out.waiting', onBranch: true },
  verified_waiting: { key: 'iter.out.waiting', onBranch: true },
  delivered_landed: { key: 'iter.out.landed', onBranch: true },
  verified_landed: { key: 'iter.out.landed', onBranch: true },
  refused: { key: 'iter.out.refused', onBranch: true },
  rejected: { key: 'iter.out.rejected', onBranch: true },
  empty: { key: 'iter.out.empty', onBranch: true },
  skipped: { key: 'iter.out.skipped', onBranch: true },
  conflict: { key: 'iter.out.conflict', onBranch: true },
  trouble: { key: 'iter.out.trouble', onBranch: true },
  unneeded: { key: 'iter.out.unneeded', onBranch: true },
  declined: { key: 'iter.out.declined', onBranch: true },
  picked: { key: 'iter.out.picked', onBranch: true },
  none: { key: 'iter.out.none', onBranch: true },
};

/** The same of a record: where nobody checked it, it cannot have failed that. */
export function iterateCameTo(rec: OutcomeSubject, branch: string | undefined): string {
  const entry = KIND_OUTCOME_LABEL[interpretRecord(rec).kind];
  return entry.onBranch ? trOn(branch, entry.key) : tr(entry.key);
}

export function iterateJob(row: IteratePanelRow): string {
  return row.item && !several(row) ? tr('iter.job', { n: row.item.n }) : '';
}

export function iterateWaiting(row: IteratePanelRow): string {
  return row.waiting > 0 ? trOn(row.project.branch, 'iter.waiting', { count: row.waiting }) : '';
}

/** One line for a row of a list: the job, where it stands, and how many wait to be taken. */
export function iterateLine(row: IteratePanelRow, now: number): string {
  return [iterateJob(row), iterateState(row, now).text, iterateWaiting(row)].filter(Boolean).join(' · ');
}
