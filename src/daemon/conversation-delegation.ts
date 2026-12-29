import { join } from 'node:path';
import type { AgentDef } from '../config/schema.js';
import { findAgent } from '../config/schema.js';
import type { ConversationAddress } from '../core/conversation.js';
import { localeOf } from '../core/i18n/index.js';
import { tWorkflows } from '../core/i18n/workflows.js';
import type { SoloOutcome } from '../core/inbound-merger.js';
import { effortChoiceText } from '../core/effort-menu.js';
import { formatLaneTitle } from '../core/lane-title.js';
import { matchModels } from '../core/model-menu.js';
import { fallbackTitle } from '../core/title-namer.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import type { ConversationId, InboundMessage, ModelSelector, SessionOption } from '../types.js';
import type { AgentSession } from './agent.js';
import { expandHome, resolveAgentCwd } from './agent-common.js';
import type { ConversationClock, ConversationContext } from './conversation-context.js';
import type { ConversationControls } from './conversation-controls.js';
import type { ConversationTurns } from './conversation-turns.js';
import { DELEGATE_SENDER, SCHEDULED_SENDER } from './turn-senders.js';

export interface ScheduledConversationOptions {
  platform: string;
  address: ConversationAddress;
  agentId: string;
  title: string;
  cwd?: string;
  ephemeralKey: ConversationId;
  /** The task this run belongs to, recorded on the topic where a platform keeps one (the web UI). */
  task?: string;
  /** A daily session must be a topic the user can reply into: no silent downgrade to a throwaway. */
  mustOpen?: boolean;
  /** Nobody is told of this run (`capabilities.quietTopics`). */
  quiet?: boolean;
}

/** What a task names beyond the agent: a model from its `/model` list, and its own settings by id. */
export interface TaskChoice {
  model?: string;
  options?: Record<string, string>;
}

/** A value as the agent lists it, or the sentence saying why it lists no such thing. */
export type Resolved<T> = { ok: true; value: T } | { ok: false; error: string };

export interface OpenTaskOptions {
  platform: string;
  parent: ConversationAddress;
  agentId: string;
  text: string;
  header: string;
  cwd?: string;
  title?: string;
  model?: string;
  /** The agent's own settings by id (`task-new --option`), applied after the model. */
  options?: Record<string, string>;
  /** A reply handed over with the task, as `task-send --forward` attaches one (the review loop's first review). */
  forward?: { heading: string; text: string };
}

/** How an iteration's agent starts its next piece of work (ConversationDelegation.renewTask). */
export interface RenewTaskOptions {
  platform: string;
  address: ConversationAddress;
  agentId: string;
  cwd: string;
  /** The topic's name, when it has none on record. */
  title: string;
  model?: string;
  effort?: string;
}

/** What a session of an agent offers — its models and its own settings — or why it could not be asked. */
export interface AgentLists {
  models?: ModelSelector;
  settings?: SessionOption[];
  error?: string;
}

/** How long `agentLists` waits for a session to start: inside the CLI's own 60s (ipc/client.ts). */
const LISTS_TIMEOUT_MS = 45_000;

/**
 * Work that reaches a conversation from outside it: scheduled runs (daemon/scheduler.ts) and the
 * sub-agents' topics (daemon/delegation.ts) — opening the topic, applying a task's model and
 * settings, handing the text in, and reading what an agent offers.
 */
export class ConversationDelegation {
  /** Unique per call, so two overlapping model probes for one agent cannot dispose each other's session. */
  private modelProbeSeq = 0;
  /** `agentLists` calls in flight, by agent: callers asking at once share one session. */
  private readonly listing = new Map<string, Promise<AgentLists>>();

  constructor(
    private readonly ctx: ConversationContext,
    private readonly turns: ConversationTurns,
    private readonly controls: ConversationControls
  ) {}

  // ───────────────────────────── scheduled runs ─────────────────────────────

