/**
 * The web UI's conversations: topics, their messages, their subscribers, and both directions
 * of traffic.
 *
 * ── Topics ───────────────────────────────────────────────────────────────────
 * Each topic is a LANE on the one channel — `{ channel: 'main', thread: '<topic id>' }` — so
 * each is its own conversation with its own agent session and its own harness-generated name.
 * See `index.ts` for why a lane rather than a channel of its own, and why the `kind` stays
 * `'direct'` even though a lane is set.
 *
 * Messages live in a bounded in-memory ring PER TOPIC, replayed to a browser that connects
 * without a resumable position, and written to disk within seconds of changing (see
 * `TranscriptStore`) so a daemon restart does not empty the page while the agent keeps its
 * context. The topic LIST is persisted separately (see `topics.ts`): without the ids, those
 * contexts would still be running and no longer reachable.
 *
 * ── Built for a weak link ────────────────────────────────────────────────────
 * Three things here exist because this is expected to be read over a bad connection, and each
 * would be simpler without that constraint:
 *
 * 1. **Edits are held, not broadcast.** Every streaming flush re-renders the whole message, so
 *    naively announcing each one sends the same growing body over and over. An edit is queued
 *    and emitted once the message stops changing (or after a cap, so a long reply still shows
 *    progress). See `enqueue`.
 * 2. **Every event carries a sequence number**, so a stream that drops and reconnects is
 *    caught up with what it missed instead of being re-sent the whole conversation.
 * 3. **The stream is per topic.** A client reading one topic is not billed for traffic in
 *    another. Only the topic LIST crosses rooms.
 *
 * Deliberately free of HTTP: everything here is exercisable without opening a port, which is
 * what `room.test.ts` drives.
 */
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';

import {
  addressListed,
  addressOf,
  conversationKey,
  describeConversation,
  formatTarget,
  type ConversationRef,
} from '../../core/conversation.js';
import { normalizeLocale, type Locale } from '../../core/i18n/index.js';
import { resolveLocalizedText } from '../../core/localized-text.js';
import { tSettings } from '../../core/i18n/settings.js';
import { MessageNotEditableError, TopicsFullError } from '../../core/outbound-errors.js';
import { DECIDE_CHARS, decisionAsked } from '../../core/decision.js';
import { describeFailureReason, failureLine, needsPerson, replyLine, topicStage } from '../../core/topic-stage.js';
import { parseAgentButtonId } from '../../core/agent-menu.js';
import { parsePickButtonId } from '../../core/button-id.js';
import { parseEffortButtonId } from '../../core/effort-menu.js';
import { parseModelButtonId } from '../../core/model-menu.js';
import { parseScheduleButtonId } from '../../core/schedule-menu.js';
import { parseSettingButtonId } from '../../core/settings.js';
import { parseRetryButtonId } from '../../core/turn-retry.js';
import { parseWorkdirButtonId } from '../../core/workdir-menu.js';
import type {
  AgentCatalog,
  AgentHandoffAction,
  AgentStatus,
  AskCard,
  BackgroundTask,
  BackgroundTaskSource,
  BackgroundTasksView,
  ButtonInteraction,
  InboundMessage,
  OfflineMachine,
  PendingQueueItem,
  PluginCard,
  SettingsScreen,
  SlashCommandSpec,
  StatusOption,
  SubagentEnd,
  TopicActivity,
  TopicKillResult,
  TopicStage,
  WorkdirScreen,
} from '../../types.js';
import type { ButtonSpec, MessageKind } from '../adapter.js';
import type {
  BackgroundTasksPanel,
  ConversationWorkdir,
  GitBranchesResult,
  GitCommitResult,
  GitFileResult,
  GitLogResult,
  GitMode,
  GitPanel,
  GitStatusResult,
  PendingQueueActions,
  FilesPanel,
  FilesPanelBookmarksResult,
  FilesPanelCreateResult,
  FilesPanelDownloadResult,
  FilesPanelHostsResult,
  FilesPanelListResult,
  FilesPanelReadResult,
  FilesPanelRemoveResult,
  FilesPanelRenameResult,
  FilesPanelSearchResult,
  FilesPanelUploadResult,
  FilesPanelWriteResult,
  FilesTarget,
  GatewayPluginsPanel,
  GatewayPluginEntriesPanel,
  GatewayPluginViewEvent,
  GatewayPluginViewsPanel,
  HistoryPanel,
  InstructionsPanel,
  ManagedTopicMeta,
  ManagedTopicControlActionName,
  ManagedTopicControlResult,
  ManagedTopicVisibilityResult,
  HistoryPanelHit,
  HistoryPanelPage,
  HistoryPanelRead,
  HistoryPanelSession,
  SchedulePanel,
  ModelPicker,
  ModelPickerList,
  ModelPickerResult,
  SessionOptionList,
  SessionOptionPeek,
  SessionOptionPicker,
  SessionOptionResult,
  TopicSetupResult,
  WorkdirBrowseResult,
  WorkdirCreateResult,
  SchedulePanelAction,
  SchedulePanelDetailResult,
  SchedulePanelEdit,
  SchedulePanelFormContext,
  SchedulePanelLogResult,
  SchedulePanelNew,
  SchedulePanelResult,
  SchedulePanelTask,
  SchedulePanelTaskDetail,
  SchedulePanelTaskName,
  SkillPanelEntry,
  SkillPanelOp,
  SkillPanelResult,
  SkillsPanel,
  SkillPanelSearches,
  TurnChangeEntry,
  TurnChangeFileResult,
  TurnChangeListResult,
  TurnChangesPanel,
  TurnChangeStatusResult,
  TurnChangeTurnSummary,
  VoiceTranscribeResult,
  VoiceTranscriber,
} from '../workbench.js';
import type { WebuiPlatformConfig } from '../../config/platform-schemas.js';
import {
  escapeHtml,
  renderWebAsk,
  renderWebMarkdown,
  renderWebPluginCard,
  renderWebSubagent,
  renderWebToolLines,
  withoutThoughts,
} from '../web-markdown.js';
import { BookmarkStore, type BookmarkOp } from './bookmarks.js';
import { toolGlyph } from './icons.js';
import type {
  ClickRequest,
  LaunchSnapshot,
  MessagesPage,
  ScheduleTargetRequest,
  SendRequest,
  TopicSnapshot,
  WebEvent,
  WebMessage,
  WebPendingAsk,
  WebPendingItem,
} from './protocol.js';
import { inlineImageType, readableKind } from './file-kinds.js';
import {
  collectDescendantTopics,
  DEFAULT_TURN_CHANGES_LIMIT,
  sortAndPaginateTurns,
} from './turn-changes-tree.js';
import { linkedTokens, withoutLinks } from './linked-files.js';
import type { TerminalSessions } from './terminal-sessions.js';
import { QUIET_KEPT, TopicStore, type Topic } from './topics.js';
import {
  addToSummary,
  emptySummary,
  recomputeMaxSeqId,
  removeFromSummary,
  summaryShowsToken,
  type TranscriptSummary,
} from './transcript-summary.js';
import { countsAsNews } from './unread.js';

/** A `platforms.<id>` entry of type `webui`, plus its map key. */
export type WebuiInstance = WebuiPlatformConfig & { id: string };

/** Where a file-window request is aimed: one of the room's topics, or a machine by id. */
export type FilesSelector = { topic: string } | { host: string };

/**
 * The one channel, and the one operator.
 *
 * Constants rather than config: they are not addresses of anything real, they are the names
 * this platform answers to. `access.allowFrom` matches `<instance id>:owner`, and a reverse
 * command reaches one topic as `--channel main/<topic id>`.
 */
export const CHANNEL = 'main';
export const OWNER = 'owner';

/** A topic id no topic has yet: what a dry-run setup and the launcher's agent list are asked about. */
const UNOPENED_TOPIC = '00000000';

/**
 * How long a launch snapshot (`launchSnapshot`) is handed out before a page's ask lists the folders
 * again. Pages ask about this often while they are open, and nothing lists when none is.
 */
export const LAUNCH_TTL_MS = 60 * 60_000;
/** A host that has not listed its folder by then is left out of a snapshot; its last listing stays. */
const LAUNCH_LIST_WAIT_MS = 10_000;

/**
 * How long a topic must stay in a needs-you stage before a push notification goes out for it. The
 * page reports what the operator is looking at (`api/seen`), and a reply that lands in the topic on
 * screen is seen within a round trip — so the grace is what keeps the phone from buzzing about what
 * the operator just read.
 */
const NOTIFY_GRACE_MS = 3_000;

/** One push notification, before it is addressed (see `useNotifier`). */
export interface TopicNotice {
  topic: string;
  title: string;
  body: string;
}

/**
 * How many messages a topic remembers across a page reload.
 *
 * Memory estimate: each message averages ~2.3 KB, so 200 topics filled to capacity would take
 * ~460 MB, while actual usage in production is well below that (longest topics ~200 messages).
 */
const MAX_MESSAGES = 1000;

/** Tail window for initial `sync` / `snapshot` — fits P90 production topics (54 msgs) in one frame while capping long ones. */
export const SYNC_WINDOW_MESSAGES = 60;
export const SYNC_WINDOW_MAX_BYTES = 256 * 1024;
const MIN_WINDOW_MESSAGES = 10;
export const PAGE_DEFAULT_LIMIT = 50;
export const PAGE_MAX_LIMIT = 100;

/** How many emitted events a topic keeps so a reconnect can be caught up rather than re-synced. */
const MAX_BACKLOG = 300;

/**
 * How long a topic-list announcement is held after an event, so a burst of them costs one list.
 *
 * A row now carries the topic's newest event id (`Topic.last`), which every emitted event moves —
 * including an edit flushed from the hold queue, where nothing was posted and `lastAt` never
 * moves. That is the case this exists for: a reply edited after it went out must reach the
 * sidebar, or the page keeps showing a cached copy it believes is current.
 *
 * A throttle, not a debounce, and that distinction is the point: the clock starts at the FIRST
 * change of a burst and changes during the window ride along, so a topic that keeps emitting
 * still reports where it stands instead of waiting for a silence a long stream never gives.
 * `topicList()` is not free (a workdir and a liveness lookup per topic), and `sendTopics` still
 * rebuilds and serialises every row — attached clients or not, to keep `sent` and `tv` current.
 * This does not make that cheaper, only rarer: three rebuilds a second instead of one per event.
 * Measured, the cost is negligible; what matters is not paying it per flush.
 * Short enough that a page opening a topic cannot routinely beat the row it is checking against.
 */
const TOPIC_LIST_MS = 300;

/**
 * How many files stay downloadable, across all topics: the agent's sent files and the operator's
 * own pictures (see `submit`) share the one table.
 */
const MAX_DOWNLOADS = 200;

/** Most files one message brings by linking to them. */
const MAX_LINKED_FILES = 10;

const MAX_PENDING_DRAFTS = 200;

/**
 * How long a topic's working directory is reused before it is looked up again.
 *
 * The lookup is not free — it crosses into the daemon, which resolves a conversation key, finds
 * the bound agent and stats the recorded directory — and `topicList()` is rebuilt on every
 * message posted into any topic, so a streamed answer would ask the same question a hundred
 * times a turn. The answer only changes when someone runs `/cd`, so a few seconds of staleness
 * costs a label that is briefly out of date on a sidebar and saves the rest.
 *
 * Exported only so `room.test.ts` can assert the bound by name instead of restating the number.
 */
export const DIR_TTL_MS = 5000;

/**
 * How long a message must stop changing before its edit is announced.
 *
 * A debounce, not a throttle, and that is the whole point: a reply being streamed is rewritten
 * every flush, and announcing each one re-sends the entire rendered body.
 *
 * ⚠️ The number is chosen RELATIVE to another module's constant and cannot be read on its own.
 * `EXPERIENCE.stream.flushIntervalMs` is 1200ms (`config/schema.ts`), so an edit arrives at
 * most every ~1.2s while a reply streams. Anything BELOW that and the debounce expires between
 * every pair of edits — each one is announced separately, a fixed delay is added to all of
 * them, and nothing is saved at all. Above it, a stream in progress keeps re-arming the timer
 * and is emitted on the cap below instead; the settle then only fires once the stream stops.
 * If that 1200 ever changes, this has to move with it.
 *
 * The trailing cost is smaller than it looks: a turn ends with a lifecycle reaction, and a
 * reaction flushes the queue (see `flush`), so the final text of a reply goes out with the ✅
 * rather than waiting this out.
 */
const SETTLE_MS = 1_500;

/**
 * …but never hold one longer than this.
 *
 * Without a cap, a reply that streams continuously for a minute would show nothing for a
 * minute, which reads as a hung daemon — the exact failure the buffering is supposed to avoid
 * on a slow link, arrived at from the other side.
 */
const MAX_HOLD_MS = 8_000;

/** How many recent send-nonces are remembered, so a retry on a flaky link cannot double-send. */
const MAX_NONCES = 64;

/**
 * How often the switcher re-checks whether each topic's agent process is still up.
 *
 * A poll, which nothing else in this file is, because a child going away announces nothing: the
 * idle sweeper reclaims on a timer, in a conversation that by definition nobody is touching, and
 * a child that crashed is quieter still. Everything that turns the flag ON already announces (a
 * turn starting sets typing, which redraws the list), so this only has to catch it going off —
 * and being a few seconds late to say "that one is asleep now" costs nothing.
 *
 * Cheap enough to leave running: a map lookup per topic, skipped entirely while no browser is
 * attached, and it sends only when a flag actually changed.
 */
const LIVENESS_POLL_MS = 15_000;

/** One message as a topic holds it: what the page renders, plus what produced it. */
interface Stored {
  msg: WebMessage;
  /** The markdown the html was rendered from — what `fetch-messages` must hand back. */
  text: string;
  /** Strictly increasing room-local sequence number used as the `GET /api/messages?before=` cursor. */
  seq: number;
  /** True when typing in the topic does not answer or clear this button message. */
  buttonsOnly?: boolean;
  /** True when `text` changed in `revise()` and `msg.html` has not been re-rendered yet. */
  dirty?: boolean;
}

/**
 * One message body's html, from its kind and its text.
 *
 * A line-based kind is one row per line: a tool's progress, a subagent's card (under its header),
 * and a sub-agent report, whose whole
 * point is that a burst of `🔔` lines folds to one row each. Markdown would merge them into one
 * paragraph. Shared by the send path (`index.ts`) and every later edit (`revise`) because a
 * bubble's kind is given once and both ends must render the same way.
 */
export function webMessageHtml(kind: MessageKind | undefined, text: string, ask?: AskCard, pluginCard?: PluginCard): string {
  if (ask) return renderWebAsk(ask);
  if (pluginCard) return renderWebPluginCard(pluginCard);
  // Only a tool bubble's glyphs become icons: a report's lines are sub-agent updates, not tools.
  if (kind === 'tools') return renderWebToolLines(text, toolGlyph);
  if (kind === 'subagent') return renderWebSubagent(text, toolGlyph);
  // A `schedule` card is drawn from its data when sent (index.ts) and never edited; its text alone
  // can only be shown as the markdown it is.
  return kind === 'report' ? renderWebToolLines(text) : renderWebMarkdown(text);
}

/**
 * A task's page with its prompt rendered the way the transcript renders a message, so the page shows
 * a long Markdown prompt as text rather than as source. A command is shown as typed, so it gets none.
 */
export function withPromptHtml(detail: SchedulePanelTaskDetail): SchedulePanelTaskDetail {
  const prompt = detail.fields.prompt;
  return prompt === undefined || detail.task.kind === 'bash' ? detail : { ...detail, promptHtml: renderWebMarkdown(prompt) };
}

function withPromptHtmlResult(result: SchedulePanelDetailResult): SchedulePanelDetailResult {
  return result.ok ? { ...result, detail: withPromptHtml(result.detail) } : result;
}

/** One conversation from the library, as the page opens it in the transcript's place. */
export interface WebHistoryRead {
  session: HistoryPanelSession;
  messages: WebMessage[];
  /** What the store's bound left out — see `HistoryPanelRead.note`. */
  note?: string;
}

/** The card delegation.ts sends the agent that opened sub-agent topics; the library records it as a prompt. */
const UPDATES_CARD = '[sub-agent updates]';

function drawnRead(read: HistoryPanelRead): WebHistoryRead {
  return { session: read.session, messages: historyMessages(read.messages), ...(read.note ? { note: read.note } : {}) };
}

/**
 * A library read as the messages a topic would have shown, so the page draws a recorded
 * conversation with the same bubbles, markdown and tool folding as a live one.
 *
 * Rendered here rather than in the page because this side is where markdown becomes markup: the
 * escaping lives in `web-markdown.ts`, and a second renderer in the page would be a second XSS
 * boundary. What the library keeps is less than a topic held, and the mapping says so in shape:
 * - the operator's prompt is their own bubble, escaped and not rendered, as `record` posts it;
 * - an agent reply is markdown;
 * - consecutive tool rows are one tool bubble, a line each. The store has already folded a run
 *   into one line (`[37 tool calls: Bash ×20, …]`) or cut a call to its first line, so a line is
 *   all there is — there is no ✓ and no duration, because the library never kept them;
 * - a prompt the gateway wrote rather than the person (`subagent`) is drawn as the bubble it was
 *   in the topic: the updates card as a report, a task handed to a sub-agent as a dispatch. The
 *   library tells the two apart only by its turn's trigger, which a read does not carry, so the
 *   card is known by the words delegation.ts starts it with.
 * Ids are `h<row id>`, which no live message can be (`nextId` writes `w<n>`).
 */
export function historyMessages(rows: HistoryPanelRead['messages']): WebMessage[] {
  const out: WebMessage[] = [];
  let run: { id: number; at: number; endedAt: number; lines: string[] } | null = null;
  const bubble = (id: number, at: number, own: boolean, html: string, kind?: MessageKind, endedAt?: number): WebMessage => ({
    id: `h${id}`,
    own,
    html,
    at,
    ...(endedAt !== undefined ? { endedAt } : {}),
    buttons: [],
    reactions: [],
    ...(kind ? { kind } : {}),
  });
  const flush = (): void => {
    if (!run) return;
    out.push(
      bubble(
        run.id,
        run.at,
        false,
        webMessageHtml('tools', run.lines.join('\n')),
        'tools',
        run.endedAt > run.at ? run.endedAt : undefined,
      ),
    );
    run = null;
  };
  for (const row of rows) {
    if (row.role === 'tool') {
      const line = row.text.split('\n', 1)[0] ?? '';
      if (run) {
        run.lines.push(line);
        if (row.at > run.endedAt) run.endedAt = row.at;
      } else {
        run = { id: row.id, at: row.at, endedAt: row.at, lines: [line] };
      }
      continue;
    }
    flush();
    if (row.role === 'user' && row.kind === 'subagent') {
      const kind: MessageKind = row.text.startsWith(UPDATES_CARD) ? 'report' : 'dispatch';
      out.push(bubble(row.id, row.at, false, webMessageHtml(kind, row.text), kind));
    } else if (row.role === 'user') {
      out.push(bubble(row.id, row.at, true, renderBody(row.text, [])));
    } else {
      out.push(bubble(row.id, row.at, false, webMessageHtml(undefined, row.text)));
    }
  }
  flush();
  return out;
}

/**
 * Where an event goes. `id` is the SSE event id a reconnect may resume from; `data` is `ev` as
 * JSON, made once per event however many clients it fans out to (see `deliver`).
 */
export type Sink = (id: string, ev: WebEvent, data: string) => void;

/** Read-only lifecycle event channels exposed to server-side Web UI plugins (`PluginHost`). */
export type RoomEventKind = 'topic' | 'message' | 'turn';
export type RoomEventListener = (payload: unknown) => void;

/**
 * Where the files this room serves from a copy of its own are kept: the operator's pictures, so the
 * message they sent can show them, and every file the agent sends (`publishCopy`).
 *
 * Injected (`useUploads`) rather than written here, so this file stays free of the disk the way it
 * is free of HTTP — `index.ts` owns the directory. Absent in a test that does not care, which then
 * renders sent pictures as names, as every message did before.
 */
export interface UploadStore {
  /**
   * Start writing one upload; returns where it will be and when it is there. `ready` never
   * rejects: a write that failed is logged by the store, and the download it backs answers 404,
   * which the page already turns into "show the name, hide the frame".
   */
  save(name: string, base64: string): { path: string; ready: Promise<void> };
  /**
   * Copy a file the agent sent; resolves with where the copy is, once all of it is there. Unlike
   * `save` this one rejects: the agent is still waiting on its `send-file`, and a file that cannot
   * be read is its error to hear, not a link that will 404.
   */
  copy(source: string): Promise<string>;
  /** Delete one the download table has let go of. Best-effort. */
  discard(path: string): void;
}

/** One file of the download table as it is kept across a restart: only a file this room wrote itself. */
export interface KeptDownload {
  token: string;
  path: string;
  name: string;
  /** When it was published (ms), which is what the retention period counts from. */
  at: number;
}

/**
 * Where the download table is kept, so the files restored transcripts show still open after a restart
 * (README "Files outlive a restart"). Injected (`useDownloads`) for the reason `UploadStore` is.
 */
export interface DownloadStore {
  /**
   * What an earlier run kept, oldest first — the order eviction depends on. The store has already
   * dropped whatever it could judge on its own: a path outside its directory, a file gone or past
   * the retention period. Never throws: a table it cannot read is an empty one.
   */
  load(): KeptDownload[];
  /**
   * After `load`: whether a file the table does not name may be deleted. False when the table could not be
   * read, and for as long as a copy of such a one, set aside by this start or an earlier one, is beside it.
   */
  intact(): boolean;
  /** Replace the kept table. Best-effort: a failure is logged by the store. */
  save(entries: KeptDownload[]): void;
}

/**
 * Where every topic's transcript is kept, so a restart does not take it.
 *
 * A transcript otherwise lives in this process only, and the browser's copy is no substitute: it
 * holds what that browser received, and nothing it did not. A page on a phone goes quiet the moment
 * the phone is put down, so whatever the agent said after that existed only here — and a restart
 * then took it, under a page that went on showing a turn stopped halfway. Reported on 2026-10-31,
 * for a reply finished seven minutes before an update. This used to be starred topics only (2.5.0),
 * on the grounds that writing every topic's ring was a cost nobody asked for; but the write is paid
 * per topic that is CHANGING, not per topic, and the topics changing are the ones being read. A star
 * now only keeps a topic from being evicted or swept. Injected (`useTranscripts`) for the same reason
 * `UploadStore` is: `index.ts` owns the disk.
 *
 * Every message in and out of here carries `g`, the run it was said in (see `WebMessage.g`).
 */
export interface TranscriptStore {
  /** Every topic an earlier run kept, oldest message first. Malformed entries are dropped, not thrown. */
  load(): Map<string, Kept[]>;
  /**
   * Topic ids present on disk (cleaning leftover `.tmp` files). When paired with `loadTopic`,
   * `useTranscripts` scans one topic at a time and reads message bodies on demand.
   */
  listTopics?(): string[];
  /** Read one topic's kept transcript from disk. */
  loadTopic?(topicId: string): TranscriptReadResult;
  /**
   * Replace one topic's kept transcript without holding the event loop for the length of it.
   * Writes to one topic land in the order asked, and one superseded before it starts is skipped.
   * Best-effort: never rejects, a failure is logged by the store.
   */
  save(topicId: string, messages: Kept[]): Promise<boolean | void>;
  /**
   * The same, finished before it returns: the exit path, where a promise would be abandoned by the
   * exit it is racing. Supersedes any `save` of that topic still in flight.
   */
  saveNow(topicId: string, messages: Kept[]): void;
  /** Forget one topic's kept transcript, including any `save` of it still in flight. Best-effort. */
  drop(topicId: string): void;
}

/** Outcome of reading a single topic's transcript file on demand. */
export type TranscriptReadResult =
  | { readonly ok: true; readonly messages: Kept[] }
  | { readonly ok: false; readonly missing: true }
  | { readonly ok: false; readonly damage: string };

/** One message as a topic keeps it across a restart: the ring entry, with its run. */
export interface Kept {
  msg: WebMessage & { g: number };
  text: string;
}

/**
 * How long a topic's changes are gathered before they are written. Not a settle: the first
 * change arms it and later ones ride along, so a reply that streams for minutes is still written
 * every few seconds rather than once at the end — a crash mid-reply costs at most this much.
 */
const KEEP_MS = 3_000;

/** How long a change to the download table is gathered before it is written (see `keepDownloads`). */
const DOWNLOADS_KEEP_MS = 1_000;

/** How long an inactive loaded topic stays in memory before its message bodies are released back to disk. */
export const IDLE_UNLOAD_MS = 10 * 60_000;

/** How often loaded topics are checked for idle release. */
const IDLE_SWEEP_MS = 60_000;

/** One entry of the download table. `ready`/`owned`/`at` only on a file this room wrote itself. */
export interface Download {
  path: string;
  name: string;
  ready?: Promise<void>;
  /** The file is ours to delete once nothing can reach it — never true of a path handed to `publish`. */
  owned?: boolean;
  /** When it was published; only an owned entry is kept across a restart, and this goes with it. */
  at?: number;
  /** The log of a run nobody was told of: the first to go. After a restart, what the message showing it says. */
  quiet?: boolean;
}

interface Client {
  topics: Set<string>;
  multiplexed: boolean;
  send: Sink;
  sessionKey?: string;
}

/**
 * One event as the backlog keeps it. A message goes by its id alone: every edit makes a new body, so
 * a copy per event held hundreds of outdated ones for as long as the topic was in memory.
 */
interface BacklogEntry {
  seq: number;
  ev: Exclude<WebEvent, { t: 'msg' }> | { t: 'msg'; id: string; seq?: number };
}

