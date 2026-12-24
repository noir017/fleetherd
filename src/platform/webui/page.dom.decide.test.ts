import { describe, expect, it } from 'vitest';
import { face, message, open, sync, tick, until, within, type Harness } from './page.dom.test-helpers.js';

/**
 * A topic whose agent proposed something and waits for a go-ahead (stage `decide`): its place in the
 * list, the card under the reply, and what a tap sends.
 */
const A = 'a1b2c3d4';
const B = 'b2c3d4e5';
const C = 'c3d4e5f6';
const NOW = Date.now();

type Row = Record<string, unknown> & { id: string };

const row = (id: string, over: Record<string, unknown> = {}): Row => ({
  id,
  title: `Topic ${id}`,
  lastAt: NOW - 1000,
  running: false,
  msgCount: 1,
  ...over,
});
const proposing = (id: string, over: Record<string, unknown> = {}): Row =>
  row(id, {
    stage: 'decide',
    decide: ['开工', '按推荐，开工'],
    line: '方案如上。',
    outcome: { kind: 'finished', at: NOW - 1000 },
    seenAt: NOW - 1000,
    ...over,
  });
const plan = message('w1', '<p>方案如上。说「开工」我就动手。</p>');

async function show(rows: Row[], opts: Parameters<typeof open>[0] = {}): Promise<Harness> {
  const h = await open({ url: `http://localhost:8787/?t=${A}`, ...opts });
  await h.emit(sync(A, [plan], [], { topics: rows }));
  return h;
}
const rows = (h: Harness, topics: Row[]): Promise<void> => h.emit({ t: 'topics', topics });
const card = (h: Harness): HTMLElement | null => h.doc.querySelector<HTMLElement>('#log .decide-card .ask');
const headings = (h: Harness): string[] =>
  Array.from(h.doc.querySelectorAll('#topics .wb-topics-grp')).map((el) => el.textContent ?? '');
const sectionOf = (h: Harness, id: string): string | null => {
  let current: string | null = null;
  for (const el of h.doc.querySelectorAll<HTMLElement>('#topics .wb-topics-grp, #topics [data-topic]')) {
    if (el.classList.contains('wb-topics-grp')) current = el.textContent;
    else if (el.dataset.topic === id) return current;
  }
  return null;
};
const sends = (h: Harness) => h.calls.filter((c) => c.path === 'api/send');
const seenCalls = (h: Harness) => h.calls.filter((c) => c.path === 'api/seen').map((c) => c.body);
const activeTopic = (h: Harness): string | null => new URL(h.window.location.href).searchParams.get('t');

