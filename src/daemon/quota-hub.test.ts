import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentDef } from '../config/schema.js';
import type { QuotaPool } from '../types.js';
import type { AgyCliRunner } from './agy-cli.js';
import { agyQuota } from './harness/agy.js';
import { claudeProbeInterval } from './harness/claude.js';
import type { HarnessQuota, QuotaReading } from './harness/profile.js';
import { createQuotaHub, REFILL_GRACE_MS, type QuotaClock } from './quota-hub.js';
import type { QuotaCommandRunner } from './quota-meter.js';

const MIN = 60_000;
const T0 = Date.parse('2026-11-28T00:00:00Z');
const def = (over: Partial<AgentDef> = {}) => ({ id: 'agy', harness: 'agy', env: { HOME: '/h' }, ...over }) as unknown as AgentDef;
const RESET = '2099-11-07T04:24:11Z';
const OUT = `Gemini Models\tWeekly Limit Remaining\t74%\t${RESET}`;
const settle = (): Promise<void> => new Promise((r) => setImmediate(r));

/** Timers that run only when the test moves the clock — every one of them, in order. */
function fakeClock(start = T0): QuotaClock & { advance(ms: number): Promise<void>; timers(): number } {
  let now = start;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => now,
    schedule(fn, ms) {
      const id = ++seq;
      timers.set(id, { at: now + ms, fn });
      return () => void timers.delete(id);
    },
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        await settle();
        const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = end;
      await settle();
    },
    timers: () => timers.size,
  };
}

const quiet = () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
  return { warn, debug };
};
afterEach(() => vi.restoreAllMocks());

function agyRig(cli: AgyCliRunner, opts: { command?: QuotaCommandRunner; random?: () => number } = {}) {
  const clock = fakeClock();
  const hub = createQuotaHub({
    harnessQuota: (d) => (d.harness === 'agy' ? agyQuota(cli) : undefined),
    clock,
    random: opts.random ?? (() => 0),
    ...(opts.command ? { command: opts.command } : {}),
  });
  const heard: string[] = [];
  hub.subscribe((k) => heard.push(k));
  return { hub, clock, heard };
}

