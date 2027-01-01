import { z } from 'zod';
import type { LocalizedText } from '../../core/localized-text.js';
import { isKnownIconName } from '../../platform/webui/icons.js';
import type { PluginCapabilityRegistry } from './capabilities.js';
import {
  ENTRY_ID_RE,
  VIEW_ID_RE,
  localizedTextSchema,
  type GatewayPluginEntry,
  type GatewayPluginEntryShow,
  type GatewayPluginEntryWhere,
  type GatewayPluginManifest,
  type GatewayPluginView,
} from './manifest.js';
import { PROTOCOL_ERROR_CODES } from './protocol.js';
import { PluginRpcError } from './rpc.js';
import type { PluginSession } from './session.js';

export const UI_ENTRIES_CAPABILITY = 'ui.entries';
export const UI_SET_ENTRIES_METHOD = 'ui.set-entries';
export const UI_ACTION_METHOD = 'ui.action';

export const MAX_DYNAMIC_ENTRIES_PER_SCOPE = 100;
export const MAX_ENTRY_BADGE_NUMBER = 9999;
export const DEFAULT_ENTRY_ACTION_TIMEOUT_MS = 15_000;
export const MAX_ENTRY_ACTION_MESSAGE_CHARS = 500;
export const FALLBACK_ENTRY_ICON = 'plug' as const;

const GLOBAL_SCOPE = '__global__';

export type EntryBadgeValue = number | 'dot' | null;

const EntryBadgeSchema = z.union([
  z.number().int().min(0).max(MAX_ENTRY_BADGE_NUMBER),
  z.literal('dot'),
  z.null(),
]);

const DynamicEntryItemSchema = z
  .object({
    id: z.string().regex(ENTRY_ID_RE, 'entry id must be lowercase dot-separated segments'),
    visible: z.boolean(),
    title: localizedTextSchema({ trim: true, min: 1, max: 80 }).optional(),
    badge: EntryBadgeSchema.optional(),
  })
  .strict();

export const SetEntriesParamsSchema = z
  .object({
    conversation: z.string().trim().min(1).max(256).optional(),
    items: z.array(DynamicEntryItemSchema).max(MAX_DYNAMIC_ENTRIES_PER_SCOPE),
  })
  .strict()
  .superRefine((params, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < params.items.length; i++) {
      const id = params.items[i]!.id;
      if (seen.has(id)) {
        ctx.addIssue({ code: 'custom', path: ['items', i, 'id'], message: `duplicate entry id "${id}"` });
        return;
      }
      seen.add(id);
    }
  });

