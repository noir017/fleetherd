import { randomUUID } from 'node:crypto';
import { secrets } from '../../config/redact.js';
import {
  formatPluginCliActionParams,
  formatPluginCliActionUsage,
  type PluginCliSubcommandSpec,
} from '../../ipc/plugin-cli.js';
import type { PluginMcpToolDescriptor } from '../../ipc/plugin-tool-schema.js';
import type { PluginActionsEntry, PluginCallResult, PluginCliSpecResult } from '../../ipc/protocol.js';
import type { PluginCapabilityRegistry, PluginCapabilitySpec } from './capabilities.js';
import type { PluginEvent, PluginEventBus } from './events.js';
import type { GatewayPluginManifest } from './manifest.js';
import {
  PluginCliManager,
  type PluginCliEntry,
  type PluginCliManagerOptions,
} from './plugin-cli-manager.js';
import {
  buildPluginToolsView,
  resolveActivePluginMcpTools,
  type PluginToolSource,
  type PluginToolsView,
  type TopicToolBinding,
} from './plugin-tools.js';
import { PROTOCOL_ERROR_CODES } from './protocol.js';
import { PluginRpcError } from './rpc.js';
import type { PluginSession } from './session.js';

export const SESSIONS_ACTIONS_CAPABILITY = 'sessions.actions' as const;

export const SESSIONS_METHODS = {
  call: 'sessions.call',
} as const;

export const CONVERSATIONS_EVENT_SOURCE = 'gateway.conversations' as const;

export const DEFAULT_SESSION_ACTION_TIMEOUT_MS = 5_000;
export const MAX_SESSION_ACTION_TIMEOUT_MS = 30_000;
export const MAX_SESSION_ACTION_PARAMS_BYTES = 64 * 1024;
const MAX_ENDED_CONVERSATION_AUDIENCES = 2_000;

export type ConversationEndReason = 'ended' | 'deleted';

/** Gateway-populated identity context delivered in `sessions.call`. Never derived from caller params. */
export interface SessionActionContext {
  readonly conversation: string;
  readonly platform: string;
  readonly topic?: string;
  readonly agent: string;
  readonly host?: string;
  readonly cwd?: string;
  readonly session?: string;
  readonly turn?: number;
}

