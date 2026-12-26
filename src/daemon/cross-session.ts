import { secrets } from '../config/redact.js';
import { findAgent, type Config } from '../config/schema.js';
import { laneFromLegacyKey } from '../core/channel-list.js';
import { formatTarget, parseTarget, type ConversationAddress } from '../core/conversation.js';
import { localeOf } from '../core/i18n/index.js';
import { tMenus, type MenusMessageKey } from '../core/i18n/menus.js';
import type { HistoryStore } from '../history/store.js';
import { DEFAULT_ASK_TIMEOUT_MS, type IpcAction, type SessionSendResult } from '../ipc/protocol.js';
import type { MessageKind, PlatformAdapter } from '../platform/adapter.js';
import type { AskCard, ConversationId } from '../types.js';
import type { ConversationRegistry } from './conversation.js';
import { GatewayRestarting } from './conversation-delegation.js';
import type { ConversationStore } from './conversation-store.js';
import type { ExternalTopics } from './external-topics.js';
import type { IterateService } from './iterate-service.js';

export const CROSS_SESSION_WINDOW_MS = 60_000;
export const CROSS_SESSION_MAX_PER_WINDOW = 5;
export const CROSS_SESSION_MAX_HOPS = 3;

export interface CrossSessionGuardOptions {
  windowMs?: number;
  maxPerWindow?: number;
  maxHops?: number;
  now?: () => number;
}

/**
 * In-memory anti-loop & rate-limit circuit breaker for `sessions send`:
 * - caps sends from any single source conversation within a sliding window (default 5 per 60s);
 * - caps consecutive hops between any unordered pair `{A, B}` without human input (default 3);
 * - tracks per-conversation `'first'` confirmations under `delegation.confirm`.
 */
export class CrossSessionGuard {
  private readonly windowMs: number;
  private readonly maxPerWindow: number;
  private readonly maxHops: number;
  private readonly now: () => number;
  private readonly timestamps = new Map<string, number[]>();
  private readonly pairHops = new Map<string, number>();
  private readonly confirmedOnce = new Set<string>();
  private confirmedTier: boolean | 'first' | undefined;

  constructor(opts: CrossSessionGuardOptions = {}) {
    this.windowMs = opts.windowMs ?? CROSS_SESSION_WINDOW_MS;
    this.maxPerWindow = opts.maxPerWindow ?? CROSS_SESSION_MAX_PER_WINDOW;
    this.maxHops = opts.maxHops ?? CROSS_SESSION_MAX_HOPS;
    this.now = opts.now ?? Date.now;
  }

  /** Check limits without mutating counters (so a cancelled confirmation does not burn quota). */
  check(sourceKey: string, targetKey: string): string | undefined {
    return this.refusal(sourceKey, targetKey)?.message;
  }

  /** `check`, with the words for the person's card as well. */
  refusal(sourceKey: string, targetKey: string): NotSent | undefined {
    const recent = this.pruneWindow(sourceKey);
    if (recent.length >= this.maxPerWindow) {
      const secs = Math.round(this.windowMs / 1000);
      return new NotSent(
        `rate limit reached: this conversation already sent ${this.maxPerWindow} cross-session messages in the last ${secs}s; wait a moment before sending more`,
        'relay_failed_rate',
        { count: this.maxPerWindow, seconds: secs }
      );
    }
    const hops = this.pairHops.get(pairKey(sourceKey, targetKey)) ?? 0;
    if (hops >= this.maxHops) {
      return new NotSent(
        `cross-session hop limit reached (${this.maxHops} consecutive messages between these two conversations without human input); wait for the user to reply in either conversation`,
        'relay_failed_hops',
        { count: this.maxHops }
      );
    }
    return undefined;
  }

