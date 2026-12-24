import { icon } from '../../../icons.js';
import { text } from '../../services/api.js';

// Cross-file contract: daemon/schedule-service.ts names a run's topic `⏰ <task> · <YYYY-MM-DD[ HH:MM[:SS]]>`
// (formatInZone / formatDay), and the conversation registry puts `[agent] ` in front of it. The topic a
// task's alerts go to is `⏰ <task> · <word>` (`schedule.alertTopic`, daemon/schedule-outbox.ts).
const CLOCK_LEAD = /^⏰️?\s*/;
const RUN_STAMP = /\s+·\s+(\d{4})-(\d{2})-(\d{2})(?:\s+(\d{2}):(\d{2})(?::\d{2})?)?$/;

/**
 * A title as markup, its leading ⏰ drawn as the page's clock icon: chat platforms get the emoji, this
 * page draws no emoji (a font glyph is tofu where the font lacks it). `clock` puts one in front anyway.
 */
export function clockTitleHtml(title: string, clock = false): string {
  const m = CLOCK_LEAD.exec(title);
  return m || clock ? `${icon('clock')} ${text(title.slice(m?.[0].length ?? 0))}` : text(title);
}

/** As clockTitleHtml, for a whole topic title: the clock may follow the `[agent] ` tag. */
export function topicTitleHtml(title: string): string {
  const tag = /^\[[^\]]+\]\s*/.exec(title);
  return tag ? text(tag[0]) + clockTitleHtml(title.slice(tag[0].length)) : clockTitleHtml(title);
}

export interface RunTitle {
  /** The task's name, without the clock and the run's time. */
  readonly name: string;
  /** `HH:MM` of the run, when the title carries one (a daily session's carries only the day). */
  readonly clock?: string;
  /** The last part of a title that carries no run's time: what the task's alert topic is called there. */
  readonly note?: string;
  readonly scheduled: boolean;
}

/**
 * A scheduled run's title, split for a list that already groups by day: the clock and the date say
 * nothing there. A title that is not a run's comes back whole, `scheduled: false`.
 */
export function runTitleParts(title: string): RunTitle {
  const lead = CLOCK_LEAD.exec(title);
  if (!lead) return { name: title, scheduled: false };
  const rest = title.slice(lead[0].length);
  const stamp = RUN_STAMP.exec(rest);
  if (!stamp) {
    const cut = rest.lastIndexOf(' · ');
    return { name: rest, scheduled: true, ...(cut > 0 ? { note: rest.slice(cut + 3) } : {}) };
  }
  const name = rest.slice(0, stamp.index);
  return stamp[4] !== undefined
    ? { name, clock: `${stamp[4]}:${stamp[5]}`, scheduled: true }
    : { name, scheduled: true };
}
