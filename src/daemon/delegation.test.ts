import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseConfig, type Config } from '../config/schema.js';
import type { ConversationAddress } from '../core/conversation.js';
import type { AgentStatus, InboundMessage, TopicActivity } from '../types.js';
import type {
  ListChannelsResult,
  TaskActionResult,
  TaskAgentDetail,
  TaskAgentsResult,
  TaskListResult,
  TaskNewResult,
  TaskReadResult,
  TaskStatusResult,
} from '../ipc/protocol.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import { HistoryStore } from '../history/store.js';
import {
  BACKGROUND_HOLD_MS,
  BATCH_HOLD_MS,
  BATCH_WINDOW_MS,
  CARD_DELAY_MS,
  CARD_MAX_ENTRIES,
  CARD_SAID_CHARS,
  Delegation,
  PROPOSAL_GATHER_MS,
  type CarriedDelegation,
  type DelegationDeps,
  type TopicAt,
} from './delegation.js';
import { CARD_ITEM_CHARS, CARD_TOTAL_CHARS } from './delegation-surface.js';
import { execFileSync } from 'node:child_process';
import { localWorkspace } from './workspace.js';
import { WORKTREE_CLEANUP_AGE_MS } from './worktree-git.js';
import { TurnOutcomes } from './turn-outcomes.js';
import { TurnFailure } from './agent.js';
import type { LiveTurn } from './turn-progress.js';
import { jobInCommand } from './turn-runner.js';
import { UPDATE_SENDER } from './turn-senders.js';

/**
 * Sub-agents (delegation.ts): who may run the task commands and on what, the confirmation card every
 * start waits on, and the `[sub-agent updates]` card — gathered, and sent only to the conversation
 * that opened the topics. The registry and the platform are fakes: what openTask does to a real
 * conversation is ConversationRegistry's to test (delegation-registry.test.ts).
 *
 * `task-read` reads the real library, so the rig opens one in a temporary directory: the filters and
 * the turn records are SQL, and a fake that re-implemented them would test the fake.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempHistory(): HistoryStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-delegation-'));
  dirs.push(dir);
  return new HistoryStore(path.join(dir, 'history.db'));
}

/**
 * One turn of a sub-agent topic, filed the way a real one ends up in the library. Each call is a
 * minute later than the one before, so rows sort the way turns happened even when a test seeds
 * several turns into one topic.
 */
let seedClock = Date.UTC(2026, 10, 1, 9, 0);
function seedTurn(
  store: HistoryStore,
  key: string,
  rows: Array<{ role: 'user' | 'agent' | 'tool'; text: string }>,
  outcome: 'done' | 'refused' | 'failed' | 'stopped' | 'running' = 'done',
  detail = '',
  trigger: 'delegate' | 'background' = 'delegate'
): number {
  const at = seedClock;
  seedClock += 60_000;
  const sid = store.session({ key, platform: 'web', agent: 'cc', at })!;
  const turn = store.startTurn(sid, { agent: 'cc', generation: 0, trigger, at })!;
  rows.forEach((row, i) =>
    store.message(sid, { ts: at + i * 1_000, role: row.role, kind: 'subagent', text: row.text, turn })
  );
  if (outcome !== 'running') {
    store.endTurn(turn, { outcome, at: at + rows.length * 1_000, ...(detail ? { detail } : {}) });
  }
  return turn;
}

/** What an agent does by itself after its reply: one tool call, and `said` when it says something too. */
function seedBurst(store: HistoryStore, key: string, said?: string): number {
  const rows = [{ role: 'tool' as const, text: 'Bash: tail build.log' }, ...(said === undefined ? [] : [{ role: 'agent' as const, text: said }])];
  return seedTurn(store, key, rows, 'done', '', 'background');
}

const P = 'web#main#aaaaaaaa';
const keyOf = (a: ConversationAddress): string => `web#${a.channel}#${a.thread ?? ''}`;
const addrOf = (key: string): ConversationAddress => {
  const [, channel, thread] = key.split('#');
  return { channel: channel!, ...(thread ? { thread } : {}) };
};

function config(): Config {
  return parseConfig({
    platforms: { web: { type: 'webui', token: 't' }, tg: { type: 'telegram', token: 'x' } },
    hosts: { far: { ssh: 'u@far' }, near: { ssh: 'u@near' } },
    agents: [
      { id: 'oc2', harness: 'opencode', host: 'far' },
      { id: 'cc', harness: 'claude', host: 'near', model: 'opus' },
      { id: 'cx', harness: 'codex', host: 'near' },
      { id: 'local', harness: 'claude' },
    ],
    routing: { default: 'cc', pipeline: [] },
  });
}

function manualClock() {
  let now = 0;
  const timers: Array<{ at: number; fn: () => void; live: boolean }> = [];
  return {
    now: () => now,
    schedule(fn: () => void, ms: number) {
      const t = { at: now + ms, fn, live: true };
      timers.push(t);
      return () => {
        t.live = false;
      };
    },
    advance(ms: number) {
      now += ms;
      for (const t of timers) {
        if (!t.live || t.at > now) continue;
        t.live = false;
        t.fn();
      }
    },
  };
}

const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

function rig(
  opts: { answer?: string | null | 'manual'; failOpen?: string; failModel?: string; failOption?: string; noHistory?: boolean; noLane?: string } = {}
) {
  const clock = manualClock();
  const posted: Array<{ to: string; text: string; kind?: string }> = [];
  const parents = new Map<string, string>(); // child key → parent key
  const bound = new Map<string, string>([[P, 'cc']]);
  const activity = new Map<string, TopicActivity>();
  const progress = new Map<string, LiveTurn>();
  const status = new Map<string, AgentStatus>();
  const questions = new Map<string, string>();
  const failures = new Map<string, string>();
  const replies = new Map<string, string>();
  const asking = new Set<string>();
  const busy = new Set<string>();
  /** Topics whose background work is still going (DelegationDeps.waitingOnBackground). */
  const waiting = new Set<string>();
  /** Agents over their usage limit (TurnOutcomes' cooldown), as the registry reports them. */
  const cooling = new Set<string>();
  const calls: Array<[string, unknown]> = [];
  const cards: Array<{ text: string; labels: string[]; signal: AbortSignal; address: ConversationAddress; conversation: string }> = [];
  const pending: Array<{ text: string; labels: string[]; address: ConversationAddress; conversation: string; resolve: (v: string | null) => void }> = [];
  let threads = 0;
  let handResult: 'started' | 'joined' | 'queued' = 'started';
  const history = tempHistory();
  const platform = {
    capabilities: { thread: true },
    topics: {
      parentOf: (a: ConversationAddress) => {
        const p = parents.get(keyOf(a));
        return p ? addrOf(p) : undefined;
      },
      childrenOf: (a: ConversationAddress) =>
        [...parents.entries()].filter(([, p]) => p === keyOf(a)).map(([c]) => addrOf(c)),
    },
    sendMessage: async (a: ConversationAddress, text: string, o?: { kind?: string }) => {
      posted.push({ to: keyOf(a), text, ...(o?.kind ? { kind: o.kind } : {}) });
      return { address: a, messageId: 'm' };
    },
  } as unknown as PlatformAdapter;
  const telegram = { capabilities: { thread: true }, sendMessage: async () => ({ messageId: 'm' }) } as unknown as PlatformAdapter;

  const registry = {
    openTask: async (o: {
      parent: ConversationAddress;
      agentId: string;
      text: string;
      header: string;
      cwd?: string;
      title?: string;
      model?: string;
      options?: Record<string, string>;
    }) => {
      calls.push(['openTask', o]);
      if (o.agentId === opts.failOpen) throw new Error(`no directory ${o.cwd} on the machine`);
      if (o.model && o.model === opts.failModel) throw new Error(`could not set model "${o.model}": the harness refused it`);
      if (o.options?.account && o.options.account === opts.failOption) {
        throw new Error(`could not set account=${o.options.account}: that account's quota is used up`);
      }
      const key = `web#main#c${++threads}0000000`.slice(0, 17);
      parents.set(key, keyOf(o.parent));
      bound.set(key, o.agentId);
      // What openTask names the topic: the requested --title, else a name cut from the task text,
      // behind the `[agent] ` tag formatLaneTitle adds.
      return { key, address: addrOf(key), title: `[${o.agentId}] ${o.title ?? 'part'}` };
    },
    handTo: async (key: string, _p: string, _a: ConversationAddress, text: string, header: string, opts?: { queue?: boolean; forward?: unknown }) => {
      calls.push(['handTo', { key, text, header, ...(opts?.queue ? { queue: true } : {}), ...(opts?.forward ? { forward: opts.forward } : {}) }]);
      return handResult;
    },
    isBusy: (k: string) => busy.has(k),
    isAsking: (k: string) => asking.has(k),
    progressOf: (k: string) => progress.get(k),
    runningSince: (k: string) => (busy.has(k) ? 1_000 : undefined),
    statusOf: (k: string) => status.get(k),
    workdirChoices: (id: string) => ({ root: `/home/u/${id}`, dirs: [`/home/u/${id}/fleetherd`] }),
    listChannels: (): ListChannelsResult => ({
      channels: [...bound.keys()].map((k) => ({
        id: `web:main/${addrOf(k).thread}`,
        kind: 'topic' as const,
        platform: 'web',
        title: k === P ? 'Release' : `[${bound.get(k)}] part`,
        agent: bound.get(k) ?? '',
        lastAt: '',
        current: false,
      })),
      totalTopics: bound.size,
      limit: 200,
    }),
    conversationAt: (_p: string, a: ConversationAddress) => {
      const key = keyOf(a);
      return bound.has(key) ? { key, agent: bound.get(key)! } : { key };
    },
    laneFor: (k: string) =>
      k === opts.noLane ? undefined : { platformId: k.startsWith('tg#') ? 'tg' : 'web', address: addrOf(k) },
    activityOf: (k: string) => activity.get(k),
    replyOf: (k: string) => {
      if (activity.get(k)?.outcome?.kind !== 'done') return undefined;
      const text = replies.get(k);
      return text === undefined ? undefined : { text, total: text.length };
    },
    failureOf: (k: string) => {
      if (activity.get(k)?.outcome?.kind !== 'failed') return undefined;
      const text = failures.get(k);
      return text === undefined ? undefined : { text, total: text.length };
    },
    stopConversation: (k: string) => {
      calls.push(['stop', k]);
      return busy.has(k) ? ('running' as const) : ('idle' as const);
    },
    interruptConversation: (k: string) => {
      calls.push(['stop', k]);
      return { outcome: busy.has(k) ? ('running' as const) : ('idle' as const), kept: [] as InboundMessage[], dropped: [] as InboundMessage[] };
    },
    stopWithPending: (k: string) => {
      calls.push(['stop', k]);
      return { outcome: busy.has(k) ? ('running' as const) : ('idle' as const), calledOff: 0, transcripts: 0, kept: [], dropped: [] };
    },
    killConversation: (k: string) => {
      calls.push(['kill', k]);
      if (!bound.has(k)) return 'no-child' as const;
      return busy.has(k) ? ('running' as const) : ('idle' as const);
    },
    runScheduledPrompt: async (o: unknown) => {
      calls.push(['prompt', o]);
      return { kind: 'ran' };
    },
    workdirOf: () => '/home/u/workspace/fleetherd',
    boundAgentOf: (k: string) => bound.get(k),
    coolingDown: (agent: string) => cooling.has(agent),
    // The store's record, which knows a name written before the topic's first turn; `listChannels`
    // below is the fallback `titleOf` uses when there is none.
    conversationTitle: (k: string) => (k === P ? '[cc] Release' : bound.has(k) ? `[${bound.get(k)}] part` : undefined),
    scheduledChoices: async (agent: string, choice: { model?: string; options?: Record<string, string> }, from: string) => {
      calls.push(['choiceProblem', { agent, ...choice, from }]);
      if (choice.model === 'nope') return { ok: false, error: `unknown model "nope" for agent "${agent}"; choose one of: base-model, fast-model` };
      if (choice.options?.account === 'nobody') {
        return {
          ok: false,
          error: `"nobody" is not a choice for account on agent "${agent}"; choose one of: alice@example.com, bob@example.com (quota used up)`,
        };
      }
      // `Fast` is fast-model's display name, which the agent's list resolves to its id.
      return { ok: true, value: choice.model === 'Fast' ? { ...choice, model: 'fast-model' } : choice };
    },
    agentLists: async (agent: string) => {
      calls.push(['agentLists', agent]);
      if (agent === 'oc2') return { error: 'no answer in 45s' };
      return {
        models: { current: 'base-model', options: [{ value: 'base-model', name: 'Base' }, { value: 'fast-model', name: 'Fast' }] },
        settings: [
          {
            id: 'account',
            name: 'Account',
            current: 'alice@example.com',
            options: [
              { value: 'alice@example.com', name: 'Alice' },
              { value: 'bob@example.com', name: 'Bob', description: 'quota used up' },
            ],
          },
        ],
      };
    },
    runningOn: (agent: string) => [...busy].filter((k) => bound.get(k) === agent).length,
  };

  const deps: DelegationDeps = {
    config: config(),
    platforms: new Map([
      ['web', platform],
      ['tg', telegram],
    ]),
    registry: registry as unknown as DelegationDeps['registry'],
    clock,
    // A gateway without node:sqlite has no library at all (see DelegationDeps.history).
    ...(opts.noHistory ? {} : { history }),
    questionOf: (k: string) => questions.get(k),
    waitingOnBackground: ({ key }) => waiting.has(key),
    confirm: ({ text, labels, signal, address, conversation }) => {
      cards.push({ text, labels, signal, address, conversation });
      if (opts.answer === 'manual') {
        return new Promise<string | null>((resolve) => pending.push({ text, labels, address, conversation, resolve }));
      }
      return Promise.resolve(opts.answer === undefined ? (labels[0] ?? null) : opts.answer);
    },
  };
  return {
    d: new Delegation(deps),
    deps,
    registry,
    clock,
    posted,
    parents,
    bound,
    activity,
    progress,
    status,
    questions,
    failures,
    replies,
    asking,
    history,
    busy,
    waiting,
    cooling,
    calls,
    cards,
    pending,
    setHandResult: (v: 'started' | 'joined' | 'queued') => {
      handResult = v;
    },
  };
}

const task = (agent: string | undefined, text: string, extra: Record<string, unknown> = {}) => ({
  kind: 'task-new' as const,
  ...(agent ? { agent } : {}),
  text,
  ...extra,
});

/**
 * The record card among the messages posted to a topic. It is the only one that closes by naming
 * `/setting delegation`, which tells it apart from the answer a confirmed Start gets — that one has
 * the same first line and rows but no closing line.
 */
function recordCard(r: ReturnType<typeof rig>, to = P): { to: string; text: string; kind?: string } | undefined {
  return r.posted.filter((p) => p.to === to && p.text.includes('/setting delegation')).at(-1);
}

describe('Delegation: an iteration’s topics (security invariant 6)', () => {
  const MAIN = P;
  const WORKER = 'web#main#bbbbbbbb';
  const CHECKER = 'web#main#cccccccc';
  function iterationRig() {
    const r = rig({ answer: 'manual' });
    for (const [key, agent] of [[WORKER, 'cx'], [CHECKER, 'cc']] as const) {
      r.parents.set(key, MAIN);
      r.bound.set(key, agent);
    }
    const mine = new Set([MAIN, WORKER, CHECKER]);
    r.deps.iterating = (key) => mine.has(key);
    return r;
  }
  const opened = (r: ReturnType<typeof rig>) => r.calls.filter(([c]) => c === 'openTask');

  it('puts up the card under true/first for whatever they or anything under them propose, and starts at once when off', async () => {
    for (const confirm of [true, 'first'] as const) {
      const r = iterationRig();
      r.deps.config.delegation.confirm = confirm;
      const below = 'web#main#dddddddd';
      r.parents.set(below, MAIN);
      r.bound.set(below, 'cc');
      for (const from of [MAIN, WORKER, CHECKER, below]) {
        void r.d.handle(from, task('cx', 'do it'));
        await settle();
        r.clock.advance(PROPOSAL_GATHER_MS);
        await settle();
        expect(r.pending.map((p) => p.conversation), `${String(confirm)}:${from}`).toContain(from);
      }
      expect(opened(r), String(confirm)).toEqual([]);
    }

    // With the switch off, a merging iteration's agents (and topics under them) start sub-agents at once.
    const off = iterationRig();
    off.deps.config.delegation.confirm = false;
    const below = 'web#main#dddddddd';
    off.parents.set(below, MAIN);
    off.bound.set(below, 'cc');
    for (const from of [MAIN, WORKER, CHECKER, below]) {
      await off.d.handle(from, task('cx', 'do it'));
    }
    await settle();
    expect(off.pending).toEqual([]);
    expect(opened(off)).toHaveLength(4);
  });

  it('goes by the switch where the jobs are done in place, with SWITCH_DEPTH under first and no card under off', async () => {
    const r = iterationRig();
    r.deps.freeHand = () => true;
    r.deps.config.delegation.confirm = false;
    // The checker's topic is under the worker's.
    r.parents.set(CHECKER, WORKER);
    const [one, two] = ['web#main#dddddddd', 'web#main#eeeeeeee'];
    for (const [key, under] of [[one, CHECKER], [two, one]] as const) {
      r.parents.set(key, under);
      r.bound.set(key, 'cc');
    }
    for (const from of [WORKER, CHECKER, one, two]) await r.d.handle(from, task('cx', 'do it'));
    await settle();
    expect(opened(r)).toHaveLength(4);
    expect(r.pending).toEqual([]);
    // Under first, two topics below an iteration agent still puts up the card.
    r.deps.config.delegation.confirm = 'first';
    void r.d.handle(two, task('cx', 'do it'));
    await settle();
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    expect(r.pending.map((p) => p.conversation)).toEqual([two]);
    // With the switch on, they are asked like any other.
    r.deps.config.delegation.confirm = true;
    void r.d.handle(WORKER, task('cx', 'do it'));
    await settle();
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    expect(r.pending.map((p) => p.conversation)).toContain(WORKER);
  });

  it('keeps the main agent off the worker and the checker: neither listed nor written to, read or stopped', async () => {
    const r = iterationRig();
    expect(((await r.d.handle(MAIN, { kind: 'task-list' })) as TaskListResult).tasks).toEqual([]);
    for (const topic of ['web:main/bbbbbbbb', 'cccccccc']) {
      for (const action of [
        { kind: 'task-send', topic, text: 'pass it' },
        { kind: 'task-read', topic },
        { kind: 'task-status', topic },
        { kind: 'task-stop', topic },
      ] as const) {
        await expect(r.d.handle(MAIN, action), action.kind).rejects.toThrow('only through `fleetherd iterate next`');
      }
    }
    expect(r.calls).toEqual([]);
  });

  it('keeps the worker off its own checker, whose topic hangs under its own', async () => {
    const r = iterationRig();
    r.parents.set(CHECKER, WORKER);
    expect(((await r.d.handle(WORKER, { kind: 'task-list' })) as TaskListResult).tasks).toEqual([]);
    for (const action of [{ kind: 'task-send', topic: 'cccccccc', text: 'pass it' }, { kind: 'task-read', topic: 'cccccccc' }, { kind: 'task-stop', topic: 'cccccccc' }] as const) {
      await expect(r.d.handle(WORKER, action), action.kind).rejects.toThrow('only through `fleetherd iterate next`');
    }
    expect(r.d.stopOpened(WORKER as never)).toBe(0);
    expect(r.calls).toEqual([]);
  });

  it('sends the main agent no card about the other two, whatever woke them', () => {
    const r = iterationRig();
    for (const id of [WORKER, CHECKER]) {
      r.d.carryOn(id);
      r.d.personWrote(id, { text: 'do it another way', attachments: [] });
      r.activity.set(id, { outcome: { kind: 'done', at: 5, line: 'the build is through' } });
      r.d.childChanged(id);
    }
    r.clock.advance(CARD_DELAY_MS);
    expect(r.calls.filter(([c]) => c === 'prompt')).toEqual([]);
  });

  it('stops only the main agent on /stop there, and all three when the person ends the whole tree', () => {
    const r = iterationRig();
    r.busy.add(WORKER);
    expect(r.d.stopOpened(MAIN)).toBe(0);
    expect(r.d.hasActiveSubAgents(MAIN)).toBe(false);
    expect(r.calls).toEqual([]);
    expect(r.d.endTopic(MAIN).map((t) => t.topic).sort()).toEqual(['aaaaaaaa', 'bbbbbbbb', 'cccccccc']);
  });
});

