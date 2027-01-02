import { agentDisplayName, findAgent } from '../config/schema.js';
import { localeOf, type Locale } from '../core/i18n/index.js';
import { tRuntime } from '../core/i18n/runtime.js';
import { addressOf, type ConversationAddress, type ConversationRef } from '../core/conversation.js';
import { InboundMerger, quoteMessages, stopInputNote } from '../core/inbound-merger.js';
import { formatLaneTitle } from '../core/lane-title.js';
import { fallbackTitle } from '../core/title-namer.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import type { BackgroundTasksView, ConversationId, InboundMessage, PendingQueueItem, ToolEvent } from '../types.js';
import { atWorkUnasked, CLOSED_BEFORE_DONE, TurnFailure } from './agent.js';
import { resolveAgentCwd } from './agent-common.js';
import type { RespawnCounts } from './config-reload.js';
import type { CallOffReason, ConversationContext, ConversationLane, ConversationState } from './conversation-context.js';
import type { ConversationControls } from './conversation-controls.js';
import type { ConversationHistory } from './conversation-history.js';
import { deliveryIdOf, FailedInputs, type RetryRecord } from './failed-input.js';
import { beginSkillTurn, recordToolUse } from './skill-usage.js';
import { TurnOutcomes } from './turn-outcomes.js';
import { statusLive } from './turn-progress.js';
import {
  TurnRunner,
  type TurnEnd,
  type TurnRunnerDeps,
} from './turn-runner.js';
import { CONTINUE_SENDER, GATEWAY_SENDERS, isPersons, RECONNECT_SENDER, SCHEDULED_SENDER } from './turn-senders.js';

/** What `/stop` found; `background` is what the merger cannot see (AgentSession.stopBackground). */
export type StopOutcome = 'running' | 'collecting' | 'background' | 'idle';

/** Distinct sentences per outcome: a stop that says the same for "stopped" and "nothing" is not trusted. */
const STOP_ACK: Record<StopOutcome, string> = {
  running: '⏹ Stopped. The reply above is as far as it got — the conversation is kept, so just send the next message.',
  collecting: '⏹ Stopped before the turn started. Nothing reached the agent.',
  background:
    '⏹ Stopped the background work. The conversation is kept, so just send the next message.',
  idle: 'Nothing is running here.',
};

const STOP_ACK_QUESTION = '⏹ Called off the question above. Nothing else was running.';
const STOP_ACK_VOICE = '⏹ Called off the voice transcript — nothing was sent. Nothing else was running.';

/** A stop's report: InboundMerger.interrupt's, with `background` added. */
export interface StopResult {
  outcome: StopOutcome;
  kept: InboundMessage[];
  dropped: InboundMessage[];
}

export type KillOutcome = StopOutcome | 'no-child' | 'unresumable';

function killAck(outcome: KillOutcome, locale: Locale = 'en'): string {
  switch (outcome) {
    case 'running':
      return tRuntime(locale, 'killAckRunning');
    case 'collecting':
      return tRuntime(locale, 'killAckCollecting');
    case 'background':
      return tRuntime(locale, 'killAckBackground');
    case 'idle':
      return tRuntime(locale, 'killAckIdle');
    case 'no-child':
      return tRuntime(locale, 'killAckNoChild');
    case 'unresumable':
      return tRuntime(locale, 'killAckUnresumable');
    default: {
      const _exhaustive: never = outcome;
      return _exhaustive;
    }
  }
}

export function withInputNote(
  ack: string,
  kept: readonly InboundMessage[],
  dropped: readonly InboundMessage[],
  locale: Locale = 'en'
): string {
  const note = stopInputNote(kept, dropped, locale);
  return note ? `${ack}\n${note}` : ack;
}

function stopAck(outcome: StopOutcome, locale: Locale = 'en'): string {
  if (locale === 'zh-CN') {
    switch (outcome) {
      case 'running':
        return tRuntime(locale, 'stopAckRunning');
      case 'collecting':
        return tRuntime(locale, 'stopAckCollecting');
      case 'background':
        return tRuntime(locale, 'stopAckBackground');
      case 'idle':
        return tRuntime(locale, 'stopAckIdle');
    }
  }
  return STOP_ACK[outcome];
}

function stopHead(outcome: StopOutcome, calledOff: number, transcripts: number, also: string, locale: Locale = 'en'): string {
  const ackQ = locale === 'zh-CN' ? tRuntime(locale, 'stopAckQuestion') : STOP_ACK_QUESTION;
  const ackV = locale === 'zh-CN' ? tRuntime(locale, 'stopAckVoice') : STOP_ACK_VOICE;
  const ack = stopAck(outcome, locale);
  if (outcome === 'idle' && calledOff > 0) return also ? `${ackQ}\n⏹ Stopped ${also}.` : ackQ;
  if (outcome === 'idle' && transcripts > 0) return also ? `${ackV}\n⏹ Stopped ${also}.` : ackV;
  if (outcome === 'idle' && also) return `⏹ Stopped the ${also}. Their conversations are kept — a message in one carries on from it.`;
  return also ? `${ack}\n⏹ Also stopped the ${also}.` : ack;
}

const SWEEP_INTERVAL_MS = 60_000;

/** A background task nobody has heard from for this long is logged (and still left running). */
export const BACKGROUND_QUIET_WARN_MS = 6 * 60 * 60_000;

/**
 * How long a reload's respawn waits after the last background task ended before it ends the child:
 * Claude Code answers a finished task with a turn of its own (a follow-up), and that must not be cut
 * off before it has had time to begin. Checked again while a follow-up is rendering.
 */
export const RESPAWN_AFTER_BACKGROUND_MS = 120_000;

/**
 * How turns run: each conversation's merger and the TurnRunner behind it, delivery into the merger,
 * `/stop` and `/kill`, the restart drain, idle reclaim, and the retries and continues after a failure.
 */
export class ConversationTurns {
  readonly runner: TurnRunner;
  readonly outcomes: TurnOutcomes;
  readonly failedInputs: FailedInputs;
  private cancelSweep: (() => void) | null = null;
  /** Said once per conversation, not every sweep. */
  private readonly unresumableWarned = new Set<ConversationId>();
  /** Said once per stretch of background work, not every sweep. */
  private readonly backgroundKeptWarned = new Set<ConversationId>();
  /** Background task ids already logged as quiet (BACKGROUND_QUIET_WARN_MS). */
  private readonly quietTasksWarned = new Set<string>();
  /** A reload's respawn waiting for background work to end (RESPAWN_AFTER_BACKGROUND_MS). */
  private readonly respawnChecks = new Map<ConversationId, () => void>();
  /** Turns between recordTurnStart and recordTurnEnd: a follow-up's tools must not revive the strip. */
  private readonly liveTurns = new Set<ConversationId>();
  /** The mergers of managed sessions that were closed (closeInput). */
  private readonly closedInputs = new WeakSet<InboundMerger>();
  private drainingNow = false;

