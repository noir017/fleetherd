import { describe, expect, it } from 'vitest';
import {
  IDBFactory,
  delivered,
  message,
  open,
  readRecord,
  sync,
  tick,
  within,
  withinAsync,
  type Harness,
} from './page.dom.test-helpers.js';

const A = 'a1b2c3d4';
const B = 'b2c3d4e5';
const C = 'c3d4e5f6';

function topicsOf(h: Harness, url: string): string[] {
  return new URL(url, 'http://localhost/').searchParams.getAll('t');
}

function lastsOf(url: string): string[] {
  return new URL(url, 'http://localhost/').searchParams.getAll('last');
}

/** A page on A, with B mid-turn in another topic and a snapshot of B for the prefetch to find. */
async function followingB(idb = new IDBFactory()): Promise<Harness> {
  const now = Date.now();
  const h = await open({
    url: `http://localhost:8787/?t=${A}`,
    idb,
    replies: {
      [`api/topic?t=${B}`]: {
        topic: B,
        epoch: 1,
        last: `${B}.1.5`,
        lastAt: now,
        messages: [message('w1', '<p>question for B</p>', true)],
      },
    },
  });
  await delivered(
    h,
    sync(A, [message('w9', '<p>here in A</p>')], [A, B, C], {
      topics: [
        { id: A, title: 'here', lastAt: now - 1000, running: false },
        { id: B, title: 'busy', lastAt: now, running: true, last: `${B}.1.5` },
        { id: C, title: 'idle', lastAt: 1000, running: false },
      ],
    }),
    `${A}.1.1`,
  );
  // The prefetch fetches B once (no copy of this run), and the stream follows it from that copy.
  await within('the stream follows B', 4000, () => topicsOf(h, h.live().url).includes(B));
  return h;
}