describe('Delegation: where the commands run', () => {
  it('answers task-agents <id> with that agent in full: its row, how busy it is, and what a fresh session offers', async () => {
    const r = rig();
    r.bound.set('web#main#c1000000', 'cx');
    r.busy.add('web#main#c1000000');
    r.cooling.add('cx');
    r.deps.config.agents.find((a) => a.id === 'cx')!.permissions = 'ask';
    const res = (await r.d.handle(P, { kind: 'task-agents', agent: 'cx' })) as TaskAgentDetail;
    expect(r.calls.filter(([c]) => c === 'agentLists')).toEqual([['agentLists', 'cx']]);
    // cx runs on near, like the asking conversation's cc.
    expect(res.agent).toMatchObject({ id: 'cx', where: 'near', here: true, permissions: 'ask', running: 1, cooling: true, dirs: ['fleetherd'] });
    expect(res.models).toEqual([
      { value: 'base-model', name: 'Base', default: true },
      { value: 'fast-model', name: 'Fast', default: false },
    ]);
    expect(res.settings).toEqual([
      { id: 'account', label: 'Account', value: 'alice@example.com', name: 'Alice', note: '', default: true },
      { id: 'account', label: 'Account', value: 'bob@example.com', name: 'Bob', note: 'quota used up', default: false },
    ]);
    expect(res.error).toBeUndefined();
  });

  it('says why an agent’s lists are empty, and refuses an agent that is not configured before asking anyone', async () => {
    const r = rig();
    const res = (await r.d.handle(P, { kind: 'task-agents', agent: 'oc2' })) as TaskAgentDetail;
    expect(res).toMatchObject({ agent: { id: 'oc2', here: false, running: 0, cooling: false }, models: [], settings: [], error: 'no answer in 45s' });
    await expect(r.d.handle(P, { kind: 'task-agents', agent: 'zz' })).rejects.toThrow(/no agent "zz"; task-agents lists them: oc2, cc, cx, local/);
    expect(r.calls.filter(([c, a]) => c === 'agentLists' && a === 'zz')).toEqual([]);
    // The list itself still asks nobody.
    await r.d.handle(P, { kind: 'task-agents' });
    expect(r.calls.filter(([c]) => c === 'agentLists')).toHaveLength(1);
    // An external caller is on no machine of the gateway's.
    expect((await r.d.externalAgent('cc')).agent.here).toBe(false);
  });

  it('refuses a call from no conversation, and a platform that cannot nest topics', async () => {
    const r = rig();
    await expect(r.d.handle(undefined, { kind: 'task-agents' })).rejects.toThrow(/from a conversation's own turn/);
    await expect(r.d.handle('tg#1#2', { kind: 'task-agents' })).rejects.toThrow(/only the web UI can show.*telegram/);
  });

  it('lists the agent answering this conversation first, then the rest of its machine', async () => {
    const r = rig();
    // The conversation is answered by cx, not by the config's first agent: cx leads the list.
    r.bound.set(P, 'cx');
    const res = (await r.d.handle(P, { kind: 'task-agents' })) as TaskAgentsResult;
    expect(res.agents.map((a) => [a.id, a.where, a.here])).toEqual([
      ['cx', 'near', true],
      ['cc', 'near', true],
      ['oc2', 'far', false],
      ['local', 'gateway', false],
    ]);
    expect(res.agents[0]!.dirs).toEqual(['fleetherd']);
  });
});

describe('Delegation: proposing, and the card every start waits on', () => {
  it('gathers back-to-back task-new calls onto one card and starts nothing before it is answered', async () => {
    const r = rig({ answer: null });
    const first = (await r.d.handle(P, task('cc', 'Fix the bump workflow'))) as { item: number };
    const second = (await r.d.handle(P, task('oc2', 'Check the arm64 build', { cwd: 'fleetherd', title: 'arm64' }))) as { item: number };
    expect([first.item, second.item]).toEqual([1, 2]);
    expect(r.cards).toEqual([]);
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    expect(r.cards).toHaveLength(1);
    expect(r.cards[0]!.labels).toEqual(['Start all 2', 'Cancel']);
    expect(r.cards[0]!.text).toMatch(/cc wants to start 2 sub-agents/);
    expect(r.cards[0]!.text).toContain('1. **cc** @ near');
    expect(r.cards[0]!.text).toContain('2. **oc2** @ far · `fleetherd` — arm64');
    expect(r.cards[0]!.text).toContain('> Check the arm64 build');
    expect(r.calls.filter(([c]) => c === 'openTask')).toEqual([]);
  });

  it('starts every sub-task once confirmed, nested under the asking topic, and says where they went', async () => {
    const r = rig();
    await r.d.handle(P, task('cc', 'Fix the bump workflow'));
    await r.d.handle(P, task('cx', 'Review the fix'));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();
    const opened = r.calls.filter(([c]) => c === 'openTask').map(([, o]) => o as { parent: ConversationAddress; agentId: string; header: string });
    expect(opened.map((o) => [o.agentId, keyOf(o.parent)])).toEqual([
      ['cc', P],
      ['cx', P],
    ]);
    expect(opened[0]!.header).toBe('**↳ From [Release](?t=aaaaaaaa)**');
    // The answer to Start is the record card's layout: names first, in bold, one row per part.
    const said = r.posted.find((p) => p.to === P && p.text.includes('2 sub-agents'))!;
    // The asker is one of the names, so "started by cc" is left off.
    expect(said.text.split('\n')[0]).toBe('**cc, cx** — 2 sub-agents, each in a topic of its own under this one:');
    expect(said.text).toContain('- **cc** @ near · [part](?t=c1000000) · web:main/c1000000');
    expect(said.text).toContain('- **cx** @ near · [part](?t=c2000000) · web:main/c2000000');
    // The confirmed card's answer is a dispatch: the web UI marks it as a hand-off.
    expect(said.kind).toBe('dispatch');
  });

  it('proposes and starts a model given by its display name under the id it names', async () => {
    const r = rig();
    await r.d.handle(P, task('cx', 'Review the fix', { model: 'Fast' }));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();
    expect(r.cards[0]!.text).toContain('model `fast-model`');
    expect(r.calls.find(([c]) => c === 'openTask')?.[1]).toMatchObject({ agentId: 'cx', model: 'fast-model' });
  });

  it('defaults to the bound agent and shows a validated model on the proposal and started cards', async () => {
    const r = rig();
    r.bound.set(P, 'cx');
    await r.d.handle(P, task(undefined, 'Review the fix', { model: 'fast-model' }));
    expect(r.calls.find(([c]) => c === 'choiceProblem')?.[1]).toEqual({ agent: 'cx', model: 'fast-model', from: P });
    expect(r.calls.filter(([c]) => c === 'openTask')).toEqual([]);

    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();
    expect(r.cards[0]!.text).toContain('1. **cx** · model `fast-model` @ near');
    expect(r.calls.find(([c]) => c === 'openTask')?.[1]).toMatchObject({ agentId: 'cx', model: 'fast-model' });
    // One part, and the asker is the agent itself: the name is on the first line once, the row
    // leaves it out, and "started by cx" would stutter.
    const said = r.posted.find((p) => p.to === P && p.text.includes('— a sub-agent, in a topic of its own'))!;
    expect(said.text.split('\n')[0]).toBe('**cx** — a sub-agent, in a topic of its own under this one:');
    expect(said.text).toContain('- [part](?t=c1000000) · model `fast-model` @ near · web:main/c1000000');
  });

  it('refuses a model outside the agent’s list before either confirmation path starts anything', async () => {
    for (const confirm of [true, false]) {
      const r = rig();
      r.deps.config.delegation.confirm = confirm;
      await expect(r.d.handle(P, task('cc', 'x', { model: 'nope' }))).rejects.toThrow(
        /unknown model "nope" for agent "cc"; choose one of: base-model, fast-model/
      );
      r.clock.advance(PROPOSAL_GATHER_MS);
      await settle();
      expect(r.cards).toEqual([]);
      expect(r.calls.filter(([c]) => c === 'openTask')).toEqual([]);
    }
  });

  it('checks --model and --option in one probe, and shows the settings after the model on both cards', async () => {
    const r = rig();
    r.bound.set(P, 'cx');
    const options = { account: 'alice@example.com', region: 'eu' };
    await r.d.handle(P, task(undefined, 'Review the fix', { model: 'fast-model', options }));
    expect(r.calls.filter(([c]) => c === 'choiceProblem')).toEqual([
      ['choiceProblem', { agent: 'cx', model: 'fast-model', options, from: P }],
    ]);

    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();
    expect(r.cards[0]!.text).toContain('1. **cx** · model `fast-model` @ near · `account=alice@example.com` · `region=eu`');
    expect(r.calls.find(([c]) => c === 'openTask')?.[1]).toMatchObject({ agentId: 'cx', model: 'fast-model', options });
    const said = r.posted.find((p) => p.to === P && p.text.includes('— a sub-agent, in a topic of its own'))!;
    expect(said.text).toContain(
      '- [part](?t=c1000000) · model `fast-model` @ near · `account=alice@example.com` · `region=eu` · web:main/c1000000'
    );
  });

  it('refuses a setting the agent does not offer before either confirmation path starts anything', async () => {
    for (const confirm of [true, false]) {
      const r = rig();
      r.deps.config.delegation.confirm = confirm;
      await expect(r.d.handle(P, task('cc', 'x', { options: { account: 'nobody' } }))).rejects.toThrow(
        /"nobody" is not a choice for account on agent "cc"; choose one of: alice@example.com, bob@example.com \(quota used up\)/
      );
      r.clock.advance(PROPOSAL_GATHER_MS);
      await settle();
      expect(r.cards).toEqual([]);
      expect(r.calls.filter(([c]) => c === 'openTask')).toEqual([]);
    }
  });

  it('reports a setting the agent refuses at start as a sub-task that could not start', async () => {
    const r = rig({ failOption: 'bob@example.com' });
    r.deps.config.delegation.confirm = false;
    const res = (await r.d.handle(P, task('cx', 'x', { options: { account: 'bob@example.com' } }))) as TaskNewResult;
    expect(res.result).toContain("could not set account=bob@example.com: that account's quota is used up");
    expect(res.result).not.toContain('running now');
  });

  it('does not probe the model list when --model is absent', async () => {
    const r = rig({ answer: null });
    await r.d.handle(P, task(undefined, 'x'));
    expect(r.calls.filter(([c]) => c === 'choiceProblem')).toEqual([]);
  });

  it('refuses to guess when neither --agent nor a bound agent names one', async () => {
    const r = rig();
    r.bound.delete(P);
    await expect(r.d.handle(P, task(undefined, 'x'))).rejects.toThrow(/give task-new --agent <id>/);
  });

  it('reports a model the harness refuses at start as a sub-task that could not start, on both paths', async () => {
    for (const confirm of [true, false]) {
      const r = rig({ failModel: 'fast-model' });
      r.deps.config.delegation.confirm = confirm;
      const res = (await r.d.handle(P, task('cx', 'Review the fix', { model: 'fast-model' }))) as TaskNewResult;
      r.clock.advance(PROPOSAL_GATHER_MS);
      await settle();
      await settle();
      const said = r.posted.find((p) => p.to === P && /could not start/i.test(p.text))!;
      expect(said.text).toContain('- 1. cx: could not set model "fast-model": the harness refused it');
      expect(said.text).not.toMatch(/Started \d|sub-agent started by/);
      // The asking agent learns it with the reason, so it can propose again without --model or another one.
      // Confirmed later, it is told in an update; started at once, task-new's own answer says it.
      if (confirm) {
        const prompt = r.calls.find(([c]) => c === 'prompt')![1] as { prompt: string };
        expect(prompt.prompt).toMatch(/^\[sub-agent updates\] 1 of 1 could not be started:\n- 1\. cx: could not set model/);
      } else {
        expect(res.result).toContain('could not set model "fast-model"');
        expect(res.result).not.toContain('running now');
      }
    }
  });

  it('opens nothing when the card is cancelled', async () => {
    const r = rig({ answer: 'Cancel' });
    await r.d.handle(P, task('cc', 'x'));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    expect(r.cards[0]!.labels).toEqual(['Start it', 'Cancel']);
    expect(r.calls.filter(([c]) => c === 'openTask')).toEqual([]);
  });

  it('adds a later proposal to the card already on screen, so Start covers both', async () => {
    const r = rig();
    const releases: Array<(v: string | null) => void> = [];
    const d = new Delegation({
      ...(r.d as unknown as { deps: DelegationDeps }).deps,
      confirm: ({ text, labels, signal, address, conversation }) => {
        r.cards.push({ text, labels, signal, address, conversation });
        return new Promise((res) => {
          releases.push(res);
          signal.addEventListener('abort', () => res(null));
        });
      },
    });
    await d.handle(P, task('cc', 'first'));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    expect(r.cards).toHaveLength(1);
    // The second call arrives long after the first card went up — the case that used to make a
    // second card and drop the first. It now re-renders the card with both items on it.
    await d.handle(P, task('cx', 'second'));
    await settle();
    expect(r.cards.map((c) => c.signal.aborted)).toEqual([true, false]);
    expect(r.cards[1]!.labels).toEqual(['Start all 2', 'Cancel']);
    expect(r.cards[1]!.text).toContain('1. **cc**');
    expect(r.cards[1]!.text).toContain('2. **cx**');
    releases[1]!('Start all 2');
    await settle();
    await settle();
    expect(r.calls.filter(([c]) => c === 'openTask').map(([, o]) => (o as { text: string }).text)).toEqual(['first', 'second']);
  });

  it('drops the card when the person writes instead, so the re-proposal starts a fresh one', async () => {
    const r = rig();
    const releases: Array<(v: string | null) => void> = [];
    const d = new Delegation({
      ...(r.d as unknown as { deps: DelegationDeps }).deps,
      confirm: ({ text, labels, signal, address, conversation }) => {
        r.cards.push({ text, labels, signal, address, conversation });
        return new Promise((res) => {
          releases.push(res);
          signal.addEventListener('abort', () => res(null));
        });
      },
    });
    await d.handle(P, task('cc', 'first'));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    // "use cx instead" — the agent is about to read it and propose again.
    d.personSpoke(P);
    await settle();
    expect(r.cards[0]!.signal.aborted).toBe(true);
    await d.handle(P, task('cx', 'second'));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    expect(r.cards).toHaveLength(2);
    expect(r.cards[1]!.labels).toEqual(['Start it', 'Cancel']);
    expect(r.cards[1]!.text).toContain('cx');
    expect(r.cards[1]!.text).not.toContain('first');
    releases[1]!('Start it');
    await settle();
    await settle();
    expect(r.calls.filter(([c]) => c === 'openTask').map(([, o]) => (o as { text: string }).text)).toEqual(['second']);
  });

  it('refuses an agent that is not configured at once', async () => {
    const r = rig();
    await expect(r.d.handle(P, task('zz', 'x'))).rejects.toThrow(/no agent "zz".*oc2, cc, cx, local/);
  });

  it("hands a private agent's work only to private agents, worker and reviewer alike", async () => {
    const r = rig();
    const def = (id: string) => r.deps.config.agents.find((a) => a.id === id)!;
    def('cc').private = true;
    await expect(r.d.handle(P, task('cx', 'x'))).rejects.toThrow(/cc is a private agent, so a sub-task goes to a private agent too: "cx" is not/);
    def('cx').private = true;
    await expect(r.d.handle(P, task('cx', 'x', { reviewBy: 'local', review: 'end with `fleetherd task-verdict pass`' }))).rejects.toThrow(
      /so its review goes to a private agent too: "local" is not/
    );
    await expect(r.d.handle(P, task('cx', 'x'))).resolves.toBeDefined();
    // A conversation that is not private hands work to anyone, private agents included.
    def('cc').private = undefined;
    await expect(r.d.handle(P, task('cx', 'y'))).resolves.toBeDefined();
  });

  it('says which could not start, and tells the asking agent', async () => {
    const r = rig({ failOpen: 'cx' });
    await r.d.handle(P, task('cc', 'a'));
    await r.d.handle(P, task('cx', 'b', { cwd: 'nowhere' }));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();
    const said = r.posted.find((p) => p.to === P && p.text.includes('Could not start 1:'))!;
    expect(said.text.split('\n')[0]).toBe('**cc** — a sub-agent, in a topic of its own under this one:');
    expect(said.text).toMatch(/Could not start 1:\n- 2\. cx: no directory nowhere/);
    expect(said.kind).toBe('dispatch');
    const prompt = r.calls.find(([c]) => c === 'prompt')![1] as { prompt: string; user: string };
    expect(prompt.prompt).toMatch(/^\[sub-agent updates\] 1 of 2 could not be started/);
    expect(prompt.user).toBe(UPDATE_SENDER);
  });
});

describe('Delegation: with confirmation off', () => {
  it('still waits for Start when the switch is on, which is the default', async () => {
    const r = rig();
    expect(r.deps.config.delegation.confirm).toBe(true);
    await r.d.handle(P, task('cc', 'x'));
    expect(r.calls.filter(([c]) => c === 'openTask')).toEqual([]);
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    expect(r.cards).toHaveLength(1);
    expect(r.cards[0]!.labels).toEqual(['Start it', 'Cancel']);
  });

  it('opens the sub-task before task-new returns, and says it is running', async () => {
    const r = rig();
    r.deps.config.delegation.confirm = false;
    const res = (await r.d.handle(P, task('cc', 'Fix the bump workflow', { title: 'bump' }))) as TaskNewResult;
    // Nothing to tap: the confirmation is not asked at all.
    expect(r.cards).toEqual([]);
    expect(r.calls.filter(([c]) => c === 'openTask')).toHaveLength(1);
    expect(res.result).toContain('running now');
    expect(res.result).not.toMatch(/confirm|until they|wait/i);
  });

  it('starts the bound agent with the requested model and shows it on the record card', async () => {
    const r = rig();
    r.deps.config.delegation.confirm = false;
    const res = (await r.d.handle(P, task(undefined, 'Fix the bump workflow', { model: 'fast-model' }))) as TaskNewResult;
    expect(res.result).toContain('running now');
    expect(r.calls.find(([c]) => c === 'choiceProblem')?.[1]).toEqual({ agent: 'cc', model: 'fast-model', from: P });
    expect(r.calls.find(([c]) => c === 'openTask')?.[1]).toMatchObject({ agentId: 'cc', model: 'fast-model' });

    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    const card = recordCard(r)!;
    expect(card.text.split('\n')[0]).toBe('**cc** — a sub-agent, in a topic of its own under this one:');
    expect(card.text).toContain('- [part](?t=c1000000) · model `fast-model` @ near · web:main/c1000000');
  });

  it('posts a card listing what started and where, with no Start to tap', async () => {
    const r = rig();
    r.deps.config.delegation.confirm = false;
    await r.d.handle(P, task('cc', 'Fix the bump workflow'));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    const card = recordCard(r)!;
    expect(card).toBeDefined();
    expect(card.kind).toBe('dispatch'); // a dispatch bubble, not a folded tool card
    expect(card.text).toContain('**cc** — a sub-agent, in a topic of its own under this one:');
    expect(card.text).toContain('- [part](?t=c1000000) @ near · web:main/c1000000');
    expect(card.text).toContain('/setting delegation on');
  });

  it('names each part’s settings on the record card, after its model and before its topic', async () => {
    const r = rig();
    r.deps.config.delegation.confirm = false;
    await r.d.handle(P, task('cc', 'One', { options: { account: 'alice@example.com' } }));
    await r.d.handle(P, task('oc2', 'Two', { model: 'fast-model', options: { account: 'bob@example.com' } }));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    const rows = recordCard(r)!.text.split('\n').filter((l) => l.startsWith('- '));
    expect(rows).toEqual([
      '- **cc** @ near · `account=alice@example.com` · [part](?t=c1000000) · web:main/c1000000',
      '- **oc2** · model `fast-model` @ far · `account=bob@example.com` · [part](?t=c2000000) · web:main/c2000000',
    ]);
  });

  it('opens with the sub-agent’s name first and bold, and leaves it out of a lone row', async () => {
    const r = rig();
    r.deps.config.delegation.confirm = false;
    await r.d.handle(P, task('oc2', 'Check the arm64 build', { cwd: 'fleetherd', title: 'arm64', model: 'fast-model' }));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    const card = recordCard(r)!;
    const [head, row] = card.text.split('\n');
    expect(head).toBe('**oc2** — a sub-agent started by cc, in a topic of its own under this one:');
    expect(row).toBe('- [arm64](?t=c1000000) · model `fast-model` @ far · `fleetherd` · web:main/c1000000');
  });

  it('does not repeat a machine the agent’s own name already carries', async () => {
    const r = rig();
    r.deps.config.delegation.confirm = false;
    // A host names its own agents `<id>@<host>` (daemon/pods.ts): `cbc@far` already says `far`.
    r.deps.config.agents.push({ ...r.deps.config.agents[0]!, id: 'cbc@far', host: 'far' });
    await r.d.handle(P, task('cbc@far', 'x'));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    const row = recordCard(r)!.text.split('\n')[1];
    expect(row).toBe('- [part](?t=c1000000) · web:main/c1000000');
  });

  it('names every agent on the first line of a burst, and again where each row begins', async () => {
    const r = rig();
    r.deps.config.delegation.confirm = false;
    await r.d.handle(P, task('cc', 'a'));
    await r.d.handle(P, task('oc2', 'b', { cwd: 'fleetherd' }));
    await r.d.handle(P, task('cc', 'c'));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    const card = recordCard(r)!;
    expect(card.text.split('\n')[0]).toBe(
      '**cc, oc2** — 3 sub-agents, each in a topic of its own under this one:'
    );
    // One row per part, in the order they were proposed; two went to the same agent.
    const rows = card.text.split('\n').filter((l) => l.startsWith('- '));
    expect(rows[0]).toContain('- **cc** @ near · [part]');
    expect(rows[1]).toContain('- **oc2** @ far · [part]');
    expect(rows[2]).toContain('- **cc** @ near · [part]');
  });

  it('gathers a burst into one card, and the person writing does not drop it', async () => {
    const r = rig();
    r.deps.config.delegation.confirm = false;
    await r.d.handle(P, task('cc', 'a'));
    await r.d.handle(P, task('cx', 'b'));
    // Already running: a message from the person is their next turn, not a reason to lose the record.
    r.d.personSpoke(P);
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    const cards = r.posted.filter((p) => p.to === P && p.text.includes('2 sub-agents'));
    expect(cards).toHaveLength(1);
    expect(cards[0]!.text).toContain('**cc** @ near');
    expect(cards[0]!.text).toContain('**cx** @ near');
    expect(r.calls.filter(([c]) => c === 'openTask')).toHaveLength(2);
  });

  it('says a sub-task could not start instead of claiming it is running', async () => {
    const r = rig({ failOpen: 'cx' });
    r.deps.config.delegation.confirm = false;
    const res = (await r.d.handle(P, task('cx', 'b', { cwd: 'nowhere' }))) as TaskNewResult;
    expect(res.result).toContain('Could not start');
    expect(res.result).not.toContain('running now');
    expect(res.result).not.toContain('The person sees a card');
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    const card = r.posted.find((p) => p.text.includes('could not start the sub-agent'))!;
    expect(card.text).toContain('no directory nowhere');
  });

  it('starts at once at every depth when confirmation is off, and still asks two levels down under true', async () => {
    const r = rig();
    r.deps.config.delegation.confirm = false;
    const child = 'web#main#d0000000';
    r.parents.set(child, P); // the platform says this topic was opened under the person's topic
    r.bound.set(child, 'cc');
    const started = (await r.d.handle(child, task('cx', 'write it'))) as TaskNewResult;
    expect(started.result).toContain('running now');
    expect(r.calls.filter(([c]) => c === 'openTask')).toHaveLength(1);

    // A part of a part: when confirmation is off, it starts at once and posts a record card.
    const grandchild = 'web#main#e0000000';
    r.parents.set(grandchild, child);
    r.bound.set(grandchild, 'cx');
    const deep = (await r.d.handle(grandchild, task('cc', 'dig deeper'))) as TaskNewResult;
    expect(deep.result).toContain('running now');
    expect(r.calls.filter(([c]) => c === 'openTask')).toHaveLength(2);
    expect(r.cards).toHaveLength(0);
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    expect(r.posted.some((p) => p.to === grandchild && p.text.includes('started by cx'))).toBe(true);

    // With confirmation on, two levels down still waits on the card.
    r.deps.config.delegation.confirm = true;
    const asked = (await r.d.handle(grandchild, task('cc', 'still asks'))) as TaskNewResult;
    expect(r.calls.filter(([c]) => c === 'openTask')).toHaveLength(2);
    expect(asked.result).toContain('Nothing starts until they confirm');
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    expect(r.cards).toHaveLength(1);
    expect(r.cards[0]!.labels).toEqual(['Start it', 'Cancel']);
    expect(r.cards[0]!.conversation).toBe(grandchild);
  });
});

describe('Delegation: a plugin grant asked for inside a conversation goes as a sub-task would (invariant 6)', () => {
  it('asks under true every time, even once the person approved the same agents', () => {
    const r = rig();
    r.deps.config.delegation.confirm = true;
    expect(r.d.grantStartsAtOnce(P, ['cc'])).toBe(false);
    r.d.grantConfirmed(P, ['cc']);
    expect(r.d.grantStartsAtOnce(P, ['cc'])).toBe(false);
    expect(r.d.grantStartsAtOnce(P, [])).toBe(false);
  });

  it('goes at once under false, two levels down too', () => {
    const r = rig();
    r.deps.config.delegation.confirm = false;
    expect(r.d.grantStartsAtOnce(P, ['cc', 'cx'])).toBe(true);
    const child = 'web#main#d0000000';
    const grandchild = 'web#main#e0000000';
    r.parents.set(child, P);
    r.parents.set(grandchild, child);
    expect(r.d.grantStartsAtOnce(grandchild, ['cc'])).toBe(true);
  });

  it("under 'first' asks until the person approved every agent in this tree, by a grant's card or a Start", async () => {
    const r = rig();
    r.deps.config.delegation.confirm = 'first';
    expect(r.d.grantStartsAtOnce(P, ['cc'])).toBe(false);
    r.d.grantConfirmed(P, ['cc']);
    expect(r.d.grantStartsAtOnce(P, ['cc'])).toBe(true);
    expect(r.d.grantStartsAtOnce(P, ['cc', 'cx'])).toBe(false);

    // The same record a sub-task's Start makes: approved for a grant, the sub-task starts at once.
    const res = (await r.d.handle(P, task('cc', 'after the grant'))) as TaskNewResult;
    expect(res.result).toContain('running now');
    // And the other way round: cx tapped on a sub-task card, its grant goes without one.
    await r.d.handle(P, task('cx', 'tap me'));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();
    expect(r.d.grantStartsAtOnce(P, ['cc', 'cx'])).toBe(true);

    // Under it, the tree's record holds; another conversation asks for itself.
    const child = 'web#main#d0000000';
    r.parents.set(child, P);
    expect(r.d.grantStartsAtOnce(child, ['cc'])).toBe(true);
    expect(r.d.grantStartsAtOnce('web#main#b0000000', ['cc'])).toBe(false);
    // Two levels down it asks whatever was approved.
    const grandchild = 'web#main#e0000000';
    r.parents.set(grandchild, child);
    expect(r.d.grantStartsAtOnce(grandchild, ['cc'])).toBe(false);
    // A change of tier forgets it.
    r.d.forgetConfirmations();
    expect(r.d.grantStartsAtOnce(P, ['cc'])).toBe(false);
  });

  it('asks for a conversation it cannot find', () => {
    const r = rig({ noLane: P });
    r.deps.config.delegation.confirm = false;
    expect(r.d.grantStartsAtOnce(P, ['cc'])).toBe(false);
  });
});

describe('Delegation: confirming each agent only the first time', () => {
  it('asks once in a conversation, then starts that agent at once and posts the record card', async () => {
    const r = rig();
    r.deps.config.delegation.confirm = 'first';
    await r.d.handle(P, task('cc', 'first'));
    expect(r.calls.filter(([c]) => c === 'openTask')).toEqual([]);
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();
    expect(r.cards).toHaveLength(1);
    expect(r.calls.filter(([c]) => c === 'openTask')).toHaveLength(1);

    // The same agent, now confirmed here: no second card, it starts before task-new returns.
    const res = (await r.d.handle(P, task('cc', 'second'))) as TaskNewResult;
    expect(r.cards).toHaveLength(1);
    expect(r.calls.filter(([c]) => c === 'openTask')).toHaveLength(2);
    expect(r.calls.filter(([c]) => c === 'openTask').at(-1)![1]).toMatchObject({ text: 'second' });
    expect(res.result).toContain('running now');
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    const card = recordCard(r)!;
    expect(card.text).toContain('once per agent in each conversation');
    expect(card.text).toContain('/setting delegation on');
  });

  it('still asks for a different agent, and asks the same agent again in another conversation', async () => {
    const r = rig();
    r.deps.config.delegation.confirm = 'first';
    await r.d.handle(P, task('cc', 'first'));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();

    await r.d.handle(P, task('cx', 'other agent'));
    // A different agent is not confirmed here: it goes on a card rather than starting.
    expect(r.calls.filter(([c]) => c === 'openTask').map(([, o]) => (o as { agentId: string }).agentId)).toEqual(['cc']);
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    expect(r.cards).toHaveLength(2);
    expect(r.cards[1]!.text).toContain('cx');

    // Another conversation has its own memory: cc is new there, so it asks.
    const other = 'web#main#b0000000';
    r.bound.set(other, 'cc');
    await r.d.handle(other, task('cc', 'somewhere else'));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    expect(r.cards).toHaveLength(3);
    expect(r.cards[2]!.text).toContain('somewhere else');
  });

  it('starts the confirmed agents of a mixed batch and puts only the new ones on the card', async () => {
    const r = rig();
    r.deps.config.delegation.confirm = 'first';
    await r.d.handle(P, task('cc', 'first'));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();

    const started = (await r.d.handle(P, task('cc', 'again'))) as TaskNewResult;
    await r.d.handle(P, task('cx', 'new one'));
    expect(started.result).toContain('running now');
    expect(r.calls.filter(([c]) => c === 'openTask')).toHaveLength(2);
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    expect(r.cards).toHaveLength(2);
    expect(r.cards[1]!.text).toContain('cx');
    expect(r.cards[1]!.text).not.toContain('again');
  });

  it('remembers nothing when the card is cancelled', async () => {
    const r = rig({ answer: 'Cancel' });
    r.deps.config.delegation.confirm = 'first';
    await r.d.handle(P, task('cc', 'first'));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    expect(r.cards).toHaveLength(1);
    expect(r.calls.filter(([c]) => c === 'openTask')).toEqual([]);

    // Still unconfirmed: the next proposal is asked again, not started at once.
    await r.d.handle(P, task('cc', 'second'));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    expect(r.cards).toHaveLength(2);
    expect(r.calls.filter(([c]) => c === 'openTask')).toEqual([]);
  });

  it('shares a confirmation across the tree, and asks every time two levels down', async () => {
    const r = rig();
    r.deps.config.delegation.confirm = 'first';
    await r.d.handle(P, task('cc', 'first'));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();
    expect(r.calls.filter(([c]) => c === 'openTask')).toHaveLength(1);

    // cc was confirmed at the top: a part under it starts cc at once.
    const child = 'web#main#d0000000';
    r.parents.set(child, P);
    r.bound.set(child, 'cc');
    const res = (await r.d.handle(child, task('cc', 'write it'))) as TaskNewResult;
    expect(res.result).toContain('running now');
    expect(r.calls.filter(([c]) => c === 'openTask')).toHaveLength(2);

    // cx is new to the tree: asked in the part, and once tapped there, the top starts it at once.
    await r.d.handle(child, task('cx', 'review it'));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();
    expect(r.cards).toHaveLength(2);
    expect(r.cards[1]!.conversation).toBe(child);
    expect(r.calls.filter(([c]) => c === 'openTask')).toHaveLength(3);
    const top = (await r.d.handle(P, task('cx', 'review the rest'))) as TaskNewResult;
    expect(top.result).toContain('running now');
    expect(r.calls.filter(([c]) => c === 'openTask')).toHaveLength(4);

    // Two levels down, confirmed or not, it asks.
    const grandchild = 'web#main#e0000000';
    r.parents.set(grandchild, child);
    r.bound.set(grandchild, 'cc');
    const asked = (await r.d.handle(grandchild, task('cc', 'dig deeper'))) as TaskNewResult;
    expect(asked.result).toContain('Nothing starts until they confirm');
    expect(r.calls.filter(([c]) => c === 'openTask')).toHaveLength(4);
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    expect(r.cards).toHaveLength(3);
    expect(r.cards[2]!.text).toContain('dig deeper');
  });

  it('forgets every confirmation when the tier changes, even if it changes back', async () => {
    const r = rig();
    r.deps.config.delegation.confirm = 'first';
    await r.d.handle(P, task('cc', 'first'));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();
    expect(r.calls.filter(([c]) => c === 'openTask')).toHaveLength(1);

    // `/setting delegation on`, then back to `first` with no task-new in between — the case a
    // read at propose time cannot see, and the reason the settings store calls this directly.
    r.deps.config.delegation.confirm = true;
    r.d.forgetConfirmations();
    r.deps.config.delegation.confirm = 'first';
    r.d.forgetConfirmations();

    const res = (await r.d.handle(P, task('cc', 'after the change'))) as TaskNewResult;
    expect(r.calls.filter(([c]) => c === 'openTask')).toHaveLength(1);
    expect(res.result).toContain('Nothing starts until they confirm');
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    expect(r.cards).toHaveLength(2);
  });

  it('notices a tier changed by /reload at the next proposal', async () => {
    const r = rig();
    r.deps.config.delegation.confirm = 'first';
    await r.d.handle(P, task('cc', 'first'));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();
    expect(r.calls.filter(([c]) => c === 'openTask')).toHaveLength(1);

    // A reload replaces the section in place; no hook runs, so the next proposal compares.
    r.deps.config.delegation.confirm = false;
    await r.d.handle(P, task('cc', 'while off'));
    expect(r.calls.filter(([c]) => c === 'openTask')).toHaveLength(2);

    r.deps.config.delegation.confirm = 'first';
    const res = (await r.d.handle(P, task('cc', 'back to first'))) as TaskNewResult;
    expect(res.result).toContain('Nothing starts until they confirm');
    expect(r.calls.filter(([c]) => c === 'openTask')).toHaveLength(2);
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    expect(r.cards).toHaveLength(2);
  });

  it('does not record an agent when a superseded card answers Start after a newer card replaced it', async () => {
    const r = rig();
    r.deps.config.delegation.confirm = 'first';
    const releases: Array<(v: string | null) => void> = [];
    // The signal is deliberately ignored: this is the card whose answer arrives late, after a newer
    // card has already taken its place.
    const d = new Delegation({
      ...(r.d as unknown as { deps: DelegationDeps }).deps,
      confirm: ({ text, labels, signal, address, conversation }) => {
        r.cards.push({ text, labels, signal, address, conversation });
        return new Promise((res) => {
          releases.push(res);
        });
      },
    });
    await d.handle(P, task('cc', 'first'));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    expect(r.cards).toHaveLength(1);

    // A second proposal re-renders the card and aborts the first; its Start has not come back yet.
    await d.handle(P, task('cx', 'second'));
    await settle();
    expect(r.cards.map((c) => c.signal.aborted)).toEqual([true, false]);

    releases[0]!('Start it');
    await settle();
    await settle();
    expect(r.calls.filter(([c]) => c === 'openTask')).toEqual([]);

    // The newer card is cancelled, so cc is still unconfirmed and the next proposal asks again. If
    // the late Start had been taken, cc would have started at once and no third card would appear.
    releases[1]!('Cancel');
    await settle();
    await d.handle(P, task('cc', 'third'));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    expect(r.cards).toHaveLength(3);
    expect(r.calls.filter(([c]) => c === 'openTask')).toEqual([]);
  });

  it('still counts an agent whose first sub-task failed to start as confirmed', async () => {
    const r = rig({ failOpen: 'cx' });
    r.deps.config.delegation.confirm = 'first';
    await r.d.handle(P, task('cx', 'first'));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();
    expect(r.cards).toHaveLength(1);
    expect(r.calls.filter(([c]) => c === 'openTask')).toHaveLength(1);

    // The person tapped Start; the directory being wrong does not un-tap it.
    const res = (await r.d.handle(P, task('cx', 'second'))) as TaskNewResult;
    expect(r.cards).toHaveLength(1);
    expect(res.result).toContain('Could not start');
    expect(r.calls.filter(([c]) => c === 'openTask')).toHaveLength(2);
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    expect(r.posted.some((p) => p.text.includes('could not start the sub-agent'))).toBe(true);
  });

  it('forgets what was confirmed when the gateway restarts', async () => {
    const r = rig();
    r.deps.config.delegation.confirm = 'first';
    await r.d.handle(P, task('cc', 'first'));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();

    // A restart builds a new Delegation over the same config; a surviving map would be the bug.
    const restarted = new Delegation({ ...(r.d as unknown as { deps: DelegationDeps }).deps });
    await restarted.handle(P, task('cc', 'after restart'));
    expect(r.calls.filter(([c]) => c === 'openTask')).toHaveLength(1);
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    expect(r.cards).toHaveLength(2);
  });
});

describe('Delegation: acting on the topics it opened, and only those', () => {
  async function withChild() {
    const r = rig();
    await r.d.handle(P, task('cc', 'Fix it'));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();
    return r;
  }

  it('lists, reads, sends to and stops its own sub-agents', async () => {
    const r = await withChild();
    const list = (await r.d.handle(P, { kind: 'task-list' })) as TaskListResult;
    expect(list.tasks.map((t) => [t.topic, t.agent, t.cwd])).toEqual([['web:main/c1000000', 'cc @ near', '~/workspace/fleetherd']]);
    await r.d.handle(P, { kind: 'task-send', topic: 'c1000000', text: 'also the docs' });
    expect(r.calls.find(([c]) => c === 'handTo')![1]).toEqual({
      key: 'web#main#c1000000',
      text: 'also the docs',
      header: '**↳ From [Release](?t=aaaaaaaa)**',
    });
    seedTurn(r.history, 'web#main#c1000000', [
      { role: 'user', text: 'do it' },
      { role: 'agent', text: 'done' },
    ]);
    const read = (await r.d.handle(P, { kind: 'task-read', topic: 'web:main/c1000000' })) as TaskReadResult;
    expect(read.messages.map((m) => [m.role, m.text])).toEqual([
      ['user', 'do it'],
      ['agent', 'done'],
    ]);
    await r.d.handle(P, { kind: 'task-stop', topic: 'c1000000' });
    expect(r.calls).toContainEqual(['stop', 'web#main#c1000000']);
  });

  it('names a topic from the store when `channels` cannot list it yet', async () => {
    const r = await withChild();
    // A topic opened seconds ago has no lastAt, so `channels` — the newest 200 — can drop it; the
    // store still knows the name openTask gave it, and that is what the row must show.
    r.registry.listChannels = () => ({ channels: [], totalTopics: 0, limit: 200 });
    const list = (await r.d.handle(P, { kind: 'task-list' })) as TaskListResult;
    expect(list.tasks[0]!.title).toBe('part');
  });

  it('refuses a topic it did not open', async () => {
    const r = await withChild();
    r.bound.set('web#main#bbbbbbbb', 'cx');
    await expect(r.d.handle(P, { kind: 'task-send', topic: 'bbbbbbbb', text: 'x' })).rejects.toThrow(/not a topic this conversation opened/);
    await expect(r.d.handle('web#main#c1000000', { kind: 'task-stop', topic: 'c1000000' })).rejects.toThrow(/not a topic/);
    // Reading someone else's topic or a scheduled run is `sessions read`, and the refusal says so.
    const refusal = r.d.handle(P, { kind: 'task-read', topic: 'bbbbbbbb' });
    await expect(refusal).rejects.toThrow(/`fleetherd sessions read <id>`/);
    await expect(refusal).rejects.toThrow(/`fleetherd schedule show <task id>`/);
  });

  /** A second child, so one topic has a reply the other can be sent. */
  async function withTwoChildren() {
    const r = await withChild();
    await r.d.handle(P, task('cc', 'Review it'));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();
    return r;
  }

  it('--forward attaches the other topic’s last normally-ended reply, whole, and says so', async () => {
    const r = await withTwoChildren();
    const review = '## Review\n\nVerdict: merge after one fix.\n\n- rename the flag';
    seedTurn(r.history, 'web#main#c2000000', [
      { role: 'user', text: 'review it' },
      { role: 'agent', text: review },
    ]);
    const out = (await r.d.handle(P, {
      kind: 'task-send',
      topic: 'c1000000',
      text: 'Fix the flag.',
      forward: 'c2000000',
    })) as TaskActionResult;
    const call = r.calls.find(([c]) => c === 'handTo')![1] as {
      text: string;
      forward?: { heading: string; text: string; note: string };
    };
    // The message is the agent's own words; the reply travels beside it, not retyped into it.
    expect(call.text).toBe('Fix the flag.');
    expect(call.forward).toEqual({
      heading: '↳ Forwarded from "part" · web:main/c2000000 · turn 1',
      text: review,
      note: 'Forwarded "part" (turn 1) with it.',
    });
    expect(out.result).toContain('Forwarded "part" (turn 1) with it.');
  });

  it('--forward refuses a source it did not open, and one with no normally-ended reply', async () => {
    const r = await withTwoChildren();
    r.bound.set('web#main#bbbbbbbb', 'cx');
    await expect(
      r.d.handle(P, { kind: 'task-send', topic: 'c1000000', text: 'x', forward: 'bbbbbbbb' })
    ).rejects.toThrow(/not a topic this conversation opened/);
    await expect(r.d.handle(P, { kind: 'task-send', topic: 'c1000000', text: 'x', forward: 'c2000000' })).rejects.toThrow(
      /nothing to forward from "c2000000"/
    );
    // Refused before anything was sent: the target topic is left as it was.
    expect(r.calls.filter(([c]) => c === 'handTo')).toEqual([]);
  });

  it('--forward follows the source topic’s current generation, so /new does not carry the reply it discarded', async () => {
    const r = await withTwoChildren();
    seedTurn(r.history, 'web#main#c2000000', [{ role: 'agent', text: 'old verdict' }]);
    // The topic was /new'd: the turn above belongs to the generation it discarded, and `--reply`
    // (the same source) does not answer with it either.
    r.deps.currentContext = () => ({ agent: 'cc', generation: 1 });
    await expect(
      r.d.handle(P, { kind: 'task-send', topic: 'c1000000', text: 'x', forward: 'c2000000' })
    ).rejects.toThrow(/nothing to forward from "c2000000"/);
  });

  it('--forward carries the reply --reply reads, past the background turns that said nothing after it', async () => {
    const r = await withTwoChildren();
    seedTurn(r.history, 'web#main#c2000000', [{ role: 'agent', text: 'Verdict: merge.' }]);
    seedBurst(r.history, 'web#main#c2000000');
    const read = (await r.d.handle(P, { kind: 'task-read', topic: 'c2000000', reply: true })) as TaskReadResult;
    await r.d.handle(P, { kind: 'task-send', topic: 'c1000000', text: 'Go.', forward: 'c2000000' });
    const call = r.calls.find(([c]) => c === 'handTo')![1] as { forward?: { heading: string; text: string } };
    expect(call.forward).toMatchObject({ heading: '↳ Forwarded from "part" · web:main/c2000000 · turn 1', text: 'Verdict: merge.' });
    expect(read.reply).toMatchObject({ turn: 1, text: call.forward!.text });
  });

  it('--forward says the library is unavailable rather than forwarding nothing', async () => {
    const r = rig({ noHistory: true });
    await r.d.handle(P, task('cc', 'a'));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();
    await r.d.handle(P, task('cc', 'b'));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();
    await expect(
      r.d.handle(P, { kind: 'task-send', topic: 'c1000000', text: 'x', forward: 'c2000000' })
    ).rejects.toThrow(/conversation library is unavailable/);
  });

  it('--forward says when the source has more coming, so its reply is not read as the latest word', async () => {
    const cases = [
      ['working', 'is still working'],
      ['retrying', 'failed and is continuing automatically'],
      ['answer', 'is waiting on a question'],
    ] as const;
    for (const [stage, phrase] of cases) {
      const r = await withTwoChildren();
      const source = 'web#main#c2000000';
      seedTurn(r.history, source, [{ role: 'agent', text: 'verdict so far' }]);
      if (stage === 'working') r.busy.add(source);
      if (stage === 'retrying') r.activity.set(source, { retry: { attempt: 1, max: 3, at: 0 } });
      if (stage === 'answer') r.asking.add(source);
      const out = (await r.d.handle(P, {
        kind: 'task-send',
        topic: 'c1000000',
        text: 'x',
        forward: 'c2000000',
      })) as TaskActionResult;
      expect(out.result, stage).toContain(`"part" ${phrase}; this is turn 1, not what it is doing now.`);
    }
  });
});

describe('Delegation: seeing what a sub-agent is doing', () => {
  async function withChild() {
    const r = rig();
    await r.d.handle(P, task('cc', 'Fix it'));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();
    return r;
  }
  const KEY = 'web#main#c1000000';

  it('shows the tool it is running, its step, elapsed time, context and cost while it works', async () => {
    const r = await withChild();
    r.busy.add(KEY);
    r.clock.advance(2_000); // the proposal card already advanced 3s; runningSince is 1000 → 4s
    r.progress.set(KEY, {
      startedAt: 1_000,
      steps: 148,
      current: { at: 4_000, tool: 'Bash', detail: 'sed -n 1,20p bundle.js' },
      recent: [],
    });
    r.status.set(KEY, {
      agent: 'cc',
      context: { used: 98_000, size: 1_000_000 },
      cost: { amount: 0.42, currency: 'USD' },
    });
    const list = (await r.d.handle(P, { kind: 'task-list' })) as TaskListResult;
    const row = list.tasks[0]!;
    expect(row.stage).toBe('working');
    expect(row.line).toBe('Bash: sed -n 1,20p bundle.js');
    expect(row.step).toBe(148);
    expect(row.elapsed).toBe('4s');
    expect(row.context).toContain('98k');
    expect(row.context).toContain('10%');
    expect(row.cost).toBe('$0.42');
  });

  it('leaves the live columns empty once it is not working, so the last outcome is what shows', async () => {
    const r = await withChild();
    r.progress.set(KEY, { startedAt: 1_000, steps: 148, current: { at: 4_000, tool: 'Bash', detail: 'x' }, recent: [] });
    r.activity.set(KEY, { outcome: { kind: 'done', at: 5, line: 'Done: all green.' } });
    const list = (await r.d.handle(P, { kind: 'task-list' })) as TaskListResult;
    expect(list.tasks[0]).toMatchObject({ stage: 'review', line: 'Done: all green.', step: 0, elapsed: '' });
  });

  it('lists a turn the model refused as refused, not as one more ended turn', async () => {
    const r = await withChild();
    r.activity.set(KEY, { outcome: { kind: 'done', at: 5, line: 'This request was blocked.', refused: true } });
    const list = (await r.d.handle(P, { kind: 'task-list' })) as TaskListResult;
    expect(list.tasks[0]).toMatchObject({ stage: 'refused', line: 'This request was blocked.' });
  });

  it('gives one topic in detail: its row, the last three tool calls and its last reply', async () => {
    const r = await withChild();
    r.activity.set(KEY, { outcome: { kind: 'done', at: 5, line: 'Done.' } });
    r.progress.set(KEY, {
      startedAt: 1_000,
      steps: 5,
      current: { at: 3_000, tool: 'Grep', detail: 'needle' },
      recent: [
        { at: 1_000, tool: 'Bash', detail: 'ls' },
        { at: 2_000, tool: 'Read', detail: 'src/a.ts' },
        { at: 3_000, tool: 'Grep', detail: 'needle' },
      ],
    });
    r.replies.set(KEY, 'Done: all green, 12 tests.');
    const s = (await r.d.handle(P, { kind: 'task-status', topic: 'c1000000' })) as TaskStatusResult;
    expect(s.task.topic).toBe('web:main/c1000000');
    expect(s.task.step).toBe(0); // not working, so the row is the outcome's
    expect(s.recent.map((x) => x.tool)).toEqual(['Bash', 'Read', 'Grep']);
    expect(s.reply).toBe('Done: all green, 12 tests.');
  });

  it('reads a whole long message with --full, and the newest lines with --tail', async () => {
    const r = await withChild();
    const lines = Array.from({ length: 200 }, (_, i) => `line ${i}`);
    seedTurn(r.history, 'web#main#c1000000', [{ role: 'agent', text: lines.join('\n') }]);
    const whole = (await r.d.handle(P, { kind: 'task-read', topic: 'c1000000', full: true })) as TaskReadResult;
    expect(whole.messages[0]!.text).toBe(lines.join('\n'));

    const tail = (await r.d.handle(P, { kind: 'task-read', topic: 'c1000000', tail: 3 })) as TaskReadResult;
    expect(tail.messages[0]!.text).toContain('…[197 earlier lines]');
    expect(tail.messages[0]!.text.endsWith('line 197\nline 198\nline 199')).toBe(true);
  });

  it('keeps the newest messages when --full would blow the total budget, and says what it left out', async () => {
    const r = await withChild();
    seedTurn(
      r.history,
      'web#main#c1000000',
      Array.from({ length: 6 }, (_, i) => ({ role: 'agent' as const, text: `${i}:`.padEnd(20_000, 'x') }))
    );
    const read = (await r.d.handle(P, { kind: 'task-read', topic: 'c1000000', full: true, limit: 10 })) as TaskReadResult;
    expect(read.messages).toHaveLength(4);
    expect(read.note).toMatch(/the 2 oldest of 6 messages were left out/);
    expect(read.messages[3]!.text.startsWith('5:')).toBe(true);
  });

  it('says a topic has no record yet, rather than calling the topic wrong', async () => {
    const r = await withChild();
    const read = (await r.d.handle(P, { kind: 'task-read', topic: 'c1000000' })) as TaskReadResult;
    expect(read.messages).toEqual([]);
    expect(read.note).toMatch(/nothing has been recorded in this topic yet/);
  });

  it('selects rows with the same filters sessions read uses, and shows the id --since resumes from', async () => {
    const r = await withChild();
    const key = 'web#main#c1000000';
    seedTurn(r.history, key, [
      { role: 'user', text: 'first prompt' },
      { role: 'tool', text: 'Bash: ls' },
      { role: 'agent', text: 'first answer' },
    ]);
    seedTurn(r.history, key, [
      { role: 'user', text: 'second prompt' },
      { role: 'agent', text: 'second answer about needles' },
    ]);

    const first = (await r.d.handle(P, { kind: 'task-read', topic: 'c1000000', turn: '1' })) as TaskReadResult;
    expect(first.messages.map((m) => m.text)).toEqual(['first prompt', 'Bash: ls', 'first answer']);
    expect(first.turn).toMatchObject({ turn: 1, outcome: 'done', agent: 'cc' });

    const agentRows = (await r.d.handle(P, { kind: 'task-read', topic: 'c1000000', role: 'agent' })) as TaskReadResult;
    expect(agentRows.messages.map((m) => m.text)).toEqual(['first answer', 'second answer about needles']);

    const grepped = (await r.d.handle(P, { kind: 'task-read', topic: 'c1000000', grep: 'needles' })) as TaskReadResult;
    expect(grepped.messages.map((m) => m.text)).toEqual(['second answer about needles']);

    const lastTwo = (await r.d.handle(P, { kind: 'task-read', topic: 'c1000000', turns: 2 })) as TaskReadResult;
    expect(lastTwo.messages.map((m) => m.text)).toEqual([
      'first prompt',
      'Bash: ls',
      'first answer',
      'second prompt',
      'second answer about needles',
    ]);

    // The newest n, oldest first — the default 10 is the same rule, and --since is the other
    // direction: it resumes from a row id this output prints.
    const newest = (await r.d.handle(P, { kind: 'task-read', topic: 'c1000000', limit: 2 })) as TaskReadResult;
    expect(newest.messages.map((m) => m.text)).toEqual(['second prompt', 'second answer about needles']);
    const since = (await r.d.handle(P, {
      kind: 'task-read',
      topic: 'c1000000',
      since: lastTwo.messages[2]!.id,
    })) as TaskReadResult;
    expect(since.messages.map((m) => m.text)).toEqual(['second prompt', 'second answer about needles']);
    // With --limit it is a page from that row: the first one after it, and where the next starts.
    const page = (await r.d.handle(P, {
      kind: 'task-read',
      topic: 'c1000000',
      since: lastTwo.messages[2]!.id,
      limit: 1,
    })) as TaskReadResult;
    expect(page.messages.map((m) => m.text)).toEqual(['second prompt']);
    expect(page.note).toMatch(/Continue with --since \d+\./);
  });

  it('does not cut a --turn read at the default ten messages', async () => {
    // The default 10 is "the newest ten messages"; a turn read is about that turn, and ten of its
    // rows is an answer to a question nobody asked.
    const r = await withChild();
    seedTurn(
      r.history,
      'web#main#c1000000',
      // Alternating, so no run of calls folds and twelve rows stay twelve.
      Array.from({ length: 12 }, (_, i) =>
        i % 2 === 0 ? { role: 'agent' as const, text: `step ${i}` } : { role: 'tool' as const, text: `Bash: step ${i}` }
      )
    );
    const read = (await r.d.handle(P, { kind: 'task-read', topic: 'c1000000', turn: 'last' })) as TaskReadResult;
    expect(read.messages).toHaveLength(12);
  });

  it('--reply gives the last normally-ended turn’s reply whole, past every cut', async () => {
    const r = await withChild();
    const key = 'web#main#c1000000';
    const long = 'r'.repeat(30_000);
    seedTurn(r.history, key, [{ role: 'agent', text: 'first reply' }]);
    seedTurn(r.history, key, [{ role: 'agent', text: long }]);
    // A later failed turn must not hide the last one that finished.
    seedTurn(r.history, key, [{ role: 'user', text: 'next question' }, { role: 'agent', text: 'half' }], 'failed', 'boom');

    const reply = (await r.d.handle(P, { kind: 'task-read', topic: 'c1000000', reply: true })) as TaskReadResult;
    expect(reply.reply).toEqual({ turn: 2, at: expect.any(String), text: long });
    expect(reply.messages).toEqual([]);
  });

  it('--reply says when no turn has ended normally, rather than an older reply', async () => {
    const r = await withChild();
    seedTurn(r.history, 'web#main#c1000000', [{ role: 'user', text: 'go' }], 'running');
    const reply = (await r.d.handle(P, { kind: 'task-read', topic: 'c1000000', reply: true })) as TaskReadResult;
    expect(reply.reply).toBeUndefined();
    expect(reply.note).toMatch(/no turn in this topic has ended normally in the current generation yet/);
    // `--turn last` is not generation-scoped, so the note must not offer it as the answer.
    expect(reply.note).toMatch(/--turn last is not scoped to the generation/);
    expect(reply.note).toMatch(/after \/new/);
  });

  it('--reply says when the newest turn was refused, beside the older reply it still gives', async () => {
    // Sub-agent #484016 (2026-12-08): the refusal was filed as the topic's answer.
    const r = await withChild();
    const key = 'web#main#c1000000';
    seedTurn(r.history, key, [{ role: 'agent', text: 'first reply' }]);
    seedTurn(r.history, key, [{ role: 'agent', text: 'This request was blocked.' }], 'refused', 'the agent refused this request (stopReason: refusal)');
    const reply = (await r.d.handle(P, { kind: 'task-read', topic: 'c1000000', reply: true })) as TaskReadResult;
    expect(reply.reply).toMatchObject({ turn: 1, text: 'first reply' });
    expect(reply.note).toMatch(/^turn 2 was refused by the model — not a failure of the work; hand it out again/);

    // The read of that turn says so too, row by row.
    const read = (await r.d.handle(P, { kind: 'task-read', topic: 'c1000000', turn: '2' })) as TaskReadResult;
    expect(read.messages.map((m) => m.outcome)).toEqual(['refused']);
    expect(read.turn).toMatchObject({ turn: 2, outcome: 'refused' });
  });

  it('--reply passes over the background turns that said nothing after the reply', async () => {
    const r = await withChild();
    const key = 'web#main#c1000000';
    const long = `结论 甲\n${'r'.repeat(30_000)}`;
    const read = async () => (await r.d.handle(P, { kind: 'task-read', topic: 'c1000000', reply: true })) as TaskReadResult;
    seedTurn(r.history, key, [{ role: 'user', text: 'go' }, { role: 'agent', text: long }]);
    seedBurst(r.history, key);
    expect(await read()).toEqual({ topic: 'c1000000', messages: [], reply: { turn: 1, at: expect.any(String), text: long } });
    seedBurst(r.history, key);
    seedBurst(r.history, key);
    expect((await read()).reply).toMatchObject({ turn: 1, text: long });
    // One that spoke is the newest reply.
    seedBurst(r.history, key, 'The build is green.');
    seedBurst(r.history, key);
    expect((await read()).reply).toMatchObject({ turn: 5, text: 'The build is green.' });
  });

  it('--reply still names a refusal, and a turn asked for that said nothing, behind a background turn', async () => {
    const r = await withChild();
    const key = 'web#main#c1000000';
    const read = async () => (await r.d.handle(P, { kind: 'task-read', topic: 'c1000000', reply: true })) as TaskReadResult;
    seedTurn(r.history, key, [{ role: 'agent', text: 'This request was blocked.' }], 'refused');
    seedBurst(r.history, key);
    const none = await read();
    expect(none.reply).toBeUndefined();
    expect(none.note).toMatch(/^turn 1 was refused by the model .* turn 2 ended normally without a reply$/);

    seedTurn(r.history, key, [{ role: 'agent', text: 'first reply' }]);
    seedTurn(r.history, key, [{ role: 'agent', text: 'This request was blocked.' }], 'refused');
    seedBurst(r.history, key);
    const older = await read();
    expect(older.reply).toMatchObject({ turn: 3, text: 'first reply' });
    expect(older.note).toMatch(/^turn 4 was refused by the model/);

    // Asked again, and it ended with nothing said: the older reply is not its answer.
    seedTurn(r.history, key, [{ role: 'user', text: 'again' }]);
    seedBurst(r.history, key);
    const silent = await read();
    expect(silent.reply).toMatchObject({ turn: 3, text: 'first reply' });
    expect(silent.note).toBe('turn 6 ended normally without a reply; this one is from before it');
  });

  it('--reply says there is none when no turn that ended normally said anything', async () => {
    const r = await withChild();
    seedTurn(r.history, 'web#main#c1000000', [{ role: 'user', text: 'go' }]);
    seedBurst(r.history, 'web#main#c1000000');
    const reply = (await r.d.handle(P, { kind: 'task-read', topic: 'c1000000', reply: true })) as TaskReadResult;
    expect(reply).toEqual({ topic: 'c1000000', messages: [], note: 'turn 2 ended normally without a reply' });
  });

  it('--turn last carries a failed turn’s whole error, which the card could not', async () => {
    const r = await withChild();
    const error = `Process exited 1:\n${'  at step (file.ts:1:1)\n'.repeat(300)}`;
    seedTurn(r.history, 'web#main#c1000000', [{ role: 'user', text: 'go' }], 'failed', error);
    const read = (await r.d.handle(P, { kind: 'task-read', topic: 'c1000000', turn: 'last' })) as TaskReadResult;
    expect(read.turn).toMatchObject({ turn: 1, outcome: 'failed', agent: 'cc' });
    expect(read.turn!.detail).toBe(error);
    expect(read.turn!.detail!.length).toBeGreaterThan(CARD_ITEM_CHARS);
  });

  it('says whether task-send joined the turn or is waiting behind it', async () => {
    const r = await withChild();
    r.busy.add(KEY);
    r.setHandResult('queued');
    const queued = (await r.d.handle(P, { kind: 'task-send', topic: 'c1000000', text: 'check the log' })) as TaskActionResult;
    expect(queued.result).toMatch(/cannot take input mid-turn/);
    r.setHandResult('joined');
    const joined = (await r.d.handle(P, { kind: 'task-send', topic: 'c1000000', text: 'check the log' })) as TaskActionResult;
    expect(joined.result).toMatch(/takes it into the turn it is running/);
  });

  it('--interrupt stops the turn and queues the message behind it, saying so', async () => {
    const r = await withChild();
    r.busy.add(KEY);
    r.setHandResult('queued');
    const res = (await r.d.handle(P, {
      kind: 'task-send',
      topic: 'c1000000',
      text: 'stop reading code, check the log',
      interrupt: true,
    })) as TaskActionResult;
    expect(r.calls).toContainEqual(['stop', KEY]);
    expect(r.calls.find(([c]) => c === 'handTo')![1]).toMatchObject({ queue: true });
    expect(res.result).toMatch(/^Stopped the turn it was running\./);
  });

  it('task-stop says in the topic what the stop kept, and tells the agent', async () => {
    const r = await withChild();
    const kept = { conversation: { platform: 'web', channel: 'main', kind: 'direct' as const, user: 'u' }, messageId: 'q', content: 'plan first', timestamp: 0 };
    r.registry.interruptConversation = () => ({ outcome: 'running' as const, kept: [kept], dropped: [] });
    const res = (await r.d.handle(P, { kind: 'task-stop', topic: 'c1000000' })) as TaskActionResult;
    expect(r.posted.find((p) => p.to === KEY)?.text).toBe(
      '⏹ Stopped by the agent in [Release](?t=aaaaaaaa).\n' +
        'Kept this message for your next one — the agent has not seen it yet, and it goes in with whatever you send next. `/stop` again drops it:\n' +
        '> plan first'
    );
    expect(res.result).toMatch(/1 message\(s\) sent there while it ran never reached it; they are kept/);
  });

  it('--interrupt with nothing running is an ordinary send', async () => {
    const r = await withChild();
    const res = (await r.d.handle(P, { kind: 'task-send', topic: 'c1000000', text: 'go', interrupt: true })) as TaskActionResult;
    expect(res.result).toMatch(/starting on it now/);
    // The stop is still attempted (it is how "was anything running" is asked), and answers idle.
    expect(r.calls).toContainEqual(['stop', KEY]);
  });
});

describe('Delegation: /stop in the topic that opened them', () => {
  it('stops every sub-agent still at work, theirs too, and says so in each', () => {
    const r = rig();
    const [c1, c2, c3] = ['web#main#c1000000', 'web#main#c2000000', 'web#main#c3000000'];
    r.parents.set(c1, P);
    r.parents.set(c2, c1);
    r.parents.set(c3, P);
    for (const k of [c1, c2, c3]) r.bound.set(k, 'cx');
    r.busy.add(c1);
    r.busy.add(c2);

    expect(r.d.stopOpened(P)).toBe(2);
    expect(r.calls.filter(([what]) => what === 'stop').map(([, k]) => k)).toEqual([c1, c2, c3]);
    expect(r.posted.filter((p) => p.text.startsWith('⏹')).map((p) => p.to)).toEqual([c1, c2]);
    expect(r.posted.find((p) => p.to === c1)?.text).toBe('⏹ Stopped with /stop in [Release](?t=aaaaaaaa).');
  });

  it('stops nothing where topics do not nest, or where none were opened', () => {
    const r = rig();
    expect(r.d.stopOpened('tg#1#2')).toBe(0);
    expect(r.d.stopOpened(P)).toBe(0);
    expect(r.calls).toEqual([]);
  });
});

describe('Delegation: ending a topic and the topics under it', () => {
  it('kills the whole tree children first, and answers root first', () => {
    const r = rig();
    const [c1, c2, c3] = ['web#main#c1000000', 'web#main#c2000000', 'web#main#c3000000'];
    r.parents.set(c1, P);
    r.parents.set(c2, c1);
    r.parents.set(c3, P);
    for (const k of [P, c1, c2, c3]) r.bound.set(k, 'cc');
    r.busy.add(c1);
    r.busy.add(c3);

    const results = r.d.endTopic(P);

    // Children before the parent: an interrupt of the parent's turn cannot race the children it
    // was waiting on.
    expect(r.calls.filter(([what]) => what === 'kill').map(([, k]) => k)).toEqual([c3, c2, c1, P]);
    // The answer is root first, one row per topic the tree connects.
    // Every StopOutcome reads `ended` to the page: it only needs "a process went, the
    // conversation stayed"; the three are the daemon's business.
    expect(results).toEqual([
      { topic: 'aaaaaaaa', outcome: 'ended' },
      { topic: 'c1000000', outcome: 'ended' },
      { topic: 'c2000000', outcome: 'ended' },
      { topic: 'c3000000', outcome: 'ended' },
    ]);
  });

  it('ends only the confirmed topics, so one opened since the confirmation survives', () => {
    const r = rig();
    const [c1, c2, c3] = ['web#main#c1000000', 'web#main#c2000000', 'web#main#c3000000'];
    for (const k of [c1, c2, c3]) {
      r.parents.set(k, P);
      r.bound.set(k, 'cc');
    }
    r.bound.set(P, 'cc');
    r.busy.add(c1);

    // The dialog listed the parent and one child; the other child was not shown (it appeared
    // after the dialog was drawn) and is therefore not in the request. An id outside this tree
    // can be in the list too (a row that moved since the page drew it) and is just as ignored.
    const results = r.d.endTopic(P, new Set(['aaaaaaaa', 'c2000000', 'ffffffff']));

    expect(r.calls.filter(([what]) => what === 'kill').map(([, k]) => k)).toEqual([c2, P]);
    expect(results).toEqual([
      { topic: 'aaaaaaaa', outcome: 'ended' },
      { topic: 'c2000000', outcome: 'ended' },
    ]);
  });

  it('keeps a live parent’s card when only the child’s topic is ended', async () => {
    const r = rig();
    const child = 'web#main#c1000000';
    await r.d.handle(P, task('cc', 'a'));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();

    // The child finished normally and the person had written there: a card is gathered for P,
    // carrying what they said, and CARD_DELAY_MS has not passed yet.
    r.activity.set(child, { outcome: { kind: 'done', at: 5, line: 'Done: all green.' } });
    r.replies.set(child, 'Done: all green, 12 tests.');
    r.d.personWrote(child, { text: 'check the parser too', attachments: [] });
    r.d.childChanged(child);

    // The person ends the CHILD's topic from its row menu. P is not in that subtree, so the card
    // waiting for P is none of this kill's business.
    expect(r.d.endTopic(child)).toEqual([{ topic: 'c1000000', outcome: 'ended' }]);
    r.clock.advance(CARD_DELAY_MS);
    await settle();

    const prompt = r.calls.find(([what]) => what === 'prompt')?.[1] as { key: string; prompt: string } | undefined;
    expect(prompt?.key).toBe(P);
    expect(prompt?.prompt).toContain('the person wrote to it directly');
    expect(prompt?.prompt).toContain('check the parser too');
    expect(prompt?.prompt).toContain('Done: all green, 12 tests.');
  });

  it('drops a card already gathered, so ending the parent cannot wake it again', async () => {
    const r = rig();
    const child = 'web#main#c1000000';
    await r.d.handle(P, task('cc', 'a'));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();

    // The child's turn ends normally a moment before the person ends the parent: the card is
    // gathered (CARD_DELAY_MS) but not yet sent. This is the one path that outlives a turn.
    r.activity.set(child, { outcome: { kind: 'done', at: 5, line: 'Done: all green.' } });
    r.replies.set(child, 'Done: all green, 12 tests.');
    r.d.childChanged(child);
    expect(r.calls.filter(([what]) => what === 'prompt')).toEqual([]);

    // The person ends this topic and everything under it from the row menu.
    const results = r.d.endTopic(P);
    expect(results.map((x) => x.outcome)).toEqual(['ended', 'ended']);

    // The gathered card must not run a turn in the parent that was just ended — nor must a late
    // notification about the same child put one back.
    r.clock.advance(CARD_DELAY_MS);
    await settle();
    r.d.childChanged(child);
    r.clock.advance(CARD_DELAY_MS);
    await settle();
    expect(r.calls.filter(([what]) => what === 'prompt')).toEqual([]);
    // What the person writes there later is still news: this drops what was queued, not the
    // relation. Their words re-mark the topic, so the next end is reported as usual.
    r.d.personWrote(child, { text: 'one more thing', attachments: [] });
    r.d.childChanged(child);
    r.clock.advance(CARD_DELAY_MS);
    await settle();
    expect(r.calls.filter(([what]) => what === 'prompt')).toHaveLength(1);
  });
});

describe('Delegation: [sub-agent updates]', () => {
  /** The quoted bodies on one card, with the two-space continuation indent taken back off. */
  const bodies = (prompt: string, label: 'reply' | 'question' | 'failure'): string[] =>
    prompt
      .split(`\n  ${label}: `)
      .slice(1)
      .map((p) => p.split('\n  link:')[0]!.replace(/\n {2}/g, '\n'));

  const oneChild = async () => {
    const r = rig();
    await r.d.handle(P, task('cc', 'a'));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();
    return r;
  };

  const cardOf = (r: ReturnType<typeof rig>): string =>
    (r.calls.find(([c]) => c === 'prompt')![1] as { prompt: string }).prompt;

  /** The card with a real TurnOutcomes behind it, so a turn end is the source of what it quotes. */
  const realChain = () => {
    const r = rig();
    const self: { d?: Delegation } = {};
    const outcomes = new TurnOutcomes({
      config: r.deps.config,
      clock: r.clock,
      platforms: r.deps.platforms,
      laneOf: (id) => r.registry.laneFor(id),
      agentIdOf: (id) => r.bound.get(id) ?? 'cc',
      runContinue: () => true,
      onNeedsPerson: (id) => self.d?.childChanged(id),
    });
    const wrapped = {
      ...r.registry,
      activityOf: (k: string) => outcomes.activityOf(k) ?? r.registry.activityOf(k),
      replyOf: (k: string) => outcomes.replyOf(k) ?? r.registry.replyOf(k),
      failureOf: (k: string) => outcomes.failureOf(k) ?? r.registry.failureOf(k),
    };
    const d = new Delegation({ ...r.deps, registry: wrapped as unknown as DelegationDeps['registry'] });
    self.d = d;
    return { r, d, outcomes };
  };

  const openOne = async (chain: ReturnType<typeof realChain>): Promise<void> => {
    await chain.d.handle(P, task('cc', 'a'));
    chain.r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();
  };

  it('holds the card while the reading agent is over its usage limit, says so once, and sends it when the limit lifts', async () => {
    // 2026-11-07: the failure cards of sub-agents stuck on a cc rate limit woke their cc parent,
    // which failed on the same limit and was continued too.
    const r = await oneChild();
    const key = 'web#main#c1000000';
    r.cooling.add('cc');
    r.failures.set(key, 'All credentials for model opus are cooling down');
    r.activity.set(key, { outcome: { kind: 'failed', at: 5, line: 'All credentials…', reason: 'limit' } });
    r.d.childChanged(key);
    r.clock.advance(CARD_DELAY_MS);
    expect(r.calls.filter(([c]) => c === 'prompt')).toEqual([]);
    const said = r.posted.filter((p) => p.to === P && p.text.startsWith('⏸'));
    expect(said).toEqual([
      { to: P, text: '⏸ cc is over its usage limit — an update from 1 sub-agent will reach it once the limit lifts.', kind: 'report' },
    ]);
    // A second piece of news while it waits joins the held card, and is not announced again.
    r.d.childChanged(key);
    r.clock.advance(CARD_DELAY_MS);
    expect(r.posted.filter((p) => p.to === P && p.text.startsWith('⏸'))).toHaveLength(1);
    // Another agent's cooldown ending is not this one's.
    r.d.cooldownOver('cx');
    r.clock.advance(CARD_DELAY_MS);
    expect(r.calls.filter(([c]) => c === 'prompt')).toEqual([]);
    r.cooling.delete('cc');
    r.d.cooldownOver('cc');
    r.clock.advance(CARD_DELAY_MS);
    const cards = r.calls.filter(([c]) => c === 'prompt');
    expect(cards).toHaveLength(1);
    expect(cardOf(r)).toContain('failure: All credentials for model opus are cooling down');
  });

  it('tells the agent that opened a topic when it finishes — gathered, shown folded, then run as a turn', async () => {
    const r = rig();
    await r.d.handle(P, task('cc', 'a'));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();
    // Past BATCH_WINDOW_MS: a batch of its own, which the first part's end does not wait for.
    r.clock.advance(BATCH_WINDOW_MS);
    await r.d.handle(P, task('cx', 'b'));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();
    r.activity.set('web#main#c1000000', { outcome: { kind: 'done', at: 5, line: 'Done: all green.' } });
    r.replies.set('web#main#c1000000', 'Done: all green, 12 tests.');
    r.busy.add('web#main#c2000000');
    r.d.childChanged('web#main#c1000000');
    expect(r.calls.filter(([c]) => c === 'prompt')).toEqual([]);
    r.clock.advance(CARD_DELAY_MS);
    const prompt = r.calls.find(([c]) => c === 'prompt')![1] as { key: string; agentId: string; prompt: string; user: string };
    expect(prompt.key).toBe(P);
    expect(prompt.agentId).toBe('cc');
    expect(prompt.user).toBe(UPDATE_SENDER);
    expect(prompt.prompt.split('\n')).toEqual([
      '[sub-agent updates] 1 of 2 sub-agents have ended their turn or stopped; 1 still working.',
      '- topic web:main/c1000000 · "part" · cc @ near in ~/workspace/fleetherd · turn ended',
      '  reply: Done: all green, 12 tests.',
      '  link: ?t=c1000000',
    ]);
    expect(r.posted).toContainEqual({ to: P, text: '🔔 part (cc @ near) — turn ended: Done: all green.', kind: 'report' });
  });

  it('carries a finished reply whole, line breaks and lists intact, with no separate first line', async () => {
    const r = await oneChild();
    const key = 'web#main#c1000000';
    const reply = '## Review\n\nVerdict: merge after one fix.\n\n- rename the flag\n- add a test';
    r.replies.set(key, reply);
    r.activity.set(key, { outcome: { kind: 'done', at: 5, line: 'Review' } });
    r.d.childChanged(key);
    r.clock.advance(CARD_DELAY_MS);
    const prompt = cardOf(r);
    expect(prompt).toContain(`  reply: ${reply.replace(/\n/g, '\n  ')}`);
    expect(prompt).not.toContain('first line');
  });

  it('says no reply instead of passing its first line off as the reply', async () => {
    const r = await oneChild();
    const key = 'web#main#c1000000';
    r.activity.set(key, { outcome: { kind: 'done', at: 5, line: 'Done: first line.' } });
    r.d.childChanged(key);
    r.clock.advance(CARD_DELAY_MS);
    const prompt = cardOf(r);
    expect(prompt).toContain('  reply: no reply');
    expect(prompt).not.toContain('reply: Done: first line.');
  });

  it('cuts a reply at CARD_ITEM_CHARS, saying how long it was and where the rest is read', async () => {
    const r = await oneChild();
    const key = 'web#main#c1000000';
    r.replies.set(key, 'x'.repeat(5_000));
    r.activity.set(key, { outcome: { kind: 'done', at: 5, line: 'Done.' } });
    r.d.childChanged(key);
    r.clock.advance(CARD_DELAY_MS);
    const [body] = bodies(cardOf(r), 'reply');
    expect(body).toBeDefined();
    expect(body!.length).toBe(CARD_ITEM_CHARS);
    expect(body).toContain('5000 chars total, cut at');
    expect(body).toContain('task-read web:main/c1000000 --reply');
  });

  it('shares CARD_TOTAL_CHARS across a burst, and every cut says where the rest is', async () => {
    const r = rig();
    await r.d.handle(P, task('cc', 'a'));
    await r.d.handle(P, task('cc', 'b'));
    await r.d.handle(P, task('cc', 'c'));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();
    const keys = ['web#main#c1000000', 'web#main#c2000000', 'web#main#c3000000'];
    for (const key of keys) {
      r.replies.set(key, 'r'.repeat(3_500));
      r.activity.set(key, { outcome: { kind: 'done', at: 5, line: 'Done.' } });
      r.d.childChanged(key);
    }
    r.clock.advance(CARD_DELAY_MS);
    const prompt = cardOf(r);
    const list = bodies(prompt, 'reply');
    expect(list).toHaveLength(3);
    expect(list[0]).toBe('r'.repeat(3_500));
    expect(list[1]).toBe('r'.repeat(3_500));
    // The frame takes its room first, so the third gets what is left of the 8000, not 1000.
    expect(list[2]!.length).toBeLessThan(CARD_TOTAL_CHARS - 2 * 3_500);
    expect(list[2]).toContain('3500 chars total, cut at');
    expect(list[2]).toContain('task-read web:main/c3000000 --reply');
    expect(prompt.length).toBeLessThanOrEqual(CARD_TOTAL_CHARS);
  });

  it('keeps 8000 a hard cap when three entries each want the 4000 maximum', async () => {
    const r = rig();
    for (const text of ['a', 'b', 'c']) await r.d.handle(P, task('cc', text));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();
    const keys = ['web#main#c1000000', 'web#main#c2000000', 'web#main#c3000000'];
    for (const key of keys) {
      r.replies.set(key, 'r'.repeat(CARD_ITEM_CHARS));
      r.activity.set(key, { outcome: { kind: 'done', at: 5, line: 'Done.' } });
      r.d.childChanged(key);
    }
    r.clock.advance(CARD_DELAY_MS);
    const prompt = cardOf(r);
    expect(prompt.length).toBeLessThanOrEqual(CARD_TOTAL_CHARS);
    const chunks = prompt.split('\n- topic ').slice(1);
    expect(chunks).toHaveLength(3);
    for (const chunk of chunks) {
      const [body] = bodies(chunk, 'reply');
      if (body) expect(body.length).toBeLessThanOrEqual(CARD_ITEM_CHARS);
    }
    // The third entry really is there, with its heading and its cut notice — not just two entries
    // whose last one the assertion happened to find.
    expect(chunks[2]).toContain('  reply: ');
    expect(chunks[2]).toContain(`${CARD_ITEM_CHARS} chars total, cut at`);
  });

  it('lists at most CARD_MAX_ENTRIES and folds the rest into one line', async () => {
    const r = rig();
    const keys = Array.from({ length: CARD_MAX_ENTRIES + 3 }, (_, i) => `web#main#a${String(i).padStart(7, '0')}`);
    for (const key of keys) {
      r.parents.set(key, P);
      r.bound.set(key, 'cc');
      r.activity.set(key, { outcome: { kind: 'done', at: 5, line: 'Done.' } });
      r.replies.set(key, 'short reply');
    }
    for (const key of keys) await r.d.handle(P, { kind: 'task-send', topic: key.slice('web#main#'.length), text: 'x' });
    for (const key of keys) r.d.childChanged(key);
    r.clock.advance(CARD_DELAY_MS);
    const prompt = cardOf(r);
    expect(prompt.split('\n- topic ').slice(1)).toHaveLength(CARD_MAX_ENTRIES);
    expect(prompt).toContain(`- 3 more sub-agents — see fleetherd tasks`);
    expect(prompt.length).toBeLessThanOrEqual(CARD_TOTAL_CHARS);
  });

  it('carries the whole question, while the topic row and its folded line stay one line', async () => {
    const r = await oneChild();
    const key = 'web#main#c1000000';
    const question = 'This needs a decision.\n\nWhich database should I use?\n- postgres\n- sqlite';
    r.questions.set(key, question);
    r.asking.add(key);
    r.d.childChanged(key);
    r.clock.advance(CARD_DELAY_MS);
    expect(cardOf(r)).toContain(`  question: ${question.replace(/\n/g, '\n  ')}`);
    expect(r.posted.find((p) => p.kind === 'report')?.text).toBe(
      '🔔 part (cc @ near) — waiting on a question: This needs a decision. Which database should I use? - postgres - sqlite'
    );
    const list = (await r.d.handle(P, { kind: 'task-list' })) as TaskListResult;
    expect(list.tasks[0]!.line).toBe('This needs a decision. Which database should I use? - postgres - sqlite');
  });

  it('cuts a long question at CARD_ITEM_CHARS, and says where it waits rather than pointing at the log', async () => {
    const r = await oneChild();
    const key = 'web#main#c1000000';
    r.questions.set(key, 'q'.repeat(5_000));
    r.asking.add(key);
    r.d.childChanged(key);
    r.clock.advance(CARD_DELAY_MS);
    const [body] = bodies(cardOf(r), 'question');
    expect(body!.length).toBe(CARD_ITEM_CHARS);
    expect(body).toContain('5000 chars total, cut at');
    // The ask is the gateway's own message; `task-read` reads the library, which has no row for it.
    expect(body).toContain('the question is waiting in this topic for the person to answer it');
    expect(body).not.toContain('task-read');
  });

  it('carries a failed turn\'s whole error, not its first line', async () => {
    const r = await oneChild();
    const key = 'web#main#c1000000';
    const error = `Process exited 1:\n${'  at step (file.ts:1:1)\n'.repeat(200)}`;
    r.failures.set(key, error);
    r.activity.set(key, { outcome: { kind: 'failed', at: 5, line: 'Process exited 1:', reason: 'other' } });
    r.d.childChanged(key);
    r.clock.advance(CARD_DELAY_MS);
    const [body] = bodies(cardOf(r), 'failure');
    expect(body).toBeDefined();
    expect(body!.length).toBe(CARD_ITEM_CHARS);
    expect(body).toContain('at step (file.ts:1:1)');
    expect(body).toContain(`${error.length} chars total, cut at`);
    expect(body).toContain("the whole error is in this topic's record — task-read web:main/c1000000 --turn last");
    expect(body).not.toContain('--full');
  });

  it('keeps task-status to a short preview while the card carries the long reply', async () => {
    const r = await oneChild();
    const key = 'web#main#c1000000';
    r.replies.set(key, 'x'.repeat(2_000));
    r.activity.set(key, { outcome: { kind: 'done', at: 5, line: 'Done.' } });
    const s = (await r.d.handle(P, { kind: 'task-status', topic: 'c1000000' })) as TaskStatusResult;
    expect(s.reply).toHaveLength(600);
    expect(s.reply.endsWith('…')).toBe(true);
  });

  it('is fed by a real turn end: TurnOutcomes stores the reply and childChanged carries it', async () => {
    const chain = realChain();
    await openOne(chain);
    const reply = '## Review\n\nVerdict: merge.\n\n- one\n- two';
    chain.outcomes.turnEnded('web#main#c1000000', { kind: 'done', text: reply, turn: 1 });
    chain.r.clock.advance(CARD_DELAY_MS);
    expect(cardOf(chain.r)).toContain(`  reply: ${reply.replace(/\n/g, '\n  ')}`);
  });

  it('is fed by a real failed turn: the whole error is cut, disclosed, and says where the rest is', async () => {
    const chain = realChain();
    await openOne(chain);
    const error = `Process exited 1:\n${'  at step (file.ts:1:1)\n'.repeat(400)}`;
    chain.outcomes.turnEnded('web#main#c1000000', { kind: 'failed', error: new Error(error), turn: 1 });
    chain.r.clock.advance(CARD_DELAY_MS);
    const prompt = cardOf(chain.r);
    expect(prompt).toContain('  failure: Process exited 1:');
    expect(prompt).toContain(`${error.length} chars total, cut at`);
    expect(prompt).toContain("the whole error is in this topic's turn 1 — task-read web:main/c1000000 --turn 1");
    expect(prompt).not.toContain('--turn last');
  });

  it('shows a refused turn as failed, with the reason its harness gave', async () => {
    const chain = realChain();
    await openOne(chain);
    const message = 'the agent refused this request: Quota exceeded: request rejected by the upstream gateway';
    chain.outcomes.turnEnded('web#main#c1000000', { kind: 'failed', error: new TurnFailure(message, 'limit'), turn: 1 });
    chain.r.clock.advance(CARD_DELAY_MS);
    // Not "finished with no reply": the parent reads the same sentence the chat got.
    expect(cardOf(chain.r)).toContain(`  failure: ${message}`);
  });

  it('points a cut reply at the turn it quoted, not at whatever is newest after a burst', async () => {
    const chain = realChain();
    await openOne(chain);
    const key = 'web#main#c1000000';
    const reply = `Verdict: merge after one fix.\n${'x'.repeat(5_000)}`;
    seedTurn(chain.r.history, key, [{ role: 'agent', text: reply }], 'done'); // turn 1
    chain.outcomes.turnEnded(key, { kind: 'done', text: reply, turn: 1 });
    chain.r.clock.advance(CARD_DELAY_MS);
    const prompt = cardOf(chain.r);
    expect(prompt).toContain('task-read web:main/c1000000 --turn 1 --full');
    expect(prompt).not.toContain('--reply');

    // A background burst afterwards is turn 2, and `--reply` would now answer with it.
    seedTurn(chain.r.history, key, [{ role: 'agent', text: 'burst: the deploy finished' }], 'done');
    const burst = (await chain.d.handle(P, { kind: 'task-read', topic: 'c1000000', reply: true })) as TaskReadResult;
    expect(burst.reply!.text).toBe('burst: the deploy finished');

    // The turn the card named still reads as the reply it quoted.
    const original = (await chain.d.handle(P, {
      kind: 'task-read',
      topic: 'c1000000',
      turn: '1',
      full: true,
    })) as TaskReadResult;
    expect(original.messages.map((m) => m.text)).toContain(reply);
  });

  it('reads a reply past the 20k log cut whole when the card names its turn', async () => {
    const r = await oneChild();
    const reply = 'r'.repeat(30_016);
    seedTurn(r.history, 'web#main#c1000000', [{ role: 'agent', text: reply }], 'done');
    // The card points here for the rest of a cut reply: a single turn is bounded by the library's
    // 200k, not by the 20k that keeps a --full log readable.
    const whole = (await r.d.handle(P, {
      kind: 'task-read',
      topic: 'c1000000',
      turn: '1',
      full: true,
    })) as TaskReadResult;
    expect(whole.messages).toHaveLength(1);
    expect(whole.messages[0]!.text).toBe(reply);
    // `--turns` is a log read and keeps the smaller cut.
    const log = (await r.d.handle(P, { kind: 'task-read', topic: 'c1000000', turns: 1, full: true })) as TaskReadResult;
    expect(log.messages[0]!.text).not.toBe(reply);
    expect(log.messages[0]!.text).toContain('later characters');
  });

  it('points a cut error at the turn it came from, so a later burst cannot hide it', async () => {
    const chain = realChain();
    await openOne(chain);
    const key = 'web#main#c1000000';
    const error = `Process exited 1:\n${'  at step (file.ts:1:1)\n'.repeat(300)}`;
    seedTurn(chain.r.history, key, [{ role: 'user', text: 'go' }], 'failed', error); // turn 1
    chain.outcomes.turnEnded(key, { kind: 'failed', error: new Error(error), turn: 1 });
    chain.r.clock.advance(CARD_DELAY_MS);
    const prompt = cardOf(chain.r);
    expect(prompt).toContain("the whole error is in this topic's turn 1 — task-read web:main/c1000000 --turn 1");
    expect(prompt).not.toContain('--turn last');

    // A burst after the failure makes turn 2 "last"; the card named turn 1.
    seedTurn(chain.r.history, key, [{ role: 'agent', text: 'burst' }], 'done');
    const original = (await chain.d.handle(P, { kind: 'task-read', topic: 'c1000000', turn: '1' })) as TaskReadResult;
    expect(original.turn!.outcome).toBe('failed');
    expect(original.turn!.detail).toBe(error);
    const positional = (await chain.d.handle(P, { kind: 'task-read', topic: 'c1000000', turn: 'last' })) as TaskReadResult;
    expect(positional.turn!.outcome).toBe('done');
  });

  it('does not tell the parent about a turn nobody handed it and the person did not write in', async () => {
    const r = rig();
    await r.d.handle(P, task('cc', 'a'));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();
    r.activity.set('web#main#c1000000', { outcome: { kind: 'done', at: 5 } });
    r.d.childChanged('web#main#c1000000');
    r.clock.advance(CARD_DELAY_MS);
    expect(r.calls.filter(([c]) => c === 'prompt')).toHaveLength(1);
    // Reported; a turn nobody wrote — a scheduled run there, say — ends.
    r.d.childChanged('web#main#c1000000');
    r.clock.advance(CARD_DELAY_MS);
    expect(r.calls.filter(([c]) => c === 'prompt')).toHaveLength(1);
    // Handed something again by the parent: its end is news again.
    await r.d.handle(P, { kind: 'task-send', topic: 'c1000000', text: 'more' });
    r.d.childChanged('web#main#c1000000');
    r.clock.advance(CARD_DELAY_MS);
    expect(r.calls.filter(([c]) => c === 'prompt')).toHaveLength(2);
  });

  it('tells the parent how a turn ends that the sub-agent\'s own background command woke', async () => {
    // 2026-12-21: a part put a training run in the background and was woken by it twice; the parent
    // heard only "started in the background" and sat idle until the person told it to go on.
    const r = rig();
    await r.d.handle(P, task('cc', 'a'));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();
    const C = 'web#main#c1000000';
    r.activity.set(C, { outcome: { kind: 'done', at: 5, line: 'training in the background' } });
    r.d.childChanged(C);
    r.clock.advance(CARD_DELAY_MS);
    expect(r.calls.filter(([c]) => c === 'prompt')).toHaveLength(1);

    r.d.carryOn(C);
    r.activity.set(C, { outcome: { kind: 'done', at: 9, line: 'trained and evaluated' } });
    r.replies.set(C, 'trained and evaluated');
    r.d.childChanged(C);
    r.clock.advance(CARD_DELAY_MS);
    const sent = r.calls.filter(([c]) => c === 'prompt');
    expect(sent).toHaveLength(2);
    expect((sent[1]![1] as { prompt: string }).prompt).toContain('trained and evaluated');

    // That wake is one turn's news, not a standing subscription.
    r.d.childChanged(C);
    r.clock.advance(CARD_DELAY_MS);
    expect(r.calls.filter(([c]) => c === 'prompt')).toHaveLength(2);
  });

  it('tells nobody about a topic nothing opened', () => {
    const r = rig();
    r.bound.set('web#main#bbbbbbbb', 'cc');
    r.d.childChanged('web#main#bbbbbbbb');
    r.clock.advance(CARD_DELAY_MS);
    expect(r.calls.filter(([c]) => c === 'prompt')).toEqual([]);
  });

  it('keeps nothing for a background command that wakes a topic nothing opened', () => {
    const r = rig();
    r.bound.set('web#main#bbbbbbbb', 'cc');
    r.d.carryOn('web#main#bbbbbbbb');
    r.d.childChanged('web#main#bbbbbbbb');
    r.clock.advance(CARD_DELAY_MS);
    expect(r.calls.filter(([c]) => c === 'prompt')).toEqual([]);
  });

  it('skips a sub-agent that started again before the card went', async () => {
    const r = rig();
    await r.d.handle(P, task('cc', 'a'));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();
    r.activity.set('web#main#c1000000', { outcome: { kind: 'done', at: 5 } });
    r.d.childChanged('web#main#c1000000');
    r.busy.add('web#main#c1000000');
    r.clock.advance(CARD_DELAY_MS);
    expect(r.calls.filter(([c]) => c === 'prompt')).toEqual([]);
  });
});

describe('Delegation: a sub-agent with sub-agents of its own', () => {
  const C = 'web#main#c1000000';
  const G = 'web#main#c2000000';
  const prompts = (r: ReturnType<typeof rig>) =>
    r.calls.filter(([c]) => c === 'prompt').map(([, o]) => o as { key: string; prompt: string });
  const ends = (r: ReturnType<typeof rig>, key: string, reply: string): void => {
    r.activity.set(key, { outcome: { kind: 'done', at: 9, line: reply } });
    r.replies.set(key, reply);
    r.d.childChanged(key);
  };

  it('tells the top about every turn its part ends after news from the part\'s own parts', async () => {
    // 2026-12-15: chapter coordinators handed writing and reviews to parts of their own, and the
    // conversation above heard of each coordinator's first turn only — never that the chapter was done.
    const r = rig();
    await r.d.handle(P, task('cc', 'run chapter 14'));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();
    ends(r, C, 'Writer proposed.');
    r.clock.advance(CARD_DELAY_MS);
    expect(prompts(r).map((p) => p.key)).toEqual([P]);

    await r.d.handle(C, task('cx', 'write chapter 14'));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();
    expect(r.parents.get(G)).toBe(C);
    ends(r, G, 'Chapter written.');
    r.clock.advance(CARD_DELAY_MS);
    // The writer's end goes to the coordinator only, never past it.
    expect(prompts(r).map((p) => p.key)).toEqual([P, C]);

    // The turn that card woke in the coordinator ends: the top hears of it.
    ends(r, C, 'Chapter 14 done.');
    r.clock.advance(CARD_DELAY_MS);
    expect(prompts(r).map((p) => p.key)).toEqual([P, C, P]);
    expect(prompts(r)[2]!.prompt).toContain('reply: Chapter 14 done.');

    // And a turn of the coordinator nothing woke it into is still nobody's news.
    ends(r, C, 'Tidied up on my own.');
    r.clock.advance(CARD_DELAY_MS);
    expect(prompts(r)).toHaveLength(3);
  });
});

describe('Delegation: an end held while the sub-agent\'s background work runs', () => {
  // 2026-12-21: a part restarted a batch run in the background twice, and each time its parent was
  // woken by "turn ended" only to answer "progress noted" — the work was still running.
  const C1 = 'web#main#c1000000';
  const C2 = 'web#main#c2000000';

  const started = async (r: ReturnType<typeof rig>, texts: string[]): Promise<void> => {
    for (const text of texts) await r.d.handle(P, task('cc', text));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();
  };
  /** The turn ends normally; `background` says whether work it started is still going. */
  const ends = (r: ReturnType<typeof rig>, key: string, reply: string, background: boolean): void => {
    r.busy.delete(key);
    r.replies.set(key, reply);
    r.activity.set(key, { outcome: { kind: 'done', at: r.clock.now(), line: reply } });
    if (background) r.waiting.add(key);
    else r.waiting.delete(key);
    r.d.childChanged(key);
    r.clock.advance(CARD_DELAY_MS);
  };
  const prompts = (r: ReturnType<typeof rig>) => r.calls.filter(([c]) => c === 'prompt').map(([, v]) => (v as { prompt: string }).prompt);

  it('tells the parent nothing until the turn that work wakes has ended', async () => {
    const r = rig();
    await started(r, ['a']);
    ends(r, C1, 'Restarted the batch in the background; it wakes me when done.', true);
    expect(prompts(r)).toEqual([]);

    // The command ends and wakes the sub-agent: that turn reports for itself.
    r.waiting.delete(C1);
    r.d.carryOn(C1);
    r.busy.add(C1);
    r.clock.advance(10 * 60_000);
    ends(r, C1, 'All 32 chapters done.', false);
    expect(prompts(r)).toHaveLength(1);
    expect(prompts(r)[0]).toContain('reply: All 32 chapters done.');
    expect(prompts(r)[0]).not.toContain('Restarted the batch');
    // Nothing more fires for the held end.
    r.clock.advance(BACKGROUND_HOLD_MS);
    expect(prompts(r)).toHaveLength(1);
  });

  it('tells the parent once BACKGROUND_HOLD_MS has passed that the work is still running', async () => {
    const r = rig();
    await started(r, ['a']);
    ends(r, C1, 'Training in the background.', true);
    r.clock.advance(BACKGROUND_HOLD_MS - CARD_DELAY_MS - 1);
    expect(prompts(r)).toEqual([]);
    r.clock.advance(1);
    r.clock.advance(CARD_DELAY_MS);
    expect(prompts(r)).toHaveLength(1);
    const card = prompts(r)[0]!;
    expect(card).toContain('0 of 1 sub-agent has ended its turn or stopped; 1 waiting on its own background work.');
    expect(card).toContain('turn ended 30 min ago; its background tasks are still running');
    expect(card).toContain('reply: Training in the background.');
    // Told once: the next word is the turn the work wakes.
    r.d.childChanged(C1);
    r.clock.advance(BACKGROUND_HOLD_MS + CARD_DELAY_MS);
    expect(prompts(r)).toHaveLength(1);
  });

  it('lets the held end go when the work ends without waking the sub-agent', async () => {
    const r = rig();
    await started(r, ['a']);
    ends(r, C1, 'Waiting on the export.', true);
    expect(prompts(r)).toEqual([]);
    r.waiting.delete(C1);
    r.d.backgroundSettled(C1);
    r.clock.advance(CARD_DELAY_MS);
    expect(prompts(r)).toHaveLength(1);
    expect(prompts(r)[0]).toContain('· turn ended');
    expect(prompts(r)[0]).toContain('reply: Waiting on the export.');
  });

  it('sends a failure at once, background work or not', async () => {
    const r = rig();
    await started(r, ['a']);
    r.failures.set(C1, 'the API went away');
    r.activity.set(C1, { outcome: { kind: 'failed', at: r.clock.now(), line: 'the API went away' } });
    r.waiting.add(C1);
    r.d.childChanged(C1);
    r.clock.advance(CARD_DELAY_MS);
    expect(prompts(r)).toHaveLength(1);
    expect(prompts(r)[0]).toContain('failure: the API went away');
  });

  it('keeps the batch waiting with it: a sibling\'s end goes on the card the work\'s end is on', async () => {
    const r = rig();
    await started(r, ['a', 'b']);
    r.busy.add(C2);
    ends(r, C1, 'Started the run in the background.', true);
    ends(r, C2, 'B done.', false);
    expect(prompts(r)).toEqual([]);
    r.waiting.delete(C1);
    r.d.backgroundSettled(C1);
    r.clock.advance(CARD_DELAY_MS);
    expect(prompts(r)).toHaveLength(1);
    expect(prompts(r)[0]).toContain('reply: B done.');
    expect(prompts(r)[0]).toContain('reply: Started the run in the background.');
  });

  it('keeps nothing for a topic nothing opened', () => {
    const r = rig();
    r.bound.set('web#main#bbbbbbbb', 'cc');
    r.waiting.add('web#main#bbbbbbbb');
    r.d.backgroundSettled('web#main#bbbbbbbb');
    r.clock.advance(BACKGROUND_HOLD_MS + CARD_DELAY_MS);
    expect(prompts(r)).toEqual([]);
  });
});

describe('Delegation: one card per batch, none for what the agent already read', () => {
  const C1 = 'web#main#c1000000';
  const C2 = 'web#main#c2000000';
  const C3 = 'web#main#c3000000';

  /** `texts.length` parts on one card, every one of them working. */
  const started = async (r: ReturnType<typeof rig>, texts: string[]): Promise<void> => {
    for (const text of texts) await r.d.handle(P, task('cc', text));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();
  };
  const working = (r: ReturnType<typeof rig>, ...keys: string[]) => keys.forEach((k) => r.busy.add(k));
  const done = (r: ReturnType<typeof rig>, key: string, reply: string): void => {
    r.busy.delete(key);
    r.replies.set(key, reply);
    r.activity.set(key, { outcome: { kind: 'done', at: 5, line: reply } });
    r.d.childChanged(key);
    r.clock.advance(CARD_DELAY_MS);
  };
  const prompts = (r: ReturnType<typeof rig>) => r.calls.filter(([c]) => c === 'prompt').map(([, v]) => (v as { prompt: string }).prompt);

  it('holds an ended part until the rest of its batch has ended, then sends them on one card', async () => {
    const r = rig();
    await started(r, ['a', 'b', 'c']);
    working(r, C1, C2, C3);
    done(r, C1, 'A done.');
    done(r, C2, 'B done.');
    expect(prompts(r)).toEqual([]);
    done(r, C3, 'C done.');
    expect(prompts(r)).toHaveLength(1);
    const card = prompts(r)[0]!;
    expect(card).toMatch(/^\[sub-agent updates\] 3 of 3 sub-agents have ended their turn or stopped\./);
    for (const reply of ['A done.', 'B done.', 'C done.']) expect(card).toContain(`reply: ${reply}`);
    // Over: a later end of one of them is news on its own.
    working(r, C1);
    await r.d.handle(P, { kind: 'task-send', topic: 'c1000000', text: 'one more thing' });
    done(r, C1, 'A again.');
    expect(prompts(r)).toHaveLength(2);
  });

  it('joins parts started within BATCH_WINDOW_MS on another card, and not later ones', async () => {
    const r = rig();
    await started(r, ['a']);
    r.clock.advance(BATCH_WINDOW_MS - PROPOSAL_GATHER_MS - 1_000);
    await started(r, ['b']);
    r.clock.advance(BATCH_WINDOW_MS);
    await started(r, ['c']);
    working(r, C1, C2, C3);
    done(r, C1, 'A done.');
    expect(prompts(r)).toEqual([]);
    done(r, C2, 'B done.');
    expect(prompts(r)).toHaveLength(1);
    expect(prompts(r)[0]).not.toContain('C done.');
    expect(prompts(r)[0]).toContain('1 still working');
  });

  it('sends a failure or a question at once, with what the batch held, and the rest when they end', async () => {
    const r = rig();
    await started(r, ['a', 'b', 'c']);
    working(r, C1, C2, C3);
    done(r, C1, 'A done.');
    r.busy.delete(C2);
    r.failures.set(C2, 'the harness exited');
    r.activity.set(C2, { outcome: { kind: 'failed', at: 6, line: 'the harness exited' } });
    r.d.childChanged(C2);
    r.clock.advance(CARD_DELAY_MS);
    expect(prompts(r)).toHaveLength(1);
    expect(prompts(r)[0]).toContain('reply: A done.');
    expect(prompts(r)[0]).toContain('failure: the harness exited');
    r.asking.add(C3);
    r.questions.set(C3, 'Which branch?');
    r.d.childChanged(C3);
    r.clock.advance(CARD_DELAY_MS);
    expect(prompts(r)).toHaveLength(2);
    expect(prompts(r)[1]).toContain('question: Which branch?');
  });

  it('sends at once a turn the person wrote into', async () => {
    const r = rig();
    await started(r, ['a', 'b']);
    working(r, C1, C2);
    r.d.personWrote(C1, { text: 'use the other API', attachments: [], turn: 2 });
    done(r, C1, 'Switched.');
    expect(prompts(r)).toHaveLength(1);
    expect(prompts(r)[0]).toContain('use the other API');
  });

  it('sends a refusal at once, saying it was refused and can be handed out again', async () => {
    const r = rig();
    await started(r, ['a', 'b']);
    working(r, C1, C2);
    r.busy.delete(C1);
    r.replies.set(C1, 'This request was blocked.');
    r.activity.set(C1, { outcome: { kind: 'done', at: 6, line: 'This request was blocked.', refused: true } });
    r.d.childChanged(C1);
    r.clock.advance(CARD_DELAY_MS);
    expect(prompts(r)).toHaveLength(1);
    expect(prompts(r)[0]).toContain(
      '· refused by the model — not a failure of the work; it can be handed out again (task-send, or task-new to another agent)'
    );
    expect(prompts(r)[0]).toContain('reply: This request was blocked.');
    expect(r.posted.find((p) => p.kind === 'report')?.text).toMatch(/^🔔 .* — refused by the model/);
  });

  it('sends what it held once BATCH_HOLD_MS has passed, and the batch is over', async () => {
    const r = rig();
    await started(r, ['a', 'b']);
    working(r, C1, C2);
    done(r, C1, 'A done.');
    // The hold began when the end was gathered (`done` has advanced past CARD_DELAY_MS already).
    r.clock.advance(BATCH_HOLD_MS - 1);
    expect(prompts(r)).toEqual([]);
    r.clock.advance(1);
    r.clock.advance(CARD_DELAY_MS);
    expect(prompts(r)).toHaveLength(1);
    expect(prompts(r)[0]).toContain('reply: A done.');
    done(r, C2, 'B done.');
    expect(prompts(r)).toHaveLength(2);
    expect(prompts(r)[1]).not.toContain('A done.');
  });

  it('stops waiting for a part that was stopped', async () => {
    const r = rig();
    await started(r, ['a', 'b']);
    working(r, C1, C2);
    done(r, C1, 'A done.');
    r.busy.delete(C2);
    r.d.childStopped(C2);
    r.clock.advance(CARD_DELAY_MS);
    expect(prompts(r)).toHaveLength(1);
    expect(prompts(r)[0]).toContain('reply: A done.');
  });

  it('holds nothing for an ending parent, and wakes it for nothing later', async () => {
    const r = rig();
    await started(r, ['a', 'b']);
    working(r, C1, C2);
    done(r, C1, 'A done.');
    r.d.endTopic(P);
    r.clock.advance(BATCH_HOLD_MS);
    r.clock.advance(CARD_DELAY_MS);
    expect(prompts(r)).toEqual([]);
  });

  it('gathers while the agent is busy, and writes one card when it is free', async () => {
    const r = rig();
    await r.d.handle(P, task('cc', 'a'));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();
    r.clock.advance(BATCH_WINDOW_MS);
    await started(r, ['b']);
    working(r, C1, C2, P);
    done(r, C1, 'A done.');
    r.clock.advance(CARD_DELAY_MS * 10);
    done(r, C2, 'B done.');
    expect(prompts(r)).toEqual([]);
    r.busy.delete(P);
    r.clock.advance(CARD_DELAY_MS);
    expect(prompts(r)).toHaveLength(1);
    expect(prompts(r)[0]).toContain('reply: A done.');
    expect(prompts(r)[0]).toContain('reply: B done.');
  });

  it('leaves off the card a turn the agent read with task-read, and sends none when it read them all', async () => {
    const r = rig();
    await started(r, ['a', 'b']);
    working(r, C1, C2, P);
    const turns = new Map<string, number>();
    for (const [key, reply] of [[C1, 'A done.'], [C2, 'B done.']] as const) {
      turns.set(key, seedTurn(r.history, key, [{ role: 'user', text: 'go' }, { role: 'agent', text: reply }]));
      done(r, key, reply);
    }
    const replyOf = r.registry.replyOf;
    r.registry.replyOf = (k: string) => {
      const got = replyOf(k);
      return got && turns.has(k) ? { ...got, turn: turns.get(k) } : got;
    };
    // The agent, still in its turn, reads one reply whole and the other's messages.
    await r.d.handle(P, { kind: 'task-read', topic: 'c1000000', reply: true });
    r.busy.delete(P);
    r.clock.advance(CARD_DELAY_MS);
    expect(prompts(r)).toHaveLength(1);
    expect(prompts(r)[0]).toContain('reply: B done.');
    expect(prompts(r)[0]).not.toContain('A done.');
    expect(r.posted.filter((p) => p.text.startsWith('🔔')).map((p) => p.text)).toEqual([expect.stringContaining('B done.')]);
    // Read in full before its next end: nothing to tell.
    working(r, C2);
    turns.set(C2, seedTurn(r.history, C2, [{ role: 'agent', text: 'B again.' }]));
    r.busy.delete(C2);
    await r.d.handle(P, { kind: 'task-read', topic: 'c2000000' });
    done(r, C2, 'B again.');
    expect(prompts(r)).toHaveLength(1);
  });

  it('does not count a read of a turn still running', async () => {
    const r = rig();
    await started(r, ['a']);
    working(r, C1);
    const turn = seedTurn(r.history, C1, [{ role: 'agent', text: 'Halfway.' }], 'running');
    await r.d.handle(P, { kind: 'task-read', topic: 'c1000000' });
    const replyOf = r.registry.replyOf;
    r.registry.replyOf = (k: string) => {
      const got = replyOf(k);
      return got && k === C1 ? { ...got, turn } : got;
    };
    done(r, C1, 'Finished.');
    expect(prompts(r)).toHaveLength(1);
    expect(prompts(r)[0]).toContain('reply: Finished.');
  });
});

describe('Delegation: what the person writes in a sub-agent’s topic', () => {
  const C = 'web#main#c1000000';

  /** One sub-agent opened by P, its handed-out first turn already reported, so only what follows counts. */
  const reported = async () => {
    const r = rig();
    await r.d.handle(P, task('cc', 'a'));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();
    r.activity.set(C, { outcome: { kind: 'done', at: 5, line: 'Done.' } });
    r.replies.set(C, 'Done.');
    r.d.childChanged(C);
    r.clock.advance(CARD_DELAY_MS);
    return r;
  };

  const prompts = (r: ReturnType<typeof rig>) =>
    r.calls.filter(([c]) => c === 'prompt').map(([, o]) => o as { key: string; prompt: string });

  /** A turn in C ending normally with `reply`, as TurnOutcomes would report it. */
  const ends = (r: ReturnType<typeof rig>, reply: string, key = C): void => {
    r.activity.set(key, { outcome: { kind: 'done', at: 9, line: reply.split('\n')[0]! } });
    r.replies.set(key, reply);
    r.d.childChanged(key);
  };

  it('tells the parent about a turn the person started there, their words above the reply', async () => {
    const r = await reported();
    r.d.personWrote(C, { text: 'also cover the CLI,\nnot only the API', attachments: [], turn: 2 });
    ends(r, 'Done: CLI covered too.');
    r.clock.advance(CARD_DELAY_MS);
    const sent = prompts(r);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.key).toBe(P);
    expect(sent[1]!.prompt.split('\n')).toEqual([
      '[sub-agent updates] 1 of 1 sub-agent has ended its turn or stopped.',
      '- topic web:main/c1000000 · "part" · cc @ near in ~/workspace/fleetherd · turn ended',
      '  the person wrote to it directly: also cover the CLI,',
      '  not only the API',
      '  reply: Done: CLI covered too.',
      '  link: ?t=c1000000',
    ]);
    expect(r.posted.filter((p) => p.kind === 'report').at(-1)?.text).toBe(
      '🔔 part (cc @ near) — turn ended after you wrote there: Done: CLI covered too.'
    );
  });

  it('leaves a handed-out turn’s card as it was when the person wrote nothing', async () => {
    const r = await reported();
    expect(prompts(r)[0]!.prompt).not.toContain('the person wrote');
    expect(r.posted.find((p) => p.kind === 'report')?.text).toBe('🔔 part (cc @ near) — turn ended: Done.');
  });

  it('cuts long words at CARD_SAID_CHARS, saying how long they were and which turn holds them, and keeps the reply whole', async () => {
    const r = await reported();
    r.d.personWrote(C, { text: 'w'.repeat(5_000), attachments: [], turn: 3 });
    ends(r, 'Read it all. Verdict: fine.');
    r.clock.advance(CARD_DELAY_MS);
    const card = prompts(r)[1]!.prompt;
    const said = card.split('\n  the person wrote to it directly: ')[1]!.split('\n  reply: ')[0]!.replace(/\n {2}/g, '\n');
    expect(said.length).toBe(CARD_SAID_CHARS);
    expect(said).toContain('5000 chars total, cut at');
    expect(said).toContain("all of it is in this topic's turn 3 — task-read web:main/c1000000 --turn 3 --role user --full");
    expect(card).toContain('  reply: Read it all. Verdict: fine.');
    expect(card.length).toBeLessThanOrEqual(CARD_TOTAL_CHARS);
  });

  it('names the attachments in the heading, and points at every user row when the words span turns', async () => {
    const r = await reported();
    r.d.personWrote(C, { text: 'see the log', attachments: ['build.log'], turn: 2 });
    r.d.personWrote(C, { text: '', attachments: ['shot.png'], turn: 3 });
    r.d.personWrote(C, { text: 'x'.repeat(3_000), attachments: [], turn: 3 });
    ends(r, 'Fixed.');
    r.clock.advance(CARD_DELAY_MS);
    const card = prompts(r)[1]!.prompt;
    expect(card).toContain('  the person wrote to it directly, attaching build.log, shot.png: see the log\n  xxx');
    expect(card).toContain('all of it is in this topic — task-read web:main/c1000000 --role user --full');
  });

  it('merges words the person sent into a running handed-out turn into that turn’s one card', async () => {
    const r = await reported();
    await r.d.handle(P, { kind: 'task-send', topic: 'c1000000', text: 'now the docs' });
    // The harness took the person's message into the turn task-send started (steer: joined).
    r.d.personWrote(C, { text: 'and keep it short', attachments: [], turn: 2 });
    ends(r, 'Docs done, short.');
    r.clock.advance(CARD_DELAY_MS);
    const sent = prompts(r);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.prompt).toContain('  the person wrote to it directly: and keep it short\n  reply: Docs done, short.');
  });

  it('waits for the person’s queued turn behind a handed-out one, and sends one card for both', async () => {
    const r = await reported();
    await r.d.handle(P, { kind: 'task-send', topic: 'c1000000', text: 'now the docs' });
    ends(r, 'Docs done.');
    // A harness with no steer: the person's message waited, and starts as the next turn before the card goes.
    r.busy.add(C);
    r.d.personWrote(C, { text: 'and the README', attachments: [], turn: 3 });
    r.clock.advance(CARD_DELAY_MS);
    expect(prompts(r)).toHaveLength(1);
    r.busy.delete(C);
    ends(r, 'README done.');
    r.clock.advance(CARD_DELAY_MS);
    const sent = prompts(r);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.prompt).toContain('  the person wrote to it directly: and the README\n  reply: README done.');
  });

  it('wakes the parent once per round, and never repeats words a card already carried', async () => {
    const r = await reported();
    for (const [i, words] of ['first ask', 'second ask'].entries()) {
      r.d.personWrote(C, { text: words, attachments: [], turn: i + 2 });
      ends(r, `answer ${i + 1}`);
      r.clock.advance(CARD_DELAY_MS);
    }
    const sent = prompts(r);
    expect(sent).toHaveLength(3);
    expect(sent[1]!.prompt).toContain('directly: first ask\n  reply: answer 1');
    expect(sent[2]!.prompt).toContain('directly: second ask\n  reply: answer 2');
    expect(sent[2]!.prompt).not.toContain('first ask');
  });

  it('shows the words on a question card once, and the end of that turn without them', async () => {
    const r = await reported();
    r.d.personWrote(C, { text: 'use the other database', attachments: [], turn: 2 });
    r.questions.set(C, 'postgres or sqlite?');
    r.asking.add(C);
    r.d.childChanged(C);
    r.clock.advance(CARD_DELAY_MS);
    expect(prompts(r)[1]!.prompt).toContain('directly: use the other database\n  question: postgres or sqlite?');
    r.asking.delete(C);
    ends(r, 'Switched to sqlite.');
    r.clock.advance(CARD_DELAY_MS);
    const last = prompts(r)[2]!.prompt;
    expect(last).toContain('  reply: Switched to sqlite.');
    expect(last).not.toContain('the person wrote');
  });

  it('keeps what the person wrote before a /stop for the next card from that topic', async () => {
    const r = await reported();
    r.d.personWrote(C, { text: 'try the slow path', attachments: [], turn: 2 });
    // Stopped: TurnOutcomes reports nothing, so no card goes and nothing is woken.
    r.clock.advance(CARD_DELAY_MS);
    expect(prompts(r)).toHaveLength(1);
    await r.d.handle(P, { kind: 'task-send', topic: 'c1000000', text: 'carry on' });
    ends(r, 'Carried on.');
    r.clock.advance(CARD_DELAY_MS);
    expect(prompts(r)[1]!.prompt).toContain('directly: try the slow path\n  reply: Carried on.');
  });

  it('tells only the direct parent about a topic a sub-agent opened', async () => {
    const r = await reported();
    const G = 'web#main#g1000000';
    r.parents.set(G, C);
    r.bound.set(G, 'cx');
    r.d.personWrote(G, { text: 'grandchild, check X', attachments: [], turn: 1 });
    ends(r, 'X checked.', G);
    r.clock.advance(CARD_DELAY_MS);
    const sent = prompts(r);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.key).toBe(C);
    expect(sent[1]!.prompt).toContain('- topic web:main/g1000000');
    expect(sent.filter((p) => p.key === P)).toHaveLength(1);
  });

  it('names the topic by its stored title on the start card and on the card quoting the person', async () => {
    const r = rig();
    // Only the store knows this name: `channels` still lists the topic as "[cc] part".
    const names = new Map<string, string>([[P, '[cc] Release']]);
    (r.registry as { conversationTitle: (k: string) => string | undefined }).conversationTitle = (k) => names.get(k);
    await r.d.handle(P, task('cc', 'count the lines', { title: 'Count lines' }));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();
    names.set(C, '[cc] Count lines');
    const started = r.posted.find((p) => p.kind === 'dispatch')?.text ?? '';
    expect(started.split('\n')[0]).toBe('**cc** — a sub-agent, in a topic of its own under this one:');
    expect(started).toContain('[Count lines](?t=c1000000)');
    r.d.personWrote(C, { text: 'and the blank ones too', attachments: [], turn: 2 });
    ends(r, 'Seven, two of them blank.');
    r.clock.advance(CARD_DELAY_MS);
    expect(prompts(r)[0]!.prompt.split('\n').slice(1, 4)).toEqual([
      '- topic web:main/c1000000 · "Count lines" · cc @ near in ~/workspace/fleetherd · turn ended',
      '  the person wrote to it directly: and the blank ones too',
      '  reply: Seven, two of them blank.',
    ]);
    expect(r.posted.filter((p) => p.kind === 'report').at(-1)?.text).toBe(
      '🔔 Count lines (cc @ near) — turn ended after you wrote there: Seven, two of them blank.'
    );
  });

  it('keeps nothing for a topic with no parent, and still reports a sub-agent topic after a restart', async () => {
    const r = rig();
    r.d.personWrote(P, { text: 'in my own topic', attachments: [], turn: 1 });
    ends(r, 'ok', P);
    r.clock.advance(CARD_DELAY_MS);
    expect(prompts(r)).toEqual([]);
    // Opened by an earlier process: nothing was handed out in this one, but the platform keeps the parent.
    r.parents.set(C, P);
    r.bound.set(C, 'cc');
    r.d.personWrote(C, { text: 'still there?', attachments: [], turn: 4 });
    ends(r, 'Yes.');
    r.clock.advance(CARD_DELAY_MS);
    expect(prompts(r)[0]!.prompt).toContain('directly: still there?\n  reply: Yes.');
  });
});

