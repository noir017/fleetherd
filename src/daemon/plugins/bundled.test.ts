import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseConfig, type Config } from '../../config/schema.js';
import { defaultLocalizedText } from '../../core/localized-text.js';
import {
  bundledPluginsDir,
  bundledPluginTarget,
  resolveBundledGatewayPluginDir,
} from './bundled.js';
import {
  buildGatewayPluginsPanel,
  buildGatewayPluginViewsPanel,
  dirLastSegment,
  stableFallbackPluginId,
} from './panel.js';
import { GatewayPluginSupervisor, type GatewayPluginSupervisorConfig } from './supervisor.js';
import { checkGatewayPlugins, resolveTrustedGatewayPlugins } from './trusted.js';

const tempDirs: string[] = [];
const activeSupervisors: GatewayPluginSupervisor[] = [];

function mkTempDir(prefix = 'fh-bundled-plugins-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeSupervisors.length > 0) {
    await activeSupervisors.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeConfig(opts: {
  plugins?: unknown;
  agentCwd?: string;
  webuiFilesRoots?: string[];
  hosts?: Record<string, { ssh: string }>;
} = {}): Config {
  return parseConfig({
    version: 1,
    agents: [{ id: 'cc', harness: 'claude', ...(opts.agentCwd ? { cwd: opts.agentCwd } : {}) }],
    ...(opts.hosts ? { hosts: opts.hosts } : {}),
    platforms: {
      web: {
        type: 'webui',
        token: 'test-token',
        host: '127.0.0.1',
        port: 19191,
        ...(opts.webuiFilesRoots ? { files: { enabled: true, roots: opts.webuiFilesRoots } } : {}),
      },
    },
    routing: { default: 'cc' },
    access: { allowFrom: ['web:owner'] },
    ...(opts.plugins !== undefined ? { plugins: opts.plugins } : {}),
  });
}

function writeFakeBundledPlugin(dir: string, id = 'iteration', version = '0.1.0'): void {
  fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'bin', id), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(
    path.join(dir, 'fleetherd-gateway-plugin.json'),
    JSON.stringify({
      id,
      name: id,
      version,
      apiVersion: 1,
      entry: { runtime: 'exec', path: `bin/${id}` },
    })
  );
}

describe('config schema — plugins path/id mutual exclusion', () => {
  it('accepts id-only and path-only entries, and rejects both or neither', () => {
    const idCfg = makeConfig({ plugins: [{ id: 'iteration', enabled: true }] });
    expect(idCfg.plugins).toEqual([{ id: 'iteration', enabled: true }]);

    const defaultOffCfg = makeConfig({ plugins: [{ id: 'iteration' }] });
    expect(defaultOffCfg.plugins).toEqual([{ id: 'iteration', enabled: false }]);

    const pathCfg = makeConfig({ plugins: [{ path: '/opt/plugins/demo', enabled: false }] });
    expect(pathCfg.plugins).toEqual([{ path: '/opt/plugins/demo', enabled: false }]);

    expect(() =>
      makeConfig({ plugins: [{ id: 'iteration', path: '/opt/plugins/iteration', enabled: true }] })
    ).toThrow(/not both/);

    expect(() => makeConfig({ plugins: [{ enabled: true }] })).toThrow(/must specify either/);
  });
});

