// Web UI client entrypoint: services, WorkbenchShell, ContributionRegistry, 12 built-in plugins,
// SSE stream dispatch, login gate, and startup sequence.
// Bundled by `scripts/webui-client.mjs` into `dist/webui-assets/app-<hash>.js` with two build-time
// markers replaced before bundling with `clientIcons()` (`icons.ts`) and `CACHE_CORE` (`cache-script.ts`).

import type { BackgroundTasksView, OfflineMachine, PluginCard, PluginCardOpenView, SlashCommandSpec } from '../../../types.js';
import type { WebEvent, WebMessage, WebPendingAsk } from '../protocol.js';
import type { Topic } from '../topics.js';
import { countsAsNews } from '../unread.js';
import { Emitter } from './base/event.js';
import { TopicHistory } from './base/topic-history.js';
import type { ClientIconsBundle } from './build-markers.d.ts';
import { createCodeViewLoader } from './features/reader/index.js';
import { inlineCodeHtml as inl } from './features/settings/render.js';
import type { SettingsPluginBridge } from './features/settings/plugin.js';
import { createStatusNotifyBridge } from './features/status/notify-bridge.js';
import type { StatusNotifyBridge, StatusPluginError } from './features/status/types.js';
import { TERMINAL_TOGGLE_COMMAND } from './features/terminal/plugin.js';
import type { LocalBubbleMessage } from './features/topic/composer/index.js';
import { createDraftStore, NEW_TOPIC_DRAFT, NEW_TOPIC_KEY_PREFIX } from './features/topic/composer/drafts.js';
import { withCurrentWorkdir, type WorkdirMkdirRequest } from './components/workdirpicker/index.js';
import type { ComposerAttachment, ComposerTopicStatusBridge, DraftStore, UnsentStore } from './features/topic/composer/types.js';
import { createUnsentStore } from './features/topic/composer/unsent.js';
import {
  paintTopicEditorTexts,
  type TopicEditorElements,
  type TopicEditorHandle,
  type TopicEditorToolDescriptor,
} from './features/topic/editor/index.js';
import { LaunchCache, type LaunchSnapshot } from './features/topic/launch-cache.js';
import { stClock } from './features/topic/status/index.js';
import { offlineMarks } from './components/agentpicker/index.js';
import type { AskFormDrafts } from './features/topic/transcript/ask-form.js';
import type {
  HandoffAction,
  LaunchChoice,
  TranscriptDeps,
  TranscriptMessage,
  WorkdirScreen,
} from './features/topic/transcript/index.js';
import type { FilesPanelBookmark } from '../../workbench.js';
import { LOCAL_HOST } from './features/files/helpers.js';
import type { FilesPluginDeps, TopicAgentPlace } from './features/files/types.js';
import { xhrUpload } from './features/files/upload.js';
import { isBeforeLoaded, isRowCurrent, planStreamTopics, withinBacklog, type TopicSnapshotPayload } from './features/topics/index.js';
import type { HistoryReadResponse } from './features/history/helpers.js';
import { countWaiting, subtreeOf, waitingTopics } from './features/topics/tree.js';
import type { DraftTopic, ListView } from './features/topics/types.js';
import { createSkillSearchesSource } from './features/skills/searches-source.js';
import {
  CMD_GATEWAY_PLUGINS_OPEN_VIEW,
  parsePluginViewSoloQuery,
  type PluginViewDockAdapter,
} from './features/gateway-plugins/index.js';
import { applyDomI18n, getLocale, initLocale, onLocaleChange, setLocale, t as tr } from './i18n/index.js';
import { getTheme, setTheme } from './theme.js';
import type { ActivityContribution, TopicInfo, TopicToolContribution } from './plugins/api.js';
import { ChangedCounts } from './features/changes/changed-count.js';
import {
  createDefaultBuiltinPluginFactories,
  registerBuiltinPlugins,
  type BuiltinPluginsDeps,
} from './plugins/builtin.js';
import { PluginManager } from './plugins/host.js';
import { ExternalPluginLoader, type PluginLoadFailure } from './plugins/loader.js';
import { createExtrasLoader } from './plugins/lazy-extras.js';
import { ContributionRegistry, titleText, WebuiEventBus } from './plugins/registry.js';
import { createApiClient, pageFetch, post, setRequestListener, setUnauthorizedListener, type ApiClient } from './services/api.js';
import { readBootConfig, type BootConfig } from './services/boot.js';
import {
  collectCacheableMessages,
  createCacheService,
  type CacheCopy,
  type CacheCore,
  type CacheMessage,
  type CacheService,
} from './services/cache.js';
import { CommandRegistry } from './services/commands.js';
import { postUsage, usageName, UsageRecorder } from './services/usage.js';
import { KeybindingService } from './services/keybindings.js';
import { OverlayManager } from './services/overlays.js';
import { createReadsService, type ReadsService } from './services/reads.js';
import { createActivityService, type ActivityService } from './services/activity.js';
import { StorageService } from './services/storage.js';
import {
  applyTopicRows,
  createStreamClient,
  type StreamClient,
  type StreamEventPayload,
} from './services/stream.js';
import { mountWorkbench, type OpenEditorRequest, type WorkbenchShell } from './workbench/shell.js';
import { isSoloWindow, openSoloWindow, soloWindowTitle } from './workbench/solo-window.js';

const READER_OPEN_COMMAND = 'reader.open';
const READER_OPEN_IMAGE_COMMAND = 'reader.openImage';
const LOCAL_CACHE_WAIT_MS = 300;
/** How often an open page checks whether its launch snapshot is an hour old (`maybeRefreshLaunch`). */
const LAUNCH_CHECK_MS = 5 * 60_000;
const AUTO_FILL_TOP_BUFFER_PX = 240;
const MAX_AUTO_FILL_PAGES = 3;
/**
 * How long a change to the topics the stream follows in the background is left to settle before
 * it reopens: copies arrive a few at a time after a load, and each reopen is a round trip.
 */
const STREAM_PLAN_MS = 1000;
/** How long before a topic whose copy was not in the database is looked for there again. */
const WARM_RETRY_MS = 30_000;
/** How long an answer of `historyOf` is good for: until the page it was asked for has drawn it. */
const HISTORY_READ_MS = 10_000;

type TopicStatus = Extract<WebEvent, { t: 'status' }>['status'];
type TopicPending = Extract<WebEvent, { t: 'pending' }>['items'];

interface CacheCoreBundle extends CacheCore {
  readonly snapshotMsgs: (d: TopicSnapshotPayload) => CacheMessage[];
}

/**
 * A new topic the page shows before the server has given it an id (a draft): opened in the
 * background as soon as it is made, with what its launcher had then; what is chosen meanwhile goes
 * to the topic before anything is sent there (`applyLateChoices`).
 */
interface PendingTopic {
  /** What its row and what is typed in it go by until it has an id (`new-…`). */
  readonly key: string;
  readonly at: number;
  agent?: string;
  cwd?: string;
  /** Set while the server opens it (`openDraft`): every caller waits on the same answer. */
  opening?: Promise<string | null>;
  /** The server could not open it: its row says so, and the next send or tap on the row tries again. */
  failed?: boolean;
  /** A send from it is waiting for the id. */
  sending?: boolean;
  /** Thrown away, or left with nothing in it: a topic opened for it meanwhile is deleted. */
  dropped?: boolean;
}

interface TopicEditorSession {
  panelId: string;
  pinned: boolean;
  editor: TopicEditorHandle | null;
  topicId: string;
  data: Record<string, TranscriptMessage | undefined>;
  els: Record<string, HTMLElement | undefined>;
  synced: boolean;
  entering: boolean;
  stale: boolean;
  transcriptDamaged: boolean;
  launch: LaunchChoice | null;
  launchWdSeq: number;
  launchSetupTopic: string;
  launchSetupSeq: number;
  seedWorkdir: WorkdirScreen | null;
  /** A new topic drawn from the launcher cache, not opened on the server yet (topicId ''). */
  pending: PendingTopic | null;
  settleOnResume: boolean;
  enterToken: number;
  hasMore: boolean;
  oldestSeq: number;
  loadingOlder: boolean;
  /** Changes to messages not loaded yet that came while an older page was on its way: it may predate them. */
  olderChanges: WebMessage[] | null;
  olderError: boolean;
  autoFillPages: number;
  resumeHealAttempted: boolean;
}

interface AppState {
  topics: Topic[];
  topicsSynced: boolean;
  topic: string;
  focusedPanelId: string;
  epoch: number;
  epochConfirmed: boolean;
  offline: OfflineMachine[];
  commands: SlashCommandSpec[];
  /** Each topic's background tasks as last pushed (`bgtasks`, a sync's `bgtasks`, none in it being none); absent = not told yet. */
  readonly bgTasks: Map<string, BackgroundTasksView>;
  /** Each topic's agent status and queued messages as last pushed, shown in a pane or not. */
  readonly topicStatus: Map<string, TopicStatus>;
  readonly topicPending: Map<string, TopicPending>;
  readonly topicAsks: Map<string, readonly WebPendingAsk[]>;
  /** The topics the event stream was last opened on (`streamTopics`): the panes', then the ones it follows. */
  streamSet: string[];
  /** The daemon said it is restarting, and no event of the new run has arrived: copies resume nothing yet. */
  restarting: boolean;
  planTimer: ReturnType<typeof setTimeout> | undefined;
  /** When each topic was last looked for in the database to be followed (`warmTopics`). */
  readonly warmTried: Map<string, number>;
  readonly historyReads: Map<string, Promise<HistoryReadResponse>>;
  /** Topics the person deleted on this page: nobody is reading those any more. */
  readonly deletedHere: Set<string>;
  sessions: Map<string, TopicEditorSession>;
  sessionByRoot: WeakMap<HTMLElement, TopicEditorSession>;
  bootstrapped: boolean;
  creatingTopic: boolean;
  /** New topics without an id yet, newest first: each is a row in the list. */
  drafts: PendingTopic[];
  /** Topics + opened here: one left with nothing in it is deleted (`dropIfUnused`). */
  readonly freshTopics: Set<string>;
  readonly launchCache: LaunchCache;
  /** The launch snapshot being fetched (`refreshLaunch`), so asks made meanwhile share it. */
  launchFetch: Promise<boolean> | null;
  insertHandler: ((topicId: string, text: string) => boolean) | null;
  settingsBridge: SettingsPluginBridge | null;
  streamConnected: boolean;
  /** The topics that were on screen when the lists were last drawn (`syncOnScreen`). */
  onScreenSig: string;
  pendingJumpMsgId: string;
}

interface AppRuntime {
  readonly boot: BootConfig;
  readonly icons: ClientIconsBundle;
  readonly storage: StorageService;
  readonly draftStore: DraftStore;
  readonly unsentStore: UnsentStore;
  readonly overlays: OverlayManager;
  readonly commands: CommandRegistry;
  readonly keybindings: KeybindingService;
  readonly api: ApiClient;
  readonly changedCounts: ChangedCounts;
  readonly events: WebuiEventBus;
  readonly registry: ContributionRegistry;
  readonly shell: WorkbenchShell;
  readonly pluginManager: PluginManager;
  readonly cacheCore: CacheCoreBundle;
  readonly codeView: ReturnType<typeof createCodeViewLoader>;
  readonly updateEmitter: Emitter<boolean>;
  readonly externalPluginErrors: StatusPluginError[];
  readonly externalPluginErrorEmitter: Emitter<StatusPluginError>;
  readonly state: AppState;
  readonly gate: HTMLElement | null;
  readonly gateForm: HTMLFormElement | null;
  readonly secretInput: HTMLInputElement | null;
  readonly errEl: HTMLElement | null;
  readonly bootStatus: HTMLElement | null;
  readonly workbenchRoot: HTMLElement;
  readonly notifyBridge: StatusNotifyBridge;
  /** Records how the page is used; absent unless the gateway asks for it. */
  usage?: UsageRecorder;
  streamClient: StreamClient;
  cacheService: CacheService;
  readsService: ReadsService;
  activityService?: ActivityService;
  topicHistory?: TopicHistory;
  externalPluginsStarted: boolean;
  externalPluginLoader?: ExternalPluginLoader;
  /** The question `checkSignIn` has out, if any. */
  signInCheck?: object;
}

function loadCacheCore(): CacheCoreBundle {
  // eslint-disable-next-line @typescript-eslint/no-unused-expressions -- replaced at build time with CACHE_CORE
  __FH_CACHE_CORE__;
  return { STORE, cacheOpen, newer, cacheRecord, cachePut, cacheEvict, snapshotMsgs };
}

function keyOf(m: TranscriptMessage): string {
  return m._local ? m.id : `${m._g}:${m.id}`;
}

function isHistory(state: AppState, m: TranscriptMessage | undefined): boolean {
  return Boolean(m) && !m?._local && state.epoch !== 0 && m?._g !== state.epoch;
}

function toTopicInfos(topics: readonly Topic[]): readonly TopicInfo[] {
  return topics as unknown as readonly TopicInfo[];
}

function topicById(state: AppState, id: string): Topic | undefined {
  return state.topics.find((t) => t.id === id);
}

function currentTopicUrl(topicId: string): string {
  const url = new URL(location.href);
  if (topicId) url.searchParams.set('t', topicId);
  else url.searchParams.delete('t');
  return `${url.pathname}${url.search}${url.hash}`;
}

function readInitialJumpMsgId(): string {
  const fromQuery = new URLSearchParams(location.search).get('m');
  if (fromQuery) return fromQuery;
  const hash = location.hash;
  return hash.startsWith('#m=') ? decodeURIComponent(hash.slice(3)) : '';
}

const MAIN_PANEL_ID = 'topic:active';

function createSession(): TopicEditorSession {
  return {
    panelId: '',
    pinned: false,
    editor: null,
    topicId: '',
    data: {},
    els: {},
    synced: false,
    entering: true,
    stale: false,
    transcriptDamaged: false,
    launch: null,
    launchWdSeq: 0,
    launchSetupTopic: '',
    launchSetupSeq: 0,
    seedWorkdir: null,
    pending: null,
    settleOnResume: false,
    enterToken: 0,
    hasMore: false,
    oldestSeq: 0,
    loadingOlder: false,
    olderChanges: null,
    olderError: false,
    autoFillPages: 0,
    resumeHealAttempted: false,
  };
}

function getOrCreateSession(state: AppState, root: HTMLElement): TopicEditorSession {
  let session = state.sessionByRoot.get(root);
  if (!session) {
    session = createSession();
    state.sessionByRoot.set(root, session);
  }
  return session;
}

function mainSession(state: AppState): TopicEditorSession | null {
  return state.sessions.get(MAIN_PANEL_ID) ?? null;
}

function focusedSession(state: AppState): TopicEditorSession | null {
  const focused = state.sessions.get(state.focusedPanelId);
  if (focused) return focused;
  const main = mainSession(state);
  if (main) return main;
  for (const s of state.sessions.values()) return s;
  return null;
}

function sessionsForTopic(state: AppState, topicId: string): TopicEditorSession[] {
  const out: TopicEditorSession[] = [];
  for (const s of state.sessions.values()) {
    if (s.topicId === topicId) out.push(s);
  }
  return out;
}

function subscribedTopics(state: AppState): string[] {
  const out: string[] = [];
  const main = mainSession(state);
  if (main?.topicId) out.push(main.topicId);
  for (const s of state.sessions.values()) {
    if (s.topicId && !out.includes(s.topicId)) out.push(s.topicId);
  }
  if (out.length === 0 && state.topic) out.push(state.topic);
  return out;
}

/** The topic the stream falls back to when no pane names one; it is the main pane's to adopt. */
function fallbackTopic(state: AppState): string {
  for (const s of state.sessions.values()) if (s.topicId) return '';
  return state.topic;
}

/** A topic the stream follows with no pane showing it: its events go to its copy, not to a screen. */
function isBackgroundTopic(state: AppState, id: string): boolean {
  return (
    Boolean(id) &&
    state.streamSet.includes(id) &&
    sessionsForTopic(state, id).length === 0 &&
    id !== fallbackTopic(state)
  );
}

/** The page's copy of a topic as of this run, with the point it stands at: what the stream carries on. */
function liveCopyOf(rt: AppRuntime, id: string): CacheCopy | null {
  const c = rt.cacheService.memCopy(id);
  const epoch = rt.state.epoch;
  return c && c.last && epoch && c.epoch === epoch && c.last.startsWith(`${id}.`) ? c : null;
}

/** Whether a topic no pane shows can join the stream: a live copy the daemon's backlog still reaches. */
function canFollow(rt: AppRuntime, t: Topic): boolean {
  if (rt.state.restarting) return false;
  const c = liveCopyOf(rt, t.id);
  return Boolean(c && withinBacklog(c.last, t.last));
}

/**
 * The topics the stream is opened on, at most `MAX_STREAM_TOPICS`: every pane's, then the ones it
 * follows in the background — running, waiting on a person, recently active — when the page holds
 * a copy of this run to carry on from. Recorded as what the stream carries, and each followed
 * topic's resume point set from its copy, so the stream picks up exactly where the copy stops.
 */
function streamTopics(rt: AppRuntime): string[] {
  const { state } = rt;
  const plan = planStreamTopics({
    open: subscribedTopics(state),
    topics: state.topics,
    canFollow: (t) => canFollow(rt, t),
    now: Date.now(),
  });
  for (const id of plan.ids) {
    if (sessionsForTopic(state, id).length > 0) continue;
    const c = liveCopyOf(rt, id);
    if (c) rt.streamClient.setLastEventId(c.last, id);
  }
  state.streamSet = plan.ids;
  warmTopics(rt, plan.waiting);
  return plan.ids;
}

/** Read the database's copies of topics the stream would follow into memory, then plan again. */
function warmTopics(rt: AppRuntime, ids: readonly string[]): void {
  const { state } = rt;
  if (!state.epoch || state.restarting || !rt.cacheService.isDbAvailable()) return;
  const now = Date.now();
  for (const id of ids) {
    const at = state.warmTried.get(id);
    if (at !== undefined && now - at < WARM_RETRY_MS) continue;
    const v = rt.cacheService.getVersion(id);
    if (v && (!v.last || v.epoch !== state.epoch)) continue;
    state.warmTried.set(id, now);
    void rt.cacheService.warm(id).then((c) => {
      if (c && c.epoch === state.epoch) scheduleStreamPlan(rt);
    });
  }
}

function sameTopics(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((id) => set.has(id));
}

/** Reopen the stream on the topics it should follow now, if they are not the ones it carries. */
function replanStream(rt: AppRuntime): void {
  const { state } = rt;
  if (state.planTimer !== undefined) {
    clearTimeout(state.planTimer);
    state.planTimer = undefined;
  }
  if (!state.bootstrapped) return;
  if (!rt.streamClient.isOpen()) {
    // Reopening: try again once it is up. A parked stream is planned afresh when it comes back.
    if (!rt.streamClient.isParked() && !rt.workbenchRoot.hidden && document.visibilityState !== 'hidden') {
      scheduleStreamPlan(rt);
    }
    return;
  }
  const next = planStreamTopics({
    open: subscribedTopics(state),
    topics: state.topics,
    canFollow: (t) => canFollow(rt, t),
    now: Date.now(),
  });
  warmTopics(rt, next.waiting);
  if (sameTopics(next.ids, state.streamSet)) return;
  rt.streamClient.retarget(true);
}

function scheduleStreamPlan(rt: AppRuntime): void {
  if (rt.state.planTimer !== undefined) return;
  rt.state.planTimer = setTimeout(() => {
    rt.state.planTimer = undefined;
    replanStream(rt);
  }, STREAM_PLAN_MS);
}

function visibleTopicIds(rt: AppRuntime): string[] {
  const out: string[] = [];
  let laidOut = false;
  for (const group of rt.shell.dock.getGroups()) {
    const panelId = group.activePanelId;
    if (!panelId) continue;
    laidOut = true;
    const session = rt.state.sessions.get(panelId);
    if (session?.topicId && !out.includes(session.topicId)) out.push(session.topicId);
  }
  // Before the first panel only: a topic behind a file or a settings tab is not on screen.
  if (!laidOut && rt.state.topic) out.push(rt.state.topic);
  return out;
}

function setFocusedTopicSession(rt: AppRuntime, panelId: string): void {
  const session = rt.state.sessions.get(panelId);
  if (!session) return;
  const changed = rt.state.focusedPanelId !== panelId || rt.state.topic !== session.topicId;
  rt.state.focusedPanelId = panelId;
  if (session.topicId) rt.state.topic = session.topicId;
  if (!changed) return;
  if (session.topicId) {
    rt.readsService.markTopicFromList(session.topicId, rt.state.topics);
    rt.readsService.reportSeen();
    const active = topicById(rt.state, session.topicId);
    rt.events.emit('topic.active', { id: session.topicId, topic: active as unknown as TopicInfo | undefined });
  }
}

function markVisibleTopicsRead(rt: AppRuntime): void {
  for (const id of visibleTopicIds(rt)) {
    rt.readsService.markTopicFromList(id, rt.state.topics);
  }
  rt.readsService.reportSeen();
}

/**
 * Which topics are in front of the person decides what the lists and badges say needs them: draw them
 * again. After the caller is done: the dock tells of a change in the middle of a switch, when the
 * topic it goes to is not the active one yet.
 */
function onScreenSig(rt: AppRuntime): string {
  // A finished job's topic is listed for as long as a panel holds it, in front or behind another tab.
  return `${rt.readsService.onScreen().join()}|${[...rt.state.sessions.values()].map((s) => s.topicId).join()}`;
}

function syncOnScreen(rt: AppRuntime): void {
  queueMicrotask(() => {
    if (!rt.state.bootstrapped) return;
    const sig = onScreenSig(rt);
    if (sig === rt.state.onScreenSig) return;
    rt.state.onScreenSig = sig;
    rt.events.emit('topic.list', { topics: toTopicInfos(rt.state.topics) });
    rt.registry.refreshActivityBadges();
  });
}

