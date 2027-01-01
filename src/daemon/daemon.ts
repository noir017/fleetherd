import os from 'node:os';
import path from 'node:path';
import type { AgentDef, Config, HostDef } from '../config/schema.js';
import { accessUnrestricted, agentDisplayName, findAgent } from '../config/schema.js';
import { configDir, readConfig, readRawConfigIfExists, UNRESTRICTED_WARNING, type ReadConfig } from '../config/load.js';
import { applyConfig, changedLevels, describeReload, diffConfig } from './config-reload.js';
import type { HistoryKind, HistoryStore } from '../history/store.js';
import {
  agentCommandSpecs,
  agentForCommand,
  DAEMON_COMMANDS,
  genericCommandSpecs,
  routeCommandSpecs,
  routeCommandAgent,
  type CommandSurface,
} from '../core/command-translate.js';
import { parsePickButtonId } from '../core/button-id.js';
import { offlinePlaces } from '../core/agent-menu.js';
import { localeOf } from '../core/i18n/index.js';
import { tWorkflows } from '../core/i18n/workflows.js';
import { canReach } from '../remote/reachable.js';
import { HostAvailability } from './host-availability.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import { OutboundPacer } from '../core/outbound-pacer.js';
import { splitIntoChunks } from '../core/stream-buffer.js';
import { formatEmptyCatalog, formatSkillCatalog } from '../core/skills-catalog.js';
import { expandRemoteHome, remoteAgentEnv, remoteAgentHome, resolveConversationCwd } from './agent-common.js';
import { gatewayNamespace, remoteHosts } from './remote-hosts.js';
import { isMcpCli } from '../remote/host.js';
import { HANDOVER_WAIT_MS, writeHandover, type CarriedConversation, type CarriedRun, type HandedOverConversation } from './handover.js';
import { knownHostsFileOf } from './ssh-identity.js';
import { hostsWithConfiguredAgents, refreshPods } from './pods.js';
import { peerName, readKnownHosts, syncPeers } from './pod-peers.js';
import { gatewayKeyLine } from './pod-admin.js';
import { readPods } from '../config/pods.js';
import { secrets } from '../config/redact.js';
import {
  scanRemoteSkillDirs,
  scanSkillDirs,
  skillDirsFor,
} from './skills-scan.js';
import { HARNESS_PROFILES } from './harness/index.js';
import { agentHome } from './harness/profile.js';
import { withOutboundPacing } from './paced-adapter.js';
import type {
  AgentCommand,
  ButtonInteraction,
  CommandInteraction,
  ConversationId,
  InboundMessage,
  TurnUsage,
  SlashCommandSpec,
  TopicKillResult,
} from '../types.js';
import {
  addressOf,
  formatAddress,
  parseTarget,
  type ConversationAddress,
  type ConversationRef,
} from '../core/conversation.js';
import type { AgentFactory } from './agent.js';
import type { WordsOf } from './turn-senders.js';
import { ConversationRegistry } from './conversation.js';
import type { ConversationStore } from './conversation-store.js';
import { CompactionPoints } from './compaction-points.js';
import type { WorkdirUsageStore } from './workdir-usage.js';
import { IpcServer } from '../ipc/server.js';
import { startSkillSweep } from './skill-lifecycle.js';
import { selfInvocation } from './reverse-cli-shim.js';
import type { SkillRecord } from './skills-store.js';
import { DEFAULT_ASK_TIMEOUT_MS, type IpcAction } from '../ipc/protocol.js';
import { VoiceIntake } from './voice.js';
import { IterateService, type IterateMachine } from './iterate-service.js';
import type { IterateStore } from './iterate-store.js';
import { combineBackgroundTasks, ScheduleService } from './schedule-service.js';
import { attachWorkbench } from './workbench-wiring.js';
import { SkillsRepo, prepareSkillsRepo, skillsRemoteOf } from './skills-repo.js';
import { SkillLibrary } from './skill-library.js';
import { CrossSessionGuard } from './cross-session.js';
import { Delegation, type CarriedDelegation, type ExternalOwner } from './delegation.js';
import { commandSurface } from './delegation-surface.js';
import { ExternalCalls } from './external-calls.js';
import { ExternalMcp } from './external-mcp.js';
import { ExternalTopics } from './external-topics.js';
import { GatewayPluginSupervisor, mergePluginCheckPlatforms } from './plugins/supervisor.js';
import { PluginTopicManager, createSuperAgentWorkSessionAuthorizer } from './plugins/topics.js';
import { HumanPresenceTracker, isAuthorizedHumanActivity, isHumanActivitySource } from './human-presence.js';
import { PermissionHub } from './permission-hub.js';
import { controlStatusOf } from '../core/managed-topic-control.js';
import { PluginCardManager } from './plugins/cards.js';
import { PluginScopeGrantManager } from './plugins/scope-grants.js';
import type { TurnEnd } from './turn-runner.js';
import { packageVersion } from '../remote/binaries.js';
import { encode } from '@toon-format/toon';
import type { ScheduleStore } from './schedule-store.js';
import { countOf, DRAIN_LIMIT_MS, describeInProgress, nothingInProgress, whenIdle, type InProgress } from './restart-drain.js';
import { envOf } from '../legacy-name.js';
import type { CallOffReason } from './conversation-context.js';
import { RELOAD_POD_TIMEOUT_MS, type AskOutcome, type DaemonContext } from './daemon-context.js';
import { localWorkspace, remoteWorkspace } from './workspace.js';
import {
  agentCommandToSpec,
  buildAskButtons,
  composeElicitPrompt,
  composePermissionPrompt,
  DaemonMenus,
  parseAskButtonId,
} from './daemon-menus.js';
import {
  COORDINATION_WRITE_ACTIONS,
  DaemonReverse,
  type GatewayQuery,
  type SessionsQuery,
} from './daemon-reverse.js';

export {
  agentCommandToSpec,
  buildAskButtons,
  composeElicitPrompt,
  composePermissionPrompt,
  COORDINATION_WRITE_ACTIONS,
  parseAskButtonId,
  parsePickButtonId,
  type AskOutcome,
};

// Slash-as-message platforms (Telegram) fire both message and command events with the same
// messageId; dedup within this window so one `/cmd` routes once.
const DEDUP_TTL_MS = 15_000;
const STARTUP_POD_TIMEOUT_MS = 60_000;
/** How long a restart waits for the turns it hands over to put their output so far on screen. */
const HANDOVER_FLUSH_MS = 3_000;
/** How long a command whose question was ended at the stop has to say so and exit. */
const COMMANDS_OVER_MS = 2_000;

export function buildRegisteredSpecs(cfg: Pick<Config, 'agents' | 'routing'>, surface?: CommandSurface): SlashCommandSpec[] {
  const specs = [...DAEMON_COMMANDS, ...genericCommandSpecs(surface), ...agentCommandSpecs(cfg), ...routeCommandSpecs(cfg)];
  // Dedup defensively: Telegram rejects the whole setMyCommands batch on a duplicate name.
  const seen = new Set<string>();
  return specs.filter((s) => (seen.has(s.name) ? false : (seen.add(s.name), true)));
}

/** The reply a conversation's last turn ended on, from the library; undefined when there is none, or none since then, or that turn was started by something else. */
function lastReplyIn(history: HistoryStore, key: string, since: number, kind?: HistoryKind): string | undefined {
  try {
    if (!history.sessionOf(key)) return undefined;
    const last = history.read(key, { turn: 'last', role: 'agent' }).messages.at(-1);
    return last && Date.parse(last.at) >= since && (kind === undefined || last.kind === kind) ? last.text : undefined;
  } catch (e) {
    console.warn(`[schedule] could not read the reply of ${key}:`, e instanceof Error ? e.message : e);
    return undefined;
  }
}

/** A machine an iteration works on, `local` for the gateway's own. */
function iterateMachine(host: string): IterateMachine | undefined {
  if (host === 'local') return { ws: (root) => localWorkspace(root), home: () => Promise.resolve(os.homedir()) };
  const remote = remoteHosts.get(host);
  return remote && { ws: (root) => remoteWorkspace(remote, root), home: async () => (await remote.ready()).home, remote };
}