describe('bundled plugin resolution & trust checks', () => {
  it('distinguishes unknown name, unbuilt source, and missing architecture', () => {
    const root = mkTempDir();
    const distRoot = path.join(root, 'dist', 'gateway-plugins');
    const srcRoot = path.join(root, 'plugins');

    // Source plugin exists, dist does not -> unbuilt source
    fs.mkdirSync(path.join(srcRoot, 'iteration'), { recursive: true });
    fs.writeFileSync(
      path.join(srcRoot, 'iteration', 'fleetherd-gateway-plugin.json'),
      JSON.stringify({ id: 'iteration' })
    );

    const notBuilt = resolveBundledGatewayPluginDir('iteration', {
      bundledDir: distRoot,
      sourceDir: srcRoot,
      platform: 'linux',
      arch: 'arm64',
    });
    expect(notBuilt.ok).toBe(false);
    if (!notBuilt.ok) {
      expect(notBuilt.reason).toContain('not built yet');
      expect(notBuilt.reason).toContain('npm run build');
    }

    // Unknown name lists available bundled plugins
    const unknown = resolveBundledGatewayPluginDir('typo-iteration', {
      bundledDir: distRoot,
      sourceDir: srcRoot,
      platform: 'linux',
      arch: 'arm64',
    });
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) {
      expect(unknown.reason).toContain('unknown bundled plugin "typo-iteration"');
      expect(unknown.reason).toContain('iteration');
    }

    // Path traversal id is rejected as unknown without touching filesystem outside distRoot
    const traversal = resolveBundledGatewayPluginDir('../escape', {
      bundledDir: distRoot,
      sourceDir: srcRoot,
      platform: 'linux',
      arch: 'arm64',
    });
    expect(traversal.ok).toBe(false);
    if (!traversal.ok) {
      expect(traversal.reason).toContain('unknown bundled plugin');
    }

    // Only linux-amd64 built, asking on linux-arm64 -> missing architecture
    writeFakeBundledPlugin(path.join(distRoot, 'iteration', 'linux-amd64'), 'iteration');
    const missingArch = resolveBundledGatewayPluginDir('iteration', {
      bundledDir: distRoot,
      sourceDir: srcRoot,
      platform: 'linux',
      arch: 'arm64',
    });
    expect(missingArch.ok).toBe(false);
    if (!missingArch.ok) {
      expect(missingArch.reason).toContain('no build for linux-arm64');
      expect(missingArch.reason).toContain('linux-amd64');
    }

    // Matching arch succeeds
    const found = resolveBundledGatewayPluginDir('iteration', {
      bundledDir: distRoot,
      sourceDir: srcRoot,
      platform: 'linux',
      arch: 'x64',
    });
    expect(found).toEqual({
      ok: true,
      dir: path.join(distRoot, 'iteration', 'linux-amd64'),
      target: 'linux-amd64',
    });
  });

  it('enforces forbidden directories, manifest id match, and isolation from other plugins', () => {
    const root = mkTempDir();
    const distRoot = path.join(root, 'dist', 'gateway-plugins');
    const srcRoot = path.join(root, 'plugins');
    const pathPluginDir = path.join(root, 'external-demo');
    writeFakeBundledPlugin(path.join(distRoot, 'iteration', 'linux-arm64'), 'iteration');
    writeFakeBundledPlugin(pathPluginDir, 'external-demo');

    // Anti-example: bundled plugin inside an agent cwd must still be rejected
    const forbiddenAgentCfg = makeConfig({
      agentCwd: root,
      plugins: [{ id: 'iteration', enabled: true }],
    });
    const forbiddenAgentRes = resolveTrustedGatewayPlugins(forbiddenAgentCfg, '4.2.0', {
      bundledDir: distRoot,
      sourceDir: srcRoot,
      platform: 'linux',
      arch: 'arm64',
      homeDir: path.join(root, 'home'),
    });
    expect(forbiddenAgentRes.startable).toHaveLength(0);
    expect(forbiddenAgentRes.rejected).toHaveLength(1);
    expect(forbiddenAgentRes.rejected[0]!.reason).toContain('forbidden');

    // Anti-example: bundled plugin inside Web UI files.roots must still be rejected
    const forbiddenFilesCfg = makeConfig({
      webuiFilesRoots: [distRoot],
      plugins: [
        { id: 'iteration', enabled: true },
        { path: pathPluginDir, enabled: true },
      ],
    });
    const forbiddenFilesRes = resolveTrustedGatewayPlugins(forbiddenFilesCfg, '4.2.0', {
      bundledDir: distRoot,
      sourceDir: srcRoot,
      platform: 'linux',
      arch: 'arm64',
      homeDir: path.join(root, 'home'),
    });
    expect(forbiddenFilesRes.rejected).toHaveLength(1);
    expect(forbiddenFilesRes.rejected[0]!.reason).toContain('forbidden');
    // Other valid path plugins are unaffected
    expect(forbiddenFilesRes.startable.map((p) => p.id)).toEqual(['external-demo']);

    // Manifest id mismatch
    writeFakeBundledPlugin(path.join(distRoot, 'mismatched', 'linux-arm64'), 'other-id');
    const mismatchCfg = makeConfig({
      plugins: [{ id: 'mismatched', enabled: true }],
    });
    const mismatchRes = resolveTrustedGatewayPlugins(mismatchCfg, '4.2.0', {
      bundledDir: distRoot,
      sourceDir: srcRoot,
      platform: 'linux',
      arch: 'arm64',
      homeDir: path.join(root, 'home'),
    });
    expect(mismatchRes.startable).toHaveLength(0);
    expect(mismatchRes.rejected[0]!.reason).toContain('id mismatch');

    // Disabled bundled entry is skipped without reading dist or claiming an id
    const disabledCfg = makeConfig({
      plugins: [{ id: 'nonexistent', enabled: false }],
    });
    const disabledRes = resolveTrustedGatewayPlugins(disabledCfg, '4.2.0', {
      bundledDir: distRoot,
      sourceDir: srcRoot,
      platform: 'linux',
      arch: 'arm64',
    });
    expect(disabledRes.startable).toHaveLength(0);
    expect(disabledRes.rejected).toHaveLength(0);
    expect(disabledRes.entries[0]!.status).toBe('disabled');
  });

  it('reports identical rejection reasons across logs, doctor, and Web UI panel', () => {
    const root = mkTempDir();
    const distRoot = path.join(root, 'dist', 'gateway-plugins');
    const srcRoot = path.join(root, 'plugins');
    fs.mkdirSync(path.join(srcRoot, 'iteration'), { recursive: true });
    fs.writeFileSync(
      path.join(srcRoot, 'iteration', 'fleetherd-gateway-plugin.json'),
      JSON.stringify({ id: 'iteration' })
    );
    writeFakeBundledPlugin(path.join(distRoot, 'other-bundled', 'linux-amd64'), 'other-bundled');

    const cfg = makeConfig({
      plugins: [
        { id: 'iteration', enabled: true },
        { id: 'other-bundled', enabled: true },
        { id: 'typo-name', enabled: true },
      ],
    });
    const opts = {
      bundledDir: distRoot,
      sourceDir: srcRoot,
      platform: 'linux' as const,
      arch: 'arm64',
      homeDir: path.join(root, 'home'),
    };

    const doctor = checkGatewayPlugins(cfg, 'zh-CN', '4.2.0', opts);
    expect(doctor.ok).toBe(true);
    expect(doctor.level).toBe('warn');

    const logs: string[] = [];
    const sup = new GatewayPluginSupervisor({
      ...opts,
      gatewayVersion: '4.2.0',
      configDir: path.join(root, 'cfg'),
      onLog: (m) => logs.push(m),
    });
    activeSupervisors.push(sup);
    const plan = sup.configure(cfg as GatewayPluginSupervisorConfig);
    expect(plan.rejected).toHaveLength(3);

    const panel = buildGatewayPluginsPanel(sup);
    const items = panel.list();
    expect(items).toHaveLength(3);

    for (let i = 0; i < 3; i++) {
      const reason = plan.rejected[i]!.reason;
      expect(logs.some((line) => line.includes(reason))).toBe(true);
      expect(doctor.detail).toContain(reason);
      expect(items[i]!.reason).toBe(reason);
      expect(items[i]!.state).toBe('rejected');
      expect(items[i]!.dirName).toBe('');
    }

    // Panel helper safety with undefined path
    expect(dirLastSegment(undefined)).toBe('');
    expect(stableFallbackPluginId(undefined)).toMatch(/^unidentified:[0-9a-f]{12}$/);
  });
});

