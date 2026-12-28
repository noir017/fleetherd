import type { ConversationAddress } from '../types.js';
import type { EntryBase } from './iterate-list.js';
import { NOTE_CHARS, type AfterResult, type AskedJob, type JobStep } from './iterate-record.js';
import type { JobSpent, MeteredSession, Tally, TotalSpent } from './iterate-usage.js';
import { inPlaces, projectPath } from './project-path.js';

export type { JobStep } from './iterate-record.js';

/**
 * The iteration loop as data: one agent picks jobs, a second does one, a third checks it, the
 * gateway merges, over and over (daemon/iterate-service.ts runs it). Here are the state, what is read
 * of it everywhere, and what an agent hands in.
 *
 * `reduce` (iterate-reduce.ts) is the only writer of the state and `stepsOf` (iterate-due.ts) says what is
 * due, from the state and a few facts. Every step can be done again from the start, so a restart is: load
 * the state, ask `stepsOf`. An effect's answer carries the `gen` it was started under and is dropped once
 * that has moved on. What lands is in iterate-merging.ts, what is said in iterate-messages.ts and
 * iterate-pick.ts.
 */

export const ROLES = ['main', 'worker', 'reviewer'] as const;
export type Role = (typeof ROLES)[number];

/** Where its agents work. The main agent has two: the topic a person talks to it in, and one it picks jobs in, each time a new one. */
export const DESKS = ['main', 'pick', 'worker', 'reviewer'] as const;
export type Desk = (typeof DESKS)[number];
export type MainDesk = 'main' | 'pick';

/** A desk among all there are: each line has a worker's and a reviewer's, the first line by the plain names. */
export type Post = Desk | `${JobRole}-${FurtherLine}`;

/** Whose settings, quota and name go for a desk. */
export const roleAt = (desk: Desk): Role => (desk === 'pick' ? 'main' : desk);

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
  nudges: { main: 3, pick: 3, worker: 2, reviewer: 2 } satisfies Record<Desk, number>,
  /** The waits before a step that failed is tried again; past the last one it is given up. */
  retryMs: [MINUTE, 5 * MINUTE, 15 * MINUTE],
  /** After an agent's usage limit when reset time is unknown: 15m for the first 2h, then hourly, pausing after 24h. */
  limitMs: 15 * MINUTE,
  limitSlowAfterMs: 2 * 60 * MINUTE,
  limitSlowMs: 60 * MINUTE,
  limitCapMs: 24 * 60 * MINUTE,
  /** How long a single quota-recovery probe must run without a limit error before releasing peers in its pool. */
  quotaProbeConfirmMs: 5 * MINUTE,
  /** How often the project is looked at for the sake of what waits for the person, where nothing else has it looked at. */
  shelfLookMs: 10 * MINUTE,
  /** An agent's quota is nearly down to its floor with so many percent above that, or fewer: then one job is done at a time. */
  quotaNear: 10,
  /** Jobs lost to trouble in a row before the iteration pauses. */
  troubles: 5,
  troubleRestMs: 10 * MINUTE,
  /** After the first, second and later job in a row that came to nothing, whatever the reason; past the last wait the iteration pauses. */
  fruitlessMs: [0, 10 * MINUTE, 30 * MINUTE, 60 * MINUTE, 2 * 60 * MINUTE],
  /** After the first, the second and every later picking in a row that queued nothing. */
  noneMs: [30 * MINUTE, 2 * 60 * MINUTE, 6 * 60 * MINUTE],
  /** While the direction is drafted: how long the person has to be quiet before the main agent is reminded of it. */
  nudgeQuietMs: 5 * MINUTE,
  openAsks: 3,
  records: 20,
  /** Records the state has: those of pickings are among them, and the main topic's daily card is made from these. */
  recent: 40,
  /** How many times of finding a job are kept: as many as a day may be allowed. */
  found: 50,
  routines: 20,
  /** Jobs that are over whose cards can still change: one called off may turn out to be in after all. */
  over: 10,
  /** How many `iterate records` lists without `--all`. */
  recordsListed: 50,
  words: 30,
  wordsChars: 4_000,
  wordChars: 1_500,
  /** How much of a reason a card goes by. */
  stepChars: 600,
  /** The page of a few sentences on what was found out. */
  pageChars: 1_500,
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
  /** The repository's root there, or any directory where there is no `branch`. */
  dir: string;
  /** The branch finished work lands on. Absent where jobs are done in the directory itself (`inPlace`): no copies, no commits, nothing to merge. */
  branch?: string;
  /** The remote's name in the project's own repository; absent for one that has none. */
  remote?: string;
}

