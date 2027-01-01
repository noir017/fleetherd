import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseConfig, type AgentDef } from '../config/schema.js';
import { buildTask } from '../core/schedule.js';
import { normalizeActionPaths } from '../commands/reverse.js';
import { expandRemoteHome, remoteAgentEnv, remoteAgentHome, remoteAgentRoot } from './agent-common.js';
import { remoteClaudeProjectsDir } from './claude-transcript.js';
import { diffConfig } from './config-reload.js';
import type { HostFiles } from './provision.js';
import { gatewayNamespace, RemoteHosts } from './remote-hosts.js';
import { createBundledSkillProvision } from './skill-link.js';
import type { Welcome } from '../remote/connection.js';
import type { RemoteHost } from '../remote/host.js';
import { workdirScanFrom } from './workdir-scan.js';

/**
 * The daemon's side of agents on remote hosts, short of a connection: config, the namespace, and how
 * paths and environments are worked out for a machine that is not this one. The commands such an
 * agent may run back here are tested with the catalog that defines them (ipc/commands.test.ts); the
 * connection itself is covered end to end against the real fleetherd-remote binary in
 * remote/remote.integration.test.ts.
 */

const cfg = (over: Record<string, unknown> = {}) =>
  parseConfig({
    platforms: { tg: { type: 'telegram', token: 't' } },
    agents: [
      { id: 'cc', harness: 'claude', host: 'box', cwd: '~/work' },
      { id: 'local', harness: 'opencode' },
    ],
    hosts: { box: { ssh: 'me@10.0.0.5:2222' } },
    routing: { default: 'cc' },
    ...over,
  });

const welcome = { version: 'v', instance: 'i', home: '/home/me', pid: 1, os: 'linux', arch: 'arm64', resumed: false };

describe('config: hosts', () => {
  it('accepts agents on a configured host', () => {
    const c = cfg();
    expect(c.hosts?.box?.ssh).toBe('me@10.0.0.5:2222');
    expect(c.agents[0]!.host).toBe('box');
  });

  it('refuses an agent naming a host that is not configured', () => {
    expect(() => cfg({ hosts: {} })).toThrow(/names host \\"box\\", which is not under hosts/);
  });

  it('refuses an ssh destination that would need quoting', () => {
    expect(() => cfg({ hosts: { box: { ssh: 'me@host; rm -rf ~' } } })).toThrow(/user@host/);
    expect(() => cfg({ hosts: { box: { ssh: "me@host'" } } })).toThrow(/user@host/);
  });

  it('refuses an unknown key in a host entry', () => {
    expect(() => cfg({ hosts: { box: { ssh: 'h', port: 22 } } })).toThrow();
  });
});

describe('/reload and hosts', () => {
  it('counts an agent whose host entry changed as changed, so it is respawned', () => {
    const d = diffConfig(cfg(), cfg({ hosts: { box: { ssh: 'me@10.0.0.6' } } }));
    expect(d.agentsChanged).toEqual(['cc']);
    expect(d.sections).toContain('hosts');
  });
});

