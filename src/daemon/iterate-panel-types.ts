import type { ConversationRef } from '../core/conversation.js';
import type {
  EvidenceFile,
  IterateAsk,
  IterateEntry,
  IteratePause,
  IterateRecord,
  IterateRoutine,
  IterateSettings,
  IterateSettingsChange,
  IterateStatus,
  Iteration,
  JobTopics,
  LandHold,
  PastTopic,
  Phase,
  Role,
  RoleChoice,
  RoleDefault,
  ShelfState,
  WaitWhy,
} from '../core/iterate.js';
import type { IterateHold } from '../core/iterate-due.js';
import type { EntryOrigin, EntrySource, EntryState, EntryWait } from '../core/iterate-list.js';
import type { BriefStep } from '../core/iterate-record.js';
import type { IterateSubagentCounts, IterateSubagentItem, IterateSubagentPage } from '../core/iterate-subagents.js';
import type { DailyTokenUsage, Tally, TotalSpent } from '../core/iterate-tally.js';

export type { IterateSubagentCounts, IterateSubagentItem, IterateSubagentPage };
import type { FilesPanelExpect } from '../platform/workbench.js';
import type { AgentCatalogGroup } from '../types.js';

// ── Iterations (`core/iterate.ts`, `daemon/iterate-panel.ts`) ──

export type { IterateEntry } from '../core/iterate.js';

/** A question on the topic row: a suggested direction is read on the iteration's page. */
export type IteratePanelAsk = Omit<IterateAsk, 'direction'> & { direction?: true };

/** One iteration as the list, the topic list and the strip over the composer draw it. Codes and times, no sentences: the page says them in its own language. */
export interface IteratePanelRow {
  id: string;
  name: string;
  /** `host` is absent for the gateway's own machine. */
  /** Without a `branch` its jobs are done in the directory itself. */
  project: { host?: string; dir: string; branch?: string };
  /** In place: the job nothing else is begun before, until the person has said what becomes of it. `note`: why it got no further. */
  held?: { n: number; title: string; at: number; note?: string };
  /** A draft that can be started without a direction: nobody has to go by one. */
  ready?: true;
  status: IterateStatus;
  /** Topic ids: the main one, and those of the job under way. One is absent until it is opened, and once it was deleted. */
  topics: Partial<Record<Role, string>>;
  round: number;
  phase: Phase;
  /** Why nothing moves, and until when. `turn` is an agent at work: `role` says whose. */
  wait?: { why: WaitWhy; role?: Role; until?: number };
  pause?: IteratePause & { over?: IteratePause };
  item?: { n: number; title: string; sentBack: number; since: number };
  /** Finished jobs waiting for the person. */
  waiting: number;
  /** Earliest `doneAt` among jobs waiting for the person (`waiting > 0`). */
  waitingAt?: number;
  /** Jobs on the shelf that could not land and need the person to act on them directly. */
  blocked?: Array<{ n: number; title: string; at: number; note?: string }>;
  /** The main agent's last answer to something the person said; its other turns are nobody's to read. */
  answered?: { at: number; line: string; failed?: true };
  asks: IteratePanelAsk[];
  /** The jobs being done now, each on a line of its own. */
  lines: IteratePanelLine[];
  /** So many may be, where that is more than one. */
  atOnce?: number;
  /** Jobs are being picked, in that topic. */
  pick?: { since: number; topic?: string };
  counts: IteratePanelCounts;
  /** Cumulative dispatched, currently running, and finished sub-agent topic counts (excluding the main topic). */
  subagents?: IterateSubagentCounts;
  /** Today's token usage in `tz`, distinguishing no record, unreported turns, partial reporting, and exact zero. */
  todayTokens?: DailyTokenUsage;
  /** The person's command for once work is in, while it runs (`ran`) or is still to. */
  after?: Iteration['after'];
  /** A picking the person asks for now would have something to do, whatever limits the ones that come by themselves. */
  canPick?: true;
  /** The zone every time of the iteration is in, that of the gateway's schedules. */
  tz: string;
}

export interface IteratePanelLine {
  n: number;
  title: string;
  phase: 'prepare' | 'work' | 'check' | 'merge';
  since: number;
  sentBack: number;
  wait?: IteratePanelRow['wait'];
  topics: JobTopics;
  priorTopics?: PastTopic[];
}

/** How many are on the list in each state. `doneToday`: passed the check or went in since midnight, where the gateway's schedules run. */
export type IteratePanelCounts = Record<EntryState | 'doneToday', number>;

