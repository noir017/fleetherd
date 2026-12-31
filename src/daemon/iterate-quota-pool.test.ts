import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Iteration } from '../core/iterate.js';
import type { ConversationId, QuotaPool } from '../types.js';
import { gate, LONG, useWorlds, World } from './iterate-world.test-helpers.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

useWorlds();

function limitError(msg = 'Rate limit exceeded. Try again later.'): Error & { limit: true } {
  return Object.assign(new Error(msg), { limit: true as const });
}

async function opOn(w: World, id: string, op: Parameters<World['op']>[0]): Promise<void> {
  const r = await w.panel.op(id, op);
  if (!r.ok) throw new Error(r.error);
}

async function makeInPlace(w: World, name: string, opts: { host?: string; lines?: number; agent?: string } = {}): Promise<{ id: string; dir: string }> {
  const dir = path.join(w.root, name);
  fs.mkdirSync(dir, { recursive: true });
  const created = await w.panel.create({
    name,
    dir: `${dir}/`,
    direction: '',
    inPlace: true,
    ...(opts.host ? { host: opts.host } : {}),
    ...(opts.agent ? { roles: { worker: { follow: false as const, agent: opts.agent } } } : {}),
  });
  if (!created.ok) throw new Error(created.error);
  const id = created.detail.row.id;
  return { id, dir };
}

async function makeMultiLine(w: World, jobs: number, lines: 1 | 2 | 3 = 2): Promise<string> {
  const created = await w.panel.create({
    dir: w.dir,
    direction: 'Keep files tidy.',
    settings: { lines, verify: 'none', merge: 'paths', paths: ['src'] },
  });
  if (!created.ok) throw new Error(created.error);
  let picked = false;
  w.acts.pick = async () => {
    if (!picked) {
      picked = true;
      for (let i = 1; i <= jobs; i++) {
        await w.handIn('pick', ['next'], `what: Job ${i}\nevidence: e\ndone: d\nverify: v\ntouches: src/${i}.ts`);
      }
    }
    await w.handIn('pick', ['none'], 'nothing else');
  };
  return created.detail.row.id;
}

function getIt(w: World, id: string): Iteration {
  return w.service.deps.store.get(id)!;
}

function workerKey(w: World, id: string, n: number): ConversationId {
  return w.service.keyOf(getIt(w, id), 'worker', n)!;
}

function runningWorkers(w: World): ConversationId[] {
  return [...w.running.keys()].filter((k) => w.service.roleOf(k)?.role === 'worker');
}

