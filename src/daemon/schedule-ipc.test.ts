import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Daemon } from './daemon.js';
import { ConversationStore } from './conversation-store.js';
import { ScheduleStore } from './schedule-store.js';
import { remoteHosts } from './remote-hosts.js';
import { parseConfig } from '../config/schema.js';
import { setSecretEnvNames } from '../config/env-expand.js';
import { callDaemon } from '../ipc/client.js';
import type { IpcAction, ScheduleListResult, ScheduleOpResult, ScheduleTaskView } from '../ipc/protocol.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import type { AgentFactory, AgentSession } from './agent.js';
import type { BackgroundTasksView, InboundMessage } from '../types.js';
import { NATIVE_TOOLS, optionKey, toolAction } from '../ipc/tools.js';
import { CHANNEL_OPTION, REVERSE_COMMANDS } from '../ipc/commands.js';
import type { ExternalCaller } from './external-mcp.js';
import type { ExternalAction } from '../ipc/external-tools.js';

/**
 * Scheduled tasks end to end: registered over the real socket the way an agent does it, then run
 * (`schedule run`, so no test waits on a clock) through the real registry and merger into stub
 * platforms. What is asserted is WHERE things land — the card, the notice, the output, the turn —
 * because every mode differs from the others exactly there.
 */

const parsed = parseConfig({
  // `dc` is configured but has no adapter in the rig: what a platform that failed to start
  // looks like to `schedule add`.
  platforms: { tg: { type: 'telegram', token: 't' }, web: { type: 'webui', token: 'w' }, dc: { type: 'discord', token: 'd' } },
  agents: [
    { id: 'cc', harness: 'claude' },
    { id: 'oc', harness: 'opencode' },
    // A harness with no model selector at all.
    { id: 'nosel', harness: 'opencode' },
    // A harness whose list only arrives once the session is up.
    { id: 'lazy', harness: 'opencode' },
  ],
  routing: { default: 'cc' },
});
const cfg = { ...parsed, inbound: { ...parsed.inbound, mergeWindowMs: 1, maxMergeWindowMs: 1 } };

/**
 * The shared config plus a machine one agent runs on — for the cross-host directory rule. Each
 * agent names its own root, so a conversation's default directory is known (and nothing is made
 * under the real home).
 */
const cfgHosts = (() => {
  const p = parseConfig({
    platforms: { tg: { type: 'telegram', token: 't' }, web: { type: 'webui', token: 'w' } },
    hosts: { box: { ssh: 'u@box.example' } },
    agents: [
      { id: 'cc', harness: 'claude', cwd: '/srv/gw' },
      { id: 'oc', harness: 'opencode', cwd: '/srv/gw-oc' },
      { id: 'remote', harness: 'claude', host: 'box', cwd: '/srv/box' },
    ],
    routing: { default: 'cc' },
  });
  return { ...p, inbound: { ...p.inbound, mergeWindowMs: 1, maxMergeWindowMs: 1 } };
})();

type Sent = { platform: string; address: { channel: string; thread?: string }; text: string };
type Menu = { text: string; buttons: Array<{ id: string; label: string }> };

/** What a topic was shown as its background tasks (TopicPresence.setBackgroundTasks), in order. */
type Shown = { thread: string | undefined; view: BackgroundTasksView; source: string | undefined };

type Fake = PlatformAdapter & {
  /** Every background-task view the platform was handed. */
  shown: Shown[];
  threads: string[];
  /** The options each createThread was given, in order: what the web UI records on the topic. */
  threadOpts: unknown[];
  /** Topic ids that still exist; a test removes one to stand in for the user deleting it. */
  alive: Set<string>;
  /** Topic ids a send to which fails, as a deleted topic does on a platform without hasThread. */
  dead: Set<string>;
  /** Make the next createThread calls fail, as a platform with every topic starred does. */
  failCreate(msg: string): void;
};

function adapter(
  id: string,
  type: string,
  sent: Sent[],
  opts: {
    thread: boolean;
    buttons?: boolean;
    menus?: Menu[];
    alive?: Set<string>;
    /** Default true; false is a platform whose topic is a message (Slack, Discord, Lark). */
    standaloneThread?: boolean;
    /** Default true; false is a platform with no way to say a topic was deleted. */
    hasThread?: boolean;
    /** A topic that comes back with an empty lane, as Slack's `thread_ts` does with no message. */
    emptyThread?: boolean;
  }
): Fake {
  const threads: string[] = [];
  const threadOpts: unknown[] = [];
  const shown: Shown[] = [];
  // The topics the tests write in from the start; what a run opens joins them.
  const alive = opts.alive ?? new Set<string>(['t1', 't2', 'tb']);
  const dead = new Set<string>();
  const menus = opts.menus ?? [];
  let createError: string | undefined;
  return {
    platform: id,
    platformType: type,
    shown,
    threads,
    threadOpts,
    presence: {
      setStatus: () => {},
      setActivity: () => {},
      setPendingQueue: () => {},
      setBackgroundTasks: (address: Sent['address'], view: BackgroundTasksView, source?: string) =>
        void shown.push({ thread: address.thread, view, source }),
      markPendingDelivered: () => {},
      usePendingQueueActions: () => {},
      setOfflineMachines: () => {},
      seenAt: () => undefined,
    },
    alive,
    dead,
    failCreate: (msg: string) => {
      createError = msg;
    },
    capabilities: {
      thread: opts.thread,
      standaloneThread: opts.thread && (opts.standaloneThread ?? true),
      topicOnly: type === 'webui',
      editMessage: true,
      buttons: opts.buttons ?? false,
      editButtons: opts.buttons ?? false,
      reaction: false,
      reply: false,
      typing: false,
      maxMessageLength: 4096,
    },
    sendButtons: async (address: Sent['address'], text: string, buttons: Menu['buttons']) => {
      menus.push({ text, buttons });
      return { address, messageId: 'menu' };
    },
    editButtons: async (_ref: unknown, text: string, buttons: Menu['buttons']) => void menus.push({ text, buttons }),
    sendMessage: async (address: Sent['address'], text: string) => {
      if (address.thread !== undefined && dead.has(address.thread)) throw new Error('no such topic');
      if (type === 'webui' && address.thread === undefined) throw new Error('addresses topics as main/<topic id>');
      sent.push({ platform: id, address, text });
      return { address, messageId: `${id}-${sent.length}` };
    },
    sendFile: async (address: Sent['address'], file: { name?: string }) => {
      sent.push({ platform: id, address, text: `[file ${file.name}]` });
      return { address, messageId: 'f' };
    },
    ...(opts.hasThread === false
      ? {}
      : {
          topics: {
            parentOf: () => undefined,
            childrenOf: () => [],
            hasThread: (address: Sent['address']) => address.thread !== undefined && alive.has(address.thread),
          },
        }),
    createThread: async (ref: { address: { channel: string } }, name: string, how?: unknown) => {
      if (createError) throw new Error(createError);
      if (opts.emptyThread) return { address: { channel: ref.address.channel, thread: '' } };
      threads.push(name);
      threadOpts.push(how);
      const thread = `new${threads.length}`;
      alive.add(thread);
      return { address: { channel: ref.address.channel || (type === 'webui' ? 'main' : ''), thread } };
    },
    renameThread: async () => {},
    editMessage: async () => {},
    addReaction: async () => {},
    startTyping: async () => {},
    stopTyping: async () => {},
    measureRendered: (t: string) => t.length,
    stop: async () => {},
  } as unknown as Fake;
}

