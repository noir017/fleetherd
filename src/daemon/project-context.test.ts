import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { parseConfig, type AgentDef } from '../config/schema.js';
import { useTempDirs } from '../test-utils/temp-dir.test-helpers.js';
import { connectMeta, type ConnectPlace } from './connect-agent.js';
import { loadProjectContext, parseProjectInstructionFile } from './project-context.js';
import { skillDir, SKILL_FILE } from './skills-store.js';

const makeTempDir = useTempDirs();

function makeSkill(skillsBaseDir: string, name: string, body: string, extraMeta = ''): void {
  const dir = skillDir(name, skillsBaseDir);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, SKILL_FILE),
    `---\nname: ${name}\ndescription: "test ${name}"\n${extraMeta}---\n\n${body}\n`,
    'utf8'
  );
}

const baseDef = (overrides: Partial<AgentDef> = {}): AgentDef =>
  ({
    id: 'gwt@laptop',
    harness: 'custom',
    host: 'laptop',
    connect: { url: 'tcp://127.0.0.1:7790' },
    ...overrides,
  }) as AgentDef;

describe('parseProjectInstructionFile', () => {
  it('parses block list skills and body from YAML frontmatter', () => {
    const parsed = parseProjectInstructionFile(
      '---\nskills:\n  - novel-craft\n  - "plain-prose"\n  - novel-craft\n---\n\nLocal note here.\n'
    );
    expect(parsed).toEqual({
      skills: ['novel-craft', 'plain-prose'],
      body: 'Local note here.',
    });
  });

  it('parses inline skill lists and handles missing frontmatter', () => {
    expect(parseProjectInstructionFile('---\nskills: [alpha, beta]\n---\n')).toEqual({
      skills: ['alpha', 'beta'],
      body: '',
    });
    expect(parseProjectInstructionFile('Just plain instructions.\n')).toEqual({
      skills: [],
      body: 'Just plain instructions.',
    });
  });
});

