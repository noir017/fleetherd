import type { SessionUpdate } from '@agentclientprotocol/sdk';
import { describe, expect, it } from 'vitest';
import { ConversationRegistry } from './conversation.js';
import { withOutboundPacing } from './paced-adapter.js';
import { OutboundPacer } from '../core/outbound-pacer.js';
import { parseConfig, type Config } from '../config/schema.js';
import type { PlatformAdapter, PlatformCapabilities, SendOptions } from '../platform/adapter.js';
import type { AgentFactory, AgentSession, AgentStreamHandlers } from './agent.js';
import { translateUpdate, type TurnState } from './agent-acp-translate.js';
import type { InboundMessage } from '../types.js';

/**
 * The agent's thinking through the real wiring — ACP updates through translateUpdate, then
 * ConversationRegistry → TurnRunner → ToolRenderer → the paced adapter → a fake platform: a folded
 * row in the tool bubble where the platform shows thoughts (the web UI), and on every other
 * platform exactly the messages, byte for byte, that the same turn without them would have sent.
 */

const text = (t: string): SessionUpdate => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: t } });
const thought = (t: string, parent?: string): SessionUpdate =>
  ({
    sessionUpdate: 'agent_thought_chunk',
    content: { type: 'text', text: t },
    ...(parent ? { _meta: { claudeCode: { parentToolUseId: parent } } } : {}),
  }) as SessionUpdate;
const tool = (id: string, status: 'in_progress' | 'completed'): SessionUpdate =>
  ({ sessionUpdate: 'tool_call', toolCallId: id, title: 'npm test', kind: 'execute', rawInput: { command: 'npm test' }, status }) as SessionUpdate;

const TURN: SessionUpdate[] = [
  thought('The user wants tests. '),
  thought('Run them first.'),
  text('Running the tests.'),
  thought('Which runner?'),
  tool('t1', 'in_progress'),
  thought('a subagent musing', 'toolu_sub'),
  tool('t1', 'completed'),
  thought('All green; '),
  thought('say so.'),
  text('All 12 pass.'),
];

const tick = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function rig(caps: Partial<PlatformCapabilities>, updates: SessionUpdate[]) {
  const parsed = parseConfig({
    platforms: { p: { type: 'telegram', token: 't' } },
    agents: [{ id: 'cc', harness: 'claude' }],
    routing: { default: 'cc', pipeline: [] },
    display: { header: { enabled: false }, footer: { enabled: false } },
  });
  const cfg: Config = {
    ...parsed,
    inbound: { ...parsed.inbound, mergeWindowMs: 1, maxMergeWindowMs: 1 },
    outbound: { ...parsed.outbound, ratePerSec: 1000 },
    stream: { ...parsed.stream, flushIntervalMs: 20 },
  };
  const clock = {
    now: () => Date.now(),
    schedule: (fn: () => void, ms: number) => {
      const timer = setTimeout(fn, ms);
      return () => clearTimeout(timer);
    },
  };
  const sends: Array<{ id: string; text: string; opts: SendOptions | undefined }> = [];
  const latest = new Map<string, string>();
  /** Every write, in order — what "byte for byte" is checked against. Durations vary run to run. */
  const ops: string[] = [];
  const steady = (t: string): string => t.replace(/([✓✗]) \d+ms/g, '$1');
  let seq = 0;
  let finished = false;
  const platform = {
    platform: 'p',
    platformType: 'telegram',
    capabilities: { thread: false, editMessage: true, maxMessageLength: 20_000, ...caps },
    measureRendered: (s: string) => s.length,
    sendMessage: async (address: { channel: string }, t: string, opts?: SendOptions) => {
      const id = `m${++seq}`;
      sends.push({ id, text: t, opts });
      latest.set(id, t);
      ops.push(`send ${id} ${opts?.kind ?? ''} ${steady(t)}`);
      return { address, messageId: id };
    },
    editMessage: async (ref: { messageId: string }, t: string) => {
      latest.set(ref.messageId, t);
      ops.push(`edit ${ref.messageId} ${steady(t)}`);
    },
    addReaction: async () => {},
    removeReaction: async () => {},
    startTyping: async () => {},
    stopTyping: async () => {},
  } as unknown as PlatformAdapter;
  const factory: AgentFactory = {
    getOrCreate(conversationId): AgentSession {
      return {
        conversationId,
        // What the ACP runtime does with its handlers: one TurnState per turn, every update through translate.
        runTurn: async (_input, handlers: AgentStreamHandlers) => {
          const st: TurnState = { handlers, lastSegment: 'none', toolLedger: new Map(), toolIndexSeq: 0, subagents: new Map() };
          for (const u of updates) translateUpdate(u, st);
          finished = true;
        },
        abort: () => {},
        setFollowUpSink: () => {},
        dispose: () => {},
      };
    },
    peek: () => undefined,
    dispose: () => {},
  };
  const reg = new ConversationRegistry(cfg, new Map([['p', withOutboundPacing(platform, new OutboundPacer(cfg.outbound, clock))]]), factory, clock);
  return {
    /** Run the turn; resolve with every message as the chat finally shows it, and how it was marked. */
    async run(): Promise<Array<{ text: string; kind?: string }>> {
      reg.route({ conversation: { platform: 'p', channel: 'c1', kind: 'direct', user: 'u1' }, messageId: 'm0', content: 'go', timestamp: 0 } as InboundMessage);
      for (let i = 0; i < 300 && !(finished && [...latest.values()].some((t) => t.includes('All 12 pass.'))); i++) await tick(10);
      await tick(150);
      return sends.map((s) => ({ text: steady(latest.get(s.id) ?? ''), ...(s.opts?.kind ? { kind: s.opts.kind } : {}) }));
    },
    ops,
  };
}

describe('the agent thinking', () => {
  it('changes nothing a chat platform is sent', async () => {
    const a = rig({}, TURN);
    const b = rig({}, TURN.filter((u) => u.sessionUpdate !== 'agent_thought_chunk'));
    const withThoughts = await a.run();
    const without = await b.run();
    expect(withThoughts).toEqual(without);
    expect(a.ops).toEqual(b.ops);
    expect(withThoughts.map((m) => m.text).join('\n')).not.toMatch(/thought|Run them|green/);
  });

  it('is a row of the tool bubble where the platform shows thoughts, with no subagent musing in it', async () => {
    const msgs = await rig({ thoughts: true }, TURN).run();
    expect(msgs.filter((m) => m.kind !== 'tools').map((m) => m.text)).toEqual(['Running the tests.', 'All 12 pass.']);
    expect(msgs.filter((m) => m.kind === 'tools').map((m) => m.text)).toEqual([
      '~~~thought\nThe user wants tests. Run them first.\n~~~',
      '~~~thought\nWhich runner?\n~~~\n💻 Bash: "npm test" ✓\n~~~thought\nAll green; say so.\n~~~',
    ]);
    // In the order a reader follows the turn: thinking, the reply, thinking and the tool, the reply.
    expect(msgs.map((m) => m.kind ?? 'reply')).toEqual(['tools', 'reply', 'tools', 'reply']);
  });
});