describe('naming a /super topic', () => {
  it('takes the job a /super command carries, and nothing from any other command', () => {
    expect(jobInCommand('/super 把 a.txt 改成大写\n然后汇报')).toBe('把 a.txt 改成大写\n然后汇报');
    expect(jobInCommand('/super')).toBeUndefined();
    expect(jobInCommand('/model opus')).toBeUndefined();
    expect(jobInCommand('/superb x')).toBeUndefined();
  });
});

describe('Delegation: a coordination topic an external caller opened', () => {
  const E = 'web#main#eeeeeeee';
  const C = 'web#main#c1000000';
  const at = (key: string): TopicAt => ({ platform: 'web', address: addrOf(key) });

  /** A rig where E is `gem`'s coordination topic: no agent bound, a record saying whose it is. */
  const external = (opts: Parameters<typeof rig>[0] = {}) => {
    const r = rig(opts);
    r.deps.externalOf = (platform, address) =>
      platform === 'web' && address.thread === addrOf(E).thread
        ? { caller: 'gem', platform: 'web', address: addrOf(E), title: '[gem] Trip' }
        : undefined;
    return r;
  };

  it('puts every sub-task on the card, whatever delegation.confirm says, and says nothing will tell the caller', async () => {
    for (const confirm of [false, 'first'] as const) {
      const r = external({ answer: null });
      r.deps.config.delegation.confirm = confirm;
      const res = (await r.d.handleExternal(E, task('cc', 'Book the hotel'), at(E))) as TaskNewResult;
      expect(res.result).toMatch(/waiting for the person to tap Start/);
      expect(res.result).toMatch(/nobody tells you .* check with list/);
      r.clock.advance(PROPOSAL_GATHER_MS);
      await settle();
      expect(r.cards).toHaveLength(1);
      expect(r.cards[0]!.text).toMatch(/^\*\*gem \(external\) wants to start a sub-agent\*\*/);
      // Nobody reads a typed reply here: the card does not invite one.
      expect(r.cards[0]!.text).toContain('gem is outside this gateway and does not read this topic. Cancel refuses');
      expect(r.cards[0]!.text).not.toContain('say what to change');
      expect(r.calls.filter(([c]) => c === 'openTask')).toEqual([]);
    }
  });

  it('needs the agent named, and never offers task-send', async () => {
    const r = external();
    await expect(r.d.handleExternal(E, task(undefined, 'x'), at(E))).rejects.toThrow(/name the agent/);
    await expect(r.d.handleExternal(E, { kind: 'task-send', topic: 'c1000000', text: 'rm -rf' }, at(E))).rejects.toThrow(/not offered/);
    await expect(r.d.handleExternal(P, { kind: 'task-agents' }, at(P))).rejects.toThrow(/not a coordination topic/);
  });

  it('starts on Start, under the topic, with the caller named above the task', async () => {
    const r = external();
    await r.d.handleExternal(E, task('cc', 'Book the hotel'), at(E));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();
    const opened = r.calls.filter(([c]) => c === 'openTask').map(([, o]) => o as { parent: ConversationAddress; header: string });
    expect(opened.map((o) => keyOf(o.parent))).toEqual([E]);
    expect(opened[0]!.header).toBe('**↳ From gem (external) · [Trip](?t=eeeeeeee)**');
    expect(r.posted.find((p) => p.to === E && p.kind === 'dispatch')?.text).toMatch(/started by gem \(external\)/);
  });

  it('shows what its sub-tasks did in the topic, and runs no turn there', async () => {
    const r = external();
    await r.d.handleExternal(E, task('cc', 'Book the hotel'), at(E));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();
    r.activity.set(C, { outcome: { kind: 'done', at: 5, line: 'Booked.' } });
    r.replies.set(C, 'Booked: the one by the station.');
    r.d.childChanged(C);
    r.clock.advance(CARD_DELAY_MS);
    await settle();
    expect(r.posted.filter((p) => p.to === E && p.kind === 'report').map((p) => p.text)).toEqual([
      '🔔 part (cc @ near) — turn ended: Booked.',
    ]);
    expect(r.calls.filter(([c]) => c === 'prompt')).toEqual([]);
    // …and the caller reads it itself.
    const list = (await r.d.handleExternal(E, { kind: 'task-list' }, at(E))) as TaskListResult;
    expect(list.tasks.map((t) => [t.topic, t.stage])).toEqual([['web:main/c1000000', 'review']]);
  });

  it('says in a caller\'s own terms when a sub-task has no reply yet', async () => {
    const r = external();
    await r.d.handleExternal(E, task('cc', 'Book the hotel'), at(E));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();
    seedTurn(r.history, C, [{ role: 'user', text: 'go' }], 'running');
    const read = (await r.d.handleExternal(E, { kind: 'task-read', topic: 'c1000000', reply: true }, at(E))) as TaskReadResult;
    expect(read.reply).toBeUndefined();
    expect(read.note).toMatch(/no turn in this topic has ended normally yet/);
    expect(read.note).toMatch(/status shows where it is/);
    expect(read.note).not.toMatch(/--turn last|\/new|current generation/);
  });

  it('ends the sub-tasks under a coordination topic when the web UI asks', async () => {
    // No lane for E: a coordination topic has never run a turn, so `place` must use the given at.
    const r = external({ noLane: E });
    await r.d.handleExternal(E, task('cc', 'Book the hotel'), at(E));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();

    const ended = r.d.endTopic(E, new Set(['c1000000']), at(E));
    expect(ended).toEqual([{ topic: 'c1000000', outcome: 'ended' }]);
    expect(r.calls).toContainEqual(['kill', C]);
  });

  it('lists the agents as from no machine of the gateway', async () => {
    const r = external();
    const res = (await r.d.handleExternal(E, { kind: 'task-agents' }, at(E))) as TaskAgentsResult;
    expect(res.agents.every((a) => a.here === false)).toBe(true);
    expect(r.d.externalAgents().agents.map((a) => a.id)).toEqual(['oc2', 'cc', 'cx', 'local']);
  });

  it('acts only on its own sub-tasks, and says who stopped one', async () => {
    const r = external();
    await r.d.handleExternal(E, task('cc', 'Book the hotel'), at(E));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();
    r.busy.add(C);
    await expect(r.d.handleExternal(E, { kind: 'task-status', topic: 'web:main/c9999999' }, at(E))).rejects.toThrow(
      /not a sub-task under a topic you opened/
    );
    const stopped = (await r.d.handleExternal(E, { kind: 'task-stop', topic: 'c1000000' }, at(E))) as TaskActionResult;
    expect(stopped.result).toMatch(/^Stopped\./);
    expect(r.posted.find((p) => p.to === C && p.text.startsWith('⏹'))?.text).toBe('⏹ Stopped by gem (external) in [Trip](?t=eeeeeeee).');
  });

  it('on a hosted topic, still waits on Start card and forbids task-send, while waking the bound agent on updates', async () => {
    const r = rig();
    r.deps.config.delegation.confirm = false;
    r.bound.set(P, 'oc2');

    // Still refuses external-forbidden actions even with hosted: true.
    await expect(r.d.handleExternal(P, { kind: 'task-send', topic: 'c1000000', text: 'hi' }, at(P), { hosted: true })).rejects.toThrow(/not offered/);

    // Proposal waits on a Start card despite delegation.confirm = false, and uses native parent wording.
    const res = (await r.d.handleExternal(P, task('cc', 'Investigate bug'), at(P), { hosted: true })) as TaskNewResult;
    expect(res.result).toMatch(/you are told here as each finishes/);
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();
    expect(r.cards).toHaveLength(1);
    expect(r.cards[0]!.text).toMatch(/^\*\*oc2 wants to start a sub-agent\*\*/);
    expect(r.cards[0]!.text).toContain('To change them, say what to change instead of tapping.');

    // Sub-task attaches directly under the hosted topic and wakes the bound agent when done.
    r.activity.set(C, { outcome: { kind: 'done', at: 5, line: 'Found root cause.' } });
    r.replies.set(C, 'Found root cause.');
    r.d.childChanged(C);
    r.clock.advance(CARD_DELAY_MS);
    await settle();
    expect(r.calls.filter(([c]) => c === 'prompt')).toHaveLength(1);
  });
});

