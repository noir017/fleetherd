import path from 'node:path';
import { configDir } from '../config/load.js';
import type { AgentDef, Config } from '../config/schema.js';
import { agentDisplayName, findAgent } from '../config/schema.js';
import { HARNESS_PROFILES } from './harness/index.js';
import { isSuperAgentDutyTopic } from './plugins/duty-topics.js';
import { laneFromLegacyKey } from '../core/channel-list.js';
import { harnessCommandName } from '../core/command-translate.js';
import { agentCatalog, agentGroups, agentPlaceOf } from '../core/agent-menu.js';
import {
  addressOf,
  conversationKey,
  describeConversation,
  formatAddress,
  formatTarget,
  parseTarget,
  type ConversationAddress,
  type ConversationRef,
} from '../core/conversation.js';
import { effortChoiceText, type EffortChoiceResult } from '../core/effort-menu.js';
import { localeOf, type Locale } from '../core/i18n/index.js';
import { formatLaneTitle } from '../core/lane-title.js';
import { shouldRespond, type GateConfig } from '../core/inbound-gate.js';
import type { SoloOutcome } from '../core/inbound-merger.js';
import type { ModelChoiceResult } from '../core/model-menu.js';
import type { SettingApplyResult, SettingOption, SettingRow } from '../core/settings.js';
import { parseTextCommand } from '../core/text-command.js';
import { buildWorkdirScreen, workdirBaseName, type WorkdirChoiceResult } from '../core/workdir-menu.js';
import type { WorkdirScan } from './workdir-scan.js';
import type { HistoryStore } from '../history/store.js';
import type { ListChannelsResult } from '../ipc/protocol.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import type {
  ConversationWorkdir,
  ModelPickerList,
  ModelPickerResult,
  SessionOptionList,
  SessionOptionPeek,
  SessionOptionResult,
  StoredDescendantTopic,
  TopicSetupResult,
  TurnChangeFileResult,
  TurnChangeListResult,
  TurnChangeStatusResult,
  WorkdirBrowseResult,
  WorkdirCreateResult,
} from '../platform/workbench.js';
import type { AgentCatalog, AgentHandoffAction, AgentStatus, ConversationId, InboundMessage, TopicActivity } from '../types.js';
import { atWorkUnasked, type AgentFactory, type AgentSession, type QuotaReadout } from './agent.js';
import { resolveAgentCwd, resolveConversationCwd } from './agent-common.js';
import { isDirectory } from './workdir-scan.js';
import { runAgyCliCommand } from './agy-cli.js';
import type { RespawnCounts } from './config-reload.js';
import { ConversationCommands } from './conversation-commands.js';
import type {
  CallOffReason,
  ConversationClock,
  ConversationContext,
  ConversationHooks,
  ConversationLane,
  ConversationState,
  RunningTurn,
  SwitchRefusal,
} from './conversation-context.js';
import { ConversationControls } from './conversation-controls.js';
import {
  type AgentLists,
  ConversationDelegation,
  GatewayRestarting,
  type OpenTaskOptions,
  type Resolved,
  type ScheduledConversationOptions,
  type TaskChoice,
  taskDirectory,
} from './conversation-delegation.js';
import { ConversationHistory } from './conversation-history.js';
import type { ConversationRecord, ConversationStore, ManagedTopicDefect, ManagedTopicRecord } from './conversation-store.js';
import { SessionTokenRegistry } from './conversation-token-registry.js';
import type { CarriedConversation, HandedOverConversation } from './handover.js';
import { ConversationTurns, type KillOutcome, type StopOutcome, type StopResult } from './conversation-turns.js';
import { ModelCatalog } from './model-catalog.js';
import { resolveAgent, resolveScope, routeInputFromMessage, routeInputFromRef, type AgentChoice } from './routing.js';
import { StatusBoard, type StatusQuota } from './status-board.js';
import { TurnChanges } from './turn-changes.js';
import type { KeptText } from './turn-outcomes.js';
import { TurnProgressBoard, type LiveTurn } from './turn-progress.js';
import type { CompactionPoints } from './compaction-points.js';
import type { WorkdirUsageStore } from './workdir-usage.js';
import { workspaceFor, type Workspace } from './workspace.js';

function withManagedInstructions(instructions: string | undefined, text: string): string {
  return instructions ? `${instructions}\n\n${text}` : text;
}

function buildManagedInboundExtras(opts: {
  instructions?: string;
  attachments?: InboundMessage['attachments'];
  linkedFiles?: InboundMessage['linkedFiles'];
  linkedText?: string;
}): Partial<InboundMessage> {
  const extra: Partial<InboundMessage> = {};
  if (opts.attachments?.length) extra.attachments = opts.attachments;
  if (opts.linkedFiles?.length) extra.linkedFiles = opts.linkedFiles;
  if (opts.linkedText !== undefined) extra.linkedText = withManagedInstructions(opts.instructions, opts.linkedText);
  return extra;
}

/**
 * A refused agent switch: a handover note carrying what the NEXT agent needs to find this
 * conversation on disk (session id, directory), in code spans so a tap copies them whole.
 */
export function agentSwitchRefusalText(p: {
  bound: string;
  wanted: string;
  wantedCommand: string;
  sessionId: string;
  workdir?: string;
}): string {
  return [
    `This topic stays with ${p.bound} — a topic does not switch agents once it has a session.`,
    `• ${p.bound} session id: \`${p.sessionId}\``,
    ...(p.workdir ? [`• Working directory: \`${p.workdir}\``] : []),
    `To continue with ${p.wanted}, open a new topic, start it with \`${p.wantedCommand}\` and give it that session id — it can find the earlier conversation itself. (\`/new\` here clears this topic, and then any agent can take it.)`,
  ].join('\n');
}

/**
 * Conversation registry: the per-conversation state table, routing, agent binding, and the facade
 * the daemon calls. The work is done by collaborators sharing one ConversationContext: turns
 * (merger, runner, stop/kill, drain, reclaim, retry), controls (`/model` `/effort` `/cd` `/fork`
 * `/title`), commands (slash-command interception and translation), history and delegation.
 *
 * A conversation lives until shutdown or `/new`; its agent child does not (idle reclaim).
 */
export class ConversationRegistry {
  private conversations = new Map<ConversationId, ConversationState>();
  /** Conversations taken back mid-turn, whose turn runs once the platforms are up (resumeTakenOverTurns). */
  private readonly takenOverTurns = new Set<ConversationId>();
  /** Set by handOver: a conversation that starts after it keeps its input for the next process too. */
  private handingOff = false;
  /** Auto-created thread → the conversation that opened it (in memory only: a restart degrades gracefully). */
  private threadAliases = new Map<ConversationId, ConversationId>();
  private tokens = new SessionTokenRegistry();
  private readonly turnChanges: TurnChanges;
  private readonly status: StatusBoard;
  private readonly modelCatalog: ModelCatalog;
  private readonly progress: TurnProgressBoard;
  private readonly gateConfigs = new Map<string, GateConfig>();
  private readonly recorder: ConversationHistory;
  private readonly controls: ConversationControls;
  private readonly turns: ConversationTurns;
  private readonly commands: ConversationCommands;
  private readonly delegation: ConversationDelegation;

  constructor(
    private readonly config: Config,
    private readonly platforms: Map<string, PlatformAdapter>,
    private readonly agents: AgentFactory,
    private readonly clock: ConversationClock,
    private readonly hooks?: ConversationHooks,
    private readonly store?: ConversationStore,
    /** Absent is supported: the `/cd` list then stays in the scan's alphabetical order. */
    private readonly workdirUsage?: WorkdirUsageStore,
    /** Injected so a test can pin that a CLI-answered name never reaches the agent, without spawning one. */
    private readonly runHarnessCli: typeof runAgyCliCommand = runAgyCliCommand,
    /** The conversation library; absent is supported (every write is best-effort). */
    private readonly history?: HistoryStore,
    compactionPoints?: CompactionPoints
  ) {
    this.progress = new TurnProgressBoard(this.clock);
    this.modelCatalog = this.makeModelCatalog();
    this.turnChanges = new TurnChanges({ dir: configDir(), clock: this.clock, workspaceFor: (ref) => this.turnChangesWorkspaceForRef(ref), isPlugins: (id) => this.store?.managedOf?.(id) !== undefined });
    this.status = new StatusBoard({
      laneOf: (id) => this.laneOf(id),
      platforms: this.platforms,
      agentOf: (id) => this.agentIdOf(id),
      configuredModel: (id) =>
        this.conversations.get(id)?.modelOverride ?? findAgent(this.config, this.agentIdOf(id))?.model,
      permissionsOf: (id) => this.controls?.permissionsForAgent(this.agentIdOf(id)),
      cacheReading: (id) => this.recorder.cacheReading(id),
      compactAt: (id, model, size) => {
        const def = findAgent(this.config, this.agentIdOf(id));
        return def ? HARNESS_PROFILES[def.harness].compactAt?.(def, model, size) : undefined;
      },
      ...(compactionPoints ? { compactionPoints } : {}),
      ...(this.agents.quota ? { quota: this.statusQuota(this.agents.quota) } : {}),
      clock: this.clock,
    });
    const ctx = this.makeContext();
    this.recorder = new ConversationHistory(ctx);
    this.controls = new ConversationControls(ctx, this.recorder);
    this.turns = new ConversationTurns(ctx, this.controls, this.recorder);
    this.commands = new ConversationCommands(ctx, this.turns, this.controls);
    this.delegation = new ConversationDelegation(ctx, this.turns, this.controls);
    this.turns.startIdleSweeper();
  }

  private makeContext(): ConversationContext {
    return {
      config: this.config,
      platforms: this.platforms,
      agents: this.agents,
      clock: this.clock,
      hooks: this.hooks,
      store: this.store,
      history: this.history,
      workdirUsage: this.workdirUsage,
      runHarnessCli: this.runHarnessCli,
      conversations: this.conversations,
      tokens: this.tokens,
      status: this.status,
      progress: this.progress,
      modelCatalog: this.modelCatalog,
      turnChanges: this.turnChanges,
      laneOf: (id) => this.laneOf(id),
      laneFor: (id) => this.laneFor(id),
      agentIdOf: (id) => this.agentIdOf(id),
      managedDefect: (id) => this.managedDefect(id),
      tellDefect: (id, platformId, address) => this.tellDefect(id, platformId, address),
      boundAgentOf: (id) => this.boundAgentOf(id),
      boundAgentFor: (id, fallback) => this.boundAgentFor(id, fallback),
      workdirOf: (id, agentId) => this.workdirOf(id, agentId),
      idForRef: (ref) => this.idForRef(ref),
      conversationAt: (platform, address) => this.conversationAt(platform, address),
      ensureState: (key, platform, agentId, opts) => this.ensureState(key, platform, agentId, opts),
      releaseState: (id) => this.releaseState(id),
      touch: (id) => this.touch(id),
      forgetUsage: (id, state) => this.forgetUsage(id, state),
      isBusy: (key) => this.isBusy(key),
      adoptThread: (id, address, platformId) => this.adoptThread(id, address, platformId),
      switchRefusal: (key, agentId, wantedCommand, conv) => this.switchRefusal(key, agentId, wantedCommand, conv),
      rebind: (key, state, agentId, platformId, address, announce) =>
        this.rebind(key, state, agentId, platformId, address, announce),
      chooseAgent: (key, agentId, conv) => this.chooseAgent(key, agentId, conv),
      resetConversation: (id, opts) => this.resetConversation(id, opts),
    };
  }

  private makeModelCatalog(): ModelCatalog {
    const live = <T>(agentId: string, read: (id: ConversationId) => T | undefined): T | undefined => {
      for (const [id, state] of this.conversations) {
        if (state.agentId !== agentId) continue;
        const found = read(id);
        if (found !== undefined) return found;
      }
      return undefined;
    };
    return new ModelCatalog({
      agents: this.agents,
      defOf: (agentId) => findAgent(this.config, agentId),
      liveSelector: (agentId) =>
        live(agentId, (id) => {
          const selector = this.agents.peek(id)?.modelSelector?.();
          return selector && selector.options.length > 0 ? selector : undefined;
        }),
      liveModes: (agentId) =>
        live(agentId, (id) => {
          const modes = this.agents.peek(id)?.permissionModes?.();
          return modes && modes.options.length > 0 ? modes : undefined;
        }),
      liveOptions: (agentId) => live(agentId, (id) => this.agents.peek(id)?.sessionOptions?.()),
      liveCanFork: (agentId) => live(agentId, (id) => this.agents.peek(id)?.canFork?.()),
      liveEffort: (agentId) => live(agentId, (id) => this.agents.peek(id)?.effortSelector?.()),
      tokenFor: (sid) => this.tokens.tokenFor(sid as ConversationId),
      forget: (sid) => {
        this.store?.clear(sid);
        this.tokens.release(sid as ConversationId);
      },
    });
  }

