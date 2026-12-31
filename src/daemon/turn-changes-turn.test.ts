import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { ConversationRegistry } from './conversation.js';
import { ConversationStore } from './conversation-store.js';
import { localWorkspace } from './workspace.js';
import { remoteHosts } from './remote-hosts.js';
import type { RemoteHost } from '../remote/host.js';
import { parseConfig, type Config } from '../config/schema.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import type { TurnChangeEntry } from '../platform/workbench.js';
import type { AgentFactory, AgentSession, AgentStreamHandlers } from './agent.js';
import type { ConversationAddress } from '../core/conversation.js';
import type { InboundMessage } from '../types.js';
import { useTempDirs } from '../test-utils/temp-dir.test-helpers.js';

const makeTempDir = useTempDirs();

/**
 * The turn flow around the snapshots: a turn's answer must be unaffected by them.
 *
 * These run the real registry (so the real `TurnChanges` and a real `git`), against a scratch
 * repository: what is being checked is the seam the runner added — the "before" snapshot awaited
 * with a budget, the "after" one fired and forgotten — not the git plumbing, which
 * turn-changes.test.ts covers.
 */

function inbound(content: string, channel = 'c1'): InboundMessage {
  return {
    conversation: { platform: 'discord', channel, kind: 'direct', user: 'u1' },
    messageId: 'm1',
    content,
    timestamp: 0,
  };
}

const drain = (): Promise<void> => new Promise((r) => setTimeout(r, 60));

