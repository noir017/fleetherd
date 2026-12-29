import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { PROTOCOL_ERROR_CODES } from '../../src/daemon/plugins/protocol.js';
import { GatewayPluginSupervisor } from '../../src/daemon/plugins/supervisor.js';
import { startGateway, type GatewayHandle } from '../e2e/webui/harness.js';
import {
  GO_COLLAB_DIR,
  TS_COLLAB_DIR,
  assertBuiltExamples,
  findApiPlugin,
  findPluginPids,
  isProcessAlive,
  killPidsBestEffort,
  listDescendantProcesses,
  loginWebui,
  waitFor,
} from './plugin-test-helpers.js';

interface PluginSessionLike {
  request(method: string, params?: Record<string, unknown>): Promise<unknown>;
}

interface CollabState {
  readonly pluginId: string;
  readonly pid: number;
  readonly peerAccess: string;
  readonly localCount: number;
  readonly localEntries: ReadonlyArray<{ seq: number; note: string; caller: string; operationId?: string }>;
  readonly peerStatusHistory: readonly string[];
  readonly peerEvents: ReadonlyArray<{ id: string; type: string; object: string; data: unknown }>;
  readonly peerSubId: string;
}

const activeSupervisors = new Set<GatewayPluginSupervisor>();
const activeGateways = new Set<GatewayHandle>();
const tempDirs: string[] = [];

beforeAll(() => {
  assertBuiltExamples();
});