  // ───────────────────────────── routing ─────────────────────────────

  /**
   * Inbound entry (daemon wires platform.onMessage here). `transcript`: a confirmed voice transcript
   * re-entering — not offered for transcription again, and not superseding the other transcripts.
   */
  route(msg: InboundMessage, opts?: { transcript?: boolean }): void {
    const conv = msg.conversation;
    const address = addressOf(conv);
    if (!this.isAllowed(msg)) {
      console.log(`[access] denied identity ${conv.platform}:${conv.user} ${describeConversation(conv)}`);
      return;
    }

    // The key is agent-free: which agent answers is a property OF the conversation.
    const input = routeInputFromMessage(msg);
    const rawKey = conversationKey(resolveScope(this.config, input), conv);
    const key = this.threadAliases.get(rawKey) ?? rawKey;
    const choice = resolveAgent(this.config, input);
    const stripped = stripAgentPrefix(choice, msg);
    msg = stripped.msg;
    if (!this.passesGate(key, msg, stripped.bare)) return;

    // Past every gate: the conversation is alive, and a person is driving it (a pending continue is called off).
    this.touch(key);
    this.turns.outcomes.personActed(key);
    if (this.turns.turnedAway(key, msg, opts)) return;

    if (this.commands.intercept(key, msg, address, choice)) return;

    if (this.managedDefect(key) && !choice.explicit) return this.tellDefect(key, conv.platform, address);
    const state = this.stateFor(key, choice, conv, address);
    // A bare `/oc` is a binding instruction, not a prompt.
    if (stripped.bare !== undefined) {
      this.commands.answerBare(key, state, conv.platform, address, msg);
      return;
    }
    // Before voice, so a message about to be refused spends no transcription.
    if (this.turns.refuseWhileDraining(key, state, address, msg)) return;
    if (this.turns.takesVoice(key, msg, opts)) return;

    // Translation needs the bound agent, and is the last point a message can still be refused.
    const forward = (m: InboundMessage): void => {
      if (this.hooks?.interceptPluginInbound?.(m)) return;
      this.turns.forward(key, state, m, opts);
    };
    const forwarded = this.commands.translate(key, state, msg, forward);
    if (!forwarded) return;
    forward(forwarded);
  }

  /**
   * The response gate, on the ORIGINAL content: a bare `/oc` strips to empty and must not trip the
   * empty-message gate. `hasActiveSession` is read before any merger exists, or it is always true.
   */
  private passesGate(key: ConversationId, msg: InboundMessage, bare: string | undefined): boolean {
    const conv = msg.conversation;
    const gateMsg = bare !== undefined ? { ...msg, content: `/${bare}` } : msg;
    const decision = shouldRespond(gateMsg, this.gateFor(conv.platform), { hasActiveSession: this.conversations.has(key) });
    if (decision.respond) return true;
    console.log(`[gate] ignoring message (${decision.reason}) ${describeConversation(conv)}`);
    return false;
  }

  /**
   * This conversation's state, bound on first sight — an explicit `/oc` outranks the binding a
   * previous run stored (else the first message after a restart ignores its own prefix), which
   * outranks routing. An existing one moves only on an explicit `/name` or a removed agent.
   */
  private stateFor(key: ConversationId, choice: AgentChoice, conv: ConversationRef, address: ConversationAddress): ConversationState {
    const existing = this.conversations.get(key);
    if (!existing) {
      const agentId = choice.explicit ? choice.agentId : (this.storedBinding(key) ?? choice.agentId);
      return this.createState(key, agentId, conv.platform, '');
    }
    existing.platform = conv.platform; // shared-scope conversations may hop platform instances
    if (this.mustRebind(key, existing, choice)) this.rebind(key, existing, choice.agentId, conv.platform, address);
    return existing;
  }

  /** Gating rules for one platform instance; an unknown instance gets the safe default (mention required). */
  private gateFor(platformId: string): GateConfig {
    let gate = this.gateConfigs.get(platformId);
    if (!gate) {
      const chat = this.config.platforms[platformId]?.chat;
      gate = {
        requireMentionInGuild: chat?.requireMention ?? true,
        freeResponseChannels: chat?.freeResponseChannels ?? [],
        ignoredChannels: chat?.ignoredChannels ?? [],
        allowBots: chat?.allowBots ?? 'none',
        respondInDirect: this.config.inbound.gating.respondInDirect,
        threadParticipationExempt: this.config.inbound.gating.threadParticipationExempt,
      };
      this.gateConfigs.set(platformId, gate);
    }
    return gate;
  }

  /** allowFrom access gate: empty = unrestricted; non-empty allows only allowlisted identities. */
  private isAllowed(msg: InboundMessage): boolean {
    const allow = this.config.access.allowFrom;
    if (allow.length === 0) return true;
    return allow.includes(`${msg.conversation.platform}:${msg.conversation.user}`);
  }

  /** Called by TurnRunner when autoThread moved a turn into a new thread: a reply there continues here. */
  private adoptThread(
    id: ConversationId,
    address: ConversationAddress,
    platformId: string
  ): void {
    if (!this.conversations.has(id)) return;
    const ref = {
      platform: platformId,
      channel: address.channel,
      ...(address.thread != null ? { thread: address.thread } : {}),
      kind: 'thread' as const,
      user: '',
    };
    // Only location-dependent scopes: per_user/shared keys already resolve the thread here.
    const scope = resolveScope(this.config, ref);
    if (scope !== 'per_thread' && scope !== 'per_channel') return;
    const threadKey = conversationKey(scope, ref);
    if (threadKey === id) return;
    this.threadAliases.set(threadKey, id);
    console.log(`[conversation] auto-thread ${formatAddress(address)} adopted by ${id}`);
  }

  // ───────────────────────────── agent binding ─────────────────────────────

  /** A stored binding to an agent since removed counts as none: nothing is left to resume. */
  private storedBinding(key: ConversationId): string | undefined {
    const stored = this.store?.boundAgent(key);
    return stored !== undefined && findAgent(this.config, stored) ? stored : undefined;
  }

  /** To a person who writes in a plugin's topic that cannot be worked in: a conversation of their own would go to the default agent. */
  tellDefect(key: ConversationId, platformId: string, address: ConversationAddress): void {
    const agent = this.store?.boundAgent(key);
    const why = this.managedDefect(key) === 'no_agent' ? `the agent "${agent}", which is no longer configured` : 'a directory that is not on record';
    console.log(`[route] ${key}: not started — a plugin opened it for ${why}`);
    void this.platforms
      .get(platformId)
      ?.sendMessage(address, `Not sent: a plugin opened this topic for ${why}.`)
      .catch((e) => console.warn('[conversation] failed to answer a message:', e instanceof Error ? e.message : e));
  }

  private mustRebind(key: ConversationId, state: ConversationState, choice: AgentChoice): boolean {
    if (choice.explicit && choice.agentId !== state.agentId) return true;
    if (findAgent(this.config, state.agentId)) return false;
    console.log(`[reload] ${key}: agent "${state.agentId}" is no longer configured; rebinding to "${choice.agentId}"`);
    return true;
  }

  /**
   * Why a switch to `agentId` is refused: the bound agent has a session id on record (read from the
   * store, so the first message after a restart is held to it). Before that, naming an agent chooses one.
   */
  private switchRefusal(
    key: ConversationId,
    agentId: string,
    wantedCommand?: string,
    conv?: ConversationRef
  ): SwitchRefusal | undefined {
    const bound = this.conversations.get(key)?.agentId ?? this.store?.boundAgent(key);
    if (!bound || bound === agentId) return undefined;
    const boundDef = findAgent(this.config, bound);
    if (!boundDef) return undefined;
    const sessionId = this.store?.agentSession(key, bound);
    if (sessionId === undefined) return undefined;
    console.log(`[conversation] ${key} is bound to "${bound}" with a session; refused a switch to "${agentId}"`);
    const wantedDef = findAgent(this.config, agentId);
    const boundName = agentDisplayName(boundDef, bound);
    const wantedName = agentDisplayName(wantedDef, agentId);
    const workdir = this.workdirOf(key, bound);
    const text = agentSwitchRefusalText({
      bound: boundName,
      wanted: wantedName,
      wantedCommand: wantedCommand ?? `/${harnessCommandName(wantedDef?.harness) ?? agentId}`,
      sessionId,
      workdir,
    });
    const handoff = this.buildSwitchHandoff({
      key,
      conv,
      agentId,
      wantedDef,
      wantedName,
      boundDef,
      boundName,
      sessionId,
      workdir,
    });
    return handoff ? { text, handoff } : { text };
  }

  private buildSwitchHandoff(p: {
    key: ConversationId;
    conv?: ConversationRef;
    agentId: string;
    wantedDef?: AgentDef;
    wantedName: string;
    boundDef: AgentDef;
    boundName: string;
    sessionId: string;
    workdir?: string;
  }): AgentHandoffAction | undefined {
    const platformId = p.conv?.platform ?? this.conversations.get(p.key)?.platform;
    const adapter = platformId ? this.platforms.get(platformId) : undefined;
    if (adapter?.capabilities.handoffAction !== true) return undefined;
    const fromTopicId = p.conv?.thread ?? this.laneOf(p.key)?.address.thread;
    const fromTopicTitle = this.store?.conversationTitle(p.key);
    return {
      agentId: p.agentId,
      agentName: p.wantedName,
      fromAgent: p.boundName,
      sessionId: p.sessionId,
      ...(p.workdir ? { workdir: p.workdir } : {}),
      sameHost: (p.boundDef.host ?? '') === (p.wantedDef?.host ?? ''),
      ...(fromTopicId ? { fromTopicId } : {}),
      ...(fromTopicTitle ? { fromTopicTitle } : {}),
    };
  }

  /**
   * Move a conversation to another agent (only while it has no session to lose): the outgoing child
   * is disposed so it cannot keep streaming here; model override and usage belonged to the old agent.
   */
  private rebind(
    key: ConversationId,
    state: ConversationState,
    agentId: string,
    platformId: string,
    address: ConversationAddress,
    announce = true,
    notifyEnded = true
  ): string {
    const previous = state.agentId;
    this.agents.dispose(key);
    state.agentId = agentId;
    state.headerSent = false;
    state.modelOverride = undefined;
    this.forgetUsage(key, state);
    this.store?.bind(key, agentId);
    if (notifyEnded) this.hooks?.onConversationEnded?.(key);
    const name = agentDisplayName(findAgent(this.config, agentId), agentId);
    const resuming = this.store?.agentSession(key, agentId) != null;
    console.log(
      `[conversation] ${key} rebound ${previous} → ${agentId}${resuming ? ' (resuming its existing session)' : ''}`
    );
    const text = resuming ? `▸ back to ${name} — resuming where you left off` : `▸ ${name} is answering this conversation now`;
    if (announce) {
      void this.platforms
        .get(platformId)
        ?.sendMessage(address, text)
        .catch((e) => console.warn('[conversation] failed to ack the rebind:', e instanceof Error ? e.message : e));
    }
    return text;
  }

  /** `/agent <id>`, typed or picked: bind by id, under the same switch lock as `/cc`. Returns what to say. */
  chooseAgent(key: ConversationId, agentId: string, conv: ConversationRef): SwitchRefusal {
    const def = findAgent(this.config, agentId);
    if (!def) return { text: `No agent "${agentId}" is configured.` };
    const refused = this.switchRefusal(key, agentId, `/agent ${agentId}`, conv);
    if (refused !== undefined) return refused;
    const name = agentDisplayName(def, agentId);
    const state = this.conversations.get(key);
    if (state?.agentId === agentId) return { text: `${name} is already answering this topic.` };
    if (state) return { text: this.rebind(key, state, agentId, conv.platform, addressOf(conv), false) };
    this.createState(key, agentId, conv.platform, ' (chosen with /agent)');
    return { text: `▸ ${name} is answering this conversation now` };
  }

