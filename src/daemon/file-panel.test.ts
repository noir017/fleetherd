import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ConversationRef } from '../core/conversation.js';
import type { FilesTarget } from '../platform/workbench.js';
import { MAX_EDIT_BYTES, buildFilesPanel, lineEndings, parseDirGitStatus, type FilesMachine } from './file-panel.js';
import type { Workspace } from './workspace.js';
import { WorkspaceConflictError, WorkspaceReplaceError, localWorkspace } from './workspace.js';

describe('lineEndings', () => {
  it('is silent for a file whose endings a save will keep', () => {
    expect(lineEndings('a\r\nb\r\n')).toEqual({ eol: 'crlf' });
    expect(lineEndings('a\nb\n')).toEqual({ eol: 'lf' });
    expect(lineEndings('no breaks')).toEqual({ eol: 'lf' });
  });

  it('names the ending a mixed file will be normalized to, and the CR case', () => {
    // The first break decides a tie, which is what the top of the file shows.
    expect(lineEndings('a\r\nb\n')).toEqual({ eol: 'crlf', warning: 'mixed' });
    expect(lineEndings('a\nb\r\n')).toEqual({ eol: 'lf', warning: 'mixed' });
    // A pure-CR file cannot be held by an editor at all.
    expect(lineEndings('a\rb\r')).toEqual({ eol: 'lf', warning: 'cr' });
  });
});

const REF: ConversationRef = { platform: 'webui', channel: 'main', thread: '0a0b0c0d', kind: 'thread', user: 'owner' };
const T: FilesTarget = { kind: 'topic', ref: REF };

