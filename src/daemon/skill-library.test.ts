import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LIBRARY_NAMES_MAX } from '../ipc/tools.js';
import { SkillLibrary, type LibraryAsker } from './skill-library.js';
import { readQueryEvents } from './skill-queries.js';
import { activeSkillFiles, createSkill, listSkills, patchSkill, recordSkillUse, setResident, setResidentAgents, showSkill, writeSkillFile } from './skills-store.js';

// Counted, not replaced: what the index tests ask is how often the library read every skill whole.
vi.mock('./skills-store.js', async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown> & { activeSkillFiles: (dir?: string) => unknown }>();
  return { ...real, activeSkillFiles: vi.fn(real.activeSkillFiles) };
});

let dir: string;
let library: SkillLibrary;
const T0 = Date.parse('2026-11-06T00:00:00Z');

const md = (name: string, description: string, meta: string, body: string): string =>
  `---\nname: ${name}\ndescription: "${description}"\nmetadata:\n${meta}---\n\n${body}\n`;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-library-'));
  library = new SkillLibrary(() => dir);
  createSkill({ name: 'server-ops', description: 'Use when operating a fleet server over SSH', body: 'Teleport and systemd.', now: T0 }, dir);
  setResident('server-ops', true, dir, T0);
  createSkill({ name: 'deploy-check', description: '部署完成后检查服务是否正常时使用', body: '依次检查健康接口。', now: T0 }, dir);
  writeSkillFile({ name: 'deploy-check', file: 'scripts/check.sh', content: '#!/bin/sh\n', now: T0 }, dir);
  createSkill({ name: 'agy-only', description: 'Use when configuring the agy server gateway', now: T0 }, dir);
  const v = showSkill('agy-only', undefined, dir).version;
  patchSkill({ name: 'agy-only', version: v, content: md('agy-only', 'Use when configuring the agy server gateway', '  fleetherd-harnesses: "agy"\n  fleetherd-category: "运维"\n', 'x'), now: T0 }, dir);
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const codex: LibraryAsker = { conversation: 'web#main#a', generation: 0, agent: 'cx', host: 'uniagent', harness: 'codex' };
/** A caller outside the gateway (daemon/external-calls.ts): no conversation, no skill list, no files. */
const outside: LibraryAsker = { agent: 'external:gem', host: 'external', harness: 'external', external: true };

describe('search', () => {
  it('finds a library skill and says where its files are on the agent\'s machine', () => {
    const answer = library.search('检查部署', codex, T0);
    expect(answer.results[0]).toEqual({
      name: 'deploy-check',
      description: '部署完成后检查服务是否正常时使用',
      resident: false,
      path: '~/.fleetherd/skills/deploy-check/SKILL.md',
    });
    expect(answer.help).toBeUndefined();
  });

  it('marks a resident hit as already in the agent\'s list', () => {
    const answer = library.search('fleet server ssh', codex, T0);
    expect(answer.results[0]).toMatchObject({ name: 'server-ops', resident: true, note: expect.stringMatching(/already in your skill list/) });
  });

  it('gives an external caller neither a path nor the resident note, and says to read a hit with show', () => {
    const resident = library.search('fleet server ssh', outside, T0);
    expect(resident.results[0]).toEqual({ name: 'server-ops', description: 'Use when operating a fleet server over SSH', resident: true });
    expect(resident.help).toMatch(/skills show <name>/);
    const libraryHit = library.search('检查部署', outside, T0);
    expect(libraryHit.results[0]).toEqual({ name: 'deploy-check', description: '部署完成后检查服务是否正常时使用', resident: false });
    expect(libraryHit.help).toMatch(/skills show <name>/);
  });

  it('leaves out what does not reach the asking agent', () => {
    expect(library.search('agy gateway', codex, T0).results.map((r) => r.name)).not.toContain('agy-only');
    const agy = { ...codex, harness: 'agy' };
    expect(library.search('agy gateway', agy, T0).results[0]!.name).toBe('agy-only');
  });

  it('names the library skills that reach the asker when nothing matched, and logs the search either way', () => {
    const answer = library.search('quantum chromodynamics', codex, T0);
    expect(answer.results).toEqual([]);
    // agy-only is limited to agy: a name codex could not search for is not offered to it.
    expect(answer.note).toBe('no skill matched. In the library: deploy-check.');
    library.search('检查部署', codex, T0 + 1);
    expect(readQueryEvents(dir).map((e) => (e.kind === 'search' ? [e.query, e.hits] : e.kind))).toEqual([
      ['quantum chromodynamics', []],
      ['检查部署', ['deploy-check']],
    ]);
    expect(library.missesOf('web#main#a', T0)).toEqual(['quantum chromodynamics']);
  });

  it('names what reaches each asker on a miss: another harness, and a caller outside the gateway', () => {
    expect(library.search('quantum chromodynamics', { ...codex, harness: 'agy' }, T0).note).toBe(
      'no skill matched. In the library: agy-only, deploy-check.'
    );
    expect(library.search('quantum chromodynamics', outside, T0).note).toBe('no skill matched. In the library: deploy-check.');
  });

  it('still names skills on a miss past LIBRARY_NAMES_MAX of them, as the tool description does', () => {
    for (let i = 0; i < LIBRARY_NAMES_MAX; i++) {
      const added = path.join(dir, 'skills', 'skills', `extra-${i}`);
      fs.mkdirSync(added);
      fs.writeFileSync(path.join(added, 'SKILL.md'), `---\nname: extra-${i}\ndescription: "Use when doing chore ${i}"\n---\n\nbody\n`);
    }
    expect(library.search('quantum chromodynamics', codex, T0).note).toMatch(/^no skill matched\. In the library: deploy-check, extra-0, .*, \+1 more, search\.$/);
  });

  it('says only that nothing matched when no library skill reaches the asker', () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-library-empty-'));
    try {
      expect(new SkillLibrary(() => empty).search('anything', codex, T0).note).toBe('no skill matched');
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }
  });
});

