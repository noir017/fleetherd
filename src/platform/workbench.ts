import type { ConversationAddress, ConversationRef } from '../core/conversation.js';
import type { Locale } from '../core/i18n/index.js';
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
import type { ScheduleBuildRefusal } from '../core/schedule.js';
import type {
  AgentCatalog,
  AgentCatalogGroup,
  AgentStatus,
  BackgroundTaskOutput,
  BackgroundTaskSource,
  BackgroundTasksView,
  EffortSelector,
  MessageRef,
  ModelSelector,
  OfflineMachine,
  PendingQueueItem,
  SessionOption,
  StatusOption,
  StatusPermissions,
  TopicActivity,
  TurnOutcome,
  TopicKillResult,
  WorkdirScreen,
} from '../types.js';

/** Where a conversation works (`useWorkdirLookup`). `host` is `agentPlaceOf` (absent for gateway-local). */
export interface ConversationWorkdir {
  path: string;
  host?: string;
  /** Bound agent and harness; absent while nothing has bound one (path/host fall back to default). */
  agent?: { id: string; harness: string; canFork?: boolean };
}

/** Dedicated sidebar topic sections a gateway plugin manifest may claim via `contributes.topicSection`. */
export const MANAGED_TOPIC_SECTIONS = ['iterate'] as const;
export type ManagedTopicSection = (typeof MANAGED_TOPIC_SECTIONS)[number];

/** Optional finished-session metadata for a collapsed managed work session. */
export interface ManagedTopicFinished {
  /** Short role/kind badge (standard tokens like `work`, `review`, `manager`, `landing` localize in WebUI; others show verbatim). */
  readonly badge?: string;
  /** Compact title shown in the finished list; falls back to the topic's title. */
  readonly title?: string;
  /** Epoch ms when the session finished; falls back to `lastAt`. */
  readonly finishedAt?: number;
}

/** Gateway-plugin ownership metadata exposed to the workbench (`WorkbenchHost.useManagedTopicLookup`). */
export interface ManagedTopicMeta {
  readonly pluginId: string;
  readonly key: string;
  readonly role: 'primary' | 'work';
  /** Shared display group derived from `pluginId:scopeId` for collapsible sidebar grouping (separate from delegation `parent`). */
  readonly group?: string;
  /** True when this topic is the designated group entry (e.g. primary or manager session within its `group`). */
  readonly groupRoot?: boolean;
  /** Optional dedicated sidebar section declared by the owning plugin manifest (`contributes.topicSection`). */
  readonly section?: ManagedTopicSection;
  /** Creation timestamp (ms) used to pick a stable group entry when no `groupRoot` exists. */
  readonly createdAt?: number;
  readonly pinned?: boolean;
  /** Sidebar visibility for managed work sessions (`visible` when omitted). */
  readonly visibility?: 'visible' | 'collapsed';
  /** Optional finished-session summary shown when collapsed into the finished group. */
  readonly finished?: ManagedTopicFinished;
  /** False when the owning plugin is disabled, stopped, or unavailable; the topic and its history remain readable. */
  readonly pluginActive: boolean;
  /** Per-topic control state from B17/B18 (`active` when omitted). */
  readonly controlStatus?: 'active' | 'paused' | 'taken_over' | 'terminated';
  /** True when plugin-wide `pause-all` is active for `pluginId`. */
  readonly pausedAll?: boolean;
}

export type ManagedTopicControlActionName =
  | 'pause'
  | 'resume'
  | 'takeover'
  | 'handback'
  | 'terminate'
  | 'pause-all'
  | 'resume-all';

export type ManagedTopicControlResult =
  | {
      readonly ok: true;
      readonly controlStatus: 'active' | 'paused' | 'taken_over' | 'terminated';
      readonly pausedAll: boolean;
    }
  | {
      readonly ok: false;
      readonly status: number;
      readonly error: string;
    };

export type ManagedTopicVisibilityResult =
  | {
      readonly ok: true;
      readonly visibility: 'visible' | 'collapsed';
      readonly changed: boolean;
    }
  | {
      readonly ok: false;
      readonly status: number;
      readonly error: string;
    };

/** One scheduled task DTO for the web UI side panel (`daemon/schedule-panel.ts`). */
export type SchedulePanelRunStatus = 'ok' | 'failed' | 'refused' | 'interrupted' | 'skipped' | 'missed';

/** The iteration a task's results go to as well. Once it is `ended`, or `gone` with all of its name, nothing gets there. */
export type SchedulePanelIterate = { id: string; name: string; project: string; state: 'on' | 'ended' } | { id: string; name?: undefined; project?: undefined; state: 'gone' };

export interface SchedulePanelTask {
  id: string;
  name: string;
  tags: string[];
  /** Absent means 0; the page orders and folds the task's sessions by it. */
  priority?: number;
  createdAt: number;
  state: 'active' | 'paused' | 'expired' | 'done';
  when: string;
  nextAt?: number;
  next?: string;
  run: string;
  target: string;
  targetTopic?: string;
  iterate?: SchedulePanelIterate;
  last?: {
    at: number;
    atText: string;
    status: SchedulePanelRunStatus;
    durationMs?: number;
    exitCode?: number;
    error?: string;
  };
  runs: number;
  running: boolean;
  detail: string;
  kind: 'agent' | 'bash';
  agent?: string;
  cwd?: string;
  expires?: string;
  /** Most recent run statuses, newest first (up to 20). */
  recent?: SchedulePanelRunStatus[];
  /** Consecutive `failed` runs from the most recent run; stops at any non-failed status. */
  failStreak?: number;
  /**
   * The schedule and run shape as data, so the page can say them in its own language: `when` and
   * `run` above are core/schedule.ts's chat sentences, in English. `at` and `expiresAt` are epochs.
   */
  cron?: string;
  at?: number;
  tz?: string;
  session?: 'fixed' | 'new' | 'daily';
  model?: string;
  host?: string;
  timeoutMs?: number;
  wakeOn?: string;
  wakeMax?: number;
  wakes?: number;
  expiresAt?: number;
  /** Why a fixed-session prompt runs in its conversation although it comes long after (`--keep-context`). */
  keepContext?: string;
}

export type SchedulePanelAction = 'pause' | 'resume' | 'run' | 'remove' | 'tags';

/** Outcome of one schedule action; carries the fresh list so the panel never races a refresh against its own write. */
export type SchedulePanelResult =
  | { ok: true; tasks: SchedulePanelTask[] }
  | { ok: false; error: string };

export type ModelPickerList =
  | {
      ok: true;
      agent: string;
      current?: string;
      configured?: string;
      override?: string;
      options: ModelSelector['options'];
    }
  | { ok: false; agent: string; reason: 'none' | 'error'; text: string };

export type ModelPickerResult = { ok: true; model: string; text: string } | { ok: false; text: string };

export interface ModelPicker {
  list(ref: ConversationRef): Promise<ModelPickerList>;
  /** What an agent offers on a session of its own: the task page names an agent, not a topic. */
  listForAgent(agent: string): Promise<ModelPickerList>;
  choose(ref: ConversationRef, value: string): Promise<ModelPickerResult>;
}