describe('buildFilesPanel on this machine', () => {
  let dir: string;
  let extra: string;
  const logs: string[] = [];

  function panel(roots: string[] = []) {
    return buildFilesPanel({
      instance: 'webui',
      roots,
      workspaceForRef: () => localWorkspace(dir),
      log: (line) => logs.push(line),
    });
  }

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fp-')));
    extra = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fp-extra-')));
    logs.length = 0;
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(extra, { recursive: true, force: true });
  });

  it('lists the workspace root, a relative path and an absolute one, and refuses an escape', async () => {
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'a.txt'), 'a');

    const root = await panel().list(T, '');
    expect(root.ok).toBe(true);
    if (!root.ok) return;
    expect(root.path).toBe(dir);
    expect(root.rel).toBe('');
    expect(root.entries.map((e) => e.name)).toEqual(['src', 'a.txt']);

    const sub = await panel().list(T, 'src');
    expect(sub.ok && sub.path).toBe(path.join(dir, 'src'));
    const abs = await panel().list(T, path.join(dir, 'src'));
    expect(abs.ok && abs.rel).toBe('src');

    const dotted = await panel().list(T, 'src/../src');
    expect(dotted.ok && dotted.rel).toBe('src');

    for (const escape of ['..', '../', 'src/../..', '/etc', path.join(dir, '..')]) {
      const r = await panel().list(T, escape);
      expect(r.ok, escape).toBe(false);
      if (!r.ok) expect(r.error).toMatch(/outside this topic's workspace|climbs out/);
    }
  });

  it('allows an extra root, and keeps relative paths against the working directory', async () => {
    fs.writeFileSync(path.join(extra, 'shared.md'), '# shared\n');
    const r = await panel([extra]).list(T, extra);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.path).toBe(extra);
      // Not under the working directory, so no rel: the page shows the absolute path.
      expect(r.rel).toBeUndefined();
      expect(r.entries.map((e) => e.name)).toContain('shared.md');
    }
    expect((await panel([extra]).read(T, path.join(extra, 'shared.md'))).ok).toBe(true);
    // An unlisted root is still refused.
    const other = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fp-other-')));
    try {
      expect((await panel([extra]).list(T, other)).ok).toBe(false);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });

  it('reads text, renders markdown on request, and refuses to edit what is not UTF-8 text', async () => {
    fs.writeFileSync(path.join(dir, 'notes.md'), '# Hi\n\nbody\n');
    fs.writeFileSync(path.join(dir, 'bin'), Buffer.from([0x61, 0x00, 0x62]));
    fs.writeFileSync(path.join(dir, 'bad'), Buffer.from([0xff, 0xfe]));
    fs.writeFileSync(path.join(dir, 'big.txt'), Buffer.alloc(MAX_EDIT_BYTES + 1, 0x61));
    fs.writeFileSync(path.join(dir, 'p.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const md = await panel().read(T, 'notes.md', { preview: true });
    expect(md.ok).toBe(true);
    if (md.ok) {
      expect(md.kind).toBe('text');
      expect(md.text).toBe('# Hi\n\nbody\n');
      expect(md.html).toContain('<h1>');
      expect(md.eol).toBe('lf');
      expect(md.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(md.dir).toBe(dir);
    }
    const plain = await panel().read(T, 'notes.md');
    expect(plain.ok && plain.html).toBeUndefined();

    const bin = await panel().read(T, 'bin');
    expect(bin.ok && bin.kind).toBe('binary');
    expect(bin.ok && bin.note).toMatch(/Binary/);
    const bad = await panel().read(T, 'bad');
    expect(bad.ok && bad.kind).toBe('binary');
    const big = await panel().read(T, 'big.txt');
    expect(big.ok && big.kind).toBe('big');
    expect(big.ok && big.text).toBeUndefined();
    const img = await panel().read(T, 'p.png');
    expect(img.ok && img.kind).toBe('image');
    expect(img.ok && img.dataUrl).toMatch(/^data:image\/png;base64,/);
    const missing = await panel().read(T, 'nope');
    expect(missing.ok).toBe(false);
  });

  it('writes through a symlink, logs who and where, and turns a stale save into a conflict', async () => {
    const real = path.join(dir, 'real.txt');
    fs.writeFileSync(real, 'one\n');
    fs.chmodSync(real, 0o640);
    fs.symlinkSync(real, path.join(dir, 'link.txt'));
    const st = fs.statSync(real);

    const first = await panel().write(T, 'link.txt', 'two\n', { size: st.size, mtimeMs: Math.trunc(st.mtimeMs) });
    expect(first.ok).toBe(true);
    expect(fs.readFileSync(real, 'utf8')).toBe('two\n');
    expect(fs.lstatSync(path.join(dir, 'link.txt')).isSymbolicLink()).toBe(true);
    expect(fs.statSync(real).mode & 0o777).toBe(0o640);
    expect(logs.at(-1)).toContain('owner@webui');
    expect(logs.at(-1)).toContain(`local:${path.join(dir, 'link.txt')}`);
    expect(logs.at(-1)).toMatch(/wrote .*\(4 bytes\)/);

    fs.writeFileSync(real, 'changed\n');
    const stale = await panel().write(T, 'link.txt', 'mine\n', {
      size: first.ok ? first.size : 0,
      mtimeMs: first.ok ? first.mtimeMs : 0,
    });
    expect(stale.ok).toBe(false);
    expect(stale).toMatchObject({ conflict: true, exists: true });
    expect(fs.readFileSync(real, 'utf8')).toBe('changed\n');

    // Overwrite is the person's answer: same write, no version check.
    const forced = await panel().write(T, 'link.txt', 'mine\n', { force: true });
    expect(forced.ok).toBe(true);
    expect(fs.readFileSync(real, 'utf8')).toBe('mine\n');

    // A save over 1 MiB is refused before it reaches the machine.
    const huge = await panel().write(T, 'link.txt', 'x'.repeat(MAX_EDIT_BYTES + 1), { force: true });
    expect(huge.ok).toBe(false);
  });

  it('keeps a BOM and CRLF byte for byte through a read and a write', async () => {
    const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('a\r\nb')]);
    fs.writeFileSync(path.join(dir, 'bom.txt'), bytes);
    const r = await panel().read(T, 'bom.txt', { preview: true });
    expect(r.ok).toBe(true);
    if (!r.ok || r.kind !== 'text') return;
    expect(r.bom).toBe(true);
    expect(r.eol).toBe('crlf');
    expect(r.text).toBe('\uFEFFa\r\nb');
    expect(r.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    // The markdown renderer does not see the BOM as part of the first line.
    expect(r.html ?? '').not.toContain('\uFEFF');

    const w = await panel().write(T, 'bom.txt', r.text ?? '', {
      size: r.size,
      mtimeMs: r.mtimeMs,
      sha256: r.sha256,
    });
    expect(w).toMatchObject({ ok: true, size: bytes.length });
    expect(fs.readFileSync(path.join(dir, 'bom.txt')).equals(bytes)).toBe(true);
    // And a file with no trailing newline stays without one.
    fs.writeFileSync(path.join(dir, 'bom.txt'), bytes);
    await panel().write(T, 'bom.txt', '\uFEFFa\r\nb', {
      size: bytes.length,
      mtimeMs: fs.statSync(path.join(dir, 'bom.txt')).mtimeMs,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    });
    expect(fs.readFileSync(path.join(dir, 'bom.txt')).equals(bytes)).toBe(true);
  });

  it('conflicts on a same-length change the size and mtime cannot see', async () => {
    const file = path.join(dir, 'same.txt');
    fs.writeFileSync(file, 'aaaa\n');
    const read = await panel().read(T, 'same.txt');
    expect(read.ok).toBe(true);
    if (!read.ok || read.kind !== 'text') return;
    const st = fs.statSync(file);
    fs.writeFileSync(file, 'bbbb\n');
    fs.utimesSync(file, st.atime, st.mtime);

    const r = await panel().write(T, 'same.txt', 'mine\n', {
      size: read.size,
      mtimeMs: read.mtimeMs,
      sha256: read.sha256,
    });
    expect(r).toMatchObject({ ok: false, conflict: true, exists: true });
    expect(fs.readFileSync(file, 'utf8')).toBe('bbbb\n');
  });

  it('flags a mixed file a save would normalize, and a uniform one it would not', async () => {
    fs.writeFileSync(path.join(dir, 'mixed.txt'), 'a\r\nb\n');
    fs.writeFileSync(path.join(dir, 'cr.txt'), 'a\rb\r');
    fs.writeFileSync(path.join(dir, 'uniform.txt'), 'a\r\nb\r\n');
    const mixed = await panel().read(T, 'mixed.txt');
    expect(mixed.ok && mixed.eol).toBe('crlf');
    expect(mixed.ok && mixed.eolWarning).toBe('mixed');
    const cr = await panel().read(T, 'cr.txt');
    expect(cr.ok && cr.eol).toBe('lf');
    expect(cr.ok && cr.eolWarning).toBe('cr');
    const uniform = await panel().read(T, 'uniform.txt');
    expect(uniform.ok && uniform.eolWarning).toBeUndefined();
  });

  it('deletes what is already gone as an answer, and says which it was', async () => {
    const r = await panel().remove(T, 'never-was.txt');
    expect(r).toEqual({ ok: true, removed: false });
    expect(logs.at(-1)).toMatch(/found already gone/);
    fs.writeFileSync(path.join(dir, 'here.txt'), 'x');
    expect(await panel().remove(T, 'here.txt')).toEqual({ ok: true, removed: true });
    expect(logs.at(-1)).toMatch(/ deleted /);
  });

  it('creates, renames and deletes single entries, and never a tree', async () => {
    const p = panel();
    fs.mkdirSync(path.join(dir, 'sub'));
    fs.mkdirSync(path.join(dir, 'full'));
    fs.writeFileSync(path.join(dir, 'full', 'keep'), 'k');

    expect(await p.create(T, 'fresh', true)).toMatchObject({ ok: true, dir: true });
    expect(fs.statSync(path.join(dir, 'fresh')).isDirectory()).toBe(true);
    expect(await p.create(T, 'sub/new.txt', false)).toMatchObject({ ok: true, dir: false });
    expect(fs.readFileSync(path.join(dir, 'sub/new.txt'), 'utf8')).toBe('');
    // The same name again is a refusal, not a truncation.
    expect((await p.create(T, 'sub/new.txt', false)).ok).toBe(false);

    expect(await p.rename(T, 'sub/new.txt', 'sub/renamed.txt')).toMatchObject({ ok: true });
    expect(fs.existsSync(path.join(dir, 'sub', 'renamed.txt'))).toBe(true);
    expect((await p.rename(T, 'sub/renamed.txt', 'full')).ok).toBe(false);

    expect(await p.remove(T, 'sub/renamed.txt')).toMatchObject({ ok: true });
    expect(await p.remove(T, 'sub')).toMatchObject({ ok: true });
    const full = await p.remove(T, 'full');
    expect(full.ok).toBe(false);
    // The one refusal a person can act on, in one sentence on both machines.
    if (!full.ok) expect(full.error).toBe('That folder is not empty. Delete its contents first.');
    expect(fs.existsSync(path.join(dir, 'full', 'keep'))).toBe(true);
    // A directory renames like a file, and only onto a free name.
    fs.mkdirSync(path.join(dir, 'old-dir'));
    expect(await p.rename(T, 'old-dir', 'new-dir')).toMatchObject({ ok: true });
    expect(fs.statSync(path.join(dir, 'new-dir')).isDirectory()).toBe(true);
    expect((await p.rename(T, 'new-dir', 'full')).ok).toBe(false);
    // The root itself is never a delete.
    expect((await p.remove(T, '')).ok).toBe(false);
    expect((await p.remove(T, '..')).ok).toBe(false);
  });

  it('searches by file name in a directory that is not a repository, skipping dependency trees', async () => {
    fs.mkdirSync(path.join(dir, 'src'));
    fs.mkdirSync(path.join(dir, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'wanted-file.ts'), 'x');
    fs.writeFileSync(path.join(dir, 'node_modules', 'pkg', 'wanted-file.js'), 'x');
    fs.writeFileSync(path.join(dir, 'other.ts'), 'x');

    const r = await panel().search(T, 'WANTED');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.hits.map((h) => h.rel)).toEqual(['src/wanted-file.ts']);
    expect(r.truncated).toBe(false);

    expect((await panel().search(T, '  ')).ok).toBe(false);
  });

  it('searches with git where there is a repository, and keeps only paths inside the workspace', async () => {
    try {
      execFileSync('git', ['init', '-q'], { cwd: dir });
    } catch {
      return; // no git on this machine: the walk above already covers the fallback
    }
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'src', 'app.ts'), 'x');
    fs.writeFileSync(path.join(dir, 'README.md'), 'x');
    fs.writeFileSync(path.join(dir, 'app.ts.bak'), 'x');

    const r = await panel().search(T, 'app');
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.hits.map((h) => h.rel).sort()).toEqual(['app.ts.bak', 'src/app.ts']);
      expect(r.hits.every((h) => h.dir === false)).toBe(true);
    }
  });

  it('reaches the whole repository from a topic working in a subdirectory of it, and no further', async () => {
    try {
      execFileSync('git', ['init', '-q'], { cwd: dir });
    } catch {
      return; // no git on this machine
    }
    fs.mkdirSync(path.join(dir, 'apps', 'web'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'packages'));
    fs.writeFileSync(path.join(dir, 'packages', 'lib.ts'), 'x');
    const sub = buildFilesPanel({
      instance: 'webui',
      roots: [],
      workspaceForRef: () => localWorkspace(path.join(dir, 'apps', 'web')),
      log: (line) => logs.push(line),
    });
    // The git panel names files from the repository root, as absolute paths.
    expect((await sub.read(T, path.join(dir, 'packages', 'lib.ts'))).ok).toBe(true);
    // The repository is the edge: its parent is still outside.
    expect((await sub.list(T, path.dirname(dir))).ok).toBe(false);
  });
});

