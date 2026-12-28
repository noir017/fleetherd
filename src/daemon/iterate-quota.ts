import { DESKS, ITERATE, lineOf, owedAt, type Desk, type Iteration, type Owed } from '../core/iterate.js';
import { quotaPoolKey } from '../core/iterate-due.js';
import type { IterateEvent } from '../core/iterate-reduce.js';
import type { QuotaPool } from '../types.js';

const HOLD_MS = 60_000;

export interface QuotaMember {
  readonly id: string;
  readonly desk: Desk;
  readonly n?: number;
}

export interface QuotaCoordinatorDeps {
  readonly list: () => readonly Iteration[];
  readonly get: (id: string) => Iteration | undefined;
  readonly clock: { now(): number; schedule(fn: () => void, ms: number): () => void };
  readonly offline: (it: Iteration) => boolean;
  readonly isRunning: (it: Iteration, desk: Desk, n?: number) => boolean;
  readonly resolveAgent: (it: Iteration, desk: Desk) => string | undefined;
  readonly quotaOf: (it: Iteration, desk: Desk, n?: number) => readonly QuotaPool[];
  readonly dispatch: (id: string, ev: IterateEvent) => Iteration | undefined;
  readonly poke: (id: string) => void;
}

interface PoolProbe {
  readonly member: QuotaMember;
  readonly gen: number;
  sentAt?: number;
  confirmTimer?: () => void;
}

interface ActiveWaiter extends QuotaMember {
  readonly it: Iteration;
  readonly until: number;
}

function sameMember(a: QuotaMember, b: QuotaMember): boolean {
  return a.id === b.id && a.desk === b.desk && a.n === b.n;
}

function owedFor(it: Iteration, desk: Desk, n: number | undefined): Owed | undefined {
  if (desk === 'main') return it;
  if (desk === 'pick') return it.pick;
  return lineOf(it, n);
}

function owedEntries(it: Iteration): Array<{ desk: Desk; n?: number; owed: Owed }> {
  const out: Array<{ desk: Desk; n?: number; owed: Owed }> = [{ desk: 'main', owed: it }];
  if (it.pick) out.push({ desk: 'pick', owed: it.pick });
  for (const line of it.lines) {
    out.push({ desk: line.phase === 'check' ? 'reviewer' : 'worker', n: line.n, owed: line });
  }
  return out;
}

/**
 * Coordinates quota-limit recovery across all lines and iterations that share an agent (and account,
 * when quota readings distinguish accounts). While a pool is exhausted or probing, only one member
 * probes when due; repeat limit failures defer all waiters in the pool without bumping their tries,
 * and liveness (output, hand-in, or running 5 minutes without a quota error) releases the pool.
 */
export class QuotaCoordinator {
  private readonly probes = new Map<string, PoolProbe>();

  constructor(private readonly deps: QuotaCoordinatorDeps) {}

  poolOf(it: Iteration, desk: Desk, n?: number): string | undefined {
    const agent = this.deps.resolveAgent(it, desk);
    if (!agent) return undefined;
    return quotaPoolKey(agent, this.deps.quotaOf(it, desk, n));
  }

  /** Adopt already-sent quota probes after a gateway restart before any iteration pumps. */
  adoptRunningProbes(): void {
    const now = this.deps.clock.now();
    for (const it of this.deps.list()) {
      if (it.status !== 'running' || this.deps.offline(it)) continue;
      for (const { desk, n, owed } of owedEntries(it)) {
        if (owed.limit?.why !== 'quota' || owed.turn?.sent !== true) continue;
        const pool = this.poolOf(it, desk, n);
        if (!pool || this.probes.has(pool)) continue;
        const member: QuotaMember = { id: it.id, desk, ...(n !== undefined ? { n } : {}) };
        const probe: PoolProbe = { member, gen: owed.gen, ...(owed.turn.at !== undefined ? { sentAt: owed.turn.at } : {}) };
        this.probes.set(pool, probe);
        const left = Math.max(0, ITERATE.quotaProbeConfirmMs - (now - (owed.turn.at ?? now)));
        this.scheduleConfirm(pool, probe, left);
      }
    }
  }