  constructor(
    private readonly ctx: ConversationContext,
    private readonly controls: ConversationControls,
    private readonly history: ConversationHistory
  ) {
    this.failedInputs = new FailedInputs({ scheduled: SCHEDULED_SENDER, continued: CONTINUE_SENDER, reconnect: RECONNECT_SENDER }, (notice) => {
      const adapter = ctx.platforms.get(notice.platformId);
      if (!adapter?.capabilities.editButtons) return;
      void adapter
        .editButtons(notice.ref, notice.text, [])
        .catch((e) => console.warn('[retry] could not take the buttons off a ❌ notice:', e instanceof Error ? e.message : e));
    });
    this.runner = new TurnRunner(ctx.config, ctx.platforms, ctx.agents, ctx.clock, this.runnerDeps(), ctx.hooks);
    this.outcomes = new TurnOutcomes({
      config: ctx.config,
      clock: ctx.clock,
      platforms: ctx.platforms,
      store: ctx.store,
      // laneFor, not laneOf: after a restart an interrupted turn's notice must reach a lane not yet in memory.
      laneOf: (id) => ctx.laneFor(id),
      agentIdOf: (id) => ctx.boundAgentOf(id) ?? ctx.agentIdOf(id),
      runContinue: (id, text) => this.runContinue(id, text),
      onNeedsPerson: (id) => ctx.hooks?.onNeedsPerson?.(id),
      onStopped: (id) => ctx.hooks?.onTurnStopped?.(id),
      onCooldownOver: (agentId) => ctx.hooks?.onCooldownOver?.(agentId),
      onCooldownChange: (agentId) => ctx.hooks?.onCooldownChange?.(agentId),
      onUnseenEnd: (id, agentId, began) => {
        const session = ctx.store?.agentSession(id, agentId);
        // Without one the agent was never handed anything.
        if (session) ctx.hooks?.onTurnUsage?.(id, { session, subagents: 0, unseen: began });
      },
      onInterruptedTopicGone: (id) => {
        this.history.closeOpenTurns(id, { outcome: 'restart', at: ctx.clock.now() });
      },
      onInterruptedFailed: (id, end) => {
        const detail = end.kind === 'failed' ? (end.error instanceof Error ? end.error.message : String(end.error)) : undefined;
        this.history.closeOpenTurns(id, { outcome: 'failed', at: ctx.clock.now(), ...(detail ? { detail } : {}) });
        ctx.hooks?.onTurnEnded?.(id, end);
      },
    });
  }

  private get locale(): Locale {
    return localeOf(this.ctx.config);
  }

  /** Only what TurnRunner needs, never the registry itself (no circular dependency). */
  private runnerDeps(): TurnRunnerDeps {
    const ctx = this.ctx;
    return {
      tokenFor: (id) => ctx.tokens.tokenFor(id),
      agentIdOf: (id) => ctx.agentIdOf(id),
      getModelOverride: (id) => ctx.conversations.get(id)?.modelOverride,
      getWorkdir: (id) => ctx.workdirOf(id),
      recordUsage: (id, usage) => {
        const state = ctx.conversations.get(id);
        if (!state) return;
        state.lastUsage = usage;
        if (usage.cost) state.lastCost = usage.cost;
        ctx.status.usage(id, usage);
      },
      recordTurnUsage: (id, used) => ctx.hooks?.onTurnUsage?.(id, used),
      recordModel: (id, model) => ctx.status.model(id, model),
      // The footer's level drops `default`; the strip's switch shows it, so it reads the session's selector.
      recordEffort: (id, effort) => ctx.status.effort(id, ctx.agents.peek(id)?.effortSelector?.()?.current ?? effort),
      recordOptions: (id, options) => ctx.status.options(id, options),
      recordPlan: (id, steps) => ctx.status.plan(id, steps),
      recordGoal: (id, goal) => ctx.status.goal(id, goal),
      recordCompaction: (id, tokens) => ctx.status.compacted(id, tokens),
      recordTool: (id, evt) => this.recordTool(id, evt),
      onToolActivity: (id, activeCount, finished) => {
        ctx.conversations.get(id)?.merger.setActiveTools(activeCount, finished);
      },
      recordTurnComplete: (id) => {
        const state = ctx.conversations.get(id);
        if (state) state.turnCompleted = true;
        ctx.status.settled(id);
      },
      setLane: (id, address, platformId) => {
        const state = ctx.conversations.get(id);
        if (state) {
          state.lane = address;
          state.lanePlatform = platformId;
        }
        // Persisted once per turn: `fleetherd channels` lists it, and memory dies with the process.
        ctx.store?.recordLane?.(id, ctx.agentIdOf(id), platformId, address, ctx.clock.now());
      },
      followUpTarget: (id) => ctx.laneOf(id),
      recordBackgroundTasks: (id, view) => this.backgroundTasksChanged(id, view),
      subagentRuns: (id, call) =>
        (ctx.agents.peek(id)?.backgroundTasks?.()?.tasks ?? []).some((t) => t.kind === 'agent' && t.toolCallId === call),
      touch: (id) => ctx.touch(id),
      adoptThread: (id, address, platformId) => ctx.adoptThread(id, address, platformId),
      nameConversation: (id, seed) => this.controls.nameConversation(id, seed),
      recordTurnStart: (id, reconnect) => {
        ctx.progress.started(id);
        this.liveTurns.add(id);
        this.showLive(id);
        this.outcomes.turnStarted(id, reconnect);
        ctx.status.turn(id, true);
        ctx.hooks?.onTurnStarted?.(id);
      },
      recordTurnProgress: (id) => {
        ctx.store?.setReconnectStalls(id, 0);
      },
      recordTurnEnd: (id, end, alone) => {
        ctx.status.turn(id, false);
        this.recordTurnEnd(id, end, alone);
      },
      recordFollowUpEnd: (id, end) => ctx.hooks?.onFollowUpEnd?.(id, end),
      recordPersonWords: (id, words) => ctx.hooks?.onPersonWords?.(id, words),
      takeUndelivered: (id) => this.failedInputs.take(id),
      keepFailedInput: (id, failure) => this.failedInputs.failed(id, failure),
      failureNoticeSent: (retryId, notice) => this.failedInputs.noticeSent(retryId, notice),
      recordHistory: (id, event) => this.history.record(id, event),
      beginHistoryTurn: (id, start) => this.history.beginTurn(id, start),
      endHistoryTurn: (turnId, end) => this.history.endTurn(turnId, end),
      canRewindTurn: (id, turnSeq) => this.history.canRewindTurn(id, turnSeq),
      // `start` refuses a platform with no `attachTurnChanges`, so every chat platform skips it.
      turnChangesStart: (id, ref, platform, address) => ctx.turnChanges.start(id, ref, platform, address),
      turnChangesToolStart: (handle, id, ref, platform, address, input) =>
        ctx.turnChanges.observeToolStart(handle, { id, ref, platform, address }, input),
      turnChangesToolFinish: (handle, id, ref, platform, address, input) =>
        ctx.turnChanges.observeToolFinish(handle, { id, ref, platform, address }, input),
      turnChangesEnd: (handle) => ctx.turnChanges.finish(handle),
    };
  }

  private recordTurnEnd(id: ConversationId, end: TurnEnd, alone: boolean): void {
    this.liveTurns.delete(id);
    this.ctx.status.live(id, undefined);
    if (end.kind !== 'failed') this.failedInputs.ended(id, alone);
    this.outcomes.turnEnded(id, end);
    this.ctx.hooks?.onTurnEnded?.(id, end);
  }

  private recordTool(id: ConversationId, evt: ToolEvent): void {
    this.ctx.progress.tool(id, evt);
    this.showLive(id);
    recordToolUse(id, this.ctx.agentIdOf(id), evt);
  }

  /** The turn's progress onto the status strip (StatusBoard throttles it). */
  private showLive(id: ConversationId): void {
    const turn = this.liveTurns.has(id) ? this.ctx.progress.progressOf(id) : undefined;
    if (turn) this.ctx.status.live(id, statusLive(turn));
  }

  /**
   * A plugin closed this conversation: a turn that is going ends here and now, and nothing its merger still holds
   * starts another. Told now, not as the agent unwinds: by then the topic may be open again, and the end would be
   * taken for that of the turn it is in. True when a message was waiting and no turn had begun for it.
   */
  closeInput(id: ConversationId): boolean {
    const merger = this.ctx.conversations.get(id)?.merger;
    if (!merger) return false;
    this.closedInputs.add(merger);
    const waiting = merger.discardMatching(() => true) > 0 || merger.runningSince() !== undefined;
    if (!this.liveTurns.delete(id)) return waiting;
    this.outcomes.turnEnded(id, { kind: 'stopped' });
    this.ctx.hooks?.onTurnEnded?.(id, { kind: 'failed', error: new TurnFailure(CLOSED_BEFORE_DONE, 'other') });
    return false;
  }