/** Main daemon: wires platform, session registry, menus, reverse dispatch, and IPC server together. */
export class Daemon {
  private registry: ConversationRegistry;
  private ipc: IpcServer<ConversationAddress>;
  private readonly menus: DaemonMenus;
  private readonly reverse: DaemonReverse;
  private readonly availability = new HostAvailability({
    probe: (ssh) => canReach(ssh),
    isUp: (id) => remoteHosts.get(id)?.isUp ?? false,
    onChange: () => this.pushOfflineMachines(),
  });
  private offlineNames: ReadonlySet<string> = new Set();
  private skipRuntimeRegisterLogged = new Set<string>();
  private recentRouted = new Map<string, number>();
  private stopping = false;
  private skillSweepStop: (() => void) | undefined;
  private readonly skillsRepo = new SkillsRepo({ dir: configDir(), remote: () => skillsRemoteOf(this.config) });
  private skillsSyncStop: (() => void) | undefined;
  private readonly skillLibrary = new SkillLibrary();
  private signalCleanup: (() => void) | null = null;
  private drainCancel: (() => void) | null = null;
  /**
   * Set by SIGTERM or SIGINT — an update, a restart, `update --force`: stop() hands the agents on
   * hosts that are between turns over to the next process (handover.ts) instead of stopping them.
   * "Stop now" cuts off the turns in progress; it has no reason to cost the idle ones their process.
   */
  private handOverOnStop = false;
  /** What the previous process handed over, for run() to take back (expectHandover). */
  private handedOver: readonly HandedOverConversation[] = [];
  /** What it was sent that no agent had yet, for run() to deliver (expectHandover). */
  private inbox: readonly CarriedConversation[] = [];
  /** What the parents were still owed about their sub-agents, for run() to restore (expectHandover). */
  private carriedDelegation: CarriedDelegation | undefined;
  /** The bash runs it left going on their hosts, for run() to take back (expectHandover). */
  private carriedRuns: readonly CarriedRun[] = [];
  private readonly clock: { now(): number; schedule(fn: () => void, ms: number): () => void };
  private readonly platforms: Map<string, PlatformAdapter>;
  private readonly pacer: OutboundPacer;
  private readonly voice: VoiceIntake;
  private readonly schedules?: ScheduleService;
  private readonly humanPresence: HumanPresenceTracker;
  private readonly permissionHub: PermissionHub;
  private readonly iterates?: IterateService;
  private readonly socketPath: string;
  private podsRead: Promise<unknown> = Promise.resolve();
  private readonly podReads = new Map<string, { at: Date; note?: string }>();
  private readonly delegation: Delegation;
  private readonly crossSessionGuard: CrossSessionGuard;
  private readonly externalTopics = new ExternalTopics(path.join(configDir(), 'external-topics.json'));
  private readonly externalCalls: ExternalCalls;
  private readonly externalMcp: ExternalMcp;
  private readonly plugins: GatewayPluginSupervisor;
  private renderTool: (action: IpcAction, data: unknown) => string = (_action, data) => encode(data);

  constructor(
    private readonly config: Config,
    platforms: Map<string, PlatformAdapter>,
    agents: AgentFactory,
    socketPath: string,
    private readonly store?: ConversationStore,
    workdirUsage?: WorkdirUsageStore,
    schedules?: { store: ScheduleStore; runsDir: string },
    private readonly history?: HistoryStore,
    iterateStore?: IterateStore
  ) {
    const clock = {
      now: () => Date.now(),
      schedule: (fn: () => void, ms: number) => {
        const t = setTimeout(fn, ms);
        return () => clearTimeout(t);
      },
    };
    this.clock = clock;
    this.pacer = new OutboundPacer(config.outbound, clock);
    this.platforms = new Map(
      [...platforms].map(([id, adapter]) => [id, withOutboundPacing(adapter, this.pacer)])
    );

    this.voice = new VoiceIntake(config, {
      platforms: this.platforms,
      deliver: (msg) => this.registry.route(msg, { transcript: true }),
      clock,
    });

    this.registry = new ConversationRegistry(
      config,
      this.platforms,
      agents,
      clock,
      this.buildRegistryHooks(),
      store,
      workdirUsage,
      undefined,
      history,
      new CompactionPoints(path.join(configDir(), 'compaction-points.json'))
    );
    this.delegation = this.buildDelegation(config, clock);
    this.crossSessionGuard = new CrossSessionGuard({ now: () => clock.now() });
    this.humanPresence = new HumanPresenceTracker({ clock });
    this.permissionHub = new PermissionHub({
      presence: this.humanPresence,
      clock,
      isPluginReady: (pluginId) => this.plugins?.list().some((p) => (p.id === pluginId || p.configId === pluginId) && p.state === 'running') ?? false,
      isPrivateAgent: (agentId) => findAgent(this.config, agentId)?.private === true,
      controlStatusOfTopic: (topicId) => {
        const managed = store?.managedOf(topicId);
        return managed ? controlStatusOf(managed.control) : undefined;
      },
    });
    ({ calls: this.externalCalls, mcp: this.externalMcp } = this.buildExternal(clock));
    this.plugins = this.buildPlugins(store);
    if (schedules) {
      this.schedules = new ScheduleService(
        config,
        this.platforms,
        this.registry,
        clock,
        schedules.store,
        schedules.runsDir,
        (platform, address) => this.externalTopics.get(platform, address) !== undefined,
        (key, since) => (history ? lastReplyIn(history, key, since, 'schedule') : this.registry.replyOf(key)?.text),
        {
          carryOn: (key) => this.delegation.carryOn(key),
          ranOut: (key) => this.delegation.backgroundSettled(key),
        },
        (platform, address) => this.iterates?.at(platform, address),
        () => this.iterates,
        (info) => this.plugins?.triggers().publishScheduleFailed(info)
      );
    }
    if (iterateStore) this.iterates = this.buildIterates(iterateStore, clock);

    const ctx = this.buildContext();
    this.menus = new DaemonMenus(ctx);
    this.reverse = new DaemonReverse(ctx);

    this.socketPath = socketPath;
    remoteHosts.configure(config, socketPath);
    this.watchHosts();
    const instances = new Set(Object.keys(config.platforms));
    this.ipc = new IpcServer<ConversationAddress>(socketPath, {
      resolveAddress: (token, rawOverride) => {
        // Parse `--channel` here (not in `ipc/`) so `ipc/` stays free of `core/` imports.
        const override = rawOverride == null ? undefined : parseTarget(rawOverride, instances);
        this.reverse.setResolved(this.registry.conversationForToken(token), override?.platform);
        return this.registry.resolveAddress(token, override?.address);
      },
      handle: (action, address, signal) => this.reverse.handleReverse(action, address, signal),
    }, secrets.redact);
  }