  /** Hold time for an existing unsent turn, or undefined if it may proceed / claim the probe. */
  holdForTurn(it: Iteration, desk: Desk, n: number | undefined, gen: number): number | undefined {
    const pool = this.poolOf(it, desk, n);
    if (!pool) return undefined;
    this.reconcile(pool);
    const now = this.deps.clock.now();
    const probe = this.probes.get(pool);
    const self: QuotaMember = { id: it.id, desk, ...(n !== undefined ? { n } : {}) };
    if (probe) return sameMember(probe.member, self) && probe.gen === gen ? undefined : now + HOLD_MS;
    const waiters = this.waitersInPool(pool);
    if (waiters.length === 0) return undefined;
    const earliest = Math.min(...waiters.map((w) => w.until));
    if (earliest > now) return earliest;
    if (owedFor(it, desk, n)?.limit?.why === 'quota') return undefined;
    return waiters.some((w) => !this.deps.offline(w.it)) ? now + HOLD_MS : undefined;
  }

  /** Hold time for opening a new job (`begin`) or new picking round (`pick`). */
  holdForNew(it: Iteration, desk: Desk): number | undefined {
    const pool = this.poolOf(it, desk);
    if (!pool) return undefined;
    this.reconcile(pool);
    const now = this.deps.clock.now();
    if (this.probes.has(pool)) return now + HOLD_MS;
    const waiters = this.waitersInPool(pool);
    if (waiters.length === 0) return undefined;
    const earliest = Math.min(...waiters.map((w) => w.until));
    if (earliest > now) return earliest;
    return waiters.some((w) => !this.deps.offline(w.it)) ? now + HOLD_MS : undefined;
  }

  /** Synchronously claim the single probe slot for `pool` before sending; false means another holds it. */
  tryClaim(it: Iteration, desk: Desk, n: number | undefined, gen: number): boolean {
    const pool = this.poolOf(it, desk, n);
    if (!pool) return true;
    this.reconcile(pool);
    const member: QuotaMember = { id: it.id, desk, ...(n !== undefined ? { n } : {}) };
    const probe = this.probes.get(pool);
    if (probe) return sameMember(probe.member, member) && probe.gen === gen;
    const waiters = this.waitersInPool(pool);
    if (waiters.length === 0) return true;
    const now = this.deps.clock.now();
    const earliest = Math.min(...waiters.map((w) => w.until));
    if (earliest > now) return false;
    this.probes.set(pool, { member, gen });
    return true;
  }

  /** Mark the claimed probe as actually sent and start its 5-minute liveness confirmation timer. */
  probeSent(id: string, desk: Desk, n: number | undefined, gen: number, at: number): void {
    const found = this.findProbe({ id, desk, ...(n !== undefined ? { n } : {}) });
    if (!found || found.probe.gen !== gen) return;
    found.probe.sentAt = at;
    this.scheduleConfirm(found.pool, found.probe, ITERATE.quotaProbeConfirmMs);
  }

  /** Release a claimed probe that failed or was called off before `sent`. */
  abortClaim(id: string, desk: Desk, n: number | undefined, gen: number): void {
    const found = this.findProbe({ id, desk, ...(n !== undefined ? { n } : {}) });
    if (!found || found.probe.gen !== gen) return;
    this.clearProbe(found.pool);
    this.pokePool(found.pool);
  }

  /** Probe (or any turn in the pool) showed liveness: output, hand-in, or clean completion. */
  onProgress(id: string, desk: Desk, n?: number): void {
    const member: QuotaMember = { id, desk, ...(n !== undefined ? { n } : {}) };
    const found = this.findProbe(member);
    if (found) {
      this.releasePool(found.pool);
      return;
    }
    const it = this.deps.get(id);
    if (!it) return;
    const pool = this.poolOf(it, desk, n);
    if (!pool) return;
    if (this.probes.has(pool) || this.waitersInPool(pool).length > 0) this.releasePool(pool);
  }