  /** Whatever starts a turn, a message kept over a restart too: nobody works in a plugin's topic without its directory or its agent. */
  private cannotWork(id: ConversationId, batch: readonly InboundMessage[]): boolean {
    if (!this.ctx.managedDefect(id)) return false;
    const last = batch.filter((m) => !GATEWAY_SENDERS.has(m.conversation.user)).at(-1);
    if (last) this.ctx.tellDefect(id, last.conversation.platform, { channel: last.conversation.channel, ...(last.conversation.thread ? { thread: last.conversation.thread } : {}) });
    else console.log(`[conversation] ${id}: no turn for ${batch.length} message(s): ${this.ctx.managedDefect(id)}`);
    return true;
  }

  /** A plugin's topic is worked in by the agent on its record, which the plugin may have changed since the last turn. */
  private followRecord(id: ConversationId): void {
    const { store } = this.ctx;
    const state = this.ctx.conversations.get(id);
    const agent = store?.managedOf?.(id) ? store.boundAgent(id) : undefined;
    if (!state || !agent || state.agentId === agent) return;
    this.ctx.rebind(id, state, agent, state.platform, state.lane ?? { channel: '' }, false);
  }

  buildMerger(conversationId: ConversationId): InboundMerger {
    const ctx = this.ctx;
    const merger: InboundMerger = new InboundMerger(
      {
        mergeWindowMs: ctx.config.inbound.mergeWindowMs,
        maxMergeWindowMs: ctx.config.inbound.maxMergeWindowMs,
        reactions: ctx.config.inbound.reactions,
        reactionsEnabled: ctx.config.display.reactions.enabled,
        steerDelayMs: Math.min(3_000, ctx.config.inbound.mergeWindowMs * 2),
      },
      {
        now: ctx.clock.now,
        schedule: ctx.clock.schedule,
        // Resolved at call time: a shared-scope conversation's platform may change after the merger is built.
        addReaction: (ref, emoji) => this.adapterFor(conversationId).addReaction(ref, emoji),
        runTurn: async (batch, signal) => {
          if (this.closedInputs.has(merger) || this.refusesTurn(conversationId, batch) || this.cannotWork(conversationId, batch)) return 'refused';
          const effective = this.filterAutomatedBatch(conversationId, batch);
          if (effective.length === 0) return 'refused';
          this.followRecord(conversationId);
          beginSkillTurn(conversationId, ctx.agentIdOf(conversationId), effective);
          return this.runner.runTurn(conversationId, effective, signal, () => this.closedInputs.has(merger));
        },
        isWhole: (msg) => ctx.platforms.get(msg.conversation.platform)?.capabilities.wholeMessages === true,
        unsentInput: () => {
          const input = this.runner.unsentInput(conversationId);
          return input && this.failedInputs.unsent(input);
        },
        steer: (batch) => {
          const effective = this.filterAutomatedBatch(conversationId, batch);
          if (effective.length === 0 || this.closedInputs.has(merger)) return Promise.resolve('refused' as const);
          return this.runner.steer(conversationId, effective).then((outcome) => {
            if (outcome === 'detached') ctx.hooks?.onAnsweredApart?.(conversationId, effective.map((m) => m.messageId));
            return outcome;
          });
        },
        canSteer: () => this.runner.canSteer(conversationId),
        onPendingChange: (items) => this.pushPendingQueue(conversationId, items),
        onPendingDeliver: (msgs) => this.notifyPendingDelivered(conversationId, msgs),
        abortTurn: () => {
          // Every cancel passes here: a question left on screen would pin the child and read the next message as its answer.
          ctx.hooks?.cancelPendingAsks?.(conversationId, 'interrupted');
          ctx.agents.getOrCreate(conversationId, ctx.agentIdOf(conversationId)).abort();
        },
        // Idle starts when the turn ends, not when the message arrived: a long task is never reclaimed mid-run.
        onIdle: () => {
          ctx.touch(conversationId);
          const state = ctx.conversations.get(conversationId);
          if (state?.reclaimOnIdle) {
            state.reclaimOnIdle = false;
            this.reclaimSession(conversationId, 'ask timed out (1h)');
          }
          if (state?.respawnOnIdle && this.backgroundRunning(conversationId) === 0) {
            if (atWorkUnasked(ctx.agents.peek(conversationId))) {
              this.scheduleRespawnCheck(conversationId);
              return;
            }
            state.respawnOnIdle = false;
            ctx.agents.dispose(conversationId);
            console.log(`[reload] ${conversationId}: turn over — agent "${state.agentId}" restarts on its new definition with the next message`);
          }
        },
      }
    );
    return merger;
  }

  /**
   * The INBOUND instance's adapter (`state.platform`, not the lane): the merger's reactions mark the
   * user's own message, and under `scope: shared` that may be another platform than the lane's.
   */
  private adapterFor(id: ConversationId): PlatformAdapter {
    const pid = this.ctx.conversations.get(id)?.platform;
    const adapter = pid ? this.ctx.platforms.get(pid) : undefined;
    if (!adapter) {
      throw new Error(`cannot resolve a platform adapter for conversation ${id} (platform=${pid ?? 'unknown'})`);
    }
    return adapter;
  }

  private pushPendingQueue(id: ConversationId, items: readonly PendingQueueItem[]): void {
    const lane = this.ctx.laneOf(id);
    if (!lane) return;
    try {
      this.ctx.platforms.get(lane.platformId)?.presence?.setPendingQueue(lane.address, items);
    } catch (e) {
      console.warn('[conversation] failed to push pending queue:', e instanceof Error ? e.message : e);
    }
  }

  private notifyPendingDelivered(id: ConversationId, msgs: readonly InboundMessage[]): void {
    const lane = this.ctx.laneOf(id);
    if (!lane || msgs.length === 0) return;
    const ids = msgs.map((m) => m.messageId).filter(Boolean);
    if (ids.length === 0) return;
    try {
      this.ctx.platforms.get(lane.platformId)?.presence?.markPendingDelivered(lane.address, ids);
    } catch (e) {
      console.warn('[conversation] failed to mark pending delivered:', e instanceof Error ? e.message : e);
    }
  }

  // ───────────────────────────── delivery ─────────────────────────────

  /** The end of route(): the message goes to the agent. Also where a deferred passthrough lands. */
  forward(key: ConversationId, state: ConversationState, msg: InboundMessage, opts?: { transcript?: boolean }): void {
    state.turnStarted = true;
    this.sendHeader(state, msg);
    // Typing is how a transcript or a sub-agent card is corrected: the one not tapped must not go later.
    if (!opts?.transcript) this.ctx.hooks?.supersedeVoice?.(key);
    this.ctx.hooks?.supersedeProposals?.(key);
    this.ctx.hooks?.retireWorkdirMenus?.(key);
    state.reclaimOnIdle = false;
    void state.merger.ingest(msg);
  }

  /**
   * A message in a conversation no agent may start in (ConversationHooks.overIn), answered without one;
   * a recording once it is words. `/stop` and `/kill` go through: a turn from before may still run.
   */
  turnedAway(key: ConversationId, msg: InboundMessage, opts?: { transcript?: boolean }): boolean {
    if (this.ctx.hooks?.overIn?.(key) === undefined || /^\/(stop|kill)(@\S+)?$/.test(msg.content.trim())) return false;
    if (this.takesVoice(key, msg, opts)) return true;
    return true;
  }