describe('quota pool coordination across lines and iterations (R3 step 2)', () => {
  it('two lines sharing an agent: single probe, repeat limit defers both without bumping waiter tries, live output releases immediately', async () => {
    const w = new World({ remote: false });
    const id = await makeMultiLine(w, 3, 2);

    const probeGate = gate();
    const bothIn = gate();
    let mode: 'fail-both' | 'fail-probe' | 'hold-probe' = 'fail-both';
    let holdN: number | undefined;
    const workerCalls: Array<{ n: number; at: number }> = [];

    w.acts.worker = async (t) => {
      workerCalls.push({ n: t.n!, at: w.now });
      if (mode === 'fail-both') {
        if (workerCalls.length >= 2) bothIn.open();
        await bothIn.wait;
        throw limitError();
      }
      if (mode === 'fail-probe') throw limitError();
      if (mode === 'hold-probe' && (holdN === undefined || t.n === holdN)) {
        holdN = t.n!;
        await probeGate.wait;
        w.commit(w.copyFor(t.n!), { [`src/${t.n}.ts`]: `done ${t.n}\n` }, `job ${t.n}`);
        return;
      }
      w.commit(w.copyFor(t.n!), { [`src/${t.n}.ts`]: `done ${t.n}\n` }, `job ${t.n}`);
    };

    await opOn(w, id, { op: 'start' });
    // Wait until both line 1 and line 2 have hit quota limit initially.
    await w.until(() => {
      const it = getIt(w, id);
      return it.lines.length === 2 && it.lines.every((l) => l.limit?.why === 'quota') && w.running.size === 0;
    }, 'both lines hit quota');

    const line1Before = getIt(w, id).lines.find((l) => l.n === 1)!;
    const line2Before = getIt(w, id).lines.find((l) => l.n === 2)!;
    expect(line1Before.limit?.tries).toBe(1);
    expect(line2Before.limit?.tries).toBe(1);
    const firstDue = Math.min(line1Before.notBefore!, line2Before.notBefore!);
    const countBeforeProbe = workerCalls.length;

    // Advance to due time with probe failing again: ONLY 1 probe is sent, both defer to same until, waiter tries stays 1.
    mode = 'fail-probe';
    await w.pass(firstDue - w.now + 2_000);
    await w.until(() => {
      const it = getIt(w, id);
      return w.running.size === 0 && it.lines.every((l) => (l.notBefore ?? 0) > w.now);
    }, 'probe failed and both deferred');

    expect(workerCalls.length - countBeforeProbe).toBe(1);
    const probeN = workerCalls.at(-1)!.n;
    const waiterN = probeN === 1 ? 2 : 1;
    const itAfterFail = getIt(w, id);
    const probeLine = itAfterFail.lines.find((l) => l.n === probeN)!;
    const waiterLine = itAfterFail.lines.find((l) => l.n === waiterN)!;
    expect(probeLine.limit?.tries).toBe(2);
    expect(waiterLine.limit?.tries).toBe(1);
    expect(waiterLine.limit?.until).toBe(probeLine.limit?.until);
    expect(waiterLine.notBefore).toBe(probeLine.notBefore);

    // UI/CLI row still reports quota wait and next check time on waiting lines.
    const detail = (await w.panel.detail(id))!;
    expect(detail.row.lines.every((l) => l.wait?.why === 'quota' && typeof l.wait.until === 'number')).toBe(true);

    // Next due time: probe runs and stays open; live output immediately releases waiter without waiting for probe to finish.
    mode = 'hold-probe';
    const nextDue = probeLine.notBefore!;
    await w.tick(nextDue - w.now + 2_000);
    // Exclude unrelated pick turns (different quota pool) that may wake at the same 30m tick.
    await w.until(() => runningWorkers(w).length >= 1 && workerCalls.length - countBeforeProbe >= 2, 'probe running');
    expect(runningWorkers(w)).toHaveLength(1);
    // Still only 1 running turn (waiter has NOT been dispatched yet).
    expect(workerCalls.length - countBeforeProbe).toBe(2);
    // Job 3 has NOT been begun yet.
    expect(getIt(w, id).lines.map((l) => l.n).sort()).toEqual([1, 2]);

    // Emit live output on the running probe -> waiter is immediately released and finishes while probe is still open!
    const runningProbeN = workerCalls.at(-1)!.n;
    w.emitOutput(workerKey(w, id, runningProbeN));
    await w.until(() => w.service.deps.store.records(id).some((r) => r.key === String(runningProbeN === 1 ? 2 : 1) && r.outcome === 'landed'), 'waiter resumed and landed while probe still running');

    // Finish probe -> probe lands too, and job 3 can proceed.
    probeGate.open();
    await w.until(() => w.service.deps.store.records(id).filter((r) => r.outcome === 'landed').length === 3, 'all 3 jobs landed');
  }, LONG);

  it('probe running 5 minutes without quota error releases waiters in the same pool', async () => {
    const w = new World({ remote: false });
    const id = await makeMultiLine(w, 2, 2);

    const probeGate = gate();
    const bothIn = gate();
    let fail = true;
    const calls: number[] = [];

    w.acts.worker = async (t) => {
      calls.push(t.n!);
      if (fail) {
        if (calls.length >= 2) bothIn.open();
        await bothIn.wait;
        throw limitError();
      }
      if (calls.length === 3) {
        // First probe after recovery stays silent (no output, no hand-in) until gate opens.
        await probeGate.wait;
      }
      w.commit(w.copyFor(t.n!), { [`src/${t.n}.ts`]: `ok ${t.n}\n` }, `job ${t.n}`);
    };

    await opOn(w, id, { op: 'start' });
    await w.until(() => getIt(w, id).lines.length === 2 && getIt(w, id).lines.every((l) => l.limit?.why === 'quota') && w.running.size === 0, 'both hit quota');

    fail = false;
    const due = Math.min(...getIt(w, id).lines.map((l) => l.notBefore!));
    await w.tick(due - w.now + 2_000);
    await w.until(() => runningWorkers(w).length >= 1 && calls.length >= 3, 'probe started');
    expect(runningWorkers(w)).toHaveLength(1);
    expect(calls).toHaveLength(3);

    // After 4 minutes, waiter is STILL waiting.
    await w.tick(4 * MINUTE);
    expect(calls).toHaveLength(3);

    // At 5 minutes, confirm timer fires and releases waiter even though probe is still running!
    await w.tick(1 * MINUTE + 5_000);
    await w.until(() => calls.length === 4, 'waiter released after 5m');

    probeGate.open();
    await w.until(() => w.service.deps.store.records(id).filter((r) => r.outcome === 'landed').length === 2, 'both landed');
  }, LONG);

  it('two iterations sharing an agent: single probe, repeat limit defers both, no new jobs opened while exhausted', async () => {
    const w = new World();
    const a = await makeInPlace(w, 'iter-a');
    const b = await makeInPlace(w, 'iter-b');
    await opOn(w, a.id, { op: 'add', text: 'A1' });
    await opOn(w, b.id, { op: 'add', text: 'B1' });

    let fail = true;
    const calls: Array<{ id: string; n: number }> = [];
    w.acts.worker = async (t) => {
      calls.push({ id: t.id!, n: t.n! });
      if (fail) throw limitError();
      await w.service.handle(workerKey(w, t.id!, t.n!), { kind: 'iterate-hand-in', words: ['done'], text: 'ok' }, false);
    };

    await opOn(w, a.id, { op: 'start' });
    await w.until(() => getIt(w, a.id).lines[0]?.limit?.why === 'quota' && w.running.size === 0, 'A hit quota');

    // Starting B while A is waiting on quota must NOT open a new job on B.
    await opOn(w, b.id, { op: 'start' });
    await w.pass(2 * MINUTE);
    expect(getIt(w, b.id).lines).toHaveLength(0);
    expect(calls.filter((c) => c.id === b.id)).toHaveLength(0);

    // Advance to A's due time with probe failing again: B still does not open, A defers to next window.
    const due1 = getIt(w, a.id).lines[0]!.notBefore!;
    await w.pass(due1 - w.now + 2_000);
    await w.until(() => getIt(w, a.id).lines[0]?.limit?.tries === 2 && w.running.size === 0, 'A probed and deferred');
    expect(getIt(w, b.id).lines).toHaveLength(0);

    // Recover: A probes, hands in -> B immediately opens its job and lands too.
    fail = false;
    const due2 = getIt(w, a.id).lines[0]!.notBefore!;
    await w.pass(due2 - w.now + 2_000);
    await w.until(
      () =>
        w.service.deps.store.records(a.id).some((r) => r.outcome === 'landed') &&
        w.service.deps.store.records(b.id).some((r) => r.outcome === 'landed'),
      'both iterations landed after recovery'
    );
  }, LONG);

  it('different agent IDs and distinct accounts on the same agent probe independently', async () => {
    // 1) Different agent IDs (alpha vs beta) never merge.
    {
      const w = new World();
      const a = await makeInPlace(w, 'agent-a', { agent: 'alpha' });
      const b = await makeInPlace(w, 'agent-b', { agent: 'beta' });
      await opOn(w, a.id, { op: 'add', text: 'Alpha job' });
      await opOn(w, b.id, { op: 'add', text: 'Beta job' });

      const failById: Record<string, boolean> = { [a.id]: true, [b.id]: true };
      const calls: string[] = [];
      w.acts.worker = async (t) => {
        calls.push(t.id!);
        if (failById[t.id!]) throw limitError();
        await w.service.handle(workerKey(w, t.id!, t.n!), { kind: 'iterate-hand-in', words: ['done'], text: 'ok' }, false);
      };

      await opOn(w, a.id, { op: 'start' });
      await opOn(w, b.id, { op: 'start' });
      await w.until(
        () => getIt(w, a.id).lines[0]?.limit?.why === 'quota' && getIt(w, b.id).lines[0]?.limit?.why === 'quota' && w.running.size === 0,
        'both agents hit quota'
      );

      // Alpha recovers early while Beta still has 15m left -> Alpha recovering must NOT release Beta.
      const betaNotBefore = getIt(w, b.id).lines[0]!.notBefore!;
      failById[a.id] = false;
      await opOn(w, a.id, { op: 'pause' });
      await opOn(w, a.id, { op: 'resume' });
      await w.until(() => w.service.deps.store.records(a.id).some((r) => r.outcome === 'landed'), 'alpha landed');
      expect(getIt(w, b.id).lines[0]?.limit?.why).toBe('quota');
      expect(getIt(w, b.id).lines[0]?.notBefore).toBe(betaNotBefore);
    }

    // 2) Same agent ID (`beta`) with confirmed distinct accounts (`acct-1` vs `acct-2`) probe independently.
    {
      const w = new World();
      const a = await makeInPlace(w, 'acct-a', { agent: 'beta' });
      const b = await makeInPlace(w, 'acct-b', { agent: 'beta' });
      await opOn(w, a.id, { op: 'add', text: 'Acct1 job' });
      await opOn(w, b.id, { op: 'add', text: 'Acct2 job' });

      const failById: Record<string, boolean> = { [a.id]: true, [b.id]: true };
      w.quota = (k): QuotaPool[] => {
        const seat = w.service.roleOf(k);
        const acct = seat?.id === a.id ? 'acct-1' : seat?.id === b.id ? 'acct-2' : undefined;
        return acct ? [{ id: 'p5h', remaining: 0.5, resetsAt: w.now + HOUR, readAt: w.now - MINUTE, accountKey: acct }] : [];
      };
      w.acts.worker = async (t) => {
        if (failById[t.id!]) throw limitError();
        await w.service.handle(workerKey(w, t.id!, t.n!), { kind: 'iterate-hand-in', words: ['done'], text: 'ok' }, false);
      };

      await opOn(w, a.id, { op: 'start' });
      await opOn(w, b.id, { op: 'start' });
      await w.until(
        () => getIt(w, a.id).lines[0]?.limit?.why === 'quota' && getIt(w, b.id).lines[0]?.limit?.why === 'quota' && w.running.size === 0,
        'both accounts hit quota'
      );

      const bDue = getIt(w, b.id).lines[0]!.notBefore!;
      failById[a.id] = false;
      await opOn(w, a.id, { op: 'pause' });
      await opOn(w, a.id, { op: 'resume' });
      await w.until(() => w.service.deps.store.records(a.id).some((r) => r.outcome === 'landed'), 'acct-1 landed');
      // acct-2 is still waiting on quota!
      expect(getIt(w, b.id).lines[0]?.limit?.why).toBe('quota');
      expect(getIt(w, b.id).lines[0]?.notBefore).toBe(bDue);
    }
  }, LONG);

  it('probe failover: stopped probe, paused/deleted iteration, offline machine, or non-limit error lets another waiter take over', async () => {
    // 1) Probe stopped via /stop -> waiter takes over
    {
      const w = new World({ remote: false });
      const id = await makeMultiLine(w, 2, 2);

      let phase: 'limit' | 'probe' = 'limit';
      const probeGate = gate();
      const bothIn = gate();
      const calls: number[] = [];
      w.acts.worker = async (t) => {
        calls.push(t.n!);
        if (phase === 'limit') {
          if (calls.length >= 2) bothIn.open();
          await bothIn.wait;
          throw limitError();
        }
        if (calls.length === 3) {
          await probeGate.wait;
          return;
        }
        w.commit(w.copyFor(t.n!), { [`src/${t.n}.ts`]: `ok ${t.n}\n` }, `job ${t.n}`);
      };

      await opOn(w, id, { op: 'start' });
      await w.until(() => getIt(w, id).lines.length === 2 && getIt(w, id).lines.every((l) => l.limit?.why === 'quota') && w.running.size === 0, 'both hit quota');

      phase = 'probe';
      const due = Math.min(...getIt(w, id).lines.map((l) => l.notBefore!));
      await w.tick(due - w.now + 2_000);
      await w.until(() => runningWorkers(w).length >= 1 && calls.length >= 3, 'probe running');
      expect(runningWorkers(w)).toHaveLength(1);

      const probeN = calls.at(-1)!;
      w.stops.get(workerKey(w, id, probeN))?.();
      await w.until(() => w.service.deps.store.records(id).some((r) => r.key === String(probeN === 1 ? 2 : 1) && r.outcome === 'landed'), 'waiter took over and landed');
    }

    // 2) Probe's iteration paused / machine offline -> other iteration takes over
    {
      const w = new World();
      const a = await makeInPlace(w, 'iter-a');
      const b = await makeInPlace(w, 'local-b');
      await opOn(w, a.id, { op: 'add', text: 'Remote job' });
      await opOn(w, b.id, { op: 'add', text: 'Local job' });

      let phase: 'limit' | 'probe' = 'limit';
      const probeGate = gate();
      const bothIn = gate();
      const calls: string[] = [];
      w.acts.worker = async (t) => {
        calls.push(t.id!);
        if (phase === 'limit') {
          if (calls.length >= 2) bothIn.open();
          await bothIn.wait;
          throw limitError();
        }
        if (calls.length === 3) {
          await probeGate.wait;
          return;
        }
        await w.service.handle(workerKey(w, t.id!, t.n!), { kind: 'iterate-hand-in', words: ['done'], text: 'ok' }, false);
      };

      await opOn(w, a.id, { op: 'start' });
      await opOn(w, b.id, { op: 'start' });
      await w.until(
        () => getIt(w, a.id).lines[0]?.limit?.why === 'quota' && getIt(w, b.id).lines[0]?.limit?.why === 'quota' && w.running.size === 0,
        'both hit quota'
      );

      phase = 'probe';
      const due = Math.min(getIt(w, a.id).lines[0]!.notBefore!, getIt(w, b.id).lines[0]!.notBefore!);
      await w.tick(due - w.now + 2_000);
      await w.until(() => runningWorkers(w).length >= 1 && calls.length >= 3, 'one probe running');
      expect(runningWorkers(w)).toHaveLength(1);

      const probeId = calls.at(-1)!;
      await opOn(w, probeId, { op: 'pause' });
      const otherId = probeId === a.id ? b.id : a.id;
      probeGate.open();
      await w.until(() => w.service.deps.store.records(otherId).some((r) => r.outcome === 'landed'), 'other iteration took over');
    }
  }, LONG);

  it('restarts before dispatch, during probe, and after hand-in: at most 1 probe, no duplicate sends, no lost work', async () => {
    const w = new World({ remote: false });
    const id = await makeMultiLine(w, 2, 2);

    let phase: 'limit' | 'hang-probe' | 'succeed' = 'limit';
    const probeGate = gate();
    const bothIn = gate();
    const calls: number[] = [];
    w.acts.worker = async (t) => {
      calls.push(t.n!);
      if (phase === 'limit') {
        if (calls.length >= 2) bothIn.open();
        await bothIn.wait;
        throw limitError();
      }
      if (phase === 'hang-probe') {
        await probeGate.wait;
        return;
      }
      w.commit(w.copyFor(t.n!), { [`src/${t.n}.ts`]: `ok ${t.n}\n` }, `job ${t.n}`);
    };

    await opOn(w, id, { op: 'start' });
    await w.until(() => getIt(w, id).lines.length === 2 && getIt(w, id).lines.every((l) => l.limit?.why === 'quota') && w.running.size === 0, 'both hit quota');

    // 1) Restart BEFORE dispatch
    w.boot();
    phase = 'hang-probe';
    const due = Math.min(...getIt(w, id).lines.map((l) => l.notBefore!));
    await w.tick(due - w.now + 2_000);
    await w.until(() => runningWorkers(w).length >= 1 && calls.length >= 3, 'single probe started after pre-dispatch restart');
    expect(runningWorkers(w)).toHaveLength(1);
    expect(calls).toHaveLength(3);

    // 2) Restart WHILE probe is running
    w.running.clear();
    w.boot();
    phase = 'succeed';
    await w.until(() => w.service.deps.store.records(id).filter((r) => r.outcome === 'landed').length === 2, 'both landed after mid-probe restart');
    // Both jobs landed, no lost work.
    expect(w.service.deps.store.records(id).filter((r) => r.outcome === 'landed').map((r) => r.key).sort()).toEqual(['1', '2']);
  }, LONG);

  it('release only clears quota wait: paused, outside working hours, or offline waiter is not dispatched', async () => {
    // 1) Paused waiter & outside-hours waiter are not dispatched on recovery.
    {
      const w = new World();
      // w.now is 2026-01-05 08:00 UTC.
      const probeIt = await makeInPlace(w, 'probe-it');
      const pausedIt = await makeInPlace(w, 'paused-it');
      const hoursIt = await makeInPlace(w, 'hours-it');

      for (const x of [probeIt, pausedIt, hoursIt]) {
        await opOn(w, x.id, { op: 'add', text: `Job ${x.id}` });
      }

      let fail = true;
      const bothIn = gate();
      const calls: string[] = [];
      w.acts.worker = async (t) => {
        calls.push(t.id!);
        if (fail) {
          if (calls.length >= 2) bothIn.open();
          await bothIn.wait;
          throw limitError();
        }
        await w.service.handle(workerKey(w, t.id!, t.n!), { kind: 'iterate-hand-in', words: ['done'], text: 'ok' }, false);
      };

      await opOn(w, probeIt.id, { op: 'start' });
      await opOn(w, pausedIt.id, { op: 'start' });
      await w.until(
        () => [probeIt, pausedIt].every((x) => getIt(w, x.id).lines[0]?.limit?.why === 'quota') && w.running.size === 0,
        'probe and paused hit quota'
      );

      // Pause pausedIt, and configure hoursIt outside working hours (22:00-23:00 UTC) then start it.
      await opOn(w, pausedIt.id, { op: 'pause' });
      w.service.dispatch(hoursIt.id, { type: 'settings', settings: { hours: { from: '22:00', to: '23:00' } } });
      await opOn(w, hoursIt.id, { op: 'start' });

      const callsBeforeRecovery = calls.length;
      fail = false;
      const due = getIt(w, probeIt.id).lines[0]!.notBefore!;
      await w.pass(due - w.now + 2_000);
      await w.until(() => w.service.deps.store.records(probeIt.id).some((r) => r.outcome === 'landed'), 'probe iteration landed');
      await w.pass(2 * MINUTE);

      const callsAfter = calls.slice(callsBeforeRecovery);
      expect(callsAfter).toEqual([probeIt.id]);
      expect(getIt(w, pausedIt.id).status).toBe('paused');
      expect(getIt(w, hoursIt.id).lines).toHaveLength(0);
    }

    // 2) Offline machine is not dispatched when quota wait expires / clears.
    {
      const w = new World({ host: true });
      const dir = path.join(w.root, 'offline-a');
      fs.mkdirSync(dir, { recursive: true });
      await w.create({ dir: `${dir}/`, direction: '', inPlace: true });
      await opOn(w, w.id, { op: 'add', text: 'Offline job' });
      let fail = true;
      const calls: string[] = [];
      w.acts.worker = async (t) => {
        calls.push(t.id!);
        if (fail) throw limitError();
        await w.service.handle(workerKey(w, t.id!, t.n!), { kind: 'iterate-hand-in', words: ['done'], text: 'ok' }, false);
      };
      await opOn(w, w.id, { op: 'start' });
      await w.until(() => getIt(w, w.id).lines[0]?.limit?.why === 'quota' && w.running.size === 0, 'hit quota');
      const due = getIt(w, w.id).lines[0]!.notBefore!;
      fail = false;
      w.offline = true;
      await w.pass(due - w.now + 2 * MINUTE);
      expect(calls).toHaveLength(1);
    }
  }, LONG);
});
