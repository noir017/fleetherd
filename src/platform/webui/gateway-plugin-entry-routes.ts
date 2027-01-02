import type { IncomingMessage, ServerResponse } from 'node:http';
import type {
  GatewayPluginEntriesPanel,
  GatewayPluginNotificationsPanel,
  ManagedTopicControlActionName,
  ManagedTopicControlResult,
  ManagedTopicVisibilityResult,
} from '../workbench.js';
import {
  GatewayPluginEntryActionRequestSchema,
  ManagedTopicControlRequestSchema,
  ManagedTopicVisibilityRequestSchema,
  type parseBody,
} from './protocol.js';

export const MAX_ENTRY_ACTION_BODY_BYTES = 16 * 1024;
export const MAX_MANAGED_CONTROL_BODY_BYTES = 4 * 1024;

interface EntryRq {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  sessionKey?: string;
}

interface EntryRouteCtx {
  readonly room: {
    gatewayPluginEntries(): GatewayPluginEntriesPanel | null;
    gatewayPluginNotifications(): GatewayPluginNotificationsPanel | null;
    resolveTopicIdForConversation(conversation: string): string | undefined;
    conversationKeyForTopic(topicId: string): string;
    controlManagedTopic(topicId: string, action: ManagedTopicControlActionName): ManagedTopicControlResult;
    revealManagedTopic(topicId: string): ManagedTopicVisibilityResult;
    readonly topics: { has(id: string): boolean };
  };
}

export interface GatewayPluginEntryRouteTools {
  send(req: IncomingMessage, res: ServerResponse, status: number, payload: unknown): void;
  readBody<T>(
    req: IncomingMessage,
    res: ServerResponse,
    schema: Parameters<typeof parseBody<T>>[0],
    logRefusals?: boolean,
    maxBytes?: number
  ): Promise<T | undefined>;
}

export interface GatewayPluginEntryRoute {
  method: string;
  path: string;
  run: (rq: EntryRq, ctx: EntryRouteCtx) => Promise<void> | void;
}

export function gatewayPluginEntryRoutes(tools: GatewayPluginEntryRouteTools): GatewayPluginEntryRoute[] {
  const { send, readBody } = tools;

  const list: GatewayPluginEntryRoute['run'] = ({ req, res }, ctx) => {
    const panel = ctx.room.gatewayPluginEntries();
    if (!panel) {
      return send(req, res, 200, { ok: true, entries: [] });
    }
    const entries = panel.list((conv) => ctx.room.resolveTopicIdForConversation(conv));
    send(req, res, 200, { ok: true, entries });
  };

  const listNotifications: GatewayPluginEntryRoute['run'] = ({ req, res }, ctx) => {
    const panel = ctx.room.gatewayPluginNotifications();
    if (!panel) {
      return send(req, res, 200, { ok: true, notifications: [] });
    }
    const notifications = panel.list().map((item) => {
      const resolvedTopic = item.topic ? ctx.room.resolveTopicIdForConversation(item.topic) : undefined;
      const resolvedViewTopic = item.openView?.topic
        ? ctx.room.resolveTopicIdForConversation(item.openView.topic)
        : undefined;
      return {
        ...item,
        ...(resolvedTopic !== undefined ? { topic: resolvedTopic } : {}),
        ...(item.openView
          ? {
              openView: {
                ...item.openView,
                ...(resolvedViewTopic !== undefined ? { topic: resolvedViewTopic } : {}),
              },
            }
          : {}),
      };
    });
    send(req, res, 200, { ok: true, notifications });
  };

  const action: GatewayPluginEntryRoute['run'] = async ({ req, res, sessionKey }, ctx) => {
    const body = await readBody(
      req,
      res,
      GatewayPluginEntryActionRequestSchema,
      false,
      MAX_ENTRY_ACTION_BODY_BYTES
    );
    if (!body) return;
    if (!sessionKey) {
      return send(req, res, 401, { ok: false, error: 'not signed in' });
    }
    if (body.topic !== undefined && !ctx.room.topics.has(body.topic)) {
      return send(req, res, 404, { ok: false, code: 'unknown_topic', error: 'Topic not found.' });
    }
    const panel = ctx.room.gatewayPluginEntries();
    if (!panel) {
      return send(req, res, 404, { ok: false, code: 'unknown_plugin', error: 'Plugin not found.' });
    }
    const conversation = body.topic !== undefined ? ctx.room.conversationKeyForTopic(body.topic) : undefined;
    const ac = new AbortController();
    const onClose = (): void => {
      if (!ac.signal.aborted) ac.abort();
    };
    req.on('close', onClose);
    res.on('close', onClose);
    try {
      const result = await panel.invokeAction({
        plugin: body.plugin,
        entry: body.entry,
        ...(body.topic !== undefined ? { topic: body.topic } : {}),
        ...(conversation !== undefined ? { conversation } : {}),
        ...(body.message !== undefined ? { message: body.message } : {}),
        signal: ac.signal,
      });
      if (res.writableEnded || res.destroyed) return;
      if (result.ok) return send(req, res, 200, result);
      send(req, res, result.status, result);
    } finally {
      req.off('close', onClose);
      res.off('close', onClose);
    }
  };

  const managedControl: GatewayPluginEntryRoute['run'] = async ({ req, res, sessionKey }, ctx) => {
    const body = await readBody(
      req,
      res,
      ManagedTopicControlRequestSchema,
      false,
      MAX_MANAGED_CONTROL_BODY_BYTES
    );
    if (!body) return;
    if (!sessionKey) {
      return send(req, res, 401, { ok: false, error: 'not signed in' });
    }
    if (!ctx.room.topics.has(body.topic)) {
      return send(req, res, 404, { ok: false, error: 'Topic not found.' });
    }
    const result = ctx.room.controlManagedTopic(body.topic, body.action);
    if (result.ok) return send(req, res, 200, result);
    send(req, res, result.status, { ok: false, error: result.error });
  };

  const managedVisibility: GatewayPluginEntryRoute['run'] = async ({ req, res, sessionKey }, ctx) => {
    const body = await readBody(
      req,
      res,
      ManagedTopicVisibilityRequestSchema,
      false,
      MAX_MANAGED_CONTROL_BODY_BYTES
    );
    if (!body) return;
    if (!sessionKey) {
      return send(req, res, 401, { ok: false, error: 'not signed in' });
    }
    if (!ctx.room.topics.has(body.topic)) {
      return send(req, res, 404, { ok: false, error: 'Topic not found.' });
    }
    const result = ctx.room.revealManagedTopic(body.topic);
    if (result.ok) return send(req, res, 200, result);
    send(req, res, result.status, { ok: false, error: result.error });
  };

  return [
    { method: 'GET', path: '/api/gateway-plugins/entries', run: list },
    { method: 'POST', path: '/api/gateway-plugins/entries/action', run: action },
    { method: 'GET', path: '/api/gateway-plugins/notifications', run: listNotifications },
    { method: 'POST', path: '/api/topics/managed-control', run: managedControl },
    { method: 'POST', path: '/api/topics/managed-visibility', run: managedVisibility },
  ];
}