  /**
   * One scheduled prompt as its own solo turn, interrupting nothing. Refuses rather than rebinds a
   * topic now answered by another agent: a schedule must not undo a person's choice.
   */
  runScheduledPrompt(opts: {
    key: ConversationId;
    platform: string;
    address: ConversationAddress;
    agentId: string;
    prompt: string;
    user?: string;
  }): Promise<SoloOutcome | { refused: string }> {
    const state = this.ctx.ensureState(opts.key, opts.platform, opts.agentId);
    if (state.agentId !== opts.agentId) {
      return Promise.resolve({ refused: `this topic is now answered by ${state.agentId}, not ${opts.agentId}` });
    }
    state.reclaimOnIdle = false;
    this.ctx.touch(opts.key);
    const msg: InboundMessage = {
      conversation: {
        platform: opts.platform,
        channel: opts.address.channel,
        ...(opts.address.thread ? { thread: opts.address.thread } : {}),
        kind: 'direct',
        user: opts.user ?? SCHEDULED_SENDER,
      },
      // No platform message behind it: the merger puts no reactions on a solo turn.
      messageId: '',
      content: opts.prompt,
      timestamp: this.ctx.clock.now(),
    };
    return state.merger.enqueueSolo(msg);
  }

  /** `model` as the id `agentId` lists it (`schedule add --model`), or why it lists no such model. */
  async scheduledModel(agentId: string, model: string, from: ConversationId | undefined): Promise<Resolved<string>> {
    const r = await this.scheduledChoices(agentId, { model }, from);
    return r.ok ? { ok: true, value: r.value.model ?? model } : r;
  }

  /**
   * `choice` checked against what `agentId` offers, with its model resolved the way `/model` resolves
   * one (an id, or a display name in any case) to the id that is stored — one probe for model and
   * settings, so a cold agent starts one throwaway session, not two. Another agent's lists are read
   * under a throwaway key, never the caller's: one conversation belongs to one agent.
   */
  async scheduledChoices(agentId: string, choice: TaskChoice, from: ConversationId | undefined): Promise<Resolved<TaskChoice>> {
    // `from` is undefined for the web UI's task page, which has no conversation to borrow a session from.
    // Settings are read off a fresh session: one that has run may list only the value it locked (SessionOption).
    const same = from !== undefined && !choice.options && this.ctx.boundAgentOf(from) === agentId;
    const lists = await this.readLists(agentId, same ? from : undefined, (s) => hasListsFor(s, choice));
    if (lists.error !== undefined) {
      const what = [choice.model !== undefined && 'models', choice.options && 'settings'].filter(Boolean).join(' and ');
      return { ok: false, error: `could not ask agent "${agentId}" for its ${what}: ${lists.error}` };
    }
    return resolveChoices(agentId, choice, lists);
  }

  /**
   * What a fresh session of `agentId` offers (`task-agents <id>`) — never the caller's, for the
   * reason scheduledChoicesProblem gives. Callers asking at once share one session; never rejects.
   */
  agentLists(agentId: string): Promise<AgentLists> {
    const asking = this.listing.get(agentId);
    if (asking) return asking;
    const p = this.readLists(agentId, undefined, () => false, LISTS_TIMEOUT_MS).finally(() => this.listing.delete(agentId));
    this.listing.set(agentId, p);
    return p;
  }

  /**
   * `agentId`'s lists off `borrow`'s session, or off a throwaway one disposed afterwards, started
   * only when `ready` says the session does not hold them yet.
   */
  private async readLists(
    agentId: string,
    borrow: ConversationId | undefined,
    ready: (s: AgentSession) => boolean,
    timeoutMs?: number
  ): Promise<AgentLists> {
    const key = borrow ?? `__schedule-model__#${agentId}#${++this.modelProbeSeq}`;
    const session = this.ctx.agents.getOrCreate(key, agentId);
    try {
      if (session.ensureSession && !ready(session)) {
        try {
          const started = session.ensureSession(this.ctx.tokens.tokenFor(key));
          await (timeoutMs === undefined ? started : within(started, timeoutMs, this.ctx.clock));
        } catch (e) {
          return { error: e instanceof Error ? e.message : String(e) };
        }
      }
      const models = session.modelSelector?.();
      const settings = session.sessionOptions?.();
      return { ...(models ? { models } : {}), ...(settings ? { settings } : {}) };
    } finally {
      if (!borrow) {
        this.ctx.agents.dispose(key);
        this.ctx.tokens.release(key);
      }
    }
  }

