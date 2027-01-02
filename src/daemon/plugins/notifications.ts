import { z } from 'zod';
import type { LocalizedText } from '../../core/localized-text.js';
import { StateFile } from '../../platform/state-file.js';
import { defineCapabilityMethod, type PluginCapabilityRegistry } from './capabilities.js';
import {
  VIEW_ID_RE,
  localizedTextSchema,
  type GatewayPluginManifest,
} from './manifest.js';
import { PROTOCOL_ERROR_CODES } from './protocol.js';
import { PluginRpcError } from './rpc.js';

export const UI_NOTIFICATIONS_CAPABILITY = 'ui.notifications';
export const UI_NOTIFY_METHOD = 'ui.notify';

export const MAX_NOTIFICATIONS_PER_PLUGIN = 50;
export const MAX_NOTIFICATIONS_TOTAL = 200;
export const NOTIFICATION_GROUP_ID_RE = /^[a-z][a-z0-9._-]{0,63}$/;

const NotifyOpenViewSchema = z
  .object({
    view: z.string().regex(VIEW_ID_RE, 'view id must be lowercase dot-separated segments'),
    title: localizedTextSchema({ trim: true, min: 1, max: 120 }).optional(),
    key: z.string().trim().min(1).max(128).optional(),
    topic: z.string().trim().min(1).max(256).optional(),
    params: z.record(z.string(), z.unknown()).optional(),
    mode: z.enum(['tab', 'fullscreen']).optional(),
  })
  .strict();

const NotifyGroupSchema = z
  .object({
    id: z
      .string()
      .regex(NOTIFICATION_GROUP_ID_RE, 'group id must start with a lowercase letter and be at most 64 chars')
      .optional(),
    title: localizedTextSchema({ trim: true, min: 1, max: 80 }).optional(),
  })
  .strict();

export const NotifyParamsSchema = z
  .object({
    operationId: z.string().trim().min(1).max(128),
    id: z.string().trim().min(1).max(128).optional(),
    group: NotifyGroupSchema.optional(),
    title: localizedTextSchema({ trim: true, min: 1, max: 200 }),
    body: localizedTextSchema({ trim: true, min: 1, max: 500 }).optional(),
    push: z.boolean().optional(),
    tag: z.string().trim().min(1).max(128).optional(),
    topic: z.string().trim().min(1).max(256).optional(),
    openView: NotifyOpenViewSchema.optional(),
    at: z.number().int().positive().optional(),
  })
  .strict();

export type NotifyParams = z.infer<typeof NotifyParamsSchema>;

export interface PluginNotificationOpenView {
  readonly view: string;
  readonly title?: LocalizedText;
  readonly key?: string;
  readonly topic?: string;
  readonly params?: Record<string, unknown>;
  readonly mode?: 'tab' | 'fullscreen';
}

export interface StoredPluginNotification {
  readonly pluginId: string;
  readonly id: string;
  readonly groupId: string;
  readonly groupTitle: LocalizedText;
  readonly title: LocalizedText;
  readonly body?: LocalizedText;
  readonly at: number;
  readonly topic?: string;
  readonly openView?: PluginNotificationOpenView;
}

export interface PluginNotificationPushPayload {
  readonly pluginId: string;
  readonly id: string;
  readonly title: LocalizedText;
  readonly body?: LocalizedText;
  readonly tag?: string;
  readonly topic?: string;
  readonly openView?: PluginNotificationOpenView;
}

export interface PluginNotificationRuntime {
  readonly id: string;
  readonly manifest: GatewayPluginManifest;
}

export interface PluginNotificationsManagerOptions {
  readonly getPlugin: (pluginId: string) => PluginNotificationRuntime | undefined;
  readonly stateFilePath?: string;
  readonly now?: () => number;
  readonly sendPush?: (payload: PluginNotificationPushPayload) => boolean;
  readonly onChange?: () => void;
  readonly onLog?: (message: string) => void;
}

export interface NotifyResult {
  readonly ok: true;
  readonly id: string;
  readonly pushed: boolean;
}

const StoredNotificationSchema = z.object({
  pluginId: z.string().min(1),
  id: z.string().min(1),
  groupId: z.string().min(1),
  groupTitle: localizedTextSchema({ trim: true, min: 1, max: 80 }),
  title: localizedTextSchema({ trim: true, min: 1, max: 200 }),
  body: localizedTextSchema({ trim: true, min: 1, max: 500 }).optional(),
  at: z.number().int().positive(),
  topic: z.string().min(1).optional(),
  openView: NotifyOpenViewSchema.optional(),
});

const PersistedNotificationsSchema = z.object({
  version: z.literal(1),
  items: z.array(StoredNotificationSchema),
});

function trimItems(items: StoredPluginNotification[]): StoredPluginNotification[] {
  const sorted = [...items].sort((a, b) => b.at - a.at);
  const perPlugin = new Map<string, number>();
  const kept: StoredPluginNotification[] = [];
  for (const item of sorted) {
    const count = perPlugin.get(item.pluginId) ?? 0;
    if (count >= MAX_NOTIFICATIONS_PER_PLUGIN) continue;
    perPlugin.set(item.pluginId, count + 1);
    kept.push(item);
    if (kept.length >= MAX_NOTIFICATIONS_TOTAL) break;
  }
  return kept;
}

