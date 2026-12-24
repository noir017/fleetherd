import type { PromptResponse, SessionUpdate } from '@agentclientprotocol/sdk';
import { describe, expect, it } from 'vitest';
import type { TurnUsage } from '../types.js';
import { TurnMeter } from './turn-meter.js';

/**
 * Replays what the real adapters sent on 2026-12-24 to a model backend that answers with fixed counts:
 * claude-agent-acp 0.119.2 (120 in, 5,000 read, 12 out a call, $0.00172) and codex-acp 2.5.0.
 */

const CALL = { inputTokens: 120, cachedInputTokens: 5000, cachedWriteTokens: 0, outputTokens: 12, reasoningOutputTokens: 0 };
const calls = (n: number) => ({ totalTokens: 5132 * n, inputTokens: 120 * n, cachedInputTokens: 5000 * n, cachedWriteTokens: 0, outputTokens: 12 * n, reasoningOutputTokens: 0 });
/** `own` model calls of the main agent's in its total, `all` with its sub-agents in the rows by model. */
const claude = (own: number, all: number, stopReason = 'end_turn'): PromptResponse =>
  ({
    stopReason,
    usage: { inputTokens: 120 * own, outputTokens: 12 * own, cachedReadTokens: 5000 * own, cachedWriteTokens: 0, totalTokens: 5132 * own },
    _meta: { quota: { token_count: calls(own), model_usage: all ? [{ model: 'claude-opus-5-5', token_count: calls(all) }] : [] } },
  }) as PromptResponse;
const codexCount = { totalTokens: 6300, inputTokens: 2400, cachedInputTokens: 3600, cacheWriteInputTokens: 0, outputTokens: 300, reasoningOutputTokens: 120 };
const codex = (count: typeof codexCount = codexCount): PromptResponse =>
  ({
    stopReason: 'end_turn',
    usage: { totalTokens: 6300, inputTokens: 2400, cachedReadTokens: 3600, cachedWriteTokens: 0, outputTokens: 300, thoughtTokens: 120 },
    _meta: { quota: { token_count: count, model_usage: [{ model: 'gpt-6-luna', token_count: count }] } },
  }) as PromptResponse;
const codexStopped = { stopReason: 'cancelled', usage: null, _meta: { quota: { token_count: null, model_usage: [] } } } as unknown as PromptResponse;

const paid = (amount: number, origin = 'human', currency = 'USD'): SessionUpdate =>
  ({ sessionUpdate: 'usage_update', used: 5132, size: 1_000_000, cost: { amount, currency }, _meta: { '_claude/origin': { kind: origin }, '_claude/model': 'claude-opus-5-5' } }) as SessionUpdate;
const says = (text: string, meta?: Record<string, unknown>): SessionUpdate =>
  ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text }, ...(meta ? { _meta: meta } : {}) }) as SessionUpdate;
/** A sub-agent of claude's, as acp-native-subagents.ts passes it on. */
const spawned = (id: string): SessionUpdate =>
  ({ sessionUpdate: 'session_info_update', _meta: { 'fleetherd/subagent': { task: { kind: 'spawned', id, name: 'Probe', taskType: 'agent', description: 'Probe', canStop: false } } } }) as SessionUpdate;
const call = (id: string, rawInput: unknown, more: Record<string, unknown> = {}): SessionUpdate =>
  ({ sessionUpdate: 'tool_call', toolCallId: id, kind: 'other', status: 'in_progress', title: 'a tool', rawInput, ...more }) as SessionUpdate;

function opened(id = 'S1'): TurnMeter {
  const m = new TurnMeter();
  m.sessionOpened(id);
  return m;
}
/** A turn: its prompts all go out, then each is answered. */
function turn(m: TurnMeter, answers: Array<PromptResponse | 'unsent' | undefined>, updates: SessionUpdate[] = []): TurnUsage | undefined {
  const ends = answers.map(() => m.sent('S1'));
  for (const u of updates) m.heard(u, true);
  ends.forEach((end, i) => end(answers[i]));
  return m.end();
}
const tokens = (n: number) => ({ total: 5132 * n, input: 120 * n, cacheRead: 5000 * n, cacheWrite: 0, output: 12 * n });

