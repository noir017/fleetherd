import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildSkillsPanel } from './skills-panel.js';
import type { SkillPanelDetail, SkillPanelResult } from '../platform/workbench.js';
import { removeSkillFile, skillDir, skillHistory, writeSkillFile, type SkillRecord } from './skills-store.js';

/**
 * The daemon's side of the web UI's skills page.
 *
 * The store's own rules are `skills-store.test.ts`'s; what is pinned here is the seam: the page's
 * shape, the store's sentence handed back unchanged when it refuses, and the archive notice — the
 * one thing the panel adds over calling the store, because a skill archived from a page must tell
 * the conversation that created it exactly as `fleetherd skills archive` does.
 */

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-panel-'));
});
afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(dir, { recursive: true, force: true });
});

/**
 * Moves the clock a second between writes, so each commit's date is distinct and the history reads
 * the way it happened. (The order itself is git's, newest commit first.) Only `Date` is faked: the
 * store's fs and git calls are real.
 */
const clock = (): (() => void) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-05T00:00:00Z'));
  return () => vi.setSystemTime(Date.now() + 1000);
};

const build = (notifyArchived?: (skill: SkillRecord) => void) => buildSkillsPanel({ dir, notifyArchived });

const detail = (result: SkillPanelResult): SkillPanelDetail => {
  if (!result.ok) throw new Error(result.error);
  if (!result.detail) throw new Error('no detail');
  return result.detail;
};