async function within(ok: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (ok()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('never happened');
}

function repo(): string {
  const dir = makeTempDir('turn-changes-turn-');
  execFileSync('git', ['init', '-q'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  return dir;
}

function rig(
  cwd: string,
  runTurn: (h: AgentStreamHandlers) => Promise<void>,
  opts: { store?: ConversationStore } = {}
) {
  const parsed = parseConfig({
    platforms: { discord: { type: 'discord', token: 't' } },
    agents: [{ id: 'cc', harness: 'claude', cwd }],
    routing: { default: 'cc', pipeline: [] },
    display: { header: { enabled: false }, footer: { enabled: false } },
  });
  const cfg: Config = { ...parsed, inbound: { ...parsed.inbound, mergeWindowMs: 1, maxMergeWindowMs: 1 } };
  const clock = {
    now: () => Date.now(),
    schedule: (fn: () => void, ms: number) => {
      const timer = setTimeout(fn, ms);
      return () => clearTimeout(timer);
    },
  };

  const sent: string[] = [];
  const entries: Array<{ entry: TurnChangeEntry; reply?: string }> = [];
  const addresses: ConversationAddress[] = [];
  let seq = 0;
  const platform = {
    capabilities: { thread: false, editMessage: true, maxMessageLength: 2000 },
    measureRendered: (s: string) => s.length,
    sendMessage: async (address: ConversationAddress, text: string) => {
      sent.push(text);
      return { address, messageId: `m${++seq}` };
    },
    editMessage: async () => {},
    addReaction: async () => {},
    startTyping: async () => {},
    stopTyping: async () => {},
    workbench: {
      attachTurnChanges: (address: ConversationAddress, entry: TurnChangeEntry, reply?: { messageId: string }) => {
        addresses.push(address);
        entries.push({ entry, ...(reply ? { reply: reply.messageId } : {}) });
      },
    },
  } as unknown as PlatformAdapter;

  const factory: AgentFactory = {
    getOrCreate(conversationId): AgentSession {
      return {
        conversationId,
        runTurn: async (_input, h) => runTurn(h),
        abort: () => {},
        setFollowUpSink: () => {},
        dispose: () => {},
      };
    },
    peek: () => undefined,
    dispose: () => {},
  };

  const reg = new ConversationRegistry(
    cfg,
    new Map([['discord', platform]]),
    factory,
    clock,
    undefined,
    opts.store
  );
  return { reg, sent, entries, addresses };
}

function gitIn(cwd: string, ...args: string[]): string {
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

function repoWithWorktree(): { root: string; worktree: string } {
  const root = makeTempDir('turn-changes-wt-');
  gitIn(root, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(root, '.gitignore'), '.worktrees/\n');
  fs.writeFileSync(path.join(root, 'a.txt'), 'base\n');
  gitIn(root, 'add', '-A');
  gitIn(root, 'commit', '-qm', 'init');
  const worktree = path.join(root, '.worktrees', 'task-1');
  gitIn(root, 'worktree', 'add', '-q', '-b', 'feat/task-1', worktree, 'main');
  // Human uncommitted changes in repo root
  fs.writeFileSync(path.join(root, 'a.txt'), 'human edit before turn\n');
  fs.writeFileSync(path.join(root, 'human-notes.txt'), 'human untracked\n');
  return { root, worktree };
}

describe('a turn’s snapshots and the turn', () => {
  it('records what the turn changed, after the reply has gone out', async () => {
    const dir = repo();
    const h = rig(dir, async (t) => {
      t.onText('Done.');
      fs.writeFileSync(path.join(dir, 'a.txt'), 'one\ntwo\n');
      fs.writeFileSync(path.join(dir, 'b.txt'), 'new\n');
    });
    h.reg.route(inbound('change two files'));
    // The start snapshot is real git in a real directory, so the reply comes after it.
    await within(() => h.sent.length > 0);
    expect(h.sent).toEqual(['Done.']);

    await within(() => h.entries.length === 1);
    expect(h.entries[0]?.entry).toEqual({ turn: 1, files: 2, additions: 2, deletions: 0 });
    // Hung off the reply this turn actually posted, not off "the newest message" later on.
    expect(h.entries[0]?.reply).toBe('m1');
    // And it is attached to the lane the person wrote in — the topic it is drawn in.
    expect(h.addresses[0]).toMatchObject({ channel: 'c1' });
  });

  it('runs the turn untouched when the snapshot cannot be taken', async () => {
    const dir = repo();
    // No HOME on that machine: the service cannot name the snapshot directory, so it skips the
    // turn entirely — and the reply goes out exactly as it would have.
    vi.stubEnv('HOME', '');
    try {
      const h = rig(dir, async (t) => {
        t.onText('Done anyway.');
      });
      h.reg.route(inbound('change nothing'));
      await drain();
      expect(h.sent).toEqual(['Done anyway.']);
      expect(h.entries).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('runs the turn untouched in a directory that is not a git work tree', async () => {
    const plain = makeTempDir('turn-changes-plain-');
    const h = rig(plain, async (t) => {
      t.onText('Fine.');
    });
    h.reg.route(inbound('hello'));
    await drain();
    expect(h.sent).toEqual(['Fine.']);
    expect(h.entries).toEqual([]);
  });

  it('still takes the end snapshot of a turn whose agent failed', async () => {
    const dir = repo();
    const h = rig(dir, async (t) => {
      t.onText('Partial.');
      fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
      throw new Error('boom');
    });
    h.reg.route(inbound('do it'));
    await within(() => h.sent.length > 0);
    expect(h.sent[0]).toBe('Partial.');
    await within(() => h.entries.length === 1);
    expect(h.entries[0]?.entry.files).toBe(1);
  });

  it('posts no entry for a turn that changed nothing', async () => {
    const dir = repo();
    const h = rig(dir, async (t) => {
      t.onText('Said nothing was needed.');
    });
    h.reg.route(inbound('just talk'));
    await within(() => h.sent.length > 0);
    // Give the end snapshot time to run: it has to record the turn without an entry.
    await new Promise((r) => setTimeout(r, 300));
    expect(h.entries).toEqual([]);
  });

  it('tracks only the marked changesDir worktree (committed and uncommitted) while ignoring human root edits', async () => {
    const { root, worktree } = repoWithWorktree();
    const storeDir = makeTempDir('turn-changes-store-');
    const store = new ConversationStore(path.join(storeDir, 'conversations.json'));
    const ref = { platform: 'discord', channel: 'c-wt', kind: 'direct' as const, user: 'u1' };
    const convId = 'discord#c-wt#';
    let turnNum = 0;
    const h = rig(
      root,
      async (t) => {
        turnNum += 1;
        // Human edits root during the turn
        fs.writeFileSync(path.join(root, 'a.txt'), `human edit during turn ${turnNum}\n`);
        if (turnNum === 1) {
          // Agent writes & commits in worktree
          fs.writeFileSync(path.join(worktree, 'committed.txt'), 'by agent committed\n');
          gitIn(worktree, 'add', 'committed.txt');
          gitIn(worktree, 'commit', '-qm', 'agent commit');
          t.onText('Committed in worktree.');
        } else {
          // Agent writes uncommitted change in worktree
          fs.writeFileSync(path.join(worktree, 'uncommitted.txt'), 'by agent uncommitted\n');
          t.onText('Left uncommitted in worktree.');
        }
      },
      { store }
    );

    store.setManaged(convId, 'cc', {
      pluginId: 'demo',
      key: 'k1',
      role: 'work',
      createdAt: 1,
      changesDir: worktree,
    });
    store.setConversationCwd(convId, 'cc', root);

    // Turn 1: committed worktree change
    h.reg.route(inbound('turn 1', 'c-wt'));
    await within(() => h.entries.length === 1);
    expect(h.entries[0]?.entry).toEqual({ turn: 1, files: 1, additions: 1, deletions: 0 });
    const s1 = await h.reg.turnChangesStatusForRef(ref, 1);
    expect(s1.ok).toBe(true);
    if (s1.ok) {
      expect(s1.repo.root).toBe(fs.realpathSync(worktree));
      expect(s1.repo.branch).toBe('feat/task-1');
      expect(s1.files.map((f) => f.path)).toEqual(['committed.txt']);
    }
    const f1 = await h.reg.turnChangesFileForRef(ref, 1, 'committed.txt');
    expect(f1).toMatchObject({ ok: true, path: 'committed.txt', status: 'added', modified: 'by agent committed\n' });

    // Turn 2: uncommitted worktree change
    h.reg.route({ ...inbound('turn 2', 'c-wt'), messageId: 'm2' });
    await within(() => h.entries.length === 2);
    expect(h.entries[1]?.entry).toEqual({ turn: 2, files: 1, additions: 1, deletions: 0 });
    const s2 = await h.reg.turnChangesStatusForRef(ref, 2);
    expect(s2.ok).toBe(true);
    if (s2.ok) {
      expect(s2.files.map((f) => f.path)).toEqual(['uncommitted.txt']);
    }
    const f2 = await h.reg.turnChangesFileForRef(ref, 2, 'uncommitted.txt');
    expect(f2).toMatchObject({ ok: true, path: 'uncommitted.txt', status: 'added', modified: 'by agent uncommitted\n' });

    // After worktree directory is removed externally, existing cards still open from snapshots
    gitIn(root, 'worktree', 'remove', '--force', worktree);
    const s1AfterRm = await h.reg.turnChangesStatusForRef(ref, 1);
    expect(s1AfterRm).toMatchObject({ ok: true, files: [{ path: 'committed.txt' }] });
    const f1AfterRm = await h.reg.turnChangesFileForRef(ref, 1, 'committed.txt');
    expect(f1AfterRm).toMatchObject({ ok: true, path: 'committed.txt', modified: 'by agent committed\n' });

    // When plugin notifies workTreeRemoved, snapshots are dropped and card explains why
    h.reg.workTreeRemoved(localWorkspace(root), path.join(fs.realpathSync(root), '.worktrees', 'task-1'));
    await vi.waitFor(async () => {
      const s1AfterDrop = await h.reg.turnChangesStatusForRef(ref, 1);
      expect(s1AfterDrop).toMatchObject({ ok: false, reason: 'error', text: expect.stringMatching(/work tree.*deleted/) });
    });
  });

  it('keeps ordinary and remote-host sessions on their cwd unless changesDir is marked', () => {
    const storeDir = makeTempDir('turn-changes-remote-');
    const store = new ConversationStore(path.join(storeDir, 'conversations.json'));
    const spy = vi.spyOn(remoteHosts, 'hostFor').mockImplementation((def) =>
      def?.host === 'buildbox' ? ({ id: 'buildbox', conn: {} } as unknown as RemoteHost) : undefined
    );
    try {
      const remoteConfig = parseConfig({
        platforms: { discord: { type: 'discord', token: 't' } },
        hosts: { buildbox: { ssh: 'user@buildbox.example' } },
        agents: [
          { id: 'cc', harness: 'claude', cwd: '/srv/repo', host: 'buildbox' },
          { id: 'local', harness: 'claude', cwd: '/tmp/local-repo' },
        ],
        routing: { default: 'cc', pipeline: [] },
        display: { header: { enabled: false }, footer: { enabled: false } },
      });
      const clock = {
        now: () => Date.now(),
        schedule: (fn: () => void, ms: number) => {
          const timer = setTimeout(fn, ms);
          return () => clearTimeout(timer);
        },
      };
      const factory: AgentFactory = {
        getOrCreate: () => { throw new Error('unused'); },
        peek: () => undefined,
        dispose: () => {},
      };
      const reg = new ConversationRegistry(remoteConfig, new Map(), factory, clock, undefined, store);
      const resolveTurnWs = (
        reg as unknown as {
          turnChangesWorkspaceForRef(ref: { platform: string; channel: string; kind: 'direct'; user: string }): { host: string; root: string } | undefined;
        }
      ).turnChangesWorkspaceForRef.bind(reg);

      // Ordinary remote-host session without changesDir stays on its cwd
      const plainRef = { platform: 'discord', channel: 'c-plain-remote', kind: 'direct' as const, user: 'u1' };
      expect(resolveTurnWs(plainRef)).toMatchObject({ host: 'buildbox', root: '/srv/repo' });

      // Managed remote-host session with changesDir targets the worktree on that host while session cwd stays on root
      const markedRef = { platform: 'discord', channel: 'c-marked-remote', kind: 'direct' as const, user: 'u1' };
      const markedId = 'discord#c-marked-remote#';
      store.setManaged(markedId, 'cc', {
        pluginId: 'demo',
        key: 'k-remote',
        role: 'work',
        createdAt: 1,
        changesDir: '/srv/repo/.worktrees/task-9',
      });
      store.setConversationCwd(markedId, 'cc', '/srv/repo');
      expect(resolveTurnWs(markedRef)).toMatchObject({ host: 'buildbox', root: '/srv/repo/.worktrees/task-9' });
      expect(reg.workspaceForRef(markedRef)).toMatchObject({ host: 'buildbox', root: '/srv/repo' });

      // Ordinary local session without changesDir stays on its cwd
      const localRef = { platform: 'discord', channel: 'c-plain-local', kind: 'direct' as const, user: 'u1' };
      store.bind('discord#c-plain-local#', 'local');
      expect(resolveTurnWs(localRef)).toMatchObject({ host: 'local', root: '/tmp/local-repo' });
    } finally {
      spy.mockRestore();
    }
  });
});
