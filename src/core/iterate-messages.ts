import type { Locale } from './i18n/index.js';
import { tIterate, type IterateMessageKey } from './i18n/iterate.js';
import {
  askedOf,
  ITERATE,
  jobOf,
  knownPage,
  onlyUnshelved,
  ownPaths,
  shelfOf,
  turnOf,
  waitingItems,
  type IterateItem,
  type IterateRecord,
  type IterateWord,
  type Iteration,
  type NudgeWhy,
  type Role,
} from './iterate.js';
import type { MessageKind } from './iterate-due.js';
import { clip, stepsText, withMore, type AskedJob, type JobStep } from './iterate-record.js';
import type { Say } from './iterate-reduce.js';
import { noteOf } from './iterate-tally.js';
import { joined, oneLine, section } from './iterate-text.js';
import { jobUsageText } from './iterate-usage.js';
import { formatDay, formatInZone, zonedToEpoch } from './schedule.js';

/**
 * Everything the loop says: the messages its agents are sent, the records as text, and the results card.
 * The words themselves are in i18n/iterate.ts.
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
export function messageFor(it: Iteration, step: { role: Role; kind: MessageKind }, ctx: MessageContext): string {
  const t: Say1 = (key, params) =>
    tIterate(ctx.locale, key, {
      main: it.project.branch,
      max: ITERATE.pageChars,
      mainDir: ctx.mainDir,
      evidenceDir: ctx.evidenceDir,
      session: `it-${it.id}-main`,
      ...params,
    });
  if (step.role === 'worker') return workerMessage(it, step.kind, ctx, t);
  if (step.role === 'reviewer') return reviewerMessage(it, step.kind, ctx, t);
  return mainMessage(it, step.kind, t);
}

function mainMessage(it: Iteration, kind: MessageKind, t: Say1): string {
  switch (kind) {
    case 'draft':
      return joined([
        t('main.draft', { max: ITERATE.directionChars, pageMax: ITERATE.pageChars }),
        it.words.length ? t('main.draftSaid', { words: wordLines(it, t) }) : '',
        it.page?.text.trim() ? pageSection(it, t) : '',
      ]);
    case 'result':
      return joined([resultMessage(it, t), rewrite(it, t)]);
    case 'page': {
      const length = it.page?.text.length ?? 0;
      return joined([turnOf(it)?.note ?? (length > ITERATE.pageChars ? t('main.pageLong', { length }) : t('main.pageMissing')), rewrite(it, t)]);
    }
    case 'beforeClear':
      return joined([t('main.pageBeforeClear'), it.clear?.note ?? '', rewrite(it, t)]);
    case 'nudge':
      return nudgeMessage(it, t);
    default:
      return openingMessage(it, kind === 'busy', t);
  }
}

function nudgeMessage(it: Iteration, t: Say1): string {
  const drafts = it.status === 'draft';
  const what = drafts ? '' : section(t('main.handInTitle'), t('main.handIn'));
  return joined([t(drafts ? 'refuse.draft' : 'main.nudge'), turnOf(it)?.note ?? '', what, unseenPage(it, t)]);
}

/** How the page is written, and what is new on it: without that, writing it would be refused first. */
function rewrite(it: Iteration, t: Say1): string {
  return joined([t('main.pageHow'), unseenPage(it, t)]);
}

function unseenPage(it: Iteration, t: Say1): string {
  return it.page && it.page.text !== knownPage(it) ? changedPage(it.page.text, t) : '';
}

function changedPage(text: string, t: Say1): string {
  return `${t('main.pageChanged')}\n\n${text.trim() || t('main.pageEmpty')}`;
}

/** The answer to a page that would have replaced what the main agent has not seen. */
export function staleText(now: string, locale: Locale): string {
  const t: Say1 = (key, params) => tIterate(locale, key, params);
  return `${t('refuse.page.stale')}\n\n${changedPage(now, t)}`;
}

/** The page as a message of this kind shows it to the main agent; undefined when it shows none, or only a part. */
export function shownPage(it: Iteration, kind: MessageKind): string | undefined {
  const text = it.page?.text ?? '';
  if (kind === 'opening' || kind === 'busy' || kind === 'draft') return text.trim().length > ITERATE.pageChars ? undefined : text;
  return text;
}

function pageSection(it: Iteration, t: Say1): string {
  const page = it.page?.text.trim() ?? '';
  return section(t('main.page'), page.length > ITERATE.pageChars ? `${page.slice(0, ITERATE.pageChars)}\n${t('main.pageCut')}` : page || t('main.pageEmpty'));
}

