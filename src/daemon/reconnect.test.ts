import { writeFileSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseConfig, type Config } from '../config/schema.js';
import { parseRetryButtonId } from '../core/turn-retry.js';
import type { ButtonSpec, PlatformAdapter } from '../platform/adapter.js';
import { useTempDirs } from '../test-utils/temp-dir.test-helpers.js';
import type { InboundMessage } from '../types.js';
import { createAcpAgentFactory } from './agent-acp.js';
import type { AgentFactory } from './agent.js';
import { ConversationStore } from './conversation-store.js';
import { ConversationRegistry } from './conversation.js';

const makeTempDir = useTempDirs();

/**
 * Reconnecting to the turn an agent still has, by hand (README "An agent that goes away mid-turn"):
 * the real registry, runtime and store, against a service that answers as web-agent-driver does.
 */

interface Heard {
  text: string;
  promptId?: string;
  reconnect?: boolean;
}

/** One conversation of a web agent: the last message it took, and how far its reply got. */
class WebAgent {
  port = 0;
  readonly heard: Heard[] = [];
  /** What it says to `initialize`. */
  caps: Record<string, unknown> = { loadSession: true, _meta: { fleetherd: { reconnectTurn: true, promptId: true } } };
  /** What becomes of the next message it takes. */
  next: 'answers' | 'losesSight' | 'notShown' | 'hangs' | 'fails' = 'answers';
  /** `session/load` fails, so the conversation comes back as a new session. */
  forgets = false;
  taken: { id?: string; reply: string; shown: number; state: 'running' | 'done' } | undefined;
  private sessions = 0;
  private srv: net.Server | undefined;
  private readonly sockets = new Set<net.Socket>();
  private finish: (() => void) | undefined;

  async up(): Promise<void> {
    const srv = net.createServer((s) => this.serve(s));
    await new Promise<void>((r) => srv.listen(this.port, '127.0.0.1', r));
    this.port = (srv.address() as net.AddressInfo).port;
    this.srv = srv;
  }

  async down(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    const srv = this.srv;
    this.srv = undefined;
    if (srv) await new Promise<void>((r) => srv.close(() => r()));
  }

  /** The turn that hangs ends. */
  letGo(): void {
    this.finish?.();
  }