/** One whose jobs are done in copies of it and merged. */
export type MergedProject = IterateProject & { branch: string };

/** Theirs to set, every one: on the page, or by an agent they ask for it (daemon/iterate-asked.ts). Nothing that is handed in changes one. */
export interface IterateSettings {
  /** What lands without the person: documentation, that and what is in `paths`, or nothing. In place it is whether they look at each job before the next is begun: `ask`, or `all` where they do not. */
  merge: 'docs' | 'paths' | 'ask' | 'all';
  /** Files and directories of the project (`projectPath`). */
  paths?: string[];
  /** All its jobs may change, documentation too, written as `paths` are: a job that changed anything else goes back to its worker. Absent: the whole project. */
  only?: string[];
  /** Percent of an agent's quota left under which its role waits; 0 never waits. */
  quotaFloor: number;
  /** When the results card is posted, `HH:MM` in the gateway's schedule zone. */
  cardAt: string;
  /** The project's own checks, one command each. */
  checks: string[];
  /** Run each time a copy is put at a commit. */
  setup?: string;
  /** What every job, and every check, has to keep to. */
  rules?: IterateRules;
  /** When the main agent looks for jobs by itself: always, and as many as it finds, where this is absent. */
  look?: IterateLook;
  /** When jobs are picked and begun: always, where this is absent. */
  hours?: IterateHours;
  /** Run once in the copy that is merged in when what the person took is in. No hand-in or suggested direction may reach it, and an agent only with the person's tap (security invariant 6). */
  after?: string;
  /** … and when a job went in by itself. */
  afterAuto?: true;
  /** How many jobs are done at a time: one, where this is absent. */
  lines?: 1 | 2 | 3;
  /** Absent: every job is checked. `some`: the main agent may say that a simple one is not. `none`: none is. `needsCheck` alone goes by it (iterate-check.ts; security invariant 6). */
  verify?: 'some' | 'none';
  /** Daily token budget in the gateway's schedule zone. Absent: unlimited. Only settable by the person on the page (security invariant 6). */
  dailyTokenBudget?: number;
}

/** `perDay` and `max` count what the main agent finds by itself: nothing a person wrote, no routine, and nothing a scheduled task brought. */
export type IterateLook =
  | { when: 'always'; perDay?: number }
  /** Once each time, for up to `max` queued (`STOCK`). */
  | { when: 'cron'; cron: string; max?: number }
  | { when: 'never' };

/** `HH:MM` both, never the same, in the gateway's schedule zone. With `to` before `from` they end on the next day, and are those of the day they began. */
export interface IterateHours {
  from: string;
  to: string;
  /** 0 is Sunday. Absent: every day. */
  days?: number[];
}

/** A change of them, as the page sends it: what is emptied, `false` or `null` is taken away. */
export type IterateSettingsChange = Omit<Partial<IterateSettings>, 'afterAuto' | 'hours' | 'verify' | 'dailyTokenBudget'> & {
  afterAuto?: boolean;
  hours?: IterateHours | null;
  verify?: IterateSettings['verify'] | 'all';
  dailyTokenBudget?: number | null;
};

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

/** Why a checked code job waited for the person instead of merging automatically. */
export type LandHold =
  | { why: 'ask' }
  | { why: 'empty' }
  | { why: 'only'; files: string[] }
  | { why: 'docs'; files: string[] }
  | { why: 'paths'; files: string[] }
  | { why: 'protected'; files: string[] }
  | { why: 'checks'; checks: string[] };

