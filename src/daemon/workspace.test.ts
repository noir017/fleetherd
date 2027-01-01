import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RemoteHost } from '../remote/host.js';
import {
  LINK_GRACE_MS,
  REMOTE_OP_TIMEOUT_MS,
  WorkspaceConflictError,
  localWorkspace,
  remoteWorkspace,
  sameContent,
  workspaceOn,
} from './workspace.js';

describe('localWorkspace', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('runs argv in the root by default and collects stdout, stderr and the exit code', async () => {
    const ws = localWorkspace(dir);
    const r = await ws.run(['sh', '-c', 'pwd; echo oops >&2; exit 3']);
    expect(r.code).toBe(3);
    expect(fs.realpathSync(r.output.toString().trim())).toBe(fs.realpathSync(dir));
    expect(r.stderr).toBe('oops\n');
    expect(r.truncated).toBe(false);
    expect(r.timedOut).toBe(false);
  });

  it('keeps the END of output past the cap and says so, as the host does', async () => {
    const r = await localWorkspace(dir).run(['sh', '-c', 'printf 0123456789'], { maxBytes: 4 });
    expect(r.output.toString()).toBe('6789');
    expect(r.truncated).toBe(true);
  });

  it('feeds stdin and passes env on top of the environment', async () => {
    const r = await localWorkspace(dir).run(['sh', '-c', 'cat; printf "$X"'], { stdin: 'in-', env: { X: 'env' } });
    expect(r.output.toString()).toBe('in-env');
  });

  it('kills a command that runs past its timeout', async () => {
    const r = await localWorkspace(dir).run(['sleep', '5'], { timeoutMs: 100 });
    expect(r.timedOut).toBe(true);
  });

  it('reports a command that could not start instead of throwing', async () => {
    const r = await localWorkspace(dir).run(['definitely-not-a-command-here']);
    expect(r.code).toBeNull();
    expect(r.spawnError).toMatch(/ENOENT/);
  });

  it('stats, lists through symlinks without broken ones, and refuses a read over the limit', async () => {
    fs.mkdirSync(path.join(dir, 'sub'));
    fs.writeFileSync(path.join(dir, 'a.txt'), 'hello');
    fs.symlinkSync(path.join(dir, 'sub'), path.join(dir, 'link'));
    fs.symlinkSync(path.join(dir, 'nowhere'), path.join(dir, 'broken'));
    const ws = localWorkspace(dir);
    expect(await ws.stat(path.join(dir, 'missing'))).toEqual({ exists: false });
    expect(await ws.stat(path.join(dir, 'a.txt'))).toMatchObject({ exists: true, dir: false, size: 5 });
    const listed = (await ws.listDir(dir)).sort((a, b) => a.name.localeCompare(b.name));
    expect(listed).toEqual([
      { name: 'a.txt', dir: false },
      { name: 'link', dir: true },
      { name: 'sub', dir: true },
    ]);
    expect((await ws.readFile(path.join(dir, 'a.txt'), 5)).toString()).toBe('hello');
    await expect(ws.readFile(path.join(dir, 'a.txt'), 4)).rejects.toThrow(/over the 4-byte limit/);
    await expect(ws.readFile(path.join(dir, 'sub'), 4)).rejects.toThrow(/is a directory/);
  });

  it('reads a file in pieces, up to the bytes asked for', async () => {
    const data = Buffer.alloc(5 << 20, 7);
    fs.writeFileSync(path.join(dir, 'big'), data);
    const sizes: number[] = [];
    for await (const part of localWorkspace(dir).readPieces(path.join(dir, 'big'), data.length - 1)) sizes.push(part.length);
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(data.length - 1);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(1 << 20);
  });

  /**
   * The editor's write, held to the same three rules the host keeps: through the link, mode kept,
   * stale refused. A file written this way must look to the next reader exactly like one the
   * person saved in an editor of their own.
   */
  it('writes atomically through a symlink, keeps the mode and refuses a stale version', async () => {
    const ws = localWorkspace(dir);
    const real = path.join(dir, 'real.txt');
    const link = path.join(dir, 'link.txt');
    fs.writeFileSync(real, 'first\n');
    fs.chmodSync(real, 0o640); // Not as it is made: the umask of whoever runs this would have a say.
    fs.symlinkSync(real, link);
    const before = fs.statSync(real);

    const out = await ws.writeFile(link, Buffer.from('second\n'), {
      size: before.size,
      mtimeMs: Math.trunc(before.mtimeMs),
    });
    const after = fs.statSync(real);
    expect(fs.readFileSync(real, 'utf8')).toBe('second\n');
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(after.mode & 0o777).toBe(0o640);
    expect(out).toEqual({ size: after.size, mtimeMs: Math.trunc(after.mtimeMs) });

    // Someone else changes it; the old baseline is now a conflict and nothing is written.
    fs.writeFileSync(real, 'not ours\n');
    await expect(
      ws.writeFile(real, Buffer.from('from the page\n'), { size: out.size, mtimeMs: out.mtimeMs })
    ).rejects.toBeInstanceOf(WorkspaceConflictError);
    expect(fs.readFileSync(real, 'utf8')).toBe('not ours\n');

    // The content hash catches what size and mtime cannot: a same-length body with the timestamp
    // put back.
    const bytesNow = fs.readFileSync(real);
    const sha = createHash('sha256').update(bytesNow).digest('hex');
    const now = fs.statSync(real);
    fs.writeFileSync(real, 'seconD\n');
    fs.utimesSync(real, now.atime, now.mtime);
    await expect(
      ws.writeFile(real, Buffer.from('mine\n'), {
        size: now.size,
        mtimeMs: Math.trunc(now.mtimeMs),
        sha256: sha,
      })
    ).rejects.toBeInstanceOf(WorkspaceConflictError);
    // The right hash writes.
    await ws.writeFile(real, Buffer.from('mine\n'), {
      size: fs.statSync(real).size,
      mtimeMs: Math.trunc(fs.statSync(real).mtimeMs),
      sha256: createHash('sha256').update(fs.readFileSync(real)).digest('hex'),
    });
    expect(fs.readFileSync(real, 'utf8')).toBe('mine\n');
    // Put the umask-default case back on a fresh file.
    fs.rmSync(real);

    // A new file gets the umask's answer, never 0600.
    const created = await ws.writeFile(path.join(dir, 'new.txt'), Buffer.from('x\n'), { missing: true });
    expect(created.size).toBe(2);
    const umask = process.umask();
    expect(fs.statSync(path.join(dir, 'new.txt')).mode & 0o777).toBe(0o666 & ~umask);
    // Expecting a new file where one exists is a conflict too, and so is a missing file expected
    // to be there.
    await expect(ws.writeFile(path.join(dir, 'new.txt'), Buffer.from('y'), { missing: true })).rejects.toBeInstanceOf(
      WorkspaceConflictError
    );
    await expect(ws.writeFile(path.join(dir, 'gone.txt'), Buffer.from('y'), { size: 1, mtimeMs: 1 })).rejects.toBeInstanceOf(
      WorkspaceConflictError
    );
    // No temporary left behind.
    expect(fs.readdirSync(dir).filter((n) => n.includes('.tmp-'))).toEqual([]);
  });

  it('renames and removes inside the workspace only, and never a tree', async () => {
    const ws = localWorkspace(dir);
    fs.mkdirSync(path.join(dir, 'sub'));
    fs.mkdirSync(path.join(dir, 'full'));
    fs.writeFileSync(path.join(dir, 'full', 'keep'), 'k');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'a');

    await ws.rename(path.join(dir, 'a.txt'), path.join(dir, 'b.txt'));
    expect(fs.readFileSync(path.join(dir, 'b.txt'), 'utf8')).toBe('a');
    await expect(ws.rename(path.join(dir, 'b.txt'), path.join(dir, 'b.txt'))).rejects.toThrow(/already there/);
    await expect(ws.rename(path.join(dir, 'b.txt'), path.join(dir, '..', 'out.txt'))).rejects.toThrow(/not both under/);

    expect(await ws.remove(path.join(dir, 'b.txt'))).toEqual({ removed: true });
    expect(await ws.remove(path.join(dir, 'sub'))).toEqual({ removed: true });
    // Deleting what is already gone is the same answer the host gives, not an error.
    expect(await ws.remove(path.join(dir, 'b.txt'))).toEqual({ removed: false });
    // A directory with something in it is an answer the caller can explain, not a thrown errno.
    expect(await ws.remove(path.join(dir, 'full'))).toEqual({ removed: false, notEmpty: true });
    expect(fs.existsSync(path.join(dir, 'full', 'keep'))).toBe(true);
    await expect(ws.remove(path.join(dir, '..'))).rejects.toThrow(/not under/);
  });
});