  /** Record a confirmed/permitted delivery. */
  record(sourceKey: string, targetKey: string): void {
    const recent = this.pruneWindow(sourceKey);
    recent.push(this.now());
    this.timestamps.set(sourceKey, recent);
    const pk = pairKey(sourceKey, targetKey);
    this.pairHops.set(pk, (this.pairHops.get(pk) ?? 0) + 1);
  }

  /** Reset hop counters for every pair involving `conversationKey` when a person speaks there. */
  resetFor(conversationKey: string): void {
    for (const key of [...this.pairHops.keys()]) {
      const [a, b] = key.split('\0');
      if (a === conversationKey || b === conversationKey) {
        this.pairHops.delete(key);
      }
    }
  }

  isConfirmedOnce(sourceKey: string, tier: boolean | 'first'): boolean {
    if (this.confirmedTier !== tier) {
      this.confirmedOnce.clear();
      this.confirmedTier = tier;
    }
    return tier === 'first' && this.confirmedOnce.has(sourceKey);
  }

  markConfirmedOnce(sourceKey: string, tier: boolean | 'first'): void {
    if (this.confirmedTier !== tier) {
      this.confirmedOnce.clear();
      this.confirmedTier = tier;
    }
    if (tier === 'first') this.confirmedOnce.add(sourceKey);
  }

  forgetConfirmations(): void {
    this.confirmedOnce.clear();
  }

  private pruneWindow(sourceKey: string): number[] {
    const cutoff = this.now() - this.windowMs;
    const prev = this.timestamps.get(sourceKey);
    if (!prev) return [];
    const kept = prev.filter((t) => t > cutoff);
    if (kept.length === 0) this.timestamps.delete(sourceKey);
    else this.timestamps.set(sourceKey, kept);
    return kept;
  }
}

/** A refused send: `message` is the agent's, `note` what the card says once the person had let it go. */
class NotSent extends Error {
  constructor(
    message: string,
    readonly note: MenusMessageKey,
    readonly vars: Record<string, number> = {}
  ) {
    super(message);
  }
}

function pairKey(a: string, b: string): string {
  return a < b ? `${a}\0${b}` : `${b}\0${a}`;
}

type Redraw = (change: Partial<AskCard>) => void;

export interface CrossSessionDeps {
  readonly config: Config;
  readonly platforms: Map<string, PlatformAdapter>;
  readonly registry: ConversationRegistry;
  readonly store: ConversationStore | undefined;
  readonly history: HistoryStore | undefined;
  readonly externalTopics: ExternalTopics;
  readonly crossSessionGuard: CrossSessionGuard;
  readonly iterates?: Pick<IterateService, 'roleOf' | 'notHeard'>;
  askButtons: (
    platform: PlatformAdapter,
    address: ConversationAddress,
    prompt: string,
    labels: string[],
    timeoutMs: number,
    conversationId?: ConversationId,
    opts?: {
      acceptsText?: boolean;
      multi?: boolean;
      timeoutNote?: string;
      signal?: AbortSignal;
      kind?: MessageKind;
      card?: AskCard;
    }
  ) => Promise<
    | { kind: 'option'; labels: string[]; redraw?: Redraw }
    | { kind: 'text'; text: string }
    | { kind: 'timeout' }
    | null
  >;
}

export interface CrossSessionSource {
  conversationId: ConversationId | undefined;
  platformId: string;
  adapter: PlatformAdapter;
  address: ConversationAddress;
  external: boolean;
}

interface ResolvedTarget {
  key: ConversationId;
  platformId: string;
  address: ConversationAddress;
}

/**
 * Deliver a one-way cross-session message (`sessions send <session> <text>`) into another
 * conversation's agent via `ConversationDelegation.handTo({ queue: true })`.
 */
