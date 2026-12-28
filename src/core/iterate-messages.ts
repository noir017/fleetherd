import { fenced } from './code-fence.js';
import type { Locale } from './i18n/index.js';
import { tIterate, tIterateOn, type IterateMessageKey } from './i18n/iterate.js';
import {
  askedOf,
  inPlace,
  ITERATE,
  jobOf,
  knownPage,
  turnOf,
  waitingItems,
  type Desk,
  type IterateItem,
  type IterateRecord,
  type IterateWord,
  type Iteration,
  type MainDesk,
  type TurnKind,
} from './iterate.js';
import { needsCheck, unchecked } from './iterate-check.js';
import { withoutNotes } from './iterate-hand-in.js';
import { interpretRecord, outcomeMessageKey } from './iterate-outcome.js';
import { clip, spanText, stepsText, withMore, type AfterResult, type AskedJob, type JobStep } from './iterate-record.js';
import type { Say } from './iterate-reduce.js';
import { noteOf } from './iterate-tally.js';
import { joined, oneLine, section } from './iterate-text.js';
import { jobUsageText } from './iterate-usage.js';
import { added, aloneText, checkHere, checkMessage, placesText, workMessage } from './iterate-work.js';
import { formatDay, formatInZone, zonedToEpoch } from './schedule.js';

/**
 * What the loop says: the messages its agents are sent, but for whoever picks (iterate-pick.ts), the records as
 * text, and the results card. The words themselves are in i18n/iterate.ts.
 */

export interface MessageContext {
  /** The gateway's own copy: the main agent reads it, merges and the project's checks run in it. */
  mainDir: string;
  checkDir: string;
  evidenceDir: string;
  /** The worker's branch for this job. */
  itemBranch: string;
  /** Files at the project's root that hold its rules. */
  rules: readonly string[];
  /** `git log --oneline` and `git diff --stat` from `base` to the commit under check. */
  change?: string;
  locale: Locale;
}

type Say1 = (key: IterateMessageKey, params?: Record<string, string | number>) => string;

/** The whole text an agent is handed for a `send` step. */
export function messageFor(it: Iteration, step: { role: Exclude<Desk, 'pick'>; n?: number; kind: TurnKind }, ctx: MessageContext): string {
  const t: Say1 = (key, params) =>
    tIterateOn(ctx.locale, it.project.branch, key, {
      max: ITERATE.pageChars,
      mainDir: ctx.mainDir,
      evidenceDir: ctx.evidenceDir,
      ...params,
    });
  if (step.role === 'worker') return workerMessage(it, step, ctx, t);
  if (step.role === 'reviewer') return reviewerMessage(it, step, ctx, t);
  return mainMessage(it, step.kind, t);
}

/** While the direction is drafted. Once it has started it is sent nothing: what goes before the person's words is `chatMessage`'s. */
function mainMessage(it: Iteration, kind: TurnKind, t: Say1): string {
  const note = turnOf(it, 'main')?.note ?? '';
  switch (kind) {
    case 'draft':
      return joined([
        t('main.draft', { max: ITERATE.directionChars, pageMax: ITERATE.pageChars }),
        it.words.length ? t('main.draftSaid', { words: wordLines(it, t) }) : '',
        it.page?.text.trim() ? pageSection(it, t) : '',
      ]);
    case 'page':
      return joined([note, rewrite(it, t)]);
    case 'nudge':
      return joined([t('refuse.draft'), note, unseenPage(it, 'main', t)]);
    default:
      throw new Error(`the main agent is sent no ${kind}`);
  }
}

/** How the page is written, and what is new on it: without that, writing it would be refused first. */
function rewrite(it: Iteration, t: Say1): string {
  return joined([t('main.pageHow'), unseenPage(it, 'main', t)]);
}

/** The page as it is now, when that is not how the agent at this desk last saw it. */
export function unseenPage(it: Iteration, desk: MainDesk, t: Say1): string {
  return it.page && it.page.text !== knownPage(it, desk) ? changedPage(it.page.text, t) : '';
}