/**
 * A conversation's background tasks, acted on from a page (`useBackgroundTasks`): stop one, or read
 * the end of its output. Both take the task's id and nothing else — the output file is the one the
 * harness named, looked up by the daemon, never a path a page sends.
 */
export interface BackgroundTasksPanel {
  stop(ref: ConversationRef, taskId: string): Promise<{ ok: true; stopped: boolean } | { ok: false; error: string }>;
  output(ref: ConversationRef, taskId: string): Promise<({ ok: true } & BackgroundTaskOutput) | { ok: false; error: string }>;
}

/** Actions a platform (WebUI) can invoke on a conversation's pending mid-turn message queue. */
export interface PendingQueueActions {
  recall(ref: ConversationRef, messageId?: string): { ok: boolean; recalled: number; content?: string };
  sendNow(ref: ConversationRef, messageId?: string, opts?: { interrupt?: boolean }): { ok: boolean; sent: number };
}

/**
 * The option id the status line's effort switch is chosen under: `/effort`'s path, not an agent's
 * own setting. Spelled again as EFFORT_OPT_ID in webui/client/features/topic/status/model-pop.ts.
 */
export const EFFORT_OPTION_ID = '__effort__';

/**
 * A status line's switches before any status (`peek`). `effort` is the level a session would be on —
 * the live one's, the conversation's `/effort`, a pin, or a fresh session's — absent when unknown.
 */
export interface SessionOptionPeek {
  agent: string;
  model?: string;
  effort?: string;
  options: StatusOption[];
  permissions?: StatusPermissions;
  /** Reason the background probe failed or timed out, when nothing could be learned from the agent. */
  probeError?: string;
}

/** `effort`: the current model's levels, on either answer, since an agent with no settings of its own may still have them. */
export type SessionOptionList =
  | { ok: true; agent: string; options: SessionOption[]; permissions?: StatusPermissions; effort?: EffortSelector }
  | { ok: false; agent: string; reason: 'none' | 'error'; text: string; permissions?: StatusPermissions; effort?: EffortSelector };

export type SessionOptionResult =
  | { ok: true; options: SessionOption[]; text: string; effort?: string }
  | { ok: false; text: string };

/** Agent-defined custom session options (`useOptionPicker`). `peek` answers without starting a session; `list` starts it. */
export interface SessionOptionPicker {
  /** `agent` names the agent to read instead of the conversation's own (a topic not yet opened). */
  peek(ref: ConversationRef, agent?: string): Promise<SessionOptionPeek>;
  list(ref: ConversationRef): Promise<SessionOptionList>;
  choose(ref: ConversationRef, id: string, value: string): Promise<SessionOptionResult>;
}

/** One changed file of a turn (`path` is relative to the repository root). */
export interface TurnChangeFile {
  path: string;
  status: 'added' | 'deleted' | 'modified';
  additions: number;
  deletions: number;
  binary?: true;
}

export interface TurnChangeRepo {
  root: string;
  branch?: string;
  base?: string;
}

/**
 * Why a turn does not open whose topic has since moved to an agent on another machine: `host` (`local`
 * for the gateway's own) does not answer, is not configured any more, or answers but not with the snapshots.
 */
export interface TurnChangesAway {
  host: string;
  why: 'offline' | 'removed' | 'unreadable';
}

export type TurnChangeStatusResult =
  | { ok: true; repo: TurnChangeRepo; files: TurnChangeFile[]; truncated?: true }
  | { ok: false; reason: 'not-git' | 'missing' | 'error'; text: string; away?: TurnChangesAway };

export type TurnChangeFileResult =
  | {
      ok: true;
      path: string;
      status: 'added' | 'deleted' | 'modified';
      original: string;
      modified: string;
      patch: string;
      binary?: true;
      tooLarge?: true;
    }
  | { ok: false; text: string; away?: TurnChangesAway };

/** Summary attached to a finished turn's reply and persisted in the transcript cache. */
export interface TurnChangeEntry {
  turn: number;
  files: number;
  additions: number;
  deletions: number;
  truncated?: true;
}

export type VoiceTranscribeResult =
  | { ok: true; text: string; cleaned?: string; cleanupError?: string; model: string; latencyMs: number }
  | { ok: false; reason: string; noSpeech?: boolean };

export interface VoiceTranscriber {
  readonly enabled: () => boolean;
  transcribe(bytes: Uint8Array, mime?: string): Promise<VoiceTranscribeResult>;
}

export interface TurnChangesPanel {
  status(ref: ConversationRef, turn: number): Promise<TurnChangeStatusResult>;
  /** `path` must be one of the turn's changed files; anything else is refused. */
  file(ref: ConversationRef, turn: number, path: string): Promise<TurnChangeFileResult>;
  forget?(ref: ConversationRef): void;
}

export type GitMode = 'working' | 'branch' | 'committed';

export interface GitStatusFile {
  path: string;
  status: 'added' | 'deleted' | 'modified';
  additions: number;
  deletions: number;
  binary?: true;
  statsUnknown?: true;
}

export type GitStatusResult =
  | {
      ok: true;
      repo: { root: string; branch?: string; base?: string };
      files: GitStatusFile[];
      truncated?: true;
    }
  | { ok: false; reason: 'not-git' | 'missing' | 'error'; text: string };

export type GitFileResult =
  | {
      ok: true;
      path: string;
      status: 'added' | 'deleted' | 'modified';
      original: string;
      modified: string;
      patch: string;
      binary?: true;
      tooLarge?: true;
      patchTooLarge?: true;
    }
  | { ok: false; text: string };

export type GitBranchesResult =
  | { ok: true; branch?: string; base?: string; branches: string[] }
  | { ok: false; text: string };

export interface GitCommitSummary {
  sha: string;
  short: string;
  subject: string;
  author: string;
  at: number;
  parents: number;
}

export type GitLogResult =
  | { ok: true; repo: { root: string; branch?: string }; commits: GitCommitSummary[]; more: boolean }
  | { ok: false; reason: 'not-git' | 'missing' | 'error'; text: string };

export type GitCommitResult =
  | {
      ok: true;
      repo: { root: string; branch?: string };
      commit: GitCommitSummary & { body: string };
      files: GitStatusFile[];
      truncated?: true;
    }
  | { ok: false; reason: 'not-git' | 'missing' | 'error'; text: string };

/** Read-only git view for a conversation's directory (no stage/commit/checkout, which would race the agent). */
export interface GitPanel {
  status(ref: ConversationRef, mode: GitMode, base?: string): Promise<GitStatusResult>;
  file(ref: ConversationRef, mode: GitMode, base: string | undefined, path: string): Promise<GitFileResult>;
  branches(ref: ConversationRef): Promise<GitBranchesResult>;
  log(ref: ConversationRef, skip: number): Promise<GitLogResult>;
  commit(ref: ConversationRef, sha: string): Promise<GitCommitResult>;
  commitFile(ref: ConversationRef, sha: string, path: string): Promise<GitFileResult>;
}

