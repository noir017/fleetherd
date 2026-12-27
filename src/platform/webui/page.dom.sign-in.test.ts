/**
 * @vitest-environment node
 *
 * A sign-in that runs out under an open page. The stream was admitted when it was opened and stays
 * up, so the page hears of it from a request answered 401: the gate has to come up for that as it
 * does for a refused stream, with everything typed still there behind it.
 */
import { describe, expect, it } from 'vitest';

import { type Harness, message, open, sync, tick, until, within } from './page.dom.test-helpers.js';

const T = 'a1b2c3d4';
const OTHER = 'b2c3d4e5';

const asked = (h: Harness): number => h.calls.filter((c) => c.path === 'api/push').length;
const gateIsUp = (h: Harness): boolean => !h.el('gate').hidden && !h.el('login').hidden && h.el('workbench-root').hidden;
const input = (h: Harness): HTMLTextAreaElement => h.el('input') as HTMLTextAreaElement;

/** What each request answers once the session is gone. */
function expire(h: Harness, ...paths: string[]): void {
  for (const path of ['api/push', ...paths]) h.status[path] = 401;
}

function restore(h: Harness): void {
  for (const path of Object.keys(h.status)) delete h.status[path];
}

async function signIn(h: Harness): Promise<void> {
  (h.el('secret') as HTMLInputElement).value = 'open-sesame';
  h.el('gate').dispatchEvent(new h.window.Event('submit', { cancelable: true, bubbles: true }));
  await tick();
}

async function send(h: Harness, text: string): Promise<void> {
  input(h).value = text;
  await h.click('#composer button[type="submit"]');
}

/** Every time the gate went from hidden to shown. */
function countGates(h: Harness): () => number {
  let shown = 0;
  let up = gateIsUp(h);
  const look = (): void => {
    const now = !h.el('gate').hidden;
    if (now && !up) shown += 1;
    up = now;
  };
  const observer = new h.window.MutationObserver(look);
  observer.observe(h.el('gate'), { attributes: true });
  return () => shown;
}

async function page(opts: Parameters<typeof open>[0] = {}): Promise<Harness> {
  const h = await open(opts);
  await h.emit(sync(T, [message('m1', '<p>hello</p>')], [T, OTHER]));
  expect(gateIsUp(h)).toBe(false);
  return h;
}

describe('webui page: a sign-in that ran out under an open page', () => {
  it('shows the gate for a message answered 401, and delivers it once after signing in', async () => {
    const h = await page();
    const gates = countGates(h);
    const stream = h.live();
    expire(h, 'api/send', 'api/login');
    await send(h, 'worth not losing');
    await until('the gate is up', () => gateIsUp(h));
    expect(stream.closed).toBe(true);

    // The wrong token is said in the gate, and does not bring it up again.
    await signIn(h);
    await until('the refusal is said', () => h.el('err').textContent !== '');
    expect(gateIsUp(h)).toBe(true);

    restore(h);
    const before = h.streams.length;
    await signIn(h);
    await until('a stream of its own', () => h.streams.length > before);
    await until('the page is back', () => !h.el('workbench-root').hidden);
    expect(h.el('gate').hidden).toBe(true);
    await h.emit(sync(T, [message('m1', '<p>hello</p>')], [T, OTHER]));
    expect(new URL(h.window.location.href).searchParams.get('t')).toBe(T);
    expect(h.doc.querySelector('.m.failed')?.textContent).toContain('worth not losing');

    await h.click('[data-retry]');
    await until('it is taken', () => h.doc.querySelector('.m.failed') === null);
    const sends = h.calls.filter((c) => c.path === 'api/send');
    expect(sends).toHaveLength(2);
    expect(sends[1]?.body.nonce).toBe(sends[0]?.body.nonce);
    expect(gates()).toBe(1);
  });

  it('leaves what is typed in the message box where it was', async () => {
    const h = await page();
    const box = input(h);
    box.value = 'half a thought';
    expire(h, 'api/topics/star');
    await star(h, OTHER);
    await until('the gate is up', () => gateIsUp(h));
    restore(h);
    await signIn(h);
    await until('the page is back', () => !h.el('workbench-root').hidden);
    expect(input(h)).toBe(box);
    expect(box.value).toBe('half a thought');
  });

  it('hears a request made without the api client too: an older page of the transcript', async () => {
    const h = await open({ url: `http://localhost:8787/?t=${T}` });
    const older = `api/messages?t=${T}&before=5&limit=50`;
    const log = h.el('log');
    Object.defineProperty(log, 'clientHeight', { value: 300, configurable: true });
    Object.defineProperty(log, 'scrollHeight', { value: 3000, configurable: true });
    await h.emit(sync(T, [message('m1', '<p>hello</p>')], [T], { hasMore: true, oldestSeq: 5, totalCount: 9 }));
    expire(h, older);
    log.scrollTop = 100;
    log.dispatchEvent(new h.window.Event('scroll'));
    await until('it is asked for', () => h.calls.some((c) => c.path === older));
    await until('the gate is up', () => gateIsUp(h));
  });

  it('comes up once for several refused together, and asks once whether the session is gone', async () => {
    const h = await page();
    const gates = countGates(h);
    const before = asked(h);
    expire(h, 'api/send', 'api/topics/star');
    void star(h, OTHER);
    void send(h, 'one');
    await send(h, 'two');
    await until('the gate is up', () => gateIsUp(h));
    for (let i = 0; i < 20; i++) await tick();
    expect(asked(h) - before).toBe(1);
    expect(gates()).toBe(1);
  });

  it('does not come back for a 401 that arrives after signing in again', async () => {
    let answer = (): void => {};
    const held = new Promise<void>((resolve) => (answer = resolve));
    const h = await page({ held: { 'api/topics/star': held } });
    const gates = countGates(h);
    expire(h, 'api/send', 'api/topics/star');
    await star(h, OTHER);
    await send(h, 'first to be refused');
    await until('the gate is up', () => gateIsUp(h));
    // The star's 401 was decided before the sign-in, and is still on its way.
    delete h.status['api/push'];
    await signIn(h);
    await until('the page is back', () => !h.el('workbench-root').hidden);
    const before = asked(h);
    answer();
    await until('the late 401 is looked into', () => asked(h) > before);
    for (let i = 0; i < 20; i++) await tick();
    expect(gateIsUp(h)).toBe(false);
    expect(gates()).toBe(1);
  });

  it('comes up when the daemon answered 401 and then nothing more: the 401 stands', async () => {
    const h = await page({ hang: ['api/push'] });
    h.status['api/send'] = 401;
    await send(h, 'on a bad line');
    // The check gives up after 3 s.
    await until('it was asked', () => asked(h) > 0);
    await new Promise((r) => setTimeout(r, 3200));
    expect(gateIsUp(h)).toBe(true);
  });

  it('is not shown for any other failure, and nobody is asked', async () => {
    for (const code of [400, 403, 404, 409, 429, 500, 502]) {
      const h = await page();
      const before = asked(h);
      h.status['api/send'] = code;
      h.status['api/topics/star'] = code;
      void star(h, OTHER);
      await send(h, `answered ${code}`);
      // A 5xx is tried twice more, 700 ms apart.
      await within('the failure is drawn', 4000, () => h.doc.querySelector('.m.failed') !== null);
      expect(gateIsUp(h), String(code)).toBe(false);
      expect(asked(h), String(code)).toBe(before);
    }
  });

  it('is not shown when the network is down', async () => {
    const h = await page();
    const real = h.window.fetch;
    (h.window as unknown as { fetch: unknown }).fetch = () => Promise.reject(new TypeError('Failed to fetch'));
    await send(h, 'no line at all');
    await within('the failure is drawn', 4000, () => h.doc.querySelector('.m.failed') !== null);
    (h.window as unknown as { fetch: unknown }).fetch = real;
    expect(gateIsUp(h)).toBe(false);
  });

  it('is not shown for a 401 of somebody else’s while the session is good', async () => {
    // A plugin's own route may answer 401 for reasons of its own.
    const h = await page();
    const before = asked(h);
    h.status['api/send'] = 401;
    await send(h, 'refused, but signed in');
    await until('it is looked into', () => asked(h) > before);
    for (let i = 0; i < 20; i++) await tick();
    expect(gateIsUp(h)).toBe(false);
    expect(h.live().closed).toBe(false);
  });

  it('is the reload button under SSO', async () => {
    const h = await page({ password: false });
    expire(h, 'api/send');
    await send(h, 'under sso');
    await until('the gate is up', () => gateIsUp(h));
    expect(h.doc.getElementById('secret')).toBeNull();
  });
});

