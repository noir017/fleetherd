import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentDef } from '../config/schema.js';
import type { Welcome } from '../remote/connection.js';
import type { RemoteHost } from '../remote/host.js';
import { buildAgentEnv, buildHarnessEnv, buildInputPreview, commandNote, expandHome, prepareRemoteSpawn, prependPath, sessionDirectory, windowsSpawnOptions } from './agent-common.js';
import type { AgentProvision } from './provision.js';
import { shellLaunch } from './shell-run.js';

describe('what a tool row says', () => {
  it('shows what a search looks for, and where', () => {
    expect(buildInputPreview({ path: 'src/login', pattern: 'rateLimit' })).toBe('rateLimit · src/login');
    expect(buildInputPreview({ SearchPath: '/w', Query: 'rateLimit' })).toBe('rateLimit · /w');
    expect(buildInputPreview({ pattern: '*.ts' })).toBe('*.ts');
    expect(buildInputPreview({ path: 'src/login' })).toBe('src/login');
  });

  it('takes what a command is for from the harnesses that ask for it, and from commands only', () => {
    expect(commandNote({ command: 'npx vitest', description: ' Run the tests ' })).toBe('Run the tests');
    expect(commandNote({ CommandLine: 'ls', toolSummary: 'List files', toolAction: 'Listing' })).toBe('List files');
    expect(commandNote({ command: 'ls' })).toBeUndefined();
    expect(commandNote({ title: 'Bug', description: 'An issue body' })).toBeUndefined();
  });
});

describe('buildHarnessEnv', () => {
  it('strips nested Claude session markers but keeps the configured CLI executable', () => {
    const previous = {
      claudeCodeExecutable: process.env.CLAUDE_CODE_EXECUTABLE,
      claudeCodeEntrypoint: process.env.CLAUDE_CODE_ENTRYPOINT,
      claudeCode: process.env.CLAUDECODE,
    };
    process.env.CLAUDE_CODE_EXECUTABLE = '/usr/bin/claude';
    process.env.CLAUDE_CODE_ENTRYPOINT = 'cli';
    process.env.CLAUDECODE = '1';

    try {
      const env = buildHarnessEnv({ id: 'cc', harness: 'claude', args: [], env: {}, permissions: 'auto', options: {} });

      expect(env.CLAUDE_CODE_EXECUTABLE).toBe('/usr/bin/claude');
      expect(env.CLAUDE_CODE_ENTRYPOINT).toBeUndefined();
      expect(env.CLAUDECODE).toBeUndefined();
    } finally {
      if (previous.claudeCodeExecutable === undefined) delete process.env.CLAUDE_CODE_EXECUTABLE;
      else process.env.CLAUDE_CODE_EXECUTABLE = previous.claudeCodeExecutable;
      if (previous.claudeCodeEntrypoint === undefined) delete process.env.CLAUDE_CODE_ENTRYPOINT;
      else process.env.CLAUDE_CODE_ENTRYPOINT = previous.claudeCodeEntrypoint;
      if (previous.claudeCode === undefined) delete process.env.CLAUDECODE;
      else process.env.CLAUDECODE = previous.claudeCode;
    }
  });
});