describe('bundled iteration plugin end-to-end', () => {
  const nativeTarget = bundledPluginTarget();
  const builtIterationDir = path.join(bundledPluginsDir(), 'iteration', nativeTarget);
  const hasBuiltIteration = fs.existsSync(path.join(builtIterationDir, 'bin', 'iteration'));

  it.skipIf(!hasBuiltIteration)(
    'stays off by default, starts via id: iteration on reload, opens its view, and stops when disabled',
    async () => {
      const root = mkTempDir('fh-iteration-bundled-e2e-');
      const sup = new GatewayPluginSupervisor({
        gatewayVersion: '4.2.0',
        configDir: path.join(root, 'cfg'),
        homeDir: path.join(root, 'home'),
      });
      activeSupervisors.push(sup);

      // Default off: empty plugins does not start iteration
      const offPlan = sup.configure(makeConfig() as GatewayPluginSupervisorConfig);
      expect(offPlan.starting).toEqual([]);
      expect(sup.list()).toEqual([]);

      // Reload with id: iteration enabled
      const onPlan = sup.configure(
        makeConfig({ plugins: [{ id: 'iteration', enabled: true }] }) as GatewayPluginSupervisorConfig
      );
      expect(onPlan.starting).toEqual(['iteration']);
      expect(onPlan.rejected).toEqual([]);

      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const snap = sup.list().find((s) => s.id === 'iteration');
        if (snap?.state === 'running') break;
        await new Promise((r) => setTimeout(r, 30));
      }
      const runningSnap = sup.list().find((s) => s.id === 'iteration');
      expect(runningSnap?.state).toBe('running');
      expect(runningSnap?.pid).toBeTypeOf('number');

      // Panel lists iteration and its view, and view opens with embedded assets
      const panel = buildGatewayPluginsPanel(sup);
      const detail = panel.detail('iteration');
      expect(detail ? defaultLocalizedText(detail.plugin.name) : undefined).toBe('Iteration');
      expect(detail?.plugin.views?.some((v) => v.id === 'iterations')).toBe(true);

      const viewsPanel = buildGatewayPluginViewsPanel(sup);
      const opened = await viewsPanel.open({
        plugin: 'iteration',
        view: 'iterations',
        sessionKey: 'test-session',
      });
      expect(opened.ok).toBe(true);
      if (opened.ok) {
        expect(opened.assets.js).toMatch(/^api\/gateway-plugins\/views\/assets\/iteration\/[A-Za-z0-9_-]{22}\/index\.js$/);
        const js = await viewsPanel.asset('iteration', opened.assets.js!.split('/iteration/')[1]!);
        expect(js?.body.length ?? 0).toBeGreaterThan(0);
        viewsPanel.close(opened.instance, 'test-session');
      }

      // Reload with enabled: false stops it cleanly
      const stopPlan = sup.configure(
        makeConfig({ plugins: [{ id: 'iteration', enabled: false }] }) as GatewayPluginSupervisorConfig
      );
      expect(stopPlan.stopping).toEqual(['iteration']);
      await sup.whenIdle();
      const stoppedSnap = sup.list().find((s) => s.configId === 'iteration');
      expect(stoppedSnap?.state).toBe('disabled');
    }
  );
});
