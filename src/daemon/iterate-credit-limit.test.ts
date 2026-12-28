import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseConfig, type Config } from '../config/schema.js';
import { useTempDirs } from '../test-utils/temp-dir.test-helpers.js';
import type { ConversationId } from '../types.js';
import { createAcpAgentFactory } from './agent-acp.js';
import { turnFailureReason, type AgentStreamHandlers } from './agent.js';
import { LONG, useWorlds, World } from './iterate-world.test-helpers.js';
import { TurnOutcomes } from './turn-outcomes.js';

const CREDIT_ERROR = 'Your workspace is out of credits. Add credits to continue.';
const makeTempDir = useTempDirs();
useWorlds();

const FAKE_UPSTREAM = /* js */ `
const fs = require('node:fs');
const readline = require('node:readline');

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const fail = (id, code, message, data) =>
  send({ jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } });
const notify = (sessionId, update) =>
  send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } });

const scriptPath = process.env.SCRIPT_PATH;
const readActions = () => JSON.parse(fs.readFileSync(scriptPath, 'utf8'));
const writeActions = (actions) => fs.writeFileSync(scriptPath, JSON.stringify(actions));

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') {
    reply(msg.id, { protocolVersion: 1, agentCapabilities: {} });
    return;
  }
  if (msg.method === 'session/new') {
    reply(msg.id, { sessionId: 's1' });
    return;
  }
  if (msg.method !== 'session/prompt') return;
  const actions = readActions();
  const action = actions.shift() ?? { kind: 'ok', text: 'done' };
  writeActions(actions);
  if (action.kind === 'error') {
    fail(msg.id, action.code ?? -32603, action.message, action.data);
    return;
  }
  if (action.kind === 'disconnect') {
    process.exit(1);
  }
  if (action.kind === 'tool_quote') {
    notify('s1', {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-1',
      title: 'Read',
      kind: 'read',
      status: 'in_progress',
      rawInput: { path: 'errors.log' },
    });
    notify('s1', {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-1',
      status: 'completed',
      rawOutput: action.output,
    });
  }
  if (action.text) {
    notify('s1', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: action.text } });
  }
  reply(msg.id, { stopReason: 'end_turn' });
});
`;

type ScriptAction =
  | { kind: 'ok'; text?: string }
  | { kind: 'error'; code?: number; message: string; data?: unknown }
  | { kind: 'disconnect' }
  | { kind: 'tool_quote'; output: string; text: string };

const factories: Array<ReturnType<typeof createAcpAgentFactory>> = [];
afterEach(() => {
  while (factories.length) factories.pop()?.dispose('conv');
});

function fakeAcpSession(actions: ScriptAction[]) {
  const dir = makeTempDir('acp-credit-limit-');
  const script = path.join(dir, 'fake-upstream.cjs');
  const plan = path.join(dir, 'actions.json');
  fs.writeFileSync(script, FAKE_UPSTREAM);
  fs.writeFileSync(plan, JSON.stringify(actions));
  const cfg: Config = parseConfig({
    agents: [
      {
        id: 'worker',
        harness: 'custom',
        command: process.execPath,
        args: [script],
        cwd: dir,
        env: { SCRIPT_PATH: plan },
      },
    ],
    platforms: { web: { type: 'webui', token: 'test-token' } },
    routing: { default: 'worker' },
    session: { turnTimeoutMs: 5_000 },
  });
  const factory = createAcpAgentFactory(cfg, path.join(dir, 'unused.sock'), undefined, { provisions: [] });
  factories.push(factory);
  return {
    session: factory.getOrCreate('conv', 'worker'),
    dispose: () => factory.dispose('conv'),
  };
}

function collector() {
  const text: string[] = [];
  const handlers: AgentStreamHandlers = {
    onText: (d) => void text.push(d),
    onToolStart: () => {},
    onToolFinish: () => {},
    onSegmentBreak: () => {},
  };
  return { text, handlers };
}

async function inPlaceSummaryThenTable(actions: ScriptAction[]) {
  const w = new World();
  const workDir = path.join(w.root, 'docs');
  fs.mkdirSync(workDir);
  const { session, dispose } = fakeAcpSession(actions);
  const delivered: number[] = [];

  await w.create({ dir: `${workDir}/`, direction: '', inPlace: true });
  w.acts.worker = async (t) => {
    const out = collector();
    await session.runTurn({ prompt: t.text, sessionToken: 'tok' }, out.handlers);
    const filename = t.n === 1 ? 'summary.md' : 'table.md';
    fs.writeFileSync(path.join(workDir, filename), `${out.text.join('') || filename}\n`);
    delivered.push(t.n!);
    await w.handIn('worker', ['done'], `job ${t.n} done`);
  };

  await w.op({ op: 'add', text: 'Summary\nTable', each: true });
  await w.op({ op: 'start' });
  return { w, workDir, delivered, dispose };
}

