import { existsSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseConfig, type Config } from '../config/schema.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import { useTempDirs } from '../test-utils/temp-dir.test-helpers.js';
import type { InboundMessage } from '../types.js';
import { createAcpAgentFactory, FOLLOW_UP_QUIET_MS, FOLLOW_UP_SEAL_GRACE_MS, TASK_WAKE_GRACE_MS, TOOL_SILENCE_FACTOR } from './agent-acp.js';
import { ConversationRegistry } from './conversation.js';

const makeTempDir = useTempDirs();

/**
 * A conversation reads as running from the moment the agent works with no turn open, not from its
 * first word: a real session and a real child behind a real registry, down to the typing the
 * platform is asked for. The child sends what the test writes for it, in the shapes claude-agent-acp
 * 0.119.2 (which says when it runs a turn of its own) and 0.81 (which does not) use.
 */
const FAKE_AGENT = /* js */ `
const fs = require('node:fs');
const path = require('node:path');
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const notify = (update) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update } });
let n = 0;
let held;
setInterval(() => {
  const file = path.join(__dirname, 'step-' + n + '.json');
  if (!fs.existsSync(file)) return;
  n++;
  for (const update of JSON.parse(fs.readFileSync(file, 'utf8'))) {
    if (update === 'exit') process.exit(1);
    if (update === 'end') reply(held, { stopReason: 'end_turn' });
    else notify(update);
  }
}, 3);
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') return reply(msg.id, { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] });
  if (msg.method === 'session/new' || msg.method === 'session/load') return reply(msg.id, { sessionId: 's1' });
  if (msg.method === 'session/cancel') return fs.writeFileSync(path.join(__dirname, 'cancelled'), '');
  if (msg.method !== 'session/prompt') return msg.id !== undefined && reply(msg.id, {});
  if (/HOLD/.test(msg.params.prompt[0].text)) return void (held = msg.id);
  reply(msg.id, { stopReason: 'end_turn' });
});
`;

const text = (t: string) => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: t } });
const started = (id: string, taskType = 'shell') => ({ sessionUpdate: 'async_task_spawned', asyncTaskId: id, name: id, taskType, description: id, canStop: true });
const ended = (id: string, state = 'completed') => ({ sessionUpdate: 'async_task_state_update', asyncTaskId: id, state });
const result = { sessionUpdate: 'usage_update', used: 10, size: 200_000, cost: { amount: 0.01, currency: 'USD' } };

const TIMEOUT = 100_000;

/** The runtime's deadlines, moved by hand. */
function manualClock() {
  let now = 0;
  let timers: Array<{ at: number; fn: () => void }> = [];
  return {
    schedule(fn: () => void, ms: number) {
      const timer = { at: now + ms, fn };
      timers.push(timer);
      return () => void (timers = timers.filter((t) => t !== timer));
    },
    advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const due = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        timers = timers.filter((t) => t !== due);
        now = due.at;
        due.fn();
      }
      now = end;
    },
  };
}

const until = async (cond: () => boolean): Promise<void> => {
  for (let i = 0; i < 600 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
  if (!cond()) throw new Error(`never happened: ${cond.toString()}`);
};
const settle = (ms = 40): Promise<void> => new Promise((r) => setTimeout(r, ms));

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  vi.restoreAllMocks();
});

