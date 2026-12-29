import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import type {
  GatewayPluginViewsPanel,
  GatewayPluginViewStreamAttachment,
} from '../workbench.js';
import {
  GATEWAY_PLUGIN_VIEW_INSTANCE_RE,
  GATEWAY_PLUGIN_VIEW_STREAM_ID_RE,
  GatewayPluginViewCallRequestSchema,
  GatewayPluginViewInstanceRequestSchema,
  GatewayPluginViewOpenRequestSchema,
  GatewayPluginViewStreamOpenRequestSchema,
  type parseBody,
} from './protocol.js';
import {
  encodeWsCloseFrame,
  encodeWsFrame,
  WS_KEY_RE,
  WS_OP_BINARY,
  WS_OP_CLOSE,
  WS_OP_PING,
  WS_OP_PONG,
  WsFrameDecoder,
  WsProtocolError,
  writeWebSocketUpgradeResponse,
} from './ws-frame.js';

export const MAX_VIEW_OPEN_BODY_BYTES = 64 * 1024;
export const MAX_VIEW_INSTANCE_BODY_BYTES = 4 * 1024;
export const MAX_VIEW_CALL_BODY_BYTES = 1 << 20;
export const MAX_VIEW_STREAM_OPEN_BODY_BYTES = 16 * 1024;
export const PLUGIN_VIEW_STREAM_PATH_PREFIX = '/api/gateway-plugins/views/stream/';
const MAX_WS_OUTBOUND_BUFFER_BYTES = 4 * 1024 * 1024;
const MAX_DROP_OLDEST_QUEUE = 2;

interface ViewRq {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  rest?: string;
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
  prefix?: boolean;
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
    ...gatewayPluginViewStreamRoutes(tools),
  ];
}