export interface SchedulePanel {
  list(): SchedulePanelTask[];
  op(id: string, action: SchedulePanelAction, tags?: string[]): SchedulePanelResult;
  detail(id: string): SchedulePanelTaskDetail | undefined;
  form(): SchedulePanelFormContext;
  add(task: SchedulePanelNew): Promise<SchedulePanelDetailResult>;
  edit(id: string, edit: SchedulePanelEdit): Promise<SchedulePanelDetailResult>;
  log?(id: string, stamp: string): SchedulePanelLogResult;
  archive?: SchedulePanelArchive;
}

/** What names and orders a task's sessions once the task itself is out of the list. */
export type SchedulePanelTaskName = Pick<SchedulePanelTask, 'id' | 'name' | 'kind' | 'priority'>;

/** Tasks that ended more than a day ago: `detail`, `log` and `op`'s remove take their ids too. */
export interface SchedulePanelArchive {
  count(): number;
  /** The archived tasks from `offset`, a page of them, the last to end first. */
  page(offset: number): SchedulePanelTask[];
  name(id: string): SchedulePanelTaskName | undefined;
}

export type SchedulePanelLogResult =
  | { ok: true; content: string }
  | { ok: false; status: 400 | 404 | 500; error: string };

export interface SchedulePanelRun {
  at: number;
  atText: string;
  status: SchedulePanelRunStatus;
  durationMs?: number;
  exitCode?: number;
  error?: string;
  topic?: string;
  where?: string;
  log?: string;
  tail?: string;
}

export type SchedulePanelShape = 'bash' | 'fixed' | 'new' | 'daily';

export type SchedulePanelSetting = 'agent' | 'model' | 'cwd' | 'host' | 'timeout' | 'wake' | 'notify' | 'at';

export interface SchedulePanelFormContext {
  agents: string[];
  agentHosts: Record<string, string>;
  hosts: string[];
  channels: Array<{ id: string; title: string }>;
  shapes: Record<SchedulePanelShape, SchedulePanelSetting[]>;
  /** The iterations a task's results may go to: those that are not over. Absent where there is none. */
  iterates?: Array<{ id: string; name: string; project: string }>;
  tz: string;
  agent: string;
  /** `schedule.keepContextMs`: past this, the form says what a fixed session costs. 0 never does. */
  keepContextMs: number;
}

export interface SchedulePanelTaskDetail extends SchedulePanelFormContext {
  task: SchedulePanelTask;
  fields: {
    name: string;
    cron?: string;
    at?: string;
    tz: string;
    prompt?: string;
    command?: string;
    agent?: string;
    session?: 'fixed' | 'new' | 'daily';
    model?: string;
    cwd?: string;
    timeoutMs?: number;
    host?: string;
    notify?: string;
    notifyChannels?: string[];
    wake?: boolean;
    wakeOn?: string;
    wakeMax?: number;
    wakePrompt?: string;
    iterate?: string;
    target: string;
  };
  locked?: string;
  /** Out of the list, to read or delete only. */
  archived?: true;
  runs: SchedulePanelRun[];
  /**
   * An agent task's prompt as the transcript renders a message (web-markdown.ts), added by the web UI
   * room rather than the daemon: rendering for this page is the page's adapter's job.
   */
  promptHtml?: string;
}

export interface SchedulePanelEdit {
  name?: string;
  cron?: string;
  at?: string;
  tz?: string;
  prompt?: string;
  command?: string;
  agent?: string;
  session?: 'fixed' | 'new' | 'daily';
  model?: string | null;
  cwd?: string | null;
  host?: string | null;
  timeoutMs?: number;
  notify?: string | null;
  notifyChannels?: string[];
  wake?: boolean;
  wakeOn?: string | null;
  wakeMax?: number | null;
  wakePrompt?: string | null;
  tags?: string[];
  priority?: number;
  /** An iteration's id; `null` for none. No command has this (security invariant 6). */
  iterate?: string | null;
  target?: string;
}

export type SchedulePanelNew = Omit<SchedulePanelEdit, 'target'> & { target: string };

export type SchedulePanelRefusal = ScheduleBuildRefusal;

export type SchedulePanelDetailResult =
  | { ok: true; detail: SchedulePanelTaskDetail; tasks: SchedulePanelTask[] }
  | { ok: false; error: string; refusal?: SchedulePanelRefusal };

export interface SkillPanelEntry {
  name: string;
  description: string;
  version: string;
  status: 'active' | 'expired' | 'archived';
  pinned: boolean;
  createdAt: string;
  lastUsedAt?: string;
  restoredAt?: string;
  uses: number;
  agents: string[];
  problem?: string;
  warning?: string;
  resident: boolean;
  residentAgents?: string[];
  category?: string;
}

export interface SkillPanelSearch {
  at: string;
  query: string;
  agent?: string;
  hits: string[];
}

export interface SkillPanelSearches {
  misses: SkillPanelSearch[];
  unread: SkillPanelSearch[];
}

export interface SkillPanelFile {
  path: string;
  size: number;
}

export interface SkillPanelHistoryEntry {
  id: string;
  at: string;
  action: string;
  author?: string;
  beforeVersion?: string;
  afterVersion?: string;
  note?: string;
}

export interface SkillPanelDetail {
  skill: SkillPanelEntry;
  files: SkillPanelFile[];
  /** `version` is the skill's, which a `patch` names; `fileVersion` this file's own, which a `write-file` names. */
  file: { path: string; content: string; version: string; fileVersion: string };
  history: SkillPanelHistoryEntry[];
}

/** Closed union matching `skills-store.ts` rules (no hard delete; archive is reversible). */
export type SkillPanelOp =
  | { action: 'show'; name: string; file?: string }
  | { action: 'create'; name: string; description: string; body?: string; category?: string }
  | { action: 'patch'; name: string; version: string; content: string }
  /** Without `fileVersion` it is a new file, refused when the path has one. */
  | { action: 'write-file'; name: string; file: string; content: string; fileVersion?: string }
  | { action: 'remove-file'; name: string; file: string }
  | { action: 'archive'; name: string }
  | { action: 'restore'; name: string }
  | { action: 'pin'; name: string; pinned: boolean }
  | { action: 'resident'; name: string; resident: boolean }
  | { action: 'resident-agents'; name: string; agents: string[] }
  | { action: 'category'; name: string; category: string }
  | { action: 'revert'; name: string; id: string };

/** Why a `write-file` was refused: the file is no longer what was read, is no longer there, or already is. */
export type SkillPanelConflict = 'changed' | 'gone' | 'exists';

export type SkillPanelResult =
  /** `fileVersion` answers a `write-file`: of what it wrote. */
  | { ok: true; skills: SkillPanelEntry[]; detail?: SkillPanelDetail; fileVersion?: string }
  | { ok: false; error: string; conflict?: SkillPanelConflict };

export interface SkillsPanel {
  list(): SkillPanelEntry[];
  searches?(): SkillPanelSearches;
  agents?(): string[];
  op(op: SkillPanelOp): Promise<SkillPanelResult>;
}

export type ReviewPanelOutcome = 'changed' | 'preferences' | 'refused' | 'proposed' | 'nothing' | 'failed';

export interface ReviewPanelChange {
  action: 'create' | 'patch' | 'write-file' | 'archive';
  name: string;
  file?: string;
  into?: string;
  reason?: string;
  applied?: boolean;
  suggested?: boolean;
  error?: string;
  undo?: string;
  command?: string;
  revertId?: string;
  diff?: string;
}

