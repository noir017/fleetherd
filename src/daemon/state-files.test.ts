import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CompactionPoints } from './compaction-points.js';
import { ConversationStore } from './conversation-store.js';
import { ExternalTopics } from './external-topics.js';
import { PluginCardManager } from './plugins/cards.js';
import { PluginEventBus } from './plugins/events.js';
import { PluginOwnDirs } from './plugins/own-dirs.js';
import { PluginPauseStore } from './plugins/topics-control.js';
import { PluginTriggerManager } from './plugins/triggers.js';
import { PluginWorkspaceGrantStore } from './plugins/workspace-grants.js';
import { recordSkillUse, skillDir, usageRecords } from './skills-store.js';
import { TurnChanges } from './turn-changes.js';
import { WorkdirUsageStore } from './workdir-usage.js';
import { WorktreeStore } from './worktree-store.js';
import { ProposalStore } from './proposal-store.js';
import { fileSessionStore } from '../platform/webui/auth.js';
import { BookmarkStore } from '../platform/webui/bookmarks.js';
import { WebPush } from '../platform/webui/webpush.js';

type DamageKind = 'corrupt' | 'null' | 'unreadable';

interface StateFileCase {
  readonly name: string;
  /** File path relative to the per-test temp directory. */
  readonly relPath: string;
  /** Optional extra preparation before writing a damaged file (e.g. create skill dir). */
  readonly setup?: (dir: string) => void;
  /** Open the store and perform one normal write; returns a check string for round-trip. */
  readonly openAndWrite: (dir: string, log: (line: string) => void) => Promise<void> | void;
  /** Verify normal round-trip persisted data can be read back by a fresh instance. */
  readonly verifyRoundTrip: (dir: string) => void;
  /** Set when unreadable (EACCES) intentionally throws instead of setting aside (vapid.json). */
  readonly unreadableThrows?: boolean;
  /** Set when file holds secrets/tokens: verify damaged copy mode <= 0600 and not widened. */
  readonly hasSecrets?: boolean;
}

const VALID_SUB = {
  endpoint: 'https://fcm.googleapis.com/fcm/send/state-file-test',
  keys: {
    p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
    auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  },
};

