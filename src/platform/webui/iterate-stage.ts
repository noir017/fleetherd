import { ITERATE } from '../../core/iterate.js';
import type { Locale } from '../../core/i18n/index.js';
import { tIterate, tIterateOn } from '../../core/i18n/iterate.js';
import { failureLine, LINE_MAX } from '../../core/topic-stage.js';
import type { TopicStage } from '../../types.js';
import type { IterateMark, IteratePanelRow } from '../workbench.js';

/** The newest thing an iteration waits for the person with, or undefined: a question, a pause that is not their own, or a job that holds up all others. */
function newest(row: IteratePanelRow | undefined): { at: number; ask?: string; pause?: IteratePanelRow['pause']; held?: IteratePanelRow['held'] } | undefined {
  const pause = row?.status === 'paused' && row.pause?.why !== 'person' ? row.pause : undefined;
  const ask = row?.asks.reduce<IteratePanelRow['asks'][number] | undefined>((a, b) => (a && a.at >= b.at ? a : b), undefined);
  if (pause && (!ask || pause.at >= ask.at)) return { at: pause.at, pause };
  const held = row?.held;
  if (held && (!ask || held.at >= ask.at)) return { at: held.at, held };
  return ask ? { at: ask.at, ask: ask.question } : undefined;
}

/** When that came up: a later one is news even while an earlier one still waits. */
export function iterateNewsAt(mark: IterateMark | undefined): number {
  return newest(mark?.row)?.at ?? 0;
}

/**
 * Where an iteration's topic stands. Its agents finish a turn every few minutes with nobody meant to
 * read it, so what waits for a person there is a question, a pause, and what the main agent answered
 * them until they looked, and in place the job that holds up all others. All but what it answered are pushed (`worthNotifying`).
 */
export function iterateStanding(
  mark: IterateMark,
  own: { stage: TopicStage; seenAt?: number },
  locale: Locale
): { stage: TopicStage; line?: string } {
  const due = newest(mark.row);
  if (due) return { stage: 'answer', line: due.held ? heldLine(due.held, locale) : (due.ask ?? pausedLine(mark.row!, due.pause!, locale)) };
  const { stage } = own;
  if (stage !== 'review' && stage !== 'failed' && stage !== 'decide' && stage !== 'idle') return { stage };
  const said = mark.row?.answered;
  if (!said || said.at <= (own.seenAt ?? 0)) return { stage: 'idle' };
  return { stage: said.failed ? 'failed' : 'review', ...(said.line ? { line: said.line } : {}) };
}

/** Which job it is, and why it got no further. */
function heldLine({ n, title, note }: NonNullable<IteratePanelRow['held']>, locale: Locale): string {
  const [head = ''] = tIterate(locale, note === undefined ? 'say.held' : 'say.heldStuck', { n, title, note: '' }).split('\n');
  return `${head.replace(/\*\*/g, '')}${note ? ` · ${failureLine(note)}` : ''}`;
}

function pausedLine(row: IteratePanelRow, pause: NonNullable<IteratePanelRow['pause']>, locale: Locale): string {
  const count = pause.why === 'shelf' ? row.waiting : pause.why === 'fruitless' ? ITERATE.fruitlessMs.length + 1 : ITERATE.troubles;
  const why = tIterateOn(locale, row.project.branch, `pause.${pause.why}`, { count });
  return tIterate(locale, 'say.paused', { why, note: pause.note ? ` ${pause.why === 'after' ? commandLine(pause.note) : pause.note}` : '' }).replace(/\*\*/g, '');
}

/** How a command ended, and the end of what it printed: what it began with says nothing about why. */
function commandLine(note: string): string {
  const [how = '', ...printed] = note.split('\n').map((l) => l.trim()).filter(Boolean);
  const last = printed.at(-1);
  if (last === undefined) return failureLine(how);
  const head = failureLine(how, LINE_MAX / 2);
  const room = LINE_MAX - head.length - 2;
  return `${head}: ${last.length > room ? `…${last.slice(1 - room)}` : last}`;
}
