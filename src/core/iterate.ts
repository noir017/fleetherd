import type { ConversationAddress } from '../types.js';
import type { EntryBase } from './iterate-list.js';
import { NOTE_CHARS, type AskedJob, type JobStep } from './iterate-record.js';
import type { JobSpent, MeteredSession, Tally, TotalSpent } from './iterate-usage.js';
import { projectPath } from './project-path.js';

export type { JobStep } from './iterate-record.js';

/**
 * The iteration loop as data: one agent picks a job, a second does it, a third checks it, the
 * gateway merges, over and over (daemon/iterate-service.ts runs it). Here are the state, what is read
 * of it everywhere, and what an agent hands in.
 *
 * `reduce` (iterate-reduce.ts) is the only writer of the state and `stepOf` (iterate-due.ts) says what is
 * due, from the state and a few facts. Every step can be done again from the start, so a restart is: load
 * the state, ask `stepOf`. An effect's answer carries the `gen` it was started under and is dropped once
 * that has moved on. What lands is in iterate-merging.ts, what is said in iterate-messages.ts.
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

/** What there is of a job beside its place in the list. */
export interface IterateItem {
  n: number;
  title: string;
  /** The four parts of what is asked, all of them or none: a candidate and a rough one have none yet (`askedOf`). */
  what?: string;
  evidence?: string;
  done?: string;
  /** Never shown to the worker. */
  verify?: string;
  /** What the person told the worker about it since: the one who decides asked for that too. The agents are sent the latest of it (`sentOf`). */
  added?: string[];
  addedMore?: number;
  /** When a line took it up, the last time; absent on one nobody has begun. */
  startedAt?: number;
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

/** A job that is not over. */
export interface IterateEntry extends EntryBase, IterateItem {
  /** The topic it was picked in, by id. */
  pickedIn?: string;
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
  /** Of a picking that brought several jobs, not of a job: what it took is on record here, since nobody can tell how much of it was for which. */
  | 'picked'
  | 'none';

/** The topics a job was picked, done and checked in, by topic id; jobs that were picked together have the one of that. One stays in here after it was taken off the list: its conversation is in the history. */
export type JobTopics = Partial<Record<'worker' | 'reviewer' | 'pick', string>>;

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
  /** What it changed, the first of them; only the log has them. */
  files?: string[];
  /** How many more there were. */
  filesMore?: number;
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

export type MainPhase =
  /** The main agent picks. */
  | 'choose'
  /** It is told the outcome and rewrites the status page. */
  | 'wrap'
  | 'rest';
export type LinePhase =
  /** The worker's copy is put on the project's latest commit. */
  | 'prepare'
  | 'work'
  | 'check'
  /** Merged onto the latest commit and put through the project's checks; landed when it may be. */
  | 'merge';
export type Phase = MainPhase | LinePhase;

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

/** What an agent is asked for, and how that goes. */
export interface Owed {
  turn?: IterateTurn;
  fails: number;
  notBefore?: number;
  /** Moves whenever what is asked changes, each time to a number that nobody had before (`Iteration.gens`): an answer finds who it is for by it (`owedAt`), and nobody once that has moved on. */
  gen: number;
}

/** A job under way. Its entry has all that stays with it once it is off the line. */
export interface IterateLine extends Owed {
  /** The entry's number. */
  n: number;
  phase: LinePhase;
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
export const STATE_VERSION = 3;

export interface Iteration extends Owed {
  v: typeof STATE_VERSION;
  id: string;
  name: string;
  project: IterateProject;
  /** Where its copies and pages are on the project's machine, absolute. */
  home: string;
  platform: string;
  /** Each job has its own (`IterateItem.topics`). */
  topics: { main?: ConversationAddress };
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
  /**
   * What the main agent is at, with what is asked in its topic in the fields of `Owed`: `gen` is 0 while that is
   * nothing. Absent while a job is on a line: these, `pick` and the line take turns, and whoever wants to know
   * which it is asks `phaseOf` and `owedOf`.
   */
  phase?: MainPhase;
  /** While the next job is being picked. */
  pick?: Owed;
  /** The jobs under way: one at most, so far. Outside `reduce` they are read through the functions below alone. */
  lines: IterateLine[];
  /** Every job that is not over, in the order the person sees them. */
  entries: IterateEntry[];
  /** The last number given out for a `gen`. */
  gens: number;
  rest?: { until: number; why: RestWhy; at: number; full?: true };
  /** The main agent's conversation is being cleared outside the round's own order. */
  clear?: { state: 'page' | 'open'; sent: boolean; note?: string };
  /** The record the main agent is told of in `wrap`. */
  told?: string;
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

export type WaitWhy = IterateStatus | 'machine' | 'turn' | 'busy' | 'retry' | 'quota' | RestWhy;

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
    lines: [],
    entries: [],
    gen: 1,
    gens: 1,
    fails: 0,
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
export function settingsWith(now: IterateSettings, change: Partial<IterateSettings> = {}): IterateSettings {
  const { setup, checks, paths, ...rest } = { ...now, ...change };
  const own = [...new Set((paths ?? []).flatMap((p) => projectPath(p) ?? []))];
  return {
    ...rest,
    ...(own.length ? { paths: own } : {}),
    checks: checks.map((c) => c.trim()).filter(Boolean),
    ...(setup?.trim() ? { setup: setup.trim() } : {}),
  };
}

// ── What is read of it ──

/** The job on a line. */
export function jobOf(it: Iteration, line = 0): IterateEntry | undefined {
  const n = it.lines[line]?.n;
  return n === undefined ? undefined : it.entries.find((e) => e.n === n);
}

/** The line job `n` is on, while it is under way. */
export const lineOf = (it: Iteration, n: number): IterateLine | undefined => it.lines.find((l) => l.n === n);

/** The main agent is the one at work, or nobody is: no job is on a line. */
export const mainPhase = (it: Iteration): boolean => it.lines.length === 0;

/** How far the loop is: with the job on the line, or else with the main agent. */
export const phaseOf = (it: Iteration): Phase => it.lines[0]?.phase ?? it.phase ?? 'rest';

/** Where it is kept what is asked for now, of whichever it is; the thing itself, for `reduce` to change. */
export const owedOf = (it: Iteration): Owed => it.lines[0] ?? it.pick ?? it;
/** Who an answer with this `gen` is for; undefined once that has moved on. */
export const owedAt = (it: Iteration, gen: number): Owed | undefined => (gen ? [...it.lines, ...(it.pick ? [it.pick] : []), it].find((o) => o.gen === gen) : undefined);
export const turnOf = (it: Iteration): IterateTurn | undefined => owedOf(it).turn;

/** What was asked of a job, in its four parts. */
export const askedOf = ({ what = '', evidence = '', done = '', verify = '' }: IterateItem): Pick<AskedJob, 'what' | 'evidence' | 'done' | 'verify'> => ({ what, evidence, done, verify });

/** The jobs that got through their check, in the order they did, whatever still has to happen to them. */
export const shelfOf = (it: Iteration): IterateEntry[] => it.entries.filter((e) => e.state === 'waiting');

/** Jobs that wait for the person. */
export function waitingItems(it: Iteration): IterateEntry[] {
  return it.entries.filter((i) => i.shelf === 'waiting' || i.shelf === 'blocked');
}

/** The shelf is full and there is still work that does not end up on it: only that is picked. */
export function onlyUnshelved(it: Iteration): boolean {
  return it.settings.merge !== 'ask' && waitingItems(it).length >= ITERATE.shelf;
}

/** What lands by itself besides documentation. */
export const ownPaths = (it: Iteration): readonly string[] => (it.settings.merge === 'paths' ? (it.settings.paths ?? []) : []);

export function turnFor(role: Role, kind: TurnKind, extra: Partial<IterateTurn> = {}): IterateTurn {
  return { role, kind, sent: false, nudges: 0, ...extra };
}

/** The page the main agent goes by. A state of before 2026-12-24 does not say what it saw: then what was last read. */
export const knownPage = (it: Iteration): string => it.pageSeen ?? it.page?.text ?? '';

/** The topic a role works in now, once it is open; none for the other two between jobs. */
export function placeOf(it: Iteration, role: Role): ConversationAddress | undefined {
  return role === 'main' ? it.topics.main : jobOf(it)?.topics?.[role];
}

/** By topic id, as a record names them. */
export function topicIds(item: Pick<IterateItem, 'topics'>): JobTopics {
  const { worker, reviewer } = item.topics ?? {};
  return { ...(worker?.thread ? { worker: worker.thread } : {}), ...(reviewer?.thread ? { reviewer: reviewer.thread } : {}) };
}

// ───────────────────────────── handing in ─────────────────────────────

/** A job as it is written out. */
export interface JobText {
  what: string;
  evidence: string;
  done: string;
  verify: string;
  /** What it will change (`EntryBase.touches`). */
  touches?: string[];
}

export type HandIn =
  /** `n`: the entry this writes out. */
  | ({ kind: 'next'; n?: number } & JobText)
  | { kind: 'ask'; question: string; options: string[]; direction?: string }
  | { kind: 'none'; looked: string }
  /** `notes`: the small things it came across. They stand in `reason` too. */
  | { kind: 'verdict'; verdict: VerdictWord; reason: string; notes: string[] }
  /** Not to be done: an entry, or something that was looked at and is none (`title`). */
  | { kind: 'decline'; n?: number; title?: string; why: string }
  | { kind: 'add'; text?: string; job?: JobText }
  | { kind: 'move'; n: number; to: 'first' | 'last' | { before: number } }
  | { kind: 'pause'; why?: string }
  /** The worker found nothing to change. */
  | { kind: 'unneeded'; why: string };

/** What the loop does something with. The rest is read and answered that it cannot be used yet (`takenNow`). */
export type TakenHandIn = Extract<HandIn, { kind: 'next' | 'ask' | 'none' }> | (Omit<Extract<HandIn, { kind: 'verdict' }>, 'notes'> & { notes?: string[] });