  offerPlacement(key: ConversationId, agentId: string, conv: ConversationRef): void {
    this.controls.offerPlacement(key, agentId, conv);
  }

  // ───────────────────────────── state and lookups ─────────────────────────────

  /** This conversation's state, created if absent; `fresh` binds the given agent whatever the store remembers. */
  private ensureState(
    key: ConversationId,
    platform: string,
    agentId: string,
    opts: { fresh?: boolean; opener?: string } = {}
  ): ConversationState {
    const state = this.conversations.get(key);
    if (state) return state;
    const bound = opts.fresh ? agentId : (this.store?.boundAgent(key) ?? agentId);
    return this.createState(key, bound, platform, ` (${opts.opener ?? 'scheduled run'})`);
  }

  private createState(key: ConversationId, agentId: string, platform: string, note: string): ConversationState {
    const state: ConversationState = {
      merger: this.turns.buildMerger(key),
      agentId,
      platform,
      lastActivityAt: this.clock.now(),
      ...this.restoredModel(key, agentId),
    };
    this.conversations.set(key, state);
    if (this.handingOff) state.merger.handOff(false);
    this.store?.bind(key, agentId);
    console.log(`[conversation] ${key} bound to agent "${agentId}"${note}`);
    return state;
  }

  /** The person's recorded model choice, so the status line and `/model` name it after a restart. */
  private restoredModel(key: ConversationId, agentId: string): Pick<ConversationState, 'modelOverride'> {
    const model = this.store?.conversationChoice?.(key, agentId, 'model');
    return model === undefined ? {} : { modelOverride: model };
  }

  /** Anything that means "work is happening here": a message, a turn's end, a reverse command. */
  touch(id: ConversationId): void {
    const state = this.conversations.get(id);
    if (state) state.lastActivityAt = this.clock.now();
  }

  /** The lane this conversation writes to between turns; undefined only before its first turn. */
  private laneOf(id: ConversationId): ConversationLane | undefined {
    const state = this.conversations.get(id);
    if (!state?.lane) return undefined;
    return { address: state.lane, platformId: state.lanePlatform ?? state.platform };
  }

  /** The lane, falling back to what the store recorded (no in-memory lane before a restart's first turn). */
  laneFor(key: ConversationId): ConversationLane | undefined {
    const live = this.laneOf(key);
    if (live) return live;
    const rec = this.store?.entries?.().find(([k]) => k === key)?.[1].lane;
    if (!rec) return undefined;
    return {
      platformId: rec.platform,
      address: rec.thread ? { channel: rec.channel, thread: rec.thread } : { channel: rec.channel },
    };
  }

  /**
   * `laneFor`, or where the key itself says: a command's topic has had no turn, so nothing recorded its
   * lane, and one that made room for others has no record left (`forgetUnused`).
   */
  placeOf(key: ConversationId): ConversationLane | undefined {
    const lane = this.laneFor(key);
    if (lane) return lane;
    const said = laneFromLegacyKey(key, new Map(Object.entries(this.config.platforms).map(([id, p]) => [id, p.type])));
    return said && { platformId: said.platform, address: said.thread ? { channel: said.channel, thread: said.thread } : { channel: said.channel } };
  }

  /** Forget the conversation of a topic cleared away with nobody ever having spoken there. One that had a turn stays, as a × leaves it. */
  forgetUnused(ref: ConversationRef): void {
    const id = this.idForRef(ref);
    if (!this.laneFor(id)) this.releaseScheduled(id);
  }

  /**
   * The instance owning a conversation's OUTBOUND (the lane's), for reverse commands: pairing the
   * lane's address with another instance's adapter would send one platform's channel id to another.
   */
  platformFor(id: ConversationId): string | undefined {
    const state = this.conversations.get(id);
    return state?.lanePlatform ?? state?.platform;
  }

  private agentIdOf(id: ConversationId): string {
    return this.conversations.get(id)?.agentId ?? this.ownedAgent(id) ?? this.config.routing.default;
  }

  /** A plugin's topic is worked in by the agent on its record and by no other, whether or not it is in memory. */
  private ownedAgent(id: ConversationId): string | undefined {
    return this.store?.managedOf?.(id) ? this.store.boundAgent(id) : undefined;
  }

  managedDefect(id: ConversationId): ManagedTopicDefect | undefined {
    const record = this.store?.managedOf?.(id) ? this.store.recordOf(id) : undefined;
    if (!record) return undefined;
    if (record.cwd === undefined) return 'no_directory';
    return findAgent(this.config, record.agent) ? undefined : 'no_agent';
  }

  /** What `work` writes about a conversation reaches the disk whole or not at all (ConversationStore.once). */
  private keptAtOnce<T>(work: () => T): T {
    return this.store?.once ? this.store.once(work) : work();
  }

  boundAgentOf(key: ConversationId): string | undefined {
    return this.conversations.get(key)?.agentId ?? this.store?.boundAgent(key);
  }

  /** For a command that may arrive before any state: the stored binding beats routing.default after a restart. */
  private boundAgentFor(id: ConversationId, fallback: string): string {
    return this.conversations.get(id)?.agentId ?? this.store?.boundAgent(id) ?? fallback;
  }

  /** The directory the next turn runs in — the runtimes' own resolveConversationCwd, so nothing disagrees. */
  workdirOf(id: ConversationId, agentId?: string): string | undefined {
    const def = findAgent(this.config, agentId ?? this.agentIdOf(id));
    return def ? resolveConversationCwd(def, id, this.store) : undefined;
  }

  /** An address's conversation through scope and aliases: building the key is not a platform's business. */
  private idForRef(ref: ConversationRef): ConversationId {
    const scope = resolveScope(this.config, {
      platform: ref.platform,
      channel: ref.channel,
      ...(ref.thread != null ? { thread: ref.thread } : {}),
      ...(ref.space != null ? { space: ref.space } : {}),
      user: ref.user,
      kind: ref.kind,
      isBot: false,
    });
    const raw = conversationKey(scope, ref);
    return this.threadAliases.get(raw) ?? raw;
  }

  /**
   * The conversation at an address and its agent. Undefined under `per_user` (an address names no
   * single conversation). Built as `direct`: a timer has no sender and wants no speaker prefix or thread.
   */
  conversationAt(platform: string, address: ConversationAddress): { key: ConversationId; agent?: string } | undefined {
    const ref: ConversationRef = {
      platform,
      channel: address.channel,
      ...(address.thread ? { thread: address.thread } : {}),
      kind: 'direct',
      user: '',
    };
    if (resolveScope(this.config, { ...ref, isBot: false }) === 'per_user') return undefined;
    const key = this.idForRef(ref);
    const agent = this.conversations.get(key)?.agentId ?? this.store?.boundAgent(key);
    return agent !== undefined ? { key, agent } : { key };
  }

  conversationTitle(key: ConversationId): string | undefined {
    return this.store?.conversationTitle(key);
  }

  isBusy(key: ConversationId): boolean {
    const state = this.conversations.get(key);
    return state !== undefined && !state.merger.isIdle();
  }

  /** Every conversation with a turn going and where it writes, the newest first. */
  runningTurns(): RunningTurn[] {
    const out: RunningTurn[] = [];
    for (const [key, state] of this.conversations) {
      const since = state.merger.runningSince();
      const lane = this.laneOf(key);
      if (since !== undefined && lane) out.push({ key, ...lane, since });
    }
    return out.sort((a, b) => b.since - a.since);
  }

  isAsking(key: ConversationId): boolean {
    return this.hooks?.hasPendingWork?.(key) ?? false;
  }

  /** The agent's own background tasks still going here (claude-agent-acp's asyncTasks). */
  backgroundTaskCount(key: ConversationId): number {
    return this.agents.peek(key)?.backgroundTasks?.()?.tasks.length ?? 0;
  }

  /** Background work of its own still going here: something it waits for (BackgroundTask.holds), or only something it left running. */
  backgroundOf(key: ConversationId): 'awaited' | 'left' | undefined {
    const tasks = this.agents.peek(key)?.backgroundTasks?.()?.tasks ?? [];
    return tasks.some((t) => t.holds) ? 'awaited' : tasks.length > 0 ? 'left' : undefined;
  }

  /**
   * How many things will bring the agent back by itself between its turns: what it left running, and its answer to one that
   * has just ended. Undefined when nobody can tell: its harness does not say, or it does not run under this process.
   */
  backgroundLeft(key: ConversationId): number | undefined {
    const session = this.agents.peek(key);
    if (!session?.reportsBackgroundTasks?.()) return undefined;
    return this.backgroundTaskCount(key) + (atWorkUnasked(session) ? 1 : 0);
  }

  /** The agent is at work with no turn running, saying something or not yet: background work of its own woke it. */
  backgroundActive(key: ConversationId): boolean {
    return atWorkUnasked(this.agents.peek(key));
  }

  progressOf(id: ConversationId): LiveTurn | undefined {
    return this.progress.progressOf(id);
  }

  runningSince(id: ConversationId): number | undefined {
    return this.conversations.get(id)?.merger.runningSince();
  }

  statusOf(id: ConversationId): AgentStatus | undefined {
    return this.status.statusOf(id);
  }

  setModelOverride(id: ConversationId, model: string): void {
    const state = this.conversations.get(id);
    if (state) state.modelOverride = model;
  }

  clearModelOverride(id: ConversationId): void {
    const state = this.conversations.get(id);
    if (state) state.modelOverride = undefined;
  }

  /** Drop the context snapshot and the status strip together: both describe the context just discarded. */
  private forgetUsage(id: ConversationId, state: ConversationState): void {
    state.lastUsage = undefined;
    state.lastCost = undefined;
    state.turnStarted = false;
    state.turnCompleted = false;
    this.status.reset(id);
  }

  // ───────────────────────────── reverse commands ─────────────────────────────

  /**
   * Validate a reverse-command token and return the lane it writes to. ⚠️ Security boundary: the
   * token is conversation-scoped (no expiry) and an override (`--channel`) has no channel-level
   * authorization, by design (cross-channel reports); the mitigation is `access.allowFrom`.
   */
  resolveAddress(token: string, override?: ConversationAddress): ConversationAddress {
    const id = this.tokens.conversationFor(token);
    if (!id) throw new Error('invalid session token');
    if (override) return override;
    const lane = this.laneOf(id);
    if (!lane) {
      throw new Error('this conversation has not run a turn yet; cannot locate a channel');
    }
    return lane.address;
  }

  conversationForToken(token: string): ConversationId | undefined {
    return this.tokens.conversationFor(token);
  }

  listChannels(opts: { platform?: string; query?: string; limit: number; currentKey?: ConversationId }): ListChannelsResult {
    return this.recorder.listChannels(opts);
  }

  // ───────────────────────────── platform lookups by address ─────────────────────────────

  /** Where the conversation at an address works; the agent is named only when one is bound. */
  workdirForRef(ref: ConversationRef): ConversationWorkdir | undefined {
    const id = this.idForRef(ref);
    const bound = this.boundAgentFor(id, '');
    const def = findAgent(this.config, bound || this.config.routing.default);
    if (!def) return undefined;
    const host = agentPlaceOf(def);
    const canFork = bound ? this.modelCatalog.canFork(def.id) : undefined;
    const reconnect = bound !== '' && this.turns.reconnectable(id) === 'yes';
    return {
      path: resolveConversationCwd(def, id, this.store),
      ...(host ? { host } : {}),
      ...(bound
        ? { agent: { id: def.id, harness: def.harness, ...(canFork !== undefined ? { canFork } : {}), ...(reconnect ? { reconnect } : {}) } }
        : {}),
    };
  }

  /** Gateway-plugin ownership metadata for the conversation at `ref`, if any. */
  managedForRef(ref: ConversationRef): ManagedTopicRecord | undefined {
    return this.store?.managedOf(this.idForRef(ref));
  }

  /** Which agents a new topic could still be given; closed once its agent has a session, or with one agent. */
  agentCatalogForRef(ref: ConversationRef): AgentCatalog | undefined {
    if (this.config.agents.length < 2) return undefined;
    const id = this.idForRef(ref);
    const bound = this.boundAgentFor(id, '');
    const current = bound || resolveAgent(this.config, routeInputFromRef(ref)).agentId;
    if (this.store?.agentSession(id, current) !== undefined) return undefined;
    return agentCatalog(agentGroups(this.config.agents), current, {
      agentChosen: Boolean(bound),
      cwdChosen: this.store?.conversationCwd(id) !== undefined,
    });
  }

