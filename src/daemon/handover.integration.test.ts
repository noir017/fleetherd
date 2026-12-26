import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { parseConfig, type Config } from '../config/schema.js';
import { remoteBinary } from '../remote/binaries.js';
import { hasGo, localHosts, type LocalHosts } from '../remote/local-host.test-helpers.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import { createAcpAgentFactory } from './agent-acp.js';
import { applyConfig } from './config-reload.js';
import { ConversationStore } from './conversation-store.js';
import { ConversationRegistry } from './conversation.js';
import type { AgentFactory, AgentSession, AgentStreamHandlers, HandedOverAgent } from './agent.js';
import type { PermissionAnswer, TurnUsage } from '../types.js';
import { remoteHosts, type HandedOverHost } from './remote-hosts.js';
import { buildTask } from '../core/schedule.js';
import { ScheduleService } from './schedule-service.js';
import { takeHandover, writeHandover, type CarriedRun } from './handover.js';
import { ScheduleStore } from './schedule-store.js';

/**
 * A gateway restart that leaves an agent on a host running (handover.ts), from the runtime's side:
 * one gateway process runs a turn with a real ACP child on a "host" (a local shell running the real
 * fleetherd-remote, local-host.test-helpers.ts), hands it over, and the next process — a fresh
 * factory and host table, as after a restart — carries on with the same process: no second
 * `initialize`, no `session/load`, and what the agent said in between is not lost.
 */

const FAKE_AGENT = /* js */ `
const readline = require('node:readline');
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const notify = (sessionId, update) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } });
const text = (sessionId, t) => notify(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: t } });
const seen = { initialize: 0, 'session/new': 0, 'session/load': 0, 'session/prompt': 0 };
// A permission it asked for and the prompt waiting on it, and every answer it got.
let asking;
let counting;
const answers = [];
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method in seen) seen[msg.method]++;
  if (msg.id === 'ask-1' && msg.method === undefined) {
    answers.push(msg.result ? msg.result.outcome.optionId || msg.result.outcome.outcome : 'error');
    if (asking) {
      text(asking.sid, 'answers=' + JSON.stringify(answers));
      send({ jsonrpc: '2.0', id: asking.id, result: { stopReason: 'end_turn' } });
      asking = undefined;
    }
    return;
  }
  if (msg.method === 'initialize') {
    const queues = process.env.QUEUES ? { _meta: { claudeCode: { promptQueueing: true } } } : {};
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, ...queues }, authMethods: [],
      ...(process.env.QUEUES ? { _meta: { steering: { supported: true } } } : {}),
      ...(process.env.CLAUDE_ADAPTER ? { agentInfo: { name: '@agentclientprotocol/claude-agent-acp', version: process.env.CLAUDE_ADAPTER } } : {}) } });
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'S1' } });
  } else if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId;
    const words = msg.params.prompt.map((b) => b.text || '').join(' ');
    if (words.startsWith('ASK')) {
      asking = { sid, id: msg.id };
      const back = /^ASK BACK:(\\d+)$/.exec(words);
      if (back) setTimeout(() => send({ jsonrpc: '2.0', method: '$/cancel_request', params: { requestId: 'ask-1' } }), Number(back[1]));
      send({ jsonrpc: '2.0', id: 'ask-1', method: 'session/request_permission', params: {
        sessionId: sid,
        toolCall: { toolCallId: 't1', title: 'rm -rf build', kind: 'execute', status: 'pending' },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'reject', name: 'Reject', kind: 'reject_once' }],
      } });
      return;
    }
    // A turn of two prompts that say what they used: the first is answered as the second comes (COUNT), or with it.
    const used = (id, n) => send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', _meta: { quota: { model_usage: [{ model: 'm', token_count: { totalTokens: n, inputTokens: n } }] } } } });
    if (/^COUNT/.test(words)) {
      counting = { id: msg.id, late: /^COUNT LATE/.test(words), ms: Number(words.split(':')[1]) };
      notify(sid, { sessionUpdate: 'usage_update', used: 1, size: 1000, cost: { amount: 0.5, currency: 'USD' } });
      return text(sid, 'part1 ');
    }
    if (counting) {
      const { id, late, ms } = counting;
      counting = undefined;
      if (!late) used(id, 10);
      setTimeout(() => {
        if (late) used(id, 10);
        text(sid, 'part2');
        used(msg.id, 20);
      }, ms);
      return;
    }
    const slow = /^SLOW:(\\d+)$/.exec(words);
    if (slow) {
      // A turn still running when the gateway restarts: the rest of it, and its answer, come later.
      text(sid, 'part1 ');
      setTimeout(() => {
        text(sid, 'part2');
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      }, Number(slow[1]));
      return;
    }
    const subs = /^SUBAGENTS:(\\d+)$/.exec(words);
    if (subs) {
      // One subagent set going again and one at work, both still running when the gateway restarts.
      const of = (id, name) => ({ sessionUpdate: 'subagent_spawned', subagentSessionId: id, name });
      const over = (id) => ({ sessionUpdate: 'subagent_state_update', subagentSessionId: id, state: 'completed' });
      const tool = (id) => ({ sessionUpdate: 'tool_call', toolCallId: id, title: id, status: 'pending', kind: 'execute', rawInput: { command: id }, _meta: { claudeCode: { toolName: 'Bash', parentToolUseId: 'call-B' } } });
      notify(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'send-1', rawInput: { summary: 'again' },
        _meta: { claudeCode: { toolName: 'SendMessage', toolResponse: { success: true, resumedAgentId: 'A' } } } });
      notify(sid, of('B', 'worker'));
      notify('B', tool('b-1'));
      text(sid, 'part1 ');
      setTimeout(() => {
        notify('B', tool('b-2'));
        notify(sid, over('B'));
        notify(sid, of('A', 'resumed one'));
        notify(sid, over('A'));
        text(sid, 'part2');
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      }, Number(subs[1]));
      return;
    }
    // A turn the agent then runs by itself, as claude-agent-acp 0.119.2 says it.
    if (/^OWN TURN/.test(words)) notify(sid, { sessionUpdate: 'async_task_spawned', asyncTaskId: 'autonomous-turn-1', name: 'Claude is working', taskType: 'turn', canStop: true });
    text(sid, 'pid=' + process.pid + ' ' + JSON.stringify(seen) + (words === 'LATER' ? ' later' : ''));
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    // Something it finishes after its turn — while no gateway is there to hear it.
    if (words === 'LATER') setTimeout(() => text(sid, 'background done'), 1500);
    if (words === 'OWN TURN, THEN DONE') setTimeout(() => notify(sid, { sessionUpdate: 'async_task_state_update', asyncTaskId: 'autonomous-turn-1', state: 'completed' }), 2000);
  }
});
`;