const CASES: StateFileCase[] = [
  {
    name: 'external-topics.json',
    relPath: 'external-topics.json',
    openAndWrite(dir, log) {
      const store = new ExternalTopics(path.join(dir, 'external-topics.json'), log);
      store.add({
        caller: 'demo',
        platform: 'web',
        address: { channel: 'main', thread: 't1' },
        title: 'Demo',
        openedAt: '2026-01-01T00:00:00.000Z',
      });
    },
    verifyRoundTrip(dir) {
      const store = new ExternalTopics(path.join(dir, 'external-topics.json'));
      expect(store.of('demo')).toHaveLength(1);
    },
  },
  {
    name: 'worktrees.json',
    relPath: 'worktrees.json',
    openAndWrite(dir, log) {
      const store = new WorktreeStore(path.join(dir, 'worktrees.json'), log);
      store.set({
        topicKey: 'web:main/t1',
        topic: 'web:main/t1',
        agent: 'coder',
        repoRoot: '/tmp/repo',
        path: '/tmp/repo/.worktrees/t1',
        name: 't1',
        branch: 'feat/t1',
        baseBranch: 'main',
        baseSha: '0123456789abcdef',
        createdAt: 1000,
      });
    },
    verifyRoundTrip(dir) {
      const store = new WorktreeStore(path.join(dir, 'worktrees.json'));
      expect(store.get('web:main/t1')?.branch).toBe('feat/t1');
    },
  },
  {
    name: 'delegation-proposals.json',
    relPath: 'delegation-proposals.json',
    openAndWrite(dir, log) {
      const store = new ProposalStore(path.join(dir, 'delegation-proposals.json'), log);
      store.set({
        key: 'web#main#p1',
        at: { platform: 'web', address: { channel: 'main', thread: 'p1' } },
        items: [{ agent: 'coder', text: 'check tests' }],
        expiresAt: 1_700_000_000_000,
        messageId: 'w3',
      });
    },
    verifyRoundTrip(dir) {
      const store = new ProposalStore(path.join(dir, 'delegation-proposals.json'));
      const got = store.get('web#main#p1');
      expect(got?.messageId).toBe('w3');
      expect(got?.items).toHaveLength(1);
      expect(got?.items[0]?.agent).toBe('coder');
    },
  },
  {
    name: 'workdir-usage.json',
    relPath: 'workdir-usage.json',
    openAndWrite(dir) {
      const store = new WorkdirUsageStore(path.join(dir, 'workdir-usage.json'));
      store.record('/tmp/project-a', 1_700_000_000_000);
    },
    verifyRoundTrip(dir) {
      const store = new WorkdirUsageStore(path.join(dir, 'workdir-usage.json'));
      expect(store.stat('/tmp/project-a')?.score).toBeGreaterThan(0);
    },
  },
  {
    name: 'compaction-points.json',
    relPath: 'compaction-points.json',
    openAndWrite(dir) {
      const store = new CompactionPoints(path.join(dir, 'compaction-points.json'));
      store.record('agent-a', 'model-1', 120_000);
    },
    verifyRoundTrip(dir) {
      const store = new CompactionPoints(path.join(dir, 'compaction-points.json'));
      expect(store.at('agent-a', 'model-1')).toBe(120_000);
    },
  },
  {
    name: 'turn-changes.json',
    relPath: 'turn-changes.json',
    async openAndWrite(dir, log) {
      const tc = new TurnChanges({ dir, clock: { now: () => 1_700_000_000_000 }, workspaceFor: () => undefined, log });
      tc.forget('web:main/t1', { platform: 'web', kind: 'group', channel: 'main', thread: 't1', user: 'u1' });
    },
    verifyRoundTrip(dir) {
      const file = path.join(dir, 'turn-changes.json');
      fs.writeFileSync(file, JSON.stringify({ v: 1, conversations: {} }), { mode: 0o600 });
      const tc = new TurnChanges({ dir, clock: { now: () => 1_700_000_000_000 }, workspaceFor: () => undefined });
      expect(tc).toBeDefined();
    },
  },
  {
    name: 'skills-usage.json',
    relPath: 'skills-usage.json',
    setup(dir) {
      const sDir = skillDir('demo-skill', dir);
      fs.mkdirSync(sDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(
        path.join(sDir, 'SKILL.md'),
        '---\nname: demo-skill\ndescription: demo\n---\nbody\n',
        { mode: 0o600 }
      );
    },
    openAndWrite(dir) {
      recordSkillUse('demo-skill', 'coder', 'read', dir, 1_700_000_000_000);
    },
    verifyRoundTrip(dir) {
      expect(usageRecords(dir)['demo-skill']?.uses).toBeGreaterThanOrEqual(1);
    },
  },
  {
    name: 'webui-bookmarks.json',
    relPath: 'webui-bookmarks.json',
    openAndWrite(dir) {
      const store = new BookmarkStore(path.join(dir, 'webui-bookmarks.json'));
      store.apply({ op: 'add', host: 'local', path: '/tmp/proj', name: 'proj' });
    },
    verifyRoundTrip(dir) {
      const store = new BookmarkStore(path.join(dir, 'webui-bookmarks.json'));
      const res = store.list();
      expect(res.ok && res.bookmarks).toHaveLength(1);
    },
  },
  {
    name: 'webui-sessions.json',
    relPath: 'webui-sessions.json',
    hasSecrets: true,
    openAndWrite(dir) {
      const store = fileSessionStore(path.join(dir, 'webui-sessions.json'));
      store.load();
      store.save({ 'deadbeef-secret-digest': Date.now() + 60_000 });
    },
    verifyRoundTrip(dir) {
      const store = fileSessionStore(path.join(dir, 'webui-sessions.json'));
      expect(Object.keys(store.load())).toContain('deadbeef-secret-digest');
    },
  },
  {
    name: 'vapid.json',
    relPath: 'push/vapid.json',
    hasSecrets: true,
    unreadableThrows: true,
    openAndWrite(dir) {
      const push = new WebPush(path.join(dir, 'push'));
      expect(push.publicKey).toBeTruthy();
    },
    verifyRoundTrip(dir) {
      const first = new WebPush(path.join(dir, 'push'));
      const second = new WebPush(path.join(dir, 'push'));
      expect(second.publicKey).toBe(first.publicKey);
    },
  },
  {
    name: 'subscriptions.json',
    relPath: 'push/subscriptions.json',
    openAndWrite(dir) {
      const push = new WebPush(path.join(dir, 'push'));
      push.subscribe(VALID_SUB);
    },
    verifyRoundTrip(dir) {
      const push = new WebPush(path.join(dir, 'push'));
      expect(push.has(VALID_SUB.endpoint)).toBe(true);
    },
  },
  {
    name: 'plugin-topics-control.json',
    relPath: 'plugin-topics-control.json',
    openAndWrite(dir) {
      const store = new PluginPauseStore(path.join(dir, 'plugin-topics-control.json'));
      store.set('demo-plugin', { paused: true, updatedAt: 1_700_000_000_000, updatedBy: 'human', pausedBy: 'human' });
    },
    verifyRoundTrip(dir) {
      const store = new PluginPauseStore(path.join(dir, 'plugin-topics-control.json'));
      expect(store.get('demo-plugin')?.paused).toBe(true);
    },
  },
  {
    name: 'plugin-triggers.json',
    relPath: 'plugin-triggers.json',
    openAndWrite(dir, log) {
      const bus = new PluginEventBus();
      const mgr = new PluginTriggerManager({
        baseDir: dir,
        eventBus: bus,
        isPluginEnabled: () => true,
        isPluginReady: () => true,
        onLog: log,
      });
      mgr.upsertTrigger('demo-plugin', { key: 'daily', cron: '0 9 * * *' });
    },
    verifyRoundTrip(dir) {
      const bus = new PluginEventBus();
      const mgr = new PluginTriggerManager({
        baseDir: dir,
        eventBus: bus,
        isPluginEnabled: () => true,
        isPluginReady: () => true,
      });
      expect(mgr.listTriggers('demo-plugin')).toHaveLength(1);
    },
  },
  {
    name: 'plugin-cards.json',
    relPath: 'plugin-cards.json',
    openAndWrite(dir, log) {
      const bus = new PluginEventBus();
      const store = new ConversationStore(path.join(dir, 'conversations.json'));
      const mgr = new PluginCardManager({
        stateFile: path.join(dir, 'plugin-cards.json'),
        store,
        platforms: new Map(),
        eventBus: bus,
        onLog: log,
      });
      expect(mgr).toBeDefined();
    },
    verifyRoundTrip(dir) {
      const file = path.join(dir, 'plugin-cards.json');
      fs.writeFileSync(file, JSON.stringify({ version: 1, cards: [] }, null, 2), { mode: 0o600 });
      const bus = new PluginEventBus();
      const store = new ConversationStore(path.join(dir, 'conversations.json'));
      const mgr = new PluginCardManager({
        stateFile: file,
        store,
        platforms: new Map(),
        eventBus: bus,
      });
      expect(mgr).toBeDefined();
    },
  },
  {
    name: 'plugin-data/_workspace/grants.json',
    relPath: 'plugin-data/_workspace/grants.json',
    openAndWrite(dir) {
      const store = new PluginWorkspaceGrantStore({ baseDir: dir, clock: () => 1_700_000_000_000 });
      store.approveScopeGrant(
        { pluginId: 'demo', host: 'local', roots: ['/tmp/repo'] },
        (_h, r) => r
      );
    },
    verifyRoundTrip(dir) {
      const store = new PluginWorkspaceGrantStore({ baseDir: dir, clock: () => 1_700_000_000_000 });
      expect(store.listScopeGrants('demo')).toHaveLength(1);
    },
  },
  {
    name: 'plugin-data/_workspace/own-dirs.json',
    relPath: 'plugin-data/_workspace/own-dirs.json',
    openAndWrite(dir) {
      const store = new PluginOwnDirs(dir);
      store.add({ pluginId: 'demo', host: 'local', path: '/tmp/own', inode: '123:456' });
    },
    verifyRoundTrip(dir) {
      const store = new PluginOwnDirs(dir);
      expect(store.inodeOf('demo', 'local', '/tmp/own')).toBe('123:456');
    },
  },
];

function damagedCopiesOf(file: string): string[] {
  const dir = path.dirname(file);
  const base = path.basename(file);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((n) => n.startsWith(`${base}.damaged-`)).sort();
}

function restorePermsRecursive(dir: string): void {
  if (!fs.existsSync(dir)) return;
  fs.chmodSync(dir, 0o700);
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) restorePermsRecursive(full);
    else fs.chmodSync(full, 0o600);
  }
}