  private serve(s: net.Socket): void {
    this.sockets.add(s);
    s.on('close', () => this.sockets.delete(s));
    s.on('error', () => {});
    const send = (o: object): void => void (s.destroyed || s.write(`${JSON.stringify({ jsonrpc: '2.0', ...o })}\n`));
    let buf = '';
    s.on('data', (d: Buffer) => {
      buf += d.toString();
      for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
        const msg = JSON.parse(buf.slice(0, nl)) as { id?: number; method?: string; params?: Record<string, unknown> };
        buf = buf.slice(nl + 1);
        const answer = (result: object): void => send({ id: msg.id, result });
        const refuse = (message: string, data?: object): void => send({ id: msg.id, error: { code: -32603, message, ...(data ? { data } : {}) } });
        if (msg.method === 'initialize') answer({ protocolVersion: 1, agentCapabilities: this.caps });
        else if (msg.method === 'session/new') answer({ sessionId: `s${++this.sessions}` });
        else if (msg.method === 'session/load') {
          if (this.forgets) refuse('no such session');
          else answer({});
        } else if (msg.method === 'session/prompt') {
          const blocks = (msg.params?.['prompt'] ?? []) as Array<{ text?: string; _meta?: { fleetherd?: Omit<Heard, 'text'> } }>;
          const { promptId, reconnect } = blocks.at(-1)?._meta?.fleetherd ?? {};
          const heard: Heard = { text: blocks.map((b) => b.text ?? '').join(''), ...(promptId ? { promptId } : {}), ...(reconnect ? { reconnect } : {}) };
          this.heard.push(heard);
          const sessionId = msg.params?.['sessionId'];
          const say = (text: string): void =>
            void (text && send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } }));
          this.prompted(heard, say, () => answer({ stopReason: 'end_turn' }), refuse);
        }
      }
    });
  }

  private prompted(p: Heard, say: (t: string) => void, end: () => void, refuse: (m: string, data?: object) => void): void {
    const t = this.taken;
    if (p.reconnect) {
      if (!t || (p.promptId !== undefined && p.promptId !== t.id)) {
        return refuse('This message never reached the page, so there is no turn to pick up; it can be sent again.', { notSent: true });
      }
      if (this.next === 'notShown') {
        this.next = 'answers';
        return refuse('The page did not show this message within 60s, so nothing was taken from it; reconnect again once it has loaded.', {
          mayBeRunning: true,
          kind: 'lostSight',
          promptId: t.id,
        });
      }
      const follow = (): void => {
        // Without an id it is the older gateway's button, which wants a finished reply all over again.
        say(t.state === 'done' && p.promptId === undefined ? t.reply : t.reply.slice(t.shown));
        Object.assign(t, { shown: t.reply.length, state: 'done' });
        end();
      };
      if (this.next !== 'hangs') return follow();
      this.finish = follow;
      return;
    }
    if (t?.state === 'running' && t.id !== p.promptId) {
      return refuse('The task of the message before this one is still running on the page, so this one was not sent.', {
        notSent: true,
        mayBeRunning: true,
        kind: 'previousRunning',
        ...(t.id ? { promptId: t.id } : {}),
      });
    }
    const mine = { ...(p.promptId ? { id: p.promptId } : {}), reply: `reply to ${p.text}`, shown: 0, state: 'running' as const };
    this.taken = mine;
    switch (this.next) {
      case 'losesSight':
      case 'notShown':
        this.next = 'answers';
        return refuse('wad lost sight of the page. The message went out and its task may still be running.', { mayBeRunning: true, kind: 'lostSight', promptId: p.promptId });
      case 'fails':
        this.next = 'answers';
        return refuse('The site refused it.');
      case 'hangs':
        this.finish = () => {
          Object.assign(mine, { shown: mine.reply.length, state: 'done' });
          say(mine.reply);
          end();
        };
        return;
      default:
        say(mine.reply);
        Object.assign(mine, { shown: mine.reply.length, state: 'done' });
        end();
    }
  }
}

const closers: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of closers.splice(0).reverse()) await c();
});

interface Shown {
  text: string;
  buttons: ButtonSpec[];
}

