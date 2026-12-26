import type { Locale } from './i18n/index.js';
import { tIterate, tIterateOn, type IterateMessageKey } from './i18n/iterate.js';
import { ITERATE, linesOf, onlyUnshelved, ownPaths, waitingItems, type IterateAsk, type IterateRecord, type IterateWord, type Iteration } from './iterate.js';
import { STOCK, stockFor } from './iterate-list.js';
import { listSections, routineLines, type ListedEntry, type ListOptions } from './iterate-list-text.js';
import { goalOf } from './iterate-when.js';
import { recordLine, recordTitle, unseenPage, wordLines } from './iterate-messages.js';
import { joined, oneLine, section } from './iterate-text.js';
import { placesText } from './iterate-work.js';

/**
 * What the agents of an iteration are sent once it keeps a list of jobs: the one that picks, in a
 * conversation of its own each time, and the main one, in a chat that was cleared.
 */

/** Titles of what is not to be done, the latest; all of them are among the records. */
const DECLINED = 40;
/** The page of before is a page long, unless somebody wrote over that. */
const OLD_PAGE_CHARS = 8_000;

type Say = (key: IterateMessageKey, params?: Record<string, string | number>) => string;

export interface PickContext extends Omit<ListOptions, 'id'> {
  name: string;
  /** The browser session's name: a browser command keeps them by name for the whole machine. */
  session: string;
  direction: string;
  words: readonly IterateWord[];
  /** The few sentences on what was found out. */
  page: string;
  entries: readonly ListedEntry[];
  /** What is over, the latest last, without what was declined. */
  records: readonly IterateRecord[];
  /** What is not to be done, a line each, the latest last. */
  declined: readonly string[];
  asks: readonly IterateAsk[];
  /** So many finished jobs wait that only what goes in by itself is picked: documentation, and these paths. */
  full?: { count: number; paths: readonly string[] };
  /** All that jobs may change (`settings.only`), where that is not the whole project. */
  only?: readonly string[];
  /** The person wants something of every job or of every check. */
  fixed?: boolean;
  /** So many are to be queued in the end (`STOCK`), and so many of them may be new, where that is limited. */
  goal?: number;
  room?: number;
  /** So many are done at a time, where that is more than one. */
  lines?: number;
  /** The status page of before there was a list, whole: only for the first one after that. */
  oldPage?: string;
}

/** What there is to know of the checks beside what is always so. */
const checksText = ({ verify }: PickContext, where: 'pick' | 'chat', t: Say): string => (verify ? t(`${where}.check.${verify}`) : '');

/** What an agent at either of the main agent's desks goes by. `records` are all there are; `oldPage` is what is on the page while that is still the one of before (`Iteration.oldPage`). */
export function pickContext(it: Iteration, o: Pick<ListOptions, 'facts' | 'locale' | 'tz' | 'routines'> & { records: readonly IterateRecord[]; oldPage?: string }): PickContext {
  const { records, oldPage, ...how } = o;
  return {
    ...how,
    name: it.name,
    // Named after the iteration: a browser command shared by the machine keeps sessions by name.
    session: `it-${it.id}-pick`,
    branch: it.project.branch,
    direction: it.direction.text,
    words: it.words,
    page: it.page?.text ?? '',
    entries: it.entries,
    // What waits for the person is on the list, and of a picking only where it looked in vain is news to the next.
    records: records.filter((r) => (r.key.startsWith('r') ? r.outcome === 'none' || (r.outcome === 'picked' && r.note) : r.outcome !== 'declined' && r.outcome !== 'waiting')),
    declined: records.filter((r) => r.outcome === 'declined').map((r) => recordTitle(r, sayer({ locale: o.locale, branch: it.project.branch }))),
    asks: it.asks,
    ...(onlyUnshelved(it) ? { full: { count: waitingItems(it).length, paths: ownPaths(it) } } : {}),
    ...(it.settings.only ? { only: it.settings.only } : {}),
    ...(it.settings.rules ? { fixed: true } : {}),
    ...(it.settings.verify ? { verify: it.settings.verify } : {}),
    goal: goalOf(it.settings.look, linesOf(it)),
    ...(linesOf(it) > 1 ? { lines: linesOf(it) } : {}),
    ...(it.pick?.room !== undefined ? { room: it.pick.room } : {}),
    ...(oldPage !== undefined ? { oldPage } : {}),
  };
}

const sayer = (o: { locale: Locale; branch: string | undefined }, more: Record<string, string | number> = {}): Say => (key, params) => tIterateOn(o.locale, o.branch, key, { stock: STOCK, max: ITERATE.pageChars, ...more, ...params });

/** A text as the first of a conversation: over it, where its agent has been put (iterate-service.ts `compose`). */
export function openedIn(dir: string, text: string, locale: Locale): string {
  return `${tIterate(locale, 'opening.here', { dir })}\n\n${text}`;
}

function paged(text: string, max: number, t: Say): string {
  const page = text.trim();
  return page.length > max ? `${page.slice(0, max)}\n${t('main.pageCut')}` : page || t('main.pageEmpty');
}

const directionOf = (c: PickContext, t: Say): string => section(t('main.direction'), c.direction.trim() || t('main.directionEmpty'));
const onlyOf = (c: PickContext, t: Say): string => (c.only ? section(t('only.title'), t('pick.only', { only: placesText(c.only) })) : '');
const wordsOf = (c: PickContext, t: Say): string => (c.words.length ? section(t('main.words'), wordLines({ words: [...c.words] }, t)) : '');

