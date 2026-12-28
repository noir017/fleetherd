import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ConfigValidationError, readConfig } from '../../config/load.js';
import { parseConfig, type Config } from '../../config/schema.js';
import { checkGatewayPlugins, resolveTrustedGatewayPlugins } from './trusted.js';

const tempDirs: string[] = [];

function mkTempDir(prefix = 'fh-trusted-plugins-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function writeGatewayPlugin(
  dir: string,
  opts: {
    id?: string;
    version?: string;
    engines?: { fleetherd: string };
    entryPath?: string;
    createEntry?: boolean;
    rawManifest?: string;
  } = {}
): void {
  fs.mkdirSync(dir, { recursive: true });
  if (opts.rawManifest !== undefined) {
    fs.writeFileSync(path.join(dir, 'fleetherd-gateway-plugin.json'), opts.rawManifest);
    return;
  }
  const entryRel = opts.entryPath ?? 'dist/index.mjs';
  if (opts.createEntry !== false) {
    const absEntry = path.join(dir, entryRel);
    fs.mkdirSync(path.dirname(absEntry), { recursive: true });
    fs.writeFileSync(absEntry, 'export {};\n');
  }
  const manifest: Record<string, unknown> = {
    id: opts.id ?? 'demo-plugin',
    name: 'Demo Plugin',
    version: opts.version ?? '1.0.0',
    apiVersion: 1,
    entry: { runtime: 'node', path: entryRel },
  };
  if (opts.engines) manifest.engines = opts.engines;
  fs.writeFileSync(path.join(dir, 'fleetherd-gateway-plugin.json'), JSON.stringify(manifest));
}

function makeConfig(opts: {
  plugins?: unknown;
  agentCwd?: string;
  remoteHost?: { id: string; cwd: string };
  webuiFilesRoots?: string[];
  secondWebuiFilesRoots?: string[];
} = {}): Config {
  const agents: Array<Record<string, unknown>> = [
    { id: 'cc', harness: 'claude', ...(opts.agentCwd ? { cwd: opts.agentCwd } : {}) },
  ];
  const hosts: Record<string, { ssh: string }> = {};
  if (opts.remoteHost) {
    hosts[opts.remoteHost.id] = { ssh: `me@${opts.remoteHost.id}` };
    agents.push({ id: 'remote-cc', harness: 'claude', host: opts.remoteHost.id, cwd: opts.remoteHost.cwd });
  }
  const platforms: Record<string, unknown> = {
    web: {
      type: 'webui',
      token: 'test-token',
      host: '127.0.0.1',
      port: 19101,
      ...(opts.webuiFilesRoots ? { files: { enabled: true, roots: opts.webuiFilesRoots } } : {}),
    },
  };
  if (opts.secondWebuiFilesRoots) {
    platforms.web2 = {
      type: 'webui',
      token: 'test-token-2',
      host: '127.0.0.1',
      port: 19102,
      files: { enabled: true, roots: opts.secondWebuiFilesRoots },
    };
  }
  return parseConfig({
    version: 1,
    agents,
    ...(Object.keys(hosts).length > 0 ? { hosts } : {}),
    platforms,
    routing: { default: 'cc' },
    access: { allowFrom: ['web:owner'] },
    ...(opts.plugins !== undefined ? { plugins: opts.plugins } : {}),
  });
}

describe('daemon/plugins/trusted — config schema and trust defaults', () => {
  it('returns an empty startable list when plugins is omitted, empty, omitted enabled, or enabled: false', () => {
    const missingPath = path.join(mkTempDir(), 'does-not-exist');
    for (const plugins of [
      undefined,
      [],
      [{ path: missingPath }],
      [{ path: missingPath, enabled: false }],
    ]) {
      const cfg = makeConfig({ plugins });
      const res = resolveTrustedGatewayPlugins(cfg, '4.2.0');
      expect(res.startable).toEqual([]);
      expect(res.rejected).toEqual([]);
    }
  });

  it('rejects string enabled, ${VAR} enabled, misspelled enable, and empty path with field paths', () => {
    const dir = mkTempDir();
    const origCfg = process.env.FLEETHERD_CONFIG_FILE;
    const origEnv = process.env.PLUGIN_ENABLE_SECRET;
    try {
      process.env.PLUGIN_ENABLE_SECRET = 'super-secret-flag-value-9999';
      const cases: Array<{ yaml: string; expectedPath: string }> = [
        {
          yaml: 'plugins:\n  - path: /opt/demo\n    enabled: "true"\n',
          expectedPath: 'plugins.0.enabled',
        },
        {
          yaml: 'plugins:\n  - path: /opt/demo\n    enabled: ${PLUGIN_ENABLE_SECRET}\n',
          expectedPath: 'plugins.0.enabled',
        },
        {
          yaml: 'plugins:\n  - path: /opt/demo\n    enable: true\n',
          expectedPath: 'plugins.0',
        },
        {
          yaml: 'plugins:\n  - path: ""\n    enabled: true\n',
          expectedPath: 'plugins.0.path',
        },
      ];
      for (const c of cases) {
        const cfgFile = path.join(dir, 'config.yaml');
        fs.writeFileSync(
          cfgFile,
          [
            'version: 1',
            'platforms:',
            '  web:',
            '    type: webui',
            '    token: local-token',
            'agents:',
            '  - id: cc',
            '    harness: claude',
            'routing:',
            '  default: cc',
            c.yaml,
          ].join('\n')
        );
        process.env.FLEETHERD_CONFIG_FILE = cfgFile;
        let err: unknown;
        try {
          readConfig();
        } catch (e) {
          err = e;
        }
        expect(err).toBeInstanceOf(ConfigValidationError);
        const msg = (err as Error).message;
        expect(msg).toContain(c.expectedPath);
        expect(msg).not.toContain('super-secret-flag-value-9999');
      }
    } finally {
      if (origCfg === undefined) delete process.env.FLEETHERD_CONFIG_FILE;
      else process.env.FLEETHERD_CONFIG_FILE = origCfg;
      if (origEnv === undefined) delete process.env.PLUGIN_ENABLE_SECRET;
      else process.env.PLUGIN_ENABLE_SECRET = origEnv;
    }
  });
});