export interface SessionActionCallInput {
  readonly pluginId: string;
  readonly action: string;
  readonly params?: Record<string, unknown>;
  readonly context: SessionActionContext;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface SessionActionPluginDecl {
  readonly id: string;
  readonly manifest: GatewayPluginManifest;
}

export interface PluginSessionActionsOptions {
  readonly eventBus?: PluginEventBus;
  readonly redact?: (text: string) => string;
  readonly getTopicBinding?: (conversationId: string) => TopicToolBinding | undefined;
  readonly cli?: PluginCliManagerOptions;
}

export function createSessionsActionsCapability(): PluginCapabilitySpec {
  return {
    name: SESSIONS_ACTIONS_CAPABILITY,
    methods: {},
  };
}

export function registerSessionsActionsCapability(registry: PluginCapabilityRegistry): void {
  registry.register(createSessionsActionsCapability());
}

function buildWireContext(ctx: SessionActionContext, callToken: string): Record<string, string | number> {
  const wire: Record<string, string | number> = {
    conversation: ctx.conversation,
    platform: ctx.platform,
    agent: ctx.agent,
    callToken,
  };
  if (ctx.topic !== undefined) wire.topic = ctx.topic;
  if (ctx.host !== undefined) wire.host = ctx.host;
  if (ctx.cwd !== undefined) wire.cwd = ctx.cwd;
  if (ctx.session !== undefined) wire.session = ctx.session;
  if (ctx.turn !== undefined) wire.turn = ctx.turn;
  return wire;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateParamsPayload(raw: unknown): { ok: true; params: Record<string, unknown> } | { ok: false; error: string } {
  const params = raw === undefined ? {} : raw;
  if (!isPlainRecord(params)) {
    return { ok: false, error: 'params must be a JSON object' };
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(params);
  } catch {
    return { ok: false, error: 'params must be valid JSON' };
  }
  const bytes = Buffer.byteLength(serialized, 'utf8');
  if (bytes > MAX_SESSION_ACTION_PARAMS_BYTES) {
    return {
      ok: false,
      error: `params exceed the ${MAX_SESSION_ACTION_PARAMS_BYTES} byte limit (got ${bytes} bytes)`,
    };
  }
  return { ok: true, params };
}

function clampTimeoutMs(timeoutMs: number | undefined): number {
  if (timeoutMs === undefined) return DEFAULT_SESSION_ACTION_TIMEOUT_MS;
  return Math.min(Math.max(1, Math.floor(timeoutMs)), MAX_SESSION_ACTION_TIMEOUT_MS);
}

export class PluginSessionActions {
  private readonly eventBus: PluginEventBus | undefined;
  private readonly redact: (text: string) => string;
  private readonly getTopicBinding: ((conversationId: string) => TopicToolBinding | undefined) | undefined;
  private readonly cliManager: PluginCliManager;
  private configuredPlugins: SessionActionPluginDecl[] = [];
  private readonly declaredActions = new Map<string, ReadonlySet<string>>();
  private readonly sessions = new Map<string, PluginSession>();
  private readonly interactedByPlugin = new Map<string, Set<string>>();
  private readonly pluginsByConversation = new Map<string, Set<string>>();
  private readonly endedAudiences = new Map<string, Set<string>>();
  private readonly activeCallTokens = new Map<string, { readonly pluginId: string; readonly context: SessionActionContext }>();

  constructor(options: PluginSessionActionsOptions = {}) {
    this.eventBus = options.eventBus;
    this.redact = options.redact ?? secrets.redact;
    this.getTopicBinding = options.getTopicBinding;
    this.cliManager = new PluginCliManager(options.cli);
    if (this.eventBus) {
      this.eventBus.registerSource({
        name: CONVERSATIONS_EVENT_SOURCE,
        snapshot: (object, ctx) => this.buildSnapshot(object, ctx?.pluginId),
        canReceive: (pluginId, event) => this.canReceiveEvent(pluginId, event),
      });
    }
  }

  configure(plugins: readonly SessionActionPluginDecl[]): void {
    const activeIds = new Set<string>();
    this.configuredPlugins = [...plugins];
    this.declaredActions.clear();
    for (const p of plugins) {
      activeIds.add(p.id);
      const actions = p.manifest.contributes?.sessionActions ?? [];
      if (actions.length > 0) {
        this.declaredActions.set(p.id, new Set(actions.map((a) => a.id)));
      }
    }
    for (const pluginId of [...this.sessions.keys()]) {
      if (!activeIds.has(pluginId)) {
        this.sessions.delete(pluginId);
      }
    }
    this.syncCli();
  }

  updatePluginManifest(decl: SessionActionPluginDecl): void {
    const idx = this.configuredPlugins.findIndex((p) => p.id === decl.id);
    if (idx >= 0) {
      this.configuredPlugins[idx] = decl;
    } else {
      this.configuredPlugins.push(decl);
    }
    const actions = decl.manifest.contributes?.sessionActions ?? [];
    if (actions.length > 0) {
      this.declaredActions.set(decl.id, new Set(actions.map((a) => a.id)));
    } else {
      this.declaredActions.delete(decl.id);
    }
    this.syncCli();
  }

  attachSession(pluginId: string, session: PluginSession): void {
    this.sessions.set(pluginId, session);
    if (typeof session.onClosed === 'function') {
      session.onClosed(() => {
        if (this.sessions.get(pluginId) === session) {
          this.sessions.delete(pluginId);
          this.syncCli();
        }
      });
    }
    this.syncCli();
  }

  detachSession(pluginId: string, session?: PluginSession): void {
    if (!session || this.sessions.get(pluginId) === session) {
      this.sessions.delete(pluginId);
      this.syncCli();
    }
  }

  hasSessionActions(pluginId: string): boolean {
    const actions = this.declaredActions.get(pluginId);
    return actions !== undefined && actions.size > 0;
  }

  isRunning(pluginId: string): boolean {
    const session = this.sessions.get(pluginId);
    return session !== undefined && !session.closed;
  }

  private servesActions(pluginId: string): boolean {
    const session = this.sessions.get(pluginId);
    return session !== undefined && !session.closed && session.grantedCapabilities.includes(SESSIONS_ACTIONS_CAPABILITY);
  }

  listMcpTools(conversationId?: string): PluginMcpToolDescriptor[] {
    const binding = conversationId ? this.getTopicBinding?.(conversationId) : undefined;
    return resolveActivePluginMcpTools(this.buildToolSources(), binding);
  }

  /** The actions `plugin-call` would take from this conversation, per running plugin, in manifest order. */
  listActions(conversationId: string, pluginId?: string): PluginActionsEntry[] {
    const out: PluginActionsEntry[] = [];
    for (const plugin of this.configuredPlugins) {
      if (pluginId !== undefined && plugin.id !== pluginId) continue;
      if (!this.servesActions(plugin.id)) continue;
      const cliDecl = plugin.manifest.contributes?.cli;
      const activeCli = this.cliManager.activeEntryForPlugin(plugin.id);
      const subByAction = new Map<string, PluginCliSubcommandSpec>();
      for (const sub of cliDecl?.subcommands ?? []) {
        if (!subByAction.has(sub.action)) subByAction.set(sub.action, sub);
      }
      const actions = (plugin.manifest.contributes?.sessionActions ?? [])
        .filter((a) => this.isActionAllowedForConversation(plugin.id, a.id, conversationId))
        .map((a) => {
          const sub = subByAction.get(a.id);
          const params = a.params ?? (sub ? formatPluginCliActionParams(sub) : undefined);
          const cli = activeCli && sub ? formatPluginCliActionUsage(activeCli.name, sub) : undefined;
          return {
            id: a.id,
            title: a.title,
            ...(params ? { params } : {}),
            ...(cli ? { cli } : {}),
          };
        });
      if (actions.length > 0) {
        out.push({
          plugin: plugin.id,
          ...(activeCli ? { command: activeCli.name } : {}),
          actions,
        });
      }
    }
    return out;
  }

  lookupCliSpec(command: string): PluginCliSpecResult {
    const entry = this.cliManager.lookupActiveByCommand(command);
    if (!entry) {
      return {
        found: false,
        error: `plugin CLI command "${command}" is not enabled or not available`,
      };
    }
    return { found: true, plugin: entry.pluginId, cli: entry.cli };
  }

  viewCli(pluginId: string): PluginCliEntry | undefined {
    return this.cliManager.viewForPlugin(pluginId);
  }

  activeCliCommands(): string[] {
    return this.cliManager.activeCommandNames();
  }

  recordRemoteCliSkips(hostId: string, skipped: ReadonlyArray<{ name: string; path: string }>): void {
    this.cliManager.recordRemoteSkips(hostId, skipped);
  }

  clearRemoteCliSkips(hostId: string): void {
    this.cliManager.clearRemoteSkips(hostId);
  }

  private syncCli(): void {
    this.cliManager.sync(this.buildToolSources());
  }

  validateDeclaredTools(
    pluginId: string,
    toolNames: readonly string[]
  ): { ok: true; tools: string[] } | { ok: false; error: string } {
    const plugin = this.configuredPlugins.find((p) => p.id === pluginId);
    const declared = new Set((plugin?.manifest.contributes?.tools ?? []).map((t) => t.name));
    const normalized: string[] = [];
    const seen = new Set<string>();
    for (const rawName of toolNames) {
      const name = rawName.trim();
      if (!name || !declared.has(name)) {
        return {
          ok: false,
          error: `plugin "${pluginId}" does not declare tool "${rawName}"`,
        };
      }
      if (!seen.has(name)) {
        seen.add(name);
        normalized.push(name);
      }
    }
    return { ok: true, tools: normalized };
  }

  viewTools(pluginId: string): PluginToolsView | undefined {
    return buildPluginToolsView(this.buildToolSources(), pluginId);
  }

  private buildToolSources(): PluginToolSource[] {
    return this.configuredPlugins.map((plugin) => {
      const runningWithCapability = this.servesActions(plugin.id);
      return { id: plugin.id, manifest: plugin.manifest, runningWithCapability };
    });
  }

  async call(input: SessionActionCallInput): Promise<PluginCallResult> {
    const validated = validateParamsPayload(input.params);
    if (!validated.ok) {
      return { ok: false, code: 'invalid_params', error: this.redact(validated.error) };
    }

    const session = this.sessions.get(input.pluginId);
    if (!session || session.closed) {
      return {
        ok: false,
        code: 'plugin_unavailable',
        error: `plugin "${input.pluginId}" is not enabled or not running`,
      };
    }

    const actions = this.declaredActions.get(input.pluginId);
    if (!actions?.has(input.action) || !session.grantedCapabilities.includes(SESSIONS_ACTIONS_CAPABILITY)) {
      return {
        ok: false,
        code: 'action_not_found',
        error: `plugin "${input.pluginId}" does not declare session action "${input.action}"`,
      };
    }

    if (!this.isActionAllowedForConversation(input.pluginId, input.action, input.context.conversation)) {
      return {
        ok: false,
        code: 'action_not_found',
        error: `plugin "${input.pluginId}" action "${input.action}" is not bound to this conversation`,
      };
    }

    this.recordInteraction(input.pluginId, input.context.conversation);

    // Context is always constructed from gateway session identity,
    // never merged from or overridden by caller-supplied params.
    const callToken = randomUUID();
    const wireContext = buildWireContext(input.context, callToken);
    const timeoutMs = clampTimeoutMs(input.timeoutMs);

    this.activeCallTokens.set(callToken, { pluginId: input.pluginId, context: input.context });
    try {
      const result = await session.request(
        SESSIONS_METHODS.call,
        {
          action: input.action,
          params: validated.params,
          context: wireContext,
        },
        {
          timeoutMs,
          ...(input.signal ? { signal: input.signal } : {}),
        }
      );
      return { ok: true, result };
    } catch (err) {
      return this.mapCallError(input.pluginId, input.action, err, input.signal);
    } finally {
      this.activeCallTokens.delete(callToken);
    }
  }

  /**
   * Who made the `sessions.call` this token was minted for, while it has not returned; single use.
   * A grant asked for with it is decided by that conversation's `delegation.confirm` (invariant 6).
   */
  consumeCallToken(pluginId: string, token: string): SessionActionContext | undefined {
    const entry = this.activeCallTokens.get(token);
    if (!entry || entry.pluginId !== pluginId) return undefined;
    this.activeCallTokens.delete(token);
    return entry.context;
  }

  notifyConversationEnded(conversationId: string, reason: ConversationEndReason): void {
    const audience = this.pluginsByConversation.get(conversationId);
    if (!audience || audience.size === 0) return;

    const snapshot = new Set(audience);
    this.pluginsByConversation.delete(conversationId);
    for (const pluginId of snapshot) {
      const convs = this.interactedByPlugin.get(pluginId);
      if (convs) {
        convs.delete(conversationId);
        if (convs.size === 0) this.interactedByPlugin.delete(pluginId);
      }
    }

    this.recordEndedAudience(conversationId, snapshot);

    this.eventBus?.publish({
      source: CONVERSATIONS_EVENT_SOURCE,
      object: conversationId,
      type: reason === 'deleted' ? 'conversation.deleted' : 'conversation.ended',
      data: { conversation: conversationId, reason },
    });
  }

  hasConversation(pluginId: string, conversationId: string): boolean {
    return this.interactedByPlugin.get(pluginId)?.has(conversationId) === true;
  }

  private recordInteraction(pluginId: string, conversationId: string): void {
    let convs = this.interactedByPlugin.get(pluginId);
    if (!convs) {
      convs = new Set();
      this.interactedByPlugin.set(pluginId, convs);
    }
    convs.add(conversationId);

    let plugins = this.pluginsByConversation.get(conversationId);
    if (!plugins) {
      plugins = new Set();
      this.pluginsByConversation.set(conversationId, plugins);
    }
    plugins.add(pluginId);
  }

  private recordEndedAudience(conversationId: string, audience: Set<string>): void {
    const existing = this.endedAudiences.get(conversationId);
    if (existing) {
      for (const id of audience) existing.add(id);
      this.endedAudiences.delete(conversationId);
      this.endedAudiences.set(conversationId, existing);
      return;
    }
    this.endedAudiences.set(conversationId, audience);
    if (this.endedAudiences.size > MAX_ENDED_CONVERSATION_AUDIENCES) {
      const oldest = this.endedAudiences.keys().next().value;
      if (oldest !== undefined) this.endedAudiences.delete(oldest);
    }
  }

  private canReceiveEvent(pluginId: string, event: PluginEvent): boolean {
    if (!this.hasSessionActions(pluginId)) return false;
    if (this.interactedByPlugin.get(pluginId)?.has(event.object)) return true;
    return this.endedAudiences.get(event.object)?.has(pluginId) ?? false;
  }

  private isActionAllowedForConversation(
    pluginId: string,
    action: string,
    conversationId: string
  ): boolean {
    const plugin = this.configuredPlugins.find((p) => p.id === pluginId);
    const matchingTools = (plugin?.manifest.contributes?.tools ?? []).filter((t) => t.action === action);
    if (matchingTools.length === 0) return true;
    if (matchingTools.some((t) => t.scope !== 'bound')) return true;
    const binding = this.getTopicBinding?.(conversationId);
    if (!binding || binding.pluginId !== pluginId || !binding.tools?.length) return false;
    const boundSet = new Set(binding.tools);
    return matchingTools.some((t) => boundSet.has(t.name));
  }

  private buildSnapshot(object: string, pluginId: string | undefined): Record<string, unknown> {
    if (!pluginId || !this.hasSessionActions(pluginId)) {
      return object && object !== '*'
        ? { conversation: object, active: false }
        : { conversations: [] };
    }
    const convs = this.interactedByPlugin.get(pluginId);
    if (object && object !== '*') {
      return { conversation: object, active: convs?.has(object) ?? false };
    }
    return { conversations: convs ? [...convs].sort() : [] };
  }

  private mapCallError(
    pluginId: string,
    action: string,
    err: unknown,
    signal: AbortSignal | undefined
  ): Extract<PluginCallResult, { ok: false }> {
    if (err instanceof PluginRpcError) {
      if (
        err.code === PROTOCOL_ERROR_CODES.REQUEST_TIMEOUT ||
        err.code === PROTOCOL_ERROR_CODES.REQUEST_CANCELLED
      ) {
        return {
          ok: false,
          code: 'timeout',
          error: this.redact(`plugin "${pluginId}" action "${action}" timed out`),
          rpcCode: err.code,
        };
      }
      if (err.code === PROTOCOL_ERROR_CODES.CONNECTION_CLOSED) {
        return {
          ok: false,
          code: 'plugin_unavailable',
          error: this.redact(`plugin "${pluginId}" disconnected while running "${action}"`),
          rpcCode: err.code,
        };
      }
      return {
        ok: false,
        code: 'plugin_rejected',
        error: this.redact(err.message),
        rpcCode: err.code,
      };
    }
    if (signal?.aborted) {
      return {
        ok: false,
        code: 'timeout',
        error: this.redact(`plugin "${pluginId}" action "${action}" was cancelled`),
      };
    }
    return {
      ok: false,
      code: 'plugin_rejected',
      error: this.redact(err instanceof Error ? err.message : String(err)),
    };
  }
}
