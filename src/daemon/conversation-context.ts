import type { Config } from '../config/schema.js';
import type { ConversationAddress, ConversationRef } from '../core/conversation.js';
import type { InboundMerger } from '../core/inbound-merger.js';
import type { SettingOption, SettingRow } from '../core/settings.js';
import type { WorkdirOption } from '../core/workdir-menu.js';
import type { AgentGroup } from '../core/agent-menu.js';
import type { RewindMenuTurn } from '../core/rewind-menu.js';
import type { HistoryStore } from '../history/store.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import type {
  AgentCommand,
  AgentElicitation,
  AgentHandoffAction,
  AgentPermissionRequest,
  ConversationId,
  EffortSelector,
  ElicitAnswer,
  InboundMessage,
  ModelSelector,
  PermissionAnswer,
  TurnUsage,
} from '../types.js';
import type { AgentFactory, AgentUsage } from './agent.js';
import type { runAgyCliCommand } from './agy-cli.js';
import type { ConversationStore, ManagedTopicDefect } from './conversation-store.js';
import type { SessionTokenRegistry } from './conversation-token-registry.js';
import type { ModelCatalog } from './model-catalog.js';
import type { StatusBoard } from './status-board.js';
import type { TurnChanges } from './turn-changes.js';
import type { TurnProgressBoard } from './turn-progress.js';
import type { TurnEnd } from './turn-runner.js';
import type { Introduction, PersonWords, WordsOf } from './turn-senders.js';
import type { WorkdirUsageStore } from './workdir-usage.js';

/** All per-conversation runtime state; the reverse-command token lives in SessionTokenRegistry. */
export interface ConversationState {
  merger: InboundMerger;
  /** Bumped by an accepted message, a turn's end and a reverse command (a background job reporting in). */
  lastActivityAt: number;
  /** The sticky binding: changed only by an explicit `/name`, never re-resolved by a plain message. */
  agentId: string;
  modelOverride?: string;
  reclaimOnIdle?: boolean;
  /** A reload changed this agent mid-turn: drop the session once idle. Unlike reclaimOnIdle, a new message does not cancel it. */
  respawnOnIdle?: boolean;
  /** Instance of the most recently routed message (a shared-scope conversation may hop instances). */
  platform: string;
  /** Where the last turn ran; never cleared, so between-turn output, titles and reverse commands still land. */
  lane?: ConversationAddress;
  lanePlatform?: string;
  headerSent?: boolean;
  lastUsage?: AgentUsage;
  /** Kept apart from lastUsage: only the snapshot tied to a finished result carries a cost. */
  lastCost?: { amount: number; currency: string };
  /** A message has been forwarded to the agent under the current binding (locks workdir even before a session id lands). */
  turnStarted?: boolean;
  /** A turn ended normally under the current binding: tells `/context`'s "not yet" from "never". */
  turnCompleted?: boolean;
}

/** Why what waits on the person was called off, as the log says it; a card has words of its own for each (daemon-menus.ts `CALL_OFF_NOTES`). */
export type CallOffReason =
  | 'stopped'
  | 'interrupted'
  | 'rewound'
  | 'agent process ended'
  | 'context cleared'
  | 'stopped from the topic that opened it'
  | 'stopped from the iteration page'
  | 'its job is over'
  | 'its conversation is cleared'
  | 'its check is called off'
  | 'the iteration moved on'
  | 'its iteration is deleted';

export interface ConversationClock {
  now(): number;
  schedule(fn: () => void, ms: number): () => void;
}

export interface ConversationLane {
  address: ConversationAddress;
  platformId: string;
}

/** A conversation with a turn going, since when (epoch ms). */
export interface RunningTurn extends ConversationLane {
  key: ConversationId;
  since: number;
}

export interface SwitchRefusal {
  text: string;
  handoff?: AgentHandoffAction;
}

/**
 * What the registry asks of the daemon. The registry resolves WHAT is on offer; the daemon owns
 * buttons, pending questions, voice and sub-agents. Every hook is optional (tests wire none).
 */
