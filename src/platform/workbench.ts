import type { ConversationAddress, ConversationRef } from '../core/conversation.js';
import type { Locale } from '../core/i18n/index.js';
import type { LocalizedText } from '../core/localized-text.js';
import type {
  AgentCatalog,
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
  agent?: { id: string; harness: string; canFork?: boolean; /** There is a turn of its to follow (`/reconnect`). */ reconnect?: boolean };
}

/** What a gateway plugin may claim via `contributes.topicSection`: a page of its own that lists its topics. */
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

/** Short plain-text sidebar status and optional hover tooltip set by a topic's owning plugin. */
export interface ManagedTopicStatus {
  readonly text: LocalizedText;
  readonly tooltip?: LocalizedText;
  /** `warn`: it waits for the person. */
  readonly tone?: 'warn';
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
  /** The owning plugin's page for its topics (`contributes.topicSection`): Topics leaves the stopped ones to it. */
  readonly section?: ManagedTopicSection;
  /** Creation timestamp (ms) used to pick a stable group entry when no `groupRoot` exists. */
  readonly createdAt?: number;
  readonly pinned?: boolean;
  /** Sidebar visibility for managed work sessions (`visible` when omitted). */
  readonly visibility?: 'visible' | 'collapsed';
  /** Optional finished-session summary shown when collapsed into the finished group. */
  readonly finished?: ManagedTopicFinished;
  /** Short plain-text status and optional hover tooltip set by the owning plugin; omitted while plugin is inactive. */
  readonly status?: ManagedTopicStatus;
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
  /** Most recent run statuses, newest first (up to 20). */
  recent?: SchedulePanelRunStatus[];
  /** Consecutive `failed` runs from the most recent run; stops at any non-failed status. */
  failStreak?: number;
  /**
   * The schedule and run shape as data, so the page can say them in its own language: `when` and
   * `run` above are core/schedule.ts's chat sentences, in English. `at` is an epoch.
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

/** One repository root inside a turn's stored change summary (no git needed to read). */
export interface TurnChangeRootSummary {
  /** 0-based index into this turn's roots, passed as `root` to `status` and `file`. */
  index: number;
  /** Short directory name (basename of `root`). */
  name: string;
  /** Full directory path on the agent's machine. */
  root: string;
  branch?: string;
  files: number;
  additions: number;
  deletions: number;
  committed?: boolean;
  deleted?: boolean;
  truncated?: true;
}

/** One turn's stored summary across all roots it changed, newest turn first. */
export interface TurnChangeTurnSummary {
  turn: number;
  at: number;
  files: number;
  additions: number;
  deletions: number;
  truncated?: true;
  roots: TurnChangeRootSummary[];
  /** Present when this turn comes from a descendant (sub-agent or plugin child) topic. */
  topicId?: string;
  /** Last known display title of the descendant topic. */
  topicTitle?: string;
  /** False when the descendant topic has been removed from this page and cannot be opened. */
  topicOpenable?: boolean;
}

export type TurnChangeListResult =
  | { ok: true; turns: TurnChangeTurnSummary[]; more?: boolean }
  | { ok: false; text: string };

export interface StoredDescendantTopic {
  readonly topicId: string;
  readonly title?: string;
}

export type VoiceTranscribeResult =
  | { ok: true; text: string; cleaned?: string; cleanupError?: string; model: string; latencyMs: number }
  | { ok: false; reason: string; noSpeech?: boolean };

export interface VoiceTranscriber {
  readonly enabled: () => boolean;
  transcribe(bytes: Uint8Array, mime?: string): Promise<VoiceTranscribeResult>;
}

export interface TurnChangesPanel {
  status(ref: ConversationRef, turn: number, root?: number): Promise<TurnChangeStatusResult>;
  /** `path` must be one of the turn's changed files; anything else is refused. */
  file(ref: ConversationRef, turn: number, path: string, root?: number): Promise<TurnChangeFileResult>;
  /** Recent turns' stored change summaries for a topic, ordered by turn descending (no git). */
  list?(ref: ConversationRef): TurnChangeListResult | Promise<TurnChangeListResult>;
  /** Persisted descendant topics on the same platform/channel (including topics removed from the sidebar). */
  storedDescendants?(ref: ConversationRef): readonly StoredDescendantTopic[];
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
  target?: string;
}

export type SchedulePanelNew = Omit<SchedulePanelEdit, 'target'> & { target: string };

export type SchedulePanelDetailResult =
  | { ok: true; detail: SchedulePanelTaskDetail; tasks: SchedulePanelTask[] }
  | { ok: false; error: string };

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
  title: LocalizedText;
  place: GatewayPluginViewPlace;
}

export type GatewayPluginEntryWhere = 'activity' | 'topic-tool' | 'topic-menu' | 'message-menu';
export type GatewayPluginEntryShow = 'always' | 'set';
export type GatewayPluginEntryBadge = number | 'dot' | null;