  /** The same for whatever else would start a turn there: a message kept over a restart, a sub-agent's report, a continue. Not a turn that is with its agent already. */
  private refusesTurn(key: ConversationId, batch: readonly InboundMessage[]): boolean {
    if (this.ctx.hooks?.overIn?.(key) === undefined || batch.every((m) => m.conversation.user === RECONNECT_SENDER)) return false;
    console.log(`[conversation] ${key}: no turn for ${batch.length} message(s), nobody works here any more`);
    return true;
  }

  /** Execution-time B18 gate: drop automated messages when the topic is paused, taken over, terminated, or under pause-all. */
  private filterAutomatedBatch(key: ConversationId, batch: InboundMessage[]): InboundMessage[] {
    const reason = this.ctx.hooks?.refusesAutomatedTurn?.(key);
    if (reason === undefined) return batch;
    const kept = batch.filter((m) => isPersons(m) || m.conversation.user === RECONNECT_SENDER);
    if (kept.length !== batch.length) {
      console.log(`[conversation] ${key}: dropped ${batch.length - kept.length} automated message(s) at execution (${reason})`);
    }
    return kept;
  }

  /** Offer a message for transcription; never a transcript itself. */
  takesVoice(key: ConversationId, msg: InboundMessage, opts?: { transcript?: boolean }): boolean {
    if (opts?.transcript) return false;
    return this.ctx.hooks?.takeVoice?.(key, msg) ?? false;
  }

  /** Straight to a known conversation (a picker click), bypassing routing; false once it is gone. */
  dispatchTo(id: ConversationId, msg: InboundMessage): boolean {
    const state = this.ctx.conversations.get(id);
    if (!state) return false;
    state.turnStarted = true;
    this.ctx.hooks?.retireWorkdirMenus?.(id);
    state.platform = msg.conversation.platform;
    state.reclaimOnIdle = false;
    void state.merger.ingest(msg);
    return true;
  }

  /** The once-per-conversation `🤖 <harness>` bubble, sent on receipt and only past every gate. */
  private sendHeader(state: ConversationState, msg: InboundMessage): void {
    if (!this.ctx.config.display.header.enabled || state.headerSent) return;
    // Mark before sending: two messages in one merge window would otherwise both send it.
    state.headerSent = true;
    const name = agentDisplayName(findAgent(this.ctx.config, state.agentId), state.agentId);
    void this.ctx.platforms
      .get(msg.conversation.platform)
      ?.sendMessage(addressOf(msg.conversation), `🤖 ${name}`)
      .catch((e) => console.warn('[conversation] failed to send header:', e instanceof Error ? e.message : e));
  }

  // ───────────────────────────── `/recall` and `/sendnow` ─────────────────────────────

  recallAndReport(key: ConversationId, conv: ConversationRef, all: boolean): string {
    const state = this.ctx.conversations.get(key);
    const recalled = state ? state.merger.recall({ all }) : [];
    if (recalled.length === 0) return tRuntime(this.locale, 'recallEmpty');
    console.log(`[conversation] ${key} /recall by ${conv.platform}:${conv.user} → ${recalled.length} message(s)`);
    const head =
      recalled.length === 1
        ? tRuntime(this.locale, 'recallSingle')
        : tRuntime(this.locale, 'recallMultiple', { count: recalled.length });
    return [head, ...quoteMessages(recalled, this.locale)].join('\n');
  }

  sendNowAndReport(key: ConversationId, conv: ConversationRef): string {
    const state = this.ctx.conversations.get(key);
    if (!state) return tRuntime(this.locale, 'sendNowEmpty');
    const pending = state.merger.pendingItems();
    if (pending.length === 0) return tRuntime(this.locale, 'sendNowEmpty');
    if (!this.runner.canSteer(key)) return tRuntime(this.locale, 'sendNowUnsupported');
    const sent = state.merger.sendNow();
    if (sent.length === 0) return tRuntime(this.locale, 'sendNowUnsupported');
    console.log(`[conversation] ${key} /sendnow by ${conv.platform}:${conv.user} → ${sent.length} message(s)`);
    return sent.length === 1
      ? tRuntime(this.locale, 'sendNowSentSingle')
      : tRuntime(this.locale, 'sendNowSentMultiple', { count: sent.length });
  }

  recallPending(key: ConversationId, messageId?: string): { ok: boolean; recalled: number; content?: string } {
    const state = this.ctx.conversations.get(key);
    if (!state) return { ok: false, recalled: 0 };
    const removed = state.merger.recall(messageId ? { messageId } : {});
    if (removed.length === 0) return { ok: false, recalled: 0 };
    const content = removed.length === 1 ? removed[0]!.content : undefined;
    return { ok: true, recalled: removed.length, ...(content !== undefined ? { content } : {}) };
  }

  sendNowPending(key: ConversationId, messageId?: string, opts?: { interrupt?: boolean }): { ok: boolean; sent: number } {
    const state = this.ctx.conversations.get(key);
    if (!state) return { ok: false, sent: 0 };
    const promoted = state.merger.sendNow(messageId, opts);
    if (opts?.interrupt && promoted.length > 0) {
      this.outcomes.personActed(key);
      this.ctx.hooks?.cancelPendingAsks?.(key, 'interrupted');
    }
    return { ok: promoted.length > 0, sent: promoted.length };
  }

  // ───────────────────────────── `/stop` and `/kill` ─────────────────────────────

  /** `/stop`: questions and transcripts first (so "nothing is running" is never untrue), then the turn and side questions. */
  stopAndReport(key: ConversationId, conv: ConversationRef): string {
    const ack = this.stopTurnAndReport(key, conv);
    const asides = this.ctx.agents.peek(key)?.stopSideQuestions?.() ?? 0;
    if (asides === 0) return ack;
    const what = asides === 1 ? 'the side question' : `${asides} side questions`;
    return ack === STOP_ACK.idle ? `⏹ Stopped ${what}.` : `${ack}\n⏹ Also stopped ${what}.`;
  }

  /** Equivalent to `/stop` on an ordinary topic, returning structured outcome for `topics.stop`. */
  stopOrdinaryTopicTurn(
    key: ConversationId,
    actor: string
  ): {
    readonly stopped: boolean;
    readonly outcome: StopOutcome;
    readonly calledOff: number;
    readonly transcripts: number;
    readonly subAgentsStopped: number;
    readonly sideQuestionsStopped: number;
  } {
    const { outcome, calledOff, transcripts, kept, dropped } = this.stopWithPending(key, 'stopped');
    const subAgentsStopped = this.ctx.hooks?.stopSubAgents?.(key) ?? 0;
    const sideQuestionsStopped = this.ctx.agents.peek(key)?.stopSideQuestions?.() ?? 0;
    const stopped =
      outcome !== 'idle' || calledOff > 0 || transcripts > 0 || subAgentsStopped > 0 || sideQuestionsStopped > 0;
    console.log(
      `[conversation] ${key} topics.stop by ${actor} → ${outcome}${subAgentsStopped ? ` (+${subAgentsStopped} sub-agent(s))` : ''}` +
        `${sideQuestionsStopped ? ` (+${sideQuestionsStopped} side question(s))` : ''}` +
        `${kept.length ? `, ${kept.length} message(s) kept` : ''}${dropped.length ? `, ${dropped.length} dropped` : ''}`
    );
    return { stopped, outcome, calledOff, transcripts, subAgentsStopped, sideQuestionsStopped };
  }

