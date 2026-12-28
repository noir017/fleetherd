// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { sampleEntry, sampleItem, sampleIteration } from '../../../iterate.test-helpers.js';
import type { IterateRecord } from '../../../../../core/iterate.js';
import type { IteratePanelDetail, IteratePanelForm, IteratePanelNew } from '../../../../workbench.js';
import type { FhDropdownElement } from '../../components/index.js';
import { setLocale } from '../../i18n/index.js';
import type { TopicInfo } from '../../plugins/api.js';
import { MIN, NOW, openSetting, rig, type Rig, settle, text as textOf } from './rig.test-helpers.js';
import { iterateHere, iterateLine, iterateStateHere } from './words.js';

let r: Rig;
const start = async (details: IteratePanelDetail[] = [sampleIteration()], opts?: Parameters<typeof rig>[0]): Promise<Rig> => {
  r = await rig(opts);
  for (const d of details) r.panel.put(d);
  return r;
};
const said = (sel: string): string[] =>
  [...document.querySelectorAll(sel)].map((e) => (e.textContent ?? '').replace(/\s+/g, ' ').trim());
const menu = (): string[] => said('.fh-menu:not([hidden]) [data-menu-id]');
const pick = async (id: string): Promise<void> => {
  document.querySelector<HTMLButtonElement>(`[data-menu-id="iterate.${id}"]`)!.click();
  await settle();
};
const confirm = async (): Promise<void> => {
  document.querySelector<HTMLButtonElement>('[data-dialog-action="confirm"]')!.click();
  await settle();
};
const job = { n: 9, title: 'Say why a run was skipped', sentBack: 1, since: NOW - 26 * MIN };