describe('skills panel', () => {
  it('creates, lists and opens a skill with its files and first history entry', async () => {
    const panel = build();
    expect(panel.list()).toEqual([]);

    const created = await panel.op({ action: 'create', name: 'deploy-check', description: 'Use when checking a deployment', body: '# Steps' });
    expect(created).toMatchObject({
      ok: true,
      skills: [expect.objectContaining({ name: 'deploy-check', status: 'active', pinned: false, uses: 0 })],
    });

    const shown = detail(await panel.op({ action: 'show', name: 'deploy-check' }));
    expect(shown.skill).toMatchObject({ name: 'deploy-check', status: 'active', pinned: false });
    expect(shown.files.map((f) => f.path)).toEqual(['SKILL.md']);
    expect(shown.file).toMatchObject({ path: 'SKILL.md' });
    expect(shown.file!.content).toContain('description: "Use when checking a deployment"');
    expect(shown.file!.version).toBe(shown.skill.version);
    expect(shown.history).toHaveLength(1);
    expect(shown.history[0]).toMatchObject({ action: 'create' });
    expect(shown.history[0]!.beforeVersion).toBeUndefined();
  });

  it('hands back the store refusal when patch carries a stale version', async () => {
    const panel = build();
    await panel.op({ action: 'create', name: 'deploy-check', description: 'Use when checking a deployment' });
    const first = detail(await panel.op({ action: 'show', name: 'deploy-check' }));
    const next = '---\nname: deploy-check\ndescription: "second"\n---\n\nsecond\n';
    expect((await panel.op({ action: 'patch', name: 'deploy-check', version: first.file!.version, content: next })).ok).toBe(true);

    const stale = await panel.op({ action: 'patch', name: 'deploy-check', version: first.file!.version, content: next });
    expect(stale).toMatchObject({ ok: false, error: expect.stringMatching(/version mismatch/) });
  });

  it('edits an extra file, records it, and reverts the whole skill to a snapshot', async () => {
    const later = clock();
    const panel = build();
    await panel.op({ action: 'create', name: 'deploy-check', description: 'Use when checking a deployment' });
    const created = detail(await panel.op({ action: 'show', name: 'deploy-check' }));
    later();
    expect((await panel.op({ action: 'write-file', name: 'deploy-check', file: 'references/api.md', content: 'API' })).ok).toBe(true);

    const withFile = detail(await panel.op({ action: 'show', name: 'deploy-check', file: 'references/api.md' }));
    expect(withFile.files.map((f) => f.path)).toEqual(['SKILL.md', 'references/api.md']);
    expect(withFile.file).toMatchObject({ path: 'references/api.md', content: 'API' });

    const patch = withFile.history.find((h) => h.action === 'write-file')!;
    later();
    expect((await panel.op({ action: 'revert', name: 'deploy-check', id: patch.id })).ok).toBe(true);
    const back = detail(await panel.op({ action: 'show', name: 'deploy-check' }));
    expect(back.files.map((f) => f.path)).toEqual(['SKILL.md']);
    expect(back.skill.version).toBe(created.skill.version);
    expect(back.history[0]).toMatchObject({ action: 'revert', note: `revert ${patch.id}` });

    expect((await panel.op({ action: 'remove-file', name: 'deploy-check', file: 'references/api.md' })).ok).toBe(false);
  });

  it('removes one extra file and records the removal', async () => {
    const later = clock();
    const panel = build();
    await panel.op({ action: 'create', name: 'deploy-check', description: 'Use when checking a deployment' });
    later();
    await panel.op({ action: 'write-file', name: 'deploy-check', file: 'references/api.md', content: 'API' });
    later();

    const removed = await panel.op({ action: 'remove-file', name: 'deploy-check', file: 'references/api.md' });
    expect(removed).toMatchObject({ ok: true });
    const shown = detail(await panel.op({ action: 'show', name: 'deploy-check' }));
    expect(shown.files.map((f) => f.path)).toEqual(['SKILL.md']);
    expect(shown.history.map((h) => h.action)).toEqual(['remove-file', 'write-file', 'create']);
  });

  it('archives with a notice, lists the archived copy, and restores it', async () => {
    const told: string[] = [];
    const panel = build((skill) => told.push(`${skill.name}:${skill.status}`));
    await panel.op({ action: 'create', name: 'deploy-check', description: 'Use when checking a deployment' });
    await panel.op({ action: 'write-file', name: 'deploy-check', file: 'templates/report.md', content: 'report' });

    const archived = await panel.op({ action: 'archive', name: 'deploy-check' });
    expect(archived).toMatchObject({ ok: true, skills: [expect.objectContaining({ name: 'deploy-check', status: 'archived' })] });
    expect(told).toEqual(['deploy-check:archived']);
    // A second archive changes nothing and must not tell the conversation again.
    expect((await panel.op({ action: 'archive', name: 'deploy-check' })).ok).toBe(true);
    expect(told).toEqual(['deploy-check:archived']);
    expect(fs.existsSync(skillDir('deploy-check', dir))).toBe(false);

    // Reading an archived skill lists the files from `.archive/`, not the (now absent) live dir.
    const shown = detail(await panel.op({ action: 'show', name: 'deploy-check', file: 'templates/report.md' }));
    expect(shown.skill.status).toBe('archived');
    expect(shown.files.map((f) => f.path)).toEqual(['SKILL.md', 'templates/report.md']);
    expect(shown.file!.content).toBe('report');

    expect((await panel.op({ action: 'restore', name: 'deploy-check' })).ok).toBe(true);
    expect(panel.list()).toEqual([expect.objectContaining({ name: 'deploy-check', status: 'active' })]);
    expect(told).toEqual(['deploy-check:archived']);
  });

  it('pins and unpins, and reports an unknown skill as the store does', async () => {
    const panel = build();
    await panel.op({ action: 'create', name: 'deploy-check', description: 'Use when checking a deployment' });
    expect(await panel.op({ action: 'pin', name: 'deploy-check', pinned: true })).toMatchObject({
      ok: true,
      skills: [expect.objectContaining({ pinned: true })],
    });
    expect(await panel.op({ action: 'pin', name: 'deploy-check', pinned: false })).toMatchObject({
      ok: true,
      skills: [expect.objectContaining({ pinned: false })],
    });
    expect(await panel.op({ action: 'show', name: 'nope' })).toMatchObject({ ok: false, error: expect.stringMatching(/no skill named/) });
  });

  it('makes a skill resident and back as the person, and refuses an unknown one with the store\'s words', async () => {
    const panel = build();
    await panel.op({ action: 'create', name: 'deploy-check', description: 'Use when checking a deployment' });
    const made = await panel.op({ action: 'resident', name: 'deploy-check', resident: true });
    expect(made).toMatchObject({ ok: true, skills: [expect.objectContaining({ name: 'deploy-check', resident: true })] });
    const history = detail(await panel.op({ action: 'show', name: 'deploy-check' })).history;
    expect(history[0]).toMatchObject({ action: 'resident', author: 'fleetherd-web' });
    expect(await panel.op({ action: 'resident', name: 'deploy-check', resident: false })).toMatchObject({
      ok: true,
      skills: [expect.objectContaining({ resident: false })],
    });
    expect(await panel.op({ action: 'resident', name: 'nope', resident: true })).toMatchObject({ ok: false, error: expect.stringMatching(/no skill named/) });
  });

  it('creates a skill with a custom category and updates or clears it with history', async () => {
    const panel = build();
    const created = await panel.op({
      action: 'create',
      name: 'net-helper',
      description: 'Use when debugging network',
      category: '网络工具',
    });
    expect(created).toMatchObject({
      ok: true,
      skills: [expect.objectContaining({ name: 'net-helper', category: '网络工具' })],
    });

    const renamed = await panel.op({ action: 'category', name: 'net-helper', category: '移动通信' });
    expect(renamed).toMatchObject({
      ok: true,
      skills: [expect.objectContaining({ name: 'net-helper', category: '移动通信' })],
    });
    expect(detail(await panel.op({ action: 'show', name: 'net-helper' })).history[0]).toMatchObject({
      action: 'category',
      author: 'fleetherd-web',
      note: '移动通信',
    });

    const cleared = await panel.op({ action: 'category', name: 'net-helper', category: '' });
    expect(cleared.ok).toBe(true);
    expect(panel.list()[0]?.category).toBeUndefined();
  });

  it('lists the searches worth a look, from the query log', () => {
    fs.writeFileSync(
      path.join(dir, 'skills-queries.jsonl'),
      `${JSON.stringify({ kind: 'search', at: '2026-11-05T00:00:00.000Z', conversation: 'c1', agent: 'cx', query: 'rotate a certificate', hits: [] })}\n`
    );
    expect(build().searches!()).toEqual({
      misses: [{ at: '2026-11-05T00:00:00.000Z', query: 'rotate a certificate', agent: 'cx', hits: [] }],
      unread: [],
    });
  });

  it('updates and clears residentAgents and exposes configured agents', async () => {
    const panel = buildSkillsPanel({ dir, agents: () => ['gwt@laptop', 'gwt@uniagent'] });
    expect(panel.agents?.()).toEqual(['gwt@laptop', 'gwt@uniagent']);
    await panel.op({ action: 'create', name: 'laptop-notes', description: 'Use on laptop' });

    const updated = await panel.op({ action: 'resident-agents', name: 'laptop-notes', agents: ['gwt@laptop'] });
    expect(updated).toMatchObject({
      ok: true,
      skills: [expect.objectContaining({ name: 'laptop-notes', resident: false, residentAgents: ['gwt@laptop'] })],
    });

    const cleared = await panel.op({ action: 'resident-agents', name: 'laptop-notes', agents: [] });
    expect(cleared.ok).toBe(true);
    expect(panel.list()[0]?.residentAgents).toBeUndefined();
  });
});