/** One topic's live state. Created on demand for any topic the store knows. */
interface Room {
  stored: Map<string, Stored>;
  nextMsgSeq: number;
  typing: boolean;
  /**
   * When `typing` last went on, by this process's clock; null while it is off.
   *
   * The topic row says how long a working topic has been working, and a turn's start is not
   * something the daemon pushes: the only moment this gateway learns of it is the typing
   * indicator going on. Lives and dies with the room, like `typing` itself.
   */
  typingSince: number | null;
  seq: number;
  backlog: BacklogEntry[];
  /** Message ids whose edits are waiting to go out, in the order they were first held. */
  queue: string[];
  timer: NodeJS.Timeout | null;
  /** When the current hold must end regardless of further edits; 0 when nothing is held. */
  holdUntil: number;
  msgCount: number;
  /**
   * Message ids currently showing buttons — every message this topic could be answered through,
   * questions and menus alike (a directory menu is the one kind that is not a question; see
   * `awaitingQuestion`).
   *
   * A set rather than a scan of `stored` on demand, because the topic list is rebuilt on every
   * message posted into any topic and scanning 1000 messages × 200 topics for one boolean is work
   * per keystroke of a streamed reply. Maintained wherever buttons appear or are stripped.
   */
  awaiting: Set<string>;
  /**
   * The agent status the daemon last pushed for this topic (see `setStatus`), and its serialized
   * form for the repeat check. Lives and dies with the room, like the transcript: after a restart
   * there is nothing to show until the agent next reports, which is what an absent status says.
   */
  status?: AgentStatus;
  statusKey?: string;
  /** The background tasks the daemon last pushed (see `setBackgroundTasks`): STATE, like `status`. */
  bg?: BackgroundTasksView;
  bgKey?: string;
  /** What each source last pushed; `bg` is them together. */
  bgBy?: Partial<Record<BackgroundTaskSource, BackgroundTasksView>>;
  /** The subagent ends already on their cards (keepSubagentEnds), by the call that started each. */
  subagentEnds?: Map<string, string>;
  /** Recallable mid-turn messages held by the gateway for this topic (STATE, never sequenced). */
  pending: WebPendingItem[];
  /** Serialized `pendingAsks` last sent to clients, to skip redundant `asks` events. */
  asksKey?: string;
  /** Draft send payloads held out of `stored` while the message sits in `pending`. */
  pendingDrafts: Map<
    string,
    {
      req: SendRequest;
      attachments: Array<NonNullable<InboundMessage['attachments']>[number]>;
      at: number;
    }
  >;
  /** Rewind turn numbers assigned before `recordWithId` posts the draft message. */
  pendingRewindTurns: Map<string, number>;
  /** What the gateway posts while the daemon is being handed a message, kept to stand below it (`handOver`). */
  behind?: Array<{ msg: WebMessage; text: string; buttonsOnly?: boolean }>;
  /** Last time this topic's room was read, written, or closed by a viewer. */
  lastUsedAt: number;
  /** True once this topic's current transcript has been read from or written to disk. */
  persisted: boolean;
  /** Exact per-message `seq` values preserved across an idle unload so pagination cursors never shift. */
  unloadedSeqs?: Uint32Array;
}

export class WebRoom {
  private seqId = 0;
  /**
   * When this object was built, i.e. when the daemon came up.
   *
   * Only ever compared against a topic's persisted `lastAt`, to answer "is this room empty
   * because it is new, or because the restart took its transcript". See `isStale`.
   */
  private readonly startedAt = Date.now();
  /**
   * `startedAt` as it is written into every event id (`<topic>.<run>.<seq>`), so a resume point
   * from an earlier process can be told apart from one of ours. Sequence numbers restart at 1 with
   * every process and the backlog restarts empty, so before this a page that reconnected through a
   * crash — `EventSource` sending back its `<topic>.5` — was handed the empty backlog as "nothing
   * missed", and sat on a transcript the new process had never seen: no sync, no error, nothing.
   */
  private readonly run = this.startedAt.toString(36);
  private readonly rooms = new Map<string, Room>();
  private readonly summaries = new Map<string, TranscriptSummary>();
  /** Topics whose kept transcript is on disk from startup and has not yet been read into `room.stored`. */
  private readonly unloaded = new Set<string>();
  /** Topics whose transcript file on disk failed to read; surfaced to the UI and never silently overwritten. */
  private readonly damagedTranscripts = new Set<string>();
  /** Topics whose last async disk write failed; kept in memory until a subsequent write succeeds. */
  private readonly writeFailed = new Set<string>();
  private idleTimer: NodeJS.Timeout | null = null;
  private readonly clients = new Set<Client>();
  private readonly downloads = new Map<string, Download>();
  /** See `UploadStore`; set once by `useUploads`. */
  private uploads: UploadStore | null = null;
  /** See `TranscriptStore`; set once by `useTranscripts`. */
  private transcripts: TranscriptStore | null = null;
  /** See `DownloadStore`; set once by `useDownloads`, with the timer of a write it has not had yet. */
  private downloadStore: DownloadStore | null = null;
  private downloadsTimer: NodeJS.Timeout | null = null;
  /** Topics changed since they were last handed to the store, and the timer that will hand them over. */
  private readonly unsaved = new Set<string>();
  private keepTimer: NodeJS.Timeout | null = null;
  /**
   * Topics whose last write has been handed to the store and has not landed yet, by the write.
   * `dispose` writes these again, synchronously: a write handed over a moment before the exit would
   * otherwise be abandoned half-way and its topic left at the copy before it.
   */
  private readonly writing = new Map<string, Promise<boolean>>();
  private readonly nonces = new Set<string>();
  private commands: SlashCommandSpec[] = [];

  /** Read-only git for a topic's directory — see `useGitPanel`. */
  private gitPanel: GitPanel | null = null;
  private locale: Locale = 'en';
  private onMsg: ((m: InboundMessage) => void) | null = null;
  private onBtn: ((ev: ButtonInteraction) => void) | null = null;
  private onActivity: ((ev: { source: string; platform: string; actorId?: string }) => void) | null = null;
  private pendingActions: PendingQueueActions | null = null;
  /** Injected by the daemon; absent in a deployment (or a test) that never offered one. */
  private workdir: ((ref: ConversationRef) => ConversationWorkdir | undefined) | null = null;
  /** Likewise, and read the same way — see `useLivenessLookup`. */
  private liveness: ((ref: ConversationRef) => boolean) | null = null;
  /** Likewise — see `useScheduleLookup`. Only ever read when the store is full. */
  private scheduled: ((ref: ConversationRef) => boolean) | null = null;
  /** Told of each quiet topic given up to make room (`WorkbenchHost.useQuietGone`). */
  private quietGone: ((ref: ConversationRef) => void) | null = null;
  /** The daemon's task list and its four operations — see `useSchedulePanel`. */
  private schedulePanel: SchedulePanel | null = null;
  /** Gateway plugin status, logs, and settings — see `useGatewayPlugins`. */
  private gatewayPluginsPanel: GatewayPluginsPanel | null = null;
  /** Isolated Webview lifecycle and rendering panel for gateway plugins. */
  private gatewayPluginViewsPanel: GatewayPluginViewsPanel | null = null;
  private unsubscribeGatewayPluginViewEvents: (() => void) | null = null;
  /** Declarative WebUI entries panel for gateway plugins (R01-1). */
  private gatewayPluginEntriesPanel: GatewayPluginEntriesPanel | null = null;
  /** Gateway-plugin ownership & pin metadata — see `useManagedTopicLookup`. */
  private managedLookup: ((ref: ConversationRef) => ManagedTopicMeta | undefined) | null = null;
  /** Human control action handler for plugin-managed topics. */
  private managedControl:
    | ((ref: ConversationRef, action: ManagedTopicControlActionName) => ManagedTopicControlResult)
    | null = null;
  /** Human reveal handler when opening a plugin-managed work session. */
  private managedReveal: ((ref: ConversationRef) => ManagedTopicVisibilityResult) | null = null;
  /** The model switch for a topic's conversation — see `useModelPicker`. */
  private modelPicker: ModelPicker | null = null;
  /** The agent's own settings for a topic's conversation — see `useOptionPicker`. */
  private optionPicker: SessionOptionPicker | null = null;
  /** A turn's changed files, for the transcript's change entry — see `useTurnChanges`. */
  private turnChangesPanel: TurnChangesPanel | null = null;
  /** On-demand voice transcription for the composer — see `useVoiceTranscriber`. */
  private voiceTranscriber: VoiceTranscriber | null = null;
  /** The daemon's managed skills and every operation on them — see `useSkillsPanel`. */
  private skillsPanel: SkillsPanel | null = null;
  /** The conversation library, for the history page — see `useHistoryPanel`. */
  private historyPanel: HistoryPanel | null = null;
  /** The files of each topic's machine, for the file window — see `useFilesPanel`. */
  private filesPanel: FilesPanel | null = null;
  /** The file window's bookmarks; in memory until `useBookmarks` hands over the one on disk. */
  private bookmarks = new BookmarkStore();
  /** The operator's instructions, for the settings page — see `useInstructionsPanel`. */
  private instructionsPanel: InstructionsPanel | null = null;
  /** Likewise, but it acts: ends an idle topic's agent process. See `closeIdle`. */
  private idleReclaim: ((ref: ConversationRef) => boolean) | null = null;
  private bgPanel: BackgroundTasksPanel | null = null;
  /** Likewise, but broader: ends a topic's agent and every agent under it. See `killTopic`. */
  private topicKill: ((ref: ConversationRef, confirmed: ReadonlySet<string>) => TopicKillResult[]) | null = null;
  /** Notifies the daemon when a sub-agent topic is promoted to a main topic. See `promoteTopic`. */
  private topicPromote: ((ref: ConversationRef) => void) | null = null;
  /** Likewise — see `useAgentCatalog`. Only ever read for a sync of an empty room. */
  private catalog: ((ref: ConversationRef) => AgentCatalog | undefined) | null = null;
  /** The last launch snapshot, and when it was listed. See `launchSnapshot`. */
  private launchHeld: { at: number; agents?: AgentCatalog; roots: Map<string, WorkdirScreen> } | null = null;
  private launchListing: Promise<void> | null = null;
  /** Bind a new/empty topic's agent and working directory in one step. */
  private topicSetup:
    | ((ref: ConversationRef, opts: { agent?: string; cwd?: string; dryRun?: boolean }) => TopicSetupResult)
    | null = null;
  /** Browse one level of directories for a topic's selected agent. */
  private workdirBrowser:
    | ((
        ref: ConversationRef,
        opts?: { agent?: string; dir?: string; atRoot?: boolean; cachedOnly?: boolean; refresh?: boolean }
      ) => Promise<WorkdirBrowseResult>)
    | null = null;
  /** Create one subdirectory inside a browsed directory for a topic's agent. */
  private workdirCreator:
    | ((
        ref: ConversationRef,
        opts: { agent?: string; dir: string; name: string }
      ) => Promise<WorkdirCreateResult>)
    | null = null;
  /** Machines the daemon cannot reach — see `setOfflineMachines`. */
  private offline: readonly OfflineMachine[] = [];
  /** The poll that keeps `liveness` honest; only ever running once a lookup exists. */
  private liveTimer: NodeJS.Timeout | null = null;
  /** Sends a push notification (index.ts, webpush.ts); absent = nobody to notify. See `useNotifier`. */
  private notifier: ((notice: TopicNotice) => void) | null = null;
  /** The stage each topic was last announced in, to notice the moment one starts needing the operator. */
  private readonly lastStage = new Map<string, TopicStage>();
  /** Notifications waiting out NOTIFY_GRACE_MS, by topic. */
  private readonly notifyTimers = new Map<string, NodeJS.Timeout>();
  /** What each topic's last notification stood for: an agent that works by itself and says nothing ends nothing new. */
  private readonly notified = new Map<string, string>();
  /**
   * The flags of the last topic list actually sent, so the poll can stay silent when nothing
   * moved. Not a cache of the list itself: everything else announces unconditionally, because a
   * title, an order or an unread count changed and the poll is not what noticed.
   */
  private lastFlags = '';
  /**
   * The topic list every attached client holds — each row as it was last sent, and their order —
   * and its version, which every list event carries (`tv`).
   *
   * Clients are sent what changed against this, not the list (`sendTopics`). Everything that might
   * change the list announces it, and several cannot tell whether they did (`setActivity` with the
   * outcome it already had, a star set to what it was, a terminal attaching to a topic that already
   * had one), so the comparison is made here, once, row by row. A new subscriber is handed the
   * whole list at the version it is at, after everyone else has been brought up to it.
   */
  private sent: { rows: Map<string, string>; order: string[] } | null = null;
  private topicsVer = 0;
  /** A topic-list announcement waiting out `TOPIC_LIST_MS`; see `scheduleTopics`. */
  private topicTimer: NodeJS.Timeout | null = null;
  private readonly dirCache = new Map<string, { at: number; work: Pick<Topic, 'dir' | 'agent'> }>();
  // Tracks topics whose launcher workdir was explicitly confirmed (covers picking the agent's root,
  // which ConversationStore clears back to undefined so agents[].cwd edits still apply).
  private readonly launchCwdChosen = new Set<string>();
  /**
   * Who has a terminal pane attached. Absent when the feature is off, and in every test that
   * does not care — which is why `topicList` reads it through `?.` rather than requiring one.
   */
  private terminal: Pick<TerminalSessions, 'has'> | null = null;
  private readonly roomListeners: Record<RoomEventKind, Set<RoomEventListener>> = {
    topic: new Set(),
    message: new Set(),
    turn: new Set(),
  };

  /** `platforms.<id>.decide`, each word once; a reload replaces it (setDecideWords). */
  private decideWords: string[];

  constructor(
    private readonly instance: WebuiInstance,
    readonly topics: TopicStore
  ) {
    this.decideWords = [...new Set(instance.decide)];
  }

  // ── Topics ─────────────────────────────────────────────────────────────────

  /**
   * Create a topic and tell every client about it, giving up the oldest topic first when the
   * store is full.
   *
   * Throws only when nothing can be given up — every topic starred or in use — and the message
   * says so, because the server hands it to the page verbatim and it is the only explanation the
   * operator will get for a + that did nothing.
   *
   * `parent` nests it under the topic whose agent opened it (Topic.parent), and `scheduled` marks
   * a lane a scheduled run opened for itself (Topic.scheduled), `task` the task it ran (Topic.task),
   * `quiet` that nobody is told of the run (Topic.quiet).
   */
  createTopic(
    title = '',
    parent?: string,
    opts: { scheduled?: boolean; task?: string; quiet?: boolean; forkOf?: string; forkTurn?: number } = {}
  ): Topic {
    if (opts.quiet && opts.task !== undefined) this.trimQuiet(opts.task, QUIET_KEPT - 1);
    // More than one when the ceiling came down: the config's, or the one a repaired list goes back to.
    while (this.topics.full()) this.makeRoom(opts);
    const topic = this.topics.create(title, parent, opts);
    this.announceTopics();
    this.notifyRoomListeners('topic', { action: 'created', topicId: topic.id, topic });
    return topic;
  }

  /**
   * Open a topic forked from `sourceId` (`/fork`, TopicTree.forkThread), named after it, and
   * announce it. Undefined when there is no such source: a topic deleted while the daemon was deciding
   * has nothing left to put a fork beside.
   *
   * Named here rather than by the daemon because this is where the name the person knows the source
   * by lives — a topic the harness has not named yet has only the seed this module gave it. A fork of
   * a fork is not "(fork) (fork)": the mark on the row already says how many hops it is not.
   */
  forkTopic(sourceId: string, turn?: number): Topic | undefined {
    const source = this.topics.get(sourceId);
    if (!source) return undefined;
    const title = `${(source.title || 'Untitled').replace(/ \(fork\)$/, '')} (fork)`;
    return this.createTopic(title, undefined, { forkOf: sourceId, ...(turn !== undefined ? { forkTurn: turn } : {}) });
  }

  /**
   * Evict the least recently active topic nothing is holding on to, `by` what the room is for: first a
   * run nobody was told of (`untouched`); then an iteration's finished job, off the page's list already;
   * then, for another run, one the person never spoke in, so a task due every minute takes no
   * conversation's place (`runToSpare`); then any, but not for a run nobody is told of.
   *
   * Not announced here: the caller is about to create a topic and announce the list once, and two
   * lists a millisecond apart would only redraw the switcher twice.
   */
  private makeRoom(by: { scheduled?: boolean; quiet?: boolean } = {}): void {
    // What is under a topic that goes would stand at the top of the list on its own.
    const parents = new Set(this.topics.list().map((t) => t.parent));
    const oldest = (fits: (t: Topic) => boolean): Topic | undefined => this.topics.evictable((t) => !fits(t) || this.inUse(t.id));
    const leaf = (fits: (t: Topic) => boolean): Topic | undefined => oldest((t) => !parents.has(t.id) && fits(t));
    const victim =
      leaf((t) => this.untouched(t)) ??
      (by.scheduled ? this.runToSpare(leaf, by.quiet === true) : undefined) ??
      (by.quiet ? undefined : oldest(() => true));
    if (!victim && by.quiet) throw new TopicsFullError(`the list has its ${this.topics.maxTopics} topics, and no older run in it may make way for this one`);
    if (!victim) {
      // No `[webui]` prefix, unlike the store's own refusal: this sentence is shown to the operator
      // as it is (server.ts → the page's alert), and the server's log line adds the prefix.
      throw new Error(
        `every one of the ${this.topics.maxTopics} topics is starred or in use; unstar or delete one before opening another`
      );
    }
    this.giveUp(victim);
    // The one record of which topic went, and what it was called. The daemon's binding for it
    // stays in conversations.json (as it does for a ×), so this line is how its session id can
    // still be found by hand.
    console.log(
      `[webui] topic limit (${this.topics.maxTopics}) reached: evicted ${victim.id} "${victim.title}", last active ${new Date(victim.lastAt).toISOString()}`
    );
  }

  /** Keep at most `keep` of one task's untouched runs, the newest. Their record and logs are the task's own. */
  private trimQuiet(task: string, keep: number): void {
    const spare = this.topics.list().filter((t) => t.task === task && this.untouched(t) && !this.inUse(t.id));
    // Of two opened in one millisecond `list` has the older first.
    const runs = spare.reverse().sort((a, b) => b.lastAt - a.lastAt);
    for (const t of runs.slice(keep)) this.giveUp(t);
  }

  /** Take a topic off the list to make room, unannounced (`makeRoom`). */
  private giveUp(topic: Topic): void {
    const quiet = topic.quiet === true;
    if (quiet) this.dropFilesOf(topic.id);
    this.disposeRoom(topic.id);
    this.forgetKept(topic.id);
    this.forgetTurnChanges(topic.id);
    this.topics.delete(topic.id);
    if (!quiet) return;
    try {
      this.quietGone?.(this.conversation(topic.id));
    } catch (e) {
      console.warn(`[webui] could not forget the conversation of topic ${topic.id}:`, e instanceof Error ? e.message : e);
    }
  }

  /** A run nobody was told of, opened, starred or has in a page's stream (which is more than what is on screen: `retireTopic`). */
  private untouched(t: Topic): boolean {
    return t.quiet === true && !t.starred && t.seenAt === undefined && !this.followed(t.id);
  }

  private followed(id: string): boolean {
    for (const client of this.clients) if (client.topics.has(id)) return true;
    return false;
  }

  /**
   * A run nobody spoke in, to make way for another: one that was read and did not fail, and nothing else
   * for a run nobody is told of. One the person is told of has to be had, so it may take one that waits for
   * nobody, and at the last one that does, before it takes a conversation.
   */
  private runToSpare(oldest: (fits: (t: Topic) => boolean) => Topic | undefined, quiet: boolean): Topic | undefined {
    const silent = (t: Topic): boolean => t.scheduled === true && t.spoken === false && !this.followed(t.id);
    const waits = (t: Topic): boolean => t.proposal !== undefined || (t.outcome !== undefined && t.outcome.at > (t.seenAt ?? 0));
    const done = oldest((t) => silent(t) && !waits(t) && t.outcome?.kind !== 'failed' && (t.seenAt ?? 0) >= t.lastAt);
    return done ?? (quiet ? undefined : (oldest((t) => silent(t) && !waits(t)) ?? oldest(silent)));
  }

  /**
   * Whether a topic is busy enough that evicting it would cost something it is in the middle of.
   *
   * Each condition is something an eviction would break, not just orphan: a turn would keep
   * writing into a topic nobody can open, a question would be left unanswerable, a resident agent
   * would be cut off from the context it is holding in memory, an attached terminal window would
   * vanish under the person typing in it, and a scheduled task would fail every run from then on
   * — its target is an address, and nothing renames that address when the topic goes.
   */
  private inUse(topicId: string): boolean {
    const room = this.rooms.get(topicId);
    return (
      Boolean(room?.typing) ||
      Boolean(room?.awaiting.size) ||
      this.liveOf(topicId) ||
      Boolean(this.terminal?.has(topicId)) ||
      this.scheduledOf(topicId) ||
      this.isManagedPinnedOrPrimary(topicId) ||
      // Its agent's background work would go on with nowhere to report.
      liveTasksOf(room) > 0
    );
  }

  /**
   * Star or unstar a topic and announce it. False when there is no such topic.
   *
   * A star keeps a topic from being evicted or swept, and that is all it does now: its transcript is
   * kept on disk either way (see `TranscriptStore`).
   */
  starTopic(id: string, on: boolean): boolean {
    if (!this.topics.star(id, on)) return false;
    this.announceTopics();
    this.notifyRoomListeners('topic', { action: 'starred', topicId: id, starred: on });
    return true;
  }

  /** Detach a sub-agent topic from its parent, notify delegation to drop pending state, and announce. */
  promoteTopic(id: string): boolean {
    if (!this.topics.promote(id)) return false;
    if (this.topicPromote) {
      try {
        this.topicPromote(this.conversation(id));
      } catch (e) {
        console.warn(`[webui] could not notify delegation of promoted topic ${id}:`, e instanceof Error ? e.message : e);
      }
    }
    this.announceTopics();
    this.notifyRoomListeners('topic', { action: 'promoted', topicId: id });
    return true;
  }

  /** Nest an existing topic under `parentId` and announce the updated tree. */
  reparentTopic(id: string, parentId: string): boolean {
    if (!this.topics.reparent(id, parentId)) return false;
    this.announceTopics();
    return true;
  }

  /** Name a topic — what `renameThread` lands on, i.e. what the harness decided it is about. */
  renameTopic(id: string, title: string): boolean {
    if (!this.topics.rename(id, title)) return false;
    this.announceTopics();
    this.notifyRoomListeners('topic', { action: 'renamed', topicId: id, title });
    return true;
  }

  /** Delete a topic, disposing its room state and announcing the new list. */
  deleteTopic(id: string): boolean {
    this.disposeRoom(id);
    // A star defers to the ×, kept transcript and all.
    this.forgetKept(id);
    this.forgetTurnChanges(id);
    if (!this.topics.delete(id)) return false;
    this.announceTopics();
    this.notifyRoomListeners('topic', { action: 'deleted', topicId: id });
    return true;
  }

  /**
   * Take a topic off the list that the daemon is done with (TopicTree.retireThread). Not while it is
   * starred, nor while a page carries it in its stream or has a terminal in it. A page carries more
   * than what is on screen, so this can be late, by as long as a page follows a topic it does not
   * show (client `stream-set.ts`), but it never takes one away from whoever reads it.
   */
  retireTopic(id: string): boolean {
    if (this.topics.get(id)?.starred || this.terminal?.has(id) || this.followed(id)) return false;
    return this.deleteTopic(id);
  }

  /**
   * Forget every topic that is not starred and open a fresh one, announcing once rather than once
   * per topic. An iteration's topics stay, but for those of its finished jobs: its page deletes them,
   * with the rest of it.
   *
   * The sweep for a sidebar grown long: before every topic kept its transcript, every topic older
   * than this process opened onto nothing (see `syncEvent`'s `stale`), and some from before that
   * still do. Deliberately the same reach as `deleteTopic` repeated — the rooms and kept transcripts
   * go, the daemon's conversation bindings for those ids do not. It clears the list; it does not end
   * the agent sessions behind it.
   *
   * Returns the replacement topic, which is always a NEW one even when starred topics survive:
   * the page lands in it, and landing in a starred topic would read as though the sweep had not
   * happened. The exception is a list that is all stars, where there is no room to open one.
   */
  clearTopics(): Topic {
    const held = (id: string): boolean => this.isManagedPinnedOrPrimary(id);
    // The rooms as well as the list: a room is made on demand, so one can outlive its topic's row.
    for (const id of new Set([...this.rooms.keys(), ...this.summaries.keys(), ...this.topics.list().map((t) => t.id)])) {
      const kept = this.topics.get(id);
      if (kept && (kept.starred || held(id))) continue;
      this.disposeRoom(id);
      this.forgetKept(id);
      this.forgetTurnChanges(id);
    }
    this.topics.clear(held);
    const fresh = this.topics.full() ? this.topics.current() : this.topics.create();
    this.announceTopics();
    this.notifyRoomListeners('topic', { action: 'cleared', topicId: fresh.id, topic: fresh });
    return fresh;
  }

  /** Drop one topic's live state, stopping its hold timer so nothing fires into a dead room. */
  private disposeRoom(id: string): void {
    const room = this.rooms.get(id);
    if (room) {
      if (room.timer) clearTimeout(room.timer);
      this.rooms.delete(id);
    }
    this.summaries.delete(id);
    this.unloaded.delete(id);
    this.damagedTranscripts.delete(id);
    this.writeFailed.delete(id);
    this.dirCache.delete(id);
    this.launchCwdChosen.delete(id);
    for (const known of [this.lastStage, this.notified]) known.delete(id);
  }

  // ── What needs the operator ─────────────────────────────────────────────────────────────────

  /** The topic that opened this one (Topic.parent), if it is still here. */
  parentOf(topicId: string): string | undefined {
    const parent = this.topics.get(topicId)?.parent;
    return parent !== undefined && this.topics.has(parent) ? parent : undefined;
  }

  /** The topics this one opened (TopicTree.childrenOf). */
  childrenOf(topicId: string): string[] {
    return this.topics.children(topicId).map((t) => t.id);
  }

  /** How much of a finished reply's end this page reads (TopicPresence.endingChars): none without words to look for. */
  endingChars(): number {
    return this.decideWords.length > 0 ? DECIDE_CHARS : 0;
  }

  /** The words changed (`/reload`): every row's buttons follow, and with none left no topic is `decide`. */
  setDecideWords(words: readonly string[]): void {
    const next = [...new Set(words)];
    if (JSON.stringify(next) === JSON.stringify(this.decideWords)) return;
    this.decideWords = next;
    this.announceTopics();
  }