let local: LocalHosts;
let home = '';
let script = '';

beforeAll(() => {
  if (!hasGo) return;
  local = localHosts();
  home = local.newHome();
  script = join(home, 'fake-agent.cjs');
  writeFileSync(script, FAKE_AGENT);
  remoteHosts.reachWith({ transport: () => local.transport(home), binary: (arch) => remoteBinary(arch, local.binDir) });
}, 120_000);

afterAll(() => {
  remoteHosts.closeAll();
  local?.cleanUp();
});

const sessions: AgentSession[] = [];
afterEach(() => {
  for (const s of sessions.splice(0)) s.dispose();
  remoteHosts.closeAll();
  local?.killTransports();
});

function config(env: Record<string, string> = {}, more: { permissions?: 'ask' | 'full'; quotaAccountHeader?: { header: string; env: string } } = {}): Config {
  return parseConfig({
    platforms: { discord: { type: 'discord', token: 't' } },
    agents: [
      { id: 'rfake', harness: 'custom', command: process.execPath, args: [script], host: 'h', cwd: home, env, ...more },
    ],
    hosts: { h: { ssh: 'me@127.0.0.1' } },
    routing: { default: 'rfake', pipeline: [] },
  });
}

const store = {
  agentSession: () => undefined,
  setAgentSession: () => {},
  conversationCwd: () => undefined,
} as unknown as Parameters<typeof createAcpAgentFactory>[2];

/** One gateway process's runtime: the host table configured, a factory over it. */
function gateway(cfg: Config, handover?: Record<string, HandedOverHost>): AgentFactory {
  if (handover) remoteHosts.expectHandover(JSON.parse(JSON.stringify(handover)) as Record<string, HandedOverHost>);
  remoteHosts.configure(cfg, join(home, 'ipc.sock'));
  return createAcpAgentFactory(cfg, join(home, 'ipc.sock'), store, { provisions: [] });
}

function collector(): { handlers: AgentStreamHandlers; text: () => string } {
  const chunks: string[] = [];
  return {
    text: () => chunks.join(''),
    handlers: {
      onText: (d) => void chunks.push(d),
      onToolStart: () => {},
      onToolFinish: () => {},
      onSegmentBreak: () => {},
      onHandedOver: () => {
        chunks.push('[handed over]');
        return Promise.resolve();
      },
    },
  };
}

async function turn(session: AgentSession, prompt: string): Promise<string> {
  const c = collector();
  await session.runTurn({ sessionToken: 'tok', prompt }, c.handlers);
  return c.text();
}

