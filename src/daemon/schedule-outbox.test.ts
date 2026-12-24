import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebuiConfigSchema } from '../config/platform-schemas.js';
import { parseConfig } from '../config/schema.js';
import type { ConversationAddress } from '../core/conversation.js';
import type { NewTaskInput, ScheduleTask } from '../core/schedule.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import type { InboundMessage } from '../types.js';
import { createWebuiAdapter } from '../platform/webui/index.js';
import { WebRoom, type TopicNotice } from '../platform/webui/room.js';
import type { AgentFactory, AgentSession } from './agent.js';
import { ConversationStore } from './conversation-store.js';
import { Daemon } from './daemon.js';
import type { Destination, ScheduleService } from './schedule-service.js';
import { ScheduleStore } from './schedule-store.js';

/**
 * What a schedule says must reach someone or be recorded as not having. Held against the web UI's
 * own adapter and room, because the bug was in what a stub allows: `web:main` takes no message, and
 * every result, failure and card sent there was one line in the gateway's log, with the run `ok`.
 */

const HOUR = 3_600_000;
const MAIN: Destination = { platform: 'web', address: { channel: 'main' } };
const CHAT: Destination = { platform: 'tg', address: { channel: '42' } };

let dir = '';
let savedDir: string | undefined;
const daemons: Daemon[] = [];
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-schedule-outbox-'));
  savedDir = process.env.FLEETHERD_CONFIG_DIR;
  process.env.FLEETHERD_CONFIG_DIR = dir;
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(async () => {
  for (const d of daemons.splice(0)) await d.stop();
  vi.restoreAllMocks();
  if (savedDir === undefined) delete process.env.FLEETHERD_CONFIG_DIR;
  else process.env.FLEETHERD_CONFIG_DIR = savedDir;
  fs.rmSync(dir, { recursive: true, force: true });
});