/** The two agents that work on one job. */
export type JobRole = Exclude<Role, 'main'>;

/** What there is of a job beside its place in the list. */
export interface IterateItem {
  n: number;
  title: string;
  /** The four parts of what is asked, all of them or none: a candidate and a rough one have none yet (`askedOf`). In place all but the first may be empty. */
  what?: string;
  evidence?: string;
  done?: string;
  /** Shown to the worker only of a job nobody else checks. */
  verify?: string;
  /** What the person told the worker about it since: the one who decides asked for that too. The agents are sent the latest of it (`sentOf`). */
  added?: string[];
  addedMore?: number;
  /** When a line took it up, the last time; absent on one nobody has begun. */
  startedAt?: number;
  /** The project's commit the work started from, or was last brought up to. */
  base?: string;
  /** The commit under check, and once that passed the one that is merged. In place it is which of its worker's hand-ins that is (`handedAt`). */
  commit?: string;
  /** In place: how often its worker handed it in, and what it said the last time. */
  handed?: { n: number; text: string };
  files?: string[];
  verdict?: Verdict;
  /** What its worker says it tried, while it is being checked: with the check called off, that is all there is. No agent is shown it. */
  said?: string;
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
  /** Why a ready code job did not merge automatically when it was checked at merge time. */
  landHold?: LandHold;
  /** The person took it: it lands once it can, without asking again. */
  accepted?: true;
  /** Rework started in a clean conversation from `commit`: off the shelf, or once automatically when a reworked worker stalled without a new commit. */
  rework?: 'redo' | 'broken' | 'conflict' | 'outside' | 'back';
  /** Already switched once automatically to a fresh worker conversation after stalling on rework. */
  restarted?: true;
  /** What passed its check, while it is done over without the person having asked for that: should nothing come of it, they have this again. */
  passed?: { commit: string; files?: string[]; verdict?: Verdict; why: string };
  shelf?: ShelfState;
  doneAt?: number;
  /** Where it is done and checked. Absent on a job that waited already when each got topics of its own. */
  topics?: JobPlaces;
  /** Earlier sub-agent topics replaced before this job ended (e.g. rework on another line or reopened topic). */
  priorTopics?: PastTopic[];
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
  /** The line it is on, or was the last time: its agents have the copies of that one. Absent for the first. */
  line?: FurtherLine;
}

/** Of the lines jobs are done on there is always the first, and these when the person has them. */
export type FurtherLine = 2 | 3;

export type JobPlaces = Partial<Record<JobRole, ConversationAddress>>;

/** A sub-agent topic replaced before its job or picking ended, kept so counts and history stay complete. */
export interface PastTopic {
  id: string;
  role: Exclude<Desk, 'main'>;
  at: number;
}

/** A topic no agent works in any more, until it is off the list. */
export interface GoneTopic {
  role: Exclude<Desk, 'main'>;
  at: ConversationAddress;
  /** The job it was for, or the number of the picking; absent for the ones every job had. */
  n?: number;
  /** As on the job. */
  line?: FurtherLine;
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
  unchecked?: true;
  delivery?: RecordDelivery;
  verification?: RecordVerification;
  decision?: RecordDecision;
}