/** An agent as the next process reads it: apart from the turn's mark (ConversationRegistry.handOver), and through the file. */
function throughTheFile({ flushed: _flushed, inTurn, ...agent }: HandedOverAgent): HandedOverAgent {
  const dir = join(home, 'handover');
  const conversation = { conversationId: 'conv#1', agentId: 'rfake', token: 'tok', agent, ...(inTurn ? { inTurn } : {}) };
  writeHandover(dir, { v: 1, at: Date.now(), ns: 'ns', hosts: {}, conversations: [conversation] });
  return takeHandover(dir, 'ns')!.conversations[0]!.agent;
}

/** Run two turns in a first process and hand the agent over; returns what the next process gets. */
async function firstProcess(cfg: Config): Promise<{ pid: string; agent: HandedOverAgent; hosts: Record<string, HandedOverHost> }> {
  const first = gateway(cfg);
  const s1 = first.getOrCreate('conv#1', 'rfake');
  sessions.push(s1);
  const said = await turn(s1, 'hello');
  expect(said).toMatch(/"initialize":1,"session\/new":1,"session\/load":0,"session\/prompt":1/);
  expect(await turn(s1, 'LATER')).toMatch(/later$/);
  const agent = first.handOver!('conv#1')!;
  expect(agent).toMatchObject({ hostId: 'h' });
  expect(first.peek('conv#1')).toBeUndefined();
  const hosts = await remoteHosts.handOverAll((id) => ({ child: (c) => id === 'h' && c === agent.childId, cli: () => false }), 60_000);
  return { pid: /pid=(\d+)/.exec(said)![1]!, agent: throughTheFile(agent), hosts };
}

