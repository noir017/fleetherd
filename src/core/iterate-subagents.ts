import type { Desk, IterateRecord, Iteration, Outcome } from './iterate.js';

export type SubagentRole = Exclude<Desk, 'main'>;

export interface IterateSubagentCounts {
  total: number;
  running: number;
  finished: number;
}

export interface IterateSubagentItem {
  id: string;
  role: SubagentRole;
  job?: number;
  round?: number;
  title: string;
  outcome?: Outcome;
  finishedAt: number;
}

export interface IterateSubagentPage {
  items: IterateSubagentItem[];
  total: number;
  hasMore: boolean;
  nextCursor?: string;
}

export interface SubagentLiveState {
  isRunning?: (topicId: string) => boolean;
}

interface SubagentEntry {
  id: string;
  role: SubagentRole;
  job?: number;
  round?: number;
  title: string;
  outcome?: Outcome;
  finishedAt: number;
  active: boolean;
  running: boolean;
  /** Prefer dedicated round records over job records for shared picking topics. */
  fromRound?: boolean;
}

const ROLE_ORDER: Record<SubagentRole, number> = { reviewer: 3, worker: 2, pick: 1 };
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

function isStateRunning(it: Iteration, id: string): boolean {
  if (it.status !== 'running') return false;
  if (it.pick?.topic?.thread === id && it.pick.turn?.sent !== false) return true;
  for (const line of it.lines) {
    if (line.turn?.sent === false) continue;
    const entry = it.entries.find((e) => e.n === line.n);
    if (!entry?.topics) continue;
    if (line.phase === 'work' && entry.topics.worker?.thread === id) return true;
    if (line.phase === 'check' && entry.topics.reviewer?.thread === id) return true;
  }
  return false;
}

function stepEnd(rec: IterateRecord, what: 'work' | 'check'): number | undefined {
  const steps = rec.steps;
  if (!steps?.length) return undefined;
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i];
    if (s?.what === what && s.end !== undefined) return s.end;
  }
  return undefined;
}

function parseKey(key: string): { job?: number; round?: number } {
  if (key.startsWith('r')) {
    const round = Number(key.slice(1));
    return Number.isInteger(round) ? { round } : {};
  }
  const job = Number(key);
  return Number.isInteger(job) ? { job } : {};
}

interface FinishedMeta {
  readonly job?: number;
  readonly round?: number;
  readonly title: string;
  readonly outcome?: Outcome;
  readonly finishedAt: number;
  readonly fromRound?: boolean;
}

interface SubagentCollector {
  readonly mainId: string | undefined;
  readonly byId: Map<string, SubagentEntry>;
  readonly isRunning: (id: string) => boolean;
  readonly isLiveRunning: (id: string) => boolean;
}

function putActiveEntry(
  c: SubagentCollector,
  id: string | undefined,
  role: SubagentRole,
  meta: { job?: number; round?: number; title: string },
): void {
  if (!id || id === c.mainId) return;
  c.byId.set(id, { id, role, ...meta, finishedAt: 0, active: true, running: c.isRunning(id) });
}

function shouldKeepExisting(prev: SubagentEntry, meta: FinishedMeta): boolean {
  if (prev.active) return true;
  if (prev.fromRound && !meta.fromRound) return true;
  return !meta.fromRound && meta.finishedAt < prev.finishedAt;
}

function putFinishedEntry(c: SubagentCollector, id: string | undefined, role: SubagentRole, meta: FinishedMeta): void {
  if (!id || id === c.mainId) return;
  const prev = c.byId.get(id);
  if (prev && shouldKeepExisting(prev, meta)) return;
  const running = c.isLiveRunning(id);
  const outcome = meta.outcome ?? prev?.outcome;
  c.byId.set(id, {
    id,
    role,
    ...(meta.job !== undefined ? { job: meta.job } : {}),
    ...(meta.round !== undefined ? { round: meta.round } : {}),
    title: meta.title || prev?.title || '',
    ...(outcome ? { outcome } : {}),
    finishedAt: meta.finishedAt,
    active: running,
    running,
    ...(meta.fromRound ? { fromRound: true } : {}),
  });
}

function collectFromRecord(c: SubagentCollector, rec: IterateRecord): void {
  const parsed = parseKey(rec.key);
  const isRound = parsed.round !== undefined;
  if (rec.topics?.worker) {
    putFinishedEntry(c, rec.topics.worker, 'worker', { ...parsed, title: rec.title, outcome: rec.outcome, finishedAt: stepEnd(rec, 'work') ?? rec.at });
  }
  if (rec.topics?.reviewer) {
    putFinishedEntry(c, rec.topics.reviewer, 'reviewer', { ...parsed, title: rec.title, outcome: rec.outcome, finishedAt: stepEnd(rec, 'check') ?? rec.at });
  }
  if (rec.topics?.pick) {
    putFinishedEntry(c, rec.topics.pick, 'pick', {
      ...(isRound ? { round: parsed.round } : { job: parsed.job }),
      title: rec.title,
      outcome: isRound ? rec.outcome : 'picked',
      finishedAt: isRound ? rec.at : (rec.steps?.[0]?.at ?? rec.at),
      fromRound: isRound,
    });
  }
  for (const prior of rec.priorTopics ?? []) {
    putFinishedEntry(c, prior.id, prior.role, { ...parsed, title: rec.title, outcome: rec.outcome, finishedAt: prior.at });
  }
}

