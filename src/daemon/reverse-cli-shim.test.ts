import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';

import { applyBashEnvChain, ensureReverseCliEnvFile, ensureReverseCliShim, isCliEntry } from './reverse-cli-shim.js';

/**
 * The shim is written to a SHARED user path (`~/.config/fleetherd/bin`), which is what makes
 * getting it wrong expensive: that directory leads the PATH of every agent the running daemon
 * spawns, so a bad shim breaks `send-message` / `ask` / `send-file` for every live conversation at
 * once — including conversations belonging to a daemon this process has nothing to do with.
 *
 * Which is exactly what happened: `argv[1]` in a vitest worker is tinypool's worker entry, so
 * running the test suite rewrote the shim of the daemon serving this machine to point at it, and
 * every reverse command started failing with a stack from inside tinypool.
 */
describe('isCliEntry', () => {
  it('accepts the three real launch shapes', () => {
    expect(isCliEntry('/usr/bin/fleetherd')).toBe(true); // global install (a symlink)
    expect(isCliEntry('/usr/bin/fh')).toBe(true); // short CLI alias
    expect(isCliEntry('/usr/bin/talkcode')).toBe(true); // the same, by its name before 3.0.0
    expect(isCliEntry('/app/dist/cli.js')).toBe(true); // node dist/cli.js
    expect(isCliEntry('/home/u/src/cli.ts')).toBe(true); // tsx src/cli.ts
    expect(isCliEntry('C:\\app\\dist\\cli.js')).toBe(true); // Windows path
    expect(isCliEntry('C:\\Users\\u\\AppData\\Roaming\\npm\\fleetherd.cmd')).toBe(true);
    expect(isCliEntry('C:\\Users\\u\\AppData\\Roaming\\npm\\fh.cmd')).toBe(true);
    expect(isCliEntry('C:\\Users\\u\\AppData\\Roaming\\npm\\talkcode.cmd')).toBe(true);
  });

  it('rejects a test runner’s worker entry — the regression', () => {
    expect(isCliEntry('/repo/node_modules/tinypool/dist/entry/process.js')).toBe(false);
  });

  it('rejects anything else that merely happens to be running this code', () => {
    expect(isCliEntry('/usr/lib/node_modules/npm/bin/npm-cli.js')).toBe(false);
    expect(isCliEntry('')).toBe(false);
    expect(isCliEntry('/repo/scripts/release.mjs')).toBe(false);
  });
});