  /** How a topic's last turn ended (TopicPresence.setActivity), and the end of its reply when asked for. */
  setActivity(topicId: string, activity: TopicActivity | undefined, ending?: string): void {
    const proposal = ending !== undefined && activity?.outcome?.kind === 'done' ? decisionAsked(ending, this.decideWords) : undefined;
    if (!this.topics.setActivity(topicId, activity?.outcome, activity?.retry, proposal)) return;
    this.announceTopics();
    this.notifyRoomListeners('turn', { topicId, phase: 'activity', activity });
  }

  /**
   * The operator is looking at a topic now (`api/seen`). Stamped with THIS clock, not the page's:
   * it is compared against when a turn ended, which is this clock's too, and a phone's idea of the
   * time is nothing to compare a server's with.
   */
  markSeen(topicId: string): boolean {
    if (!this.topics.markSeen(topicId, Date.now())) return false;
    const room = this.rooms.get(topicId);
    if (room) room.lastUsedAt = Date.now();
    this.announceTopics();
    return true;
  }

  /** "Not now" on a proposal: nothing is said to the agent, the topic just stops waiting (`api/seen` with `notNow`). */
  putAside(topicId: string, outcomeAt: number): boolean {
    if (!this.topics.dropProposal(topicId, outcomeAt)) return false;
    this.topics.markSeen(topicId, Date.now());
    this.announceTopics();
    return true;
  }

  /** When the operator last looked at a topic (TopicPresence.seenAt). */
  seenAt(topicId: string): number | undefined {
    return this.topics.get(topicId)?.seenAt;
  }

  /**
   * Accept a way to send a push notification. Without one the page is still told everything (the
   * Needs-you list); nothing reaches a device whose page is not open.
   */
  useNotifier(notify: (notice: TopicNotice) => void): void {
    this.notifier = notify;
  }

  /**
   * Notice topics that have just started needing the operator, and notify for each that still does
   * after NOTIFY_GRACE_MS (operatorStage: a sub-agent's topic only for a question of its own — the
   * rest of what it does is its parent agent's to read).
   */
  private watchStages(topics: Topic[]): void {
    for (const t of topics) {
      const stage = operatorStage(t);
      const was = this.lastStage.get(t.id);
      this.lastStage.set(t.id, stage);
      if (stage === was || !needsPerson(stage)) continue;
      if (!this.notifier || this.notifyTimers.has(t.id)) continue;
      const timer = setTimeout(() => {
        this.notifyTimers.delete(t.id);
        const list = this.topicList();
        const now = list.find((x) => x.id === t.id);
        if (!now || !worthNotifying(now, list)) return;
        const end = `${now.stage} ${now.outcome?.at} ${now.msgCount}`;
        if (now.stage !== 'answer' && this.notified.get(now.id) === end) return;
        this.notified.set(now.id, end);
        try {
          this.notifier?.({ topic: now.id, ...noticeOf(now, this.pendingAsk(this.rooms.get(now.id)), this.locale) });
        } catch (e) {
          console.warn('[webui] could not send a notification:', e instanceof Error ? e.message : e);
        }
      }, NOTIFY_GRACE_MS);
      timer.unref?.();
      this.notifyTimers.set(t.id, timer);
    }
  }

  /** The latest question a topic is waiting on: a permission request says its command, not its sentence. */
  private awaitingRecords(room: Room | undefined): Stored[] {
    if (!room || room.awaiting.size === 0) return [];
    const out: Stored[] = [];
    for (const id of room.awaiting) {
      const rec = room.stored.get(id);
      if (!rec || isControlMenu(rec.msg)) continue;
      out.push(rec);
    }
    out.sort((a, b) => a.seq - b.seq);
    return out;
  }

  private askSummaryLine(rec: Stored): string {
    const pcard = rec.msg.pluginCard;
    if (pcard) return oneLine(resolveLocalizedText(pcard.title, this.locale));
    const ask = rec.msg.ask;
    if (ask?.variant === 'permission') return oneLine(ask.prompt);
    // A relayed message's prompt is for another topic, not a question to the person: what is asked is in the text.
    const asksItself = ask !== undefined && ask.variant !== 'relay';
    return replyLine(asksItself ? ask.prompt : rec.text, NOTICE_CHARS) ?? '';
  }

  private pendingAsks(room: Room | undefined): WebPendingAsk[] {
    return this.awaitingRecords(room).map((rec) => ({ id: rec.msg.id, line: this.askSummaryLine(rec) }));
  }

  private pendingAsk(room: Room | undefined): PendingAsk | undefined {
    const rec = this.awaitingRecords(room).at(-1);
    if (!rec) return undefined;
    const pcard = rec.msg.pluginCard;
    if (pcard) {
      const choices = (pcard.actions ?? []).map((a) => resolveLocalizedText(a.label, this.locale)).join(' / ');
      const wants = pcard.form?.fields
        ? new Intl.ListFormat(this.locale).format(pcard.form.fields.map((f) => f.label))
        : choices;
      return {
        permission: false,
        form: pcard.form !== undefined,
        text: oneLine(resolveLocalizedText(pcard.title, this.locale)),
        wants,
      };
    }
    const ask = rec.msg.ask;
    const choices = (ask?.options ?? rec.msg.buttons ?? []).map((o) => o.label).join(' / ');
    // A form's buttons only send it or call it off: what it asks for is its fields.
    const wants = ask?.fields ? new Intl.ListFormat(this.locale).format(ask.fields.map((f) => f.label)) : choices;
    return {
      permission: ask?.variant === 'permission',
      form: ask?.fields !== undefined,
      text: this.askSummaryLine(rec),
      wants,
    };
  }

  /** A topic's stage, and what its row says about it. */
  private standing(t: Topic, room: Room | undefined, asking: boolean, bg: number): Standing {
    const stage = topicStage({
      running: Boolean(room?.typing),
      asking,
      monitoring: bg > 0,
      // A sub-agent's proposal is its parent agent's to answer (daemon/delegation.ts).
      decide: t.proposal !== undefined && t.parent === undefined && this.decideWords.length > 0,
      activity: { ...(t.outcome ? { outcome: t.outcome } : {}), ...(t.retry ? { retry: t.retry } : {}) },
      ...(t.seenAt !== undefined ? { seenAt: t.seenAt } : {}),
    });
    const ask = stage === 'answer' ? this.pendingAsk(room) : undefined;
    const said = stage === 'answer' ? ask?.text : ((stage === 'decide' ? t.proposal?.line : undefined) ?? t.outcome?.line);
    return {
      stage,
      ...(said ? { line: failureLine(said) } : {}),
      ...(ask?.permission ? { asks: 'permission' as const } : {}),
      ...(stage === 'decide' ? { decide: this.decideWords } : {}),
    };
  }

  /**
   * Accept the daemon's way of asking where a topic's conversation is working.
   *
   * Pull, not push — see `WorkbenchHost.useWorkdirLookup` for why the daemon does not simply
   * tell us. Everything cached under a previous lookup is dropped, since the new one is by
   * definition a different daemon's answer.
   */
  useWorkdirLookup(lookup: (ref: ConversationRef) => ConversationWorkdir | undefined): void {
    this.workdir = lookup;
    this.dirCache.clear();
  }

  /** Drop the memoised workdir/agent for `topicId` and push the fresh row to clients. */
  refreshWorkdir(topicId: string): void {
    if (!this.topics.has(topicId)) return;
    this.dirCache.delete(topicId);
    this.announceTopics();
  }

  /**
   * Accept the daemon's way of asking whether a topic's agent child is still resident, and start
   * the poll that watches it (see LIVENESS_POLL_MS for why this one is polled and the rest is not).
   *
   * Unreferenced: a sidebar dot going grey is never a reason for the process to stay up.
   */
  useLivenessLookup(lookup: (ref: ConversationRef) => boolean): void {
    this.liveness = lookup;
    // The list reads differently with a lookup than without one, so it is sent as it now is: that
    // is also the poll's baseline, so installing a lookup is not later mistaken for a change, and a
    // client already attached is not left holding rows from before it (what reaches a client is
    // the difference from what it holds, see `sendTopics`).
    const topics = this.topicList();
    this.sendTopics(topics, flagsOf(topics));
    if (this.liveTimer) return;
    this.liveTimer = setInterval(() => this.sweepLiveness(), LIVENESS_POLL_MS);
    this.liveTimer.unref?.();
  }

  /** Redraw the switcher if — and only if — a topic's flags changed since the last one sent. */
  private sweepLiveness(): void {
    if (this.clients.size === 0) return;
    const topics = this.topicList();
    const flags = flagsOf(topics);
    if (flags === this.lastFlags) return;
    this.sendTopics(topics, flags);
  }

  /**
   * Accept the daemon's way of asking whether a scheduled task posts into a topic, which is what
   * keeps that topic from being evicted (see `inUse`).
   *
   * Not drawn anywhere and not polled, unlike its two siblings: it is read only at the moment a
   * full store has to choose a topic to give up, which is the one moment the answer matters.
   */
  useScheduleLookup(lookup: (ref: ConversationRef) => boolean): void {
    this.scheduled = lookup;
  }

  /** `WorkbenchHost.useQuietGone`. */
  useQuietGone(gone: (ref: ConversationRef) => void): void {
    this.quietGone = gone;
  }

  /**
   * Accept the daemon's scheduled tasks and the four operations on them, which the page draws in
   * a panel of its own rather than in the topic list.
   *
   * A facade rather than a copy: the list is read on every request and every operation goes
   * through `ScheduleService.op`, so a change made in the panel is the same change the agent's
   * `schedule` commands and `/setting schedule` make, with the same state checks.
   */
  useSchedulePanel(panel: SchedulePanel): void {
    this.schedulePanel = panel;
  }

  /** Accept the daemon's gateway plugins panel (status, logs, and settings only). */
  useGatewayPlugins(panel: GatewayPluginsPanel): void {
    this.gatewayPluginsPanel = panel;
  }

  gatewayPlugins(): GatewayPluginsPanel | null {
    return this.gatewayPluginsPanel;
  }

  useGatewayPluginViews(panel: GatewayPluginViewsPanel): void {
    this.unsubscribeGatewayPluginViewEvents?.();
    this.gatewayPluginViewsPanel = panel;
    this.unsubscribeGatewayPluginViewEvents = panel.subscribeEvents((ev) => {
      this.emitGatewayPluginViewEvent(ev);
    });
  }

  gatewayPluginViews(): GatewayPluginViewsPanel | null {
    return this.gatewayPluginViewsPanel;
  }

  useGatewayPluginEntries(panel: GatewayPluginEntriesPanel): void {
    this.gatewayPluginEntriesPanel = panel;
  }

  gatewayPluginEntries(): GatewayPluginEntriesPanel | null {
    return this.gatewayPluginEntriesPanel;
  }

  gatewayPluginEntriesChanged(): void {
    if (this.clients.size === 0) return;
    const ev: WebEvent = { t: 'gateway-plugin-entries-changed' };
    const data = JSON.stringify(ev);
    for (const client of this.clients) this.deliver(client, ev, undefined, data);
  }

  resolveTopicIdForConversation(conversation: string): string | undefined {
    const prefix = conversationKey('per_thread', this.conversation(''));
    if (!conversation.startsWith(prefix)) return undefined;
    const topicId = conversation.slice(prefix.length);
    return topicId && this.topics.has(topicId) ? topicId : undefined;
  }

  conversationKeyForTopic(topicId: string): string {
    return conversationKey('per_thread', this.conversation(topicId));
  }

  /** Default topic for a fresh client with no `?t=` parameter: avoids landing on a collapsed work session. */
  defaultTopicId(): string {
    const current = this.topics.current().id;
    const list = this.topicList();
    const cur = list.find((t) => t.id === current);
    if (!cur || cur.managed?.visibility !== 'collapsed') return current;
    return list.find((t) => t.managed?.visibility !== 'collapsed')?.id ?? current;
  }

  useManagedTopicControl(
    control: (ref: ConversationRef, action: ManagedTopicControlActionName) => ManagedTopicControlResult
  ): void {
    this.managedControl = control;
  }

  useManagedTopicReveal(reveal: (ref: ConversationRef) => ManagedTopicVisibilityResult): void {
    this.managedReveal = reveal;
  }

  managedTopicsChanged(): void {
    if (this.clients.size > 0) this.announceTopics();
  }

  controlManagedTopic(topicId: string, action: ManagedTopicControlActionName): ManagedTopicControlResult {
    if (!this.managedControl) {
      return { ok: false, status: 503, error: 'Managed topic control is not available.' };
    }
    const result = this.managedControl(this.conversation(topicId), action);
    if (result.ok && this.clients.size > 0) this.announceTopics();
    return result;
  }

  revealManagedTopic(topicId: string): ManagedTopicVisibilityResult {
    if (!this.managedReveal) {
      return { ok: false, status: 503, error: 'Managed topic visibility is not available.' };
    }
    const result = this.managedReveal(this.conversation(topicId));
    if (result.ok && result.changed && this.clients.size > 0) this.announceTopics();
    return result;
  }

  currentLocale(): Locale {
    return this.locale;
  }

  /** Notify all open SSE clients that gateway plugin state or settings changed. */
  gatewayPluginsChanged(): void {
    if (this.clients.size === 0) return;
    const ev: WebEvent = { t: 'gateway-plugins-changed' };
    const data = JSON.stringify(ev);
    for (const client of this.clients) this.deliver(client, ev, undefined, data);
    if (this.managedLookup) this.announceTopics();
  }

  /** Accept the daemon's lookup for plugin-managed topic metadata (B04). */
  useManagedTopicLookup(lookup: (ref: ConversationRef) => ManagedTopicMeta | undefined): void {
    this.managedLookup = lookup;
    if (this.clients.size > 0) this.announceTopics();
  }

  private managedOf(topicId: string): ManagedTopicMeta | undefined {
    if (!this.managedLookup) return undefined;
    try {
      return this.managedLookup(this.conversation(topicId));
    } catch (e) {
      console.warn('[webui] could not resolve managed topic metadata:', e instanceof Error ? e.message : e);
      return undefined;
    }
  }

  private isManagedPinnedOrPrimary(topicId: string): boolean {
    const managed = this.managedOf(topicId);
    return Boolean(managed && (managed.pinned || managed.role === 'primary'));
  }

  /** Push a targeted gateway plugin view event (`ui.emit`) only to the owning login session. */
  private emitGatewayPluginViewEvent(ev: GatewayPluginViewEvent): void {
    if (this.clients.size === 0) return;
    const webEv: WebEvent = {
      t: 'gateway-plugin-view-event',
      instance: ev.instance,
      plugin: ev.plugin,
      view: ev.view,
      event: ev.event,
      ...(ev.data !== undefined ? { data: ev.data } : {}),
    };
    const data = JSON.stringify(webEv);
    for (const client of this.clients) {
      if (client.sessionKey && client.sessionKey === ev.sessionKey) {
        this.deliver(client, webEv, undefined, data);
      }
    }
  }

  /**
   * Accept the daemon's model switch: what a topic's conversation can switch to, and the switch,
   * which is `/model`'s (ConversationRegistry.modelPickerForRef / chooseModelForRef).
   */
  useModelPicker(picker: ModelPicker): void {
    this.modelPicker = picker;
  }

  /** What a topic can switch its model to, or why not. */
  async models(topic: string): Promise<ModelPickerList | { ok: false; reason: 'off'; text: string }> {
    if (!this.modelPicker) return { ok: false, reason: 'off', text: 'This daemon offers no model switch.' };
    if (!this.topics.has(topic)) return { ok: false, reason: 'off', text: 'No such topic.' };
    return this.modelPicker.list(this.conversation(topic));
  }

  /** What an agent can be given as a model, for the task page, which names an agent rather than a topic. */
  async modelsForAgent(agent: string): Promise<ModelPickerList | { ok: false; reason: 'off'; text: string }> {
    if (!this.modelPicker) return { ok: false, reason: 'off', text: 'This daemon offers no model switch.' };
    return this.modelPicker.listForAgent(agent);
  }

  /** Switch a topic's model, as `/model <id>` would. */
  async chooseModel(topic: string, value: string): Promise<ModelPickerResult> {
    if (!this.modelPicker) return { ok: false, text: 'This daemon offers no model switch.' };
    if (!this.topics.has(topic)) return { ok: false, text: 'No such topic.' };
    return this.modelPicker.choose(this.conversation(topic), value);
  }

  /** Accept the daemon's switch for the agent's own settings (ConversationRegistry.optionsForRef …). */
  useOptionPicker(picker: SessionOptionPicker): void {
    this.optionPicker = picker;
  }

  useTopicSetup(
    setup: (ref: ConversationRef, opts: { agent?: string; cwd?: string; dryRun?: boolean }) => TopicSetupResult
  ): void {
    this.topicSetup = setup;
  }

  validateTopicSetup(opts: { agent?: string; cwd?: string }): TopicSetupResult {
    if (!this.topicSetup) return { ok: false, error: 'This daemon does not support topic setup.' };
    return this.topicSetup(this.conversation(UNOPENED_TOPIC), { ...opts, dryRun: true });
  }

  /**
   * What a new topic offers, for the page to keep and draw every new topic from: the agents, and
   * each agent's starting folder. Listed at most once per `LAUNCH_TTL_MS` however many pages ask,
   * unless `refresh` (the launcher's refresh button). Nothing lists it unless a page asks.
   */
  async launchSnapshot(refresh = false): Promise<LaunchSnapshot> {
    const held = this.launchHeld;
    if (refresh || !held || Date.now() - held.at >= LAUNCH_TTL_MS) {
      this.launchListing ??= this.listLaunch().finally(() => {
        this.launchListing = null;
      });
      await this.launchListing;
    }
    const now = this.launchHeld;
    if (!now) return { roots: [], age: 0 };
    return { ...(now.agents ? { agents: now.agents } : {}), roots: [...now.roots.values()], age: Date.now() - now.at };
  }

  private async listLaunch(): Promise<void> {
    const agents = this.catalogFor(UNOPENED_TOPIC);
    const roots = new Map<string, WorkdirScreen>();
    const browse = this.workdirBrowser;
    if (agents && browse) {
      const ref = this.conversation(UNOPENED_TOPIC);
      const ids = agents.groups.flatMap((g) => g.agents.map((a) => a.id));
      const listed = await Promise.all(ids.map((agent) => listRoot(browse, ref, agent)));
      const before = this.launchHeld?.roots;
      ids.forEach((agent, i) => {
        // A host that did not answer this time keeps the folders it listed last.
        const screen = listed[i] ?? before?.get(agent);
        if (screen) roots.set(agent, screen);
      });
    }
    this.launchHeld = { at: Date.now(), ...(agents ? { agents } : {}), roots };
  }

  /** The configured agents changed: every page is told the list a new topic offers now. */
  agentsChanged(): void {
    const agents = this.catalogFor(UNOPENED_TOPIC);
    if (this.launchHeld) {
      const { at, roots } = this.launchHeld;
      const known = new Set(agents?.groups.flatMap((g) => g.agents.map((a) => a.id)) ?? []);
      for (const id of [...roots.keys()]) if (!known.has(id)) roots.delete(id);
      this.launchHeld = { at, roots, ...(agents ? { agents } : {}) };
    }
    const ev: WebEvent = { t: 'launch', ...(agents ? { agents } : {}) };
    const data = JSON.stringify(ev);
    for (const client of this.clients) this.deliver(client, ev, undefined, data);
  }

  setupTopic(topic: string, opts: { agent?: string; cwd?: string }): TopicSetupResult {
    if (!this.topicSetup) return { ok: false, error: 'This daemon does not support topic setup.' };
    if (!this.topics.has(topic)) return { ok: false, error: 'No such topic.' };
    const res = this.topicSetup(this.conversation(topic), opts);
    if (res.ok) {
      if (opts.cwd !== undefined) this.launchCwdChosen.add(topic);
      else if (opts.agent !== undefined) this.launchCwdChosen.delete(topic);
      this.refreshWorkdir(topic);
    }
    return res;
  }

  useWorkdirBrowser(
    browse: (
      ref: ConversationRef,
      opts?: { agent?: string; dir?: string; atRoot?: boolean; cachedOnly?: boolean; refresh?: boolean }
    ) => Promise<WorkdirBrowseResult>
  ): void {
    this.workdirBrowser = browse;
  }

  /** `topic` '' is a new topic the page has not opened yet: the folders of `opts.agent`, as one would start. */
  async browseWorkdir(
    topic: string,
    opts?: { agent?: string; dir?: string; atRoot?: boolean; cachedOnly?: boolean; refresh?: boolean }
  ): Promise<WorkdirBrowseResult> {
    if (!this.workdirBrowser) return { ok: false, error: 'This daemon does not support directory browsing.' };
    const ref = this.launchRef(topic);
    if (!ref) return { ok: false, error: 'No such topic.' };
    return this.workdirBrowser(ref, opts);
  }

  private launchRef(topic: string): ConversationRef | undefined {
    if (!topic) return this.conversation(UNOPENED_TOPIC);
    return this.topics.has(topic) ? this.conversation(topic) : undefined;
  }

  useWorkdirCreator(
    create: (
      ref: ConversationRef,
      opts: { agent?: string; dir: string; name: string }
    ) => Promise<WorkdirCreateResult>
  ): void {
    this.workdirCreator = create;
  }

  async createWorkdir(
    topic: string,
    opts: { agent?: string; dir: string; name: string }
  ): Promise<WorkdirCreateResult> {
    if (!this.workdirCreator) return { ok: false, error: 'This daemon does not support creating directories.' };
    const ref = this.launchRef(topic);
    if (!ref) return { ok: false, error: 'No such topic.' };
    return this.workdirCreator(ref, opts);
  }

  /**
   * Launcher payload for a newly created empty topic: the agent catalog plus the default agent's
   * directory screen when already local or cached (never blocks on a cold remote host scan).
   */
  async launchData(topicId: string): Promise<{ agents?: AgentCatalog; workdir?: WorkdirScreen }> {
    const agents = this.catalogFor(topicId);
    if (!agents) return {};
    if (!this.workdirBrowser) return { agents };
    try {
      const res = await this.workdirBrowser(this.conversation(topicId), { agent: agents.current, cachedOnly: true });
      return res.ok ? { agents, workdir: res.screen } : { agents };
    } catch {
      return { agents };
    }
  }

  /**
   * Which of the agent's own settings to draw for a topic that has no status yet, without starting
   * its agent. Empty, never an error: a status line that has nothing extra to show shows nothing.
   */
  async optionStatus(topic: string, agent?: string): Promise<SessionOptionPeek | { options: StatusOption[] }> {
    if (!this.optionPicker) return { options: [] };
    if (!topic) return agent ? this.optionPicker.peek(this.conversation(UNOPENED_TOPIC), agent) : { options: [] };
    if (!this.topics.has(topic)) return { options: [] };
    return this.optionPicker.peek(this.conversation(topic));
  }

  /** A topic's settings with their choices, or why not. Starts a cold agent, as the model list does. */
  async options(topic: string): Promise<SessionOptionList | { ok: false; reason: 'off'; text: string }> {
    if (!this.optionPicker) return { ok: false, reason: 'off', text: 'This daemon offers no setting switch.' };
    if (!this.topics.has(topic)) return { ok: false, reason: 'off', text: 'No such topic.' };
    return this.optionPicker.list(this.conversation(topic));
  }

  /** Set one of a topic's settings. A refusal is the agent's own sentence. */
  async chooseOption(topic: string, id: string, value: string): Promise<SessionOptionResult> {
    if (!this.optionPicker) return { ok: false, text: 'This daemon offers no setting switch.' };
    if (!this.topics.has(topic)) return { ok: false, text: 'No such topic.' };
    return this.optionPicker.choose(this.conversation(topic), id, value);
  }

  /**
   * Accept the daemon's turn changes: one turn's changed files, and one of them read whole.
   * The records themselves are written by the turn (daemon/turn-changes.ts), not here — this is
   * the read side the page's window calls.
   */
  useTurnChanges(panel: TurnChangesPanel): void {
    this.turnChangesPanel = panel;
  }

  useVoiceTranscriber(transcriber: VoiceTranscriber): void {
    this.voiceTranscriber = transcriber;
  }

  hasVoiceTranscriber(): boolean {
    return this.voiceTranscriber?.enabled() ?? false;
  }

  async transcribeVoice(bytes: Uint8Array, mime?: string): Promise<VoiceTranscribeResult> {
    if (!this.voiceTranscriber?.enabled()) {
      return { ok: false, reason: 'voice transcription is not configured' };
    }
    return this.voiceTranscriber.transcribe(bytes, mime);
  }

  /** One turn's changed files, for the window the change entry opens. */
  async turnChangesStatus(
    topic: string,
    turn: number,
    root?: number,
    source?: string,
  ): Promise<TurnChangeStatusResult> {
    if (!this.turnChangesPanel) return { ok: false, reason: 'error', text: 'This daemon records no turn changes.' };
    if (!this.topics.has(topic)) return { ok: false, reason: 'error', text: 'No such topic.' };
    const target = this.resolveTurnChangeTarget(topic, source);
    if (!target) return { ok: false, reason: 'error', text: 'No such topic.' };
    return this.turnChangesPanel.status(this.conversation(target), turn, root);
  }

  /** One changed file of one turn: both sides and its unified diff. */
  async turnChangesFile(
    topic: string,
    turn: number,
    rel: string,
    root?: number,
    source?: string,
  ): Promise<TurnChangeFileResult> {
    if (!this.turnChangesPanel) return { ok: false, text: 'This daemon records no turn changes.' };
    if (!this.topics.has(topic)) return { ok: false, text: 'No such topic.' };
    const target = this.resolveTurnChangeTarget(topic, source);
    if (!target) return { ok: false, text: 'No such topic.' };
    return this.turnChangesPanel.file(this.conversation(target), turn, rel, root);
  }

  /** Recent turns' stored change summaries for one topic (no git). */
  async turnChangesList(
    topic: string,
    opts?: { skip?: number; limit?: number; own?: boolean },
  ): Promise<TurnChangeListResult> {
    if (!this.turnChangesPanel?.list) return { ok: false, text: 'This daemon records no turn changes.' };
    if (!this.topics.has(topic)) return { ok: false, text: 'No such topic.' };
    const ownRes = await this.turnChangesPanel.list(this.conversation(topic));
    if (!ownRes.ok) return ownRes;
    const skip = Math.max(0, opts?.skip ?? 0);
    const limit = Math.max(1, opts?.limit ?? DEFAULT_TURN_CHANGES_LIMIT);
    const descendants = opts?.own ? new Map() : this.descendantsOf(topic);
    if (descendants.size === 0 && skip === 0 && ownRes.turns.length <= limit) return ownRes;
    const merged = await this.mergeDescendantTurns(ownRes.turns, descendants);
    const paged = sortAndPaginateTurns(merged, skip, limit);
    return { ok: true, turns: paged.turns, ...(paged.more ? { more: true } : {}) };
  }

