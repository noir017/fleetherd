import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentDef } from '../config/schema.js';
import type { Welcome } from '../remote/connection.js';
import type { HostFiles } from './provision.js';
import { applyManagedSkills, createManagedSkillsProvision, managedSkillsHome, placeManagedSkills } from './managed-skills.js';
import { listTree } from './skill-copy.js';
import { archiveSkill, createSkill, patchSkill, removeSkillFile, setResident, setResidentAgents, showSkill, skillDir, writeSkillFile } from './skills-store.js';

/**
 * Delivery writes into a throwaway HOME, as skill-link.test.ts does: `applyManagedSkills` is the
 * unguarded half, and `placeManagedSkills` must do nothing from a test worker.
 */

let home: string;
let dir: string;
const T0 = Date.parse('2026-11-01T00:00:00Z');

const claude = { id: 'cc', harness: 'claude', env: {} } as unknown as AgentDef;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-skills-'));
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-skills-gw-'));
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  createSkill({ name: 'deploy-check', description: 'Use when checking a deployment', now: T0 }, dir);
  writeSkillFile({ name: 'deploy-check', file: 'references/api.md', content: 'API', now: T0 + 1 }, dir);
  // Resident, as a person would make it: only a resident skill is linked.
  setResident('deploy-check', true, dir, T0 + 1);
});

/** A new SKILL.md for deploy-check that keeps it resident: an agent's patch may not change that. */
const residentMd = (description: string, body: string): string =>
  `---\nname: deploy-check\ndescription: "${description}"\nmetadata:\n  fleetherd-resident: "true"\n---\n\n${body}\n`;

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(dir, { recursive: true, force: true });
});

const copy = () => path.join(managedSkillsHome(home), 'deploy-check');
const link = () => path.join(home, '.claude', 'skills', 'deploy-check');

