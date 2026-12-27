import { describe, it, expect } from 'vitest';
import {
  tick,
  until,
  opens,
  sync,
  message,
  open,
  type Harness,
} from './page.dom.test-helpers.js';

const A = 'a1b2c3d4';
const B = 'b2c3d4e5';
const C = 'c3d4e5f6';
const GONE = 'd4e5f6a7';

const linkMsg = (id: string, target: string, label: string): Record<string, unknown> =>
  message(id, `<p>See <a href="?t=${target}" data-goto="${target}">${label}</a>.</p>`);

const list = (ids: string[]) =>
  ids.map((id, i) => ({
    id,
    title: `Topic ${id.slice(0, 2)}`,
    lastAt: 5000 - i * 100,
    live: true,
    running: false,
  }));

const waitPopstate = (h: Harness, timeoutMs = 100): Promise<boolean> =>
  new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      h.window.removeEventListener('popstate', onPop);
      resolve(false);
    }, timeoutMs);
    const onPop = (): void => {
      clearTimeout(timer);
      setTimeout(() => resolve(true), 0);
    };
    h.window.addEventListener('popstate', onPop, { once: true });
  });

const goBack = async (h: Harness): Promise<boolean> => {
  const landed = waitPopstate(h);
  h.window.history.back();
  const fired = await landed;
  await tick();
  return fired;
};

const goForward = async (h: Harness): Promise<boolean> => {
  const landed = waitPopstate(h);
  h.window.history.forward();
  const fired = await landed;
  await tick();
  return fired;
};