  private async mergeDescendantTurns(
    ownTurns: readonly TurnChangeTurnSummary[],
    descendants: ReadonlyMap<string, { id: string; title: string; openable: boolean }>,
  ): Promise<TurnChangeTurnSummary[]> {
    const merged: TurnChangeTurnSummary[] = [...ownTurns];
    const listFn = this.turnChangesPanel?.list;
    if (!listFn) return merged;
    for (const desc of descendants.values()) {
      const childRes = await listFn(this.conversation(desc.id));
      if (!childRes.ok) continue;
      for (const turn of childRes.turns) {
        merged.push({
          ...turn,
          topicId: desc.id,
          ...(desc.title ? { topicTitle: desc.title } : {}),
          topicOpenable: desc.openable,
        });
      }
    }
    return merged;
  }

  private descendantsOf(topic: string) {
    const stored = this.turnChangesPanel?.storedDescendants?.(this.conversation(topic)) ?? [];
    return collectDescendantTopics(
      topic,
      this.topics.list(),
      (id) => this.managedOf(id),
      stored,
    );
  }

  private resolveTurnChangeTarget(topic: string, source?: string): string | undefined {
    if (!source || source === topic) return topic;
    return this.descendantsOf(topic).has(source) ? source : undefined;
  }

  /**
   * Hang a finished turn's change summary off a message — `messageId` is the one that turn last
   * posted, captured by the daemon at turn end.
   *
   * An id rather than "the newest message in the topic": the end snapshot is taken off the turn,
   * so by the time it lands the topic may already hold the next turn's reply, and an entry under
   * that one would name a turn it does not belong to. An id the topic no longer has (the ring
   * rotated, a message removed) means no entry, which is the honest answer.
   *
   * The page draws one line under the message and opens the diff window from there, and because
   * the entry is part of the message the transcript store keeps, it is still there after a reload,
   * a reconnect and a restart.
   */
  attachTurnChanges(topicId: string, entry: TurnChangeEntry, messageId?: string): void {
    if (!messageId || !this.topics.has(topicId)) return;
    const room = this.ensureLoadedIfPresent(topicId);
    if (!room) return;
    const rec = room.stored.get(messageId);
    if (!rec || rec.msg.own || rec.msg.turnChanges) return;
    rec.msg = { ...rec.msg, turnChanges: entry };
    this.emitChange(topicId, rec);
    this.keep(topicId);
  }

  /** Tag the first own message of a rewindable turn with its turn number. */
  markRewindTurn(topicId: string, messageId: string, turn: number): void {
    if (!messageId || !this.topics.has(topicId)) return;
    const room = this.ensureLoaded(topicId);
    const rec = room.stored.get(messageId);
    if (!rec) {
      if (room.pendingDrafts.has(messageId)) room.pendingRewindTurns.set(messageId, turn);
      return;
    }
    if (!rec.msg.own || rec.msg.rewindTurn === turn) return;
    rec.msg = { ...rec.msg, rewindTurn: turn };
    this.emitChange(topicId, rec);
    this.keep(topicId);
  }

  /** Strip `rewindTurn` markers from all stored messages in a topic (after `/new` or `/cd`). */
  clearRewindTurns(topicId: string): void {
    if (!this.topics.has(topicId)) return;
    const room = this.ensureLoadedIfPresent(topicId);
    if (!room) return;
    room.pendingRewindTurns.clear();
    let changed = false;
    for (const rec of room.stored.values()) {
      if (rec.msg.rewindTurn === undefined) continue;
      const { rewindTurn: _drop, ...rest } = rec.msg;
      rec.msg = rest;
      this.emitChange(topicId, rec);
      changed = true;
    }
    if (changed) this.keep(topicId);
  }

  /** Remove messages from turn `turn`'s opening user message onward and emit a `rewound` SSE event. */
  rewindTopic(topicId: string, turn: number, text: string): boolean {
    if (!this.topics.has(topicId)) return false;
    const room = this.ensureLoaded(topicId);
    this.flush(room, topicId);
    const entries = [...room.stored.entries()];
    const idx = entries.findIndex(([, rec]) => rec.msg.rewindTurn === turn);
    if (idx < 0) return false;
    const first = entries[idx]![1];
    const fromKey = `${first.msg.g ?? this.startedAt}:${first.msg.id}`;
    const drop = new Set<string>();
    const cards: Stored[] = [];
    const summary = this.summaries.get(topicId);
    let dropMax = false;
    for (let i = idx; i < entries.length; i += 1) {
      const [id, rec] = entries[i]!;
      if (rec.msg.card !== undefined) {
        cards.push(rec);
        continue;
      }
      drop.add(id);
      room.stored.delete(id);
      room.awaiting.delete(id);
      if (summary && removeFromSummary(summary, rec)) dropMax = true;
    }
    if (summary && dropMax) recomputeMaxSeqId(summary, room.stored.values());
    room.queue = room.queue.filter((id) => !drop.has(id));
    this.keep(topicId);
    this.emit(topicId, { t: 'rewound', topic: topicId, fromKey, turn, text });
    // The page drops everything from there on.
    for (const rec of cards) this.emitChange(topicId, rec);
    this.announceAsks(topicId, room);
    this.announceTopics();
    return true;
  }

  /**
   * A topic is going: tell the daemon to forget its turn-change records, so their snapshots do not
   * outlive the only page that could ever have shown them. Best-effort — the topic is gone either
   * way, and a panel that has no such operation is a deployment without the feature.
   */
  private forgetTurnChanges(topicId: string): void {
    const panel = this.turnChangesPanel;
    if (!panel?.forget) return;
    try {
      panel.forget(this.conversation(topicId));
    } catch {
      // Nothing here is worth breaking a deletion over.
    }
  }

  /**
   * Accept the daemon's read-only view of the repository a topic's directory sits in. A facade
   * like the panels above: the git commands run on the machine the agent runs on, through
   * `ConversationRegistry.workspaceForRef`, so this side never assumes the daemon's own filesystem.
   */
  useGitPanel(panel: GitPanel): void {
    this.gitPanel = panel;
  }

  /** One comparison's change list, for the git window. */
  async gitStatus(topic: string, mode: GitMode, base?: string): Promise<GitStatusResult> {
    if (!this.gitPanel) return { ok: false, reason: 'error', text: 'This daemon offers no git window.' };
    if (!this.topics.has(topic)) return { ok: false, reason: 'error', text: 'No such topic.' };
    return this.gitPanel.status(this.conversation(topic), mode, base);
  }

  /** One changed file's two sides and patch, for the git window's diff. */
  async gitFile(topic: string, mode: GitMode, base: string | undefined, path: string): Promise<GitFileResult> {
    if (!this.gitPanel) return { ok: false, text: 'This daemon offers no git window.' };
    if (!this.topics.has(topic)) return { ok: false, text: 'No such topic.' };
    return this.gitPanel.file(this.conversation(topic), mode, base, path);
  }

  /** The branches a base may name, for the git window's picker. */
  async gitBranches(topic: string): Promise<GitBranchesResult> {
    if (!this.gitPanel) return { ok: false, text: 'This daemon offers no git window.' };
    if (!this.topics.has(topic)) return { ok: false, text: 'No such topic.' };
    return this.gitPanel.branches(this.conversation(topic));
  }

  /** One page of the repository's history, newest first. */
  async gitLog(topic: string, skip: number): Promise<GitLogResult> {
    if (!this.gitPanel) return { ok: false, reason: 'error', text: 'This daemon offers no git window.' };
    if (!this.topics.has(topic)) return { ok: false, reason: 'error', text: 'No such topic.' };
    return this.gitPanel.log(this.conversation(topic), skip);
  }

  /** One commit and the files it changed. */
  async gitCommit(topic: string, sha: string): Promise<GitCommitResult> {
    if (!this.gitPanel) return { ok: false, reason: 'error', text: 'This daemon offers no git window.' };
    if (!this.topics.has(topic)) return { ok: false, reason: 'error', text: 'No such topic.' };
    return this.gitPanel.commit(this.conversation(topic), sha);
  }

  /** One file of one commit, from its parent's version to the commit's. */
  async gitCommitFile(topic: string, sha: string, path: string): Promise<GitFileResult> {
    if (!this.gitPanel) return { ok: false, text: 'This daemon offers no git window.' };
    if (!this.topics.has(topic)) return { ok: false, text: 'No such topic.' };
    return this.gitPanel.commitFile(this.conversation(topic), sha, path);
  }

  /** Every task, for the panel. `enabled: false` when the daemon offered none (a test daemon). */
  schedules(): { enabled: boolean; tasks: SchedulePanelTask[]; archived?: { count: number; names: SchedulePanelTaskName[] } } {
    const panel = this.schedulePanel;
    if (!panel) return { enabled: false, tasks: [] };
    const tasks = panel.list();
    if (!panel.archive) return { enabled: true, tasks };
    // The archive grows for months; the page only needs the names its own topics' groups go by.
    const ids = new Set(this.topics.list().flatMap((t) => t.task ?? []));
    const names = [...ids].flatMap((id) => panel.archive?.name(id) ?? []);
    return { enabled: true, tasks, archived: { count: panel.archive.count(), names } };
  }

  /** A page of the archived tasks, for the panel's last group. */
  scheduleArchive(offset: number): { count: number; tasks: SchedulePanelTask[] } {
    const archive = this.schedulePanel?.archive;
    return archive ? { count: archive.count(), tasks: archive.page(offset) } : { count: 0, tasks: [] };
  }

  /** Carry out one action on a task, with the fresh list when it worked. */
  scheduleOp(id: string, action: SchedulePanelAction, tags?: string[]): SchedulePanelResult {
    if (!this.schedulePanel) return { ok: false, error: 'scheduled tasks are not enabled in this daemon' };
    return this.schedulePanel.op(id, action, tags);
  }

  /** One task's page, or why there is none. */
  scheduleDetail(id: string): { ok: true; detail: SchedulePanelTaskDetail } | { ok: false; error: string } {
    if (!this.schedulePanel) return { ok: false, error: 'scheduled tasks are not enabled in this daemon' };
    const detail = this.schedulePanel.detail(id);
    return detail ? { ok: true, detail: withPromptHtml(detail) } : { ok: false, error: `no scheduled task #${id}` };
  }

  /** One bash run's full log file, looked up by task id and recorded log stamp. */
  scheduleLog(id: string, stamp: string): SchedulePanelLogResult {
    if (!this.schedulePanel?.log) {
      return { ok: false, status: 404, error: 'scheduled task logs are not enabled in this daemon' };
    }
    return this.schedulePanel.log(id, stamp);
  }

  /**
   * Change a task in place, with its page and the list as they are after the change. A `target`
   * naming one of this page's topics becomes that topic's lane here, where the lanes are known.
   */
  async scheduleEdit(
    id: string,
    edit: Omit<SchedulePanelEdit, 'target'> & { target?: ScheduleTargetRequest }
  ): Promise<SchedulePanelDetailResult> {
    if (!this.schedulePanel) return { ok: false, error: 'scheduled tasks are not enabled in this daemon' };
    const { target, ...rest } = edit;
    if (target === undefined) return withPromptHtmlResult(await this.schedulePanel.edit(id, rest));
    const to = this.scheduleTarget(target);
    if (!to.ok) return to;
    return withPromptHtmlResult(await this.schedulePanel.edit(id, { ...rest, target: to.target }));
  }

  /** What the task form offers: the daemon's agents, machines, places and defaults. */
  scheduleForm(): { ok: true; form: SchedulePanelFormContext } | { ok: false; error: string } {
    if (!this.schedulePanel) return { ok: false, error: 'scheduled tasks are not enabled in this daemon' };
    return { ok: true, form: this.schedulePanel.form() };
  }

  /** Register a task from the form, answering with its page and the list. */
  async scheduleAdd(task: Omit<SchedulePanelNew, 'target'> & { target: ScheduleTargetRequest }): Promise<SchedulePanelDetailResult> {
    if (!this.schedulePanel) return { ok: false, error: 'scheduled tasks are not enabled in this daemon' };
    const to = this.scheduleTarget(task.target);
    if (!to.ok) return to;
    return withPromptHtmlResult(await this.schedulePanel.add({ ...task, target: to.target }));
  }

  /**
   * The page's "Posts to" as the `<instance>:<channel>/<thread>` id `--channel` takes. A topic is a
   * lane of this instance's one channel; one this page no longer has is refused here, by name,
   * rather than becoming a target nobody can read.
   */
  private scheduleTarget(target: ScheduleTargetRequest): { ok: true; target: string } | { ok: false; error: string } {
    if ('channel' in target) return { ok: true, target: target.channel };
    if (!this.topics.has(target.topic)) return { ok: false, error: 'That topic is not on this page any more; pick another.' };
    return { ok: true, target: formatTarget(this.instance.id, { channel: CHANNEL, thread: target.topic }) };
  }

  /**
   * Accept the daemon's managed skills and every operation on them, which the page draws in a
   * window of its own rather than as a chat command.
   *
   * A facade, like the schedule panel above: every write is `daemon/skills-store.ts`'s, so the
   * page gets the same name/path validation, the same version guard on `patch`, the same
   * commit per change, and the same archive-instead-of-delete as `fleetherd skills`.
   */
  useSkillsPanel(panel: SkillsPanel): void {
    this.skillsPanel = panel;
  }

  /** Every managed skill, for the page. `enabled: false` when the daemon offered none. */
  skills(): { enabled: boolean; skills: SkillPanelEntry[]; agents?: string[] } {
    if (!this.skillsPanel) return { enabled: false, skills: [] };
    const agents = this.skillsPanel.agents?.();
    return {
      enabled: true,
      skills: this.skillsPanel.list(),
      ...(agents ? { agents } : {}),
    };
  }

  /**
   * The searches of the library worth a look, for the notifications view. A route of its own so
   * the page can poll it without reading every skill.
   */
  skillSearches(): { enabled: boolean; searches?: SkillPanelSearches } {
    if (!this.skillsPanel) return { enabled: false };
    const searches = this.skillsPanel.searches?.();
    return { enabled: true, ...(searches ? { searches } : {}) };
  }

  /** Carry out one skills operation, with the fresh list (and detail, for `show`). */
  async skillOp(op: SkillPanelOp): Promise<SkillPanelResult> {
    if (!this.skillsPanel) return { ok: false, error: 'skills are not enabled in this daemon' };
    return this.skillsPanel.op(op);
  }

  /**
   * Accept the conversation library, for the history page.
   *
   * A facade like the panels above, and read-only: the library is written as
   * turns happen, and nothing the page sends adds, changes or deletes a row. A topic cleared from
   * the switcher is still in here — that is the point of the page — but the only way back into one
   * is a topic this instance still lists, which `session.topic` carries.
   */
  useHistoryPanel(panel: HistoryPanel): void {
    this.historyPanel = panel;
  }

  /** One page of every conversation the library holds. `enabled: false` when the daemon has none. */
  historyPage(opts: { before?: string; limit?: number } = {}): HistoryPanelPage {
    if (!this.historyPanel) return { enabled: false, sessions: [] };
    return this.historyPanel.list(opts);
  }

  /** Keyword matches across the library. */
  historySearch(query: string): { enabled: boolean; hits: HistoryPanelHit[]; more?: boolean } {
    if (!this.historyPanel) return { enabled: false, hits: [] };
    return { enabled: true, ...this.historyPanel.search(query) };
  }

  /**
   * One conversation whole, drawn as a topic is (`historyMessages`). The store's own sentence is
   * thrown for an id that names none.
   */
  historyRead(id: number): WebHistoryRead {
    return drawnRead(this.library().read(id));
  }

  /** The same for what was said in a topic, whether or not it is still listed; undefined when nothing was recorded there. */
  historyReadTopic(topicId: string): WebHistoryRead | undefined {
    const read = this.library().readTopic(this.conversation(topicId));
    return read && drawnRead(read);
  }

  hasHistory(): boolean {
    return this.historyPanel !== null;
  }

  private library(): HistoryPanel {
    if (!this.historyPanel) throw new Error('the conversation library is not enabled in this daemon');
    return this.historyPanel;
  }

  /**
   * Accept the daemon's file window: the machines and their roots, and list, read, write, create,
   * rename, delete and search on one of them (`daemon/file-panel.ts`).
   *
   * A facade, and the one panel here that writes: every request is aimed at a topic or a machine,
   * and every path is resolved and fenced by the daemon against what that target may reach, so the
   * page cannot name a file outside it however it spells the path. A machine target carries every
   * topic this room has: their working directories are part of that machine's reach.
   */
  useFilesPanel(panel: FilesPanel): void {
    this.filesPanel = panel;
  }

  /** The file window's bookmarks, kept beside the topic list (index.ts). */
  useBookmarks(store: BookmarkStore): void {
    this.bookmarks = store;
  }

  /**
   * The panel and the target a selector names, or the sentence for why there is none: the files
   * off, or no such topic — the same shape for both, because the page can do nothing about either.
   */
  private filesAim(sel: FilesSelector): { panel: FilesPanel; target: FilesTarget } | { ok: false; error: string } {
    const panel = this.filesPanel;
    if (!panel) return { ok: false, error: 'the file window is turned off in this daemon' };
    if ('host' in sel) {
      return { panel, target: { kind: 'host', host: sel.host, topics: this.topics.list().map((t) => this.conversation(t.id)) } };
    }
    if (!this.topics.has(sel.topic)) return { ok: false, error: `no such topic: ${sel.topic}` };
    return { panel, target: { kind: 'topic', ref: this.conversation(sel.topic) } };
  }

  /** Every machine with something reachable, its topic roots labelled with those topics' titles. */
  async filesHosts(): Promise<FilesPanelHostsResult> {
    if (!this.filesPanel) return { ok: false, error: 'the file window is turned off in this daemon' };
    return this.filesPanel.hosts(this.topics.list().map((t) => ({ ref: this.conversation(t.id), title: t.title })));
  }

  async filesList(sel: FilesSelector, path: string): Promise<FilesPanelListResult> {
    const aim = this.filesAim(sel);
    return 'target' in aim ? aim.panel.list(aim.target, path) : aim;
  }

  async filesRead(sel: FilesSelector, path: string, preview = false): Promise<FilesPanelReadResult> {
    const aim = this.filesAim(sel);
    return 'target' in aim ? aim.panel.read(aim.target, path, { preview }) : aim;
  }

  async filesWrite(
    sel: FilesSelector,
    path: string,
    text: string,
    expect: { mtimeMs?: number; size?: number; sha256?: string; missing?: boolean; force?: boolean }
  ): Promise<FilesPanelWriteResult> {
    const aim = this.filesAim(sel);
    return 'target' in aim ? aim.panel.write(aim.target, path, text, expect) : aim;
  }

  async filesCreate(sel: FilesSelector, path: string, dir: boolean): Promise<FilesPanelCreateResult> {
    const aim = this.filesAim(sel);
    return 'target' in aim ? aim.panel.create(aim.target, path, dir) : aim;
  }

  async filesRename(sel: FilesSelector, from: string, to: string): Promise<FilesPanelRenameResult> {
    const aim = this.filesAim(sel);
    if (!('target' in aim)) return aim;
    const r = await aim.panel.rename(aim.target, from, to);
    if (r.ok && 'host' in sel) this.bookmarks.moved(sel.host, from, r.path);
    return r;
  }

  async filesRemove(sel: FilesSelector, path: string): Promise<FilesPanelRemoveResult> {
    const aim = this.filesAim(sel);
    if (!('target' in aim)) return aim;
    const r = await aim.panel.remove(aim.target, path);
    if (r.ok && 'host' in sel) this.bookmarks.gone(sel.host, path);
    return r;
  }

  /** The most an upload's body may be, for the server to stop reading at. 0 with no panel. */
  filesMaxTransfer(): number {
    return this.filesPanel?.maxTransferBytes ?? 0;
  }

  async filesUpload(sel: FilesSelector, path: string, data: Uint8Array, overwrite: boolean): Promise<FilesPanelUploadResult> {
    const aim = this.filesAim(sel);
    return 'target' in aim ? aim.panel.upload(aim.target, path, data, overwrite ? { overwrite } : {}) : aim;
  }

  async filesDownload(sel: FilesSelector, path: string): Promise<FilesPanelDownloadResult> {
    const aim = this.filesAim(sel);
    return 'target' in aim ? aim.panel.download(aim.target, path) : aim;
  }

  async filesSearch(
    sel: FilesSelector,
    query: string,
    under?: string
  ): Promise<FilesPanelSearchResult | { ok: false; error: string }> {
    const aim = this.filesAim(sel);
    return 'target' in aim ? aim.panel.search(aim.target, query, under) : aim;
  }

  filesBookmarks(): FilesPanelBookmarksResult {
    return this.bookmarks.list();
  }

  filesBookmark(op: BookmarkOp): FilesPanelBookmarksResult {
    return this.bookmarks.apply(op);
  }

  /**
   * Accept the daemon's instruction editor (`daemon/instructions-panel.ts`). Not bound to a topic:
   * the files are the gateway's and each agent's, the same whichever topic the page has open, and
   * every path is the daemon's to decide.
   */
  useInstructionsPanel(panel: InstructionsPanel): void {
    this.instructionsPanel = panel;
  }

  /** The instruction editor, or null when the daemon did not hand one over (turned off). */
  get instructions(): InstructionsPanel | null {
    return this.instructionsPanel;
  }

  /** Accept the daemon's way of ending an idle topic's agent process — see `closeIdle`. */
  useIdleReclaim(reclaim: (ref: ConversationRef) => boolean): void {
    this.idleReclaim = reclaim;
  }

  /** Accept the daemon's hands on a topic's background tasks — see `stopBackgroundTask`. */
  useBackgroundTasks(panel: BackgroundTasksPanel): void {
    this.bgPanel = panel;
  }

  /** Stop one background task of a topic, by its id. The daemon checks it is that topic's, and stoppable. */
  async stopBackgroundTask(topicId: string, taskId: string): Promise<{ ok: true; stopped: boolean } | { ok: false; error: string }> {
    if (!this.topics.has(topicId)) return { ok: false, error: 'no such topic' };
    if (!this.bgPanel) return { ok: false, error: 'background tasks are not available here' };
    const result = await this.bgPanel.stop(this.conversation(topicId), taskId);
    console.log(`[webui] "${this.instance.id}": stop background task ${taskId} in ${topicId} → ${result.ok ? (result.stopped ? 'stopped' : 'not stopped') : result.error}`);
    return result;
  }

  /** The end of one background task's output; the file is the one the harness named, never the page's. */
  async backgroundTaskOutput(topicId: string, taskId: string): ReturnType<BackgroundTasksPanel['output']> {
    if (!this.topics.has(topicId)) return { ok: false, error: 'no such topic' };
    if (!this.bgPanel) return { ok: false, error: 'background tasks are not available here' };
    return this.bgPanel.output(this.conversation(topicId), taskId);
  }

  /**
   * Accept the daemon's way of asking which agents a topic could be given to, which the page lays
   * out over an empty transcript. Not polled and not announced: it is read when an empty room is
   * synced, which is when that page is drawn, and nothing about it is worth a push — the first
   * message replaces it, and a `/reload` shows on the next empty topic opened.
   */
  useAgentCatalog(lookup: (ref: ConversationRef) => AgentCatalog | undefined): void {
    this.catalog = lookup;
  }

  /**
   * The agents for an empty room's sync, or nothing. Best-effort like the directory: a lookup that
   * throws costs the page its choice of agent, never the sync that carries the transcript.
   */
  private catalogFor(topicId: string): AgentCatalog | undefined {
    if (!this.catalog || (this.summaries.get(topicId)?.count ?? 0) > 0 || this.damagedTranscripts.has(topicId)) return undefined;
    try {
      const cat = this.catalog(this.conversation(topicId));
      if (!cat) return undefined;
      if (!cat.cwdChosen && this.launchCwdChosen.has(topicId)) {
        return { ...cat, cwdChosen: true };
      }
      return cat;
    } catch (e) {
      console.warn(`[webui] agent catalog lookup failed for ${topicId}:`, e instanceof Error ? e.message : e);
      return undefined;
    }
  }

  /**
   * End the agent process behind each of these topics that is still idle, and say which were
   * ended. The page's "Close idle agents": `topicIds` is the list the operator confirmed, not a
   * fresh scan, so nothing is closed that they were not shown.
   *
   * Idle is checked twice, and neither check is the page's. Here: the topic exists and shows no
   * turn and no question right now (`typing` covers a background burst after a turn, which the
   * daemon's merger does not). Then the daemon's own gates (`reclaimIdleForRef`), which are the
   * idle sweeper's. A topic that began working after the dialog was drawn fails one of them and is
   * left alone — it comes back in `kept`, as does one whose runtime cannot resume a session, so the
   * page can say how many it could not close. The conversations themselves are untouched: the next
   * message in a topic starts its agent again where it left off.
   */
  closeIdle(topicIds: readonly string[]): { closed: string[]; kept: string[] } {
    const closed: string[] = [];
    const kept: string[] = [];
    for (const id of new Set(topicIds)) {
      if (!this.topics.has(id)) continue;
      const room = this.rooms.get(id);
      let ended = false;
      if (this.idleReclaim && !room?.typing && !room?.awaiting.size) {
        try {
          ended = this.idleReclaim(this.conversation(id));
        } catch (e) {
          console.warn(`[webui] could not close the agent of topic ${id}:`, e instanceof Error ? e.message : e);
        }
      }
      (ended ? closed : kept).push(id);
    }
    console.log(`[webui] "${this.instance.id}": closed ${closed.length} idle agent(s)${kept.length ? `, ${kept.length} left running` : ''}`);
    // The dots go grey now rather than at the next liveness poll, up to 15 s later.
    if (closed.length) this.announceTopics();
    return { closed, kept };
  }

