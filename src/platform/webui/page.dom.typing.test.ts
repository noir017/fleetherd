import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebuiConfigSchema } from '../../config/platform-schemas.js';
import { WebRoom } from './room.js';
import { TopicStore } from './topics.js';
import { message, open, sync, tick, within, type Harness, type Stream } from './page.dom.test-helpers.js';

const A = 'a1b2c3d4';
const B = 'b2c3d4e5';

const RUNNING = { typing: true, dot: true, row: true };
const RESTING = { typing: false, dot: false, row: false };

function editorOf(h: Harness, topic: string): HTMLElement {
  const el = h.doc.querySelector<HTMLElement>(`.wb-topic-editor[data-topic-id="${topic}"]`);
  if (!el) throw new Error(`no editor shows ${topic}`);
  return el;
}

/** What the page says of one topic, in the three places it says it: above the composer, beside the title, in the list. */
function says(h: Harness, topic: string): { typing: boolean; dot: boolean; row: boolean } {
  const editor = editorOf(h, topic);
  return {
    typing: !editor.querySelector<HTMLElement>('.wb-topic-typing')!.hidden,
    dot: editor.querySelector('.wb-topic-dot .is-pulsing') !== null,
    row: h.doc.querySelector(`#topics .topic-item[data-topic="${topic}"]`)?.classList.contains('running') ?? false,
  };
}

function rows(running: Record<string, boolean>): { topics: Array<Record<string, unknown>> } {
  return { topics: Object.entries(running).map(([id, on], i) => ({ id, title: id, lastAt: 1000 - i, running: on })) };
}

describe('webui page: the "…" above the composer after a whole sync', () => {
  it('goes when the turn ended while the page was away, and comes when one began', async () => {
    const h = await open({ url: `http://localhost:8787/?t=${A}` });
    const said = [message('w1', '<p>hello</p>')];
    await h.emit(sync(A, said, [A]));
    await h.emit({ t: 'typing', topic: A, on: true });
    expect(says(h, A)).toEqual(RUNNING);

    await h.emit(sync(A, said, [A], rows({ [A]: false })));
    expect(says(h, A)).toEqual(RESTING);
    expect(h.el('stop-turn').hidden).toBe(true);

    await h.emit(sync(A, said, [A], rows({ [A]: true })));
    expect(says(h, A)).toEqual(RUNNING);
    expect(h.el('stop-turn').hidden).toBe(false);
  });

  it('is about the topic\'s own turn: a sub-agent still at work leaves Stop, not the "…"', async () => {
    const h = await open({ url: `http://localhost:8787/?t=${A}` });
    await h.emit(sync(A, [], [A]));
    await h.emit({ t: 'typing', topic: A, on: true });
    const topics = [{ id: A, title: 'a', lastAt: 2, running: false }, { id: B, title: 'b', lastAt: 1, parent: A, running: true }];
    await h.emit({ t: 'topics', topics });
    expect(says(h, A)).toMatchObject({ typing: false, dot: false });
    expect(h.el('stop-turn').hidden).toBe(false);
  });
});

