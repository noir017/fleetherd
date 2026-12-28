import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { loadConfig } from '../config/load.js';
import {
  buildPlatformEntry,
  resolveExistingPlatforms,
  resolveExistingEntry,
  runSetup,
  type SetupPrompts,
} from './setup.js';

interface PromptScript {
  confirm?: boolean;
  selectByMatch?: Array<[RegExp, string]>;
  inputByMatch?: Array<[RegExp, string]>;
  seenSelectDefaults?: Array<{ message: string; default?: string }>;
}

function makePrompts(script: PromptScript = {}): SetupPrompts {
  return {
    confirm: async () => script.confirm ?? true,
    select: async <T extends string>(opts: {
      message: string;
      choices: ReadonlyArray<{ name: string; value: T }>;
      default?: T;
    }): Promise<T> => {
      script.seenSelectDefaults?.push({ message: opts.message, default: opts.default });
      for (const [re, val] of script.selectByMatch ?? []) {
        if (re.test(opts.message)) return val as T;
      }
      return (opts.default ?? opts.choices[0]!.value) as T;
    },
    input: async (opts) => {
      for (const [re, val] of script.inputByMatch ?? []) {
        if (re.test(opts.message)) return val;
      }
      return opts.default ?? '';
    },
  };
}

describe('commands/setup', () => {
  it('exports runSetup as an async function', () => {
    expect(typeof runSetup).toBe('function');
  });

  it('safely resolves existing platforms', () => {
    expect(resolveExistingPlatforms(undefined)).toEqual({});
    expect(resolveExistingPlatforms({} as Record<string, unknown>)).toEqual({});
    expect(
      resolveExistingPlatforms({
        platforms: { discord: { token: 'abc' } },
      } as Record<string, unknown>)
    ).toEqual({ discord: { token: 'abc' } });
  });

  it('safely resolves existing platform entry', () => {
    const platforms = { discord: { token: 'abc' } };
    expect(resolveExistingEntry(platforms, 'discord')).toEqual({ token: 'abc' });
    expect(resolveExistingEntry(platforms, 'slack')).toEqual({});
  });

  it('builds platform entry with channels and preserves existing fields', () => {
    const entry = buildPlatformEntry(
      'discord',
      { token: 'secret' },
      ['123', '456'],
      { customField: 'preserved' }
    );
    expect(entry).toEqual({
      type: 'discord',
      customField: 'preserved',
      token: 'secret',
      chat: {
        channels: ['123', '456'],
      },
    });
  });

  it('builds platform entry with empty channels when none provided', () => {
    const entry = buildPlatformEntry(
      'telegram',
      { token: 'tg-token' },
      [],
      {}
    );
    expect(entry).toEqual({
      type: 'telegram',
      token: 'tg-token',
    });
  });
});