function ensureTopicEditorOpen(rt: AppRuntime, topicId: string): void {
  const panel = rt.shell.dock.getPanel(MAIN_PANEL_ID);
  const session = mainSession(rt.state);
  const existing = session?.editor ?? null;
  if (panel && existing) {
    if (existing.getTopicId() !== topicId) {
      rt.shell.editors.open('topic', { topicId }, { id: MAIN_PANEL_ID });
    } else if (rt.shell.getMode() !== 'mobile' || rt.shell.dock.getActiveGroupPanel() !== MAIN_PANEL_ID) {
      existing.update?.({ topicId });
      panel.focus();
      rt.shell.dock.setActiveGroup(panel.group);
    } else {
      existing.update?.({ topicId });
    }
    if (rt.shell.getMode() === 'mobile' && document.activeElement === existing.els.input) {
      existing.els.input.blur();
    }
    return;
  }
  rt.shell.editors.open('topic', { topicId }, { id: MAIN_PANEL_ID });
}

function resetSessionView(session: TopicEditorSession, id: string): void {
  const editor = session.editor;
  session.topicId = id;
  session.data = {};
  session.els = {};
  session.stale = false;
  session.transcriptDamaged = false;
  session.entering = true;
  session.synced = false;
  session.launch = null;
  session.launchSetupTopic = '';
  session.launchSetupSeq = 0;
  session.seedWorkdir = null;
  session.pending = null;
  session.settleOnResume = false;
  session.hasMore = false;
  session.oldestSeq = 0;
  session.loadingOlder = false;
  session.olderChanges = null;
  session.olderError = false;
  session.autoFillPages = 0;
  session.resumeHealAttempted = false;
  if (editor) {
    editor.transcript?.setOlderState({ hasMore: false, loading: false });
    editor.els.log.replaceChildren();
    editor.transcript?.subagents.reset();
    editor.status?.closeModelPop();
    editor.status?.setStatus(null);
    editor.status?.setPending([]);
    editor.status?.setAsks([], true);
  }
}

function canResumeFromCache(c: CacheCopy | null, epoch: number): c is CacheCopy {
  return Boolean(c && c.msgs.length && c.last && epoch && c.epoch === epoch);
}

function adoptCachedCopy(
  rt: AppRuntime,
  session: TopicEditorSession,
  id: string,
  c: CacheCopy,
  resume: boolean,
): void {
  const editor = session.editor;
  const composer = editor?.composer;
  if (composer) {
    for (const msg of c.msgs) composer.claim(msg as unknown as WebMessage);
  }
  if (resume) {
    session.stale = c.stale;
    session.hasMore = Boolean(c.hasMore);
    session.oldestSeq = c.oldestSeq || 0;
    session.olderError = false;
  }
  if (!c.msgs.length) return;
  const row = topicById(rt.state, id);
  const current = resume && isRowCurrent(row, c.last, (a, b) => rt.cacheService.isNewer(a, b));
  editor?.transcript?.adopt(c.msgs as unknown as readonly TranscriptMessage[], current);
  if (session.panelId === MAIN_PANEL_ID) rt.usage?.arrivals.seen(id);
  if (resume) syncOlderIndicator(session);
}

function syncOlderIndicator(session: TopicEditorSession): void {
  session.editor?.transcript?.setOlderState({
    hasMore: session.hasMore && session.oldestSeq > 0,
    loading: session.loadingOlder,
    error: session.olderError,
  });
}

interface OlderMessagesPage {
  readonly topic: string;
  readonly epoch: number;
  readonly messages: readonly WebMessage[];
  readonly hasMore: boolean;
  readonly oldestSeq?: number;
  readonly totalCount: number;
}

function placeOlderPage(
  session: TopicEditorSession,
  page: OlderMessagesPage,
  changes: readonly WebMessage[],
  epoch: number,
): void {
  const transcript = session.editor?.transcript;
  session.loadingOlder = false;
  session.hasMore = Boolean(page.hasMore);
  session.oldestSeq = page.oldestSeq ?? 0;
  transcript?.prependOlder(page.messages as unknown as readonly TranscriptMessage[]);
  for (const msg of changes) if (session.data[messageKey(msg, epoch)]) transcript?.upsert(msg);
  syncOlderIndicator(session);
}