describe('webui page: topics the stream follows with no pane', () => {
  it('follows a running topic from its fetched copy, keeps that copy current, and enters it without a new stream', async () => {
    const h = await followingB();
    const url = h.live().url;
    expect(topicsOf(h, url)).toEqual([A, B]);
    expect(lastsOf(url)).toEqual([`${A}.1.1`, `${B}.1.5`]);
    expect(h.calls.filter((c) => c.path.startsWith('api/topic')).map((c) => c.path)).toEqual([`api/topic?t=${B}`]);

    await delivered(h, { t: 'msg', topic: B, msg: message('w2', '<p>live in B</p>') }, `${B}.1.6`);
    await h.emit({ t: 'status', topic: B, status: { agent: 'beta', model: 'model-b' } });
    await h.emit({
      t: 'pending',
      topic: B,
      items: [{ id: 'q1', content: 'queued for B', at: 1000, canSendNow: true, reason: 'turn' }],
    });
    await delivered(h, { t: 'msg', topic: B, msg: message('w2', '<p>live in B, more</p>') }, `${B}.1.7`);

    // Nothing of B reaches the pane showing A.
    expect(h.el('log').textContent).toContain('here in A');
    expect(h.el('log').textContent).not.toContain('live in B');

    // Mid-turn, the copy is held in memory; the end of the turn writes it.
    await delivered(h, { t: 'typing', topic: B, on: false }, `${B}.1.8`);
    await withinAsync('the copy is written at the end of the turn', 2000, async () => {
      return (await readRecord(h.idb, B))?.last === `${B}.1.8`;
    });
    const rec = await readRecord(h.idb, B);
    expect(rec?.list.map((m) => m.html)).toEqual(['<p>question for B</p>', '<p>live in B, more</p>']);

    const streams = h.streams.length;
    await h.click(`[data-topic="${B}"]`);
    await tick();
    expect(h.streams.length).toBe(streams);
    expect(h.live().closed).toBe(false);
    expect(h.el('log').textContent).toContain('question for B');
    expect(h.el('log').textContent).toContain('live in B, more');
    expect(h.el('log').textContent).not.toContain('here in A');
    expect(h.doc.querySelector('.wb-topic-status')?.textContent).toContain('model-b');
    expect(h.doc.querySelector('.wb-topic-pending-queue')?.textContent).toContain('queued for B');
    expect(h.skeletons()).toBe(0);

    // A is now the one followed with no pane: its events go to its copy, and back is just as quick.
    await delivered(h, { t: 'msg', topic: A, msg: message('w10', '<p>later in A</p>') }, `${A}.1.2`);
    expect(h.el('log').textContent).not.toContain('later in A');
    await h.click(`[data-topic="${A}"]`);
    await tick();
    expect(h.streams.length).toBe(streams);
    expect(h.el('log').textContent).toContain('here in A');
    expect(h.el('log').textContent).toContain('later in A');
  });

  it('never writes the pane\'s transcript under a followed topic, and never lets its sync take the pane', async () => {
    const h = await followingB();
    await delivered(h, { t: 'msg', topic: B, msg: message('w2', '<p>live in B</p>') }, `${B}.1.6`);
    // Its backlog no longer reaching the copy, the daemon hands B over whole: it becomes B's copy.
    await delivered(
      h,
      sync(B, [message('w1', '<p>question for B</p>', true), message('w3', '<p>B, whole</p>')], [A, B, C]),
      `${B}.1.30`,
    );
    expect(h.el('log').textContent).toContain('here in A');
    expect(h.el('log').textContent).not.toContain('B, whole');
    expect(new URL(h.window.location.href).searchParams.get('t')).toBe(A);

    Object.defineProperty(h.doc, 'visibilityState', { value: 'hidden', configurable: true });
    h.doc.dispatchEvent(new h.window.Event('visibilitychange'));
    await withinAsync('the hidden page writes what it holds', 2000, async () => {
      return (await readRecord(h.idb, B))?.last === `${B}.1.30`;
    });
    const rec = await readRecord(h.idb, B);
    expect(rec?.list.map((m) => m.html)).toEqual(['<p>question for B</p>', '<p>B, whole</p>']);
    expect(JSON.stringify(rec?.list)).not.toContain('here in A');
  });

  it('enters an empty followed topic through a sync, which alone carries its choice of agents', async () => {
    const now = Date.now();
    const h = await open({
      url: `http://localhost:8787/?t=${A}`,
      replies: {
        [`api/topic?t=${C}`]: { topic: C, epoch: 1, last: `${C}.1.0`, lastAt: now, messages: [] },
      },
    });
    await delivered(
      h,
      sync(A, [message('w9', '<p>here in A</p>')], [A, C], {
        topics: [
          { id: A, title: 'here', lastAt: now - 1000, running: false },
          { id: C, title: 'new', lastAt: now, running: false, last: `${C}.1.0` },
        ],
      }),
      `${A}.1.1`,
    );
    await within('the stream follows C', 5000, () => topicsOf(h, h.live().url).includes(C));
    const streams = h.streams.length;
    await h.click(`[data-topic="${C}"]`);
    await within('C is entered on a stream of its own asking for a sync', 1000, () => {
      if (h.streams.length === streams) return false;
      const url = h.live().url;
      return topicsOf(h, url)[0] === C && !lastsOf(url).some((l) => l.startsWith(`${C}.`));
    });
  });

  it('reopens from the copy when an event arrives past a gap, rather than claim a point it never reached', async () => {
    const h = await followingB();
    const streams = h.streams.length;
    await delivered(h, { t: 'msg', topic: B, msg: message('w4', '<p>after a gap</p>') }, `${B}.1.9`);
    await within('the stream reopens', 1000, () => h.streams.length > streams);
    expect(lastsOf(h.live().url)).toContain(`${B}.1.5`);
  });

  it('follows only the panes\' topics across a restart until the new run is heard from', async () => {
    const h = await followingB();
    const streams = h.streams.length;
    await h.emit({ t: 'bye' });
    await within('the stream reconnects', 3000, () => h.streams.length > streams);
    expect(topicsOf(h, h.live().url)).toEqual([A]);
  });
});