export async function deliverCrossSession(
  ctx: CrossSessionDeps,
  action: Extract<IpcAction, { kind: 'sessions-send' }>,
  source: CrossSessionSource
): Promise<SessionSendResult> {
  if (!action.text.trim()) throw new Error('sessions send needs non-empty <text>');

  const checked = validateCrossSession(ctx, action, source);
  const { target, targetId, targetAgentId, guardSourceKey, toIteration } = checked;
  const targetTitle = titleFor(ctx, target.key, target.platformId, target.address);
  const tap = tapNeeded(ctx, source, guardSourceKey, toIteration);
  if (!tap) {
    const sent = await handOver(ctx, action.text, source, checked);
    if (source.address.channel) {
      const record = formatRecordLine(localeOf(ctx.config), targetTitle, targetId, targetAgentId, sent.status);
      void source.adapter
        .sendMessage(source.address, record)
        .catch((e) => console.warn('[cross-session] could not post send record:', e instanceof Error ? e.message : e));
    }
    return sent;
  }

  const redraw = await confirmDelivery(ctx, source, { target, targetId, targetTitle, targetAgentId, text: action.text });
  try {
    if (toIteration) assertHeard(ctx, target.key, targetId, source);
    const refused = ctx.crossSessionGuard.refusal(guardSourceKey, target.key);
    if (refused) throw refused;
    if (tap === 'setting' && ctx.config.delegation.confirm === 'first') {
      ctx.crossSessionGuard.markConfirmedOnce(guardSourceKey, 'first');
    }
    const sent = await handOver(ctx, action.text, source, checked);
    redraw?.({ state: 'sent' });
    return sent;
  } catch (e) {
    redraw?.({ state: 'failed', reason: reasonOf(ctx, e, target) });
    throw e;
  }
}

function reasonOf(ctx: CrossSessionDeps, e: unknown, target: ResolvedTarget): string {
  const locale = localeOf(ctx.config);
  if (e instanceof NotSent) return tMenus(locale, e.note, e.vars);
  if (e instanceof GatewayRestarting) return tMenus(locale, 'relay_failed_restarting');
  if (ctx.platforms.get(target.platformId)?.topics?.hasThread(target.address) === false) return tMenus(locale, 'relay_failed_gone');
  return secrets.redact(e instanceof Error ? e.message : String(e));
}

async function handOver(
  ctx: CrossSessionDeps,
  text: string,
  source: CrossSessionSource,
  { target, targetId, sourceAgentId, guardSourceKey }: ReturnType<typeof validateCrossSession>
): Promise<SessionSendResult> {
  ctx.crossSessionGuard.record(guardSourceKey, target.key);

  const { header, promptText } = buildSourceLabels(ctx, source, sourceAgentId, text);
  let messageId: string | undefined;
  // Guard 4: handTo with queue: true pushes directly into InboundMerger.queueBehind under DELEGATE_SENDER,
  // bypassing route() and slash-command parsing, never interrupting a running turn or creating parent/owed links.
  const how = await ctx.registry.handTo(target.key, target.platformId, target.address, text, header, {
    queue: true,
    promptText,
    onPosted: (id) => {
      messageId = id;
    },
  });
  return { target: targetId, status: how === 'started' ? 'started' : 'queued', ...(messageId ? { messageId } : {}) };
}

/** Of an iteration only the main agent hears another one: words passed to its checker here would defeat the check (security invariant 6). True: it is one's. */
function assertHeard(ctx: CrossSessionDeps, key: ConversationId, id: string, source: CrossSessionSource): boolean {
  if (!ctx.iterates?.roleOf(key)) return false;
  const why = source.external ? 'no caller from outside may write to one' : ctx.iterates.notHeard(key, source.conversationId);
  if (why) throw new NotSent(`"${id}" belongs to an iteration, and ${why}`, 'relay_failed_refused');
  return true;
}