describe('buildFilesPanel against a remote host (a fake workspace)', () => {
  /** A host workspace whose every answer is scripted, so the panel's path handling is visible. */
  function fakeHost(over: Partial<Workspace> = {}): Workspace & { calls: string[][] } {
    const calls: string[][] = [];
    const base: Workspace & { calls: string[][] } = {
      calls,
      host: 'devbox',
      root: '~/work',
      async run(argv) {
        calls.push([...argv]);
        if (argv[0] === 'pwd') return { code: 0, output: Buffer.from('/home/u/work\n'), stderr: '', truncated: false, timedOut: false };
        if (argv[0] === 'printenv') return { code: 0, output: Buffer.from('/home/u\n'), stderr: '', truncated: false, timedOut: false };
        return { code: 0, output: Buffer.alloc(0), stderr: '', truncated: false, timedOut: false };
      },
      async stat(p) {
        calls.push(['stat', p]);
        return { exists: true, dir: false, size: 3, mtimeMs: 7, mode: 0o644 };
      },
      async listDir(p) {
        calls.push(['listDir', p]);
        return [{ name: 'a.txt', dir: false }];
      },
      async readFile(p) {
        calls.push(['readFile', p]);
        return Buffer.from('abc');
      },
      async *readPieces(p, max) {
        calls.push(['readPieces', p, String(max)]);
        yield Buffer.from('abc');
      },
      async writeFile(p, data, expect) {
        calls.push(['writeFile', p, JSON.stringify(expect), Buffer.from(data).toString()]);
        return { mtimeMs: 8, size: data.length };
      },
      async mkdirp(p) {
        calls.push(['mkdirp', p]);
      },
      async rename(from, to, owned) {
        calls.push(['rename', from, to, owned ?? '']);
      },
      async remove(p, owned) {
        calls.push(['remove', p, owned ?? '']);
        return { removed: true };
      },
      ...over,
    };
    return base;
  }

  it('asks the host for its real working directory, then joins POSIX paths under it', async () => {
    const ws = fakeHost();
    const panel = buildFilesPanel({ instance: 'webui', roots: ['~/extra'], workspaceForRef: () => ws });
    const r = await panel.list(T, '');
    expect(r).toMatchObject({ ok: true, host: 'devbox', path: '/home/u/work', rel: '' });
    expect(ws.calls[0]).toEqual(['pwd']);
    expect(ws.calls[1]).toEqual(['printenv', 'HOME']);
    // After the listing come its git badges; the listing is what this test is about.
    const listed = () => ws.calls.filter((c) => c[0] === 'listDir').at(-1);
    expect(listed()).toEqual(['listDir', '/home/u/work']);

    await panel.list(T, 'src');
    expect(listed()).toEqual(['listDir', '/home/u/work/src']);

    // An extra root written with ~ is the REMOTE home, not this one.
    const extra = await panel.list(T, '~/extra');
    expect(extra.ok).toBe(true);
    expect(listed()).toEqual(['listDir', '/home/u/extra']);

    const escape = await panel.list(T, '../../../etc');
    expect(escape.ok).toBe(false);
    // The daemon's own root is still reachable by absolute path.
    expect((await panel.list(T, '/home/u/work')).ok).toBe(true);
  });

  it('writes and deletes through the host with the resolved root as the fence', async () => {
    const ws = fakeHost();
    const panel = buildFilesPanel({ instance: 'webui', roots: ['~/extra'], workspaceForRef: () => ws });
    expect(await panel.write(T, 'a.txt', 'xyz', { size: 3, mtimeMs: 7 })).toMatchObject({
      ok: true,
      mtimeMs: 8,
      size: 3,
    });
    expect(ws.calls.at(-1)).toEqual(['writeFile', '/home/u/work/a.txt', '{"size":3,"mtimeMs":7}', 'xyz']);
    await panel.remove(T, 'a.txt');
    expect(ws.calls.at(-1)).toEqual(['remove', '/home/u/work/a.txt', '/home/u/work']);
    await panel.remove(T, '/home/u/extra/x');
    expect(ws.calls.at(-1)).toEqual(['remove', '/home/u/extra/x', '/home/u/extra']);
    // A conflict comes back as a conflict, not as a thrown error.
    const conflict = buildFilesPanel({
      instance: 'webui',
      roots: [],
      workspaceForRef: () =>
        fakeHost({
          async writeFile() {
            throw new WorkspaceConflictError('changed', true, 9, 10);
          },
        }),
    });
    expect(await conflict.write(T, 'a.txt', 'x', { size: 1, mtimeMs: 2 })).toMatchObject({
      ok: false,
      conflict: true,
      exists: true,
      size: 9,
      mtimeMs: 10,
    });
  });

  it('adds the repository root the host reports, so a subdirectory topic reaches its siblings', async () => {
    const ran: string[][] = [];
    const ws = fakeHost({
      async run(argv) {
        ran.push([...argv]);
        if (argv[0] === 'pwd') {
          return { code: 0, output: Buffer.from('/home/u/repo/apps/web\n'), stderr: '', truncated: false, timedOut: false };
        }
        if (argv[0] === 'printenv') {
          return { code: 0, output: Buffer.from('/home/u\n'), stderr: '', truncated: false, timedOut: false };
        }
        if (argv[0] === 'git') {
          return { code: 0, output: Buffer.from('/home/u/repo\n'), stderr: '', truncated: false, timedOut: false };
        }
        return { code: 0, output: Buffer.alloc(0), stderr: '', truncated: false, timedOut: false };
      },
    });
    const panel = buildFilesPanel({ instance: 'webui', roots: [], workspaceForRef: () => ws });
    expect((await panel.list(T, '')).ok).toBe(true);
    // What the git panel asks for: repo.root + '/' + path, above the topic's own directory.
    expect((await panel.list(T, '/home/u/repo/packages')).ok).toBe(true);
    // The repository is the edge; its parent is not.
    expect((await panel.list(T, '/home/u/other')).ok).toBe(false);
    // Asked on the machine with the files, from the topic's directory.
    expect(ran.some((c) => c[0] === 'git' && c[1] === '-C' && c[2] === '/home/u/repo/apps/web')).toBe(true);
  });

  it('does not keep a git lookup that timed out', async () => {
    let asks = 0;
    const ws = fakeHost({
      async run(argv) {
        if (argv[0] === 'pwd') {
          return { code: 0, output: Buffer.from('/home/u/work\n'), stderr: '', truncated: false, timedOut: false };
        }
        if (argv[0] === 'printenv') {
          return { code: 0, output: Buffer.from('/home/u\n'), stderr: '', truncated: false, timedOut: false };
        }
        if (argv[0] === 'git') {
          asks++;
          if (asks === 1) {
            return { code: null, output: Buffer.alloc(0), stderr: '', truncated: false, timedOut: true };
          }
          return { code: 0, output: Buffer.from('/home/u/repo\n'), stderr: '', truncated: false, timedOut: false };
        }
        return { code: 0, output: Buffer.alloc(0), stderr: '', truncated: false, timedOut: false };
      },
    });
    const panel = buildFilesPanel({ instance: 'webui', roots: [], workspaceForRef: () => ws });
    const first = await panel.list(T, '');
    expect(first.ok).toBe(false);
    if (!first.ok) expect(first.error).toMatch(/git did not answer/);
    // The answer was not cached as "no repository here": the next open asks again and reaches it.
    expect((await panel.list(T, '')).ok).toBe(true);
    expect((await panel.list(T, '/home/u/repo/packages')).ok).toBe(true);
  });

  it('does not remember a failed pwd: the next open asks the host again', async () => {
    let asks = 0;
    const ws = fakeHost({
      async run(argv) {
        if (argv[0] === 'pwd') {
          asks++;
          if (asks === 1) {
            return { code: 1, output: Buffer.alloc(0), stderr: 'gone', truncated: false, timedOut: false };
          }
          return { code: 0, output: Buffer.from('/home/u/work\n'), stderr: '', truncated: false, timedOut: false };
        }
        if (argv[0] === 'printenv') {
          return { code: 0, output: Buffer.from('/home/u\n'), stderr: '', truncated: false, timedOut: false };
        }
        return { code: 0, output: Buffer.alloc(0), stderr: '', truncated: false, timedOut: false };
      },
    });
    const panel = buildFilesPanel({ instance: 'webui', roots: [], workspaceForRef: () => ws });
    const first = await panel.list(T, '');
    expect(first.ok).toBe(false);
    if (!first.ok) expect(first.error).toMatch(/working directory/);
    // The rejection was not kept: the second open succeeds.
    expect((await panel.list(T, '')).ok).toBe(true);
  });

  it('says when HOME cannot be read instead of leaving a ~/ root silently inert', async () => {
    const ws = fakeHost({
      async run(argv) {
        if (argv[0] === 'pwd') {
          return { code: 0, output: Buffer.from('/home/u/work\n'), stderr: '', truncated: false, timedOut: false };
        }
        if (argv[0] === 'printenv') {
          return { code: 1, output: Buffer.alloc(0), stderr: 'no HOME', truncated: false, timedOut: false };
        }
        return { code: 0, output: Buffer.alloc(0), stderr: '', truncated: false, timedOut: false };
      },
    });
    const withTilde = buildFilesPanel({ instance: 'webui', roots: ['~/extra'], workspaceForRef: () => ws });
    const r = await withTilde.list(T, '');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/home directory is not readable on devbox/);
    // Without a ~/ root the window still works: HOME is only needed to expand one.
    const without = buildFilesPanel({ instance: 'webui', roots: [], workspaceForRef: () => ws });
    expect((await without.list(T, '')).ok).toBe(true);
  });

  it('turns the host not-empty flag into one sentence, without reading a message', async () => {
    const ws = fakeHost({
      async remove() {
        // No error, no text: just the flag both machines agree on.
        return { removed: false, notEmpty: true };
      },
    });
    const panel = buildFilesPanel({ instance: 'webui', roots: [], workspaceForRef: () => ws });
    expect(await panel.remove(T, 'sub')).toEqual({
      ok: false,
      notEmpty: true,
      error: 'That folder is not empty. Delete its contents first.',
    });
  });

  it('refuses when the topic has no workspace, instead of guessing one', async () => {
    const panel = buildFilesPanel({ instance: 'webui', roots: [], workspaceForRef: () => undefined });
    const r = await panel.list(T, '');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/no workspace/);
  });

  it('annotates remote host entries via Workspace.run git status without extra remote RPCs', async () => {
    const ws = fakeHost({
      async listDir() {
        return [
          { name: 'src', dir: true, size: 0, mtimeMs: 1 },
          { name: 'app.ts', dir: false, size: 10, mtimeMs: 2 },
          { name: 'clean.ts', dir: false, size: 10, mtimeMs: 3 },
        ];
      },
      async run(argv) {
        if (argv[0] === 'pwd') {
          return { code: 0, output: Buffer.from('/home/u/work\n'), stderr: '', truncated: false, timedOut: false };
        }
        if (argv[0] === 'git' && argv.includes('--show-toplevel')) {
          return { code: 0, output: Buffer.from('/home/u/work\n'), stderr: '', truncated: false, timedOut: false };
        }
        if (argv[0] === 'git' && argv.includes('status')) {
          return {
            code: 0,
            output: Buffer.from(' M app.ts\0?? src/new.ts\0'),
            stderr: '',
            truncated: false,
            timedOut: false,
          };
        }
        return { code: 0, output: Buffer.alloc(0), stderr: '', truncated: false, timedOut: false };
      },
    });

    const panel = buildFilesPanel({ instance: 'webui', roots: [], workspaceForRef: () => ws });
    const listed = await panel.list(T, '');
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      const byName = new Map(listed.entries.map((e) => [e.name, e.gitStatus]));
      expect(byName.get('app.ts')).toBe('M');
      expect(byName.get('src')).toBe('?');
      expect(byName.get('clean.ts')).toBeUndefined();
    }
  });
});

