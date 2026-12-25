import { describe, expect, it, vi } from 'vitest';
import { ConversationRegistry } from './conversation.js';
import { DRAIN_LIMIT_MS, describeInProgress, whenIdle, type InProgress } from './restart-drain.js';
import { parseConfig, type Config } from '../config/schema.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import type { AgentFactory, AgentSession } from './agent.js';
import type { InboundMessage, SteerOutcome } from '../types.js';
import { BackgroundTaskBoard } from '../core/background-tasks.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConversationStore } from './conversation-store.js';
import { RESPAWN_AFTER_BACKGROUND_MS } from './conversation-turns.js';

/**
 * A SIGTERM (an update recreating the container): what the gateway still waits for, what it hands
 * over or carries to the next process instead, and what the registry does with messages while it
 * waits. The daemon's signal handler is wiring around these halves — the bounded wait, the count,
 * the handover — so these are what is pinned.
 */

function manualClock(start = 0) {
  let t = start;
  let timers: Array<{ fn: () => void; at: number }> = [];
  return {
    now: () => t,
    schedule(fn: () => void, ms: number) {
      const entry = { fn, at: t + ms };
      timers.push(entry);
      return () => {
        timers = timers.filter((e) => e !== entry);
      };
    },
    advance(ms: number) {
      const end = t + ms;
      for (;;) {
        const due = timers.filter((e) => e.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        t = due.at;
        timers = timers.filter((e) => e !== due);
        due.fn();
      }
      t = end;
    },
    pending: () => timers.length,
  };
}

describe('whenIdle', () => {
  it('waits for the work in progress, then is done once', () => {
    const clock = manualClock();
    let now: InProgress = { turns: 2, runs: 1 };
    const done: InProgress[] = [];
    whenIdle(() => now, clock, (left) => done.push(left));
    clock.advance(5_000);
    expect(done).toEqual([]);
    now = { turns: 0, runs: 0 };
    clock.advance(1_000);
    expect(done).toEqual([{ turns: 0, runs: 0 }]);
    clock.advance(10_000);
    expect(done).toHaveLength(1);
  });

  it('waits for a command an iteration runs once work is in, which cannot be done over', () => {
    const clock = manualClock();
    let commands = 1;
    const done: InProgress[] = [];
    whenIdle(() => ({ turns: 0, runs: 0, commands }), clock, (left) => done.push(left));
    clock.advance(5_000);
    expect(done).toEqual([]);
    commands = 0;
    clock.advance(1_000);
    expect(done).toHaveLength(1);
  });

  it('gives up at the limit, with what was still in progress', () => {
    const clock = manualClock();
    const done: InProgress[] = [];
    whenIdle(() => ({ turns: 1, runs: 0 }), clock, (left) => done.push(left));
    clock.advance(DRAIN_LIMIT_MS - 1_000);
    expect(done).toEqual([]);
    clock.advance(1_000);
    expect(done).toEqual([{ turns: 1, runs: 0 }]);
  });

  it('can be cancelled — by the stop a second signal starts', () => {
    const clock = manualClock();
    const done: InProgress[] = [];
    const cancel = whenIdle(() => ({ turns: 1, runs: 0 }), clock, (left) => done.push(left));
    cancel();
    clock.advance(DRAIN_LIMIT_MS);
    expect(done).toEqual([]);
    expect(clock.pending()).toBe(0);
  });

  it('says what it is waiting for', () => {
    expect(describeInProgress({ turns: 2, runs: 1 })).toBe('2 turns and 1 scheduled run');
    expect(describeInProgress({ turns: 1, runs: 0 })).toBe('1 turn');
    expect(describeInProgress({ turns: 0, runs: 1, commands: 1 })).toBe('1 scheduled run and 1 command of an iteration');
  });
});

function config(defaultAgent = 'cc'): Config {
  const parsed = parseConfig({
    platforms: { discord: { type: 'discord', token: 't' } },
    agents: [
      { id: 'cc', harness: 'claude' },
      { id: 'svc', harness: 'custom', connect: { url: 'tcp://127.0.0.1:7790' } },
    ],
    routing: { default: defaultAgent },
  });
  return { ...parsed, inbound: { ...parsed.inbound, mergeWindowMs: 1, maxMergeWindowMs: 1 } };
}

const settle = (ms = 20): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Turns run until released; `steer` undefined = an agent that cannot take input mid-turn. */
function rig(steer?: SteerOutcome, store?: ConversationStore, defaultAgent?: string) {
  const prompts: string[] = [];
  const steered: string[] = [];
  const sent: Array<{ channel: string; text: string }> = [];
  const release = new Map<string, () => void>();
  /** Conversations whose agent is reporting in on background work, with no turn running. */
  const background = new Set<string>();
  /** Conversations whose agent runs a turn of its own, with nothing to show yet (AgentSession.workingAlone). */
  const alone = new Set<string>();
  /** Each conversation's background tasks, by a substring of its id (AgentSession.backgroundTasks). */
  const tasks = new Map<string, BackgroundTaskBoard>();
  /** Conversations whose agent a restart would hand over (AgentSession.survivesRestart). */
  const survivors = new Set<string>();
  /** Conversations whose running turn a restart would hand over (AgentSession.turnSurvivesRestart). */
  const midTurn = new Set<string>();
  /** Conversations taken back mid-turn whose turn has not run here yet. */
  const takenOver = new Set<string>();
  /** Conversations whose running turn has not reached its agent (AgentSession.turnNotStarted). */
  const unprompted = new Set<string>();
  /** Conversations whose unprompted turn a restart let go of (letGoOfTurnStart). */
  const letGo: string[] = [];
  /** Conversations whose agent was redefined while its turn ran on (AgentSession.runsOldDefinition). */
  const outdated = new Set<string>();
  const sessions = new Map<string, AgentSession>();
  const factory: AgentFactory = {
    getOrCreate(conversationId) {
      let s = sessions.get(conversationId);
      if (!s) {
        s = {
          conversationId,
          runTurn: async (input) => {
            prompts.push(input.reconnect ? '<carried on>' : input.prompt);
            takenOver.delete(conversationId);
            await new Promise<void>((r) => release.set(conversationId, r));
          },
          ...(steer
            ? {
                steer: async (input: { prompt: string }) => {
                  steered.push(input.prompt);
                  return steer;
                },
              }
            : {}),
          abort: () => release.get(conversationId)?.(),
          backgroundActive: () => [...background].some((c) => conversationId.includes(c)),
          workingAlone: () => [...alone].some((c) => conversationId.includes(c)),
          backgroundTasks: () => [...tasks].find(([c]) => conversationId.includes(c))?.[1].view(),
          survivesRestart: () => [...survivors].some((c) => conversationId.includes(c)),
          turnSurvivesRestart: () => [...midTurn].some((c) => conversationId.includes(c)),
          takesOverTurn: () => takenOver.has(conversationId),
          runsOldDefinition: () => [...outdated].some((c) => conversationId.includes(c)),
          turnNotStarted: () => [...unprompted].some((c) => conversationId.includes(c)),
          letGoOfTurnStart: () => {
            letGo.push(conversationId);
            return Promise.resolve();
          },
          dispose: () => {},
        } as AgentSession;
        sessions.set(conversationId, s);
      }
      return s;
    },
    peek: (id) => sessions.get(id),
    dispose: (id) => void sessions.delete(id),
    handOver: (id) => {
      const inTurn = [...midTurn].some((c) => id.includes(c));
      return { hostId: 'h', childId: 'c', def: 'd', state: { inTurn }, ...(inTurn ? { inTurn: true, flushed: Promise.resolve() } : {}) };
    },
    takeBack: (id, _agent, handed) => {
      factory.getOrCreate(id, 'cc');
      if (handed.state['inTurn'] === true) takenOver.add(id);
      return true;
    },
  };
  const platform = {
    capabilities: { thread: false, editMessage: true },
    sendMessage: async (address: { channel: string }, text: string) => {
      sent.push({ channel: address.channel, text });
      return { address, messageId: 'out' };
    },
    editMessage: async () => {},
    addReaction: async () => {},
    startTyping: async () => {},
    stopTyping: async () => {},
    measureRendered: (t: string) => t.length,
  } as unknown as PlatformAdapter;
  const clock = {
    now: () => Date.now(),
    schedule: (fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms);
      return () => clearTimeout(t);
    },
  };
  const reg = new ConversationRegistry(config(defaultAgent), new Map([['discord', platform]]), factory, clock, undefined, store);

  let n = 0;
  const send = async (channel: string, content: string): Promise<void> => {
    reg.route({
      conversation: { platform: 'discord', channel, kind: 'direct', user: 'u1' },
      messageId: `m${++n}`,
      content,
      timestamp: 0,
    } as InboundMessage);
    await settle();
  };
  const finish = async (channel: string): Promise<void> => {
    for (const [id, r] of release) if (id.includes(channel)) r();
    await settle();
  };
  const said = (channel: string): string[] => sent.filter((s) => s.channel === channel).map((s) => s.text);
  const alive = (channel: string): boolean => [...sessions.keys()].some((id) => id.includes(channel));
  return { reg, send, finish, prompts, steered, said, background, alone, tasks, survivors, midTurn, unprompted, letGo, outdated, alive };
}