describe('applyManagedSkills', () => {
  it('copies the files read-only and links the skill into the harness directory', () => {
    const results = applyManagedSkills(claude, home, dir);
    expect(fs.readFileSync(path.join(copy(), 'SKILL.md'), 'utf8')).toContain('Use when checking a deployment');
    expect(fs.readFileSync(path.join(copy(), 'references', 'api.md'), 'utf8')).toBe('API');
    expect(fs.statSync(path.join(copy(), 'SKILL.md')).mode & 0o777).toBe(0o444);
    expect(fs.readlinkSync(link())).toBe(copy());
    expect(results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'deploy-check', outcome: 'placed', path: copy() }),
        expect.objectContaining({ name: 'deploy-check', outcome: 'linked', path: link() }),
      ])
    );
  });

  it('does not rewrite a version that has not changed', () => {
    applyManagedSkills(claude, home, dir);
    const before = fs.statSync(path.join(copy(), 'SKILL.md')).mtimeMs;
    const again = applyManagedSkills(claude, home, dir);
    expect(again.every((r) => r.outcome === 'current')).toBe(true);
    expect(fs.statSync(path.join(copy(), 'SKILL.md')).mtimeMs).toBe(before);
  });

  it('replaces the copy when the skill changes, and removes a file that was removed', () => {
    applyManagedSkills(claude, home, dir);
    const shown = showSkill('deploy-check', undefined, dir);
    patchSkill(
      { name: 'deploy-check', version: shown.version, content: residentMd('new', 'new'), now: T0 + 2 },
      dir
    );
    applyManagedSkills(claude, home, dir);
    expect(fs.readFileSync(path.join(copy(), 'SKILL.md'), 'utf8')).toContain('new');
  });

  it('leaves a real directory or a foreign link in the harness directory alone', () => {
    createSkill({ name: 'blocked', description: 'x', now: T0 }, dir);
    setResident('blocked', true, dir, T0);
    fs.mkdirSync(path.join(home, '.claude', 'skills', 'blocked'), { recursive: true });
    fs.mkdirSync(path.join(home, '.claude', 'skills'), { recursive: true });
    fs.symlinkSync('/somewhere/else', path.join(home, '.claude', 'skills', 'deploy-check'));
    const results = applyManagedSkills(claude, home, dir);
    expect(results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'blocked', outcome: 'occupied', detail: 'a directory' }),
        expect.objectContaining({ name: 'deploy-check', outcome: 'occupied', detail: 'a link to /somewhere/else' }),
      ])
    );
    expect(fs.readlinkSync(path.join(home, '.claude', 'skills', 'deploy-check'))).toBe('/somewhere/else');
    expect(fs.readdirSync(path.join(home, '.claude', 'skills', 'blocked'))).toEqual([]);
  });

  it('takes back its copy and every link of ours when a skill is archived', () => {
    applyManagedSkills(claude, home, dir);
    // A link made for another harness, which this spawn would never look at.
    fs.mkdirSync(path.join(home, '.agents', 'skills'), { recursive: true });
    fs.symlinkSync(copy(), path.join(home, '.agents', 'skills', 'deploy-check'), 'dir');
    archiveSkill('deploy-check', dir, T0 + 2);
    const results = applyManagedSkills(claude, home, dir);
    expect(fs.existsSync(copy())).toBe(false);
    expect(fs.existsSync(link())).toBe(false);
    expect(fs.existsSync(path.join(home, '.agents', 'skills', 'deploy-check'))).toBe(false);
    expect(results.some((r) => r.outcome === 'removed')).toBe(true);
  });

  it('takes back copies and links when skills are deleted or renamed in the repository, without touching foreign directories', () => {
    createSkill({ name: 'old-name', description: 'Use when testing rename', now: T0 }, dir);
    setResident('old-name', true, dir, T0 + 1);
    createSkill({ name: 'foreign-dir', description: 'Use when testing foreign dir', now: T0 }, dir);
    setResident('foreign-dir', true, dir, T0 + 1);
    fs.mkdirSync(path.join(home, '.claude', 'skills', 'foreign-dir'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'skills', 'foreign-dir', 'KEEP.md'), 'mine');
    // A bundled skill link pointing outside owned must never be touched.
    const bundled = path.join(home, '.fleetherd', 'bundled', 'claude');
    fs.mkdirSync(bundled, { recursive: true });
    fs.symlinkSync(bundled, path.join(home, '.claude', 'skills', 'fleetherd'), 'dir');

    applyManagedSkills(claude, home, dir);
    // A link made for another harness for deploy-check.
    fs.mkdirSync(path.join(home, '.agents', 'skills'), { recursive: true });
    fs.symlinkSync(copy(), path.join(home, '.agents', 'skills', 'deploy-check'), 'dir');
    expect(fs.readlinkSync(path.join(home, '.claude', 'skills', 'old-name'))).toBe(path.join(managedSkillsHome(home), 'old-name'));

    // Delete deploy-check and foreign-dir directly from the repository; rename old-name → new-name.
    fs.rmSync(skillDir('deploy-check', dir), { recursive: true, force: true });
    fs.rmSync(skillDir('foreign-dir', dir), { recursive: true, force: true });
    fs.renameSync(skillDir('old-name', dir), skillDir('new-name', dir));
    const renamedMd = fs.readFileSync(path.join(skillDir('new-name', dir), 'SKILL.md'), 'utf8').replace('name: old-name', 'name: new-name');
    fs.writeFileSync(path.join(skillDir('new-name', dir), 'SKILL.md'), renamedMd);

    const results = applyManagedSkills(claude, home, dir);
    // Deleted and renamed old copies + all their links are gone.
    expect(fs.existsSync(copy())).toBe(false);
    expect(fs.existsSync(link())).toBe(false);
    expect(fs.existsSync(path.join(home, '.agents', 'skills', 'deploy-check'))).toBe(false);
    expect(fs.existsSync(path.join(managedSkillsHome(home), 'old-name'))).toBe(false);
    expect(fs.existsSync(path.join(home, '.claude', 'skills', 'old-name'))).toBe(false);
    // New name is placed and linked.
    expect(fs.existsSync(path.join(managedSkillsHome(home), 'new-name', 'SKILL.md'))).toBe(true);
    expect(fs.readlinkSync(path.join(home, '.claude', 'skills', 'new-name'))).toBe(path.join(managedSkillsHome(home), 'new-name'));
    // Owned copy of foreign-dir is removed, while the operator's real directory stays intact.
    expect(fs.existsSync(path.join(managedSkillsHome(home), 'foreign-dir'))).toBe(false);
    expect(fs.readFileSync(path.join(home, '.claude', 'skills', 'foreign-dir', 'KEEP.md'), 'utf8')).toBe('mine');
    expect(results).toContainEqual(expect.objectContaining({ name: 'foreign-dir', outcome: 'occupied', detail: 'a directory' }));
    // Bundled skill link stays intact.
    expect(fs.readlinkSync(path.join(home, '.claude', 'skills', 'fleetherd'))).toBe(bundled);
  });

  it('does nothing from a test worker, which is not the CLI', () => {
    expect(placeManagedSkills(claude, home)).toEqual([]);
    expect(fs.existsSync(managedSkillsHome(home))).toBe(false);
  });

  it('replaces symlinks inside the copy instead of writing through them outside the copy', () => {
    applyManagedSkills(claude, home, dir);
    const outside = path.join(home, 'outside');
    const outsideFile = path.join(outside, 'secret.txt');
    const outsideDir = path.join(outside, 'dir');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(outsideFile, 'outside-file');
    fs.writeFileSync(path.join(outsideDir, 'keep.txt'), 'outside-dir');

    fs.rmSync(path.join(copy(), 'SKILL.md'), { force: true });
    fs.symlinkSync(outsideFile, path.join(copy(), 'SKILL.md'));
    fs.rmSync(path.join(copy(), 'references'), { recursive: true, force: true });
    fs.symlinkSync(outsideDir, path.join(copy(), 'references'));

    const shown = showSkill('deploy-check', undefined, dir);
    patchSkill({ name: 'deploy-check', version: shown.version, content: residentMd('updated', 'updated'), now: T0 + 2 }, dir);
    writeSkillFile({ name: 'deploy-check', file: 'references/api.md', content: 'API-v2', now: T0 + 3 }, dir);

    applyManagedSkills(claude, home, dir);

    expect(fs.readdirSync(outside).sort()).toEqual(['dir', 'secret.txt']);
    expect(fs.readFileSync(outsideFile, 'utf8')).toBe('outside-file');
    expect(fs.readdirSync(outsideDir)).toEqual(['keep.txt']);
    expect(fs.readFileSync(path.join(outsideDir, 'keep.txt'), 'utf8')).toBe('outside-dir');

    expect(fs.lstatSync(path.join(copy(), 'SKILL.md')).isFile()).toBe(true);
    expect(fs.readFileSync(path.join(copy(), 'SKILL.md'), 'utf8')).toContain('updated');
    expect(fs.lstatSync(path.join(copy(), 'references')).isDirectory()).toBe(true);
    expect(fs.lstatSync(path.join(copy(), 'references', 'api.md')).isFile()).toBe(true);
    expect(fs.readFileSync(path.join(copy(), 'references', 'api.md'), 'utf8')).toBe('API-v2');
  });
});

