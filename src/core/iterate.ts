import type { ConversationAddress, QuotaPool, TurnUsage } from '../types.js';
import type { Locale } from './i18n/index.js';
import { tIterate, type IterateMessageKey } from './i18n/iterate.js';
import { briefOf, clip, kept, NOTE_CHARS, stepsText, withAdded, withMore, type AskedJob, type JobStep } from './iterate-record.js';
import { noteOf } from './iterate-tally.js';
import { addUp, jobUsageText, meterTurn, NO_TURNS, type JobSpent, type MeteredSession, type Tally, type TotalSpent } from './iterate-usage.js';
import { namedIn } from './named-docs.js';
import { projectPath } from './project-path.js';
import { formatDay, formatInZone, zonedToEpoch } from './schedule.js';
import { failureLine, replyLine } from './topic-stage.js';

export type { JobStep } from './iterate-record.js';

/**
 * The iteration loop as data: one agent picks a job, a second does it, a third checks it, the
 * gateway merges, over and over (daemon/iterate-service.ts runs it).
 *
 * `reduce` is the only writer of the state and `stepOf` says what is due, from the state and a few
 * facts. Every step can be done again from the start, so a restart is: load the state, ask `stepOf`.
 * An effect's answer carries the `gen` it was started under and is dropped once that has moved on.
 */

export const ROLES = ['main', 'worker', 'reviewer'] as const;
export type Role = (typeof ROLES)[number];

const MINUTE = 60_000;

export const ITERATE = {
  /** Finished jobs waiting for the person from which on only documentation is picked, since that lands by itself. */
  shelf: 20,
  /** Finished jobs waiting for the person at which the iteration pauses. */
  shelfMax: 25,
  /** Times a job may be sent back (by its check, or by the project's own checks) before it is dropped. */
  sentBack: 2,
  conflicts: 2,
  /** Times the commit may move under its check. */
  rechecks: 3,
  /** Reminders before a turn that hands in nothing counts as trouble. */
  nudges: { main: 3, worker: 2, reviewer: 2 } satisfies Record<Role, number>,
  /** The waits before a step that failed is tried again; past the last one it is given up. */
  retryMs: [MINUTE, 5 * MINUTE, 15 * MINUTE],
  /** After an agent's usage limit, which is not counted as trouble. */
  limitMs: 15 * MINUTE,
  /** Jobs lost to trouble in a row before the iteration pauses. */
  troubles: 5,
  troubleRestMs: 10 * MINUTE,
  /** After the first, second and later job in a row that came to nothing, whatever the reason; past the last wait the iteration pauses. */
  fruitlessMs: [0, 10 * MINUTE, 30 * MINUTE, 60 * MINUTE, 2 * 60 * MINUTE],
  /** After the first, the second and every later round in a row that found nothing. */
  noneMs: [30 * MINUTE, 2 * 60 * MINUTE, 6 * 60 * MINUTE],
  /** How long the person has to be quiet before the main agent's conversation is cleared. */
  quietMs: 30 * MINUTE,
  /** How long they have to be quiet before it is reminded of a result. */
  nudgeQuietMs: 5 * MINUTE,
  /** The share of the context in use at which the main agent is cleared early. */
  contextShare: 0.6,
  openAsks: 3,
  records: 20,
  /** Jobs that are over whose cards can still change: one called off may turn out to be in after all. */
  over: 10,
  /** How many `iterate records` lists without `--all`. */
  recordsListed: 50,
  words: 30,
  wordsChars: 4_000,
  wordChars: 1_500,
  /** How much of a reason a card goes by. */
  stepChars: 600,
  pageChars: 4_000,
  directionChars: 8_000,
  fieldChars: 8_000,
  noteChars: NOTE_CHARS,
  quotaRecheckMs: 30 * MINUTE,
} as const;

// ───────────────────────────── roles ─────────────────────────────

/** One role's default (`iterate.<role>` in config.yaml). */
export interface RoleDefault {
  agent: string;
  model?: string;
  effort?: string;
}
export type IterateDefaults = Partial<Record<Role, RoleDefault>>;

/** `follow` takes the default whole, whatever it is when the next session starts. */
export type RoleChoice = { follow: true } | ({ follow: false } & RoleDefault);

export interface RoleAgent {
  id: string;
  /** The machine it runs on; absent for the gateway's own. */
  host?: string;
}

export type ResolvedRole =
  | { ok: true; value: RoleDefault; from: 'default' | 'own' }
  | { ok: false; why: 'missing' | 'elsewhere'; agent: string };

/** The machine a project or an agent is on, by the name `workspaceOn` takes. */
const machineOf = (host: string | undefined): string => host ?? 'local';

/**
 * Who a role is now. All three have to be on the project's machine: they work in directories there.
 * With no default configured a role goes to `fallback`, the agent new conversations get.
 */
export function resolveRole(
  role: Role,
  choice: RoleChoice,
  ctx: { defaults: IterateDefaults | undefined; fallback: string; agents: readonly RoleAgent[]; host: string }
): ResolvedRole {
  const value: RoleDefault = choice.follow
    ? (ctx.defaults?.[role] ?? { agent: ctx.fallback })
    : { agent: choice.agent, ...(choice.model ? { model: choice.model } : {}), ...(choice.effort ? { effort: choice.effort } : {}) };
  const agent = ctx.agents.find((a) => a.id === value.agent);
  if (!agent) return { ok: false, why: 'missing', agent: value.agent };
  if (machineOf(agent.host) !== ctx.host) return { ok: false, why: 'elsewhere', agent: value.agent };
  return { ok: true, value, from: choice.follow ? 'default' : 'own' };
}

// ───────────────────────────── the state ─────────────────────────────

export interface IterateProject {
  /** `local`, or a configured host's id. */
  host: string;
  /** The repository's root there. */
  dir: string;
  /** The branch finished work lands on. */
  branch: string;
  /** The remote's name in the project's own repository; absent for one that has none. */
  remote?: string;
}

export interface IterateSettings {
  /** What lands without the person: documentation, that and what is in `paths`, or nothing. */
  merge: 'docs' | 'paths' | 'ask';
  /** Files and directories of the project (`projectPath`). Only a person writes these. */
  paths?: string[];
  /** Percent of an agent's quota left under which its role waits; 0 never waits. */
  quotaFloor: number;
  /** When the results card is posted, `HH:MM` in the gateway's schedule zone. */
  cardAt: string;
  /** The project's own checks, one command each. Only a person writes these. */
  checks: string[];
  /** Run each time a copy is put at a commit. Only a person writes it. */
  setup?: string;
  /** What every job, and every check, has to keep to. Only a person writes these. */
  rules?: IterateRules;
}

export interface IterateRules {
  work?: string;
  check?: string;
}

export const DEFAULT_ITERATE_SETTINGS: IterateSettings = { merge: 'docs', quotaFloor: 30, cardAt: '09:00', checks: [] };

export interface EvidenceFile {
  /** Under the iteration's evidence directory on the gateway: `<job>/<check>/<name>`. */
  file: string;
  name: string;
  size: number;
}

export type VerdictWord = 'pass' | 'redo' | 'drop';

export interface Verdict {
  /** The commit it is about; one about another commit counts for nothing. */
  commit: string;
  verdict: VerdictWord;
  reason: string;
  evidence: EvidenceFile[];
  at: number;
}

/** `waiting` for the person · `accepted`, to be landed · `blocked`, could not be landed · `rework`, has to go back to the worker first. */
export type ShelfState = 'waiting' | 'accepted' | 'blocked' | 'rework';

/** The two agents that work on one job. */
export type JobRole = Exclude<Role, 'main'>;

export interface IterateItem {
  n: number;
  title: string;
  what: string;
  evidence: string;
  done: string;
  /** Never shown to the worker. */
  verify: string;
  /** What the person told the worker about it since: the one who decides asked for that too. The agents are sent the latest of it (`sentOf`). */
  added?: string[];
  addedMore?: number;
  startedAt: number;
  /** The project's commit the work started from, or was last brought up to. */
  base?: string;
  /** The commit under check, and once that passed the one that is merged. */
  commit?: string;
  files?: string[];
  verdict?: Verdict;
  /** Checks so far; numbers the evidence directories. */
  checks: number;
  sentBack: number;
  conflicts: number;
  rechecks: number;
  /** What the worker is told next, or why the person cannot have it yet. */
  note?: string;
  /** Why it was last sent back: its next check starts from a clean conversation and looks there too. */
  redo?: string;
  /** Checks of the project that failed on the merged result and had failed before the change too. */
  oldFailures?: string[];
  /** The person took it: it lands once it can, without asking again. */
  accepted?: true;
  /** Taken off the shelf because of this; its worker starts from a clean conversation. */
  rework?: 'conflict' | 'broken';
  shelf?: ShelfState;
  doneAt?: number;
  /** Where it is done and checked. Absent on a job that waited already when each got topics of its own. */
  topics?: JobPlaces;
  /** Those are the two every job had before: they go with this one, also when it waits for the person. */
  fixed?: true;
  /** For its card and its record; absent for a job from before cards, which has neither. */
  steps?: JobStep[];
  /** What picking it took. Absent on a job from before turns were counted. */
  picked?: Tally;
}

