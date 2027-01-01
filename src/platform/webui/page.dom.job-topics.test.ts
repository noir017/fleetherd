import { describe, expect, it } from 'vitest';
import type { IterateMark, IteratePanelRow } from '../workbench.js';
import { delivered, type Harness, message, open, opens, sync, tick, until } from './page.dom.test-helpers.js';

/**
 * The topics of an iteration's jobs on the page: a finished one leaves the lists at once, long before
 * the gateway deletes it, and one that is being read when it is deleted goes on being read.
 */

const MAIN = 'a0000000';
const WORK = 'a0000033';
const CHECK = 'a0000034';
const NEXT = 'a0000035';
const PLAIN = 'b0000000';

const ROW = {
  id: 'abc123', name: 'sample-app', project: { dir: '/home/me/projects/sample-app', branch: 'main' },
  status: 'running', topics: { main: MAIN, worker: NEXT }, round: 3, phase: 'rest', waiting: 0, asks: [],
} as unknown as IteratePanelRow;

type State = IterateMark['state'];
const topic = (id: string, title: string, over: Record<string, unknown> = {}) => ({ id, title, lastAt: 1_000, running: false, msgCount: 0, ...over });
/** The list: job 33 is `state`, job 34 is under way. `gone` ones are not in it. */
const list = (state: State, ...gone: string[]) =>
  [
    topic(PLAIN, 'Login page'),
    topic(MAIN, 'Iteration · sample-app', { live: true, iterate: { id: 'abc123', role: 'main', row: ROW } }),
    topic(WORK, 'Job 33: Name the file', { parent: MAIN, iterate: { id: 'abc123', role: 'worker', job: 33, state } }),
    topic(CHECK, 'Check of job 33', { parent: WORK, iterate: { id: 'abc123', role: 'reviewer', job: 33, state } }),
    topic(NEXT, 'Job 34: Say why', { parent: MAIN, iterate: { id: 'abc123', role: 'worker', job: 34 } }),
  ].filter((t) => !gone.includes(t.id));

let quickPick: { listTopics(): ReadonlyArray<{ id: string }> } | undefined;
const LAZY = {
  createPalettePlugin: (deps: typeof quickPick) => ({ id: 'palette', activate: () => void (quickPick = deps) }),
  createHistoryPlugin: () => ({
    id: 'history',
    activate(ctx: { editors: { register(e: unknown): void } }) {
      ctx.editors.register({
        kind: 'history',
        title: (input: { title?: string }) => input.title ?? 'History',
        component: () => {
          const element = win!.document.createElement('div');
          element.className = 'fake-history';
          return { element, init: (params: unknown) => void (element.textContent = JSON.stringify(params)), update() {}, dispose: () => element.remove() };
        },
      });
    },
  }),
};
let win: Window | undefined;

async function start(at: string, state: State, opts: Parameters<typeof open>[0] = {}): Promise<Harness> {
  const h = await open({ url: `http://localhost:8787/?t=${at}`, width: 1280, history: true, extras: LAZY, ...opts });
  win = h.window as unknown as Window;
  await delivered(h, sync(at, [message('w1', '<p>what was said</p>')], [], { topics: list(state), tv: 1 }), `${at}.r.1`);
  return h;
}
const topics = (h: Harness, state: State, ...gone: string[]) => h.emit({ t: 'topics', topics: list(state, ...gone), tv: 2 });
const rows = (h: Harness): string[] => [...h.doc.querySelectorAll('#topics [data-topic]')].map((e) => e.getAttribute('data-topic')!);
const fold = (h: Harness, id: string): string | undefined => h.doc.querySelector(`#topics [data-topic="${id}"] .topic-fold`)?.textContent?.trim();
const tabs = (h: Harness): string[] => [...h.doc.querySelectorAll('.wb-editor-group [role="tab"]')].map((e) => `${e.textContent?.trim()}${e.getAttribute('aria-selected') === 'true' ? '*' : ''}`);
const reading = (h: Harness): string[] => [...h.doc.querySelectorAll('.fake-history')].map((e) => e.textContent ?? '');
const mainPane = (h: Harness): string | null | undefined => h.doc.querySelector('.wb-topic-editor')?.getAttribute('data-topic-id');
const asked = (h: Harness): string[] => h.calls.map((c) => c.path).filter((p) => p.includes('history/read'));

describe('whose agent the rows of an iteration name', () => {
  it('goes to the checking agent and back as the job does, the check’s own row folded away', async () => {
    const h = await start(PLAIN, 'waiting');
    const step = (tv: number, phase: string, status = 'running') =>
      h.emit({
        t: 'topics',
        tv,
        topics: [
          topic(MAIN, 'Iteration · sample-app', { live: true, agent: { id: 'cc', harness: 'claude' }, iterate: { id: 'abc123', role: 'main', row: { ...ROW, status, phase, item: { n: 34, title: 'Say why', sentBack: 0, since: 1_000 }, topics: { main: MAIN, worker: NEXT, reviewer: CHECK } } } }),
          topic(NEXT, 'Job 34: Say why', { parent: MAIN, agent: { id: 'cx', harness: 'codex' }, iterate: { id: 'abc123', role: 'worker', job: 34 } }),
          topic(CHECK, 'Check of job 34', { parent: NEXT, agent: { id: 'oc', harness: 'opencode' }, iterate: { id: 'abc123', role: 'reviewer', job: 34 } }),
        ],
      });
    const named = (): Array<string | undefined> => [MAIN, NEXT].map((id) => h.doc.querySelector(`#topics [data-topic="${id}"] .topic-hc`)?.textContent ?? undefined);
    await step(2, 'work');
    if (!rows(h).includes(NEXT)) await h.click(`#topics [data-fold="${MAIN}"]`);
    if (rows(h).includes(CHECK)) await h.click(`#topics [data-fold="${NEXT}"]`);
    expect(rows(h)).toEqual([MAIN, NEXT]);
    expect(named()).toEqual(['cx', 'cx']);
    await step(3, 'check');
    expect(rows(h)).toEqual([MAIN, NEXT]);
    expect(named()).toEqual(['oc', 'oc']);
    await step(4, 'merge');
    expect(named()).toEqual(['cc', 'cx']);
  });
});