describe('daemon/plugins/trusted — resolution and security invariant 12', () => {
  it('returns canonical realpath, entryPath, id, and manifest for valid enabled plugins', () => {
    const root = mkTempDir();
    const pluginDir = path.join(root, 'opt-plugins', 'demo');
    writeGatewayPlugin(pluginDir, { id: 'demo-gw', version: '1.2.3', engines: { fleetherd: '>=4.0.0 <5.0.0' } });

    const cfg = makeConfig({ plugins: [{ path: pluginDir, enabled: true }] });
    const res = resolveTrustedGatewayPlugins(cfg, '4.2.0', { homeDir: path.join(root, 'home') });

    expect(res.rejected).toEqual([]);
    expect(res.startable).toHaveLength(1);
    const plugin = res.startable[0]!;
    expect(plugin.id).toBe('demo-gw');
    expect(plugin.dir).toBe(fs.realpathSync(pluginDir));
    expect(plugin.entryPath).toBe(fs.realpathSync(path.join(pluginDir, 'dist/index.mjs')));
    expect(plugin.manifest.version).toBe('1.2.3');
  });

  it('rejects enabled plugins inside webui files.roots, local agent cwd, ~/.fleetherd/agents/<id>, or symlinks into them', () => {
    const root = mkTempDir();
    const fakeHome = path.join(root, 'home');
    const webuiRoot1 = path.join(root, 'files-root-1');
    const webuiRoot2 = path.join(root, 'files-root-2');
    const agentCwd = path.join(root, 'agent-cwd');
    const agentHomeDir = path.join(fakeHome, '.fleetherd', 'agents', 'cc');
    const remoteCwd = path.join(root, 'remote-cwd');

    const inFilesRoot = path.join(webuiRoot2, 'p-files');
    const inAgentCwd = path.join(agentCwd, 'p-cwd');
    const inAgentHome = path.join(agentHomeDir, 'p-home');
    const symlinkIntoCwd = path.join(root, 'outside-link');
    const inRemoteCwd = path.join(remoteCwd, 'p-remote-ok');

    writeGatewayPlugin(inFilesRoot, { id: 'p-files' });
    writeGatewayPlugin(inAgentCwd, { id: 'p-cwd' });
    writeGatewayPlugin(inAgentHome, { id: 'p-home' });
    writeGatewayPlugin(inRemoteCwd, { id: 'p-remote-ok' });
    fs.symlinkSync(inAgentCwd, symlinkIntoCwd);

    const cfg = makeConfig({
      agentCwd,
      remoteHost: { id: 'box', cwd: remoteCwd },
      webuiFilesRoots: [webuiRoot1],
      secondWebuiFilesRoots: [webuiRoot2],
      plugins: [
        { path: inFilesRoot, enabled: true },
        { path: inAgentCwd, enabled: true },
        { path: inAgentHome, enabled: true },
        { path: symlinkIntoCwd, enabled: true },
        { path: inRemoteCwd, enabled: true },
      ],
    });

    const res = resolveTrustedGatewayPlugins(cfg, '4.2.0', { homeDir: fakeHome });
    expect(res.startable.map((p) => p.id)).toEqual(['p-remote-ok']);
    expect(res.rejected).toHaveLength(4);
    for (const r of res.rejected) {
      expect(r.reason).toContain('forbidden root');
    }
  });

  it('isolates bad manifests, incompatible versions, and missing dirs so valid entries still pass', () => {
    const root = mkTempDir();
    const badManifest = path.join(root, 'bad-json');
    const badVersion = path.join(root, 'bad-ver');
    const missingDir = path.join(root, 'missing-dir');
    const goodDir = path.join(root, 'good-dir');

    writeGatewayPlugin(badManifest, { rawManifest: '{not-json' });
    writeGatewayPlugin(badVersion, { id: 'future-plugin', engines: { fleetherd: '>=9.0.0' } });
    writeGatewayPlugin(goodDir, { id: 'good-plugin', version: '2.0.0' });

    const cfg = makeConfig({
      plugins: [
        { path: badManifest, enabled: true },
        { path: badVersion, enabled: true },
        { path: missingDir, enabled: true },
        { path: goodDir, enabled: true },
      ],
    });

    const res = resolveTrustedGatewayPlugins(cfg, '4.2.0', { homeDir: path.join(root, 'home') });
    expect(res.startable.map((p) => p.id)).toEqual(['good-plugin']);
    expect(res.rejected).toHaveLength(3);
    expect(res.rejected[0]!.reason).toContain('parse JSON');
    expect(res.rejected[1]!.reason).toContain('engines.fleetherd');
    expect(res.rejected[1]!.pluginId).toBe('future-plugin');
    expect(res.rejected[2]!.reason).toContain('not accessible');
  });

  it('enforces first-wins on duplicate enabled IDs and ensures disabled entries do not claim IDs', () => {
    const root = mkTempDir();
    const disabledFirst = path.join(root, 'p0-disabled');
    const enabledFirst = path.join(root, 'p1-enabled');
    const enabledDup = path.join(root, 'p2-dup');

    writeGatewayPlugin(disabledFirst, { id: 'same-id', version: '0.1.0' });
    writeGatewayPlugin(enabledFirst, { id: 'same-id', version: '1.0.0' });
    writeGatewayPlugin(enabledDup, { id: 'same-id', version: '2.0.0' });

    const cfg = makeConfig({
      plugins: [
        { path: disabledFirst, enabled: false },
        { path: enabledFirst, enabled: true },
        { path: enabledDup, enabled: true },
      ],
    });

    const res = resolveTrustedGatewayPlugins(cfg, '4.2.0', { homeDir: path.join(root, 'home') });
    expect(res.startable).toHaveLength(1);
    expect(res.startable[0]!.dir).toBe(fs.realpathSync(enabledFirst));
    expect(res.startable[0]!.manifest.version).toBe('1.0.0');
    expect(res.rejected).toHaveLength(1);
    expect(res.rejected[0]!.entry.path).toBe(enabledDup);
    expect(res.rejected[0]!.reason).toContain('duplicate plugin id');
    expect(res.entries.map((e) => e.status)).toEqual(['disabled', 'enabled', 'rejected']);
  });
});