  /**
   * Put a task's model on its conversation before the turn. An override already there wins (a
   * person's `/model` must not be undone by a timer); a refusal fails the run, never a silent switch.
   */
  async applyScheduledModel(key: ConversationId, platform: string, agentId: string, model: string): Promise<string | undefined> {
    const state = this.ctx.ensureState(key, platform, agentId);
    if (state.agentId !== agentId) return `this topic is now answered by ${state.agentId}, not ${agentId}`;
    if (state.modelOverride !== undefined) return undefined;
    const session = this.ctx.agents.getOrCreate(key, agentId);
    if (!session.setModel) return `agent "${agentId}" cannot switch models at runtime`;
    if (session.ensureSession) {
      try {
        await session.ensureSession(this.ctx.tokens.tokenFor(key));
      } catch (e) {
        return `could not start the session to set model "${model}": ${e instanceof Error ? e.message : String(e)}`;
      }
    }
    try {
      state.modelOverride = await session.setModel(model);
      return undefined;
    } catch (e) {
      return `could not set model "${model}": ${e instanceof Error ? e.message : String(e)}`;
    }
  }

  /**
   * Put a task's own settings on its conversation before the first turn, each as named. Strict like
   * applyScheduledModel: one the agent refuses fails the run rather than leaving it on its default.
   */
  async applyScheduledOptions(key: ConversationId, platform: string, agentId: string, options: Record<string, string>): Promise<string | undefined> {
    const state = this.ctx.ensureState(key, platform, agentId);
    if (state.agentId !== agentId) return `this topic is now answered by ${state.agentId}, not ${agentId}`;
    const session = this.ctx.agents.getOrCreate(key, agentId);
    if (!session.setOption) return `agent "${agentId}" cannot change its settings at runtime`;
    const named = Object.entries(options);
    if (session.ensureSession) {
      try {
        await session.ensureSession(this.ctx.tokens.tokenFor(key));
      } catch (e) {
        return `could not start the session to set ${named.map(([id, v]) => `${id}=${v}`).join(', ')}: ${e instanceof Error ? e.message : String(e)}`;
      }
    }
    for (const [id, value] of named) {
      try {
        this.ctx.status.options(key, await session.setOption(id, value));
      } catch (e) {
        return `could not set ${id}=${value}: ${e instanceof Error ? e.message : String(e)}`;
      }
    }
    return undefined;
  }

  /**
   * Where a new-session run happens: a new topic when the platform can open one, else a throwaway
   * conversation (`ephemeral`). `mustOpen` (a daily session) raises instead of falling back. The
   * name is recorded, so the automatic namer leaves the topic alone.
   */
  async openScheduledConversation(opts: ScheduledConversationOptions): Promise<{ key: ConversationId; address: ConversationAddress; ephemeral: boolean }> {
    const adapter = this.ctx.platforms.get(opts.platform);
    if (!adapter) throw new Error(`platform instance "${opts.platform}" is not running`);
    // Asked BEFORE createThread, or a refused daily run leaves an empty topic behind every time.
    if (opts.mustOpen && !this.ctx.conversationAt(opts.platform, opts.address)) {
      throw new Error('the target does not map to a conversation of its own under this deployment\'s scope; a daily-session task needs one');
    }
    const title = formatLaneTitle(opts.agentId, opts.title);
    const opened = await this.openScheduledTopic(adapter, opts, title);
    const conv = opened ? this.ctx.conversationAt(opts.platform, opened) : undefined;
    if (opts.mustOpen && !conv) {
      throw new Error('the new topic does not map to a conversation of its own under this deployment\'s scope');
    }
    const key = conv?.key ?? opts.ephemeralKey;
    const address = opened && conv ? opened : opts.address;
    this.keptAtOnce(() => {
      this.ctx.ensureState(key, opts.platform, opts.agentId, { fresh: true });
      if (opts.cwd) this.ctx.store?.setConversationCwd(key, opts.agentId, opts.cwd);
      if (key !== opts.ephemeralKey) this.ctx.store?.setConversationTitle(key, opts.agentId, title);
    });
    if (opened && conv) adapter.workbench?.refreshWorkdir(opened);
    return { key, address, ephemeral: key === opts.ephemeralKey };
  }

