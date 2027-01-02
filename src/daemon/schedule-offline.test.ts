import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebuiConfigSchema } from '../config/platform-schemas.js';
import { parseConfig } from '../config/schema.js';
import type { ConversationAddress } from '../core/conversation.js';
import type { NewTaskInput, ScheduleTask } from '../core/schedule.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import { createWebuiAdapter } from '../platform/webui/index.js';
import { WebRoom } from '../platform/webui/room.js';
import type { TopicNotice } from '../platform/webui/topic-stage.js';
import { FakeHost } from '../remote/fake-host.test-helpers.js';
import { RemoteHost } from '../remote/host.js';
import { removeDir } from '../test-utils/temp-dir.test-helpers.js';
import type { InboundMessage } from '../types.js';
import type { AgentFactory, AgentSession } from './agent.js';
import { ConversationStore } from './conversation-store.js';
import { Daemon } from './daemon.js';
import { remoteHosts } from './remote-hosts.js';
import type { ScheduleService } from './schedule-service.js';
import { ScheduleStore } from './schedule-store.js';
import { runRemoteBashCommand } from './shell-run.js';

/**
 * A scheduled run whose host is away waits ten minutes for it and no longer, and is not made late.
 * Through 3.117.0 it waited for as long as the host was gone: the command ran hours after its time and
 * was recorded ok, every run in between was skipped as "still going", and nobody was told.
 *
 * Against the real link (remote/host.ts, connection.ts) and the web UI's own room, on a fake clock.
 */

const SECOND = 1_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** The gateway tries a lost host again every half minute at the slowest. */
const RECONNECT = 40 * SECOND;
const OFFLINE = 'host "box" is offline: it did not come back within 10m, so this run was not made';
const LOST = 'host "box" disconnected while the command ran, and no result came within 10m of its time limit: the result is unknown';

