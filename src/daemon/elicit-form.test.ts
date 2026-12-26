import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseConfig } from '../config/schema.js';
import type { ButtonSpec, PlatformAdapter, SendOptions } from '../platform/adapter.js';
import type { AgentElicitation, AskCard, ButtonInteraction, ElicitAnswer, ElicitField, FormValues, InboundMessage } from '../types.js';
import type { AgentFactory, AgentSession, AgentStreamHandlers } from './agent.js';
import { Daemon } from './daemon.js';
import { DEFAULT_ASK_REMINDER_MS, DEFAULT_ASK_TIMEOUT_MS } from '../ipc/protocol.js';
import { checkForm, composeFieldPrompt, fieldButtons, readTyped } from './elicit-form.js';

/** A form that is filled in (AgentElicitation.fields): one card where the platform draws it, a field at a time elsewhere. */

const FIELDS: ElicitField[] = [
  { key: 'user', label: 'User name', required: true, kind: 'text', maxLength: 20 },
  { key: 'secret', label: 'Password', description: 'Used once.', required: true, kind: 'text', minLength: 4 },
  { key: 'port', label: 'Port', required: false, kind: 'number', integer: true, default: 8080, min: 1, max: 65535 },
  { key: 'save', label: 'Remember it', required: false, kind: 'boolean', default: true },
  { key: 'region', label: 'Region', required: true, kind: 'choice', options: [{ label: 'Europe', value: 'eu', description: 'Closest.' }, { label: 'Asia', value: 'ap' }] },
];
const FORM: AgentElicitation = { message: 'Sign in to example.com', questions: [], fields: FIELDS };
const FILLED: FormValues = { user: 'demo', secret: 'open sesame', save: false, region: 'ap' };

const CONVERSATION = { platform: 'tg', channel: 'c1', kind: 'direct' as const, user: 'u1' };
const KEY = 'tg#c1#';

const parsed = parseConfig({
  platforms: { tg: { type: 'telegram', token: 't' } },
  agents: [{ id: 'cc', harness: 'claude' }],
  routing: { default: 'cc' },
});
const cfg = { ...parsed, inbound: { ...parsed.inbound, mergeWindowMs: 1, maxMergeWindowMs: 1 } };

interface Post {
  text: string;
  buttons: ButtonSpec[];
  opts?: SendOptions;
}