  private async openScheduledTopic(
    adapter: PlatformAdapter,
    { address, mustOpen, task, quiet }: ScheduledConversationOptions,
    title: string
  ): Promise<ConversationAddress | undefined> {
    if (!adapter.capabilities.thread) {
      if (mustOpen) throw new Error(`platform instance "${adapter.platform}" cannot open a topic`);
      return undefined;
    }
    try {
      const opened = (
        await adapter.createThread({ address, messageId: '' }, title, {
          scheduled: true,
          ...(task !== undefined ? { task } : {}),
          ...(quiet ? { quiet } : {}),
        })
      ).address;
      // No `thread` names the channel (Slack echoes the empty messageId): posting there would land in the
      // person's own topic, and a daily task would persist a thread the store's schema later rejects.
      if (!opened.thread) {
        throw new Error(`platform instance "${adapter.platform}" did not open a topic of its own (it needs a message to reply to)`);
      }
      return opened;
    } catch (e) {
      if (mustOpen) throw e;
      console.warn(`[schedule] could not open a topic on ${adapter.platform}; posting into the chat instead: ${e instanceof Error ? e.message : e}`);
      return undefined;
    }
  }

  /** What `work` writes about a conversation reaches the disk whole or not at all (ConversationStore.once). */
  private keptAtOnce(work: () => void): void {
    if (this.ctx.store?.once) this.ctx.store.once(work);
    else work();
  }

  /** Forget a throwaway scheduled conversation entirely: its child, its state, its record. */
  releaseScheduled(key: ConversationId): void {
    this.ctx.agents.dispose(key);
    this.ctx.releaseState(key);
    this.ctx.store?.clear(key);
  }

  // ───────────────────────────── sub-agents' topics ─────────────────────────────

  /**
   * Open a topic of its own for confirmed work (`task-new`) under `parent`, bound to `agentId`, and
   * hand it `text`. Answers the lane title too: a topic opened a moment ago sorts last in `channels`.
   */
  async openTask(opts: OpenTaskOptions): Promise<{ key: ConversationId; address: ConversationAddress; title: string }> {
    const adapter = this.ctx.platforms.get(opts.platform);
    if (!adapter?.capabilities.thread) {
      throw new Error(`platform instance "${opts.platform}" cannot open a conversation of its own here`);
    }
    const def = findAgent(this.ctx.config, opts.agentId);
    if (!def) {
      throw new Error(`no agent "${opts.agentId}" is configured; task-agents lists them: ${this.ctx.config.agents.map((a) => a.id).join(', ')}`);
    }
    if (this.turns.draining) throw new Error('the gateway is restarting; open the task again in a minute');
    const cwd = opts.cwd ? taskDirectory(def, opts.cwd) : undefined;
    const bare = opts.title ?? fallbackTitle(opts.text);
    const name = formatLaneTitle(opts.agentId, bare);
    const opened = (await adapter.createThread({ address: { channel: opts.parent.channel }, messageId: '' }, name, { under: opts.parent }))
      .address;
    const conv = this.ctx.conversationAt(opts.platform, opened);
    if (!conv) throw new Error('the new topic does not map to a conversation of its own under this deployment\'s scope');
    this.keptAtOnce(() => {
      this.ctx.ensureState(conv.key, opts.platform, opts.agentId, { fresh: true });
      if (opts.title) this.ctx.store?.setConversationTitle(conv.key, opts.agentId, name);
      if (!cwd) return;
      const moved = this.controls.setWorkdir(conv.key, opts.agentId, cwd);
      if (moved.kind === 'missing') throw new Error(`no directory ${cwd} on the machine "${opts.agentId}" runs on`);
      if (moved.kind === 'failed') throw new Error(moved.reason);
    });
    // createThread announced the topic before bind/cwd were recorded, caching the default dir.
    adapter.workbench?.refreshWorkdir(opened);
    await this.applyTaskChoices(conv.key, opts, adapter, opened);
    await this.handTo(conv.key, opts.platform, opened, opts.text, opts.header, opts.forward ? { forward: opts.forward } : {});
    // `name`, not the bare title: formatLaneTitle normalises it, and the card must match the topic.
    return { key: conv.key, address: opened, title: name };
  }