function collectFromOver(c: SubagentCollector, it: Iteration): void {
  for (const over of it.over ?? []) {
    if (over.topics.worker) putFinishedEntry(c, over.topics.worker, 'worker', { job: over.n, title: over.title, outcome: over.outcome, finishedAt: over.at });
    if (over.topics.reviewer) putFinishedEntry(c, over.topics.reviewer, 'reviewer', { job: over.n, title: over.title, outcome: over.outcome, finishedAt: over.at });
    if (over.topics.pick && !c.byId.has(over.topics.pick)) {
      putFinishedEntry(c, over.topics.pick, 'pick', { job: over.n, title: over.title, outcome: 'picked', finishedAt: over.at });
    }
  }
}

function collectFromEntriesAndGone(c: SubagentCollector, it: Iteration): void {
  for (const entry of it.entries) {
    if (entry.pickedIn && !c.byId.has(entry.pickedIn)) {
      putFinishedEntry(c, entry.pickedIn, 'pick', { job: entry.n, title: entry.title, outcome: 'picked', finishedAt: entry.at });
    }
    for (const prior of entry.priorTopics ?? []) {
      putFinishedEntry(c, prior.id, prior.role, { job: entry.n, title: entry.title, finishedAt: prior.at });
    }
  }
  for (const prior of it.pick?.priorTopics ?? []) {
    putFinishedEntry(c, prior.id, prior.role, { round: it.round.n, title: '', finishedAt: prior.at });
  }
  for (const gone of it.gone ?? []) {
    const id = gone.at.thread;
    if (!id || c.byId.has(id)) continue;
    putFinishedEntry(c, id, gone.role, { ...(gone.role === 'pick' ? { round: gone.n } : { job: gone.n }), title: '', finishedAt: it.updatedAt });
  }
}

function collectSubagents(
  it: Iteration,
  records: readonly IterateRecord[],
  live?: SubagentLiveState,
): Map<string, SubagentEntry> {
  const c: SubagentCollector = {
    mainId: it.topics.main?.thread,
    byId: new Map<string, SubagentEntry>(),
    isRunning: (id) => (live?.isRunning ? live.isRunning(id) : isStateRunning(it, id)),
    isLiveRunning: (id) => Boolean(live?.isRunning?.(id)),
  };
  putActiveEntry(c, it.pick?.topic?.thread, 'pick', { round: it.round.n, title: '' });
  for (const entry of it.entries) {
    putActiveEntry(c, entry.topics?.worker?.thread, 'worker', { job: entry.n, title: entry.title });
    putActiveEntry(c, entry.topics?.reviewer?.thread, 'reviewer', { job: entry.n, title: entry.title });
  }
  for (const rec of records) collectFromRecord(c, rec);
  collectFromOver(c, it);
  collectFromEntriesAndGone(c, it);
  return c.byId;
}

function compareFinished(a: SubagentEntry, b: SubagentEntry): number {
  if (b.finishedAt !== a.finishedAt) return b.finishedAt - a.finishedAt;
  const roleDiff = ROLE_ORDER[b.role] - ROLE_ORDER[a.role];
  if (roleDiff !== 0) return roleDiff;
  return b.id.localeCompare(a.id);
}

export function encodeSubagentCursor(item: Pick<IterateSubagentItem, 'finishedAt' | 'id'>): string {
  return `${item.finishedAt}:${item.id}`;
}

function parseCursor(cursor: string): { at: number; id: string } | null {
  const sep = cursor.indexOf(':');
  if (sep <= 0) return null;
  const at = Number(cursor.slice(0, sep));
  const id = cursor.slice(sep + 1);
  if (!Number.isFinite(at) || !id) return null;
  return { at, id };
}

export function summarizeSubagents(
  it: Iteration,
  records: readonly IterateRecord[],
  live?: SubagentLiveState,
): IterateSubagentCounts {
  const all = collectSubagents(it, records, live);
  let running = 0;
  let finished = 0;
  for (const item of all.values()) {
    if (item.running) running++;
    if (!item.active) finished++;
  }
  return { total: all.size, running, finished };
}

export function listFinishedSubagents(
  it: Iteration,
  records: readonly IterateRecord[],
  opts?: { before?: string; limit?: number; live?: SubagentLiveState },
): IterateSubagentPage {
  const all = collectSubagents(it, records, opts?.live);
  const sorted = [...all.values()].filter((x) => !x.active).sort(compareFinished);
  const limit = Math.max(1, Math.min(MAX_LIMIT, Math.floor(opts?.limit ?? DEFAULT_LIMIT)));

  let start = 0;
  if (opts?.before) {
    const cur = parseCursor(opts.before);
    if (cur) {
      const exact = sorted.findIndex((x) => x.id === cur.id);
      if (exact >= 0) {
        start = exact + 1;
      } else {
        const after = sorted.findIndex(
          (x) => x.finishedAt < cur.at || (x.finishedAt === cur.at && x.id.localeCompare(cur.id) < 0),
        );
        start = after >= 0 ? after : sorted.length;
      }
    }
  }

  const slice = sorted.slice(start, start + limit);
  const hasMore = start + slice.length < sorted.length;
  const last = slice.at(-1);
  const items: IterateSubagentItem[] = slice.map((x) => ({
    id: x.id,
    role: x.role,
    ...(x.job !== undefined ? { job: x.job } : {}),
    ...(x.round !== undefined ? { round: x.round } : {}),
    title: x.title,
    ...(x.outcome ? { outcome: x.outcome } : {}),
    finishedAt: x.finishedAt,
  }));
  return {
    items,
    total: sorted.length,
    hasMore,
    ...(hasMore && last ? { nextCursor: encodeSubagentCursor(last) } : {}),
  };
}
