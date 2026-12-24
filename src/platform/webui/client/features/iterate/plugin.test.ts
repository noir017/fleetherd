// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { fakeIteratePanel, sampleItem, sampleIteration } from '../../../iterate.test-helpers.js';
import type { IterateRecord } from '../../../../../core/iterate.js';
import type { IteratePanelDetail, IteratePanelEdit, IteratePanelForm, IteratePanelNew, IteratePanelOp } from '../../../../workbench.js';
import type { FilesPanelExpect } from '../../../../workbench.js';
import { Emitter } from '../../base/event.js';
import type { OfflineMachine } from '../../components/agentpicker/index.js';
import type { FhDropdownElement } from '../../components/index.js';
import { setLocale } from '../../i18n/index.js';
import type { TopicInfo } from '../../plugins/api.js';
import { PluginManager } from '../../plugins/host.js';
import { ContributionRegistry, WebuiEventBus } from '../../plugins/registry.js';
import { ApiError, type ApiClient } from '../../services/api.js';
import { StorageService } from '../../services/storage.js';
import { READER_OPEN_COMMAND, READER_OPEN_IMAGE_COMMAND } from '../reader/plugin.js';
import { createIteratePlugin } from './plugin.js';
import type { IteratePanelComponent, IteratePanelInitContext } from './types.js';

const NOW = 1_700_000_000_000;
const MIN = 60_000;

const settle = async (): Promise<void> => {
  for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0));
};

