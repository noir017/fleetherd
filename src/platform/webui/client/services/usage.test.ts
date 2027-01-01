// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { UsageBatchSchema, type UsageBatch } from '../../usage.js';
import { LiftClick } from '../base/lift-click.js';
import { CommandRegistry } from './commands.js';
import { createApiClient, setRequestListener } from './api.js';
import { noteUsage, TypedSearch } from './usage-event.js';
import { describePress, postUsage, requestName, UsageRecorder } from './usage.js';

const A = 'a1b2c3d4';
const B = 'b2c3d4e5';
let sent: UsageBatch[] = [];
let views: string[] = [];
let recorder: UsageRecorder;
let visibility = 'visible';
/** How the next batches end; `undefined` leaves one hanging until `settle` is called. */
let arrives: boolean | undefined = true;
let settle: (ok: boolean) => void = () => {};
const MIN = 60_000;

const events = (kind?: string) => {
  recorder.arrivals.drop();
  recorder.flush();
  return sent.flatMap((b) => b.events).filter((e) => !kind || e.kind === kind);
};
const setVisible = (v: 'visible' | 'hidden'): void => {
  visibility = v;
  document.dispatchEvent(new Event('visibilitychange'));
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'performance', 'Date'] });
  sent = [];
  views = [];
  visibility = 'visible';
  arrives = true;
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
  recorder = new UsageRecorder({
    doc: document,
    win: window,
    send: (b) => {
      sent.push(JSON.parse(JSON.stringify(b)) as UsageBatch);
      return arrives === undefined ? new Promise((r) => (settle = r)) : Promise.resolve(arrives);
    },
    topic: () => A,
    device: () => 'desktop',
    views: () => views,
    known: () => ({ version: '1.0.0', commands: ['topics.new'], views: ['topics'] }),
    trustedOnly: false,
  });
});
afterEach(() => {
  recorder.dispose();
  setRequestListener(undefined);
  document.body.innerHTML = '';
  // Everything a test made the page send is something the gateway takes.
  for (const b of sent) expect(UsageBatchSchema.safeParse(b).error?.message).toBeUndefined();
  vi.useRealTimers();
});

describe('which button a click was on', () => {
  const press = (html: string, at = '#x'): string | undefined => {
    document.body.innerHTML = html;
    const p = describePress(document.querySelector(at));
    return p && `${p.area} ${p.name}`;
  };

  it('is told by class and attribute name, never by a value or the text', () => {
    expect(press('<aside class="wb-sidebar"><button class="fh-btn fb-filter is-active"><i id="x"></i>Secret</button></aside>')).toBe('sidebar fb-filter');
    expect(press('<button class="fh-files-hit-row" data-files-hit="/home/me/secret.txt" title="secret" id="x">secret.txt</button>')).toBe('page fh-files-hit-row:files-hit');
    expect(press('<div class="wb-topic" data-topic="a1b2c3d4"><b id="x">Secret</b></div>')).toBe('page wb-topic:topic');
  });

  it('keeps the value of an attribute that holds one of the page’s own words, when it is a word', () => {
    expect(press('<nav class="wb-activity-bar"><button id="x" class="wb-activity-item is-active" data-activity-id="history"></button></nav>')).toBe('activity-bar wb-activity-item:activity-id:history');
    expect(press('<div role="menu"><button id="x" role="menuitem" class="fh-menu-item" data-menu-id="root:/srv/secret"></button></div>')).toBe('menu fh-menu-item:menu-id');
  });

  it('is nothing for text and margins', () => {
    expect(press('<p id="x">words</p>')).toBeUndefined();
    expect(describePress(null)).toBeUndefined();
    expect(describePress(document)).toBeUndefined();
  });

  it('drops a request’s query and whatever names one thing', () => {
    expect(requestName('/api/history/search?q=secret')).toBe('api/history/search');
    expect(requestName('api/gateway-plugins/iteration/Ab12/settings')).toBe('api/gateway-plugins/iteration/:id');
    expect(requestName('api/plugins/notes/secret')).toBe('api/plugins');
    expect(requestName('f/0123abcd')).toBeUndefined();
  });
});