async function loadOlderPage(
  rt: AppRuntime,
  session: TopicEditorSession,
  opts?: { readonly limit?: number },
): Promise<boolean> {
  const topicId = session.topicId;
  if (!topicId || !session.hasMore || session.loadingOlder || session.oldestSeq <= 0) return false;
  const token = session.enterToken;
  const before = session.oldestSeq;
  const limit = opts?.limit ?? 50;
  session.loadingOlder = true;
  const changes: WebMessage[] = [];
  session.olderChanges = changes;
  session.olderError = false;
  syncOlderIndicator(session);
  try {
    const res = await pageFetch(
      `api/messages?t=${encodeURIComponent(topicId)}&before=${encodeURIComponent(String(before))}&limit=${limit}`,
      { credentials: 'same-origin', cache: 'no-store' },
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const page = (await res.json()) as OlderMessagesPage;
    if (token !== session.enterToken || topicId !== session.topicId) return false;
    placeOlderPage(session, page, changes, rt.state.epoch);
    session.editor?.status?.refreshAskBar();
    rt.cacheService.scheduleSave(topicId);
    return true;
  } catch {
    if (token !== session.enterToken || topicId !== session.topicId) return false;
    session.loadingOlder = false;
    session.olderError = true;
    syncOlderIndicator(session);
    return false;
  } finally {
    if (session.olderChanges === changes) session.olderChanges = null;
  }
}

function maybeFillShortViewport(rt: AppRuntime, session: TopicEditorSession): void {
  const log = session.editor?.els.log;
  if (!log || log.clientHeight <= 0) return;
  if (!session.hasMore || session.oldestSeq <= 0 || session.loadingOlder || session.olderError) return;
  if (session.autoFillPages >= MAX_AUTO_FILL_PAGES) return;
  if (log.scrollHeight > log.clientHeight + AUTO_FILL_TOP_BUFFER_PX) return;
  const token = session.enterToken;
  const topicId = session.topicId;
  session.autoFillPages += 1;
  void loadOlderPage(rt, session).then((ok) => {
    if (!ok || token !== session.enterToken || topicId !== session.topicId) return;
    maybeFillShortViewport(rt, session);
  });
}

async function jumpToMessage(rt: AppRuntime, session: TopicEditorSession, msgId: string): Promise<boolean> {
  if (!msgId || !session.editor?.transcript) return false;
  if (session.editor.transcript.scrollToMessage(msgId)) return true;
  const topicId = session.topicId;
  const token = session.enterToken;
  while (session.hasMore && session.oldestSeq > 0 && topicId === session.topicId && token === session.enterToken) {
    const ok = await loadOlderPage(rt, session, { limit: 100 });
    if (!ok) return false;
    if (session.editor?.transcript?.scrollToMessage(msgId)) return true;
  }
  return Boolean(session.editor?.transcript?.scrollToMessage(msgId));
}

function consumePendingJump(rt: AppRuntime, session: TopicEditorSession): void {
  const target = rt.state.pendingJumpMsgId;
  if (!target || session.panelId !== MAIN_PANEL_ID) return;
  rt.state.pendingJumpMsgId = '';
  void jumpToMessage(rt, session, target);
}

function applyCachedTopicEntry(
  rt: AppRuntime,
  session: TopicEditorSession,
  id: string,
  c: CacheCopy | null,
): boolean {
  const resume = canResumeFromCache(c, rt.state.epoch);
  if (c) adoptCachedCopy(rt, session, id, c, resume);
  if (id) session.editor?.composer?.showUnsent(id);
  if (resume && c) {
    rt.streamClient.setLastEventId(c.last, id);
    session.settleOnResume = true;
  } else if (id) {
    rt.streamClient.clearLastEventId(id);
  }
  return resume;
}

/**
 * Enter a topic the stream already follows in the background, without touching the stream: its
 * copy is everything the stream has delivered for it, so the pane is painted from that and resumed
 * here, as a `resumed` from the daemon would. False when the copy is not exactly where the stream
 * stands, is empty, or another pane already shows the topic (then the copy is not the one kept current).
 */
function enterFollowed(rt: AppRuntime, session: TopicEditorSession, id: string): boolean {
  const { state } = rt;
  // The stream need not be open this instant: reopening, it resumes the topic from the same point.
  if (!id || state.restarting || !state.streamSet.includes(id)) return false;
  if (sessionsForTopic(state, id).some((s) => s !== session)) return false;
  const c = liveCopyOf(rt, id);
  // An empty room's choice of agents comes only with a sync (`canResumeFromCache`).
  if (!canResumeFromCache(c, state.epoch) || rt.streamClient.getLastEventId(id) !== c.last) return false;
  applyCachedTopicEntry(rt, session, id, c);
  const editor = session.editor;
  editor?.status?.setStatus(state.topicStatus.get(id));
  editor?.status?.setPending(state.topicPending.get(id) || []);
  finishSessionResume(rt, session);
  editor?.status?.setAsks(state.topicAsks.get(id) || [], true);
  scheduleStreamPlan(rt);
  return true;
}

function enterSession(
  rt: AppRuntime,
  session: TopicEditorSession,
  id: string,
  opts?: { readonly skipCache?: boolean },
): void {
  const mine = ++session.enterToken;
  if (!opts?.skipCache && enterFollowed(rt, session, id)) return;
  let used = false;
  const multi = rt.state.sessions.size > 1;
  const v = id ? rt.cacheService.getVersion(id) : undefined;
  if (!multi) rt.streamClient.close();
  const here = (): boolean =>
    mine === session.enterToken &&
    id === session.topicId &&
    rt.state.sessions.get(session.panelId) === session;

  const go = (c: CacheCopy | null): void => {
    if (used) return;
    used = true;
    if (!here()) return;
    const resume = applyCachedTopicEntry(rt, session, id, c);
    if (multi) {
      rt.streamClient.connect(true, true);
    } else {
      rt.streamClient.connect(resume);
    }
  };

  if (opts?.skipCache || !id) {
    go(null);
    return;
  }
  const m = rt.cacheService.memCopy(id);
  if (m) {
    go(m);
    return;
  }
  void rt.cacheService.get(id).then((c) => {
    if (!used) {
      go(c);
      return;
    }
    if (c && c.msgs.length && here()) {
      session.editor?.transcript?.adopt(c.msgs as unknown as readonly TranscriptMessage[]);
    }
  });
  const epoch = rt.state.epoch;
  if (epoch && rt.cacheService.isDbAvailable() && (!v || (v.last && v.epoch === epoch))) {
    setTimeout(() => go(null), LOCAL_CACHE_WAIT_MS);
  } else {
    go(null);
  }
}

interface SwitchTopicOptions {
  readonly fresh?: boolean;
  readonly alreadyLeft?: boolean;
  readonly launch?: LaunchChoice;
  readonly workdir?: WorkdirScreen;
  readonly push?: boolean;
  readonly fromHistory?: boolean;
}

function leaveSessionTopic(rt: AppRuntime, session: TopicEditorSession | null, topicId: string): void {
  rt.cacheService.leave(topicId);
  session?.editor?.transcript?.scroll.saveView(topicId, session.entering);
  session?.editor?.transcript?.forms.leave();
  session?.editor?.composer?.stashDraft(topicId);
  if (session) dropIfUnused(rt, session, topicId);
}

function mountSeededLaunch(rt: AppRuntime, session: TopicEditorSession, opts: SwitchTopicOptions): void {
  if (!opts.launch) {
    session.editor?.transcript?.banners.showSkeleton();
    return;
  }
  session.launch = opts.launch;
  if (opts.workdir) {
    cacheWorkdirScreen(rt.state, opts.workdir);
    session.seedWorkdir = opts.workdir;
  }
  session.editor?.transcript?.banners.syncLaunch(true);
}

function closeMobileSidebar(rt: AppRuntime): void {
  rt.shell.closeMobileDrawers();
}

/** What the editor keeps of the topic it leaves — or, leaving a draft, of what was typed there. */
function leaveForSwitch(rt: AppRuntime, session: TopicEditorSession | null, prev: string, id: string): void {
  if (prev && prev !== id) leaveSessionTopic(rt, session, prev);
  else if (isDraft(session)) leaveDraft(rt, session);
}

function findPinnedTopicPanel(rt: AppRuntime, id: string) {
  for (const session of sessionsForTopic(rt.state, id)) {
    if (session.panelId === MAIN_PANEL_ID) continue;
    const panel = rt.shell.dock.getPanel(session.panelId);
    if (panel) return { session, panel };
  }
  return null;
}

function recordTopicHistory(rt: AppRuntime, id: string, prev: string, opts?: SwitchTopicOptions): void {
  if (opts?.fromHistory) return;
  if (opts?.push) rt.topicHistory?.pushTopic(id, prev);
  else rt.topicHistory?.replace(id);
}

function switchTopic(rt: AppRuntime, id: string, opts?: SwitchTopicOptions): void {
  if (!id) return;
  const pinned = !opts?.fresh ? findPinnedTopicPanel(rt, id) : null;
  if (pinned) {
    pinned.panel.focus();
    rt.shell.dock.setActiveGroup(pinned.panel.group);
    setFocusedTopicSession(rt, pinned.session.panelId);
    closeMobileSidebar(rt);
    return;
  }
  const session = mainSession(rt.state);
  const prev = session ? session.topicId : rt.state.topic;
  if (prev !== id) rt.usage?.arrivals.begin(id);
  if (!opts?.alreadyLeft) leaveForSwitch(rt, session, prev, id);
  rt.state.topic = id;
  rt.state.focusedPanelId = MAIN_PANEL_ID;
  if (prev !== id) {
    if (session) resetSessionView(session, id);
    recordTopicHistory(rt, id, prev, opts);
    ensureTopicEditorOpen(rt, id);
    const activeMain = mainSession(rt.state);
    rt.readsService.markTopicFromList(id, rt.state.topics);
    rt.readsService.reportSeen();
    const active = topicById(rt.state, id);
    rt.events.emit('topic.active', { id, topic: active as unknown as TopicInfo | undefined });
    if (activeMain) {
      mountSeededLaunch(rt, activeMain, opts ?? {});
      enterSession(rt, activeMain, id, opts?.fresh ? { skipCache: true } : undefined);
    }
  } else {
    ensureTopicEditorOpen(rt, id);
    rt.readsService.reportSeen();
    const active = topicById(rt.state, id);
    rt.events.emit('topic.active', { id, topic: active as unknown as TopicInfo | undefined });
  }
  closeMobileSidebar(rt);
}

interface CreateTopicResponse {
  readonly id?: string;
  readonly topic?: Topic;
  readonly agents?: LaunchChoice;
  readonly workdir?: WorkdirScreen;
  readonly error?: string;
}

function beginCreateTopicView(rt: AppRuntime, prevTopic: string): void {
  closeMobileSidebar(rt);
  const session = mainSession(rt.state);
  if (session) ++session.enterToken;
  if (!prevTopic) return;
  leaveSessionTopic(rt, session, prevTopic);
  ensureTopicEditorOpen(rt, prevTopic);
  const editor = mainSession(rt.state)?.editor;
  if (!editor) return;
  editor.els.log.replaceChildren();
  editor.transcript?.banners.resetForTopicSwitch();
  editor.transcript?.banners.showSkeleton();
}

function prependCreatedTopic(rt: AppRuntime, topic: Topic | undefined): void {
  if (listCreatedTopic(rt, topic)) rt.events.emit('topic.list', { topics: toTopicInfos(rt.state.topics) });
}

function listCreatedTopic(rt: AppRuntime, topic: Topic | undefined): boolean {
  if (!topic || rt.state.topics.some((t) => t.id === topic.id)) return false;
  rt.state.topics = [topic, ...rt.state.topics];
  return true;
}

function restoreAfterCreateFailure(rt: AppRuntime, prevTopic: string, message?: string): void {
  const session = mainSession(rt.state);
  const current = session ? session.topicId : rt.state.topic;
  if (prevTopic && prevTopic === current) {
    if (session) session.topicId = '';
    rt.state.topic = '';
    switchTopic(rt, prevTopic);
  }
  const editor = mainSession(rt.state)?.editor;
  if (message && editor) {
    editor.els.noteEl.textContent = message;
  }
}

function applyCreatedTopicDraft(rt: AppRuntime, id: string, draft: string | undefined): void {
  if (!draft) return;
  const editor = mainSession(rt.state)?.editor;
  if (editor?.composer) {
    editor.composer.seedDraft(id, draft);
  } else {
    editor?.insertIntoComposer(draft);
  }
}

interface CreateTopicSeed {
  readonly text?: string;
  readonly draft?: string;
  readonly agent?: string;
  readonly cwd?: string;
  readonly onError?: (err: string) => void;
}

function buildCreateTopicBody(seed?: CreateTopicSeed): Record<string, string> {
  const body: Record<string, string> = {};
  if (seed?.agent) body.agent = seed.agent;
  if (seed?.cwd) body.cwd = seed.cwd;
  return body;
}

function finishCreatedTopic(
  rt: AppRuntime,
  id: string,
  prevTopic: string,
  data: CreateTopicResponse,
  draft: string | undefined,
): void {
  prependCreatedTopic(rt, data.topic);
  switchTopic(rt, id, {
    fresh: true,
    alreadyLeft: Boolean(prevTopic),
    ...(data.agents ? { launch: data.agents } : {}),
    ...(data.workdir ? { workdir: data.workdir } : {}),
  });
  applyCreatedTopicDraft(rt, id, draft);
}

/**
 * Open a new topic at once: the editor shows an empty, untitled topic (a draft) with the launcher
 * drawn from the cache, the list shows its row, and the server is asked for it in the background
 * (`openDraft`) — nothing waits on that answer. False when there is no editor to show it in, and the
 * caller opens one on the server instead.
 */
function openDraftTopic(rt: AppRuntime): boolean {
  const current = mainSession(rt.state);
  // An empty new topic is already in front: + has nothing to add, but tries again one not opened.
  if (current && isUnusedNew(rt, current)) {
    closeMobileSidebar(rt);
    if (isDraft(current) && !current.pending.opening) void openDraft(rt, current.pending);
    return true;
  }
  const pending: PendingTopic = { key: `${NEW_TOPIC_KEY_PREFIX}${Math.random().toString(36).slice(2, 10)}`, at: Date.now() };
  rt.state.drafts = [pending, ...rt.state.drafts];
  if (!showDraft(rt, pending)) {
    rt.state.drafts = rt.state.drafts.filter((d) => d !== pending);
    return false;
  }
  void openDraft(rt, pending);
  paintTopicList(rt);
  return true;
}

/** A new topic with its agent and folder chosen already, as if picked in its launcher. */
function openDraftTopicAt(rt: AppRuntime, at: { readonly agent?: string; readonly cwd: string }): void {
  const pending: PendingTopic = {
    key: `${NEW_TOPIC_KEY_PREFIX}${Math.random().toString(36).slice(2, 10)}`,
    at: Date.now(),
    ...(at.agent ? { agent: at.agent } : {}),
    cwd: at.cwd,
  };
  rt.state.drafts = [pending, ...rt.state.drafts];
  if (!showDraft(rt, pending)) {
    rt.state.drafts = rt.state.drafts.filter((d) => d !== pending);
    void createTopic(rt, at);
    return;
  }
  void openDraft(rt, pending);
  paintTopicList(rt);
}

/** The agents a new topic can start with: the default one, the active topic's, then the rest. */
function topicAgentPlaces(rt: AppRuntime): TopicAgentPlace[] | null {
  const { launchCache: cache, topic } = rt.state;
  const agents = cache.agents();
  if (!agents) return null;
  const ids = [agents.current, topicById(rt.state, topic)?.agent?.id, ...agents.groups.flatMap((g) => g.agents.map((a) => a.id))];
  const out: TopicAgentPlace[] = [];
  for (const id of new Set(ids)) {
    const root = id ? cache.screen(id) : undefined;
    if (id && root?.root) out.push({ id, host: root.host ?? LOCAL_HOST, root: root.root });
  }
  return out;
}

/** A bookmark picked outside the file window: the window comes up there, and a file opens as well. */
function openBookmark(rt: AppRuntime, b: FilesPanelBookmark): void {
  const { host, path } = b;
  rt.shell.views.reveal('files');
  void rt.commands.execute('files.revealInTree', { host, path, ...(b.kind === 'file' ? {} : { enter: true }) });
  if (b.kind === 'file') void rt.commands.execute('files.openFile', { host, path });
}

/** Put the draft `pending` in the main editor, leaving whatever it showed. False with no editor. */
function showDraft(rt: AppRuntime, pending: PendingTopic): boolean {
  const current = mainSession(rt.state);
  closeMobileSidebar(rt);
  if (current) {
    ++current.enterToken;
    if (current.topicId) leaveSessionTopic(rt, current, current.topicId);
    else if (isDraft(current)) leaveDraft(rt, current);
    resetSessionView(current, '');
  }
  ensureTopicEditorOpen(rt, '');
  const session = mainSession(rt.state);
  if (!session?.editor) return false;
  if (session !== current) {
    ++session.enterToken;
    resetSessionView(session, '');
  }
  // The stream stays on the topic left, so the list goes on updating; nothing of it is drawn here.
  session.pending = pending;
  rt.events.emit('topic.active', { id: '', topic: undefined });
  const composer = session.editor.composer;
  if (composer && !composer.hasDraft(pending.key) && composer.hasDraft(NEW_TOPIC_DRAFT)) {
    composer.moveDraft(NEW_TOPIC_DRAFT, pending.key);
  }
  composer?.loadDraft(pending.key);
  drawDraftLauncher(rt, session);
  if (pending.agent) {
    session.editor.status?.onAgentChosen(pending.agent);
    session.editor.status?.peekOptions();
  }
  return true;
}

/**
 * The draft's launcher from the cache, as its choices left it; placeholder blocks until the first
 * snapshot is here. `late`: drawn over those placeholders once it is.
 */
function drawDraftLauncher(rt: AppRuntime, session: TopicEditorSession, late = false): void {
  const cache = rt.state.launchCache;
  const banners = session.editor?.transcript?.banners;
  if (late) banners?.clearSkeleton();
  else banners?.resetForTopicSwitch();
  if (!cache.known()) {
    banners?.showSkeleton();
    const token = session.enterToken;
    void refreshLaunch(rt).then((ok) => {
      // Not to be had: an empty new topic still takes a message, which the default agent answers.
      if (!ok && token === session.enterToken && isDraft(session)) session.editor?.transcript?.banners.clearSkeleton();
    });
    return;
  }
  const agents = cache.agents();
  const launch = agents && session.pending ? pendingLaunch(agents, session.pending) : agents;
  session.launch = launch;
  const root = launch ? cache.screen(launch.current) : undefined;
  const cwd = session.pending?.cwd;
  session.seedWorkdir = root ? withCurrentWorkdir(root, cwd ?? (root.root || root.browsing)) : null;
  banners?.syncLaunch(Boolean(launch));
}

function isDraft(session: TopicEditorSession | null): session is TopicEditorSession & { pending: PendingTopic } {
  return Boolean(session?.pending && !session.topicId);
}

/** Anything in the draft worth keeping: something typed or attached, a choice made, a send waiting. */
function draftHolds(session: TopicEditorSession, pending: PendingTopic): boolean {
  return Boolean(pending.agent || pending.cwd || pending.sending || session.editor?.composer?.holdsFor(pending.key));
}

/**
 * Nothing in what the editor shows yet: a draft with nothing in it, or a topic + opened here that
 * nobody has written in, named, starred, started an agent in or chosen an agent or folder for.
 * Reads the box as it is now (it is stashed first).
 */
function isUnusedNew(rt: AppRuntime, session: TopicEditorSession): boolean {
  const composer = session.editor?.composer;
  if (isDraft(session)) {
    composer?.stashDraft(session.pending.key);
    return !draftHolds(session, session.pending);
  }
  const id = session.topicId;
  if (!id || !rt.state.freshTopics.has(id)) return false;
  composer?.stashDraft(id);
  return unusedTopic(rt, session, id);
}

function unusedTopic(rt: AppRuntime, session: TopicEditorSession, id: string): boolean {
  const t = topicById(rt.state, id);
  if (!t || t.title || t.msgCount || t.starred || t.running || t.asking || t.live) return false;
  if (session.launch?.agentChosen || session.launch?.cwdChosen) return false;
  return !session.editor?.composer?.holdsFor(id);
}

/** A topic + opened here, left with nothing in it (stashed already), is deleted: it was never used. */
function dropIfUnused(rt: AppRuntime, session: TopicEditorSession, id: string): void {
  if (!rt.state.freshTopics.has(id) || !unusedTopic(rt, session, id)) return;
  rt.state.freshTopics.delete(id);
  // The stream would otherwise go on asking for it while a draft is in front.
  if (rt.state.topic === id) rt.state.topic = '';
  void deleteTopic(rt, id).catch(() => undefined);
}

/** The editor leaves a draft: what was typed stays with it, and one with nothing in it goes. */
function leaveDraft(rt: AppRuntime, session: TopicEditorSession & { pending: PendingTopic }): void {
  const pending = session.pending;
  const composer = session.editor?.composer;
  if (!pending.dropped) composer?.stashDraft(pending.key);
  if (pending.dropped || !draftHolds(session, pending)) dropDraft(rt, pending);
  paintTopicList(rt);
}

function dropDraft(rt: AppRuntime, pending: PendingTopic): void {
  pending.dropped = true;
  mainSession(rt.state)?.editor?.composer?.forgetTopic(pending.key);
  rt.state.drafts = rt.state.drafts.filter((d) => d !== pending);
}

/** The row's Discard: the draft goes, and a topic opened for it meanwhile with it. */
function discardDraft(rt: AppRuntime, key: string): void {
  const pending = rt.state.drafts.find((d) => d.key === key);
  if (!pending) return;
  const session = mainSession(rt.state);
  pending.dropped = true;
  if (session?.pending !== pending) {
    dropDraft(rt, pending);
    paintTopicList(rt);
    return;
  }
  const back = topicById(rt.state, rt.state.topic)?.id ?? rt.state.topics[0]?.id;
  if (back) {
    if (findPinnedTopicPanel(rt, back)) {
      dropDraft(rt, pending);
      rt.shell.dock.removePanel(MAIN_PANEL_ID);
    }
    switchTopic(rt, back);
    return;
  }
  dropDraft(rt, pending);
  resetSessionView(session, '');
  openDraftTopic(rt);
}

/** A tap on a draft's row: shown again, and opened again if the last try failed. */
function openDraftRow(rt: AppRuntime, key: string): void {
  const pending = rt.state.drafts.find((d) => d.key === key);
  if (!pending) return;
  if (mainSession(rt.state)?.pending === pending) {
    closeMobileSidebar(rt);
    return;
  }
  if (!showDraft(rt, pending)) return;
  void openDraft(rt, pending);
  paintTopicList(rt);
}

function shownTopics(state: AppState): readonly Topic[] {
  return state.topics;
}

/** The list's rows: one per draft without an id, before the topics. */
function listedTopics(state: AppState): readonly Topic[] {
  const shown = shownTopics(state);
  if (!state.drafts.length) return shown;
  const agents = state.launchCache.agents();
  const rows = state.drafts.map((d): DraftTopic => draftRow(state, d, agents));
  return [...rows, ...shown];
}

function draftRow(state: AppState, pending: PendingTopic, agents: LaunchChoice | null): DraftTopic {
  const agentId = pending.agent ?? agents?.current;
  const entry = agentId ? agents?.groups.flatMap((g) => g.agents).find((a) => a.id === agentId) : undefined;
  const host = agentId ? state.launchCache.screen(agentId)?.host : undefined;
  const name = pending.cwd ? pending.cwd.replace(/\/+$/, '').split('/').pop() || pending.cwd : '';
  return {
    id: pending.key,
    title: '',
    lastAt: pending.at,
    draft: pending.failed ? 'failed' : 'opening',
    ...(agentId ? { agent: { id: agentId, harness: entry?.harness ?? '' } } : {}),
    ...(pending.cwd ? { dir: { name, path: pending.cwd, ...(host ? { host } : {}) } } : {}),
  };
}

function paintTopicList(rt: AppRuntime): void {
  rt.events.emit('topic.list', { topics: toTopicInfos(rt.state.topics) });
}

function listView(rt: AppRuntime): ListView {
  return { topics: shownTopics(rt.state), activeTopicId: rt.state.topic, onScreen: rt.readsService.onScreen(), now: Date.now() };
}

/** What the badges say: every decision and failure in the topic list, a scheduled run's included. */
function waitingCount(rt: AppRuntime): number {
  const view = listView(rt);
  return countWaiting(view.topics, view);
}

/** Open a topic where it waits for the person: at its last line, wherever the reading was left. */
function goToWaiting(rt: AppRuntime, id: string): void {
  if (!topicById(rt.state, id)) return;
  closeMobileSidebar(rt);
  const open = sessionsForTopic(rt.state, id)[0];
  const scroll = () => (open ?? mainSession(rt.state))?.editor?.transcript?.scroll;
  scroll()?.forgetView(id);
  const here = Boolean(open);
  switchTopic(rt, id);
  if (here) scroll()?.toBottom();
}

/** The card under a proposal: what it asks of the page (transcript/decision-card.ts). */
function buildDecisionDeps(rt: AppRuntime): NonNullable<TranscriptDeps['decision']> {
  return {
    isAnswering: (id) => sessionsForTopic(rt.state, id).some((s) => Boolean(s.editor?.composer?.isAnswering(id))),
    notNow: async (topic, at) => {
      const ok = await post('api/seen', { topic, notNow: at }, 1).then((r) => r.ok, () => false);
      if (!ok) rt.shell.notify(tr('decide.notNowFailed'));
      return ok;
    },
    othersWaiting: (id) => waitingTopics(listView(rt)).filter((t) => t.id !== id).length,
    goNext: (id) => void rt.commands.execute('topics.nextWaiting', id),
  };
}

/**
 * What a topic's history says, kept for a moment: whether there is anything to open is asked first,
 * and the page that then opens takes the same answer.
 */
function historyOf(rt: AppRuntime, id: string): Promise<HistoryReadResponse> {
  const { historyReads } = rt.state;
  const asked = historyReads.get(id) ?? rt.api.getJson<HistoryReadResponse>(`/api/history/read?topic=${encodeURIComponent(id)}`);
  if (!historyReads.has(id)) {
    historyReads.set(id, asked);
    asked.then(
      () => setTimeout(() => historyReads.delete(id), HISTORY_READ_MS),
      () => historyReads.delete(id),
    );
  }
  return asked;
}

/** The topic, or once it was deleted what was said there, read-only. Nothing when the history has nothing. */
async function openTalk(
  rt: AppRuntime,
  id: string,
  title?: string,
  opts?: { readonly push?: boolean; readonly notifyUnavailable?: boolean },
): Promise<void> {
  if (topicById(rt.state, id)) return switchTopic(rt, id, opts);
  if (!rt.boot.history) {
    if (opts?.notifyUnavailable) rt.shell.notify(tr('topics.iterHistoryDisabled'));
    return;
  }
  const fromTopic = mainSession(rt.state)?.topicId || rt.state.topic;
  const has = await historyOf(rt, id).then(() => true, (err: unknown) => (err as { status?: unknown } | null)?.status !== 404);
  if (!has) {
    if (opts?.notifyUnavailable) rt.shell.notify(tr('topics.iterHistoryUnavailable'));
    return;
  }
  const panelId = `history:${id}`;
  const alreadyActive = rt.shell.dock.getActiveGroupPanel() === panelId;
  openHistoryOf(rt, id, title);
  if (opts?.push && !alreadyActive) {
    const curTopic = mainSession(rt.state)?.topicId || rt.state.topic || fromTopic;
    rt.topicHistory?.pushHistory(id, curTopic);
  }
}

function openHistoryOf(rt: AppRuntime, topic: string, title: string | undefined, opts?: OpenEditorRequest): void {
  rt.shell.editors.open('history', { topic, ...(title ? { title } : {}) }, { ...opts, id: `history:${topic}` });
}

/**
 * The gateway deleted a finished job's topic that is open here: whoever reads it goes on reading, now
 * from the history, in the same place. The main pane goes to `up`, behind it.
 */
function keepReading(rt: AppRuntime, session: TopicEditorSession, topic: Topic, up: string): void {
  const { dock } = rt.shell;
  const { panelId } = session;
  const group = dock.getPanel(panelId)?.group;
  const front = group === undefined ? undefined : dock.getActiveGroupPanel(group);
  const focused = dock.getActiveGroupPanel();
  if (!session.pinned) switchTopic(rt, up);
  openHistoryOf(rt, topic.id, topic.title, {
    keepDrawers: true,
    ...(group === undefined ? {} : { position: { group } }),
  });
  if (session.pinned) dock.removePanel(panelId);
  for (const id of [front, focused]) if (id && id !== panelId) dock.getPanel(id)?.focus();
}

/**
 * After the list changed from `was`: the panes on a finished job's topic that is not in it any more,
 * unless the person deleted it here, or its iteration went with it.
 * With no list before, the page was loaded on a topic already gone, as a phone does with one it
 * dropped meanwhile: nothing here says whose that was, only the history whether there is any.
 */
function keepReadingGone(rt: AppRuntime, was: readonly Topic[]): void {
  const known = new Set(rt.state.topics.map((t) => t.id));
  const main = mainSession(rt.state);
  if (!was.length && main?.topicId && !known.has(main.topicId)) return readLost(rt, main.topicId);
}

function readLost(rt: AppRuntime, id: string): void {
  if (!rt.boot.history) return;
  void historyOf(rt, id).then(
    () => {
      const main = mainSession(rt.state);
      const first = rt.state.topics[0];
      if (main?.topicId === id && first) keepReading(rt, main, { id, title: '', lastAt: 0 }, first.id);
      else openHistoryOf(rt, id, undefined);
    },
    () => undefined,
  );
}

/** What the plugin API's `topics.open` and a tap on a row reach: a topic, or a draft's row. */
function openTopicOrDraft(rt: AppRuntime, id: string): void {
  if (id.startsWith(NEW_TOPIC_KEY_PREFIX)) openDraftRow(rt, id);
  else switchTopic(rt, id);
}

function pendingLaunch(agents: LaunchChoice, pending: PendingTopic): LaunchChoice {
  return {
    ...agents,
    current: pending.agent ?? agents.current,
    ...(pending.agent ? { agentChosen: true } : {}),
    ...(pending.cwd ? { cwdChosen: true } : {}),
  };
}

/** The folders the opened topic's launcher starts on: those on screen, else the server's for its agent. */
function pendingWorkdir(
  agentId: string,
  pending: PendingTopic,
  shown: WorkdirScreen | null,
  sent: WorkdirScreen | undefined,
): WorkdirScreen | undefined {
  const screen = [shown, sent].find((s) => s?.agentId === agentId);
  if (!screen) return undefined;
  return withCurrentWorkdir(screen, pending.cwd ?? (screen.current || screen.root || screen.browsing));
}

/**
 * Open the draft on the server, with the agent and folder chosen in its launcher; the topic's id,
 * or null when it could not be opened. Asked again while it is opening, the same answer.
 */
function openDraft(rt: AppRuntime, pending: PendingTopic): Promise<string | null> {
  pending.opening ??= createDraftTopic(rt, pending);
  return pending.opening;
}

function draftSession(state: AppState, pending: PendingTopic): TopicEditorSession | null {
  for (const s of state.sessions.values()) if (s.pending === pending && !s.topicId) return s;
  return null;
}

interface DraftChoices {
  readonly agent?: string;
  readonly cwd?: string;
}

function choiceBody(c: DraftChoices): Record<string, string> {
  return { ...(c.agent ? { agent: c.agent } : {}), ...(c.cwd ? { cwd: c.cwd } : {}) };
}

async function createDraftTopic(rt: AppRuntime, pending: PendingTopic): Promise<string | null> {
  const sent: DraftChoices = { agent: pending.agent, cwd: pending.cwd };
  if (pending.failed) {
    pending.failed = false;
    paintTopicList(rt);
  }
  let failure: string;
  try {
    const res = await post('api/topics', choiceBody(sent), 0);
    const { id, data } = await readCreateTopic(res);
    if (id) {
      await settleDraftTopic(rt, pending, id, data, sent);
      return id;
    }
    failure = data.error || tr('common.networkError');
  } catch {
    failure = tr('common.networkError');
  }
  pending.opening = undefined;
  if (pending.dropped) return null;
  pending.failed = true;
  const shown = draftSession(rt.state, pending);
  if (shown?.editor) shown.editor.els.noteEl.textContent = tr('topic.createFailed', { err: failure });
  paintTopicList(rt);
  return null;
}

/** The draft has its id: given its late choices, then shown as the topic — or kept, or deleted. */
async function settleDraftTopic(
  rt: AppRuntime,
  pending: PendingTopic,
  id: string,
  data: CreateTopicResponse,
  sent: DraftChoices,
): Promise<void> {
  if (data.agents) rt.state.launchCache.takeAgents(data.agents);
  if (!pending.dropped) await applyLateChoices(rt, pending, id, sent);
  rt.state.drafts = rt.state.drafts.filter((d) => d !== pending);
  if (pending.dropped) {
    void deleteTopic(rt, id).catch(() => undefined);
    paintTopicList(rt);
    return;
  }
  rt.state.freshTopics.add(id);
  // Listed, adopted, then painted once: the draft's row becomes the topic's in a single paint.
  listCreatedTopic(rt, data.topic);
  const session = draftSession(rt.state, pending);
  if (session) adoptDraftTopic(rt, session, id, data, pending);
  else mainSession(rt.state)?.editor?.composer?.moveDraft(pending.key, id);
  paintTopicList(rt);
}

/**
 * What was chosen while the topic was being opened goes to it before it is shown or sent to; a
 * refusal leaves the topic as the server has it, and says why.
 */
async function applyLateChoices(rt: AppRuntime, pending: PendingTopic, id: string, sent: DraftChoices): Promise<void> {
  let applied = sent;
  while (!pending.dropped && (pending.agent !== applied.agent || pending.cwd !== applied.cwd)) {
    const want: DraftChoices = { agent: pending.agent, cwd: pending.cwd };
    const refusal = await post('api/topics/setup', { topic: id, ...choiceBody(want) }, 1)
      .then((r) =>
        r
          .json()
          .catch(() => ({}))
          .then((j: { ok?: boolean; error?: string }) => (r.ok && j.ok ? '' : j.error || tr('common.networkError'))),
      )
      .catch(() => tr('common.networkError'));
    if (refusal) {
      pending.agent = applied.agent;
      pending.cwd = applied.cwd;
      const shown = draftSession(rt.state, pending);
      if (shown?.editor) shown.editor.els.noteEl.textContent = refusal;
      return;
    }
    applied = want;
  }
}

/** The launcher the adopted topic starts with: the draft's, with its choices and the folders on screen. */
function adoptedLaunch(
  session: TopicEditorSession,
  data: CreateTopicResponse,
  pending: PendingTopic,
): { launch?: LaunchChoice; workdir?: WorkdirScreen } {
  const base = data.agents ?? session.launch;
  if (!base) return {};
  const launch = pendingLaunch(base, pending);
  const shown = session.editor?.transcript?.banners.getLaunchWorkdir() ?? null;
  const workdir = pendingWorkdir(launch.current, pending, shown, data.workdir);
  return workdir ? { launch, workdir } : { launch };
}

/**
 * The draft on screen is the topic `id` now, and nothing the person sees or is doing changes: the
 * launcher, the box (its text, caret and focus), a menu left open and the tab in front stay as
 * they are. Only what they belong to moves to the id, and the stream follows it unannounced. Not
 * `switchTopic`: that clears the transcript, reloads the box and brings the editor forward.
 */
function adoptDraftTopic(
  rt: AppRuntime,
  session: TopicEditorSession,
  id: string,
  data: CreateTopicResponse,
  pending: PendingTopic,
): void {
  const editor = session.editor;
  const seeded = adoptedLaunch(session, data, pending);
  // The box is the draft's text: a copy kept under the key would only come back over it later.
  editor?.composer?.forgetTopic(pending.key);
  session.topicId = id;
  session.pending = null;
  session.synced = true;
  session.entering = false;
  editor?.adoptTopicId(id);
  rt.shell.editors.open('topic', { topicId: id }, { id: session.panelId, activate: false, keepDrawers: true });
  adoptLaunch(rt, session, id, seeded, Boolean(pending.agent || pending.cwd));
  editor?.status?.carryDraft(id);
  editor?.status?.paintStatus();
  if (session.panelId === MAIN_PANEL_ID) rt.topicHistory?.replace(id);
  if (focusedSession(rt.state) === session) {
    rt.state.topic = id;
    rt.readsService.markTopicFromList(id, rt.state.topics);
    rt.readsService.reportSeen();
    rt.events.emit('topic.active', { id, topic: topicById(rt.state, id) as unknown as TopicInfo | undefined });
  }
  rt.streamClient.clearLastEventId(id);
  rt.streamClient.retarget(rt.state.sessions.size > 1);
}

/**
 * The adopted topic's launcher: the one on screen, redrawn only if the gateway's answer differs from
 * it (a refused choice, a list changed meanwhile); drawn now if only placeholders were up.
 */
function adoptLaunch(
  rt: AppRuntime,
  session: TopicEditorSession,
  id: string,
  seeded: { launch?: LaunchChoice; workdir?: WorkdirScreen },
  chosen: boolean,
): void {
  const banners = session.editor?.transcript?.banners;
  if (!seeded.launch) {
    banners?.clearSkeleton();
    return;
  }
  session.launch = seeded.launch;
  if (chosen) {
    // What the page chose is what a sync of the topic keeps (mergeSyncLaunch).
    session.launchSetupTopic = id;
    session.launchSetupSeq = Math.max(1, session.launchSetupSeq);
  }
  if (!banners?.hasLaunch() && seeded.workdir) {
    cacheWorkdirScreen(rt.state, seeded.workdir);
    session.seedWorkdir = seeded.workdir;
  }
  // Not over a message already sent from it (`holdSend`): the launcher only tops an empty topic.
  banners?.syncEmptyNote();
}

/** The draft's first send: shown at once (`holdSend`), sent once its topic is open. */
async function sendFromDraft(rt: AppRuntime, session: TopicEditorSession): Promise<void> {
  const pending = session.pending;
  if (!pending) return;
  pending.sending = true;
  const id = await openDraft(rt, pending);
  pending.sending = false;
  const composer = session.editor?.composer;
  if (!composer) return;
  if (pending.dropped) {
    composer.takeHeld();
    return;
  }
  if (id && session.topicId === id) {
    composer.releaseHeld();
    return;
  }
  if (id || session.pending !== pending) {
    // The editor moved on before the topic opened: the message waits there as its draft.
    const held = composer.takeHeld();
    if (held) composer.keepDraft(id ?? pending.key, held.typed, held.files);
    paintTopicList(rt);
    return;
  }
  composer.restoreHeld();
}

function rememberLaunchAgents(rt: AppRuntime, data: CreateTopicResponse, seed?: CreateTopicSeed): void {
  if (data.agents) rt.state.launchCache.takeAgents(data.agents);
  else if (!seedsSetup(seed)) rt.state.launchCache.clearAgents();
}

function seedsSetup(seed?: CreateTopicSeed): boolean {
  return Boolean(seed?.agent || seed?.cwd);
}

async function readCreateTopic(res: Response): Promise<{ id: string | undefined; data: CreateTopicResponse }> {
  const data = (await res.json().catch(() => ({}))) as CreateTopicResponse;
  return { id: res.ok ? (data.topic?.id ?? data.id) : undefined, data };
}

async function createTopic(rt: AppRuntime, seed?: CreateTopicSeed): Promise<boolean> {
  if (!seed && openDraftTopic(rt)) return true;
  if (rt.state.creatingTopic) return false;
  rt.state.creatingTopic = true;
  const prevTopic = mainSession(rt.state)?.topicId || rt.state.topic;
  beginCreateTopicView(rt, prevTopic);
  try {
    const res = await post('api/topics', buildCreateTopicBody(seed), 0);
    const { id, data } = await readCreateTopic(res);
    if (!id) {
      restoreAfterCreateFailure(rt, prevTopic, res.ok ? undefined : data.error || tr('common.networkError'));
      if (!res.ok) seed?.onError?.(data.error || `HTTP ${res.status}`);
      return false;
    }
    rememberLaunchAgents(rt, data, seed);
    finishCreatedTopic(rt, id, prevTopic, data, seed?.draft);
    return true;
  } catch {
    restoreAfterCreateFailure(rt, prevTopic, tr('common.networkError'));
    seed?.onError?.(tr('topic.createReachErr'));
    return false;
  } finally {
    rt.state.creatingTopic = false;
  }
}

function buildHandoffDraft(
  handoff: {
    readonly fromAgent: string;
    readonly sessionId: string;
    readonly workdir?: string;
    readonly fromTopicId?: string;
    readonly fromTopicTitle?: string;
  },
  fallbackTopic: { readonly id: string; readonly title?: string } | null | undefined,
): string {
  const lines = [tr('msg.handoffDraftHead', { agent: handoff.fromAgent, sessionId: handoff.sessionId })];
  if (handoff.workdir) {
    lines.push(tr('msg.handoffDraftWorkdir', { workdir: handoff.workdir }));
  }
  const topicId = handoff.fromTopicId || fallbackTopic?.id;
  const title = handoff.fromTopicTitle || fallbackTopic?.title;
  let link: string | undefined;
  if (topicId) {
    const rel = `?t=${encodeURIComponent(topicId)}`;
    try {
      link = new URL(rel, window.location.href).href;
    } catch {
      link = rel;
    }
  }
  if (title && link) {
    lines.push(tr('msg.handoffDraftTopicWithLink', { title, link }));
  } else if (link) {
    lines.push(tr('msg.handoffDraftTopicLinkOnly', { link }));
  } else if (title) {
    lines.push(tr('msg.handoffDraftTopicTitleOnly', { title }));
  }
  return `${lines.join('\n')}\n\n`;
}

async function deleteTopic(rt: AppRuntime, id: string): Promise<void> {
  rt.state.deletedHere.add(id);
  await post('api/topics/delete', { topic: id }, 0);
}

async function forkTopic(rt: AppRuntime, id: string): Promise<void> {
  const nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
  await post('api/send', { topic: id, text: '/fork', nonce }, 0);
}

async function rewindTopic(rt: AppRuntime, id: string, turn: number): Promise<void> {
  if (!id || !Number.isFinite(turn) || turn <= 0) return;
  const nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
  await post('api/send', { topic: id, text: `/rewind ${turn}`, nonce }, 0);
}

function buildTopicEditorDeps(rt: AppRuntime) {
  return {
    transcriptDeps: (els: TopicEditorElements, getTopicId: () => string) =>
      buildTranscriptDeps(rt, els, getTopicId),
    statusDeps: (els: TopicEditorElements, getTopicId: () => string) =>
      buildStatusDeps(rt, els, getTopicId),
    composerDeps: (els: TopicEditorElements, getTopicId: () => string) =>
      buildComposerDeps(rt, els, getTopicId),
  };
}

function cacheWorkdirScreen(state: AppState, screen: WorkdirScreen, isRoot = false): void {
  state.launchCache.putScreen(screen, isRoot);
}

/**
 * An answer about `tid` still has its view: that topic — or, asked from a new topic (`tid` ''), the
 * same one since given its id, which keeps the view (`adoptDraftTopic` leaves `enterToken`).
 */
function answersFor(session: TopicEditorSession, tid: string, token: number): boolean {
  return session.topicId === tid || (!tid && token === session.enterToken);
}

/** A folder listing for the launcher; `tid` '' is a draft, whose folders are asked for by agent alone. */
function loadLaunchWorkdirs(
  rt: AppRuntime,
  session: TopicEditorSession,
  tid: string,
  agentId: string,
  opts?: {
    readonly dir?: string;
    readonly atRoot?: boolean;
    readonly refresh?: boolean;
    readonly preserveOnError?: boolean;
  },
): void {
  const seq = ++session.launchWdSeq;
  const token = session.enterToken;
  const params = new URLSearchParams({ ...(tid ? { t: tid } : {}), agent: agentId });
  if (opts?.dir) params.set('dir', opts.dir);
  if (opts?.atRoot) params.set('root', '1');
  if (opts?.refresh) params.set('refresh', '1');
  const here = (): boolean => seq === session.launchWdSeq && token === session.enterToken && answersFor(session, tid, token);
  void pageFetch(`api/topics/workdirs?${params.toString()}`, { credentials: 'same-origin' })
    .then((r) => (r.ok ? (r.json() as Promise<WorkdirScreen>) : null))
    .then((screen) => {
      if (screen && typeof screen.browsing === 'string' && !screen.error) {
        cacheWorkdirScreen(rt.state, screen, Boolean(opts?.atRoot));
      }
      if (!here()) return;
      const banners = session.editor?.transcript?.banners;
      if (screen && typeof screen.browsing === 'string') {
        banners?.setLaunchWorkdir(screen, false);
      } else if (opts?.preserveOnError) {
        banners?.setLaunchWorkdirError(tr('common.networkError'));
      } else {
        banners?.setLaunchWorkdir(null, false);
      }
    })
    .catch(() => {
      if (!here()) return;
      const banners = session.editor?.transcript?.banners;
      if (opts?.preserveOnError) banners?.setLaunchWorkdirError(tr('common.networkError'));
      else banners?.setLaunchWorkdir(null, false);
    });
}

function handleLaunchShown(rt: AppRuntime, session: TopicEditorSession, tid: string, agentId: string): void {
  if (!tid && !session.pending) return;
  const banners = session.editor?.transcript?.banners;
  const seeded = session.seedWorkdir;
  session.seedWorkdir = null;
  if (seeded && seeded.agentId === agentId) {
    banners?.setLaunchWorkdir(seeded, false);
    return;
  }
  const cached = rt.state.launchCache.screen(agentId);
  if (cached && showCachedRoot(rt, session, tid, cached)) return;
  // Never listed (its host did not answer the last snapshot): the one time it is asked for.
  loadLaunchWorkdirs(rt, session, tid, agentId, cached ? { preserveOnError: true } : undefined);
}

/** Draw an agent's cached root for this topic; false when the topic's own folder still has to be asked for. */
function showCachedRoot(rt: AppRuntime, session: TopicEditorSession, tid: string, cached: WorkdirScreen): boolean {
  const knownCwd = tid ? topicById(rt.state, tid)?.dir?.path : undefined;
  session.editor?.transcript?.banners.setLaunchWorkdir(withCurrentWorkdir(cached, knownCwd || cached.root || cached.browsing), false);
  // A folder chosen earlier that the topic list has not named: only the server knows which.
  return !tid || Boolean(knownCwd) || !session.launch?.cwdChosen;
}

/** An agent's folders in the launcher: from the cache when listed before, else fetched once. */
function showAgentWorkdir(rt: AppRuntime, session: TopicEditorSession, tid: string, agentId: string): void {
  const banners = session.editor?.transcript?.banners;
  const cached = rt.state.launchCache.screen(agentId);
  if (cached) {
    banners?.setLaunchWorkdir(withCurrentWorkdir(cached, cached.root || cached.browsing), false);
    return;
  }
  banners?.setLaunchWorkdir(null, true);
  loadLaunchWorkdirs(rt, session, tid, agentId, { atRoot: true });
}

function rollbackAgentChoice(
  session: TopicEditorSession,
  els: TopicEditorElements,
  prevLaunch: LaunchChoice | null,
  prevScreen: WorkdirScreen | null,
  errorMsg: string,
): void {
  ++session.launchWdSeq;
  const banners = session.editor?.transcript?.banners;
  if (prevLaunch && session.launch) {
    session.launch = prevLaunch;
    banners?.setLaunchAgent(prevLaunch.current, { fold: Boolean(prevLaunch.agentChosen) });
  }
  if (prevScreen) banners?.setLaunchWorkdir(prevScreen, false);
  else banners?.setLaunchWorkdir(null, false);
  session.editor?.status?.clearAgentChoice(prevLaunch?.agentChosen ? prevLaunch.current : undefined);
  els.noteEl.textContent = errorMsg;
}

function selectLaunchAgent(
  rt: AppRuntime,
  session: TopicEditorSession,
  els: TopicEditorElements,
  tid: string,
  agentId: string,
): void {
  const banners = session.editor?.transcript?.banners;
  const prevLaunch = session.launch;
  const prevScreen = banners?.getLaunchWorkdir() ?? null;
  const sameAgent = prevLaunch?.current === agentId;
  const pending = isDraft(session) ? session.pending : null;
  // A draft only remembers the choice; it goes to the server when the topic is opened.
  if (pending) {
    pending.agent = agentId;
    pending.cwd = undefined;
  }

  if (session.launch) session.launch = { ...session.launch, current: agentId, agentChosen: true };
  banners?.setLaunchAgent(agentId, { fold: true });
  session.editor?.status?.onAgentChosen(agentId);
  // Re-confirming the agent already shown keeps its folders as they are.
  if (!(sameAgent && prevScreen?.agentId === agentId)) showAgentWorkdir(rt, session, tid, agentId);

  if (pending) {
    session.editor?.status?.peekOptions();
    paintTopicList(rt);
    return;
  }
  const setupSeq = ++session.launchSetupSeq;
  session.launchSetupTopic = tid;
  void post('api/topics/setup', { topic: tid, agent: agentId }, 1)
    .then((r) => r.json().then((j: { ok?: boolean; agent?: string; cwd?: string; error?: string }) => ({ r, j })))
    .then(({ r, j }) => {
      if (session.topicId !== tid || setupSeq !== session.launchSetupSeq) return;
      if (!r.ok || !j.ok) {
        rollbackAgentChoice(session, els, prevLaunch, prevScreen, j.error || tr('common.networkError'));
        return;
      }
      if (j.cwd) banners?.setLaunchCwd(j.cwd);
      session.editor?.status?.peekOptions();
    })
    .catch(() => {
      if (session.topicId !== tid || setupSeq !== session.launchSetupSeq) return;
      rollbackAgentChoice(session, els, prevLaunch, prevScreen, tr('common.networkError'));
    });
}

function browseLaunchWorkdir(rt: AppRuntime, session: TopicEditorSession, tid: string, dir: string): void {
  const agentId = session.launch?.current;
  if (!agentId || (!tid && !session.pending)) return;
  const banners = session.editor?.transcript?.banners;
  const cached = rt.state.launchCache.screen(agentId, dir);
  if (cached) {
    const cwd = banners?.getLaunchWorkdir()?.current || cached.root || cached.browsing;
    banners?.setLaunchWorkdir(withCurrentWorkdir(cached, cwd), false);
    return;
  }
  banners?.setLaunchWorkdir(null, true);
  loadLaunchWorkdirs(rt, session, tid, agentId, { dir });
}

function refreshLaunchWorkdir(rt: AppRuntime, session: TopicEditorSession, tid: string, dir: string): void {
  const agentId = session.launch?.current;
  if (!agentId || (!tid && !session.pending)) return;
  session.editor?.transcript?.banners.setLaunchWorkdir(null, true);
  loadLaunchWorkdirs(rt, session, tid, agentId, { dir, refresh: true, preserveOnError: true });
}

/**
 * Ask the gateway for its launch snapshot (`GET /api/launch`) and keep it. `force` (the launcher's
 * refresh) has it listed afresh and forgets every folder the page had; otherwise the gateway answers
 * from its own copy while that is under an hour old. One ask at a time unless forced.
 */
function refreshLaunch(rt: AppRuntime, force = false): Promise<boolean> {
  const { state } = rt;
  if (state.launchFetch && !force) return state.launchFetch;
  const asked = pageFetch(`api/launch${force ? '?refresh=1' : ''}`, { credentials: 'same-origin', cache: 'no-store' })
    .then((r) => (r.ok ? (r.json() as Promise<LaunchSnapshot>) : null))
    .then((snap) => {
      if (!snap || !Array.isArray(snap.roots)) return false;
      if (force) state.launchCache.clearScreens();
      state.launchCache.takeSnapshot(snap, Date.now());
      const main = mainSession(state);
      // A draft opened before any snapshot was here is drawn now.
      if (isDraft(main) && !main.launch && !main.editor?.transcript?.banners.hasLaunch()) drawDraftLauncher(rt, main, true);
      return true;
    })
    .catch(() => false)
    .finally(() => {
      if (state.launchFetch === asked) state.launchFetch = null;
    });
  state.launchFetch = asked;
  return asked;
}

/** The hourly ask: only from a page someone has in front of them, and only for a copy an hour old. */
function maybeRefreshLaunch(rt: AppRuntime): void {
  if (!rt.state.bootstrapped || document.visibilityState === 'hidden') return;
  if (rt.state.launchCache.isStale(Date.now())) void refreshLaunch(rt);
}

function wireTopicHistory(rt: AppRuntime): void {
  rt.topicHistory = new TopicHistory({
    win: window,
    urlFor: currentTopicUrl,
    getCurrentTopic: () => mainSession(rt.state)?.topicId || rt.state.topic,
    hasTopic: (id) => Boolean(topicById(rt.state, id)),
    switchToTopic: (id) => switchTopic(rt, id, { fromHistory: true }),
    focusMainTopic: () => {
      const id = mainSession(rt.state)?.topicId || rt.state.topic;
      if (id) ensureTopicEditorOpen(rt, id);
    },
    openHistory: (id) => void openTalk(rt, id),
    closeHistory: (id) => {
      const panelId = `history:${id}`;
      if (rt.shell.dock.getPanel(panelId)) rt.shell.dock.removePanel(panelId);
    },
  });
}

function wireLaunchRefresh(rt: AppRuntime): void {
  document.addEventListener('visibilitychange', () => maybeRefreshLaunch(rt));
  setInterval(() => maybeRefreshLaunch(rt), LAUNCH_CHECK_MS);
}

/**
 * The agent card's refresh: the gateway lists every agent and starting folder again, and every
 * folder the page had is forgotten; the one on screen is shown afresh. With the folder card's own
 * refresh, the only time the launcher asks for what it has already been shown.
 */
function refreshLaunchAgents(rt: AppRuntime, session: TopicEditorSession, els: TopicEditorElements, tid: string): void {
  const banners = session.editor?.transcript?.banners;
  const token = session.enterToken;
  banners?.setLaunchAgentsBusy(true);
  void refreshLaunch(rt, true).then((ok) => {
    if (token !== session.enterToken) return;
    session.editor?.transcript?.banners.setLaunchAgentsBusy(false);
    if (!ok) {
      els.noteEl.textContent = tr('common.networkError');
      return;
    }
    const agents = rt.state.launchCache.agents();
    if (session.launch && agents) {
      const { agentChosen, cwdChosen, current } = session.launch;
      session.launch = { ...agents, current, ...(agentChosen ? { agentChosen } : {}), ...(cwdChosen ? { cwdChosen } : {}) };
      session.editor?.transcript?.banners.syncLaunch(true);
    }
    showRefreshedWorkdir(rt, session, tid);
  });
}

/** After a refresh, the folder on screen as listed now: the starting folder from the snapshot, any other asked for. */
function showRefreshedWorkdir(rt: AppRuntime, session: TopicEditorSession, tid: string): void {
  const banners = session.editor?.transcript?.banners;
  const shown = banners?.getLaunchWorkdir();
  const agentId = session.launch?.current;
  if (!shown || !agentId || shown.agentId !== agentId) return;
  const root = rt.state.launchCache.screen(agentId);
  if (root && root.browsing === shown.browsing) {
    banners?.setLaunchWorkdir(withCurrentWorkdir(root, shown.current || root.root || root.browsing), false);
    return;
  }
  refreshLaunchWorkdir(rt, session, tid, shown.browsing);
}

function setMkdirBusy(picker: HTMLElement, busy: boolean, error?: string): void {
  const input = picker.querySelector<HTMLInputElement>('.wd-mkdir-input');
  const submit = picker.querySelector<HTMLButtonElement>('button[data-wd-mkdir-submit]');
  const err = picker.querySelector<HTMLElement>('.wd-mkdir-err');
  if (input) input.disabled = busy;
  if (submit) {
    submit.disabled = busy;
    submit.textContent = busy ? tr('workdir.creating') : tr('workdir.create');
  }
  if (err) {
    err.textContent = error ?? '';
    err.hidden = !error;
  }
}

function invalidateWorkdirCache(state: AppState, agentId: string, dir: string): void {
  state.launchCache.dropScreen(agentId, dir);
}

function createTopicWorkdir(
  rt: AppRuntime,
  session: TopicEditorSession,
  tid: string,
  req: WorkdirMkdirRequest,
): void {
  if (!tid && !isDraft(session)) return;
  const seq = req.mode === 'launch' ? ++session.launchWdSeq : 0;
  const token = session.enterToken;
  setMkdirBusy(req.picker, true);
  const body = { ...(tid ? { topic: tid } : {}), agent: req.agentId, dir: req.dir, name: req.name };
  void post('api/topics/workdirs/mkdir', body, 1)
    .then((r) =>
      r
        .json()
        .catch(() => ({}))
        .then((j: { ok?: boolean; path?: string; screen?: WorkdirScreen; error?: string }) => ({ r, j })),
    )
    .then(({ r, j }) => {
      if (!answersFor(session, tid, token)) return;
      if (req.mode === 'launch' && seq !== session.launchWdSeq) return;
      if (!r.ok || !j.ok) {
        setMkdirBusy(req.picker, false, j.error || tr('common.networkError'));
        req.picker.querySelector<HTMLInputElement>('.wd-mkdir-input')?.focus();
        return;
      }
      invalidateWorkdirCache(rt.state, req.agentId, req.dir);
      if (req.mode === 'launch' && j.screen && typeof j.screen.browsing === 'string') {
        cacheWorkdirScreen(rt.state, j.screen);
        session.editor?.transcript?.banners.setLaunchWorkdir(j.screen, false);
        return;
      }
      setMkdirBusy(req.picker, false);
      const bar = req.picker.querySelector<HTMLElement>('.wd-mkdir');
      if (bar) bar.hidden = true;
      const input = req.picker.querySelector<HTMLInputElement>('.wd-mkdir-input');
      if (input) input.value = '';
      req.picker.querySelector<HTMLButtonElement>('button.wd-refresh')?.click();
    })
    .catch(() => {
      if (!answersFor(session, tid, token)) return;
      if (req.mode === 'launch' && seq !== session.launchWdSeq) return;
      setMkdirBusy(req.picker, false, tr('common.networkError'));
      req.picker.querySelector<HTMLInputElement>('.wd-mkdir-input')?.focus();
    });
}

/** A draft only remembers the folder; it goes to the server with the agent when the topic is opened. */
function pickDraftWorkdir(session: TopicEditorSession & { pending: PendingTopic }, agentId: string, cwd: string): void {
  const sameAgent = session.pending.agent === agentId;
  session.pending.agent = agentId;
  session.pending.cwd = cwd;
  if (session.launch) session.launch = { ...session.launch, agentChosen: true, cwdChosen: true };
  session.editor?.transcript?.banners.setLaunchCwd(cwd, { fold: true });
  // The strip already reads this agent: picking its folder changes nothing there.
  if (sameAgent) return;
  session.editor?.status?.onAgentChosen(agentId);
  session.editor?.status?.peekOptions();
}

function pickLaunchWorkdir(
  rt: AppRuntime,
  session: TopicEditorSession,
  els: TopicEditorElements,
  tid: string,
  cwd: string,
): void {
  const agentId = session.launch?.current;
  if (!agentId || (!tid && !session.pending)) return;
  // Cancel any in-flight background directory refresh so it cannot overwrite the chosen path.
  ++session.launchWdSeq;
  if (isDraft(session)) {
    pickDraftWorkdir(session, agentId, cwd);
    paintTopicList(rt);
    return;
  }
  if (session.launch) session.launch = { ...session.launch, agentChosen: true, cwdChosen: true };
  session.editor?.transcript?.banners.setLaunchCwd(cwd, { fold: true });
  session.editor?.status?.onAgentChosen(agentId);
  const setupSeq = ++session.launchSetupSeq;
  session.launchSetupTopic = tid;
  void post('api/topics/setup', { topic: tid, agent: agentId, cwd }, 1)
    .then((r) => r.json().then((j: { ok?: boolean; agent?: string; cwd?: string; error?: string }) => ({ r, j })))
    .then(({ r, j }) => {
      if (session.topicId !== tid || setupSeq !== session.launchSetupSeq) return;
      if (!r.ok || !j.ok) {
        els.noteEl.textContent = j.error || tr('common.networkError');
        return;
      }
      if (j.cwd) session.editor?.transcript?.banners.setLaunchCwd(j.cwd);
      session.editor?.status?.peekOptions();
    })
    .catch(() => {
      if (session.topicId !== tid || setupSeq !== session.launchSetupSeq) return;
      els.noteEl.textContent = tr('common.networkError');
    });
}

const formDrafts: AskFormDrafts = new Map();

function buildTranscriptDeps(rt: AppRuntime, els: TopicEditorElements, getTopicId: () => string) {
  const { state, icons, codeView } = rt;
  const session = getOrCreateSession(state, els.root);
  return {
    log: els.log,
    formDrafts,
    btwBox: els.btwBox,
    btwQ: els.btwQ,
    btwBody: els.btwBody,
    btwClose: els.btwClose,
    machineNoteEl: els.machineNoteEl,
    subagentTrayEl: els.subagentTrayEl,
    getTasks: () => state.bgTasks.get(getTopicId()),
    forkNote: els.forkNote,
    getExtraCodeRoots: () => Array.from(document.querySelectorAll<HTMLElement>('.wb-reader-editor')),
    getData: () => session.data,
    getEls: () => session.els,
    getTopic: getTopicId,
    getTopics: () => state.topics,
    topicById: (id: string) => topicById(state, id) ?? null,
    getEpoch: () => state.epoch,
    isSynced: () => session.synced,
    isStale: () => session.stale,
    isTranscriptDamaged: () => session.transcriptDamaged,
    isEntering: () => session.entering,
    getLaunch: () => session.launch,
    keyOf,
    isHistory: (m: TranscriptMessage | undefined) => isHistory(state, m),
    getIcons: () => icons,
    formatStatusClock: stClock,
    codeView,
    copyText: (s: string, cb: (ok: boolean) => void) => session.editor?.composer?.copyText(s, cb),
    hasOutbox: (nonce: string) => Boolean(session.editor?.composer?.hasOutbox(nonce)),
    claim: (m: TranscriptMessage) => Boolean(session.editor?.composer?.claim(m as unknown as WebMessage)),
    adoptLegacy: (m: TranscriptMessage) => Boolean(session.editor?.composer?.adoptLegacy(m as unknown as WebMessage)),
    showUnsent: (tId: string) => session.editor?.composer?.showUnsent(tId),
    cacheSave: () => rt.cacheService.scheduleSave(session.topicId),
    getHistoryMessage: () => undefined,
    repaintHistoryMessage: () => {},
    paintTopics: () => rt.events.emit('topic.list', { topics: toTopicInfos(state.topics) }),
    paintStatus: () => session.editor?.status?.paintStatus(),
    switchTopic: (id: string) => switchTopic(rt, id),
    openTopicLink: (id: string) => switchTopic(rt, id, { push: true }),
    openGone: (id: string) => void openTalk(rt, id, undefined, { push: true }),
    isNarrow: () => rt.shell.getMode() !== 'desktop',
    setSidebar: (open: boolean) => rt.shell.setPartVisible('sidebar', open),
    openShot: (img: HTMLImageElement) => {
      void rt.commands.execute(READER_OPEN_IMAGE_COMMAND, { src: img.src, alt: img.alt, restoreFocus: img });
    },
    sendCommand: (cmd: string) => session.editor?.composer?.command(cmd),
    onLaunchShown: (agentId: string) => handleLaunchShown(rt, session, getTopicId(), agentId),
    selectLaunchAgent: (agentId: string) => {
      const tid = getTopicId();
      if (tid || session.pending) selectLaunchAgent(rt, session, els, tid, agentId);
    },
    refreshLaunchAgents: () => refreshLaunchAgents(rt, session, els, getTopicId()),
    browseLaunchWorkdir: (dir: string) => browseLaunchWorkdir(rt, session, getTopicId(), dir),
    refreshLaunchWorkdir: (dir: string) => refreshLaunchWorkdir(rt, session, getTopicId(), dir),
    pickLaunchWorkdir: (cwd: string) => pickLaunchWorkdir(rt, session, els, getTopicId(), cwd),
    createWorkdir: (req: WorkdirMkdirRequest) => createTopicWorkdir(rt, session, getTopicId(), req),
    openReader: (link: Element) => {
      void rt.commands.execute(READER_OPEN_COMMAND, link);
    },
    openCardView: (card: PluginCard, view: PluginCardOpenView) => {
      const topic = getTopicId();
      void rt.commands.execute(CMD_GATEWAY_PLUGINS_OPEN_VIEW, {
        plugin: card.pluginId,
        title: card.title,
        ...view,
        ...(topic ? { topic } : {}),
      });
    },
    onHandoff: (handoff: HandoffAction, btn: HTMLButtonElement) => {
      if (btn.disabled) return;
      btn.disabled = true;
      btn.classList.add('busy');
      const cur = topicById(state, session.topicId || getTopicId());
      const draft = buildHandoffDraft(handoff, cur);
      const cwd = handoff.workdir && handoff.sameHost !== false ? handoff.workdir : undefined;
      let errMsg: string | undefined;
      void createTopic(rt, {
        agent: handoff.agentId,
        ...(cwd ? { cwd } : {}),
        draft,
        onError: (err) => {
          errMsg = err;
        },
      }).then((ok) => {
        btn.disabled = false;
        btn.classList.remove('busy');
        if (!ok) {
          els.noteEl.textContent = tr('topic.createFailed', { err: errMsg || tr('topic.createReachErr') });
        }
      });
    },
    deliverLocal: (nonce: string) => session.editor?.composer?.deliver(nonce),
    copyLocal: (nonce: string, btn: Element) => {
      if (btn instanceof HTMLElement) session.editor?.composer?.copyLocal(nonce, btn);
    },
    discardLocal: (nonce: string) => session.editor?.composer?.discardLocal(nonce),
    onLoadOlder: () => {
      void loadOlderPage(rt, session);
    },
    onViewportShown: () => {
      maybeFillShortViewport(rt, session);
    },
    onJumpToMessage: (msgId: string) => {
      void jumpToMessage(rt, session, msgId);
    },
    decision: buildDecisionDeps(rt),
  };
}

function buildStatusDeps(rt: AppRuntime, els: TopicEditorElements, getTopicId: () => string) {
  const { state, icons } = rt;
  const session = getOrCreateSession(state, els.root);
  return {
    statusEl: els.statusEl,
    modelEl: els.modelEl,
    planEl: els.planEl,
    goalEl: els.goalEl,
    pendingQueueEl: els.pendingQueueEl,
    askBar: {
      el: els.askBarEl,
      log: els.log,
      findMessageEl: (msgId: string) => session.editor?.transcript?.findMessageEl(msgId) ?? null,
      onJump: (msgId: string) => jumpToMessage(rt, session, msgId),
    },
    modelPopEls: {
      modelPop: els.modelPop,
      mpList: els.mpList,
      mpFilter: els.mpFilter,
      mpAgent: els.mpAgent,
      mpHeading: els.mpHeading,
      mpFoot: els.mpFoot,
      mpClose: els.mpClose,
    },
    getTopic: getTopicId,
    draftAgent: () => (isDraft(session) ? session.pending.agent : undefined),
    openDraft: () =>
      isDraft(session)
        ? openDraft(rt, session.pending).then((id) => Boolean(id) && session.topicId === id)
        : Promise.resolve(Boolean(session.topicId)),
    isSynced: () => session.synced,
    hasLauncher: () => Boolean(session.editor?.transcript?.banners.hasLaunch()),
    hasMessages: () => Boolean(els.log.querySelector('.m')),
    narrow: () => rt.shell.getMode() !== 'desktop',
    getIcons: () => icons.icon,
    inl,
    setNote: (msg: string) => {
      els.noteEl.textContent = msg;
    },
    onRetireLocalNonce: (nonce: string) => session.editor?.composer?.retireLocalNonce(nonce),
    onRecallContent: (content: string) => session.editor?.composer?.recallContent(content),
  };
}

function buildComposerDeps(rt: AppRuntime, els: TopicEditorElements, getTopicId: () => string) {
  const { state, icons, boot, overlays } = rt;
  const session = getOrCreateSession(state, els.root);
  return {
    els: {
      input: els.input,
      chips: els.chips,
      hints: els.hints,
      note: els.noteEl,
      picker: els.picker,
      attachBtn: els.attachBtn,
      micBtn: els.micBtn,
      composerForm: els.composerForm,
      copyRefBtn: null,
      killBtn: document.createElement('button'),
      stopBtn: els.stopBtn,
    },
    overlays,
    instanceId: boot.instance || 'web',
    drafts: rt.draftStore,
    unsent: rt.unsentStore,
    getTopic: getTopicId,
    holdSend: () => {
      if (!isDraft(session)) return false;
      void sendFromDraft(rt, session);
      return true;
    },
    onSendMoved: (id: string, accepted: boolean) => {
      for (const s of sessionsForTopic(state, id)) {
        const cards = s.editor?.transcript;
        if (accepted) cards?.decision.accepted(id);
        else cards?.decision.sync();
      }
    },
    draftKey: () => (isDraft(session) ? session.pending.key : ''),
    getTopics: () => state.topics,
    topicById: (id: string) => topicById(state, id),
    getEpoch: () => state.epoch,
    isNarrow: () => rt.shell.getMode() !== 'desktop',
    isHistoryOpen: () => false,
    getHistoryRef: () => null,
    getIcons: () => icons.icon,
    openShot: (img: HTMLImageElement) => {
      void rt.commands.execute(READER_OPEN_IMAGE_COMMAND, { src: img.src, alt: img.alt, restoreFocus: img });
    },
    settleAdopted: () => {},
    cacheSave: () => rt.cacheService.scheduleSave(session.topicId),
    topicStatus: ({
      addLocalPending: (item) => session.editor?.status?.addLocalPending(item),
      removeLocalPending: (nonce) => session.editor?.status?.removeLocalPending(nonce) ?? false,
      hasLocalPending: (nonce) => session.editor?.status?.hasLocalPending(nonce) ?? false,
    }) satisfies ComposerTopicStatusBridge,
    transcript: {
      getMessage: (key: string) => session.data[key] as unknown as LocalBubbleMessage | undefined,
      setMessage: (key: string, msg: LocalBubbleMessage) => {
        session.data[key] = msg as unknown as TranscriptMessage;
      },
      deleteMessage: (key: string) => session.editor?.transcript?.retireLocalKey(key),
      hasElement: (key: string) => Boolean(session.els[key]),
      removeElement: (key: string) => {
        const el = session.els[key];
        if (el) {
          el.remove();
          delete session.els[key];
        }
      },
      adoptElement: (fromKey: string, toKey: string) => session.editor?.transcript?.transferLocalKey(fromKey, toKey),
      paint: (key: string) => session.editor?.transcript?.paint(key),
      drop: (key: string) => session.editor?.transcript?.drop(key),
      sinkLocals: () => session.editor?.transcript?.sinkLocals(),
      syncEmptyNote: () => session.editor?.transcript?.banners.syncEmptyNote(),
      atBottom: () => Boolean(session.editor?.transcript?.scroll.atBottom()),
      toBottom: () => session.editor?.transcript?.scroll.toBottom(),
      onBtwAsked: (key: string, msg: LocalBubbleMessage) => {
        const trCtrl = session.editor?.transcript;
        if (trCtrl && trCtrl.btwAsked(key, msg as unknown as TranscriptMessage) !== null) {
          trCtrl.btw.open(key);
        }
      },
      onClaimKeyMoved: (fromKey: string, toKey: string) => session.editor?.transcript?.btw.transferKey(fromKey, toKey),
    },
  };
}

function buildTopicPluginDeps(rt: AppRuntime): Pick<BuiltinPluginsDeps, 'topics' | 'topic'> {
  const { boot, icons, overlays, registry, shell, state } = rt;
  return {
    topics: {
      instanceId: boot.instance || 'web',
      overlays,
      registry,
      getIcons: () => icons.icon,
      getTopics: () => listedTopics(state),
      getAllTopics: () => state.topics,
      getActiveTopicId: () => {
        const focused = focusedSession(state);
        return isDraft(focused) ? focused.pending.key : state.topic;
      },
      onDiscardDraft: (key) => discardDraft(rt, key),
      getOnScreen: () => rt.readsService.onScreen(),
      unreadOf: (t) => rt.readsService.unreadOf(t),
      needsRead: (t) => rt.readsService.needsRead(t),
      canOpenInNewTab: () => shell.getMode() === 'desktop',
      canOpenInNewWindow: () => canOpenTopicWindow(shell),
      onOpenInNewWindow: (id) => openTopicWindow(rt, id),
      onGoToWaiting: (id) => goToWaiting(rt, id),
      onCreateTopic: () => createTopic(rt),
      ...(rt.boot.files ? { files: { api: rt.api, open: (b: FilesPanelBookmark) => openBookmark(rt, b) } } : {}),
      prefetchDeps: {
        isDbAvailable: () => rt.cacheService.isDbAvailable(),
        isStreamParked: () => rt.streamClient.isParked(),
        isStreamOpen: () => rt.streamClient.isOpen(),
        getEpoch: () => state.epoch,
        isOpen: (id) => sessionsForTopic(state, id).length > 0 || state.streamSet.includes(id),
        getVersion: (id) => rt.cacheService.getVersion(id),
        isNewer: (a, b) => rt.cacheService.isNewer(a, b),
        peekCache: (id) => rt.cacheService.peek(id),
        getCache: (id) => rt.cacheService.get(id),
        putCache: (id, msgs, meta) => {
          const written = rt.cacheService.put(id, msgs, meta);
          // A copy of this run is what lets the stream follow the topic from here.
          scheduleStreamPlan(rt);
          return written;
        },
        snapshotMsgs: (d) => rt.cacheCore.snapshotMsgs(d),
      },
      onStarTopic: async (id, nextStarred) => {
        await post('api/topics/star', { topic: id, starred: nextStarred }, 0);
      },
      onForkTopic: (id) => forkTopic(rt, id),
      onPromoteTopic: async (id) => {
        await post('api/topics/promote', { topic: id }, 0);
      },
      onEndTopic: async (id) => {
        const ids = subtreeOf(id, state.topics)
          .filter((t) => Boolean(t.live))
          .map((t) => t.id);
        if (ids.length === 0) return;
        await post('api/topics/kill', { topic: id, topics: ids }, 0);
      },
      onDeleteTopic: (id) => deleteTopic(rt, id),
      onMarkAllRead: (list) => {
        void rt.readsService.markAllRead(list, 'topics', () => {});
      },
      onClearUnstarred: async () => {
        await post('api/topics/clear', {}, 0);
      },
    },
    topic: {
      registry,
      overlays,
      instanceId: boot.instance || 'web',
      resolveIcon: (name) => icons.icon[name] ?? '',
      // The terminal is one of the project's tools, listed beside the transcript (quickTools).
      getTopicTools: (topic) =>
        registry
          .listAvailableTopicTools(topic)
          .filter((tool) => tool.id !== TERMINAL_TOOL)
          .map((tool) => topicToolDescriptor(shell, tool, topic)),
      getQuickTools: (topic) => quickTools(rt, topic),
      onQuickTool: (toolId, topicId) => toggleQuickTool(rt, toolId, topicId),
      onToggleTopicTool: (toolId, topicId) => {
        const tool = registry.getTopicTool(toolId);
        if (tool?.onClick) {
          const topic = state.topics.find((t) => t.id === topicId);
          if (topic) tool.onClick(topic);
          return;
        }
        shell.tools.toggle(toolId, { topicId });
        for (const s of state.sessions.values()) s.editor?.refreshHeader();
      },
      onToggleSidebar: () => {
        shell.setPartVisible('sidebar', !shell.isPartVisible('sidebar'));
      },
      notify: (msg) => shell.notify(msg),
      isNarrow: () => shell.getMode() !== 'desktop',
      getWaitingCount: () => waitingCount(rt),
      getSideViews: () => sideViewDescriptors(shell),
      onToggleSideView: (viewId) => {
        shell.toggleView(viewId);
      },
      getSecondaryToggle: () => shell.secondaryToggleState(),
      onToggleSecondary: () => {
        shell.toggleSecondarySide();
      },
      onForkTopic: (id) => void forkTopic(rt, id),
      onRewindTopic: (id, turn) => void rewindTopic(rt, id, turn),
      onPromoteTopic: (id) => {
        void post('api/topics/promote', { topic: id }, 0);
      },
      onDeleteTopic: (id) => void deleteTopic(rt, id),
      onCloseIdle: () => void rt.commands.execute('status.closeIdle'),
      onEditorCreated: (handle) => handleEditorMounted(rt, handle),
      onEditorFocused: (handle) => {
        const pid = handle.getPanelId();
        if (pid) setFocusedTopicSession(rt, pid);
      },
      onEditorDisposed: (handle) => handleEditorDisposed(rt, handle),
      onRegisterInsertHandler: (handler) => {
        state.insertHandler = handler;
      },
      ...buildTopicEditorDeps(rt),
    },
  };
}

function buildFilesDeps(rt: AppRuntime, codeBlocks: (root: Element) => void): FilesPluginDeps {
  return {
    filesEnabled: Boolean(rt.boot.files),
    api: rt.api,
    codeView: rt.codeView,
    codeBlocks,
    overlays: rt.overlays,
    topicAgents: () => topicAgentPlaces(rt),
    openTopicAt: (at) => openDraftTopicAt(rt, at),
    showComposer: () => closeMobileSidebar(rt),
    upload: async (...args) => {
      const res = await xhrUpload(...args);
      if (res.status === 401) checkSignIn(rt, true);
      return res;
    },
  };
}

function buildGatewayPluginsDock(shell: WorkbenchShell): PluginViewDockAdapter {
  return {
    getMode: () => shell.getMode(),
    isSolo: () => shell.isSolo(),
    getEditorWidth: () => document.querySelector('.wb-editor-area')?.getBoundingClientRect().width || window.innerWidth,
    getActiveGroupId: () => shell.dock.getActiveGroupId(),
    getActiveGroupPanel: () => shell.dock.getActiveGroupPanel(),
    getGroups: () => shell.dock.getGroups(),
    getPanel: (id) => shell.dock.getPanel(id),
    setActiveGroup: (groupId) => shell.dock.setActiveGroup(groupId),
    removePanel: (id) => shell.dock.removePanel(id),
    maximizeGroup: (groupId) => shell.dock.maximizeGroup(groupId),
    exitMaximized: () => shell.dock.exitMaximized(),
    getMaximizedGroup: () => shell.dock.getMaximizedGroup(),
    closeMobileDrawers: () => shell.closeMobileDrawers(),
    openEditor: (kind, input, opts) => shell.editors.open(kind, input, opts),
    revealView: (id) => shell.views.reveal(id) !== undefined,
    onDidLayoutChange: shell.dock.onDidLayoutChange,
  };
}

function buildGatewayPluginsDeps(rt: AppRuntime): BuiltinPluginsDeps['gatewayPlugins'] {
  return {
    fetchFn: pageFetch,
    overlays: rt.overlays,
    onBadgeChange: () => rt.registry.refreshActivityBadges(),
    isDesktop: () => rt.shell.getMode() === 'desktop',
    dock: buildGatewayPluginsDock(rt.shell),
    notify: (msg) => rt.shell.notify(msg),
    closeSide: () => rt.shell.setPartVisible('secondary', false),
    refreshViewTitles: () => rt.shell.refreshViewTitles(),
    getAgentCatalog: () => rt.state.launchCache.agents(),
    loadAgentCatalog: () => refreshLaunch(rt),
    getOfflineMarks: () => offlineMarks(rt.state.offline, stClock),
    getIcons: () => rt.icons,
  };
}

function buildBuiltinDeps(rt: AppRuntime): BuiltinPluginsDeps {
  const { boot, icons, overlays, commands, keybindings, registry, shell, storage, state, codeView, api } = rt;
  const codeBlocks = (root: Element): void => focusedSession(state)?.editor?.transcript?.codeBlocks.enhance(root);
  return {
    ...buildTopicPluginDeps(rt),
    extrasLoader: createExtrasLoader({ onFailed: () => checkSignIn(rt, false) }),
    history: {
      getIcons: () => icons.icon,
      readTopic: (id) => historyOf(rt, id),
      codeBlocks,
      openShot: (img) => {
        if (img instanceof HTMLImageElement) {
          void rt.commands.execute(READER_OPEN_IMAGE_COMMAND, {
            src: img.src,
            alt: img.alt,
            restoreFocus: img,
          });
        }
      },
    },
    schedules: {
      overlays,
      registry,
      getIcons: () => icons.icon,
      unreadOf: (t) => rt.readsService.unreadOf(t as unknown as Topic),
      getOnScreen: () => rt.readsService.onScreen(),
      markAllRead: async (list) => {
        await rt.readsService.markAllRead(list as unknown as Topic[], tr('topic.nounPlural'), (msg) =>
          console.warn('[schedules]', msg),
        );
      },
      canOpenInNewTab: () => shell.getMode() === 'desktop',
      onStarTopic: async (id, nextStarred) => {
        await post('api/topics/star', { topic: id, starred: nextStarred }, 0);
      },
      onEndTopic: async (id) => {
        const ids = subtreeOf(id, state.topics)
          .filter((t) => Boolean(t.live))
          .map((t) => t.id);
        if (ids.length === 0) return;
        await post('api/topics/kill', { topic: id, topics: ids }, 0);
      },
      onBadgeChange: () => registry.refreshActivityBadges(),
    },
    skills: {
      icons: () => icons.icon,
      codeView,
      overlays,
    },
    gatewayPlugins: buildGatewayPluginsDeps(rt),
    notifications: {
      sources: [createSkillSearchesSource()],
      onBadgeChange: () => registry.refreshActivityBadges(),
    },
    settings: {
      instrOk: Boolean(boot.instructions),
      listDeviceSections: () => registry.listSettingsSections(),
      onDidChangeDeviceSections: registry.onDidChangeSettings,
      getEpoch: () => state.epoch,
      getTopic: () => state.topic,
      getTopics: () => state.topics,
      post,
      fetchFn: pageFetch,
      onReady: (bridge) => {
        state.settingsBridge = bridge;
      },
    },
    changes: {
      api,
      codeView,
      filesEnabled: Boolean(boot.files),
      narrow: () => shell.getMode() !== 'desktop',
      lookupTurnMessage: (topicId, turn) => lookupTopicTurnMessage(state, topicId, turn),
      jumpToMessage: (topicId, msgId) => {
        const target =
          sessionsForTopic(state, topicId).find((s) => s.panelId === state.focusedPanelId) ??
          sessionsForTopic(state, topicId)[0];
        if (shell.getMode() !== 'desktop') shell.setPartVisible('secondary', false);
        if (target) void jumpToMessage(rt, target, msgId);
      },
    },
    files: buildFilesDeps(rt, codeBlocks),
    terminal: {
      boot,
      toggleTool: (topicId) => shell.tools.toggle('terminal', { topicId }),
      minimizePanel: () => shell.setPartVisible('panel', false),
      post,
      storage,
      resolveIcon: (name) => icons.icon[name] ?? '',
    },
    reader: {
      boot,
      doc: document,
      win: window,
      fetchFn: pageFetch,
      notify: (msg) => shell.notify(msg),
      overlays,
      codeView,
      codeBlocks,
    },
    status: {
      storage,
      overlays,
      appElement: rt.workbenchRoot,
      notify: rt.notifyBridge,
      version: boot.version ? `v${boot.version}` : boot.build ? boot.build.slice(0, 7) : '',
      getPluginErrors: () => [...rt.pluginManager.getErrors(), ...rt.externalPluginErrors],
      onPluginError: (cb) => {
        const sub1 = rt.pluginManager.onDidError(cb);
        const sub2 = rt.externalPluginErrorEmitter.event(cb);
        return {
          dispose: () => {
            sub1.dispose();
            sub2.dispose();
          },
        };
      },
      onUpdateAvailable: (cb) => rt.updateEmitter.event(cb),
      onBeforeReload: () => {
        for (const s of state.sessions.values()) {
          if (s.topicId) s.editor?.composer?.stashDraft(s.topicId);
        }
      },
      onResetLayout: () => shell.resetLayout(),
      onRefreshStatusBar: (id) => shell.statusBarApi.refresh(id),
      emitEvent: (key, payload) => rt.events.emit(key, payload),
      postFn: post,
    },
    palette: {
      listTopics: () => toTopicInfos(shownTopics(state)),
      commands,
      keybindings,
      overlays,
    },
  };
}

function handleEditorMounted(rt: AppRuntime, handle: TopicEditorHandle): void {
  const { state } = rt;
  const session = getOrCreateSession(state, handle.els.root);
  const panelId = handle.getPanelId() || MAIN_PANEL_ID;
  session.panelId = panelId;
  session.pinned = panelId !== MAIN_PANEL_ID;
  session.editor = handle;
  session.topicId = handle.getTopicId();
  state.sessions.set(panelId, session);
  if (state.commands.length > 0) handle.composer?.setCommands(state.commands);
  if (state.offline.length > 0) handle.transcript?.takeMachines(state.offline);
  if (!session.pinned) {
    if (session.topicId) state.topic = session.topicId;
    state.focusedPanelId = panelId;
    return;
  }
  if (state.bootstrapped && session.topicId) {
    setFocusedTopicSession(rt, panelId);
    handle.composer?.loadDraftIfEmpty(session.topicId);
    handle.transcript?.banners.showSkeleton();
    enterSession(rt, session, session.topicId);
  }
}

function handleEditorDisposed(rt: AppRuntime, handle: TopicEditorHandle): void {
  const { state } = rt;
  const panelId = handle.getPanelId() || MAIN_PANEL_ID;
  const session = state.sessions.get(panelId);
  if (!session || session.editor !== handle) return;
  if (session.topicId) rt.cacheService.leave(session.topicId);
  state.sessions.delete(panelId);
  if (state.focusedPanelId === panelId) {
    const next = focusedSession(state);
    state.focusedPanelId = next?.panelId || MAIN_PANEL_ID;
    if (next?.topicId) {
      state.topic = next.topicId;
      const active = topicById(state, next.topicId);
      rt.events.emit('topic.active', { id: next.topicId, topic: active as unknown as TopicInfo | undefined });
    }
  }
  if (state.bootstrapped && session.topicId && sessionsForTopic(state, session.topicId).length === 0) {
    replanStream(rt);
  }
}

function resolveSyncTargets(rt: AppRuntime, topicId: string): { targets: TopicEditorSession[]; named: boolean } {
  const { state } = rt;
  const matched = sessionsForTopic(state, topicId);
  if (matched.length > 0) return { targets: matched, named: false };
  const main = mainSession(state);
  // A draft is no topic's editor: a sync for the topic left behind is not adopted into it.
  if (isDraft(main)) return { targets: [], named: false };
  if (main && !main.topicId) {
    main.topicId = topicId;
    if (!state.topic) state.topic = topicId;
    ensureTopicEditorOpen(rt, topicId);
    rt.topicHistory?.replace(topicId);
    return { targets: [main], named: true };
  }
  if (!state.topic) {
    state.topic = topicId;
    ensureTopicEditorOpen(rt, topicId);
    rt.topicHistory?.replace(topicId);
    const created = mainSession(state);
    return { targets: created ? [created] : [], named: true };
  }
  return { targets: [], named: false };
}

function windowOverlapsSession(
  session: TopicEditorSession,
  ev: Extract<WebEvent, { t: 'sync' }>,
  epoch: number,
): boolean {
  for (let i = 0; i < ev.messages.length; i++) {
    const m = ev.messages[i];
    if (!m || !m.id || m.settings || m.wasSettings) continue;
    if (session.els[`${m.g || epoch}:${m.id}`]) return true;
  }
  return false;
}

function syncSessionFromEvent(
  rt: AppRuntime,
  session: TopicEditorSession,
  ev: Extract<WebEvent, { t: 'sync' }>,
  named: boolean,
  overlaps: boolean,
): void {
  const scroll = session.editor?.transcript?.scroll;
  const arriving = scroll ? scroll.isArriving(session.entering) : false;
  const stick = scroll ? scroll.atBottom() : false;
  session.entering = false;
  session.settleOnResume = false;
  session.synced = true;
  session.stale = Boolean(ev.stale);
  session.transcriptDamaged = Boolean(ev.transcriptDamaged);
  if (ev.agents) rt.state.launchCache.takeAgents(ev.agents);
  session.launch = mergeSyncLaunch(session, ev);
  applySyncToSession(rt, session, ev, named, arriving, stick, overlaps);
  if (named) adoptCachedTopicMessages(rt, session, ev.topic);
  if (session.panelId === MAIN_PANEL_ID) rt.usage?.arrivals.current(session.topicId);
}

function mergeSyncLaunch(session: TopicEditorSession, ev: Extract<WebEvent, { t: 'sync' }>): LaunchChoice | null {
  if (ev.agents && session.launch && session.launchSetupTopic === ev.topic && session.launchSetupSeq > 0) {
    return {
      ...ev.agents,
      current: session.launch.current,
      ...(session.launch.agentChosen ? { agentChosen: true } : {}),
      ...(session.launch.cwdChosen ? { cwdChosen: true } : {}),
    };
  }
  return ev.agents || null;
}

function applySyncGlobals(
  rt: AppRuntime,
  ev: Extract<WebEvent, { t: 'sync' }>,
): { epochChanged: boolean; hasGlobals: boolean } {
  const { state } = rt;
  const prevEpoch = state.epoch;
  if (state.epochConfirmed && state.epoch && ev.epoch && ev.epoch !== state.epoch) rt.streamClient.checkBuild();
  state.epoch = ev.epoch || 0;
  state.epochConfirmed = state.epoch !== 0;
  const hasGlobals = ev.topics !== undefined;
  if (hasGlobals) {
    state.topics = ev.topics || [];
    state.offline = ev.offline || [];
    seedInitialTopicReads(rt);
  }
  if (ev.commands !== undefined) state.commands = ev.commands;
  if (ev.tv !== undefined) rt.streamClient.setTopicsVersion(ev.tv);
  return { epochChanged: Boolean(prevEpoch && state.epoch && prevEpoch !== state.epoch), hasGlobals };
}

function seedInitialTopicReads(rt: AppRuntime): void {
  if (rt.state.topicsSynced) return;
  rt.state.topicsSynced = true;
  rt.readsService.syncTopics(rt.state.topics);
}

function handleSyncEvent(rt: AppRuntime, ev: Extract<WebEvent, { t: 'sync' }>): void {
  const was = rt.state.topics;
  adoptSync(rt, ev);
  if (ev.topics !== undefined) keepReadingGone(rt, was);
}

function adoptSync(rt: AppRuntime, ev: Extract<WebEvent, { t: 'sync' }>): void {
  const { state } = rt;
  // A sync is the first sure sign the page is signed in: the snapshot can be asked for from here.
  maybeRefreshLaunch(rt);
  const { targets, named } = resolveSyncTargets(rt, ev.topic);
  if (targets.length === 0) {
    // Nobody shows that topic (a draft is open), but the list it carries is everyone's.
    if (applySyncGlobals(rt, ev).hasGlobals) rt.events.emit('topic.list', { topics: toTopicInfos(state.topics) });
    return;
  }

  const { epochChanged, hasGlobals } = applySyncGlobals(rt, ev);
  setTopicBgTasks(rt, ev.topic, ev.bgtasks);
  state.topicStatus.set(ev.topic, ev.status);
  state.topicPending.set(ev.topic, ev.pending || []);
  state.topicAsks.set(ev.topic, ev.asks || []);
  for (const session of targets) {
    const overlaps = !epochChanged && windowOverlapsSession(session, ev, state.epoch);
    session.autoFillPages = 0;
    updateSessionPagingFromSync(session, ev, epochChanged, overlaps);
    syncSessionFromEvent(rt, session, ev, named, overlaps);
    consumePendingJump(rt, session);
    maybeFillShortViewport(rt, session);
  }

  if (visibleTopicIds(rt).includes(ev.topic)) {
    const count = ev.totalCount ?? topicById(state, ev.topic)?.msgCount ?? ev.messages.length;
    rt.readsService.setCount(ev.topic, count);
  }
  const activeId = focusedSession(state)?.topicId || ev.topic;
  state.topic = activeId;
  if (ev.epoch) state.restarting = false;
  scheduleStreamPlan(rt);
  if (hasGlobals) rt.events.emit('topic.list', { topics: toTopicInfos(state.topics) });
  rt.events.emit('topic.active', { id: activeId, topic: topicById(state, activeId) as unknown as TopicInfo | undefined });
  rt.readsService.reportSeen();
  rt.registry.refreshActivityBadges();
}

function updateSessionPagingFromSync(
  session: TopicEditorSession,
  ev: Extract<WebEvent, { t: 'sync' }>,
  epochChanged: boolean,
  overlaps: boolean,
): void {
  const incomingHasMore = Boolean(ev.hasMore);
  const incomingOldest = ev.oldestSeq || 0;
  if (epochChanged || !incomingHasMore || !overlaps || session.oldestSeq <= 0) {
    session.hasMore = incomingHasMore;
    session.oldestSeq = incomingOldest;
  } else if (incomingOldest > 0 && incomingOldest < session.oldestSeq) {
    session.oldestSeq = incomingOldest;
  }
  session.loadingOlder = false;
  session.olderError = false;
}

function syncComposerAfterReconcile(
  composer: NonNullable<TopicEditorSession['editor']>['composer'],
  ev: Extract<WebEvent, { t: 'sync' }>,
): void {
  if (!composer) return;
  if (ev.recentNonces) {
    for (const nonce of ev.recentNonces) composer.retireLocalNonce(nonce);
  }
  composer.settleUnsure();
  if (ev.commands !== undefined) composer.setCommands(ev.commands);
}

function applySyncToSession(
  rt: AppRuntime,
  session: TopicEditorSession,
  ev: Extract<WebEvent, { t: 'sync' }>,
  named: boolean,
  arriving: boolean,
  stick: boolean,
  overlaps: boolean,
): void {
  const editor = session.editor;
  if (!editor) return;
  const { transcript, composer, status } = editor;
  if (named && composer) composer.loadDraftIfEmpty(session.topicId);
  if (transcript) {
    if (ev.topics !== undefined) transcript.takeMachines(ev.offline || []);
    transcript.repaintHistory();
  }
  if (composer) composer.showUnsent(session.topicId);
  const partial = Boolean(ev.hasMore) && overlaps;
  const dropDisconnected = Boolean(ev.hasMore) && !overlaps;
  if (transcript) transcript.reconcile(ev.messages, { partial, dropDisconnected, rewindAbove: ev.rewindAbove === true });
  syncComposerAfterReconcile(composer, ev);
  if (transcript) {
    syncOlderIndicator(session);
    transcript.banners.placeDivider();
    transcript.banners.syncEmptyNote();
    if (transcript.btw.isOpen()) transcript.btw.render(false);
  }
  rt.cacheService.scheduleSave(session.topicId);
  editor.els.noteEl.textContent = '';
  if (transcript) {
    if (arriving) transcript.scroll.land(session.els);
    else if (stick) transcript.scroll.toBottom();
    transcript.scroll.clearView();
  }
  if (status) {
    status.setStatus(ev.status);
    status.setPending(ev.pending);
    status.setAsks(ev.asks, arriving);
  }
  editor.refreshHeader();
}

function adoptCachedTopicMessages(rt: AppRuntime, session: TopicEditorSession, topicId: string): void {
  const token = session.enterToken;
  void rt.cacheService.get(topicId).then((c) => {
    if (
      c &&
      c.msgs.length &&
      topicId === session.topicId &&
      rt.state.sessions.get(session.panelId) === session &&
      token === session.enterToken &&
      !(session.panelId === MAIN_PANEL_ID && rt.state.creatingTopic)
    ) {
      session.editor?.transcript?.adopt(c.msgs as unknown as readonly TranscriptMessage[]);
    }
  });
}

/** A topic's background tasks changed: keep them, and repaint the bar of every pane showing it. */
function setTopicBgTasks(rt: AppRuntime, topicId: string, view: BackgroundTasksView | undefined): void {
  const { state } = rt;
  state.bgTasks.set(topicId, view ?? { tasks: [], settled: [] });
  for (const s of sessionsForTopic(state, topicId)) s.editor?.transcript?.tasksChanged();
}

function eventTargetTopic(state: AppState, evTopic?: string): string {
  return evTopic || mainSession(state)?.topicId || state.topic;
}

/** A message's key, as the transcript keys it (`keyOf`): its run, then its id. */
function messageKey(m: { readonly id?: unknown; readonly g?: unknown }, epoch: number): string {
  return `${typeof m.g === 'number' && m.g ? m.g : epoch}:${String(m.id)}`;
}

/** Put a message on a pane; false for a change to one the pane has not loaded, which is left to paging. */
function takeMessage(session: TopicEditorSession, ev: Extract<WebEvent, { t: 'msg' }>, epoch: number): boolean {
  const { msg, seq } = ev;
  if (!session.data[messageKey(msg, epoch)] && isBeforeLoaded(seq, session.oldestSeq)) {
    session.olderChanges?.push(msg);
    return false;
  }
  const editor = session.editor;
  editor?.composer?.claim(msg);
  editor?.transcript?.upsert(msg);
  editor?.transcript?.btw.onArrived(msg);
  editor?.status?.onMessageArrived();
  return true;
}

function handleMessageEvent(rt: AppRuntime, ev: Extract<WebEvent, { t: 'msg' }>): void {
  const { state } = rt;
  const { msg } = ev;
  const targetTopic = eventTargetTopic(state, ev.topic);
  const all = sessionsForTopic(state, targetTopic);
  if (all.length > 0 && state.settingsBridge?.handleMessage(msg)) return;
  // Only room.post() (and a new-in-gap mergeReplay) omits seq; emitChange() carries the message's seq.
  const key = messageKey(msg, state.epoch);
  const isNew = ev.seq === undefined && !all.some((s) => Boolean(s.data[key]));
  const taken = all.filter((s) => takeMessage(s, ev, state.epoch));
  if (all.length > 0 && taken.length === 0) return;
  for (const s of taken) s.editor?.status?.refreshAskBar();
  rt.cacheService.scheduleSave(targetTopic);
  if (isNew && countsAsNews(msg)) {
    if (visibleTopicIds(rt).includes(targetTopic)) rt.readsService.increment(targetTopic);
    const cur = topicById(state, targetTopic);
    if (cur) cur.msgCount = (cur.msgCount || 0) + 1;
  }
  rt.events.emit('topic.message', { topicId: targetTopic, message: msg });
  rt.events.emit('topic.list', { topics: toTopicInfos(state.topics) });
  rt.registry.refreshActivityBadges();
}

function handleTopicsEvent(
  rt: AppRuntime,
  ev: Extract<WebEvent, { t: 'topics' | 'topic-rows' }>,
): void {
  const { state } = rt;
  const was = state.topics;
  state.topics = ev.t === 'topics' ? ev.topics || [] : applyTopicRows(state.topics, ev);
  if (ev.t === 'topics') seedInitialTopicReads(rt);
  rt.streamClient.setTopicsVersion(ev.tv || 0);
  rt.events.emit('topic.list', { topics: toTopicInfos(state.topics) });
  rt.readsService.reportSeen();
  const known = new Set(state.topics.map((t) => t.id));
  for (const map of [state.topicStatus, state.topicPending, state.topicAsks, state.warmTried]) {
    for (const id of map.keys()) if (!known.has(id)) map.delete(id);
  }
  keepReadingGone(rt, was);
  for (const session of [...state.sessions.values()]) {
    if (session.pinned && session.topicId && !known.has(session.topicId)) {
      rt.shell.dock.removePanel(session.panelId);
    }
  }
  recoverMissingMainTopic(rt, known);
  rt.registry.refreshActivityBadges();
  for (const session of state.sessions.values()) session.editor?.refreshHeader();
  scheduleStreamPlan(rt);
}

function recoverMissingMainTopic(rt: AppRuntime, known: ReadonlySet<string>): void {
  const { state } = rt;
  const main = mainSession(state);
  if (!main?.topicId || known.has(main.topicId)) return;
  const first = state.topics.find((t) => sessionsForTopic(state, t.id).length === 0) ?? state.topics[0];
  if (!first) {
    void createTopic(rt);
    return;
  }
  if (sessionsForTopic(state, first.id).length > 0) rt.shell.dock.removePanel(MAIN_PANEL_ID);
  switchTopic(rt, first.id);
}

function handleReactEvent(rt: AppRuntime, ev: Extract<WebEvent, { t: 'react' }>): void {
  const targetTopic = eventTargetTopic(rt.state, ev.topic);
  const rk = `${rt.state.epoch}:${ev.id}`;
  let updated = false;
  for (const session of sessionsForTopic(rt.state, targetTopic)) {
    const m = session.data[rk];
    if (!m) continue;
    const kept = (m.reactions || []).filter((e) => e !== ev.emoji);
    m.reactions = ev.on ? kept.concat([ev.emoji]) : kept;
    session.editor?.transcript?.paint(rk);
    updated = true;
  }
  if (updated) rt.cacheService.scheduleSave(targetTopic);
}

function handleTypingEvent(rt: AppRuntime, on: boolean, evTopic?: string): void {
  const targetTopic = eventTargetTopic(rt.state, evTopic);
  const cur = topicById(rt.state, targetTopic);
  if (cur) cur.running = on;
  rt.events.emit('topic.list', { topics: toTopicInfos(rt.state.topics) });
  for (const session of sessionsForTopic(rt.state, targetTopic)) {
    const editor = session.editor;
    if (!on) editor?.transcript?.codeBlocks.sweep();
    editor?.refreshHeader();
  }
  if (!on) rt.events.emit('topic.turnEnd', { topicId: targetTopic });
}

function countLoadedMessages(session: TopicEditorSession): number {
  let count = 0;
  for (const k of Object.keys(session.els)) {
    const m = session.data[k];
    if (m && !m._local && countsAsNews(m)) count += 1;
  }
  return count;
}

function finishSessionResume(rt: AppRuntime, session: TopicEditorSession, visibleCount?: number): void {
  if (session.synced) return;
  // Self-heal cached transcripts whose paging cursor was lost (e.g. written before sw.ts kept hasMore/oldestSeq).
  if (
    !(session.hasMore && session.oldestSeq > 0) &&
    !session.resumeHealAttempted &&
    typeof visibleCount === 'number' &&
    visibleCount > countLoadedMessages(session)
  ) {
    session.resumeHealAttempted = true;
    rt.streamClient.clearLastEventId(session.topicId);
    rt.streamClient.connect(rt.state.sessions.size > 1, true);
    return;
  }
  const editor = session.editor;
  session.synced = true;
  session.entering = false;
  session.autoFillPages = 0;
  const settle = session.settleOnResume;
  session.settleOnResume = false;
  if (editor) {
    const { transcript, composer, status } = editor;
    if (settle && composer) composer.settleUnsure();
    if (transcript) {
      transcript.repaintHistory();
      transcript.banners.clearSyncing();
      transcript.banners.placeDivider();
      transcript.banners.syncEmptyNote();
      transcript.banners.paintMachineNote();
      if (transcript.btw.isOpen()) transcript.btw.render(false);
      transcript.scroll.clearView();
    }
    // Re-evaluate status now that session.synced is true: `status` events arrive before `resumed`.
    if (status) {
      status.paintStatus();
      status.paintPending();
    }
    editor.els.noteEl.textContent = '';
    editor.refreshHeader();
  }
  syncOlderIndicator(session);
  rt.cacheService.scheduleSave(session.topicId);
  consumePendingJump(rt, session);
  maybeFillShortViewport(rt, session);
  if (session.panelId === MAIN_PANEL_ID) rt.usage?.arrivals.current(session.topicId);
}

function handleResumedEvent(rt: AppRuntime, ev: Extract<WebEvent, { t: 'resumed' }>): void {
  const { state } = rt;
  noteStreamEpoch(rt, ev.epoch);
  const targetTopic = eventTargetTopic(state, ev.topic);
  for (const session of sessionsForTopic(rt.state, targetTopic)) {
    finishSessionResume(rt, session, ev.visibleCount);
  }
  if (visibleTopicIds(rt).includes(targetTopic)) {
    rt.readsService.markTopicFromList(targetTopic, state.topics);
  }
  const activeId = focusedSession(state)?.topicId || targetTopic;
  if (activeId) {
    state.topic = activeId;
    rt.events.emit('topic.active', { id: activeId, topic: topicById(state, activeId) as unknown as TopicInfo | undefined });
  }
  rt.readsService.reportSeen();
  for (const s of sessionsForTopic(state, targetTopic)) s.editor?.status?.refreshAskBar();
  rt.registry.refreshActivityBadges();
}

function extractComposerAttachments(list: readonly unknown[] | undefined): ComposerAttachment[] {
  if (!Array.isArray(list) || list.length === 0) return [];
  const out: ComposerAttachment[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Partial<ComposerAttachment>;
    if (
      typeof rec.name === 'string' &&
      rec.name &&
      typeof rec.mime === 'string' &&
      typeof rec.data === 'string' &&
      rec.data
    ) {
      out.push({ name: rec.name, mime: rec.mime, data: rec.data });
    }
  }
  return out;
}

function resolveRewoundFromKey(fromKey: string | undefined, epoch: number): string {
  if (typeof fromKey !== 'string' || !fromKey) return '';
  return fromKey.includes(':') ? fromKey : `${epoch}:${fromKey}`;
}

function syncRewoundReadState(
  rt: AppRuntime,
  targetTopic: string,
  refSession: TopicEditorSession,
  dropped: number,
): void {
  const cur = topicById(rt.state, targetTopic);
  const remaining =
    refSession.hasMore && typeof cur?.msgCount === 'number'
      ? Math.max(0, cur.msgCount - dropped)
      : countLoadedMessages(refSession);
  if (cur && typeof cur.msgCount === 'number') {
    cur.msgCount = Math.min(cur.msgCount, remaining);
  }
  if (visibleTopicIds(rt).includes(targetTopic)) {
    rt.readsService.setCount(targetTopic, remaining);
    return;
  }
  const prevRead = rt.readsService.getCount(targetTopic);
  if (prevRead !== undefined && prevRead > remaining) {
    rt.readsService.setCount(targetTopic, remaining);
  }
}

function handleRewoundEvent(rt: AppRuntime, ev: Extract<WebEvent, { t: 'rewound' }>): void {
  const { state } = rt;
  const targetTopic = eventTargetTopic(state, ev.topic);
  if (!targetTopic) return;
  const fromKey = resolveRewoundFromKey(ev.fromKey, state.epoch);
  const sessions = sessionsForTopic(state, targetTopic);
  if (sessions.length === 0) {
    rt.cacheService.forget(targetTopic);
    rt.cacheService.drop(targetTopic);
    return;
  }
  let dropped = 0;
  for (const s of sessions) {
    if (fromKey) {
      const n = s.editor?.transcript?.truncateFrom(fromKey) ?? 0;
      if (n > dropped) dropped = n;
    }
  }
  syncRewoundReadState(rt, targetTopic, sessions[0]!, dropped);
  const focused = focusedSession(state);
  const composerSession = focused && focused.topicId === targetTopic ? focused : sessions[0];
  const files = extractComposerAttachments(ev.attachments);
  composerSession?.editor?.composer?.setRewoundDraft(ev.text ?? '', files);
  rt.cacheService.scheduleSave(targetTopic);
}

function handleStreamEvent(rt: AppRuntime, raw: StreamEventPayload): void {
  const ev = raw as unknown as WebEvent;
  if (typeof ev.t === 'string' && ev.t.startsWith('plugin:')) {
    rt.events.emit(ev.t as `plugin:${string}:${string}`, (ev as { readonly data?: unknown }).data);
    return;
  }
  const { state } = rt;
  const topic = (ev as { readonly topic?: unknown }).topic;
  if (typeof topic === 'string' && topic && sessionsForTopic(state, topic).length === 0) {
    if (handlePanelessEvent(rt, ev, topic)) return;
  }
  const handlers: Record<WebEvent['t'], () => void> = {
    sync: () => handleSyncEvent(rt, ev as Extract<WebEvent, { t: 'sync' }>),
    msg: () => handleMessageEvent(rt, ev as Extract<WebEvent, { t: 'msg' }>),
    del: () => {
      const e = ev as Extract<WebEvent, { t: 'del' }>;
      const targetTopic = eventTargetTopic(state, e.topic);
      for (const s of sessionsForTopic(state, targetTopic)) {
        s.editor?.transcript?.drop(`${state.epoch}:${e.id}`);
        s.editor?.status?.refreshAskBar();
      }
      rt.cacheService.scheduleSave(targetTopic);
    },
    react: () => handleReactEvent(rt, ev as Extract<WebEvent, { t: 'react' }>),
    typing: () => {
      const e = ev as Extract<WebEvent, { t: 'typing' }>;
      handleTypingEvent(rt, e.on, e.topic);
    },
    commands: () => {
      const cmds = (ev as Extract<WebEvent, { t: 'commands' }>).commands || [];
      state.commands = cmds;
      for (const s of state.sessions.values()) s.editor?.composer?.setCommands(cmds);
    },
    status: () => {
      const e = ev as Extract<WebEvent, { t: 'status' }>;
      const targetTopic = eventTargetTopic(state, e.topic);
      state.topicStatus.set(targetTopic, e.status);
      for (const s of sessionsForTopic(state, targetTopic)) s.editor?.status?.setStatus(e.status);
    },
    pending: () => {
      const e = ev as Extract<WebEvent, { t: 'pending' }>;
      const targetTopic = eventTargetTopic(state, e.topic);
      state.topicPending.set(targetTopic, e.items || []);
      for (const s of sessionsForTopic(state, targetTopic)) s.editor?.status?.setPending(e.items || []);
    },
    asks: () => {
      const e = ev as Extract<WebEvent, { t: 'asks' }>;
      const targetTopic = eventTargetTopic(state, e.topic);
      state.topicAsks.set(targetTopic, e.items || []);
      for (const s of sessionsForTopic(state, targetTopic)) s.editor?.status?.setAsks(e.items || []);
    },
    bgtasks: () => {
      const e = ev as Extract<WebEvent, { t: 'bgtasks' }>;
      setTopicBgTasks(rt, eventTargetTopic(state, e.topic), e.tasks);
    },
    machines: () => {
      const offline = (ev as Extract<WebEvent, { t: 'machines' }>).offline || [];
      state.offline = offline;
      for (const s of state.sessions.values()) s.editor?.transcript?.setMachines(offline);
    },
    launch: () => {
      const agents = (ev as Extract<WebEvent, { t: 'launch' }>).agents;
      if (agents) state.launchCache.takeAgents(agents, true);
      else state.launchCache.clearAgents();
    },
    'gateway-plugins-changed': () => rt.events.emit('gatewayPlugins.changed', undefined),
    'gateway-plugin-entries-changed': () =>
      rt.events.emit('gatewayPlugins.entriesChanged', undefined),
    'gateway-plugin-view-event': () => {
      const viewEv = ev as Extract<WebEvent, { t: 'gateway-plugin-view-event' }>;
      rt.events.emit('gatewayPlugins.viewEvent', {
        instance: viewEv.instance,
        plugin: viewEv.plugin,
        view: viewEv.view,
        event: viewEv.event,
        ...(viewEv.data !== undefined ? { data: viewEv.data } : {}),
      });
    },
    topics: () => handleTopicsEvent(rt, ev as Extract<WebEvent, { t: 'topics' }>),
    'topic-rows': () => handleTopicsEvent(rt, ev as Extract<WebEvent, { t: 'topic-rows' }>),
    resumed: () => handleResumedEvent(rt, ev as Extract<WebEvent, { t: 'resumed' }>),
    rewound: () => handleRewoundEvent(rt, ev as Extract<WebEvent, { t: 'rewound' }>),
    bye: () => {},
  };
  handlers[ev.t]?.();
}

/** A cached message's key, as the transcript keys it: its run, then its id. */
function cachedKey(m: CacheMessage, epoch: number): string {
  return `${m._g || epoch}:${String(m.id)}`;
}

function upsertCached(
  msgs: readonly CacheMessage[],
  ev: Extract<WebEvent, { t: 'msg' }>,
  epoch: number,
  oldestSeq: number | undefined,
): CacheMessage[] {
  const { msg } = ev;
  const g = typeof msg.g === 'number' && msg.g ? msg.g : epoch;
  const key = messageKey(msg, epoch);
  const at = msgs.findIndex((m) => cachedKey(m, epoch) === key);
  // The /setting page is never a transcript row (`snapshotMsgs`): one that became it leaves the copy.
  if (msg.settings || msg.wasSettings) return at < 0 ? [...msgs] : msgs.filter((_, i) => i !== at);
  const next = { ...(msg as unknown as CacheMessage), _g: g };
  if (at < 0) return isBeforeLoaded(ev.seq, oldestSeq) ? [...msgs] : [...msgs, next];
  const out = [...msgs];
  out[at] = next;
  return out;
}

function reactCached(
  msgs: readonly CacheMessage[],
  ev: Extract<WebEvent, { t: 'react' }>,
  epoch: number,
): CacheMessage[] {
  const key = `${epoch}:${ev.id}`;
  return msgs.map((m) => {
    if (cachedKey(m, epoch) !== key) return m;
    const kept = ((m.reactions as string[] | undefined) || []).filter((e) => e !== ev.emoji);
    return { ...m, reactions: ev.on ? kept.concat([ev.emoji]) : kept };
  });
}

/**
 * Where the event just delivered for a topic stands against its copy: next to it, in it, or past a gap.
 *
 * Next is what the stream delivered right after the copy's point, whatever its number: a replay folds a
 * message's edits into one event (`mergeReplay`), so numbers skip with nothing missed. Read as a gap,
 * a skip reopened the stream for the same replay, for ever.
 */
function followStep(rt: AppRuntime, topic: string, c: CacheCopy): 'next' | 'seen' | 'gap' {
  const [, run, seq] = rt.streamClient.getLastEventId(topic).split('.');
  const [, copyRun, copySeq] = c.last.split('.');
  if (run === undefined || run !== copyRun) return 'gap';
  if (Number(seq) <= Number(copySeq)) return 'seen';
  return rt.streamClient.eventBefore(topic) === c.last ? 'next' : 'gap';
}

/**
 * Apply one numbered event to the copy of a topic the stream follows with no pane. The copy moves
 * only one event at a time: an event past a gap (one dropped while there was no copy to apply it
 * to) would leave the copy claiming a point it never reached, so the stream is reopened from the
 * copy instead and the daemon hands over what it missed.
 */
function followEdit(
  rt: AppRuntime,
  topic: string,
  change: (msgs: readonly CacheMessage[], epoch: number, oldestSeq: number | undefined) => readonly CacheMessage[],
): void {
  const c = liveCopyOf(rt, topic);
  if (!c) {
    scheduleStreamPlan(rt);
    return;
  }
  const step = followStep(rt, topic, c);
  if (step === 'seen') return;
  if (step === 'gap') {
    rt.streamClient.setLastEventId(c.last, topic);
    if (rt.state.streamSet.includes(topic)) rt.streamClient.retarget(true);
    return;
  }
  const msgs = change(c.msgs, c.epoch, c.oldestSeq);
  rt.cacheService.hold(topic, msgs, {
    epoch: c.epoch,
    last: rt.streamClient.getLastEventId(topic),
    stale: c.stale && msgs.length === 0,
    ...(c.hasMore ? { hasMore: true } : {}),
    ...(c.oldestSeq ? { oldestSeq: c.oldestSeq } : {}),
  });
}

/** A whole window of a followed topic (its backlog did not reach the copy): it becomes the copy. */
function followSync(rt: AppRuntime, ev: Extract<WebEvent, { t: 'sync' }>, topic: string): void {
  const { state } = rt;
  const { hasGlobals } = applySyncGlobals(rt, ev);
  if (hasGlobals) rt.events.emit('topic.list', { topics: toTopicInfos(state.topics) });
  state.topicStatus.set(topic, ev.status);
  state.topicPending.set(topic, ev.pending || []);
  state.topicAsks.set(topic, ev.asks || []);
  setTopicBgTasks(rt, topic, ev.bgtasks);
  const last = rt.streamClient.getLastEventId(topic);
  if (!ev.epoch || !last.startsWith(`${topic}.`)) return;
  rt.cacheService.hold(topic, rt.cacheCore.snapshotMsgs(ev as unknown as TopicSnapshotPayload), {
    epoch: ev.epoch,
    last,
    stale: Boolean(ev.stale),
    ...(ev.hasMore ? { hasMore: true } : {}),
    ...(ev.oldestSeq ? { oldestSeq: ev.oldestSeq } : {}),
  });
}

function setRowRunning(rt: AppRuntime, topic: string, on: boolean): void {
  const cur = topicById(rt.state, topic);
  if (!cur || Boolean(cur.running) === on) return;
  cur.running = on;
  rt.events.emit('topic.list', { topics: toTopicInfos(rt.state.topics) });
}

/**
 * An event for a topic no pane shows — one the stream follows in the background, or one whose pane
 * just closed. It goes to the topic's copy and its row, never to a screen: no count of messages
 * bumped per streamed edit, no topic list repainted per edit, no `topic.message` / `topic.turnEnd`
 * for plugins (those stay about topics on screen), and no settings page taken from it. False for a
 * sync the main pane is to adopt (`resolveSyncTargets`).
 */
function handlePanelessEvent(rt: AppRuntime, ev: WebEvent, topic: string): boolean {
  const { state } = rt;
  switch (ev.t) {
    case 'sync':
      if (!isBackgroundTopic(state, topic)) return false;
      followSync(rt, ev, topic);
      return true;
    case 'msg':
      followEdit(rt, topic, (msgs, epoch, oldestSeq) => upsertCached(msgs, ev, epoch, oldestSeq));
      return true;
    case 'del':
      followEdit(rt, topic, (msgs, epoch) => msgs.filter((m) => cachedKey(m, epoch) !== `${epoch}:${ev.id}`));
      return true;
    case 'react':
      followEdit(rt, topic, (msgs, epoch) => reactCached(msgs, ev, epoch));
      return true;
    case 'typing':
      followEdit(rt, topic, (msgs) => msgs);
      setRowRunning(rt, topic, ev.on);
      if (!ev.on) rt.cacheService.flushHeld(topic);
      scheduleStreamPlan(rt);
      return true;
    case 'status':
      state.topicStatus.set(topic, ev.status);
      return true;
    case 'pending':
      state.topicPending.set(topic, ev.items || []);
      return true;
    case 'asks':
      state.topicAsks.set(topic, ev.items || []);
      return true;
    case 'bgtasks':
      setTopicBgTasks(rt, topic, ev.tasks);
      return true;
    case 'resumed':
      noteStreamEpoch(rt, ev.epoch);
      return true;
    case 'rewound':
      rt.cacheService.forget(topic);
      rt.cacheService.drop(topic);
      scheduleStreamPlan(rt);
      return true;
    default:
      return false;
  }
}

/** An event of the daemon's run arrived: after a restart, copies of this run can be followed again. */
function noteStreamEpoch(rt: AppRuntime, epoch: number | undefined): void {
  const { state } = rt;
  if (!epoch) return;
  if (state.epochConfirmed && state.epoch && epoch !== state.epoch) rt.streamClient.checkBuild();
  state.epoch = epoch;
  state.epochConfirmed = true;
  if (state.restarting) {
    state.restarting = false;
    scheduleStreamPlan(rt);
  }
}

function showBootStatus(rt: AppRuntime, state: 'connecting' | 'reconnecting', text: string): void {
  const el = rt.bootStatus;
  if (!el || !rt.workbenchRoot.hidden || (rt.gateForm && !rt.gateForm.hidden)) return;
  if (state === 'connecting' && !el.hidden && el.dataset.state === 'reconnecting') return;
  el.dataset.state = state;
  el.textContent = text;
  el.hidden = false;
}

function hideBootStatus(rt: AppRuntime): void {
  if (!rt.bootStatus) return;
  rt.bootStatus.hidden = true;
  delete rt.bootStatus.dataset.state;
}

/** The page gives way to the login gate. It is hidden as it stands: what is typed in it is there after signing in. */
function showGate(rt: AppRuntime): void {
  // What follows is someone typing a password, not a page being slow.
  rt.usage?.arrivals.drop();
  rt.signInCheck = undefined;
  // It may well be up still: it was admitted when it was opened, and is not asked again.
  rt.streamClient.close();
  hideBootStatus(rt);
  rt.workbenchRoot.hidden = true;
  if (rt.gateForm) rt.gateForm.hidden = false;
  if (rt.gate) rt.gate.hidden = false;
  rt.secretInput?.focus();
  rt.events.emit('stream.state', { state: 'closed' });
}

/**
 * A request was answered 401 (`refused`), or failed as it would without a sign-in. Not taken at its
 * word: a plugin's route has 401s of its own, and one can arrive after the person signed in again.
 */
function checkSignIn(rt: AppRuntime, refused: boolean): void {
  if (!rt.gateForm?.hidden || rt.signInCheck) return;
  const mine = {};
  rt.signInCheck = mine;
  void rt.streamClient.signedIn(!refused).then((signedIn) => {
    if (rt.signInCheck !== mine) return;
    rt.signInCheck = undefined;
    if (!signedIn) showGate(rt);
  });
}

function wireStreamAndCache(rt: AppRuntime): void {
  const { state, boot, cacheCore } = rt;
  rt.streamClient = createStreamClient({
    getTopic: () => mainSession(state)?.topicId || state.topic,
    getTopics: () => streamTopics(rt),
    isLoggedOut: () => rt.workbenchRoot.hidden && Boolean(rt.gateForm && !rt.gateForm.hidden),
    getBuild: () => boot.build,
    onBeforeConnect: () => {
      showBootStatus(rt, 'connecting', tr('gate.connecting'));
      rt.events.emit('stream.state', { state: 'connecting' });
      for (const s of state.sessions.values()) {
        // A draft has no sync coming: its launcher (or empty page) stays as it is.
        if (!s.synced && !isDraft(s)) s.editor?.transcript?.banners.showSkeleton();
      }
    },
    onOpen: (info) => {
      const fresh = rt.workbenchRoot.hidden || !info.quiet;
      hideBootStatus(rt);
      if (rt.gateForm) rt.gateForm.hidden = true;
      if (rt.gate) rt.gate.hidden = true;
      rt.workbenchRoot.hidden = false;
      for (const s of state.sessions.values()) {
        if (s.editor) s.editor.els.noteEl.textContent = '';
      }
      rt.events.emit('stream.state', { state: 'open' });
      scheduleStreamPlan(rt);
      startExternalPlugins(rt);
      if (fresh && rt.shell.getMode() === 'desktop') {
        focusedSession(state)?.editor?.focus?.();
      }
    },
    onReconnecting: () => {
      showBootStatus(rt, 'reconnecting', tr('gate.reconnecting'));
      rt.events.emit('stream.state', { state: 'reconnecting' });
      for (const s of state.sessions.values()) {
        if (s.editor) s.editor.els.noteEl.textContent = tr('chat.reconnecting');
      }
    },
    onRestarting: () => {
      state.restarting = true;
      showBootStatus(rt, 'reconnecting', tr('chat.restarting'));
      rt.events.emit('stream.state', { state: 'reconnecting' });
      for (const s of state.sessions.values()) {
        if (s.editor) s.editor.els.noteEl.textContent = tr('chat.restarting');
      }
    },
    onAuthExpired: () => showGate(rt),
    onBuildOutdated: () => {
      rt.updateEmitter.fire(true);
    },
    onVisibilityResume: () => {},
  });
  rt.streamClient.onEvent((ev) => handleStreamEvent(rt, ev));
  rt.streamClient.attachWindowEvents(document, window);

  rt.cacheService = createCacheService({
    core: cacheCore,
    getIndexedDB: () => window.indexedDB,
    getTopic: () => mainSession(state)?.topicId || state.topic,
    getEpoch: () => state.epoch,
    isSynced: () => Boolean(mainSession(state)?.synced),
    isStale: () => Boolean(mainSession(state)?.stale),
    getLastEventId: () => rt.streamClient.getLastEventId(mainSession(state)?.topicId || state.topic),
    collectScreenMessages: () => {
      const s = mainSession(state);
      const log = s?.editor?.els.log;
      if (!s || !log) return [];
      return collectCacheableMessages(log, s.data as Record<string, CacheMessage | undefined>);
    },
    getTopicState: (topicId) => {
      const s = sessionsForTopic(state, topicId)[0];
      if (!s) return null;
      return {
        synced: s.synced,
        stale: s.stale,
        lastEventId: rt.streamClient.getLastEventId(topicId),
        hasMore: s.hasMore,
        oldestSeq: s.oldestSeq,
        collectMessages: () => {
          const log = s.editor?.els.log;
          if (!log) return [];
          return collectCacheableMessages(log, s.data as Record<string, CacheMessage | undefined>);
        },
      };
    },
    getOpenTopics: () => subscribedTopics(state),
    isVisible: () => document.visibilityState !== 'hidden',
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') rt.cacheService.leave();
  });
  window.addEventListener('pagehide', () => {
    rt.cacheService.leave();
  });

  rt.readsService = createReadsService({
    getActiveTopic: () => state.topic,
    getVisibleTopics: () => visibleTopicIds(rt),
    getTopics: () => state.topics,
    isOverlayBlocking: () => false,
    postSeen: (topicId) => post('api/seen', { topic: topicId }, 0),
    onChanged: () => {
      rt.events.emit('topic.list', { topics: toTopicInfos(state.topics) });
      rt.registry.refreshActivityBadges();
    },
  });
  rt.readsService.attachWindowEvents(document, window);
  rt.activityService = createActivityService();
  rt.activityService.attachWindowEvents(document, window);
}

const BUILTIN_MORE_IDS = new Set(['history', 'settings']);

function syncMobileMoreState(rt: AppRuntime): void {
  const nav = rt.shell.mobileNavActivities();
  const extraItems = nav.extra
    .filter((a) => !BUILTIN_MORE_IDS.has(a.id))
    .map((a) => {
      const b = a.badge?.();
      return {
        id: a.id,
        title: titleText(a.title),
        icon: a.icon,
        view: a.view,
        badge:
          typeof b === 'number' && b > 0
            ? b > 99
              ? '99+'
              : String(b)
            : b === 'dot'
              ? '•'
              : undefined,
        onClick: a.onClick,
      };
    });
  let runningCount = 0;
  let idleCount = 0;
  for (const topic of rt.state.topics) {
    if (topic.running || topic.asking) runningCount += 1;
    else if (topic.live) idleCount += 1;
  }
  rt.shell.setMobileMoreState({
    extraItems,
    hiddenItems: nav.primary.map((a) => a.id).filter((id) => BUILTIN_MORE_IDS.has(id)),
    notificationsEnabled: rt.notifyBridge.getState().enabled,
    lowAttention: rt.workbenchRoot.classList.contains('calm'),
    theme: getTheme(),
    locale: getLocale(),
    connected: rt.state.streamConnected,
    version: rt.boot.version ? `v${rt.boot.version}` : rt.boot.build ? rt.boot.build.slice(0, 7) : undefined,
    runningCount,
    idleCount,
    onOpenHistory: () => { rt.shell.views.reveal('history'); },
    onOpenSettings: () => { rt.shell.views.reveal('settings'); },
    onOpenExtra: (viewId) => { rt.shell.views.reveal(viewId); },
    onToggleNotifications: () => {
      void Promise.resolve(rt.commands.execute('status.toggleNotify')).finally(() => syncMobileMoreState(rt));
    },
    onToggleLowAttention: () => {
      void rt.commands.execute('status.toggleCalm');
      syncMobileMoreState(rt);
    },
    onChangeTheme: (next) => {
      setTheme(next);
      rt.events.emit('theme.change', { theme: next });
      syncMobileMoreState(rt);
    },
    onChangeLocale: (next) => {
      setLocale(next);
      syncMobileMoreState(rt);
    },
    onCloseIdle: () => void rt.commands.execute('status.closeIdle'),
  });
}

function wireMobileMore(rt: AppRuntime): void {
  const sync = (): void => syncMobileMoreState(rt);
  rt.notifyBridge.onDidChange(sync);
  rt.registry.onDidChangeActivity(sync);
  rt.registry.onDidChangeActivityBadges(sync);
  rt.events.on('stream.state', ({ state }) => {
    rt.state.streamConnected = state === 'open';
    sync();
  });
  rt.events.on('topic.list', sync);
  rt.shell.onDidModeChange(sync);
  rt.shell.onDidChangeMobileNav(sync);
  sync();
}

function openTopicWindow(rt: AppRuntime, topicId: string): void {
  if (!openSoloWindow(window, topicId)) rt.shell.notify(tr('topics.windowBlocked'));
}

function canOpenTopicWindow(shell: WorkbenchShell): boolean {
  return !shell.isSolo() && shell.getMode() === 'desktop';
}

/** The page's own title, with how many topics wait in front: what another tab shows of this one. */
function wireWaitingTitle(rt: AppRuntime): void {
  const doc = document;
  const pageTitle = doc.title;
  const sync = (): void => {
    const n = waitingCount(rt);
    doc.title = n > 0 ? `(${n}) ${pageTitle}` : pageTitle;
  };
  rt.registry.onDidChangeActivityBadges(sync);
}

function wireSoloTitle(rt: AppRuntime): void {
  if (!rt.shell.isSolo()) {
    wireWaitingTitle(rt);
    return;
  }
  const pageTitle = document.title;
  const soloPluginView = parsePluginViewSoloQuery(location.search);
  if (soloPluginView) {
    document.title = soloWindowTitle(soloPluginView.title ?? soloPluginView.view, pageTitle);
    return;
  }
  const sync = (): void => {
    document.title = soloWindowTitle(topicById(rt.state, rt.state.topic)?.title ?? '', pageTitle);
  };
  rt.events.on('topic.list', sync);
  rt.events.on('topic.active', sync);
}

function wireLoginGate(rt: AppRuntime): void {
  rt.gateForm?.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!rt.boot.password) {
      location.reload();
      return;
    }
    if (rt.errEl) rt.errEl.textContent = '';
    const token = rt.secretInput ? rt.secretInput.value : '';
    void post('api/login', { token }, 0)
      .then((r) => {
        if (r.ok) {
          if (rt.secretInput) rt.secretInput.value = '';
          if (parsePluginViewSoloQuery(location.search)) {
            location.reload();
            return;
          }
          rt.streamClient.connect();
          return;
        }
        if (rt.errEl) {
          rt.errEl.textContent =
            r.status === 429 ? tr('gate.tooManyAttempts') : tr('gate.wrongToken');
        }
      })
      .catch(() => {
        if (rt.errEl) rt.errEl.textContent = tr('common.reachServerError');
      });
  });
}