describe('what a turn used, as claude reports it', () => {
  it('is the rows by model, which count its sub-agents, and what the session has cost so far', () => {
    const m = opened();
    expect(turn(m, [claude(1, 1)], [paid(0.00172)])).toEqual({ session: 'S1', opened: true, tokens: tokens(1), sessionCost: { amount: 0.00172, currency: 'USD' }, subagents: 0 });
    // Two calls of its own and one more in the rows; the last of several costs is the one that counts.
    expect(turn(m, [claude(2, 3)], [paid(0.004), paid(0.00688)])).toEqual({ session: 'S1', tokens: tokens(3), sessionCost: { amount: 0.00688, currency: 'USD' }, subagents: 0 });
  });

  it('is there for a turn that was stopped, whose own total is zero', () => {
    expect(turn(opened(), [claude(0, 2, 'cancelled')], [paid(0.01058)])).toMatchObject({ tokens: tokens(2), sessionCost: { amount: 0.01058 } });
    // Stopped before the first call was over: zeros everywhere, which is no report.
    const early = turn(opened(), [claude(0, 0, 'cancelled')])!;
    expect(early).toEqual({ session: 'S1', opened: true, subagents: 0 });
  });

  it('is all of its prompts when somebody spoke in between: the first is answered with zeros, the last has it all', () => {
    const used = turn(opened(), [claude(0, 0), claude(2, 3)], [paid(0.00688)])!;
    expect(used.tokens).toEqual(tokens(3));
    expect(used.tokensShort).toBeUndefined();
    expect(turn(opened(), [claude(1, 1), claude(2, 2)])!.tokens).toEqual(tokens(3));
  });

  it('says there was more when the agent went on by itself after a sub-agent: that is in the cost and in no tokens', () => {
    const used = turn(opened(), [claude(2, 4)], [spawned('a1'), paid(0.01376), paid(0.03052, 'task-notification')])!;
    expect(used).toEqual({ session: 'S1', opened: true, tokens: tokens(4), tokensShort: true, sessionCost: { amount: 0.03052, currency: 'USD' }, subagents: 1 });
  });

  it('is a turn of its own when a command it left running wakes it with no turn open', () => {
    const m = opened();
    turn(m, [claude(2, 3)], [paid(0.05932)]);
    expect(m.workedAlone).toBe(false);
    m.heard(says('Background work finished.'), false);
    m.heard(paid(0.06276, 'task-notification'), false);
    expect(m.workedAlone).toBe(true);
    expect(m.end()).toEqual({ session: 'S1', sessionCost: { amount: 0.06276, currency: 'USD' }, subagents: 0 });
    // Several tasks that end together get one answer, and a result that cost nothing each.
    m.heard(paid(0.06276, 'task-notification'), false);
    expect(m.workedAlone).toBe(false);
    expect(turn(m, [claude(1, 1)], [paid(0.0662)])!.tokensShort).toBeUndefined();
  });

  it('counts each sub-agent once, however often it is heard of and in whichever turn', () => {
    const m = opened();
    expect(turn(m, [claude(1, 1)], [spawned('a1'), spawned('a1'), spawned('a2')])!.subagents).toBe(2);
    expect(turn(m, [claude(1, 1)], [spawned('a1'), spawned('a3')])!.subagents).toBe(1);
  });
});

