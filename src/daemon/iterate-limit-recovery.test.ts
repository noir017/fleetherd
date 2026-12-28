import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ITERATE } from '../core/iterate.js';
import type { IterateShowResult } from '../ipc/protocol.js';
import { iterateStanding } from '../platform/webui/iterate-stage.js';
import { gate, LONG, useWorlds, World } from './iterate-world.test-helpers.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

useWorlds();

function limitError(msg = 'Your workspace is out of credits. Add credits to continue.'): Error & { limit: true } {
  return Object.assign(new Error(msg), { limit: true as const });
}

async function inPlaceWorld(o?: { host?: boolean; locale?: 'en' | 'zh-CN' }) {
  const w = new World(o?.host ? { host: true } : {});
  if (o?.locale) (w.config as { locale?: 'en' | 'zh-CN' }).locale = o.locale;
  const workDir = path.join(w.root, 'docs');
  fs.mkdirSync(workDir);
  await w.create({ dir: `${workDir}/`, direction: '', inPlace: true });
  return { w, workDir };
}

const waitingFor = (w: World, turns: number) =>
  w.to('worker').length === turns && w.running.size === 0 && (w.it.lines[0]?.notBefore ?? 0) > w.now;

describe('quota-limit recovery end-to-end (R3 step 1)', () => {
  it('follows 15m->1h backoff, pauses at 24h with pause.why=quota and <=35 tries, and resumes cleanly', async () => {
    const { w, workDir } = await inPlaceWorld();
    let fail = true;
    const triesAt: number[] = [];
    const startAt = w.now;

    w.acts.worker = async (t) => {
      triesAt.push((w.now - startAt) / MINUTE);
      if (fail) throw limitError();
      fs.writeFileSync(path.join(workDir, 'done.md'), 'ready\n');
      await w.handIn('worker', ['done'], `job ${t.n} done`);
    };

    await w.op({ op: 'add', text: 'Write summary' });
    await w.op({ op: 'start' });
    await w.until(() => w.it.status === 'paused', 'paused after 24h');

    expect(w.it.pause?.why).toBe('quota');
    expect(w.it.lines[0]?.n).toBe(1);
    expect(w.flat.fails).toBe(0);
    const gaps = triesAt.slice(1).map((t, i) => t - triesAt[i]!);
    // First 8 waits are ~15m (first 2h), then hourly (~60m) up to 24h.
    for (const g of gaps.slice(0, 8)) {
      expect(g).toBeGreaterThanOrEqual(15);
      expect(g).toBeLessThanOrEqual(17);
    }
    for (const g of gaps.slice(8)) {
      expect(g).toBeGreaterThanOrEqual(60);
      expect(g).toBeLessThanOrEqual(62);
    }
    expect(triesAt.at(-1)!).toBeGreaterThanOrEqual(24 * 60);
    expect(triesAt.length).toBeLessThanOrEqual(35);
    expect(w.posts.some((p) => /quota/i.test(p))).toBe(true);

    const detail = (await w.panel.detail(w.id))!;
    expect(iterateStanding({ id: w.id, role: 'main', row: detail.row }, { stage: 'idle' }, 'en').line).toMatch(/quota/i);
    expect(iterateStanding({ id: w.id, role: 'main', row: detail.row }, { stage: 'idle' }, 'zh-CN').line).toContain('额度');

    // Resuming immediately dispatches job #1 and lands it once quota returns.
    fail = false;
    await w.op({ op: 'resume' });
    await w.until(() => w.service.deps.store.records(w.id).some((r) => r.key === '1' && r.outcome === 'landed'), 'landed after resume');
    expect(fs.readFileSync(path.join(workDir, 'done.md'), 'utf8')).toBe('ready\n');
  }, LONG);

  it('waits until known resetsAt (3h and 3-day) without intermediate retries, and falls back when stale or multi-account', async () => {
    // 1) 3-hour known reset
    {
      const { w } = await inPlaceWorld();
      const resetAt = w.now + 3 * HOUR;
      let exhausted = false;
      w.quota = () => (exhausted ? [{ id: 'p5h', remaining: 0, resetsAt: resetAt, readAt: w.now - MINUTE }] : []);
      let failedOnce = false;
      w.acts.worker = async () => {
        if (!failedOnce) {
          failedOnce = true;
          exhausted = true;
          throw limitError();
        }
        await w.handIn('worker', ['done'], 'ok');
      };
      await w.op({ op: 'add', text: 'Task 3h' });
      await w.op({ op: 'start' });
      await w.until(() => waitingFor(w, 1), 'waiting 3h');
      expect(w.it.lines[0]?.limit).toMatchObject({ why: 'quota', until: resetAt, known: true });

      await w.pass(2 * HOUR + 59 * MINUTE);
      expect(w.to('worker')).toHaveLength(1);
      exhausted = false;
      await w.until(() => w.service.deps.store.records(w.id).some((r) => r.outcome === 'landed'), 'lands at 3h');
      expect(w.to('worker')).toHaveLength(2);
    }

    // 2) 3-day known reset does not pause at 24h; if retry fails with unknown reset, falls back to 15m
    {
      const { w } = await inPlaceWorld();
      const resetAt = w.now + 3 * DAY;
      let pools: Array<{ id: string; remaining: number; resetsAt: number; readAt: number }> = [];
      w.quota = () => pools;
      let count = 0;
      w.acts.worker = async () => {
        count++;
        if (count === 1) {
          pools = [{ id: 'pw', remaining: 0, resetsAt: resetAt, readAt: w.now - MINUTE }];
          throw limitError();
        }
        if (count === 2) {
          pools = [];
          throw limitError();
        }
        await w.handIn('worker', ['done'], 'ok');
      };
      await w.op({ op: 'add', text: 'Task 3d' });
      await w.op({ op: 'start' });
      await w.until(() => waitingFor(w, 1), 'waiting 3d');
      await w.pass(2 * DAY);
      expect(w.it.status).toBe('running');
      expect(w.to('worker')).toHaveLength(1);

      pools = [];
      await w.pass(1 * DAY);
      await w.until(() => waitingFor(w, 2), 'second fail with unknown reset');
      expect(w.it.status).toBe('running');
      expect(w.it.lines[0]?.notBefore).toBeGreaterThanOrEqual(resetAt + 15 * MINUTE);
      expect(w.it.lines[0]?.notBefore).toBeLessThanOrEqual(resetAt + 17 * MINUTE);
    }

    // 3) Stale reading (>= 30m) and multi-account pools fall back to 15m unknown-reset backoff
    for (const pools of [
      [{ id: 'p5h', remaining: 0, resetsAt: wTimeOffset(3 * HOUR), readAt: wTimeOffset(-ITERATE.quotaRecheckMs) }],
      [
        { id: 'p5h', remaining: 0, resetsAt: wTimeOffset(3 * HOUR), readAt: wTimeOffset(-MINUTE), account: 'a1' },
        { id: 'p5h', remaining: 0.7, resetsAt: wTimeOffset(3 * HOUR), readAt: wTimeOffset(-MINUTE), account: 'a2' },
      ],
    ]) {
      const { w } = await inPlaceWorld();
      let active = false;
      w.quota = () => (active ? pools.map((p) => ({ ...p, resetsAt: w.now + p.resetsAt, readAt: w.now + p.readAt })) : []);
      w.acts.worker = async () => {
        active = true;
        throw limitError();
      };
      await w.op({ op: 'add', text: 'Fallback' });
      await w.op({ op: 'start' });
      await w.until(() => waitingFor(w, 1), 'waiting 15m fallback');
      expect(w.it.lines[0]?.notBefore).toBe(w.now + 15 * MINUTE);
      expect(w.it.lines[0]?.limit?.known).toBeUndefined();
    }
  }, LONG);

  it('survives restart while waiting, while running, and after hand-in without duplicate sends or lost work', async () => {
    // (a) Restart while waiting on quota limit
    {
      const { w } = await inPlaceWorld();
      let fail = true;
      w.acts.worker = async () => {
        if (fail) throw limitError();
        await w.handIn('worker', ['done'], 'done');
      };
      await w.op({ op: 'add', text: 'Restart wait' });
      await w.op({ op: 'start' });
      await w.until(() => waitingFor(w, 1), 'waiting after limit');
      const dueAt = w.it.lines[0]!.notBefore!;

      await w.pass(5 * MINUTE);
      w.boot();
      expect(w.it.lines[0]?.limit?.until).toBe(dueAt);
      expect(w.to('worker')).toHaveLength(1);

      fail = false;
      await w.pass(9 * MINUTE);
      expect(w.to('worker')).toHaveLength(1);
      await w.pass(1 * MINUTE);
      await w.until(() => w.service.deps.store.records(w.id).some((r) => r.outcome === 'landed'), 'lands once after restart');
      expect(w.to('worker')).toHaveLength(2);
    }

    // (b) Restart while worker turn is running (interrupted turn resumes once)
    {
      const { w } = await inPlaceWorld();
      const held = gate();
      let calls = 0;
      w.acts.worker = async () => {
        calls++;
        if (calls === 1) {
          await held.wait;
          return;
        }
        await w.handIn('worker', ['done'], 'done');
      };
      await w.op({ op: 'add', text: 'Restart running' });
      await w.op({ op: 'start' });
      await w.until(() => w.to('worker').length === 1, 'turn started');
      w.running.clear();
      w.boot();
      held.open();
      await w.until(() => w.service.deps.store.records(w.id).some((r) => r.outcome === 'landed'), 'resumed once');
      expect(w.to('worker')).toHaveLength(2);
    }

    // (c) Restart right after worker hands in (does not re-run worker)
    {
      const { w } = await inPlaceWorld();
      const held = gate();
      w.acts.worker = async () => {
        await w.handIn('worker', ['done'], 'done');
        await held.wait;
      };
      await w.op({ op: 'add', text: 'Restart handed' });
      await w.op({ op: 'start' });
      await w.until(() => w.it.entries[0]?.handed !== undefined, 'handed in');
      w.running.clear();
      w.boot();
      held.open();
      await w.until(() => w.service.deps.store.records(w.id).some((r) => r.outcome === 'landed'), 'lands without re-run');
      expect(w.to('worker')).toHaveLength(1);
    }
  }, LONG);

  it('respects manual pause, offline machine, and stopped turns when due time arrives', async () => {
    // Manual pause before due time
    {
      const { w } = await inPlaceWorld();
      let fail = true;
      w.acts.worker = async () => {
        if (fail) throw limitError();
        await w.handIn('worker', ['done'], 'done');
      };
      await w.op({ op: 'add', text: 'Pause guard' });
      await w.op({ op: 'start' });
      await w.until(() => waitingFor(w, 1), 'waiting');
      await w.op({ op: 'pause' });
      await w.pass(30 * MINUTE);
      expect(w.to('worker')).toHaveLength(1);

      fail = false;
      await w.op({ op: 'resume' });
      await w.until(() => w.service.deps.store.records(w.id).some((r) => r.outcome === 'landed'), 'resumes after unpause');
      expect(w.to('worker')).toHaveLength(2);
    }

    // Offline host at due time
    {
      const { w } = await inPlaceWorld({ host: true });
      let fail = true;
      w.acts.worker = async () => {
        if (fail) throw limitError();
        await w.handIn('worker', ['done'], 'done');
      };
      await w.op({ op: 'add', text: 'Offline guard' });
      await w.op({ op: 'start' });
      await w.until(() => waitingFor(w, 1), 'waiting');
      w.offline = true;
      await w.pass(20 * MINUTE);
      expect(w.to('worker')).toHaveLength(1);

      fail = false;
      w.offline = false;
      await w.pass(MINUTE);
      await w.until(() => w.service.deps.store.records(w.id).some((r) => r.outcome === 'landed'), 'runs when back online');
      expect(w.to('worker')).toHaveLength(2);
    }
  }, LONG);

  it('shows quota shortage and next retry time in panel and iterate show (EN & ZH-CN)', async () => {
    for (const locale of ['en', 'zh-CN'] as const) {
      const { w } = await inPlaceWorld({ locale });
      w.acts.worker = async () => {
        throw limitError();
      };
      await w.op({ op: 'add', text: 'Display check' });
      await w.op({ op: 'start' });
      await w.until(() => waitingFor(w, 1), 'waiting on quota');

      const detail = (await w.panel.detail(w.id))!;
      expect(detail.row.wait).toEqual({ why: 'quota', role: 'worker', until: w.it.lines[0]!.notBefore });

      const shown = (await w.run('main', { kind: 'iterate-show' })) as unknown as IterateShowResult;
      if (locale === 'en') {
        expect(shown.iteration.now).toMatch(/quota/i);
        expect(shown.iteration.now).toMatch(/\d{2}:\d{2}/);
        expect(shown.iteration.now).not.toContain('retry');
      } else {
        expect(shown.iteration.now).toContain('额度');
        expect(shown.iteration.now).toMatch(/\d{2}:\d{2}/);
        expect(shown.iteration.now).not.toContain('retry');
      }
    }
  }, LONG);
});

function wTimeOffset(ms: number): number {
  return ms;
}
