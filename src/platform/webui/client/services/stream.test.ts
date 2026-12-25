import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  type EventSourceLike,
  applyTopicRows,
  buildEventsUrl,
  createStreamClient,
} from './stream.js';

class FakeEventSource implements EventSourceLike {
  readyState = 0;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onopen: ((ev: globalThis.Event) => void) | null = null;
  onerror: ((ev: globalThis.Event) => void) | null = null;
  closed = false;
  readonly url: string;
  private readonly _listeners = new Map<string, EventListener[]>();

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(type: string, listener: EventListener): void {
    const list = this._listeners.get(type) ?? [];
    list.push(listener);
    this._listeners.set(type, list);
  }

  emitOpen(): void {
    this.readyState = 1;
    this.onopen?.(new Event('open'));
  }

  emitMessage(data: unknown, lastEventId = ''): void {
    this.onmessage?.({ data: JSON.stringify(data), lastEventId } as MessageEvent);
  }

  emitError(readyState = 2): void {
    this.readyState = readyState;
    this.onerror?.(new Event('error'));
  }

  close(): void {
    this.readyState = 2;
    this.closed = true;
  }
}

afterEach(() => {
  vi.useRealTimers();
});

describe('services/stream', () => {
  it('buildEventsUrl constructs relative api/events URLs', () => {
    expect(buildEventsUrl({})).toBe('api/events');
    expect(buildEventsUrl({ topic: 'a1' })).toBe('api/events?t=a1');
    expect(buildEventsUrl({ topic: 'a1', last: 'a1.1.5', tv: 42 })).toBe(
      'api/events?t=a1&last=a1.1.5&tv=42',
    );
    expect(buildEventsUrl({ topic: 'a1', tv: 42 })).toBe('api/events?t=a1');
  });

  it('applyTopicRows merges updated rows, drops gone rows, and sorts or honours order', () => {
    const initial = [
      { id: 'a', lastAt: 100 },
      { id: 'b', lastAt: 200 },
      { id: 'c', lastAt: 150 },
    ];
    const updated = applyTopicRows(initial, {
      gone: ['c'],
      rows: [
        { id: 'a', lastAt: 300 },
        { id: 'd', lastAt: 250 },
      ],
    });
    expect(updated.map((t) => t.id)).toEqual(['a', 'd', 'b']);

    const ordered = applyTopicRows(updated, { order: ['b', 'a'] });
    expect(ordered.map((t) => t.id)).toEqual(['b', 'a']);
  });

  it('connects, tracks lastEventId, handles bye backoff reconnect, and checks auth on 401', async () => {
    vi.useFakeTimers();
    const sources: FakeEventSource[] = [];
    const events: string[] = [];
    const onOpen = vi.fn();
    const onRestarting = vi.fn();
    const onReconnecting = vi.fn();
    const onAuthExpired = vi.fn();
    let authStatus = 200;

    const client = createStreamClient({
      getTopic: () => 't1',
      isLoggedOut: () => false,
      getBuild: () => 'build-1',
      onOpen,
      onRestarting,
      onReconnecting,
      onAuthExpired,
      createEventSource: (url) => {
        const es = new FakeEventSource(url);
        sources.push(es);
        return es;
      },
      fetchFn: vi.fn(async () => new Response('', { status: authStatus })),
    });
    client.onEvent((ev) => events.push(ev.t));

    client.connect();
    expect(sources[0]?.url).toBe('api/events?t=t1');
    sources[0]?.emitOpen();
    expect(onOpen).toHaveBeenCalledWith({ quiet: false });
    expect(client.isOpen()).toBe(true);

    sources[0]?.emitMessage({ t: 'msg', msg: { id: 'w1' } }, 't1.r1.1');
    expect(client.getLastEventId()).toBe('t1.r1.1');
    expect(events).toEqual(['msg']);

    sources[0]?.emitMessage({ t: 'bye' });
    expect(sources[0]?.closed).toBe(true);
    expect(onRestarting).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1000);
    expect(sources).toHaveLength(2);
    expect(sources[1]?.url).toBe('api/events?t=t1&last=t1.r1.1');

    authStatus = 401;
    sources[1]?.emitError(2);
    await vi.runAllTicks();
    await Promise.resolve();
    expect(onAuthExpired).toHaveBeenCalledTimes(1);
    expect(onReconnecting).not.toHaveBeenCalled();

    client.dispose();
  });

  it('counts a sign-in check nobody answered as the caller says', async () => {
    const answers: Array<() => Promise<Response>> = [
      () => Promise.reject(new TypeError('Failed to fetch')),
      async () => new Response('', { status: 502 }),
      async () => new Response('', { status: 401 }),
    ];
    const got: boolean[][] = [];
    for (const answer of answers) {
      const client = createStreamClient({
        getTopic: () => 't1',
        isLoggedOut: () => false,
        getBuild: () => 'build-1',
        fetchFn: vi.fn(answer),
      });
      got.push([await client.signedIn(), await client.signedIn(false)]);
      client.dispose();
    }
    expect(got).toEqual([[true, false], [true, true], [false, false]]);
  });

  it('checkBuild notifies when ETag differs from current build', async () => {
    const onBuildOutdated = vi.fn();
    const client = createStreamClient({
      getTopic: () => 't1',
      isLoggedOut: () => false,
      getBuild: () => 'old-hash',
      onBuildOutdated,
      createEventSource: (url) => new FakeEventSource(url),
      fetchFn: vi.fn(async () => new Response(null, { status: 200, headers: { ETag: '"new-hash"' } })),
    });

    client.checkBuild();
    await Promise.resolve();
    await Promise.resolve();
    expect(onBuildOutdated).toHaveBeenCalledTimes(1);
    client.dispose();
  });

  it('builds multiplexed URLs and tracks per-topic lastEventId across reconnects', () => {
    expect(buildEventsUrl({ topics: ['a1', 'b2'], lasts: ['a1.r.2', 'b2.r.5'], tv: 9 })).toBe(
      'api/events?t=a1&t=b2&last=a1.r.2&last=b2.r.5&tv=9',
    );
    const sources: FakeEventSource[] = [];
    let topics = ['a1', 'b2'];
    const client = createStreamClient({
      getTopic: () => topics[0] || '',
      getTopics: () => topics,
      isLoggedOut: () => false,
      getBuild: () => 'v1',
      createEventSource: (url) => {
        const es = new FakeEventSource(url);
        sources.push(es);
        return es;
      },
    });
    client.connect();
    expect(sources[0]?.url).toBe('api/events?t=a1&t=b2');
    sources[0]!.emitMessage({ t: 'msg', topic: 'a1' }, 'a1.r.4');
    sources[0]!.emitMessage({ t: 'msg', topic: 'b2' }, 'b2.r.7');
    expect(client.getLastEventId('a1')).toBe('a1.r.4');
    expect(client.getLastEventId('b2')).toBe('b2.r.7');

    client.setTopicsVersion(12);
    client.connect(true, true);
    expect(sources[1]?.url).toBe('api/events?t=a1&t=b2&last=a1.r.4&last=b2.r.7&tv=12');

    topics = ['a1'];
    client.connect(true, true);
    expect(sources[2]?.url).toBe('api/events?t=a1&last=a1.r.4&tv=12');
    client.dispose();
  });

  it('says where the stream stood before the event being handled, from the point it was opened at', () => {
    const streams: FakeEventSource[] = [];
    const client = createStreamClient({
      getTopic: () => 'a1',
      getTopics: () => ['a1', 'b2'],
      isLoggedOut: () => false,
      getBuild: () => 'b1',
      createEventSource: (url) => {
        const es = new FakeEventSource(url);
        streams.push(es);
        return es;
      },
    });
    const before: string[] = [];
    client.onEvent(() => before.push(client.eventBefore('b2')));
    client.setLastEventId('b2.1.5', 'b2');
    client.connect(true);
    streams[0]!.emitOpen();

    // A folded replay skips numbers; the event after it follows the one before all the same.
    streams[0]!.emitMessage({ t: 'msg' }, 'b2.1.9');
    streams[0]!.emitMessage({ t: 'msg' }, 'a1.1.2');
    streams[0]!.emitMessage({ t: 'typing' }, 'b2.1.10');
    // No id of its own: a browser repeats the last one.
    streams[0]!.emitMessage({ t: 'status' }, 'b2.1.10');
    expect(before).toEqual(['b2.1.5', 'b2.1.5', 'b2.1.9', 'b2.1.9']);

    // The page moving its resume point is not the stream moving; opening another from it is.
    client.setLastEventId('b2.1.7', 'b2');
    streams[0]!.emitMessage({ t: 'msg' }, 'b2.1.11');
    client.setLastEventId('b2.1.7', 'b2');
    client.retarget(true);
    streams[1]!.emitMessage({ t: 'msg' }, 'b2.1.11');
    expect(before.slice(4)).toEqual(['b2.1.10', 'b2.1.7']);
    client.dispose();
  });

  it('follows other topics without a word to the page while the stream is up, and speaks once one fails', () => {
    const sources: FakeEventSource[] = [];
    let topics = ['a1'];
    const said: string[] = [];
    const client = createStreamClient({
      getTopic: () => topics[0] || '',
      getTopics: () => topics,
      isLoggedOut: () => false,
      getBuild: () => 'v1',
      onBeforeConnect: () => said.push('connecting'),
      onOpen: ({ quiet }) => said.push(quiet ? 'open quietly' : 'open'),
      onReconnecting: () => said.push('reconnecting'),
      createEventSource: (url) => {
        const es = new FakeEventSource(url);
        sources.push(es);
        return es;
      },
    });
    client.connect();
    sources[0]!.emitOpen();
    expect(said).toEqual(['connecting', 'open']);

    topics = ['b2'];
    client.retarget();
    expect(sources[0]!.closed).toBe(true);
    expect(sources[1]?.url).toBe('api/events?t=b2');
    sources[1]!.emitOpen();
    expect(said).toEqual(['connecting', 'open']);

    // A drop is the page's to know about, and so is the stream coming back.
    vi.useFakeTimers();
    topics = ['c3'];
    client.retarget();
    sources[2]!.emitError(0);
    vi.advanceTimersByTime(1000);
    sources[3]!.emitOpen();
    expect(said).toEqual(['connecting', 'open', 'reconnecting', 'connecting', 'open quietly']);

    // Down already: it connects as a quiet reconnect would.
    sources[3]!.close();
    client.retarget(true);
    expect(said.at(-1)).toBe('connecting');
    client.dispose();
  });

  describe('a stream that does not open', () => {
    const page = (): { doc: Document; win: Window; setVisible: (v: boolean) => void } => {
      const doc = new EventTarget() as EventTarget & { visibilityState: string };
      doc.visibilityState = 'visible';
      const setVisible = (v: boolean): void => {
        doc.visibilityState = v ? 'visible' : 'hidden';
        doc.dispatchEvent(new Event('visibilitychange'));
      };
      return { doc: doc as unknown as Document, win: new EventTarget() as unknown as Window, setVisible };
    };

    const setup = (extra: { fetchFn?: typeof fetch; signedInTimeoutMs?: number } = {}) => {
      let now = 1_000_000;
      const sources: FakeEventSource[] = [];
      const onReconnecting = vi.fn();
      const client = createStreamClient({
        getTopic: () => 't1',
        isLoggedOut: () => false,
        getBuild: () => 'v1',
        now: () => now,
        onReconnecting,
        createEventSource: (url) => {
          const es = new FakeEventSource(url);
          sources.push(es);
          return es;
        },
        fetchFn: extra.fetchFn ?? vi.fn(async () => new Response('', { status: 200 })),
        ...(extra.signedInTimeoutMs ? { signedInTimeoutMs: extra.signedInTimeoutMs } : {}),
      });
      const live = (): FakeEventSource => sources[sources.length - 1]!;
      const tick = (ms: number): void => {
        now += ms;
        vi.advanceTimersByTime(ms);
      };
      return { client, sources, live, tick, onReconnecting, advanceClock: (ms: number) => (now += ms), nowAt: () => now };
    };

    it('gives up on an attempt that neither opens nor fails, and waits longer each time', () => {
      vi.useFakeTimers();
      const { client, sources, live, tick } = setup();
      client.connect();
      live().emitMessage({ t: 'sync' }, 't1.r.3');
      tick(3999);
      expect(sources).toHaveLength(1);
      tick(1);
      expect(sources[0]!.closed).toBe(true);
      expect(sources).toHaveLength(2);
      expect(live().url).toBe('api/events?t=t1&last=t1.r.3');
      tick(7999);
      expect(sources).toHaveLength(2);
      tick(1);
      expect(sources).toHaveLength(3);
      tick(16000);
      tick(30000);
      tick(30000);
      expect(sources).toHaveLength(6);

      // Once one opens, the wait starts from the beginning again for the next drop.
      live().emitOpen();
      tick(60000);
      expect(sources).toHaveLength(6);
      live().emitError(0);
      tick(4000);
      expect(sources).toHaveLength(7);
      client.dispose();
    });

    it('reopens a dropped stream itself, from the resume points it holds now rather than its URL\'s', () => {
      vi.useFakeTimers();
      const sources: FakeEventSource[] = [];
      const onReconnecting = vi.fn();
      const client = createStreamClient({
        getTopic: () => 'a1',
        getTopics: () => ['a1', 'b2'],
        isLoggedOut: () => false,
        getBuild: () => 'v1',
        onReconnecting,
        createEventSource: (url) => {
          const es = new FakeEventSource(url);
          sources.push(es);
          return es;
        },
      });
      client.setLastEventId('a1.r.3', 'a1');
      client.setLastEventId('b2.r.7', 'b2');
      client.connect(true);
      sources[0]!.emitOpen();
      sources[0]!.emitMessage({ t: 'msg', topic: 'b2' }, 'b2.r.8');
      sources[0]!.emitMessage({ t: 'msg', topic: 'a1' }, 'a1.r.4');
      // A drop the browser would retry on its own, with the URL above and only `a1.r.4` in its header.
      sources[0]!.emitError(0);
      expect(sources[0]!.closed).toBe(true);
      expect(onReconnecting).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(999);
      expect(sources).toHaveLength(1);
      vi.advanceTimersByTime(1);
      expect(sources[1]?.url).toBe('api/events?t=a1&t=b2&last=a1.r.4&last=b2.r.8');
      // Another drop before it opens waits longer.
      sources[1]!.emitError(0);
      vi.advanceTimersByTime(1999);
      expect(sources).toHaveLength(2);
      vi.advanceTimersByTime(1);
      expect(sources).toHaveLength(3);
      client.dispose();
    });

    it('starts the page\'s own topic afresh without dropping the others\' resume points', () => {
      const sources: FakeEventSource[] = [];
      const client = createStreamClient({
        getTopic: () => 'a1',
        getTopics: () => ['a1', 'b2', 'c3'],
        isLoggedOut: () => false,
        getBuild: () => 'v1',
        createEventSource: (url) => {
          const es = new FakeEventSource(url);
          sources.push(es);
          return es;
        },
      });
      client.setLastEventId('a1.r.3', 'a1');
      client.setLastEventId('b2.r.7', 'b2');
      client.setLastEventId('c3.r.1', 'c3');
      client.connect(false);
      expect(sources[0]?.url).toBe('api/events?t=a1&t=b2&t=c3&last=b2.r.7&last=c3.r.1');
      expect(client.getLastEventId('a1')).toBe('');
      expect(client.getLastEventId('b2')).toBe('b2.r.7');
      client.dispose();
    });

    it('leaves an attempt that a refusal ended to the backoff, not to the open wait', async () => {
      vi.useFakeTimers();
      const { client, sources, live, tick } = setup();
      client.connect();
      live().emitError(2);
      await vi.advanceTimersByTimeAsync(0);
      tick(999);
      expect(sources).toHaveLength(1);
      tick(1);
      expect(sources).toHaveLength(2);
      client.dispose();
    });

    it('parks instead of retrying when the wait runs out behind a hidden page', () => {
      vi.useFakeTimers();
      const { client, sources, tick } = setup();
      const p = page();
      client.attachWindowEvents(p.doc, p.win);
      client.connect();
      p.setVisible(false);
      tick(4000);
      expect(sources).toHaveLength(1);
      expect(sources[0]!.closed).toBe(true);
      expect(client.isParked()).toBe(true);
      p.setVisible(true);
      expect(sources).toHaveLength(2);
      client.dispose();
    });

    it('tells the daemon how a return to the page went, until a stream opens', () => {
      vi.useFakeTimers();
      const { client, live, tick, advanceClock, nowAt } = setup();
      const p = page();
      client.attachWindowEvents(p.doc, p.win);
      client.connect();
      live().emitOpen();
      live().emitMessage({ t: 'msg' }, 't1.r.5');
      p.setVisible(false);
      // Frozen in the background: no timer ran, only the clock moved.
      advanceClock(300_000);
      p.setVisible(true);
      expect(live().url).toBe(`api/events?t=t1&last=t1.r.5&back=300000.1.0.${nowAt()}`);
      tick(4000);
      expect(live().url).toBe(`api/events?t=t1&last=t1.r.5&back=300000.2.4000.${nowAt()}`);
      live().emitOpen();
      // A later reconnect that is not a return carries nothing.
      client.connect(true, true);
      expect(live().url).toBe('api/events?t=t1&last=t1.r.5');
      client.dispose();
    });

    it('does not let a session check stuck on a dead connection hold the retry', async () => {
      const fetchFn = vi.fn(
        (_input: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
          }),
      ) as unknown as typeof fetch;
      const { client, sources, live } = setup({ fetchFn, signedInTimeoutMs: 20 });
      client.connect();
      live().emitError(2);
      await new Promise((r) => setTimeout(r, 1200));
      expect(sources).toHaveLength(2);
      client.dispose();
    });
  });
});
