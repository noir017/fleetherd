import type { ConversationAddress } from '../types.js';
import type { Locale } from './i18n/index.js';
import { tIterate, type IterateMessageKey } from './i18n/iterate.js';
import type { EntryBase } from './iterate-list.js';
import { NOTE_CHARS, type AskedJob, type JobStep } from './iterate-record.js';
import { short } from './iterate-text.js';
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

/** A job that is not over. */
export interface IterateEntry extends EntryBase, IterateItem {}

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
   * What the main agent is at, with what it owes in the fields of `Owed`. Absent while a job is on a line:
   * the two take turns, and whoever wants to know which it is asks `phaseOf` and `owedOf`.
   */
  phase?: MainPhase;
  /** The jobs under way: one at most, so far. Outside `reduce` they are read through the functions below alone. */
  lines: IterateLine[];
  /** Every job that is not over, in the order the person sees them. */
  entries: IterateEntry[];
  /** Moves whenever what is due changes, for the main agent or on a line. */
  gen: number;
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

/** Where it is kept what is asked for now, by the one or the other; the thing itself, for `reduce` to change. */
export const owedOf = (it: Iteration): Owed => it.lines[0] ?? it;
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
      return jobOf(it) ? tIterate(locale, 'refuse.itemOpen', { n: jobOf(it)!.n }) : undefined;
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
  if (phaseOf(it) !== 'check' || !jobOf(it)?.commit) return tIterate(ctx.locale, 'refuse.noVerdictDue');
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
  if (hand.kind === 'verdict') return tIterate(locale, 'took.verdict', { commit: short(jobOf(it)?.commit) });
  if (hand.kind !== 'ask') return tIterate(locale, `took.${hand.kind}`);
  if (it.status === 'draft') return tIterate(locale, 'took.draft');
  return tIterate(locale, hand.direction !== undefined ? 'took.direction' : 'took.ask');
}