describe('the shim bridge', () => {
  /** Drive runCli the way a host's cli-open frame does; nothing on the refusal path reads the host. */
  const run = (argv: string[]): { out: string; code?: number } => {
    let out = '';
    let code: number | undefined;
    new RemoteHosts().runCli(
      { argv, cwd: '/', token: 't', env: {}, host: {} as unknown as RemoteHost },
      {
        out: (_fd, d) => {
          out += d.toString();
        },
        exit: (c) => {
          code = c;
        },
      }
    );
    return { out, code };
  };

  it('turns away a command an agent may not run here — the boundary itself, not just the list', () => {
    // If the isBridgedCommand call here is dropped, the run falls through to the CLI and this fails.
    for (const argv of [['start'], ['setup'], ['doctor'], ['status'], ['logs'], ['update'], ['restart']]) {
      const r = run(argv);
      expect(r.code).toBe(2);
      expect(r.out).toContain(`"${argv[0]}" is a gateway administration command`);
      expect(r.out).toMatch(/gateway's own machine/);
      expect(r.out).not.toContain('Did you mean');
    }
    const flag = run(['--migrate-config']);
    expect(flag.code).toBe(2);
    expect(flag.out).toContain('"--migrate-config" is not a command an agent can run here');
  });

  it('points a name that is not a command at the topic or command that is', () => {
    // `history` is a help topic; `agents` is the tail of `task-agents`. Both were typed as
    // commands, and the bare "not a command" sentence left the caller to search.
    expect(run(['history']).out).toContain('`history` is a help topic');
    expect(run(['agents']).out).toContain('Did you mean `task-agents`?');
    const typo = run(['sesions']);
    expect(typo.code).toBe(2);
    expect(typo.out).toContain('Did you mean `sessions`?');
  });

  it('lets the reverse commands, mcp and help through to the CLI', () => {
    // Past the gate the next refusal is about this process not being the CLI — under vitest it is
    // not — which is how we know the command was not turned away here.
    for (const argv of [['task-agents'], ['send-file', 'x'], ['mcp'], ['help']]) {
      expect(run(argv).out).toContain('this gateway is not running as the fleetherd CLI');
    }
  });

  describe('with a native-tools server to serve in-process', () => {
    type Served = Parameters<Parameters<RemoteHosts['serveMcpWith']>[0]>[0];
    const host = { id: 'box', conn: { welcome: { ...welcome, home: '/home/me' } } } as unknown as RemoteHost;
    const runWith = (argv: string[], env: Record<string, string> = {}) => {
      const served: Served[] = [];
      const hosts = new RemoteHosts();
      hosts.serveMcpWith((session) => {
        served.push(session);
        return { write: () => {}, end: () => {}, kill: () => {} };
      });
      let out = '';
      hosts.runCli({ argv, cwd: '/fallback', token: 't', env, host }, { out: (_fd, d) => void (out += d.toString()), exit: () => {} });
      return { served, out };
    };

    it('serves bare `mcp` here, with what a spawned server would have found in its environment', () => {
      const r = runWith(['mcp'], { FLEETHERD_CWD: '/home/me/work', FLEETHERD_IPC_TIMEOUT_MS: '5000' });
      expect(r.served).toHaveLength(1);
      expect(r.served[0]).toMatchObject({ token: 't', cwd: '/home/me/work', home: '/home/me', ipcTimeoutMs: '5000' });
      expect(r.served[0]!.version).toMatch(/^\d+\.\d+\.\d+/);
    });

    it('leaves everything else to the CLI, and still turns away what is not allowed', () => {
      for (const argv of [['mcp', '--help'], ['send-file', 'x']]) {
        const r = runWith(argv);
        expect(r.served).toEqual([]);
        expect(r.out).toContain('this gateway is not running as the fleetherd CLI');
      }
      const r = runWith(['start']);
      expect(r.served).toEqual([]);
      expect(r.out).toContain('"start" is a gateway administration command');
    });
  });
});

describe('gatewayNamespace', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it('is made once and kept, in a shape a host accepts as a directory name', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-ns-'));
    dirs.push(dir);
    const first = gatewayNamespace(dir);
    expect(first).toMatch(/^g[0-9a-f]{12}$/);
    expect(gatewayNamespace(dir)).toBe(first);
    expect(fs.statSync(path.join(dir, 'remote-id')).mode & 0o777).toBe(0o600);
  });
});

