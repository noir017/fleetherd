import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseConfig, type Config } from '../config/schema.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import type { InboundMessage } from '../types.js';
import { TurnFailure, type AgentFactory, type AgentSession, type AgentStreamHandlers, type RunTurnInput } from './agent.js';
import { ConversationRegistry } from './conversation.js';
import { CONTINUE_SENDER, SCHEDULED_SENDER, type PersonWords, type WordsOf } from './turn-senders.js';

/**
 * What goes before a person's words (ConversationHooks.introduce), through a real registry, merger and turn
 * runner: the agent alone gets it, and it counts as told exactly when the agent has it.
 */

const inbound = (content: string, user = 'owner'): InboundMessage => ({
  conversation: { platform: 'web', channel: 'main', thread: 'tt', kind: 'direct', user },
  messageId: `m-${content}`,
  content,
  timestamp: 0,
});

type Turn = 'ok' | 'fail' | 'not started' | 'not sent' | 'hold';

let live: ConversationRegistry | undefined;
afterEach(() => live?.dispose());

/** `introduce` has something to say until it is told that the agent has it, as an iteration does. */
function rig(script: Turn[], steer?: 'joined' | 'refused') {
  const parsed = parseConfig({
    platforms: { web: { type: 'webui', token: 't' } },
    agents: [{ id: 'cc', harness: 'claude' }],
    routing: { default: 'cc', pipeline: [] },
    display: { header: { enabled: false }, footer: { enabled: false } },
  });
  const cfg: Config = { ...parsed, inbound: { ...parsed.inbound, mergeWindowMs: 1, maxMergeWindowMs: 1 } };
  const got: string[] = [];
  const told: string[] = [];
  const words: string[] = [];
  const state = { due: true };
  const whose: WordsOf[] = [];
  const agent = {
    runTurn: async (input: RunTurnInput, h: AgentStreamHandlers) => {
      const how = script.shift() ?? 'ok';
      if (how === 'not started') throw new TurnFailure('did not come up', 'startup', true);
      got.push(input.prompt);
      h.onPrompted?.();
      if (how === 'not sent') throw new TurnFailure('the link broke', 'other', true);
      if (how === 'fail') throw new TurnFailure('upstream 503', 'service');
      if (how === 'hold') await new Promise<void>(() => {});
      h.onText('Done.');
    },
    abort: () => {},
    setFollowUpSink: () => {},
    dispose: () => {},
    ...(steer ? { steer: async (input: RunTurnInput) => (got.push(`${steer}: ${input.prompt}`), steer) } : {}),
  } as unknown as AgentSession;
  const factory: AgentFactory = { getOrCreate: () => agent, peek: () => undefined, dispose: () => {} };
  const platform = {
    platform: 'web',
    capabilities: { thread: true, editMessage: true, maxMessageLength: 2000 },
    measureRendered: (s: string) => s.length,
    sendMessage: async (address: unknown) => ({ address, messageId: 's' }),
    editMessage: async () => {},
    addReaction: async () => {},
    startTyping: async () => {},
    stopTyping: async () => {},
  } as unknown as PlatformAdapter;
  const registry = new ConversationRegistry(
    cfg,
    new Map([['web', platform]]),
    factory,
    { now: () => Date.now(), schedule: (fn, ms) => { const t = setTimeout(fn, Math.min(ms, 5)); return () => clearTimeout(t); } },
    {
      onPersonWords: (_id: string, w: PersonWords) => void words.push(w.text),
      introduce: (_id: string, says: string, of: WordsOf) =>
        (whose.push(of), state.due)
          ? {
              prompt: `[before]\n${says}`,
              went: () => void (told.push('went'), (state.due = false)),
              lost: () => void (told.push('lost'), (state.due = true)),
            }
          : undefined,
    }
  );
  live = registry;
  const until = (n: number): Promise<void> => vi.waitFor(() => expect(got).toHaveLength(n), { timeout: 5_000, interval: 5 });
  return { registry, got, told, words, whose, state, until };
}