export interface ReviewPanelEntry {
  id: string;
  title: string;
  at: number;
  outcome: ReviewPanelOutcome;
  summary: string;
  changes: ReviewPanelChange[];
  preferences: string[];
  invalid: string[];
  error?: string;
  topic?: string;
  inferred?: boolean;
  reviewer?: string;
  model?: string;
  messagesRead?: number;
  durationMs?: number;
}

export interface ReviewPanelList {
  enabled: boolean;
  running: boolean;
  reviews: ReviewPanelEntry[];
  pending: ReviewPanelPreference[];
}

export interface ReviewPanelPreference {
  text: string;
  archive?: { name: string; into?: string };
  reason?: string;
  count: number;
  at: number;
  from: Array<{ title: string; topic?: string }>;
}

export interface ReviewPanel {
  list(): ReviewPanelList;
  dismiss(text: string): ReviewPanelList;
  /** Revert one applied skill change through skills-store (security invariant 8). */
  revert?(name: string, id: string): Promise<{ ok: true; list: ReviewPanelList } | { ok: false; error: string }>;
}

export interface HistoryPanel {
  list(opts?: { before?: string; limit?: number }): HistoryPanelPage;
  search(query: string): HistoryPanelSearch;
  read(id: number): HistoryPanelRead;
  /** What was said in a topic, also after it was deleted; undefined when nothing was recorded there. */
  readTopic(ref: ConversationRef): HistoryPanelRead | undefined;
}

export interface HistoryPanelSession {
  id: number;
  key: string;
  title: string;
  agent: string;
  platform: string;
  lastAt: number;
  messages: number;
  topic?: string;
}

export interface HistoryPanelPage {
  enabled: boolean;
  sessions: HistoryPanelSession[];
  total?: number;
  next?: string;
}

export interface HistoryPanelHit {
  session: number;
  message: number;
  at: number;
  title: string;
  agent: string;
  platform: string;
  role: string;
  excerpt: string;
}

export interface HistoryPanelSearch {
  hits: HistoryPanelHit[];
  more?: boolean;
}

export interface HistoryPanelRead {
  session: HistoryPanelSession;
  messages: Array<{ id: number; at: number; role: string; kind: string; text: string }>;
  note?: string;
}

export type FilesPanelKind = 'text' | 'image' | 'binary' | 'big';

export type FileGitStatus = 'M' | 'A' | 'D' | 'R' | 'U' | '?';

export interface FilesPanelEntry {
  name: string;
  dir: boolean;
  gitStatus?: FileGitStatus;
}

export interface FilesPanelListing {
  path: string;
  rel?: string;
  entries: FilesPanelEntry[];
  /** The machine the listing is on: `local` or a configured host id. */
  host?: string;
  /** The reachable root this directory sits under. */
  root?: string;
  /** The parent directory when it is still reachable; absent at the boundary. */
  parent?: string;
}

/**
 * Where a file-window request is aimed (security invariant 9). A topic: its agent's machine, a
 * relative path resolved against its working directory. A machine: absolute paths, reach is that
 * machine's — every agent's working directory there, each listed topic's working directory, the
 * git repositories those sit in, and `files.roots`. Reach is decided in the daemon, never the page.
 */
export type FilesTarget =
  | { kind: 'topic'; ref: ConversationRef }
  | { kind: 'host'; host: string; topics: readonly ConversationRef[] };

export type FilesPanelRootKind = 'agent' | 'topic' | 'repo' | 'config';

export interface FilesPanelRoot {
  path: string;
  kind: FilesPanelRootKind;
  /** What the page names it by: the agents working there, a topic's title. */
  label?: string;
}

export interface FilesPanelHost {
  /** `local` for the gateway's own machine, else a configured host id. */
  id: string;
  label: string;
  up: boolean;
  roots: FilesPanelRoot[];
}

/** `maxUpload`: the largest file an upload may be, in bytes. */
export type FilesPanelHostsResult = { ok: true; hosts: FilesPanelHost[]; maxUpload?: number } | FilesPanelError;

export interface FilesPanelBookmark {
  host: string;
  path: string;
  name?: string;
  /** Absent: a directory. */
  kind?: 'file';
}

export type FilesPanelBookmarksResult = { ok: true; bookmarks: FilesPanelBookmark[] } | FilesPanelError;

export interface FilesPanelFile {
  /** The machine the file is on: `local` or a configured host id. */
  host?: string;
  path: string;
  dir: string;
  rel?: string;
  name: string;
  size: number;
  mtimeMs: number;
  kind: FilesPanelKind;
  text?: string;
  eol?: 'crlf' | 'lf';
  eolWarning?: 'mixed' | 'cr';
  bom?: boolean;
  sha256?: string;
  dataUrl?: string;
  html?: string;
  note?: string;
}

export interface FilesPanelConflict {
  ok: false;
  conflict: true;
  exists: boolean;
  size?: number;
  mtimeMs?: number;
  error: string;
}

export type FilesPanelError = { ok: false; error: string };

/** `isFile`: the path is a file, so the page opens it instead of failing a jump to it. */
export type FilesPanelListResult = ({ ok: true } & FilesPanelListing) | (FilesPanelError & { isFile?: true });
export type FilesPanelReadResult = ({ ok: true } & FilesPanelFile) | FilesPanelError;
export type FilesPanelWriteResult =
  | { ok: true; mtimeMs: number; size: number; sha256: string }
  | FilesPanelConflict
  | FilesPanelError;
export type FilesPanelCreateResult = { ok: true; path: string; dir: boolean } | FilesPanelError;
export type FilesPanelRenameResult = { ok: true; path: string } | FilesPanelError;
/** `notEmpty`: a directory that still holds something, which the page words itself. */
export type FilesPanelRemoveResult = { ok: true; removed: boolean } | (FilesPanelError & { notEmpty?: true });
/** `replaceLimit`: a file is there, and one of more than these bytes cannot replace it on that machine. */
export type FilesPanelUploadResult =
  | { ok: true; path: string; size: number }
  | FilesPanelConflict
  | (FilesPanelError & { replaceLimit?: number });
/** `body` opens nothing until it is read, yields exactly `size` bytes, and throws when it cannot. */
export type FilesPanelDownloadResult = { ok: true; name: string; size: number; body: AsyncIterable<Uint8Array> } | FilesPanelError;

export interface FilesPanelHit {
  path: string;
  rel?: string;
  name: string;
  dir: boolean;
}

export interface FilesPanelSearchResult {
  ok: true;
  hits: FilesPanelHit[];
  truncated: boolean;
}

export interface FilesPanelExpect {
  mtimeMs?: number;
  size?: number;
  sha256?: string;
  missing?: boolean;
  force?: boolean;
}

/** One topic a page has, for `FilesPanel.hosts`: where it works, and the title its root is labelled with. */
export interface FilesPanelTopic {
  ref: ConversationRef;
  title: string;
}

