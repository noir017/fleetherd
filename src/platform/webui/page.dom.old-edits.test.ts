/** Changes to messages a page has not loaded, driven by the real room: they must never surface at the end. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebuiConfigSchema } from '../../config/platform-schemas.js';
import { WebRoom, type Kept, type TranscriptStore } from './room.js';
import { TopicStore } from './topics.js';
import {
  IDBFactory,
  open,
  readRecord,
  saved,
  tick,
  until,
  within,
  withinAsync,
  type Harness,
  type Stream,
} from './page.dom.test-helpers.js';

const range = (from: number, to: number): string[] =>
  Array.from({ length: to - from + 1 }, (_, i) => `w${from + i}`);

let dir = '';
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webui-old-edits-'));
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** What the daemon keeps on disk, in memory: enough to hand a room to the next run. */
function disk(): TranscriptStore & { kept: Map<string, Kept[]> } {
  const kept = new Map<string, Kept[]>();
  const save = (id: string, list: Kept[]): void => void kept.set(id, structuredClone(list));
  return { kept, load: () => structuredClone(kept), save: async (id, list) => save(id, list), saveNow: save, drop: (id) => void kept.delete(id) };
}

function newRoom(store: TranscriptStore = disk()): WebRoom {
  const instance = { ...WebuiConfigSchema.parse({ type: 'webui', token: 'secret' }), id: 'webui' };
  const room = new WebRoom(instance, new TopicStore(path.join(dir, 'topics.json')));
  room.useTranscripts(store);
  return room;
}

/** `n` messages from the topic's next id on, every fifth the person's own and one a rewind can go back to. */
function fill(room: WebRoom, topic: string, n: number): void {
  for (let i = 1; i <= n; i += 1) {
    const own = i % 5 === 0;
    const msg = room.post(topic, { own, html: `<p>said ${i}</p>` }, `said ${i}`);
    if (own) room.markRewindTurn(topic, msg.id, i / 5);
  }
}

/** What `/clear`, `/new` and `/cd` do to the room, and the line they answer with. */
function clear(room: WebRoom, topic: string): string {
  room.clearRewindTurns(topic);
  return room.post(topic, { own: false, html: '<p>cleared</p>' }, 'cleared').id;
}

/** A page on `topic`, its requests answered by the room and each stream it opens attached as `api/events` would. */
async function page(
  room: WebRoom,
  topic: string,
  opts: { idb?: IDBFactory; held?: Record<string, Promise<void>>; replies?: (p: string) => unknown } = {},
): Promise<Harness> {
  const answer = (p: string): unknown => {
    const given = opts.replies?.(p);
    if (given !== undefined) return given;
    const url = new URL(p, 'http://localhost/');
    const q = url.searchParams;
    const said =
      url.pathname === '/api/messages'
        ? room.messagesPage(q.get('t') ?? '', Number(q.get('before')), Number(q.get('limit')))
        : url.pathname === '/api/topic'
          ? room.snapshot(q.get('t') ?? '', q.get('since') ?? undefined)
          : undefined;
    return said && JSON.parse(JSON.stringify(said));
  };
  const h = await open({
    url: `http://localhost:8787/?t=${topic}`,
    idb: opts.idb ?? new IDBFactory(),
    ...(opts.held ? { held: opts.held } : {}),
    replies: new Proxy({}, { get: (_t, p) => (typeof p === 'string' ? answer(p) : undefined) }),
  });
  const attach = (s: Stream): void => {
    const q = new URL(s.url, 'http://localhost/').searchParams;
    let id = '';
    room.subscribeMany(
      q.getAll('t'),
      (next, _ev, data) => {
        if (s.closed) return;
        id = next || id;
        s.onmessage?.({ data, lastEventId: id });
      },
      q.getAll('last'),
      q.has('tv') ? Number(q.get('tv')) : undefined,
    );
  };
  const push = h.streams.push.bind(h.streams);
  h.streams.push = (...opened: Stream[]): number => {
    for (const s of opened) setTimeout(() => attach(s), 0);
    return push(...opened);
  };
  for (const s of h.streams) attach(s);
  await tick();
  return h;
}

