import { afterEach, describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configDir, configPath, defaultSocketPath, expandHome, loadConfig, UNRESTRICTED_WARNING } from './load.js';
import { legacyConfigDirNote } from '../legacy-name.js';

/**
 * configPath/configDir resolution precedence: FLEETHERD_CONFIG_FILE (the `--config` flag, plumbed
 * through process.env so the spawned agent's reverse commands resolve the same file) overrides
 * FLEETHERD_CONFIG_DIR, which overrides the ~/.config/fleetherd default.
 */
describe('config path resolution', () => {
  const NAMES = [
    'FLEETHERD_CONFIG_FILE',
    'FLEETHERD_CONFIG_DIR',
    'TALKCODE_CONFIG_FILE',
    'TALKCODE_CONFIG_DIR',
    'HOME',
    'USERPROFILE',
  ] as const;
  const saved = Object.fromEntries(NAMES.map((n) => [n, process.env[n]]));
  const homes: string[] = [];
  afterEach(() => {
    for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true });
    for (const n of NAMES) {
      if (saved[n] === undefined) delete process.env[n];
      else process.env[n] = saved[n];
    }
    vi.restoreAllMocks();
  });
  /** A home of its own: the default depends on what exists under it, and this machine's is live. */
  const freshHome = (): string => {
    for (const n of NAMES) delete process.env[n];
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-home-'));
    homes.push(home);
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    return home;
  };

  it('defaults to ~/.config/fleetherd/config.yaml', () => {
    const home = freshHome();
    expect(configPath()).toBe(path.join(home, '.config', 'fleetherd', 'config.yaml'));
  });

  // 3.0.0 compatibility (legacy-name.ts): a gateway set up as talkcode keeps its config directory
  // where it is — it may be a bind mount, and config.yaml may hold absolute paths into it.
  it('uses ~/.config/talkcode when only that exists, silently — the daemon says so, not every command', () => {
    const home = freshHome();
    fs.mkdirSync(path.join(home, '.config', 'talkcode'), { recursive: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(configDir()).toBe(path.join(home, '.config', 'talkcode'));
    expect(configPath()).toBe(path.join(home, '.config', 'talkcode', 'config.yaml'));
    expect(fs.existsSync(path.join(home, '.config', 'fleetherd'))).toBe(false);
    expect(warn).not.toHaveBeenCalled();
    // What start logs: keep it where it is, and if moving, move the absolute paths with it.
    const note = legacyConfigDirNote(configDir(), home)!;
    expect(note).toMatch(/as it is/);
    expect(note).toMatch(/absolute path/);
    expect(legacyConfigDirNote(path.join(home, '.config', 'fleetherd'), home)).toBeUndefined();
  });

  it('prefers ~/.config/fleetherd once it exists, even with ~/.config/talkcode beside it', () => {
    const home = freshHome();
    fs.mkdirSync(path.join(home, '.config', 'talkcode'), { recursive: true });
    fs.mkdirSync(path.join(home, '.config', 'fleetherd'), { recursive: true });
    expect(configDir()).toBe(path.join(home, '.config', 'fleetherd'));
  });

  it('reads TALKCODE_CONFIG_DIR / TALKCODE_CONFIG_FILE when the FLEETHERD_ ones are unset', () => {
    freshHome();
    process.env.TALKCODE_CONFIG_DIR = '/srv/old';
    expect(configDir()).toBe('/srv/old');
    process.env.FLEETHERD_CONFIG_DIR = '/srv/new';
    expect(configDir()).toBe('/srv/new');
    process.env.TALKCODE_CONFIG_FILE = '/etc/old/c.yaml';
    expect(configPath()).toBe(path.resolve('/etc/old/c.yaml'));
    process.env.FLEETHERD_CONFIG_FILE = '/etc/new/c.yaml';
    expect(configPath()).toBe(path.resolve('/etc/new/c.yaml'));
  });

  // The precedence rules are platform-independent, but the paths they produce are not: configPath
  // joins/resolves with the host separator, and on Windows path.resolve('/etc/x') also gains the
  // current drive letter. So the expectations are built with the same primitives the implementation
  // uses — asserting literal POSIX strings only tested that the suite was running on POSIX.
  it('honors FLEETHERD_CONFIG_DIR', () => {
    delete process.env.FLEETHERD_CONFIG_FILE;
    process.env.FLEETHERD_CONFIG_DIR = '/srv/am';
    expect(configPath()).toBe(path.join('/srv/am', 'config.yaml'));
    expect(defaultSocketPath(undefined, 'linux')).toBe(path.join('/srv/am', 'daemon.sock'));
  });

  it('FLEETHERD_CONFIG_FILE points configPath at the file and configDir at its parent', () => {
    process.env.FLEETHERD_CONFIG_DIR = '/srv/am'; // must be ignored when FILE is set
    process.env.FLEETHERD_CONFIG_FILE = '/etc/fleetherd/discord.yaml';
    const resolved = path.resolve('/etc/fleetherd/discord.yaml');
    expect(configPath()).toBe(resolved);
    expect(configDir()).toBe(path.dirname(resolved));
    // socket sits next to the chosen file (one daemon at a time, so no collision with other configs).
    expect(defaultSocketPath(undefined, 'linux')).toBe(path.join(path.dirname(resolved), 'daemon.sock'));
  });

  it('expands a leading ~ in FLEETHERD_CONFIG_FILE', () => {
    process.env.FLEETHERD_CONFIG_FILE = '~/am/discord.yaml';
    expect(configPath()).toBe(path.join(os.homedir(), 'am', 'discord.yaml'));
  });

  it('expands both ~/ and ~\\ in expandHome', () => {
    expect(expandHome('~/sub/file.yaml')).toBe(path.join(os.homedir(), 'sub/file.yaml'));
    expect(expandHome('~\\sub\\file.yaml')).toBe(path.join(os.homedir(), 'sub\\file.yaml'));
  });

  it('uses a deterministic per-directory Windows named pipe on win32', () => {
    const a = defaultSocketPath('C:\\Users\\Alice\\.config\\fleetherd', 'win32');
    const b = defaultSocketPath('c:\\users\\alice\\.config\\fleetherd', 'win32');
    const c = defaultSocketPath('C:\\Users\\Bob\\.config\\fleetherd', 'win32');
    expect(a).toMatch(/^\\\\\.\\pipe\\fleetherd-[0-9a-f]{16}$/);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });
});