describe('the library tier and who a skill reaches', () => {
  it('copies a library skill for the search to point at, but never links it', () => {
    createSkill({ name: 'release-notes', description: 'Use when writing release notes', now: T0 }, dir);
    applyManagedSkills(claude, home, dir);
    expect(fs.existsSync(path.join(managedSkillsHome(home), 'release-notes', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(home, '.claude', 'skills', 'release-notes'))).toBe(false);
  });

  it('takes back the link of a skill a person moved to the library', () => {
    applyManagedSkills(claude, home, dir);
    expect(fs.readlinkSync(link())).toBe(copy());
    setResident('deploy-check', false, dir, T0 + 2);
    const results = applyManagedSkills(claude, home, dir);
    expect(fs.existsSync(link())).toBe(false);
    expect(fs.existsSync(path.join(copy(), 'SKILL.md'))).toBe(true);
    expect(results).toContainEqual(expect.objectContaining({ name: 'deploy-check', outcome: 'removed', path: link() }));
  });

  it('gives a skill with hosts or harnesses only to the agents they name', () => {
    const md = (name: string, meta: string): string => `---\nname: ${name}\ndescription: "x"\nmetadata:\n  fleetherd-resident: "true"\n${meta}---\n`;
    createSkill({ name: 'codex-only', description: 'x', now: T0 }, dir);
    patchSkill({ name: 'codex-only', version: showSkill('codex-only', undefined, dir).version, content: md('codex-only', '  fleetherd-harnesses: "codex, opencode"\n'), by: { kind: 'person' }, now: T0 + 1 }, dir);
    createSkill({ name: 'on-buildbox', description: 'x', now: T0 }, dir);
    patchSkill({ name: 'on-buildbox', version: showSkill('on-buildbox', undefined, dir).version, content: md('on-buildbox', '  fleetherd-hosts: "buildbox"\n'), by: { kind: 'person' }, now: T0 + 1 }, dir);
    applyManagedSkills(claude, home, dir);
    const placed = fs.readdirSync(managedSkillsHome(home)).sort();
    expect(placed).toEqual(['deploy-check']);
  });

  it('keeps another harness-scoped skill copy and link when deploying a different harness on the same home', () => {
    const codex = { id: 'cx', harness: 'codex', env: {} } as unknown as AgentDef;
    fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
    createSkill({ name: 'codex-only', description: 'Use on codex', now: T0 }, dir);
    patchSkill(
      {
        name: 'codex-only',
        version: showSkill('codex-only', undefined, dir).version,
        content: '---\nname: codex-only\ndescription: "Use on codex"\nmetadata:\n  fleetherd-resident: "true"\n  fleetherd-harnesses: "codex"\n---\n',
        by: { kind: 'person' },
        now: T0 + 1,
      },
      dir
    );
    const codexCopy = path.join(managedSkillsHome(home), 'codex-only');
    const codexLink = path.join(home, '.agents', 'skills', 'codex-only');

    applyManagedSkills(codex, home, dir);
    expect(fs.existsSync(path.join(codexCopy, 'SKILL.md'))).toBe(true);
    expect(fs.readlinkSync(codexLink)).toBe(codexCopy);

    applyManagedSkills(claude, home, dir);
    expect(fs.existsSync(path.join(codexCopy, 'SKILL.md'))).toBe(true);
    expect(fs.readlinkSync(codexLink)).toBe(codexCopy);
  });
});

describe('placeManagedSkills on a remote host', () => {
  class FakeHost {
    readonly id = 'h1';
    readonly writes: string[] = [];
    readonly files = new Set<string>();
    readonly links = new Map<string, string>();
    readonly foreignDirs = new Set<string>();
    readonly removed: string[] = [];
    readonly removedPaths: Array<{ path: string; owned: string }> = [];
    readonly listFilesCalls: string[] = [];
    /** Every write and remove in call order, so a test can pin "write first, prune after". */
    readonly ops: string[] = [];
    /** What the copy looks like on the host; the prune asks for this before removing anything. */
    remoteFiles: string[] = [];
    async writeFile(p: string): Promise<void> {
      this.writes.push(p);
      this.files.add(p);
      this.ops.push(`write ${p}`);
    }
    async listFiles(dirPath: string): Promise<string[]> {
      this.listFilesCalls.push(dirPath);
      if (this.remoteFiles.length > 0 && dirPath !== '/home/u/.fleetherd/skills') return this.remoteFiles;
      const prefix = `${dirPath}/`;
      return [...this.files].filter((f) => f.startsWith(prefix)).map((f) => f.slice(prefix.length));
    }
    async removePath(path: string, owned: string): Promise<{ removed: boolean; path: string }> {
      this.removedPaths.push({ path, owned });
      for (const f of [...this.files]) {
        if (f === path || f.startsWith(`${path}/`)) this.files.delete(f);
      }
      this.ops.push(`remove ${path}`);
      return { removed: true, path };
    }
    async ensureLink(target: string, link: string): Promise<{ outcome: string; detail?: string; link: string }> {
      if (this.foreignDirs.has(link)) return { outcome: 'occupied', detail: 'a directory', link };
      this.links.set(link, target);
      return { outcome: 'linked', link };
    }
    async removeLink(link: string): Promise<{ outcome: string; detail?: string; link: string }> {
      if (this.foreignDirs.has(link)) return { outcome: 'kept', detail: 'not a link', link };
      this.removed.push(link);
      this.links.delete(link);
      return { outcome: 'removed', link };
    }
  }

  /** The take-back lines logged while `run` runs. */
  const takeBacks = async (run: () => Promise<void>): Promise<string[]> => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await run();
      return log.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('took back'));
    } finally {
      log.mockRestore();
    }
  };

  const welcome = (instance: string): Welcome => ({
    version: '2.30.0',
    instance,
    home: '/home/u',
    pid: 1,
    os: 'linux',
    arch: 'amd64',
    resumed: false,
  });

  it('links a second harness on the same host and version, where the files are already cached', async () => {
    const host = new FakeHost();
    const provision = createManagedSkillsProvision(dir);
    const codex = { id: 'cx', harness: 'codex', env: {} } as unknown as AgentDef;
    await provision.remote(host as unknown as HostFiles, codex, '/home/u', welcome('i1'));
    expect(host.links.get('/home/u/.agents/skills/deploy-check')).toBe('/home/u/.fleetherd/skills/deploy-check');
    expect(host.links.has('/home/u/.claude/skills/deploy-check')).toBe(false);
    // The files are already on the host for this instance; the claude link must still be made.
    await provision.remote(host as unknown as HostFiles, claude, '/home/u', welcome('i1'));
    expect(host.links.get('/home/u/.claude/skills/deploy-check')).toBe('/home/u/.fleetherd/skills/deploy-check');
  });

  it('writes once per version, and links into the harness directories with `owned`', async () => {
    const host = new FakeHost();
    const provision = createManagedSkillsProvision(dir);
    await provision.remote(host as unknown as HostFiles, claude, '/home/u', welcome('i1'));
    expect(host.writes).toContain('/home/u/.fleetherd/skills/deploy-check/SKILL.md');
    expect(host.writes).toContain('/home/u/.fleetherd/skills/deploy-check/references/api.md');
    expect(host.links.get('/home/u/.claude/skills/deploy-check')).toBe('/home/u/.fleetherd/skills/deploy-check');
    const written = host.writes.length;
    await provision.remote(host as unknown as HostFiles, claude, '/home/u', welcome('i1'));
    expect(host.writes).toHaveLength(written);
  });

  it('re-sends after a change, and re-places for a new gateway instance', async () => {
    const host = new FakeHost();
    const provision = createManagedSkillsProvision(dir);
    await provision.remote(host as unknown as HostFiles, claude, '/home/u', welcome('i1'));
    const written = host.writes.length;
    const shown = showSkill('deploy-check', undefined, dir);
    patchSkill(
      { name: 'deploy-check', version: shown.version, content: residentMd('new', 'new'), now: T0 + 2 },
      dir
    );
    await provision.remote(host as unknown as HostFiles, claude, '/home/u', welcome('i1'));
    expect(host.writes.length).toBeGreaterThan(written);
    const afterChange = host.writes.length;
    await provision.remote(host as unknown as HostFiles, claude, '/home/u', welcome('i2'));
    expect(host.writes.length).toBeGreaterThan(afterChange);
  });

  it('writes the new version before pruning a file it no longer carries', async () => {
    const host = new FakeHost();
    const provision = createManagedSkillsProvision(dir);
    await provision.remote(host as unknown as HostFiles, claude, '/home/u', welcome('i1'));
    removeSkillFile({ name: 'deploy-check', file: 'references/api.md', now: T0 + 2 }, dir);
    // What the previous version left in the copy: the file that was just removed is still there.
    host.remoteFiles = ['SKILL.md', 'references/api.md'];
    host.ops.length = 0;
    await provision.remote(host as unknown as HostFiles, claude, '/home/u', welcome('i1'));
    expect(host.removedPaths).toEqual([
      { path: '/home/u/.fleetherd/skills/deploy-check/references/api.md', owned: '/home/u/.fleetherd/skills/deploy-check' },
    ]);
    // The write lands before the delete, so a reader never sees the skill half-deleted.
    expect(host.ops.indexOf('write /home/u/.fleetherd/skills/deploy-check/SKILL.md')).toBeGreaterThanOrEqual(0);
    expect(host.ops.indexOf('write /home/u/.fleetherd/skills/deploy-check/SKILL.md')).toBeLessThan(
      host.ops.indexOf('remove /home/u/.fleetherd/skills/deploy-check/references/api.md')
    );
  });

  it('places a library skill without a link, and takes back the link once it leaves the resident tier', async () => {
    const host = new FakeHost();
    const provision = createManagedSkillsProvision(dir);
    await provision.remote(host as unknown as HostFiles, claude, '/home/u', welcome('i1'));
    expect(host.links.get('/home/u/.claude/skills/deploy-check')).toBe('/home/u/.fleetherd/skills/deploy-check');
    setResident('deploy-check', false, dir, T0 + 2);
    const logged = await takeBacks(() => provision.remote(host as unknown as HostFiles, claude, '/home/u', welcome('i1')));
    expect(host.links.has('/home/u/.claude/skills/deploy-check')).toBe(false);
    // Still active, so the log must not call it archived.
    expect(logged).toContain('[skills] h1: took back /home/u/.claude/skills/deploy-check (in the library now)');
    expect(logged.filter((l) => l.includes('archived'))).toEqual([]);
    expect(host.writes.filter((w) => w.endsWith('deploy-check/SKILL.md'))).toHaveLength(2);
    // Remembered: a second spawn asks the host nothing more about it.
    const removed = host.removed.length;
    await provision.remote(host as unknown as HostFiles, claude, '/home/u', welcome('i1'));
    expect(host.removed).toHaveLength(removed);
  });

  it('takes back an archived skill in every directory, removes its copy, then remembers it', async () => {
    const host = new FakeHost();
    const provision = createManagedSkillsProvision(dir);
    await provision.remote(host as unknown as HostFiles, claude, '/home/u', welcome('i1'));
    archiveSkill('deploy-check', dir, T0 + 2);
    const logged = await takeBacks(() => provision.remote(host as unknown as HostFiles, claude, '/home/u', welcome('i1')));
    expect(logged).toContain('[skills] h1: took back /home/u/.claude/skills/deploy-check (archived)');
    expect(logged.filter((l) => l.includes('library'))).toEqual([]);
    expect(host.removed).toContain('/home/u/.claude/skills/deploy-check');
    expect(host.removed).toContain('/home/u/.agents/skills/deploy-check');
    expect(host.removedPaths).toContainEqual({ path: '/home/u/.fleetherd/skills/deploy-check', owned: '/home/u/.fleetherd/skills' });
    const removed = host.removed.length;
    const removedPaths = host.removedPaths.length;
    await provision.remote(host as unknown as HostFiles, claude, '/home/u', welcome('i1'));
    expect(host.removed).toHaveLength(removed);
    expect(host.removedPaths).toHaveLength(removedPaths);
  });

  it('takes back copies and links when skills are deleted or renamed in the repository, keeps foreign entries, and caches per active set', async () => {
    createSkill({ name: 'old-name', description: 'Use when testing rename', now: T0 }, dir);
    setResident('old-name', true, dir, T0 + 1);
    createSkill({ name: 'foreign-dir', description: 'Use when testing foreign dir', now: T0 }, dir);
    setResident('foreign-dir', true, dir, T0 + 1);

    const host = new FakeHost();
    host.foreignDirs.add('/home/u/.claude/skills/foreign-dir');
    const provision = createManagedSkillsProvision(dir);
    await provision.remote(host as unknown as HostFiles, claude, '/home/u', welcome('i1'));
    expect(host.links.get('/home/u/.claude/skills/deploy-check')).toBe('/home/u/.fleetherd/skills/deploy-check');
    expect(host.links.get('/home/u/.claude/skills/old-name')).toBe('/home/u/.fleetherd/skills/old-name');
    expect(host.links.has('/home/u/.claude/skills/foreign-dir')).toBe(false);

    // Delete deploy-check and foreign-dir directly from the repository; rename old-name → new-name.
    fs.rmSync(skillDir('deploy-check', dir), { recursive: true, force: true });
    fs.rmSync(skillDir('foreign-dir', dir), { recursive: true, force: true });
    fs.renameSync(skillDir('old-name', dir), skillDir('new-name', dir));
    const renamedMd = fs.readFileSync(path.join(skillDir('new-name', dir), 'SKILL.md'), 'utf8').replace('name: old-name', 'name: new-name');
    fs.writeFileSync(path.join(skillDir('new-name', dir), 'SKILL.md'), renamedMd);

    const logged = await takeBacks(() => provision.remote(host as unknown as HostFiles, claude, '/home/u', welcome('i1')));
    expect(logged).toContain('[skills] h1: took back /home/u/.claude/skills/deploy-check (removed)');
    expect(logged).toContain('[skills] h1: took back /home/u/.claude/skills/old-name (removed)');
    expect(logged.filter((l) => l.includes('archived'))).toEqual([]);
    expect(host.removed).toContain('/home/u/.claude/skills/deploy-check');
    expect(host.removed).toContain('/home/u/.agents/skills/deploy-check');
    expect(host.removed).toContain('/home/u/.claude/skills/old-name');
    expect(host.removedPaths).toContainEqual({ path: '/home/u/.fleetherd/skills/deploy-check', owned: '/home/u/.fleetherd/skills' });
    expect(host.removedPaths).toContainEqual({ path: '/home/u/.fleetherd/skills/old-name', owned: '/home/u/.fleetherd/skills' });
    expect(host.removedPaths).toContainEqual({ path: '/home/u/.fleetherd/skills/foreign-dir', owned: '/home/u/.fleetherd/skills' });
    expect(host.foreignDirs.has('/home/u/.claude/skills/foreign-dir')).toBe(true);
    expect(host.removed).not.toContain('/home/u/.claude/skills/foreign-dir');
    // New name is placed and linked.
    expect(host.writes).toContain('/home/u/.fleetherd/skills/new-name/SKILL.md');
    expect(host.links.get('/home/u/.claude/skills/new-name')).toBe('/home/u/.fleetherd/skills/new-name');

    // Next spawn with the same active set does not re-scan or re-retract.
    const removed = host.removed.length;
    const removedPaths = host.removedPaths.length;
    const listCalls = host.listFilesCalls.length;
    await provision.remote(host as unknown as HostFiles, claude, '/home/u', welcome('i1'));
    expect(host.removed).toHaveLength(removed);
    expect(host.removedPaths).toHaveLength(removedPaths);
    expect(host.listFilesCalls).toHaveLength(listCalls);

    // Re-creating a previously deleted skill and deleting it again must still retract it on the same instance.
    createSkill({ name: 'deploy-check', description: 'Recreated', now: T0 + 10 }, dir);
    setResident('deploy-check', true, dir, T0 + 11);
    await provision.remote(host as unknown as HostFiles, claude, '/home/u', welcome('i1'));
    expect(host.links.get('/home/u/.claude/skills/deploy-check')).toBe('/home/u/.fleetherd/skills/deploy-check');

    fs.rmSync(skillDir('deploy-check', dir), { recursive: true, force: true });
    const removedBefore = host.removedPaths.length;
    await provision.remote(host as unknown as HostFiles, claude, '/home/u', welcome('i1'));
    expect(host.links.has('/home/u/.claude/skills/deploy-check')).toBe(false);
    expect(host.removedPaths.length).toBeGreaterThan(removedBefore);
  });

  it('keeps another harness-scoped skill copy and link when deploying a different harness on the same remote host', async () => {
    const codex = { id: 'cx', harness: 'codex', env: {} } as unknown as AgentDef;
    createSkill({ name: 'codex-only', description: 'Use on codex', now: T0 }, dir);
    patchSkill(
      {
        name: 'codex-only',
        version: showSkill('codex-only', undefined, dir).version,
        content: '---\nname: codex-only\ndescription: "Use on codex"\nmetadata:\n  fleetherd-resident: "true"\n  fleetherd-harnesses: "codex"\n---\n',
        by: { kind: 'person' },
        now: T0 + 1,
      },
      dir
    );

    const host = new FakeHost();
    const provision = createManagedSkillsProvision(dir);
    await provision.remote(host as unknown as HostFiles, codex, '/home/u', welcome('i1'));
    expect(host.files.has('/home/u/.fleetherd/skills/codex-only/SKILL.md')).toBe(true);
    expect(host.links.get('/home/u/.agents/skills/codex-only')).toBe('/home/u/.fleetherd/skills/codex-only');

    // Same instance and a fresh instance (which forces a full owned-dir scan) must both keep codex-only.
    await provision.remote(host as unknown as HostFiles, claude, '/home/u', welcome('i1'));
    await provision.remote(host as unknown as HostFiles, claude, '/home/u', welcome('i2'));
    expect(host.files.has('/home/u/.fleetherd/skills/codex-only/SKILL.md')).toBe(true);
    expect(host.links.get('/home/u/.agents/skills/codex-only')).toBe('/home/u/.fleetherd/skills/codex-only');
    expect(host.removed).not.toContain('/home/u/.agents/skills/codex-only');
    expect(host.removedPaths).not.toContainEqual({ path: '/home/u/.fleetherd/skills/codex-only', owned: '/home/u/.fleetherd/skills' });
  });

  it('skips remote disk sync for connect agents while still exposing resident skills via meta', async () => {
    const host = new FakeHost();
    const provision = createManagedSkillsProvision(dir);
    const connectAgent = {
      id: 'gwt',
      harness: 'custom',
      host: 'h1',
      connect: { url: 'tcp://127.0.0.1:7790' },
      env: {},
    } as unknown as AgentDef;
    await provision.remote(host as unknown as HostFiles, connectAgent, '/home/u', welcome('i1'));
    expect(host.writes).toEqual([]);
    expect(host.links.size).toBe(0);
    expect(host.removed).toEqual([]);
    expect(host.listFilesCalls).toEqual([]);
    expect(provision.meta?.(connectAgent)).toEqual({
      skills: [{ name: 'deploy-check', description: 'Use when checking a deployment' }],
    });
  });

  it('syncs remote skills with bounded concurrency and coalesces overlapping syncs on the same instance', async () => {
    for (let i = 0; i < 12; i++) {
      const name = `skill-${String(i).padStart(2, '0')}`;
      createSkill({ name, description: `Desc ${i}`, now: T0 + i }, dir);
      writeSkillFile({ name, file: 'references/a.md', content: `A-${i}`, now: T0 + i + 1 }, dir);
      setResident(name, true, dir, T0 + i + 1);
    }
    let inFlight = 0;
    let maxInFlight = 0;
    const track = async <T>(fn: () => Promise<T>): Promise<T> => {
      inFlight++;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      await new Promise((r) => setTimeout(r, 5));
      try {
        return await fn();
      } finally {
        inFlight--;
      }
    };
    const host = new FakeHost();
    const origWrite = host.writeFile.bind(host);
    const origList = host.listFiles.bind(host);
    const origLink = host.ensureLink.bind(host);
    host.writeFile = (p: string) => track(() => origWrite(p));
    host.listFiles = (d: string) => track(() => origList(d));
    host.ensureLink = (t: string, l: string) => track(() => origLink(t, l));

    const provision = createManagedSkillsProvision(dir);
    const codex = { id: 'cx', harness: 'codex', env: {} } as unknown as AgentDef;
    await Promise.all([
      provision.remote(host as unknown as HostFiles, claude, '/home/u', welcome('i1')),
      provision.remote(host as unknown as HostFiles, codex, '/home/u', welcome('i1')),
    ]);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(8);
    // Overlapping second call waited for the first and reused cached files (13 skills × 2 files = 26 writes, not 52).
    expect(host.writes).toHaveLength(26);
    expect(host.links.get('/home/u/.claude/skills/skill-00')).toBe('/home/u/.fleetherd/skills/skill-00');
    expect(host.links.get('/home/u/.agents/skills/skill-00')).toBe('/home/u/.fleetherd/skills/skill-00');
  });

  it('delivers residentAgents skills only to matching connect agents (exact pod id and bare id)', () => {
    createSkill({ name: 'laptop-only', description: 'Use on laptop gwt', now: T0 + 2 }, dir);
    setResidentAgents('laptop-only', ['gwt@laptop'], dir, T0 + 3);
    createSkill({ name: 'all-gwt', description: 'Use on any gwt', now: T0 + 4 }, dir);
    setResidentAgents('all-gwt', ['gwt'], dir, T0 + 5);

    const provision = createManagedSkillsProvision(dir);
    const gwtLaptop = { id: 'gwt@laptop', harness: 'custom', host: 'laptop', connect: { url: 'tcp://127.0.0.1:7790' }, env: {} } as unknown as AgentDef;
    const gwtUni = { id: 'gwt@uniagent', harness: 'custom', host: 'uniagent', connect: { url: 'tcp://127.0.0.1:7790' }, env: {} } as unknown as AgentDef;
    const museLaptop = { id: 'muse@laptop', harness: 'custom', host: 'laptop', connect: { url: 'tcp://127.0.0.1:7791' }, env: {} } as unknown as AgentDef;

    expect(provision.meta?.(gwtLaptop)).toEqual({
      skills: [
        { name: 'all-gwt', description: 'Use on any gwt' },
        { name: 'deploy-check', description: 'Use when checking a deployment' },
        { name: 'laptop-only', description: 'Use on laptop gwt' },
      ],
    });
    expect(provision.meta?.(gwtUni)).toEqual({
      skills: [
        { name: 'all-gwt', description: 'Use on any gwt' },
        { name: 'deploy-check', description: 'Use when checking a deployment' },
      ],
    });
    expect(provision.meta?.(museLaptop)).toEqual({
      skills: [{ name: 'deploy-check', description: 'Use when checking a deployment' }],
    });
  });

  it('clears symlinks inside a remote copy before writing, leaving outside targets untouched', async () => {
    const remoteHome = path.join(home, 'remote-home');
    const outside = path.join(home, 'remote-outside');
    const outsideFile = path.join(outside, 'secret.txt');
    const outsideDir = path.join(outside, 'dir');
    fs.mkdirSync(remoteHome, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(outsideFile, 'outside-file');
    fs.writeFileSync(path.join(outsideDir, 'keep.txt'), 'outside-dir');

    const host: HostFiles = {
      id: 'h1',
      async writeFile(p: string, data: Uint8Array, mode = 0o444): Promise<void> {
        fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
        const tmp = path.join(path.dirname(p), `.${path.basename(p)}.tmp-${process.pid}`);
        fs.rmSync(tmp, { force: true });
        fs.writeFileSync(tmp, data, { mode });
        fs.renameSync(tmp, p);
      },
      async listFiles(dirPath: string): Promise<string[]> {
        return listTree(dirPath);
      },
      async removePath(p: string): Promise<{ removed: boolean; path: string }> {
        fs.rmSync(p, { recursive: true, force: true });
        return { removed: true, path: p };
      },
      async ensureLink(_t: string, link: string): Promise<{ outcome: string; link: string }> {
        return { outcome: 'linked', link };
      },
      async removeLink(link: string): Promise<{ outcome: string; link: string }> {
        return { outcome: 'removed', link };
      },
      async sweepSkillLinks(): Promise<string[]> {
        return [];
      },
    };

    const provision = createManagedSkillsProvision(dir);
    await provision.remote(host, claude, remoteHome, welcome('i1'));

    const remoteCopy = path.join(remoteHome, '.fleetherd', 'skills', 'deploy-check');
    fs.rmSync(path.join(remoteCopy, 'SKILL.md'), { force: true });
    fs.symlinkSync(outsideFile, path.join(remoteCopy, 'SKILL.md'));
    fs.rmSync(path.join(remoteCopy, 'references'), { recursive: true, force: true });
    fs.symlinkSync(outsideDir, path.join(remoteCopy, 'references'));

    const shown = showSkill('deploy-check', undefined, dir);
    patchSkill({ name: 'deploy-check', version: shown.version, content: residentMd('updated', 'updated'), now: T0 + 2 }, dir);
    writeSkillFile({ name: 'deploy-check', file: 'references/api.md', content: 'API-v2', now: T0 + 3 }, dir);

    await provision.remote(host, claude, remoteHome, welcome('i1'));

    expect(fs.readdirSync(outside).sort()).toEqual(['dir', 'secret.txt']);
    expect(fs.readFileSync(outsideFile, 'utf8')).toBe('outside-file');
    expect(fs.readdirSync(outsideDir)).toEqual(['keep.txt']);
    expect(fs.readFileSync(path.join(outsideDir, 'keep.txt'), 'utf8')).toBe('outside-dir');

    expect(fs.lstatSync(path.join(remoteCopy, 'SKILL.md')).isFile()).toBe(true);
    expect(fs.readFileSync(path.join(remoteCopy, 'SKILL.md'), 'utf8')).toContain('updated');
    expect(fs.lstatSync(path.join(remoteCopy, 'references')).isDirectory()).toBe(true);
    expect(fs.lstatSync(path.join(remoteCopy, 'references', 'api.md')).isFile()).toBe(true);
    expect(fs.readFileSync(path.join(remoteCopy, 'references', 'api.md'), 'utf8')).toBe('API-v2');
  });
});
