import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config/load.js';
import type { Config } from '../config/schema.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import { useTempDirs } from '../test-utils/temp-dir.test-helpers.js';
import type { ButtonInteraction, InboundMessage } from '../types.js';
import { createAcpAgentFactory } from './agent-acp.js';
import { ConversationStore } from './conversation-store.js';
import { Daemon } from './daemon.js';

/**
 * An agent's permission level across a `/reload` (security invariant 1): an open conversation answers
 * every permission request at the level in force now, whatever definition its session was created with.
 *
 * Everything between the chat and the agent is real: the Daemon, config.yaml, `/reload` and
 * `/setting` typed as messages, the ACP runtime, an agent process. The break this guards against was
 * between those parts, each of which passed its own tests.
 */

/** Asks before it acts, logs every answer and every mode it is put in, and can be held mid-turn. */
const FAKE_AGENT = /* js */ `
const readline = require('node:readline');
const fs = require('node:fs');
const [LOG, GATE, LOADS] = process.argv.slice(2);
const log = (o) => fs.appendFileSync(LOG, JSON.stringify(o) + '\\n');
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\\n');
const MODES = ['default', 'acceptEdits', 'plan', 'bypassPermissions'].map((id) => ({ id, name: id }));
const pending = new Map();
let n = 0;
const ask = () => new Promise((resolve) => {
  const id = 'perm-' + (++n);
  pending.set(id, resolve);
  send({ id, method: 'session/request_permission', params: {
    sessionId: 's1',
    toolCall: { toolCallId: 'tc' + n, title: 'Edit file ' + n, kind: 'edit' },
    options: [{ optionId: 'yes', name: 'Yes', kind: 'allow_once' }, { optionId: 'no', name: 'No', kind: 'reject_once' }],
  } });
}).then((outcome) => log({ answer: outcome }));
const gate = () => new Promise((resolve) => {
  log({ held: true });
  const t = setInterval(() => { if (fs.existsSync(GATE)) { clearInterval(t); fs.rmSync(GATE); resolve(); } }, 10);
});
log({ start: process.pid });
readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  const msg = JSON.parse(line);
  if (!msg.method) {
    const done = pending.get(msg.id);
    pending.delete(msg.id);
    return done && done(msg.result ? msg.result.outcome.optionId || msg.result.outcome.outcome : 'error');
  }
  if (msg.method === 'initialize') {
    return send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: LOADS === 'loads' }, authMethods: [] } });
  }
  if (msg.method === 'session/new' || msg.method === 'session/load') {
    return send({ id: msg.id, result: { sessionId: 's1', modes: { currentModeId: 'default', availableModes: MODES } } });
  }
  if (msg.method === 'session/set_mode') log({ mode: msg.params.modeId });
  if (msg.method === 'session/prompt') {
    const words = msg.params.prompt.map((b) => b.text || '').join(' ');
    if (words.includes('leave plan')) {
      // claude, once the person approves its plan with "auto-accept edits".
      send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'current_mode_update', currentModeId: 'acceptEdits' } } });
    }
    for (const step of words.split(' ')) {
      if (step === 'hold') await gate();
      if (step === 'edit') await ask();
    }
    send({ id: msg.id, result: { stopReason: 'end_turn' } });
    return log({ done: words });
  }
  if (msg.id !== undefined) send({ id: msg.id, result: {} });
});
`;

const makeTempDir = useTempDirs('fleetherd-reload-level-');
const daemons: Daemon[] = [];
const savedFile = process.env.FLEETHERD_CONFIG_FILE;
let dir = '';

beforeEach(() => {
  dir = makeTempDir();
  process.env.FLEETHERD_CONFIG_FILE = path.join(dir, 'config.yaml');
});

// Registered after useTempDirs' own, so it runs first: the agents write into the directory it removes.
afterEach(async () => {
  for (const d of daemons.splice(0)) await d.stop();
  if (savedFile === undefined) delete process.env.FLEETHERD_CONFIG_FILE;
  else process.env.FLEETHERD_CONFIG_FILE = savedFile;
});