/**
 * `per_channel` folds every thread of a channel into one conversation id. The caller's address is
 * carried explicitly, so an ordinary thread in that channel is never mistaken for the caller's
 * coordination topic — and two callers' sub-tasks never meet.
 */
describe('Delegation: a shared channel key under per_channel', () => {
  // What `per_channel` gives every thread of the channel.
  const SHARED = 'web#main';
  const A: TopicAt = { platform: 'web', address: { channel: 'main', thread: 'e1000000' } };
  const B: TopicAt = { platform: 'web', address: { channel: 'main', thread: 'f0000000' } };
  const T = 'web#main#t1';

  function shared(opts: Parameters<typeof rig>[0] = {}) {
    const r = rig(opts);
    r.deps.externalOf = (platform, address) =>
      platform === 'web' && (address.thread === 'e1000000' || address.thread === 'f0000000')
        ? {
            caller: address.thread === 'e1000000' ? 'gem' : 'other',
            platform: 'web',
            address,
            title: address.thread === 'e1000000' ? '[gem] Trip' : '[other] Job',
          }
        : undefined;
    return r;
  }

  const openedParents = (r: ReturnType<typeof rig>): string[] =>
    r.calls.filter(([c]) => c === 'openTask').map(([, o]) => keyOf((o as { parent: ConversationAddress }).parent));

  it('keeps an ordinary thread out of the caller\'s topic and sub-tasks', async () => {
    const r = shared();
    r.bound.set(T, 'cc');
    // The caller opens one sub-task in its topic.
    await r.d.handleExternal(SHARED, task('cc', 'Book the hotel'), A);
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();
    // The ordinary thread opens its own.
    await r.d.handle(T, task('cc', 'Local work'));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();
    expect(openedParents(r)).toEqual(['web#main#e1000000', T]);

    const list = (await r.d.handle(T, { kind: 'task-list' })) as TaskListResult;
    expect(list.tasks.map((t) => t.topic)).toEqual(['web:main/c2000000']);
    await expect(r.d.handle(T, { kind: 'task-read', topic: 'web:main/c1000000' })).rejects.toThrow(
      /not a topic this conversation opened/
    );
    await expect(r.d.handle(T, { kind: 'task-stop', topic: 'web:main/c1000000' })).rejects.toThrow(
      /not a topic this conversation opened/
    );

    // A new one goes under the thread, never under the caller's topic.
    await r.d.handle(T, task('cc', 'More local work'));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();
    expect(openedParents(r).at(-1)).toBe(T);

    // The thread's update is its own: it is told in T, never written into the caller's topic.
    r.activity.set('web#main#c2000000', { outcome: { kind: 'done', at: 5, line: 'Done.' } });
    r.replies.set('web#main#c2000000', 'Done.');
    r.d.childChanged('web#main#c2000000');
    r.clock.advance(CARD_DELAY_MS);
    await settle();
    expect(r.posted.some((p) => p.to === keyOf(A.address) && p.kind === 'report')).toBe(false);
    expect(r.posted.some((p) => p.to === T && p.kind === 'report')).toBe(true);
    expect(r.calls.filter(([c]) => c === 'prompt')).toHaveLength(1);
  });

  it('keeps two callers\' Start cards and Starts apart', async () => {
    const r = shared({ answer: 'manual' });
    await r.d.handleExternal(SHARED, task('cc', 'A work'), A);
    await r.d.handleExternal(SHARED, task('cc', 'B work'), B);
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();

    // One card in each topic, each with only its caller's task.
    expect(r.cards).toHaveLength(2);
    const cardA = r.cards.find((c) => c.address.thread === 'e1000000')!;
    const cardB = r.cards.find((c) => c.address.thread === 'f0000000')!;
    expect(cardA.text).toContain('A work');
    expect(cardA.text).not.toContain('B work');
    expect(cardB.text).toContain('B work');
    expect(cardB.text).not.toContain('A work');

    // A taps Start on its own card: only A's task starts, under A's topic.
    const a = r.pending.find((p) => p.address.thread === 'e1000000')!;
    a.resolve(a.labels[0]!);
    await settle();
    await settle();
    const opened = r.calls.filter(([c]) => c === 'openTask').map(([, o]) => o as { parent: ConversationAddress; text: string });
    expect(opened).toHaveLength(1);
    expect(keyOf(opened[0]!.parent)).toBe('web#main#e1000000');
    expect(opened[0]!.text).toBe('A work');
  });

  it('keeps two callers\' sub-tasks apart', async () => {
    const r = shared();
    await r.d.handleExternal(SHARED, task('cc', 'A work'), A);
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();
    await r.d.handleExternal(SHARED, task('cc', 'B work'), B);
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();

    const a = (await r.d.handleExternal(SHARED, { kind: 'task-list' }, A)) as TaskListResult;
    const b = (await r.d.handleExternal(SHARED, { kind: 'task-list' }, B)) as TaskListResult;
    expect(a.tasks.map((t) => t.topic)).toEqual(['web:main/c1000000']);
    expect(b.tasks.map((t) => t.topic)).toEqual(['web:main/c2000000']);
  });
});

