import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseConfig } from '../config/schema.js';
import type { IpcResponse } from '../ipc/protocol.js';
import type { ButtonSpec, PlatformAdapter, SendOptions } from '../platform/adapter.js';
import { useTempDirs } from '../test-utils/temp-dir.test-helpers.js';
import type { AskCard, ButtonInteraction, InboundMessage } from '../types.js';
import { createAcpAgentFactory } from './agent-acp.js';
import { Daemon } from './daemon.js';

const makeTempDir = useTempDirs();
const CONVERSATION = { platform: 'tg', channel: 'c1', kind: 'direct' as const, user: 'u1' };
const KEY = 'tg#c1#';
const NOTE = '(the agent no longer needs an answer)';

interface Post {
  text: string;
  buttons: ButtonSpec[];
  ask?: AskCard;
}

const daemons: Daemon[] = [];
const sockets: net.Socket[] = [];
afterEach(async () => {
  for (const s of sockets.splice(0)) s.destroy();
  for (const d of daemons.splice(0)) await d.stop();
  vi.restoreAllMocks();
});

/**
 * Minimal fake ACP agent that writes its FLEETHERD_TURN_TOKEN to <dir>/token and records every
 * prompt it receives into <dir>/heard. Writing `exit` to <dir>/told makes it exit abnormally.
 */
const FAKE_AGENT = /* js */ `
const fs = require('node:fs');
const path = require('node:path');
const dir = process.argv[2];
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\\n');
fs.writeFileSync(path.join(dir, 'token'), process.env.FLEETHERD_TURN_TOKEN || '');
const timer = setInterval(() => {
  try {
    if (fs.readFileSync(path.join(dir, 'told'), 'utf8') === 'exit') process.exit(3);
  } catch {}
}, 5);
timer.unref();
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') return send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
  if (msg.method === 'session/new') return send({ id: msg.id, result: { sessionId: 's1' } });
  if (msg.method === 'session/prompt') {
    const text = msg.params.prompt[0].text;
    fs.appendFileSync(path.join(dir, 'heard'), text + '\\n');
    if (text === 'hold') return;
    send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'heard ' + text } } } });
    send({ id: msg.id, result: { stopReason: 'end_turn' } });
    return;
  }
  if (msg.id !== undefined) send({ id: msg.id, result: {} });
});
`;

async function harness() {
  const dir = makeTempDir('aa-ask-disconnect-');
  const script = join(dir, 'fake.cjs');
  writeFileSync(script, FAKE_AGENT);
  const socketPath = join(dir, 'daemon.sock');
  const parsed = parseConfig({
    platforms: { tg: { type: 'telegram', token: 't' } },
    agents: [{ id: 'cc', harness: 'custom', command: process.execPath, args: [script, dir], cwd: dir }],
    routing: { default: 'cc' },
  });
  const cfg = {
    ...parsed,
    inbound: { ...parsed.inbound, mergeWindowMs: 1, maxMergeWindowMs: 1 },
    outbound: { ...parsed.outbound, ratePerSec: 1000 },
  };
  const sends: Post[] = [];
  const edits: Post[] = [];
  const said: string[] = [];
  let gate: Promise<void> | undefined;
  const post = (text: string, buttons: ButtonSpec[], opts?: SendOptions): Post => ({
    text,
    buttons,
    ...(opts?.ask ? { ask: opts.ask } : {}),
  });
  const platform = {
    platform: 'tg',
    platformType: 'telegram',
    capabilities: {
      thread: true, editMessage: true, editButtons: true, buttons: true, reaction: true, reply: true,
      slashCommands: true, typing: true, maxMessageLength: 4096, forms: true,
    },
    start: async () => {},
    sendMessage: async (address: unknown, text: string) => (said.push(text), { address, messageId: `m${said.length}` }),
    sendButtons: async (address: unknown, text: string, buttons: ButtonSpec[], _s: unknown, opts?: SendOptions) => {
      const held = gate;
      gate = undefined;
      await held;
      sends.push(post(text, buttons, opts));
      return { address, messageId: `ask-${sends.length}` };
    },
    editButtons: async (_ref: unknown, text: string, buttons: ButtonSpec[], _s: unknown, opts?: SendOptions) =>
      void edits.push(post(text, buttons, opts)),
    editMessage: async (_ref: unknown, text: string) => void said.push(text),
    addReaction: async () => {},
    startTyping: async () => {},
    stopTyping: async () => {},
    stop: async () => {},
    measureRendered: (t: string) => t.length,
  } as unknown as PlatformAdapter;
  const store = {
    agentSession: () => undefined,
    setAgentSession: () => {},
    conversationCwd: () => undefined,
  } as unknown as Parameters<typeof createAcpAgentFactory>[2];
  const daemon = new Daemon(cfg, new Map([['tg', platform]]), createAcpAgentFactory(cfg, socketPath, store, { provisions: [] }), socketPath);
  daemons.push(daemon);
  const d = daemon as unknown as {
    ipc: { start(): Promise<void> };
    onInbound(m: InboundMessage): void;
    onButton(ev: ButtonInteraction): void;
    menus: { hasPendingWork(id: string): boolean };
  };
  await d.ipc.start();
  const drain = (): Promise<unknown> => new Promise((r) => setTimeout(r, 30));
  let n = 0;

  const openAsk = (token: string, prompt: string, options: string[]) => {
    const sock = net.createConnection(socketPath);
    sockets.push(sock);
    let buf = '';
    const response = new Promise<IpcResponse>((resolve, reject) => {
      sock.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const nl = buf.indexOf('\n');
        if (nl < 0) return;
        resolve(JSON.parse(buf.slice(0, nl)) as IpcResponse);
      });
      sock.on('error', reject);
      sock.on('close', () => reject(new Error('closed')));
    });
    sock.once('connect', () => {
      sock.write(`${JSON.stringify({ token, action: { kind: 'ask', prompt, options } })}\n`);
    });
    return { sock, response };
  };

  return {
    daemon,
    sends,
    edits,
    said,
    drain,
    openAsk,
    waiting: (key = KEY) => d.menus.hasPendingWork(key),
    token: () => (existsSync(join(dir, 'token')) ? readFileSync(join(dir, 'token'), 'utf8') : ''),
    heard: () => (existsSync(join(dir, 'heard')) ? readFileSync(join(dir, 'heard'), 'utf8').split('\n').filter(Boolean) : []),
    tell: (what: 'exit' | '') => writeFileSync(join(dir, 'told'), what),
    say: async (content: string) => {
      d.onInbound({ conversation: CONVERSATION, messageId: `in${++n}`, content, timestamp: Date.now(), mentionedSelf: true });
      await drain();
    },
    tap: (card: number, index: number) =>
      d.onButton({ conversation: CONVERSATION, messageId: 'cb', buttonId: sends[card]!.buttons[index]!.id }),
    hold: () => {
      let release = (): void => {};
      gate = new Promise((r) => (release = r));
      return async () => (release(), await drain());
    },
  };
}

