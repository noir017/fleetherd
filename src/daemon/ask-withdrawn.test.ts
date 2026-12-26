import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseConfig } from '../config/schema.js';
import { DEFAULT_ASK_TIMEOUT_MS } from '../ipc/protocol.js';
import type { ButtonSpec, PlatformAdapter, SendOptions } from '../platform/adapter.js';
import { useTempDirs } from '../test-utils/temp-dir.test-helpers.js';
import type { AgentElicitation, AgentPermissionRequest, AskCard, ButtonInteraction, FormValues, InboundMessage } from '../types.js';
import { createAcpAgentFactory } from './agent-acp.js';
import type { AgentFactory, AgentSession, AgentStreamHandlers } from './agent.js';
import { Daemon } from './daemon.js';

/**
 * An agent taking back a question, form or permission request of its own (`$/cancel_request`), or going
 * away without its answer, while its card is up or on its way.
 */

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
afterEach(async () => {
  for (const d of daemons.splice(0)) await d.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const configFor = (agent: Record<string, unknown>) => {
  const parsed = parseConfig({ platforms: { tg: { type: 'telegram', token: 't' } }, agents: [{ id: 'cc', ...agent }], routing: { default: 'cc' } });
  return { ...parsed, inbound: { ...parsed.inbound, mergeWindowMs: 1, maxMergeWindowMs: 1 }, outbound: { ...parsed.outbound, ratePerSec: 1000 } };
};

/** A daemon over `agents` on a chat that records what is posted and edited. */
function chat(cfg: ReturnType<typeof configFor>, agents: AgentFactory, forms = true) {
  const sends: Post[] = [];
  const edits: Post[] = [];
  const said: string[] = [];
  let gate: Promise<void> | undefined;
  const post = (text: string, buttons: ButtonSpec[], opts?: SendOptions): Post => ({ text, buttons, ...(opts?.ask ? { ask: opts.ask } : {}) });
  const platform = {
    platform: 'tg',
    platformType: 'telegram',
    capabilities: {
      thread: true, editMessage: true, editButtons: true, buttons: true, reaction: true, reply: true,
      slashCommands: true, typing: true, maxMessageLength: 4096, forms,
    },
    sendMessage: async (address: unknown, text: string) => (said.push(text), { address, messageId: `m${said.length}` }),
    sendButtons: async (address: unknown, text: string, buttons: ButtonSpec[], _s: unknown, opts?: SendOptions) => {
      const held = gate;
      gate = undefined;
      await held;
      sends.push(post(text, buttons, opts));
      return { address, messageId: `ask-${sends.length}` };
    },
    editButtons: async (_ref: unknown, text: string, buttons: ButtonSpec[], _s: unknown, opts?: SendOptions) => void edits.push(post(text, buttons, opts)),
    editMessage: async (_ref: unknown, text: string) => void said.push(text),
    addReaction: async () => {},
    startTyping: async () => {},
    stopTyping: async () => {},
    stop: async () => {},
    measureRendered: (t: string) => t.length,
  } as unknown as PlatformAdapter;
  const daemon = new Daemon(cfg, new Map([['tg', platform]]), agents, '/tmp/aa-withdrawn-test.sock');
  daemons.push(daemon);
  const d = daemon as unknown as {
    onInbound(m: InboundMessage): void;
    onButton(ev: ButtonInteraction): void;
    questionOf(id: string): string | undefined;
    menus: { hasPendingWork(id: string): boolean };
  };
  const drain = (): Promise<unknown> => (vi.isFakeTimers() ? vi.advanceTimersByTimeAsync(50) : new Promise((r) => setTimeout(r, 30)));
  let n = 0;
  return {
    daemon, sends, edits, said, drain,
    waiting: (key = KEY) => d.menus.hasPendingWork(key),
    say: async (content: string, channel = CONVERSATION.channel) => {
      d.onInbound({ conversation: { ...CONVERSATION, channel }, messageId: `in${++n}`, content, timestamp: Date.now(), mentionedSelf: true });
      await drain();
    },
    tap: (card: number, index: number, values?: FormValues) =>
      d.onButton({ conversation: CONVERSATION, messageId: 'cb', buttonId: sends[card]!.buttons[index]!.id, ...(values ? { form: values } : {}) }),
    /** Keep the next card's send in flight until what this returns is called. */
    hold: () => {
      let release = (): void => {};
      gate = new Promise((r) => (release = r));
      return async () => (release(), await drain());
    },
  };
}

// ─────────────────────────────── over the protocol, with a real child ───────────────────────────────

/**
 * `ask <name>` sends the request in <dir>/<name>.json, `later <name>` sends it once the turn is over,
 * and after `hang <name>` nothing more is heard of the turn.
 * <dir>/told is what it does meanwhile: `withdraw` or `exit`, or `exit <name>` for the one that asked that.
 * Each answer is a line of <dir>/answers.
 */
const FAKE_AGENT = /* js */ `
const fs = require('node:fs');
const path = require('node:path');
const dir = process.argv[2];
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\\n');
const told = () => { try { return fs.readFileSync(path.join(dir, 'told'), 'utf8'); } catch { return ''; } };
const open = new Map();
let n = 0;
const ask = (name) => new Promise((resolve) => {
  const id = 'req-' + ++n;
  open.set(id, resolve);
  send({ id, ...JSON.parse(fs.readFileSync(path.join(dir, name + '.json'), 'utf8')) });
  const timer = setInterval(() => {
    if (!open.has(id)) return clearInterval(timer);
    if (told() === 'exit' || told() === 'exit ' + name) process.exit(3);
    if (told() !== 'withdraw') return;
    clearInterval(timer);
    send({ method: '$/cancel_request', params: { requestId: id } });
  }, 5);
  timer.unref();
}).then((answer) => fs.appendFileSync(path.join(dir, 'answers'), JSON.stringify(answer) + '\\n'));
require('node:readline').createInterface({ input: process.stdin }).on('line', async (line) => {
  const msg = JSON.parse(line);
  if (!msg.method) {
    const done = open.get(msg.id);
    open.delete(msg.id);
    return done && done(msg.error ? { error: msg.error.code } : msg.result);
  }
  if (msg.method === 'initialize') return send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
  if (msg.method === 'session/new') return send({ id: msg.id, result: { sessionId: 's1' } });
  if (msg.method === 'session/prompt') {
    const [how, name] = msg.params.prompt[0].text.split(' ');
    if (how === 'ask' || how === 'hang') await ask(name);
    if (how === 'hang') return;
    send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'went on after ' + how } } } });
    send({ id: msg.id, result: { stopReason: 'end_turn' } });
    if (how === 'later') setTimeout(() => ask(name), 20);
    return;
  }
  if (msg.id !== undefined) send({ id: msg.id, result: {} });
});
`;

const ask = (properties: Record<string, unknown>, required: string[] = []): unknown => ({
  method: 'elicitation/create',
  params: { mode: 'form', sessionId: 's1', message: 'Which?', requestedSchema: { type: 'object', properties, required } },
});
const pick = (title: string) => ({ type: 'string', title, description: title, oneOf: [{ const: 'a', title: 'A' }, { const: 'b', title: 'B' }] });
const REQUESTS: Record<string, unknown> = {
  form: ask({ user: { type: 'string', title: 'User' }, secret: { type: 'string', title: 'Password', format: 'password' } }, ['user']),
  questions: ask({ question_0: pick('First'), question_1: pick('Second'), question_2: pick('Third') }),
  permission: {
    method: 'session/request_permission',
    params: {
      sessionId: 's1',
      toolCall: { toolCallId: 't1', title: 'rm -rf build' },
      options: [{ optionId: 'allow-once', name: 'Allow', kind: 'allow_once' }, { optionId: 'reject', name: 'Reject', kind: 'reject_once' }],
    },
  },
};

function realAgent(forms = true, session: Record<string, unknown> = {}) {
  const dir = makeTempDir('aa-withdrawn-');
  const script = join(dir, 'fake.cjs');
  writeFileSync(script, FAKE_AGENT);
  for (const [name, request] of Object.entries(REQUESTS)) writeFileSync(join(dir, `${name}.json`), JSON.stringify(request));
  const base = configFor({ harness: 'custom', command: process.execPath, args: [script, dir], cwd: dir, permissions: 'ask' });
  const cfg = { ...base, session: { ...base.session, ...session } };
  const store = { agentSession: () => undefined, setAgentSession: () => {}, conversationCwd: () => undefined } as unknown as Parameters<typeof createAcpAgentFactory>[2];
  const c = chat(cfg, createAcpAgentFactory(cfg, join(dir, 'ipc.sock'), store, { provisions: [] }), forms);
  const read = (name: string): string => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8') : '');
  return {
    ...c,
    tell: (what: 'withdraw' | 'exit' | `exit ${string}` | '') => writeFileSync(join(dir, 'told'), what),
    answers: (): unknown[] => read('answers').split('\n').filter(Boolean).map((l) => JSON.parse(l) as unknown),
  };
}

const until = (check: () => void): Promise<void> => vi.waitFor(check, { timeout: 8_000, interval: 10 });

describe('an agent that takes its request back over ACP', () => {
  it('has its form closed at once, as no longer needed; a late submit changes nothing and the turn goes on', async () => {
    const r = realAgent();
    await r.say('ask form');
    await until(() => expect(r.sends).toHaveLength(1));
    expect(r.sends[0]!.ask).toMatchObject({ state: 'open', fields: [{ key: 'user' }, { key: 'secret', secret: true }] });
    expect(r.waiting()).toBe(true);

    r.tell('withdraw');
    await until(() => expect(r.edits).toHaveLength(1));
    expect(r.edits[0]).toMatchObject({ buttons: [], ask: { variant: 'form', state: 'withdrawn' } });
    expect(r.edits[0]!.text).toContain(NOTE);
    expect(r.waiting()).toBe(false);
    r.tap(0, 0, { user: 'ada', secret: 'open sesame' });
    await until(() => expect(r.said.join('\n')).toContain('went on after ask'));
    expect(r.edits).toHaveLength(1);
    expect(r.answers()).toEqual([{ action: 'cancel' }]);

    // The next question is answered as any other.
    r.tell('');
    await r.say('ask form');
    await until(() => expect(r.sends).toHaveLength(2));
    r.tap(1, 0, { user: 'ada' });
    await until(() => expect(r.answers()).toEqual([{ action: 'cancel' }, { action: 'accept', content: { user: 'ada' } }]));
    expect(r.edits.at(-1)!.ask).toMatchObject({ state: 'answered' });
  }, 15_000);

  it('is asked nothing more once it took back a form of several questions, or one asked a field at a time', async () => {
    const [questions, fields] = [realAgent(), realAgent(false)];
    await Promise.all([questions.say('ask questions'), fields.say('ask form')]);
    await until(() => expect([questions.sends.length, fields.sends.length]).toEqual([1, 1]));
    questions.tap(0, 0);
    await fields.say('ada');
    await until(() => expect([questions.sends.length, fields.sends.length]).toEqual([2, 2]));
    for (const r of [questions, fields]) r.tell('withdraw');
    for (const r of [questions, fields]) {
      await until(() => expect(r.said.join('\n')).toContain('went on after ask'));
      expect(r.edits.map((e) => e.ask?.state)).toEqual(['answered', 'withdrawn']);
      expect(r.edits[1]!.text).toContain(NOTE);
      expect(r.answers()).toEqual([{ action: 'cancel' }]);
      expect(r.sends).toHaveLength(2);
    }
  }, 15_000);

  it.each(['ask', 'later'])('never gets a yes for a permission request it took back (%s)', async (how) => {
    const r = realAgent();
    await r.say(`${how} permission`);
    await until(() => expect(r.sends).toHaveLength(1));
    r.tell('withdraw');
    await until(() => expect(r.edits).toHaveLength(1));
    r.tap(0, 0);
    await until(() => expect(r.answers()).toEqual([{ outcome: { outcome: 'cancelled' } }]));
    expect(r.edits.map((e) => [e.ask?.variant, e.ask?.state, e.buttons.length])).toEqual([['permission', 'withdrawn', 0]]);
    expect(r.waiting()).toBe(false);
  }, 15_000);

  // The SDK aborts what is still open when the connection closes, too.
  it('did not take anything back by the gateway stopping', async () => {
    const r = realAgent();
    await r.say('ask form');
    await until(() => expect(r.sends).toHaveLength(1));
    await r.daemon.stop();
    await r.drain();
    expect(r.edits.filter((e) => e.ask?.state === 'withdrawn' || e.text.includes(NOTE))).toEqual([]);
  }, 15_000);

  it('is timed for silence again from there', async () => {
    const r = realAgent(true, { turnTimeoutMs: 300 });
    await r.say('hang form');
    await until(() => expect(r.sends).toHaveLength(1));
    await new Promise((res) => setTimeout(res, 700));
    expect(r.sends).toHaveLength(1);
    expect(r.waiting()).toBe(true);
    r.tell('withdraw');
    await until(() => expect(r.sends.at(-1)!.text).toContain('sent no update for 300ms'));
    expect(r.answers()).toEqual([{ action: 'cancel' }]);
  }, 15_000);
});

describe('an agent whose process ends while it waits for an answer', () => {
  const failed = (r: ReturnType<typeof realAgent>): Post => r.sends.find((p) => p.text.includes('❌'))!;

  it.each([
    ['form', 'form'],
    ['questions', 'question'],
    ['permission', 'permission'],
  ])('has its %s closed as no longer needed, and asks again once started by Retry', async (name, variant) => {
    const r = realAgent();
    await r.say(`ask ${name}`);
    await until(() => expect(r.sends).toHaveLength(1));
    expect(r.sends[0]!.ask).toMatchObject({ variant, state: 'open' });

    r.tell('exit');
    await until(() => expect(r.edits).toHaveLength(1));
    expect(r.edits[0]).toMatchObject({ buttons: [], ask: { variant, state: 'withdrawn' } });
    expect(r.edits[0]!.text).toContain(NOTE);
    expect(r.waiting()).toBe(false);
    await until(() => expect(failed(r)).toBeDefined());

    r.tell('');
    const retry = failed(r).buttons.findIndex((b) => b.id.startsWith('rty:'));
    r.tap(r.sends.indexOf(failed(r)), retry);
    await until(() => expect(r.sends.at(-1)!.ask).toMatchObject({ variant, state: 'open' }));
    // The new process numbers its requests from the start again: a late tap on the old card must not answer the new one.
    const again = r.sends.length - 1;
    r.tap(0, 0, { user: 'late' });
    await r.drain();
    expect(r.answers()).toEqual([]);
    expect(r.edits.filter((e) => e.ask?.state === 'answered')).toEqual([]);
    expect(r.waiting()).toBe(true);
    if (name === 'questions') {
      r.tap(again, 1);
      await until(() => expect(r.sends).toHaveLength(again + 2));
      r.tap(again + 1, 0);
      await until(() => expect(r.sends).toHaveLength(again + 3));
      r.tap(again + 2, 0);
    } else r.tap(again, 0, { user: 'ada' });
    const answer = {
      form: { action: 'accept', content: { user: 'ada' } },
      questions: { action: 'accept', content: { question_0: 'b', question_1: 'a', question_2: 'a' } },
      permission: { outcome: { outcome: 'selected', optionId: 'allow-once' } },
    }[name];
    await until(() => expect(r.answers()).toEqual([answer]));
    await until(() => expect(r.said.join('\n')).toContain('went on after ask'));
  }, 20_000);

  it('never has its permission request turned into a yes, asked in a turn or after one', async () => {
    const log = vi.spyOn(console, 'log');
    for (const how of ['ask', 'later']) {
      const r = realAgent();
      await r.say(`${how} permission`);
      await until(() => expect(r.sends).toHaveLength(1));
      r.tell('exit');
      await until(() => expect(r.edits).toHaveLength(1));
      r.tap(0, 0);
      await r.drain();
      expect(r.edits.map((e) => [e.ask?.state, e.buttons.length])).toEqual([['withdrawn', 0]]);
      expect(r.answers()).toEqual([]);
      expect(r.waiting()).toBe(false);
    }
    const said = log.mock.calls.flat().filter((l) => String(l).includes('permission for "rm -rf build"'));
    expect(said).toEqual([expect.stringMatching(/→ the agent went away$/), expect.stringMatching(/→ the agent went away$/)]);
  }, 20_000);

  it('has the card still on its way closed as it lands, and what is typed next goes to it as a message', async () => {
    const debug = vi.spyOn(console, 'debug');
    const r = realAgent();
    const land = r.hold();
    await r.say('ask questions');
    r.tell('exit');
    await until(() => expect(debug.mock.calls.flat().join('\n')).toContain('child process exited'));
    expect(r.sends).toEqual([]);
    await land();
    await until(() => expect(r.edits.map((e) => [e.ask?.state, e.buttons.length])).toEqual([['withdrawn', 0]]));
    expect(r.waiting()).toBe(false);
    r.tell('');
    await r.say('never mind');
    await until(() => expect(r.said.join('\n')).toContain('went on after never'));
  }, 20_000);

  it('leaves alone what another conversation of the same agent is asked', async () => {
    const r = realAgent();
    await r.say('ask form');
    await r.say('ask permission', 'c2');
    await until(() => expect(r.sends.map((p) => p.ask?.variant).sort()).toEqual(['form', 'permission']));
    r.tell('exit form');
    await until(() => expect(failed(r)).toBeDefined());
    await until(() => expect(r.edits.map((e) => [e.ask?.variant, e.ask?.state])).toEqual([['form', 'withdrawn']]));
    expect([r.waiting(), r.waiting('tg#c2#')]).toEqual([false, true]);
    r.tap(r.sends.findIndex((p) => p.ask?.variant === 'permission'), 0);
    await until(() => expect(r.answers()).toEqual([{ outcome: { outcome: 'selected', optionId: 'allow-once' } }]));
  }, 20_000);
});

// ─────────────────────────────── the moments between, with a scripted session ───────────────────────────────

const FORM: AgentElicitation = { message: 'Sign in', questions: [], fields: [{ key: 'user', label: 'User', required: true, kind: 'text' }] };
const question = (n: number) => ({ key: `q${n}`, prompt: `Question ${n}`, options: [{ label: 'A', value: 'a' }, { label: 'B', value: 'b' }], customKey: `q${n}_custom`, multi: false });
const QUESTIONS: AgentElicitation = { message: 'Two', questions: [question(0), question(1)] };
const PERMISSION: AgentPermissionRequest = { title: 'rm -rf build', options: [{ optionId: 'yes', label: 'Allow', allows: true }, { optionId: 'no', label: 'Reject', allows: false }] };

/** A session whose first turn runs `turn`, and whose side question `aside`; `heard` is what reached the agent. */
function scripted(turn: (handlers: AgentStreamHandlers) => Promise<void>, aside?: (handlers: AgentStreamHandlers) => Promise<void>) {
  const heard: string[] = [];
  let first = true;
  const session = {
    conversationId: KEY,
    runTurn: async (input: { prompt: string }, handlers: AgentStreamHandlers) => {
      heard.push(input.prompt);
      if (first) {
        first = false;
        await turn(handlers);
      }
    },
    steer: async (input: { prompt: string }) => (heard.push(input.prompt), true),
    sideQuestion: async (_input: unknown, handlers: AgentStreamHandlers) => (await aside?.(handlers), 'done'),
    stopSideQuestions: () => 0,
    abort: () => {},
    dispose: () => {},
  } as unknown as AgentSession;
  const agents: AgentFactory = { getOrCreate: () => session, peek: () => session, dispose: () => {} };
  return { ...chat(configFor({ harness: 'claude', permissions: 'ask' }), agents), heard };
}

describe('a request taken back', () => {
  it('while its card is on its way is closed as it lands, and is not sent at all before that', async () => {
    const [sending, early] = [new AbortController(), new AbortController()];
    const answers: unknown[] = [];
    const r = scripted(async (h) => {
      answers.push(await h.onElicit!(FORM, sending.signal));
      early.abort();
      answers.push(await h.onElicit!(FORM, early.signal), await h.onElicit!(QUESTIONS, early.signal), await h.onPermission!(PERMISSION, early.signal));
    });
    const release = r.hold();
    await r.say('go');
    sending.abort();
    await release();
    expect(answers).toEqual([{ action: 'cancel' }, { action: 'cancel' }, { action: 'cancel' }, { kind: 'cancelled' }]);
    expect(r.sends).toHaveLength(1);
    expect(r.edits.map((e) => [e.ask?.state, e.buttons.length])).toEqual([['withdrawn', 0]]);
  });

  it('hands the words typed around it to the agent as a message, those held for its next question too', async () => {
    const warn = vi.spyOn(console, 'warn');
    for (const held of [true, false]) {
      const back = new AbortController();
      const answers: unknown[] = [];
      let finish = (): void => {};
      const r = scripted(async (h) => {
        answers.push(await h.onElicit!(QUESTIONS, back.signal));
        await new Promise<void>((res) => (finish = res));
      });
      await r.say('go');
      const release = r.hold();
      r.tap(0, 0);
      await r.drain();
      if (held) await r.say('typed for the question on its way');
      back.abort();
      await r.say('typed after');
      expect(r.heard.join('\n')).toContain('typed after');
      await release();
      expect(answers).toEqual([{ action: 'cancel' }]);
      await r.say('typed later');
      expect(r.heard.filter((t) => t.includes('typed for the question on its way'))).toHaveLength(held ? 1 : 0);
      expect(r.heard.join('\n')).toContain('typed later');
      finish();
    }
    expect(warn.mock.calls.flat().join('\n')).not.toContain('never delivered');
  });

  it('while on its way, with the next one asked at once, leaves that one its answer', async () => {
    const back = new AbortController();
    const answers: unknown[] = [];
    const r = scripted(async (h) => {
      const old = h.onElicit!(QUESTIONS, back.signal).then((a) => answers.push(a));
      await new Promise((res) => setTimeout(res, 20));
      back.abort();
      const next = h.onElicit!(QUESTIONS, new AbortController().signal).then((a) => answers.push(a));
      await Promise.all([old, next]);
    });
    const land = r.hold();
    await r.say('go');
    await r.drain(); // taken back by now, and the next one waits in the chat's queue behind it
    await land();
    await vi.waitFor(() => expect(r.sends).toHaveLength(2));
    expect(r.edits.map((e) => e.ask?.state)).toEqual(['withdrawn']);
    const release = r.hold();
    r.tap(1, 1);
    await r.drain();
    await r.say('my own words'); // between the two rounds of the new one
    await release();
    expect(answers).toEqual([{ action: 'cancel' }, { action: 'accept', content: { q0: 'b', q1_custom: 'my own words' } }]);
  });

  it('as it is answered comes to one end, whichever was first, and the card says that one', async () => {
    for (const first of ['answer', 'withdrawal'] as const) {
      const back = new AbortController();
      const answers: unknown[] = [];
      const r = scripted(async (h) => void answers.push(await h.onElicit!(FORM, back.signal)));
      await r.say('go');
      if (first === 'answer') r.tap(0, 0, { user: 'ada' });
      back.abort();
      r.tap(0, 0, { user: 'ada' });
      await r.drain();
      expect(answers).toEqual([first === 'answer' ? { action: 'accept', content: { user: 'ada' } } : { action: 'cancel' }]);
      expect(r.edits.map((e) => e.ask?.state)).toEqual([first === 'answer' ? 'answered' : 'withdrawn']);
    }
  });

  it('is not reminded of any more, nor timed out', async () => {
    vi.useFakeTimers();
    const back = new AbortController();
    const r = scripted(async (h) => void (await h.onElicit!(FORM, back.signal)));
    await r.say('go');
    back.abort();
    await vi.advanceTimersByTimeAsync(DEFAULT_ASK_TIMEOUT_MS + 1_000);
    expect(r.edits.map((e) => e.ask?.state)).toEqual(['withdrawn']);
    expect(r.said.filter((t) => t.includes('⏳'))).toEqual([]);
  });

  it('in a side question is closed there too', async () => {
    const back = new AbortController();
    const answers: unknown[] = [];
    const r = scripted(async () => {}, async (h) => void answers.push(await h.onPermission!(PERMISSION, back.signal)));
    await r.say('go');
    await r.say('/btw is it safe?');
    expect(r.sends).toHaveLength(1);
    back.abort();
    await r.drain();
    expect(answers).toEqual([{ kind: 'cancelled' }]);
    expect(r.edits.map((e) => e.ask?.state)).toEqual(['withdrawn']);
  });
});
