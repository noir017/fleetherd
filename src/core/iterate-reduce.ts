import type { ConversationAddress, TurnUsage } from '../types.js';
import {
  askedOf,
  ITERATE,
  jobOf,
  knownPage,
  lineOf,
  mainPhase,
  owedAt,
  owedOf,
  settingsWith,
  topicIds,
  turnFor,
  turnOf,
  waitingItems,
  type EvidenceFile,
  type TakenHandIn,
  type IterateAsk,
  type IterateEntry,
  type IterateItem,
  type IterateLine,
  type IterateRecord,
  type IterateSettings,
  type IterateTurn,
  type IterateWord,
  type Iteration,
  type JobPlaces,
  type JobRole,
  type LinePhase,
  type MainPhase,
  type NudgeWhy,
  type Outcome,
  type OverJob,
  type Owed,
  type PauseWhy,
  type Role,
  type RoleChoice,
  type ShelfState,
} from './iterate.js';
import { addEntry, addNotes, crossEntry, log, moveEntry, type Draft as ListDraft } from './iterate-entries.js';
import { clip, filesKept, kept, withAdded, type JobStep } from './iterate-record.js';
import { joined, oneLine, titleOf } from './iterate-text.js';
import { addUp, meterTurn, NO_TURNS, type JobSpent, type Tally } from './iterate-usage.js';
import { failureLine, replyLine } from './topic-stage.js';

/**
 * What happens in an iteration: every event there is, and `reduce`, the only writer of its state
 * (iterate.ts).
 */

// ───────────────────────────── events ─────────────────────────────

export type TurnEndFact =
  /** `done` also stands for an end nobody saw (the gateway was down): what was handed in decides. */
  | { kind: 'done' }
  | { kind: 'stopped' }
  | { kind: 'failed'; note: string; limit?: boolean };

export type MergeResult =
  | { kind: 'landed'; sha: string; old?: string[] }
  /** It merges and passes, and waits for the person. */
  | { kind: 'ready'; old?: string[] }
  | { kind: 'conflict'; main: string; files: string[] }
  | { kind: 'broken'; main: string; output: string }
  /** It merges and passes, and the project could not take it. */
  | { kind: 'blocked'; note: string }
  /** The worker's copy is past the commit that was checked: that check counts for nothing. */
  | { kind: 'moved'; head: string; files?: string[] };

export type IterateEvent =
  // The person's.
  | { type: 'start' }
  | { type: 'pause' }
  | { type: 'resume' }
  | { type: 'end' }
  /** Do not wait any longer. */
  | { type: 'go' }
  /** Clear the main agent: after a last update of its page, or at once (`/clear` already did it). */
  | { type: 'clear'; atOnce: boolean }
  | { type: 'skip'; reason?: string }
  | { type: 'accept'; n: number }
  | { type: 'refuse'; n: number; reason: string }
  | { type: 'direction'; text: string }
  /** The answer to a suggested direction; any other question is put aside. */
  | { type: 'dismiss'; ask: number; agree: boolean }
  /** One more on the list, in their words. */
  | { type: 'add'; text: string }
  /** To right before another; `null` for the end. */
  | { type: 'move'; n: number; before: number | null }
  | { type: 'cross'; n: number; reason?: string }
  | { type: 'settings'; name?: string; settings?: Partial<IterateSettings>; roles?: Partial<Record<Role, RoleChoice>> }
  /** `over`: said in the topic of a job that nobody works on any more. */
  | { type: 'said'; role: Role; text: string; over?: { n?: number } }
  // The agents'.
  | { type: 'handIn'; hand: TakenHandIn; evidence?: EvidenceFile[] }
  | {
      type: 'ended';
      role: Role;
      end: TurnEndFact;
      /** When it ended, which is a little before it is reported here. */
      at?: number;
      /** main: the share of its context in use, and its page when that could be read. */
      context?: number;
      page?: { text: string; changed: boolean };
      /** worker and reviewer: where the worker's copy stands. Absent when it could not be read. */
      head?: string;
      files?: string[];
      dirty?: string[];
      reply?: string;
      /** One line of what it came to in the end: `reply` begins with whatever it said on the way there. */
      line?: string;
      /** Why the block the reply ended with was not taken; the reminder quotes it. */
      refused?: string;
      /** main: why the page in its reply was not saved, which it has to be told. */
      unsaved?: string;
    }
  // The gateway's own.
  /** The other two are for job `n`. */
  | { type: 'opened'; topics: Partial<Record<Role, ConversationAddress>>; n?: number }
  /** Topics of jobs that are over are off the list. */
  | { type: 'cleared'; topics: readonly ConversationAddress[] }
  /** The conversation the role works in was cleared, and its message goes out next. */
  | { type: 'renewed'; role: Role }
  /** A turn of one of its agents is over; `n` is the job whose topic it was in. It may come after the job has ended, from the turn that was stopped for that. */
  | { type: 'used'; role: Role; n?: number; used: TurnUsage }
  /** The conversation of an agent that owes an answer was cleared by hand: it no longer knows what it was told. */
  | { type: 'forgot'; role: 'worker' | 'reviewer' }
  | { type: 'sent'; gen: number; at?: number; clear?: true }
  | { type: 'next'; gen: number }
  | { type: 'prepared'; gen: number; base: string }
  /** Job `n` is being put on the latest commit: the one on hand, or without a `gen` one the person took. */
  | { type: 'merging'; n: number; gen?: number }
  | { type: 'merged'; n: number; gen?: number; result: MergeResult }
  | { type: 'trouble'; gen: number; note: string; limit?: boolean; clear?: true }
  | { type: 'problem'; why: 'foreign' | 'agent' | 'topic'; note?: string }
  | { type: 'main'; sha: string }
  /** The status page was changed, and not by the main agent. */
  | { type: 'page'; text: string }
  /** … written by the main agent, with the command or in a block. */
  | { type: 'wrote'; text: string }
  /** The main agent was shown the page, whole. */
  | { type: 'saw'; text: string }
  | { type: 'carded'; day: string };

/** What the topic is told, in words made by `sayText`. */
export type Say =
  | { kind: 'ask'; ask: IterateAsk }
  | { kind: 'paused'; why: PauseWhy; note?: string; count?: number }
  /** Nobody is waited for any more: the person writes the direction, or asks again. */
  | { kind: 'draftFailed'; note: string };

