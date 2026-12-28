/**
 * Gateway plugin status, logs, and settings routes (`daemon/plugins/panel.ts`).
 *
 * Security invariant 12: strictly four routes only (list, detail, logs, update settings).
 * Never add install, enable, disable, restart, or replace routes here, and mount before
 * `/api/plugins/` so external web UI plugins stay last in `GUARDED`.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { resolveLocale, type Locale } from '../../core/i18n/index.js';
import { tPlugins } from '../../core/i18n/plugins.js';
import type { GatewayPluginsPanel } from '../workbench.js';
import {
  GatewayPluginId,
  GatewayPluginSettingsUpdateRequestSchema,
  type parseBody,
} from './protocol.js';

export const MAX_GATEWAY_PLUGIN_SETTINGS_BODY_BYTES = 64 * 1024;
const MAX_LOG_LIMIT = 1000;

interface Rq {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
}

interface RouteCtx {
  readonly room: {
    gatewayPlugins(): GatewayPluginsPanel | null;
    currentLocale(): Locale;
    gatewayPluginsChanged(): void;
  };
}

export interface GatewayPluginRouteTools {
  send(req: IncomingMessage, res: ServerResponse, status: number, payload: unknown): void;
  readBody<T>(
    req: IncomingMessage,
    res: ServerResponse,
    schema: Parameters<typeof parseBody<T>>[0],
    logRefusals?: boolean,
    maxBytes?: number
  ): Promise<T | undefined>;
}

export interface GatewayPluginRoute {
  method: string;
  path: string;
  run: (rq: Rq, ctx: RouteCtx) => Promise<void> | void;
}

function requestLocale(req: IncomingMessage, fallback: Locale): Locale {
  const raw = req.headers['x-fleetherd-locale'];
  const header = Array.isArray(raw) ? raw[0] : raw;
  return resolveLocale(header, fallback);
}

function parseLogLimit(raw: string | null): { ok: true; value?: number } | { ok: false } {
  if (raw === null || raw === '') return { ok: true };
  if (!/^\d{1,6}$/.test(raw)) return { ok: false };
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1 || n > MAX_LOG_LIMIT) return { ok: false };
  return { ok: true, value: n };
}

export function gatewayPluginRoutes(tools: GatewayPluginRouteTools): GatewayPluginRoute[] {
  const { send, readBody } = tools;

  const list: GatewayPluginRoute['run'] = ({ req, res }, ctx) => {
    const panel = ctx.room.gatewayPlugins();
    send(req, res, 200, { ok: true, plugins: panel ? panel.list() : [] });
  };

  const detail: GatewayPluginRoute['run'] = ({ req, res, url }, ctx) => {
    const locale = requestLocale(req, ctx.room.currentLocale());
    const id = GatewayPluginId.safeParse(url.searchParams.get('id') ?? '');
    if (!id.success) {
      return send(req, res, 400, { ok: false, error: tPlugins(locale, 'invalidId') });
    }
    const panel = ctx.room.gatewayPlugins();
    const found = panel?.detail(id.data);
    if (!found) {
      return send(req, res, 404, { ok: false, error: tPlugins(locale, 'notFound') });
    }
    send(req, res, 200, { ok: true, ...found });
  };

  const logs: GatewayPluginRoute['run'] = ({ req, res, url }, ctx) => {
    const locale = requestLocale(req, ctx.room.currentLocale());
    const id = GatewayPluginId.safeParse(url.searchParams.get('id') ?? '');
    if (!id.success) {
      return send(req, res, 400, { ok: false, error: tPlugins(locale, 'invalidId') });
    }
    const parsedLimit = parseLogLimit(url.searchParams.get('limit'));
    if (!parsedLimit.ok) {
      return send(req, res, 400, { ok: false, error: tPlugins(locale, 'invalidLimit') });
    }
    const panel = ctx.room.gatewayPlugins();
    const result = panel?.logs(id.data, parsedLimit.value);
    if (!result) {
      return send(req, res, 404, { ok: false, error: tPlugins(locale, 'notFound') });
    }
    send(req, res, 200, { ok: true, ...result });
  };

  const updateSettings: GatewayPluginRoute['run'] = async ({ req, res }, ctx) => {
    const locale = requestLocale(req, ctx.room.currentLocale());
    const body = await readBody(
      req,
      res,
      GatewayPluginSettingsUpdateRequestSchema,
      false,
      MAX_GATEWAY_PLUGIN_SETTINGS_BODY_BYTES
    );
    if (!body) return;
    const panel = ctx.room.gatewayPlugins();
    if (!panel) {
      return send(req, res, 404, { ok: false, code: 'unknown_plugin', error: tPlugins(locale, 'notFound') });
    }
    const result = await panel.updateSettings(body.id, {
      revision: body.revision,
      ...(body.set !== undefined ? { set: body.set } : {}),
      ...(body.unset !== undefined ? { unset: body.unset } : {}),
      locale,
    });
    if (result.ok) {
      ctx.room.gatewayPluginsChanged();
      return send(req, res, 200, result);
    }
    send(req, res, result.status, result);
  };

  return [
    { method: 'GET', path: '/api/gateway-plugins', run: list },
    { method: 'GET', path: '/api/gateway-plugins/detail', run: detail },
    { method: 'GET', path: '/api/gateway-plugins/logs', run: logs },
    { method: 'POST', path: '/api/gateway-plugins/settings', run: updateSettings },
  ];
}
