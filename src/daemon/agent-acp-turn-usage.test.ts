import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseConfig } from '../config/schema.js';
import { useTempDirs } from '../test-utils/temp-dir.test-helpers.js';
import type { TurnUsage } from '../types.js';
import { createAcpAgentFactory } from './agent-acp.js';
import type { AgentSession, AgentStreamHandlers } from './agent.js';

/**
 * One report of what a turn used for each turn the agent was in, whichever way it ended, from a real
 * child process speaking ACP. What the numbers are made of is turn-meter.test.ts's.
 */

const FAKE_AGENT = /* js */ `
const readline = require('node:readline');
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const notify = (sessionId, update) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } });
const text = (sid, t) => notify(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: t } });
let cost = 0;
const paid = (sid, calls, kind = 'human') => { cost += calls; notify(sid, { sessionUpdate: 'usage_update', used: 5132, size: 1000000, cost: { amount: cost, currency: 'USD' }, _meta: { '_claude/origin': { kind } } }); };
const count = (n) => ({ totalTokens: 10 * n, inputTokens: 2 * n, cachedInputTokens: 7 * n, cachedWriteTokens: 0, outputTokens: n, reasoningOutputTokens: 0 });
const ends = (id, own, all, stopReason = 'end_turn', meta = {}) => send({ jsonrpc: '2.0', id, result: { stopReason, usage: { inputTokens: 2 * own, outputTokens: own, cachedReadTokens: 7 * own, cachedWriteTokens: 0, totalTokens: 10 * own },
  _meta: { quota: { token_count: count(own), model_usage: all ? [{ model: 'm', token_count: count(all) }] : [] }, ...meta } } });
let open = [];
let sessions = 0;
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') return send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, authMethods: [],
    agentCapabilities: { loadSession: true, _meta: { claudeCode: { promptQueueing: true } } }, _meta: { steering: { supported: true } } } });
  if (msg.method === 'session/new') return send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'S' + ++sessions } });
  if (msg.method === 'session/load') { cost = 5; notify(msg.params.sessionId, { sessionUpdate: 'usage_update', used: 1, size: 1000000, cost: { amount: 5, currency: 'USD' } }); return send({ jsonrpc: '2.0', id: msg.id, result: {} }); }
  const sid = msg.params && msg.params.sessionId;
  if (msg.method === 'session/cancel') {
    if (!open.length || open.some((p) => p.deaf)) return;
    paid(sid, 2);
    for (const p of open.splice(0)) ends(p.id, 0, 2, 'cancelled');
    return;
  }
  if (msg.method !== 'session/prompt') return;
  const words = msg.params.prompt.map((b) => b.text || '').join(' ');
  if (open.length) {
    // Taken into the turn that runs: the first prompt is answered with zeros, the last has the whole of it.
    ends(open.pop().id, 0, 0);
    paid(sid, 3);
    return ends(msg.id, 2, 3);
  }
  if (/^(WAIT|DEAF)/.test(words)) { open.push({ id: msg.id, deaf: words === 'DEAF' }); return text(sid, 'at it'); }
  if (words === 'EXIT') return process.exit(1);
  if (words === 'ERROR') { paid(sid, 1); return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'broke' } }); }
  if (words === 'NOTSENT') return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'away', data: { notSent: true } } });
  text(sid, 'done');
  paid(sid, 1);
  ends(msg.id, 1, 1, 'end_turn', words === 'LIMIT' ? { jetbrains: { air: { version: 1, sessionFailure: { id: 'f1', actions: [], severity: 'error', category: 'rate_limit', title: 'Usage limit reached' } } } } : {});
  if (words === 'LATER') setTimeout(() => { text(sid, 'the build is done'); paid(sid, 4, 'task-notification'); }, 50);
});
`;

const tmp = useTempDirs();
let live: AgentSession | undefined;
afterEach(() => live?.dispose());

