import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ConversationAddress, ConversationRef } from '../core/conversation.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import type { TurnChangeEntry } from '../platform/workbench.js';
import { useTempDirs } from '../test-utils/temp-dir.test-helpers.js';
import { TurnChanges } from './turn-changes.js';
import { extractToolPaths } from './turn-changes-paths.js';
import type { Workspace } from './workspace.js';
import { localWorkspace } from './workspace.js';

const makeTempDir = useTempDirs();

const ID = 'web#main#multi001';
const REF: ConversationRef = { platform: 'web', channel: 'main', thread: 'multi001', kind: 'direct', user: 'owner' };
const ADDRESS: ConversationAddress = { channel: 'main', thread: 'multi001' };

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

function initCommittedRepo(prefix = 'tc-repo-'): string {
  const dir = makeTempDir(prefix);
  git(dir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'base.txt'), 'line1\nline2\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

async function within(ok: () => boolean | Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await ok()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('condition not met within timeout');
}

function makeHarness(
  cwd: string,
  opts?: {
    ws?: Workspace;
    startTimeoutMs?: number;
    checkpointIntervalMs?: number;
    clock?: { now(): number };
    log?: (msg: string) => void;
    keepTurns?: number;
  }
) {
  const stateDir = makeTempDir('tc-state-');
  const entries: TurnChangeEntry[] = [];
  const platform = {
    workbench: {
      attachTurnChanges: (_addr: ConversationAddress, entry: TurnChangeEntry) => {
        entries.push(entry);
      },
    },
  } as unknown as PlatformAdapter;
  const ws = opts?.ws ?? localWorkspace(cwd);
  const changes = new TurnChanges({
    dir: stateDir,
    clock: opts?.clock ?? { now: () => Date.now() },
    workspaceFor: () => ws,
    workspaceOn: (host) => (host === ws.host ? ws : undefined),
    log: opts?.log ?? (() => {}),
    keepTurns: opts?.keepTurns,
    startTimeoutMs: opts?.startTimeoutMs,
    checkpointIntervalMs: opts?.checkpointIntervalMs,
  });
  return { stateDir, entries, platform, ws, changes };
}

describe('extractToolPaths', () => {
  it('extracts structured file paths, cwd, and absolute/home/relative paths from command text', () => {
    const out = extractToolPaths(
      {
        file_path: '/srv/app/src/index.ts',
        cwd: '../other',
        command: 'git -C ~/repos/lib status && cat ./sub/a.txt && git worktree add .worktrees/feat',
      },
      '/work/main',
      '/home/alice'
    );
    expect(out).toContain('/srv/app/src/index.ts');
    expect(out).toContain('/work/other');
    expect(out).toContain('/home/alice/repos/lib');
    expect(out).toContain('/work/other/sub/a.txt');
    expect(out).toContain('/work/other/.worktrees/feat');
  });

  it('ignores URLs, flags, and non-path tokens', () => {
    const out = extractToolPaths(
      {
        url: 'https://example.com/a/b',
        command: 'curl -s https://example.com/api/v1 --output /tmp/out.json',
      },
      '/work/main',
      '/home/alice'
    );
    expect(out).toContain('/tmp/out.json');
    expect(out.some((p) => p.includes('example.com'))).toBe(false);
  });
});

describe('TurnChanges multi-root tracking', () => {
  it('tracks edit + commit in another repo mentioned mid-turn and sums TurnChangeEntry', async () => {
    const primary = initCommittedRepo('tc-primary-');
    const other = initCommittedRepo('tc-other-');
    const h = makeHarness(primary);

    const handle = await h.changes.start(ID, REF, h.platform, ADDRESS);
    expect(handle).toBeDefined();

    // Agent mentions `other` in a tool call before editing and committing there.
    const ctx = { id: ID, ref: REF, platform: h.platform, address: ADDRESS };
    const h2 = h.changes.observeToolStart(handle, ctx, { file_path: path.join(other, 'base.txt') });
    // Let background discovery finish before editing `other`.
    await new Promise((r) => setTimeout(r, 250));

    fs.writeFileSync(path.join(primary, 'base.txt'), 'line1\nprimary-edit\n');
    fs.writeFileSync(path.join(other, 'base.txt'), 'line1\nother-edit\n');
    fs.writeFileSync(path.join(other, 'added.txt'), 'hello\n');
    const headBefore = git(other, 'rev-parse', 'HEAD');
    git(other, 'add', '.');
    git(other, 'commit', '-q', '-m', 'other change');
    const headAfter = git(other, 'rev-parse', 'HEAD');

    h.changes.observeToolFinish(h2, ctx, { command: `git -C ${other} commit -m "other change"` });
    h.changes.finish(h2!);
    await within(() => h.entries.length === 1);

    // Total across primary (1 file, +1 -1) and other (2 files, +2 -1) = 3 files, +3 -2
    expect(h.entries[0]).toEqual({ turn: 1, files: 3, additions: 3, deletions: 2 });

    // Summary list reads stored records without git and returns both roots.
    const list = h.changes.list(ID);
    expect(list.ok).toBe(true);
    if (!list.ok) throw new Error(list.text);
    expect(list.turns).toHaveLength(1);
    expect(list.turns[0]!.roots).toHaveLength(2);
    expect(list.turns[0]!.roots[0]).toMatchObject({ index: 0, root: primary, files: 1, committed: false });
    expect(list.turns[0]!.roots[1]).toMatchObject({ index: 1, root: other, files: 2, committed: true });
    expect(headBefore).not.toBe(headAfter);

    // Root-scoped status & file
    const st1 = await h.changes.status(ID, REF, 1, 1);
    if (!st1.ok) throw new Error(st1.text);
    expect(st1.repo.root).toBe(other);
    expect(st1.files.map((f) => f.path)).toEqual(['added.txt', 'base.txt']);

    const f1 = await h.changes.file(ID, REF, 1, 'added.txt', 1);
    if (!f1.ok) throw new Error(f1.text);
    expect(f1.modified).toBe('hello\n');
  });

  it('tracks create worktree -> edit -> commit -> merge -> delete without counting whole repo', async () => {
    const primary = initCommittedRepo('tc-wt-main-');
    // Put several existing files in primary so counting whole repo would be obvious.
    for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(primary, `existing-${i}.txt`), `keep ${i}\n`);
    git(primary, 'add', '.');
    git(primary, 'commit', '-q', '-m', 'add existing files');

    const wtDir = path.join(makeTempDir('tc-wt-parent-'), 'feat-wt');
    let now = 1_000_000;
    const h = makeHarness(primary, { clock: { now: () => now }, checkpointIntervalMs: 30_000 });
    const ctx = { id: ID, ref: REF, platform: h.platform, address: ADDRESS };

    const handle = await h.changes.start(ID, REF, h.platform, ADDRESS);
    expect(handle).toBeDefined();

    // Step 1: create worktree
    h.changes.observeToolStart(handle, ctx, { command: `git worktree add -b feat ${wtDir}` });
    git(primary, 'worktree', 'add', '-q', '-b', 'feat', wtDir);
    h.changes.observeToolFinish(handle, ctx, { command: `git worktree add -b feat ${wtDir}` });
    await new Promise((r) => setTimeout(r, 400));

    // Step 2: edit + commit inside worktree
    now += 1_000;
    h.changes.observeToolStart(handle, ctx, { file_path: path.join(wtDir, 'feature.txt') });
    fs.writeFileSync(path.join(wtDir, 'feature.txt'), 'new feature\n');
    git(wtDir, 'add', 'feature.txt');
    git(wtDir, 'commit', '-q', '-m', 'add feature');
    h.changes.observeToolFinish(handle, ctx, { command: `git -C ${wtDir} commit -m "add feature"` });
    await new Promise((r) => setTimeout(r, 400));

    // Step 3: merge into primary and remove worktree
    now += 1_000;
    h.changes.observeToolStart(handle, ctx, { command: `git merge feat && git worktree remove ${wtDir}` });
    git(primary, 'merge', '-q', 'feat');
    git(primary, 'worktree', 'remove', wtDir);
    h.changes.observeToolFinish(handle, ctx, { command: `git merge feat && git worktree remove ${wtDir}` });

    h.changes.finish(handle!);
    await within(() => h.entries.length === 1);

    const list = h.changes.list(ID);
    if (!list.ok) throw new Error(list.text);
    const roots = list.turns[0]!.roots;
    expect(roots).toHaveLength(2);
    // Primary got the merged file (1 file), worktree got only its 1 file (not 6 files!) and is marked deleted + committed.
    const wtSummary = roots.find((r) => r.root === wtDir);
    expect(wtSummary).toBeDefined();
    expect(wtSummary).toMatchObject({ files: 1, additions: 1, deletions: 0, committed: true, deleted: true });

    const wtStatus = await h.changes.status(ID, REF, 1, wtSummary!.index);
    if (!wtStatus.ok) throw new Error(wtStatus.text);
    expect(wtStatus.files.map((f) => f.path)).toEqual(['feature.txt']);

    const wtFile = await h.changes.file(ID, REF, 1, 'feature.txt', wtSummary!.index);
    if (!wtFile.ok) throw new Error(wtFile.text);
    expect(wtFile.modified).toBe('new feature\n');
  });

  it('tracks changes in another git repo when cwd is not a git repo', async () => {
    const nonGit = makeTempDir('tc-nongit-');
    const other = initCommittedRepo('tc-other-nongit-');
    const h = makeHarness(nonGit);
    const ctx = { id: ID, ref: REF, platform: h.platform, address: ADDRESS };

    // start() returns undefined because cwd is not a git repo and no recent roots exist yet.
    const startHandle = await h.changes.start(ID, REF, h.platform, ADDRESS);
    expect(startHandle).toBeUndefined();

    // Tool call mentions `other` -> lazily creates a handle.
    const handle = h.changes.observeToolStart(startHandle, ctx, { file_path: path.join(other, 'base.txt') });
    expect(handle).toBeDefined();
    await new Promise((r) => setTimeout(r, 250));

    fs.writeFileSync(path.join(other, 'base.txt'), 'line1\nedited-from-nongit\n');
    h.changes.observeToolFinish(handle, ctx, { file_path: path.join(other, 'base.txt') });
    h.changes.finish(handle!);
    await within(() => h.entries.length === 1);

    expect(h.entries[0]).toEqual({ turn: 1, files: 1, additions: 1, deletions: 1 });
    const st = await h.changes.status(ID, REF, 1, 0);
    if (!st.ok) throw new Error(st.text);
    expect(st.repo.root).toBe(other);
    expect(st.files.map((f) => f.path)).toEqual(['base.txt']);

    // On turn 2, `other` is now a recent changed root, so start() snapshots it immediately!
    const handle2 = await h.changes.start(ID, REF, h.platform, ADDRESS);
    expect(handle2).toBeDefined();
    fs.writeFileSync(path.join(other, 'turn2.txt'), 'second turn\n');
    h.changes.finish(handle2!);
    await within(() => h.entries.length === 2);
    expect(h.entries[1]).toEqual({ turn: 2, files: 1, additions: 1, deletions: 0 });
  });

  it('excludes an unmentioned sibling worktree edited externally during the turn', async () => {
    const primary = initCommittedRepo('tc-sib-main-');
    const siblingWt = path.join(makeTempDir('tc-sib-parent-'), 'sibling-wt');
    git(primary, 'worktree', 'add', '-q', '-b', 'sib', siblingWt);

    const h = makeHarness(primary);
    const handle = await h.changes.start(ID, REF, h.platform, ADDRESS);
    expect(handle).toBeDefined();

    // Edit primary AND externally edit siblingWt without mentioning siblingWt in any tool call.
    fs.writeFileSync(path.join(primary, 'base.txt'), 'line1\nprimary\n');
    fs.writeFileSync(path.join(siblingWt, 'external.txt'), 'external edit\n');

    h.changes.finish(handle!);
    await within(() => h.entries.length === 1);

    const list = h.changes.list(ID);
    if (!list.ok) throw new Error(list.text);
    expect(list.turns[0]!.roots).toHaveLength(1);
    expect(list.turns[0]!.roots[0]!.root).toBe(primary);
  });

  it('reads legacy turn-changes.json records without roots array', async () => {
    const primary = initCommittedRepo('tc-legacy-');
    const h = makeHarness(primary);

    // Run one turn to create real snapshot trees, then rewrite turn-changes.json in legacy format.
    const handle = await h.changes.start(ID, REF, h.platform, ADDRESS);
    fs.writeFileSync(path.join(primary, 'base.txt'), 'line1\nlegacy-edit\n');
    h.changes.finish(handle!);
    await within(() => h.entries.length === 1);

    const filePath = path.join(h.stateDir, 'turn-changes.json');
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const rec = raw.conversations[ID].turns[0];
    delete rec.roots;
    delete rec.startHead;
    delete rec.endHead;
    delete rec.committed;
    delete rec.deleted;
    fs.writeFileSync(filePath, JSON.stringify(raw));

    const reloaded = new TurnChanges({
      dir: h.stateDir,
      clock: { now: () => Date.now() },
      workspaceFor: () => h.ws,
      log: () => {},
    });

    const st = await reloaded.status(ID, REF, 1);
    if (!st.ok) throw new Error(st.text);
    expect(st.files.map((f) => f.path)).toEqual(['base.txt']);

    const list = reloaded.list(ID);
    if (!list.ok) throw new Error(list.text);
    expect(list.turns).toHaveLength(1);
    expect(list.turns[0]!.roots).toHaveLength(1);
    expect(list.turns[0]!.roots[0]!.root).toBe(primary);
  });

  it('rejects out-of-record root index in status and file', async () => {
    const primary = initCommittedRepo('tc-badroot-');
    const h = makeHarness(primary);

    const handle = await h.changes.start(ID, REF, h.platform, ADDRESS);
    fs.writeFileSync(path.join(primary, 'base.txt'), 'line1\nchange\n');
    h.changes.finish(handle!);
    await within(() => h.entries.length === 1);

    expect((await h.changes.status(ID, REF, 1, 1)).ok).toBe(false);
    expect((await h.changes.status(ID, REF, 1, -1)).ok).toBe(false);
    expect((await h.changes.file(ID, REF, 1, 'base.txt', 1)).ok).toBe(false);
    expect((await h.changes.file(ID, REF, 1, 'base.txt', -1)).ok).toBe(false);
  });

  it('drops unchanged extra roots at turn end, keeps primary, enforces 6-root cap, and cleans refs across all roots', async () => {
    const primary = initCommittedRepo('tc-cap-main-');
    const extras = Array.from({ length: 6 }, (_, i) => initCommittedRepo(`tc-cap-extra-${i}-`));
    const logs: string[] = [];
    const h = makeHarness(primary, { log: (m) => logs.push(m) });
    const ctx = { id: ID, ref: REF, platform: h.platform, address: ADDRESS };

    const handle = await h.changes.start(ID, REF, h.platform, ADDRESS);
    expect(handle).toBeDefined();

    // Mention first 5 extra repos (total 6 including primary), let them register, then mention 6th extra (exceeds cap).
    for (const ex of extras.slice(0, 5)) {
      h.changes.observeToolStart(handle, ctx, { file_path: path.join(ex, 'base.txt') });
    }
    await within(() => (handle!.roots?.size ?? 0) === 6);
    h.changes.observeToolStart(handle, ctx, { file_path: path.join(extras[5]!, 'base.txt') });
    await new Promise((r) => setTimeout(r, 150));

    // Only edit extra[0] and extra[5] (extra[5] was over the cap; extras[1..4] are untouched).
    fs.writeFileSync(path.join(extras[0]!, 'base.txt'), 'line1\nedited-extra-0\n');
    fs.writeFileSync(path.join(extras[5]!, 'base.txt'), 'line1\nover-cap\n');

    h.changes.finish(handle!);
    await within(() => h.entries.length === 1);

    expect(logs.some((m) => m.includes('reached max 6 roots'))).toBe(true);
    const list = h.changes.list(ID);
    if (!list.ok) throw new Error(list.text);
    // Primary (unchanged, kept) + extra[0] (changed, kept); extras[1..4] dropped (unchanged); extra[5] ignored (cap).
    const keptPaths = list.turns[0]!.roots.map((r) => r.root);
    expect(keptPaths).toEqual([primary, extras[0]!]);

    // `forget` clears records and releases refs on both primary and extra[0].
    h.changes.forget(ID, REF);
    expect(h.changes.list(ID)).toEqual({ ok: true, turns: [] });
  });

  it('skips a timed-out extra root at start without dropping or marking primary slow, and marks only the extra root slow', async () => {
    const primary = initCommittedRepo('tc-primary-fast-');
    const slowExtra = initCommittedRepo('tc-extra-slow-');
    const realWs = localWorkspace(primary);
    let delaySlowExtra = false;
    const ws: Workspace = {
      ...realWs,
      run(argv, opts) {
        const hitsSlow =
          opts?.cwd === slowExtra ||
          opts?.env?.GIT_WORK_TREE === slowExtra ||
          argv.some((a) => a === slowExtra || a.startsWith(`${slowExtra}/`));
        if (delaySlowExtra && hitsSlow) {
          return new Promise((resolve) => setTimeout(() => resolve(realWs.run(argv, opts)), 1200));
        }
        return realWs.run(argv, opts);
      },
    };
    const h = makeHarness(primary, { ws, startTimeoutMs: 300 });
    const ctx = { id: ID, ref: REF, platform: h.platform, address: ADDRESS };

    // Turn 1: record a change in slowExtra so Turn 2 snapshots it at start alongside primary.
    const h1 = await h.changes.start(ID, REF, h.platform, ADDRESS);
    expect(h1).toBeDefined();
    h.changes.observeToolStart(h1, ctx, { file_path: path.join(slowExtra, 'base.txt') });
    await within(() => (h1?.roots?.size ?? 0) === 2);
    fs.writeFileSync(path.join(slowExtra, 'extra.txt'), 'turn1\n');
    h.changes.finish(h1!);
    await within(() => h.entries.length === 1);

    // Turn 2: slowExtra hangs past startTimeoutMs; primary must still succeed and not be marked slow.
    delaySlowExtra = true;
    const h2 = await h.changes.start(ID, REF, h.platform, ADDRESS);
    expect(h2).toBeDefined();
    expect(h2!.roots?.has(primary)).toBe(true);
    expect(h2!.roots?.has(slowExtra)).toBe(false);
    fs.writeFileSync(path.join(primary, 'base.txt'), 'line1\nturn2-primary\n');
    h.changes.finish(h2!);
    await within(() => h.entries.length === 2);
    expect(h.entries[1]!.files).toBe(1);

    // Turn 3: slowExtra recovers, but stays marked slow while primary still snapshots normally.
    delaySlowExtra = false;
    const h3 = await h.changes.start(ID, REF, h.platform, ADDRESS);
    expect(h3).toBeDefined();
    expect(h3!.roots?.has(primary)).toBe(true);
    expect(h3!.roots?.has(slowExtra)).toBe(false);
    fs.writeFileSync(path.join(primary, 'base.txt'), 'line1\nturn3-primary\n');
    h.changes.finish(h3!);
    await within(() => h.entries.length === 3);
    expect(h.entries[2]!.files).toBe(1);
  });

  it('resolves ~ paths against remote $HOME when remote cwd is not a git repo', async () => {
    const remoteHome = makeTempDir('tc-rhome-');
    const workdir = path.join(remoteHome, 'workdir');
    fs.mkdirSync(workdir, { recursive: true });
    const myrepo = path.join(remoteHome, 'myrepo');
    fs.mkdirSync(myrepo, { recursive: true });
    git(myrepo, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(myrepo, 'base.txt'), 'line1\n');
    git(myrepo, 'add', '.');
    git(myrepo, 'commit', '-q', '-m', 'init');

    const realWs = localWorkspace(workdir);
    const remoteWs: Workspace = {
      ...realWs,
      host: 'remote-box',
      run(argv, opts) {
        return realWs.run(argv, { ...opts, env: { ...opts?.env, HOME: remoteHome } });
      },
    };
    const h = makeHarness(workdir, { ws: remoteWs });
    const ctx = { id: ID, ref: REF, platform: h.platform, address: ADDRESS };

    const h0 = await h.changes.start(ID, REF, h.platform, ADDRESS);
    expect(h0).toBeUndefined();

    const h1 = h.changes.observeToolStart(h0, ctx, { command: 'git -C ~/myrepo status' });
    expect(h1).toBeDefined();
    await within(() => (h1?.roots?.size ?? 0) === 1);

    fs.writeFileSync(path.join(myrepo, 'a.txt'), 'from remote home\n');
    h.changes.observeToolFinish(h1, ctx, { command: 'git -C ~/myrepo status' });
    h.changes.finish(h1!);
    await within(() => h.entries.length === 1);

    expect(h.entries[0]!.files).toBe(1);
    const list = h.changes.list(ID);
    if (!list.ok) throw new Error(list.text);
    expect(list.turns).toHaveLength(1);
    expect(list.turns[0]!.roots[0]!.root).toBe(myrepo);
    const fileRes = await h.changes.file(ID, REF, 1, 'a.txt', 0);
    expect(fileRes.ok).toBe(true);
    if (fileRes.ok) expect(fileRes.modified).toBe('from remote home\n');
  });
});