async function rig() {
  const dir = makeTempDir('own-turn-');
  const script = join(dir, 'agent.cjs');
  writeFileSync(script, FAKE_AGENT);
  const parsed = parseConfig({
    platforms: { discord: { type: 'discord', token: 't' } },
    agents: [{ id: 'cc', harness: 'custom', command: process.execPath, args: [script], cwd: dir }],
    routing: { default: 'cc', pipeline: [] },
    display: { header: { enabled: false } },
  });
  const cfg: Config = {
    ...parsed,
    inbound: { ...parsed.inbound, mergeWindowMs: 1, maxMergeWindowMs: 1 },
    session: { ...parsed.session, turnTimeoutMs: TIMEOUT },
  };
  const sent: string[] = [];
  /** Every time the conversation started or stopped reading as running. */
  const edges: string[] = [];
  let running = false;
  let slow: Promise<void> | undefined;
  const turn = (on: boolean): void => {
    if (on !== running) edges.push(on ? 'on' : 'off');
    running = on;
  };
  const platform = {
    capabilities: { thread: false, editMessage: true, maxMessageLength: 2000 },
    measureRendered: (s: string) => s.length,
    sendMessage: async (address: unknown, body: string) => {
      const messageId = `m${sent.push(body)}`;
      await slow;
      return { address, messageId };
    },
    editMessage: async () => {},
    addReaction: async () => {},
    startTyping: async () => turn(true),
    stopTyping: async () => turn(false),
  } as unknown as PlatformAdapter;
  const clock = manualClock();
  let stored: string | undefined;
  const store = { agentSession: () => stored, setAgentSession: (_c: string, _a: string, sid: string) => void (stored = sid), conversationCwd: () => undefined };
  const factory = createAcpAgentFactory(cfg, join(dir, 'ipc.sock'), store as unknown as Parameters<typeof createAcpAgentFactory>[2], { provisions: [], clock });
  const reg = new ConversationRegistry(cfg, new Map([['discord', platform]]), factory, {
    now: () => Date.now(),
    schedule: (fn, ms) => {
      const t = setTimeout(fn, ms);
      return () => clearTimeout(t);
    },
  });
  dispose = () => reg.dispose();

  let id = 0;
  const say = (content: string): void => {
    const msg: InboundMessage = {
      conversation: { platform: 'discord', channel: 'c1', kind: 'direct', user: 'u1' },
      messageId: `in${++id}`,
      content,
      timestamp: 0,
    };
    reg.route(msg);
  };
  let step = 0;
  let marks = 0;
  const h = {
    dir,
    sent,
    edges,
    clock,
    say,
    running: () => running,
    /** Hold every send up until the returned function is called. */
    congest: (): (() => void) => {
      let free = (): void => {};
      slow = new Promise((r) => (free = r));
      return () => {
        slow = undefined;
        free();
      };
    },
    session: () => factory.peek('discord#c1#')!,
    left: (key = 'discord#c1#') => reg.backgroundLeft(key),
    /** Have the agent send these, and wait until the last of them has been read. */
    agent: async (...updates: unknown[]): Promise<void> => {
      const mark = `mark-${++marks}`;
      const dies = updates.includes('exit') || updates.includes('end');
      const body = JSON.stringify(dies ? updates : [...updates, started(mark, 'monitor'), ended(mark, 'stopped')]);
      writeFileSync(join(dir, `.step-${step}`), body);
      renameSync(join(dir, `.step-${step}`), join(dir, `step-${step}.json`));
      step++;
      if (dies) await settle();
      else await until(() => h.session().backgroundTasks!()!.settled.some((t) => t.id === mark));
    },
    /** A turn that ran and is over, with nothing going on since. */
    idle: async (): Promise<void> => {
      say('hello');
      await until(() => edges.length > 0 && !running && h.session() !== undefined);
      await settle();
      edges.length = 0;
      sent.length = 0;
    },
  };
  await h.idle();
  return h;
}

const OWN = 'autonomous-turn-1';

describe('an agent that says it runs a turn of its own', () => {
  it('reads as running from its start to its end, though it never says a word', async () => {
    const h = await rig();
    await h.agent(started(OWN, 'turn'));
    expect(h.running()).toBe(true);
    h.clock.advance(TASK_WAKE_GRACE_MS * 2);
    expect(h.running()).toBe(true);
    await h.agent(ended(OWN));
    expect(h.edges).toEqual(['on', 'off']);
    expect(h.sent).toEqual([]);
  });

  it('is one stretch with the answer it writes, whichever of the two ends last', async () => {
    const h = await rig();
    await h.agent(started(OWN, 'turn'), text('looking'));
    // The message is closed after a quiet spell; the turn goes on.
    h.clock.advance(FOLLOW_UP_QUIET_MS);
    await until(() => h.sent.includes('looking'));
    await settle();
    expect(h.edges).toEqual(['on']);
    await h.agent(text('found it'), ended(OWN));
    // The turn is over; the message is still being written.
    expect(h.edges).toEqual(['on']);
    await h.agent(result);
    h.clock.advance(FOLLOW_UP_SEAL_GRACE_MS);
    await until(() => !h.running());
    expect(h.sent).toContain('found it');
    expect(h.edges).toEqual(['on', 'off']);
  });

  it('neither ends a turn of the person’s that runs beside it, nor is ended by one', async () => {
    const h = await rig();
    await h.agent(started(OWN, 'turn'));
    h.say('HOLD');
    await until(() => h.session().workingAlone!() === false);
    await h.agent(ended(OWN));
    expect(h.running()).toBe(true);
    await h.agent(started('autonomous-turn-2', 'turn'));
    await h.agent('end');
    expect(h.edges).toEqual(['on']);
    await h.agent(ended('autonomous-turn-2'));
    expect(h.edges).toEqual(['on', 'off']);
  });

  it('is taken at its word from then on: a task that ends is no sign of work by itself', async () => {
    const h = await rig();
    await h.agent(started('b1'), ended('b1'));
    expect(h.edges).toEqual(['on']);
    await h.agent(started(OWN, 'turn'), ended(OWN));
    expect(h.edges).toEqual(['on', 'off']);
    await h.agent(started('b2'), ended('b2'));
    expect(h.edges).toEqual(['on', 'off']);
  });

  it('stops reading as running once its end must have been lost, and the next message does not bring it back', async () => {
    const h = await rig();
    await h.agent(started(OWN, 'turn'));
    const limit = TIMEOUT * (1 + TOOL_SILENCE_FACTOR);
    // Heard from in between: the limit is on its silence, not on the turn.
    h.clock.advance(limit);
    expect(h.running()).toBe(true);
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + limit + 1);
    h.clock.advance(limit);
    expect(h.edges).toEqual(['on', 'off']);
    vi.restoreAllMocks();
    h.say('still there?');
    await until(() => h.edges.length === 4);
    await settle();
    expect(h.edges).toEqual(['on', 'off', 'on', 'off']);
  });
});