  /** Probe hit quota limit again: defer all other waiters in the same pool to `until` without bumping tries. */
  onProbeLimitFailed(id: string, desk: Desk, n: number | undefined, until: number | undefined, known?: true): void {
    const member: QuotaMember = { id, desk, ...(n !== undefined ? { n } : {}) };
    const found = this.findProbe(member);
    const it = this.deps.get(id);
    const pool = found?.pool ?? (it ? this.poolOf(it, desk, n) : undefined);
    if (!pool) return;
    this.clearProbe(pool);
    if (until !== undefined) {
      for (const w of this.waitersInPool(pool)) {
        if (sameMember(w, member)) continue;
        this.deps.dispatch(w.id, {
          type: 'quotaDefer',
          role: w.desk,
          ...(w.n !== undefined ? { n: w.n } : {}),
          until,
          ...(known ? { known: true } : {}),
        });
      }
    }
    this.pokePool(pool);
  }

  /** Probe ended without proving recovery (stopped, non-limit failure, or unconfirmed restart interruption). */
  onProbeEnded(id: string, desk: Desk, n?: number): void {
    const found = this.findProbe({ id, desk, ...(n !== undefined ? { n } : {}) });
    if (!found) return;
    this.clearProbe(found.pool);
    this.pokePool(found.pool);
  }

  /** Drop any probe whose iteration paused, ended, deleted, went offline, or changed agent/turn. */
  reconcileAll(): void {
    for (const pool of [...this.probes.keys()]) this.reconcile(pool);
  }

  stop(): void {
    for (const probe of this.probes.values()) probe.confirmTimer?.();
    this.probes.clear();
  }

  private reconcile(pool: string): void {
    const probe = this.probes.get(pool);
    if (!probe) return;
    const it = this.deps.get(probe.member.id);
    const valid =
      it !== undefined &&
      it.status === 'running' &&
      !this.deps.offline(it) &&
      owedAt(it, probe.gen)?.turn !== undefined &&
      this.poolOf(it, probe.member.desk, probe.member.n) === pool;
    if (valid) return;
    this.clearProbe(pool);
    this.pokePool(pool);
  }

  private scheduleConfirm(pool: string, probe: PoolProbe, delayMs: number): void {
    probe.confirmTimer?.();
    probe.confirmTimer = this.deps.clock.schedule(() => {
      probe.confirmTimer = undefined;
      if (this.probes.get(pool) !== probe) return;
      this.reconcile(pool);
      if (this.probes.get(pool) !== probe) return;
      const it = this.deps.get(probe.member.id);
      if (!it || !this.deps.isRunning(it, probe.member.desk, probe.member.n)) {
        if (it) this.deps.poke(it.id);
        return;
      }
      this.releasePool(pool);
    }, delayMs);
  }

  private releasePool(pool: string): void {
    this.clearProbe(pool);
    for (const w of this.waitersInPool(pool)) {
      this.deps.dispatch(w.id, { type: 'quotaClear', role: w.desk, ...(w.n !== undefined ? { n: w.n } : {}) });
    }
    this.pokePool(pool);
  }

  private clearProbe(pool: string): void {
    const probe = this.probes.get(pool);
    if (!probe) return;
    probe.confirmTimer?.();
    this.probes.delete(pool);
  }

  private findProbe(member: QuotaMember): { pool: string; probe: PoolProbe } | undefined {
    for (const [pool, probe] of this.probes) {
      if (sameMember(probe.member, member)) return { pool, probe };
    }
    return undefined;
  }

  private waitersInPool(pool: string): ActiveWaiter[] {
    const out: ActiveWaiter[] = [];
    for (const it of this.deps.list()) {
      if (it.status !== 'running') continue;
      for (const { desk, n, owed } of owedEntries(it)) {
        if (owed.limit?.why !== 'quota') continue;
        if (this.poolOf(it, desk, n) !== pool) continue;
        out.push({ id: it.id, desk, ...(n !== undefined ? { n } : {}), it, until: owed.limit.until });
      }
    }
    return out;
  }

  private pokePool(pool: string): void {
    const ids = new Set<string>();
    for (const it of this.deps.list()) {
      if (it.status !== 'running') continue;
      if (this.usesPool(it, pool)) ids.add(it.id);
    }
    for (const id of ids) this.deps.poke(id);
  }

  private usesPool(it: Iteration, pool: string): boolean {
    for (const desk of DESKS) if (this.poolOf(it, desk) === pool) return true;
    for (const line of it.lines) {
      const desk: Desk = line.phase === 'check' ? 'reviewer' : 'worker';
      if (this.poolOf(it, desk, line.n) === pool) return true;
    }
    return false;
  }
}