describe.skipIf(!hasGo)('a gateway restart with an agent on a host', () => {
  it('carries on with the same process: no second initialize, no load, and nothing it said is lost', async () => {
    const cfg = config();
    const { pid, agent, hosts } = await firstProcess(cfg);

    const next = gateway(cfg, hosts);
    expect(next.takeBack!('conv#1', 'rfake', agent)).toBe(true);
    const s2 = next.peek('conv#1')!;
    sessions.push(s2);
    const background: string[] = [];
    s2.setFollowUpSink?.({ handlers: () => ({ ...collector().handlers, onText: (d) => void background.push(d) }), close: () => {} });
    for (let i = 0; i < 100 && !background.join('').includes('background done'); i++) await new Promise((r) => setTimeout(r, 50));
    expect(background.join('')).toBe('background done');

    const said = await turn(s2, 'hello again');
    expect(said).toContain(`pid=${pid} `);
    expect(said).toMatch(/"initialize":1,"session\/new":1,"session\/load":0,"session\/prompt":3/);
    remoteHosts.endUntaken();
    expect(await turn(s2, 'still')).toContain(`pid=${pid} `);
  }, 60_000);

  it('keeps the relay its agent runs behind through one restart after another', async () => {
    const cfg = config({ FAKE_API: 'http://127.0.0.1:9' }, { quotaAccountHeader: { header: 'x-account', env: 'FAKE_API' } });
    const { agent, hosts } = await firstProcess(cfg);
    const tag = agent.state['relayTag'];
    expect(tag).toMatch(/^[0-9a-f]{16}$/);

    const next = gateway(cfg, hosts);
    expect(next.takeBack!('conv#1', 'rfake', agent)).toBe(true);
    const s2 = next.peek('conv#1')!;
    sessions.push(s2);
    remoteHosts.endUntaken();
    // It is opened again beside everything else, and nothing outside the session says when.
    const relayed = s2 as unknown as { relayTag?: string };
    for (let i = 0; i < 100 && !relayed.relayTag; i++) await new Promise((r) => setTimeout(r, 50));
    expect(next.handOver!('conv#1')!.state['relayTag']).toBe(tag);
  }, 60_000);

  it('still knows that its agent settles a folded prompt itself, which only `initialize` says', async () => {
    for (const [version, settlesFolded] of [['0.119.2', true], ['0.81.2', undefined]] as const) {
      const cfg = config({ CLAUDE_ADAPTER: version });
      const { agent, hosts } = await firstProcess(cfg);
      expect(agent.state['settlesFolded']).toBe(settlesFolded);
      const next = gateway(cfg, hosts);
      expect(next.takeBack!('conv#1', 'rfake', agent)).toBe(true);
      expect(next.handOver!('conv#1')!.state['settlesFolded']).toBe(settlesFolded);
      remoteHosts.closeAll();
    }
  }, 60_000);

  it('lets an agent redefined in between finish its turn, and still knows it runs the old definition', async () => {
    const { pid, agent, hosts } = await midTurn(config(), 1500, 'SUBAGENTS');
    const ends: unknown[] = [];
    const { s2, text, next } = await takeOver(config({ CHANGED: '1' }), agent, hosts, { onSubagentEnd: (parent, ok) => ends.push([parent, ok]) });
    expect(text).toBe('part2');
    expect(ends).toEqual([['call-B', true], ['A', true]]);
    expect(s2.runsOldDefinition?.()).toBe(true);
    expect(await turn(s2, 'after')).toContain(`pid=${pid} `);
    // Another restart must not take the new definition for the one its process was started by.
    expect(next.handOver!('conv#1')!.def).toBe(agent.def);
  }, 60_000);

  it('knows its agent by the level it was moved to after a /reload, not the one it was started at', async () => {
    const cfg = config({}, { permissions: 'ask' });
    const first = gateway(cfg);
    const s1 = first.getOrCreate('conv#1', 'rfake');
    sessions.push(s1);
    await turn(s1, 'hello');
    applyConfig(cfg, config({}, { permissions: 'ask' }));
    cfg.agents[0]!.permissions = 'full';
    const agent = first.handOver!('conv#1')!;
    const hosts = await remoteHosts.handOverAll((id) => ({ child: (c) => id === 'h' && c === agent.childId, cli: () => false }), 60_000);

    // Taken back as `ask`, a session now in its no-prompt mode would go on asking nothing.
    expect(gateway(config({}, { permissions: 'ask' }), hosts).takeBack!('conv#1', 'rfake', throughTheFile(agent))).toBe(false);
    const next = gateway(config({}, { permissions: 'full' }));
    expect(next.takeBack!('conv#1', 'rfake', throughTheFile(agent))).toBe(true);
    sessions.push(next.peek('conv#1')!);
  }, 60_000);

  it('does not take back a turn whose process the new definition would cut off from its relay', async () => {
    const relayed = (upstream: string): Config => config({ FAKE_API: upstream }, { quotaAccountHeader: { header: 'x-account', env: 'FAKE_API' } });
    const { agent, hosts } = await midTurn(relayed('http://127.0.0.1:9'), 1500);
    const next = gateway(relayed('http://127.0.0.1:10'), hosts);
    expect(next.takeBack!('conv#1', 'rfake', agent)).toBe(false);
  }, 60_000);

  it('lets an agent redefined in between finish a turn with nothing else under way', async () => {
    const { agent, hosts } = await midTurn(config(), 1000);
    expect(agent.state['tasks']).toMatchObject({ live: [] });
    const { s2, text } = await takeOver(config({ CHANGED: '1' }), agent, hosts);
    expect([text, s2.runsOldDefinition?.()]).toEqual(['part2', true]);
  }, 60_000);

  it('lets an agent redefined in between finish a turn of its own, which is no task and no turn of a person', async () => {
    const first = gateway(config());
    const s1 = first.getOrCreate('conv#1', 'rfake');
    sessions.push(s1);
    await turn(s1, 'OWN TURN');
    expect(s1.workingAlone?.()).toBe(true);
    const agent = first.handOver!('conv#1')!;
    const hosts = await remoteHosts.handOverAll((id) => ({ child: (c) => id === 'h' && c === agent.childId, cli: () => false }), 60_000);
    const next = gateway(config({ CHANGED: '1' }), hosts);
    expect(next.takeBack!('conv#1', 'rfake', throughTheFile(agent))).toBe(true);
    const s2 = next.peek('conv#1')!;
    sessions.push(s2);
    expect([s2.runsOldDefinition?.(), s2.workingAlone?.(), s2.backgroundTasks?.()?.tasks]).toEqual([true, true, []]);
  }, 60_000);

  it('reads as running again under the next process while the agent is in a turn of its own, until it ends', async () => {
    const cfg = config();
    cfg.inbound = { ...cfg.inbound, mergeWindowMs: 1, maxMergeWindowMs: 1 };
    const lanes = new ConversationStore(join(home, 'conversations.json'));
    const registry = (factory: AgentFactory) => {
      const typing: string[] = [];
      const say = (on: string) => () => Promise.resolve(void (typing.at(-1) !== on && typing.push(on)));
      const platform = {
        capabilities: { thread: false, editMessage: true, maxMessageLength: 2000 },
        measureRendered: (s: string) => s.length,
        sendMessage: (address: unknown) => Promise.resolve({ address, messageId: 'm' }),
        editMessage: () => Promise.resolve(),
        addReaction: () => Promise.resolve(),
        startTyping: say('on'),
        stopTyping: say('off'),
      } as unknown as PlatformAdapter;
      const clock = {
        now: () => Date.now(),
        schedule: (fn: () => void, ms: number) => {
          const t = setTimeout(fn, ms);
          return () => clearTimeout(t);
        },
      };
      return { typing, reg: new ConversationRegistry(cfg, new Map([['discord', platform]]), factory, clock, undefined, lanes) };
    };
    const until = async (cond: () => boolean): Promise<void> => {
      for (let i = 0; i < 400 && !cond(); i++) await new Promise((r) => setTimeout(r, 20));
      expect(cond()).toBe(true);
    };
    const id = 'discord#c1#';

    const first = gateway(cfg);
    const p1 = registry(first);
    p1.reg.route({
      conversation: { platform: 'discord', channel: 'c1', kind: 'direct', user: 'u1' },
      messageId: 'm1',
      content: 'OWN TURN, THEN DONE',
      timestamp: 0,
    });
    await until(() => first.peek(id)?.workingAlone?.() === true);
    const { handed, flushed } = p1.reg.handOver();
    await flushed;
    expect(handed.map((h) => h.conversationId)).toEqual([id]);
    const hosts = await remoteHosts.handOverAll((h) => ({ child: (c) => h === 'h' && c === handed[0]!.agent.childId, cli: () => false }), 60_000);

    const next = gateway(cfg, hosts);
    const p2 = registry(next);
    expect(p2.reg.takeBack(JSON.parse(JSON.stringify(handed)) as typeof handed)).toBe(1);
    sessions.push(next.peek(id)!);
    expect(p2.typing).toEqual(['on']);
    await until(() => next.peek(id)?.workingAlone?.() === false);
    expect(p2.typing).toEqual(['on', 'off']);
    remoteHosts.endUntaken();
  }, 60_000);

  it('takes back an agent from a gateway that said nothing of folded prompts or of a turn of its own (3.105.0)', async () => {
    const cfg = config({ CLAUDE_ADAPTER: '0.119.2' });
    const { pid, agent, hosts } = await firstProcess(cfg);
    delete agent.state['settlesFolded'];
    expect(agent.state['tasks']).not.toHaveProperty('ownTurn');
    const next = gateway(cfg, hosts);
    expect(next.takeBack!('conv#1', 'rfake', agent)).toBe(true);
    const s2 = next.peek('conv#1')!;
    sessions.push(s2);
    remoteHosts.endUntaken();
    expect(s2.workingAlone?.()).toBe(false);
    expect(await turn(s2, 'hello again')).toContain(`pid=${pid} `);
  }, 60_000);

  it('does not take back an idle agent redefined in between; the next message starts it again', async () => {
    const { pid, agent, hosts } = await firstProcess(config());

    const cfg = config({ CHANGED: '1' });
    const next = gateway(cfg, hosts);
    expect(next.takeBack!('conv#1', 'rfake', agent)).toBe(false);
    remoteHosts.endUntaken();
    const s2 = next.getOrCreate('conv#1', 'rfake');
    sessions.push(s2);
    const said = await turn(s2, 'hello');
    expect(said).not.toContain(`pid=${pid} `);
    expect(said).toMatch(/"initialize":1,"session\/new":1,"session\/load":0,"session\/prompt":1/);
  }, 60_000);

  /** Start a slow turn in a first process and hand it over mid-way; returns what the next process gets. */
  async function midTurn(cfg: Config, delayMs: number, verb: 'SLOW' | 'SUBAGENTS' = 'SLOW', opts: { reclaimedFirst?: boolean } = {}) {
    const first = gateway(cfg);
    const s1 = first.getOrCreate('conv#1', 'rfake');
    sessions.push(s1);
    if (opts.reclaimedFirst) {
      await turn(s1, 'an hour ago');
      s1.dispose(); // what the idle sweeper and /kill do: the agent goes, the session stays
      expect(s1.survivesRestart?.()).toBe(false);
    }
    const said = await turn(s1, 'hello');
    const c1 = collector();
    let ended = false;
    void s1.runTurn({ sessionToken: 'tok', prompt: `${verb}:${delayMs}` }, c1.handlers).finally(() => (ended = true));
    for (let i = 0; i < 100 && !c1.text().includes('part1'); i++) await new Promise((r) => setTimeout(r, 20));
    expect(s1.turnSurvivesRestart?.()).toBe(true);
    const agent = first.handOver!('conv#1')!;
    expect(agent).toMatchObject({ hostId: 'h', inTurn: true });
    const hosts = await remoteHosts.handOverAll((id) => ({ child: (c) => id === 'h' && c === agent.childId, cli: () => false }), 60_000);
    return { pid: /pid=(\d+)/.exec(said)![1]!, c1, ended: () => ended, agent: throughTheFile(agent), hosts };
  }

  async function takeOver(cfg: Config, agent: HandedOverAgent, hosts: Record<string, HandedOverHost>, more: Partial<AgentStreamHandlers> = {}) {
    const next = gateway(cfg, hosts);
    expect(next.takeBack!('conv#1', 'rfake', agent)).toBe(true);
    const s2 = next.peek('conv#1')!;
    sessions.push(s2);
    expect(s2.takesOverTurn?.()).toBe(true);
    remoteHosts.endUntaken();
    const c2 = collector();
    await s2.runTurn({ sessionToken: 'tok', prompt: '', reconnect: true }, { ...c2.handlers, ...more });
    return { s2, text: c2.text(), next };
  }

  it('hands a turn in progress over: the next process shows the rest and ends it on its answer', async () => {
    const cfg = config();
    const { pid, c1, ended, agent, hosts } = await midTurn(cfg, 1500);
    expect(c1.text()).toBe('part1 [handed over]');

    const { s2, text } = await takeOver(cfg, agent, hosts);
    expect(text).toBe('part2');
    // The first process's turn is the next one's now: it never ends there.
    expect(ended()).toBe(false);
    // The stand-in prompt was never sent: the agent saw hello, SLOW and this one.
    const said = await turn(s2, 'after');
    expect(said).toContain(`pid=${pid} `);
    expect(said).toMatch(/"initialize":1,"session\/new":1,"session\/load":0,"session\/prompt":3/);
  }, 60_000);

  it.each([
    ['COUNT', 1500],
    ['COUNT LATE', 1500],
    ['COUNT LATE', 200],
  ])('counts what every prompt of a turn handed over used, whichever process heard it: %s:%i', async (verb, ms) => {
    const cfg = config({ QUEUES: '1' });
    const turns: TurnUsage[] = [];
    const first = gateway(cfg);
    const s1 = first.getOrCreate('conv#1', 'rfake');
    sessions.push(s1);
    const c1 = collector();
    void s1.runTurn({ sessionToken: 'tok', prompt: `${verb}:${ms}` }, { ...c1.handlers, onTurnUsage: (u) => void turns.push(u) });
    for (let i = 0; i < 100 && !c1.text().includes('part1'); i++) await new Promise((r) => setTimeout(r, 20));
    expect(await s1.steer!({ prompt: 'and this' })).toBe('joined');
    await new Promise((r) => setTimeout(r, 100));
    const agent = first.handOver!('conv#1')!;
    const hosts = await remoteHosts.handOverAll((id) => ({ child: (c) => id === 'h' && c === agent.childId, cli: () => false }), 60_000);
    if (ms < 1000) await new Promise((r) => setTimeout(r, 500));
    const { s2 } = await takeOver(cfg, throughTheFile(agent), hosts, { onTurnUsage: (u) => void turns.push(u) });
    const tokens = { total: 30, input: 30, cacheRead: 0, cacheWrite: 0, output: 0 };
    expect(turns).toEqual([{ session: 'S1', opened: true, tokens, sessionCost: { amount: 0.5, currency: 'USD' }, subagents: 0 }]);
    // The next one begins from nothing.
    await s2.runTurn({ sessionToken: 'tok', prompt: 'after' }, { ...collector().handlers, onTurnUsage: (u) => void turns.push(u) });
    expect(turns.slice(1)).toEqual([{ session: 'S1', subagents: 0 }]);
  }, 60_000);

  it('counts a turn taken over from a gateway that counted nothing, without its sub-agents of before', async () => {
    const cfg = config();
    const { agent, hosts } = await midTurn(cfg, 700, 'SUBAGENTS');
    delete (agent.state as { usage?: unknown }).usage;
    const turns: TurnUsage[] = [];
    await takeOver(cfg, agent, hosts, { onTurnUsage: (u) => void turns.push(u) });
    expect(turns).toEqual([{ session: 'S1', subagents: 0 }]);
  }, 60_000);

  it('hands over the turn of a topic whose agent was reclaimed while it sat idle', async () => {
    const cfg = config();
    const { pid, c1, agent, hosts } = await midTurn(cfg, 1500, 'SLOW', { reclaimedFirst: true });
    expect(c1.text()).toBe('part1 [handed over]');
    const { s2, text } = await takeOver(cfg, agent, hosts);
    expect(text).toBe('part2');
    expect(await turn(s2, 'after')).toContain(`pid=${pid} `);
  }, 60_000);

  it('ends a turn handed over whose answer came while no gateway was there', async () => {
    const cfg = config();
    const { agent, hosts } = await midTurn(cfg, 200);
    await new Promise((r) => setTimeout(r, 800));
    const { s2, text } = await takeOver(cfg, agent, hosts);
    expect(text).toBe('part2');
    expect(await turn(s2, 'after')).toMatch(/"session\/prompt":3/);
  }, 60_000);

  it('still knows the harness\'s subagents: their tools and their ends reach the next process', async () => {
    const cfg = config();
    const before = Date.now();
    const { agent, hosts } = await midTurn(cfg, 1500, 'SUBAGENTS');
    const told: unknown[] = [];
    const { s2 } = await takeOver(cfg, agent, hosts, {
      onToolStart: (e) => told.push(['tool', e.parent, e.agent, e.inputPreview]),
      onSubagentEnd: (parent, ok, name) => told.push(['end', parent, ok, name]),
    });
    expect(told).toEqual([
      ['tool', 'call-B', 'worker', 'b-2'],
      ['end', 'call-B', true, 'worker'],
      ['end', 'A', true, 'resumed one'],
    ]);
    const { tasks, settled } = s2.backgroundTasks!()!;
    expect(tasks).toEqual([]);
    expect(settled.map((t) => [t.toolCallId, t.state]).sort()).toEqual([['A', 'completed'], ['call-B', 'completed']]);
    // Counted from when each started under the first process.
    for (const t of settled) {
      expect(t.startedAt).toBeGreaterThanOrEqual(before);
      expect(t.startedAt).toBeLessThan(Date.now() - 1_000);
    }
  }, 60_000);

  it('a message of the person\'s before the turn is taken over goes to the agent as it is', async () => {
    const cfg = config();
    const { agent, hosts } = await midTurn(cfg, 200);
    const next = gateway(cfg, hosts);
    expect(next.takeBack!('conv#1', 'rfake', agent)).toBe(true);
    const s2 = next.peek('conv#1')!;
    sessions.push(s2);
    remoteHosts.endUntaken();
    expect(await turn(s2, 'person')).toMatch(/"session\/prompt":3/);
    expect(s2.takesOverTurn?.()).toBe(false);
  }, 60_000);
  it.each([
    ['and only its answer reaches the agent', 'ASK', 'allow'],
    ['and can be taken back there', 'ASK BACK:2000', 'cancelled'],
  ])('a permission the agent waits on is asked again by the next process, %s', async (_what, prompt, answer) => {
    const cfg = config({}, { permissions: 'ask' });
    const first = gateway(cfg);
    const s1 = first.getOrCreate('conv#1', 'rfake');
    sessions.push(s1);
    await turn(s1, 'hello');
    let answerFirst: ((a: PermissionAnswer) => void) | undefined;
    let calledOff: AbortSignal | undefined;
    void s1.runTurn({ sessionToken: 'tok', prompt }, { ...collector().handlers, onPermission: (_req, withdrawn) => ((calledOff = withdrawn), new Promise((r) => (answerFirst = r))) });
    for (let i = 0; i < 100 && !answerFirst; i++) await new Promise((r) => setTimeout(r, 20));
    expect(answerFirst).toBeDefined();
    expect(s1.turnSurvivesRestart?.()).toBe(true);
    const agent = first.handOver!('conv#1')!;
    expect(agent).toMatchObject({ inTurn: true });
    // Too late: the card this process put up goes with it, and whatever it says reaches no one.
    answerFirst!({ kind: 'selected', optionId: 'reject' });
    const hosts = await remoteHosts.handOverAll((id) => ({ child: (c) => id === 'h' && c === agent.childId, cli: () => false }), 60_000);
    // Its agent goes on: letting go of it is not its end.
    s1.dispose();
    expect(calledOff!.aborted).toBe(false);
    const { flushed: _f, ...plain } = agent;

    const next = gateway(cfg, hosts);
    expect(next.takeBack!('conv#1', 'rfake', JSON.parse(JSON.stringify(plain)) as HandedOverAgent)).toBe(true);
    const s2 = next.peek('conv#1')!;
    sessions.push(s2);
    remoteHosts.endUntaken();
    const asked: string[] = [];
    const c2 = collector();
    await s2.runTurn(
      { sessionToken: 'tok', prompt: '', reconnect: true },
      {
        ...c2.handlers,
        onPermission: async (req, withdrawn) => {
          asked.push(req.title);
          if (answer === 'cancelled' && !withdrawn!.aborted) await new Promise((r) => withdrawn!.addEventListener('abort', r));
          return { kind: 'selected', optionId: 'allow' };
        },
      }
    );
    expect(asked).toEqual(['rm -rf build']);
    expect(c2.text()).toBe(`answers=["${answer}"]`);
  }, 60_000);

  it('a permission the agent waits on is called off once its process on the host ends', async () => {
    const s = gateway(config({}, { permissions: 'ask' })).getOrCreate('conv#1', 'rfake');
    sessions.push(s);
    const pid = Number(/pid=(\d+)/.exec(await turn(s, 'hello'))![1]);
    let calledOff = false;
    const asking = s.runTurn(
      { sessionToken: 'tok', prompt: 'ASK' },
      {
        ...collector().handlers,
        onPermission: async (_req, withdrawn) => {
          process.kill(pid, 'SIGKILL');
          await new Promise((r) => withdrawn!.addEventListener('abort', r));
          calledOff = true;
          return { kind: 'selected', optionId: 'allow' };
        },
      }
    );
    await expect(asking).rejects.toThrow();
    for (let i = 0; i < 100 && !calledOff; i++) await new Promise((r) => setTimeout(r, 20));
    expect(calledOff).toBe(true);
  }, 60_000);
});

