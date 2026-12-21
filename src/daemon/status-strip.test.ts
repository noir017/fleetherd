import { describe, expect, it } from 'vitest';
import { ConversationRegistry } from './conversation.js';
import { parseConfig } from '../config/schema.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import type { TopicPresence } from '../platform/workbench.js';
import type { AgentFactory, AgentSession, AgentStreamHandlers } from './agent.js';
import type { AgentStatus, InboundMessage } from '../types.js';
import { createQuotaHub, type QuotaHub } from './quota-hub.js';

/**
 * The web UI's status strip, end to end through the registry: what a harness reports during a turn
 * reaches `TopicPresence.setStatus` for the conversation's lane, and a reset takes it down.
 *
 * status-board.test.ts pins the board's own rules (throttle, dedupe, cache reads). This pins the
 * WIRING — that the TurnRunner deps feed the board and that `/new` reaches it — which is the part a
 * refactor of the registry could silently drop while every board test stayed green.
 */

const drain = (ms = 30): Promise<void> => new Promise((r) => setTimeout(r, ms));

function rig(opts: { canShow: boolean; quota?: QuotaHub }) {
  const shown: Array<AgentStatus | undefined> = [];
  /** The last status each channel was sent. */
  const strip = new Map<string, AgentStatus | undefined>();
  let report: (h: AgentStreamHandlers) => void = () => {};

  const sessions = new Map<string, AgentSession>();
  const factory: AgentFactory = {
    getOrCreate(conversationId) {
      let s = sessions.get(conversationId);
      if (!s) {
        s = {
          conversationId,
          runTurn: async (_input, handlers) => report(handlers),
          abort: () => {},
          dispose: () => {},
          modelSelector: () => undefined,
        } as AgentSession;
        sessions.set(conversationId, s);
      }
      return s;
    },
    peek: (id) => sessions.get(id),
    dispose: (id) => void sessions.delete(id),
    ...(opts.quota ? { quota: opts.quota } : {}),
  };

  const presence = {
    setStatus: (a, s) => {
      shown.push(s);
      strip.set(a.channel, s);
    },
    setActivity: () => {},
    setPendingQueue: () => {},
    markPendingDelivered: () => {},
    usePendingQueueActions: () => {},
    setOfflineMachines: () => {},
    seenAt: () => undefined,
  } satisfies TopicPresence;
  const platform = {
    capabilities: { thread: false, editMessage: true },
    sendMessage: async (address: { channel: string }) => ({ address, messageId: 'm1' }),
    editMessage: async () => {},
    addReaction: async () => {},
    startTyping: async () => {},
    stopTyping: async () => {},
    measureRendered: (t: string) => t.length,
    ...(opts.canShow ? { presence } : {}),
  } as unknown as PlatformAdapter;

  const config = parseConfig({
    platforms: { discord: { type: 'discord', token: 't' } },
    agents: [{ id: 'agy', harness: 'agy', model: 'gemini-3.8-flash-high' }],
    routing: { default: 'agy' },
  });
  const clock = {
    now: () => Date.now(),
    schedule: (fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms);
      return () => clearTimeout(t);
    },
  };
  const reg = new ConversationRegistry(
    { ...config, inbound: { ...config.inbound, mergeWindowMs: 1, maxMergeWindowMs: 1 } },
    new Map([['discord', platform]]),
    factory,
    clock
  );

  let n = 0;
  const send = async (content: string, channel = 'c1'): Promise<void> => {
    reg.route({
      conversation: { platform: 'discord', channel, kind: 'direct', user: 'u1' },
      messageId: `m${++n}`,
      content,
      timestamp: 0,
    } as InboundMessage);
    await drain();
  };
  return {
    reg,
    config,
    send,
    shown,
    strip,
    onTurn: (fn: (h: AgentStreamHandlers) => void) => void (report = fn),
    dispose: () => reg.dispose(),
  };
}