  /** Bind a new/empty topic's agent and working directory in one step; never adds prompt text. */
  setupTopicForRef(ref: ConversationRef, opts: { agent?: string; cwd?: string; dryRun?: boolean }): TopicSetupResult {
    const id = this.idForRef(ref);
    const prevAgent = this.boundAgentFor(id, resolveAgent(this.config, routeInputFromRef(ref)).agentId);
    const targetAgent = opts.agent ?? prevAgent;
    const def = findAgent(this.config, targetAgent);
    if (!def) return { ok: false, error: `No agent "${targetAgent}" is configured.` };
    const validated = this.validateTopicSetup(id, targetAgent, Boolean(def.host), opts);
    if (!validated.ok) return validated;
    const crossHostClear = this.isCrossHostSwitch(prevAgent, def, opts);
    if (opts.dryRun) {
      const cwd = validated.cwd ?? (crossHostClear ? resolveAgentCwd(def) : resolveConversationCwd(def, id, this.store));
      return { ok: true, agent: targetAgent, cwd };
    }
    const prevState = this.conversations.get(id);
    const prevAgentId = prevState?.agentId;
    const prevStoreAgent = this.store?.boundAgent(id);
    if (opts.agent !== undefined) {
      if (prevState && prevState.agentId !== targetAgent) {
        this.rebind(id, prevState, targetAgent, ref.platform, addressOf(ref), false);
      } else if (!prevState) {
        this.createState(id, targetAgent, ref.platform, ' (chosen at topic setup)');
      }
    }
    const wdError = this.applyTopicWorkdir(id, targetAgent, def, validated.cwd, crossHostClear);
    if (wdError !== undefined) {
      if (opts.agent !== undefined) this.rollbackAgentBind(id, prevState, prevAgentId, prevStoreAgent);
      return { ok: false, error: wdError };
    }
    return { ok: true, agent: targetAgent, cwd: resolveConversationCwd(def, id, this.store) };
  }

  private isCrossHostSwitch(prevAgent: string, def: AgentDef, opts: { agent?: string; cwd?: string }): boolean {
    if (opts.agent === undefined || opts.cwd !== undefined) return false;
    const prevDef = findAgent(this.config, prevAgent);
    return Boolean(prevDef && (prevDef.host ?? '') !== (def.host ?? ''));
  }

  private applyTopicWorkdir(
    id: ConversationId,
    targetAgent: string,
    def: AgentDef,
    cwd: string | undefined,
    crossHostClear: boolean
  ): string | undefined {
    if (cwd !== undefined) {
      const wdRes = this.controls.setWorkdir(id, targetAgent, cwd);
      if (wdRes.kind === 'failed' || wdRes.kind === 'missing') {
        return wdRes.kind === 'failed' ? wdRes.reason : `Directory does not exist: ${wdRes.path}`;
      }
      return undefined;
    } else if (crossHostClear && this.store?.conversationCwd(id) !== undefined) {
      const wdRes = this.controls.setWorkdir(id, targetAgent, resolveAgentCwd(def));
      if (wdRes.kind === 'unchanged' || wdRes.kind === 'missing') {
        this.store.setConversationCwd(id, targetAgent, undefined);
      }
    }
    return undefined;
  }

  /** Browse one level of directories for a topic's selected agent, using `/cd`'s screen format. */
  async browseWorkdirForRef(
    ref: ConversationRef,
    opts?: { agent?: string; dir?: string; atRoot?: boolean; cachedOnly?: boolean; refresh?: boolean }
  ): Promise<WorkdirBrowseResult> {
    const id = this.idForRef(ref);
    const agentId =
      opts?.agent ?? this.boundAgentFor(id, resolveAgent(this.config, routeInputFromRef(ref)).agentId);
    const def = findAgent(this.config, agentId);
    if (!def) return { ok: false, error: `No agent "${agentId}" is configured.` };
    const root = resolveAgentCwd(def);
    const current = resolveConversationCwd(def, id, this.store);
    const posixPaths = Boolean(def.host);
    const resolved = this.resolveBrowseDir(opts?.dir, opts?.atRoot ? root : current, posixPaths);
    if (!resolved.ok) return resolved;
    const targetDir = resolved.dir;
    const scan = await this.controls.scanWorkdirAt(agentId, targetDir, opts);
    if (opts?.cachedOnly && !scan.ok) return { ok: false, error: scan.reason };
    const screen = buildWorkdirScreen({
      reqId: 'launch',
      agentId,
      ...(def.host ? { host: def.host } : {}),
      root,
      current,
      browsing: targetDir,
      options: scan.ok
        ? scan.options
        : [{ path: targetDir, name: workdirBaseName(targetDir, posixPaths), root: targetDir === root }],
      truncated: scan.ok ? scan.truncated : 0,
      posixPaths,
      ...(scan.ok ? {} : { error: scan.reason }),
      ...(this.config.workdir?.sort === 'frecency' ? { order: 'frecency' as const } : {}),
    });
    return { ok: true, screen };
  }

  /** Create a subdirectory under `opts.dir` for a topic's agent and return the new directory's screen. */
  async createWorkdirForRef(
    ref: ConversationRef,
    opts: { agent?: string; dir: string; name: string }
  ): Promise<WorkdirCreateResult> {
    const id = this.idForRef(ref);
    const agentId =
      opts.agent ?? this.boundAgentFor(id, resolveAgent(this.config, routeInputFromRef(ref)).agentId);
    const def = findAgent(this.config, agentId);
    if (!def) return { ok: false, error: `No agent "${agentId}" is configured.` };
    if (this.controls.isWorkdirLocked(id, agentId)) {
      return { ok: false, error: 'Working directory cannot be changed once the session has started.' };
    }
    const resolved = this.resolveBrowseDir(opts.dir, resolveAgentCwd(def), Boolean(def.host));
    if (!resolved.ok) return resolved;
    const created = await this.controls.createWorkdir(agentId, resolved.dir, opts.name);
    if (!created.ok) return created;
    console.log(`[workdir] mkdir ${created.path} (agent ${agentId})`);
    const browsed = await this.browseWorkdirForRef(ref, { agent: agentId, dir: created.path, refresh: true });
    if (!browsed.ok) return browsed;
    return { ok: true, path: created.path, screen: browsed.screen };
  }

  private resolveBrowseDir(
    raw: string | undefined,
    fallback: string,
    isRemote: boolean
  ): { ok: true; dir: string } | { ok: false; error: string } {
    if (raw === undefined) return { ok: true, dir: fallback };
    if (/[\x00-\x1f\x7f]/.test(raw)) return { ok: false, error: 'Working directory contains invalid characters.' };
    if (/(?:^|[\\/])\.\.(?:$|[\\/])/.test(raw)) {
      return { ok: false, error: 'Working directory must be a normalized absolute path without "..".' };
    }
    if (isRemote) {
      if (!(raw.startsWith('/') || raw === '~' || raw.startsWith('~/'))) {
        return { ok: false, error: 'Working directory must be an absolute path.' };
      }
      return { ok: true, dir: raw };
    }
    if (!path.isAbsolute(raw)) return { ok: false, error: 'Working directory must be an absolute path.' };
    return { ok: true, dir: path.normalize(raw) };
  }

  private validateTopicSetup(
    id: ConversationId,
    targetAgent: string,
    isRemote: boolean,
    opts: { agent?: string; cwd?: string }
  ): { ok: true; cwd?: string } | { ok: false; error: string } {
    if (opts.agent !== undefined) {
      const refused = this.switchRefusal(id, targetAgent, `/agent ${targetAgent}`);
      if (refused !== undefined) return { ok: false, error: refused.text };
    }
    if (opts.cwd === undefined) return { ok: true };
    if (this.controls.isWorkdirLocked(id, targetAgent)) {
      return { ok: false, error: 'Working directory cannot be changed once the session has started.' };
    }
    const checked = this.validateTopicCwd(opts.cwd, isRemote);
    if (!checked.ok) return checked;
    if (!this.store) {
      return { ok: false, error: 'this deployment keeps no conversation store, so a directory cannot be remembered' };
    }
    return { ok: true, cwd: checked.cwd };
  }

  private rollbackAgentBind(
    id: ConversationId,
    prevState: ConversationState | undefined,
    prevAgentId: string | undefined,
    prevStoreAgent: string | undefined
  ): void {
    if (!prevState) this.conversations.delete(id);
    else if (prevAgentId && prevState.agentId !== prevAgentId) prevState.agentId = prevAgentId;
    if (prevStoreAgent !== undefined) this.store?.bind(id, prevStoreAgent);
    else this.store?.clear(id);
  }

  private validateTopicCwd(raw: string, isRemote: boolean): { ok: true; cwd: string } | { ok: false; error: string } {
    if (/[\x00-\x1f\x7f]/.test(raw)) return { ok: false, error: 'Working directory contains invalid characters.' };
    if (/(?:^|[\\/])\.\.(?:$|[\\/])/.test(raw)) {
      return { ok: false, error: 'Working directory must be a normalized absolute path without "..".' };
    }
    if (isRemote) {
      if (!(raw.startsWith('/') || raw === '~' || raw.startsWith('~/'))) {
        return { ok: false, error: 'Working directory must be an absolute path.' };
      }
      return { ok: true, cwd: raw };
    }
    if (!path.isAbsolute(raw)) {
      return { ok: false, error: 'Working directory must be an absolute path.' };
    }
    const normalized = path.normalize(raw);
    if (!isDirectory(normalized)) return { ok: false, error: `Directory does not exist: ${raw}` };
    return { ok: true, cwd: normalized };
  }

  /** The agent session already serving a conversation, if any; never starts one. */
  sessionForRef(ref: ConversationRef): AgentSession | undefined {
    return this.agents.peek(this.idForRef(ref));
  }

  /** Read off `reclaimState`, not `peek`: a handle outlives its reclaimed child. Absent reads as not live. */
  liveForRef(ref: ConversationRef): boolean {
    const session = this.agents.peek(this.idForRef(ref));
    return (session?.reclaimState?.() ?? 'no-child') !== 'no-child';
  }

  /**
   * The web UI's "Close idle agents": through reclaimSession, never killConversation — the page's
   * idle flags can be seconds old, and a topic that started working since must be skipped, not cut off.
   */
  reclaimIdleForRef(ref: ConversationRef): boolean {
    const id = this.idForRef(ref);
    const state = this.conversations.get(id);
    if (!state || !state.merger.isIdle()) return false;
    return this.turns.reclaimSession(id, 'closed as idle from the web UI');
  }

  /** Where an address's conversation keeps its files; nothing is started or recorded to answer. */
  workspaceForRef(ref: ConversationRef): Workspace | undefined {
    const id = this.idForRef(ref);
    const def = findAgent(this.config, this.boundAgentFor(id, resolveAgent(this.config, routeInputFromRef(ref)).agentId));
    return def ? workspaceFor(def, resolveConversationCwd(def, id, this.store)) : undefined;
  }

  /** Where turn changes snapshot for an address: the plugin's marked directory when set, otherwise the session's cwd. */
  private turnChangesWorkspaceForRef(ref: ConversationRef): Workspace | undefined {
    const id = this.idForRef(ref);
    const def = findAgent(this.config, this.boundAgentFor(id, resolveAgent(this.config, routeInputFromRef(ref)).agentId));
    if (!def) return undefined;
    const changesDir = this.store?.managedOf?.(id)?.changesDir;
    return workspaceFor(def, changesDir ? taskDirectory(def, changesDir) : resolveConversationCwd(def, id, this.store));
  }

  turnChangesStatusForRef(ref: ConversationRef, turn: number, root?: number): Promise<TurnChangeStatusResult> {
    return this.turnChanges.status(this.idForRef(ref), ref, turn, root);
  }

  turnChangesFileForRef(ref: ConversationRef, turn: number, path: string, root?: number): Promise<TurnChangeFileResult> {
    return this.turnChanges.file(this.idForRef(ref), ref, turn, path, root);
  }

  turnChangesListForRef(ref: ConversationRef): TurnChangeListResult {
    return this.turnChanges.list(this.idForRef(ref));
  }

