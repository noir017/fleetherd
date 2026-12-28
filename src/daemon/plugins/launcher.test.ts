import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { SecretTable } from '../../config/redact.js';
import { createPluginCapabilityRegistry, defineCapabilityMethod } from './capabilities.js';
import {
  PLUGIN_ENV_ALLOWLIST_POSIX,
  PLUGIN_ENV_ALLOWLIST_WINDOWS,
  PluginLaunchError,
  buildPluginEnv,
  launchGatewayPlugin,
} from './launcher.js';
import type { ValidatedGatewayPlugin } from './manifest.js';
import { PROTOCOL_ERROR_CODES, PROTOCOL_METHODS } from './protocol.js';
import { PluginRpcError } from './rpc.js';

const tmpDirs: string[] = [];

function makeTempDir(prefix = 'fleetherd-plugin-launcher-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface FakePluginSpec {
  id?: string;
  runtime?: 'node' | 'exec';
  entryFile?: string;
  args?: string[];
  code: string;
  mode?: number;
  requiredCaps?: string[];
  optionalCaps?: string[];
}

function createFakePlugin(spec: FakePluginSpec): ValidatedGatewayPlugin {
  const dir = makeTempDir();
  const entryFile = spec.entryFile ?? 'index.mjs';
  const entryPath = path.join(dir, entryFile);
  fs.writeFileSync(entryPath, spec.code, { mode: spec.mode ?? 0o755 });
  const id = spec.id ?? 'fake-plugin';
  return {
    id,
    dir,
    entryPath,
    manifest: {
      id,
      name: 'Fake Plugin',
      version: '0.1.0',
      apiVersion: 1,
      entry: {
        runtime: spec.runtime ?? 'node',
        path: entryFile,
        ...(spec.args ? { args: spec.args } : {}),
      },
      ...(spec.requiredCaps || spec.optionalCaps
        ? {
            capabilities: {
              ...(spec.requiredCaps ? { required: spec.requiredCaps } : {}),
              ...(spec.optionalCaps ? { optional: spec.optionalCaps } : {}),
            },
          }
        : {}),
    },
  };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntilDead(pid: number, maxMs = 2000): Promise<boolean> {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return !isPidAlive(pid);
}

/** Minimal well-behaved NDJSON JSON-RPC plugin body with customizable behavior via flags. */
const BASE_PLUGIN_CODE = `
import readline from 'node:readline';

const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let shuttingDown = false;
let initParams = null;

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'protocol.initialize') {
    initParams = msg.params;
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        apiVersion: 1,
        pluginId: msg.params.pluginId,
        pluginVersion: '0.1.0',
        capabilities: {
          required: [],
          optional: msg.params.capabilities.available,
        },
      },
    });
    return;
  }
  if (msg.method === 'protocol.initialized') {
    return;
  }
  if (msg.method === 'protocol.ping') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: msg.params?.payload !== undefined ? { ok: true, echo: msg.params.payload } : { ok: true },
    });
    return;
  }
  if (msg.method === 'test.inspect') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        envKeys: Object.keys(process.env).sort(),
        argv: process.argv.slice(2),
        execArgv: process.execArgv,
        available: initParams?.capabilities?.available ?? [],
      },
    });
    return;
  }
  if (msg.method === 'test.pingGateway') {
    send({ jsonrpc: '2.0', id: 'p-1', method: 'protocol.ping', params: { payload: 'from-plugin' } });
    return;
  }
  if (msg.id === 'p-1' && msg.result) {
    send({ jsonrpc: '2.0', id: 'relay-unused', method: 'test.noop' });
    return;
  }
  if (msg.method === 'protocol.shutdown') {
    shuttingDown = true;
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'protocol.exit') {
    process.exit(0);
  }
});

rl.on('close', () => {
  process.exit(shuttingDown ? 0 : 1);
});
`;

describe('buildPluginEnv', () => {
  it('includes only POSIX allowlisted variables and LC_* while stripping secrets, proxies, and NODE_OPTIONS', () => {
    const source: NodeJS.ProcessEnv = {
      PATH: '/usr/bin:/bin',
      HOME: '/home/tester',
      USER: 'tester',
      LOGNAME: 'tester',
      SHELL: '/bin/sh',
      LANG: 'en_US.UTF-8',
      LANGUAGE: 'en_US',
      LC_ALL: 'C.UTF-8',
      LC_TIME: 'en_US.UTF-8',
      TZ: 'UTC',
      TMPDIR: '/tmp',
      FLEETHERD_TURN_TOKEN: 'secret-turn-token',
      TALKCODE_TURN_TOKEN: 'legacy-token',
      HTTP_PROXY: 'http://user:pass@proxy:8080',
      HTTPS_PROXY: 'https://user:pass@proxy:8080',
      ALL_PROXY: 'socks5://user:pass@proxy:1080',
      NO_PROXY: 'localhost',
      NODE_OPTIONS: '--inspect',
      MY_DOTENV_SECRET: 'top-secret',
      CUSTOM_VAR: 'nope',
    };

    const env = buildPluginEnv(source, 'linux', new Set(['MY_DOTENV_SECRET', 'TZ']));
    expect(Object.keys(env).sort()).toEqual([
      'HOME',
      'LANG',
      'LANGUAGE',
      'LC_ALL',
      'LC_TIME',
      'LOGNAME',
      'PATH',
      'SHELL',
      'TMPDIR',
      'USER',
    ]);
    expect(env.TZ).toBeUndefined();
    expect(env.FLEETHERD_TURN_TOKEN).toBeUndefined();
    expect(env.TALKCODE_TURN_TOKEN).toBeUndefined();
    expect(env.HTTP_PROXY).toBeUndefined();
    expect(env.NODE_OPTIONS).toBeUndefined();
    expect(PLUGIN_ENV_ALLOWLIST_POSIX).toContain('PATH');
  });

  it('supports Windows allowlist case-insensitively', () => {
    const source: NodeJS.ProcessEnv = {
      Path: 'C:\\Windows\\System32',
      SYSTEMROOT: 'C:\\Windows',
      ComSpec: 'C:\\Windows\\System32\\cmd.exe',
      PATHEXT: '.COM;.EXE',
      TEMP: 'C:\\Temp',
      TMP: 'C:\\Temp',
      USERPROFILE: 'C:\\Users\\demo',
      APPDATA: 'C:\\Users\\demo\\AppData\\Roaming',
      LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local',
      FLEETHERD_TOKEN: 'secret',
      HTTP_PROXY: 'http://u:p@host:80',
    };
    const env = buildPluginEnv(source, 'win32', new Set(['temp']));
    expect(Object.keys(env).sort()).toEqual([
      'APPDATA',
      'ComSpec',
      'LOCALAPPDATA',
      'PATHEXT',
      'Path',
      'SYSTEMROOT',
      'TMP',
      'USERPROFILE',
    ]);
    expect(PLUGIN_ENV_ALLOWLIST_WINDOWS).toContain('SystemRoot');
  });
});

describe('launchGatewayPlugin', () => {
  it('starts a normal plugin, handshakes, exchanges bidirectional ping, and stops cleanly with code 0', async () => {
    const plugin = createFakePlugin({
      code: `
import readline from 'node:readline';
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let shuttingDown = false;
let pendingPingReply = null;
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'protocol.initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        apiVersion: 1,
        pluginId: msg.params.pluginId,
        pluginVersion: '0.1.0',
        capabilities: { required: [], optional: [] },
      },
    });
  } else if (msg.method === 'protocol.ping') {
    send({ jsonrpc: '2.0', id: msg.id, result: { ok: true, echo: msg.params?.payload } });
  } else if (msg.method === 'test.callPing') {
    pendingPingReply = msg.id;
    send({ jsonrpc: '2.0', id: 'gw-ping', method: 'protocol.ping', params: { payload: 'hello-gw' } });
  } else if (msg.id === 'gw-ping' && pendingPingReply !== null) {
    send({ jsonrpc: '2.0', id: pendingPingReply, result: msg.result });
    pendingPingReply = null;
  } else if (msg.method === 'protocol.shutdown') {
    shuttingDown = true;
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  } else if (msg.method === 'protocol.exit') {
    process.exit(0);
  }
});
rl.on('close', () => process.exit(shuttingDown ? 0 : 1));
`,
    });

    const cleanup1 = vi.fn(() => {
      throw new Error('cleanup boom');
    });
    const cleanup2 = vi.fn();
    const logs: string[] = [];

    const running = launchGatewayPlugin(plugin, {
      gatewayVersion: '4.1.1',
      onLog: (m) => logs.push(m),
    });
    running.onClosed(cleanup1);
    running.onClosed(cleanup2);

    const handshake = await running.ready;
    expect(handshake.pluginId).toBe('fake-plugin');
    expect(running.pid).toBeGreaterThan(0);

    // Gateway -> Plugin ping
    const pong1 = await running.session!.request<{ ok: boolean; echo: string }>(
      PROTOCOL_METHODS.ping,
      { payload: 'hello-plugin' }
    );
    expect(pong1).toEqual({ ok: true, echo: 'hello-plugin' });

    // Plugin -> Gateway ping
    const pong2 = await running.session!.request<{ ok: boolean; echo: string }>('test.callPing');
    expect(pong2).toEqual({ ok: true, echo: 'hello-gw' });

    // Idempotent stop
    const [exit1, exit2] = await Promise.all([running.stop('done'), running.stop('again')]);
    expect(exit1).toBe(exit2);
    expect(exit1.kind).toBe('stopped');
    expect(exit1.exitCode).toBe(0);
    expect(exit1.signal).toBeNull();
    expect(exit1.stoppedByGateway).toBe(true);
    expect(exit1.handshaked).toBe(true);

    // Cleanups each ran once despite first throwing; late registration runs immediately.
    expect(cleanup1).toHaveBeenCalledTimes(1);
    expect(cleanup2).toHaveBeenCalledTimes(1);
    const lateCleanup = vi.fn();
    running.onClosed(lateCleanup);
    expect(lateCleanup).toHaveBeenCalledTimes(1);
  });

  it('passes only allowlisted env vars, exact args without shell expansion, and no gateway execArgv', async () => {
    const plugin = createFakePlugin({
      args: ['--flag', 'hello world', '$HOME', '$(echo nope)'],
      code: BASE_PLUGIN_CODE,
    });

    const sourceEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: '/tmp/fake-home',
      LANG: 'en_US.UTF-8',
      LC_ALL: 'C.UTF-8',
      FLEETHERD_TURN_TOKEN: 'secret-token',
      TALKCODE_TURN_TOKEN: 'old-token',
      DOTENV_SECRET: 'secret-value',
      HTTP_PROXY: 'http://u:p@proxy:8080',
      HTTPS_PROXY: 'https://u:p@proxy:8080',
      NODE_OPTIONS: '--max-old-space-size=256',
    };

    const running = launchGatewayPlugin(plugin, {
      gatewayVersion: '4.1.1',
      env: sourceEnv,
      secretEnv: new Set(['DOTENV_SECRET']),
      onLog: () => {},
    });

    await running.ready;
    const inspected = await running.session!.request<{
      envKeys: string[];
      argv: string[];
      execArgv: string[];
    }>('test.inspect');

    // Note: Node itself may not inject extra keys beyond what we passed.
    expect(inspected.envKeys).toEqual(['HOME', 'LANG', 'LC_ALL', 'PATH']);
    expect(inspected.argv).toEqual(['--flag', 'hello world', '$HOME', '$(echo nope)']);
    expect(inspected.execArgv).toEqual([]);

    await running.stop('test');
  });

  it('escalates shutdown -> exit -> SIGTERM -> SIGKILL at PROTOCOL_TIMEOUTS_MS boundaries', async () => {
    // 1. Ignores protocol.shutdown, exits when protocol.exit arrives (~5s)
    const ignoresShutdown = createFakePlugin({
      id: 'ignore-shutdown',
      code: `
import readline from 'node:readline';
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'protocol.initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { apiVersion: 1, pluginId: msg.params.pluginId, pluginVersion: '0.1.0', capabilities: { required: [], optional: [] } } });
  } else if (msg.method === 'protocol.exit') {
    process.exit(0);
  }
});
`,
    });

    // 2. Replies to shutdown, ignores exit & stdin EOF, exits on SIGTERM (~2s)
    const ignoresExit = createFakePlugin({
      id: 'ignore-exit',
      code: `
import readline from 'node:readline';
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
setInterval(() => {}, 10_000);
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'protocol.initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { apiVersion: 1, pluginId: msg.params.pluginId, pluginVersion: '0.1.0', capabilities: { required: [], optional: [] } } });
  } else if (msg.method === 'protocol.shutdown') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  }
});
`,
    });

    // 3. Ignores shutdown, ignores exit, traps SIGTERM -> killed by SIGKILL (~9s total)
    const ignoresSigterm = createFakePlugin({
      id: 'ignore-sigterm',
      code: `
import readline from 'node:readline';
process.on('SIGTERM', () => {});
setInterval(() => {}, 10_000);
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'protocol.initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { apiVersion: 1, pluginId: msg.params.pluginId, pluginVersion: '0.1.0', capabilities: { required: [], optional: [] } } });
  }
});
`,
    });

    const r1 = launchGatewayPlugin(ignoresShutdown, { gatewayVersion: '4.1.1', onLog: () => {} });
    const r2 = launchGatewayPlugin(ignoresExit, { gatewayVersion: '4.1.1', onLog: () => {} });
    const r3 = launchGatewayPlugin(ignoresSigterm, { gatewayVersion: '4.1.1', onLog: () => {} });

    await Promise.all([r1.ready, r2.ready, r3.ready]);

    const t0 = Date.now();
    const p1 = r1.stop('t1').then((info) => ({ info, elapsed: Date.now() - t0 }));
    const p2 = r2.stop('t2').then((info) => ({ info, elapsed: Date.now() - t0 }));
    const p3 = r3.stop('t3').then((info) => ({ info, elapsed: Date.now() - t0 }));

    const [res1, res2, res3] = await Promise.all([p1, p2, p3]);

    // 1: shutdown timeout (5s) -> exit -> exits cleanly with code 0
    expect(res1.info.kind).toBe('stopped');
    expect(res1.info.exitCode).toBe(0);
    expect(res1.elapsed).toBeGreaterThanOrEqual(4700);
    expect(res1.elapsed).toBeLessThan(6500);

    // 2: shutdown immediate -> exitGrace (2s) -> SIGTERM
    expect(res2.info.kind).toBe('stopped');
    expect(res2.info.signal).toBe('SIGTERM');
    expect(res2.elapsed).toBeGreaterThanOrEqual(1800);
    expect(res2.elapsed).toBeLessThan(3500);

    // 3: shutdown (5s) + exitGrace (2s) + SIGTERM grace (2s) -> SIGKILL (<= ~9.5s)
    expect(res3.info.kind).toBe('stopped');
    expect(res3.info.signal).toBe('SIGKILL');
    expect(res3.elapsed).toBeGreaterThanOrEqual(8700);
    expect(res3.elapsed).toBeLessThan(10_500);
  }, 15_000);

  it('reaps child processes spawned by the plugin both on stop and on plugin crash', async () => {
    const code = `
import { spawn } from 'node:child_process';
import readline from 'node:readline';
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: ['ignore', 'pipe', 'pipe'] });
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'protocol.initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { apiVersion: 1, pluginId: msg.params.pluginId, pluginVersion: '0.1.0', capabilities: { required: [], optional: [] } } });
  } else if (msg.method === 'test.childPid') {
    send({ jsonrpc: '2.0', id: msg.id, result: { pid: child.pid } });
  } else if (msg.method === 'test.crash') {
    process.exit(42);
  } else if (msg.method === 'protocol.shutdown') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  } else if (msg.method === 'protocol.exit') {
    process.exit(0);
  }
});
`;

    // Case 1: clean stop reaps grandchild
    const p1 = createFakePlugin({ id: 'reap-stop', code });
    const r1 = launchGatewayPlugin(p1, { gatewayVersion: '4.1.1', onLog: () => {} });
    await r1.ready;
    const { pid: grandPid1 } = await r1.session!.request<{ pid: number }>('test.childPid');
    expect(isPidAlive(grandPid1)).toBe(true);
    await r1.stop('done');
    expect(await waitUntilDead(grandPid1)).toBe(true);

    // Case 2: plugin crash reaps grandchild and runs onClosed once
    const p2 = createFakePlugin({ id: 'reap-crash', code });
    const cleanup = vi.fn();
    const r2 = launchGatewayPlugin(p2, { gatewayVersion: '4.1.1', onLog: () => {} });
    r2.onClosed(cleanup);
    await r2.ready;
    const { pid: grandPid2 } = await r2.session!.request<{ pid: number }>('test.childPid');
    expect(isPidAlive(grandPid2)).toBe(true);
    r2.session!.notify('test.crash');
    const exitInfo = await r2.exited;
    expect(exitInfo.kind).toBe('exited');
    expect(exitInfo.exitCode).toBe(42);
    expect(exitInfo.stoppedByGateway).toBe(false);
    expect(exitInfo.handshaked).toBe(true);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(await waitUntilDead(grandPid2)).toBe(true);
  });

  it('distinguishes missing entry, non-executable exec entry, missing interpreter, immediate exit, handshake failure, and silent startup', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      // 1. Entry does not exist
      const missingDir = makeTempDir();
      const missingPlugin: ValidatedGatewayPlugin = {
        id: 'missing-entry',
        dir: missingDir,
        entryPath: path.join(missingDir, 'nope.mjs'),
        manifest: {
          id: 'missing-entry',
          name: 'Missing',
          version: '0.1.0',
          apiVersion: 1,
          entry: { runtime: 'node', path: 'nope.mjs' },
        },
      };
      const rMissing = launchGatewayPlugin(missingPlugin, { gatewayVersion: '4.1.1', onLog: () => {} });
      const eMissing = await rMissing.exited;
      expect(eMissing.kind).toBe('spawn_failed');
      expect(eMissing.reason).toContain('missing-entry');
      expect(eMissing.reason).toContain('entry file does not exist');
      await expect(rMissing.ready).rejects.toBeInstanceOf(PluginLaunchError);

      // 2. exec entry without X_OK
      const noExec = createFakePlugin({
        id: 'no-exec',
        runtime: 'exec',
        entryFile: 'run.sh',
        mode: 0o644,
        code: '#!/bin/sh\necho hi\n',
      });
      const rNoExec = launchGatewayPlugin(noExec, { gatewayVersion: '4.1.1', onLog: () => {} });
      const eNoExec = await rNoExec.exited;
      expect(eNoExec.kind).toBe('spawn_failed');
      expect(eNoExec.reason).toContain('入口没有执行权限');

      // 3. Missing shebang interpreter (entry file exists, spawn emits ENOENT)
      const badInterp = createFakePlugin({
        id: 'bad-interp',
        runtime: 'exec',
        entryFile: 'run.sh',
        mode: 0o755,
        code: '#!/nonexistent/interpreter/path-xyz\necho hi\n',
      });
      const rBadInterp = launchGatewayPlugin(badInterp, { gatewayVersion: '4.1.1', onLog: () => {} });
      const eBadInterp = await rBadInterp.exited;
      expect(eBadInterp.kind).toBe('spawn_failed');
      expect(eBadInterp.reason).toContain('bad-interp');
      expect(eBadInterp.reason).toContain('interpreter');
      expect(eBadInterp.reason).not.toContain('entry file does not exist');

      // 4. Exits immediately on startup with stderr
      const table = new SecretTable();
      table.add(['top-secret-api-key-999']);
      const immediateExit = createFakePlugin({
        id: 'exit-early',
        code: `
process.stderr.write('boot failed with top-secret-api-key-999\\n');
process.exit(7);
`,
      });
      const cleanupEarly = vi.fn();
      const rEarly = launchGatewayPlugin(immediateExit, {
        gatewayVersion: '4.1.1',
        redact: table.redact,
        onLog: () => {},
      });
      rEarly.onClosed(cleanupEarly);
      const eEarly = await rEarly.exited;
      expect(eEarly.kind).toBe('handshake_failed');
      expect(eEarly.exitCode).toBe(7);
      expect(eEarly.handshaked).toBe(false);
      expect(eEarly.reason).toContain('exit-early');
      expect(eEarly.reason).toContain('7');
      expect(eEarly.reason).toContain('boot failed with ***');
      expect(eEarly.reason).not.toContain('top-secret-api-key-999');
      expect(cleanupEarly).toHaveBeenCalledTimes(1);

      // 5. Handshake failure (identity mismatch)
      const badHandshake = createFakePlugin({
        id: 'bad-handshake',
        code: `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'protocol.initialize') {
    process.stderr.write('wrong id diagnostic\\n');
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { apiVersion: 1, pluginId: 'other-plugin', pluginVersion: '0.1.0', capabilities: { required: [], optional: [] } },
    }) + '\\n');
  }
});
`,
      });
      const cleanupBad = vi.fn();
      const rBad = launchGatewayPlugin(badHandshake, {
        gatewayVersion: '4.1.1',
        timeouts: { exitGrace: 200 },
        onLog: () => {},
      });
      rBad.onClosed(cleanupBad);
      const eBad = await rBad.exited;
      expect(eBad.kind).toBe('handshake_failed');
      expect(eBad.handshaked).toBe(false);
      expect(eBad.reason).toContain('bad-handshake');
      expect(eBad.reason).toContain('identity mismatch');
      expect(cleanupBad).toHaveBeenCalledTimes(1);

      // 6. Silent startup (never responds -> handshake timeout)
      const silent = createFakePlugin({
        id: 'silent-plugin',
        code: 'setInterval(() => {}, 10000);',
      });
      const rSilent = launchGatewayPlugin(silent, {
        gatewayVersion: '4.1.1',
        timeouts: { handshake: 250, exitGrace: 200 },
        onLog: () => {},
      });
      const eSilent = await rSilent.exited;
      expect(eSilent.kind).toBe('handshake_failed');
      expect(eSilent.reason).toContain('silent-plugin');
      expect(eSilent.reason).toContain('timed out');

      // 7. Stopping while handshake is still pending
      const slowStart = createFakePlugin({
        id: 'stop-during-handshake',
        code: 'setInterval(() => {}, 10000);',
      });
      const rStopEarly = launchGatewayPlugin(slowStart, {
        gatewayVersion: '4.1.1',
        timeouts: { exitGrace: 200 },
        onLog: () => {},
      });
      const eStopEarly = await rStopEarly.stop('cancelled-early');
      expect(eStopEarly.kind).toBe('stopped');
      expect(eStopEarly.stoppedByGateway).toBe(true);
      expect(eStopEarly.handshaked).toBe(false);

      await new Promise((r) => setTimeout(r, 50));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('routes redacted stderr to logs, hides config secrets from logs, and treats stdout noise as bad frame', async () => {
    const table = new SecretTable();
    const secret = 'my-super-secret-value-xyz';
    table.add([secret]);

    const plugin = createFakePlugin({
      id: 'noisy-plugin',
      code: `
import readline from 'node:readline';
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'protocol.initialize') {
    process.stderr.write('hello stderr secret=' + '${secret}' + '\\n');
    send({ jsonrpc: '2.0', id: msg.id, result: { apiVersion: 1, pluginId: msg.params.pluginId, pluginVersion: '0.1.0', capabilities: { required: [], optional: [] } } });
  } else if (msg.method === 'test.corruptStdout') {
    process.stdout.write('not valid json noise\\n');
  }
});
`,
    });

    const logs: string[] = [];
    const running = launchGatewayPlugin(plugin, {
      gatewayVersion: '4.1.1',
      config: { apiKey: secret },
      redact: table.redact,
      timeouts: { exitGrace: 200 },
      onLog: (m) => logs.push(m),
    });

    await running.ready;
    running.session!.notify('test.corruptStdout');
    const exitInfo = await running.exited;

    expect(exitInfo.kind).toBe('connection_closed');
    expect(exitInfo.handshaked).toBe(true);
    expect(exitInfo.stoppedByGateway).toBe(false);
    expect(exitInfo.reason).toContain('parse_error');

    expect(logs.some((l) => l.includes('[plugin:noisy-plugin] hello stderr secret=***'))).toBe(true);
    for (const line of logs) {
      expect(line).not.toContain(secret);
    }
  });

  it('exposes only manifest-declared capabilities in available and rejects undeclared method calls', async () => {
    const registry = createPluginCapabilityRegistry();
    registry.register({
      name: 'storage.kv',
      methods: {
        'storage.get': defineCapabilityMethod({
          paramsSchema: z.object({ key: z.string().min(1) }).strict(),
          handler: ({ key }) => ({ value: `val:${key}` }),
        }),
      },
    });
    registry.register({
      name: 'events.topics',
      methods: {
        'events.subscribe': defineCapabilityMethod({
          paramsSchema: z.object({ topic: z.string() }).strict(),
          handler: () => ({ ok: true }),
        }),
      },
    });

    const plugin = createFakePlugin({
      id: 'cap-check',
      requiredCaps: ['storage.kv'],
      code: `
import readline from 'node:readline';
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
const rl = readline.createInterface({ input: process.stdin });
const waiters = new Map();
let nextId = 100;
let available = [];

function callGateway(method, params) {
  const id = nextId++;
  send({ jsonrpc: '2.0', id, method, params });
  return new Promise((resolve) => waiters.set(id, resolve));
}

rl.on('line', async (line) => {
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method && waiters.has(msg.id)) {
    const resolve = waiters.get(msg.id);
    waiters.delete(msg.id);
    resolve(msg);
    return;
  }
  if (msg.method === 'protocol.initialize') {
    available = msg.params.capabilities.available;
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { apiVersion: 1, pluginId: msg.params.pluginId, pluginVersion: '0.1.0', capabilities: { required: ['storage.kv'], optional: [] } },
    });
  } else if (msg.method === 'test.run') {
    const okRes = await callGateway('storage.get', { key: 'a' });
    const badParamsRes = await callGateway('storage.get', { key: 12345 });
    const undeclaredRes = await callGateway('events.subscribe', { topic: 'x' });
    send({ jsonrpc: '2.0', id: msg.id, result: { available, okRes, badParamsRes, undeclaredRes } });
  } else if (msg.method === 'protocol.shutdown') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  } else if (msg.method === 'protocol.exit') {
    process.exit(0);
  }
});
`,
    });

    const running = launchGatewayPlugin(plugin, {
      gatewayVersion: '4.1.1',
      registry,
      onLog: () => {},
    });

    await running.ready;
    const outcome = await running.session!.request<{
      available: string[];
      okRes: { result?: unknown };
      badParamsRes: { error?: { code: number; message: string } };
      undeclaredRes: { error?: { code: number; message: string } };
    }>('test.run');

    expect(outcome.available).toEqual(['storage.kv']);
    expect(outcome.okRes.result).toEqual({ value: 'val:a' });
    expect(outcome.badParamsRes.error?.code).toBe(PROTOCOL_ERROR_CODES.INVALID_PARAMS);
    expect(outcome.badParamsRes.error?.message).toContain('key');
    expect(outcome.badParamsRes.error?.message).not.toContain('12345');
    expect(outcome.undeclaredRes.error?.code).toBe(PROTOCOL_ERROR_CODES.METHOD_NOT_FOUND);

    await running.stop('done');
  });

  it('settles exited quickly on exit even if a detached grandchild holds stdio pipes open', async () => {
    const plugin = createFakePlugin({
      id: 'pipe-holder',
      code: `
import { spawn } from 'node:child_process';
import readline from 'node:readline';
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'protocol.initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { apiVersion: 1, pluginId: msg.params.pluginId, pluginVersion: '0.1.0', capabilities: { required: [], optional: [] } } });
  } else if (msg.method === 'test.spawnDetachedAndExit') {
    // Detached grandchild with setsid holds stdout/stderr open for 1.5s, then exits on its own.
    const grand = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 1500)'], {
      detached: true,
      stdio: ['ignore', process.stdout, process.stderr],
    });
    grand.unref();
    process.exit(0);
  }
});
`,
    });

    const running = launchGatewayPlugin(plugin, {
      gatewayVersion: '4.1.1',
      timeouts: { exitDrain: 200 },
      onLog: () => {},
    });
    await running.ready;

    const t0 = Date.now();
    running.session!.notify('test.spawnDetachedAndExit');
    const exitInfo = await running.exited;
    const elapsed = Date.now() - t0;

    expect(exitInfo.kind).toBe('exited');
    expect(exitInfo.exitCode).toBe(0);
    // Settled by exit + exitDrain (200ms), NOT waiting 1500ms for grandchild pipe close.
    expect(elapsed).toBeLessThan(900);
  });

  it('verifies PluginRpcError is not broken when formal gateway does not import launcher', () => {
    expect(new PluginRpcError(PROTOCOL_ERROR_CODES.INVALID_PARAMS, 'x').code).toBe(-32602);
  });
});