describe('parseDirGitStatus', () => {
  it('parses modified, added, deleted, renamed, unmerged, and untracked files and rolls up into subdirs', () => {
    const raw = [
      ' M a.ts',
      'A  added.ts',
      'D  gone.ts',
      'R  new.ts\0old.ts',
      'UU conflict.ts',
      '?? untracked.txt',
      ' M sub/inner/file.ts',
      '?? sub/other.ts',
    ].join('\0') + '\0';
    const root = parseDirGitStatus(raw, '');
    expect(root.get('a.ts')).toBe('M');
    expect(root.get('added.ts')).toBe('A');
    expect(root.get('gone.ts')).toBe('D');
    expect(root.get('new.ts')).toBe('R');
    expect(root.has('old.ts')).toBe(false);
    expect(root.get('conflict.ts')).toBe('U');
    expect(root.get('untracked.txt')).toBe('?');
    // Subdir gets highest-priority status among its descendants (M outranks ?).
    expect(root.get('sub')).toBe('M');

    const sub = parseDirGitStatus(raw, 'sub');
    expect(sub.get('inner')).toBe('M');
    expect(sub.get('other.ts')).toBe('?');
    expect(sub.has('a.ts')).toBe(false);
  });
});

describe('file tree git status badges', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'file-panel-git-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('annotates local git repo entries with gitStatus and stays silent outside a repo', async () => {
    // Outside a git repo: entries still list cleanly with no gitStatus.
    fs.writeFileSync(path.join(dir, 'plain.txt'), 'hi\n');
    const nonGit = buildFilesPanel({ instance: 'webui', roots: [], workspaceForRef: () => localWorkspace(dir) });
    const plainRes = await nonGit.list(T, '');
    expect(plainRes.ok).toBe(true);
    if (plainRes.ok) expect(plainRes.entries.find((e) => e.name === 'plain.txt')?.gitStatus).toBeUndefined();

    // Inside a git repo: modified, staged-added, untracked, and dirty subdir are annotated.
    execFileSync('git', ['init'], { cwd: dir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
    fs.mkdirSync(path.join(dir, 'sub'));
    fs.writeFileSync(path.join(dir, 'sub', 'x.ts'), 'v1\n');
    execFileSync('git', ['add', '.'], { cwd: dir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });

    fs.writeFileSync(path.join(dir, 'plain.txt'), 'changed\n');
    fs.writeFileSync(path.join(dir, 'staged.ts'), 'new\n');
    execFileSync('git', ['add', 'staged.ts'], { cwd: dir });
    fs.writeFileSync(path.join(dir, 'untracked.md'), 'draft\n');
    fs.writeFileSync(path.join(dir, 'sub', 'x.ts'), 'v2\n');

    const panel = buildFilesPanel({ instance: 'webui', roots: [], workspaceForRef: () => localWorkspace(dir) });
    const listed = await panel.list(T, '');
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      const byName = new Map(listed.entries.map((e) => [e.name, e.gitStatus]));
      expect(byName.get('plain.txt')).toBe('M');
      expect(byName.get('staged.ts')).toBe('A');
      expect(byName.get('untracked.md')).toBe('?');
      expect(byName.get('sub')).toBe('M');
    }
    // Access boundary (locate) is unchanged: traversal outside root is still rejected.
    expect((await panel.list(T, '../')).ok).toBe(false);
  });
});