describe('webui page: initial boot before the stream opens', () => {
  it('keeps the login gate hidden and unfocused while connecting, then opens the workbench', async () => {
    for (const password of [true, false]) {
      const h = await open({ password, holdStream: true });
      expect(h.el('gate').hidden).toBe(true);
      expect(h.el('login').hidden).toBe(true);
      expect(h.el('workbench-root').hidden).toBe(true);
      if (password) expect(h.doc.activeElement).not.toBe(h.el('secret'));
      const boot = h.el('boot-status');
      expect(boot.hidden).toBe(false);
      expect(boot.textContent?.trim()).not.toBe('');

      const s = h.live();
      s.readyState = 1;
      s.onopen?.();
      await tick();
      expect(boot.hidden).toBe(true);
      expect(h.el('gate').hidden).toBe(true);
      expect(h.el('workbench-root').hidden).toBe(false);
    }
  });

  it('reveals the login gate and focuses #secret when the initial stream is refused with 401', async () => {
    for (const password of [true, false]) {
      const h = await open({ password, holdStream: true, status: { 'api/push': 401 } });
      expect(h.el('gate').hidden).toBe(true);
      const s = h.live();
      s.readyState = 2;
      s.onerror?.();
      await until('the gate is up', () => gateIsUp(h));
      expect(h.el('boot-status').hidden).toBe(true);
      if (password) {
        expect(h.doc.activeElement).toBe(h.el('secret'));
      } else {
        expect(h.doc.getElementById('secret')).toBeNull();
      }
    }
  });

  it('shows a reconnecting status instead of a blank page when the gateway is unreachable on load', async () => {
    const h = await open({ holdStream: true, status: { 'api/push': 502 } });
    const boot = h.el('boot-status');
    expect(boot.hidden).toBe(false);
    const s = h.live();
    s.readyState = 2;
    s.onerror?.();
    await until('reconnecting status is shown', () => boot.dataset.state === 'reconnecting');
    expect(boot.hidden).toBe(false);
    expect(boot.textContent?.trim()).not.toBe('');
    expect(h.el('gate').hidden).toBe(true);
    expect(h.el('workbench-root').hidden).toBe(true);

    // Once a retry stream opens, the boot status gives way to the workbench.
    const before = h.streams.length;
    await within('a retry stream', 2500, () => h.streams.length > before);
    const next = h.live();
    next.readyState = 1;
    next.onopen?.();
    await tick();
    expect(boot.hidden).toBe(true);
    expect(h.el('workbench-root').hidden).toBe(false);
  });
});

async function star(h: Harness, id: string): Promise<void> {
  await h.click(`#topics .topic-item[data-topic="${id}"] .topic-more`);
  const item = [...h.doc.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent?.trim() === 'Star');
  if (!item) throw new Error('no Star in the menu');
  item.click();
  await tick();
}