function startExternalPlugins(rt: AppRuntime): void {
  if (rt.externalPluginsStarted || rt.boot.plugins.length === 0) return;
  rt.externalPluginsStarted = true;
  const basePath = new URL('.', location.href).pathname;
  const loader = new ExternalPluginLoader({
    manager: rt.pluginManager,
    doc: document,
    basePath,
    onError: (failure: PluginLoadFailure) => {
      console.warn(`[webui:plugin:${failure.pluginId}] failed during ${failure.phase}: ${failure.message}`);
      // Activation errors are already recorded by PluginManager.onDidError.
      if (failure.phase === 'activate') return;
      const record: StatusPluginError = {
        pluginId: failure.pluginId,
        phase: failure.phase,
        message: failure.message,
        timestamp: failure.timestamp,
      };
      rt.externalPluginErrors.push(record);
      rt.externalPluginErrorEmitter.fire(record);
    },
  });
  rt.externalPluginLoader = loader;
  void loader.load(rt.boot.plugins).catch((err: unknown) => {
    console.warn('[webui] external plugin loader failed:', err);
  });
}

function bootstrap(): void {
  initLocale();
  applyDomI18n(document);

  const boot = readBootConfig(document);
  const icons = __FH_ICONS__;
  const cacheCore = loadCacheCore();
  const codeView = createCodeViewLoader(boot.codeview);
  const storage = new StorageService();
  const overlays = new OverlayManager();
  overlays.attach(document);
  const commands = new CommandRegistry();
  const keybindings = new KeybindingService({
    executeCommand: (id, ...a) => commands.execute(id, ...a),
  });
  keybindings.attach(document);
  const api = createApiClient();
  const events = new WebuiEventBus();
  const registry = new ContributionRegistry({ commands, keybindings });

  const workbenchRoot = document.getElementById('workbench-root');
  if (!workbenchRoot) throw new Error('Missing required element #workbench-root');

  const shell = mountWorkbench(document, {
    storage,
    registry,
    resolveIcon: (name) => icons.icon[name] ?? '',
    solo: isSoloWindow(location.search),
  });
  if (!shell) throw new Error('Failed to mount WorkbenchShell');

  const state: AppState = {
    topics: [],
    topicsSynced: false,
    topic: new URLSearchParams(location.search).get('t') || '',
    focusedPanelId: MAIN_PANEL_ID,
    epoch: 0,
    epochConfirmed: false,
    offline: [],
    commands: [],
    bgTasks: new Map(),
    topicStatus: new Map(),
    topicPending: new Map(),
    topicAsks: new Map(),
    streamSet: [],
    restarting: false,
    planTimer: undefined,
    warmTried: new Map(),
    historyReads: new Map(),
    deletedHere: new Set(),
    sessions: new Map(),
    sessionByRoot: new WeakMap(),
    bootstrapped: false,
    creatingTopic: false,
    drafts: [],
    freshTopics: new Set(),
    launchCache: new LaunchCache(storage),
    launchFetch: null,
    insertHandler: null,
    settingsBridge: null,
    streamConnected: false,
    onScreenSig: '',
    pendingJumpMsgId: readInitialJumpMsgId(),
  };

  const notifyBridge = createStatusNotifyBridge({
    doc: document,
    win: window,
    postFn: post,
    onGotoTopic: (id) => goToWaiting(rt, id),
    onCachedMessage: (id, last, epoch) => rt.cacheService.noteVersion(id, last, epoch),
  });

  const rt = {
    boot,
    icons,
    storage,
    draftStore: createDraftStore(),
    unsentStore: createUnsentStore(),
    overlays,
    commands,
    keybindings,
    api,
    changedCounts: createChangedCounts(state),
    events,
    registry,
    shell,
    cacheCore,
    codeView,
    updateEmitter: new Emitter<boolean>(),
    externalPluginErrors: [] as StatusPluginError[],
    externalPluginErrorEmitter: new Emitter<StatusPluginError>(),
    externalPluginsStarted: false,
    state,
    gate: document.getElementById('login'),
    gateForm: document.getElementById('gate') as HTMLFormElement | null,
    secretInput: document.getElementById('secret') as HTMLInputElement | null,
    errEl: document.getElementById('err'),
    bootStatus: document.getElementById('boot-status'),
    workbenchRoot,
    notifyBridge,
  } as unknown as AppRuntime;

  if (boot.usage) rt.usage = recordUsage(rt);
  wireStreamAndCache(rt);
  setUnauthorizedListener(() => checkSignIn(rt, true));

  const pluginManager = new PluginManager({
    registry,
    events,
    topics: {
      list: () => toTopicInfos(state.topics),
      active: () => topicById(state, state.topic) as unknown as TopicInfo | undefined,
      open: (id) => openTopicOrDraft(rt, id),
      insertIntoComposer: (id, text) => {
        if (state.insertHandler?.(id, text)) return;
        if (id && id !== state.topic) switchTopic(rt, id);
        focusedSession(state)?.editor?.insertIntoComposer(text);
      },
    },
    api,
    storage,
  });
  (rt as { pluginManager: PluginManager }).pluginManager = pluginManager;

  registerBuiltinPlugins(pluginManager, createDefaultBuiltinPluginFactories(buildBuiltinDeps(rt)));
  void pluginManager.activateAll().then(() => finishBootstrap(rt));
  wireShellEventsAndLocale(rt);
  wireSideViewButtons(rt);
  wireChangedCounts(rt);
  wireSoloTitle(rt);

  commands.register('workbench.resetLayout', () => shell.resetLayout(), { title: 'Reset Layout' });
  commands.register('workbench.toggleTerminal', () => void commands.execute(TERMINAL_TOGGLE_COMMAND));

  overlays.registerFallback(() => {
    const editor = focusedSession(state)?.editor ?? null;
    if (editor?.composer?.isHintsOpen()) {
      editor.composer.closeHints();
      return true;
    }
    if (editor?.transcript?.btw.isOpen()) {
      editor.transcript.btw.close(true);
      return true;
    }
    return false;
  });

  wireLoginGate(rt);
}