  /**
   * A task's model, then its settings, on its new topic before the first turn. Strict, like a
   * scheduled run's: the card named them. The topic says why nothing runs.
   */
  private async applyTaskChoices(key: ConversationId, opts: OpenTaskOptions, adapter: PlatformAdapter, opened: ConversationAddress): Promise<void> {
    const why =
      (opts.model ? await this.applyScheduledModel(key, opts.platform, opts.agentId, opts.model) : undefined) ??
      (opts.options ? await this.applyScheduledOptions(key, opts.platform, opts.agentId, opts.options) : undefined);
    if (why) {
      const locale = localeOf(this.ctx.config);
      await adapter
        .sendMessage(opened, tWorkflows(locale, 'delegation.notStarted', { why }))
        .catch((e) => console.warn(`[conversation] ${key}: could not say why the task did not start:`, e instanceof Error ? e.message : e));
      throw new Error(why);
    }
    // Recorded, unlike a schedule's (re-applied every run): this topic has no next run to apply it at.
    // Settings need no record: the agent keeps them across a reload itself (AgentSession.setOption).
    if (opts.model) this.ctx.store?.setConversationChoice?.(key, opts.agentId, 'model', opts.model);
  }

  /**
   * Begin again in a topic an iteration owns: nothing kept of the last piece of work but the topic
   * and its name, and the agent, directory, model and effort as asked. Each is applied or this
   * throws; a session that quietly ran on something else would be a different agent's work.
   */
  async renewTask(key: ConversationId, o: RenewTaskOptions): Promise<void> {
    const { store } = this.ctx;
    if (!findAgent(this.ctx.config, o.agentId)) throw new Error(`no agent "${o.agentId}" is configured`);
    if (this.turns.draining) throw new Error('the gateway is restarting');
    const bound = this.ctx.boundAgentOf(key);
    const title = store?.conversationTitle(key) ?? o.title;
    const pinned = store?.titlePinned(key);
    // Before the reset, which keeps a conversation's choices for a person's `/new`.
    this.forgetChoices(key, bound);
    this.ctx.resetConversation(key);
    const state = this.ctx.ensureState(key, o.platform, o.agentId, { fresh: true, opener: 'an iteration' });
    if (state.agentId !== o.agentId) this.ctx.rebind(key, state, o.agentId, o.platform, o.address, false);
    // The reset took the name with it, and the next turn would have a model find another.
    store?.setConversationTitle(key, o.agentId, title, pinned);
    const moved = this.controls.setWorkdir(key, o.agentId, o.cwd);
    if (moved.kind === 'missing') throw new Error(`no directory ${o.cwd} on the machine "${o.agentId}" runs on`);
    if (moved.kind === 'failed') throw new Error(moved.reason);
    this.ctx.platforms.get(o.platform)?.workbench?.refreshWorkdir(o.address);
    if (o.model) {
      const why = await this.applyScheduledModel(key, o.platform, o.agentId, o.model);
      if (why) throw new Error(why);
      store?.setConversationChoice(key, o.agentId, 'model', o.model);
    }
    if (o.effort) {
      const set = await this.controls.applyEffortChoice(key, o.agentId, o.effort);
      if (set.kind !== 'applied') throw new Error(`effort "${o.effort}" on "${o.agentId}": ${effortChoiceText(set, localeOf(this.ctx.config))}`);
    }
  }