describe('the topics of a job that is over', () => {
  it('leave the list, the count on the row above and a search at once, while the gateway still has them', async () => {
    const h = await start(PLAIN, 'waiting');
    await h.click(`#topics [data-fold="${MAIN}"]`);
    expect(rows(h)).toEqual(expect.arrayContaining([MAIN, WORK, NEXT]));
    expect(fold(h, MAIN)).toBe('2');
    const streams = h.streams.length;
    await topics(h, 'over');
    expect(rows(h)).toEqual(expect.arrayContaining([MAIN, NEXT]));
    expect(rows(h)).not.toContain(WORK);
    expect(fold(h, MAIN)).toBe('1');
    const search = h.doc.querySelector<HTMLInputElement>('.wb-topics-view input[type="search"], .wb-topics-view .fh-fb-q')!;
    search.value = 'Name the file';
    search.dispatchEvent(new h.window.Event('input', { bubbles: true }));
    await until('the search is over', () => !rows(h).includes(PLAIN));
    expect(rows(h)).toEqual([]);
    h.doc.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true }));
    await until('the quick pick', () => quickPick !== undefined);
    expect(quickPick!.listTopics().map((t) => t.id)).toEqual([PLAIN, MAIN, NEXT]);
    expect(h.streams.length).toBe(streams);
  });

  it('stay when they are starred, and count on the row above', async () => {
    const h = await start(PLAIN, 'waiting');
    await h.click(`#topics [data-fold="${MAIN}"]`);
    await h.emit({ t: 'topics', topics: list('over').map((t) => (t.id === WORK ? { ...t, starred: true } : t.id === MAIN ? { ...t, live: true } : t)), tv: 2 });
    expect(rows(h)).toContain(WORK);
    expect(rows(h)).not.toContain(CHECK);
    expect([fold(h, MAIN), fold(h, WORK)]).toEqual(['2', undefined]);
  });

  it('stay while one is open here, under the row above that is left, and go when it is left', async () => {
    const h = await start(CHECK, 'waiting');
    await topics(h, 'over');
    expect(rows(h)).toEqual(expect.arrayContaining([MAIN, CHECK, NEXT]));
    expect(rows(h)).not.toContain(WORK);
    expect(h.doc.querySelector(`#topics [data-topic="${CHECK}"]`)?.className).toMatch(/\bsub d1\b/);
    expect(h.doc.querySelector('#log')?.textContent).toContain('what was said');
    await h.click(`#topics [data-topic="${PLAIN}"]`);
    expect(rows(h)).not.toContain(CHECK);
    expect(fold(h, MAIN)).toBe('1');
  });

  it('stay while one is open behind another tab, and go when that tab is closed', async () => {
    const h = await start(PLAIN, 'waiting');
    const row = (id: string): HTMLElement => h.doc.querySelector<HTMLElement>(`#topics [data-topic="${id}"]`)!;
    await h.click(`#topics [data-fold="${MAIN}"]`);
    row(WORK).dispatchEvent(new h.window.MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true }));
    await until('its own tab', () => tabs(h).some((t) => t.startsWith('Job 33')));
    await h.click(`.wb-editor-group [role="tab"]`);
    await topics(h, 'over');
    expect(rows(h)).toContain(WORK);
    const tab = [...h.doc.querySelectorAll('.wb-editor-group [role="tab"]')].find((t) => t.textContent?.includes('Job 33'))!;
    (tab.querySelector<HTMLElement>('button, [class*="close"]') ?? (tab.parentElement!.querySelector('[class*="close"]') as HTMLElement)).click();
    await tick();
    expect(tabs(h).some((t) => t.startsWith('Job 33'))).toBe(false);
    expect(rows(h)).not.toContain(WORK);
  });
});

describe('a topic deleted while it is read', () => {
  const said = (over: Record<string, unknown> = {}): string => JSON.stringify({ topic: WORK, title: 'Job 33: Name the file', ...over });

  it('goes on in the history in its place, with the iteration’s main topic behind it', async () => {
    const h = await start(WORK, 'over');
    await topics(h, 'over', WORK, CHECK);
    await until('the history', () => reading(h).length > 0);
    expect(reading(h)).toEqual([said()]);
    expect(tabs(h)).toEqual(['Iteration · sample-app', 'Job 33: Name the file*']);
    expect(mainPane(h)).toBe(MAIN);
    expect(h.calls.filter((c) => c.path === 'api/topics')).toEqual([]);
  });

  it('is left like any other when the person deleted it here, or its iteration', async () => {
    const h = await start(WORK, 'over');
    await h.click(`[data-rm="topic:${WORK}"]`);
    await h.click('.wb-topic-row-menu [data-menu-id="topics.delete"]');
    await until('the question', () => h.doc.querySelector('[data-dialog-action="confirm"]') !== null);
    await h.click('[data-dialog-action="confirm"]');
    await until('the delete', () => h.calls.some((c) => c.path === 'api/topics/delete'));
    await topics(h, 'over', WORK);
    await until('another topic', () => mainPane(h) === PLAIN);
    expect(reading(h)).toEqual([]);

    const all = await start(WORK, 'waiting');
    await topics(all, 'waiting', MAIN, WORK, CHECK, NEXT);
    await until('another topic', () => mainPane(all) === PLAIN);
    expect(reading(all)).toEqual([]);
  });

  it('does so for a page that slept through it and is given a list without it', async () => {
    const h = await start(WORK, 'waiting', { width: 390 });
    await h.emit(sync(PLAIN, [], [], { topics: list('over', WORK, CHECK), tv: 9 }));
    await until('the history', () => reading(h).length > 0);
    expect(reading(h)).toEqual([said()]);
    expect(mainPane(h)).toBe(MAIN);
  });

  it('does so in a pane beside another or behind it, and leaves the person where they are', async () => {
    const h = await start(PLAIN, 'waiting');
    const groups = (): string[][] =>
      [...h.doc.querySelectorAll('.wb-editor-group')].map((g) => [...g.querySelectorAll('[role="tab"]')].map((t) => `${t.textContent?.trim()}${t.getAttribute('aria-selected') === 'true' ? '*' : ''}`));
    const here = (): (string | null)[] => [...h.doc.querySelectorAll('#topics .topic-item.on')].map((e) => e.getAttribute('data-topic'));
    await h.click(`#topics [data-fold="${MAIN}"]`);
    for (const id of [WORK, NEXT]) {
      h.doc.querySelector(`#topics [data-topic="${id}"]`)!.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true }));
      await until('its own tab', () => mainPane(h) !== undefined && groups()[0]!.length === (id === WORK ? 2 : 3));
    }
    h.doc.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: '\\', ctrlKey: true, bubbles: true, cancelable: true }));
    await until('two groups', () => groups().length === 2);
    await h.click('.wb-editor-group [role="tab"]');
    expect(groups()).toEqual([['Login page*', 'Job 33: Name the file'], ['Job 34: Say why*']]);
    await topics(h, 'over', WORK, CHECK);
    await until('the history', () => reading(h).length > 0 || groups()[0]!.length === 2);
    expect(groups()).toEqual([['Login page*', 'Job 33: Name the file'], ['Job 34: Say why*']]);
    expect(here()).toEqual([PLAIN]);

    await h.emit({ t: 'topics', topics: list('over', WORK, CHECK, NEXT), tv: 3 });
    expect(groups()).toEqual([['Login page*', 'Job 33: Name the file'], ['Job 34: Say why*']]);
    expect(reading(h).some((r) => r.includes(NEXT))).toBe(true);
    expect(here()).toEqual([PLAIN]);
  });

  it('is asked of the history when the page is loaded on a topic already gone, and only opened when there is something', async () => {
    const read = `/api/history/read?topic=${WORK}`;
    const h = await open({ url: `http://localhost:8787/?t=${WORK}`, history: true, extras: LAZY });
    win = h.window as unknown as Window;
    await h.emit(sync(PLAIN, [], [], { topics: list('over', WORK, CHECK), tv: 1 }));
    await until('the history', () => reading(h).length > 0);
    expect([reading(h), asked(h)]).toEqual([[JSON.stringify({ topic: WORK })], [read]]);

    const none = await open({ url: `http://localhost:8787/?t=${WORK}`, history: true, extras: LAZY, status: { [read]: 404 } });
    await none.emit(sync(PLAIN, [], [], { topics: list('over', WORK, CHECK), tv: 1 }));
    await until('the answer', () => asked(none).length > 0);
    await tick();
    expect(reading(none)).toEqual([]);
  });
});

