import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SecretTable, secrets } from '../../config/redact.js';
import type { Config } from '../../config/schema.js';
import { useTempDirs } from '../../test-utils/temp-dir.test-helpers.js';
import { MAX_LOG_LINE_BYTES } from './frames.js';
import { GATEWAY_PLUGIN_MANIFEST_FILENAME } from './manifest.js';
import {
  PLUGIN_LOG_FILE_MAX_BYTES,
  PLUGIN_LOG_GATEWAY_RATE_LIMIT,
  PLUGIN_LOG_MAX_FILES,
  PLUGIN_LOG_MAX_LINES,
  PLUGIN_LOG_MAX_MEMORY_BYTES,
  PluginLogStore,
  redactPluginLog,
} from './plugin-logs.js';
import { GatewayPluginSupervisor, type GatewayPluginSupervisorConfig } from './supervisor.js';

const makeTempDir = useTempDirs();
const activeSupervisors: GatewayPluginSupervisor[] = [];

function trackSupervisor(sup: GatewayPluginSupervisor): GatewayPluginSupervisor {
  activeSupervisors.push(sup);
  return sup;
}

afterEach(async () => {
  while (activeSupervisors.length > 0) {
    const sup = activeSupervisors.pop()!;
    await sup.stop();
  }
});

function makeFakeClock(initialMs = 1_700_000_000_000) {
  let nowMs = initialMs;
  const timers = new Map<number, { fn: () => void; at: number }>();
  let nextId = 1;
  return {
    now: () => nowMs,
    setTimeout(fn: () => void, ms: number) {
      const id = nextId++;
      timers.set(id, { fn, at: nowMs + ms });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout(timer: ReturnType<typeof setTimeout>) {
      timers.delete(timer as unknown as number);
    },
    advance(ms: number) {
      nowMs += ms;
      for (const [id, entry] of [...timers]) {
        if (entry.at <= nowMs) {
          timers.delete(id);
          entry.fn();
        }
      }
    },
  };
}

describe('redactPluginLog', () => {
  it('masks Bearer tokens, passwords, tokens, api_key, JSON fields, and URL credentials without changing global redact', () => {
    const table = new SecretTable();
    table.add(['env-secret-value-999']);

    const samples = [
      'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secretpayload',
      'authorization: bearer tok_lower_123',
      'Proxy-Authorization: Basic dXNlcjpwYXNz',
      'Bearer standalone-secret-token-456',
      'password=super_secret_pw',
      'PASSWORD="my quoted pass"',
      "password='single quoted pass'",
      'token: tok_colon_789',
      'api_key=ak_live_abcdef',
      '{"token":"json_tok_111","api_key": "json_key_222", "password": "json_pw_333"}',
      'https://alice:hunter2pass@example.com/hook?access_token=url_tok_444',
      'raw env-secret-value-999 leaked',
    ];

    for (const s of samples) {
      const out = redactPluginLog(s, table.redact);
      expect(out).not.toContain('secretpayload');
      expect(out).not.toContain('tok_lower_123');
      expect(out).not.toContain('dXNlcjpwYXNz');
      expect(out).not.toContain('standalone-secret-token-456');
      expect(out).not.toContain('super_secret_pw');
      expect(out).not.toContain('my quoted pass');
      expect(out).not.toContain('single quoted pass');
      expect(out).not.toContain('tok_colon_789');
      expect(out).not.toContain('ak_live_abcdef');
      expect(out).not.toContain('json_tok_111');
      expect(out).not.toContain('json_key_222');
      expect(out).not.toContain('json_pw_333');
      expect(out).not.toContain('hunter2pass');
      expect(out).not.toContain('url_tok_444');
      expect(out).not.toContain('env-secret-value-999');
    }

    // Global secrets.redact PATTERNS remain unchanged.
    expect(secrets.redact('Authorization: Bearer should-stay-untouched')).toContain(
      'should-stay-untouched'
    );
  });

  it('redacts secrets before truncating at MAX_LOG_LINE_BYTES so boundary-straddling secrets never leak', () => {
    const baseDir = makeTempDir('plog-boundary-');
    const gatewayLogs: string[] = [];
    const table = new SecretTable();
    table.add(['BOUNDARY_SECRET_TOKEN_XYZ']);

    const store = new PluginLogStore({
      baseDir,
      redact: table.redact,
      onGatewayLog: (m) => gatewayLogs.push(m),
    });

    const pad = 'a'.repeat(MAX_LOG_LINE_BYTES - 10);
    const line1 = `${pad} https://user:myBoundaryPass@example.com/api`;
    const line2 = `${pad} BOUNDARY_SECRET_TOKEN_XYZ trailing`;
    const line3 = `${pad} Authorization: Bearer superSecretBoundaryToken`;

    const e1 = store.append('p1', line1)!;
    const e2 = store.append('p1', line2)!;
    const e3 = store.append('p1', line3)!;

    expect(e1.truncated).toBe(true);
    expect(e2.truncated).toBe(true);
    expect(e3.truncated).toBe(true);

    const allText = [
      ...store.recent('p1').map((e) => e.line),
      ...gatewayLogs,
      fs.readFileSync(path.join(baseDir, 'plugin-data', 'p1', 'log', 'plugin.log'), 'utf8'),
    ].join('\n');

    expect(allText).not.toContain('myBoundaryPass');
    expect(allText).not.toContain('BOUNDARY_SECRET_TOKEN_XYZ');
    expect(allText).not.toContain('superSecretBoundaryToken');
  });
});

describe('PluginLogStore', () => {
  it('separates logs per plugin, enforces 1000-line and 1 MiB memory caps, and survives restarts with 3-file rotation', () => {
    expect(PLUGIN_LOG_MAX_LINES).toBe(1000);
    expect(PLUGIN_LOG_MAX_MEMORY_BYTES).toBe(1 << 20);
    expect(PLUGIN_LOG_FILE_MAX_BYTES).toBe(1 << 20);
    expect(PLUGIN_LOG_MAX_FILES).toBe(3);
    expect(PLUGIN_LOG_GATEWAY_RATE_LIMIT).toBe(200);

    const baseDir = makeTempDir('plog-persist-');
    const clock = makeFakeClock();
    const store = new PluginLogStore({
      baseDir,
      clock,
      onGatewayLog: () => {},
      maxFileBytes: 4096, // small rotation size to verify 3-file cap quickly
      maxFiles: 3,
    });

    for (let i = 0; i < 1200; i++) {
      store.append('alpha', `alpha-line-${i}`);
    }
    store.append('beta', 'beta-only-line');

    const recentAlpha = store.recent('alpha');
    expect(recentAlpha.length).toBe(1000);
    expect(recentAlpha[0]!.line).toBe('alpha-line-200');
    expect(recentAlpha[recentAlpha.length - 1]!.line).toBe('alpha-line-1199');
    expect(store.recent('alpha', 3).map((e) => e.line)).toEqual([
      'alpha-line-1197',
      'alpha-line-1198',
      'alpha-line-1199',
    ]);
    expect(store.recent('beta').map((e) => e.line)).toEqual(['beta-only-line']);

    // Check 3-file disk cap on alpha.
    const alphaLogDir = path.join(baseDir, 'plugin-data', 'alpha', 'log');
    const files = fs.readdirSync(alphaLogDir).sort();
    expect(files).toEqual(['plugin.log', 'plugin.log.1', 'plugin.log.2']);
    const totalDiskBytes = files.reduce(
      (sum, f) => sum + fs.statSync(path.join(alphaLogDir, f)).size,
      0
    );
    expect(totalDiskBytes).toBeLessThanOrEqual(4096 * 3 + 512);

    // Gateway restart: new PluginLogStore loads persisted logs from disk.
    const restarted = new PluginLogStore({
      baseDir,
      clock,
      onGatewayLog: () => {},
      maxFileBytes: 4096,
      maxFiles: 3,
    });
    const afterRestart = restarted.recent('alpha', 5);
    expect(afterRestart.length).toBe(5);
    expect(afterRestart[afterRestart.length - 1]!.line).toBe('alpha-line-1199');
    expect(restarted.recent('beta').map((e) => e.line)).toEqual(['beta-only-line']);

    // Memory byte cap (1 MiB): 100 lines of 15 KiB = 1.5 MiB -> capped under 1 MiB.
    const bigStore = new PluginLogStore({
      baseDir: makeTempDir('plog-memcap-'),
      persist: false,
      onGatewayLog: () => {},
    });
    const payload = 'x'.repeat(15 * 1024);
    for (let i = 0; i < 100; i++) {
      bigStore.append('big', `${i}:${payload}`);
    }
    const bigRecent = bigStore.recent('big');
    const totalMemBytes = bigRecent.reduce((s, e) => s + Buffer.byteLength(e.line, 'utf8'), 0);
    expect(totalMemBytes).toBeLessThanOrEqual(PLUGIN_LOG_MAX_MEMORY_BYTES);
    expect(bigRecent.length).toBeLessThan(100);
  });

  it('rate-limits gateway log to 200 lines/min per plugin and survives a 1,000,000-line burst', () => {
    const baseDir = makeTempDir('plog-flood-');
    const clock = makeFakeClock();
    const gatewayLogs: string[] = [];
    const store = new PluginLogStore({
      baseDir,
      clock,
      onGatewayLog: (m) => gatewayLogs.push(m),
    });

    // 1,000,000 lines in one second from noisy plugin.
    for (let i = 0; i < 1_000_000; i++) {
      store.append('noisy', `spam-${i}`);
    }
    // Calm plugin is completely unaffected.
    store.append('calm', 'calm-still-works');

    const noisyGw = gatewayLogs.filter((l) => l.startsWith('[plugin:noisy]'));
    const calmGw = gatewayLogs.filter((l) => l.startsWith('[plugin:calm]'));
    expect(noisyGw.length).toBe(200);
    expect(calmGw).toEqual(['[plugin:calm] calm-still-works']);

    // Ring buffer stays strictly capped at 1000 lines.
    const recentNoisy = store.recent('noisy');
    expect(recentNoisy.length).toBe(1000);
    expect(recentNoisy[recentNoisy.length - 1]!.line).toBe('spam-999999');

    // Advancing 1 minute flushes the suppressed summary.
    clock.advance(60_000);
    const summaryLine = gatewayLogs.find((l) => l.includes('[plugin:noisy] 省略 '));
    expect(summaryLine).toBe('[plugin:noisy] 省略 999800 行');

    // Next minute allows logging again.
    store.append('noisy', 'after-window');
    expect(gatewayLogs).toContain('[plugin:noisy] after-window');

    // Disk size stays bounded (<= ~3 MiB).
    const logDir = path.join(baseDir, 'plugin-data', 'noisy', 'log');
    const totalDisk = fs
      .readdirSync(logDir)
      .reduce((sum, f) => sum + fs.statSync(path.join(logDir, f)).size, 0);
    expect(totalDisk).toBeLessThanOrEqual(PLUGIN_LOG_FILE_MAX_BYTES * PLUGIN_LOG_MAX_FILES + 4096);
  });

  it('wires supervisor stderr into PluginLogStore with redaction and recentLogs()', async () => {
    const root = makeTempDir('plog-sup-');
    const configRoot = path.join(root, 'cfg');
    const pluginDir = path.join(root, 'noisy-p');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(
      path.join(pluginDir, GATEWAY_PLUGIN_MANIFEST_FILENAME),
      JSON.stringify({
        id: 'log-demo',
        name: 'Log Demo',
        version: '0.1.0',
        apiVersion: 1,
        entry: { runtime: 'node', path: 'index.mjs' },
      })
    );
    fs.writeFileSync(
      path.join(pluginDir, 'index.mjs'),
      `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'protocol.initialize') {
    process.stderr.write('boot Authorization: Bearer fake-bearer-987 password=fake_pw_123\\n');
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { apiVersion: 1, pluginId: msg.params.pluginId, pluginVersion: '0.1.0', capabilities: { required: [], optional: [] } }
    }) + '\\n');
  } else if (msg.method === 'protocol.shutdown') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
  } else if (msg.method === 'protocol.exit') {
    process.exit(0);
  }
});
`
    );

    const gatewayLogs: string[] = [];
    const sup = trackSupervisor(
      new GatewayPluginSupervisor({
        gatewayVersion: '4.5.0',
        homeDir: path.join(root, 'home'),
        configDir: configRoot,
        onLog: (m) => gatewayLogs.push(m),
      })
    );
    const cfg: GatewayPluginSupervisorConfig = {
      agents: [],
      platforms: {},
      plugins: [{ path: pluginDir, enabled: true }] as NonNullable<Config['plugins']>,
    };
    sup.configure(cfg);

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && sup.recentLogs('log-demo').length === 0) {
      await new Promise((r) => setTimeout(r, 20));
    }
    await sup.stop();

    const entries = sup.recentLogs('log-demo');
    expect(entries.length).toBeGreaterThanOrEqual(1);
    expect(entries[0]!.line).toContain('Authorization: Bearer ***');
    expect(entries[0]!.line).toContain('password=***');
    expect(entries[0]!.line).not.toContain('fake-bearer-987');
    expect(entries[0]!.line).not.toContain('fake_pw_123');
    expect(gatewayLogs.join('\n')).not.toContain('fake-bearer-987');
    expect(gatewayLogs.join('\n')).not.toContain('fake_pw_123');
  });
});