function validateCrossSession(
  ctx: CrossSessionDeps,
  action: Extract<IpcAction, { kind: 'sessions-send' }>,
  source: CrossSessionSource
): {
  target: ResolvedTarget;
  targetId: string;
  targetAgentId: string;
  sourceAgentId: string;
  guardSourceKey: string;
  toIteration: boolean;
} {
  const target = resolveTargetSession(ctx, action.session, source.platformId);
  const targetId = formatTarget(target.platformId, target.address);

  // Guard 2: refuse external MCP coordination topics (security invariant 11).
  if (ctx.externalTopics.get(target.platformId, target.address)) {
    throw new Error(
      `"${targetId}" is a coordination topic an external caller opened; an agent cannot write there — only the gateway posts its updates and answers there`
    );
  }
  if (!target.key) {
    throw new Error(`cannot resolve a conversation for "${action.session}" under this deployment's scope`);
  }
  const toIteration = assertHeard(ctx, target.key, targetId, source);
  const targetAgentId = ctx.registry.boundAgentOf(target.key);
  const targetAgentDef = targetAgentId ? findAgent(ctx.config, targetAgentId) : undefined;
  if (!targetAgentId || !targetAgentDef) {
    throw new Error(`no agent answers conversation "${targetId}" yet`);
  }

  // Guard 1: refuse self-delivery.
  if (source.conversationId && source.conversationId === target.key) {
    throw new Error('cannot send a cross-session message to the current conversation itself');
  }

  // Guard 3: private agent isolation (neither from nor to a private agent).
  const sourceAgentId = source.external
    ? 'external'
    : (source.conversationId ? ctx.registry.boundAgentOf(source.conversationId) : undefined) ?? ctx.config.routing.default;
  if (!source.external && findAgent(ctx.config, sourceAgentId)?.private === true) {
    throw new Error('a private agent cannot send messages to other sessions');
  }
  if (targetAgentDef.private === true) {
    throw new Error(`cannot send to "${targetId}": it is answered by private agent "${targetAgentId}"`);
  }

  // Guard 5 (pre-check): sliding window rate limit + ping-pong hop circuit breaker.
  const guardSourceKey = source.conversationId ?? `external:${source.platformId}:${source.address.channel}`;
  const limitError = ctx.crossSessionGuard.check(guardSourceKey, target.key);
  if (limitError) throw new Error(limitError);

  return { target, targetId, targetAgentId, sourceAgentId, guardSourceKey, toIteration };
}

/**
 * Whether a person taps first. A message starts work in another agent's session: `always`, whatever they set and tapped before,
 * for an iteration's agents, as for its sub-agents, and for a caller from outside; and into an iteration, whose work nobody vets
 * first, unless the turn that sends it has a person in it (security invariant 6).
 */
function tapNeeded(ctx: CrossSessionDeps, source: CrossSessionSource, sourceKey: string, toIteration: boolean): 'always' | 'setting' | undefined {
  const from = source.conversationId;
  if (source.external || (from !== undefined && ctx.iterates?.roleOf(from) !== undefined)) return 'always';
  if (toIteration && !(from !== undefined && ctx.registry.askedByPerson(from))) return 'always';
  return shouldConfirm(ctx, sourceKey) ? 'setting' : undefined;
}

function shouldConfirm(ctx: CrossSessionDeps, sourceKey: string): boolean {
  const tier = ctx.config.delegation.confirm;
  if (tier === false) return false;
  if (tier === true) return true;
  return !ctx.crossSessionGuard.isConfirmedOnce(sourceKey, tier);
}

interface Relay {
  target: ResolvedTarget;
  targetId: string;
  targetTitle: string;
  targetAgentId: string;
  text: string;
}

/** The confirmation as data for the web UI. The target is a link where the page it is read on has that topic. */
function relayCard(ctx: CrossSessionDeps, info: Relay, sourcePlatformId: string, [send, cancel]: readonly [string, string], timeoutMs: number): AskCard {
  const { platformId, address } = info.target;
  const topic = platformId === sourcePlatformId ? address.thread : undefined;
  const listed = info.targetTitle === info.targetId ? ctx.platforms.get(platformId)?.topics?.titleOf?.(address) : undefined;
  return {
    variant: 'relay',
    prompt: info.text,
    target: { title: listed ?? info.targetTitle, agent: info.targetAgentId, ...(topic ? { topic } : {}) },
    options: [
      { label: send, allows: true },
      { label: cancel, allows: false },
    ],
    multi: false,
    acceptsText: false,
    timeoutMin: Math.round(timeoutMs / 60_000),
    state: 'open',
  };
}