describe('remote paths and environment', () => {
  const def = cfg().agents[0]!;

  it('resolves `~` against the host home, and only once it is known', () => {
    expect(expandRemoteHome('~/work', '/home/me')).toBe('/home/me/work');
    expect(expandRemoteHome('~', '/home/me')).toBe('/home/me');
    expect(expandRemoteHome('/abs', '/home/me')).toBe('/abs');
    expect(expandRemoteHome('~/work', undefined)).toBe('~/work');
  });

  it("gives an agent without a cwd a workspace of its own on the host", () => {
    expect(remoteAgentRoot(def, '/home/me')).toBe('/home/me/work');
    expect(remoteAgentRoot({ ...def, cwd: undefined }, '/home/me')).toBe('/home/me/.fleetherd/agents/cc');
  });

  it("sends only the agent's own env block and its token — never this daemon's environment", () => {
    process.env.TC_TEST_SECRET = 's3';
    try {
      const env = remoteAgentEnv({ ...def, env: { API_KEY: '${TC_TEST_SECRET}', HOME: '~/alt' } }, 'tok');
      // The token under its name before 3.0.0 too: the host may run a CLI that old (legacy-name.ts).
      expect(env).toEqual({ API_KEY: 's3', HOME: '~/alt', FLEETHERD_TURN_TOKEN: 'tok', TALKCODE_TURN_TOKEN: 'tok' });
      expect(env.PATH).toBeUndefined();
    } finally {
      delete process.env.TC_TEST_SECRET;
    }
  });

  it('honours an env.HOME override when locating the harness state on the host', () => {
    expect(remoteAgentHome(def, welcome)).toBe('/home/me');
    expect(remoteAgentHome({ ...def, env: { HOME: '~/alt' } }, welcome)).toBe('/home/me/alt');
    expect(remoteClaudeProjectsDir(def, welcome)).toBe('/home/me/.claude/projects');
    expect(remoteClaudeProjectsDir({ ...def, env: { CLAUDE_CONFIG_DIR: '~/cc' } }, welcome)).toBe('/home/me/cc/projects');
  });

  it("lists a remote workspace from the host's entries, with POSIX paths", () => {
    const scan = workdirScanFrom(
      '/home/me/work',
      [
        { name: 'zeta', dir: true },
        { name: 'alpha', dir: true },
        { name: 'notes.md', dir: false },
        { name: '.git', dir: true },
        { name: 'node_modules', dir: true },
      ],
      true
    );
    expect(scan).toEqual({
      ok: true,
      truncated: 0,
      options: [
        { path: '/home/me/work', name: 'work', root: true },
        { path: '/home/me/work/alpha', name: 'alpha' },
        { path: '/home/me/work/zeta', name: 'zeta' },
      ],
    });
  });
});

describe('reverse paths from a remote agent', () => {
  afterEach(() => {
    delete process.env.FLEETHERD_REMOTE_HOME;
  });

  it("resolves `~` against the agent's host home and relative paths against its directory", () => {
    process.env.FLEETHERD_REMOTE_HOME = '/home/me';
    expect(normalizeActionPaths({ kind: 'send-file', path: '~/out.png' }, '/home/me/work')).toMatchObject({ path: '/home/me/out.png' });
    expect(normalizeActionPaths({ kind: 'send-file', path: 'out.png' }, '/home/me/work')).toMatchObject({ path: '/home/me/work/out.png' });
    const file = '0123456789abcdef0123456789abcdef';
    expect(normalizeActionPaths({ kind: 'fetch-file', file, out: '~/in.pdf' }, '/home/me/work')).toMatchObject({ out: '/home/me/in.pdf' });
    expect(normalizeActionPaths({ kind: 'fetch-file', file, out: 'in' }, '/home/me/work')).toMatchObject({ out: '/home/me/work/in' });
    expect(normalizeActionPaths({ kind: 'fetch-file', file }, '/home/me/work')).toEqual({ kind: 'fetch-file', file });
  });
});

describe('scheduled --bash from a remote agent', () => {
  it('records the host, so the command runs where the agent that wrote it runs', () => {
    const built = buildTask(
      { bash: 'make test', at: '+5m' },
      {
        now: Date.UTC(2026, 9, 29, 0, 0),
        id: 't1',
        defaultTz: 'UTC',
        agents: ['cc'],
        from: { key: 'k', platform: 'tg', agent: 'cc', cwd: '/home/me/work', host: 'box' },
        target: { platform: 'tg', address: { channel: 'c' } },
        canOpenTopic: false,
      }
    );
    expect(built.ok && built.task.run).toEqual({ kind: 'bash', command: 'make test', timeoutMs: expect.any(Number), cwd: '/home/me/work', host: 'box' });
  });
});

