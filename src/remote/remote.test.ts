import { spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { HostConnection } from './connection.js';
import { FrameDecoder, encodeFrame } from './frame.js';
import { ReliableLink } from './link.js';
import { parseDestination, sshArgs } from './binaries.js';

describe('frame', () => {
  it('round-trips headers and raw bodies, across arbitrary chunk boundaries', () => {
    const a = encodeFrame({ t: 'out', s: 1, id: 'p1', fd: 2 }, Buffer.from('héllo\0'));
    const b = encodeFrame({ t: 'ping', n: 3 });
    const all = Buffer.concat([a, b]);
    const dec = new FrameDecoder();
    const frames = [];
    for (let i = 0; i < all.length; i += 3) frames.push(...dec.push(all.subarray(i, i + 3)));
    expect(frames).toHaveLength(2);
    expect(frames[0]!.h).toEqual({ t: 'out', s: 1, id: 'p1', fd: 2 });
    expect(frames[0]!.body.toString()).toBe('héllo\0');
    expect(frames[1]!.h).toEqual({ t: 'ping', n: 3 });
    expect(frames[1]!.body.length).toBe(0);
    expect(dec.pending).toBe(0);
  });

  it('rejects a zero-length or oversized header', () => {
    expect(() => new FrameDecoder().push(Buffer.alloc(8))).toThrow(/malformed/);
    const big = Buffer.alloc(8);
    big.writeUInt32BE(0xffffffff, 0);
    expect(() => new FrameDecoder().push(big)).toThrow(/malformed/);
  });
});

describe('ReliableLink', () => {
  const written = (): { bufs: Buffer[]; write(b: Buffer): void } => {
    const bufs: Buffer[] = [];
    return { bufs, write: (b) => bufs.push(b) };
  };
  const types = (bufs: Buffer[]): string[] =>
    new FrameDecoder().push(Buffer.concat(bufs)).map((f) => `${f.h.t}${f.h.s ? `#${f.h.s}` : ''}`);

  it('queues while disconnected and resends exactly what the peer has not seen', () => {
    const link = new ReliableLink();
    link.send({ t: 'stdin', id: 'p1' }, Buffer.from('a'));
    link.send({ t: 'stdin', id: 'p1' }, Buffer.from('b'));
    link.send({ t: 'signal', id: 'p1', sig: 'SIGINT' });
    const t = written();
    link.attach(t, 1);
    expect(types(t.bufs)).toEqual(['stdin#2', 'signal#3']);
    expect(link.backlogBytes).toBeGreaterThan(0);
    link.receive({ t: 'ack', a: 3 }, 0);
    expect(link.backlogBytes).toBe(0);
  });

  it('delivers in order, drops duplicates, and refuses a gap', () => {
    const link = new ReliableLink();
    expect(link.receive({ t: 'out', s: 1 }, 0)).toBe(true);
    expect(link.receive({ t: 'out', s: 1 }, 0)).toBe(false);
    expect(link.receive({ t: 'pong', n: 1 }, 0)).toBe(false);
    expect(() => link.receive({ t: 'out', s: 3 }, 0)).toThrow(/gap/);
    expect(link.recvSeq).toBe(1);
  });

  it('acknowledges promptly once enough has arrived', () => {
    const link = new ReliableLink();
    const t = written();
    link.attach(t, 0);
    link.receive({ t: 'out', s: 1 }, 70 << 10);
    expect(types(t.bufs)).toEqual(['ack']);
  });

  it('picks up in another process where it left off: numbering, receipt, and what the host has not seen', () => {
    const link = new ReliableLink();
    link.send({ t: 'stdin', id: 'p1' }, Buffer.from('a'));
    link.send({ t: 'signal', id: 'p1', sig: 'SIGTERM' });
    link.receive({ t: 'out', s: 1 }, 0);
    link.receive({ t: 'out', s: 2 }, 0);
    link.receive({ t: 'ack', a: 1 }, 0);
    const next = new ReliableLink();
    next.restore(JSON.parse(JSON.stringify(link.snapshot())) as ReturnType<ReliableLink['snapshot']>);
    expect(next.recvSeq).toBe(2);
    expect(next.receive({ t: 'out', s: 2 }, 0)).toBe(false);
    next.send({ t: 'spawn', id: 'p2' });
    const t = written();
    next.attach(t, 1);
    expect(types(t.bufs)).toEqual(['signal#2', 'spawn#3']);
  });

  it('remembers whether anything was ever exchanged, and forgets on reset', () => {
    const link = new ReliableLink();
    expect(link.hasState).toBe(false);
    link.send({ t: 'spawn', id: 'p1' });
    expect(link.hasState).toBe(true);
    link.reset();
    expect(link.hasState).toBe(false);
    expect(link.backlogBytes).toBe(0);
  });
});

describe('ssh', () => {
  it('parses destinations', () => {
    expect(parseDestination('user@host')).toEqual({ userHost: 'user@host', port: undefined });
    expect(parseDestination('user@host:2222')).toEqual({ userHost: 'user@host', port: 2222 });
    expect(parseDestination('[fe80::1]:22')).toEqual({ userHost: 'fe80::1', port: 22 });
    expect(parseDestination('me@[fe80::1]')).toEqual({ userHost: 'me@fe80::1', port: undefined });
  });

  it('pins the key, the known hosts and strict checking, and reads no ssh config', () => {
    const args = sshArgs({ destination: 'u@h:2200', identityFile: '/k', knownHostsFile: '/kh' }, 'echo hi');
    expect(args.slice(0, 2)).toEqual(['-F', 'none']);
    expect(args).toContain('StrictHostKeyChecking=yes');
    // Pins the host KEY: a host certificate would otherwise be negotiated first (see sshArgs).
    expect(args).toContain('HostKeyAlgorithms=-*-cert-v01@openssh.com');
    expect(args).toContain('IdentityFile=/k');
    expect(args).toContain('UserKnownHostsFile=/kh');
    expect(args.slice(-5)).toEqual(['-p', '2200', '--', 'u@h', `sh -c 'echo hi'`]);
  });
});

/**
 * A transport process whose events come in the order the test stages. Node documents that a
 * child's pipes may still be open at 'exit'; on a loaded machine what it printed last arrives after.
 */
class StagedProc extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  kill(): boolean {
    return true;
  }
  async exitThenPrint(code: number, late: { stdout?: string; stderr?: string }): Promise<void> {
    const turn = (): Promise<void> => new Promise((r) => setImmediate(r));
    this.emit('exit', code, null);
    if (late.stdout) this.stdout.write(late.stdout);
    if (late.stderr) this.stderr.write(late.stderr);
    await turn();
    this.stdout.end();
    this.stderr.end();
    await turn();
    this.emit('close', code, null);
  }
}

describe('a transport whose output outlasts its exit', () => {
  it('still gives the reason ssh printed for giving up', async () => {
    const conn = new HostConnection(
      {
        hostId: 'nowhere',
        ns: 'ns',
        binary: () => undefined,
        transport: () => {
          const proc = new StagedProc();
          setImmediate(() => void proc.exitThenPrint(255, { stderr: 'ssh: connect to host nowhere port 22: Connection refused\n' }));
          return proc as unknown as ChildProcess;
        },
      },
      'e'
    );
    try {
      await expect(conn.ready()).rejects.toThrow('cannot reach host "nowhere": exit 255: ssh: connect to host nowhere port 22: Connection refused');
    } finally {
      conn.close();
    }
  });

  it('still counts an upload whose confirmation came last', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-upload-'));
    const bin = path.join(dir, 'fleetherd-remote');
    fs.writeFileSync(bin, 'build');
    const scripts: string[] = [];
    const conn = new HostConnection(
      {
        hostId: 'h',
        ns: 'ns',
        binary: () => ({ path: bin, sha256: 'x', version: 'v1' }),
        transport: (script) => {
          const n = scripts.push(script);
          const proc = new StagedProc();
          setImmediate(() => {
            if (n === 1) proc.stdout.write('TCR-NEED x86_64\n');
            else if (n === 2) void proc.exitThenPrint(0, { stdout: 'TCR-UPLOADED\n' });
            else proc.stdout.write('TCR-ERROR the retry after the upload\n');
          });
          return proc as unknown as ChildProcess;
        },
      },
      'e'
    );
    try {
      await expect(conn.ready()).rejects.toThrow('cannot reach host "h": the retry after the upload');
      expect(scripts[1]).toContain('echo TCR-UPLOADED');
    } finally {
      conn.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// 3.0.0 compatibility (legacy-name.ts): the bootstrap moves a host's ~/.talkcode to ~/.fleetherd
// before anything else, leaving a link at the old name. Run as the host runs it, with `sh` and a
// throwaway HOME — never this machine's, which is a live host of a talkcode gateway.
describe('the bootstrap on a host set up before 3.0.0', () => {
  const script = new HostConnection({ hostId: 'h', ns: 'ns', transport: () => { throw new Error('unused'); }, binary: () => undefined }, 'e').bootstrapScript();
  const run = (home: string): string => {
    const r = spawnSync('sh', ['-c', script], {
      env: { PATH: process.env.PATH, HOME: home },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10_000,
    });
    return r.stdout;
  };
  const withHome = (f: (home: string) => void): void => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-boot-'));
    try {
      f(home);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  };

  it('moves ~/.talkcode to ~/.fleetherd and links the old name to it, once', () => {
    withHome((home) => {
      fs.mkdirSync(path.join(home, '.talkcode', 'ssh'), { recursive: true });
      fs.writeFileSync(path.join(home, '.talkcode', 'pod.yaml'), 'agents: []\n');
      expect(run(home)).toMatch(/^TCR-MOVED ~\/\.talkcode to ~\/\.fleetherd/m);
      expect(fs.lstatSync(path.join(home, '.fleetherd')).isDirectory()).toBe(true);
      expect(fs.readlinkSync(path.join(home, '.talkcode'))).toBe('.fleetherd');
      expect(fs.readFileSync(path.join(home, '.talkcode', 'pod.yaml'), 'utf8')).toBe('agents: []\n');
      // The next connection finds the link and says nothing about it.
      expect(run(home)).not.toMatch(/TCR-MOVED/);
    });
  });

  it('leaves a host alone that has ~/.fleetherd already, or never had ~/.talkcode', () => {
    withHome((home) => {
      expect(run(home)).not.toMatch(/TCR-MOVED/);
      expect(fs.existsSync(path.join(home, '.fleetherd'))).toBe(false);
      fs.mkdirSync(path.join(home, '.talkcode'));
      fs.mkdirSync(path.join(home, '.fleetherd'));
      expect(run(home)).not.toMatch(/TCR-MOVED/);
      expect(fs.lstatSync(path.join(home, '.talkcode')).isDirectory()).toBe(true);
    });
  });
});

describe('bootstrap and upload scripts under real sh', () => {
  const withTmp = (f: (dir: string) => void): void => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-script-'));
    try {
      f(dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  const makeFixture = (dir: string, content: Buffer) => {
    const binPath = path.join(dir, 'src-bin');
    fs.writeFileSync(binPath, content);
    const sha256 = createHash('sha256').update(content).digest('hex');
    const bin = { path: binPath, sha256, version: 'rtest1234' };
    const conn = new HostConnection(
      { hostId: 'h', ns: 'ns', transport: () => { throw new Error('unused'); }, binary: () => bin },
      'e'
    );
    return { bin, conn };
  };

  it('uploadScript rejects truncated or corrupted streams without moving into place, and installs complete streams', () => {
    withTmp((dir) => {
      const payload = Buffer.from('#!/bin/sh\necho TCR-READY\n');
      const { bin, conn } = makeFixture(dir, payload);
      const script = conn.uploadScript(bin);
      expect(script).not.toContain("'");

      const home = path.join(dir, 'home');
      fs.mkdirSync(home);
      const destDir = path.join(home, '.fleetherd/remote', bin.version);
      const dest = path.join(destDir, 'fleetherd-remote');
      const env = { PATH: process.env.PATH, HOME: home };

      // Truncated stream (simulating gateway stopping mid-upload so cat sees EOF).
      const trunc = spawnSync('sh', ['-c', script], { env, input: payload.subarray(0, 10), encoding: 'utf8', timeout: 10_000 });
      expect(trunc.status).not.toBe(0);
      expect(trunc.stdout).not.toContain('TCR-UPLOADED');
      expect(trunc.stderr).toContain('upload incomplete');
      expect(fs.existsSync(dest)).toBe(false);
      expect(fs.readdirSync(destDir).filter((f) => f.startsWith('.upload.'))).toEqual([]);

      // Same size, corrupted bytes.
      const bad = Buffer.alloc(payload.length, 'x');
      const mismatch = spawnSync('sh', ['-c', script], { env, input: bad, encoding: 'utf8', timeout: 10_000 });
      expect(mismatch.status).not.toBe(0);
      expect(mismatch.stdout).not.toContain('TCR-UPLOADED');
      expect(mismatch.stderr).toContain('upload checksum mismatch');
      expect(fs.existsSync(dest)).toBe(false);
      expect(fs.readdirSync(destDir).filter((f) => f.startsWith('.upload.'))).toEqual([]);

      // Complete stream installs atomically.
      const ok = spawnSync('sh', ['-c', script], { env, input: payload, encoding: 'utf8', timeout: 10_000 });
      expect(ok.status).toBe(0);
      expect(ok.stdout.trim()).toBe('TCR-UPLOADED');
      expect(fs.readFileSync(dest)).toEqual(payload);
      expect(fs.statSync(dest).mode & 0o777).toBe(0o700);
    });
  });

  it('bootstrapScript requests reinstall for truncated, empty, or corrupted files, but not for an intact file that exits non-zero', () => {
    withTmp((dir) => {
      const payload = Buffer.from('#!/bin/sh\nexit 17\n');
      const { bin, conn } = makeFixture(dir, payload);
      const script = conn.bootstrapScript();
      expect(script).not.toContain("'");

      const home = path.join(dir, 'home');
      const destDir = path.join(home, '.fleetherd/remote', bin.version);
      const dest = path.join(destDir, 'fleetherd-remote');
      fs.mkdirSync(destDir, { recursive: true });
      const env = { PATH: process.env.PATH, HOME: home };
      const run = () => spawnSync('sh', ['-c', script], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000 });

      // Truncated file -> TCR-NEED.
      fs.writeFileSync(dest, payload.subarray(0, 14));
      fs.chmodSync(dest, 0o700);
      expect(run().stdout).toMatch(/^TCR-NEED /m);

      // 0-byte executable file (exits 0 as empty script without TCR-READY) -> TCR-NEED.
      fs.writeFileSync(dest, '');
      fs.chmodSync(dest, 0o700);
      expect(run().stdout).toMatch(/^TCR-NEED /m);

      // Same size, wrong content -> TCR-NEED.
      fs.writeFileSync(dest, '#!/bin/sh\nexit 99\n');
      fs.chmodSync(dest, 0o700);
      expect(run().stdout).toMatch(/^TCR-NEED /m);

      // Complete, intact file that exits non-zero -> preserves exit code, does NOT request re-upload.
      fs.writeFileSync(dest, payload);
      fs.chmodSync(dest, 0o700);
      const intact = run();
      expect(intact.status).toBe(17);
      expect(intact.stdout).not.toContain('TCR-NEED');
    });
  });
});