describe('Windows compatibility helpers', () => {
  it('prependPath preserves Windows Path casing and avoids duplicate keys', () => {
    const env: Record<string, string | undefined> = { Path: 'C:\\Windows\\System32', PATH: 'C:\\Extra' };
    prependPath(env, 'C:\\Users\\u\\.config\\fleetherd\\bin', ';');
    expect(env.Path).toBe('C:\\Users\\u\\.config\\fleetherd\\bin;C:\\Windows\\System32');
    expect('PATH' in env).toBe(false);
  });

  it('windowsSpawnOptions returns empty on POSIX and enables shell only for .cmd/.bat on win32', () => {
    expect(windowsSpawnOptions('codex-acp', {}, 'linux')).toEqual({});
    expect(windowsSpawnOptions('C:\\tools\\app.exe', {}, 'win32')).toEqual({ windowsHide: true });
    expect(windowsSpawnOptions('C:\\tools\\codex-acp.cmd', {}, 'win32')).toEqual({ shell: true, windowsHide: true });

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-win-spawn-'));
    try {
      fs.writeFileSync(path.join(dir, 'codex-acp.CMD'), '@echo off\r\n');
      fs.writeFileSync(path.join(dir, 'opencode.EXE'), '');
      const env = { Path: dir, PATHEXT: '.COM;.EXE;.BAT;.CMD' };
      expect(windowsSpawnOptions('codex-acp', env, 'win32')).toEqual({ shell: true, windowsHide: true });
      expect(windowsSpawnOptions('opencode', env, 'win32')).toEqual({ windowsHide: true });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('expandHome handles both ~/ and ~\\', () => {
    expect(expandHome('~/proj')).toBe(path.join(os.homedir(), 'proj'));
    expect(expandHome('~\\proj')).toBe(path.join(os.homedir(), 'proj'));
  });

  it('shellLaunch uses bash -lc on POSIX and ComSpec on win32', () => {
    expect(shellLaunch('echo hi', 'linux', {})).toEqual({
      command: 'bash',
      args: ['-lc', 'echo hi'],
      detached: true,
    });
    expect(shellLaunch('echo hi', 'win32', { ComSpec: 'C:\\Windows\\System32\\cmd.exe' })).toEqual({
      command: 'C:\\Windows\\System32\\cmd.exe',
      args: ['/d', '/s', '/c', 'echo hi'],
      detached: false,
      windowsHide: true,
    });
  });
});

describe('agent provision dispatch', () => {
  const def = { id: 'cc', harness: 'claude', args: [], env: { HOME: '/home/me/agent' }, permissions: 'auto', options: {} } as AgentDef;

  it('buildAgentEnv runs injected provisions in order with the agent home', () => {
    const seen: string[] = [];
    const make = (name: string): AgentProvision => ({
      name,
      local: (d, home) => {
        seen.push(`${name}:${d.id}:${home}`);
      },
      remote: async () => {},
    });
    buildAgentEnv(def, 'tok', '/tmp/ipc.sock', [make('first'), make('second')]);
    expect(seen).toEqual(['first:cc:/home/me/agent', 'second:cc:/home/me/agent']);
  });

  it('prepareRemoteSpawn runs injected provisions sequentially with the resolved remote home', async () => {
    const seen: string[] = [];
    const welcome: Welcome = { version: '9.0.0', instance: 'i1', home: '/home/me', pid: 1, os: 'linux', arch: 'amd64', resumed: false };
    const host = {
      id: 'myhost',
      ready: async () => welcome,
      mkdirp: async () => {},
      stat: async () => ({ exists: true, dir: true }),
    } as unknown as RemoteHost;
    const remoteDef = { ...def, host: 'myhost', env: { HOME: '~/alt' } } as AgentDef;
    const make = (name: string): AgentProvision => ({
      name,
      local: () => {},
      remote: async (h, d, home, w) => {
        seen.push(`${name}:${h.id}:${d.id}:${home}:${w.instance}`);
      },
    });
    const res = await prepareRemoteSpawn(remoteDef, host, '/home/me/.fleetherd/agents/cc', [make('first'), make('second')]);
    expect(res.cwd).toBe('/home/me/.fleetherd/agents/cc');
    expect(seen).toEqual(['first:myhost:cc:/home/me/alt:i1', 'second:myhost:cc:/home/me/alt:i1']);
  });

  it('prepareRemoteSpawn skips remote disk provisions for connect agents while still resolving cwd', async () => {
    const seen: string[] = [];
    const welcome: Welcome = { version: '9.0.0', instance: 'i1', home: '/home/me', pid: 1, os: 'linux', arch: 'amd64', resumed: false };
    const host = {
      id: 'myhost',
      ready: async () => welcome,
      mkdirp: async () => {},
      stat: async () => ({ exists: true, dir: true }),
    } as unknown as RemoteHost;
    const connectDef = {
      id: 'gwt',
      harness: 'custom',
      host: 'myhost',
      connect: { url: 'tcp://127.0.0.1:7790' },
      args: [],
      env: {},
      permissions: 'auto',
      options: {},
    } as AgentDef;
    const prov: AgentProvision = {
      name: 'managed-skills',
      skills: true,
      local: () => {},
      remote: async () => {
        seen.push('remote-called');
      },
    };
    const res = await prepareRemoteSpawn(connectDef, host, '/home/me/.fleetherd/agents/gwt', [prov]);
    expect(res.welcome).toBe(welcome);
    expect(res.cwd).toBe('/home/me/.fleetherd/agents/gwt');
    expect(seen).toEqual([]);
  });
});

describe('the directory a session starts in', () => {
  const root = fs.realpathSync(os.tmpdir());
  const gone = path.join(root, 'fh-no-such-directory');
  const def = { id: 'cc', harness: 'claude', args: [], env: {}, cwd: root, permissions: 'auto', options: {} } as unknown as AgentDef;
  const kept = (cwd: string | undefined, managed: boolean) => ({ conversationCwd: () => cwd, managedOf: () => (managed ? { pluginId: 'p' } : undefined) });

  it("a person's chosen directory that is gone falls back to the agent's; a plugin's topic does not start", () => {
    expect(sessionDirectory(def, 'k', kept(gone, false))).toEqual({ cwd: root, owned: false });
    expect(() => sessionDirectory(def, 'k', kept(gone, true))).toThrow(/workspace root does not exist: .*fh-no-such-directory/);
    expect(sessionDirectory(def, 'k', kept(root, true))).toEqual({ cwd: root, owned: true });
    expect(() => sessionDirectory(def, 'k', kept(undefined, true))).toThrow(/no directory on record/);
    expect(sessionDirectory(def, 'k', kept(undefined, false))).toEqual({ cwd: root, owned: false });
  });

  it('on a host likewise, where only the spawn can tell', async () => {
    const welcome: Welcome = { version: '9.0.0', instance: 'i1', home: '/home/me', pid: 1, os: 'linux', arch: 'amd64', resumed: false };
    const host = {
      id: 'myhost',
      ready: async () => welcome,
      mkdirp: async () => {},
      stat: async (p: string) => (p === '/work' ? { exists: true, dir: true } : { exists: false }),
    } as unknown as RemoteHost;
    const remote = { ...def, host: 'myhost', cwd: '/work' } as AgentDef;
    expect((await prepareRemoteSpawn(remote, host, '/work/tree', [])).cwd).toBe('/work');
    await expect(prepareRemoteSpawn(remote, host, '/work/tree', [], true)).rejects.toThrow(/workspace root does not exist: \/work\/tree/);
    expect((await prepareRemoteSpawn(remote, host, '/work', [], true)).cwd).toBe('/work');
  });
});