  private buildPlugins(store: ConversationStore | undefined): GatewayPluginSupervisor {
    const clock = this.clock;
    const isUserAllowed = (platform: string, userId: string): boolean => {
      const allow = this.config.access.allowFrom;
      return allow.length === 0 || allow.includes(`${platform}:${userId}`);
    };
    const defaultPlatform = () => this.defaultThreadPlatform();
    return new GatewayPluginSupervisor({
      gatewayVersion: packageVersion(),
      configDir: configDir(),
      getRemoteHost: (id) => remoteHosts.get(id),
      cli: {
        onActiveChanged: (names) => {
          remoteHosts.syncPluginCli(names, (hostId, skipped) => {
            this.plugins?.recordRemoteCliSkips(hostId, skipped);
          });
        },
      },
      onTreeRemoved: (ws, root) => this.registry.workTreeRemoved(ws, root),
      agentHealthDeps: {
        getQuota: () => this.registry.quotaReadout(),
        isHostOffline: (hostId) => this.availability.offline().has(hostId),
        isCoolingDown: (agentId) => this.registry.coolingDown(agentId),
        getCooldownUntil: (agentId) => this.registry.cooldownUntil(agentId),
      },
      createScopeGrants: ({ workspace, eventBus, consumeViewApprovalToken, consumeSessionCallToken }) =>
        new PluginScopeGrantManager({
          workspace,
          eventBus,
          platforms: this.platforms,
          ...(store ? { store } : {}),
          clock,
          isUserAllowed,
          defaultPlatform,
          consumeViewApprovalToken,
          consumeSessionCallToken,
          sessionGrants: {
            where: (key) => {
              const lane = this.registry.laneFor(key);
              return lane && { platform: lane.platformId, address: lane.address };
            },
            startsAtOnce: (key, agents) => this.delegation.grantStartsAtOnce(key, agents),
            confirmed: (key, agents) => this.delegation.grantConfirmed(key, agents),
          },
        }),
      ...(store
        ? {
            getTopicBinding: (conversationId) => {
              const managed = store.managedOf(conversationId);
              return managed ? { pluginId: managed.pluginId, tools: managed.tools ?? [] } : undefined;
            },
            createTopics: ({ eventBus, isPluginReady, scopeGrants, validateTools, consumeSessionCallToken }) => {
              const isPrivateAgent = (agentId: string): boolean => findAgent(this.config, agentId)?.private === true;
              const authorizer = createSuperAgentWorkSessionAuthorizer({ isPluginReady, isPrivateAgent, fallback: scopeGrants.createWorkSessionAuthorizer() });
              return new PluginTopicManager({
                store,
                eventBus,
                isPluginReady,
                validateTools,
                consumeSessionCallToken,
                humanPresence: this.humanPresence,
                permissionHub: this.permissionHub,
                askedByPerson: (key) => this.registry.askedByPerson(key),
                platforms: this.platforms,
                clock,
                isPrivateAgent,
                authorizer,
                onGrantRevoked: (listener) =>
                  scopeGrants.grantStore().onRevoke((grant) => listener(grant.grantId)),
                isUserAllowed,
                defaultPlatform,
                conversationKeyForMessage: (msg) => this.registry.conversationKeyForMessage(msg),
                openManagedTopic: (opts) => this.registry.openManagedTopic(opts),
                sendManagedMessage: (opts) => this.registry.sendManagedMessage(opts),
                closeManagedSession: (key) => this.registry.closeManagedSession(key),
                awaitingMessages: (key) => this.registry.awaitingMessages(key),
                isPrompted: (key) => this.registry.isPrompted(key),
                defectOf: (key) => this.registry.managedDefect(key),
                mendManagedTopic: (opts) => this.registry.mendManagedTopic(opts),
                stopManagedTopic: (key, opts) => this.registry.stopManagedTopic(key, opts),
                hasActiveWork: (key) => this.registry.hasManagedActiveWork(key),
                replaceManagedSession: (opts) => this.registry.replaceManagedSession(opts),
                controlStateFile: path.join(configDir(), 'plugin-topics-control.json'),
                isBusy: (key) => this.registry.isBusy(key),
                backgroundTasks: (key) => combineBackgroundTasks(this.registry.backgroundLeft(key), this.schedules?.wakingRunsIn(key) ?? 0),
                isWaitingForHuman: (key) => this.menus.hasPendingWork(key),
                isTopicFailed: (key) => {
                  try {
                    return this.history?.turnRecord(key, 'last')?.outcome === 'failed';
                  } catch {
                    return false;
                  }
                },
                readTurnFromHistory: (key, turnSeq) => this.history?.turnReply(key, turnSeq ?? 'last'),
                createOrdinaryTopic: (opts) => this.registry.createOrdinaryTopic(opts),
                resolveTopicTarget: (ref) => this.registry.resolveTopicTarget(ref),
                readTopicHistory: (key, opts) => {
                  try {
                    return this.history?.read(key, {
                      ...(opts.since !== undefined ? { since: opts.since } : {}),
                      limit: opts.limit,
                    });
                  } catch {
                    return undefined;
                  }
                },
                deliverToTopic: (opts) => this.registry.deliverToTopic(opts),
                isExternalTopic: (platform, address) => this.externalTopics.get(platform, address) !== undefined,
                isIterationTopic: (platform, address) => this.iterates?.at(platform, address) !== undefined,
                checkCrossSession: (sourceKey, targetKey) => this.crossSessionGuard.check(sourceKey, targetKey),
                recordCrossSession: (sourceKey, targetKey) => this.crossSessionGuard.record(sourceKey, targetKey),
              });
            },
            createCards: ({ eventBus, isPluginEnabled, isPluginReady, pluginDisplayName, hasCalledPlugin, declaresView }) =>
              new PluginCardManager({
                stateFile: path.join(configDir(), 'plugin-cards.json'),
                store,
                platforms: this.platforms,
                eventBus,
                isPluginEnabled,
                isPluginReady,
                pluginDisplayName,
                hasCalledPlugin,
                declaresView,
                clock,
                isUserAllowed,
                onLog: (line) => console.log(line),
              }),
          }
        : {}),
    });
  }

  private defaultThreadPlatform(): { platform: string; channel: string; thread?: string } | undefined {
    for (const [id, adapter] of this.platforms) {
      if (adapter.capabilities.thread) {
        const def = adapter.topics?.defaultAddress?.();
        return {
          platform: id,
          channel: def?.channel ?? 'main',
          ...(def?.thread ? { thread: def.thread } : {}),
        };
      }
    }
    return undefined;
  }

  private async handlePermissionRequest(
    id: ConversationId,
    platform: PlatformAdapter,
    address: ConversationAddress,
    request: Parameters<DaemonMenus['onPermissionRequest']>[3],
    withdrawn?: AbortSignal
  ) {
    const topics = this.plugins.topics();
    const rec = this.store?.recordOf(id);
    let settleExternal: ((optionId: string, note: string) => boolean) | undefined;
    const requestId = this.permissionHub.register({
      topicId: id,
      agentId: rec?.agent ?? 'unknown',
      request,
      timeoutMs: DEFAULT_ASK_TIMEOUT_MS,
      isWorkSession: rec?.managed?.role === 'work',
      ...(rec?.managed?.pluginId ? { ownerPluginId: rec.managed.pluginId } : {}),
      ...(withdrawn ? { withdrawn } : {}),
      settleExternal: (optionId, note) => settleExternal?.(optionId, note) ?? false,
    });
    const notifiedId = topics?.onPermissionWaiting(id, request, DEFAULT_ASK_TIMEOUT_MS, requestId);
    try {
      const answer = await this.menus.onPermissionRequest(id, platform, address, request, withdrawn, (settle) => {
        settleExternal = settle;
      });
      this.permissionHub.markSettled(requestId);
      if (notifiedId) topics?.onPermissionResolved(id, notifiedId, request, answer);
      return answer;
    } catch (err) {
      this.permissionHub.markSettled(requestId);
      if (notifiedId) {
        topics?.onPermissionResolved(id, notifiedId, request, {
          kind: 'unavailable',
          why: err instanceof Error ? err.message : String(err),
        });
      }
      throw err;
    }
  }