describe('buildFilesPanel aimed at a machine', () => {
  let base: string;
  let projects: string;
  let app: string;
  let elsewhere: string;
  const logs: string[] = [];
  const topicDirs = new Map<string, string>();
  const refOf = (thread: string): ConversationRef => ({ ...REF, thread });
  const titles: Record<string, string> = { t1: 'Fix the app', t2: 'Look elsewhere' };

  function machines(over: Partial<FilesMachine> = {}): FilesMachine[] {
    return [{ id: 'local', label: 'local', up: true, agents: [{ id: 'cc', dir: projects }], ...over }];
  }

  function panel(o: { roots?: string[]; machines?: () => FilesMachine[] } = {}) {
    return buildFilesPanel({
      instance: 'webui',
      roots: o.roots ?? [],
      workspaceForRef: (ref) => {
        const d = topicDirs.get(ref.thread ?? '');
        return d ? localWorkspace(d) : undefined;
      },
      machines: o.machines ?? (() => machines()),
      machine: (host) => (host === 'local' ? localWorkspace(base) : undefined),
      log: (line) => logs.push(line),
    });
  }
  const onLocal = (...threads: string[]): FilesTarget => ({ kind: 'host', host: 'local', topics: threads.map(refOf) });
  const topic = (thread: string): FilesTarget => ({ kind: 'topic', ref: refOf(thread) });

  beforeEach(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fp-machine-')));
    projects = path.join(base, 'projects');
    app = path.join(projects, 'app');
    elsewhere = path.join(base, 'elsewhere');
    fs.mkdirSync(path.join(app, 'src'), { recursive: true });
    fs.mkdirSync(elsewhere);
    fs.writeFileSync(path.join(app, 'src', 'x.ts'), 'x\n');
    fs.writeFileSync(path.join(elsewhere, 'notes.md'), '# n\n');
    topicDirs.clear();
    topicDirs.set('t1', app);
    topicDirs.set('t2', elsewhere);
    logs.length = 0;
  });
  afterEach(() => {
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("reaches an agent's root and everything under it by absolute path", async () => {
    const p = panel();
    const root = await p.list(onLocal(), projects);
    expect(root).toMatchObject({ ok: true, host: 'local', path: projects, root: projects });
    if (!root.ok) return;
    expect(root.rel).toBeUndefined();
    expect(root.entries.map((e) => e.name)).toEqual(['app']);
    expect(await p.list(onLocal(), path.join(app, 'src'))).toMatchObject({ ok: true, root: projects, parent: app });
    const read = await p.read(onLocal(), path.join(app, 'src', 'x.ts'));
    expect(read).toMatchObject({ ok: true, host: 'local', path: path.join(app, 'src', 'x.ts'), text: 'x\n' });
    if (read.ok) expect(read.rel).toBeUndefined();
  });

  it("climbs from a topic's directory to its agent's root, and no further", async () => {
    const p = panel();
    expect(await p.list(onLocal('t1'), app)).toMatchObject({ ok: true, parent: projects, root: projects });
    const top = await p.list(onLocal('t1'), projects);
    expect(top.ok).toBe(true);
    // The boundary: the page shows `..` disabled here.
    if (top.ok) expect(top.parent).toBeUndefined();
    for (const above of [base, path.join(projects, '..'), `${projects}/../elsewhere`]) {
      const r = await p.list(onLocal('t1'), above);
      expect(r.ok, above).toBe(false);
      if (!r.ok) expect(r.error).toMatch(/outside what the file window reaches on local/);
    }
    // A topic aimed at by itself keeps its own reach, as before machines existed.
    const own = await p.list(topic('t1'), '');
    expect(own).toMatchObject({ ok: true, host: 'local', path: app, rel: '', root: app });
    if (own.ok) expect(own.parent).toBeUndefined();
    expect((await p.list(topic('t1'), projects)).ok).toBe(false);
  });

  it('reaches files.roots on the machine, a ~/ one in its home', async () => {
    const shared = path.join(base, 'shared');
    fs.mkdirSync(shared);
    const inHome = path.join(os.homedir(), `fp-home-root-${path.basename(base)}`);
    fs.mkdirSync(inHome, { recursive: true });
    try {
      const p = panel({ roots: [shared, `~/${path.basename(inHome)}`] });
      expect(await p.list(onLocal(), shared)).toMatchObject({ ok: true, root: shared });
      expect(await p.list(onLocal(), `~/${path.basename(inHome)}`)).toMatchObject({ ok: true, path: inHome, root: inHome });
      expect((await p.list(onLocal(), os.homedir())).ok).toBe(false);
    } finally {
      fs.rmSync(inHome, { recursive: true, force: true });
    }
  });

  it("reaches a topic's directory outside every agent's only when that topic is one the page has", async () => {
    const p = panel();
    expect((await p.list(onLocal(), elsewhere)).ok).toBe(false);
    expect((await p.list(onLocal('t1'), elsewhere)).ok).toBe(false);
    const listed = await p.list(onLocal('t1', 't2'), elsewhere);
    expect(listed).toMatchObject({ ok: true, root: elsewhere });
    if (listed.ok) expect(listed.parent).toBeUndefined();
  });

  it('refuses a machine that is not configured, one that is down, and a relative path', async () => {
    const unknown = await panel().list({ kind: 'host', host: 'nohost', topics: [] }, '/');
    expect(unknown).toMatchObject({ ok: false, error: 'there is no machine "nohost" in the config' });
    const down = await panel({ machines: () => machines({ up: false }) }).list(onLocal(), projects);
    expect(down).toMatchObject({ ok: false, error: 'local cannot be reached right now' });
    for (const relative of ['projects', 'app/src', '.', '..', '']) {
      const r = await panel().list(onLocal('t1'), relative);
      expect(r.ok, relative).toBe(false);
      if (!r.ok) expect(r.error).toMatch(/absolute/);
    }
  });

  it('says when a listed path is a file, so the page can open it', async () => {
    const p = panel();
    const viaHost = await p.list(onLocal(), path.join(app, 'src', 'x.ts'));
    expect(viaHost).toMatchObject({ ok: false, isFile: true });
    expect(await p.list(topic('t1'), 'src/x.ts')).toMatchObject({ ok: false, isFile: true, error: 'src/x.ts is a file' });
    // A missing path is not a file.
    const missing = await p.list(onLocal(), path.join(app, 'nope'));
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect('isFile' in missing).toBe(false);
  });

  it("answers a topic's relative path with the machine and the absolute path an editor tab is keyed by", async () => {
    const r = await panel().read(topic('t1'), 'src/x.ts');
    expect(r).toMatchObject({ ok: true, host: 'local', path: path.join(app, 'src', 'x.ts'), rel: 'src/x.ts' });
  });

  it('searches under the directory named, which must be reachable', async () => {
    fs.writeFileSync(path.join(projects, 'xylophone.txt'), 'x');
    const p = panel();
    const under = await p.search(onLocal(), 'x', path.join(app, 'src'));
    expect(under).toMatchObject({ ok: true, hits: [{ path: path.join(app, 'src', 'x.ts'), rel: 'x.ts', name: 'x.ts' }] });
    const wide = await p.search(onLocal(), 'x', projects);
    if (wide.ok) expect(wide.hits.map((h) => h.rel).sort()).toEqual(['app/src/x.ts', 'xylophone.txt']);
    expect(await p.search(onLocal(), 'x')).toMatchObject({ ok: false, error: /needs the directory/ });
    expect((await p.search(onLocal(), 'x', base)).ok).toBe(false);
    // A topic searches its own directory unless told otherwise, and only within its own reach.
    const own = await p.search(topic('t1'), 'x');
    if (own.ok) expect(own.hits.map((h) => h.rel)).toEqual(['src/x.ts']);
    expect((await p.search(topic('t1'), 'x', projects)).ok).toBe(false);
  });

  it("puts git badges on a listed directory in a repository that is not the topic's", async () => {
    try {
      execFileSync('git', ['init', '-q'], { cwd: app });
    } catch {
      return; // no git on this machine
    }
    execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=T', 'add', '.'], { cwd: app });
    execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-qm', 'init'], { cwd: app });
    fs.writeFileSync(path.join(app, 'src', 'x.ts'), 'changed\n');
    fs.writeFileSync(path.join(app, 'src', 'new.ts'), 'n\n');
    // The topic the page has open works elsewhere: the badges are the listed directory's repository's.
    const p = panel();
    const atRepo = await p.list(onLocal('t2'), app);
    expect(atRepo.ok).toBe(true);
    if (atRepo.ok) expect(atRepo.entries.find((e) => e.name === 'src')?.gitStatus).toBe('M');
    const inSrc = await p.list(onLocal('t2'), path.join(app, 'src'));
    expect(inSrc.ok).toBe(true);
    if (inSrc.ok) {
      const byName = new Map(inSrc.entries.map((e) => [e.name, e.gitStatus]));
      expect(byName.get('x.ts')).toBe('M');
      expect(byName.get('new.ts')).toBe('?');
    }
    // Above the repository there is none, and no badge.
    const above = await p.list(onLocal('t2'), projects);
    if (above.ok) expect(above.entries.every((e) => e.gitStatus === undefined)).toBe(true);
  });

  it('never moves or deletes a root, even one inside another', async () => {
    const p = panel();
    expect(await p.remove(onLocal('t1'), app)).toMatchObject({ ok: false, error: 'a root itself cannot be deleted' });
    expect(await p.rename(onLocal('t1'), app, path.join(projects, 'moved'))).toMatchObject({
      ok: false,
      error: 'a root itself cannot be moved',
    });
    expect(fs.existsSync(app)).toBe(true);
    // An ordinary entry under the same root moves, and the write is logged with the machine.
    fs.mkdirSync(path.join(projects, 'tmp'));
    expect(await p.rename(onLocal(), path.join(projects, 'tmp'), path.join(projects, 'tmp2'))).toMatchObject({ ok: true });
    expect(logs.at(-1)).toBe(`[webui] files: owner@webui renamed local:${path.join(projects, 'tmp')} to ${path.join(projects, 'tmp2')}`);
  });

  it('never moves or deletes a root however its path is spelled', async () => {
    const bare = path.join(projects, 'bare');
    fs.mkdirSync(bare);
    topicDirs.set('t3', bare);
    const p = panel({ roots: [`${path.join(projects, 'shared')}/`] });
    fs.mkdirSync(path.join(projects, 'shared'));
    for (const spelled of [`${bare}/`, `${bare}//`, `${bare}/.`, `${bare}/x/..`, path.join(projects, 'shared'), `${projects}/shared/`]) {
      expect(await p.remove(onLocal('t3'), spelled), spelled).toMatchObject({ ok: false, error: 'a root itself cannot be deleted' });
      expect(await p.rename(onLocal('t3'), spelled, path.join(projects, 'moved')), spelled).toMatchObject({
        ok: false,
        error: 'a root itself cannot be moved',
      });
    }
    expect(fs.existsSync(bare)).toBe(true);
    expect(fs.existsSync(path.join(projects, 'shared'))).toBe(true);
    expect(logs).toEqual([]);
  });

  it('takes a name with a space at either end as it is written', async () => {
    fs.writeFileSync(path.join(app, 'a.txt'), 'plain');
    fs.writeFileSync(path.join(app, 'a.txt '), 'spaced');
    const p = panel();
    expect(await p.read(onLocal(), path.join(app, 'a.txt '))).toMatchObject({ ok: true, text: 'spaced' });
    expect(await p.remove(onLocal(), path.join(app, 'a.txt '))).toMatchObject({ ok: true, removed: true });
    expect(fs.readdirSync(app).sort()).toEqual(['a.txt', 'src']);
  });

  it('says that a folder is not empty as a flag, for the page to word', async () => {
    const r = await panel().remove(onLocal(), path.join(app, 'src'));
    expect(r).toMatchObject({ ok: false, notEmpty: true });
    expect(fs.existsSync(path.join(app, 'src', 'x.ts'))).toBe(true);
  });

  it('lists the machines with their roots, labelled and deduplicated, skipping one with nothing reachable', async () => {
    try {
      execFileSync('git', ['init', '-q'], { cwd: app });
    } catch {
      return; // no git on this machine
    }
    topicDirs.set('t1', path.join(app, 'src'));
    const asked: string[][] = [];
    const devbox: Workspace = {
      host: 'devbox',
      root: '~',
      async run(argv) {
        asked.push([...argv]);
        return { code: 0, output: Buffer.alloc(0), stderr: '', truncated: false, timedOut: false };
      },
      stat: async () => ({ exists: false }),
      listDir: async () => [],
      readFile: async () => Buffer.alloc(0),
      readPieces: async function* () {},
      writeFile: async () => ({ mtimeMs: 0, size: 0 }),
      mkdirp: async () => {},
      rename: async () => {},
      remove: async () => ({ removed: false }),
    };
    const p = buildFilesPanel({
      instance: 'webui',
      roots: [],
      workspaceForRef: (ref) => {
        const d = topicDirs.get(ref.thread ?? '');
        return d ? localWorkspace(d) : undefined;
      },
      machines: () => [
        { id: 'local', label: 'local', up: true, agents: [{ id: 'cc', dir: projects }, { id: 'cx', dir: projects }] },
        { id: 'devbox', label: 'gpu', up: false, agents: [{ id: 'oc', dir: '/home/me/projects/app' }] },
        { id: 'idle', label: 'idle', up: true, agents: [] },
      ],
      machine: (host) => (host === 'local' ? localWorkspace(base) : host === 'devbox' ? devbox : host === 'idle' ? devbox : undefined),
    });
    const r = await p.hosts(['t1', 't2'].map((t) => ({ ref: refOf(t), title: titles[t] ?? t })));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.hosts.map((h) => h.id)).toEqual(['local', 'devbox']);
    expect(r.hosts[0]).toEqual({
      id: 'local',
      label: 'local',
      up: true,
      roots: [
        { path: projects, kind: 'agent', label: 'cc, cx' },
        { path: path.join(app, 'src'), kind: 'topic', label: 'Fix the app' },
        { path: elsewhere, kind: 'topic', label: 'Look elsewhere' },
        // The repository a topic works inside, labelled with what is in it.
        { path: app, kind: 'repo', label: 'Fix the app' },
      ],
    });
    // A host that is down is named as configured, and never asked.
    expect(r.hosts[1]).toEqual({
      id: 'devbox',
      label: 'gpu',
      up: false,
      roots: [{ path: '/home/me/projects/app', kind: 'agent', label: 'oc' }],
    });
    expect(asked.filter((a) => a[0] !== 'printenv')).toEqual([]);
  });
});