function rig(opts: { locale?: 'zh-CN'; chatFails?: boolean } = {}) {
  const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const web = createWebuiAdapter({ ...WebuiConfigSchema.parse({ type: 'webui', token: 'w' }), id: 'web' });
  const spy = vi.spyOn(WebRoom.prototype, 'createTopic');
  const chat: Array<{ address: ConversationAddress; text: string }> = [];
  const chatThreads: string[] = [];
  // A chat app with threads, whose channel takes messages: Telegram, Discord, Slack, Lark.
  const tg = {
    platform: 'tg',
    platformType: 'telegram',
    capabilities: { thread: true, standaloneThread: true, maxMessageLength: 4096, editMessage: true, buttons: false, editButtons: false, reaction: false, reply: false, typing: false },
    measureRendered: (t: string) => t.length,
    sendMessage: async (address: ConversationAddress, text: string) => {
      if (opts.chatFails) throw new Error('chat not found');
      chat.push({ address, text });
      return { address, messageId: `m${chat.length}` };
    },
    sendFile: async (address: ConversationAddress) => ({ address, messageId: 'f' }),
    createThread: async (_ref: unknown, name: string) => {
      chatThreads.push(name);
      return { address: { channel: '42', thread: `th${chatThreads.length}` } };
    },
    renameThread: async () => {},
    editMessage: async () => {},
    addReaction: async () => {},
    startTyping: async () => {},
    stopTyping: async () => {},
    stop: async () => {},
  } as unknown as PlatformAdapter;
  const turns: Array<{ conversation: string; agent: string; prompt: string }> = [];
  /** What the agent's next turns fail with, while it is set. */
  const agent: { error?: string; noModel?: boolean } = {};
  const sessions = new Map<string, AgentSession>();
  const agents: AgentFactory = {
    getOrCreate(conversation, agentId) {
      const s =
        sessions.get(conversation) ??
        ({
          conversationId: conversation,
          runTurn: async (input: { prompt: string }) => {
            turns.push({ conversation, agent: agentId, prompt: input.prompt });
            if (agent.error !== undefined) throw new Error(agent.error);
          },
          ensureSession: async () => {},
          modelSelector: () => ({ current: 'm1', options: [{ value: 'm1', name: 'M1' }] }),
          setModel: async (model: string) => {
            if (agent.noModel) throw new Error('no such model today');
            return model;
          },
          abort: () => {},
          dispose: () => {},
        } as unknown as AgentSession);
      sessions.set(conversation, s);
      return s;
    },
    peek: (id) => sessions.get(id),
    dispose: (id) => void sessions.delete(id),
  };
  const parsed = parseConfig({
    platforms: { web: { type: 'webui', token: 'w' }, tg: { type: 'telegram', token: 't' } },
    agents: [{ id: 'cc', harness: 'claude', cwd: dir }, { id: 'oc', harness: 'opencode', cwd: dir }],
    routing: { default: 'cc' },
    ...(opts.locale ? { locale: opts.locale } : {}),
  });
  const store = new ScheduleStore(path.join(dir, 'schedules.json'));
  const daemon = new Daemon(
    { ...parsed, inbound: { ...parsed.inbound, mergeWindowMs: 1, maxMergeWindowMs: 1 } },
    new Map([['web', web], ['tg', tg]]),
    agents,
    path.join(dir, 'd.sock'),
    new ConversationStore(path.join(dir, 'conversations.json')),
    undefined,
    { store, runsDir: path.join(dir, 'runs') }
  );
  daemons.push(daemon);
  const { schedules } = daemon as unknown as { schedules: ScheduleService };

  let room: WebRoom | undefined;
  /** A person's topic, as the switcher's New makes one. */
  const topic = async (name: string): Promise<{ id: string; address: ConversationAddress }> => {
    const { address } = await web.createThread({ address: { channel: 'main' }, messageId: '' }, name);
    room ??= spy.mock.contexts.at(-1) as WebRoom;
    return { id: address.thread!, address };
  };
  /** A person says something in a topic, and its agent's turn ends. */
  const say = async (thread: string): Promise<void> => {
    const { onInbound } = daemon as unknown as { onInbound(m: InboundMessage): void };
    const conversation = { platform: 'web', channel: 'main', thread, kind: 'direct' as const, user: 'u' };
    const ended = vi.spyOn(WebRoom.prototype, 'setActivity');
    onInbound.call(daemon, { conversation, messageId: `in${Date.now()}`, content: 'hello', timestamp: Date.now() });
    await vi.waitFor(() => expect(ended.mock.calls.some(([id, a]) => id === thread && a?.outcome !== undefined)).toBe(true), { timeout: 5_000 });
    ended.mockRestore();
    turns.length = 0;
  };
  /** A topic someone has talked in: its conversation is known, as one that registers a task is. */
  const talkedIn = async (name: string): Promise<{ id: string; address: ConversationAddress }> => {
    const t = await topic(name);
    await say(t.id);
    return t;
  };
  return {
    schedules,
    store,
    warned,
    chat,
    chatThreads,
    turns,
    topic,
    talkedIn,
    say,
    agent,
    web,
    /** A topic as the page's list has it: where it stands, and the line beside its name. */
    row(id: string): { stage?: string; line?: string } {
      const t = (room ??= spy.mock.contexts.at(-1) as WebRoom).topicList().find((x) => x.id === id);
      return { ...(t?.stage !== undefined ? { stage: t.stage } : {}), ...(t?.line !== undefined ? { line: t.line } : {}) };
    },
    /** The person opens a topic. */
    seen: (id: string): void => void room!.markSeen(id),
    /** What is pushed to the person's devices from here on. */
    pushes(): TopicNotice[] {
      const sent: TopicNotice[] = [];
      (room ??= spy.mock.contexts.at(-1) as WebRoom).useNotifier((n) => void sent.push(n));
      return sent;
    },
    stop: async (): Promise<void> => {
      daemons.splice(daemons.indexOf(daemon), 1);
      await daemon.stop();
      spy.mockRestore();
    },
    /** Every scheduled topic the room has now, oldest first, with what was posted in it. */
    async opened(): Promise<Array<{ id: string; title: string; task?: string; said: string[] }>> {
      room ??= spy.mock.contexts.at(-1) as WebRoom | undefined;
      const list = room ? room.topics.list().filter((t) => t.scheduled).reverse() : [];
      return list.map((t) => ({ id: t.id, title: t.title, ...(t.task !== undefined ? { task: t.task } : {}), said: this.said(t.id) }));
    },
    said: (id: string): string[] => room!.history(id, {}).map((m) => m.content),
    drop: (id: string): void => void room!.deleteTopic(id),
    /** Every topic is starred or in use: the room refuses to open another. */
    full: (): void => void spy.mockImplementation(() => {
      throw new Error('every one of the 100 topics is starred or in use');
    }),
    async run(id: string): Promise<NonNullable<ScheduleTask['history']>[number]> {
      const started = schedules.scheduler.runNow(id);
      if (typeof started === 'string') throw new Error(started);
      return (await started.done)!;
    },
    /** Put a task in the store as an earlier version left it, with what happened to it since. */
    async put(input: NewTaskInput, target: Destination, over: Partial<ScheduleTask> = {}): Promise<ScheduleTask> {
      const task = await schedules.addFromPanel(input, target);
      const stored = { ...task, ...over };
      store.put(stored);
      return stored;
    },
    /** One look at the clock: what is overdue is missed, what is over expires. */
    async look(): Promise<void> {
      schedules.scheduler.start();
      schedules.scheduler.hold();
      await new Promise((r) => setTimeout(r, 20));
    },
  };
}