export interface Reduced {
  it: Iteration;
  /** For the log, before the state is saved: the same key written twice is one record. One that was in the state is short, and has to be `refilled`. */
  records: IterateRecord[];
  say: Say[];
  /** What went off the list for want of room, for the gateway's log. */
  dropped: IterateEntry[];
}

interface Draft extends Reduced, ListDraft {}

type Handlers = { [K in IterateEvent['type']]: (d: Draft, ev: Extract<IterateEvent, { type: K }>) => void };

export function reduce(it: Iteration, ev: IterateEvent, now: number): Reduced {
  const d: Draft = { it: structuredClone(it), records: [], say: [], dropped: [], now };
  (ON[ev.type] as (d: Draft, ev: IterateEvent) => void)(d, ev);
  settle(d);
  d.it.updatedAt = now;
  return { it: d.it, records: d.records, say: d.say, dropped: d.dropped };
}

const ON: Handlers = {
  start: (d) => {
    if (d.it.status !== 'draft' || !d.it.direction.text) return;
    d.it.status = 'running';
    // What the draft was unsure of: the person has been through the page.
    d.it.asks = [];
    newRound(d);
  },
  pause: (d) => {
    if (d.it.status === 'running') pause(d, 'person');
  },
  resume,
  end: (d) => {
    const item = jobOf(d.it);
    if (item) closeItem(d, item, 'skipped');
    pickedNothing(d);
    d.it.status = 'ended';
    delete d.it.pause;
    delete d.it.clear;
    delete d.it.rest;
    enter(d, 'choose');
  },
  go: (d) => {
    delete owedOf(d.it).notBefore;
    if (d.it.status === 'running' && d.it.phase === 'rest') newRound(d);
  },
  clear: (d, ev) => {
    if (ev.atOnce) delete d.it.talk;
    if (d.it.status === 'draft') d.it.turn = turnFor('main', 'draft');
    else if (d.it.status === 'ended') return;
    else if (!ev.atOnce) d.it.clear = { state: 'page', sent: false };
    else if (mainPhase(d.it)) reopen(d);
    else d.it.clear = { state: 'open', sent: false };
  },
  skip: (d, ev) => {
    const item = jobOf(d.it);
    if (!item) return;
    if (ev.reason) said(d, { at: d.now, text: ev.reason, about: { kind: 'item', n: item.n } });
    drop(d, 'skipped', ev.reason);
  },
  accept: (d, ev) => {
    const item = waitingItems(d.it).find((i) => i.n === ev.n);
    if (!item) return;
    waitOver(item, d.now);
    item.shelf = 'accepted';
    item.accepted = true;
    delete item.note;
  },
  refuse: (d, ev) => {
    const item = waitingItems(d.it).find((i) => i.n === ev.n);
    if (!item) return;
    said(d, { at: d.now, text: ev.reason, about: { kind: 'item', n: item.n } });
    waitOver(item, d.now);
    takeOff(d.it, item);
    record(d, item, 'refused', ev.reason);
    finished(d, item, 'refused', ev.reason);
    if (d.it.rest?.why === 'none') delete d.it.rest;
  },
  direction: (d, ev) => setDirection(d, ev.text, 'person'),
  dismiss: (d, ev) => {
    const ask = d.it.asks.find((a) => a.id === ev.ask);
    if (!ask) return;
    d.it.asks = d.it.asks.filter((a) => a !== ask);
    if (ask.direction === undefined) return;
    if (ev.agree) setDirection(d, ask.direction, 'main');
    said(d, { at: d.now, text: '', about: { kind: ev.agree ? 'agreed' : 'declined' } });
  },
  add: (d, ev) => void addEntry(d, { source: 'person', words: ev.text }),
  move: (d, ev) => void moveEntry(d, ev.n, ev.before === null ? 'last' : { before: ev.before }),
  cross: (d, ev) => {
    if (crossEntry(d, ev.n, ev.reason) && ev.reason) said(d, { at: d.now, text: ev.reason, about: { kind: 'item', n: ev.n } });
  },
  settings: (d, ev) => {
    if (ev.name) d.it.name = ev.name;
    d.it.settings = settingsWith(d.it.settings, ev.settings);
    d.it.roles = { ...d.it.roles, ...ev.roles };
  },
  said: (d, ev) => {
    if (ev.role !== 'main' && ev.over) {
      const { n } = ev.over;
      return said(d, { at: d.now, text: ev.text, role: ev.role, ...(n !== undefined ? { about: { kind: 'item', n } } : {}) });
    }
    if (ev.role !== 'main') {
      const item = jobOf(d.it);
      if (item && ev.role === 'worker') Object.assign(item, withAdded(item, ev.text));
      return said(d, { at: d.now, text: ev.text, role: ev.role });
    }
    d.it.lastSaidAt = d.now;
    d.it.talk = d.now;
    // The first thing said after a question is its answer; the main agent reads both and may ask again.
    const question = d.it.asks.filter((a) => a.direction === undefined).map((a) => a.question).join(' / ');
    d.it.asks = d.it.asks.filter((a) => a.direction !== undefined);
    said(d, { at: d.now, text: ev.text, ...(question ? { about: { kind: 'ask', question } } : {}) });
  },
  handIn: (d, ev) => takeHandIn(d, ev.hand, ev.evidence ?? []),
  ended,
  opened: (d, ev) => {
    const { main, ...job } = ev.topics;
    if (main) mainOpened(d, main);
    if (!job.worker && !job.reviewer) return;
    const item = jobOf(d.it);
    // Called off while it was being opened.
    if (!item || item.n !== ev.n) return leave(d, job, ev.n);
    // The check's hangs under the worker's: with that gone, under nothing.
    leaveJob(d, item, job.worker ? item.topics : { reviewer: item.topics?.reviewer });
    item.topics = job.worker ? job : { ...item.topics, ...job };
    if (job.worker) delete item.fixed;
  },
  cleared: (d, ev) => {
    d.it.gone = d.it.gone?.filter((g) => !ev.topics.some((a) => samePlace(a, g.at)));
    if (!d.it.gone?.length) delete d.it.gone;
  },
  sent: (d, ev) => {
    // The clearing runs beside a job, whose own steps move `gen`.
    if (ev.clear) {
      if (d.it.clear) d.it.clear.sent = true;
      return;
    }
    const owed = owedAt(d.it, ev.gen);
    if (!owed?.turn) return;
    const at = ev.at ?? d.now;
    owed.turn = { ...owed.turn, sent: true, at };
    const step = owed.turn.role === 'main' ? undefined : openStep(jobOf(d.it));
    if (step) step.at ??= at;
  },
  renewed: (d, ev) => {
    d.it.fresh = [...(d.it.fresh ?? []).filter((r) => r !== ev.role), ev.role];
  },
  used,
  forgot: (d, ev) => {
    const owed = owedOf(d.it);
    if (owed.turn?.role !== ev.role || !owed.turn.sent) return;
    owed.turn = resend(owed.turn);
    moved(d, owed);
  },
  next: (d, ev) => {
    if (ev.gen === d.it.gen && d.it.phase === 'rest') newRound(d);
  },
  prepared: (d, ev) => {
    const line = d.it.lines.find((l) => l.gen === ev.gen);
    const item = line && d.it.entries.find((e) => e.n === line.n);
    if (!item) return;
    item.base = ev.base;
    goOn(d, item, 'work', turnFor('worker', item.rework ?? 'opening'));
  },
  merging: (d, ev) => {
    const item = mergingNow(d.it, ev) ?? accepted(d.it, ev.n);
    // Tried again it is still the same one.
    if (item && openStep(item)?.what !== 'merge') item.steps?.push({ what: 'merge', at: d.now });
  },
  merged: (d, ev) => {
    const item = mergingNow(d.it, ev);
    if (item) return mergedNow(d, item, ev.result);
    const shelved = accepted(d.it, ev.n);
    if (shelved) return mergedLater(d, shelved, ev.result);
    // Called off in the moment between the push and its answer: it is in all the same, and the log has to say so.
    const rec = d.it.recent.find((r) => r.key === String(ev.n));
    if (ev.result.kind !== 'landed' || !rec || rec.outcome === 'landed') return;
    const merge = rec.steps?.at(-1);
    if (merge?.what === 'merge' && merge.bad === 'cut') {
      delete merge.bad;
      merge.end = d.now;
    }
    log(d, { ...rec, at: d.now, outcome: 'landed', landed: ev.result.sha });
    const card = d.it.over?.find((o) => o.n === ev.n);
    if (card) Object.assign(card, { outcome: 'landed', at: d.now });
    d.it.mainSha = ev.result.sha;
  },
  trouble: (d, ev) => {
    // Not worth a retry: the next round's opening clears the main agent anyway.
    if (ev.clear) delete d.it.clear;
    else if (owedAt(d.it, ev.gen)) troubled(d, ev.note, ev.limit === true);
  },
  problem: (d, ev) => {
    // Paused already, the person still has to hear of commits that went around it: they are reported once.
    if (d.it.status === 'running' || (d.it.status === 'paused' && ev.why === 'foreign')) pause(d, ev.why, ev.note);
  },
  main: (d, ev) => {
    d.it.mainSha = ev.sha;
  },
  page: (d, ev) => {
    d.it.pageSeen = knownPage(d.it);
    d.it.page = { text: ev.text, at: d.now };
  },
  wrote: (d, ev) => {
    d.it.page = { text: ev.text, at: d.now };
    d.it.pageSeen = ev.text;
    d.it.round.paged = d.now;
  },
  saw: (d, ev) => {
    d.it.pageSeen = ev.text;
  },
  carded: (d, ev) => {
    d.it.card = { day: ev.day, at: d.now };
  },
};

