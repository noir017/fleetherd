/**
 * The iteration page's routes (daemon/iterate-panel.ts is what they call). Everything here is a
 * person's: Start on this page is the yes for the agents chosen on it, and no reverse command
 * reaches one of these (security invariant 6; what an agent does for them has a way of its own, daemon/iterate-asked.ts).
 *
 * An evidence file was written by an agent, so it is served as itself only when it is on a closed
 * list: file-kinds.ts's pictures and recordings. Anything else is a download,
 * or source to be read through `reading.ts` (`view=1`).
 */
import { createReadStream } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { stat } from 'node:fs/promises';
import type { z } from 'zod';
import type { IteratePanel, IteratePanelError, IteratePanelOp } from '../workbench.js';
import { inlineImageType, inlineVideoType, readableKind } from './file-kinds.js';
import {
  IterateEditRequestSchema,
  IterateId,
  IterateNewRequestSchema,
  IterateOpRequestSchema,
  IteratePageRequestSchema,
  type parseBody,
} from './protocol.js';
import { MAX_READ_BYTES, renderReading } from './reading.js';

interface Rq {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
}

interface RouteCtx {
  readonly room: { iterates(): IteratePanel | null };
}

/** What server.ts lends: these routes answer and read a body exactly as every other route does. */
export interface IterateRouteTools {
  send(req: IncomingMessage, res: ServerResponse, status: number, payload: unknown): void;
  readBody<T>(req: IncomingMessage, res: ServerResponse, schema: Parameters<typeof parseBody<T>>[0]): Promise<T | undefined>;
  disposition(name: string, inline?: boolean): string;
  readHead(file: string, limit: number): Promise<{ bytes: Buffer; size: number } | undefined>;
}

export interface IterateRoute {
  method: string;
  path: string;
  run: (rq: Rq, ctx: RouteCtx) => Promise<void> | void;
}

const EVIDENCE_FILE = /^\d{1,9}\/\d{1,9}\/(?!\.+$)[\w.-]{1,255}$/;
/** A record's key: a job's number, or `r<round>`. */
const RECORD_KEY = /^r?\d{1,9}$/;
const ENTRY_NO = /^\d{1,9}$/;
const SUBAGENT_CURSOR = /^\d{1,16}:[a-zA-Z0-9_-]{1,64}$/;
const MAX_QUERY_CHARS = 200;

/** `bytes=a-b`, `a-` or `-n` of a file `size` bytes long; null when nothing of it can be had. */
export function parseRange(header: string | undefined, size: number): { start: number; end: number } | null | undefined {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header ?? '');
  // Several ranges, or another unit: the whole file is a correct answer to either.
  if (!m || (!m[1] && !m[2])) return undefined;
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  return start > end || start >= size ? null : { start, end };
}

export function iterateRoutes(tools: IterateRouteTools): IterateRoute[] {
  const { send, readBody } = tools;
  const missing = ({ req, res }: Rq): void => send(req, res, 404, { error: 'no such iteration' });
  const refuse = ({ req, res }: Rq, r: IteratePanelError): void => send(req, res, r.conflict ? 409 : 400, r);

  /** A route that needs the panel, and one that names an iteration in its query. */
  const on =
    (run: (rq: Rq, panel: IteratePanel) => Promise<void> | void): IterateRoute['run'] =>
    (rq, ctx) => {
      const panel = ctx.room.iterates();
      return panel ? run(rq, panel) : missing(rq);
    };
  const one = (run: (rq: Rq, panel: IteratePanel, id: string) => Promise<void> | void): IterateRoute['run'] =>
    on((rq, panel) => {
      const id = IterateId.safeParse(rq.url.searchParams.get('id') ?? '');
      return id.success ? run(rq, panel, id.data) : send(rq.req, rq.res, 400, { error: 'not an iteration id' });
    });
  const write = <T>(
    schema: Parameters<typeof parseBody<T>>[0],
    run: (panel: IteratePanel, body: T) => Promise<{ ok: true } | IteratePanelError>
  ): IterateRoute['run'] =>
    on(async (rq, panel) => {
      const body = await readBody(rq.req, rq.res, schema);
      if (!body) return;
      const result = await run(panel, body);
      if (result.ok) send(rq.req, rq.res, 200, result);
      else refuse(rq, result);
    });

  const list: IterateRoute['run'] = ({ req, res }, ctx) => {
    const panel = ctx.room.iterates();
    send(req, res, 200, panel ? { enabled: true, ...panel.list() } : { enabled: false, rows: [], problems: [] });
  };

  return [
    { method: 'GET', path: '/api/iterate', run: list },
    { method: 'GET', path: '/api/iterate/form', run: on(({ req, res }, panel) => send(req, res, 200, { ok: true, form: panel.form() })) },
    {
      method: 'GET',
      path: '/api/iterate/one',
      run: one(async (rq, panel, id) => {
        const detail = await panel.detail(id);
        if (detail) send(rq.req, rq.res, 200, { ok: true, detail });
        else missing(rq);
      }),
    },
    {
      method: 'GET',
      path: '/api/iterate/records',
      run: one(({ req, res, url }, panel, id) => {
        const before = url.searchParams.get('before') ?? undefined;
        if (before !== undefined && !RECORD_KEY.test(before)) return send(req, res, 400, { error: 'not a record' });
        const q = url.searchParams.get('q')?.trim() || undefined;
        if (q && q.length > MAX_QUERY_CHARS) return send(req, res, 400, { error: 'too much to search for' });
        send(req, res, 200, { ok: true, ...panel.records(id, before, q) });
      }),
    },
    {
      method: 'GET',
      path: '/api/iterate/subagents',
      run: one((rq, panel, id) => {
        const { req, res, url } = rq;
        const before = url.searchParams.get('before') ?? undefined;
        if (before !== undefined && !SUBAGENT_CURSOR.test(before)) return send(req, res, 400, { error: 'not a cursor' });
        const rawLimit = url.searchParams.get('limit');
        let limit: number | undefined;
        if (rawLimit !== null) {
          if (!/^\d{1,3}$/.test(rawLimit)) return send(req, res, 400, { error: 'not a limit' });
          limit = Number(rawLimit);
          if (limit < 1 || limit > 100) return send(req, res, 400, { error: 'limit out of range' });
        }
        const page = panel.subagents(id, { ...(before ? { before } : {}), ...(limit !== undefined ? { limit } : {}) });
        if (page) send(req, res, 200, { ok: true, ...page });
        else missing(rq);
      }),
    },
    {
      method: 'GET',
      path: '/api/iterate/entry',
      run: one(({ req, res, url }, panel, id) => {
        const n = url.searchParams.get('n') ?? '';
        if (!ENTRY_NO.test(n)) return send(req, res, 400, { error: 'not a job' });
        const entry = panel.entry(id, Number(n));
        send(req, res, entry ? 200 : 404, entry ? { ok: true, entry } : { error: 'no such job' });
      }),
    },
    {
      method: 'GET',
      path: '/api/iterate/record',
      run: one(({ req, res, url }, panel, id) => {
        const key = url.searchParams.get('key') ?? '';
        if (!RECORD_KEY.test(key)) return send(req, res, 400, { error: 'not a record' });
        const record = panel.record(id, key);
        send(req, res, record ? 200 : 404, record ? { ok: true, record } : { error: 'no such record' });
      }),
    },
    { method: 'GET', path: '/api/iterate/evidence', run: one((rq, panel, id) => evidence(rq, panel, id, tools)) },
    { method: 'POST', path: '/api/iterate/new', run: write(IterateNewRequestSchema, (panel, body) => panel.create(body)) },
    { method: 'POST', path: '/api/iterate/edit', run: write(IterateEditRequestSchema, (panel, { id, ...change }) => panel.edit(id, change)) },
    { method: 'POST', path: '/api/iterate/page', run: write(IteratePageRequestSchema, (panel, b) => panel.writePage(b.id, b.text, b.expect)) },
    { method: 'POST', path: '/api/iterate/op', run: write(IterateOpRequestSchema, (panel, body) => panel.op(body.id, opOf(body))) },
  ];
}