describe('daemon/plugins/trusted — checkGatewayPlugins (doctor)', () => {
  it('returns ok without warning when no plugins are configured', () => {
    const cfg = makeConfig();
    const en = checkGatewayPlugins(cfg, 'en', '4.2.0');
    expect(en).toEqual({ ok: true, detail: 'none configured' });
    const zh = checkGatewayPlugins(cfg, 'zh-CN', '4.2.0');
    expect(zh).toEqual({ ok: true, detail: '未配置' });
  });

  it('lists all registered entries with status, OS-account warning, and not-started note in en and zh-CN', () => {
    const root = mkTempDir();
    const good = path.join(root, 'good');
    const disabled = path.join(root, 'off');
    const missing = path.join(root, 'missing');
    writeGatewayPlugin(good, { id: 'good-gw', version: '1.5.0' });

    const cfg = makeConfig({
      plugins: [
        { path: good, enabled: true },
        { path: disabled, enabled: false },
        { path: missing, enabled: true },
      ],
    });

    const en = checkGatewayPlugins(cfg, 'en', '4.2.0', { homeDir: path.join(root, 'home') });
    expect(en.ok).toBe(true);
    expect(en.level).toBe('warn');
    expect(en.detail).toContain('good-gw@1.5.0 ✓');
    expect(en.detail).toContain(`${disabled} (disabled)`);
    expect(en.detail).toContain('not accessible');
    expect(en.detail).toContain('gateway OS account');
    expect(en.detail).not.toContain('does not start gateway plugins yet');

    const zh = checkGatewayPlugins(cfg, 'zh-CN', '4.2.0', { homeDir: path.join(root, 'home') });
    expect(zh.ok).toBe(true);
    expect(zh.level).toBe('warn');
    expect(zh.detail).toContain('good-gw@1.5.0 ✓');
    expect(zh.detail).toContain(`${disabled}（已禁用）`);
    expect(zh.detail).toContain('独立进程只隔离崩溃');
    expect(zh.detail).not.toContain('本版不会启动网关插件');
  });
});
