/**
 * Dual-SDK Gateway Plugin Integration Tests (A17).
 *
 * Prerequisites (must be built before invoking vitest directly; missing artifacts fail loudly):
 *   node scripts/test-sdk.mjs build-examples
 *   (builds examples/gateway-go/bin/echo-go, sdk/typescript/dist/, examples/gateway-typescript/dist/)
 *
 * Run all scenarios (builds examples automatically, strips FLEETHERD_* / TALKCODE_*):
 *   npm run test:plugins
 *
 * Run a single scenario:
 *   npx vitest run test/gateway-plugins/dual-sdk-integration.test.ts -t "scenario 1"
 *   npx vitest run test/gateway-plugins/dual-sdk-integration.test.ts -t "scenario 2"
 *   npx vitest run test/gateway-plugins/dual-sdk-integration.test.ts -t "scenario 3"
 *   npx vitest run test/gateway-plugins/dual-sdk-integration.test.ts -t "scenario 4"
 *   (or: npm run test:plugins -- -t "scenario 2")
 *
 * Where to look on failure:
 *   1. Timeout diagnostics in Vitest output include gateway stdout/stderr and /api/gateway-plugins state.
 *   2. Per-plugin stderr is fetched via GET /api/gateway-plugins/logs?id=<pluginId>.
 *   3. Isolate SDK vs. gateway issues with: npm run test:sdk-go && npm run test:sdk-ts
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { parseConfig, type Config } from '../../src/config/schema.js';
import { createPluginCapabilityRegistry } from '../../src/daemon/plugins/capabilities.js';
import {
  launchGatewayPlugin,
  type RunningGatewayPlugin,
} from '../../src/daemon/plugins/launcher.js';
import { validateGatewayPluginDir } from '../../src/daemon/plugins/manifest.js';
import { PROTOCOL_METHODS } from '../../src/daemon/plugins/protocol.js';
import { registerSessionsActionsCapability } from '../../src/daemon/plugins/session-actions.js';
import {
  GatewayPluginSupervisor,
  type GatewayPluginSupervisorConfig,
} from '../../src/daemon/plugins/supervisor.js';
import { startGateway, type DaemonPluginOption, type GatewayHandle } from '../e2e/webui/harness.js';
import {
  GO_EXAMPLE_BIN,
  GO_EXAMPLE_DIR,
  REPO_ROOT,
  TS_EXAMPLE_DIR,
  TS_EXAMPLE_ENTRY,
  assertApiMatchesPs,
  assertBuiltExamples,
  createDisabledProbePlugin,
  createSettingsProbePlugin,
  findApiPlugin,
  findPluginPids,
  isProcessAlive,
  killPidsBestEffort,
  listDescendantProcesses,
  loginWebui,
  makeTempRoot,
  rewriteGatewayPluginsConfig,
  waitFor,
  type PluginPsSpec,
} from './plugin-test-helpers.js';

const rootPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
  version: string;
};

const activeGateways = new Set<GatewayHandle>();
const activeSupervisors = new Set<GatewayPluginSupervisor>();
const activeRunningPlugins = new Set<RunningGatewayPlugin>();
const activeTempDirs = new Set<string>();
let signalCleanupRegistered = false;

function registerSignalCleanup(): void {
  if (signalCleanupRegistered) return;
  signalCleanupRegistered = true;
  const forceCleanup = (): void => {
    for (const gw of activeGateways) {
      const pid = gw.pid();
      if (pid) {
        killPidsBestEffort(listDescendantProcesses(pid).map((p) => p.pid));
        killPidsBestEffort([pid]);
      }
      try {
        fs.rmSync(gw.rootDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
    for (const dir of activeTempDirs) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  };
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.once(sig, () => {
      forceCleanup();
      process.exit(128 + (sig === 'SIGINT' ? 2 : 15));
    });
  }
}

function trackTempDir(prefix?: string): string {
  const dir = makeTempRoot(prefix);
  activeTempDirs.add(dir);
  return dir;
}

async function launchIsolatedGateway(
  gatewayPlugins: readonly DaemonPluginOption[]
): Promise<{ gateway: GatewayHandle; gatewayPid: number }> {
  const gateway = await startGateway({
    title: 'fleetherd-plugin-it',
    gatewayPlugins,
  });
  activeGateways.add(gateway);
  const gatewayPid = gateway.pid();
  if (!gatewayPid) {
    throw new Error('Started gateway handle did not report a PID');
  }
  return { gateway, gatewayPid };
}

function makeSupervisorConfig(
  plugins: readonly { path: string; enabled: boolean }[]
): GatewayPluginSupervisorConfig {
  const cfg = parseConfig({
    agents: [{ id: 'main', harness: 'claude', cwd: '/tmp/plugin-it-agent' }],
    platforms: { web: { type: 'webui', port: 18787, token: 'supervisor-it-token-123456' } },
    routing: { default: 'main' },
    plugins: [...plugins],
  }) as Config;
  return { agents: cfg.agents, platforms: cfg.platforms, plugins: cfg.plugins };
}

beforeAll(() => {
  registerSignalCleanup();
  assertBuiltExamples();
});

afterEach(async () => {
  for (const proc of [...activeRunningPlugins]) {
    activeRunningPlugins.delete(proc);
    await proc.stop('test cleanup').catch(() => {});
  }
  for (const sup of [...activeSupervisors]) {
    activeSupervisors.delete(sup);
    await sup.stop().catch(() => {});
  }
  for (const gw of [...activeGateways]) {
    activeGateways.delete(gw);
    const pid = gw.pid();
    const descendants = pid ? listDescendantProcesses(pid).map((p) => p.pid) : [];
    await gw.stop().catch(() => {});
    killPidsBestEffort(descendants);
  }
  for (const dir of [...activeTempDirs]) {
    activeTempDirs.delete(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('dual-SDK gateway plugin integration (A17)', () => {
  it('scenario 1: dual-SDK normal handshake, bidirectional interleaved ping, disabled plugin isolation, and clean shutdown', async () => {
    const tmpRoot = trackTempDir();
    const disabled = createDisabledProbePlugin(tmpRoot, 'disabled-probe');

    const { gateway, gatewayPid } = await launchIsolatedGateway([
      { path: GO_EXAMPLE_DIR, enabled: true },
      { path: TS_EXAMPLE_DIR, enabled: true },
      { path: disabled.dir, enabled: false },
    ]);
    const api = await loginWebui(gateway.baseUrl, gateway.secret);
    const specs: PluginPsSpec[] = [
      { id: 'echo-go', dirName: 'gateway-go', pathNeedle: GO_EXAMPLE_BIN },
      { id: 'echo-typescript', dirName: 'gateway-typescript', pathNeedle: TS_EXAMPLE_ENTRY },
      { id: 'disabled-probe', dirName: 'disabled-probe', pathNeedle: disabled.entryPath },
    ];

    // Wait for both enabled example plugins to complete handshake.
    await waitFor(
      async () => {
        const items = await api.list();
        const go = findApiPlugin(items, specs[0]!);
        const ts = findApiPlugin(items, specs[1]!);
        const off = findApiPlugin(items, specs[2]!);
        return go?.state === 'running' && ts?.state === 'running' && off?.state === 'disabled';
      },
      {
        timeoutMs: 15_000,
        label: 'echo-go and echo-typescript running, disabled-probe disabled',
        diagnose: async () => `${JSON.stringify(await api.list(), null, 2)}\n${gateway.readLogs()}`,
      }
    );

    const matched = await assertApiMatchesPs(api, gatewayPid, specs);
    const goPid = matched.get('echo-go')!.pids[0]!;
    const tsPid = matched.get('echo-typescript')!.pids[0]!;
    expect(matched.get('disabled-probe')!.pids).toEqual([]);

    // Verify plugin -> gateway ping replies recorded in each plugin's stderr logs without cross-talk.
    const goLogs = await waitFor(
      async () => {
        const logs = await api.logs('echo-go');
        const text = logs.entries.map((e) => e.line).join('\n');
        return text.includes('hello-from-echo-go') ? text : false;
      },
      {
        timeoutMs: 10_000,
        label: 'echo-go plugin->gateway ping reply in logs',
        diagnose: async () => JSON.stringify(await api.logs('echo-go'), null, 2),
      }
    );
    expect(goLogs).toContain('[echo-go] gateway ping result:');
    expect(goLogs).not.toContain('hello-from-echo-typescript');

    const tsLogs = await waitFor(
      async () => {
        const logs = await api.logs('echo-typescript');
        const text = logs.entries.map((e) => e.line).join('\n');
        return text.includes('hello-from-echo-typescript') ? text : false;
      },
      {
        timeoutMs: 10_000,
        label: 'echo-typescript plugin->gateway ping reply in logs',
        diagnose: async () => JSON.stringify(await api.logs('echo-typescript'), null, 2),
      }
    );
    expect(tsLogs).toContain('[echo-typescript] gateway ping reply:');
    expect(tsLogs).not.toContain('hello-from-echo-go');

    // Stop gateway and verify zero residual processes and temp root cleanup.
    const gatewayRootDir = gateway.rootDir;
    activeGateways.delete(gateway);
    await gateway.stop();

    await waitFor(
      () => !isProcessAlive(gatewayPid) && !isProcessAlive(goPid) && !isProcessAlive(tsPid),
      {
        timeoutMs: 10_000,
        label: 'gateway and plugin processes to exit cleanly',
        diagnose: () =>
          JSON.stringify({
            gatewayAlive: isProcessAlive(gatewayPid),
            goAlive: isProcessAlive(goPid),
            tsAlive: isProcessAlive(tsPid),
          }),
      }
    );
    expect(fs.existsSync(gatewayRootDir)).toBe(false);

    // Bidirectional simultaneous & interleaved ping against both real compiled example binaries.
    const goValidated = validateGatewayPluginDir(GO_EXAMPLE_DIR, rootPkg.version);
    const tsValidated = validateGatewayPluginDir(TS_EXAMPLE_DIR, rootPkg.version);
    expect(goValidated.ok).toBe(true);
    expect(tsValidated.ok).toBe(true);
    if (!goValidated.ok || !tsValidated.ok) return;

    const registry = createPluginCapabilityRegistry();
    registerSessionsActionsCapability(registry);
    const goStderr: string[] = [];
    const tsStderr: string[] = [];
    const goProc = launchGatewayPlugin(goValidated.plugin, {
      gatewayVersion: rootPkg.version,
      registry,
      onStderr: (line) => goStderr.push(line.line),
    });
    const tsProc = launchGatewayPlugin(tsValidated.plugin, {
      gatewayVersion: rootPkg.version,
      registry,
      onStderr: (line) => tsStderr.push(line.line),
    });
    activeRunningPlugins.add(goProc);
    activeRunningPlugins.add(tsProc);

    const [goInfo, tsInfo] = await Promise.all([goProc.ready, tsProc.ready]);
    expect(goInfo.pluginId).toBe('echo-go');
    expect(tsInfo.pluginId).toBe('echo-typescript');

    // Fire simultaneous interleaved gateway -> plugin pings to both SDKs while onInitialized plugin -> gateway pings run.
    const interleaved = await Promise.all([
      goProc.session!.request(PROTOCOL_METHODS.ping, { payload: 'gw-to-go-1' }),
      tsProc.session!.request(PROTOCOL_METHODS.ping, { payload: 'gw-to-ts-1' }),
      goProc.session!.request(PROTOCOL_METHODS.ping, { payload: 'gw-to-go-2' }),
      tsProc.session!.request(PROTOCOL_METHODS.ping, { payload: 'gw-to-ts-2' }),
      goProc.session!.request(PROTOCOL_METHODS.ping, { payload: 'gw-to-go-3' }),
      tsProc.session!.request(PROTOCOL_METHODS.ping, { payload: 'gw-to-ts-3' }),
    ]);
    expect(interleaved).toEqual([
      { ok: true, echo: 'gw-to-go-1' },
      { ok: true, echo: 'gw-to-ts-1' },
      { ok: true, echo: 'gw-to-go-2' },
      { ok: true, echo: 'gw-to-ts-2' },
      { ok: true, echo: 'gw-to-go-3' },
      { ok: true, echo: 'gw-to-ts-3' },
    ]);

    await waitFor(
      () =>
        goStderr.some((l) => l.includes('hello-from-echo-go')) &&
        tsStderr.some((l) => l.includes('hello-from-echo-typescript')),
      { timeoutMs: 5_000, label: 'both real example plugins to log plugin->gateway ping replies' }
    );
    expect(goStderr.join('\n')).not.toContain('hello-from-echo-typescript');
    expect(tsStderr.join('\n')).not.toContain('hello-from-echo-go');

    await Promise.all([goProc.stop('done'), tsProc.stop('done')]);
    activeRunningPlugins.delete(goProc);
    activeRunningPlugins.delete(tsProc);
  });

  it('scenario 2: SIGKILL recovery respects A10 backoff while survivor stays healthy and bidirectional RPC recovers', async () => {
    const tmpRoot = trackTempDir();
    const probe = createSettingsProbePlugin(tmpRoot, 'settings-probe');

    const { gateway, gatewayPid } = await launchIsolatedGateway([
      { path: GO_EXAMPLE_DIR, enabled: true },
      { path: TS_EXAMPLE_DIR, enabled: true },
      { path: probe.dir, enabled: true },
    ]);
    const api = await loginWebui(gateway.baseUrl, gateway.secret);
    const specs: PluginPsSpec[] = [
      { id: 'echo-go', pathNeedle: GO_EXAMPLE_BIN },
      { id: 'echo-typescript', pathNeedle: TS_EXAMPLE_ENTRY },
      { id: 'settings-probe', pathNeedle: probe.entryPath },
    ];

    await waitFor(
      async () => {
        const items = await api.list();
        return ['echo-go', 'echo-typescript', 'settings-probe'].every(
          (id) => items.find((p) => p.id === id)?.state === 'running'
        );
      },
      {
        timeoutMs: 15_000,
        label: 'all three plugins running before SIGKILL',
        diagnose: async () => `${JSON.stringify(await api.list(), null, 2)}\n${gateway.readLogs()}`,
      }
    );

    const before = await assertApiMatchesPs(api, gatewayPid, specs);
    const oldGoPid = before.get('echo-go')!.pids[0]!;
    const tsPid = before.get('echo-typescript')!.pids[0]!;
    const probePid = before.get('settings-probe')!.pids[0]!;

    await waitFor(
      async () => {
        const logs = await api.logs('echo-go');
        return logs.entries.filter((e) => e.line.includes('hello-from-echo-go')).length >= 1;
      },
      { timeoutMs: 10_000, label: 'initial echo-go ping log before SIGKILL' }
    );

    // Kill echo-go with SIGKILL and immediately verify surviving plugins remain healthy.
    const killedAt = Date.now();
    process.kill(oldGoPid, 'SIGKILL');

    await waitFor(() => !isProcessAlive(oldGoPid), {
      timeoutMs: 5_000,
      label: 'killed echo-go PID to exit',
    });

    // While echo-go is down / backing off, echo-typescript and settings-probe keep running and serve RPC.
    expect(findPluginPids(gatewayPid, TS_EXAMPLE_ENTRY)).toEqual([tsPid]);
    expect(findPluginPids(gatewayPid, probe.entryPath)).toEqual([probePid]);

    const liveUpdate = await api.updateSettings({
      id: 'settings-probe',
      revision: 0,
      set: { greeting: 'while-go-down' },
    });
    expect(liveUpdate.status).toBe(200);
    expect(liveUpdate.body.status).toBe('applied');

    // Wait for echo-go to auto-restart per A10 backoff (DEFAULT_PLUGIN_RESTART_POLICY.baseBackoffMs = 1000ms).
    const newGoPid = await waitFor(
      async () => {
        const items = await api.list();
        const go = items.find((p) => p.id === 'echo-go');
        const pids = findPluginPids(gatewayPid, GO_EXAMPLE_BIN);
        if (go?.state === 'running' && pids.length === 1 && pids[0] !== oldGoPid) {
          return pids[0]!;
        }
        return false;
      },
      {
        timeoutMs: 15_000,
        label: 'echo-go to auto-restart with a new PID',
        diagnose: async () => `${JSON.stringify(await api.list(), null, 2)}\n${gateway.readLogs()}`,
      }
    );
    const recoveryElapsedMs = Date.now() - killedAt;
    expect(newGoPid).not.toBe(oldGoPid);
    expect(recoveryElapsedMs).toBeGreaterThanOrEqual(800);

    const after = await assertApiMatchesPs(api, gatewayPid, specs);
    expect(after.get('echo-go')!.item.failureCount).toBeGreaterThanOrEqual(1);
    expect(after.get('echo-typescript')!.pids).toEqual([tsPid]);
    expect(after.get('settings-probe')!.pids).toEqual([probePid]);

    // Verify restarted echo-go completed a fresh plugin -> gateway ping.
    await waitFor(
      async () => {
        const logs = await api.logs('echo-go');
        return logs.entries.filter((e) => e.line.includes('hello-from-echo-go')).length >= 2;
      },
      {
        timeoutMs: 10_000,
        label: 'restarted echo-go to log a second gateway ping result',
        diagnose: async () => JSON.stringify(await api.logs('echo-go'), null, 2),
      }
    );

    // Also verify gateway -> plugin ping immediately on restarted echo-go via real-binary supervisor.
    const supDataDir = trackTempDir('fleetherd-sup-rec-');
    const latestProcs = new Map<string, RunningGatewayPlugin>();
    const supervisor = new GatewayPluginSupervisor({
      gatewayVersion: rootPkg.version,
      configDir: supDataDir,
      restartPolicy: { baseBackoffMs: 250, maxBackoffMs: 1_000 },
      launch: (plugin, opts) => {
        const proc = launchGatewayPlugin(plugin, opts);
        latestProcs.set(plugin.id, proc);
        return proc;
      },
    });
    activeSupervisors.add(supervisor);

    supervisor.configure(
      makeSupervisorConfig([
        { path: GO_EXAMPLE_DIR, enabled: true },
        { path: TS_EXAMPLE_DIR, enabled: true },
      ])
    );
    await waitFor(
      () =>
        supervisor.list().find((s) => s.id === 'echo-go')?.state === 'running' &&
        supervisor.list().find((s) => s.id === 'echo-typescript')?.state === 'running',
      { timeoutMs: 10_000, label: 'supervisor dual real binaries running' }
    );

    const supGoOld = latestProcs.get('echo-go')!;
    const supTs = latestProcs.get('echo-typescript')!;
    expect(supGoOld.pid).toBeDefined();
    process.kill(supGoOld.pid!, 'SIGKILL');

    // Survivor answers gateway -> plugin ping while echo-go is down.
    const survivorReply = await supTs.session!.request(PROTOCOL_METHODS.ping, {
      payload: 'survivor-during-recovery',
    });
    expect(survivorReply).toEqual({ ok: true, echo: 'survivor-during-recovery' });

    // Wait for restarted echo-go and verify gateway -> plugin ping succeeds on the new process.
    const supGoNew = await waitFor(
      () => {
        const current = latestProcs.get('echo-go');
        const snap = supervisor.list().find((s) => s.id === 'echo-go');
        return current && current !== supGoOld && snap?.state === 'running' ? current : false;
      },
      { timeoutMs: 10_000, label: 'supervisor echo-go restart' }
    );
    const recoveredReply = await supGoNew.session!.request(PROTOCOL_METHODS.ping, {
      payload: 'recovered-go-ping',
    });
    expect(recoveredReply).toEqual({ ok: true, echo: 'recovered-go-ping' });
  });

  it('scenario 3: SIGHUP config reload starts enabled plugin, stops disabled plugin, and keeps unchanged plugin PID', async () => {
    const tmpRoot = trackTempDir();
    const probe = createSettingsProbePlugin(tmpRoot, 'settings-probe');

    const { gateway, gatewayPid } = await launchIsolatedGateway([
      { path: GO_EXAMPLE_DIR, enabled: true },
      { path: TS_EXAMPLE_DIR, enabled: true },
      { path: probe.dir, enabled: false },
    ]);
    const api = await loginWebui(gateway.baseUrl, gateway.secret);
    const specs: PluginPsSpec[] = [
      { id: 'echo-go', dirName: 'gateway-go', pathNeedle: GO_EXAMPLE_BIN },
      { id: 'echo-typescript', dirName: 'gateway-typescript', pathNeedle: TS_EXAMPLE_ENTRY },
      { id: 'settings-probe', dirName: 'settings-probe', pathNeedle: probe.entryPath },
    ];

    await waitFor(
      async () => {
        const items = await api.list();
        return (
          findApiPlugin(items, specs[0]!)?.state === 'running' &&
          findApiPlugin(items, specs[1]!)?.state === 'running' &&
          findApiPlugin(items, specs[2]!)?.state === 'disabled'
        );
      },
      {
        timeoutMs: 15_000,
        label: 'initial states before SIGHUP reload',
        diagnose: async () => `${JSON.stringify(await api.list(), null, 2)}\n${gateway.readLogs()}`,
      }
    );

    const before = await assertApiMatchesPs(api, gatewayPid, specs);
    const goPidBefore = before.get('echo-go')!.pids[0]!;
    const tsPidBefore = before.get('echo-typescript')!.pids[0]!;
    expect(before.get('settings-probe')!.pids).toEqual([]);

    // Edit config: keep echo-go enabled, disable echo-typescript, enable settings-probe.
    rewriteGatewayPluginsConfig(gateway, [
      { path: GO_EXAMPLE_DIR, enabled: true },
      { path: TS_EXAMPLE_DIR, enabled: false },
      { path: probe.dir, enabled: true },
    ]);
    process.kill(gatewayPid, 'SIGHUP');

    await waitFor(
      async () => {
        const items = await api.list();
        return (
          findApiPlugin(items, specs[0]!)?.state === 'running' &&
          findApiPlugin(items, specs[1]!)?.state === 'disabled' &&
          findApiPlugin(items, specs[2]!)?.state === 'running'
        );
      },
      {
        timeoutMs: 15_000,
        label: 'SIGHUP reload to reconcile plugin states',
        diagnose: async () => `${JSON.stringify(await api.list(), null, 2)}\n${gateway.readLogs()}`,
      }
    );

    const after = await assertApiMatchesPs(api, gatewayPid, specs);
    expect(after.get('echo-go')!.pids).toEqual([goPidBefore]);
    expect(after.get('echo-typescript')!.pids).toEqual([]);
    expect(isProcessAlive(tsPidBefore)).toBe(false);
    expect(after.get('settings-probe')!.pids.length).toBe(1);

    await waitFor(
      async () => {
        const logs = await api.logs('settings-probe');
        return logs.entries.some((e) => e.line.includes('hello-from-settings-probe'));
      },
      { timeoutMs: 10_000, label: 'newly enabled settings-probe to log initial ping' }
    );
  });

  it('scenario 4: HTTP status matches ps at every step and settings updates reach the running plugin', async () => {
    const tmpRoot = trackTempDir();
    const probe = createSettingsProbePlugin(tmpRoot, 'settings-probe');
    const disabled = createDisabledProbePlugin(tmpRoot, 'disabled-probe');

    const { gateway, gatewayPid } = await launchIsolatedGateway([
      { path: GO_EXAMPLE_DIR, enabled: true },
      { path: TS_EXAMPLE_DIR, enabled: true },
      { path: probe.dir, enabled: true },
      { path: disabled.dir, enabled: false },
    ]);
    const api = await loginWebui(gateway.baseUrl, gateway.secret);
    const specs: PluginPsSpec[] = [
      { id: 'echo-go', dirName: 'gateway-go', pathNeedle: GO_EXAMPLE_BIN },
      { id: 'echo-typescript', dirName: 'gateway-typescript', pathNeedle: TS_EXAMPLE_ENTRY },
      { id: 'settings-probe', dirName: 'settings-probe', pathNeedle: probe.entryPath },
      { id: 'disabled-probe', dirName: 'disabled-probe', pathNeedle: disabled.entryPath },
    ];

    await waitFor(
      async () => {
        const items = await api.list();
        return (
          findApiPlugin(items, specs[0]!)?.state === 'running' &&
          findApiPlugin(items, specs[1]!)?.state === 'running' &&
          findApiPlugin(items, specs[2]!)?.state === 'running' &&
          findApiPlugin(items, specs[3]!)?.state === 'disabled'
        );
      },
      {
        timeoutMs: 15_000,
        label: 'all plugins ready in scenario 4',
        diagnose: async () => `${JSON.stringify(await api.list(), null, 2)}\n${gateway.readLogs()}`,
      }
    );

    await assertApiMatchesPs(api, gatewayPid, specs);

    const detailBefore = await api.detail('settings-probe');
    expect(detailBefore.plugin.state).toBe('running');
    expect(detailBefore.settings?.revision).toBe(0);
    const initialItems = detailBefore.settings?.groups.flatMap((g) => g.items) ?? [];
    expect(initialItems.find((i) => i.key === 'greeting')?.value).toBe('hello');
    expect(initialItems.find((i) => i.key === 'interval.sec')?.value).toBe(15);

    // Apply live settings update via HTTP API and verify plugin receives it via settings.changed.
    const updateRes = await api.updateSettings({
      id: 'settings-probe',
      revision: 0,
      set: { greeting: 'hello-live', 'interval.sec': 42 },
    });
    expect(updateRes.status).toBe(200);
    expect(updateRes.body.ok).toBe(true);
    expect(updateRes.body.status).toBe('applied');
    expect(updateRes.body.revision).toBe(1);

    const detailAfter = await api.detail('settings-probe');
    expect(detailAfter.settings?.revision).toBe(1);
    const updatedItems = detailAfter.settings?.groups.flatMap((g) => g.items) ?? [];
    expect(updatedItems.find((i) => i.key === 'greeting')?.value).toBe('hello-live');
    expect(updatedItems.find((i) => i.key === 'interval.sec')?.value).toBe(42);

    // Confirm via plugin stderr logs that settings.changed arrived and triggered a follow-up ping.
    const probeLogText = await waitFor(
      async () => {
        const logs = await api.logs('settings-probe');
        const text = logs.entries.map((e) => e.line).join('\n');
        return text.includes('ping-after-settings:hello-live') ? text : false;
      },
      {
        timeoutMs: 10_000,
        label: 'settings-probe to log settings.changed and follow-up ping reply',
        diagnose: async () => JSON.stringify(await api.logs('settings-probe'), null, 2),
      }
    );
    expect(probeLogText).toContain('[settings-probe] settings.changed:');
    expect(probeLogText).toContain('"greeting":"hello-live"');
    expect(probeLogText).toContain('"interval.sec":42');

    // Stale revision must be rejected with 409 and leave stored settings intact.
    const staleRes = await api.updateSettings({
      id: 'settings-probe',
      revision: 0,
      set: { greeting: 'stale-write' },
    });
    expect(staleRes.status).toBe(409);
    expect(staleRes.body.code).toBe('revision_mismatch');

    await assertApiMatchesPs(api, gatewayPid, specs);
  });
});