describe('a link to a job’s topic', () => {
  const card = (id: string): Record<string, unknown> => message('w1', `<p><strong>Job 33: <a href="?t=${id}" data-goto="${id}">Name the file</a></strong></p>`);
  const read = `/api/history/read?topic=${WORK}`;
  const main = async (listed: ReturnType<typeof list>, opts: Parameters<typeof open>[0] = {}): Promise<Harness> => {
    const h = await open({ url: `http://localhost:8787/?t=${MAIN}`, history: true, extras: LAZY, ...opts });
    win = h.window as unknown as Window;
    await h.emit(sync(MAIN, [card(WORK)], [], { topics: listed, tv: 1 }));
    await h.click('#log a[data-goto]');
    return h;
  };

  it('opens the topic for as long as it is there, listed or not', async () => {
    const h = await main(list('over'));
    await opens(h, `api/events?t=${WORK}`);
    expect(h.window.location.search).toBe(`?t=${WORK}`);
    expect(asked(h)).toEqual([]);
  });

  it('opens what was said there once it is deleted', async () => {
    const h = await main(list('over', WORK, CHECK));
    await until('the history', () => reading(h).length > 0);
    expect(reading(h)).toEqual([JSON.stringify({ topic: WORK })]);
    expect(h.window.location.search).toBe(`?t=${MAIN}`);
  });

  it.each([
    ['has nothing of it', { status: { [read]: 404 } }, [read]],
    ['is not kept', { history: false }, []],
  ])('does nothing when the history %s', async (_name, opts, want) => {
    const h = await main(list('over', WORK, CHECK), opts);
    await tick();
    await tick();
    expect([reading(h), asked(h), h.alerts]).toEqual([[], want, []]);
  });
});

