import type { ActorRef, Summary, TaskRow, Verdict } from './api.js';
import { word, type T } from './i18n.js';

export type Group = 'needs' | 'working' | 'queued' | 'done';
export const GROUPS: readonly Group[] = ['needs', 'working', 'queued', 'done'];

const ACTIVE_RUN = new Set(['preparing', 'opening', 'sending', 'working', 'collecting']);
const FINISHED = new Set(['done', 'skipped', 'cancelled']);

export const isActiveRun = (row: TaskRow): boolean => !!row.runState && ACTIVE_RUN.has(row.runState);
export const isFinished = (row: TaskRow): boolean => FINISHED.has(row.phase);
export const needsPerson = (row: TaskRow): boolean => !isFinished(row) && (!row.approved || !!row.waitReason);

export function groupOf(row: TaskRow): Group {
  if (isFinished(row)) return 'done';
  if (needsPerson(row)) return 'needs';
  if (isActiveRun(row) || row.phase !== 'work') return 'working';
  return 'queued';
}

export function grouped(rows: readonly TaskRow[]): Record<Group, TaskRow[]> {
  const out: Record<Group, TaskRow[]> = { needs: [], working: [], queued: [], done: [] };
  for (const row of rows) out[groupOf(row)].push(row);
  return out;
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
export function standing(row: TaskRow, t: T, byId: ReadonlyMap<string, TaskRow>): string {
  if (!row.approved && !isFinished(row)) return t('notApproved');
  if (row.waitReason) return word(t, 'wait', row.waitReason);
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

/** The actions a row offers: the plugin says which. */
export const actionsOf = (row: TaskRow): readonly string[] => row.actions ?? [];

export const short = (oid?: string): string => (oid ? oid.slice(0, 8) : '');