describe('sameContent', () => {
  it('answers whether a file still has these bytes, and false when it cannot be read', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sha-'));
    try {
      const file = path.join(dir, 'a.txt');
      fs.writeFileSync(file, 'abc');
      const sha = createHash('sha256').update('abc').digest('hex');
      expect(await sameContent(file, sha)).toBe(true);
      expect(await sameContent(file, 'b'.repeat(64))).toBe(false);
      // A path that cannot be read (here a directory) is "not this content", which the write
      // turns into a conflict — the same answer the host gives.
      expect(await sameContent(dir, sha)).toBe(false);
      expect(await sameContent(path.join(dir, 'missing'), sha)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('remoteWorkspace', () => {
  it('runs on the host in the root, with the default cap and timeout, and normalises the answer', async () => {
    const seen: unknown[] = [];
    const ws = remoteWorkspace(
      {
        id: 'devbox',
        run: async (o) => {
          seen.push(o);
          return { code: 0, output: Buffer.from('ok'), truncated: true };
        },
        stat: async () => ({ exists: false }),
        listDir: async () => [],
        readFile: async () => Buffer.alloc(0),
        readPieces: async function* () {},
        editWrite: async () => ({ ok: true as const, mtimeMs: 1, size: 2 }),
        stageWrite: async () => ({ size: 0 }),
        stageCommit: async () => ({ ok: true as const, mtimeMs: 1, size: 2 }),
        stageAbort: async () => ({ removed: false }),
        mkdirp: async () => {},
        renameEntry: async () => {},
        removeEntry: async () => ({ removed: true }),
      },
      '~/work'
    );
    expect(ws.host).toBe('devbox');
    const r = await ws.run(['git', 'status']);
    expect(seen[0]).toMatchObject({ argv: ['git', 'status'], cwd: '~/work', timeoutMs: 30_000, max: 1 << 20 });
    expect(r).toEqual({ code: 0, output: Buffer.from('ok'), stderr: '', truncated: true, timedOut: false });
  });

  it('gives up on a host that does not answer, as a timeout, and reports one it could not reach', async () => {
    const quiet = {
      id: 'devbox',
      // A link that is down: the request queues and nothing comes back until it is cancelled.
      run: (_o: unknown, signal?: AbortSignal) =>
        new Promise<never>((_resolve, reject) => signal?.addEventListener('abort', () => reject(new Error('cancelled')))),
      stat: async () => ({ exists: false }),
      listDir: async () => [],
      readFile: async () => Buffer.alloc(0),
      readPieces: async function* () {},
      editWrite: async () => ({ ok: true as const, mtimeMs: 1, size: 2 }),
      stageWrite: async () => ({ size: 0 }),
      stageCommit: async () => ({ ok: true as const, mtimeMs: 1, size: 2 }),
      stageAbort: async () => ({ removed: false }),
      mkdirp: async () => {},
      renameEntry: async () => {},
      removeEntry: async () => ({ removed: true }),
    };
    vi.useFakeTimers();
    try {
      const pending = remoteWorkspace(quiet, '~/w').run(['git', 'status'], { timeoutMs: 1000 });
      await vi.advanceTimersByTimeAsync(1000 + LINK_GRACE_MS);
      expect(await pending).toMatchObject({ code: null, timedOut: true, noAnswer: true });
    } finally {
      vi.useRealTimers();
    }
    const unreachable = { ...quiet, run: async () => Promise.reject(new Error('could not reach devbox: no route')) };
    expect(await remoteWorkspace(unreachable, '~/w').run(['true'])).toMatchObject({
      code: null,
      timedOut: false,
      spawnError: 'could not reach devbox: no route',
      noAnswer: true,
    });
  });

  it('answers with the new size and mtime, and turns the host conflict into the typed error', async () => {
    const calls: unknown[] = [];
    let answer:
      | { ok: true; mtimeMs: number; size: number }
      | { ok: false; conflict: true; exists: boolean; size?: number; mtimeMs?: number } = {
      ok: true,
      mtimeMs: 7,
      size: 3,
    };
    const ws = remoteWorkspace(
      {
        id: 'devbox',
        run: async () => ({ code: 0, output: Buffer.alloc(0), truncated: false }),
        stat: async () => ({ exists: true, dir: false, size: 3, mtimeMs: 7, mode: 0o640 }),
        listDir: async () => [],
        readFile: async () => Buffer.alloc(0),
        readPieces: async function* () {},
        editWrite: async (p, data, expect) => {
          calls.push({ p, data: Buffer.from(data).toString(), expect });
          return answer;
        },
        stageWrite: async () => ({ size: 0 }),
        stageCommit: async () => ({ ok: true as const, mtimeMs: 1, size: 2 }),
        stageAbort: async () => ({ removed: false }),
        mkdirp: async () => {},
        renameEntry: async (from, to, owned) => {
          calls.push({ rename: [from, to, owned] });
        },
        removeEntry: async (p, owned) => {
          calls.push({ remove: [p, owned] });
          return { removed: true };
        },
      },
      '~/work'
    );
    expect(await ws.writeFile('~/work/a.txt', Buffer.from('abc'), { size: 3, mtimeMs: 7, sha256: 'f'.repeat(64) })).toEqual({
      mtimeMs: 7,
      size: 3,
    });
    expect(calls[0]).toEqual({
      p: '~/work/a.txt',
      data: 'abc',
      expect: { size: 3, mtimeMs: 7, sha256: 'f'.repeat(64) },
    });

    answer = { ok: false, conflict: true, exists: true, size: 9, mtimeMs: 8 };
    const err = await ws.writeFile('~/work/a.txt', Buffer.from('x'), { size: 3, mtimeMs: 7 }).catch((e) => e);
    expect(err).toBeInstanceOf(WorkspaceConflictError);
    expect(err).toMatchObject({ exists: true, size: 9, mtimeMs: 8 });

    await ws.rename('~/work/a.txt', '~/work/b.txt');
    await ws.remove('~/work/b.txt');
    // Both stay inside the workspace root the host is told about.
    expect(calls.slice(-2)).toEqual([
      { rename: ['~/work/a.txt', '~/work/b.txt', '~/work'] },
      { remove: ['~/work/b.txt', '~/work'] },
    ]);
    // An extra root is passed through as the fence.
    expect(await ws.remove('/mnt/other/x', '/mnt/other')).toEqual({ removed: true });
    expect(calls.at(-1)).toEqual({ remove: ['/mnt/other/x', '/mnt/other'] });
  });
});

describe('remoteWorkspace writing more than one frame holds', () => {
  const BIG = Buffer.alloc((9 << 20) + 3, 'fleetherd ');
  let dir: string;
  let calls: string[];
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-host-'));
    calls = [];
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  type Host = Parameters<typeof remoteWorkspace>[0];
  /** The helper's own rules (remote/ops.go), over a directory here. */
  function onHost(over: Partial<Host> = {}): Host {
    const unused = async (): Promise<never> => Promise.reject(new Error('not expected here'));
    const staged = new Map<string, { path: string; target: string; tmp: string; size: number }>();
    const resolveTarget = (p: string): string => {
      const lst = fs.lstatSync(p, { throwIfNoEntry: false });
      return lst?.isSymbolicLink() ? fs.realpathSync(p) : p;
    };
    return {
      id: 'devbox',
      run: unused,
      listDir: unused,
      readFile: unused,
      readPieces: async function* () {},
      mkdirp: unused,
      renameEntry: unused,
      removeEntry: unused,
      editWrite: async (_p, data) => {
        calls.push('editWrite');
        return { ok: true, mtimeMs: 1, size: data.length };
      },
      stat: async (p) => {
        const st = fs.statSync(p, { throwIfNoEntry: false });
        return st ? { exists: true, dir: st.isDirectory(), size: st.size, mtimeMs: Math.trunc(st.mtimeMs) } : { exists: false };
      },
      stageWrite: async (id, p, offset, data) => {
        calls.push(`stage ${data.length}`);
        if (offset === 0) {
          const target = resolveTarget(p);
          const st = fs.statSync(target, { throwIfNoEntry: false });
          if (st?.isDirectory()) throw new Error(`${p} is a directory`);
          const parent = path.dirname(target);
          if (!fs.statSync(parent, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${parent} is not a directory`);
          const tmp = path.join(parent, `.fleetherd-upload-${id}`);
          fs.writeFileSync(tmp, data, { mode: 0o666, flag: 'wx' });
          staged.set(id, { path: p, target, tmp, size: data.length });
          return { size: data.length };
        }
        const u = staged.get(id);
        if (!u) throw new Error(`unknown upload ${id}`);
        if (offset !== u.size) throw new Error(`offset ${offset} does not match ${u.size}`);
        fs.appendFileSync(u.tmp, data);
        u.size += data.length;
        return { size: u.size };
      },
      stageCommit: async (id, p, totalBytes, expect) => {
        calls.push('commit');
        const u = staged.get(id);
        staged.delete(id);
        if (!u) throw new Error(`unknown upload ${id}`);
        try {
          if (u.size !== totalBytes) throw new Error(`${u.size} of ${totalBytes} bytes arrived`);
          const target = resolveTarget(p);
          const st = fs.statSync(target, { throwIfNoEntry: false });
          if (expect.missing && !expect.force && st) {
            fs.rmSync(u.tmp, { force: true });
            return { ok: false, conflict: true, exists: true, size: st.size, mtimeMs: Math.trunc(st.mtimeMs) };
          }
          if (st) fs.chmodSync(u.tmp, st.mode & 0o777);
          fs.renameSync(u.tmp, target);
          const after = fs.statSync(target);
          return { ok: true, size: after.size, mtimeMs: Math.trunc(after.mtimeMs) };
        } catch (e) {
          fs.rmSync(u.tmp, { force: true });
          throw e;
        }
      },
      stageAbort: async (id) => {
        calls.push('abort');
        const u = staged.get(id);
        staged.delete(id);
        if (!u) return { removed: false };
        const there = fs.existsSync(u.tmp);
        fs.rmSync(u.tmp, { force: true });
        return { removed: there };
      },
      ...over,
    };
  }

  it('places a new file whole, a piece at a time, with the mode any new file gets', async () => {
    const file = path.join(dir, 'video.bin');
    const out = await remoteWorkspace(onHost(), dir).writeFile(file, BIG, { missing: true });
    expect(out).toMatchObject({ size: BIG.length });
    expect(fs.readFileSync(file).equals(BIG)).toBe(true);
    expect(fs.statSync(file).mode & 0o777).toBe(0o666 & ~process.umask());
    expect(fs.readdirSync(dir)).toEqual(['video.bin']);
    expect(calls).toEqual([...Array<string>(9).fill(`stage ${1 << 20}`), 'stage 3', 'commit']);
  });

  it('leaves what one frame holds to the checked write', async () => {
    await remoteWorkspace(onHost(), dir).writeFile(path.join(dir, 'a'), Buffer.alloc(8 << 20), { missing: true });
    expect(calls).toEqual(['editWrite']);
  });

  it('answers with a conflict for a name that is taken, before it writes and when it appears meanwhile', async () => {
    const file = path.join(dir, 'video.bin');
    fs.writeFileSync(file, 'theirs');
    const err = await remoteWorkspace(onHost(), dir).writeFile(file, BIG, { missing: true }).catch((e) => e);
    expect(err).toBeInstanceOf(WorkspaceConflictError);
    expect(err).toMatchObject({ exists: true, size: 6 });
    expect(calls).toEqual([]);

    const late = path.join(dir, 'late.bin');
    const host = onHost();
    const racing: Host = {
      ...host,
      stageWrite: async (id, p, offset, data, t) => {
        if (data.length === 3) fs.writeFileSync(late, 'also theirs');
        return host.stageWrite(id, p, offset, data, t);
      },
    };
    const raced = await remoteWorkspace(racing, dir).writeFile(late, BIG, { missing: true }).catch((e) => e);
    expect(raced).toBeInstanceOf(WorkspaceConflictError);
    expect(raced).toMatchObject({ exists: true, size: 11 });
    expect(fs.readFileSync(late, 'utf8')).toBe('also theirs');
    await vi.waitFor(() => expect(fs.readdirSync(dir).sort()).toEqual(['late.bin', 'video.bin']));
  });

  it('replaces a file and follows symlinks when forced, keeping mode, and refuses missing parent or dir', async () => {
    const real = path.join(dir, 'real.bin');
    fs.writeFileSync(real, 'theirs', { mode: 0o640 });
    fs.chmodSync(real, 0o640);
    fs.symlinkSync(real, path.join(dir, 'link.bin'));
    const ws = remoteWorkspace(onHost(), dir);
    expect(await ws.writeFile(real, BIG, { force: true })).toMatchObject({ size: BIG.length });
    expect(fs.readFileSync(real).equals(BIG)).toBe(true);
    expect(fs.statSync(real).mode & 0o777).toBe(0o640);

    const alt = Buffer.alloc(BIG.length, 'alt ');
    expect(await ws.writeFile(path.join(dir, 'link.bin'), alt, { force: true })).toMatchObject({ size: alt.length });
    expect(fs.readFileSync(real).equals(alt)).toBe(true);
    expect(fs.statSync(real).mode & 0o777).toBe(0o640);
    expect(fs.lstatSync(path.join(dir, 'link.bin')).isSymbolicLink()).toBe(true);
    await expect(ws.writeFile(path.join(dir, 'gone', 'x'), BIG, { missing: true })).rejects.toThrow(/is not a directory/);
    await expect(ws.writeFile(dir, BIG, { force: true })).rejects.toThrow(/is a directory/);
    // Told to replace what is no longer there is a new file.
    expect(await ws.writeFile(path.join(dir, 'new.bin'), BIG, { force: true })).toMatchObject({ size: BIG.length });
  });

  it('leaves nothing behind when a piece fails, or when fewer bytes arrived than were sent', async () => {
    const host = onHost();
    let n = 0;
    const failing: Host = {
      ...host,
      stageWrite: async (id, p, offset, data, t) => {
        if (++n === 4) throw new Error('no space left on device');
        return host.stageWrite(id, p, offset, data, t);
      },
    };
    const file = path.join(dir, 'video.bin');
    await expect(remoteWorkspace(failing, dir).writeFile(file, BIG, { missing: true })).rejects.toThrow(/no space left/);
    await vi.waitFor(() => expect(fs.readdirSync(dir)).toEqual([]));

    const short: Host = {
      ...host,
      stageWrite: (id, p, offset, data, t) => host.stageWrite(id, p, offset, data.length === 3 ? data.subarray(1) : data, t),
    };
    await expect(remoteWorkspace(short, dir).writeFile(file, BIG, { missing: true })).rejects.toThrow(/arrived/);
    await vi.waitFor(() => expect(fs.readdirSync(dir)).toEqual([]));
  });

  it('gives up on a host that stops answering, and clears up once that piece has settled', async () => {
    vi.useFakeTimers();
    const host = onHost();
    let comeBack = (): void => undefined;
    const silent: Host = {
      ...host,
      stageWrite: async (id, p, offset, data, t) => {
        if (calls.length === 2) await new Promise<void>((resolve) => (comeBack = resolve));
        return host.stageWrite(id, p, offset, data, t);
      },
    };
    const out = remoteWorkspace(silent, dir).writeFile(path.join(dir, 'video.bin'), BIG, { missing: true }).catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(REMOTE_OP_TIMEOUT_MS);
    expect(await out).toMatchObject({ message: expect.stringMatching(/did not answer/) });
    // Removed now, the piece still on its way would put the file back.
    expect(calls).not.toContain('abort');
    expect(fs.readdirSync(dir)).toHaveLength(1);
    comeBack();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.at(-1)).toBe('abort');
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('says in the log what it could not delete when abort fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const host = onHost();
    const stuck: Host = {
      ...host,
      stageCommit: async () => Promise.reject(new Error('read-only file system')),
      stageAbort: async () => Promise.reject(new Error('read-only file system')),
    };
    await expect(remoteWorkspace(stuck, dir).writeFile(path.join(dir, 'a.bin'), BIG, { missing: true })).rejects.toThrow(/read-only/);
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringMatching(/devbox:.*could not be deleted.*read-only/)));
  });
});

describe('RemoteHost.readPieces', () => {
  it('asks for a file a megabyte at a time, and never for more than was wanted', async () => {
    const asked: Array<{ offset: number; max: number }> = [];
    const file = Buffer.alloc((2 << 20) + 5, 3);
    const host = Object.create(RemoteHost.prototype) as RemoteHost;
    Object.assign(host, {
      rpc: async (_op: string, a: { offset: number; max: number }) => {
        asked.push({ offset: a.offset, max: a.max });
        return { res: { size: file.length }, body: file.subarray(a.offset, a.offset + a.max) };
      },
    });
    const read = async (max: number): Promise<number> => {
      let n = 0;
      for await (const part of host.readPieces('/srv/f', max)) n += part.length;
      return n;
    };
    expect(await read((1 << 20) + 1)).toBe((1 << 20) + 1);
    expect(asked).toEqual([
      { offset: 0, max: 1 << 20 },
      { offset: 1 << 20, max: 1 },
    ]);
    // Shorter than it was when it was asked about: what is there, and the end of it.
    expect(await read(file.length + 10)).toBe(file.length);
  });
});

describe('workspaceOn', () => {
  it('names this machine as local, and no machine that is not configured', () => {
    const here = workspaceOn('local', os.tmpdir());
    expect(here?.host).toBe('local');
    expect(here?.root).toBe(os.tmpdir());
    expect(workspaceOn('not-a-configured-host', '~')).toBeUndefined();
  });
});