beforeEach(() => setLocale('en'));
afterEach(() => {
  r.stop();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('the list of iterations', () => {
  it('says of each what it is at, for how long, and what waits; what needs the person comes first', async () => {
    await start([
      sampleIteration({ row: { id: 'ended1', name: 'over', status: 'ended' } }),
      sampleIteration({ row: { id: 'work01', name: 'busy', phase: 'check', wait: { why: 'turn', role: 'reviewer' }, item: job }, shelf: [sampleItem(7), sampleItem(8, { state: 'accepted' })] }),
      sampleIteration({ row: { id: 'ask001', name: 'asks', phase: 'work' }, asks: [{ id: 1, at: 1, question: 'Which one?', options: [] }] }),
      sampleIteration({ row: { id: 'none01', name: 'waits', phase: 'rest', wait: { why: 'none', until: NOW + 30 * MIN } } }),
      sampleIteration({ row: { id: 'paused', name: 'stuck', status: 'paused', pause: { why: 'errors', at: 1 } } }),
      sampleIteration({ row: { id: 'draft1', name: 'fresh', status: 'draft', wait: { why: 'draft' } } }),
      sampleIteration({ row: { id: 'slow01', name: 'slow', phase: 'rest', wait: { why: 'fruitless', until: NOW + 30 * MIN } } }),
      sampleIteration({ row: { id: 'lost01', name: 'lost', status: 'paused', pause: { why: 'fruitless', at: 1 } } }),
    ]);
    const v = await r.view();
    const rows = v.all('.it-row').map((e) => (e.textContent ?? '').replace(/\s+/g, ' ').trim());
    expect(rows.map((t) => t.split(' ')[0])).toEqual(['asks', 'stuck', 'lost', 'busy', 'waits', 'slow', 'fresh', 'over']);
    expect(rows[2]).toBe('lost Paused: several jobs in a row came to nothing 0 done today Tokens —');
    expect(rows[5]).toMatch(/^slow The last jobs came to nothing, picks again at \d/);
    expect(rows[3]).toBe('busy Job 9Say why a run was skipped Being checked · 26 min 0 done today Tokens — 1 to accept');
    expect(rows[0]).toContain('1 for you to decide');
    expect(rows[1]).toBe('stuck Paused: the machine or an agent broke down several jobs in a row 0 done today Tokens —');
    expect(rows[4]).toMatch(/^waits Found nothing worth doing, looks again at \d/);
    expect(rows[6]).toBe('fresh Settle the direction, then start it 0 done today Tokens —');
  });

  it('says that what is lined up waits for the person, and until when nothing else is looked for, with the button for that', async () => {
    const row = { topics: { main: 't1' }, phase: 'rest' as const, item: undefined };
    await start([
      sampleIteration({ row: { ...row, id: 'both01', name: 'both', wait: { why: 'entry', until: NOW + 30 * MIN } }, shelf: [sampleItem(7)] }),
      sampleIteration({ row: { ...row, id: 'only01', name: 'only', wait: { why: 'entry' } }, shelf: [sampleItem(7)] }),
    ]);
    const rows = (await r.view()).all('.it-row').map((e) => (e.textContent ?? '').replace(/\s+/g, ' ').trim());
    expect(rows[0]).toMatch(/^both Picks again at \d[\d:]*; the queue waits for you 0 done today Tokens — 1 to accept$/);
    expect(rows[1]).toBe('only What is lined up waits for jobs you have not taken 0 done today Tokens — 1 to accept');
    const go = async (id: string): Promise<number> => (await r.page({ id })).all('[data-it-over] [data-it-act="go"]').length;
    expect([await go('both01'), await go('only01')]).toEqual([1, 0]);
  });

  it('opens its page from a row, with the keys too, and what waits to be accepted from its count', async () => {
    await start([sampleIteration({ row: { topics: { main: 't1' } }, shelf: [sampleItem(7)] })]);
    const v = await r.view();
    const page = ['iterate', { id: 'abc123', title: 'sample-app' }, { id: 'iterate:abc123' }];
    await v.tap('.it-row');
    await v.tap('.it-row .topic-title');
    for (const key of ['Enter', ' ']) v.$('.it-row')!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    expect(r.openEditor.mock.calls).toEqual([page, page, page, page]);
    await v.tap('.it-tag.is-wait');
    expect(r.openEditor).toHaveBeenLastCalledWith('iterate', { id: 'abc123', tab: 'needs', title: 'sample-app' }, { id: 'iterate:abc123' });
    expect(r.openEditor).toHaveBeenCalledTimes(5);
    expect(r.openTopic).not.toHaveBeenCalled();

    const shown: Array<string | undefined> = [];
    Element.prototype.scrollIntoView = function (this: Element) {
      shown.push((this as HTMLElement).dataset.itPart);
    };
    onTestFinished(() => void delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView);
    const p = await r.page(r.openEditor.mock.calls.at(-1)![1]);
    await settle();
    expect(p.$('.fh-tab-btn[aria-selected="true"]')?.getAttribute('data-tab-id')).toBe('list');
    expect(shown).toEqual(['needs']);

    // Already open on the list tab: clicking the waiting count scrolls to the needs section again.
    shown.length = 0;
    await v.tap('.it-tag.is-wait');
    p.component.update!(r.openEditor.mock.calls.at(-1)![1]);
    await settle();
    expect(p.$('.fh-tab-btn[aria-selected="true"]')?.getAttribute('data-tab-id')).toBe('list');
    expect(shown).toEqual(['needs']);

    // Already open on another tab: clicking the waiting count switches back to list and scrolls to needs.
    await p.tap('[data-tab-id="direction"]');
    expect(p.$('.fh-tab-btn[aria-selected="true"]')?.getAttribute('data-tab-id')).toBe('direction');
    shown.length = 0;
    await v.tap('.it-tag.is-wait');
    p.component.update!(r.openEditor.mock.calls.at(-1)![1]);
    await settle();
    expect(p.$('.fh-tab-btn[aria-selected="true"]')?.getAttribute('data-tab-id')).toBe('list');
    expect(shown).toEqual(['needs']);
  });

  it.each(['[data-it-menu]', '.it-tag.is-wait'])('leaves Enter and Space on %s in a row to that button', async (button) => {
    await start([sampleIteration({ shelf: [sampleItem(7)] })]);
    const v = await r.view();
    for (const key of ['Enter', ' ']) {
      const press = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      v.$(button)!.dispatchEvent(press);
      // The browser turns a key nobody took into the button's own click.
      expect(press.defaultPrevented).toBe(false);
    }
    expect(r.openEditor).not.toHaveBeenCalled();
  });

  it.each([
    ['running' as const, 'list'],
    ['draft' as const, 'direction'],
  ])('leads from the row of a %s one to its %s, and back to the tab and the words left there', async (status, first) => {
    await start([sampleIteration({ row: { status, topics: { main: 't1' } } })]);
    const v = await r.view();
    await v.tap('.it-row');
    const input: unknown = r.openEditor.mock.calls[0]![1];
    const p = await r.page(input);
    const tab = (): string | null | undefined => p.$('.fh-tab-btn[aria-selected="true"]')?.getAttribute('data-tab-id');
    expect(tab()).toBe(first);
    await p.tap('[data-tab-id="direction"]');
    p.type('textarea[name=status]', 'half a sent');
    await v.tap('.it-row');
    p.component.update!(r.openEditor.mock.calls[1]![1]);
    await settle();
    expect([tab(), p.$<HTMLTextAreaElement>('textarea[name=status]')?.value]).toEqual(['direction', 'half a sent']);
  });

  it('marks the one whose page or topic is on screen, and none behind another tab', async () => {
    await start([
      sampleIteration({ row: { id: 'one', name: 'one', topics: { main: 't1', worker: 't2' } } }),
      sampleIteration({ row: { id: 'two', name: 'two', topics: { main: 't4' } } }),
    ]);
    const topic = (id: string, iteration: string, over: object = {}): TopicInfo =>
      ({ id, title: 'x', lastAt: 0, iterate: { id: iteration, role: 'worker', ...over } }) as TopicInfo;
    r.setTopics([topic('t1', 'one', { role: 'main' }), topic('t2', 'one', { job: 9 }), topic('t3', 'one', { job: 8, state: 'waiting' }), topic('t5', 'two', { job: 4, state: 'over' })]);
    const v = await r.view();
    const marked = (): string[] => v.all('.it-row.on').map((e) => e.dataset.iterate!);
    r.setOnScreen('t2');
    expect(marked()).toEqual(['one']);
    // A finished job's topic is one of its own as well, waiting for the person or over.
    r.setOnScreen('t3');
    expect(marked()).toEqual(['one']);
    r.setOnScreen('t5');
    expect(marked()).toEqual(['two']);
    // The page of the other covers it, though its topic is still the active one.
    r.setOnScreen();
    const p = await r.page({ id: 'two' });
    expect(marked()).toEqual(['two']);
    p.show(false);
    expect(marked()).toEqual([]);
    p.show(true);
    r.setOnScreen('t1');
    expect(marked()).toEqual(['one', 'two']);
  });

  it('offers a first one when there is none, says when the daemon has none to offer, and names what it could not read', async () => {
    await start([]);
    r.panel.problems = ['old.json: line 3 is not JSON'];
    const v = await r.view();
    expect(v.el.textContent).toContain('No iterations yet');
    expect(v.$('.fh-notice--err')?.textContent).toContain('old.json: line 3 is not JSON');
    v.all('button').find((b) => b.textContent?.trim() === 'New iteration')!.click();
    expect(r.openEditor).toHaveBeenCalledWith('iterate', {}, { id: 'iterate:new' });
    r.stop();
    document.body.innerHTML = '';
    await start([], { off: true });
    expect((await r.view()).el.textContent).toContain('not available on this gateway');
  });

  it('keeps what it had when the daemon cannot be reached, and says so', async () => {
    await start();
    const v = await r.view();
    r.cutOff();
    await r.registry.executeCommand('iterate.refresh');
    await settle();
    expect(v.all('.it-row')).toHaveLength(1);
    expect(v.$('.fh-notice--warn')?.textContent).toContain('offline');
  });

  it.each([
    [{ status: 'running' as const, item: job }, ['Pause', 'Drop this job…', 'Clear the main agent’s conversation…', 'Open its topic', 'Duplicate as new iteration', 'End…', 'Delete…']],
    [{ status: 'running' as const, phase: 'rest' as const, wait: { why: 'none' as const, until: NOW + MIN } }, ['Go on now', 'Pause', 'Clear the main agent’s conversation…', 'Open its topic', 'Duplicate as new iteration', 'End…', 'Delete…']],
    [{ status: 'paused' as const, pause: { why: 'person' as const, at: 1 } }, ['Go on', 'Clear the main agent’s conversation…', 'Open its topic', 'Duplicate as new iteration', 'End…', 'Delete…']],
    [{ status: 'ended' as const }, ['Start again', 'Open its topic', 'Duplicate as new iteration', 'Delete…']],
    [{ status: 'draft' as const }, ['Open its topic', 'Duplicate as new iteration', 'End…', 'Delete…']],
    [{ status: 'draft' as const, wait: { why: 'draft' as const } }, ['Have the main agent draft the direction again', 'Open its topic', 'Duplicate as new iteration', 'End…', 'Delete…']],
  ])('offers on a row what can be done to it now: %j', async (row, want) => {
    await start([sampleIteration({ row: { ...row, topics: { main: 't1' } } })]);
    const v = await r.view();
    await v.tap('[data-it-menu]');
    expect(menu()).toEqual(want);
  });

  it('leads from the menu to where the person is not: the topic from the list and the page, the page from a topic', async () => {
    await start([sampleIteration({ row: { status: 'ended', topics: { main: 't1' } } })]);
    const v = await r.view();
    await v.tap('[data-it-menu]');
    await pick('topic');
    expect(r.openTopic.mock.calls).toEqual([['t1']]);
    // What the strip over the composer runs.
    await r.registry.executeCommand('iterate.menu', 'abc123', v.el);
    expect(menu()).toEqual(['Start again', 'Jobs and settings', 'Duplicate as new iteration', 'Delete…']);
    await pick('page');
    expect(r.openEditor.mock.calls).toEqual([['iterate', { id: 'abc123', title: 'sample-app' }, { id: 'iterate:abc123' }]]);
    const p = await r.page();
    await p.tap('[data-it-act="menu"]');
    expect(menu()).toEqual(['Start again', 'Open its topic', 'Duplicate as new iteration', 'Delete…']);
  });

  it('runs a menu entry at once, and says why when it was refused', async () => {
    await start();
    const v = await r.view();
    await v.tap('[data-it-menu]');
    await pick('pause');
    expect(r.panel.calls).toEqual(['pause abc123 {"op":"pause"}']);
    expect(v.$('.it-row')?.textContent).toContain('Paused: you paused it');
    vi.spyOn(r.panel, 'op').mockResolvedValue({ ok: false, error: 'not in this state' });
    await v.tap('[data-it-menu]');
    await pick('resume');
    expect(r.notify).toHaveBeenCalledWith('not in this state');
  });

  it('clears the main agent\'s conversation only after asking, from the menu and from the line over the composer', async () => {
    await start();
    const v = await r.view();
    await v.tap('[data-it-menu]');
    await pick('clear');
    expect(said('.fh-dialog').join()).toMatch(/Clear the main agent’s conversation\?.*with the list, the direction/s);
    expect(r.panel.calls).toEqual([]);
    await confirm();
    expect(r.panel.calls).toEqual(['clear abc123 {"op":"clear"}']);
    void r.registry.executeCommand('iterate.clear', 'abc123');
    await settle();
    expect(r.panel.calls).toHaveLength(1);
    await confirm();
    expect(r.panel.calls).toHaveLength(2);
  });

  it('drops the job a person meant, with their reason, and not the one that came after it', async () => {
    await start([sampleIteration({ row: { item: job } })]);
    const v = await r.view();
    await v.tap('[data-it-menu]');
    await pick('skip');
    expect(said('.fh-dialog').join()).toContain('Say why a run was skipped');
    const why = document.querySelector<HTMLTextAreaElement>('#it-skip-why')!;
    why.value = ' not worth it ';
    why.dispatchEvent(new Event('input', { bubbles: true }));
    r.panel.change('abc123', (d) => (d.row.item = { ...job, n: 10 }));
    await r.registry.executeCommand('iterate.refresh');
    await confirm();
    expect(r.panel.calls).toEqual([]);
    expect(said('.fh-dialog').join()).toContain('Job 9 is over already.');
    r.panel.change('abc123', (d) => (d.row.item = job));
    await r.registry.executeCommand('iterate.refresh');
    await confirm();
    expect(r.panel.calls).toEqual(['skip abc123 {"op":"skip","item":9,"reason":"not worth it"}']);
    expect(document.querySelector('.fh-dialog')).toBeNull();
  });

  it('lists what a delete takes with it, and asks again when that has changed since', async () => {
    await start([sampleIteration({ shelf: [sampleItem(7, { title: 'Shorter start' }), sampleItem(8, { state: 'accepted' })] })]);
    const v = await r.view();
    await v.tap('[data-it-menu]');
    await pick('delete');
    expect(said('.it-dlg-list li')).toEqual(['Job 7 Shorter start']);
    expect(said('.fh-dialog').join()).toContain('1 accepted and not in main yet');
    r.panel.change('abc123', (d) => d.shelf.push(sampleItem(9, { title: 'One more' })));
    await confirm();
    expect(r.panel.all.size).toBe(1);
    expect(said('.fh-dialog').join()).toContain('It has changed since.');
    expect(said('.it-dlg-list li')).toEqual(['Job 7 Shorter start', 'Job 9 One more']);
    await confirm();
    expect(r.panel.calls.at(-1)).toBe('delete abc123 {"op":"delete","waiting":[7,9]}');
    expect(r.panel.all.size).toBe(0);
    expect(v.all('.it-row')).toHaveLength(0);
  });

  it('says what of it could not be deleted, for the person to do', async () => {
    await start();
    const v = await r.view();
    const { op } = r.panel;
    r.panel.op = async (id, o) => ({ ...(await op(id, o)), left: 'These files could not be deleted:\n/i/check/data/x' }) as Awaited<ReturnType<typeof op>>;
    await v.tap('[data-it-menu]');
    await pick('delete');
    await confirm();
    expect(said('.fh-dialog').join()).toContain('/i/check/data/x');
    await confirm();
    expect(said('.fh-dialog')).toEqual([]);
  });

  it('ends one only after a yes', async () => {
    await start([sampleIteration({ row: { item: job } })]);
    const v = await r.view();
    await v.tap('[data-it-menu]');
    await pick('end');
    expect(said('.fh-dialog').join()).toContain('Job 9 is dropped');
    expect(r.panel.calls).toEqual([]);
    await confirm();
    expect(r.panel.calls).toEqual(['end abc123 {"op":"end"}']);
  });

  it('reads the list again when a topic row of an iteration moves, and only then', async () => {
    await start();
    const v = await r.view();
    const row = (n: number) => ({ id: 't1', title: 'x', lastAt: 0, iterate: { id: 'abc123', role: 'main', row: { round: n } } });
    r.setTopics([row(3)]);
    await settle();
    r.panel.change('abc123', (d) => (d.row.name = 'renamed'));
    r.setTopics([{ ...row(3), title: 'another title' }]);
    await settle();
    expect(v.$('.topic-title')?.textContent).toBe('sample-app');
    r.setTopics([row(4)]);
    await settle();
    expect(v.$('.topic-title')?.textContent).toBe('renamed');
  });

  it('summarizes and filters iterations with deduplicated overlapping counts, excluding auto-recoverable waits from needs', async () => {
    await start([
      sampleIteration({ row: { id: 'p-ask', name: 'ask-app', status: 'running', phase: 'work' }, asks: [{ id: 1, at: NOW - 45 * MIN, question: 'Use SQLite?', options: [] }] }),
      sampleIteration({
        row: { id: 'p-blk', name: 'blk-app', status: 'running', phase: 'rest' },
        shelf: [
          sampleItem(12, { title: 'Fix migration', state: 'blocked', note: 'conflict in schema.sql', doneAt: NOW - 30 * MIN }),
          sampleItem(13, { title: 'Add index', state: 'waiting', doneAt: NOW - 10 * MIN }),
        ],
      }),
      sampleIteration({ row: { id: 'p-quota', name: 'quota-app', status: 'running', phase: 'work', wait: { why: 'quota', role: 'worker', until: NOW + 20 * MIN } } }),
      sampleIteration({ row: { id: 'p-hours', name: 'hours-app', status: 'running', phase: 'rest', wait: { why: 'hours', until: NOW + 60 * MIN } } }),
      sampleIteration({ row: { id: 'p-mach', name: 'mach-app', status: 'running', phase: 'work', wait: { why: 'machine' } } }),
      sampleIteration({ row: { id: 'p-userp', name: 'user-paused', status: 'paused', pause: { why: 'person', at: NOW - 5 * MIN } } }),
      sampleIteration({
        row: { id: 'p-shelfp', name: 'shelf-paused', status: 'paused', pause: { why: 'shelf', at: NOW - 20 * MIN } },
        shelf: [sampleItem(5, { title: 'Cleanup', state: 'waiting', doneAt: NOW - 25 * MIN })],
      }),
    ]);
    const v = await r.view();
    // 7 total; 3 need me (ask-app, blk-app, shelf-paused — NOT quota/hours/machine/user-paused); 5 running; 2 paused.
    expect(v.$('[data-it-filter="all"]')?.textContent).toContain('7');
    expect(v.$('[data-it-filter="needs"]')?.textContent).toContain('3');
    expect(v.$('[data-it-filter="running"]')?.textContent).toContain('5');
    expect(v.$('[data-it-filter="paused"]')?.textContent).toContain('2');

    // Attention group summarizes cross-project todo count (1 ask + 1 blocked + 1 remaining waiting + 1 shelf-paused waiting = 4, NOT double-counting shelf pause or blocked job) and oldest wait (45 min).
    const attnHead = textOf(v.$('.it-attn-head'));
    expect(attnHead).toContain('4');
    expect(attnHead).toContain('45 min');

    // Priority + earliest-wait ordering: priority-0 items (ask-app at -45m, blk-app at -30m) before priority-1 (shelf-paused at -25m).
    expect(v.all('.it-attn-card').map((c) => c.dataset.itAttn)).toEqual(['p-ask', 'p-blk', 'p-shelfp']);
    // Waiting entry uses the earliest non-blocked waiting job (-10 min), not the older blocked job (-30 min).
    expect(textOf(v.$('[data-it-attn="p-blk"] [data-it-attn-kind="blocked"] .it-attn-entry-wait'))).toBe('30 min');
    expect(textOf(v.$('[data-it-attn="p-blk"] [data-it-attn-kind="waiting"] .it-attn-entry-wait'))).toBe('10 min');
    // Auto-recoverable waits and person-paused are not in the attention group.
    expect(v.$('[data-it-attn="p-quota"]')).toBeNull();
    expect(v.$('[data-it-attn="p-hours"]')).toBeNull();
    expect(v.$('[data-it-attn="p-mach"]')).toBeNull();
    expect(v.$('[data-it-attn="p-userp"]')).toBeNull();

    // Filtering works and allows overlapping memberships.
    await v.tap('[data-it-filter="needs"]');
    expect(v.all('.it-row').map((e) => e.dataset.iterate)).toEqual(['p-ask', 'p-shelfp', 'p-blk']);
    await v.tap('[data-it-filter="running"]');
    expect(v.all('.it-row').map((e) => e.dataset.iterate)).toEqual(['p-ask', 'p-blk', 'p-quota', 'p-hours', 'p-mach']);
    await v.tap('[data-it-filter="paused"]');
    expect(v.all('.it-row').map((e) => e.dataset.iterate)).toEqual(['p-shelfp', 'p-userp']);
    await v.tap('[data-it-filter="all"]');
    expect(v.all('.it-row')).toHaveLength(7);
  });

  it('does not double-count an in-place held job that is also on the shelf', async () => {
    await start([
      sampleIteration({
        row: { id: 'p-ip', name: 'inplace', project: { dir: '/p/ip' }, status: 'running', held: { n: 4, title: 'Edit config', at: NOW - 15 * MIN, note: 'needs approval' } },
        shelf: [sampleItem(4, { title: 'Edit config', state: 'blocked', note: 'needs approval', doneAt: NOW - 15 * MIN })],
      }),
      sampleIteration({ row: { id: 'p-other', name: 'other', status: 'running' } }),
    ]);
    const v = await r.view();
    expect(v.$('[data-it-filter="needs"]')?.textContent).toContain('1');
    expect(v.all('[data-it-attn="p-ip"] .it-attn-entry')).toHaveLength(1);
    expect(textOf(v.$('.it-attn-head'))).toContain('1');
  });

  it('navigates directly to a blocked job, the needs section for waiting items, direction for direction asks, and the list for project name', async () => {
    await start([
      sampleIteration({
        row: { id: 'p-blk', name: 'blk-app', status: 'running', phase: 'rest' },
        shelf: [
          sampleItem(12, { title: 'Fix migration', state: 'blocked', note: 'conflict', doneAt: NOW - 30 * MIN }),
          sampleItem(13, { title: 'Add index', state: 'waiting', doneAt: NOW - 10 * MIN }),
        ],
      }),
      sampleIteration({
        row: { id: 'p-dir', name: 'dir-app', status: 'running', phase: 'work' },
        asks: [{ id: 2, at: NOW - 20 * MIN, question: 'Update scope?', options: [], direction: '# New' }],
      }),
    ]);
    const v = await r.view();
    // Clicking blocked item opens job 12 directly on list tab.
    await v.tap('[data-it-attn="p-blk"] [data-it-attn-kind="blocked"]');
    expect(r.openEditor).toHaveBeenLastCalledWith('iterate', { id: 'p-blk', tab: 'list', job: 12, title: 'blk-app' }, { id: 'iterate:p-blk' });
    // Clicking waiting count opens the needs section directly, from both the attention group and the project row.
    await v.tap('[data-it-attn="p-blk"] [data-it-attn-kind="waiting"]');
    expect(r.openEditor).toHaveBeenLastCalledWith('iterate', { id: 'p-blk', tab: 'needs', title: 'blk-app' }, { id: 'iterate:p-blk' });
    await v.tap('[data-iterate="p-blk"] .it-tag.is-wait');
    expect(r.openEditor).toHaveBeenLastCalledWith('iterate', { id: 'p-blk', tab: 'needs', title: 'blk-app' }, { id: 'iterate:p-blk' });
    // Clicking project name or row whitespace still opens the iteration page without forcing a tab.
    await v.tap('[data-iterate="p-blk"] .topic-title');
    expect(r.openEditor).toHaveBeenLastCalledWith('iterate', { id: 'p-blk', title: 'blk-app' }, { id: 'iterate:p-blk' });
    await v.tap('[data-iterate="p-blk"]');
    expect(r.openEditor).toHaveBeenLastCalledWith('iterate', { id: 'p-blk', title: 'blk-app' }, { id: 'iterate:p-blk' });
    // Clicking direction ask opens direction tab directly.
    await v.tap('[data-it-attn="p-dir"] [data-it-attn-kind="ask"]');
    expect(r.openEditor).toHaveBeenLastCalledWith('iterate', { id: 'p-dir', tab: 'direction', title: 'dir-app' }, { id: 'iterate:p-dir' });
    // Clicking project name opens the iteration page.
    await v.tap('[data-it-attn-open="p-blk"]');
    expect(r.openEditor).toHaveBeenLastCalledWith('iterate', { id: 'p-blk', title: 'blk-app' }, { id: 'iterate:p-blk' });

    // Opening the editor with tab: 'needs' activates list tab and scrolls to [data-it-part="needs"].
    const shown: Array<string | undefined> = [];
    Element.prototype.scrollIntoView = function (this: Element) {
      shown.push((this as HTMLElement).dataset.itPart);
    };
    onTestFinished(() => void delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView);
    const p = await r.page({ id: 'p-blk', tab: 'needs' });
    await settle();
    expect(p.$('.fh-tab-btn[aria-selected="true"]')?.textContent).toContain('Jobs');
    expect(p.$('[data-it-part="needs"]')).not.toBeNull();
    expect(shown).toEqual(['needs']);
  });

  it('omits the top filter bar and extra wrapper layer when only one iteration exists', async () => {
    await start([
      sampleIteration({
        row: { id: 'only1', name: 'solo', status: 'running' },
        shelf: [sampleItem(7, { title: 'Blocked job', state: 'blocked', note: 'conflict', doneAt: NOW - 12 * MIN })],
      }),
    ]);
    const v = await r.view();
    expect(v.$('.it-filter-bar')).toBeNull();
    expect(v.$('.it-attn-group')).toBeNull();
    expect(v.all('.it-row')).toHaveLength(1);
    // Direct entry for the blocked job is still reachable without an extra layer.
    await v.tap('[data-it-attn-kind="blocked"]');
    expect(r.openEditor).toHaveBeenLastCalledWith('iterate', { id: 'only1', tab: 'list', job: 7, title: 'solo' }, { id: 'iterate:only1' });
  });

  it('preserves filter, expand state, and scroll position when returning to the list', async () => {
    await start([
      sampleIteration({ row: { id: 'a1', name: 'alpha', status: 'running' }, shelf: [sampleItem(1, { doneAt: NOW - 10 * MIN })] }),
      sampleIteration({ row: { id: 'b2', name: 'beta', status: 'paused', pause: { why: 'person', at: NOW - 5 * MIN } } }),
    ]);
    const v = await r.view();
    await v.tap('[data-it-filter="needs"]');
    await v.tap('[data-it-attn-toggle]');
    expect(v.$('.it-attn-list')).toBeNull();
    const body = v.$('.fh-schedules-body')!;
    body.scrollTop = 140;
    body.dispatchEvent(new Event('scroll'));

    // Hide and show again (returning to list): display:none resets scrollTop to 0 before visibility callback fires.
    body.scrollTop = 0;
    v.show(false);
    v.show(true);
    // Simulate a layout/drawer hidden toggle right after visibility=true that resets scrollTop to 0 and fires scroll(0).
    body.scrollTop = 0;
    body.dispatchEvent(new Event('scroll'));
    await new Promise<void>((res) => requestAnimationFrame(() => requestAnimationFrame(() => res())));
    await settle();
    expect(v.$('[data-it-filter="needs"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(v.$('.it-attn-list')).toBeNull();
    expect(body.scrollTop).toBe(140);

    // Even when hidden and remounted (dispose sees scrollTop=0), state is restored.
    body.scrollTop = 0;
    const v2 = await r.view();
    expect(v2.$('[data-it-filter="needs"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(v2.$('.it-attn-list')).toBeNull();
    expect(v2.$('.fh-schedules-body')!.scrollTop).toBe(140);

    // Once restoration settles, an intentional user scroll back to 0 is saved.
    await new Promise<void>((res) => requestAnimationFrame(() => requestAnimationFrame(() => res())));
    const body2 = v2.$('.fh-schedules-body')!;
    body2.scrollTop = 0;
    body2.dispatchEvent(new Event('scroll'));
    v2.show(false);
    v2.show(true);
    await new Promise<void>((res) => requestAnimationFrame(() => requestAnimationFrame(() => res())));
    expect(body2.scrollTop).toBe(0);
  });

  it('freezes list redraw during pointer interaction so a refresh cannot move the button under the user', async () => {
    await start([
      sampleIteration({ row: { id: 'a1', name: 'alpha', status: 'running' }, asks: [{ id: 1, at: NOW - 20 * MIN, question: 'First?', options: [] }] }),
      sampleIteration({ row: { id: 'b2', name: 'beta', status: 'running' }, asks: [{ id: 2, at: NOW - 10 * MIN, question: 'Second?', options: [] }] }),
    ]);
    const v = await r.view();
    const firstBtn = v.$('[data-it-attn="a1"] [data-it-attn-kind="ask"]')!;
    firstBtn.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    // While pressed, a1's ask is resolved on the server and a refresh arrives.
    r.panel.change('a1', (d) => (d.asks = []));
    await r.registry.executeCommand('iterate.refresh');
    await settle();
    // The button must still be in the DOM until pointer interaction ends.
    expect(v.$('[data-it-attn="a1"] [data-it-attn-kind="ask"]')).toBe(firstBtn);
    document.dispatchEvent(new Event('pointerup', { bubbles: true }));
    await settle();
    // After pointerup, the deferred paint flushes and a1 leaves the attention group.
    expect(v.$('[data-it-attn="a1"]')).toBeNull();
  });

  it('shows doneToday and today token usage on every row (single and multi-project, en and zh-CN) without fetching per-row detail', async () => {
    const todayDay = new Date(NOW).toISOString().slice(0, 10);
    const yesterdayDay = new Date(NOW - 86_400_000).toISOString().slice(0, 10);
    const tok = (total: number) => ({ total, input: total, cacheRead: 0, cacheWrite: 0, output: 0 });
    await start([
      sampleIteration({
        row: { id: 'p-none', name: 'no-rec', tz: 'UTC', counts: { candidate: 0, rough: 0, queued: 0, doing: 0, waiting: 0, doneToday: 0 } },
        // Yesterday spent only: must NOT leak cumulative usage as today's usage.
        spent: { since: NOW - 86_400_000, roles: { worker: { turns: 2, agents: 1, tokens: tok(88_000) } }, daily: [{ day: yesterdayDay, spent: { turns: 2, agents: 1, tokens: tok(88_000) } }] },
      }),
      sampleIteration({
        row: { id: 'p-zero', name: 'exact-zero', tz: 'UTC', counts: { candidate: 0, rough: 0, queued: 0, doing: 0, waiting: 0, doneToday: 1 } },
        spent: { since: NOW, roles: { main: { turns: 1, agents: 1, tokens: tok(0) } }, daily: [{ day: todayDay, spent: { turns: 1, agents: 1, tokens: tok(0) } }] },
      }),
      sampleIteration({
        row: { id: 'p-unrep', name: 'unreported', tz: 'UTC', counts: { candidate: 0, rough: 0, queued: 0, doing: 0, waiting: 0, doneToday: 2 } },
        spent: { since: NOW, roles: { worker: { turns: 1, agents: 1, tokensShort: true } }, daily: [{ day: todayDay, spent: { turns: 1, agents: 1, tokensShort: true } }] },
      }),
      sampleIteration({
        row: { id: 'p-short', name: 'partial', tz: 'UTC', counts: { candidate: 0, rough: 0, queued: 0, doing: 0, waiting: 1, doneToday: 3 } },
        settings: { dailyTokenBudget: 50_000 },
        spent: { since: NOW, roles: { worker: { turns: 2, agents: 1, tokens: tok(4_500), tokensShort: true } }, daily: [{ day: todayDay, spent: { turns: 2, agents: 1, tokens: tok(4_500), tokensShort: true } }] },
        shelf: [sampleItem(7)],
      }),
      sampleIteration({
        row: { id: 'p-cap', name: 'capped', tz: 'UTC', counts: { candidate: 0, rough: 0, queued: 0, doing: 0, waiting: 0, doneToday: 4 } },
        settings: { dailyTokenBudget: 10_000 },
        spent: { since: NOW, roles: { worker: { turns: 2, agents: 1, tokens: tok(10_500) } }, daily: [{ day: todayDay, spent: { turns: 2, agents: 1, tokens: tok(10_500) } }] },
      }),
      sampleIteration({
        row: { id: 'p-nonecap', name: 'none-cap', tz: 'UTC', counts: { candidate: 0, rough: 0, queued: 0, doing: 0, waiting: 0, doneToday: 0 } },
        settings: { dailyTokenBudget: 25_000 },
      }),
      sampleIteration({
        row: { id: 'p-unrepcap', name: 'unrep-cap', tz: 'UTC', counts: { candidate: 0, rough: 0, queued: 0, doing: 0, waiting: 0, doneToday: 1 } },
        settings: { dailyTokenBudget: 25_000 },
        spent: { since: NOW, roles: { worker: { turns: 1, agents: 1, tokensShort: true } }, daily: [{ day: todayDay, spent: { turns: 1, agents: 1, tokensShort: true } }] },
      }),
    ]);
    const v = await r.view();
    // Rendering the list must not issue per-row /api/iterate/one requests.
    expect(r.asked('/api/iterate/one')).toEqual([]);
    const meta = (id: string) => textOf(v.$(`[data-iterate="${id}"] [data-it-today]`));
    expect(meta('p-none')).toBe('0 done today Tokens —');
    expect(meta('p-zero')).toBe('1 done today Tokens 0');
    expect(meta('p-unrep')).toBe('2 done today Tokens not reported');
    // Waiting item is NOT double-counted into doneToday (stays 3, matching counts.doneToday).
    expect(meta('p-short')).toBe('3 done today Tokens at least 4,500 / 50,000');
    expect(meta('p-cap')).toBe('4 done today Tokens 10,500 / 10,000');
    expect(meta('p-nonecap')).toBe('0 done today Tokens — / 25,000');
    expect(meta('p-unrepcap')).toBe('1 done today Tokens not reported / 25,000');
    expect(v.$('[data-iterate="p-cap"] [data-it-today-tokens]')?.classList.contains('is-reached')).toBe(true);

    setLocale('zh-CN');
    await settle();
    expect(meta('p-none')).toBe('今天做完 0 件 token —');
    expect(meta('p-zero')).toBe('今天做完 1 件 token 0');
    expect(meta('p-unrep')).toBe('今天做完 2 件 token 未上报');
    expect(meta('p-short')).toBe('今天做完 3 件 token 至少 4,500 / 50,000');
    expect(meta('p-cap')).toBe('今天做完 4 件 token 10,500 / 10,000');
    expect(meta('p-nonecap')).toBe('今天做完 0 件 token — / 25,000');
    expect(meta('p-unrepcap')).toBe('今天做完 1 件 token 未上报 / 25,000');

    // Single-project list also shows doneToday and today token usage on its row.
    setLocale('en');
    r.stop();
    document.body.innerHTML = '';
    await start([
      sampleIteration({
        row: { id: 'solo1', name: 'solo', tz: 'UTC', counts: { candidate: 0, rough: 0, queued: 0, doing: 0, waiting: 0, doneToday: 2 } },
        spent: { since: NOW, roles: { worker: { turns: 1, agents: 1, tokens: tok(1_250) } }, daily: [{ day: todayDay, spent: { turns: 1, agents: 1, tokens: tok(1_250) } }] },
      }),
    ]);
    const soloView = await r.view();
    expect(textOf(soloView.$('[data-iterate="solo1"] [data-it-today]'))).toBe('2 done today Tokens 1,250');
  });

  it('notifies already-handled and refreshes without opening or misclicking when an item was handled elsewhere', async () => {
    await start([
      sampleIteration({
        row: { id: 'a1', name: 'alpha', status: 'running' },
        shelf: [sampleItem(12, { title: 'Fix bug', state: 'blocked', note: 'conflict', doneAt: NOW - 20 * MIN })],
      }),
      sampleIteration({
        row: { id: 'b2', name: 'beta', status: 'running' },
        shelf: [sampleItem(3, { title: 'Next job', state: 'blocked', note: 'conflict', doneAt: NOW - 10 * MIN })],
      }),
    ]);
    const v = await r.view();
    // Another device already accepted job 12 before this tab refreshed.
    r.panel.change('a1', (d) => (d.shelf = []));
    // User taps the stale blocked entry for job 12.
    await v.tap('[data-it-attn="a1"] [data-it-attn-kind="blocked"]');
    expect(r.openEditor).not.toHaveBeenCalled();
    expect(textOf(v.$('.fh-schedules-notice'))).toMatch(/already handled/i);
    // List refreshed so the stale item is gone, and b2 was never misclicked.
    expect(v.$('[data-it-attn="a1"]')).toBeNull();
    expect(v.$('[data-it-attn="b2"]')).not.toBeNull();
  });

  it('treats a waiting entry as already handled when all regular waiting jobs were cleared and only a blocked job remains', async () => {
    await start([
      sampleIteration({
        row: { id: 'a1', name: 'alpha', status: 'running' },
        shelf: [
          sampleItem(12, { title: 'Blocked job', state: 'blocked', note: 'conflict', doneAt: NOW - 36 * MIN }),
          sampleItem(13, { title: 'Ready job A', state: 'waiting', doneAt: NOW - 16 * MIN }),
          sampleItem(14, { title: 'Ready job B', state: 'waiting', doneAt: NOW - 10 * MIN }),
        ],
      }),
      sampleIteration({ row: { id: 'b2', name: 'beta', status: 'running' } }),
    ]);
    const v = await r.view();
    expect(v.$('[data-it-attn="a1"] [data-it-attn-kind="waiting"]')).not.toBeNull();
    // Another device accepted #13 and #14, leaving only blocked #12.
    r.panel.change('a1', (d) => (d.shelf = d.shelf.filter((i) => i.n === 12)));
    await v.tap('[data-it-attn="a1"] [data-it-attn-kind="waiting"]');
    expect(r.openEditor).not.toHaveBeenCalled();
    expect(textOf(v.$('.fh-schedules-notice'))).toMatch(/already handled/i);
    expect(v.$('[data-it-attn="a1"] [data-it-attn-kind="waiting"]')).toBeNull();
    expect(v.$('[data-it-attn="a1"] [data-it-attn-kind="blocked"]')).not.toBeNull();
  });
});

/** What is set, as its row says it, and what the row has to tell besides. */
const rowOf = (p: Awaited<ReturnType<Rig['page']>>, id: string): string => textOf(p.$(`[data-group-item="${id}"] .fh-mgroup-val`));
const noteOf = (p: Awaited<ReturnType<Rig['page']>>, id: string): string => textOf(p.$(`[data-group-item="${id}"] .fh-mgroup-note`));
const chooseAgent = async (p: Awaited<ReturnType<Rig['page']>>, role: string, agent: string): Promise<void> => {
  const s = await openSetting(p, role);
  await s.chooseAgent(role, agent);
  await s.save();
};

describe('a new iteration', () => {
  const FORM: Partial<IteratePanelForm> = {
    agents: [{ id: 'alpha' }, { id: 'beta', asks: true }, { id: 'gamma', host: 'myhost' }],
    defaults: { main: { agent: 'alpha', model: 'large' }, worker: { agent: 'alpha' }, reviewer: { agent: 'beta' } },
  };
  type Page = Awaited<ReturnType<Rig['page']>>;
  const chooseHost = async (p: Page, value: string): Promise<void> => {
    const d = p.$<FhDropdownElement>('#it-new-host')!;
    d.value = value;
    d.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
  };

  it('needs only a directory: everything else is filled in and follows the defaults', async () => {
    await start([], { form: FORM });
    const p = await r.page({});
    expect([rowOf(p, 'main'), rowOf(p, 'merge')]).toEqual(['Default · alpha · large', 'Documents only']);
    expect(p.$('.agent-card')).toBeNull();
    await p.tap('[data-it-act="create"]');
    expect(p.$('.it-noticebar')?.textContent).toContain('Choose the project directory.');
    p.type('#it-new-dir', ' /home/me/projects/app ');
    await p.tap('[data-it-act="create"]');
    const [made] = r.panel.calls;
    expect(JSON.parse(made!.slice('new - '.length))).toEqual({
      dir: '/home/me/projects/app',
      roles: { main: { follow: true }, worker: { follow: true }, reviewer: { follow: true } },
      settings: { merge: 'docs', quotaFloor: r.panel.form().settings.quotaFloor, cardAt: '09:00', checks: [] },
    });
    expect(p.close).toHaveBeenCalled();
    expect(r.openEditor).toHaveBeenCalledWith('iterate', { id: 'new000', tab: 'direction', title: 'app' }, { id: 'iterate:new000' });
  });

  it('takes an agent of its own for a role, with a model and an effort', async () => {
    await start([], { form: FORM });
    const p = await r.page({});
    p.type('#it-new-dir', '/home/me/projects/app');
    const s = await openSetting(p, 'worker');
    expect(s.$('#it-new-worker-model')).toBeNull();
    await s.chooseAgent('worker', 'beta');
    expect(textOf(s.$('.ap-chosen'))).toBe('beta');
    s.type('worker-model', 'large');
    await s.press('[data-seg-value="high"]');
    await s.save();
    expect(rowOf(p, 'worker')).toBe('beta · large · high');
    expect(noteOf(p, 'worker')).toContain('beta is set to ask before it acts; ignore this if');
    const reviewer = await openSetting(p, 'reviewer');
    expect(textOf(reviewer.el)).toContain('The same agent as the worker.');
    await reviewer.save();
    await p.tap('[data-it-act="create"]');
    expect(JSON.parse(r.panel.calls[0]!.slice('new - '.length)).roles.worker).toEqual({ follow: false, agent: 'beta', model: 'large', effort: 'high' });
  });

  it('asks for agents on the project’s machine when the default is on another', async () => {
    await start([], { form: FORM });
    const p = await r.page({});
    await chooseHost(p, 'myhost');
    expect([rowOf(p, 'main'), noteOf(p, 'main')]).toEqual(['Choose one', 'The default (alpha · large) is on another machine']);
    expect(p.$('[data-group-item="main"]')?.classList.contains('is-own')).toBe(true);
    const s = await openSetting(p, 'main');
    await s.press('#it-new-main');
    expect(s.$<HTMLButtonElement>('[data-agent=""]')?.disabled).toBe(true);
    expect([...s.el.querySelectorAll<HTMLElement>('[data-agent]')].map((b) => b.dataset.agent)).toEqual(['', 'gamma']);
    await s.save();
    expect(s.bad()).toBe('Main agent: choose one on the project’s machine.');
    await s.press('[data-agent="gamma"]');
    await s.save();
    expect([rowOf(p, 'main'), noteOf(p, 'main')]).toEqual(['gamma', '']);
    p.type('#it-new-dir', '/srv/app');
    await p.tap('[data-it-act="create"]');
    expect(p.$('.it-noticebar')?.textContent).toContain('Worker: choose one on the project’s machine.');
    expect(r.panel.calls).toEqual([]);
    for (const role of ['worker', 'reviewer']) await chooseAgent(p, role, 'gamma');
    await p.tap('[data-it-act="create"]');
    expect(JSON.parse(r.panel.calls[0]!.slice('new - '.length))).toMatchObject({ host: 'myhost', dir: '/srv/app' });
  });

  it('finds the directory by clicking through the folders, and folds it into a line that opens again', async () => {
    await start([], { form: FORM });
    const p = await r.page({});
    const open = (): string[] => p.all('.wd-open .wd-name').map((e) => e.textContent!);
    expect(open()).toEqual(['listed', 'locked']);
    await p.tap('[data-wd-browse="/home/me/projects/locked"]');
    expect(p.$('.wd-err')?.textContent).toBe('/home/me/projects/locked: permission denied');
    expect(open()).toEqual(['listed', 'locked']);
    await p.tap('[data-wd-browse="/home/me/projects/listed"]');
    expect(p.$('.wd-err')).toBeNull();
    await p.tap('.wd-up');
    await p.tap('.wd-row [data-wd-pick="/home/me/projects/listed"]');
    expect(p.$('.wd-path')?.textContent).toBe('/home/me/projects/listed');
    expect(p.$('.wd-row')).toBeNull();
    expect(p.$('#it-new-dir')).toBeNull();
    await p.tap('.wd-change');
    expect(p.$('.wd-row.on .wd-name')?.textContent).toBe('listed');
    expect(p.$<HTMLInputElement>('#it-new-dir')?.value).toBe('/home/me/projects/listed');
    // Enter takes what is typed; it does not send the form.
    p.type('#it-new-dir', '/srv/typed ');
    p.$('#it-new-dir')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(p.$('.wd-path')?.textContent).toBe('/srv/typed');
    expect(r.panel.calls).toEqual([]);
    await p.tap('[data-it-act="create"]');
    expect(JSON.parse(r.panel.calls[0]!.slice('new - '.length))).toMatchObject({ dir: '/srv/typed' });
  });

  it('forgets the directory and the three choices with the machine they were on, and nothing else', async () => {
    await start([], { form: FORM });
    const p = await r.page({});
    await p.tap('.wd-row [data-wd-pick="/home/me/projects/listed"]');
    await chooseAgent(p, 'worker', 'beta');
    p.type('#it-new-direction', 'Start with the tests.');
    await (await openSetting(p, 'lines')).take('2');
    const setup = await openSetting(p, 'setup');
    setup.type('setup', 'npm ci');
    await setup.save();
    await chooseHost(p, 'myhost');
    expect(p.$('.wd-path')).toBeNull();
    expect(p.$('.wd-picker')?.getAttribute('data-wd-agent')).toBe('gamma');
    expect(p.$<HTMLInputElement>('#it-new-dir')?.value).toBe('');
    expect([rowOf(p, 'worker'), noteOf(p, 'worker')]).toEqual(['Choose one', 'The default (alpha) is on another machine']);
    expect([p.$<HTMLTextAreaElement>('#it-new-direction')?.value, rowOf(p, 'lines'), rowOf(p, 'setup')]).toEqual(['Start with the tests.', '2 jobs', 'npm ci']);
    await chooseHost(p, '');
    expect([rowOf(p, 'worker'), noteOf(p, 'worker')]).toEqual(['Default · alpha', '']);
  });

  it('keeps open what is open, and what is typed, through everything that redraws the form', async () => {
    await start([], { form: FORM });
    const p = await r.page({});
    const input = p.$<HTMLInputElement>('#it-new-dir')!;
    input.focus();
    p.type('#it-new-dir', '/home/me/pro');
    const s = await openSetting(p, 'worker');
    await s.press('#it-new-worker');
    const card = s.$('[data-agent="beta"]')!;
    const row = p.$('.wd-row')!;
    card.focus();
    r.setTopics([{ id: 't9', title: 'x', lastAt: 0, dir: { name: 'new', path: '/home/me/new' } } as TopicInfo]);
    await r.registry.executeCommand('iterate.refresh');
    p.type('#it-new-direction', 'Start with the tests.');
    await settle();
    expect(document.activeElement).toBe(card);
    expect(p.$('.wd-row')).toBe(row);
    expect(p.$('#it-new-dir')).toBe(input);
    expect(input.value).toBe('/home/me/pro');
  });

  it('suggests the directories topics work in, then what is in the folder typed', async () => {
    await start([], { form: FORM });
    r.setTopics([
      { id: 't1', title: 'x', lastAt: 0, dir: { name: 'used', path: '/home/me/projects/used' } } as TopicInfo,
      { id: 't2', title: 'x', lastAt: 0, dir: { name: 'far', path: '/srv/far', host: 'myhost' } } as TopicInfo,
    ]);
    const p = await r.page({});
    p.$('#it-new-dir')!.dispatchEvent(new Event('focus'));
    await settle();
    expect(p.all('fh-combobox:has(#it-new-dir) option').map((o) => (o as HTMLOptionElement).value)).toEqual(['/home/me/projects/used', '/home/me/projects/listed', '/home/me/projects/locked']);
  });

  it('stays as it was when the daemon refuses, with the reason in sight', async () => {
    await start([], { form: FORM });
    const p = await r.page({});
    p.type('#it-new-dir', '/home/me/not-a-repo');
    await p.tap('[data-it-act="create"]');
    expect(p.$('.it-noticebar')?.textContent).toContain('/home/me/not-a-repo is not in a git repository');
    expect(p.$<HTMLInputElement>('#it-new-dir')?.value).toBe('/home/me/not-a-repo');
    expect(p.close).not.toHaveBeenCalled();
  });
});

describe('the list', () => {
  const NEXT = [
    sampleEntry(12, { title: 'Show progress on export', source: 'person', at: NOW - 120 * MIN, touches: ['src/run.ts', 'src/bar.ts'] }),
    sampleEntry(11, { title: 'Sort by date', at: NOW - 30 * MIN, touches: ['src/sort/'] }),
    sampleEntry(14, { title: 'Faster start', state: 'rough', source: 'schedule', words: 'Faster start\nIt took 9 s today.' }),
    sampleEntry(15, { title: 'A typo in the help', state: 'candidate', source: 'check' }),
  ];
  const busy = (over: Parameters<typeof sampleIteration>[0] = {}): IteratePanelDetail =>
    sampleIteration({ shelf: [sampleItem(7, { title: 'Shorter start', doneAt: NOW - MIN })], entries: NEXT, ...over, row: { phase: 'check', item: job, topics: { main: 't1', worker: 't2' }, ...over.row } });
  const text = (e: Element | null | undefined): string => (e?.textContent ?? '').replace(/\s+/g, ' ').trim();
  type Page = Awaited<ReturnType<Rig['page']>>;
  const next = (p: Page): string[] => p.all('[data-it-sort] > [data-it-next]').map((e) => e.dataset.itNext!);
  const there = (): number[] => r.panel.all.get('abc123')!.entries.filter((e) => e.state === 'queued' || e.state === 'rough').map((e) => e.n);
  const hears = async (patch: (d: IteratePanelDetail) => void): Promise<void> => {
    r.panel.change('abc123', (d) => {
      patch(d);
      d.row.round++;
    });
    await r.registry.executeCommand('iterate.refresh');
    await settle();
  };

  it('has from top to bottom where it stands, what needs the person, what is done now, what comes next and what is over', async () => {
    await start([busy({ asks: [{ id: 1, at: 1, question: 'Which one?', options: [] }], row: { counts: { candidate: 0, rough: 0, queued: 0, doing: 0, waiting: 0, doneToday: 3 } } })]);
    r.panel.older.set('abc123', [{ key: '6', at: NOW, outcome: 'landed', title: 'Clearer error' }]);
    const p = await r.page();
    expect(p.all('.it-tabs [data-tab-id]').map((e) => e.dataset.tabId)).toEqual(['list', 'direction', 'settings']);
    expect(p.all('[data-it-over], [data-it-part]').map((e) => e.dataset.itPart ?? 'over')).toEqual(['over', 'needs', 'doing', 'next', 'done']);
    expect(text(p.$('.it-over-head'))).toBe('Being checked 3 done today Pause');
    expect(['needs', 'doing', 'next'].map((part) => text(p.$(`[data-it-part="${part}"] .it-h`)))).toEqual(['Needs you 2', 'Under way 1', 'Up next 3']);
    expect(p.$('[data-it-part="needs"]')?.textContent).toContain('Which one?');
    expect(p.$('[data-it-part="doing"] [data-it-line="9"]')?.textContent).toContain('Being checked · 26 min · sent back 1×');
    expect(p.$('[data-it-part="done"] [data-it-rec="6"]')?.textContent).toContain('Clearer error');
  });

  it('says of each that comes next what it waits for and where it is from', async () => {
    await start([busy()]);
    const p = await r.page();
    const says = (n: number): string => text(p.$(`[data-it-next="${n}"] .it-next-sub`));
    expect(says(12)).toBe('waits for you to accept job 7, which changes the same place added by you · 2h ago src/run.ts +1');
    expect(says(11)).toBe('waits its turn from the main agent · 30m ago src/sort/');
    expect(says(14)).toMatch(/^to be worked out when jobs are picked from a scheduled task/);
    expect(p.$('[data-it-next="14"] .fh-pill')?.textContent).toBe('Rough');
    await hears((d) => Object.assign(d.row, { status: 'paused', pause: { why: 'person', at: 1 } }));
    expect(says(11)).toMatch(/^waits, paused/);
    await hears((d) => {
      Object.assign(d.row, { status: 'running', item: { ...job, n: 9 } });
      d.shelf = [];
      d.entries.find((e) => e.n === 9)!.touches = ['src/sort/list.ts'];
    });
    expect(says(11)).toMatch(/^waits for job 9, which/);
  });

  it('names the scheduled task one came from and when, and opens it', async () => {
    const own = { state: 'rough' as const, source: 'schedule' as const, words: 'E1' };
    await start([
      busy({
        entries: [
          sampleEntry(20, { ...own, title: 'Nightly check', at: NOW - 60 * MIN, task: { id: 'a1b2c3', name: 'Nightly check' } }),
          sampleEntry(21, { ...own, title: 'Old check', at: NOW - 5 * MIN, task: { id: 'ffffff' } }),
        ],
      }),
    ]);
    const open = vi.fn();
    r.registry.commands.register('schedules.open', open);
    const p = await r.page();
    const says = (n: number): string => text(p.$(`[data-it-next="${n}"] .it-next-sub`));
    expect(says(20)).toBe('to be worked out when jobs are picked from the scheduled task Nightly check · 1h ago');
    // Deleted since: there is nothing to open.
    expect(says(21)).toBe('to be worked out when jobs are picked from the scheduled task #ffffff (deleted) · 5m ago');
    expect(p.$('[data-it-next="21"] [data-it-task]')).toBeNull();
    await p.tap('[data-it-next="20"] [data-it-task="a1b2c3"]');
    expect(open).toHaveBeenCalledWith('a1b2c3', 'Nightly check');
    // The row itself stays as it was.
    expect(p.$('[data-it-next="20"]')?.classList.contains('is-open')).toBe(false);
  });

  it('names the agent and topic an entry was added from, and opens that topic on click', async () => {
    const own = { state: 'rough' as const, source: 'person' as const, words: 'Check logs' };
    await start([
      busy({
        entries: [
          sampleEntry(22, { ...own, title: 'From web topic', at: NOW - 10 * MIN, origin: { agent: 'alpha', topic: 'web:main/t99', thread: 't99', title: 'Ops chat' } }),
          sampleEntry(23, { ...own, title: 'From tg topic', at: NOW - 5 * MIN, origin: { agent: 'beta', topic: 'tg:123/45' } }),
        ],
      }),
    ]);
    const p = await r.page();
    const says = (n: number): string => text(p.$(`[data-it-next="${n}"] .it-next-sub`));
    expect(says(22)).toBe('to be worked out when jobs are picked from alpha in Ops chat · 10m ago');
    expect(says(23)).toBe('to be worked out when jobs are picked from beta in tg:123/45 · 5m ago');
    expect(p.$('[data-it-next="23"] [data-it-origin]')).toBeNull();
    await p.tap('[data-it-next="22"] [data-it-origin="t99"]');
    expect(r.openTopic).toHaveBeenCalledWith('t99');
  });

  it.each([
    ['waiting', /^waits for you to accept job 7,/],
    ['blocked', /^waits for you to accept job 7,/],
    ['accepted', /^waits for job 7 to go in, which changes the same place/],
    ['rework', /^waits for job 7, which changes the same place/],
  ] as const)('says what is due of one that is %s before the next can begin', async (state, want) => {
    await start([busy({ shelf: [sampleItem(7, { state })] })]);
    expect(text((await r.page()).$('[data-it-next="12"] [data-it-waits]'))).toMatch(want);
  });

  it('has a reading that failed in the bar until one gets through, and what was refused until it is put away', async () => {
    await start([busy()]);
    const p = await r.page();
    const again = async (): Promise<void> => {
      p.show(false);
      p.show(true);
      await settle();
    };
    const bar = (): string => text(p.$('.it-noticebar'));
    r.breaks('/api/iterate/one');
    await again();
    expect(bar()).toContain('HTTP 500');
    r.breaks();
    await again();
    expect(bar()).toBe('');
    const { op } = r.panel;
    r.panel.op = async () => ({ ok: false, error: 'not in this state' });
    await p.tap('[data-it-act="pause"]');
    await again();
    expect(bar()).toBe('not in this state');
    r.panel.op = op;
    await p.tap('[data-it-act="pause"]');
    expect(bar()).toBe('');
  });

  // The others are the next day in some time zones, where the date stands before the hour.
  it.each([
    // These two are times of the gateway's zone, which is named where the reader's is another.
    [{ why: 'time', until: NOW + 600 * MIN }, /^waits until Tomorrow 08:13(?: \(UTC\))?$/],
    [{ why: 'hours', until: NOW + 600 * MIN }, /^outside its hours, waits until Tomorrow 08:13(?: \(UTC\))?$/],
    [{ why: 'quota' }, /^waits for quota$/],
    [{ why: 'quota', until: NOW + 600 * MIN }, /^waits for quota, until (?:Nov \d+ )?\d\d:\d\d$/],
    [{ why: 'rest', until: NOW + 600 * MIN }, /^resting until (?:Nov \d+ )?\d\d:\d\d$/],
    [{ why: 'rest' }, /^resting$/],
    [{ why: 'draft' }, /^waits for you to press Start$/],
  ] as const)('has words for %j', async (wait, want) => {
    await start([busy()]);
    const { detail } = r.panel;
    r.panel.detail = async (id) => {
      const d = (await detail(id))!;
      d.entries.find((e) => e.n === 11)!.wait = wait;
      if (wait.why === 'time' || wait.why === 'hours') d.row.tz = 'UTC';
      return d;
    };
    expect(text((await r.page()).$('[data-it-next="11"] [data-it-waits]'))).toMatch(want);
  });

  it('takes a sentence, by its button or Enter, and has it on the list', async () => {
    await start([busy()]);
    const p = await r.page();
    const box = '#it-abc123-add';
    const add = (): HTMLButtonElement => p.$<HTMLButtonElement>('[data-it-act="add"]')!;
    expect(add().disabled).toBe(true);
    p.type(box, '  ');
    expect(add().disabled).toBe(true);
    p.type(box, ' Dark mode for the charts ');
    await p.tap('[data-it-act="add"]');
    expect(r.panel.calls).toEqual(['add abc123 {"op":"add","text":"Dark mode for the charts"}']);
    expect(p.$<HTMLTextAreaElement>(box)?.value).toBe('');
    expect(text(p.$('[data-it-next="16"]'))).toContain('Dark mode for the charts');
    const enter = (over: KeyboardEventInit = {}): KeyboardEvent => {
      const press = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...over });
      p.$(box)!.dispatchEvent(press);
      return press;
    };
    p.type(box, '导出');
    // The Enter that ends a composition is not one that sends, and Shift+Enter begins a line.
    expect([enter({ isComposing: true }).defaultPrevented, enter({ shiftKey: true }).defaultPrevented]).toEqual([false, false]);
    enter();
    await settle();
    expect(r.panel.calls.at(-1)).toBe('add abc123 {"op":"add","text":"导出"}');
  });

  it('keeps a sentence that could not be sent, and what is typed while one is on its way', async () => {
    await start([busy()]);
    const p = await r.page();
    const box = '#it-abc123-add';
    const { op } = r.panel;
    r.panel.op = async () => ({ ok: false, error: 'this cannot be used yet' });
    p.type(box, 'One');
    await p.tap('[data-it-act="add"]');
    expect([p.$('.it-noticebar')?.textContent?.trim(), p.$<HTMLTextAreaElement>(box)?.value]).toEqual(['this cannot be used yet', 'One']);
    r.panel.op = op;
    p.$('[data-it-act="add"]')!.click();
    p.type(box, 'One Two');
    await settle();
    expect(p.$<HTMLTextAreaElement>(box)?.value).toBe('Two');
  });

  it('puts one earlier or later, with the buttons and with the keys on its grip, saying only before which', async () => {
    await start([busy()]);
    const p = await r.page();
    const act = (n: number, what: string): string => `[data-it-next="${n}"] [data-it-act="${what}"]`;
    expect(next(p)).toEqual(['12', '11', '14']);
    expect([p.$<HTMLButtonElement>(act(12, 'earlier'))?.disabled, p.$<HTMLButtonElement>(act(14, 'later'))?.disabled]).toEqual([true, true]);
    await p.tap(act(11, 'earlier'));
    expect(next(p)).toEqual(['11', '12', '14']);
    await p.tap(act(12, 'later'));
    expect(next(p)).toEqual(['11', '14', '12']);
    expect(r.panel.calls).toEqual(['move abc123 {"op":"move","item":11,"before":12}', 'move abc123 {"op":"move","item":12,"before":null}']);
    expect(p.$('[role="status"]')?.textContent).toBe('Job 12 is now number 3 of 3');
    const grip = p.$('[data-it-grip="12"]')!;
    grip.focus();
    // Faster than the daemon answers: each press counts, and the focus stays on the row that moves.
    for (let i = 0; i < 2; i++) grip.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
    expect(next(p)).toEqual(['12', '11', '14']);
    expect(document.activeElement).toBe(p.$('[data-it-grip="12"]'));
    await settle();
    expect([next(p), there()]).toEqual([['12', '11', '14'], [12, 11, 14]]);
  });

  /** jsdom lays nothing out: each row 40 px high, one under another, in a page of 400 by 600. */
  const lay = (p: Page): void => {
    p.$('.fh-schedule-editor-body')!.getBoundingClientRect = () => ({ left: 0, right: 400, top: 0, bottom: 600, height: 600 }) as DOMRect;
    p.all('[data-it-sort] > [data-it-next]').forEach((el, i) => (el.getBoundingClientRect = () => ({ top: i * 40, bottom: i * 40 + 40, height: 40 }) as DOMRect));
  };
  const point = (type: string, on: EventTarget, y: number, x = 40): void => {
    const ev = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 });
    Object.assign(ev, { pointerId: 1 });
    on.dispatchEvent(ev);
  };

  it('is sorted by dragging a grip, and stands still under the pointer whatever is news', async () => {
    await start([busy()]);
    const p = await r.page();
    lay(p);
    point('pointerdown', p.$('[data-it-grip="14"]')!, 100);
    point('pointermove', document, 10);
    expect(p.$('[data-it-next="12"]')?.className).toContain('is-before');
    expect(next(p)).toEqual(['12', '11', '14']);
    // Another window crosses one off and adds one meanwhile.
    await hears((d) => {
      d.entries = d.entries.filter((e) => e.n !== 11);
      d.entries.push(sampleEntry(20, { title: 'From elsewhere' }));
    });
    expect(next(p)).toEqual(['12', '11', '14']);
    point('pointerup', document, 10);
    await settle();
    expect(r.panel.calls).toEqual(['move abc123 {"op":"move","item":14,"before":12}']);
    expect(next(p)).toEqual(['14', '12', '20']);
  });

  it.each([
    ['let go where it was', () => point('pointerup', document, 100)],
    ['given up with Escape', () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))],
    ['taken away by the browser', () => point('pointercancel', document, 10)],
    ['let go beside the page', () => point('pointerup', document, 10, 500)],
    ['let go above the page', () => point('pointerup', document, -20)],
  ])('leaves the order alone when a row is %s', async (_name, end) => {
    await start([busy()]);
    const p = await r.page();
    lay(p);
    point('pointerdown', p.$('[data-it-grip="14"]')!, 100);
    end();
    point('pointerup', document, 10);
    await settle();
    expect(r.panel.calls).toEqual([]);
    expect(p.$('.is-held, .is-before, .is-after')).toBeNull();
  });

  it('shows where a row would go only while it is over the page', async () => {
    await start([busy()]);
    const p = await r.page();
    lay(p);
    point('pointerdown', p.$('[data-it-grip="14"]')!, 100);
    const aims = [40, 500, 40].map((x) => {
      point('pointermove', document, 10, x);
      return p.$('.is-before') !== null;
    });
    expect(aims).toEqual([true, false, true]);
    point('pointerup', document, 10);
    await settle();
    expect(r.panel.calls).toEqual(['move abc123 {"op":"move","item":14,"before":12}']);
  });

  it('says so when the row it was to go before is not there any more, and shows what is', async () => {
    await start([busy()]);
    const p = await r.page();
    r.panel.change('abc123', (d) => void (d.entries = d.entries.filter((e) => e.n !== 12)));
    await p.tap('[data-it-next="11"] [data-it-act="earlier"]');
    expect(p.$('.it-noticebar')?.textContent).toContain('it was changed meanwhile');
    expect(next(p)).toEqual(['11', '14']);
  });

  it('crosses one off, with a reason or without, and has it among those that are done with it', async () => {
    await start([busy()]);
    const p = await r.page();
    await p.tap('[data-it-next="12"] [data-it-act="cross"]');
    expect(document.activeElement?.id).toBe('it-abc123-cross-12');
    p.type('#it-abc123-cross-12', ' Not worth it. ');
    await p.tap('[data-it-act="cross-off"]');
    await p.tap('[data-it-next="11"] [data-it-act="cross"]');
    await p.tap('[data-it-act="cross-off"]');
    expect(r.panel.calls).toEqual(['cross abc123 {"op":"cross","item":12,"reason":"Not worth it."}', 'cross abc123 {"op":"cross","item":11}']);
    expect(next(p)).toEqual(['14']);
    expect(text(p.$('[data-it-rec="12"]'))).toMatch(/^Ruled out Job 12 Show progress on export .* Not worth it\.$/);
    expect(p.$('[data-it-rec="12"] .it-took')).toBeNull();
    // What is being done and what waits have buttons of their own.
    expect(p.$('[data-it-line="9"] [data-it-act="cross"], [data-it-item="7"] [data-it-act="cross"]')).toBeNull();
  });

  it('keeps a reason, a sentence and what is open through whatever happens, and gives the words back when the job is gone', async () => {
    await start([busy()]);
    const p = await r.page();
    await p.tap('[data-it-next="11"] .it-item-title');
    await p.tap('[data-it-next="12"] [data-it-act="cross"]');
    p.type('#it-abc123-cross-12', 'Because');
    p.type('#it-abc123-add', 'Half a sent');
    const row = p.$('[data-it-next="11"]');
    await hears((d) => void d.entries.push(sampleEntry(20)));
    expect([p.$<HTMLTextAreaElement>('#it-abc123-cross-12')?.value, p.$<HTMLTextAreaElement>('#it-abc123-add')?.value]).toEqual(['Because', 'Half a sent']);
    expect([p.$('[data-it-next="11"]'), p.$('[data-it-next="11"] [data-it-whole]') !== null]).toEqual([row, true]);
    expect(p.component.unsaved!()).not.toBeNull();
    // It was begun: it is still open where it stands now, and cannot be crossed off.
    await hears((d) => {
      d.row.item = { ...job, n: 12, title: 'Show progress on export' };
    });
    expect(p.$('#it-abc123-cross-12')).toBeNull();
    expect(p.$('.it-noticebar')?.textContent).toContain('Job 12 moved on meanwhile, so what you wrote was not sent: Because');
    await hears((d) => {
      d.row.item = { ...job, n: 11, title: 'Sort by date' };
    });
    expect(p.$('[data-it-line="11"] [data-it-whole]')).not.toBeNull();
  });

  it('opens one on the words it came in, what is asked and what it will change, fetched only then', async () => {
    await start([busy()]);
    r.panel.whole.set('abc123/14', { words: 'Faster start\nIt took 9 s today.' });
    r.panel.whole.set('abc123/12', { words: 'show me how far it is', what: 'A bar.', evidence: 'Asked twice.', done: 'It moves.', verify: 'Export 100 rows.' });
    const p = await r.page();
    expect(r.asked('/api/iterate/entry?')).toEqual([]);
    await p.tap('[data-it-next="14"] .it-item-title');
    expect(r.asked('/api/iterate/entry?')).toEqual(['/api/iterate/entry?id=abc123&n=14']);
    expect(text(p.$('[data-it-next="14"] [data-it-whole]'))).toBe('As it was written Faster start It took 9 s today.');
    await p.tap('[data-it-next="12"] .it-item-title');
    const whole = text(p.$('[data-it-next="12"] [data-it-whole]'));
    for (const part of ['show me how far it is', 'src/bar.ts', 'A bar.', 'Asked twice.', 'It moves.', 'Export 100 rows.']) expect(whole).toContain(part);
    await p.tap('[data-it-next="12"] .it-item-title');
    expect(p.$('[data-it-next="12"] [data-it-whole]')).toBeNull();
  });

  it('opens the job in hand on its steps so far and its conversations, and a finished one on every reason too', async () => {
    const steps = [{ what: 'work' as const, at: NOW - 26 * MIN, end: NOW - 9 * MIN }, { what: 'check' as const, at: NOW - 9 * MIN }];
    await start([busy({ shelf: [sampleItem(7, { steps: [{ what: 'check', at: 1, end: 2, bad: 'redo' }, { what: 'wait', at: 2 }] })] })]);
    r.panel.whole.set('abc123/9', { what: 'Say why.', evidence: 'e', done: 'd', verify: 'v', steps });
    r.panel.whole.set('abc123/7', { steps: [{ what: 'check', at: 1, end: 2, bad: 'redo', why: 'One behind.' }, { what: 'wait', at: 2 }] });
    const p = await r.page();
    await p.tap('[data-it-line="9"] .it-item-title');
    expect(text(p.$('[data-it-line="9"] [data-it-whole]'))).toContain('Say why.');
    expect(p.all('[data-it-line="9"] [data-it-step]').map((s) => [text(s.querySelector('b')), s.className])).toEqual([['Work', 'is-ok'], ['Check', '']]);
    expect(p.all('[data-it-line="9"] .it-talk').map(text)).toEqual(['Work chat']);
    await p.tap('[data-it-item="7"] .it-item-title');
    expect(text(p.$('[data-it-item="7"] [data-it-whole]'))).toContain('One behind.');
  });

  it('shows that jobs are being picked, and leads to where', async () => {
    await start([busy({ row: { pick: { since: NOW - 3 * MIN, topic: 'p4' } } })]);
    const p = await r.page();
    expect(text(p.$('[data-it-pick]'))).toBe('Picking a job · 3 min Watch it');
    expect(p.$('[data-it-line="9"]')).not.toBeNull();
    await p.tap('[data-it-act="watch-pick"]');
    expect(r.openTopic).toHaveBeenCalledWith('p4');
  });

  it('folds the candidates away, which can only be crossed off', async () => {
    await start([busy()]);
    const p = await r.page();
    expect(p.$('[data-it-next="15"]')).toBeNull();
    expect(text(p.$('[data-it-act="candidates"]'))).toBe('Candidates: 1');
    await p.tap('[data-it-act="candidates"]');
    expect(p.all('[data-it-next="15"] [data-it-act]').map((b) => b.dataset.itAct)).toEqual(['cross']);
    expect(p.$('[data-it-next="15"] [data-it-grip]')).toBeNull();
  });

  describe('of what is done', () => {
    const wait = async (): Promise<void> => {
      await new Promise((done) => setTimeout(done, 300));
      await settle();
    };
    const recs = (p: Page): string[] => p.all('[data-it-rec]').map((e) => e.dataset.itRec!);
    const LOG = Array.from({ length: 45 }, (_, i): IterateRecord => {
      const n = 145 - i;
      return { key: String(n), at: NOW, outcome: 'landed', title: `Done ${n}`, asked: { what: n % 40 ? 'x' : 'The Export page', evidence: 'e', done: 'd', verify: 'v' } };
    });

    it('is searched as it is typed, in the whole of each, and is all there again when the box is emptied', async () => {
      await start([busy()]);
      r.panel.older.set('abc123', LOG);
      const p = await r.page();
      expect(recs(p)).toHaveLength(30);
      p.type('[data-it-search]', 'exp');
      p.type('[data-it-search]', ' export ');
      // What was there stays until the answer is.
      expect(recs(p)).toHaveLength(30);
      await wait();
      expect(recs(p)).toEqual(['120']);
      expect(r.asked('/api/iterate/records?').filter((q) => q.includes('q='))).toEqual(['/api/iterate/records?id=abc123&q=export']);
      p.type('[data-it-search]', 'nowhere');
      await wait();
      expect(text(p.$('[data-it-part="done"]'))).toContain('Nothing that is done mentions “nowhere”.');
      p.type('[data-it-search]', '');
      expect(recs(p)).toHaveLength(30);
    });

    it('says that a search failed, and finds what there is when it is tried again or the page is read again', async () => {
      await start([busy()]);
      r.panel.older.set('abc123', LOG);
      const p = await r.page();
      const done = (): string => text(p.$('[data-it-part="done"]'));
      for (const heals of [() => p.tap('[data-it-part="done"] [data-it-act="retry"]'), () => hears(() => undefined)]) {
        r.breaks('/api/iterate/records');
        p.type('[data-it-search]', 'export');
        await wait();
        expect(done()).toContain('HTTP 500');
        expect(done()).not.toContain('Loading');
        r.breaks();
        await heals();
        await settle();
        expect(recs(p)).toEqual(['120']);
        expect(done()).not.toContain('HTTP 500');
        p.type('[data-it-search]', '');
      }
    });

    it('keeps what is there when it cannot be read again, and says so there', async () => {
      await start([busy()]);
      r.panel.older.set('abc123', LOG);
      const p = await r.page();
      r.breaks('/api/iterate/records');
      await p.tap('.it-older');
      expect(recs(p)).toHaveLength(30);
      expect(text(p.$('[data-it-part="done"] .fh-notice'))).toContain('HTTP 500');
      expect(p.$('.it-noticebar')).toBeNull();
      r.breaks();
      await p.tap('.it-older');
      expect(recs(p)).toHaveLength(45);
      expect(p.$('[data-it-part="done"] .fh-notice')).toBeNull();
    });

    it('turns the pages of what was found', async () => {
      await start([busy()]);
      r.panel.older.set('abc123', LOG);
      const p = await r.page();
      p.type('[data-it-search]', 'done');
      await wait();
      await p.tap('.it-older');
      expect(recs(p)).toHaveLength(45);
      expect(r.asked('/api/iterate/records?').at(-1)).toBe('/api/iterate/records?id=abc123&before=116&q=done');
    });

    it('is where a finished job is opened, however far back it is', async () => {
      await start([busy()]);
      r.panel.older.set('abc123', LOG);
      const shown: Array<string | undefined> = [];
      Element.prototype.scrollIntoView = function (this: Element) {
        shown.push((this as HTMLElement).dataset.itRec);
      };
      onTestFinished(() => void delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView);
      const p = await r.page({ id: 'abc123', tab: 'list', job: 103 });
      await settle();
      expect(recs(p)).toContain('103');
      expect(text(p.$('[data-it-rec="103"] [data-it-whole]'))).toContain('What was asked');
      expect(shown).toEqual(['103']);
    });
  });

  it.each([
    ['results', 'list', undefined],
    ['records', 'list', 'done'],
    ['status', 'direction', 'status'],
    ['settings', 'settings', undefined],
  ])('opens what asks for the former page “%s” on %s', async (asked, tab, part) => {
    await start([busy()]);
    const shown: Array<string | undefined> = [];
    Element.prototype.scrollIntoView = function (this: Element) {
      shown.push((this as HTMLElement).dataset.itPart);
    };
    onTestFinished(() => void delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView);
    const p = await r.page({ id: 'abc123', tab: asked });
    await settle();
    expect(p.$('.fh-tab-btn[aria-selected="true"]')?.dataset.tabId).toBe(tab);
    expect(shown).toEqual(part ? [part] : []);
  });
});