function buildOpenView(
  openView: NotifyParams['openView'],
  manifest: GatewayPluginManifest
): PluginNotificationOpenView | undefined {
  if (!openView) return undefined;
  const declared = manifest.contributes?.views?.find((v) => v.id === openView.view);
  if (!declared) {
    throw new PluginRpcError(
      PROTOCOL_ERROR_CODES.INVALID_PARAMS,
      `openView "${openView.view}" is not declared in contributes.views`,
      { reason: 'undeclared_view', view: openView.view }
    );
  }
  return {
    view: declared.id,
    title: openView.title ?? declared.title,
    ...(openView.key !== undefined ? { key: openView.key } : {}),
    ...(openView.topic !== undefined ? { topic: openView.topic } : {}),
    ...(openView.params !== undefined ? { params: openView.params } : {}),
    ...(openView.mode !== undefined ? { mode: openView.mode } : {}),
  };
}

/**
 * Stores recent gateway plugin notifications (for the WebUI notifications panel) and forwards
 * push-enabled notifications to WebUI push subscribers.
 */
export class PluginNotificationsManager {
  private readonly opts: PluginNotificationsManagerOptions;
  private readonly stateFile?: StateFile;
  private items: StoredPluginNotification[] = [];

  constructor(opts: PluginNotificationsManagerOptions) {
    this.opts = opts;
    if (opts.stateFilePath) {
      this.stateFile = new StateFile(opts.stateFilePath, {
        tag: 'plugins',
        unsaved: 'plugin notifications are not saved',
        lost: 'stored plugin notifications could not be read',
        ...(opts.onLog ? { log: opts.onLog } : {}),
      });
      this.loadFromDisk();
    }
  }

  notify(pluginId: string, rawParams: NotifyParams): NotifyResult {
    const plugin = this.opts.getPlugin(pluginId);
    if (!plugin) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
        `plugin "${pluginId}" is not available`,
        { reason: 'unknown_plugin' }
      );
    }
    const id = rawParams.id ?? rawParams.operationId;
    if (this.items.some((item) => item.pluginId === pluginId && item.id === id)) {
      return { ok: true, id, pushed: false };
    }
    const openView = buildOpenView(rawParams.openView, plugin.manifest);
    const groupId = rawParams.group?.id ?? 'default';
    const groupTitle = rawParams.group?.title ?? plugin.manifest.name;
    const at = rawParams.at ?? (this.opts.now?.() ?? Date.now());
    const stored: StoredPluginNotification = {
      pluginId,
      id,
      groupId,
      groupTitle,
      title: rawParams.title,
      ...(rawParams.body !== undefined ? { body: rawParams.body } : {}),
      at,
      ...(rawParams.topic !== undefined ? { topic: rawParams.topic } : {}),
      ...(openView !== undefined ? { openView } : {}),
    };
    this.items = trimItems([stored, ...this.items]);
    this.persist();
    this.opts.onChange?.();
    const pushed = this.dispatchPush(pluginId, id, rawParams, openView);
    return { ok: true, id, pushed };
  }

  private dispatchPush(
    pluginId: string,
    id: string,
    rawParams: NotifyParams,
    openView: PluginNotificationOpenView | undefined
  ): boolean {
    if (rawParams.push === false || !this.opts.sendPush) return false;
    try {
      return this.opts.sendPush({
        pluginId,
        id,
        title: rawParams.title,
        ...(rawParams.body !== undefined ? { body: rawParams.body } : {}),
        ...(rawParams.tag !== undefined ? { tag: rawParams.tag } : {}),
        ...(rawParams.topic !== undefined ? { topic: rawParams.topic } : {}),
        ...(openView !== undefined ? { openView } : {}),
      });
    } catch (err) {
      this.opts.onLog?.(
        `[plugins] push notification failed for ${pluginId}/${id}: ${err instanceof Error ? err.message : String(err)}`
      );
      return false;
    }
  }

  list(resolveTopicId?: (conversation: string) => string | undefined): StoredPluginNotification[] {
    return this.items.map((item) => {
      const resolvedTopic = item.topic && resolveTopicId ? resolveTopicId(item.topic) : item.topic;
      const resolvedViewTopic =
        item.openView?.topic && resolveTopicId ? resolveTopicId(item.openView.topic) : item.openView?.topic;
      const openView = item.openView
        ? {
            ...item.openView,
            ...(resolvedViewTopic !== undefined ? { topic: resolvedViewTopic } : {}),
          }
        : undefined;
      return {
        ...item,
        ...(resolvedTopic !== undefined ? { topic: resolvedTopic } : {}),
        ...(openView !== undefined ? { openView } : {}),
      };
    });
  }

  private loadFromDisk(): void {
    if (!this.stateFile) return;
    const res = this.stateFile.read();
    if ('missing' in res) return;
    if ('damage' in res) {
      this.stateFile.recover(res.damage, () => this.persist());
      return;
    }
    const parsed = PersistedNotificationsSchema.safeParse(res.data);
    if (!parsed.success) {
      this.stateFile.recover('schema mismatch', () => this.persist());
      return;
    }
    this.items = trimItems(parsed.data.items as StoredPluginNotification[]);
  }

  private persist(): void {
    if (!this.stateFile) return;
    try {
      this.stateFile.write(JSON.stringify({ version: 1, items: this.items }));
    } catch (err) {
      this.opts.onLog?.(
        `[plugins] failed to persist plugin notifications: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
}

export function registerUiNotificationsCapability(
  registry: PluginCapabilityRegistry,
  manager: PluginNotificationsManager
): void {
  registry.register({
    name: UI_NOTIFICATIONS_CAPABILITY,
    methods: {
      [UI_NOTIFY_METHOD]: defineCapabilityMethod({
        paramsSchema: NotifyParamsSchema,
        sideEffect: true,
        handler: (params, ctx) => manager.notify(ctx.pluginId, params),
      }),
    },
  });
}