  private buildRegistryHooks() {
    return {
      onAvailableCommands: (_id: ConversationId, agentId: string, cmds: AgentCommand[]) =>
        this.onAgentCommands(agentId, cmds),
      onPickerRequest: (id: ConversationId, agentId: string, msg: InboundMessage) =>
        this.menus.onPickerRequest(id, agentId, msg),
      onSkillsRequest: (id: ConversationId, agentId: string, msg: InboundMessage) =>
        this.onSkillsRequest(id, agentId, msg),
      onElicitRequest: (
        id: ConversationId,
        platform: PlatformAdapter,
        address: ConversationAddress,
        request: Parameters<DaemonMenus['onElicitRequest']>[3],
        withdrawn?: AbortSignal
      ) => this.menus.onElicitRequest(id, platform, address, request, withdrawn),
      onPermissionRequest: async (
        id: ConversationId,
        platform: PlatformAdapter,
        address: ConversationAddress,
        request: Parameters<DaemonMenus['onPermissionRequest']>[3],
        withdrawn?: AbortSignal
      ) => this.handlePermissionRequest(id, platform, address, request, withdrawn),
      // Idle reclaim guard: a pending `ask` holds work outside any turn while a CLI process sits blocked on a button.
      hasPendingWork: (id: ConversationId) => this.menus.hasPendingWork(id),
      answerPendingAsk: (id: ConversationId, text: string, asMessage?: () => void) =>
        this.menus.answerPendingAskWithText(id, text, asMessage),
      cancelPendingAsks: (id: ConversationId, reason: CallOffReason) => this.menus.cancelPendingAsks(id, reason),
      supersedeProposals: (id: ConversationId) => {
        this.delegation.personSpoke(id);
        this.crossSessionGuard.resetFor(id);
      },
      retireWorkdirMenus: (id: ConversationId) => this.menus.retireWorkdirMenusFor(id, 'session-started'),
      onDelegationSettingChanged: () => {
        this.delegation.forgetConfirmations();
        this.crossSessionGuard.forgetConfirmations();
      },
      onModelMenuRequest: (
        id: ConversationId,
        agentId: string,
        msg: InboundMessage,
        selector: Parameters<DaemonMenus['onModelMenuRequest']>[3]
      ) => this.menus.onModelMenuRequest(id, agentId, msg, selector),
      onEffortMenuRequest: (
        id: ConversationId,
        agentId: string,
        msg: InboundMessage,
        selector: Parameters<DaemonMenus['onEffortMenuRequest']>[3]
      ) => this.menus.onEffortMenuRequest(id, agentId, msg, selector),
      onModelSet: (id: ConversationId) => this.schedules?.notePersonModel(id),
      onConversationEnded: (id: ConversationId) => this.plugins.notifyConversationEnded(id, 'ended'),
      onSettingMenuRequest: (
        id: ConversationId,
        msg: InboundMessage,
        menu: Parameters<DaemonMenus['onSettingMenuRequest']>[2]
      ) => this.menus.onSettingMenuRequest(id, msg, menu),
      onReloadRequest: async () => (await this.reloadAll()).summary,
      onScheduleSetting: (id: ConversationId, msg: InboundMessage, args: string[], canMenu: boolean) =>
        this.menus.onScheduleSetting(id, msg, args, canMenu),
      scheduleSummary: () =>
        this.schedules ? `⏰ \`/setting schedule\` — ${this.schedules.tasks().length} scheduled task(s)` : undefined,
      onWorkdirMenuRequest: (
        id: ConversationId,
        agentId: string,
        conv: ConversationRef,
        menu: Parameters<DaemonMenus['onWorkdirMenuRequest']>[3]
      ) => this.menus.onWorkdirMenuRequest(id, agentId, conv, menu),
      onAgentMenuRequest: (
        id: ConversationId,
        msg: InboundMessage,
        menu: Parameters<DaemonMenus['onAgentMenuRequest']>[2]
      ) => this.menus.onAgentMenuRequest(id, msg.conversation, menu),
      onRewindMenuRequest: (id: ConversationId, conv: ConversationRef, turns: Parameters<DaemonMenus['onRewindMenuRequest']>[2]) =>
        this.menus.onRewindMenuRequest(id, conv, turns),
      offlinePlaces: () => this.offlineNames,
      takeVoice: (id: ConversationId, msg: InboundMessage) => this.voice.take(id, msg),
      supersedeVoice: (id: ConversationId) => this.voice.supersede(id),
      cancelPendingVoice: (id: ConversationId, reason: string) => this.voice.cancel(id, reason),
      onNeedsPerson: (id: ConversationId) => {
        this.delegation.childChanged(id);
        this.iterates?.changed(id);
      },
      onTurnStopped: (id: ConversationId) => {
        this.delegation.childStopped(id);
        this.iterates?.changed(id, 'stopped');
      },
      onBackgroundSettled: (id: ConversationId) => {
        this.delegation.backgroundSettled(id);
        this.iterates?.changed(id);
      },
      onFollowUpEnd: (id: ConversationId, end: { text: string; turn?: number }) => {
        if (!this.delegation.hasParent(id)) return;
        this.registry.recordBackgroundReply(id, end);
        this.delegation.followUpEnded(id);
      },
      onContextCleared: (id: ConversationId) => this.iterates?.contextCleared(id) ?? false,
      introduce: (id: ConversationId, says: string, of: WordsOf) => this.iterates?.introduce(id, says, of),
      onPersonWords: (
        id: ConversationId,
        words: Parameters<Delegation['personWrote']>[1]
      ) => {
        // An iteration's main agent hears of it in its next round, not on a sub-agent card.
        if (!this.iterates?.personWrote(id, words)) this.delegation.personWrote(id, words);
      },
      onReconnect: (id: ConversationId) => {
        if (this.iterates?.roleOf(id) === undefined) this.delegation.carryOn(id, 'reconnected to its turn');
      },
      onTurnUsage: (id: ConversationId, used: TurnUsage) => {
        this.iterates?.used(id, used);
        this.plugins.topics()?.onTurnUsage(id, used);
      },
      onTurnStarted: (id: ConversationId) => this.plugins.topics()?.onTurnStarted(id),
      onTurnEnded: (id: ConversationId, end: TurnEnd) => this.plugins.topics()?.onTurnEnded(id, end),
      onAnsweredApart: (id: ConversationId, messageIds: readonly string[]) => this.plugins.topics()?.onAnsweredApart(id, messageIds),
      stopSubAgents: (id: ConversationId) => this.delegation.stopOpened(id),
      hasActiveSubAgents: (id: ConversationId) => this.delegation.hasActiveSubAgents(id),
      onCooldownOver: (agentId: string) => this.delegation.cooldownOver(agentId),
      onCooldownChange: (agentId: string) => this.plugins.agentHealth().notifyCooldownChanged(agentId),
      onTurnOutput: (id: ConversationId) => this.iterates?.output(id),
      keepsName: (id: ConversationId) => this.iterates?.roleOf(id) !== undefined,
      overIn: (id: ConversationId) => this.iterates?.overIn(id) ?? this.plugins.topics()?.overIn(id),
      refusesAutomatedTurn: (id: ConversationId) => this.plugins.topics()?.refusesAutomatedTurn(id),
      keepsFromReclaim: (id: ConversationId) => this.plugins.topics()?.keepsFromReclaim(id) ?? false,
      onWroteInOver: (id: ConversationId, words: Parameters<Delegation['personWrote']>[1]) => this.iterates?.wroteInOver(id, words),
    };
  }

  private buildIterates(store: IterateStore, clock: { now(): number; schedule(fn: () => void, ms: number): () => void }): IterateService {
    const { history } = this;
    return new IterateService({
      config: this.config,
      platforms: this.platforms,
      registry: this.registry,
      clock,
      store,
      machine: iterateMachine,
      hostUp: (id) => !this.availability.offline().has(id),
      replySince: (key, since) => (history ? lastReplyIn(history, key, since) : this.registry.replyOf(key)?.text),
      // A command of the gateway's posting there wakes the agent when it ends.
      backgroundOf: ({ key, platform, address }) => ((this.schedules?.runsIn(platform, address) ?? 0) > 0 ? 'awaited' : this.registry.backgroundOf(key)),
      awaitsSubAgents: (key) => this.delegation.awaitsSubAgents(key),
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    });
  }

  private buildDelegation(
    config: Config,
    clock: { now(): number; schedule(fn: () => void, ms: number): () => void }
  ): Delegation {
    return new Delegation({
      config,
      platforms: this.platforms,
      registry: this.registry,
      clock,
      history: this.history,
      currentContext: (id) => {
        const agent = this.store?.boundAgent(id);
        if (!agent) return undefined;
        return { agent, generation: this.store?.conversationGeneration(id) ?? 0 };
      },
      questionOf: (id) => this.menus.questionOf(id),
      iterating: (id) => this.iterates?.roleOf(id) !== undefined,
      freeHand: (id) => this.iterates?.freeHand(id) === true,
      externalOf: (platform, address) => this.externalOwner(platform, address),
      waitingOnBackground: ({ key, platform, address }) =>
        this.registry.backgroundTaskCount(key) > 0 || (this.schedules?.runsIn(platform, address) ?? 0) > 0,
      worktreesFile: path.join(configDir(), 'worktrees.json'),
      proposalsFile: path.join(configDir(), 'delegation-proposals.json'),
      // Buttons only (security invariant 6): a typed reply is the user's next message to the agent, never a start confirmation.
      confirm: async ({ adapter, address, conversation, text, labels, timeoutMs, signal, existingRef, onPosted }) => {
        const outcome = await this.menus.askButtons(adapter, address, text, labels, timeoutMs, conversation, {
          acceptsText: false,
          timeoutNote: tWorkflows(localeOf(this.config), 'delegation.confirm.expired'),
          signal,
          kind: 'dispatch',
          ...(existingRef ? { existingRef } : {}),
          ...(onPosted ? { onPosted } : {}),
        });
        if (outcome?.kind === 'timeout') return { kind: 'timeout' };
        return outcome?.kind === 'option' ? (outcome.labels[0] ?? null) : null;
      },
    });
  }