describe('Delegation: the review loop (task-new --review-by)', () => {
  const W = 'web#main#c1000000';
  const R = 'web#main#c2000000';
  const REVIEW = 'Check the diff against the task; run the tests it touches. End with `fleetherd task-verdict pass|nits|changes`.';
  const sha = (c: string): string => c.repeat(40);

  /** A rig whose topics' commits are `heads`, with one work topic opened and its review attached. */
  const loopRig = async (opts: { rounds?: number } = {}) => {
    const r = rig();
    const heads = new Map<string, string | undefined>();
    r.deps.headOf = async (k) => {
      const h = heads.get(k);
      return h ? { sha: h, branch: 'feat/x' } : undefined;
    };
    heads.set(W, sha('a'));
    await r.d.handle(P, { ...task('cc', 'Build it', { reviewBy: 'cx', review: REVIEW }), ...(opts.rounds ? { rounds: opts.rounds } : {}) });
    r.clock.advance(PROPOSAL_GATHER_MS);
    for (let i = 0; i < 4; i++) await settle();
    return { r, heads };
  };

  /** A turn of `key` ending normally with `reply`, filed where `--forward` reads it. */
  let at = 10;
  const ends = async (r: ReturnType<typeof rig>, key: string, reply: string): Promise<void> => {
    seedTurn(r.history, key, [
      { role: 'user', text: 'go' },
      { role: 'agent', text: reply },
    ]);
    r.replies.set(key, reply);
    r.activity.set(key, { outcome: { kind: 'done', at: ++at, line: reply.split('\n')[0]! } });
    await fire(r, key);
  };
  /** A turn end as TurnOutcomes reports it; the loop acts once the card's gathering delay is over. */
  const fire = async (r: ReturnType<typeof rig>, key: string): Promise<void> => {
    r.d.childChanged(key);
    r.clock.advance(CARD_DELAY_MS);
    for (let i = 0; i < 4; i++) await settle();
  };

  const handTos = (r: ReturnType<typeof rig>) =>
    r.calls.filter(([c]) => c === 'handTo').map(([, v]) => v as { key: string; text: string; header: string; forward?: { heading: string; text: string } });
  const prompts = (r: ReturnType<typeof rig>) => r.calls.filter(([c]) => c === 'prompt').map(([, v]) => (v as { prompt: string }).prompt);

  it('puts the reviewer and its whole task on the card the person confirms', async () => {
    const r = rig({ answer: null });
    const res = (await r.d.handle(P, task('cc', 'Build it', { reviewBy: 'cx', review: REVIEW }))) as TaskNewResult;
    expect(res.result).toContain('Its review by cx starts on its own whenever one of its turns ends with new commits');
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    expect(r.cards[0]!.text).toContain('Reviewed by **cx** in the same directory, on its own, whenever a turn ends with new commits — sent back at most 3 times:');
    expect(r.cards[0]!.text).toContain(`> ${REVIEW}`);
  });

  it('refuses what would leave a loop unable to run, while the agent can still fix it', async () => {
    const r = rig();
    const bad = (extra: Record<string, unknown>) => r.d.handle(P, { ...task('cc', 'x'), ...extra } as never);
    await expect(bad({ reviewBy: 'cx' })).rejects.toThrow(/--review-by and --review go together/);
    await expect(bad({ review: REVIEW })).rejects.toThrow(/--review-by and --review go together/);
    await expect(bad({ rounds: 2 })).rejects.toThrow(/--rounds applies only with --review-by/);
    await expect(bad({ reviewBy: 'nobody', review: REVIEW })).rejects.toThrow(/no agent "nobody" to review/);
    // The review runs in the work's directory, which on another machine is another checkout.
    await expect(bad({ reviewBy: 'oc2', review: REVIEW })).rejects.toThrow(/must be an agent on near \(where cc runs\); oc2 runs on far/);
    await expect(bad({ reviewBy: 'cx', review: 'Look it over.' })).rejects.toThrow(/must ask the reviewer to end with `fleetherd task-verdict/);
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    expect(r.cards).toEqual([]);
  });

  it('runs review, changes, fix, re-review and pass without waking the agent that asked, and tells it once', async () => {
    const { r, heads } = await loopRig();
    expect(r.calls.filter(([c]) => c === 'openTask')).toHaveLength(1);

    // The work commits and ends: the reviewer is opened beside it, in its directory, handed the
    // --review text with the work's reply under a heading naming the range.
    heads.set(W, sha('b'));
    await ends(r, W, 'Built it in two commits.');
    const opened = r.calls.filter(([c]) => c === 'openTask').map(([, v]) => v as Record<string, unknown>);
    expect(opened).toHaveLength(2);
    expect(opened[1]).toMatchObject({
      agentId: 'cx',
      text: REVIEW,
      cwd: '/home/u/workspace/fleetherd',
      title: 'Review: part',
      header: '**↳ Automatic review, set up in [Release](?t=aaaaaaaa)**',
      forward: {
        heading: `↳ Forwarded from "part" · web:main/c1000000 · turn 1 · commits ${sha('a').slice(0, 12)}..${sha('b').slice(0, 12)} on feat/x`,
        text: 'Built it in two commits.',
      },
    });
    expect(prompts(r)).toEqual([]);
    expect(r.posted.some((p) => p.to === P && p.kind === 'report' && p.text.includes('review round 1 by cx started'))).toBe(true);
    const listed = (await r.d.handle(P, { kind: 'task-list' })) as TaskListResult;
    expect(listed.tasks.find((t) => t.topic === 'web:main/c1000000')!.review).toBe('review by cx in web:main/c2000000: round 1 under review');
    expect(listed.tasks.find((t) => t.topic === 'web:main/c2000000')!.review).toBe('reviews web:main/c1000000: round 1 under review');

    // Changes: the review goes back to the work, with nothing of the gateway's but the heading.
    const said = (await r.d.handle(R, { kind: 'task-verdict', verdict: 'changes' })) as TaskActionResult;
    expect(said.result).toMatch(/^Recorded: changes\. When this turn ends, your reply goes to the author/);
    await ends(r, R, 'Changes: rename the flag.');
    const back = handTos(r).at(-1)!;
    expect(back).toMatchObject({ key: W, text: '', header: '**↳ Automatic review, set up in [Release](?t=aaaaaaaa)**' });
    expect(back.forward).toMatchObject({ heading: '↳ Forwarded from "part" · web:main/c2000000 · turn 1 · verdict: changes', text: 'Changes: rename the flag.' });
    expect(prompts(r)).toEqual([]);

    // The fix: only the increment goes to the same reviewer.
    heads.set(W, sha('c'));
    await ends(r, W, 'Renamed it.');
    const again = handTos(r).at(-1)!;
    expect(again).toMatchObject({ key: R, text: '' });
    expect(again.forward!.heading).toBe(`↳ Forwarded from "part" · web:main/c1000000 · turn 2 · commits ${sha('b').slice(0, 12)}..${sha('c').slice(0, 12)} on feat/x`);
    expect(r.calls.filter(([c]) => c === 'openTask')).toHaveLength(2);

    // Pass: one card, about both topics, saying how it ended.
    await r.d.handle(R, { kind: 'task-verdict', verdict: 'pass' });
    await ends(r, R, 'Pass.');
    r.clock.advance(CARD_DELAY_MS);
    expect(prompts(r)).toHaveLength(1);
    const card = prompts(r)[0]!;
    expect(card).toContain('- topic web:main/c1000000 · "part" · cc @ near in ~/workspace/fleetherd · turn ended · review by cx in web:main/c2000000: passed in round 2');
    expect(card).toContain('reply: Renamed it.');
    expect(card).toContain('- topic web:main/c2000000 · "part" · cx @ near in ~/workspace/fleetherd · turn ended · reviews web:main/c1000000: passed in round 2');
    expect(card).toContain('reply: Pass.');
    // Over: the reviewer's verdict has nothing left to answer.
    await expect(r.d.handle(R, { kind: 'task-verdict', verdict: 'pass' })).rejects.toThrow(/has ended \(passed in round 2\)/);
  });

  it('keeps a part under review at work for its batch: its siblings wait for the loop to end', async () => {
    const r = rig();
    const heads = new Map<string, string>([[W, sha('a')]]);
    r.deps.headOf = async (k) => (heads.get(k) ? { sha: heads.get(k)!, branch: 'feat/x' } : undefined);
    await r.d.handle(P, task('cc', 'Build it', { reviewBy: 'cx', review: REVIEW }));
    await r.d.handle(P, task('cc', 'Write the docs'));
    r.clock.advance(PROPOSAL_GATHER_MS);
    for (let i = 0; i < 4; i++) await settle();
    // c1 is the work, c2 its sibling, and the reviewer the loop opens is c3.
    const S = 'web#main#c2000000';
    const REV = 'web#main#c3000000';
    await ends(r, S, 'Docs written.');
    expect(prompts(r)).toEqual([]);
    heads.set(W, sha('b'));
    await ends(r, W, 'Built it.');
    expect(r.calls.filter(([c]) => c === 'openTask')).toHaveLength(3);
    expect(prompts(r)).toEqual([]);
    await r.d.handle(REV, { kind: 'task-verdict', verdict: 'pass' });
    await ends(r, REV, 'Pass.');
    r.clock.advance(CARD_DELAY_MS);
    expect(prompts(r)).toHaveLength(1);
    for (const reply of ['Docs written.', 'Built it.', 'Pass.']) expect(prompts(r)[0]).toContain(`reply: ${reply}`);
  });

  it('acts on an end TurnRunner reports while the turn is still unwinding', async () => {
    // TurnRunner reports a turn's end before it unwinds and before the library closes the turn: at
    // that moment the topic is still busy. Acting then sent the end to the coordinator as an
    // ordinary card (found against a real gateway, 2026-11-20); the loop acts after the gather delay.
    const { r, heads } = await loopRig();
    heads.set(W, sha('b'));
    r.busy.add(W);
    r.d.childChanged(W);
    seedTurn(r.history, W, [
      { role: 'user', text: 'go' },
      { role: 'agent', text: 'Built.' },
    ]);
    r.activity.set(W, { outcome: { kind: 'done', at: 50, line: 'Built.' } });
    r.busy.delete(W);
    r.clock.advance(CARD_DELAY_MS);
    for (let i = 0; i < 4; i++) await settle();
    expect(r.calls.filter(([c]) => c === 'openTask')).toHaveLength(2);
    r.clock.advance(CARD_DELAY_MS);
    expect(prompts(r)).toEqual([]);
  });

  it('says when a turn ends with no new commit, and reviews once one comes', async () => {
    const { r, heads } = await loopRig();
    await ends(r, W, 'Which of the two flags did you mean?');
    r.clock.advance(CARD_DELAY_MS);
    expect(r.calls.filter(([c]) => c === 'openTask')).toHaveLength(1);
    expect(prompts(r)[0]).toContain(`review by cx: reviewed once a turn ends with new commits (no review started — no new commit since ${sha('a').slice(0, 12)})`);
    // The note was said; the loop is still armed, and a commit after the answer starts the review.
    await r.d.handle(P, { kind: 'task-send', topic: 'c1000000', text: 'The second.' });
    heads.set(W, sha('b'));
    await ends(r, W, 'Done.');
    expect(r.calls.filter(([c]) => c === 'openTask')).toHaveLength(2);
    r.clock.advance(CARD_DELAY_MS);
    expect(prompts(r)).toHaveLength(1);
  });

  it('says when no commit can be read at all, rather than reviewing on a guess', async () => {
    const { r, heads } = await loopRig();
    heads.delete(W);
    await ends(r, W, 'Done.');
    r.clock.advance(CARD_DELAY_MS);
    expect(r.calls.filter(([c]) => c === 'openTask')).toHaveLength(1);
    expect(prompts(r)[0]).toContain('no review started — no git commit could be read in its directory');
  });

  it('stops at a review with no verdict, and when the rounds are used up', async () => {
    const one = await loopRig();
    one.heads.set(W, sha('b'));
    await ends(one.r, W, 'Built.');
    await ends(one.r, R, 'Looks fine I think.');
    one.r.clock.advance(CARD_DELAY_MS);
    expect(prompts(one.r)[0]).toContain('reviews web:main/c1000000: stopped: the review ended without `fleetherd task-verdict`');

    const two = await loopRig({ rounds: 1 });
    two.heads.set(W, sha('b'));
    await ends(two.r, W, 'Built.');
    await two.r.d.handle(R, { kind: 'task-verdict', verdict: 'changes' });
    await ends(two.r, R, 'Changes: one.');
    two.heads.set(W, sha('c'));
    await ends(two.r, W, 'Fixed one.');
    const last = (await two.r.d.handle(R, { kind: 'task-verdict', verdict: 'changes' })) as TaskActionResult;
    expect(last.result).toContain('sent back 1 time already, so when this turn ends the agent that set up the review is told instead');
    await ends(two.r, R, 'Changes: still one.');
    two.r.clock.advance(CARD_DELAY_MS);
    expect(prompts(two.r)).toHaveLength(1);
    expect(prompts(two.r)[0]).toContain('stopped: the review still asks for changes after 1 round sent back');
    // Not sent back a second time.
    expect(handTos(two.r).filter((h) => h.key === W && h.forward)).toHaveLength(1);
  });

  it('sends nits to the work with no further review, and reports once the fix ends', async () => {
    const { r, heads } = await loopRig();
    heads.set(W, sha('b'));
    await ends(r, W, 'Built.');
    await r.d.handle(R, { kind: 'task-verdict', verdict: 'nits' });
    await ends(r, R, 'Pass, but fix the typo.');
    expect(handTos(r).at(-1)!.forward!.heading).toContain('· verdict: nits');
    await ends(r, W, 'Typo fixed.');
    expect(handTos(r).filter((h) => h.key === R)).toHaveLength(0);
    r.clock.advance(CARD_DELAY_MS);
    expect(prompts(r)).toHaveLength(1);
    expect(prompts(r)[0]).toContain('review by cx in web:main/c2000000: passed, with the small fixes it asked for made');
  });

  it('holds a review whose turn ended without a reply, so a continue picks the loop up again', async () => {
    const { r, heads } = await loopRig();
    heads.set(W, sha('b'));
    await ends(r, W, 'Built.');
    // An upstream stream that broke mid-turn: the turn ended normally with nothing said.
    r.activity.set(R, { outcome: { kind: 'done', at: 99 } });
    await fire(r, R);
    r.clock.advance(CARD_DELAY_MS);
    expect(prompts(r)).toHaveLength(1);
    expect(prompts(r)[0]).toContain("reviews web:main/c1000000: round 1 under review (its verdict was not acted on — nothing to forward from");
    await r.d.handle(P, { kind: 'task-send', topic: 'c2000000', text: 'continue' });
    await r.d.handle(R, { kind: 'task-verdict', verdict: 'pass' });
    await ends(r, R, 'Pass.');
    r.clock.advance(CARD_DELAY_MS);
    expect(prompts(r)).toHaveLength(2);
    expect(prompts(r)[1]).toContain('reviews web:main/c1000000: passed');
  });

  it('acts on a verdict whose reviewer ran a background turn after it, saying nothing', async () => {
    const { r, heads } = await loopRig();
    heads.set(W, sha('b'));
    await ends(r, W, 'Built.');
    await r.d.handle(R, { kind: 'task-verdict', verdict: 'changes' });
    seedTurn(r.history, R, [{ role: 'agent', text: 'Changes: rename the flag.' }]);
    seedBurst(r.history, R);
    r.replies.set(R, 'Changes: rename the flag.');
    r.activity.set(R, { outcome: { kind: 'done', at: 99, line: 'Changes: rename the flag.' } });
    await fire(r, R);
    expect(handTos(r).at(-1)).toMatchObject({ key: W, forward: { text: 'Changes: rename the flag.' } });
  });

  it('never sends the last round\'s words for a review that ended without a reply', async () => {
    const { r, heads } = await loopRig();
    heads.set(W, sha('b'));
    await ends(r, W, 'Built.');
    await r.d.handle(R, { kind: 'task-verdict', verdict: 'changes' });
    await ends(r, R, 'Changes: rename the flag.');
    heads.set(W, sha('c'));
    await ends(r, W, 'Renamed it.');
    const sent = handTos(r).length;
    // Round 2: a verdict, then the stream broke before a word of the reply.
    await r.d.handle(R, { kind: 'task-verdict', verdict: 'changes' });
    seedTurn(r.history, R, [{ role: 'user', text: 'go' }]);
    seedBurst(r.history, R);
    r.replies.delete(R);
    r.activity.set(R, { outcome: { kind: 'done', at: 99 } });
    await fire(r, R);
    r.clock.advance(CARD_DELAY_MS);
    expect(handTos(r)).toHaveLength(sent);
    expect(prompts(r).at(-1)).toContain('its verdict was not acted on — nothing to forward from');
  });

  it('stops when the person writes in either topic, or the agent stops one', async () => {
    const { r, heads } = await loopRig();
    r.d.personWrote(W, { text: 'Use the other approach.', attachments: [] });
    heads.set(W, sha('b'));
    await ends(r, W, 'Switched approach.');
    expect(r.calls.filter(([c]) => c === 'openTask')).toHaveLength(1);
    r.clock.advance(CARD_DELAY_MS);
    expect(prompts(r)[0]).toContain('review by cx: stopped: the person wrote in web:main/c1000000');

    const two = await loopRig();
    await two.r.d.handle(P, { kind: 'task-stop', topic: 'c1000000' });
    two.heads.set(W, sha('b'));
    await ends(two.r, W, 'Done anyway.');
    expect(two.r.calls.filter(([c]) => c === 'openTask')).toHaveLength(1);
    two.r.clock.advance(CARD_DELAY_MS);
    expect(prompts(two.r)[0]).toContain('review by cx: stopped: stopped with task-stop');
  });

  it('takes a verdict only from a reviewer the loop started, while its review is open', async () => {
    const { r, heads } = await loopRig();
    await expect(r.d.handle(P, { kind: 'task-verdict', verdict: 'pass' })).rejects.toThrow(/this topic is not one/);
    await expect(r.d.handle(W, { kind: 'task-verdict', verdict: 'pass' })).rejects.toThrow(/this topic is not one/);
    heads.set(W, sha('b'));
    await ends(r, W, 'Built.');
    await r.d.handle(R, { kind: 'task-verdict', verdict: 'changes' });
    await ends(r, R, 'Changes.');
    // The work has the review and has not come back yet.
    await expect(r.d.handle(R, { kind: 'task-verdict', verdict: 'pass' })).rejects.toThrow(/has not come back to you since your last one/);
  });

  it('confirms the reviewer with the work under confirm: first', async () => {
    const r = rig();
    r.deps.config.delegation.confirm = 'first';
    r.deps.headOf = async () => ({ sha: sha('a') });
    await r.d.handle(P, task('cc', 'one'));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();
    expect(r.cards).toHaveLength(1);
    // cc is confirmed here, cx is not: a part reviewed by cx still waits on a card.
    await r.d.handle(P, task('cc', 'two', { reviewBy: 'cx', review: REVIEW }));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();
    expect(r.cards).toHaveLength(2);
    // Both confirmed now: the next one starts at once.
    const res = (await r.d.handle(P, task('cc', 'three', { reviewBy: 'cx', review: REVIEW }))) as TaskNewResult;
    expect(r.cards).toHaveLength(2);
    expect(res.result).toContain('running now');
    expect(res.result).toContain('Its review by cx starts on its own');
  });

  it('is not offered to an external caller', async () => {
    const r = rig();
    const E = 'web#main#eeeeeeee';
    const at = { platform: 'web', address: addrOf(E) };
    r.deps.externalOf = (platform, address) =>
      platform === 'web' && address.thread === 'eeeeeeee' ? { caller: 'gem', platform: 'web', address: addrOf(E), title: '[gem] Trip' } : undefined;
    await expect(r.d.handleExternal(E, task('cc', 'x', { reviewBy: 'cx', review: REVIEW }), at)).rejects.toThrow(
      /an automatic review is not offered to an external caller/
    );
    await expect(r.d.handleExternal(E, { kind: 'task-verdict', verdict: 'pass' }, at)).rejects.toThrow(/task-verdict is not offered/);
    // Trusted caller in a coordination topic (hosted: false) is still refused.
    await expect(
      r.d.handleExternal(E, { kind: 'task-verdict', verdict: 'pass' }, at, { trusted: true, hosted: false })
    ).rejects.toThrow(/task-verdict is not offered/);
  });

  it('accepts task-verdict from a trusted external caller on a hosted reviewer topic, and refuses untrusted callers', async () => {
    const { r, heads } = await loopRig();
    heads.set(W, sha('b'));
    await ends(r, W, 'Built.');
    const at = { platform: 'web', address: addrOf(R) };
    // Untrusted caller even on the hosted reviewer topic is refused.
    await expect(
      r.d.handleExternal(R, { kind: 'task-verdict', verdict: 'pass' }, at, { hosted: true, trusted: false })
    ).rejects.toThrow(/task-verdict is not offered/);
    // Trusted caller on the hosted reviewer topic succeeds.
    const res = (await r.d.handleExternal(
      R,
      { kind: 'task-verdict', verdict: 'pass' },
      at,
      { hosted: true, trusted: true }
    )) as TaskActionResult;
    expect(res.result).toMatch(/recorded|pass/i);
  });
});

describe('Delegation: managed git worktrees (task-new --worktree)', () => {
  function makeLocalRepo(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-deleg-wt-'));
    dirs.push(dir);
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: 'alice',
      GIT_AUTHOR_EMAIL: 'alice@example.com',
      GIT_COMMITTER_NAME: 'alice',
      GIT_COMMITTER_EMAIL: 'alice@example.com',
    };
    execFileSync('git', ['init', '-b', 'main'], { cwd: dir, env });
    fs.writeFileSync(path.join(dir, 'app.txt'), 'v1\n');
    execFileSync('git', ['add', 'app.txt'], { cwd: dir, env });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, env });
    return dir;
  }

  it('validates at proposal time, shows path and branch on card, and creates only on Start', async () => {
    const repo = makeLocalRepo();
    const wtFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-wtfile-')), 'worktrees.json');
    dirs.push(path.dirname(wtFile));

    const r = rig({ answer: 'manual' });
    const d = new Delegation({
      ...r.deps,
      worktreesFile: wtFile,
      workspaceFor: (_def, root) => localWorkspace(root),
    });

    // Non-git directory is refused at proposal time
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-nogit-'));
    dirs.push(plain);
    await expect(
      d.handle(P, { kind: 'task-new', agent: 'local', cwd: plain, title: 'Fix A', worktree: true, text: 'do it' })
    ).rejects.toThrow(/not inside a git repository/);

    // Proposing valid --worktree creates nothing on disk yet
    await d.handle(P, { kind: 'task-new', agent: 'local', cwd: repo, title: 'Fix Auth', worktree: true, text: 'fix auth' });
    const expectedPath = path.join(repo, '.worktrees', 'fix-auth');
    expect(fs.existsSync(expectedPath)).toBe(false);

    // Duplicate worktree name in the same pending batch is refused
    await expect(
      d.handle(P, { kind: 'task-new', agent: 'local', cwd: repo, title: 'Fix Auth', worktree: true, text: 'dup' })
    ).rejects.toThrow(/already proposed/);

    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    expect(r.cards[0]?.text).toContain(`worktree \`${expectedPath}\` (branch \`fix-auth\`)`);
    expect(fs.existsSync(expectedPath)).toBe(false);

    // Tap Start -> worktree is created and passed as cwd to openTask
    r.pending[0]!.resolve('Start it');
    await vi.waitFor(() => {
      expect(r.calls.some(([c]) => c === 'openTask')).toBe(true);
    });
    expect(fs.existsSync(expectedPath)).toBe(true);
    const openCall = r.calls.find(([c]) => c === 'openTask');
    expect(openCall?.[1]).toMatchObject({ cwd: expectedPath });

    // `tasks` shows the managed worktree
    const listed = (await d.handle(P, { kind: 'task-list' })) as TaskListResult;
    expect(listed.tasks[0]?.worktree).toContain('fix-auth');

    // Sweep leaves it alone while unmerged / <1h, then removes once merged + clean + idle >= 1h
    const childKey = 'web#main#c1000000';
    const endedAt = 10_000;
    r.activity.set(childKey, { outcome: { kind: 'done', at: endedAt, line: 'done' } });
    d.childChanged(childKey);

    r.clock.advance(WORKTREE_CLEANUP_AGE_MS - 1_000);
    let swept = await d.sweepWorktrees();
    expect(swept.removed).toEqual([]);
    expect(fs.existsSync(expectedPath)).toBe(true);

    r.clock.advance(20_000);
    swept = await d.sweepWorktrees();
    expect(swept.removed).toEqual([expectedPath]);
    expect(fs.existsSync(expectedPath)).toBe(false);
    const afterList = (await d.handle(P, { kind: 'task-list' })) as TaskListResult;
    expect(afterList.tasks[0]?.worktree).toBe('');
  });

  it('leaves a worktree with something to lose, says why in `tasks`, and logs it once', async () => {
    const repo = makeLocalRepo();
    fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), 'reports/\n');
    const r = rig();
    const d = new Delegation({ ...r.deps, workspaceFor: (_def, root) => localWorkspace(root) });
    await d.handle(P, { kind: 'task-new', agent: 'local', cwd: repo, title: 'Study', worktree: true, text: 'look into it' });
    r.clock.advance(PROPOSAL_GATHER_MS);
    const wt = path.join(repo, '.worktrees', 'study');
    await vi.waitFor(() => expect(r.calls.some(([c]) => c === 'openTask')).toBe(true));
    await settle();

    const child = 'web#main#c1000000';
    const column = async (): Promise<string | undefined> =>
      ((await d.handle(P, { kind: 'task-list' })) as TaskListResult).tasks[0]?.worktree;
    r.activity.set(child, { outcome: { kind: 'done', at: r.clock.now(), line: 'done' } });
    d.childChanged(child);

    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const keptLines = (): string[] => log.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('kept worktree'));
    try {
      // Only waiting for the hour to pass: nothing to report.
      expect((await d.sweepWorktrees()).kept).toHaveLength(1);
      expect(await column()).toBe(`${wt} (study)`);

      r.clock.advance(WORKTREE_CLEANUP_AGE_MS + 1);
      r.waiting.add(child);
      expect((await d.sweepWorktrees()).removed).toEqual([]);
      expect(await column()).toBe(`${wt} (study; kept: background work still running)`);

      r.waiting.delete(child);
      fs.mkdirSync(path.join(wt, 'reports'));
      fs.writeFileSync(path.join(wt, 'reports', 'result.md'), 'found it\n');
      await d.sweepWorktrees();
      expect((await d.sweepWorktrees()).removed).toEqual([]);
      expect(fs.readFileSync(path.join(wt, 'reports', 'result.md'), 'utf8')).toBe('found it\n');
      expect(await column()).toBe(`${wt} (study; kept: ignored files only here: reports/)`);
      expect(keptLines()).toEqual([
        `[delegation] kept worktree ${wt} (topic web:main/c1000000): background work still running`,
        `[delegation] kept worktree ${wt} (topic web:main/c1000000): ignored files only here: reports/`,
      ]);

      fs.rmSync(path.join(wt, 'reports'), { recursive: true });
      expect((await d.sweepWorktrees()).removed).toEqual([wt]);
    } finally {
      log.mockRestore();
    }
  });
});