describe('all gateway state files preserve damaged originals via StateFile', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'state-files-all-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    restorePermsRecursive(root);
    fs.rmSync(root, { recursive: true, force: true });
  });

  for (const c of CASES) {
    describe(c.name, () => {
      it('round-trips valid data unchanged', async () => {
        c.setup?.(root);
        await c.openAndWrite(root, () => {});
        c.verifyRoundTrip(root);
        expect(damagedCopiesOf(path.join(root, c.relPath))).toEqual([]);
      });

      const kinds: DamageKind[] = ['corrupt', 'null', 'unreadable'];
      for (const kind of kinds) {
        it(`preserves original on ${kind}, logs a line, and next write leaves the copy untouched`, async () => {
          c.setup?.(root);
          const target = path.join(root, c.relPath);
          fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });

          const original =
            kind === 'corrupt'
              ? '{corrupt-payload-secret-xyz'
              : kind === 'null'
                ? 'null'
                : '{"preserved":"secret-xyz"}';
          fs.writeFileSync(target, original, { mode: c.hasSecrets && kind === 'corrupt' ? 0o644 : 0o600 });
          if (c.hasSecrets && kind === 'corrupt') fs.chmodSync(target, 0o644);
          if (kind === 'unreadable') fs.chmodSync(target, 0o000);
          let blockUnreadable = kind === 'unreadable' && process.getuid?.() === 0;
          if (blockUnreadable) {
            const read = fs.readFileSync;
            vi.spyOn(fs, 'readFileSync').mockImplementation(((...args: Parameters<typeof read>) => {
              if (blockUnreadable && args[0] === target) {
                throw Object.assign(new Error(`EACCES: permission denied, open '${target}'`), { code: 'EACCES' });
              }
              return read(...args);
            }) as typeof read);
          }

          const logs: string[] = [];
          const capture = (line: string): void => {
            logs.push(line);
          };
          vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => logs.push(args.map(String).join(' ')));
          vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => logs.push(args.map(String).join(' ')));

          if (kind === 'unreadable' && c.unreadableThrows) {
            await expect(async () => c.openAndWrite(root, capture)).rejects.toThrow(/EACCES/);
            blockUnreadable = false;
            fs.chmodSync(target, 0o600);
            expect(fs.readFileSync(target, 'utf8')).toBe(original);
            return;
          }

          await c.openAndWrite(root, capture);
          blockUnreadable = false;

          const copies = damagedCopiesOf(target);
          expect(copies.length).toBeGreaterThanOrEqual(1);
          const copyPath = path.join(path.dirname(target), copies[0]!);
          const copyMode = fs.statSync(copyPath).mode & 0o777;

          if (c.hasSecrets) {
            expect(copyMode & ~0o600).toBe(0);
            if (kind === 'unreadable') expect(copyMode).toBe(0o000);
          }

          if (kind === 'unreadable') fs.chmodSync(copyPath, 0o600);
          expect(fs.readFileSync(copyPath, 'utf8')).toBe(original);

          // At least one log line mentioning the file, without leaking secret payload contents.
          const joined = logs.join('\n');
          expect(joined).toContain(path.basename(target));
          if (c.hasSecrets) expect(joined).not.toContain('secret-xyz');

          // A subsequent normal write must not overwrite or remove the damaged copy.
          await c.openAndWrite(root, capture);
          expect(fs.existsSync(copyPath)).toBe(true);
          expect(fs.readFileSync(copyPath, 'utf8')).toBe(original);
        });
      }
    });
  }
});