function recordUsage(rt: AppRuntime): UsageRecorder {
  const { commands, shell, state } = rt;
  const names = (list: readonly string[]): string[] => list.flatMap((id) => usageName(id) ?? []);
  const usage = new UsageRecorder({
    doc: document,
    win: window,
    send: postUsage,
    topic: () => state.topic,
    device: () => (shell.getMode() === 'desktop' ? 'desktop' : 'phone'),
    views: () => shell.shownKinds(),
    known: () => ({
      version: usageName(rt.boot.version) ?? 'unknown',
      commands: names(commands.list().map((c) => c.id)),
      views: names(shell.knownKinds()),
    }),
  });
  usage.watchCommands(commands);
  setRequestListener((...request) => usage.requested(...request));
  const sync = (): void => {
    if (state.bootstrapped) usage.syncViews();
  };
  shell.dock.onDidLayoutChange(sync);
  shell.dock.onDidActivePanelChange(sync);
  return usage;
}

function dropPinnedIfNonDesktop(rt: AppRuntime): void {
  if (rt.shell.getMode() === 'desktop') return;
  for (const s of [...rt.state.sessions.values()]) {
    if (s.pinned) rt.shell.dock.removePanel(s.panelId);
  }
}

function reconcileRestoredMainSession(rt: AppRuntime, urlTopic: string): void {
  const { state } = rt;
  const restoredMain = mainSession(state);
  if (restoredMain) {
    const targetId = urlTopic || restoredMain.topicId;
    if (targetId && targetId !== restoredMain.topicId) {
      resetSessionView(restoredMain, targetId);
      ensureTopicEditorOpen(rt, targetId);
    } else if (targetId) {
      state.topic = targetId;
    }
    return;
  }
  if (state.sessions.size === 0 || (urlTopic && sessionsForTopic(state, urlTopic).length === 0)) {
    ensureTopicEditorOpen(rt, urlTopic || state.topic);
  }
}