let dir = '';
let savedDir: string | undefined;
const cleanups: Array<() => Promise<void> | void> = [];
beforeEach(() => {
  // setImmediate stays real: a command on the gateway's machine is a real process, waited for with `ended`.
  vi.useFakeTimers({ now: Date.UTC(2026, 10, 7, 4, 0, 0), toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-schedule-offline-'));
  savedDir = process.env.FLEETHERD_CONFIG_DIR;
  process.env.FLEETHERD_CONFIG_DIR = dir;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(async () => {
  vi.useRealTimers();
  for (const undo of cleanups.splice(0)) await undo();
  vi.restoreAllMocks();
  if (savedDir === undefined) delete process.env.FLEETHERD_CONFIG_DIR;
  else process.env.FLEETHERD_CONFIG_DIR = savedDir;
  removeDir(dir);
});

const wait = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);
/** A real process coming to its end, which no clock here moves. */
const ended = async (over: () => boolean): Promise<void> => {
  while (!over()) await new Promise((r) => setImmediate(r));
};
/** The host goes, and the gateway's connection has noticed. */
const lose = async (box: FakeHost): Promise<void> => {
  box.goOffline();
  await wait(1);
};

/** A host the gateway has reached before, unless `never`: that is the one a request used to wait on for ever. */
async function hostBox(opts: { never?: boolean } = {}): Promise<{ box: FakeHost; host: RemoteHost }> {
  const box = new FakeHost();
  if (opts.never) box.goOffline();
  const host = new RemoteHost({ id: 'box', ns: 'g', epoch: 'E1', transport: box.transport, binary: () => undefined });
  cleanups.push(() => host.close());
  const reached = host.ready().then(() => true, () => false);
  await wait(SECOND);
  expect(await reached).toBe(!opts.never);
  vi.spyOn(remoteHosts, 'get').mockImplementation((id) => (id === 'box' ? host : undefined));
  return { box, host };
}

async function rig(opts: { never?: boolean; locale?: 'zh-CN' } = {}) {
  const { box, host } = await hostBox(opts);
  const web = createWebuiAdapter({ ...WebuiConfigSchema.parse({ type: 'webui', token: 'w' }), id: 'web' });
  const chat: Array<{ address: ConversationAddress; text: string }> = [];
  // A chat app, whose channel takes messages itself.
  const tg = {
    platform: 'tg',
    platformType: 'telegram',
    capabilities: { thread: true, standaloneThread: true, maxMessageLength: 4096 },
    measureRendered: (t: string) => t.length,
    sendMessage: async (address: ConversationAddress, text: string) => {
      chat.push({ address, text });
      return { address, messageId: `m${chat.length}` };
    },
    createThread: async () => {
      throw new Error('no topic is to be opened');
    },
    renameThread: async () => {},
    editMessage: async () => {},
    addReaction: async () => {},
    startTyping: async () => {},
    stopTyping: async () => {},
    sendFile: async (address: ConversationAddress) => ({ address, messageId: 'f' }),
    stop: async () => {},
  } as unknown as PlatformAdapter;
  const spy = vi.spyOn(WebRoom.prototype, 'createTopic');
  const turns: Array<{ conversation: string; agent: string; prompt: string }> = [];
  const sessions = new Map<string, AgentSession>();
  const agents: AgentFactory = {
    getOrCreate(conversation, agentId) {
      const s =
        sessions.get(conversation) ??
        ({
          conversationId: conversation,
          runTurn: async (input: { prompt: string }) => {
            // An agent on a host is reached the way its process is: through the link, however long that takes.
            if (agentId === 'far') await host.rpc('stat', { path: '~' });
            turns.push({ conversation, agent: agentId, prompt: input.prompt });
          },
          ensureSession: async () => {},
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
    hosts: { box: { ssh: 'u@box.example' } },
    agents: [{ id: 'cc', harness: 'claude', cwd: dir }, { id: 'far', harness: 'claude', host: 'box' }],
    routing: { default: 'cc' },
    ...(opts.locale ? { locale: opts.locale } : {}),
  });
  const store = new ScheduleStore(path.join(dir, 'schedules.json'));
  const daemon = new Daemon(
    parsed,
    new Map([['web', web], ['tg', tg]]),
    agents,
    path.join(dir, 'd.sock'),
    new ConversationStore(path.join(dir, 'conversations.json')),
    undefined,
    { store, runsDir: path.join(dir, 'runs') }
  );
  cleanups.push(() => daemon.stop());
  const { schedules } = daemon as unknown as { schedules: ScheduleService };

  /** A person's topic, answered by `agent`. */
  const topic = async (agent: string): Promise<{ id: string; address: ConversationAddress; key: string }> => {
    const { address } = await web.createThread({ address: { channel: 'main' }, messageId: '' }, 'a topic');
    const key = `web#main#${address.thread!}`;
    (daemon as unknown as { registry: { ensureState(k: string, p: string, a: string): unknown } }).registry.ensureState(key, 'web', agent);
    return { id: address.thread!, address, key };
  };
  // The room is made on first use; everything read below goes through it.
  await topic('cc');
  const room = spy.mock.contexts.at(-1) as WebRoom;
  const pushed: TopicNotice[] = [];
  room.useNotifier((n) => void pushed.push(n));
  const said = (id: string): string[] => room.history(id, {}).map((m) => m.content);
  return {
    box,
    host,
    schedules,
    store,
    turns,
    topic,
    chat,
    pushed,
    said,
    seen: (id: string): void => void room.markSeen(id),
    stage: (id: string) => room.topicList().find((t) => t.id === id)?.stage,
    line: (id: string) => room.topicList().find((t) => t.id === id)?.line,
    quiet: (id: string) => room.topicList().find((t) => t.id === id)?.quiet,
    /** Every topic a task opened, oldest first. */
    opened: () => room.topics.list().filter((t) => t.scheduled).reverse().map((t) => ({ id: t.id, title: t.title, said: said(t.id) })),
    async put(input: NewTaskInput, thread?: string): Promise<ScheduleTask> {
      return schedules.addFromPanel({ name: 'Job', cron: '0 8 * * *', ...input }, { platform: 'web', address: { channel: 'main', ...(thread ? { thread } : {}) } });
    },
    say(thread: string, content: string): void {
      const { onInbound } = daemon as unknown as { onInbound(m: InboundMessage): void };
      onInbound.call(daemon, { conversation: { platform: 'web', channel: 'main', thread, kind: 'direct', user: 'u' }, messageId: 'in1', content, timestamp: Date.now() });
    },
    start(id: string): void {
      const started = schedules.scheduler.runNow(id);
      if (typeof started === 'string') throw new Error(started);
    },
    running: (id: string) => schedules.scheduler.isRunning(id),
    last: (id: string) => store.get(id)!.lastRun,
  };
}

describe('a command whose host is offline', () => {
  const command = { bash: 'make backup', host: 'box', timeoutMs: 5 * SECOND };

  it('waits ten minutes, then fails naming the host, asks for the person, and is never run late', async () => {
    const r = await rig();
    const task = await r.put(command);
    await lose(r.box);
    r.start(task.id);
    await wait(10 * MINUTE - SECOND);
    expect(r.running(task.id)).toBe(true);
    await wait(2 * SECOND);

    expect(r.running(task.id)).toBe(false);
    expect(r.last(task.id)).toMatchObject({ status: 'failed', error: OFFLINE });
    const [topic, ...more] = r.opened();
    expect(more).toEqual([]);
    expect(topic!.said).toEqual([expect.stringContaining(`❌ ${OFFLINE}`)]);
    expect([r.stage(topic!.id), r.line(topic!.id)]).toEqual(['failed', OFFLINE]);
    await wait(5 * SECOND);
    expect(r.pushed).toEqual([{ topic: topic!.id, title: expect.any(String), body: OFFLINE }]);

    r.box.comeBack();
    await wait(HOUR);
    expect(r.box.ran).toEqual([]);
    r.start(task.id);
    await wait(RECONNECT);
    expect(r.box.ran).toEqual(['make backup']);
    expect(r.last(task.id)).toMatchObject({ status: 'ok', exitCode: 0 });
  });

  it('runs as usual when the host is back within the ten minutes', async () => {
    const r = await rig();
    const task = await r.put(command);
    await lose(r.box);
    r.start(task.id);
    await wait(9 * MINUTE);
    r.box.comeBack();
    await wait(RECONNECT);
    expect(r.box.ran).toEqual(['make backup']);
    expect(r.last(task.id)).toMatchObject({ status: 'ok', exitCode: 0 });
  });

  it('says so in the language of the gateway, in both the topic and the record, while keeping wake text in English', async () => {
    const offlineZh = '主机 box 离线，等了 10m 仍没连上，这一次作废';
    const r = await rig({ locale: 'zh-CN' });
    const t = await r.topic('cc');
    const task = await r.put({ ...command, wake: true }, t.id);
    await lose(r.box);
    r.start(task.id);
    await wait(10 * MINUTE + 5 * SECOND);
    expect(r.said(t.id).at(-1)).toContain(offlineZh);
    expect(r.last(task.id)!.error).toBe(offlineZh);
    expect(r.store.get(task.id)!.history?.[0]?.error).toBe(offlineZh);
    expect(r.turns).toEqual([{ conversation: t.key, agent: 'cc', prompt: `↳ Scheduled task "Job" · ${OFFLINE} · 10m` }]);
  });

  it('deduplicates outage notices on a zh-CN gateway, including across a pre-upgrade English record', async () => {
    const offlineZh = '主机 box 离线，等了 10m 仍没连上，这一次作废';
    const r = await rig({ locale: 'zh-CN' });
    const t = await r.topic('cc');
    const task = await r.put({ prompt: 'look', agent: 'far', session: 'new', cron: '*/5 * * * *' }, t.id);
    r.schedules.scheduler.start();
    await lose(r.box);
    await wait(3 * HOUR);
    const failed = r.store.get(task.id)!.history!.filter((h) => h.status === 'failed');
    expect(failed.length).toBeGreaterThan(0);
    expect(failed.every((h) => h.error === offlineZh)).toBe(true);
    expect(r.pushed).toHaveLength(1);
    expect(r.pushed[0]!.body).toBe(offlineZh);
    const alerts = r.opened().find((o) => o.title.includes('提醒'))!;
    expect(alerts.said.filter((s) => s.includes(offlineZh))).toHaveLength(1);

    // Pre-upgrade English record on disk: next offline run still deduplicates.
    const prior = r.store.get(task.id)!;
    const legacy = { at: prior.lastRun!.at, status: 'failed' as const, error: OFFLINE };
    r.store.put({ ...prior, lastRun: legacy, history: [legacy] });
    await wait(20 * MINUTE);
    expect(r.pushed).toHaveLength(1);
    expect(alerts.said.filter((s) => s.includes(offlineZh))).toHaveLength(1);

    // Stopping the gateway while a prompt run waits for an offline host records Chinese too.
    const waiting = await r.put({ prompt: 'brief me', agent: 'far', session: 'new' });
    r.start(waiting.id);
    await wait(MINUTE);
    r.schedules.scheduler.stop();
    await wait(SECOND);
    expect(r.last(waiting.id)).toMatchObject({ status: 'interrupted', error: '网关在运行期间已停止' });
  });

  it('disturbs nobody with --notify never', async () => {
    const r = await rig();
    const task = await r.put({ ...command, notify: 'never' });
    await lose(r.box);
    r.start(task.id);
    await wait(11 * MINUTE);
    expect(r.last(task.id)).toMatchObject({ status: 'failed', error: OFFLINE });
    // It is kept to be looked up, unread and marked nowhere.
    const [kept, ...more] = r.opened();
    expect(more).toEqual([]);
    expect(kept!.said).toEqual([expect.stringContaining(OFFLINE)]);
    expect([r.stage(kept!.id), r.quiet(kept!.id)]).toEqual(['idle', true]);
    expect(r.pushed).toEqual([]);
  });

  it('fails at once on a host that was never reached, with the reason', async () => {
    const r = await rig({ never: true });
    const task = await r.put(command);
    r.start(task.id);
    await wait(RECONNECT);
    expect(r.last(task.id)).toMatchObject({ status: 'failed', error: expect.stringMatching(/^cannot reach host "box": .*No route to host/) });
  });

  it('is news once in an outage, for a task due more often than the wait is long', async () => {
    const r = await rig();
    const t = await r.topic('cc');
    const task = await r.put({ prompt: 'look', agent: 'far', session: 'new', cron: '*/5 * * * *' }, t.id);
    r.schedules.scheduler.start();
    await lose(r.box);
    await wait(3 * HOUR);
    const kinds = new Set(r.store.get(task.id)!.history!.map((h) => h.status));
    expect(kinds).toEqual(new Set(['failed', 'skipped']));
    expect(r.pushed).toHaveLength(1);
    const lines = [...r.said(t.id), ...r.opened().flatMap((o) => o.said)].filter((s) => /still going|offline/.test(s));
    expect(lines).toHaveLength(2);

    // It went well in between, so the next outage is news.
    r.box.comeBack();
    await wait(15 * MINUTE);
    expect(r.last(task.id)!.status).toBe('ok');
    r.seen(r.opened().find((o) => o.title.includes('alerts'))!.id);
    await wait(SECOND);
    await lose(r.box);
    await wait(HOUR);
    expect(r.pushed.filter((p) => p.body === OFFLINE)).toHaveLength(2);
  });
});

describe('the agent a command wakes', () => {
  const waking = { bash: 'make backup', host: 'box', timeoutMs: 5 * SECOND, wake: true };

  it('is woken with the reason when its command could not be run', async () => {
    const r = await rig();
    const t = await r.topic('cc');
    const task = await r.put(waking, t.id);
    await lose(r.box);
    r.start(task.id);
    await wait(10 * MINUTE + 5 * SECOND);
    expect(r.last(task.id)).toMatchObject({ status: 'failed', error: OFFLINE });
    expect(r.turns).toEqual([{ conversation: t.key, agent: 'cc', prompt: `↳ Scheduled task "Job" · ${OFFLINE} · 10m` }]);
  });

  it('is told once its own host is back, when that is the one that is away; the run does not wait, and the person knows', async () => {
    const r = await rig();
    const t = await r.topic('far');
    const task = await r.put(waking, t.id);
    await lose(r.box);
    r.start(task.id);
    await wait(10 * MINUTE + 5 * SECOND);
    expect(r.running(task.id)).toBe(false);
    expect(r.last(task.id)).toMatchObject({ status: 'failed', error: OFFLINE });
    expect(r.stage(t.id)).toBe('failed');
    expect(r.pushed.map((p) => p.topic)).toEqual([t.id]);

    // The next runs fail as well: they leave the agent no turn each, and do not use up the times it may be woken.
    for (let i = 0; i < 4; i++) {
      r.start(task.id);
      await wait(11 * MINUTE);
    }
    expect(r.store.get(task.id)).toMatchObject({ runs: 5, wakes: 1, state: 'active' });
    expect(r.said(t.id).filter((s) => s.includes('host "box" is offline: far is woken once it is back'))).toHaveLength(1);
    expect(r.turns).toEqual([]);

    r.box.comeBack();
    await wait(RECONNECT);
    expect(r.turns).toEqual([{ conversation: t.key, agent: 'far', prompt: `↳ Scheduled task "Job" · ${OFFLINE} · 10m` }]);
    expect(r.box.ran).toEqual([]);
  });

  it('gets ten minutes for its own host, when only that one is away, and then waits outside the run', async () => {
    const r = await rig();
    const t = await r.topic('far');
    const task = await r.put({ bash: 'echo it broke', wake: true, timeoutMs: 20 * SECOND }, t.id);
    await lose(r.box);
    r.start(task.id);
    await ended(() => r.said(t.id).some((s) => s.includes('it broke') && s.includes('✅')));
    await wait(10 * MINUTE - SECOND);
    expect(r.running(task.id)).toBe(true);
    await wait(2 * SECOND);
    expect(r.last(task.id)).toMatchObject({ status: 'ok', exitCode: 0 });
    expect([r.stage(t.id), r.line(t.id)]).toEqual(['failed', 'host "box" is offline: far is woken once it is back']);
    r.box.comeBack();
    await wait(RECONNECT);
    expect(r.turns).toEqual([{ conversation: t.key, agent: 'far', prompt: expect.stringMatching(/^↳ Scheduled task "Job" · exit 0 · .*\n\nit broke$/) }]);
  });

  it('leaves nothing behind where each run has a throwaway conversation', async () => {
    const r = await rig();
    const task = await r.schedules.addFromPanel(
      { name: 'Job', cron: '0 8 * * *', ...waking, session: 'new', agent: 'far' },
      { platform: 'tg', address: { channel: '42' } }
    );
    const { registry } = r.schedules as unknown as { registry: { releaseScheduled(key: string): void } };
    const released = vi.spyOn(registry, 'releaseScheduled');
    await lose(r.box);
    for (const runs of [1, 2]) {
      r.start(task.id);
      await wait(11 * MINUTE);
      // The one still to be woken keeps its conversation; the one it took over from is done with.
      expect(released).toHaveBeenCalledTimes(runs - 1);
    }
    r.box.comeBack();
    await wait(RECONNECT);
    expect(r.turns).toHaveLength(1);
    expect(new Set(released.mock.calls.map(([key]) => key)).size).toBe(2);
    expect(released.mock.calls.at(-1)![0]).toBe(r.turns[0]!.conversation);
  });

  it('is not told of a task deleted meanwhile, and nobody is with --notify never', async () => {
    const r = await rig();
    const t = await r.topic('far');
    const task = await r.put({ ...waking, notify: 'never' }, t.id);
    const before = r.said(t.id).length;
    await lose(r.box);
    r.start(task.id);
    await wait(11 * MINUTE);
    expect(r.last(task.id)).toMatchObject({ status: 'failed', error: OFFLINE });
    expect(r.said(t.id)).toHaveLength(before);
    expect(r.pushed).toEqual([]);
    r.schedules.op(task.id, 'remove', undefined);
    r.box.comeBack();
    await wait(RECONNECT);
    expect(r.turns).toEqual([]);
  });
});

describe('a prompt whose agent\'s host is offline', () => {
  it('fails after ten minutes in the alert topic, opens none for the run, and is never sent late', async () => {
    const r = await rig();
    const t = await r.topic('cc');
    const task = await r.put({ prompt: 'brief me', agent: 'far', session: 'new' }, t.id);
    await lose(r.box);
    r.start(task.id);
    await wait(10 * MINUTE - SECOND);
    expect(r.running(task.id)).toBe(true);
    expect(r.opened()).toEqual([]);
    await wait(2 * SECOND);

    expect(r.running(task.id)).toBe(false);
    expect(r.last(task.id)).toMatchObject({ status: 'failed', error: OFFLINE });
    const [alerts, ...more] = r.opened();
    expect(more).toEqual([]);
    expect(alerts).toMatchObject({ title: '⏰ Job · alerts', said: [expect.stringContaining(OFFLINE)] });
    expect([r.stage(alerts!.id), r.line(alerts!.id)]).toEqual(['failed', OFFLINE]);
    expect(r.store.get(task.id)!.history![0]!.conversation).toBe(`web#main#${alerts!.id}`);
    await wait(5 * SECOND);
    expect(r.pushed.map((p) => [p.topic, p.body])).toEqual([[alerts!.id, OFFLINE]]);

    r.box.comeBack();
    await wait(HOUR);
    expect(r.turns).toEqual([]);
    expect(r.opened()).toHaveLength(1);
    r.start(task.id);
    await wait(RECONNECT);
    expect(r.turns.map((x) => x.prompt)).toEqual(['brief me']);
    expect(r.last(task.id)).toMatchObject({ status: 'ok' });
  });

  it('runs as usual when the host is back within the ten minutes', async () => {
    const r = await rig();
    const task = await r.put({ prompt: 'brief me', agent: 'far', session: 'new' });
    await lose(r.box);
    r.start(task.id);
    await wait(9 * MINUTE);
    r.box.comeBack();
    await wait(RECONNECT);
    expect(r.turns.map((x) => x.prompt)).toEqual(['brief me']);
    expect(r.last(task.id)).toMatchObject({ status: 'ok' });
  });

  it('says so in the conversation it runs in, a fixed one or the day\'s, with no start notice', async () => {
    const r = await rig();
    const t = await r.topic('far');
    const fixed = await r.put({ prompt: 'go on', agent: 'far', session: 'fixed' }, t.id);
    const daily = await r.put({ name: 'Daily', prompt: 'count', agent: 'far', session: 'daily' });
    r.start(daily.id);
    await wait(SECOND);
    const [today] = r.opened();
    const before = today!.said.length;
    r.turns.length = 0;

    await lose(r.box);
    r.start(fixed.id);
    r.start(daily.id);
    await wait(10 * MINUTE + SECOND);
    expect(r.said(t.id)).toEqual([expect.stringContaining('Job'), expect.stringContaining(OFFLINE)]);
    expect(r.stage(t.id)).toBe('failed');
    expect(r.said(today!.id).slice(before)).toEqual([expect.stringContaining(OFFLINE)]);
    expect(r.stage(today!.id)).toBe('failed');
    expect(r.opened()).toHaveLength(1);
    r.box.comeBack();
    await wait(HOUR);
    expect(r.turns).toEqual([]);
  });

  it('says so in the chat it posts to, where that takes messages', async () => {
    const r = await rig();
    const task = await r.schedules.addFromPanel(
      { name: 'Job', cron: '0 8 * * *', prompt: 'brief me', agent: 'far', session: 'new' },
      { platform: 'tg', address: { channel: '42' } }
    );
    await lose(r.box);
    r.chat.length = 0;
    r.start(task.id);
    await wait(10 * MINUTE + SECOND);
    expect(r.chat).toEqual([{ address: { channel: '42' }, text: expect.stringContaining(OFFLINE) }]);
    expect(r.last(task.id)!.error).toBe(OFFLINE);
  });

  it('holds a restart while it waits, and ends interrupted when the gateway stops all the same', async () => {
    const r = await rig();
    const task = await r.put({ prompt: 'brief me', agent: 'far', session: 'new' });
    await lose(r.box);
    r.start(task.id);
    await wait(MINUTE);
    expect(r.schedules.runsHoldingRestart()).toBe(1);
    r.schedules.scheduler.stop();
    await wait(SECOND);
    expect(r.schedules.runsHoldingRestart()).toBe(0);
    expect(r.last(task.id)).toMatchObject({ status: 'interrupted' });
    expect(r.opened()).toEqual([]);
  });

  it('leaves a person\'s message there waiting for as long as it takes', async () => {
    const r = await rig();
    const t = await r.topic('far');
    await lose(r.box);
    r.say(t.id, 'hello');
    await wait(3 * HOUR);
    expect(r.turns).toEqual([]);
    expect(r.stage(t.id)).toBe('working');
    r.box.comeBack();
    await wait(RECONNECT);
    expect(r.turns).toEqual([{ conversation: t.key, agent: 'far', prompt: 'hello' }]);
  });
});

describe('a topic that became an external caller\'s during the wait (security invariant 11)', () => {
  it('gets neither the prompt nor the wake that were meant for it, nor a word about them', async () => {
    const r = await rig();
    const [asked, watched] = [await r.topic('far'), await r.topic('far')];
    const prompt = await r.put({ prompt: 'go on', agent: 'far', session: 'fixed' }, asked.id);
    const command = await r.put({ bash: 'make backup', host: 'box', timeoutMs: 5 * SECOND, wake: true }, watched.id);
    await lose(r.box);
    r.start(command.id);
    await wait(8 * MINUTE);
    r.start(prompt.id);
    await wait(3 * MINUTE);
    expect([r.running(command.id), r.running(prompt.id)]).toEqual([false, true]);
    const before = [r.said(asked.id), r.said(watched.id)];

    (r.schedules as unknown as { coordinationTopic: () => boolean }).coordinationTopic = () => true;
    r.box.comeBack();
    await wait(RECONNECT);
    expect(r.turns).toEqual([]);
    expect([r.said(asked.id), r.said(watched.id)]).toEqual(before);
    expect(r.last(prompt.id)).toMatchObject({ status: 'failed', error: expect.stringContaining('coordination topic') });
  });
});

describe('a host that goes away while a command runs on it', () => {
  const long = { bash: 'make release', host: 'box', timeoutMs: 30 * MINUTE };

  it('gives the result it kept, back within the time limit and ten minutes', async () => {
    const r = await rig();
    const task = await r.put(long);
    r.box.takesMs = 20 * MINUTE;
    r.start(task.id);
    await wait(MINUTE);
    await lose(r.box);
    await wait(37 * MINUTE);
    r.box.comeBack();
    await wait(RECONNECT);
    expect(r.last(task.id)).toMatchObject({ status: 'ok', exitCode: 0 });
    expect(r.opened()[0]!.said[0]).toContain('done');
  });

  it('fails after that, saying the result is unknown, and calls the command off if it is still going', async () => {
    const r = await rig();
    const task = await r.put(long);
    r.box.takesMs = 3 * HOUR;
    r.start(task.id);
    await wait(MINUTE);
    await lose(r.box);
    await wait(39 * MINUTE - 2 * SECOND);
    expect(r.running(task.id)).toBe(true);
    await wait(4 * SECOND);
    expect(r.running(task.id)).toBe(false);
    expect(r.last(task.id)).toMatchObject({ status: 'failed', error: LOST });
    expect(r.stage(r.opened()[0]!.id)).toBe('failed');
    r.box.comeBack();
    r.start(task.id);
    await wait(RECONNECT);
    expect(r.box.cancelled).toEqual(['make release']);
  });

  it('is no concern of a command whose host stays: it has the whole of its time limit', async () => {
    const r = await rig();
    const task = await r.put(long);
    r.box.takesMs = 30 * MINUTE;
    r.start(task.id);
    await wait(30 * MINUTE + SECOND);
    expect(r.last(task.id)).toMatchObject({ status: 'ok', durationMs: expect.closeTo(30 * MINUTE, -3) });
  });

  it('ends a run a restart carried over as well', async () => {
    const r = await rig();
    const t = await r.topic('cc');
    const task = await r.put({ ...long, timeoutMs: MINUTE }, t.id);
    r.box.takesMs = 3 * HOUR;
    r.start(task.id);
    await wait(SECOND);
    const runs = r.schedules.letGoOfRuns();
    r.schedules.scheduler.stop((id) => r.schedules.crossesRestart(id));
    const state = await Promise.all([r.host.handOver({ child: () => false, cli: () => false, run: () => true }, 15 * MINUTE), wait(5 * SECOND)]).then(([s]) => s);
    await lose(r.box);

    const next = new RemoteHost({ id: 'box', ns: 'g', epoch: 'E2', transport: r.box.transport, binary: () => undefined, handover: state! });
    cleanups.push(() => next.close());
    vi.mocked(remoteHosts.get).mockImplementation((id) => (id === 'box' ? next : undefined));
    const { ScheduleService: Service } = await import('./schedule-service.js');
    const inner = r.schedules as unknown as { config: never; platforms: never; registry: never; clock: never };
    const store = new ScheduleStore(path.join(dir, 'schedules.json'));
    const after = new Service(inner.config, inner.platforms, inner.registry, inner.clock, store, path.join(dir, 'runs'));
    after.takeBack(runs);
    after.resumeCarried();
    await wait(30 * MINUTE);
    expect(after.scheduler.isRunning(task.id)).toBe(false);
    expect(store.get(task.id)!.lastRun).toMatchObject({ status: 'failed', error: LOST });
  });
});

describe('everything else that runs a command on a host', () => {
  it('still waits for it, however long it is away', async () => {
    const { box, host } = await hostBox();
    await lose(box);
    const run = runRemoteBashCommand(host, { command: 'true', timeoutMs: SECOND, logDir: path.join(dir, 'x'), stamp: 's', signal: new AbortController().signal });
    await wait(3 * HOUR);
    box.comeBack();
    await wait(RECONNECT);
    expect(await run).toMatchObject({ exitCode: 0 });
    expect(box.ran).toEqual(['true']);
  });
});