/** The page when `pickMessage` shows all of it, which is what may be written over then. */
export function shownPage({ page, oldPage }: Pick<PickContext, 'page' | 'oldPage'>): string | undefined {
  const [text, max] = oldPage === undefined ? [page, ITERATE.pageChars] : [oldPage, OLD_PAGE_CHARS];
  return text.trim().length > max ? undefined : text;
}

/** All the picking agent goes by. */
export function pickMessage(c: PickContext): string {
  const t = sayer(c, { session: c.session, stock: c.goal ?? STOCK });
  const records = c.records.slice(-ITERATE.records).reverse();
  return joined([
    t('pick.intro'),
    c.oldPage === undefined ? '' : `${section(t('pick.oldTitle'), t('pick.old'))}\n\n~~~\n${paged(c.oldPage, OLD_PAGE_CHARS, t)}\n~~~`,
    directionOf(c, t),
    wordsOf(c, t),
    c.oldPage === undefined ? section(t('pick.page'), paged(c.page, ITERATE.pageChars, t)) : '',
    section(t('pick.list'), listSections(c.entries, c, 2, true) || t('jobs.empty')),
    c.routines?.length ? section(t('pick.routines'), routineLines(c)) : '',
    section(t('main.records'), records.map((r) => recordLine(r, t)).join('\n') || t('main.recordsEmpty')),
    c.declined.length ? section(t('pick.declined'), c.declined.slice(-DECLINED).map((title) => `- ${title}`).join('\n')) : '',
    c.asks.length ? section(t('main.asks'), c.asks.map((a) => `- ${oneLine(a.question, 400)}`).join('\n')) : '',
    c.full && c.room !== 0 ? fullSection(c.full, t) : '',
    onlyOf(c, t),
    section(t('pick.todoTitle'), todoOf(c, t)),
    section(t('main.howTitle'), [t('pick.how'), c.lines ? t('pick.lines', { lines: c.lines }) : '', c.fixed ? t('pick.fixed') : '', checksText(c, 'pick', t)].filter(Boolean).join('\n')),
    section(t('main.handInTitle'), t('pick.handIn')),
  ]);
}

/** What is to be written out comes before anything new, and is written out however much waits for the person (`full`) and however few new ones may be found (`room`). */
function todoOf({ entries, full, room, goal = STOCK }: PickContext, t: Say): string {
  const count = (state: ListedEntry['state']): number => entries.filter((e) => e.state === state).length;
  const [rough, candidate, queued] = [count('rough'), count('candidate'), count('queued')];
  return [
    rough ? t('pick.todo.rough', { n: rough }) : '',
    candidate ? t(room === 0 ? 'pick.todo.candidateLater' : full ? 'pick.todo.candidateFull' : 'pick.todo.candidate', { n: candidate }) : '',
    t(room === 0 ? 'pick.todo.noNew' : queued >= goal ? 'pick.todo.enough' : full ? 'pick.todo.findFull' : 'pick.todo.find', { n: queued }),
    room && queued < goal ? t('pick.todo.limit', { room }) : '',
  ]
    .filter(Boolean)
    .join('\n');
}

function fullSection({ count, paths }: NonNullable<PickContext['full']>, t: Say): string {
  const text = paths.length ? t('pick.fullPaths', { count, paths: paths.map((p) => `\`${p}\``).join(', ') }) : t('pick.full', { count });
  return section(t('pick.fullTitle'), text);
}

/**
 * To one that ended without handing anything in, or with something that was not taken (`wrong`). `took` is what
 * the rest was answered (`tookListText`): not told of it, it would hand that in once more. `it`: with what was
 * changed on the page since it saw that, or a page it writes would be refused first.
 */
export function pickNudge({ took = [], wrong = [] }: { took?: readonly string[]; wrong?: readonly string[] }, locale: Locale, it?: Iteration): string {
  const t = sayer({ locale, branch: it ? it.project.branch : '' });
  const list = (items: readonly string[]): string => items.map((item) => `- ${item}`).join('\n');
  const what = took.length ? [`${t('pick.took')}\n${list(took)}`, `${t('pick.notTaken')}\n${list(wrong)}`] : [t('pick.nudge'), ...wrong];
  return joined([...what, it ? unseenPage(it, 'pick', t) : '', section(t('main.handInTitle'), t('pick.handIn'))]);
}

/** The first words in a chat that was cleared, and before them what their writer cannot see is gone. Those are the last, as they are, and said to be the person's only when they are. */
export function chatMessage(c: PickContext, o: { dir: string; says: string; of: 'person' | 'agent' }): string {
  return `${chatBrief(c, o.dir)}\n\n---\n\n${tIterate(c.locale, o.of === 'person' ? 'chat.now' : 'chat.passed')}\n\n${o.says}`;
}

/** All of that but their own words, which stand in the topic already. */
export function chatBrief(c: PickContext, dir: string): string {
  const t = sayer(c, { stock: stockFor(c.lines ?? 1) });
  const all = joined([
    t('chat.label', { name: c.name }),
    section(t('chat.list'), listSections(c.entries, c, 2) || t('jobs.empty')),
    directionOf(c, t),
    wordsOf(c, t),
    // The first thing said there counts for the answer to all of them (iterate-reduce.ts `said`).
    c.asks.length ? section(t('chat.asks'), c.asks.map((a) => `- ${oneLine(a.question, 400)}`).join('\n')) : '',
    onlyOf(c, t),
    section(t('chat.howTitle'), joined([t('chat.how'), checksText(c, 'chat', t)])),
  ]);
  return openedIn(dir, all, c.locale);
}
