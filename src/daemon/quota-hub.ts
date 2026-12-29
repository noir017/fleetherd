import type { AgentDef } from '../config/schema.js';
import { nextRefill, quotaView, refilled, type QuotaFacts } from '../core/quota-view.js';
import type { QuotaPool } from '../types.js';
import type { QuotaReadout } from './agent.js';
import { HARNESS_PROFILES } from './harness/index.js';
import { agentHome, type HarnessQuota, type QuotaReading } from './harness/profile.js';
import { parseQuotaOutput, runQuotaCommand, runQuotaCommandFor, type QuotaCommandRunner } from './quota-meter.js';

/**
 * Every agent's quota, one reading per source for the whole gateway, and what each conversation
 * shows of it. See the daemon README ("Quota") for the design; in short:
 *
 *   - A **source** is whose quota a reading is: a `quotaCommand` keyed by the agent's home and
 *     itself, a harness's own source by its `key` (claude's relay probe: the agent) or the home.
 *   - Sessions only **signal**: their first output and a turn's end ask for a reading (`demand`), a
 *     running turn keeps its source read every 10–20 minutes (`busy`), and they say which account
 *     and model they are on (`facts`). When to actually read is decided here alone.
 *   - A conversation's status **composes** its view at the moment it is sent (`view`), and every
 *     change to a source is announced (`subscribe`) so every conversation on it is sent again. No
 *     conversation keeps a copy that could go stale.
 *   - A window passing its reset is announced too, and shown refilled. It is read then only if a
 *     turn is running: reading an idle claude would open its next five-hour window early.
 */

/** A reading begun this recently answers instead of a new run, unless the source's own interval says otherwise. */
export const QUOTA_REUSE_MS = 10_000;
/** While a turn runs on a source it is read again this often: the first figure plus up to the second, at random. */
export const BUSY_READ_MS: readonly [number, number] = [10 * 60_000, 10 * 60_000];
/** How long after a window's reset it is announced, and read if busy: an upstream may lag its own reset. */
export const REFILL_GRACE_MS = 30_000;
const MAX_TIMER_MS = 2 ** 31 - 1;

export interface QuotaClock {
  now(): number;
  /** Run `fn` after `ms`; returns its cancel. */
  schedule(fn: () => void, ms: number): () => void;
}

const REAL_CLOCK: QuotaClock = {
  now: () => Date.now(),
  schedule: (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return () => clearTimeout(t);
  },
};

export interface QuotaHub extends QuotaReadout {
  /** What a session knows of its own account and model; the latest replaces the last. */
  facts(def: AgentDef, conversationId: string, facts: QuotaFacts): void;
  /** A session wants a fresh reading. Run unless one is in flight or the source's interval forbids. */
  demand(def: AgentDef, cwd: string): Promise<void>;
  /** A turn started (`running`) or ended in this conversation. */
  busy(def: AgentDef, cwd: string, conversationId: string, running: boolean): void;
  /** Pools the harness reported by itself, merged pool by pool; its own source then stands down. */
  record(def: AgentDef, pools: readonly QuotaPool[]): void;
  dispose(): void;
}

interface Source {
  readonly key: string;
  pools?: QuotaPool[];
  /** Whoever asked last: what a timed read runs as. */
  def?: AgentDef;
  cwd?: string;
  /** When the next read may begin. */
  next: number;
  /** Reads failed in a row. */
  failures: number;
  pending?: Promise<void>;
  /** The harness reports this quota by itself (record): its own source is not read. */
  pushed?: boolean;
  /** The definition whose source said there is nothing to read; a redefined agent is asked again. */
  off?: AgentDef;
  /** Conversations with a turn running on this source. */
  readonly busy: Set<string>;
  tick?: () => void;
  refill?: () => void;
}

interface Facts extends QuotaFacts {
  agent: string;
}

const poolKey = (p: QuotaPool): string => `${p.accountKey ?? p.account ?? ''}\0${p.id}`;
const byAccountThenId = (a: QuotaPool, b: QuotaPool): number =>
  (a.account ?? a.accountKey ?? '').localeCompare(b.account ?? b.accountKey ?? '') || a.id.localeCompare(b.id);

