import { describe, expect, it } from 'vitest';
import { parseConfig } from '../config/schema.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import type { ConversationId, InboundMessage } from '../types.js';
import type { AgentFactory, AgentSession } from './agent.js';
import { ConversationRegistry } from './conversation.js';
import { parseRetryButtonId } from '../core/turn-retry.js';
import { DELEGATE_SENDER, RECONNECT_SENDER, SCHEDULED_SENDER, UPDATE_SENDER, type PersonWords } from './turn-senders.js';

/**
 * A conversation no agent may start in any more (ConversationHooks.overIn): the topic of a finished
 * job of an iteration, whose copy of the project the next job has by now. Every way there is to start
 * one is tried, and each of them does start one where the hook has nothing against it.
 */

const KEY = 'web#main#t1' as ConversationId;
const AT = { channel: 'main', thread: 't1' };
const clock = {
  now: () => Date.now(),
  schedule: (fn: () => void, ms: number) => {
    const t = setTimeout(fn, ms);
    return () => clearTimeout(t);
  },
};
const settled = (): Promise<void> => new Promise((r) => setTimeout(r, 30));

function rig(over: boolean, named = false) {
  const parsed = parseConfig({
    platforms: { web: { type: 'webui', token: 'a-secret-of-some-length-0123' } },
    agents: [{ id: 'cc', harness: 'claude' }, { id: 'oc', harness: 'opencode' }],
    routing: { default: 'cc' },
  });
  const cfg = { ...parsed, inbound: { ...parsed.inbound, mergeWindowMs: 1, maxMergeWindowMs: 1 } };
  /** What reached an agent, a session that was only opened included. */
  const started: string[] = [];
  const sessions = new Map<string, AgentSession>();
  const agents = {
    getOrCreate(id: string) {
      const s = {
        conversationId: id,
        runTurn: async (input: { prompt: string }) => {
          started.push(input.prompt || '(carried on)');
          if (input.prompt === 'fail') throw new Error('upstream busy');
        },
        ensureSession: async () => void started.push('(a session)'),
        modelSelector: () => undefined,
        sessionOptions: () => undefined,
        abort: () => {},
        dispose: () => {},
      } as unknown as AgentSession;
      if (!sessions.has(id)) sessions.set(id, s);
      return sessions.get(id)!;
    },
    peek: (id: string) => sessions.get(id),
    dispose: (id: string) => void sessions.delete(id),
  } as AgentFactory;
  const sent: string[] = [];
  const names: string[] = [];
  const retries: string[] = [];
  const state = { over };
  const platform = {
    capabilities: { thread: true, editMessage: true, wholeMessages: true, renameThread: true, buttons: true, editButtons: true, maxMessageLength: 4000 },
    sendButtons: async (address: unknown, _text: string, buttons: Array<{ id: string }>) => {
      retries.push(parseRetryButtonId(buttons[0]!.id)!.retryId);
      return { address, messageId: 'b' };
    },
    editButtons: async () => {},
    renameThread: async (_a: unknown, name: string) => void names.push(name),
    topics: { parentOf: () => undefined, childrenOf: () => [], hasThread: () => true, forkThread: async () => void started.push('(a fork)') },
    sendMessage: async (address: unknown, text: string) => {
      sent.push(text);
      return { address, messageId: `m${sent.length}` };
    },
    editMessage: async () => {},
    addReaction: async () => {},
    startTyping: async () => {},
    stopTyping: async () => {},
    measureRendered: (t: string) => t.length,
  } as unknown as PlatformAdapter;
  const wrote: PersonWords[] = [];
  const voices: string[] = [];
  const reg = new ConversationRegistry(cfg, new Map([['web', platform]]), agents, clock, {
    keepsName: () => named,
    overIn: (id) => (state.over && id === KEY ? 'nobody works here' : undefined),
    onWroteInOver: (_id, words) => void wrote.push(words),
    takeVoice: (_id, m) => m.attachments?.[0]?.name === 'voice.webm' && voices.push('taken') > 0,
  });
  const message = (content: string, more: Partial<InboundMessage> = {}, user = 'me'): InboundMessage =>
    ({ conversation: { platform: 'web', ...AT, kind: 'direct', user }, messageId: `u${Math.random()}`, content, timestamp: 0, ...more }) as InboundMessage;
  return {
    reg, state, started, sent, names, retries, wrote, voices, message,
    says: async (text: string, more: Partial<InboundMessage> = {}, transcript = false) => {
      reg.route(message(text, more), { transcript });
      await settled();
    },
  };
}
type Rig = ReturnType<typeof rig>;