/** What is asked of the panel, which has the routine's own id where the request has the iteration's. */
function opOf({ id: _iteration, ...op }: z.infer<typeof IterateOpRequestSchema>): IteratePanelOp {
  if (op.op !== 'routine' && op.op !== 'routineDrop') return op;
  const { routine, ...rest } = op;
  return { ...rest, ...(routine !== undefined ? { id: routine } : {}) } as IteratePanelOp;
}

async function evidence({ req, res, url }: Rq, panel: IteratePanel, id: string, tools: IterateRouteTools): Promise<void> {
  const name = url.searchParams.get('file') ?? '';
  const found = EVIDENCE_FILE.test(name) ? await panel.evidence(id, name) : undefined;
  if (!found) return tools.send(req, res, 404, { error: 'no such file' });
  if (url.searchParams.get('view') === '1') return read(req, res, found, tools);
  const size = await stat(found.path).then((s) => s.size, () => undefined);
  if (size === undefined) return tools.send(req, res, 404, { error: 'that file is no longer on disk' });
  const type = inlineImageType(found.name) ?? inlineVideoType(found.name);
  const headers = {
    'Content-Type': type ?? 'application/octet-stream',
    'Content-Disposition': tools.disposition(found.name, type !== undefined),
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cache-Control': 'private, max-age=3600',
    // Safari plays no video from a server that does not answer a range.
    'Accept-Ranges': 'bytes',
  };
  const range = parseRange(req.headers.range, size);
  if (range === null) {
    res.writeHead(416, { ...headers, 'Content-Range': `bytes */${size}`, 'Content-Length': 0 });
    res.end();
    return;
  }
  if (range) {
    res.writeHead(206, {
      ...headers,
      'Content-Range': `bytes ${range.start}-${range.end}/${size}`,
      'Content-Length': range.end - range.start + 1,
    });
  } else {
    res.writeHead(200, { ...headers, 'Content-Length': size });
  }
  const body = createReadStream(found.path, range);
  // The headers are out: a file that went meanwhile can only end the connection. A player drops its
  // connection at every seek, and the stream would otherwise keep the file open.
  body.on('error', () => res.destroy());
  res.on('close', () => body.destroy());
  body.pipe(res);
}

async function read(
  req: IncomingMessage,
  res: ServerResponse,
  found: { path: string; name: string },
  tools: IterateRouteTools
): Promise<void> {
  const kind = readableKind(found.name);
  if (!kind) return tools.send(req, res, 415, { error: 'that kind of file is not shown here' });
  const head = await tools.readHead(found.path, MAX_READ_BYTES);
  if (!head) return tools.send(req, res, 404, { error: 'that file is no longer on disk' });
  const reading = renderReading(kind, head.bytes, head.size);
  if (!reading) return tools.send(req, res, 415, { error: 'that file is not text' });
  tools.send(req, res, 200, { name: found.name, size: head.size, ...reading });
}
