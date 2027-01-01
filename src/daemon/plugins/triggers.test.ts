import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createPluginCapabilityRegistry } from './capabilities.js';
import { PluginEventBus, type PluginEvent, type PluginEventSession } from './events.js';
import { PROTOCOL_ERROR_CODES } from './protocol.js';
import { PluginRpcError } from './rpc.js';
import {
  PluginTriggerManager,
  TRIGGERS_EVENT_SOURCE,
  TRIGGERS_MANAGE_CAPABILITY,
  TRIGGERS_METHODS,
  TRIGGER_EVENT_TYPES,
  registerTriggersManageCapability,
  type PluginTriggerClock,
  type PluginTriggerFiredEventData,
} from './triggers.js';

interface FakeTimer {
  id: number;
  at: number;
  fn: () => void;
  cancelled: boolean;
}

class FakeClock implements PluginTriggerClock {
  private current: number;
  private nextId = 1;
  private timers: FakeTimer[] = [];

  constructor(startIso: string) {
    this.current = Date.parse(startIso);
  }

  now(): number {
    return this.current;
  }

  get activeTimerCount(): number {
    return this.timers.filter((t) => !t.cancelled).length;
  }

  schedule(fn: () => void, ms: number): () => void {
    const timer: FakeTimer = {
      id: this.nextId++,
      at: this.current + Math.max(0, ms),
      fn,
      cancelled: false,
    };
    this.timers.push(timer);
    return () => {
      timer.cancelled = true;
    };
  }

  advance(ms: number): void {
    const target = this.current + ms;
    while (true) {
      this.timers = this.timers.filter((t) => !t.cancelled);
      this.timers.sort((a, b) => a.at - b.at || a.id - b.id);
      const next = this.timers[0];
      if (!next || next.at > target) break;
      this.timers.shift();
      this.current = next.at;
      next.fn();
    }
    this.current = target;
  }

  jumpTo(iso: string): void {
    const target = Date.parse(iso);
    if (target < this.current) throw new Error('cannot jump backwards');
    this.current = target;
  }
}

function makeFakeSession(pluginId: string): {
  session: PluginEventSession;
  delivered: PluginEvent[];
} {
  const delivered: PluginEvent[] = [];
  const session: PluginEventSession = {
    pluginId,
    closed: false,
    async request<TResult>(method: string, params?: Record<string, unknown>): Promise<TResult> {
      if (method === 'events.deliver' && params && Array.isArray(params.events)) {
        delivered.push(...(params.events as PluginEvent[]));
      }
      return {} as TResult;
    },
  };
  return { session, delivered };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
}