async function until(what: string, cond: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  if (!cond()) throw new Error(`timed out waiting for ${what}`);
}

const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 100));

type Entry = { start?: number; mode?: string; answer?: string; held?: true; done?: string };

function rig(level: string | undefined, opts: { resumes?: boolean } = {}) {
  const file = path.join(dir, 'config.yaml');
  const [script, log, gate] = ['agent.cjs', 'log', 'gate'].map((f) => path.join(dir, f)) as [string, string, string];
  fs.writeFileSync(script, FAKE_AGENT);
  const agent = (id: string, permissions: string | undefined): string =>
    [
      `  - id: ${id}`,
      '    harness: custom',
      `    command: ${JSON.stringify(process.execPath)}`,
      `    args: ${JSON.stringify([script, log, gate, opts.resumes ? 'loads' : 'forgets'])}`,
      `    cwd: ${JSON.stringify(dir)}`,
      ...(permissions ? [`    permissions: ${permissions}`] : []),
      '',
    ].join('\n');
  const write = (agents: string, routed = 'fake'): void =>
    fs.writeFileSync(file, `version: 1\nplatforms:\n  tg:\n    type: telegram\n    token: tok\nagents:\n${agents}routing:\n  default: ${routed}\n`);
  write(agent('fake', level) + agent('other', undefined));

  const sent: string[] = [];
  const asked: Array<{ text: string; buttons: Array<{ id: string; label: string }> }> = [];
  const platform = {
    platform: 'tg',
    platformType: 'telegram',
    // No editButtons: `/setting` answers in text, and buttons are the permission requests alone.
    capabilities: {
      thread: true, editMessage: true, buttons: true, editButtons: false, reaction: true, reply: true, slashCommands: true, typing: true,
      maxMessageLength: 4096,
    },
    sendMessage: async (address: { channel: string }, body: string) => (sent.push(body), { address, messageId: `m${sent.length}` }),
    sendButtons: async (address: { channel: string }, text: string, buttons: Array<{ id: string; label: string }>) => (
      asked.push({ text, buttons }), { address, messageId: `b${asked.length}` }
    ),
    editMessage: async () => {},
    addReaction: async () => {},
    startTyping: async () => {},
    stopTyping: async () => {},
    stop: async () => {},
    measureRendered: (t: string) => t.length,
  } as unknown as PlatformAdapter;

  const loaded = loadConfig();
  const cfg: Config = { ...loaded, inbound: { ...loaded.inbound, mergeWindowMs: 1, maxMergeWindowMs: 1 } };
  const store = new ConversationStore(path.join(dir, 'conversations.json'));
  const socket = path.join(dir, 'd.sock');
  const daemon = new Daemon(cfg, new Map([['tg', platform]]), createAcpAgentFactory(cfg, socket, store, { provisions: [] }), socket, store);
  daemons.push(daemon);
  const d = daemon as unknown as { onInbound(m: InboundMessage): void; onButton(ev: ButtonInteraction): void };

  const conversation = { platform: 'tg', channel: 'c1', kind: 'direct' as const, user: 'u1' };
  let n = 0;
  const say = (content: string): void =>
    d.onInbound({ conversation, messageId: `in${++n}`, content, timestamp: Date.now(), mentionedSelf: true });
  /** Say something the gateway answers itself, and return its answer. */
  const command = async (text: string, answer: RegExp): Promise<string> => {
    const from = sent.length;
    say(text);
    await until(`the answer to ${text}`, () => sent.slice(from).some((s) => answer.test(s)));
    return sent.slice(from).find((s) => answer.test(s))!;
  };
  const entries = (): Entry[] =>
    fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Entry) : [];
  const of = <K extends keyof Entry>(key: K): Array<NonNullable<Entry[K]>> =>
    entries().flatMap((e) => (e[key] === undefined ? [] : [e[key] as NonNullable<Entry[K]>]));
  /** The next answer the agent gets: the person's No when it was put to them, else the gateway's own. */
  const nextAnswer = async (after: () => void): Promise<string> => {
    const [answers, asks] = [of('answer').length, asked.length];
    after();
    await until('the request to be asked or answered', () => asked.length > asks || of('answer').length > answers);
    if (asked.length === asks) return `gateway said ${of('answer').at(-1)}`;
    const no = asked.at(-1)!.buttons.find((b) => b.label === 'No')!;
    d.onButton({ conversation, messageId: 'cb', buttonId: no.id });
    await until('the answer to reach the agent', () => of('answer').length > answers);
    return `person said ${of('answer').at(-1)}`;
  };
  const turnEnds = async (words: string): Promise<void> => {
    await until(`"${words}" to end`, () => of('done').includes(words));
    await settle();
  };

  return {
    cfg, agent, write, say, of, nextAnswer, turnEnds,
    edit: (from: string, to: string) => {
      const text = fs.readFileSync(file, 'utf8');
      expect(text).toContain(from);
      fs.writeFileSync(file, text.replace(from, to));
    },
    reload: () => command('/reload', /^config\.yaml reloaded/),
    set: (to: string) => command(`/setting permissions.fake ${to}`, /in effect now/),
    turn: async (words: string) => {
      say(words);
      await turnEnds(words);
    },
    /** A turn that makes one request and ends. */
    editTurn: async () => {
      const ended = of('done').length;
      const answer = await nextAnswer(() => say('edit'));
      await until('the turn to end', () => of('done').length > ended);
      await settle();
      return answer;
    },
    /** Start a turn whose first request is answered already and whose second waits for `release`. */
    midTurn: async () => {
      const first = await nextAnswer(() => say('edit hold edit'));
      await until('the agent to be held', () => of('held').length > 0);
      return first;
    },
    release: () => fs.writeFileSync(gate, ''),
  };
}