const daily = { cron: '0 8 * * *' };
/** Due an hour and a half ago, so the next look records it as missed. */
const overdue = (): Partial<ScheduleTask> => ({ when: { at: Date.now() - 1.5 * HOUR, tz: 'UTC' }, createdAt: Date.now() - 3 * HOUR, lastPlannedAt: undefined });
/** Its window is over and no run was due in it: made a moment ago, or a run at 08:00 is missed first, at some hours. */
const expired = (): Partial<ScheduleTask> => ({
  state: 'active',
  when: { cron: '0 8 * * *', tz: 'UTC' },
  createdAt: Date.now(),
  lastPlannedAt: undefined,
  expiresAt: Date.now() - 1,
});

describe('a task registered for the web UI with no topic (`--channel web:main`)', () => {
  it('opens a topic for each result, and the run that posted there is not the one that registered it', async () => {
    const r = rig();
    const from = await r.talkedIn('where it was asked for');
    const added = await r.schedules.add({ name: 'Backup', ...daily, bash: 'echo all copied' }, `web#main#${from.id}`, MAIN, { channel: true });
    const task = r.store.get(added.id)!;
    // The shape older versions stored: posting straight into the target.
    expect(task.run).not.toHaveProperty('session');
    await vi.waitFor(() => expect(r.said(from.id).join('\n')).toContain('Backup'));
    const cardOnly = r.said(from.id).length;

    const first = await r.run(task.id);
    await r.run(task.id);

    expect(first).toMatchObject({ status: 'ok' });
    expect(first.error).toBeUndefined();
    const opened = await r.opened();
    expect(opened).toHaveLength(2);
    for (const t of opened) {
      expect(t.title).toMatch(/⏰ Backup · \d{4}-/);
      expect(t.task).toBe(task.id);
      expect(t.said.join('\n')).toContain('all copied');
    }
    expect(r.said(from.id)).toHaveLength(cardOnly);
    expect(r.turns).toEqual([]);
  });

  it('says in one alert topic that runs were missed, reuses it, and opens another once it is deleted', async () => {
    const r = rig();
    const from = await r.talkedIn('where it was asked for');
    const before = r.said(from.id);
    const task = await r.put({ name: 'Backup', ...daily, bash: 'echo x' }, MAIN, {
      ...overdue(),
      createdBy: { conversation: `web#main#${from.id}`, platform: 'web' },
    });
    await r.look();

    const [alerts, ...rest] = await r.opened();
    expect(rest).toEqual([]);
    expect(alerts!.title).toBe('⏰ Backup · alerts');
    expect(alerts!.task).toBe(task.id);
    expect(alerts!.said).toEqual([expect.stringMatching(/missed at .* the gateway was not running at the time/)]);
    expect(r.store.get(task.id)!.lastRun).toMatchObject({ status: 'missed', error: 'the gateway was not running at the time' });
    // Kept with the task, across a restart, and held on to by the room.
    expect(new ScheduleStore(path.join(dir, 'schedules.json')).get(task.id)!.alertTopic).toEqual({ platform: 'web', channel: 'main', thread: alerts!.id });
    r.store.put({ ...r.store.get(task.id)!, state: 'paused' });
    expect(r.schedules.targets({ platform: 'web', channel: 'main', thread: alerts!.id, kind: 'thread', user: '' })).toBe(true);

    // It expires: a second thing to say, in the same topic.
    r.store.put({ ...r.store.get(task.id)!, ...expired() });
    await r.look();
    expect((await r.opened()).map((t) => t.said.length)).toEqual([2]);
    expect(r.said(alerts!.id)[1]).toContain('has expired');

    r.drop(alerts!.id);
    r.store.put({ ...r.store.get(task.id)!, state: 'active', ...overdue(), expiresAt: undefined, lastRun: undefined });
    await r.look();
    const [again, ...more] = await r.opened();
    expect(more).toEqual([]);
    expect(again!.title).toBe('⏰ Backup · alerts');
    expect(r.store.get(task.id)!.alertTopic!.thread).toBe(again!.id);

    expect(r.said(from.id)).toEqual(before);
    expect(r.turns).toEqual([]);
  });

  it('opens one alert topic for two notices at once', async () => {
    const r = rig();
    const task = await r.put({ name: 'Backup', ...daily, bash: 'echo x' }, MAIN);
    const report = (r.schedules as unknown as { reportFailure(t: ScheduleTask, a: ConversationAddress, v: string, why: string, at: number): Promise<unknown> }).reportFailure.bind(r.schedules);
    await Promise.all([report(task, { channel: 'main' }, 'failed', 'one', 0), report(task, { channel: 'main' }, 'skipped', 'two', 0)]);
    expect((await r.opened()).map((t) => t.said.length)).toEqual([2]);
  });

  it('keeps the alert topic through an edit', async () => {
    const r = rig();
    const alertTopic = { platform: 'web', channel: 'main', thread: 'aaaaaaaa' };
    const task = await r.put({ name: 'Backup', ...daily, bash: 'echo x' }, MAIN, { alertTopic });
    await r.schedules.editFromPanel(task.id, { name: 'Copy' });
    expect(r.store.get(task.id)).toMatchObject({ name: 'Copy', alertTopic });
  });

  it('gets no card and logs no warning; the conversation that made the change has it', async () => {
    const r = rig();
    const from = await r.talkedIn('where it was asked for');
    const before = r.said(from.id).length;
    const added = await r.schedules.add({ name: 'Backup', ...daily, bash: 'echo x', session: 'new' }, `web#main#${from.id}`, MAIN, { channel: true });
    r.schedules.op(added.id, 'pause', `web#main#${from.id}`);
    await r.schedules.editFromPanel(added.id, { name: 'Copy' });
    await new Promise((done) => setTimeout(done, 20));
    expect(r.said(from.id)).toHaveLength(before + 2);
    expect(await r.opened()).toEqual([]);
    expect(r.warned.mock.calls.filter(([line]) => String(line).startsWith('[schedule]'))).toEqual([]);
  });
});