  private buildContext(): DaemonContext {
    return {
      config: this.config,
      platforms: this.platforms,
      registry: this.registry,
      store: this.store,
      history: this.history,
      voice: this.voice,
      schedules: this.schedules,
      iterates: this.iterates,
      plugins: this.plugins,
      delegation: this.delegation,
      crossSessionGuard: this.crossSessionGuard,
      externalTopics: this.externalTopics,
      skillsRepo: this.skillsRepo,
      skillLibrary: this.skillLibrary,
      offlineNames: () => this.offlineNames,
      askButtons: (...asked) => this.menus.askForCommand(...asked),
      notifySkillArchived: (skill, reason) => this.notifySkillArchived(skill, reason),
      reloadAll: () => this.reloadAll(),
      podList: () => this.podList(),
    };
  }

  private buildExternal(clock: { now(): number }): { calls: ExternalCalls; mcp: ExternalMcp } {
    const calls = new ExternalCalls({
      config: this.config,
      platforms: this.platforms,
      topics: this.externalTopics,
      conversationAt: (platform, address) => this.registry.conversationAt(platform, address),
      runningTurns: () => this.registry.runningTurns(),
      about: (key) => ({ title: this.registry.conversationTitle(key), asked: this.history?.lastAsked(key) }),
      delegation: this.delegation,
      skills: this.skillLibrary,
      sessions: (action) => this.reverse.handleSessionsQuery(action),
      reverse: (action, target) => this.reverse.handleExternalReverse(action, target),
      render: (action, data) => this.renderTool(action, data),
      now: () => clock.now(),
    });
    const mcp = new ExternalMcp({
      settings: () => this.config.mcp,
      env: () => process.env,
      // A caller's token must not be a web UI login secret (security invariant 11).
      reserved: () => Object.values(this.config.platforms).flatMap((p) => (p.type === 'webui' ? [p.token] : [])),
      call: (caller, action) => calls.answer(caller, action),
      libraryLine: () => calls.libraryLine(),
      version: packageVersion(),
    });
    return { calls, mcp };
  }

  // Keyed by platform + address, never by conversation id: under per_channel an id names the whole channel (security invariant 11).
  private externalOwner(platform: string, address: ConversationAddress): ExternalOwner | undefined {
    const t = this.externalTopics.get(platform, address);
    return t && { caller: t.caller, platform: t.platform, address: t.address, title: t.title };
  }

  renderToolsWith(render: (action: IpcAction, data: unknown) => string): void {
    this.renderTool = render;
  }

  async run(): Promise<void> {
    this.startSkillsRepo();
    // Before any platform starts: a message that waited out the restart must reach the agent the
    // previous process left running, not start a second one beside it.
    this.takeBackHandedOver();
    for (const [id, adapter] of this.platforms) {
      adapter.onMessage((msg) => this.onInbound(msg));
      adapter.onButton((ev) => this.onButton(ev));
      adapter.onCommand((ev) => this.onCommand(ev));
      adapter.onHumanActivity?.((ev) => {
        if (isHumanActivitySource(ev.source)) {
          this.humanPresence.recordHumanActivity({
            source: ev.source,
            platform: ev.platform,
            ...(ev.actorId !== undefined ? { actorId: ev.actorId } : {}),
          });
        }
      });
      adapter.presence?.usePendingQueueActions({
        recall: (ref, messageId) => this.registry.recallPendingForRef(ref, messageId),
        sendNow: (ref, messageId, opts) => this.registry.sendNowPendingForRef(ref, messageId, opts),
      });
      if (adapter.workbench) {
        attachWorkbench(adapter.workbench, {
          instance: id,
          config: () => this.config,
          registry: this.registry,
          schedules: this.schedules,
          iterates: this.iterates,
          plugins: this.plugins,
          history: this.history,
          skillsRepo: this.skillsRepo,
          voice: this.voice,
          killTopicTree: (ref, confirmed) => this.killTopicTree(ref, confirmed),
          promoteTopic: (ref) => this.promoteTopic(ref),
          notifySkillArchived: (skill) => this.notifySkillArchived(skill, 'manual'),
          hostUp: (hostId) => !this.availability.offline().has(hostId),
        });
      }
    }
    this.iterates?.clearAsked();
    for (const [id, adapter] of this.platforms) {
      await adapter.start();
      console.log(`[daemon] platform instance "${id}" (${adapter.platformType}) started`);
    }
    await this.registerCommands();
    this.registry.warmRemoteScans();
    await this.ipc.start();
    await this.externalMcp
      .configure()
      .catch((e: Error) => console.error(`[external-mcp] ⚠️  not listening: ${e.message}`));
    this.plugins.configure(this.config);
    void this.plugins.cards()?.restore();
    // Before the turns cut off or carried on are dealt with: how they end is what the parents are owed.
    if (this.carriedDelegation) {
      this.delegation.restore(this.carriedDelegation);
      this.carriedDelegation = undefined;
    }
    this.delegation.restoreProposals();
    // After platforms and IPC are up: notices need adapters, and scheduled continues need working reverse commands.
    const interrupted = this.registry.recoverInterruptedTurns();
    if (interrupted > 0) console.log(`[daemon] ${interrupted} turn(s) were cut off by the last shutdown`);
    const carried = this.registry.resumeTakenOverTurns();
    if (carried > 0) console.log(`[handover] carrying on with ${carried} turn(s) the previous process left running`);
    // After the turns taken over are queued: what was sent behind them goes after them.
    if (this.inbox.length > 0) {
      const delivered = this.registry.restoreInbox(this.inbox);
      console.log(`[handover] delivered what ${delivered} of ${this.inbox.length} conversation(s) were sent before the restart`);
      this.inbox = [];
    }
    this.delegation.startSweep();
    // After platforms and IPC are up: catch-up runs need somewhere to post and working reverse commands.
    // The carried runs first, so a time falling due while one goes on is skipped, not run beside it.
    this.schedules?.resumeCarried();
    this.schedules?.scheduler.start();
    this.iterates?.start();
    // Skip the daily managed-skill sweep in test workers (non-CLI entrypoints must not touch the operator's config dir).
    if (selfInvocation() && !envOf('NO_SKILL_LINK')) {
      this.skillSweepStop = startSkillSweep((skill, reason) => this.notifySkillArchived(skill, reason));
    }
    void this.refreshPods(STARTUP_POD_TIMEOUT_MS)
      .then((r) => {
        for (const n of r.notes) console.warn(`[pods] ${n}`);
        if (r.changed) this.reloadConfig();
      })
      .catch((e: Error) => console.warn(`[pods] not read at startup: ${e.message}`));
    this.installSignalHandlers();
  }

  private watchHosts(): void {
    remoteHosts.onConnection((id, up) => {
      if (up) {
        this.availability.connected(id);
      } else {
        this.availability.dropped(id);
        this.plugins?.clearRemoteCliSkips(id);
      }
    });
    this.availability.configure(this.config.hosts ?? {});
  }

  private pushOfflineMachines(): void {
    const machines = offlinePlaces(this.config.agents, this.availability.offline());
    const names = new Set(machines.map((m) => m.name));
    if ([...names].join(',') !== [...this.offlineNames].join(',')) {
      console.log(`[remote] offline: ${names.size > 0 ? [...names].join(', ') : 'none'}`);
    }
    this.offlineNames = names;
    this.plugins.agentHealth().notifyHostAvailabilityChanged();
    for (const [id, adapter] of this.platforms) {
      try {
        adapter.presence?.setOfflineMachines(machines);
      } catch (e) {
        console.warn(`[remote] could not tell ${id} which machines are offline:`, e instanceof Error ? e.message : e);
      }
    }
  }

  private killTopicTree(ref: ConversationRef, confirmed: ReadonlySet<string>): TopicKillResult[] {
    const address = { channel: ref.channel, ...(ref.thread !== undefined ? { thread: ref.thread } : {}) };
    const conversation = this.registry.conversationAt(ref.platform, address);
    if (!conversation) return [];
    console.log(`[reclaim] ${conversation.key}: ending ${confirmed.size} confirmed agent(s) under this topic from the web UI`);
    return this.delegation.endTopic(conversation.key, confirmed, { platform: ref.platform, address });
  }

