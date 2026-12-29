import type { IncomingMessage, ServerResponse } from 'node:http';
import type { GatewayPluginViewsPanel } from '../workbench.js';
import {
  GATEWAY_PLUGIN_VIEW_INSTANCE_RE,
  GatewayPluginViewCallRequestSchema,
  GatewayPluginViewInstanceRequestSchema,
  GatewayPluginViewOpenRequestSchema,
  type parseBody,
} from './protocol.js';

export const MAX_VIEW_OPEN_BODY_BYTES = 64 * 1024;
export const MAX_VIEW_INSTANCE_BODY_BYTES = 4 * 1024;
export const MAX_VIEW_CALL_BODY_BYTES = 1 << 20;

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

  const call: GatewayPluginViewRoute['run'] = async ({ req, res, sessionKey }, ctx) => {
    const body = await readBody(
      req,
      res,
      GatewayPluginViewCallRequestSchema,
      false,
      MAX_VIEW_CALL_BODY_BYTES
    );
    if (!body) return;
    if (!sessionKey) {
      return send(req, res, 401, { ok: false, error: 'not signed in' });
    }
    const panel = ctx.room.gatewayPluginViews();
    if (!panel) {
      return send(req, res, 404, { ok: false, code: 'not_found', error: 'View instance not found.' });
    }
    const ac = new AbortController();
    const onClose = (): void => {
      if (!ac.signal.aborted) ac.abort();
    };
    req.on('close', onClose);
    res.on('close', onClose);
    try {
      const result = await panel.call({
        instance: body.instance,
        sessionKey,
        method: body.method,
        ...(body.params !== undefined ? { params: body.params } : {}),
        ...(body.timeoutMs !== undefined ? { timeoutMs: body.timeoutMs } : {}),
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

  return [
    { method: 'POST', path: '/api/gateway-plugins/views/open', run: open },
    { method: 'POST', path: '/api/gateway-plugins/views/close', run: close },
    { method: 'POST', path: '/api/gateway-plugins/views/heartbeat', run: heartbeat },
    { method: 'POST', path: '/api/gateway-plugins/views/call', run: call },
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

const INITIAL_THEME_PALETTE: Readonly<Record<'dark' | 'light', { readonly bg: string; readonly fg: string }>> = {
  dark: { bg: '#1f1f1f', fg: '#cccccc' },
  light: { bg: '#ffffff', fg: '#3b3b3b' },
};

export function applyInitialViewTheme(html: string, theme: string | undefined): string {
  if (theme !== 'dark' && theme !== 'light') return html;
  const palette = INITIAL_THEME_PALETTE[theme];
  const style = `<style>html,body{color-scheme:${theme};background:${palette.bg};color:${palette.fg}}</style>`;
  let out = html.replace('<html>', `<html data-theme="${theme}">`);
  const viewportTag = '<meta name="viewport" content="width=device-width, initial-scale=1">';
  if (out.includes(viewportTag)) {
    out = out.replace(viewportTag, `${viewportTag}\n${style}`);
  } else if (out.includes('<head>')) {
    out = out.replace('<head>', `<head>\n${style}`);
  }
  return out;
}

export function servePluginViewDocument(
  res: ServerResponse,
  panel: GatewayPluginViewsPanel | null,
  instance: string,
  sessionKey: string | undefined,
  initialTheme?: string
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
  res.end(applyInitialViewTheme(doc.html, initialTheme));
}