async function rig(opts: { connect?: boolean } = {}) {
  const agent = new WebAgent();
  await agent.up();
  closers.push(() => agent.down());
  const dir = makeTempDir('fh-reconnect-');
  const connect = { connect: { url: `tcp://127.0.0.1:${agent.port}` } };
  // A relay run as the agent's command: a process, standing for the same service.
  const file = join(dir, 'relay.cjs');
  writeFileSync(
    file,
    `const n = require('node:net').connect(${agent.port}, '127.0.0.1');
     process.stdin.pipe(n); n.pipe(process.stdout);
     n.on('close', () => process.exit(0)); n.on('error', () => process.exit(1));`
  );
  const relay = { command: process.execPath, args: [file] };
  const parsed: Config = parseConfig({
    platforms: { discord: { type: 'discord', token: 't' } },
    agents: [
      { id: 'web', harness: 'custom', cwd: dir, ...(opts.connect === false ? relay : connect) },
      { id: 'other', harness: 'custom', cwd: dir, ...relay },
    ],
    routing: { default: 'web', pipeline: [] },
    display: { header: { enabled: false }, footer: { enabled: false } },
  });
  const cfg: Config = { ...parsed, inbound: { ...parsed.inbound, mergeWindowMs: 1, maxMergeWindowMs: 1 } };

  /** A gateway on the same config directory: starting a second one is a restart. */
  const start = () => {
    const said: string[] = [];
    const notices = new Map<string, Shown>();
    let n = 0;
    const platform = {
      capabilities: { thread: false, editMessage: true, buttons: true, editButtons: true, maxMessageLength: 20_000 },
      sendMessage: async (address: object, text: string) => (said.push(text), { address, messageId: `o${++n}` }),
      sendButtons: async (address: object, text: string, buttons: ButtonSpec[]) => {
        said.push(text);
        notices.set(`o${++n}`, { text, buttons });
        return { address, messageId: `o${n}` };
      },
      editButtons: async (ref: { messageId: string }, text: string, buttons: ButtonSpec[]) => void notices.set(ref.messageId, { text, buttons }),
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
    const store = new ConversationStore(join(dir, 'conversations.json'));
    const factory: AgentFactory = createAcpAgentFactory(cfg, join(dir, 'ipc.sock'), store, { redial: { windowMs: 300, delaysMs: [50] }, provisions: [] });
    const reg = new ConversationRegistry(cfg, new Map([['discord', platform]]), factory, clock, undefined, store);
    const conversation = { platform: 'discord', channel: 'c1', kind: 'direct' as const, user: 'u1' };
    const key = (): string => reg.conversationAt('discord', { channel: 'c1' })!.key;
    const stop = (): void => void reg.dispose();
    closers.push(stop);
    let sent = 0;
    const say = (content: string): void => reg.route({ conversation, messageId: `m${++sent}`, content, timestamp: sent } as InboundMessage);
    const idle = (): Promise<void> => vi.waitFor(() => expect(reg.isBusy(key())).toBe(false), { timeout: 5_000 });
    /** Say it, and let the turn it starts end. */
    const turn = async (content: string): Promise<void> => {
      const before = agent.heard.length;
      say(content);
      await vi.waitFor(() => expect(agent.heard.length).toBeGreaterThan(before), { timeout: 5_000 });
      await idle();
    };
    const tap = (shown: Shown, label: string): Promise<{ done: boolean; text: string }> => {
      const click = parseRetryButtonId(shown.buttons.find((b) => b.label === label)!.id)!;
      return reg.retryTurn({ retryId: click.retryId, user: 'u1', ...(click.mode === 'reconnect' ? { reconnect: true, at: key() } : {}) });
    };
    /** The notices still carrying buttons, oldest first. */
    const live = (): Shown[] => [...notices.values()].filter((s) => s.buttons.length > 0);
    const offered = (): boolean => reg.workdirForRef(conversation)?.agent?.reconnect === true;
    return { reg, store, factory, said, live, offered, key, say, turn, idle, tap, stop };
  };
  return { agent, start, dir };
}

const labels = (s: Shown): string[] => s.buttons.map((b) => b.label);
const reconnects = (agent: WebAgent): Heard[] => agent.heard.filter((h) => h.reconnect);

describe('after the agent lost sight of a turn', () => {
  it('the topic list asks after a restart without going through every conversation', async () => {
    const { start } = await rig();
    const before = start();
    await before.turn('build it');
    before.stop();

    const g = start();
    const entries = vi.spyOn(g.store, 'entries');
    expect(g.offered()).toBe(true);
    expect(entries).not.toHaveBeenCalled();
  });

  it('a later message it refuses leaves the way back to the earlier turn, and keeps its own Resend', async () => {
    const { agent, start } = await rig();
    const g = start();
    agent.next = 'losesSight';
    await g.turn('build it');
    const task = agent.heard[0]!.promptId;
    await g.turn('continue');
    // The first notice is live still, and the refused message has one of its own.
    expect(g.live().map(labels)).toEqual([
      ['Reconnect', 'Resend', 'Retry with another agent'],
      ['Reconnect', 'Resend', 'Retry with another agent'],
    ]);
    expect(g.live()[1]!.text).toContain('it will be sent along with the next message');

    // Reconnecting, from the refused message's notice, is to the turn before it.
    expect(await g.tap(g.live()[1]!, 'Reconnect')).toEqual({ done: true, text: '↻ Reconnecting to web…' });
    await g.idle();
    expect(reconnects(agent)).toEqual([{ text: '', promptId: task, reconnect: true }]);
    expect(g.said).toContain('reply to build it');

    // Followed to its end, only the first notice is over: nobody has read "continue" yet.
    await vi.waitFor(() => expect(g.live()).toHaveLength(1));
    await g.tap(g.live()[0]!, 'Resend');
    await vi.waitFor(() => expect(g.said).toContain('reply to continue'));
    expect(agent.heard.filter((h) => h.text === 'continue')).toHaveLength(2);
    await g.idle();
    await g.turn('thanks');
    expect(agent.heard.at(-1)!.text).toBe('thanks');
  });

  it('a Resend of the earlier message picks its turn up, without the refused one in front of it', async () => {
    const { agent, start } = await rig();
    const g = start();
    agent.next = 'losesSight';
    await g.turn('build it');
    await g.turn('continue');
    await g.tap(g.live()[0]!, 'Resend');
    await g.idle();
    expect(agent.heard.at(-1)).toEqual({ text: 'build it', promptId: agent.heard[0]!.promptId });
    await g.turn('go on');
    expect(agent.heard.at(-1)!.text).toBe('continue\ngo on');
  });

  it('a /stop, and a turn that ended, leave /reconnect; a finished reply is not said again', async () => {
    const { agent, start } = await rig();
    const g = start();
    agent.next = 'losesSight';
    await g.turn('build it');
    // Stopped while it reconnects, with nobody confirming that the task stopped.
    agent.next = 'hangs';
    g.say('/reconnect');
    await vi.waitFor(() => expect(reconnects(agent)).toHaveLength(1));
    g.say('/stop');
    agent.next = 'answers';
    agent.letGo();
    await g.idle();
    agent.taken!.shown = 0;
    expect(g.live()).toEqual([]);
    expect(g.offered()).toBe(true);
    await g.turn('/reconnect');
    await vi.waitFor(() => expect(g.said).toContain('reply to build it'));

    const before = g.said.filter((s) => s.startsWith('reply to')).length;
    await g.turn('/reconnect');
    expect(reconnects(agent).at(-1)!.promptId).toBe(agent.heard[0]!.promptId);
    expect(g.said.filter((s) => s.startsWith('reply to'))).toHaveLength(before);
  });

  it('a page that did not load in time still offers Reconnect, by what the error says and not its words', async () => {
    const { agent, start } = await rig();
    const g = start();
    agent.next = 'losesSight';
    await g.turn('build it');
    agent.next = 'notShown';
    await g.tap(g.live()[0]!, 'Reconnect');
    await vi.waitFor(() => expect(g.said.at(-1)).toContain('did not show this message within'));
    await g.idle();
    expect(g.live().map(labels)).toEqual([['Reconnect', 'Resend', 'Retry with another agent']]);
  });

  it('a gateway restart keeps it: the old button, /reconnect and the page, before the agent is up', async () => {
    const { agent, start } = await rig();
    const first = start();
    agent.next = 'losesSight';
    await first.turn('build it');
    const old = first.live()[0]!;
    first.stop();

    const g = start();
    expect(g.factory.peek(g.key())).toBeUndefined();
    expect(g.offered()).toBe(true);
    expect(await g.tap(old, 'Reconnect')).toEqual({ done: true, text: '↻ Reconnecting to web…' });
    await vi.waitFor(() => expect(g.said).toContain('reply to build it'));
    expect(agent.heard).toEqual([
      { text: 'build it', promptId: expect.any(String) },
      { text: '', promptId: agent.heard[0]!.promptId, reconnect: true },
    ]);
  });

  it('also for a relay run as a command, which only said that it can when it last ran', async () => {
    const { agent, start } = await rig({ connect: false });
    const first = start();
    agent.next = 'losesSight';
    await first.turn('build it');
    first.stop();
    const g = start();
    expect(g.offered()).toBe(true);
    await g.turn('/reconnect');
    await vi.waitFor(() => expect(g.said).toContain('reply to build it'));
  });
});

describe('what a reconnect is to', () => {
  it('sends nothing when the agent says it never got that message, and says so', async () => {
    const { agent, start } = await rig();
    const g = start();
    agent.next = 'fails';
    await g.turn('build it');
    agent.taken = undefined;
    await g.turn('/reconnect');
    await vi.waitFor(() => expect(g.said.at(-1)).toContain('nothing was sent to the agent'));
    expect(agent.heard.map((h) => h.text)).toEqual(['build it', '']);
    // The person can still send it again: that is theirs to do.
    expect(g.live().map(labels)).toEqual([['Retry', 'Retry with another agent']]);
  });

  it('follows a message sent without an id, by an older gateway, without one', async () => {
    const { agent, start } = await rig();
    const g = start();
    await g.turn('hello');
    agent.taken = { reply: 'reply to an older one', shown: 0, state: 'running' };
    await g.turn('continue');
    await g.turn('/reconnect');
    expect(agent.heard.at(-1)).toEqual({ text: '', reconnect: true });
    await vi.waitFor(() => expect(g.said).toContain('reply to an older one'));
  });

  it('is refused while a turn runs, also one that was just asked for', async () => {
    const { agent, start } = await rig();
    const g = start();
    agent.next = 'hangs';
    g.say('build it');
    await vi.waitFor(() => expect(agent.heard).toHaveLength(1));
    g.say('/reconnect');
    await vi.waitFor(() => expect(g.said).toContain('A turn is running here — reconnect once it has ended.'));
    agent.letGo();
    await g.idle();

    agent.next = 'hangs';
    expect(g.reg.reconnect(g.key()).done).toBe(true);
    expect(g.reg.reconnect(g.key())).toEqual({ done: false, text: 'A turn is running here — reconnect once it has ended.' });
    // A message that comes meanwhile is its own turn, after it.
    g.say('and the docs');
    await vi.waitFor(() => expect(reconnects(agent)).toHaveLength(1));
    agent.next = 'answers';
    agent.letGo();
    await vi.waitFor(() => expect(g.said).toContain('reply to and the docs'));
    expect(agent.heard.map((h) => h.text)).toEqual(['build it', '', 'and the docs']);
  });

  it('is nothing before the first message, after /new, and with another agent', async () => {
    const { agent, start } = await rig();
    const g = start();
    const NOTHING = 'Nothing to reconnect to: the agent has been sent nothing in this session.';
    g.say('/reconnect');
    await vi.waitFor(() => expect(g.said.at(-1)).toBe(NOTHING));
    expect(g.offered()).toBe(false);

    agent.next = 'losesSight';
    await g.turn('build it');
    expect(g.offered()).toBe(true);
    const old = g.live()[0]!;
    g.say('/new');
    await vi.waitFor(() => expect(g.offered()).toBe(false));
    expect(await g.tap(old, 'Reconnect')).toEqual({ done: false, text: NOTHING });

    g.say('/agent other');
    await vi.waitFor(() => expect(g.reg.boundAgentOf(g.key())).toBe('other'));
    expect((await g.tap(old, 'Reconnect')).done).toBe(false);
    expect(agent.heard).toHaveLength(1);
  });

  it('is never another session: one that came back new is not asked', async () => {
    const { agent, start } = await rig();
    const first = start();
    agent.next = 'losesSight';
    await first.turn('build it');
    first.stop();
    agent.forgets = true;
    const g = start();
    expect(g.reg.reconnect(g.key()).done).toBe(true);
    await vi.waitFor(() => expect(g.said.at(-1)).toContain("came back without this conversation's session"));
    expect(agent.heard).toHaveLength(1);
  });

  it('is not offered by an agent that cannot pick a turn up', async () => {
    const { agent, start } = await rig({ connect: false });
    agent.caps = { loadSession: true };
    const g = start();
    await g.turn('build it');
    expect(g.offered()).toBe(false);
    expect(g.store.pickUp(g.key(), 'web')).toBeUndefined();
    expect(g.reg.reconnect(g.key())).toEqual({
      done: false,
      text: 'web cannot pick a turn up, so there is nothing to reconnect to. Send a message to carry on.',
    });
    expect(agent.heard).toHaveLength(1);
  });
});