describe('Delegation: persisted review loops across restarts', () => {
  const W = 'web#main#c1000000';
  const R = 'web#main#c2000000';
  const REVIEW = 'Check diff; end with `fleetherd task-verdict pass|nits|changes`.';
  const sha = (ch: string): string => ch.repeat(40);

  it('restores active loops after restart, accepts task-verdict, forwards next commits, shows in tasks, and drops stale entries', async () => {
    const loopsFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-loop-restart-')), 'review-loops.json');
    dirs.push(path.dirname(loopsFile));

    const r = rig();
    const heads = new Map<string, string>([[W, sha('a')]]);
    const deps: DelegationDeps = {
      ...r.deps,
      reviewLoopsFile: loopsFile,
      headOf: async (k) => {
        const s = heads.get(k);
        return s ? { sha: s, branch: 'feat/x' } : undefined;
      },
    };
    const d1 = new Delegation(deps);

    await d1.handle(P, task('cc', 'build', { reviewBy: 'cx', review: REVIEW, rounds: 3 }));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();

    // Work commits and opens reviewer topic R
    heads.set(W, sha('b'));
    r.activity.set(W, { outcome: { kind: 'done', at: r.clock.now(), line: 'built' } });
    seedTurn(r.history, W, [{ role: 'agent', text: 'Built v1.' }]);
    d1.childChanged(W);
    r.clock.advance(CARD_DELAY_MS);
    await settle();
    await settle();
    expect(fs.existsSync(loopsFile)).toBe(true);
    expect(fs.statSync(loopsFile).mode & 0o777).toBe(0o600);

    // Simulate a gateway restart: dispose d1, construct fresh Delegation over the same persisted file
    d1.dispose();
    const d2 = new Delegation(deps);

    // `tasks` still shows the restored loop
    const listed = (await d2.handle(P, { kind: 'task-list' })) as TaskListResult;
    expect(listed.tasks.find((t) => t.topic === 'web:main/c1000000')?.review).toContain('round 1 under review');

    // Reviewer's `task-verdict changes` is accepted after restart and sends work back
    await expect(d2.handle(R, { kind: 'task-verdict', verdict: 'changes' })).resolves.toMatchObject({
      topic: 'web:main/c2000000',
    });
    r.activity.set(R, { outcome: { kind: 'done', at: r.clock.now(), line: 'fix x' } });
    seedTurn(r.history, R, [{ role: 'agent', text: 'Please fix X.' }]);
    d2.childChanged(R);
    r.clock.advance(CARD_DELAY_MS);
    await settle();
    await settle();

    // Simulate a second restart while waiting for the work's fix commits
    d2.dispose();
    const d3 = new Delegation(deps);
    heads.set(W, sha('c'));
    r.activity.set(W, { outcome: { kind: 'done', at: r.clock.now(), line: 'fixed' } });
    seedTurn(r.history, W, [{ role: 'agent', text: 'Fixed X.' }]);
    d3.childChanged(W);
    r.clock.advance(CARD_DELAY_MS);
    await settle();
    await settle();
    const handToReviewer = r.calls.filter(([c, arg]) => c === 'handTo' && (arg as { key?: string }).key === R);
    expect(handToReviewer.length).toBeGreaterThanOrEqual(1);

    // Reviewer passes after restart
    await d3.handle(R, { kind: 'task-verdict', verdict: 'pass' });
    r.activity.set(R, { outcome: { kind: 'done', at: r.clock.now(), line: 'lgtm' } });
    seedTurn(r.history, R, [{ role: 'agent', text: 'Looks good.' }]);
    d3.childChanged(R);
    r.clock.advance(CARD_DELAY_MS);
    await settle();
    await settle();
    const listedDone = (await d3.handle(P, { kind: 'task-list' })) as TaskListResult;
    expect(listedDone.tasks.find((t) => t.topic === 'web:main/c1000000')?.review).toContain('passed in round 2');

    // Stale entry whose topic no longer exists is dropped on startup with a log line
    d3.dispose();
    r.parents.delete(W);
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(' '));
    try {
      const d4 = new Delegation(deps);
      expect(logs.some((l) => l.includes('dropped stale review loop'))).toBe(true);
      const persisted = JSON.parse(fs.readFileSync(loopsFile, 'utf8')) as { loops: unknown[] };
      expect(persisted.loops).toEqual([]);
      d4.dispose();
    } finally {
      console.log = origLog;
    }
  });

  it('promoteTopic clears pending updates/said/owed/held/batches and removes review loops on disk', async () => {
    const loopsFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-loop-promote-')), 'review-loops.json');
    dirs.push(path.dirname(loopsFile));

    const r = rig();
    const heads = new Map<string, string>([[W, sha('a')]]);
    const deps: DelegationDeps = {
      ...r.deps,
      reviewLoopsFile: loopsFile,
      headOf: async (k) => {
        const s = heads.get(k);
        return s ? { sha: s, branch: 'feat/x' } : undefined;
      },
    };
    const d = new Delegation(deps);

    await d.handle(P, task('cc', 'build', { reviewBy: 'cx', review: REVIEW, rounds: 3 }));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();

    // Trigger a pending update for W (and person words) before promoting W
    d.personWrote(W, { text: 'follow up directly', attachments: [] });
    r.activity.set(W, { outcome: { kind: 'done', at: r.clock.now(), line: 'done' } });
    seedTurn(r.history, W, [{ role: 'agent', text: 'Done.' }]);
    d.childChanged(W);

    // Promote W: detach parent in platform record + call Delegation.promoteTopic
    r.parents.delete(W);
    d.promoteTopic(W);

    // Pending update card must NOT be sent to former parent P
    r.clock.advance(CARD_DELAY_MS * 2);
    await settle();
    expect(r.calls.filter(([c]) => c === 'prompt')).toEqual([]);

    // Review loop must be removed from memory and persisted file
    const persisted = JSON.parse(fs.readFileSync(loopsFile, 'utf8')) as { loops: unknown[] };
    expect(persisted.loops).toEqual([]);

    // Future turns in W must not notify former parent P
    d.childChanged(W);
    r.clock.advance(CARD_DELAY_MS * 2);
    await settle();
    expect(r.calls.filter(([c]) => c === 'prompt')).toEqual([]);
    d.dispose();
  });

  it('promoteTopic releases remaining batch siblings when the promoted member was the last one at work', async () => {
    const r = rig();
    await r.d.handle(P, task('cc', 'part 1'));
    await r.d.handle(P, task('cc', 'part 2'));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();
    const c1 = 'web#main#c1000000';
    const c2 = 'web#main#c2000000';

    // c1 finishes while c2 is still running -> c1 is held in the batch
    r.busy.add(c2);
    r.activity.set(c1, { outcome: { kind: 'done', at: r.clock.now(), line: 'part 1 done' } });
    r.replies.set(c1, 'part 1 done');
    r.d.childChanged(c1);
    r.clock.advance(CARD_DELAY_MS);
    await settle();
    expect(r.calls.filter(([c]) => c === 'prompt')).toHaveLength(0);

    // Promote c2 -> c2 leaves the batch, so c1's held update is now released to P without c2
    r.parents.delete(c2);
    r.d.promoteTopic(c2);
    r.clock.advance(CARD_DELAY_MS);
    await settle();
    const prompts = r.calls.filter(([c]) => c === 'prompt');
    expect(prompts).toHaveLength(1);
    const promptText = (prompts[0]![1] as { prompt: string }).prompt;
    expect(promptText).toContain('c1000000');
    expect(promptText).not.toContain('c2000000');
  });

  it('promoteTopic drops cooldown-held updates and detaches review loop when reviewer is promoted', async () => {
    const loopsFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-loop-promote-r-')), 'review-loops.json');
    dirs.push(path.dirname(loopsFile));

    const r = rig();
    const heads = new Map<string, string>([[W, sha('a')]]);
    const deps: DelegationDeps = {
      ...r.deps,
      reviewLoopsFile: loopsFile,
      headOf: async (k) => {
        const s = heads.get(k);
        return s ? { sha: s, branch: 'feat/x' } : undefined;
      },
    };
    const d = new Delegation(deps);

    await d.handle(P, task('cc', 'build', { reviewBy: 'cx', review: REVIEW, rounds: 3 }));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();

    // Work commits and opens reviewer topic R
    heads.set(W, sha('b'));
    r.activity.set(W, { outcome: { kind: 'done', at: r.clock.now(), line: 'built' } });
    seedTurn(r.history, W, [{ role: 'agent', text: 'Built v1.' }]);
    d.childChanged(W);
    r.clock.advance(CARD_DELAY_MS);
    await settle();
    await settle();

    // Hold an update for R during parent cooldown, then promote R
    r.cooling.add('cc');
    r.activity.set(R, { outcome: { kind: 'failed', at: r.clock.now(), line: 'boom', reason: 'other' } });
    r.failures.set(R, 'boom');
    d.childChanged(R);
    r.clock.advance(CARD_DELAY_MS);
    await settle();

    r.parents.delete(R);
    d.promoteTopic(R);

    // Lifting cooldown must NOT send a card for promoted R
    r.cooling.delete('cc');
    d.cooldownOver('cc');
    r.clock.advance(CARD_DELAY_MS * 2);
    await settle();
    expect(r.calls.filter(([c]) => c === 'prompt')).toEqual([]);

    // Loop must be removed from persisted store
    const persisted = JSON.parse(fs.readFileSync(loopsFile, 'utf8')) as { loops: unknown[] };
    expect(persisted.loops).toEqual([]);
    d.dispose();
  });
});