export interface QuotaHubOptions {
  command?: QuotaCommandRunner;
  /** Replaces each harness's own source (HarnessProfile.quota) — for tests. */
  harnessQuota?: (def: AgentDef) => HarnessQuota | undefined;
  clock?: QuotaClock;
  random?: () => number;
}

export function createQuotaHub(opts: QuotaHubOptions = {}): QuotaHub {
  return new Hub(opts);
}

class Hub implements QuotaHub {
  private readonly command: QuotaCommandRunner;
  private readonly clock: QuotaClock;
  private readonly random: () => number;
  private readonly sources = new Map<string, Source>();
  private readonly known = new Map<string, Facts>();
  private readonly listeners = new Set<(source: string) => void>();

  constructor(private readonly opts: QuotaHubOptions) {
    this.command = opts.command ?? runQuotaCommand;
    this.clock = opts.clock ?? REAL_CLOCK;
    this.random = opts.random ?? Math.random;
  }

  sourceOf(def: AgentDef): string | undefined {
    const harness = this.own(def);
    if (!def.quotaCommand && !harness) return undefined;
    const home = def.host ? `${def.host}:${def.env['HOME'] ?? '~'}` : agentHome(def);
    return harness?.key?.(def) ?? `${home}\0${def.quotaCommand ?? ''}`;
  }

  view(def: AgentDef, conversationId: string, now: number): QuotaPool[] | undefined {
    const key = this.sourceOf(def);
    const pools = key === undefined ? undefined : this.sources.get(key)?.pools;
    if (!pools) return undefined;
    const f = this.known.get(conversationId);
    return quotaView(pools, f?.agent === def.id ? f : undefined, Boolean(def.quotaAccountHeader), now);
  }

  cachedPools(def: AgentDef, now: number): QuotaPool[] | undefined {
    const key = this.sourceOf(def);
    const pools = key === undefined ? undefined : this.sources.get(key)?.pools;
    return pools ? refilled(pools, now) : undefined;
  }