describe('the status strip, through the registry', () => {
  it('passes what the harness reported during a turn to the platform that can show it', async () => {
    const quota = createQuotaHub();
    const r = rig({ canShow: true, quota });
    quota.offer(r.config.agents[0]!, [{ id: '3p-5h', remaining: 0.9 }]);
    r.onTurn((h) => {
      h.onModel?.('Claude Opus 5.5 (Medium)');
      h.onUsage?.({ used: 17_000, size: 1_048_576 });
    });
    await r.send('hi');
    // Throttled: the first report shows at once, the rest of the turn lands at the window's end.
    await drain(2_100);
    expect(r.shown.at(-1)).toEqual({
      agent: 'agy',
      model: 'Claude Opus 5.5 (Medium)',
      context: { used: 17_000, size: 1_048_576 },
      quota: [{ id: '3p-5h', remaining: 0.9, readAt: expect.any(Number) }],
      permissions: { level: 'auto', offered: ['ask', 'auto'], unset: true },
    });
    r.dispose();
    quota.dispose();
  });

  it('shows every conversation on an agent the reading any of them took', async () => {
    // Two topics on one agent used to keep a copy each: the older one stayed on its last reading
    // until its own next turn, however many readings the newer one took meanwhile.
    const quota = createQuotaHub();
    const r = rig({ canShow: true, quota });
    const agy = r.config.agents[0]!;
    quota.offer(agy, [{ id: 'gemini-5h', remaining: 0.9 }]);
    r.onTurn((h) => h.onModel?.('gemini-3.8-flash'));
    await r.send('hi', 'c1');
    await r.send('hi', 'c2');
    await drain(2_100);
    expect([...r.strip.values()].map((s) => s?.quota?.[0]?.remaining)).toEqual([0.9, 0.9]);
    quota.offer(agy, [{ id: 'gemini-5h', remaining: 0.4 }]);
    // Within the strip's own throttle (MIN_INTERVAL_MS), like any other change.
    await drain(2_100);
    expect(r.strip.get('c1')?.quota?.[0]?.remaining).toBe(0.4);
    expect(r.strip.get('c2')?.quota?.[0]?.remaining).toBe(0.4);
    r.dispose();
    quota.dispose();
  });

  it('takes the strip down on /new — the context it described is gone', async () => {
    const r = rig({ canShow: true });
    r.onTurn((h) => h.onUsage?.({ used: 17_000, size: 1_048_576 }));
    await r.send('hi');
    // The turn's start took the window's leading edge (AgentStatus.live); the context lands at its end.
    await drain(2_100);
    // gemini-3.8-flash (the configured model) compacts at 256k of its 1M window (HarnessProfile.compactAt).
    expect(r.shown.at(-1)?.context).toEqual({ used: 17_000, size: 1_048_576, compactAt: 256_000 });
    await r.send('/new');
    expect(r.shown.at(-1)).toBeUndefined();
    r.dispose();
  });

  it('shows the turn while it runs, takes it down when it ends, and keeps the plan', async () => {
    const r = rig({ canShow: true });
    let end!: () => void;
    const held = new Promise<void>((resolve) => (end = resolve));
    r.onTurn((h) => {
      h.onToolStart({ name: 'Bash', inputPreview: 'npm run lint' });
      h.onPlan?.([{ content: 'Lint', status: 'in_progress' }]);
      return held;
    });
    await r.send('hi');
    // At once: the turn has started, nothing run yet.
    expect(r.shown[0]?.live).toMatchObject({ steps: 0 });
    await drain(2_100);
    expect(r.shown.at(-1)?.live).toMatchObject({ steps: 1, tool: 'Bash', detail: 'npm run lint' });
    expect(r.shown.at(-1)?.plan).toEqual([{ content: 'Lint', status: 'in_progress' }]);
    end();
    await drain(2_100);
    expect(r.shown.at(-1)).not.toHaveProperty('live');
    expect(r.shown.at(-1)?.plan).toEqual([{ content: 'Lint', status: 'in_progress' }]);
    r.dispose();
  });

  it('asks nothing of a platform with no strip', async () => {
    const r = rig({ canShow: false });
    r.onTurn((h) => h.onUsage?.({ used: 1, size: 10 }));
    await r.send('hi');
    expect(r.shown).toEqual([]);
    r.dispose();
  });

  it('lets a throwaway scheduled run go whole — its status and its outcome — and blanks nobody’s strip', async () => {
    // A platform that cannot open a topic: a new-session run posts into the target and is released
    // after (releaseScheduled). Each such run used to leave a status entry and an outcome behind.
    const r = rig({ canShow: true });
    r.onTurn((h) => h.onUsage?.({ used: 5, size: 100 }));
    const opened = await r.reg.openScheduledConversation({
      platform: 'discord',
      address: { channel: 'c1' },
      agentId: 'agy',
      title: 'nightly',
      ephemeralKey: 'schedule#t1#1',
    });
    expect(opened.ephemeral).toBe(true);
    await r.reg.runScheduledPrompt({ key: opened.key, platform: 'discord', address: { channel: 'c1' }, agentId: 'agy', prompt: 'go' });
    expect(r.reg.statusOf(opened.key)?.context).toEqual({ used: 5, size: 100 });
    expect(r.reg.activityOf(opened.key)?.outcome?.kind).toBe('done');

    const shownBefore = r.shown.length;
    r.reg.releaseScheduled(opened.key);
    expect(r.reg.statusOf(opened.key)).toBeUndefined();
    expect(r.reg.activityOf(opened.key)).toBeUndefined();
    // The lane it showed on is the person's own conversation: forgetting the run sends nothing there.
    expect(r.shown).toHaveLength(shownBefore);
    r.dispose();
  });
});