describe('the finished jobs on the list', () => {
  const file = (name: string) => ({ file: `7/1/${name}`, name, size: 3 });
  const SHELF = [
    sampleItem(7, { title: 'Shorter start', doneAt: 5, files: ['a.png', 'run.webm', 'out.txt', 'dump.bin'].map(file) }),
    sampleItem(8, { title: 'Clearer error', doneAt: 9, oldFailures: ['npm run lint'] }),
    sampleItem(6, { state: 'blocked', doneAt: 1, note: 'src/a.ts has changes that are not committed.' }),
    sampleItem(5, { state: 'accepted', doneAt: 20 }),
  ];
  const titles = (p: Awaited<ReturnType<Rig['page']>>): string[] => p.all('.it-item').map((e) => e.getAttribute('data-it-item')!);

  it('puts what waits first, the newest of it on top, and says what stands in the way of one', async () => {
    await start([sampleIteration({ shelf: SHELF })]);
    const p = await r.page();
    expect(titles(p)).toEqual(['8', '7', '6', '5']);
    expect(p.$('[data-it-item="8"]')?.textContent).toContain('failed before this change too: npm run lint');
    expect(p.$('[data-it-item="6"]')?.textContent).toContain('Did not get into main');
    expect(p.$('[data-it-item="6"] [data-it-act="accept"]')?.textContent?.trim()).toBe('Try again');
    expect(p.$('[data-it-item="5"] [data-it-act]')).toBeNull();
    expect(p.$('[data-it-item="5"]')?.textContent).toContain('Going into main');
  });

  it('takes one, or all that are ticked in one go', async () => {
    await start([sampleIteration({ shelf: SHELF })]);
    const p = await r.page();
    await p.tap('[data-it-item="8"] [data-it-act="accept"]');
    expect(r.panel.calls).toEqual(['accept abc123 {"op":"accept","items":[8]}']);
    expect(p.$('[data-it-act="accept-picked"]')).toBeNull();
    await p.tap('#it-abc123-all');
    expect(p.$('[data-it-act="accept-picked"]')?.textContent?.trim()).toBe('Accept 2');
    await p.tap('[data-it-item="6"] input.it-check');
    await p.tap('[data-it-act="accept-picked"]');
    expect(r.panel.calls.at(-1)).toBe('accept abc123 {"op":"accept","items":[7]}');
    expect(p.$('[data-it-part="needs"] .it-count')?.textContent).toBe('1');
  });

  it('turns one down only with a reason', async () => {
    await start([sampleIteration({ shelf: SHELF })]);
    const p = await r.page();
    await p.tap('[data-it-item="7"] [data-it-act="no"]');
    const refuse = '[data-it-item="7"] [data-it-act="refuse"]';
    expect(document.activeElement?.id).toBe('it-abc123-why-7');
    expect(p.$<HTMLButtonElement>(refuse)?.disabled).toBe(true);
    p.type('#it-abc123-why-7', '  ');
    expect(p.$<HTMLButtonElement>(refuse)?.disabled).toBe(true);
    p.type('#it-abc123-why-7', ' leave the timeout ');
    await p.tap(refuse);
    expect(r.panel.calls).toEqual(['refuse abc123 {"op":"refuse","item":7,"reason":"leave the timeout"}']);
    expect(titles(p)).toEqual(['8', '6', '5']);
  });

  it('reads the page again when one was decided elsewhere meanwhile', async () => {
    await start([sampleIteration({ shelf: SHELF })]);
    const p = await r.page();
    r.panel.change('abc123', (d) => d.shelf.splice(0, 1));
    vi.spyOn(r.panel, 'op').mockResolvedValue({ ok: false, error: 'Job 7 does not wait for you any more.', conflict: true });
    await p.tap('[data-it-item="7"] [data-it-act="accept"]');
    expect(p.$('.it-noticebar')?.textContent).toContain('does not wait for you any more');
    expect(titles(p)).toEqual(['8', '6', '5']);
  });

  it('shows the proof in one tap: a picture in the viewer, a recording in place, text in the reader, the rest to download', async () => {
    await start([sampleIteration({ shelf: SHELF })]);
    const p = await r.page();
    const src = (name: string): string => `api/iterate/evidence?id=abc123&file=${encodeURIComponent(`7/1/${name}`)}`;
    await p.tap('.it-shot');
    expect(r.readers.image).toHaveBeenCalledWith(expect.objectContaining({ src: src('a.png'), alt: 'a.png' }));
    expect(p.$('video')).toBeNull();
    await p.tap('.it-file.is-video');
    expect(p.$('video')?.getAttribute('src')).toBe(src('run.webm'));
    // It opens under the buttons: brought into view once it has its height.
    const into = vi.fn();
    Object.assign(p.$('video')!, { scrollIntoView: into }).dispatchEvent(new Event('loadedmetadata'));
    expect(into).toHaveBeenCalledWith({ block: 'nearest' });
    await p.tap('button.it-file:not(.is-video)');
    expect(r.readers.text).toHaveBeenCalledWith({ viewUrl: `${src('out.txt')}&view=1`, title: 'out.txt', downloadUrl: src('out.txt') });
    expect(p.$('a.it-file')?.getAttribute('href')).toBe(src('dump.bin'));
    expect(p.$('a.it-file')?.getAttribute('download')).toBe('dump.bin');
  });

  it('shows what is seen at a glance first when a check left many files, and the rest once opened', async () => {
    const file = (name: string) => ({ file: `7/1/${name}`, name, size: 1 });
    await start([sampleIteration({ shelf: [sampleItem(7, { files: ['1.txt', '2.png', '3.txt', '4.json', '5.webm'].map(file) }), sampleItem(6, { files: ['1.txt', '2.txt', '3.txt', '4.txt', '5.txt'].map(file) })] })]);
    const p = await r.page();
    const shown = (n: number): string[] => p.all(`[data-it-item="${n}"] .it-proof > *`).map((e) => e.getAttribute('title') ?? e.textContent!.trim());
    expect(shown(7)).toEqual(['5.webm', '2.png', '3 more']);
    expect(shown(6)).toEqual(['1.txt', '2.txt', '3.txt', '4.txt', '1 more']);
    await p.tap('[data-it-item="7"] [data-it-act="more-files"]');
    expect(shown(7)).toEqual(['5.webm', '2.png', '1.txt', '3.txt', '4.json']);
  });

  it('opens into what was asked and what changed, words only', async () => {
    await start([sampleIteration({ shelf: [sampleItem(7, { what: '<img src=x>', changed: ['src/a.ts', 'src/b.ts'] })] })]);
    const p = await r.page();
    expect(p.$('.it-details')).toBeNull();
    await p.tap('[data-it-item="7"] .it-item-title');
    expect(p.$('.it-details')?.textContent).toContain('<img src=x>');
    expect(p.$('.it-details img')).toBeNull();
    expect(p.all('.it-files code').map((c) => c.textContent)).toEqual(['src/a.ts', 'src/b.ts']);
  });

  it('shows the job in hand by its four steps, and leads to the agent at it', async () => {
    await start([sampleIteration({ row: { phase: 'check', item: job, topics: { main: 't1', reviewer: 't3' } } })]);
    const p = await r.page();
    expect(p.all('.it-steps li').map((li) => `${li.textContent}${li.className ? `:${li.className}` : ''}`)).toEqual(['Prepare:is-done', 'Do:is-done', 'Check:is-now', 'Merge']);
    expect(p.$('[data-it-now]')?.textContent).toContain('sent back 1×');
    await p.tap('[data-it-act="watch"]');
    expect(r.openTopic).toHaveBeenCalledWith('t3');
    expect(p.$('[data-it-quota]')).toBeNull();
  });

  it.each([
    ['in the worker’s topic while it is being done', { phase: 'work' }, { worker: 't2' }, 't2'],
    ['in the check’s once it is being checked', { phase: 'check' }, { worker: 't2', reviewer: 't3' }, 't3'],
    ['in the worker’s until the check has one', { phase: 'check' }, { worker: 't2' }, 't2'],
    ['in the worker’s while it is merged', { phase: 'merge' }, { worker: 't2', reviewer: 't3' }, 't2'],
    ['nowhere before it has a topic', { phase: 'prepare' }, {}, undefined],
  ])('leads to the job in hand %s', async (_name, row, topics, want) => {
    await start([sampleIteration({ row: { ...row, item: job, topics: { main: 't1', ...topics } } as Partial<IteratePanelDetail['row']> })]);
    const p = await r.page();
    expect(p.$('[data-it-act="watch"]') !== null).toBe(want !== undefined);
    if (!want) return;
    await p.tap('[data-it-act="watch"]');
    expect(r.openTopic).toHaveBeenCalledWith(want);
  });

  const talks = (p: Awaited<ReturnType<Rig['page']>>, at: string): string[] =>
    p.all(`${at} .it-talk`).map((b) => `${b.textContent?.trim()}|${/ic-(\w+)/.exec(b.innerHTML)?.[1]}`);
  const TALKS = [
    sampleItem(7, { title: 'Shorter start', topics: { worker: 'w7', reviewer: 'c7' }, doneAt: 9 }),
    sampleItem(6, { title: 'From before', doneAt: 5 }),
  ];

  it('leads from a finished job to the two conversations it was done in, in the list or in the history', async () => {
    await start([sampleIteration({ shelf: TALKS })]);
    const main = { id: 't1', title: 'sample-app', lastAt: 1, iterate: { id: 'abc123', role: 'main', row: r.panel.all.get('abc123')!.row } };
    r.setTopics([main, { id: 'w7', title: 'Job 7', lastAt: 1, iterate: { id: 'abc123', role: 'worker', job: 7, state: 'waiting' } }]);
    r.panel.older.set('abc123', [
      { key: '7', at: NOW, outcome: 'waiting', title: 'Shorter start', topics: { worker: 'w7', reviewer: 'c7' } },
      { key: '5', at: NOW, outcome: 'landed', title: 'Clearer error', topics: { pick: 'p5', worker: 'w5' } },
      { key: '4', at: NOW, outcome: 'landed', title: 'From before' },
    ]);
    const p = await r.page();
    expect(talks(p, '[data-it-item="7"]')).toEqual(['Work chat|chat', 'Check chat|history']);
    expect(talks(p, '[data-it-item="6"]')).toEqual([]);
    await p.tap('[data-it-item="7"] [data-it-talk="worker"]');
    expect(r.openTalk).toHaveBeenLastCalledWith('w7', 'Job 7 Shorter start · Work chat');
    // Its topic goes while the page is open: the link says so at once.
    r.setTopics([main]);
    expect(talks(p, '[data-it-item="7"]')).toEqual(['Work chat|history', 'Check chat|history']);
    // One that waits stands above, and not once more among those that are done.
    expect(p.$('[data-it-rec="7"]')).toBeNull();
    expect(['5', '4'].map((n) => talks(p, `[data-it-rec="${n}"]`))).toEqual([['Picking chat|history', 'Work chat|history'], []]);
    await p.tap('[data-it-rec="5"] [data-it-talk="worker"]');
    expect(r.openTalk).toHaveBeenLastCalledWith('w5', 'Job 5 Clearer error · Work chat');
  });

  it('has no way to a deleted topic when the gateway keeps no history', async () => {
    await start([sampleIteration({ shelf: TALKS })], { recorded: false });
    r.setTopics([{ id: 'c7', title: 'Check of job 7', lastAt: 1 }]);
    expect(talks(await r.page(), '[data-it-item="7"]')).toEqual(['Check chat|chat']);
  });

  // `results` is what the page was called: a saved layout still has it.
  it.each(['list', 'results'])('opens on the job asked for, by the name %s', async (tab) => {
    await start([sampleIteration({ shelf: TALKS })]);
    await r.registry.commands.execute('iterate.open', 'abc123', tab, 6);
    const input = r.openEditor.mock.calls.at(-1)![1] as object;
    const shown: Array<string | null> = [];
    Element.prototype.scrollIntoView = function (this: Element) {
      shown.push(this.getAttribute('data-it-item'));
    };
    onTestFinished(() => void delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView);
    const p = await r.page(input as { id: string });
    expect(p.$('[data-it-item="6"]')?.className).toContain('is-open');
    expect(p.$('[data-it-item="7"]')?.className).not.toContain('is-open');
    expect(shown).toEqual(['6']);
  });

  it('says where to change it when the quota holds it up', async () => {
    await start([sampleIteration({ row: { wait: { why: 'quota', role: 'main', until: Date.now() + 86_400_000 } } })]);
    expect((await r.page()).$('[data-it-quota]')?.textContent).toContain('less than 30% left');
  });

  it('has the button for the state it is in', async () => {
    await start([sampleIteration({ row: { phase: 'rest', wait: { why: 'none', until: NOW + MIN } } })]);
    const p = await r.page();
    await p.tap('[data-it-act="go"]');
    await p.tap('[data-it-act="pause"]');
    await p.tap('[data-it-act="resume"]');
    expect(r.panel.calls.map((c) => c.split(' ')[0])).toEqual(['go', 'pause', 'resume']);
  });

  it('closes when the iteration is deleted', async () => {
    await start();
    const p = await r.page();
    r.panel.all.clear();
    await r.registry.executeCommand('iterate.refresh');
    await settle();
    expect(p.close).toHaveBeenCalled();
  });
});