describe('webui page: browser back/forward for transcript topic links', () => {
  it('returns to A on Back after clicking a transcript link to B, keeping drafts, highlight, and supporting Forward', async () => {
    const h = await open({ url: `http://localhost:8787/?t=${A}`, width: 390, height: 844 });
    const topics = list([A, B, C]);
    await h.emit(sync(A, [linkMsg('m1', B, 'Topic B')], [A, B, C], { topics }));
    const lenBefore = h.window.history.length;

    const input = (): HTMLTextAreaElement => h.el('input') as HTMLTextAreaElement;
    input().value = 'draft in A';
    input().dispatchEvent(new h.window.Event('input', { bubbles: true }));

    await h.click('#log a[data-goto]');
    await opens(h, `api/events?t=${B}`);
    await h.emit(sync(B, [message('m2', '<p>in B</p>')], [A, B, C], { topics }));
    expect(h.window.location.search).toBe(`?t=${B}`);
    expect(h.window.history.length).toBe(lenBefore + 1);

    input().value = 'draft in B';
    input().dispatchEvent(new h.window.Event('input', { bubbles: true }));

    await goBack(h);
    await opens(h, `api/events?t=${A}`);
    await h.emit(sync(A, [linkMsg('m1', B, 'Topic B')], [A, B, C], { topics }));
    expect(h.window.location.search).toBe(`?t=${A}`);
    expect(input().value).toBe('draft in A');
    expect(h.doc.querySelector('.wb-topic-title')?.textContent?.trim()).toBe(`Topic ${A.slice(0, 2)}`);

    await goForward(h);
    await opens(h, `api/events?t=${B}`);
    await h.emit(sync(B, [message('m2', '<p>in B</p>')], [A, B, C], { topics }));
    expect(h.window.location.search).toBe(`?t=${B}`);
    expect(input().value).toBe('draft in B');

    await goBack(h);
    await opens(h, `api/events?t=${A}`);
    await h.emit(sync(A, [linkMsg('m1', B, 'Topic B')], [A, B, C], { topics }));
    await h.click('#expand-sidebar');
    await tick();
    expect(h.doc.querySelector(`.wb-sidebar [data-topic="${A}"]`)?.classList.contains('on')).toBe(true);
  });

  it('walks back step by step through chained transcript links A -> B -> C', async () => {
    const h = await open({ url: `http://localhost:8787/?t=${A}`, width: 390, height: 844 });
    const topics = list([A, B, C]);
    await h.emit(sync(A, [linkMsg('m1', B, 'B')], [A, B, C], { topics }));

    await h.click('#log a[data-goto]');
    await opens(h, `api/events?t=${B}`);
    await h.emit(sync(B, [linkMsg('m2', C, 'C')], [A, B, C], { topics }));

    await h.click('#log a[data-goto]');
    await opens(h, `api/events?t=${C}`);
    await h.emit(sync(C, [message('m3', '<p>at C</p>')], [A, B, C], { topics }));
    expect(h.window.location.search).toBe(`?t=${C}`);

    await goBack(h);
    await opens(h, `api/events?t=${B}`);
    await h.emit(sync(B, [linkMsg('m2', C, 'C')], [A, B, C], { topics }));
    expect(h.window.location.search).toBe(`?t=${B}`);

    await goBack(h);
    await opens(h, `api/events?t=${A}`);
    expect(h.window.location.search).toBe(`?t=${A}`);
  });

  it('does not add history entries when switching topics from the mobile drawer', async () => {
    const h = await open({ url: `http://localhost:8787/?t=${A}`, width: 390, height: 844 });
    const topics = list([A, B, C]);
    await h.emit(sync(A, [message('m1', '<p>at A</p>')], [A, B, C], { topics }));
    const lenStart = h.window.history.length;

    for (const next of [C, B, A]) {
      const landed = waitPopstate(h);
      await h.click('#expand-sidebar');
      await tick();
      await h.click(`#topics [data-topic="${next}"]`);
      await landed;
      await tick();
      await opens(h, `api/events?t=${next}`);
      await h.emit(sync(next, [message(`m-${next}`, `<p>at ${next}</p>`)], [A, B, C], { topics }));
    }

    expect(h.window.location.search).toBe(`?t=${A}`);
    // Drawer open/close reuses a single forward slot; pressing Back once leaves the page (no in-page popstate).
    expect(h.window.history.length).toBeLessThanOrEqual(lenStart + 1);
    expect(await goBack(h)).toBe(false);
  });

  it('returns to A (not B) after link A -> B followed by list switch B -> C', async () => {
    const h = await open({ url: `http://localhost:8787/?t=${A}`, width: 1280, height: 800 });
    const topics = list([A, B, C]);
    await h.emit(sync(A, [linkMsg('m1', B, 'B')], [A, B, C], { topics }));

    await h.click('#log a[data-goto]');
    await opens(h, `api/events?t=${B}`);
    await h.emit(sync(B, [message('m2', '<p>at B</p>')], [A, B, C], { topics }));

    await h.click(`#topics [data-topic="${C}"]`);
    await opens(h, `api/events?t=${C}`);
    await h.emit(sync(C, [message('m3', '<p>at C</p>')], [A, B, C], { topics }));
    expect(h.window.location.search).toBe(`?t=${C}`);

    await goBack(h);
    await opens(h, `api/events?t=${A}`);
    expect(h.window.location.search).toBe(`?t=${A}`);
  });

  it('dismisses the mobile drawer first on Back before returning to A', async () => {
    const h = await open({ url: `http://localhost:8787/?t=${A}`, width: 390, height: 844 });
    const topics = list([A, B]);
    await h.emit(sync(A, [linkMsg('m1', B, 'B')], [A, B], { topics }));

    await h.click('#log a[data-goto]');
    await opens(h, `api/events?t=${B}`);
    await h.emit(sync(B, [message('m2', '<p>at B</p>')], [A, B], { topics }));

    await h.click('#expand-sidebar');
    await tick();
    expect(h.doc.querySelector('.wb-shell')?.classList.contains('is-sidebar-open')).toBe(true);

    await goBack(h);
    expect(h.doc.querySelector('.wb-shell')?.classList.contains('is-sidebar-open')).toBe(false);
    expect(h.window.location.search).toBe(`?t=${B}`);

    await goBack(h);
    await opens(h, `api/events?t=${A}`);
    expect(h.window.location.search).toBe(`?t=${A}`);
  });

  it('returns to A on Back after following a link to a deleted topic history panel', async () => {
    const ref: { doc?: Document } = {};
    const h = await open({
      url: `http://localhost:8787/?t=${A}`,
      width: 390,
      height: 844,
      history: true,
      extras: {
        createHistoryPlugin: () => ({
          id: 'history',
          activate(ctx: { editors: { register(e: unknown): void } }) {
            ctx.editors.register({
              kind: 'history',
              title: () => 'History',
              component: () => {
                const element = ref.doc!.createElement('div');
                element.className = 'stub-history';
                return {
                  element,
                  init: (params: Record<string, unknown>) => {
                    element.dataset.topic = String(params.topic ?? '');
                  },
                  update() {},
                  dispose: () => element.remove(),
                };
              },
            });
          },
        }),
      },
      replies: { [`/api/history/read?topic=${GONE}`]: { ok: true, messages: [] } },
    });
    ref.doc = h.doc;
    const topics = list([A, B]);
    await h.emit(sync(A, [linkMsg('m1', GONE, 'Deleted')], [A, B], { topics }));

    await h.click('#log a[data-goto]');
    await until('history panel opens', () => Boolean(h.doc.querySelector(`.stub-history[data-topic="${GONE}"]`)));
    expect(h.window.location.search).toBe(`?t=${A}`);

    await goBack(h);
    await until('history panel closes', () => !h.doc.querySelector(`.stub-history[data-topic="${GONE}"]`));
    expect(h.window.location.search).toBe(`?t=${A}`);
  });

  it('stays on B without error when A was deleted before pressing Back', async () => {
    const h = await open({ url: `http://localhost:8787/?t=${A}`, width: 390, height: 844 });
    await h.emit(sync(A, [linkMsg('m1', B, 'B')], [A, B], { topics: list([A, B]) }));

    await h.click('#log a[data-goto]');
    await opens(h, `api/events?t=${B}`);
    await h.emit(sync(B, [message('m2', '<p>at B</p>')], [B], { topics: list([B]) }));

    await goBack(h);
    expect(h.window.location.search).toBe(`?t=${B}`);
    expect(h.doc.querySelector('#log')?.textContent).toContain('at B');
  });

  it('preserves solo query param and updates document.title on Back in a solo window', async () => {
    const h = await open({ url: `http://localhost:8787/?t=${A}&solo=1`, width: 900, height: 700 });
    const topics = [
      { id: A, title: 'Alpha', lastAt: 2000, live: true, running: false },
      { id: B, title: 'Beta', lastAt: 1000, live: true, running: false },
    ];
    await h.emit(sync(A, [linkMsg('m1', B, 'Beta')], [A, B], { topics }));
    expect(h.doc.title).toContain('Alpha');

    await h.click('#log a[data-goto]');
    await opens(h, `api/events?t=${B}`);
    await h.emit(sync(B, [message('m2', '<p>Beta body</p>')], [A, B], { topics }));
    expect(h.window.location.search).toBe(`?t=${B}&solo=1`);
    expect(h.doc.title).toContain('Beta');

    await goBack(h);
    await opens(h, `api/events?t=${A}`);
    expect(h.window.location.search).toBe(`?t=${A}&solo=1`);
    expect(h.doc.title).toContain('Alpha');
  });

  it('does not push a history entry when switching topics from the desktop list', async () => {
    const h = await open({ url: `http://localhost:8787/?t=${A}`, width: 1280, height: 800 });
    const topics = list([A, B, C]);
    await h.emit(sync(A, [message('m1', '<p>at A</p>')], [A, B, C], { topics }));
    const lenBefore = h.window.history.length;

    await h.click(`.wb-sidebar [data-topic="${B}"]`);
    await opens(h, `api/events?t=${B}`);
    await h.click(`.wb-sidebar [data-topic="${C}"]`);
    await opens(h, `api/events?t=${C}`);
    expect(h.window.location.search).toBe(`?t=${C}`);
    expect(h.window.history.length).toBe(lenBefore);
    expect(await goBack(h)).toBe(false);
  });
});