describe('buildFilesPanel moving files in and out', () => {
  let base: string;
  let work: string;
  const logs: string[] = [];
  const at: FilesTarget = { kind: 'host', host: 'local', topics: [] };
  const LIMIT = 1_000;

  function panel(machine: () => Workspace = () => localWorkspace(base)) {
    return buildFilesPanel({
      instance: 'webui',
      roots: [],
      workspaceForRef: () => localWorkspace(work),
      machines: () => [{ id: 'local', label: 'local', up: true, agents: [{ id: 'cc', dir: work }] }],
      machine: () => machine(),
      maxTransferBytes: LIMIT,
      log: (line) => logs.push(line),
    });
  }
  async function bytes(body: AsyncIterable<Uint8Array>): Promise<Buffer> {
    const parts: Uint8Array[] = [];
    for await (const part of body) parts.push(part);
    return Buffer.concat(parts);
  }

  beforeEach(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fp-transfer-')));
    work = path.join(base, 'work');
    fs.mkdirSync(work);
    fs.writeFileSync(path.join(base, 'outside.txt'), 'outside');
    logs.length = 0;
  });
  afterEach(() => {
    fs.rmSync(base, { recursive: true, force: true });
  });

  it('writes an upload only where nothing is, and over a file only when told to', async () => {
    const p = panel();
    const file = path.join(work, 'photo.bin');
    expect(await p.upload(at, file, Buffer.from([0, 1, 2]), {})).toEqual({ ok: true, path: file, size: 3 });
    expect(logs.at(-1)).toBe(`[webui] files: owner@webui uploaded local:${file} (3 bytes)`);

    const again = await p.upload(at, file, Buffer.from('second'), {});
    expect(again).toMatchObject({ ok: false, conflict: true, exists: true, size: 3 });
    expect([...fs.readFileSync(file)]).toEqual([0, 1, 2]);
    expect(logs).toHaveLength(1);

    expect(await p.upload(at, file, Buffer.from('second'), { overwrite: true })).toMatchObject({ ok: true, size: 6 });
    expect(fs.readFileSync(file, 'utf8')).toBe('second');
    expect(logs.at(-1)).toBe(`[webui] files: owner@webui uploaded local:${file} (6 bytes, overwriting)`);
  });

  it('refuses an upload outside the roots, over a folder, into a missing one, and over the limit', async () => {
    const p = panel();
    for (const escape of [path.join(base, 'in.txt'), `${work}/../in.txt`, `${work}/sub/../../in.txt`, '/etc/in.txt', 'in.txt']) {
      const r = await p.upload(at, escape, Buffer.from('x'), { overwrite: true });
      expect(r.ok, escape).toBe(false);
    }
    expect((await p.upload({ kind: 'topic', ref: REF }, '../in.txt', Buffer.from('x'), {})).ok).toBe(false);
    expect(fs.readdirSync(base).sort()).toEqual(['outside.txt', 'work']);

    fs.mkdirSync(path.join(work, 'dir'));
    expect(await p.upload(at, path.join(work, 'dir'), Buffer.from('x'), { overwrite: true })).toMatchObject({ ok: false, error: /directory/ });
    expect((await p.upload(at, path.join(work, 'nope', 'x'), Buffer.from('x'), {})).ok).toBe(false);
    const big = await p.upload(at, path.join(work, 'big'), Buffer.alloc(LIMIT + 1), {});
    expect(big).toMatchObject({ ok: false, error: /at most/ });
    expect((await p.upload(at, path.join(work, 'full'), Buffer.alloc(LIMIT), {})).ok).toBe(true);
    expect(fs.readdirSync(work).sort()).toEqual(['dir', 'full']);
  });

  it('names the one limit, and passes on that a file this large cannot replace one', async () => {
    expect(await panel().hosts([])).toMatchObject({ ok: true, maxUpload: LIMIT });
    const p = panel(() => ({
      ...localWorkspace(base),
      writeFile: async () => Promise.reject(new WorkspaceReplaceError('it is there, and this is too large to replace it', 10)),
    }));
    expect(await p.upload(at, path.join(work, 'a'), Buffer.alloc(11), { overwrite: true })).toEqual({
      ok: false,
      replaceLimit: 10,
      error: 'it is there, and this is too large to replace it',
    });
    expect(logs).toEqual([]);
  });

  it('hands out a file in pieces, by name and size, and nothing that is not one inside the roots', async () => {
    const p = panel();
    const data = Buffer.from(Array.from({ length: 900 }, (_, i) => i % 256));
    fs.writeFileSync(path.join(work, 'clip.bin'), data);
    const r = await p.download(at, path.join(work, 'clip.bin'));
    expect(r).toMatchObject({ ok: true, name: 'clip.bin', size: 900 });
    if (r.ok) expect((await bytes(r.body)).equals(data)).toBe(true);
    fs.writeFileSync(path.join(work, 'empty'), '');
    const empty = await p.download(at, path.join(work, 'empty'));
    expect(empty).toMatchObject({ ok: true, size: 0 });
    if (empty.ok) expect((await bytes(empty.body)).length).toBe(0);

    for (const escape of [path.join(base, 'outside.txt'), `${work}/../outside.txt`, '/etc/hostname', 'clip.bin']) {
      expect((await p.download(at, escape)).ok, escape).toBe(false);
    }
    expect((await p.download({ kind: 'topic', ref: REF }, '../outside.txt')).ok).toBe(false);
    expect(await p.download(at, work)).toMatchObject({ ok: false, error: /directory/ });
    expect(await p.download(at, path.join(work, 'gone'))).toMatchObject({ ok: false, error: /does not exist/ });
    fs.writeFileSync(path.join(work, 'big'), Buffer.alloc(LIMIT + 1));
    expect(await p.download(at, path.join(work, 'big'))).toMatchObject({ ok: false, error: /at most/ });
  });

  it('sends the size it promised of a file that grows, and fails one that shrank', async () => {
    const file = path.join(work, 'log');
    fs.writeFileSync(file, 'line one\n');
    const p = panel();
    const grows = await p.download(at, file);
    fs.appendFileSync(file, 'line two\n');
    if (grows.ok) expect((await bytes(grows.body)).toString()).toBe('line one\n');
    const shrinks = await p.download(at, file);
    fs.writeFileSync(file, 'x');
    expect(shrinks.ok).toBe(true);
    if (shrinks.ok) await expect(bytes(shrinks.body)).rejects.toThrow(/changed while/);
  });
});