const NOT_ASKED = 'gateway said yes';
const ASKED = 'person said no';

describe('a permission level changed after a /reload, in a conversation already open', () => {
  it('is what the next request is answered at when /setting tightens it, and the session\'s mode follows', async () => {
    const r = rig('full');
    expect(await r.editTurn()).toBe(NOT_ASKED);
    expect(await r.reload()).toContain('nothing changed');
    await r.set('ask');
    expect(await r.editTurn()).toBe(ASKED);
    expect(r.of('mode')).toEqual(['bypassPermissions', 'default']);
    expect(r.of('start')).toHaveLength(1);
  });

  it('is what the next request is answered at when /setting loosens it', async () => {
    const r = rig('ask');
    expect(await r.editTurn()).toBe(ASKED);
    await r.reload();
    await r.reload();
    await r.set('full');
    expect(await r.editTurn()).toBe(NOT_ASKED);
    expect(r.of('mode')).toEqual(['bypassPermissions']);
    expect(r.of('start')).toHaveLength(1);
  });

  it('holds in a conversation left on its old definition, whose other fields stay as they were', async () => {
    const r = rig('full');
    expect(await r.editTurn()).toBe(NOT_ASKED);
    r.edit('permissions: full', 'permissions: full\n    env: { CHANGED: "1" }');
    expect(await r.reload()).toContain('1 stay on the old definition until /new');
    await r.set('ask');
    expect(await r.editTurn()).toBe(ASKED);
    expect(r.of('mode')).toEqual(['bypassPermissions', 'default']);
    expect(r.of('start')).toHaveLength(1);
  });

  it('is the level a session stopped in the meantime starts again in', async () => {
    const r = rig('ask', { resumes: true });
    expect(await r.editTurn()).toBe(ASKED);
    await r.reload();
    r.say('/kill');
    await settle();
    await r.set('full');
    expect(await r.editTurn()).toBe(NOT_ASKED);
    expect(r.of('mode')).toEqual(['bypassPermissions']);
    expect(r.of('start')).toHaveLength(2);
  });
});