describe.skipIf(!hasGo)('a gateway restart with a scheduled bash command on a host', () => {
  /** One gateway process's schedule service over the shared task file, with a chat and an agent to wake. */
  function scheduleService(cfg: Config) {
    const posted: string[] = [];
    const woken: string[] = [];
    const platform = {
      capabilities: { thread: true, standaloneThread: true, maxMessageLength: 4000 },
      measureRendered: (t: string) => t.length,
      sendMessage: async (_a: unknown, text: string) => void posted.push(text),
      sendFile: async () => ({ messageId: 'f' }),
    };
    const registry = {
      boundAgentOf: () => 'rfake',
      runScheduledPrompt: async (o: { prompt: string }) => {
        woken.push(o.prompt);
        return 'ok' as const;
      },
    };
    const clock = { now: () => Date.now(), schedule: (fn: () => void, ms: number) => clearTimeout.bind(null, setTimeout(fn, ms)) };
    const store = new ScheduleStore(join(home, 'schedules.json'));
    const service = new ScheduleService(cfg, new Map([['discord', platform as never]]), registry as never, clock, store, join(home, 'runs'));
    return { service, store, posted, woken };
  }

  it('leaves it running for the next process, which posts its result and wakes the agent', async () => {
    const cfg = config();
    gateway(cfg);
    const first = scheduleService(cfg);
    const built = buildTask(
      { at: '+1h', name: 'bg', bash: 'echo $$ > ~/bg.pid; sleep 2; echo done; exit 3', host: 'h', wake: true },
      {
        now: Date.now(),
        id: 'bg0001',
        defaultTz: 'UTC',
        agents: ['rfake'],
        from: { key: 'discord#c1#t1', platform: 'discord', agent: 'rfake', host: 'h' },
        target: { platform: 'discord', address: { channel: 'c1', thread: 't1' } },
        targetConversation: { key: 'discord#c1#t1', agent: 'rfake' },
        canOpenTopic: true,
      }
    );
    if (!built.ok) throw new Error(built.error);
    first.store.put(built.task);
    await first.service.runTask('bg0001', undefined, undefined);
    const pidFile = join(home, 'bg.pid');
    for (let i = 0; i < 200 && !(first.service.crossesRestart('bg0001') && existsSync(pidFile)); i++) await new Promise((r) => setTimeout(r, 25));
    expect(first.service.runsHoldingRestart()).toBe(0);
    const pid = Number(readFileSync(pidFile, 'utf8'));

    // What Daemon.stop does on a SIGTERM.
    first.service.scheduler.stop((id) => first.service.crossesRestart(id));
    await remoteHosts.holdIncoming();
    const runs = first.service.letGoOfRuns();
    const hosts = await remoteHosts.handOverAll(
      (id) => ({ child: () => false, cli: () => false, run: (rid) => runs.some((r) => r.host === id && r.rid === rid) }),
      60_000
    );
    expect(hosts.h?.state.runs).toEqual([runs[0]!.rid]);
    process.kill(pid, 0); // still running on the host

    gateway(cfg, hosts);
    const next = scheduleService(cfg);
    next.service.takeBack(JSON.parse(JSON.stringify(runs)) as CarriedRun[]);
    remoteHosts.endUntaken();
    next.service.resumeCarried();
    for (let i = 0; i < 400 && next.store.get('bg0001')!.runs === 0; i++) await new Promise((r) => setTimeout(r, 25));

    expect(next.store.get('bg0001')!.lastRun).toMatchObject({ status: 'failed', exitCode: 3, at: runs[0]!.startedAt });
    expect(next.woken).toEqual([expect.stringMatching(/^↳ Scheduled task "bg" · exit 3 · .+\n\ndone$/)]);
    expect(first.posted).toEqual([]);
    expect(first.woken).toEqual([]);
  }, 60_000);
});