describe('runSetup save and preservation', () => {
  let dir: string;
  let file: string;
  let savedEnv: Record<string, string | undefined>;
  let logSpy: ReturnType<typeof vi.spyOn>;

  const EXISTING_V1 = [
    '# top-level operator comment',
    'version: 1',
    'locale: en',
    'platforms:',
    '  discord:',
    '    type: discord',
    '    token: ${SETUP_TEST_DISCORD_TOKEN}',
    '    chat:',
    '      channels:',
    '        - c1',
    '      requireMention: true',
    'agents:',
    '  # keep agent comment',
    '  - id: primary',
    '    harness: claude',
    '    model: claude-sonnet',
    '    permissions: ask',
    '    cwd: /tmp/work',
    '  - id: custom-bot',
    '    harness: custom',
    '    command: my-acp-bin',
    '    args:',
    '      - --flag',
    '      - val',
    '    permissions: plan',
    'routing:',
    '  default: primary',
    '  pipeline:',
    '    - when:',
    '        platform: discord',
    '      use:',
    '        agent: custom-bot',
    'session:',
    '  scope: per_thread',
    '  idleTimeoutMs: 120000',
    'access:',
    '  # keep allowlist comment',
    '  allowFrom:',
    '    - discord:123456',
    '    - ${SETUP_TEST_ALLOW_ID}',
    'workdir:',
    '  sort: frecency',
    '',
  ].join('\n');

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-setup-'));
    file = path.join(dir, 'config.yaml');
    savedEnv = {
      FLEETHERD_CONFIG_FILE: process.env.FLEETHERD_CONFIG_FILE,
      SETUP_TEST_DISCORD_TOKEN: process.env.SETUP_TEST_DISCORD_TOKEN,
      SETUP_TEST_ALLOW_ID: process.env.SETUP_TEST_ALLOW_ID,
      LANG: process.env.LANG,
    };
    process.env.FLEETHERD_CONFIG_FILE = file;
    process.env.SETUP_TEST_DISCORD_TOKEN = 'secret-discord-value-9999';
    process.env.SETUP_TEST_ALLOW_ID = 'discord:999999';
    process.env.LANG = 'en_US.UTF-8';
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    logSpy.mockRestore();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('preserves existing agents, routing, allowFrom, scope, comments, and ${VAR} templates when adding a platform with defaults, and creates 0600 .bak', async () => {
    fs.writeFileSync(file, EXISTING_V1, { mode: 0o644 });
    const beforeBytes = fs.readFileSync(file);

    await runSetup(
      makePrompts({
        confirm: true,
        selectByMatch: [[/IM platform/i, 'telegram']],
        inputByMatch: [[/token/i, 'tg-new-token']],
      })
    );

    const backupPath = `${file}.bak`;
    expect(fs.existsSync(backupPath)).toBe(true);
    expect(Buffer.compare(fs.readFileSync(backupPath), beforeBytes)).toBe(0);
    if (process.platform !== 'win32') {
      expect(fs.statSync(backupPath).mode & 0o777).toBe(0o600);
    }

    const afterText = fs.readFileSync(file, 'utf8');
    // Security invariant 4: secrets never expanded on disk or in backup.
    expect(afterText).toContain('${SETUP_TEST_DISCORD_TOKEN}');
    expect(afterText).toContain('${SETUP_TEST_ALLOW_ID}');
    expect(afterText).not.toContain('secret-discord-value-9999');
    expect(afterText).not.toContain('discord:999999');
    expect(fs.readFileSync(backupPath, 'utf8')).not.toContain('secret-discord-value-9999');

    // Comments and unrelated hand-edited fields survive.
    expect(afterText).toContain('# top-level operator comment');
    expect(afterText).toContain('# keep agent comment');
    expect(afterText).toContain('# keep allowlist comment');

    const raw = parse(afterText) as Record<string, unknown>;
    expect(raw.agents).toEqual([
      {
        id: 'primary',
        harness: 'claude',
        model: 'claude-sonnet',
        permissions: 'ask',
        cwd: '/tmp/work',
      },
      {
        id: 'custom-bot',
        harness: 'custom',
        command: 'my-acp-bin',
        args: ['--flag', 'val'],
        permissions: 'plan',
      },
    ]);
    expect(raw.routing).toEqual({
      default: 'primary',
      pipeline: [{ when: { platform: 'discord' }, use: { agent: 'custom-bot' } }],
    });
    expect(raw.session).toEqual({ scope: 'per_thread', idleTimeoutMs: 120000 });
    expect(raw.access).toEqual({ allowFrom: ['discord:123456', '${SETUP_TEST_ALLOW_ID}'] });
    expect(raw.workdir).toEqual({ sort: 'frecency' });

    const loaded = loadConfig();
    expect(Object.keys(loaded.platforms).sort()).toEqual(['discord', 'telegram']);
    expect(loaded.platforms.telegram?.type).toBe('telegram');
    expect(loaded.platforms.discord?.type === 'discord' && loaded.platforms.discord.token).toBe(
      'secret-discord-value-9999'
    );
    expect(loaded.access.allowFrom).toEqual(['discord:123456', 'discord:999999']);
  });

  it('applies explicitly modified scope, allowFrom, and harness on re-run', async () => {
    fs.writeFileSync(file, EXISTING_V1, { mode: 0o600 });

    await runSetup(
      makePrompts({
        confirm: true,
        selectByMatch: [
          [/IM platform/i, 'telegram'],
          [/Session scope/i, 'per_user'],
          [/Agent harness/i, 'codex'],
        ],
        inputByMatch: [
          [/token/i, 'tg-new-token'],
          [/Model/i, 'o3'],
          [/Allowlist/i, 'discord:123456, telegram:42'],
        ],
      })
    );

    const raw = parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    expect(raw.session).toEqual({ scope: 'per_user', idleTimeoutMs: 120000 });
    expect(raw.access).toEqual({ allowFrom: ['discord:123456', 'telegram:42'] });
    expect(raw.agents).toEqual([{ id: 'default', harness: 'codex', model: 'o3' }]);
    expect(raw.routing).toEqual({ default: 'default', pipeline: [] });
    expect(fs.existsSync(`${file}.bak`)).toBe(true);
    expect(Object.keys(loadConfig().platforms).sort()).toEqual(['discord', 'telegram']);
  });

  it('does not write config or backup when user cancels on existing config', async () => {
    fs.writeFileSync(file, EXISTING_V1, { mode: 0o600 });
    const beforeBytes = fs.readFileSync(file);

    await runSetup(makePrompts({ confirm: false }));

    expect(Buffer.compare(fs.readFileSync(file), beforeBytes)).toBe(0);
    expect(fs.existsSync(`${file}.bak`)).toBe(false);
  });

  it('keeps fresh install flow and per_channel default scope without creating .bak', async () => {
    const seenSelectDefaults: Array<{ message: string; default?: string }> = [];

    await runSetup(
      makePrompts({
        seenSelectDefaults,
        inputByMatch: [[/token/i, 'disc-fresh-token']],
      })
    );

    const scopePrompt = seenSelectDefaults.find((s) => /Session scope/i.test(s.message));
    expect(scopePrompt?.default).toBe('per_channel');
    const harnessPrompt = seenSelectDefaults.find((s) => /Agent harness/i.test(s.message));
    expect(harnessPrompt?.default).toBe('claude');

    expect(fs.existsSync(`${file}.bak`)).toBe(false);
    const loaded = loadConfig();
    expect(loaded.session.scope).toBe('per_channel');
    expect(loaded.platforms.discord?.type).toBe('discord');
    expect(loaded.agents[0]?.harness).toBe('claude');
  });

  it('migrates v0 config to v1 while preserving agents, routing, scope, allowFrom, and ${VAR} templates, with 0600 .bak', async () => {
    const v0Yaml = [
      'platform:',
      '  type: discord',
      '  token: ${SETUP_TEST_DISCORD_TOKEN}',
      '  channels:',
      '    - c9',
      'agents:',
      '  - id: primary',
      '    harness: claude',
      '    permissions: ask',
      '  - id: helper',
      '    harness: codex',
      'routing:',
      '  default: primary',
      '  pipeline:',
      '    - when:',
      '        platform: discord',
      '      use:',
      '        agent: helper',
      'session:',
      '  scope: per_thread',
      'access:',
      '  allowFrom:',
      '    - discord:123456',
      '',
    ].join('\n');
    fs.writeFileSync(file, v0Yaml, { mode: 0o644 });
    const beforeBytes = fs.readFileSync(file);

    await runSetup(
      makePrompts({
        confirm: true,
        selectByMatch: [[/IM platform/i, 'telegram']],
        inputByMatch: [[/token/i, 'tg-migrated-token']],
      })
    );

    const backupPath = `${file}.bak`;
    expect(fs.existsSync(backupPath)).toBe(true);
    expect(Buffer.compare(fs.readFileSync(backupPath), beforeBytes)).toBe(0);
    if (process.platform !== 'win32') {
      expect(fs.statSync(backupPath).mode & 0o777).toBe(0o600);
    }

    const afterText = fs.readFileSync(file, 'utf8');
    expect(afterText).toContain('${SETUP_TEST_DISCORD_TOKEN}');
    expect(afterText).not.toContain('secret-discord-value-9999');

    const loaded = loadConfig();
    expect(Object.keys(loaded.platforms).sort()).toEqual(['discord', 'telegram']);
    expect(loaded.agents.map((a) => a.id)).toEqual(['primary', 'helper']);
    expect(loaded.routing.pipeline).toHaveLength(1);
    expect(loaded.session.scope).toBe('per_thread');
    expect(loaded.access.allowFrom).toEqual(['discord:123456']);
  });

  it('refuses to overwrite corrupted YAML and does not leak secrets from the broken file in error output', async () => {
    const brokenYaml = [
      'platforms:',
      '  telegram:',
      '    url: https://user:topsecretpass@proxy.example.com/bot123456:ABCDEF-raw-secret-token',
      '    bad: [unclosed',
      '',
    ].join('\n');
    fs.writeFileSync(file, brokenYaml, { mode: 0o600 });
    const beforeBytes = fs.readFileSync(file);

    let errMsg = '';
    try {
      await runSetup(makePrompts({ confirm: true }));
    } catch (e) {
      errMsg = e instanceof Error ? e.message : String(e);
    }

    expect(errMsg).toMatch(/YAML/i);
    // Security invariant 4: raw secret / credential URL must not leak in error output.
    expect(errMsg).not.toContain('topsecretpass');
    expect(errMsg).not.toContain('ABCDEF-raw-secret-token');
    expect(Buffer.compare(fs.readFileSync(file), beforeBytes)).toBe(0);
    expect(fs.existsSync(`${file}.bak`)).toBe(false);
  });

  it('refuses to overwrite an existing config file that is not a YAML mapping object', async () => {
    const arrayYaml = '- one\n- two\n';
    fs.writeFileSync(file, arrayYaml, { mode: 0o600 });
    const beforeBytes = fs.readFileSync(file);

    await expect(runSetup(makePrompts({ confirm: true }))).rejects.toThrow(/mapping object|配置对象/i);
    expect(Buffer.compare(fs.readFileSync(file), beforeBytes)).toBe(0);
    expect(fs.existsSync(`${file}.bak`)).toBe(false);
  });

  it('refuses to overwrite when existing config path is unreadable', async () => {
    // A directory at configPath() fails readFileSync with EISDIR even when running as root.
    fs.mkdirSync(file);

    await expect(runSetup(makePrompts({ confirm: true }))).rejects.toThrow(/Cannot read|无法读取/i);
    expect(fs.statSync(file).isDirectory()).toBe(true);
    expect(fs.existsSync(`${file}.bak`)).toBe(false);
  });

  it('refuses to overwrite config when creating the .bak backup fails', async () => {
    fs.writeFileSync(file, EXISTING_V1, { mode: 0o600 });
    const beforeBytes = fs.readFileSync(file);
    // Blocking .bak with a directory forces backup write to fail with EISDIR.
    fs.mkdirSync(`${file}.bak`);

    await expect(
      runSetup(
        makePrompts({
          confirm: true,
          selectByMatch: [[/IM platform/i, 'telegram']],
          inputByMatch: [[/token/i, 'tg-new-token']],
        })
      )
    ).rejects.toThrow(/back up|备份/i);

    expect(Buffer.compare(fs.readFileSync(file), beforeBytes)).toBe(0);
  });
});