describe('webui page: the "…" above the composer, against the real room', () => {
  let dir = '';
  let room: WebRoom;
  let leave: Map<Stream, () => void>;

  const start = (): WebRoom => {
    const instance = { ...WebuiConfigSchema.parse({ type: 'webui', token: 'secret' }), id: 'webui' };
    return new WebRoom(instance, new TopicStore(path.join(dir, 'topics.json')));
  };

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webui-typing-'));
    leave = new Map();
    room = start();
  });
  afterEach(() => {
    room.dispose();
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** A page on `topic`, each stream it opens attached as `api/events` would to the room of that moment. */
  async function pageOn(topic: string): Promise<Harness> {
    const h = await open({ url: `http://localhost:8787/?t=${topic}`, width: 1280 });
    const attach = (s: Stream): void => {
      if (s.closed) return;
      const q = new URL(s.url, 'http://localhost/').searchParams;
      let id = '';
      const send = (next: string | undefined, _ev: unknown, data: string): void => {
        if (s.closed) return;
        id = next || id;
        s.onmessage?.({ data, lastEventId: id });
      };
      leave.set(s, room.subscribeMany(q.getAll('t'), send, q.getAll('last'), q.has('tv') ? Number(q.get('tv')) : undefined));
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

  /** The connection drops, `meanwhile` happens on the daemon, and the page is back on a stream of its own accord. */
  async function away(h: Harness, meanwhile: () => void): Promise<void> {
    const s = h.live();
    const before = leave.size;
    leave.get(s)?.();
    s.readyState = 0;
    s.onerror?.();
    meanwhile();
    await within('the page is attached again', 4000, () => leave.size > before);
    await tick();
  }

  function restart(): void {
    room.dispose();
    room = start();
  }

  function topicNamed(title: string): string {
    const { id } = room.createTopic(title);
    room.post(id, { own: false, html: `<p>${title}</p>` }, title);
    return id;
  }

  async function beside(h: Harness, topic: string): Promise<void> {
    const before = leave.size;
    h.doc
      .querySelector<HTMLElement>(`#topics [data-topic="${topic}"]`)!
      .dispatchEvent(new h.window.MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true }));
    await within('the stream carries both topics', 2000, () => leave.size > before);
    h.doc.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: '\\', ctrlKey: true, bubbles: true, cancelable: true }));
    await tick();
  }

  it('comes and goes with a turn, and a stream that resumes catches up on both', async () => {
    const one = topicNamed('one');
    const h = await pageOn(one);
    expect(says(h, one)).toEqual(RESTING);
    room.setTyping(one, true);
    await tick();
    expect(says(h, one)).toEqual(RUNNING);
    room.setTyping(one, false);
    await tick();
    expect(says(h, one)).toEqual(RESTING);

    await away(h, () => room.setTyping(one, true));
    expect(says(h, one)).toEqual(RUNNING);
    await away(h, () => room.setTyping(one, false));
    expect(says(h, one)).toEqual(RESTING);
  });

  it('goes when a restart cut the turn, and comes for one the new run began', async () => {
    const one = topicNamed('one');
    const h = await pageOn(one);
    room.setTyping(one, true);
    await tick();
    expect(says(h, one)).toEqual(RUNNING);
    await away(h, restart);
    expect(says(h, one)).toEqual(RESTING);

    await away(h, () => {
      restart();
      room.setTyping(one, true);
    });
    expect(says(h, one)).toEqual(RUNNING);
  });

  it('keeps two topics side by side apart, over a resume and over a restart', async () => {
    const one = topicNamed('one');
    const two = topicNamed('two');
    const h = await pageOn(one);
    await beside(h, two);
    room.setTyping(one, true);
    await tick();
    expect([says(h, one), says(h, two)]).toEqual([RUNNING, RESTING]);

    await away(h, () => {
      room.setTyping(one, false);
      room.setTyping(two, true);
    });
    expect([says(h, one), says(h, two)]).toEqual([RESTING, RUNNING]);

    await away(h, () => {
      restart();
      room.setTyping(one, true);
    });
    expect([says(h, one), says(h, two)]).toEqual([RUNNING, RESTING]);
  });

  it('is not carried into the next topic the pane opens', async () => {
    const one = topicNamed('one');
    const two = topicNamed('two');
    const h = await pageOn(one);
    room.setTyping(one, true);
    await tick();
    await h.click(`#topics [data-topic="${two}"]`);
    await within('the pane is on the other topic', 2000, () => h.el('log').textContent?.includes('two') ?? false);
    expect(says(h, two)).toEqual(RESTING);
    await h.click(`#topics [data-topic="${one}"]`);
    await within('the pane is back', 2000, () => h.el('log').textContent?.includes('one') ?? false);
    expect(says(h, one)).toEqual(RUNNING);
  });
});
