import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseConfig } from '../config/schema.js';
import { callDaemon } from '../ipc/client.js';
import type { IpcAction, IpcResponse } from '../ipc/protocol.js';
import type { ButtonSpec, PlatformAdapter, SendOptions } from '../platform/adapter.js';
import type { RemoteHost } from '../remote/host.js';
import { useTempDirs } from '../test-utils/temp-dir.test-helpers.js';
import type { AskCard, InboundMessage, PermissionAnswer } from '../types.js';
import type { AgentFactory, AgentSession, AgentStreamHandlers } from './agent.js';
import { Daemon } from './daemon.js';
import { remoteHosts } from './remote-hosts.js';

/**
 * The gateway stopping while a command waits for the person over the real socket: `fleetherd ask`, `sessions send` and its
 * card. The IPC server waits for every connection, so the question has to end first, and to end as no answer.
 */

const makeTempDir = useTempDirs();
const parsed = parseConfig({
  platforms: { tg: { type: 'telegram', token: 't' } },
  agents: [{ id: 'cc', harness: 'claude' }],
  routing: { default: 'cc' },
});
const cfg = { ...parsed, inbound: { ...parsed.inbound, mergeWindowMs: 1, maxMergeWindowMs: 1 } };
const ASK: IpcAction = { kind: 'ask', prompt: 'Go on?', options: ['Yes', 'No'] };
const STOPPING = { ok: false, error: expect.stringMatching(/the gateway is stopping.*not a yes/) as string };

type Inner = {
  ipc: { start(): Promise<void> };
  menus: { clearAsks(): void };
  handOverOnStop: boolean;
  onInbound(m: InboundMessage): void;
};
const worlds: Array<{ daemon: Daemon; release(): void }> = [];
afterEach(async () => {
  for (const { daemon, release } of worlds.splice(0)) {
    release();
    (daemon as unknown as Inner).menus.clearAsks();
    await daemon.stop();
  }
});

const until = async (what: string, check: () => boolean): Promise<void> => {
  for (let i = 0; !check(); i++) {
    if (i > 500) throw new Error(`never happened: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
};
const within = <T>(ms: number, what: string, p: Promise<T>): Promise<T> =>
  Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${what}: still not after ${ms} ms`)), ms))]);

interface Post {
  text: string;
  buttons: ButtonSpec[];
  ask?: AskCard;
}

/** A gateway with a turn running in chats `a` and `b`, whose agents run commands with those turns' tokens. */
async function world(turn: (h: AgentStreamHandlers) => Promise<void> = async () => {}) {
  const socket = path.join(makeTempDir('aa-ask-stop-'), 'd.sock');
  const tokens = new Map<string, string>();
  const [cards, edits, sent, prompts, handedOver]: [Post[], Post[], string[], string[], string[]] = [[], [], [], [], []];
  const gates: Array<() => void> = [];
  let hold: 'card' | 'message' | undefined;
  const pass = async (what: 'card' | 'message'): Promise<void> => (hold === what ? new Promise<void>((r) => gates.push(r)) : undefined);
  const platform = {
    platform: 'tg',
    platformType: 'telegram',
    capabilities: { thread: true, editMessage: true, editButtons: true, buttons: true, reaction: false, reply: false, typing: false, maxMessageLength: 4096 },
    sendMessage: async (address: unknown, text: string) => {
      await pass('message');
      return { address, messageId: `m${sent.push(text)}` };
    },
    sendButtons: async (address: unknown, text: string, buttons: ButtonSpec[], _s: unknown, opts?: SendOptions) => {
      cards.push({ text, buttons, ask: opts?.ask });
      await pass('card');
      return { address, messageId: `card${cards.length}` };
    },
    editButtons: async (_ref: unknown, text: string, buttons: ButtonSpec[], _s: unknown, opts?: SendOptions) => void edits.push({ text, buttons, ask: opts?.ask }),
    editMessage: async () => {},
    startTyping: async () => {},
    stopTyping: async () => {},
    stop: async () => {},
    measureRendered: (t: string) => t.length,
  } as unknown as PlatformAdapter;
  const sessions = new Map<string, AgentSession>();
  const agents: AgentFactory = {
    getOrCreate: (id) => {
      const s =
        sessions.get(id) ??
        ({
          conversationId: id,
          runTurn: async (input: { prompt: string; sessionToken: string }, handlers: AgentStreamHandlers) => {
            prompts.push(input.prompt);
            tokens.set(id.split('#')[1]!, input.sessionToken);
            await turn(handlers);
          },
          turnSurvivesRestart: () => true,
          abort: () => {},
          dispose: () => {},
        } as unknown as AgentSession);
      sessions.set(id, s);
      return s;
    },
    peek: (id) => sessions.get(id),
    dispose: () => {},
    handOver: (id) => (handedOver.push(id), undefined),
  };
  const daemon = new Daemon(cfg, new Map([['tg', platform]]), agents, socket);
  const inner = daemon as unknown as Inner;
  const release = (): void => {
    hold = undefined;
    for (const open of gates.splice(0)) open();
  };
  worlds.push({ daemon, release });
  await inner.ipc.start();
  for (const channel of ['a', 'b']) {
    inner.onInbound({ conversation: { platform: 'tg', channel, kind: 'direct', user: 'u1' }, messageId: `in-${channel}`, content: `hello ${channel}`, timestamp: 0, mentionedSelf: true });
  }
  await until('both turns', () => tokens.size === 2);
  return {
    daemon, inner, socket, cards, edits, sent, prompts, handedOver, release,
    token: tokens.get('a')!,
    call: (action: IpcAction) => callDaemon(socket, action, tokens.get('a')!, 60_000),
    holding: (what: 'card' | 'message') => void (hold = what),
    stop: () => within(5_000, 'stop()', daemon.stop()),
  };
}