/** What a topic is to an iteration, on its row (`Topic.iterate`). `row` is on the main topic's only. */
export interface IterateMark {
  id: string;
  /** `pick`: a topic jobs were picked in, one for each time. */
  role: Role | 'pick';
  /** The job the topic is for; absent on the main topic and on a `pick`. */
  job?: number;
  /** Where that job stands once nobody works on it: on the shelf, or `over`. Absent while it is under way. */
  state?: ShelfState | 'over';
  row?: IteratePanelRow;
}

/** The status page as it is on the project's machine now, or the copy last read when that cannot be asked. */
export type IteratePanelPage =
  | { ok: true; text: string; mtimeMs?: number; size?: number; sha256?: string; missing?: true }
  | { ok: false; error: string; text?: string; at?: number };

/** A finished job, waiting for the person or on its way in. */
export interface IteratePanelItem {
  n: number;
  title: string;
  what: string;
  evidence: string;
  done: string;
  verify: string;
  state: ShelfState;
  note?: string;
  /** What went into the project meanwhile and is in its way: the files, and the commits that brought it. Gone once its worker has put that right. */
  collided?: string;
  /** The checking agent's words, and what it left as proof; of one that was not checked its worker's. */
  reason: string;
  files: EvidenceFile[];
  commit: string;
  base: string;
  changed: string[];
  sentBack: number;
  /** No other agent looked at it. */
  unchecked?: true;
  oldFailures?: string[];
  landHold?: LandHold;
  doneAt: number;
  /** Absent for a job from before each had topics of its own. */
  topics?: JobTopics;
  priorTopics?: PastTopic[];
  /** What it took, in numbers: what was said of a step is in its record. */
  picked?: Tally;
  steps?: BriefStep[];
}

/** One thing on the list that is not over, short: `IteratePanel.entry` has all of it. */
export interface IteratePanelEntry {
  n: number;
  title: string;
  state: EntryState;
  source: EntrySource;
  at: number;
  /** The scheduled task that brought it; without a name that is deleted. */
  task?: { id: string; name?: string };
  /** The agent and topic that added it from outside this iteration's own main topic. */
  origin?: EntryOrigin;
  /** Cut to 200 characters. */
  words?: string;
  touches?: string[];
  /** Of a queued one, and `queue` of one that was accepted: another iteration is merging into the project. */
  wait?: EntryWait | { why: 'queue' };
  /** Not to be begun before then. */
  notBefore?: number;
  /** The routine it comes from. */
  routine?: string;
  /** Whether it is checked, as things stand. `by`: who said so of this one; absent where it goes by the settings. `open`: the person can still say otherwise. */
  check: { need: boolean; open: boolean; by?: 'person' | 'main'; why?: string };
  /** Whether the person can cross it off: not one that is being done or waits for them, which have buttons of their own. */
  crossable: boolean;
  picked?: Tally;
  steps?: BriefStep[];
  sentBack?: number;
  /** As on the item. */
  collided?: string;
  /** Of one that waits for the person, or is on its way in. */
  item?: IteratePanelItem;
}

export interface IteratePanelDetail {
  row: IteratePanelRow;
  direction: { text: string; version: number; at: number; by: 'person' | 'main' };
  page: IteratePanelPage;
  settings: IterateSettings;
  /** `now` is who the role would go to at this moment; `problem` why nobody. */
  roles: Record<Role, { choice: RoleChoice; now?: RoleDefault; problem?: string }>;
  shelf: IteratePanelItem[];
  /** All that is not over, in the order the person sees it. */
  entries: IteratePanelEntry[];
  /** `next`: when it comes again, while the iteration is on. */
  routines: Array<IterateRoutine & { next?: number }>;
  /** Of the times jobs are looked for at: what came of the last one that is dealt with, and which is the next. */
  looks?: Pick<NonNullable<Iteration['looks']>, 'last'> & { next?: number };
  asks: IterateAsk[];
  recent: IterateRecord[];
  /** Absent until a turn was counted, for one from before that was done. */
  spent?: TotalSpent;
  /** All active blocking holds on the iteration right now. */
  holds?: IterateHold[];
  createdAt: number;
}

export interface IteratePanelForm {
  /** `asks`: its permission level puts requests to a person. The agent may allow them by itself, which is not known here. */
  agents: Array<{ id: string; host?: string; asks?: true }>;
  /** The same agents as a new topic offers them: what each is, by machine. */
  groups: AgentCatalogGroup[];
  defaults: Record<Role, RoleDefault>;
  settings: IterateSettings;
  tz: string;
}