describe('a task whose topic was deleted', () => {
  it('gives a command\'s result a new topic, and wakes the agent it was for there', async () => {
    const r = rig();
    const gone = await r.topic('was here');
    const key = `web#main#${gone.id}`;
    const quiet = await r.put({ name: 'Report', ...daily, bash: 'echo the numbers' }, { platform: 'web', address: gone.address });
    const waking = await r.put({ name: 'Watch', ...daily, bash: 'echo it broke', wake: true }, { platform: 'web', address: gone.address });
    expect(waking.conversation).toBe(key);
    r.drop(gone.id);

    expect(await r.run(quiet.id)).toMatchObject({ status: 'ok' });
    expect(await r.run(waking.id)).toMatchObject({ status: 'ok' });

    const opened = await r.opened();
    expect(opened.map((t) => t.task)).toEqual([quiet.id, waking.id]);
    expect(opened[0]!.said.join('\n')).toContain('the numbers');
    expect(opened[1]!.said.join('\n')).toContain('it broke');
    expect(r.turns).toEqual([{ conversation: `web#main#${opened[1]!.id}`, agent: 'cc', prompt: expect.stringContaining('it broke') }]);
  });

  it('runs a prompt in a new topic instead of in a conversation nobody can open', async () => {
    const r = rig();
    const gone = await r.topic('was here');
    const task = await r.put({ name: 'Brief', ...daily, prompt: 'brief me', agent: 'oc' }, { platform: 'web', address: gone.address }, { conversation: `web#main#${gone.id}` });
    r.store.put({ ...task, run: { kind: 'agent', agent: 'oc', prompt: 'brief me', session: 'fixed' } });
    r.drop(gone.id);

    const record = await r.run(task.id);

    const [opened] = await r.opened();
    expect(record).toMatchObject({ status: 'ok', conversation: `web#main#${opened!.id}` });
    expect(r.turns).toEqual([{ conversation: `web#main#${opened!.id}`, agent: 'oc', prompt: 'brief me' }]);
  });
});

