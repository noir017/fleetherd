import { describe, expect, it } from 'vitest';
import { adapterModule, adapterSource } from './claude-adapter.test-helpers.js';
import { readGoal } from './claude-goal.js';
import { ConversationRegistry } from './conversation.js';
import { promptBlocks } from './agent-acp.js';
import { parseConfig, type Config } from '../config/schema.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import type { AgentFactory, AgentSession, RunTurnInput } from './agent.js';
import type { InboundMessage } from '../types.js';

// The installed adapter's own snapshot builders, and the call it puts a snapshot in `_meta` with:
// what they make is run through readGoal, so a renamed or moved field fails here, not in the browser.
const { goalUpdateFromPrompt, toGoalSnapshot } = await adapterModule<{
  goalUpdateFromPrompt(prompt: string): unknown;
  toGoalSnapshot(message: unknown): unknown;
}>('v1/goal-extension.js');
const { AIR_GOAL_KEY, withAirMeta } = await adapterModule<{
  AIR_GOAL_KEY: string;
  withAirMeta(meta: unknown, key: string, payload: unknown): unknown;
}>('air-extension.js');
const sent = (goal: unknown): unknown => withAirMeta(undefined, AIR_GOAL_KEY, goal);

describe('readGoal', () => {
  it('is given what the adapter publishes, where it publishes it', () => {
    expect(adapterSource('v1/acp-agent.js')).toContain('_meta: withAirMeta(undefined, AIR_GOAL_KEY, goal)');
  });

  it("reads the snapshot claude-agent-acp announces for a `/goal` prompt", () => {
    expect(readGoal(sent(goalUpdateFromPrompt('/goal  every test passes ')))).toEqual({ objective: 'every test passes', status: 'active' });
  });

  it("reads the snapshot it builds from Claude Code's active_goal", () => {
    const snapshot = toGoalSnapshot({
      type: 'active_goal',
      value: { condition: ' ship it ', iterations: 3, set_at: 1_790_000_000_000, tokens_at_start: 0, last_reason: 'lint is red' },
      uuid: '00000000-0000-0000-0000-000000000000',
      session_id: 's',
    });
    expect(readGoal(sent(snapshot))).toEqual({
      objective: 'ship it',
      status: 'active',
      iterations: 3,
      lastReason: 'lint is red',
      createdAt: 1_790_000_000_000,
    });
  });

  it('reads a cleared goal as null, both ways the adapter clears one', () => {
    expect(readGoal(sent(goalUpdateFromPrompt('/goal clear')))).toBeNull();
    expect(readGoal(sent(null))).toBeNull();
  });

  it('reads it where 0.81 puts it, at the root of `_meta`: a host may still run that', () => {
    expect(readGoal({ goal: { objective: 'ship it', status: 'active', iterations: 2 } })).toEqual({
      objective: 'ship it',
      status: 'active',
      iterations: 2,
    });
    expect(readGoal({ goal: null })).toBeNull();
    expect(readGoal({ jetbrains: { air: { version: 1, sessionFailure: {} } } })).toBeUndefined();
  });

  it('says nothing for an update about something else, or one it cannot read', () => {
    expect(readGoal(undefined)).toBeUndefined();
    expect(readGoal({ fleetherd: { subagent: {} } })).toBeUndefined();
    expect(readGoal({ goal: { objective: '', status: 'active' } })).toBeUndefined();
    expect(readGoal({ goal: { objective: 'x', status: 'someday' } })).toBeUndefined();
    expect(readGoal({ goal: 'x' })).toBeUndefined();
  });

  it('keeps every status the extension defines', () => {
    for (const status of ['active', 'paused', 'blocked', 'limited', 'complete']) {
      expect(readGoal({ goal: { objective: 'x', status, controlMethod: '_session/goal' } })?.status).toBe(status);
    }
  });
});

/**
 * A `/goal` typed in the chat reaches Claude Code as it was typed: the gateway has no `/goal` of its
 * own, so the registry passes it through as the prompt, and the prompt's first block is what the
 * adapter matches (`publishGoalFromPrompt` reads `prompt[0].text`). Pinned end to end with the
 * adapter's own matcher, so the banner's one way in cannot be lost to a command the gateway grows.
 */
describe('a /goal typed in the chat', () => {
  it('reaches a claude agent as its prompt, unchanged, and the adapter reads a goal off it', async () => {
    const parsed = parseConfig({
      platforms: { discord: { type: 'discord', token: 't' } },
      agents: [{ id: 'cc', harness: 'claude' }],
      routing: { default: 'cc' },
    });
    const cfg: Config = { ...parsed, inbound: { ...parsed.inbound, mergeWindowMs: 1, maxMergeWindowMs: 1 } };
    const inputs: RunTurnInput[] = [];
    const factory: AgentFactory = {
      getOrCreate: (conversationId) =>
        ({
          conversationId,
          runTurn: async (input: RunTurnInput) => void inputs.push(input),
          abort: () => {},
          dispose: () => {},
        }) as AgentSession,
      peek: () => undefined,
      dispose: () => {},
    };
    const platform = {
      capabilities: { thread: false, editMessage: true, maxMessageLength: 4000 },
      sendMessage: async (address: unknown) => ({ address, messageId: 'o1' }),
      editMessage: async () => {},
      addReaction: async () => {},
      startTyping: async () => {},
      stopTyping: async () => {},
      measureRendered: (t: string) => t.length,
    } as unknown as PlatformAdapter;
    const clock = { now: () => Date.now(), schedule: (fn: () => void, ms: number) => ((t) => () => clearTimeout(t))(setTimeout(fn, ms)) };
    const reg = new ConversationRegistry(cfg, new Map([['discord', platform]]), factory, clock);
    reg.route({
      conversation: { platform: 'discord', channel: 'c1', kind: 'direct', user: 'u1' },
      messageId: 'm1',
      content: '/goal every test passes',
      timestamp: 0,
    } as InboundMessage);
    await new Promise((r) => setTimeout(r, 50));

    expect(inputs.map((i) => i.prompt)).toEqual(['/goal every test passes']);
    const first = promptBlocks(inputs[0]!, true, true)[0];
    expect(first).toEqual({ type: 'text', text: '/goal every test passes' });
    expect(readGoal(sent(goalUpdateFromPrompt(first?.type === 'text' ? first.text : '')))).toEqual({
      objective: 'every test passes',
      status: 'active',
    });
  });
});