describe('buildFilesPanel listing machines: files.roots', () => {
  let base: string;
  beforeEach(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fp-config-')));
    fs.mkdirSync(path.join(base, 'agent'));
    fs.mkdirSync(path.join(base, 'shared'));
    fs.writeFileSync(path.join(base, 'a-file'), 'x');
  });
  afterEach(() => {
    fs.rmSync(base, { recursive: true, force: true });
  });

  it('leaves out a files.roots entry that is not a directory on that machine, and keeps it in reach', async () => {
    const missing = path.join(base, 'notes');
    const p = buildFilesPanel({
      instance: 'webui',
      roots: [path.join(base, 'shared'), missing, path.join(base, 'a-file'), '~/fp-no-such-notes'],
      workspaceForRef: () => undefined,
      machines: () => [{ id: 'local', label: 'local', up: true, agents: [{ id: 'cc', dir: path.join(base, 'gone-agent') }] }],
      machine: (host) => (host === 'local' ? localWorkspace(base) : undefined),
    });
    const r = await p.hosts([]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // An agent's root stays, even one not made yet; only config roots are checked.
    expect(r.hosts[0]?.roots).toEqual([
      { path: path.join(base, 'gone-agent'), kind: 'agent', label: 'cc' },
      { path: path.join(base, 'shared'), kind: 'config' },
    ]);
    // Reach is unchanged: the missing one is still inside it, and fails as a missing directory.
    fs.mkdirSync(missing);
    expect((await p.list({ kind: 'host', host: 'local', topics: [] }, missing)).ok).toBe(true);
  });
});

