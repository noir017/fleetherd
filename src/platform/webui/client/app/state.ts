import type { BackgroundTasksView, OfflineMachine, SlashCommandSpec } from '../../../../types.js';
import type { WebEvent, WebMessage, WebPendingAsk } from '../../protocol.js';
import type { Topic } from '../../topics.js';
import type { Emitter } from '../base/event.js';
import type { TopicHistory } from '../base/topic-history.js';
import type { ClientIconsBundle } from '../build-markers.d.ts';
import type { ChangedCounts } from '../features/changes/changed-count.js';
import type { HistoryReadResponse } from '../features/history/helpers.js';
import type { createCodeViewLoader } from '../features/reader/index.js';
import type { SettingsPluginBridge } from '../features/settings/plugin.js';
import type { StatusNotifyBridge, StatusPluginError } from '../features/status/types.js';
import type { DraftStore, UnsentStore } from '../features/topic/composer/types.js';
import type { TopicEditorHandle } from '../features/topic/editor/index.js';
import type { LaunchCache } from '../features/topic/launch-cache.js';
import type { LaunchChoice, TranscriptMessage, WorkdirScreen } from '../features/topic/transcript/index.js';
import type { TopicSnapshotPayload } from '../features/topics/index.js';
import type { TopicInfo } from '../plugins/api.js';
import type { PluginManager } from '../plugins/host.js';
import type { ExternalPluginLoader } from '../plugins/loader.js';
import type { ContributionRegistry, WebuiEventBus } from '../plugins/registry.js';
import type { ActivityService } from '../services/activity.js';
import type { ApiClient } from '../services/api.js';
import type { BootConfig } from '../services/boot.js';
import type { CacheCore, CacheMessage, CacheService } from '../services/cache.js';
import type { CommandRegistry } from '../services/commands.js';
import type { KeybindingService } from '../services/keybindings.js';
import type { OverlayManager } from '../services/overlays.js';
import type { ReadsService } from '../services/reads.js';
import type { StorageService } from '../services/storage.js';
import type { StreamClient } from '../services/stream.js';
import type { UsageRecorder } from '../services/usage.js';
import type { WorkbenchShell } from '../workbench/shell.js';

export type TopicStatus = Extract<WebEvent, { t: 'status' }>['status'];
export type TopicPending = Extract<WebEvent, { t: 'pending' }>['items'];

export interface CacheCoreBundle extends CacheCore {
  readonly snapshotMsgs: (d: TopicSnapshotPayload) => CacheMessage[];
}

/**
 * A new topic the page shows before the server has given it an id (a draft): opened in the
 * background as soon as it is made, with what its launcher had then; what is chosen meanwhile goes
 * to the topic before anything is sent there (`applyLateChoices`).
 */
export interface PendingTopic {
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

export interface TopicEditorSession {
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

export interface AppState {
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

export interface AppRuntime {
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

export const MAIN_PANEL_ID = 'topic:active';

export function keyOf(m: TranscriptMessage): string {
  return m._local ? m.id : `${m._g}:${m.id}`;
}

export function isHistory(state: AppState, m: TranscriptMessage | undefined): boolean {
  return Boolean(m) && !m?._local && state.epoch !== 0 && m?._g !== state.epoch;
}

export function toTopicInfos(topics: readonly Topic[]): readonly TopicInfo[] {
  return topics as unknown as readonly TopicInfo[];
}

export function topicById(state: AppState, id: string): Topic | undefined {
  return state.topics.find((t) => t.id === id);
}

export function isDraft(session: TopicEditorSession | null): session is TopicEditorSession & { pending: PendingTopic } {
  return Boolean(session?.pending && !session.topicId);
}

/** A message's key, as the transcript keys it (`keyOf`): its run, then its id. */
export function messageKey(m: { readonly id?: unknown; readonly g?: unknown }, epoch: number): string {
  return `${typeof m.g === 'number' && m.g ? m.g : epoch}:${String(m.id)}`;
}