describe('iteration main topic sub-agent counts and finished list', () => {
  const finishedRows = (h: Harness): HTMLElement[] =>
    Array.from(h.doc.querySelectorAll<HTMLElement>('#topics [data-iter-subagent]'));
  const finishedToggle = (h: Harness): HTMLElement | null =>
    h.doc.querySelector<HTMLElement>('#topics [data-iter-finished-toggle]');
  const finishedMore = (h: Harness): HTMLElement | null =>
    h.doc.querySelector<HTMLElement>('#topics [data-iter-finished-more]');
  const toasts = (h: Harness): string[] =>
    Array.from(h.doc.querySelectorAll<HTMLElement>('.wb-toast')).map((el) => el.textContent?.trim() ?? '');

  it('shows cumulative and running counts on main topic, displays <= 5 finished items directly, and notifies when history is unavailable', async () => {
    const rowWithCounts = { ...ROW, subagents: { total: 4, running: 1, finished: 3 } };
    const now = Date.now();
    const items = [
      { id: 'f0000003', role: 'reviewer', job: 33, title: 'Name the file', outcome: 'landed', finishedAt: now - 5 * 60_000 },
      { id: 'f0000002', role: 'worker', job: 33, title: 'Name the file', outcome: 'landed', finishedAt: now - 10 * 60_000 },
      { id: 'f0000001', role: 'pick', round: 4, title: '#33', outcome: 'picked', finishedAt: now - 20 * 60_000 },
    ];
    const h = await open({
      url: `http://localhost:8787/?t=${PLAIN}`,
      width: 1280,
      history: true,
      extras: LAZY,
      replies: {
        '/api/iterate/subagents?id=abc123&limit=20': { ok: true, items, total: 3, hasMore: false },
      },
      status: { '/api/history/read?topic=f0000002': 404 },
    });
    win = h.window as unknown as Window;
    const topicsList = [
      { id: PLAIN, title: 'Login page', lastAt: 1_000, unread: 0 },
      { id: MAIN, title: 'app', lastAt: 4_000, unread: 0, live: true, iterate: { id: 'abc123', role: 'main', row: rowWithCounts } },
      // Still live on the gateway as an unopened, unstarred `over` topic (filtered out of listedTopics).
      { id: 'f0000001', title: 'Picking, round 4', parent: MAIN, lastAt: now - 20 * 60_000, unread: 0, iterate: { id: 'abc123', role: 'pick', state: 'over' } },
      { id: NEXT, title: 'Job 34: Say why', parent: MAIN, lastAt: 3_500, unread: 0, running: true, iterate: { id: 'abc123', role: 'worker', job: 34 } },
    ];
    await h.emit(sync(PLAIN, [], [], { topics: topicsList, tv: 1 }));

    const mainRowText = h.doc.querySelector(`#topics [data-topic="${MAIN}"]`)?.textContent ?? '';
    expect(mainRowText).toContain('4');
    expect(mainRowText).toContain('1');
    expect(fold(h, MAIN)).toBe('4');
    expect(h.doc.querySelector(`#topics [data-topic="${MAIN}"] .topic-fold`)?.getAttribute('title')).toBe('Show the 4 topics its agent opened');

    // Expand main topic: <= 5 finished items load and appear directly without a collapsed toggle row.
    await h.click(`#topics [data-topic="${MAIN}"] .topic-fold`);
    await until('finished sub-agents shown', () => finishedRows(h).length === 3);
    expect(fold(h, MAIN)).toBe('4');
    expect(h.doc.querySelector(`#topics [data-topic="${MAIN}"] .topic-fold`)?.getAttribute('title')).toBe('Hide the 4 topics its agent opened');
    expect(finishedToggle(h)).toBeNull();
    expect(finishedRows(h).map((el) => el.getAttribute('data-iter-subagent'))).toEqual(['f0000003', 'f0000002', 'f0000001']);

    // Before workbench-extras loads, relative timestamps must use main-bundle i18n (never raw `age.*` keys).
    const ages = finishedRows(h).map((el) => el.querySelector('.wb-iter-finished-age')?.textContent?.trim() ?? '');
    expect(ages.every((a) => a.length > 0 && !a.includes('age.'))).toBe(true);

    // Unopened live `over` topic still on gateway must NOT be labeled Read-only history; retired one must be.
    const liveOverTitle = h.doc.querySelector('#topics [data-iter-subagent="f0000001"]')?.getAttribute('title') ?? '';
    const retiredTitle = h.doc.querySelector('#topics [data-iter-subagent="f0000002"]')?.getAttribute('title') ?? '';
    expect(liveOverTitle).not.toContain('Read-only history');
    expect(retiredTitle).toContain('Read-only history');

    // Clicking a retired item with available history opens read-only history.
    await h.click('#topics [data-iter-subagent="f0000003"]');
    await until('history opened', () => reading(h).length === 1);
    expect(reading(h)).toEqual([JSON.stringify({ topic: 'f0000003', title: '#33 Name the file' })]);

    // Clicking a retired item whose history returns 404 shows a clear user-facing notice.
    await h.click('#topics [data-iter-subagent="f0000002"]');
    await until('unavailable toast shown', () => toasts(h).length > 0);
  });

  it('collapses > 5 finished items into a toggle row, supports repeat toggle + pagination, and avoids duplicating starred live topics', async () => {
    const rowWithCounts = { ...ROW, subagents: { total: 8, running: 1, finished: 7 } };
    const page1 = [
      { id: WORK, role: 'worker', job: 33, title: 'Name the file', outcome: 'landed', finishedAt: 7_000 },
      { id: 'f0000006', role: 'reviewer', job: 32, title: 'Job 32', outcome: 'landed', finishedAt: 6_000 },
      { id: 'f0000005', role: 'worker', job: 32, title: 'Job 32', outcome: 'landed', finishedAt: 5_000 },
      { id: 'f0000004', role: 'reviewer', job: 31, title: 'Job 31', outcome: 'landed', finishedAt: 4_000 },
      { id: 'f0000003', role: 'worker', job: 31, title: 'Job 31', outcome: 'landed', finishedAt: 3_000 },
    ];
    const page2 = [
      { id: 'f0000002', role: 'worker', job: 30, title: 'Job 30', outcome: 'landed', finishedAt: 2_000 },
      { id: 'f0000001', role: 'pick', round: 1, title: '#30', outcome: 'picked', finishedAt: 1_000 },
    ];
    const h = await open({
      url: `http://localhost:8787/?t=${PLAIN}`,
      width: 1280,
      history: true,
      extras: LAZY,
      replies: {
        '/api/iterate/subagents?id=abc123&limit=20': { ok: true, items: page1, total: 7, hasMore: true, nextCursor: '3000:f0000003' },
        '/api/iterate/subagents?id=abc123&before=3000%3Af0000003&limit=20': { ok: true, items: page2, total: 7, hasMore: false },
      },
    });
    win = h.window as unknown as Window;
    const topicsList = [
      { id: PLAIN, title: 'Login page', lastAt: 1_000, unread: 0 },
      { id: MAIN, title: 'app', lastAt: 8_000, unread: 0, live: true, iterate: { id: 'abc123', role: 'main', row: rowWithCounts } },
      // Starred finished topic stays visible as live child and must NOT be duplicated in finished list.
      { id: WORK, title: 'Job 33: Name the file', parent: MAIN, lastAt: 7_000, unread: 0, starred: true, iterate: { id: 'abc123', role: 'worker', job: 33, state: 'over', outcome: 'landed' } },
      { id: NEXT, title: 'Job 34: Say why', parent: MAIN, lastAt: 7_500, unread: 0, running: true, iterate: { id: 'abc123', role: 'worker', job: 34 } },
    ];
    await h.emit(sync(PLAIN, [], [], { topics: topicsList, tv: 1 }));

    // Collapsed before any finished fetch: 2 live/starred tree children + 6 remaining finished = 8, no prefetch.
    expect(fold(h, MAIN)).toBe('8');
    expect(h.doc.querySelector(`#topics [data-topic="${MAIN}"] .topic-fold`)?.getAttribute('title')).toBe('Show the 8 topics its agent opened');
    expect(h.calls.filter((c) => c.path.includes('iterate/subagents'))).toHaveLength(0);

    // Expand main topic: live children (WORK + NEXT) are visible, finished list is collapsed by default.
    await h.click(`#topics [data-topic="${MAIN}"] .topic-fold`);
    await until('toggle row rendered', () => finishedToggle(h) !== null);
    expect(fold(h, MAIN)).toBe('8');
    expect(h.doc.querySelector(`#topics [data-topic="${MAIN}"] .topic-fold`)?.getAttribute('title')).toBe('Hide the 8 topics its agent opened');
    expect(h.calls.filter((c) => c.path.includes('iterate/subagents'))).toHaveLength(0);
    expect(rows(h)).toContain(WORK);
    expect(rows(h)).toContain(NEXT);
    expect(finishedToggle(h)?.getAttribute('aria-expanded')).toBe('false');
    expect(finishedToggle(h)?.textContent).toContain('6');
    expect(finishedRows(h)).toHaveLength(0);

    // Expand toggle row -> loads page 1, excluding starred WORK so no duplicates.
    await h.click('#topics [data-iter-finished-toggle]');
    await until('page 1 loaded', () => finishedRows(h).length === 4);
    expect(fold(h, MAIN)).toBe('8');
    expect(finishedToggle(h)?.textContent).toContain('6');
    expect(h.doc.querySelector(`#topics [data-topic="${MAIN}"] .topic-fold`)?.getAttribute('title')).toBe('Hide the 8 topics its agent opened');
    expect(finishedToggle(h)?.getAttribute('aria-expanded')).toBe('true');
    expect(finishedRows(h).map((el) => el.getAttribute('data-iter-subagent'))).toEqual(['f0000006', 'f0000005', 'f0000004', 'f0000003']);
    expect(finishedMore(h)).not.toBeNull();

    // Load more -> appends page 2 cleanly.
    await h.click('#topics [data-iter-finished-more]');
    await until('page 2 loaded', () => finishedRows(h).length === 6);
    expect(fold(h, MAIN)).toBe('8');
    expect(finishedToggle(h)?.textContent).toContain('6');
    expect(finishedRows(h).map((el) => el.getAttribute('data-iter-subagent'))).toEqual(['f0000006', 'f0000005', 'f0000004', 'f0000003', 'f0000002', 'f0000001']);
    expect(finishedMore(h)).toBeNull();

    // Collapse and re-expand toggle row repeatedly.
    await h.click('#topics [data-iter-finished-toggle]');
    expect(finishedToggle(h)?.getAttribute('aria-expanded')).toBe('false');
    expect(finishedRows(h)).toHaveLength(0);
    expect(rows(h)).toContain(WORK);
    expect(rows(h)).toContain(NEXT);

    await h.click('#topics [data-iter-finished-toggle]');
    expect(finishedToggle(h)?.getAttribute('aria-expanded')).toBe('true');
    expect(finishedRows(h)).toHaveLength(6);
  });

  it('notifies clearly when history is disabled and works on mobile viewport', async () => {
    const rowWithCounts = { ...ROW, subagents: { total: 2, running: 0, finished: 2 } };
    const items = [
      { id: 'f0000002', role: 'worker', job: 33, title: 'Name the file', outcome: 'landed', finishedAt: 2_000 },
      { id: 'f0000001', role: 'pick', round: 1, title: '#33', outcome: 'picked', finishedAt: 1_000 },
    ];
    const h = await open({
      url: `http://localhost:8787/?t=${PLAIN}`,
      width: 390,
      height: 844,
      history: false,
      extras: LAZY,
      replies: {
        '/api/iterate/subagents?id=abc123&limit=20': { ok: true, items, total: 2, hasMore: false },
      },
    });
    win = h.window as unknown as Window;
    const topicsList = [
      { id: PLAIN, title: 'Login page', lastAt: 1_000, unread: 0 },
      { id: MAIN, title: 'app', lastAt: 4_000, unread: 0, live: true, iterate: { id: 'abc123', role: 'main', row: rowWithCounts } },
    ];
    await h.emit(sync(PLAIN, [], [], { topics: topicsList, tv: 1 }));

    await h.click('#expand-sidebar');
    await until('mobile main fold button rendered', () => Boolean(h.doc.querySelector(`#topics [data-topic="${MAIN}"] .topic-fold`)));
    expect(fold(h, MAIN)).toBe('2');
    expect(h.doc.querySelector(`#topics [data-topic="${MAIN}"] .topic-fold`)?.getAttribute('title')).toBe('Show the 2 topics its agent opened');
    // Main topic has no live children, yet fold button appears because finished > 0.
    await h.click(`#topics [data-topic="${MAIN}"] .topic-fold`);
    await until('finished sub-agents shown on mobile', () => finishedRows(h).length === 2);
    await h.click('#topics [data-iter-subagent="f0000002"]');
    await until('disabled history notice shown', () => toasts(h).some((msg) => msg.toLowerCase().includes('history')));
  });

  it('keeps > 5 remaining finished items collapsed when an open paused-entry topic is marked over', async () => {
    const rowPaused = { ...ROW, status: 'paused', subagents: { total: 8, running: 0, finished: 7 } };
    const allFinished = [
      { id: WORK, role: 'worker', job: 33, title: 'Name the file', outcome: 'landed', finishedAt: 7_000 },
      { id: 'f0000006', role: 'reviewer', job: 32, title: 'Job 32', outcome: 'landed', finishedAt: 6_000 },
      { id: 'f0000005', role: 'worker', job: 32, title: 'Job 32', outcome: 'landed', finishedAt: 5_000 },
      { id: 'f0000004', role: 'reviewer', job: 31, title: 'Job 31', outcome: 'landed', finishedAt: 4_000 },
      { id: 'f0000003', role: 'worker', job: 31, title: 'Job 31', outcome: 'landed', finishedAt: 3_000 },
      { id: 'f0000002', role: 'worker', job: 30, title: 'Job 30', outcome: 'landed', finishedAt: 2_000 },
      { id: 'f0000001', role: 'pick', round: 1, title: '#30', outcome: 'picked', finishedAt: 1_000 },
    ];
    const h = await open({
      url: `http://localhost:8787/?t=${NEXT}`,
      width: 390,
      height: 844,
      history: true,
      extras: LAZY,
      replies: {
        '/api/iterate/subagents?id=abc123&limit=20': { ok: true, items: allFinished, total: 7, hasMore: false },
      },
    });
    win = h.window as unknown as Window;
    const topicsList = [
      { id: PLAIN, title: 'Login page', lastAt: 1_000, unread: 0 },
      { id: MAIN, title: 'app', lastAt: 8_000, unread: 0, live: true, iterate: { id: 'abc123', role: 'main', row: rowPaused } },
      // Starred finished topic (in allFinished).
      { id: WORK, title: 'Job 33: Name the file', parent: MAIN, lastAt: 7_000, unread: 0, starred: true, iterate: { id: 'abc123', role: 'worker', job: 33, state: 'over' } },
      // Paused `doing` entry topic currently open and marked `over`, NOT in allFinished.
      { id: NEXT, title: 'Job 34: Say why', parent: MAIN, lastAt: 7_500, unread: 0, iterate: { id: 'abc123', role: 'worker', job: 34, state: 'over' } },
    ];
    await h.emit(sync(NEXT, [], [], { topics: topicsList, tv: 1 }));

    await h.click('#expand-sidebar');
    // Main is auto-expanded because active topic NEXT is its child.
    // 6 finished items remain (7 total - 1 starred WORK; NEXT is not in finished), so MUST be collapsed.
    await until('paused iteration toggle row rendered', () => finishedToggle(h) !== null);
    expect(finishedToggle(h)?.getAttribute('aria-expanded')).toBe('false');
    expect(finishedToggle(h)?.textContent).toContain('6');
    expect(finishedRows(h)).toHaveLength(0);
    expect(fold(h, MAIN)).toBe('8');
    expect(h.doc.querySelector(`#topics [data-topic="${MAIN}"] .topic-fold`)?.getAttribute('title')).toBe('Hide the 8 topics its agent opened');

    await h.click('#topics [data-iter-finished-toggle]');
    await until('6 remaining finished rows loaded', () => finishedRows(h).length === 6);
    expect(finishedToggle(h)?.getAttribute('aria-expanded')).toBe('true');
    expect(finishedToggle(h)?.textContent).toContain('6');
    expect(fold(h, MAIN)).toBe('8');
    expect(finishedRows(h).map((el) => el.getAttribute('data-iter-subagent'))).toEqual([
      'f0000006', 'f0000005', 'f0000004', 'f0000003', 'f0000002', 'f0000001',
    ]);

    // Collapse again cleanly.
    await h.click('#topics [data-iter-finished-toggle]');
    expect(finishedToggle(h)?.getAttribute('aria-expanded')).toBe('false');
    expect(finishedRows(h)).toHaveLength(0);
  });

  it('omits fold button when an iteration has no live children and no finished sub-agents', async () => {
    const emptyRow = { ...ROW, subagents: { total: 0, running: 0, finished: 0 } };
    const h = await open({
      url: `http://localhost:8787/?t=${PLAIN}`,
      width: 1280,
      history: true,
      extras: LAZY,
    });
    win = h.window as unknown as Window;

    await h.emit(sync(PLAIN, [], [], {
      topics: [
        { id: PLAIN, title: 'Login page', lastAt: 1_000, unread: 0 },
        { id: MAIN, title: 'app', lastAt: 2_000, unread: 0, live: true, iterate: { id: 'abc123', role: 'main', row: emptyRow } },
      ],
      tv: 1,
    }));
    expect(fold(h, MAIN)).toBeUndefined();
  });

  it('deduplicates an open finished topic and keeps search fold count to tree children without prefetching', async () => {
    const h = await open({ url: `http://localhost:8787/?t=${WORK}`, width: 1280, history: true, extras: LAZY });
    win = h.window as unknown as Window;
    const rowMixed = { ...ROW, subagents: { total: 8, running: 1, finished: 7 } };
    await h.emit(sync(WORK, [], [], {
      topics: [
        { id: PLAIN, title: 'Login page', lastAt: 1_000, unread: 0 },
        { id: MAIN, title: 'app', lastAt: 4_000, unread: 0, live: true, iterate: { id: 'abc123', role: 'main', row: rowMixed } },
        { id: WORK, title: 'Job 33: Name the file', parent: MAIN, lastAt: 3_000, unread: 0, iterate: { id: 'abc123', role: 'worker', job: 33, state: 'over' } },
        { id: NEXT, title: 'Job 34: Say why', parent: MAIN, lastAt: 3_500, unread: 0, running: true, iterate: { id: 'abc123', role: 'worker', job: 34 } },
      ],
      tv: 1,
    }));
    expect(rows(h)).toEqual(expect.arrayContaining([MAIN, WORK, NEXT]));
    expect(fold(h, MAIN)).toBe('8');
    expect(h.doc.querySelector(`#topics [data-topic="${MAIN}"] .topic-fold`)?.getAttribute('title')).toBe('Hide the 8 topics its agent opened');
    expect(finishedToggle(h)?.textContent).toContain('6');
    expect(h.calls.filter((c) => c.path.includes('iterate/subagents'))).toHaveLength(0);

    // Search/filter excludes unexpandable finished history from fold button count.
    const search = h.doc.querySelector<HTMLInputElement>('.wb-topics-view input[type="search"], .wb-topics-view .fh-fb-q')!;
    search.value = 'app';
    search.dispatchEvent(new h.window.Event('input', { bubbles: true }));
    await until('search narrows list', () => !rows(h).includes(PLAIN));
    expect(fold(h, MAIN)).toBe('2');
    expect(h.doc.querySelector(`#topics [data-topic="${MAIN}"] .topic-fold`)?.getAttribute('title')).toBe('Hide the 2 topics its agent opened');
  });

  it('lists the remaining 5 finished sub-agents directly on first expand when 1 of 6 is starred in the tree', async () => {
    const rowWithCounts = { ...ROW, subagents: { total: 7, running: 1, finished: 6 } };
    const items = [
      { id: WORK, role: 'worker', job: 33, title: 'Name the file', outcome: 'landed', finishedAt: 6_000 },
      { id: 'f0000005', role: 'reviewer', job: 32, title: 'Job 32', outcome: 'landed', finishedAt: 5_000 },
      { id: 'f0000004', role: 'worker', job: 32, title: 'Job 32', outcome: 'landed', finishedAt: 4_000 },
      { id: 'f0000003', role: 'reviewer', job: 31, title: 'Job 31', outcome: 'landed', finishedAt: 3_000 },
      { id: 'f0000002', role: 'worker', job: 31, title: 'Job 31', outcome: 'landed', finishedAt: 2_000 },
      { id: 'f0000001', role: 'pick', round: 1, title: '#31', outcome: 'picked', finishedAt: 1_000 },
    ];
    const h = await open({
      url: `http://localhost:8787/?t=${PLAIN}`,
      width: 1280,
      history: true,
      extras: LAZY,
      replies: {
        '/api/iterate/subagents?id=abc123&limit=20': { ok: true, items, total: 6, hasMore: false },
      },
    });
    win = h.window as unknown as Window;
    await h.emit(sync(PLAIN, [], [], {
      topics: [
        { id: PLAIN, title: 'Login page', lastAt: 1_000, unread: 0 },
        { id: MAIN, title: 'app', lastAt: 8_000, unread: 0, live: true, iterate: { id: 'abc123', role: 'main', row: rowWithCounts } },
        { id: WORK, title: 'Job 33: Name the file', parent: MAIN, lastAt: 6_000, unread: 0, starred: true, iterate: { id: 'abc123', role: 'worker', job: 33, state: 'over' } },
        { id: NEXT, title: 'Job 34: Say why', parent: MAIN, lastAt: 7_500, unread: 0, running: true, iterate: { id: 'abc123', role: 'worker', job: 34 } },
      ],
      tv: 1,
    }));

    // No prefetch while main topic is collapsed.
    expect(h.calls.filter((c) => c.path.includes('iterate/subagents'))).toHaveLength(0);

    // First expand of main topic: 6 - 1 starred = 5 remaining -> loads and lists inline without a toggle button.
    await h.click(`#topics [data-topic="${MAIN}"] .topic-fold`);
    await until('remaining 5 finished rows listed directly', () => finishedRows(h).length === 5);
    expect(finishedToggle(h)).toBeNull();
    expect(rows(h)).toContain(WORK);
    expect(finishedRows(h).map((el) => el.getAttribute('data-iter-subagent'))).toEqual([
      'f0000005', 'f0000004', 'f0000003', 'f0000002', 'f0000001',
    ]);
  });

  it('lists the remaining 5 finished sub-agents directly when 1 of 6 is currently open', async () => {
    const rowWithCounts = { ...ROW, subagents: { total: 7, running: 1, finished: 6 } };
    const items = [
      { id: WORK, role: 'worker', job: 33, title: 'Name the file', outcome: 'landed', finishedAt: 6_000 },
      { id: 'f0000005', role: 'reviewer', job: 32, title: 'Job 32', outcome: 'landed', finishedAt: 5_000 },
      { id: 'f0000004', role: 'worker', job: 32, title: 'Job 32', outcome: 'landed', finishedAt: 4_000 },
      { id: 'f0000003', role: 'reviewer', job: 31, title: 'Job 31', outcome: 'landed', finishedAt: 3_000 },
      { id: 'f0000002', role: 'worker', job: 31, title: 'Job 31', outcome: 'landed', finishedAt: 2_000 },
      { id: 'f0000001', role: 'pick', round: 1, title: '#31', outcome: 'picked', finishedAt: 1_000 },
    ];
    const h = await open({
      url: `http://localhost:8787/?t=${WORK}`,
      width: 1280,
      history: true,
      extras: LAZY,
      replies: {
        '/api/iterate/subagents?id=abc123&limit=20': { ok: true, items, total: 6, hasMore: false },
      },
    });
    win = h.window as unknown as Window;
    await h.emit(sync(WORK, [], [], {
      topics: [
        { id: PLAIN, title: 'Login page', lastAt: 1_000, unread: 0 },
        { id: MAIN, title: 'app', lastAt: 8_000, unread: 0, live: true, iterate: { id: 'abc123', role: 'main', row: rowWithCounts } },
        { id: WORK, title: 'Job 33: Name the file', parent: MAIN, lastAt: 6_000, unread: 0, iterate: { id: 'abc123', role: 'worker', job: 33, state: 'over' } },
        { id: NEXT, title: 'Job 34: Say why', parent: MAIN, lastAt: 7_500, unread: 0, running: true, iterate: { id: 'abc123', role: 'worker', job: 34 } },
      ],
      tv: 1,
    }));

    await until('remaining 5 finished rows listed directly for open finished child', () => finishedRows(h).length === 5);
    expect(finishedToggle(h)).toBeNull();
    expect(rows(h)).toContain(WORK);
    expect(finishedRows(h).map((el) => el.getAttribute('data-iter-subagent'))).toEqual([
      'f0000005', 'f0000004', 'f0000003', 'f0000002', 'f0000001',
    ]);
  });

  it('handles deduplicated inline threshold and stable pagination count on mobile viewport', async () => {
    const rowSix = { ...ROW, subagents: { total: 7, running: 1, finished: 6 } };
    const rowSeven = { ...ROW, subagents: { total: 8, running: 1, finished: 7 } };
    const sixItems = [
      { id: WORK, role: 'worker', job: 33, title: 'Name the file', outcome: 'landed', finishedAt: 6_000 },
      { id: 'f0000005', role: 'reviewer', job: 32, title: 'Job 32', outcome: 'landed', finishedAt: 5_000 },
      { id: 'f0000004', role: 'worker', job: 32, title: 'Job 32', outcome: 'landed', finishedAt: 4_000 },
      { id: 'f0000003', role: 'reviewer', job: 31, title: 'Job 31', outcome: 'landed', finishedAt: 3_000 },
      { id: 'f0000002', role: 'worker', job: 31, title: 'Job 31', outcome: 'landed', finishedAt: 2_000 },
      { id: 'f0000001', role: 'pick', round: 1, title: '#31', outcome: 'picked', finishedAt: 1_000 },
    ];
    const page1 = [
      { id: 'f0000006', role: 'reviewer', job: 33, title: 'Job 33', outcome: 'landed', finishedAt: 7_000 },
      { id: 'f0000005', role: 'reviewer', job: 32, title: 'Job 32', outcome: 'landed', finishedAt: 6_000 },
      { id: 'f0000004', role: 'worker', job: 32, title: 'Job 32', outcome: 'landed', finishedAt: 5_000 },
      { id: 'f0000003', role: 'reviewer', job: 31, title: 'Job 31', outcome: 'landed', finishedAt: 4_000 },
      { id: 'f0000002', role: 'worker', job: 31, title: 'Job 31', outcome: 'landed', finishedAt: 3_000 },
    ];
    // Starred WORK lives on page 2 to verify pagination neither duplicates nor jumps the count.
    const page2 = [
      { id: 'f0000001', role: 'pick', round: 1, title: '#31', outcome: 'picked', finishedAt: 2_000 },
      { id: WORK, role: 'worker', job: 30, title: 'Name the file', outcome: 'landed', finishedAt: 1_000 },
    ];

    const h1 = await open({
      url: `http://localhost:8787/?t=${PLAIN}`,
      width: 390,
      height: 844,
      history: true,
      extras: LAZY,
      replies: {
        '/api/iterate/subagents?id=abc123&limit=20': { ok: true, items: sixItems, total: 6, hasMore: false },
      },
    });
    win = h1.window as unknown as Window;
    await h1.emit(sync(PLAIN, [], [], {
      topics: [
        { id: PLAIN, title: 'Login page', lastAt: 1_000, unread: 0 },
        { id: MAIN, title: 'app', lastAt: 8_000, unread: 0, live: true, iterate: { id: 'abc123', role: 'main', row: rowSix } },
        { id: WORK, title: 'Job 33: Name the file', parent: MAIN, lastAt: 6_000, unread: 0, starred: true, iterate: { id: 'abc123', role: 'worker', job: 33, state: 'over' } },
        { id: NEXT, title: 'Job 34: Say why', parent: MAIN, lastAt: 7_500, unread: 0, running: true, iterate: { id: 'abc123', role: 'worker', job: 34 } },
      ],
      tv: 1,
    }));
    await h1.click('#expand-sidebar');
    await h1.click(`#topics [data-topic="${MAIN}"] .topic-fold`);
    await until('mobile lists remaining 5 inline', () => finishedRows(h1).length === 5);
    expect(finishedToggle(h1)).toBeNull();
    expect(finishedRows(h1).map((el) => el.getAttribute('data-iter-subagent'))).toEqual([
      'f0000005', 'f0000004', 'f0000003', 'f0000002', 'f0000001',
    ]);

    const h2 = await open({
      url: `http://localhost:8787/?t=${PLAIN}`,
      width: 390,
      height: 844,
      history: true,
      extras: LAZY,
      replies: {
        '/api/iterate/subagents?id=abc123&limit=20': { ok: true, items: page1, total: 7, hasMore: true, nextCursor: '3000:f0000002' },
        '/api/iterate/subagents?id=abc123&before=3000%3Af0000002&limit=20': { ok: true, items: page2, total: 7, hasMore: false },
      },
    });
    win = h2.window as unknown as Window;
    await h2.emit(sync(PLAIN, [], [], {
      topics: [
        { id: PLAIN, title: 'Login page', lastAt: 1_000, unread: 0 },
        { id: MAIN, title: 'app', lastAt: 8_000, unread: 0, live: true, iterate: { id: 'abc123', role: 'main', row: rowSeven } },
        { id: WORK, title: 'Job 30: Name the file', parent: MAIN, lastAt: 1_000, unread: 0, starred: true, iterate: { id: 'abc123', role: 'worker', job: 30, state: 'over' } },
        { id: NEXT, title: 'Job 34: Say why', parent: MAIN, lastAt: 7_500, unread: 0, running: true, iterate: { id: 'abc123', role: 'worker', job: 34 } },
      ],
      tv: 1,
    }));
    await h2.click('#expand-sidebar');
    await h2.click(`#topics [data-topic="${MAIN}"] .topic-fold`);
    await until('mobile shows collapsed Finished (6)', () => finishedToggle(h2) !== null);
    expect(finishedToggle(h2)?.textContent).toContain('6');
    expect(finishedToggle(h2)?.getAttribute('aria-expanded')).toBe('false');
    expect(h2.calls.filter((c) => c.path.includes('iterate/subagents'))).toHaveLength(0);

    await h2.click('#topics [data-iter-finished-toggle]');
    await until('mobile page 1 loaded', () => finishedRows(h2).length === 5);
    expect(finishedToggle(h2)?.textContent).toContain('6');
    expect(finishedMore(h2)).not.toBeNull();

    await h2.click('#topics [data-iter-finished-more]');
    await until('mobile page 2 loaded', () => finishedRows(h2).length === 6);
    expect(finishedToggle(h2)?.textContent).toContain('6');
    expect(finishedMore(h2)).toBeNull();
    expect(finishedRows(h2).map((el) => el.getAttribute('data-iter-subagent'))).toEqual([
      'f0000006', 'f0000005', 'f0000004', 'f0000003', 'f0000002', 'f0000001',
    ]);
  });
});