/** Returns once the person tapped Send, with the way to say on the card what became of it: none where no card is drawn. */
async function confirmDelivery(ctx: CrossSessionDeps, source: CrossSessionSource, info: Relay): Promise<Redraw | undefined> {
  if (!source.address.channel || !source.adapter.capabilities.buttons) {
    throw new Error('cross-session send requires confirmation, but the source conversation cannot display confirmation buttons');
  }
  const zh = localeOf(ctx.config) === 'zh-CN';
  const sendLabel = zh ? '发送' : 'Send';
  const cancelLabel = zh ? '取消' : 'Cancel';
  const prompt = zh
    ? [
        '**跨会话投递确认**',
        `目标：${info.targetTitle} (\`${info.targetId}\` · ${info.targetAgentId})`,
        '',
        info.text,
      ].join('\n')
    : [
        '**Confirm cross-session send**',
        `Target: ${info.targetTitle} (\`${info.targetId}\` · ${info.targetAgentId})`,
        '',
        info.text,
      ].join('\n');
  // Buttons only (acceptsText: false): typed replies in chat never confirm cross-session delivery.
  const outcome = await ctx.askButtons(
    source.adapter,
    source.address,
    prompt,
    [sendLabel, cancelLabel],
    DEFAULT_ASK_TIMEOUT_MS,
    source.conversationId,
    {
      acceptsText: false,
      // Nowhere else: the second drawing would be an edit of a chat message to the text it has.
      ...(source.adapter.platformType === 'webui' ? { card: relayCard(ctx, info, source.platformId, [sendLabel, cancelLabel], DEFAULT_ASK_TIMEOUT_MS) } : {}),
    }
  );
  if (outcome?.kind === 'option' && outcome.labels[0] === sendLabel) return outcome.redraw;
  if (outcome?.kind === 'timeout') {
    throw new Error('cross-session send timed out waiting for confirmation');
  }
  throw new Error('cross-session send cancelled by the user');
}

function buildSourceLabels(
  ctx: CrossSessionDeps,
  source: CrossSessionSource,
  sourceAgentId: string,
  text: string
): { header: string; promptText: string } {
  const sourceTitle = source.conversationId
    ? titleFor(ctx, source.conversationId, source.platformId, source.address)
    : source.external
      ? 'external'
      : formatTarget(source.platformId, source.address);
  const sourceTopicId = source.address.channel ? formatTarget(source.platformId, source.address) : 'external';
  const isWebThread = source.adapter.platformType === 'webui' && Boolean(source.address.thread);
  const header = isWebThread
    ? `**↳ Message from [${sourceTitle}](?t=${source.address.thread!}) (${sourceAgentId})**`
    : `**↳ Message from ${sourceTitle} (${sourceAgentId})**`;
  // Source label only — no gateway instructions or reminders (AGENTS.md "Nothing of the gateway's in the agent's prompt").
  const promptText = `↳ Message from ${sourceTitle} (${sourceTopicId} · ${sourceAgentId})\n\n${text}`;
  return { header, promptText };
}

function formatRecordLine(
  locale: 'en' | 'zh-CN',
  targetTitle: string,
  targetId: string,
  targetAgentId: string,
  status: 'started' | 'queued'
): string {
  if (locale === 'zh-CN') {
    const state = status === 'started' ? '已启动' : '已排队';
    return `↳ 已投递至 **${targetTitle}** (\`${targetId}\` · ${targetAgentId}) · ${state}`;
  }
  return `↳ Sent to **${targetTitle}** (\`${targetId}\` · ${targetAgentId}) · ${status}`;
}