describe('what goes before a person\'s words', () => {
  it('is the agent\'s alone, and once: on record are the words as they were typed', async () => {
    const r = rig(['ok', 'ok']);
    r.registry.route(inbound('hello'));
    await r.until(1);
    r.registry.route(inbound('and now?'));
    await r.until(2);
    expect(r.got).toEqual(['[before]\nhello', 'and now?']);
    expect(r.told).toEqual(['went']);
    expect(r.words).toEqual(['hello', 'and now?']);
  });

  it('goes with the words again where the agent did not get them, and not where it did', async () => {
    const r = rig(['not started', 'not sent', 'fail', 'ok']);
    r.registry.route(inbound('one'));
    await vi.waitFor(() => expect(r.told).toEqual(['lost']), { timeout: 5_000, interval: 5 });
    r.registry.route(inbound('two'));
    await vi.waitFor(() => expect(r.told).toEqual(['lost', 'went', 'lost']), { timeout: 5_000, interval: 5 });
    r.registry.route(inbound('three'));
    await r.until(2);
    r.registry.route(inbound('four'));
    await r.until(3);
    // What was held went in front of the next ones, under one and the same.
    expect(r.got).toEqual(['[before]\none\ntwo', '[before]\none\ntwo\nthree', 'four']);
  });

  it('is not put before a command, nor before what no person wrote: the next words of theirs have it', async () => {
    const r = rig(['ok', 'ok', 'ok', 'ok']);
    r.registry.route(inbound('/compact'));
    await r.until(1);
    void r.registry.runScheduledPrompt({ key: 'web#main#tt' as never, platform: 'web', address: { channel: 'main', thread: 'tt' }, agentId: 'cc', prompt: 'nightly', user: SCHEDULED_SENDER });
    await r.until(2);
    void r.registry.runScheduledPrompt({ key: 'web#main#tt' as never, platform: 'web', address: { channel: 'main', thread: 'tt' }, agentId: 'cc', prompt: 'go on', user: CONTINUE_SENDER });
    await r.until(3);
    expect([r.got, r.told]).toEqual([['/compact', 'nightly', 'go on'], []]);
    r.registry.route(inbound('hello'));
    await r.until(4);
    expect(r.got.at(-1)).toBe('[before]\nhello');
  });

  it('goes before what another agent sent too, which is told apart, and whether a person is in the turn is known while it runs', async () => {
    const key = 'web#main#tt' as never;
    const at = { channel: 'main', thread: 'tt' };
    const r = rig(['ok', 'hold']);
    r.registry.route(inbound('hello'));
    await r.until(1);
    await vi.waitFor(() => expect(r.registry.askedByPerson(key)).toBe(false), { timeout: 5_000, interval: 5 });
    r.state.due = true;
    await r.registry.handTo(key, 'web', at, 'add it', '**↳ Message from X**', { queue: true, promptText: '↳ Message from X\n\nadd it' });
    await r.until(2);
    expect(r.got[1]).toBe('[before]\n↳ Message from X\n\nadd it');
    expect(r.whose).toEqual(['person', 'agent']);
    expect(r.words).toEqual(['hello']);
    // Another agent's words are nobody's in particular, and a plugin's stand under its name.
    expect(r.registry.askedByPerson(key)).toBe(false);
    r.registry.dispose();

    for (const [text, theirs] of [['do it', true], ['[plugin:notes] do it', false]] as const) {
      const one = rig(['hold']);
      one.registry.route(inbound(text));
      await one.until(1);
      expect(one.registry.askedByPerson(key), text).toBe(theirs);
      expect(one.registry.askedByPlugin(key), text).toBe(!theirs);
      one.registry.dispose();
    }
  });

  it('goes with words the running turn takes, and stays for later where it takes none', async () => {
    const joined = rig(['hold'], 'joined');
    void joined.registry.runScheduledPrompt({ key: 'web#main#tt' as never, platform: 'web', address: { channel: 'main', thread: 'tt' }, agentId: 'cc', prompt: 'nightly', user: SCHEDULED_SENDER });
    await joined.until(1);
    joined.registry.route(inbound('hello'));
    await joined.until(2);
    await vi.waitFor(() => expect(joined.told).toEqual(['went']));
    expect(joined.got).toEqual(['nightly', 'joined: [before]\nhello']);
    joined.registry.dispose();

    const refused = rig(['hold'], 'refused');
    void refused.registry.runScheduledPrompt({ key: 'web#main#tt' as never, platform: 'web', address: { channel: 'main', thread: 'tt' }, agentId: 'cc', prompt: 'nightly', user: SCHEDULED_SENDER });
    await refused.until(1);
    refused.registry.route(inbound('hello'));
    await refused.until(2);
    expect([refused.told, refused.state.due]).toEqual([[], true]);
  });
});
