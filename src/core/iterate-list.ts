import type { ConfirmTier } from './confirm.js';
import { projectPath } from './project-path.js';

/**
 * The list of an iteration's jobs that are not over: in what order they are handed out, what each
 * waits for, and who may change it. Pure rules over the entries; iterate.ts keeps them.
 */

/** Queued jobs there are after a picking, for so many lines: enough that none runs dry while others are picked. */
export const stockFor = (lines: number): number => lines + 2;
/** … with one line. */
export const STOCK = stockFor(1);
/** With so many left, or fewer, others are picked. */
export const lowStock = (lines: number): number => lines;

export type EntryState =
  /** A small thing a check came across. */
  | 'candidate'
  /** A sentence, or what a scheduled task brought: to be written out before it can be done. */
  | 'rough'
  | 'queued'
  | 'doing'
  /** Finished: `shelf` on the entry says how it stands. */
  | 'waiting';

export type EntrySource = 'person' | 'main' | 'routine' | 'schedule' | 'check';

/** The agent and topic that put an entry on the list from outside this iteration's own main topic. */
export interface EntryOrigin {
  agent: string;
  /** Topic identifier as shown in sessions/CLI (e.g. `web:main/abc` or platform topic). */
  topic: string;
  /** WebUI thread id when the source topic is a WebUI topic, so the queue can open it directly. */
  thread?: string;
  /** Source topic title at the time the entry was added, when known. */
  title?: string;
}

export interface EntryBase {
  /** Its number, from when it came on the list to its record. */
  n: number;
  title: string;
  state: EntryState;
  source: EntrySource;
  /** The scheduled task that brought it, by id. */
  task?: string;
  /** When it came on the list. */
  at: number;
  /** What the person wrote, or a scheduled task or a check sent, word for word: kept when it is written out. */
  words?: string;
  /** What it will change: files, and directories with a `/` at the end, from the project's root. */
  touches?: string[];
  /** The person, or the time of a routine, says it is not to be begun before that. It is by then, whatever the hours. */
  notBefore?: number;
  /** The person moved it. */
  placed?: true;
  /** The routine it comes from. */
  routine?: string;
  /** The agent and topic that added it from outside this iteration's own main topic. */
  origin?: EntryOrigin;
  /** What was said of this one's check, and by whom: `needsCheck` (iterate-check.ts) says what comes of it. */
  check?: { need: boolean; by: 'person' | 'main'; why?: string };
}

const comeDue = (e: EntryBase, now: number): boolean => e.notBefore !== undefined && e.notBefore <= now;

/**
 * The order jobs are handed out in: what has come due, the person's, what agents added. `entries` is the
 * order the person sees, with what is new at its end. One they moved stays behind everything it stood
 * behind; what is added later still goes where it belongs, and what comes due ahead of all.
 */
export function inOrder(entries: readonly EntryBase[], now: number): EntryBase[] {
  const due = entries.filter((e) => !e.placed && comeDue(e, now)).sort((a, b) => a.notBefore! - b.notBefore!);
  const rest = entries.filter((e) => !due.includes(e));
  const out = [true, false].flatMap((persons) => rest.filter((e) => !e.placed && (e.source === 'person') === persons));
  rest.forEach((e, i) => {
    if (e.placed) out.splice(Math.max(-1, ...rest.slice(0, i).map((before) => out.indexOf(before))) + 1, 0, e);
  });
  return [...due, ...out];
}

/** The project's own directory of documentation, and what is in it. One of that name elsewhere, or of a site, holds code as often as not. */
const DOCS = /^(?:docs?|documentation)(?:\/|$)/i;

interface Place {
  raw: string;
  at: string;
  doc: boolean;
}

/**
 * Whether two jobs change the same place: one file, or a directory that holds the other's. Case is let go,
 * since these are an agent's estimate: a needless wait costs less than a collision. Documentation is no
 * clash, and neither is saying nothing. What two places share is the inner one of them, so a file in `docs/`
 * that is no documentation still clashes with `docs/`.
 */
export function overlapPaths(a: readonly string[] | undefined, b: readonly string[] | undefined, isDoc: (f: string) => boolean): string[] {
  const places = (files: readonly string[] = []): Place[] =>
    files.flatMap((f) => {
      const at = projectPath(f);
      const dir = f.trim().endsWith('/');
      return at ? [{ raw: dir ? `${at}/` : at, at: at.toLowerCase(), doc: isDoc(at) || (dir && DOCS.test(at) && isDoc(`${at}/x.md`)) }] : [];
    });
  const others = places(b);
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (p: Place): void => {
    if (seen.has(p.at)) return;
    seen.add(p.at);
    out.push(p.raw);
  };
  for (const x of places(a)) {
    for (const y of others) {
      if (x.at === y.at) {
        if (!x.doc && !y.doc) add(y);
      } else if (x.at.startsWith(`${y.at}/`)) {
        if (!x.doc) add(x);
      } else if (y.at.startsWith(`${x.at}/`)) {
        if (!y.doc) add(y);
      }
    }
  }
  return out;
}