export interface FilesPanel {
  /** Every machine with something reachable on it, and its roots; `topics` are every topic the page has. */
  hosts(topics: readonly FilesPanelTopic[]): Promise<FilesPanelHostsResult>;
  list(target: FilesTarget, path: string): Promise<FilesPanelListResult>;
  read(target: FilesTarget, path: string, opts?: { preview?: boolean }): Promise<FilesPanelReadResult>;
  write(target: FilesTarget, path: string, text: string, expect: FilesPanelExpect): Promise<FilesPanelWriteResult>;
  create(target: FilesTarget, path: string, dir: boolean): Promise<FilesPanelCreateResult>;
  rename(target: FilesTarget, from: string, to: string): Promise<FilesPanelRenameResult>;
  remove(target: FilesTarget, path: string): Promise<FilesPanelRemoveResult>;
  /** The largest upload or download. */
  readonly maxTransferBytes: number;
  /** A file from the person's device. One already there is a conflict, unless they chose to `overwrite` it. */
  upload(target: FilesTarget, path: string, data: Uint8Array, opts: { overwrite?: boolean }): Promise<FilesPanelUploadResult>;
  download(target: FilesTarget, path: string): Promise<FilesPanelDownloadResult>;
  /** File names under `under` (a topic's working directory when absent; required for a machine). */
  search(target: FilesTarget, query: string, under?: string): Promise<FilesPanelSearchResult | FilesPanelError>;
}

/** Closed target for instruction files (never a free path — security invariant 10). */
export type InstructionsTarget = { scope: 'global'; name: string } | { scope: 'agent'; agent: string; path: string };

export interface InstructionsGlobalFile {
  name: string;
  layer: string;
  exists: boolean;
  size?: number;
  agents: string[];
  reach: string;
}

export interface InstructionsAgent {
  id: string;
  harness: string;
  host: string;
  file?: string;
  notDelivered?: true;
  own?: string;
}

export interface InstructionsPanelList {
  dir: string;
  on: boolean;
  global: InstructionsGlobalFile[];
  agents: InstructionsAgent[];
}

export interface InstructionsRef {
  path: string;
  shown: string;
  exists: boolean;
  depth: number;
  kind: 'file' | 'rule' | 'reference' | 'listed';
  via?: string;
  note?: string;
  editable: boolean;
}

export type InstructionsRefsResult =
  | {
      ok: true;
      agent: string;
      host: string;
      root: string;
      rootState: 'managed' | 'own' | 'missing';
      summary: string;
      refs: InstructionsRef[];
    }
  | FilesPanelError;

export type InstructionsReadResult = ({ ok: true; missing?: boolean } & FilesPanelFile) | FilesPanelError;

export interface InstructionsDelivery {
  host: string;
  agents: string[];
  link?: string;
  outcome: string;
  detail?: string;
}

export type InstructionsWriteResult =
  | { ok: true; mtimeMs: number; size: number; sha256: string; delivery?: InstructionsDelivery[] }
  | FilesPanelConflict
  | FilesPanelError;

export interface InstructionsPanel {
  list(): Promise<InstructionsPanelList>;
  refs(agent: string): Promise<InstructionsRefsResult>;
  read(target: InstructionsTarget, opts?: { preview?: boolean }): Promise<InstructionsReadResult>;
  write(target: InstructionsTarget, text: string, expect: FilesPanelExpect): Promise<InstructionsWriteResult>;
}

// ── Iterations (`core/iterate.ts`, `daemon/iterate-panel.ts`) ──

export type {  } from '../core/iterate-list.js';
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

// ── Gateway plugins (`daemon/plugins/panel.ts`) ──

export type GatewayPluginPanelState =
  | 'starting'
  | 'running'
  | 'stopping'
  | 'stopped'
  | 'failed'
  | 'rejected'
  | 'disabled';

export interface GatewayPluginDeclaredCapabilities {
  required: string[];
  optional: string[];
}

export interface GatewayPluginCapabilitiesView {
  declared: GatewayPluginDeclaredCapabilities;
  granted: string[];
}

export type GatewayPluginViewPlace = 'page' | 'topic' | 'side';

export interface GatewayPluginViewSummary {
  id: string;
  title: string;
  place: GatewayPluginViewPlace;
}

export type GatewayPluginEntryWhere = 'activity' | 'topic-tool' | 'topic-menu' | 'message-menu';
export type GatewayPluginEntryShow = 'always' | 'set';
export type GatewayPluginEntryBadge = number | 'dot' | null;

export interface GatewayPluginEntrySummary {
  id: string;
  where: GatewayPluginEntryWhere;
  title: string;
  icon: string;
  resolvedIcon: string;
  iconFallback: boolean;
  show: GatewayPluginEntryShow;
  view?: string;
  action?: string;
}

export interface GatewayPluginListItem {
  id: string;
  /** Last path segment of the plugin directory only (never the full filesystem path). */
  dirName: string;
  name: string;
  version?: string;
  state: GatewayPluginPanelState;
  reason?: string;
  failureCount: number;
  nextRetryAt?: number;
  capabilities: GatewayPluginCapabilitiesView;
  views?: readonly GatewayPluginViewSummary[];
  entries?: readonly GatewayPluginEntrySummary[];
  hasSettings: boolean;
  /** True when the plugin was rejected or auto-disabled and requires operator attention. */
  needsAttention: boolean;
  updatedAt: number;
}

export type GatewayPluginSecretState = 'unset' | 'missing_env' | 'set';

export type GatewayPluginListFieldType = 'string' | 'number' | 'integer' | 'boolean' | 'host';

export interface GatewayPluginListFieldView {
  key: string;
  title: string;
  description?: string;
  type: GatewayPluginListFieldType;
  required?: boolean;
  secret?: boolean;
  default?: string | number | boolean;
  enum?: Array<string | number>;
  min?: number;
  max?: number;
}

export interface GatewayPluginListSecretCell {
  secretState: GatewayPluginSecretState;
  envVar?: string;
}

export type GatewayPluginListItemIssueKind =
  | 'missing_host'
  | 'missing_env'
  | 'invalid_value'
  | 'unknown_field'
  | 'missing_required'
  | 'duplicate_key';

export interface GatewayPluginListItemIssue {
  field?: string;
  kind: GatewayPluginListItemIssueKind;
  message: string;
}

export interface GatewayPluginListRowView {
  /** Non-secret field values for this list item (never contains resolved secret values). */
  values: Record<string, string | number | boolean>;
  /** Secret field states keyed by field key (never contains resolved secret values). */
  secrets: Record<string, GatewayPluginListSecretCell>;
  /** Field- or row-level diagnostics for stored values (missing host, missing env, invalid/unknown fields). */
  issues?: GatewayPluginListItemIssue[];
}

export interface GatewayPluginSettingItem {
  key: string;
  title: string;
  description?: string;
  group: string;
  type: 'string' | 'number' | 'integer' | 'boolean' | 'list';
  secret: boolean;
  isDefault: boolean;
  /** Present only for non-secret settings; never populated when `secret` is true. */
  value?: string | number | boolean;
  /** Present only for non-secret settings; never populated when `secret` is true. */
  default?: string | number | boolean;
  enum?: Array<string | number>;
  min?: number;
  max?: number;
  /** Present only when `type === 'list'`. */
  itemTitle?: string;
  keyField?: string;
  fields?: GatewayPluginListFieldView[];
  maxItems?: number;
  items?: GatewayPluginListRowView[];
  /** Present only for secret settings: true when the referenced env var is non-empty. */
  secretSet?: boolean;
  /** Present only for secret settings. */
  secretState?: GatewayPluginSecretState;
  /** Environment variable name referenced by a secret setting (never the secret value). */
  envVar?: string;
  invalidStored?: boolean;
  invalidReason?: string;
}