const over = (w: World) => w.service.deps.store.records(w.id).map((r) => `${r.key} ${r.outcome}`);
const waiting = (w: World, turns: number) =>
  w.to('worker').length === turns && w.running.size === 0 && (w.it.lines[0]?.notBefore ?? 0) > w.now;

describe('exhausted workspace credits in in-place iteration (R1)', () => {
  it('waits 15 minutes without spending ordinary retries, survives repeated limits, and delivers Summary once before Table', async () => {
    const { w, workDir, delivered, dispose } = await inPlaceSummaryThenTable([
      { kind: 'error', code: -32603, message: CREDIT_ERROR },
      { kind: 'error', code: -32603, message: CREDIT_ERROR },
      { kind: 'error', code: -32603, message: CREDIT_ERROR },
      { kind: 'error', code: -32603, message: CREDIT_ERROR },
      { kind: 'ok', text: 'summary ready' },
      { kind: 'ok', text: 'table ready' },
    ]);
    try {
      await w.until(() => waiting(w, 1), 'first credit failure');
      expect(w.flat.fails).toBe(0);
      expect(w.it.entries[0]?.shelf).not.toBe('blocked');

      // 1 minute and 5 minutes after the first failure: no retry dispatched.
      await w.pass(1 * 60_000);
      expect(w.to('worker')).toHaveLength(1);
      await w.pass(4 * 60_000);
      expect(w.to('worker')).toHaveLength(1);

      // 15 minutes after the first failure: retry Summary exactly once, ordinary retries untouched.
      await w.pass(10 * 60_000);
      await w.until(() => waiting(w, 2), 'first 15m retry');
      expect(w.to('worker').map((s) => s.n)).toEqual([1, 1]);
      expect(w.flat.fails).toBe(0);

      // Three more consecutive credit failures (4 total, past ordinary 3-retry budget) still do not stall.
      await w.until(() => over(w).length === 2, 'Summary and Table both land after recovery');
      expect(w.to('worker').map((s) => s.n)).toEqual([1, 1, 1, 1, 1, 2]);
      expect(delivered).toEqual([1, 2]);
      expect(over(w)).toEqual(['1 landed', '2 landed']);
      expect(fs.readFileSync(path.join(workDir, 'summary.md'), 'utf8')).toContain('summary ready');
      expect(fs.readFileSync(path.join(workDir, 'table.md'), 'utf8')).toContain('table ready');
    } finally {
      dispose();
    }
  }, LONG);

  it('classifies structured ACP -32003 quota exceeded errors as limit too', async () => {
    const { w, delivered, dispose } = await inPlaceSummaryThenTable([
      { kind: 'error', code: -32003, message: 'Usage limit exceeded', data: { pools: [] } },
      { kind: 'ok', text: 'summary ready' },
      { kind: 'ok', text: 'table ready' },
    ]);
    try {
      await w.until(() => waiting(w, 1), 'first quota error');
      expect(w.flat.fails).toBe(0);
      await w.pass(5 * 60_000);
      expect(w.to('worker')).toHaveLength(1);
      await w.until(() => over(w).length === 2, 'both jobs land');
      expect(delivered).toEqual([1, 2]);
      expect(w.to('worker').map((s) => s.n)).toEqual([1, 1, 2]);
    } finally {
      dispose();
    }
  }, LONG);

  it('keeps ordinary 1m / 5m / 15m backoff and stops on the 4th failure for ordinary disconnects', async () => {
    const { w, delivered, dispose } = await inPlaceSummaryThenTable([
      { kind: 'disconnect' },
      { kind: 'disconnect' },
      { kind: 'disconnect' },
      { kind: 'disconnect' },
    ]);
    try {
      await w.until(() => waiting(w, 1), 'first disconnect');
      expect(w.flat.fails).toBe(1);

      await w.pass(1 * 60_000);
      await w.until(() => waiting(w, 2), '1m retry');
      expect(w.flat.fails).toBe(2);

      await w.pass(5 * 60_000);
      await w.until(() => waiting(w, 3), '5m retry');
      expect(w.flat.fails).toBe(3);

      await w.pass(15 * 60_000);
      await w.until(() => w.it.entries.some((e) => e.n === 1 && e.shelf === 'blocked'), 'blocked on 4th failure');
      expect(w.to('worker').map((s) => s.n)).toEqual([1, 1, 1, 1]);
      expect(delivered).toEqual([]);
    } finally {
      dispose();
    }
  }, LONG);
});