  private stopTurnAndReport(key: ConversationId, conv: ConversationRef): string {
    const { outcome, calledOff, transcripts, kept, dropped } = this.stopWithPending(key, 'stopped');
    // A /super turn ends once it hands the work out; stopping it must reach the sub-agents too.
    const subs = this.ctx.hooks?.stopSubAgents?.(key) ?? 0;
    console.log(
      `[conversation] ${key} /stop by ${conv.platform}:${conv.user} → ${outcome}${subs ? ` (+${subs} sub-agent(s))` : ''}` +
        `${kept.length ? `, ${kept.length} message(s) kept` : ''}${dropped.length ? `, ${dropped.length} dropped` : ''}`
    );
    const also = subs ? `${subs} sub-agent${subs === 1 ? '' : 's'} it started` : '';
    return withInputNote(stopHead(outcome, calledOff, transcripts, also, this.locale), kept, dropped, this.locale);
  }

  /** What `/stop` does, silently; public for Delegation.stopOpened, which must leave no question live either. */
  stopWithPending(key: ConversationId, reason: CallOffReason): StopResult & { calledOff: number; transcripts: number } {
    const calledOff = this.ctx.hooks?.cancelPendingAsks?.(key, reason) ?? 0;
    // Transcripts are called off, not kept: nobody has approved those words yet.
    const transcripts = this.ctx.hooks?.cancelPendingVoice?.(key, reason) ?? 0;
    return { ...this.interruptConversation(key), calledOff, transcripts };
  }

  killAndReport(key: ConversationId, conv: ConversationRef): string {
    const { outcome, kept, dropped } = this.killWithInput(key);
    console.log(`[conversation] ${key} /kill by ${conv.platform}:${conv.user} → ${outcome}`);
    return withInputNote(killAck(outcome, this.locale), kept, dropped, this.locale);
  }

  /** Cancel the running turn, keeping context, session ids, binding and child; says what was kept in the lane. */
  stopConversation(id: ConversationId): StopOutcome {
    const { outcome, kept, dropped } = this.interruptConversation(id);
    this.sayInputNote(id, kept, dropped);
    return outcome;
  }

  /**
   * stopConversation without saying anything. Never through agents.getOrCreate: building a session
   * to stop it is backwards. Background output is asked about only when the merger has nothing.
   */
  interruptConversation(id: ConversationId): StopResult {
    this.outcomes.personActed(id);
    const state = this.ctx.conversations.get(id);
    if (!state) return { outcome: 'idle', kept: [], dropped: [] };
    const report = state.merger.interrupt();
    if (report.outcome !== 'idle') return report;
    return { ...report, outcome: this.ctx.agents.peek(id)?.stopBackground?.() ? 'background' : 'idle' };
  }

  /**
   * Stop running work and purge queued automated messages on a managed topic (B17/B18).
   * Unlike `interruptConversation`, always stops background tasks & side questions even when a turn was running,
   * and discards automated backlog without discarding human-typed messages.
   */
  stopAndDiscardAutomated(
    id: ConversationId,
    opts?: { stopRunning?: boolean; stopBackground?: boolean; dropAll?: boolean }
  ): { stopped: boolean; discarded: number; backgroundStopped: boolean } {
    const predicate = opts?.dropAll ? () => true : (m: InboundMessage) => !isPersons(m);
    const state = this.ctx.conversations.get(id);
    let discarded = state ? state.merger.discardMatching(predicate) : 0;
    let stopped = false;
    if (opts?.stopRunning !== false && state && !state.merger.isIdle()) {
      this.ctx.hooks?.cancelPendingAsks?.(id, 'stopped');
      const report = state.merger.interrupt();
      stopped = report.outcome !== 'idle';
      discarded += state.merger.discardMatching(predicate);
    }
    const backgroundStopped = opts?.stopBackground !== false ? this.stopSessionBackground(id) : false;
    return { stopped, discarded, backgroundStopped };
  }

  private stopSessionBackground(id: ConversationId): boolean {
    const session = this.ctx.agents.peek(id);
    const bg = session?.stopBackground?.() === true;
    const side = (session?.stopSideQuestions?.() ?? 0) > 0;
    const subs = (this.ctx.hooks?.stopSubAgents?.(id) ?? 0) > 0;
    return bg || side || subs;
  }

  /** Whether this conversation has any running turn, background work, or pending ask/sub-agent (B28). */
  hasActiveWork(id: ConversationId): boolean {
    const state = this.ctx.conversations.get(id);
    if (state && !state.merger.isIdle()) return true;
    const session = this.ctx.agents.peek(id);
    if (this.backgroundRunning(id) > 0 || session?.backgroundActive?.() === true) return true;
    if (this.ctx.hooks?.hasPendingWork?.(id) || this.ctx.hooks?.hasActiveSubAgents?.(id)) return true;
    return false;
  }

  private sayInputNote(id: ConversationId, kept: readonly InboundMessage[], dropped: readonly InboundMessage[]): void {
    const note = stopInputNote(kept, dropped, this.locale);
    const lane = this.ctx.laneOf(id);
    if (!note || !lane) return;
    void this.ctx.platforms
      .get(lane.platformId)
      ?.sendMessage(lane.address, note)
      .catch((e) => console.warn('[conversation] failed to say what a stop kept:', e instanceof Error ? e.message : e));
  }

  /** `/kill`: end the agent process, keeping everything that identifies the conversation. */
  killConversation(id: ConversationId): KillOutcome {
    const { outcome, kept, dropped } = this.killWithInput(id);
    this.sayInputNote(id, kept, dropped);
    return outcome;
  }

  /**
   * The order matters: a refusal touches nothing; questions go with the process; the merger is
   * interrupted BEFORE the child (else it marks the turn ✅ and respawns for the backlog); dispose
   * the SESSION, not the factory, so the handle and its `/model` choice survive.
   */
  private killWithInput(id: ConversationId): { outcome: KillOutcome; kept: InboundMessage[]; dropped: InboundMessage[] } {
    const session = this.ctx.agents.peek(id);
    const reclaim = session?.reclaimState?.() ?? 'no-child';
    if (!session || reclaim === 'no-child') return { outcome: 'no-child', kept: [], dropped: [] };
    if (reclaim === 'unresumable') return { outcome: 'unresumable', kept: [], dropped: [] };
    this.ctx.hooks?.cancelPendingAsks?.(id, 'agent process ended');
    const stopped = this.interruptConversation(id);
    session.dispose();
    console.log(`[reclaim] ${id} ended by /kill — agent child stopped; the next message resumes it`);
    return stopped;
  }

  // ───────────────────────────── restart drain ─────────────────────────────

  get draining(): boolean {
    return this.drainingNow;
  }

  /** From now on a message that would start a turn in an idle conversation is refused; busy ones are told once. */
  beginDrain(): void {
    this.drainingNow = true;
    for (const [id, state] of this.ctx.conversations) {
      if (!this.atWork(id, state)) continue;
      // No lane yet: a first batch about to run, which the refusal will not hit.
      const lane = this.ctx.laneOf(id);
      if (!lane) continue;
      void this.ctx.platforms
        .get(lane.platformId)
        ?.sendMessage(lane.address, tRuntime(this.locale, 'gatewayRestartsDoneWaiting'))
        .catch((e) => console.warn('[drain] failed to tell a conversation about the restart:', e instanceof Error ? e.message : e));
    }
  }

  /** While draining, answer here a message that would start a turn in an idle conversation. */
  refuseWhileDraining(
    key: ConversationId,
    state: ConversationState,
    address: ConversationAddress,
    msg: InboundMessage
  ): boolean {
    if (!this.drainingNow || !state.merger.isIdle()) return false;
    console.log(`[route] ${key}: not started — the gateway is waiting to restart`);
    void this.ctx.platforms
      .get(msg.conversation.platform)
      ?.sendMessage(
        address,
        '⏳ Not sent to the agent: the gateway is about to restart, once the turns already running are done. Send this again when it is back.'
      )
      .catch((e) => console.warn('[drain] failed to answer a message:', e instanceof Error ? e.message : e));
    return true;
  }

