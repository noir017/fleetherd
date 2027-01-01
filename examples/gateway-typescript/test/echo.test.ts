import assert from 'node:assert/strict';
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  API_VERSION,
  ERROR_CODES,
  METHODS,
  SESSIONS_ACTIONS_CAPABILITY,
} from 'fleetherd-gateway-plugin-sdk';

function findPackageRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  while (true) {
    if (fs.existsSync(path.join(dir, 'package.json'))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      throw new Error('Could not locate examples/gateway-typescript package.json');
    }
    dir = parent;
  }
}

interface PluginProcess {
  readonly proc: ChildProcessByStdio<Writable, Readable, Readable>;
  readonly sendLine: (obj: unknown) => void;
  readonly readNextFrame: () => Promise<Record<string, unknown>>;
  readonly waitForExit: () => Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  readonly getStderr: () => string;
  readonly cleanup: () => Promise<void>;
}

function spawnExamplePlugin(): PluginProcess {
  const pkgRoot = findPackageRoot();
  const entry = path.join(pkgRoot, 'dist', 'index.js');
  assert.ok(fs.existsSync(entry), `compiled entry must exist at ${entry}`);

  const proc = spawn(process.execPath, [entry], {
    cwd: pkgRoot,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const frames: Record<string, unknown>[] = [];
  const waiters: Array<(frame: Record<string, unknown>) => void> = [];
  const stderrChunks: Buffer[] = [];
  let stdoutBuf = '';

  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk: string) => {
    stdoutBuf += chunk;
    while (true) {
      const idx = stdoutBuf.indexOf('\n');
      if (idx === -1) {
        break;
      }
      const line = stdoutBuf.slice(0, idx);
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (line.length === 0) {
        continue;
      }
      const parsed = JSON.parse(line) as Record<string, unknown>;
      const waiter = waiters.shift();
      if (waiter !== undefined) {
        waiter(parsed);
      } else {
        frames.push(parsed);
      }
    }
  });

  proc.stderr.on('data', (chunk: Buffer) => {
    stderrChunks.push(chunk);
  });

  const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    proc.once('error', reject);
    proc.once('close', (code, signal) => resolve({ code, signal }));
  });

  return {
    proc,
    sendLine: (obj: unknown) => {
      proc.stdin.write(`${JSON.stringify(obj)}\n`);
    },
    readNextFrame: () => {
      const queued = frames.shift();
      if (queued !== undefined) {
        return Promise.resolve(queued);
      }
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        const onClose = (): void => {
          reject(
            new Error(`plugin exited before sending expected frame (stderr: ${Buffer.concat(stderrChunks).toString('utf8')})`)
          );
        };
        proc.once('close', onClose);
        waiters.push((frame) => {
          proc.off('close', onClose);
          resolve(frame);
        });
      });
    },
    waitForExit: () => exitPromise,
    getStderr: () => Buffer.concat(stderrChunks).toString('utf8'),
    cleanup: async () => {
      if (proc.exitCode !== null || proc.signalCode !== null) {
        return;
      }
      try {
        proc.stdin.end();
      } catch {
        // ignore already-closed stdin
      }
      proc.kill('SIGTERM');
      const killer = setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) {
          proc.kill('SIGKILL');
        }
      }, 1_000);
      killer.unref();
      try {
        await exitPromise;
      } catch {
        // ignore spawn errors during teardown
      } finally {
        clearTimeout(killer);
      }
    },
  };
}