/** The plugin over the fake daemon panel, with the routes' answers: a refusal is a 400, a conflict a 409. */
async function rig(opts: { form?: Partial<IteratePanelForm>; off?: boolean; offline?: OfflineMachine[]; recorded?: boolean } = {}) {
  const panel = fakeIteratePanel({ evidenceDir: '/evidence', now: () => NOW, ...(opts.form ? { form: opts.form } : {}) });
  let topics: Array<TopicInfo & { iterate?: unknown }> = [];
  let onScreen: string[] = [];
  let reachable = true;
  const answer = (r: { ok: boolean; conflict?: true; error?: string }): unknown => {
    if (r.ok) return r;
    throw new ApiError('refused', r.conflict ? 409 : 400, r);
  };
  const getJson = vi.fn(async (path: string): Promise<unknown> => {
    if (!reachable) throw new Error('offline');
    const url = new URL(path, 'http://page');
    const id = url.searchParams.get('id') ?? '';
    switch (url.pathname) {
      case '/api/iterate':
        return opts.off ? { enabled: false, rows: [], problems: [] } : { enabled: true, ...panel.list() };
      case '/api/iterate/form':
        return { ok: true, form: panel.form() };
      case '/api/iterate/one': {
        const detail = await panel.detail(id);
        return detail ? { ok: true, detail } : answer({ ok: false, error: 'no such iteration' });
      }
      case '/api/iterate/records':
        return { ok: true, ...panel.records(id, url.searchParams.get('before') ?? undefined) };
      case '/api/iterate/record': {
        const record = panel.record(id, url.searchParams.get('key') ?? '');
        return record ? { ok: true, record: structuredClone(record) } : answer({ ok: false, error: 'no such record' });
      }
      case '/api/models':
        return { ok: true, options: [{ value: 'large', name: 'Large' }] };
      default: {
        const at = url.searchParams.get('dir') ?? '/home/me/projects';
        if (at.includes('locked')) return answer({ ok: false, error: `${at}: permission denied` });
        const names = at === '/home/me/projects' ? ['listed', 'locked'] : ['src'];
        return {
          agentId: url.searchParams.get('agent'),
          browsing: at,
          breadcrumbs: [{ name: 'projects', path: '/home/me/projects', buttonId: '' }],
          ...(at === '/home/me/projects' ? {} : { parent: { path: '/home/me/projects', buttonId: '' } }),
          selectCurrent: { path: at, buttonId: '' },
          entries: names.map((name) => ({ name, path: `${at}/${name}`, enterId: '', pickId: '' })),
          truncated: 0,
        };
      }
    }
  });
  const postJson = vi.fn(async (path: string, body: unknown): Promise<unknown> => {
    const { id, ...rest } = body as { id: string };
    if (path === '/api/iterate/new') return answer(await panel.create(body as IteratePanelNew));
    if (path === '/api/iterate/edit') return answer(await panel.edit(id, rest as IteratePanelEdit));
    if (path === '/api/iterate/op') return answer(await panel.op(id, rest as unknown as IteratePanelOp));
    const page = body as { text: string; expect: FilesPanelExpect };
    return answer(await panel.writePage(id, page.text, page.expect));
  });
  const openEditor = vi.fn();
  const openTopic = vi.fn();
  const notify = vi.fn();
  const openTalk = vi.fn();
  const registry = new ContributionRegistry({ openEditor });
  const events = new WebuiEventBus();
  const manager = new PluginManager({
    registry,
    events,
    storage: new StorageService('', { getItem: () => null, setItem: () => {}, removeItem: () => {} }),
    api: { getJson, postJson } as unknown as ApiClient,
    topics: { list: () => topics, active: () => topics[0], open: openTopic, insertIntoComposer: vi.fn() },
  });
  manager.register(createIteratePlugin({ now: () => NOW, notify, offline: () => opts.offline ?? [], getOnScreen: () => onScreen, talks: { recorded: opts.recorded ?? true, open: openTalk } }), { builtin: true });
  await manager.activateAll();
  const readers = { image: vi.fn(), text: vi.fn() };
  registry.commands.register(READER_OPEN_IMAGE_COMMAND, readers.image);
  registry.commands.register(READER_OPEN_COMMAND, readers.text);

  const mounted: IteratePanelComponent[] = [];
  const mount = async (component: IteratePanelComponent, params?: unknown) => {
    const close = vi.fn();
    const visibility = new Emitter<boolean>();
    const api = {
      id: 'p',
      group: 'main',
      params,
      isVisible: false,
      onDidVisibilityChange: visibility.event,
      onDidDimensionsChange: new Emitter<{ width: number; height: number }>().event,
      setTitle: vi.fn(),
      setBadge: vi.fn(),
      focus: vi.fn(),
      close,
    };
    mounted.push(component);
    document.body.appendChild(component.element);
    /** Its tab comes to the front of its group, or goes behind another. */
    const show = (visible: boolean): void => {
      api.isVisible = visible;
      visibility.fire(visible);
    };
    component.init(params, { id: 'p', api } as unknown as IteratePanelInitContext);
    // As the dock does it: made first, brought to the front after.
    show(true);
    await settle();
    const el = component.element;
    const $ = <T extends HTMLElement = HTMLElement>(sel: string): T | null => el.querySelector<T>(sel);
    const tap = async (sel: string): Promise<void> => {
      const target = $(sel);
      if (!target) throw new Error(`nothing at ${sel} in ${el.innerHTML.slice(0, 2000)}`);
      target.click();
      await settle();
    };
    const type = (sel: string, value: string): void => {
      const input = $<HTMLInputElement>(sel)!;
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    };
    return { component, el, $, tap, type, close, show, all: (sel: string) => [...el.querySelectorAll<HTMLElement>(sel)] };
  };
  return {
    panel,
    /** The paths asked for, in order. */
    asked: (of: string): string[] => getJson.mock.calls.map(([path]) => path).filter((path) => path.startsWith(of)),
    registry,
    events,
    openEditor,
    openTopic,
    openTalk,
    notify,
    readers,
    setTopics: (list: typeof topics) => {
      topics = list;
      events.emit('topic.list', { topics: list });
    },
    /** The topics on screen; the page says so with a `topic.list`. */
    setOnScreen: (...ids: string[]) => {
      onScreen = ids;
      events.emit('topic.list', { topics });
    },
    cutOff: () => (reachable = false),
    view: () => mount(registry.getView('iterate')!.component()),
    page: (params: unknown = { id: 'abc123' }) => mount(registry.getEditor('iterate')!.component(), params),
    stop: () => {
      for (const c of mounted) c.dispose();
      manager.dispose();
      events.dispose();
      registry.dispose();
    },
  };
}
type Rig = Awaited<ReturnType<typeof rig>>;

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
    expect(rows[2]).toBe('lost Paused: several jobs in a row came to nothing');
    expect(rows[5]).toMatch(/^slow The last jobs came to nothing, picks again at \d/);
    expect(rows[3]).toBe('busy Job 9Say why a run was skipped Being checked · 26 min 1 to accept');
    expect(rows[0]).toContain('1 for you to decide');
    expect(rows[1]).toBe('stuck Paused: the machine or an agent broke down several jobs in a row');
    expect(rows[4]).toMatch(/^waits Found nothing worth doing, looks again at \d/);
    expect(rows[6]).toBe('fresh Settle the direction, then start it');
  });

  it('opens its page from a row, with the keys too, and what waits to be accepted from its count', async () => {
    await start([sampleIteration({ row: { topics: { main: 't1' } }, shelf: [sampleItem(7)] })]);
    const v = await r.view();
    const page = ['iterate', { id: 'abc123', title: 'sample-app' }, { id: 'iterate:abc123' }];
    await v.tap('.it-row');
    for (const key of ['Enter', ' ']) v.$('.it-row')!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    expect(r.openEditor.mock.calls).toEqual([page, page, page]);
    await v.tap('.it-tag.is-wait');
    expect(r.openEditor).toHaveBeenLastCalledWith('iterate', { id: 'abc123', tab: 'results', title: 'sample-app' }, { id: 'iterate:abc123' });
    expect(r.openEditor).toHaveBeenCalledTimes(4);
    expect(r.openTopic).not.toHaveBeenCalled();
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
    ['running' as const, 'results'],
    ['draft' as const, 'direction'],
  ])('leads from the row of a %s one to its %s, and back to the tab and the words left there', async (status, first) => {
    await start([sampleIteration({ row: { status, topics: { main: 't1' } } })]);
    const v = await r.view();
    await v.tap('.it-row');
    const input: unknown = r.openEditor.mock.calls[0]![1];
    const p = await r.page(input);
    const tab = (): string | null | undefined => p.$('.fh-tab-btn[aria-selected="true"]')?.getAttribute('data-tab-id');
    expect(tab()).toBe(first);
    await p.tap('[data-tab-id="status"]');
    p.type('textarea[name=status]', 'half a sent');
    await v.tap('.it-row');
    p.component.update!(r.openEditor.mock.calls[1]![1]);
    await settle();
    expect([tab(), p.$<HTMLTextAreaElement>('textarea[name=status]')?.value]).toEqual(['status', 'half a sent']);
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
    [{ status: 'running' as const, item: job }, ['Pause', 'Drop this job…', 'Clear the main agent’s conversation', 'Open its topic', 'End…', 'Delete…']],
    [{ status: 'running' as const, phase: 'rest' as const, wait: { why: 'none' as const, until: NOW + MIN } }, ['Go on now', 'Pause', 'Clear the main agent’s conversation', 'Open its topic', 'End…', 'Delete…']],
    [{ status: 'paused' as const, pause: { why: 'person' as const, at: 1 } }, ['Go on', 'Open its topic', 'End…', 'Delete…']],
    [{ status: 'ended' as const }, ['Start again', 'Open its topic', 'Delete…']],
    [{ status: 'draft' as const }, ['Open its topic', 'End…', 'Delete…']],
    [{ status: 'draft' as const, wait: { why: 'draft' as const } }, ['Have the main agent draft the direction again', 'Open its topic', 'End…', 'Delete…']],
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
    expect(menu()).toEqual(['Start again', 'Results and settings', 'Delete…']);
    await pick('page');
    expect(r.openEditor.mock.calls).toEqual([['iterate', { id: 'abc123', title: 'sample-app' }, { id: 'iterate:abc123' }]]);
    const p = await r.page();
    await p.tap('[data-it-act="menu"]');
    expect(menu()).toEqual(['Start again', 'Open its topic', 'Delete…']);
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
    expect(r.panel.calls).toEqual(['skip abc123 {"op":"skip","reason":"not worth it"}']);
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
});