/** Whether the worker produced a valid hand-in or commit for this record. */
export type RecordDelivery = 'delivered' | 'none';
/** Whether an independent check passed, was explicitly waived, failed, or never completed. */
export type RecordVerification = 'passed' | 'waived' | 'failed' | 'none';
/** How a person acted on the job, when it was a manual decision. */
export type RecordDecision = 'accepted' | 'bypassed' | 'refused' | 'skipped' | 'declined';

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
  /** The job's number, or `r<n>` for the nth picking, where that queued no job or more than one. */
  key: string;
  at: number;
  outcome: Outcome;
  title: string;
  note?: string;
  /** How many characters of that were too many to keep. */
  noteMore?: number;
  /** What it came on the list in, as the person, a scheduled task or a check wrote it: the log alone has it. */
  words?: string;
  /** The scheduled task that sent those. The log alone has it, too. */
  task?: string;
  /** Absent on a record of a version that did not keep it, on one from the state, and on a job that was never written out. */
  asked?: AskedJob;
  steps?: JobStep[];
  commit?: string;
  /** What it changed, the first of them; only the log has them. */
  files?: string[];
  /** How many more there were. */
  filesMore?: number;
  /** The merge on the project's branch. */
  landed?: string;
  /** What came of the person's command after that, the last time it ran: the same on each job it ran for. */
  after?: AfterResult;
  sentBack?: number;
  evidence?: EvidenceFile[];
  /** Nobody but its worker looked at what was merged, or was to be. What that saw is on its last piece of work. */
  unchecked?: true;
  /** Whether the worker produced a valid delivery (commit or explicit hand-in). Absent on legacy records. */
  delivery?: RecordDelivery;
  /** Verification outcome recorded separately from delivery and scheduling outcome. Absent on legacy records. */
  verification?: RecordVerification;
  /** Manual disposition recorded separately from delivery and verification. */
  decision?: RecordDecision;
  /** Absent for a job from before each had topics of its own. */
  topics?: JobTopics;
  /** Earlier sub-agent topics replaced before the final topics on this record. */
  priorTopics?: PastTopic[];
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
  /** Jobs are being picked. */
  | 'choose'
  | 'rest';
export type LinePhase =
  /** The worker's copy is put on the project's latest commit. */
  | 'prepare'
  | 'work'
  | 'check'
  /** Merged onto the latest commit and put through the project's checks; landed when it may be. */
  | 'merge';
export type Phase = MainPhase | LinePhase;

/** `page`: the draft is there, and the page that came with it could not be saved. */
export type TurnKind = 'draft' | 'opening' | 'nudge' | 'redo' | 'conflict' | 'broken' | 'outside' | 'page' | 'back';
export type NudgeWhy = 'result' | 'commit' | 'dirty' | 'broke' | 'verdict' | 'evidence';

/** The message an agent owes an answer to. */
export interface IterateTurn {
  role: Desk;
  kind: TurnKind;
  nudge?: NudgeWhy;
  /** What a reminder quotes: a refusal, the files left uncommitted, why the last turn broke off. */
  note?: string;
  /** `pick`: what of its last reply was taken, as that was answered, and what was not and why. */
  took?: string[];
  wrong?: string[];
  sent: boolean;
  /** When it went out: a reply from before then answers something else. */
  at?: number;
  nudges: number;
}

/** Persisted quota-limit wait state for one owed step. */
export interface IterateLimit {
  why: 'quota';
  since: number;
  tries: number;
  until: number;
  at: number;
  unknownMs?: number;
  known?: true;
}

/** What an agent is asked for, and how that goes. */
export interface Owed {
  turn?: IterateTurn;
  fails: number;
  notBefore?: number;
  limit?: IterateLimit;
  /** Moves whenever what is asked changes, each time to a number that nobody had before (`Iteration.gens`): an answer finds who it is for by it (`owedAt`), and nobody once that has moved on. */
  gen: number;
}

/** Jobs being picked. What it queues is on the list at once, and may be begun before it is over. */
export interface Picking extends Owed {
  /** Its topic, once that is open. */
  topic?: ConversationAddress;
  /** Earlier picking topics replaced during the same round. */
  priorTopics?: PastTopic[];
  /** The jobs it has queued. */
  jobs: number[];
  /** How many that were queued it took off the list, its own among them. */
  crossed?: number;
  /** Something was handed in, since it was last asked or before that: with either it may end. */
  took?: 'now' | 'before';
  /** The person was asked something: with nothing else, others are looked for at once that do not depend on it. */
  asked?: true;
  /** Where it looked and found nothing more. */
  looked?: string;
  spent?: Tally;
  /** So many more jobs may it find by itself; absent where nothing limits that. */
  room?: number;
  /** The time it is for (`IterateLook` `cron`), which is done with once this is over. */
  look?: number;
}