describe('finished job strip before workbench-extras loads', () => {
  it('shows bypassed, legacy, and unchecked-rejected wording from the initial bundle without leaking raw i18n keys', async () => {
    const inPlaceRow = { ...ROW, project: { dir: '/srv/book' } } as unknown as IteratePanelRow;
    const cases: Array<[Record<string, unknown>, string, string]> = [
      [{ key: '33', at: 1_000, outcome: 'landed', title: 'Name the file', delivery: 'none', verification: 'none', decision: 'bypassed' }, 'Over · Manually bypassed (not delivered)', '已经结束 · 人工放行（未交付）'],
      [{ key: '33', at: 1_000, outcome: 'landed', title: 'Name the file', delivery: 'delivered', verification: 'none', decision: 'bypassed' }, 'Over · Manually bypassed (not verified)', '已经结束 · 人工放行（未通过验收）'],
      [{ key: '33', at: 1_000, outcome: 'landed', title: 'Name the file' }, 'Over · Historical result needs check', '已经结束 · 历史结果待核对'],
      [{ key: '33', at: 1_000, outcome: 'rejected', title: 'Name the file', unchecked: true }, "Over · Failed the project's checks", '已经结束 · 项目自己的检查没过'],
    ];
    for (const [record, enWant, zhWant] of cases) {
      for (const [locale, want] of [['en', enWant], ['zh-CN', zhWant]] as const) {
        const h = await open({
          url: `http://localhost:8787/?t=${WORK}`,
          width: 1280,
          history: true,
          extras: LAZY,
          storage: { fh_lang: locale },
          replies: {
            '/api/iterate/records?id=abc123': { records: [record], more: false },
          },
        });
        win = h.window as unknown as Window;
        await h.emit(sync(WORK, [message('w1', '<p>done</p>')], [], {
          topics: [
            topic(PLAIN, 'Login page'),
            topic(MAIN, 'Iteration · sample-app', { live: true, iterate: { id: 'abc123', role: 'main', row: inPlaceRow } }),
            topic(WORK, 'Job 33: Name the file', { parent: MAIN, iterate: { id: 'abc123', role: 'worker', job: 33, state: 'over' } }),
          ],
          tv: 1,
        }));
        const stripState = (): string => h.doc.querySelector('#iterate-strip .it-state')?.textContent?.trim() ?? '';
        await until('finished job strip shows outcome', () => stripState().includes(' · '));
        expect(stripState()).toBe(want);
        expect(stripState()).not.toMatch(/\b(?:iter|iterate)\./);
        expect(h.calls.filter((c) => c.path.includes('iterate/records'))).toHaveLength(1);
      }
    }
  });
});
