import fs from 'node:fs';
import path from 'node:path';
import { defaultLocalizedText, type LocalizedText } from '../../core/localized-text.js';
import { configDir } from '../../config/load.js';
import { secrets } from '../../config/redact.js';
import type { ManagedTopicSection } from '../../platform/workbench.js';
import type { Config } from '../../config/schema.js';
import { defaultConfigDir } from '../../legacy-name.js';
import { packageVersion } from '../../remote/binaries.js';
import type { RemoteHost } from '../../remote/host.js';
import {
  createPluginCapabilityRegistry,
  type PluginCapabilityRegistry,
} from './capabilities.js';
import { PluginEventBus, registerEventsSubscribeCapability } from './events.js';
import type { PluginLogLine } from './frames.js';
import {
  PluginOperationLedger,
  registerOperationsQueryCapability,
} from './operations.js';
import {
  launchGatewayPlugin,
  type LaunchGatewayPluginOptions,
  type PluginExitInfo,
  type PluginLauncherClock,
  type PluginLauncherTimeouts,
  type RunningGatewayPlugin,
} from './launcher.js';
import type {
  GatewayPluginEntry,
  GatewayPluginManifest,
  GatewayPluginView,
  ValidatedGatewayPlugin,
} from './manifest.js';
import { PluginLogStore, type PluginLogEntry } from './plugin-logs.js';
import { PROTOCOL_ERROR_CODES, PROTOCOL_METHODS } from './protocol.js';
import {
  DEFAULT_PLUGIN_RESTART_POLICY,
  INITIAL_PLUGIN_RESTART_STATE,
  evaluatePluginExit,
  evaluateValidationFailure,
  formatPluginDisabledAlert,
  markPluginReady,
  markPluginStable,
  resetPluginRestartState,
  sanitizePluginReason,
  type PluginRestartPolicy,
  type PluginRestartState,
} from './restart.js';
import { PluginRpcError } from './rpc.js';
import {
  PluginViewManager,
  registerUiViewsCapability,
  type PluginViewRuntime,
} from './views.js';
import { PluginViewStreamManager } from './view-streams.js';
import {
  PluginEntryManager,
  registerUiEntriesCapability,
  type PluginEntryRuntime,
} from './entries.js';
import {
  PluginNotificationsManager,
  registerUiNotificationsCapability,
  type PluginNotificationPushPayload,
} from './notifications.js';
import {
  PluginServiceCaller,
  registerServicesCallCapability,
} from './service-calls.js';
import {
  PluginTriggerManager,
  TRIGGERS_EVENT_SOURCE,
  registerTriggersManageCapability,
} from './triggers.js';
import {
  type PluginTopicManager,
  registerTopicsManageCapability,
  registerTopicsStopCapability,
} from './topics.js';
import {
  type CardActionTokenContext,
  type PluginCardManager,
  registerUiCardsCapability,
} from './cards.js';
import {
  PluginServiceEvents,
  registerServicesProvideCapability,
} from './service-events.js';
import type { PluginSession } from './session.js';
import type { PluginMcpToolDescriptor } from '../../ipc/plugin-tool-schema.js';
import type { PluginActionsEntry, PluginCallResult, PluginCliSpecResult } from '../../ipc/protocol.js';
import { PluginDataChannelServer } from './data-channel.js';
import { PluginHostForwardManager } from './host-forward.js';
import { PLUGIN_DATA_DIR_NAME } from './storage.js';
import type { PluginCliEntry, PluginCliManagerOptions } from './plugin-cli-manager.js';
import type { PluginToolsView, TopicToolBinding } from './plugin-tools.js';
import {
  CONVERSATIONS_EVENT_SOURCE,
  PluginSessionActions,
  registerSessionsActionsCapability,
  type ConversationEndReason,
  type SessionActionCallInput,
  type SessionActionContext,
} from './session-actions.js';
import {
  PluginSettingsStore,
  SETTINGS_METHODS,
  type PluginSettingsUpdateInput,
  type PluginSettingsUpdateResult,
  type PluginSettingsView,
  type SettingsChangedDeliveryResult,
} from './settings.js';
import {
  PluginServiceCatalog,
  SERVICES_EVENT_SOURCE,
  registerServicesDiscoverCapability,
  type PluginServiceRuntimeStatus,
  type PluginServicesView,
} from './services.js';
import {
  PluginKvStore,
  ensurePluginFilesDir,
  registerStorageKvCapability,
} from './storage.js';
import {
  pluginConfigKey,
  resolveTrustedGatewayPlugins,
  type GatewayPluginDecision,
  type ResolveTrustedPluginsOptions,
} from './trusted.js';
import {
  PluginWorkspaceService,
  type PluginWorkspaceServiceOptions,
  registerWorkspaceExecCapability,
  registerWorkspaceFilesCapability,
} from './workspace.js';
import {
  GRANTS_EVENT_SOURCE,
  PluginScopeGrantManager,
  registerGrantsScopeCapability,
} from './scope-grants.js';
import {
  AGENTS_EVENT_SOURCE,
  PluginAgentHealthService,
  registerAgentsHealthCapability,
  type PluginAgentHealthDeps,
} from './agent-health.js';
import {
  PluginInstructionsStore,
  registerInstructionsManageCapability,
} from './instructions.js';

export const BUILTIN_EVENT_SOURCES: readonly string[] = Object.freeze(
  [
    AGENTS_EVENT_SOURCE,
    CONVERSATIONS_EVENT_SOURCE,
    GRANTS_EVENT_SOURCE,
    SERVICES_EVENT_SOURCE,
    TRIGGERS_EVENT_SOURCE,
  ].sort(),
);

export type GatewayPluginState =
  | 'starting'
  | 'running'
  | 'stopping'
  | 'stopped'
  | 'failed'
  | 'rejected'
  | 'disabled';

export interface GatewayPluginSnapshot {
  readonly id?: string;
  readonly path?: string;
  readonly configId?: string;
  readonly state: GatewayPluginState;
  readonly name?: LocalizedText;
  readonly description?: LocalizedText;
  readonly version?: string;
  readonly pid?: number;
  readonly reason?: string;
  readonly capabilities?: readonly string[];
  readonly declaredCapabilities?: {
    readonly required: readonly string[];
    readonly optional: readonly string[];
  };
  readonly views?: readonly GatewayPluginView[];
  readonly entries?: readonly GatewayPluginEntry[];
  readonly failureCount?: number;
  readonly nextRetryAt?: number;
  readonly disabledReason?: string;
  readonly updatedAt: number;
}

export type GatewayPluginStateListener = (
  snapshots: readonly GatewayPluginSnapshot[],
  changed: GatewayPluginSnapshot
) => void;

export interface RejectedPluginNotice {
  readonly id?: string;
  readonly path?: string;
  readonly configId?: string;
  readonly reason: string;
}

export interface PluginReconcilePlan {
  readonly starting: readonly string[];
  readonly restarting: readonly string[];
  readonly stopping: readonly string[];
  readonly rejected: readonly RejectedPluginNotice[];
  readonly unchanged: readonly string[];
}

export type GatewayPluginSupervisorConfig = Pick<Config, 'agents' | 'platforms' | 'plugins'> &
  Partial<Pick<Config, 'hosts'>>;

export interface GatewayPluginSupervisorOptions {
  readonly gatewayVersion?: string;
  readonly homeDir?: string;
  readonly bundledDir?: string;
  readonly sourceDir?: string;
  readonly arch?: string;
  readonly configDir?: string;
  readonly cli?: PluginCliManagerOptions;
  readonly registry?: PluginCapabilityRegistry;
  readonly kvStore?: PluginKvStore;
  readonly logStore?: PluginLogStore;
  readonly eventBus?: PluginEventBus;
  readonly operationLedger?: PluginOperationLedger;
  readonly settingsStore?: PluginSettingsStore;
  readonly serviceCatalog?: PluginServiceCatalog;
  readonly serviceCaller?: PluginServiceCaller;
  readonly serviceEvents?: PluginServiceEvents;
  readonly sessionActions?: PluginSessionActions;
  readonly workspaceService?: PluginWorkspaceService;
  readonly scopeGrants?: PluginScopeGrantManager;
  readonly createScopeGrants?: (ctx: {
    readonly workspace: PluginWorkspaceService;
    readonly eventBus: PluginEventBus;
    readonly consumeViewApprovalToken: (pluginId: string, token: string) => boolean;
    readonly consumeSessionCallToken: (pluginId: string, token: string) => { readonly conversation: string } | undefined;
  }) => PluginScopeGrantManager;
  readonly topics?: PluginTopicManager;
  readonly getTopicBinding?: (conversationId: string) => TopicToolBinding | undefined;
  readonly createTopics?: (ctx: {
    readonly eventBus: PluginEventBus;
    readonly isPluginReady: (pluginId: string) => boolean;
    readonly scopeGrants: PluginScopeGrantManager;
    readonly validateTools: (
      pluginId: string,
      tools: readonly string[]
    ) => { ok: true; tools: string[] } | { ok: false; error: string };
    readonly consumeSessionCallToken: (pluginId: string, token: string) => SessionActionContext | undefined;
    readonly consumeCardActionToken?: (pluginId: string, token: string) => CardActionTokenContext | undefined;
  }) => PluginTopicManager;
  readonly cards?: PluginCardManager;
  readonly createCards?: (ctx: {
    readonly eventBus: PluginEventBus;
    readonly isPluginEnabled: (pluginId: string) => boolean;
    readonly isPluginReady: (pluginId: string) => boolean;
    readonly pluginDisplayName: (pluginId: string) => string | undefined;
    readonly hasCalledPlugin: (pluginId: string, conversation: string) => boolean;
    readonly declaresView: (pluginId: string, viewId: string) => boolean;
  }) => PluginCardManager;
  readonly triggers?: PluginTriggerManager;
  readonly agentHealth?: PluginAgentHealthService;
  readonly agentHealthDeps?: Omit<PluginAgentHealthDeps, 'eventBus' | 'clock'>;
  readonly instructionsStore?: PluginInstructionsStore;
  readonly dataChannels?: PluginDataChannelServer;
  readonly hostForwards?: PluginHostForwardManager;
  readonly getRemoteHost?: (hostId: string) => RemoteHost | undefined;
  readonly settingsTimeoutMs?: number;
  readonly getHosts?: () => readonly string[];
  readonly onTreeRemoved?: PluginWorkspaceServiceOptions['onTreeRemoved'];
  readonly sendPluginPush?: (payload: PluginNotificationPushPayload) => boolean;
  readonly clock?: PluginLauncherClock;
  readonly timeouts?: Partial<PluginLauncherTimeouts>;
  readonly restartPolicy?: Partial<PluginRestartPolicy>;
  readonly onLog?: (message: string) => void;
  readonly onError?: (message: string) => void;
  readonly onStderr?: (pluginId: string, entry: PluginLogLine) => void;
  readonly redact?: (text: string) => string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly secretEnv?: ReadonlySet<string>;
  readonly launch?: (
    plugin: ValidatedGatewayPlugin,
    options: LaunchGatewayPluginOptions
  ) => RunningGatewayPlugin;
}

