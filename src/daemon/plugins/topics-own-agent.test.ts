import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseConfig, type Config } from '../../config/schema.js';
import type { ConversationAddress } from '../../core/conversation.js';
import type { PlatformAdapter } from '../../platform/adapter.js';
import type { ConversationId, InboundMessage, MessageRef } from '../../types.js';
import type { AgentFactory, AgentSession, RunTurnInput } from '../agent.js';
import { ConversationRegistry } from '../conversation.js';
import { ConversationStore, type ConversationRecord } from '../conversation-store.js';
import { SCHEDULED_SENDER } from '../turn-senders.js';
import { PluginEventBus } from './events.js';
import { PluginRpcError } from './rpc.js';
import { PluginTopicManager, TOPIC_EVENT_TYPES, TOPICS_EVENT_SOURCE } from './topics.js';

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const MODELS = [{ value: 'model-a', name: 'A' }, { value: 'model-b', name: 'B' }];

interface Ran {
  agent: string;
  text: string;
  cwd: string | undefined;
}

/** A real registry and manager over an agent that records what it is given. `bystander` is the gateway's default. */
function rig(dir: string, opts: { mergeWindowMs?: number; startMs?: number; turnMs?: number; steer?: AgentSession['steer'] } = {}) {
  const work = path.join(dir, 'work');
  const tree = path.join(work, 'tree');
  fs.mkdirSync(tree, { recursive: true });
  const parsed = parseConfig({
    platforms: { web: { type: 'webui', token: 'test-token' } },
    agents: ['bystander', 'worker', 'other'].map((id) => ({ id, harness: 'opencode', cwd: work, model: 'model-a' })),
    routing: { default: 'bystander', pipeline: [] },
  });
  const window = opts.mergeWindowMs ?? 1;
  const cfg: Config = { ...parsed, inbound: { ...parsed.inbound, mergeWindowMs: window, maxMergeWindowMs: window } };
  const clock = {
    now: () => Date.now(),
    schedule: (fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms);
      return () => clearTimeout(t);
    },
  };
  let n = 0;
  /** Awaited by every message put into a topic. */
  const said: string[] = [];
  const posting: { until: Promise<void> | undefined; ms: () => number } = { until: undefined, ms: () => 0 };
  const platform = {
    platform: 'web',
    capabilities: { thread: true, editMessage: true, buttons: true, editButtons: true },
    createThread: async () => ({ address: { channel: 'main', thread: `t-${++n}` }, messageId: '' }),
    sendMessage: async (address: ConversationAddress, text: string): Promise<MessageRef> => {
      said.push(text);
      await posting.until;
      const ms = posting.ms();
      if (ms > 0) await wait(ms);
      return { address, messageId: `m-${++n}` };
    },
    editMessage: async () => {},
    addReaction: async () => {},
    startTyping: async () => {},
    stopTyping: async () => {},
    measureRendered: (t: string) => t.length,
  } as unknown as PlatformAdapter;

  const store = new ConversationStore(path.join(dir, 'conversations.json'));
  /** The file as it was after each write: any of these is what a gateway killed at that moment comes back to. */
  const versions: Array<Record<string, ConversationRecord>> = [];
  const disk = (store as unknown as { disk: { write(text: string): void } }).disk;
  const write = disk.write.bind(disk);
  disk.write = (text) => {
    versions.push(JSON.parse(text) as Record<string, ConversationRecord>);
    write(text);
  };

  const ran: Ran[] = [];
  const asked = new Set<string>();
  const sessions = new Map<string, AgentSession>();
  const agents: AgentFactory = {
    getOrCreate(conversationId, agentId) {
      asked.add(agentId);
      let s = sessions.get(conversationId);
      if (s) return s;
      let end: (() => void) | undefined;
      let starting = false;
      let model = 'model-a';
      s = {
        conversationId,
        turnNotStarted: () => starting,
        runTurn: async (input: RunTurnInput) => {
          let over = false;
          if (opts.startMs) {
            starting = true;
            await Promise.race([wait(opts.startMs), new Promise<void>((r) => {
              end = () => {
                over = true;
                r();
              };
            })]);
            starting = false;
          }
          if (over) return;
          ran.push({ agent: agentId, text: input.prompt, cwd: store.conversationCwd(conversationId) });
          await Promise.race([wait(opts.turnMs ?? 1), new Promise<void>((r) => (end = r))]);
        },
        ...(opts.steer ? { steer: opts.steer } : {}),
        abort: () => end?.(),
        dispose: () => end?.(),
        ensureSession: async () => {},
        modelSelector: () => ({ current: model, options: MODELS }),
        setModel: async (v: string) => (model = v),
      } as unknown as AgentSession;
      sessions.set(conversationId, s);
      return s;
    },
    peek: (id) => sessions.get(id),
    dispose: (id) => {
      sessions.get(id)?.dispose();
      sessions.delete(id);
    },
  };

  const eventBus = new PluginEventBus();
  const held: { manager?: PluginTopicManager } = {};
  let takenBack: (grantId: string) => void = () => {};
  const platforms = new Map([['web', platform]]);
  const registry = new ConversationRegistry(cfg, platforms, agents, clock, {
    onTurnStarted: (id) => held.manager?.onTurnStarted(id),
    onTurnEnded: (id, end) => held.manager?.onTurnEnded(id, end),
    overIn: (id) => held.manager?.overIn(id),
    onAnsweredApart: (id, messageIds) => held.manager?.onAnsweredApart(id, messageIds),
    refusesAutomatedTurn: (id) => held.manager?.refusesAutomatedTurn(id),
  }, store);
  const manager = new PluginTopicManager({
    store,
    eventBus,
    isPluginReady: () => true,
    platforms,
    clock,
    defaultPlatform: () => ({ platform: 'web', channel: 'main' }),
    conversationKeyForMessage: (msg) => registry.conversationKeyForMessage(msg),
    openManagedTopic: (o) => registry.openManagedTopic(o),
    sendManagedMessage: (o) => registry.sendManagedMessage(o),
    closeManagedSession: (key) => registry.closeManagedSession(key),
    awaitingMessages: (key) => registry.awaitingMessages(key),
    isPrompted: (key) => registry.isPrompted(key),
    onGrantRevoked: (listener) => {
      takenBack = listener;
      return () => {};
    },
    defectOf: (key) => registry.managedDefect(key),
    mendManagedTopic: (o) => registry.mendManagedTopic(o),
    stopManagedTopic: (key, o) => registry.stopManagedTopic(key, o),
    replaceManagedSession: (o) => registry.replaceManagedSession(o),
    isBusy: (key) => registry.isBusy(key),
    authorizer: () => ({ decision: 'allow' }),
  });
  held.manager = manager;

  const ended: Array<{ turnId: string; status: string; error?: string }> = [];
  const publish = eventBus.publish.bind(eventBus);
  eventBus.publish = (event) => {
    if (event.source === TOPICS_EVENT_SOURCE && event.type === TOPIC_EVENT_TYPES.turnEnded) ended.push(event.data as (typeof ended)[number]);
    return publish(event);
  };
  const open = async (key: string, extra: Record<string, unknown> = {}): Promise<ConversationId> => {
    const r = await manager.openWorkSession('p', { key, agentId: 'worker', cwd: tree, ...extra } as Parameters<typeof manager.openWorkSession>[1]);
    return (r.topic as { topicId: ConversationId }).topicId;
  };
  const send = (topicId: ConversationId, text: string) => manager.dispatchMessage('p', topicId, { topicId, text });
  const statusOf = (topicId: ConversationId, turnId: string): string =>
    (manager.getTurn('p', { topicId, turnId }).turn as { status: string }).status;
  return {
    statusOf, cfg, said, registry, manager, store, sessions, versions, ran, asked, ended, posting, tree, work, open, send,
    close: (topicId: ConversationId) => manager.closeTopic('p', topicId),
    takeBack: (grantId: string) => takenBack(grantId),
    end: () => {
      manager.dispose();
      registry.dispose();
    },
  };
}

