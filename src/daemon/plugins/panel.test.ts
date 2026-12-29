import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SecretTable } from '../../config/redact.js';
import { parseConfig, type Config } from '../../config/schema.js';
import {
  DEFAULT_SETTING_GROUP,
  GATEWAY_PLUGIN_MANIFEST_FILENAME,
  type GatewayPluginManifest,
} from './manifest.js';
import {
  buildGatewayPluginsPanel,
  dirLastSegment,
  sanitizePanelText,
  stableFallbackPluginId,
} from './panel.js';
import {
  GatewayPluginSupervisor,
  type GatewayPluginSnapshot,
  type GatewayPluginSupervisorConfig,
} from './supervisor.js';

const tmpDirs: string[] = [];
const activeSupervisors: GatewayPluginSupervisor[] = [];

function makeTempDir(prefix = 'fleetherd-plugin-panel-'): string {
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

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('timed out waiting for condition');
}

function makeSupervisorConfig(
  plugins: Array<{ path: string; enabled: boolean }>
): GatewayPluginSupervisorConfig {
  const cfg = parseConfig({
    agents: [{ id: 'main', harness: 'claude', cwd: '/tmp/agent-main' }],
    platforms: {
      web: { type: 'webui', port: 8787, token: 'test-token-1234567890' },
    },
    routing: { default: 'main' },
    plugins,
  }) as Config;
  return { agents: cfg.agents, platforms: cfg.platforms, plugins: cfg.plugins };
}

function sampleManifest(overrides: Partial<GatewayPluginManifest> = {}): GatewayPluginManifest {
  return {
    id: 'panel-demo',
    name: 'Panel Demo',
    version: '1.2.3',
    apiVersion: 1,
    entry: { runtime: 'node', path: 'index.mjs' },
    capabilities: {
      required: [],
      optional: ['events.optional'],
    },
    contributes: {
      settings: [
        {
          key: 'poll.interval',
          title: 'Poll interval',
          type: 'integer',
          default: 60,
          min: 10,
          max: 3600,
          group: '巡检',
        },
        {
          key: 'mode',
          title: 'Mode',
          type: 'string',
          default: 'balanced',
          enum: ['quiet', 'balanced', 'verbose'],
        },
        {
          key: 'api.secret',
          title: 'API Secret',
          type: 'string',
          secret: true,
        },
      ],
    },
    ...overrides,
  };
}

function createPluginOnDisk(manifest: GatewayPluginManifest, entryCode: string): string {
  const dir = makeTempDir(`plugin-${manifest.id}-`);
  fs.writeFileSync(
    path.join(dir, GATEWAY_PLUGIN_MANIFEST_FILENAME),
    JSON.stringify(manifest, null, 2)
  );
  fs.writeFileSync(path.join(dir, manifest.entry.path), entryCode);
  return dir;
}

function livePluginScript(opts: {
  id: string;
  recordFile: string;
  mode?: 'accept' | 'reject';
  rejectMessage?: string;
  startupStderr?: string;
}): string {
  return `
import fs from 'node:fs';
import readline from 'node:readline';

const ID = ${JSON.stringify(opts.id)};
const RECORD_FILE = ${JSON.stringify(opts.recordFile)};
const MODE = ${JSON.stringify(opts.mode ?? 'accept')};
const REJECT_MSG = ${JSON.stringify(opts.rejectMessage ?? 'rejected')};
const STARTUP_STDERR = ${JSON.stringify(opts.startupStderr ?? '')};

if (STARTUP_STDERR) {
  process.stderr.write(STARTUP_STDERR + '\\n');
}

function record(event) {
  fs.appendFileSync(RECORD_FILE, JSON.stringify({ pid: process.pid, ...event }) + '\\n');
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n');
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'protocol.initialize') {
    record({ type: 'init', config: msg.params?.config });
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        apiVersion: 1,
        pluginId: ID,
        pluginVersion: '1.2.3',
        capabilities: { required: [], optional: ['events.optional'] },
      },
    });
    return;
  }
  if (msg.method === 'protocol.ping') {
    send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
    return;
  }
  if (msg.method === 'settings.changed') {
    record({ type: 'settings.changed', params: msg.params });
    if (MODE === 'reject') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: REJECT_MSG } });
    } else {
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
    }
    return;
  }
  if (msg.method === 'protocol.shutdown') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'protocol.exit') {
    process.exit(0);
  }
});
`;
}

