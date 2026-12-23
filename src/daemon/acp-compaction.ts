import type { SessionUpdate, Stream } from '@agentclientprotocol/sdk';
import type { ContextCompaction } from '../types.js';

type Message = Stream['readable'] extends ReadableStream<infer M> ? M : never;

/** Where the relay leaves the compaction it read on the update it passes on; read by `readCompactionStamp`. */
const STAMP_KEY = 'fleetherd/compaction';

/**
 * ACP v1's session compaction (stable since 2026-10-09), in a shape SDK 0.29.0 accepts: its
 * `zSessionNotification` union has neither update, so passed on as sent they never reach the reader.
 * The update's own `_meta` stays beside the stamp, for what a harness adds of its own.
 */
export function compactionInbound(msg: Message): Message | undefined {
  if (!('method' in msg) || msg.method !== 'session/update' || !isRecord(msg.params)) return msg;
  const update = isRecord(msg.params.update) ? msg.params.update : undefined;
  if (update?.sessionUpdate === 'compaction_summary_chunk') {
    // The summary is not shown; an empty update still says the agent is alive (the silence watchdog).
    return { ...msg, params: { ...msg.params, update: { sessionUpdate: 'session_info_update' } } };
  }
  if (update?.sessionUpdate !== 'compaction_update') return msg;
  const event = readCompaction(update.compactionId, update.status, update.error);
  if (!event) {
    console.debug('[acp] dropping a compaction_update the gateway cannot read');
    return undefined;
  }
  const meta = { ...(isRecord(update._meta) ? update._meta : {}), [STAMP_KEY]: event };
  return { ...msg, params: { ...msg.params, update: { sessionUpdate: 'session_info_update', _meta: meta } } };
}

/** The stream an ACP connection reads, with compaction updates in a shape the SDK accepts. */
export function relayCompactions(stream: Stream): Stream {
  const readable = stream.readable.pipeThrough(
    new TransformStream<Message, Message>({
      transform(msg, out) {
        const passed = compactionInbound(msg);
        if (passed !== undefined) out.enqueue(passed);
      },
    })
  );
  return { writable: stream.writable, readable };
}

/** The compaction the relay stamped on an update, if it is one. */
export function readCompactionStamp(update: SessionUpdate): ContextCompaction | undefined {
  if (update.sessionUpdate !== 'session_info_update') return undefined;
  const s = isRecord(update._meta) ? update._meta[STAMP_KEY] : undefined;
  return isRecord(s) ? readCompaction(s.id, s.status, s.error) : undefined;
}

function readCompaction(id: unknown, status: unknown, error: unknown): ContextCompaction | undefined {
  if (typeof id !== 'string' || id === '') return undefined;
  if (status !== 'in_progress' && status !== 'completed' && status !== 'failed' && status !== 'cancelled') return undefined;
  return { id, status, ...(typeof error === 'string' && error.trim() ? { error: error.trim() } : {}) };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}
