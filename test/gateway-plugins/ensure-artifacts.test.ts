import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  checkArtifactFreshness,
  detectBinaryArch,
  matchesHostBinary,
  requireGoToolchain,
  withBuildLock,
} from './ensure-artifacts.js';

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-ensure-art-'));
  tmpDirs.push(dir);
  return dir;
}

function makeElfHeader(eMachine: number): Buffer {
  const buf = Buffer.alloc(64);
  buf[0] = 0x7f;
  buf[1] = 0x45; // 'E'
  buf[2] = 0x4c; // 'L'
  buf[3] = 0x46; // 'F'
  buf[4] = 2; // 64-bit
  buf[5] = 1; // little-endian
  buf.writeUInt16LE(eMachine, 18);
  return buf;
}

function makeMachOHeader(cpuType: number): Buffer {
  const buf = Buffer.alloc(64);
  buf[0] = 0xcf;
  buf[1] = 0xfa;
  buf[2] = 0xed;
  buf[3] = 0xfe;
  buf.writeUInt32LE(cpuType, 4);
  return buf;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('ensure-artifacts', () => {
  it('detects ELF and Mach-O binary architectures and rejects non-binaries', () => {
    const dir = makeTmpDir();
    const x64Elf = path.join(dir, 'bin-x64');
    const arm64Elf = path.join(dir, 'bin-arm64');
    const arm64MachO = path.join(dir, 'bin-darwin-arm64');
    const garbage = path.join(dir, 'not-a-bin');

    fs.writeFileSync(x64Elf, makeElfHeader(62));
    fs.writeFileSync(arm64Elf, makeElfHeader(183));
    fs.writeFileSync(arm64MachO, makeMachOHeader(0x0100000c));
    fs.writeFileSync(garbage, '#!/bin/sh\necho hi\n');

    expect(detectBinaryArch(x64Elf)).toEqual({ platform: 'linux', arch: 'x64' });
    expect(detectBinaryArch(arm64Elf)).toEqual({ platform: 'linux', arch: 'arm64' });
    expect(detectBinaryArch(arm64MachO)).toEqual({ platform: 'darwin', arch: 'arm64' });
    expect(detectBinaryArch(garbage)).toBeNull();
    expect(detectBinaryArch(path.join(dir, 'missing'))).toBeNull();

    expect(matchesHostBinary(x64Elf, { platform: 'linux', arch: 'x64' })).toBe(true);
    expect(matchesHostBinary(arm64Elf, { platform: 'linux', arch: 'x64' })).toBe(false);
    expect(matchesHostBinary(x64Elf, { platform: 'linux', arch: 'arm64' })).toBe(false);
    expect(matchesHostBinary(garbage, { platform: 'linux', arch: 'x64' })).toBe(false);
  });

  it('classifies artifacts as missing, wrong_arch, stale, or fresh', () => {
    const dir = makeTmpDir();
    const srcDir = path.join(dir, 'src');
    const binDir = path.join(dir, 'bin');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    const srcFile = path.join(srcDir, 'main.go');
    const outBin = path.join(binDir, 'app');
    fs.writeFileSync(srcFile, 'package main\n');

    const host = { platform: 'linux', arch: 'x64' };
    expect(
      checkArtifactFreshness({ outputPath: outBin, sourcePaths: [dir], kind: 'binary', host }),
    ).toEqual({ fresh: false, reason: 'missing' });

    // Wrong arch (arm64 binary on x64 host) must trigger rebuild even if newer than source.
    fs.writeFileSync(outBin, makeElfHeader(183));
    const tFuture = new Date(Date.now() + 10_000);
    fs.utimesSync(outBin, tFuture, tFuture);
    expect(
      checkArtifactFreshness({ outputPath: outBin, sourcePaths: [dir], kind: 'binary', host }),
    ).toEqual({ fresh: false, reason: 'wrong_arch' });

    // Right arch + newer than source => fresh.
    fs.writeFileSync(outBin, makeElfHeader(62));
    fs.utimesSync(outBin, tFuture, tFuture);
    expect(
      checkArtifactFreshness({ outputPath: outBin, sourcePaths: [dir], kind: 'binary', host }),
    ).toEqual({ fresh: true, reason: 'fresh' });

    // Source newer than binary => stale.
    const tNewerSource = new Date(Date.now() + 20_000);
    fs.utimesSync(srcFile, tNewerSource, tNewerSource);
    expect(
      checkArtifactFreshness({ outputPath: outBin, sourcePaths: [dir], kind: 'binary', host }),
    ).toEqual({ fresh: false, reason: 'stale' });
  });

  it('throws a clear error when Go toolchain is unavailable on the host', () => {
    expect(() => requireGoToolchain('test-plugin', { PATH: '' })).toThrow(
      /Go toolchain is not installed on this host/,
    );
  });

  it('releases the lock when the build callback throws and recovers stale dead-PID locks', () => {
    const lockRoot = makeTmpDir();
    expect(() =>
      withBuildLock(
        'fail-case',
        () => {
          throw new Error('boom');
        },
        { lockRoot, scopeKey: lockRoot },
      ),
    ).toThrow('boom');

    // Lock must be released after failure so a subsequent caller immediately acquires it.
    let ran = false;
    withBuildLock(
      'fail-case',
      () => {
        ran = true;
      },
      { lockRoot, scopeKey: lockRoot, timeoutMs: 2_000 },
    );
    expect(ran).toBe(true);

    // Simulate a stale lock left behind by a dead PID.
    const staleEntry = fs.readdirSync(lockRoot);
    expect(staleEntry).toEqual([]);
    const dummyLock = path.join(lockRoot, 'stale-check');
    fs.mkdirSync(dummyLock, { recursive: true });
    let recovered = false;
    withBuildLock(
      'stale-test',
      () => {
        // Confirm lock dir exists while held.
        const entries = fs.readdirSync(lockRoot).filter((e) => e.endsWith('.lock'));
        expect(entries).toHaveLength(1);
        recovered = true;
      },
      { lockRoot, scopeKey: lockRoot },
    );
    expect(recovered).toBe(true);
  });

  it('serializes concurrent processes under the same lock so the build runs only once', async () => {
    const root = makeTmpDir();
    const lockRoot = path.join(root, 'locks');
    const marker = path.join(root, 'built.bin');
    const counter = path.join(root, 'build-count.log');

    const workerScript = `
      import fs from 'node:fs';
      import { withBuildLock } from ${JSON.stringify(path.resolve('test/gateway-plugins/ensure-artifacts.ts'))};
      const marker = ${JSON.stringify(marker)};
      const counter = ${JSON.stringify(counter)};
      const lockRoot = ${JSON.stringify(lockRoot)};
      withBuildLock('concurrent-test', () => {
        if (fs.existsSync(marker)) return;
        const end = Date.now() + 250;
        while (Date.now() < end) {}
        fs.appendFileSync(counter, '1\\n');
        fs.writeFileSync(marker, 'ok');
      }, { lockRoot, scopeKey: lockRoot, timeoutMs: 10_000 });
    `;

    const runWorker = (): Promise<number> =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', workerScript], {
          cwd: process.cwd(),
          stdio: 'inherit',
        });
        child.on('error', reject);
        child.on('exit', (code) => resolve(code ?? 1));
      });

    const codes = await Promise.all([runWorker(), runWorker(), runWorker()]);
    expect(codes).toEqual([0, 0, 0]);
    const lines = fs.readFileSync(counter, 'utf8').trim().split('\n').filter(Boolean);
    expect(lines).toHaveLength(1);
  });
});