describe('prompt error false-positive guards and regular chat handling', () => {
  it('never treats normal replies, quoted prompts, or tool output mentioning credits as limit errors', async () => {
    const { session, dispose } = fakeAcpSession([
      { kind: 'ok', text: `Upstream returned: ${CREDIT_ERROR}` },
      { kind: 'ok', text: 'quoted prompt handled' },
      { kind: 'tool_quote', output: CREDIT_ERROR, text: 'inspected log' },
    ]);
    try {
      const r1 = collector();
      await session.runTurn({ prompt: 'summarize', sessionToken: 'tok' }, r1.handlers);
      expect(r1.text.join('')).toContain(CREDIT_ERROR);

      const r2 = collector();
      await session.runTurn({ prompt: `Explain "${CREDIT_ERROR}"`, sessionToken: 'tok' }, r2.handlers);
      expect(r2.text.join('')).toBe('quoted prompt handled');

      const r3 = collector();
      await session.runTurn({ prompt: 'read errors.log', sessionToken: 'tok' }, r3.handlers);
      expect(r3.text.join('')).toBe('inspected log');
    } finally {
      dispose();
    }
  }, LONG);

  it('does not classify bare HTTP 429 or explicit auth/request errors as limit', async () => {
    const { session, dispose } = fakeAcpSession([
      { kind: 'error', code: -32603, message: 'HTTP 429 Too Many Requests' },
      { kind: 'error', code: -32000, message: CREDIT_ERROR },
      { kind: 'error', code: -32602, message: CREDIT_ERROR },
      { kind: 'error', code: -32603, message: CREDIT_ERROR, data: { category: 'access' } },
      { kind: 'error', code: -32603, message: CREDIT_ERROR, data: { errorKind: 'authentication_failed' } },
    ]);
    try {
      for (let i = 0; i < 5; i++) {
        const err = await session.runTurn({ prompt: `p${i}`, sessionToken: 'tok' }, collector().handlers).catch((e) => e);
        expect(turnFailureReason(err)).toBe('other');
      }
    } finally {
      dispose();
    }
  }, LONG);

  it('leaves regular chat failure handling without turnFailed.continue unchanged', async () => {
    const { session, dispose } = fakeAcpSession([
      { kind: 'error', code: -32603, message: CREDIT_ERROR },
      { kind: 'error', code: -32603, message: 'HTTP 429 Too Many Requests' },
    ]);
    const cfg = parseConfig({
      agents: [{ id: 'worker', harness: 'claude', cwd: '/tmp' }],
      platforms: { web: { type: 'webui', token: 'test-token' } },
      routing: { default: 'worker' },
    });
    const sent: string[] = [];
    const outcomes = new TurnOutcomes({
      config: cfg,
      platforms: new Map(),
      agentIdOf: () => 'worker',
      laneOf: () => undefined,
      runContinue: () => {
        sent.push('continue');
        return true;
      },
      clock: { now: () => 1000, schedule: () => () => {} },
    });
    const conv = 'web#main#chat1' as ConversationId;
    try {
      const creditErr = await session.runTurn({ prompt: 'hi', sessionToken: 'tok' }, collector().handlers).catch((e) => e);
      outcomes.turnEnded(conv, { kind: 'failed', error: creditErr });
      expect(outcomes.activityOf(conv)).toMatchObject({
        outcome: { kind: 'failed', reason: 'limit', line: CREDIT_ERROR },
      });
      expect(outcomes.activityOf(conv)?.retry).toBeUndefined();

      const bare429 = await session.runTurn({ prompt: 'hi', sessionToken: 'tok' }, collector().handlers).catch((e) => e);
      outcomes.turnEnded(conv, { kind: 'failed', error: bare429 });
      expect(outcomes.activityOf(conv)).toMatchObject({
        outcome: { kind: 'failed', reason: 'other', line: 'HTTP 429 Too Many Requests' },
      });
      expect(outcomes.activityOf(conv)?.retry).toBeUndefined();
      expect(sent).toEqual([]);
    } finally {
      outcomes.dispose();
      dispose();
    }
  }, LONG);
});