describe('bundledSkillProvision.remote', () => {
  class FakeHost {
    readonly id = 'myhost';
    readonly writes = new Map<string, string>();
    readonly links = new Map<string, string>();
    readonly swept: string[] = [];
    async writeFile(p: string, data: Uint8Array): Promise<void> {
      this.writes.set(p, Buffer.from(data).toString('utf8'));
    }
    async sweepSkillLinks(dir: string): Promise<string[]> {
      this.swept.push(dir);
      return [];
    }
    async listFiles(dir: string): Promise<string[]> {
      return [...this.writes.keys()].filter((p) => p.startsWith(`${dir}/`)).map((p) => p.slice(dir.length + 1));
    }
    async removePath(p: string): Promise<{ removed: boolean; path: string }> {
      return { removed: this.writes.delete(p), path: p };
    }
    async ensureLink(target: string, link: string): Promise<{ outcome: string; link: string }> {
      this.links.set(link, target);
      return { outcome: 'linked', link };
    }
    async removeLink(link: string): Promise<{ outcome: string; link: string }> {
      return { outcome: 'skipped', link };
    }
  }

  const w: Welcome = { version: '9.0.0', instance: 'i1', home: '/home/me', pid: 1, os: 'linux', arch: 'amd64', resumed: false };
  const base = '/home/me/.fleetherd/remote/9.0.0';
  const custom = { id: 'custom-a', harness: 'custom', command: 'my-agent', host: 'myhost', env: {} } as unknown as AgentDef;
  const claude = { id: 'cc', harness: 'claude', host: 'myhost', env: {} } as unknown as AgentDef;
  const codex = { id: 'cx', harness: 'codex', host: 'myhost', env: {} } as unknown as AgentDef;

  const place = async (provision: ReturnType<typeof createBundledSkillProvision>, host: FakeHost, def: AgentDef): Promise<void> => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await provision.remote(host as unknown as HostFiles, def, '/home/me', w);
    } finally {
      log.mockRestore();
    }
  };

  it('takes away a file an earlier release left in the version directory', async () => {
    const [provision, host] = [createBundledSkillProvision(), new FakeHost()];
    host.writes.set(`${base}/skill-super/references/dropped.md`, 'from a release that had it');
    await place(provision, host, claude);
    expect(host.writes.has(`${base}/skill-super/SKILL.md`)).toBe(true);
    expect(host.writes.has(`${base}/skill-super/references/dropped.md`)).toBe(false);
  });

  it('still writes skill-super files when the first agent on the host has no skill directory', async () => {
    const [provision, host] = [createBundledSkillProvision(), new FakeHost()];
    await place(provision, host, custom);
    expect(host.swept.length).toBeGreaterThan(0);
    expect([...host.writes.keys()].some((p) => p.startsWith(`${base}/skill-super/`))).toBe(false);

    const sweptAfterFirst = host.swept.length;
    await place(provision, host, claude);
    expect(host.writes.has(`${base}/skill-super/SKILL.md`)).toBe(true);
    expect(host.links.get('/home/me/.claude/skills/super')).toBe(`${base}/skill-super`);
    expect(host.swept.length).toBe(sweptAfterFirst);

    host.writes.clear();
    await place(provision, host, codex);
    expect([...host.writes.keys()].some((p) => p.startsWith(`${base}/skill-super/`))).toBe(false);
    expect(host.links.get('/home/me/.agents/skills/super')).toBe(`${base}/skill-super`);
  });

  it('warns and does not mark placed when the bundled skill source directory is missing', async () => {
    const [provision, host] = [createBundledSkillProvision(), new FakeHost()];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const readdir = vi.spyOn(fs, 'readdirSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
    });
    await place(provision, host, claude);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(host.writes.size).toBe(0);
    expect(host.links.size).toBe(0);

    readdir.mockRestore();
    warn.mockRestore();
    await place(provision, host, claude);
    expect(host.writes.has(`${base}/skill-super/SKILL.md`)).toBe(true);
    expect(host.links.get('/home/me/.claude/skills/super')).toBe(`${base}/skill-super`);
  });
});