export type JobPlaces = Partial<Record<JobRole, ConversationAddress>>;

/** A topic no agent works in any more, until it is off the list. */
export interface GoneTopic {
  role: JobRole;
  at: ConversationAddress;
  /** The job it was for; absent for the ones every job had. */
  n?: number;
}

/** A job that is over, for its card. */
export interface OverJob {
  n: number;
  title: string;
  outcome: Outcome;
  note?: string;
  at: number;
  topics: JobTopics;
  steps: JobStep[];
}

export type Outcome =
  | 'waiting'
  | 'landed'
  | 'refused'
  | 'rejected'
  | 'empty'
  | 'skipped'
  | 'conflict'
  | 'trouble'
  /** Its worker found nothing to change. */
  | 'unneeded'
  /** Never begun: ruled out while picking, or crossed off the list. */
  | 'declined'
  | 'none';

/** The topics a job was done and checked in, by topic id. One stays in here after it was taken off the list: its conversation is in the history. */
export type JobTopics = Partial<Record<'worker' | 'reviewer', string>>;

/**
 * One line of the log, with what it took. Written again under the same key when the person decides on a
 * waiting job, and when a turn that was stopped for its end reports what it used. The latest are in the
 * state too, as `briefOf` has them.
 */
export interface IterateRecord extends JobSpent {
  /** The job's number, or `r<round>` for a round that found nothing. */
  key: string;
  at: number;
  outcome: Outcome;
  title: string;
  note?: string;
  /** How many characters of that were too many to keep. */
  noteMore?: number;
  /** Absent on a record of a version that did not keep it, and on one from the state. */
  asked?: AskedJob;
  steps?: JobStep[];
  commit?: string;
  /** The merge on the project's branch. */
  landed?: string;
  sentBack?: number;
  evidence?: EvidenceFile[];
  /** Absent for a job from before each had topics of its own. */
  topics?: JobTopics;
}

export interface IterateAsk {
  id: number;
  at: number;
  question: string;
  options: string[];
  /** The whole new direction page, when that is what is asked. */
  direction?: string;
}

/** Something the person said, kept in their words. */
export interface IterateWord {
  at: number;
  text: string;
  /** Said to this agent rather than to the main one. */
  role?: 'worker' | 'reviewer';
  /** What it answers: a question, or the number of the job it turns down. With `role`, the finished job in whose topic it was said. */
  about?: { kind: 'ask'; question: string } | { kind: 'item'; n: number } | { kind: 'agreed' | 'declined' };
}

export type Phase =
  /** The main agent picks. */
  | 'choose'
  /** The worker's copy is put on the project's latest commit. */
  | 'prepare'
  | 'work'
  | 'check'
  /** Merged onto the latest commit and put through the project's checks; landed when it may be. */
  | 'merge'
  /** The main agent is told the outcome and rewrites the status page. */
  | 'wrap'
  | 'rest';

export type TurnKind = 'draft' | 'opening' | 'nudge' | 'redo' | 'conflict' | 'broken' | 'result' | 'page';
export type NudgeWhy = 'result' | 'commit' | 'dirty' | 'broke' | 'verdict' | 'evidence';

/** The message an agent owes an answer to. */
export interface IterateTurn {
  role: Role;
  kind: TurnKind;
  nudge?: NudgeWhy;
  /** What a reminder quotes: a refusal, the files left uncommitted, why the last turn broke off. */
  note?: string;
  sent: boolean;
  /** When it went out: a reply from before then answers something else. */
  at?: number;
  nudges: number;
}

export type IterateStatus = 'draft' | 'running' | 'paused' | 'ended';
export type PauseWhy = 'person' | 'stopped' | 'shelf' | 'errors' | 'fruitless' | 'foreign' | 'agent' | 'topic';

export interface IteratePage {
  text: string;
  at: number;
}

/**
 * The version of a state on disk. Raise it when a field gets a value the version before does not know: a
 * gateway that is rolled back leaves a file of a higher one where it is, and sets one with a value it does
 * not know aside as damaged. A new field needs no other number.
 */
export const STATE_VERSION = 2;

export interface Iteration {
  v: typeof STATE_VERSION;
  id: string;
  name: string;
  project: IterateProject;
  /** Where its copies and pages are on the project's machine, absolute. */
  home: string;
  platform: string;
  /** The main one. The other two are in a state from before each job had its own (`fromFixedTopics`), and in no other. */
  topics: Partial<Record<Role, ConversationAddress>>;
  roles: Record<Role, RoleChoice>;
  settings: IterateSettings;
  status: IterateStatus;
  pause?: { why: PauseWhy; note?: string; at: number };
  /** The one that counts; the file beside the copies is written from it every round. */
  direction: { text: string; version: number; at: number; by: 'person' | 'main' };
  /** The status page as it was last read. The file is the only copy that counts. */
  page?: IteratePage;
  /** The page as the main agent last saw it, by whatever way: what it writes may replace only this. */
  pageSeen?: string;
  /** `paged`: when the main agent last wrote its page in this round, since there was something new to write. `spent`: what picking took, until it is known what for. */
  round: { n: number; at: number; result?: Extract<HandIn, { kind: 'next' | 'none' }> | { kind: 'ask' }; paged?: number; spent?: Tally };
  phase: Phase;
  turn?: IterateTurn;
  /** Moves whenever what is due changes. */
  gen: number;
  fails: number;
  notBefore?: number;
  rest?: { until: number; why: RestWhy; at: number; full?: true };
  /** The main agent's conversation is being cleared outside the round's own order. */
  clear?: { state: 'page' | 'open'; sent: boolean; note?: string };
  item?: IterateItem;
  /** The record the main agent is told of in `wrap`. */
  told?: string;
  shelf: IterateItem[];
  recent: IterateRecord[];
  gone?: GoneTopic[];
  over?: OverJob[];
  asks: IterateAsk[];
  words: IterateWord[];
  lastSaidAt?: number;
  /** When they last spoke to the main agent, until the turn that heard it is over. */
  talk?: number;
  /** What the main agent last told the person, for them to read. Every other turn of its is the loop's own. */
  answered?: { at: number; line: string; failed?: true };
  /** Numbers given out so far. */
  items: number;
  askSeq: number;
  nones: number;
  troubles: number;
  /** Jobs in a row that neither reached the shelf nor went in: none when absent. */
  fruitless?: number;
  /** The project's latest commit when it was last looked at: only `main` and a landing move it, never back. */
  mainSha?: string;
  /** Absent on one from before turns were counted, until the first is. */
  spent?: TotalSpent;
  /** The agents' conversations counted lately, the latest last. */
  sessions?: MeteredSession[];
  /** Whose conversation was cleared for a message and has had no turn told of since: whatever it says it cost was from there on. */
  fresh?: Role[];
  /** The day (`YYYY-MM-DD`) the last results card was for, and when it was posted. */
  card?: { day: string; at: number };
  createdAt: number;
  updatedAt: number;
}

export type RestWhy = 'none' | 'trouble' | 'fruitless' | 'quiet';

export interface NewIteration {
  id: string;
  name: string;
  project: IterateProject;
  home: string;
  platform: string;
  roles?: Partial<Record<Role, RoleChoice>>;
  settings?: Partial<IterateSettings>;
  direction?: string;
}