/** Everything that puts an agent to work in a conversation it already has. */
const WAYS: Record<string, (r: Rig) => Promise<unknown>> = {
  'a message': (r) => r.says('go on'),
  'a command for the agent': (r) => r.says('/compact'),
  'its models being looked at': (r) => r.reg.modelPickerForRef({ platform: 'web', ...AT, kind: 'direct', user: 'me' }),
  'its settings being looked at': (r) => r.reg.optionsForRef({ platform: 'web', ...AT, kind: 'direct', user: 'me' }),
  'a scheduled run': (r) => r.reg.runScheduledPrompt({ key: KEY, platform: 'web', address: AT, agentId: 'cc', prompt: 'it is time' }),
  'a message of the gateway\'s': async (r) => {
    r.reg.dispatchTo(KEY, r.message('[sub-agent updates]', {}, UPDATE_SENDER));
    await settled();
  },
  'a message kept over a restart': async (r) => {
    r.reg.restoreInbox([{ conversationId: KEY, agentId: 'cc', input: { held: [], queued: [r.message('and this')], solo: [[r.message('it is time', {}, SCHEDULED_SENDER)], [r.message('do it', {}, DELEGATE_SENDER)]] } }]);
    await settled();
    await settled();
  },
};

describe('the topic of a job that is over', () => {
  it.each(Object.entries(WAYS))('starts no agent over %s', async (_name, way) => {
    const [open, over] = [rig(false), rig(true)];
    for (const r of [open, over]) {
      // It is a conversation with an agent, as the topic of a job is.
      (r.reg as unknown as { ensureState(k: string, platform: string, agent: string): void }).ensureState(KEY, 'web', 'cc');
      await way(r);
    }
    expect(open.started.length).toBeGreaterThan(0);
    expect(over.started).toEqual([]);
  });

  it('takes no failed turn up again that was there before, nor a menu to go back to one', async () => {
    const conv = { platform: 'web', ...AT, kind: 'direct', user: 'me' } as const;
    expect(await rig(true).reg.rewindTurn(KEY, conv, 1)).toBe('nobody works here');
    expect(await rig(false).reg.rewindTurn(KEY, conv, 1)).not.toBe('nobody works here');
    const r = rig(false);
    await r.says('fail');
    const [retryId] = r.retries;
    r.state.over = true;
    expect(await r.reg.retryTurn({ retryId: retryId!, user: 'me' })).toEqual({ done: false, text: 'nobody works here' });
    r.state.over = false;
    expect(await r.reg.retryTurn({ retryId: retryId!, user: 'me' })).toMatchObject({ done: true });
  });

  it('hands on what the person said, and only that', async () => {
    const r = rig(true);
    await r.says('make it blue', { attachments: [{ url: 'x', name: 'shot.png' }] as never });
    await r.says('/oc make it red');
    for (const command of ['/new', '/fork', '/model opus', '/oc', '/btw why?', '/compact']) await r.says(command);
    expect(r.wrote).toEqual([
      { text: 'make it blue', attachments: ['shot.png'] },
      { text: 'make it red', attachments: [] },
      ...Array.from({ length: 6 }, () => ({ text: '', attachments: [] })),
    ]);
    expect(r.started).toEqual([]);
    // Nothing of the gateway's own answers beside the one who takes the words.
    expect(r.sent).toEqual([]);
  });

  it('hands on a recording once it is words, and lets a turn from before be stopped', async () => {
    const r = rig(true);
    await r.says('', { attachments: [{ url: 'x', name: 'voice.webm' }] as never });
    expect([r.voices, r.wrote]).toEqual([['taken'], []]);
    await r.says('make it blue', {}, true);
    expect(r.wrote).toEqual([{ text: 'make it blue', attachments: [] }]);
    await r.says('/stop');
    expect(r.wrote).toHaveLength(1);
    expect(r.sent.at(-1)).toMatch(/Nothing is running/);
  });

  it('lets a turn go on that its agent is in already: the gateway was only restarted under it', async () => {
    const r = rig(true);
    r.reg.restoreInbox([{ conversationId: KEY, agentId: 'cc', input: { held: [], queued: [], solo: [[r.message('', {}, RECONNECT_SENDER)]] } }]);
    await settled();
    expect(r.started).toHaveLength(1);
  });
});

describe('a topic whose name says what it is for', () => {
  it('is not given another by the namer, also after a /clear took the one on record', async () => {
    const [any, named] = [rig(false), rig(false, true)];
    for (const r of [any, named]) {
      await r.says('/clear');
      await r.says('why is the button blue?');
    }
    expect([any.names, named.names]).toEqual([['[cc] why is the button blue?'], []]);
  });
});