export interface ConversationHooks {
  onAvailableCommands?(id: ConversationId, agentId: string, cmds: AgentCommand[]): void;
  onElicitRequest?(
    id: ConversationId,
    platform: PlatformAdapter,
    address: ConversationAddress,
    request: AgentElicitation,
    withdrawn?: AbortSignal
  ): Promise<ElicitAnswer>;
  onPermissionRequest?(
    id: ConversationId,
    platform: PlatformAdapter,
    address: ConversationAddress,
    request: AgentPermissionRequest,
    withdrawn?: AbortSignal
  ): Promise<PermissionAnswer>;
  onPickerRequest?(id: ConversationId, agentId: string, msg: InboundMessage): void;
  onSkillsRequest?(id: ConversationId, agentId: string, msg: InboundMessage): void;
  onModelMenuRequest?(id: ConversationId, agentId: string, msg: InboundMessage, selector: ModelSelector): void;
  onEffortMenuRequest?(id: ConversationId, agentId: string, msg: InboundMessage, selector: EffortSelector): void;
  /** A person's `/model` took: a daily task's topic stops applying its own model (survives a restart). */
  onModelSet?(id: ConversationId): void;
  /** The agent took messages into a turn it began by itself, whose end is not told: nothing more is heard of them. */
  onAnsweredApart?(id: ConversationId, messageIds: readonly string[]): void;
  /** Fired after `/new` resets a conversation so plugins tracking per-conversation resources can clean up. */
  onConversationEnded?(id: ConversationId): void;
  onReloadRequest?(): Promise<string>;
  onSettingMenuRequest?(
    id: ConversationId,
    msg: InboundMessage,
    menu: {
      rows: SettingRow[];
      open?: { row: SettingRow; options: SettingOption[]; hint?: string };
      /** The open model row's list is being asked for; redraw the level when this settles. */
      asking?: Promise<unknown>;
    }
  ): void;
  onWorkdirMenuRequest?(
    id: ConversationId,
    agentId: string,
    conv: ConversationRef,
    menu: {
      options: WorkdirOption[];
      current: string;
      truncated: number;
      root?: string;
      browsing?: string;
      host?: string;
      posixPaths?: boolean;
    }
  ): void;
  onAgentMenuRequest?(id: ConversationId, msg: InboundMessage, menu: { groups: AgentGroup[]; current: string | undefined }): void;
  onRewindMenuRequest?(id: ConversationId, conv: ConversationRef, turns: RewindMenuTurn[]): void;
  offlinePlaces?(): ReadonlySet<string>;
  /** Work held outside a turn (a blocked `ask`). A query, not pin/unpin: a leaked pin would keep a child forever. */
  hasPendingWork?(id: ConversationId): boolean;
  /**
   * Placed in route() past access, gate and daemon commands but before the merger, which would cancel the asking turn.
   * `asMessage` sends the words to the agent after all: held for a question still being posted, which it then took back.
   */
  answerPendingAsk?(id: ConversationId, text: string, asMessage?: () => void): boolean;
  cancelPendingAsks?(id: ConversationId, reason: CallOffReason): number;
  takeVoice?(id: ConversationId, msg: InboundMessage): boolean;
  supersedeVoice?(id: ConversationId): number;
  supersedeProposals?(id: ConversationId): void;
  retireWorkdirMenus?(id: ConversationId): void;
  cancelPendingVoice?(id: ConversationId, reason: string): number;
  stopSubAgents?(id: ConversationId): number;
  hasActiveSubAgents?(id: ConversationId): boolean;
  onScheduleSetting?(id: ConversationId, msg: InboundMessage, args: string[], canMenu: boolean): void;
  scheduleSummary?(): string | undefined;
  onDelegationSettingChanged?(): void;
  onNeedsPerson?(id: ConversationId): void;
  onTurnStopped?(id: ConversationId): void;
  /** The agent's own background tasks here have all ended (a sub-agent's held end may be news now). */
  onBackgroundSettled?(id: ConversationId): void;
  /** An out-of-turn follow-up burst finished normally on this conversation. */
  onFollowUpEnd?(id: ConversationId, end: { text: string; turn?: number }): void;
  onPersonWords?(id: ConversationId, words: PersonWords): void;
  /** Somebody asked for the turn the agent has here (ConversationTurns.reconnect). */
  onReconnect?(id: ConversationId): void;
  /** What a person or another agent says here goes to the agent with something before it (an iteration's main topic that was cleared). The library and the chat keep their own words. */
  introduce?(id: ConversationId, says: string, of: WordsOf): Introduction | undefined;
  /** A turn of the agent's is over, the person's or one of its own: what it used. Before the conversation reads as idle. */
  onTurnUsage?(id: ConversationId, used: TurnUsage): void;
  /** First visible output (text, tool, media, compaction) arrived on an in-flight turn. */
  onTurnOutput?(id: ConversationId): void;
  /** `/new` or `/clear` was typed and is done. True: this conversation's directory is not the person's to pick, so no menu asks. */
  onContextCleared?(id: ConversationId): boolean;
  onCooldownOver?(agentId: string): void;
  onCooldownChange?(agentId: string): void;
  /** Why no agent may start in this conversation any more, for the person; undefined where one may. Asked wherever one would be. */
  overIn?(id: ConversationId): string | undefined;
  /** What a person wrote in such a conversation, in place of a turn. */
  onWroteInOver?(id: ConversationId, words: PersonWords): void;
  /** The topic's name says what it is for (an iteration's): the namer finds none for it, also after a `/clear` that took the one on record. */
  keepsName?(id: ConversationId): boolean;
  /** A turn began running on this conversation. */
  onTurnStarted?(id: ConversationId): void;
  /** A turn finished (done, failed, or stopped) on this conversation. */
  onTurnEnded?(id: ConversationId, end: TurnEnd): void;
  /** Why automated (non-human) turns/steers/continues must not execute here (B18); undefined when allowed. */
  refusesAutomatedTurn?(id: ConversationId): string | undefined;
  /** True when automatic idle session reclaim must stay off (e.g. human takeover, B17/B18). */
  keepsFromReclaim?(id: ConversationId): boolean;
}