const ActionOpenViewSchema = z
  .object({
    view: z.string().regex(VIEW_ID_RE, 'view id must be lowercase dot-separated segments'),
    topic: z.string().trim().min(1).max(256).optional(),
    params: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

const EntryActionResponseSchema = z
  .object({
    message: z.string().trim().max(MAX_ENTRY_ACTION_MESSAGE_CHARS).optional(),
    openView: ActionOpenViewSchema.optional(),
  })
  .strict();

export interface PluginEntryRuntime {
  readonly id: string;
  readonly state: string;
  readonly manifest: GatewayPluginManifest;
  readonly capabilities: readonly string[];
  readonly session?: PluginSession;
}

export interface PluginEntryManagerOptions {
  readonly getPlugin: (pluginId: string) => PluginEntryRuntime | undefined;
  readonly listPlugins: () => readonly PluginEntryRuntime[];
  readonly hasDeclaredEntriesAny?: () => boolean;
  readonly isKnownConversation?: (pluginId: string, conversation: string) => boolean;
  readonly actionTimeoutMs?: number;
  readonly onChange?: () => void;
}

interface DynamicEntryState {
  readonly visible: boolean;
  readonly title?: LocalizedText;
  readonly badge?: EntryBadgeValue;
}

export interface ResolvedEntryTopicState {
  readonly visible: boolean;
  readonly title?: LocalizedText;
  readonly badge?: EntryBadgeValue;
}

export interface ResolvedPluginEntry {
  readonly pluginId: string;
  readonly id: string;
  readonly where: GatewayPluginEntryWhere;
  readonly title: LocalizedText;
  readonly icon: string;
  readonly show: GatewayPluginEntryShow;
  readonly visible: boolean;
  readonly badge: EntryBadgeValue;
  readonly view?: string;
  readonly place?: GatewayPluginView['place'];
  readonly action?: string;
  readonly topics?: Readonly<Record<string, ResolvedEntryTopicState>>;
}

export interface DeclaredEntrySummary {
  readonly id: string;
  readonly where: GatewayPluginEntryWhere;
  readonly title: LocalizedText;
  readonly icon: string;
  readonly resolvedIcon: string;
  readonly iconFallback: boolean;
  readonly show: GatewayPluginEntryShow;
  readonly view?: string;
  readonly action?: string;
}

export interface EntryActionInput {
  readonly plugin: string;
  readonly entry: string;
  readonly topic?: string;
  readonly conversation?: string;
  readonly message?: string;
  readonly signal?: AbortSignal;
}

export type EntryActionErrorCode =
  | 'unknown_plugin'
  | 'plugin_not_running'
  | 'capability_unavailable'
  | 'unknown_entry'
  | 'entry_not_action'
  | 'entry_not_visible'
  | 'invalid_response'
  | 'timeout'
  | 'cancelled'
  | 'plugin_error';

export type EntryActionResult =
  | {
      readonly ok: true;
      readonly message?: string;
      readonly openView?: {
        readonly plugin: string;
        readonly view: string;
        readonly title: LocalizedText;
        readonly topic?: string;
        readonly params?: Record<string, unknown>;
      };
    }
  | {
      readonly ok: false;
      readonly status: number;
      readonly code: EntryActionErrorCode;
      readonly error: string;
    };

export function resolveEntryIcon(iconName: string): { readonly resolved: string; readonly fallback: boolean } {
  if (isKnownIconName(iconName)) {
    return { resolved: iconName, fallback: false };
  }
  return { resolved: FALLBACK_ENTRY_ICON, fallback: true };
}

export function summarizeDeclaredEntries(entries: readonly GatewayPluginEntry[] | undefined): DeclaredEntrySummary[] {
  if (!entries || entries.length === 0) return [];
  return entries.map((e) => {
    const { resolved, fallback } = resolveEntryIcon(e.icon);
    return {
      id: e.id,
      where: e.where,
      title: e.title,
      icon: e.icon,
      resolvedIcon: resolved,
      iconFallback: fallback,
      show: e.show,
      ...(e.view !== undefined ? { view: e.view } : {}),
      ...(e.action !== undefined ? { action: e.action } : {}),
    };
  });
}

function normalizeBadge(badge: EntryBadgeValue | undefined): EntryBadgeValue {
  if (badge === undefined || badge === null || badge === 0) return null;
  return badge;
}

export class PluginEntryManager {
  private readonly opts: PluginEntryManagerOptions;
  private readonly actionTimeoutMs: number;
  /** pluginId -> scopeKey ('__global__' or conversationKey) -> entryId -> dynamic state */
  private readonly dynamic = new Map<string, Map<string, Map<string, DynamicEntryState>>>();
  /** Conversations handed to a plugin via ui.action so it may subsequently call ui.set-entries for them. */
  private readonly actionConversations = new Map<string, Set<string>>();

  constructor(opts: PluginEntryManagerOptions) {
    this.opts = opts;
    this.actionTimeoutMs = opts.actionTimeoutMs ?? DEFAULT_ENTRY_ACTION_TIMEOUT_MS;
  }

  hasDeclaredEntries(): boolean {
    if (this.opts.hasDeclaredEntriesAny) return this.opts.hasDeclaredEntriesAny();
    return this.opts.listPlugins().some((p) => (p.manifest.contributes?.entries?.length ?? 0) > 0);
  }

  setEntries(pluginId: string, rawParams: unknown): { ok: true; scope: string; count: number } {
    const parsed = SetEntriesParamsSchema.safeParse(rawParams);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.INVALID_PARAMS,
        issue ? `${issue.path.join('.') || 'params'}: ${issue.message}` : 'invalid ui.set-entries params'
      );
    }
    const plugin = this.opts.getPlugin(pluginId);
    if (!plugin || plugin.state !== 'running') {
      throw new PluginRpcError(PROTOCOL_ERROR_CODES.CONNECTION_CLOSED, 'plugin is not running');
    }
    this.assertDeclaredEntryIds(plugin, parsed.data.items);
    const { conversation, items } = parsed.data;
    if (conversation !== undefined && !this.canAccessConversation(pluginId, conversation)) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        `conversation "${conversation}" has not been granted to plugin "${pluginId}"`
      );
    }
    this.replaceDynamicScope(pluginId, conversation ?? GLOBAL_SCOPE, items);
    this.opts.onChange?.();
    return { ok: true, scope: conversation ?? 'global', count: items.length };
  }

  private assertDeclaredEntryIds(
    plugin: PluginEntryRuntime,
    items: ReadonlyArray<z.infer<typeof SetEntriesParamsSchema>['items'][number]>
  ): void {
    const declared = new Set((plugin.manifest.contributes?.entries ?? []).map((e) => e.id));
    for (const item of items) {
      if (!declared.has(item.id)) {
        throw new PluginRpcError(
          PROTOCOL_ERROR_CODES.INVALID_PARAMS,
          `entry "${item.id}" is not declared in manifest contributes.entries`
        );
      }
    }
  }

  private replaceDynamicScope(
    pluginId: string,
    scopeKey: string,
    items: ReadonlyArray<z.infer<typeof SetEntriesParamsSchema>['items'][number]>
  ): void {
    if (items.length === 0) {
      const existing = this.dynamic.get(pluginId);
      existing?.delete(scopeKey);
      if (existing && existing.size === 0) this.dynamic.delete(pluginId);
      return;
    }
    let pluginScopes = this.dynamic.get(pluginId);
    if (!pluginScopes) {
      pluginScopes = new Map();
      this.dynamic.set(pluginId, pluginScopes);
    }
    const nextScope = new Map<string, DynamicEntryState>();
    for (const item of items) {
      nextScope.set(item.id, {
        visible: item.visible,
        ...(item.title !== undefined ? { title: item.title } : {}),
        ...(item.badge !== undefined ? { badge: item.badge } : {}),
      });
    }
    pluginScopes.set(scopeKey, nextScope);
  }

  clearPlugin(pluginId: string): void {
    const hadDynamic = this.dynamic.delete(pluginId);
    this.actionConversations.delete(pluginId);
    const plugin = this.opts.getPlugin(pluginId);
    const hadDeclared = (plugin?.manifest.contributes?.entries?.length ?? 0) > 0;
    if (hadDynamic || hadDeclared) {
      this.opts.onChange?.();
    }
  }

  clearConversation(conversation: string): void {
    let changed = false;
    for (const [pluginId, scopes] of this.dynamic) {
      if (scopes.delete(conversation)) {
        changed = true;
        if (scopes.size === 0) this.dynamic.delete(pluginId);
      }
    }
    for (const convs of this.actionConversations.values()) {
      convs.delete(conversation);
    }
    if (changed) {
      this.opts.onChange?.();
    }
  }

  listEntries(resolveTopicId?: (conversation: string) => string | undefined): ResolvedPluginEntry[] {
    const out: ResolvedPluginEntry[] = [];
    for (const plugin of this.opts.listPlugins()) {
      if (plugin.state !== 'running') continue;
      const declared = plugin.manifest.contributes?.entries;
      if (!declared || declared.length === 0) continue;
      const scopes = this.dynamic.get(plugin.id);
      const globalMap = scopes?.get(GLOBAL_SCOPE);
      const views = plugin.manifest.contributes?.views;
      for (const decl of declared) {
        const place = decl.view === undefined ? undefined : views?.find((v) => v.id === decl.view)?.place;
        out.push(this.resolveDeclaredEntry(plugin.id, decl, globalMap?.get(decl.id), scopes, resolveTopicId, place));
      }
    }
    return out;
  }

  private resolveDeclaredEntry(
    pluginId: string,
    decl: GatewayPluginEntry,
    globalDyn: DynamicEntryState | undefined,
    scopes: Map<string, Map<string, DynamicEntryState>> | undefined,
    resolveTopicId?: (conversation: string) => string | undefined,
    place?: GatewayPluginView['place']
  ): ResolvedPluginEntry {
    const topics = this.collectTopicStates(decl.id, scopes, resolveTopicId);
    return {
      pluginId,
      id: decl.id,
      where: decl.where,
      title: globalDyn?.title ?? decl.title,
      icon: resolveEntryIcon(decl.icon).resolved,
      show: decl.show,
      visible: globalDyn ? globalDyn.visible : decl.show === 'always',
      badge: normalizeBadge(globalDyn?.badge),
      ...(decl.view !== undefined ? { view: decl.view } : {}),
      ...(place !== undefined ? { place } : {}),
      ...(decl.action !== undefined ? { action: decl.action } : {}),
      ...(topics ? { topics } : {}),
    };
  }

  private collectTopicStates(
    entryId: string,
    scopes: Map<string, Map<string, DynamicEntryState>> | undefined,
    resolveTopicId?: (conversation: string) => string | undefined
  ): Record<string, ResolvedEntryTopicState> | undefined {
    if (!scopes) return undefined;
    const topics: Record<string, ResolvedEntryTopicState> = {};
    let hasTopics = false;
    for (const [scopeKey, entryMap] of scopes) {
      if (scopeKey === GLOBAL_SCOPE) continue;
      const dyn = entryMap.get(entryId);
      if (!dyn) continue;
      const topicId = resolveTopicId ? resolveTopicId(scopeKey) : scopeKey;
      if (!topicId) continue;
      topics[topicId] = {
        visible: dyn.visible,
        ...(dyn.title !== undefined ? { title: dyn.title } : {}),
        ...(dyn.badge !== undefined ? { badge: normalizeBadge(dyn.badge) } : {}),
      };
      hasTopics = true;
    }
    return hasTopics ? topics : undefined;
  }

  isEntryVisible(pluginId: string, entryId: string, conversation?: string): boolean {
    const plugin = this.opts.getPlugin(pluginId);
    if (!plugin || plugin.state !== 'running') return false;
    const decl = plugin.manifest.contributes?.entries?.find((e) => e.id === entryId);
    if (!decl) return false;
    const scopes = this.dynamic.get(pluginId);
    if (conversation !== undefined) {
      const convState = scopes?.get(conversation)?.get(entryId);
      if (convState) return convState.visible;
    }
    const globalState = scopes?.get(GLOBAL_SCOPE)?.get(entryId);
    if (globalState) return globalState.visible;
    return decl.show === 'always';
  }

  async invokeAction(input: EntryActionInput): Promise<EntryActionResult> {
    const plugin = this.opts.getPlugin(input.plugin);
    if (!plugin) {
      return { ok: false, status: 404, code: 'unknown_plugin', error: 'Plugin not found.' };
    }
    if (plugin.state !== 'running' || !plugin.session) {
      return { ok: false, status: 409, code: 'plugin_not_running', error: 'Plugin is not running.' };
    }
    if (!plugin.capabilities.includes(UI_ENTRIES_CAPABILITY)) {
      return {
        ok: false,
        status: 403,
        code: 'capability_unavailable',
        error: 'Plugin does not have the ui.entries capability.',
      };
    }
    const decl = plugin.manifest.contributes?.entries?.find((e) => e.id === input.entry);
    if (!decl) {
      return { ok: false, status: 404, code: 'unknown_entry', error: 'Entry not found.' };
    }
    if (decl.action === undefined) {
      return { ok: false, status: 400, code: 'entry_not_action', error: 'Entry is not an action.' };
    }
    if (!this.isEntryVisible(plugin.id, decl.id, input.conversation)) {
      return { ok: false, status: 403, code: 'entry_not_visible', error: 'Entry is not currently visible.' };
    }

    if (input.conversation) {
      let set = this.actionConversations.get(plugin.id);
      if (!set) {
        set = new Set();
        this.actionConversations.set(plugin.id, set);
      }
      set.add(input.conversation);
    }

    const context: Record<string, unknown> = {
      operator: 'owner',
      actor: 'operator',
      pluginId: plugin.id,
      ...(input.conversation !== undefined ? { conversation: input.conversation } : {}),
      ...(input.topic !== undefined ? { topic: input.topic } : {}),
      ...(input.message !== undefined ? { message: input.message } : {}),
    };

    try {
      const raw = await plugin.session.request(
        UI_ACTION_METHOD,
        { entry: decl.id, action: decl.action, context },
        { timeoutMs: this.actionTimeoutMs, ...(input.signal ? { signal: input.signal } : {}) }
      );
      return this.parseActionResponse(plugin, raw);
    } catch (err) {
      return this.mapActionError(err, input.signal?.aborted === true);
    }
  }

  private parseActionResponse(plugin: PluginEntryRuntime, raw: unknown): EntryActionResult {
    if (raw === null || raw === undefined) {
      return { ok: true };
    }
    const parsed = EntryActionResponseSchema.safeParse(raw);
    if (!parsed.success) {
      return { ok: false, status: 502, code: 'invalid_response', error: 'Plugin returned an invalid action response.' };
    }
    const { message, openView } = parsed.data;
    if (!openView) {
      return { ok: true, ...(message ? { message } : {}) };
    }
    const declaredView = plugin.manifest.contributes?.views?.find((v) => v.id === openView.view);
    if (!declaredView) {
      return {
        ok: false,
        status: 502,
        code: 'invalid_response',
        error: `Plugin requested undeclared view "${openView.view}".`,
      };
    }
    return {
      ok: true,
      ...(message ? { message } : {}),
      openView: {
        plugin: plugin.id,
        view: declaredView.id,
        title: declaredView.title,
        ...(openView.topic !== undefined ? { topic: openView.topic } : {}),
        ...(openView.params !== undefined ? { params: openView.params } : {}),
      },
    };
  }

  private mapActionError(err: unknown, aborted: boolean): EntryActionResult {
    if (aborted) {
      return { ok: false, status: 499, code: 'cancelled', error: 'Action was cancelled.' };
    }
    if (err instanceof PluginRpcError) {
      if (err.code === PROTOCOL_ERROR_CODES.REQUEST_TIMEOUT) {
        return { ok: false, status: 504, code: 'timeout', error: 'Plugin action timed out.' };
      }
      if (err.code === PROTOCOL_ERROR_CODES.REQUEST_CANCELLED) {
        return { ok: false, status: 499, code: 'cancelled', error: 'Action was cancelled.' };
      }
      return { ok: false, status: 502, code: 'plugin_error', error: err.message || 'Plugin action failed.' };
    }
    const msg = err instanceof Error ? err.message : 'Plugin action failed.';
    return { ok: false, status: 502, code: 'plugin_error', error: msg };
  }

  private canAccessConversation(pluginId: string, conversation: string): boolean {
    if (this.actionConversations.get(pluginId)?.has(conversation)) return true;
    if (!this.opts.isKnownConversation) return true;
    return this.opts.isKnownConversation(pluginId, conversation);
  }
}

export function registerUiEntriesCapability(
  registry: PluginCapabilityRegistry,
  manager: PluginEntryManager
): void {
  registry.register({
    name: UI_ENTRIES_CAPABILITY,
    methods: {
      [UI_SET_ENTRIES_METHOD]: {
        paramsSchema: SetEntriesParamsSchema,
        handler: (params, ctx) => manager.setEntries(ctx.pluginId, params),
      },
    },
  });
}