describe('the recorder', () => {
  it('hears a click whatever stops it on the way, except the one a long press leaves behind', () => {
    document.body.innerHTML = '<button class="stopper" id="x"></button>';
    const x = document.getElementById('x')!;
    x.addEventListener('click', (ev) => ev.stopImmediatePropagation());
    x.click();
    const lift = new LiftClick(document);
    lift.arm();
    x.click();
    lift.dispose();
    expect(events('click')).toMatchObject([{ name: 'stopper', topic: A }]);
  });

  it('sends every 5 minutes and as the page is hidden, the newest 200 at most', async () => {
    recorder.arrivals.drop();
    for (let i = 0; i < 250; i++) noteUsage({ kind: 'send', ok: true, ms: i });
    await vi.advanceTimersByTimeAsync(5 * MIN - 1);
    expect(sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent.map((b) => [b.events.length, b.events[0]!.ms, b.events.at(-1)!.ms])).toEqual([[200, 50, 249]]);
    noteUsage({ kind: 'send', ok: true });
    setVisible('hidden');
    expect(sent[1]!.events.map((e) => e.op ?? e.kind)).toEqual(['send', 'hide']);
  });

  it('says once that the page was left, in the one batch that gets out, and when it came back', async () => {
    recorder.arrivals.drop();
    arrives = undefined;
    noteUsage({ kind: 'send', ok: true });
    window.dispatchEvent(new Event('pagehide'));
    setVisible('hidden');
    expect(sent.map((b) => b.events.map((e) => e.op ?? e.kind))).toEqual([['send', 'hide']]);
    arrives = true;
    settle(true);
    await vi.advanceTimersByTimeAsync(2_000);
    setVisible('visible');
    window.dispatchEvent(new Event('pageshow'));
    expect(events('page').map((e) => [e.op, e.ms])).toEqual([['hide', undefined], ['show', 2_000]]);
  });

  it('never has two batches on their way, and keeps what happens meanwhile for the next', async () => {
    recorder.arrivals.drop();
    arrives = undefined;
    noteUsage({ kind: 'send', ok: true, ms: 1 });
    recorder.flush();
    noteUsage({ kind: 'send', ok: true, ms: 2 });
    recorder.flush();
    await vi.advanceTimersByTimeAsync(20 * MIN);
    expect(sent).toHaveLength(1);
    arrives = true;
    settle(true);
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(sent.map((b) => b.events.map((e) => e.ms))).toEqual([[1], [2]]);
  });

  it('leaves the network alone for 10 minutes after a batch that did not arrive, hidden or not', async () => {
    recorder.arrivals.drop();
    arrives = false;
    noteUsage({ kind: 'send', ok: true });
    recorder.flush();
    await vi.advanceTimersByTimeAsync(0);
    arrives = true;
    noteUsage({ kind: 'send', ok: true });
    setVisible('hidden');
    await vi.advanceTimersByTimeAsync(10 * MIN - 1);
    expect(sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toHaveLength(2);
  });

  it('waits for a message on its way, and for a topic, but not for one that never comes', async () => {
    recorder.arrivals.drop();
    const ended = recorder.requested('api/send', 1);
    noteUsage({ kind: 'pick', name: 'topics', n: 1 });
    recorder.flush();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sent).toHaveLength(0);
    ended(200, 5);
    recorder.arrivals.begin(B);
    await vi.advanceTimersByTimeAsync(50_000);
    expect(sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sent).toHaveLength(1);
  });

  it('says what the page has once it has arrived, and not before the page has settled', async () => {
    const batch = async (): Promise<void> => {
      noteUsage({ kind: 'pick', name: 'topics', n: 1 });
      recorder.flush();
      await vi.advanceTimersByTimeAsync(0);
    };
    recorder.arrivals.drop();
    await batch();
    await vi.advanceTimersByTimeAsync(30_000);
    arrives = false;
    await batch();
    arrives = true;
    await vi.advanceTimersByTimeAsync(11 * MIN);
    await batch();
    await batch();
    expect(sent.map((b) => Boolean(b.known))).toEqual([false, true, true, false]);
  });

  it('times a switch to the first thing to read and to up to date', () => {
    recorder.arrivals.drop();
    recorder.arrivals.begin(B);
    vi.advanceTimersByTime(100);
    recorder.arrivals.seen(B);
    vi.advanceTimersByTime(400);
    recorder.arrivals.current(B);
    vi.advanceTimersByTime(50);
    const [e] = events('switch');
    expect(e).toMatchObject({ topic: B, ok: true });
    expect(e!.first).toBeGreaterThanOrEqual(100);
    expect(e!.first).toBeLessThan(150);
    expect(e!.ms).toBeGreaterThanOrEqual(500);
    expect(e!.ms).toBeLessThan(550);
  });

  it('keeps quick switches apart, and marks the ones left before they arrived', () => {
    recorder.arrivals.drop();
    recorder.arrivals.begin(A);
    vi.advanceTimersByTime(100);
    recorder.arrivals.begin(B);
    recorder.arrivals.current(A);
    vi.advanceTimersByTime(100);
    recorder.arrivals.current(B);
    vi.advanceTimersByTime(50);
    expect(events('switch').map((e) => [e.topic, e.ok])).toEqual([[A, false], [B, true]]);
  });

  it('does not time a switch the page was hidden during', () => {
    recorder.arrivals.begin(B);
    setVisible('hidden');
    setVisible('visible');
    recorder.arrivals.current(B);
    vi.advanceTimersByTime(50);
    expect(events('switch')).toEqual([]);
  });

  it('times a view only while the page is on show', async () => {
    views = ['topics', 'editor:topic'];
    recorder.syncViews();
    vi.advanceTimersByTime(1_000);
    setVisible('hidden');
    vi.advanceTimersByTime(60_000);
    setVisible('visible');
    vi.advanceTimersByTime(500);
    views = ['editor:topic'];
    recorder.syncViews();
    recorder.syncViews();
    await vi.advanceTimersByTimeAsync(0);
    expect(events('view').map((e) => [e.op, e.name, e.ms])).toEqual([
      ['open', 'topics', undefined],
      ['open', 'editor:topic', undefined],
      ['close', 'topics', 1_500],
    ]);
  });

  it('keeps a command, and the error it ends in still reaches whoever ran it', async () => {
    const commands = new CommandRegistry();
    recorder.watchCommands(commands);
    commands.register('files.openFile', () => 1);
    commands.register('files.fail', () => Promise.reject(new Error('secret')));
    await expect(commands.execute('files.openFile', { path: '/secret' })).resolves.toBe(1);
    await expect(commands.execute('files.fail')).rejects.toThrow('secret');
    const kept = events('command');
    expect(kept.map((e) => [e.name, e.ok])).toEqual([['files.openFile', true], ['files.fail', false]]);
    expect(JSON.stringify(sent)).not.toContain('secret');
  });

  it('keeps only requests that failed or were slow, each try on its own', async () => {
    setRequestListener((...r) => recorder.requested(...r));
    const answers = [500, 200, 200];
    const api = createApiClient({
      retryDelayMs: 0,
      fetchFn: async () => {
        if (answers.length === 1) vi.advanceTimersByTime(1_200);
        return { ok: answers[0]! < 400, status: answers.shift()! } as Response;
      },
    });
    const posted = api.post('api/send', {}, 2);
    await vi.advanceTimersByTimeAsync(10);
    await posted;
    await api.get('api/git/log?t=secret');
    const off = createApiClient({ fetchFn: () => Promise.reject(new DOMException('', 'AbortError')) });
    await expect(off.get('api/files/list')).rejects.toThrow();
    expect(events('request').map((e) => [e.name, e.status, e.ok, e.n])).toEqual([['api/send', 500, false, 1], ['api/git/log', 200, true, 1]]);
  });

  it('never sends a time the gateway would refuse the whole batch for', () => {
    noteUsage({ kind: 'switch', ms: 9 * 86_400_000, first: 8 * 86_400_000 });
    noteUsage({ kind: 'page', op: 'show', ms: -5 });
    expect(events().map((e) => e.ms)).toEqual([7 * 86_400_000, 0]);
  });

  it('does not call a page that is not signed in a failure', () => {
    recorder.requested('api/push', 1)(401, 5);
    expect(events('request')).toEqual([]);
  });

  it('keeps the kind of a page error and its place, not what it says', () => {
    window.dispatchEvent(new ErrorEvent('error', { error: new TypeError('secret'), filename: 'https://x/assets/app-1.js?secret', lineno: 3, colno: 9 }));
    window.dispatchEvent(new ErrorEvent('error', { message: 'ResizeObserver loop' }));
    expect(events('page').filter((e) => e.op === 'error')).toMatchObject([{ name: 'TypeError', area: 'app-1.js:3:9', ok: false }]);
    expect(JSON.stringify(sent)).not.toContain('secret');
  });

  it('counts a typed search once it pauses, or as one of its results is opened', () => {
    let results = 9;
    const search = new TypedSearch('topics', () => results);
    for (const q of ['s', 'se', 'sec']) search.typed(q);
    results = 2;
    vi.advanceTimersByTime(1_000);
    search.picked(1);
    search.typed('secr');
    search.picked(2);
    search.typed('');
    search.picked(3);
    vi.advanceTimersByTime(5_000);
    expect(events().filter((e) => e.name === 'topics').map((e) => [e.kind, e.n])).toEqual([['search', 2], ['pick', 1], ['search', 2], ['pick', 2]]);
  });

  it('gives a batch up after 10 seconds, and a failed one never throws', async () => {
    const batch: UsageBatch = { page: 'p', device: 'phone', now: 1, events: [] };
    let signal: AbortSignal | undefined;
    vi.stubGlobal('fetch', (_: string, init: RequestInit) => {
      signal = init.signal!;
      return new Promise((_ok, no) => signal!.addEventListener('abort', () => no(new DOMException('', 'AbortError'))));
    });
    const posted = postUsage(batch);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(signal!.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(posted).resolves.toBe(false);
    vi.stubGlobal('fetch', async () => ({ ok: false, status: 404 }));
    await expect(postUsage(batch)).resolves.toBe(false);
    vi.unstubAllGlobals();
  });
});
