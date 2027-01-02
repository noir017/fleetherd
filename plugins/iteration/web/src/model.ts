import type { ActorRef, Summary, TaskRow, Verdict } from './api.js';
import { isCoded, word, type T } from './i18n.js';

export function isLimitCompleted(s: Summary): boolean {
  if (s.state !== 'completed') return false;
  const code = isCoded(s.reason) ? s.reason.code : '';
  return code === 'limit_deadline' || code === 'limit_max_tasks' || s.limits?.blockedBy === 'deadline' || s.limits?.blockedBy === 'max_tasks';
}

export type Group = 'needs' | 'working' | 'queued' | 'done';
export const GROUPS: readonly Group[] = ['needs', 'working', 'queued', 'done'];

const ACTIVE_RUN = new Set(['preparing', 'opening', 'sending', 'working', 'collecting']);
const FINISHED = new Set(['done', 'skipped', 'cancelled']);
/** Waits that clear by themselves: shown with what they wait for, never counted as the person's. */
const AUTO_WAIT = new Set(['quota', 'window', 'budget', 'waiting_agent', 'agent_unavailable', 'agents_unavailable', 'dependency', 'paused']);
const AGENT_WAIT = new Set(['quota', 'agents_unavailable']);
export const isAgentWait = (reason: string | undefined): boolean => !!reason && AGENT_WAIT.has(reason);

export const isActiveRun = (row: TaskRow): boolean => !!row.runState && ACTIVE_RUN.has(row.runState);
export const isFinished = (row: TaskRow): boolean => FINISHED.has(row.phase);
export const needsPerson = (row: TaskRow): boolean =>
  !isFinished(row) && !row.managerHandling && (!row.approved || (!!row.waitReason && !AUTO_WAIT.has(row.waitReason)));

export function groupOf(row: TaskRow): Group {
  if (isFinished(row)) return 'done';
  if (needsPerson(row)) return 'needs';
  if (row.managerHandling || isActiveRun(row) || row.phase !== 'work') return 'working';
  return 'queued';
}

export function grouped(rows: readonly TaskRow[]): Record<Group, TaskRow[]> {
  const out: Record<Group, TaskRow[]> = { needs: [], working: [], queued: [], done: [] };
  for (const row of rows) out[groupOf(row)].push(row);
  return out;
}

export type ListGroup = 'active' | 'paused' | 'completed' | 'terminated';
export const LIST_GROUPS: readonly ListGroup[] = ['active', 'paused', 'completed', 'terminated'];

/** Which heading of the list an iteration stands under; a state this page does not know stays on top. */
export function listGroupOf(s: Pick<Summary, 'state'>): ListGroup {
  return s.state === 'paused' || s.state === 'completed' || s.state === 'terminated' ? s.state : 'active';
}

/** The person's count for an iteration: the plugin's own when it gives one. */
export function needsCount(s: Summary): number {
  return s.needs ?? s.counts.waiting;
}

export function matches(row: TaskRow, q: string): boolean {
  const needle = q.trim().toLowerCase();
  if (!needle) return true;
  return [row.id, row.title, row.agent ?? ''].some((s) => s.toLowerCase().includes(needle));
}

export function clock(ms: number, locale: string): string {
  const d = new Date(ms);
  const sameDay = new Date().toDateString() === d.toDateString();
  return d.toLocaleString(locale, sameDay ? { hour: '2-digit', minute: '2-digit' } : { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/** Unfinished tasks this one waits for, by id. */
export function blockers(row: TaskRow, byId: ReadonlyMap<string, TaskRow>): string[] {
  return (row.needs ?? []).filter((id) => {
    const parent = byId.get(id);
    return !parent || parent.phase !== 'done';
  });
}

/** Where a task stands, in one short phrase. */
export function standing(row: TaskRow, t: T, byId: ReadonlyMap<string, TaskRow>, locale: string): string {
  if (isFinished(row)) return word(t, 'phase', row.phase);
  if (!row.approved) return t('notApproved');
  if (row.managerHandling) return t('managerHandling');
  if (row.waitReason) {
    const until = row.waitUntil
      ? ` · ${t('until', { time: clock(row.waitUntil, locale) })}`
      : isAgentWait(row.waitReason)
        ? ` · ${t('untilUnknown')}`
        : '';
    return word(t, 'wait', row.waitReason) + until;
  }
  if (row.phase === 'work' && row.delivery?.kind === 'conflict') {
    return isActiveRun(row) ? t('resolvingConflict') : t('conflictQueued');
  }
  if (row.phase === 'work' && row.delivery?.kind === 'check_failed') {
    return isActiveRun(row) ? t('fixingCheck') : t('checkQueued');
  }
  if (isActiveRun(row) && row.phase === 'work') return word(t, 'run', row.runState ?? 'working');
  if (row.phase === 'work') {
    const wait = blockers(row, byId);
    return wait.length ? t('waitingFor', { ids: wait.join(', ') }) : t('queued');
  }
  if (row.phase === 'review' && !isActiveRun(row)) return t('reviewWaiting');
  return word(t, 'phase', row.phase);
}

export function who(by: ActorRef | undefined, self: boolean | undefined, t: T): string {
  if (self) return t('by.self');
  if (!by) return '';
  if (by.kind === 'agent') return by.agent ? `${t('by.agent')} ${by.agent}` : t('by.agent');
  return word(t, 'by', by.kind);
}

export function verdictLabel(v: Verdict, t: T): string {
  return `${word(t, 'verdict', v.decision)} · ${who(v.by, v.self, t)}${v.askPerson ? ` · ${t('askPerson')}` : ''}`;
}

/** What the review chip says, or nothing when the task has no review to speak of. */
export function reviewChip(row: TaskRow, t: T): { label: string; tone: 'ok' | 'err' | 'neutral' } | undefined {
  if (row.review) return { label: verdictLabel(row.review, t), tone: row.review.decision === 'pass' ? 'ok' : 'err' };
  if (row.phase === 'review') return { label: isActiveRun(row) ? t('reviewing') : t('reviewWaiting'), tone: 'neutral' };
  return undefined;
}

/**
 * The actions a row offers. The plugin says which; a plugin that does not say yet gets only what the page can
 * already do safely: a person's verdict on the current output.
 */
export function actionsOf(row: TaskRow): readonly string[] {
  if (row.actions) return row.actions;
  if (row.outputRev && (row.phase === 'review' || row.phase === 'accept') && !row.review) return ['verify'];
  return [];
}

export const short = (oid?: string): string => (oid ? oid.slice(0, 8) : '');

/** The tasks in the order the person sees them, after a move: what `move` sends as `before`. */
export function moveTarget(order: readonly string[], id: string, where: 'top' | 'up' | 'down' | 'bottom'): { before?: string } | undefined {
  const i = order.indexOf(id);
  if (i < 0) return undefined;
  const rest = order.filter((x) => x !== id);
  let at: number;
  if (where === 'top') at = 0;
  else if (where === 'bottom') at = rest.length;
  else if (where === 'up') at = Math.max(0, i - 1);
  else at = Math.min(rest.length, i + 1);
  if (at === i) return undefined;
  const before = rest[at];
  return before === undefined ? {} : { before };
}
