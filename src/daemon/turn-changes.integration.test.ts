import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ConversationRef } from '../core/conversation.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import { remoteBinary } from '../remote/binaries.js';
import { RemoteHost } from '../remote/host.js';
import { hasGo, localHosts, type LocalHosts } from '../remote/local-host.test-helpers.js';
import { TurnChanges } from './turn-changes.js';
import { localWorkspace, remoteWorkspace, type Workspace } from './workspace.js';

/**
 * What the real fleetherd-remote answers for a command whose directory is gone is what tells
 * "the directory went" from "the host did not answer", so this holds it to that.
 */
describe.skipIf(!hasGo)('turn changes on a real host', () => {
  const ID = 'web#main#aaaabbbb';
  const REF: ConversationRef = { platform: 'web', channel: 'main', thread: 'aaaabbbb', kind: 'direct', user: 'owner' };
  let local: LocalHosts;
  let host: RemoteHost;
  let home: string;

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
  }, 120_000);
  afterAll(() => {
    host?.close();
    local?.cleanUp();
  });

  it('opens a turn whose directory was deleted since, after a restart too', async () => {
    const tree = path.join(home, 'tree');
    fs.mkdirSync(tree);
    execFileSync('git', ['init', '-q'], { cwd: tree });
    fs.writeFileSync(path.join(tree, 'a.txt'), 'one\n');
    fs.writeFileSync(path.join(tree, 'gone.txt'), 'bye\n');
    const dir = path.join(home, 'state');
    const gateway = (ws: Workspace = remoteWorkspace(host, '~/tree')): TurnChanges =>
      new TurnChanges({ dir, clock: { now: () => 0 }, workspaceFor: () => ws, log: () => {}, startTimeoutMs: 30_000 });

    const changes = gateway();
    let attached = (): void => {};
    const shown = new Promise<void>((resolve) => (attached = resolve));
    const page = { workbench: { attachTurnChanges: () => attached() } } as unknown as PlatformAdapter;
    const handle = await changes.start(ID, REF, page, { channel: 'main', thread: 'aaaabbbb' });
    expect(handle).toBeDefined();
    fs.writeFileSync(path.join(tree, 'a.txt'), 'ONE\n');
    fs.writeFileSync(path.join(tree, 'new.txt'), 'new\n');
    fs.rmSync(path.join(tree, 'gone.txt'));
    changes.finish(handle!);
    await shown;
    fs.rmSync(tree, { recursive: true });

    for (const c of [changes, gateway()]) {
      const list = await c.status(ID, REF, 1);
      if (!list.ok) throw new Error(list.text);
      expect(list.files.map((f) => [f.path, f.status, f.additions, f.deletions])).toEqual([
        ['a.txt', 'modified', 1, 1],
        ['gone.txt', 'deleted', 0, 1],
        ['new.txt', 'added', 1, 0],
      ]);
      const sides: unknown[] = [];
      for (const { path: p } of list.files) {
        const f = await c.file(ID, REF, 1, p);
        if (!f.ok) throw new Error(f.text);
        expect(f.tooLarge).toBeUndefined();
        expect(f.patch).toContain('@@');
        sides.push([f.original, f.modified]);
      }
      expect(sides).toEqual([['one\n', 'ONE\n'], ['bye\n', ''], ['', 'new\n']]);
    }
    expect(fs.existsSync(tree)).toBe(false);

    // The same host, once nothing reaches it.
    const nowhere = new RemoteHost({
      id: 'testhost',
      ns: 'gw1',
      epoch: 'E1',
      transport: () => local.transport(home)('echo "TCR-ERROR no route"'),
      binary: (arch) => remoteBinary(arch, local.binDir),
    });
    expect(await gateway(remoteWorkspace(nowhere, '~/tree')).status(ID, REF, 1)).toMatchObject({
      ok: false,
      text: 'the repository is no longer reachable on that machine',
    });

    // The topic is on the gateway's machine by now; its turn is still on the host.
    const moved = (there: Workspace | undefined): TurnChanges =>
      new TurnChanges({ dir, clock: { now: () => 0 }, workspaceFor: () => localWorkspace(home), workspaceOn: () => there, log: () => {} });
    const back = moved(remoteWorkspace(host, tree));
    expect(await back.status(ID, REF, 1)).toEqual(await gateway().status(ID, REF, 1));
    expect(await back.file(ID, REF, 1, 'a.txt')).toMatchObject({ ok: true, original: 'one\n', modified: 'ONE\n' });
    expect(await moved(remoteWorkspace(nowhere, tree)).status(ID, REF, 1)).toMatchObject({
      ok: false,
      away: { host: 'testhost', why: 'offline' },
    });
    nowhere.close();
  }, 60_000);
});
