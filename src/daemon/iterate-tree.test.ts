import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { CLEAR, COPY_DEPS, DELETE, EMPTY, LEAVE, TAKE } from './iterate-tree.js';
import { syncSkillCopy } from './skill-copy.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const put = (file: string, body: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
};
const bytes = (dir: string): string[] =>
  fs.readdirSync(dir, { recursive: true, withFileTypes: true }).map((e) => {
    const p = path.join(e.parentPath, e.name);
    return `${p} ${fs.lstatSync(p).mode} ${e.isFile() ? fs.readFileSync(p, 'base64') : ''}`;
  }).sort();

/** `home` of an iteration with a copy `work`, and the person's files, in directories of the same names. */
function rig() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fh-itree-')));
  dirs.push(root);
  const [home, theirs] = [path.join(root, 'home'), path.join(root, 'theirs')];
  for (const f of ['work/a', 'main/a', 'lib/i.js', 'scripts/run.sh', '.git/config']) put(path.join(theirs, f), 'the person\'s');
  put(path.join(home, 'work/x'), 'x');
  const link = (at: string, to = theirs): void => {
    fs.rmSync(at, { recursive: true, force: true });
    fs.symlinkSync(to, at);
  };
  const sh = (script: string, args: string[], env: Record<string, string> = {}, cwd = '/') => spawnSync('sh', ['-c', script, 'sh', ...args], { cwd, env: { ...process.env, ...env }, encoding: 'utf8' });
  return { root, home, theirs, link, sh, work: path.join(home, 'work') };
}
type Rig = ReturnType<typeof rig>;

it.each<[string, (r: Rig) => void]>([
  ['clearing a copy with links in it', (r) => { r.link(`${r.work}/in`); r.link(`${r.work}/.in`); r.sh(CLEAR, [r.work]); expect(fs.existsSync(r.work)).toBe(false); }],
  ['clearing one that is a link', (r) => { r.link(r.work); r.sh(CLEAR, [r.work]); expect(fs.existsSync(r.work)).toBe(false); }],
  ['clearing one in a home that is a link', (r) => { r.link(r.home); expect(r.sh(CLEAR, [r.work])).toMatchObject({ status: 1, stderr: expect.stringContaining('is a link') }); }],
  ['deleting a home with links in it', (r) => { r.link(`${r.work}/in`); r.sh(DELETE, [r.home]); expect(fs.existsSync(r.home)).toBe(false); }],
  ['deleting one that is a link', (r) => { r.link(r.home); r.sh(DELETE, [r.home]); expect(fs.existsSync(r.home)).toBe(false); }],
  ['emptying a copy with links in it', (r) => { r.link(`${r.work}/in`); r.link(`${r.work}/..in`); expect(r.sh(TAKE, [r.home, 'work', 'abc']).status).toBe(0); expect(fs.readdirSync(r.work)).toEqual(['.git']); }],
  ['emptying one that is a link', (r) => { r.link(r.work); expect(r.sh(TAKE, [r.home, 'work', 'abc']).stdout).toBe(`${r.work}.old-1\n`); expect(fs.readdirSync(r.work)).toEqual(['.git']); }],
  ['emptying one in a home that is a link', (r) => { r.link(r.home); expect(r.sh(TAKE, [r.home, 'work', 'abc'])).toMatchObject({ status: 1, stderr: expect.stringContaining('is a link') }); }],
  ['emptying what git has as a link', (r) => { r.link(r.work); expect(r.sh(EMPTY, [], { GIT_WORK_TREE: r.work }).status).not.toBe(0); }],
  ['emptying all but its place in the repository', (r) => { put(`${r.work}/.git`, 'gitdir'); r.link(`${r.work}/in`); r.sh(EMPTY, [], { GIT_WORK_TREE: r.work }); expect(fs.readdirSync(r.work)).toEqual(['.git']); }],
  ['copying dependencies to a link', (r) => { put(`${r.root}/from/lib/i.js`, 'new'); r.link(`${r.work}/node_modules`); r.sh(COPY_DEPS, [], { FROM: `${r.root}/from`, TO: `${r.work}/node_modules` }); }],
  ['copying dependencies over one', (r) => { put(`${r.root}/from/lib/i.js`, 'new'); fs.mkdirSync(`${r.work}/node_modules`); r.link(`${r.work}/node_modules/lib`, `${r.theirs}/lib`); r.sh(COPY_DEPS, [], { FROM: `${r.root}/from`, TO: `${r.work}/node_modules` }); }],
  ['a skill copy with a link for a directory', (r) => {
    r.link(`${r.work}/scripts`, `${r.theirs}/scripts`);
    r.link(`${r.work}/SKILL.md`, `${r.theirs}/work/a`);
    expect(syncSkillCopy(r.work, new Map([['SKILL.md', Buffer.from('s')], ['scripts/run.sh', Buffer.from('new')]])).outcome).toBe('placed');
    expect(fs.readFileSync(`${r.work}/scripts/run.sh`, 'utf8')).toBe('new');
  }],
])('%s leaves the person\'s files as they are', (_what, act) => {
  const r = rig();
  const before = bytes(r.theirs);
  act(r);
  expect(bytes(r.theirs)).toEqual(before);
});

it('what git ignores in a copy goes, behind no link, and nothing else', () => {
  const r = rig();
  const env = { GIT_WORK_TREE: r.work, GIT_DIR: `${r.work}/.git` };
  execFileSync('git', ['init', '-q', r.work]);
  put(`${r.work}/.gitignore`, 'node_modules\n*.log\nlinked\n');
  put(`${r.work}/node_modules/x/i.js`, 'x');
  put(`${r.work}/new dir/a.log`, 'x');
  put(`${r.work}/new dir/keep`, 'x');
  r.link(`${r.work}/linked`);
  r.link(`${r.work}/node_modules/theirs`);
  const before = bytes(r.theirs);
  expect(r.sh(LEAVE, [], env).status).toBe(0);
  expect(fs.readdirSync(r.work).sort()).toEqual(['.git', '.gitignore', 'new dir', 'x']);
  expect(fs.readdirSync(`${r.work}/new dir`)).toEqual(['keep']);
  expect(r.sh(LEAVE, [], env).status).toBe(0);
  expect(bytes(r.theirs)).toEqual(before);
});