  /** Persisted managed descendants on the same platform and channel (including topics already removed from the sidebar). */
  turnChangesStoredDescendantsForRef(ref: ConversationRef): StoredDescendantTopic[] {
    if (!this.store || !ref.thread) return [];
    const rootId = this.idForRef(ref);
    const rootRec = this.store.recordOf(rootId);
    const entries = this.store.entries();
    const byId = new Map(entries);
    const childrenByParent = buildStoredChildrenIndex(rootId, rootRec, ref, entries);
    const visited = new Set<string>([rootId]);
    const queue: string[] = [rootId];
    const out: StoredDescendantTopic[] = [];
    for (let head = 0; head < queue.length; head++) {
      const cur = queue[head]!;
      for (const nextId of childrenByParent.get(cur) ?? []) {
        if (visited.has(nextId)) continue;
        visited.add(nextId);
        queue.push(nextId);
        const rec = byId.get(nextId);
        const thread = rec?.lane?.thread;
        if (!thread || thread === ref.thread) continue;
        const title = rec.title || rec.managed?.managedTitle;
        out.push({ topicId: thread, ...(title ? { title } : {}) });
      }
    }
    return out;
  }

  turnChangesForgetForRef(ref: ConversationRef): void {
    this.turnChanges.forget(this.idForRef(ref), ref);
  }

  modelPickerForRef(ref: ConversationRef): Promise<ModelPickerList> {
    return this.controls.modelPickerForRef(ref);
  }

  /** What `agentId` offers, read the way `task-agents <id>` reads it: for a page that names an agent, not a topic. */
  async modelPickerForAgent(agentId: string): Promise<ModelPickerList> {
    if (!findAgent(this.config, agentId)) return { ok: false, agent: agentId, reason: 'none', text: `No agent "${agentId}".` };
    return this.controls.modelPickerOfLists(agentId, await this.delegation.agentLists(agentId));
  }

  chooseModelForRef(ref: ConversationRef, value: string): Promise<ModelPickerResult> {
    return this.controls.chooseModelForRef(ref, value);
  }

  optionStatusForRef(ref: ConversationRef, agent?: string): Promise<SessionOptionPeek> {
    return this.controls.optionStatusForRef(ref, agent);
  }

  optionsForRef(ref: ConversationRef): Promise<SessionOptionList> {
    return this.controls.optionsForRef(ref);
  }

  chooseOptionForRef(ref: ConversationRef, optionId: string, value: string): Promise<SessionOptionResult> {
    return this.controls.chooseOptionForRef(ref, optionId, value);
  }

  // ───────────────────────────── menus the daemon posts ─────────────────────────────

  settingRows(locale?: Locale): SettingRow[] {
    return this.commands.settingRows(locale);
  }

  settingsBoundAgent(id: ConversationId): string {
    return this.commands.settingsBoundAgent(id);
  }

  settingOptionsFor(
    id: ConversationId,
    row: SettingRow,
    ask = true,
    locale?: Locale
  ): { options: SettingOption[]; hint?: string; asking?: Promise<unknown> } {
    return this.commands.settingOptionsFor(id, row, ask, locale);
  }

  modelListLoading(agentId: string): boolean {
    return this.commands.modelListLoading(agentId);
  }

  applySetting(id: ConversationId, row: SettingRow, raw: string): SettingApplyResult {
    return this.commands.applySetting(id, row, raw);
  }

  applyModelChoice(id: ConversationId, expectAgentId: string, value: string): Promise<ModelChoiceResult> {
    return this.controls.applyModelChoice(id, expectAgentId, value);
  }

  applyEffortChoice(id: ConversationId, expectAgentId: string, value: string): Promise<EffortChoiceResult> {
    return this.controls.applyEffortChoice(id, expectAgentId, value);
  }

  applyWorkdirChoice(id: ConversationId, expectAgentId: string, path: string): WorkdirChoiceResult {
    return this.controls.applyWorkdirChoice(id, expectAgentId, path);
  }

  rewindTurn(id: ConversationId, conv: ConversationRef, turn: number): Promise<string | undefined> {
    return this.controls.rewindAndReport(id, conv, addressOf(conv), this.agentIdOf(id), turn);
  }

  scanWorkdirAt(
    agentId: string,
    dir: string,
    opts?: { readonly cachedOnly?: boolean; readonly refresh?: boolean }
  ): Promise<WorkdirScan> {
    return this.controls.scanWorkdirAt(agentId, dir, opts);
  }

  workdirChoices(agentId: string): { root: string; dirs: string[] } | undefined {
    return this.controls.workdirChoices(agentId);
  }

  warmRemoteScans(): void {
    this.controls.warmRemoteScans();
  }

  // ───────────────────────────── turns ─────────────────────────────

  dispatchTo(id: ConversationId, msg: InboundMessage): boolean {
    return this.turns.dispatchTo(id, msg);
  }

  canSteer(id: ConversationId): boolean {
    return this.turns.runner.canSteer(id);
  }

  /** Whether the turn running here has anything a person wrote in it. */
  askedByPerson(id: ConversationId): boolean {
    return this.turns.runner.askedByPerson(id);
  }

  askedByPlugin(id: ConversationId): boolean {
    return this.turns.runner.askedByPlugin(id);
  }

  scheduledTurnRunning(id: ConversationId): boolean {
    return this.turns.runner.runsScheduled(id);
  }

  currentTurnNumber(id: ConversationId): number | undefined {
    return this.turns.runner.currentTurnNumber(id);
  }

  turnsInProgress(): number {
    return this.turns.turnsInProgress();
  }

  beginDrain(): void {
    this.turns.beginDrain();
  }

  stopWithPending(key: ConversationId, reason: CallOffReason): StopResult & { calledOff: number; transcripts: number } {
    return this.turns.stopWithPending(key, reason);
  }

  stopConversation(id: ConversationId): StopOutcome {
    return this.turns.stopConversation(id);
  }

  interruptConversation(id: ConversationId): StopResult {
    return this.turns.interruptConversation(id);
  }

  recallPendingForRef(ref: ConversationRef, messageId?: string): { ok: boolean; recalled: number; content?: string } {
    const key = this.idForRef(ref);
    return this.turns.recallPending(key, messageId);
  }

  sendNowPendingForRef(ref: ConversationRef, messageId?: string, opts?: { interrupt?: boolean }): { ok: boolean; sent: number } {
    const key = this.idForRef(ref);
    return this.turns.sendNowPending(key, messageId, opts);
  }

  killConversation(id: ConversationId): KillOutcome {
    return this.turns.killConversation(id);
  }

  respawnAgents(agentIds: ReadonlySet<string>): RespawnCounts {
    return this.turns.respawnAgents(agentIds);
  }

  /** A config reload changed this agent's permission level: as after `/setting permissions.<agent>`. */
  permissionsChanged(agentId: string): void {
    this.commands.applyPermissionsLive(agentId);
  }

  /** `session.idleTimeoutMs` was replaced by a config reload: the sweeper's timer has to follow. */
  idleTimeoutChanged(): void {
    this.turns.rearmIdleSweeper();
  }

  reclaimIdleSessions(): void {
    this.turns.reclaimIdleSessions();
  }

  reclaimAfterAskTimeout(id: ConversationId): void {
    this.turns.reclaimAfterAskTimeout(id);
  }

  /** Aborts when this conversation's live agent child process ends (for reverse commands tied to it). */
  processSignal(id: ConversationId): AbortSignal | undefined {
    return this.agents.peek(id)?.processSignal?.();
  }

  retryTurn(opts: Parameters<ConversationTurns['retryTurn']>[0]): Promise<{ done: boolean; text: string }> {
    return this.turns.retryTurn(opts);
  }

  reconnect(key: ConversationId): { done: boolean; text: string } {
    return this.turns.reconnect(key);
  }

  retryRecord(retryId: string): { conversation: ConversationId; agentId: string } | undefined {
    return this.turns.retryRecord(retryId);
  }

  recoverInterruptedTurns(): number {
    return this.turns.recoverInterruptedTurns();
  }

  coolingDown(agentId: string): boolean {
    return this.turns.outcomes.coolingDown(agentId);
  }

  cooldownUntil(agentId: string): number | undefined {
    return this.turns.outcomes.cooldownUntil(agentId);
  }

  quotaReadout(): QuotaReadout | undefined {
    return this.agents.quota;
  }

  activityOf(id: ConversationId): TopicActivity | undefined {
    return this.turns.outcomes.activityOf(id);
  }

  replyOf(id: ConversationId): KeptText | undefined {
    return this.turns.outcomes.replyOf(id);
  }

  failureOf(id: ConversationId): KeptText | undefined {
    return this.turns.outcomes.failureOf(id);
  }

  recordBackgroundReply(id: ConversationId, end: { text: string; turn?: number }): void {
    this.turns.outcomes.recordBackgroundReply(id, end);
  }

  // ───────────────────────────── scheduled runs and sub-agents ─────────────────────────────

  runScheduledPrompt(opts: {
    key: ConversationId;
    platform: string;
    address: ConversationAddress;
    agentId: string;
    prompt: string;
    user?: string;
    onStart?: () => void;
  }): Promise<SoloOutcome | { refused: string }> {
    return this.delegation.runScheduledPrompt(opts);
  }

  scheduledModel(agentId: string, model: string, from: ConversationId | undefined): Promise<Resolved<string>> {
    return this.delegation.scheduledModel(agentId, model, from);
  }

  scheduledChoices(agentId: string, choice: TaskChoice, from: ConversationId | undefined): Promise<Resolved<TaskChoice>> {
    return this.delegation.scheduledChoices(agentId, choice, from);
  }

  agentLists(agentId: string): Promise<AgentLists> {
    return this.delegation.agentLists(agentId);
  }

  /** Turns in progress on `agentId` now, across every conversation. */
  runningOn(agentId: string): number {
    let n = 0;
    for (const state of this.conversations.values()) if (state.agentId === agentId && !state.merger.isIdle()) n++;
    return n;
  }

  applyScheduledModel(key: ConversationId, platform: string, agentId: string, model: string): Promise<string | undefined> {
    return this.delegation.applyScheduledModel(key, platform, agentId, model);
  }

  openScheduledConversation(opts: ScheduledConversationOptions): Promise<{
    key: ConversationId;
    address: ConversationAddress;
    ephemeral: boolean;
  }> {
    return this.delegation.openScheduledConversation(opts);
  }

  releaseScheduled(key: ConversationId): void {
    this.delegation.releaseScheduled(key);
  }

  openTask(opts: OpenTaskOptions): Promise<{ key: ConversationId; address: ConversationAddress; title: string }> {
    return this.delegation.openTask(opts);
  }

  handTo(
    key: ConversationId,
    platformId: string,
    address: ConversationAddress,
    text: string,
    header: string,
    opts: {
      queue?: boolean;
      forward?: { heading: string; text: string };
      promptText?: string;
      onPosted?: (messageId: string) => void;
    } = {}
  ): Promise<'started' | 'joined' | 'queued'> {
    return this.delegation.handTo(key, platformId, address, text, header, opts);
  }

  /** Resolve the canonical conversation key for an inbound message without mutating state. */
  conversationKeyForMessage(msg: InboundMessage): ConversationId {
    const input = routeInputFromMessage(msg);
    const rawKey = conversationKey(resolveScope(this.config, input), msg.conversation);
    return this.threadAliases.get(rawKey) ?? rawKey;
  }