describe('while the gateway waits to restart', () => {
  it('tells a conversation at work, refuses to start a turn in an idle one, and counts down to idle', async () => {
    const r = rig();
    await r.send('busy', 'run the suite');
    await r.send('quiet', 'hello');
    await r.finish('quiet');
    expect(r.reg.turnsInProgress()).toBe(1);

    r.reg.beginDrain();
    await settle();
    expect(r.said('busy').at(-1)).toMatch(/restarts when this turn is done/);
    expect(r.said('quiet').join('\n')).not.toMatch(/restart/);

    await r.send('quiet', 'one more thing');
    await r.send('new', 'a conversation never seen before');
    expect(r.prompts).toEqual(['run the suite', 'hello']);
    expect(r.said('quiet').at(-1)).toMatch(/Not sent to the agent/);
    expect(r.said('new').at(-1)).toMatch(/Not sent to the agent/);
    expect(r.reg.turnsInProgress()).toBe(1);

    await r.finish('busy');
    expect(r.reg.turnsInProgress()).toBe(0);
  });

  it('waits for an agent working on its own after its turn ended', async () => {
    // The harness re-invoked itself when a background task finished: the merger is idle, and a
    // restart that counted only turns stopped at once, cutting the agent off mid-command.
    const r = rig();
    await r.send('bg', 'release, then report');
    await r.finish('bg');
    expect(r.reg.turnsInProgress()).toBe(0);

    r.background.add('bg');
    expect(r.reg.turnsInProgress()).toBe(1);
    r.reg.beginDrain();
    await settle();
    expect(r.said('bg').at(-1)).toMatch(/restarts when this turn is done/);

    r.background.delete('bg');
    expect(r.reg.turnsInProgress()).toBe(0);
  });

  it('waits for a turn the agent runs by itself on this machine, not for one the restart hands over', async () => {
    const r = rig();
    await r.send('bg', 'start things');
    await r.finish('bg');
    r.alone.add('bg');
    expect(r.reg.turnsInProgress()).toBe(1);
    r.survivors.add('bg');
    expect(r.reg.turnsInProgress()).toBe(0);
  });

  it('counts a turn the agent runs by itself as work before it says anything (the iterations wait for it)', async () => {
    const r = rig();
    await r.send('bg', 'start things');
    await r.finish('bg');
    const key = r.reg.conversationAt('discord', { channel: 'bg' })!.key;
    expect(r.reg.backgroundActive(key)).toBe(false);
    r.alone.add('bg');
    expect(r.reg.backgroundActive(key)).toBe(true);
    r.alone.delete('bg');
    r.background.add('bg');
    expect(r.reg.backgroundActive(key)).toBe(true);
  });

  it('waits for background work the agent is waiting on, not for what it left running', async () => {
    // T3 Code's rule: a dev server or a watcher would hold every restart for the whole drain limit,
    // while a subagent, a workflow or a `sleep` timer is work whose end the agent will act on.
    const r = rig();
    await r.send('bg', 'start things');
    await r.finish('bg');
    const board = new BackgroundTaskBoard();
    r.tasks.set('bg', board);
    const spawn = (id: string, taskType: string, command?: string): void =>
      void board.apply({ kind: 'spawned', id, name: id, taskType, description: id, canStop: true }, 0, command);

    const key = r.reg.conversationAt('discord', { channel: 'bg' })!.key;
    expect(r.reg.backgroundOf(key)).toBeUndefined();
    spawn('server', 'shell', 'npm run dev');
    spawn('watch', 'monitor');
    expect(r.reg.turnsInProgress()).toBe(0);
    expect(r.reg.backgroundOf(key)).toBe('left');

    spawn('timer', 'shell', 'sleep 40 && echo done');
    expect(r.reg.turnsInProgress()).toBe(1);
    expect(r.reg.backgroundOf(key)).toBe('awaited');
    board.apply({ kind: 'state', id: 'timer', state: 'completed' }, 1);
    expect(r.reg.turnsInProgress()).toBe(0);

    for (const [id, type] of [['flow', 'workflow'], ['a1', 'agent']] as const) {
      spawn(id, type);
      expect(r.reg.turnsInProgress()).toBe(1);
      board.apply({ kind: 'state', id, state: 'stopped' }, 2);
      expect(r.reg.turnsInProgress()).toBe(0);
    }
  });

  it('does not wait on the tasks of an agent the restart hands over, only on what it shows', async () => {
    // Its tasks run on under the next gateway process (handover.ts); output on screen is a turn.
    const r = rig();
    await r.send('kept', 'start things');
    await r.finish('kept');
    const board = new BackgroundTaskBoard();
    r.tasks.set('kept', board);
    board.apply({ kind: 'spawned', id: 'timer', name: 'timer', taskType: 'shell', description: 'timer', canStop: true }, 0, 'sleep 40 && echo done');
    expect(r.reg.turnsInProgress()).toBe(1);
    r.survivors.add('kept');
    expect(r.reg.turnsInProgress()).toBe(0);
    r.background.add('kept');
    expect(r.reg.turnsInProgress()).toBe(1);
  });

  it('does not wait for a turn the restart hands over, nor for a message of the person\'s behind it', async () => {
    const r = rig();
    await r.send('kept', 'a long job');
    expect(r.reg.turnsInProgress()).toBe(1);
    r.midTurn.add('kept');
    expect(r.reg.turnsInProgress()).toBe(0);
    // Queued behind the turn (this agent takes nothing mid-turn): carried to the next process.
    await r.send('kept', 'and then this');
    expect(r.reg.turnsInProgress()).toBe(0);
  });

  it('does not wait for a turn whose agent was never prompted — still starting, or on a host that is gone', async () => {
    const r = rig();
    await r.send('down', 'hello?');
    expect(r.reg.turnsInProgress()).toBe(1);
    r.unprompted.add('down');
    expect(r.reg.turnsInProgress()).toBe(0);
  });

  it('carries what no agent has yet to the next process, which sends it after the turn it carries on', async () => {
    const store = new ConversationStore(join(mkdtempSync(join(tmpdir(), 'drain-')), 'conversations.json'));
    const r = rig(undefined, store);
    await r.send('kept', 'a long job');
    await r.send('kept', 'and then this');
    await r.send('down', 'hello?');
    r.midTurn.add('kept');
    r.unprompted.add('down');
    const { handed, flushed } = r.reg.handOver();
    await flushed;
    expect(r.letGo).toEqual([expect.stringContaining('down')]);
    // Sent while this process lets go — and to a conversation it never saw: both go along.
    await r.send('kept', 'one more');
    await r.send('fresh', 'first words');
    expect(r.prompts).toEqual(['a long job', 'hello?']);
    const inbox = JSON.parse(JSON.stringify(r.reg.carriedInbox())) as ReturnType<typeof r.reg.carriedInbox>;
    const of = (c: string) => inbox.find((i) => i.conversationId.includes(c))?.input.queued.map((m) => m.content);
    expect(of('kept')).toEqual(['and then this', 'one more']);
    expect(of('down')).toEqual(['hello?']);
    expect(of('fresh')).toEqual(['first words']);

    const next = rig(undefined, store);
    next.reg.takeBack(JSON.parse(JSON.stringify(handed)) as typeof handed);
    // Not cut off: the turn that never reached its agent runs again, with no "interrupted" notice.
    expect(next.reg.recoverInterruptedTurns()).toBe(0);
    expect(next.reg.resumeTakenOverTurns()).toBe(1);
    expect(next.reg.restoreInbox(inbox)).toBe(3);
    await settle();
    expect(next.prompts.slice(0, 1)).toEqual(['<carried on>']);
    expect(next.prompts.slice(1).sort()).toEqual(['first words', 'hello?']);
    await next.finish('kept');
    expect(next.prompts.at(-1)).toBe('and then this\none more');
  });

  it('carries a scheduled prompt waiting behind a turn, and runs it under the next process', async () => {
    const r = rig();
    await r.send('kept', 'a long job');
    r.midTurn.add('kept');
    const at = r.reg.conversationAt('discord', { channel: 'kept' })!;
    void r.reg.runScheduledPrompt({ key: at.key, platform: 'discord', address: { channel: 'kept' }, agentId: 'cc', prompt: 'the morning brief' });
    await settle();
    expect(r.reg.turnsInProgress()).toBe(0);
    r.reg.handOver();
    const inbox = r.reg.carriedInbox();
    expect(inbox[0]?.input.solo.map((b) => b.map((m) => m.content))).toEqual([['the morning brief']]);

    const next = rig();
    next.reg.restoreInbox(JSON.parse(JSON.stringify(inbox)) as typeof inbox);
    await settle();
    expect(next.prompts).toEqual(['the morning brief']);
  });

  it('hands a turn in progress over, and the next process carries it on once the platforms are up', async () => {
    const store = new ConversationStore(join(mkdtempSync(join(tmpdir(), 'drain-')), 'conversations.json'));
    const r = rig(undefined, store);
    await r.send('kept', 'a long job');
    await r.send('idle', 'hello');
    await r.finish('idle');
    r.midTurn.add('kept');
    const { handed, flushed } = r.reg.handOver();
    await flushed;
    const kept = handed.find((h) => h.conversationId.includes('kept'))!;
    expect(kept).toMatchObject({ inTurn: true, agentId: 'cc', agent: { hostId: 'h', childId: 'c', def: 'd', state: {} } });
    expect(kept.agent).not.toHaveProperty('flushed');
    expect(handed.find((h) => h.conversationId.includes('idle'))).not.toHaveProperty('inTurn');

    const next = rig(undefined, store);
    expect(next.reg.takeBack(JSON.parse(JSON.stringify(handed)) as typeof handed)).toBe(2);
    expect(next.reg.recoverInterruptedTurns()).toBe(0);
    expect(next.reg.resumeTakenOverTurns()).toBe(1);
    await settle();
    expect(next.prompts).toEqual(['<carried on>']);
  });

  it('does not carry on with the turn of one that was begun anew before the platforms were up', async () => {
    const store = new ConversationStore(join(mkdtempSync(join(tmpdir(), 'drain-')), 'conversations.json'));
    const r = rig(undefined, store);
    for (const c of ['anew', 'kept']) {
      await r.send(c, 'a long job');
      r.midTurn.add(c);
    }
    const { handed, flushed } = r.reg.handOver();
    await flushed;
    const next = rig(undefined, store);
    next.reg.takeBack(JSON.parse(JSON.stringify(handed)) as typeof handed);
    next.reg.resetConversation(next.reg.conversationAt('discord', { channel: 'anew' })!.key);
    expect(next.alive('anew')).toBe(false);
    expect([next.reg.recoverInterruptedTurns(), next.reg.resumeTakenOverTurns()]).toEqual([0, 1]);
    await settle();
    expect(next.prompts).toEqual(['<carried on>']);
    expect(next.alive('anew')).toBe(false);
  });

  it('ends an agent redefined meanwhile only once its turn and its subagents are done', async () => {
    const store = new ConversationStore(join(mkdtempSync(join(tmpdir(), 'drain-')), 'conversations.json'));
    const r = rig(undefined, store);
    for (const c of ['old', 'same']) {
      await r.send(c, 'a long job');
      r.midTurn.add(c);
    }
    const { handed, flushed } = r.reg.handOver();
    await flushed;

    const next = rig(undefined, store);
    next.outdated.add('old');
    const board = new BackgroundTaskBoard();
    next.tasks.set('old', board);
    board.apply({ kind: 'spawned', id: 'a1', name: 'worker', taskType: 'agent', description: 'worker', canStop: false }, 0);
    next.reg.takeBack(JSON.parse(JSON.stringify(handed)) as typeof handed);
    next.reg.resumeTakenOverTurns();
    await settle();
    await next.finish('old');
    await next.finish('same');
    expect([next.alive('old'), next.alive('same')]).toEqual([true, true]);

    board.apply({ kind: 'state', id: 'a1', state: 'completed' }, 1);
    await next.send('old', 'and now?');
    await next.finish('old');
    expect([next.alive('old'), next.alive('same')]).toEqual([false, true]);
  });

  it('ends one taken back for a turn of its own once that is over, though no task says so', async () => {
    const store = new ConversationStore(join(mkdtempSync(join(tmpdir(), 'drain-')), 'conversations.json'));
    const r = rig(undefined, store);
    await r.send('own', 'start a timer');
    await r.finish('own');
    r.survivors.add('own');
    await r.send('mid', 'a long job');
    r.midTurn.add('mid');
    const { handed, flushed } = r.reg.handOver();
    await flushed;

    const next = rig(undefined, store);
    for (const c of ['own', 'mid']) next.outdated.add(c);
    next.alone.add('own');
    vi.useFakeTimers();
    try {
      next.reg.takeBack(JSON.parse(JSON.stringify(handed)) as typeof handed);
      vi.advanceTimersByTime(RESPAWN_AFTER_BACKGROUND_MS);
      // Nor is a turn that waits to be taken over ended: the platforms may take that long to start.
      expect([next.alive('own'), next.alive('mid')]).toEqual([true, true]);
      next.alone.clear();
      vi.advanceTimersByTime(RESPAWN_AFTER_BACKGROUND_MS);
      expect([next.alive('own'), next.alive('mid')]).toEqual([false, true]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('picks a connect agent\'s cut-off turn up again by itself in a fresh process, with no Reconnect notice', async () => {
    // The fresh process has no lane in memory until a turn runs: looking only there fell back to the button.
    const store = new ConversationStore(join(mkdtempSync(join(tmpdir(), 'drain-')), 'conversations.json'));
    const r = rig(undefined, store, 'svc');
    await r.send('svc', 'a long job');
    expect(r.prompts).toEqual(['a long job']);

    const next = rig(undefined, store, 'svc');
    expect(next.reg.recoverInterruptedTurns()).toBe(1);
    await settle();
    expect(next.prompts).toEqual(['<carried on>']);
    expect(next.said('svc').join('\n')).not.toMatch(/restarted before this turn finished/);
  });

  it('still hands a message to the turn it is waiting for', async () => {
    const r = rig('joined');
    await r.send('busy', 'run the suite');
    r.reg.beginDrain();
    await r.send('busy', 'also check the docs');
    expect(r.steered).toEqual(['also check the docs']);
    expect(r.said('busy').join('\n')).not.toMatch(/Not sent/);
  });

  it('still stops a turn on /stop, which is how the wait is cut short from the chat', async () => {
    const r = rig();
    await r.send('busy', 'run the suite');
    r.reg.beginDrain();
    await r.send('busy', '/stop');
    expect(r.reg.turnsInProgress()).toBe(0);
  });
});