/** A job that comes again and again, as the person wrote it: it goes on the list by itself, ready to be done. */
export interface IterateRoutine {
  id: string;
  cron: string;
  what: string;
  done?: string;
  verify: string;
  touches?: string[];
  /** Whether its jobs are checked; absent: as the settings have it. */
  check?: boolean;
  off?: true;
  /** When it was made, put on another time or put on again, or the iteration went on: nothing from before that is made up for. */
  since: number;
  /** The last time that is dealt with. `n` is the job it became, or for `busy` the one before it that was not over. */
  last?: { planned: number; n?: number; skipped?: 'busy' | 'missed' | 'paused' };
}

/** A job under way. Its entry has all that stays with it once it is off the line. */
export interface IterateLine extends Owed {
  /** The entry's number. */
  n: number;
  phase: LinePhase;
  /** Somebody stopped its agent while there were several lines: this one alone waits for the person to have it go on. */
  stopped?: true;
}

export type IterateStatus = 'draft' | 'running' | 'paused' | 'ended';
/** `main`: the main agent, from the topic where it talks with the person. `after`: the command that runs once work is in failed. */
export type PauseWhy = 'person' | 'main' | 'stopped' | 'shelf' | 'errors' | 'fruitless' | 'foreign' | 'agent' | 'topic' | 'after' | 'quota';

export interface IteratePause {
  why: PauseWhy;
  note?: string;
  at: number;
}

export interface IteratePage {
  text: string;
  at: number;
}

/**
 * The version of a state on disk. Raise it when a field gets a value the version before does not know: a
 * gateway that is rolled back leaves a file of a higher one where it is, and sets one with a value it does
 * not know aside as damaged. A new field needs no other number.
 */
export const STATE_VERSION = 7;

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
  /** `over`: the one that stood when the person's command failed, and stands again once that goes through. */
  pause?: IteratePause & { over?: IteratePause };
  /** The one that counts; the file beside the copies is written from it every round. */
  direction: { text: string; version: number; at: number; by: 'person' | 'main' };
  /** The page of what was found out, as it was last read. The file is the only copy that counts. */
  page?: IteratePage;
  /** The page as the main agent last saw it at each of its desks, by whatever way: what it writes there may replace only this. */
  pageSeen?: Partial<Record<MainDesk, string>>;
  /**
   * The page is still the status page of before there was a list, which the next picking boils down. `here`: what is on
   * the project's machine is in no copy yet, and nobody is let near it before it is.
   */
  oldPage?: 'here' | 'kept';
  /** The last picking, or the one under way: which it is, when it began, and how many numbers had been given out by then (`items`). */
  round: { n: number; at: number; items: number };
  /** While jobs are being picked, which goes on beside a job under way. */
  pick?: Picking;
  /** The jobs under way, in the order they were taken up. Outside `reduce` they are read through the functions below alone. The fields of `Owed` beside them are the main topic's: a draft, and nothing (`gen` 0) once that is over. */
  lines: IterateLine[];
  /** Every job that is not over, in the order the person sees them. */
  entries: IterateEntry[];
  /** The last number given out for a `gen`. */
  gens: number;
  /** No jobs are looked for before then: the last picking found none, or nobody could pick. */
  rest?: { until: number; why: 'none' | 'trouble'; at: number };
  /** Nor is one begun that an agent put on the list: the last ones came to nothing. */
  slow?: { until: number; at: number };
  /**
   * Of the talk with the person in the main topic, once that is what the topic is for. `clear`: they cleared it, and
   * that is still to be done. `brief`: its agent has not been told how things stand, so their next words there go
   * with that (`chatMessage`).
   */
  chat?: 'clear' | 'brief';
  /** When that conversation last began anew. */
  mainSince?: number;
  /** The latest records, without what makes them long and without those of what was never begun. */
  recent: IterateRecord[];
  gone?: GoneTopic[];
  over?: OverJob[];
  asks: IterateAsk[];
  words: IterateWord[];
  lastSaidAt?: number;
  /** When they last spoke to the main agent, or another agent did, until the turn that heard it is over. */
  talk?: number;
  /** What the main agent last told the person, for them to read. Every other turn of its is the loop's own. */
  answered?: { at: number; line: string; failed?: true };
  /** Numbers given out so far. */
  items: number;
  routines?: IterateRoutine[];
  /** Of the times jobs are looked for at (`settings.look`): as with a routine. `full`: as many were queued as there should be. */
  looks?: { since: number; last?: { planned: number; skipped?: 'missed' | 'paused' | 'full' | 'hours' } };
  /** When the main agent found its last jobs by itself. */
  found?: number[];
  askSeq: number;
  nones: number;
  troubles: number;
  /** Jobs in a row that neither reached the shelf nor went in: none when absent. */
  fruitless?: number;
  /** The project's latest commit when it was last looked at: only `main` and a landing move it, never back. */
  mainSha?: string;
  /** The person's command is owed for these jobs, the last of which made `sha`; `ran`: it was started then, and that is on the disk before it is (iterate-after.ts). */
  after?: { sha: string; jobs: number[]; at: number; ran?: number };
  /** Absent on one from before turns were counted, until the first is. */
  spent?: TotalSpent;
  /** The agents' conversations counted lately, the latest last. */
  sessions?: MeteredSession[];
  /** Whose conversation was cleared for a message and has had no turn told of since: whatever it says it cost was from there on. */
  fresh?: Post[];
  /** The day (`YYYY-MM-DD`) the last results card was for, and when it was posted. */
  card?: { day: string; at: number };
  createdAt: number;
  updatedAt: number;
}

