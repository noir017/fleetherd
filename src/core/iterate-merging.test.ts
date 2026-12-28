import { describe, expect, it } from 'vitest';
import { newIteration, type IterateItem, type IterateSettings, type Iteration } from './iterate.js';
import { landHold, landsItself, type AgentRules, type Merged } from './iterate-merging.js';

const base = (settings: Partial<IterateSettings> = {}): Iteration => {
  const it = newIteration(
    { id: 'r5test', name: 'app', project: { host: 'local', dir: '/tmp/app', branch: 'main' }, home: '/tmp/home', platform: 'web', direction: 'd' },
    1_000,
  );
  return { ...it, settings: { ...it.settings, ...settings } };
};

const item = (files: string[], over: Partial<IterateItem> = {}): IterateItem => ({ files, ...over }) as IterateItem;

describe('landHold', () => {
  it('explains manual merge mode without needing agent rules', () => {
    const it = base({ merge: 'ask' });
    expect(landHold(it, item(['docs/guide.md']))).toEqual({ why: 'ask' });
    expect(landsItself(it, item(['docs/guide.md']))).toBe(false);
  });

  it('explains docs-only mode with the non-doc files that blocked auto-merge', () => {
    const it = base({ merge: 'docs' });
    expect(landHold(it, item(['docs/guide.md', 'README.md']))).toBeUndefined();
    expect(landHold(it, item(['docs/guide.md', 'src/a.ts', 'src/b.ts']))).toEqual({ why: 'docs', files: ['src/a.ts', 'src/b.ts'] });
  });

  it('allows normal source and test files inside allowed paths when checks pass', () => {
    const it = base({ merge: 'paths', paths: ['src/lab'] });
    expect(landHold(it, item(['src/lab/a.ts', 'src/lab/a.test.ts']))).toBeUndefined();
    expect(landsItself(it, item(['src/lab/a.ts', 'src/lab/a.test.ts']))).toBe(true);
  });

  it('explains paths mode with out-of-bounds files including rename endpoints', () => {
    const it = base({ merge: 'paths', paths: ['src/lab'] });
    // Rename from allowed path to outside path (git diff --no-renames reports both ends).
    expect(landHold(it, item(['src/lab/a.ts', 'src/other/a.ts']))).toEqual({ why: 'paths', files: ['src/other/a.ts'] });
    // Rename from outside path into docs.
    expect(landHold(it, item(['src/other/a.ts', 'docs/a.md']))).toEqual({ why: 'paths', files: ['src/other/a.ts'] });
  });

  it('explains protected files (hidden, instruction, skill dir, and rule-named docs)', () => {
    const it = base({ merge: 'paths', paths: ['src', '.github', 'AGENTS.md', 'docs'] });
    const rules: AgentRules = { files: ['AGENTS.md', 'src/how/SKILL.md'], text: 'Read `docs/style.md` first.' };
    expect(landHold(it, item(['src/.env']), { rules })).toEqual({ why: 'protected', files: ['src/.env'] });
    expect(landHold(it, item(['.github/workflows/ci.yml']), { rules })).toEqual({ why: 'protected', files: ['.github/workflows/ci.yml'] });
    expect(landHold(it, item(['AGENTS.md']), { rules })).toEqual({ why: 'protected', files: ['AGENTS.md'] });
    expect(landHold(it, item(['src/how/run.sh']), { rules })).toEqual({ why: 'protected', files: ['src/how/run.sh'] });
    expect(landHold(it, item(['docs/style.md']), { rules })).toEqual({ why: 'protected', files: ['docs/style.md'] });
  });

  it('explains baseline check failures for code while still allowing docs-only changes', () => {
    const it = base({ merge: 'paths', paths: ['src/lab'] });
    const merged: Merged = { failing: true, old: ['npm run lint', 'npm test'] };
    expect(landHold(it, item(['src/lab/a.ts']), merged)).toEqual({ why: 'checks', checks: ['npm run lint', 'npm test'] });
    expect(landHold(it, item(['docs/guide.md']), merged)).toBeUndefined();
  });

  it('explains settings.only violations on the merged result', () => {
    const it = base({ merge: 'paths', paths: ['src'], only: ['src/lab'] });
    expect(landHold(it, item(['src/lab/a.ts', 'src/other.ts']))).toEqual({ why: 'only', files: ['src/other.ts'] });
  });

  it('always allows accepted items regardless of merge rules or scope', () => {
    const it = base({ merge: 'ask', only: ['src/lab'] });
    expect(landHold(it, item(['AGENTS.md', 'src/other.ts'], { accepted: true }), { failing: true, old: ['npm test'] })).toBeUndefined();
  });
});