/** The ids on screen, top to bottom, whichever run each was said in. */
const shown = (h: Harness): string[] =>
  Array.from(h.doc.querySelectorAll('#log > .m[data-k]')).map((el) => (el.getAttribute('data-k') ?? '').split(':')[1] ?? '');

const marks = (h: Harness): number => h.doc.querySelectorAll('#log [data-msg-act="rewind"]').length;

const copied = async (h: Harness, topic: string): Promise<unknown[] | undefined> =>
  (await readRecord(h.idb, topic))?.list.map((m) => m.id);

async function older(h: Harness, first: string): Promise<void> {
  while (shown(h)[0] !== first) {
    const before = h.painted();
    await h.click('.older-bar button[data-load-older]');
    await until('an older page', () => h.painted() > before);
  }
}

describe('webui page: a change to a message further back than the page has loaded', () => {
  it('leaves a cleared topic in order, with the receipt alone at the end', async () => {
    const room = newRoom();
    const topic = room.createTopic('long').id;
    fill(room, topic, 100);
    const h = await page(room, topic);
    expect(shown(h)).toEqual(range(41, 100));
    expect(marks(h)).toBe(12);

    clear(room, topic);
    await tick();
    expect(shown(h)).toEqual(range(41, 101));
    expect(marks(h)).toBe(0);
    await saved(h, topic, (r) => r.list.at(-1)?.id === 'w101');
    expect(await copied(h, topic)).toEqual(range(41, 101));

    // Read back, each stands once where it was said, as it is since the clear.
    await older(h, 'w1');
    expect(shown(h)).toEqual(range(1, 101));
    expect(marks(h)).toBe(0);

    await saved(h, topic, (r) => r.list.length === 101);
    const again = await page(room, topic, { idb: h.idb! });
    await within('the copy is painted', 1000, () => again.painted() > 0);
    expect(shown(again)).toEqual(range(1, 101));
    expect(marks(again)).toBe(0);
    room.dispose();
  });

  it('keeps the copy of a topic cleared in another window in order, followed or not', async () => {
    const room = newRoom();
    const here = room.createTopic('here').id;
    const busy = room.createTopic('busy').id;
    fill(room, busy, 100);
    room.post(here, { own: false, html: '<p>here</p>' }, 'here');
    room.setTyping(busy, true);
    const h = await page(room, here);
    await within('the stream follows the busy topic', 4000, () =>
      new URL(h.live().url, 'http://localhost/').searchParams.getAll('t').includes(busy),
    );
    await tick();
    const streams = h.streams.length;

    clear(room, busy);
    room.setTyping(busy, false);
    await withinAsync('the copy is written', 2000, async () => (await copied(h, busy))?.at(-1) === 'w102');
    expect(await copied(h, busy)).toEqual([...range(41, 100), 'w102']);

    await h.click(`[data-topic="${busy}"]`);
    expect(h.streams.length).toBe(streams);
    expect(shown(h)).toEqual([...range(41, 100), 'w102']);
    await older(h, 'w1');
    expect(shown(h)).toEqual([...range(1, 100), 'w102']);
    expect(marks(h)).toBe(0);
    room.dispose();
  });

  it('is in order when the topic was cleared while no page was open', async () => {
    const room = newRoom();
    const topic = room.createTopic('long').id;
    fill(room, topic, 100);
    const first = await page(room, topic);
    await saved(first, topic);
    first.live().closed = true;

    clear(room, topic);
    const h = await page(room, topic, { idb: first.idb! });
    await within('it is caught up', 1000, () => shown(h).at(-1) === 'w101');
    expect(new URL(h.live().url, 'http://localhost/').searchParams.has('last')).toBe(true);
    expect(shown(h)).toEqual(range(41, 101));
    expect(marks(h)).toBe(0);
    room.dispose();
  });

  it('takes the mark off what it holds above the window when the clear itself was too long ago to replay', async () => {
    const room = newRoom();
    const topic = room.createTopic('long').id;
    fill(room, topic, 100);
    const first = await page(room, topic);
    await saved(first, topic);
    first.live().closed = true;

    const busy = (): void => {
      for (let i = 0; i < 160; i += 1) for (const on of [true, false]) room.react(topic, 'w100', '👀', on);
    };
    // Nothing cleared: a mark above the window is still one to go back to.
    fill(room, topic, 5);
    busy();
    const kept = await page(room, topic, { idb: first.idb! });
    await within('it is synced', 1000, () => shown(kept).at(-1) === 'w105');
    expect(shown(kept)).toEqual(range(41, 105));
    expect(marks(kept)).toBe(13);
    await saved(kept, topic, (r) => r.list.at(-1)?.id === 'w105');
    kept.live().closed = true;

    clear(room, topic);
    for (let i = 0; i < 9; i += 1) room.post(topic, { own: false, html: '<p>after</p>' }, 'after');
    busy();
    const h = await page(room, topic, { idb: kept.idb! });
    await within('it is synced', 1000, () => shown(h).at(-1) === 'w115');
    expect(shown(h)).toEqual(range(41, 115));
    expect(marks(h)).toBe(0);
    room.dispose();
  });

  it('holds for every change that takes the same way, not only a clear', async () => {
    const room = newRoom();
    const topic = room.createTopic('long').id;
    fill(room, topic, 2);
    room.post(topic, { own: false, html: '<p>card</p>', kind: 'subagent', series: 'call-1' }, 'card');
    fill(room, topic, 97);
    const h = await page(room, topic);
    expect(shown(h)).toEqual(range(41, 100));

    room.attachTurnChanges(topic, { turn: 1, files: 1, additions: 1, deletions: 0 }, 'w1');
    room.revise(topic, 'w2', 'said later', []);
    const ended = { id: 'a', kind: 'agent', title: 'sub', toolCallId: 'call-1', status: 'completed', startedAt: 1, lastAt: 2, endedAt: 2 };
    room.setBackgroundTasks(topic, { tasks: [], settled: [ended] } as unknown as Parameters<WebRoom['setBackgroundTasks']>[1]);
    // One on screen is changed where it stands; a new one flushes whatever edit was held.
    room.revise(topic, 'w50', 'changed on screen', []);
    room.post(topic, { own: false, html: '<p>next</p>' }, 'next');
    await tick();
    expect(shown(h)).toEqual(range(41, 101));
    expect(h.doc.querySelector('#log > .m[data-k$=":w50"]')?.textContent).toContain('changed on screen');

    await older(h, 'w1');
    expect(shown(h)).toEqual(range(1, 101));
    expect(h.doc.querySelector('#log > .m[data-k$=":w2"]')?.textContent).toContain('said later');
    room.dispose();
  });

  it('shows a change that came while the page holding the message was on its way', async () => {
    const room = newRoom();
    const topic = room.createTopic('long').id;
    fill(room, topic, 100);
    let answered = (): void => {};
    const url = `api/messages?t=${topic}&before=41&limit=50`;
    const stale = JSON.parse(JSON.stringify(room.messagesPage(topic, 41, 50))) as unknown;
    const h = await page(room, topic, {
      held: { [url]: new Promise<void>((r) => (answered = r)) },
      // Read by the daemon before the change, and slower on the link than the event about it.
      replies: (p) => (p === url ? stale : undefined),
    });
    await h.click('.older-bar button[data-load-older]');
    clear(room, topic);
    await tick();
    expect(shown(h)).toEqual(range(41, 101));
    answered();
    await until('the older page', () => h.painted() === 101);
    expect(shown(h)).toEqual(range(1, 101));
    expect(marks(h)).toBe(0);
    room.dispose();
  });

  it('still shows a queued message whose id is older than what is on screen, and one from another window', async () => {
    const room = newRoom();
    const topic = room.createTopic('long').id;
    fill(room, topic, 100);
    room.onMessage((m) => {
      if (m.content !== 'queued') return;
      room.setPendingQueue(topic, [{ id: m.messageId, content: m.content, at: 1, canSendNow: true, reason: 'turn' }]);
    });
    const h = await page(room, topic);
    room.submit({ topic, text: 'queued', nonce: 'n-1' });
    for (let i = 0; i < 3; i += 1) room.post(topic, { own: false, html: '<p>meanwhile</p>' }, 'meanwhile');
    room.markPendingDelivered(topic, ['w101']);
    room.submit({ topic, text: 'from another window', nonce: 'n-2' });
    clear(room, topic);
    await tick();
    expect(shown(h)).toEqual([...range(41, 100), 'w102', 'w103', 'w104', 'w101', 'w105', 'w106']);
    room.dispose();
  });
});

