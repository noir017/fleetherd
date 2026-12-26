// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Disposable } from '../../../base/lifecycle.js';
import { setLocale } from '../../../i18n/index.js';
import { askFormHtml, settledFormHtml } from './ask-form-markup.js';
import { type AskFormDrafts, createAskForms, TAKEN_MS } from './ask-form.js';
import type { AskCard, TranscriptMessage } from './types.js';

const ASK: AskCard = {
  variant: 'form',
  prompt: 'Sign in',
  options: [],
  multi: false,
  acceptsText: false,
  state: 'open',
  fields: [{ key: 'name', label: 'Name', required: true, kind: 'text' }],
};
const MESSAGE: TranscriptMessage = { id: 'w1', html: '<p>Sign in</p>', at: 1, ask: ASK, buttons: [{ id: 'ask:r:0', label: 'Submit' }, { id: 'ask:r:1', label: 'Cancel' }] };
const KEY = '1:w1';

let attached: Disposable | undefined;
function setup() {
  document.body.innerHTML = `<div id="log"><div data-k="${KEY}"></div></div>`;
  const log = document.getElementById('log')!;
  const el = log.firstElementChild as HTMLElement;
  const drafts: AskFormDrafts = new Map();
  const answers: Array<(ok: boolean) => void> = [];
  const post = vi.fn((_path: string, _body: unknown) => new Promise<Response>((resolve) => answers.push((ok) => resolve({ ok, status: ok ? 202 : 409 } as Response))));
  const forms = createAskForms({ log, drafts, getTopic: () => 't1', getMessage: (key) => (key === KEY ? MESSAGE : undefined), post });
  attached = forms.attach(document);
  const paint = (): void => {
    forms.draw(el, KEY, `<div class="ask" data-st="open">${askFormHtml(MESSAGE, ASK)}</div>`);
    forms.painted(KEY, MESSAGE, false);
  };
  paint();
  const input = log.querySelector('input')!;
  input.value = 'ada';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  const submit = log.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  const settle = async (ok: boolean): Promise<void> => {
    answers.shift()!(ok);
    await vi.advanceTimersByTimeAsync(0);
  };
  return { log, drafts, forms, paint, post, submit, settle };
}

beforeEach(() => {
  setLocale('en');
  vi.useFakeTimers();
});
afterEach(() => {
  attached?.dispose();
  vi.useRealTimers();
});

describe('a form being sent', () => {
  it('waits for the card to change, and not for ever', async () => {
    const h = setup();
    h.submit.click();
    expect(h.post).toHaveBeenCalledWith('api/click', { topic: 't1', messageId: 'w1', buttonId: 'ask:r:0', form: { name: 'ada' } }, 1, expect.any(Number));
    await h.settle(true);
    await vi.advanceTimersByTimeAsync(TAKEN_MS - 100);
    expect(h.submit.disabled).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    expect(h.submit.disabled).toBe(false);
    expect(h.log.querySelector<HTMLElement>('.ask-fail')!.hidden).toBe(true);
  });

  it('is free at once when the card came again before the request was answered', async () => {
    const h = setup();
    h.submit.click();
    h.paint();
    expect(h.submit.disabled).toBe(true);
    await h.settle(true);
    expect(h.submit.disabled).toBe(false);
  });

  it('an old request running out does not free the one after it', async () => {
    const h = setup();
    h.submit.click();
    await h.settle(true);
    h.paint();
    await vi.advanceTimersByTimeAsync(TAKEN_MS - 100);
    h.submit.click();
    await vi.advanceTimersByTimeAsync(200);
    expect(h.submit.disabled).toBe(true);
  });

  it('forgets what was typed when the card is settled, and takes it over when its gateway is gone', () => {
    const h = setup();
    expect(h.drafts.size).toBe(1);
    h.forms.painted(KEY, MESSAGE, true);
    expect([...h.drafts.values()][0]).toMatchObject({ orphan: true, raw: ['ada'] });
    h.forms.painted(KEY, { ...MESSAGE, ask: { ...ASK, state: 'answered' } }, true);
    expect(h.drafts.size).toBe(0);
  });
});

describe('a form its agent took back', () => {
  it('has its password dropped from memory too, and its draft is no other form’s', () => {
    const h = setup();
    const id = [...h.drafts.keys()][0]!;
    const [draft] = h.drafts.values();
    draft!.raw = ['ada', 'hunter2'];
    draft!.orphan = true;
    const fields: AskCard['fields'] = [...ASK.fields!, { key: 'pass', label: 'Pass', required: false, kind: 'text', secret: true }];
    h.forms.painted(KEY, { ...MESSAGE, buttons: [], ask: { ...ASK, fields, state: 'withdrawn' } }, false);
    expect([...h.drafts.keys()]).toEqual([id]);
    expect(h.drafts.get(id)).toMatchObject({ raw: ['ada', ''], orphan: false, at: undefined, sending: undefined });
  });
});

describe('a settled form', () => {
  it('lists only what was sent, by its own names even where an object has them already', () => {
    const fields: AskCard['fields'] = ['toString', 'constructor', '__proto__'].map((key) => ({ key, label: key, required: false, kind: 'text' }));
    const host = document.createElement('div');
    host.innerHTML = settledFormHtml({ ...ASK, fields, submitted: { toString: 'x' } as unknown as AskCard['submitted'] }, true);
    expect(Array.from(host.querySelectorAll('.ask-v')).map((v) => v.textContent)).toEqual(['toString: x']);
  });
});