describe('an iteration’s two pages', () => {
  it('saves the direction with the version it was read at, and starts with what is typed', async () => {
    await start([sampleIteration({ row: { status: 'draft', wait: { why: 'draft' } } })]);
    const p = await r.page();
    const box = 'textarea[name=direction]';
    expect(p.$<HTMLTextAreaElement>(box)?.value).toContain('Keep the first run short.');
    expect(p.$<HTMLButtonElement>('[data-it-act="save"]')?.disabled).toBe(true);
    p.type(box, 'Faster search first.');
    await p.tap('[data-it-act="start"]');
    expect(r.panel.calls).toEqual(['direction abc123 {"op":"direction","text":"Faster search first.","version":1}', 'start abc123 {"op":"start"}']);
  });

  it('does not start on an empty direction', async () => {
    await start([sampleIteration({ row: { status: 'draft' }, direction: { text: '' } })]);
    const p = await r.page();
    expect(p.$<HTMLButtonElement>('[data-it-act="start"]')?.disabled).toBe(true);
    expect(p.el.textContent).toContain('The main agent is reading the project');
  });

  it('leaves a choice when somebody else wrote it meanwhile, and loses nothing typed', async () => {
    await start();
    const p = await r.page({ id: 'abc123', tab: 'direction' });
    const box = 'textarea[name=direction]';
    p.type(box, 'mine');
    r.panel.change('abc123', (d) => (d.direction = { text: 'theirs', version: 2, at: NOW, by: 'main' }));
    await p.tap('[data-it-act="save"]');
    expect(p.el.textContent).toContain('It was changed while you were writing.');
    expect(p.$<HTMLTextAreaElement>(box)?.value).toBe('mine');
    await p.tap('[data-it-act="force"]');
    expect(r.panel.all.get('abc123')?.direction).toMatchObject({ text: 'mine', version: 3 });
    p.type(box, 'mine again');
    r.panel.change('abc123', (d) => (d.direction = { text: 'theirs again', version: 9, at: NOW, by: 'main' }));
    await p.tap('[data-it-act="save"]');
    await p.tap('[data-it-act="reload"]');
    expect(p.$<HTMLTextAreaElement>(box)?.value).toBe('theirs again');
  });

  it('shows what a suggested direction changes, and changes it on a yes only', async () => {
    await start([sampleIteration({ asks: [{ id: 4, at: 1, question: 'Payments last?', options: [], direction: '# Direction\n\nKeep payments alone.' }] })]);
    const p = await r.page({ id: 'abc123', tab: 'direction' });
    expect(p.all('.it-diff .d-del').map((e) => e.textContent)).toEqual(['Keep the first run short.']);
    expect(p.all('.it-diff .d-add').map((e) => e.textContent)).toEqual(['Keep payments alone.']);
    expect(p.$<HTMLTextAreaElement>('textarea[name=direction]')?.value).toContain('Keep the first run short.');
    expect(r.panel.calls).toEqual([]);
    await p.tap('[data-it-act="agree"]');
    expect(r.panel.calls).toEqual(['dismiss abc123 {"op":"dismiss","ask":4,"agree":true}']);
    expect(p.$<HTMLTextAreaElement>('textarea[name=direction]')?.value).toContain('Keep payments alone.');
    expect(p.$('.it-suggest')).toBeNull();
  });

  it('saves the status page against the copy it read, and shows an old one that cannot be edited', async () => {
    await start();
    const p = await r.page({ id: 'abc123', tab: 'status' });
    p.type('textarea[name=status]', 'All good.');
    await p.tap('[data-it-page="status"] [data-it-act="save"]');
    expect(r.panel.calls).toEqual([`page abc123 ${JSON.stringify({ text: 'All good.', expect: { mtimeMs: 1, size: 30, sha256: '0'.repeat(64) } })}`]);
    r.panel.change('abc123', (d) => {
      d.page = { ok: false, error: 'myhost cannot be reached.', text: 'as of yesterday', at: 5 };
      d.row.round++;
    });
    await r.registry.executeCommand('iterate.refresh');
    await settle();
    expect(p.el.textContent).toContain('myhost cannot be reached.');
    expect(p.$('.it-page.is-read')?.textContent).toBe('as of yesterday');
    expect(p.$('[data-it-page="status"] textarea')).toBeNull();
  });
});

