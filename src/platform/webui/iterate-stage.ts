import { ITERATE } from '../../core/iterate.js';
import type { Locale } from '../../core/i18n/index.js';
import { tIterate } from '../../core/i18n/iterate.js';
import type { TopicStage } from '../../types.js';
import type { IterateMark, IteratePanelRow } from '../workbench.js';

/** The newest thing an iteration waits for the person with, or undefined: a question, or a pause that is not their own. */
function newest(row: IteratePanelRow | undefined): { at: number; ask?: string; pause?: IteratePanelRow['pause'] } | undefined {
  const pause = row?.status === 'paused' && row.pause?.why !== 'person' ? row.pause : undefined;
  const ask = row?.asks.reduce<IteratePanelRow['asks'][number] | undefined>((a, b) => (a && a.at >= b.at ? a : b), undefined);
  if (pause && (!ask || pause.at >= ask.at)) return { at: pause.at, pause };
  return ask ? { at: ask.at, ask: ask.question } : undefined;
}

/** When that came up: a later one is news even while an earlier one still waits. */
export function iterateNewsAt(mark: IterateMark | undefined): number {
  return newest(mark?.row)?.at ?? 0;
}

/**
 * Where an iteration's topic stands. Its agents finish a turn every few minutes with nobody meant to
 * read it, so what a person hears of it is a question and a pause, and nothing else (`noticeOf`).
 */
export function iterateStanding(
  mark: IterateMark,
  stage: TopicStage,
  locale: Locale
): { stage: TopicStage; line?: string } {
  const due = newest(mark.row);
  if (due) return { stage: 'answer', line: due.ask ?? pausedLine(mark.row!, due.pause!, locale) };
  return { stage: stage === 'review' || stage === 'failed' || stage === 'decide' ? 'idle' : stage };
}

function pausedLine(row: IteratePanelRow, pause: NonNullable<IteratePanelRow['pause']>, locale: Locale): string {
  const count = pause.why === 'shelf' ? row.waiting : ITERATE.troubles;
  const why = tIterate(locale, `pause.${pause.why}`, { count, main: row.project.branch });
  return tIterate(locale, 'say.paused', { why, note: pause.note ? ` ${pause.note}` : '' }).replace(/\*\*/g, '');
}