function gatewayPluginViewStreamRoutes(tools: GatewayPluginViewRouteTools): GatewayPluginViewRoute[] {
  const { send, readBody } = tools;
  const openStream: GatewayPluginViewRoute['run'] = async ({ req, res, sessionKey }, ctx) => {
    const body = await readBody(
      req,
      res,
      GatewayPluginViewStreamOpenRequestSchema,
      false,
      MAX_VIEW_STREAM_OPEN_BODY_BYTES
    );
    if (!body) return;
    if (!sessionKey) {
      return send(req, res, 401, { ok: false, error: 'not signed in' });
    }
    const panel = ctx.room.gatewayPluginViews();
    if (!panel?.openStream) {
      return send(req, res, 404, { ok: false, code: 'not_found', error: 'View instance not found.' });
    }
    const ac = new AbortController();
    const onClose = (): void => {
      if (!ac.signal.aborted) ac.abort();
    };
    req.on('close', onClose);
    res.on('close', onClose);
    try {
      const result = await panel.openStream({
        instance: body.instance,
        sessionKey,
        purpose: body.purpose,
        ...(body.mode !== undefined ? { mode: body.mode } : {}),
        ...(body.params !== undefined ? { params: body.params } : {}),
        ...(body.maxBytes !== undefined ? { maxBytes: body.maxBytes } : {}),
        ...(body.dropPolicy !== undefined ? { dropPolicy: body.dropPolicy } : {}),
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

  const downloadStream: GatewayPluginViewRoute['run'] = async ({ req, res, rest, sessionKey }, ctx) => {
    const streamId = rest ?? '';
    if (!sessionKey || !GATEWAY_PLUGIN_VIEW_STREAM_ID_RE.test(streamId)) {
      return sendViewNotFound(res);
    }
    const panel = ctx.room.gatewayPluginViews();
    const attachment = panel?.attachStream?.(streamId, sessionKey, 'download');
    if (!attachment) {
      return sendViewNotFound(res);
    }
    await streamAttachmentToHttpDownload(req, res, attachment);
  };

  return [
    { method: 'POST', path: '/api/gateway-plugins/views/stream', run: openStream },
    { method: 'GET', path: PLUGIN_VIEW_STREAM_PATH_PREFIX, prefix: true, run: downloadStream },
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

function buildAttachmentDisposition(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\;]/g, '_') || 'download';
  const utf8 = encodeURIComponent(filename);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${utf8}`;
}

async function streamAttachmentToHttpDownload(
  req: IncomingMessage,
  res: ServerResponse,
  attachment: GatewayPluginViewStreamAttachment
): Promise<void> {
  const onAbort = (): void => {
    if (!attachment.closed) attachment.close('client_disconnected', true);
  };
  req.on('close', onAbort);
  res.on('close', onAbort);

  try {
    await attachment.waitReady();
  } catch {
    req.off('close', onAbort);
    res.off('close', onAbort);
    if (!res.headersSent && !res.destroyed) {
      res.writeHead(502, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end('stream unavailable');
    }
    return;
  }
  if (res.destroyed || attachment.closed) {
    req.off('close', onAbort);
    res.off('close', onAbort);
    return;
  }

  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': buildAttachmentDisposition(attachment.filename),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });

  let finishedCleanly = false;
  attachment.onFrame((frame) => {
    if (res.destroyed || res.writableEnded) return;
    if (!res.write(frame)) {
      attachment.pausePlugin();
      res.once('drain', () => attachment.resumePlugin());
    }
  });
  attachment.onEnd(() => {
    finishedCleanly = true;
    req.off('close', onAbort);
    res.off('close', onAbort);
    if (!res.destroyed && !res.writableEnded) {
      res.end();
    }
  });
  attachment.onClose((_reason, isError) => {
    req.off('close', onAbort);
    res.off('close', onAbort);
    if (finishedCleanly) return;
    if (isError && !res.destroyed) {
      // Destroy the underlying response so the browser detects an incomplete download and can retry.
      res.destroy();
    } else if (!res.destroyed && !res.writableEnded) {
      res.end();
    }
  });
}

function refuseUpgrade(socket: Socket, status: number, reason: string): void {
  if (!socket.destroyed) {
    socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.destroy();
  }
}

export function handlePluginViewStreamUpgrade(
  req: IncomingMessage,
  socket: Socket,
  head: Buffer,
  streamId: string,
  sessionKey: string,
  panel: GatewayPluginViewsPanel | null
): void {
  const wsKey = typeof req.headers['sec-websocket-key'] === 'string' ? req.headers['sec-websocket-key'].trim() : '';
  if (!WS_KEY_RE.test(wsKey)) {
    return refuseUpgrade(socket, 400, 'Bad Request');
  }
  if (!GATEWAY_PLUGIN_VIEW_STREAM_ID_RE.test(streamId) || !panel?.attachStream) {
    return refuseUpgrade(socket, 404, 'Not Found');
  }
  const attachment = panel.attachStream(streamId, sessionKey, 'duplex');
  if (!attachment) {
    return refuseUpgrade(socket, 404, 'Not Found');
  }

  writeWebSocketUpgradeResponse(socket, wsKey);
  bridgeWebSocketToAttachment(socket, head, attachment);
}

function bridgeWebSocketToAttachment(
  socket: Socket,
  head: Buffer,
  attachment: GatewayPluginViewStreamAttachment
): void {
  const decoder = new WsFrameDecoder(attachment.maxFrameBytes, true);
  const dropQueue: Buffer[] = [];
  let waitingDrain = false;
  let closed = false;

  const teardown = (reason: string, wsCode: number, isError: boolean): void => {
    if (closed) return;
    closed = true;
    dropQueue.length = 0;
    if (!attachment.closed) attachment.close(reason, isError);
    if (!socket.destroyed) {
      try {
        socket.end(encodeWsCloseFrame(wsCode, reason));
      } catch {
        socket.destroy();
      }
    }
  };

  const flushDropQueue = (): void => {
    waitingDrain = false;
    while (!closed && !socket.destroyed && dropQueue.length > 0) {
      const next = dropQueue.shift()!;
      if (!socket.write(encodeWsFrame(WS_OP_BINARY, next))) {
        waitingDrain = true;
        socket.once('drain', flushDropQueue);
        return;
      }
    }
  };

  attachment.onFrame((frame) => {
    if (closed || socket.destroyed) return;
    if (attachment.dropPolicy === 'drop-oldest') {
      if (waitingDrain || socket.writableLength > MAX_WS_OUTBOUND_BUFFER_BYTES / 2) {
        if (dropQueue.length >= MAX_DROP_OLDEST_QUEUE) {
          dropQueue.shift();
          attachment.recordDroppedFrame();
        }
        dropQueue.push(frame);
        if (!waitingDrain) {
          waitingDrain = true;
          socket.once('drain', flushDropQueue);
        }
        return;
      }
      if (!socket.write(encodeWsFrame(WS_OP_BINARY, frame))) {
        waitingDrain = true;
        socket.once('drain', flushDropQueue);
      }
      return;
    }
    if (socket.writableLength + frame.length > MAX_WS_OUTBOUND_BUFFER_BYTES) {
      teardown('slow_consumer', 1008, true);
      return;
    }
    if (!socket.write(encodeWsFrame(WS_OP_BINARY, frame))) {
      attachment.pausePlugin();
      socket.once('drain', () => attachment.resumePlugin());
    }
  });

  attachment.onEnd(() => teardown('eof', 1000, false));
  attachment.onClose((reason, isError) => teardown(reason, isError ? 1011 : 1000, Boolean(isError)));

  const handleClientChunk = (chunk: Buffer): void => {
    if (closed) return;
    let msgs;
    try {
      msgs = decoder.push(chunk);
    } catch (err) {
      const code = err instanceof WsProtocolError ? err.closeCode : 1002;
      teardown('ws_protocol_error', code, true);
      return;
    }
    for (const msg of msgs) {
      if (closed) return;
      if (msg.opcode === WS_OP_BINARY) {
        if (!attachment.sendFrame(msg.payload)) {
          socket.pause();
          setTimeout(() => {
            if (!closed && !socket.destroyed) socket.resume();
          }, 10).unref?.();
        }
      } else if (msg.opcode === WS_OP_PING) {
        if (!socket.destroyed) socket.write(encodeWsFrame(WS_OP_PONG, msg.payload));
      } else if (msg.opcode === WS_OP_CLOSE) {
        teardown('client_closed', 1000, false);
      } else if (msg.opcode !== WS_OP_PONG) {
        teardown('unsupported_opcode', 1003, true);
      }
    }
  };

  socket.on('data', handleClientChunk);
  socket.on('close', () => teardown('client_socket_closed', 1000, false));
  socket.on('error', () => teardown('client_socket_error', 1011, true));
  if (head.length > 0) {
    handleClientChunk(head);
  }
}
