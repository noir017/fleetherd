import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseConfig } from '../config/schema.js';
import type { ConversationAddress } from '../core/conversation.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import { useTempDirs } from '../test-utils/temp-dir.test-helpers.js';
import type { ConversationId, InboundMessage, TurnUsage } from '../types.js';
import type { AgentFactory, AgentSession, AgentStreamHandlers, FollowUpSink } from './agent.js';
import { ConversationStore } from './conversation-store.js';
import { ConversationRegistry } from './conversation.js';

/** What a turn used, from the agent's session through a real registry and turn runner to whoever counts it. */

const tmp = useTempDirs('fleetherd-turn-usage-');
const ID = 'web#main#tt' as ConversationId;
const WAIT = { timeout: 5_000, interval: 5 };
const used = (n: number): TurnUsage => ({ session: 'S1', tokens: { total: n, input: n, cacheRead: 0, cacheWrite: 0, output: 0 }, subagents: 0 });

let live: ConversationRegistry | undefined;
afterEach(() => live?.dispose());

function rig(o: { store?: ConversationStore; turn?: (h: AgentStreamHandlers) => void } = {}) {
  const cfg = parseConfig({ platforms: { web: { type: 'webui', token: 't' } }, agents: [{ id: 'cc', harness: 'claude' }], routing: { default: 'cc', pipeline: [] }, display: { header: { enabled: false } } });
  const platform = {
    platform: 'web',
    capabilities: { thread: true, maxMessageLength: 2000 },
    measureRendered: (s: string) => s.length,
    sendMessage: async (address: ConversationAddress) => ({ address, messageId: 'm' }),
    addReaction: async () => {},
    startTyping: async () => {},
    stopTyping: async () => {},
    presence: { setActivity: () => {}, setPendingQueue: () => {}, markPendingDelivered: () => {}, setStatus: () => {} },
  } as unknown as PlatformAdapter;
  let sink: FollowUpSink | undefined;
  const session = {
    conversationId: ID,
    runTurn: async (_input: unknown, h: AgentStreamHandlers) => o.turn?.(h),
    setFollowUpSink: (s: FollowUpSink) => void (sink = s),
    abort: () => {},
  } as unknown as AgentSession;
  const agents: AgentFactory = { getOrCreate: () => session, peek: () => session, dispose: () => {} };
  const told: Array<{ id: string; used: TurnUsage; busy: boolean }> = [];
  const clock = { now: () => 1_000, schedule: (fn: () => void) => { const t = setTimeout(fn, 1); return () => clearTimeout(t); } };
  const registry: ConversationRegistry = (live = new ConversationRegistry(cfg, new Map([['web', platform]]), agents, clock, {
    onTurnUsage: (id, u) => {
      told.push({ id, used: u, busy: registry.isBusy(id) });
      if (u.subagents === 99) throw new Error('whoever counts broke');
    },
  }, o.store));
  const write = (content: string): void =>
    registry.route({ conversation: { platform: 'web', channel: 'main', thread: 'tt', kind: 'direct', user: 'owner' }, messageId: `m-${content}`, content, timestamp: 0 } as InboundMessage);
  return { registry, told, write, sink: () => sink! };
}

describe('what a turn used', () => {
  it('reaches whoever counts it while the conversation still reads as busy, also from a turn that fails, and cannot break one', async () => {
    let n = 0;
    const r = rig({
      turn: (h) => {
        n++;
        h.onTurnUsage?.(n === 1 ? { ...used(1), subagents: 99 } : used(n));
        if (n === 2) throw new Error('upstream 503');
        h.onText('done');
      },
    });
    for (const i of [1, 2, 3]) {
      r.write(`go ${i}`);
      await vi.waitFor(() => expect(r.told).toHaveLength(i), WAIT);
      await vi.waitFor(() => expect(r.registry.isBusy(ID)).toBe(false), WAIT);
    }
    expect(r.told.map((t) => [t.id, t.used.tokens?.total, t.busy])).toEqual([[ID, 1, true], [ID, 2, true], [ID, 3, true]]);
    expect(r.registry.activityOf(ID)?.outcome?.kind).toBe('done');
  });

  it('reaches them from work the agent does with no turn open', async () => {
    const r = rig({ turn: (h) => h.onTurnUsage?.(used(1)) });
    r.write('go');
    await vi.waitFor(() => expect(r.told).toHaveLength(1), WAIT);
    r.sink().handlers().onTurnUsage?.(used(2));
    expect(r.told[1]).toMatchObject({ id: ID, used: used(2) });
  });

  it('is said to be unknown for a turn the last process went away in, and not for one its agent was never handed', () => {
    const at = join(tmp(), 'conversations.json');
    const before = new ConversationStore(at);
    for (const [key, session] of [[ID, 'S7'], ['web#main#uu', undefined]] as const) {
      before.bind(key, 'cc');
      before.recordLane(key, 'cc', 'web', { channel: 'main', thread: key.slice(-2) }, 500);
      if (session) before.setAgentSession(key, 'cc', session);
      before.setInFlight(key, 600);
    }
    const r = rig({ store: new ConversationStore(at) });
    expect(r.registry.recoverInterruptedTurns()).toBe(2);
    expect(r.told.map((t) => [t.id, t.used])).toEqual([[ID, { session: 'S7', subagents: 0, unseen: 600 }]]);
  });
});