const daemons: Daemon[] = [];
afterEach(async () => {
  for (const d of daemons.splice(0)) await d.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** A daemon whose agent asks `form` in its first turn; `steered` is what reached the agent while that turn ran. */
function rig(form: AgentElicitation, caps: { forms?: boolean; editButtons?: boolean } = {}) {
  const steered: string[] = [];
  const prompts: string[] = [];
  const answers: ElicitAnswer[] = [];
  const sends: Post[] = [];
  const edits: Post[] = [];
  const said: string[] = [];
  const textEdits: string[] = [];
  const sessions = new Map<string, AgentSession>();
  let next: AgentElicitation | undefined = form;
  let gate: Promise<void> | undefined;
  const agents: AgentFactory = {
    getOrCreate(conversationId) {
      const session =
        sessions.get(conversationId) ??
        ({
          conversationId,
          runTurn: async (input: { prompt: string }, handlers: AgentStreamHandlers) => {
            prompts.push(input.prompt);
            const asked = next;
            next = undefined;
            if (asked) answers.push(await handlers.onElicit!(asked));
          },
          steer: async (input: { prompt: string }) => {
            steered.push(input.prompt);
            return true;
          },
          abort: () => {},
          dispose: () => {},
        } as unknown as AgentSession);
      sessions.set(conversationId, session);
      return session;
    },
    peek: (id) => sessions.get(id),
    dispose: (id) => void sessions.delete(id),
  };
  const platform = {
    platform: 'tg',
    platformType: 'telegram',
    capabilities: {
      thread: true, editMessage: true, editButtons: caps.editButtons ?? true, buttons: true, reaction: true, reply: true,
      slashCommands: true, typing: true, maxMessageLength: 4096, forms: caps.forms ?? true,
    },
    sendMessage: async (address: unknown, text: string) => (said.push(text), { address, messageId: `m${said.length}` }),
    sendButtons: async (address: unknown, text: string, buttons: ButtonSpec[], _s: unknown, opts?: SendOptions) => {
      const held = gate;
      gate = undefined;
      await held;
      sends.push({ text, buttons, ...(opts ? { opts } : {}) });
      return { address, messageId: `ask-${sends.length}` };
    },
    editButtons: async (_ref: unknown, text: string, buttons: ButtonSpec[], _s: unknown, opts?: SendOptions) =>
      void edits.push({ text, buttons, ...(opts ? { opts } : {}) }),
    editMessage: async (_ref: unknown, text: string) => void textEdits.push(text),
    addReaction: async () => {},
    startTyping: async () => {},
    stopTyping: async () => {},
    stop: async () => {},
    measureRendered: (t: string) => t.length,
  } as unknown as PlatformAdapter;
  const daemon = new Daemon(cfg, new Map([['tg', platform]]), agents, '/tmp/aa-form-test.sock');
  daemons.push(daemon);
  const d = daemon as unknown as {
    onInbound(m: InboundMessage): void;
    onButton(ev: ButtonInteraction): void;
    questionOf(id: string): string | undefined;
  };
  const drain = (): Promise<unknown> => (vi.isFakeTimers() ? vi.advanceTimersByTimeAsync(50) : new Promise((r) => setTimeout(r, 30)));
  let n = 0;
  return {
    steered, prompts, answers, sends, edits, said, textEdits, drain,
    question: () => d.questionOf(KEY),
    say: async (content: string) => {
      d.onInbound({ conversation: CONVERSATION, messageId: `in${++n}`, content, timestamp: Date.now(), mentionedSelf: true });
      await drain();
    },
    /** Tap the button at `index` of the newest question, a form's values with it. */
    tap: async (index: number, values?: FormValues) => {
      d.onButton({ conversation: CONVERSATION, messageId: 'cb', buttonId: sends.at(-1)!.buttons[index]!.id, ...(values ? { form: values } : {}) });
      await drain();
    },
    /** Tap a button of the newest question by what it says. */
    press: async (label: string) => {
      d.onButton({ conversation: CONVERSATION, messageId: 'cb', buttonId: sends.at(-1)!.buttons.find((b) => b.label === label)!.id });
      await drain();
    },
    /** Keep the next question's send in flight until what this returns is called. */
    hold: () => {
      let release = (): void => {};
      gate = new Promise((r) => (release = r));
      return async () => (release(), await drain());
    },
    card: (list: Post[]): AskCard | undefined => list.at(-1)?.opts?.ask,
  };
}

describe('a form on a platform that draws it', () => {
  it('goes up as one card with two buttons, and its text says all that is asked', async () => {
    const r = rig(FORM);
    await r.say('log me in');
    expect(r.sends).toHaveLength(1);
    expect(r.sends[0]!.buttons.map((b) => b.label)).toEqual(['Submit', 'Cancel']);
    expect(r.card(r.sends)).toEqual({ variant: 'form', prompt: 'Sign in to example.com', options: [], multi: false, acceptsText: false, state: 'open', fields: FIELDS });
    expect(r.sends[0]!.text).toContain('Sign in to example.com\n\n- **User name** (required)\n- **Password** (required) — Used once.\n- **Port** (optional)');
    expect(r.question()).toBe(r.sends[0]!.text);
  });

  it('answers the agent once with what was filled in, each value of its own type', async () => {
    const r = rig(FORM);
    await r.say('log me in');
    await r.tap(0, FILLED);
    expect(r.answers).toEqual([{ action: 'accept', content: { user: 'demo', secret: 'open sesame', save: false, region: 'ap' } }]);
    const done = r.edits.at(-1)!;
    expect(done.buttons).toEqual([]);
    expect(done.opts?.ask).toMatchObject({ variant: 'form', state: 'answered', submitted: FILLED, fields: FIELDS });
    expect(done.text).toContain('→ Submitted:\nUser name: demo\nPassword: open sesame\nRemember it: No\nRegion: Asia');
    expect(done.text).not.toContain('Port:');
    // A second click on the same card finds nothing to answer.
    await r.tap(0, FILLED);
    expect(r.answers).toHaveLength(1);
  });

  it('stays open when a value is not taken, says why, and takes the next submit', async () => {
    const r = rig(FORM);
    await r.say('log me in');
    await r.tap(0, { ...FILLED, port: 70000 });
    expect(r.answers).toEqual([]);
    expect(r.edits.at(-1)!.buttons).toEqual(r.sends[0]!.buttons);
    expect(r.card(r.edits)).toMatchObject({ state: 'open', fields: FIELDS, problem: '“Port” has to be 65535 or less.' });

    await r.tap(0, { ...FILLED, port: 443 });
    expect(r.answers).toEqual([{ action: 'accept', content: { ...FILLED, port: 443 } }]);
    expect(r.card(r.edits)).not.toHaveProperty('problem');
  });

  it('is not ended by a submit that brings no values', async () => {
    const r = rig({ ...FORM, fields: [FIELDS[3]!] });
    await r.say('log me in');
    await r.tap(0);
    expect(r.answers).toEqual([]);
    expect(r.card(r.edits)).toMatchObject({ state: 'open', problem: expect.stringContaining('without what was filled in') });
    // Nothing filled in is an answer where nothing has to be.
    await r.tap(0, {});
    expect(r.answers).toEqual([{ action: 'accept', content: {} }]);
  });

  it('is called off by its Cancel button, by /stop, and by the clock, each as what it was', async () => {
    const cancelled = rig(FORM);
    await cancelled.say('log me in');
    await cancelled.tap(1);
    expect(cancelled.answers).toEqual([{ action: 'cancel' }]);
    expect(cancelled.card(cancelled.edits)).toMatchObject({ state: 'cancelled', fields: FIELDS });
    expect(cancelled.edits.at(-1)!.text).toContain('(cancelled)');

    const stopped = rig(FORM);
    await stopped.say('log me in');
    await stopped.say('/stop');
    expect(stopped.answers).toEqual([{ action: 'cancel' }]);
    expect(stopped.card(stopped.edits)).toMatchObject({ state: 'cancelled', reason: 'The agent was stopped' });

    vi.useFakeTimers();
    const late = rig(FORM);
    await late.say('log me in');
    await vi.advanceTimersByTimeAsync(DEFAULT_ASK_REMINDER_MS);
    expect(late.said.filter((t) => t.includes('waiting for the form'))).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(DEFAULT_ASK_TIMEOUT_MS - DEFAULT_ASK_REMINDER_MS);
    expect(late.answers).toEqual([{ action: 'cancel' }]);
    expect(late.card(late.edits)).toMatchObject({ state: 'timeout' });
  });

  it('leaves what is typed beside it to the agent, on its way up and while it is open', async () => {
    const warn = vi.spyOn(console, 'warn');
    const r = rig(FORM);
    const release = r.hold();
    await r.say('log me in');
    await r.say('typed before it was up');
    await release();
    await r.say('typed while it was open');
    expect(r.answers).toEqual([]);
    expect(r.steered.join('\n')).toContain('typed before it was up');
    expect(r.steered.join('\n')).toContain('typed while it was open');
    await r.tap(0, FILLED);
    expect(r.answers).toHaveLength(1);
    expect(warn.mock.calls.flat().join('\n')).not.toContain('typed');
  });

  it('writes nothing that was filled in to the log', async () => {
    const lines = (['log', 'warn', 'error'] as const).map((level) => vi.spyOn(console, level));
    const r = rig(FORM);
    await r.say('log me in');
    await r.tap(0, { ...FILLED, secret: 'abc' });
    await r.tap(0, FILLED);
    expect(r.answers).toHaveLength(1);
    const logged = lines.flatMap((l) => l.mock.calls.flat()).join('\n');
    expect(logged).toContain('form not taken: “Password”');
    expect(logged).not.toMatch(/abc|open sesame/);
  });
});

describe('a form on a platform that draws none', () => {
  it('is asked a field at a time: typed, tapped, or skipped', async () => {
    const r = rig(FORM, { forms: false });
    await r.say('log me in');
    expect(r.sends[0]!.text).toBe('Sign in to example.com\n\n(1/5) **User name** (required)\n\n_Type the answer as a reply._');
    expect(r.sends[0]!.buttons.map((b) => b.label)).toEqual(['✖ Cancel the form']);
    await r.say('demo');
    await r.say('open sesame');
    expect(r.sends[2]!.buttons.map((b) => b.label)).toEqual(['Use 8080', '⏭ Skip', '✖ Cancel the form']);
    await r.press('⏭ Skip');
    expect(r.sends[3]!.text).toContain('(4/5) **Remember it** (optional)\n\nDefault: Yes');
    await r.press('No');
    expect(r.sends[4]!.text).toContain('**Europe** — Closest.');
    await r.press('Asia');
    expect(r.answers).toEqual([{ action: 'accept', content: FILLED }]);
    expect(r.steered).toEqual([]);
  });

  it('asks again, with the reason, when what was typed cannot be the answer', async () => {
    const r = rig({ ...FORM, fields: [FIELDS[2]!] }, { forms: false });
    await r.say('log me in');
    await r.say('eighty');
    expect(r.answers).toEqual([]);
    expect(r.sends[1]!.text).toContain('⚠️ “Port” has to be a whole number.');
    await r.say('０');
    expect(r.sends[2]!.text).toContain('⚠️ “Port” has to be 1 or more.');
    await r.say('４４３');
    expect(r.answers).toEqual([{ action: 'accept', content: { port: 443 } }]);
  });

  it('can be called off at any field, and what was answered by then goes nowhere', async () => {
    const r = rig(FORM, { forms: false });
    await r.say('log me in');
    await r.say('demo');
    await r.press('✖ Cancel the form');
    expect(r.answers).toEqual([{ action: 'cancel' }]);
    expect(r.sends).toHaveLength(2);
  });

  it('takes words typed between two fields only for a field that is typed', async () => {
    const r = rig({ ...FORM, fields: [FIELDS[0]!, FIELDS[1]!, FIELDS[4]!] }, { forms: false });
    await r.say('log me in');
    let release = r.hold();
    await r.say('demo');
    await r.say('open sesame'); // the password's question is still being posted
    await release();
    release = r.hold();
    expect(r.sends.at(-1)!.text).toContain('Region');
    await r.say('which is nearer?'); // a choice is tapped: this is a message
    expect(r.steered.join('\n')).toContain('which is nearer?');
    await r.press('Europe');
    await release();
    expect(r.answers).toEqual([{ action: 'accept', content: { user: 'demo', secret: 'open sesame', region: 'eu' } }]);
  });

  it('works where a question cannot be edited', async () => {
    const r = rig({ ...FORM, fields: [FIELDS[0]!, FIELDS[3]!] }, { forms: false, editButtons: false });
    await r.say('log me in');
    await r.say('demo');
    await r.press('Yes');
    expect(r.answers).toEqual([{ action: 'accept', content: { user: 'demo', save: true } }]);
    expect(r.textEdits[0]).toContain('→ Answered: demo');
  });
});

describe('checkForm', () => {
  const problemOf = (form: FormValues, fields = FIELDS): string | undefined => {
    const r = checkForm(fields, form);
    return 'problem' in r ? r.problem.key : undefined;
  };

  it.each<[string, FormValues, string]>([
    ['a required field left out', { ...FILLED, user: '' }, 'form_problem_required'],
    ['a required field missing', { user: 'demo', secret: 'open sesame' }, 'form_problem_required'],
    ['a number where text goes', { ...FILLED, user: 7 }, 'form_problem_type'],
    ['text too short', { ...FILLED, secret: 'abc' }, 'form_problem_short'],
    ['text too long', { ...FILLED, user: 'x'.repeat(21) }, 'form_problem_long'],
    ['text where a number goes', { ...FILLED, port: '443' }, 'form_problem_integer'],
    ['a fraction where a whole number goes', { ...FILLED, port: 1.5 }, 'form_problem_integer'],
    ['a number below the range', { ...FILLED, port: 0 }, 'form_problem_min'],
    ['a number above the range', { ...FILLED, port: 65536 }, 'form_problem_max'],
    ['text where a checkbox goes', { ...FILLED, save: 'yes' }, 'form_problem_type'],
    ['an option that was not offered', { ...FILLED, region: 'us' }, 'form_problem_choice'],
    ['an option’s label for its value', { ...FILLED, region: 'Asia' }, 'form_problem_choice'],
    ['a key the form does not have', { ...FILLED, admin: true }, 'form_problem_unknown'],
    ['a key every object has', { ...FILLED, constructor: 'x' } as unknown as FormValues, 'form_problem_unknown'],
  ])('turns down %s', (_what, form, key) => {
    expect(problemOf(form)).toBe(key);
  });

  it('takes the ends of a range, counts characters rather than UTF-16 units, and leaves out what is empty', () => {
    expect(problemOf({ ...FILLED, port: 1 })).toBeUndefined();
    expect(problemOf({ ...FILLED, port: 65535 })).toBeUndefined();
    expect(problemOf({ ...FILLED, user: '😀'.repeat(20) })).toBeUndefined();
    const optional: ElicitField[] = [{ key: 'note', label: 'Note', required: false, kind: 'text', minLength: 3 }];
    expect(checkForm(optional, { note: '' })).toEqual({ values: {} });
  });

  it('takes an option whose value is an empty string as an answer', () => {
    const fields: ElicitField[] = [{ key: 'tier', label: 'Tier', required: true, kind: 'choice', options: [{ label: 'None', value: '' }] }];
    expect(checkForm(fields, { tier: '' })).toEqual({ values: { tier: '' } });
  });
});

describe('one field’s question', () => {
  it('gives two options with one label a button each that says which', () => {
    const field: ElicitField = { key: 'r', label: 'Region', required: true, kind: 'choice', options: [{ label: 'Main', value: 'a' }, { label: 'Main', value: 'b' }] };
    expect(fieldButtons(field, 'en').slice(0, 2)).toEqual([
      { label: 'Main', pick: { value: 'a' } },
      { label: 'Main (b)', pick: { value: 'b' } },
    ]);
  });

  it('does not say the form’s words twice when they are the field’s own', () => {
    expect(composeFieldPrompt('User name', [FIELDS[0]!], 0, 'en')).toBe('**User name** (required)\n\n_Type the answer as a reply._');
  });

  it.each(['', '0x10', '1,000', '1e3', 'Infinity', '12 34'])('does not read %j as a number', (typed) => {
    expect(readTyped({ key: 'n', label: 'N', required: true, kind: 'number', integer: false }, typed)).toHaveProperty('problem');
  });

  it.each<[string, number]>([['-3.5', -3.5], ['+7', 7], ['.5', 0.5], ['１２', 12]])('reads %j as %d', (typed, value) => {
    expect(readTyped({ key: 'n', label: 'N', required: true, kind: 'number', integer: false }, typed)).toEqual({ value });
  });
});
