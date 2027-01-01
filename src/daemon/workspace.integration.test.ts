import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { remoteBinary } from '../remote/binaries.js';
import { RemoteHost } from '../remote/host.js';
import { hasGo, localHosts, type LocalHosts } from '../remote/local-host.test-helpers.js';
import { WorkspaceConflictError, remoteWorkspace, type Workspace } from './workspace.js';

/**
 * A write larger than one frame leans on what the helper's plain operations do — an append, a
 * rename that refuses, the umask — so this holds them to it with the real fleetherd-remote.
 */
describe.skipIf(!hasGo)('a large write on a real host', () => {
  const BIG = Buffer.from(Array.from({ length: (9 << 20) + 5 }, (_, i) => (i * 7 + (i >> 11)) & 0xff));
  let local: LocalHosts;
  let host: RemoteHost;
  let home: string;
  let ws: Workspace;

  beforeAll(() => {
    local = localHosts();
    home = local.newHome();
    host = new RemoteHost({
      id: 'testhost',
      ns: 'gw1',
      epoch: 'E1',
      transport: local.transport(home),
      binary: (arch) => remoteBinary(arch, local.binDir),
    });
    ws = remoteWorkspace(host, '~');
  }, 120_000);
  afterAll(() => {
    host?.close();
    local?.cleanUp();
  });

  const dirIn = (name: string): string => {
    fs.mkdirSync(path.join(home, name));
    return path.join(home, name);
  };

  it('places it whole, with an ordinary mode, through a connection that drops on the way', async () => {
    const dir = dirIn('one');
    const seen: number[] = [];
    const stage = host.stageWrite.bind(host);
    host.stageWrite = async (id, p, off, data, t) => {
      if (seen.push(data.length) === 4) local.killTransports();
      return stage(id, p, off, data, t);
    };
    const out = await ws.writeFile('~/one/video.bin', BIG, { missing: true });
    host.stageWrite = stage;
    expect(out.size).toBe(BIG.length);
    expect(seen).toHaveLength(10);
    const file = path.join(dir, 'video.bin');
    expect(fs.readFileSync(file).equals(BIG)).toBe(true);
    expect(fs.statSync(file).mode & 0o777).toBe(0o666 & ~process.umask());
    expect(fs.readdirSync(dir)).toEqual(['video.bin']);
  }, 60_000);

  it('overwrites existing files and follows symlinks when forced, keeping mode, while refusing conflicts and dangling links', async () => {
    const dir = dirIn('two');
    const notes = path.join(dir, 'notes.txt');
    fs.writeFileSync(notes, 'theirs', { mode: 0o640 });
    fs.chmodSync(notes, 0o640);
    const target = path.join(dir, 'target.bin');
    fs.writeFileSync(target, 'old-target', { mode: 0o640 });
    fs.chmodSync(target, 0o640);
    const link = path.join(dir, 'link.bin');
    fs.symlinkSync(target, link);
    fs.symlinkSync(path.join(dir, 'nowhere'), path.join(dir, 'dangling'));

    await expect(ws.writeFile('~/two/notes.txt', BIG, { missing: true })).rejects.toBeInstanceOf(WorkspaceConflictError);
    expect(fs.readFileSync(notes, 'utf8')).toBe('theirs');

    const out = await ws.writeFile('~/two/notes.txt', BIG, { force: true });
    expect(out.size).toBe(BIG.length);
    expect(fs.readFileSync(notes).equals(BIG)).toBe(true);
    expect(fs.statSync(notes).mode & 0o777).toBe(0o640);

    const outLink = await ws.writeFile('~/two/link.bin', BIG, { force: true });
    expect(outLink.size).toBe(BIG.length);
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(target).equals(BIG)).toBe(true);
    expect(fs.statSync(target).mode & 0o777).toBe(0o640);

    await expect(ws.writeFile('~/two/dangling', BIG, { missing: true })).rejects.toThrow();
    await expect(ws.writeFile('~/two/dangling', BIG, { force: true })).rejects.toThrow();
    expect(fs.lstatSync(path.join(dir, 'dangling')).isSymbolicLink()).toBe(true);
    await expect.poll(() => fs.readdirSync(dir).sort()).toEqual(['dangling', 'link.bin', 'notes.txt', 'target.bin']);
  }, 60_000);

  it('cleans up staged upload leftovers when a gateway is killed mid-upload and replaced', async () => {
    const dir = dirIn('three');
    await host.stageWrite('mid-crash', '~/three/huge.bin', 0, Buffer.alloc(1 << 20));
    await host.stageWrite('mid-crash', '~/three/huge.bin', 1 << 20, Buffer.alloc(1 << 20));
    expect(fs.readdirSync(dir).some((n) => n.startsWith('.fleetherd-upload-'))).toBe(true);

    // Simulate the gateway dying abruptly and a new gateway process connecting with a new epoch.
    host.close();
    host = new RemoteHost({
      id: 'testhost',
      ns: 'gw1',
      epoch: 'E2',
      transport: local.transport(home),
      binary: (arch) => remoteBinary(arch, local.binDir),
    });
    ws = remoteWorkspace(host, '~');
    await ws.stat('~/three');
    await expect.poll(() => fs.readdirSync(dir)).toEqual([]);
  }, 60_000);
});
