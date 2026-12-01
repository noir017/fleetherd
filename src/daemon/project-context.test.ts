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

    const meta = await connectMeta(baseDef(), { url: 'tcp://127.0.0.1:7790' }, undefined, [], undefined, root);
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
});