  /** Accept the daemon's way of ending a topic's agent and every agent under it — see `killTopic`. */
  useTopicKill(kill: (ref: ConversationRef, confirmed: ReadonlySet<string>) => TopicKillResult[]): void {
    this.topicKill = kill;
  }

  /** Accept the daemon's cleanup hook when a sub-agent topic is promoted to a main topic. */
  useTopicPromote(promote: (ref: ConversationRef) => void): void {
    this.topicPromote = promote;
  }

  /**
   * End the agent process behind `topicId` and the topics under it that the page listed when the
   * row menu's "End agent" was clicked. `confirmed` is that list, and only its intersection with
   * the subtree is ended; the walk itself is the daemon's (`useTopicKill`, Delegation.endTopic),
   * not this module's: the topics here are the page's list, and `Topic.parent` is a copy of a
   * relation the platform owns.
   *
   * Deliberately not filtered like `closeIdle`: this control names the very topics it reaches in
   * the menu item, and a turn still running in one of them is interrupted on purpose — that is
   * what `/kill` does. A topic the store no longer holds answers no rows, and one whose daemon
   * offered no hook answers `no-child` rather than pretending something was ended.
   */
  killTopic(topicId: string, confirmed: readonly string[]): { results: TopicKillResult[] } {
    if (!this.topics.has(topicId)) return { results: [] };
    if (!this.topicKill) return { results: [{ topic: topicId, outcome: 'no-child' }] };
    let results: TopicKillResult[] = [];
    try {
      results = this.topicKill(this.conversation(topicId), new Set(confirmed));
    } catch (e) {
      console.warn(`[webui] could not end the agents under topic ${topicId}:`, e instanceof Error ? e.message : e);
      return { results: [{ topic: topicId, outcome: 'no-child' }] };
    }
    const ended = results.filter((r) => r.outcome === 'ended').length;
    console.log(`[webui] "${this.instance.id}": ended ${ended} agent(s) under topic ${topicId} from the row menu`);
    // The dots go grey now rather than at the next liveness poll, up to 15 s later.
    if (ended) this.announceTopics();
    return { results };
  }

  /** `scheduled`, swallowing a failing lookup for the same reason `liveOf` does. */
  private scheduledOf(topicId: string): boolean {
    if (!this.scheduled) return false;
    try {
      return this.scheduled(this.conversation(topicId));
    } catch (e) {
      // Read as "in use": a lookup that failed cannot say this topic is safe to throw away, and
      // keeping one topic too many costs a row where guessing wrong costs a task.
      console.warn('[webui] could not resolve whether a topic has scheduled tasks:', e instanceof Error ? e.message : e);
      return true;
    }
  }

  /**
   * Accept the terminal's attendance register, and redraw the switcher whenever it changes.
   *
   * Both halves matter and they pull in opposite directions. `topicList` reads it (pull, like
   * the workdir lookup), so a list built for any other reason is current without asking. But a
   * pane opening is not otherwise an event in this room — nothing is said, no message arrives —
   * so without the subscription the marker would appear only the next time something else
   * happened to announce the list, which on an idle topic is never.
   */
  useTerminalSessions(sessions: Pick<TerminalSessions, 'has' | 'onChange'>): void {
    this.terminal = sessions;
    sessions.onChange(() => this.announceTopics());
  }

  /**
   * The directory label and the bound agent for one topic, memoised together for `DIR_TTL_MS`:
   * one lookup answers both (`ConversationWorkdir`), and what moves one — `/agent`, a menu pick —
   * is what lets the memo go.
   *
   * Swallows a failing lookup rather than letting it out: this runs inside the path that
   * announces a topic list, which runs inside the path that posts a message, and a sidebar
   * label is not worth losing an answer over.
   */
  private workOf(topicId: string): Pick<Topic, 'dir' | 'agent'> {
    if (!this.workdir) return {};
    const now = Date.now();
    const hit = this.dirCache.get(topicId);
    if (hit && now - hit.at < DIR_TTL_MS) return hit.work;
    let found: ConversationWorkdir | undefined;
    try {
      found = this.workdir(this.conversation(topicId));
    } catch (e) {
      console.warn('[webui] could not resolve a topic working directory:', e instanceof Error ? e.message : e);
    }
    // basename('/') is '', and a directory with no last segment has no short name to show — the
    // full path is then both the label and the tooltip, which is honest and still fits.
    const full = found?.path;
    const work: Pick<Topic, 'dir' | 'agent'> = {
      ...(full ? { dir: { name: basename(full) || full, path: full, ...(found?.host ? { host: found.host } : {}) } } : {}),
      ...(found?.agent
        ? {
            agent: {
              id: found.agent.id,
              harness: found.agent.harness,
              ...(found.agent.canFork !== undefined ? { canFork: found.agent.canFork } : {}),
              ...(found.agent.reconnect ? { reconnect: true } : {}),
            },
          }
        : {}),
    };
    this.dirCache.set(topicId, { at: now, work });
    return work;
  }

  /**
   * Whether one topic still has an agent child behind it, swallowing a failing lookup for the
   * same reason `dirOf` does: this runs inside the path that announces a topic list, which runs
   * inside the path that posts a message. Unmemoised because the daemon answers it from a map —
   * it is the filesystem stat behind the directory that needed a TTL, not the crossing itself.
   */
  private liveOf(topicId: string): boolean {
    if (!this.liveness) return false;
    try {
      return this.liveness(this.conversation(topicId));
    } catch (e) {
      console.warn('[webui] could not resolve a topic agent state:', e instanceof Error ? e.message : e);
      return false;
    }
  }

  topicList(): Topic[] {
    return this.topics.list().map((topic) => {
      const { proposal: _proposal, spoken: _spoken, ...t } = topic;
      const room = this.rooms.get(t.id);
      const work = this.workOf(t.id);
      const running = Boolean(room?.typing);
      const asking = this.awaitingQuestion(room);
      const bg = liveTasksOf(room);
      const managed = this.managedOf(t.id);
      return {
        ...t,
        // The event id a page compares its cached copy against. Built from the same number and in
        // the same shape as a stream's SSE id and `snapshot().last`, so the three cannot disagree
        // about where the topic stands — and so a row can be used as a resume point directly.
        last: `${t.id}.${this.run}.${room?.seq ?? 0}`,
        running,
        ...(running && room?.typingSince ? { runningSince: room.typingSince } : {}),
        // Before `running` in meaning, not just in this object: a question on screen holds the
        // turn open, so both are true at once and only this one says what is actually happening.
        asking,
        live: this.liveOf(t.id),
        term: Boolean(this.terminal?.has(t.id)),
        ...(bg > 0 ? { bg } : {}),
        msgCount: room?.msgCount ?? this.summaries.get(t.id)?.newsCount ?? 0,
        ...this.standing(topic, room, asking, bg),
        ...work,
        ...(managed ? { managed } : {}),
      };
    });
  }

  /**
   * Whether a topic is waiting on the operator — as opposed to holding a menu they opened.
   *
   * `awaiting` means "a message with live buttons", which was the same thing while every such
   * message was a question. It is not: control menus (/cd, /model, /effort, /agent, /setting,
   * scheduled tasks, or command pickers) are controls for the operator's own next step, not
   * questions blocking an agent turn. Counted as a question, opening /setting or leaving a setup
   * menu pinned the topic to the top of the switcher in green and pushed "Waiting on your answer"
   * (reported 2026-11-03 for workdir, 2026-11-05 for settings).
   *
   * `awaiting` itself is left alone, because the other two readers want the menu counted: `inUse`
   * will not evict a topic holding a clickable menu, and idle reclaim will not close an agent under
   * one. Those ask "would throwing this away lose something", not "is someone blocked".
   *
   * Fails safe: buttons this file does not recognise are treated as a question, so a new kind of ask
   * is announced rather than silently missed.
   */
  private awaitingQuestion(room: Room | undefined): boolean {
    return this.awaitingRecords(room).length > 0;
  }

  /** Work out the topic list, act on stage changes, and bring every client up to it. Returns it. */
  private announceTopics(): Topic[] {
    // This one is at least as new as anything a timer was holding, so let it go: a `post` that
    // announces synchronously right after its own `emit` must not leave a second one pending.
    this.cancelTopics();
    const topics = this.topicList();
    this.watchStages(topics);
    this.sendTopics(topics, flagsOf(topics));
    return topics;
  }

  /**
   * Announce the topic list once the burst of events has passed (see `TOPIC_LIST_MS`).
   *
   * Scheduled from `emit`, because a row's `last` moves with every event — including one that
   * says nothing about the list otherwise: an edit flushed from the hold queue, a reaction, a
   * deletion. The callers that do change the list directly (`post`, `setTyping`, a retired
   * question) announce synchronously and drop this timer on the way, so this is never a second
   * list for the same change.
   */
  private scheduleTopics(): void {
    if (this.topicTimer) return;
    this.topicTimer = setTimeout(() => {
      this.topicTimer = null;
      this.announceTopics();
    }, TOPIC_LIST_MS);
    // Never the reason the process stays alive; `dispose` clears it.
    this.topicTimer.unref();
  }

  /** Drop a pending announcement; the one being made instead covers everything it would have. */
  private cancelTopics(): void {
    if (this.topicTimer) clearTimeout(this.topicTimer);
    this.topicTimer = null;
  }

  /**
   * The one place a topic list reaches a client, so `lastFlags` cannot drift from what was sent.
   *
   * What goes out is what changed (`topic-rows`): the rows that differ from the ones every client
   * already holds, the ids that went, and the order only when the page could not work it out
   * itself. It used to be the whole list, on every message posted anywhere — a row per topic,
   * 34 KB of JSON at 200 topics, 2.5 KB gzipped, to every client — of which one row had changed: a
   * message moves its topic's `msgCount` and `lastAt`, which also meant the old whole-list
   * comparison never found two lists equal. Now that message costs its one row, about 0.2 KB.
   *
   * Recorded as what the clients hold even when none is attached, so the version stays the name of
   * one list: a page resuming with the version it had is told the list again only if it moved.
   * Serialised once for every client, not once per client.
   */
  private sendTopics(topics: Topic[], flags: string): void {
    this.lastFlags = flags;
    const rows = new Map<string, string>();
    for (const t of topics) rows.set(t.id, JSON.stringify(t));
    const order = topics.map((t) => t.id);
    const before = this.sent;
    const changed = topics.filter((t) => before?.rows.get(t.id) !== rows.get(t.id));
    const gone = before ? before.order.filter((id) => !rows.has(id)) : [];
    // The page keeps its list in the order it was given, applies the rows and re-sorts by lastAt —
    // which is how the store orders it — so the order is sent only on a tie the page would break
    // differently (two topics touched in the same millisecond).
    const reordered = !before || derivedOrder(before.order, topics).join() !== order.join();
    if (before && changed.length === 0 && gone.length === 0 && !reordered) return;
    this.sent = { rows, order };
    this.topicsVer += 1;
    if (this.clients.size === 0) return;
    const ev: WebEvent = {
      t: 'topic-rows',
      tv: this.topicsVer,
      rows: changed,
      ...(gone.length > 0 ? { gone } : {}),
      ...(reordered ? { order } : {}),
    };
    const data = JSON.stringify(ev);
    // The one event that crosses rooms: the switcher has to stay current without every client
    // subscribing to topics nobody is reading.
    for (const client of this.clients) this.deliver(client, ev, undefined, data);
  }

  // ── Subscribers ────────────────────────────────────────────────────────────

  /**
   * Attach a client to one topic, resuming from `lastEventId` when it can.
   *
   * The resume is the single biggest saving on a bad connection. `EventSource` reconnects by
   * itself after any blip and sends back the last id it saw; if the backlog still reaches that
   * far, the client is handed only what it missed. Re-sending the whole conversation every
   * time the radio hiccuped was what this protocol did before, and on a long topic that is
   * hundreds of kilobytes per hiccup.
   *
   * The id carries its topic and this process's run (`<topic>.<run>.<seq>`), so a tab that
   * switched topics cannot resume against the wrong room's numbering, nor a tab that outlived a
   * restart against the new process's — either falls back to a full sync, which is correct.
   *
   * `topicsVersion` is the version of the topic list the client holds (`tv`); a resumed stream is
   * handed the list only when it has moved since.
   */
  subscribe(
    topicId: string,
    send: Sink,
    lastEventId?: string,
    topicsVersion?: number,
    sessionKey?: string
  ): () => void {
    return this.subscribeTopics(
      [topicId],
      send,
      lastEventId ? [lastEventId] : [],
      topicsVersion,
      false,
      sessionKey
    );
  }

  subscribeMany(
    topicIds: readonly string[],
    send: Sink,
    lastEventIds: readonly string[] = [],
    topicsVersion?: number,
    sessionKey?: string
  ): () => void {
    const unique = [...new Set(topicIds.filter(Boolean))];
    if (unique.length <= 1) {
      const only = unique[0] ?? this.topics.current().id;
      return this.subscribe(only, send, this.bestLastEventId(only, lastEventIds), topicsVersion, sessionKey);
    }
    return this.subscribeTopics(unique, send, lastEventIds, topicsVersion, true, sessionKey);
  }

  private bestLastEventId(topicId: string, ids: readonly string[]): string | undefined {
    let best: string | undefined;
    let bestSeq = -1;
    for (const raw of ids) {
      if (!raw) continue;
      const [topic, run, seq, ...more] = raw.split('.');
      if (more.length > 0 || topic !== topicId || run !== this.run) continue;
      const n = Number(seq);
      if (!Number.isInteger(n) || n < 0) continue;
      if (n > bestSeq) {
        bestSeq = n;
        best = raw;
      }
    }
    return best;
  }

  private subscribeTopics(
    topicIds: readonly string[],
    send: Sink,
    lastEventIds: readonly string[],
    topicsVersion: number | undefined,
    multiplexed: boolean,
    sessionKey?: string
  ): () => void {
    // Everyone already attached is brought up to the list as it is now, BEFORE this client is
    // handed it: they then all hold the same list, which is what the next change is sent against.
    const topics = this.announceTopics();
    const client: Client = {
      topics: new Set(topicIds),
      multiplexed,
      send,
      ...(sessionKey !== undefined ? { sessionKey } : {}),
    };
    this.clients.add(client);
    let ok = true;
    let sentGlobals = false;
    let totalMissed = 0;
    const plans = topicIds.map((topicId) => {
      const room = this.ensureLoaded(topicId);
      const lastId = this.bestLastEventId(topicId, lastEventIds);
      const missed = this.replayFrom(room, topicId, lastId);
      const replay = missed && mergeReplay(withBodies(room, missed));
      return { topicId, room, replay };
    });
    const anyFullSync = plans.some((p) => !p.replay);
    if (multiplexed && !anyFullSync) {
      // Deliver shared globals before `resumed` so client resume handlers see populated topics/commands/offline.
      ok =
        this.deliver(client, { t: 'machines', offline: [...this.offline] }) &&
        (topicsVersion !== undefined || this.deliver(client, { t: 'commands', commands: this.commands })) &&
        (topicsVersion === this.topicsVer || this.deliver(client, { t: 'topics', topics, tv: this.topicsVer }));
    }
    // On mixed multiplexed streams, send full-sync topics first so globals land before any `resumed` frame.
    const ordered = multiplexed && anyFullSync ? [...plans.filter((p) => !p.replay), ...plans.filter((p) => p.replay)] : plans;
    for (const { topicId, room, replay } of ordered) {
      if (!ok) break;
      if (replay) {
        totalMissed += replay.length;
        ok = this.deliverResume(client, topicId, room, replay, topics, topicsVersion);
      } else {
        const includeGlobals = !sentGlobals;
        sentGlobals = true;
        ok = this.deliver(client, this.syncEvent(topicId, room, topics, includeGlobals), room.seq, undefined, topicId);
      }
    }
    if (ok) {
      const label = topicIds.join(',');
      const mode = anyFullSync ? 'full sync' : `resumed, ${totalMissed} missed`;
      console.log(`[webui] client attached to ${label} (${mode}); ${this.clients.size} watching`);
    }
    return () => {
      if (this.clients.delete(client)) {
        const now = Date.now();
        for (const topicId of client.topics) {
          const room = this.rooms.get(topicId);
          if (room) room.lastUsedAt = now;
        }
        console.log(`[webui] client left (${this.clients.size} watching)`);
      }
    };
  }

  private deliverResume(
    client: Client,
    topicId: string,
    room: Room,
    replay: ReadonlyArray<{ seq: number; ev: WebEvent }>,
    topics: Topic[],
    topicsVersion: number | undefined
  ): boolean {
    const tag = client.multiplexed ? { topic: topicId } : {};
    const sentReplay = replay.every((entry) => {
      const ev = client.multiplexed ? ({ ...entry.ev, topic: topicId } as WebEvent) : entry.ev;
      return this.deliver(client, ev, entry.seq, undefined, topicId);
    });
    if (!sentReplay) return false;
    if (!this.deliver(client, { t: 'status', ...tag, ...(room.status ? { status: room.status } : {}) })) return false;
    if (!this.deliver(client, { t: 'pending', ...tag, items: room.pending })) return false;
    if (!this.deliver(client, { t: 'asks', ...tag, items: this.pendingAsks(room) })) return false;
    // None is said too: until it is told, a page cannot call a subagent with no end interrupted.
    if (!this.deliver(client, { t: 'bgtasks', ...tag, tasks: room.bg ?? { tasks: [], settled: [] } })) return false;
    if (!client.multiplexed) {
      if (!this.deliver(client, { t: 'machines', offline: [...this.offline] })) return false;
      if (topicsVersion === undefined && !this.deliver(client, { t: 'commands', commands: this.commands })) {
        return false;
      }
      if (topicsVersion !== this.topicsVer && !this.deliver(client, { t: 'topics', topics, tv: this.topicsVer })) {
        return false;
      }
    }
    let visibleCount = 0;
    for (const s of room.stored.values()) {
      if (!s.msg.settings && !s.msg.wasSettings) visibleCount += 1;
    }
    return this.deliver(client, { t: 'resumed', ...tag, epoch: this.startedAt, visibleCount });
  }

  /** Events after `lastEventId`, or undefined when a full sync is the only honest answer. */
  private replayFrom(room: Room, topicId: string, lastEventId: string | undefined): BacklogEntry[] | undefined {
    if (!lastEventId) return undefined;
    const [topic, run, seq, ...more] = lastEventId.split('.');
    // Another topic's numbering, another process's, or an id from before ids named their process:
    // none of them says anything about what this room has sent.
    if (more.length > 0 || topic !== topicId || run !== this.run) return undefined;
    const from = Number(seq);
    // A position this room never reached cannot be ours either, whatever it says.
    if (!Number.isInteger(from) || from < 0 || from > room.seq) return undefined;
    const oldest = room.backlog[0];
    // Nothing kept that far back: the gap cannot be filled, so say so by re-syncing rather
    // than silently handing over a transcript with a hole in it.
    if (room.backlog.length > 0 && oldest && oldest.seq > from + 1) return undefined;
    return room.backlog.filter((entry) => entry.seq > from);
  }

  /**
   * One topic's state as a sync would carry it, without attaching to it.
   *
   * The page fetches this for the topics that need a person, and the service worker for the topic a
   * push is about, so tapping one paints at once instead of waiting for a sync. Read-only,
   * deliberately and completely: it subscribes nothing, announces no topic list, logs nothing and
   * does not mark the topic seen. A fetch nobody is waiting on must leave no trace in the room.
   *
   * `last` is the id a sync of this room would be numbered with (see `subscribe`), so the page
   * enters the topic exactly as it does one held in memory: paint these messages, then open the
   * stream with `?last=` and be handed only what was said after them. `lastAt` is the row's, read
   * in the same turn as the messages, so a copy can be told apart from one missing a later reply.
   */
  snapshot(topicId: string, since?: string): TopicSnapshot | undefined {
    const topic = this.topics.get(topicId);
    if (!topic) return undefined;
    // `rooms.get`, not `roomOf`: the latter creates an empty room, which would be this request
    // changing the daemon's state. An absent room is an empty one here, which is what a sync
    // would find too.
    const room = this.ensureLoadedIfPresent(topicId);
    const last = `${topicId}.${this.run}.${room?.seq ?? 0}`;
    const delta = room && since ? this.deltaSince(room, topicId, since) : undefined;
    if (delta) {
      const asks = this.pendingAsks(room);
      return {
        topic: topicId,
        epoch: this.startedAt,
        last,
        lastAt: topic.lastAt,
        delta: true,
        ...delta,
        ...(asks.length > 0 ? { asks } : {}),
        ...(this.isStale(topicId) ? { stale: true as const } : {}),
        ...(this.damagedTranscripts.has(topicId) ? { transcriptDamaged: true as const } : {}),
      };
    }
    return {
      topic: topicId,
      ...this.roomState(topicId, room),
      last,
      lastAt: topic.lastAt,
    };
  }

  /**
   * What changed in a room after `since`, as message state rather than events: the messages any
   * event after it touched, as the room holds them now, and the ids removed. Undefined when the
   * backlog cannot say (the same test a resume makes), or when the change is wider than a sync's
   * window, where the plain snapshot is no larger.
   *
   * Edits still held in the queue are included: their stored body is already newer than the
   * backlog, and `last` is the room's seq as of now — the flush that follows replays them again,
   * which the page applies as the same message.
   */
  private deltaSince(
    room: Room,
    topicId: string,
    since: string
  ): Pick<TopicSnapshot, 'messages' | 'gone' | 'seqs'> | undefined {
    const missed = this.replayFrom(room, topicId, since);
    if (!missed) return undefined;
    const touched = new Set<string>(room.queue);
    const gone = new Set<string>();
    for (const { ev } of missed) {
      if ((ev as { t: string }).t === 'rewound') return undefined;
      if (ev.t === 'msg') {
        touched.add(ev.id);
        gone.delete(ev.id);
      } else if (ev.t === 'del') {
        touched.delete(ev.id);
        gone.add(ev.id);
      } else if (ev.t === 'react') {
        touched.add(ev.id);
      }
    }
    if (touched.size > SYNC_WINDOW_MESSAGES) return undefined;
    const messages: WebMessage[] = [];
    const seqs: number[] = [];
    for (const rec of room.stored.values()) {
      if (!touched.has(rec.msg.id)) continue;
      messages.push(materialize(rec));
      seqs.push(rec.seq);
    }
    return { messages, seqs, ...(gone.size > 0 ? { gone: [...gone] } : {}) };
  }

  /** Return up to `limit` messages strictly older than `before` (by room-local `seq`) in chronological order. */
  messagesPage(topicId: string, before: number, limit = PAGE_DEFAULT_LIMIT): MessagesPage | undefined {
    if (!this.topics.has(topicId)) return undefined;
    const room = this.ensureLoadedIfPresent(topicId);
    const all = room ? [...room.stored.values()] : [];
    const clamped = Math.max(1, Math.min(PAGE_MAX_LIMIT, Math.trunc(limit)));
    let end = all.length;
    while (end > 0 && all[end - 1]!.seq >= before) end -= 1;
    const start = Math.max(0, end - clamped);
    const slice = all.slice(start, end);
    const oldestSeq = slice[0]?.seq;
    return {
      topic: topicId,
      epoch: this.startedAt,
      messages: slice.map((s) => materialize(s)),
      hasMore: start > 0,
      ...(oldestSeq !== undefined ? { oldestSeq } : {}),
      totalCount: this.summaries.get(topicId)?.newsCount ?? 0,
    };
  }

  /** `topics` is the list as it was just announced to everyone else (see `subscribe`). */
  private syncEvent(topicId: string, room: Room, topics: Topic[], includeGlobals = true): WebEvent {
    const agents = this.catalogFor(topicId);
    const state = this.roomState(topicId, room);
    const from = state.hasMore ? (state.oldestSeq ?? 0) : 0;
    const rewindAbove = [...room.stored.values()].some((rec) => rec.seq < from && rec.msg.rewindTurn !== undefined);
    return {
      t: 'sync',
      topic: topicId,
      ...state,
      ...(rewindAbove ? { rewindAbove } : {}),
      ...(includeGlobals ? { commands: this.commands, topics, tv: this.topicsVer } : {}),
      ...(room.status ? { status: room.status } : {}),
      ...(room.pending.length > 0 ? { pending: room.pending } : {}),
      ...(room.bg && (room.bg.tasks.length > 0 || room.bg.settled.length > 0) ? { bgtasks: room.bg } : {}),
      ...(agents ? { agents } : {}),
      ...(includeGlobals && this.offline.length > 0 ? { offline: [...this.offline] } : {}),
    };
  }

  /**
   * The part of a sync that is the room's own state: its messages, which run they belong to, and
   * whether an empty room is empty because the topic predates this process.
   *
   * Shared with `snapshot`, so a page that asked for a topic early and the sync it gets on
   * entering it can never disagree about these three.
   */
  private roomState(
    topicId: string,
    room: Room | undefined
  ): Pick<TopicSnapshot, 'messages' | 'epoch' | 'stale' | 'transcriptDamaged' | 'totalCount' | 'hasMore' | 'oldestSeq' | 'recentNonces' | 'asks'> {
    const all = room ? [...room.stored.values()] : [];
    let start = Math.max(0, all.length - SYNC_WINDOW_MESSAGES);
    let bytes = 0;
    for (let i = all.length - 1; i >= start; i -= 1) {
      const len = materialize(all[i]!).html.length;
      if (all.length - i > MIN_WINDOW_MESSAGES && bytes + len > SYNC_WINDOW_MAX_BYTES) {
        start = i + 1;
        break;
      }
      bytes += len;
    }
    const slice = all.slice(start);
    const hasMore = start > 0;
    const oldestSeq = slice[0]?.seq;
    const hidden = hasMore
      ? all.slice(Math.max(0, start - MAX_NONCES), start).map((s) => s.msg.nonce).filter((n): n is string => Boolean(n))
      : [];
    const recentNonces = hidden.length > 0 ? hidden : undefined;
    const asks = this.pendingAsks(room);
    return {
      messages: slice.map((s) => materialize(s)),
      // Which run of the daemon the ids in `messages` belong to. The page caches transcripts
      // and `nextId` restarts at `w1` every process, so without this a cached `w3` and a fresh
      // `w3` are indistinguishable to it — see the field's comment in `protocol.ts`.
      epoch: this.startedAt,
      totalCount: this.summaries.get(topicId)?.newsCount ?? 0,
      ...(hasMore ? { hasMore: true } : {}),
      ...(oldestSeq !== undefined ? { oldestSeq } : {}),
      ...(recentNonces ? { recentNonces } : {}),
      ...(asks.length > 0 ? { asks } : {}),
      ...(this.isStale(topicId) ? { stale: true as const } : {}),
      ...(this.damagedTranscripts.has(topicId) ? { transcriptDamaged: true as const } : {}),
    };
  }