describe('categories', () => {
  it('counts every skill by category, the uncategorized last, and names the library ones', () => {
    // server-ops is resident: counted, but not named — it is in the agent's own list already.
    expect(library.categories()).toEqual({
      total: 3,
      library: 2,
      names: ['agy-only', 'deploy-check'],
      categories: [
        { name: '运维', count: 1, library: ['agy-only'] },
        { name: 'other', count: 2, library: ['deploy-check'] },
      ],
    });
  });

  it('names only the library skills that reach the asking agent', () => {
    expect(library.categories(codex).categories).toEqual([
      { name: '运维', count: 1, library: [] },
      { name: 'other', count: 2, library: ['deploy-check'] },
    ]);
  });

  it('puts the most used first in `names`, and what nobody has used last by name', () => {
    createSkill({ name: 'aaa-new', description: 'Use when new', now: T0 }, dir);
    for (let i = 0; i < 3; i++) recordSkillUse('deploy-check', 'cx', 'read', dir);
    recordSkillUse('agy-only', 'ag', 'read', dir);
    expect(library.categories().names).toEqual(['deploy-check', 'agy-only', 'aaa-new']);
    expect(library.categories(codex).names).toEqual(['deploy-check', 'aaa-new']);
  });

  it('with several askers, names only what reaches every one of them', () => {
    const agy = { ...codex, harness: 'agy' };
    expect(library.categories(agy).categories[0]).toEqual({ name: '运维', count: 1, library: ['agy-only'] });
    expect(library.categories(codex, agy).categories).toEqual([
      { name: '运维', count: 1, library: [] },
      { name: 'other', count: 2, library: ['deploy-check'] },
    ]);
  });
});

describe('show', () => {
  it('gives SKILL.md whole with the other files, and counts a use', () => {
    const shown = library.show('deploy-check', undefined, codex, {}, T0) as Record<string, unknown>;
    expect(shown).toMatchObject({ name: 'deploy-check', file: 'SKILL.md', path: '~/.fleetherd/skills/deploy-check', files: ['scripts/check.sh'] });
    expect(String(shown.content)).toContain('依次检查健康接口');
    expect(listSkills(dir).find((s) => s.name === 'deploy-check')).toMatchObject({ uses: 1, agents: ['cx'] });
  });

  it('gives an external caller the file but no path on a machine it cannot read', () => {
    const shown = library.show('deploy-check', undefined, outside, { again: true }, T0) as Record<string, unknown>;
    expect(shown).toMatchObject({ name: 'deploy-check', file: 'SKILL.md', files: ['scripts/check.sh'] });
    expect(String(shown.content)).toContain('依次检查健康接口');
    expect(shown).not.toHaveProperty('path');
  });

  it('answers "unchanged" for a version this conversation read, until --again, /new or a change', () => {
    library.show('deploy-check', undefined, codex, {}, T0);
    expect(library.show('deploy-check', undefined, codex, {}, T0 + 1)).toMatchObject({ unchanged: true });
    expect(library.show('deploy-check', undefined, codex, { again: true }, T0 + 2)).toMatchObject({ content: expect.any(String) });
    // Another conversation, or this one after /new, has not read it.
    expect(library.show('deploy-check', undefined, { ...codex, conversation: 'web#main#b' }, {}, T0 + 3)).toHaveProperty('content');
    expect(library.show('deploy-check', undefined, { ...codex, generation: 1 }, {}, T0 + 4)).toHaveProperty('content');
    // A new version is new to everyone.
    writeSkillFile({ name: 'deploy-check', file: 'references/more.md', content: 'more', now: T0 + 5 }, dir);
    expect(library.show('deploy-check', undefined, codex, {}, T0 + 6)).toHaveProperty('content');
  });

  it('answers --raw whole every time, without counting it as this conversation having read it', () => {
    const fresh = { ...codex, conversation: 'web#main#raw' };
    expect(library.show('deploy-check', undefined, fresh, { raw: true }, T0)).toHaveProperty('content');
    expect(library.show('deploy-check', undefined, fresh, { raw: true }, T0 + 1)).toHaveProperty('content');
    // The plain show after it is still the first read, and the one after that is the stub.
    expect(library.show('deploy-check', undefined, fresh, {}, T0 + 2)).toHaveProperty('content');
    expect(library.show('deploy-check', undefined, fresh, {}, T0 + 3)).toMatchObject({ unchanged: true });
    expect(library.show('deploy-check', undefined, fresh, { raw: true }, T0 + 4)).toHaveProperty('content');
  });
});