export interface IteratePanelNew {
  name?: string;
  /** Absent for the gateway's own machine. */
  host?: string;
  /** Any directory in the repository, absolute on that machine. */
  dir: string;
  /** Its jobs are done in that directory itself, whatever it is: no copies, nothing to merge. It stays so. */
  inPlace?: boolean;
  roles?: Partial<Record<Role, RoleChoice>>;
  settings?: IterateSettingsChange;
  /** Left out, the main agent drafts it. */
  direction?: string;
}

export interface IteratePanelEdit {
  name?: string;
  roles?: Partial<Record<Role, RoleChoice>>;
  settings?: IterateSettingsChange;
}

export type IteratePanelOp =
  | { op: 'start' | 'pause' | 'resume' | 'clear' | 'end' }
  /** Do not wait any longer; with `item` only that job, which was stopped or waits to try again. */
  | { op: 'go'; item?: number }
  /** The command for once work is in, once more after it did not go through. */
  | { op: 'after' }
  /** `item`: which of the jobs under way; it has to be there where there are several. */
  | { op: 'skip'; item?: number; reason?: string }
  | { op: 'accept'; items: number[] }
  | { op: 'refuse'; item: number; reason: string }
  /** One that waits goes back to its worker, with what is to be different. */
  | { op: 'back'; item: number; text: string }
  /** `version` is the one the person edited; a newer one is a conflict. */
  | { op: 'direction'; text: string; version: number }
  | { op: 'dismiss'; ask: number; agree: boolean }
  /** One sentence is enough. `at`: not to be begun before then. `each`: every line is a job. */
  | { op: 'add'; text: string; at?: number; each?: boolean }
  /** The same of one that nobody has begun; `null`: as soon as it is its turn. */
  | { op: 'when'; item: number; at: number | null }
  /** A new one, or with its `id` one that is there, written anew. */
  | { op: 'routine'; id?: string; cron: string; what: string; done?: string; verify: string; touches?: string[]; check?: boolean; off?: boolean }
  | { op: 'routineDrop'; id: string }
  /** To right before another, `null` for the end. One that is off the list by then is a conflict. */
  | { op: 'move'; item: number; before: number | null }
  /** Whether that one is checked, also while it is being done: a check under way is called off. One whose check is over is a conflict. */
  | { op: 'verify'; item: number; need: boolean }
  /** One that was begun meanwhile is a conflict. */
  | { op: 'cross'; item: number; reason?: string }
  /** `waiting` lists the unaccepted jobs the person was shown; any other list is a conflict. */
  | { op: 'delete'; waiting: number[] };

export type IteratePanelError = { ok: false; error: string; conflict?: true };
export type IteratePanelResult = { ok: true; detail: IteratePanelDetail } | IteratePanelError;
export type IteratePanelPageResult = { ok: true; page: IteratePanelPage } | IteratePanelError;

/** Every write here is a person's: no reverse command reaches the panel (security invariant 6). */
export interface IteratePanel {
  /** `problems` names state files that could not be read. */
  list(): { rows: IteratePanelRow[]; problems: string[] };
  detail(id: string): Promise<IteratePanelDetail | undefined>;
  form(): IteratePanelForm;
  create(input: IteratePanelNew): Promise<IteratePanelResult>;
  edit(id: string, change: IteratePanelEdit): Promise<IteratePanelResult>;
  /** `left` says what of a deleted one could not be deleted, and where it is. */
  op(id: string, op: IteratePanelOp): Promise<IteratePanelResult | { ok: true; deleted: true; left?: string }>;
  /** The one file a page may write here, at a place the daemon names; `expect` as the file window's (security invariant 9). */
  writePage(id: string, text: string, expect: FilesPanelExpect): Promise<IteratePanelPageResult>;
  /** One thing on the list, whole. */
  entry(id: string, n: number): IterateEntry | undefined;
  /**
   * Older records than `before` (a record's key), newest first, without what was asked and why each step
   * went wrong. `q`: only those that mention it, in either of these too.
   */
  records(id: string, before?: string, q?: string): { records: IterateRecord[]; more: boolean };
  /** One of them whole. */
  record(id: string, key: string): IterateRecord | undefined;
  /** Finished sub-agent topics for an iteration, newest-first, cursor-paginated. */
  subagents(id: string, opts?: { before?: string; limit?: number }): IterateSubagentPage | undefined;
  /** Where on the gateway an evidence file is; `file` as an `EvidenceFile` names it. */
  evidence(id: string, file: string): Promise<{ path: string; name: string; size: number } | undefined>;
  markOf(ref: ConversationRef): IterateMark | undefined;
  /** Something a topic row or the list shows has changed. */
  onChange(listener: () => void): () => void;
}