  /**
   * Whether an empty room is empty because this process is younger than the topic.
   *
   * A kept transcript comes back non-empty and never reaches this; what does is a topic from before
   * every topic kept one (2.13.0), or one whose file could not be read, and a restart turns those
   * into rows that open onto nothing. The page needs to be able to tell that apart from a
   * topic that is simply new, because rendered identically they look like a broken page — which
   * is what they were reported as. `lastAt` is the persisted mark of activity, so a topic whose
   * last message predates this object is one whose transcript we no longer have.
   *
   * `room` is undefined for a topic nothing has opened since this process started (`snapshot`
   * reads one without creating it), which is the same empty room a sync would find.
   */
  private isStale(topicId: string): boolean {
    if ((this.summaries.get(topicId)?.count ?? 0) > 0 || this.damagedTranscripts.has(topicId)) return false;
    const topic = this.topics.get(topicId);
    return topic !== undefined && topic.lastAt < this.startedAt;
  }

  get watchers(): number {
    return this.clients.size;
  }

  // ── Emitting ───────────────────────────────────────────────────────────────

  /**
   * Announce an event in a topic: record it in that topic's backlog, then fan it out.
   *
   * Everything a client ever receives except the topic list goes through here, so the
   * sequence numbering and the backlog cannot disagree with what was actually sent.
   */
  private emit(topicId: string, ev: WebEvent): void {
    const room = this.roomOf(topicId);
    room.seq += 1;
    room.backlog.push({
      seq: room.seq,
      ev: ev.t === 'msg' ? { t: 'msg', id: ev.msg.id, ...(ev.seq !== undefined ? { seq: ev.seq } : {}) } : ev,
    });
    if (room.backlog.length > MAX_BACKLOG) room.backlog.shift();
    let data: string | undefined;
    let muxData: string | undefined;
    let muxEv: WebEvent | undefined;
    for (const client of this.clients) {
      if (!client.topics.has(topicId)) continue;
      if (client.multiplexed) {
        muxEv ??= { ...ev, topic: topicId } as WebEvent;
        this.deliver(client, muxEv, room.seq, (muxData ??= JSON.stringify(muxEv)), topicId);
      } else {
        this.deliver(client, ev, room.seq, (data ??= JSON.stringify(ev)), topicId);
      }
    }
    // The row's `last` just moved. Held briefly so a burst is one list (see `TOPIC_LIST_MS`).
    this.scheduleTopics();
  }

  /** Announce a message the topic already had, as it is now. Only `post` announces one without its place. */
  private emitChange(topicId: string, rec: Stored): void {
    this.emit(topicId, { t: 'msg', msg: materialize(rec), seq: rec.seq });
  }

  /**
   * Write to one client, dropping it if it fails. Returns whether it is still attached.
   *
   * The only place an event reaches a client, so one wedged socket can never take a turn down
   * with it — a failure here is a browser that went away, not a problem with the message.
   *
   * `data` is the event as JSON, passed in by a caller fanning one event out to several clients so
   * it is made once (`emit`, `sendTopics`); left out, it is made here.
   */
  private deliver(
    client: Client,
    ev: WebEvent,
    seq?: number,
    data = JSON.stringify(ev),
    topicId?: string
  ): boolean {
    try {
      const idPrefix = topicId ?? client.topics.values().next().value ?? '';
      client.send(seq === undefined ? '' : `${idPrefix}.${this.run}.${seq}`, ev, data);
      return true;
    } catch (e) {
      console.warn('[webui] dropping a client that failed to receive:', e instanceof Error ? e.message : e);
      this.clients.delete(client);
      return false;
    }
  }

  // ── The hold queue ─────────────────────────────────────────────────────────

  /**
   * Hold a message's edit instead of announcing it.
   *
   * Coalesced by message id, and the queue stores the ID rather than a snapshot on purpose:
   * the payload is materialised at flush time, so a held message is always sent at its newest
   * state and can never disagree with what a concurrent `sync` just handed someone.
   */
  private enqueue(room: Room, topicId: string, id: string): void {
    if (!room.queue.includes(id)) room.queue.push(id);
    const now = Date.now();
    if (room.holdUntil === 0) room.holdUntil = now + MAX_HOLD_MS;
    if (room.timer) clearTimeout(room.timer);
    const wait = Math.max(0, Math.min(SETTLE_MS, room.holdUntil - now));
    room.timer = setTimeout(() => this.flush(room, topicId), wait);
    // Never the reason the process stays alive: `daemon.stop()` is called directly by several
    // tests, and a live timer there hangs the runner.
    room.timer.unref();
  }

  /**
   * Send everything being held, oldest first.
   *
   * Called before any NON-edit event as well as on the timer, and that ordering rule is what
   * keeps the page readable: a tool bubble is a new message (which flushes), its progress is
   * an edit (which is held), and the text of the next segment is another new message (which
   * flushes again) — so the bubble's final state always arrives above the text that followed
   * it. Getting that backwards is the bug `daemon/render-order.test.ts` exists for, one layer
   * further up.
   */
  private flush(room: Room, topicId: string): void {
    if (room.timer) clearTimeout(room.timer);
    room.timer = null;
    room.holdUntil = 0;
    const queued = room.queue.splice(0);
    for (const id of queued) {
      const rec = room.stored.get(id);
      if (rec) this.emitChange(topicId, rec);
    }
  }

  // ── Outbound (daemon → page) ───────────────────────────────────────────────

  /**
   * Add a message to a topic.
   *
   * Resolves whether or not anybody is connected, deliberately: the ring is the conversation
   * and the clients are a fan-out of it. An adapter that failed when no browser was open would
   * fail every turn started before someone opened the page — and the daemon would report that
   * failure by posting into the same empty room.
   */
  post(
    topicId: string,
    part: Omit<WebMessage, 'id' | 'at' | 'buttons' | 'reactions'> & {
      buttons?: ButtonSpec[];
      buttonsOnly?: boolean;
    },
    text: string,
    explicitId?: string
  ): WebMessage {
    const room = this.roomOf(topicId);
    const { buttonsOnly: partButtonsOnly, ...rest } = part;
    const buttonsOnly = partButtonsOnly === true || rest.ask?.acceptsText === false || rest.pluginCard !== undefined;
    const handoff = rest.handoff ? this.enrichHandoff(topicId, rest.handoff) : undefined;
    // A card painted a moment after its subagent ended, or one that outgrew its message there.
    const ended = rest.series !== undefined ? room.bg?.settled.find((t) => t.toolCallId === rest.series) : undefined;
    const subagentEnd = ended && subagentEndOf(ended);
    const now = Date.now();
    const msg: WebMessage = {
      ...rest,
      ...(subagentEnd ? { subagentEnd } : {}),
      ...(handoff ? { handoff } : {}),
      // Ids are global and never reused, not per topic: the outbound pacer coalesces edits
      // into `edit:<channel>:<messageId>`, and every topic shares the one channel, so an id
      // restarting per topic would let one topic's edits supersede another's.
      id: explicitId ?? this.nextId(),
      at: now,
      ...(rest.kind === 'tools' ? { endedAt: now } : {}),
      buttons: rest.buttons ?? [],
      reactions: [],
    };
    if (room.behind && !msg.own) room.behind.push({ msg, text, ...(buttonsOnly ? { buttonsOnly: true } : {}) });
    else this.place(topicId, msg, text, buttonsOnly);
    return msg;
  }

  /** Put a message at the end of its topic, and tell everyone. */
  private place(topicId: string, msg: WebMessage, text: string, buttonsOnly = false): void {
    const room = this.ensureLoaded(topicId);
    this.flush(room, topicId);
    this.storeMessage(topicId, room, msg, text, buttonsOnly);
    // The operator writing into the topic ends every wait that was on screen. Buttons alone could
    // not say that: a `/cd` or `/model` menu is never retired when it is ignored — the user types
    // `hello` instead of tapping, gets an answer, and the menu keeps its buttons (still clickable,
    // correctly) while the dot went on pulsing amber over a topic that was waiting on nobody. A
    // real question is not lost by this: text sent while an ask is pending IS its answer
    // (ConversationRegistry.route → answersPendingQuestion), so that ask is retired anyway, and a
    // follow-up question arrives as a new post or a button edit after this one, which marks the
    // topic again. The one gap is a daemon command typed mid-question (`/context`), which route
    // answers before the ask gets its turn: the question stays up with the dot back to running
    // blue. Accepted — the question is still on screen above the reply, and `/stop` / `/new`, the
    // commands a user actually reaches for there, end the ask themselves.
    if (msg.own) {
      for (const id of [...room.awaiting]) {
        const existing = room.stored.get(id);
        if (existing?.buttonsOnly || existing?.msg.ask?.acceptsText === false || existing?.msg.pluginCard !== undefined) continue;
        room.awaiting.delete(id);
      }
    }
    if (msg.buttons.length > 0) room.awaiting.add(msg.id);
    const news = countsAsNews(msg);
    if (news) {
      room.msgCount += 1;
      this.topics.heard(topicId, msg.own);
    }
    this.emit(topicId, { t: 'msg', msg });
    if (news) this.topics.touch(topicId, msg.at);
    this.keep(topicId);
    this.announceAsks(topicId, room);
    this.announceTopics();
    this.notifyRoomListeners('message', { topicId, message: msg, text });
  }

  /**
   * Replace a message's body and buttons in place.
   *
   * A text-only edit is HELD (see `enqueue`) — that is streaming progress, and coalescing it is
   * the whole point of the queue. An edit that carries BUTTONS is sent at once instead, because
   * every one of them is the acknowledgement of a tap: a menu page turn, a question being retired,
   * a multi-select tick. The page disables a button the moment it is clicked and re-enables it
   * only when the message repaints, so holding that repaint for the settle window leaves the
   * control the user just pressed greyed out and unpressable for a second and a half — which on a
   * multi-select (tap, untap, tap again) is not a delay but a broken control.
   *
   * `screen` follows the buttons: given, it is the message's new screen; absent, the message is no
   * longer that screen. Retiring a menu or handing its message to the scheduled-task list both go
   * through here without one, and either would otherwise leave a settings screen whose controls no
   * longer exist.
   */
  revise(
    topicId: string,
    id: string,
    text: string,
    buttons?: ButtonSpec[],
    screen?: SettingsScreen,
    more: { workdir?: WorkdirScreen; handoff?: AgentHandoffAction; ask?: AskCard; pluginCard?: PluginCard; buttonsOnly?: boolean } = {}
  ): void {
    const { workdir, handoff, ask, pluginCard, buttonsOnly } = more;
    const room = this.ensureLoaded(topicId);
    const rec = this.mustFind(room, id, 'edit');
    this.withOwnSummary(topicId, rec, () => {
      rec.text = text;
      // A tool or report bubble stays one: its kind was given on the send, and every edit after it
      // is the same bubble with another line or another ✓ (see SendOptions in adapter.ts).
      rec.msg = {
        ...rec.msg,
        ...(rec.msg.kind === 'tools' ? { endedAt: Date.now() } : {}),
        ...(buttons ? { buttons } : {}),
      };
      rec.dirty = true;
    });
    if (screen) {
      rec.msg.settings = screen;
      delete rec.msg.wasSettings;
    } else {
      // Retired rather than handed to another menu (the scheduled-task list keeps its buttons and
      // is a menu again). The page draws settings screens in a page of their own, so the record
      // has to say this message used to be one — otherwise a reload would put its farewell line
      // into the transcript.
      if (rec.msg.settings && (!buttons || buttons.length === 0)) rec.msg.wasSettings = true;
      delete rec.msg.settings;
    }
    if (workdir) {
      rec.msg.workdir = workdir;
    } else {
      delete rec.msg.workdir;
    }
    if (handoff) {
      rec.msg.handoff = this.enrichHandoff(topicId, handoff);
    } else {
      delete rec.msg.handoff;
    }
    if (ask) {
      rec.msg.ask = ask;
      if (ask.acceptsText === false) rec.buttonsOnly = true;
    } else {
      delete rec.msg.ask;
    }
    if (pluginCard) {
      rec.msg.pluginCard = pluginCard;
      rec.buttonsOnly = true;
    } else {
      delete rec.msg.pluginCard;
    }
    if (buttonsOnly) rec.buttonsOnly = true;
    room.stored.set(id, rec);
    this.enqueue(room, topicId, id);
    this.keep(topicId);
    if (buttons) this.flush(room, topicId);
    // An edit carrying buttons is how a question is both posted and retired (an empty array is
    // `retireAsk` stripping them), so it is also where the switcher stops or starts saying this
    // topic is waiting on the user. Announced only when the set actually changed: a menu turning
    // its page edits buttons too, and the sidebar has nothing to redraw for that.
    if (buttons && this.setAwaiting(room, id, buttons.length > 0)) {
      this.announceAsks(topicId, room);
      this.announceTopics();
    }
  }

  /** Have the card of that name say `text` where it stands (SendOptions.card), and answer its message id; undefined where it is gone. */
  recard(topicId: string, card: string, text: string): string | undefined {
    for (const [id, rec] of this.ensureLoaded(topicId).stored) {
      if (rec.msg.card !== card) continue;
      if (rec.text !== text) this.revise(topicId, id, text);
      return id;
    }
    return undefined;
  }

  /** Fill in the web UI topic id and title when the daemon's store did not carry them. */
  private enrichHandoff(topicId: string, handoff: AgentHandoffAction): AgentHandoffAction {
    const title = handoff.fromTopicTitle || this.topics.get(topicId)?.title || undefined;
    return {
      ...handoff,
      fromTopicId: handoff.fromTopicId ?? topicId,
      ...(title ? { fromTopicTitle: title } : {}),
    };
  }

  /** Record whether a message is holding live buttons. Returns whether that changed. */
  private setAwaiting(room: Room, id: string, on: boolean): boolean {
    if (on === room.awaiting.has(id)) return false;
    if (on) room.awaiting.add(id);
    else room.awaiting.delete(id);
    return true;
  }

  /** Remove a message. Removing one that is already gone is success, not an error. */
  remove(topicId: string, id: string): void {
    const room = this.ensureLoaded(topicId);
    this.flush(room, topicId);
    const gone = room.stored.get(id);
    if (!gone) return;
    room.stored.delete(id);
    const summary = this.summaries.get(topicId);
    if (summary && removeFromSummary(summary, gone)) recomputeMaxSeqId(summary, room.stored.values());
    this.emit(topicId, { t: 'del', id });
    this.keep(topicId);
    // Deleting the message deletes its buttons with it — the commonest way an unanswered menu
    // leaves the screen (`/new` sweeping a topic), and it must not leave the dot waiting forever.
    if (this.setAwaiting(room, id, false)) this.announceTopics();
    this.announceAsks(topicId, room);
  }

  /**
   * Add or remove a lifecycle reaction (👀 / ✅ / ❌).
   *
   * Silent on an unknown id rather than throwing, unlike an edit: reactions are best-effort
   * decoration that every caller already wraps in a catch, and one that cannot land costs the
   * user nothing — whereas an edit that cannot land costs them the text.
   */
  react(topicId: string, id: string, emoji: string, on: boolean): void {
    const room = this.ensureLoaded(topicId);
    const rec = room.stored.get(id);
    if (!rec) return;
    this.flush(room, topicId);
    const kept = rec.msg.reactions.filter((e) => e !== emoji);
    rec.msg = { ...rec.msg, reactions: on ? [...kept, emoji] : kept };
    room.stored.set(id, rec);
    this.emit(topicId, { t: 'react', id, emoji, on });
    this.keep(topicId);
  }

  setTyping(topicId: string, on: boolean): void {
    const room = this.roomOf(topicId);
    room.lastUsedAt = Date.now();
    if (room.typing === on) return;
    room.typing = on;
    // The row's age counts from here while the topic works. Set only on the edge, not on every
    // repeat the daemon sends, so a long turn's start does not move under the reader.
    room.typingSince = on ? Date.now() : null;
    this.flush(room, topicId);
    this.emit(topicId, { t: 'typing', on });
    this.announceTopics();
    this.notifyRoomListeners('turn', { topicId, phase: on ? 'start' : 'end' });
  }

  /**
   * Replace a topic's agent status, and tell whoever is reading that topic.
   *
   * Delivered rather than emitted: it bypasses the backlog and its sequence numbers (see the
   * `status` event for why), so it reaches the clients on this topic and nobody else — a status is
   * as per-topic as a message, and only the topic LIST crosses rooms. A repeat is dropped here as
   * well as by the daemon's board, because a topic can be re-pushed the same status by a reset that
   * found nothing to clear.
   */
  setStatus(topicId: string, status: AgentStatus | undefined): void {
    const room = this.roomOf(topicId);
    const key = status ? JSON.stringify(status) : undefined;
    if (key === room.statusKey) return;
    room.status = status;
    room.statusKey = key;
    const ev: WebEvent = { t: 'status', ...(status ? { status } : {}) };
    const data = JSON.stringify(ev);
    let muxEv: WebEvent | undefined;
    let muxData: string | undefined;
    for (const client of [...this.clients]) {
      if (!client.topics.has(topicId)) continue;
      if (client.multiplexed) {
        muxEv ??= { t: 'status', topic: topicId, ...(status ? { status } : {}) };
        this.deliver(client, muxEv, undefined, (muxData ??= JSON.stringify(muxEv)));
      } else {
        this.deliver(client, ev, undefined, data);
      }
    }
  }

  private announceAsks(topicId: string, room: Room): void {
    const items = this.pendingAsks(room);
    const key = items.length > 0 ? JSON.stringify(items) : undefined;
    if (key === room.asksKey) return;
    room.asksKey = key;
    const ev: WebEvent = { t: 'asks', items };
    const data = JSON.stringify(ev);
    let muxEv: WebEvent | undefined;
    let muxData: string | undefined;
    for (const client of [...this.clients]) {
      if (!client.topics.has(topicId)) continue;
      if (client.multiplexed) {
        muxEv ??= { t: 'asks', topic: topicId, items };
        this.deliver(client, muxEv, undefined, (muxData ??= JSON.stringify(muxEv)));
      } else {
        this.deliver(client, ev, undefined, data);
      }
    }
  }

  /**
   * Replace one source's background tasks in a topic — its agent's, or the gateway's scheduled runs
   * posting there — and tell whoever is reading that topic what they make together: delivered like
   * `setStatus`, never kept in the backlog. The count of live ones is on the topic's row (`bg`), so
   * a change to it re-announces the list.
   */
  setBackgroundTasks(topicId: string, given: BackgroundTasksView, source: BackgroundTaskSource = 'agent'): void {
    const room = this.roomOf(topicId);
    room.lastUsedAt = Date.now();
    room.bgBy = { ...room.bgBy, [source]: given };
    const view = mergeBackgroundViews(Object.values(room.bgBy));
    const key = JSON.stringify(view);
    if (key === room.bgKey) return;
    const before = room.bg?.tasks.length ?? 0;
    room.bg = view;
    room.bgKey = key;
    this.keepSubagentEnds(room, topicId, view);
    const ev: WebEvent = { t: 'bgtasks', tasks: view };
    const data = JSON.stringify(ev);
    let muxEv: WebEvent | undefined;
    let muxData: string | undefined;
    for (const client of [...this.clients]) {
      if (!client.topics.has(topicId)) continue;
      if (client.multiplexed) {
        muxEv ??= { t: 'bgtasks', topic: topicId, tasks: view };
        this.deliver(client, muxEv, undefined, (muxData ??= JSON.stringify(muxEv)));
      } else {
        this.deliver(client, ev, undefined, data);
      }
    }
    if (view.tasks.length !== before) this.scheduleTopics();
  }

  /**
   * Put how each subagent ended on the newest message of its card (`WebMessage.subagentEnd`): its
   * end may come with no turn left to draw it, and the tasks keep only the last few. One set going
   * again loses it, or the end of its first run would stand for a second that was cut off.
   */
  private keepSubagentEnds(room: Room, topicId: string, view: BackgroundTasksView): void {
    const done = (room.subagentEnds ??= new Map());
    for (const t of view.tasks) {
      if (t.kind === 'agent' && t.toolCallId && done.delete(t.toolCallId)) this.setSubagentEnd(room, topicId, t.toolCallId, undefined);
    }
    for (const t of view.settled) {
      const end = subagentEndOf(t);
      if (!end || !t.toolCallId) continue;
      const said = `${end.state} ${t.endedAt}`;
      if (done.get(t.toolCallId) === said) continue;
      done.set(t.toolCallId, said);
      this.setSubagentEnd(room, topicId, t.toolCallId, end);
    }
  }

  private setSubagentEnd(room: Room, topicId: string, call: string, end: SubagentEnd | undefined): void {
    this.ensureLoaded(topicId);
    let card: Stored | undefined;
    for (const rec of room.stored.values()) if (rec.msg.series === call) card = rec;
    if (!card) return;
    const { subagentEnd: _before, ...msg } = card.msg;
    card.msg = { ...msg, ...(end ? { subagentEnd: end } : {}) };
    this.enqueue(room, topicId, msg.id);
    this.keep(topicId);
  }

  setPendingQueue(topicId: string, items: readonly PendingQueueItem[]): void {
    const room = this.roomOf(topicId);
    room.lastUsedAt = Date.now();
    const next: WebPendingItem[] = items.map((item) => {
      const nonce = room.pendingDrafts.get(item.id)?.req.nonce;
      return nonce !== undefined ? { ...item, nonce } : { ...item };
    });
    // Keep drafts across pending updates: InboundMerger clears pending before async steer() or
    // drainQueue() calls markPendingDelivered(), and may re-queue a refused steer. Drafts are
    // removed on delivery, recall, or bounded eviction in submit().
    room.pending = next;
    const ev: WebEvent = { t: 'pending', items: next };
    const data = JSON.stringify(ev);
    let muxEv: WebEvent | undefined;
    let muxData: string | undefined;
    for (const client of [...this.clients]) {
      if (!client.topics.has(topicId)) continue;
      if (client.multiplexed) {
        muxEv ??= { t: 'pending', topic: topicId, items: next };
        this.deliver(client, muxEv, undefined, (muxData ??= JSON.stringify(muxEv)));
      } else {
        this.deliver(client, ev, undefined, data);
      }
    }
  }

  markPendingDelivered(topicId: string, messageIds: readonly string[]): void {
    const room = this.roomOf(topicId);
    room.lastUsedAt = Date.now();
    for (const id of messageIds) {
      const draft = room.pendingDrafts.get(id);
      if (!draft) continue;
      room.pendingDrafts.delete(id);
      if (this.topics.seed(topicId, titleText(draft.req.text, draft.attachments))) this.announceTopics();
      this.post(
        topicId,
        {
          own: true,
          html: this.bodyOf(draft.req, draft.attachments),
          ...(draft.req.nonce !== undefined ? { nonce: draft.req.nonce } : {}),
        },
        draft.req.text,
        id
      );
    }
  }

  usePendingQueueActions(actions: PendingQueueActions): void {
    this.pendingActions = actions;
  }

  recallPending(topicId: string, messageId?: string): { ok: boolean; recalled: number; content?: string } {
    if (!this.topics.has(topicId) || !this.pendingActions) return { ok: false, recalled: 0 };
    const res = this.pendingActions.recall(this.conversation(topicId), messageId);
    if (res.ok && messageId) this.roomOf(topicId).pendingDrafts.delete(messageId);
    return res;
  }

  sendNowPending(topicId: string, messageId?: string, opts?: { interrupt?: boolean }): { ok: boolean; sent: number } {
    if (!this.topics.has(topicId) || !this.pendingActions) return { ok: false, sent: 0 };
    return this.pendingActions.sendNow(this.conversation(topicId), messageId, opts);
  }

  /**
   * The machines the daemon cannot reach. Not per topic, like the vocabulary below: every page marks
   * them in its topic list, so it goes to every client — as state, outside the backlog, the way
   * `status` does. A list equal to the last one is dropped here, so the daemon may push on any
   * change of its own.
   */
  setOfflineMachines(machines: readonly OfflineMachine[]): void {
    if (JSON.stringify(machines) === JSON.stringify(this.offline)) return;
    this.offline = [...machines];
    const ev: WebEvent = { t: 'machines', offline: [...this.offline] };
    const data = JSON.stringify(ev);
    for (const client of this.clients) this.deliver(client, ev, undefined, data);
  }

  /** The registered slash vocabulary, for the page's autocomplete. Not per topic. */
  setCommands(commands: SlashCommandSpec[]): void {
    this.commands = commands;
    const ev: WebEvent = { t: 'commands', commands };
    const data = JSON.stringify(ev);
    for (const client of this.clients) this.deliver(client, ev, undefined, data);
  }

  /** Subscribe to read-only room lifecycle events (`topic` | `message` | `turn`). */
  onRoomEvent(kind: RoomEventKind, listener: RoomEventListener): () => void {
    this.roomListeners[kind].add(listener);
    return () => {
      this.roomListeners[kind].delete(listener);
    };
  }

  /** Fan out a server plugin SSE event (`plugin:<id>:<type>`) to every connected page. */
  broadcastPluginEvent(pluginId: string, type: string, data: unknown): void {
    const ev: WebEvent = { t: `plugin:${pluginId}:${type}`, plugin: pluginId, type, data };
    let serialized: string;
    try {
      serialized = JSON.stringify(ev);
    } catch (e) {
      console.warn(
        `[webui] plugin "${pluginId}" event "${type}" could not be serialized:`,
        e instanceof Error ? e.message : e
      );
      return;
    }
    for (const client of [...this.clients]) this.deliver(client, ev, undefined, serialized);
  }

  private notifyRoomListeners(kind: RoomEventKind, payload: unknown): void {
    for (const listener of [...this.roomListeners[kind]]) {
      try {
        listener(payload);
      } catch (e) {
        console.warn(`[webui] room "${kind}" listener failed:`, e instanceof Error ? e.message : e);
      }
    }
  }