function changedPage(text: string, t: Say1): string {
  return `${t('main.pageChanged')}\n\n${text.trim() || t('main.pageEmpty')}`;
}

/** The answer to a page that would have replaced what the main agent has not seen. */
export function staleText(now: string, locale: Locale): string {
  const t: Say1 = (key, params) => tIterate(locale, key, params);
  return `${t('refuse.page.stale')}\n\n${changedPage(now, t)}`;
}

function pageSection(it: Iteration, t: Say1): string {
  const page = it.page?.text.trim() ?? '';
  return section(t('main.page'), page.length > ITERATE.pageChars ? `${page.slice(0, ITERATE.pageChars)}\n${t('main.pageCut')}` : page || t('main.pageEmpty'));
}

function workerMessage(it: Iteration, { n, kind }: { n?: number; kind: TurnKind }, ctx: MessageContext, t: Say1): string {
  const item = jobOf(it, n);
  if (!item) throw new Error('no job to hand out');

  const { branch } = it.project;
  const alone = !needsCheck(it.settings, item);
  const { only } = it.settings;
  const job = askedOf(item);
  const task = workMessage({ job, added: sentOf(item), files: ctx.rules, rules: it.settings.rules?.work, only, alone, itemBranch: ctx.itemBranch, branch, locale: ctx.locale });
  const here = inPlace(it);
  if (kind === 'nudge') return joined([nudgeText(it, item, ctx, t), alone && !here ? t('work.again') : '']);
  if (kind !== 'redo' && kind !== 'outside' && kind !== 'conflict' && kind !== 'broken' && kind !== 'back') return task;
  const note = workNote(it, item);
  const over = overText(kind, item, { note, only: placesText(only ?? []) }, t);
  // Taken back off the shelf: a clean conversation, which has not seen the job.
  if (item.rework && kind !== 'redo' && kind !== 'outside' && !here) return joined([task, '---', over]);
  return joined([over, alone && !here ? aloneText(job.verify, ctx.locale) : '']);
}

/** Why it has the job back. */
function overText(kind: 'redo' | 'outside' | 'conflict' | 'broken' | 'back', item: IterateItem, { note, only }: { note: string; only: string }, t: Say1): string {
  if (kind === 'redo') return t('worker.redo', { note: withoutNotes(note) });
  if (kind === 'outside') return t('worker.outside', { note, only, base: item.base ?? '' });
  return t(kind === 'broken' && unchecked(item) ? 'work.broken' : `worker.${kind}`, { note });
}

const workNote = (it: Iteration, item: IterateItem): string => turnOf(it, 'worker')?.note ?? item.note ?? '';

function nudgeText(it: Iteration, item: IterateItem, ctx: MessageContext, t: Say1): string {
  const nudge = turnOf(it, 'worker')?.nudge;
  return nudge === 'dirty' || nudge === 'broke' ? t(`worker.${nudge}`, { note: workNote(it, item) }) : t('work.commit');
}

const sentOf = (item: IterateItem): string[] | undefined => item.added?.slice(-ITERATE.records).map((text) => clip(text, ITERATE.wordChars));

function checkInPlace(it: Iteration, item: IterateItem, handIn: string, t: Say1): string {
  return checkHere({ job: askedOf(item), added: sentOf(item), direction: it.direction.text, rules: it.settings.rules?.check, said: item.handed?.text, previous: item.redo && withoutNotes(item.redo), handIn }, t);
}