  /** Open a new plugin-managed topic (primary or work) and persist its ownership + binding. */
  async openManagedTopic(opts: {
    platform: string;
    channel: string;
    under?: ConversationAddress;
    agentId: string;
    managed: ManagedTopicRecord;
    title?: string;
    cwd?: string;
    model?: string;
    effort?: string;
  }): Promise<{ key: ConversationId; platform: string; address: ConversationAddress; title: string }> {
    const adapter = this.platforms.get(opts.platform);
    if (!adapter?.capabilities.thread) {
      throw new Error(`platform instance "${opts.platform}" cannot open a topic`);
    }
    const def = findAgent(this.config, opts.agentId);
    if (!def) throw new Error(`no agent "${opts.agentId}" is configured`);
    if (def.private) throw new Error(`agent "${opts.agentId}" is private`);
    if (this.turns.draining) throw new GatewayRestarting('the gateway is restarting');

    const cwd = opts.cwd ? taskDirectory(def, opts.cwd) : resolveAgentCwd(def);
    const bare = opts.title?.trim() || opts.managed.key;
    const plainSuperAgentTitle =
      (opts.managed.pluginId === 'super-agent' && opts.managed.role === 'primary') ||
      (opts.managed.role === 'work' && isSuperAgentDutyTopic(opts.managed.pluginId, opts.managed.key));
    const name = plainSuperAgentTitle ? bare : formatLaneTitle(opts.agentId, bare);
    const opened = (
      await adapter.createThread(
        { address: { channel: opts.channel }, messageId: '' },
        name,
        opts.under ? { under: opts.under } : undefined
      )
    ).address;
    const conv = this.conversationAt(opts.platform, opened);
    if (!conv) throw new Error('the new topic does not map to a conversation under this scope');

    const lane = {
      platform: opts.platform,
      channel: opened.channel,
      ...(opened.thread ? { thread: opened.thread } : {}),
    };
    const drop = (): void => {
      this.closeManagedSession(conv.key);
      this.store?.clear(conv.key);
    };
    this.keptAtOnce(() => {
      if (this.store && !this.store.setManaged(conv.key, opts.agentId, opts.managed, lane)) {
        throw new Error('conversation is already owned by another plugin or user');
      }
      try {
        // On record before they are tried below: a gateway killed in between must not come back to a topic that
        // runs on the agent's own model.
        this.keepManagedSetup(conv.key, opts.agentId, { cwd, model: opts.model, effort: opts.effort });
        this.ensureState(conv.key, opts.platform, opts.agentId, { fresh: true });
        this.store?.setConversationTitle(conv.key, opts.agentId, name, true);
      } catch (err) {
        drop();
        throw err;
      }
    });
    try {
      adapter.workbench?.refreshWorkdir(opened);
      await this.applyManagedChoices(conv.key, opts.platform, opts.agentId, opts.model, opts.effort);
    } catch (err) {
      drop();
      throw err;
    }
    return { key: conv.key, platform: opts.platform, address: opened, title: name };
  }

  /**
   * Open a normal (non-managed) topic following manual topic creation rules: explicit agent/host/cwd/project
   * take priority; otherwise use the default ordinary agent (`resolveAgent` -> `routing.default`) and its
   * default server working directory (`resolveAgentCwd`). Disabling a plugin leaves the topic intact.
   */
  async createOrdinaryTopic(opts: {
    platform: string;
    channel: string;
    under?: ConversationAddress;
    agentId?: string;
    host?: string;
    cwd?: string;
    project?: string;
    title?: string;
    task?: string;
    source?: string;
    workId?: string;
    model?: string;
    effort?: string;
  }): Promise<{
    key: ConversationId;
    topicId: string;
    platform: string;
    address: ConversationAddress;
    link: string;
    agentId: string;
    host?: string;
    cwd: string;
    title: string;
    deliveryStatus?: 'started' | 'queued';
  }> {
    const adapter = this.platforms.get(opts.platform);
    if (!adapter?.capabilities.thread) {
      throw new Error(`platform instance "${opts.platform}" cannot open a topic`);
    }
    if (this.turns.draining) throw new GatewayRestarting('the gateway is restarting');

    const def = this.resolveOrdinaryAgent({
      platform: opts.platform,
      channel: opts.channel,
      agentId: opts.agentId,
      host: opts.host,
    });
    const dirSpec = opts.cwd?.trim() || opts.project?.trim();
    const cwd = dirSpec ? taskDirectory(def, dirSpec) : resolveAgentCwd(def);
    const title = ordinaryTopicTitle(opts.title, opts.task, def.id);
    const opened = (
      await adapter.createThread(
        { address: { channel: opts.channel }, messageId: '' },
        title,
        opts.under ? { under: opts.under } : undefined
      )
    ).address;
    const conv = this.conversationAt(opts.platform, opened);
    if (!conv) throw new Error('the new topic does not map to a conversation under this scope');

    this.keptAtOnce(() => {
      this.store?.setConversationCwd(conv.key, def.id, cwd);
      this.store?.setConversationTitle(conv.key, def.id, title, true);
      this.store?.recordLane(conv.key, def.id, opts.platform, opened, this.clock.now());
      if (opts.model) this.store?.setConversationChoice(conv.key, def.id, 'model', opts.model);
      if (opts.effort) this.store?.setConversationChoice(conv.key, def.id, 'effort', opts.effort);
      this.ensureState(conv.key, opts.platform, def.id, { fresh: true });
    });
    adapter.workbench?.refreshWorkdir(opened);

    let deliveryStatus: 'started' | 'queued' | undefined;
    const taskText = opts.task?.trim();
    if (taskText) {
      const header = formatDeliveryHeader(opts.source ?? 'plugin', opts.workId);
      const outcome = await this.delegation.handTo(conv.key, opts.platform, opened, opts.task!, header, {
        queue: true,
        promptText: `${header}\n\n${opts.task!}`,
      });
      deliveryStatus = outcome === 'queued' ? 'queued' : 'started';
    }

    const topicId = formatTarget(opts.platform, opened);
    const link = opened.thread ? `?t=${encodeURIComponent(opened.thread)}` : topicId;
    const host = agentPlaceOf(def);
    return {
      key: conv.key,
      topicId,
      platform: opts.platform,
      address: opened,
      link,
      agentId: def.id,
      ...(host ? { host } : {}),
      cwd,
      title,
      ...(deliveryStatus ? { deliveryStatus } : {}),
    };
  }

  /** Resolve a topic reference (canonical target `platform:channel[/thread]` or conversationKey) to live metadata. */
  resolveTopicTarget(ref: string): {
    key: ConversationId;
    topicId: string;
    platform: string;
    address: ConversationAddress;
    link: string;
    agentId: string;
    host?: string;
    cwd: string;
    title?: string;
    isPrivate: boolean;
  } | undefined {
    const trimmed = ref.trim();
    if (!trimmed) return undefined;

    const direct = this.resolveTopicTargetByKey(trimmed);
    if (direct) return direct;

    const parsed = this.parsePlatformTarget(trimmed);
    if (!parsed) return undefined;
    const conv = this.conversationAt(parsed.platform, parsed.address);
    if (!conv) return undefined;
    const rec = this.store?.recordOf(conv.key);
    const bound = this.boundAgentFor(conv.key, '');
    if (!rec && !bound && !this.conversations.has(conv.key)) return undefined;
    const agentId = bound || rec?.agent || resolveAgent(this.config, {
      platform: parsed.platform,
      channel: parsed.address.channel,
      user: '',
      kind: this.ordinaryRouteKind(parsed.platform),
    }).agentId;
    return this.describeTopicTarget(conv.key, parsed.platform, parsed.address, agentId, rec?.title);
  }

  private resolveTopicTargetByKey(trimmed: string) {
    const byKey = this.store?.recordOf(trimmed);
    if (byKey?.lane) {
      const address: ConversationAddress = {
        channel: byKey.lane.channel,
        ...(byKey.lane.thread ? { thread: byKey.lane.thread } : {}),
      };
      return this.describeTopicTarget(trimmed, byKey.lane.platform, address, byKey.agent, byKey.title);
    }
    const liveState = this.conversations.get(trimmed);
    const liveLane = this.laneOf(trimmed);
    if (liveState && liveLane) {
      return this.describeTopicTarget(
        trimmed,
        liveLane.platformId,
        liveLane.address,
        liveState.agentId,
        this.store?.conversationTitle(trimmed)
      );
    }
    return undefined;
  }

  private parsePlatformTarget(trimmed: string): { platform: string; address: ConversationAddress } | undefined {
    const instances = new Set(this.platforms.keys());
    try {
      const target = parseTarget(trimmed, instances);
      if (!target.platform) return undefined;
      return { platform: target.platform, address: target.address };
    } catch {
      return undefined;
    }
  }

  /** Deliver a cross-session message with explicit source attribution, always queued behind running turns. */
  async deliverToTopic(opts: {
    key: ConversationId;
    platform: string;
    address: ConversationAddress;
    text: string;
    /** What the topic's page shows in place of `text`; the agent is given `text`. */
    display?: string;
    source: string;
    workId?: string;
  }): Promise<'started' | 'queued'> {
    const header = formatDeliveryHeader(opts.source, opts.workId);
    const outcome = await this.delegation.handTo(opts.key, opts.platform, opts.address, opts.text, header, {
      queue: true,
      promptText: `${header}\n\n${opts.text}`,
      ...(opts.display ? { display: opts.display } : {}),
    });
    return outcome === 'queued' ? 'queued' : 'started';
  }

  private describeTopicTarget(
    key: ConversationId,
    platform: string,
    address: ConversationAddress,
    agentId: string,
    title?: string
  ) {
    const def = findAgent(this.config, agentId);
    const host = def ? agentPlaceOf(def) : undefined;
    const cwd = def ? resolveConversationCwd(def, key, this.store) : '';
    const topicId = formatTarget(platform, address);
    const link = address.thread ? `?t=${encodeURIComponent(address.thread)}` : topicId;
    return {
      key,
      topicId,
      platform,
      address,
      link,
      agentId,
      ...(host ? { host } : {}),
      cwd,
      ...(title ? { title } : {}),
      isPrivate: def?.private === true,
    };
  }

  private resolveOrdinaryAgent(opts: {
    platform: string;
    channel: string;
    agentId?: string;
    host?: string;
  }): AgentDef {
    const wantedAgent = opts.agentId?.trim();
    const wantedHost = opts.host?.trim();
    if (wantedAgent) {
      const def = findAgent(this.config, wantedAgent);
      if (!def) throw new Error(`no agent "${wantedAgent}" is configured`);
      if (def.private) throw new Error(`agent "${wantedAgent}" is private`);
      if (wantedHost && !agentMatchesHost(def, wantedHost)) {
        throw new Error(`agent "${wantedAgent}" is on "${agentPlaceOf(def) ?? 'local'}", not "${wantedHost}"`);
      }
      return def;
    }
    const defaultId = resolveAgent(this.config, {
      platform: opts.platform,
      channel: opts.channel,
      user: '',
      kind: this.ordinaryRouteKind(opts.platform),
    }).agentId;
    const defaultDef = findAgent(this.config, defaultId);
    if (wantedHost) {
      if (defaultDef && !defaultDef.private && agentMatchesHost(defaultDef, wantedHost)) return defaultDef;
      const matched = this.config.agents.find((a) => !a.private && agentMatchesHost(a, wantedHost));
      if (!matched) throw new Error(`no non-private agent is configured on host "${wantedHost}"`);
      return matched;
    }
    if (!defaultDef) throw new Error(`default agent "${defaultId}" is not configured`);
    if (defaultDef.private) throw new Error(`agent "${defaultId}" is private`);
    return defaultDef;
  }

  private ordinaryRouteKind(platformId: string): 'direct' | 'group' {
    return this.config.platforms[platformId]?.type === 'webui' ? 'direct' : 'group';
  }

  /**
   * Make a plugin's topic that cannot be worked in (managedDefect) what is asked for now, in its place: its name and what
   * was said there stay. What an agent did there under a wrong roof is not gone on with. It stays as it was when this fails.
   */
  async mendManagedTopic(opts: {
    key: ConversationId;
    platform: string;
    address: ConversationAddress;
    agentId: string;
    managed: ManagedTopicRecord;
    cwd?: string;
    model?: string;
    effort?: string;
  }): Promise<void> {
    const def = findAgent(this.config, opts.agentId);
    if (!def) throw new Error(`no agent "${opts.agentId}" is configured`);
    if (def.private) throw new Error(`agent "${opts.agentId}" is private`);
    if (this.turns.draining) throw new GatewayRestarting('the gateway is restarting');
    const before = this.store?.recordOf(opts.key);
    const [snapshot, managed] = [snapshotRecord(before), before?.managed];
    const cwd = opts.cwd ? taskDirectory(def, opts.cwd) : resolveAgentCwd(def);
    this.closeManagedSession(opts.key);
    try {
      this.keptAtOnce(() => {
        this.store?.setManaged(opts.key, opts.agentId, opts.managed);
        this.store?.clearAgentSessions(opts.key);
        this.keepManagedSetup(opts.key, opts.agentId, { cwd, model: opts.model, effort: opts.effort });
        this.store?.setGeneration(opts.key, opts.agentId, (snapshot?.generation ?? 0) + 1);
        this.ensureState(opts.key, opts.platform, opts.agentId, { fresh: true });
      });
      this.platforms.get(opts.platform)?.workbench?.refreshWorkdir(opts.address);
      await this.applyManagedChoices(opts.key, opts.platform, opts.agentId, opts.model, opts.effort);
    } catch (err) {
      this.closeManagedSession(opts.key);
      this.keptAtOnce(() => {
        if (managed && snapshot) this.store?.setManaged(opts.key, snapshot.agent, managed);
        if (snapshot) this.store?.restoreSessionBinding(opts.key, snapshot);
      });
      throw err;
    }
  }