describe('the gateway stopping while a command waits for the person', () => {
  it.each<[string, IpcAction]>([
    ['ask', ASK],
    ['sessions send', { kind: 'sessions-send', session: 'tg:b', text: 'over to you' }],
  ])('ends `%s` as no answer, closes its card and leaves no socket behind', async (_name, action) => {
    const w = await world();
    const answer = w.call(action);
    await until('the card', () => w.cards.length === 1);
    const before = w.prompts.length;
    await w.stop();
    expect(await within(1_000, 'the command', answer)).toEqual(STOPPING);
    expect(w.edits).toEqual([expect.objectContaining({ buttons: [], text: expect.stringContaining('(the gateway stopped before anyone answered)') as string })]);
    if (action.kind === 'ask') expect(w.edits[0]!.ask).toMatchObject({ state: 'cancelled', reason: 'the gateway stopped before anyone answered' });
    expect(w.prompts).toHaveLength(before);
    expect(fs.existsSync(w.socket)).toBe(false);
  });

  it('does not wait for a card that is still on its way to the chat', async () => {
    const w = await world();
    w.holding('card');
    const answer = w.call(ASK);
    await until('the card', () => w.cards.length === 1);
    const stopped = w.daemon.stop();
    expect(await within(2_000, 'the command', answer)).toEqual(STOPPING);
    w.release();
    await within(5_000, 'stop()', stopped);
  });

  it('still answers what it was asked before, and puts nothing new to the person', async () => {
    const w = await world();
    const line = (action: IpcAction): string => `${JSON.stringify({ token: w.token, action })}\n`;
    const answers: IpcResponse[] = [];
    const sock = net.createConnection(w.socket);
    let buf = '';
    sock.on('data', (d) => {
      buf += d.toString();
      for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
        answers.push(JSON.parse(buf.slice(0, nl)) as IpcResponse);
        buf = buf.slice(nl + 1);
      }
    });
    w.holding('message');
    const slow = 'a slow one';
    sock.write(line({ kind: 'send-message', text: slow }));
    await new Promise((r) => setTimeout(r, 50));
    const stopped = w.daemon.stop();
    await until('the server to stop listening', () => !fs.existsSync(w.socket));
    sock.write(line(ASK));
    await until('an answer', () => answers.length === 1);
    expect(answers).toEqual([STOPPING]);
    expect(w.cards).toEqual([]);
    w.release();
    await until('the first answer', () => answers.length === 2);
    expect(answers[1]).toMatchObject({ ok: true });
    expect(w.sent).toContain(slow);
    sock.destroy();
    await within(5_000, 'stop()', stopped);
  });

  it('leaves the permission request of an agent open for the handover, which puts it up again', async () => {
    const answers: PermissionAnswer[] = [];
    const w = await world(async (h) => void answers.push(await h.onPermission!({ title: 'rm -rf build', options: [{ optionId: 'yes', label: 'Allow', allows: true }] })));
    await until('the permission cards', () => w.cards.length === 2);
    const answeredBy: number[] = [];
    const push = w.handedOver.push.bind(w.handedOver);
    w.handedOver.push = (...ids) => (answeredBy.push(answers.length), push(...ids));
    w.inner.handOverOnStop = true;
    const asked = w.call(ASK);
    await until('the command\'s card', () => w.cards.length === 3);
    await w.stop();
    expect(await asked).toEqual(STOPPING);
    expect(w.handedOver).toHaveLength(2);
    expect(answeredBy).toEqual([0, 0]);
    expect(w.edits.map((e) => e.ask?.variant)).toEqual(['question']);
    await until('their end', () => answers.length === 2);
    expect(answers).toEqual([{ kind: 'cancelled' }, { kind: 'cancelled' }]);
  });

  it('lets the command of an agent on a host say so and exit before the hosts are handed over', async () => {
    const w = await world();
    // Stands for this CLI: asks over the socket it is given and takes its time to exit.
    const cli = path.join(makeTempDir('aa-ask-stop-cli-'), 'cli.cjs');
    fs.writeFileSync(
      cli,
      `const s = require('node:net').createConnection(process.env.FLEETHERD_SOCKET);
       s.write(JSON.stringify({ token: process.env.FLEETHERD_TURN_TOKEN, action: ${JSON.stringify(ASK)} }) + '\\n');
       s.once('data', (d) => { s.destroy(); setTimeout(() => { process.stdout.write(d); process.exitCode = 1; }, 300); });`
    );
    const told: Array<string | number> = [];
    const host = { id: 'box', conn: { welcome: { home: '/home/me' } } } as unknown as RemoteHost;
    const entry = process.argv[1]!;
    process.argv[1] = cli;
    try {
      remoteHosts.runCli({ argv: ['ask', 'Go on?'], cwd: '/', token: w.token, env: {}, host }, { out: (_fd, d) => void told.push(d.toString()), exit: (code) => void told.push(code) });
    } finally {
      process.argv[1] = entry;
    }
    await until('the card', () => w.cards.length === 1);
    let atHandOver: unknown[] = [];
    const push = w.handedOver.push.bind(w.handedOver);
    w.handedOver.push = (...ids) => ((atHandOver = [...told]), push(...ids));
    w.inner.handOverOnStop = true;
    await w.stop();
    expect(atHandOver).toEqual([expect.stringMatching(/the gateway is stopping/), 1]);
  });

  it('waits for an already-answered remote command to finish flushing before handing over', async () => {
    const w = await world();
    // Stands for a CLI whose IPC call already succeeded (cutOff === false) and takes a moment to flush and exit.
    const cli = path.join(makeTempDir('aa-ask-done-cli-'), 'cli.cjs');
    fs.writeFileSync(
      cli,
      `const s = require('node:net').createConnection(process.env.FLEETHERD_SOCKET);
       s.write(JSON.stringify({ token: process.env.FLEETHERD_TURN_TOKEN, action: { kind: 'send-message', text: 'done' } }) + '\\n');
       s.once('data', (d) => { s.destroy(); setTimeout(() => { process.stdout.write(d); process.exitCode = 0; }, 250); });`
    );
    const told: Array<string | number> = [];
    const host = { id: 'box', conn: { welcome: { home: '/home/me' } } } as unknown as RemoteHost;
    const entry = process.argv[1]!;
    process.argv[1] = cli;
    try {
      remoteHosts.runCli(
        { argv: ['send-message', 'done'], cwd: '/', token: w.token, env: {}, host },
        { out: (_fd, d) => void told.push(d.toString()), exit: (code) => void told.push(code) }
      );
    } finally {
      process.argv[1] = entry;
    }
    await until('the message sent', () => w.sent.includes('done'));
    let atHandOver: unknown[] = [];
    const push = w.handedOver.push.bind(w.handedOver);
    w.handedOver.push = (...ids) => ((atHandOver = [...told]), push(...ids));
    w.inner.handOverOnStop = true;
    await w.stop();
    expect(atHandOver).toEqual([expect.stringMatching(/"ok":true/), 0]);
  });

  it('can be started again on the same socket', async () => {
    const w = await world();
    const answer = w.call(ASK);
    await until('the card', () => w.cards.length === 1);
    await w.stop();
    await answer;
    const next = new Daemon(cfg, new Map(), { getOrCreate: () => ({}) as AgentSession, peek: () => undefined, dispose: () => {} }, w.socket);
    worlds.push({ daemon: next, release: () => {} });
    await (next as unknown as Inner).ipc.start();
    expect(await callDaemon(w.socket, ASK, 'nobody')).toMatchObject({ ok: false });
  });
});