  /** The rendered body of a message, for quoting it. Empty when it is no longer held. */
  htmlOf(topicId: string, id: string): string {
    const rec = this.ensureLoaded(topicId).stored.get(id);
    return rec ? materialize(rec).html : '';
  }

  /**
   * Register a file, and return the page-relative URL that serves it.
   *
   * The path never reaches the browser and the browser never names one: it gets an opaque
   * token this map alone can resolve. Relative (`f/<token>`, no leading slash) so the page
   * works unchanged when a reverse proxy mounts it under a sub-path.
   *
   * `upload` marks a file this room wrote itself (see `submit`, `publishCopy`): the download waits
   * for its write, and when the table lets it go nothing else can reach it, so it is deleted then.
   * A path published without it is someone else's and is never touched. Only the first kind is kept
   * across a restart (`useDownloads`).
   */
  publish(path: string, name: string, upload?: { ready: Promise<void> }, quiet = false): string {
    if (this.downloads.size >= MAX_DOWNLOADS) this.evictOldest();
    const token = randomUUID().replace(/-/g, '');
    this.downloads.set(token, { path, name, ...(upload ? { ready: upload.ready, owned: true, at: Date.now() } : {}), ...(quiet ? { quiet } : {}) });
    if (upload) this.keepDownloads();
    return `f/${token}`;
  }

  /** Let the oldest entry go, a quiet run's log before any other. */
  private evictOldest(): void {
    const oldest = this.oldestQuietFile() ?? this.downloads.keys().next().value;
    if (oldest !== undefined) this.unpublish(oldest);
  }

  private oldestQuietFile(): string | undefined {
    for (const [token, d] of this.downloads) if (d.quiet) return token;
    return undefined;
  }

  /** The files a quiet run left go with its topic: nothing else shows them, and the task keeps its log. */
  private dropFilesOf(topicId: string): void {
    const summary = this.summaries.get(topicId);
    if (!summary) return;
    for (const token of summary.fileTokens.keys()) {
      if (this.downloads.get(token)?.quiet) this.unpublish(token);
    }
  }

  /** Take an entry out of the table, deleting its file when it is ours. */
  private unpublish(token: string): void {
    const gone = this.downloads.get(token);
    this.downloads.delete(token);
    if (!gone?.owned) return;
    void (gone.ready ?? Promise.resolve()).then(() => this.uploads?.discard(gone.path));
    this.keepDownloads();
  }

  /**
   * Publish a file the agent sent, from a copy taken now rather than from where it lies.
   *
   * Every other platform uploads the bytes inside `sendFile`; this one reads them when someone
   * clicks, which can be days later, and by then the path may name nothing. It names nothing at
   * once for an agent on a remote host: the daemon fetches that file into a temporary one and
   * removes it as soon as `sendFile` returns (`daemon.ts` sendAgentFile), so every such link was a
   * 404 — which a browser following a `download` link saves as `<token>.json`. A local agent's
   * `/tmp` is no better, and a report rewritten since would be served as its newer self. So the copy
   * is complete before this resolves, and like an upload it is deleted when the table lets it go.
   *
   * Without a store (a test that does not care) the path itself is published, as before.
   *
   * `quiet`: the log of a run nobody is told of. It takes no other file's place: undefined where the
   * table is full of them.
   */
  async publishCopy(path: string, name: string): Promise<string>;
  async publishCopy(path: string, name: string, quiet: boolean): Promise<string | undefined>;
  async publishCopy(path: string, name: string, quiet = false): Promise<string | undefined> {
    const noRoom = (): boolean => quiet && this.downloads.size >= MAX_DOWNLOADS && this.oldestQuietFile() === undefined;
    if (noRoom()) return undefined;
    const store = this.uploads;
    if (!store) return this.publish(path, name, undefined, quiet);
    const copy = await store.copy(path);
    if (!noRoom()) return this.publish(copy, name, { ready: Promise.resolve() }, quiet);
    store.discard(copy);
    return undefined;
  }

  resolveDownload(token: string): Download | undefined {
    return this.downloads.get(token);
  }

  /**
   * The published file `token` names, for whoever acts from `topicId`: only when that topic, a
   * topic it sits under, or one opened under it shows the file. Tokens are global to this page, so
   * without this an agent holding any link (another topic's, a log line's) could read a file no
   * conversation of its own showed.
   */
  publishedIn(topicId: string, token: string): Download | undefined {
    const entry = this.downloads.get(token);
    if (!entry) return undefined;
    const seen = new Set<string>();
    for (let t = this.parentOf(topicId); t !== undefined && !seen.has(t); t = this.parentOf(t)) {
      seen.add(t);
      if (this.shows(t, token)) return entry;
    }
    const queue = [topicId];
    for (let t = queue.shift(); t !== undefined; t = queue.shift()) {
      if (seen.has(t)) continue;
      seen.add(t);
      if (this.shows(t, token)) return entry;
      queue.push(...this.childrenOf(t));
    }
    return undefined;
  }

  /**
   * Whether a topic shows a published file: as a file the gateway posted there, or in a message the
   * person wrote (a picture they sent, a link they pasted). Never by an agent's own text — an agent
   * that printed a token it learned elsewhere would otherwise grant itself that file.
   */
  private shows(topicId: string, token: string): boolean {
    return summaryShowsToken(this.summaries.get(topicId), token);
  }