export function overlaps(a: readonly string[] | undefined, b: readonly string[] | undefined, isDoc: (f: string) => boolean): boolean {
  return overlapPaths(a, b, isDoc).length > 0;
}

/** What a queued job waits for. Worked out each time, never stored. */
export type EntryWait =
  /** Its turn. */
  | { why: 'line' }
  | { why: 'time'; until: number }
  /** That one to be over, or taken: it changes the same place (or holds all in place when `paths` is absent). */
  | { why: 'entry'; n: number; paths?: string[]; basis?: 'actual' | 'planned' }
  /** It does not say what it changes, so it is done by itself; `n`: that one under way does not. */
  | { why: 'alone'; n?: number }
  | { why: 'quota'; until?: number }
  /** Daily token budget has been reached until next midnight in gateway timezone. */
  | { why: 'budget'; until: number }
  /** The hours it works in. */
  | { why: 'hours'; until: number }
  /** An agent added it, and the loop takes its time after jobs that came to nothing. */
  | { why: 'rest'; until?: number }
  | { why: 'paused' }
  /** The person has not started the iteration. */
  | { why: 'draft' };

/** An agent put it on the list. */
export const byAgent = (e: Pick<EntryBase, 'source'>): boolean => e.source === 'main' || e.source === 'check';

/** What says which job can be handed out. */
export interface HandOutFacts {
  now: number;
  isDoc: (f: string) => boolean;
  /** Until then nothing is that an agent added. */
  slowUntil?: number;
  /** Until then nothing is but what has a time of its own: it is not within the hours. */
  closedUntil?: number;
  /** Until then nothing new is begun: today's daily token budget has been reached. */
  budgetUntil?: number;
  /** Several are done at a time. */
  several?: boolean;
  /** This one has to be over before any other is begun, whatever they change (`holdsAll`). */
  behind?: number;
}

/** … and what the others wait for. */
export interface WaitFacts extends HandOutFacts {
  /** A line has nothing to do. */
  free: boolean;
  /** One would have nothing to do, but the quota is too near its floor for more than one job at a time. */
  near?: boolean;
  paused: boolean;
  draft?: boolean;
  /** The iteration has ended: nothing on its list waits for anything. */
  over?: boolean;
  quotaUntil?: number;
}

const shut = (e: EntryBase, { closedUntil }: HandOutFacts): boolean => closedUntil !== undefined && e.notBefore === undefined && e.routine === undefined;

const rests = (e: EntryBase, { slowUntil, now }: HandOutFacts): boolean => slowUntil !== undefined && slowUntil > now && byAgent(e);

/** What the project may differ by because of a job that is begun: what it set out to change, and what it did. */
function placesOf(e: EntryBase): readonly string[] {
  const { files = [], touches = [] } = e as EntryBase & { files?: readonly string[] };
  if (e.state === 'waiting') return files;
  return e.state === 'doing' ? [...touches, ...files] : [];
}

function overlapInfo(entry: EntryBase, other: EntryBase, isDoc: (f: string) => boolean): { paths: string[]; basis: 'actual' | 'planned' } | undefined {
  const { files = [], touches = [] } = other as EntryBase & { files?: readonly string[] };
  if (other.state === 'waiting') {
    const paths = overlapPaths(entry.touches, files, isDoc);
    return paths.length ? { paths, basis: 'actual' } : undefined;
  }
  if (other.state !== 'doing') return undefined;
  const actual = overlapPaths(entry.touches, files, isDoc);
  const planned = overlapPaths(entry.touches, touches, isDoc);
  if (!actual.length && !planned.length) return undefined;
  if (!actual.length) return { paths: planned, basis: 'planned' };
  if (!planned.length) return { paths: actual, basis: 'actual' };
  const keys = actual.map((p) => p.replace(/\/$/, '').toLowerCase());
  const extra = planned.filter((p) => {
    const k = p.replace(/\/$/, '').toLowerCase();
    return !keys.some((a) => a === k || a.startsWith(`${k}/`) || k.startsWith(`${a}/`));
  });
  return { paths: [...actual, ...extra], basis: 'actual' };
}

/** Nobody can say whether it would get in another's way. */
const unsaid = (e: EntryBase): boolean => placesOf({ ...e, state: 'doing' }).length === 0;

/** Those that are begun and change the same place. */
const inItsWay = (entry: EntryBase, all: readonly EntryBase[], isDoc: (f: string) => boolean): EntryBase[] => all.filter((e) => e.n !== entry.n && overlaps(entry.touches, placesOf(e), isDoc));

/** What holds this one whatever the others do. */
function heldBy(entry: EntryBase, all: readonly EntryBase[], { now, isDoc, several, behind }: HandOutFacts): EntryWait | undefined {
  if (entry.notBefore !== undefined && entry.notBefore > now) return { why: 'time', until: entry.notBefore };
  if (behind !== undefined && behind !== entry.n) return { why: 'entry', n: behind };
  const [other] = inItsWay(entry, all, isDoc);
  if (other) {
    const info = overlapInfo(entry, other, isDoc);
    return info ? { why: 'entry', n: other.n, ...info } : { why: 'entry', n: other.n };
  }
  return several ? besides(entry, all) : undefined;
}