// ── Moving on ──

/** The main agent is at this now, or nobody is at anything: whatever was on the line is off it. */
function enter(d: Draft, phase: MainPhase, turn?: IterateTurn): void {
  d.it.phase = phase;
  delete d.it.pick;
  owes(d, d.it, turn);
}

/** The next job is to be picked. */
function choose(d: Draft): void {
  const { it } = d;
  it.phase = 'choose';
  nothingAsked(it);
  it.pick = { fails: 0, gen: 0 };
  owes(d, it.pick, turnFor('main', 'opening'));
}

/** In the main topic. */
function nothingAsked(it: Iteration): void {
  delete it.turn;
  delete it.notBefore;
  it.fails = 0;
  it.gen = 0;
}

/** The job goes on to this, on the line it has. */
function goOn(d: Draft, item: IterateEntry, phase: LinePhase, turn?: IterateTurn): void {
  const line = lineOf(d.it, item.n);
  if (!line) throw new Error(`job ${item.n} is not under way`);
  line.phase = phase;
  owes(d, line, turn);
}

function owes(d: Draft, owed: Owed, turn: IterateTurn | undefined): void {
  if (turn) owed.turn = turn;
  else delete owed.turn;
  owed.fails = 0;
  delete owed.notBefore;
  moved(d, owed);
}

/** What was on its way for it is for nobody now. */
function moved(d: Draft, owed: Owed): void {
  owed.gen = ++d.it.gens;
}

/** A line takes it up, and nothing is asked of the main agent for as long. */
function begin(d: Draft, item: IterateEntry): void {
  const { it } = d;
  item.state = 'doing';
  item.startedAt = d.now;
  toEnd(it, item);
  delete it.phase;
  delete it.pick;
  nothingAsked(it);
  const line: IterateLine = { n: item.n, phase: 'prepare', fails: 0, gen: 0 };
  it.lines = [line];
  moved(d, line);
}

/** Those that wait stand in the order they got done, and what is under way after them. */
function toEnd(it: Iteration, item: IterateEntry): void {
  it.entries = [...it.entries.filter((e) => e.n !== item.n), item];
}

function takeOff(it: Iteration, item: IterateEntry): void {
  it.entries = it.entries.filter((e) => e.n !== item.n);
}

function newRound(d: Draft): void {
  const it = d.it;
  pickedNothing(d);
  it.round = { n: it.round.n + 1, at: d.now };
  delete it.rest;
  delete it.told;
  const again = it.entries.find((i) => i.shelf === 'rework');
  if (!again) return choose(d);
  delete again.shelf;
  // Goes on in its topics, but for one that is being taken off the list.
  const { worker, reviewer } = again.topics ?? {};
  const going = (a: ConversationAddress | undefined): boolean => a !== undefined && it.gone?.some((g) => samePlace(g.at, a)) === true;
  again.topics = worker && !going(worker) ? { worker, ...(reviewer && !going(reviewer) ? { reviewer } : {}) } : {};
  delete again.fixed;
  again.steps = [...(again.steps ?? []), { what: 'work' }];
  begin(d, again);
}