/** A new iteration. With no direction given, its main agent is asked to draft one. */
export function newIteration(input: NewIteration, now: number): Iteration {
  const follow: RoleChoice = { follow: true };
  const drafts = !input.direction?.trim();
  return {
    v: STATE_VERSION,
    id: input.id,
    name: input.name,
    project: input.project,
    home: input.home,
    platform: input.platform,
    topics: {},
    roles: { main: input.roles?.main ?? follow, worker: input.roles?.worker ?? follow, reviewer: input.roles?.reviewer ?? follow },
    settings: settingsWith(DEFAULT_ITERATE_SETTINGS, input.settings),
    status: 'draft',
    direction: { text: input.direction?.trim() ?? '', version: 1, at: now, by: 'person' },
    round: { n: 0, at: now },
    phase: 'choose',
    ...(drafts ? { turn: turnFor('main', 'draft') } : {}),
    gen: 1,
    fails: 0,
    shelf: [],
    recent: [],
    asks: [],
    words: [],
    items: 0,
    askSeq: 0,
    nones: 0,
    troubles: 0,
    spent: { since: now, roles: {} },
    createdAt: now,
    updatedAt: now,
  };
}

/** An emptied setup command is none at all, and a blank line is no check. */
function settingsWith(now: IterateSettings, change: Partial<IterateSettings> = {}): IterateSettings {
  const { setup, checks, paths, ...rest } = { ...now, ...change };
  const own = [...new Set((paths ?? []).flatMap((p) => projectPath(p) ?? []))];
  return {
    ...rest,
    ...(own.length ? { paths: own } : {}),
    checks: checks.map((c) => c.trim()).filter(Boolean),
    ...(setup?.trim() ? { setup: setup.trim() } : {}),
  };
}

/** The phases in which the main agent is the one at work, or nobody is. */
export function mainPhase(it: Iteration): boolean {
  return it.phase === 'choose' || it.phase === 'wrap' || it.phase === 'rest';
}

/** Jobs that wait for the person. */
export function waitingItems(it: Iteration): IterateItem[] {
  return it.shelf.filter((i) => i.shelf === 'waiting' || i.shelf === 'blocked');
}

/** The shelf is full and there is still work that does not end up on it: only that is picked. */
function onlyUnshelved(it: Iteration): boolean {
  return it.settings.merge !== 'ask' && waitingItems(it).length >= ITERATE.shelf;
}

/** What lands by itself besides documentation. */
const ownPaths = (it: Iteration): readonly string[] => (it.settings.merge === 'paths' ? (it.settings.paths ?? []) : []);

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
  | { type: 'settings'; name?: string; settings?: Partial<IterateSettings>; roles?: Partial<Record<Role, RoleChoice>> }
  /** `over`: said in the topic of a job that nobody works on any more. */
  | { type: 'said'; role: Role; text: string; over?: { n?: number } }
  // The agents'.
  | { type: 'handIn'; hand: HandIn; evidence?: EvidenceFile[] }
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
}

interface Draft extends Reduced {
  now: number;
}

type Handlers = { [K in IterateEvent['type']]: (d: Draft, ev: Extract<IterateEvent, { type: K }>) => void };