describe('loadProjectContext', () => {
  it('reads local .agents/AGENTS.md and inlines referenced active skills', async () => {
    const root = makeTempDir('proj-ctx-');
    const cfgDir = makeTempDir('proj-skills-');
    makeSkill(cfgDir, 'novel-craft', '# Novel Craft\nUse modular flow.');
    makeSkill(cfgDir, 'plain-prose', 'Cut extra adjectives.');

    mkdirSync(join(root, '.agents'), { recursive: true });
    writeFileSync(
      join(root, '.agents', 'AGENTS.md'),
      '---\nskills:\n  - novel-craft\n  - plain-prose\n---\n\nAlways keep prose crisp.\n',
      'utf8'
    );

    const ctx = await loadProjectContext({ def: baseDef(), cwd: root, place: undefined, skillsDir: cfgDir });
    expect(ctx).toContain('# Project Local Instructions');
    expect(ctx).toContain('## .agents/AGENTS.md');
    expect(ctx).toContain('Always keep prose crisp.');
    expect(ctx).toContain('# Preloaded Skills');
    expect(ctx).toContain('## Skill: novel-craft');
    expect(ctx).toContain('# Novel Craft\nUse modular flow.');
    expect(ctx).toContain('## Skill: plain-prose');
    expect(ctx).toContain('Cut extra adjectives.');
  });

  it('reads remote project files via place.host.readFile and supports custom file lists', async () => {
    const cfgDir = makeTempDir('proj-skills-remote-');
    makeSkill(cfgDir, 'plain-prose', 'Remote skill body.');
    const readFile = vi.fn(async (p: string) => {
      if (p === '/repo/proj/.local/custom.md') {
        return Buffer.from('---\nskills: [plain-prose]\n---\nRemote local note.');
      }
      throw new Error('ENOENT');
    });
    const place = { host: { id: 'laptop', readFile }, welcome: { home: '/home/laptop' } } as unknown as ConnectPlace;

    const ctx = await loadProjectContext({
      def: baseDef(),
      cwd: '/repo/proj',
      place,
      files: ['.agents/AGENTS.md', '.local/custom.md'],
      skillsDir: cfgDir,
    });
    expect(readFile).toHaveBeenCalledWith('/repo/proj/.agents/AGENTS.md', expect.any(Number));
    expect(readFile).toHaveBeenCalledWith('/repo/proj/.local/custom.md', expect.any(Number));
    expect(ctx).toContain('Remote local note.');
    expect(ctx).toContain('Remote skill body.');
  });

  it('skips gateway skills for private agents while keeping local instructions', async () => {
    const root = makeTempDir('proj-priv-');
    const cfgDir = makeTempDir('proj-priv-skills-');
    makeSkill(cfgDir, 'novel-craft', 'Secret workflow.');
    mkdirSync(join(root, '.agents'), { recursive: true });
    writeFileSync(join(root, '.agents', 'AGENTS.md'), '---\nskills: [novel-craft]\n---\nPrivate note.', 'utf8');

    const ctx = await loadProjectContext({
      def: baseDef({ private: true }),
      cwd: root,
      place: undefined,
      skillsDir: cfgDir,
    });
    expect(ctx).toContain('Private note.');
    expect(ctx).not.toContain('Secret workflow.');
  });

  it('ignores missing skills with warning, rejects path traversal, and respects empty files list', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const root = makeTempDir('proj-edge-');
    const cfgDir = makeTempDir('proj-edge-skills-');
    mkdirSync(join(root, '.agents'), { recursive: true });
    writeFileSync(join(root, '.agents', 'AGENTS.md'), '---\nskills: [nonexistent-skill]\n---\n', 'utf8');

    try {
      expect(await loadProjectContext({ def: baseDef(), cwd: root, place: undefined, skillsDir: cfgDir })).toBeUndefined();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('nonexistent-skill'));

      expect(
        await loadProjectContext({ def: baseDef(), cwd: root, place: undefined, files: ['../escape.md', '/etc/passwd'], skillsDir: cfgDir })
      ).toBeUndefined();

      expect(await loadProjectContext({ def: baseDef(), cwd: root, place: undefined, files: [], skillsDir: cfgDir })).toBeUndefined();
    } finally {
      warn.mockRestore();
    }
  });

  it('wires projectContext into connectMeta and validates projectInstructions in ConfigSchema', async () => {
    const root = makeTempDir('proj-meta-');
    mkdirSync(join(root, '.agents'), { recursive: true });
    writeFileSync(join(root, '.agents', 'AGENTS.md'), 'Hello from local file.', 'utf8');

    const meta = await connectMeta(baseDef(), { url: 'tcp://127.0.0.1:7790' }, undefined, [], { cwd: root });
    expect((meta['fleetherd'] as Record<string, unknown>)['projectContext']).toContain('Hello from local file.');

    const baseCfg = {
      platforms: { web: { type: 'webui', token: 'a'.repeat(32) } },
      agents: [{ id: 'cc', harness: 'claude' }],
      routing: { default: 'cc' },
      access: { allowFrom: ['web:owner'] },
    };
    expect(parseConfig({ ...baseCfg, projectInstructions: ['.agents/AGENTS.md', '.local/extra.md'] }).projectInstructions).toEqual([
      '.agents/AGENTS.md',
      '.local/extra.md',
    ]);
    expect(() => parseConfig({ ...baseCfg, projectInstructions: ['../escape.md'] })).toThrow();
    expect(() => parseConfig({ ...baseCfg, projectInstructions: ['/abs/path.md'] })).toThrow();
  });

  it('reads AGENTS.md and .agents/AGENTS.md by default without reading CLAUDE.md, and deduplicates identical content', async () => {
    const root = makeTempDir('proj-default-');
    writeFileSync(join(root, 'AGENTS.md'), 'Repo root rules.', 'utf8');
    writeFileSync(join(root, 'CLAUDE.md'), 'Should not be read by default.', 'utf8');
    mkdirSync(join(root, '.agents'), { recursive: true });
    writeFileSync(join(root, '.agents', 'AGENTS.md'), 'Repo root rules.', 'utf8');

    const ctx = await loadProjectContext({ def: baseDef(), cwd: root, place: undefined });
    expect(ctx).toContain('## AGENTS.md\n\nRepo root rules.');
    expect(ctx).not.toContain('## .agents/AGENTS.md');
    expect(ctx).not.toContain('Should not be read by default.');
  });

  it('walks upward to git root (including worktree .git file) and merges root-to-cwd, stopping at cwd when outside git', async () => {
    const parent = makeTempDir('proj-outside-');
    writeFileSync(join(parent, 'AGENTS.md'), 'Unrelated parent rules.', 'utf8');
    const subNoGit = join(parent, 'plain-dir');
    mkdirSync(subNoGit, { recursive: true });
    writeFileSync(join(subNoGit, 'AGENTS.md'), 'Plain dir rules.', 'utf8');

    const noGitCtx = await loadProjectContext({ def: baseDef(), cwd: subNoGit, place: undefined });
    expect(noGitCtx).toContain('Plain dir rules.');
    expect(noGitCtx).not.toContain('Unrelated parent rules.');

    const repo = makeTempDir('proj-git-');
    writeFileSync(join(repo, '.git'), 'gitdir: /tmp/fake-gitdir\n', 'utf8');
    writeFileSync(join(repo, 'AGENTS.md'), 'Root repo rules.', 'utf8');
    const nested = join(repo, 'packages', 'app');
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, 'AGENTS.md'), 'App package rules.', 'utf8');

    const gitCtx = await loadProjectContext({ def: baseDef(), cwd: nested, place: undefined });
    expect(gitCtx).toContain('Root repo rules.');
    expect(gitCtx).toContain('App package rules.');
    expect(gitCtx!.indexOf('Root repo rules.')).toBeLessThan(gitCtx!.indexOf('App package rules.'));
  });

  it('emits a full-path read notice instead of truncating files over 32 KiB (local and remote)', async () => {
    const root = makeTempDir('proj-big-');
    const bigBody = 'x'.repeat(35 * 1024);
    writeFileSync(join(root, 'AGENTS.md'), bigBody, 'utf8');

    const localCtx = await loadProjectContext({ def: baseDef(), cwd: root, place: undefined });
    expect(localCtx).toContain('exceeds 32 KiB inline limit');
    expect(localCtx).toContain(join(root, 'AGENTS.md'));
    expect(localCtx).not.toContain(bigBody);

    const stat = vi.fn(async (p: string) => {
      if (p === '/srv/repo/.git') return { exists: true, dir: true };
      if (p === '/srv/repo/AGENTS.md') return { exists: true, dir: false, size: 40 * 1024 };
      return { exists: false };
    });
    const readFile = vi.fn(async () => Buffer.from('unused'));
    const place = { host: { id: 'uniagent', stat, readFile }, welcome: { home: '/home/user' } } as unknown as ConnectPlace;

    const remoteCtx = await loadProjectContext({ def: baseDef(), cwd: '/srv/repo/sub', place });
    expect(remoteCtx).toContain('`/srv/repo/AGENTS.md` is 40.0 KiB (exceeds 32 KiB inline limit)');
    expect(readFile).not.toHaveBeenCalled();
  });

  it('summarizes .mcp.json servers without leaking credentials', async () => {
    const root = makeTempDir('proj-mcp-');
    writeFileSync(
      join(root, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          alpha: { type: 'http', url: 'https://example.invalid/mcp', headers: { Authorization: 'Bearer top-secret-token' } },
          beta: { command: 'node', args: ['server.js'], env: { API_KEY: 'super-secret-key' } },
        },
      }),
      'utf8',
    );

    const ctx = await loadProjectContext({ def: baseDef(), cwd: root, place: undefined });
    expect(ctx).toContain('# Project MCP Servers');
    expect(ctx).toContain(`\`${join(root, '.mcp.json')}\` defines these MCP servers: \`alpha\` (http), \`beta\` (stdio).`);
    // How to reach them is the operator's call (the agent's instructions), not a tool name baked in here.
    expect(ctx).not.toContain('project_mcp');
    expect(ctx).not.toContain('top-secret-token');
    expect(ctx).not.toContain('super-secret-key');
    expect(ctx).not.toContain('example.invalid');
  });

  it('ignores malformed or empty .mcp.json silently', async () => {
    const root = makeTempDir('proj-mcp-bad-');
    writeFileSync(join(root, '.mcp.json'), '{not valid json', 'utf8');
    const ctx = await loadProjectContext({ def: baseDef(), cwd: root, place: undefined });
    expect(ctx).toBeUndefined();
  });
});