  /** A turn running, a batch about to start one, or the agent reporting on background work. */
  turnsInProgress(): number {
    let n = 0;
    for (const [id, state] of this.ctx.conversations) if (this.atWork(id, state)) n++;
    return n;
  }

  /**
   * What a restart still waits for (restart-drain.ts). Not a turn whose agent goes on under the next
   * process, nor one whose prompt has not reached its agent, nor anything the agent does not have yet:
   * those cross the restart (ConversationRegistry.handOver). What is left is an agent on this machine,
   * which ends with the process; a message being offered to a turn right now; and the moments a turn
   * is neither — its answer in, its reply still going out. Background tasks count only when the agent
   * is waiting on them (BackgroundTask.holds, T3 Code's rule): a subagent, a workflow, a `sleep`
   * timer. A dev server or a watcher the agent left running would otherwise hold every restart for
   * the whole drain limit. And none count for an agent the restart hands over (survivesRestart).
   */
  private atWork(id: ConversationId, state: ConversationState): boolean {
    const session = this.ctx.agents.peek(id);
    if (!state.merger.isIdle()) return !this.restartCarriesOn(id, state);
    if (session?.backgroundActive?.() === true) return true;
    if (session?.survivesRestart?.() === true) return false;
    return session?.workingAlone?.() === true || (session?.backgroundTasks?.()?.tasks ?? []).some((t) => t.holds);
  }

  /** Whether what a busy conversation is doing crosses a restart, handed over or carried. */
  restartCarriesOn(id: ConversationId, state: ConversationState): boolean {
    if (state.merger.offeringNow()) return false;
    // Collecting: the batch has not gone anywhere, so it is carried.
    if (state.merger.runningSince() === undefined) return true;
    return this.turnSurvivesRestart(id) || this.ctx.agents.peek(id)?.turnNotStarted?.() === true;
  }

  /** A turn running that a restart leaves running for the next process (AgentSession turnSurvivesRestart). */
  turnSurvivesRestart(id: ConversationId): boolean {
    return this.ctx.agents.peek(id)?.turnSurvivesRestart?.() === true;
  }

  /** Live background tasks of any kind: none of them is ended by a reclaim or a respawn. */
  private backgroundRunning(id: ConversationId): number {
    return this.ctx.agents.peek(id)?.backgroundTasks?.()?.tasks.length ?? 0;
  }

  // ───────────────────────────── background tasks ─────────────────────────────

  /** The agent's background tasks changed: show the lane, and finish a respawn they were holding up. */
  /**
   * Give a session that is running with no turn — one taken back after a restart — somewhere to send
   * its background output and tasks, which a turn's start does for every other.
   */
  watchSession(id: ConversationId): void {
    const agent = this.ctx.agents.peek(id);
    if (!agent) return;
    this.runner.watchSession(agent, id);
    const view = agent.backgroundTasks?.();
    if (view && (view.tasks.length > 0 || view.settled.length > 0)) this.backgroundTasksChanged(id, view);
    // Taken back for a turn of its own, whose end no task reports (atWorkUnasked).
    if (this.ctx.conversations.get(id)?.respawnOnIdle) this.scheduleRespawnCheck(id);
  }

  private backgroundTasksChanged(id: ConversationId, view: BackgroundTasksView): void {
    const lane = this.ctx.laneOf(id);
    if (lane) {
      try {
        this.ctx.platforms.get(lane.platformId)?.presence?.setBackgroundTasks?.(lane.address, view);
      } catch (e) {
        console.warn('[conversation] failed to push background tasks:', e instanceof Error ? e.message : e);
      }
    }
    if (view.tasks.length > 0) return;
    this.ctx.hooks?.onBackgroundSettled?.(id);
    this.backgroundKeptWarned.delete(id);
    if (this.ctx.conversations.get(id)?.respawnOnIdle) this.scheduleRespawnCheck(id);
  }

  private scheduleRespawnCheck(id: ConversationId): void {
    this.respawnChecks.get(id)?.();
    this.respawnChecks.set(
      id,
      this.ctx.clock.schedule(() => {
        this.respawnChecks.delete(id);
        this.respawnAfterBackground(id);
      }, RESPAWN_AFTER_BACKGROUND_MS)
    );
  }

  /** A busy merger finishes it on idle; a follow-up still rendering or new background work waits. */
  private respawnAfterBackground(id: ConversationId): void {
    const state = this.ctx.conversations.get(id);
    if (!state?.respawnOnIdle || !state.merger.isIdle() || this.ctx.hooks?.hasPendingWork?.(id)) return;
    const session = this.ctx.agents.peek(id);
    // A turn taken over that has not begun here yet: its end finishes this (onIdle).
    if (this.backgroundRunning(id) > 0 || session?.takesOverTurn?.() === true) return;
    if (atWorkUnasked(session)) {
      this.scheduleRespawnCheck(id);
      return;
    }
    state.respawnOnIdle = false;
    this.ctx.agents.dispose(id);
    console.log(`[reload] ${id}: background work over — agent "${state.agentId}" restarts on its new definition with the next message`);
  }

  // ───────────────────────────── idle reclaim ─────────────────────────────

  startIdleSweeper(): void {
    // Positive test: a hand-built Config without the field leaves reclaim OFF instead of comparing to NaN.
    if (!(this.ctx.config.session.idleTimeoutMs > 0)) return;
    const tick = (): void => {
      this.reclaimIdleSessions();
      this.cancelSweep = this.ctx.clock.schedule(tick, SWEEP_INTERVAL_MS);
    };
    this.cancelSweep = this.ctx.clock.schedule(tick, SWEEP_INTERVAL_MS);
  }

  /** Both directions need a re-arm: from 0 no timer exists, and to 0 the armed one would keep waking. */
  rearmIdleSweeper(): void {
    this.stopIdleSweeper();
    this.startIdleSweeper();
  }

  stopIdleSweeper(): void {
    this.cancelSweep?.();
    this.cancelSweep = null;
  }

  /**
   * Stop an idle child, keeping binding, state, token and session ids (the handle too, so a runtime
   * `/model` survives). A runtime that cannot say it resumes keeps its child: silently restarting
   * someone's task is the one degradation refused. True when the child was disposed.
   */
  reclaimSession(id: ConversationId, reason: string): boolean {
    if (this.ctx.hooks?.keepsFromReclaim?.(id)) return false;
    if (this.ctx.hooks?.hasPendingWork?.(id)) return false;
    // The child is where the background tasks run: reclaiming it would end them, unasked.
    const background = this.backgroundRunning(id);
    if (background > 0) {
      if (!this.backgroundKeptWarned.has(id)) {
        this.backgroundKeptWarned.add(id);
        console.log(`[reclaim] ${id} ${reason}, but ${background} background task(s) still running; leaving the child resident`);
      }
      return false;
    }
    const session = this.ctx.agents.peek(id);
    if (!session) return false;
    // Answering a task that just ended, say: the clock may have run out while that task was running.
    if (atWorkUnasked(session)) return false;
    const reclaim = session.reclaimState?.() ?? 'unresumable';
    if (reclaim === 'no-child') return false;
    if (reclaim === 'unresumable') {
      if (!this.unresumableWarned.has(id)) {
        this.unresumableWarned.add(id);
        console.warn(
          `[reclaim] ${id} is idle but its agent cannot resume a stored session; leaving the child ` +
            `resident (stopping it would silently restart the conversation)`
        );
      }
      return false;
    }
    // On the SESSION, not the factory: the factory would drop the handle and the runtime /model choice.
    session.dispose();
    console.log(`[reclaim] ${id} ${reason} — agent child stopped; the next message resumes it`);
    return true;
  }

