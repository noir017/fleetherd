import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildCleanTestEnv, stripAgentEnv } from './agent-env.test-helpers.js';

describe('stripAgentEnv', () => {
  it('removes both spellings of the agent variables and keeps everything else', () => {
    const env: NodeJS.ProcessEnv = {
      FLEETHERD_TURN_TOKEN: 't',
      FLEETHERD_SOCKET: '/s',
      TALKCODE_REMOTE_SOCK: '/r',
      PATH: '/bin',
      MY_FLEETHERD_NOTE: 'kept',
    };
    expect(stripAgentEnv(env).sort()).toEqual(['FLEETHERD_SOCKET', 'FLEETHERD_TURN_TOKEN', 'TALKCODE_REMOTE_SOCK']);
    expect(env).toEqual({ PATH: '/bin', MY_FLEETHERD_NOTE: 'kept' });
  });

  it('removes BASH_ENV and strips gateway command directories from PATH while keeping system bins', () => {
    const env: NodeJS.ProcessEnv = {
      HOME: '/home/tester',
      BASH_ENV: '/home/tester/.fleetherd/remote/run/gw-live/env.sh',
      FLEETHERD_CONFIG_DIR: '/srv/custom-cfg',
      FLEETHERD_REMOTE_CLI: '/opt/host-cli/fleetherd',
      FLEETHERD_REMOTE_SOCK: '/var/run/gw-sock/daemon.sock',
      PATH: [
        '/home/tester/.fleetherd/remote/run/gw-live/bin',
        '/home/tester/.fleetherd/remote/r123456/bin',
        '/home/tester/.talkcode/remote/run/old-gw/bin',
        '/home/tester/.config/fleetherd/plugin-bin',
        '/home/tester/.config/fleetherd/bin',
        '/srv/custom-cfg/plugin-bin',
        '/opt/host-cli',
        '/var/run/gw-sock/bin',
        '/home/tester/.local/bin',
        '/usr/local/bin',
        '/usr/bin',
        '/bin',
      ].join(path.delimiter),
    };
    const removed = stripAgentEnv(env);
    expect(removed).toContain('BASH_ENV');
    expect(env.BASH_ENV).toBeUndefined();
    expect(env.PATH).toBe(['/home/tester/.local/bin', '/usr/local/bin', '/usr/bin', '/bin'].join(path.delimiter));
  });

  it('does not strip user ~/bin when BASH_ENV points to a dotfile in HOME', () => {
    const env: NodeJS.ProcessEnv = {
      HOME: '/home/tester',
      BASH_ENV: '/home/tester/.bashrc',
      PATH: ['/home/tester/bin', '/usr/bin', '/bin'].join(path.delimiter),
    };
    stripAgentEnv(env);
    expect(env.BASH_ENV).toBeUndefined();
    expect(env.PATH).toBe(['/home/tester/bin', '/usr/bin', '/bin'].join(path.delimiter));
  });

  it('prevents bash from re-injecting a live gateway iterations shim via BASH_ENV or PATH', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-env-repro-'));
    try {
      const liveRunDir = path.join(tmp, '.fleetherd', 'remote', 'run', 'live-gw');
      const liveBinDir = path.join(liveRunDir, 'bin');
      const liveEnvFile = path.join(liveRunDir, 'env.sh');
      const testBinDir = path.join(tmp, 'test-gw', 'plugin-bin');
      fs.mkdirSync(liveBinDir, { recursive: true });
      fs.mkdirSync(testBinDir, { recursive: true });

      const liveShim = path.join(liveBinDir, 'iterations');
      fs.writeFileSync(liveShim, '#!/bin/sh\necho "LIVE_GATEWAY_CALLED" >&2\nexit 42\n', { mode: 0o755 });
      fs.writeFileSync(
        liveEnvFile,
        `case ":\${PATH:-}:" in *:"${liveBinDir}":*) ;; *) PATH="${liveBinDir}\${PATH:+:\$PATH}" ;; esac\nexport PATH\n`,
        { mode: 0o644 }
      );

      const testShim = path.join(testBinDir, 'iterations');
      fs.writeFileSync(testShim, '#!/bin/sh\necho "TEST_GATEWAY_OK"\n', { mode: 0o755 });

      const pollutedEnv: NodeJS.ProcessEnv = {
        ...process.env,
        PATH: `${liveBinDir}${path.delimiter}${process.env.PATH ?? '/usr/bin:/bin'}`,
        BASH_ENV: liveEnvFile,
        FLEETHERD_TURN_TOKEN: 'live-tok',
      };

      // Even if PATH were cleaned without removing BASH_ENV, bash re-prepends liveBinDir and fails.
      expect(() =>
        execFileSync('bash', ['-c', 'iterations'], {
          env: { ...pollutedEnv, PATH: `${testBinDir}${path.delimiter}/usr/bin${path.delimiter}/bin` },
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      ).toThrow(/LIVE_GATEWAY_CALLED/);

      // With buildCleanTestEnv, both PATH and BASH_ENV are cleaned so the test gateway's shim wins.
      const cleaned = buildCleanTestEnv(pollutedEnv);
      expect(cleaned.BASH_ENV).toBeUndefined();
      expect(cleaned.FLEETHERD_TURN_TOKEN).toBeUndefined();
      const out = execFileSync('bash', ['-c', 'iterations'], {
        env: { ...cleaned, PATH: `${testBinDir}${path.delimiter}${cleaned.PATH ?? ''}` },
        encoding: 'utf8',
      });
      expect(out.trim()).toBe('TEST_GATEWAY_OK');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('has already run for this worker: no agent turn token, socket, or BASH_ENV reaches a test', () => {
    for (const prefix of ['FLEETHERD_', 'TALKCODE_']) {
      for (const name of ['TURN_TOKEN', 'SOCKET', 'REMOTE_SOCK', 'REMOTE_CLI']) {
        expect(process.env[`${prefix}${name}`]).toBeUndefined();
      }
    }
    expect(process.env.BASH_ENV).toBeUndefined();
  });
});