/**
 * The registry's view handed to each collaborator: its dependencies, the one state table, and the
 * lookups over it. Collaborators reach each other only through this or through the peers they are
 * constructed with, never through ConversationRegistry itself.
 */
export interface ConversationContext {
  readonly config: Config;
  readonly platforms: Map<string, PlatformAdapter>;
  readonly agents: AgentFactory;
  readonly clock: ConversationClock;
  readonly hooks: ConversationHooks | undefined;
  readonly store: ConversationStore | undefined;
  readonly history: HistoryStore | undefined;
  readonly workdirUsage: WorkdirUsageStore | undefined;
  readonly runHarnessCli: typeof runAgyCliCommand;
  readonly conversations: Map<ConversationId, ConversationState>;
  readonly tokens: SessionTokenRegistry;
  readonly status: StatusBoard;
  readonly progress: TurnProgressBoard;
  readonly modelCatalog: ModelCatalog;
  readonly turnChanges: TurnChanges;
  laneOf(id: ConversationId): ConversationLane | undefined;
  laneFor(id: ConversationId): ConversationLane | undefined;
  agentIdOf(id: ConversationId): string;
  managedDefect(id: ConversationId): ManagedTopicDefect | undefined;
  tellDefect(id: ConversationId, platformId: string, address: ConversationAddress): void;
  boundAgentOf(id: ConversationId): string | undefined;
  boundAgentFor(id: ConversationId, fallback: string): string;
  workdirOf(id: ConversationId, agentId?: string): string | undefined;
  idForRef(ref: ConversationRef): ConversationId;
  conversationAt(platform: string, address: ConversationAddress): { key: ConversationId; agent?: string } | undefined;
  ensureState(key: ConversationId, platform: string, agentId: string, opts?: { fresh?: boolean; opener?: string }): ConversationState;
  releaseState(id: ConversationId): void;
  touch(id: ConversationId): void;
  forgetUsage(id: ConversationId, state: ConversationState): void;
  isBusy(key: ConversationId): boolean;
  adoptThread(id: ConversationId, address: ConversationAddress, platformId: string): void;
  switchRefusal(
    key: ConversationId,
    agentId: string,
    wantedCommand?: string,
    conv?: ConversationRef
  ): SwitchRefusal | undefined;
  rebind(
    key: ConversationId,
    state: ConversationState,
    agentId: string,
    platformId: string,
    address: ConversationAddress,
    announce?: boolean
  ): string;
  chooseAgent(key: ConversationId, agentId: string, conv: ConversationRef): SwitchRefusal;
  resetConversation(id: ConversationId, opts?: { keepRewindMarkers?: boolean }): void;
}
