import { describe, expect, it } from 'vitest';
import { ConversationRegistry } from './conversation.js';
import { parseConfig, type Config } from '../config/schema.js';
import type { Locale } from '../core/i18n/index.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import type { AgentFactory, AgentSession, ReclaimState } from './agent.js';
import type { InboundMessage } from '../types.js';

/**
 * `/kill` — end the agent's process, keep the conversation.
 *
 * Two things are under test and they fail in different ways. The ACK has to say what happened,
 * for the reason `/stop`'s does. And the ORDER has to hold: a kill that let the merger run its
 * queued backlog would respawn the child it just ended, and a kill on a runtime that cannot resume
 * would quietly turn into `/new`. Both of those ack "ended" and look fine from the chat.
 */

/** Real timers with a 1 ms merge window, so a routed message actually reaches the agent stub. */
const realClock = {
  now: () => Date.now(),
  schedule: (fn: () => void, ms: number) => {
    const t = setTimeout(fn, ms);
    return () => clearTimeout(t);
  },
};
const drain = (): Promise<void> => new Promise((r) => setTimeout(r, 20));

/** A DM inbound in the one conversation these tests use. */
function inbound(content: string, messageId: string): InboundMessage {
  return {
    conversation: { platform: 'discord', channel: 'c1', kind: 'direct', user: 'u1' },
    messageId,
    content,
    timestamp: 0,
  };
}

/** per_thread key: the trailing field is the empty lane. */
const KEY = 'discord#c1#';

function killRig(opts: { resumable?: boolean; locale?: Locale; mergeWindowMs?: number } = {}) {
  const parsed = parseConfig({
    platforms: { discord: { type: 'discord', token: 't' } },
    agents: [{ id: 'cc', harness: 'claude' }],
    routing: { default: 'cc', pipeline: [] },
    display: { header: { enabled: false } },
    ...(opts.locale ? { locale: opts.locale } : {}),
  });
  const windowMs = opts.mergeWindowMs ?? 1;
  const cfg: Config = { ...parsed, inbound: { ...parsed.inbound, mergeWindowMs: windowMs, maxMergeWindowMs: windowMs } };

  const sent: string[] = [];
  const platform = {
    capabilities: { thread: false, editMessage: true },
    sendMessage: async (address: { channel: string }, text: string) => {
      sent.push(text);
      return { address, messageId: `s${sent.length}` };
    },
    editMessage: async () => {},
    addReaction: async () => {},
    startTyping: async () => {},
    stopTyping: async () => {},
  } as unknown as PlatformAdapter;

  const log: string[] = [];
  const created: string[] = [];
  const factoryDisposed: string[] = [];
  const sessions = new Map<string, AgentSession>();
  let turns = 0;
  let hasBackground = false;
  // What the stub's child is doing. 'no-child' until a turn spawns one, like both real runtimes.
  let child: ReclaimState = 'no-child';
  // A turn that settles only when something ends it — the wedged harness `/kill` is for. Both
  // exits resolve rather than reject, which is what the real runtimes' abort flag does.
  let endTurn: (() => void) | undefined;

  const factory: AgentFactory = {
    getOrCreate(conversationId) {
      created.push(conversationId);
      let s = sessions.get(conversationId);
      if (!s) {
        s = {
          conversationId,
          runTurn: () => {
            turns++;
            child = opts.resumable === false ? 'unresumable' : 'resumable';
            return new Promise<void>((resolve) => (endTurn = resolve));
          },
          abort: () => {
            log.push('abort');
            endTurn?.();
          },
          dispose: () => {
            log.push('dispose');
            child = 'no-child';
            endTurn?.();
          },
          reclaimState: () => child,
          stopBackground: () => {
            if (!hasBackground) return false;
            hasBackground = false;
            return true;
          },
        };
        sessions.set(conversationId, s);
      }
      return s;
    },
    peek: (id) => sessions.get(id),
    dispose: (id) => {
      factoryDisposed.push(id);
      sessions.delete(id);
    },
  };

  const calledOff: string[] = [];
  const reg = new ConversationRegistry(cfg, new Map([['discord', platform]]), factory, realClock, {
    cancelPendingAsks: (_id, reason) => {
      calledOff.push(reason);
      return 0;
    },
  });
  return {
    reg,
    sent,
    log,
    created,
    factoryDisposed,
    calledOff,
    turns: () => turns,
    peek: () => sessions.get(KEY),
    setBackground: (v: boolean) => {
      hasBackground = v;
    },
  };
}