describe('loadConfig unknown config fields', () => {
  const origEnv = { ...process.env };
  const dirs: string[] = [];

  const restoreEnv = (): void => {
    for (const k of Object.keys(process.env)) if (!(k in origEnv)) delete process.env[k];
    Object.assign(process.env, origEnv);
  };

  const makeCfgDir = (yaml: string, files?: Record<string, string>): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-unknown-cfg-'));
    dirs.push(dir);
    fs.writeFileSync(path.join(dir, 'config.yaml'), yaml);
    for (const [name, content] of Object.entries(files ?? {})) {
      fs.writeFileSync(path.join(dir, name), content);
    }
    delete process.env.FLEETHERD_CONFIG_FILE;
    delete process.env.FLEETHERD_LOCALE;
    process.env.FLEETHERD_CONFIG_DIR = dir;
    return dir;
  };

  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
    restoreEnv();
    vi.restoreAllMocks();
  });

  it('warns item-by-item on unknown fields with suggestions or valid keys, keeps startup succeeding and never leaks values', () => {
    makeCfgDir(
      [
        'version: 1',
        'sesion:',
        '  scope: per_channel',
        'extraTopFlag: literal-top-secret-value',
        'platforms:',
        '  web:',
        '    type: webui',
        '    token: web-login-secret',
        '    portt: 18787',
        '    botToken: ${TEST_UNKNOWN_SECRET}',
        '    chat:',
        '      requireMentions: false',
        '  tg:',
        '    type: telegram',
        '    token: tg-bot-token',
        '    intents: 513',
        'agents:',
        '  - id: cc',
        '    harness: claude',
        '    permission: ask',
        'routing:',
        '  default: cc',
        '  pipelne: []',
        '  pipeline:',
        '    - when:',
        '        chanelId: "123"',
        '      use:',
        '        agent: cc',
        'session:',
        '  scop: per_user',
        'access:',
        '  allowfrom:',
        '    - "web:secret-user-id"',
      ].join('\n'),
      { '.env': 'TEST_UNKNOWN_SECRET=expanded-secret-value-9999\n' }
    );

    const warns: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((msg: string) => {
      warns.push(String(msg));
    });

    const cfg = loadConfig();

    // Effective config and permission defaults are unchanged.
    expect(cfg.agents[0]?.permissions).toBeUndefined();
    expect(cfg.access.allowFrom).toEqual([]);
    expect(cfg.session.scope).toBe('per_thread');

    // Empty allowlist warning is preserved.
    expect(warns).toContain(UNRESTRICTED_WARNING);

    // Every unknown field is warned individually with full path and hint.
    const unknownWarns = warns.filter((w) => w !== UNRESTRICTED_WARNING);
    expect(unknownWarns.some((w) => w.includes('sesion') && w.includes('session'))).toBe(true);
    expect(unknownWarns.some((w) => w.includes('extraTopFlag') && w.includes('platforms') && w.includes('agents'))).toBe(true);
    expect(unknownWarns.some((w) => w.includes('platforms.web.portt') && w.includes('port'))).toBe(true);
    expect(unknownWarns.some((w) => w.includes('platforms.web.botToken') && w.includes('token') && w.includes('port'))).toBe(true);
    expect(unknownWarns.some((w) => w.includes('platforms.web.chat.requireMentions') && w.includes('requireMention'))).toBe(true);
    expect(unknownWarns.some((w) => w.includes('platforms.tg.intents') && w.includes('token') && w.includes('chat'))).toBe(true);
    expect(unknownWarns.some((w) => w.includes('agents[0].permission') && w.includes('permissions'))).toBe(true);
    expect(unknownWarns.some((w) => w.includes('routing.pipelne') && w.includes('pipeline'))).toBe(true);
    expect(unknownWarns.some((w) => w.includes('routing.pipeline[0].when.chanelId') && w.includes('channelId'))).toBe(true);
    expect(unknownWarns.some((w) => w.includes('session.scop') && w.includes('scope'))).toBe(true);
    expect(unknownWarns.some((w) => w.includes('access.allowfrom') && w.includes('allowFrom'))).toBe(true);
    expect(unknownWarns).toHaveLength(11);

    // Security invariant 4: no field values, expanded secrets, or raw config dumps in warnings.
    const joined = warns.join('\n');
    expect(joined).not.toContain('expanded-secret-value-9999');
    expect(joined).not.toContain('literal-top-secret-value');
    expect(joined).not.toContain('web-login-secret');
    expect(joined).not.toContain('tg-bot-token');
    expect(joined).not.toContain('web:secret-user-id');
  });

  it('localizes unknown-field warnings in zh-CN when locale is zh-CN', () => {
    makeCfgDir(
      [
        'version: 1',
        'locale: zh-CN',
        'sesion: {}',
        'mysteryKey: value-never-shown',
        'platforms:',
        '  web:',
        '    type: webui',
        '    token: test-token',
        'agents:',
        '  - id: cc',
        '    harness: claude',
        'routing:',
        '  default: cc',
        'access:',
        '  allowFrom: ["web:owner"]',
      ].join('\n')
    );

    const warns: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((msg: string) => {
      warns.push(String(msg));
    });

    loadConfig();

    expect(warns.some((w) => w.includes('sesion') && w.includes('session') && w.includes('未生效'))).toBe(true);
    expect(warns.some((w) => w.includes('mysteryKey') && w.includes('该层合法字段'))).toBe(true);
    expect(warns.join('\n')).not.toContain('value-never-shown');
  });

  it('starts cleanly with a legacy review: block and logs a single removal notice without leaking secrets', () => {
    makeCfgDir(
      [
        'version: 1',
        'review:',
        '  agent: cc',
        '  model: some-model',
        '  api:',
        '    url: http://example.invalid/v1',
        '    key: super-secret-review-key',
        '    model: some-api-model',
        'platforms:',
        '  web:',
        '    type: webui',
        '    token: test-token',
        'agents:',
        '  - id: cc',
        '    harness: claude',
        'routing:',
        '  default: cc',
        'access:',
        '  allowFrom: ["web:owner"]',
      ].join('\n')
    );

    const warns: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((msg: string) => {
      warns.push(String(msg));
    });

    const cfg = loadConfig();
    expect(cfg.routing.default).toBe('cc');
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain('review');
    expect(warns[0]).toContain('removed');
    expect(warns[0]).not.toContain('super-secret-review-key');

    // Also verify zh-CN notice.
    makeCfgDir(
      [
        'version: 1',
        'locale: zh-CN',
        'review:',
        '  agent: cc',
        'platforms:',
        '  web:',
        '    type: webui',
        '    token: test-token',
        'agents:',
        '  - id: cc',
        '    harness: claude',
        'routing:',
        '  default: cc',
        'access:',
        '  allowFrom: ["web:owner"]',
      ].join('\n')
    );
    const zhWarns: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((msg: string) => {
      zhWarns.push(String(msg));
    });
    loadConfig();
    expect(zhWarns).toHaveLength(1);
    expect(zhWarns[0]).toContain('review');
    expect(zhWarns[0]).toContain('已移除');
  });

  it('does not false-positive on dynamic keys, defaults, migrated v0 configs, or merged pods', () => {
    // 1. Dynamic keys + merged pod agents
    makeCfgDir(
      [
        'platforms:',
        '  my-web-1:',
        '    type: webui',
        '    token: test-token',
        '    plugins:',
        '      - path: /opt/sample-plugin',
        '        config:',
        '          arbitraryPluginOption: true',
        'hosts:',
        '  buildbox:',
        '    ssh: user@192.0.2.10',
        'podModels:',
        '  oc@buildbox: model-x',
        'podPermissions:',
        '  oc@buildbox: ask',
        'agents:',
        '  - id: cc',
        '    harness: claude',
        '    env:',
        '      CUSTOM_ENV_KEY: some-val',
        '    options:',
        '      fast: false',
        '  - id: remote-conn',
        '    harness: custom',
        '    connect:',
        '      url: tcp://127.0.0.1:9999',
        '      meta:',
        '        arbitraryMetaKey: 42',
        'routing:',
        '  default: oc@buildbox',
        'access:',
        '  allowFrom: ["my-web-1:owner"]',
      ].join('\n'),
      {
        'pods.json': JSON.stringify({
          buildbox: {
            source: 'file',
            at: '2026-12-27T00:00:00Z',
            agents: [{ id: 'oc', harness: 'opencode', model: 'base-model' }],
          },
        }),
      }
    );

    const warns: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((msg: string) => {
      warns.push(String(msg));
    });

    const cfg = loadConfig();
    expect(cfg.agents.map((a) => a.id)).toEqual(['cc', 'remote-conn', 'oc@buildbox']);
    expect(warns).toEqual([]);

    // 2. Migrated v0 config
    makeCfgDir(
      [
        'platform:',
        '  type: discord',
        '  token: discord-token',
        'agents:',
        '  - id: cc',
        '    harness: claude',
        'routing:',
        '  default: cc',
        'access:',
        '  allowFrom: ["discord:123"]',
      ].join('\n')
    );

    const v0Warns: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((msg: string) => {
      v0Warns.push(String(msg));
    });

    loadConfig();
    // Only the legacy migration warning should appear, no unknown-field warnings.
    expect(v0Warns).toHaveLength(1);
    expect(v0Warns[0]).toContain('old single-platform format');
  });

  it('keeps existing strict validation errors failing at load', () => {
    makeCfgDir(
      [
        'version: 1',
        'platforms:',
        '  web:',
        '    type: webui',
        '    token: test-token',
        'agents:',
        '  - id: cc',
        '    harness: claude',
        '    hooks:',
        '      badHook: echo hi',
        'routing:',
        '  default: cc',
      ].join('\n')
    );

    expect(() => loadConfig()).toThrow(/config validation failed/);
  });

  it('keeps loading when an old config still lists fleetherd api-agent, and logs one warning per entry', () => {
    makeCfgDir(
      [
        'version: 1',
        'platforms:',
        '  web:',
        '    type: webui',
        '    token: test-token',
        'agents:',
        '  - id: agapi',
        '    harness: custom',
        '    command: fleetherd',
        '    args: [api-agent, antigravity]',
        '  - id: legacy-mb',
        '    harness: custom',
        '    command: /usr/local/bin/talkcode',
        '    args: [api-agent, mailbox]',
        '  - id: custom-ok',
        '    harness: custom',
        '    command: my-acp-agent',
        '    args: [api-agent]',
        'routing:',
        '  default: custom-ok',
        'access:',
        '  allowFrom: ["web:user"]',
      ].join('\n')
    );

    const warns: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((msg: string) => {
      warns.push(String(msg));
    });

    const cfg = loadConfig();
    expect(cfg.agents.map((a) => a.id)).toEqual(['agapi', 'legacy-mb', 'custom-ok']);
    expect(warns).toHaveLength(2);
    expect(warns[0]).toContain('agapi');
    expect(warns[0]).toContain('removed');
    expect(warns[1]).toContain('legacy-mb');
    expect(warns[1]).toContain('removed');
  });

  it('loads config when mcp.callers[].tools still lists removed iterate, logs a warning, and rejects unknown tools', () => {
    makeCfgDir(
      [
        'version: 1',
        'platforms:',
        '  web:',
        '    type: webui',
        '    token: test-token',
        'agents:',
        '  - id: cc',
        '    harness: claude',
        'routing:',
        '  default: cc',
        'access:',
        '  allowFrom: ["web:user"]',
        'mcp:',
        '  callers:',
        '    - name: gwt',
        '      tokenEnv: MCP_TOK',
        '      trusted: true',
        '      tools: [skills, iterate, plugins]',
      ].join('\n')
    );

    const warns: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((msg: string) => {
      warns.push(String(msg));
    });

    const cfg = loadConfig();
    expect(cfg.mcp?.callers[0]?.tools).toEqual(['skills', 'plugins']);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain('iterate');
    expect(warns[0]).toContain('removed');

    // Top-level `iterate:` is also accepted with a one-line removal notice.
    makeCfgDir(
      [
        'version: 1',
        'platforms:',
        '  web:',
        '    type: webui',
        '    token: test-token',
        'agents:',
        '  - id: cc',
        '    harness: claude',
        'routing:',
        '  default: cc',
        'access:',
        '  allowFrom: ["web:user"]',
        'iterate:',
        '  work:',
        '    agent: cc',
      ].join('\n')
    );
    warns.length = 0;
    const cfgLegacy = loadConfig();
    expect(cfgLegacy.routing.default).toBe('cc');
    expect(warns.some((w) => w.includes('iterate') && w.includes('removed'))).toBe(true);

    makeCfgDir(
      [
        'version: 1',
        'platforms:',
        '  web:',
        '    type: webui',
        '    token: test-token',
        'agents:',
        '  - id: cc',
        '    harness: claude',
        'routing:',
        '  default: cc',
        'access:',
        '  allowFrom: ["web:user"]',
        'mcp:',
        '  callers:',
        '    - name: gwt',
        '      tokenEnv: MCP_TOK',
        '      tools: [skills, nonexistent]',
      ].join('\n')
    );
    expect(() => loadConfig()).toThrow(/config validation failed/);
  });
});
