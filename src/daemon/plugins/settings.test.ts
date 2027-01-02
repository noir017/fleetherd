import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SecretTable } from '../../config/redact.js';
import { parseConfig, type Config } from '../../config/schema.js';
import {
  DEFAULT_SETTING_GROUP,
  GATEWAY_PLUGIN_MANIFEST_FILENAME,
  parseGatewayPluginManifest,
  type GatewayPluginManifest,
} from './manifest.js';
import {
  PLUGIN_SETTINGS_FILENAME,
  PluginSettingsStore,
  type SettingsChangedDeliveryResult,
} from './settings.js';
import { GatewayPluginSupervisor, type GatewayPluginSupervisorConfig } from './supervisor.js';
import { checkGatewayPlugins } from './trusted.js';

const tmpDirs: string[] = [];
const activeSupervisors: GatewayPluginSupervisor[] = [];

function makeTempDir(prefix = 'fleetherd-plugin-settings-'): string {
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

function sampleManifest(overrides: Partial<GatewayPluginManifest> = {}): GatewayPluginManifest {
  return {
    id: 'demo-plugin',
    name: 'Demo Plugin',
    version: '1.0.0',
    apiVersion: 1,
    entry: { runtime: 'node', path: 'index.mjs' },
    contributes: {
      settings: [
        {
          key: 'poll.interval_sec',
          title: 'Poll interval',
          type: 'integer',
          default: 60,
          min: 10,
          max: 3600,
          group: '巡检与通知',
        },
        {
          key: 'mode',
          title: 'Mode',
          type: 'string',
          default: 'balanced',
          enum: ['quiet', 'balanced', 'verbose'],
        },
        {
          key: 'ratio',
          title: 'Ratio',
          type: 'number',
          default: 0.5,
          min: 0,
          max: 1,
          group: '巡检与通知',
        },
        {
          key: 'auto.retry',
          title: 'Auto retry',
          type: 'boolean',
          default: true,
          group: '在线与值班',
        },
        {
          key: 'api.token',
          title: 'API Token',
          type: 'string',
          secret: true,
        },
      ],
    },
    ...overrides,
  };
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

function fakeSettingsPluginScript(opts: {
  id: string;
  recordFile: string;
  mode?: 'accept' | 'reject' | 'unsupported' | 'timeout' | 'disconnect';
  rejectMessage?: string;
  delayMs?: number;
}): string {
  return `
import fs from 'node:fs';
import readline from 'node:readline';

const ID = ${JSON.stringify(opts.id)};
const RECORD_FILE = ${JSON.stringify(opts.recordFile)};
const MODE = ${JSON.stringify(opts.mode ?? 'accept')};
const REJECT_MSG = ${JSON.stringify(opts.rejectMessage ?? 'rejected by plugin')};
const DELAY_MS = ${JSON.stringify(opts.delayMs ?? 0)};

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
        pluginVersion: '1.0.0',
        capabilities: { required: [], optional: [] },
      },
    });
    return;
  }
  if (msg.method === 'protocol.initialized') {
    record({ type: 'initialized' });
    return;
  }
  if (msg.method === 'protocol.ping') {
    send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
    return;
  }
  if (msg.method === 'settings.changed') {
    record({ type: 'settings.changed', params: msg.params });
    const respond = () => {
      if (MODE === 'accept') {
        send({ jsonrpc: '2.0', id: msg.id, result: {} });
      } else if (MODE === 'reject') {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: REJECT_MSG } });
      } else if (MODE === 'unsupported') {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found' } });
      } else if (MODE === 'disconnect') {
        process.exit(0);
      }
      // MODE === 'timeout': intentionally never reply
    };
    if (DELAY_MS > 0) setTimeout(respond, DELAY_MS);
    else respond();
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

function createPluginOnDisk(
  manifest: GatewayPluginManifest,
  entryCode: string
): string {
  const dir = makeTempDir(`plugin-${manifest.id}-`);
  fs.writeFileSync(
    path.join(dir, GATEWAY_PLUGIN_MANIFEST_FILENAME),
    JSON.stringify(manifest, null, 2)
  );
  fs.writeFileSync(path.join(dir, manifest.entry.path), entryCode);
  return dir;
}

function readRecords(file: string): Array<Record<string, unknown>> {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe('PluginSettingsStore unit tests', () => {
  it('stores only modified values in 0600 plugin-settings.json and groups items in view()', async () => {
    const baseDir = makeTempDir('cfg-');
    const store = new PluginSettingsStore({ baseDir, getEnv: () => ({}) });
    store.registerManifest('demo-plugin', sampleManifest());

    const initialView = store.view('demo-plugin')!;
    expect(initialView.revision).toBe(0);
    expect(initialView.groups.map((g) => g.name)).toEqual([
      '巡检与通知',
      DEFAULT_SETTING_GROUP,
      '在线与值班',
    ]);
    expect(initialView.groups[0]!.items.map((i) => i.key)).toEqual(['poll.interval_sec', 'ratio']);
    expect(initialView.groups[1]!.items.map((i) => i.key)).toEqual(['mode', 'api.token']);
    expect(initialView.groups[2]!.items.map((i) => i.key)).toEqual(['auto.retry']);
    expect(initialView.items.every((i) => i.isDefault)).toBe(true);

    const res = await store.update('demo-plugin', {
      revision: 0,
      set: { 'poll.interval_sec': 120 },
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.revision).toBe(1);
      expect(res.status).toBe('saved_restart_required');
    }

    const filePath = path.join(baseDir, PLUGIN_SETTINGS_FILENAME);
    if (process.platform !== 'win32') {
      expect(fs.statSync(filePath).mode & 0o777).toBe(0o600);
    }
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as {
      version: number;
      plugins: Record<string, { revision: number; values: Record<string, unknown> }>;
    };
    expect(raw.version).toBe(1);
    expect(raw.plugins['demo-plugin']).toEqual({
      revision: 1,
      values: { 'poll.interval_sec': 120 },
    });

    // Unset reverts back to default and removes key from disk.
    const unsetRes = await store.update('demo-plugin', {
      revision: 1,
      unset: ['poll.interval_sec'],
    });
    expect(unsetRes.ok).toBe(true);
    const rawAfterUnset = JSON.parse(fs.readFileSync(filePath, 'utf8')) as {
      plugins: Record<string, { revision: number; values: Record<string, unknown> }>;
    };
    expect(rawAfterUnset.plugins['demo-plugin']!.values).toEqual({});
  });

  it('rejects invalid types, bounds, enums, undeclared/reserved/prototype keys, and stale revision without touching disk', async () => {
    const baseDir = makeTempDir('cfg-');
    const store = new PluginSettingsStore({ baseDir, getEnv: () => ({}) });
    store.registerManifest('demo-plugin', sampleManifest());

    const seed = await store.update('demo-plugin', {
      revision: 0,
      set: { mode: 'verbose' },
    });
    expect(seed.ok).toBe(true);
    const filePath = path.join(baseDir, PLUGIN_SETTINGS_FILENAME);
    const beforeBytes = fs.readFileSync(filePath);

    // Stale revision
    const stale = await store.update('demo-plugin', {
      revision: 0,
      set: { mode: 'quiet' },
    });
    expect(stale.ok).toBe(false);
    if (!stale.ok && stale.code === 'revision_mismatch') {
      expect(stale.currentRevision).toBe(1);
    } else {
      throw new Error('expected revision_mismatch');
    }

    // Multiple validation failures in one call
    const bad = await store.update('demo-plugin', {
      revision: 1,
      set: {
        'poll.interval_sec': 5, // below min
        ratio: 1.5, // above max
        mode: 'turbo', // not in enum
        'auto.retry': 'yes', // wrong type
        path: '/evil',
        enabled: true,
        entry: { runtime: 'exec', path: 'x' },
        'storage.kv': true,
        constructor: 'pollute',
      },
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok && bad.code === 'validation_failed') {
      const keys = bad.errors.map((e) => e.key);
      expect(keys).toEqual(
        expect.arrayContaining([
          'poll.interval_sec',
          'ratio',
          'mode',
          'auto.retry',
          'path',
          'enabled',
          'entry',
          'storage.kv',
          'constructor',
        ])
      );
    } else {
      throw new Error('expected validation_failed');
    }

    // Prototype pollution via JSON.parse("__proto__")
    const protoPayload = JSON.parse('{"__proto__": {"polluted": true}}') as Record<string, unknown>;
    const protoRes = await store.update('demo-plugin', { revision: 1, set: protoPayload });
    expect(protoRes.ok).toBe(false);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    // File must not have changed by a single byte
    expect(fs.readFileSync(filePath)).toEqual(beforeBytes);
  });

  it('enforces secret $env references, redacts values, and omits missing env vars', async () => {
    const baseDir = makeTempDir('cfg-');
    const secretVal = 'sk-super-secret-value-987654321';
    const env: NodeJS.ProcessEnv = {};
    const table = new SecretTable();
    const store = new PluginSettingsStore({
      baseDir,
      getEnv: () => env,
      redact: table.redact,
      addSecret: (v) => table.add([v]),
    });
    store.registerManifest('demo-plugin', sampleManifest());

    // Plaintext secret is rejected and never echoed in error
    const plainRes = await store.update('demo-plugin', {
      revision: 0,
      set: { 'api.token': secretVal },
    });
    expect(plainRes.ok).toBe(false);
    if (!plainRes.ok) {
      expect(plainRes.message).not.toContain(secretVal);
    }

    // Bad env var names rejected
    for (const badEnv of ['bad-name', '123VAR', 'lower_var', '']) {
      const badEnvRes = await store.update('demo-plugin', {
        revision: 0,
        set: { 'api.token': { $env: badEnv } },
      });
      expect(badEnvRes.ok, badEnv).toBe(false);
    }

    // Valid $env ref when env var is not set yet
    const okRes = await store.update('demo-plugin', {
      revision: 0,
      set: { 'api.token': { $env: 'DEMO_PLUGIN_API_TOKEN' } },
    });
    expect(okRes.ok).toBe(true);

    const fileContent = fs.readFileSync(path.join(baseDir, PLUGIN_SETTINGS_FILENAME), 'utf8');
    expect(fileContent).toContain('DEMO_PLUGIN_API_TOKEN');
    expect(fileContent).not.toContain(secretVal);

    const viewMissing = store.view('demo-plugin')!;
    const tokenItemMissing = viewMissing.items.find((i) => i.key === 'api.token')!;
    expect(tokenItemMissing.secret).toBe(true);
    expect(tokenItemMissing.secretState).toBe('missing_env');
    expect(tokenItemMissing.envVar).toBe('DEMO_PLUGIN_API_TOKEN');
    expect(tokenItemMissing.value).toBeUndefined();

    // Plugin does not receive missing secret
    const initMissing = store.resolveInitialConfig('demo-plugin');
    expect('api.token' in initMissing.values).toBe(false);

    // Now set env var: view still never exposes plaintext, plugin receives it, redactor masks it
    env.DEMO_PLUGIN_API_TOKEN = secretVal;
    const viewSet = store.view('demo-plugin')!;
    const tokenItemSet = viewSet.items.find((i) => i.key === 'api.token')!;
    expect(tokenItemSet.secretState).toBe('set');
    expect(tokenItemSet.envVar).toBe('DEMO_PLUGIN_API_TOKEN');
    expect(tokenItemSet.value).toBeUndefined();
    expect(JSON.stringify(viewSet)).not.toContain(secretVal);

    const initSet = store.resolveInitialConfig('demo-plugin');
    expect(initSet.values['api.token']).toBe(secretVal);
    expect(table.redact(`leaked ${secretVal} here`)).toBe('leaked *** here');
  });

  it('falls back to defaults on manifest upgrade while preserving invalid/unknown stored values on disk', async () => {
    const baseDir = makeTempDir('cfg-');
    const filePath = path.join(baseDir, PLUGIN_SETTINGS_FILENAME);
    fs.writeFileSync(
      filePath,
      JSON.stringify({
        version: 1,
        plugins: {
          'demo-plugin': {
            revision: 3,
            values: {
              'poll.interval_sec': 5, // now below min: 10
              mode: 'legacy-mode', // removed from enum
              'removed.setting': 'keep-me',
            },
          },
        },
      }),
      { mode: 0o600 }
    );

    const store = new PluginSettingsStore({ baseDir, getEnv: () => ({}) });
    store.registerManifest('demo-plugin', sampleManifest());

    const view = store.view('demo-plugin')!;
    expect(view.revision).toBe(3);
    const pollItem = view.items.find((i) => i.key === 'poll.interval_sec')!;
    expect(pollItem.value).toBe(60);
    expect(pollItem.isDefault).toBe(true);
    expect(pollItem.invalidStored).toBe(true);
    expect(pollItem.invalidReason).toContain('>= 10');

    const modeItem = view.items.find((i) => i.key === 'mode')!;
    expect(modeItem.value).toBe('balanced');
    expect(modeItem.invalidStored).toBe(true);
    expect(view.unknownStoredKeys).toEqual(['removed.setting']);

    // Initial config uses defaults and omits removed.setting
    const resolved = store.resolveInitialConfig('demo-plugin');
    expect(resolved.values['poll.interval_sec']).toBe(60);
    expect(resolved.values.mode).toBe('balanced');
    expect('removed.setting' in resolved.values).toBe(false);

    // Original invalid values remain preserved on disk
    const onDisk = JSON.parse(fs.readFileSync(filePath, 'utf8')) as {
      plugins: Record<string, { values: Record<string, unknown> }>;
    };
    expect(onDisk.plugins['demo-plugin']!.values).toEqual({
      'poll.interval_sec': 5,
      mode: 'legacy-mode',
      'removed.setting': 'keep-me',
    });
  });

  it('queues concurrent updates per plugin so later updates see the latest revision (including rollbacks)', async () => {
    const baseDir = makeTempDir('cfg-');
    let releaseFirst!: () => void;
    let calls = 0;

    const store = new PluginSettingsStore({
      baseDir,
      getEnv: () => ({}),
      deliverChanged: async (): Promise<SettingsChangedDeliveryResult> => {
        calls += 1;
        if (calls === 1) {
          await new Promise<void>((r) => {
            releaseFirst = r;
          });
          return { outcome: 'rejected', errorMessage: 'bad combo' };
        }
        return { outcome: 'applied' };
      },
    });
    store.registerManifest('demo-plugin', sampleManifest());

    const firstPromise = store.update('demo-plugin', {
      revision: 0,
      set: { mode: 'quiet' },
    });
    // Wait a tick so first update is in-flight waiting on deliverChanged
    await new Promise((r) => setTimeout(r, 10));

    // Concurrent second update with stale revision 0
    const secondPromise = store.update('demo-plugin', {
      revision: 0,
      set: { mode: 'verbose' },
    });

    releaseFirst();
    const [first, second] = await Promise.all([firstPromise, secondPromise]);

    // First was rejected -> rolled back to revision 2 (0 -> 1 -> 2)
    expect(first.ok).toBe(false);
    if (!first.ok && first.code === 'plugin_rejected') {
      expect(first.revision).toBe(2);
    }
    // Second saw revision 2 instead of 0
    expect(second.ok).toBe(false);
    if (!second.ok && second.code === 'revision_mismatch') {
      expect(second.currentRevision).toBe(2);
    }
  });

  it('sets aside a damaged plugin-settings.json and falls back to defaults', () => {
    const baseDir = makeTempDir('cfg-');
    const filePath = path.join(baseDir, PLUGIN_SETTINGS_FILENAME);
    fs.writeFileSync(filePath, '{ broken json', { mode: 0o600 });

    const logs: string[] = [];
    const store = new PluginSettingsStore({
      baseDir,
      getEnv: () => ({}),
      onLog: (msg) => logs.push(msg),
    });
    store.registerManifest('demo-plugin', sampleManifest());

    const view = store.view('demo-plugin')!;
    expect(view.revision).toBe(0);
    expect(view.items.find((i) => i.key === 'mode')!.value).toBe('balanced');
    expect(logs.some((l) => l.includes('damaged'))).toBe(true);

    const damagedFiles = fs
      .readdirSync(baseDir)
      .filter((name) => name.startsWith(`${PLUGIN_SETTINGS_FILENAME}.damaged-`));
    expect(damagedFiles).toHaveLength(1);
    expect(fs.readFileSync(path.join(baseDir, damagedFiles[0]!), 'utf8')).toBe('{ broken json');
  });
});

describe('GatewayPluginSupervisor A14 live settings integration', () => {
  it('delivers initial config and live settings.changed without changing PID or config.yaml', async () => {
    const configDir = makeTempDir('gw-cfg-');
    const configYamlPath = path.join(configDir, 'config.yaml');
    fs.writeFileSync(configYamlPath, 'plugins: []\n');
    const yamlBefore = fs.readFileSync(configYamlPath);

    const recordFile = path.join(makeTempDir('rec-'), 'events.ndjson');
    const manifest = sampleManifest({ id: 'live-plugin' });
    const pluginDir = createPluginOnDisk(
      manifest,
      fakeSettingsPluginScript({ id: 'live-plugin', recordFile, mode: 'accept' })
    );

    const env: NodeJS.ProcessEnv = { LIVE_TOKEN: 'sk-live-token-abcdef1234' };
    const sup = trackSupervisor(
      new GatewayPluginSupervisor({
        gatewayVersion: '4.2.0',
        configDir,
        env,
        onLog: () => {},
        onError: () => {},
      })
    );

    const cfg = makeSupervisorConfig([{ path: pluginDir, enabled: true }]);
    sup.configure(cfg);
    await waitFor(() => sup.list().some((s) => s.id === 'live-plugin' && s.state === 'running'));
    const pidBefore = sup.list().find((s) => s.id === 'live-plugin')!.pid!;

    // Initial config received in protocol.initialize
    const initEvent = readRecords(recordFile).find((r) => r.type === 'init')!;
    expect(initEvent.config).toEqual({
      'poll.interval_sec': 60,
      mode: 'balanced',
      ratio: 0.5,
      'auto.retry': true,
    });

    // Live update: plugin receives settings.changed, PID stays identical
    const res = await sup.updateSettings('live-plugin', {
      revision: 0,
      set: {
        'poll.interval_sec': 300,
        'api.token': { $env: 'LIVE_TOKEN' },
      },
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.status).toBe('applied');
      expect(res.revision).toBe(1);
    }

    const pidAfter = sup.list().find((s) => s.id === 'live-plugin')!.pid!;
    expect(pidAfter).toBe(pidBefore);

    const changedEvents = readRecords(recordFile).filter((r) => r.type === 'settings.changed');
    expect(changedEvents).toHaveLength(1);
    expect(changedEvents[0]!.params).toEqual({
      revision: 1,
      values: {
        'poll.interval_sec': 300,
        mode: 'balanced',
        ratio: 0.5,
        'auto.retry': true,
        'api.token': 'sk-live-token-abcdef1234',
      },
    });

    // Simulate /reload with rotated secret in .env -> preserves settings, pushes new secret without restarting
    env.LIVE_TOKEN = 'sk-rotated-token-99999999';
    sup.configure(cfg);
    await sup.whenIdle();
    expect(sup.list().find((s) => s.id === 'live-plugin')!.pid).toBe(pidBefore);

    const changedAfterReload = readRecords(recordFile).filter((r) => r.type === 'settings.changed');
    expect(changedAfterReload).toHaveLength(2);
    expect(changedAfterReload[1]!.params).toEqual({
      revision: 1,
      values: {
        'poll.interval_sec': 300,
        mode: 'balanced',
        ratio: 0.5,
        'auto.retry': true,
        'api.token': 'sk-rotated-token-99999999',
      },
    });

    // config.yaml untouched byte-for-byte
    expect(fs.readFileSync(configYamlPath)).toEqual(yamlBefore);
  });

  it('handles -32602 rollback with secret redaction, -32601 unsupported, timeout, and disconnect accurately', async () => {
    const configDir = makeTempDir('gw-outcomes-');
    const secretVal = 'sk-secret-do-not-leak-7777';
    const env: NodeJS.ProcessEnv = { REJECT_SECRET: secretVal };
    const table = new SecretTable();

    const makeSup = (timeoutMs = 200) =>
      trackSupervisor(
        new GatewayPluginSupervisor({
          gatewayVersion: '4.2.0',
          configDir,
          env,
          redact: table.redact,
          settingsTimeoutMs: timeoutMs,
          onLog: () => {},
          onError: () => {},
        })
      );

    // 1. -32602 rejection + rollback + secret redaction + truncation
    const rejectRec = path.join(makeTempDir('rec-'), 'reject.ndjson');
    const rejectDir = createPluginOnDisk(
      sampleManifest({ id: 'reject-plugin' }),
      fakeSettingsPluginScript({
        id: 'reject-plugin',
        recordFile: rejectRec,
        mode: 'reject',
        rejectMessage: `invalid token ${secretVal} ${'x'.repeat(300)}`,
      })
    );
    const sup1 = makeSup();
    sup1.configure(makeSupervisorConfig([{ path: rejectDir, enabled: true }]));
    await waitFor(() => sup1.list().some((s) => s.id === 'reject-plugin' && s.state === 'running'));

    const rejectRes = await sup1.updateSettings('reject-plugin', {
      revision: 0,
      set: { mode: 'quiet', 'api.token': { $env: 'REJECT_SECRET' } },
    });
    expect(rejectRes.ok).toBe(false);
    if (!rejectRes.ok && rejectRes.code === 'plugin_rejected') {
      expect(rejectRes.status).toBe('rejected_by_plugin');
      expect(rejectRes.revision).toBe(2);
      expect(rejectRes.pluginError).not.toContain(secretVal);
      expect(rejectRes.pluginError.length).toBeLessThanOrEqual(245);
    } else {
      throw new Error('expected plugin_rejected');
    }
    expect(sup1.viewSettings('reject-plugin')!.items.find((i) => i.key === 'mode')!.value).toBe('balanced');
    await sup1.stop();

    // 2. -32601 unsupported
    const unsupRec = path.join(makeTempDir('rec-'), 'unsup.ndjson');
    const unsupDir = createPluginOnDisk(
      sampleManifest({ id: 'unsup-plugin' }),
      fakeSettingsPluginScript({ id: 'unsup-plugin', recordFile: unsupRec, mode: 'unsupported' })
    );
    const sup2 = makeSup();
    sup2.configure(makeSupervisorConfig([{ path: unsupDir, enabled: true }]));
    await waitFor(() => sup2.list().some((s) => s.id === 'unsup-plugin' && s.state === 'running'));

    const unsupRes = await sup2.updateSettings('unsup-plugin', {
      revision: 0,
      set: { mode: 'quiet' },
    });
    expect(unsupRes.ok).toBe(true);
    if (unsupRes.ok) {
      expect(unsupRes.status).toBe('saved_restart_required');
      if (unsupRes.status === 'saved_restart_required') {
        expect(unsupRes.reason).toBe('unsupported');
      }
      expect(unsupRes.message).not.toContain('applied');
    }
    await sup2.stop();

    // 3. Timeout -> saved_unconfirmed
    const timeoutRec = path.join(makeTempDir('rec-'), 'timeout.ndjson');
    const timeoutDir = createPluginOnDisk(
      sampleManifest({ id: 'timeout-plugin' }),
      fakeSettingsPluginScript({ id: 'timeout-plugin', recordFile: timeoutRec, mode: 'timeout' })
    );
    const sup3 = makeSup(150);
    sup3.configure(makeSupervisorConfig([{ path: timeoutDir, enabled: true }]));
    await waitFor(() => sup3.list().some((s) => s.id === 'timeout-plugin' && s.state === 'running'));

    const timeoutRes = await sup3.updateSettings('timeout-plugin', {
      revision: 0,
      set: { mode: 'verbose' },
    });
    expect(timeoutRes.ok).toBe(true);
    if (timeoutRes.ok) {
      expect(timeoutRes.status).toBe('saved_unconfirmed');
      if (timeoutRes.status === 'saved_unconfirmed') {
        expect(timeoutRes.reason).toBe('timeout');
      }
      expect(timeoutRes.message).toContain('not confirmed');
    }
    await sup3.stop();

    // 4. Disconnect mid-request -> saved_restart_required (disconnected)
    const discRec = path.join(makeTempDir('rec-'), 'disc.ndjson');
    const discDir = createPluginOnDisk(
      sampleManifest({ id: 'disc-plugin' }),
      fakeSettingsPluginScript({ id: 'disc-plugin', recordFile: discRec, mode: 'disconnect' })
    );
    const sup4 = makeSup(1000);
    sup4.configure(makeSupervisorConfig([{ path: discDir, enabled: true }]));
    await waitFor(() => sup4.list().some((s) => s.id === 'disc-plugin' && s.state === 'running'));

    const discRes = await sup4.updateSettings('disc-plugin', {
      revision: 0,
      set: { mode: 'quiet' },
    });
    expect(discRes.ok).toBe(true);
    if (discRes.ok) {
      expect(discRes.status).toBe('saved_restart_required');
      if (discRes.status === 'saved_restart_required') {
        expect(discRes.reason).toBe('disconnected');
      }
    }
    await sup4.stop();
  });

  it('isolates settings per plugin and shares identical version-mismatch reason between doctor and reload', async () => {
    const configDir = makeTempDir('gw-iso-');
    const recA = path.join(makeTempDir('rec-'), 'a.ndjson');
    const recB = path.join(makeTempDir('rec-'), 'b.ndjson');
    const dirA = createPluginOnDisk(
      sampleManifest({ id: 'plugin-a' }),
      fakeSettingsPluginScript({ id: 'plugin-a', recordFile: recA, mode: 'accept' })
    );
    const dirB = createPluginOnDisk(
      sampleManifest({ id: 'plugin-b' }),
      fakeSettingsPluginScript({ id: 'plugin-b', recordFile: recB, mode: 'accept' })
    );

    const incompatibleDir = createPluginOnDisk(
      sampleManifest({
        id: 'future-plugin',
        engines: { fleetherd: '>=5.0.0' },
        ...({ services: [{ name: 'x' }] } as Record<string, unknown>),
      } as GatewayPluginManifest),
      '// unused\n'
    );

    const sup = trackSupervisor(
      new GatewayPluginSupervisor({
        gatewayVersion: '4.2.0',
        configDir,
        onLog: () => {},
        onError: () => {},
      })
    );

    const cfg = makeSupervisorConfig([
      { path: dirA, enabled: true },
      { path: dirB, enabled: true },
      { path: incompatibleDir, enabled: true },
    ]);
    const plan = sup.configure(cfg);
    await waitFor(
      () =>
        sup.list().some((s) => s.id === 'plugin-a' && s.state === 'running') &&
        sup.list().some((s) => s.id === 'plugin-b' && s.state === 'running')
    );

    // Update plugin-a only -> plugin-b receives nothing
    const resA = await sup.updateSettings('plugin-a', {
      revision: 0,
      set: { 'poll.interval_sec': 90 },
    });
    expect(resA.ok).toBe(true);
    expect(readRecords(recA).filter((r) => r.type === 'settings.changed')).toHaveLength(1);
    expect(readRecords(recB).filter((r) => r.type === 'settings.changed')).toHaveLength(0);

    // Doctor and reload produce the exact same rejection reason for future-plugin
    const reloadReason = plan.rejected.find((r) => r.id === 'future-plugin')?.reason;
    expect(reloadReason).toBeDefined();
    expect(reloadReason).toContain('>=5.0.0');
    expect(reloadReason).toContain('4.2.0');
    expect(reloadReason).not.toContain('services');

    const doctorResult = checkGatewayPlugins(cfg, 'en', '4.2.0');
    expect(doctorResult.detail).toContain(reloadReason!);
  });

  it('validates, persists, resolves secrets/hosts, and handles upgrades for list settings', async () => {
    const baseDir = makeTempDir('list-settings-');
    const redactor = new SecretTable();
    const secretVal = 'Bearer super-secret-browser-token-999';
    let configuredHosts: string[] = ['worker-a', 'worker-b'];
    const env: NodeJS.ProcessEnv = { MAIN_AUTH: secretVal };
    const delivered: Array<{ revision: number; values: Record<string, unknown> }> = [];

    const listManifest = parseGatewayPluginManifest({
      id: 'browser-bridge',
      name: 'Browser Bridge',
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
              { key: 'url', title: 'URL', type: 'string', required: true },
              { key: 'host', title: 'Host', type: 'host' },
              { key: 'auth', title: 'Auth', type: 'string', secret: true },
              { key: 'timeout', title: 'Timeout', type: 'integer', default: 30, min: 5, max: 300 },
            ],
          },
        ],
      },
    });
    if (!listManifest.ok) throw new Error(listManifest.error);

    const store = new PluginSettingsStore({
      baseDir,
      getEnv: () => env,
      getHosts: () => configuredHosts,
      redact: redactor.redact,
      addSecret: (v) => redactor.add([v]),
      deliverChanged: async (_id, params) => {
        delivered.push(params);
        return { outcome: 'applied' };
      },
    });
    store.registerManifest('browser-bridge', listManifest.manifest);

    // 1. Valid save with 2 items (local + remote host, set + unset secret)
    const okRes = await store.update('browser-bridge', {
      revision: 0,
      set: {
        connections: [
          { name: 'local', url: 'http://127.0.0.1:9222', auth: { $env: 'MAIN_AUTH' }, timeout: 45 },
          { name: 'remote', url: 'http://127.0.0.1:9223', host: 'worker-a', auth: { $env: 'MISSING_AUTH' } },
        ],
      },
    });
    expect(okRes.ok).toBe(true);
    expect(delivered).toHaveLength(1);
    const sent = delivered[0]!.values.connections as Array<Record<string, unknown>>;
    expect(sent).toHaveLength(2);
    expect(sent[0]).toEqual({ name: 'local', url: 'http://127.0.0.1:9222', auth: secretVal, timeout: 45 });
    expect(sent[1]).toEqual({ name: 'remote', url: 'http://127.0.0.1:9223', host: 'worker-a', timeout: 30 });
    expect('auth' in sent[1]!).toBe(false);

    // Secret value is added to redactor and absent from disk and view
    expect(redactor.redact(`leak ${secretVal}`)).not.toContain(secretVal);
    const fileBefore = fs.readFileSync(store.path, 'utf8');
    expect(fileBefore).not.toContain(secretVal);
    const view1 = store.view('browser-bridge')!;
    expect(JSON.stringify(view1)).not.toContain(secretVal);
    expect(view1.hosts).toEqual(['worker-a', 'worker-b']);
    expect(view1.items[0]!.listItems?.[1]!.secrets.auth).toEqual({
      secretState: 'missing_env',
      envVar: 'MISSING_AUTH',
    });

    // 2. Reject duplicate key, missing required, unknown host, plaintext secret, bad type -> file untouched
    const badRes = await store.update('browser-bridge', {
      revision: 1,
      set: {
        connections: [
          { name: 'dup', url: 'http://127.0.0.1:9222', host: 'ghost-host', auth: 'plaintext-secret', timeout: 1 },
          { name: 'dup' },
        ],
      },
    });
    expect(badRes.ok).toBe(false);
    if (!badRes.ok && badRes.code === 'validation_failed') {
      const errKeys = badRes.errors.map((e) => e.key);
      expect(errKeys).toContain('connections[0].host');
      expect(errKeys).toContain('connections[0].auth');
      expect(errKeys).toContain('connections[0].timeout');
      expect(errKeys).toContain('connections[1].name');
      expect(errKeys).toContain('connections[1].url');
      expect(badRes.message).not.toContain('plaintext-secret');
    }
    expect(fs.readFileSync(store.path, 'utf8')).toBe(fileBefore);

    // 3. Reject > 50 items
    const tooMany = Array.from({ length: 51 }, (_, i) => ({
      name: `c-${i}`,
      url: `http://127.0.0.1:${9000 + i}`,
    }));
    const capRes = await store.update('browser-bridge', { revision: 1, set: { connections: tooMany } });
    expect(capRes.ok).toBe(false);
    expect(fs.readFileSync(store.path, 'utf8')).toBe(fileBefore);

    // 4. Host removed from config.yaml -> value preserved, flagged in view
    configuredHosts = ['worker-b'];
    const viewAfterHostRemoved = store.view('browser-bridge')!;
    expect(viewAfterHostRemoved.hosts).toEqual(['worker-b']);
    const remoteRow = viewAfterHostRemoved.items[0]!.listItems?.[1];
    expect(remoteRow).toBeDefined();
    if (!remoteRow) throw new Error('expected remote row');
    expect(remoteRow.values.host).toBe('worker-a');
    expect(remoteRow.issues?.some((i) => i.field === 'host' && i.kind === 'missing_host')).toBe(true);
    expect(fs.readFileSync(store.path, 'utf8')).toBe(fileBefore);

    // 5. Manifest upgrade renames `url` -> `endpoint` (required) -> view still opens, old file intact
    const upgraded = parseGatewayPluginManifest({
      id: 'browser-bridge',
      name: 'Browser Bridge',
      version: '2.0.0',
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
              { key: 'endpoint', title: 'Endpoint', type: 'string', required: true },
              { key: 'host', title: 'Host', type: 'host' },
            ],
          },
        ],
      },
    });
    if (!upgraded.ok) throw new Error(upgraded.error);
    store.registerManifest('browser-bridge', upgraded.manifest);
    const upgradedView = store.view('browser-bridge')!;
    expect(upgradedView.items[0]!.invalidStored).toBe(true);
    expect(upgradedView.items[0]!.listItems?.[0]!.issues?.some((i) => i.kind === 'unknown_field' && i.field === 'url')).toBe(true);
    expect(upgradedView.items[0]!.listItems?.[0]!.issues?.some((i) => i.kind === 'missing_required' && i.field === 'endpoint')).toBe(true);
    expect(fs.readFileSync(store.path, 'utf8')).toBe(fileBefore);
  });

  it('propagates collapsed group hints from contributes.settingGroups into view()', () => {
    const baseDir = makeTempDir('cfg-collapsed-');
    const store = new PluginSettingsStore({ baseDir, getEnv: () => ({}), getHosts: () => [] });
    const parsed = parseGatewayPluginManifest({
      id: 'collapse-demo',
      name: 'Collapse Demo',
      version: '1.0.0',
      apiVersion: 1,
      entry: { runtime: 'exec', path: 'bin/demo' },
      contributes: {
        settingGroups: [{ name: 'Watches', collapsed: true }],
        settings: [
          { key: 'main.agent', title: 'Main Agent', group: 'Common', type: 'string', default: 'gwt' },
          { key: 'watch.errors', title: 'Watch Errors', group: 'Watches', type: 'boolean', default: true },
        ],
      },
    });
    if (!parsed.ok) throw new Error(parsed.error);
    store.registerManifest('collapse-demo', parsed.manifest);
    const view = store.view('collapse-demo')!;
    expect(view.groups.map((g) => ({ name: g.name, collapsed: g.collapsed }))).toEqual([
      { name: 'Common', collapsed: undefined },
      { name: 'Watches', collapsed: true },
    ]);
  });
});
