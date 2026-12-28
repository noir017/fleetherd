import type { ConversationAddress, TurnUsage } from '../types.js';
import {
  askedOf,
  handedAt,
  ITERATE,
  idle,
  inPlace,
  jobOf,
  knownPage,
  lineNo,
  lineOf,
  linesOf,
  needsDirection,
  outOfPlace,
  owedAt,
  owedOf,
  postOf,
  roleAt,
  settingsFor,
  settingsWith,
  several,
  topicIds,
  turnFor,
  turnOf,
  waitingItems,
  type Desk,
  type EvidenceFile,
  type FurtherLine,
  type HandIn,
  type TakenHandIn,
  type IterateAsk,
  type IterateEntry,
  type IterateItem,
  type IterateLine,
  type IterateRecord,
  type IterateRoutine,
  type IterateSettingsChange,
  type IterateTurn,
  type IterateWord,
  type Iteration,
  type JobPlaces,
  type JobRole,
  type JobText,
  type LandHold,
  type LinePhase,
  type MainDesk,
  type NudgeWhy,
  type Outcome,
  type OverJob,
  type Owed,
  type PastTopic,
  type PauseWhy,
  type Picking,
  type RecordDecision,
  type Role,
  type RoleChoice,
  type ShelfState,
} from './iterate.js';
import { failedAfter } from './iterate-after.js';
import { canSay, judged, needsCheck, unchecked } from './iterate-check.js';
import { toPick } from './iterate-due.js';
import { addEntry, addNotes, bringEntry, crossEntry, log, moveEntry, ruleOut, tellList, timeEntry, type Brought, type Draft as ListDraft } from './iterate-entries.js';
import { triedOf } from './iterate-hand-in.js';
import { byAgent, type EntryOrigin, type EntrySource } from './iterate-list.js';
import { landsItself } from './iterate-merging.js';
import { recordFacts } from './iterate-outcome.js';
import { endPicking, leavePicking, openPicking, spentPicking, takePicked } from './iterate-picking.js';
import { cameIn, clip, filesKept, kept, withAdded, type JobStep } from './iterate-record.js';
import { dropRoutine, fromNow, setRoutine, takeDue, type DueNow } from './iterate-routine.js';
import { joined, oneLine } from './iterate-text.js';
import { addDailySpent } from './iterate-tally.js';
import { addUp, meterTurn, NO_TURNS, type JobSpent, type Tally } from './iterate-usage.js';
import { budgetUntil, roomFor, roomLeft } from './iterate-when.js';
import { formatDay } from './schedule.js';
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
  | { kind: 'failed'; note: string; limit?: boolean; resetAt?: number };

export type MergeResult =
  | { kind: 'landed'; sha: string; old?: string[] }
  /** It merges and passes, and waits for the person. */
  | { kind: 'ready'; old?: string[]; hold?: LandHold }
  | { kind: 'conflict'; main: string; files: string[] }
  | { kind: 'broken'; main: string; output: string }
  /** It merges and passes, and the project could not take it. */
  | { kind: 'blocked'; note: string }
  /** The worker's copy is past the commit that was checked: that check counts for nothing. */
  | { kind: 'moved'; head: string; files?: string[] };

export type IterateEvent =
  // The person's.
  | { type: 'start' }
  | { type: 'pause'; note?: string }
  | { type: 'resume' }
  | { type: 'end' }
  /** Do not wait any longer, and look for jobs now, whatever the settings say of that; with a number that job alone goes on. */
  | { type: 'go'; n?: number; tz?: string }
  /** The person clears the main agent's talk with them, or has a draft begun again; `done`: with `/clear`, which did it already. Answer: `renewed`. */
  | { type: 'clear'; done?: true }
  /** `n` here and below, for one of a job's two desks: that job. Without it the one there is; where there are several it is none. */
  | { type: 'skip'; n?: number; reason?: string; byAgent?: true }
  | { type: 'accept'; n: number }
  | { type: 'refuse'; n: number; reason: string; byAgent?: true }
  /** Not as it is: one that waits for the person goes back to its worker with what they say. */
  | { type: 'back'; n: number; text: string; byAgent?: true }
  | { type: 'direction'; text: string }
  /** The answer to a suggested direction; any other question is put aside. */
  | { type: 'dismiss'; ask: number; agree: boolean }
  /** One more on the list, in their words (or already written out); `at`: not to be begun before that. */
  | { type: 'add'; text?: string; job?: JobText; at?: number; source?: EntrySource; origin?: EntryOrigin }
  /** … said of one that is on it, or taken back. */
  | { type: 'when'; n: number; at: number | null }
  /** Under an id that is there already it is changed. */
  | { type: 'routine'; routine: Omit<IterateRoutine, 'since' | 'last'> }
  | { type: 'routineDrop'; id: string }
  /** To right before another; `null` for the end; `'first'` for the front. */
  | { type: 'move'; n: number; before: number | null | 'first' }
  | { type: 'cross'; n: number; reason?: string; byAgent?: true }
  /** Whether that one is checked: also of one under way, whose check is called off with it. */
  | { type: 'verify'; n: number; need: boolean }
  /** `tz`: the zone the day is counted in; UTC without one. */
  | { type: 'settings'; name?: string; settings?: IterateSettingsChange; roles?: Partial<Record<Role, RoleChoice>>; tz?: string }
  /** Their command for once work is in, once more: the last run did not go through. */
  | { type: 'after' }
  /** `over`: said in the topic of a job that nobody works on any more. */
  | { type: 'said'; role: Desk; n?: number; text: string; over?: { n?: number } }
  /** Another agent's message is with the main agent: none of the person's words, and no answer to what they were asked. */
  | { type: 'passed' }
  // The agents'.
  /** `from`: where the main agent is that hands it in; the other two have one desk each. */
  | { type: 'handIn'; hand: TakenHandIn; from?: MainDesk; n?: number; evidence?: EvidenceFile[] }
  | {
      type: 'ended';
      role: Desk;
      n?: number;
      end: TurnEndFact;
      /** When it ended, which is a little before it is reported here. */
      at?: number;
      /** main, pick: the page, when that could be read. */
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
      /** pick: what of the blocks its reply ended with was taken, as each was answered, and what was not and why. */
      took?: string[];
      wrong?: string[];
    }
  // The gateway's own.
  /** The result of a scheduled task the person connected. */
  | ({ type: 'bring' } & Brought)
  /** Right before the message to whoever picks is put together, each time it is. */
  | { type: 'tell' }
  /** `n`: the job the worker's and the checker's are for, or the number of the picking. */
  | { type: 'opened'; topics: Partial<Record<Desk, ConversationAddress>>; n?: number }
  /** Topics of jobs that are over are off the list. */
  | { type: 'cleared'; topics: readonly ConversationAddress[] }
  /** The conversation at that desk was cleared, and its message goes out next; in the main topic the person's next one, whenever that is. */
  | { type: 'renewed'; role: Desk; n?: number }
  /** What the person said in the main topic is with its agent, and before it how things stand; `lost`: it turned out not to be. */
  | { type: 'briefed'; lost?: true }
  /** A turn of one of its agents is over; `n` is the job whose topic it was in, or the picking. It may come after that has ended, from the turn that was stopped for it. */
  | { type: 'used'; role: Desk; n?: number; used: TurnUsage; tz?: string }
  /** The conversation of an agent that owes an answer was cleared by hand: it no longer knows what it was told. */
  | { type: 'forgot'; role: Exclude<Desk, 'main'>; n?: number }
  | { type: 'sent'; gen: number; at?: number }
  /** Have jobs picked; `may`: what may be found, where that is limited. */
  | { type: 'pick'; may?: Pick<Picking, 'room' | 'look'> }
  /** Something has come due (iterate-routine.ts `dueNow`). */
  | { type: 'due'; due: DueNow }
  /** Job `n` is taken up, on a line that is free. */
  | { type: 'begin'; n: number }
  | { type: 'prepared'; gen: number; base: string }
  /** Job `n` is being put on the latest commit: the one on hand, or without a `gen` one the person took. */
  | { type: 'merging'; n: number; gen?: number }
  | { type: 'merged'; n: number; gen?: number; result: MergeResult }
  /** What waits for the person, at that commit, does not go onto the project's latest one any more. `because`: what came in there since. */
  | { type: 'collides'; n: number; commit: string; files: string[]; because?: string[] }
  | { type: 'trouble'; gen: number; note: string; limit?: boolean; resetAt?: number }
  /** Another step in the same quota pool probed and hit the limit again: defer to the same next time without counting a try. */
  | { type: 'quotaDefer'; role: Desk; n?: number; until: number; known?: true }
  /** Another step in the same quota pool proved quota recovered: clear only the quota wait. */
  | { type: 'quotaClear'; role: Desk; n?: number }
  | { type: 'problem'; why: 'foreign' | 'agent' | 'topic'; note?: string }
  | { type: 'main'; sha: string }
  /** The page of what was found out was changed, and not by the main agent. */
  | { type: 'page'; text: string }
  /** … written by the main agent, with the command or in a block. */
  | { type: 'wrote'; text: string; by: MainDesk }
  /** The main agent was shown the page, whole. */
  | { type: 'saw'; text: string; by: MainDesk }
  /** The status page of before there was a list, as it is on the project's machine, is in the copy that is kept of it; `empty`: there is none. */
  | { type: 'kept'; empty: boolean }
  | { type: 'carded'; day: string }
  /** The person's command for once work is in is started next. */
  | { type: 'afterBegun' }
  /** … and is over. Without the one before it could not be started at all. */
  | { type: 'afterOver'; ok: boolean; note?: string };