describe('Delegation: across a restart that hands the agents over', () => {
  const C1 = 'web#main#c1000000';
  const C2 = 'web#main#c2000000';
  const C3 = 'web#main#c3000000';

  const started = async (r: ReturnType<typeof rig>, texts: string[]): Promise<void> => {
    for (const text of texts) await r.d.handle(P, task('cc', text));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    await settle();
  };
  const working = (r: ReturnType<typeof rig>, ...keys: string[]) => keys.forEach((k) => r.busy.add(k));
  const done = (r: ReturnType<typeof rig>, key: string, reply: string): void => {
    r.busy.delete(key);
    r.replies.set(key, reply);
    r.activity.set(key, { outcome: { kind: 'done', at: 5, line: reply } });
    r.d.childChanged(key);
    r.clock.advance(CARD_DELAY_MS);
  };
  const prompts = (r: ReturnType<typeof rig>) => r.calls.filter(([c]) => c === 'prompt').map(([, v]) => (v as { prompt: string }).prompt);
  /** The old process carries, through JSON as handover.json does; the next one, over the same platform and registry, restores. */
  const restart = (r: ReturnType<typeof rig>, carry = true): void => {
    const carried = r.d.carry();
    r.d.dispose();
    r.d = new Delegation(r.deps);
    if (carry && carried) r.d.restore(JSON.parse(JSON.stringify(carried)) as CarriedDelegation);
  };

  it('tells the parent when a turn it handed out ends in the next process — which a crash still loses', async () => {
    // 2026-12-15: four sub-agents finished after an update, and no parent heard of it.
    const r = rig();
    await started(r, ['a']);
    working(r, C1);
    restart(r);
    done(r, C1, 'Finished after the restart.');
    expect(prompts(r)).toHaveLength(1);
    expect(prompts(r)[0]).toContain('reply: Finished after the restart.');

    const crashed = rig();
    await started(crashed, ['a']);
    working(crashed, C1);
    restart(crashed, false);
    done(crashed, C1, 'Nobody hears this.');
    expect(prompts(crashed)).toEqual([]);
  });

  it('keeps a batch: a part that ended before the restart goes on one card with the rest', async () => {
    const r = rig();
    await started(r, ['a', 'b', 'c']);
    working(r, C1, C2, C3);
    done(r, C1, 'A done.');
    restart(r);
    done(r, C2, 'B done.');
    expect(prompts(r)).toEqual([]);
    done(r, C3, 'C done.');
    expect(prompts(r)).toHaveLength(1);
    for (const reply of ['A done.', 'B done.', 'C done.']) expect(prompts(r)[0]).toContain(`reply: ${reply}`);
  });

  it('waits out only what was left of BATCH_HOLD_MS', async () => {
    const r = rig();
    await started(r, ['a', 'b']);
    working(r, C1, C2);
    done(r, C1, 'A done.');
    r.clock.advance(BATCH_HOLD_MS / 2);
    restart(r);
    r.clock.advance(BATCH_HOLD_MS / 2 - 1);
    expect(prompts(r)).toEqual([]);
    r.clock.advance(1);
    r.clock.advance(CARD_DELAY_MS);
    expect(prompts(r)).toHaveLength(1);
    expect(prompts(r)[0]).toContain('reply: A done.');
  });

  it('sends a card that was gathering while the parent was busy, and leaves off what the parent had read', async () => {
    const r = rig();
    await started(r, ['a', 'b']);
    working(r, C1, C2, P);
    const turns = new Map<string, number>();
    for (const [key, reply] of [[C1, 'A done.'], [C2, 'B done.']] as const) {
      turns.set(key, seedTurn(r.history, key, [{ role: 'user', text: 'go' }, { role: 'agent', text: reply }]));
      done(r, key, reply);
    }
    const replyOf = r.registry.replyOf;
    r.registry.replyOf = (k: string) => {
      const got = replyOf(k);
      return got && turns.has(k) ? { ...got, turn: turns.get(k) } : got;
    };
    await r.d.handle(P, { kind: 'task-read', topic: 'c1000000', reply: true });
    restart(r);
    r.clock.advance(CARD_DELAY_MS);
    expect(prompts(r)).toEqual([]);
    r.busy.delete(P);
    r.clock.advance(CARD_DELAY_MS);
    expect(prompts(r)).toHaveLength(1);
    expect(prompts(r)[0]).toContain('reply: B done.');
    expect(prompts(r)[0]).not.toContain('A done.');
  });

  it('sends a card held for a usage limit, which the next process does not know of', async () => {
    const r = rig();
    await started(r, ['a']);
    r.cooling.add('cc');
    r.failures.set(C1, 'All credentials for model opus are cooling down');
    r.activity.set(C1, { outcome: { kind: 'failed', at: 5, line: 'All credentials…', reason: 'limit' } });
    r.d.childChanged(C1);
    r.clock.advance(CARD_DELAY_MS);
    expect(prompts(r)).toEqual([]);
    r.cooling.delete('cc');
    restart(r);
    r.clock.advance(CARD_DELAY_MS);
    expect(prompts(r)).toHaveLength(1);
    expect(prompts(r)[0]).toContain('failure: All credentials for model opus are cooling down');
  });

  it('keeps what the person wrote in the topic for the card from that topic', async () => {
    const r = rig();
    await started(r, ['a', 'b']);
    working(r, C1, C2);
    r.d.personWrote(C1, { text: 'use the other API', attachments: [], turn: 2 });
    restart(r);
    done(r, C1, 'Switched.');
    expect(prompts(r)).toHaveLength(1);
    expect(prompts(r)[0]).toContain('use the other API');
  });

  it('carries nothing when nothing is owed, and never which agents the person confirmed', async () => {
    expect(rig().d.carry()).toBeUndefined();
    const r = rig();
    r.deps.config.delegation.confirm = 'first';
    await started(r, ['first']);
    expect(r.cards).toHaveLength(1);
    restart(r);
    await r.d.handle(P, task('cc', 'after restart'));
    r.clock.advance(PROPOSAL_GATHER_MS);
    await settle();
    expect(r.cards).toHaveLength(2);
  });
});