/** The main agent's opening again, in the round it is in. */
function reopen(d: Draft): void {
  delete d.it.clear;
  if (d.it.phase === 'rest') return newRound(d);
  delete d.it.round.result;
  delete d.it.round.paged;
  choose(d);
}

function resume(d: Draft): void {
  const it = d.it;
  if (it.status === 'ended') {
    it.status = 'running';
    return newRound(d);
  }
  if (it.status !== 'paused') return;
  it.status = 'running';
  delete it.pause;
  const owed = owedOf(it);
  delete owed.notBefore;
  owed.fails = 0;
  it.troubles = 0;
  delete it.fruitless;
}

function pause(d: Draft, why: PauseWhy, note?: string, count?: number): void {
  d.it.status = 'paused';
  d.it.pause = { why, at: d.now, ...(note ? { note } : {}) };
  if (why !== 'person') d.say.push({ kind: 'paused', why, ...(note ? { note } : {}), ...(count !== undefined ? { count } : {}) });
}

/** The last `count` jobs that came to nothing and why, for a person who has to make out what is wrong. */
function lately(it: Iteration, count: number): string {
  const lost = it.recent.filter((r) => LOST.has(r.outcome)).slice(-count);
  return lost.map((r) => `- ${r.key.startsWith('r') ? '' : `#${r.key} ${r.title}: `}${oneLine(r.note ?? '', 200)}`.replace(/: $/, '')).join('\n');
}
const LOST: ReadonlySet<Outcome> = new Set(['rejected', 'empty', 'conflict', 'trouble']);

/** What holds after every event: the pauses that come from counting. */
function settle(d: Draft): void {
  const { it } = d;
  const waiting = waitingItems(it).length;
  if (it.status === 'running' && it.troubles >= ITERATE.troubles) pause(d, 'errors', lately(it, it.troubles), it.troubles);
  if (it.status === 'running' && (it.fruitless ?? 0) > ITERATE.fruitlessMs.length) pause(d, 'fruitless', lately(it, it.fruitless!), it.fruitless);
  if (it.status === 'running' && waiting >= ITERATE.shelfMax && mainPhase(it)) pause(d, 'shelf', undefined, waiting);
  else if (it.status === 'paused' && it.pause?.why === 'shelf' && waiting < ITERATE.shelfMax) resume(d);
}

// ── What is handed in ──

function takeHandIn(d: Draft, hand: TakenHandIn, evidence: EvidenceFile[]): void {
  const { it, now } = d;
  switch (hand.kind) {
    case 'next':
    case 'none':
      it.round.result = hand;
      return;
    case 'ask': {
      // A page the person has already worked on is theirs to replace.
      const drafted = it.status === 'draft' && hand.direction !== undefined && (!it.direction.text || it.direction.by === 'main');
      if (drafted) {
        setDirection(d, hand.direction!, 'main');
        it.asks = [];
        // Corrected after what the person said, and nothing left to ask.
        if (!hand.question) return;
      }
      const ask: IterateAsk = {
        id: ++it.askSeq,
        at: now,
        question: hand.question,
        options: hand.options,
        ...(hand.direction !== undefined && !drafted ? { direction: hand.direction } : {}),
      };
      it.asks.push(ask);
      d.say.push({ kind: 'ask', ask });
      if (it.phase === 'choose' && !it.round.result) it.round.result = { kind: 'ask' };
      return;
    }
    case 'verdict': {
      const item = jobOf(it);
      if (!item?.commit) return;
      item.verdict = { commit: item.commit, verdict: hand.verdict, reason: hand.reason, evidence, at: now };
      addNotes(d, hand.notes ?? []);
      return;
    }
    default: {
      const _exhaustive: never = hand;
      throw new Error(`unknown hand-in: ${JSON.stringify(_exhaustive)}`);
    }
  }
}

function setDirection(d: Draft, text: string, by: 'person' | 'main'): void {
  d.it.direction = { text: text.trim(), version: d.it.direction.version + 1, at: d.now, by };
}

function said(d: Draft, word: IterateWord): void {
  d.it.words = [...d.it.words, { ...word, text: clip(word.text, ITERATE.wordChars) }].slice(-ITERATE.words);
}

// ── The end of a turn ──

type Ended = Extract<IterateEvent, { type: 'ended' }>;

function ended(d: Draft, ev: Ended): void {
  const { it } = d;
  if (ev.page) pageLeft(d, ev.page);
  if (ev.role === 'main') heard(d, ev);
  if (it.status === 'ended') return;
  if (ev.role === 'main' && it.clear?.sent) return clearedEnded(d, ev);
  const turn = turnOf(it);
  const mine = turn?.sent === true && turn.role === ev.role;
  if (mine && brokeOff(d, ev, turn)) return;
  if (it.status === 'draft') return mine ? draftEnded(d, ev, turn) : undefined;
  if (ev.role === 'main') return mainEnded(d, ev, mine);
  const item = jobOf(it);
  if (!mine || !item) return;
  if (ev.role === 'worker') workerEnded(d, ev, turn, item);
  else reviewerEnded(d, ev, turn, item);
}

// ── The status page ──

/** The page as it is after a turn of the main agent's. Changed there, it was the agent, straight in the file. */
function pageLeft(d: Draft, page: NonNullable<Ended['page']>): void {
  const { it } = d;
  if (!page.changed) {
    if (it.page?.text === page.text) it.page.at = d.now;
    return;
  }
  it.page = { text: page.text, at: d.now };
  it.pageSeen = page.text;
  if (page.text.length <= ITERATE.pageChars) it.round.paged = d.now;
  else delete it.round.paged;
}

/** Whether the main agent has written the page this round; what it wrote while it had not been told of a job's result does not count for that. */
function pageWritten(it: Iteration): boolean {
  const since = it.phase === 'wrap' ? (it.turn?.at ?? 0) : 0;
  return it.round.paged !== undefined && it.round.paged >= since;
}

/** Asks for the page alone: `note` is why the one before was not saved. */
function pageTurn(note: string | undefined, nudges = 0): IterateTurn {
  return turnFor('main', 'page', { nudges, ...(note ? { note } : {}) });
}

/** A turn the person had spoken in is over: what it said is theirs to read, whatever else the turn was for. */
function heard(d: Draft, ev: Ended): void {
  const { it } = d;
  const at = ev.at ?? d.now;
  if (it.talk === undefined || it.talk > at) return;
  delete it.talk;
  if (ev.end.kind === 'failed') it.answered = { at, line: failureLine(ev.end.note), failed: true };
  else if (ev.end.kind === 'done' && ev.reply?.trim()) it.answered = { at, line: ev.line ?? replyLine(ev.reply) ?? '' };
}

/** Whether the turn owed was cut short, and with that everything there is to do about its end. */
function brokeOff(d: Draft, ev: Ended, turn: IterateTurn): boolean {
  if (ev.end.kind === 'stopped') {
    stopped(d, turn);
    return true;
  }
  // What was handed in stands, whatever became of the words after it.
  if (ev.end.kind === 'done' || handedIn(d.it, ev.role)) return false;
  // A turn can hang on something it left running, long after the work itself was committed: its check decides.
  if (ev.role === 'worker' && !ev.end.limit && spentRetries(d.it) && committed(d.it, ev) && !ev.dirty?.length) return false;
  troubled(d, ev.end.note, ev.end.limit === true);
  return true;
}

const spentRetries = (it: Iteration): boolean => owedOf(it).fails >= ITERATE.retryMs.length;

/** The worker's copy is past where this turn began. */
export const committed = (it: Iteration, ev: { head?: string }): boolean => ev.head !== undefined && ev.head !== jobOf(it)?.base && ev.head !== jobOf(it)?.commit;

/** What was due from it is on record. Never for the worker: what it committed before its turn broke off may be half of the job. */
export function handedIn(it: Iteration, role: Role): boolean {
  if (role === 'main') return mainPhase(it) && it.round.result !== undefined;
  const item = role === 'reviewer' ? jobOf(it) : undefined;
  return item?.verdict !== undefined && item.verdict.commit === item.commit;
}

function clearedEnded(d: Draft, ev: Ended): void {
  const clear = d.it.clear;
  delete d.it.clear;
  if (clear?.state !== 'page') return;
  if (ev.unsaved && !clear.note) {
    // Cleared now, what it wrote would be gone with the conversation.
    d.it.clear = { state: 'page', sent: false, note: ev.unsaved };
    return;
  }
  // Picked in that same turn: the round goes on with it, and is not opened again over it.
  const result = d.it.round.result;
  if (result && mainPhase(d.it)) {
    delete d.it.round.result;
    picked(d, result, true);
    if (mainPhase(d.it)) return;
  }
  if (mainPhase(d.it)) reopen(d);
  else d.it.clear = { state: 'open', sent: false };
}

/** Somebody stopped the turn: the loop does not start it again behind their back. */
function stopped(d: Draft, turn: IterateTurn): void {
  moved(d, owedOf(d.it));
  // A draft has no pause: its next one is asked for with /clear.
  if (d.it.status === 'draft') {
    delete d.it.turn;
    return;
  }
  owedOf(d.it).turn = again(d.it, turn, '/stop');
  if (d.it.status === 'running') pause(d, 'stopped');
}

function draftEnded(d: Draft, ev: Ended, turn: IterateTurn): void {
  const spent = turn.nudges >= ITERATE.nudges.main;
  if (d.it.direction.text) {
    delete d.it.turn;
    if (!ev.unsaved || spent) return;
    d.it.turn = pageTurn(ev.unsaved, turn.nudges + 1);
    moved(d, d.it);
  } else if (spent) giveUp(d, ev.reply?.trim() || 'nothing was handed in');
  else remind(d, turn, 'result', whyNot(ev));
}

/** What was not taken from a reply, for the reminder to quote. */
const whyNot = (ev: Ended): string => joined([ev.unsaved ?? '', ev.refused ?? '']);

function mainEnded(d: Draft, ev: Ended, mine: boolean): void {
  const { it } = d;
  const result = it.round.result;
  const paged = pageWritten(it) && !ev.unsaved;
  if (result && mainPhase(it)) {
    delete it.round.result;
    picked(d, result, paged, ev.unsaved);
  } else if (mine && it.phase === 'choose') {
    remind(d, turnOf(it)!, 'result', whyNot(ev));
  } else if (mine && it.phase === 'wrap') {
    wrapped(d, it.turn!, paged, ev.unsaved);
  }
  crowded(d, ev, paged);
  // Whatever is said while it rests comes after this page.
  if (it.phase === 'rest') delete it.round.paged;
}

/** Reminded once of a page that was not written, and as often as of anything else of one that could not be saved. */
function wrapped(d: Draft, turn: IterateTurn, paged: boolean, unsaved: string | undefined): void {
  const asked = turn.kind === 'page';
  if (paged || (asked && (!unsaved || turn.nudges >= ITERATE.nudges.main))) enter(d, 'rest');
  else enter(d, 'wrap', pageTurn(unsaved, asked ? turn.nudges + 1 : 0));
}

/** Clear the main agent early once its conversation is long, unless a clean one is due anyway. */
function crowded(d: Draft, ev: Ended, paged: boolean): void {
  const { it } = d;
  if ((ev.context ?? 0) < ITERATE.contextShare || it.clear) return;
  const turn = turnOf(it);
  if (turn?.role === 'main' && !turn.sent && turn.kind === 'opening') return;
  if (it.phase === 'rest' && paged) it.rest = { ...(it.rest ?? { until: d.now, why: 'quiet', at: d.now }), full: true };
  else it.clear = { state: 'page', sent: false };
}

function picked(d: Draft, result: NonNullable<Iteration['round']['result']>, paged: boolean, unsaved?: string): void {
  const { it } = d;
  if (result.kind === 'next') {
    it.nones = 0;
    delete it.rest;
    const { what, evidence, done, verify } = result;
    const item: IterateEntry = {
      n: ++it.items,
      title: titleOf(what),
      state: 'doing',
      source: 'main',
      at: d.now,
      what,
      evidence,
      done,
      verify,
      checks: 0,
      sentBack: 0,
      conflicts: 0,
      rechecks: 0,
      topics: {},
      steps: [{ what: 'work' }],
      picked: takePicking(d) ?? NO_TURNS,
    };
    return begin(d, item);
  }
  if (result.kind === 'none') {
    const wait = ITERATE.noneMs[Math.min(it.nones, ITERATE.noneMs.length - 1)]!;
    it.nones += 1;
    it.rest = { until: d.now + wait, why: 'none', at: d.now };
    log(d, { key: `r${it.round.n}`, at: d.now, outcome: 'none', title: titleOf(result.looked), ...kept('note', result.looked), picked: takePicking(d) });
  }
  if (paged) enter(d, 'rest');
  else enter(d, 'wrap', pageTurn(unsaved));
}

function workerEnded(d: Draft, ev: Ended, turn: IterateTurn, item: IterateEntry): void {
  if (ev.head === undefined) return troubled(d, 'the working copy could not be read', false);
  if (!committed(d.it, ev)) {
    if (turn.nudges >= ITERATE.nudges.worker) return drop(d, 'empty', ev.reply);
    return remind(d, turn, 'commit');
  }
  // Reminded once: what is still lying about then is not part of the commit under check.
  if (ev.dirty?.length && turn.nudge !== 'dirty' && turn.nudges < ITERATE.nudges.worker) return remind(d, turn, 'dirty', ev.dirty.slice(0, 20).join('\n'));
  stepOver(item, ev.at ?? d.now);
  toCheck(d, item, ev.head, ev.files);
}

function toCheck(d: Draft, item: IterateEntry, commit: string, files: string[] | undefined): void {
  item.commit = commit;
  if (files) item.files = files;
  delete item.verdict;
  delete item.note;
  delete item.rework;
  item.checks += 1;
  item.steps?.push({ what: 'check' });
  goOn(d, item, 'check', turnFor('reviewer', 'opening'));
}

function reviewerEnded(d: Draft, ev: Ended, turn: IterateTurn, item: IterateEntry): void {
  const at = ev.at ?? d.now;
  if (ev.head !== undefined && ev.head !== item.commit) {
    stepOver(item, at, 'moved');
    return checkAgain(d, item, ev.head, ev.files);
  }
  const v = item.verdict?.commit === item.commit ? item.verdict : undefined;
  if (!v) return remind(d, turn, 'verdict', ev.refused, ev.reply);
  if (v.verdict !== 'pass') stepOver(item, at, v.verdict, v.reason);
  if (v.verdict === 'drop') return drop(d, 'rejected', v.reason);
  if (v.verdict === 'redo') return sendBack(d, item, 'redo', v.reason);
  if (v.evidence.length > 0) {
    stepOver(item, at, undefined, v.reason);
    return goOn(d, item, 'merge');
  }
  delete item.verdict;
  remind(d, turn, 'evidence');
}

/** The commit moved on under its check. */
function checkAgain(d: Draft, item: IterateEntry, head: string, files: string[] | undefined): void {
  item.rechecks += 1;
  if (item.rechecks > ITERATE.rechecks) return drop(d, 'trouble', 'the commit kept changing while it was checked');
  toCheck(d, item, head, files);
}

function sendBack(d: Draft, item: IterateEntry, kind: 'redo' | 'broken', note: string): void {
  if (item.sentBack >= ITERATE.sentBack) return drop(d, 'rejected', note);
  item.sentBack += 1;
  item.note = clip(note, ITERATE.noteChars);
  item.redo = item.note;
  item.steps?.push({ what: 'work' });
  goOn(d, item, 'work', turnFor('worker', kind));
}

/** A reminder in the same conversation; past the last one, trouble, with what it said instead of handing in. */
function remind(d: Draft, turn: IterateTurn, why: NudgeWhy, note?: string, said?: string): void {
  if (turn.nudges >= ITERATE.nudges[turn.role]) return troubled(d, said?.trim() || 'nothing was handed in', false);
  const owed = owedOf(d.it);
  owed.turn = turnFor(turn.role, 'nudge', { nudge: why, nudges: turn.nudges + 1, ...(note ? { note } : {}) });
  moved(d, owed);
}

function resend(turn: IterateTurn): IterateTurn {
  const { at: _at, ...rest } = turn;
  return { ...rest, sent: false };
}

/** The turn to send when the last one broke off: the worker goes on, the others begin again. */
function again(it: Iteration, turn: IterateTurn, note: string): IterateTurn {
  if (!turn.sent || it.status === 'draft') return resend(turn);
  if (turn.role === 'worker') return turnFor('worker', 'nudge', { nudge: 'broke', note, nudges: turn.nudges });
  if (it.phase === 'wrap') return turn.kind === 'page' ? pageTurn(turn.note, turn.nudges) : turnFor('main', 'result');
  return turnFor(turn.role, 'opening');
}

/** A step failed. It is tried again after a wait, and given up after the last. */
function troubled(d: Draft, note: string, limit: boolean): void {
  const { it } = d;
  if (!limit && spentRetries(it)) return giveUp(d, note);
  const owed = owedOf(it);
  owed.notBefore = d.now + (limit ? ITERATE.limitMs : ITERATE.retryMs[owed.fails]!);
  if (!limit) owed.fails += 1;
  if (owed.turn) owed.turn = again(it, owed.turn, note);
  moved(d, owed);
}

function giveUp(d: Draft, note: string): void {
  const { it } = d;
  if (it.status === 'draft') {
    // The direction is there when only its page is still asked for.
    if (it.turn?.kind !== 'page') d.say.push({ kind: 'draftFailed', note: clip(note, ITERATE.noteChars) });
    delete it.turn;
    return;
  }
  if (jobOf(it)) return drop(d, 'trouble', note);
  it.troubles += 1;
  // No job to say it of, and a pause that comes of this has to say what was wrong.
  const key = `r${it.round.n}`;
  if (!it.recent.some((r) => r.key === key)) log(d, { key, at: d.now, outcome: 'trouble', title: titleOf(note), ...kept('note', note), picked: takePicking(d) });
  it.rest = { until: d.now + ITERATE.troubleRestMs, why: 'trouble', at: d.now };
  enter(d, 'rest');
}

// ── The end of a job ──

/** The job is over without reaching the shelf; the main agent is told. */
function drop(d: Draft, outcome: 'rejected' | 'empty' | 'skipped' | 'conflict' | 'trouble', note?: string): void {
  const item = jobOf(d.it);
  if (!item) return;
  d.it.troubles = outcome === 'trouble' ? d.it.troubles + 1 : outcome === 'skipped' ? d.it.troubles : 0;
  // Called off by the person, it says nothing about how the others came out.
  if (outcome !== 'skipped') fruitless(d);
  closeItem(d, item, outcome, note);
  wrap(d, item);
}

/**
 * One more that came to nothing. Each looks like an ordinary end by itself, so nothing else stops a loop
 * in which the worker answers every job with an error of its provider's, for as long as that lasts.
 */
function fruitless(d: Draft): void {
  const { it } = d;
  it.fruitless = (it.fruitless ?? 0) + 1;
  const wait = ITERATE.fruitlessMs[it.fruitless - 1];
  if (wait) it.rest = { until: d.now + wait, why: 'fruitless', at: d.now };
}

function closeItem(d: Draft, item: IterateEntry, outcome: Outcome, note?: string, landed?: string): void {
  if (outcome === 'waiting') item.steps?.push({ what: 'wait', at: d.now });
  else cutShort(item, d.now);
  record(d, item, outcome, note, landed);
  d.it.lines = d.it.lines.filter((l) => l.n !== item.n);
  if (outcome !== 'waiting') {
    takeOff(d.it, item);
    finished(d, item, outcome, note);
  } else if (item.fixed) leaveJob(d, item);
}

/** A job that nothing more happens to: its topics go, and its card says how it ended. */
function finished(d: Draft, item: IterateItem, outcome: Outcome, note?: string): void {
  const { it } = d;
  leaveJob(d, item);
  if (!item.steps) return;
  const steps = item.steps.map(({ spent: _spent, whyMore: _more, why, ...step }) => ({ ...step, ...(why ? { why: clip(why, ITERATE.stepChars) } : {}) }));
  const card: OverJob = { n: item.n, title: item.title, outcome, ...(note ? { note: clip(note, ITERATE.stepChars) } : {}), at: d.now, topics: topicIds(item), steps };
  it.over = [...(it.over ?? []), card].slice(-ITERATE.over);
}

/** No agent works in these any more: they are taken off the list as soon as nobody has them open. */
function leave(d: Draft, places: JobPlaces | undefined, n?: number): void {
  for (const role of ['reviewer', 'worker'] as const) {
    const at = places?.[role];
    if (!at || d.it.gone?.some((g) => samePlace(g.at, at))) continue;
    d.it.gone = [...(d.it.gone ?? []), { role, at, ...(n !== undefined ? { n } : {}) }];
  }
}

const leaveJob = (d: Draft, item: IterateItem, places = item.topics): void => leave(d, places, item.fixed ? undefined : item.n);

/** The main topic is another one: what hung under the last one goes, and is opened anew where it is still needed. */
function mainOpened(d: Draft, main: ConversationAddress): void {
  const { it } = d;
  const before = it.topics.main;
  it.topics = { ...it.topics, main };
  if (!before) return;
  // What was said in the topic before it is not in this one, nor are the cards of jobs that are over.
  delete it.answered;
  delete it.over;
  for (const item of it.entries) leaveJob(d, item);
  const item = jobOf(it);
  if (!item) return;
  item.topics = {};
  delete item.fixed;
}

const samePlace = (a: ConversationAddress, b: ConversationAddress): boolean => a.channel === b.channel && a.thread === b.thread;

// ── What it takes ──

/** One more turn: into the whole, and into the job, the picking or the rest that it was for. */
function used(d: Draft, ev: Extract<IterateEvent, { type: 'used' }>): void {
  const { it } = d;
  const metered = meterTurn(it.sessions ?? [], beganHere(it, ev) ? { ...ev.used, opened: true } : ev.used, d.now);
  if (!metered) return;
  const one = metered.turn;
  it.sessions = metered.sessions;
  const spent = (it.spent ??= { since: d.now, roles: {} });
  spent.roles[ev.role] = addUp([spent.roles[ev.role], one]);
  if (ev.role !== 'main') {
    const item = jobOf(it);
    if (!spentOnJob(d, ev.role, ev.n ?? (item?.fixed ? item.n : undefined), one)) spent.other = addUp([spent.other, one]);
  } else if (picking(it)) it.round.spent = addUp([it.round.spent, one]);
  else spent.other = addUp([spent.other, one]);
}

/**
 * Whether this is the first turn told of since the loop cleared that conversation. Its agent cannot say so
 * itself when the gateway went away in the middle of it: the next process only finds the conversation there.
 */
function beganHere(it: Iteration, ev: Extract<IterateEvent, { type: 'used' }>): boolean {
  if (!it.fresh?.includes(ev.role) || (ev.role !== 'main' && (ev.n === undefined || ev.n !== jobOf(it)?.n))) return false;
  it.fresh = it.fresh.filter((r) => r !== ev.role);
  if (!it.fresh.length) delete it.fresh;
  return true;
}

/** Whether the main agent's turn now is one of picking: it was asked to, or did so of itself. */
function picking(it: Iteration): boolean {
  if (it.status === 'draft' || it.status === 'ended' || !mainPhase(it)) return false;
  return it.round.result !== undefined || (it.phase === 'choose' && turnOf(it)?.sent === true);
}

/** Onto the last step the role had in it. False when the job is not known, or not its steps. */
function spentOnJob(d: Draft, role: JobRole, n: number | undefined, one: Tally): boolean {
  const { it } = d;
  const add = (steps: ReadonlyArray<Pick<JobStep, 'what' | 'spent'>> | undefined): boolean => {
    const step = steps?.filter((s) => s.what === (role === 'worker' ? 'work' : 'check')).at(-1);
    if (step) step.spent = addUp([step.spent, one]);
    return step !== undefined;
  };
  const waits = add(it.entries.find((i) => i.n === n)?.steps);
  // Taken up again, it is on record as it was before that.
  if (n !== undefined && lineOf(it, n)) return waits;
  const rec = it.recent.find((r) => r.key === String(n));
  if (!rec || !add(rec.steps)) return waits;
  d.records = [...d.records.filter((r) => r.key !== rec.key), rec];
  return true;
}

/** What picking took so far, for whatever it came to. */
function takePicking(d: Draft): Tally | undefined {
  const { spent } = d.it.round;
  delete d.it.round.spent;
  return spent;
}

/** It came to nothing that has a record: a question was asked instead, or the iteration ended. */
function pickedNothing(d: Draft): void {
  const { spent } = d.it;
  const picking = takePicking(d);
  if (spent && picking) spent.other = addUp([spent.other, picking]);
}

/** What a record says of it. */
function spentOn(item: IterateItem): JobSpent {
  return { ...(item.picked ? { picked: item.picked } : {}), ...(item.steps?.length ? { steps: item.steps } : {}) };
}

// ── What its card and its record tell of it ──

function openStep(item: IterateItem | undefined): JobStep | undefined {
  const last = item?.steps?.at(-1);
  return last?.end === undefined ? last : undefined;
}

function stepOver(item: IterateItem, end: number, bad?: JobStep['bad'], why?: string): void {
  const step = openStep(item);
  if (step) Object.assign(step, { end, ...(bad ? { bad } : {}), ...kept('why', why) });
}

/** The job is over in the middle of it. Before its agent was asked it is on from when it was due: its copy was being made ready. */
function cutShort(item: IterateEntry, now: number): void {
  const step = openStep(item);
  if (step) step.at ??= Math.max(item.startedAt ?? item.at, item.steps?.at(-2)?.end ?? 0);
  stepOver(item, now, 'cut');
}

/** Also of one that nobody said the beginning of, as in a gateway before this. */
function mergeOver(d: Draft, item: IterateItem, bad?: JobStep['bad'], why?: string): void {
  if (openStep(item)?.what !== 'merge') item.steps?.push({ what: 'merge' });
  stepOver(item, d.now, bad, why);
}

/** The person decided. A job shelved by an older version has only the time it was done. */
function waitOver(item: IterateItem, now: number): void {
  if (openStep(item)?.what === 'wait') stepOver(item, now);
  else if (item.doneAt !== undefined && !item.steps?.some((s) => s.what === 'wait')) item.steps?.push({ what: 'wait', at: item.doneAt, end: now });
}

function wrap(d: Draft, item: IterateEntry): void {
  d.it.told = String(item.n);
  // The page does not have this result yet.
  delete d.it.round.paged;
  enter(d, 'wrap', turnFor('main', 'result'));
}

/** The job on hand, when it is the one this is about and still at that. */
function mergingNow(it: Iteration, ev: { n: number; gen?: number }): IterateEntry | undefined {
  const line = lineOf(it, ev.n);
  return line?.phase === 'merge' && line.gen === ev.gen ? it.entries.find((e) => e.n === ev.n) : undefined;
}

const accepted = (it: Iteration, n: number): IterateEntry | undefined => it.entries.find((i) => i.n === n && i.shelf === 'accepted');

function mergedNow(d: Draft, item: IterateEntry, r: MergeResult): void {
  switch (r.kind) {
    case 'landed':
      mergeOver(d, item);
      if (r.old?.length) item.oldFailures = r.old;
      d.it.troubles = 0;
      delete d.it.fruitless;
      d.it.mainSha = r.sha;
      closeItem(d, item, 'landed', undefined, r.sha);
      return wrap(d, item);
    case 'ready':
      mergeOver(d, item);
      if (r.old?.length) item.oldFailures = r.old;
      return shelve(d, item, 'waiting');
    case 'blocked':
      mergeOver(d, item, r.kind, r.note);
      return shelve(d, item, r.kind, r.note);
    case 'conflict':
      mergeOver(d, item, r.kind, r.files.join(', '));
      if (item.conflicts >= ITERATE.conflicts) return drop(d, 'conflict', r.files.join(', '));
      item.conflicts += 1;
      item.base = r.main;
      item.note = clip(r.files.join(', '), ITERATE.noteChars);
      item.steps?.push({ what: 'work' });
      return goOn(d, item, 'work', turnFor('worker', 'conflict'));
    case 'broken':
      mergeOver(d, item, r.kind, r.output);
      item.base = r.main;
      return sendBack(d, item, 'broken', r.output);
    case 'moved': {
      mergeOver(d, item, 'moved');
      const passed = item.steps?.filter((s) => s.what === 'check').at(-1);
      if (passed) passed.bad = 'moved';
      return checkAgain(d, item, r.head, r.files);
    }
    default: {
      const _exhaustive: never = r;
      throw new Error(`unknown merge result: ${JSON.stringify(_exhaustive)}`);
    }
  }
}

/** A job the person took from the shelf, merged beside whatever the loop is doing. */
function mergedLater(d: Draft, item: IterateEntry, r: MergeResult): void {
  switch (r.kind) {
    case 'landed':
      mergeOver(d, item);
      takeOff(d.it, item);
      d.it.mainSha = r.sha;
      record(d, item, 'landed', undefined, r.sha);
      return finished(d, item, 'landed');
    case 'ready':
    case 'moved':
      mergeOver(d, item, r.kind === 'moved' ? r.kind : undefined);
      item.steps?.push({ what: 'wait', at: d.now });
      item.shelf = 'waiting';
      return;
    case 'blocked':
      mergeOver(d, item, r.kind, r.note);
      item.steps?.push({ what: 'wait', at: d.now });
      item.shelf = 'blocked';
      item.note = clip(r.note, ITERATE.noteChars);
      return;
    case 'conflict':
    case 'broken':
      item.shelf = 'rework';
      item.rework = r.kind;
      mergeOver(d, item, r.kind, r.kind === 'conflict' ? r.files.join(', ') : r.output);
      item.note = clip(r.kind === 'conflict' ? r.files.join(', ') : r.output, ITERATE.noteChars);
      return;
    default: {
      const _exhaustive: never = r;
      throw new Error(`unknown merge result: ${JSON.stringify(_exhaustive)}`);
    }
  }
}

function shelve(d: Draft, item: IterateEntry, state: ShelfState, note?: string): void {
  d.it.troubles = 0;
  delete d.it.fruitless;
  item.shelf = state;
  item.doneAt = d.now;
  if (note) item.note = clip(note, ITERATE.noteChars);
  else delete item.note;
  closeItem(d, item, 'waiting', note);
  item.state = 'waiting';
  toEnd(d.it, item);
  wrap(d, item);
}

function record(d: Draft, item: IterateItem, outcome: Outcome, note?: string, landed?: string): void {
  const topics = topicIds(item);
  const { added, addedMore } = item;
  log(d, {
    key: String(item.n),
    at: d.now,
    outcome,
    title: item.title,
    ...kept('note', note),
    asked: { ...askedOf(item), ...(added ? { added } : {}), ...(addedMore ? { addedMore } : {}) },
    ...(item.commit ? { commit: item.commit, ...filesKept(item.files) } : {}),
    ...(landed ? { landed } : {}),
    ...(item.sentBack ? { sentBack: item.sentBack } : {}),
    ...(item.verdict?.evidence.length ? { evidence: item.verdict.evidence } : {}),
    ...(topics.worker || topics.reviewer ? { topics } : {}),
    ...spentOn(item),
  });
}
