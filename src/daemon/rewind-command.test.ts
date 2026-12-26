import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseConfig } from '../config/schema.js';
import { BackgroundTaskBoard } from '../core/background-tasks.js';
import type { ConversationAddress } from '../core/conversation.js';
import { HistoryStore } from '../history/store.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import type { AgentFactory, AgentSession, ForkPoint } from './agent.js';
import { ConversationRegistry } from './conversation.js';
import { ConversationStore } from './conversation-store.js';

const dirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-rewind-cmd-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function setup(opts: {
  harness?: 'claude' | 'codex' | 'opencode' | 'agy';
  platform?: 'web' | 'tg';
  hasButtons?: boolean;
  hasActiveSubAgents?: boolean | (() => boolean);
  backgroundActive?: boolean;
  workingAlone?: boolean;
  /** A subagent of the harness's own is on the board of background work. */
  subagent?: boolean;
  locale?: 'en' | 'zh-CN';
  rewindFail?: string;
  rewindTopicResult?: boolean;
  onRewindInPlace?: (input: { canCommit?: () => boolean }) => Promise<void>;
} = {}) {
  const dir = tempDir();
  const harness = opts.harness ?? 'claude';
  const platformId = opts.platform ?? 'web';
  const cfg = parseConfig({
    locale: opts.locale ?? 'zh-CN',
    platforms:
      platformId === 'web'
        ? { web: { type: 'webui', token: 'test-token-12345678' } }
        : { tg: { type: 'telegram', token: 'tg-tok' } },
    agents: [{ id: 'a1', harness, cwd: '/home/me/projects' }],
    routing: { default: 'a1', pipeline: [] },
  });

  const sent: string[] = [];
  const rewoundCalls: Array<{ address: ConversationAddress; turn: number; text: string }> = [];
  const calledOff: string[] = [];
  const markedTurns: Array<{ address: ConversationAddress; messageId: string; turn: number }> = [];
  const clearedRewind: ConversationAddress[] = [];
  const menuRequests: Array<{ turns: number[] }> = [];
  const forkCalls: Array<{ sessionId: string; forkPoint?: ForkPoint }> = [];
  const rewindCalls: Array<{ sessionId: string; forkPoint: ForkPoint }> = [];

  const adapter = {
    platform: platformId,
    platformType: platformId === 'web' ? 'webui' : 'telegram',
    capabilities: {
      editMessage: true,
      reaction: false,
      typing: false,
      maxMessageLength: 4000,
      reply: false,
      thread: true,
      buttons: opts.hasButtons ?? false,
      editButtons: opts.hasButtons ?? false,
      slashCommands: true,
    },
    ...(platformId === 'web'
      ? {
          topics: {
            parentOf: () => undefined,
            childrenOf: () => [],
            hasThread: () => true,
            forkThread: async (source: ConversationAddress) => ({
              address: { channel: source.channel, thread: 'fork0001' },
              title: 'Forked Topic',
              discard: () => {},
            }),
          },
          workbench: {
            refreshWorkdir: () => {},
            markRewindTurn: (address: ConversationAddress, messageId: string, turn: number) => {
              markedTurns.push({ address, messageId, turn });
            },
            clearRewindTurns: (address: ConversationAddress) => {
              clearedRewind.push(address);
            },
            rewindTopic: (address: ConversationAddress, turn: number, text: string) => {
              rewoundCalls.push({ address, turn, text });
              return opts.rewindTopicResult ?? true;
            },
          },
        }
      : {}),
    sendMessage: async (_address: ConversationAddress, text: string) => {
      sent.push(text);
      return { address: _address, messageId: `m${sent.length}` };
    },
  } as unknown as PlatformAdapter;

  const store = new ConversationStore(path.join(dir, 'conversations.json'));
  const history = new HistoryStore(path.join(dir, 'history.db'));

  const sessions = new Map<string, AgentSession>();
  const agents: AgentFactory = {
    getOrCreate(id) {
      let s = sessions.get(id);
      if (!s) {
        s = {
          conversationId: id,
          runTurn: async () => {},
          abort: () => {},
          dispose: () => {},
          canFork: () => true,
          backgroundActive: () => opts.backgroundActive === true,
          workingAlone: () => opts.workingAlone === true,
          backgroundTasks: () => {
            const board = new BackgroundTaskBoard();
            if (opts.subagent) board.apply({ kind: 'spawned', id: 'a1', name: 'worker', taskType: 'agent', description: '', canStop: false }, 0);
            return board.view();
          },
          forkFrom: async (input) => {
            const fp = 'forkPoint' in input ? input.forkPoint : undefined;
            forkCalls.push({ sessionId: input.sessionId, ...(fp ? { forkPoint: fp } : {}) });
            store.setAgentSession(id, 'a1', 'forked-session-id');
          },
        };
        sessions.set(id, s);
      }
      return s;
    },
    peek: (id) => sessions.get(id),
    dispose: (id) => {
      sessions.delete(id);
    },
    rewindInPlace: async (id, agentId, input) => {
      if (opts.rewindFail) throw new Error(opts.rewindFail);
      if (opts.onRewindInPlace) await opts.onRewindInPlace(input);
      if (input.canCommit && !input.canCommit()) throw new Error('aborted by canCommit');
      rewindCalls.push({ sessionId: input.sessionId, forkPoint: input.forkPoint });
      store.setAgentSession(id, agentId, 'rewound-session-id');
    },
  };

  const clock = {
    now: () => Date.now(),
    schedule: (fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms);
      return () => clearTimeout(t);
    },
  };

  const reg = new ConversationRegistry(
    cfg,
    new Map([[platformId, adapter]]),
    agents,
    clock,
    {
      onRewindMenuRequest: (_id, _conv, turns) => {
        menuRequests.push({ turns: turns.map((t) => t.turn) });
      },
      cancelPendingAsks: (_id, reason) => calledOff.push(reason),
      hasActiveSubAgents: () =>
        typeof opts.hasActiveSubAgents === 'function' ? opts.hasActiveSubAgents() : opts.hasActiveSubAgents === true,
    },
    store,
    undefined,
    undefined,
    history
  );

  const address: ConversationAddress = { channel: 'main', thread: 'a1b2c3d4' };
  const key = `${platformId}#main#a1b2c3d4`;

  const seedTurns = (withAnchors = true): void => {
    store.bind(key, 'a1');
    store.setAgentSession(key, 'a1', 'orig-session-id');
    const sid = history.session({ key, platform: platformId, agent: 'a1', host: 'myhost', cwd: '/home/me/projects', at: 1000 })!;
    const t1 = history.startTurn(sid, { agent: 'a1', generation: 0, trigger: 'person', at: 1000 })!;
    history.message(sid, { ts: 1001, role: 'user', kind: 'normal', text: 'turn one question', turn: t1 });
    history.endTurn(t1, {
      outcome: 'done',
      at: 1002,
      ...(withAnchors ? { anchor: { messageId: 'acp_msg_1', sha256: 'sha256:1111' } } : {}),
    });
    const t2 = history.startTurn(sid, { agent: 'a1', generation: 0, trigger: 'person', at: 2000 })!;
    history.message(sid, { ts: 2001, role: 'user', kind: 'normal', text: 'turn two question', turn: t2 });
    history.message(sid, { ts: 2002, role: 'user', kind: 'normal', text: 'turn two extra', turn: t2 });
    history.endTurn(t2, {
      outcome: 'done',
      at: 2003,
      ...(withAnchors ? { anchor: { messageId: 'acp_msg_2', sha256: 'sha256:2222' } } : {}),
    });
  };

  const send = async (content: string): Promise<void> => {
    reg.route({
      conversation: { platform: platformId, kind: 'direct', channel: 'main', thread: 'a1b2c3d4', user: 'owner' },
      platformType: platformId === 'web' ? 'webui' : 'telegram',
      messageId: `in_${Math.random().toString(36).slice(2, 8)}`,
      content,
      timestamp: Date.now(),
      authorIsBot: false,
    });
    await vi.waitFor(() => Promise.resolve());
    await new Promise((r) => setTimeout(r, 20));
  };

  return {
    reg,
    agents,
    store,
    history,
    key,
    address,
    sent,
    rewoundCalls,
    calledOff,
    markedTurns,
    clearedRewind,
    menuRequests,
    forkCalls,
    rewindCalls,
    seedTurns,
    send,
    cleanup: () => {
      reg.dispose();
      history.close();
    },
  };
}

