import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RemoteArch, Transport } from './connection.js';

/**
 * A "remote host" that is a local `sh` with a HOME of its own, running the real fleetherd-remote:
 * what ssh would run on another machine runs here instead, so nothing but ssh itself is stubbed.
 * Shared by the tests that need the real binary (remote.integration.test.ts, and the daemon's
 * handover test). Needs the Go toolchain; `hasGo` says whether there is one.
 */

export const hasGo = (() => {
  try {
    execFileSync('go', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

export const nativeArch: RemoteArch = process.arch === 'arm64' ? 'arm64' : 'amd64';

export interface LocalHosts {
  /** Where the build is: what remoteBinary(arch, binDir) reads. */
  binDir: string;
  /** A fresh home for one "host". */
  newHome(): string;
  /** A transport that runs the host-side script in `home`, as ssh would remotely. */
  transport(home: string): Transport;
  /** Every transport started, until killTransports(): a test kills them to drop the "network". */
  transports: ChildProcess[];
  /** Kill the transports still running (between tests). */
  killTransports(): void;
  /** Stop every daemon these homes started, and remove everything. */
  cleanUp(): void;
}

/** Build fleetherd-remote once into a fresh directory (call from beforeAll; slow on a cold cache). */
export function localHosts(): LocalHosts {
  // Short prefix so `$HOME/.fleetherd/remote/run/gw1/daemon.sock` stays under the 108-byte sun_path limit.
  const work = mkdtempSync(join(tmpdir().length > 48 ? '/tmp' : tmpdir(), 'r-'));
  const binDir = join(work, 'bin');
  mkdirSync(binDir);
  execFileSync('go', ['build', '-o', join(binDir, `fleetherd-remote-linux-${nativeArch}`), '.'], {
    cwd: new URL('../../remote', import.meta.url).pathname,
    env: { ...process.env, CGO_ENABLED: '0' },
    stdio: 'inherit',
  });
  const transports: ChildProcess[] = [];
  let homeSeq = 0;
  return {
    binDir,
    transports,
    newHome: () => {
      const home = join(work, `h${++homeSeq}`);
      mkdirSync(home);
      return home;
    },
    transport: (home) => (script) => {
      const p = spawn('sh', ['-c', script], {
        env: { ...process.env, HOME: home, SHELL: '/bin/sh' },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      transports.push(p);
      return p;
    },
    killTransports: () => {
      for (const p of transports.splice(0)) if (p.exitCode === null) p.kill('SIGKILL');
    },
    cleanUp: () => {
      // The daemons outlive their connections by design; stop the ones these tests started.
      const pidFiles = execFileSync('sh', ['-c', `ls ${work}/h*/.fleetherd/remote/run/*/daemon.pid 2>/dev/null || true`]);
      for (const file of pidFiles.toString().split('\n').filter(Boolean)) {
        try {
          process.kill(Number(readFileSync(file, 'utf8').trim()), 'SIGTERM');
        } catch {
          // already gone
        }
      }
      rmSync(work, { recursive: true, force: true });
    },
  };
}