export interface GatewayPluginSettingGroup {
  name: string;
  items: GatewayPluginSettingItem[];
}

export interface GatewayPluginSettingsView {
  revision: number;
  groups: GatewayPluginSettingGroup[];
  /** Configured host identifiers from `config.yaml` `hosts:` for `host` fields. */
  hosts?: string[];
}

export type GatewayPluginServiceDiagnosticKind =
  | 'duplicate_service'
  | 'missing_provider'
  | 'version_mismatch';

export interface GatewayPluginServiceDiagnostic {
  kind: GatewayPluginServiceDiagnosticKind;
  serviceId: string;
  optional?: boolean;
  providerId?: string;
  requiredVersion?: string;
  providerVersion?: string;
  message: string;
}

export interface GatewayPluginServiceActionView {
  id: string;
  title: string;
  effect: boolean;
}

export interface GatewayPluginServiceEventView {
  id: string;
  title: string;
}

export interface GatewayPluginProvidedServiceView {
  id: string;
  version: string;
  title: string;
  registered: boolean;
  status: 'available' | 'unavailable' | 'conflict';
  reason?: string;
  actions: GatewayPluginServiceActionView[];
  events: GatewayPluginServiceEventView[];
}

export interface GatewayPluginUsedServiceView {
  id: string;
  requiredVersion: string;
  optional: boolean;
  status: 'available' | 'unavailable' | 'version_mismatch' | 'missing';
  providerId?: string;
  version?: string;
  title?: string;
  reason?: string;
  actions: GatewayPluginServiceActionView[];
  events: GatewayPluginServiceEventView[];
}

export interface GatewayPluginServicesView {
  provides: GatewayPluginProvidedServiceView[];
  uses: GatewayPluginUsedServiceView[];
  diagnostics: GatewayPluginServiceDiagnostic[];
}

export interface GatewayPluginToolView {
  name: string;
  exposedName: string;
  action: string;
  description: string;
  status: 'active' | 'inactive' | 'shadowed';
  notice?: string;
}

export interface GatewayPluginToolsView {
  tools: GatewayPluginToolView[];
  notices: string[];
}

export interface GatewayPluginDetail {
  plugin: GatewayPluginListItem;
  settings?: GatewayPluginSettingsView;
  services?: GatewayPluginServicesView;
  tools?: GatewayPluginToolsView;
}

export interface GatewayPluginLogEntry {
  ts: number;
  line: string;
  truncated: boolean;
}

export interface GatewayPluginLogsResult {
  pluginId: string;
  entries: GatewayPluginLogEntry[];
}

export interface GatewayPluginSettingsUpdateInput {
  revision: number;
  set?: Record<string, unknown>;
  unset?: readonly string[];
  locale?: Locale;
}

export interface GatewayPluginSettingError {
  key: string;
  error: string;
}

export type GatewayPluginSettingsUpdateResult =
  | {
      ok: true;
      status: 'applied';
      revision: number;
      message: string;
      settings?: GatewayPluginSettingsView;
    }
  | {
      ok: true;
      status: 'saved_restart_required';
      reason: 'unsupported' | 'not_running' | 'disconnected';
      revision: number;
      message: string;
      settings?: GatewayPluginSettingsView;
    }
  | {
      ok: true;
      status: 'saved_unconfirmed';
      reason: 'timeout' | 'error';
      revision: number;
      message: string;
      settings?: GatewayPluginSettingsView;
    }
  | {
      ok: false;
      status: 404;
      code: 'unknown_plugin';
      error: string;
    }
  | {
      ok: false;
      status: 409;
      code: 'revision_mismatch';
      revision: number;
      error: string;
    }
  | {
      ok: false;
      status: 422;
      code: 'validation_failed';
      revision: number;
      errors: GatewayPluginSettingError[];
      error: string;
    }
  | {
      ok: false;
      status: 422;
      code: 'plugin_rejected';
      statusDetail: 'rejected_by_plugin';
      revision: number;
      error: string;
    };

/**
 * Gateway plugin status, logs, and settings panel.
 * Strictly four methods only — never add install, enable, disable, restart, or replace methods here.
 */
export interface GatewayPluginsPanel {
  list(): GatewayPluginListItem[];
  detail(id: string): GatewayPluginDetail | undefined;
  updateSettings(id: string, input: GatewayPluginSettingsUpdateInput): Promise<GatewayPluginSettingsUpdateResult>;
  logs(id: string, limit?: number): GatewayPluginLogsResult | undefined;
}

export interface GatewayPluginViewOpenInput {
  plugin: string;
  view: string;
  sessionKey: string;
  params?: Record<string, unknown>;
  topic?: string;
}

/** A view's markup inline, and the addresses of its script and stylesheet: content-hashed, so the browser keeps them. */
export interface GatewayPluginViewAssets {
  html: string;
  js?: string;
  css?: string;
}

export type GatewayPluginViewOpenResult =
  | {
      ok: true;
      instance: string;
      plugin: string;
      view: string;
      title: string;
      place: GatewayPluginViewPlace;
      assets: GatewayPluginViewAssets;
    }
  | {
      ok: false;
      status: number;
      code: string;
      error: string;
    };

export interface GatewayPluginViewAssetFile {
  readonly name: string;
  readonly type: 'js' | 'css';
  readonly body: Buffer;
}

