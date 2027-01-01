import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { WebuiConfigSchema } from '../../config/platform-schemas.js';
import type { AskCard, ElicitField } from '../../types.js';
import { renderWebAsk } from '../web-markdown.js';
import type { FhDropdownElement } from './client/components/dropdown/index.js';
import { diskTranscriptStore } from './index.js';
import { face, message, open, saved, sync, tick, type Harness } from './page.dom.test-helpers.js';
import { TopicStore, WebRoom } from './room.js';

/**
 * A question put to the person (WebMessage.ask), drawn as a card around the question the server
 * rendered: what can still be tapped while it waits, and only what was chosen once it is settled.
 */
describe('webui page: a question\'s card', () => {
  const T = 'a1b2c3d4';

  const QUESTION: AskCard = {
    variant: 'question',
    prompt: 'Which fruit?',
    step: { n: 1, of: 2 },
    options: [{ label: 'Apple', description: 'Crisp' }, { label: 'Pear' }],
    multi: false,
    acceptsText: false,
    state: 'open',
  };
  const DRINKS: AskCard = {
    variant: 'question',
    prompt: 'Which drinks?',
    options: [{ label: 'Tea' }, { label: 'Coffee' }, { label: 'Juice' }],
    multi: true,
    acceptsText: true,
    state: 'open',
    picked: [2],
  };
  const PERMISSION: AskCard = {
    variant: 'permission',
    prompt: 'Bash: npm test',
    options: [
      { label: 'Allow', allows: true },
      { label: 'Reject', allows: false },
    ],
    multi: false,
    acceptsText: false,
    timeoutMin: 60,
    state: 'open',
  };

  const ids = (n: number): Array<{ id: string; label: string }> => Array.from({ length: n }, (_, i) => ({ id: `ask:r:${i}`, label: `b${i}` }));
  function asked(id: string, card: AskCard, buttons = card.state === 'open' ? ids(card.options.length + (card.multi ? 1 : 0)) : []): Record<string, unknown> {
    return { ...message(id, renderWebAsk(card)), ask: card, buttons };
  }
  const card = (h: Harness): HTMLElement | null => h.doc.querySelector<HTMLElement>('#log .ask');
  const options = (h: Harness): string[] => Array.from(h.doc.querySelectorAll('#log .ask-o')).map((o) => face(o));

  it('draws a waiting question with its step, the question, and each option as the button posted for it', async () => {
    const h = await open();
    await h.emit(sync(T, [asked('m1', QUESTION)], [T]));

    expect(card(h)?.dataset.st).toBe('open');
    expect(face(h.doc.querySelector('#log .ask-h'))).toBe('[question]Question1/2Waiting for you');
    expect(h.doc.querySelector('#log .ask-q')?.innerHTML).toBe('<p>Which fruit?</p>');
    expect(options(h)).toEqual(['AppleCrisp', 'Pear']);
    // The question's own text, not a menu under it.
    expect(h.doc.querySelector('#log .btns')).toBeNull();
    expect(h.doc.querySelector('#log .ask-f')).toBeNull();

    await h.click('#log .ask-o[data-btn="ask:r:1"]');
    expect(h.calls.find((c) => c.path === 'api/click')?.body).toEqual({ topic: T, messageId: 'm1', buttonId: 'ask:r:1' });
  });

  it('a multi-select shows what is ticked and a Done that counts it, and says when nothing was', async () => {
    const h = await open();
    await h.emit(sync(T, [asked('m1', DRINKS)], [T]));

    expect(options(h)).toEqual(['[boxOff]Tea', '[boxOff]Coffee', '[boxOn]Juice']);
    expect(h.doc.querySelector('#log .ask-o.on')?.getAttribute('aria-pressed')).toBe('true');
    const done = h.doc.querySelector<HTMLButtonElement>('#log .ask-done');
    expect(done?.textContent).toBe('Done (1)');
    expect(done?.dataset.btn).toBe('ask:r:3');
    expect(h.doc.querySelector('#log .ask-n')?.textContent).toBe('Pick any that apply · Or type your own answer below');

    await h.emit({ t: 'msg', msg: asked('m1', { ...DRINKS, picked: [], emptyDone: true }) });
    expect(h.doc.querySelector('#log .ask-done')?.textContent).toBe('Done');
    expect(h.doc.querySelector('#log .ask-done')?.classList.contains('empty')).toBe(true);
    expect(h.doc.querySelector('#log .ask-warn')?.textContent).toBe('Tick at least one, or type your own answer');
  });

  it('once answered keeps only the choice, or the typed reply, and nothing to tap', async () => {
    const h = await open();
    await h.emit(
      sync(T, [asked('m1', { ...DRINKS, state: 'answered', picked: [0, 2] }), asked('m2', { ...QUESTION, state: 'answered', typed: 'Plum <b>' })], [T])
    );

    const [picked, typed] = Array.from(h.doc.querySelectorAll<HTMLElement>('#log .ask'));
    expect(picked?.dataset.st).toBe('answered');
    expect(face(picked?.querySelector('.ask-st'))).toBe('Answered');
    expect(Array.from(picked?.querySelectorAll('.ask-o') ?? []).map((o) => face(o))).toEqual(['[check]Tea', '[check]Juice']);
    expect(typed?.querySelector('.ask-typed')?.textContent).toBe('Plum <b>');
    expect(typed?.querySelector('.ask-o')).toBeNull();
    expect(h.doc.querySelectorAll('#log .ask button[data-btn]')).toHaveLength(0);
  });

  it('does not dress "Always allow" as the button to tap: it reaches past this request', async () => {
    const h = await open();
    const [allow, reject] = PERMISSION.options;
    const options = [allow!, { label: 'Always allow', allows: true, always: true }, reject!];
    await h.emit(sync(T, [asked('m1', { ...PERMISSION, options })], [T]));
    expect(Array.from(h.doc.querySelectorAll('#log .ask-o')).map((o) => o.className)).toEqual(['ask-o allow', 'ask-o', 'ask-o deny']);
  });

  it('a permission request colours its choices, names its deadline, and says what nobody answering did', async () => {
    const h = await open();
    await h.emit(sync(T, [asked('m1', PERMISSION)], [T]));

    expect(face(h.doc.querySelector('#log .ask-h'))).toBe('[shield]Permission requestWaiting for you');
    expect(card(h)?.classList.contains('perm')).toBe(true);
    expect(Array.from(h.doc.querySelectorAll('#log .ask-os.row .ask-o')).map((o) => o.className)).toEqual(['ask-o allow', 'ask-o deny']);
    expect(h.doc.querySelector('#log .ask-n')?.textContent).toBe('Declined if nobody answers within 60 min');

    await h.emit({ t: 'msg', msg: asked('m1', { ...PERMISSION, state: 'timeout' }) });
    expect(face(h.doc.querySelector('#log .ask-st'))).toBe('Timed out');
    expect(h.doc.querySelector('#log .ask-n')?.textContent).toBe('Nobody answered, so it was declined');
    expect(h.doc.querySelectorAll('#log .ask button[data-btn]')).toHaveLength(0);

    await h.emit({ t: 'msg', msg: asked('m1', { ...PERMISSION, state: 'answered', picked: [1] }) });
    expect(options(h)).toEqual(['[cross]Reject']);
  });

  it('a question or a permission request its agent took back says no answer is needed, with nothing to tap', async () => {
    const h = await open();
    await h.emit(sync(T, [asked('m1', QUESTION), asked('m2', PERMISSION)], [T]));
    for (const [id, ask] of [['m1', QUESTION], ['m2', PERMISSION]] as const) await h.emit({ t: 'msg', msg: asked(id, { ...ask, state: 'withdrawn' }) });
    const cards = Array.from(h.doc.querySelectorAll<HTMLElement>('#log .ask'));
    expect(cards.map((c) => [c.dataset.st, face(c.querySelector('.ask-st')), face(c.querySelector('.ask-f'))])).toEqual([
      ['withdrawn', 'No longer needed', 'The agent no longer needs an answer'],
      ['withdrawn', 'No longer needed', 'The agent no longer needs an answer'],
    ]);
    expect(h.doc.querySelector('#log .ask button[data-btn]')).toBeNull();
    expect(options(h)).toEqual(['AppleCrisp', 'Pear', 'Allow', 'Reject']);
  });

  it('a question left open by a gateway that is gone reads as unanswered, with nothing to tap', async () => {
    const h = await open();
    await h.emit(sync(T, [asked('m1', QUESTION, [])], [T]));
    expect(card(h)?.dataset.st).toBe('stale');
    expect(face(h.doc.querySelector('#log .ask-st'))).toBe('Unanswered');
    expect(options(h)).toEqual(['AppleCrisp', 'Pear']);
    expect(h.doc.querySelectorAll('#log .ask button[data-btn]')).toHaveLength(0);
  });

  it('after a restart a settled card is drawn as it was, and one nobody answered takes nothing more', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webui-ask-'));
    const run = (): WebRoom => {
      const room = new WebRoom({ ...WebuiConfigSchema.parse({ type: 'webui', token: 'secret' }), id: 'web' }, new TopicStore(path.join(dir, 'topics.json')));
      room.useTranscripts(diskTranscriptStore(path.join(dir, 'transcripts')));
      return room;
    };
    const drawn = async (room: WebRoom, topic: string): Promise<{ cards: HTMLElement[]; asking: boolean | undefined }> => {
      const events: unknown[] = [];
      room.subscribe(topic, (_id, ev) => events.push(ev))();
      const h = await open();
      await h.emit(events[0] as Record<string, unknown>);
      return { cards: Array.from(h.doc.querySelectorAll<HTMLElement>('#log .ask')), asking: room.topicList().find((t) => t.id === topic)?.asking };
    };
    const cards: AskCard[] = [
      { ...QUESTION, state: 'answered', picked: [1] },
      { ...QUESTION, state: 'answered', typed: 'Plum' },
      { ...DRINKS, state: 'answered', picked: [0, 2] },
      { ...QUESTION, state: 'timeout' },
      { ...PERMISSION, state: 'answered', picked: [0] },
      { ...PERMISSION, state: 'answered', picked: [1] },
      { ...PERMISSION, state: 'timeout' },
      QUESTION,
      PERMISSION,
    ];
    try {
      const before = run();
      const topic = before.topics.create('asked').id;
      for (const ask of cards) {
        before.post(topic, { own: false, html: renderWebAsk(ask), ask, buttons: ask.state === 'open' ? ids(ask.options.length) : [] }, ask.prompt);
      }
      const was = await drawn(before, topic);
      before.dispose();
      const now = await drawn(run(), topic);

      expect(was.cards).toHaveLength(cards.length);
      expect(now.cards.slice(0, 7).map((c) => c.outerHTML)).toEqual(was.cards.slice(0, 7).map((c) => c.outerHTML));
      expect(now.cards.slice(7).map((c) => c.dataset.st)).toEqual(['stale', 'stale']);
      expect(now.cards.slice(7).map((c) => Array.from(c.querySelectorAll('.ask-o')).map((o) => face(o)))).toEqual([['AppleCrisp', 'Pear'], ['Allow', 'Reject']]);
      expect(now.cards.flatMap((c) => Array.from(c.querySelectorAll('button[data-btn]')))).toEqual([]);
      expect([was.asking, now.asking]).toEqual([true, false]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('falls back to a plain menu when the buttons do not line up with the options', async () => {
    const h = await open();
    await h.emit(sync(T, [asked('m1', QUESTION, ids(1))], [T]));
    expect(card(h)).toBeNull();
    expect(h.doc.querySelectorAll('#log .btns button')).toHaveLength(1);
  });

  it('escapes what the agent wrote into its options', async () => {
    const h = await open();
    const hostile: AskCard = { ...QUESTION, options: [{ label: '<img src=x onerror=alert(1)>', description: '<script>x</script>' }, { label: 'ok' }] };
    await h.emit(sync(T, [asked('m1', hostile)], [T]));
    expect(h.doc.querySelector('#log .ask img, #log .ask script')).toBeNull();
    expect(h.doc.querySelector('#log .ask-l')?.textContent).toBe('<img src=x onerror=alert(1)>');
  });
});

/** A message an agent wants to send another topic (AskCard.target): what it says at every end it can come to. */
describe('webui page: the card of a message to another topic', () => {
  const T = 'a1b2c3d4';
  const OTHER = 'b2c3d4e5';
  const RELAY: AskCard = {
    variant: 'relay',
    prompt: 'The *build* is done',
    target: { title: 'Icons', agent: 'cc', topic: OTHER },
    options: [{ label: 'Send', allows: true }, { label: 'Cancel', allows: false }],
    multi: false,
    acceptsText: false,
    timeoutMin: 60,
    state: 'open',
  };
  const SENDING: AskCard = { ...RELAY, state: 'answered', picked: [0] };
  const buttons = [{ id: 'ask:r:0', label: 'Send' }, { id: 'ask:r:1', label: 'Cancel' }];
  const relay = (id: string, over: Partial<AskCard> = {}): Record<string, unknown> => {
    const ask = { ...RELAY, ...over };
    return { ...message(id, renderWebAsk(ask)), ask, buttons: ask.state === 'open' ? buttons : [] };
  };
  const says = (c: Element | null | undefined): string[] => [face(c?.querySelector('.ask-st')), c?.querySelector('.ask-n')?.textContent ?? ''];
  const tappable = (h: Harness): number => h.doc.querySelectorAll('#log .ask [data-btn]').length;

  it('looks like a permission request: where to, the message, how long it waits, and the two buttons', async () => {
    const h = await open();
    await h.emit(sync(T, [relay('m1')], [T, OTHER]));
    expect(face(h.doc.querySelector('#log .ask-h'))).toBe('[subagent]Message to another topicWaiting for you');
    expect(h.doc.querySelector('#log .ask-to')?.textContent).toBe('To Icons · cc');
    expect(h.doc.querySelector('#log .ask-msg .ask-q')?.innerHTML).toBe('<p>The <em>build</em> is done</p>');
    expect(says(h.doc.querySelector('#log .ask'))[1]).toBe('Not sent if nobody taps within 60 min');
    expect(Array.from(h.doc.querySelectorAll('#log .ask-os.row .ask-o')).map((o) => o.className)).toEqual(['ask-o allow', 'ask-o deny']);
    await h.click('#log .ask-to a');
    expect(h.window.location.search).toContain(OTHER);
  });

  it('names a place this page does not have, with nothing to tap', async () => {
    const h = await open();
    await h.emit(sync(T, [relay('m1', { target: { title: 'Ops chat', agent: 'cc' } })], [T]));
    expect(h.doc.querySelector('#log .ask-to')?.textContent).toBe('To Ops chat · cc');
    expect(h.doc.querySelector('#log .ask-to a')).toBeNull();
  });

  it('says "Sent" only once it was, and each other end in words of its own, with nothing left to tap', async () => {
    const h = await open();
    await h.emit(sync(T, [relay('m1')], [T, OTHER]));
    const ends: Array<[Partial<AskCard>, string[]]> = [
      [SENDING, ['Sending…', '']],
      [{ state: 'sent', picked: [0] }, ['Sent', '']],
      [{ state: 'failed', picked: [0], reason: 'That topic is <gone>' }, ['Could not be sent', 'That topic is <gone>']],
      [{ state: 'answered', picked: [1] }, ['Cancelled', '']],
      [{ state: 'cancelled', reason: 'stopped' }, ['Cancelled', 'stopped']],
      [{ state: 'timeout' }, ['Timed out, not sent', '']],
    ];
    for (const [over, words] of ends) {
      await h.emit({ t: 'msg', msg: relay('m1', over) });
      expect(says(h.doc.querySelector('#log .ask'))).toEqual(words);
      expect(tappable(h)).toBe(0);
      expect(h.doc.querySelector('#log .ask-o')).toBeNull();
      expect(h.doc.querySelector('#log .ask-to a')).not.toBeNull();
    }
  });

  it('keeps every end over a restart; one still open was not sent, and one tapped just before is not vouched for', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webui-relay-'));
    const run = (): WebRoom => {
      const room = new WebRoom({ ...WebuiConfigSchema.parse({ type: 'webui', token: 'secret' }), id: 'web' }, new TopicStore(path.join(dir, 'topics.json')));
      room.useTranscripts(diskTranscriptStore(path.join(dir, 'transcripts')));
      return room;
    };
    try {
      const before = run();
      const topic = before.topics.create('asked').id;
      const ends: Array<Partial<AskCard>> = [{ state: 'sent', picked: [0] }, { state: 'failed', picked: [0], reason: 'gone' }, { state: 'answered', picked: [1] }, { state: 'timeout' }, {}, SENDING, { state: 'cancelled', reason: 'agent process ended' }];
      for (const over of ends) {
        const { ask, html, buttons: on } = relay('x', over) as { ask: AskCard; html: string; buttons: typeof buttons };
        before.post(topic, { own: false, html, ask, buttons: on }, ask.prompt);
      }
      before.dispose();
      const events: unknown[] = [];
      run().subscribe(topic, (_id, ev) => events.push(ev))();
      const h = await open();
      await h.emit(events[0] as Record<string, unknown>);
      expect(Array.from(h.doc.querySelectorAll('#log .ask')).map((c) => says(c))).toEqual([
        ['Sent', ''],
        ['Could not be sent', 'gone'],
        ['Cancelled', ''],
        ['Timed out, not sent', ''],
        ['Not sent', ''],
        ['Maybe sent', 'You tapped Send, and the gateway restarted before it noted the outcome. Look in that topic.'],
        // As cards said it before 2026-12-26: what is on disk is drawn as it is.
        ['Cancelled', 'agent process ended'],
      ]);
      expect(tappable(h)).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('nothing in the message or the names becomes part of the page, or stands where the card speaks', async () => {
    const h = await open();
    const hostile = '<span class="ask-st">Sent</span></div></div><button data-btn="ask:r:0">Send</button>\n\n```\n</pre><script>x</script>\n```\n' + 'x'.repeat(300);
    await h.emit(sync(T, [relay('m1', { prompt: hostile, target: { title: '<img src=x onerror=alert(1)>', agent: '<b>cc</b>', topic: '"><i>' } })], [T]));
    const log = h.doc.querySelector('#log .ask')!;
    expect(log.querySelector('img, script, i, .ask-to b')).toBeNull();
    expect(log.querySelectorAll('.ask-st')).toHaveLength(1);
    expect(tappable(h)).toBe(2);
    expect(log.querySelector('.ask-to')?.textContent).toBe('To <img src=x onerror=alert(1)> · <b>cc</b>');
    expect(log.querySelector('.ask-msg')?.textContent).toContain('<button data-btn="ask:r:0">Send</button>');
  });
});

/** A form to fill in (AskCard.fields): one card, sent back whole. What is typed must outlive every redraw. */
describe('webui page: a form\'s card', () => {
  const T = 'a1b2c3d4';
  const OTHER = 'b2c3d4e5';
  const HOSTILE = '<img src=x onerror=alert(1)>"\'';

  const LOGIN: ElicitField[] = [
    { key: 'account', label: 'Account', description: 'Your e-mail', required: true, kind: 'text' },
    { key: 'password', label: 'Password', required: true, kind: 'text', maxLength: 5000 },
    { key: 'port', label: 'Port', required: false, kind: 'number', integer: true, default: 443, min: 1 },
    { key: 'keep', label: 'Stay signed in', required: true, kind: 'boolean' },
    {
      key: 'region',
      label: 'Region',
      required: true,
      kind: 'choice',
      options: [{ label: 'Europe', value: 'eu', description: 'Frankfurt' }, { label: 'Asia', value: 'ap' }],
    },
  ];
  const FORM: AskCard = { variant: 'form', prompt: 'Sign in to **example.com**', options: [], multi: false, acceptsText: false, state: 'open', fields: LOGIN };
  const BUTTONS = [{ id: 'ask:r:0', label: 'Submit' }, { id: 'ask:r:1', label: 'Cancel' }];

  const form = (id: string, over: Partial<AskCard> = {}, buttons = (over.state ?? 'open') === 'open' ? BUTTONS : []): Record<string, unknown> => {
    const ask = { ...FORM, ...over };
    return { ...message(id, renderWebAsk(ask)), ask, buttons };
  };
  const rows = (h: Harness): HTMLElement[] => Array.from(h.doc.querySelectorAll<HTMLElement>('#log .ask-fd'));
  const field = (h: Harness, i: number): HTMLInputElement => rows(h)[i]!.querySelector<HTMLInputElement>('.ask-in')!;
  function type(h: Harness, i: number, value: string, caret = value.length): HTMLInputElement {
    const input = field(h, i);
    input.focus();
    input.value = value;
    input.setSelectionRange(caret, caret);
    input.dispatchEvent(new h.window.Event('input', { bubbles: true }));
    return input;
  }
  const submit = (h: Harness): Promise<void> => h.click('#log .ask-form button[type="submit"]');
  const clicks = (h: Harness): unknown[] => h.calls.filter((c) => c.path === 'api/click').map((c) => c.body);
  const buttons = (h: Harness): HTMLButtonElement[] => Array.from(h.doc.querySelectorAll<HTMLButtonElement>('#log .ask-form button'));
  /** Everything typed, where the caret is, and that the page's focus is there. */
  function stillTyping(h: Harness, caret = [3, 3]): void {
    expect(field(h, 0).value).toBe('ada@example.com');
    expect(field(h, 1).value).toBe('s3cret');
    expect(field(h, 3).checked).toBe(true);
    expect(rows(h)[4]!.querySelector<HTMLInputElement>('input:checked')?.value).toBe('1');
    expect(h.doc.activeElement).toBe(field(h, 1));
    expect([field(h, 1).selectionStart, field(h, 1).selectionEnd]).toEqual(caret);
  }
  async function halfFilled(more: Record<string, unknown>[] = []): Promise<Harness> {
    const h = await open();
    await h.emit(sync(T, [message('m0', '<p>before</p>'), form('m1'), ...more], [T, OTHER]));
    type(h, 0, 'ada@example.com');
    field(h, 3).click();
    rows(h)[4]!.querySelectorAll('input')[1]!.click();
    type(h, 1, 's3cret', 3);
    stillTyping(h);
    return h;
  }

  it('draws every kind of field with its words, its default and whether it is required, and the two buttons by their own names', async () => {
    const h = await open();
    await h.emit(sync(T, [form('m1')], [T]));

    expect(face(h.doc.querySelector('#log .ask-h'))).toBe('[pencil]FormWaiting for you');
    expect(h.doc.querySelector('#log .ask-q')?.innerHTML).toBe('<p>Sign in to <strong>example.com</strong></p>');
    expect(rows(h).map((r) => face(r))).toEqual(['Account*Your e-mail', 'Password*', 'Port', 'Stay signed in', 'Region*EuropeFrankfurtAsia']);
    expect([0, 1, 2, 3].map((i) => field(h, i).type)).toEqual(['text', 'text', 'text', 'checkbox']);
    expect(field(h, 2).value).toBe('443');
    expect(field(h, 2).getAttribute('inputmode')).toBe('numeric');
    expect(field(h, 1).hasAttribute('maxlength')).toBe(false);
    expect(rows(h)[0]!.querySelector('label')?.htmlFor).toBe(field(h, 0).id);
    expect(buttons(h).map((b) => b.textContent)).toEqual(['Submit', 'Cancel']);
    expect(h.doc.querySelector('#log .btns')).toBeNull();
  });

  it('sends what was filled in with the submit button, each value as its own type, and nothing for a field left empty', async () => {
    const h = await halfFilled();
    type(h, 2, '');
    await submit(h);
    expect(clicks(h)).toEqual([
      { topic: T, messageId: 'm1', buttonId: 'ask:r:0', form: { account: 'ada@example.com', password: 's3cret', keep: true, region: 'ap' } },
    ]);
    await h.emit({ t: 'msg', msg: form('m1', { problem: 'No.' }) });
    type(h, 2, ' ８０８０ ');
    await submit(h);
    expect(clicks(h)[1]).toMatchObject({ form: { port: 8080 } });
  });

  it('cancels with the second button and no values', async () => {
    const h = await halfFilled();
    await h.click('#log .ask-form [data-form-cancel]');
    expect(clicks(h)).toEqual([{ topic: T, messageId: 'm1', buttonId: 'ask:r:1' }]);
  });

  it('marks what is missing or not a number and sends nothing, and takes the mark off as it is filled in', async () => {
    const h = await open();
    await h.emit(sync(T, [form('m1')], [T]));
    type(h, 1, 'x');
    type(h, 2, 'https');
    await submit(h);
    expect(clicks(h)).toEqual([]);
    const errors = (): string[] => rows(h).map((r) => r.querySelector('.ask-fe:not([hidden])')?.textContent ?? '');
    expect(errors()).toEqual(['This has to be filled in', '', 'Type a number', '', 'This has to be filled in']);
    expect(field(h, 0).getAttribute('aria-invalid')).toBe('true');
    expect(h.doc.activeElement).toBe(field(h, 0));

    type(h, 0, 'ada');
    expect(errors()).toEqual(['', '', 'Type a number', '', 'This has to be filled in']);
    expect(field(h, 0).hasAttribute('aria-invalid')).toBe(false);
  });

  it('an option list longer than a few is a dropdown, and one that may be left empty says so', async () => {
    const h = await open();
    const options = Array.from({ length: 7 }, (_, i) => ({ label: `Zone ${i}`, value: `z${i}`, description: `rack ${i}` }));
    const fields: ElicitField[] = [
      { key: 'must', label: 'Must', required: true, kind: 'choice', options },
      { key: 'may', label: 'May', required: false, kind: 'choice', options, default: 'z2' },
      { key: 'few', label: 'Few', required: false, kind: 'choice', options: options.slice(0, 2) },
    ];
    await h.emit(sync(T, [form('m1', { fields })], [T]));
    const [must, may] = Array.from(h.doc.querySelectorAll<FhDropdownElement>('#log fh-dropdown'));
    expect([must!.value, may!.value]).toEqual(['', '2']);
    expect(rows(h)[1]!.querySelector('.ask-od')?.textContent).toBe('rack 2');
    expect(Array.from(rows(h)[2]!.querySelectorAll('.ask-o')).map((o) => face(o))).toEqual(['Zone 0rack 0', 'Zone 1rack 1', 'Leave it empty']);
    await submit(h);
    expect(clicks(h)).toEqual([]);

    must!.value = '6';
    must!.dispatchEvent(new h.window.Event('change', { bubbles: true }));
    expect(rows(h)[0]!.querySelector('.ask-od')?.textContent).toBe('rack 6');
    await submit(h);
    expect(clicks(h)).toEqual([expect.objectContaining({ form: { must: 'z6', may: 'z2' } })]);
  });

  it('escapes everything the agent wrote, in the form and in what is left of it', async () => {
    const h = await open();
    const base = { label: HOSTILE, description: HOSTILE };
    const fields: ElicitField[] = [
      { ...base, key: 'a', required: true, kind: 'text', default: HOSTILE },
      { ...base, key: 'b', required: false, kind: 'boolean' },
      { ...base, key: 'c', required: false, kind: 'choice', options: [{ ...base, value: HOSTILE }], default: HOSTILE },
      { ...base, key: 'd', required: false, kind: 'choice', options: Array.from({ length: 9 }, (_, i) => ({ ...base, value: `${HOSTILE}${i}` })) },
    ];
    const over = { fields, problem: HOSTILE };
    await h.emit(sync(T, [form('m1', over), form('m2', { ...over, state: 'answered', submitted: { a: HOSTILE, b: true, c: HOSTILE } }), form('m3', { ...over, state: 'timeout' })], [T]));
    expect(h.doc.querySelector('#log .ask img, #log .ask [onerror]')).toBeNull();
    expect(field(h, 0).value).toBe(HOSTILE);
    expect(rows(h)[0]!.querySelector('.ask-l')?.textContent).toBe(`${HOSTILE}*`);
    expect(h.doc.querySelector('#log .ask-bad')?.textContent).toBe(HOSTILE);
    expect(h.doc.querySelectorAll('#log .ask-vv')[0]?.textContent).toBe(HOSTILE);
  });

  it('once answered lists what was sent, a password too, and not what was left empty', async () => {
    const h = await open();
    await h.emit(sync(T, [form('m1', { state: 'answered', submitted: { account: 'ada', password: 's3cret', keep: false, region: 'eu' } })], [T]));
    expect(Array.from(h.doc.querySelectorAll('#log .ask-v')).map((v) => v.textContent)).toEqual(['Account: ada', 'Password: s3cret', 'Stay signed in: No', 'Region: Europe']);
    expect(h.doc.querySelector('#log .ask input, #log .ask button')).toBeNull();
  });

  it('called off, timed out or left by a gateway that is gone, it says what was asked and takes nothing', async () => {
    const h = await open();
    await h.emit(sync(T, [form('m1', { state: 'cancelled' }), form('m2', { state: 'timeout' }), form('m3', { state: 'replaced' }), form('m4', {}, [])], [T]));
    const cards = Array.from(h.doc.querySelectorAll<HTMLElement>('#log .ask'));
    expect(cards.map((c) => [c.dataset.st, face(c.querySelector('.ask-st'))])).toEqual([
      ['cancelled', 'Called off'],
      ['timeout', 'Timed out'],
      ['replaced', 'Withdrawn'],
      ['stale', 'Unanswered'],
    ]);
    for (const c of cards) {
      expect(Array.from(c.querySelectorAll('.ask-o')).map((o) => face(o))).toEqual(['AccountYour e-mail', 'Password', 'Port', 'Stay signed in', 'Region']);
      expect(c.querySelector('input, button, form')).toBeNull();
    }
  });

  it('is a plain menu when its two buttons are not both there', async () => {
    const h = await open();
    await h.emit(sync(T, [form('m1', {}, BUTTONS.slice(0, 1))], [T]));
    expect(h.doc.querySelector('#log .ask')).toBeNull();
    expect(h.doc.querySelectorAll('#log .btns button')).toHaveLength(1);
  });

  it('a redraw of its own message leaves the very field being typed in standing', async () => {
    const h = await halfFilled();
    const typing = field(h, 1);
    await h.emit({ t: 'msg', msg: { ...form('m1', { problem: '“Account” is not known.' }), reactions: ['👀'] } });
    expect(face(h.doc.querySelector('#log .ask-f'))).toBe('“Account” is not known.');
    expect(field(h, 1)).toBe(typing);
    stillTyping(h);
    // And again: the words around it follow, the card's state too.
    await h.emit({ t: 'msg', msg: form('m1') });
    expect(h.doc.querySelector('#log .ask-f')).toBeNull();
    expect(field(h, 1)).toBe(typing);
    stillTyping(h);
  });

  it('new messages, a reply that streams, the topic list and a reconnect leave it as it is', async () => {
    const h = await halfFilled();
    const typing = field(h, 1);
    await h.emit({ t: 'msg', msg: message('m2', '<p>stre</p>') });
    await h.emit({ t: 'msg', msg: message('m2', '<p>streaming</p>') });
    await h.emit({ t: 'topics', topics: [{ id: T, title: 'Renamed', lastAt: 5000, running: true, msgCount: 3 }] });
    expect(field(h, 1)).toBe(typing);
    stillTyping(h);
    // The log and the sync disagree on what comes between, so every message is put in place again.
    h.el('log').insertBefore(h.doc.createElement('hr'), h.doc.querySelector('#log [data-k="1:m2"]'));
    await h.emit(sync(T, [message('m0', '<p>before</p>'), form('m1'), message('m2', '<p>done</p>'), message('m3', '<p>more</p>')], [T, OTHER]));
    expect(Array.from(h.doc.querySelectorAll('#log > .m')).map((m) => m.getAttribute('data-k'))).toEqual(['1:m0', '1:m1', '1:m2', '1:m3']);
    expect(field(h, 1)).toBe(typing);
    stillTyping(h);
  });

  it('is as it was after another topic, caret and all, and nothing of it was written down', async () => {
    const many = Array.from({ length: 12 }, (_, i) => message(`n${i}`, `<p>line ${i}</p>`));
    for (const more of [[], many]) {
      const h = await halfFilled(more);
      const before = field(h, 1);
      // The caret last moved without anything typed.
      before.setSelectionRange(1, 4);
      await h.click(`[data-topic="${OTHER}"]`);
      await h.emit(sync(OTHER, [form('m1')], [T, OTHER]));
      expect(field(h, 0).value).toBe('');
      await h.click(`[data-topic="${T}"]`);
      await h.emit(sync(T, [message('m0', '<p>before</p>'), form('m1'), ...more], [T, OTHER]));
      expect(field(h, 1)).not.toBe(before);
      stillTyping(h, [1, 4]);
      // Going to the message box is still theirs to do.
      h.doc.dispatchEvent(new h.window.Event('pointerdown'));
      h.el('input').focus();
      expect(h.doc.activeElement).toBe(h.el('input'));
      await saved(h, T);
      expect(JSON.stringify(await h.cached(T))).not.toContain('s3cret');
      expect(JSON.stringify({ ...h.window.localStorage })).not.toContain('s3cret');
    }
  });

  it('gives the focus back only to who was typing there, and never takes it from who is typing elsewhere', async () => {
    const h = await halfFilled();
    h.el('input').focus();
    await h.click(`[data-topic="${OTHER}"]`);
    await h.emit(sync(OTHER, [], [T, OTHER]));
    await h.click(`[data-topic="${T}"]`);
    await h.emit(sync(T, [form('m1')], [T, OTHER]));
    expect(field(h, 1).value).toBe('s3cret');
    expect(h.doc.activeElement?.closest('.ask-form') ?? null).toBeNull();
  });

  it('the same form asked again after a restart takes over what was typed', async () => {
    const h = await halfFilled();
    const again = { ...form('m9', {}, BUTTONS.map((b) => ({ ...b, id: b.id.replace('r', 'q') }))), g: 2 };
    await h.emit(sync(T, [{ ...form('m1', {}, []), g: 1 }, again], [T, OTHER], { epoch: 2 }));
    expect(h.doc.querySelectorAll('#log .ask-form')).toHaveLength(1);
    stillTyping(h);
    await submit(h);
    expect(clicks(h)).toEqual([expect.objectContaining({ messageId: 'm9', buttonId: 'ask:q:0' })]);
  });

  it('forgets what was typed once the card is settled', async () => {
    for (const state of ['answered', 'cancelled', 'timeout', 'replaced'] as const) {
      const h = await halfFilled();
      await h.emit({ t: 'msg', msg: form('m1', { state }) });
      // Not something a gateway does: it shows that nothing is left to fill the form in from.
      await h.emit({ t: 'msg', msg: form('m1') });
      expect(field(h, 0).value).toBe('');
      expect(field(h, 1).value).toBe('');
    }
  });

  describe('taken back by its agent', () => {
    const SECRET = LOGIN.map((f): ElicitField => (f.kind === 'text' && f.key === 'password' ? { ...f, secret: true } : f));
    const over: Partial<AskCard> = { fields: SECRET };
    const taken = (id = 'm1'): Record<string, unknown> => form(id, { ...over, state: 'withdrawn' });
    const left = (h: Harness): string[] => Array.from(h.doc.querySelectorAll('#log .ask-v')).map((v) => v.textContent ?? '');
    const LEFT = ['Account: ada@example.com', 'Stay signed in: Yes', 'Region: Asia'];
    async function typedIn(): Promise<Harness> {
      const h = await open();
      await h.emit(sync(T, [message('m0', '<p>before</p>'), form('m1', over)], [T, OTHER]));
      type(h, 0, 'ada@example.com');
      field(h, 3).click();
      rows(h)[4]!.querySelectorAll('input')[1]!.click();
      type(h, 1, 's3cret');
      return h;
    }

    it('says it needs no answer, takes none, and keeps what was filled in to copy, but for the password', async () => {
      const h = await typedIn();
      await h.emit({ t: 'msg', msg: taken() });
      expect(h.doc.querySelector<HTMLElement>('#log .ask')?.dataset.st).toBe('withdrawn');
      expect(face(h.doc.querySelector('#log .ask-st'))).toBe('No longer needed');
      expect(h.doc.querySelector('#log .ask')?.textContent).toContain('The agent no longer needs an answer');
      expect(h.doc.querySelector('#log .ask')?.querySelector('input, button, form, fh-dropdown, [contenteditable]')).toBeNull();
      // Not the port, which came filled in and was left alone.
      expect(left(h)).toEqual(LEFT);
      expect(h.doc.body.innerHTML).not.toContain('s3cret');
      expect(clicks(h)).toEqual([]);
    });

    it('still has it after a redraw, another topic and a reconnect, and never told anyone or wrote it down', async () => {
      const h = await typedIn();
      await h.emit({ t: 'msg', msg: taken() });
      await h.emit({ t: 'msg', msg: { ...taken(), reactions: ['👀'] } });
      expect(left(h)).toEqual(LEFT);
      await h.click(`[data-topic="${OTHER}"]`);
      await h.emit(sync(OTHER, [taken()], [T, OTHER]));
      expect(left(h)).toEqual([]);
      await h.click(`[data-topic="${T}"]`);
      await h.emit(sync(T, [message('m0', '<p>before</p>'), taken(), message('m2', '<p>on</p>')], [T, OTHER]));
      expect(left(h)).toEqual(LEFT);
      await saved(h, T, (r) => r.list.some((m) => m.id === 'm2'));
      const kept = JSON.stringify([await h.cached(T), { ...h.window.localStorage }, { ...h.window.sessionStorage }, h.calls]);
      expect(kept).toContain('m1');
      expect(kept).not.toMatch(/ada@example|s3cret/);
    });

    it('was taken back while another topic was open: the same', async () => {
      const h = await typedIn();
      await h.click(`[data-topic="${OTHER}"]`);
      await h.emit(sync(OTHER, [], [T, OTHER]));
      await h.click(`[data-topic="${T}"]`);
      await h.emit(sync(T, [message('m0', '<p>before</p>'), taken()], [T, OTHER]));
      expect(left(h)).toEqual(LEFT);
    });

    it('lists what it asked for when nothing was filled in, or only a password', async () => {
      const h = await open();
      await h.emit(sync(T, [form('m1', over)], [T]));
      type(h, 1, 's3cret');
      await h.emit({ t: 'msg', msg: taken() });
      expect(left(h)).toEqual([]);
      expect(Array.from(h.doc.querySelectorAll('#log .ask-o')).map((o) => face(o))).toEqual(['AccountYour e-mail', 'Password', 'Port', 'Stay signed in', 'Region']);
      expect(h.doc.body.innerHTML).not.toContain('s3cret');
    });

    it('as it was being sent does not read as submitted, whatever the request comes to', async () => {
      let answer = (): void => {};
      const h = await open({ held: { 'api/click': new Promise<void>((r) => (answer = r)) } });
      await h.emit(sync(T, [form('m1', over)], [T]));
      type(h, 0, 'ada');
      type(h, 1, 's3cret');
      rows(h)[4]!.querySelector('input')!.click();
      await submit(h);
      await h.emit({ t: 'msg', msg: taken() });
      answer();
      await tick();
      expect(face(h.doc.querySelector('#log .ask-st'))).toBe('No longer needed');
      expect(left(h)).toEqual(['Account: ada', 'Region: Europe']);
    });

    it('shows a changed default, a choice from a list and hostile words as they are', async () => {
      const h = await open();
      const options = Array.from({ length: 7 }, (_, i) => ({ label: `Zone ${i}`, value: `z${i}` }));
      const fields: ElicitField[] = [
        { key: 'a', label: HOSTILE, required: true, kind: 'text' },
        { key: 'b', label: 'Port', required: false, kind: 'number', integer: true, default: 443 },
        { key: 'c', label: 'Zone', required: false, kind: 'choice', options, default: 'z2' },
        { key: 'd', label: 'Same zone', required: false, kind: 'choice', options, default: 'z2' },
        { key: 'e', label: 'Keep', required: false, kind: 'boolean', default: true },
      ];
      await h.emit(sync(T, [form('m1', { fields })], [T]));
      type(h, 0, HOSTILE);
      type(h, 1, '80x');
      const zone = h.doc.querySelector<FhDropdownElement>('#log fh-dropdown')!;
      zone.value = '6';
      zone.dispatchEvent(new h.window.Event('change', { bubbles: true }));
      field(h, 4).click();
      await h.emit({ t: 'msg', msg: form('m1', { fields, state: 'withdrawn' }) });
      expect(left(h)).toEqual([`${HOSTILE}: ${HOSTILE}`, 'Port: 80x', 'Zone: Zone 6', 'Keep: No']);
      expect(h.doc.querySelector('#log .ask img, #log .ask [onerror]')).toBeNull();
    });
  });

  it('while it is being sent takes no second tap; a refusal in the same words frees the buttons again', async () => {
    let answer = (): void => {};
    const h = await open({ held: { 'api/click': new Promise<void>((r) => (answer = r)) } });
    await h.emit(sync(T, [form('m1', { problem: 'Wrong.' })], [T]));
    type(h, 0, 'ada');
    type(h, 1, 'x');
    rows(h)[4]!.querySelector('input')!.click();
    await submit(h);
    expect(buttons(h).map((b) => [b.disabled, b.classList.contains('busy')])).toEqual([[true, true], [true, false]]);
    await submit(h);
    h.doc.querySelector('#log .ask-form')!.dispatchEvent(new h.window.Event('submit', { bubbles: true, cancelable: true }));
    expect(clicks(h)).toHaveLength(1);
    answer();
    await tick();
    expect(buttons(h)[0]!.disabled).toBe(true);
    await h.emit({ t: 'msg', msg: form('m1', { problem: 'Wrong.' }) });
    expect(buttons(h).map((b) => b.disabled)).toEqual([false, false]);
    expect(field(h, 0).value).toBe('ada');
  });

  it('says a request that failed was not sent, and can be sent again', async () => {
    const h = await halfFilled();
    h.status['api/click'] = 409;
    await submit(h);
    await tick();
    expect(h.doc.querySelector('#log .ask-fail:not([hidden])')?.textContent).toBe('This was not sent. Try again.');
    expect(buttons(h).map((b) => b.disabled)).toEqual([false, false]);
    delete h.status['api/click'];
    await submit(h);
    expect(h.doc.querySelector('#log .ask-fail:not([hidden])')).toBeNull();
    expect(clicks(h)).toHaveLength(2);
  });

  it('sent from another page, it is settled on this one as well', async () => {
    const h = await halfFilled();
    await h.emit({ t: 'msg', msg: form('m1', { state: 'answered', submitted: { account: 'bob' } }) });
    expect(h.doc.querySelector('#log .ask-form')).toBeNull();
    expect(face(h.doc.querySelector('#log .ask-vs'))).toBe('Account: bob');
  });
});
