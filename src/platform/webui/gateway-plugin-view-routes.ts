import type { IncomingMessage, ServerResponse } from 'node:http';
import type { GatewayPluginViewsPanel } from '../workbench.js';
import {
  GATEWAY_PLUGIN_VIEW_INSTANCE_RE,
  GatewayPluginViewInstanceRequestSchema,
  GatewayPluginViewOpenRequestSchema,
  type parseBody,
} from './protocol.js';

export const MAX_VIEW_OPEN_BODY_BYTES = 64 * 1024;
export const MAX_VIEW_INSTANCE_BODY_BYTES = 4 * 1024;

interface ViewRq {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  sessionKey?: string;
}

interface ViewRouteCtx {
  readonly room: {
    gatewayPluginViews(): GatewayPluginViewsPanel | null;
    readonly topics: { has(id: string): boolean };
  };
}

export interface GatewayPluginViewRouteTools {
  send(req: IncomingMessage, res: ServerResponse, status: number, payload: unknown): void;
  readBody<T>(
    req: IncomingMessage,
    res: ServerResponse,
    schema: Parameters<typeof parseBody<T>>[0],
    logRefusals?: boolean,
    maxBytes?: number
  ): Promise<T | undefined>;
}

export interface GatewayPluginViewRoute {
  method: string;
  path: string;
  run: (rq: ViewRq, ctx: ViewRouteCtx) => Promise<void> | void;
}

export function gatewayPluginViewRoutes(tools: GatewayPluginViewRouteTools): GatewayPluginViewRoute[] {
  const { send, readBody } = tools;

  const open: GatewayPluginViewRoute['run'] = async ({ req, res, sessionKey }, ctx) => {
    const body = await readBody(
      req,
      res,
      GatewayPluginViewOpenRequestSchema,
      false,
      MAX_VIEW_OPEN_BODY_BYTES
    );
    if (!body) return;
    if (!sessionKey) {
      return send(req, res, 401, { ok: false, error: 'not signed in' });
    }
    if (body.topic !== undefined && !ctx.room.topics.has(body.topic)) {
      return send(req, res, 404, { ok: false, code: 'unknown_topic', error: 'Topic not found.' });
    }
    const panel = ctx.room.gatewayPluginViews();
    if (!panel) {
      return send(req, res, 404, { ok: false, code: 'unknown_plugin', error: 'Plugin not found.' });
    }
    const result = await panel.open({
      plugin: body.plugin,
      view: body.view,
      sessionKey,
      ...(body.params !== undefined ? { params: body.params } : {}),
      ...(body.topic !== undefined ? { topic: body.topic } : {}),
    });
    if (result.ok) return send(req, res, 200, result);
    send(req, res, result.status, result);
  };

  const close: GatewayPluginViewRoute['run'] = async ({ req, res, sessionKey }, ctx) => {
    const body = await readBody(
      req,
      res,
      GatewayPluginViewInstanceRequestSchema,
      false,
      MAX_VIEW_INSTANCE_BODY_BYTES
    );
    if (!body) return;
    if (!sessionKey) {
      return send(req, res, 401, { ok: false, error: 'not signed in' });
    }
    const panel = ctx.room.gatewayPluginViews();
    const closed = panel?.close(body.instance, sessionKey, 'closed') ?? false;
    if (!closed) {
      return send(req, res, 404, { ok: false, error: 'View instance not found.' });
    }
    send(req, res, 200, { ok: true });
  };

  const heartbeat: GatewayPluginViewRoute['run'] = async ({ req, res, sessionKey }, ctx) => {
    const body = await readBody(
      req,
      res,
      GatewayPluginViewInstanceRequestSchema,
      false,
      MAX_VIEW_INSTANCE_BODY_BYTES
    );
    if (!body) return;
    if (!sessionKey) {
      return send(req, res, 401, { ok: false, error: 'not signed in' });
    }
    const panel = ctx.room.gatewayPluginViews();
    const alive = panel?.heartbeat(body.instance, sessionKey) ?? false;
    if (!alive) {
      return send(req, res, 404, { ok: false, error: 'View instance not found.' });
    }
    send(req, res, 200, { ok: true });
  };

  return [
    { method: 'POST', path: '/api/gateway-plugins/views/open', run: open },
    { method: 'POST', path: '/api/gateway-plugins/views/close', run: close },
    { method: 'POST', path: '/api/gateway-plugins/views/heartbeat', run: heartbeat },
  ];
}

function sendViewNotFound(res: ServerResponse): void {
  res.writeHead(404, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end('not found');
}

export function servePluginViewDocument(
  res: ServerResponse,
  panel: GatewayPluginViewsPanel | null,
  instance: string,
  sessionKey: string | undefined
): void {
  if (!sessionKey || !panel || !GATEWAY_PLUGIN_VIEW_INSTANCE_RE.test(instance)) {
    return sendViewNotFound(res);
  }
  const doc = panel.render(instance, sessionKey);
  if (!doc) {
    return sendViewNotFound(res);
  }
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': doc.csp,
  });
  res.end(doc.html);
}