describe('buildFilesPanel aimed at a remote machine (a fake workspace)', () => {
  function host(o: { failPwd?: () => boolean } = {}): Workspace & { pwds: string[] } {
    const pwds: string[] = [];
    return {
      pwds,
      host: 'devbox',
      root: '~',
      async run(argv, opts) {
        const ok = (out: string) => ({ code: 0, output: Buffer.from(out), stderr: '', truncated: false, timedOut: false });
        if (argv[0] === 'printenv') return ok('/home/u\n');
        if (argv[0] === 'pwd') {
          pwds.push(opts?.cwd ?? '');
          if (o.failPwd?.()) return { code: 1, output: Buffer.alloc(0), stderr: 'no', truncated: false, timedOut: false };
          return ok(`${(opts?.cwd ?? '').replace(/^~/, '/home/u')}\n`);
        }
        return { code: 128, output: Buffer.alloc(0), stderr: 'not a repo', truncated: false, timedOut: false };
      },
      stat: async () => ({ exists: true, dir: true }),
      listDir: async () => [{ name: 'a.txt', dir: false }],
      readFile: async () => Buffer.from('abc'),
      readPieces: async function* () {
        yield Buffer.from('abc');
      },
      writeFile: async (_p, data) => ({ mtimeMs: 1, size: data.length }),
      mkdirp: async () => {},
      rename: async () => {},
      remove: async () => ({ removed: true }),
    };
  }
  const on: FilesTarget = { kind: 'host', host: 'devbox', topics: [] };

  it("asks the host where each agent's directory is, with its own ~", async () => {
    const ws = host();
    const p = buildFilesPanel({
      instance: 'webui',
      roots: ['~/shared'],
      workspaceForRef: () => undefined,
      machines: () => [{ id: 'devbox', label: 'devbox', up: true, agents: [{ id: 'oc', dir: '~/work' }] }],
      machine: (id) => (id === 'devbox' ? ws : undefined),
    });
    expect(await p.list(on, '/home/u/work/src')).toMatchObject({ ok: true, host: 'devbox', root: '/home/u/work', parent: '/home/u/work' });
    expect(await p.list(on, '~/work')).toMatchObject({ ok: true, path: '/home/u/work' });
    expect(await p.list(on, '~/shared')).toMatchObject({ ok: true, path: '/home/u/shared' });
    expect((await p.list(on, '/home/u')).ok).toBe(false);
    expect(ws.pwds).toEqual(['~/work']);
  });

  it('forgets what it resolved when the machines change, and never keeps a failed lookup', async () => {
    let fail = true;
    const ws = host({ failPwd: () => fail });
    let agents = [{ id: 'oc', dir: '~/work' }];
    const p = buildFilesPanel({
      instance: 'webui',
      roots: [],
      workspaceForRef: () => undefined,
      machines: () => [{ id: 'devbox', label: 'devbox', up: true, agents }],
      machine: () => ws,
    });
    // One directory that does not resolve closes only itself, and is asked again next time.
    expect((await p.list(on, '/home/u/work')).ok).toBe(false);
    fail = false;
    expect((await p.list(on, '/home/u/work')).ok).toBe(true);
    expect((await p.list(on, '/home/u/work')).ok).toBe(true);
    expect(ws.pwds).toEqual(['~/work', '~/work']);
    // A reload that moves the agent: the old directory is out of reach at once.
    agents = [{ id: 'oc', dir: '~/other' }];
    expect((await p.list(on, '/home/u/work')).ok).toBe(false);
    expect((await p.list(on, '/home/u/other')).ok).toBe(true);
  });
});