describe('ensureReverseCliShim', () => {
  let dir: string;
  let savedArgv1: string | undefined;
  let savedConfigDir: string | undefined;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-shim-'));
    savedArgv1 = process.argv[1];
    savedConfigDir = process.env.FLEETHERD_CONFIG_DIR;
    process.env.FLEETHERD_CONFIG_DIR = dir;
  });

  afterEach(() => {
    process.argv[1] = savedArgv1 as string;
    if (savedConfigDir === undefined) delete process.env.FLEETHERD_CONFIG_DIR;
    else process.env.FLEETHERD_CONFIG_DIR = savedConfigDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const shimPath = (): string => path.join(dir, 'bin', 'fleetherd');

  it('writes an executable shim re-executing this runtime when launched as the CLI', () => {
    process.argv[1] = '/app/dist/cli.js';

    const out = ensureReverseCliShim();

    expect(out).toBe(path.join(dir, 'bin'));
    const script = fs.readFileSync(shimPath(), 'utf8');
    expect(script.startsWith('#!/bin/sh\n')).toBe(true);
    expect(script).toContain("'/app/dist/cli.js'");
    expect(fs.statSync(shimPath()).mode & 0o111).toBeTruthy();
  });

  it('writes the same shim as `talkcode`, the command an agent learned before 3.0.0', () => {
    process.argv[1] = '/app/dist/cli.js';
    ensureReverseCliShim();
    const legacy = path.join(dir, 'bin', 'talkcode');
    expect(fs.readFileSync(legacy, 'utf8')).toBe(fs.readFileSync(shimPath(), 'utf8'));
    expect(fs.statSync(legacy).mode & 0o111).toBeTruthy();
  });

  it('writes the same shim as `fh`, the short CLI alias', () => {
    process.argv[1] = '/app/dist/cli.js';
    ensureReverseCliShim();
    const short = path.join(dir, 'bin', 'fh');
    expect(fs.readFileSync(short, 'utf8')).toBe(fs.readFileSync(shimPath(), 'utf8'));
    expect(fs.statSync(short).mode & 0o111).toBeTruthy();
  });

  it('leaves a pre-existing foreign `fh` file or symlink alone rather than overwriting it', () => {
    const binDir = path.join(dir, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const foreign = path.join(binDir, 'fh');
    fs.writeFileSync(foreign, '#!/bin/sh\necho "custom fh"\n', { mode: 0o755 });

    process.argv[1] = '/app/dist/cli.js';
    ensureReverseCliShim();

    expect(fs.readFileSync(foreign, 'utf8')).toBe('#!/bin/sh\necho "custom fh"\n');
    expect(fs.existsSync(shimPath())).toBe(true);
  });

  it('regression: writes NOTHING when argv[1] is not this CLI', () => {
    process.argv[1] = '/repo/node_modules/tinypool/dist/entry/process.js';

    expect(ensureReverseCliShim()).toBeNull();
    expect(fs.existsSync(shimPath())).toBe(false);
    expect(fs.existsSync(path.join(dir, 'bin', 'fh'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'bin', 'talkcode'))).toBe(false);
  });

  it('regression: leaves an existing good shim alone rather than clobbering it', () => {
    // The damaging case is not the first write — it is a test run overwriting the shim a real
    // daemon put there. Refusing to guess has to mean refusing to TOUCH it.
    process.argv[1] = '/usr/bin/fleetherd';
    ensureReverseCliShim();
    const good = fs.readFileSync(shimPath(), 'utf8');

    process.argv[1] = '/repo/node_modules/tinypool/dist/entry/process.js';
    expect(ensureReverseCliShim()).toBeNull();
    expect(fs.readFileSync(shimPath(), 'utf8')).toBe(good);
  });

  it('is idempotent: a second call with the same entry rewrites nothing', () => {
    process.argv[1] = '/app/dist/cli.js';
    ensureReverseCliShim();
    const first = fs.statSync(shimPath()).mtimeMs;

    ensureReverseCliShim();
    expect(fs.readFileSync(shimPath(), 'utf8')).toContain("'/app/dist/cli.js'");
    expect(fs.statSync(shimPath()).mtimeMs).toBe(first);
  });

  it('writes .cmd and POSIX shims on win32 with percent-escaping and preserves the guard', () => {
    process.argv[1] = 'C:\\Users\\100%dev\\fleetherd\\dist\\cli.js';

    const out = ensureReverseCliShim('win32');

    expect(out).toBe(path.join(dir, 'bin'));
    const cmd = fs.readFileSync(path.join(dir, 'bin', 'fleetherd.cmd'), 'utf8');
    expect(cmd.startsWith('@echo off\r\n')).toBe(true);
    expect(cmd).toContain('"C:\\Users\\100%%dev\\fleetherd\\dist\\cli.js"');
    expect(cmd.endsWith(' %*\r\n')).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'bin', 'fh.cmd'), 'utf8')).toBe(cmd);
    expect(fs.readFileSync(path.join(dir, 'bin', 'talkcode.cmd'), 'utf8')).toBe(cmd);
    // POSIX shim is also written for Git Bash / MSYS2 subshells on Windows.
    expect(fs.readFileSync(path.join(dir, 'bin', 'fleetherd'), 'utf8').startsWith('#!/bin/sh\n')).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'bin', 'fh'), 'utf8').startsWith('#!/bin/sh\n')).toBe(true);
  });
});