  /** A plugin deleted the work tree at `root`: what the page keeps of the turns in there goes with it. */
  workTreeRemoved(ws: Workspace, root: string): void {
    void this.turnChanges.dropTree(ws, root);
  }

  /** A plugin's topic as it was asked for. The directory is kept even where it is the agent's own, which may move. */
  private keepManagedSetup(
    key: ConversationId,
    agentId: string,
    setup: { cwd?: string | undefined; model?: string | undefined; effort?: string | undefined }
  ): void {
    if (setup.cwd) {
      const moved = this.controls.setWorkdir(key, agentId, setup.cwd);
      if (moved.kind === 'missing') throw new Error(`no directory ${setup.cwd} on the machine "${agentId}" runs on`);
      if (moved.kind === 'failed') throw new Error(moved.reason);
      this.store?.setConversationCwd(key, agentId, setup.cwd);
    }
    if (setup.model) this.store?.setConversationChoice?.(key, agentId, 'model', setup.model);
    if (setup.effort) this.store?.setConversationChoice?.(key, agentId, 'effort', setup.effort);
  }

  /** Dispatch a turn into a plugin-managed topic, preserving verbatim user input or plugin attribution. */
  async sendManagedMessage(opts: {
    key: ConversationId;
    platform: string;
    address: ConversationAddress;
    agentId: string;
    text: string;
    source: 'user' | 'plugin';
    sender: string;
    pluginId: string;
    instructions?: string;
    attachments?: InboundMessage['attachments'];
    linkedFiles?: InboundMessage['linkedFiles'];
    linkedText?: string;
    messageId?: string;
    model?: string;
    effort?: string;
    queue?: boolean;
    /** Throws when the topic was closed since the send began. */
    assertOpen?: () => void;
    /** The same, asked last thing before the message goes in, which it then does under this id. */
    goesIn?: (messageId: string) => void;
  }): Promise<'started' | 'joined' | 'queued'> {
    const def = findAgent(this.config, opts.agentId);
    if (!def) throw new Error(`no agent "${opts.agentId}" is configured`);
    if (def.private) throw new Error(`agent "${opts.agentId}" is private`);
    const state = this.ensureState(opts.key, opts.platform, opts.agentId);
    if (state.agentId !== opts.agentId) {
      this.rebind(opts.key, state, opts.agentId, opts.platform, opts.address, false, false);
    }
    await this.applyManagedChoices(opts.key, opts.platform, opts.agentId, opts.model, opts.effort);
    opts.assertOpen?.();
    if (opts.source === 'plugin') {
      const pluginText = withManagedInstructions(opts.instructions, opts.text);
      return this.delegation.handTo(opts.key, opts.platform, opts.address, pluginText, `[plugin:${opts.pluginId}]`, {
        ...(opts.queue ? { queue: true } : {}),
        onPosted: (messageId) => opts.goesIn?.(messageId),
        promptText: pluginText,
      });
    }
    if (this.turns.draining && state.merger.isIdle()) throw new GatewayRestarting('the gateway is restarting');
    const busy = !state.merger.isIdle();
    const joins = !opts.queue && busy && this.turns.runner.canSteer(opts.key);
    this.turns.outcomes.personActed(opts.key);
    this.touch(opts.key);
    state.reclaimOnIdle = false;
    const msg: InboundMessage = {
      conversation: {
        platform: opts.platform,
        channel: opts.address.channel,
        ...(opts.address.thread ? { thread: opts.address.thread } : {}),
        kind: 'direct',
        user: opts.sender,
      },
      messageId: opts.messageId ?? '',
      content: withManagedInstructions(opts.instructions, opts.text),
      timestamp: this.clock.now(),
      immediate: !opts.queue,
      ...buildManagedInboundExtras(opts),
    };
    opts.goesIn?.(msg.messageId);
    if (opts.queue) state.merger.queueBehind(msg);
    else void state.merger.ingest(msg);
    return !busy ? 'started' : joins ? 'joined' : 'queued';
  }

  /** The messages of a conversation that no turn has been given yet, by their ids. */
  awaitingMessages(key: ConversationId): ReadonlySet<string> {
    return new Set(this.conversations.get(key)?.merger.awaiting().map((m) => m.messageId));
  }

  /** Whether the agent has been given the text of the turn that runs here, rather than still starting up for it. */
  isPrompted(key: ConversationId): boolean {
    return this.turns.runner.isPrompted(key);
  }

  /**
   * Release runtime resources of a managed session while keeping its persisted record and history. What waits for a
   * turn there gets none: `undelivered` when that was a message no turn had begun for, so no turn's end told of it.
   */
  closeManagedSession(key: ConversationId): { undelivered: boolean } {
    const undelivered = this.turns.closeInput(key);
    this.agents.dispose(key);
    this.releaseState(key);
    return { undelivered };
  }

  /** Stop running turns/background work and discard queued automated turns on a managed topic (B17/B18). */
  stopManagedTopic(
    key: ConversationId,
    opts?: { stopRunning?: boolean; stopBackground?: boolean; dropAll?: boolean }
  ): { stopped: boolean; discarded: number; backgroundStopped: boolean } {
    return this.turns.stopAndDiscardAutomated(key, opts);
  }

  /** Stop the active turn on an ordinary topic (equivalent to `/stop`, preserving session and history). */
  stopOrdinaryTopicTurn(key: ConversationId, actor: string) {
    const result = this.turns.stopOrdinaryTopicTurn(key, actor);
    if (result.stopped) {
      this.store?.setReconnectStalls(key, 0);
    }
    return result;
  }

  /** Whether a managed topic currently has a running turn, background work, or pending ask/sub-agent. */
  hasManagedActiveWork(key: ConversationId): boolean {
    return this.turns.hasActiveWork(key);
  }

  /**
   * Replace the underlying harness session at a turn boundary while preserving the managed topic's
   * identity (`managed`, `lane`, `title`, `cwd`, `model`, `effort`) and keeping prior `HistoryStore`
   * turns readable (B28). Rolls back to the previous binding/session ids if creating the new session fails.
   * Never sends any compaction command: compaction belongs to the harness.
   */
  async replaceManagedSession(opts: {
    key: ConversationId;
    platform: string;
    address: ConversationAddress;
    agentId?: string;
    cwd?: string;
    model?: string;
    effort?: string;
  }): Promise<{ agentId: string; generation: number; sessionId?: string }> {
    const { targetAgent, nextCwd, snapshot, nextGeneration } = this.prepareReplaceManagedSession(opts);
    const prevStateAgent = this.conversations.get(opts.key)?.agentId;
    const sameAgent = targetAgent === snapshot?.agent;
    const preservedModel = opts.model ?? (sameAgent ? snapshot?.model : undefined);
    const preservedEffort = opts.effort ?? (sameAgent ? snapshot?.effort : undefined);

    try {
      this.agents.dispose(opts.key);
      this.takenOverTurns.delete(opts.key);
      const state = this.keptAtOnce(() => {
        this.keepManagedSetup(opts.key, targetAgent, { cwd: nextCwd });
        this.stageReplacedStoreBinding(opts.key, targetAgent, snapshot?.agent, nextGeneration);
        this.keepManagedSetup(opts.key, targetAgent, { model: preservedModel, effort: preservedEffort });
        const staged = this.ensureState(opts.key, opts.platform, targetAgent);
        if (staged.agentId !== targetAgent) staged.modelOverride = undefined;
        return Object.assign(staged, { agentId: targetAgent }, this.restoredModel(opts.key, targetAgent));
      });
      if (nextCwd) this.platforms.get(opts.platform)?.workbench?.refreshWorkdir(opts.address);
      const session = this.agents.getOrCreate(opts.key, targetAgent);
      if (session.ensureSession) {
        await session.ensureSession(this.tokens.tokenFor(opts.key));
      }
      await this.applyManagedChoices(opts.key, opts.platform, targetAgent, preservedModel, preservedEffort);
      this.finalizeReplacedSession(opts.key, state);
      const sessionId = this.store?.agentSession(opts.key, targetAgent);
      return {
        agentId: targetAgent,
        generation: nextGeneration,
        ...(sessionId ? { sessionId } : {}),
      };
    } catch (err) {
      this.rollbackReplacedSession(opts.key, snapshot, prevStateAgent);
      throw err;
    }
  }

  private finalizeReplacedSession(key: ConversationId, state: ConversationState): void {
    this.turns.forgetTurns(key);
    this.progress.forget(key);
    state.headerSent = false;
    this.forgetUsage(key, state);
    this.clearRewindMarkers(key);
  }

  private rollbackReplacedSession(
    key: ConversationId,
    snapshot: ReturnType<typeof snapshotRecord>,
    prevStateAgent: string | undefined
  ): void {
    this.agents.dispose(key);
    if (snapshot) this.store?.restoreSessionBinding(key, snapshot);
    const state = this.conversations.get(key);
    if (state && prevStateAgent) state.agentId = prevStateAgent;
  }

  private prepareReplaceManagedSession(opts: {
    key: ConversationId;
    agentId?: string;
    cwd?: string;
  }): {
    targetAgent: string;
    nextCwd: string | undefined;
    snapshot: ReturnType<typeof snapshotRecord>;
    nextGeneration: number;
  } {
    if (this.turns.draining) throw new GatewayRestarting('the gateway is restarting');
    if (this.turns.hasActiveWork(opts.key)) {
      throw new Error('topic has an active turn or background work; wait for turn boundary');
    }
    const record = this.store?.recordOf?.(opts.key);
    const targetAgent = opts.agentId?.trim() || this.conversations.get(opts.key)?.agentId || record?.agent;
    if (!targetAgent) throw new Error('topic has no bound agent');
    const def = findAgent(this.config, targetAgent);
    if (!def) throw new Error(`no agent "${targetAgent}" is configured`);
    if (def.private) throw new Error(`agent "${targetAgent}" is private`);
    const nextCwd = opts.cwd ? taskDirectory(def, opts.cwd) : undefined;
    return {
      targetAgent,
      nextCwd,
      snapshot: snapshotRecord(record),
      nextGeneration: (record?.generation ?? 0) + 1,
    };
  }

  private stageReplacedStoreBinding(
    key: ConversationId,
    targetAgent: string,
    prevAgent: string | undefined,
    nextGeneration: number
  ): void {
    if (!this.store) return;
    this.store.clearAgentSessions(key);
    if (targetAgent !== prevAgent) this.store.bind(key, targetAgent);
    this.store.setGeneration(key, targetAgent, nextGeneration);
  }

  private async applyManagedChoices(
    key: ConversationId,
    platform: string,
    agentId: string,
    model?: string,
    effort?: string
  ): Promise<void> {
    if (model) {
      const why = await this.delegation.applyScheduledModel(key, platform, agentId, model);
      if (why) throw new Error(why);
      this.store?.setConversationChoice?.(key, agentId, 'model', model);
    }
    if (effort) {
      const set = await this.controls.applyEffortChoice(key, agentId, effort);
      if (set.kind !== 'applied') {
        throw new Error(`effort "${effort}" on "${agentId}": ${effortChoiceText(set, localeOf(this.config))}`);
      }
    }
  }

  // ───────────────────────────── reset and shutdown ─────────────────────────────

  /**
   * `/new`: dispose the child and forget EVERY agent's session id, so the next message starts fresh
   * even after a restart. The binding, directory and model/effort choices are kept (keepSetup).
   */
  resetConversation(id: ConversationId, opts?: { keepRewindMarkers?: boolean }): void {
    // Not read off in-memory state alone: `/cd` and `/new` can arrive before a conversation has any.
    const agentId = this.conversations.get(id)?.agentId ?? this.store?.boundAgent(id);
    // Read before clear(): the generation must survive the reset it counts.
    const generation = (this.store?.conversationGeneration?.(id) ?? 0) + 1;
    const putSetupBack = this.keepSetup(id, agentId);
    this.agents.dispose(id);
    this.takenOverTurns.delete(id);
    this.keptAtOnce(() => {
      this.store?.clear(id);
      if (!agentId) return;
      putSetupBack();
      this.store?.bind(id, agentId);
      this.store?.setGeneration?.(id, agentId, generation);
    });
    this.turns.forgetTurns(id);
    this.progress.forget(id);
    const state = this.conversations.get(id);
    if (state) {
      state.headerSent = false;
      this.forgetUsage(id, state);
    }
    if (!opts?.keepRewindMarkers) this.clearRewindMarkers(id);
    this.hooks?.onConversationEnded?.(id);
  }