/** What a role's closed field says, and choosing from its cards the way a person does. */
const chosen = (p: Awaited<ReturnType<Rig['page']>>, role: string): string | null | undefined => p.$(`[data-role="${role}"] .ap-chosen`)?.textContent;
const chooseAgent = async (p: Awaited<ReturnType<Rig['page']>>, form: string, role: string, agent: string): Promise<void> => {
  await p.tap(`#it-${form}-${role}`);
  await p.tap(`[data-role="${role}"] [data-agent="${agent}"]`);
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
    expect(chosen(p, 'main')).toBe('Follow the default (alpha · large)');
    expect(p.$('.agent-card')).toBeNull();
    expect(p.$('.it-rest summary')?.textContent).toContain('Documents go in, the rest waits for you');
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
    expect(p.$('#it-new-worker-model')).toBeNull();
    await chooseAgent(p, 'new', 'worker', 'beta');
    expect(chosen(p, 'worker')).toBe('beta');
    expect(p.$('[data-role="worker"]')?.textContent).toContain('beta is set to ask before it acts; ignore this if');
    expect(p.$('[data-role="reviewer"]')?.textContent).toContain('The same agent as the worker.');
    p.type('#it-new-worker-model', 'large');
    p.type('#it-new-worker-effort', 'high');
    await p.tap('[data-it-act="create"]');
    expect(JSON.parse(r.panel.calls[0]!.slice('new - '.length)).roles.worker).toEqual({ follow: false, agent: 'beta', model: 'large', effort: 'high' });
  });

  it('asks for agents on the project’s machine when the default is on another', async () => {
    await start([], { form: FORM });
    const p = await r.page({});
    await chooseHost(p, 'myhost');
    expect(chosen(p, 'main')).toBe('The default (alpha · large) is on another machine');
    await p.tap('#it-new-main');
    expect(p.$<HTMLButtonElement>('[data-role="main"] [data-agent=""]')?.disabled).toBe(true);
    expect(p.all('[data-role="main"] [data-agent]').map((b) => b.dataset.agent)).toEqual(['', 'gamma']);
    await p.tap('#it-new-main');
    p.type('#it-new-dir', '/srv/app');
    await p.tap('[data-it-act="create"]');
    expect(p.$('.it-noticebar')?.textContent).toContain('Main agent: choose one on the project’s machine.');
    for (const role of ['main', 'worker', 'reviewer']) await chooseAgent(p, 'new', role, 'gamma');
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

  it('forgets the directory and the three choices with the machine they were on', async () => {
    await start([], { form: FORM });
    const p = await r.page({});
    await p.tap('.wd-row [data-wd-pick="/home/me/projects/listed"]');
    await chooseAgent(p, 'new', 'worker', 'beta');
    await chooseHost(p, 'myhost');
    expect(p.$('.wd-path')).toBeNull();
    expect(p.$('.wd-picker')?.getAttribute('data-wd-agent')).toBe('gamma');
    expect(p.$<HTMLInputElement>('#it-new-dir')?.value).toBe('');
    expect(chosen(p, 'worker')).toBe('The default (alpha) is on another machine');
  });

  it('keeps open what is open, and what is typed, through everything that redraws the form', async () => {
    await start([], { form: FORM });
    const p = await r.page({});
    const input = p.$<HTMLInputElement>('#it-new-dir')!;
    input.focus();
    p.type('#it-new-dir', '/home/me/pro');
    await p.tap('#it-new-worker');
    const card = p.$('[data-role="worker"] [data-agent="beta"]')!;
    const row = p.$('.wd-row')!;
    card.focus();
    r.setTopics([{ id: 't9', title: 'x', lastAt: 0, dir: { name: 'new', path: '/home/me/new' } } as TopicInfo]);
    await r.registry.executeCommand('iterate.refresh');
    p.type('.it-rest input', 'another name');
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

describe('an iteration’s results', () => {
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
    expect(p.$('.it-bar')?.textContent).toContain('Waiting for you: 1');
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
    await p.tap('.it-item-title');
    expect(p.$('.it-details')?.textContent).toContain('<img src=x>');
    expect(p.$('.it-details img')).toBeNull();
    expect(p.all('.it-files code').map((c) => c.textContent)).toEqual(['src/a.ts', 'src/b.ts']);
  });

  it('shows the job in hand by its four steps, and leads to the agent at it', async () => {
    await start([sampleIteration({ row: { phase: 'check', item: job, topics: { main: 't1', reviewer: 't3' } } })]);
    const p = await r.page();
    expect(p.all('.it-steps li').map((li) => `${li.textContent}${li.className ? `:${li.className}` : ''}`)).toEqual(['Pick:is-done', 'Do:is-done', 'Check:is-now', 'Merge']);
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
      { key: '5', at: NOW, outcome: 'landed', title: 'Clearer error', topics: { worker: 'w5' } },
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
    await p.tap('[data-tab-id="records"]');
    expect(['7', '5', '4'].map((n) => talks(p, `[data-it-rec="${n}"]`))).toEqual([['Work chat|history', 'Check chat|history'], ['Work chat|history'], []]);
    await p.tap('[data-it-rec="5"] [data-it-talk="worker"]');
    expect(r.openTalk).toHaveBeenLastCalledWith('w5', 'Job 5 Clearer error · Work chat');
  });

  it('has no way to a deleted topic when the gateway keeps no history', async () => {
    await start([sampleIteration({ shelf: TALKS })], { recorded: false });
    r.setTopics([{ id: 'c7', title: 'Check of job 7', lastAt: 1 }]);
    expect(talks(await r.page(), '[data-it-item="7"]')).toEqual(['Check chat|chat']);
  });

  it('opens on the job asked for', async () => {
    await start([sampleIteration({ shelf: TALKS })]);
    await r.registry.commands.execute('iterate.open', 'abc123', 'results', 6);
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
    await p.tap('[data-it-act="save"]');
    expect(r.panel.calls).toEqual([`page abc123 ${JSON.stringify({ text: 'All good.', expect: { mtimeMs: 1, size: 30, sha256: '0'.repeat(64) } })}`]);
    r.panel.change('abc123', (d) => {
      d.page = { ok: false, error: 'myhost cannot be reached.', text: 'as of yesterday', at: 5 };
      d.row.round++;
    });
    await r.registry.executeCommand('iterate.refresh');
    await settle();
    expect(p.el.textContent).toContain('myhost cannot be reached.');
    expect(p.$('.it-page.is-read')?.textContent).toBe('as of yesterday');
    expect(p.$('textarea')).toBeNull();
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
  const save = (p: Page): Promise<void> => p.tap('[data-it-act="save"]');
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
    await save(p);
    expect([conflict(p), e.there(), inBox(p, e)]).toEqual([true, 'theirs', 'mine']);
    // Saving again is not a way round the question.
    await save(p);
    expect([conflict(p), e.there(), inBox(p, e)]).toEqual([true, 'theirs', 'mine']);
    await theyWrite(e, 'theirs, later');
    await p.tap('[data-it-act="force"]');
    expect([conflict(p), e.there()]).toEqual([false, 'mine']);
    p.type(boxOf(e), 'mine, and more');
    await save(p);
    expect([conflict(p), e.there()]).toEqual([false, 'mine, and more']);
  });

  it.each(EDITORS)('takes theirs of the $tab when told to, and goes on from there', async (e) => {
    await start();
    const p = await r.page({ id: 'abc123', tab: e.tab });
    p.type(boxOf(e), 'mine');
    await theyWrite(e, 'theirs');
    await save(p);
    await p.tap('[data-it-act="reload"]');
    expect([conflict(p), inBox(p, e)]).toEqual([false, 'theirs']);
    p.type(boxOf(e), 'theirs, corrected');
    await save(p);
    expect([conflict(p), e.there()]).toEqual([false, 'theirs, corrected']);
  });

  it.each(EDITORS)('goes on writing the $tab through a save and after it, without a conflict with itself', async (e) => {
    await start();
    const p = await r.page({ id: 'abc123', tab: e.tab });
    p.type(boxOf(e), 'one');
    p.$('[data-it-act="save"]')!.click();
    p.type(boxOf(e), 'one two');
    await settle();
    expect([conflict(p), e.there(), inBox(p, e)]).toEqual([false, 'one', 'one two']);
    await save(p);
    p.type(boxOf(e), 'one two three');
    await save(p);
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
    p.$('[data-it-act="save"]')!.click();
    p.type(boxOf(e), 'one two');
    await settle();
    Object.assign(r.panel, { op, writePage });
    await save(p);
    expect([conflict(p), e.there(), inBox(p, e)]).toEqual([true, 'theirs', 'one two']);
  });

  it.each(EDITORS)('follows the $tab while nothing is typed, and starts from what it followed to', async (e) => {
    await start();
    const p = await r.page({ id: 'abc123', tab: e.tab });
    await theyWrite(e, 'theirs');
    expect(inBox(p, e)).toBe('theirs');
    p.type(boxOf(e), 'theirs, corrected');
    await save(p);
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
    await save(p);
    overtaken(old);
    await settle();
    expect(inBox(p, e)).toBe('mine');
    p.type(boxOf(e), 'mine, and more');
    await save(p);
    expect([conflict(p), e.there()]).toEqual([false, 'mine, and more']);
  });

  it('counts a status page the agent makes while the first one is being typed', async () => {
    await start([sampleIteration({ page: { ok: true, text: '', missing: true } })]);
    const p = await r.page({ id: 'abc123', tab: 'status' });
    const [, status] = EDITORS;
    p.type(boxOf(status), 'mine');
    await theyWrite(status, 'theirs');
    await save(p);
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

  it('is on each finished job on the results tab too, and tells how long one waits by now', async () => {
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
    await p.tap('[data-tab-id="records"]');
    expect([line(p, '12'), line(p, '13')]).toEqual([of(12), of(13)].map((_, i) => `${took} waited for you ${['1 h 30 min', '10 min'][i]}`));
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

describe('the records and the settings', () => {
  it('lists what was done, newest first, and older ones on request', async () => {
    await start();
    r.panel.older.set('abc123', [
      { key: 'r40', at: NOW, outcome: 'none', title: 'Read the issues', note: 'Read the issues and the logs.' },
      ...Array.from({ length: 31 }, (_, i) => ({ key: String(31 - i), at: NOW, outcome: 'landed' as const, title: `Done ${31 - i}` })),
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

  it('saves a changed setting, and says when a new agent takes over', async () => {
    await start();
    const p = await r.page({ id: 'abc123', tab: 'settings' });
    expect(p.$('.it-savenote')?.textContent).toBe('A changed agent starts with the next job.');
    expect(p.$<HTMLButtonElement>('[data-it-act="save"]')?.disabled).toBe(true);
    p.type('#it-abc123-checks', 'npm test\n\n npm run lint ');
    p.type('#it-abc123-quota', '95');
    await p.tap('[data-it-act="save"]');
    const sent = JSON.parse(r.panel.calls[0]!.slice('edit abc123 '.length)) as IteratePanelEdit;
    expect(sent.settings).toMatchObject({ checks: ['npm test', 'npm run lint'], quotaFloor: 90, setup: '' });
    expect(p.$('.it-noticebar')?.textContent).toContain('Saved.');
  });

  it('asks for the files and directories that go in by themselves, once that rule is chosen', async () => {
    await start([sampleIteration({})]);
    const p = await r.page({ id: 'abc123', tab: 'settings' });
    const choose = async (value: string): Promise<void> => {
      const d = p.$<FhDropdownElement>('#it-abc123-merge')!;
      d.value = value;
      d.dispatchEvent(new Event('change', { bubbles: true }));
      await settle();
    };
    expect(p.$('#it-abc123-paths')).toBeNull();
    await choose('paths');
    await p.tap('[data-it-act="save"]');
    expect(p.$('.it-noticebar')?.textContent).toContain('List at least one file or directory');
    p.type('#it-abc123-paths', 'src/lab\n../other');
    await p.tap('[data-it-act="save"]');
    expect(p.$('.it-noticebar')?.textContent).toContain('../other: write a file or a directory inside the project');
    expect(r.panel.calls).toEqual([]);
    p.type('#it-abc123-paths', ' src/lab/ \n\nsrc/list.ts');
    await p.tap('[data-it-act="save"]');
    const sent = JSON.parse(r.panel.calls[0]!.slice('edit abc123 '.length)) as IteratePanelEdit;
    expect(sent.settings).toMatchObject({ merge: 'paths', paths: ['src/lab/', 'src/list.ts'] });
  });

  it('changes a role with the same cards, leaves its model alone when the same agent is chosen again, and cannot move the project', async () => {
    const follow = { choice: { follow: true as const }, now: { agent: 'alpha' } };
    const own = { choice: { follow: false as const, agent: 'beta', model: 'small', effort: 'high' }, now: { agent: 'beta' } };
    await start([sampleIteration({ roles: { main: follow, worker: own, reviewer: follow } })]);
    const p = await r.page({ id: 'abc123', tab: 'settings' });
    expect(p.$('.it-place')?.textContent).toBe('/home/me/projects/sample-app');
    expect(p.$('.wd-picker')).toBeNull();
    expect(['main', 'worker', 'reviewer'].map((role) => chosen(p, role))).toEqual(['Follow the default (alpha)', 'beta', 'Follow the default (beta)']);
    await chooseAgent(p, 'abc123', 'worker', 'beta');
    expect(p.$<HTMLInputElement>('#it-abc123-worker-model')?.value).toBe('small');
    expect(p.$<HTMLButtonElement>('[data-it-act="save"]')?.disabled).toBe(true);
    await chooseAgent(p, 'abc123', 'worker', '');
    await chooseAgent(p, 'abc123', 'main', 'beta');
    await p.tap('[data-it-act="save"]');
    const sent = JSON.parse(r.panel.calls[0]!.slice('edit abc123 '.length)) as IteratePanelEdit;
    expect(sent.roles).toEqual({ main: { follow: false, agent: 'beta' }, worker: { follow: true }, reviewer: { follow: true } });
  });

  it('marks the agents of a machine that cannot be reached, and lets them be chosen', async () => {
    await start([sampleIteration({ row: { project: { host: 'myhost' } } })], {
      form: { agents: [{ id: 'alpha' }, { id: 'gamma', host: 'myhost' }] },
      offline: [{ name: 'myhost', since: NOW }],
    });
    const p = await r.page({ id: 'abc123', tab: 'settings' });
    await p.tap('#it-abc123-main');
    expect(p.$('.launch-group.off .launch-host')?.textContent).toContain('offline since');
    await p.tap('[data-role="main"] [data-agent="gamma"]');
    expect(chosen(p, 'main')).toBe('gamma');
  });
});

describe('what closing the page would lose', () => {
  const PAGES = [
    { tab: 'direction', box: 'textarea[name=direction]' },
    { tab: 'status', box: 'textarea[name=status]' },
    { tab: 'settings', box: '#it-abc123-checks' },
  ] as const;

  it.each(PAGES)('is what is typed in the $tab, until it is put back or saved', async ({ tab, box }) => {
    await start();
    const p = await r.page({ id: 'abc123', tab });
    const lost = (): string | null => p.component.unsaved!();
    const read = p.$<HTMLTextAreaElement>(box)!.value;
    expect(lost()).toBeNull();
    p.type(box, 'mine');
    expect(lost()).toBe('Discard the unsaved changes to sample-app?');
    // On another tab of the page it is as unsaved as before.
    await p.tap('[data-tab-id="results"]');
    expect(lost()).not.toBeNull();
    await p.tap(`[data-tab-id="${tab}"]`);
    p.type(box, read);
    expect(lost()).toBeNull();
    p.type(box, 'mine');
    await p.tap('[data-it-act="save"]');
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