  /**
   * A reload changed or removed these agents: drop their sessions now when that costs nothing, after
   * the turn when one runs, and never for a harness that cannot resume (unless its agent is gone).
   */
  respawnAgents(agentIds: ReadonlySet<string>): RespawnCounts {
    const counts: RespawnCounts = { now: 0, afterTurn: 0, kept: 0 };
    for (const [id, state] of this.ctx.conversations) {
      if (!agentIds.has(state.agentId)) continue;
      const session = this.ctx.agents.peek(id);
      if (!session) continue;
      const removed = !findAgent(this.ctx.config, state.agentId);
      const reclaim = session.reclaimState?.() ?? 'unresumable';
      if (reclaim === 'no-child') {
        this.ctx.agents.dispose(id);
        continue;
      }
      if (reclaim === 'unresumable' && !removed) {
        counts.kept++;
        continue;
      }
      if (!state.merger.isIdle() || this.ctx.hooks?.hasPendingWork?.(id) || this.backgroundRunning(id) > 0) {
        state.respawnOnIdle = true;
        counts.afterTurn++;
        continue;
      }
      if (atWorkUnasked(session)) {
        state.respawnOnIdle = true;
        this.scheduleRespawnCheck(id);
        counts.afterTurn++;
        continue;
      }
      this.ctx.agents.dispose(id);
      counts.now++;
    }
    return counts;
  }

  reclaimIdleSessions(): void {
    const idleMs = this.ctx.config.session.idleTimeoutMs;
    if (!(idleMs > 0)) return;
    const now = this.ctx.clock.now();
    this.warnQuietTasks(now);
    for (const [id, state] of this.ctx.conversations) {
      if (now - state.lastActivityAt <= idleMs) continue;
      if (!state.merger.isIdle()) continue;
      const idleMin = Math.round((now - state.lastActivityAt) / 60_000);
      this.reclaimSession(id, `idle for ${idleMin}m`);
    }
  }

  /** A background task silent for BACKGROUND_QUIET_WARN_MS is logged once — and left running. */
  private warnQuietTasks(now: number): void {
    const live = new Set<string>();
    for (const id of this.ctx.conversations.keys()) {
      for (const t of this.ctx.agents.peek(id)?.backgroundTasks?.()?.tasks ?? []) {
        live.add(t.id);
        if (now - t.lastAt <= BACKGROUND_QUIET_WARN_MS || this.quietTasksWarned.has(t.id)) continue;
        this.quietTasksWarned.add(t.id);
        console.warn(
          `[reclaim] ${id}: background task ${t.id} (${t.kind}, ${JSON.stringify(t.description ?? t.name)}) has reported nothing for ` +
            `${Math.round((now - t.lastAt) / 3_600_000)}h; leaving it running`
        );
      }
    }
    for (const id of this.quietTasksWarned) if (!live.has(id)) this.quietTasksWarned.delete(id);
  }

  reclaimAfterAskTimeout(id: ConversationId): void {
    const state = this.ctx.conversations.get(id);
    if (!state) return;
    if (state.merger.isIdle()) {
      this.reclaimSession(id, 'ask timed out (1h)');
    } else {
      state.reclaimOnIdle = true;
    }
  }

  /** `/new`: what the last turn left belongs to the context just thrown away. */
  forgetTurns(id: ConversationId): void {
    this.outcomes.forget(id);
    this.failedInputs.forget(id);
  }

  /** A released conversation (a throwaway scheduled run, shutdown) leaves nothing behind here. */
  release(id: ConversationId): void {
    this.unresumableWarned.delete(id);
    this.backgroundKeptWarned.delete(id);
    this.respawnChecks.get(id)?.();
    this.respawnChecks.delete(id);
    this.outcomes.release(id);
    this.failedInputs.forget(id);
  }

  // ───────────────────────────── continue and retry ─────────────────────────────

  /** `hooks.turnFailed.continue.message` as a solo turn, filed as CONTINUE_SENDER; false when it cannot run here. */
  private runContinue(id: ConversationId, text: string): boolean {
    if (this.ctx.hooks?.refusesAutomatedTurn?.(id) !== undefined) return false;
    const lane = this.ctx.laneFor(id);
    const agentId = this.ctx.boundAgentOf(id);
    if (!lane || !agentId || !findAgent(this.ctx.config, agentId)) return false;
    const state = this.ctx.ensureState(id, lane.platformId, agentId);
    state.reclaimOnIdle = false;
    this.ctx.touch(id);
    void state.merger.enqueueSolo({
      conversation: {
        platform: lane.platformId,
        channel: lane.address.channel,
        ...(lane.address.thread ? { thread: lane.address.thread } : {}),
        kind: 'direct',
        user: CONTINUE_SENDER,
      },
      messageId: '',
      content: text,
      timestamp: this.ctx.clock.now(),
    });
    return true;
  }

  /**
   * A Retry button on a ❌ notice: resend the failed input as the person's own solo turn, here or to
   * another agent. Only a person reaches this (the daemon checks `access.allowFrom`; no reverse command).
   * An agent with a session keeps this topic (switchRefusal), so another one gets a new topic beside it.
   * Reconnect needs no record: `at`, the conversation the button is in, does for one from before a restart.
   */
  async retryTurn(opts: {
    retryId: string;
    user: string;
    agentId?: string;
    reconnect?: boolean;
    at?: ConversationId;
  }): Promise<{ done: boolean; text: string }> {
    if (opts.reconnect) return this.reconnect(this.failedInputs.peek(opts.retryId)?.conversation ?? opts.at, opts.retryId);
    const record = this.failedInputs.peek(opts.retryId);
    if (!record) return { done: false, text: tRuntime(this.locale, 'retryNothingToRetry') };
    const key = record.conversation;
    const over = this.ctx.hooks?.overIn?.(key);
    if (over !== undefined) return { done: false, text: over };
    const lane = this.ctx.laneFor(key);
    const bound = this.ctx.boundAgentOf(key) ?? record.agentId;
    if (!lane) return { done: false, text: tRuntime(this.locale, 'retryConversationGone') };
    const live = this.ctx.conversations.get(key);
    if (live && !live.merger.isIdle()) return { done: false, text: tRuntime(this.locale, 'retryTurnRunning') };
    if (this.drainingNow) return { done: false, text: tRuntime(this.locale, 'retryGatewayRestarting') };
    const target = opts.agentId ?? bound;
    const def = findAgent(this.ctx.config, target);
    if (!def) return { done: false, text: tRuntime(this.locale, 'retryAgentNotConfigured', { target }) };
    // By id: two agents on one harness share a display name, and which one is the whole question.
    const name = target;
    if (record.input.length === 0) {
      return { done: false, text: tRuntime(this.locale, 'noSavedInputResend') };
    }
    if (target === bound) {
      this.useRetry(record.id, key);
      this.enqueueRetry(key, lane.platformId, lane.address, target, record.input, opts.user);
      return { done: true, text: tRuntime(this.locale, 'retryingWith', { name }) };
    }
    const refused = this.ctx.switchRefusal(key, target);
    if (refused === undefined) {
      this.useRetry(record.id, key);
      const workdir = this.ctx.workdirOf(key, bound);
      const state = this.ctx.ensureState(key, lane.platformId, bound);
      this.ctx.rebind(key, state, target, lane.platformId, lane.address, false);
      this.carryWorkdir(key, bound, target, workdir);
      this.enqueueRetry(key, lane.platformId, lane.address, target, record.input, opts.user);
      return { done: true, text: tRuntime(this.locale, 'retryingWithAnswersTopic', { name }) };
    }
    return this.retryInNewTopic(record, lane, bound, target, refused.text, opts.user);
  }

