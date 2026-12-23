import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { remoteBinary } from '../remote/binaries.js';
import { RemoteHost } from '../remote/host.js';
import { hasGo, localHosts, type LocalHosts } from '../remote/local-host.test-helpers.js';
import { WorkspaceConflictError, WorkspaceReplaceError, remoteWorkspace, type Workspace } from './workspace.js';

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
    const write = host.writeFile.bind(host);
    host.writeFile = async (p, data, mode, o) => {
      if (seen.push(data.length) === 4) local.killTransports();
      await write(p, data, mode, o);
    };
    const out = await ws.writeFile('~/one/video.bin', BIG, { missing: true });
    host.writeFile = write;
    expect(out.size).toBe(BIG.length);
    expect(seen).toHaveLength(10);
    const file = path.join(dir, 'video.bin');
    expect(fs.readFileSync(file).equals(BIG)).toBe(true);
    expect(fs.statSync(file).mode & 0o777).toBe(0o666 & ~process.umask());
    expect(fs.readdirSync(dir)).toEqual(['video.bin']);
  }, 60_000);

  it('never touches what has the name already, a link to nowhere included', async () => {
    const dir = dirIn('two');
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'theirs', { mode: 0o640 });
    fs.symlinkSync(path.join(dir, 'nowhere'), path.join(dir, 'dangling'));
    await expect(ws.writeFile('~/two/notes.txt', BIG, { missing: true })).rejects.toBeInstanceOf(WorkspaceConflictError);
    await expect(ws.writeFile('~/two/notes.txt', BIG, { force: true })).rejects.toBeInstanceOf(WorkspaceReplaceError);
    await expect(ws.writeFile('~/two/dangling', BIG, { missing: true })).rejects.toThrow(/already there/);
    expect(fs.readFileSync(path.join(dir, 'notes.txt'), 'utf8')).toBe('theirs');
    expect(fs.lstatSync(path.join(dir, 'dangling')).isSymbolicLink()).toBe(true);
    await expect.poll(() => fs.readdirSync(dir).sort()).toEqual(['dangling', 'notes.txt']);
  }, 60_000);
});