describe('what a turn used, as codex reports it', () => {
  it('is the count of the whole turn, with what was written to the cache under its own name, and no cost', () => {
    expect(turn(opened(), [codex()])).toEqual({ session: 'S1', opened: true, tokens: { total: 6300, input: 2400, cacheRead: 3600, cacheWrite: 0, output: 300 }, subagents: 0 });
    expect(turn(opened(), [codex({ ...codexCount, totalTokens: 6400, cacheWriteInputTokens: 100 })])!.tokens).toMatchObject({ total: 6400, cacheWrite: 100 });
    expect(turn(opened(), [{ stopReason: 'end_turn', _meta: { quota: { token_count: { ...CALL, cachedWriteTokens: 7 } } } } as unknown as PromptResponse])!.tokens).toMatchObject({ cacheWrite: 7, total: 5139 });
  });

  it('is nothing for a turn that was stopped, and short when one of two prompts has nothing', () => {
    expect(turn(opened(), [codexStopped])).toEqual({ session: 'S1', opened: true, subagents: 0 });
    expect(turn(opened(), [codex(), codexStopped])).toMatchObject({ tokens: { total: 6300 }, tokensShort: true });
  });

  it('leaves out what its sub-agents used, and says so', () => {
    const m = opened();
    const activity = (activityKind: string) => call(`c-${activityKind}`, { agentThreadId: 'T9', agentPath: '/root/probe', activityKind });
    expect(turn(m, [codex()], [activity('started')])).toMatchObject({ subagents: 1, tokensShort: true });
    // News of its end after the turn is not the agent at work.
    m.heard(activity('completed'), false);
    expect(m.workedAlone).toBe(false);
    expect(turn(m, [codex()])).toEqual({ session: 'S1', tokens: expect.anything(), subagents: 0 });
  });
});

describe('what a turn used, otherwise', () => {
  it('is ACP\'s own `usage` for an agent that has only that, and nothing for one that says nothing', () => {
    const plain = { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } as PromptResponse;
    expect(turn(opened(), [plain])!.tokens).toEqual({ total: 15, input: 10, cacheRead: 0, cacheWrite: 0, output: 5 });
    expect(turn(opened(), [{ stopReason: 'end_turn' }])).toEqual({ session: 'S1', opened: true, subagents: 0 });
  });

  it('takes no credits for money: a cost without a currency is none', () => {
    for (const currency of ['', 'credits', '$']) expect(turn(opened(), [claude(1, 1)], [paid(3, 'human', currency)])!.sessionCost).toBeUndefined();
    for (const amount of [NaN, -1]) expect(turn(opened(), [claude(1, 1)], [paid(amount)])!.sessionCost).toBeUndefined();
    expect(turn(opened(), [claude(1, 1)], [paid(3, 'human', 'eur')])!.sessionCost).toEqual({ amount: 3, currency: 'EUR' });
  });

  it('is a turn that reported nothing when the prompt broke off or was never answered, and no turn when the agent never got it', () => {
    expect(turn(opened(), [undefined])).toEqual({ session: 'S1', opened: true, subagents: 0 });
    const killed = opened();
    killed.sent('S1');
    expect(killed.end()).toEqual({ session: 'S1', opened: true, subagents: 0 });
    const away = opened();
    expect(turn(away, ['unsent'])).toBeUndefined();
    expect(turn(away, [claude(1, 1)])).toMatchObject({ opened: true, tokens: tokens(1) });
  });

  it('counts an answer that comes after its turn with the next one', () => {
    const m = opened();
    const late = m.sent('S1');
    expect(m.end()!.tokens).toBeUndefined();
    late(claude(2, 2));
    expect(turn(m, [claude(1, 1)])).toEqual({ session: 'S1', tokens: tokens(3), subagents: 0 });
  });

  it('knows a sub-agent by the call that starts it where the harness says no more', () => {
    const task = call('t1', { description: 'look', subagent_type: 'general' });
    const claudeTask = call('t2', {}, { _meta: { claudeCode: { toolName: 'Task' } } });
    const agy = call('t3', {}, { title: 'Run invoke_subagent' });
    expect(turn(opened(), [claude(1, 1)], [task, task, claudeTask, agy, call('t4', { command: 'ls' })])!.subagents).toBe(3);
  });

  it('goes on in the next gateway process where this one stopped', () => {
    const m = opened();
    const first = m.sent('S1');
    m.sent('S1');
    m.heard(spawned('a1'), true);
    m.heard(paid(0.01), true);
    first(claude(1, 1));
    const next = new TurnMeter();
    next.restore(JSON.parse(JSON.stringify(m.snapshot())));
    // The prompt still unanswered is put out again there.
    expect(turn(next, [claude(2, 2)], [spawned('a1'), spawned('a2')])).toEqual({ session: 'S1', opened: true, tokens: tokens(3), sessionCost: { amount: 0.01, currency: 'USD' }, subagents: 2 });
  });
});
