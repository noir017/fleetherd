import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseConfig, type Config } from '../../config/schema.js';
import { GATEWAY_PLUGIN_MANIFEST_FILENAME } from './manifest.js';
import {
  GatewayPluginSupervisor,
  mergePluginCheckPlatforms,
  type GatewayPluginSnapshot,
} from './supervisor.js';

const tmpDirs: string[] = [];
const activeSupervisors: GatewayPluginSupervisor[] = [];

function makeTempDir(prefix = 'fleetherd-plugin-sup-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function trackSupervisor(sup: GatewayPluginSupervisor): GatewayPluginSupervisor {
  activeSupervisors.push(sup);
  return sup;
}

afterEach(async () => {
  while (activeSupervisors.length > 0) {
    const sup = activeSupervisors.pop()!;
    await sup.stop();
  }
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('timed out waiting for condition');
}

function fakePluginScript(opts: {
  id: string;
  version?: string;
  recordFile?: string;
  failHandshake?: boolean;
  ignoreShutdown?: boolean;
  ignoreSigterm?: boolean;
  extraComment?: string;
}): string {
  const version = opts.version ?? '1.0.0';
  const recordExpr = opts.recordFile ? JSON.stringify(opts.recordFile) : 'null';
  return [
    `import fs from 'node:fs';`,
    `import readline from 'node:readline';`,
    opts.extraComment ? `// ${opts.extraComment}` : '',
    opts.ignoreSigterm ? `process.on('SIGTERM', () => {});` : '',
    opts.ignoreSigterm ? `setInterval(() => {}, 10_000);` : '',
    `const recordFile = ${recordExpr};`,
    `if (recordFile) {`,
    `  fs.appendFileSync(recordFile, JSON.stringify({ event: 'start', pid: process.pid, envKeys: Object.keys(process.env).sort() }) + '\\n');`,
    `}`,
    `const rl = readline.createInterface({ input: process.stdin });`,
    `rl.on('line', (line) => {`,
    `  if (!line.trim()) return;`,
    `  const msg = JSON.parse(line);`,
    `  if (msg.method === 'protocol.initialize') {`,
    opts.failHandshake
      ? `    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'boom handshake' } }) + '\\n');`
      : `    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { pluginId: ${JSON.stringify(opts.id)}, pluginVersion: ${JSON.stringify(version)}, apiVersion: 1, capabilities: { required: [], optional: [] } } }) + '\\n');`,
    `  } else if (msg.method === 'protocol.shutdown') {`,
    opts.ignoreShutdown
      ? `    return;`
      : `    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');`,
    `  } else if (msg.method === 'protocol.exit') {`,
    opts.ignoreShutdown
      ? `    return;`
      : `    if (recordFile) fs.appendFileSync(recordFile, JSON.stringify({ event: 'exit', pid: process.pid }) + '\\n');\n    process.exit(0);`,
    `  }`,
    `});`,
  ]
    .filter(Boolean)
    .join('\n');
}

function writePluginDir(
  root: string,
  name: string,
  opts: {
    id: string;
    version?: string;
    recordFile?: string;
    failHandshake?: boolean;
    ignoreShutdown?: boolean;
    ignoreSigterm?: boolean;
    extraComment?: string;
  }
): { dir: string; entryPath: string; manifestPath: string } {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  const entryPath = path.join(dir, 'index.mjs');
  const manifestPath = path.join(dir, GATEWAY_PLUGIN_MANIFEST_FILENAME);
  fs.writeFileSync(entryPath, fakePluginScript(opts));
  fs.writeFileSync(
    manifestPath,
    JSON.stringify({
      id: opts.id,
      name: `Plugin ${opts.id}`,
      version: opts.version ?? '1.0.0',
      apiVersion: 1,
      entry: { runtime: 'node', path: 'index.mjs' },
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

describe('GatewayPluginSupervisor', () => {
  it('spawns nothing when plugins are absent, omitted enabled, or enabled: false', async () => {
    const root = makeTempDir();
    const recordFile = path.join(root, 'events.jsonl');
    const p1 = writePluginDir(root, 'p1', { id: 'p-one', recordFile });
    const p2 = writePluginDir(root, 'p2', { id: 'p-two', recordFile });
    const sup = trackSupervisor(
      new GatewayPluginSupervisor({
        gatewayVersion: '4.5.0',
        homeDir: path.join(root, 'home'),
        onLog: () => {},
      })
    );

    const emptyPlan = sup.configure(makeConfig());
    expect(emptyPlan.starting).toEqual([]);
    expect(sup.list()).toEqual([]);

    const disabledPlan = sup.configure(
      makeConfig({
        plugins: [{ path: p1.dir }, { path: p2.dir, enabled: false }],
      })
    );
    await sup.whenIdle();
    expect(disabledPlan.starting).toEqual([]);
    expect(sup.list().map((s) => s.state)).toEqual(['disabled', 'disabled']);
    expect(fs.existsSync(recordFile)).toBe(false);
  });

  it('starts enabled plugin with minimal env, tracks state transitions, and stops cleanly', async () => {
    const root = makeTempDir();
    const recordFile = path.join(root, 'events.jsonl');
    const p1 = writePluginDir(root, 'p1', { id: 'alpha', recordFile });
    const seenStates: string[] = [];

    const sup = trackSupervisor(
      new GatewayPluginSupervisor({
        gatewayVersion: '4.5.0',
        homeDir: path.join(root, 'home'),
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          FLEETHERD_TOKEN: 'secret-token',
          SUPER_SECRET_KEY: 'must-not-leak',
        },
        onLog: () => {},
      })
    );
    const unsub = sup.subscribe((_all, changed) => {
      if (changed.id === 'alpha') seenStates.push(changed.state);
    });

    const plan = sup.configure(makeConfig({ plugins: [{ path: p1.dir, enabled: true }] }));
    expect(plan.starting).toEqual(['alpha']);
    await waitFor(() => sup.list().some((s) => s.id === 'alpha' && s.state === 'running'));

    const running = sup.list().find((s) => s.id === 'alpha')!;
    expect(running.pid).toBeTypeOf('number');
    expect(isPidAlive(running.pid!)).toBe(true);

    const lines = fs
      .readFileSync(recordFile, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { event: string; pid: number; envKeys?: string[] });
    expect(lines[0]!.event).toBe('start');
    expect(lines[0]!.envKeys).not.toContain('FLEETHERD_TOKEN');
    expect(lines[0]!.envKeys).not.toContain('SUPER_SECRET_KEY');

    await sup.stop();
    unsub();
    expect(isPidAlive(running.pid!)).toBe(false);
    expect(seenStates).toContain('starting');
    expect(seenStates).toContain('running');
    expect(seenStates).toContain('stopping');
    expect(seenStates).toContain('stopped');
  });

  it('reloads disable/re-enable, keeps unchanged plugin PID, and restarts on entry file replacement', async () => {
    const root = makeTempDir();
    const p1 = writePluginDir(root, 'p1', { id: 'steady' });
    const p2 = writePluginDir(root, 'p2', { id: 'mutable' });
    const sup = trackSupervisor(
      new GatewayPluginSupervisor({
        gatewayVersion: '4.5.0',
        homeDir: path.join(root, 'home'),
        onLog: () => {},
      })
    );

    sup.configure(
      makeConfig({
        plugins: [
          { path: p1.dir, enabled: true },
          { path: p2.dir, enabled: true },
        ],
      })
    );
    await waitFor(
      () =>
        sup.list().filter((s) => s.state === 'running').length === 2
    );
    const steadyPid = sup.list().find((s) => s.id === 'steady')!.pid!;
    const mutablePid1 = sup.list().find((s) => s.id === 'mutable')!.pid!;

    // Disable mutable; steady must stay on the same PID.
    const disablePlan = sup.configure(
      makeConfig({
        plugins: [
          { path: p1.dir, enabled: true },
          { path: p2.dir, enabled: false },
        ],
      })
    );
    expect(disablePlan.stopping).toEqual(['mutable']);
    expect(disablePlan.unchanged).toEqual(['steady']);
    await sup.whenIdle();
    expect(isPidAlive(mutablePid1)).toBe(false);
    expect(sup.list().find((s) => s.id === 'steady')!.pid).toBe(steadyPid);

    // Re-enable mutable.
    const enablePlan = sup.configure(
      makeConfig({
        plugins: [
          { path: p1.dir, enabled: true },
          { path: p2.dir, enabled: true },
        ],
      })
    );
    expect(enablePlan.starting).toEqual(['mutable']);
    await waitFor(() => sup.list().some((s) => s.id === 'mutable' && s.state === 'running'));
    const mutablePid2 = sup.list().find((s) => s.id === 'mutable')!.pid!;
    expect(mutablePid2).not.toBe(mutablePid1);
    expect(sup.list().find((s) => s.id === 'steady')!.pid).toBe(steadyPid);

    // Replace mutable's entry file with different size/mtime and reload.
    fs.writeFileSync(
      p2.entryPath,
      fakePluginScript({ id: 'mutable', extraComment: 'updated binary v2 with extra bytes' })
    );
    const replacePlan = sup.configure(
      makeConfig({
        plugins: [
          { path: p1.dir, enabled: true },
          { path: p2.dir, enabled: true },
        ],
      })
    );
    expect(replacePlan.restarting).toEqual(['mutable']);
    expect(replacePlan.unchanged).toEqual(['steady']);
    await sup.whenIdle();
    await waitFor(() => {
      const m = sup.list().find((s) => s.id === 'mutable');
      return m?.state === 'running' && m.pid !== mutablePid2;
    });
    expect(isPidAlive(mutablePid2)).toBe(false);
    expect(sup.list().find((s) => s.id === 'steady')!.pid).toBe(steadyPid);
  });

  it('stops a running plugin when a newly added agent cwd or files.roots encloses its directory (invariant 12)', async () => {
    const root = makeTempDir();
    const p1 = writePluginDir(root, 'p1', { id: 'enclosed' });
    const sup = trackSupervisor(
      new GatewayPluginSupervisor({
        gatewayVersion: '4.5.0',
        homeDir: path.join(root, 'home'),
        onLog: () => {},
      })
    );

    sup.configure(makeConfig({ plugins: [{ path: p1.dir, enabled: true }] }));
    await waitFor(() => sup.list().some((s) => s.id === 'enclosed' && s.state === 'running'));
    const pid = sup.list().find((s) => s.id === 'enclosed')!.pid!;

    const plan = sup.configure(
      makeConfig({
        agents: [
          { id: 'cc', harness: 'claude' },
          { id: 'ws', harness: 'claude', cwd: root },
        ],
        plugins: [{ path: p1.dir, enabled: true }],
      })
    );
    expect(plan.stopping).toEqual(['enclosed']);
    expect(plan.rejected).toHaveLength(1);
    expect(plan.rejected[0]!.reason).toContain('forbidden');
    await sup.whenIdle();
    expect(isPidAlive(pid)).toBe(false);

    const snap = sup.list().find((s) => s.path === p1.dir)!;
    expect(snap.state).toBe('rejected');
    expect(snap.reason).toContain('forbidden');
  });

  it('isolates handshake failures so healthy plugins continue running', async () => {
    const root = makeTempDir();
    const bad = writePluginDir(root, 'bad', { id: 'bad-one', failHandshake: true });
    const good = writePluginDir(root, 'good', { id: 'good-one' });
    const logs: string[] = [];
    const sup = trackSupervisor(
      new GatewayPluginSupervisor({
        gatewayVersion: '4.5.0',
        homeDir: path.join(root, 'home'),
        onLog: (m) => logs.push(m),
      })
    );

    sup.configure(
      makeConfig({
        plugins: [
          { path: bad.dir, enabled: true },
          { path: good.dir, enabled: true },
        ],
      })
    );

    await waitFor(() => {
      const snaps = sup.list();
      return (
        snaps.some((s) => s.id === 'good-one' && s.state === 'running') &&
        snaps.some((s) => s.id === 'bad-one' && s.state === 'failed')
      );
    });

    const badSnap = sup.list().find((s) => s.id === 'bad-one')!;
    expect(badSnap.reason).toContain('boom handshake');
    expect(logs.some((l) => l.includes('[plugin:bad-one]') && l.includes('boom handshake'))).toBe(true);
  });

  it('queues rapid reloads so the last configuration wins with at most one process per id', async () => {
    const root = makeTempDir();
    const recordFile = path.join(root, 'events.jsonl');
    const p1 = writePluginDir(root, 'p1', { id: 'queued', recordFile });
    const sup = trackSupervisor(
      new GatewayPluginSupervisor({
        gatewayVersion: '4.5.0',
        homeDir: path.join(root, 'home'),
        onLog: () => {},
      })
    );

    sup.configure(makeConfig({ plugins: [{ path: p1.dir, enabled: true }] }));
    sup.configure(makeConfig({ plugins: [{ path: p1.dir, enabled: false }] }));
    sup.configure(makeConfig({ plugins: [{ path: p1.dir, enabled: true }] }));

    await sup.whenIdle();
    await waitFor(() => sup.list().some((s) => s.id === 'queued' && s.state === 'running'));
    const snap = sup.list().find((s) => s.id === 'queued')!;
    expect(isPidAlive(snap.pid!)).toBe(true);

    // Every earlier started PID (if any) must be dead; only the current PID is alive.
    const starts = fs
      .readFileSync(recordFile, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { event: string; pid: number })
      .filter((e) => e.event === 'start')
      .map((e) => e.pid);
    const alive = [...new Set(starts)].filter(isPidAlive);
    expect(alive).toEqual([snap.pid!]);
  });

  it('stops uncooperative plugins in parallel and kills orphans within timeout bounds', async () => {
    const root = makeTempDir();
    const stubborn1 = writePluginDir(root, 's1', {
      id: 'stubborn-1',
      ignoreShutdown: true,
      ignoreSigterm: true,
    });
    const stubborn2 = writePluginDir(root, 's2', {
      id: 'stubborn-2',
      ignoreShutdown: true,
      ignoreSigterm: true,
    });
    const sup = trackSupervisor(
      new GatewayPluginSupervisor({
        gatewayVersion: '4.5.0',
        homeDir: path.join(root, 'home'),
        timeouts: { shutdown: 250, exitGrace: 200, exitDrain: 100 },
        onLog: () => {},
      })
    );

    sup.configure(
      makeConfig({
        plugins: [
          { path: stubborn1.dir, enabled: true },
          { path: stubborn2.dir, enabled: true },
        ],
      })
    );
    await waitFor(() => sup.list().filter((s) => s.state === 'running').length === 2);
    const pids = sup.list().map((s) => s.pid!);

    const t0 = Date.now();
    await sup.stop();
    const elapsed = Date.now() - t0;

    // Parallel stop: two plugins each taking ~650ms must finish well under sequential 1300ms.
    expect(elapsed).toBeLessThan(1200);
    for (const pid of pids) {
      expect(isPidAlive(pid)).toBe(false);
    }
    const finalStates = sup.list().map((s: GatewayPluginSnapshot) => s.state);
    expect(finalStates).toEqual(['stopped', 'stopped']);
  });

  it('mergePluginCheckPlatforms preserves live roots while adding new files.roots', () => {
    const live = makeConfig({
      platforms: {
        web: { type: 'webui', token: 'w', files: { roots: ['/srv/live'] } },
      },
    }).platforms;
    const next = makeConfig({
      platforms: {
        web: { type: 'webui', token: 'w', files: { roots: ['/srv/next'] } },
      },
    }).platforms;
    const merged = mergePluginCheckPlatforms(live, next);
    const web = merged.web;
    expect(web?.type).toBe('webui');
    if (web?.type === 'webui') {
      expect(web.files?.roots).toEqual(['/srv/next', '/srv/live']);
    }
  });
});