function shelfFullSection(it: Iteration, t: Say1): string {
  const count = waitingItems(it).length;
  const paths = ownPaths(it).map((p) => `\`${p}\``).join(', ');
  return paths
    ? section(t('main.shelfFullPathsTitle'), t('main.shelfFullPaths', { count, paths }))
    : section(t('main.shelfFullTitle'), t('main.shelfFull', { count }));
}

function openingMessage(it: Iteration, busy: boolean, t: Say1): string {
  const shelf = shelfOf(it).map((i) => `- #${i.n} ${i.title}${i.note ? ` (${oneLine(i.note, 160)})` : ''}`).join('\n');
  const asks = it.asks.map((a) => `- ${oneLine(a.question, 400)}`).join('\n');
  const job = jobOf(it);
  const now =
    busy && job
      ? section(t('main.busyTitle'), t('main.busy', { n: job.n, title: job.title }))
      : joined([section(t('main.howTitle'), t('main.how')), section(t('main.handInTitle'), t('main.handIn'))]);
  return joined([
    t('main.intro'),
    section(t('main.direction'), it.direction.text || t('main.directionEmpty')),
    it.words.length ? section(t('main.words'), wordLines(it, t)) : '',
    pageSection(it, t),
    section(t('main.records'), it.recent.map((r) => recordLine(r, t)).join('\n') || t('main.recordsEmpty')),
    shelf ? section(t('main.shelf'), shelf) : '',
    onlyUnshelved(it) ? shelfFullSection(it, t) : '',
    asks ? section(t('main.asks'), asks) : '',
    now,
  ]);
}

function resultMessage(it: Iteration, t: Say1): string {
  const rec = it.recent.find((r) => r.key === it.told);
  if (!rec) return t('main.pageMissing');
  return t('main.result', {
    n: rec.key,
    title: rec.title,
    outcome: t(`outcome.${rec.outcome}`),
    note: rec.note ? `\n\n${rec.note}` : '',
  });
}

function workerMessage(it: Iteration, kind: MessageKind, ctx: MessageContext, t: Say1): string {
  const item = jobOf(it);
  if (!item) throw new Error('no job to hand out');
  const turn = turnOf(it);
  const note = turn?.note ?? item.note ?? '';
  const { what, evidence, done } = askedOf(item);
  const task = joined([
    section(t('worker.what'), what),
    section(t('worker.evidence'), evidence),
    section(t('worker.done'), done),
    added(sentOf(item), t, 1),
    t('worker.how', { branch: ctx.itemBranch, rules: ctx.rules.length ? t('worker.rules', { files: ctx.rules.join(', ') }) : '' }),
  ]);
  if (kind === 'nudge') return t(`worker.${workerNudge(turn?.nudge)}`, { note });
  if (kind === 'redo') return t('worker.redo', { note });
  if (kind !== 'conflict' && kind !== 'broken') return task;
  // Taken back off the shelf: a clean conversation, which has not seen the job.
  return item.rework ? joined([task, '---', t(`worker.${kind}`, { note })]) : t(`worker.${kind}`, { note });
}

const sentOf = (item: IterateItem): string[] | undefined => item.added?.slice(-ITERATE.records).map((text) => clip(text, ITERATE.wordChars));

/** `item.added` for the checker, who would send it back as unasked for, and for a worker that has not seen the conversation. */
export function added(texts: readonly string[] | undefined, t: Say1, level: number): string {
  return texts ? section(t('worker.added'), texts.map((text) => `- ${text.replace(/\n/g, '\n  ')}`).join('\n'), level) : '';
}

function workerNudge(why: NudgeWhy | undefined): 'commit' | 'dirty' | 'broke' {
  return why === 'dirty' || why === 'broke' ? why : 'commit';
}

function reviewerMessage(it: Iteration, kind: MessageKind, ctx: MessageContext, t: Say1): string {
  const item = jobOf(it);
  if (!item?.commit) throw new Error('no commit to check');
  const { what, evidence, done, verify } = askedOf(item);
  const handIn = t('reviewer.handIn');
  if (kind === 'nudge') {
    const turn = turnOf(it);
    return joined([turn?.nudge === 'evidence' ? t('reviewer.evidence') : t('reviewer.verdict'), turn?.note ?? '', handIn]);
  }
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
    previous: item.redo ? t('reviewer.previous', { note: item.redo }) : '',
  });
  return joined([body, handIn]);
}