function reviewerMessage(it: Iteration, { n, kind }: { n?: number; kind: TurnKind }, ctx: MessageContext, t: Say1): string {
  const item = jobOf(it, n);
  if (!item?.commit) throw new Error('no commit to check');
  const { what, evidence, done, verify } = askedOf(item);
  const handIn = t('reviewer.handIn');
  if (kind === 'nudge') {
    const turn = turnOf(it, 'reviewer', item.n);
    return joined([turn?.nudge === 'evidence' ? t('reviewer.evidence') : t('reviewer.verdict'), turn?.note ?? '', handIn]);
  }
  if (inPlace(it)) return checkInPlace(it, item, handIn, t);
  const body = t('reviewer.body', {
    task: joined([section(t('worker.what'), what, 2), section(t('worker.evidence'), evidence, 2), section(t('worker.done'), done, 2), added(sentOf(item), t, 2)]),
    direction: it.direction.text || t('main.directionEmpty'),
    change: joined([`${item.base ?? ''}..${item.commit}`, ctx.change ?? '']),
    verify,
    rules: ctx.rules.join(', ') || t('reviewer.noRules'),
    checkDir: ctx.checkDir,
    base: item.base ?? '',
    // Named after the iteration and the job: a browser command shared by the machine keeps sessions by name.
    session: `it-${it.id}-${item.n}`,
    previous: item.redo ? t('reviewer.previous', { note: withoutNotes(item.redo) }) : '',
  });
  return checkMessage(joined([body, handIn]), { rules: it.settings.rules?.check, only: it.settings.only, locale: ctx.locale });
}

/** The line over a message in its topic; the agent does not get it. */
export function headerFor(it: Iteration, step: { role: Desk; n?: number; kind: TurnKind }, locale: Locale): string {
  const { role, n, kind } = step;
  if (role === 'worker' || role === 'reviewer') return tIterate(locale, role === 'worker' ? 'header.work' : 'header.check', { n: jobOf(it, n)?.n ?? '' });
  if (role === 'pick' && kind !== 'nudge') return tIterate(locale, 'header.pick', { n: it.round.n });
  return tIterate(locale, kind === 'draft' || kind === 'nudge' ? `header.${kind}` : 'header.page');
}

export function sayText(it: Iteration, say: Say, locale: Locale): string {
  if (say.kind === 'ask') {
    return tIterate(locale, say.ask.direction !== undefined ? 'say.direction' : it.status === 'draft' ? 'say.draft' : 'say.ask', {
      question: joined([say.ask.question, say.ask.options.map((o) => `- ${o}`).join('\n')]),
    });
  }
  if (say.kind === 'draftFailed' || say.kind === 'afterFailed') return tIterate(locale, `say.${say.kind}`, { note: say.note });
  if (say.kind === 'held') return tIterate(locale, say.note === undefined ? 'say.held' : 'say.heldStuck', { n: say.n, title: say.title, note: say.note ?? '' });
  const why = tIterateOn(locale, it.project.branch, `pause.${say.why}`, { count: say.count ?? 0 });
  return tIterate(locale, 'say.paused', { why, note: say.note ? `\n\n${say.note}` : '' });
}

/** `#12` for a job, `r3` for a round that found none. */
const nameOf = (r: IterateRecord): string => (r.key.startsWith('r') ? r.key : `#${r.key}`);

/**
 * What a scheduled task sent is nobody's word but data, a log or a page that was fetched, and is said to be that
 * wherever an agent reads it. All of it stands in a block nothing in it closes, and a part on one line, in quotes that
 * nothing in it ends.
 */