describe('the index', () => {
  const reads = (): number => vi.mocked(activeSkillFiles).mock.calls.length;
  const found = (query: string): string[] => library.search(query, codex, T0).results.map((r) => r.name);
  const skillMd = path.join('skills', 'skills', 'deploy-check', 'SKILL.md');

  it('reads the skills again only when one changed — by the store, by a pull, or by hand', () => {
    found('检查部署');
    const before = reads();
    found('检查部署');
    library.categories();
    // Nothing changed: the stamp is stat alone, and no file was read or hashed again.
    expect(reads()).toBe(before);

    // The store's own write.
    const v = showSkill('deploy-check', undefined, dir).version;
    patchSkill({ name: 'deploy-check', version: v, content: md('deploy-check', '部署完成后巡检服务时使用', '', '依次检查健康接口。'), now: T0 }, dir);
    expect(found('巡检')).toEqual(['deploy-check']);
    expect(reads()).toBe(before + 1);

    // A `skills.repo` pull: git writes the file anew. Same length on purpose — the new inode and
    // ctime are what show it, not the size.
    const file = path.join(dir, skillMd);
    const pulled = fs.readFileSync(file, 'utf8').replace('巡检', '盘点');
    expect(Buffer.byteLength(pulled)).toBe(fs.statSync(file).size);
    fs.writeFileSync(`${file}.pull`, pulled);
    fs.renameSync(`${file}.pull`, file);
    expect(found('盘点')).toEqual(['deploy-check']);

    // A person editing the file in place.
    fs.writeFileSync(file, pulled.replace('盘点', '盘点和回滚'));
    expect(found('回滚')).toEqual(['deploy-check']);

    // A skill that appeared, by hand or by a pull, and then went.
    const added = path.join(dir, 'skills', 'skills', 'log-check');
    fs.mkdirSync(added);
    fs.writeFileSync(path.join(added, 'SKILL.md'), '---\nname: log-check\ndescription: "Use when reading service logs"\n---\n\nbody\n');
    expect(found('service logs')).toContain('log-check');
    expect(library.categories().total).toBe(4);
    fs.rmSync(added, { recursive: true });
    expect(found('service logs')).not.toContain('log-check');
    expect(library.categories().total).toBe(3);
  });

  it('sees a file added to or removed from a skill\'s directories', () => {
    found('检查部署');
    const before = reads();
    const reference = path.join(dir, 'skills', 'skills', 'deploy-check', 'references', 'notes.md');
    fs.mkdirSync(path.dirname(reference), { recursive: true });
    fs.writeFileSync(reference, 'notes');
    found('检查部署');
    expect(reads()).toBe(before + 1);
    fs.rmSync(reference);
    found('检查部署');
    expect(reads()).toBe(before + 2);
  });

  it('treats residentAgents skills as resident for matching agents and library for others', () => {
    createSkill({ name: 'laptop-guide', description: 'Use when running laptop tasks', now: T0 + 1 }, dir);
    setResidentAgents('laptop-guide', ['gwt@laptop'], dir, T0 + 2);

    const gwtLaptop: LibraryAsker = { agent: 'gwt@laptop', host: 'laptop', harness: 'custom' };
    const gwtUni: LibraryAsker = { agent: 'gwt@uniagent', host: 'uniagent', harness: 'custom' };

    const laptopHit = library.search('laptop tasks', gwtLaptop, T0 + 3).results.find((r) => r.name === 'laptop-guide');
    expect(laptopHit).toMatchObject({ name: 'laptop-guide', resident: true, note: expect.stringMatching(/already in your skill list/) });

    const uniHit = library.search('laptop tasks', gwtUni, T0 + 4).results.find((r) => r.name === 'laptop-guide');
    expect(uniHit).toMatchObject({ name: 'laptop-guide', resident: false });
    expect(uniHit?.note).toBeUndefined();

    const laptopLib = library.categories(gwtLaptop).categories.flatMap((c) => c.library);
    const uniLib = library.categories(gwtUni).categories.flatMap((c) => c.library);
    expect(laptopLib).not.toContain('laptop-guide');
    expect(uniLib).toContain('laptop-guide');
  });
});