describe("a plugin's topic is worked in by its own agent, in its own directory", () => {
  const dirs: string[] = [];
  const ends: Array<() => void> = [];
  afterEach(() => {
    for (const end of ends.splice(0)) end();
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });
  const start = (opts?: Parameters<typeof rig>[1]): ReturnType<typeof rig> => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-own-'));
    dirs.push(dir);
    const r = rig(dir, opts);
    ends.push(r.end);
    return r;
  };
  const closedWhile = { kind: 'failed', error: 'the topic was closed before this message was answered' };

  it('a message still being put into the topic when it is closed is refused, and runs nowhere', async () => {
    const r = start();
    const id = await r.open('k');
    let posted = (): void => {};
    r.posting.until = new Promise((done) => (posted = done));
    const sent = r.send(id, 'late');
    await wait(5);
    r.close(id);
    posted();
    r.posting.until = undefined;
    await expect(sent).rejects.toSatisfy((e) => e instanceof PluginRpcError && (e.data as { reason?: string }).reason === 'topic_closed');
    await wait(30);
    expect(r.ran).toEqual([]);
    expect([...r.asked]).not.toContain('bystander');
  });

  it('one that waits for its turn when the topic is closed gets none, and its sender is told', async () => {
    const r = start({ mergeWindowMs: 30 });
    const id = await r.open('k');
    const sent = (await r.send(id, 'waiting')) as { turnId: string };
    r.close(id);
    await wait(60);
    expect(r.ran).toEqual([]);
    expect(r.ended).toMatchObject([{ turnId: sent.turnId, status: closedWhile.kind, error: closedWhile.error }]);
  });

  it('a turn that is going ends with the close, once, and what waits behind it never runs', async () => {
    const r = start({ turnMs: 200 });
    const id = await r.open('k');
    const first = (await r.send(id, 'going')) as { turnId: string };
    await wait(20);
    r.close(id);
    expect(r.ended).toMatchObject([{ turnId: first.turnId, status: 'failed', error: closedWhile.error }]);
    const second = (await r.send(id, 'after')) as { turnId: string };
    await wait(260);
    expect(r.ran.map((x) => x.text)).toEqual(['going', 'after']);
    expect(r.ended.map((e) => [e.turnId, e.status])).toEqual([[first.turnId, 'failed'], [second.turnId, 'done']]);
  });

  it('work given under a permission that is taken back before the agent has started goes nowhere, and its sender is told', async () => {
    for (const opts of [{ mergeWindowMs: 30 }, { startMs: 60 }]) {
      const r = start(opts);
      const under = (id: ConversationId, text: string, grantId: string) => r.manager.dispatchMessage('p', id, { topicId: id, text, grantId });
      const [gone, kept] = [await r.open('gone', { grantId: 'g1' }), await r.open('kept', { grantId: 'g2' })];
      const sent = (await under(gone, 'gone', 'g1')) as { turnId: string };
      await under(kept, 'kept', 'g2');
      await wait(15);
      r.takeBack('g1');
      expect(r.ended).toMatchObject([{ turnId: sent.turnId, status: 'failed', error: closedWhile.error }]);
      await wait(120);
      expect(r.ran.map((x) => x.text)).toEqual(['kept']);
      expect(r.ended).toHaveLength(2);
      await under(gone, 'again', 'g3'); // allowed anew
      await wait(120);
      expect(r.ran.map((x) => x.text)).toEqual(['kept', 'again']);
    }
  });

  it('an agent that has its work when the permission is taken back finishes it', async () => {
    const r = start({ startMs: 5, turnMs: 60 });
    const id = await r.open('k', { grantId: 'g1' });
    await r.manager.dispatchMessage('p', id, { topicId: id, text: 'going', grantId: 'g1' });
    await wait(35);
    r.takeBack('g1');
    await wait(80);
    expect(r.ran.map((x) => x.text)).toEqual(['going']);
    expect(r.ended.map((e) => e.status)).toEqual(['done']);
  });

  it('out of memory it is still its own agent\'s, while a conversation of nobody\'s is the default one\'s', async () => {
    const r = start();
    const id = await r.open('k');
    r.close(id);
    const agentIdOf = (key: string): string => (r.registry as unknown as { agentIdOf(k: string): string }).agentIdOf(key);
    expect(agentIdOf(id)).toBe('worker');
    r.store.bind('web#main#ordinary', 'worker');
    expect(agentIdOf('web#main#ordinary')).toBe('bystander');
  });

  it('a message the agent was just being offered goes nowhere either', async () => {
    let answer = (_: 'refused'): void => {};
    const r = start({ turnMs: 200, steer: () => new Promise((done) => (answer = done)) });
    const id = await r.open('k');
    await r.send(id, 'going');
    await wait(20);
    await r.send(id, 'offered');
    await wait(20);
    r.close(id);
    answer('refused');
    await wait(60);
    expect(r.ran.map((x) => x.text)).toEqual(['going']);
    expect(r.sessions.has(id)).toBe(false);
  });

  it('a turn that has begun but not reached its agent does not start one that is gone', async () => {
    const r = start();
    let go = (): void => {};
    (r.registry as unknown as { turnChanges: { start(): Promise<undefined> } }).turnChanges.start = () =>
      new Promise((done) => (go = () => done(undefined)));
    const id = await r.open('k');
    const sent = (await r.send(id, 'begun')) as { turnId: string };
    await wait(20);
    r.close(id);
    go();
    await wait(20);
    expect(r.ran).toEqual([]);
    expect(r.ended).toMatchObject([{ turnId: sent.turnId, status: 'failed' }]);
  });

  it('sends and closes at any moment: each message is run by the topic\'s agent, refused, or told of as ended', async () => {
    const r = start({ mergeWindowMs: 2, turnMs: 4 });
    const ids = await Promise.all(Array.from({ length: 6 }, (_, i) => r.open(`k${i}`)));
    let seed = 11;
    const roll = (below: number): number => ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) >> 12) % below;
    r.posting.ms = () => (roll(2) ? 2 + roll(6) : 0);
    const sent: Array<{ text: string; turnId?: string }> = [];
    for (let round = 0; round < 25; round += 1) {
      await Promise.all(
        ids.map(async (id, i) => {
          const text = `<${round}.${i}>`;
          const [before, after] = [roll(3), roll(8)];
          await wait(before);
          const got = r.send(id, text).then((x) => (x as { turnId: string }).turnId, () => undefined);
          await wait(after);
          r.close(id);
          sent.push({ text, turnId: await got });
        })
      );
      await wait(15);
    }
    expect([...r.asked]).toEqual(['worker']);
    for (const { text, turnId } of sent) {
      const times = r.ran.filter((x) => x.text.includes(text)).length;
      if (turnId === undefined) expect(times, `${text} was refused`).toBe(0);
      else expect(r.ended.some((e) => e.turnId === turnId && (e.status === 'failed' || times === 1)), `${text} ended`).toBe(true);
      expect(times).toBeLessThanOrEqual(1);
    }
    await wait(30);
    for (const id of ids) {
      const turns = (r.manager as unknown as { turnsByTopic: Map<string, Array<{ turnId: string; status: string }>> }).turnsByTopic.get(id)!;
      expect(turns.filter((t) => t.status === 'running')).toEqual([]);
    }
    expect(r.ran.length).toBeGreaterThan(20);
    expect(sent.filter((s) => s.turnId === undefined).length).toBeGreaterThan(5);
  });

  it('every message has the end of the turn it was in: its own, or the one it went into with others', async () => {
    const r = start({ turnMs: 50 });
    const id = await r.open('k');
    const send = async (text: string): Promise<string> => ((await r.send(id, text)) as { turnId: string }).turnId;
    const first = await send('first');
    await wait(15);
    const [second, third] = [await send('second'), await send('third')];
    await wait(45);
    expect(r.ended.map((e) => e.turnId)).toEqual([first]);
    expect([first, second, third].map((t) => r.statusOf(id, t))).toEqual(['done', 'running', 'running']);
    await wait(80);
    expect(r.ran).toHaveLength(2);
    expect(r.ended.map((e) => e.turnId)).toEqual([first, third]);
    expect(r.statusOf(id, second)).toBe('done');
  });

  it('a message that joins the running turn ends with it', async () => {
    const r = start({ turnMs: 60, steer: async () => 'joined' });
    const id = await r.open('k');
    const [a] = [(await r.send(id, 'going')) as { turnId: string }];
    await wait(20);
    const b = (await r.send(id, 'joins')) as { turnId: string; status: string };
    expect(b.status).toBe('joined');
    await wait(80);
    expect(r.ran).toHaveLength(1);
    expect([a.turnId, b.turnId].map((t) => r.statusOf(id, t))).toEqual(['done', 'done']);
    expect(r.ended).toMatchObject([{ turnId: b.turnId, status: 'done' }]);
  });

  it('one the agent takes into a turn of its own making is not waited for', async () => {
    const r = start({ turnMs: 60, steer: async () => 'detached' });
    const id = await r.open('k');
    const a = (await r.send(id, 'going')) as { turnId: string };
    await wait(20);
    const b = (await r.send(id, 'apart')) as { turnId: string };
    await wait(10);
    expect([a.turnId, b.turnId].map((t) => r.statusOf(id, t))).toEqual(['running', 'done']);
    await wait(80);
    expect(r.ended.map((e) => e.turnId)).toEqual([b.turnId, a.turnId]);
  });

  it('one still on its way when the turn before it ends keeps an end of its own', async () => {
    const r = start({ turnMs: 30 });
    const id = await r.open('k');
    const a = (await r.send(id, 'going')) as { turnId: string };
    await wait(10);
    r.posting.until = wait(50);
    const sent = r.send(id, 'slow');
    await wait(40);
    expect(r.ended.map((e) => e.turnId)).toEqual([a.turnId]);
    const b = (await sent) as { turnId: string };
    await wait(60);
    expect(r.ended.map((e) => e.turnId)).toEqual([a.turnId, b.turnId]);
  });

  it('what a pause drops before a turn began for it is told of as stopped, and a topic that is over has nothing running', async () => {
    const r = start({ mergeWindowMs: 40, turnMs: 40 });
    const id = await r.open('k');
    const a = (await r.send(id, 'waiting')) as { turnId: string };
    r.manager.controlTopic('p', { topicId: id, action: 'pause' } as Parameters<typeof r.manager.controlTopic>[1]);
    expect(r.ended).toMatchObject([{ turnId: a.turnId, status: 'stopped' }]);
    r.manager.controlTopic('p', { topicId: id, action: 'resume' } as Parameters<typeof r.manager.controlTopic>[1]);
    const b = (await r.send(id, 'again')) as { turnId: string };
    r.manager.pauseAll('p', {} as Parameters<typeof r.manager.pauseAll>[1]);
    expect(r.ended).toMatchObject([{ turnId: a.turnId }, { turnId: b.turnId, status: 'stopped' }]);
    r.manager.resumeAll('p', {} as Parameters<typeof r.manager.resumeAll>[1]);
    const c = (await r.send(id, 'last')) as { turnId: string };
    r.manager.controlTopic('p', { topicId: id, action: 'terminate' } as Parameters<typeof r.manager.controlTopic>[1]);
    expect(r.statusOf(id, c.turnId)).toBe('stopped');
    await wait(60);
    expect(r.ran).toEqual([]);
  });

  it('a topic the plugin gave another agent goes to that one, also for what a person writes there', async () => {
    const r = start();
    const params = { key: 'main', agentId: 'worker' } as Parameters<typeof r.manager.ensureTopic>[1];
    const id = ((await r.manager.ensureTopic('p', params)).topic as { topicId: ConversationId; thread?: string }).topicId;
    r.store.setConversationChoice(id, 'worker', 'model', 'model-b');
    await r.manager.ensureTopic('p', { ...params, agentId: 'other', pinned: true });
    expect(r.store.recordOf(id)).toMatchObject({ agent: 'other' });
    expect(r.store.recordOf(id)?.model).toBeUndefined();
    r.manager.humanControlTopic(id, 'takeover');
    const lane = r.store.recordOf(id)!.lane!;
    const msg: InboundMessage = {
      conversation: { platform: 'web', channel: lane.channel, thread: lane.thread, kind: 'direct', user: 'me' },
      messageId: 'x', content: 'hello', timestamp: Date.now(),
    };
    r.registry.route(msg);
    await wait(40);
    expect(r.ran).toMatchObject([{ agent: 'other', text: 'hello' }]);
  });

  it('one whose agent is no longer configured is not handed to the default agent', async () => {
    const r = start();
    const id = await r.open('k');
    const lane = r.store.recordOf(id)!.lane!;
    r.cfg.agents.splice(r.cfg.agents.findIndex((a) => a.id === 'worker'), 1);
    const write = (content: string): void => r.registry.route({
      conversation: { platform: 'web', channel: lane.channel, thread: lane.thread, kind: 'direct', user: 'me' },
      messageId: 'x', content, timestamp: Date.now(),
    });
    write('hello');
    r.close(id);
    write('and out of memory');
    await wait(40);
    expect(r.ran).toEqual([]);
    expect([...r.asked]).toEqual([]);
    expect(r.said.filter((t) => t.includes('no longer configured'))).toHaveLength(2);
    expect(r.store.boundAgent(id)).toBe('worker');
  });

  it('one without a directory on record, as an older gateway killed at the wrong moment left it, is broken until it is opened again', async () => {
    const r = start();
    const id = await r.open('k', { title: 'Job' });
    await r.send(id, 'under a wrong roof');
    await wait(20);
    r.ran.length = 0;
    r.store.setConversationCwd(id, 'worker', undefined);
    const lane = r.store.recordOf(id)!.lane!;
    const from = (user: string, content: string): InboundMessage => ({
      conversation: { platform: 'web', channel: lane.channel, thread: lane.thread, kind: 'direct', user },
      messageId: 'x', content, timestamp: Date.now(),
    });

    expect(r.manager.getTopic('p', { key: 'k' }).topic).toMatchObject({ topicId: id, broken: 'no_directory' });
    expect(r.manager.listTopics('p', {})).toMatchObject([{ broken: 'no_directory' }]);
    await expect(r.send(id, 'go on')).rejects.toSatisfy((e) => (e as PluginRpcError).data?.['reason' as never] === 'topic_broken');
    r.registry.route(from('me', 'hello'));
    r.close(id);
    r.registry.restoreInbox([{ conversationId: id, agentId: 'worker', input: { held: [], queued: [from('delegated', 'carried over')], solo: [[from(SCHEDULED_SENDER, 'too')]] } }]);
    await wait(40);
    expect(r.ran).toEqual([]);
    expect(r.said.filter((t) => t.startsWith('Not sent'))).toHaveLength(1);

    const again = await r.manager.openWorkSession('p', { key: 'k', agentId: 'worker', cwd: r.tree, prompt: 'the brief' } as Parameters<typeof r.manager.openWorkSession>[1]);
    expect(again).toMatchObject({ created: true, topic: { topicId: id, cwd: r.tree } });
    expect(again.topic).not.toHaveProperty('broken');
    await wait(40);
    expect(r.ran).toMatchObject([{ agent: 'worker', text: 'the brief', cwd: r.tree }]);
    expect(r.store.recordOf(id)?.title).toContain('Job');
  });

  it('a broken one that cannot be made whole stays broken, and a main topic is made whole by ensuring it', async () => {
    const r = start();
    const params = { key: 'main', agentId: 'worker', cwd: r.tree } as Parameters<typeof r.manager.ensureTopic>[1];
    const id = ((await r.manager.ensureTopic('p', params)).topic as { topicId: ConversationId }).topicId;
    r.store.setConversationCwd(id, 'worker', undefined);
    await expect(r.manager.ensureTopic('p', { ...params, cwd: path.join(r.work, 'missing') })).rejects.toThrow(/no directory/);
    expect(r.registry.managedDefect(id)).toBe('no_directory');
    expect((await r.manager.ensureTopic('p', params)).topic).toMatchObject({ topicId: id, cwd: r.tree });
    expect(r.registry.managedDefect(id)).toBeUndefined();
    r.cfg.agents.splice(r.cfg.agents.findIndex((a) => a.id === 'worker'), 1);
    expect(r.registry.managedDefect(id)).toBe('no_agent');
    expect((await r.manager.ensureTopic('p', { ...params, agentId: 'other' })).topic).toMatchObject({ topicId: id, agentId: 'other' });
  });

  it('its agent, directory, model and name reach the disk together', async () => {
    const r = start();
    const id = await r.open('k', { model: 'model-b', title: 'Job' });
    const seen = r.versions.map((v) => v[id]).filter((x) => x !== undefined);
    expect(seen.length).toBeGreaterThan(0);
    for (const rec of seen) expect(rec).toMatchObject({ agent: 'worker', cwd: r.tree, model: 'model-b', managed: { key: 'k' }, title: expect.stringContaining('Job') });
  });

  it('a directory that is the agent\'s own is on record too, and one that cannot be had leaves no topic', async () => {
    const r = start();
    expect(r.store.conversationCwd(await r.open('own', { cwd: r.work }))).toBe(r.work);
    await expect(r.open('none', { cwd: path.join(r.work, 'missing') })).rejects.toThrow(/no directory/);
    expect(r.store.findManaged('p', 'none')).toBeUndefined();
    expect(r.versions.some((v) => Object.values(v).some((rec) => rec.managed?.key === 'none'))).toBe(false);
  });

  it('a reset, and a new session under another agent, never pass through a half', async () => {
    const r = start();
    const id = await r.open('k');
    const next = path.join(r.work, 'next');
    fs.mkdirSync(next);
    r.versions.length = 0;
    await r.manager.resetTopic('p', { topicId: id, agentId: 'other', cwd: next, model: 'model-b' } as Parameters<typeof r.manager.resetTopic>[1]);
    for (const v of r.versions) expect([v[id]?.agent, v[id]?.cwd]).toEqual(['other', next]);
    r.versions.length = 0;
    r.registry.resetConversation(id);
    expect(r.versions.length).toBeGreaterThan(0);
    for (const v of r.versions) expect(v[id]).toMatchObject({ agent: 'other', cwd: next, model: 'model-b', managed: { key: 'k' } });
  });

  it('a reset keeps the name its plugin gave it, and an ordinary topic is named afresh', async () => {
    const r = start();
    const id = await r.open('k', { title: 'Job' });
    const name = r.store.conversationTitle(id);
    expect(name).toContain('Job');
    r.versions.length = 0;
    r.registry.resetConversation(id);
    for (const v of r.versions) expect(v[id]).toMatchObject({ title: name, titlePinned: true });
    expect([r.store.conversationTitle(id), r.store.titlePinned(id)]).toEqual([name, true]);
    await r.manager.resetTopic('p', { topicId: id });
    expect(r.store.conversationTitle(id)).toBe(name);

    r.store.bind('web#main#plain', 'worker');
    r.store.setConversationTitle('web#main#plain', 'worker', 'What was asked first');
    r.registry.resetConversation('web#main#plain');
    expect(r.store.conversationTitle('web#main#plain')).toBeUndefined();
  });
});