describe('ConversationRegistry /kill', () => {
  it('mid-turn: stops the turn, then ends the child — and says the conversation is kept', async () => {
    const r = killRig();
    r.reg.route(inbound('long task', 'm1'));
    await drain(); // running, and will never settle on its own

    const before = r.peek();
    r.reg.route(inbound('/kill', 'm2'));
    await drain();

    // Abort first (through the merger), THEN dispose — the order the kill depends on.
    expect(r.log).toEqual(['abort', 'dispose']);
    expect(r.sent.some((t) => t.startsWith('🔌 Stopped the turn and ended the agent process.'))).toBe(true);
    // The SESSION was disposed, not the factory's handle: the conversation keeps its runtime
    // choices, and the next message resumes rather than starting over.
    expect(r.factoryDisposed).toEqual([]);
    expect(r.peek()).toBe(before);
  });

  it('does not let the queued backlog respawn the child it just ended', async () => {
    const r = killRig();
    r.reg.route(inbound('long task', 'm1'));
    await drain();
    r.reg.route(inbound('and then this', 'm2')); // queued behind the running turn
    r.reg.route(inbound('/kill', 'm3'));
    await drain();

    // The regression this guards: disposing without interrupting the merger lets the turn "finish"
    // and the queue start a second one, which spawns a fresh child a moment after the ack.
    expect(r.turns()).toBe(1);
    // Kept rather than dropped, and the ack says so (InboundMerger.interrupt).
    expect(r.sent.at(-1)).toMatch(/^🔌 Stopped the turn and ended the agent process\..*\nKept this message for your next one .*\n> and then this$/s);

    r.reg.route(inbound('go on', 'm4'));
    await drain();
    expect(r.turns()).toBe(2);
  });

  it('idle with a resident child: ends it without an abort', async () => {
    const r = killRig();
    r.reg.route(inbound('hi', 'm1'));
    await drain();
    r.reg.route(inbound('/stop', 'm2')); // end the turn; the child stays resident
    await drain();
    r.log.length = 0;
    r.sent.length = 0;

    r.reg.route(inbound('/kill', 'm3'));
    await drain();

    expect(r.log).toEqual(['dispose']);
    expect(r.sent).toEqual([expect.stringMatching(/^🔌 Ended the agent process\./)]);
  });

  it('calls off questions still on screen — they belong to the process being ended', async () => {
    const r = killRig();
    r.reg.route(inbound('hi', 'm1'));
    await drain();
    r.reg.route(inbound('/kill', 'm2'));
    await drain();

    expect(r.calledOff).toContain('agent process ended');
  });

  it('an unresumable runtime: refuses, and touches nothing on the way to refusing', async () => {
    const r = killRig({ resumable: false });
    r.reg.route(inbound('long task', 'm1'));
    await drain();

    r.reg.route(inbound('/kill', 'm2'));
    await drain();

    // Not even the abort: stopping the turn and then declining the kill would do half of what was
    // asked while the ack said nothing happened.
    expect(r.log).toEqual([]);
    expect(r.calledOff).toEqual([]);
    expect(r.sent.some((t) => t.startsWith('Not ended: this agent cannot resume'))).toBe(true);
  });

  it('nothing ever ran: says so, and does not spawn an agent to find that out', async () => {
    const r = killRig();
    r.reg.route(inbound('/kill@bot', 'm1'));
    await drain();

    expect(r.sent).toEqual(['No agent process is running here — nothing to end.']);
    expect(r.created).toEqual([]);
  });

  it('is never forwarded to the agent as a prompt', async () => {
    const r = killRig();
    r.reg.route(inbound('/kill', 'm1'));
    await drain();

    expect(r.turns()).toBe(0);
  });

  it('collecting and background outcomes keep their English acks when locale is en', async () => {
    const wait = (ms: number): Promise<void> => new Promise((res) => setTimeout(res, ms));
    const r = killRig({ locale: 'en', mergeWindowMs: 50 });
    r.reg.route(inbound('hi', 'm1'));
    await wait(80);
    r.reg.route(inbound('/stop', 'm2'));
    await drain();
    r.sent.length = 0;

    r.reg.route(inbound('buffered', 'm3'));
    r.reg.route(inbound('/kill', 'm4'));
    await drain();
    expect(r.sent.at(-1)).toMatch(
      /^🔌 Stopped before the turn started, and ended the agent process\. The conversation is kept — the next message resumes it\.\nDropped this message — the agent never saw it:\n> buffered$/
    );

    const rBg = killRig({ locale: 'en' });
    rBg.reg.route(inbound('hi', 'm1'));
    await drain();
    rBg.reg.route(inbound('/stop', 'm2'));
    await drain();
    rBg.sent.length = 0;
    rBg.setBackground(true);

    rBg.reg.route(inbound('/kill', 'm3'));
    await drain();
    expect(rBg.sent).toEqual([
      '🔌 Stopped the background work and ended the agent process. The conversation is kept — the next message starts a new process that picks up where this one left off.',
    ]);
  });

  describe('zh-CN locale', () => {
    it('replies in Chinese for all six kill outcomes', async () => {
      const wait = (ms: number): Promise<void> => new Promise((res) => setTimeout(res, ms));

      // 1. no-child
      const rNoChild = killRig({ locale: 'zh-CN' });
      rNoChild.reg.route(inbound('/kill', 'm1'));
      await drain();
      expect(rNoChild.sent).toEqual(['当前没有运行中的 Agent 进程 — 无需结束。']);

      // 2. running
      const rRun = killRig({ locale: 'zh-CN' });
      rRun.reg.route(inbound('long task', 'm1'));
      await drain();
      rRun.reg.route(inbound('/kill', 'm2'));
      await drain();
      expect(rRun.sent).toContain(
        '🔌 已停止本轮并结束 Agent 进程。对话记录已保留 — 发送下一条消息将启动新进程，接着之前的位置继续。'
      );

      // 3. collecting
      const rCollect = killRig({ locale: 'zh-CN', mergeWindowMs: 50 });
      rCollect.reg.route(inbound('hi', 'm1'));
      await wait(80);
      rCollect.reg.route(inbound('/stop', 'm2'));
      await drain();
      rCollect.sent.length = 0;
      rCollect.reg.route(inbound('draft message', 'm3'));
      rCollect.reg.route(inbound('/kill', 'm4'));
      await drain();
      expect(rCollect.sent.at(-1)).toBe(
        '🔌 已在本轮开始前停止，并结束了 Agent 进程。对话记录已保留 — 发送下一条消息即可恢复。\n已丢弃此消息 — Agent 未曾处理过它：\n> draft message'
      );

      // 4. background
      const rBg = killRig({ locale: 'zh-CN' });
      rBg.reg.route(inbound('hi', 'm1'));
      await drain();
      rBg.reg.route(inbound('/stop', 'm2'));
      await drain();
      rBg.sent.length = 0;
      rBg.setBackground(true);
      rBg.reg.route(inbound('/kill', 'm3'));
      await drain();
      expect(rBg.sent).toEqual([
        '🔌 已停止后台工作并结束 Agent 进程。对话记录已保留 — 发送下一条消息将启动新进程，接着之前的位置继续。',
      ]);

      // 5. idle
      const rIdle = killRig({ locale: 'zh-CN' });
      rIdle.reg.route(inbound('hi', 'm1'));
      await drain();
      rIdle.reg.route(inbound('/stop', 'm2'));
      await drain();
      rIdle.sent.length = 0;
      rIdle.reg.route(inbound('/kill', 'm3'));
      await drain();
      expect(rIdle.sent).toEqual([
        '🔌 已结束 Agent 进程。对话记录已保留 — 发送下一条消息将启动新进程，接着之前的位置继续。',
      ]);

      // 6. unresumable
      const rUnresumable = killRig({ locale: 'zh-CN', resumable: false });
      rUnresumable.reg.route(inbound('long task', 'm1'));
      await drain();
      rUnresumable.reg.route(inbound('/kill', 'm2'));
      await drain();
      expect(rUnresumable.sent).toContain(
        '未结束：此 Agent 无法恢复已保存的会话，结束进程将丢失当前对话。`/stop` 可停止本轮；`/new` 可结束进程并开始新对话。'
      );
    });
  });
});