interface DesiredStartable {
  readonly configKey: string;
  readonly configPath?: string;
  readonly configId?: string;
  readonly plugin: ValidatedGatewayPlugin;
  readonly fingerprint: string;
}

interface DesiredState {
  readonly entries: readonly GatewayPluginDecision[];
  readonly startable: readonly DesiredStartable[];
  readonly byId: ReadonlyMap<string, DesiredStartable>;
  readonly rejectedIds: ReadonlySet<string>;
}

interface PluginRuntime {
  readonly id: string;
  configKey: string;
  configPath?: string;
  configId?: string;
  name: LocalizedText;
  description?: LocalizedText;
  version: string;
  declaredCapabilities: {
    readonly required: readonly string[];
    readonly optional: readonly string[];
  };
  restartState: PluginRestartState;
  retryTimer: ReturnType<typeof setTimeout> | undefined;
  generation: number;
}

interface ActivePlugin {
  readonly id: string;
  readonly path?: string;
  readonly configId?: string;
  readonly name: LocalizedText;
  readonly description?: LocalizedText;
  readonly version: string;
  readonly declaredCapabilities: {
    readonly required: readonly string[];
    readonly optional: readonly string[];
  };
  readonly manifest: GatewayPluginManifest;
  readonly fingerprint: string;
  readonly proc: RunningGatewayPlugin;
  readonly generation: number;
  state: 'starting' | 'running' | 'stopping';
  capabilities?: readonly string[];
  updatedAt: number;
  hungReason?: string;
  pingStop?: () => void;
  stableTimer?: ReturnType<typeof setTimeout>;
}

const DEFAULT_CLOCK: PluginLauncherClock = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (timer) => clearTimeout(timer),
  now: () => Date.now(),
};

function unrefTimer(timer: ReturnType<typeof setTimeout>): ReturnType<typeof setTimeout> {
  if (timer && typeof (timer as { unref?: () => void }).unref === 'function') {
    (timer as { unref: () => void }).unref();
  }
  return timer;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        )
      : v
  );
}

function entryFileFingerprint(entryPath: string): string {
  try {
    const stat = fs.statSync(entryPath, { bigint: true });
    return `${stat.mtimeNs.toString()}:${stat.size.toString()}`;
  } catch {
    return 'missing';
  }
}

function pluginFingerprint(plugin: ValidatedGatewayPlugin): string {
  return JSON.stringify([
    plugin.dir,
    plugin.entryPath,
    entryFileFingerprint(plugin.entryPath),
    canonicalJson(plugin.manifest),
  ]);
}

function snapshotSourceFields(src: { readonly path?: string; readonly configId?: string }): {
  readonly path?: string;
  readonly configId?: string;
} {
  return {
    ...(src.path !== undefined ? { path: src.path } : {}),
    ...(src.configId !== undefined ? { configId: src.configId } : {}),
  };
}

function declaredCapsOf(plugin: ValidatedGatewayPlugin): {
  readonly required: readonly string[];
  readonly optional: readonly string[];
} {
  return {
    required: [...(plugin.manifest.capabilities?.required ?? [])],
    optional: [...(plugin.manifest.capabilities?.optional ?? [])],
  };
}

const EMPTY_PLAN: PluginReconcilePlan = Object.freeze({
  starting: Object.freeze([]),
  restarting: Object.freeze([]),
  stopping: Object.freeze([]),
  rejected: Object.freeze([]),
  unchanged: Object.freeze([]),
});

/**
 * Combine live and next platform entries for forbidden-root checks during `/reload`:
 * newly added Web UI `files.roots` take effect immediately while live roots stay protected
 * until the daemon restarts.
 */
export function mergePluginCheckPlatforms(
  live: Config['platforms'],
  next: Config['platforms']
): Config['platforms'] {
  const merged: Record<string, Config['platforms'][string]> = { ...next };
  for (const [id, entry] of Object.entries(live)) {
    if (!(id in merged)) {
      merged[id] = entry;
      continue;
    }
    const nextEntry = merged[id];
    if (entry.type === 'webui' && nextEntry?.type === 'webui') {
      const liveRoots = entry.files?.roots ?? [];
      const nextRoots = nextEntry.files?.roots ?? [];
      if (liveRoots.length > 0 && nextRoots.length > 0) {
        merged[id] = {
          ...nextEntry,
          files: { ...nextEntry.files, roots: [...new Set([...nextRoots, ...liveRoots])] },
        };
      } else if (liveRoots.length > 0 && !nextEntry.files?.roots?.length) {
        merged[id] = {
          ...nextEntry,
          files: { ...entry.files, roots: [...liveRoots] },
        };
      }
    }
  }
  return merged;
}

interface PingMonitorOptions {
  readonly clock: PluginLauncherClock;
  readonly policy: PluginRestartPolicy;
  readonly isRunning: () => boolean;
  readonly getSession: () => RunningGatewayPlugin['session'];
  readonly onHang: (missedPings: number) => void;
}