describe('webui page: a proposal waiting for a go-ahead', () => {
  it('is listed first and stays there with the topic open and read, its card under the reply', async () => {
    const h = await show([proposing(A), row(B, { stage: 'failed', line: 'exit 1' }), row(C, { stage: 'review', line: 'All green.' })]);

    expect(headings(h)).toEqual(['Needs your decision 1', 'Failed 1', 'Finished, to read 1']);
    expect(sectionOf(h, A)).toBe('Needs your decision 1');
    expect(h.doc.querySelector(`#topics [data-topic="${A}"]`)?.textContent).toContain('方案如上。');
    expect(card(h)).not.toBeNull();
    expect(h.el('log').lastElementChild).toBe(card(h)?.parentElement);
    expect(Array.from(card(h)!.querySelectorAll('.ask-o')).map((b) => face(b))).toEqual(['开工', '按推荐，开工', 'Not now']);
    expect(face(card(h)!.querySelector('.ask-next'))).toBe('1 more waiting · Next[chevronRight]');
    // Decisions and failures count; a result to read does not.
    expect(h.doc.title.startsWith('(2) ')).toBe(true);
  });

  it('sends the tapped word once, as the person\'s own message, and goes when the turn starts', async () => {
    const h = await show([proposing(A), row(B)]);
    const go = card(h)!.querySelector<HTMLButtonElement>('[data-decide="0"]')!;
    go.click();
    go.click();
    await tick();

    expect(sends(h)).toHaveLength(1);
    expect(sends(h)[0]?.body).toMatchObject({ topic: A, text: '开工' });
    expect(card(h)).toBeNull();
    expect(h.doc.querySelector('#log .m.own')?.textContent).toContain('开工');
    // The row still says `decide` until the turn starts: the card does not come back for it.
    await rows(h, [proposing(A), row(B)]);
    expect(card(h)).toBeNull();
    await rows(h, [row(A, { stage: 'working', running: true }), row(B)]);
    expect(card(h)).toBeNull();
    expect(sectionOf(h, A)).toBe('Running 1');
  });

  it('comes back when the word could not be sent, and goes for one sent again', async () => {
    const h = await show([proposing(A)], { status: { 'api/send': 500 } });
    await h.click('#log [data-decide="1"]');
    expect(card(h)).toBeNull();
    await within('the send has failed', 10_000, () => card(h) !== null);
    expect(sends(h)[0]?.body).toMatchObject({ text: '按推荐，开工' });

    h.status['api/send'] = 200;
    await h.click('#log [data-decide="1"]');
    await tick();
    expect(sends(h).length).toBeGreaterThan(1);
    expect(card(h)).toBeNull();
  });

  it('"Not now" starts no turn, only says so to the server', async () => {
    const h = await show([proposing(A), row(B)]);
    await h.click('#log [data-decide-not-now]');
    expect(card(h)).toBeNull();
    expect(sends(h)).toHaveLength(0);
    expect(seenCalls(h)).toEqual([{ topic: A, notNow: NOW - 1000 }]);
  });

  it('"Next" goes through decisions, then failures', async () => {
    const h = await show([proposing(A), proposing(B, { lastAt: NOW - 5000 }), row(C, { stage: 'failed' })]);
    await h.click('#log .ask-next');
    expect(activeTopic(h)).toBe(B);
    await h.emit(sync(B, [plan], [], { topics: [proposing(A), proposing(B, { lastAt: NOW - 5000 }), row(C, { stage: 'failed' })] }));
    expect(face(card(h)!.querySelector('.ask-next'))).toBe('2 more waiting · Next[chevronRight]');
    await h.click('#log .ask-next');
    expect(activeTopic(h)).toBe(C);
  });

  it('keeps the way to the next once this one has its go-ahead: approve, next, approve', async () => {
    const h = await show([proposing(A), proposing(B, { lastAt: NOW - 5000 })]);
    await h.click('#log [data-decide="0"]');
    await rows(h, [row(A, { stage: 'working', running: true }), proposing(B, { lastAt: NOW - 5000 })]);
    expect(card(h)).toBeNull();
    const tail = h.el('log').lastElementChild!;
    expect(face(tail)).toBe('1 more waiting · Next[chevronRight]');
    await h.emit({ t: 'msg', msg: message('w9', '<p>on it</p>') });
    expect(h.el('log').lastElementChild).toBe(tail);
    await h.click('#log .ask-next');
    expect(activeTopic(h)).toBe(B);
    await h.emit(sync(B, [plan], [], { topics: [row(A, { stage: 'working', running: true }), proposing(B, { lastAt: NOW - 5000 })] }));
    await h.click('#log [data-decide="0"]');
    expect(sends(h).map((c) => c.body.topic)).toEqual([A, B]);
    expect(h.doc.querySelector('#log .decide-card')).toBeNull();
  });

  it('folds proposals older than three days, out of the count, and opens on a tap', async () => {
    const h = await show([row(A), proposing(B), proposing(C, { lastAt: NOW - 4 * 86_400_000 })]);
    expect(headings(h)[0]).toBe('Needs your decision 1');
    expect(h.doc.title.startsWith('(1) ')).toBe(true);
    expect(h.doc.querySelector(`#topics [data-topic="${C}"]`)).toBeNull();
    const older = h.doc.querySelector<HTMLElement>('#topics .wb-topics-older')!;
    expect(older.getAttribute('aria-expanded')).toBe('false');
    older.click();
    await tick();
    expect(sectionOf(h, C)).toBe('Needs your decision 1');
  });

  it('takes in a scheduled run that failed: counted, marked read with the rest, next in line, and off the list once on screen', async () => {
    const run = (id: string, over: Record<string, unknown>): Row => row(id, { title: '[cc] ⏰ nightly · 2026-12-09 08:00', scheduled: true, ...over });
    const list = [proposing(A), run(B, { stage: 'failed', line: 'exit 1' }), run(C, { stage: 'review', line: 'All green.' })];
    const h = await show(list);
    expect(headings(h)).toEqual(['Needs your decision 1', 'Failed 1']);
    expect(sectionOf(h, B)).toBe('Failed 1');
    expect(h.doc.title.startsWith('(2) ')).toBe(true);
    expect(face(card(h)!.querySelector('.ask-next'))).toBe('1 more waiting · Next[chevronRight]');

    const before = seenCalls(h).length;
    await h.click('[data-action-id="topics.markAllRead"]');
    await tick();
    expect(seenCalls(h).slice(before)).toEqual([{ topic: B }]);

    await h.click('#log .ask-next');
    expect(activeTopic(h)).toBe(B);
    await h.emit(sync(B, [plan], [], { topics: list }));
    expect(sectionOf(h, B)).toBeNull();
    expect(h.doc.title.startsWith('(1) ')).toBe(true);
  });

  it('counts on the phone\'s menu button, on the topic and on a file over it', async () => {
    const h = await open({ url: `http://localhost:8787/?t=${A}`, width: 390, height: 844 });
    const file = { ...message('w1', ''), file: { name: 'plan.md', url: 'f/aa', view: 'view/aa' } };
    const topics = [row(A), proposing(B), row(C, { stage: 'failed' })];
    await h.emit(sync(A, [file], [], { topics }));
    const badge = (menu: string): string | undefined => h.doc.querySelector(`${menu} .wb-badge`)?.textContent ?? undefined;
    expect(badge('.wb-topic-menu')).toBe('2');
    expect(h.doc.querySelector('.wb-topic-menu')?.getAttribute('aria-label')).toBe('Show topics, 2 waiting for you');

    await h.click('#log a[data-view]');
    await until('the file covers the topic', () => h.doc.querySelector('.wb-reader-editor') !== null);
    expect(badge('.wb-group-mobile-menu')).toBe('2');
    await rows(h, [row(A), row(B), row(C)]);
    expect(badge('.wb-group-mobile-menu')).toBeUndefined();
    expect(badge('.wb-topic-menu')).toBeUndefined();
  });

  it('with no words configured draws the page it always drew', async () => {
    const h = await show([row(A, { stage: 'review', seenAt: NOW }), row(B)]);
    expect(card(h)).toBeNull();
    expect(h.el('log').textContent).toContain('说「开工」我就动手');
    expect(headings(h).join()).not.toContain('decision');
    expect(h.doc.title).not.toMatch(/^\(/);
  });

  it('opens where a tapped notification points, at the end, with the page already open', async () => {
    const h = await show([row(A), proposing(B)], { push: { permission: 'granted', subscribed: true } });
    await until('the worker is listened to', () => h.push.listeners.length > 0);
    for (const fn of h.push.listeners) fn({ data: { goto: B } });
    await tick();
    expect(activeTopic(h)).toBe(B);
    await h.emit(sync(B, [plan], [], { topics: [row(A), proposing(B)] }));
    expect(card(h)).not.toBeNull();
  });
});

describe('webui page: a topic behind another tab', () => {
  /** A file the agent sent, opened over the topic as a tab of the same group. */
  async function covered(): Promise<Harness> {
    const h = await open({ url: `http://localhost:8787/?t=${A}`, width: 1280 });
    const file = { ...message('w1', ''), file: { name: 'plan.md', url: 'f/aa', view: 'view/aa' } };
    await h.emit(sync(A, [file], [], { topics: [row(A, { stage: 'working', running: true, live: true }), row(B)] }));
    await h.click('#log a[data-view]');
    await until('the file covers the topic', () => h.doc.querySelector('.wb-reader-editor') !== null);
    expect(sectionOf(h, A)).toBe('Running 1');
    return h;
  }
  const ended: [string, Record<string, unknown>, string][] = [
    ['a proposal', { stage: 'decide', decide: ['Go'], outcome: { kind: 'finished', at: NOW } }, 'Needs your decision 1'],
    ['a failure', { stage: 'failed', outcome: { kind: 'failed', at: NOW } }, 'Failed 1'],
    ['a result', { stage: 'review', outcome: { kind: 'finished', at: NOW } }, 'Finished, to read 1'],
  ];

  it.each(ended)('puts %s in its section the moment the turn ends', async (_what, over, section) => {
    const h = await covered();
    await rows(h, [row(A, { live: true, msgCount: 2, ...over }), row(B)]);
    expect(sectionOf(h, A)).toBe(section);
    expect(seenCalls(h)).toEqual([]);
  });

  it('takes a failure back out once the topic is in front again', async () => {
    const h = await covered();
    await rows(h, [row(A, { live: true, stage: 'failed', outcome: { kind: 'failed', at: NOW } }), row(B)]);
    expect(sectionOf(h, A)).toBe('Failed 1');
    await h.click(`#topics [data-topic="${A}"]`);
    await until('the topic is read', () => seenCalls(h).length > 0);
    expect(seenCalls(h)).toEqual([{ topic: A }]);
    expect(sectionOf(h, A)).not.toBe('Failed 1');
  });
});