  private clearRewindMarkers(id: ConversationId): void {
    const lane = this.laneFor(id);
    if (lane) this.platforms.get(lane.platformId)?.workbench?.clearRewindTurns?.(lane.address);
  }

  /**
   * How a conversation is set up (directory, model, effort), as opposed to what was said: survives `/new`. So does
   * the name of a plugin's topic, which says what the topic is for.
   */
  private keepSetup(id: ConversationId, agentId: string | undefined): () => void {
    const store = this.store;
    if (!store || !agentId) return () => {};
    const cwd = store.conversationCwd(id);
    const model = store.conversationChoice?.(id, agentId, 'model');
    const effort = store.conversationChoice?.(id, agentId, 'effort');
    const managed = store.managedOf?.(id);
    const lane = store.recordOf?.(id)?.lane;
    const title = managed && store.conversationTitle(id);
    const pinned = store.titlePinned?.(id);
    return () => {
      if (managed) store.setManaged(id, agentId, managed, lane);
      else store.bind(id, agentId);
      if (title) store.setConversationTitle(id, agentId, title, pinned);
      if (cwd) store.setConversationCwd(id, agentId, cwd);
      if (model) store.setConversationChoice?.(id, agentId, 'model', model);
      if (effort) store.setConversationChoice?.(id, agentId, 'effort', effort);
    };
  }

  /**
   * A restart (daemon/handover.ts): let go of every conversation's agent that can outlive this
   * process, instead of stopping it with the rest in dispose() — idle, or in a turn the agent can go
   * on with under the next process (ConversationTurns.turnSurvivesRestart) — and keep, for that
   * process, everything sent here that no agent has yet (carriedInbox): a turn whose prompt never
   * reached its agent goes with it. Before dispose(), after the drain. `flushed` settles once the
   * turns handed over have put their output so far on screen.
   */
  handOver(): { handed: HandedOverConversation[]; flushed: Promise<unknown> } {
    this.handingOff = true;
    const handed: HandedOverConversation[] = [];
    const flushes: Promise<void>[] = [];
    for (const [key, state] of this.conversations) {
      const session = this.agents.peek(key);
      const unsent = state.merger.runningSince() !== undefined && session?.turnNotStarted?.() === true;
      if (unsent) {
        const told = session?.letGoOfTurnStart?.();
        if (told) flushes.push(told);
        // Not cut off: it runs again under the next process (restoreInbox), so no "interrupted" notice.
        this.store?.setInFlight(key, undefined);
      }
      state.merger.handOff(unsent);
      const token = this.tokens.tokenOf(key);
      if (!token || (this.isBusy(key) && !this.turns.turnSurvivesRestart(key))) continue;
      const out = this.agents.handOver?.(key);
      if (!out) continue;
      const { flushed, inTurn, ...agent } = out;
      if (flushed) flushes.push(flushed);
      handed.push({ conversationId: key, agentId: state.agentId, token, agent, ...(inTurn ? { inTurn: true } : {}) });
    }
    return { handed, flushed: Promise.allSettled(flushes) };
  }

  /**
   * What every conversation was sent that no agent has yet, for the next process (handover.ts
   * `inbox`): read after the platforms stop, so a message that came in while this process was
   * letting go is in it too.
   */
  carriedInbox(): CarriedConversation[] {
    const out: CarriedConversation[] = [];
    for (const [key, state] of this.conversations) {
      const input = state.merger.carried();
      if (input) out.push({ conversationId: key, agentId: state.agentId, input });
    }
    return out;
  }

  /**
   * The next process's half of carriedInbox, once the platforms are up and after the turns taken
   * over have been queued (resumeTakenOverTurns), which go first. Delivered to whoever answers the
   * conversation now, where its lane says — or, for one first seen while that process let go, where
   * its messages say.
   */
  restoreInbox(inbox: readonly CarriedConversation[]): number {
    let n = 0;
    for (const c of inbox) {
      const id = c.conversationId as ConversationId;
      // A conversation first seen while the last process let go has no lane on record: its messages name it.
      const first = c.input.queued[0] ?? c.input.held[0] ?? c.input.solo[0]?.[0];
      const lane = this.laneFor(id) ?? (first ? { platformId: first.conversation.platform, address: addressOf(first.conversation) } : undefined);
      const count = c.input.held.length + c.input.queued.length + c.input.solo.length;
      if (!lane) {
        console.warn(`[handover] ${id}: ${count} message(s) carried over, but the conversation has no lane on record; dropped`);
        continue;
      }
      const agentId = this.boundAgentOf(id) ?? c.agentId;
      const state = this.ensureState(id, lane.platformId, agentId, { opener: 'carried over a restart' });
      state.lane ??= lane.address;
      state.lanePlatform ??= lane.platformId;
      state.reclaimOnIdle = false;
      this.touch(id);
      console.log(`[handover] ${id}: ${count} carried over to "${state.agentId}" (${c.input.queued.length} message(s), ${c.input.solo.length} solo turn(s), ${c.input.held.length} kept)`);
      state.merger.restore(c.input);
      n++;
    }
    return n;
  }

  /**
   * The next process's half: carry on with the agents the previous one handed over, each in the
   * conversation it served, writing its background output where its last turn wrote. One whose
   * conversation is bound to another agent now, or has no lane on record, is not taken back.
   */
  takeBack(handed: readonly HandedOverConversation[]): number {
    let n = 0;
    for (const h of handed) {
      const id = h.conversationId as ConversationId;
      const lane = this.laneFor(id);
      if (!lane || this.boundAgentOf(id) !== h.agentId) continue;
      if (!this.agents.takeBack?.(id, h.agentId, h.agent)) continue;
      const state = this.conversations.get(id) ?? this.createState(id, h.agentId, lane.platformId, ' (taken back after a restart)');
      state.lane ??= lane.address;
      state.lanePlatform ??= lane.platformId;
      this.tokens.adopt(id, h.token);
      if (this.agents.peek(id)?.runsOldDefinition?.() === true) {
        state.respawnOnIdle = true;
        console.log(`[handover] ${id}: "${h.agentId}" was redefined; it finishes what it is on, then restarts on its new definition`);
      }
      this.turns.watchSession(id);
      if (h.inTurn && this.agents.peek(id)?.takesOverTurn?.() === true) {
        // Not a turn the last process never finished (recoverInterruptedTurns): this one goes on.
        this.store?.setInFlight(id, undefined);
        this.takenOverTurns.add(id);
      }
      n++;
    }
    return n;
  }

  /**
   * Once the platforms are up: run, in each conversation taken back mid-turn, the turn that waits
   * for the answer to the prompt the previous process sent — a reconnect turn, which sends nothing
   * of its own (AcpSession.startTakeover). After recoverInterruptedTurns.
   */
  resumeTakenOverTurns(): number {
    let n = 0;
    const ids = [...this.takenOverTurns];
    this.takenOverTurns.clear();
    for (const id of ids) {
      const lane = this.laneFor(id);
      const agentId = this.boundAgentOf(id);
      if (!lane || !agentId) continue;
      console.log(`[handover] ${id}: carrying on with the turn "${agentId}" was in`);
      this.turns.enqueueReconnect(id, lane.platformId, lane.address, agentId);
      n++;
    }
    return n;
  }

  /** Shutdown: stop the sweeper, release all mergers and agent sessions. */
  dispose(): void {
    this.turns.stopIdleSweeper();
    this.status.dispose();
    this.turns.outcomes.dispose();
    this.progress.dispose();
    for (const key of [...this.conversations.keys()]) {
      this.releaseState(key);
      this.agents.dispose(key);
    }
  }

  /**
   * Clear all runtime state for one conversation (releaseScheduled and dispose only; idle reclaim
   * keeps it). Does not dispose the agent — the caller's job.
   */
  private releaseState(id: ConversationId): void {
    this.conversations.delete(id);
    this.tokens.release(id);
    this.progress.forget(id);
    this.turns.release(id);
    this.status.forget(id);
    this.agents.quota?.forget(id);
  }

  /** The quota hub, seen per conversation: through the agent bound to it now. */
  private statusQuota(hub: QuotaReadout): StatusQuota {
    const def = (id: ConversationId): AgentDef | undefined => findAgent(this.config, this.agentIdOf(id));
    return {
      of: (id, now) => {
        const d = def(id);
        return d ? hub.view(d, id, now) : undefined;
      },
      sourceOf: (id) => {
        const d = def(id);
        return d ? hub.sourceOf(d) : undefined;
      },
      subscribe: (listener) => hub.subscribe(listener),
    };
  }
}

/**
 * An explicit `/name` is consumed, so the agent gets a clean prompt; `bare` is set when nothing
 * (no text, no attachment) followed it.
 */
function stripAgentPrefix(choice: AgentChoice, msg: InboundMessage): { msg: InboundMessage; bare?: string } {
  if (!choice.explicit) return { msg };
  const parsed = parseTextCommand(msg.content);
  const bare = parsed && !parsed.rest && !(msg.attachments?.length ?? 0) ? parsed.name : undefined;
  return { msg: { ...msg, content: parsed?.rest ?? '' }, ...(bare !== undefined ? { bare } : {}) };
}

function snapshotRecord(record: ConversationRecord | undefined):
  | {
      agent: string;
      agentSessions: Record<string, string>;
      generation?: number;
      cwd?: string;
      model?: string;
      effort?: string;
    }
  | undefined {
  if (!record) return undefined;
  return {
    agent: record.agent,
    agentSessions: { ...record.agentSessions },
    ...(record.generation !== undefined ? { generation: record.generation } : {}),
    ...(record.cwd !== undefined ? { cwd: record.cwd } : {}),
    ...(record.model !== undefined ? { model: record.model } : {}),
    ...(record.effort !== undefined ? { effort: record.effort } : {}),
  };
}

function ordinaryTopicTitle(explicit: string | undefined, task: string | undefined, fallback: string): string {
  const direct = explicit?.trim();
  if (direct) return direct;
  const firstLine = task?.trim().split(/\r?\n/, 1)[0]?.trim();
  if (!firstLine) return fallback;
  return firstLine.length > 60 ? `${firstLine.slice(0, 57)}...` : firstLine;
}

function formatDeliveryHeader(source: string, workId?: string): string {
  const cleanSource = source.trim() || 'plugin';
  const cleanWork = workId?.trim();
  return cleanWork ? `[from: ${cleanSource} | work: ${cleanWork}]` : `[from: ${cleanSource}]`;
}

function agentMatchesHost(def: AgentDef, wantedHost: string): boolean {
  const place = agentPlaceOf(def);
  if (place === wantedHost || def.host === wantedHost) return true;
  return wantedHost === 'local' && !def.host;
}

function buildStoredChildrenIndex(
  rootId: string,
  rootRec: ConversationRecord | undefined,
  ref: ConversationRef,
  entries: readonly (readonly [string, ConversationRecord])[],
): Map<string, string[]> {
  const childrenByParent = new Map<string, string[]>();
  const addEdge = (parentId: string, childId: string): void => {
    if (parentId === childId) return;
    let list = childrenByParent.get(parentId);
    if (!list) {
      list = [];
      childrenByParent.set(parentId, list);
    }
    list.push(childId);
  };
  const rootScope =
    rootRec?.managed?.scopeId && (rootRec.managed.role === 'primary' || rootRec.managed.purpose === 'manager')
      ? `${rootRec.managed.pluginId}:${rootRec.managed.scopeId}`
      : undefined;
  for (const [id, rec] of entries) {
    const lane = rec.lane;
    if (!lane || lane.platform !== ref.platform || lane.channel !== ref.channel || !lane.thread) continue;
    if (rec.managed?.parentTopicId) {
      addEdge(rec.managed.parentTopicId, id);
    } else if (rootScope && rec.managed?.scopeId && `${rec.managed.pluginId}:${rec.managed.scopeId}` === rootScope) {
      addEdge(rootId, id);
    }
  }
  return childrenByParent;
}