/** `entry`: all that is queued waits for other jobs to be taken. A time with it is that of the next picking. */
export type RestWhy = 'none' | 'trouble' | 'fruitless' | 'quiet' | 'entry';

/**
 * `hours`: not in the hours it works in. `look`: no jobs are looked for now, and with no time given not at all.
 * `rough`: none are, but a sentence that was left as it was is taken up again then.
 * `turn` with a time and no role: the next job is not to be begun before that. `queue`: another iteration is
 * merging into the project. `stopped`: of one line alone, until the person has it go on.
 */
export type WaitWhy = IterateStatus | 'stopped' | 'machine' | 'turn' | 'busy' | 'retry' | 'quota' | 'budget' | 'hours' | 'look' | 'rough' | 'queue' | RestWhy;

export interface NewIteration {
  id: string;
  name: string;
  project: IterateProject;
  home: string;
  platform: string;
  roles?: Partial<Record<Role, RoleChoice>>;
  settings?: IterateSettingsChange;
  direction?: string;
}

/** A new iteration. With no direction given, its main agent is asked to draft one, unless it can do without. */
export function newIteration(input: NewIteration, now: number): Iteration {
  const follow: RoleChoice = { follow: true };
  const settings = settingsFor(input.project, settingsWith(inPlace(input) ? { ...DEFAULT_ITERATE_SETTINGS, ...IN_PLACE_SETTINGS } : DEFAULT_ITERATE_SETTINGS, input.settings));
  const drafts = !input.direction?.trim() && needsDirection({ project: input.project, settings });
  return {
    v: STATE_VERSION,
    id: input.id,
    name: input.name,
    project: input.project,
    home: input.home,
    platform: input.platform,
    topics: {},
    roles: { main: input.roles?.main ?? follow, worker: input.roles?.worker ?? follow, reviewer: input.roles?.reviewer ?? follow },
    settings,
    status: 'draft',
    direction: { text: input.direction?.trim() ?? '', version: 1, at: now, by: 'person' },
    round: { n: 0, at: now, items: 0 },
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

/** An emptied command is none at all, a blank line is no check, and what limits nothing is no limit. */
export function settingsWith(now: IterateSettings, change: IterateSettingsChange = {}): IterateSettings {
  const { setup, checks, paths, only, look, hours, after, afterAuto, verify, lines, dailyTokenBudget, ...rest } = { ...now, ...change };
  const places = (list: readonly string[] = []): string[] => [...new Set(list.flatMap((p) => projectPath(p) ?? []))];
  const [own, bounds] = [places(paths), places(only)];
  const budget = positiveInt(dailyTokenBudget);
  return {
    ...rest,
    ...(look && !(look.when === 'always' && look.perDay === undefined) ? { look } : {}),
    ...(hours ? { hours: hoursWith(hours) } : {}),
    ...(own.length ? { paths: own } : {}),
    ...(bounds.length ? { only: bounds } : {}),
    checks: checks.map((c) => c.trim()).filter(Boolean),
    ...(setup?.trim() ? { setup: setup.trim() } : {}),
    // Without a command nothing is left on for the next one.
    ...(after?.trim() ? { after: after.trim(), ...(afterAuto ? { afterAuto: true } : {}) } : {}),
    ...(lines && lines > 1 ? { lines } : {}),
    ...(verify === 'some' || verify === 'none' ? { verify } : {}),
    ...(budget ? { dailyTokenBudget: budget } : {}),
  };
}

function positiveInt(n: number | null | undefined): number | undefined {
  if (typeof n !== 'number' || !Number.isFinite(n)) return undefined;
  const whole = Math.floor(n);
  return whole > 0 ? whole : undefined;
}

/** In place each job goes on by itself, unchecked, and nobody looks for more, until the person has it otherwise. */
const IN_PLACE_SETTINGS = { merge: 'all', verify: 'none', look: { when: 'never' } } as const satisfies Partial<IterateSettings>;

/** Without what says nothing where the jobs of that project are done. One at a time in place: there is one directory. */
export function settingsFor(project: IterateProject, settings: IterateSettings): IterateSettings {
  if (!inPlace({ project })) return settings.merge === 'all' ? { ...settings, merge: 'ask' } : settings;
  const { paths: _paths, only: _only, setup: _setup, after: _after, afterAuto: _auto, lines: _lines, ...rest } = settings;
  return { ...rest, merge: settings.merge === 'ask' ? 'ask' : 'all', checks: [] };
}

function hoursWith({ from, to, days: on = [] }: IterateHours): IterateHours {
  const days = [...new Set(on)].sort();
  return { from, to, ...(days.length > 0 && days.length < 7 ? { days } : {}) };
}

// ── What is read of it ──

/** Its jobs are done in the project's directory itself, and what is done there counts at once: no copies, no commits, nothing to merge. */
export const inPlace = ({ project }: Pick<Iteration, 'project'>): boolean => project.branch === undefined;

/** Nobody can pick jobs without one. In place the person may add all there are to be. */
export const needsDirection = ({ project, settings }: Pick<Iteration, 'project' | 'settings'>): boolean => !inPlace({ project }) || settings.look?.when !== 'never';

/** What its worker handed in last, as a commit stands for it elsewhere: each has a name of its own. */
export const handedAt = ({ handed }: Pick<IterateItem, 'handed'>): string | undefined => handed && `hand-in ${handed.n}`;

/** The job that holds up all others in place: it is done, or stuck, and the person has not said what becomes of it. */
export const holdsAll = (it: Iteration): IterateEntry | undefined => (inPlace(it) ? it.entries.find((e) => e.state === 'waiting' && e.shelf !== 'rework') : undefined);

/** How many jobs may be done at a time. */
export const linesOf = ({ settings }: Pick<Iteration, 'settings'>): number => settings.lines ?? 1;

/** Several are done at a time, or were until the person had it otherwise: what happens on one line is not to touch the others. */
export const several = (it: Iteration): boolean => Math.max(linesOf(it), it.lines.length) > 1;

/** Job `n`, while it is under way; without a number the one taken up first, for where there is only one. */
export function jobOf(it: Iteration, n = it.lines[0]?.n): IterateEntry | undefined {
  return n === undefined || !lineOf(it, n) ? undefined : it.entries.find((e) => e.n === n);
}

/** What job `n` has of a line, while it is under way. */
export const lineOf = (it: Iteration, n: number | undefined): IterateLine | undefined => it.lines.find((l) => l.n === n);

/** The number of the line a job is on: which copies its agents have. */
export const lineNo = (item: Pick<IterateEntry, 'line'> | undefined): 1 | FurtherLine => item?.line ?? 1;

/** No job is under way. */
export const idle = (it: Iteration): boolean => it.lines.length === 0;

/** Where a role of a line works, among all the desks there are. */
export const postOf = (desk: Desk, line: 1 | FurtherLine = 1): Post => (line === 1 || desk === 'main' || desk === 'pick' ? desk : `${desk}-${line}`);

/** How far the loop is, in one word: with the job taken up first, or else with the picking. */
export const phaseOf = (it: Iteration): Phase => it.lines[0]?.phase ?? (it.pick || it.status === 'draft' ? 'choose' : 'rest');

/** Where it is kept what is asked for at a desk, for one of a job's two with the job `n`, and how that goes; the thing itself, for `reduce` to change. The two of a job have one between them, and take turns. */
export const owedOf = (it: Iteration, desk: Desk, n = it.lines[0]?.n): Owed | undefined => (desk === 'main' ? it : desk === 'pick' ? it.pick : lineOf(it, n));
/** Who an answer with this `gen` is for; undefined once that has moved on. */
export const owedAt = (it: Iteration, gen: number): Owed | undefined => (gen ? [...it.lines, ...(it.pick ? [it.pick] : []), it].find((o) => o.gen === gen) : undefined);

/** The message this desk owes an answer to, or is about to. */
export function turnOf(it: Iteration, desk: Desk, n?: number): IterateTurn | undefined {
  const turn = owedOf(it, desk, n)?.turn;
  return turn?.role === desk ? turn : undefined;
}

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

/** Those of a job's files that it was not to change (`settings.only`). */
export const outOfPlace = ({ only }: IterateSettings, files: readonly string[] = []): string[] => (only ? files.filter((f) => !inPlaces(f, only)) : []);

export function turnFor(role: Desk, kind: TurnKind, extra: Partial<IterateTurn> = {}): IterateTurn {
  return { role, kind, sent: false, nudges: 0, ...extra };
}

/** The page the main agent goes by at a desk. A state of before 2026-12-24 does not say what it saw: then what was last read. */
export const knownPage = (it: Iteration, desk: MainDesk): string => it.pageSeen?.[desk] ?? it.page?.text ?? '';

/** The topic of a desk now, for one of a job's two with the job `n`, once it is open; none for those once the job is off its line, nor for picking while nobody does. */
export function placeOf(it: Iteration, desk: Desk, n?: number): ConversationAddress | undefined {
  if (desk === 'main') return it.topics.main;
  return desk === 'pick' ? it.pick?.topic : jobOf(it, n)?.topics?.[desk];
}

/** By topic id, as a record names them. */
export function topicIds(item: Pick<IterateEntry, 'topics' | 'pickedIn'>): JobTopics {
  const { worker, reviewer } = item.topics ?? {};
  return { ...(worker?.thread ? { worker: worker.thread } : {}), ...(reviewer?.thread ? { reviewer: reviewer.thread } : {}), ...(item.pickedIn ? { pick: item.pickedIn } : {}) };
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
  /** It is said to need no check, and why. Whether that counts is `checkGiven`'s to say (iterate-check.ts). */
  noCheck?: { why?: string };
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
  | { kind: 'unneeded'; why: string }
  /** The worker is done, where there is no commit to say so (`inPlace`). */
  | { kind: 'done'; text: string };

/** As the state takes it. The notes of a verdict stand in its reason too. */
export type TakenHandIn = Exclude<HandIn, { kind: 'verdict' }> | (Omit<Extract<HandIn, { kind: 'verdict' }>, 'notes'> & { notes?: string[] });