  subscribe(listener: (source: string) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  facts(def: AgentDef, conversationId: string, facts: QuotaFacts): void {
    const next: Facts = { agent: def.id, ...facts };
    if (JSON.stringify(this.known.get(conversationId)) === JSON.stringify(next)) return;
    this.known.set(conversationId, next);
    const key = this.sourceOf(def);
    if (key !== undefined && this.sources.get(key)?.pools) this.announce(key);
  }

  forget(conversationId: string): void {
    this.known.delete(conversationId);
    for (const s of this.sources.values()) {
      if (s.busy.delete(conversationId) && s.busy.size === 0) this.stopTick(s);
    }
  }

  demand(def: AgentDef, cwd: string): Promise<void> {
    const s = this.asker(def, cwd);
    return s ? this.read(s, def, cwd) : Promise.resolve();
  }

  busy(def: AgentDef, cwd: string, conversationId: string, running: boolean): void {
    const s = this.asker(def, cwd);
    if (!s) return;
    if (running) {
      s.busy.add(conversationId);
      this.armTick(s);
    } else if (s.busy.delete(conversationId) && s.busy.size === 0) {
      this.stopTick(s);
    }
  }

  record(def: AgentDef, pools: readonly QuotaPool[]): void {
    if (def.quotaCommand || !pools.length) return;
    const s = this.sourceFor(def);
    if (!s) return;
    s.pushed = true;
    const merged = new Map((s.pools ?? []).map((p) => [poolKey(p), p]));
    for (const p of this.stamped(pools)) merged.set(poolKey(p), p);
    this.land(s, [...merged.values()].sort(byAccountThenId));
  }

  offer(def: AgentDef, pools: readonly QuotaPool[]): void {
    const s = pools.length ? this.sourceFor(def) : undefined;
    if (s) this.land(s, this.stamped(pools));
  }

  dispose(): void {
    for (const s of this.sources.values()) {
      this.stopTick(s);
      s.refill?.();
      s.refill = undefined;
    }
    this.listeners.clear();
  }

  private own(def: AgentDef): HarnessQuota | undefined {
    return def.quotaCommand ? undefined : (this.opts.harnessQuota ?? ((d) => HARNESS_PROFILES[d.harness].quota))(def);
  }

  private sourceFor(def: AgentDef): Source | undefined {
    const key = this.sourceOf(def);
    if (key === undefined) return undefined;
    let s = this.sources.get(key);
    if (!s) this.sources.set(key, (s = { key, next: 0, failures: 0, busy: new Set() }));
    return s;
  }

  /** The source, remembering who asked: a timed read later runs as them. */
  private asker(def: AgentDef, cwd: string): Source | undefined {
    const s = this.sourceFor(def);
    if (s) [s.def, s.cwd] = [def, cwd];
    return s;
  }

  private announce(key: string): void {
    for (const l of this.listeners) {
      try {
        l(key);
      } catch (e) {
        console.warn('[quota] a listener failed:', e instanceof Error ? e.message : e);
      }
    }
  }

  private stamped(pools: readonly QuotaPool[]): QuotaPool[] {
    const at = this.clock.now();
    return pools.map((p) => ({ ...p, readAt: at }));
  }

  private land(s: Source, pools: QuotaPool[]): void {
    s.pools = pools;
    this.armRefill(s);
    this.announce(s.key);
  }

  private async readOnce(def: AgentDef, cwd: string): Promise<QuotaReading> {
    try {
      if (!def.quotaCommand) return (await this.own(def)?.read?.(def, cwd)) ?? { ok: false, final: true, reason: 'no quota source' };
      const r = await runQuotaCommandFor(def, cwd, this.command);
      if (!r.ok) return { ok: false, reason: r.error };
      const pools = parseQuotaOutput(r.output);
      return pools ? { ok: true, pools } : { ok: false, reason: 'quotaCommand printed no row in the /usage format (pool, window, remaining %, reset)' };
    } catch (e) {
      return { ok: false, reason: e instanceof Error ? e.message : String(e) };
    }
  }

  /** `force` skips the interval — not a failure's backoff. */
  private read(s: Source, def: AgentDef, cwd: string, force = false): Promise<void> {
    if (s.pending) return s.pending;
    if (s.pushed || s.off === def || (!def.quotaCommand && !this.own(def)?.read)) return Promise.resolve();
    if (this.clock.now() < s.next && !(force && s.failures === 0)) return Promise.resolve();
    const started = this.clock.now();
    const gap = (): number => this.own(def)?.interval?.(s.failures) ?? QUOTA_REUSE_MS;
    // Stamped when the run starts, so a failing one is not retried on every turn either.
    s.next = started + gap();
    s.pending = this.readOnce(def, cwd)
      .then((r) => {
        if (r.ok) {
          s.failures = 0;
          this.land(s, this.stamped(r.pools));
        } else {
          s.failures++;
          if (r.final) s.off = def;
          // Once per run of failures: a source failing every turn would otherwise say so every turn.
          (s.failures === 1 ? console.warn : console.debug)(`[acp] ${def.id}: no quota reading: ${r.reason}`);
        }
        s.next = started + gap();
      })
      .finally(() => {
        s.pending = undefined;
      });
    return s.pending;
  }

  private armTick(s: Source): void {
    if (s.tick || s.busy.size === 0) return;
    if (s.def && !s.def.quotaCommand && !this.own(s.def)?.read) return;
    const wait = Math.max(BUSY_READ_MS[0] + this.random() * BUSY_READ_MS[1], s.next - this.clock.now());
    s.tick = this.clock.schedule(() => {
      s.tick = undefined;
      if (s.busy.size === 0 || !s.def || s.cwd === undefined) return;
      void this.read(s, s.def, s.cwd).finally(() => this.armTick(s));
    }, Math.min(wait, MAX_TIMER_MS));
  }

  private stopTick(s: Source): void {
    s.tick?.();
    s.tick = undefined;
  }

  private armRefill(s: Source): void {
    s.refill?.();
    s.refill = undefined;
    const at = s.pools && nextRefill(s.pools, this.clock.now());
    if (at === undefined) return;
    const due = at + REFILL_GRACE_MS;
    s.refill = this.clock.schedule(() => {
      s.refill = undefined;
      if (this.clock.now() < due) return this.armRefill(s);
      this.announce(s.key);
      if (s.busy.size > 0 && s.def && s.cwd !== undefined) void this.read(s, s.def, s.cwd, true);
      this.armRefill(s);
    }, Math.min(due - this.clock.now(), MAX_TIMER_MS));
  }
}