  /**
   * Where the page fetches a published file rendered for reading: the same token, under the route
   * that renders it (`server.ts` `view`) instead of the one that hands over the bytes. Here because
   * this is where `f/<token>` is minted.
   */
  viewUrl(url: string): string {
    return url.replace(/^f\//, 'view/');
  }

  useUploads(store: UploadStore): void {
    this.uploads = store;
  }

  /**
   * Take the kept download table back, and keep it from here on.
   *
   * Called once, AFTER `useUploads` and `useTranscripts`: a kept file no restored message shows is
   * deleted through the upload store, so called first it would delete every one. Survivors give their
   * restored messages the reader back (`file.view`, which `parseKept` never restores).
   */
  useDownloads(store: DownloadStore): void {
    this.downloadStore = store;
    const kept = store.load();
    const shown = this.shownTokens(kept.map((k) => k.token));
    const quiet = this.quietFiles();
    let unshown = 0;
    let over = 0;
    for (const k of kept) {
      // The store never hands one over twice; a second entry is not a reason to delete a file.
      if (this.downloads.has(k.token)) continue;
      // Not while the topic list is incomplete: the message showing it may be in a transcript nothing named.
      // Nor while a damaged table is being repaired: the token beside the file may be the mistake.
      if (this.topics.complete && store.intact() && !shown.has(k.token)) {
        this.uploads?.discard(k.path);
        unshown += 1;
        continue;
      }
      this.downloads.set(k.token, { path: k.path, name: k.name, owned: true, at: k.at, ...(quiet.has(k.token) ? { quiet: true } : {}) });
    }
    while (this.downloads.size > MAX_DOWNLOADS) {
      this.evictOldest();
      over += 1;
    }
    this.restoreViews();
    if (unshown + over > 0) {
      console.log(
        `[webui] "${this.instance.id}": kept ${this.downloads.size} file(s) from the last run; let go of ${unshown} no message shows` +
          (over ? ` and ${over} past the ${MAX_DOWNLOADS}-file table` : '')
      );
    }
    // Written back once whatever happened, so the file matches the table this run starts with.
    this.writeDownloads();
  }

  /**
   * Of `tokens`, those some message in some topic shows: `showsToken`'s rule, in one pass over every
   * message rather than one per token — a restart can hold 200 topics of 1000 messages each.
   */
  private shownTokens(tokens: string[]): Set<string> {
    const shown = new Set<string>();
    if (tokens.length === 0) return shown;
    for (const token of tokens) {
      for (const summary of this.summaries.values()) {
        if (summaryShowsToken(summary, token)) {
          shown.add(token);
          break;
        }
      }
    }
    return shown;
  }

  private quietFiles(): Set<string> {
    const out = new Set<string>();
    for (const summary of this.summaries.values()) {
      for (const token of summary.quietFileTokens.keys()) out.add(token);
    }
    return out;
  }

  /** Give the reader back to every restored message whose file the table still serves. */
  private restoreViews(): void {
    for (const [topicId, summary] of this.summaries) {
      if (summary.fileTokens.size === 0) continue;
      let hasDownload = false;
      for (const token of summary.fileTokens.keys()) {
        if (this.downloads.has(token)) {
          hasDownload = true;
          break;
        }
      }
      if (!hasDownload) continue;
      const room = this.rooms.get(topicId);
      if (room) this.restoreRoomViews(room);
    }
  }

  private restoreRoomViews(room: Room): void {
    for (const s of room.stored.values()) {
      const f = s.msg.file;
      if (!f?.url.startsWith('f/') || f.view || readableKind(f.name) === undefined) continue;
      if (!this.downloads.has(f.url.slice(2))) continue;
      s.msg = { ...s.msg, file: { ...f, view: this.viewUrl(f.url) } };
    }
  }

  /** Note that the owned part of the table changed; it is written within `DOWNLOADS_KEEP_MS`. */
  private keepDownloads(): void {
    if (!this.downloadStore || this.downloadsTimer) return;
    this.downloadsTimer = setTimeout(() => this.writeDownloads(), DOWNLOADS_KEEP_MS);
    this.downloadsTimer.unref();
  }

  private writeDownloads(): void {
    if (this.downloadsTimer) clearTimeout(this.downloadsTimer);
    this.downloadsTimer = null;
    const entries: KeptDownload[] = [];
    for (const [token, d] of this.downloads) {
      if (d.owned && d.at !== undefined) entries.push({ token, path: d.path, name: d.name, at: d.at });
    }
    this.downloadStore?.save(entries);
  }

  /**
   * Take the kept transcripts back into their rooms, and keep every topic from here on.
   *
   * Called once, before anyone can attach. A kept topic the store no longer has — evicted, deleted
   * or swept by a run that failed to remove its file — is dropped: nothing will write it again, and
   * nothing should read it. Unless the list itself was not read whole (`TopicStore.complete`): then a
   * missing row says nothing, and every kept topic is put back in the list instead.
   *
   * Restored messages keep their ids and their run (`g`), which is what lets the page match them to
   * what its own cache already holds — and add what it never received, which is the point (see
   * `TranscriptStore`). Two things follow. The id counter starts past every restored id, because
   * `nextId` restarts at w1 each run and a new w5 in the same ring would overwrite a kept one. And
   * buttons are stripped: the process that would answer them is gone, and the ids they carry mean
   * nothing to the new one — the same reason the page strips them from history.
   */
  useTranscripts(store: TranscriptStore): void {
    this.transcripts = store;
    let top = this.seqId;
    if (store.listTopics && store.loadTopic) {
      const restored: Array<{ id: string; lastAt: number; said: string[] }> = [];
      for (const topicId of store.listTopics()) {
        if (this.topics.complete && !this.topics.has(topicId)) {
          store.drop(topicId);
          continue;
        }
        const res = store.loadTopic(topicId);
        if (!res.ok) {
          if ('damage' in res) this.damagedTranscripts.add(topicId);
          continue;
        }
        const kept = res.messages;
        if (kept.length === 0) continue;
        if (!this.topics.complete) {
          restored.push({
            id: topicId,
            lastAt: kept.reduce((at, k) => Math.max(at, k.msg.at), 0),
            said: [...kept.filter((k) => k.msg.own), ...kept.filter((k) => !k.msg.own)].map((k) => k.text),
          });
        }
        const summary = summarizeKept(kept.slice(-MAX_MESSAGES));
        this.summaries.set(topicId, summary);
        this.unloaded.add(topicId);
        top = Math.max(top, summary.maxSeqId);
      }
      if (!this.topics.complete && restored.length > 0) this.restoreTopicsMeta(restored);
      if (!this.idleTimer) {
        this.idleTimer = setInterval(() => this.unloadIdle(), IDLE_SWEEP_MS);
        this.idleTimer.unref?.();
      }
    } else {
      const loaded = store.load();
      if (!this.topics.complete) this.restoreTopics(loaded);
      for (const [topicId, kept] of loaded) {
        if (!this.topics.has(topicId)) {
          if (this.topics.complete) store.drop(topicId);
          continue;
        }
        const room = this.roomOf(topicId);
        const summary = this.hydrateFromKept(room, kept);
        this.summaries.set(topicId, summary);
        top = Math.max(top, summary.maxSeqId);
      }
    }
    this.seqId = top;
    this.topics.settleSpoken((id) => {
      const summary = this.summaries.get(id);
      if (!summary || summary.count === 0) return undefined;
      if (summary.ownCount > 0) return true;
      // A full ring has let go of what came before, and nothing kept says nothing.
      return summary.count < MAX_MESSAGES ? false : undefined;
    });
  }

  /** Rows for the kept topics the list lost, named from what was said in them — the person's words first. */
  private restoreTopics(loaded: ReadonlyMap<string, Kept[]>): void {
    if (loaded.size === 0) return;
    this.restoreTopicsMeta(
      [...loaded].map(([id, kept]) => ({
        id,
        lastAt: kept.reduce((at, k) => Math.max(at, k.msg.at), 0),
        said: [...kept.filter((k) => k.msg.own), ...kept.filter((k) => !k.msg.own)].map((k) => k.text),
      }))
    );
  }

  private restoreTopicsMeta(entries: Array<{ id: string; lastAt: number; said: string[] }>): void {
    if (entries.length === 0) return;
    const added = this.topics.restore(entries);
    if (added > 0) {
      console.warn(`[webui] "${this.instance.id}": put ${added} topic(s) back in the list from their transcripts, without their stars, parents or full titles`);
    }
  }

  /**
   * Ensure a topic's kept transcript is in `room.stored`, reading it from disk at most once.
   * Every code path that reads or mutates message bodies goes through here.
   */
  private ensureLoaded(topicId: string): Room {
    const room = this.roomOf(topicId);
    room.lastUsedAt = Date.now();
    if (!this.unloaded.has(topicId)) return room;
    this.unloaded.delete(topicId);
    const res = this.transcripts?.loadTopic?.(topicId);
    if (!res) return room;
    if (!res.ok) {
      if ('damage' in res) {
        this.damagedTranscripts.add(topicId);
        this.summaries.delete(topicId);
        room.msgCount = 0;
      }
      return room;
    }
    const summary = this.hydrateFromKept(room, res.messages);
    this.summaries.set(topicId, summary);
    if (summary.maxSeqId > this.seqId) this.seqId = summary.maxSeqId;
    this.restoreRoomViews(room);
    return room;
  }

  /** Like `ensureLoaded`, without creating an empty `Room` for a topic with no kept transcript. */
  private ensureLoadedIfPresent(topicId: string): Room | undefined {
    if (this.unloaded.has(topicId)) return this.ensureLoaded(topicId);
    const room = this.rooms.get(topicId);
    if (room) room.lastUsedAt = Date.now();
    return room;
  }

  private hydrateFromKept(room: Room, kept: readonly Kept[]): TranscriptSummary {
    room.persisted = true;
    const summary = emptySummary();
    const slice = kept.slice(-MAX_MESSAGES);
    const savedSeqs = room.unloadedSeqs;
    delete room.unloadedSeqs;
    const useSavedSeqs = savedSeqs !== undefined && savedSeqs.length === slice.length;
    for (let i = 0; i < slice.length; i += 1) {
      const k = slice[i]!;
      const { workdir: _dropped, g, ...rest } = k.msg;
      const seq = useSavedSeqs ? savedSeqs[i]! : (room.nextMsgSeq += 1);
      if (seq > room.nextMsgSeq) room.nextMsgSeq = seq;
      const prev = room.stored.get(k.msg.id);
      if (prev) removeFromSummary(summary, prev);
      const msg: WebMessage = { ...rest, ...(g !== this.startedAt ? { g } : {}), buttons: [] };
      const rec: Stored = { text: k.text, msg, seq };
      room.stored.set(k.msg.id, rec);
      addToSummary(summary, rec);
    }
    room.msgCount = Math.max(room.msgCount, summary.newsCount);
    return summary;
  }

  /**
   * Release message bodies of idle topics back to disk, keeping only their summaries and lightweight
   * room metadata. Returns the number of topics unloaded.
   */
  unloadIdle(now = Date.now()): number {
    if (!this.transcripts?.loadTopic) return 0;
    let count = 0;
    for (const [topicId, room] of [...this.rooms]) {
      if (!this.canUnload(topicId, room, now)) continue;
      this.unloadTopic(topicId, room);
      count += 1;
    }
    return count;
  }

  private isWatched(topicId: string): boolean {
    for (const client of this.clients) {
      if (client.topics.has(topicId)) return true;
    }
    return false;
  }

  private canUnload(topicId: string, room: Room, now: number): boolean {
    if (this.unloaded.has(topicId) || room.stored.size === 0 || !room.persisted) return false;
    if (!this.topics.has(topicId) || room.lastUsedAt <= 0 || now - room.lastUsedAt < IDLE_UNLOAD_MS) return false;
    if (this.isWatched(topicId) || this.hasUnsettledDiskState(topicId)) return false;
    if (hasPendingRoomWork(room) || hasLiveInteractiveContent(room)) return false;
    return true;
  }

  private hasUnsettledDiskState(topicId: string): boolean {
    return (
      this.unsaved.has(topicId) ||
      this.writing.has(topicId) ||
      this.writeFailed.has(topicId) ||
      this.damagedTranscripts.has(topicId)
    );
  }

  private unloadTopic(topicId: string, room: Room): void {
    if (canDropEmptyRoom(room)) {
      this.rooms.delete(topicId);
      this.unloaded.add(topicId);
      return;
    }
    const seqs = new Uint32Array(room.stored.size);
    let i = 0;
    for (const rec of room.stored.values()) {
      seqs[i] = rec.seq;
      i += 1;
    }
    room.unloadedSeqs = seqs;
    room.stored.clear();
    this.unloaded.add(topicId);
  }

  /** Note that a topic's ring changed; it is written within `KEEP_MS`. */
  private keep(topicId: string): void {
    if (!this.transcripts || !this.topics.has(topicId) || this.unloaded.has(topicId)) return;
    this.unsaved.add(topicId);
    if (this.keepTimer) return;
    this.keepTimer = setTimeout(() => this.writeKept(), KEEP_MS);
    // Never what keeps the process alive; `dispose` writes whatever is still pending.
    this.keepTimer.unref();
  }

  /**
   * Hand every topic changed since the last write to the store.
   *
   * What is handed over is a snapshot — a copy of each message object, whose nested values the room
   * replaces rather than edits — so the store can serialise it across several turns of the event
   * loop while the topic goes on changing (see `diskTranscriptStore`). `now` is the exit path:
   * written before this returns, along with anything still on its way to disk.
   */
  private writeKept(now = false): void {
    if (this.keepTimer) clearTimeout(this.keepTimer);
    this.keepTimer = null;
    const store = this.transcripts;
    if (!store) return;
    const due = now ? new Set([...this.unsaved, ...this.writing.keys()]) : this.unsaved;
    for (const topicId of due) {
      const room = this.rooms.get(topicId);
      if (!room || !this.topics.has(topicId) || this.unloaded.has(topicId)) continue;
      const kept = [...room.stored.values()].map((s) => ({ text: s.text, msg: { ...materialize(s), g: s.msg.g ?? this.startedAt } }));
      if (now) {
        store.saveNow(topicId, kept);
        continue;
      }
      const written = Promise.resolve(store.save(topicId, kept)).then(
        (ok) => ok !== false,
        () => false
      );
      this.writing.set(topicId, written);
      void written.then((ok) => {
        if (this.writing.get(topicId) !== written) return;
        this.writing.delete(topicId);
        if (ok) {
          this.writeFailed.delete(topicId);
          const current = this.rooms.get(topicId);
          if (current) current.persisted = true;
        } else {
          this.writeFailed.add(topicId);
        }
      });
    }
    this.unsaved.clear();
    if (now) this.writing.clear();
  }

  private forgetKept(topicId: string): void {
    this.unsaved.delete(topicId);
    this.writing.delete(topicId);
    this.writeFailed.delete(topicId);
    this.transcripts?.drop(topicId);
  }

  /** Send everything being held, write what topics have not, and stop every timer. Called on shutdown. */
  dispose(): void {
    if (this.idleTimer) clearInterval(this.idleTimer);
    this.idleTimer = null;
    for (const [topicId, room] of this.rooms) this.flush(room, topicId);
    this.writeKept(true);
    if (this.downloadsTimer) this.writeDownloads();
    this.topics.save();
    if (this.liveTimer) clearInterval(this.liveTimer);
    this.liveTimer = null;
    for (const t of this.notifyTimers.values()) clearTimeout(t);
    this.notifyTimers.clear();
    // After the flush above, which emits every held edit and so arms it again.
    this.cancelTopics();
    this.roomListeners.topic.clear();
    this.roomListeners.message.clear();
    this.roomListeners.turn.clear();
  }

  // ── Inbound (page → daemon) ────────────────────────────────────────────────

  onMessage(handler: (m: InboundMessage) => void): void {
    this.onMsg = handler;
  }

  onButton(handler: (ev: ButtonInteraction) => void): void {
    this.onBtn = handler;
  }

  onHumanActivity(handler: (ev: { source: string; platform: string; actorId?: string }) => void): void {
    this.onActivity = handler;
  }

  recordHumanActivity(kind: 'pointer' | 'keyboard' | 'touch' | 'scroll' | 'topic'): void {
    this.onActivity?.({ source: `webui:${kind}`, platform: this.instance.id });
  }

  /**
   * The operator sent something. Echo it into the topic, then hand it to the daemon.
   *
   * Idempotent on `nonce`, which is what lets the page retry a request that timed out on a bad
   * link. Without it the honest choices are "retry and risk sending twice" or "do not retry",
   * and both are worse than remembering 64 strings.
   */
  submit(req: SendRequest, locale?: string): 'accepted' | 'duplicate' | 'unknown-topic' {
    if (!this.topics.has(req.topic)) return 'unknown-topic';
    const existingRoom = this.rooms.get(req.topic);
    if (existingRoom) existingRoom.lastUsedAt = Date.now();
    if (locale) this.locale = normalizeLocale(locale) ?? this.locale;
    if (this.claimNonce(req.nonce)) return 'duplicate';
    const attachments = (req.files ?? []).map(toAttachment);
    const text = req.text.trim();
    // The inbound gate drops an empty message anyway; stopping here keeps an accidental Enter
    // from appearing in the transcript as a blank bubble the agent never saw.
    if (!text && attachments.length === 0) return 'accepted';
    this.deliverSubmit(req, attachments, text, locale);
    return 'accepted';
  }

  private claimNonce(nonce: string | undefined): boolean {
    if (nonce === undefined) return false;
    if (this.nonces.has(nonce)) return true;
    if (this.nonces.size >= MAX_NONCES) {
      const oldest = this.nonces.values().next().value;
      if (oldest !== undefined) this.nonces.delete(oldest);
    }
    this.nonces.add(nonce);
    return false;
  }

  private deliverSubmit(
    req: SendRequest,
    attachments: Array<NonNullable<InboundMessage['attachments']>[number]>,
    text: string,
    locale?: string
  ): void {
    const linked = this.linkedFiles(text);
    const shown = [...attachments, ...linked];
    const quiet = req.quiet === true && attachments.length === 0 && req.text.trim() === '/setting';
    const id = this.nextId();
    const at = Date.now();
    const inbound: InboundMessage = {
      conversation: this.conversation(req.topic),
      platformType: 'webui',
      messageId: id,
      content: req.text,
      timestamp: at,
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(linked.length > 0 ? { linkedFiles: linked, linkedText: unlinked(req.text, linked) } : {}),
      authorIsBot: false,
      ...(locale ? { locale } : {}),
      ...(req.immediate ? { immediate: true } : {}),
    };
    if (!this.channelAllowed(inbound.conversation)) {
      if (!quiet) this.recordWithId(id, req, shown);
      console.log(`[webui] "${this.instance.id}": dropped a message — chat.channels does not list ${CHANNEL}/${req.topic}`);
      return;
    }
    const room = this.roomOf(req.topic);
    if (!quiet) {
      room.pendingDrafts.set(id, { req, attachments: shown, at });
      while (room.pendingDrafts.size > MAX_PENDING_DRAFTS) {
        const oldest = room.pendingDrafts.keys().next().value;
        if (oldest !== undefined) room.pendingDrafts.delete(oldest);
      }
    }
    console.log(`[in] ${describeConversation(inbound.conversation)} @${OWNER}: ${text.slice(0, 50).replace(/\n/g, ' ')}${filesNote(shown.length, linked.length)}`);
    this.handOver(req.topic, inbound, () => {
      const heldInPending = !quiet && room.pending.some((p) => p.id === id);
      if (!quiet && !heldInPending && room.pendingDrafts.delete(id)) {
        this.recordWithId(id, req, shown);
      }
    });
    this.dirCache.delete(req.topic);
  }

  /**
   * Give the daemon a message, then `record` it. A command is answered before this returns, and only
   * then is it known whether the message goes into the transcript or waits in `pending`: so what the
   * gateway posts meanwhile is held, and goes in below it.
   */
  private handOver(topicId: string, inbound: InboundMessage, record: () => void): void {
    const room = this.roomOf(topicId);
    const behind: NonNullable<Room['behind']> = (room.behind = []);
    try {
      this.onMsg?.(inbound);
      record();
    } finally {
      delete room.behind;
      for (const { msg, text, buttonsOnly } of behind) {
        // Not older than the message above it: the page drops a kept topic whose times go back (cache.ts `messagesOf`).
        msg.at = Date.now();
        this.place(topicId, msg, text, buttonsOnly);
      }
    }
  }

  /** The files this page serves that a person's text links to, each once. A link it no longer serves stays words. */
  private linkedFiles(text: string): NonNullable<InboundMessage['attachments']> {
    const tokens = linkedTokens(text).filter((t) => this.downloads.has(t));
    if (tokens.length > MAX_LINKED_FILES) {
      console.warn(`[webui] "${this.instance.id}": a message links to ${tokens.length} files; only the first ${MAX_LINKED_FILES} go with it`);
    }
    return tokens.slice(0, MAX_LINKED_FILES).map((token) => {
      const { name } = this.downloads.get(token)!;
      return { type: inlineImageType(name) ? 'image' : 'file', url: `f/${token}`, name };
    });
  }

  /** A person's message as the page shows it: a linked picture is drawn from where it already is. */
  private bodyOf(req: SendRequest, files: NonNullable<InboundMessage['attachments']>): string {
    const linked = files.flatMap((f) => (f.type === 'image' && f.name && f.url.startsWith('f/') ? [{ name: f.name, url: f.url }] : []));
    return renderBody(shownText(req.text, files), files, [...this.keepPictures(req.files ?? []), ...linked]);
  }

  private recordWithId(
    id: string,
    req: SendRequest,
    attachments: Array<NonNullable<InboundMessage['attachments']>[number]>
  ): void {
    if (this.topics.seed(req.topic, titleText(req.text, attachments))) this.announceTopics();
    const room = this.roomOf(req.topic);
    const rewindTurn = room.pendingRewindTurns.get(id);
    if (rewindTurn !== undefined) room.pendingRewindTurns.delete(id);
    this.post(
      req.topic,
      {
        own: true,
        html: this.bodyOf(req, attachments),
        ...(req.nonce !== undefined ? { nonce: req.nonce } : {}),
        ...(rewindTurn !== undefined ? { rewindTurn } : {}),
      },
      req.text,
      id
    );
  }

  /**
   * A button was clicked.
   *
   * The message id is checked against the topic's ring before it is forwarded: it arrives from
   * the page, and the daemon's click handlers go on to EDIT the message it names, so an id
   * nothing here holds is a stale tab or a hand-made request and neither should reach a writer.
   */
  click(req: ClickRequest, locale?: string): boolean {
    if (!this.topics.has(req.topic) || !this.ensureLoaded(req.topic).stored.has(req.messageId)) return false;
    if (locale) this.locale = normalizeLocale(locale) ?? this.locale;
    this.onBtn?.({
      conversation: this.conversation(req.topic),
      messageId: req.messageId,
      buttonId: req.buttonId,
      ...(req.value !== undefined ? { value: req.value } : {}),
      ...(req.form !== undefined ? { form: req.form } : {}),
      ...(locale ? { locale } : {}),
    });
    // A tap moves a topic as typing does (a `/cd` or `/agent` menu pick), so the same as `submit`.
    this.dirCache.delete(req.topic);
    return true;
  }

  /** Replay for `fleetherd fetch-messages`, oldest first, in the shape history has. */
  history(topicId: string, opts: { limit?: number; before?: string }): InboundMessage[] {
    const room = this.ensureLoadedIfPresent(topicId);
    const all = room ? [...room.stored.values()] : [];
    const cut = opts.before ? all.findIndex((s) => s.msg.id === opts.before) : -1;
    const upto = cut >= 0 ? all.slice(0, cut) : all;
    const limited = opts.limit !== undefined ? upto.slice(-opts.limit) : upto;
    return limited.map((s) => {
      const attachments = publishedFiles(s.msg);
      return {
        conversation: this.conversation(topicId),
        platformType: 'webui',
        messageId: s.msg.id,
        content: s.msg.kind === 'tools' ? withoutThoughts(s.text) : s.text,
        timestamp: s.msg.at,
        authorIsBot: !s.msg.own,
        ...(attachments.length ? { attachments } : {}),
      };
    });
  }

  // ── Internals ──────────────────────────────────────────────────────────────

  /**
   * Keep each picture the operator sent and publish it, so their message can show what it showed
   * the agent instead of a file name.
   *
   * It has to be kept HERE: the page drops the bytes once they are sent (they are base64 in a
   * request body, not something to put in its transcript cache), and the copy the daemon saves for
   * the agent is written later, by the turn, and named for the agent. Pictures only, by the same
   * closed list that decides what may be served as itself (`inlineImageType`); anything else stays
   * a name, as before.
   */
  private keepPictures(files: NonNullable<SendRequest['files']>): Array<{ name: string; url: string }> {
    const store = this.uploads;
    if (!store) return [];
    return files
      .filter((f) => inlineImageType(f.name) !== undefined)
      .map((f) => {
        const { path, ready } = store.save(f.name, f.data);
        return { name: f.name, url: this.publish(path, f.name, { ready }) };
      });
  }
  private roomOf(topicId: string): Room {
    let room = this.rooms.get(topicId);
    if (!room) {
      room = {
        stored: new Map(),
        nextMsgSeq: 0,
        typing: false,
        typingSince: null,
        seq: 0,
        backlog: [],
        queue: [],
        timer: null,
        holdUntil: 0,
        msgCount: this.summaries.get(topicId)?.newsCount ?? 0,
        awaiting: new Set(),
        pending: [],
        pendingDrafts: new Map(),
        pendingRewindTurns: new Map(),
        lastUsedAt: 0,
        persisted: false,
      };
      this.rooms.set(topicId, room);
    }
    return room;
  }

  private storeMessage(topicId: string, room: Room, msg: WebMessage, text: string, buttonsOnly: boolean): void {
    const summary = this.summaryOf(topicId);
    let recomputeMax = false;
    if (room.stored.size >= MAX_MESSAGES) {
      const oldest = room.stored.keys().next().value;
      if (oldest !== undefined) {
        const evicted = room.stored.get(oldest);
        room.stored.delete(oldest);
        if (evicted && removeFromSummary(summary, evicted)) recomputeMax = true;
        // A question that aged out of the ring is off screen, so it no longer holds the topic in
        // "waiting for you" — the buttons went with it.
        room.awaiting.delete(oldest);
      }
    }
    room.nextMsgSeq += 1;
    const prev = room.stored.get(msg.id);
    if (prev && removeFromSummary(summary, prev)) recomputeMax = true;
    const rec: Stored = { msg, text, seq: room.nextMsgSeq, ...(buttonsOnly ? { buttonsOnly: true } : {}) };
    room.stored.set(msg.id, rec);
    addToSummary(summary, rec);
    if (recomputeMax) recomputeMaxSeqId(summary, room.stored.values());
  }

  private withOwnSummary(topicId: string, rec: Stored, mutate: () => void): void {
    if (!rec.msg.own) {
      mutate();
      return;
    }
    const summary = this.summaryOf(topicId);
    removeFromSummary(summary, rec);
    mutate();
    materialize(rec);
    addToSummary(summary, rec);
  }

  private summaryOf(topicId: string): TranscriptSummary {
    let summary = this.summaries.get(topicId);
    if (!summary) {
      summary = emptySummary();
      this.summaries.set(topicId, summary);
    }
    return summary;
  }

  /** Read-only view of one topic's maintained transcript summary. */
  topicSummary(topicId: string): Readonly<TranscriptSummary> | undefined {
    return this.summaries.get(topicId);
  }

  private nextId(): string {
    this.seqId += 1;
    return `w${this.seqId}`;
  }

  private mustFind(room: Room, id: string, op: string): Stored {
    const rec = room.stored.get(id);
    if (rec) return rec;
    // MessageNotEditableError, specifically: it means "this message will never accept another
    // edit", which is exactly true of one the ring has evicted. StreamBuffer answers it by
    // sealing and continuing in a fresh message; a silent success would instead have it record
    // text as delivered that nobody can see.
    throw new MessageNotEditableError(`[webui] cannot ${op} message ${id}: it is no longer on screen`);
  }

  private conversation(topicId: string): ConversationRef {
    // `kind: 'direct'` even though a lane is set, and that is load-bearing rather than lazy:
    // with `'thread'` the inbound gate would fall through to its mention requirement, and a
    // brand-new topic — no DM, no active session, no @ — would have its FIRST message silently
    // dropped. A DM that has lanes is a shape the gateway already knows (a Telegram DM topic).
    return { platform: this.instance.id, channel: CHANNEL, thread: topicId, kind: 'direct', user: OWNER };
  }

  private channelAllowed(ref: ConversationRef): boolean {
    const allow = this.instance.chat.channels;
    return allow.length === 0 || addressListed(allow, addressOf(ref));
  }
}

/**
 * The part of a topic list the liveness poll is allowed to redraw for.
 *
 * Only the three derived states the switcher paints a dot from, deliberately: the poll must not
 * notice a title, an order or an unread count, because whatever changed those already announced.
 */
/**
 * What a topic asks of the operator: its stage, except that a sub-agent's topic (one with a parent)
 * asks only with a question of its own. Its reply and its failures go to the agent that opened it
 * (daemon/delegation.ts), which says what comes of them; notifying for them as well would have the
 * operator read every sub-agent's reply after all, which is the reading a parent agent is there to do.
 * The page's Needs-you list applies the same rule (page.ts needsYou).
 */
/** Several sources' tasks as one view: every live one, and the latest to end first, as many as the page keeps. */
function mergeBackgroundViews(views: readonly BackgroundTasksView[]): BackgroundTasksView {
  if (views.length === 1) return views[0]!;
  return {
    tasks: views.flatMap((v) => v.tasks),
    settled: views
      .flatMap((v) => v.settled)
      .sort((a, b) => (b.endedAt ?? b.lastAt) - (a.endedAt ?? a.lastAt))
      .slice(0, MAX_SETTLED_SHOWN),
  };
}

/** How a subagent's task ended; undefined for any other task, or one still going. */
function subagentEndOf(t: BackgroundTask): SubagentEnd | undefined {
  if (t.kind !== 'agent' || t.endedAt === undefined || t.state === 'running' || t.state === 'paused') return undefined;
  return { state: t.state, ms: Math.max(0, t.endedAt - t.startedAt) };
}

/** Ended tasks shown at once across sources; one source keeps at most this many itself (core MAX_SETTLED_TASKS). */
const MAX_SETTLED_SHOWN = 20;

/** How many background tasks the daemon last said are still going in a room. */
function liveTasksOf(room: Room | undefined): number {
  return room?.bg?.tasks.length ?? 0;
}

export function operatorStage(t: Pick<Topic, 'stage' | 'parent'>): TopicStage {
  const stage = t.stage ?? 'idle';
  return t.parent !== undefined && stage !== 'answer' && needsPerson(stage) ? 'idle' : stage;
}

type Standing = Pick<Topic, 'line' | 'asks' | 'decide'> & { stage: TopicStage };

interface PendingAsk {
  permission: boolean;
  form: boolean;
  text: string;
  /** The options to pick from, or the names of what a form has filled in. */
  wants: string;
}

/** How long a notification's body may be: what a phone shows of one unfolded. */
const NOTICE_CHARS = 240;

function oneLine(text: string): string {
  return failureLine(text, NOTICE_CHARS);
}

/** Whether anything below a topic is still at work or waiting on the operator. */
function busyBelow(id: string, topics: readonly Topic[], seen = new Set([id])): boolean {
  return topics.some((t) => {
    if (t.parent !== id || seen.has(t.id)) return false;
    seen.add(t.id);
    return Boolean(t.running || t.asking || t.bg) || busyBelow(t.id, topics, seen);
  });
}

/**
 * Whether a topic is still worth a notification once NOTIFY_GRACE_MS is up. A proposal read
 * meanwhile keeps its place in the list and says no more; a reply given while the sub-agents under
 * it still run is not the end of anything, and the turn their reports start will notify.
 */
function worthNotifying(t: Topic, topics: readonly Topic[]): boolean {
  const stage = operatorStage(t);
  if (stage === 'decide') return (t.seenAt ?? 0) < (t.outcome?.at ?? 0);
  if (stage === 'review') return !busyBelow(t.id, topics);
  return needsPerson(stage);
}

/**
 * What a notification says: the title names what is asked of the person and where, the body is the
 * thing itself. No buttons on any of them, and a permission request above all: approving a command
 * takes the card that shows it whole.
 */
export function noticeOf(
  t: Pick<Topic, 'title' | 'parent' | 'stage' | 'line' | 'outcome'>,
  ask: PendingAsk | undefined,
  locale: Locale = 'en'
): Pick<TopicNotice, 'title' | 'body'> {
  const titled = (key: Parameters<typeof tSettings>[1]): string => tSettings(locale, key, { topic: t.title || 'Untitled' });
  switch (operatorStage(t)) {
    case 'answer': {
      // No message asks it: an iteration's question or its pause, which only its row says.
      if (!ask) return { title: titled('push.decide'), body: oneLine(t.line ?? '') };
      if (ask.permission) return { title: titled('push.permission'), body: ask.text };
      return { title: titled(ask.form ? 'push.form' : 'push.question'), body: oneLine(`${ask.text}${ask.wants ? ` (${ask.wants})` : ''}`) };
    }
    case 'decide':
      return { title: titled('push.decide'), body: t.line ?? '' };
    case 'failed': {
      const reason = t.outcome?.reason;
      const named = reason && reason !== 'other' ? describeFailureReason(reason, locale) : t.line;
      return { title: titled('push.failed'), body: named ?? '' };
    }
    default:
      return { title: titled('push.finished'), body: t.line ?? '' };
  }
}

/**
 * Whether a button id belongs to an operator control menu rather than a question.
 *
 * Menus opened by the operator (/cd, /model, /effort, /agent, /setting, scheduled tasks,
 * and command pickers) are controls for their own next step, not questions blocking the agent.
 * So are a failed turn's Retry buttons: the topic is already listed as failed, and reading it as a
 * question would say the agent is waiting on an answer when nothing is running at all.
 */
export function isControlMenuButton(id: string): boolean {
  return (
    parseWorkdirButtonId(id) !== null ||
    parseModelButtonId(id) !== null ||
    parseEffortButtonId(id) !== null ||
    parseAgentButtonId(id) !== null ||
    parseSettingButtonId(id) !== null ||
    parseScheduleButtonId(id) !== null ||
    parsePickButtonId(id) !== null ||
    parseRetryButtonId(id) !== null
  );
}

/**
 * Whether a message is an operator control menu rather than a question.
 *
 * Fails safe: when buttons are present, every button must be a recognized control menu button,
 * even on a settings screen message. An ask or unrecognized button treats the message as a question.
 */
export function isControlMenu(msg: WebMessage): boolean {
  if (msg.buttons.length === 0) return msg.settings !== undefined || msg.workdir !== undefined;
  return msg.buttons.every((b) => isControlMenuButton(b.id));
}

/** Build a `TranscriptSummary` from `Kept[]` using the same last-write-wins id deduplication as `room.stored`. */
function summarizeKept(kept: readonly Kept[]): TranscriptSummary {
  const summary = emptySummary();
  const seen = new Map<string, Kept>();
  for (const k of kept) {
    const prev = seen.get(k.msg.id);
    if (prev) removeFromSummary(summary, prev);
    seen.set(k.msg.id, k);
    addToSummary(summary, k);
  }
  return summary;
}

function hasPendingRoomWork(room: Room): boolean {
  return (
    room.typing ||
    (room.bg?.tasks.length ?? 0) > 0 ||
    room.behind !== undefined ||
    room.pending.length > 0 ||
    room.pendingDrafts.size > 0 ||
    room.pendingRewindTurns.size > 0 ||
    room.queue.length > 0 ||
    room.timer !== null
  );
}

function hasLiveInteractiveContent(room: Room): boolean {
  if (room.awaiting.size > 0) return true;
  for (const rec of room.stored.values()) {
    const m = rec.msg;
    if (m.buttons.length > 0 || m.settings !== undefined || m.workdir !== undefined) return true;
    if (m.g === undefined && (m.ask?.state === 'open' || m.pluginCard?.state === 'open')) return true;
  }
  return false;
}

function isContiguousSeq(stored: Map<string, Stored>): boolean {
  let expected = 1;
  for (const rec of stored.values()) {
    if (rec.seq !== expected) return false;
    expected += 1;
  }
  return true;
}

function canDropEmptyRoom(room: Room): boolean {
  return (
    room.seq === 0 &&
    room.backlog.length === 0 &&
    room.nextMsgSeq === room.stored.size &&
    room.status === undefined &&
    room.bg === undefined &&
    room.subagentEnds === undefined &&
    room.asksKey === undefined &&
    isContiguousSeq(room.stored)
  );
}

/**
 * Backlog entries as events to send: each message as the room holds it now, and none for one the
 * room no longer has. Whatever takes a message out of the room is followed by an event of its own,
 * so the last entry is never one of those left out and the replay still ends on the room's number.
 */
function withBodies(room: Room, entries: readonly BacklogEntry[]): Array<{ seq: number; ev: WebEvent }> {
  const out: Array<{ seq: number; ev: WebEvent }> = [];
  for (const { seq, ev } of entries) {
    if (ev.t !== 'msg') {
      out.push({ seq, ev });
      continue;
    }
    const rec = room.stored.get(ev.id);
    if (rec) out.push({ seq, ev: { t: 'msg', msg: materialize(rec), ...(ev.seq !== undefined ? { seq: ev.seq } : {}) } });
  }
  return out;
}

/**
 * Fold a replay down to one event per message, at the place the message first appeared.
 *
 * A message being streamed is re-emitted on every flush, so a topic that was being answered when
 * the stream dropped has up to `MAX_BACKLOG` entries for the same message, each filled in with the
 * body the room holds now (`withBodies`). Replaying them all would send that body once per flush,
 * on a link that just proved it is weak. What the page needs is that body once.
 *
 * The rules, and why each one:
 * - Only `msg` events are folded, by `msg.id`; everything else (a deletion, a reaction, typing)
 *   is an event in its own right and keeps its place and order.
 * - The survivor stays where the message FIRST appeared, because a later non-message event may
 *   describe it (`del`, a reaction) and moving it below that event would apply it out of order.
 * - It carries the content of its LAST entry, which is what the room holds now, and stays new when
 *   its first entry was: a message posted and edited in the gap is one the page has never had.
 * - The last event sent carries the newest number in the replay. The page takes its resume point
 *   from the SSE id of the last event it received, and a folded message is no longer at the end:
 *   without this, resuming right after a replay would ask for events the page already has, or
 *   worse, sit on a number below the room's and look caught up while it is not. Ids only ever
 *   move forward here — the survivor keeps its first number and the tail is raised, never lowered.
 */
export function mergeReplay(entries: ReadonlyArray<{ seq: number; ev: WebEvent }>): Array<{ seq: number; ev: WebEvent }> {
  const out: Array<{ seq: number; ev: WebEvent }> = [];
  const seen = new Map<string, number>();
  for (const entry of entries) {
    if (entry.ev.t === 'msg') {
      const at = seen.get(entry.ev.msg.id);
      const first = at === undefined ? undefined : out[at];
      if (at !== undefined && first?.ev.t === 'msg') {
        // Same place, newest body: the message as the room holds it, without a second copy.
        out[at] = { ...first, ev: { ...first.ev, msg: entry.ev.msg } };
        continue;
      }
      seen.set(entry.ev.msg.id, out.length);
    }
    out.push(entry);
  }
  const newest = entries[entries.length - 1]?.seq;
  const tail = out[out.length - 1];
  if (tail && newest !== undefined && tail.seq !== newest) out[out.length - 1] = { ...tail, seq: newest };
  return out;
}

/**
 * The order the page will put its list in after applying a `topic-rows` event, worked out the way
 * the page does it (`applyRows` in page.ts): the order it held, less what went, with any new topic
 * after the rest in the order it was listed, then sorted by `lastAt`, newest first, stable. The two
 * must stay the same algorithm — when this one and the store's order disagree the event carries the
 * order outright, so a drift costs bytes, never a wrong sidebar.
 */
export function derivedOrder(held: readonly string[], topics: readonly Topic[]): string[] {
  const byId = new Map(topics.map((t) => [t.id, t]));
  const ids = held.filter((id) => byId.has(id));
  const known = new Set(ids);
  for (const t of topics) if (!known.has(t.id)) ids.push(t.id);
  const at = (id: string): number => byId.get(id)?.lastAt ?? 0;
  return ids
    .map((id, i) => ({ id, i }))
    .sort((a, b) => at(b.id) - at(a.id) || a.i - b.i)
    .map((x) => x.id);
}

function flagsOf(topics: Topic[]): string {
  // The directory and the agent too, so the poll is also what corrects a row whose move landed after
  // the announcement that followed it (a `/cd` on a host lists the directory over the link first):
  // both are memoised for DIR_TTL_MS, shorter than the poll, so each poll reads them fresh.
  return topics
    .map(
      (t) =>
        `${t.id}${t.live ? 'L' : ''}${t.asking ? 'A' : ''}${t.running ? 'R' : ''}${t.dir ? `@${t.dir.host ?? ''}:${t.dir.path}` : ''}${t.agent ? `=${t.agent.id}${t.agent.canFork === false ? '!f' : t.agent.canFork === true ? '+f' : ''}${t.agent.reconnect ? '+r' : ''}` : ''}`
    )
    .join(',');
}

const UNESCAPES: Readonly<Record<string, string>> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" };

/** `escapeHtml` undone, for a name read back out of html this file wrote. */
function unescapeHtml(text: string): string {
  return text.replace(/&(?:amp|lt|gt|quot|#39);/g, (e) => UNESCAPES[e] ?? e);
}

type FilesOf = NonNullable<InboundMessage['attachments']>;

/** A text without its links to those of `files` it brought by link (`WebRoom.linkedFiles`). */
function unlinked(text: string, files: FilesOf): string {
  return withoutLinks(text, (token) => files.find((f) => f.url === `f/${token}`)?.name);
}

/** What the page shows of a message. A command is shown as typed: `/btw` hands its links on as words. */
const shownText = (text: string, files: FilesOf): string => (text.trimStart().startsWith('/') ? text : unlinked(text, files));

/** What a topic is named by: nobody knows a file by its link. */
const titleText = (text: string, files: FilesOf): string => shownText(text, files) || (text.trim() ? files.map((f) => f.name ?? '').join(' ') : '');

function filesNote(all: number, linked: number): string {
  if (all === 0) return '';
  return ` (+${all} file${all === 1 ? '' : 's'}${linked > 0 ? `, ${linked} by link` : ''})`;
}

/**
 * The files a message shows, as `fetch-messages` lists attachments: the one an agent sent, and the
 * pictures the person sent (`keepPictures`, drawn by `renderBody` as `img.shot`). Their URLs are the
 * page-relative `f/<token>` the page itself uses — reachable only through the page's login, which is
 * why `fetch-file` exists.
 */
function publishedFiles(msg: WebMessage): NonNullable<InboundMessage['attachments']> {
  const out: NonNullable<InboundMessage['attachments']> = [];
  if (msg.file) out.push({ type: msg.file.image ? 'image' : 'file', url: msg.file.url, name: msg.file.name });
  for (const m of msg.html.matchAll(/<img class="shot" src="(f\/[0-9a-f]{32})" alt="([^"]*)"/g)) {
    out.push({ type: 'image', url: m[1]!, name: unescapeHtml(m[2]!) });
  }
  return out;
}

/** A browser upload, as the attachment pipeline wants it. */
function toAttachment(file: { name: string; mime: string; data: string }): NonNullable<InboundMessage['attachments']>[number] {
  return {
    // `audio` for the page's own voice recordings (and any uploaded audio file): it is what makes a
    // recording sent on its own a voice message the daemon transcribes (see core/voice.ts).
    type: file.mime.startsWith('image/') ? 'image' : file.mime.startsWith('audio/') ? 'audio' : 'file',
    // A `data:` URL, the shape `adapter-telegram` already hands over for every inbound photo —
    // so `daemon/attachment-io.ts` has a branch for it, and the SSRF guard it would otherwise
    // apply has nothing to act on (no host to resolve, no request to make). Writing the bytes
    // to a temp file and passing `file://` was the obvious alternative and is refused outright
    // by that same guard, which admits http(s) only.
    url: `data:${file.mime || 'application/octet-stream'};base64,${file.data}`,
    name: file.name,
    ...(file.mime ? { mime: file.mime } : {}),
  };
}

/**
 * The operator's own message: their text verbatim, the pictures they sent, and a line naming
 * whatever they attached.
 *
 * Verbatim, NOT through `renderWebMarkdown` the way the agent's side is. What the operator
 * typed is a prompt, and a prompt is the one text on this page whose exact characters matter:
 * it is what the agent received, and this echo is where you check that. Rendering it swallowed
 * the difference — a list written "1. … 2. …" and interrupted by a line the parser did not read
 * as an item came back "1. … 1. …", so the transcript disagreed with the compose box about what
 * had been sent. Every other platform in this directory shows the user's own message as their
 * client typed it; this is that same behaviour, arrived at from a bug report.
 *
 * `escapeHtml` still runs, and must: verbatim means the characters, not the markup.
 *
 * A picture is an `img.shot` — the class the page already opens full-screen on a tap and hides
 * when it 404s — and its name chip stays below it either way. That chip is what is left once the
 * download table forgets the file or a restart empties it, exactly as with a picture the agent sent.
 */
function renderBody(
  text: string,
  attachments: ReadonlyArray<{ name?: string }>,
  shots: ReadonlyArray<{ name: string; url: string }> = []
): string {
  const body = `<div class="raw">${escapeHtml(text)}</div>`;
  if (attachments.length === 0) return body;
  const pictures = shots.length
    ? `<div class="shots">${shots
        .map((s) => `<img class="shot" src="${escapeHtml(s.url)}" alt="${escapeHtml(s.name)}" loading="lazy">`)
        .join('')}</div>`
    : '';
  const names = attachments.map((a) => `<span class="chip">${escapeHtml(a.name ?? 'file')}</span>`).join('');
  return `${body}${pictures}<div class="files">${names}</div>`;
}

/** One agent's starting folder, listed afresh; undefined when it failed or took past `LAUNCH_LIST_WAIT_MS`. */
async function listRoot(
  browse: (ref: ConversationRef, opts: { agent: string; atRoot: true; refresh: true }) => Promise<WorkdirBrowseResult>,
  ref: ConversationRef,
  agent: string
): Promise<WorkdirScreen | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), LAUNCH_LIST_WAIT_MS);
  });
  try {
    const res = await Promise.race([browse(ref, { agent, atRoot: true, refresh: true }).catch(() => undefined), late]);
    return res?.ok && !res.screen.error ? res.screen : undefined;
  } finally {
    clearTimeout(timer);
  }
}

export { inlineImageType } from './file-kinds.js';
export { TopicStore, type Topic } from './topics.js';
function materialize(rec: Stored): WebMessage {
  if (rec.dirty) {
    rec.msg = { ...rec.msg, html: webMessageHtml(rec.msg.kind, rec.text, rec.msg.ask, rec.msg.pluginCard) };
    rec.dirty = false;
  }
  return rec.msg;
}