/** What it cannot be done beside: anything, where it or that does not say what it changes. */
function besides(entry: EntryBase, all: readonly EntryBase[]): EntryWait | undefined {
  const doing = all.filter((e) => e.state === 'doing' && e.n !== entry.n);
  if (doing.length && unsaid(entry)) return { why: 'alone' };
  const alone = doing.find(unsaid);
  return alone && { why: 'alone', n: alone.n };
}

/** Whether one that is to be done over can be, beside what is under way: `alone` when not even something else could. */
export function redoBeside(entry: EntryBase, all: readonly EntryBase[], isDoc: (f: string) => boolean): 'yes' | 'no' | 'alone' {
  const doing = all.filter((e) => e.state === 'doing');
  if (besides(entry, doing)) return 'alone';
  return doing.some((e) => overlaps(placesOf({ ...entry, state: 'doing' }), placesOf(e), isDoc)) ? 'no' : 'yes';
}

/** Its own reasons come first: they still hold once the iteration goes on. */
export function waitOf(entry: EntryBase, all: readonly EntryBase[], facts: WaitFacts): EntryWait | undefined {
  if (entry.state !== 'queued' || facts.over) return undefined;
  const held = heldBy(entry, all, facts);
  if (held) return held;
  if (facts.draft) return { why: 'draft' };
  if (facts.paused) return { why: 'paused' };
  if (facts.budgetUntil !== undefined && facts.budgetUntil > facts.now) return { why: 'budget', until: facts.budgetUntil };
  if (shut(entry, facts)) return { why: 'hours', until: facts.closedUntil! };
  if (rests(entry, facts)) return { why: 'rest', until: facts.slowUntil };
  if (facts.quotaUntil !== undefined && facts.quotaUntil > facts.now) return { why: 'quota', until: facts.quotaUntil };
  if (facts.near) return { why: 'quota' };
  return facts.free && nextUp(all, facts)?.n === entry.n ? undefined : { why: 'line' };
}

/** The job to hand out next, if there is one that can be. */
export const nextUp = (entries: readonly EntryBase[], facts: HandOutFacts): EntryBase | undefined => handedOut(entries, facts).next;

/**
 * The next one. What waits for nothing but a job under way keeps its place: nothing behind it goes first that changes
 * the same, or a job that changes much would never find all of it free. `alone`: none is begun beside what is under
 * way, however many there are, for one of them has to be done by itself.
 */
export function handedOut(entries: readonly EntryBase[], facts: HandOutFacts): { next?: EntryBase; alone?: true } {
  if (facts.budgetUntil !== undefined && facts.budgetUntil > facts.now) return {};
  const ahead: EntryBase[] = [];
  for (const e of inOrder(entries, facts.now)) {
    if (e.state !== 'queued' || shut(e, facts) || rests(e, facts)) continue;
    const held = heldBy(e, entries, facts);
    if (held?.why === 'alone') return { alone: true };
    if (!held && !ahead.some((a) => overlaps(e.touches, a.touches, facts.isDoc))) return { next: e };
    if (facts.several && held?.why !== 'time' && inItsWay(e, entries, facts.isDoc).every((o) => o.state === 'doing')) ahead.push(e);
  }
  return {};
}

const canCross = (who: 'person' | 'chat' | 'pick', entry: Pick<EntryBase, 'source' | 'state'>, confirm: ConfirmTier): boolean =>
  who === 'person' || (who === 'chat' && confirm === false) || byAgent(entry) || entry.source === 'schedule';

/**
 * Who may do what to the list (security invariant 6): `person` is the page, `chat` the main agent in its
 * own topic (or an unrelated agent with `--id`), `pick` the agent picking. Under `confirm !== false`, an
 * agent crosses off only what an agent added or a scheduled task brought; when `confirm === false`, `chat`
 * may also cross off person/routine entries (never begun ones; `pick` still cannot). `verify`: say whether
 * one is checked, also while it is being done.
 */
export function mayDo(
  who: 'person' | 'chat' | 'pick',
  act: 'add' | 'move' | 'cross' | 'pause' | 'verify',
  entry?: Pick<EntryBase, 'source' | 'state'>,
  confirm: ConfirmTier = true
): boolean {
  const begun = entry?.state === 'doing' || entry?.state === 'waiting';
  switch (act) {
    case 'add':
      return true;
    case 'pause':
      return who !== 'pick';
    case 'move':
      return who !== 'pick' && !begun;
    case 'cross':
      return entry !== undefined && !begun && canCross(who, entry, confirm);
    case 'verify':
      return who === 'person' && entry !== undefined && entry.state !== 'waiting';
    default: {
      const _exhaustive: never = act;
      throw new Error(`unknown act: ${String(_exhaustive)}`);
    }
  }
}