  private promoteTopic(ref: ConversationRef): void {
    const address = { channel: ref.channel, ...(ref.thread !== undefined ? { thread: ref.thread } : {}) };
    const conversation = this.registry.conversationAt(ref.platform, address);
    if (!conversation) return;
    this.delegation.promoteTopic(conversation.key);
  }

  private installSignalHandlers(): void {
    const onSignal = (signal: NodeJS.Signals): void => {
      this.handOverOnStop = true;
      if (signal === 'SIGTERM' && !this.drainCancel && this.beginDrain()) return;
      console.log(`[daemon] received ${signal}, shutting down gracefully…`);
      this.exitAfterStop(signal === 'SIGINT' ? 130 : 143);
    };
    const onSigint = (): void => onSignal('SIGINT');
    const onSigterm = (): void => onSignal('SIGTERM');
    const onSighup = (): void => {
      if (this.stopping || this.drainCancel) {
        console.log('[daemon] received SIGHUP while shutting down, ignoring');
        return;
      }
      console.log('[daemon] received SIGHUP, reloading config…');
      void this.reloadAll().catch((e: unknown) =>
        console.warn('[daemon] SIGHUP reload failed:', e instanceof Error ? e.message : e)
      );
    };
    process.on('SIGINT', onSigint);
    process.on('SIGTERM', onSigterm);
    // On Windows SIGHUP signals console window close rather than reload.
    if (process.platform !== 'win32') process.on('SIGHUP', onSighup);
    this.signalCleanup = () => {
      process.removeListener('SIGINT', onSigint);
      process.removeListener('SIGTERM', onSigterm);
      if (process.platform !== 'win32') process.removeListener('SIGHUP', onSighup);
    };
  }

  private exitAfterStop(code: number): void {
    void this.stop()
      .catch((e) => console.error('[daemon] shutdown failed:', e instanceof Error ? e.message : e))
      .finally(() => process.exit(code));
  }

  private inProgress(): InProgress {
    // A scheduled agent run is a turn, counted there once its host is there; a bash run on a host is handed over (letGoOfRuns).
    return { turns: this.registry.turnsInProgress(), runs: this.schedules?.runsHoldingRestart() ?? 0, commands: this.iterates?.commandsRunning() ?? 0 };
  }

  private beginDrain(): boolean {
    const now = this.inProgress();
    if (nothingInProgress(now)) return false;
    this.registry.beginDrain();
    this.schedules?.scheduler.hold();
    this.iterates?.hold();
    console.log(
      `[daemon] received SIGTERM with ${describeInProgress(now)} in progress: stopping once ${countOf(now) === 1 ? 'it finishes' : 'they finish'}, at most ${DRAIN_LIMIT_MS / 60_000} min. Another SIGTERM, or SIGINT, stops now.`
    );
    this.drainCancel = whenIdle(
      () => this.inProgress(),
      this.clock,
      (left) => {
        if (nothingInProgress(left)) console.log('[daemon] nothing in progress any more, shutting down gracefully…');
        else console.warn(`[daemon] ${describeInProgress(left)} still in progress after ${DRAIN_LIMIT_MS / 60_000} min; shutting down anyway…`);
        this.exitAfterStop(143);
      }
    );
    return true;
  }

  private takeBackHandedOver(): void {
    if (this.handedOver.length > 0) {
      const taken = this.registry.takeBack(this.handedOver);
      console.log(`[handover] took back ${taken} of the ${this.handedOver.length} agent(s) the previous process left running`);
      this.handedOver = [];
    }
    this.schedules?.takeBack(this.carriedRuns);
    this.carriedRuns = [];
    remoteHosts.endUntaken();
  }

  /** Before run(): the conversations the previous gateway process left running (handover.ts). */
  expectHandover(
    conversations: readonly HandedOverConversation[],
    inbox: readonly CarriedConversation[] = [],
    delegation?: CarriedDelegation,
    runs: readonly CarriedRun[] = []
  ): void {
    this.handedOver = conversations;
    this.inbox = inbox;
    this.carriedDelegation = delegation;
    this.carriedRuns = runs;
  }

  async stop(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    // Start stopping gateway plugins immediately in parallel with the rest of shutdown.
    const pluginsStopped = this.plugins.stop();
    this.drainCancel?.();
    this.signalCleanup?.();
    this.signalCleanup = null;
    this.skillSweepStop?.();
    this.skillSweepStop = undefined;
    this.skillsSyncStop?.();
    this.skillsSyncStop = undefined;
    // Stop iterates and scheduler first so no new work starts or posts to platforms about to shut down.
    // A bash run on a host is left going when handing over (letGoOfRuns): the next process gets its answer.
    this.iterates?.stop();
    const schedules = this.schedules;
    schedules?.scheduler.stop(this.handOverOnStop ? (id) => schedules.crossesRestart(id) : undefined);
    await this.externalMcp.stop();
    await this.stopCommands();
    // While the platforms are still up: from here on, what an agent on a host says is the next
    // process's to receive, and what it already said is put on screen by this one.
    const { handed, runs } = this.handOverOnStop ? await this.letGoOfAgents() : { handed: [], runs: [] };
    // Drain queued outbound writes before stopping adapters so pending replies are not lost; bounded by outbound.drainMs.
    const drained = await this.pacer
      .drain(this.config.outbound.drainMs)
      .catch(() => ({ delivered: 0, abandoned: 0 }));
    if (drained.delivered > 0 || drained.abandoned > 0) {
      console.log(
        `[daemon] outbound drain: ${drained.delivered} delivered, ${drained.abandoned} abandoned`
      );
    }
    for (const [id, adapter] of this.platforms) {
      await adapter.stop().catch((e) =>
        console.error(`[daemon] failed to stop platform instance "${id}":`, e instanceof Error ? e.message : e)
      );
    }
    // After the platforms stop, so a message that came in while this process let go is carried too.
    const inbox = this.handOverOnStop ? this.registry.carriedInbox() : [];
    this.menus.clearMenus();
    this.voice.dispose();
    // Not with the commands' above: what an agent itself asks is handed over still open, and only what is left is ended here.
    this.menus.clearAsks();
    const owed = this.handOverOnStop ? this.delegation.carry() : undefined;
    this.delegation.dispose();
    this.registry.dispose();
    await pluginsStopped;
    // Close history after registry.dispose() so unwinding turns flush their last row and SQLite WAL closes cleanly.
    this.history?.close();
    // Every host was told to hold its frames: closed by handing over, which sees them out, even
    // with nothing to keep.
    if (this.handOverOnStop) await this.handOver({ handed, inbox, delegation: owed, runs });
    // Give stop signals sent to remote agents a short window to flush before closing SSH connections.
    await remoteHosts.flushAll(2_000);
    remoteHosts.closeAll();
    this.availability.stop();
  }

  private async stopCommands(): Promise<void> {
    // First, since the IPC server waits for every connection, and a command's stays open until its question ends.
    this.menus.stopCommandAsks();
    await this.ipc.stop();
    // Let finished one-shot commands on hosts flush their output and exit before handover cuts off anything still open.
    await remoteHosts.commandsOver(COMMANDS_OVER_MS);
  }

  private async letGoOfAgents(): Promise<{ handed: HandedOverConversation[]; runs: CarriedRun[] }> {
    await remoteHosts.holdIncoming();
    const runs = this.schedules?.letGoOfRuns() ?? [];
    const { handed, flushed } = this.registry.handOver();
    // Bounded: a platform that does not answer must not hold the restart (outbound.drainMs follows).
    await Promise.race([flushed, new Promise((r) => setTimeout(r, HANDOVER_FLUSH_MS).unref())]);
    return { handed, runs };
  }

