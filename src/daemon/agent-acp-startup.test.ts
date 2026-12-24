import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createAcpAgentFactory, startupFailureMessage } from './agent-acp.js';
import { parseConfig } from '../config/schema.js';
import { promptUndelivered, TurnFailure, type AgentSession, type AgentStreamHandlers } from './agent.js';
import { useTempDirs } from '../test-utils/temp-dir.test-helpers.js';

const makeTempDir = useTempDirs();

/**
 * What a startup that failed says (agent-acp.ts startupFailureMessage): "the process never came up"
 * and "it came up, and opening a session failed" are different failures with different fixes.
 * Reported 2026-11-11: four agy starts answered `initialize` in 11ms, hung on `session/new` behind a
 * relay answering 502, and were each reported as a launch command missing from PATH.
 */

describe('startupFailureMessage', () => {
  const base = { agent: 'ag', launch: 'agy acp', stderr: '', hint: '' };

  it('a process that never answered initialize did not start — look at the command and the machine', () => {
    const text = startupFailureMessage({ ...base, progress: { answered: false, step: 'initialize' }, timeoutMs: 30_000 });
    expect(text).toBe(
      'agent "ag" did not start: its process gave no answer to initialize within 30s. Check that `agy acp` runs there and speaks ACP, and how loaded that machine is.'
    );
  });

  it('a process that answered and then hung on session/new is up — what is behind it is not', () => {
    const text = startupFailureMessage({
      ...base,
      host: 'laptop',
      progress: { answered: true, step: 'session/new' },
      timeoutMs: 30_000,
      stderr: 'starting\n\x1b[31merror\x1b[0m: relay 127.0.0.1:45119 answered 502 Bad Gateway\n',
    });
    expect(text).toBe(
      'agent "ag" started on host "laptop", but session/new got no answer within 30s. The process is up; what it needs to open a session ' +
        '(its model backend, a relay, the network) is not responding. Its last output on stderr: starting | error: relay 127.0.0.1:45119 answered 502 Bad Gateway'
    );
    expect(text).not.toContain('PATH');
  });

  it('quotes the error the agent answered with, its data included', () => {
    const err = Object.assign(new Error('Internal error'), { code: -32603, data: { details: 'lookup api.example.com: i/o timeout' } });
    const text = startupFailureMessage({ ...base, progress: { answered: true, step: 'session/new' }, error: err });
    expect(text).toBe('agent "ag" started, but session/new failed: Internal error: lookup api.example.com: i/o timeout.');
  });

  it('keeps only the tail of a long stderr', () => {
    const text = startupFailureMessage({ ...base, progress: { answered: true, step: 'session/new' }, timeoutMs: 30_000, stderr: 'x'.repeat(5_000) });
    const quoted = text.split('Its last output on stderr: ')[1]!;
    expect(quoted.length).toBeLessThanOrEqual(600);
    expect(quoted.startsWith('…')).toBe(true);
  });
});

/** A fake ACP agent: answers initialize, then refuses session/new with an error and a line on stderr. */
const REFUSING_AGENT = /* js */ `
const readline = require('node:readline');
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/new') {
    process.stderr.write('backend: 502 Bad Gateway from relay\\n');
    setTimeout(() => send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'Internal error', data: 'upstream answered 502' } }), 20);
    return;
  }
});
`;

/** A process that exits without a word. */
const SILENT_EXIT = `process.stderr.write('fatal: unknown subcommand acp\\n'); setTimeout(() => process.exit(2), 50);`;

const handlers: AgentStreamHandlers = { onText: () => {}, onToolStart: () => {}, onToolFinish: () => {}, onSegmentBreak: () => {} };

let live: AgentSession[] = [];
afterEach(() => {
  for (const s of live) s.dispose();
  live = [];
});