export function reduce(it: Iteration, ev: IterateEvent, now: number): Reduced {
  const d: Draft = { it: structuredClone(it), records: [], say: [], now };
  (ON[ev.type] as (d: Draft, ev: IterateEvent) => void)(d, ev);
  settle(d);
  d.it.updatedAt = now;
  return { it: d.it, records: d.records, say: d.say };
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
    if (d.it.item) closeItem(d, d.it.item, 'skipped');
    pickedNothing(d);
    d.it.status = 'ended';
    delete d.it.pause;
    delete d.it.clear;
    delete d.it.rest;
    enter(d, 'choose');
  },
  go: (d) => {
    delete d.it.notBefore;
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
    const item = d.it.item;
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
    unshelve(d, item);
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
      const { item } = d.it;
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
    const { item } = d.it;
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
    } else if (ev.gen === d.it.gen && d.it.turn) {
      const at = ev.at ?? d.now;
      d.it.turn = { ...d.it.turn, sent: true, at };
      const step = d.it.turn.role === 'main' ? undefined : openStep(d.it.item);
      if (step) step.at ??= at;
    }
  },
  renewed: (d, ev) => {
    d.it.fresh = [...(d.it.fresh ?? []).filter((r) => r !== ev.role), ev.role];
  },
  used,
  forgot: (d, ev) => {
    const turn = d.it.turn;
    if (turn?.role !== ev.role || !turn.sent) return;
    d.it.turn = resend(turn);
    d.it.gen += 1;
  },
  next: (d, ev) => {
    if (ev.gen === d.it.gen && d.it.phase === 'rest') newRound(d);
  },
  prepared: (d, ev) => {
    const item = d.it.item;
    if (ev.gen !== d.it.gen || !item) return;
    item.base = ev.base;
    enter(d, 'work', turnFor('worker', item.rework ?? 'opening'));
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
    else if (ev.gen === d.it.gen) troubled(d, ev.note, ev.limit === true);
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

function turnFor(role: Role, kind: TurnKind, extra: Partial<IterateTurn> = {}): IterateTurn {
  return { role, kind, sent: false, nudges: 0, ...extra };
}

function enter(d: Draft, phase: Phase, turn?: IterateTurn): void {
  d.it.phase = phase;
  if (turn) d.it.turn = turn;
  else delete d.it.turn;
  d.it.fails = 0;
  delete d.it.notBefore;
  d.it.gen += 1;
}

function newRound(d: Draft): void {
  const it = d.it;
  pickedNothing(d);
  it.round = { n: it.round.n + 1, at: d.now };
  delete it.rest;
  delete it.told;
  const again = it.shelf.find((i) => i.shelf === 'rework');
  if (!again) return enter(d, 'choose', turnFor('main', 'opening'));
  unshelve(d, again);
  delete again.shelf;
  again.startedAt = d.now;
  // Goes on in its topics, but for one that is being taken off the list.
  const { worker, reviewer } = again.topics ?? {};
  const going = (a: ConversationAddress | undefined): boolean => a !== undefined && it.gone?.some((g) => samePlace(g.at, a)) === true;
  again.topics = worker && !going(worker) ? { worker, ...(reviewer && !going(reviewer) ? { reviewer } : {}) } : {};
  delete again.fixed;
  again.steps = [...(again.steps ?? []), { what: 'work' }];
  it.item = again;
  enter(d, 'prepare');
}

/** The main agent's opening again, in the round it is in. */
function reopen(d: Draft): void {
  delete d.it.clear;
  if (d.it.phase === 'rest') return newRound(d);
  delete d.it.round.result;
  delete d.it.round.paged;
  enter(d, 'choose', turnFor('main', 'opening'));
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
  delete it.notBefore;
  it.fails = 0;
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

function takeHandIn(d: Draft, hand: HandIn, evidence: EvidenceFile[]): void {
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
    case 'verdict':
      if (!it.item?.commit) return;
      it.item.verdict = { commit: it.item.commit, verdict: hand.verdict, reason: hand.reason, evidence, at: now };
      return;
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
  const turn = it.turn;
  const mine = turn?.sent === true && turn.role === ev.role;
  if (mine && brokeOff(d, ev, turn)) return;
  if (it.status === 'draft') return mine ? draftEnded(d, ev, turn) : undefined;
  if (ev.role === 'main') return mainEnded(d, ev, mine);
  if (!mine || !it.item) return;
  if (ev.role === 'worker') workerEnded(d, ev, turn, it.item);
  else reviewerEnded(d, ev, turn, it.item);
}

// ── The status page ──

/** The page the main agent goes by. A state of before 2026-12-24 does not say what it saw: then what was last read. */
export const knownPage = (it: Iteration): string => it.pageSeen ?? it.page?.text ?? '';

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

const spentRetries = (it: Iteration): boolean => it.fails >= ITERATE.retryMs.length;

/** The worker's copy is past where this turn began. */
export const committed = (it: Iteration, ev: { head?: string }): boolean => ev.head !== undefined && ev.head !== it.item?.base && ev.head !== it.item?.commit;

/** What was due from it is on record. Never for the worker: what it committed before its turn broke off may be half of the job. */
export function handedIn(it: Iteration, role: Role): boolean {
  if (role === 'main') return mainPhase(it) && it.round.result !== undefined;
  return role === 'reviewer' && it.item?.verdict !== undefined && it.item.verdict.commit === it.item.commit;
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
  d.it.gen += 1;
  // A draft has no pause: its next one is asked for with /clear.
  if (d.it.status === 'draft') {
    delete d.it.turn;
    return;
  }
  d.it.turn = again(d.it, turn, '/stop');
  if (d.it.status === 'running') pause(d, 'stopped');
}

function draftEnded(d: Draft, ev: Ended, turn: IterateTurn): void {
  const spent = turn.nudges >= ITERATE.nudges.main;
  if (d.it.direction.text) {
    delete d.it.turn;
    if (!ev.unsaved || spent) return;
    d.it.turn = pageTurn(ev.unsaved, turn.nudges + 1);
    d.it.gen += 1;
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
    remind(d, it.turn!, 'result', whyNot(ev));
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
  if (it.turn?.role === 'main' && !it.turn.sent && it.turn.kind === 'opening') return;
  if (it.phase === 'rest' && paged) it.rest = { ...(it.rest ?? { until: d.now, why: 'quiet', at: d.now }), full: true };
  else it.clear = { state: 'page', sent: false };
}

function picked(d: Draft, result: NonNullable<Iteration['round']['result']>, paged: boolean, unsaved?: string): void {
  const { it } = d;
  if (result.kind === 'next') {
    it.nones = 0;
    delete it.rest;
    const { what, evidence, done, verify } = result;
    it.item = {
      n: ++it.items,
      title: titleOf(what),
      what,
      evidence,
      done,
      verify,
      startedAt: d.now,
      checks: 0,
      sentBack: 0,
      conflicts: 0,
      rechecks: 0,
      topics: {},
      steps: [{ what: 'work' }],
      picked: takePicking(d) ?? NO_TURNS,
    };
    return enter(d, 'prepare');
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

function workerEnded(d: Draft, ev: Ended, turn: IterateTurn, item: IterateItem): void {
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

function toCheck(d: Draft, item: IterateItem, commit: string, files: string[] | undefined): void {
  item.commit = commit;
  if (files) item.files = files;
  delete item.verdict;
  delete item.note;
  delete item.rework;
  item.checks += 1;
  item.steps?.push({ what: 'check' });
  enter(d, 'check', turnFor('reviewer', 'opening'));
}

function reviewerEnded(d: Draft, ev: Ended, turn: IterateTurn, item: IterateItem): void {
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
    return enter(d, 'merge');
  }
  delete item.verdict;
  remind(d, turn, 'evidence');
}

/** The commit moved on under its check. */
function checkAgain(d: Draft, item: IterateItem, head: string, files: string[] | undefined): void {
  item.rechecks += 1;
  if (item.rechecks > ITERATE.rechecks) return drop(d, 'trouble', 'the commit kept changing while it was checked');
  toCheck(d, item, head, files);
}

function sendBack(d: Draft, item: IterateItem, kind: 'redo' | 'broken', note: string): void {
  if (item.sentBack >= ITERATE.sentBack) return drop(d, 'rejected', note);
  item.sentBack += 1;
  item.note = clip(note, ITERATE.noteChars);
  item.redo = item.note;
  item.steps?.push({ what: 'work' });
  enter(d, 'work', turnFor('worker', kind));
}

/** A reminder in the same conversation; past the last one, trouble, with what it said instead of handing in. */
function remind(d: Draft, turn: IterateTurn, why: NudgeWhy, note?: string, said?: string): void {
  if (turn.nudges >= ITERATE.nudges[turn.role]) return troubled(d, said?.trim() || 'nothing was handed in', false);
  d.it.turn = turnFor(turn.role, 'nudge', { nudge: why, nudges: turn.nudges + 1, ...(note ? { note } : {}) });
  d.it.gen += 1;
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
  it.notBefore = d.now + (limit ? ITERATE.limitMs : ITERATE.retryMs[it.fails]!);
  if (!limit) it.fails += 1;
  if (it.turn) it.turn = again(it, it.turn, note);
  it.gen += 1;
}

function giveUp(d: Draft, note: string): void {
  const { it } = d;
  if (it.status === 'draft') {
    // The direction is there when only its page is still asked for.
    if (it.turn?.kind !== 'page') d.say.push({ kind: 'draftFailed', note: clip(note, ITERATE.noteChars) });
    delete it.turn;
    return;
  }
  if (it.item) return drop(d, 'trouble', note);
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
  const item = d.it.item;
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

function closeItem(d: Draft, item: IterateItem, outcome: Outcome, note?: string, landed?: string): void {
  if (outcome === 'waiting') item.steps?.push({ what: 'wait', at: d.now });
  else cutShort(item, d.now);
  record(d, item, outcome, note, landed);
  delete d.it.item;
  if (outcome !== 'waiting') finished(d, item, outcome, note);
  else if (item.fixed) leaveJob(d, item);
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
  for (const item of [...it.shelf, ...(it.item ? [it.item] : [])]) leaveJob(d, item);
  if (!it.item) return;
  it.item.topics = {};
  delete it.item.fixed;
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
    if (!spentOnJob(d, ev.role, ev.n ?? (it.item?.fixed ? it.item.n : undefined), one)) spent.other = addUp([spent.other, one]);
  } else if (picking(it)) it.round.spent = addUp([it.round.spent, one]);
  else spent.other = addUp([spent.other, one]);
}

/**
 * Whether this is the first turn told of since the loop cleared that conversation. Its agent cannot say so
 * itself when the gateway went away in the middle of it: the next process only finds the conversation there.
 */
function beganHere(it: Iteration, ev: Extract<IterateEvent, { type: 'used' }>): boolean {
  if (!it.fresh?.includes(ev.role) || (ev.role !== 'main' && (ev.n === undefined || ev.n !== it.item?.n))) return false;
  it.fresh = it.fresh.filter((r) => r !== ev.role);
  if (!it.fresh.length) delete it.fresh;
  return true;
}

/** Whether the main agent's turn now is one of picking: it was asked to, or did so of itself. */
function picking(it: Iteration): boolean {
  if (it.status === 'draft' || it.status === 'ended' || !mainPhase(it)) return false;
  return it.round.result !== undefined || (it.phase === 'choose' && it.turn?.role === 'main' && it.turn.sent);
}

/** Onto the last step the role had in it. False when the job is not known, or not its steps. */
function spentOnJob(d: Draft, role: JobRole, n: number | undefined, one: Tally): boolean {
  const { it } = d;
  const add = (steps: ReadonlyArray<Pick<JobStep, 'what' | 'spent'>> | undefined): boolean => {
    const step = steps?.filter((s) => s.what === (role === 'worker' ? 'work' : 'check')).at(-1);
    if (step) step.spent = addUp([step.spent, one]);
    return step !== undefined;
  };
  if (n !== undefined && it.item?.n === n) return add(it.item.steps);
  const waits = add(it.shelf.find((i) => i.n === n)?.steps);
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

/** The topic a role works in now, once it is open; none for the other two between jobs. */
export function placeOf(it: Iteration, role: Role): ConversationAddress | undefined {
  return role === 'main' ? it.topics.main : it.item?.topics?.[role];
}

/** By topic id, as a record names them. */
export function topicIds(item: Pick<IterateItem, 'topics'>): JobTopics {
  const { worker, reviewer } = item.topics ?? {};
  return { ...(worker?.thread ? { worker: worker.thread } : {}), ...(reviewer?.thread ? { reviewer: reviewer.thread } : {}) };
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
function cutShort(item: IterateItem, now: number): void {
  const step = openStep(item);
  if (step) step.at ??= Math.max(item.startedAt, item.steps?.at(-2)?.end ?? 0);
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

/**
 * A state from before each job had topics of its own: the job under way goes on in the two there
 * were, which go with it. With none under way they go now.
 */
export function fromFixedTopics(was: Iteration): Iteration {
  const { main, worker, reviewer } = was.topics;
  const old = { ...(worker ? { worker } : {}), ...(reviewer ? { reviewer } : {}) };
  if (!worker && !reviewer && (!was.item || was.item.topics)) return was;
  const it = structuredClone(was);
  it.topics = main ? { main } : {};
  if (!it.item || it.item.topics) {
    leave({ it, records: [], say: [], now: it.updatedAt }, old);
    return it;
  }
  const { item } = it;
  item.topics = old;
  if (worker || reviewer) item.fixed = true;
  const checked = it.phase === 'check' || it.phase === 'merge';
  const asked = it.turn?.at !== undefined ? { at: it.turn.at } : {};
  item.steps = checked
    ? [{ what: 'work', end: it.updatedAt }, { what: 'check', ...asked, ...(it.phase === 'merge' ? { end: it.updatedAt } : {}) }]
    : [{ what: 'work', at: item.startedAt }];
  return it;
}

function wrap(d: Draft, item: IterateItem): void {
  d.it.told = String(item.n);
  // The page does not have this result yet.
  delete d.it.round.paged;
  enter(d, 'wrap', turnFor('main', 'result'));
}

/** The job on hand, when it is the one this is about and still at that. */
function mergingNow(it: Iteration, ev: { n: number; gen?: number }): IterateItem | undefined {
  return it.item?.n === ev.n && it.phase === 'merge' && ev.gen === it.gen ? it.item : undefined;
}

const accepted = (it: Iteration, n: number): IterateItem | undefined => it.shelf.find((i) => i.n === n && i.shelf === 'accepted');

function mergedNow(d: Draft, item: IterateItem, r: MergeResult): void {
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
      return enter(d, 'work', turnFor('worker', 'conflict'));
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
function mergedLater(d: Draft, item: IterateItem, r: MergeResult): void {
  switch (r.kind) {
    case 'landed':
      mergeOver(d, item);
      unshelve(d, item);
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

function shelve(d: Draft, item: IterateItem, state: ShelfState, note?: string): void {
  d.it.troubles = 0;
  delete d.it.fruitless;
  item.shelf = state;
  item.doneAt = d.now;
  if (note) item.note = clip(note, ITERATE.noteChars);
  else delete item.note;
  closeItem(d, item, 'waiting', note);
  d.it.shelf.push(item);
  wrap(d, item);
}

function unshelve(d: Draft, item: IterateItem): void {
  d.it.shelf = d.it.shelf.filter((i) => i.n !== item.n);
}

function record(d: Draft, item: IterateItem, outcome: Outcome, note?: string, landed?: string): void {
  const topics = topicIds(item);
  const { what, evidence, done, verify, added, addedMore } = item;
  log(d, {
    key: String(item.n),
    at: d.now,
    outcome,
    title: item.title,
    ...kept('note', note),
    asked: { what, evidence, done, verify, ...(added ? { added } : {}), ...(addedMore ? { addedMore } : {}) },
    ...(item.commit ? { commit: item.commit } : {}),
    ...(landed ? { landed } : {}),
    ...(item.sentBack ? { sentBack: item.sentBack } : {}),
    ...(item.verdict?.evidence.length ? { evidence: item.verdict.evidence } : {}),
    ...(topics.worker || topics.reviewer ? { topics } : {}),
    ...spentOn(item),
  });
}

function log(d: Draft, rec: IterateRecord): void {
  d.records = [...d.records.filter((r) => r.key !== rec.key), rec];
  d.it.recent = [...d.it.recent.filter((r) => r.key !== rec.key), briefOf(rec)].slice(-ITERATE.records);
}

// ───────────────────────────── what is due ─────────────────────────────

export interface Facts {
  /** A turn is running or queued there, a question is open, or its background work is still going. */
  busy?: Partial<Record<Role, boolean>>;
  /** The role's agent is under the quota floor until then (`quotaHold`). */
  quotaUntil?: Partial<Record<Role, number>>;
  /** The project's machine cannot be reached. */
  offline?: boolean;
}

export type WaitWhy = IterateStatus | 'machine' | 'turn' | 'busy' | 'retry' | 'quota' | RestWhy;

export type Step =
  /** Nothing to do before `until`, or before something happens. */
  | { do: 'wait'; why: WaitWhy; role?: Role; until?: number }
  /** Hand `role` its message, in a cleared conversation when `fresh`. Answer: `sent` (with `clear` when it says so) or `trouble`. */
  | { do: 'send'; gen: number; role: Role; kind: MessageKind; fresh: boolean; clear?: true }
  /** Answer: `prepared` or `trouble`. */
  | { do: 'prepare'; gen: number; n: number }
  /** Answer: `merged` or `trouble`. */
  | { do: 'merge'; gen: number; n: number }
  /** Answer: `next`. */
  | { do: 'next'; gen: number };

/** What a message is: a turn's kind, or one of the two that clear the main agent out of order. */
export type MessageKind = TurnKind | 'busy' | 'beforeClear';

export function stepOf(it: Iteration, facts: Facts, now: number): Step {
  if (it.status === 'paused' || it.status === 'ended') return { do: 'wait', why: it.status };
  if (facts.offline) return { do: 'wait', why: 'machine' };
  if (it.status === 'draft') return it.turn ? turnStep(it, it.turn, facts, now) : { do: 'wait', why: 'draft' };
  if (it.clear && !it.clear.sent && !facts.busy?.main) {
    const kind = it.clear.state === 'page' ? 'beforeClear' : 'busy';
    return { do: 'send', gen: it.gen, role: 'main', kind, fresh: kind === 'busy', clear: true };
  }
  if (it.phase === 'rest') return restStep(it, facts, now);
  if (it.phase === 'prepare' || it.phase === 'merge') return copyStep(it, facts, now);
  return it.turn ? turnStep(it, it.turn, facts, now) : { do: 'wait', why: 'turn' };
}

/**
 * The accepted job to land next, whatever the loop is doing: it needs only the gateway's own copy.
 * Answer: `merged` without a `gen`, or nothing, and it is tried again.
 */
export function landingOf(it: Iteration, facts: Facts): IterateItem | undefined {
  if (it.status === 'draft' || facts.offline || facts.busy?.main) return undefined;
  return it.shelf.find((i) => i.shelf === 'accepted');
}

function turnStep(it: Iteration, turn: IterateTurn, facts: Facts, now: number): Step {
  const { role } = turn;
  if (turn.sent || (role === 'main' && it.clear)) return { do: 'wait', why: 'turn', role };
  if (facts.busy?.[role]) return { do: 'wait', why: 'busy', role };
  const wait = until(it, turn, facts, now);
  if (wait) return wait;
  const fresh = turn.kind === 'opening' || turn.kind === 'draft' || (it.item?.rework !== undefined && turn.kind === it.item.rework);
  return { do: 'send', gen: it.gen, role, kind: turn.kind, fresh };
}

function until(it: Iteration, turn: IterateTurn, facts: Facts, now: number): Step | undefined {
  if (it.notBefore !== undefined && it.notBefore > now) return { do: 'wait', why: 'retry', role: turn.role, until: it.notBefore };
  const quota = facts.quotaUntil?.[turn.role];
  if (quota !== undefined && quota > now) return { do: 'wait', why: 'quota', role: turn.role, until: quota };
  const quiet = (it.lastSaidAt ?? -Infinity) + ITERATE.nudgeQuietMs;
  if (turn.role === 'main' && turn.kind === 'nudge' && quiet > now) return { do: 'wait', why: 'quiet', until: quiet };
  return undefined;
}

function copyStep(it: Iteration, facts: Facts, now: number): Step {
  if (it.notBefore !== undefined && it.notBefore > now) return { do: 'wait', why: 'retry', until: it.notBefore };
  if (!it.item) return { do: 'wait', why: 'turn' };
  // Each works in a copy an agent may still be busy in: the worker's, or the one the main agent reads.
  const role = it.phase === 'prepare' ? 'worker' : 'main';
  if (facts.busy?.[role]) return { do: 'wait', why: 'busy', role };
  return { do: it.phase === 'prepare' ? 'prepare' : 'merge', gen: it.gen, n: it.item.n };
}

function restStep(it: Iteration, facts: Facts, now: number): Step {
  if (facts.busy?.main || it.clear) return { do: 'wait', why: 'busy', role: 'main' };
  const rest = it.rest;
  const spoke = it.lastSaidAt ?? -Infinity;
  // Anything the person says ends a wait for something to turn up, or for things to go better: it may be just that.
  if (rest && rest.until > now && !((rest.why === 'none' || rest.why === 'fruitless') && spoke > rest.at)) return { do: 'wait', why: rest.why, until: rest.until };
  const quiet = spoke >= it.round.at ? spoke + ITERATE.quietMs : 0;
  if (quiet > now && !rest?.full) return { do: 'wait', why: 'quiet', until: quiet };
  return { do: 'next', gen: it.gen };
}

/** Until when a role waits for its agent's quota: undefined when every pool it spends from has more than `floor` percent left. */
export function quotaHold(pools: readonly QuotaPool[], floor: number, now: number): number | undefined {
  // Only a turn reads a quota again, so an old reading that names no reset must not hold the turn that would.
  const known = (p: QuotaPool): boolean => p.resetsAt !== undefined || p.readAt === undefined || now - p.readAt < ITERATE.quotaRecheckMs;
  const spent = pools.filter((p) => p.active !== false && p.remaining * 100 < floor && known(p));
  if (floor <= 0 || spent.length === 0) return undefined;
  return Math.max(...spent.map((p) => (p.resetsAt !== undefined && p.resetsAt > now ? p.resetsAt : now + ITERATE.quotaRecheckMs)));
}

// ───────────────────────────── merging ─────────────────────────────

/**
 * What is documentation is told by where it stands, and in doubt it is not: Markdown elsewhere may be
 * a prompt, a template or test data that a program reads. mdx is code.
 */
const DOC_NAMES = /(?:^|\/)(?:(?:README|CHANGELOG|CHANGES|HISTORY)(?:[._-][\w.-]+)?\.(?:md|markdown|rst|adoc)|README|CHANGELOG|LICEN[SC]E|NOTICE|AUTHORS)$/i;
const DOC_PLACES = /^(?:[^/]+|(?:.*\/)?(?:docs?|documentation|website|site|blog|wiki)\/.+)\.(?:md|markdown|rst|adoc)$/i;
const DOCUMENT = /\.(?:md|markdown|rst|adoc)$/i;
/** Named for what a program or an agent is given to go by. */
const GIVEN = /(?:^|[/_.-])(?:prompts?|instructions|rules|conventions|templates?|fixtures?|testdata)(?:[/_.-]|$)/i;

/** What agents are run by, known by name. CONTRIBUTING is one: the gateway names it to the three (IterateCopies.rules). */
const AGENT_FILES = /(?:^|\/)(?:AGENTS|CLAUDE|GEMINI|QWEN|CODEBUDDY|CONTRIBUTING|SKILL)(?:\.[\w-]+)?\.md$|(?:^|\/)\.[^/]+\/.*\.mdc?$/;

export const agentFile = (file: string): boolean => AGENT_FILES.test(file) || (!file.includes('/') && AGENT_FILES.test(file.toUpperCase().replace(/MD$/, 'md')));

/** What the agents of one project go by: its files of that kind, and what those say, in so far as it names documents. */
export interface AgentRules {
  files: readonly string[];
  text: string;
}
const NO_RULES: AgentRules = { files: [], text: '' };

/** Whether a change is documentation alone. Without the project's `rules` only what can be told by a name is. */
export function docsOnly(files: readonly string[], rules?: AgentRules): boolean {
  return files.length > 0 && files.every(documents(rules ?? NO_RULES));
}

function documents(rules: AgentRules): (file: string) => boolean {
  const kept = keptFrom(rules);
  return (f) => (DOC_NAMES.test(f) || DOC_PLACES.test(f)) && !GIVEN.test(f) && !kept(f);
}

/** What never lands by itself, wherever it stands: what agents are run by, and whatever a name with a dot hides. */
function keptFrom(rules: AgentRules): (file: string) => boolean {
  const skills = rules.files.filter((f) => /(?:^|\/)SKILL\.md$/.test(f)).map((f) => f.slice(0, -'SKILL.md'.length));
  const named = namedIn(rules.text);
  // Asked of documents alone: rule files speak of most directories that have code in them.
  const told = (f: string): boolean => (DOCUMENT.test(f) || DOC_NAMES.test(f)) && named(f);
  return (f) => /(?:^|\/)\./.test(f) || agentFile(f) || skills.some((dir) => f.startsWith(dir)) || told(f);
}

/** What is known of a merged result when it is asked whether that goes in. */
export interface Merged {
  /** What the project's agents go by; only looked for where the answer hangs on it. */
  rules?: AgentRules;
  /** A check of the project's failed, though it does without this change too. */
  failing?: boolean;
}

/**
 * Whether a checked job goes in without the person: they took it already, or they said beforehand that such
 * a change may. Code does so only from the paths they named, and only when every check of the project passes.
 */
export function landsItself(it: Iteration, item: IterateItem, merged: Merged = {}): boolean {
  const files = item.files ?? [];
  if (item.accepted) return true;
  if (it.settings.merge === 'ask' || !files.length) return false;
  const rules = merged.rules ?? NO_RULES;
  if (docsOnly(files, rules)) return true;
  const isDoc = documents(rules);
  const kept = keptFrom(rules);
  const paths = ownPaths(it);
  const inPaths = (f: string): boolean => !kept(f) && paths.some((p) => f === p || f.startsWith(`${p}/`));
  return !merged.failing && files.every((f) => isDoc(f) || inPaths(f));
}

export interface CheckRun {
  command: string;
  ok: boolean;
  /** The end of what it printed. */
  output: string;
}

/**
 * The project's checks on the merged result, against the same checks on the commit it was merged
 * onto. `before` need only hold the ones that failed after: what failed there too is not this job's.
 */
export function judgeChecks(after: readonly CheckRun[], before: readonly CheckRun[]): { broken: CheckRun[]; old: string[] } {
  const failed = after.filter((c) => !c.ok);
  const old = new Set(before.filter((c) => !c.ok).map((c) => c.command));
  return { broken: failed.filter((c) => !old.has(c.command)), old: failed.map((c) => c.command).filter((c) => old.has(c)) };
}

/**
 * Commits on the project's branch that came from the iteration's copies and not through it: made in
 * a copy (`own`, by id) or the same change as one that was (`ownPatches`), and not one it landed.
 */
export function foreignCommits(
  added: readonly { sha: string; patch?: string }[],
  known: { landed: ReadonlySet<string>; own: ReadonlySet<string>; ownPatches: ReadonlySet<string> }
): string[] {
  return added
    .filter((c) => !known.landed.has(c.sha) && (known.own.has(c.sha) || (c.patch !== undefined && known.ownPatches.has(c.patch))))
    .map((c) => c.sha);
}

// ───────────────────────────── handing in ─────────────────────────────

export type HandIn =
  | { kind: 'next'; what: string; evidence: string; done: string; verify: string }
  | { kind: 'ask'; question: string; options: string[]; direction?: string }
  | { kind: 'none'; looked: string }
  | { kind: 'verdict'; verdict: VerdictWord; reason: string };

export type ParsedHandIn = { ok: true; hand: HandIn } | { ok: false; error: string };

const FIELDS = {
  what: ['what', '做什么'],
  evidence: ['evidence', '证据'],
  done: ['done', '算对', '做成什么样算对'],
  verify: ['verify', '怎么验'],
  question: ['question', '问题'],
  options: ['options', '选项'],
  direction: ['direction', '方向页', '方向'],
} as const;
type Field = keyof typeof FIELDS;

const VERDICTS: Readonly<Record<string, VerdictWord>> = { pass: 'pass', redo: 'redo', drop: 'drop', 通过: 'pass', 退回: 'redo', 扔掉: 'drop' };

/**
 * What an agent handed in: `words` are the command's (`['next']`, `['verdict', 'pass']`), `body` the
 * text it came with. The same for the command and for a block at the end of a reply.
 */
export function parseHandIn(words: readonly string[], body: string, locale: Locale = 'en'): ParsedHandIn {
  const text = body.trim();
  const refuse = (key: IterateMessageKey, params?: Record<string, string | number>): ParsedHandIn => ({ ok: false, error: tIterate(locale, key, params) });
  const [word = '', second = ''] = words.map((w) => w.toLowerCase());
  if (word !== 'next' && word !== 'ask' && word !== 'none' && word !== 'verdict') return refuse('refuse.action', { word });
  const verdict = word === 'verdict' ? VERDICTS[second] : undefined;
  if (word === 'verdict' && !verdict) return refuse('refuse.verdictWord', { word: second });
  if (!text) return refuse('refuse.empty');
  const hand = verdict ? ({ kind: 'verdict', verdict, reason: text } as const) : read(word as 'next' | 'ask' | 'none', text);
  if ('missing' in hand) return refuse('refuse.missing', { fields: hand.missing.join(', '), example: hand.missing[0]! });
  const long = tooLong(hand);
  return long ? refuse('refuse.tooLong', long) : { ok: true, hand };
}

function read(word: 'next' | 'ask' | 'none', text: string): HandIn | { missing: string[] } {
  if (word === 'none') return { kind: 'none', looked: text };
  if (word === 'next') {
    const f = fieldsOf(text, ['what', 'evidence', 'done', 'verify']);
    const missing = (['what', 'evidence', 'done', 'verify'] as const).filter((k) => !f[k]);
    return missing.length ? { missing } : { kind: 'next', what: f.what!, evidence: f.evidence!, done: f.done!, verify: f.verify! };
  }
  // The page is last and may hold any heading, so nothing after it is read as a part.
  const f = fieldsOf(text, ['question', 'options', 'direction'], 'direction');
  const question = f.question ?? (f.options === undefined && f.direction === undefined ? text : '');
  if (!question && !f.direction) return { missing: ['question'] };
  const options = (f.options ?? '')
    .split('\n')
    .map((l) => l.replace(/^\s*(?:[-*+]|\d+[.)、])\s*/, '').trim())
    .filter(Boolean)
    .slice(0, 6);
  return { kind: 'ask', question, options, ...(f.direction ? { direction: f.direction } : {}) };
}

function tooLong(hand: HandIn): { field: string; length: number; max: number } | undefined {
  for (const [field, value] of Object.entries(hand)) {
    if (field === 'kind' || typeof value !== 'string') continue;
    const max = field === 'direction' ? ITERATE.directionChars : ITERATE.fieldChars;
    if (value.length > max) return { field, length: value.length, max };
  }
  return undefined;
}

/**
 * `name: …` parts, each starting on a line of its own and running to the next. A name counts once:
 * a later line that happens to begin with it is text. `last` ends the reading of names.
 */
function fieldsOf(text: string, names: readonly Field[], last?: Field): Partial<Record<Field, string>> {
  const out: Partial<Record<Field, string>> = {};
  let current: Field | undefined;
  for (const line of text.split('\n')) {
    const found = current !== undefined && current === last ? undefined : fieldStart(line, names, out);
    if (found) {
      current = found.name;
      out[current] = found.rest;
    } else if (current) {
      out[current] = `${out[current] ?? ''}\n${line}`;
    }
  }
  for (const name of names) if (out[name] !== undefined) out[name] = unfolded(out[name]);
  return out;
}

/** Written as YAML would have it, a value begins with `|` and stands indented. */
function unfolded(value: string): string {
  const lines = value.trim().split('\n');
  if (!/^[|>][+-]?$/.test(lines[0]!)) return value.trim();
  const rest = lines.slice(1);
  const indent = Math.min(...rest.filter((l) => l.trim()).map((l) => l.length - l.trimStart().length));
  return rest.map((l) => l.slice(indent)).join('\n').trim();
}

function fieldStart(line: string, names: readonly Field[], seen: Partial<Record<Field, string>>): { name: Field; rest: string } | undefined {
  const m = /^\s*(#{1,6}\s*)?(?:\*\*)?\s*([^\s:：*#]+)\s*(?:\*\*)?\s*([:：]?)\s*(?:\*\*)?\s*(.*)$/.exec(line);
  // A name stands with a colon, or alone as a heading.
  if (!m || !(m[3] || (m[1] && !m[4]))) return undefined;
  const word = m[2]!.toLowerCase();
  const name = names.find((n) => (FIELDS[n] as readonly string[]).includes(word));
  return name && seen[name] === undefined ? { name, rest: m[4]! } : undefined;
}

const OPENS = /^\s*(`{3,}|~{3,})\s*(?:fleetherd\s+)?iterate\b[ \t]*(.*)$/i;
/** A web page an agent answers through may drop what stands beside the fence (Gemini's does, 2026-12-23). */
const OPENS_PLAIN = /^\s*(`{3,}|~{3,})\s*(?:text|txt|plain|plaintext|ya?ml|md|markdown)?\s*$/i;
const COMMAND = /^\s*(?:fleetherd\s+)?iterate\s+((?:next|ask|none|verdict|page)\b.*)$/i;

interface Opening {
  /** The command's words. */
  words: string[];
  /** The line its text begins on. */
  from: number;
}

const wordsOf = (line: string): string[] => line.trim().split(/\s+/).filter(Boolean);

/** The block of `iterate`'s that line `i` opens, by the command's words: beside the fence, or first inside it. */
function named(lines: readonly string[], i: number): Opening | undefined {
  const info = OPENS.exec(lines[i]!)?.[2];
  if (info === undefined && !OPENS_PLAIN.test(lines[i]!)) return undefined;
  if (info?.trim()) return { words: wordsOf(info), from: i + 1 };
  const at = lines.findIndex((l, j) => j > i && l.trim());
  const words = info === undefined ? COMMAND.exec(lines[at] ?? '')?.[1] : (lines[at] ?? '');
  return words === undefined ? undefined : { words: wordsOf(words), from: at < 0 ? lines.length : at + 1 };
}

/** … or, where they are missing, by the part it begins with. */
function openingAt(lines: readonly string[], i: number): Opening | undefined {
  const byName = named(lines, i);
  if (byName || !OPENS_PLAIN.test(lines[i]!)) return byName;
  const at = lines.findIndex((l, j) => j > i && l.trim());
  const part = fieldStart(lines[at] ?? '', ['what', 'question'], {})?.name;
  return part && { words: [part === 'what' ? 'next' : 'ask'], from: at };
}

const FENCE = /^\s*(`{3,}|~{3,})/;

/** The last bare fence before `until` that can close the one on line `start`: a value may hold blocks itself. */
function closing(lines: readonly string[], start: number, until: number): number | undefined {
  const fence = FENCE.exec(lines[start]!)![1]!;
  for (let i = until - 1; i > start; i--) {
    const l = lines[i]!.trim();
    if (l.length >= fence.length && l === fence[0]!.repeat(l.length)) return i;
  }
  return undefined;
}

/** The text of a command written out whole, without the line its here-document ends on. */
function hereText(words: readonly string[], body: readonly string[]): string {
  const mark = /<<-?\s*['"]?(\w+)/.exec(words.join(' '))?.[1];
  const end = mark === undefined ? -1 : body.findIndex((l) => l.trim() === mark);
  return (end < 0 ? body : body.slice(0, end)).join('\n').trim();
}

const linesOf = (reply: string): string[] => reply.replace(/\r/g, '').split('\n');

function lastWhere(lines: readonly string[], fits: (i: number) => boolean): number {
  for (let i = lines.length - 1; i >= 0; i--) if (fits(i)) return i;
  return -1;
}

/**
 * The hand-in at the end of a reply, for an agent that cannot run commands: the last block opened
 * with `iterate`, closed by the last bare fence at least as long.
 */
export function handInBlock(reply: string): { words: string[]; body: string; closed: boolean } | undefined {
  const lines = linesOf(reply);
  let start = lastWhere(lines, (i) => OPENS.test(lines[i]!));
  if (start < 0) start = lastWhere(lines, (i) => openingAt(lines, i) !== undefined);
  if (start < 0) return undefined;
  const { words, from } = openingAt(lines, start)!;
  const end = closing(lines, start, lines.length);
  return { words, body: hereText(words, lines.slice(from, end)), closed: end !== undefined };
}

/** Every block of `iterate`'s in a reply. One quoted in the text of another is part of that: an even number of fences lies between the two. */
function namedBlocks(lines: readonly string[]): Array<Opening & { start: number; end?: number; until: number }> {
  const out: ReturnType<typeof namedBlocks> = [];
  for (let start = 0; start < lines.length; start++) {
    const found = named(lines, start);
    if (!found) continue;
    let until = start + 1;
    for (let fences = 0; until < lines.length; until++) {
      if (fences % 2 === 1 && named(lines, until)) break;
      if (FENCE.test(lines[until]!)) fences++;
    }
    const end = closing(lines, start, until);
    out.push({ ...found, start, until, ...(end !== undefined ? { end } : {}) });
    start = until - 1;
  }
  return out;
}

/**
 * The status page at the end of a reply, for an agent that cannot run `iterate page`, and the reply
 * without it: a hand-in has a block of its own, before or after. One with other text after it is not
 * taken, or a reply that shows somebody the command would overwrite the page with the example.
 */
export function pageBlock(reply: string): { page?: { body: string; closed: boolean }; rest: string } {
  const lines = linesOf(reply);
  const blocks = namedBlocks(lines);
  const pages = blocks.filter((b) => b.words[0]?.toLowerCase() === 'page');
  const last = pages.at(-1);
  if (!last) return { rest: reply };
  const cut = new Set(pages.flatMap((p) => Array.from({ length: (p.end ?? p.until - 1) - p.start + 1 }, (_, i) => p.start + i)));
  const rest = lines.filter((_, i) => !cut.has(i)).join('\n');
  const after = lines.slice((last.end ?? last.until) + 1, last.until);
  if (last === blocks.at(-1) && after.some((l) => l.replace(FENCE, '').trim())) return { rest };
  return { page: { body: hereText(last.words, lines.slice(last.from, last.end ?? last.until)), closed: last.end !== undefined }, rest };
}

/** Whether a reply ends with a block that says nothing of what it is: most likely a hand-in whose first line got lost. */
export const endsUnnamed = (reply: string): boolean => /(?:^|\n)\s*(?:`{3,}|~{3,})\s*$/.test(reply) && handInBlock(reply) === undefined;

/** Why `role` may not hand this in now, or undefined. Checked for the command and the block alike. */
export function refusalOf(
  it: Iteration,
  role: Role,
  hand: HandIn,
  ctx: { evidence: number; evidenceDir: string; locale?: Locale }
): string | undefined {
  const locale = ctx.locale ?? 'en';
  if (role === 'worker') return tIterate(locale, 'refuse.role.worker');
  if (hand.kind === 'verdict') return verdictRefusal(it, role, hand, ctx);
  if (role !== 'main') return tIterate(locale, 'refuse.role.next');
  if (it.status === 'ended') return tIterate(locale, 'refuse.ended');
  if (it.status === 'draft') return draftRefusal(it, hand, locale);
  switch (hand.kind) {
    case 'next':
      return it.item ? tIterate(locale, 'refuse.itemOpen', { n: it.item.n }) : undefined;
    case 'none':
      return it.phase === 'choose' ? undefined : tIterate(locale, 'refuse.notAsked');
    case 'ask':
      if (!hand.question) return noQuestion(locale);
      return it.asks.length >= ITERATE.openAsks ? tIterate(locale, 'refuse.asksFull', { count: it.asks.length }) : undefined;
    default: {
      const _exhaustive: never = hand;
      throw new Error(`unknown hand-in: ${JSON.stringify(_exhaustive)}`);
    }
  }
}

/** Only a page of the main agent's own needs no question with it: any other is the person's to say yes to. */
function draftRefusal(it: Iteration, hand: HandIn, locale: Locale): string | undefined {
  if (hand.kind !== 'ask' || hand.direction === undefined) return tIterate(locale, 'refuse.draft');
  return !hand.question && it.direction.text && it.direction.by === 'person' ? noQuestion(locale) : undefined;
}

const noQuestion = (locale: Locale): string => tIterate(locale, 'refuse.missing', { fields: 'question', example: 'question' });

function verdictRefusal(
  it: Iteration,
  role: Role,
  hand: Extract<HandIn, { kind: 'verdict' }>,
  ctx: { evidence: number; evidenceDir: string; locale?: Locale }
): string | undefined {
  if (role !== 'reviewer') return tIterate(ctx.locale, 'refuse.role.verdict');
  if (it.phase !== 'check' || !it.item?.commit) return tIterate(ctx.locale, 'refuse.noVerdictDue');
  if (hand.verdict === 'pass' && ctx.evidence === 0) return tIterate(ctx.locale, 'refuse.noEvidence', { evidenceDir: ctx.evidenceDir });
  return undefined;
}

/** Why `text` is no status page, or undefined. */
export function pageRefusal(text: string, locale: Locale = 'en'): string | undefined {
  if (!text) return tIterate(locale, 'refuse.page.empty');
  return text.length > ITERATE.pageChars ? tIterate(locale, 'refuse.page.long', { length: text.length, max: ITERATE.pageChars }) : undefined;
}

/** What the command prints for a hand-in that was taken. */
export function tookText(it: Iteration, hand: HandIn, locale: Locale = 'en'): string {
  if (hand.kind === 'verdict') return tIterate(locale, 'took.verdict', { commit: short(it.item?.commit) });
  if (hand.kind !== 'ask') return tIterate(locale, `took.${hand.kind}`);
  if (it.status === 'draft') return tIterate(locale, 'took.draft');
  return tIterate(locale, hand.direction !== undefined ? 'took.direction' : 'took.ask');
}

// ───────────────────────────── the messages ─────────────────────────────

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
      return joined([it.turn?.note ?? (length > ITERATE.pageChars ? t('main.pageLong', { length }) : t('main.pageMissing')), rewrite(it, t)]);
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
  return joined([t(drafts ? 'refuse.draft' : 'main.nudge'), it.turn?.note ?? '', what, unseenPage(it, t)]);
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
  const shelf = it.shelf.map((i) => `- #${i.n} ${i.title}${i.note ? ` (${oneLine(i.note, 160)})` : ''}`).join('\n');
  const asks = it.asks.map((a) => `- ${oneLine(a.question, 400)}`).join('\n');
  const now =
    busy && it.item
      ? section(t('main.busyTitle'), t('main.busy', { n: it.item.n, title: it.item.title }))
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
  const item = it.item;
  if (!item) throw new Error('no job to hand out');
  const note = it.turn?.note ?? item.note ?? '';
  const task = joined([
    section(t('worker.what'), item.what),
    section(t('worker.evidence'), item.evidence),
    section(t('worker.done'), item.done),
    added(sentOf(item), t, 1),
    t('worker.how', { branch: ctx.itemBranch, rules: ctx.rules.length ? t('worker.rules', { files: ctx.rules.join(', ') }) : '' }),
  ]);
  if (kind === 'nudge') return t(`worker.${workerNudge(it.turn?.nudge)}`, { note });
  if (kind === 'redo') return t('worker.redo', { note });
  if (kind !== 'conflict' && kind !== 'broken') return task;
  // Taken back off the shelf: a clean conversation, which has not seen the job.
  return item.rework ? joined([task, '---', t(`worker.${kind}`, { note })]) : t(`worker.${kind}`, { note });
}

const sentOf = (item: IterateItem): string[] | undefined => item.added?.slice(-ITERATE.records).map((text) => clip(text, ITERATE.wordChars));

/** `item.added` for the checker, who would send it back as unasked for, and for a worker that has not seen the conversation. */
function added(texts: readonly string[] | undefined, t: Say1, level: number): string {
  return texts ? section(t('worker.added'), texts.map((text) => `- ${text.replace(/\n/g, '\n  ')}`).join('\n'), level) : '';
}

function workerNudge(why: NudgeWhy | undefined): 'commit' | 'dirty' | 'broke' {
  return why === 'dirty' || why === 'broke' ? why : 'commit';
}

function reviewerMessage(it: Iteration, kind: MessageKind, ctx: MessageContext, t: Say1): string {
  const item = it.item;
  if (!item?.commit) throw new Error('no commit to check');
  const handIn = t('reviewer.handIn');
  if (kind === 'nudge') {
    return joined([it.turn?.nudge === 'evidence' ? t('reviewer.evidence') : t('reviewer.verdict'), it.turn?.note ?? '', handIn]);
  }
  const body = t('reviewer.body', {
    task: joined([section(t('worker.what'), item.what, 2), section(t('worker.evidence'), item.evidence, 2), section(t('worker.done'), item.done, 2), added(sentOf(item), t, 2)]),
    direction: it.direction.text || t('main.directionEmpty'),
    change: joined([`${item.base ?? ''}..${item.commit}`, ctx.change ?? '']),
    verify: item.verify,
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
  const n = it.item?.n ?? it.told ?? '';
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
function recordLine(r: IterateRecord, t: Say1, name = r.key.startsWith('r') ? '' : `#${r.key} `): string {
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

function askedText(asked: AskedJob, t: Say1): string {
  return joined([
    `# ${t('record.asked')}\n${section(t('worker.what'), asked.what, 2)}`,
    section(t('worker.evidence'), asked.evidence, 2),
    section(t('worker.done'), asked.done, 2),
    section(t('record.verify'), asked.verify, 2),
    withMore(added(asked.added, t, 2), asked.addedMore, t),
  ]);
}

/** Newest last, as many of the newest as fit. */
function wordLines(it: Iteration, t: Say1): string {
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

// ───────────────────────────── text ─────────────────────────────

function section(title: string, body: string, level = 1): string {
  return `${'#'.repeat(level)} ${title}\n${body.trim()}`;
}

function joined(parts: readonly string[]): string {
  return parts.filter((p) => p.trim()).join('\n\n');
}

function oneLine(text: string, max: number): string {
  return clip(text.replace(/\s+/g, ' ').trim(), max);
}

const TITLE_CHARS = 60;

/** A job's name: the first line of what is to be done, or the first sentence of a line that is too long for one. */
export function titleOf(what: string): string {
  const line = what.split('\n').map((l) => l.replace(/^\s*(?:#{1,6}|[-*+]|\d+[.)])\s+/, '').replace(/\*\*|`/g, '').trim()).find(Boolean) ?? '';
  const sentence = line.length > TITLE_CHARS ? /^.{4,}?(?:[。！？]|[.!?](?= ))/.exec(line)?.[0].replace(/[。.]$/, '') : undefined;
  return sentence && sentence.length <= TITLE_CHARS ? sentence : clip(line, TITLE_CHARS);
}

function short(sha: string | undefined): string {
  return sha?.slice(0, 9) ?? '';
}