describe('webui page: a copy an older page left out of order', () => {
  const nextRun = async (from: WebRoom, store: TranscriptStore): Promise<WebRoom> => {
    from.dispose();
    // The run is the millisecond it started in.
    await new Promise((r) => setTimeout(r, 5));
    return newRoom(store);
  };

  /** A topic of 100 said over two runs of the daemon, cleared in the second, and the daemon restarted once more. */
  async function restarted(): Promise<{ room: WebRoom; topic: string; was: Record<string, unknown>[]; run: number; next: number }> {
    const store = disk();
    const first = newRoom(store);
    const topic = first.createTopic('long').id;
    fill(first, topic, 30);
    const second = await nextRun(first, store);
    fill(second, topic, 70);
    const run = second.snapshot(topic)!.epoch;
    const said = second.messagesPage(topic, 1000, 100)!.messages;
    clear(second, topic);
    const was = [...said, second.snapshot(topic)!.messages.at(-1)!].map((m) => ({ ...m, _g: m.g ?? run }));
    const room = await nextRun(second, store);
    return { room, topic, was, run, next: room.snapshot(topic)!.epoch };
  }

  function put(topic: string, list: unknown[], meta: Record<string, unknown>): Promise<IDBFactory> {
    const idb = new IDBFactory();
    return new Promise((resolve) => {
      const rq = idb.open('aa_cache', 1);
      rq.onupgradeneeded = () => rq.result.createObjectStore('topics', { keyPath: 'topic' }).createIndex('at', 'at');
      rq.onsuccess = () => {
        const t = rq.result.transaction('topics', 'readwrite');
        t.objectStore('topics').put({ topic, at: 1, json: JSON.stringify(list), ...meta });
        t.oncomplete = () => {
          rq.result.close();
          resolve(idb);
        };
      };
    });
  }

  const strays = [5, 10, 15, 20, 25, 30, 35, 40];
  /** Where such a page left them: at the end; above the window, once it had synced again; and with the rest paged in around them. */
  const pages: Array<[string, (n: (i: number) => unknown) => unknown[], Record<string, unknown>]> = [
    ['at the end', (n) => [...Array.from({ length: 60 }, (_, i) => n(41 + i)), ...strays.map(n), n(101)], { hasMore: true, oldestSeq: 41 }],
    ['above the window', (n) => [...strays.map(n), ...Array.from({ length: 60 }, (_, i) => n(42 + i))], { hasMore: true, oldestSeq: 42 }],
    [
      'at the end, everything loaded',
      (n) => [
        ...Array.from({ length: 100 }, (_, i) => i + 1).filter((i) => !strays.includes(i)).map(n),
        ...strays.map(n),
        n(101),
      ],
      { oldestSeq: 1 },
    ],
  ];

  for (const [where, list, meta] of pages) {
    for (const seen of ['the run that ended', 'the run since the restart'] as const) {
      it(`opens in order and pages in order: strays ${where}, saved in ${seen}`, async () => {
        const { room, topic, was, run, next } = await restarted();
        const epoch = seen === 'the run that ended' ? run : next;
        const last = seen === 'the run that ended' ? `${topic}.${run.toString(36)}.121` : room.snapshot(topic)!.last;
        const idb = await put(topic, list((i) => was[i - 1]), { ...meta, epoch, last });
        const orders: string[] = [];
        const h = await page(room, topic, { idb });
        const look = (): void => void orders.push(shown(h).join());
        new h.window.MutationObserver(look).observe(h.el('log'), { childList: true });
        look();
        await within('it is caught up', 1000, () => shown(h).at(-1) === 'w101' && !h.waiting());
        await tick();
        look();
        const sorted = (s: string): boolean => {
          const ids = s ? s.split(',').map((id) => Number(id.slice(1))) : [];
          return ids.every((id, i) => i === 0 || id > ids[i - 1]!);
        };
        expect(orders.filter((s) => !sorted(s))).toEqual([]);
        expect(shown(h).slice(-60)).toEqual(range(42, 101));
        expect(shown(h)).toEqual(range(Number(shown(h)[0]!.slice(1)), 101));
        await older(h, 'w1');
        expect(shown(h)).toEqual(range(1, 101));
        expect(marks(h)).toBe(0);
        room.dispose();
      });
    }
  }
});