afterEach(async () => {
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
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = 'gw-collab-it-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Copies a built example directory into an isolated temp folder to prove standalone portability. */
function copyPluginDir(srcDir: string, destDir: string): string {
  fs.cpSync(srcDir, destDir, { recursive: true });
  return destDir;
}

function getRunningSession(sup: GatewayPluginSupervisor, id: string): PluginSessionLike | undefined {
  const active = (
    sup as unknown as {
      active: Map<string, { state: string; proc: { session?: PluginSessionLike } }>;
    }
  ).active;
  const entry = active.get(id);
  return entry?.state === 'running' ? entry.proc.session : undefined;
}

async function startCollabSupervisor(
  pluginDirs: readonly string[],
  opts?: { readonly restartBackoffMs?: number }
): Promise<{ sup: GatewayPluginSupervisor; cfgDir: string; logs: string[] }> {
  const root = makeTempDir('gw-collab-sup-');
  const cfgDir = path.join(root, 'cfg');
  fs.mkdirSync(cfgDir, { recursive: true });
  const logs: string[] = [];
  const backoff = opts?.restartBackoffMs ?? 50;
  const sup = new GatewayPluginSupervisor({
    configDir: cfgDir,
    homeDir: root,
    gatewayVersion: '4.2.0',
    restartPolicy: { initialBackoffMs: backoff, maxBackoffMs: backoff * 2 },
    onLog: (line) => logs.push(line),
  });
  activeSupervisors.add(sup);
  sup.configure({
    agents: [],
    platforms: {},
    plugins: pluginDirs.map((p) => ({ path: p, enabled: true })),
  });
  return { sup, cfgDir, logs };
}

async function waitRunning(sup: GatewayPluginSupervisor, ids: readonly string[]): Promise<void> {
  await waitFor(
    () => ids.every((id) => getRunningSession(sup, id) !== undefined),
    {
      timeoutMs: 15_000,
      label: `plugins running: ${ids.join(', ')}`,
      diagnose: () => JSON.stringify(sup.list(), null, 2),
    }
  );
}

function createModifiedTsVariant(
  root: string,
  id: string,
  mutateManifest: (manifest: Record<string, unknown>) => void
): string {
  const dir = copyPluginDir(TS_COLLAB_DIR, path.join(root, id));
  const manifestPath = path.join(dir, 'fleetherd-gateway-plugin.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
  manifest.id = id;
  mutateManifest(manifest);
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
  const entryPath = path.join(dir, 'dist', 'index.js');
  const code = fs.readFileSync(entryPath, 'utf8').replace("const PLUGIN_ID = 'collab-typescript';", `const PLUGIN_ID = '${id}';`);
  fs.writeFileSync(entryPath, code, 'utf8');
  return dir;
}

describe('A21 collaborative Go <-> TypeScript gateway plugins', () => {
  it('supports bidirectional discovery, read, side-effecting write with opId, and event delivery from copied dirs', async () => {
    const tmp = makeTempDir();
    const goDir = copyPluginDir(GO_COLLAB_DIR, path.join(tmp, 'copied-go'));
    const tsDir = copyPluginDir(TS_COLLAB_DIR, path.join(tmp, 'copied-ts'));
    const { sup, logs } = await startCollabSupervisor([goDir, tsDir]);
    await waitRunning(sup, ['collab-go', 'collab-typescript']);

    const goSess = getRunningSession(sup, 'collab-go')!;
    const tsSess = getRunningSession(sup, 'collab-typescript')!;

    // Direction 1: Go -> TS
    const goDisc = (await goSess.request('collab.discover', {})) as {
      services: Array<{ id: string; status: string; actions: Array<{ id: string; effect: boolean }>; events: Array<{ id: string }> }>;
    };
    expect(goDisc.services).toHaveLength(1);
    expect(goDisc.services[0]).toMatchObject({ id: 'collab.typescript', status: 'available' });

    const goRead = (await goSess.request('collab.read-peer', {})) as { provider: string; caller: string; count: number };
    expect(goRead).toMatchObject({ provider: 'collab-typescript', caller: 'collab-go', count: 0 });

    await goSess.request('collab.ensure-subscribed', {});
    const goWrite = (await goSess.request('collab.write-peer', { note: 'from-go', operationId: 'op-go-1' })) as {
      provider: string;
      caller: string;
      operationId: string;
      count: number;
    };
    expect(goWrite).toMatchObject({
      provider: 'collab-typescript',
      caller: 'collab-go',
      operationId: 'op-go-1',
      count: 1,
    });

    await waitFor(
      async () => {
        const st = (await goSess.request('collab.state', {})) as CollabState;
        return st.peerEvents.some((e) => e.id === 'ts-entry-1');
      },
      { timeoutMs: 10_000, label: 'collab-go receives ts-entry-1 event' }
    );

    // Direction 2: TS -> Go
    const tsDisc = (await tsSess.request('collab.discover', {})) as {
      services: Array<{ id: string; status: string }>;
    };
    expect(tsDisc.services[0]).toMatchObject({ id: 'collab.go', status: 'available' });

    const tsRead = (await tsSess.request('collab.read-peer', {})) as { provider: string; caller: string; count: number };
    expect(tsRead).toMatchObject({ provider: 'collab-go', caller: 'collab-typescript', count: 0 });

    await tsSess.request('collab.ensure-subscribed', {});
    const tsWrite = (await tsSess.request('collab.write-peer', { note: 'from-ts', operationId: 'op-ts-1' })) as {
      provider: string;
      caller: string;
      operationId: string;
      count: number;
    };
    expect(tsWrite).toMatchObject({
      provider: 'collab-go',
      caller: 'collab-typescript',
      operationId: 'op-ts-1',
      count: 1,
    });

    await waitFor(
      async () => {
        const st = (await tsSess.request('collab.state', {})) as CollabState;
        return st.peerEvents.some((e) => e.id === 'go-entry-1');
      },
      { timeoutMs: 10_000, label: 'collab-typescript receives go-entry-1 event' }
    );

    // Zero confirmation prompts occurred during plugin-to-plugin collaboration.
    expect(logs.some((l) => /confirm|approval/i.test(l))).toBe(false);
  }, 30_000);

  it('rejects undeclared uses, version mismatch, and forged origin without executing provider', async () => {
    const tmp = makeTempDir();
    const goDir = copyPluginDir(GO_COLLAB_DIR, path.join(tmp, 'go'));
    const noUsesDir = createModifiedTsVariant(tmp, 'no-uses-caller', (m) => {
      const svcs = m.services as Record<string, unknown>;
      svcs.provides = [];
      svcs.uses = [];
    });
    const badVerDir = createModifiedTsVariant(tmp, 'bad-ver-caller', (m) => {
      const svcs = m.services as Record<string, unknown>;
      svcs.provides = [];
      svcs.uses = [{ id: 'collab.go', version: '^2.0.0', actions: ['list', 'append'], events: ['entry.added'] }];
    });
    const tsDir = copyPluginDir(TS_COLLAB_DIR, path.join(tmp, 'ts'));

    const { sup } = await startCollabSupervisor([goDir, tsDir, noUsesDir, badVerDir]);
    await waitRunning(sup, ['collab-go', 'collab-typescript', 'no-uses-caller', 'bad-ver-caller']);

    const goSess = getRunningSession(sup, 'collab-go')!;
    const tsSess = getRunningSession(sup, 'collab-typescript')!;
    const noUsesSess = getRunningSession(sup, 'no-uses-caller')!;
    const badVerSess = getRunningSession(sup, 'bad-ver-caller')!;

    // 1. Missing `uses` in manifest
    await expect(
      noUsesSess.request('collab.call-raw', { service: 'collab.go', action: 'append', params: { note: 'x' }, operationId: 'op-rej-1' })
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
      data: { reason: 'service_not_declared' },
    });

    // 2. Version mismatch
    const badDisc = (await badVerSess.request('collab.discover', {})) as { services: Array<{ status: string }> };
    expect(badDisc.services[0]?.status).toBe('version_mismatch');
    await expect(
      badVerSess.request('collab.write-peer', { note: 'x', operationId: 'op-rej-2' })
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.CAPABILITY_UNAVAILABLE,
      data: { reason: 'version_mismatch' },
    });

    // 3. Forged origin: invalid parent token rejected, and spoofed caller field ignored by gateway
    await expect(
      tsSess.request('collab.write-peer', { note: 'spoof', operationId: 'op-rej-3', parent: 'forged-token-xyz' })
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.INVALID_PARAMS,
      data: { reason: 'invalid_parent' },
    });

    const spoofRead = (await tsSess.request('collab.call-raw', {
      service: 'collab.go',
      action: 'list',
      caller: 'forged-admin',
      context: { caller: 'forged-admin' },
    })) as { caller: string; chain: string[] };
    expect(spoofRead.caller).toBe('collab-typescript');
    expect(spoofRead.chain).toEqual(['collab-typescript']);

    // Provider side-effect count stayed 0 across all rejections
    const goState = (await goSess.request('collab.state', {})) as CollabState;
    expect(goState.localCount).toBe(0);
  }, 30_000);

  it('enforces live peer.access read/write toggle without restart (supervisor and WebUI HTTP API)', async () => {
    const tmp = makeTempDir();
    const goDir = copyPluginDir(GO_COLLAB_DIR, path.join(tmp, 'go'));
    const tsDir = copyPluginDir(TS_COLLAB_DIR, path.join(tmp, 'ts'));
    const { sup } = await startCollabSupervisor([goDir, tsDir]);
    await waitRunning(sup, ['collab-go', 'collab-typescript']);

    const goSess = getRunningSession(sup, 'collab-go')!;
    const tsSess = getRunningSession(sup, 'collab-typescript')!;
    const goPidBefore = ((await goSess.request('collab.state', {})) as CollabState).pid;

    // Switch collab-go to read-only via settings service (same path as /api/gateway-plugins/settings)
    const rev0 = sup.viewSettings('collab-go')!.revision;
    const r1 = await sup.updateSettings('collab-go', { revision: rev0, set: { 'peer.access': 'read' } });
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;

    // Write rejected, read allowed, PID unchanged, count stays 0
    await expect(tsSess.request('collab.write-peer', { note: 'blocked', operationId: 'op-ro-1' })).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
      data: { access: 'read', from: 'provider' },
    });
    const readRes = (await tsSess.request('collab.read-peer', {})) as { peerAccess: string; count: number };
    expect(readRes).toMatchObject({ peerAccess: 'read', count: 0 });
    expect(((await goSess.request('collab.state', {})) as CollabState).pid).toBe(goPidBefore);

    // Switch back to write -> immediate effect, PID still unchanged
    const rev1 = sup.viewSettings('collab-go')!.revision;
    const r2 = await sup.updateSettings('collab-go', { revision: rev1, set: { 'peer.access': 'write' } });
    expect(r2.ok).toBe(true);
    const writeRes = (await tsSess.request('collab.write-peer', { note: 'allowed', operationId: 'op-rw-1' })) as { count: number };
    expect(writeRes.count).toBe(1);
    expect(((await goSess.request('collab.state', {})) as CollabState).pid).toBe(goPidBefore);

    // Also verify live WebUI HTTP API (/api/gateway-plugins/settings) applies without restarting the process
    const gateway = await startGateway({
      title: 'fleetherd-collab-api-it',
      gatewayPlugins: [
        { path: goDir, enabled: true },
        { path: tsDir, enabled: true },
      ],
    });
    activeGateways.add(gateway);
    const gwPid = gateway.pid()!;
    const api = await loginWebui(gateway.baseUrl, gateway.secret);

    await waitFor(
      async () => {
        const list = await api.list();
        return (
          findApiPlugin(list, { id: 'collab-go' })?.state === 'running' &&
          findApiPlugin(list, { id: 'collab-typescript' })?.state === 'running'
        );
      },
      { timeoutMs: 15_000, label: 'isolated gateway running collab plugins' }
    );

    const pidBeforeHttp = findPluginPids(gwPid, path.join(goDir, 'bin', 'collab-go'))[0]!;
    const detail = await api.detail('collab-go');
    const upd = await api.updateSettings({
      id: 'collab-go',
      revision: detail.settings!.revision,
      set: { 'peer.access': 'read' },
    });
    expect(upd.status).toBe(200);
    await waitFor(
      async () => {
        const logs = await api.logs('collab-go');
        return logs.entries.some((e) => e.line.includes('settings.changed: peer.access=read'));
      },
      { timeoutMs: 10_000, label: 'collab-go received settings.changed via WebUI HTTP API' }
    );
    expect(findPluginPids(gwPid, path.join(goDir, 'bin', 'collab-go'))[0]).toBe(pidBeforeHttp);
  }, 45_000);

  it('fault 1: provider SIGKILL triggers unavailable -> available events and caller resumes without restarting', async () => {
    const tmp = makeTempDir();
    const goDir = copyPluginDir(GO_COLLAB_DIR, path.join(tmp, 'go'));
    const tsDir = copyPluginDir(TS_COLLAB_DIR, path.join(tmp, 'ts'));
    const { sup } = await startCollabSupervisor([goDir, tsDir], { restartBackoffMs: 50 });
    await waitRunning(sup, ['collab-go', 'collab-typescript']);

    const goSessBefore = getRunningSession(sup, 'collab-go')!;
    const tsSess = getRunningSession(sup, 'collab-typescript')!;
    await tsSess.request('collab.ensure-subscribed', {});

    const goPidBefore = ((await goSessBefore.request('collab.state', {})) as CollabState).pid;
    const tsPidBefore = ((await tsSess.request('collab.state', {})) as CollabState).pid;

    process.kill(goPidBefore, 'SIGKILL');

    await waitFor(
      () => {
        const cur = getRunningSession(sup, 'collab-go');
        return cur !== undefined && cur !== goSessBefore;
      },
      { timeoutMs: 15_000, label: 'collab-go auto-restarted after SIGKILL' }
    );

    await waitFor(
      async () => {
        const st = (await tsSess.request('collab.state', {})) as CollabState;
        const uIdx = st.peerStatusHistory.indexOf('unavailable');
        return uIdx >= 0 && st.peerStatusHistory.slice(uIdx + 1).includes('available');
      },
      { timeoutMs: 10_000, label: 'collab-typescript received unavailable -> available' }
    );

    // Caller did NOT restart itself and can keep calling + receiving events
    const tsStateAfter = (await tsSess.request('collab.state', {})) as CollabState;
    expect(tsStateAfter.pid).toBe(tsPidBefore);

    await tsSess.request('collab.ensure-subscribed', {});
    const writeRes = (await tsSess.request('collab.write-peer', { note: 'after-kill', operationId: 'op-after-kill-1' })) as { count: number };
    expect(writeRes.count).toBe(1);

    await waitFor(
      async () => {
        const st = (await tsSess.request('collab.state', {})) as CollabState;
        return st.peerEvents.some((e) => e.id === 'go-entry-1');
      },
      { timeoutMs: 10_000, label: 'collab-typescript receives event after provider recovery' }
    );
  }, 30_000);

  it('fault 2: lost receipt on caller disconnect is recovered via operations.get without duplicating side effects', async () => {
    const tmp = makeTempDir();
    const goDir = copyPluginDir(GO_COLLAB_DIR, path.join(tmp, 'go'));
    const tsDir = copyPluginDir(TS_COLLAB_DIR, path.join(tmp, 'ts'));
    const { sup } = await startCollabSupervisor([goDir, tsDir], { restartBackoffMs: 50 });
    await waitRunning(sup, ['collab-go', 'collab-typescript']);

    const goSess = getRunningSession(sup, 'collab-go')!;
    const tsSessBefore = getRunningSession(sup, 'collab-typescript')!;
    const tsPidBefore = ((await tsSessBefore.request('collab.state', {})) as CollabState).pid;

    // Start side-effecting write with delay, then kill caller before provider responds
    const pending = tsSessBefore
      .request('collab.write-peer', { note: 'lost-receipt', operationId: 'op-lost-1', delayMs: 400 })
      .catch(() => 'disconnected');

    await waitFor(
      async () => ((await goSess.request('collab.state', {})) as CollabState).localCount === 1,
      { timeoutMs: 5_000, label: 'provider completed KV write before caller kill' }
    );
    process.kill(tsPidBefore, 'SIGKILL');
    await pending;

    // Wait for caller to restart
    await waitFor(
      () => {
        const cur = getRunningSession(sup, 'collab-typescript');
        return cur !== undefined && cur !== tsSessBefore;
      },
      { timeoutMs: 15_000, label: 'collab-typescript restarted after disconnect' }
    );
    const tsSessAfter = getRunningSession(sup, 'collab-typescript')!;

    // Wait until provider's delayed response has been recorded as succeeded in the ledger
    await waitFor(
      async () => {
        const op = (await tsSessAfter.request('collab.query-operation', { operationId: 'op-lost-1' })) as { status: string };
        return op.status === 'succeeded';
      },
      { timeoutMs: 10_000, label: 'operation ledger records succeeded for op-lost-1' }
    );

    // Caller checks operations.get first via writeIfNeeded -> sees succeeded -> does NOT resend!
    const recovery = (await tsSessAfter.request('collab.write-if-needed', {
      operationId: 'op-lost-1',
      note: 'lost-receipt',
    })) as { skipped: boolean; operationStatus: string; result?: { count: number } };
    expect(recovery).toMatchObject({ skipped: true, operationStatus: 'succeeded' });
    expect(((await goSess.request('collab.state', {})) as CollabState).localCount).toBe(1);
    expect(isProcessAlive(tsPidBefore)).toBe(false);
  }, 30_000);

  it('fault 3: provider exits midway returns RESULT_UNKNOWN and caller does not auto-retry', async () => {
    const tmp = makeTempDir();
    const goDir = copyPluginDir(GO_COLLAB_DIR, path.join(tmp, 'go'));
    const tsDir = copyPluginDir(TS_COLLAB_DIR, path.join(tmp, 'ts'));
    const { sup } = await startCollabSupervisor([goDir, tsDir], { restartBackoffMs: 50 });
    await waitRunning(sup, ['collab-go', 'collab-typescript']);

    const goSessBefore = getRunningSession(sup, 'collab-go')!;
    const tsSess = getRunningSession(sup, 'collab-typescript')!;

    await expect(
      tsSess.request('collab.write-peer', { note: 'midway', operationId: 'op-midway-1', crashAfterWrite: true })
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.OUTCOME_UNKNOWN,
      data: { reason: 'provider_disconnected' },
    });

    // Wait for provider to auto-restart
    await waitFor(
      () => {
        const cur = getRunningSession(sup, 'collab-go');
        return cur !== undefined && cur !== goSessBefore;
      },
      { timeoutMs: 15_000, label: 'collab-go restarted after midway crash' }
    );
    const goSessAfter = getRunningSession(sup, 'collab-go')!;

    // Operation status is unknown; writeIfNeeded refuses to auto-retry; count stays 1 (not 2)
    const op = (await tsSess.request('collab.query-operation', { operationId: 'op-midway-1' })) as { status: string };
    expect(op.status).toBe('unknown');

    const retryCheck = (await tsSess.request('collab.write-if-needed', {
      operationId: 'op-midway-1',
      note: 'midway',
    })) as { skipped: boolean; operationStatus: string };
    expect(retryCheck).toEqual({ skipped: true, operationStatus: 'unknown', result: undefined });

    const goState = (await goSessAfter.request('collab.state', {})) as CollabState;
    expect(goState.localCount).toBe(1);
  }, 30_000);
});