const dirs: string[] = [];
const daemons: Daemon[] = [];
afterEach(async () => {
  for (const d of daemons.splice(0)) await d.stop();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/** A daemon on `dir`; passing the previous rig's dir restarts it against the same state files. */
async function rig(
  existing?: string,
  alive?: Set<string>,
  over: {
    standaloneThread?: boolean;
    hasThread?: boolean;
    emptyThread?: boolean;
    perUser?: boolean;
    holdProbe?: boolean;
    /** A prompt whose turn throws, as a harness dying mid-turn does. */
    failPrompt?: string;
    /** Runs inside each turn, with its prompt and token — an agent calling back mid-turn. */
    onTurn?: (prompt: string, token: string) => Promise<void>;
    /** A config of its own, for a test that needs a host or an agent the shared one lacks. */
    config?: typeof cfg;
  } = {}
) {
  const dir = existing ?? fs.mkdtempSync(path.join(os.tmpdir(), 'aa-schedule-'));
  if (!dirs.includes(dir)) dirs.push(dir);
  const socket = path.join(dir, 'd.sock');
  const sent: Sent[] = [];
  const tokens: string[] = [];
  /** Each conversation's latest turn token, so a test can run a command from one in particular. */
  const tokenOf = new Map<string, string>();
  const turns: Array<{ conversation: string; agent: string; prompt: string }> = [];
  const models: Array<{ conversation: string; model: string }> = [];
  const ensured: string[] = [];
  const disposed: string[] = [];
  const sessions = new Map<string, AgentSession>();
  // A gate `lazy`'s ensureSession waits on, so a test can overlap two `schedule add --model`s.
  let openProbe: () => void = () => {};
  const probeGate = new Promise<void>((resolve) => {
    openProbe = resolve;
  });
  const agents: AgentFactory = {
    getOrCreate(conversationId, agentId) {
      let s = sessions.get(conversationId);
      if (!s) {
        // `lazy` has no list until something brings the session up, as ACP's session/new does.
        let warm = agentId !== 'lazy';
        s = {
          conversationId,
          runTurn: async (input: { prompt: string; sessionToken: string }) => {
            tokens.push(input.sessionToken);
            tokenOf.set(conversationId, input.sessionToken);
            turns.push({ conversation: conversationId, agent: agentId, prompt: input.prompt });
            // A harness that dies mid-turn: the merger reports the turn as failed, and nothing the
            // gateway posts on its own says so — which is what the run notice has to cover.
            if (over.failPrompt !== undefined && input.prompt === over.failPrompt) throw new Error('the harness exited mid-turn');
            await over.onTurn?.(input.prompt, input.sessionToken);
          },
          ...(agentId === 'nosel'
            ? {}
            : {
                modelSelector: () =>
                  warm
                    ? {
                        current: 'base-model',
                        options: ['base-model', 'fast-model', 'runtime-fail'].map((value) => ({ value, name: value })),
                      }
                    : undefined,
              }),
          ensureSession: async () => {
            ensured.push(conversationId);
            if (agentId === 'lazy' && over.holdProbe) await probeGate;
            warm = true;
          },
          setModel: async (value: string) => {
            if (value === 'runtime-fail') throw new Error('the harness refused this model');
            models.push({ conversation: conversationId, model: value });
            return value;
          },
          abort: () => {},
          dispose: () => {},
        } as unknown as AgentSession;
        sessions.set(conversationId, s);
      }
      return s;
    },
    peek: (id) => sessions.get(id),
    dispose: (id) => {
      disposed.push(id);
      sessions.delete(id);
    },
  };
  const tg = adapter('tg', 'telegram', sent, { thread: false });
  const menus: Menu[] = [];
  const web = adapter('web', 'webui', sent, { thread: true, buttons: true, menus, ...(alive ? { alive } : {}), ...over });
  const base = over.config ?? cfg;
  const daemon = new Daemon(
    // `per_user` keys every conversation by its sender, so a new topic has no conversation of
    // its own to map to — the scope a daily run must be refused under before it opens one.
    over.perUser ? { ...base, session: { ...base.session, scope: 'per_user' as const } } : base,
    new Map<string, PlatformAdapter>([
      ['tg', tg],
      ['web', web],
    ]),
    agents,
    socket,
    new ConversationStore(path.join(dir, 'conversations.json')),
    undefined,
    { store: new ScheduleStore(path.join(dir, 'schedules.json')), runsDir: path.join(dir, 'runs') }
  );
  daemons.push(daemon);
  const internals = daemon as unknown as {
    ipc: { start(): Promise<void> };
    schedules: {
      scheduler: { start(): void };
      targets(ref: InboundMessage['conversation']): boolean;
      stopRun(ref: { platform: string; channel: string; thread?: string }, rowId: string): unknown;
    };
    externalCalls: { call(caller: ExternalCaller, action: Exclude<ExternalAction, { kind: 'file' }>): Promise<string> };
    iterates?: {
      at(platform: string, address: { channel: string; thread?: string }): { key: string; since: number } | undefined;
      overIn(): undefined;
      changed(): void;
      roleOf(): undefined;
      personWrote(): boolean;
      used(): void;
      contextCleared(): boolean;
      introduce(): undefined;
      wroteInOver(): void;
      stop(): void;
    };
  };
  await internals.ipc.start();
  internals.schedules.scheduler.start();

  let n = 0;
  const inbound = async (conversation: InboundMessage['conversation'], content: string): Promise<void> => {
    const beforeTurns = turns.length;
    const beforeSent = sent.length;
    const beforeMenus = menus.length;
    const beforeModels = models.length;
    (daemon as unknown as { onInbound: (m: InboundMessage) => void }).onInbound({ conversation, messageId: `in_${++n}`, content, timestamp: Date.now() });
    if (!content.startsWith('/')) {
      await vi.waitFor(() => {
        expect(turns.length).toBeGreaterThan(beforeTurns);
      }, WAIT);
    } else if (content.startsWith('/model ')) {
      await vi.waitFor(() => {
        expect(models.length).toBeGreaterThan(beforeModels);
        expect(sent.length).toBeGreaterThan(beforeSent);
      }, WAIT);
    } else {
      await vi.waitFor(() => {
        expect(sent.length > beforeSent || menus.length > beforeMenus).toBe(true);
      }, WAIT);
    }
    await new Promise((r) => setImmediate(r));
  };
  const call = async (action: IpcAction) => callDaemon(socket, action, tokens[0]!);
  /** A reverse command from the agent of one conversation (its key, e.g. `web#main#t1`). */
  const callFrom = async (conversation: string, action: IpcAction) => {
    const token = tokenOf.get(conversation);
    if (!token) throw new Error(`no turn has run in ${conversation} yet`);
    return callDaemon(socket, action, token);
  };
  /** Tap a button on the last menu by its label. */
  const tap = async (label: string | RegExp): Promise<void> => {
    const menu = menus.at(-1)!;
    const button = menu.buttons.find((b) => (typeof label === 'string' ? b.label === label : label.test(b.label)));
    if (!button) throw new Error(`no button ${label} on: ${menu.buttons.map((b) => b.label).join(' | ')}`);
    const beforeMenus = menus.length;
    (daemon as unknown as { onButton: (ev: unknown) => void }).onButton({ buttonId: button.id, conversation: WEB, messageId: 'menu' });
    await vi.waitFor(() => {
      expect(menus.length).toBeGreaterThan(beforeMenus);
    }, WAIT);
  };
  /** What the web UI asks before evicting a topic (`WorkbenchHost.useScheduleLookup`). */
  const targets = (ref: InboundMessage['conversation']): boolean => internals.schedules.targets(ref);
  /** Stop this daemon (a restart is another rig() on the same dir). */
  const stop = async (): Promise<void> => {
    await daemon.stop();
    const i = daemons.indexOf(daemon);
    if (i >= 0) daemons.splice(i, 1);
  };
  /** A trusted external MCP caller's command, as ExternalCalls hands it over (daemon-reverse.ts). */
  const external = (action: IpcAction, target: { conversationId?: string; platformId: string; address: { channel: string; thread?: string }; hosted?: boolean }) =>
    (daemon as unknown as { reverse: { handleExternalReverse(a: IpcAction, t: typeof target): Promise<unknown> } }).reverse.handleExternalReverse(action, target);
  /** The web UI's Stop on a scheduled run's row (BackgroundTasksPanel.stop). */
  const stopRun = (ref: { platform: string; channel: string; thread?: string }, rowId: string) => internals.schedules.stopRun(ref, rowId);
  const callExternal = (caller: ExternalCaller, action: Exclude<ExternalAction, { kind: 'file' }>) =>
    internals.externalCalls.call(caller, action);
  const setIterates = (iterates: typeof internals.iterates) => {
    internals.iterates = iterates;
  };
  return { dir, sent, turns, models, ensured, disposed, tg, web, menus, inbound, call, callFrom, tap, targets, stop, openProbe, external, callExternal, setIterates, stopRun };
}

const WAIT = { timeout: 5_000, interval: 10 };
const WEB = { platform: 'web', channel: 'main', thread: 't1', kind: 'direct' as const, user: 'u1' };
const WEB_KEY = 'web#main#t1';
/** A topic answered by `remote`, the agent on `box` in cfgHosts. */
const BOX = { ...WEB, thread: 'tb' };
const BOX_KEY = 'web#main#tb';

/** Bind BOX to `remote` and run a turn there, so its agent has a token to call back with. */
async function onBox(r: Awaited<ReturnType<typeof rig>>): Promise<void> {
  await r.inbound(BOX, '/agent remote');
  await r.inbound(BOX, 'hello');
  if (r.turns.at(-1)?.conversation !== BOX_KEY || r.turns.at(-1)?.agent !== 'remote') throw new Error('BOX is not answered by remote');
}

async function added(r: Awaited<ReturnType<typeof rig>>, action: Extract<IpcAction, { kind: 'schedule-add' }>): Promise<ScheduleTaskView> {
  const resp = await r.call(action);
  if (!resp.ok) throw new Error(resp.error);
  return (resp.data as { task: ScheduleTaskView }).task;
}

async function addedFrom(
  r: Awaited<ReturnType<typeof rig>>,
  conversation: string,
  action: Extract<IpcAction, { kind: 'schedule-add' }>
): Promise<ScheduleTaskView> {
  const resp = await r.callFrom(conversation, action);
  if (!resp.ok) throw new Error(resp.error);
  return (resp.data as { task: ScheduleTaskView }).task;
}

/** The tasks as written to disk — what a refusal must leave untouched. */
const saved = (r: Awaited<ReturnType<typeof rig>>): Array<Record<string, unknown>> => {
  const file = path.join(r.dir, 'schedules.json');
  if (!fs.existsSync(file)) return [];
  return (JSON.parse(fs.readFileSync(file, 'utf8')) as { tasks: Array<Record<string, unknown>> }).tasks;
};

describe('schedule over IPC', () => {
  it('registers a task and posts the gateway\'s own card where the user is talking', async () => {
    const r = await rig();
    await r.inbound(WEB, 'hello');
    r.sent.length = 0;
    const task = await added(r, { kind: 'schedule-add', cron: '0 8 * * *', prompt: 'morning brief', session: 'new', name: 'brief' });
    expect(task).toMatchObject({ name: 'brief', state: 'active', runs: 'cc · new session each run', target: 'web:main/t1', prompt: 'morning brief' });
    await vi.waitFor(() => {
      expect(r.sent.some((s) => s.text.includes('Scheduled task registered'))).toBe(true);
    }, WAIT);
    const card = r.sent.find((s) => s.text.includes('Scheduled task registered'))!;
    expect(card.address).toEqual({ channel: 'main', thread: 't1' });
    expect(card.text).toContain(`#${task.id}`);
    expect(fs.existsSync(path.join(r.dir, 'schedules.json'))).toBe(true);
  });

  it('refuses a fixed-session task for another agent, with the way out', async () => {
    const r = await rig();
    await r.inbound(WEB, 'hello');
    const resp = await r.call({ kind: 'schedule-add', cron: '*/30 * * * *', prompt: 'x', agent: 'oc' });
    expect(resp.ok).toBe(false);
    expect((resp as { error: string }).error).toMatch(/answered by cc.*--session new to run oc/);
  });

  it('refuses a task for an agent on another machine that would start in a directory from here', async () => {
    const r = await rig(undefined, undefined, { config: cfgHosts });
    await r.inbound(WEB, 'hello');
    await onBox(r);
    r.sent.length = 0;

    // No --cwd: the default is this conversation's directory, a path on the gateway's machine.
    const byDefault = await r.callFrom(WEB_KEY, { kind: 'schedule-add', cron: '0 8 * * *', prompt: 'brief', session: 'new', agent: 'remote' });
    expect((byDefault as { error: string }).error).toBe(
      "this task runs on box, but would start in /srv/gw, this conversation's directory on this machine; " +
        "pass --host box with no --cwd to start in box's own default directory, or run the add from a conversation there"
    );
    // A --cwd typed here is this machine's too, the same rule edit applies — and the message says how
    // it read the path, which the old one got wrong for an agent that meant the other machine.
    const given = await r.callFrom(WEB_KEY, { kind: 'schedule-add', cron: '0 8 * * *', prompt: 'brief', session: 'daily', agent: 'remote', cwd: '/srv/app' });
    expect((given as { error: string }).error).toBe(
      '--cwd /srv/app is read as a path on this machine, the machine this command ran on, but this task runs on box; ' +
        'if it is a path on box, pass --host box, or run the add from a conversation there'
    );
    // Nothing was stored, and no card claimed it was.
    expect(saved(r)).toEqual([]);
    expect(r.sent.some((s) => s.text.includes('Scheduled task registered'))).toBe(false);

    // Doing what it says succeeds: from box, with its own directory or a --cwd given there.
    await addedFrom(r, BOX_KEY, { kind: 'schedule-add', cron: '0 8 * * *', prompt: 'brief', session: 'new', agent: 'remote' });
    await addedFrom(r, BOX_KEY, { kind: 'schedule-add', cron: '0 8 * * *', prompt: 'brief', session: 'daily', agent: 'remote', cwd: '/srv/app' });
    // Unchanged: an agent on the same machine, and a bash task, which runs where it was registered.
    await addedFrom(r, WEB_KEY, { kind: 'schedule-add', cron: '0 8 * * *', prompt: 'brief', session: 'new', agent: 'oc' });
    await addedFrom(r, BOX_KEY, { kind: 'schedule-add', cron: '0 8 * * *', bash: 'make backup' });
    expect(saved(r).map((t) => t['run'])).toEqual([
      expect.objectContaining({ agent: 'remote', cwd: '/srv/box' }),
      expect.objectContaining({ agent: 'remote', cwd: '/srv/app' }),
      expect.objectContaining({ agent: 'oc', cwd: '/srv/gw' }),
      expect.objectContaining({ kind: 'bash', host: 'box', cwd: '/srv/box' }),
    ]);
  });

  it('bash with no --wake, --session or --channel opens a topic per run, and the card says so', async () => {
    // 2026-12: five of a week's sixteen active tasks posted into whatever topic they were added in.
    const r = await rig();
    await r.inbound(WEB, 'hello');
    r.sent.length = 0;
    const task = await added(r, { kind: 'schedule-add', at: '+1h', bash: 'echo own-topic', name: 'disk' });
    expect(task.session).toBe('new');
    expect(r.sent.find((m) => m.text.includes('Scheduled task registered'))!.text).toContain(
      '• Posts to: a new topic each run, opened from `web:main/t1`'
    );
    r.sent.length = 0;
    await r.call({ kind: 'schedule-op', id: task.id, op: 'run' });
    await vi.waitFor(() => {
      expect(r.sent.some((m) => m.text.includes('own-topic'))).toBe(true);
    }, WAIT);
    expect(r.web.threads).toEqual([expect.stringMatching(/⏰ disk · /)]);
    expect(r.sent.find((m) => m.text.includes('own-topic'))!.address).toEqual({ channel: 'main', thread: 'new1' });

    // Naming the conversation keeps the old way: straight into it, every run.
    const here = await added(r, { kind: 'schedule-add', at: '+1h', bash: 'echo here', channelId: 'web:main/t1' });
    expect(here.session).toBeUndefined();
    // So does a waking task, which needs its conversation.
    const woke = await added(r, { kind: 'schedule-add', at: '+1h', bash: 'echo woke', wake: true });
    expect(saved(r).find((t) => t['id'] === woke.id)!['run']).not.toHaveProperty('session');
  });

  it('bash: runs the command and posts exit code and output to the target', async () => {
    const r = await rig();
    await r.inbound(WEB, 'hello');
    const task = await added(r, { kind: 'schedule-add', at: '+1h', bash: 'echo scheduled-hello', channelId: 'tg:586' });
    expect(task.target).toBe('tg:586');
    r.sent.length = 0;
    await r.call({ kind: 'schedule-op', id: task.id, op: 'run' });
    await vi.waitFor(() => {
      expect(r.sent.some((s) => s.platform === 'tg')).toBe(true);
    }, WAIT);
    const result = r.sent.find((s) => s.platform === 'tg')!;
    expect(result.address).toEqual({ channel: '586' });
    expect(result.text).toMatch(/✅ exit 0/);
    expect(result.text).toContain('scheduled-hello');
    expect(r.turns).toHaveLength(1); // only the user's own turn; no agent was involved
  });

  it('fixed session: the prompt is a turn in the registering conversation, after a notice', async () => {
    const r = await rig();
    await r.inbound(WEB, 'hello');
    const task = await added(r, { kind: 'schedule-add', cron: '*/30 * * * *', prompt: 'check the build' });
    r.sent.length = 0;
    await r.call({ kind: 'schedule-op', id: task.id, op: 'run' });
    await vi.waitFor(() => {
      expect(r.turns.at(-1)?.prompt).toBe('check the build');
      expect(r.sent.length).toBeGreaterThan(0);
    }, WAIT);
    expect(r.turns.at(-1)).toMatchObject({ conversation: 'web#main#t1', agent: 'cc' });
    // The prompt reaches the agent exactly as registered; only the user's notice says it was scheduled.
    expect(r.turns.at(-1)!.prompt).toBe('check the build');
    expect(r.sent[0]!.text).toMatch(/⏰ Scheduled task `#\w+` \*\*check the build\*\*/);
  });

  it('new session: a fresh topic per run where the platform can open one', async () => {
    const r = await rig();
    await r.inbound(WEB, 'hello');
    const task = await added(r, { kind: 'schedule-add', cron: '0 8 * * *', prompt: 'brief', session: 'new', agent: 'oc', name: 'brief' });
    await r.call({ kind: 'schedule-op', id: task.id, op: 'run' });
    await vi.waitFor(() => {
      expect(r.turns.at(-1)?.conversation).toBe('web#main#new1');
    }, WAIT);
    expect(r.web.threads).toEqual([expect.stringMatching(/^\[oc\] ⏰ brief · /)]);
    // Marked as a scheduled run of THIS task, so the task's page can list the topic.
    expect(r.web.threadOpts).toEqual([{ scheduled: true, task: task.id }]);
    expect(r.turns.at(-1)).toMatchObject({ conversation: 'web#main#new1', agent: 'oc' });
    // The conversation is kept: the user can carry on in the new topic.
    expect(r.disposed).not.toContain('web#main#new1');
  });

  it('new session on a platform with no threads: posted into the chat, then forgotten', async () => {
    const r = await rig();
    await r.inbound(WEB, 'hello');
    const task = await added(r, { kind: 'schedule-add', cron: '0 8 * * *', prompt: 'brief', session: 'new', channelId: 'tg:586' });
    r.sent.length = 0;
    await r.call({ kind: 'schedule-op', id: task.id, op: 'run' });
    await vi.waitFor(() => {
      expect(r.disposed.some((id) => id.startsWith(`schedule#${task.id}#`))).toBe(true);
    }, WAIT);
    const turn = r.turns.at(-1)!;
    expect(turn.conversation).toMatch(new RegExp(`^schedule#${task.id}#`));
    expect(r.sent[0]).toMatchObject({ platform: 'tg', address: { channel: '586' } });
    expect(r.disposed).toContain(turn.conversation);
  });

  it('daily: two runs the same day share one topic, titled with the date', async () => {
    const r = await rig();
    await r.inbound(WEB, 'hello');
    const task = await added(r, { kind: 'schedule-add', cron: '0 8 * * *', prompt: 'brief', session: 'daily', name: 'brief' });
    await r.call({ kind: 'schedule-op', id: task.id, op: 'run' });
    await vi.waitFor(() => {
      expect(r.turns.filter((t) => t.prompt === 'brief')).toHaveLength(1);
    }, WAIT);
    const first = r.turns.at(-1)!;
    await r.call({ kind: 'schedule-op', id: task.id, op: 'run' });
    await vi.waitFor(() => {
      expect(r.turns.filter((t) => t.prompt === 'brief')).toHaveLength(2);
    }, WAIT);
    expect(r.web.threads).toHaveLength(1);
    expect(r.web.threads[0]).toMatch(/^\[cc\] ⏰ brief · \d{4}-\d{2}-\d{2}$/);
    expect(r.web.threadOpts).toEqual([{ scheduled: true, task: task.id }]);
    const briefs = r.turns.filter((t) => t.prompt === 'brief');
    expect(briefs).toHaveLength(2);
    expect(briefs[1]!.conversation).toBe(first.conversation);
    expect(r.disposed).not.toContain(first.conversation);
    // The day's topic is protected from eviction too: it is not the task's target, and losing it
    // mid-day would drop the context the day's runs have been building.
    expect(r.targets({ ...WEB, thread: 'new1' })).toBe(true);
  });

  it('daily: a restart mid-day rejoins the same topic', async () => {
    const r = await rig();
    await r.inbound(WEB, 'hello');
    const task = await added(r, { kind: 'schedule-add', cron: '0 8 * * *', prompt: 'brief', session: 'daily', name: 'brief' });
    await r.call({ kind: 'schedule-op', id: task.id, op: 'run' });
    await vi.waitFor(() => {
      expect(r.turns.at(-1)?.prompt).toBe('brief');
      expect(saved(r)[0]?.['daySession']).toBeDefined();
    }, WAIT);
    const key = r.turns.at(-1)!.conversation;
    await r.stop();

    const again = await rig(r.dir, r.web.alive);
    await again.inbound(WEB, 'hello');
    await again.call({ kind: 'schedule-op', id: task.id, op: 'run' });
    await vi.waitFor(() => {
      expect(again.turns.at(-1)?.prompt).toBe('brief');
    }, WAIT);
    expect(again.web.threads).toHaveLength(0);
    expect(again.turns.at(-1)).toMatchObject({ conversation: key, prompt: 'brief' });
  });

  it('daily: a topic deleted during the day is reopened on the next run', async () => {
    const r = await rig();
    await r.inbound(WEB, 'hello');
    const task = await added(r, { kind: 'schedule-add', cron: '0 8 * * *', prompt: 'brief', session: 'daily', name: 'brief' });
    await r.call({ kind: 'schedule-op', id: task.id, op: 'run' });
    await vi.waitFor(() => {
      expect(r.turns.filter((t) => t.prompt === 'brief')).toHaveLength(1);
    }, WAIT);
    const first = r.turns.at(-1)!.conversation;
    r.web.alive.delete(first.split('#').at(-1)!);
    await r.call({ kind: 'schedule-op', id: task.id, op: 'run' });
    await vi.waitFor(() => {
      expect(r.turns.filter((t) => t.prompt === 'brief')).toHaveLength(2);
    }, WAIT);
    expect(r.web.threads).toHaveLength(2);
    expect(r.turns.at(-1)!.conversation).not.toBe(first);
  });

  it('daily: a topic that cannot be opened fails the run and says so in the chat', async () => {
    const r = await rig();
    await r.inbound(WEB, 'hello');
    const task = await added(r, { kind: 'schedule-add', cron: '0 8 * * *', prompt: 'brief', session: 'daily', name: 'brief' });
    r.web.failCreate('every topic is starred');
    r.sent.length = 0;
    await r.call({ kind: 'schedule-op', id: task.id, op: 'run' });
    await vi.waitFor(() => {
      expect(r.sent.some((s) => s.text.includes("could not open a topic for today's session: every topic is starred"))).toBe(true);
      expect(saved(r)[0]?.['lastRun']).toMatchObject({ status: 'failed' });
    }, WAIT);
    expect(r.turns.filter((t) => t.prompt === 'brief')).toHaveLength(0);
    expect(r.sent.find((s) => s.text.includes('could not open a topic for today\'s session: every topic is starred'))).toBeDefined();
    const list = await r.call({ kind: 'schedule-list', id: task.id });
    expect((list as { data: { tasks: ScheduleTaskView[] } }).data.tasks[0]!.last).toMatch(/^failed /);
  });

  it('refuses daily where it cannot work, each time with the reason', async () => {
    const r = await rig();
    await r.inbound(WEB, 'hello');
    const noTopic = await r.call({ kind: 'schedule-add', cron: '0 8 * * *', prompt: 'x', session: 'daily', channelId: 'tg:586' });
    expect(noTopic).toMatchObject({ ok: false });
    expect((noTopic as { error: string }).error).toMatch(/needs a target that can open a topic with no message/);
    const oneShot = await r.call({ kind: 'schedule-add', at: '+1h', prompt: 'x', session: 'daily' });
    expect((oneShot as { error: string }).error).toMatch(/needs --cron/);
    const bashNoTopic = await r.call({ kind: 'schedule-add', cron: '0 8 * * *', bash: 'true', session: 'daily', channelId: 'tg:586' });
    expect((bashNoTopic as { error: string }).error).toMatch(/needs a target that can open a topic/);
  });

  it('refuses daily where a topic needs a message, and still lets new fall back to the chat', async () => {
    // A platform that has threads but cannot open one without a message (Slack, Discord, Lark).
    const r = await rig(undefined, undefined, { standaloneThread: false });
    await r.inbound(WEB, 'hello');
    const daily = await r.call({ kind: 'schedule-add', cron: '0 8 * * *', prompt: 'x', session: 'daily' });
    expect((daily as { error: string }).error).toMatch(/needs a target that can open a topic with no message/);
    const fresh = await added(r, { kind: 'schedule-add', cron: '0 8 * * *', prompt: 'x', session: 'new' });
    expect(fresh.runs).toBe('cc · new session each run');
  });

  it('names a platform that is not running as such, not as one that cannot open a topic', async () => {
    const r = await rig();
    await r.inbound(WEB, 'hello');
    // `dc` is configured but has no adapter here, as after a platform failed to start.
    const resp = await r.call({ kind: 'schedule-add', cron: '0 8 * * *', prompt: 'x', session: 'new', channelId: 'dc:123' });
    expect((resp as { error: string }).error).toMatch(/platform instance "dc" is not running/);
  });

  it('a topic that comes back with no thread fails the daily run instead of storing an empty one', async () => {
    // Slack answers createThread with the messageId it was given; a scheduled run has none.
    const r = await rig(undefined, undefined, { emptyThread: true });
    await r.inbound(WEB, 'hello');
    const task = await added(r, { kind: 'schedule-add', cron: '0 8 * * *', prompt: 'brief', session: 'daily', name: 'brief' });
    r.sent.length = 0;
    await r.call({ kind: 'schedule-op', id: task.id, op: 'run' });
    await vi.waitFor(() => {
      expect(r.sent.length).toBeGreaterThan(0);
      expect(saved(r)[0]?.['lastRun']).toMatchObject({ status: 'failed' });
    }, WAIT);
    expect(r.turns.filter((t) => t.prompt === 'brief')).toHaveLength(0);
    expect(r.sent[0]!.text).toMatch(/could not open a topic for today's session: .*did not open a topic/);
    const stored = JSON.parse(fs.readFileSync(path.join(r.dir, 'schedules.json'), 'utf8')) as {
      tasks: Array<{ daySession?: unknown }>;
    };
    expect(stored.tasks[0]!.daySession).toBeUndefined();
  });

  it('a per-user deployment refuses a daily run before opening a topic it cannot own', async () => {
    const r = await rig(undefined, undefined, { perUser: true });
    await r.inbound(WEB, 'hello');
    const task = await added(r, { kind: 'schedule-add', cron: '0 8 * * *', prompt: 'brief', session: 'daily', name: 'brief' });
    r.sent.length = 0;
    await r.call({ kind: 'schedule-op', id: task.id, op: 'run' });
    await vi.waitFor(() => {
      expect(r.sent.length).toBeGreaterThan(0);
    }, WAIT);
    // Nothing was created: the refusal is checked before createThread, or every run would leak
    // a topic that no conversation maps to.
    expect(r.web.threads).toHaveLength(0);
    expect(r.sent[0]!.text).toMatch(/does not map to a conversation of its own/);
  });

  it('a daily topic that is gone on a platform without hasThread is reopened on the next run', async () => {
    const r = await rig(undefined, undefined, { hasThread: false });
    await r.inbound(WEB, 'hello');
    const task = await added(r, { kind: 'schedule-add', cron: '0 8 * * *', prompt: 'brief', session: 'daily', name: 'brief' });
    await r.call({ kind: 'schedule-op', id: task.id, op: 'run' });
    await vi.waitFor(() => {
      expect(r.turns.filter((t) => t.prompt === 'brief')).toHaveLength(1);
      expect(saved(r)[0]?.['daySession']).toBeDefined();
    }, WAIT);
    const first = r.turns.at(-1)!.conversation;
    r.web.dead.add('new1');
    await r.call({ kind: 'schedule-op', id: task.id, op: 'run' });
    await vi.waitFor(() => {
      expect(saved(r)[0]?.['daySession']).toBeUndefined();
      expect(saved(r)[0]?.['lastRun']).toMatchObject({ status: 'failed' });
    }, WAIT);
    expect(r.turns.filter((t) => t.prompt === 'brief')).toHaveLength(1); // the failed run made no turn
    const stored = JSON.parse(fs.readFileSync(path.join(r.dir, 'schedules.json'), 'utf8')) as {
      tasks: Array<{ daySession?: unknown }>;
    };
    expect(stored.tasks[0]!.daySession).toBeUndefined();
    await r.call({ kind: 'schedule-op', id: task.id, op: 'run' });
    await vi.waitFor(() => {
      expect(r.turns.filter((t) => t.prompt === 'brief')).toHaveLength(2);
    }, WAIT);
    expect(r.web.threads).toHaveLength(2);
    expect(r.turns.at(-1)!.conversation).not.toBe(first);
  });

  it('reports a daily run that keeps failing for the same reason once, not every run', async () => {
    const r = await rig();
    await r.inbound(WEB, 'hello');
    const task = await added(r, { kind: 'schedule-add', cron: '*/5 * * * *', prompt: 'brief', session: 'daily', name: 'brief' });
    r.web.failCreate('every topic is starred');
    r.sent.length = 0;
    await r.call({ kind: 'schedule-op', id: task.id, op: 'run' });
    await vi.waitFor(() => {
      expect(saved(r)[0]?.['history']).toHaveLength(1);
    }, WAIT);
    await r.call({ kind: 'schedule-op', id: task.id, op: 'run' });
    await vi.waitFor(() => {
      expect(saved(r)[0]?.['history']).toHaveLength(2);
    }, WAIT);
    expect(r.sent.filter((s) => s.text.includes('could not open a topic')).length).toBe(1);
  });

  it('a new-session task names its model on the card and applies it before the turn', async () => {
    const r = await rig();
    await r.inbound(WEB, 'hello');
    const task = await added(r, { kind: 'schedule-add', cron: '0 8 * * *', prompt: 'brief', session: 'new', model: 'fast-model', name: 'brief' });
    expect(task.runs).toBe('cc · fast-model · new session each run');
    expect(r.sent.at(-1)!.text).toContain('cc · fast-model · new session each run');
    // The caller's own agent is read there; no throwaway session is started for it.
    expect(r.disposed.some((id) => id.startsWith('__schedule-model__#cc#'))).toBe(false);
    await r.call({ kind: 'schedule-op', id: task.id, op: 'run' });
    await vi.waitFor(() => {
      expect(r.turns.at(-1)?.prompt).toBe('brief');
    }, WAIT);
    expect(r.models).toEqual([{ conversation: 'web#main#new1', model: 'fast-model' }]);
    expect(r.turns.at(-1)).toMatchObject({ conversation: 'web#main#new1', prompt: 'brief' });
    const stored = JSON.parse(fs.readFileSync(path.join(r.dir, 'schedules.json'), 'utf8')) as {
      tasks: Array<{ run: { model?: string } }>;
    };
    expect(stored.tasks[0]!.run.model).toBe('fast-model');
  });

  it('refuses a model the agent does not offer, naming the ones it does', async () => {
    const r = await rig();
    await r.inbound(WEB, 'hello');
    const resp = await r.call({ kind: 'schedule-add', cron: '0 8 * * *', prompt: 'brief', session: 'new', model: 'nope' });
    expect(resp).toMatchObject({ ok: false });
    expect((resp as { error: string }).error).toMatch(/unknown model "nope" for agent "cc"; choose one of: base-model, fast-model, runtime-fail/);
    expect((await r.call({ kind: 'schedule-list' }) as { data: ScheduleListResult }).data.tasks).toEqual([]);
  });

  it('asks another agent for its own list in a throwaway session, then disposes it', async () => {
    const r = await rig();
    await r.inbound(WEB, 'hello');
    const task = await added(r, { kind: 'schedule-add', cron: '0 8 * * *', prompt: 'brief', session: 'new', agent: 'oc', model: 'fast-model' });
    expect(task.runs).toBe('oc · fast-model · new session each run');
    expect(r.disposed.some((id) => id.startsWith('__schedule-model__#oc#'))).toBe(true);
    expect(r.turns).toHaveLength(1); // only the user's own hello; no work in the throwaway session
    await r.call({ kind: 'schedule-op', id: task.id, op: 'run' });
    await vi.waitFor(() => {
      expect(r.turns.at(-1)?.conversation).toBe('web#main#new1');
    }, WAIT);
    expect(r.models).toEqual([{ conversation: 'web#main#new1', model: 'fast-model' }]);
    expect(r.turns.at(-1)).toMatchObject({ conversation: 'web#main#new1', agent: 'oc' });
  });

  it('brings a session up to read the list when the agent has none yet, and disposes it', async () => {
    const r = await rig();
    await r.inbound(WEB, 'hello');
    const task = await added(r, { kind: 'schedule-add', cron: '0 8 * * *', prompt: 'brief', session: 'new', agent: 'lazy', model: 'fast-model' });
    expect(task.runs).toBe('lazy · fast-model · new session each run');
    expect(r.ensured.some((id) => id.startsWith('__schedule-model__#lazy#'))).toBe(true);
    expect(r.disposed.some((id) => id.startsWith('__schedule-model__#lazy#'))).toBe(true);
  });

  it('two adds for the same agent do not share the throwaway session', async () => {
    const r = await rig(undefined, undefined, { holdProbe: true });
    await r.inbound(WEB, 'hello');
    const one = r.call({ kind: 'schedule-add', cron: '0 8 * * *', prompt: 'a', session: 'new', agent: 'lazy', model: 'fast-model' });
    const two = r.call({ kind: 'schedule-add', cron: '0 9 * * *', prompt: 'b', session: 'new', agent: 'lazy', model: 'fast-model' });
    await vi.waitFor(() => {
      expect(r.ensured.filter((id) => id.startsWith('__schedule-model__#lazy#'))).toHaveLength(2);
    }, WAIT); // both are inside ensureSession, waiting on the gate
    r.openProbe();
    expect((await one).ok).toBe(true);
    expect((await two).ok).toBe(true);
    // A shared key would make the first call's cleanup dispose the session the second is using.
    const keys = r.ensured.filter((id) => id.startsWith('__schedule-model__#lazy#'));
    expect(new Set(keys).size).toBe(2);
    expect(r.disposed.filter((id) => id.startsWith('__schedule-model__#lazy#'))).toHaveLength(2);
  });

  it('refuses --model when the agent has no model selector, and on a fixed-session task', async () => {
    const r = await rig();
    await r.inbound(WEB, 'hello');
    const none = await r.call({ kind: 'schedule-add', cron: '0 8 * * *', prompt: 'x', session: 'new', agent: 'nosel', model: 'fast-model' });
    expect((none as { error: string }).error).toMatch(/has no model list.*drop --model/);
    const fixed = await r.call({ kind: 'schedule-add', cron: '0 * * * *', prompt: 'x', model: 'fast-model' });
    expect((fixed as { error: string }).error).toMatch(/fixed-session.*--session new or --session daily/);
    const bash = await r.call({ kind: 'schedule-add', cron: '0 3 * * *', bash: 'ls', model: 'fast-model' });
    expect((bash as { error: string }).error).toMatch(/--model is for --prompt tasks/);
  });

  it('a model the harness refuses fails the run and says so, with no turn', async () => {
    const r = await rig();
    await r.inbound(WEB, 'hello');
    const task = await added(r, { kind: 'schedule-add', cron: '0 8 * * *', prompt: 'brief', session: 'new', model: 'runtime-fail', name: 'brief' });
    const before = r.turns.length;
    r.sent.length = 0;
    await r.call({ kind: 'schedule-op', id: task.id, op: 'run' });
    await vi.waitFor(() => {
      expect(r.sent.length).toBeGreaterThan(0);
      expect(saved(r)[0]?.['lastRun']).toMatchObject({ status: 'failed' });
    }, WAIT);
    expect(r.turns).toHaveLength(before);
    // The failure replaces the run notice: the run never announced itself as started.
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0]!.text).toContain('failed — could not set model "runtime-fail": the harness refused this model');
    const list = await r.call({ kind: 'schedule-list', id: task.id });
    expect((list as { data: { tasks: ScheduleTaskView[] } }).data.tasks[0]!.last).toMatch(/^failed /);
  });

  it('daily: applies its model on the first run and leaves a person\'s /model alone after', async () => {
    const r = await rig();
    await r.inbound(WEB, 'hello');
    const task = await added(r, { kind: 'schedule-add', cron: '0 8 * * *', prompt: 'brief', session: 'daily', model: 'fast-model', name: 'brief' });
    await r.call({ kind: 'schedule-op', id: task.id, op: 'run' });
    await vi.waitFor(() => {
      expect(r.turns.filter((t) => t.prompt === 'brief')).toHaveLength(1);
    }, WAIT);
    expect(r.models).toEqual([{ conversation: 'web#main#new1', model: 'fast-model' }]);

    await r.inbound({ ...WEB, thread: 'new1' }, '/model base-model');
    expect(r.models.at(-1)).toEqual({ conversation: 'web#main#new1', model: 'base-model' });

    await r.call({ kind: 'schedule-op', id: task.id, op: 'run' });
    await vi.waitFor(() => {
      expect(r.turns.filter((t) => t.prompt === 'brief')).toHaveLength(2);
    }, WAIT);
    expect(r.models).toHaveLength(2); // the person's choice stands; the task does not put its own back
    expect(r.turns.filter((t) => t.prompt === 'brief')).toHaveLength(2);
  });

  it('daily: a person\'s /model still wins after a restart', async () => {
    const r = await rig();
    await r.inbound(WEB, 'hello');
    const task = await added(r, { kind: 'schedule-add', cron: '0 8 * * *', prompt: 'brief', session: 'daily', model: 'fast-model', name: 'brief' });
    await r.call({ kind: 'schedule-op', id: task.id, op: 'run' });
    await vi.waitFor(() => {
      expect(r.turns.at(-1)?.prompt).toBe('brief');
      expect(saved(r)[0]?.['daySession']).toBeDefined();
    }, WAIT);
    expect(r.models).toEqual([{ conversation: 'web#main#new1', model: 'fast-model' }]);
    await r.inbound({ ...WEB, thread: 'new1' }, '/model base-model');
    await r.stop();

    const again = await rig(r.dir, r.web.alive);
    await again.inbound(WEB, 'hello');
    await again.call({ kind: 'schedule-op', id: task.id, op: 'run' });
    await vi.waitFor(() => {
      expect(again.turns.at(-1)?.prompt).toBe('brief');
    }, WAIT);
    // The in-memory override is gone, but the task remembered the topic was set by hand and
    // leaves its model alone instead of putting its own back.
    expect(again.models).toEqual([]);
    expect(again.turns.at(-1)).toMatchObject({ conversation: 'web#main#new1', prompt: 'brief' });
  });

  it('says which conversations a task can still post into, so the web UI will not evict them', async () => {
    const r = await rig();
    await r.inbound(WEB, 'hello');
    const task = await added(r, { kind: 'schedule-add', cron: '*/30 * * * *', prompt: 'check the build' });
    expect(r.targets(WEB)).toBe(true);
    expect(r.targets({ ...WEB, thread: 't2' })).toBe(false);
    expect(r.targets({ ...WEB, platform: 'tg' })).toBe(false);
    // Paused still counts: resuming it must find its topic where it was left.
    await r.call({ kind: 'schedule-op', id: task.id, op: 'pause' });
    expect(r.targets(WEB)).toBe(true);
    await r.call({ kind: 'schedule-op', id: task.id, op: 'remove' });
    expect(r.targets(WEB)).toBe(false);
  });

  it('list, pause and rm answer with the task and post a card for each change', async () => {
    const r = await rig();
    await r.inbound(WEB, 'hello');
    const task = await added(r, { kind: 'schedule-add', cron: '0 8 * * *', bash: 'true' });
    const list = await r.call({ kind: 'schedule-list' });
    expect((list as { data: ScheduleListResult }).data.tasks).toEqual([expect.objectContaining({ id: task.id, here: true })]);

    r.sent.length = 0;
    const paused = await r.call({ kind: 'schedule-op', id: task.id, op: 'pause' });
    expect((paused as { data: { task: ScheduleTaskView } }).data.task.state).toBe('paused');
    await r.call({ kind: 'schedule-op', id: task.id, op: 'remove' });
    await vi.waitFor(() => {
      expect(r.sent).toHaveLength(2);
    }, WAIT);
    expect(r.sent.map((s) => s.text.split(' — ')[0])).toEqual(['⏰ Scheduled task paused', '⏰ Scheduled task deleted']);
    const gone = await r.call({ kind: 'schedule-op', id: task.id, op: 'pause' });
    expect(gone).toMatchObject({ ok: false, error: `no scheduled task #${task.id}` });
  });
});

/**
 * `schedule edit`: the same task, some fields changed. What is asserted is what a delete-and-add
 * would have lost (the id and the history), and that a refusal writes nothing at all.
 */
describe('schedule fail over IPC', () => {
  it('records the run its agent says it could not do as failed, with the reason, and says so in the chat', async () => {
    // A stock-watch task answered "tools unavailable, no trade" eight runs in a row and its history
    // read ok every time (2026-12): a reply was all the run's record looked at.
    let answer: Awaited<ReturnType<typeof callDaemon>> | undefined;
    let socketPath = '';
    const r = await rig(undefined, undefined, {
      onTurn: async (prompt, token) => {
        if (prompt === 'watch the market') answer = await callDaemon(socketPath, { kind: 'schedule-fail', reason: 'the quote tool is not available' }, token);
      },
    });
    socketPath = path.join(r.dir, 'd.sock');
    await r.inbound(WEB, 'hello');
    const task = await added(r, { kind: 'schedule-add', cron: '*/30 * * * *', prompt: 'watch the market', name: 'watch' });
    r.sent.length = 0;
    const resp = await r.call({ kind: 'schedule-op', id: task.id, op: 'run', waitMs: 5_000 });
    if (!resp.ok) throw new Error(resp.error);
    expect(answer).toMatchObject({ ok: true, data: { task: task.id, name: 'watch', recorded: 'failed', reason: 'the quote tool is not available' } });
    const run = (resp.data as ScheduleOpResult).run!;
    expect(run).toMatchObject({ status: 'failed', error: 'reported by the agent: the quote tool is not available' });
    expect((resp.data as ScheduleOpResult).task.last).toMatch(/^failed .*\(reported by the agent: the quote tool is not available\)$/);
    expect(r.sent.map((m) => m.text)).toContainEqual(expect.stringMatching(/\*\*watch\*\* failed at .* — reported by the agent: the quote tool is not available/));
  });

  it('tells an external caller with no topic to pass one, for add, edit and fail alike', async () => {
    // A web agent over the external MCP called add/edit without a topic seven times, each told only
    // "cannot tell which conversation… (conversation expired?)" (2026-12).
    const r = await rig();
    const none = { platformId: 'web', address: { channel: '' } };
    for (const action of [
      { kind: 'schedule-add', cron: '0 8 * * *', prompt: 'x' },
      { kind: 'schedule-edit', id: 'a1b2c3', name: 'y' },
      { kind: 'schedule-fail', reason: 'z' },
    ] as IpcAction[]) {
      await expect(r.external(action, none)).rejects.toThrow(
        /^a call through the external MCP entrance has no conversation of its own: pass topic \(like web:main\/<id>/
      );
    }
  });

  it('tells an external caller where the card went, and that there was none when it named no topic', async () => {
    // A web agent gave only `channel: web:main`: nobody saw a card, and the answer said one was posted (2026-12-25).
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const r = await rig();
    await r.inbound(WEB, 'hello');
    r.sent.length = 0;
    const add = { kind: 'schedule-add', cron: '0 8 * * *', prompt: 'x', session: 'new', channelId: 'web:main' } as IpcAction;
    const nowhere = { conversationId: 'web#main', platformId: 'web', address: { channel: 'main' } };
    const unseen = (await r.external(add, nowhere)) as ScheduleOpResult;
    expect(unseen.task).toMatchObject({ target: 'web:main', carded: [] });
    expect(unseen.note).toMatch(/^Pass topic \(web:main\/<id>/);
    expect(r.sent).toEqual([]);
    expect(warn.mock.calls.flat()).toContainEqual(expect.stringContaining(`[schedule] #${unseen.task.id}: the card for this change was posted nowhere`));

    // The same call with its topic: the task still posts to web:main, the card is where the person is.
    const seen = (await r.external(add, { ...nowhere, conversationId: WEB_KEY })) as ScheduleOpResult;
    expect(seen).toEqual({ task: expect.objectContaining({ target: 'web:main', carded: ['web:main/t1'] }) });
    await vi.waitFor(() => expect(r.sent.map((s) => s.address)).toEqual([{ channel: 'main', thread: 't1' }]), WAIT);

    // A hosted topic is treated as that topic's agent, so the "Pass topic" hint for outside callers is not attached.
    const hostedUnseen = (await r.external(add, { ...nowhere, hosted: true })) as ScheduleOpResult;
    expect(hostedUnseen.task).toMatchObject({ target: 'web:main', carded: [] });
    expect(hostedUnseen.note).toBeUndefined();
    warn.mockRestore();
  });

  it('posts the card of an external change with no topic in the conversation the task posts to', async () => {
    const r = await rig();
    await r.inbound(WEB, 'hello');
    const task = await added(r, { kind: 'schedule-add', cron: '*/30 * * * *', prompt: 'x' });
    r.sent.length = 0;
    const none = { platformId: 'web', address: { channel: '' } };
    const paused = (await r.external({ kind: 'schedule-op', id: task.id, op: 'pause' }, none)) as ScheduleOpResult;
    expect(paused).toEqual({ task: expect.objectContaining({ state: 'paused', carded: ['web:main/t1'] }) });
    const removed = (await r.external({ kind: 'schedule-op', id: task.id, op: 'remove' }, none)) as ScheduleOpResult;
    expect(removed.task.carded).toEqual(['web:main/t1']);
    await vi.waitFor(() => expect(r.sent).toHaveLength(2), WAIT);
    expect(r.sent.map((s) => s.address)).toEqual(Array(2).fill({ channel: 'main', thread: 't1' }));
  });

  it('is refused outside a scheduled run, and in a person\'s turn', async () => {
    let inPersonTurn: Awaited<ReturnType<typeof callDaemon>> | undefined;
    let socketPath = '';
    const r = await rig(undefined, undefined, {
      onTurn: async (prompt, token) => {
        if (prompt === 'and now?') inPersonTurn = await callDaemon(socketPath, { kind: 'schedule-fail', reason: 'nope' }, token);
      },
    });
    socketPath = path.join(r.dir, 'd.sock');
    await r.inbound(WEB, 'hello');
    const after = await r.callFrom(WEB_KEY, { kind: 'schedule-fail', reason: 'nothing to report' });
    expect(after).toMatchObject({ ok: false, error: expect.stringMatching(/^no scheduled run is going on in this conversation/) });
    await r.inbound(WEB, 'and now?');
    // `inbound` returns once the turn has begun; the call it makes over the socket is still out.
    await vi.waitFor(() => expect(inPersonTurn).toMatchObject({ ok: false, error: expect.stringMatching(/^no scheduled run is going on/) }), WAIT);
  });
});

describe('schedule edit over IPC', () => {
  it('changes only the fields given, keeps the id and history, and posts the updated card', async () => {
    const r = await rig();
    await r.inbound(WEB, 'hello');
    const task = await added(r, { kind: 'schedule-add', cron: '0 8 * * *', prompt: 'morning brief', session: 'new', name: 'brief' });
    await r.call({ kind: 'schedule-op', id: task.id, op: 'run' });
    await vi.waitFor(() => {
      expect(saved(r)[0]).toMatchObject({ runs: 1, lastRun: { status: 'ok' } });
    }, WAIT);

    r.sent.length = 0;
    const resp = await r.call({ kind: 'schedule-edit', id: task.id, agent: 'oc', prompt: 'evening brief' });
    expect(resp.ok).toBe(true);
    const after = (resp as { data: { task: ScheduleTaskView } }).data.task;
    expect(after).toMatchObject({ id: task.id, name: 'brief', runs: 'oc · new session each run', prompt: 'evening brief', count: 1 });
    expect(after.last).toMatch(/^ok /); // the run before the edit is still the task's last

    await vi.waitFor(() => {
      expect(r.sent.some((s) => s.text.includes('Scheduled task updated'))).toBe(true);
    }, WAIT);
    const card = r.sent.find((s) => s.text.includes('Scheduled task updated'))!;
    expect(card.text).toContain(`#${task.id}`);
    expect(card.text).toContain('oc · new session each run');
    expect(card.text).toContain('evening brief');

    const [stored] = saved(r);
    expect(stored).toMatchObject({ id: task.id, name: 'brief', runs: 1, run: { agent: 'oc', prompt: 'evening brief', session: 'new' } });
  });

  it('refuses an invalid change and leaves the task exactly as it was', async () => {
    const r = await rig();
    await r.inbound(WEB, 'hello');
    const task = await added(r, { kind: 'schedule-add', cron: '0 8 * * *', prompt: 'brief', session: 'new', agent: 'cc', name: 'brief' });
    const before = JSON.stringify(saved(r));

    const unknownAgent = await r.call({ kind: 'schedule-edit', id: task.id, agent: 'zz' });
    expect((unknownAgent as { error: string }).error).toMatch(/unknown agent "zz"/);
    const unknownModel = await r.call({ kind: 'schedule-edit', id: task.id, model: 'nope' });
    expect((unknownModel as { error: string }).error).toMatch(/unknown model "nope" for agent "cc"; choose one of: base-model, fast-model, runtime-fail/);
    const badCron = await r.call({ kind: 'schedule-edit', id: task.id, cron: '0 8 * * * *' });
    expect((badCron as { error: string }).error).toMatch(/not a 5-field cron/);

    expect(JSON.stringify(saved(r))).toBe(before);
  });

  it('recomputes the next run from the edit under the new time rule', async () => {
    const r = await rig();
    await r.inbound(WEB, 'hello');
    const task = await added(r, { kind: 'schedule-add', at: '+1h', prompt: 'brief', session: 'new' });
    const resp = await r.call({ kind: 'schedule-edit', id: task.id, at: '+2h' });
    const after = (resp as { data: { task: ScheduleTaskView } }).data.task;
    expect(after.next).not.toBe(task.next);
    expect(Date.parse(after.next.replace(' ', 'T'))).toBeGreaterThan(Date.parse(task.next.replace(' ', 'T')));
  });

  it('a daily task whose agent changes opens a new topic for the rest of the day', async () => {
    const r = await rig();
    await r.inbound(WEB, 'hello');
    const task = await added(r, { kind: 'schedule-add', cron: '0 8 * * *', prompt: 'brief', session: 'daily', name: 'brief' });
    await r.call({ kind: 'schedule-op', id: task.id, op: 'run' });
    await vi.waitFor(() => {
      expect(r.turns.filter((t) => t.prompt === 'brief')).toHaveLength(1);
    }, WAIT);
    const first = r.turns.at(-1)!.conversation;

    await r.call({ kind: 'schedule-edit', id: task.id, agent: 'oc' });
    await r.call({ kind: 'schedule-op', id: task.id, op: 'run' });
    await vi.waitFor(() => {
      expect(r.turns.filter((t) => t.prompt === 'brief')).toHaveLength(2);
    }, WAIT);
    expect(r.web.threads).toHaveLength(2);
    expect(r.web.threads[1]).toMatch(/^\[oc\] ⏰ brief · \d{4}-\d{2}-\d{2}$/);
    expect(r.turns.at(-1)).toMatchObject({ conversation: 'web#main#new2', agent: 'oc' });
    expect(r.turns.at(-1)!.conversation).not.toBe(first);
  });

  it('a daily task that only changes its name keeps today\'s topic', async () => {
    const r = await rig();
    await r.inbound(WEB, 'hello');
    const task = await added(r, { kind: 'schedule-add', cron: '0 8 * * *', prompt: 'brief', session: 'daily', name: 'brief' });
    await r.call({ kind: 'schedule-op', id: task.id, op: 'run' });
    await vi.waitFor(() => {
      expect(r.turns.filter((t) => t.prompt === 'brief')).toHaveLength(1);
    }, WAIT);
    const first = r.turns.at(-1)!.conversation;

    await r.call({ kind: 'schedule-edit', id: task.id, name: 'the brief' });
    await r.call({ kind: 'schedule-op', id: task.id, op: 'run' });
    await vi.waitFor(() => {
      expect(r.turns.filter((t) => t.prompt === 'brief')).toHaveLength(2);
    }, WAIT);
    expect(r.web.threads).toHaveLength(1);
    expect(r.turns.at(-1)!.conversation).toBe(first);
  });

  it('allows editing while a run of that task is in flight without losing its completion record', async () => {
    const r = await rig();
    await r.inbound(WEB, 'hello');
    const task = await added(r, { kind: 'schedule-add', cron: '0 8 * * *', bash: 'sleep 1' });
    await r.call({ kind: 'schedule-op', id: task.id, op: 'run' });
    const resp = await r.call({ kind: 'schedule-edit', id: task.id, name: 'renamed' });
    expect(resp).toMatchObject({ ok: true, data: { task: { id: task.id, name: 'renamed' } } });
    await vi.waitFor(() => {
      expect(saved(r)[0]).toMatchObject({ name: 'renamed', runs: 1, lastRun: { status: 'ok' } });
    }, WAIT);
    expect(saved(r)[0]).toMatchObject({ name: 'renamed', runs: 1, lastRun: { status: 'ok' } });
  });

  it('a run that finishes while the model list is being read is preserved when the edit commits', async () => {
    const r = await rig(undefined, undefined, { holdProbe: true });
    await r.inbound(WEB, 'hello');
    const task = await added(r, { kind: 'schedule-add', cron: '0 8 * * *', prompt: 'brief', session: 'new', agent: 'cc' });
    // The edit asks about `lazy`'s models, which means bringing a cold session up: the gate holds
    // it there while a run of the task finishes and writes runs/lastRun/lastPlannedAt.
    const pending = r.call({ kind: 'schedule-edit', id: task.id, agent: 'lazy', model: 'fast-model' });
    await vi.waitFor(() => {
      expect(r.ensured.some((id) => id.startsWith('__schedule-model__#lazy#'))).toBe(true);
    }, WAIT);
    await r.call({ kind: 'schedule-op', id: task.id, op: 'run' });
    await vi.waitFor(() => {
      expect(saved(r)[0]).toMatchObject({ runs: 1 });
    }, WAIT);
    expect(saved(r)[0]).toMatchObject({ runs: 1 });

    r.sent.length = 0;
    r.openProbe();
    const resp = await pending;
    expect(resp).toMatchObject({ ok: true, data: { task: { id: task.id, count: 1 } } });
    // Both the run's record and the edited config survive.
    expect(saved(r)[0]).toMatchObject({ runs: 1, lastRun: { status: 'ok' }, run: { agent: 'lazy', model: 'fast-model', prompt: 'brief' } });
    expect(r.sent.some((s) => s.text.includes('Scheduled task updated'))).toBe(true);
  });

  it('a task removed while the model list is being read is not brought back', async () => {
    const r = await rig(undefined, undefined, { holdProbe: true });
    await r.inbound(WEB, 'hello');
    const task = await added(r, { kind: 'schedule-add', cron: '0 8 * * *', prompt: 'brief', session: 'new', agent: 'cc' });
    const pending = r.call({ kind: 'schedule-edit', id: task.id, agent: 'lazy', model: 'fast-model' });
    await vi.waitFor(() => {
      expect(r.ensured.some((id) => id.startsWith('__schedule-model__#lazy#'))).toBe(true);
    }, WAIT);
    await r.call({ kind: 'schedule-op', id: task.id, op: 'remove' });

    r.sent.length = 0;
    r.openProbe();
    const resp = await pending;
    expect((resp as { error: string }).error).toMatch(/#\S+ was removed while this edit was being checked; nothing was changed/);
    expect(saved(r)).toEqual([]);
    expect(r.sent.some((s) => s.text.includes('Scheduled task updated'))).toBe(false);
  });

  it('edits a fixed-session task in place: same window, same conversation, new prompt', async () => {
    const r = await rig();
    await r.inbound(WEB, 'hello');
    const task = await added(r, { kind: 'schedule-add', cron: '*/30 * * * *', prompt: 'check the build' });
    const before = (await r.call({ kind: 'schedule-list', id: task.id }) as { data: { tasks: ScheduleTaskView[] } }).data.tasks[0]!;
    expect(before.expires).not.toBe('');

    const resp = await r.call({ kind: 'schedule-edit', id: task.id, prompt: 'check the deploy' });
    const after = (resp as { data: { task: ScheduleTaskView } }).data.task;
    expect(after).toMatchObject({ id: task.id, runs: 'cc · fixed session', expires: before.expires, prompt: 'check the deploy' });

    await r.call({ kind: 'schedule-op', id: task.id, op: 'run' });
    await vi.waitFor(() => {
      expect(r.turns.at(-1)?.prompt).toBe('check the deploy');
    }, WAIT);
    expect(r.turns.at(-1)).toMatchObject({ conversation: 'web#main#t1', agent: 'cc', prompt: 'check the deploy' });

    // The conversation still keeps its agent: the edit cannot move a fixed task to another one.
    const other = await r.call({ kind: 'schedule-edit', id: task.id, agent: 'oc' });
    expect((other as { error: string }).error).toMatch(/answered by cc.*--session new to run oc/);
  });

  it('refuses a --cwd edit when the task runs on another machine, and takes it from a conversation there', async () => {
    const r = await rig(undefined, undefined, { config: cfgHosts });
    await r.inbound(WEB, 'hello');
    await onBox(r);
    const task = await addedFrom(r, BOX_KEY, { kind: 'schedule-add', cron: '0 8 * * *', prompt: 'brief', session: 'new', agent: 'remote' });
    const resp = await r.callFrom(WEB_KEY, { kind: 'schedule-edit', id: task.id, cwd: '/srv/app' });
    expect((resp as { error: string }).error).toMatch(
      /--cwd \/srv\/app is read as a path on this machine, the machine this command ran on, but this task runs on box; .*--host box/
    );
    // Everything else still edits.
    const ok = await r.callFrom(WEB_KEY, { kind: 'schedule-edit', id: task.id, name: 'renamed' });
    expect(ok.ok).toBe(true);
    // And the way out works: the same --cwd, from a conversation on box.
    const there = await r.callFrom(BOX_KEY, { kind: 'schedule-edit', id: task.id, cwd: '/srv/app' });
    expect(there.ok).toBe(true);
    expect(saved(r)[0]).toMatchObject({ run: { agent: 'remote', cwd: '/srv/app' } });
  });

  it('refuses moving a task to an agent on another machine while it keeps a directory from here', async () => {
    const r = await rig(undefined, undefined, { config: cfgHosts });
    await r.inbound(WEB, 'hello');
    await onBox(r);
    const task = await addedFrom(r, WEB_KEY, { kind: 'schedule-add', cron: '0 8 * * *', prompt: 'brief', session: 'daily', name: 'brief' });
    expect(saved(r)[0]).toMatchObject({ run: { agent: 'cc', cwd: '/srv/gw' } });
    const before = JSON.stringify(saved(r));

    const moved = await r.callFrom(WEB_KEY, { kind: 'schedule-edit', id: task.id, agent: 'remote' });
    expect((moved as { error: string }).error).toBe(
      "this task runs on box after this edit, but keeps its directory /srv/gw, a path on this machine; give it a --cwd on box with --host box, or run the edit from a conversation there"
    );
    // From box without --cwd, the same edit says what is still missing, from where it is read.
    const fromBox = await r.callFrom(BOX_KEY, { kind: 'schedule-edit', id: task.id, agent: 'remote' });
    expect((fromBox as { error: string }).error).toBe(
      "this task runs on this machine after this edit, but keeps its directory /srv/gw, a path on the gateway's machine; give the edit a --cwd on this machine as well"
    );
    expect(JSON.stringify(saved(r))).toBe(before);

    // Doing what it says succeeds.
    const ok = await r.callFrom(BOX_KEY, { kind: 'schedule-edit', id: task.id, agent: 'remote', cwd: '/srv/box/app' });
    expect(ok.ok).toBe(true);
    expect(saved(r)[0]).toMatchObject({ id: task.id, run: { agent: 'remote', cwd: '/srv/box/app' } });
    // Back to the gateway, the other way round: refused from box, taken from here with a --cwd.
    expect((await r.callFrom(BOX_KEY, { kind: 'schedule-edit', id: task.id, agent: 'cc' })).ok).toBe(false);
    expect((await r.callFrom(WEB_KEY, { kind: 'schedule-edit', id: task.id, agent: 'cc', cwd: '/srv/gw/app' })).ok).toBe(true);
    // An agent on the same machine keeps the directory, as before.
    expect((await r.callFrom(WEB_KEY, { kind: 'schedule-edit', id: task.id, agent: 'oc' })).ok).toBe(true);
    expect(saved(r)[0]).toMatchObject({ run: { agent: 'oc', cwd: '/srv/gw/app' } });
  });

  it('a task with no directory moves to another machine as before', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-schedule-'));
    new ScheduleStore(path.join(dir, 'schedules.json')).put({
      id: 'n0d1',
      name: 'brief',
      when: { cron: '0 8 * * *', tz: 'UTC' },
      run: { kind: 'agent', agent: 'cc', prompt: 'brief', session: 'new' },
      target: { platform: 'web', channel: 'main', thread: 't1' },
      state: 'active',
      createdAt: Date.now(),
      createdBy: { conversation: WEB_KEY, platform: 'web' },
      runs: 0,
    });
    const r = await rig(dir, undefined, { config: cfgHosts });
    await r.inbound(WEB, 'hello');
    const resp = await r.callFrom(WEB_KEY, { kind: 'schedule-edit', id: 'n0d1', agent: 'remote' });
    expect(resp.ok).toBe(true);
    expect(saved(r)[0]!['run']).toEqual({ kind: 'agent', agent: 'remote', prompt: 'brief', session: 'new' });
  });

  it('refuses a --cwd edit on a bash task that runs on another machine', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-schedule-'));
    new ScheduleStore(path.join(dir, 'schedules.json')).put({
      id: 'b0x1',
      name: 'backup',
      when: { cron: '0 3 * * *', tz: 'UTC' },
      run: { kind: 'bash', command: 'true', timeoutMs: 60_000, host: 'box' },
      target: { platform: 'web', channel: 'main', thread: 't1' },
      state: 'active',
      createdAt: Date.now(),
      createdBy: { conversation: 'web#main#t1', platform: 'web' },
      runs: 0,
    });
    const r = await rig(dir, undefined, { config: cfgHosts });
    await r.inbound(WEB, 'hello');
    const resp = await r.call({ kind: 'schedule-edit', id: 'b0x1', cwd: '/srv/app' });
    expect((resp as { error: string }).error).toMatch(/this task runs on box/);
    const ok = await r.call({ kind: 'schedule-edit', id: 'b0x1', timeoutMs: 120_000 });
    expect(ok.ok).toBe(true);
  });
});

/**
 * `schedule edit` changing what a task is, how it runs and where it posts — the CLI's half of the
 * same rule the web UI's form goes through (core/schedule.ts editTask). What is pinned is what the
 * daemon adds to it: where `--channel` resolves, who is told, and what a run does afterwards.
 */
describe('schedule edit over IPC: kind, session, target, machine', () => {
  it('--session turns a new-session task into a fixed one in the conversation it posts to, with a fresh window', async () => {
    const r = await rig();
    await r.inbound(WEB, 'hello');
    const task = await added(r, { kind: 'schedule-add', cron: '*/30 * * * *', prompt: 'check CI', session: 'new', model: 'fast-model' });

    const resp = await r.call({ kind: 'schedule-edit', id: task.id, session: 'fixed' });
    expect(resp.ok).toBe(true);
    const [stored] = saved(r);
    expect(stored).toMatchObject({ run: { kind: 'agent', agent: 'cc', prompt: 'check CI', session: 'fixed' }, conversation: WEB_KEY });
    expect(stored!['run']).not.toHaveProperty('model');
    expect(stored!['expiresAt']).toBeGreaterThan(Date.now() + 23 * 3_600_000);

    // The next run is a turn in that conversation, as a fixed task registered there would be.
    await r.call({ kind: 'schedule-op', id: task.id, op: 'run' });
    await vi.waitFor(() => {
      expect(r.turns.at(-1)?.prompt).toBe('check CI');
    }, WAIT);
    expect(r.turns.at(-1)).toMatchObject({ conversation: WEB_KEY, agent: 'cc', prompt: 'check CI' });
  });

  it('--channel moves a task, and the card reaches the place it leaves and the one it now posts to', async () => {
    const r = await rig();
    await r.inbound(WEB, 'hello');
    const task = await added(r, { kind: 'schedule-add', cron: '0 3 * * *', bash: 'echo hi', name: 'nightly' });
    r.sent.length = 0;

    const resp = await r.call({ kind: 'schedule-edit', id: task.id, channelId: 'tg:586' });
    expect(resp.ok).toBe(true);
    expect(saved(r)[0]).toMatchObject({ target: { platform: 'tg', channel: '586' } });
    await vi.waitFor(() => {
      expect(r.sent.filter((s) => s.text.includes('Scheduled task updated'))).toHaveLength(2);
    }, WAIT);
    const cards = r.sent.filter((s) => s.text.includes('Scheduled task updated'));
    // Where the edit was asked, which is also where it posted; then where it posts now.
    expect(cards.map((c) => [c.platform, c.address])).toEqual([
      ['web', { channel: 'main', thread: 't1' }],
      ['tg', { channel: '586' }],
    ]);
    expect(cards[0]!.text).toContain('tg:586');

    // Its output goes there from now on.
    r.sent.length = 0;
    await r.call({ kind: 'schedule-op', id: task.id, op: 'run' });
    await vi.waitFor(() => {
      expect(r.sent.some((s) => s.platform === 'tg' && s.text.includes('nightly'))).toBe(true);
    }, WAIT);
    expect(r.sent.some((s) => s.platform === 'tg' && s.text.includes('nightly'))).toBe(true);
    expect(r.sent.some((s) => s.platform === 'web')).toBe(false);
  });

  it('refuses a move add would refuse — a daily task to a platform that cannot open a topic — and leaves it as it was', async () => {
    const r = await rig();
    await r.inbound(WEB, 'hello');
    const task = await added(r, { kind: 'schedule-add', cron: '0 8 * * *', prompt: 'brief', session: 'daily' });
    const before = JSON.stringify(saved(r));
    const resp = await r.call({ kind: 'schedule-edit', id: task.id, channelId: 'tg:586' });
    expect((resp as { error: string }).error).toMatch(/needs a target that can open a topic/);
    const down = await r.call({ kind: 'schedule-edit', id: task.id, channelId: 'dc:1' });
    expect((down as { error: string }).error).toBe('platform instance "dc" is not running');
    expect(JSON.stringify(saved(r))).toBe(before);
  });

  it('--prompt turns a bash task into a prompt task, and --bash turns it back, keeping the id and its runs', async () => {
    const r = await rig();
    await r.inbound(WEB, 'hello');
    const task = await added(r, { kind: 'schedule-add', cron: '0 3 * * *', bash: 'echo hi', tags: ['ops'] });
    await r.call({ kind: 'schedule-op', id: task.id, op: 'run' });
    await vi.waitFor(() => {
      expect(saved(r)[0]).toMatchObject({ runs: 1 });
    }, WAIT);

    const toPrompt = await r.call({ kind: 'schedule-edit', id: task.id, prompt: 'summarise the disk', session: 'new', agent: 'oc' });
    expect(toPrompt.ok).toBe(true);
    expect(saved(r)[0]).toMatchObject({ id: task.id, runs: 1, tags: ['ops'], run: { kind: 'agent', agent: 'oc', prompt: 'summarise the disk', session: 'new' } });

    const toBash = await r.call({ kind: 'schedule-edit', id: task.id, bash: 'df -h', timeoutMs: 30_000 });
    expect(toBash.ok).toBe(true);
    const [stored] = saved(r);
    expect(stored).toMatchObject({ id: task.id, runs: 1, run: { kind: 'bash', command: 'df -h', timeoutMs: 30_000 } });
    expect((stored!['history'] as unknown[]).length).toBe(1);
    // A setting the new kind has no place for is refused in add's words.
    const stray = await r.call({ kind: 'schedule-edit', id: task.id, bash: 'ls', model: 'fast-model' });
    expect((stray as { error: string }).error).toMatch(/--model is for --prompt tasks/);
  });

  it('--host moves a bash task to another machine, checking its directory there, and --host gateway brings it back', async () => {
    const r = await rig(undefined, undefined, { config: cfgHosts });
    await r.inbound(WEB, 'hello');
    const seen: string[] = [];
    vi.spyOn(remoteHosts, 'get').mockReturnValue({
      run: async (o: { argv?: string[] }) => {
        seen.push((o.argv ?? []).join(' '));
        return { code: o.argv?.[2] === '/nope' ? 1 : 0 };
      },
    } as never);
    try {
      const task = await added(r, { kind: 'schedule-add', cron: '0 3 * * *', bash: 'df -h' });
      expect(saved(r)[0]!['run']).toEqual({ kind: 'bash', command: 'df -h', timeoutMs: 600_000, cwd: '/srv/gw', session: 'new' });

      // Its directory is the gateway's, so it cannot go to box without one there.
      const kept = await r.call({ kind: 'schedule-edit', id: task.id, host: 'box' });
      expect((kept as { error: string }).error).toMatch(/runs on box after this edit, but keeps its directory \/srv\/gw/);
      const missing = await r.call({ kind: 'schedule-edit', id: task.id, host: 'box', cwd: '/nope' });
      expect((missing as { error: string }).error).toBe('--cwd /nope is not a directory on box; nothing was stored');
      const ok = await r.call({ kind: 'schedule-edit', id: task.id, host: 'box', cwd: '/srv/box' });
      expect(ok.ok).toBe(true);
      expect(saved(r)[0]!['run']).toEqual({ kind: 'bash', command: 'df -h', timeoutMs: 600_000, cwd: '/srv/box', host: 'box', session: 'new' });
      expect(seen).toEqual(['test -d /nope', 'test -d /srv/box']);

      const home = await r.call({ kind: 'schedule-edit', id: task.id, host: 'gateway', cwd: os.tmpdir() });
      expect(home.ok).toBe(true);
      expect(saved(r)[0]!['run']).toEqual({ kind: 'bash', command: 'df -h', timeoutMs: 600_000, cwd: os.tmpdir(), session: 'new' });
    } finally {
      vi.restoreAllMocks();
    }
  });
});

/**
 * What the chat hears about a run: the card reaching the conversation that will run the task, a
 * run that failed saying so, and `run --wait` answering instead of leaving the agent to poll.
 */
describe('schedule runs: what the chat hears', () => {
  it('posts the card in the conversation the task posts to, not only where it was registered', async () => {
    const r = await rig();
    await r.inbound(WEB, 'hello');
    r.sent.length = 0;
    await added(r, { kind: 'schedule-add', at: '+1h', bash: 'echo hi', channelId: 'tg:586', name: 'brief' });
    await vi.waitFor(() => {
      expect(r.sent.filter((s) => s.text.includes('Scheduled task registered'))).toHaveLength(2);
    }, WAIT);
    const cards = r.sent.filter((s) => s.text.includes('Scheduled task registered'));
    expect(cards.map((c) => [c.platform, c.address])).toEqual([
      ['web', { channel: 'main', thread: 't1' }],
      ['tg', { channel: '586' }],
    ]);
  });

  it('an edit that rewrites the prompt shows it whole, in both conversations', async () => {
    const r = await rig();
    await r.inbound(WEB, 'hello');
    const task = await added(r, { kind: 'schedule-add', at: '+1h', prompt: 'old brief', session: 'new', channelId: 'tg:586', name: 'brief' });
    r.sent.length = 0;
    // A prompt that used to be cut at 200 characters on the card, in a conversation the target
    // could not see — the change that shipped an unverified prototype (2026-11-13).
    const prompt = `first line\nsecond line ${'z'.repeat(300)}`;
    await r.call({ kind: 'schedule-edit', id: task.id, prompt });
    await vi.waitFor(() => {
      expect(r.sent.filter((s) => s.text.includes('Scheduled task updated'))).toHaveLength(2);
    }, WAIT);
    const cards = r.sent.filter((s) => s.text.includes('Scheduled task updated'));
    expect(cards.map((c) => c.platform)).toEqual(['web', 'tg']);
    for (const card of cards) expect(card.text).toContain(`• Prompt:\n> first line\n> second line ${'z'.repeat(300)}`);
  });

  it('a scheduled turn that fails says so where its output was expected, and stops reading ok', async () => {
    const r = await rig(undefined, undefined, { failPrompt: 'check the thing' });
    await r.inbound(WEB, 'hello');
    const task = await added(r, { kind: 'schedule-add', at: '+1h', prompt: 'check the thing', session: 'new', name: 'check' });
    r.sent.length = 0;
    await r.call({ kind: 'schedule-op', id: task.id, op: 'run' });
    await vi.waitFor(() => {
      expect(r.sent.some((s) => s.text.includes('**check** failed at'))).toBe(true);
      expect(saved(r)[0]?.['lastRun']).toMatchObject({ status: 'failed' });
    }, WAIT);

    const notice = r.sent.find((s) => s.text.includes('**check** failed at'));
    expect(notice?.text).toMatch(/^⏰ `#[a-z0-9]+` \*\*check\*\* failed at .+ — the turn failed without a reply\.$/);
    // The record is what a later `show` reads: no more "ok" from an earlier run standing in for this.
    const shown = (await r.call({ kind: 'schedule-list', id: task.id })) as { data: ScheduleListResult };
    const view = shown.data.tasks[0]!;
    expect(view.last).toMatch(/^failed /);
    expect(view.history?.[0]).toMatchObject({ status: 'failed', error: 'the turn failed without a reply' });
    // The topic the run opened, so an audit can go and read what the agent did say.
    expect(view.history?.[0]?.conversation).toBeTruthy();
  });

  it('reports the same skip reason once, not on every run', async () => {
    const r = await rig();
    await r.inbound(WEB, 'hello');
    const task = await added(r, { kind: 'schedule-add', cron: '*/30 * * * *', prompt: 'brief', name: 'brief' });
    // The topic now has another agent, so every run is skipped — and the run's record says
    // `failed`, which is why the deduplication is keyed on the reason and not on the status.
    await r.inbound(WEB, '/agent oc');
    r.sent.length = 0;
    await r.callFrom(WEB_KEY, { kind: 'schedule-op', id: task.id, op: 'run' });
    await vi.waitFor(() => {
      expect(saved(r)[0]?.['history']).toHaveLength(1);
    }, WAIT);
    await r.callFrom(WEB_KEY, { kind: 'schedule-op', id: task.id, op: 'run' });
    await vi.waitFor(() => {
      expect(saved(r)[0]?.['history']).toHaveLength(2);
    }, WAIT);
    const skips = r.sent.filter((s) => s.text.includes('**brief** skipped at'));
    expect(skips).toHaveLength(1);
    expect(skips[0]!.text).toContain('this topic is now answered by oc, not cc');
    // Only the message is deduplicated: the record and the history keep both runs.
    const shown = (await r.call({ kind: 'schedule-list', id: task.id })) as { data: ScheduleListResult };
    expect(shown.data.tasks[0]!.last).toMatch(/^failed /);
    expect(shown.data.tasks[0]!.history).toHaveLength(2);
  });

  it('run --wait answers with the run\'s result instead of leaving the agent to poll', async () => {
    const r = await rig();
    await r.inbound(WEB, 'hello');
    const task = await added(r, { kind: 'schedule-add', at: '+1h', bash: 'echo waited-output' });
    r.sent.length = 0;
    const resp = (await r.call({ kind: 'schedule-op', id: task.id, op: 'run', waitMs: 20_000 })) as { data: ScheduleOpResult };
    // A bash task given no --channel opens a topic per run, and the run names it.
    expect(resp.data.run).toMatchObject({ status: 'ok', error: '', conversation: 'web#main#new1' });
    expect(resp.data.run!.took).not.toBe('');
    expect(resp.data.note).toBeUndefined();
    // The output still reached the conversation, as any run's does.
    expect(r.sent.some((s) => s.text.includes('waited-output'))).toBe(true);
  });

  it('run --wait gives up on time, says the run is still going, and the run still finishes', async () => {
    const r = await rig();
    await r.inbound(WEB, 'hello');
    const task = await added(r, { kind: 'schedule-add', at: '+1h', bash: 'sleep 1; echo late' });
    const resp = (await r.call({ kind: 'schedule-op', id: task.id, op: 'run', waitMs: 50 })) as { data: ScheduleOpResult };
    expect(resp.data.run).toBeUndefined();
    expect(resp.data.note).toMatch(/still running after 50ms/);
    await vi.waitFor(() => {
      expect(saved(r)[0]?.['lastRun']).toMatchObject({ status: 'ok' });
    }, WAIT);
    const shown = (await r.call({ kind: 'schedule-list', id: task.id })) as { data: ScheduleListResult };
    expect(shown.data.tasks[0]!.last).toMatch(/^ok /);
  });
});

/**
 * `schedule background` — a one-time waking bash task — seen from the topic it was started in:
 * shown there as a background task while it runs, said by `show` and `log`, and stoppable there.
 */
describe('a background command', () => {
  const rowOf = (r: Awaited<ReturnType<typeof rig>>, _id: string) =>
    r.web.shown.filter((s) => s.source === 'schedule' && s.thread === 't1').at(-1)?.view;

  it('shows in its topic while it runs, says so in show and log, then wakes the agent there', async () => {
    const r = await rig();
    await r.inbound(WEB, 'hello');
    const task = await added(r, { kind: 'schedule-add', at: '+1s', bash: 'sleep 2; echo built', wake: true, timeoutMs: 3_600_000, name: 'build' });
    await vi.waitFor(() => {
      expect(rowOf(r, task.id)?.tasks.map((t) => t.id)).toEqual([`schedule:${task.id}`]);
    }, WAIT);
    expect(rowOf(r, task.id)!.tasks[0]).toMatchObject({ kind: 'scheduled', name: 'build', state: 'running', limitMs: 3_600_000, stoppable: true });

    const shown = (await r.call({ kind: 'schedule-list', id: task.id })) as { data: ScheduleListResult };
    expect(shown.data.tasks[0]!.running).toMatch(/^since .+, \S+ so far, times out at 1\.0h$/);
    const log = (await r.call({ kind: 'schedule-log', id: task.id })) as { ok: boolean; data: Record<string, unknown> };
    expect(log.ok).toBe(true);
    expect(log.data).toMatchObject({ status: 'running', run: 0, total: 0, note: expect.stringMatching(/first run is going now/) });

    const before = r.turns.length;
    await vi.waitFor(() => {
      expect(r.turns.slice(before).some((t) => t.conversation === WEB_KEY && t.prompt.includes('Scheduled task "build"'))).toBe(true);
    }, WAIT);
    expect(rowOf(r, task.id)!.tasks).toEqual([]);
    expect(rowOf(r, task.id)!.settled[0]).toMatchObject({ id: `schedule:${task.id}`, state: 'completed' });
    const after = (await r.call({ kind: 'schedule-list', id: task.id })) as { data: ScheduleListResult };
    expect(after.data.tasks[0]!.running).toBe('');
  });

  it('stops from its own topic only, records why, and wakes nobody', async () => {
    const r = await rig();
    await r.inbound(WEB, 'hello');
    const task = await added(r, { kind: 'schedule-add', at: '+1s', bash: 'sleep 30', wake: true, name: 'long' });
    await vi.waitFor(() => {
      expect(rowOf(r, task.id)?.tasks).toHaveLength(1);
    }, WAIT);
    const turns = r.turns.length;
    const sent = r.sent.length;

    expect(r.stopRun({ platform: 'web', channel: 'main', thread: 't2' }, `schedule:${task.id}`)).toMatchObject({ ok: false });
    expect(r.stopRun({ platform: 'web', channel: 'main', thread: 't1' }, `schedule:${task.id}`)).toEqual({ ok: true, stopped: true });

    await vi.waitFor(() => {
      expect(saved(r)[0]?.['lastRun']).toMatchObject({ status: 'interrupted', error: 'stopped from the web UI' });
    }, WAIT);
    expect(rowOf(r, task.id)!.settled[0]).toMatchObject({ state: 'stopped' });
    await new Promise((res) => setTimeout(res, 50));
    expect(r.turns.length).toBe(turns);
    expect(r.sent.length).toBe(sent);
    expect(r.stopRun({ platform: 'web', channel: 'main', thread: 't1' }, `schedule:${task.id}`)).toMatchObject({ ok: false });
  });
});

/**
 * `--host`: the explicit way to register a task for an agent on another machine, which the 11-07
 * rule otherwise refuses (a --cwd typed here is this machine's). The directory is checked on that
 * machine with `test -d`; the fake host stands in for the ssh link, which no test has.
 */
describe('schedule --host over IPC', () => {
  /** A RemoteHost with just what dirOnHostProblem uses; `/nope` is the path that is not there. */
  function fakeHost(seen: string[]): void {
    vi.spyOn(remoteHosts, 'get').mockReturnValue({
      run: async (o: { argv?: string[] }) => {
        seen.push((o.argv ?? []).join(' '));
        return { code: o.argv?.[2] === '/nope' ? 1 : 0 };
      },
    } as never);
  }

  it('takes a --cwd for the task\'s machine, checks it there, and stores no directory without one', async () => {
    const r = await rig(undefined, undefined, { config: cfgHosts });
    await r.inbound(WEB, 'hello');
    await onBox(r);
    const seen: string[] = [];
    fakeHost(seen);
    try {
      await addedFrom(r, WEB_KEY, { kind: 'schedule-add', cron: '0 8 * * *', prompt: 'brief', session: 'new', agent: 'remote', cwd: '/srv/app', host: 'box' });
      expect(seen).toEqual(['test -d /srv/app']);
      expect(saved(r)[0]).toMatchObject({ run: { agent: 'remote', cwd: '/srv/app' } });

      // No --cwd: the task starts in box's own default directory. This conversation's /srv/gw is a
      // path on a machine the task never runs on, so it is not carried over.
      await addedFrom(r, WEB_KEY, { kind: 'schedule-add', cron: '0 8 * * *', prompt: 'brief', session: 'new', agent: 'remote', host: 'box' });
      expect(saved(r)[1]!['run']).toEqual({ kind: 'agent', agent: 'remote', prompt: 'brief', session: 'new' });
      expect(seen).toHaveLength(1); // nothing to check without a directory

      // An edit gives the task a directory on box the same way.
      const task = (await r.call({ kind: 'schedule-list' })) as { data: ScheduleListResult };
      const id = task.data.tasks[0]!.id;
      const ok = await r.callFrom(WEB_KEY, { kind: 'schedule-edit', id, cwd: '/srv/other', host: 'box' });
      expect(ok.ok).toBe(true);
      expect(saved(r)[0]).toMatchObject({ run: { cwd: '/srv/other' } });
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('refuses a directory that is not there, an unknown host, and a host the task does not run on', async () => {
    const r = await rig(undefined, undefined, { config: cfgHosts });
    await r.inbound(WEB, 'hello');
    await onBox(r);
    fakeHost([]);
    try {
      const missing = await r.callFrom(WEB_KEY, { kind: 'schedule-add', cron: '0 8 * * *', prompt: 'brief', session: 'new', agent: 'remote', cwd: '/nope', host: 'box' });
      expect((missing as { error: string }).error).toBe('--cwd /nope is not a directory on box; nothing was stored');

      const unknown = await r.callFrom(WEB_KEY, { kind: 'schedule-add', cron: '0 8 * * *', prompt: 'brief', session: 'new', agent: 'remote', host: 'zz' });
      expect((unknown as { error: string }).error).toBe('unknown host "zz"; configured: box, gateway (the gateway\'s own machine)');

      // `cc` runs here; --host names a machine, and this task's is the gateway.
      const wrong = await r.callFrom(WEB_KEY, { kind: 'schedule-add', cron: '0 8 * * *', prompt: 'brief', session: 'new', agent: 'cc', host: 'box' });
      expect((wrong as { error: string }).error).toBe(
        "--host box names the machine a --cwd is on, but this task runs on the gateway's machine; --host has to be the machine the task runs on"
      );
      expect(saved(r)).toEqual([]);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

/**
 * Security invariant 5: a command on the gateway's own machine is a shell beside the gateway's
 * files, so only a person, or an agent that runs there, may schedule one. Judged by where the
 * finished task runs, whatever put it there.
 */
describe('a command on the gateway\'s own machine', () => {
  const NOT_HERE = /^this command would run on the gateway's own machine, where only a person, or an agent that runs on that machine, may put one\. /;
  const refused = async (answer: Promise<Awaited<ReturnType<typeof callDaemon>>>): Promise<string> => {
    const resp = await answer;
    expect(resp.ok).toBe(false);
    const error = (resp as { error: string }).error;
    expect(error).toMatch(NOT_HERE);
    return error;
  };
  /** A rig with a person's topic answered by `cc` (here) and BOX answered by `remote` (on box). */
  async function both(config: typeof cfg = cfgHosts) {
    const r = await rig(undefined, undefined, { config });
    await r.inbound(WEB, 'hello');
    await onBox(r);
    return r;
  }

  it('is refused to an agent on another machine, with the ways out, and stores nothing', async () => {
    const r = await both();
    const error = await refused(r.callFrom(BOX_KEY, { kind: 'schedule-add', cron: '0 3 * * *', bash: 'env', host: 'gateway' }));
    expect(error).toContain("Leave out --host gateway and it runs on box, this conversation's own machine");
    expect(error).toContain("ask the person to add the task on the web UI's Scheduled page");
    // `schedule background` is a one-shot waking command.
    await refused(r.callFrom(BOX_KEY, { kind: 'schedule-add', at: '+1h', bash: 'env', wake: true, host: 'gateway' }));
    expect(saved(r)).toEqual([]);

    // On its own machine, as before: where a command goes when no machine is named.
    await addedFrom(r, BOX_KEY, { kind: 'schedule-add', cron: '0 3 * * *', bash: 'df -h' });
    expect(saved(r)[0]).toMatchObject({ run: { kind: 'bash', command: 'df -h', host: 'box' } });
  });

  it('is refused to an edit that would put a command there, however it gets there', async () => {
    const r = await both();
    const own = await addedFrom(r, BOX_KEY, { kind: 'schedule-add', cron: '0 3 * * *', bash: 'df -h', host: 'box' });
    expect(await refused(r.callFrom(BOX_KEY, { kind: 'schedule-edit', id: own.id, host: 'gateway' }))).toContain("With --host box it runs on this conversation's own machine");
    // A prompt task becomes a command on the machine its agent runs on: `cc` runs here.
    const prompt = await addedFrom(r, WEB_KEY, { kind: 'schedule-add', cron: '0 3 * * *', prompt: 'brief', session: 'new', agent: 'cc' });
    const before = JSON.stringify(saved(r));
    await refused(r.callFrom(BOX_KEY, { kind: 'schedule-edit', id: prompt.id, bash: 'env' }));
    expect(JSON.stringify(saved(r))).toBe(before);
  });

  it('lets an agent elsewhere change when such a task runs and who hears of it, not what it runs or where', async () => {
    const r = await both();
    const task = await addedFrom(r, WEB_KEY, { kind: 'schedule-add', cron: '0 3 * * *', bash: 'df -h', name: 'disk' });
    const run = saved(r)[0]!['run'];
    const ok = await r.callFrom(BOX_KEY, {
      kind: 'schedule-edit',
      id: task.id,
      cron: '0 4 * * *',
      name: 'disk space',
      notify: 'nonzero',
      tags: ['ops'],
      timeoutMs: 30_000,
    });
    expect(ok.ok).toBe(true);
    expect(saved(r)[0]).toMatchObject({ name: 'disk space', tags: ['ops'], when: { cron: '0 4 * * *' }, run: { ...(run as object), notify: 'nonzero', timeoutMs: 30_000 } });

    const before = JSON.stringify(saved(r));
    expect(await refused(r.callFrom(BOX_KEY, { kind: 'schedule-edit', id: task.id, bash: 'env' }))).toContain(`#${task.id}'s time, name, notifications`);
    await refused(r.callFrom(BOX_KEY, { kind: 'schedule-edit', id: task.id, cwd: os.tmpdir(), host: 'gateway' }));
    expect(JSON.stringify(saved(r))).toBe(before);
    // Taking it off the gateway, to the agent's own machine, is fine.
    vi.spyOn(remoteHosts, 'get').mockReturnValue({ run: async () => ({ code: 0 }) } as never);
    try {
      expect((await r.callFrom(BOX_KEY, { kind: 'schedule-edit', id: task.id, cwd: '/srv/box', host: 'box' })).ok).toBe(true);
    } finally {
      vi.restoreAllMocks();
    }
    expect(saved(r)[0]).toMatchObject({ run: { command: 'df -h', cwd: '/srv/box', host: 'box' } });
  });

  it('treats a hosted topic as its agent (local or remote), while refusing non-hosted external callers', async () => {
    const r = await both();
    const hostedLocal = { conversationId: WEB_KEY, platformId: 'web', address: { channel: 'main', thread: 't1' }, hosted: true };
    const hostedRemote = { conversationId: BOX_KEY, platformId: 'web', address: { channel: 'main', thread: 'tb' }, hosted: true };
    const nonHosted = { conversationId: WEB_KEY, platformId: 'web', address: { channel: 'main', thread: 't1' } };

    // Non-hosted external caller: refused even when addressing a local agent's conversation.
    await expect(r.external({ kind: 'schedule-add', cron: '0 3 * * *', bash: 'env' }, nonHosted)).rejects.toThrow(/Name the machine that should run it with --host \(box\)/);
    await expect(r.external({ kind: 'schedule-add', cron: '0 3 * * *', bash: 'env', host: 'gateway' }, nonHosted)).rejects.toThrow(NOT_HERE);
    const task = await added(r, { kind: 'schedule-add', cron: '0 3 * * *', bash: 'df -h' });
    await expect(r.external({ kind: 'schedule-edit', id: task.id, bash: 'env' }, nonHosted)).rejects.toThrow(NOT_HERE);
    await r.external({ kind: 'schedule-edit', id: task.id, name: 'disk' }, nonHosted);
    expect(saved(r)).toHaveLength(1);
    expect(saved(r)[0]).toMatchObject({ name: 'disk', run: { command: 'df -h' } });

    // Hosted topic bound to a remote agent keeps its host identity and cannot run commands on the gateway.
    await expect(r.external({ kind: 'schedule-add', cron: '0 3 * * *', bash: 'env', host: 'gateway' }, hostedRemote)).rejects.toThrow(NOT_HERE);
    await expect(r.external({ kind: 'schedule-edit', id: task.id, bash: 'env' }, hostedRemote)).rejects.toThrow(NOT_HERE);
    await r.external({ kind: 'schedule-edit', id: task.id, name: 'disk-remote' }, hostedRemote);
    expect(saved(r)[0]).toMatchObject({ name: 'disk-remote', run: { command: 'df -h' } });

    // Hosted topic bound to a local agent has the same gateway-command rights as that local agent.
    await r.external({ kind: 'schedule-add', cron: '0 3 * * *', bash: 'echo hosted-default' }, hostedLocal);
    await r.external({ kind: 'schedule-add', cron: '0 3 * * *', bash: 'echo hosted-gw', host: 'gateway' }, hostedLocal);
    await r.external({ kind: 'schedule-edit', id: task.id, bash: 'echo hosted-edit' }, hostedLocal);
    expect(saved(r)).toHaveLength(3);
    expect(saved(r)[0]).toMatchObject({ run: { command: 'echo hosted-edit' } });
  });

  it('lets a trusted hosted agent register schedule background in its own worker/reviewer iteration topic, while preserving boundaries', async () => {
    const r = await rig();
    const WORKER = { ...WEB, thread: 'w1' };
    const REVIEWER = { ...WEB, thread: 'r1' };
    const WORKER_KEY = 'web#main#w1';
    const REVIEWER_KEY = 'web#main#r1';
    r.web.alive.add('w1').add('r1');
    await r.inbound(WORKER, 'do the job');
    await r.inbound(REVIEWER, 'check the job');

    const since = new Map<string, number>([
      ['w1', Date.now() - 1_000],
      ['r1', Date.now() - 1_000],
    ]);
    r.setIterates({
      at: (platform, address) => {
        if (platform !== 'web' || address.channel !== 'main' || !address.thread) return undefined;
        const s = since.get(address.thread);
        return s === undefined ? undefined : { key: `web#main#${address.thread}`, since: s };
      },
      overIn: () => undefined,
      changed: () => {},
      roleOf: () => undefined,
      personWrote: () => false,
      used: () => {},
      contextCleared: () => false,
      introduce: () => undefined,
      wroteInOver: () => {},
      stop: () => {},
    });

    const trusted: ExternalCaller = { name: 'web-proxy', tools: ['tasks', 'schedule'], agents: ['cc'], trusted: true };
    const otherAgents: ExternalCaller = { name: 'other-proxy', tools: ['tasks', 'schedule'], agents: ['oc'], trusted: true };
    const untrusted: ExternalCaller = { name: 'untrusted', tools: ['tasks'], agents: ['cc'], trusted: false };

    // Worker and reviewer hosted topics can register background commands and wake their own topic.
    const beforeWorker = r.turns.length;
    await r.callExternal(trusted, {
      kind: 'reverse',
      topic: 'web:main/w1',
      action: { kind: 'schedule-add', at: '+1s', bash: 'echo worker-bg', wake: true, name: 'worker-bg' },
    });
    await vi.waitFor(() => {
      expect(r.turns.slice(beforeWorker).some((t) => t.conversation === WORKER_KEY && t.prompt.includes('worker-bg'))).toBe(true);
    }, WAIT);

    const beforeReviewer = r.turns.length;
    await r.callExternal(trusted, {
      kind: 'reverse',
      topic: 'web:main/r1',
      action: { kind: 'schedule-add', at: '+1s', bash: 'echo reviewer-bg', wake: true, name: 'reviewer-bg' },
    });
    await vi.waitFor(() => {
      expect(r.turns.slice(beforeReviewer).some((t) => t.conversation === REVIEWER_KEY && t.prompt.includes('reviewer-bg'))).toBe(true);
    }, WAIT);

    // Once the job is done (`since: Infinity`), a background command finishing later does not wake the agent.
    const beforeDone = r.turns.length;
    await r.callExternal(trusted, {
      kind: 'reverse',
      topic: 'web:main/w1',
      action: { kind: 'schedule-add', at: '+1s', bash: 'sleep 1; echo after-done', wake: true, name: 'after-done' },
    });
    since.set('w1', Infinity);
    await vi.waitFor(() => {
      expect(saved(r).some((t) => t['name'] === 'after-done' && (t['lastRun'] as { status?: string } | undefined)?.status === 'ok')).toBe(true);
    }, WAIT);
    await new Promise((res) => setTimeout(res, 100));
    expect(r.turns.slice(beforeDone).some((t) => t.conversation === WORKER_KEY && t.prompt.includes('after-done'))).toBe(false);

    // Retained invariants (counterexamples):
    // 1. Cross-topic: worker's hosted topic targeting reviewer's iteration topic via channelId is refused.
    await expect(
      r.callExternal(trusted, {
        kind: 'reverse',
        topic: 'web:main/w1',
        action: { kind: 'schedule-add', at: '+1s', bash: 'echo x', wake: true, channelId: 'web:main/r1' },
      })
    ).rejects.toThrow(/belongs to an iteration/);

    // 2. Non-hosted topic (caller's agents list does not include the topic's agent) is refused.
    await expect(
      r.callExternal(otherAgents, {
        kind: 'reverse',
        topic: 'web:main/w1',
        action: { kind: 'schedule-add', at: '+1s', bash: 'echo x', wake: true },
      })
    ).rejects.toThrow(/belongs to an iteration/);

    // 3. Spoofing hosted origin via channelId without topic is refused.
    await expect(
      r.callExternal(trusted, {
        kind: 'reverse',
        action: { kind: 'schedule-add', at: '+1s', bash: 'echo x', wake: true, channelId: 'web:main/w1' },
      })
    ).rejects.toThrow(/belongs to an iteration/);

    // 4. Untrusted caller is refused.
    await expect(
      r.callExternal(untrusted, {
        kind: 'reverse',
        topic: 'web:main/w1',
        action: { kind: 'schedule-add', at: '+1s', bash: 'echo x', wake: true },
      })
    ).rejects.toThrow(/requires a trusted caller/);

    // 5. Coordination topic opened by the caller is still refused for scheduled tasks.
    const opened = await r.callExternal(trusted, { kind: 'open', title: 'coord' });
    const coordTopic = opened.match(/topic:\s*"?([^"\s]+)/)![1]!;
    await expect(
      r.callExternal(trusted, {
        kind: 'reverse',
        topic: coordTopic,
        action: { kind: 'schedule-add', at: '+1s', bash: 'echo x', wake: true },
      })
    ).rejects.toThrow(/coordination topic/);
    await expect(
      r.callExternal(trusted, {
        kind: 'reverse',
        topic: 'web:main/w1',
        action: { kind: 'schedule-add', cron: '0 8 * * *', prompt: 'x', session: 'new', channelId: coordTopic },
      })
    ).rejects.toThrow(/coordination topic/);
  });

  it('is an agent here\'s to schedule and change as ever, `--host gateway` or none, hosts configured or not', async () => {
    for (const config of [cfg, cfgHosts]) {
      const r = await rig(undefined, undefined, { config });
      await r.inbound(WEB, 'hello');
      const task = await added(r, { kind: 'schedule-add', cron: '0 3 * * *', bash: 'df -h' });
      await added(r, { kind: 'schedule-add', cron: '0 3 * * *', bash: 'df -h', host: 'gateway' });
      expect((await r.call({ kind: 'schedule-edit', id: task.id, bash: 'du -sh .', cwd: os.tmpdir() })).ok).toBe(true);
      expect(saved(r)[0]!['run']).toMatchObject({ command: 'du -sh .', cwd: os.tmpdir() });
      expect(saved(r).every((t) => (t['run'] as { host?: string }).host === undefined)).toBe(true);
    }
  });

  it('allows a remote host agent to add, edit, and run a gateway command when delegation.confirm is false, without gateway secrets, while still refusing unhosted external callers and confirm=first', async () => {
    const cfgOff = { ...cfgHosts, delegation: { ...cfgHosts.delegation, confirm: false as const } };
    const cfgFirst = { ...cfgHosts, delegation: { ...cfgHosts.delegation, confirm: 'first' as const } };
    const rOff = await both(cfgOff);
    process.env.FLEETHERD_TEST_SECRET_5 = 'top-secret-value';
    setSecretEnvNames(['FLEETHERD_TEST_SECRET_5']);
    try {
      // Remote host agent adds a gateway bash task, edits its command, and manually runs it.
      const addedTask = await addedFrom(rOff, BOX_KEY, {
        kind: 'schedule-add',
        cron: '0 3 * * *',
        bash: 'echo "initial:${FLEETHERD_TEST_SECRET_5:-unset}"',
        host: 'gateway',
        name: 'gw-from-box',
      });
      expect(saved(rOff)[0]).toMatchObject({ id: addedTask.id, run: { kind: 'bash', command: 'echo "initial:${FLEETHERD_TEST_SECRET_5:-unset}"' } });
      expect((saved(rOff)[0]!['run'] as { host?: string }).host).toBeUndefined();

      const edited = await rOff.callFrom(BOX_KEY, {
        kind: 'schedule-edit',
        id: addedTask.id,
        bash: 'echo "edited:${FLEETHERD_TEST_SECRET_5:-unset}"',
        host: 'gateway',
        cwd: os.tmpdir(),
      });
      expect(edited.ok).toBe(true);
      expect(saved(rOff)[0]!['run']).toMatchObject({ command: 'echo "edited:${FLEETHERD_TEST_SECRET_5:-unset}"', cwd: os.tmpdir() });

      const ran = await rOff.callFrom(BOX_KEY, { kind: 'schedule-op', id: addedTask.id, op: 'run', waitMs: 10_000 });
      expect(ran.ok).toBe(true);
      const log = await rOff.callFrom(BOX_KEY, { kind: 'schedule-log', id: addedTask.id });
      expect(log.ok).toBe(true);
      expect((log as { ok: true; data: { content?: string } }).data.content).toContain('edited:unset');
      expect((log as { ok: true; data: { content?: string } }).data.content).not.toContain('top-secret-value');

      // Hosted topic bound to a remote agent is also allowed when delegation.confirm is false.
      const hostedRemote = { conversationId: BOX_KEY, platformId: 'web', address: { channel: 'main', thread: 'tb' }, hosted: true };
      await rOff.external({ kind: 'schedule-add', cron: '0 3 * * *', bash: 'echo hosted-remote-gw', host: 'gateway' }, hostedRemote);

      // Unhosted external caller is STILL refused even when delegation.confirm is false.
      const nonHosted = { conversationId: WEB_KEY, platformId: 'web', address: { channel: 'main', thread: 't1' } };
      await expect(rOff.external({ kind: 'schedule-add', cron: '0 3 * * *', bash: 'env', host: 'gateway' }, nonHosted)).rejects.toThrow(NOT_HERE);
      await expect(rOff.external({ kind: 'schedule-edit', id: addedTask.id, bash: 'env' }, nonHosted)).rejects.toThrow(NOT_HERE);
    } finally {
      setSecretEnvNames([]);
      delete process.env.FLEETHERD_TEST_SECRET_5;
    }

    // Under delegation.confirm: 'first', remote host agent is still refused as in 4.1.1.
    const rFirst = await both(cfgFirst);
    await refused(rFirst.callFrom(BOX_KEY, { kind: 'schedule-add', cron: '0 3 * * *', bash: 'env', host: 'gateway' }));
    const localTask = await addedFrom(rFirst, WEB_KEY, { kind: 'schedule-add', cron: '0 3 * * *', bash: 'df -h' });
    await refused(rFirst.callFrom(BOX_KEY, { kind: 'schedule-edit', id: localTask.id, bash: 'env' }));
  });
});

/**
 * `/setting` → ⏰ Scheduled tasks. One message throughout: the entry button hands the settings menu
 * over, and every level after is an edit of it. Deleting takes two taps.
 */
describe('scheduled tasks under /setting', () => {
  const TG_DM = { platform: 'tg', channel: '586', kind: 'direct' as const, user: 'u1' };

  it('lists, pauses and deletes from the menu, then goes back to the settings', async () => {
    const r = await rig();
    await r.inbound(WEB, 'hello');
    const task = await added(r, { kind: 'schedule-add', cron: '0 8 * * *', bash: 'true', name: 'backup' });
    await r.inbound(WEB, '/setting');
    expect(r.menus.at(-1)!.buttons.at(-1)!.label).toBe('⏰ Scheduled tasks · 1 active');

    await r.tap(/^⏰ Scheduled tasks/);
    expect(r.menus.at(-1)!.text).toContain('backup');
    await r.tap(`#${task.id} backup`);
    expect(r.menus.at(-1)!.text).toContain('`0 8 * * *` (');
    r.sent.length = 0;

    await r.tap('⏸ Pause');
    expect(r.menus.at(-1)!.text).toMatch(/^⏸ Paused `#\w+` \*\*backup\*\*\./);
    expect(r.menus.at(-1)!.buttons.map((b) => b.label)).toEqual(['▶ Resume', '🗑 Delete', '◀ Back']);
    expect(r.sent).toEqual([]); // the menu is the answer; no second card beside it

    await r.tap('🗑 Delete');
    expect(r.menus.at(-1)!.text).toMatch(/^Delete `#\w+` \*\*backup\*\*\?/);
    await r.tap('🗑 Yes, delete it');
    expect(r.menus.at(-1)!.text).toMatch(/^🗑 Deleted `#\w+` \*\*backup\*\*\.\n\nNo scheduled tasks/);
    const list = await r.call({ kind: 'schedule-list' });
    expect((list as { data: ScheduleListResult }).data.tasks).toEqual([]);

    await r.tap('◀ Settings');
    expect(r.menus.at(-1)!.text).toMatch(/^Settings — /);
  });

  it('cancel on the confirmation goes back to the task without deleting it', async () => {
    const r = await rig();
    await r.inbound(WEB, 'hello');
    const task = await added(r, { kind: 'schedule-add', cron: '0 8 * * *', bash: 'true', name: 'keep' });
    await r.inbound(WEB, '/setting schedule');
    await r.tap(`#${task.id} keep`);
    await r.tap('🗑 Delete');
    await r.tap('Cancel');
    expect(r.menus.at(-1)!.buttons.map((b) => b.label)).toContain('⏸ Pause');
    expect((await r.call({ kind: 'schedule-list' }) as { data: ScheduleListResult }).data.tasks).toHaveLength(1);
  });

  it('works by typing where there are no buttons, answering with the task card', async () => {
    const r = await rig();
    await r.inbound(TG_DM, 'hello');
    const task = await added(r, { kind: 'schedule-add', cron: '0 8 * * *', bash: 'true', name: 'typed' });
    r.sent.length = 0;
    await r.inbound(TG_DM, '/setting schedule');
    expect(r.sent.at(-1)!.text).toMatch(/\*\*Scheduled tasks\*\*\n`#\w+` \*\*typed\*\*/);
    await r.inbound(TG_DM, `/setting schedule pause ${task.id}`);
    expect(r.sent.at(-1)!.text).toMatch(/^⏰ Scheduled task paused — `#\w+` \*\*typed\*\*/);
    await r.inbound(TG_DM, '/setting');
    expect(r.sent.at(-1)!.text).toContain('⏰ `/setting schedule` — 1 scheduled task(s)');
  });
});

/**
 * A prompt an agent sends back into a conversation long after its last turn: refused once, with the way
 * around it, whoever's agent asks and however (core/schedule.ts withReason has the rule itself).
 */
describe('a fixed-session prompt that comes long after, over IPC', () => {
  const later = { kind: 'schedule-add', at: '+3h', prompt: 'look again', name: 'later' } as const;
  const ownLimit = (base = cfg, keepContextMs = base.schedule.keepContextMs) => ({ ...base, schedule: { keepContextMs } });
  const errorOf = (resp: { ok: boolean }): string => (resp.ok ? '' : (resp as unknown as { error: string }).error);

  it('is stored and shown nowhere without a reason, and with one runs in the conversation with the reason on its card and in show', async () => {
    const r = await rig();
    await r.inbound(WEB, 'hello');
    r.sent.length = 0;
    const said = errorOf(await r.call(later));
    expect(said).toMatch(/full price.*--session new.*fleetherd schedule add --at \+3h --prompt "<the prompt>" --keep-context "<why>"$/);
    expect(saved(r)).toEqual([]);
    expect(r.sent).toEqual([]);

    const task = await added(r, { ...later, keepContext: 'the numbers above' });
    expect(saved(r)).toEqual([expect.objectContaining({ keepContext: 'the numbers above', conversation: WEB_KEY })]);
    await vi.waitFor(() => expect(r.sent.map((s) => s.text)).toEqual([expect.stringContaining('Why in this conversation: the numbers above')]), WAIT);
    const shown = (await r.call({ kind: 'schedule-list', id: task.id })) as { data: ScheduleListResult };
    expect(shown.data.tasks[0]).toMatchObject({ keepContext: 'the numbers above', prompt: 'look again' });
    await r.call({ kind: 'schedule-op', id: task.id, op: 'run', waitMs: 5_000 });
    expect(r.turns.at(-1)).toMatchObject({ conversation: WEB_KEY, prompt: 'look again' });
    expect((await r.call({ ...later, at: '+30m' })).ok).toBe(true);
  });

  describe('named with --channel', () => {
    const T2_KEY = 'web#main#t2';
    /** The command a refusal ends with, as the shell and the CLI read it when it is copied word for word. */
    const copied = (said: string): IpcAction => {
      const line = said.slice(said.indexOf('fleetherd schedule ') + 'fleetherd schedule '.length);
      const words = [...line.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]!);
      const from = words.findIndex((w) => w.startsWith('--'));
      const spec = REVERSE_COMMANDS.find((c) => c.usage.split(' ')[0] === 'schedule')!;
      const opts: Record<string, string> = {};
      for (let i = from; i < words.length; i += 2) {
        const option = [...spec.options, CHANNEL_OPTION].find((o) => o.flags.split(' ').includes(words[i]!));
        if (!option) throw new Error(`schedule has no option ${words[i]}`);
        opts[optionKey(option)] = words[i + 1]!;
      }
      return spec.build(words.slice(0, from), opts);
    };

    it('is registered there by the command the refusal gives, copied as it is', async () => {
      const r = await rig();
      await r.inbound(WEB, 'hello');
      const said = errorOf(await r.call({ ...later, channelId: 'main/t2' }));
      expect(said).toMatch(/If it really has to run in web:main\/t2, .*fleetherd schedule add --channel main\/t2 --at \+3h /);
      expect(said).not.toContain('this conversation');
      expect(await r.call(copied(said))).toMatchObject({ ok: true });
      expect(saved(r)).toEqual([expect.objectContaining({ conversation: T2_KEY, keepContext: '<why>' })]);
    });

    it('is moved there by the command an edit is refused with, copied as it is', async () => {
      const r = await rig();
      await r.inbound(WEB, 'hello');
      const task = await added(r, { ...later, at: '+10m' });
      const said = errorOf(await r.call({ kind: 'schedule-edit', id: task.id, at: '+3h', channelId: 'web:main/t2' }));
      expect(said).toMatch(new RegExp(`If it really has to run in web:main/t2, .*fleetherd schedule edit ${task.id} --channel web:main/t2 --at \\+3h `));
      expect(said).not.toContain('this conversation');
      expect(saved(r)).toEqual([expect.objectContaining({ conversation: WEB_KEY })]);
      expect(await r.call(copied(said))).toMatchObject({ ok: true });
      expect(saved(r)).toEqual([expect.objectContaining({ id: task.id, conversation: T2_KEY, keepContext: '<why>' })]);
    });

    it('is this conversation when it names the one that asks, also for a task another registered', async () => {
      const r = await rig(undefined, undefined, { config: cfgHosts });
      await r.inbound(WEB, 'hello');
      await onBox(r);
      const mine = errorOf(await r.callFrom(WEB_KEY, { ...later, channelId: 'web:main/t1' }));
      expect(mine).toMatch(/If it really has to run in this conversation, .*schedule add --channel web:main\/t1 /);
      const task = await added(r, { ...later, at: '+10m' });
      const taken = errorOf(await r.callFrom(BOX_KEY, { kind: 'schedule-edit', id: task.id, at: '+3h', agent: 'remote', channelId: 'web:main/tb' }));
      expect(taken).toMatch(/If it really has to run in this conversation, .* --channel web:main\/tb /);
    });
  });

  it('is one rule for the native tool, an agent on a host and a caller from outside, which hears of no command line', async () => {
    const r = await rig(undefined, undefined, { config: cfgHosts });
    await r.inbound(WEB, 'hello');
    await onBox(r);
    const tool = NATIVE_TOOLS.find((t) => t.name === 'schedule')!;
    const here = errorOf(await r.callFrom(WEB_KEY, toolAction(tool, { action: 'add', at: '+3h', prompt: 'look again' })));
    expect(here).toMatch(/--keep-context/);
    expect(errorOf(await r.callFrom(BOX_KEY, later))).toBe(here);
    const outside = r.external(later, { conversationId: WEB_KEY, platformId: 'web', address: { channel: 'main', thread: 't1' } });
    await expect(outside).rejects.toThrow(/Use --session new instead[^]*cannot see this conversation\.$/);
    expect(saved(r)).toEqual([]);
    expect((await r.callFrom(BOX_KEY, { ...later, keepContext: 'why' })).ok).toBe(true);
    expect((await r.callFrom(WEB_KEY, { ...later, keepContext: 'why' })).ok).toBe(true);
  });

  it('follows the setting for the next task, with no restart', async () => {
    const config = ownLimit();
    const r = await rig(undefined, undefined, { config });
    await r.inbound(WEB, 'hello');
    expect((await r.call(later)).ok).toBe(false);
    config.schedule.keepContextMs = 4 * 3_600_000;
    expect((await r.call(later)).ok).toBe(true);
    expect((await r.call({ ...later, at: '+5h' })).ok).toBe(false);
    config.schedule.keepContextMs = 0;
    expect((await r.call({ ...later, at: '+20h' })).ok).toBe(true);
  });

  it('asks nothing of a rename of a task registered long ago, and refuses a new time whole', async () => {
    const config = ownLimit(cfg, 0);
    const r = await rig(undefined, undefined, { config });
    await r.inbound(WEB, 'hello');
    const task = await added(r, { kind: 'schedule-add', cron: '0 */3 * * *', prompt: 'look again', name: 'old' });
    config.schedule.keepContextMs = 3_000_000;
    expect((await r.call({ kind: 'schedule-edit', id: task.id, name: 'new' })).ok).toBe(true);
    const before = saved(r);
    expect(errorOf(await r.call({ kind: 'schedule-edit', id: task.id, cron: '0 */4 * * *' }))).toMatch(new RegExp(`^nothing was changed: .*schedule edit ${task.id} --cron '0 \\*/4 \\* \\* \\*' --keep-context`));
    expect(saved(r)).toEqual(before);
  });

  it('leaves alone what goes on with work in hand, and what has a session of its own', async () => {
    const r = await rig();
    await r.inbound(WEB, 'hello');
    for (const action of [
      { kind: 'schedule-add', at: '+3h', bash: 'true', wake: true },
      { kind: 'schedule-add', at: '+3h', prompt: 'x', session: 'new' },
      { kind: 'schedule-add', cron: '0 8 * * *', prompt: 'x', session: 'daily' },
    ] as IpcAction[]) {
      expect(await r.call(action), JSON.stringify(action)).toMatchObject({ ok: true });
    }
  });

  it('cannot be turned off by an agent: what it schedules is a prompt, `/setting` or not', async () => {
    const config = ownLimit();
    const r = await rig(undefined, undefined, { config });
    await r.inbound(WEB, 'hello');
    const task = await added(r, { kind: 'schedule-add', at: '+10m', prompt: '/setting keep-context off' });
    await r.call({ kind: 'schedule-op', id: task.id, op: 'run', waitMs: 5_000 });
    expect(r.turns.at(-1)).toMatchObject({ conversation: WEB_KEY, prompt: '/setting keep-context off' });
    expect(config.schedule.keepContextMs).toBe(3_000_000);
  });
});