function sessionFor(source: string): AgentSession {
  const dir = makeTempDir('tc-acp-startup-');
  const script = join(dir, 'agent.cjs');
  writeFileSync(script, source);
  const cfg = parseConfig({
    platforms: { discord: { type: 'discord', token: 't' } },
    agents: [{ id: 'fake', harness: 'custom', command: process.execPath, args: [script], cwd: dir }],
    routing: { default: 'fake', pipeline: [] },
  });
  const store = { agentSession: () => undefined, setAgentSession: () => {}, conversationCwd: () => undefined } as unknown as Parameters<
    typeof createAcpAgentFactory
  >[2];
  const s = createAcpAgentFactory(cfg, join(dir, 'ipc.sock'), store, { provisions: [] }).getOrCreate('c1', 'fake');
  live.push(s);
  return s;
}

async function failureOf(s: AgentSession): Promise<TurnFailure> {
  try {
    await s.runTurn({ prompt: 'hello', sessionToken: 't' }, handlers);
  } catch (e) {
    return e as TurnFailure;
  }
  throw new Error('the turn did not fail');
}

describe('a startup that fails, end to end', () => {
  it('a refused session/new names the step and quotes the agent, and the prompt is marked undelivered', async () => {
    const err = await failureOf(sessionFor(REFUSING_AGENT));
    expect(err).toBeInstanceOf(TurnFailure);
    expect(err.reason).toBe('startup');
    expect(promptUndelivered(err)).toBe(true);
    expect(err.message).toContain('agent "fake" started, but session/new failed: Internal error: upstream answered 502.');
    expect(err.message).toContain('Its last output on stderr: backend: 502 Bad Gateway from relay');
  });

  it('a process that goes away before initialize did not start', async () => {
    const err = await failureOf(sessionFor(SILENT_EXIT));
    expect(err.reason).toBe('startup');
    expect(promptUndelivered(err)).toBe(true);
    expect(err.message).toMatch(/^agent "fake" did not start: its process went away before answering initialize/);
    expect(err.message).toContain('fatal: unknown subcommand acp');
  });
});

/** Answers initialize, then never answers session/new: a start that does not finish. */
const HANGING_START = /* js */ `
const readline = require('node:readline');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + '\\n');
  }
});
`;

/** Opens a session and answers a prompt. */
const ANSWERING = /* js */ `
const readline = require('node:readline');
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (msg.method === 'session/new') send({ id: msg.id, result: { sessionId: 's1' } });
  if (msg.method !== 'session/prompt') return;
  send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } } } });
  send({ id: msg.id, result: { stopReason: 'end_turn' } });
});
`;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('a start that does not finish', () => {
  it('/stop ends the turn at once instead of waiting on it (a host that is gone, 2026-12-14)', async () => {
    const s = sessionFor(HANGING_START);
    const ran = s.runTurn({ prompt: 'hello', sessionToken: 't' }, handlers);
    await sleep(300);
    expect(s.turnNotStarted?.()).toBe(true);
    s.abort();
    await expect(Promise.race([ran.then(() => 'ended'), sleep(2000).then(() => 'still running')])).resolves.toBe('ended');
  });

  it('a restart lets go of the turn: the chat is told it carries on, and it never ends in this process', async () => {
    const s = sessionFor(HANGING_START);
    let told = 0;
    let ended = false;
    void s
      .runTurn({ prompt: 'hello', sessionToken: 't' }, { ...handlers, onHandedOver: () => Promise.resolve(void told++) })
      .finally(() => (ended = true));
    await sleep(300);
    await s.letGoOfTurnStart?.();
    expect(told).toBe(1);
    expect(s.turnNotStarted?.()).toBe(false);
    s.dispose();
    await sleep(300);
    expect(ended).toBe(false);
  });

  it('says that the prompt is with the agent only once it is', async () => {
    const seen: string[] = [];
    const told = { ...handlers, onPrompted: () => void seen.push('prompted') };
    const never = sessionFor(HANGING_START);
    const cut = never.runTurn({ prompt: 'hello', sessionToken: 't' }, told);
    await sleep(300);
    never.abort();
    await cut;
    expect(seen).toEqual([]);
    await sessionFor(ANSWERING).runTurn({ prompt: 'hello', sessionToken: 't' }, { ...told, onText: () => void seen.push('text') });
    expect(seen).toEqual(['prompted', 'text']);
  });
});