const until = (check: () => void): Promise<void> => vi.waitFor(check, { timeout: 8_000, interval: 10 });

describe('fleetherd ask over IPC', () => {
  it('closes the ask card when the IPC client disconnects, and delivers the next message to the agent', async () => {
    const r = await harness();
    await r.say('start');
    await until(() => expect(r.token()).not.toBe(''));

    const client = r.openAsk(r.token(), 'Deploy now?', ['Yes', 'No']);
    await until(() => expect(r.sends).toHaveLength(1));
    expect(r.sends[0]!.ask).toMatchObject({ variant: 'question', state: 'open' });
    expect(r.waiting()).toBe(true);

    client.sock.destroy();
    await client.response.catch(() => {});

    await until(() => expect(r.edits).toHaveLength(1));
    expect(r.edits[0]).toMatchObject({ buttons: [], ask: { variant: 'question', state: 'withdrawn' } });
    expect(r.edits[0]!.text).toContain(NOTE);
    expect(r.waiting()).toBe(false);

    await r.say('next message');
    await until(() => expect(r.heard()).toContain('next message'));
  }, 15_000);

  it('closes the ask card when the agent process exits abnormally, and delivers the next message to the agent', async () => {
    const r = await harness();
    await r.say('hold');
    await until(() => expect(r.heard()).toContain('hold'));

    const client = r.openAsk(r.token(), 'Continue?', ['Yes', 'No']);
    await until(() => expect(r.sends).toHaveLength(1));
    expect(r.waiting()).toBe(true);

    // Agent crashes while the IPC ask socket is still open.
    r.tell('exit');

    await until(() => expect(r.edits).toHaveLength(1));
    expect(r.edits[0]).toMatchObject({ buttons: [], ask: { variant: 'question', state: 'withdrawn' } });
    expect(r.edits[0]!.text).toContain(NOTE);
    expect(r.waiting()).toBe(false);
    expect(await client.response).toEqual({ ok: true, data: { chosen: null } });
    client.sock.destroy();

    r.tell('');
    await r.say('after crash');
    await until(() => expect(r.heard()).toContain('after crash'));
  }, 15_000);

  it('closes the ask card as it lands if the IPC client disconnects while sendButtons is in flight', async () => {
    const r = await harness();
    await r.say('start');
    await until(() => expect(r.token()).not.toBe(''));

    const release = r.hold();
    const client = r.openAsk(r.token(), 'Slow chat?', ['Yes', 'No']);
    await r.drain();
    client.sock.destroy();
    await client.response.catch(() => {});
    await release();

    await until(() => expect(r.edits).toHaveLength(1));
    expect(r.edits[0]).toMatchObject({ buttons: [], ask: { variant: 'question', state: 'withdrawn' } });
    expect(r.waiting()).toBe(false);

    await r.say('still works');
    await until(() => expect(r.heard()).toContain('still works'));
  }, 15_000);

  it('keeps normal button clicks and typed answers working', async () => {
    const r = await harness();
    await r.say('start');
    await until(() => expect(r.token()).not.toBe(''));

    const byButton = r.openAsk(r.token(), 'Pick one', ['Alpha', 'Beta']);
    await until(() => expect(r.sends).toHaveLength(1));
    r.tap(0, 1);
    expect(await byButton.response).toEqual({ ok: true, data: { chosen: 'Beta' } });
    expect(r.edits[0]!.ask).toMatchObject({ state: 'answered' });
    byButton.sock.destroy();

    const byText = r.openAsk(r.token(), 'Or type?', ['Alpha', 'Beta']);
    await until(() => expect(r.sends).toHaveLength(2));
    await r.say('custom answer');
    expect(await byText.response).toEqual({ ok: true, data: { chosen: 'custom answer' } });
    expect(r.edits[1]!.ask).toMatchObject({ state: 'answered' });
    byText.sock.destroy();
  }, 15_000);

  it('closes the ask card as stopped (not withdrawn) when the gateway stops', async () => {
    const r = await harness();
    await r.say('start');
    await until(() => expect(r.token()).not.toBe(''));

    const client = r.openAsk(r.token(), 'Wait?', ['Yes']);
    await until(() => expect(r.sends).toHaveLength(1));

    const stopping = r.daemon.stop();
    const resp = await client.response;
    client.sock.destroy();
    await stopping;

    expect(resp).toEqual({ ok: false, error: expect.stringContaining('stopping') });
    expect(r.edits[0]).toMatchObject({ buttons: [], ask: { variant: 'question', state: 'cancelled' } });
  }, 15_000);
});