function finishBootstrap(rt: AppRuntime): void {
  const { shell, state } = rt;
  const soloPluginView = shell.isSolo() ? parsePluginViewSoloQuery(location.search) : null;
  if (soloPluginView) {
    state.bootstrapped = true;
    void rt.commands.execute(CMD_GATEWAY_PLUGINS_OPEN_VIEW, soloPluginView);
    rt.streamClient.connect();
    return;
  }
  const restored = shell.restoreLayout();
  dropPinnedIfNonDesktop(rt);
  shell.views.reveal('topics', { openPart: !restored && shell.getMode() === 'desktop' });
  reconcileRestoredMainSession(rt, new URLSearchParams(location.search).get('t') || '');
  const activePanel = shell.dock.getActiveGroupPanel();
  const activeSession = activePanel ? state.sessions.get(activePanel) : undefined;
  if (activePanel && activeSession) {
    state.focusedPanelId = activePanel;
    if (activeSession.topicId) state.topic = activeSession.topicId;
  }
  wireMobileMore(rt);
  const initialSessions: Array<{ session: TopicEditorSession; topicId: string; token: number }> = [];
  for (const session of state.sessions.values()) {
    if (!session.topicId) continue;
    session.editor?.composer?.loadDraftIfEmpty(session.topicId);
    initialSessions.push({ session, topicId: session.topicId, token: session.enterToken });
  }
  state.bootstrapped = true;
  rt.usage?.syncViews();
  wireLaunchRefresh(rt);
  wireTopicHistory(rt);
  startBootstrapStream(rt, initialSessions);
}