function rig(stored: { id?: string } = {}): { session: AgentSession; used: TurnUsage[]; run(prompt: string): Promise<string>; said: string[] } {
  const dir = tmp('aa-acp-turn-');
  const script = join(dir, 'fake-agent.cjs');
  writeFileSync(script, FAKE_AGENT);
  const cfg = parseConfig({
    platforms: { discord: { type: 'discord', token: 't' } },
    agents: [{ id: 'fake', harness: 'custom', command: process.execPath, args: [script], cwd: dir }],
    routing: { default: 'fake', pipeline: [] },
  });
  // Half of it is how long a stop is waited for.
  cfg.session.turnTimeoutMs = 2_000;
  const store = {
    agentSession: () => stored.id,
    setAgentSession: (_c: string, _a: string, id: string) => void (stored.id = id),
    conversationCwd: () => undefined,
  } as unknown as Parameters<typeof createAcpAgentFactory>[2];
  const session = (live = createAcpAgentFactory(cfg, join(dir, 'ipc.sock'), store, { provisions: [] }).getOrCreate('conv#1', 'fake'));
  const used: TurnUsage[] = [];
  const said: string[] = [];
  const handlers = (): AgentStreamHandlers => ({
    onText: (t) => void said.push(t),
    onToolStart: () => {},
    onToolFinish: () => {},
    onSegmentBreak: () => {},
    onTurnUsage: (u) => void used.push(u),
  });
  session.setFollowUpSink?.({ handlers, close: () => {} });
  const run = (prompt: string): Promise<string> =>
    session.runTurn({ sessionToken: 'tok', prompt }, handlers()).then(
      () => 'ended',
      (e: Error) => e.message
    );
  return { session, used, run, said };
}

async function until(what: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !what(); i++) await new Promise((r) => setTimeout(r, 20));
  expect(what()).toBe(true);
}
const tokens = (n: number) => ({ total: 10 * n, input: 2 * n, cacheRead: 7 * n, cacheWrite: 0, output: n });
const usd = (amount: number) => ({ amount, currency: 'USD' });

describe('a turn is reported once, with what it used', () => {
  it('when it ends as it should, when its agent reports a failure, and when it answers with an error', async () => {
    const { run, used } = rig();
    expect(await run('hello')).toBe('ended');
    expect(used).toEqual([{ session: 'S1', opened: true, tokens: tokens(1), sessionCost: usd(1), subagents: 0 }]);
    // The answer that carries the failure carries the count too.
    expect(await run('LIMIT')).toMatch(/Usage limit/);
    expect(used[1]).toEqual({ session: 'S1', tokens: tokens(1), sessionCost: usd(2), subagents: 0 });
    expect(await run('ERROR')).toMatch(/broke/);
    expect(used[2]).toEqual({ session: 'S1', sessionCost: usd(3), subagents: 0 });
    expect(used).toHaveLength(3);
  });

  it('with every prompt of the turn when a message joined it', async () => {
    const { session, run, used, said } = rig();
    const turn = run('WAIT');
    await until(() => said.length > 0);
    expect(await session.steer!({ prompt: 'and this' })).toBe('joined');
    await turn;
    expect(used).toEqual([{ session: 'S1', opened: true, tokens: tokens(3), sessionCost: usd(3), subagents: 0 }]);
  });

  it('when it was stopped, also by ending an agent that does not listen', async () => {
    const { session, run, used, said } = rig();
    const turn = run('WAIT');
    await until(() => said.length > 0);
    session.abort();
    await turn;
    expect(used).toEqual([{ session: 'S1', opened: true, tokens: tokens(2), sessionCost: usd(2), subagents: 0 }]);
    const deaf = run('DEAF');
    await until(() => said.length > 1);
    session.abort();
    await deaf;
    expect(used.slice(1)).toEqual([{ session: 'S1', subagents: 0 }]);
    // Loaded again in another process, which replays what it had cost: that is no reading of this turn's.
    await run('EXIT');
    expect(used.slice(2)).toEqual([{ session: 'S1', subagents: 0 }]);
    await until(() => session.reclaimState!() === 'no-child');
    await run('hello');
    expect(used.slice(3)).toEqual([{ session: 'S1', tokens: tokens(1), sessionCost: usd(6), subagents: 0 }]);
  });

  it('and not when the agent never got it', async () => {
    const { session, run, used } = rig();
    await run('NOTSENT');
    const turn = run('hello');
    session.abort();
    await turn;
    expect(used).toEqual([]);
    await run('hello');
    expect(used).toEqual([{ session: 'S1', opened: true, tokens: tokens(1), sessionCost: usd(1), subagents: 0 }]);
  });

  it('for what it does by itself after its turn, too', async () => {
    const { run, used } = rig();
    await run('LATER');
    await until(() => used.length === 2);
    expect(used[1]).toEqual({ session: 'S1', sessionCost: usd(5), subagents: 0 });
    await run('hello');
    expect(used.slice(2)).toEqual([{ session: 'S1', tokens: tokens(1), sessionCost: usd(6), subagents: 0 }]);
  });
});