// Security invariant 8: a stale edit is refused, never written over the newer one.
describe('skills panel: saving a file that is not SKILL.md', () => {
  const name = 'deploy-check';
  const file = 'references/a.md';
  const onDisk = (rel = file): string => fs.readFileSync(path.join(skillDir(name, dir), ...rel.split('/')), 'utf8');
  /** As an agent's `write-file` and the automatic review write: no version, whatever is there. */
  const elsewhere = (content: string, rel = file): void => void writeSkillFile({ name, file: rel, content }, dir);

  const opened = async () => {
    const panel = build();
    await panel.op({ action: 'create', name, description: 'Use when checking a deployment' });
    elsewhere('first');
    const read = async (rel = file) => detail(await panel.op({ action: 'show', name, file: rel })).file;
    const save = (content: string, fileVersion?: string, rel = file) =>
      panel.op({ action: 'write-file', name, file: rel, content, ...(fileVersion ? { fileVersion } : {}) });
    return { panel, read, save, base: await read() };
  };

  it('is refused when the file was changed elsewhere, and leaves what is there', async () => {
    const { save, base } = await opened();
    elsewhere('changed by an agent meanwhile');
    const commits = skillHistory(name, dir).length;
    expect(await save('mine', base.fileVersion)).toMatchObject({
      ok: false,
      conflict: 'changed',
      error: expect.stringContaining(`${file} of "${name}" was changed`),
    });
    expect(onDisk()).toBe('changed by an agent meanwhile');
    expect(skillHistory(name, dir)).toHaveLength(commits);
  });

  it('is refused when the file was removed elsewhere, and does not bring it back', async () => {
    const { save, base } = await opened();
    removeSkillFile({ name, file }, dir);
    expect(await save('mine', base.fileVersion)).toMatchObject({ ok: false, conflict: 'gone', error: expect.stringContaining('was removed') });
    expect(fs.existsSync(path.join(skillDir(name, dir), 'references', 'a.md'))).toBe(false);
  });

  it('goes through when only the rest of the skill changed', async () => {
    const { panel, save, base } = await opened();
    await panel.op({ action: 'category', name, category: 'ops' });
    elsewhere('another file', 'references/b.md');
    expect(await save('mine', base.fileVersion)).toMatchObject({ ok: true });
    expect([onDisk(), onDisk('references/b.md')]).toEqual(['mine', 'another file']);
  });

  it('goes through twice in a row, from the version the first save answered with', async () => {
    const { save, read, base } = await opened();
    const first = await save('mine 中文', base.fileVersion);
    if (!first.ok) throw new Error(first.error);
    expect(first.fileVersion).toBe((await read()).fileVersion);
    expect(await save('mine again', first.fileVersion)).toMatchObject({ ok: true });
    expect(onDisk()).toBe('mine again');
    expect(await save('from the first read', base.fileVersion)).toMatchObject({ ok: false, conflict: 'changed' });
  });

  it.each([file, `./${file}`, ` ${file} `])('is refused as a new file where there is one: %j', async (rel) => {
    const { save } = await opened();
    expect(await save('mine', undefined, rel)).toMatchObject({ ok: false, conflict: 'exists', error: expect.stringContaining('already has') });
    expect(onDisk()).toBe('first');
  });

  it('is refused as a new file where a link to one is, which no list shows', async () => {
    const { save } = await opened();
    fs.symlinkSync('a.md', path.join(skillDir(name, dir), 'references', 'link.md'));
    expect(await save('mine', undefined, 'references/link.md')).toMatchObject({ ok: false, conflict: 'exists' });
    expect(onDisk()).toBe('first');
  });

  it('goes by the bytes of the file, not by the text a page can show of them', async () => {
    const { read, save } = await opened();
    const at = path.join(skillDir(name, dir), 'references', 'a.md');
    fs.writeFileSync(at, Buffer.from([0x63, 0x61, 0x66, 0xe9]));
    const latin1 = await read();
    fs.writeFileSync(at, Buffer.from([0x63, 0x61, 0x66, 0xe8]));
    expect((await read()).content).toBe(latin1.content);
    expect(await save('mine', latin1.fileVersion)).toMatchObject({ ok: false, conflict: 'changed' });
    expect(await save('mine', (await read()).fileVersion)).toMatchObject({ ok: true });
  });
});