function startBootstrapStream(
  rt: AppRuntime,
  initialSessions: ReadonlyArray<{ session: TopicEditorSession; topicId: string; token: number }>,
): void {
  if (initialSessions.length === 0 || !rt.cacheService.isDbAvailable()) {
    rt.streamClient.connect();
    return;
  }
  let connected = false;
  let resumeAny = false;
  const startStream = (): void => {
    if (connected) return;
    connected = true;
    rt.streamClient.connect(resumeAny);
  };
  const timer = setTimeout(startStream, LOCAL_CACHE_WAIT_MS);
  void Promise.all(
    initialSessions.map(({ session, topicId, token }) =>
      rt.cacheService.get(topicId).then((c) => {
        if (
          !c ||
          !c.msgs.length ||
          topicId !== session.topicId ||
          rt.state.sessions.get(session.panelId) !== session ||
          token !== session.enterToken ||
          (session.panelId === MAIN_PANEL_ID && rt.state.creatingTopic)
        ) {
          return;
        }
        const canResume = !connected && Boolean(c.last && c.epoch);
        if (canResume && c.epoch > rt.state.epoch) {
          // Seed epoch before adopting so older-run history messages and pre-`resumed` replays key accurately.
          rt.state.epoch = c.epoch;
        }
        adoptCachedCopy(rt, session, topicId, c, canResume);
        session.editor?.composer?.showUnsent(topicId);
        if (canResume) {
          rt.streamClient.setLastEventId(c.last, topicId);
          session.settleOnResume = true;
          resumeAny = true;
        }
      }),
    ),
  ).then(() => {
    clearTimeout(timer);
    startStream();
  });
}