  private forgetChoices(key: ConversationId, agentId: string | undefined): void {
    const state = this.ctx.conversations.get(key);
    if (state) state.modelOverride = undefined;
    if (!agentId) return;
    this.ctx.store?.setConversationChoice(key, agentId, 'model', undefined);
    this.ctx.store?.setConversationChoice(key, agentId, 'effort', undefined);
  }

  /**
   * Hand `text` to a sub-agent's conversation under `header` (`task-new`, `task-send`): into the
   * running turn when the harness takes one, else as the next turn. `queued` is reported apart from
   * `joined` because `isBusy` alone cannot tell whether a harness takes input mid-turn (agy cannot).
   * `opts.queue` (task-send --interrupt) skips the offer to the turn being stopped.
   */
  async handTo(
    key: ConversationId,
    platformId: string,
    address: ConversationAddress,
    text: string,
    header: string,
    opts: {
      queue?: boolean;
      forward?: { heading: string; text: string };
      /** Optional prompt text sent to the agent instead of `text` (avoids duplicating `header` in chat). */
      promptText?: string;
      /** Invoked with the posted chat message id once the dispatch message lands; when it throws, nothing goes to the agent. */
      onPosted?: (messageId: string) => void;
    } = {}
  ): Promise<'started' | 'joined' | 'queued'> {
    const agentId = this.ctx.boundAgentOf(key);
    if (!agentId || !findAgent(this.ctx.config, agentId)) throw new Error('nobody answers that conversation yet; open it with task-new');
    const adapter = this.ctx.platforms.get(platformId);
    if (!adapter) throw new Error(`platform instance "${platformId}" is not running`);
    const state = this.ctx.ensureState(key, platformId, agentId);
    if (this.turns.draining && state.merger.isIdle()) throw new GatewayRestarting('the gateway is restarting; send it again in a minute');
    if (opts.forward) {
      // Posted first and awaited: the person must see the material before a task that refers to it.
      await adapter.sendMessage(address, `${opts.forward.heading}\n${opts.forward.text}`, { kind: 'report' });
    }
    if (!text && !opts.forward) throw new Error('nothing to send');
    const posted = await adapter.sendMessage(address, text ? `${header}\n\n${text}` : header, { kind: 'dispatch' });
    opts.onPosted?.(posted.messageId);
    const busy = !state.merger.isIdle();
    const joins = !opts.queue && busy && this.turns.runner.canSteer(key);
    this.turns.outcomes.personActed(key);
    this.ctx.touch(key);
    state.reclaimOnIdle = false;
    const msg = buildHandToMessage({
      platformId,
      address,
      messageId: posted.messageId,
      body: opts.promptText ?? text,
      forward: opts.forward,
      timestamp: this.ctx.clock.now(),
      immediate: !opts.queue,
    });
    if (opts.queue) state.merger.queueBehind(msg);
    else void state.merger.ingest(msg);
    return !busy ? 'started' : joins ? 'joined' : 'queued';
  }
}

/** Refused only because the gateway is about to restart: the same call will do later. */
export class GatewayRestarting extends Error {}

