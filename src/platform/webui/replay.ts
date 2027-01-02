import type { WebEvent } from './protocol.js';

/**
 * Fold a replay down to one event per message, at the place the message first appeared.
 */
export function mergeReplay(entries: ReadonlyArray<{ seq: number; ev: WebEvent }>): Array<{ seq: number; ev: WebEvent }> {
  const out: Array<{ seq: number; ev: WebEvent }> = [];
  const seen = new Map<string, number>();
  for (const entry of entries) {
    if (entry.ev.t === 'msg') {
      const at = seen.get(entry.ev.msg.id);
      const first = at === undefined ? undefined : out[at];
      if (at !== undefined && first?.ev.t === 'msg') {
        out[at] = { ...first, ev: { ...first.ev, msg: entry.ev.msg } };
        continue;
      }
      seen.set(entry.ev.msg.id, out.length);
    }
    out.push(entry);
  }
  const newest = entries[entries.length - 1]?.seq;
  const tail = out[out.length - 1];
  if (tail && newest !== undefined && tail.seq !== newest) out[out.length - 1] = { ...tail, seq: newest };
  return out;
}