describe('a page somebody else writes while it is being edited', () => {
  type Page = Awaited<ReturnType<Rig['page']>>;
  const EDITORS = [
    {
      tab: 'direction',
      write: (d: IteratePanelDetail, text: string) => (d.direction = { text, version: d.direction.version + 1, at: NOW, by: 'main' }),
      there: () => r.panel.all.get('abc123')!.direction.text,
    },
    {
      tab: 'status',
      write: (d: IteratePanelDetail, text: string) => (d.page = { ok: true, text, mtimeMs: 7, size: text.length, sha256: 'f'.repeat(64) }),
      there: () => (r.panel.all.get('abc123')!.page as { text: string }).text,
    },
  ] as const;
  type Editor = (typeof EDITORS)[number];
  const boxOf = (e: Editor): string => `textarea[name=${e.tab}]`;
  const inBox = (p: Page, e: Editor): string => p.$<HTMLTextAreaElement>(boxOf(e))!.value;
  const conflict = (p: Page): boolean => p.$('[data-it-act="force"]') !== null;
  const save = (p: Page, e: Editor): Promise<void> => p.tap(`[data-it-page="${e.tab}"] [data-it-act="save"]`);
  /** Their version lands, and the page reads the iteration again without being asked. */
  const theyWrite = async (e: Editor, text: string): Promise<void> => {
    const { detail } = r.panel;
    const read = vi.fn(detail);
    r.panel.detail = read;
    r.panel.change('abc123', (d) => {
      e.write(d, text);
      d.row.round++;
    });
    await r.registry.executeCommand('iterate.refresh');
    await settle();
    expect(read).toHaveBeenCalled();
    r.panel.detail = detail;
  };

  it.each(EDITORS)('stops the $tab before it goes over theirs, and goes over it when told to', async (e) => {
    await start();
    const p = await r.page({ id: 'abc123', tab: e.tab });
    p.type(boxOf(e), 'mine');
    await theyWrite(e, 'theirs');
    expect(inBox(p, e)).toBe('mine');
    await save(p, e);
    expect([conflict(p), e.there(), inBox(p, e)]).toEqual([true, 'theirs', 'mine']);
    // Saving again is not a way round the question.
    await save(p, e);
    expect([conflict(p), e.there(), inBox(p, e)]).toEqual([true, 'theirs', 'mine']);
    await theyWrite(e, 'theirs, later');
    await p.tap('[data-it-act="force"]');
    expect([conflict(p), e.there()]).toEqual([false, 'mine']);
    p.type(boxOf(e), 'mine, and more');
    await save(p, e);
    expect([conflict(p), e.there()]).toEqual([false, 'mine, and more']);
  });

  it.each(EDITORS)('takes theirs of the $tab when told to, and goes on from there', async (e) => {
    await start();
    const p = await r.page({ id: 'abc123', tab: e.tab });
    p.type(boxOf(e), 'mine');
    await theyWrite(e, 'theirs');
    await save(p, e);
    await p.tap('[data-it-act="reload"]');
    expect([conflict(p), inBox(p, e)]).toEqual([false, 'theirs']);
    p.type(boxOf(e), 'theirs, corrected');
    await save(p, e);
    expect([conflict(p), e.there()]).toEqual([false, 'theirs, corrected']);
  });

  it.each(EDITORS)('goes on writing the $tab through a save and after it, without a conflict with itself', async (e) => {
    await start();
    const p = await r.page({ id: 'abc123', tab: e.tab });
    p.type(boxOf(e), 'one');
    p.$(`[data-it-page="${e.tab}"] [data-it-act="save"]`)!.click();
    p.type(boxOf(e), 'one two');
    await settle();
    expect([conflict(p), e.there(), inBox(p, e)]).toEqual([false, 'one', 'one two']);
    await save(p, e);
    p.type(boxOf(e), 'one two three');
    await save(p, e);
    expect([conflict(p), e.there()]).toEqual([false, 'one two three']);
  });

  it.each(EDITORS)('knows theirs of the $tab from mine when it lands between a save and its answer', async (e) => {
    await start();
    const p = await r.page({ id: 'abc123', tab: e.tab });
    const { op, writePage } = r.panel;
    const theirs = (): void => r.panel.change('abc123', (d) => void e.write(d, 'theirs'));
    r.panel.op = async (id, o) => {
      await op(id, o);
      theirs();
      return { ok: true, detail: structuredClone(r.panel.all.get(id)!) };
    };
    r.panel.writePage = async (id, text, expect) => {
      await writePage(id, text, expect);
      theirs();
      return { ok: true, page: structuredClone(r.panel.all.get(id)!.page) };
    };
    p.type(boxOf(e), 'one');
    p.$(`[data-it-page="${e.tab}"] [data-it-act="save"]`)!.click();
    p.type(boxOf(e), 'one two');
    await settle();
    Object.assign(r.panel, { op, writePage });
    await save(p, e);
    expect([conflict(p), e.there(), inBox(p, e)]).toEqual([true, 'theirs', 'one two']);
  });

  it.each(EDITORS)('follows the $tab while nothing is typed, and starts from what it followed to', async (e) => {
    await start();
    const p = await r.page({ id: 'abc123', tab: e.tab });
    await theyWrite(e, 'theirs');
    expect(inBox(p, e)).toBe('theirs');
    p.type(boxOf(e), 'theirs, corrected');
    await save(p, e);
    expect([conflict(p), e.there()]).toEqual([false, 'theirs, corrected']);
  });

  it.each(EDITORS)('is not taken back by a reading of the $tab that a save overtook', async (e) => {
    await start();
    const p = await r.page({ id: 'abc123', tab: e.tab });
    const { detail } = r.panel;
    const old = await detail('abc123');
    let answer!: (d: IteratePanelDetail | undefined) => void;
    r.panel.detail = () => new Promise((yes) => (answer = yes));
    p.component.update!({ id: 'abc123', tab: e.tab });
    await settle();
    const overtaken = answer;
    r.panel.detail = detail;
    p.type(boxOf(e), 'mine');
    await save(p, e);
    overtaken(old);
    await settle();
    expect(inBox(p, e)).toBe('mine');
    p.type(boxOf(e), 'mine, and more');
    await save(p, e);
    expect([conflict(p), e.there()]).toEqual([false, 'mine, and more']);
  });

  it('counts a status page the agent makes while the first one is being typed', async () => {
    await start([sampleIteration({ page: { ok: true, text: '', missing: true } })]);
    const p = await r.page({ id: 'abc123', tab: 'status' });
    const [, status] = EDITORS;
    p.type(boxOf(status), 'mine');
    await theyWrite(status, 'theirs');
    await save(p, status);
    expect([conflict(p), status.there(), inBox(p, status)]).toEqual([true, 'theirs', 'mine']);
  });

  it('shows the question when starting ran into it from another tab', async () => {
    await start([sampleIteration({ row: { status: 'draft' } })]);
    const p = await r.page({ id: 'abc123', tab: 'direction' });
    const [direction] = EDITORS;
    p.type(boxOf(direction), 'mine');
    await theyWrite(direction, 'theirs');
    await p.tap('[data-tab-id="settings"]');
    await p.tap('[data-it-act="start"]');
    expect([conflict(p), direction.there(), r.panel.all.get('abc123')!.row.status]).toEqual([true, 'theirs', 'draft']);
    await p.tap('[data-it-act="force"]');
    await p.tap('[data-it-act="start"]');
    expect([direction.there(), r.panel.all.get('abc123')!.row.status]).toEqual(['mine', 'running']);
  });
});