function titleFor(
  ctx: CrossSessionDeps,
  key: ConversationId,
  platformId: string,
  address: ConversationAddress
): string {
  return (
    ctx.registry.conversationTitle(key) ||
    ctx.history?.sessionOf(key)?.title ||
    formatTarget(platformId, address)
  );
}

/** Resolve `#id`, 8-char short topic id, raw key, or `<platform>:<channel>[/<thread>]` into `(key, platformId, address)`. */
export function resolveTargetSession(
  ctx: Pick<CrossSessionDeps, 'config' | 'registry' | 'store' | 'history'>,
  ref: string,
  callerPlatformId: string
): ResolvedTarget {
  const trimmed = ref.trim();
  if (!trimmed) throw new Error('sessions send needs a target session');

  if (/^#?\d+$/.test(trimmed)) {
    if (!ctx.history) throw new Error('the conversation history is not enabled; pass a full topic id like web:main/<id>');
    const row = ctx.history.resolveSession(trimmed);
    if (!row) throw new Error(`no conversation "${ref}"; \`fleetherd sessions list\` shows the ids`);
    return resolveByKey(ctx, row.key, ref);
  }

  if (/^[0-9a-f]{8}$/i.test(trimmed)) {
    return resolveShortTopicId(ctx, trimmed, ref);
  }

  if (trimmed.includes('#') && !trimmed.includes(':') && !trimmed.includes('/')) {
    const row = ctx.history?.resolveSession(trimmed);
    if (row || ctx.registry.boundAgentOf(trimmed) || ctx.registry.laneFor(trimmed)) {
      return resolveByKey(ctx, row?.key ?? trimmed, ref);
    }
  }

  const instances = new Set(Object.keys(ctx.config.platforms));
  const parsed = parseTarget(trimmed, instances);
  const platformId = parsed.platform ?? callerPlatformId;
  const conv = ctx.registry.conversationAt(platformId, parsed.address);
  return { key: conv?.key ?? '', platformId, address: parsed.address };
}

function resolveShortTopicId(
  ctx: Pick<CrossSessionDeps, 'config' | 'registry' | 'store' | 'history'>,
  shortId: string,
  rawRef: string
): ResolvedTarget {
  const fromHistory = ctx.history?.resolveSession(shortId);
  if (fromHistory) return resolveByKey(ctx, fromHistory.key, rawRef);

  const suffix = shortId.toLowerCase();
  const matches = (ctx.store?.entries() ?? []).filter(
    ([key, rec]) => rec.lane?.thread?.toLowerCase() === suffix || key.toLowerCase().endsWith(`#${suffix}`)
  );
  if (matches.length === 1) return resolveByKey(ctx, matches[0]![0], rawRef);
  if (matches.length > 1) {
    const list = matches.map(([k]) => k).join(', ');
    throw new Error(`ambiguous conversation "${rawRef}" matches ${matches.length} sessions: ${list}; pass the full topic id`);
  }
  throw new Error(`no conversation "${rawRef}"; \`fleetherd sessions list\` shows the ids`);
}

function resolveByKey(
  ctx: Pick<CrossSessionDeps, 'config' | 'registry'>,
  key: ConversationId,
  rawRef: string
): ResolvedTarget {
  const live = ctx.registry.laneFor(key);
  if (live) return { key, platformId: live.platformId, address: live.address };

  const instances = new Map(Object.entries(ctx.config.platforms).map(([id, p]) => [id, p.type]));
  const legacy = laneFromLegacyKey(key, instances);
  if (legacy) {
    return {
      key,
      platformId: legacy.platform,
      address: legacy.thread ? { channel: legacy.channel, thread: legacy.thread } : { channel: legacy.channel },
    };
  }
  throw new Error(`cannot resolve the target chat address for conversation "${rawRef}"`);
}