describe('PluginTriggerManager (C07)', () => {
  const tmpDirs: string[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-triggers-'));
    tmpDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fires cron and one-shot triggers autonomously without human clicks', async () => {
    const dir = makeTempDir();
    const clock = new FakeClock('2026-12-28T02:55:00.000Z');
    const eventBus = new PluginEventBus({ clock });
    const manager = new PluginTriggerManager({
      baseDir: dir,
      eventBus,
      isPluginEnabled: () => true,
      isPluginReady: () => true,
      clock,
      defaultTz: 'UTC',
    });

    const { session, delivered } = makeFakeSession('nightly-plugin');
    await eventBus.subscribe(session, { source: TRIGGERS_EVENT_SOURCE });
    manager.start();

    const cronRes = manager.upsertTrigger('nightly-plugin', {
      key: 'sweep',
      cron: '0 3 * * *',
      tz: 'UTC',
      payload: { kind: 'full' },
    });
    expect(cronRes.created).toBe(true);
    expect(cronRes.trigger.nextPlannedAt).toBe('2026-12-28T03:00:00.000Z');

    const oneShotRes = manager.upsertTrigger('nightly-plugin', {
      key: 'once',
      at: '2026-12-28T02:58:00Z',
      payload: { step: 1 },
    });
    expect(oneShotRes.trigger.state).toBe('active');

    clock.advance(3 * 60_000); // 02:58
    await flushMicrotasks();
    expect(delivered).toHaveLength(1);
    const first = delivered[0]!.data as PluginTriggerFiredEventData;
    expect(first.key).toBe('once');
    expect(first.oneShot).toBe(true);
    expect(first.payload).toEqual({ step: 1 });
    expect(manager.getTrigger('nightly-plugin', { key: 'once' }).state).toBe('done');

    clock.advance(2 * 60_000); // 03:00
    await flushMicrotasks();
    expect(delivered).toHaveLength(2);
    const second = delivered[1]!.data as PluginTriggerFiredEventData;
    expect(second.key).toBe('sweep');
    expect(second.oneShot).toBe(false);
    expect(second.plannedAt).toBe('2026-12-28T03:00:00.000Z');
    expect(delivered[1]!.type).toBe(TRIGGER_EVENT_TYPES.fired);

    // One-shot never fires again; cron waits until next day.
    clock.advance(60 * 60_000); // 04:00
    await flushMicrotasks();
    expect(delivered).toHaveLength(2);

    manager.stop();
  });

  it('catches up once on restart within grace, skips when past grace, and never duplicates', async () => {
    const dir = makeTempDir();
    const clock1 = new FakeClock('2026-12-28T02:55:00.000Z');
    const bus1 = new PluginEventBus({ clock: clock1 });
    const mgr1 = new PluginTriggerManager({
      baseDir: dir,
      eventBus: bus1,
      isPluginEnabled: () => true,
      isPluginReady: () => true,
      clock: clock1,
      defaultTz: 'UTC',
    });
    mgr1.start();
    mgr1.upsertTrigger('p1', { key: 'catchup', cron: '0 3 * * *', tz: 'UTC', graceMs: 30 * 60_000 });
    mgr1.upsertTrigger('p1', { key: 'skip-zero', cron: '0 3 * * *', tz: 'UTC', graceMs: 0 });
    mgr1.stop();

    // Gateway restarts at 03:10 (10 min after 03:00): catchup fires once, skip-zero is missed.
    const clock2 = new FakeClock('2026-12-28T03:10:00.000Z');
    const bus2 = new PluginEventBus({ clock: clock2 });
    const mgr2 = new PluginTriggerManager({
      baseDir: dir,
      eventBus: bus2,
      isPluginEnabled: () => true,
      isPluginReady: () => true,
      clock: clock2,
      defaultTz: 'UTC',
    });
    const { session: s2, delivered: d2 } = makeFakeSession('p1');
    await bus2.subscribe(s2, { source: TRIGGERS_EVENT_SOURCE });
    mgr2.start();
    await flushMicrotasks();

    expect(d2).toHaveLength(1);
    const ev = d2[0]!.data as PluginTriggerFiredEventData;
    expect(ev.key).toBe('catchup');
    expect(ev.plannedAt).toBe('2026-12-28T03:00:00.000Z');
    expect(ev.lateMs).toBe(10 * 60_000);
    expect(mgr2.getTrigger('p1', { key: 'skip-zero' }).lastStatus).toBe('missed');
    mgr2.stop();

    // Gateway restarts again at 03:15: must NOT fire catchup a second time.
    const clock3 = new FakeClock('2026-12-28T03:15:00.000Z');
    const bus3 = new PluginEventBus({ clock: clock3 });
    const mgr3 = new PluginTriggerManager({
      baseDir: dir,
      eventBus: bus3,
      isPluginEnabled: () => true,
      isPluginReady: () => true,
      clock: clock3,
      defaultTz: 'UTC',
    });
    const { session: s3, delivered: d3 } = makeFakeSession('p1');
    await bus3.subscribe(s3, { source: TRIGGERS_EVENT_SOURCE });
    mgr3.start();
    await flushMicrotasks();
    expect(d3).toHaveLength(0);
    expect(mgr3.getTrigger('p1', { key: 'catchup' }).fireCount).toBe(1);
    mgr3.stop();
  });

  it('holds due slot while enabled plugin is starting, and never fires for disabled/uninstalled plugin', async () => {
    const dir = makeTempDir();
    const clock = new FakeClock('2026-12-28T02:55:00.000Z');
    const eventBus = new PluginEventBus({ clock });
    let enabled = true;
    let ready = false;

    const manager = new PluginTriggerManager({
      baseDir: dir,
      eventBus,
      isPluginEnabled: (id) => id === 'p-transient' && enabled,
      isPluginReady: (id) => id === 'p-transient' && ready,
      clock,
      defaultTz: 'UTC',
    });
    manager.start();

    manager.upsertTrigger('p-transient', { key: 'k1', cron: '0 3 * * *', tz: 'UTC' });
    manager.upsertTrigger('p-uninstalled', { key: 'k2', cron: '0 3 * * *', tz: 'UTC' });

    // Cross 03:00 while p-transient is enabled but restarting, and p-uninstalled is disabled/uninstalled.
    clock.advance(6 * 60_000); // 03:01
    await flushMicrotasks();
    expect(manager.getTrigger('p-transient', { key: 'k1' }).fireCount).toBe(0);
    expect(manager.getTrigger('p-uninstalled', { key: 'k2' }).lastStatus).toBe('skipped_unavailable');
    expect(manager.getTrigger('p-uninstalled', { key: 'k2' }).fireCount).toBe(0);

    // p-transient finishes handshake at 03:04 -> fires once for 03:00 slot.
    const { session, delivered } = makeFakeSession('p-transient');
    await eventBus.subscribe(session, { source: TRIGGERS_EVENT_SOURCE });
    clock.advance(3 * 60_000); // 03:04
    ready = true;
    manager.onPluginReady('p-transient');
    await flushMicrotasks();

    expect(delivered).toHaveLength(1);
    expect((delivered[0]!.data as PluginTriggerFiredEventData).plannedAt).toBe('2026-12-28T03:00:00.000Z');

    // Now disable p-transient before next day's 03:00: must not fire.
    enabled = false;
    ready = false;
    clock.advance(24 * 60 * 60_000);
    await flushMicrotasks();
    expect(delivered).toHaveLength(1);
    expect(manager.getTrigger('p-transient', { key: 'k1' }).lastStatus).toBe('skipped_unavailable');
    manager.stop();
  });

  it('honors pause, resume (no replay of paused slots), and delete cancellation semantics', async () => {
    const dir = makeTempDir();
    const clock = new FakeClock('2026-12-28T00:00:00.000Z');
    const eventBus = new PluginEventBus({ clock });
    const manager = new PluginTriggerManager({
      baseDir: dir,
      eventBus,
      isPluginEnabled: () => true,
      isPluginReady: () => true,
      clock,
      defaultTz: 'UTC',
    });
    const { session, delivered } = makeFakeSession('p1');
    await eventBus.subscribe(session, { source: TRIGGERS_EVENT_SOURCE });
    manager.start();

    manager.upsertTrigger('p1', { key: 'hourly', cron: '0 * * * *', tz: 'UTC' });
    manager.upsertTrigger('p1', { key: 'cancel-me', cron: '30 * * * *', tz: 'UTC' });

    manager.pauseTrigger('p1', { key: 'hourly' });
    expect(manager.deleteTrigger('p1', { key: 'cancel-me' }).deleted).toBe(true);

    // Advance 2 hours while hourly is paused and cancel-me is deleted.
    clock.advance(2 * 60 * 60_000 + 10 * 60_000); // 02:10
    await flushMicrotasks();
    expect(delivered).toHaveLength(0);

    // Resume at 02:10 -> must NOT replay 01:00 or 02:00; next fire is 03:00.
    const resumed = manager.resumeTrigger('p1', { key: 'hourly' });
    expect(resumed.nextPlannedAt).toBe('2026-12-28T03:00:00.000Z');
    await flushMicrotasks();
    expect(delivered).toHaveLength(0);

    clock.advance(50 * 60_000); // 03:00
    await flushMicrotasks();
    expect(delivered).toHaveLength(1);
    expect((delivered[0]!.data as PluginTriggerFiredEventData).plannedAt).toBe('2026-12-28T03:00:00.000Z');
    manager.stop();
  });

  it('rejects arbitrary gateway command fields and enforces strict cross-plugin isolation', async () => {
    const dir = makeTempDir();
    const clock = new FakeClock('2026-12-28T00:00:00.000Z');
    const eventBus = new PluginEventBus({ clock });
    const manager = new PluginTriggerManager({
      baseDir: dir,
      eventBus,
      isPluginEnabled: () => true,
      isPluginReady: () => true,
      clock,
      defaultTz: 'UTC',
    });
    const registry = createPluginCapabilityRegistry({
      operations: {
        run: (_input, execute) => Promise.resolve(execute()),
      },
    });
    registerTriggersManageCapability(registry, manager);
    const resolved = registry.resolveForManifest({
      capabilities: { required: [TRIGGERS_MANAGE_CAPABILITY], optional: [] },
    });

    const upsert = resolved.methods[TRIGGERS_METHODS.upsert]!.handler;
    const signal = new AbortController().signal;
    const grantedCapabilities = new Set([TRIGGERS_MANAGE_CAPABILITY]);
    const ctxP1 = { pluginId: 'p1', requestId: 'r1', grantedCapabilities, signal };
    const ctxP2 = { pluginId: 'p2', requestId: 'r2', grantedCapabilities, signal };

    let opSeq = 1;
    for (const forbidden of [
      { bash: 'rm -rf /' },
      { command: 'echo hi' },
      { prompt: 'run shell' },
      { agentId: 'claude' },
      { host: 'prod' },
    ]) {
      await expect(
        Promise.resolve().then(() =>
          upsert({ operationId: `op-bad-${opSeq++}`, key: 'bad', cron: '0 * * * *', ...forbidden }, ctxP1)
        )
      ).rejects.toMatchObject({
        code: PROTOCOL_ERROR_CODES.INVALID_PARAMS,
      });
    }

    const created = (await upsert(
      { operationId: 'op-mine-1', key: 'mine', cron: '0 1 * * *', tz: 'UTC' },
      ctxP1
    )) as {
      trigger: { triggerId: string };
    };

    const getMethod = resolved.methods[TRIGGERS_METHODS.get]!.handler;
    const deleteMethod = resolved.methods[TRIGGERS_METHODS.delete]!.handler;
    await expect(
      Promise.resolve().then(() => getMethod({ triggerId: created.trigger.triggerId }, ctxP2))
    ).rejects.toThrowError(PluginRpcError);
    await expect(
      Promise.resolve().then(() =>
        deleteMethod({ operationId: 'op-del-x', triggerId: created.trigger.triggerId }, ctxP2)
      )
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
    });

    // Event delivery isolation: p2 subscribes to gateway.triggers and must NOT receive p1's events.
    const { session: s1, delivered: d1 } = makeFakeSession('p1');
    const { session: s2, delivered: d2 } = makeFakeSession('p2');
    await eventBus.subscribe(s1, { source: TRIGGERS_EVENT_SOURCE });
    await eventBus.subscribe(s2, { source: TRIGGERS_EVENT_SOURCE });
    manager.start();

    clock.advance(60 * 60_000); // 01:00
    await flushMicrotasks();
    expect(d1).toHaveLength(1);
    expect(d2).toHaveLength(0);
    manager.stop();
  });

  it('leaves zero timers when idle, after pause/delete/one-shot completion, and after stop', async () => {
    const baseDir = makeTempDir();
    const clock = new FakeClock('2026-06-01T00:00:00.000Z');
    const eventBus = new PluginEventBus();
    const manager = new PluginTriggerManager({
      baseDir,
      eventBus,
      isPluginEnabled: () => true,
      isPluginReady: () => true,
      clock,
      defaultTz: 'UTC',
    });
    const { session } = makeFakeSession('p1');
    await eventBus.subscribe(session, { source: TRIGGERS_EVENT_SOURCE });

    manager.start();
    expect(clock.activeTimerCount).toBe(0);

    manager.upsertTrigger('p1', { key: 'once', at: '2026-06-01T00:05:00.000Z' });
    expect(clock.activeTimerCount).toBe(1);

    manager.pauseTrigger('p1', { key: 'once' });
    expect(clock.activeTimerCount).toBe(0);

    manager.resumeTrigger('p1', { key: 'once' });
    expect(clock.activeTimerCount).toBe(1);

    clock.advance(5 * 60_000);
    await flushMicrotasks();
    expect(clock.activeTimerCount).toBe(0);

    manager.upsertTrigger('p1', { key: 'cron', cron: '0 * * * *', tz: 'UTC' });
    expect(clock.activeTimerCount).toBe(1);
    manager.deleteTrigger('p1', { key: 'cron' });
    expect(clock.activeTimerCount).toBe(0);

    manager.upsertTrigger('p1', { key: 'cron2', cron: '0 * * * *', tz: 'UTC' });
    expect(clock.activeTimerCount).toBe(1);
    manager.stop();
    expect(clock.activeTimerCount).toBe(0);
  });

  it('holds catch-up slot until plugin subscribes to gateway.triggers after restart, then fires once', async () => {
    const dir = makeTempDir();
    const clock1 = new FakeClock('2027-01-05T00:50:00.000Z');
    const bus1 = new PluginEventBus({ clock: clock1 });
    const mgr1 = new PluginTriggerManager({
      baseDir: dir,
      eventBus: bus1,
      isPluginEnabled: () => true,
      isPluginReady: () => true,
      clock: clock1,
      defaultTz: 'UTC',
    });
    mgr1.start();
    mgr1.upsertTrigger('p1', { key: 'hourly', cron: '0 * * * *', tz: 'UTC' });
    mgr1.stop();

    // Gateway restarts at 04:05 after crossing 01:00..04:00; handshake completes BEFORE subscribe.
    const clock2 = new FakeClock('2027-01-05T04:05:00.000Z');
    const bus2 = new PluginEventBus({ clock: clock2 });
    const mgr2 = new PluginTriggerManager({
      baseDir: dir,
      eventBus: bus2,
      isPluginEnabled: () => true,
      isPluginReady: () => true,
      clock: clock2,
      defaultTz: 'UTC',
    });
    mgr2.start();
    mgr2.onPluginReady('p1');
    await flushMicrotasks();
    // Must NOT drop or burn the catch-up slot before p1 subscribes.
    expect(mgr2.getTrigger('p1', { key: 'hourly' }).fireCount).toBe(0);

    const { session, delivered } = makeFakeSession('p1');
    await bus2.subscribe(session, { source: TRIGGERS_EVENT_SOURCE });
    await flushMicrotasks();

    expect(delivered).toHaveLength(1);
    const ev = delivered[0]!.data as PluginTriggerFiredEventData;
    expect(ev.plannedAt).toBe('2027-01-05T04:00:00.000Z');
    expect(ev.lateMs).toBe(5 * 60_000);
    expect(mgr2.getTrigger('p1', { key: 'hourly' }).fireCount).toBe(1);
    mgr2.stop();
  });

  it('catches up a daily cron several hours late when graceMs is defaulted', async () => {
    const dir = makeTempDir();
    const clock1 = new FakeClock('2027-01-06T00:50:00.000Z');
    const bus1 = new PluginEventBus({ clock: clock1 });
    const mgr1 = new PluginTriggerManager({
      baseDir: dir,
      eventBus: bus1,
      isPluginEnabled: () => true,
      isPluginReady: () => true,
      clock: clock1,
      defaultTz: 'UTC',
    });
    mgr1.start();
    const created = mgr1.upsertTrigger('p1', { key: 'daily', cron: '0 1 * * *', tz: 'UTC' });
    expect(created.trigger.graceMs).toBe(24 * 60 * 60_000);
    mgr1.stop();

    // Gateway was down across 01:00 and comes back at 09:00 (8h late).
    const clock2 = new FakeClock('2027-01-06T09:00:00.000Z');
    const bus2 = new PluginEventBus({ clock: clock2 });
    const mgr2 = new PluginTriggerManager({
      baseDir: dir,
      eventBus: bus2,
      isPluginEnabled: () => true,
      isPluginReady: () => true,
      clock: clock2,
      defaultTz: 'UTC',
    });
    const { session, delivered } = makeFakeSession('p1');
    mgr2.start();
    await bus2.subscribe(session, { source: TRIGGERS_EVENT_SOURCE });
    await flushMicrotasks();

    expect(delivered).toHaveLength(1);
    const ev = delivered[0]!.data as PluginTriggerFiredEventData;
    expect(ev.plannedAt).toBe('2027-01-06T01:00:00.000Z');
    expect(ev.lateMs).toBe(8 * 60 * 60_000);
    mgr2.stop();
  });

  it('broadcasts schedule.failed events on gateway.triggers to subscribed plugins', async () => {
    const dir = makeTempDir();
    const clock = new FakeClock('2026-12-28T00:00:00.000Z');
    const eventBus = new PluginEventBus({ clock });
    const manager = new PluginTriggerManager({
      baseDir: dir,
      eventBus,
      isPluginEnabled: () => true,
      isPluginReady: () => true,
      clock,
      defaultTz: 'UTC',
    });
    const { session, delivered } = makeFakeSession('super-agent');
    await eventBus.subscribe(session, { source: TRIGGERS_EVENT_SOURCE });

    manager.publishScheduleFailed({
      taskId: 'sch_01',
      taskName: 'nightly-check',
      kind: 'bash',
      error: 'exit code 1',
      plannedAt: '2026-12-28T00:00:00.000Z',
      platform: 'webui',
      channel: 'main',
    });
    await flushMicrotasks();

    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.type).toBe('schedule.failed');
    expect((delivered[0]!.data as { taskId: string; error: string }).taskId).toBe('sch_01');
    expect((delivered[0]!.data as { taskId: string; error: string }).error).toBe('exit code 1');
    manager.stop();
  });
});