describe('/rewind and /fork <N>', () => {
  it('rewinds turn 2 on web UI in place, emits no text receipt, and truncates via workbench', async () => {
    const h = setup({ harness: 'claude', platform: 'web' });
    try {
      h.seedTurns(true);
      await h.send('/rewind 2');

      expect(h.rewindCalls).toEqual([
        {
          sessionId: 'orig-session-id',
          forkPoint: { messageId: 'acp_msg_1', messageFingerprint: 'sha256:1111', messageOccurrence: 1 },
        },
      ]);
      expect(h.store.agentSession(h.key, 'a1')).toBe('rewound-session-id');
      expect(h.rewoundCalls).toEqual([{ address: h.address, turn: 2, text: 'turn two question\nturn two extra' }]);
      expect(h.calledOff).toEqual(['rewound']);
      expect(h.sent).toEqual([]);
      expect(h.history.turnRecord(h.key, 'last')?.turn).toBe(1);
    } finally {
      h.cleanup();
    }
  });

  it('sends IM receipt quoting user text on IM platforms', async () => {
    const h = setup({ harness: 'codex', platform: 'tg' });
    try {
      h.seedTurns(true);
      await h.send('/rewind 2');
      expect(h.sent).toHaveLength(1);
      expect(h.sent[0]).toContain('已回退到第 2 轮之前，磁盘文件和已发出的消息不受影响');
      expect(h.sent[0]).toContain('> turn two question\n> turn two extra');
    } finally {
      h.cleanup();
    }
  });

  it('clears context in place when rewinding to turn 1', async () => {
    const h = setup({ harness: 'claude', platform: 'web' });
    try {
      h.seedTurns(true);
      await h.send('/rewind 1');
      expect(h.rewindCalls).toEqual([]);
      expect(h.store.agentSession(h.key, 'a1')).toBeUndefined();
      expect(h.store.conversationGeneration(h.key)).toBe(1);
      expect(h.rewoundCalls).toEqual([{ address: h.address, turn: 1, text: 'turn one question' }]);
      expect(h.calledOff).toEqual(['rewound']);
      expect(h.sent).toEqual([]);
    } finally {
      h.cleanup();
    }
  });

  it('refuses unsupported harness, active subagents, and pre-upgrade turns with zero side effects', async () => {
    const unsupported = setup({ harness: 'opencode', platform: 'tg' });
    try {
      unsupported.seedTurns(true);
      await unsupported.send('/rewind 2');
      expect(unsupported.rewindCalls).toEqual([]);
      expect(unsupported.sent[0]).toContain('不支持 /rewind');
    } finally {
      unsupported.cleanup();
    }

    const withSubs = setup({ harness: 'claude', platform: 'tg', hasActiveSubAgents: true });
    try {
      withSubs.seedTurns(true);
      await withSubs.send('/rewind 2');
      expect(withSubs.rewindCalls).toEqual([]);
      expect(withSubs.sent[0]).toContain('子代理');
    } finally {
      withSubs.cleanup();
    }

    for (const atWork of [{ workingAlone: true }, { subagent: true }]) {
      const busy = setup({ harness: 'claude', platform: 'tg', ...atWork });
      try {
        busy.seedTurns(true);
        busy.agents.getOrCreate(busy.key, 'a1');
        await busy.send('/rewind 2');
        expect(busy.rewindCalls).toEqual([]);
        expect(busy.sent.join('\n')).toContain('后台任务');
      } finally {
        busy.cleanup();
      }
    }

    const preUpgrade = setup({ harness: 'claude', platform: 'tg' });
    try {
      preUpgrade.seedTurns(false);
      await preUpgrade.send('/rewind 2');
      expect(preUpgrade.rewindCalls).toEqual([]);
      expect(preUpgrade.sent[0]).toContain('升级前的轮次不能作为回退点');
    } finally {
      preUpgrade.cleanup();
    }
  });

  it('handles bare /rewind as button menu or text list depending on platform capabilities', async () => {
    const withBtns = setup({ harness: 'claude', platform: 'tg', hasButtons: true });
    try {
      withBtns.seedTurns(true);
      await withBtns.send('/rewind');
      expect(withBtns.menuRequests).toEqual([{ turns: [2, 1] }]);
      expect(withBtns.sent).toEqual([]);
    } finally {
      withBtns.cleanup();
    }

    const noBtns = setup({ harness: 'claude', platform: 'tg', hasButtons: false });
    try {
      noBtns.seedTurns(true);
      await noBtns.send('/rewind');
      expect(noBtns.sent[0]).toContain('#2');
      expect(noBtns.sent[0]).toContain('/rewind <轮次号>');
    } finally {
      noBtns.cleanup();
    }
  });

  it('supports truncated /fork <N> using the turn N anchor', async () => {
    const h = setup({ harness: 'claude', platform: 'web' });
    try {
      h.seedTurns(true);
      await h.send('/fork 1');
      expect(h.forkCalls).toEqual([
        {
          sessionId: 'orig-session-id',
          forkPoint: { messageId: 'acp_msg_1', messageFingerprint: 'sha256:1111', messageOccurrence: 1 },
        },
      ]);
      expect(h.sent[0]).toContain('第 1 轮');
    } finally {
      h.cleanup();
    }
  });

  it('rejects concurrent /rewind calls and aborts if conversation becomes busy mid-rewind', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let sawSecondRewind = false;
    const h = setup({
      harness: 'claude',
      platform: 'tg',
      onRewindInPlace: async () => {
        await gate;
      },
    });
    try {
      h.seedTurns(true);
      const first = h.send('/rewind 2');
      await new Promise((r) => setTimeout(r, 10));
      // Second /rewind while first is in flight must be refused immediately.
      await h.send('/rewind 2');
      sawSecondRewind = h.sent.some((m) => m.includes('正在执行本轮对话'));
      expect(sawSecondRewind).toBe(true);
      release();
      await first;
      await new Promise((r) => setTimeout(r, 20));
      expect(h.rewindCalls).toHaveLength(1);
    } finally {
      h.cleanup();
    }

    // Mid-rewind busy race: conversation becomes busy before commit; canCommit() aborts without mutating store/history.
    let subActive = false;
    let canCommitResult: boolean | undefined;
    const h2 = setup({
      harness: 'claude',
      platform: 'tg',
      hasActiveSubAgents: () => subActive,
      onRewindInPlace: async (input) => {
        subActive = true;
        canCommitResult = input.canCommit?.();
      },
    });
    try {
      h2.seedTurns(true);
      await h2.send('/rewind 2');
      expect(canCommitResult).toBe(false);
      expect(h2.rewindCalls).toEqual([]);
      expect(h2.store.agentSession(h2.key, 'a1')).toBe('orig-session-id');
      expect(h2.history.turnRecord(h2.key, 'last')?.turn).toBe(2);
      expect(h2.sent[0]).toContain('子代理');
    } finally {
      h2.cleanup();
    }
  });

  it('falls back to text receipt on web UI when workbench.rewindTopic returns false', async () => {
    const hTrunc = setup({ harness: 'claude', platform: 'web', rewindTopicResult: false });
    try {
      hTrunc.seedTurns(true);
      await hTrunc.send('/rewind 2');
      expect(hTrunc.rewoundCalls).toHaveLength(1);
      expect(hTrunc.sent).toHaveLength(1);
      expect(hTrunc.sent[0]).toContain('已回退到第 2 轮之前');
      expect(hTrunc.sent[0]).toContain('> turn two question');
    } finally {
      hTrunc.cleanup();
    }

    const hClear = setup({ harness: 'claude', platform: 'web', rewindTopicResult: false });
    try {
      hClear.seedTurns(true);
      await hClear.send('/rewind 1');
      expect(hClear.rewoundCalls).toHaveLength(1);
      expect(hClear.clearedRewind).toEqual([hClear.address]);
      expect(hClear.sent).toHaveLength(1);
      expect(hClear.sent[0]).toContain('已回退到第 1 轮之前');
    } finally {
      hClear.cleanup();
    }
  });
});