describe('ensureReverseCliEnvFile and applyBashEnvChain', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-bashenv-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const runBashLC = (env: Record<string, string | undefined>, script: string) =>
    spawnSync('/bin/bash', ['-lc', script], { encoding: 'utf8', env });

  const assertPathOrder = (pathVal: string, ...dirs: string[]) => {
    const parts = pathVal.split(':');
    let prev = -1;
    for (const d of dirs) {
      const idx = parts.indexOf(d);
      expect(idx, `PATH missing ${d}: ${pathVal}`).toBeGreaterThanOrEqual(0);
      expect(idx, `${d} out of order in ${pathVal}`).toBeGreaterThan(prev);
      prev = idx;
    }
  };

  it('chains 2-level and 3-level nested env.sh without recursion while preserving user BASH_ENV and PATH order', () => {
    const userBin = path.join(dir, 'user-bin');
    fs.mkdirSync(userBin, { recursive: true });
    const userEnv = path.join(dir, 'user-env.sh');
    fs.writeFileSync(
      userEnv,
      `export USER_ENV_RAN=yes\nexport USER_ENV_COUNT=$(( \${USER_ENV_COUNT:-0} + 1 ))\nPATH='${userBin}'"\${PATH:+:\$PATH}"\nexport PATH\n`,
      'utf8'
    );

    const makeLayer = (name: string) => {
      const binDir = path.join(dir, name, 'bin');
      const pluginBinDir = path.join(dir, name, 'plugin-bin');
      fs.mkdirSync(binDir, { recursive: true });
      fs.mkdirSync(pluginBinDir, { recursive: true });
      const envFile = ensureReverseCliEnvFile(binDir, pluginBinDir, 'linux')!;
      return { binDir, pluginBinDir, envFile };
    };

    const outer = makeLayer('outer');
    const mid = makeLayer('mid');
    const inner = makeLayer('inner');

    const env1: Record<string, string | undefined> = { PATH: '/usr/bin:/bin', HOME: dir, BASH_ENV: userEnv };
    applyBashEnvChain(env1, outer.envFile);

    const env2: Record<string, string | undefined> = { ...env1 };
    applyBashEnvChain(env2, mid.envFile);
    expect(env2.FLEETHERD_ORIG_BASH_ENV).toBeUndefined();

    const res2 = runBashLC(env2, 'printf "RAN=%s COUNT=%s\\nPATH=%s\\n" "$USER_ENV_RAN" "$USER_ENV_COUNT" "$PATH"');
    expect(res2.status).toBe(0);
    expect(res2.stdout).toContain('RAN=yes COUNT=1');
    const path2 = res2.stdout.split('\n').find((l) => l.startsWith('PATH='))!.slice(5);
    assertPathOrder(path2, mid.binDir, mid.pluginBinDir, outer.binDir, outer.pluginBinDir, userBin);

    const env3: Record<string, string | undefined> = { ...env2 };
    applyBashEnvChain(env3, inner.envFile);

    const res3 = runBashLC(env3, 'printf "RAN=%s COUNT=%s\\nPATH=%s\\n" "$USER_ENV_RAN" "$USER_ENV_COUNT" "$PATH"');
    expect(res3.status).toBe(0);
    expect(res3.stdout).toContain('RAN=yes COUNT=1');
    const path3 = res3.stdout.split('\n').find((l) => l.startsWith('PATH='))!.slice(5);
    assertPathOrder(path3, inner.binDir, inner.pluginBinDir, mid.binDir, mid.pluginBinDir, outer.binDir, outer.pluginBinDir, userBin);
  });

  it('does not recurse when nested inside a legacy env.sh (with or without user BASH_ENV)', () => {
    for (const withUserEnv of [false, true]) {
      const sub = path.join(dir, withUserEnv ? 'with-user' : 'no-user');
      const outerBin = path.join(sub, 'outer-bin');
      const outerPluginBin = path.join(sub, 'outer-pbin');
      const innerBin = path.join(sub, 'inner-bin');
      const innerPluginBin = path.join(sub, 'inner-pbin');
      for (const d of [outerBin, outerPluginBin, innerBin, innerPluginBin]) {
        fs.mkdirSync(d, { recursive: true });
      }
      const legacyEnv = path.join(sub, 'legacy-env.sh');
      fs.writeFileSync(
        legacyEnv,
        [
          '# Generated by fleetherd for BASH_ENV; do not edit.',
          'if [ -n "${FLEETHERD_ORIG_BASH_ENV:-}" ] && [ -r "${FLEETHERD_ORIG_BASH_ENV}" ]; then',
          '  . "${FLEETHERD_ORIG_BASH_ENV}"',
          'fi',
          `case ":\${PATH:-}:" in *:'${outerPluginBin}':*) ;; *) PATH='${outerPluginBin}'"\${PATH:+:\$PATH}" ;; esac`,
          `case ":\${PATH:-}:" in *:'${outerBin}':*) ;; *) PATH='${outerBin}'"\${PATH:+:\$PATH}" ;; esac`,
          'export PATH',
          '',
        ].join('\n'),
        'utf8'
      );

      const env: Record<string, string | undefined> = { PATH: '/usr/bin:/bin', HOME: sub, BASH_ENV: legacyEnv };
      if (withUserEnv) {
        const userEnv = path.join(sub, 'user-env.sh');
        fs.writeFileSync(userEnv, 'export USER_ENV_RAN=yes\nexport USER_ENV_COUNT=$(( ${USER_ENV_COUNT:-0} + 1 ))\n', 'utf8');
        env.FLEETHERD_ORIG_BASH_ENV = userEnv;
      }

      const innerEnvFile = ensureReverseCliEnvFile(innerBin, innerPluginBin, 'linux')!;
      applyBashEnvChain(env, innerEnvFile);

      const res = runBashLC(env, 'printf "RAN=%s COUNT=%s\\nPATH=%s\\n" "${USER_ENV_RAN:-}" "${USER_ENV_COUNT:-0}" "$PATH"');
      expect(res.status).toBe(0);
      if (withUserEnv) {
        expect(res.stdout).toContain('RAN=yes COUNT=1');
      }
      const gotPath = res.stdout.split('\n').find((l) => l.startsWith('PATH='))!.slice(5);
      assertPathOrder(gotPath, innerBin, innerPluginBin, outerBin, outerPluginBin);
    }
  });
});