function readRecords(recordFile: string): Array<Record<string, unknown>> {
  if (!fs.existsSync(recordFile)) return [];
  return fs
    .readFileSync(recordFile, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe('panel helpers', () => {
  it('extracts only the last directory segment and strips full paths and secrets', () => {
    expect(dirLastSegment('/var/lib/demo/plugins/my-plugin/')).toBe('my-plugin');
    expect(dirLastSegment('C:\\Users\\demo\\plugins\\win-plugin\\')).toBe('win-plugin');
    expect(dirLastSegment('')).toBe('');

    const table = new SecretTable();
    table.add(['sk-secret-value-123456']);
    const cleaned = sanitizePanelText(
      'failed at /home/alice/private/plugins/bad-dir/manifest.json with sk-secret-value-123456 and ~/secret/dir/file.txt',
      '/home/alice/private/plugins/bad-dir',
      table.redact
    );
    expect(cleaned).not.toContain('/home/alice');
    expect(cleaned).not.toContain('~/secret');
    expect(cleaned).not.toContain('sk-secret-value-123456');
    expect(cleaned).toContain('bad-dir');
  });

  it('produces deterministic fallback plugin IDs', () => {
    const a = stableFallbackPluginId('/tmp/plugins/broken-a');
    const b = stableFallbackPluginId('/tmp/plugins/broken-a');
    const c = stableFallbackPluginId('/tmp/plugins/broken-a', 2);
    expect(a).toBe(b);
    expect(a).toMatch(/^unidentified:[a-f0-9]{12}$/);
    expect(c).toBe(`${a}-2`);
  });
});

describe('buildGatewayPluginsPanel', () => {
  it('exposes strictly the four allowed methods and returns empty list when no plugins configured', async () => {
    const configDir = makeTempDir('gw-empty-');
    const sup = trackSupervisor(
      new GatewayPluginSupervisor({
        gatewayVersion: '4.2.0',
        configDir,
        env: {},
        onLog: () => {},
        onError: () => {},
      })
    );
    sup.configure(makeSupervisorConfig([]));
    await sup.whenIdle();

    const panel = buildGatewayPluginsPanel(sup, { locale: () => 'en' });
    expect(Object.keys(panel).sort()).toEqual(['detail', 'list', 'logs', 'updateSettings']);
    expect(panel.list()).toEqual([]);
    expect(panel.detail('missing')).toBeUndefined();
    expect(panel.logs('missing')).toBeUndefined();

    const missingUpdate = await panel.updateSettings('missing', { revision: 0, set: { a: 1 } });
    expect(missingUpdate).toMatchObject({ ok: false, status: 404, code: 'unknown_plugin' });
  });

  it('serves live status, grouped settings without leaking secrets, redacted logs, and live updates', async () => {
    const configDir = makeTempDir('gw-live-');
    const recordFile = path.join(makeTempDir('rec-'), 'events.ndjson');
    const secretValue = 'sk-panel-live-secret-9876543210';
    const table = new SecretTable();
    table.add([secretValue]);

    const pluginDir = createPluginOnDisk(
      sampleManifest({ id: 'live-panel' }),
      livePluginScript({
        id: 'live-panel',
        recordFile,
        startupStderr: `booting with ${secretValue}`,
      })
    );

    const env: NodeJS.ProcessEnv = { PANEL_TEST_TOKEN: secretValue };
    const sup = trackSupervisor(
      new GatewayPluginSupervisor({
        gatewayVersion: '4.2.0',
        configDir,
        env,
        redact: table.redact,
        onLog: () => {},
        onError: () => {},
      })
    );
    sup.configure(makeSupervisorConfig([{ path: pluginDir, enabled: true }]));
    await waitFor(
      () =>
        sup.list().some((s) => s.id === 'live-panel' && s.state === 'running') &&
        sup.recentLogs('live-panel', 10).length > 0
    );

    const panel = buildGatewayPluginsPanel(sup, { locale: () => 'zh-CN', redact: table.redact });
    const list = panel.list();
    expect(list).toHaveLength(1);
    const item = list[0]!;
    expect(item.id).toBe('live-panel');
    expect(item.dirName).toBe(path.basename(pluginDir));
    expect(item.name).toBe('Panel Demo');
    expect(item.version).toBe('1.2.3');
    expect(item.state).toBe('running');
    expect(item.hasSettings).toBe(true);
    expect(item.needsAttention).toBe(false);
    expect(item.capabilities).toEqual({
      declared: { required: [], optional: ['events.optional'] },
      granted: [],
    });
    expect(JSON.stringify(list)).not.toContain(pluginDir);

    // Update secret via env reference + regular setting; verify live delivery
    const updated = await panel.updateSettings('live-panel', {
      revision: 0,
      set: {
        'poll.interval': 120,
        'api.secret': { $env: 'PANEL_TEST_TOKEN' },
      },
      locale: 'zh-CN',
    });
    expect(updated.ok).toBe(true);
    if (updated.ok) {
      expect(updated.status).toBe('applied');
      expect(updated.revision).toBe(1);
      expect(updated.message).toContain('生效');
      expect(JSON.stringify(updated)).not.toContain(secretValue);
    }

    const changedEvents = readRecords(recordFile).filter((r) => r.type === 'settings.changed');
    expect(changedEvents).toHaveLength(1);
    expect(changedEvents[0]!.params).toMatchObject({
      revision: 1,
      values: {
        'poll.interval': 120,
        mode: 'balanced',
        'api.secret': secretValue,
      },
    });

    // Detail exposes grouped settings, secret state/envVar only, never plaintext
    const detail = panel.detail('live-panel')!;
    expect(detail.settings?.revision).toBe(1);
    expect(detail.settings?.groups.map((g) => g.name)).toEqual(['巡检', DEFAULT_SETTING_GROUP]);
    const secretItem = detail.settings!.groups
      .flatMap((g) => g.items)
      .find((i) => i.key === 'api.secret')!;
    expect(secretItem.secret).toBe(true);
    expect(secretItem.secretSet).toBe(true);
    expect(secretItem.secretState).toBe('set');
    expect(secretItem.envVar).toBe('PANEL_TEST_TOKEN');
    expect('value' in secretItem).toBe(false);
    expect('default' in secretItem).toBe(false);
    expect(JSON.stringify(detail)).not.toContain(secretValue);

    // Logs are redacted
    const logs = panel.logs('live-panel', 50)!;
    expect(logs.pluginId).toBe('live-panel');
    expect(logs.entries.length).toBeGreaterThan(0);
    expect(JSON.stringify(logs)).not.toContain(secretValue);

    // Stale revision -> 409 carrying current revision; values unchanged
    const conflict = await panel.updateSettings('live-panel', {
      revision: 0,
      set: { mode: 'quiet' },
      locale: 'en',
    });
    expect(conflict).toMatchObject({
      ok: false,
      status: 409,
      code: 'revision_mismatch',
      revision: 1,
    });

    // Invalid value + plaintext secret -> 422 with per-field errors, plaintext not echoed
    const plaintextLeak = 'plain-secret-must-never-echo-42';
    const invalid = await panel.updateSettings('live-panel', {
      revision: 1,
      set: {
        'poll.interval': 1,
        'api.secret': plaintextLeak,
      },
      locale: 'en',
    });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok && invalid.code === 'validation_failed') {
      expect(invalid.status).toBe(422);
      expect(invalid.errors.map((e) => e.key).sort()).toEqual(['api.secret', 'poll.interval']);
      expect(JSON.stringify(invalid)).not.toContain(plaintextLeak);
    }
    // Original value preserved
    const afterInvalid = panel.detail('live-panel')!;
    expect(
      afterInvalid.settings?.groups.flatMap((g) => g.items).find((i) => i.key === 'poll.interval')
        ?.value
    ).toBe(120);
  });

  it('lists deliberately disabled and rejected plugins, strips paths, and flags needsAttention accurately', async () => {
    const configDir = makeTempDir('gw-mixed-');
    const disabledDir = createPluginOnDisk(
      sampleManifest({ id: 'disabled-ok', name: 'Disabled OK' }),
      'export {};\n'
    );
    const brokenDir = makeTempDir('plugin-broken-');
    fs.writeFileSync(path.join(brokenDir, GATEWAY_PLUGIN_MANIFEST_FILENAME), '{ invalid json');

    const sup = trackSupervisor(
      new GatewayPluginSupervisor({
        gatewayVersion: '4.2.0',
        configDir,
        env: {},
        onLog: () => {},
        onError: () => {},
      })
    );
    sup.configure(
      makeSupervisorConfig([
        { path: disabledDir, enabled: false },
        { path: brokenDir, enabled: true },
      ])
    );
    await sup.whenIdle();

    const panel = buildGatewayPluginsPanel(sup, { locale: () => 'en' });
    const list = panel.list();
    expect(list).toHaveLength(2);

    const disabledItem = list.find((p) => p.state === 'disabled')!;
    expect(disabledItem.id).toBe(stableFallbackPluginId(disabledDir));
    expect(disabledItem.state).toBe('disabled');
    expect(disabledItem.needsAttention).toBe(false);
    expect(disabledItem.dirName).toBe(path.basename(disabledDir));

    const rejectedItem = list.find((p) => p.state === 'rejected')!;
    expect(rejectedItem.id).toBe(stableFallbackPluginId(brokenDir));
    expect(rejectedItem.needsAttention).toBe(true);
    expect(rejectedItem.dirName).toBe(path.basename(brokenDir));
    expect(rejectedItem.reason).toBeTruthy();
    expect(rejectedItem.reason).not.toContain(brokenDir);

    // Fallback ID works for detail/logs and rejects settings updates with 422
    expect(panel.detail(rejectedItem.id)?.plugin.id).toBe(rejectedItem.id);
    expect(panel.logs(rejectedItem.id)).toEqual({ pluginId: rejectedItem.id, entries: [] });
    const noSettingsRes = await panel.updateSettings(rejectedItem.id, { revision: 0, set: { a: 1 } });
    expect(noSettingsRes).toMatchObject({ ok: false, status: 422, code: 'validation_failed' });
  });

  it('flags auto-disabled snapshots as needsAttention and sanitizes plugin-rejected errors', async () => {
    const configDir = makeTempDir('gw-reject-');
    const recordFile = path.join(makeTempDir('rec-'), 'reject.ndjson');
    const secretValue = 'sk-reject-secret-111222333';
    const table = new SecretTable();
    table.add([secretValue]);

    const pluginDir = createPluginOnDisk(
      sampleManifest({ id: 'rejecting-plugin' }),
      livePluginScript({
        id: 'rejecting-plugin',
        recordFile,
        mode: 'reject',
        rejectMessage: `cannot apply for /private/host/dir/file with ${secretValue}`,
      })
    );

    const sup = trackSupervisor(
      new GatewayPluginSupervisor({
        gatewayVersion: '4.2.0',
        configDir,
        env: {},
        redact: table.redact,
        onLog: () => {},
        onError: () => {},
      })
    );
    sup.configure(makeSupervisorConfig([{ path: pluginDir, enabled: true }]));
    await waitFor(() => sup.list().some((s) => s.id === 'rejecting-plugin' && s.state === 'running'));

    const panel = buildGatewayPluginsPanel(sup, { locale: () => 'en', redact: table.redact });
    const rejected = await panel.updateSettings('rejecting-plugin', {
      revision: 0,
      set: { mode: 'verbose' },
    });
    expect(rejected.ok).toBe(false);
    if (!rejected.ok && rejected.code === 'plugin_rejected') {
      expect(rejected.status).toBe(422);
      expect(rejected.statusDetail).toBe('rejected_by_plugin');
      expect(rejected.error).not.toContain(secretValue);
      expect(rejected.error).not.toContain('/private/host/dir');
    }

    // Synthetic auto-disabled and failed snapshots expose needsAttention, failureCount, nextRetryAt
    const fakeSup = {
      list: (): readonly GatewayPluginSnapshot[] => [
        {
          id: 'auto-off',
          path: '/srv/plugins/auto-off',
          name: 'Auto Off',
          version: '1.0.0',
          state: 'disabled',
          disabledReason: 'crash loop at /srv/plugins/auto-off/index.mjs',
          failureCount: 5,
          updatedAt: 1000,
        },
        {
          id: 'retrying',
          path: '/srv/plugins/retrying',
          name: 'Retrying',
          version: '1.0.0',
          state: 'failed',
          reason: 'exit 1',
          failureCount: 2,
          nextRetryAt: 999999,
          updatedAt: 2000,
        },
      ],
      viewSettings: () => undefined,
      recentLogs: () => [],
      updateSettings: async () => ({ ok: false as const, code: 'unknown_plugin' as const }),
    } as unknown as GatewayPluginSupervisor;

    const fakePanel = buildGatewayPluginsPanel(fakeSup);
    const fakeList = fakePanel.list();
    expect(fakeList[0]).toMatchObject({
      id: 'auto-off',
      dirName: 'auto-off',
      state: 'disabled',
      needsAttention: true,
      failureCount: 5,
    });
    expect(fakeList[0]!.reason).not.toContain('/srv/plugins');
    expect(fakeList[1]).toMatchObject({
      id: 'retrying',
      dirName: 'retrying',
      state: 'failed',
      needsAttention: false,
      failureCount: 2,
      nextRetryAt: 999999,
    });
  });

  it('includes service provides, uses, and diagnostics in A15 detail', async () => {
    const configDir = makeTempDir('gw-svc-panel-');
    const recordA = path.join(makeTempDir('rec-a-'), 'events.ndjson');
    const recordB = path.join(makeTempDir('rec-b-'), 'events.ndjson');
    const providerADir = createPluginOnDisk(
      sampleManifest({
        id: 'svc-provider-a',
        services: {
          provides: [
            {
              id: 'notes.store',
              version: '1.0.0',
              title: 'Notes A',
              actions: [{ id: 'get', title: 'Get', effect: false }],
            },
          ],
        },
      }),
      livePluginScript({ id: 'svc-provider-a', recordFile: recordA })
    );
    const providerBDir = createPluginOnDisk(
      sampleManifest({
        id: 'svc-provider-b',
        services: {
          provides: [{ id: 'notes.store', version: '2.0.0', title: 'Notes B' }],
          uses: [
            { id: 'notes.store', version: '^2.0.0' },
            { id: 'missing.svc', version: '^1.0.0' },
          ],
        },
      }),
      livePluginScript({ id: 'svc-provider-b', recordFile: recordB })
    );

    const sup = trackSupervisor(
      new GatewayPluginSupervisor({
        gatewayVersion: '4.2.0',
        configDir,
        onLog: () => {},
        onError: () => {},
      })
    );
    sup.configure(
      makeSupervisorConfig([
        { path: providerADir, enabled: true },
        { path: providerBDir, enabled: true },
      ])
    );
    await waitFor(
      () =>
        sup.list().some((s) => s.id === 'svc-provider-a' && s.state === 'running') &&
        sup.list().some((s) => s.id === 'svc-provider-b' && s.state === 'running')
    );

    const panel = buildGatewayPluginsPanel(sup);
    const detailA = panel.detail('svc-provider-a')!;
    expect(detailA.services?.provides).toHaveLength(1);
    expect(detailA.services?.provides[0]).toMatchObject({
      id: 'notes.store',
      version: '1.0.0',
      registered: true,
      status: 'available',
    });

    const detailB = panel.detail('svc-provider-b')!;
    expect(detailB.services?.provides[0]).toMatchObject({
      id: 'notes.store',
      registered: false,
      status: 'conflict',
    });
    expect(detailB.services?.uses.map((u) => [u.id, u.status])).toEqual([
      ['notes.store', 'version_mismatch'],
      ['missing.svc', 'missing'],
    ]);
    expect(detailB.services?.diagnostics.map((d) => d.kind).sort()).toEqual([
      'duplicate_service',
      'missing_provider',
      'version_mismatch',
    ]);
  });

  it('projects list settings metadata, hosts, and missing-host/missing-env diagnostics without leaking secrets', async () => {
    const baseDir = makeTempDir('panel-list-');
    const pluginDir = makeTempDir('panel-list-plugin-');
    fs.writeFileSync(
      path.join(pluginDir, 'fleetherd-gateway-plugin.json'),
      JSON.stringify({
        id: 'list-demo',
        name: 'List Demo',
        version: '1.0.0',
        apiVersion: 1,
        entry: { runtime: 'node', path: 'index.mjs' },
        contributes: {
          settings: [
            {
              key: 'connections',
              title: 'Connections',
              type: 'list',
              itemTitle: 'Connection',
              keyField: 'name',
              fields: [
                { key: 'name', title: 'Alias', type: 'string', required: true },
                { key: 'host', title: 'Host', type: 'host' },
                { key: 'token', title: 'Token', type: 'string', secret: true },
              ],
            },
          ],
        },
      })
    );
    fs.writeFileSync(path.join(pluginDir, 'index.mjs'), 'export {};\n');

    const secretVal = 'top-secret-panel-value-42';
    let hosts = ['box-a', 'box-b'];
    const sup = new GatewayPluginSupervisor({
      configDir: baseDir,
      gatewayVersion: '4.2.0',
      env: { TOKEN_OK: secretVal },
      getHosts: () => hosts,
      launch: () => {
        throw new Error('not launched in unit test');
      },
    });
    sup.settings().registerManifest('list-demo', {
      id: 'list-demo',
      name: 'List Demo',
      version: '1.0.0',
      apiVersion: 1,
      entry: { runtime: 'node', path: 'index.mjs' },
      contributes: {
        settings: [
          {
            key: 'connections',
            title: 'Connections',
            type: 'list',
            itemTitle: 'Connection',
            keyField: 'name',
            fields: [
              { key: 'name', title: 'Alias', type: 'string', required: true },
              { key: 'host', title: 'Host', type: 'host' },
              { key: 'token', title: 'Token', type: 'string', secret: true },
            ],
          },
        ],
      },
    });
    const saved = await sup.updateSettings('list-demo', {
      revision: 0,
      set: {
        connections: [
          { name: 'main', host: 'box-a', token: { $env: 'TOKEN_OK' } },
          { name: 'backup', host: 'box-b', token: { $env: 'TOKEN_MISSING' } },
        ],
      },
    });
    expect(saved.ok).toBe(true);
    hosts = ['box-b'];

    const view = sup.viewSettings('list-demo')!;
    expect(view.hosts).toEqual(['box-b']);
    expect(JSON.stringify(view)).not.toContain(secretVal);
    expect(view.items[0]!.listItems?.[0]!.issues?.some((i) => i.kind === 'missing_host')).toBe(true);
    expect(view.items[0]!.listItems?.[1]!.secrets.token).toEqual({
      secretState: 'missing_env',
      envVar: 'TOKEN_MISSING',
    });
  });
});