test('echo-typescript completes handshake, bidirectional ping, shutdown, and exits 0', async (t) => {
  const child = spawnExamplePlugin();
  t.after(() => child.cleanup());

  child.sendLine({
    jsonrpc: '2.0',
    id: 1,
    method: METHODS.initialize,
    params: {
      apiVersion: API_VERSION,
      pluginId: 'echo-typescript',
      gatewayVersion: '4.2.0',
      capabilities: { available: [SESSIONS_ACTIONS_CAPABILITY] },
      config: {},
    },
  });

  const initReply = await child.readNextFrame();
  assert.deepEqual(initReply, {
    jsonrpc: '2.0',
    id: 1,
    result: {
      apiVersion: API_VERSION,
      pluginId: 'echo-typescript',
      pluginVersion: '0.1.0',
      capabilities: { required: [SESSIONS_ACTIONS_CAPABILITY], optional: [] },
    },
  });

  child.sendLine({
    jsonrpc: '2.0',
    method: METHODS.initialized,
    params: { grantedCapabilities: [SESSIONS_ACTIONS_CAPABILITY] },
  });

  // Plugin initiates protocol.ping back to gateway once initialized.
  const pluginPing = await child.readNextFrame();
  assert.equal(pluginPing.method, METHODS.ping);
  assert.ok(pluginPing.id !== undefined);
  const pingPayload = (pluginPing.params as { payload?: string } | undefined)?.payload;
  assert.equal(typeof pingPayload, 'string');

  child.sendLine({
    jsonrpc: '2.0',
    id: pluginPing.id,
    result: { ok: true, echo: pingPayload },
  });

  // Gateway calls protocol.ping on the plugin.
  child.sendLine({
    jsonrpc: '2.0',
    id: 2,
    method: METHODS.ping,
    params: { payload: 'hello-from-gateway' },
  });
  const gatewayPingReply = await child.readNextFrame();
  assert.deepEqual(gatewayPingReply, {
    jsonrpc: '2.0',
    id: 2,
    result: { ok: true, echo: 'hello-from-gateway' },
  });

  // Graceful shutdown + exit.
  child.sendLine({
    jsonrpc: '2.0',
    id: 3,
    method: METHODS.shutdown,
    params: { reason: 'test_done' },
  });
  const shutdownReply = await child.readNextFrame();
  assert.deepEqual(shutdownReply, { jsonrpc: '2.0', id: 3, result: {} });

  child.sendLine({ jsonrpc: '2.0', method: METHODS.exit, params: {} });
  child.proc.stdin.end();

  const exit = await child.waitForExit();
  assert.equal(exit.code, 0);
  assert.equal(exit.signal, null);

  const stderr = child.getStderr();
  assert.ok(stderr.includes('gateway ping reply:'), `expected ping reply log in stderr, got: ${stderr}`);
  assert.ok(stderr.includes('shutting down'), `expected shutdown log in stderr, got: ${stderr}`);
});

test('echo-typescript catches outgoing protocol.ping failure without crashing', async (t) => {
  const child = spawnExamplePlugin();
  t.after(() => child.cleanup());

  child.sendLine({
    jsonrpc: '2.0',
    id: 1,
    method: METHODS.initialize,
    params: {
      apiVersion: API_VERSION,
      pluginId: 'echo-typescript',
      gatewayVersion: '4.2.0',
      capabilities: { available: [SESSIONS_ACTIONS_CAPABILITY] },
      config: {},
    },
  });
  await child.readNextFrame();

  child.sendLine({
    jsonrpc: '2.0',
    method: METHODS.initialized,
    params: { grantedCapabilities: [SESSIONS_ACTIONS_CAPABILITY] },
  });

  const pluginPing = await child.readNextFrame();
  child.sendLine({
    jsonrpc: '2.0',
    id: pluginPing.id,
    error: { code: ERROR_CODES.INTERNAL_ERROR, message: 'simulated gateway error' },
  });

  // Plugin remains healthy and answers gateway ping.
  child.sendLine({
    jsonrpc: '2.0',
    id: 2,
    method: METHODS.ping,
    params: { payload: 'still-alive' },
  });
  const reply = await child.readNextFrame();
  assert.deepEqual(reply, { jsonrpc: '2.0', id: 2, result: { ok: true, echo: 'still-alive' } });

  child.sendLine({ jsonrpc: '2.0', id: 3, method: METHODS.shutdown });
  await child.readNextFrame();
  child.sendLine({ jsonrpc: '2.0', method: METHODS.exit, params: {} });
  child.proc.stdin.end();

  const exit = await child.waitForExit();
  assert.equal(exit.code, 0);
  assert.ok(child.getStderr().includes('gateway ping failed:'));
});

test('example imports only public SDK entry and installs real files with no external symlinks', () => {
  const pkgRoot = findPackageRoot();
  const srcIndex = fs.readFileSync(path.join(pkgRoot, 'src', 'index.ts'), 'utf8');
  const distIndex = fs.readFileSync(path.join(pkgRoot, 'dist', 'index.js'), 'utf8');
  const forbidden = /(?:from\s+['"](?:\.\.\/\.\.\/src\/|fleetherd['"]|zod['"])|require\(['"](?:fleetherd|zod))/;
  assert.equal(forbidden.test(srcIndex), false);
  assert.equal(forbidden.test(distIndex), false);

  const installedSdkPath = path.join(pkgRoot, 'node_modules', 'fleetherd-gateway-plugin-sdk');
  const stat = fs.lstatSync(installedSdkPath);
  assert.equal(stat.isSymbolicLink(), false, 'installed SDK must be real files (install-links=true), not a symlink');
  assert.ok(fs.existsSync(path.join(installedSdkPath, 'dist', 'index.js')), 'installed SDK must include dist/index.js');
});