export interface GatewayPluginEntrySummary {
  id: string;
  where: GatewayPluginEntryWhere;
  title: LocalizedText;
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
  name: LocalizedText;
  description?: LocalizedText;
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
  title: LocalizedText;
  description?: LocalizedText;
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

export type GatewayPluginSettingKind = 'agent' | 'model' | 'agents';

export interface GatewayPluginSettingItem {
  key: string;
  title: LocalizedText;
  description?: LocalizedText;
  group: LocalizedText;
  type: 'string' | 'number' | 'integer' | 'boolean' | 'list';
  kind?: GatewayPluginSettingKind;
  agentSetting?: string | string[];
  emptyLabel?: LocalizedText;
  secret: boolean;
  isDefault: boolean;
  /** Present only for non-secret settings; never populated when `secret` is true. */
  value?: string | number | boolean;
  /** Present only for non-secret settings; never populated when `secret` is true. */
  default?: string | number | boolean;
  enum?: Array<string | number>;
  enumLabels?: Record<string, LocalizedText>;
  min?: number;
  max?: number;
  /** Present only when `type === 'list'`. */
  itemTitle?: LocalizedText;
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
  name: LocalizedText;
  items: GatewayPluginSettingItem[];
  collapsed?: boolean;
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

export interface GatewayPluginCliSubcommandView {
  name: string;
  action: string;
  description?: string;
}

export interface GatewayPluginCliView {
  name: string;
  description?: string;
  status: 'active' | 'inactive' | 'shadowed';
  subcommands: GatewayPluginCliSubcommandView[];
  notices: string[];
}

export interface GatewayPluginDetail {
  plugin: GatewayPluginListItem;
  settings?: GatewayPluginSettingsView;
  services?: GatewayPluginServicesView;
  tools?: GatewayPluginToolsView;
  cli?: GatewayPluginCliView;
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
      title: LocalizedText;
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
  readonly title?: LocalizedText;
  readonly badge?: GatewayPluginEntryBadge;
}

export interface GatewayPluginResolvedEntry {
  readonly pluginId: string;
  readonly id: string;
  readonly where: GatewayPluginEntryWhere;
  readonly title: LocalizedText;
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
        readonly title: LocalizedText;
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

export interface GatewayPluginNotificationOpenView {
  readonly view: string;
  readonly title?: LocalizedText;
  readonly key?: string;
  readonly topic?: string;
  readonly params?: Record<string, unknown>;
  readonly mode?: 'tab' | 'fullscreen';
}

export interface GatewayPluginNotificationItem {
  readonly pluginId: string;
  readonly id: string;
  readonly groupId: string;
  readonly groupTitle: LocalizedText;
  readonly title: LocalizedText;
  readonly body?: LocalizedText;
  readonly at: number;
  readonly topic?: string;
  readonly openView?: GatewayPluginNotificationOpenView;
}

export interface WorkbenchPluginPush {
  readonly pluginId: string;
  readonly id: string;
  readonly title: LocalizedText;
  readonly body?: LocalizedText;
  readonly tag?: string;
  readonly topic?: string;
  readonly openView?: GatewayPluginNotificationOpenView;
}

/** Gateway plugin notifications (`ui.notifications`) panel. */
export interface GatewayPluginNotificationsPanel {
  list(): GatewayPluginNotificationItem[];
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
  /** Re-nests an existing lane under `parent` (e.g. upgrading a legacy top-level managed work topic). */
  reparentThread?: (address: ConversationAddress, parent: ConversationAddress) => boolean;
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
  /** Gateway plugin status, logs, and settings panel. */
  useGatewayPlugins?: (panel: GatewayPluginsPanel) => void;
  /** Isolated Webview panel for gateway plugins. */
  useGatewayPluginViews?: (panel: GatewayPluginViewsPanel) => void;
  /** A gateway plugin's state changed: notify open pages to re-fetch. */
  gatewayPluginsChanged?: () => void;
  useSkillsPanel: (panel: SkillsPanel) => void;
  /** Read-only by construction; lists recorded conversations. */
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
  /** Gateway plugin notifications panel (`ui.notifications`). */
  useGatewayPluginNotifications?: (panel: GatewayPluginNotificationsPanel) => void;
  /** Gateway plugin notifications changed (`ui.notify`): notify open pages. */
  gatewayPluginNotificationsChanged?: () => void;
  /** Dispatch a browser push notification originated by a gateway plugin (`ui.notify`). */
  sendPluginPush?: (push: WorkbenchPluginPush) => boolean;
  /** Human control action on a plugin-managed topic (works even when the plugin is offline). */
  useManagedTopicControl?: (
    control: (ref: ConversationRef, action: ManagedTopicControlActionName) => ManagedTopicControlResult
  ) => void;
  /** Human reveal action when opening a managed work session (restores visibility and sets hold window). */
  useManagedTopicReveal?: (reveal: (ref: ConversationRef) => ManagedTopicVisibilityResult) => void;
  /** Re-broadcast the topic list (e.g. after managed-topic control state changes). */
  managedTopicsChanged?: () => void;
}
