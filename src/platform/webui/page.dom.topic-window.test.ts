import { describe, it, expect } from 'vitest';
import { delivered, message, open, sync, tick, until, type Harness } from './page.dom.test-helpers.js';

const A = 'a1b2c3d4';
const B = 'b2c3d4e5';

interface Opened {
  readonly name: string;
  readonly features: string;
  readonly sentTo: string[];
}

/** jsdom has no pop-ups: record what the page asks for, answering as a browser does for a fresh one. */
function stubPopups(h: Harness, blocked = false): Opened[] {
  const opened: Opened[] = [];
  (h.window as unknown as { open: unknown }).open = (_url: string, name: string, features: string) => {
    if (blocked) return null;
    const entry: Opened = { name, features, sentTo: [] };
    opened.push(entry);
    return {
      location: { href: 'about:blank', replace: (to: string) => entry.sentTo.push(to) },
      focus: () => {},
    };
  };
  return opened;
}

function menuItem(h: Harness, menu: string, id: string): HTMLButtonElement | null {
  return h.doc.querySelector<HTMLButtonElement>(`${menu} [data-menu-id="${id}"]`);
}

describe('webui page: a topic in a window of its own', () => {
  it("opens one from a topic row's menu and from the topic's own menu", async () => {
    const h = await open({ width: 1440 });
    await delivered(h, sync(A, [message('w1', '<p>hello</p>')], [A, B]), `${A}.r.1`);
    const opened = stubPopups(h);

    await h.click(`[data-rm="topic:${B}"]`);
    const fromRow = menuItem(h, '.wb-topic-row-menu', 'topics.openInNewWindow');
    expect(fromRow?.textContent).toContain('Open in new window');
    fromRow!.click();
    await tick();
    expect(opened).toHaveLength(1);
    expect(opened[0]!.name).toBe(`fh-topic-${B}`);
    expect(opened[0]!.features).toMatch(/^popup,width=\d+,height=\d+$/);
    expect(opened[0]!.sentTo).toEqual([`http://localhost:8787/?t=${B}&solo=1`]);

    await h.click('.wb-topic-more');
    menuItem(h, '.wb-topic-title-menu', 'topic.title.openInNewWindow')!.click();
    await tick();
    expect(opened.map((o) => o.name)).toEqual([`fh-topic-${B}`, `fh-topic-${A}`]);
    expect(opened[1]!.sentTo).toEqual([`http://localhost:8787/?t=${A}&solo=1`]);
  });

  it('says so when the browser blocks the window', async () => {
    const h = await open({ width: 1440 });
    await delivered(h, sync(A, [], [A, B]), `${A}.r.0`);
    stubPopups(h, true);

    await h.click(`[data-rm="topic:${B}"]`);
    menuItem(h, '.wb-topic-row-menu', 'topics.openInNewWindow')!.click();
    await until('the blocked window is reported', () =>
      Boolean(h.doc.querySelector('.wb-toast:not([hidden])')?.textContent?.includes('blocked the new window')),
    );
  });

  it('offers no new window below desktop width, as there is no new tab there either', async () => {
    const h = await open({ width: 900 });
    await delivered(h, sync(A, [], [A, B]), `${A}.r.0`);
    await h.click('#expand-sidebar');
    await h.click(`[data-rm="topic:${B}"]`);
    expect(h.doc.querySelector('.wb-topic-row-menu [data-menu-id="topics.delete"]')).not.toBeNull();
    expect(menuItem(h, '.wb-topic-row-menu', 'topics.openInNewWindow')).toBeNull();
  });

  it("shows the topic alone, named in the window title, and leaves the main window's layout as it was", async () => {
    // The main window: B pinned in a tab of its own, which is saved as its layout.
    const main = await open({ width: 1440 });
    await delivered(main, sync(A, [], [A, B]), `${A}.r.0`);
    const row = main.doc.querySelector<HTMLElement>(`[data-topic="${B}"]`)!;
    row.dispatchEvent(new main.window.MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true }));
    await until('B opens in a tab', () => main.doc.querySelectorAll('.wb-topic-editor').length === 2);
    const saved = main.window.localStorage.getItem('aa_layout');
    expect(saved).toContain(B);

    const h = await open({ width: 760, url: `http://localhost:8787/?t=${A}&solo=1`, storage: { aa_layout: saved! } });
    expect(new URL(h.live().url, 'http://localhost').searchParams.getAll('t')).toEqual([A]);
    await delivered(h, sync(A, [message('w1', '<p>only A</p>')], [A, B]), `${A}.r.1`);

    const root = h.doc.getElementById('workbench-root')!;
    expect(root.classList.contains('wb-solo')).toBe(true);
    expect(h.doc.querySelector<HTMLElement>('.wb-sidebar')!.hidden).toBe(true);
    expect([...h.doc.querySelectorAll<HTMLElement>('.wb-topic-editor')].map((e) => e.dataset.topicId)).toEqual([A]);
    expect(h.doc.querySelector('.wb-shell')!.classList.contains('is-single-topic')).toBe(true);
    await until('the window is named after its topic', () => h.doc.title === `Topic ${A} · Chat`);

    await h.click('#expand-sidebar');
    expect(h.doc.querySelector<HTMLElement>('.wb-sidebar')!.hidden).toBe(true);

    await h.click('.wb-topic-more');
    expect(h.doc.querySelector('.wb-topic-title-menu [data-menu-id="topic.title.fork"]')).not.toBeNull();
    expect(menuItem(h, '.wb-topic-title-menu', 'topic.title.openInNewWindow')).toBeNull();

    // A renamed topic renames the window.
    await h.emit({ t: 'topics', topics: [{ id: A, title: 'Renamed', lastAt: 1000, running: false }], tv: 2 });
    await until('the window follows the rename', () => h.doc.title === 'Renamed · Chat');

    expect(h.window.localStorage.getItem('aa_layout')).toBe(saved);
    expect(h.window.location.search).toBe(`?t=${A}&solo=1`);
  });
});