function createPingMonitor(opts: PingMonitorOptions): () => void {
  let cancelled = false;
  let intervalTimer: ReturnType<typeof setTimeout> | undefined;
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  let inFlightAbort: AbortController | undefined;
  let cancelWait: (() => void) | undefined;
  let missedPings = 0;

  const stop = (): void => {
    if (cancelled) return;
    cancelled = true;
    if (intervalTimer !== undefined) {
      opts.clock.clearTimeout(intervalTimer);
      intervalTimer = undefined;
    }
    if (timeoutTimer !== undefined) {
      opts.clock.clearTimeout(timeoutTimer);
      timeoutTimer = undefined;
    }
    inFlightAbort?.abort();
    inFlightAbort = undefined;
    cancelWait?.();
    cancelWait = undefined;
  };

  const scheduleNext = (): void => {
    if (cancelled || !opts.isRunning()) return;
    intervalTimer = unrefTimer(
      opts.clock.setTimeout(() => {
        intervalTimer = undefined;
        void sendPing();
      }, opts.policy.pingIntervalMs)
    );
  };

  const sendPing = async (): Promise<void> => {
    if (cancelled || !opts.isRunning()) return;
    const session = opts.getSession();
    if (!session || session.closed) {
      stop();
      return;
    }

    const ac = new AbortController();
    inFlightAbort = ac;
    let timedOut = false;

    const pingPromise = session.request(PROTOCOL_METHODS.ping, {}, {
      timeoutMs: opts.policy.pingTimeoutMs,
      signal: ac.signal,
    });
    pingPromise.catch(() => {});

    try {
      await new Promise<void>((resolve, reject) => {
        cancelWait = resolve;
        timeoutTimer = unrefTimer(
          opts.clock.setTimeout(() => {
            timeoutTimer = undefined;
            timedOut = true;
            ac.abort();
            reject(new PluginRpcError(PROTOCOL_ERROR_CODES.REQUEST_TIMEOUT, 'ping timed out'));
          }, opts.policy.pingTimeoutMs)
        );
        pingPromise.then(() => resolve(), reject);
      });
      if (cancelled) return;
      missedPings = 0;
      scheduleNext();
    } catch (err) {
      if (cancelled) return;
      if (
        timedOut ||
        (err instanceof PluginRpcError && err.code === PROTOCOL_ERROR_CODES.REQUEST_TIMEOUT)
      ) {
        missedPings += 1;
        if (missedPings >= opts.policy.maxMissedPings) {
          stop();
          opts.onHang(missedPings);
          return;
        }
        scheduleNext();
        return;
      }
      if (err instanceof PluginRpcError && err.code === PROTOCOL_ERROR_CODES.CONNECTION_CLOSED) {
        stop();
        return;
      }
      // Any other RPC error from the plugin proves the process is still responsive.
      missedPings = 0;
      scheduleNext();
    } finally {
      cancelWait = undefined;
      if (timeoutTimer !== undefined) {
        opts.clock.clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      if (inFlightAbort === ac) {
        inFlightAbort = undefined;
      }
    }
  };

  scheduleNext();
  return stop;
}

export class GatewayPluginSupervisor {
  private readonly gatewayVersion: string;
  private readonly options: GatewayPluginSupervisorOptions;
  private readonly launchFn: (
    plugin: ValidatedGatewayPlugin,
    options: LaunchGatewayPluginOptions
  ) => RunningGatewayPlugin;
  private readonly clock: PluginLauncherClock;
  private readonly policy: PluginRestartPolicy;
  private readonly onLog: (message: string) => void;
  private readonly onError: (message: string) => void;
  private readonly redact: (text: string) => string;
  private readonly dataBaseDir: string;
  private readonly kvStore: PluginKvStore;
  private readonly logStore: PluginLogStore;
  private readonly eventBus: PluginEventBus;
  private readonly operationLedger: PluginOperationLedger;
  private readonly settingsStore: PluginSettingsStore;
  private readonly serviceCatalog: PluginServiceCatalog;
  private readonly serviceCaller: PluginServiceCaller;
  private readonly serviceEventManager: PluginServiceEvents;
  private readonly viewManager: PluginViewManager;
  private readonly viewStreamManager: PluginViewStreamManager;
  private readonly entryManager: PluginEntryManager;
  private readonly entriesListeners = new Set<() => void>();
  private readonly notificationManager: PluginNotificationsManager;
  private readonly notificationsListeners = new Set<() => void>();
  private readonly sessionActionsManager: PluginSessionActions;
  private readonly workspaceService: PluginWorkspaceService;
  private readonly scopeGrantManager: PluginScopeGrantManager;
  private readonly topicManager: PluginTopicManager | undefined;
  private readonly cardManager: PluginCardManager | undefined;
  private readonly triggerManager: PluginTriggerManager;
  private readonly agentHealthService: PluginAgentHealthService;
  private readonly instructionsStore: PluginInstructionsStore;
  private readonly dataChannelServer: PluginDataChannelServer;
  private readonly hostForwardManager: PluginHostForwardManager;
  private readonly registry: PluginCapabilityRegistry;

  private readonly active = new Map<string, ActivePlugin>();
  private readonly runtimes = new Map<string, PluginRuntime>();
  private readonly terminal = new Map<string, GatewayPluginSnapshot>();
  private readonly plannedFingerprints = new Map<string, string>();
  private readonly pluginQueues = new Map<string, Promise<void>>();
  private readonly listeners = new Set<GatewayPluginStateListener>();

  private lastConfig: GatewayPluginSupervisorConfig | undefined;
  private configuredHosts: readonly string[] = [];
  private lastEntries: readonly GatewayPluginDecision[] = [];
  private lastUpdatedAt = 0;
  private pendingDesired: DesiredState | undefined;
  private reconcileRunning = false;
  private idleWaiters: Array<() => void> = [];
  private stopped = false;
  private stopPromise: Promise<void> | undefined;

  constructor(options: GatewayPluginSupervisorOptions = {}) {
    this.options = options;
    this.gatewayVersion = options.gatewayVersion ?? packageVersion();
    this.launchFn = options.launch ?? launchGatewayPlugin;
    this.clock = options.clock ?? DEFAULT_CLOCK;
    this.policy = { ...DEFAULT_PLUGIN_RESTART_POLICY, ...options.restartPolicy };
    this.onLog = options.onLog ?? ((msg) => console.log(msg));
    this.onError = options.onError ?? ((msg) => console.error(msg));
    this.redact = options.redact ?? secrets.redact;
    this.dataBaseDir =
      options.configDir ??
      (options.homeDir ? defaultConfigDir(options.homeDir) : configDir());
    this.kvStore =
      options.kvStore ??
      new PluginKvStore({
        baseDir: this.dataBaseDir,
        onLog: (msg) => this.safeError(msg),
      });
    this.logStore =
      options.logStore ??
      new PluginLogStore({
        baseDir: this.dataBaseDir,
        redact: this.redact,
        onGatewayLog: (msg) => this.safeLog(msg),
        clock: this.clock,
      });
    this.eventBus =
      options.eventBus ??
      new PluginEventBus({
        clock: this.clock,
        onLog: (msg) => this.safeLog(msg),
      });
    this.operationLedger =
      options.operationLedger ??
      new PluginOperationLedger({
        baseDir: this.dataBaseDir,
        clock: this.clock,
        redact: this.redact,
        onLog: (msg) => this.safeError(msg),
      });
    this.settingsStore =
      options.settingsStore ??
      new PluginSettingsStore({
        baseDir: this.dataBaseDir,
        getEnv: () => this.options.env ?? process.env,
        getHosts: () => this.options.getHosts?.() ?? this.configuredHosts,
        redact: this.redact,
        onLog: (msg) => this.safeError(msg),
        ...(options.settingsTimeoutMs !== undefined
          ? { applyTimeoutMs: options.settingsTimeoutMs }
          : {}),
        deliverChanged: (pluginId, params, timeoutMs) =>
          this.deliverSettingsChanged(pluginId, params, timeoutMs),
        onValuesChanged: (pluginId) => this.hostForwardManager.handleSettingsChanged(pluginId),
      });
    this.workspaceService = this.initWorkspaceService(options);
    this.scopeGrantManager = this.initScopeGrants(options);
    const services = this.initServiceSubsystems(options);
    this.serviceCatalog = services.catalog;
    this.serviceCaller = services.caller;
    this.serviceEventManager = services.events;
    this.viewManager = new PluginViewManager({
      getPlugin: (pluginId) => this.resolveViewRuntime(pluginId),
      now: () => this.clock.now(),
      onLog: (msg) => this.safeLog(msg),
    });
    this.entryManager = new PluginEntryManager({
      getPlugin: (pluginId) => this.resolveEntryRuntime(pluginId),
      listPlugins: () => this.listEntryRuntimes(),
      hasDeclaredEntriesAny: () => this.hasAnyDeclaredEntries(),
      isKnownConversation: (pluginId, conversation) =>
        this.sessionActionsManager.hasConversation(pluginId, conversation) ||
        this.topicManager?.isOwnedBy(pluginId, conversation) === true,
      onChange: () => this.emitEntriesChanged(),
    });
    this.notificationManager = this.initNotificationManager(options);
    this.sessionActionsManager = services.sessionActions;
    this.topicManager = services.topics;
    this.cardManager = services.cards;
    this.triggerManager = this.initTriggerManager(options.triggers);
    this.agentHealthService = this.initAgentHealthService(options);
    this.instructionsStore = this.initInstructionsStore(options);
    this.dataChannelServer =
      options.dataChannels ??
      new PluginDataChannelServer({
        dataBaseDir: path.join(this.dataBaseDir, PLUGIN_DATA_DIR_NAME),
        clock: this.clock,
        onLog: (msg) => this.safeLog(msg),
      });
    this.viewStreamManager = new PluginViewStreamManager({
      views: this.viewManager,
      dataChannels: this.dataChannelServer,
      now: () => this.clock.now(),
      onLog: (msg) => this.safeLog(msg),
    });
    this.hostForwardManager =
      options.hostForwards ??
      new PluginHostForwardManager({
        settings: this.settingsStore,
        dataChannels: this.dataChannelServer,
        getRemoteHost: (hostId) => this.options.getRemoteHost?.(hostId),
        clock: this.clock,
        onLog: (msg) => this.safeLog(msg),
      });
    this.registry = this.initRegistry(options.registry);
  }

  private initAgentHealthService(options: GatewayPluginSupervisorOptions): PluginAgentHealthService {
    return (
      options.agentHealth ??
      new PluginAgentHealthService({
        eventBus: this.eventBus,
        clock: this.clock,
        ...options.agentHealthDeps,
      })
    );
  }

  private initInstructionsStore(options: GatewayPluginSupervisorOptions): PluginInstructionsStore {
    return (
      options.instructionsStore ??
      new PluginInstructionsStore({
        baseDir: this.dataBaseDir,
        clock: this.clock,
        onLog: (msg) => this.safeError(msg),
      })
    );
  }

  private initNotificationManager(options: GatewayPluginSupervisorOptions): PluginNotificationsManager {
    return new PluginNotificationsManager({
      getPlugin: (pluginId) => {
        const rt = this.resolveViewRuntime(pluginId);
        return rt ? { id: rt.id, manifest: rt.manifest } : undefined;
      },
      stateFilePath: path.join(this.dataBaseDir, 'plugin-notifications.json'),
      now: () => this.clock.now(),
      ...(options.sendPluginPush ? { sendPush: options.sendPluginPush } : {}),
      onChange: () => this.emitNotificationsChanged(),
      onLog: (msg) => this.safeError(msg),
    });
  }

  private initTriggerManager(custom?: PluginTriggerManager): PluginTriggerManager {
    if (custom) return custom;
    return new PluginTriggerManager({
      baseDir: this.dataBaseDir,
      eventBus: this.eventBus,
      isPluginEnabled: (pluginId) => this.plannedFingerprints.has(pluginId),
      isPluginReady: (pluginId) => this.getReadySession(pluginId) !== undefined,
      clock: {
        now: () => this.clock.now(),
        schedule: (fn, ms) => {
          const timer = unrefTimer(this.clock.setTimeout(fn, ms));
          return () => this.clock.clearTimeout(timer);
        },
      },
      onLog: (msg) => this.safeLog(msg),
    });
  }

  private initServiceSubsystems(options: GatewayPluginSupervisorOptions): {
    catalog: PluginServiceCatalog;
    caller: PluginServiceCaller;
    events: PluginServiceEvents;
    sessionActions: PluginSessionActions;
    topics: PluginTopicManager | undefined;
    cards: PluginCardManager | undefined;
  } {
    const catalog = options.serviceCatalog ?? new PluginServiceCatalog();
    catalog.attachEventBus(this.eventBus);
    const caller =
      options.serviceCaller ??
      new PluginServiceCaller({
        catalog,
        getSession: (pluginId) => this.getReadySession(pluginId),
        operations: this.operationLedger,
        clock: this.clock,
        redact: this.redact,
        onAuditLog: (msg) => this.safeLog(msg),
      });
    const events =
      options.serviceEvents ??
      new PluginServiceEvents({
        catalog,
        eventBus: this.eventBus,
        getSession: (pluginId) => this.getReadySession(pluginId),
        onLog: (msg) => this.safeLog(msg),
      });
    const sessionActions =
      options.sessionActions ??
      new PluginSessionActions({
        eventBus: this.eventBus,
        redact: this.redact,
        ...(options.getTopicBinding ? { getTopicBinding: options.getTopicBinding } : {}),
        ...(options.cli ? { cli: options.cli } : {}),
      });
    const cards =
      options.cards ??
      options.createCards?.({
        eventBus: this.eventBus,
        isPluginEnabled: (pluginId) => this.plannedFingerprints.has(pluginId),
        isPluginReady: (pluginId) => this.getReadySession(pluginId) !== undefined,
        pluginDisplayName: (pluginId) => {
          const name = this.active.get(pluginId)?.manifest.name;
          return name !== undefined ? defaultLocalizedText(name) : undefined;
        },
        hasCalledPlugin: (pluginId, conversation) => sessionActions.hasConversation(pluginId, conversation),
        declaresView: (pluginId, viewId) =>
          this.active.get(pluginId)?.manifest.contributes?.views?.some((v) => v.id === viewId) === true,
      });
    const topics =
      options.topics ??
      options.createTopics?.({
        eventBus: this.eventBus,
        isPluginReady: (pluginId) => this.getReadySession(pluginId) !== undefined,
        scopeGrants: this.scopeGrantManager,
        validateTools: (pluginId, tools) => sessionActions.validateDeclaredTools(pluginId, tools),
        consumeSessionCallToken: (pluginId, token) => sessionActions.consumeCallToken(pluginId, token),
        consumeCardActionToken: (pluginId, token) => cards?.consumeActionToken(pluginId, token),
      });
    return { catalog, caller, events, sessionActions, topics, cards };
  }

  private initScopeGrants(options: GatewayPluginSupervisorOptions): PluginScopeGrantManager {
    return (
      options.scopeGrants ??
      options.createScopeGrants?.({
        workspace: this.workspaceService,
        eventBus: this.eventBus,
        consumeViewApprovalToken: (pluginId, token) => this.viewManager.consumeApprovalToken(pluginId, token),
        consumeSessionCallToken: (pluginId, token) => this.sessionActionsManager.consumeCallToken(pluginId, token),
      }) ??
      new PluginScopeGrantManager({
        workspace: this.workspaceService,
        eventBus: this.eventBus,
        consumeViewApprovalToken: (pluginId, token) => this.viewManager.consumeApprovalToken(pluginId, token),
        consumeSessionCallToken: (pluginId, token) => this.sessionActionsManager.consumeCallToken(pluginId, token),
        clock: {
          now: () => this.clock.now(),
          schedule: (fn, ms) => {
            const timer = this.clock.setTimeout(fn, ms);
            return () => this.clock.clearTimeout(timer);
          },
        },
      })
    );
  }

  private initWorkspaceService(options: GatewayPluginSupervisorOptions): PluginWorkspaceService {
    return (
      options.workspaceService ??
      new PluginWorkspaceService({
        baseDir: this.dataBaseDir,
        getConfig: () => this.lastConfig,
        getHosts: () => this.options.getHosts?.() ?? this.configuredHosts,
        redact: this.redact,
        clock: () => this.clock.now(),
        ...(options.onTreeRemoved ? { onTreeRemoved: options.onTreeRemoved } : {}),
      })
    );
  }

  private initRegistry(customRegistry?: PluginCapabilityRegistry): PluginCapabilityRegistry {
    if (customRegistry) return customRegistry;
    const registry = createPluginCapabilityRegistry({ operations: this.operationLedger });
    registerStorageKvCapability(registry, this.kvStore);
    registerEventsSubscribeCapability(registry, this.eventBus);
    registerOperationsQueryCapability(registry, this.operationLedger);
    registerServicesDiscoverCapability(registry, this.serviceCatalog);
    registerServicesCallCapability(registry, this.serviceCaller);
    registerServicesProvideCapability(registry, this.serviceEventManager);
    registerUiViewsCapability(registry, this.viewManager);
    registerUiEntriesCapability(registry, this.entryManager);
    registerUiNotificationsCapability(registry, this.notificationManager);
    registerWorkspaceFilesCapability(registry, this.workspaceService);
    registerWorkspaceExecCapability(registry, this.workspaceService);
    registerSessionsActionsCapability(registry);
    registerGrantsScopeCapability(registry, this.scopeGrantManager);
    if (this.topicManager) {
      registerTopicsManageCapability(registry, this.topicManager);
      registerTopicsStopCapability(registry, this.topicManager);
    }
    if (this.cardManager) {
      registerUiCardsCapability(registry, this.cardManager);
    }
    registerTriggersManageCapability(registry, this.triggerManager);
    registerAgentsHealthCapability(registry, this.agentHealthService);
    registerInstructionsManageCapability(registry, this.instructionsStore);
    this.hostForwardManager.registerOn(registry);
    return registry;
  }

  recentLogs(pluginId: string, limit?: number): readonly PluginLogEntry[] {
    return this.logStore.recent(pluginId, limit);
  }

  storage(): PluginKvStore {
    return this.kvStore;
  }

  logs(): PluginLogStore {
    return this.logStore;
  }

  events(): PluginEventBus {
    return this.eventBus;
  }

  operations(): PluginOperationLedger {
    return this.operationLedger;
  }

  settings(): PluginSettingsStore {
    return this.settingsStore;
  }

  services(): PluginServiceCatalog {
    return this.serviceCatalog;
  }

  topics(): PluginTopicManager | undefined {
    return this.topicManager;
  }

  cards(): PluginCardManager | undefined {
    return this.cardManager;
  }

  agentHealth(): PluginAgentHealthService {
    return this.agentHealthService;
  }

  triggers(): PluginTriggerManager {
    return this.triggerManager;
  }

  instructions(): PluginInstructionsStore {
    return this.instructionsStore;
  }

  serviceCalls(): PluginServiceCaller {
    return this.serviceCaller;
  }

  serviceEvents(): PluginServiceEvents {
    return this.serviceEventManager;
  }

  views(): PluginViewManager {
    return this.viewManager;
  }

  viewStreams(): PluginViewStreamManager {
    return this.viewStreamManager;
  }

  entries(): PluginEntryManager {
    return this.entryManager;
  }

  subscribeEntries(listener: () => void): () => void {
    this.entriesListeners.add(listener);
    return () => {
      this.entriesListeners.delete(listener);
    };
  }

  notifications(): PluginNotificationsManager {
    return this.notificationManager;
  }

  subscribeNotifications(listener: () => void): () => void {
    this.notificationsListeners.add(listener);
    return () => {
      this.notificationsListeners.delete(listener);
    };
  }

  private emitNotificationsChanged(): void {
    for (const listener of this.notificationsListeners) {
      try {
        listener();
      } catch {
        // Listener failure must not break plugin lifecycle.
      }
    }
  }

  private emitEntriesChanged(): void {
    for (const listener of this.entriesListeners) {
      try {
        listener();
      } catch {
        // Listener failure must not break plugin lifecycle.
      }
    }
  }

  private hasAnyDeclaredEntries(): boolean {
    for (const entry of this.lastEntries) {
      if (entry.status === 'enabled' && (entry.plugin.manifest.contributes?.entries?.length ?? 0) > 0) {
        return true;
      }
    }
    return false;
  }

  private resolveEntryRuntime(pluginId: string): PluginEntryRuntime | undefined {
    const rt = this.resolveViewRuntime(pluginId);
    if (!rt) return undefined;
    return {
      id: rt.id,
      state: rt.state,
      manifest: rt.manifest,
      capabilities: rt.capabilities,
      ...(rt.session ? { session: rt.session } : {}),
    };
  }

  private listEntryRuntimes(): PluginEntryRuntime[] {
    const out: PluginEntryRuntime[] = [];
    const seen = new Set<string>();
    for (const entry of this.lastEntries) {
      if (entry.status !== 'enabled') continue;
      const id = entry.plugin.id;
      if (seen.has(id)) continue;
      seen.add(id);
      const rt = this.resolveEntryRuntime(id);
      if (rt) out.push(rt);
    }
    return out;
  }

  private resolveViewRuntime(pluginId: string): PluginViewRuntime | undefined {
    const active = this.active.get(pluginId);
    if (active) {
      return {
        id: active.id,
        state: active.state,
        version: active.version,
        generation: active.generation,
        manifest: active.manifest,
        capabilities: active.capabilities ?? [],
        ...(active.proc.session ? { session: active.proc.session } : {}),
      };
    }
    for (const entry of this.lastEntries) {
      if (entry.status === 'enabled' && entry.plugin.id === pluginId) {
        const term = this.terminal.get(pluginId);
        return {
          id: entry.plugin.id,
          state: term?.state ?? (this.stopped ? 'stopped' : 'starting'),
          version: entry.plugin.manifest.version,
          generation: 0,
          manifest: entry.plugin.manifest,
          capabilities: [],
        };
      }
    }
    return undefined;
  }

  workspace(): PluginWorkspaceService {
    return this.workspaceService;
  }

  dataChannels(): PluginDataChannelServer {
    return this.dataChannelServer;
  }

  hostForwards(): PluginHostForwardManager {
    return this.hostForwardManager;
  }

  sessionActions(): PluginSessionActions {
    return this.sessionActionsManager;
  }

  callSessionAction(input: SessionActionCallInput): Promise<PluginCallResult> {
    return this.sessionActionsManager.call(input);
  }

  listMcpTools(conversationId?: string): PluginMcpToolDescriptor[] {
    return this.sessionActionsManager.listMcpTools(conversationId);
  }

  listSessionActions(conversationId: string, pluginId?: string): PluginActionsEntry[] {
    return this.sessionActionsManager.listActions(conversationId, pluginId);
  }

  viewTools(pluginId: string): PluginToolsView | undefined {
    return this.sessionActionsManager.viewTools(pluginId);
  }

  lookupCliSpec(command: string): PluginCliSpecResult {
    return this.sessionActionsManager.lookupCliSpec(command);
  }

  viewCli(pluginId: string): PluginCliEntry | undefined {
    return this.sessionActionsManager.viewCli(pluginId);
  }

  activeCliCommands(): string[] {
    return this.sessionActionsManager.activeCliCommands();
  }

  recordRemoteCliSkips(hostId: string, skipped: ReadonlyArray<{ name: string; path: string }>): void {
    this.sessionActionsManager.recordRemoteCliSkips(hostId, skipped);
  }

  clearRemoteCliSkips(hostId: string): void {
    this.sessionActionsManager.clearRemoteCliSkips(hostId);
  }

  notifyConversationEnded(conversation: string, reason: ConversationEndReason = 'ended'): void {
    this.sessionActionsManager.notifyConversationEnded(conversation, reason);
    this.entryManager.clearConversation(conversation);
    this.topicManager?.onSessionReset(conversation, reason);
  }

  scopeGrants(): PluginScopeGrantManager {
    return this.scopeGrantManager;
  }

  viewServices(pluginId: string): PluginServicesView | undefined {
    return this.serviceCatalog.viewForPlugin(pluginId);
  }

  viewSettings(pluginId: string): PluginSettingsView | undefined {
    return this.settingsStore.view(pluginId);
  }

  updateSettings(
    pluginId: string,
    input: PluginSettingsUpdateInput
  ): Promise<PluginSettingsUpdateResult> {
    return this.settingsStore.update(pluginId, input);
  }

  subscribe(listener: GatewayPluginStateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Whether the given plugin currently has a ready live session. */
  isPluginReady(pluginId: string): boolean {
    return this.getReadySession(pluginId) !== undefined;
  }

  /** Optional sidebar topic section declared in the plugin's manifest (`contributes.topicSection`). */
  topicSectionOf(pluginId: string): ManagedTopicSection | undefined {
    const active = this.active.get(pluginId);
    if (active) return active.manifest.contributes?.topicSection;
    for (const entry of this.lastEntries) {
      if (entry.status === 'enabled' && entry.plugin.id === pluginId) {
        return entry.plugin.manifest.contributes?.topicSection;
      }
    }
    return this.settingsStore.getManifest(pluginId)?.contributes?.topicSection;
  }
  list(): readonly GatewayPluginSnapshot[] {
    const snapshots: GatewayPluginSnapshot[] = [];
    const seenIds = new Set<string>();

    for (const entry of this.lastEntries) {
      const snap = this.snapshotForEntry(entry);
      if (snap.id) seenIds.add(snap.id);
      snapshots.push(snap);
    }

    for (const active of this.active.values()) {
      if (seenIds.has(active.id)) continue;
      seenIds.add(active.id);
      snapshots.push(this.snapshotForActive(active));
    }

    for (const [id, term] of this.terminal) {
      if (seenIds.has(id)) continue;
      snapshots.push(term);
    }

    return snapshots;
  }

  whenIdle(): Promise<void> {
    if (!this.reconcileRunning && this.pendingDesired === undefined) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  private resolveOptions(): ResolveTrustedPluginsOptions {
    return {
      ...(this.options.homeDir ? { homeDir: this.options.homeDir } : {}),
      ...(this.options.bundledDir ? { bundledDir: this.options.bundledDir } : {}),
      ...(this.options.sourceDir ? { sourceDir: this.options.sourceDir } : {}),
      ...(this.options.platform ? { platform: this.options.platform } : {}),
      ...(this.options.arch ? { arch: this.options.arch } : {}),
    };
  }

  configure(config: GatewayPluginSupervisorConfig): PluginReconcilePlan {
    if (this.stopped) return EMPTY_PLAN;

    this.configuredHosts = Object.keys(config.hosts ?? {}).sort();
    this.agentHealthService.configure(config);
    const configured = config.plugins ?? [];
    if (
      configured.length === 0 &&
      this.active.size === 0 &&
      this.lastEntries.length === 0 &&
      this.plannedFingerprints.size === 0 &&
      this.terminal.size === 0 &&
      this.runtimes.size === 0
    ) {
      return EMPTY_PLAN;
    }

    this.lastConfig = config;
    const resolved = resolveTrustedGatewayPlugins(
      config,
      this.gatewayVersion,
      this.resolveOptions()
    );
    const desired = this.buildDesired(resolved.entries);
    for (const item of desired.startable) {
      this.settingsStore.registerManifest(item.plugin.id, item.plugin.manifest);
      this.instructionsStore.registerDefault(item.plugin.id, item.plugin.manifest.contributes?.defaultInstructions);
    }
    const plan = this.computePlan(desired);

    this.prepareRuntimesForConfigure(desired);
    this.lastEntries = desired.entries;
    this.lastUpdatedAt = this.clock.now();
    const prevPlanned = new Set(this.plannedFingerprints.keys());
    this.plannedFingerprints.clear();
    for (const item of desired.startable) {
      this.plannedFingerprints.set(item.plugin.id, item.fingerprint);
    }
    this.retireRemovedPluginCards(prevPlanned);
    this.syncServiceCatalog(desired);
    this.triggerManager.start();

    this.emitRejectedNotices(plan.rejected);

    this.pendingDesired = desired;
    if (!this.reconcileRunning) {
      void this.drainReconcile();
    }
    return plan;
  }

  private emitRejectedNotices(rejected: readonly RejectedPluginNotice[]): void {
    for (const rej of rejected) {
      const label = rej.path ?? (rej.configId ? `id:${rej.configId}` : '');
      const target = rej.id && rej.id !== rej.configId ? `${rej.id} (${label})` : label;
      this.safeLog(`[plugins] rejected ${target}: ${rej.reason}`);
      this.emitChange({
        ...(rej.id ? { id: rej.id } : {}),
        ...snapshotSourceFields(rej),
        state: 'rejected',
        reason: rej.reason,
        failureCount: 0,
        updatedAt: this.lastUpdatedAt,
      });
    }
  }

  private retireRemovedPluginCards(prevPlanned: ReadonlySet<string>): void {
    if (!this.cardManager) return;
    for (const removedId of prevPlanned) {
      if (!this.plannedFingerprints.has(removedId)) {
        void this.cardManager.onPluginDisabled(removedId);
      }
    }
  }

  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopped = true;
    this.pendingDesired = undefined;
    this.cancelAllRetryTimers();
    this.topicManager?.dispose();
    this.scopeGrantManager.dispose();
    this.triggerManager.stop();
    this.agentHealthService.dispose();
    this.hostForwardManager.closeAll('gateway_shutdown');
    this.viewStreamManager.dispose();

    if (this.active.size === 0 && !this.reconcileRunning && this.pluginQueues.size === 0) {
      this.logStore.flush();
      this.stopPromise = this.dataChannelServer.closeAll();
      return this.stopPromise;
    }

    this.stopPromise = this.performStop();
    return this.stopPromise;
  }

  private async performStop(): Promise<void> {
    this.cancelAllRetryTimers();
    await this.stopAllActive('gateway shutdown');
    await this.whenIdle();
    await Promise.allSettled([...this.pluginQueues.values()]);
    // Catch any process started right as stop() was entered.
    if (this.active.size > 0) {
      await this.stopAllActive('gateway shutdown');
    }
    this.hostForwardManager.closeAll('gateway_shutdown');
    this.viewStreamManager.dispose();
    await this.dataChannelServer.closeAll();
    this.viewManager.dispose();
    this.logStore.flush();
  }

  private async stopAllActive(reason: string): Promise<void> {
    const running = [...this.active.values()];
    if (running.length === 0) return;
    await Promise.allSettled(
      running.map((entry) => this.enqueuePluginOp(entry.id, () => this.stopActivePlugin(entry, reason)))
    );
  }

  private enqueuePluginOp(id: string, op: () => Promise<void>): Promise<void> {
    const prev = this.pluginQueues.get(id) ?? Promise.resolve();
    const next = prev.then(op, op);
    const tracked = next.finally(() => {
      if (this.pluginQueues.get(id) === tracked) {
        this.pluginQueues.delete(id);
      }
    });
    this.pluginQueues.set(id, tracked);
    return tracked;
  }

  private cancelRetryTimer(runtime: PluginRuntime): void {
    if (runtime.retryTimer !== undefined) {
      this.clock.clearTimeout(runtime.retryTimer);
      runtime.retryTimer = undefined;
    }
  }

  private cancelAllRetryTimers(): void {
    for (const runtime of this.runtimes.values()) {
      this.cancelRetryTimer(runtime);
      runtime.generation += 1;
    }
  }

  private prepareRuntimesForConfigure(desired: DesiredState): void {
    for (const [id, runtime] of this.runtimes) {
      const target = desired.byId.get(id);
      if (!target) {
        this.cancelRetryTimer(runtime);
        runtime.generation += 1;
        this.runtimes.delete(id);
        this.terminal.delete(id);
        continue;
      }
      const running = this.active.get(id);
      const isUnchangedRunning =
        running !== undefined && running.state !== 'stopping' && running.fingerprint === target.fingerprint;
      if (isUnchangedRunning) {
        runtime.configKey = target.configKey;
        runtime.configPath = target.configPath;
        runtime.configId = target.configId;
        continue;
      }
      // Reloading a disabled, failed/backing-off, or changed plugin cancels pending retries and resets counters.
      this.cancelRetryTimer(runtime);
      runtime.generation += 1;
      runtime.restartState = resetPluginRestartState();
      runtime.configKey = target.configKey;
      runtime.configPath = target.configPath;
      runtime.configId = target.configId;
      runtime.name = target.plugin.manifest.name;
      runtime.description = target.plugin.manifest.description;
      runtime.version = target.plugin.manifest.version;
      runtime.declaredCapabilities = declaredCapsOf(target.plugin);
      this.terminal.delete(id);
    }
  }

  private ensureRuntime(item: DesiredStartable): PluginRuntime {
    const existing = this.runtimes.get(item.plugin.id);
    if (existing) {
      existing.configKey = item.configKey;
      existing.configPath = item.configPath;
      existing.configId = item.configId;
      existing.name = item.plugin.manifest.name;
      existing.description = item.plugin.manifest.description;
      existing.version = item.plugin.manifest.version;
      existing.declaredCapabilities = declaredCapsOf(item.plugin);
      return existing;
    }
    const created: PluginRuntime = {
      id: item.plugin.id,
      configKey: item.configKey,
      configPath: item.configPath,
      configId: item.configId,
      name: item.plugin.manifest.name,
      ...(item.plugin.manifest.description !== undefined
        ? { description: item.plugin.manifest.description }
        : {}),
      version: item.plugin.manifest.version,
      declaredCapabilities: declaredCapsOf(item.plugin),
      restartState: INITIAL_PLUGIN_RESTART_STATE,
      retryTimer: undefined,
      generation: 1,
    };
    this.runtimes.set(item.plugin.id, created);
    return created;
  }

  private buildDesired(entries: readonly GatewayPluginDecision[]): DesiredState {
    const startable: DesiredStartable[] = [];
    const byId = new Map<string, DesiredStartable>();
    const rejectedIds = new Set<string>();

    for (const decision of entries) {
      if (decision.status === 'enabled') {
        const item: DesiredStartable = {
          configKey: pluginConfigKey(decision.entry),
          ...(decision.entry.path !== undefined ? { configPath: decision.entry.path } : {}),
          ...(decision.entry.id !== undefined ? { configId: decision.entry.id } : {}),
          plugin: decision.plugin,
          fingerprint: pluginFingerprint(decision.plugin),
        };
        startable.push(item);
        byId.set(decision.plugin.id, item);
      } else if (decision.status === 'rejected' && decision.pluginId) {
        rejectedIds.add(decision.pluginId);
      }
    }

    return { entries, startable, byId, rejectedIds };
  }

  private computePlan(desired: DesiredState): PluginReconcilePlan {
    const starting: string[] = [];
    const restarting: string[] = [];
    const stopping: string[] = [];
    const unchanged: string[] = [];
    const rejected: RejectedPluginNotice[] = [];

    for (const decision of desired.entries) {
      if (decision.status === 'rejected') {
        rejected.push({
          ...(decision.pluginId ? { id: decision.pluginId } : {}),
          ...(decision.entry.path !== undefined ? { path: decision.entry.path } : {}),
          ...(decision.entry.id !== undefined ? { configId: decision.entry.id } : {}),
          reason: decision.reason,
        });
      }
    }

    const knownIds = new Set<string>([
      ...this.active.keys(),
      ...this.plannedFingerprints.keys(),
      ...this.runtimes.keys(),
    ]);
    for (const id of knownIds) {
      if (!desired.byId.has(id)) {
        stopping.push(id);
      }
    }

    for (const item of desired.startable) {
      const id = item.plugin.id;
      const running = this.active.get(id);
      const prevFp = running?.fingerprint ?? this.plannedFingerprints.get(id);
      if (prevFp === undefined) {
        starting.push(id);
      } else if (prevFp !== item.fingerprint) {
        restarting.push(id);
      } else if (running && running.state === 'stopping') {
        restarting.push(id);
      } else if (running) {
        unchanged.push(id);
      } else if (this.terminal.has(id) || this.runtimes.has(id)) {
        starting.push(id);
      } else {
        unchanged.push(id);
      }
    }

    return { starting, restarting, stopping, rejected, unchanged };
  }

  private async drainReconcile(): Promise<void> {
    if (this.reconcileRunning) return;
    this.reconcileRunning = true;
    try {
      while (!this.stopped && this.pendingDesired !== undefined) {
        const next = this.pendingDesired;
        this.pendingDesired = undefined;
        await this.reconcileOnce(next);
      }
    } finally {
      this.reconcileRunning = false;
      const waiters = this.idleWaiters;
      this.idleWaiters = [];
      for (const resolve of waiters) resolve();
    }
  }

  private async reconcileOnce(desired: DesiredState): Promise<void> {
    const toStop: Array<{ entry: ActivePlugin; reason: string }> = [];
    for (const [id, entry] of this.active) {
      const target = desired.byId.get(id);
      if (!target) {
        const reason = desired.rejectedIds.has(id)
          ? 'rejected by reload'
          : 'removed or disabled by reload';
        toStop.push({ entry, reason });
      } else if (entry.fingerprint !== target.fingerprint || entry.state === 'stopping') {
        toStop.push({ entry, reason: 'reloaded' });
      }
    }

    if (toStop.length > 0) {
      await Promise.allSettled(
        toStop.map(({ entry, reason }) =>
          this.enqueuePluginOp(entry.id, () => this.stopActivePlugin(entry, reason))
        )
      );
    }

    if (this.stopped || this.pendingDesired !== undefined) return;

    for (const [id] of this.terminal) {
      if (!desired.byId.has(id)) {
        this.terminal.delete(id);
      }
    }

    const toStart = desired.startable.filter((item) => !this.active.has(item.plugin.id));
    if (toStart.length > 0) {
      await Promise.allSettled(
        toStart.map((item) =>
          this.enqueuePluginOp(item.plugin.id, async () => {
            if (this.stopped || this.pendingDesired !== undefined) return;
            if (this.active.has(item.plugin.id)) return;
            const runtime = this.ensureRuntime(item);
            this.startPlugin(item, runtime);
          })
        )
      );
    }

    if (this.stopped || this.pendingDesired !== undefined) return;
    const runningUnchanged = desired.startable.filter(
      (item) => this.active.get(item.plugin.id)?.state === 'running'
    );
    if (runningUnchanged.length > 0) {
      await Promise.allSettled(
        runningUnchanged.map((item) => this.settingsStore.syncEnvSecrets(item.plugin.id))
      );
    }
  }

  private cleanupActiveTimers(active: ActivePlugin): void {
    active.pingStop?.();
    active.pingStop = undefined;
    if (active.stableTimer !== undefined) {
      this.clock.clearTimeout(active.stableTimer);
      active.stableTimer = undefined;
    }
  }

  private async stopActivePlugin(entry: ActivePlugin, reason: string): Promise<void> {
    this.cleanupActiveTimers(entry);
    if (entry.state !== 'stopping') {
      entry.state = 'stopping';
      entry.updatedAt = this.clock.now();
      this.emitChange(this.snapshotForActive(entry));
    }
    this.viewManager.invalidatePlugin(entry.id, 'plugin_stopped');
    this.entryManager.clearPlugin(entry.id);
    try {
      await entry.proc.stop(reason);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.safeLog(`[plugin:${entry.id}] error while stopping: ${detail}`);
    }
    if (this.active.get(entry.id)?.proc === entry.proc) {
      this.active.delete(entry.id);
    }
  }

  private startPlugin(item: DesiredStartable, runtime: PluginRuntime): void {
    const { plugin, configPath, configId, fingerprint } = item;
    this.terminal.delete(plugin.id);

    let dataDir: string;
    let dataSocket: string;
    try {
      dataDir = ensurePluginFilesDir(this.dataBaseDir, plugin.id);
      this.kvStore.cleanupTempFiles(plugin.id);
      this.operationLedger.cleanupTempFiles(plugin.id);
      dataSocket = this.dataChannelServer.startPluginSocket(plugin.id);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      const reason = sanitizePluginReason(
        `plugin ${plugin.id} data directory error: ${detail}`,
        this.redact
      );
      const disabled = evaluateValidationFailure(runtime.restartState, reason);
      runtime.restartState = disabled.state;
      this.recordDisabledPlugin(runtime, disabled.reason, disabled.failureCount, this.clock.now());
      return;
    }

    this.settingsStore.registerManifest(plugin.id, plugin.manifest);
    this.instructionsStore.registerDefault(plugin.id, plugin.manifest.contributes?.defaultInstructions);
    const initialConfig = this.settingsStore.resolveInitialConfig(plugin.id).values;

    const launchOpts: LaunchGatewayPluginOptions = {
      gatewayVersion: this.gatewayVersion,
      registry: this.registry,
      config: initialConfig,
      dataDir,
      dataSocket,
      clock: this.clock,
      ...(this.options.timeouts ? { timeouts: this.options.timeouts } : {}),
      redact: this.redact,
      ...(this.options.env ? { env: this.options.env } : {}),
      ...(this.options.platform ? { platform: this.options.platform } : {}),
      ...(this.options.secretEnv ? { secretEnv: this.options.secretEnv } : {}),
      onLog: (message) => this.safeLog(message),
      onStderr: (entry: PluginLogLine) => {
        this.logStore.append(plugin.id, entry);
        this.options.onStderr?.(plugin.id, entry);
      },
    };

    const proc = this.launchFn(plugin, launchOpts);
    const active: ActivePlugin = {
      id: plugin.id,
      ...(configPath !== undefined ? { path: configPath } : {}),
      ...(configId !== undefined ? { configId } : {}),
      name: plugin.manifest.name,
      ...(plugin.manifest.description !== undefined
        ? { description: plugin.manifest.description }
        : {}),
      version: plugin.manifest.version,
      declaredCapabilities: declaredCapsOf(plugin),
      manifest: plugin.manifest,
      fingerprint,
      proc,
      generation: runtime.generation,
      state: 'starting',
      updatedAt: this.clock.now(),
    };
    this.active.set(plugin.id, active);
    proc.onClosed(() => {
      this.cleanupActiveTimers(active);
      this.settingsStore.clearDeliveredState(plugin.id);
      this.hostForwardManager.closePlugin(plugin.id);
      void this.dataChannelServer.closePlugin(plugin.id);
      if (proc.session) {
        this.eventBus.detachSession(proc.session);
        this.sessionActionsManager.detachSession(plugin.id, proc.session);
      }
      this.serviceEventManager.handleProviderUnavailable(plugin.id);
      this.viewManager.invalidatePlugin(plugin.id, 'plugin_stopped');
      this.entryManager.clearPlugin(plugin.id);
      this.workspaceService.clearPlugin(plugin.id);
    });
    this.emitChange(this.snapshotForActive(active));

    void proc.ready.then(
      (info) => this.handlePluginReady(active, runtime, info.grantedCapabilities),
      () => {
        // Handled uniformly in proc.exited so failures are logged and recorded once.
      }
    );

    void proc.exited.then((exitInfo) => this.handlePluginExit(active, exitInfo));
  }

  private handlePluginReady(
    active: ActivePlugin,
    runtime: PluginRuntime,
    grantedCapabilities: readonly string[]
  ): void {
    if (
      this.stopped ||
      this.active.get(active.id)?.proc !== active.proc ||
      active.state === 'stopping' ||
      runtime.generation !== active.generation
    ) {
      return;
    }

    const readyAt = this.clock.now();
    active.state = 'running';
    active.capabilities = grantedCapabilities;
    active.updatedAt = readyAt;
    runtime.restartState = markPluginReady(runtime.restartState, readyAt);

    this.safeLog(
      `[plugin:${active.id}] ready (v${active.version}, pid=${active.proc.pid ?? '?'})`
    );
    if (active.proc.session) {
      this.sessionActionsManager.attachSession(active.id, active.proc.session);
    }
    this.emitChange(this.snapshotForActive(active));
    void this.serviceEventManager.handleProviderAvailable(active.id);
    this.triggerManager.onPluginReady(active.id);
    if (active.manifest.contributes?.entries?.length) {
      this.emitEntriesChanged();
    }

    active.pingStop = createPingMonitor({
      clock: this.clock,
      policy: this.policy,
      isRunning: () =>
        !this.stopped &&
        this.active.get(active.id)?.proc === active.proc &&
        active.state === 'running',
      getSession: () => active.proc.session,
      onHang: (missedPings) => this.handlePluginHang(active, missedPings),
    });

    if (runtime.restartState.consecutiveFailures > 0) {
      active.stableTimer = unrefTimer(
        this.clock.setTimeout(() => {
          active.stableTimer = undefined;
          if (
            this.stopped ||
            this.active.get(active.id)?.proc !== active.proc ||
            active.state !== 'running'
          ) {
            return;
          }
          runtime.restartState = markPluginStable(runtime.restartState);
          active.updatedAt = this.clock.now();
          this.emitChange(this.snapshotForActive(active));
        }, this.policy.stableRunMs)
      );
    }
  }

  private handlePluginHang(active: ActivePlugin, missedPings: number): void {
    if (this.stopped || this.active.get(active.id)?.proc !== active.proc) return;
    if (active.state === 'stopping') return;
    this.cleanupActiveTimers(active);
    active.hungReason = `unresponsive (missed ${missedPings} consecutive protocol.ping checks)`;
    active.state = 'stopping';
    active.updatedAt = this.clock.now();
    this.emitChange(this.snapshotForActive(active));
    this.safeLog(`[plugin:${active.id}] ⚠️ ${active.hungReason}; stopping and restarting`);
    void this.enqueuePluginOp(active.id, async () => {
      if (this.active.get(active.id)?.proc !== active.proc) return;
      await this.stopActivePlugin(active, active.hungReason!);
    });
  }

  private handlePluginExit(active: ActivePlugin, exitInfo: PluginExitInfo): void {
    this.cleanupActiveTimers(active);
    const isCurrent = this.active.get(active.id)?.proc === active.proc;
    if (isCurrent) {
      this.active.delete(active.id);
    } else if (this.active.has(active.id)) {
      return;
    }

    const updatedAt = this.clock.now();
    const sourceFields = snapshotSourceFields(active);
    if (this.stopped) {
      const snap: GatewayPluginSnapshot = {
        id: active.id,
        ...sourceFields,
        name: active.name,
        ...(active.description !== undefined ? { description: active.description } : {}),
        version: active.version,
        state: 'stopped',
        declaredCapabilities: active.declaredCapabilities,
        failureCount: 0,
        updatedAt,
      };
      this.terminal.set(active.id, snap);
      this.emitChange(snap);
      return;
    }

    const runtime = this.runtimes.get(active.id);
    if (!runtime || runtime.generation !== active.generation) {
      if (exitInfo.stoppedByGateway) {
        this.emitChange({
          id: active.id,
          ...sourceFields,
          name: active.name,
          ...(active.description !== undefined ? { description: active.description } : {}),
          version: active.version,
          state: 'stopped',
          declaredCapabilities: active.declaredCapabilities,
          failureCount: 0,
          updatedAt,
        });
      }
      return;
    }

    const rawReason = active.hungReason ?? exitInfo.reason;
    const sanitizedReason = sanitizePluginReason(rawReason, this.redact);
    const decision = evaluatePluginExit(
      runtime.restartState,
      {
        exitInfo,
        hung: active.hungReason !== undefined,
        reason: sanitizedReason,
      },
      updatedAt,
      this.policy
    );

    runtime.restartState = decision.state;

    if (decision.action === 'none') {
      this.emitChange({
        id: active.id,
        ...sourceFields,
        name: active.name,
        ...(active.description !== undefined ? { description: active.description } : {}),
        version: active.version,
        state: 'stopped',
        declaredCapabilities: active.declaredCapabilities,
        failureCount: runtime.restartState.consecutiveFailures,
        updatedAt,
      });
      return;
    }

    if (decision.action === 'disable') {
      this.recordDisabledPlugin(runtime, decision.reason, decision.failureCount, updatedAt);
      return;
    }

    this.safeLog(
      `[plugin:${active.id}] ⚠️ ${sanitizedReason} (retry #${decision.state.consecutiveFailures} in ${decision.delayMs}ms)`
    );
    const snap: GatewayPluginSnapshot = {
      id: active.id,
      ...sourceFields,
      name: active.name,
      ...(active.description !== undefined ? { description: active.description } : {}),
      version: active.version,
      state: 'failed',
      reason: sanitizedReason,
      declaredCapabilities: active.declaredCapabilities,
      failureCount: decision.state.consecutiveFailures,
      nextRetryAt: decision.nextRetryAt,
      updatedAt,
    };
    this.terminal.set(active.id, snap);
    this.emitChange(snap);

    const expectedGen = runtime.generation;
    runtime.retryTimer = unrefTimer(
      this.clock.setTimeout(() => {
        this.onRetryTimerFired(active.id, expectedGen);
      }, decision.delayMs)
    );
  }

  private onRetryTimerFired(id: string, expectedGen: number): void {
    const runtime = this.runtimes.get(id);
    if (!runtime || runtime.generation !== expectedGen || this.stopped) return;
    runtime.retryTimer = undefined;
    void this.enqueuePluginOp(id, () => this.performScheduledRestart(id, expectedGen));
  }

  private async performScheduledRestart(id: string, expectedGen: number): Promise<void> {
    const runtime = this.runtimes.get(id);
    if (!runtime || runtime.generation !== expectedGen || this.stopped) return;
    if (this.active.has(id) || !this.lastConfig) return;

    const resolved = resolveTrustedGatewayPlugins(
      this.lastConfig,
      this.gatewayVersion,
      this.resolveOptions()
    );
    const decision = resolved.entries.find((e) => pluginConfigKey(e.entry) === runtime.configKey);
    if (!decision || decision.status === 'disabled') return;

    const now = this.clock.now();
    if (decision.status === 'rejected') {
      const reason = sanitizePluginReason(decision.reason, this.redact);
      const disabled = evaluateValidationFailure(runtime.restartState, reason);
      runtime.restartState = disabled.state;
      this.recordDisabledPlugin(runtime, disabled.reason, disabled.failureCount, now);
      return;
    }

    if (decision.plugin.id !== id) {
      const reason = sanitizePluginReason(
        `plugin identity mismatch on restart: expected ${id}, got ${decision.plugin.id}`,
        this.redact
      );
      const disabled = evaluateValidationFailure(runtime.restartState, reason);
      runtime.restartState = disabled.state;
      this.recordDisabledPlugin(runtime, disabled.reason, disabled.failureCount, now);
      return;
    }

    const item: DesiredStartable = {
      configKey: pluginConfigKey(decision.entry),
      ...(decision.entry.path !== undefined ? { configPath: decision.entry.path } : {}),
      ...(decision.entry.id !== undefined ? { configId: decision.entry.id } : {}),
      plugin: decision.plugin,
      fingerprint: pluginFingerprint(decision.plugin),
    };
    runtime.name = decision.plugin.manifest.name;
    runtime.description = decision.plugin.manifest.description;
    runtime.version = decision.plugin.manifest.version;
    runtime.declaredCapabilities = declaredCapsOf(decision.plugin);
    this.plannedFingerprints.set(id, item.fingerprint);
    this.serviceCatalog.updatePluginManifest(
      { id, manifest: decision.plugin.manifest },
      { state: 'starting' }
    );
    this.sessionActionsManager.updatePluginManifest({ id, manifest: decision.plugin.manifest });
    this.startPlugin(item, runtime);
  }

  private recordDisabledPlugin(
    runtime: PluginRuntime,
    reason: string,
    failureCount: number,
    updatedAt: number
  ): void {
    this.cancelRetryTimer(runtime);
    const snap: GatewayPluginSnapshot = {
      id: runtime.id,
      ...(runtime.configPath !== undefined ? { path: runtime.configPath } : {}),
      ...(runtime.configId !== undefined ? { configId: runtime.configId } : {}),
      name: runtime.name,
      ...(runtime.description !== undefined ? { description: runtime.description } : {}),
      version: runtime.version,
      state: 'disabled',
      reason,
      disabledReason: reason,
      declaredCapabilities: runtime.declaredCapabilities,
      failureCount,
      updatedAt,
    };
    this.terminal.set(runtime.id, snap);
    this.safeError(formatPluginDisabledAlert(runtime.id, failureCount, reason));
    this.emitChange(snap);
  }

  private snapshotForActive(active: ActivePlugin): GatewayPluginSnapshot {
    const failureCount = this.runtimes.get(active.id)?.restartState.consecutiveFailures ?? 0;
    return {
      id: active.id,
      ...(active.path !== undefined ? { path: active.path } : {}),
      ...(active.configId !== undefined ? { configId: active.configId } : {}),
      name: active.name,
      ...(active.description !== undefined ? { description: active.description } : {}),
      version: active.version,
      state: active.state,
      ...(active.proc.pid !== undefined ? { pid: active.proc.pid } : {}),
      ...(active.capabilities ? { capabilities: active.capabilities } : {}),
      declaredCapabilities: active.declaredCapabilities,
      ...(active.manifest.contributes?.views?.length
        ? { views: active.manifest.contributes.views }
        : {}),
      ...(active.manifest.contributes?.entries?.length
        ? { entries: active.manifest.contributes.entries }
        : {}),
      failureCount,
      updatedAt: active.updatedAt,
    };
  }

  private snapshotForEntry(decision: GatewayPluginDecision): GatewayPluginSnapshot {
    const sourceFields = {
      ...(decision.entry.path !== undefined ? { path: decision.entry.path } : {}),
      ...(decision.entry.id !== undefined ? { configId: decision.entry.id } : {}),
    };
    if (decision.status === 'disabled') {
      return {
        ...sourceFields,
        state: 'disabled',
        failureCount: 0,
        updatedAt: this.lastUpdatedAt,
      };
    }
    if (decision.status === 'rejected') {
      return {
        ...(decision.pluginId ? { id: decision.pluginId } : {}),
        ...sourceFields,
        state: 'rejected',
        reason: decision.reason,
        failureCount: 0,
        updatedAt: this.lastUpdatedAt,
      };
    }

    const id = decision.plugin.id;
    const active = this.active.get(id);
    if (active) return this.snapshotForActive(active);
    const term = this.terminal.get(id);
    if (term) return term;
    const failureCount = this.runtimes.get(id)?.restartState.consecutiveFailures ?? 0;
    return {
      id,
      ...sourceFields,
      name: decision.plugin.manifest.name,
      ...(decision.plugin.manifest.description !== undefined
        ? { description: decision.plugin.manifest.description }
        : {}),
      version: decision.plugin.manifest.version,
      state: this.stopped ? 'stopped' : 'starting',
      declaredCapabilities: declaredCapsOf(decision.plugin),
      ...(decision.plugin.manifest.contributes?.views?.length
        ? { views: decision.plugin.manifest.contributes.views }
        : {}),
      ...(decision.plugin.manifest.contributes?.entries?.length
        ? { entries: decision.plugin.manifest.contributes.entries }
        : {}),
      failureCount,
      updatedAt: this.lastUpdatedAt,
    };
  }

  private syncServiceCatalog(desired: DesiredState): void {
    const loaded = desired.startable.map((item) => ({
      id: item.plugin.id,
      manifest: item.plugin.manifest,
    }));
    this.sessionActionsManager.configure(loaded);
    this.serviceCatalog.syncEnabledPlugins(loaded, (pluginId): PluginServiceRuntimeStatus => {
      const active = this.active.get(pluginId);
      if (active) {
        const target = desired.byId.get(pluginId);
        if (target && active.fingerprint === target.fingerprint) {
          return { state: active.state };
        }
        return { state: 'starting' };
      }
      const term = this.terminal.get(pluginId);
      if (term && term.state !== 'rejected') {
        const reason = term.disabledReason ?? term.reason;
        return reason !== undefined ? { state: term.state, reason } : { state: term.state };
      }
      return { state: this.stopped ? 'stopped' : 'starting' };
    });
    this.serviceEventManager.handleCatalogSync();
    for (const diag of this.serviceCatalog.allDiagnostics()) {
      if (diag.kind === 'duplicate_service') {
        this.safeLog(`[plugin:${diag.pluginId}] ${diag.message}`);
      }
    }
  }

  private emitChange(changed: GatewayPluginSnapshot): void {
    if (changed.id && changed.state !== 'rejected') {
      const reason = changed.disabledReason ?? changed.reason;
      this.serviceCatalog.updatePluginState(
        changed.id,
        reason !== undefined ? { state: changed.state, reason } : { state: changed.state }
      );
      if (changed.state !== 'running') {
        this.serviceEventManager.handleProviderUnavailable(changed.id);
      }
    }
    if (this.listeners.size === 0) return;
    const snapshot = this.list();
    for (const listener of [...this.listeners]) {
      try {
        listener(snapshot, changed);
      } catch {
        // Subscriber errors must never disrupt plugin supervision.
      }
    }
  }

  private safeLog(message: string): void {
    try {
      this.onLog(message);
    } catch {
      // Log callback errors must never crash the supervisor.
    }
  }

  private async deliverSettingsChanged(
    pluginId: string,
    params: { readonly revision: number; readonly values: Record<string, unknown> },
    timeoutMs: number
  ): Promise<SettingsChangedDeliveryResult> {
    const session = this.getReadySession(pluginId);
    if (!session) {
      return { outcome: 'not_running' };
    }
    try {
      await session.request(SETTINGS_METHODS.changed, params, { timeoutMs });
      return { outcome: 'applied' };
    } catch (err) {
      if (err instanceof PluginRpcError) {
        if (err.code === PROTOCOL_ERROR_CODES.INVALID_PARAMS) {
          return { outcome: 'rejected', errorMessage: err.message };
        }
        if (err.code === PROTOCOL_ERROR_CODES.METHOD_NOT_FOUND) {
          return { outcome: 'unsupported' };
        }
        if (err.code === PROTOCOL_ERROR_CODES.REQUEST_TIMEOUT) {
          return { outcome: 'timeout' };
        }
        if (
          err.code === PROTOCOL_ERROR_CODES.CONNECTION_CLOSED ||
          err.code === PROTOCOL_ERROR_CODES.NOT_INITIALIZED
        ) {
          return { outcome: 'disconnected' };
        }
        return { outcome: 'error', errorMessage: err.message };
      }
      return {
        outcome: 'error',
        errorMessage: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private getReadySession(pluginId: string): PluginSession | undefined {
    const active = this.active.get(pluginId);
    const session = active?.proc.session;
    if (!active || active.state !== 'running' || !session || !session.ready || session.closed) {
      return undefined;
    }
    return session;
  }

  private safeError(message: string): void {
    try {
      this.onError(message);
    } catch {
      // Error log callback errors must never crash the supervisor.
    }
  }
}
