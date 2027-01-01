import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SecretTable } from '../config/redact.js';
import { ensureReverseCliShim } from '../daemon/reverse-cli-shim.js';
import type { IpcAction } from '../ipc/protocol.js';
import { IpcServer } from '../ipc/server.js';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const CLI_TS = path.join(REPO_ROOT, 'src', 'cli.ts');

function runCmd(
  cmd: string,
  args: string[],
  env: NodeJS.ProcessEnv
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => {
      stdout += d.toString('utf8');
    });
    child.stderr.on('data', (d: Buffer) => {
      stderr += d.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

describe('fh CLI alias', () => {
  let tmpDir: string;
  let server: IpcServer;
  let socketPath: string;
  let savedArgv1: string | undefined;
  let savedExecArgv: string[];
  let savedConfigDir: string | undefined;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-alias-'));
    savedArgv1 = process.argv[1];
    savedExecArgv = [...process.execArgv];
    savedConfigDir = process.env.FLEETHERD_CONFIG_DIR;
    process.env.FLEETHERD_CONFIG_DIR = path.join(tmpDir, 'cfg');

    socketPath = path.join(tmpDir, 'daemon.sock');
    server = new IpcServer(
      socketPath,
      {
        resolveAddress: (token) => {
          if (token !== 'test-tok') throw new Error('bad token');
          return { conv: 'c1' };
        },
        handle: async (action: IpcAction) => {
          if (action.kind === 'send-file') return { sent: action.path };
          if (action.kind === 'sessions-search') return { query: action.query, hits: [] };
          if (action.kind === 'plugin-call') {
            if (action.action === 'fail.me') {
              return { ok: false, error: 'plugin failed', code: 'plugin_error' };
            }
            return { ok: true, result: { plugin: action.plugin, action: action.action, params: action.params ?? {} } };
          }
          throw new Error(`unexpected action: ${action.kind}`);
        },
      },
      new SecretTable().redact
    );
    await server.start();
  });

  afterEach(async () => {
    process.argv[1] = savedArgv1 as string;
    process.execArgv = savedExecArgv;
    if (savedConfigDir === undefined) delete process.env.FLEETHERD_CONFIG_DIR;
    else process.env.FLEETHERD_CONFIG_DIR = savedConfigDir;
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('registers fh alongside fleetherd in package.json bin', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
      bin: Record<string, string>;
    };
    expect(pkg.bin.fh).toBe(pkg.bin.fleetherd);
    expect(pkg.bin.fh).toBe('./dist/cli.js');
  });

  it('matches fleetherd stdout, stderr, and exit code in local sessions for send-file, sessions search, and plugin-call', async () => {
    process.argv[1] = CLI_TS;
    process.execArgv = ['--import', 'tsx'];
    const binDir = ensureReverseCliShim();
    expect(binDir).toBeTruthy();

    const sampleFile = path.join(tmpDir, 'note.txt');
    fs.writeFileSync(sampleFile, 'hello\n');
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      FLEETHERD_SOCKET: socketPath,
      FLEETHERD_TURN_TOKEN: 'test-tok',
      FLEETHERD_REMOTE_SOCK: '',
      FLEETHERD_REMOTE_CLI: '',
      TALKCODE_REMOTE_SOCK: '',
      TALKCODE_REMOTE_CLI: '',
    };

    const cases: string[][] = [
      ['send-file', sampleFile],
      ['sessions', 'search', 'deploy'],
      ['plugin-call', 'demo', 'ping', '{"x":1}'],
      ['plugin-call', 'demo', 'fail.me'],
    ];

    for (const args of cases) {
      const [a, b] = await Promise.all([
        runCmd(path.join(binDir!, 'fleetherd'), args, env),
        runCmd(path.join(binDir!, 'fh'), args, env),
      ]);
      expect(a.status, args.join(' ')).toBe(args[2] === 'fail.me' ? 1 : 0);
      expect(b.status, args.join(' ')).toBe(a.status);
      expect(b.stdout, args.join(' ')).toBe(a.stdout);
      expect(b.stderr, args.join(' ')).toBe(a.stderr);
    }
  });

  it('works in a Codex-style login shell (bash -lc) both locally and remotely, and refuses fh start on remote hosts', async () => {
    // Simulate global bin dir on system PATH (e.g. from package.json bin).
    const globalBin = path.join(tmpDir, 'global-bin');
    fs.mkdirSync(globalBin, { recursive: true });
    const wrapper = `#!/bin/sh\nexec '${process.execPath}' '--import' 'tsx' '${CLI_TS}' "$@"\n`;
    for (const name of ['fleetherd', 'fh']) {
      fs.writeFileSync(path.join(globalBin, name), wrapper, { mode: 0o755 });
    }

    // 1. Local login shell: PATH reset by `bash -lc`, but globalBin is in PATH and IPC env survives.
    const localEnv: NodeJS.ProcessEnv = {
      ...process.env,
      FLEETHERD_SOCKET: socketPath,
      FLEETHERD_TURN_TOKEN: 'test-tok',
      FLEETHERD_REMOTE_SOCK: '',
      FLEETHERD_REMOTE_CLI: '',
      TALKCODE_REMOTE_SOCK: '',
      TALKCODE_REMOTE_CLI: '',
    };
    const localCmd = `PATH=${JSON.stringify(globalBin)}:"$PATH" fh sessions search deploy`;
    const [localFh, localFull] = await Promise.all([
      runCmd('bash', ['-lc', localCmd], localEnv),
      runCmd('bash', ['-lc', localCmd.replace(' fh ', ' fleetherd ')], localEnv),
    ]);
    expect(localFh.status).toBe(0);
    expect(localFh.status).toBe(localFull.status);
    expect(localFh.stdout).toBe(localFull.stdout);

    // 2. Remote login shell: FLEETHERD_REMOTE_SOCK + FLEETHERD_REMOTE_CLI forward to host shim; `start` is refused.
    const fakeRemoteShim = path.join(tmpDir, 'remote-shim');
    fs.writeFileSync(fakeRemoteShim, '#!/bin/sh\nprintf "remote:%s\\n" "$*"\nexit 0\n', { mode: 0o755 });
    const remoteEnv: NodeJS.ProcessEnv = {
      ...process.env,
      FLEETHERD_REMOTE_SOCK: '/tmp/fake-remote.sock',
      FLEETHERD_REMOTE_CLI: fakeRemoteShim,
      FLEETHERD_SOCKET: '',
      FLEETHERD_TURN_TOKEN: '',
    };

    for (const sub of ['send-file /tmp/a.txt', 'sessions search deploy', 'plugin-call demo ping']) {
      const [rFh, rFull] = await Promise.all([
        runCmd('bash', ['-lc', `PATH=${JSON.stringify(globalBin)}:"$PATH" fh ${sub}`], remoteEnv),
        runCmd('bash', ['-lc', `PATH=${JSON.stringify(globalBin)}:"$PATH" fleetherd ${sub}`], remoteEnv),
      ]);
      expect(rFh.status, sub).toBe(0);
      expect(rFh.stdout, sub).toBe(rFull.stdout);
      expect(rFh.stderr, sub).toBe(rFull.stderr);
    }

    for (const admin of ['start', 'setup', 'doctor']) {
      const [rFh, rFull] = await Promise.all([
        runCmd('bash', ['-lc', `PATH=${JSON.stringify(globalBin)}:"$PATH" fh ${admin}`], remoteEnv),
        runCmd('bash', ['-lc', `PATH=${JSON.stringify(globalBin)}:"$PATH" fleetherd ${admin}`], remoteEnv),
      ]);
      expect(rFh.status, admin).toBe(2);
      expect(rFh.status, admin).toBe(rFull.status);
      expect(rFh.stderr, admin).toBe(rFull.stderr);
    }
  });
});
