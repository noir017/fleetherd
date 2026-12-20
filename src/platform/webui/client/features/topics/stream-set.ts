import { PRE_RECENT, PRE_RECENT_MS } from './prefetch.js';
import { NEEDS_ORDER } from './tree.js';
import type { Topic } from './types.js';

/** server.ts `MAX_STREAM_TOPICS`: the daemon drops every topic past it from a stream, unsaid. */
export const MAX_STREAM_TOPICS = 16;

/**
 * How far behind the row a copy may be and still be followed by the stream. The room keeps 300
 * events (room.ts `MAX_BACKLOG`); a copy further back resumes as a full sync of the topic down the
 * stream, which is the prefetch's to fetch instead, off the stream and compressed.
 */
export const STREAM_BACKLOG_REACH = 250;

export interface StreamSetInput {
  /** The topics on screen, the main pane first: always followed, whatever else is dropped. */
  readonly open: readonly string[];
  readonly topics: readonly Topic[];
  /** Whether a topic no pane shows can be followed: the page holds a copy the stream can carry on. */
  readonly canFollow: (t: Topic) => boolean;
  readonly now: number;
  readonly max?: number;
}

export interface StreamSet {
  /** Open topics first, then running, then those that need a person, then the most recent. */
  readonly ids: string[];
  /** Topics that would have been followed had the page a copy of them, in the same order. */
  readonly waiting: string[];
}

function isNeeds(t: Topic): boolean {
  return Boolean(t.stage && NEEDS_ORDER[t.stage] !== undefined);
}

const byRecent = (a: Topic, b: Topic): number => (b.lastAt || 0) - (a.lastAt || 0);

/** The topics one event stream should carry, at most `max` (`MAX_STREAM_TOPICS`). */
export function planStreamTopics(input: StreamSetInput): StreamSet {
  const max = input.max ?? MAX_STREAM_TOPICS;
  const ids: string[] = [];
  const waiting: string[] = [];
  const seen = new Set<string>();
  for (const id of input.open) {
    if (!id || seen.has(id) || ids.length >= max) continue;
    seen.add(id);
    ids.push(id);
  }
  const rest = input.topics.filter((t) => !seen.has(t.id));
  const running = rest.filter((t) => t.running && !t.scheduled).sort(byRecent);
  const needs = rest
    .filter((t) => !t.running && isNeeds(t))
    .sort((a, b) => (NEEDS_ORDER[a.stage ?? ''] ?? 99) - (NEEDS_ORDER[b.stage ?? ''] ?? 99) || byRecent(a, b));
  const recent = rest
    .filter((t) => !t.running && !isNeeds(t) && !t.scheduled && (t.lastAt || 0) >= input.now - PRE_RECENT_MS)
    .sort(byRecent)
    .slice(0, PRE_RECENT);
  for (const t of [...running, ...needs, ...recent]) {
    if (seen.has(t.id)) continue;
    seen.add(t.id);
    if (input.canFollow(t)) {
      if (ids.length < max) ids.push(t.id);
    } else if (ids.length + waiting.length < max) {
      waiting.push(t.id);
    }
  }
  return { ids, waiting };
}

/** `<topic>.<run>.<seq>` → seq, or -1 for anything else. */
function seqOf(last: string | undefined, run: string): number {
  const p = (last ?? '').split('.');
  if (p.length !== 3 || p[1] !== run) return -1;
  const n = Number(p[2]);
  return Number.isInteger(n) && n >= 0 ? n : -1;
}

/** Whether a copy at `copyLast` is close enough behind the row's `rowLast` for the stream to fill. */
export function withinBacklog(copyLast: string, rowLast: string | undefined): boolean {
  const run = copyLast.split('.')[1] ?? '';
  const have = seqOf(copyLast, run);
  if (have < 0) return false;
  const want = seqOf(rowLast, run);
  // A row of another run, or none, says nothing either way; the copy's own run is checked by the caller.
  return want < 0 || want - have <= STREAM_BACKLOG_REACH;
}