describe('a permission level changed in config.yaml and applied by /reload', () => {
  for (const resumes of [true, false]) {
    it(`holds from the next request of the turn now running (an agent that ${resumes ? 'can' : 'cannot'} resume)`, async () => {
      const r = rig('full', { resumes });
      expect(await r.midTurn()).toBe(NOT_ASKED);
      r.edit('permissions: full', 'permissions: ask');
      expect(await r.reload()).toContain(resumes ? '1 after the turn now running' : '1 stay on the old definition until /new');
      expect(await r.nextAnswer(r.release)).toBe(ASKED);
      expect(r.of('mode')).toEqual(['bypassPermissions', 'default']);
      expect(r.of('start')).toHaveLength(1);
    });
  }

  it('holds between turns for an agent that cannot resume, and moves its session\'s mode', async () => {
    const r = rig('full');
    expect(await r.editTurn()).toBe(NOT_ASKED);
    r.edit('permissions: full', 'permissions: ask');
    expect(await r.reload()).toContain('1 stay on the old definition until /new');
    expect(await r.editTurn()).toBe(ASKED);
    expect(r.of('mode')).toEqual(['bypassPermissions', 'default']);
    expect(r.of('start')).toHaveLength(1);
  });

  it('still restarts an idle agent that can resume, with no mode sent to the process it ends', async () => {
    const r = rig('full', { resumes: true });
    expect(await r.editTurn()).toBe(NOT_ASKED);
    r.edit('permissions: full', 'permissions: plan');
    expect(await r.reload()).toContain('1 restart their agent on the next message');
    expect(await r.editTurn()).toBe(ASKED);
    expect(r.of('start')).toHaveLength(2);
    expect(r.of('mode')).toEqual(['bypassPermissions', 'plan']);
  });

  it('sends no mode when the level is the same: one the agent moved to by itself is left alone', async () => {
    const r = rig('plan');
    await r.turn('leave plan');
    expect(await r.reload()).toContain('nothing changed');
    r.edit('permissions: plan', 'permissions: plan\n    env: { CHANGED: "1" }');
    expect(await r.reload()).toContain('changed fake');
    await r.turn('hello');
    expect(r.of('mode')).toEqual(['plan']);
    expect(r.of('start')).toHaveLength(1);
  });
});

describe('a conversation still open on an agent /reload removed', () => {
  it('answers at the last level the agent had, not the one its session was created with', async () => {
    const r = rig('full', { resumes: true });
    expect(await r.midTurn()).toBe(NOT_ASKED);
    await r.reload();
    await r.set('ask');
    // No request in between: nothing but the removal itself can have noted the level.
    r.write(r.agent('other', undefined), 'other');
    expect(await r.reload()).toContain('removed fake');
    await r.reload();
    expect(await r.nextAnswer(r.release)).toBe(ASKED);
  });

  it('goes on approving when that was its last level', async () => {
    const r = rig('ask', { resumes: true });
    expect(await r.midTurn()).toBe(ASKED);
    await r.reload();
    await r.set('full');
    r.write(r.agent('other', undefined), 'other');
    await r.reload();
    expect(await r.nextAnswer(r.release)).toBe(NOT_ASKED);
  });

  it('follows the agent again once it is back, at the level it came back with', async () => {
    const r = rig('full', { resumes: true });
    expect(await r.midTurn()).toBe(NOT_ASKED);
    r.write(r.agent('other', undefined), 'other');
    await r.reload();
    r.write(r.agent('fake', 'ask') + r.agent('other', undefined));
    expect(await r.reload()).toContain('added fake');
    expect(await r.nextAnswer(r.release)).toBe(ASKED);
    expect(r.of('mode')).toEqual(['bypassPermissions', 'default']);
  });
});

describe('the model list after a /reload', () => {
  it('is asked of the agent again, though its definition reads the same', async () => {
    const r = rig('full');
    const open = async (): Promise<void> => {
      r.say('/setting model.fake');
      await settle();
      await settle();
    };
    await open();
    await until('the first ask', () => r.of('start').length === 1);
    await settle();
    await open();
    expect(r.of('start')).toHaveLength(1);
    expect(await r.reload()).toContain('nothing changed');
    r.say('/setting model.fake');
    await until('the list to be asked for again', () => r.of('start').length === 2);
    await settle(); // that agent writes into the directory removed next
  });
});