describe('createQuotaHub: reading', () => {
  it('shares one run between callers, and a run begun in the last ten seconds answers for a new one', async () => {
    const cli = vi.fn<AgyCliRunner>(async () => ({ ok: true, output: OUT }));
    const { hub, clock } = agyRig(cli);
    await Promise.all([hub.demand(def(), '/w'), hub.demand(def(), '/w')]);
    await clock.advance(9_999);
    await hub.demand(def(), '/w');
    expect(cli).toHaveBeenCalledTimes(1);
    expect(hub.view(def(), 'c1', clock.now())).toEqual([{ id: 'gemini-weekly', remaining: 0.74, resetsAt: Date.parse(RESET), readAt: T0 }]);
    await clock.advance(1);
    await hub.demand(def(), '/w');
    expect(cli).toHaveBeenCalledTimes(2);
  });

  it('keeps the last reading when a run fails, and says so once per run of failures', async () => {
    let fail = false;
    const { warn, debug } = quiet();
    const { hub, clock } = agyRig(async () => (fail ? { ok: false, error: 'offline' } : { ok: true, output: OUT }));
    await hub.demand(def(), '/w');
    fail = true;
    await clock.advance(11_000);
    await hub.demand(def(), '/w');
    await clock.advance(11_000);
    await hub.demand(def(), '/w');
    expect(hub.view(def(), 'c1', clock.now())?.[0]?.remaining).toBe(0.74);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(debug).toHaveBeenCalledTimes(1);
  });

  it('reads per account: another HOME is another source', async () => {
    const { hub, clock } = agyRig(async () => ({ ok: true, output: OUT }));
    await hub.demand(def(), '/w');
    expect(hub.view(def({ env: { HOME: '/other' } }), 'c1', clock.now())).toBeUndefined();
    expect(hub.sourceOf(def())).not.toBe(hub.sourceOf(def({ env: { HOME: '/other' } })));
  });

  it('reads quotaCommand instead of the harness’s own source when one is set, and keys the reading by it', async () => {
    // Through a model gateway agy's own /usage prints nothing, so the command is the only source —
    // agy must not be asked at all, and an agent without the command must not see its reading.
    const cli = vi.fn<AgyCliRunner>(async () => ({ ok: true, output: '' }));
    const command = vi.fn<QuotaCommandRunner>(async () => ({ ok: true, output: OUT }));
    const { hub, clock } = agyRig(cli, { command });
    const withCommand = def({ quotaCommand: 'cpa-quota' });
    await hub.demand(withCommand, '/w');
    expect(cli).not.toHaveBeenCalled();
    expect(command).toHaveBeenCalledWith('cpa-quota', '/w', expect.any(Object));
    expect(hub.view(withCommand, 'c1', clock.now())?.[0]?.id).toBe('gemini-weekly');
    expect(hub.view(def(), 'c1', clock.now())).toBeUndefined();
  });

  it('keeps no reading from a command that prints another shape', async () => {
    const { warn } = quiet();
    const hub = createQuotaHub({ command: async () => ({ ok: true, output: 'all good' }), clock: fakeClock() });
    await hub.demand(def({ quotaCommand: 'x' }), '/w');
    expect(hub.view(def({ quotaCommand: 'x' }), 'c1', T0)).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('has no source, and reads nothing, for an agent with neither a command nor a harness source', async () => {
    const hub = createQuotaHub({ harnessQuota: () => undefined, clock: fakeClock() });
    expect(hub.sourceOf(def({ harness: 'codex' } as Partial<AgentDef>))).toBeUndefined();
    await hub.demand(def({ harness: 'codex' } as Partial<AgentDef>), '/w');
    expect(hub.view(def({ harness: 'codex' } as Partial<AgentDef>), 'c1', T0)).toBeUndefined();
  });
});

describe('createQuotaHub: one reading, every conversation', () => {
  it('announces every new reading to its subscribers, so every conversation on the source is sent again', async () => {
    const { hub, heard } = agyRig(async () => ({ ok: true, output: OUT }));
    await hub.demand(def(), '/w');
    hub.offer(def(), [{ id: 'gemini-weekly', remaining: 0.5 }]);
    expect(heard).toEqual([hub.sourceOf(def()), hub.sourceOf(def())]);
    // Whoever asked, every conversation on the agent sees the latest: c2 never asked.
    expect(hub.view(def(), 'c2', T0)).toEqual([{ id: 'gemini-weekly', remaining: 0.5, readAt: T0 }]);
  });

  it('shows each conversation its own account and marks the pools its own model spends', async () => {
    const json = JSON.stringify([
      { id: 'gemini-5h', remaining: 0.6, account: 'alice', accountKey: 'ka' },
      { id: '3p-5h', remaining: 0.3, account: 'alice', accountKey: 'ka' },
      { id: 'gemini-5h', remaining: 0.9, account: 'bob', accountKey: 'kb' },
    ]);
    const command: QuotaCommandRunner = async () => ({ ok: true, output: json });
    const { hub, heard } = agyRig(async () => ({ ok: false, error: 'unused' }), { command });
    const ag = def({ quotaCommand: 'cpa', quotaAccountHeader: { header: 'x-trace' } } as Partial<AgentDef>);
    await hub.demand(ag, '/w');
    hub.facts(ag, 'c1', { account: 'ka', model: 'gemini-3.8-flash' });
    hub.facts(ag, 'c2', { account: 'kb' });
    expect(hub.view(ag, 'c1', T0)?.map((p) => [p.account, p.id, p.active])).toEqual([
      ['alice', '3p-5h', false],
      ['alice', 'gemini-5h', true],
    ]);
    expect(hub.view(ag, 'c2', T0)?.map((p) => [p.account, p.remaining])).toEqual([['bob', 0.9]]);
    // Not yet seen on a response: nothing, rather than another account's numbers.
    expect(hub.view(ag, 'c3', T0)).toEqual([]);
    // A change of facts is a change of what that conversation shows; the same facts again are not.
    expect(heard).toHaveLength(3);
    hub.facts(ag, 'c2', { account: 'kb' });
    expect(heard).toHaveLength(3);
  });

  it('ignores facts another agent left in the conversation — the agent bound now is the one shown', async () => {
    const json = JSON.stringify([
      { id: 'gemini-5h', remaining: 0.6, account: 'alice', accountKey: 'ka' },
      { id: 'gemini-5h', remaining: 0.9, account: 'bob', accountKey: 'kb' },
    ]);
    const { hub } = agyRig(async () => ({ ok: false, error: 'unused' }), { command: async () => ({ ok: true, output: json }) });
    const a = def({ id: 'one', quotaCommand: 'cpa' });
    const b = def({ id: 'two', quotaCommand: 'cpa' });
    await hub.demand(a, '/w');
    hub.facts(a, 'c1', { account: 'ka' });
    expect(hub.view(a, 'c1', T0)).toHaveLength(1);
    expect(hub.view(b, 'c1', T0)).toHaveLength(2);
  });

  it('forgets a conversation it was told to: its facts, and its running turn', async () => {
    const cli = vi.fn<AgyCliRunner>(async () => ({ ok: true, output: OUT }));
    const { hub, clock } = agyRig(cli);
    hub.busy(def(), '/w', 'c1', true);
    hub.facts(def(), 'c1', { model: 'gemini' });
    hub.forget('c1');
    await clock.advance(60 * MIN);
    expect(cli).not.toHaveBeenCalled();
    expect(clock.timers()).toBe(0);
  });
});

describe('createQuotaHub: while a turn runs', () => {
  it('reads every 10–20 minutes while any conversation on the source has a turn running, and stops when none has', async () => {
    const cli = vi.fn<AgyCliRunner>(async () => ({ ok: true, output: OUT }));
    const { hub, clock } = agyRig(cli, { random: () => 0.5 });
    hub.busy(def(), '/w', 'c1', true);
    hub.busy(def(), '/w', 'c2', true);
    await clock.advance(15 * MIN - 1);
    expect(cli).not.toHaveBeenCalled();
    await clock.advance(1);
    expect(cli).toHaveBeenCalledTimes(1);
    hub.busy(def(), '/w', 'c1', false);
    await clock.advance(15 * MIN);
    expect(cli).toHaveBeenCalledTimes(2);
    hub.busy(def(), '/w', 'c2', false);
    await clock.advance(120 * MIN);
    expect(cli).toHaveBeenCalledTimes(2);
  });

  it('reads nothing for an idle agent, however long', async () => {
    const cli = vi.fn<AgyCliRunner>(async () => ({ ok: true, output: OUT }));
    const { clock } = agyRig(cli);
    await clock.advance(24 * 60 * MIN);
    expect(cli).not.toHaveBeenCalled();
  });
});

describe('createQuotaHub: a window that resets', () => {
  const soon = T0 + 30 * MIN;
  const reading = (): Promise<QuotaReading> =>
    Promise.resolve({ ok: true, pools: [{ id: 'claude-5h', remaining: 0.01, resetsAt: soon }, { id: 'claude-weekly', remaining: 0.5, resetsAt: T0 + 7 * 24 * 60 * MIN }] });
  const rig = () => {
    const read = vi.fn<NonNullable<HarnessQuota['read']>>(reading);
    const source: HarnessQuota = { read, key: (d) => `agent:${d.id}`, interval: (f) => claudeProbeInterval(f, () => 0.5) };
    const clock = fakeClock();
    const hub = createQuotaHub({ harnessQuota: (d) => (d.harness === 'claude' ? source : undefined), clock, random: () => 0.99 });
    const heard: string[] = [];
    hub.subscribe((k) => heard.push(k));
    return { read, hub, clock, heard, cc: def({ id: 'cc', harness: 'claude' }) };
  };

  it('is shown refilled once past its reset, and announced, but not read while the agent is idle', async () => {
    const { read, hub, clock, heard, cc } = rig();
    await hub.demand(cc, '/w');
    expect(heard).toHaveLength(1);
    await clock.advance(30 * MIN);
    // Past the reset already: the view says so before the announcement does.
    expect(hub.view(cc, 'c1', clock.now())?.[0]).toMatchObject({ id: 'claude-5h', remaining: 1, resetsAt: soon });
    await clock.advance(REFILL_GRACE_MS);
    expect(heard).toHaveLength(2);
    // An idle claude probed now would open its next five-hour window early.
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('is read right after its reset when a turn is running, inside the source’s own interval', async () => {
    const { read, hub, clock, cc } = rig();
    await hub.demand(cc, '/w');
    hub.busy(cc, '/w', 'c1', true);
    await clock.advance(30 * MIN + REFILL_GRACE_MS);
    // The busy tick (19.9 min) came first, then the reset forced one more before the next tick was due.
    expect(read).toHaveBeenCalledTimes(3);
  });
});

describe('createQuotaHub: a harness source with an interval of its own (claude’s relay probe)', () => {
  const cc = (over: Partial<AgentDef> = {}) => def({ id: 'cc', harness: 'claude', ...over });
  const later = Date.parse('2099-01-01T00:00:00Z');
  const POOLS: QuotaPool[] = [{ id: 'claude-5h', remaining: 0.6, resetsAt: later }];
  const rig = (reading: () => Promise<QuotaReading>) => {
    const read = vi.fn<NonNullable<HarnessQuota['read']>>(reading);
    const source: HarnessQuota = { read, key: (d) => `agent:${d.id}`, interval: (f) => claudeProbeInterval(f, () => 0.5) };
    const clock = fakeClock();
    return { read, clock, hub: createQuotaHub({ harnessQuota: (d) => (d.harness === 'claude' ? source : undefined), clock, random: () => 0 }) };
  };

  it('reads only when a session asks, and then not again until its interval has passed', async () => {
    const { read, hub, clock } = rig(async () => ({ ok: true, pools: POOLS }));
    await clock.advance(3_600_000);
    expect(read).not.toHaveBeenCalled();
    await Promise.all([hub.demand(cc(), '/w'), hub.demand(cc(), '/w')]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(hub.view(cc(), 'c1', clock.now())).toEqual([{ ...POOLS[0], readAt: clock.now() }]);
    await clock.advance(10 * MIN - 1);
    await hub.demand(cc(), '/w');
    expect(read).toHaveBeenCalledTimes(1);
    await clock.advance(1);
    await hub.demand(cc(), '/w');
    expect(read).toHaveBeenCalledTimes(2);
    // Keyed by the agent: another claude agent is another source.
    expect(hub.view(cc({ id: 'cc2' }), 'c1', clock.now())).toBeUndefined();
  });

  it('never reads a running turn’s source sooner than its own interval', async () => {
    const { read, hub, clock } = rig(async () => ({ ok: true, pools: POOLS }));
    const slow: HarnessQuota = { read, key: () => 'agent:cc', interval: () => 30 * MIN };
    const hub2 = createQuotaHub({ harnessQuota: () => slow, clock, random: () => 0 });
    await hub2.demand(cc(), '/w');
    hub2.busy(cc(), '/w', 'c1', true);
    await clock.advance(30 * MIN - 1);
    expect(read).toHaveBeenCalledTimes(1);
    await clock.advance(1);
    expect(read).toHaveBeenCalledTimes(2);
    hub.dispose();
    hub2.dispose();
  });

  it('backs off after a failure instead of retrying every turn', async () => {
    const { warn } = quiet();
    const { read, hub, clock } = rig(async () => ({ ok: false, reason: 'probe answered HTTP 502' }));
    await hub.demand(cc(), '/w');
    await clock.advance(15 * MIN - 1);
    await hub.demand(cc(), '/w');
    expect(read).toHaveBeenCalledTimes(1);
    await clock.advance(1);
    await hub.demand(cc(), '/w');
    expect(read).toHaveBeenCalledTimes(2);
    await clock.advance(30 * MIN - 1);
    await hub.demand(cc(), '/w');
    expect(read).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('stops asking a source that said there is nothing to read, until the agent is redefined', async () => {
    quiet();
    const { read, hub, clock } = rig(async () => ({ ok: false, final: true, reason: 'no ANTHROPIC_BASE_URL' }));
    const agent = cc();
    await hub.demand(agent, '/w');
    await clock.advance(86_400_000);
    await hub.demand(agent, '/w');
    expect(read).toHaveBeenCalledTimes(1);
    await hub.demand(cc(), '/w');
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('treats a source that throws as one that failed', async () => {
    const { warn } = quiet();
    const { hub } = rig(async () => {
      throw new Error('boom');
    });
    await hub.demand(cc(), '/w');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('boom'));
  });

  it('stands down for an agent whose harness reports its quota by itself, merging the reports pool by pool', async () => {
    const { read, hub, clock } = rig(async () => ({ ok: true, pools: POOLS }));
    hub.record(cc(), [{ id: 'claude-weekly', remaining: 0.9, resetsAt: later }]);
    hub.record(cc(), [{ id: 'claude-5h', remaining: 0.5, resetsAt: later }]);
    hub.record(cc(), [{ id: 'claude-weekly', remaining: 0.8, resetsAt: later }]);
    await hub.demand(cc(), '/w');
    hub.busy(cc(), '/w', 'c1', true);
    await clock.advance(60 * MIN);
    expect(read).not.toHaveBeenCalled();
    expect(hub.view(cc(), 'c1', clock.now())).toEqual([
      { id: 'claude-5h', remaining: 0.5, resetsAt: later, readAt: T0 },
      { id: 'claude-weekly', remaining: 0.8, resetsAt: later, readAt: T0 },
    ]);
  });

  it('ignores reports from an agent with a quotaCommand, whose command is its quota', async () => {
    const command = vi.fn<QuotaCommandRunner>(async () => ({ ok: true, output: OUT }));
    const hub = createQuotaHub({ command, clock: fakeClock() });
    const withCommand = cc({ quotaCommand: 'pool-quota' });
    hub.record(withCommand, [{ id: 'claude-5h', remaining: 0.1 }]);
    expect(hub.view(withCommand, 'c1', T0)).toBeUndefined();
    await hub.demand(withCommand, '/w');
    expect(hub.view(withCommand, 'c1', T0)?.map((p) => p.id)).toEqual(['gemini-weekly']);
  });

  it('handles a push-only harness source without polling or warning, and still announces refills', async () => {
    const { warn } = quiet();
    const clock = fakeClock();
    const codex = def({ id: 'cx', harness: 'codex' });
    const hub = createQuotaHub({ harnessQuota: (d) => (d.harness === 'codex' ? { key: () => 'codex-home' } : undefined), clock });
    const heard: string[] = [];
    hub.subscribe((k) => heard.push(k));
    await hub.demand(codex, '/w');
    hub.busy(codex, '/w', 'c1', true);
    expect(clock.timers()).toBe(0);
    expect(warn).not.toHaveBeenCalled();
    const resetsAt = T0 + 30 * MIN;
    hub.record(codex, [{ id: 'codex-5h', remaining: 0.4, resetsAt }]);
    expect(heard).toEqual(['codex-home']);
    expect(hub.view(codex, 'c1', T0)).toEqual([{ id: 'codex-5h', remaining: 0.4, resetsAt, readAt: T0 }]);
    await clock.advance(30 * MIN + REFILL_GRACE_MS);
    expect(heard).toEqual(['codex-home', 'codex-home']);
    expect(hub.view(codex, 'c1', clock.now())?.[0]?.remaining).toBe(1);
  });
});

describe('createQuotaHub: dispose', () => {
  it('cancels every timer and every subscriber', async () => {
    const { hub, clock, heard } = agyRig(async () => ({ ok: true, output: `Gemini Models\tFive Hour Limit Remaining\t10%\t2026-11-28T01:00:00Z` }));
    await hub.demand(def(), '/w');
    hub.busy(def(), '/w', 'c1', true);
    expect(clock.timers()).toBe(2);
    hub.dispose();
    expect(clock.timers()).toBe(0);
    hub.offer(def(), [{ id: 'x', remaining: 1 }]);
    expect(heard).toHaveLength(1);
  });
});
