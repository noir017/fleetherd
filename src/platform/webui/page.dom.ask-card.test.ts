import { describe, expect, it } from 'vitest';
import type { AskCard } from '../../types.js';
import { renderWebAsk } from '../web-markdown.js';
import { face, message, open, sync, type Harness } from './page.dom.test-helpers.js';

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

  it('a question left open by a gateway that is gone reads as unanswered, with nothing to tap', async () => {
    const h = await open();
    await h.emit(sync(T, [asked('m1', QUESTION, [])], [T]));
    expect(card(h)?.dataset.st).toBe('stale');
    expect(face(h.doc.querySelector('#log .ask-st'))).toBe('Unanswered');
    expect(options(h)).toEqual(['AppleCrisp', 'Pear']);
    expect(h.doc.querySelectorAll('#log .ask button[data-btn]')).toHaveLength(0);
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
