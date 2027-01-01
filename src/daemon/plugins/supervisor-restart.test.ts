import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { parseConfig, type Config } from '../../config/schema.js';
import { PluginCapabilityRegistry } from './capabilities.js';
import {
  launchGatewayPlugin,
  type LaunchGatewayPluginOptions,
  type PluginExitInfo,
  type PluginLauncherClock,
  type RunningGatewayPlugin,
} from './launcher.js';
import { GATEWAY_PLUGIN_MANIFEST_FILENAME, type ValidatedGatewayPlugin } from './manifest.js';
import { PROTOCOL_ERROR_CODES } from './protocol.js';
import { PluginRpcError } from './rpc.js';
import type { PluginHandshakeInfo, PluginSession } from './session.js';
import { GatewayPluginSupervisor } from './supervisor.js';

const tmpDirs: string[] = [];
const activeSupervisors: GatewayPluginSupervisor[] = [];

function makeTempDir(prefix = 'fleetherd-plugin-a10-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function trackSupervisor(sup: GatewayPluginSupervisor): GatewayPluginSupervisor {
  activeSupervisors.push(sup);
  return sup;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (activeSupervisors.length > 0) {
    const sup = activeSupervisors.pop()!;
    await sup.stop();
  }
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface FakeTimer {
  readonly id: number;
  readonly dueAt: number;
  readonly fn: () => void;
  cancelled: boolean;
  unref(): FakeTimer;
}

class FakeClock implements PluginLauncherClock {
  private current = 1_000_000;
  private nextId = 1;
  private timers = new Map<number, FakeTimer>();

  now(): number {
    return this.current;
  }

  get activeTimerCount(): number {
    return this.timers.size;
  }

  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
    const id = this.nextId++;
    const entry: FakeTimer = {
      id,
      dueAt: this.current + Math.max(0, ms),
      fn,
      cancelled: false,
      unref() {
        return this;
      },
    };
    this.timers.set(id, entry);
    return entry as unknown as ReturnType<typeof setTimeout>;
  }

  clearTimeout(timer: ReturnType<typeof setTimeout>): void {
    const entry = timer as unknown as FakeTimer | undefined;
    if (!entry) return;
    entry.cancelled = true;
    this.timers.delete(entry.id);
  }

  /** Advance clock step-by-step, firing due timers in chronological order. */
  async advanceBy(ms: number): Promise<void> {
    const target = this.current + ms;
    while (true) {
      const next = this.nextDue(target);
      if (!next) break;
      this.current = next.dueAt;
      this.timers.delete(next.id);
      if (!next.cancelled) {
        next.fn();
      }
      await flushMicrotasks();
    }
    this.current = target;
    await flushMicrotasks();
  }

  /**
   * Simulate machine sleep/wake: jump `now` forward in one leap, firing only timers that were
   * already scheduled before the sleep (at the wake timestamp).
   */
  async sleepJump(ms: number): Promise<void> {
    this.current += ms;
    const due = [...this.timers.values()]
      .filter((t) => !t.cancelled && t.dueAt <= this.current)
      .sort((a, b) => a.dueAt - b.dueAt || a.id - b.id);
    for (const t of due) {
      this.timers.delete(t.id);
      if (!t.cancelled) {
        t.fn();
      }
    }
    await flushMicrotasks();
  }

  private nextDue(maxTime: number): FakeTimer | undefined {
    let best: FakeTimer | undefined;
    for (const t of this.timers.values()) {
      if (t.cancelled || t.dueAt > maxTime) continue;
      if (!best || t.dueAt < best.dueAt || (t.dueAt === best.dueAt && t.id < best.id)) {
        best = t;
      }
    }
    return best;
  }
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

interface MockProcHandle {
  readonly proc: RunningGatewayPlugin;
  readonly pid: number;
  readonly spawnedAt: number;
  readonly closedCount: () => number;
  readonly stopped: () => boolean;
  resolveReady(caps?: readonly string[]): void;
  crash(over?: Partial<PluginExitInfo>): void;
  setPingHandler(handler: () => Promise<unknown>): void;
  setStopDelay(delayMs: number, clock: FakeClock): void;
}

function createMockProc(
  plugin: ValidatedGatewayPlugin,
  pid: number,
  spawnedAt: number
): MockProcHandle {
  let resolveReadyFn!: (info: PluginHandshakeInfo) => void;
  let rejectReadyFn!: (err: Error) => void;
  let resolveExitedFn!: (info: PluginExitInfo) => void;
  let settled = false;
  let stopCalled = false;
  let closedFired = false;
  let closedRunCount = 0;
  let stopDelay: { ms: number; clock: FakeClock } | undefined;
  let pingHandler: () => Promise<unknown> = () => Promise.resolve({ ok: true });
  let grantedCaps: readonly string[] = [];

  const cleanups = new Set<() => void>();
  const ready = new Promise<PluginHandshakeInfo>((res, rej) => {
    resolveReadyFn = res;
    rejectReadyFn = rej;
  });
  ready.catch(() => {});
  const exited = new Promise<PluginExitInfo>((res) => {
    resolveExitedFn = res;
  });

  const fireClosed = (): void => {
    if (closedFired) return;
    closedFired = true;
    for (const fn of [...cleanups]) {
      closedRunCount += 1;
      fn();
    }
    cleanups.clear();
  };

  const settle = (info: PluginExitInfo): void => {
    if (settled) return;
    settled = true;
    fireClosed();
    resolveExitedFn(info);
  };

  const fakeSession = {
    get closed() {
      return settled;
    },
    get grantedCapabilities() {
      return grantedCaps;
    },
    request(method: string, _params?: Record<string, unknown>, opts?: { signal?: AbortSignal }) {
      if (settled) {
        return Promise.reject(
          new PluginRpcError(PROTOCOL_ERROR_CODES.CONNECTION_CLOSED, 'connection closed')
        );
      }
      if (method === 'protocol.ping') {
        const p = pingHandler();
        if (!opts?.signal) return p;
        return new Promise((resolve, reject) => {
          const onAbort = (): void => {
            reject(new PluginRpcError(PROTOCOL_ERROR_CODES.REQUEST_CANCELLED, 'cancelled'));
          };
          opts.signal!.addEventListener('abort', onAbort, { once: true });
          p.then(
            (v) => {
              opts.signal!.removeEventListener('abort', onAbort);
              resolve(v);
            },
            (e) => {
              opts.signal!.removeEventListener('abort', onAbort);
              reject(e);
            }
          );
        });
      }
      return Promise.resolve({});
    },
  } as unknown as PluginSession;

  const proc: RunningGatewayPlugin = {
    id: plugin.id,
    session: fakeSession,
    pid,
    ready,
    exited,
    stop(reason?: string): Promise<PluginExitInfo> {
      stopCalled = true;
      if (settled) return exited;
      const finish = (): void => {
        settle({
          kind: 'stopped',
          exitCode: 0,
          signal: null,
          stoppedByGateway: true,
          handshaked: true,
          reason: `plugin ${plugin.id} stopped (${reason ?? 'stopped by gateway'})`,
        });
      };
      if (stopDelay) {
        stopDelay.clock.setTimeout(finish, stopDelay.ms);
      } else {
        finish();
      }
      return exited;
    },
    onClosed(cleanup: () => void): () => void {
      if (closedFired) {
        closedRunCount += 1;
        cleanup();
        return () => {};
      }
      cleanups.add(cleanup);
      return () => cleanups.delete(cleanup);
    },
  };

  return {
    proc,
    pid,
    spawnedAt,
    closedCount: () => closedRunCount,
    stopped: () => stopCalled,
    resolveReady(caps: readonly string[] = []) {
      grantedCaps = caps;
      resolveReadyFn({
        pluginId: plugin.id,
        pluginVersion: plugin.manifest.version,
        grantedCapabilities: caps,
        result: {
          apiVersion: 1,
          pluginId: plugin.id,
          pluginVersion: plugin.manifest.version,
          capabilities: { required: [], optional: [] },
        },
      });
    },
    crash(over: Partial<PluginExitInfo> = {}) {
      const info: PluginExitInfo = {
        kind: 'exited',
        exitCode: 1,
        signal: null,
        stoppedByGateway: false,
        handshaked: true,
        reason: `plugin ${plugin.id} exited unexpectedly (exit code 1)`,
        ...over,
      };
      if (!info.handshaked) {
        rejectReadyFn(new Error(info.reason));
      }
      settle(info);
    },
    setPingHandler(handler) {
      pingHandler = handler;
    },
    setStopDelay(delayMs, clock) {
      stopDelay = { ms: delayMs, clock };
    },
  };
}

function writeDummyPluginDir(
  root: string,
  name: string,
  id: string,
  opts: { script?: string; runtime?: 'node' | 'exec'; chmod?: number; capabilities?: string[] } = {}
): { dir: string; entryPath: string; manifestPath: string } {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  const entryName = opts.runtime === 'exec' ? 'run.sh' : 'index.mjs';
  const entryPath = path.join(dir, entryName);
  const manifestPath = path.join(dir, GATEWAY_PLUGIN_MANIFEST_FILENAME);
  fs.writeFileSync(entryPath, opts.script ?? 'export {};\n');
  if (opts.chmod !== undefined) {
    fs.chmodSync(entryPath, opts.chmod);
  }
  fs.writeFileSync(
    manifestPath,
    JSON.stringify({
      id,
      name: `Plugin ${id}`,
      version: '1.0.0',
      apiVersion: 1,
      entry: { runtime: opts.runtime ?? 'node', path: entryName },
      ...(opts.capabilities ? { capabilities: { required: opts.capabilities } } : {}),
    })
  );
  return { dir, entryPath, manifestPath };
}

function makeConfig(over: Record<string, unknown> = {}): Config {
  return parseConfig({
    platforms: { tg: { type: 'telegram', token: 't' } },
    agents: [{ id: 'cc', harness: 'claude' }],
    routing: { default: 'cc' },
    ...over,
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('timed out waiting for condition');
}

describe('GatewayPluginSupervisor A10 restart, hang detection, and recovery', () => {
  it('retries at 1s, 2s, 4s, 8s under fake clock, disables on 5th crash, logs alert, and recovers on /reload', async () => {
    const root = makeTempDir();
    const p1 = writeDummyPluginDir(root, 'p1', 'flaky');
    const clock = new FakeClock();
    const spawned: MockProcHandle[] = [];
    const errors: string[] = [];
    let nextPid = 100;

    const sup = trackSupervisor(
      new GatewayPluginSupervisor({
        gatewayVersion: '4.5.0',
        homeDir: path.join(root, 'home'),
        clock,
        onLog: () => {},
        onError: (m) => errors.push(m),
        launch: (plugin) => {
          const handle = createMockProc(plugin, nextPid++, clock.now());
          spawned.push(handle);
          return handle.proc;
        },
      })
    );

    const cfg = makeConfig({ plugins: [{ path: p1.dir, enabled: true }] });
    sup.configure(cfg);
    await flushMicrotasks();
    expect(spawned).toHaveLength(1);
    const t0 = clock.now();

    // Crash 1 (even with exit code 0!) -> retry after 1s
    spawned[0]!.crash({ exitCode: 0, reason: 'plugin flaky exited unexpectedly (exit code 0)' });
    await flushMicrotasks();
    let snap = sup.list().find((s) => s.id === 'flaky')!;
    expect(snap.state).toBe('failed');
    expect(snap.failureCount).toBe(1);
    expect(snap.nextRetryAt).toBe(t0 + 1_000);

    await clock.advanceBy(999);
    expect(spawned).toHaveLength(1);
    await clock.advanceBy(1);
    expect(spawned).toHaveLength(2);
    expect(spawned[1]!.spawnedAt).toBe(t0 + 1_000);

    // Crash 2 -> retry after 2s
    spawned[1]!.crash();
    await flushMicrotasks();
    expect(sup.list().find((s) => s.id === 'flaky')!.nextRetryAt).toBe(clock.now() + 2_000);
    await clock.advanceBy(2_000);
    expect(spawned).toHaveLength(3);

    // Crash 3 -> retry after 4s
    spawned[2]!.crash();
    await flushMicrotasks();
    expect(sup.list().find((s) => s.id === 'flaky')!.nextRetryAt).toBe(clock.now() + 4_000);
    await clock.advanceBy(4_000);
    expect(spawned).toHaveLength(4);

    // Crash 4 -> retry after 8s
    spawned[3]!.crash();
    await flushMicrotasks();
    expect(sup.list().find((s) => s.id === 'flaky')!.nextRetryAt).toBe(clock.now() + 8_000);
    await clock.advanceBy(8_000);
    expect(spawned).toHaveLength(5);

    // Crash 5 -> disabled permanently in memory, no further spawns
    spawned[4]!.crash({ reason: 'fatal crash #5' });
    await flushMicrotasks();
    snap = sup.list().find((s) => s.id === 'flaky')!;
    expect(snap.state).toBe('disabled');
    expect(snap.failureCount).toBe(5);
    expect(snap.nextRetryAt).toBeUndefined();
    expect(snap.disabledReason).toContain('fatal crash #5');
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('[plugin:flaky]');
    expect(errors[0]).toContain('5');
    expect(errors[0]).toContain('fatal crash #5');
    expect(errors[0]).toContain('/reload');

    await clock.advanceBy(120_000);
    expect(spawned).toHaveLength(5);
    expect(clock.activeTimerCount).toBe(0);

    // /reload clears counters and retries the disabled plugin
    const reloadPlan = sup.configure(cfg);
    expect(reloadPlan.starting).toEqual(['flaky']);
    await flushMicrotasks();
    expect(spawned).toHaveLength(6);
    spawned[5]!.resolveReady();
    await flushMicrotasks();
    snap = sup.list().find((s) => s.id === 'flaky')!;
    expect(snap.state).toBe('running');
    expect(snap.failureCount).toBe(0);
    expect(snap.disabledReason).toBeUndefined();
  });

  it('resets failure count after 5m stable run, not at 4m59s, and disables a plugin crashing every 61s', async () => {
    const root = makeTempDir();
    const p1 = writeDummyPluginDir(root, 'p1', 'timed');
    const clock = new FakeClock();
    const spawned: MockProcHandle[] = [];
    let nextPid = 200;

    const sup = trackSupervisor(
      new GatewayPluginSupervisor({
        gatewayVersion: '4.5.0',
        homeDir: path.join(root, 'home'),
        clock,
        onLog: () => {},
        onError: () => {},
        launch: (plugin) => {
          const handle = createMockProc(plugin, nextPid++, clock.now());
          spawned.push(handle);
          return handle.proc;
        },
      })
    );

    const cfg = makeConfig({ plugins: [{ path: p1.dir, enabled: true }] });
    sup.configure(cfg);
    await flushMicrotasks();

    // Crash 1 -> wait 1s -> ready -> run 4m59s (299s) -> crash 2 (must NOT reset -> 2s backoff)
    spawned[0]!.crash();
    await flushMicrotasks();
    await clock.advanceBy(1_000);
    spawned[1]!.resolveReady();
    await flushMicrotasks();
    await clock.advanceBy(299_000);
    spawned[1]!.crash();
    await flushMicrotasks();
    let snap = sup.list().find((s) => s.id === 'timed')!;
    expect(snap.failureCount).toBe(2);
    expect(snap.nextRetryAt).toBe(clock.now() + 2_000);

    // Wait 2s -> ready -> run full 5m (300s) -> failureCount resets to 0 -> crash -> 1s backoff!
    await clock.advanceBy(2_000);
    spawned[2]!.resolveReady();
    await flushMicrotasks();
    await clock.advanceBy(300_000);
    expect(sup.list().find((s) => s.id === 'timed')!.failureCount).toBe(0);
    spawned[2]!.crash();
    await flushMicrotasks();
    snap = sup.list().find((s) => s.id === 'timed')!;
    expect(snap.failureCount).toBe(1);
    expect(snap.nextRetryAt).toBe(clock.now() + 1_000);

    // Now simulate crashing every 61s after handshake: should reach 5 failures and disable
    const delays = [1_000, 2_000, 4_000, 8_000];
    for (const delay of delays) {
      await clock.advanceBy(delay);
      const latest = spawned[spawned.length - 1]!;
      latest.resolveReady();
      await flushMicrotasks();
      await clock.advanceBy(61_000);
      latest.crash();
      await flushMicrotasks();
    }
    snap = sup.list().find((s) => s.id === 'timed')!;
    expect(snap.state).toBe('disabled');
    expect(snap.failureCount).toBe(5);
  });

  it('disables immediately without retrying on non-retryable spawn/handshake/validation errors', async () => {
    const root = makeTempDir();
    const p1 = writeDummyPluginDir(root, 'p1', 'perm-fail');
    const clock = new FakeClock();
    const errors: string[] = [];
    let launchCount = 0;

    const nonRetryableExits: PluginExitInfo[] = [
      {
        kind: 'spawn_failed',
        exitCode: null,
        signal: null,
        stoppedByGateway: false,
        handshaked: false,
        spawnErrorCode: 'ENOENT',
        reason: 'entry missing',
      },
      {
        kind: 'spawn_failed',
        exitCode: null,
        signal: null,
        stoppedByGateway: false,
        handshaked: false,
        spawnErrorCode: 'EACCES',
        reason: 'entry not executable',
      },
      {
        kind: 'handshake_failed',
        exitCode: 1,
        signal: null,
        stoppedByGateway: false,
        handshaked: false,
        errorCode: PROTOCOL_ERROR_CODES.IDENTITY_MISMATCH,
        reason: 'identity mismatch',
      },
      {
        kind: 'handshake_failed',
        exitCode: 1,
        signal: null,
        stoppedByGateway: false,
        handshaked: false,
        errorCode: PROTOCOL_ERROR_CODES.UNSUPPORTED_API_VERSION,
        reason: 'unsupported apiVersion',
      },
      {
        kind: 'handshake_failed',
        exitCode: 1,
        signal: null,
        stoppedByGateway: false,
        handshaked: false,
        errorCode: PROTOCOL_ERROR_CODES.CAPABILITY_UNAVAILABLE,
        reason: 'missing required capability',
      },
    ];

    let nextExit = nonRetryableExits[0]!;
    const sup = trackSupervisor(
      new GatewayPluginSupervisor({
        gatewayVersion: '4.5.0',
        homeDir: path.join(root, 'home'),
        clock,
        onLog: () => {},
        onError: (m) => errors.push(m),
        launch: (plugin) => {
          launchCount += 1;
          const handle = createMockProc(plugin, 300 + launchCount, clock.now());
          handle.crash(nextExit);
          return handle.proc;
        },
      })
    );

    const cfg = makeConfig({ plugins: [{ path: p1.dir, enabled: true }] });
    for (let i = 0; i < nonRetryableExits.length; i++) {
      nextExit = nonRetryableExits[i]!;
      const before = launchCount;
      sup.configure(cfg);
      await flushMicrotasks();
      await clock.advanceBy(60_000);
      expect(launchCount).toBe(before + 1);
      const snap = sup.list().find((s) => s.id === 'perm-fail')!;
      expect(snap.state).toBe('disabled');
      expect(snap.failureCount).toBe(1);
      expect(snap.nextRetryAt).toBeUndefined();
    }
    expect(errors).toHaveLength(nonRetryableExits.length);
  });

  it('re-validates directory and manifest before every restart and disables if tampered during backoff', async () => {
    const root = makeTempDir();
    const p1 = writeDummyPluginDir(root, 'p1', 'tampered');
    const clock = new FakeClock();
    const spawned: MockProcHandle[] = [];
    const errors: string[] = [];

    const sup = trackSupervisor(
      new GatewayPluginSupervisor({
        gatewayVersion: '4.5.0',
        homeDir: path.join(root, 'home'),
        clock,
        onLog: () => {},
        onError: (m) => errors.push(m),
        launch: (plugin) => {
          const handle = createMockProc(plugin, 400 + spawned.length, clock.now());
          spawned.push(handle);
          return handle.proc;
        },
      })
    );

    sup.configure(makeConfig({ plugins: [{ path: p1.dir, enabled: true }] }));
    await flushMicrotasks();
    expect(spawned).toHaveLength(1);

    // Crash 1 -> enters 1s backoff
    spawned[0]!.crash();
    await flushMicrotasks();

    // Corrupt plugin.json while waiting for retry
    fs.writeFileSync(p1.manifestPath, '{ invalid json');

    await clock.advanceBy(1_000);
    // Must NOT spawn a second process!
    expect(spawned).toHaveLength(1);
    const snap = sup.list().find((s) => s.id === 'tampered')!;
    expect(snap.state).toBe('disabled');
    expect(snap.disabledReason).toBeTruthy();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('[plugin:tampered]');
  });

  it('detects hang after 3 consecutive missed pings, tolerates 1-2 misses and error replies, and resists sleep/wake jumps', async () => {
    const root = makeTempDir();
    const p1 = writeDummyPluginDir(root, 'p1', 'pinger');
    const clock = new FakeClock();
    const spawned: MockProcHandle[] = [];

    const sup = trackSupervisor(
      new GatewayPluginSupervisor({
        gatewayVersion: '4.5.0',
        homeDir: path.join(root, 'home'),
        clock,
        onLog: () => {},
        onError: () => {},
        launch: (plugin) => {
          const handle = createMockProc(plugin, 500 + spawned.length, clock.now());
          spawned.push(handle);
          return handle.proc;
        },
      })
    );

    sup.configure(makeConfig({ plugins: [{ path: p1.dir, enabled: true }] }));
    await flushMicrotasks();
    const first = spawned[0]!;
    first.resolveReady();
    await flushMicrotasks();

    // Miss 2 pings, then 3rd returns an RPC error -> counts as alive, resets missed counter!
    let pingCalls = 0;
    first.setPingHandler(() => {
      pingCalls += 1;
      if (pingCalls <= 2) return new Promise(() => {}); // hang
      if (pingCalls === 3) {
        return Promise.reject(
          new PluginRpcError(PROTOCOL_ERROR_CODES.METHOD_NOT_FOUND, 'ping unsupported')
        );
      }
      return new Promise(() => {}); // hang forever afterwards
    });

    // Ping 1: 30s interval + 10s timeout -> miss 1
    await clock.advanceBy(30_000 + 10_000);
    expect(pingCalls).toBe(1);
    expect(first.stopped()).toBe(false);

    // Ping 2: 30s interval + 10s timeout -> miss 2
    await clock.advanceBy(30_000 + 10_000);
    expect(pingCalls).toBe(2);
    expect(first.stopped()).toBe(false);

    // Ping 3: 30s interval -> returns RPC error immediately -> alive, counter reset to 0!
    await clock.advanceBy(30_000);
    expect(pingCalls).toBe(3);
    expect(first.stopped()).toBe(false);

    // Sleep/wake simulation: jump 2 hours ahead in one step.
    // Must fire only ONE ping (ping 4), NOT declare hang immediately!
    await clock.sleepJump(2 * 60 * 60 * 1_000);
    expect(pingCalls).toBe(4);
    expect(first.stopped()).toBe(false);

    // Full 10s timeout for ping 4 -> miss 1
    await clock.advanceBy(10_000);
    expect(first.stopped()).toBe(false);

    // Ping 5: 30s + 10s -> miss 2
    await clock.advanceBy(30_000 + 10_000);
    expect(pingCalls).toBe(5);
    expect(first.stopped()).toBe(false);

    // Ping 6: 30s + 10s -> miss 3 -> hang detected -> stopped -> restarted after 1s backoff!
    await clock.advanceBy(30_000 + 10_000);
    expect(pingCalls).toBe(6);
    expect(first.stopped()).toBe(true);
    expect(spawned).toHaveLength(1);

    const failedSnap = sup.list().find((s) => s.id === 'pinger')!;
    expect(failedSnap.state).toBe('failed');
    expect(failedSnap.failureCount).toBe(1);
    expect(failedSnap.reason).toContain('missed 3 consecutive protocol.ping');

    await clock.advanceBy(1_000);
    expect(spawned).toHaveLength(2);
  });

  it('cancels pending retry timers on disable, reload, and gateway stop with zero timers left', async () => {
    const root = makeTempDir();
    const p1 = writeDummyPluginDir(root, 'p1', 'cancellable');
    const clock = new FakeClock();
    const spawned: MockProcHandle[] = [];

    const sup = trackSupervisor(
      new GatewayPluginSupervisor({
        gatewayVersion: '4.5.0',
        homeDir: path.join(root, 'home'),
        clock,
        onLog: () => {},
        onError: () => {},
        launch: (plugin) => {
          const handle = createMockProc(plugin, 600 + spawned.length, clock.now());
          spawned.push(handle);
          return handle.proc;
        },
      })
    );

    const enabledCfg = makeConfig({ plugins: [{ path: p1.dir, enabled: true }] });
    const disabledCfg = makeConfig({ plugins: [{ path: p1.dir, enabled: false }] });

    // 1) Disable during backoff -> timer cancelled, never restarts
    sup.configure(enabledCfg);
    await flushMicrotasks();
    spawned[0]!.crash();
    await flushMicrotasks();
    expect(clock.activeTimerCount).toBe(1);

    sup.configure(disabledCfg);
    await flushMicrotasks();
    expect(clock.activeTimerCount).toBe(0);
    await clock.advanceBy(10_000);
    expect(spawned).toHaveLength(1);

    // 2) Gateway stop during backoff -> timer cancelled, never restarts
    sup.configure(enabledCfg);
    await flushMicrotasks();
    expect(spawned).toHaveLength(2);
    spawned[1]!.crash();
    await flushMicrotasks();
    expect(clock.activeTimerCount).toBe(1);

    await sup.stop();
    expect(clock.activeTimerCount).toBe(0);
    await clock.advanceBy(10_000);
    expect(spawned).toHaveLength(2);
  });

  it('enforces at most one process per id and isolates healthy plugins from a crashing/slow-stopping plugin', async () => {
    const root = makeTempDir();
    const pBad = writeDummyPluginDir(root, 'bad', 'bad-p');
    const pGood = writeDummyPluginDir(root, 'good', 'good-p');
    const clock = new FakeClock();
    const activeById = new Map<string, number>();
    let maxConcurrentBad = 0;
    const handles = new Map<string, MockProcHandle[]>();

    const sup = trackSupervisor(
      new GatewayPluginSupervisor({
        gatewayVersion: '4.5.0',
        homeDir: path.join(root, 'home'),
        clock,
        onLog: () => {},
        onError: () => {},
        launch: (plugin) => {
          const count = (activeById.get(plugin.id) ?? 0) + 1;
          activeById.set(plugin.id, count);
          if (plugin.id === 'bad-p') {
            maxConcurrentBad = Math.max(maxConcurrentBad, count);
          }
          const handle = createMockProc(plugin, 700 + Math.random(), clock.now());
          handle.proc.onClosed(() => {
            activeById.set(plugin.id, (activeById.get(plugin.id) ?? 1) - 1);
          });
          const list = handles.get(plugin.id) ?? [];
          list.push(handle);
          handles.set(plugin.id, list);
          return handle.proc;
        },
      })
    );

    sup.configure(
      makeConfig({
        plugins: [
          { path: pBad.dir, enabled: true },
          { path: pGood.dir, enabled: true },
        ],
      })
    );
    await flushMicrotasks();

    const bad1 = handles.get('bad-p')![0]!;
    const good1 = handles.get('good-p')![0]!;
    bad1.resolveReady();
    good1.resolveReady();
    await flushMicrotasks();

    // Make bad1 hang and take 5s to stop (longer than 1s backoff)
    bad1.setPingHandler(() => new Promise(() => {}));
    bad1.setStopDelay(5_000, clock);

    // 3 missed pings -> hang -> stop begins (takes 5s)
    await clock.advanceBy(3 * (30_000 + 10_000));
    expect(bad1.stopped()).toBe(true);
    // While bad1 is still stopping, good1 is still running and untouched
    expect(sup.list().find((s) => s.id === 'good-p')!.state).toBe('running');
    expect(handles.get('good-p')).toHaveLength(1);
    expect(handles.get('bad-p')).toHaveLength(1);

    // Stop finishes after 5s -> backoff 1s starts AFTER stop finishes -> spawns bad2 at +1s
    await clock.advanceBy(5_000);
    expect(handles.get('bad-p')).toHaveLength(1);
    await clock.advanceBy(1_000);
    expect(handles.get('bad-p')).toHaveLength(2);
    expect(maxConcurrentBad).toBe(1);
    expect(sup.list().find((s) => s.id === 'good-p')!.state).toBe('running');
  });

  it('sanitizes secrets and control characters in disabled reason and writes console.error by default', async () => {
    const root = makeTempDir();
    const p1 = writeDummyPluginDir(root, 'p1', 'leaky');
    const clock = new FakeClock();
    const secret = 'sk_live_very_secret_token_999';
    const consoleErrSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const sup = trackSupervisor(
      new GatewayPluginSupervisor({
        gatewayVersion: '4.5.0',
        homeDir: path.join(root, 'home'),
        clock,
        redact: (s) => s.replaceAll(secret, '***'),
        onLog: () => {},
        launch: (plugin) => {
          const handle = createMockProc(plugin, 801, clock.now());
          handle.crash({
            kind: 'handshake_failed',
            handshaked: false,
            errorCode: PROTOCOL_ERROR_CODES.IDENTITY_MISMATCH,
            reason: `bad plugin\nsaid ${secret}\r\u0007 ${'z'.repeat(300)}`,
          });
          return handle.proc;
        },
      })
    );

    sup.configure(makeConfig({ plugins: [{ path: p1.dir, enabled: true }] }));
    await flushMicrotasks();

    const snap = sup.list().find((s) => s.id === 'leaky')!;
    expect(snap.state).toBe('disabled');
    expect(snap.disabledReason).toBeDefined();
    expect(snap.disabledReason!).not.toContain(secret);
    expect(snap.disabledReason!).toContain('***');
    expect(snap.disabledReason!).not.toMatch(/[\n\r\u0000-\u001f]/);
    expect(snap.disabledReason!.length).toBeLessThanOrEqual(243);

    expect(consoleErrSpy).toHaveBeenCalledTimes(1);
    const logged = String(consoleErrSpy.mock.calls[0]?.[0] ?? '');
    expect(logged).toContain('[plugin:leaky]');
    expect(logged).not.toContain(secret);
    expect(logged).toContain('/reload');
  });

  it('starts a fresh session on real-process restart with cleanups run once and capabilities registered once', async () => {
    const root = makeTempDir();
    const script = [
      `import readline from 'node:readline';`,
      `const rl = readline.createInterface({ input: process.stdin });`,
      `rl.on('line', (line) => {`,
      `  if (!line.trim()) return;`,
      `  const msg = JSON.parse(line);`,
      `  if (msg.method === 'protocol.initialize') {`,
      `    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { pluginId: 'real-crash', pluginVersion: '1.0.0', apiVersion: 1, capabilities: { required: ['demo.cap'], optional: [] } } }) + '\\n');`,
      `  } else if (msg.method === 'protocol.ping') {`,
      `    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }) + '\\n');`,
      `  } else if (msg.method === 'test.crash') {`,
      `    process.exit(1);`,
      `  } else if (msg.method === 'protocol.shutdown') {`,
      `    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');`,
      `  } else if (msg.method === 'protocol.exit') {`,
      `    process.exit(0);`,
      `  }`,
      `});`,
    ].join('\n');

    const p1 = writeDummyPluginDir(root, 'real', 'real-crash', {
      script,
      capabilities: ['demo.cap'],
    });
    const registry = new PluginCapabilityRegistry();
    registry.register({
      name: 'demo.cap',
      methods: {
        'demo.echo': {
          paramsSchema: z.object({}),
          handler: () => ({ echoed: true }),
        },
      },
    });

    const launched: RunningGatewayPlugin[] = [];
    const cleanupCounts: number[] = [];

    const sup = trackSupervisor(
      new GatewayPluginSupervisor({
        gatewayVersion: '4.5.0',
        homeDir: path.join(root, 'home'),
        registry,
        restartPolicy: { baseBackoffMs: 100 },
        onLog: () => {},
        onError: () => {},
        launch: (plugin, opts: LaunchGatewayPluginOptions) => {
          const proc = launchGatewayPlugin(plugin, opts);
          const idx = launched.length;
          launched.push(proc);
          cleanupCounts.push(0);
          proc.onClosed(() => {
            cleanupCounts[idx] = (cleanupCounts[idx] ?? 0) + 1;
          });
          return proc;
        },
      })
    );

    sup.configure(makeConfig({ plugins: [{ path: p1.dir, enabled: true }] }));
    await waitFor(() => sup.list().some((s) => s.id === 'real-crash' && s.state === 'running'));
    expect(launched).toHaveLength(1);
    const proc1 = launched[0]!;
    const session1 = proc1.session!;
    const pid1 = proc1.pid!;

    // Trigger an in-flight request that will never reply before crash
    const inflight = session1.request('test.crash', {}).catch((e: unknown) => e);
    const err = await inflight;
    expect(err).toBeInstanceOf(PluginRpcError);
    expect((err as PluginRpcError).code).toBe(PROTOCOL_ERROR_CODES.CONNECTION_CLOSED);

    // Wait for automatic restart to bring up a brand new process & session
    await waitFor(() => {
      const snap = sup.list().find((s) => s.id === 'real-crash');
      return launched.length === 2 && snap?.state === 'running' && snap.pid !== pid1;
    });

    const proc2 = launched[1]!;
    expect(cleanupCounts[0]).toBe(1);
    expect(cleanupCounts[1]).toBe(0);
    expect(proc2.session).not.toBe(session1);
    expect(proc2.session!.grantedCapabilities).toEqual(['demo.cap']);
    expect(sup.list().find((s) => s.id === 'real-crash')!.capabilities).toEqual(['demo.cap']);

    await sup.stop();
    expect(cleanupCounts[0]).toBe(1);
    expect(cleanupCounts[1]).toBe(1);
  });

  it('disables real plugin processes immediately without retrying on identity/apiVersion/capability/EACCES errors', async () => {
    const root = makeTempDir();
    const wrongId = writeDummyPluginDir(root, 'wrong-id', 'expected-id', {
      script: [
        `import readline from 'node:readline';`,
        `const rl = readline.createInterface({ input: process.stdin });`,
        `rl.on('line', (line) => {`,
        `  const msg = JSON.parse(line);`,
        `  if (msg.method === 'protocol.initialize') {`,
        `    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { pluginId: 'other-id', pluginVersion: '1.0.0', apiVersion: 1, capabilities: { required: [], optional: [] } } }) + '\\n');`,
        `  }`,
        `});`,
      ].join('\n'),
    });
    const wrongApi = writeDummyPluginDir(root, 'wrong-api', 'bad-api', {
      script: [
        `import readline from 'node:readline';`,
        `const rl = readline.createInterface({ input: process.stdin });`,
        `rl.on('line', (line) => {`,
        `  const msg = JSON.parse(line);`,
        `  if (msg.method === 'protocol.initialize') {`,
        `    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { pluginId: 'bad-api', pluginVersion: '1.0.0', apiVersion: 2, capabilities: { required: [], optional: [] } } }) + '\\n');`,
        `  }`,
        `});`,
      ].join('\n'),
    });
    const missingCap = writeDummyPluginDir(root, 'missing-cap', 'need-cap', {
      script: [
        `import readline from 'node:readline';`,
        `const rl = readline.createInterface({ input: process.stdin });`,
        `rl.on('line', (line) => {`,
        `  const msg = JSON.parse(line);`,
        `  if (msg.method === 'protocol.initialize') {`,
        `    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { pluginId: 'need-cap', pluginVersion: '1.0.0', apiVersion: 1, capabilities: { required: ['missing.cap'], optional: [] } } }) + '\\n');`,
        `  }`,
        `});`,
      ].join('\n'),
    });
    const nonExec = writeDummyPluginDir(root, 'non-exec', 'no-exec', {
      runtime: 'exec',
      script: '#!/bin/sh\nexit 0\n',
      chmod: 0o644,
    });

    const launchCounts = new Map<string, number>();
    const errors: string[] = [];
    const sup = trackSupervisor(
      new GatewayPluginSupervisor({
        gatewayVersion: '4.5.0',
        homeDir: path.join(root, 'home'),
        restartPolicy: { baseBackoffMs: 50 },
        onLog: () => {},
        onError: (m) => errors.push(m),
        launch: (plugin, opts) => {
          launchCounts.set(plugin.id, (launchCounts.get(plugin.id) ?? 0) + 1);
          return launchGatewayPlugin(plugin, opts);
        },
      })
    );

    sup.configure(
      makeConfig({
        plugins: [
          { path: wrongId.dir, enabled: true },
          { path: wrongApi.dir, enabled: true },
          { path: missingCap.dir, enabled: true },
          { path: nonExec.dir, enabled: true },
        ],
      })
    );

    await waitFor(() => sup.list().every((s) => s.state === 'disabled'));
    await new Promise((r) => setTimeout(r, 200));

    for (const id of ['expected-id', 'bad-api', 'need-cap', 'no-exec']) {
      expect(launchCounts.get(id)).toBe(1);
      const snap = sup.list().find((s) => s.id === id)!;
      expect(snap.state).toBe('disabled');
      expect(snap.failureCount).toBe(1);
      expect(snap.disabledReason).toBeTruthy();
    }
    expect(errors).toHaveLength(4);
  });

  it('restarts cleanly with reset failureCount when same-config /reload arrives while plugin is stopping (fake clock)', async () => {
    const root = makeTempDir();
    const p1 = writeDummyPluginDir(root, 'p1', 'reloading-stop');
    const clock = new FakeClock();
    const spawned: MockProcHandle[] = [];
    let activeCount = 0;
    let maxActive = 0;
    let nextPid = 900;

    const sup = trackSupervisor(
      new GatewayPluginSupervisor({
        gatewayVersion: '4.5.0',
        homeDir: path.join(root, 'home'),
        clock,
        onLog: () => {},
        onError: () => {},
        launch: (plugin) => {
          activeCount += 1;
          maxActive = Math.max(maxActive, activeCount);
          const handle = createMockProc(plugin, nextPid++, clock.now());
          handle.proc.onClosed(() => {
            activeCount -= 1;
          });
          spawned.push(handle);
          return handle.proc;
        },
      })
    );

    const cfg = makeConfig({ plugins: [{ path: p1.dir, enabled: true }] });
    sup.configure(cfg);
    await flushMicrotasks();

    // Accumulate 1 failure first so we also verify failureCount is reset by /reload.
    spawned[0]!.crash();
    await flushMicrotasks();
    await clock.advanceBy(1_000);
    expect(spawned).toHaveLength(2);

    const hungProc = spawned[1]!;
    hungProc.resolveReady();
    await flushMicrotasks();
    expect(sup.list().find((s) => s.id === 'reloading-stop')!.failureCount).toBe(1);

    // Trigger hang (3 missed pings) with a 3s stop delay so it stays in 'stopping'.
    hungProc.setPingHandler(() => new Promise(() => {}));
    hungProc.setStopDelay(3_000, clock);
    await clock.advanceBy(3 * (30_000 + 10_000));
    expect(sup.list().find((s) => s.id === 'reloading-stop')!.state).toBe('stopping');

    // Execute same-config /reload while stopping.
    const reloadPlan = sup.configure(cfg);
    expect(reloadPlan.restarting).toEqual(['reloading-stop']);
    expect(reloadPlan.unchanged).toEqual([]);
    await flushMicrotasks();
    // Must NOT spawn a second process before the old one finishes stopping.
    expect(spawned).toHaveLength(2);

    // Finish the old process's 3s stop: new process must start immediately after, with failureCount = 0.
    await clock.advanceBy(3_000);
    expect(spawned).toHaveLength(3);
    expect(maxActive).toBe(1);

    spawned[2]!.resolveReady();
    await flushMicrotasks();
    const snap = sup.list().find((s) => s.id === 'reloading-stop')!;
    expect(snap.state).toBe('running');
    expect(snap.pid).toBe(spawned[2]!.pid);
    expect(snap.failureCount).toBe(0);
  });

  it('restarts real plugin process cleanly when same-config /reload arrives during hang stop', async () => {
    const root = makeTempDir();
    const script = [
      `import readline from 'node:readline';`,
      `const rl = readline.createInterface({ input: process.stdin });`,
      `rl.on('line', (line) => {`,
      `  if (!line.trim()) return;`,
      `  const msg = JSON.parse(line);`,
      `  if (msg.method === 'protocol.initialize') {`,
      `    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { pluginId: 'real-hang-reload', pluginVersion: '1.0.0', apiVersion: 1, capabilities: { required: [], optional: [] } } }) + '\\n');`,
      `  } else if (msg.method === 'protocol.shutdown') {`,
      `    setTimeout(() => {`,
      `      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');`,
      `    }, 250);`,
      `  } else if (msg.method === 'protocol.exit') {`,
      `    process.exit(0);`,
      `  }`,
      `});`,
    ].join('\n');

    const p1 = writeDummyPluginDir(root, 'real-hang', 'real-hang-reload', { script });
    const sup = trackSupervisor(
      new GatewayPluginSupervisor({
        gatewayVersion: '4.5.0',
        homeDir: path.join(root, 'home'),
        restartPolicy: { pingIntervalMs: 60, pingTimeoutMs: 60, maxMissedPings: 3, baseBackoffMs: 200 },
        onLog: () => {},
        onError: () => {},
      })
    );

    const cfg = makeConfig({ plugins: [{ path: p1.dir, enabled: true }] });
    sup.configure(cfg);
    await waitFor(() => sup.list().some((s) => s.id === 'real-hang-reload' && s.state === 'running'));
    const pid1 = sup.list().find((s) => s.id === 'real-hang-reload')!.pid!;

    // Wait until 3 missed pings put it into 'stopping' (shutdown takes 250ms).
    await waitFor(() => sup.list().some((s) => s.id === 'real-hang-reload' && s.state === 'stopping'));
    const reloadPlan = sup.configure(cfg);
    expect(reloadPlan.restarting).toEqual(['real-hang-reload']);

    await waitFor(() => {
      const snap = sup.list().find((s) => s.id === 'real-hang-reload');
      return snap?.state === 'running' && snap.pid !== undefined && snap.pid !== pid1;
    });
    const finalSnap = sup.list().find((s) => s.id === 'real-hang-reload')!;
    expect(finalSnap.failureCount).toBe(0);
  });
});