export const sentWhole = (words: string, t: Say1): string => `${t('jobs.sent')}\n${fenced(words)}`;
export const sentPart = (words: string, max: number, t: Say1): string => t('jobs.quote', { text: oneLine(words, max).replace(/["「」]/g, "'") });

/** One that was never written out goes by the name of its task, and so will the next: of which one this was, how it begins. */
export function recordTitle({ title, task, words, asked }: IterateRecord, t: Say1): string {
  return task === undefined || !words || asked ? title : t('record.sent', { title, id: task, quote: sentPart(words, 120, t) });
}

/** One record as the main agent's opening and `iterate records` show it. */
export function recordLine(r: IterateRecord, t: Say1, name = r.key.startsWith('r') ? '' : `#${r.key} `): string {
  const note = r.note && oneLine(r.note, 200) !== r.title ? `: ${oneLine(r.note, 200)}` : '';
  return `- ${name}${recordTitle(r, t)} (${t(outcomeMessageKey(r))})${note}`;
}

/** `iterate records`: one line each, newest first; the older ones only with `all`. `id` is what the command was given. */
export function recordsText(records: readonly IterateRecord[], o: { branch: string | undefined; locale: Locale; all?: boolean; id?: string }): string {
  const t: Say1 = (key, params) => tIterateOn(o.locale, o.branch, key, params);
  const newest = [...records].reverse();
  const listed = o.all ? newest : newest.slice(0, ITERATE.recordsListed);
  const left = newest.length - listed.length;
  const more = left ? t('records.more', { count: left, id: o.id ? ` ${o.id}` : '' }) : '';
  return listed.length ? joined([listed.map((r) => recordLine(r, t, `${nameOf(r)} `)).join('\n'), more]) : t('main.recordsEmpty');
}

/** `iterate records 12`: everything there is about one. */
export function recordText(r: IterateRecord, o: { branch: string | undefined; locale: Locale; tz: string; evidenceDir: string; reason?: string }): string {
  const t: Say1 = (key, params) => tIterateOn(o.locale, o.branch, key, params);
  const interp = interpretRecord(r);
  const { reason, from } = reasonOf(r, o.reason);
  const facts = [
    t('record.outcome', { outcome: t(outcomeMessageKey(r)) }),
    interp.kind === 'delivered_waiting' || interp.kind === 'delivered_landed' ? t('record.unchecked') : '',
    t('record.at', { at: `${formatInZone(r.at, o.tz)} (${o.tz})` }),
    r.commit ? t('record.commit', { commit: r.commit }) : '',
    r.landed ? t('record.landed', { commit: r.landed }) : '',
    r.key.startsWith('r') ? '' : t('record.sentBack', { count: r.sentBack ?? 0 }),
    jobUsageText(r, o.locale, r.key.startsWith('r')),
    r.evidence?.length ? `${t('record.evidence', { dir: o.evidenceDir })}\n${r.evidence.map((e) => `- ${e.file} (${e.size} B)`).join('\n')}` : '',
  ];
  return joined([
    `${nameOf(r)} ${r.title}`,
    facts.filter(Boolean).join('\n'),
    r.words ? section(t('jobs.words'), r.task === undefined ? r.words : sentWhole(r.words, t)) : '',
    r.asked ? askedText(r.asked, t) : '',
    stepsText(r.steps ?? [], { ...o, but: from }),
    r.after ? afterText(r.after, o.tz, t) : '',
    reason ? `${t('record.reason')}\n${withMore(reason, r.noteMore, t)}` : '',
  ]);
}

/** What came of the person's command after the job was in. */
function afterText({ ok, note, ...times }: AfterResult, tz: string, t: Say1): string {
  return [t(ok ? 'record.after' : 'record.afterFailed', { time: spanText(times, tz, t) }), ...(note ? [note] : [])].join('\n');
}

/**
 * Why a job is where it is, for the end of its record, and the step whose words these are: the last check
 * of one that passed it. Nothing where the last step went wrong for that very reason, which stands there.
 */
function reasonOf(r: IterateRecord, given = ''): { reason: string; from?: JobStep } {
  if (r.note !== undefined) return { reason: noteOf(r) };
  const last = r.steps?.filter((s) => s.why).at(-1);
  const passed = interpretRecord(r).countsAsVerifiedPassed;
  return passed && last?.why && !last.bad ? { reason: last.why, from: last } : { reason: given };
}

export function askedText(asked: AskedJob, t: Say1): string {
  return joined([
    `# ${t('record.asked')}\n${section(t('worker.what'), asked.what, 2)}`,
    section(t('worker.evidence'), asked.evidence, 2),
    section(t('worker.done'), asked.done, 2),
    section(t('record.verify'), asked.verify, 2),
    withMore(added(asked.added, t, 2), asked.addedMore, t),
  ]);
}

/** Newest last, as many of the newest as fit. */
export function wordLines(it: Pick<Iteration, 'words'>, t: Say1): string {
  const out: string[] = [];
  let left: number = ITERATE.wordsChars;
  for (const w of [...it.words].reverse()) {
    const line = `- ${wordLine(w, t).replace(/\n/g, '\n  ')}`;
    if (line.length > left) break;
    left -= line.length;
    out.unshift(line);
  }
  return out.join('\n');
}

function wordLine(w: IterateWord, t: Say1): string {
  if (w.role && w.about?.kind === 'item') return t('word.ofJob', { n: w.about.n, where: t(`word.where.${w.role}`), text: w.text });
  if (w.role) return t('word.inTopic', { where: t(`word.where.${w.role}`), text: w.text });
  switch (w.about?.kind) {
    case 'ask':
      return t('word.answer', { about: oneLine(w.about.question, 200), text: w.text });
    case 'item':
      return t('word.refused', { about: w.about.n, text: w.text });
    case 'agreed':
    case 'declined':
      return t(`word.${w.about.kind}`);
    default:
      return w.text;
  }
}

// ───────────────────────────── the results card ─────────────────────────────

/** The day whose card is due, or undefined. One a day, at the hour set, late if the gateway was down. */
export function cardDue(it: Iteration, now: number, tz: string): string | undefined {
  if (it.status === 'draft' || it.status === 'ended') return undefined;
  const day = formatDay(now, tz);
  if (it.card?.day === day) return undefined;
  const [y = 0, m = 0, d = 0] = day.split('-').map(Number);
  const [h = 0, mi = 0] = it.settings.cardAt.split(':').map(Number);
  return now >= zonedToEpoch(y, m, d, h, mi, 0, tz) ? day : undefined;
}

/** The card's text, or undefined on a day with nothing to say. */
export function cardText(it: Iteration, day: string, locale: Locale): string | undefined {
  const since = it.card?.at ?? it.createdAt;
  const list = (key: IterateMessageKey, lines: string[]): string =>
    lines.length ? `${tIterateOn(locale, it.project.branch, key, { count: lines.length })}\n${lines.join('\n')}` : '';
  const alone = (is = false): string => (is ? tIterate(locale, 'card.unchecked') : '');
  const withNote = (note: string | undefined): string => (note ? `: ${oneLine(note, 200)}` : '');
  const waiting = waitingItems(it);
  const blocked = waiting.filter((i) => i.shelf === 'blocked');
  const ready = waiting.filter((i) => i.shelf !== 'blocked');
  const recent = it.recent.filter((r) => r.at > since);
  const landed = recent.filter((r) => {
    const interp = interpretRecord(r);
    return interp.countsAsDelivered && !interp.isPendingAccept;
  });
  const bypassed = recent.filter((r) => interpretRecord(r).isManualBypass);
  const legacy = recent.filter((r) => interpretRecord(r).isLegacyUnverified);
  const body = joined([
    list('card.blocked', blocked.map((i) => `- #${i.n} ${i.title}${withNote(i.note)}`)),
    list('card.waiting', ready.map((i) => `- #${i.n} ${i.title}${alone(unchecked(i))}`)),
    list('card.landed', landed.map((r) => `- #${r.key} ${r.title}${alone(interpretRecord(r).kind === 'delivered_landed')}`)),
    list('card.bypassed', bypassed.map((r) => `- #${r.key} ${r.title}${withNote(r.note)}`)),
    list('card.legacy', legacy.map((r) => `- #${r.key} ${r.title}`)),
    list('card.asks', it.asks.map((a) => `- ${oneLine(a.question, 200)}`)),
  ]);
  return body ? joined([tIterate(locale, 'card.title', { day }), body]) : undefined;
}