  /** Leave `handed` running on their hosts for the next gateway process (handover.ts). */
  private async handOver(left: {
    handed: HandedOverConversation[];
    inbox: CarriedConversation[];
    delegation: CarriedDelegation | undefined;
    runs: CarriedRun[];
  }): Promise<void> {
    const { handed, inbox, delegation, runs } = left;
    const tokens = new Set(handed.map((h) => h.token));
    const hosts = await remoteHosts.handOverAll(
      (hostId) => ({
        child: (id) => handed.some((h) => h.agent.hostId === hostId && h.agent.childId === id),
        cli: (token, argv) => tokens.has(token) && isMcpCli(argv),
        run: (rid) => runs.some((r) => r.host === hostId && r.rid === rid),
      }),
      HANDOVER_WAIT_MS
    );
    const conversations = handed.filter((h) => hosts[h.agent.hostId]?.state.children.some((c) => c.id === h.agent.childId));
    // Every run is written, its host handed over or not: one the next process cannot take back is
    // still recorded there, and wakes whoever waits on it (ScheduleService.takeBack).
    if (conversations.length === 0 && inbox.length === 0 && !delegation && runs.length === 0) return;
    try {
      writeHandover(configDir(), {
        v: 1,
        at: Date.now(),
        ns: gatewayNamespace(),
        hosts,
        conversations,
        ...(inbox.length > 0 ? { inbox } : {}),
        ...(delegation ? { delegation } : {}),
        ...(runs.length > 0 ? { runs } : {}),
      });
      console.log(`[handover] left ${conversations.length} agent(s) running for the next gateway process`);
      if (runs.length > 0) console.log(`[handover] left ${runs.length} scheduled run(s) going on their hosts for the next gateway process`);
      if (inbox.length > 0) console.log(`[handover] carried over what ${inbox.length} conversation(s) were sent and no agent had yet`);
      if (delegation) console.log(`[handover] carried over what ${delegation.owed.length} sub-agent turn(s) are owed to a parent`);
    } catch (e) {
      // Nobody will resume them; each host stops them once the handover runs out.
      console.error(`[handover] could not be written: ${(e as Error).message}`);
    }
  }

  // Thin forwarding accessors kept for internal callers and unit tests.
  private get pendingPicks() {
    return this.menus.pendingPicks;
  }

  private questionOf(conversationId: ConversationId): string | undefined {
    return this.menus.questionOf(conversationId);
  }

  private handleGatewayQuery(action: GatewayQuery, address: ConversationAddress): Promise<unknown> {
    return this.reverse.handleGatewayQuery(action, address);
  }

  private handleSessionsQuery(action: SessionsQuery): unknown {
    return this.reverse.handleSessionsQuery(action);
  }

  private startSkillsRepo(): void {
    if (!selfInvocation()) return;
    prepareSkillsRepo(configDir());
    this.skillsSyncStop = this.skillsRepo.start();
  }

  private notifySkillArchived(skill: SkillRecord, reason: 'unused' | 'manual'): void {
    const source = skill.source;
    if (!source?.platform || !source.address) {
      console.log(`[skills] archived "${skill.name}" (no source conversation to tell)`);
      return;
    }
    const adapter = this.platforms.get(source.platform);
    if (!adapter) {
      console.log(`[skills] archived "${skill.name}" (its conversation was on ${source.platform}, which is no longer configured)`);
      return;
    }
    const why = reason === 'unused' ? 'was archived after 30 days unused' : 'was archived';
    void adapter
      .sendMessage(source.address, `Skill "${skill.name}" ${why}. Restore it with \`fleetherd skills restore ${skill.name}\`.`)
      .catch((e: unknown) =>
        console.warn(`[skills] could not tell ${source.platform} about "${skill.name}":`, e instanceof Error ? e.message : e)
      );
  }

  async reloadAll(): Promise<{ ok: boolean; summary: string }> {
    let notes: string[] = [];
    try {
      const next = readConfig().config;
      remoteHosts.configure(next, this.socketPath);
      notes = (await this.refreshPods(RELOAD_POD_TIMEOUT_MS, next.hosts)).notes;
    } catch (e) {
      console.warn(`[pods] not read before this reload: ${e instanceof Error ? e.message.split('\n')[0] : e}`);
    }
    const reload = this.reloadConfig();
    if (!reload.ok || notes.length === 0) return reload;
    return { ok: true, summary: [reload.summary, ...notes.map((n) => `- ⚠️ pods: ${n}`)].join('\n') };
  }

  private refreshPods(
    timeoutMs: number,
    hosts: Record<string, HostDef> = this.config.hosts ?? {}
  ): Promise<{ changed: boolean; notes: string[] }> {
    const run = async (): Promise<{ changed: boolean; notes: string[] }> => {
      const r = await refreshPods({
        dir: configDir(),
        hostIds: remoteHosts.ids(),
        host: (id) => remoteHosts.get(id),
        configured: hostsWithConfiguredAgents(readRawConfigIfExists()),
        timeoutMs,
      });
      const at = new Date();
      for (const id of r.read) this.podReads.set(id, { at });
      for (const note of r.notes) this.podReads.set(note.slice(0, note.indexOf(':')), { at, note });
      const meshNotes = await syncPeers({
        pods: readPods(configDir()),
        hosts,
        reachable: r.read,
        host: (id) => remoteHosts.get(id),
        knownHostsText: (def) => readKnownHosts(knownHostsFileOf(def)),
      });
      return { changed: r.changed, notes: [...r.notes, ...meshNotes] };
    };
    const next = this.podsRead.then(run, run);
    this.podsRead = next.catch(() => undefined);
    return next;
  }

  reloadConfig(): { ok: boolean; summary: string } {
    let read: ReadConfig;
    try {
      read = readConfig();
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      console.warn(`[reload] config.yaml not reloaded: ${why}`);
      return { ok: false, summary: `config.yaml was not reloaded — nothing changed.\n${why}` };
    }
    const next = read.config;
    const diff = diffConfig(this.config, next);
    const relevelled = changedLevels(this.config, next);
    const commandsBefore = JSON.stringify(buildRegisteredSpecs(this.config));
    const wasRestricted = !accessUnrestricted(this.config);

    read.commitEnv();
    applyConfig(this.config, next);
    const pluginPlan = this.plugins.configure({
      agents: this.config.agents,
      plugins: this.config.plugins,
      platforms: mergePluginCheckPlatforms(this.config.platforms, next.platforms),
      hosts: this.config.hosts,
    });
    remoteHosts.configure(this.config, this.socketPath);
    this.availability.configure(this.config.hosts ?? {});
    this.pushOfflineMachines();
    this.registry.warmRemoteScans();
    this.tellPlatforms();

    if (diff.sections.includes('session')) this.registry.idleTimeoutChanged();
    if (diff.sections.includes('delegation')) {
      this.delegation.forgetConfirmations();
      this.crossSessionGuard.forgetConfirmations();
    }
    if (diff.sections.includes('mcp')) {
      void this.externalMcp.configure().catch((e: Error) => console.error(`[external-mcp] ⚠️  not listening: ${e.message}`));
    }
    const respawn = this.registry.respawnAgents(new Set([...diff.agentsChanged, ...diff.agentsRemoved]));
    // After it, so a process it just ended is not sent a mode first.
    for (const id of relevelled) this.registry.permissionsChanged(id);
    // Re-register only when the spec set changed; Telegram and Discord rate-limit command registration.
    if (JSON.stringify(buildRegisteredSpecs(this.config)) !== commandsBefore) void this.registerCommands();

    const warnings: string[] = [];
    if (wasRestricted && accessUnrestricted(this.config)) {
      console.warn(UNRESTRICTED_WARNING);
      warnings.push('access.allowFrom is now empty: anyone who can message the bot can run an agent with full tool access');
    }
    const orphaned = (this.schedules?.tasks() ?? []).filter(
      (t) => t.run.kind === 'agent' && diff.agentsRemoved.includes(t.run.agent)
    );
    if (orphaned.length) {
      warnings.push(`scheduled task(s) ${orphaned.map((t) => t.id).join(', ')} run a removed agent; they will fail until changed or removed`);
    }

    const summary = describeReload(diff, respawn, read.envChanges, warnings, pluginPlan);
    console.log(`[reload] ${summary.replace(/\n/g, ' | ')}`);
    return { ok: true, summary };
  }

  gatewayPlugins(): GatewayPluginSupervisor {
    return this.plugins;
  }