function buildHandToMessage(opts: {
  platformId: string;
  address: ConversationAddress;
  messageId: string;
  body: string;
  forward?: { heading: string; text: string };
  timestamp: number;
  immediate: boolean;
}): InboundMessage {
  const parts = [opts.body, opts.forward ? `${opts.forward.heading}\n\n${opts.forward.text}` : ''].filter(Boolean);
  return {
    conversation: {
      platform: opts.platformId,
      channel: opts.address.channel,
      ...(opts.address.thread ? { thread: opts.address.thread } : {}),
      kind: 'direct',
      user: DELEGATE_SENDER,
    },
    messageId: opts.messageId,
    content: parts.join('\n\n'),
    timestamp: opts.timestamp,
    immediate: opts.immediate,
  };
}

/** A task's directory as named: absolute, `~`-relative, or a name inside the agent's root (what task-agents lists). */
export function taskDirectory(def: AgentDef, given: string): string {
  if (given.startsWith('/') || given === '~' || given.startsWith('~/')) {
    return def.host ? given : expandHome(given);
  }
  const root = resolveAgentCwd(def);
  return def.host ? `${root.replace(/\/$/, '')}/${given}` : join(root, given);
}

/** Whether `session` already holds the lists `choice` is checked against (both reads are non-spawning). */
function hasListsFor(session: AgentSession, choice: TaskChoice): boolean {
  return (choice.model === undefined || Boolean(session.modelSelector?.())) && (!choice.options || Boolean(session.sessionOptions?.()));
}

function resolveChoices(agentId: string, choice: TaskChoice, lists: AgentLists): Resolved<TaskChoice> {
  const model = choice.model !== undefined ? resolveModel(agentId, choice.model, lists.models?.options) : undefined;
  if (model && !model.ok) return model;
  const optionsWhy = choice.options ? optionsProblem(agentId, choice.options, lists.settings) : undefined;
  if (optionsWhy) return { ok: false, error: optionsWhy };
  return { ok: true, value: model ? { ...choice, model: model.value } : choice };
}

function resolveModel(agentId: string, model: string, offered: ModelSelector['options'] | undefined): Resolved<string> {
  if (!offered) {
    return {
      ok: false,
      error: `agent "${agentId}" has no model list (its harness has no model selector), so --model cannot be used with it; drop --model to use the agent's configured model`,
    };
  }
  const match = matchModels(offered, model);
  if (match.kind === 'one') return { ok: true, value: match.option.value };
  if (match.kind === 'many') {
    return { ok: false, error: `model "${model}" fits more than one model of agent "${agentId}": ${match.matches.map((o) => o.value).join(', ')}; give its id` };
  }
  return { ok: false, error: `unknown model "${model}" for agent "${agentId}"; choose one of: ${offered.map((o) => o.value).join(', ')}` };
}

/** The first of `options` that `agentId` does not offer, with what it does offer — each value's note included (an account's quota). */
function optionsProblem(agentId: string, options: Record<string, string>, offered: SessionOption[] | undefined): string | undefined {
  const settings = offered ?? [];
  if (!settings.length) {
    return `agent "${agentId}" has no settings of its own, so --option cannot be used with it; drop --option to use the agent's defaults`;
  }
  for (const [id, value] of Object.entries(options)) {
    const setting = settings.find((o) => o.id === id);
    if (!setting) {
      return `agent "${agentId}" has no setting "${id}"; its settings: ${settings.map((o) => `${o.id} (${o.name}): ${choicesOf(o)}`).join('; ')}`;
    }
    if (!setting.options.some((c) => c.value === value)) {
      return `"${value}" is not a choice for ${id} on agent "${agentId}"; choose one of: ${choicesOf(setting)}`;
    }
  }
  return undefined;
}

function choicesOf(setting: SessionOption): string {
  return setting.options.map((c) => (c.description ? `${c.value} (${c.description})` : c.value)).join(', ');
}

/** `p`, or a rejection after `ms`. */
function within<T>(p: Promise<T>, ms: number, clock: ConversationClock): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const cancel = clock.schedule(() => reject(new Error(`no answer in ${Math.round(ms / 1000)}s`)), ms);
    p.then(
      (v) => {
        cancel();
        resolve(v);
      },
      (e: unknown) => {
        cancel();
        reject(e);
      }
    );
  });
}
