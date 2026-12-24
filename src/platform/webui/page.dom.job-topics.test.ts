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
    topic(MAIN, 'Iteration · sample-app', { iterate: { id: 'abc123', role: 'main', row: ROW } }),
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
          topic(MAIN, 'Iteration · sample-app', { agent: { id: 'cc', harness: 'claude' }, iterate: { id: 'abc123', role: 'main', row: { ...ROW, status, phase, item: { n: 34, title: 'Say why', sentBack: 0, since: 1_000 }, topics: { main: MAIN, worker: NEXT, reviewer: CHECK } } } }),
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