  /** retryTurn for another agent when this topic keeps its own: a new topic under the same parent. */
  private async retryInNewTopic(
    record: RetryRecord,
    lane: ConversationLane,
    bound: string,
    target: string,
    refused: string,
    user: string
  ): Promise<{ done: boolean; text: string }> {
    const key = record.conversation;
    const adapter = this.ctx.platforms.get(lane.platformId);
    if (!adapter?.capabilities.thread) return { done: false, text: refused };
    this.useRetry(record.id, key);
    const parent = adapter.topics?.parentOf(lane.address);
    // formatLaneTitle drops the old `[agent]` prefix itself.
    const seed = this.ctx.store?.conversationTitle(key) || fallbackTitle(record.input.map((m) => m.content).join('\n'));
    const opened = (
      await adapter.createThread({ address: { channel: lane.address.channel }, messageId: '' }, formatLaneTitle(target, seed), {
        ...(parent ? { under: parent } : {}),
      })
    ).address;
    const conv = this.ctx.conversationAt(lane.platformId, opened);
    if (!conv) return { done: false, text: tRuntime(this.locale, 'retryNewTopicMappingFailed') };
    this.ctx.ensureState(conv.key, lane.platformId, target, { fresh: true, opener: 'retry with another agent' });
    this.carryWorkdir(conv.key, bound, target, this.ctx.workdirOf(key, bound));
    adapter.workbench?.refreshWorkdir(opened);
    this.enqueueRetry(conv.key, lane.platformId, opened, target, record.input, user);
    return { done: true, text: tRuntime(this.locale, 'retryingInNewTopic', { target, bound }) };
  }

  retryRecord(retryId: string): { conversation: ConversationId; agentId: string } | undefined {
    const record = this.failedInputs.peek(retryId);
    return record ? { conversation: record.conversation, agentId: this.ctx.boundAgentOf(record.conversation) ?? record.agentId } : undefined;
  }

  private useRetry(retryId: string, key: ConversationId): void {
    this.failedInputs.claim(retryId);
    this.outcomes.personActed(key);
  }

  /**
   * Whether there is something to reconnect to: a session that was sent a message, of an agent that can
   * pick a turn up. Known without its process, so it holds right after a restart. `offered`: it said so
   * when the turn failed.
   */
  reconnectable(key: ConversationId, offered = false): 'yes' | 'unsupported' | 'nothing' {
    const agentId = this.ctx.boundAgentOf(key);
    const def = agentId === undefined ? undefined : findAgent(this.ctx.config, agentId);
    if (!def) return 'nothing';
    const declared = this.ctx.agents.peek(key)?.supportsReconnect?.();
    const { store } = this.ctx;
    if (!offered && !(declared ?? (def.connect !== undefined || store?.pickUp(key, def.id) !== undefined))) return 'unsupported';
    return this.ctx.laneFor(key) && (!store || store.agentSession(key, def.id) !== undefined) ? 'yes' : 'nothing';
  }

  /**
   * Follow the turn the agent was last given here, sending nothing of anybody's: `/reconnect`, the page's
   * button, a ❌ notice's, `task-reconnect`. Which turn that is, the runtime knows (AgentSession, PickUp).
   */
  reconnect(key: ConversationId | undefined, retryId = ''): { done: boolean; text: string } {
    const no = (text: string): { done: boolean; text: string } => ({ done: false, text });
    if (key === undefined) return no(tRuntime(this.locale, 'retryNothingToRetry'));
    const over = this.ctx.hooks?.overIn?.(key);
    if (over !== undefined) return no(over);
    const lane = this.ctx.laneFor(key);
    const bound = this.ctx.boundAgentOf(key);
    const can = this.reconnectable(key, this.failedInputs.peek(retryId)?.reconnect);
    if (can === 'unsupported') return no(tRuntime(this.locale, 'reconnectUnsupported', { bound: bound ?? '' }));
    if (can === 'nothing' || !lane || bound === undefined) return no(tRuntime(this.locale, 'reconnectNothing'));
    if (this.ctx.isBusy(key)) return no(tRuntime(this.locale, 'reconnectTurnRunning'));
    if (this.drainingNow) return no(tRuntime(this.locale, 'reconnectGatewayRestarting'));
    this.failedInputs.claimReconnect(retryId);
    this.outcomes.personActed(key);
    this.ctx.hooks?.onReconnect?.(key);
    this.enqueueReconnect(key, lane.platformId, lane.address, bound);
    return { done: true, text: tRuntime(this.locale, 'reconnectingTo', { bound }) };
  }

  /** Keep the directory for the agent a retry moves to, only on the same machine (where the path means the same place). */
  private carryWorkdir(key: ConversationId, from: string, to: string, path: string | undefined): void {
    const a = findAgent(this.ctx.config, from);
    const b = findAgent(this.ctx.config, to);
    if (!path || !a || !b || (a.host ?? '') !== (b.host ?? '') || path === resolveAgentCwd(a)) return;
    const moved = this.controls.setWorkdir(key, to, path);
    if (moved.kind === 'missing' || moved.kind === 'failed') {
      console.warn(`[retry] ${key}: could not keep ${path} for "${to}" (${moved.kind}); it starts in its own root`);
    }
  }

  private enqueueRetry(
    key: ConversationId,
    platformId: string,
    address: ConversationAddress,
    agentId: string,
    input: InboundMessage[],
    user: string
  ): void {
    const state = this.ctx.ensureState(key, platformId, agentId);
    state.reclaimOnIdle = false;
    this.ctx.touch(key);
    const batch: InboundMessage[] = input.map((m) => ({
      ...m,
      deliveryId: deliveryIdOf(m),
      conversation: {
        platform: platformId,
        channel: address.channel,
        ...(address.thread ? { thread: address.thread } : {}),
        kind: 'direct',
        user,
      },
      // No platform message behind it: the merger puts no reactions on a solo turn.
      messageId: '',
      timestamp: this.ctx.clock.now(),
    }));
    console.log(`[retry] ${key}: sending the failed turn's ${batch.length} message(s) again to "${agentId}"`);
    void state.merger.enqueueSolo(batch);
  }

  /** A turn that asks the agent for the one it has (`reconnect`), also on the gateway's own account after a restart. */
  enqueueReconnect(
    key: ConversationId,
    platformId: string,
    address: ConversationAddress,
    agentId: string
  ): void {
    const state = this.ctx.ensureState(key, platformId, agentId);
    state.reclaimOnIdle = false;
    this.ctx.touch(key);
    const msg: InboundMessage = {
      conversation: {
        platform: platformId,
        channel: address.channel,
        ...(address.thread ? { thread: address.thread } : {}),
        kind: 'direct',
        user: RECONNECT_SENDER,
      },
      messageId: '',
      content: '',
      timestamp: this.ctx.clock.now(),
    };
    console.log(`[retry] ${key}: reconnecting to interrupted turn on "${agentId}"`);
    void state.merger.enqueueSolo([msg]);
  }

  /** Turns the last daemon never finished (TurnOutcomes.recoverInterrupted); called once platforms are up. */
  recoverInterruptedTurns(): number {
    return this.outcomes.recoverInterrupted(
      (id, platform, agentId) => {
        if (!findAgent(this.ctx.config, agentId)) return false;
        this.ctx.ensureState(id, platform, agentId);
        return true;
      },
      (id, agentId) => {
        if (this.reconnectable(id) !== 'yes') return undefined;
        const retryId = this.failedInputs.interrupted(id, agentId);
        return {
          retryId,
          onSent: (platformId, ref, text) => this.failedInputs.noticeSent(retryId, { platformId, ref, text }),
        };
      },
      // A connect agent's service kept the turn through the restart: pick it up rather than ask.
      // laneFor, not laneOf: a fresh process has no lane in memory before the conversation's first turn.
      (id, agentId) => {
        const lane = this.ctx.laneFor(id);
        if (!findAgent(this.ctx.config, agentId)?.connect || !lane) return false;
        this.enqueueReconnect(id, lane.platformId, lane.address, agentId);
        return true;
      }
    );
  }
}