describe('when even the alert topic cannot be reached', () => {
  it('records that the result was not delivered, and tries again next time', async () => {
    const r = rig();
    const task = await r.put({ name: 'Backup', ...daily, bash: 'echo all copied' }, MAIN);
    r.full();

    const record = await r.run(task.id);

    expect(record.status).toBe('failed');
    expect(record.error).toMatch(/^the result was not delivered: every one of the 100 topics is starred or in use; could not open a topic for this run/);
    expect(record.tail).toContain('all copied');
    // The same reason again is not taken for something the chat was already told.
    expect((await r.run(task.id)).error).toMatch(/^the result was not delivered/);
    // What the task page and `schedule show` print.
    const view = r.schedules.list(undefined, task.id).tasks[0]!;
    expect(JSON.stringify(view)).toContain('the result was not delivered');
  });

  it('keeps a run\'s own outcome beside the note when only the posting failed', async () => {
    const r = rig();
    const here = await r.topic('t');
    const task = await r.put({ name: 'Backup', ...daily, bash: 'echo x' }, { platform: 'web', address: here.address });
    const web = (r.schedules as unknown as { platforms: Map<string, PlatformAdapter> }).platforms.get('web')!;
    vi.spyOn(web, 'sendMessage').mockRejectedValue(new Error('the disk is full'));
    const record = await r.run(task.id);
    expect(record).toMatchObject({ status: 'ok', exitCode: 0 });
    expect(record.error).toBe('the result was not delivered: the disk is full');
  });

  it('writes it on a missed run too, in the language of the gateway', async () => {
    const r = rig({ locale: 'zh-CN' });
    const task = await r.put({ name: '备份', ...daily, bash: 'echo x' }, MAIN, overdue());
    r.full();
    await r.look();
    const stored = r.store.get(task.id)!;
    expect(stored.lastRun).toMatchObject({ status: 'missed', error: expect.stringMatching(/^结果没送到：every one of/) });
    expect(stored.lastRun!.error).toContain('the gateway was not running at the time');
    expect(stored.history![0]!.error).toBe(stored.lastRun!.error);
  });

  it('names the alert topic in the language of the gateway', async () => {
    const r = rig({ locale: 'zh-CN' });
    await r.topic('t');
    await r.put({ name: '备份', ...daily, bash: 'echo x' }, MAIN, overdue());
    await r.look();
    expect((await r.opened()).map((t) => t.title)).toEqual(['⏰ 备份 · 提醒']);
  });
});

describe('a platform whose channel takes messages', () => {
  it('is posted to directly, as ever: the result, the card, what was missed and what expired', async () => {
    const r = rig();
    const task = await r.put({ name: 'Backup', ...daily, bash: 'echo all copied' }, CHAT);
    expect(await r.run(task.id)).toMatchObject({ status: 'ok' });
    r.store.put({ ...r.store.get(task.id)!, ...overdue() });
    await r.look();
    r.store.put({ ...r.store.get(task.id)!, ...expired() });
    await r.look();

    expect(r.chat.map((m) => m.address)).toEqual([{ channel: '42' }, { channel: '42' }, { channel: '42' }, { channel: '42' }]);
    expect(r.chat[0]!.text).toContain('Backup');
    expect(r.chat[1]!.text).toContain('all copied');
    expect(r.chat[2]!.text).toContain('missed at');
    expect(r.chat[3]!.text).toContain('has expired');
    expect(r.chatThreads).toEqual([]);
    expect(await r.opened()).toEqual([]);
    expect(r.store.get(task.id)).not.toHaveProperty('alertTopic');
  });

  it('has a failed send logged and no more: no topic is opened for it, and the record is the run\'s', async () => {
    const r = rig({ chatFails: true });
    const task = await r.put({ name: 'Backup', ...daily, bash: 'echo x' }, CHAT);
    const record = await r.run(task.id);
    expect(record).toMatchObject({ status: 'ok', exitCode: 0 });
    expect(record.error).toBeUndefined();
    expect(r.chatThreads).toEqual([]);
    expect(r.warned.mock.calls.some(([line]) => String(line).includes('failed to post the bash result'))).toBe(true);
  });
});

/**
 * A failed command's topic stands in the page's list as a failed turn's does, so it is found without
 * opening it and pushed. Only a topic the task opened itself: any other is an agent's to report on.
 */