  /** What a running adapter takes from a reload; everything else in its entry waits for a restart (config-reload.ts). */
  private tellPlatforms(): void {
    for (const adapter of this.platforms.values()) adapter.workbench?.agentsChanged?.();
    for (const [id, p] of Object.entries(this.config.platforms)) {
      if (p.type === 'webui') this.platforms.get(id)?.presence?.setDecideWords?.(p.decide);
    }
  }

  private podList(): { gatewayKey: string; pods: Array<Record<string, string>> } {
    const pods = readPods(configDir());
    const explicit = hostsWithConfiguredAgents(readRawConfigIfExists());
    const rows = Object.entries(this.config.hosts ?? {}).map(([id, def]) => {
      const read = this.podReads.get(id);
      const from = explicit.has(id) ? 'config.yaml' : pods[id]?.source === 'file' ? 'pod.yaml' : pods[id]?.source === 'probe' ? 'PATH' : '-';
      return {
        pod: id,
        ssh: def.ssh,
        agents: this.config.agents.filter((a) => a.host === id).map((a) => a.id).join(' ') || '-',
        from,
        peer: pods[id]?.peer ? peerName(id) : '-',
        lastRead: !read ? 'not yet' : `${read.at.toISOString().slice(0, 19)}Z ${read.note ? `kept old: ${read.note.slice(id.length + 2)}` : 'ok'}`,
      };
    });
    return { gatewayKey: gatewayKeyLine(), pods: rows };
  }

  private onButton(ev: ButtonInteraction): void {
    if (isAuthorizedHumanActivity(this.config.access.allowFrom, ev.conversation.platform, ev.conversation.user)) {
      this.humanPresence.recordHumanActivity({
        source: ev.conversation.platform === 'web' ? 'webui:button' : 'im:button',
        platform: ev.conversation.platform,
        ...(ev.conversation.user ? { actorId: ev.conversation.user } : {}),
      });
    }
    if (this.plugins.scopeGrants().onButton(ev)) return;
    if (this.plugins.topics()?.onButton(ev)) return;
    if (this.plugins.cards()?.onButton(ev)) return;
    this.menus.onButton(ev);
  }

  private onInbound(msg: InboundMessage): void {
    if (
      !msg.authorIsBot &&
      isAuthorizedHumanActivity(this.config.access.allowFrom, msg.conversation.platform, msg.conversation.user)
    ) {
      this.humanPresence.recordHumanActivity({
        source: msg.conversation.platform === 'web' ? 'webui:message' : 'im:message',
        platform: msg.conversation.platform,
        ...(msg.conversation.user ? { actorId: msg.conversation.user } : {}),
      });
    }
    // Skip dedup when messageId is empty (e.g. Slack slash) so distinct events never collide.
    if (msg.messageId) {
      const now = Date.now();
      for (const [k, t] of this.recentRouted) {
        if (now - t > DEDUP_TTL_MS) this.recentRouted.delete(k);
      }
      const key = `${msg.conversation.platform}:${formatAddress(addressOf(msg.conversation))}:${msg.messageId}`;
      if (this.recentRouted.has(key)) return;
      this.recentRouted.set(key, now);
    }
    if (this.externalCalls.intercept(msg)) return;
    if (this.plugins.topics()?.interceptInbound(msg)) return;
    this.registry.route(msg);
  }

  private onCommand(ev: CommandInteraction): void {
    console.log(
      `[slash] received native command /${ev.name} (${ev.conversation.platform} ${formatAddress(addressOf(ev.conversation))})`
    );
    const input = String(ev.options.input ?? ev.options.raw ?? '').trim();
    const content = input ? `/${ev.name} ${input}` : `/${ev.name}`;
    const msg: InboundMessage = {
      conversation: ev.conversation,
      messageId: ev.messageId,
      content,
      timestamp: Date.now(),
      mentionedSelf: true,
    };
    this.onInbound(msg);
    // Discord auto-deferred slash interactions require a followup ack or the UI reports "did not respond".
    if (this.platforms.get(ev.conversation.platform)?.capabilities.slashNeedsAck) {
      void ev.reply(`▸ /${ev.name}`).catch((e) =>
        console.error('[slash] interaction acknowledgement failed:', e instanceof Error ? e.message : e)
      );
    }
  }

  private onAgentCommands(agentId: string, cmds: AgentCommand[]): void {
    this.menus.setAgentCommands(agentId, cmds);
  }

  private onSkillsRequest(conversationId: ConversationId, agentId: string, msg: InboundMessage): void {
    const adapter = this.platforms.get(msg.conversation.platform);
    if (!adapter) return;
    const address = addressOf(msg.conversation);

    const def = findAgent(this.config, agentId);
    const label = agentDisplayName(def, agentId);

    void (async () => {
      const { dirs, found } = await this.findSkills(def, conversationId);

      const body = found.length === 0 ? formatEmptyCatalog(label, dirs) : formatSkillCatalog(label, found);
      console.log(`[skills] ${label}: ${found.length} from ${dirs.length} dir(s)`);

      const limit = adapter.capabilities.maxMessageLength;
      const parts = limit > 0 ? splitIntoChunks(body, limit) : [body];
      for (const part of parts) await adapter.sendMessage(address, part);
    })().catch((e) => console.error('[skills] reply failed:', e instanceof Error ? e.message : e));
  }

  private async findSkills(
    def: AgentDef | undefined,
    conversationId: ConversationId
  ): Promise<{ dirs: string[]; found: Awaited<ReturnType<typeof scanSkillDirs>> }> {
    const host = remoteHosts.hostFor(def);
    if (def && host) {
      const w = await host.ready();
      const home = remoteAgentHome(def, w);
      const cwd = expandRemoteHome(resolveConversationCwd(def, conversationId, this.store), w.home);
      const env = remoteAgentEnv(def);
      const configured = (await HARNESS_PROFILES[def.harness].remoteConfiguredSkillDirs?.(host, home, env)) ?? [];
      const dirs = skillDirsFor(def, { home, cwd, configured });
      return { dirs, found: await scanRemoteSkillDirs(host, dirs) };
    }
    const home = agentHome(def);
    const cwd = def ? resolveConversationCwd(def, conversationId, this.store) : home;
    const configured = (def ? await HARNESS_PROFILES[def.harness].configuredSkillDirs?.(home, process.env) : undefined) ?? [];
    const dirs = skillDirsFor(def, { home, cwd, configured });
    return { dirs, found: await scanSkillDirs(dirs) };
  }

  private async registerCommands(): Promise<void> {
    const agentCmds = [
      ...agentCommandSpecs(this.config).map((s) => `/${s.name}→${agentForCommand(this.config, s.name) ?? '?'}`),
      ...routeCommandSpecs(this.config).map((s) => `/${s.name}→${routeCommandAgent(this.config, s.name) ?? '?'}`),
    ].join(' ');
    console.log(`[slash] agent commands from config: ${agentCmds || '(none)'}`);
    for (const [id, adapter] of this.platforms) {
      if (!adapter.capabilities.slashCommands) continue;
      if (adapter.capabilities.canRegisterSlashAtRuntime === false) {
        if (!this.skipRuntimeRegisterLogged.has(id)) {
          this.skipRuntimeRegisterLogged.add(id);
          console.log(
            `[slash] instance "${id}" requires out-of-band slash registration (App panel/manifest); skipping runtime registration; the receiving side still works.`
          );
        }
        continue;
      }
      const all = buildRegisteredSpecs(this.config, commandSurface(adapter));
      const cap = adapter.capabilities.maxSlashCommands ?? Infinity;
      let specs = all;
      if (all.length > cap) {
        const over = all.slice(cap).map((s) => s.name);
        specs = all.slice(0, cap);
        console.warn(
          `[slash] instance "${id}": command count ${all.length} exceeds the cap ${cap}; registering only the first ${cap}; ` +
            `not registered (still invokable as /cmd text): ${over.join(', ')}`
        );
      }
      try {
        const cfg = this.config.platforms[id];
        const guildId = cfg?.type === 'discord' ? cfg.commandGuildId : undefined;
        await adapter.registerCommands(specs, guildId ? { guildId } : undefined);
        console.log(`[slash] instance "${id}": registered ${specs.length} command(s)`);
      } catch (e) {
        console.error(`[slash] instance "${id}": registration failed:`, e instanceof Error ? e.message : e);
      }
    }
  }
}