/** What the topic is told, in words made by `sayText`. */
export type Say =
  | { kind: 'ask'; ask: IterateAsk }
  | { kind: 'paused'; why: PauseWhy; note?: string; count?: number }
  /** Nobody is waited for any more: the person writes the direction, or asks again. */
  | { kind: 'draftFailed'; note: string }
  /** Of an iteration that has ended, which has nothing to pause. */
  | { kind: 'afterFailed'; note: string }
  /** In place, where nothing else is begun until the person has said what becomes of that job: it is done, or with a `note` it got no further. */
  | { kind: 'held'; n: number; title: string; note?: string };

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
    if (d.it.status !== 'draft' || (!d.it.direction.text && needsDirection(d.it))) return;
    d.it.status = 'running';
    // What the draft was unsure of: the person has been through the page.
    d.it.asks = [];
    nothingAsked(d.it);
    fromNow(d.it, d.now);
    // Otherwise it is a matter of the time.
    if (!d.it.settings.look && !d.it.settings.hours) openPicking(d);
  },
  pause: (d, ev) => {
    if (d.it.status === 'running') pause(d, 'person', ev.note);
  },
  resume,
  end: (d) => {
    for (const { n } of d.it.lines) {
      const item = jobOf(d.it, n)!;
      if (item.passed) giveBack(d, item, item.passed);
      else closeItem(d, item, 'skipped');
    }
    for (const item of d.it.entries) if (item.passed) giveBack(d, item, item.passed);
    endPicking(d, 'skipped');
    d.it.status = 'ended';
    delete d.it.pause;
    nothingAsked(d.it);
    waitNoMore(d.it);
  },
  go: (d, ev) => {
    if (ev.n !== undefined) return goesOn(lineOf(d.it, ev.n));
    for (const owed of allOwed(d.it)) {
      delete owed.notBefore;
      delete owed.limit;
    }
    if (d.it.status !== 'running') return;
    waitNoMore(d.it);
    if (!d.it.pick && toPick(d.it) && budgetUntil(d.it, ev.tz ?? 'UTC', d.now) === undefined) openPicking(d, d.it.settings.look ? { room: roomFor(d.it) } : {});
  },
  clear: (d, ev) => {
    const drafts = d.it.status === 'draft';
    if (ev.done || !drafts) delete d.it.talk;
    if (drafts) {
      delete d.it.notBefore;
      delete d.it.limit;
      d.it.turn = turnFor('main', 'draft');
    } else d.it.chat = 'clear';
  },
  skip: (d, ev) => {
    const item = onLine(d.it, ev.n);
    if (!item) return;
    if (ev.reason && !ev.byAgent) said(d, { at: d.now, text: ev.reason, about: { kind: 'item', n: item.n } });
    drop(d, item, 'skipped', ev.reason);
  },
  accept: (d, ev) => {
    const item = waitingItems(d.it).find((i) => i.n === ev.n);
    if (!item) return;
    waitOver(item, d.now);
    if (inPlace(d.it)) return doneHere(d, item, item.shelf === 'blocked' ? 'bypassed' : 'accepted');
    const out = outOfPlace(d.it.settings, item.files);
    const unverified = needsCheck(d.it.settings, item) && item.verdict?.verdict !== 'pass';
    if (item.shelf === 'blocked' && (out.length > 0 || unverified)) {
      const kind = out.length > 0 ? 'outside' : 'redo';
      const why = out.length > 0 ? out.join(', ') : (redoReasonOf(item) ?? item.note ?? '');
      const note = clip(why, ITERATE.noteChars);
      Object.assign(item, { shelf: 'rework', rework: kind, note, ...(kind === 'redo' ? { redo: note } : {}), sentBack: 0, conflicts: 0, rechecks: 0 });
      if (item.commit) item.passed = { commit: item.commit, ...(item.files ? { files: item.files } : {}), ...(item.verdict ? { verdict: item.verdict } : {}), why: note };
      for (const key of ['verdict', 'accepted', 'doneAt'] as const) delete item[key];
      return;
    }
    item.shelf = 'accepted';
    item.accepted = true;
    delete item.note;
  },
  refuse: (d, ev) => {
    const item = waitingItems(d.it).find((i) => i.n === ev.n);
    if (!item) return;
    if (!ev.byAgent) said(d, { at: d.now, text: ev.reason, about: { kind: 'item', n: item.n } });
    waitOver(item, d.now);
    takeOff(d.it, item);
    record(d, item, 'refused', ev.reason, undefined, 'refused');
    finished(d, item, 'refused', ev.reason, 'refused');
    if (d.it.rest?.why === 'none') delete d.it.rest;
  },
  back: (d, ev) => {
    const item = waitingItems(d.it).find((i) => i.n === ev.n);
    if (!item) return;
    if (!ev.byAgent) said(d, { at: d.now, text: ev.text, role: 'worker', about: { kind: 'item', n: item.n } });
    waitOver(item, d.now);
    Object.assign(item, withAdded(item, ev.text), { shelf: 'rework', rework: 'back', note: clip(ev.text, ITERATE.noteChars), redo: clip(ev.text, ITERATE.noteChars), sentBack: 0, conflicts: 0, rechecks: 0 });
    // Should nothing come of it they have this one again, which they could have taken.
    if (item.commit && !inPlace(d.it)) item.passed = { commit: item.commit, ...(item.files ? { files: item.files } : {}), ...(item.verdict ? { verdict: item.verdict } : {}), why: item.note! };
    for (const key of ['verdict', 'accepted', 'doneAt'] as const) delete item[key];
  },
  pick: (d, ev) => {
    if (d.it.status === 'running' && !d.it.pick) openPicking(d, ev.may);
  },
  due: (d, ev) => takeDue(d, ev.due),
  begin: (d, ev) => {
    const item = d.it.entries.find((e) => e.n === ev.n && (e.state === 'queued' || e.shelf === 'rework'));
    if (d.it.status === 'running' && d.it.lines.length < linesOf(d.it) && item) begin(d, item);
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
  add: (d, ev) =>
    void addEntry(d, {
      source: ev.source ?? 'person',
      ...(ev.job ? { job: ev.job } : asGiven(d.it, ev.text ?? '')),
      ...(ev.at !== undefined ? { notBefore: ev.at } : {}),
      ...(ev.origin ? { origin: ev.origin } : {}),
    }),
  bring: (d, ev) => {
    if (d.it.status !== 'ended') bringEntry(d, ev);
  },
  when: (d, ev) => void timeEntry(d, ev.n, ev.at),
  routine: (d, ev) => setRoutine(d, ev.routine),
  routineDrop: (d, ev) => dropRoutine(d, ev.id),
  tell: tellList,
  move: (d, ev) => void moveEntry(d, ev.n, ev.before === null ? 'last' : ev.before === 'first' ? 'first' : { before: ev.before }),
  cross: (d, ev) => {
    if (crossEntry(d, ev.n, ev.reason) && ev.reason && !ev.byAgent) said(d, { at: d.now, text: ev.reason, about: { kind: 'item', n: ev.n } });
  },
  verify: (d, ev) => {
    const item = d.it.entries.find((e) => e.n === ev.n);
    if (!item || !canSay(d.it, item)) return;
    item.check = { need: ev.need, by: 'person' };
    checkOrNot(d, item);
  },
  settings: (d, ev) => {
    if (ev.name) d.it.name = ev.name;
    const [was, looked] = [cronOf(d.it), JSON.stringify(d.it.settings.look)];
    d.it.settings = settingsFor(d.it.project, settingsWith(d.it.settings, ev.settings));
    const cron = cronOf(d.it);
    if (cron === undefined) delete d.it.looks;
    else if (cron !== was) d.it.looks = { since: d.now };
    if (d.it.pick && JSON.stringify(d.it.settings.look) !== looked) {
      const { room: _room, ...pick } = d.it.pick;
      const room = roomLeft(d.it, ev.tz ?? 'UTC', d.now);
      d.it.pick = { ...pick, ...(room !== undefined ? { room } : {}) };
    }
    if (!d.it.settings.after && d.it.after?.ran === undefined) delete d.it.after;
    d.it.roles = { ...d.it.roles, ...ev.roles };
    for (const { n } of d.it.lines) checkOrNot(d, d.it.entries.find((e) => e.n === n));
  },
  said: (d, ev) => {
    // Where jobs are picked it is the main agent they talk to: whoever picks next hears of it.
    if (ev.role === 'pick') {
      d.it.lastSaidAt = d.now;
      return said(d, { at: d.now, text: ev.text });
    }
    if (ev.role !== 'main' && ev.over) {
      const { n } = ev.over;
      return said(d, { at: d.now, text: ev.text, role: ev.role, ...(n !== undefined ? { about: { kind: 'item', n } } : {}) });
    }
    if (ev.role !== 'main') {
      const item = onLine(d.it, ev.n);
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
  passed: (d) => {
    d.it.talk = d.now;
  },
  handIn: (d, ev) => takeHandIn(d, ev.hand, ev),
  ended,
  opened: (d, ev) => {
    const { main, pick, ...job } = ev.topics;
    if (main) mainOpened(d, main);
    if (pick) pickOpened(d, pick, ev.n);
    if (!job.worker && !job.reviewer) return;
    const item = ev.n === undefined ? undefined : jobOf(d.it, ev.n);
    // Called off while it was being opened.
    if (!item) return leave(d, job, ev.n);
    // The check's hangs under the worker's: with that gone, under nothing.
    const replaced = job.worker ? item.topics : { reviewer: item.topics?.reviewer };
    rememberJobPrior(item, replaced, d.now);
    leaveJob(d, item, replaced);
    item.topics = job.worker ? job : { ...item.topics, ...job };
    if (job.worker) delete item.fixed;
  },
  cleared: (d, ev) => {
    d.it.gone = d.it.gone?.filter((g) => !ev.topics.some((a) => samePlace(a, g.at)));
    if (!d.it.gone?.length) delete d.it.gone;
  },
  sent: (d, ev) => {
    const owed = owedAt(d.it, ev.gen);
    if (!owed?.turn) return;
    const at = ev.at ?? d.now;
    owed.turn = { ...owed.turn, sent: true, at };
    const line = d.it.lines.find((l) => l === owed);
    const step = line && openStep(jobOf(d.it, line.n));
    if (step) step.at ??= at;
  },
  renewed: (d, ev) => {
    const post = postOf(ev.role, lineNo(onLine(d.it, ev.n)));
    d.it.fresh = [...(d.it.fresh ?? []).filter((r) => r !== post), post];
    if (ev.role !== 'main') return;
    d.it.mainSince = d.now;
    if (d.it.status === 'draft') return;
    // What it had seen of the page is gone.
    d.it.pageSeen = { ...d.it.pageSeen, main: '' };
    // Not when their words got there in the middle of it: those went with how things stand already.
    if (d.it.chat === 'clear') d.it.chat = 'brief';
  },
  briefed: (d, ev) => {
    if (ev.lost) d.it.chat ??= 'brief';
    else delete d.it.chat;
  },
  used,
  forgot: (d, ev) => {
    const owed = owedOf(d.it, ev.role, onLine(d.it, ev.n)?.n ?? 0);
    if (owed?.turn?.role !== ev.role || !owed.turn.sent) return;
    owed.turn = resend(owed.turn);
    moved(d, owed);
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
    // … also when it was called off for a check: there is nothing left to be checked for.
    const late = ev.result.kind === 'landed' && lineOf(d.it, ev.n)?.phase === 'check' ? d.it.entries.find((e) => e.n === ev.n) : undefined;
    if (late) {
      cutShort(late, d.now);
      return mergedNow(d, late, ev.result);
    }
    // Called off in the moment between the push and its answer: it is in all the same, and the log has to say so.
    // One that is still on the list is found to be in when it is merged next.
    const rec = d.it.entries.some((e) => e.n === ev.n) ? undefined : d.it.recent.find((r) => r.key === String(ev.n));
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
    owesAfter(d, ev.n, ev.result.sha, rec.unchecked ? 'nobody' : 'checked');
  },
  collides: (d, ev) => {
    const item = d.it.entries.find((i) => i.n === ev.n && i.shelf === 'waiting' && i.commit === ev.commit);
    if (!item || d.it.status !== 'running') return;
    waitOver(item, d.now);
    const files = ev.files.join(', ');
    const why = ev.because?.length ? `${files} (${ev.because.join('; ')})` : files;
    item.passed = { commit: ev.commit, ...(item.files ? { files: item.files } : {}), ...(item.verdict ? { verdict: item.verdict } : {}), why };
    toRedo(d, item, 'conflict', files, why);
    // Whatever it had met with on its way to the person: that round is over.
    item.conflicts = 0;
  },
  trouble: (d, ev) => {
    const owed = owedAt(d.it, ev.gen);
    if (owed) troubled(d, owed, ev.note, ev.limit === true, ev.resetAt);
  },
  quotaDefer: (d, ev) => {
    const owed = owedOf(d.it, ev.role, ev.n);
    if (!owed || owed.turn?.sent !== false || owed.limit?.why !== 'quota') return;
    const prev = owed.limit;
    const unknownMs = unknownLimitMs(prev, d.now);
    owed.notBefore = ev.until;
    owed.limit = {
      why: 'quota',
      since: prev.since,
      tries: prev.tries,
      until: ev.until,
      at: d.now,
      ...(unknownMs > 0 ? { unknownMs } : {}),
      ...(ev.known ? { known: true as const } : {}),
    };
  },
  quotaClear: (d, ev) => {
    const owed = owedOf(d.it, ev.role, ev.n);
    if (owed?.limit?.why !== 'quota') return;
    delete owed.limit;
    if (owed.turn?.sent === false) delete owed.notBefore;
  },
  problem: (d, ev) => {
    // Paused already, the person still has to hear of commits that went around it: they are reported once.
    if (d.it.status === 'running' || (d.it.status === 'paused' && ev.why === 'foreign')) pause(d, ev.why, ev.note);
  },
  main: (d, ev) => {
    d.it.mainSha = ev.sha;
  },
  page: (d, ev) => pageIs(d, ev.text),
  wrote: (d, ev) => {
    pageIs(d, ev.text, ev.by);
    // Boiled down, or thrown away for something new: either way there is a copy.
    delete d.it.oldPage;
  },
  saw: (d, ev) => {
    d.it.pageSeen = { ...d.it.pageSeen, [ev.by]: ev.text };
  },
  kept: (d, ev) => {
    if (ev.empty) delete d.it.oldPage;
    else if (d.it.oldPage) d.it.oldPage = 'kept';
  },
  carded: (d, ev) => {
    d.it.card = { day: ev.day, at: d.now };
  },
  after: (d) => {
    const last = failedAfter(d.it);
    if (last && d.it.settings.after) d.it.after = { ...last, at: d.now };
  },
  afterBegun: (d) => {
    if (d.it.after) d.it.after.ran = d.now;
  },
  afterOver,
};

const cronOf = ({ settings: { look } }: Iteration): string | undefined => (look?.when === 'cron' ? look.cron : undefined);

// ── Moving on ──

/** In the main topic. */
function nothingAsked(it: Iteration): void {
  delete it.turn;
  delete it.notBefore;
  delete it.limit;
  it.fails = 0;
  it.gen = 0;
}

/** The job an event is of, while it is under way. One that does not say is of the only one there is, or of the one that has the topics every job had. */
function onLine(it: Iteration, n: number | undefined): IterateEntry | undefined {
  if (n !== undefined) return jobOf(it, n);
  const all = it.lines.flatMap((l) => jobOf(it, l.n) ?? []);
  return all.length === 1 ? all[0] : all.find((e) => e.fixed);
}

/** A line that was stopped, or that waits before it tries again, does not any longer. */
function goesOn(line: IterateLine | undefined): void {
  if (!line) return;
  delete line.stopped;
  delete line.notBefore;
  delete line.limit;
}

/** Whoever something may be asked of. */
const allOwed = (it: Iteration): Owed[] => [it, ...(it.pick ? [it.pick] : []), ...it.lines];

function waitNoMore(it: Iteration): void {
  delete it.rest;
  delete it.slow;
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
  delete owed.limit;
  moved(d, owed);
}

/** What was on its way for it is for nobody now. */
function moved(d: Draft, owed: Owed): void {
  owed.gen = ++d.it.gens;
}

/** A line takes it up. One the person took and that has to be done over goes on in its topics, but for one that is being taken off the list. */
function begin(d: Draft, item: IterateEntry): void {
  const { it } = d;
  const line = freeLine(it, item);
  if (item.shelf === 'rework') {
    delete item.shelf;
    // Its agents had the copies of another line, which is another's by now.
    if (line !== lineNo(item)) {
      rememberJobPrior(item, item.topics, d.now);
      leaveJob(d, item);
    }
    const { worker, reviewer } = item.topics ?? {};
    const going = (a: ConversationAddress | undefined): boolean => a !== undefined && it.gone?.some((g) => samePlace(g.at, a)) === true;
    item.topics = worker && !going(worker) ? { worker, ...(reviewer && !going(reviewer) ? { reviewer } : {}) } : {};
    delete item.fixed;
  } else {
    item.topics = {};
    // Nobody picked it: a person wrote all of it.
    item.picked ??= NO_TURNS;
  }
  item.steps = [...(item.steps ?? []), { what: 'work' }];
  item.state = 'doing';
  item.startedAt = d.now;
  if (line === 1) delete item.line;
  else item.line = line;
  toEnd(it, item);
  const under: IterateLine = { n: item.n, phase: 'prepare', fails: 0, gen: 0 };
  it.lines = [...it.lines, under];
  // There is nothing to get ready in the project itself.
  if (!inPlace(it)) return moved(d, under);
  item.base = '';
  goOn(d, item, 'work', turnFor('worker', item.rework ?? 'opening'));
}

/** The line a job is taken up on: where it was before, or else the first that is free. */
function freeLine(it: Iteration, item: IterateEntry): 1 | FurtherLine {
  const taken = it.lines.map((l) => lineNo(jobOf(it, l.n)));
  const free = ([1, 2, 3] as const).filter((no) => no <= linesOf(it) && !taken.includes(no));
  return free.find((no) => no === lineNo(item)) ?? free[0]!;
}

/** Those that wait stand in the order they got done, and what is under way after them. */
function toEnd(it: Iteration, item: IterateEntry): void {
  it.entries = [...it.entries.filter((e) => e.n !== item.n), item];
}

function takeOff(it: Iteration, item: IterateEntry): void {
  it.entries = it.entries.filter((e) => e.n !== item.n);
}

function resume(d: Draft): void {
  const it = d.it;
  if (it.status !== 'paused' && it.status !== 'ended') return;
  it.status = 'running';
  delete it.pause;
  delete it.slow;
  for (const owed of allOwed(it)) {
    delete owed.notBefore;
    delete owed.limit;
    owed.fails = 0;
  }
  it.lines.forEach(goesOn);
  it.troubles = 0;
  delete it.fruitless;
  fromNow(it, d.now);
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
const LOST: ReadonlySet<Outcome> = new Set(['rejected', 'empty', 'unneeded', 'conflict', 'trouble']);

/** What holds after every event: the pauses that come from counting. */
function settle(d: Draft): void {
  const { it } = d;
  const waiting = waitingItems(it).length;
  if (it.status === 'running' && it.troubles >= ITERATE.troubles) pause(d, 'errors', lately(it, it.troubles), it.troubles);
  if (it.status === 'running' && (it.fruitless ?? 0) > ITERATE.fruitlessMs.length) pause(d, 'fruitless', lately(it, it.fruitless!), it.fruitless);
  if (it.status === 'running' && waiting >= ITERATE.shelfMax && idle(it)) pause(d, 'shelf', undefined, waiting);
  else if (it.status === 'paused' && it.pause?.why === 'shelf' && waiting < ITERATE.shelfMax) resume(d);
}

// ── What is handed in ──

function takeHandIn(d: Draft, hand: TakenHandIn, { from = 'pick', n, evidence = [] }: Pick<Extract<IterateEvent, { type: 'handIn' }>, 'from' | 'n' | 'evidence'>): void {
  const { it } = d;
  switch (hand.kind) {
    case 'next':
    case 'none':
      return takePicked(d, hand);
    case 'decline':
    case 'add':
      return from === 'pick' ? takePicked(d, hand) : takeTalked(d, hand);
    case 'move':
      return void moveEntry(d, hand.n, hand.to);
    case 'pause':
      return it.status === 'running' ? pause(d, 'main', hand.why && clip(hand.why, ITERATE.noteChars)) : undefined;
    case 'ask':
      return asks(d, hand, from);
    case 'unneeded':
    case 'done':
    case 'verdict':
      return takeOfJob(d, onLine(it, n), hand, evidence);
    default: {
      const _exhaustive: never = hand;
      throw new Error(`unknown hand-in: ${JSON.stringify(_exhaustive)}`);
    }
  }
}

/** What its worker or its checker says of a job. */
function takeOfJob(d: Draft, item: IterateEntry | undefined, hand: Extract<TakenHandIn, { kind: 'unneeded' | 'done' | 'verdict' }>, evidence: EvidenceFile[]): void {
  if (hand.kind === 'unneeded') return unneeded(d, item, hand.why);
  if (!item) return;
  if (hand.kind === 'done') {
    item.handed = { n: (item.handed?.n ?? 0) + 1, text: clip(hand.text, ITERATE.fieldChars) };
    return;
  }
  if (!item.commit) return;
  item.verdict = { commit: item.commit, verdict: hand.verdict, reason: hand.reason, evidence, at: d.now };
  addNotes(d, hand.notes ?? []);
}

/** From the topic where the main agent talks with the person: no picking has it, and what comes of it is on the list at once. */
function takeTalked(d: Draft, hand: Extract<HandIn, { kind: 'decline' | 'add' }>): void {
  if (hand.kind === 'add') addEntry(d, { source: 'main', ...(hand.job ? { job: hand.job } : asGiven(d.it, hand.text ?? '')) });
  else if (hand.n === undefined) ruleOut(d, hand);
  else crossEntry(d, hand.n, hand.why);
}

/** A sentence for the list. In place it is the job as it stands; elsewhere it is written out first. */
const asGiven = (it: Iteration, text: string): { words: string } | { job: JobText } => (inPlace(it) ? { job: { what: text, evidence: '', done: '', verify: '' } } : { words: text });

function asks(d: Draft, hand: Extract<HandIn, { kind: 'ask' }>, from: MainDesk): void {
  const { it, now } = d;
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
  if (from === 'pick' && it.pick) Object.assign(it.pick, { took: 'now', asked: true });
}

/**
 * Its worker looked, and there is nothing to change: over without a check. Of a job an agent picked that is one
 * more that came to nothing; what the person asked for may well be so already.
 */
function unneeded(d: Draft, item: IterateEntry | undefined, why: string): void {
  if (!item) return;
  d.it.troubles = 0;
  if (byAgent(item)) fruitless(d);
  if (item.passed) return giveBack(d, item, item.passed, why);
  stepOver(item, d.now);
  closeItem(d, item, 'unneeded', why);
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
  if (ev.page) pageLeft(d, ev.page, ev.role === 'pick' ? 'pick' : 'main');
  if (ev.role === 'main') heard(d, ev);
  if (it.status === 'ended') return;
  const job = ev.role === 'worker' || ev.role === 'reviewer' ? onLine(it, ev.n) : undefined;
  const [owed, turn] = [owedOf, turnOf].map((of) => of(it, ev.role, job?.n ?? 0)) as [Owed | undefined, IterateTurn | undefined];
  const mine = turn?.sent === true;
  if (mine && owed && brokeOff(d, ev, owed, turn, job)) return;
  if (it.status === 'draft') return mine ? draftEnded(d, ev, turn) : undefined;
  if (ev.role === 'pick') pickEnded(d, ev, turn);
  else if (mine && job) jobEnded(d, ev, turn, job);
}

function jobEnded(d: Draft, ev: Ended, turn: IterateTurn, item: IterateEntry): void {
  const line = lineOf(d.it, item.n);
  if (!line) return;
  if (ev.role === 'worker') workerEnded(d, ev, line, turn, item);
  else reviewerEnded(d, ev, line, turn, item);
}

// ── The page of what was found out ──

/** What is on it now. At each desk it stays known what was seen there: whatever is written there may replace only that. */
function pageIs(d: Draft, text: string, by?: MainDesk): void {
  const { it } = d;
  it.pageSeen = { main: knownPage(it, 'main'), pick: knownPage(it, 'pick'), ...(by ? { [by]: text } : {}) };
  it.page = { text, at: d.now };
}

/** The page as it is after a turn of the main agent's. Changed there, it was the agent, straight in the file. */
function pageLeft(d: Draft, page: NonNullable<Ended['page']>, by: MainDesk): void {
  const { it } = d;
  if (page.changed) pageIs(d, page.text, by);
  else if (it.page?.text === page.text) it.page.at = d.now;
}

/** Asks for the page alone: `note` is why the one before was not saved. */
function pageTurn(note: string, nudges: number): IterateTurn {
  return turnFor('main', 'page', { nudges, note });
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
function brokeOff(d: Draft, ev: Ended, owed: Owed, turn: IterateTurn, job: IterateEntry | undefined): boolean {
  if (ev.end.kind === 'stopped') {
    stopped(d, owed, turn);
    return true;
  }
  // What was handed in stands, whatever became of the words after it.
  if (ev.end.kind === 'done' || handedIn(d.it, ev.role, job?.n)) {
    finishLimit(d, ev, owed, job);
    return false;
  }
  // A turn can hang on something it left running, long after the work itself was committed: its check decides. Without one nobody can say whether it is all there.
  const tried = ev.role === 'worker' && !ev.end.limit && spentRetries(owed) ? job : undefined;
  if (tried && needsCheck(d.it.settings, tried) && committed(tried, ev) && !ev.dirty?.length) return false;
  troubled(d, owed, ev.end.note, ev.end.limit === true, ev.end.resetAt);
  return true;
}

const spentRetries = (owed: Owed): boolean => owed.fails >= ITERATE.retryMs.length;

function finishLimit(d: Draft, ev: Ended, owed: Owed, job: IterateEntry | undefined): void {
  const interrupted = ev.end.kind === 'done' && !handedIn(d.it, ev.role, job?.n) && ev.at === undefined && !ev.reply;
  if (interrupted && owed.limit) delete owed.notBefore;
  else delete owed.limit;
}

/** The worker's copy is past where this turn began. */
export const committed = (job: Pick<IterateItem, 'base' | 'commit'> | undefined, ev: { head?: string }): boolean => Boolean(ev.head) && ev.head !== job?.base && ev.head !== job?.commit;

/** Its worker said that it is done, and that is not under check yet. */
const isDone = (item: IterateItem | undefined): boolean => item?.handed !== undefined && handedAt(item) !== item.commit;

/** What was due from it is on record. For the worker only what it said in so many words: what it committed before its turn broke off may be half of the job. */
export function handedIn(it: Iteration, desk: Desk, n?: number): boolean {
  if (desk === 'pick') return it.pick?.took !== undefined;
  if (desk === 'worker') return isDone(jobOf(it, n));
  const item = desk === 'reviewer' ? jobOf(it, n) : undefined;
  return item?.verdict !== undefined && item.verdict.commit === item.commit;
}

/** Somebody stopped the turn: the loop does not start it again behind their back. */
function stopped(d: Draft, owed: Owed, turn: IterateTurn): void {
  moved(d, owed);
  // A draft has no pause: its next one is asked for with /clear.
  if (d.it.status === 'draft') {
    delete d.it.turn;
    return;
  }
  owed.turn = again(d.it, turn, '/stop');
  const line = several(d.it) ? d.it.lines.find((l) => l === owed) : undefined;
  if (line) line.stopped = true;
  else if (d.it.status === 'running') pause(d, 'stopped');
}

function draftEnded(d: Draft, ev: Ended, turn: IterateTurn): void {
  const spent = turn.nudges >= ITERATE.nudges.main;
  if (d.it.direction.text) {
    delete d.it.turn;
    if (!ev.unsaved || spent) return;
    d.it.turn = pageTurn(ev.unsaved, turn.nudges + 1);
    moved(d, d.it);
  } else if (spent) giveUp(d, d.it, ev.reply?.trim() || 'nothing was handed in');
  // What was not taken from its reply, for the reminder to quote.
  else remind(d, d.it, turn, 'result', { note: joined([ev.unsaved ?? '', ev.refused ?? '']) });
}

/**
 * Over once something was handed in and all of it was taken. What was not is asked for again, and only that; past the
 * last reminder the rest stands by itself. It may have been handed in by a turn nobody asked for: something the agent
 * had left running woke it before the reminder went out.
 */
function pickEnded(d: Draft, ev: Ended, turn: IterateTurn | undefined): void {
  const { pick } = d.it;
  if (!pick || !turn || (!turn.sent && pick.took !== 'now')) return;
  const wrong = ev.wrong ?? [];
  if (pick.took && (!wrong.length || turn.nudges >= ITERATE.nudges.pick)) return endPicking(d, 'done', ev.reply?.trim());
  if (pick.took) pick.took = 'before';
  remind(d, pick, turn, 'result', { ...(wrong.length ? { wrong } : {}), ...(ev.took?.length ? { took: ev.took } : {}) }, ev.reply);
}

function workerEnded(d: Draft, ev: Ended, line: IterateLine, turn: IterateTurn, item: IterateEntry): void {
  if (ev.head === undefined) return troubled(d, line, 'the working copy could not be read', false);
  if (!committed(item, ev)) {
    if (turn.nudges >= ITERATE.nudges.worker) {
      if (item.commit && !inPlace(d.it)) return reworkStalled(d, item, ev);
      return drop(d, item, 'empty', ev.reply);
    }
    return remind(d, line, turn, 'commit');
  }
  // Reminded once: what is still lying about then is not part of the commit under check.
  if (ev.dirty?.length && turn.nudge !== 'dirty' && turn.nudges < ITERATE.nudges.worker) return remind(d, line, turn, 'dirty', { note: ev.dirty.slice(0, 20).join('\n') });
  const out = outOfPlace(d.it.settings, ev.files).join(', ');
  stepOver(item, ev.at ?? d.now, out ? 'outside' : undefined, out || item.handed?.text);
  committedAt(d, item, ev.head, ev.files);
  const said = triedOf(ev.reply);
  const phase = lineOf(d.it, item.n)?.phase;
  if (phase === 'merge') goesAlone(item, said);
  else if (phase === 'check' && said) item.said = clip(said, ITERATE.fieldChars);
}

/** A reworked job that already has a commit stalled past the last reminder: switch once to a fresh worker conversation, or else leave it blocked for the person. */
function reworkStalled(d: Draft, item: IterateEntry, ev: Ended): void {
  const kind = sendBackKindOf(item);
  if (!item.restarted && !item.rework && kind) {
    stepOver(item, ev.at ?? d.now, 'cut', ev.reply?.trim() || undefined);
    rememberJobPrior(item, item.topics, d.now);
    leaveJob(d, item);
    item.topics = {};
    delete item.fixed;
    item.restarted = true;
    item.rework = kind;
    item.steps?.push({ what: 'work' });
    return goOn(d, item, 'prepare');
  }
  if (!item.passed) {
    item.passed = {
      commit: item.commit!,
      ...(item.files ? { files: item.files } : {}),
      ...(item.verdict ? { verdict: item.verdict } : {}),
      why: item.note ?? '',
    };
  }
  return drop(d, item, 'empty', ev.reply);
}

function sendBackKindOf(item: IterateItem): 'redo' | 'broken' | 'conflict' | 'outside' | undefined {
  const steps = item.steps ?? [];
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i]!;
    if (s.what === 'work' && (s.end === undefined || s.bad === 'cut')) continue;
    if (s.bad === 'redo' || s.bad === 'broken' || s.bad === 'conflict' || s.bad === 'outside') return s.bad;
    return undefined;
  }
  return undefined;
}

function redoReasonOf(item: IterateItem): string | undefined {
  return item.steps?.filter((s) => s.what === 'check' && s.bad === 'redo' && s.why).at(-1)?.why;
}

/** Nobody else says anything of one that is not checked: its worker's words go on record. */
function goesAlone(item: IterateEntry, said = item.said): void {
  const work = item.steps?.filter((s) => s.what === 'work').at(-1);
  if (work && work.why === undefined) Object.assign(work, kept('why', said));
  delete item.said;
}

/** What was committed goes to its check, or without one to the merge. Not when it changed what it was not to: back to its worker with it, checked or not, whoever committed it. */
function committedAt(d: Draft, item: IterateEntry, commit: string, files: string[] | undefined): void {
  item.commit = commit;
  if (files) item.files = files;
  delete item.verdict;
  delete item.note;
  delete item.rework;
  delete item.landHold;
  delete item.oldFailures;
  const out = outOfPlace(d.it.settings, item.files);
  if (out.length) return sendBack(d, item, 'outside', out.join(', '));
  if (needsCheck(d.it.settings, item)) toCheck(d, item);
  else passOn(d, item);
}

/** Nothing more is to be found out about it. In place that is all there is to do. */
function passOn(d: Draft, item: IterateEntry): void {
  if (!inPlace(d.it)) return goOn(d, item, 'merge');
  if (landsItself(d.it, item)) return doneHere(d, item);
  shelve(d, item, 'waiting');
  d.say.push({ kind: 'held', n: item.n, title: item.title });
}

/** In place: over, and the next one may begin. */
function doneHere(d: Draft, item: IterateEntry, decision?: RecordDecision): void {
  const bypassed = decision === 'bypassed';
  if (!bypassed) fruitful(d.it);
  const note = bypassed ? item.note : undefined;
  if (lineOf(d.it, item.n)) return closeItem(d, item, 'landed', note, undefined, decision);
  takeOff(d.it, item);
  record(d, item, 'landed', note, undefined, decision);
  finished(d, item, 'landed', note, decision);
}

/** In place what was done of it is there, whatever came of it, and the next one may build on it: nothing goes on before the person has looked. */
function stuck(d: Draft, item: IterateEntry, note: string | undefined): void {
  cutShort(item, d.now);
  shelve(d, item, 'blocked', note?.trim() || '-');
  d.say.push({ kind: 'held', n: item.n, title: item.title, note: item.note! });
}

function toCheck(d: Draft, item: IterateEntry): void {
  item.checks += 1;
  item.steps?.push({ what: 'check' });
  goOn(d, item, 'check', turnFor('reviewer', 'opening'));
}

/** What the person says of it holds at once: a check under way is called off, and so is the merge of one that is to be checked after all. */
function checkOrNot(d: Draft, item: IterateEntry | undefined): void {
  const phase = item && lineOf(d.it, item.n)?.phase;
  if (!item || (phase !== 'check' && phase !== 'merge') || judged(d.it, item) || needsCheck(d.it.settings, item) === (phase === 'check')) return;
  cutShort(item, d.now);
  if (phase === 'merge') return toCheck(d, item);
  goesAlone(item);
  passOn(d, item);
}

function reviewerEnded(d: Draft, ev: Ended, line: IterateLine, turn: IterateTurn, item: IterateEntry): void {
  const at = ev.at ?? d.now;
  // A copy that somebody put back to where the job began has no other commit to check: the one that was checked stands.
  if (ev.head !== undefined && committed(item, ev)) {
    stepOver(item, at, 'moved');
    return checkAgain(d, item, ev.head, ev.files);
  }
  const v = item.verdict?.commit === item.commit ? item.verdict : undefined;
  if (!v) return remind(d, line, turn, 'verdict', { note: ev.refused }, ev.reply);
  delete item.said;
  if (v.verdict !== 'pass') stepOver(item, at, v.verdict, v.reason);
  if (v.verdict === 'drop') return drop(d, item, 'rejected', v.reason);
  if (v.verdict === 'redo') return sendBack(d, item, 'redo', v.reason);
  if (v.evidence.length > 0 || inPlace(d.it)) {
    stepOver(item, at, undefined, v.reason);
    return passOn(d, item);
  }
  delete item.verdict;
  remind(d, line, turn, 'evidence');
}

/** The commit moved on under its check, or under its merge. */
function checkAgain(d: Draft, item: IterateEntry, head: string, files: string[] | undefined): void {
  item.rechecks += 1;
  if (item.rechecks > ITERATE.rechecks) return drop(d, item, 'trouble', `the commit kept changing while it was ${needsCheck(d.it.settings, item) ? 'checked' : 'merged'}`);
  committedAt(d, item, head, files);
}

function sendBack(d: Draft, item: IterateEntry, kind: 'redo' | 'broken' | 'outside', note: string): void {
  if (item.sentBack >= ITERATE.sentBack) return drop(d, item, 'rejected', note);
  item.sentBack += 1;
  item.note = clip(note, ITERATE.noteChars);
  // Which files it was not to change says nothing about how to check the job.
  if (kind !== 'outside') item.redo = item.note;
  item.steps?.push({ what: 'work' });
  goOn(d, item, 'work', turnFor('worker', kind));
}

/** A reminder in the same conversation; past the last one, trouble, with what it said instead of handing in. */
function remind(d: Draft, owed: Owed, turn: IterateTurn, why: NudgeWhy, quotes: Pick<IterateTurn, 'note' | 'took' | 'wrong'> = {}, said?: string): void {
  if (turn.nudges >= ITERATE.nudges[turn.role]) return troubled(d, owed, said?.trim() || 'nothing was handed in', false);
  const { note, ...lists } = quotes;
  owed.turn = turnFor(turn.role, 'nudge', { nudge: why, nudges: turn.nudges + 1, ...(note ? { note } : {}), ...lists });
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
  return turnFor(turn.role, 'opening');
}

/** A step failed. It is tried again after a wait, and given up after the last. */
function troubled(d: Draft, owed: Owed, note: string, limit: boolean, resetAt?: number): void {
  if (limit) return limitTroubled(d, owed, note, resetAt);
  delete owed.limit;
  if (spentRetries(owed)) return giveUp(d, owed, note);
  owed.notBefore = d.now + ITERATE.retryMs[owed.fails]!;
  owed.fails += 1;
  if (owed.turn) owed.turn = again(d.it, owed.turn, note);
  moved(d, owed);
}

function unknownLimitMs(prev: Owed['limit'], now: number): number {
  if (!prev) return 0;
  return (prev.unknownMs ?? 0) + (prev.known ? 0 : Math.max(0, now - prev.at));
}

function limitTroubled(d: Draft, owed: Owed, note: string, resetAt?: number): void {
  const prev = owed.limit;
  const unknownMs = unknownLimitMs(prev, d.now);
  const known = resetAt !== undefined && resetAt > d.now;
  if (!known && unknownMs >= ITERATE.limitCapMs) {
    delete owed.limit;
    delete owed.notBefore;
    if (d.it.status === 'draft') return giveUp(d, owed, note);
    if (owed.turn) owed.turn = again(d.it, owed.turn, note);
    moved(d, owed);
    pause(d, 'quota', note ? clip(note, ITERATE.noteChars) : undefined);
    return;
  }
  const wait = unknownMs >= ITERATE.limitSlowAfterMs ? ITERATE.limitSlowMs : ITERATE.limitMs;
  const until = known ? resetAt : d.now + wait;
  owed.notBefore = until;
  owed.limit = {
    why: 'quota',
    since: prev?.since ?? d.now,
    tries: (prev?.tries ?? 0) + 1,
    until,
    at: d.now,
    ...(unknownMs > 0 ? { unknownMs } : {}),
    ...(known ? { known: true as const } : {}),
  };
  if (owed.turn) owed.turn = again(d.it, owed.turn, note);
  moved(d, owed);
}

function giveUp(d: Draft, owed: Owed, note: string): void {
  const { it } = d;
  if (owed === it.pick) {
    it.troubles += 1;
    // No job to say it of, and a pause that comes of this has to say what was wrong.
    endPicking(d, 'trouble', note);
    it.rest = { until: d.now + ITERATE.troubleRestMs, why: 'trouble', at: d.now };
  } else if (owed !== it) drop(d, jobOf(it, it.lines.find((l) => l === owed)?.n ?? 0), 'trouble', note);
  else {
    // The direction is there when only its page is still asked for.
    if (it.turn?.kind !== 'page') d.say.push({ kind: 'draftFailed', note: clip(note, ITERATE.noteChars) });
    delete it.turn;
  }
}

// ── The end of a job ──

/** The job is over without reaching the shelf. */
function drop(d: Draft, item: IterateEntry | undefined, outcome: 'rejected' | 'empty' | 'skipped' | 'conflict' | 'trouble', note?: string): void {
  if (!item) return;
  if (inPlace(d.it) && outcome !== 'skipped') return stuck(d, item, note);
  d.it.troubles = outcome === 'trouble' ? d.it.troubles + 1 : outcome === 'skipped' ? d.it.troubles : 0;
  // Called off by the person, it says nothing about how the others came out.
  if (outcome !== 'skipped') fruitless(d);
  if (item.passed && outcome !== 'skipped') return giveBack(d, item, item.passed, note);
  closeItem(d, item, outcome, note);
}

/**
 * It waited for the person and was done over without them, and nothing came of that: it is theirs to decide on as it was,
 * and is not tried again by itself. Accepted, it goes back to its worker like any that collides.
 */
function giveBack(d: Draft, item: IterateEntry, { why, ...was }: NonNullable<IterateItem['passed']>, note?: string): void {
  cutShort(item, d.now);
  for (const key of ['files', 'verdict', 'rework', 'redo', 'passed'] as const) delete item[key];
  Object.assign(item, was, { shelf: 'blocked', note: clip(joined([why, note?.trim() ?? '']), ITERATE.noteChars) });
  closeItem(d, item, 'waiting', item.note);
  item.state = 'waiting';
  toEnd(d.it, item);
}

/**
 * One more that came to nothing. Each looks like an ordinary end by itself, so nothing else stops a loop
 * in which the worker answers every job with an error of its provider's, for as long as that lasts.
 */
function fruitless(d: Draft): void {
  const { it } = d;
  it.fruitless = (it.fruitless ?? 0) + 1;
  const wait = ITERATE.fruitlessMs[it.fruitless - 1];
  if (wait) it.slow = { until: d.now + wait, at: d.now };
}

function closeItem(d: Draft, item: IterateEntry, outcome: Outcome, note?: string, landed?: string, decision?: RecordDecision): void {
  const decided = decision ?? (outcome === 'skipped' ? 'skipped' : undefined);
  if (outcome === 'waiting') item.steps?.push({ what: 'wait', at: d.now });
  else cutShort(item, d.now);
  record(d, item, outcome, note, landed, decided);
  d.it.lines = d.it.lines.filter((l) => l.n !== item.n);
  if (outcome !== 'waiting') {
    takeOff(d.it, item);
    finished(d, item, outcome, note, decided);
  } else if (item.fixed) leaveJob(d, item);
}

/** A job that nothing more happens to: its topics go, and its card says how it ended. */
function finished(d: Draft, item: IterateEntry, outcome: Outcome, note?: string, decision?: RecordDecision): void {
  const { it } = d;
  leaveJob(d, item);
  if (!item.steps) return;
  const steps = item.steps.map(({ spent: _spent, whyMore: _more, why, ...step }) => ({ ...step, ...(why ? { why: clip(why, ITERATE.stepChars) } : {}) }));
  const card: OverJob = {
    n: item.n,
    title: item.title,
    outcome,
    ...(note ? { note: clip(note, ITERATE.stepChars) } : {}),
    at: d.now,
    topics: topicIds(item),
    steps,
    ...(unchecked(item) ? { unchecked: true } : {}),
    ...recordFacts(item, outcome, decision),
  };
  it.over = [...(it.over ?? []), card].slice(-ITERATE.over);
}

/** One came to something: whatever was wrong with those before it, it is not that all of them fail. */
function fruitful(it: Iteration): void {
  it.troubles = 0;
  delete it.fruitless;
  if (several(it)) delete it.slow;
}

/** No agent works in these any more: they are taken off the list as soon as nobody has them open. */
function leave(d: Draft, places: JobPlaces | undefined, n?: number, line?: FurtherLine): void {
  for (const role of ['reviewer', 'worker'] as const) {
    const at = places?.[role];
    if (!at || d.it.gone?.some((g) => samePlace(g.at, at))) continue;
    d.it.gone = [...(d.it.gone ?? []), { role, at, ...(n !== undefined ? { n } : {}), ...(line !== undefined ? { line } : {}) }];
  }
}

const leaveJob = (d: Draft, item: IterateEntry, places = item.topics): void => leave(d, places, item.fixed ? undefined : item.n, item.line);

function rememberPrior(list: PastTopic[] | undefined, role: Exclude<Desk, 'main'>, thread: string | undefined, at: number): PastTopic[] | undefined {
  if (!thread || list?.some((p) => p.id === thread)) return list;
  return [...(list ?? []), { id: thread, role, at }];
}

function rememberJobPrior(item: IterateEntry, places: JobPlaces | undefined, at: number): void {
  for (const role of ['worker', 'reviewer'] as const) {
    const next = rememberPrior(item.priorTopics, role, places?.[role]?.thread, at);
    if (next) item.priorTopics = next;
  }
}

/** The main topic is another one: what hung under the last one goes, and is opened anew where it is still needed. */
function mainOpened(d: Draft, main: ConversationAddress): void {
  const { it } = d;
  const before = it.topics.main;
  it.topics = { ...it.topics, main };
  if (!before) return;
  // What was said in the topic before it is not in this one, nor are the cards of jobs that are over.
  delete it.answered;
  delete it.over;
  // Nobody was put in this one yet, and whoever is knows nothing.
  if (it.status !== 'draft') it.chat = 'clear';
  for (const item of it.entries) {
    rememberJobPrior(item, item.topics, d.now);
    leaveJob(d, item);
  }
  if (it.pick?.topic) {
    leavePicking(d, it.pick.topic, it.round.n);
    delete it.pick.topic;
  }
  for (const { n } of it.lines) {
    const item = jobOf(it, n);
    if (!item) continue;
    item.topics = {};
    delete item.fixed;
  }
}

/** Another one for the same picking when the person deleted the first. */
function pickOpened(d: Draft, topic: ConversationAddress, n: number | undefined): void {
  const { it } = d;
  // Called off while it was being opened.
  if (!it.pick || n !== it.round.n) return leavePicking(d, topic, n ?? it.round.n);
  if (it.pick.topic) {
    const next = rememberPrior(it.pick.priorTopics, 'pick', it.pick.topic.thread, d.now);
    if (next) it.pick.priorTopics = next;
    leavePicking(d, it.pick.topic, n);
  }
  it.pick.topic = topic;
}

const samePlace = (a: ConversationAddress, b: ConversationAddress): boolean => a.channel === b.channel && a.thread === b.thread;

// ── What it takes ──

/** One more turn: into the whole, and into the job or the picking that it was for, or the rest. */
function used(d: Draft, ev: Extract<IterateEvent, { type: 'used' }>): void {
  const { it } = d;
  const metered = meterTurn(it.sessions ?? [], beganHere(it, ev) ? { ...ev.used, opened: true } : ev.used, d.now);
  if (!metered) return;
  const one = metered.turn;
  it.sessions = metered.sessions;
  const spent = (it.spent ??= { since: d.now, roles: {} });
  const role = roleAt(ev.role);
  spent.roles[role] = addUp([spent.roles[role], one]);
  spent.daily = addDailySpent(spent.daily, formatDay(d.now, ev.tz ?? 'UTC'), one);
  if (!spentWhere(d, ev, one)) spent.other = addUp([spent.other, one]);
}

function spentWhere(d: Draft, { role, n }: Extract<IterateEvent, { type: 'used' }>, one: Tally): boolean {
  if (role === 'main') return false;
  if (role === 'pick') return spentPicking(d, n, one);
  const fixed = d.it.lines.flatMap((l) => jobOf(d.it, l.n) ?? []).find((e) => e.fixed);
  return spentOnJob(d, role, n ?? fixed?.n, one);
}

/**
 * Whether this is the first turn told of since the loop cleared that conversation. Its agent cannot say so
 * itself when the gateway went away in the middle of it: the next process only finds the conversation there.
 */
function beganHere(it: Iteration, ev: Extract<IterateEvent, { type: 'used' }>): boolean {
  const job = ev.n === undefined ? undefined : jobOf(it, ev.n);
  const now = ev.role === 'main' ? undefined : ev.role === 'pick' ? it.pick && it.round.n : job?.n;
  const post = postOf(ev.role, lineNo(job));
  if (!it.fresh?.includes(post) || (ev.role !== 'main' && (now === undefined || ev.n !== now))) return false;
  it.fresh = it.fresh.filter((r) => r !== post);
  if (!it.fresh.length) delete it.fresh;
  return true;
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

/** The job on hand, when it is the one this is about and still at that. */
function mergingNow(it: Iteration, ev: { n: number; gen?: number }): IterateEntry | undefined {
  const line = lineOf(it, ev.n);
  return line?.phase === 'merge' && line.gen === ev.gen ? it.entries.find((e) => e.n === ev.n) : undefined;
}

const accepted = (it: Iteration, n: number): IterateEntry | undefined => it.entries.find((i) => i.n === n && i.shelf === 'accepted');

/** The project moved on under it: back to its worker, who has that commit in its copy now. */
function collided(d: Draft, item: IterateEntry, { main, files }: Extract<MergeResult, { kind: 'conflict' }>): void {
  const what = files.join(', ');
  mergeOver(d, item, 'conflict', what);
  if (item.conflicts >= ITERATE.conflicts) return drop(d, item, 'conflict', what);
  // With others going in all the time it is no fault of its worker's when that is what it met.
  if (!several(d.it) || main === item.base) item.conflicts += 1;
  item.base = main;
  item.note = clip(what, ITERATE.noteChars);
  item.steps?.push({ what: 'work' });
  goOn(d, item, 'work', turnFor('worker', 'conflict'));
}

function mergedNow(d: Draft, item: IterateEntry, r: MergeResult): void {
  switch (r.kind) {
    case 'landed':
      mergeOver(d, item);
      if (r.old?.length) item.oldFailures = r.old;
      fruitful(d.it);
      d.it.mainSha = r.sha;
      owesAfter(d, item.n, r.sha, item.accepted ? 'person' : unchecked(item) ? 'nobody' : 'checked');
      return closeItem(d, item, 'landed', undefined, r.sha);
    case 'ready':
      mergeOver(d, item);
      if (r.old?.length) item.oldFailures = r.old;
      if (r.hold) item.landHold = r.hold;
      else delete item.landHold;
      return shelve(d, item, 'waiting');
    case 'blocked':
      mergeOver(d, item, r.kind, r.note);
      return shelve(d, item, r.kind, r.note);
    case 'conflict':
      return collided(d, item, r);
    case 'broken':
      mergeOver(d, item, r.kind, r.output);
      item.base = r.main;
      return sendBack(d, item, 'broken', r.output);
    case 'moved': {
      mergeOver(d, item, 'moved');
      const passed = item.verdict && item.steps?.filter((s) => s.what === 'check').at(-1);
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
      record(d, item, 'landed', undefined, r.sha, item.accepted ? 'accepted' : undefined);
      owesAfter(d, item.n, r.sha, 'person');
      return finished(d, item, 'landed', undefined, item.accepted ? 'accepted' : undefined);
    case 'ready':
    case 'moved':
      mergeOver(d, item, r.kind === 'moved' ? r.kind : undefined);
      if (r.kind === 'ready' && r.hold) item.landHold = r.hold;
      else delete item.landHold;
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
      return toRedo(d, item, r.kind, r.kind === 'conflict' ? r.files.join(', ') : r.output);
    default: {
      const _exhaustive: never = r;
      throw new Error(`unknown merge result: ${JSON.stringify(_exhaustive)}`);
    }
  }
}

/** Off the shelf, for its worker to put right. `why`: what the person reads of it, where that is more than the worker needs. */
function toRedo(d: Draft, item: IterateEntry, kind: 'conflict' | 'broken', note: string, why = note): void {
  item.shelf = 'rework';
  item.rework = kind;
  mergeOver(d, item, kind, why);
  item.note = clip(note, ITERATE.noteChars);
}

// ── Once work is in ──

/** What goes in one after another has the command once, at the last commit. `seen`: who looked at it before. It never runs for what went in by itself and nobody had (security invariant 6). */
function owesAfter(d: Draft, n: number, sha: string, seen: 'person' | 'checked' | 'nobody'): void {
  const { settings, after } = d.it;
  if (!settings.after || !(seen === 'person' || (seen === 'checked' && settings.afterAuto))) return;
  const owed = after?.ran === undefined ? after : undefined;
  d.it.after = { sha, jobs: [...(owed?.jobs ?? []), n], at: owed?.at ?? d.now };
}

/** A failure is a pause, also over one there is: the person has to hear of it. One that goes through ends that pause and no other. */
function afterOver(d: Draft, { ok, note }: Extract<IterateEvent, { type: 'afterOver' }>): void {
  const { it, now } = d;
  const { after, pause: was } = it;
  if (!after) return;
  delete it.after;
  const result = { ok, at: after.ran ?? now, end: now, ...(note ? { note: clip(note, ITERATE.noteChars) } : {}) };
  for (const n of after.jobs) {
    const rec = it.recent.find((r) => r.key === String(n));
    if (rec) log(d, { ...rec, after: result });
  }
  if (ok) {
    if (was?.why !== 'after') return;
    if (!was.over) return resume(d);
    it.pause = was.over;
    return;
  }
  if (it.status === 'ended') return void d.say.push({ kind: 'afterFailed', note: result.note ?? '' });
  pause(d, 'after', result.note);
  const over = was?.why === 'after' ? was.over : was;
  if (over) it.pause!.over = over;
}

function shelve(d: Draft, item: IterateEntry, state: ShelfState, note?: string): void {
  fruitful(d.it);
  item.shelf = state;
  delete item.passed;
  item.doneAt = d.now;
  if (note) item.note = clip(note, ITERATE.noteChars);
  else delete item.note;
  closeItem(d, item, 'waiting', note);
  item.state = 'waiting';
  toEnd(d.it, item);
}

function record(d: Draft, item: IterateEntry, outcome: Outcome, note?: string, landed?: string, decision?: RecordDecision): void {
  const topics = topicIds(item);
  const { added, addedMore } = item;
  log(d, {
    key: String(item.n),
    at: d.now,
    outcome,
    title: item.title,
    ...kept('note', note),
    ...cameIn(item),
    asked: { ...askedOf(item), ...(added ? { added } : {}), ...(addedMore ? { addedMore } : {}) },
    ...(item.commit ? { commit: item.commit, ...filesKept(item.files) } : {}),
    ...(landed ? { landed } : {}),
    ...(item.sentBack ? { sentBack: item.sentBack } : {}),
    ...(item.verdict?.evidence.length ? { evidence: item.verdict.evidence } : {}),
    ...(unchecked(item) ? { unchecked: true } : {}),
    ...recordFacts(item, outcome, decision),
    ...(topics.worker || topics.reviewer || topics.pick ? { topics } : {}),
    ...(item.priorTopics?.length ? { priorTopics: item.priorTopics } : {}),
    ...spentOn(item),
  });
}