describe('a run that failed asks for the person', () => {
  const last = async (r: ReturnType<typeof rig>) => (await r.opened()).at(-1)!;

  it('marks the topic of a command that failed or timed out, says why, and lets go once it was looked at', async () => {
    const r = rig();
    const bad = await r.put({ name: 'Bad', ...daily, bash: 'echo boom; exit 1' }, MAIN);
    const slow = await r.put({ name: 'Slow', ...daily, bash: 'sleep 20', timeoutMs: 1_000 }, MAIN);
    const fine = await r.put({ name: 'Fine', ...daily, bash: 'echo fine' }, MAIN);

    await r.run(bad.id);
    const failed = await last(r);
    expect(r.row(failed.id)).toEqual({ stage: 'failed', line: 'exit 1' });
    expect(failed.said).toEqual([expect.stringMatching(/❌ exit 1 · [^]*boom/)]);
    r.seen(failed.id);
    expect(r.row(failed.id).stage).toBe('idle');

    await r.run(slow.id);
    expect(r.row((await last(r)).id)).toEqual({ stage: 'failed', line: 'timed out after 1.0s' });
    await r.run(fine.id);
    expect(r.row((await last(r)).id).stage).toBe('idle');
  });

  it('is pushed to the person\'s devices, with the reason, and a run that went well is not', async () => {
    const r = rig();
    await r.topic('t');
    const sent = r.pushes();
    const bad = await r.put({ name: 'Bad', ...daily, bash: 'exit 1' }, MAIN);
    const fine = await r.put({ name: 'Fine', ...daily, bash: 'echo fine' }, MAIN);
    await Promise.all([r.run(bad.id), r.run(fine.id)]);
    // The room waits a few seconds for the person to see it on screen first.
    await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 5_000 });
    const { id, title } = (await r.opened()).find((t) => t.task === bad.id)!;
    expect(sent).toEqual([{ topic: id, title: expect.stringContaining(title), body: 'exit 1' }]);
  }, 10_000);

  it('says why in the language of the gateway', async () => {
    const r = rig({ locale: 'zh-CN' });
    const slow = await r.put({ name: '慢', ...daily, bash: 'sleep 20', timeoutMs: 1_000 }, MAIN);
    await r.run(slow.id);
    expect(r.row((await last(r)).id)).toEqual({ stage: 'failed', line: '运行超时（超过 1.0s）' });
    const late = await r.put({ name: '备份', ...daily, bash: 'echo x' }, MAIN, overdue());
    await r.look();
    expect(r.row(r.store.get(late.id)!.alertTopic!.thread!)).toEqual({ stage: 'failed', line: expect.stringMatching(/^错过了 .+ 的运行：当时网关没有运行$/) });
  });

  it('leaves an exit code to whoever wrote a --notify condition, and still marks a run that never got to one', async () => {
    const r = rig();
    const judged = await r.put({ name: 'Judged', ...daily, bash: 'echo boom; exit 1', notify: 'nonzero' }, MAIN);
    await r.run(judged.id);
    const said = await last(r);
    expect(said.said).toEqual([expect.stringContaining('❌ exit 1')]);
    expect(r.row(said.id)).toEqual({ stage: 'idle' });

    const slow = await r.put({ name: 'Slow', ...daily, bash: 'sleep 20', timeoutMs: 1_000, notify: 'nonzero' }, MAIN);
    await r.run(slow.id);
    expect(r.row((await last(r)).id).stage).toBe('failed');
  });

  it('marks the first of two runs that failed alike, and the next one after a success', async () => {
    const r = rig();
    const flag = path.join(dir, 'fixed');
    const task = await r.put({ name: 'Check', ...daily, bash: `test -e ${flag}` }, MAIN);
    const stages: Array<string | undefined> = [];
    for (const fixed of [false, false, true, false]) {
      if (fixed) fs.writeFileSync(flag, '');
      else fs.rmSync(flag, { force: true });
      await r.run(task.id);
      stages.push(r.row((await last(r)).id).stage);
    }
    expect(stages).toEqual(['failed', 'idle', 'idle', 'failed']);
  });

  it('takes its own mark off a day\'s topic once a run succeeds there, one that posts nothing included', async () => {
    const r = rig();
    const flag = path.join(dir, 'fixed');
    const task = await r.put({ name: 'Check', ...daily, bash: `test -e ${flag}`, session: 'daily' }, MAIN);
    const quiet = await r.put({ name: 'Quiet', ...daily, bash: `test -e ${flag} || sleep 20`, timeoutMs: 1_000, session: 'daily', notify: 'nonzero' }, MAIN);
    await r.run(task.id);
    await r.run(quiet.id);
    const topics = await r.opened();
    expect(topics.map((t) => r.row(t.id).stage)).toEqual(['failed', 'failed']);
    fs.writeFileSync(flag, '');
    await r.run(task.id);
    await r.run(quiet.id);
    expect(topics.map((t) => r.said(t.id).length)).toEqual([2, 1]);
    expect(topics.map((t) => r.row(t.id))).toEqual([{ stage: 'idle' }, { stage: 'idle' }]);
  });

  it('never takes off what an agent\'s turn left in the day\'s topic, before its own mark or after', async () => {
    const r = rig();
    const flag = path.join(dir, 'fixed');
    const task = await r.put({ name: 'Check', ...daily, bash: `test -e ${flag}`, session: 'daily' }, MAIN);
    await r.run(task.id);
    const { id } = await last(r);
    r.agent.error = 'API Error: 529 overloaded';
    await r.say(id);
    expect(r.row(id)).toEqual({ stage: 'failed', line: 'API Error: 529 overloaded' });
    fs.writeFileSync(flag, '');
    await r.run(task.id);
    expect(r.row(id)).toEqual({ stage: 'failed', line: 'API Error: 529 overloaded' });

    // The command fails over it twice, each for a reason of its own, and then succeeds.
    fs.rmSync(flag);
    await r.run(task.id);
    expect(r.row(id)).toEqual({ stage: 'failed', line: 'exit 1' });
    r.store.put({ ...r.store.get(task.id)!, run: { ...task.run, command: 'exit 3' } as ScheduleTask['run'] });
    await r.run(task.id);
    expect(r.row(id)).toEqual({ stage: 'failed', line: 'exit 3' });
    r.store.put({ ...r.store.get(task.id)!, run: { ...task.run, command: 'true' } as ScheduleTask['run'] });
    await r.run(task.id);
    expect(r.row(id)).toEqual({ stage: 'failed', line: 'API Error: 529 overloaded' });
  });

  it('is still there after a restart, and still its own to take off', async () => {
    const before = rig();
    const flag = path.join(dir, 'fixed');
    const task = await before.put({ name: 'Check', ...daily, bash: `test -e ${flag}`, session: 'daily' }, MAIN);
    await before.run(task.id);
    const { id } = await last(before);
    await before.stop();

    const after = rig();
    await after.topic('another');
    expect(after.row(id)).toEqual({ stage: 'failed', line: 'exit 1' });
    fs.writeFileSync(flag, '');
    await after.run(task.id);
    expect(after.said(id)).toHaveLength(2);
    expect(after.row(id).stage).toBe('idle');
  });

  it('marks the alert topic for a run that was missed, of a command or a prompt', async () => {
    const r = rig();
    const command = await r.put({ name: 'Backup', ...daily, bash: 'echo x' }, MAIN, overdue());
    const prompt = await r.put({ name: 'Brief', ...daily, prompt: 'brief me', session: 'new' }, MAIN, overdue());
    const silent = await r.put({ name: 'Silent', ...daily, bash: 'echo x', notify: 'never' }, MAIN, overdue());
    await r.look();
    const alerts = (task: ScheduleTask) => r.row(r.store.get(task.id)!.alertTopic!.thread!);
    for (const task of [command, prompt]) {
      expect(alerts(task)).toEqual({ stage: 'failed', line: expect.stringMatching(/^missed at \d{4}-.*: the gateway was not running at the time$/) });
    }
    expect(alerts(silent)).toEqual({ stage: 'idle' });
  });

  it('does not mark it for a run skipped because the one before was still going', async () => {
    const r = rig();
    const busy = await r.put({ name: 'Busy', ...daily, bash: 'sleep 0.3' }, MAIN);
    const running = r.run(busy.id);
    r.store.put({ ...r.store.get(busy.id)!, when: { cron: '* * * * *', tz: 'UTC' }, createdAt: Date.now() - 2 * 60_000, lastPlannedAt: Date.now() - 2 * 60_000 });
    await r.look();
    const [alerts] = await r.opened();
    expect(alerts!.id).toBe(r.store.get(busy.id)!.alertTopic!.thread);
    expect(alerts!.said).toEqual([expect.stringContaining('the previous run was still going')]);
    expect(r.row(alerts!.id)).toEqual({ stage: 'idle' });
    await running;
  });

  it('leaves a topic the task only posts into as it was', async () => {
    const r = rig();
    const here = await r.talkedIn('at work');
    const before = r.row(here.id);
    expect(before.stage).toBe('review');
    const task = await r.put({ name: 'Check', ...daily, bash: 'exit 1' }, { platform: 'web', address: here.address });
    await r.run(task.id);
    expect(r.said(here.id).join('\n')).toContain('❌ exit 1');
    expect(r.row(here.id)).toEqual(before);
    expect(await r.opened()).toEqual([]);
  });

  it('leaves a run that woke an agent to that turn, and marks one whose agent could not be woken', async () => {
    const r = rig();
    const task = await r.put({ name: 'Watch', ...daily, bash: 'exit 1', wake: true, session: 'new', agent: 'cc', model: 'm1' }, MAIN);
    await r.run(task.id);
    expect(r.turns).toHaveLength(1);
    expect(r.row((await last(r)).id).stage).toBe('review');

    r.agent.noModel = true;
    await r.run(task.id);
    expect(r.turns).toHaveLength(1);
    expect(r.row((await last(r)).id)).toEqual({ stage: 'failed', line: 'could not set model "m1": no such model today' });
    await r.run(task.id);
    expect(r.row((await last(r)).id).stage).toBe('idle');

    // A command that did well is no failure for want of an agent; the run's record says what happened.
    r.store.put({ ...r.store.get(task.id)!, run: { ...task.run, command: 'true' } as ScheduleTask['run'], lastRun: undefined });
    expect(await r.run(task.id)).toMatchObject({ status: 'failed' });
    expect(r.row((await last(r)).id).stage).toBe('idle');
  });

  it('marks a day\'s topic whose agent was changed, when the command it was to hear of failed', async () => {
    const r = rig();
    const task = await r.put({ name: 'Watch', ...daily, bash: 'exit 1', wake: true, session: 'daily', agent: 'cc' }, MAIN);
    await r.run(task.id);
    const { id } = await last(r);
    r.seen(id);
    (r.schedules as unknown as { registry: { runScheduledPrompt: unknown } }).registry.runScheduledPrompt = async () => ({ refused: 'this topic is now answered by oc, not cc' });
    r.store.put({ ...r.store.get(task.id)!, run: { ...task.run, command: 'exit 2' } as ScheduleTask['run'] });
    await r.run(task.id);
    expect(r.row(id)).toEqual({ stage: 'failed', line: 'this topic is now answered by oc, not cc' });
    r.seen(id);
    await r.run(task.id);
    expect(r.row(id).stage).toBe('idle');
  });

  it('leaves a failed prompt run to its own turn', async () => {
    const r = rig();
    r.agent.error = 'API Error: 529 overloaded';
    const task = await r.put({ name: 'Brief', ...daily, prompt: 'brief me', session: 'new' }, MAIN);
    const marked = vi.spyOn(WebRoom.prototype, 'setActivity');
    await r.run(task.id);
    expect(marked.mock.calls.map(([, a]) => a?.outcome).filter((o) => o !== undefined)).toEqual([
      { kind: 'failed', at: expect.any(Number), line: 'API Error: 529 overloaded', reason: 'other' },
    ]);
  });

  it('never marks a coordination topic an external caller opened (security invariant 11)', async () => {
    const r = rig();
    const task = await r.put({ name: 'Check', ...daily, bash: 'exit 1', session: 'daily' }, MAIN);
    await r.run(task.id);
    const { id } = await last(r);
    r.seen(id);
    const outbox = (r.schedules as unknown as { outbox: { coordinationTopic(p: string, a: ConversationAddress): boolean } }).outbox;
    outbox.coordinationTopic = (_p, a) => a.thread === id;
    const marked = vi.spyOn(WebRoom.prototype, 'setActivity');
    r.store.put({ ...r.store.get(task.id)!, run: { ...task.run, command: 'exit 2' } as ScheduleTask['run'] });
    expect((await r.run(task.id)).error).toBe('exit 2');
    r.store.put({ ...r.store.get(task.id)!, run: { ...task.run, command: 'true' } as ScheduleTask['run'] });
    await r.run(task.id);
    expect(marked).not.toHaveBeenCalled();
    expect(r.said(id)).toHaveLength(1);
  });

  it('keeps the run\'s record when the mark cannot be set, and says so in the log', async () => {
    const r = rig();
    const task = await r.put({ name: 'Check', ...daily, bash: 'exit 1' }, MAIN);
    vi.spyOn(WebRoom.prototype, 'setActivity').mockImplementation(() => {
      throw new Error('the disk is full');
    });
    expect(await r.run(task.id)).toMatchObject({ status: 'failed', error: 'exit 1', exitCode: 1 });
    expect(r.warned.mock.calls.some((line) => line.join(' ').includes('the disk is full'))).toBe(true);
  });

  it('changes nothing on a chat app, which lists no topics', async () => {
    const r = rig();
    const task = await r.put({ name: 'Check', ...daily, bash: 'exit 1', session: 'new' }, CHAT);
    expect(await r.run(task.id)).toMatchObject({ status: 'failed', error: 'exit 1' });
    expect(r.chatThreads).toHaveLength(1);
    expect(r.chat.at(-1)!.text).toContain('❌ exit 1');
    expect(r.warned).not.toHaveBeenCalled();
  });
});