export interface GatewayPluginViewCallInput {
  instance: string;
  sessionKey: string;
  method: string;
  params?: unknown;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export type GatewayPluginViewCallResult =
  | {
      ok: true;
      result?: unknown;
    }
  | {
      ok: false;
      status: number;
      code: string;
      error: string;
      rpcCode?: number;
      data?: unknown;
    };

export interface GatewayPluginViewEvent {
  sessionKey: string;
  instance: string;
  plugin: string;
  view: string;
  event: string;
  data?: unknown;
}

export type GatewayPluginViewStreamMode = 'duplex' | 'download';
export type GatewayPluginViewStreamDropPolicy = 'none' | 'drop-oldest';

export interface GatewayPluginViewStreamOpenInput {
  instance: string;
  sessionKey: string;
  purpose: string;
  mode?: GatewayPluginViewStreamMode;
  params?: Record<string, unknown>;
  maxBytes?: number;
  dropPolicy?: GatewayPluginViewStreamDropPolicy;
  signal?: AbortSignal;
}

export type GatewayPluginViewStreamOpenResult =
  | {
      ok: true;
      streamId: string;
      url: string;
      mode: GatewayPluginViewStreamMode;
      expiresAt: number;
      maxBytes?: number;
      maxFrameBytes: number;
      dropPolicy: GatewayPluginViewStreamDropPolicy;
      filename?: string;
    }
  | {
      ok: false;
      status: number;
      code: string;
      error: string;
      rpcCode?: number;
      data?: unknown;
    };

export interface GatewayPluginViewStreamAttachment {
  readonly streamId: string;
  readonly pluginId: string;
  readonly viewId: string;
  readonly instance: string;
  readonly mode: GatewayPluginViewStreamMode;
  readonly purpose: string;
  readonly maxBytes: number | undefined;
  readonly maxFrameBytes: number;
  readonly dropPolicy: GatewayPluginViewStreamDropPolicy;
  readonly filename: string;
  readonly closed: boolean;
  waitReady(timeoutMs?: number): Promise<void>;
  onFrame(handler: (frame: Buffer) => void): void;
  onEnd(handler: () => void): void;
  onClose(handler: (reason: string, error?: boolean) => void): void;
  sendFrame(payload: Uint8Array): boolean;
  pausePlugin(): void;
  resumePlugin(): void;
  recordDroppedFrame(): void;
  close(reason: string, isError?: boolean): void;
}

/** Gateway plugin views: instances the page opens, their calls and events, and the files their code is in. */
export interface GatewayPluginViewsPanel {
  open(input: GatewayPluginViewOpenInput): Promise<GatewayPluginViewOpenResult>;
  /** `path` is what follows the plugin in an address `open` gave out: `<dir>/<file>`. */
  asset(plugin: string, path: string): Promise<GatewayPluginViewAssetFile | undefined>;
  heartbeat(instance: string, sessionKey: string): boolean;
  close(instance: string, sessionKey: string, reason?: string): boolean;
  closeForSession(sessionKey: string, reason?: string): number;
  call(input: GatewayPluginViewCallInput): Promise<GatewayPluginViewCallResult>;
  subscribeEvents(listener: (event: GatewayPluginViewEvent) => void): () => void;
  openStream?(input: GatewayPluginViewStreamOpenInput): Promise<GatewayPluginViewStreamOpenResult>;
  attachStream?(
    streamId: string,
    sessionKey: string,
    expectedMode: GatewayPluginViewStreamMode
  ): GatewayPluginViewStreamAttachment | undefined;
}

export interface GatewayPluginResolvedEntryTopicState {
  readonly visible: boolean;
  readonly title?: string;
  readonly badge?: GatewayPluginEntryBadge;
}

export interface GatewayPluginResolvedEntry {
  readonly pluginId: string;
  readonly id: string;
  readonly where: GatewayPluginEntryWhere;
  readonly title: string;
  readonly icon: string;
  readonly show: GatewayPluginEntryShow;
  readonly visible: boolean;
  readonly badge: GatewayPluginEntryBadge;
  readonly view?: string;
  /** Where the entry's view shows: an activity entry for a `side` view sits on the right edge. */
  readonly place?: GatewayPluginViewPlace;
  readonly action?: string;
  readonly topics?: Readonly<Record<string, GatewayPluginResolvedEntryTopicState>>;
}

export interface GatewayPluginEntryActionInput {
  readonly plugin: string;
  readonly entry: string;
  readonly topic?: string;
  readonly conversation?: string;
  readonly message?: string;
  readonly signal?: AbortSignal;
}

export type GatewayPluginEntryActionResult =
  | {
      readonly ok: true;
      readonly message?: string;
      readonly openView?: {
        readonly plugin: string;
        readonly view: string;
        readonly title: string;
        readonly topic?: string;
        readonly params?: Record<string, unknown>;
      };
    }
  | {
      readonly ok: false;
      readonly status: number;
      readonly code: string;
      readonly error: string;
    };

/** Declarative WebUI entries (`ui.entries`) panel for gateway plugins (R01-1). */
export interface GatewayPluginEntriesPanel {
  hasDeclaredEntries(): boolean;
  list(resolveTopicId?: (conversation: string) => string | undefined): GatewayPluginResolvedEntry[];
  invokeAction(input: GatewayPluginEntryActionInput): Promise<GatewayPluginEntryActionResult>;
}

export type TopicSetupResult = { ok: true; agent: string; cwd: string } | { ok: false; error: string };
export type WorkdirBrowseResult = { ok: true; screen: WorkdirScreen } | { ok: false; error: string };
export type WorkdirCreateResult = { ok: true; path: string; screen: WorkdirScreen } | { ok: false; error: string };

/**
 * Topic tree & lifecycle capability (web UI). Presence of `adapter.topics` gates sub-agent
 * nesting (`commandSurface`), `/fork`, and daily-session topic existence checks.
 */
export interface TopicTree {
  /** Platform's sole record of which conversation opened `address`; must not throw on deleted topics. */
  parentOf: (address: ConversationAddress) => ConversationAddress | undefined;
  /** Conversations opened under `address`, most recently active first; must not throw on deleted topics. */
  childrenOf: (address: ConversationAddress) => ConversationAddress[];
  /** Whether the lane still exists. When `adapter.topics` is absent, the daemon assumes the lane is still there. */
  hasThread: (address: ConversationAddress) => boolean;
  /** What the person sees the lane called, where the daemon has no title of its own for it. */
  titleOf?: (address: ConversationAddress) => string | undefined;
  /** Default addressable lane (channel + thread) for system/confirmation cards when no topic is specified. */
  defaultAddress?: () => ConversationAddress | undefined;
  /** Deletes the lane as its × does. Only for a person's own "delete" of what opened it. */
  removeThread?: (address: ConversationAddress) => boolean;
  /** Takes a lane off the list that the daemon opened and is done with. False while a page may have it open, or it is starred: ask again later. */
  retireThread?: (address: ConversationAddress) => boolean;
  forkThread: (
    source: ConversationAddress,
    opts: { turn?: number }
  ) => Promise<{ address: ConversationAddress; title: string; discard: () => void }>;
}

/**
 * Live presence & queue state pushed to or read from a workbench UI (status strip, topic activity,
 * offline machines, read watermark, and mid-turn pending queue).
 *
 * Forwarded verbatim by `paced-adapter.ts` (`unpaced`): members here bypass `OutboundPacer` and
 * MUST NOT generate chat traffic. Anything that sends/edits chat messages belongs on `PlatformAdapter`
 * so `PACING` enforces an explicit pacing decision.
 */
export interface TopicPresence {
  setStatus: (address: ConversationAddress, status: AgentStatus | undefined) => void;
  /** `ending` is the last `endingChars` characters of a finished reply, when this platform asks for them. */
  setActivity: (address: ConversationAddress, activity: TopicActivity | undefined, ending?: string) => void;
  /** The outcome `setActivity` last left at `address`, across restarts; must return `undefined` (not throw) for deleted topics. */
  outcomeOf?: (address: ConversationAddress) => TurnOutcome | undefined;
  /**
   * How much of a finished reply's end this platform wants beside its outcome, to tell a proposal
   * waiting for a go-ahead (core/decision.ts). Absent or 0, the default: no reply is read.
   */
  endingChars?: () => number;
  /** The words a go-ahead is given in (`platforms.<id>.decide`), after a reload changed them. */
  setDecideWords?: (words: readonly string[]) => void;
  setPendingQueue: (address: ConversationAddress, items: readonly PendingQueueItem[]) => void;
  /**
   * The conversation's background tasks changed — its agent's (AgentSession.backgroundTasks), or the
   * scheduled runs posting into it (`source: 'schedule'`); each source replaces only its own. STATE, like status.
   */
  setBackgroundTasks?: (address: ConversationAddress, view: BackgroundTasksView, source?: BackgroundTaskSource) => void;
  markPendingDelivered: (address: ConversationAddress, messageIds: readonly string[]) => void;
  usePendingQueueActions: (actions: PendingQueueActions) => void;
  setOfflineMachines: (machines: readonly OfflineMachine[]) => void;
  /** Epoch ms when the operator last viewed `address`; must return `undefined` (not throw) for deleted topics. */
  seenAt: (address: ConversationAddress) => number | undefined;
}

/**
 * Workbench panel & lookup hooks wired at daemon startup (`daemon/workbench-wiring.ts`), plus
 * `attachTurnChanges` whose presence gates turn-change snapshotting.
 *
 * Forwarded verbatim by `paced-adapter.ts` (`unpaced`): members here bypass `OutboundPacer` and
 * MUST NOT generate chat traffic. Before adding a member, verify it belongs on the workbench
 * rather than on `PlatformAdapter` itself.
 */
export interface WorkbenchHost {
  useWorkdirLookup: (lookup: (ref: ConversationRef) => ConversationWorkdir | undefined) => void;
  /** Drops any cached workdir/agent entry for `address` and re-announces the topic row (e.g. after daemon-side bind/cwd setup). */
  refreshWorkdir: (address: ConversationAddress) => void;
  useLivenessLookup: (lookup: (ref: ConversationRef) => boolean) => void;
  useGitPanel: (panel: GitPanel) => void;
  useScheduleLookup: (lookup: (ref: ConversationRef) => boolean) => void;
  /** Told of each quiet topic the page cleared away to make room: nobody ever spoke there, so its conversation can go too. */
  useQuietGone?: (gone: (ref: ConversationRef) => void) => void;
  useTopicDeleted?: (deleted: (ref: ConversationRef) => void) => void;
  useSchedulePanel: (panel: SchedulePanel) => void;
  useIteratePanel?: (panel: IteratePanel) => void;
  /** Gateway plugin status, logs, and settings panel. */
  useGatewayPlugins?: (panel: GatewayPluginsPanel) => void;
  /** Isolated Webview panel for gateway plugins. */
  useGatewayPluginViews?: (panel: GatewayPluginViewsPanel) => void;
  /** A gateway plugin's state changed: notify open pages to re-fetch. */
  gatewayPluginsChanged?: () => void;
  useSkillsPanel: (panel: SkillsPanel) => void;
  /** No write of its own: never runs or edits reviews; only dismisses pending suggestions (`reviews.json`) or reverts applied skill changes via `skills-store` (security invariant 8). */
  useReviewPanel: (panel: ReviewPanel) => void;
  /** Read-only by construction; lists recorded conversations and excludes background review sessions. */
  useHistoryPanel: (panel: HistoryPanel) => void;
  /** Opt-in write panel: only wired when `platforms.<id>.files.enabled` is true (security invariant 9). */
  useFilesPanel: (panel: FilesPanel) => void;
  /** Opt-in write panel: only wired when `platforms.<id>.instructions.enabled` is true (security invariant 10). */
  useInstructionsPanel: (panel: InstructionsPanel) => void;
  /** Ends an idle agent process only within the idle sweeper's own gates (no active turn/pending question, resumable runtime). */
  useIdleReclaim: (reclaim: (ref: ConversationRef) => boolean) => void;
  /** Stop a background task or read its output, by task id only (`BackgroundTasksPanel`). */
  useBackgroundTasks?: (panel: BackgroundTasksPanel) => void;
  /** Ends a topic's agent and its subtree via the platform's own `childrenOf`, intersecting with `confirmed` so newcomers since the click are untouched. */
  useTopicKill: (kill: (ref: ConversationRef, confirmed: ReadonlySet<string>) => TopicKillResult[]) => void;
  /** Notifies the daemon when a sub-agent topic is promoted to a main topic so delegation drops pending updates/loops for it. */
  useTopicPromote: (promote: (ref: ConversationRef) => void) => void;
  useAgentCatalog: (lookup: (ref: ConversationRef) => AgentCatalog | undefined) => void;
  /** The configured agents changed (`/reload`): open pages are sent the list a new topic offers. */
  agentsChanged?: () => void;
  useTopicSetup: (
    setup: (ref: ConversationRef, opts: { agent?: string; cwd?: string; dryRun?: boolean }) => TopicSetupResult
  ) => void;
  useWorkdirBrowser: (
    browse: (
      ref: ConversationRef,
      opts?: { agent?: string; dir?: string; atRoot?: boolean; cachedOnly?: boolean; refresh?: boolean }
    ) => Promise<WorkdirBrowseResult>
  ) => void;
  useWorkdirCreator: (
    create: (
      ref: ConversationRef,
      opts: { agent?: string; dir: string; name: string }
    ) => Promise<WorkdirCreateResult>
  ) => void;
  useModelPicker: (picker: ModelPicker) => void;
  useOptionPicker: (picker: SessionOptionPicker) => void;
  useTurnChanges: (panel: TurnChangesPanel) => void;
  useVoiceTranscriber: (transcriber: VoiceTranscriber) => void;
  /** Hangs a turn's change summary off `reply` captured at turn end so a slow snapshot never lands under a later turn's answer. */
  attachTurnChanges: (address: ConversationAddress, entry: TurnChangeEntry, reply?: MessageRef) => void;
  /** Annotates the first user message of a rewindable turn with its 1-based turn number. */
  markRewindTurn?: (address: ConversationAddress, messageId: string, turn: number) => void;
  /** Clears `rewindTurn` markers from all stored messages in a topic (after `/new` or `/cd`). */
  clearRewindTurns?: (address: ConversationAddress) => void;
  /** Truncates stored messages from the first user message of `turn` onward and emits a `rewound` SSE event. */
  rewindTopic?: (address: ConversationAddress, turn: number, text: string) => boolean;
  /** Gateway-plugin ownership & pin metadata for a topic (`ConversationStore.managedOf`). */
  useManagedTopicLookup?: (lookup: (ref: ConversationRef) => ManagedTopicMeta | undefined) => void;
  /** Declarative WebUI entries panel for gateway plugins (R01-1). */
  useGatewayPluginEntries?: (panel: GatewayPluginEntriesPanel) => void;
  /** Gateway plugin entries changed (plugin lifecycle or ui.set-entries): notify open pages. */
  gatewayPluginEntriesChanged?: () => void;
  /** Human control action on a plugin-managed topic (works even when the plugin is offline). */
  useManagedTopicControl?: (
    control: (ref: ConversationRef, action: ManagedTopicControlActionName) => ManagedTopicControlResult
  ) => void;
  /** Human reveal action when opening a managed work session (restores visibility and sets hold window). */
  useManagedTopicReveal?: (reveal: (ref: ConversationRef) => ManagedTopicVisibilityResult) => void;
  /** Re-broadcast the topic list (e.g. after managed-topic control state changes). */
  managedTopicsChanged?: () => void;
}