const TERMINAL_TOOL = 'terminal';
const ASIDE_TOOL = 'aside';
const BROWSER_TOOL = 'browser';
/** The activity button of the browser plugin (features/gateway-plugins/entries-controller.ts entryKey). */
const BROWSER_ACTIVITY_PREFIX = 'gw-plugin-entry:browsermux:';
const CHANGES_VIEW = 'changes';
const PROJECT_FILES_VIEW = 'project-files';

function topicToolDescriptor(shell: WorkbenchShell, tool: TopicToolContribution, topic: TopicInfo): TopicEditorToolDescriptor {
  return {
    id: tool.id,
    title: tool.titleForTopic ? tool.titleForTopic(topic) : titleText(tool.title),
    icon: tool.icon,
    active:
      shell.isPartVisible(tool.defaultPart) && shell.dock.getActivePartPanel(tool.defaultPart) === `tool:${tool.id}`,
    badge: tool.badge?.(topic) ?? null,
    ...(tool.danger ? { danger: true } : {}),
    disabledReason: tool.disabled?.(topic),
    hint: tool.hint?.(topic),
  };
}

/** What belongs to the topic's own project. A page that is about every topic has its place in a side bar. */
function quickTools(rt: AppRuntime, topic: TopicInfo): TopicEditorToolDescriptor[] {
  const { shell, registry } = rt;
  const out: TopicEditorToolDescriptor[] = [];
  if (topic.dir?.path) {
    if (rt.boot.files) {
      out.push({ id: PROJECT_FILES_VIEW, title: tr('quick.files'), icon: 'folder', active: shell.isViewShowing(PROJECT_FILES_VIEW) });
    }
    out.push({
      id: CHANGES_VIEW,
      title: tr('git.title'),
      icon: 'git',
      active: shell.isViewShowing(CHANGES_VIEW),
      badge: rt.changedCounts.get(topic.id),
    });
  }
  const terminal = registry.listAvailableTopicTools(topic).find((tool) => tool.id === TERMINAL_TOOL);
  if (terminal) out.push(topicToolDescriptor(shell, terminal, topic));
  const browser = browserActivity(registry);
  if (browser) out.push({ id: BROWSER_TOOL, title: titleText(browser.title), icon: browser.icon });
  if (topic.agent) out.push({ id: ASIDE_TOOL, title: tr('quick.aside'), icon: 'chat' });
  return out;
}

/** The browser plugin's own way in, there only while the plugin is installed and offers it. */
function browserActivity(registry: AppRuntime['registry']): ActivityContribution | undefined {
  return registry.listActivities().find((a) => a.id.startsWith(BROWSER_ACTIVITY_PREFIX) && a.onClick);
}

function toggleQuickTool(rt: AppRuntime, toolId: string, topicId: string): void {
  if (toolId === BROWSER_TOOL) {
    browserActivity(rt.registry)?.onClick?.();
    return;
  }
  if (toolId === ASIDE_TOOL) {
    const shown = sessionsForTopic(rt.state, topicId);
    (shown.find((s) => s.panelId === rt.state.focusedPanelId) ?? shown[0])?.editor?.startAside();
    return;
  }
  if (toolId === TERMINAL_TOOL) rt.shell.tools.toggle(toolId, { topicId });
  else rt.shell.toggleView(toolId);
  for (const s of rt.state.sessions.values()) s.editor?.refreshHeader();
}

function createChangedCounts(state: AppRuntime['state']): ChangedCounts {
  return new ChangedCounts({
    // Nobody asked for this number: a sign-in that ran out is for the next thing the person does to tell.
    api: createApiClient({ onUnauthorized: () => {} }),
    activeTopic: () => {
      const topic = topicById(state, state.topic);
      return topic?.dir?.path ? { id: topic.id, running: Boolean(topic.running) } : undefined;
    },
    visible: () => document.visibilityState !== 'hidden',
  });
}

function plainTextFromHtml(rawHtml: string): string {
  if (!rawHtml) return '';
  const tpl = document.createElement('template');
  tpl.innerHTML = rawHtml;
  return (tpl.content.textContent ?? '').replace(/\s+/g, ' ').trim();
}

function lookupTopicTurnMessage(
  state: AppRuntime['state'],
  topicId: string,
  turn: number,
): { readonly text?: string; readonly msgId?: string } | null {
  const session =
    sessionsForTopic(state, topicId).find((s) => s.panelId === state.focusedPanelId) ??
    sessionsForTopic(state, topicId)[0];
  if (!session) return null;
  const msgs = Object.values(session.data)
    .filter((m): m is NonNullable<typeof m> => Boolean(m))
    .sort((a, b) => (a.at || 0) - (b.at || 0));
  const replyIdx = msgs.findIndex((m) => !m.own && m.turnChanges?.turn === turn);
  if (replyIdx >= 0) {
    for (let i = replyIdx - 1; i >= 0; i--) {
      const prev = msgs[i];
      if (prev?.own) return { text: plainTextFromHtml(prev.html || ''), msgId: prev.id };
    }
    const reply = msgs[replyIdx];
    if (reply?.id) return { msgId: reply.id };
  }
  const rewindMatch = msgs.find((m) => m.own && m.rewindTurn === turn);
  if (rewindMatch) return { text: plainTextFromHtml(rewindMatch.html || ''), msgId: rewindMatch.id };
  return null;
}

function wireChangedCounts(rt: AppRuntime): void {
  const { changedCounts } = rt;
  const sync = (): void => changedCounts.sync();
  rt.events.on('topic.active', sync);
  rt.events.on('topic.list', sync);
  rt.events.on('topic.message', ({ topicId, message }) => {
    const tc = (message as { turnChanges?: { files?: unknown } } | null)?.turnChanges;
    if (topicId && typeof tc?.files === 'number') changedCounts.record(topicId, tc.files);
  });
  document.addEventListener('visibilitychange', sync);
  changedCounts.onDidChange(() => {
    for (const s of rt.state.sessions.values()) s.editor?.refreshHeader();
  });
}

function sideViewDescriptors(shell: WorkbenchShell): TopicEditorToolDescriptor[] {
  return shell.panelActivities().map(({ item, open }) => ({
    id: item.view,
    title: titleText(item.title),
    icon: item.icon,
    active: open,
    badge: item.badge?.() ?? null,
  }));
}

// The phone's topic header carries the right side's toggle and the buttons for views moved into the
// panel; repaint it only when one of them opened, closed or changed its badge, not on every layout tick.
function wireSideViewButtons(rt: AppRuntime): void {
  let last = '';
  const sync = (): void => {
    const quick = [rt.shell.isViewShowing(PROJECT_FILES_VIEW), rt.shell.isViewShowing(CHANGES_VIEW), rt.shell.isPartVisible('panel')];
    const sig = JSON.stringify([rt.shell.getMode(), sideViewDescriptors(rt.shell), rt.shell.secondaryToggleState() ?? null, quick]);
    if (sig === last) return;
    last = sig;
    for (const s of rt.state.sessions.values()) s.editor?.refreshHeader();
  };
  rt.shell.dock.onDidLayoutChange(sync);
  rt.registry.onDidChangeActivityBadges(sync);
  rt.registry.onDidChangeActivity(sync);
  rt.shell.onDidModeChange(sync);
}

function wireShellEventsAndLocale(rt: AppRuntime): void {
  const { shell, state, events } = rt;
  // The switch itself draws the lists again; the layout events after it need not.
  events.on('topic.active', () => {
    state.onScreenSig = onScreenSig(rt);
  });
  shell.dock.onDidActivePanelChange((ref) => {
    if (ref && state.sessions.has(ref.id)) setFocusedTopicSession(rt, ref.id);
    syncOnScreen(rt);
  });
  shell.dock.onDidLayoutChange(() => {
    if (state.bootstrapped) markVisibleTopicsRead(rt);
    syncOnScreen(rt);
  });
  document.addEventListener('visibilitychange', () => syncOnScreen(rt));
  shell.onDidModeChange(() => dropPinnedIfNonDesktop(rt));
  onLocaleChange((locale) => {
    applyDomI18n(document);
    events.emit('locale.change', { locale });
    for (const s of state.sessions.values()) {
      // First: the controllers after it write their own text over some of these.
      if (s.editor) paintTopicEditorTexts(s.editor.els);
      s.editor?.transcript?.refreshI18n();
      s.editor?.composer?.onLocaleChange();
      s.editor?.status?.onLocaleChange();
      s.editor?.refreshHeader();
    }
    shell.statusBarApi.refresh();
    shell.refreshViewTitles();
    shell.refreshMobileTabs();
    syncMobileMoreState(rt);
  });
}

bootstrap();