describe('what the jobs took', () => {
  const SETTINGS = { merge: 'docs' as const, quotaFloor: 30, cardAt: '09:00', checks: [] };
  const HOUR = 60 * MIN;
  const DAY0 = NOW - 5 * HOUR;
  const tokens = (total: number) => ({ total, input: total, cacheRead: 0, cacheWrite: 0, output: 0 });
  const spent = (total: number, usd?: number) => ({ turns: 1, agents: 1, tokens: tokens(total), ...(usd !== undefined ? { cost: { USD: usd } } : { costShort: true as const }) });
  const LONG = `The number is one behind.\n${'Tried again, and it still is. '.repeat(200)}\nThe end of it`;
  const ASKED = { what: 'Show the queue length\nNext to the title.', evidence: 'Users ask for it.', done: 'The header shows it.', verify: 'Open the page at 390px.' };
  /** Sent back once, taken after two hours, and merged. */
  const landed = (over: Partial<IterateRecord> = {}): IterateRecord => ({
    key: '12',
    at: DAY0 + 3 * HOUR,
    outcome: 'landed',
    title: 'Show the queue length',
    asked: { ...ASKED, added: ['And in the footer.'] },
    picked: spent(1_000, 0.1),
    steps: [
      { what: 'work', at: DAY0, end: DAY0 + 20 * MIN, spent: spent(200_000, 2) },
      { what: 'check', at: DAY0 + 21 * MIN, end: DAY0 + 30 * MIN, bad: 'redo', why: LONG, spent: spent(30_000, 0.5) },
      { what: 'work', at: DAY0 + 30 * MIN, end: DAY0 + 35 * MIN, spent: { ...spent(9_000, 0.25), agents: 0 } },
      { what: 'check', at: DAY0 + 35 * MIN, end: DAY0 + 45 * MIN, why: 'All of it works.', spent: spent(31_000, 0.5) },
      { what: 'merge', at: DAY0 + 45 * MIN, end: DAY0 + 46 * MIN },
      { what: 'wait', at: DAY0 + 46 * MIN, end: DAY0 + 166 * MIN },
      { what: 'merge', at: DAY0 + 170 * MIN, end: DAY0 + 170 * MIN + 40_000 },
    ],
    ...over,
  });
  const text = (e: Element | null | undefined): string => (e?.textContent ?? '').replace(/\s+/g, ' ').trim();
  type Page = Awaited<ReturnType<Rig['page']>>;
  const row = (p: Page, key: string): HTMLElement => p.$(`[data-it-rec="${key}"]`)!;
  const line = (p: Page, key: string): string => text(row(p, key).querySelector('.it-took'));
  const open = (p: Page, key: string): Promise<void> => p.tap(`[data-it-rec="${key}"] .it-rec-head`);
  const records = async (list: IterateRecord[], over: Parameters<typeof sampleIteration>[0] = {}): Promise<Page> => {
    await start([sampleIteration(over)]);
    r.panel.older.set('abc123', list);
    return r.page({ id: 'abc123', tab: 'records' });
  };
  /** The iteration goes on, as every page hears it do. */
  const moves = async (round: number): Promise<void> => {
    r.panel.change('abc123', (d) => void (d.row.round = round));
    r.setTopics([{ id: 't1', title: 'main', iterate: { row: { round } } } as never]);
    await settle();
  };

  it('is under the title of each record: from the start of the work to its check, and the wait for the person by itself', async () => {
    const p = await records([
      landed(),
      landed({ key: '11', steps: [{ what: 'work', at: DAY0, end: DAY0 + 5 * MIN, spent: spent(400) }, { what: 'check', at: DAY0 + 5 * MIN, end: DAY0 + 9 * MIN }] }),
      { key: 'r9', at: DAY0, outcome: 'none', title: 'Read the logs', note: 'Read the logs and found nothing.', picked: spent(700, 0.02) },
      { key: '8', at: DAY0, outcome: 'landed', title: 'From before', steps: [{ what: 'work' }] },
      { key: '7', at: DAY0, outcome: 'landed', title: 'Under way when counting began', steps: [{ what: 'work', end: DAY0 }, { what: 'check', at: DAY0, end: DAY0 + 6 * MIN, spent: spent(90, 0.3) }] },
    ]);
    expect(line(p, '12')).toBe('took 45 min · agents 4 · turns 5 · tokens 271,000 · cost 3.3500 USD waited for you 2 h 0 min');
    expect(line(p, '11')).toBe('took 9 min · agents 2 · turns 2 · tokens 1,400 · cost at least 0.1000 USD');
    expect(line(p, 'r9')).toBe('agents 1 · turns 1 · tokens 700 · cost 0.0200 USD');
    expect(line(p, '8')).toBe('took - · used -');
    expect(line(p, '7')).toBe('took at least 6 min · agents at least 1 · turns at least 1 · tokens at least 90 · cost at least 0.3000 USD');
    setLocale('zh-CN');
    await settle();
    expect(line(p, '12')).toBe('用时 45 分钟 · agent 4 个 · 5 轮 · token 271,000 · 费用 3.3500 USD 等你收了 2 小时 0 分钟');
    expect(line(p, '8')).toBe('用时 - · 用量 -');
  });

  it('is on each finished job that waits too, and tells how long one waits by now', async () => {
    const { picked, steps } = landed();
    const waiting = steps!.slice(0, 5).map(({ why: _why, ...s }) => s);
    await start([
      sampleIteration({
        shelf: [
          sampleItem(12, { picked, steps: [...waiting, { what: 'wait', at: NOW - 90 * MIN }] }),
          sampleItem(13, { state: 'accepted', picked, steps: [...waiting, { what: 'wait', at: NOW - 90 * MIN, end: NOW - 80 * MIN }, { what: 'merge', at: NOW - 80 * MIN }] }),
          sampleItem(14),
        ],
      }),
    ]);
    r.panel.older.set('abc123', [landed({ outcome: 'waiting', steps: [...waiting, { what: 'wait', at: NOW - 90 * MIN }] }), landed({ key: '13', outcome: 'waiting', steps: [...waiting, { what: 'wait', at: NOW - 90 * MIN }] })]);
    const p = await r.page();
    const of = (n: number): string => text(p.$(`[data-it-item="${n}"] .it-took`));
    const took = 'took 45 min · agents 4 · turns 5 · tokens 271,000 · cost 3.3500 USD';
    expect([of(12), of(13), of(14)]).toEqual([`${took} waited for you 1 h 30 min`, `${took} waited for you 10 min`, 'took - · used -']);
    // The record of one that was taken is not written again until it is in: the job itself knows better.
    // Each has a line in the log already, which is not written again before it is in: here it stands once.
    expect(p.all('[data-it-rec]')).toEqual([]);
  });

  it('has the whole iteration above, since when it is counted, and says once whose numbers the cost is', async () => {
    const roles = { main: spent(1_000, 1), worker: { ...spent(5_000), turns: 9, agents: 4 }, reviewer: spent(4_000, 2) };
    const p = await records([landed()], { spent: { since: NOW - 30 * 24 * HOUR, roles, other: spent(9_999, 9) } });
    const total = (): string => text(p.$('[data-it-total]'));
    expect(total()).toMatch(/^In all since Oct 1\d agents 6 · turns 11 · tokens 10,000 · cost at least 3\.0000 USD \(as the agents report it; on a subscription, at API prices\)$/);
    expect(text(p.el).split('as the agents report it')).toHaveLength(2);
    r.panel.change('abc123', (d) => void (d.spent = { since: NOW, roles: { worker: roles.worker } }));
    await moves(4);
    expect(total()).toMatch(/cost -$/);
    r.panel.change('abc123', (d) => void delete d.spent);
    await moves(5);
    expect(total()).toBe('In all used -');
  });

  it('opens a record on all there is of it, which is asked for only then', async () => {
    const p = await records([landed(), landed({ key: '11', title: 'Another' })]);
    expect(r.asked('/api/iterate/record?')).toEqual([]);
    expect(row(p, '12').querySelector('.it-rec-head')!.getAttribute('aria-expanded')).toBe('false');
    await open(p, '12');
    expect(r.asked('/api/iterate/record?')).toEqual(['/api/iterate/record?id=abc123&key=12']);
    expect(row(p, '12').querySelector('.it-rec-head')!.getAttribute('aria-expanded')).toBe('true');
    expect(row(p, '11').querySelector('[data-it-whole]')).toBeNull();
    const whole = row(p, '12').querySelector('[data-it-whole]')!;
    for (const part of [...Object.values(ASKED), 'And in the footer.']) expect(whole.textContent).toContain(part);
    const steps = [...whole.querySelectorAll('[data-it-step]')];
    expect(steps.map((s) => text(s.querySelector('.it-step-head')).replace(/\S+ \d+ \d\d:\d\d|\b\d\d:\d\d/g, '@'))).toEqual([
      'Pick',
      'Work @ – @ · 20 min',
      'Check sent back @ – @ · 9 min',
      'Rework @ – @ · 5 min',
      'Check again @ – @ · 10 min',
      'Merge @ – @ · 1 min',
      'Waiting for you @ – @ · 2 h 0 min',
      'Merge @ – @ · 40 s',
    ]);
    expect(steps.map((s) => text(s.querySelector('.it-took')))).toEqual([
      'agents 1 · turns 1 · tokens 1,000 · cost 0.1000 USD',
      'agents 1 · turns 1 · tokens 200,000 · cost 2.0000 USD',
      'agents 1 · turns 1 · tokens 30,000 · cost 0.5000 USD',
      'no new agent · turns 1 · tokens 9,000 · cost 0.2500 USD',
      'agents 1 · turns 1 · tokens 31,000 · cost 0.5000 USD',
      '',
      '',
      '',
    ]);
    // Every word of it, not the beginning.
    expect(steps[2]!.querySelector('.it-why')!.textContent).toBe(LONG);
    expect(steps[4]!.querySelector('.it-why')!.textContent).toBe('All of it works.');
    await open(p, '12');
    expect(p.$('[data-it-whole]')).toBeNull();
  });

  it('says that the command for once work is in runs, for how long, that it failed, and runs it again', async () => {
    const mine = landed({ landed: 'm12', after: { ok: false, at: NOW - 9 * MIN, end: NOW - 7 * MIN } });
    const row = { after: { sha: 'm12', jobs: [12, 13], at: NOW - 5 * MIN } };
    const settings = { ...SETTINGS, after: './deploy.sh' };
    await start([sampleIteration({ row, settings, recent: [mine] })]);
    const p = await r.page();
    const now = (): string => text(p.$('[data-it-over] [data-it-after]'));
    expect(now()).toBe('The command once work is in is up next, for #12 #13.');
    r.panel.change('abc123', (d) => void (d.row.after = { ...row.after, ran: NOW - 3 * MIN }));
    await moves(8);
    expect(now()).toBe('The command once work is in is running, for #12 #13 · 3 min. What needs a copy of the project waits for it.');
    r.panel.change('abc123', (d) => {
      delete d.row.after;
      Object.assign(d.row, { status: 'paused', pause: { why: 'after', at: NOW, note: 'exit 3\nno route' } });
    });
    await moves(9);
    expect(now()).toContain('did not go through, for #12. Once it does, the iteration goes on.');
    expect(p.el.textContent).toMatch(/Paused: the command that runs once work is in did not go through[^]*no route/);
    // It was paused before that for something else, which running it again does not settle.
    r.panel.change('abc123', (d) => void (d.row.pause!.over = { why: 'foreign', at: NOW - MIN }));
    await moves(10);
    expect(now()).toContain('The iteration was paused before that, and stays paused when it does.');
    expect(p.el.textContent).toMatch(/did not go through\. Paused already before that: a change got into main around it/);
    await p.tap('[data-it-over] [data-it-act="after"]');
    expect(r.panel.calls.at(-1)).toBe('after abc123 {"op":"after"}');
    expect(now()).toBe('The command once work is in is up next, for #12.');
    // Without a command there is nothing to run again.
    r.panel.change('abc123', (d) => {
      delete d.row.after;
      delete d.settings.after;
    });
    await moves(11);
    expect(p.$('[data-it-after]')).toBeNull();
  });

  it('has in a record what came of that command: how long it ran, what it said when it failed, or that it did not run', async () => {
    const ran = { ok: true, at: NOW - 9 * MIN, end: NOW - 7 * MIN };
    const list = [
      landed({ after: ran }),
      landed({ key: '11', after: { ...ran, ok: false, note: 'exit 3\nno route to the server' } }),
      landed({ key: '10' }),
      landed({ key: '9' }),
      landed({ key: '8', outcome: 'rejected' }),
    ];
    const p = await records(list, { row: { after: { sha: 'm9', jobs: [9], at: NOW, ran: NOW - 2 * MIN } }, settings: { ...SETTINGS, after: './deploy.sh' } });
    const last = async (key: string): Promise<string> => {
      await open(p, key);
      const step = row(p, key).querySelector('[data-it-step="after"]');
      return step ? `${step.className}: ${text(step).replace(/\S+ \d+ \d\d:\d\d|\b\d\d:\d\d/g, '@')}` : 'nothing';
    };
    expect(await last('12')).toBe('is-ok: Command once work is in @ – @ · 2 min');
    expect(await last('11')).toBe('is-bad: Command once work is in did not go through @ – @ · 2 min exit 3 no route to the server');
    expect(await last('10')).toBe(': Command once work is in did not run for this one');
    expect(await last('9')).toMatch(/^: Command once work is in .*@.* · 2 min$/);
    expect(await last('8')).toBe('nothing');
  });

  it('has the files a job changed in an opened record, and how many more there were', async () => {
    const p = await records([landed({ commit: 'abcdef1234567', files: ['src/a.ts', 'docs/b.md'], filesMore: 1_200 }), landed({ key: '11', commit: 'abcdef1234567' })]);
    await open(p, '12');
    await open(p, '11');
    const whole = (key: string): Element => row(p, key).querySelector('[data-it-whole]')!;
    expect([...whole('12').querySelectorAll('.it-files code')].map(text)).toEqual(['src/a.ts', 'docs/b.md']);
    expect(text(whole('12').querySelector('.it-files'))).toContain('and 1,200 more');
    expect(text(whole('12'))).toContain('Files changed');
    // From before they were kept.
    expect(whole('11').querySelector('.it-files')).toBeNull();
    for (const key of ['12', '11']) expect(text(whole(key).querySelector('.it-commit'))).toContain('abcdef123');
  });

  it('has a picking that brought several jobs only for who looks for it: it is none of them', async () => {
    const together = { key: 'r3', at: NOW, outcome: 'picked' as const, title: 'Picked 14, 15', picked: spent(1_000, 0.1) };
    const p = await records([together, landed()]);
    expect([p.$('[data-it-rec="r3"]'), row(p, '12') !== null]).toEqual([null, true]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    p.type('[data-it-search]', 'picked 14');
    await vi.advanceTimersByTimeAsync(1_000);
    vi.useRealTimers();
    await settle();
    expect(text(row(p, 'r3').querySelector('.it-out'))).toBe('Picked several');
  });

  it('tells why it ended as it did once: with the step that says it, or below', async () => {
    const bad = { what: 'check' as const, at: DAY0, end: DAY0 + MIN, bad: 'drop' as const, why: LONG };
    const p = await records([
      landed({ key: '12', outcome: 'rejected', note: LONG, steps: [bad] }),
      landed({ key: '11', outcome: 'refused', note: 'Not what I meant.', steps: [{ ...bad, bad: undefined, why: 'It works.' }] }),
      { key: 'r3', at: DAY0, outcome: 'none', title: 'Read the logs', note: LONG },
      { key: '2', at: DAY0, outcome: 'landed', title: 'From long ago' },
      landed({ key: '1', steps: [{ ...bad, why: 'x'.repeat(50), whyMore: 1_234 }] }),
    ]);
    const times = (key: string, words: string): number => row(p, key).textContent!.split(words).length - 1;
    expect(times('12', 'The end of it')).toBe(0);
    for (const key of ['12', '11', 'r3', '2', '1']) await open(p, key);
    expect([times('12', 'The end of it'), times('12', 'The number is one behind.')]).toEqual([1, 1]);
    expect([times('11', 'Not what I meant.'), times('11', 'It works.')]).toEqual([1, 1]);
    expect(times('r3', 'The end of it')).toBe(1);
    expect(text(row(p, '2').querySelector('[data-it-whole]'))).toBe('Nothing more is on record of this one.');
    expect(text(row(p, '1').querySelector('.it-why'))).toContain('[1,234 more characters were not kept]');
  });

  it('has the words a job came in, above what was made of them, and by themselves where that is all there was', async () => {
    const words = 'The app says nothing\nof itself';
    const p = await records([landed({ words }), { key: '2', at: NOW - 5 * MIN, outcome: 'declined', title: 'Dark mode', words: 'Dark mode\nfor the night', note: 'The system does it.' }]);
    await open(p, '12');
    expect(text(row(p, '12').querySelector('[data-it-whole]'))).toMatch(/^As it was written The app says nothing of itself\s?What was asked Show the queue length/);
    await open(p, '2');
    expect(text(row(p, '2').querySelector('[data-it-whole]'))).toMatch(/^As it was written\s?Dark mode for the night\s?Reason\s?The system does it\.$/);
  });

  it('says so when a record cannot be fetched, and tries again', async () => {
    const p = await records([landed({ key: '12' })]);
    const [rec] = r.panel.older.get('abc123')!;
    const { record } = r.panel;
    r.panel.record = () => undefined;
    await open(p, '12');
    expect(text(p.$('[data-it-whole]'))).toBe('no such record Retry');
    r.panel.record = record;
    await p.tap('[data-it-act="retry"]');
    expect(p.$('[data-it-whole]')!.textContent).toContain(rec!.asked!.what);
  });

  it('keeps what is open and the pages turned to while the iteration goes on, and brings in what is new', async () => {
    const many = Array.from({ length: 70 }, (_, i) => landed({ key: String(70 - i), title: `Done ${70 - i}` }));
    const p = await records([...many]);
    await p.tap('.it-older');
    await open(p, '15');
    await open(p, '70');
    const keys = (): string[] => p.all('[data-it-rec]').map((e) => e.dataset.itRec!);
    expect(keys()).toHaveLength(60);
    const kept = row(p, '15');

    const list = r.panel.older.get('abc123')!;
    list.unshift(landed({ key: '71', title: 'Done 71' }));
    await moves(4);
    expect(keys()).toEqual(Array.from({ length: 61 }, (_, i) => String(71 - i)));
    expect(row(p, '15')).toBe(kept);
    expect(p.all('[data-it-whole]')).toHaveLength(2);
    expect(r.asked('/api/iterate/record?')).toHaveLength(2);

    // One that was written again is at the top of the log, and is read again where it is open.
    list.unshift({ ...list.splice(list.findIndex((x) => x.key === '15'), 1)[0]!, outcome: 'refused', note: 'Not this one.' });
    await moves(5);
    expect(keys().slice(0, 3)).toEqual(['15', '71', '70']);
    expect(new Set(keys()).size).toBe(61);
    expect(r.asked('/api/iterate/record?').slice(2)).toEqual(['/api/iterate/record?id=abc123&key=15']);
    expect(row(p, '15').querySelector('[data-it-whole]')!.textContent).toContain('Not this one.');

    // More came than a page holds: nothing is left out between them and those that were there.
    for (let n = 72; n < 112; n++) list.unshift(landed({ key: String(n), title: `Done ${n}` }));
    await moves(6);
    expect(keys()).toHaveLength(101);
    expect(keys().slice(0, 42)).toEqual([...Array.from({ length: 40 }, (_, i) => String(111 - i)), '15', '71']);
    await p.tap('.it-older');
    expect(keys()).toHaveLength(111);
    expect(p.$('.it-older')).toBeNull();
  });
});

describe('the few judgements under the direction', () => {
  it('are on one page with it, and hold no more than there is room for', async () => {
    await start([sampleIteration({ page: { ok: true, text: 'x'.repeat(1_600), mtimeMs: 1, size: 1_600, sha256: '0'.repeat(64) } })]);
    const p = await r.page({ id: 'abc123', tab: 'direction' });
    expect(p.all('[data-it-page]').map((e) => e.dataset.itPage)).toEqual(['direction', 'status']);
    const save = (): HTMLButtonElement => p.$<HTMLButtonElement>('[data-it-page="status"] [data-it-act="save"]')!;
    p.type('textarea[name=status]', 'x'.repeat(1_520));
    expect([save().disabled, p.$('[data-it-page="status"] .it-savenote')?.textContent]).toEqual([true, '20 characters too long to save']);
    p.type('textarea[name=status]', 'x'.repeat(1_500));
    expect(save().disabled).toBe(false);
  });
});

describe('the records', () => {
  it('lists what was done, newest first, and older ones on request', async () => {
    await start();
    r.panel.older.set('abc123', [
      { key: 'r40', at: NOW, outcome: 'none', title: 'Read the issues', note: 'Read the issues and the logs.' },
      ...Array.from({ length: 31 }, (_, i) => ({ key: String(31 - i), at: NOW, outcome: 'landed' as const, title: `Done ${31 - i}`, commit: 'c'.repeat(40), landed: 'd'.repeat(40) })),
    ]);
    const p = await r.page({ id: 'abc123', tab: 'records' });
    expect(p.all('.it-rec')).toHaveLength(30);
    expect(p.$('[data-it-rec="r40"]')?.textContent).toContain('Found nothing');
    expect(p.$('[data-it-rec="r40"] .it-rec-title')?.textContent?.trim()).toBe('');
    expect(p.$('[data-it-rec="31"]')?.textContent).toContain('In main');
    await p.tap('.it-older');
    expect(p.all('.it-rec')).toHaveLength(32);
    expect(p.$('.it-older')).toBeNull();
  });
});

describe('several iterations of one project', () => {
  const others = (): IteratePanelDetail[] => [
    sampleIteration({ row: { id: 'here01', name: 'speed' } }),
    sampleIteration({ row: { id: 'here02', name: 'docs', status: 'paused' } }),
    sampleIteration({ row: { id: 'over01', name: 'long over', status: 'ended' } }),
    sampleIteration({ row: { id: 'else01', name: 'another', project: { dir: '/home/me/projects/sample-app-2', branch: 'main' } } }),
    sampleIteration({ row: { id: 'host01', name: 'far away', project: { host: 'myhost', dir: '/home/me/projects/sample-app', branch: 'main' } } }),
  ];

  it('is said where another is made, as soon as the directory is one of theirs, with what to do about it', async () => {
    await start(others());
    const p = await r.page({});
    const note = (): string => (p.$('[data-it-beside]')?.textContent ?? '').replace(/\s+/g, ' ').trim();
    for (const dir of ['', '/home/me/projects', '/home/me/projects/sample-app-3', '/home/me/projects/sample']) {
      p.type('#it-new-dir', dir);
      await settle();
      expect([dir, note(), noteOf(p, 'only')]).toEqual([dir, '', '']);
    }
    for (const dir of ['/home/me/projects/sample-app', '/home/me/projects/sample-app/', '/home/me/projects/sample-app/src', '~/projects/sample-app']) {
      p.type('#it-new-dir', dir);
      await settle();
      expect([dir, note()]).toEqual([dir, 'speed, docs already work on this project. Give each a direction of its own.']);
      expect([dir, noteOf(p, 'only')]).toEqual([dir, 'speed, docs also at work on this project: best keep each to directories of its own']);
    }
    p.type('#it-new-dir', '/home/me/projects/sample-app-2');
    await settle();
    expect(note()).toContain('another already works on this project.');
  });

  it('says of what is to be merged that another iteration is at it, of a job in hand and of one that was accepted', async () => {
    const row = { status: 'running' as const, phase: 'merge' as const, wait: { why: 'queue' as const }, item: job };
    const accepted = sampleItem(8, { state: 'accepted' });
    await start([sampleIteration({ row, shelf: [accepted], entries: [sampleEntry(8, { state: 'waiting', item: accepted, wait: { why: 'queue' } })] })]);
    const list = await r.view();
    expect(list.$('.it-state')?.textContent).toContain('Waits for another iteration to finish merging');
    const p = await r.page();
    expect(p.$('[data-it-line="9"] .it-now-sub')?.textContent).toContain('Waits for another iteration to finish merging');
    expect(p.$('[data-it-item="8"] .fh-pill')?.textContent).toBe('Waits for another iteration to finish merging');
  });
});

describe('the directories an iteration is kept to', () => {
  it('go with a new one, whose row says so, and are left out where there are none', async () => {
    await start([]);
    const p = await r.page({});
    p.type('#it-new-dir', '/home/me/projects/app');
    expect(rowOf(p, 'only')).toBe('Whole project');
    const s = await openSetting(p, 'only');
    await s.take('some');
    s.type('only', 'src/lab\ndocs/lab');
    await s.save();
    expect(rowOf(p, 'only')).toBe('Only 2 places');
    await p.tap('[data-it-act="create"]');
    const { settings } = JSON.parse(r.panel.calls[0]!.replace(/^\S+ \S* ?/, '')) as IteratePanelNew;
    expect(settings).toMatchObject({ only: ['src/lab', 'docs/lab'] });
  });
});

describe('when it works', () => {
  const HOUR = 60 * MIN;
  /** The daemon has it otherwise, and the page hears of it. */
  const hears = async (patch: (d: IteratePanelDetail) => void): Promise<void> => {
    r.panel.change('abc123', (d) => {
      patch(d);
      d.row.round++;
    });
    await r.registry.executeCommand('iterate.refresh');
    await settle();
  };
  const last = (what: string): unknown => JSON.parse(r.panel.calls.filter((c) => c.startsWith(`${what} `)).at(-1)!.split(' ').slice(2).join(' '));

  it('is said at the top of the list, with what came of the last time jobs were to be looked for', async () => {
    const at = NOW - 3 * HOUR;
    await start([sampleIteration({ settings: { merge: 'docs', quotaFloor: 30, cardAt: '09:00', checks: [], look: { when: 'cron', cron: '0 19 * * *' }, hours: { from: '09:00', to: '18:00' } }, looks: { last: { planned: at, skipped: 'missed' }, next: NOW + 21 * HOUR }, row: { tz: 'UTC' } })]);
    const p = await r.page();
    expect(p.$('[data-it-times]')!.textContent).toMatch(/^looks for jobs Daily at 19:00 · works 09:00–18:00 · next: Tomorrow 19:13 · last: Today 19:13, not looked, it was more than an hour late(?: \(UTC\))?$/);
    await hears((d) => void (d.looks = { last: { planned: at, skipped: 'hours' } }));
    expect(p.$('[data-it-times]')!.textContent).toMatch(/ · last: Today 19:13, not looked, it was outside the hours(?: \(UTC\))?$/);
    await hears((d) => {
      delete d.looks;
      delete d.settings.look;
      delete d.settings.hours;
    });
    expect(p.$('[data-it-times]')).toBeNull();
  });

  it('says of a row what it waits for, and offers to have jobs looked for at once', async () => {
    const wait = async (w: IteratePanelDetail['row']['wait'], queued = 0): Promise<[string, string]> => {
      await hears((d) => {
        Object.assign(d.row, { phase: 'rest', wait: w });
        d.entries = Array.from({ length: queued }, (_, i) => sampleEntry(i + 1));
      });
      return [said('.it-over .it-state')[0]!, said('[data-it-act="go"]')[0] ?? ''];
    };
    await start();
    const p = await r.page();
    expect(await wait({ why: 'look' })).toEqual(['Nothing to do; it does not look for jobs by itself', 'Look for jobs now']);
    expect((await wait({ why: 'look', until: NOW + HOUR }))[0]).toMatch(/^Looks for jobs again at \d\d:\d\d$/);
    expect((await wait({ why: 'turn', until: NOW + HOUR }))[0]).toMatch(/^The next job starts at \d\d:\d\d$/);
    expect(await wait({ why: 'hours', until: NOW + HOUR })).toEqual([expect.stringMatching(/^Outside its hours, goes on at \d\d:\d\d$/), 'Look for jobs now']);
    // Enough are lined up: there would be nothing to look for. What is enough is in the settings.
    expect((await wait({ why: 'hours', until: NOW + HOUR }, 3))[1]).toBe('');
    for (const [max, queued, go] of [[1, 1, ''], [10, 5, 'Look for jobs now'], [10, 10, '']] as const) {
      await hears((d) => void (d.settings.look = { when: 'cron', cron: '0 9 * * *', max }));
      expect((await wait({ why: 'look', until: NOW + HOUR }, queued))[1], `${queued} of ${max}`).toBe(go);
    }
    await hears((d) => void (d.settings.look = { when: 'never' }));
    expect(await wait({ why: 'rough', until: NOW + HOUR })).toEqual([expect.stringMatching(/^Works out the rest of the list at \d\d:\d\d$/), 'Look for jobs now']);
    expect(await wait({ why: 'none', until: NOW + HOUR })).toEqual([expect.stringContaining('looks again at'), 'Go on now']);
    await p.tap('[data-it-act="go"]');
    expect(last('go')).toEqual({ op: 'go' });
  });

  it('has every time on the page by the clock of the gateway’s schedules, and says whose that is where it is not the reader’s', async () => {
    const [until, zone] = [NOW + HOUR, '(America/New_York)'];
    const entries = [sampleEntry(3), sampleEntry(4), sampleEntry(5, { notBefore: until })];
    const waits: Record<number, NonNullable<IteratePanelDetail['entries'][number]['wait']>> = { 3: { why: 'quota', until }, 4: { why: 'rest', until } };
    const steps = [{ what: 'work' as const, at: NOW - HOUR, end: NOW - 30 * MIN }];
    await start([sampleIteration({ row: { tz: 'America/New_York', phase: 'rest', wait: { why: 'look', until } }, entries, spent: { since: Date.UTC(2023, 10, 15, 2), roles: {} } })]);
    r.panel.older.set('abc123', [{ key: '2', at: NOW - 30 * MIN, outcome: 'landed', title: 'Done', steps }]);
    const { detail } = r.panel;
    r.panel.detail = async (id) => {
      const d = await detail(id);
      for (const e of d?.entries ?? []) if (waits[e.n]) e.wait = waits[e.n];
      return d;
    };
    const p = await r.page();
    expect(said('.it-over .it-state')).toEqual([`Looks for jobs again at 18:13 ${zone}`]);
    expect(said('[data-it-waits]')).toEqual([`waits for quota, until 18:13 ${zone}`, `resting until 18:13 ${zone}`, `waits until Today 18:13 ${zone}`]);
    expect(said('.it-since-day')).toEqual(['since Nov 14']);
    expect(said('[data-it-rec="2"] .it-item-age')).toEqual(['16:43']);
    await p.tap('[data-it-rec="2"] .it-rec-head');
    expect(said('[data-it-rec="2"] .it-step-time')[0]).toMatch(/^16:13 – 16:43 · /);
    expect(said('[data-it-zone]')).toEqual(['Times are in America/New_York, as for scheduled tasks.']);
    await hears((d) => void (d.row.tz = Intl.DateTimeFormat().resolvedOptions().timeZone));
    expect(p.$('[data-it-zone]')).toBeNull();
    expect(p.el.textContent).not.toContain('America/New_York');
  });

  it('is asked with a job that is added, and can be changed as long as nobody has begun it', async () => {
    await start([sampleIteration({ row: { tz: 'UTC' }, entries: [sampleEntry(3), sampleEntry(4, { state: 'candidate', source: 'check' })] })]);
    const p = await r.page();
    p.type('#it-abc123-add', 'Weed the README');
    await p.tap('[data-it-add-when] [data-seg-value="at"]');
    expect(p.$<HTMLButtonElement>('[data-it-act="add"]')!.disabled).toBe(true);
    p.type('#it-abc123-add-at', '2023-11-15T09:30');
    await p.tap('[data-it-act="add"]');
    expect(last('add')).toEqual({ op: 'add', text: 'Weed the README', at: Date.UTC(2023, 10, 15, 9, 30) });
    // For the next one it is as soon as possible again.
    expect(p.$('#it-abc123-add-at')).toBeNull();
    expect(p.$('[data-it-next="5"] [data-it-waits]')!.textContent).toMatch(/^to be worked out when jobs are picked · waits until Tomorrow 09:30/);
    await p.tap('[data-it-next="5"] [data-it-act="time"]');
    expect(p.$<HTMLInputElement>('#it-abc123-time-5')!.value).toBe('2023-11-15T09:30');
    p.type('#it-abc123-time-5', '2023-11-16T10:00');
    await p.tap('[data-it-act="time-set"]');
    expect(last('when')).toEqual({ op: 'when', item: 5, at: Date.UTC(2023, 10, 16, 10) });
    await p.tap('[data-it-next="5"] [data-it-act="time"]');
    await p.tap('[data-it-act="time-off"]');
    expect(last('when')).toEqual({ op: 'when', item: 5, at: null });
    await p.tap('[data-it-act="candidates"]');
    expect(p.$('[data-it-next="4"] [data-it-act="time"]')).toBeNull();
    await p.tap('[data-it-next="3"] [data-it-act="time"]');
    expect(p.$('[data-it-act="time-off"]')).toBeNull();
    // Begun meanwhile, there is nothing to set any more.
    await hears((d) => void (d.entries = d.entries.filter((e) => e.n !== 3)));
    expect(p.$('[data-it-timing]')).toBeNull();
  });

  it('can be again and again: a routine says how it is checked, and is written, changed, switched off and deleted under what comes next', async () => {
    await start([sampleIteration({ row: { tz: 'UTC' } })]);
    const p = await r.page();
    p.type('#it-abc123-add', 'Bring the dependencies up to date');
    await p.tap('[data-it-add-when] [data-seg-value="again"]');
    const add = (): HTMLButtonElement => p.$<HTMLButtonElement>('[data-it-act="add"]')!;
    expect([add().textContent, add().disabled]).toEqual(['Add a routine', true]);
    p.type('#it-abc123-add-verify', 'npm outdated');
    p.type('#it-abc123-add-touches', 'package.json, docs/');
    p.type('#it-abc123-add-again-time', '18:30');
    expect(add().disabled).toBe(false);
    await p.tap('[data-it-act="add"]');
    expect(last('routine')).toEqual({ op: 'routine', cron: '30 18 * * *', what: 'Bring the dependencies up to date', verify: 'npm outdated', touches: ['package.json', 'docs/'] });
    expect([p.$<HTMLTextAreaElement>('#it-abc123-add')!.value, p.$('#it-abc123-add-verify')]).toEqual(['', null]);
    const { id } = r.panel.all.get('abc123')!.routines[0]!;
    const row = `[data-it-routine="${id}"]`;
    expect(said(row)[0]).toMatch(/^Bring the dependencies up to date Daily at 18:30.* next: Today 23:13/);

    await p.tap(`${row} [data-it-act="routine-edit"]`);
    p.type(`#it-abc123-routine-${id}-what`, 'Bring them up to date');
    expect((p.component as unknown as { unsaved(): string | null }).unsaved()).not.toBeNull();
    // It is read again meanwhile, and what is typed stays.
    await hears((d) => void (d.routines[0]!.last = { planned: NOW - HOUR, n: 9, skipped: 'busy' }));
    expect(p.$<HTMLTextAreaElement>(`#it-abc123-routine-${id}-what`)!.value).toBe('Bring them up to date');
    expect(p.$(`${row} [data-it-last]`)!.textContent).toMatch(/^last: Today 21:13.*, skipped, job 9 from the time before was not over$/);
    await p.tap('[data-it-act="routine-save"]');
    expect(last('routine')).toMatchObject({ id, what: 'Bring them up to date', verify: 'npm outdated' });
    expect((p.component as unknown as { unsaved(): string | null }).unsaved()).toBeNull();

    await p.tap(`${row} [data-it-act="routine-off"]`);
    expect(last('routine')).toMatchObject({ id, off: true });
    expect(said(`${row} [data-it-comes]`)).toEqual(['switched off']);
    // Changed while it is off, it stays off.
    await p.tap(`${row} [data-it-act="routine-edit"]`);
    p.type(`#it-abc123-routine-${id}-done`, 'none is old');
    await p.tap('[data-it-act="routine-save"]');
    expect(last('routine')).toMatchObject({ done: 'none is old', off: true });
    await p.tap(`${row} [data-it-act="routine-on"]`);
    expect(last('routine')).not.toHaveProperty('off');
    await p.tap(`${row} [data-it-act="routine-drop"]`);
    await confirm();
    expect(last('routineDrop')).toEqual({ op: 'routineDrop', id });
    expect(p.$('[data-it-routines]')).toBeNull();
  });

  it('says what came of a routine’s last job, and gives back what was typed of one that is deleted elsewhere', async () => {
    const routine = { id: 'weekly', cron: '0 9 * * 1', what: 'Weed the README', verify: 'read it', since: 0 };
    await start([sampleIteration({ row: { item: job, phase: 'work' }, routines: [{ ...routine, last: { planned: NOW - HOUR, n: 9 } }] })]);
    const p = await r.page();
    const came = (): string => p.$('[data-it-last]')!.textContent!;
    expect(came()).toMatch(/, job 9 is being done$/);
    await hears((d) => {
      delete d.row.item;
      d.entries = [];
      d.recent = [{ key: '9', at: NOW, outcome: 'unneeded', title: 'Weed the README' }];
    });
    expect(came()).toMatch(/, Job 9 · Not needed$/);
    await p.tap('[data-it-act="routine-edit"]');
    p.type('#it-abc123-routine-weekly-what', 'Weed all of it');
    await hears((d) => void (d.routines = []));
    expect(said('.it-noticebar')[0]).toContain('was deleted meanwhile, so it was not saved: Weed all of it');
  });

  describe('changed in another window meanwhile', () => {
    const WEED = { id: 'weekly', cron: '0 9 * * 1', what: 'Weed the README', done: 'no weeds', verify: 'read it', since: 0 };
    const WHAT = '#it-abc123-routine-weekly-what';
    /** Nobody told this page of it yet. */
    const elsewhere = (change: object): void => r.panel.change('abc123', (d) => void Object.assign(d.routines[0]!, change));
    const there = (): object => r.panel.all.get('abc123')!.routines[0]!;
    const sent = (): number => r.panel.calls.length;
    const open = async (): Promise<Awaited<ReturnType<Rig['page']>>> => {
      await start([sampleIteration({ routines: [WEED] })]);
      const p = await r.page();
      await p.tap('[data-it-act="routine-edit"]');
      return p;
    };

    it('a routine is not written over before the person says so, and then only with what they changed', async () => {
      const p = await open();
      p.type(WHAT, 'Weed all of it');
      elsewhere({ cron: '0 18 * * 5', done: 'none at all' });
      await p.tap('[data-it-act="routine-save"]');
      expect(sent()).toBe(0);
      expect(said('[data-it-routine] .fh-notice')[0]).toContain('This routine was changed elsewhere while you were at it.');
      expect(p.$<HTMLTextAreaElement>(WHAT)!.value).toBe('Weed all of it');
      await p.tap('[data-it-act="routine-force"]');
      expect(there()).toMatchObject({ cron: '0 18 * * 5', what: 'Weed all of it', done: 'none at all', verify: 'read it' });
      expect(p.$(WHAT)).toBeNull();
    });

    it('a routine can be had as it is now, and written anew from there', async () => {
      const p = await open();
      p.type(WHAT, 'Weed all of it');
      elsewhere({ what: 'Weed the docs' });
      await p.tap('[data-it-act="routine-save"]');
      await p.tap('[data-it-act="routine-reload"]');
      expect([p.$<HTMLTextAreaElement>(WHAT)!.value, p.$('[data-it-act="routine-force"]'), sent()]).toEqual(['Weed the docs', null, 0]);
      p.type(WHAT, 'Weed the docs well');
      await p.tap('[data-it-act="routine-save"]');
      expect(there()).toMatchObject({ what: 'Weed the docs well' });
    });

    it('a routine that is open and not touched is the one that is there now', async () => {
      const p = await open();
      await hears((d) => void (d.routines[0]!.what = 'Weed the docs'));
      expect(p.$<HTMLTextAreaElement>(WHAT)!.value).toBe('Weed the docs');
      p.type(WHAT, 'mine');
      await hears((d) => void (d.routines[0]!.last = { planned: NOW, n: 3 }));
      await p.tap('[data-it-act="routine-save"]');
      expect(there()).toMatchObject({ what: 'mine' });
    });

    it('a routine is switched off as it is now, and stays off where that is what changed', async () => {
      const p = await open();
      p.type(WHAT, 'Weed all of it');
      elsewhere({ off: true });
      await p.tap('[data-it-act="routine-save"]');
      expect(there()).toMatchObject({ what: 'Weed all of it', off: true });
      elsewhere({ what: 'Weed the docs' });
      await p.tap('[data-it-act="routine-on"]');
      expect(there()).toMatchObject({ what: 'Weed the docs' });
      expect(there()).not.toHaveProperty('off');
    });

    it('a routine that is gone is said to be, with what was typed', async () => {
      const p = await open();
      p.type(WHAT, 'Weed all of it');
      r.panel.change('abc123', (d) => void (d.routines = []));
      await p.tap('[data-it-act="routine-save"]');
      expect(said('.it-noticebar')[0]).toContain('was deleted meanwhile, so it was not saved: Weed all of it');
      expect(sent()).toBe(0);
    });

    it('nothing is saved where that cannot be told', async () => {
      const p = await open();
      p.type(WHAT, 'Weed all of it');
      const { detail } = r.panel;
      r.panel.detail = async () => Promise.reject(new Error('offline'));
      await p.tap('[data-it-act="routine-save"]');
      r.panel.detail = detail;
      expect([sent(), p.$<HTMLTextAreaElement>(WHAT)!.value]).toEqual([0, 'Weed all of it']);
      expect(p.$('.it-noticebar')).not.toBeNull();
      await p.tap('[data-it-act="routine-save"]');
      expect(there()).toMatchObject({ what: 'Weed all of it' });
    });

    it('the time of a job is told first, and set by saying so again', async () => {
      await start([sampleIteration({ row: { tz: 'UTC' }, entries: [sampleEntry(3)] })]);
      const p = await r.page();
      await p.tap('[data-it-next="3"] [data-it-act="time"]');
      p.type('#it-abc123-time-3', '2023-11-16T10:00');
      r.panel.change('abc123', (d) => void (d.entries.find((e) => e.n === 3)!.notBefore = Date.UTC(2023, 10, 15, 9)));
      await p.tap('[data-it-act="time-set"]');
      expect(sent()).toBe(0);
      expect(said('.it-noticebar')[0]).toMatch(/^Job 3 was given another time elsewhere: Tomorrow 09:00.*\. Press again to set yours\.$/);
      expect(p.$<HTMLInputElement>('#it-abc123-time-3')!.value).toBe('2023-11-16T10:00');
      await p.tap('[data-it-act="time-set"]');
      expect(last('when')).toEqual({ op: 'when', item: 3, at: Date.UTC(2023, 10, 16, 10) });
    });
  });
});

describe('what closing the page would lose', () => {
  const PAGES = [
    { tab: 'direction', box: 'textarea[name=direction]', on: '[data-it-page="direction"]' },
    { tab: 'status', box: 'textarea[name=status]', on: '[data-it-page="status"]' },
  ] as const;

  it.each(PAGES)('is what is typed in the $tab, until it is put back or saved', async ({ tab, box, on }) => {
    await start();
    const p = await r.page({ id: 'abc123', tab });
    const lost = (): string | null => p.component.unsaved!();
    const read = p.$<HTMLTextAreaElement>(box)!.value;
    expect(lost()).toBeNull();
    p.type(box, 'mine');
    expect(lost()).toBe('Discard the unsaved changes to sample-app?');
    // On another tab of the page it is as unsaved as before.
    await p.tap('[data-tab-id="list"]');
    expect(lost()).not.toBeNull();
    await p.tap(`[data-tab-id="${tab === 'status' ? 'direction' : tab}"]`);
    p.type(box, read);
    expect(lost()).toBeNull();
    p.type(box, 'mine');
    await p.tap(`${on} [data-it-act="save"]`);
    expect(r.panel.calls).toHaveLength(1);
    expect(lost()).toBeNull();
    p.type(box, 'mine, and more');
    expect(lost()).not.toBeNull();
    p.type(box, 'mine');
    expect(lost()).toBeNull();
  });

  it('is nothing when a page typed in and put back was written by the agent meanwhile', async () => {
    await start();
    const p = await r.page({ id: 'abc123', tab: 'status' });
    const box = 'textarea[name=status]';
    const read = p.$<HTMLTextAreaElement>(box)!.value;
    p.type(box, 'mine');
    p.type(box, read);
    r.panel.change('abc123', (d) => {
      d.page = { ok: true, text: 'theirs', mtimeMs: 7, size: 6, sha256: 'f'.repeat(64) };
      d.row.round++;
    });
    await r.registry.executeCommand('iterate.refresh');
    await settle();
    expect(p.component.unsaved!()).toBeNull();
  });

  it('is a new one’s form once something in it is not as it was filled in', async () => {
    await start([]);
    const p = await r.page({});
    expect(p.component.unsaved!()).toBeNull();
    p.type('#it-new-dir', '/home/me/projects/app');
    expect(p.component.unsaved!()).toBe('Discard this new iteration?');
    p.type('#it-new-dir', '');
    expect(p.component.unsaved!()).toBeNull();
    p.type('#it-new-direction', 'Start with the tests.');
    expect(p.component.unsaved!()).not.toBeNull();
  });
});

describe('several jobs at a time', () => {
  const line = (n: number, phase: 'prepare' | 'work' | 'check' | 'merge', more: object = {}) => ({ n, title: `Job of ${n}`, phase, since: NOW - n * MIN, sentBack: 0, topics: { worker: `w${n}`, reviewer: `r${n}` }, wait: { why: 'turn' as const }, ...more });
  const three = [line(4, 'work'), line(5, 'check'), line(6, 'work', { wait: { why: 'stopped' } })];
  const { topics: _t, wait: _w, phase: _p, ...item } = three[0]!;
  const busy = (over: object = {}): IteratePanelDetail => sampleIteration({ row: { phase: 'work', item, lines: three, atOnce: 3, wait: { why: 'turn', role: 'worker' }, ...over } });

  it('each has a row of its own, with how far it is and its own buttons', async () => {
    await start([busy()]);
    const p = await r.page();
    expect(p.all('[data-it-line]').map((e) => e.dataset.itLine)).toEqual(['4', '5', '6']);
    expect(p.all('[data-it-line] [aria-current="step"]').map((e) => e.textContent)).toEqual(['Do', 'Check', 'Do']);
    expect(p.$('[data-it-over] .it-state')?.textContent).toBe('3 jobs under way');
    expect(p.$('[data-it-key="doing"]')?.textContent).toContain('up to 3 at a time');
    expect(p.$('[data-it-line="5"] .it-now-sub')?.textContent).toContain('Being checked · 5 min');
    await p.tap('[data-it-line="5"] [data-it-act="watch"]');
    expect(r.openTopic).toHaveBeenLastCalledWith('r5');
    await r.registry.executeCommand('iterate.refresh');
    await p.tap('[data-it-line="5"] [data-it-act="skip"]');
    expect(said('.fh-dialog').join()).toContain('Drop job 5?');
    await confirm();
    expect(r.panel.calls).toEqual(['skip abc123 {"op":"skip","item":5}']);
  });

  it('one that was stopped says so and goes on by itself, whatever the others do', async () => {
    await start([busy()]);
    const p = await r.page();
    expect(p.$('[data-it-line="6"] .it-now-sub')?.textContent).toContain('You stopped it');
    expect(p.all('[data-it-act="go-on"]')).toHaveLength(1);
    await p.tap('[data-it-line="6"] [data-it-act="go-on"]');
    expect(r.panel.calls).toEqual(['go abc123 {"op":"go","item":6}']);
  });

  it('the list and the menu name each', async () => {
    await start([busy()]);
    const v = await r.view();
    expect(v.all('.it-row .it-now').map((e) => (e.textContent ?? '').trim())).toEqual(['Job 4Job of 4', 'Job 5Job of 5', 'Job 6Job of 6']);
    await v.tap('[data-it-menu]');
    expect(menu()).toEqual(expect.arrayContaining(['Drop job 4…', 'Drop job 5…', 'Drop job 6…']));
  });

  it('the topic of each says where that one stands', () => {
    const { row } = busy();
    const topics = [{ id: 'm', iterate: { id: row.id, role: 'main' as const, row } }, ...[4, 5, 6].map((n) => ({ id: `w${n}`, iterate: { id: row.id, role: 'worker' as const, job: n } }))];
    const says = topics.map((t) => {
      const here = iterateHere(t, topics)!;
      return [iterateLine(here.row, NOW), iterateStateHere(here, NOW).tone];
    });
    expect(says).toEqual([['3 jobs under way', 'run'], ['Job 4 · Being done', 'run'], ['Job 5 · Being checked', 'run'], ['Job 6 · You stopped it; it goes on when you say so', 'attn']]);
  });

  it('what went in meanwhile and is in the way is told, while it waits to be done over and while it is', async () => {
    const why = 'src/a.ts (abc1234 Another way)';
    const d = busy();
    d.shelf = [sampleItem(7, { state: 'rework', collided: why })];
    d.entries = [{ ...sampleEntry(4), state: 'doing', collided: why }];
    await start([d]);
    const p = await r.page();
    expect(p.all('[data-it-collided]').map((e) => e.closest<HTMLElement>('[data-it-line],[data-it-item]')!.dataset)).toMatchObject([{ itLine: '4' }, { itItem: '7' }]);
    for (const e of p.all('[data-it-collided]')) expect(e.textContent).toContain(why);
  });
});

describe('whether jobs are checked', () => {
  type Page = Awaited<ReturnType<Rig['page']>>;
  const last = (what: string): unknown => {
    const call = r.panel.calls.filter((c) => c.startsWith(`${what} `)).at(-1);
    return call && JSON.parse(call.slice(call.indexOf('{')));
  };
  const choose = async (p: Page, id: string, value: string): Promise<void> => {
    const d = p.$<FhDropdownElement>(`#${id}`)!;
    d.value = value;
    d.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
  };
  const hears = async (patch: (d: IteratePanelDetail) => void): Promise<void> => {
    r.panel.change('abc123', (d) => {
      patch(d);
      d.row.round++;
    });
    await r.registry.executeCommand('iterate.refresh');
    await settle();
  };
  const text = (p: Page, sel: string): string => (p.$(sel)?.textContent ?? '').replace(/\s+/g, ' ').trim();
  const toggle = (n: number): string => `[data-it-check="${n}"] [role="switch"]`;

  it('lets a new one begin without an agent for it, where none is on that machine', async () => {
    const form: Partial<IteratePanelForm> = { agents: [{ id: 'alpha' }, { id: 'gamma', host: 'myhost' }], defaults: { main: { agent: 'alpha' }, worker: { agent: 'alpha' }, reviewer: { agent: 'gamma' } } };
    await start([], { form });
    const p = await r.page({});
    p.type('#it-new-dir', '/home/me/projects/app');
    await p.tap('[data-it-act="create"]');
    expect(text(p, '.it-noticebar')).toContain('Reviewer');
    expect(r.panel.calls).toEqual([]);
    await (await openSetting(p, 'check')).take('none');
    expect([rowOf(p, 'reviewer'), noteOf(p, 'reviewer')]).toEqual(['Not needed', '']);
    await p.tap('[data-it-act="create"]');
    expect(last('new')).toMatchObject({ settings: { verify: 'none' }, roles: { reviewer: { follow: true } } });
  });

  it('has a switch for each job that is not through, which says who has it so', async () => {
    const line = { phase: 'check' as const, wait: { why: 'turn' as const, role: 'reviewer' as const } };
    await start([
      sampleIteration({
        row: { item: job, ...line, lines: [{ ...job, ...line, topics: {} }] },
        entries: [
          sampleEntry(9, { state: 'doing', crossable: false }),
          sampleEntry(3),
          sampleEntry(4, { check: { need: false, open: true, by: 'main', why: 'one word' } }),
          sampleEntry(5, { state: 'rough', check: { need: true, open: true, by: 'person' } }),
          sampleEntry(6, { check: { need: false, open: true } }),
        ],
      }),
    ]);
    const p = await r.page();
    const on = (n: number): string | null => p.$(toggle(n))!.getAttribute('aria-checked');
    expect([9, 3, 4, 5, 6].map(on)).toEqual(['true', 'true', 'false', 'true', 'false']);
    expect([3, 4, 5, 6].map((n) => text(p, `[data-it-next="${n}"] [data-it-check-text]`))).toEqual(['', 'Not checked, the main agent: one word', 'Checked, as you said', 'Not checked']);
    expect(p.$(toggle(3))!.getAttribute('aria-label')).toBe('Check of job 3');
    await p.tap(toggle(3));
    expect(last('verify')).toEqual({ op: 'verify', item: 3, need: false });
    expect([on(3), text(p, '[data-it-next="3"] [data-it-check-text]')]).toEqual(['false', 'Not checked, as you said']);
    await p.tap(toggle(4));
    expect(last('verify')).toEqual({ op: 'verify', item: 4, need: true });
    // The one under way: its check is called off, and is no step of it any more.
    expect(p.all('[data-it-line="9"] .it-steps li').length).toBe(4);
    await p.tap(toggle(9));
    expect(last('verify')).toEqual({ op: 'verify', item: 9, need: false });
    await hears((d) => {
      d.row.phase = d.row.lines[0]!.phase = 'merge';
      d.row.wait = d.row.lines[0]!.wait = undefined;
    });
    expect(p.all('[data-it-line="9"] .it-steps li').map((li) => [li.textContent, li.className])).toEqual([['Prepare', 'is-done'], ['Do', 'is-done'], ['Merge', 'is-now']]);
    // Through: there is nothing to say any more.
    await hears((d) => void (d.entries.find((e) => e.n === 9)!.check = { need: true, open: false }));
    expect(p.$(toggle(9))).toBeNull();
  });

  it('cannot be missed on what was not checked, neither where it waits nor once it is in', async () => {
    const rec = (n: number, over: Partial<IterateRecord>): IterateRecord => ({ key: String(n), at: NOW, outcome: 'landed', title: `Job ${n}`, ...(over.outcome ? {} : { commit: 'c'.repeat(40), landed: 'd'.repeat(40) }), ...over });
    await start([sampleIteration({ shelf: [sampleItem(7, { unchecked: true, reason: 'Tried:\n- opened it → fine' }), sampleItem(8), sampleItem(6, { unchecked: true, reason: '' })] })]);
    r.panel.older.set('abc123', [rec(3, { unchecked: true }), rec(2, {}), rec(1, { outcome: 'rejected', unchecked: true })]);
    const p = await r.page();
    expect(text(p, '[data-it-item="7"] [data-it-unchecked]')).toBe('Not checked');
    expect(text(p, '[data-it-item="7"] .it-item-body')).toContain('Nobody else looked at it. Its worker says: Tried: - opened it → fine');
    expect(text(p, '[data-it-item="6"] .it-item-body')).toContain('its worker did not say what it tried');
    expect(p.$('[data-it-item="8"] :is([data-it-unchecked],[data-it-alone])')).toBeNull();
    expect([3, 2, 1].map((n) => text(p, `[data-it-rec="${n}"] .it-rec-head`))).toEqual([expect.stringMatching(/^In main ?Not checked/), expect.not.stringContaining('Not checked'), expect.stringMatching(/^Failed the project's checks/)]);
  });

  it('is said of a routine too', async () => {
    await start();
    const p = await r.page();
    p.type('#it-abc123-add', 'Bring them up to date');
    await p.tap('[data-it-add-when] [data-seg-value="again"]');
    p.type('#it-abc123-add-verify', 'npm outdated');
    await choose(p, 'it-abc123-add-check', 'no');
    await p.tap('[data-it-act="add"]');
    expect(last('routine')).toMatchObject({ op: 'routine', check: false });
    const { id } = r.panel.all.get('abc123')!.routines[0]!;
    expect(text(p, `[data-it-routine="${id}"] .it-next-sub`)).toContain('Not checked, as you said');
    await p.tap(`[data-it-routine="${id}"] [data-it-act="routine-edit"]`);
    await choose(p, `it-abc123-routine-${id}-check`, 'as');
    await p.tap('[data-it-act="routine-save"]');
    expect(last('routine')).not.toHaveProperty('check');
  });
});