describe('an agent that does not say so, after a background task ended', () => {
  it('reads as running until the answer it was woken for is written, and no longer', async () => {
    const h = await rig();
    await h.agent(started('b1'));
    expect(h.edges).toEqual([]);
    await h.agent(ended('b1', 'failed'));
    expect(h.edges).toEqual(['on']);
    // Another ends while it writes: that message may answer both.
    await h.agent(started('b2'), text('it failed'), ended('b2'), result);
    h.clock.advance(FOLLOW_UP_SEAL_GRACE_MS);
    await until(() => !h.running());
    expect(h.sent).toContain('it failed');
    expect(h.session().backgroundActive!()).toBe(true);
    await settle();
    expect(h.edges).toEqual(['on', 'off']);
  });

  it('or until the wait for one is over', async () => {
    const h = await rig();
    await h.agent(started('b1'), ended('b1'));
    h.clock.advance(TASK_WAKE_GRACE_MS - 1);
    expect(h.edges).toEqual(['on']);
    h.clock.advance(1);
    expect(h.edges).toEqual(['on', 'off']);
  });

  it('or until a turn starts, which ends it for good', async () => {
    const h = await rig();
    await h.agent(started('b1'), ended('b1'));
    h.say('HOLD');
    await until(() => h.session().backgroundActive!() === false);
    expect(h.edges).toEqual(['on']);
    await h.agent('end');
    expect(h.edges).toEqual(['on', 'off']);
  });

  it('and a turn ends it even when the task ends as that turn starts, while the last message is still going out', async () => {
    const h = await rig();
    await h.agent(started('b1'), text('half a report'));
    const free = h.congest();
    h.say('HOLD');
    await until(() => h.sent.includes('half a report'));
    await h.agent(ended('b1'));
    expect(h.session().backgroundActive!()).toBe(true);
    free();
    await until(() => h.session().backgroundActive!() === false);
    await h.agent('end');
    expect(h.edges).toEqual(['on', 'off']);
  });

  it('not for a task that was stopped, nor for one that ended during a turn', async () => {
    const h = await rig();
    await h.agent(started('b1'), started('b2'), ended('b1', 'stopped'));
    expect(h.edges).toEqual([]);
    h.say('HOLD');
    await until(() => h.running());
    await settle();
    await h.agent(ended('b2'));
    await h.agent('end');
    expect(h.edges).toEqual(['on', 'off']);
  });
});

describe('what ends it at once', () => {
  const sayingSo = [started(OWN, 'turn')];
  const taskEnded = [started('b1'), ended('b1')];

  it.each([
    ['its own turn', sayingSo],
    ['a task that ended', taskEnded],
  ])('/stop, before it said anything (%s): the agent is told, and the person is', async (_what, updates) => {
    const h = await rig();
    await h.agent(...updates);
    h.say('/stop');
    await until(() => h.sent.length > 0);
    expect(h.sent.join()).toMatch(/^⏹ Stopped the background work/);
    expect(h.edges).toEqual(['on', 'off']);
    expect(h.session().backgroundActive!()).toBe(false);
    await until(() => existsSync(join(h.dir, 'cancelled')));
  });

  it.each([
    ['its own turn', sayingSo],
    ['a task that ended', taskEnded],
  ])('the end of its process (%s): a crash, /new, /kill', async (_what, updates) => {
    const crashed = await rig();
    await crashed.agent(...updates);
    await crashed.agent('exit');
    await until(() => !crashed.running());
    expect(crashed.edges).toEqual(['on', 'off']);
    dispose?.();

    for (const command of ['/new', '/kill']) {
      const h = await rig();
      await h.agent(...updates);
      h.say(command);
      await until(() => !h.running());
      expect(h.edges).toEqual(['on', 'off']);
      dispose?.();
    }
  });
});

describe('how much an agent has left between its turns (backgroundLeft)', () => {
  it('is unknown until its harness tells of any, then counts what runs and its answer to what ended', async () => {
    const h = await rig();
    expect(h.left()).toBeUndefined();
    await h.agent(started(OWN, 'turn'), ended(OWN));
    expect(h.left()).toBe(0);
    await h.agent(started('b1'), started('b2'));
    expect(h.left()).toBe(2);
    await h.agent(ended('b1'), ended('b2'), started('autonomous-turn-2', 'turn'));
    expect(h.left()).toBe(1);
    await h.agent(text('both are done'), ended('autonomous-turn-2'), result);
    h.clock.advance(FOLLOW_UP_SEAL_GRACE_MS);
    await until(() => h.left() === 0);
  });

  it('is unknown where no agent runs under this process, as after a restart, and none once its process is gone', async () => {
    const h = await rig();
    expect(h.left('discord#c2#')).toBeUndefined();
    await h.agent(started('b1'));
    expect(h.left()).toBe(1);
    await h.agent('exit');
    await until(() => h.left() === 0);
  });
});