/** The line over a message in its topic; the agent does not get it. */
export function headerFor(it: Iteration, step: { role: Role; kind: MessageKind }, locale: Locale): string {
  const n = jobOf(it)?.n ?? it.told ?? '';
  if (step.role === 'worker') return tIterate(locale, 'header.work', { n });
  if (step.role === 'reviewer') return tIterate(locale, 'header.check', { n });
  const key: IterateMessageKey =
    step.kind === 'beforeClear'
      ? 'header.page'
      : step.kind === 'redo' || step.kind === 'conflict' || step.kind === 'broken'
        ? 'header.nudge'
        : `header.${step.kind}`;
  return tIterate(locale, key, { n, round: it.round.n });
}

export function sayText(it: Iteration, say: Say, locale: Locale): string {
  if (say.kind === 'ask') {
    return tIterate(locale, say.ask.direction !== undefined ? 'say.direction' : it.status === 'draft' ? 'say.draft' : 'say.ask', {
      question: joined([say.ask.question, say.ask.options.map((o) => `- ${o}`).join('\n')]),
    });
  }
  if (say.kind === 'draftFailed') return tIterate(locale, 'say.draftFailed', { note: say.note });
  const why = tIterate(locale, `pause.${say.why}`, { count: say.count ?? 0, main: it.project.branch });
  return tIterate(locale, 'say.paused', { why, note: say.note ? `\n\n${say.note}` : '' });
}

/** `#12` for a job, `r3` for a round that found none. */
const nameOf = (r: IterateRecord): string => (r.key.startsWith('r') ? r.key : `#${r.key}`);

/** One record as the main agent's opening and `iterate records` show it. */
export function recordLine(r: IterateRecord, t: Say1, name = r.key.startsWith('r') ? '' : `#${r.key} `): string {
  const note = r.note && oneLine(r.note, 200) !== r.title ? `: ${oneLine(r.note, 200)}` : '';
  return `- ${name}${r.title} (${t(`outcome.${r.outcome}`)})${note}`;
}

/** `iterate records`: one line each, newest first; the older ones only with `all`. `id` is what the command was given. */
export function recordsText(records: readonly IterateRecord[], o: { branch: string; locale: Locale; all?: boolean; id?: string }): string {
  const t: Say1 = (key, params) => tIterate(o.locale, key, { main: o.branch, ...params });
  const newest = [...records].reverse();
  const listed = o.all ? newest : newest.slice(0, ITERATE.recordsListed);
  const left = newest.length - listed.length;
  const more = left ? t('records.more', { count: left, id: o.id ? ` ${o.id}` : '' }) : '';
  return listed.length ? joined([listed.map((r) => recordLine(r, t, `${nameOf(r)} `)).join('\n'), more]) : t('main.recordsEmpty');
}

/** `iterate records 12`: everything there is about one. */
export function recordText(r: IterateRecord, o: { branch: string; locale: Locale; tz: string; evidenceDir: string; reason?: string }): string {
  const t: Say1 = (key, params) => tIterate(o.locale, key, { main: o.branch, ...params });
  const { reason, from } = reasonOf(r, o.reason);
  const facts = [
    t('record.outcome', { outcome: t(`outcome.${r.outcome}`) }),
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
    r.asked ? askedText(r.asked, t) : '',
    stepsText(r.steps ?? [], { ...o, but: from }),
    reason ? `${t('record.reason')}\n${withMore(reason, r.noteMore, t)}` : '',
  ]);
}

/**
 * Why a job is where it is, for the end of its record, and the step whose words these are: the last check
 * of one that passed it. Nothing where the last step went wrong for that very reason, which stands there.
 */
function reasonOf(r: IterateRecord, given = ''): { reason: string; from?: JobStep } {
  if (r.note !== undefined) return { reason: noteOf(r) };
  const last = r.steps?.filter((s) => s.why).at(-1);
  const passed = r.outcome === 'landed' || r.outcome === 'waiting';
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
    lines.length ? `${tIterate(locale, key, { count: lines.length, main: it.project.branch })}\n${lines.join('\n')}` : '';
  const body = joined([
    list('card.waiting', waitingItems(it).map((i) => `- #${i.n} ${i.title}`)),
    list('card.landed', it.recent.filter((r) => r.outcome === 'landed' && r.at > since).map((r) => `- #${r.key} ${r.title}`)),
    list('card.asks', it.asks.map((a) => `- ${oneLine(a.question, 200)}`)),
  ]);
  return body ? joined([tIterate(locale, 'card.title', { day }), body]) : undefined;
}
