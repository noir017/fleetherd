import { type Mock, vi } from 'vitest';
import type { IteratePanelEdit, IteratePanelForm, IteratePanelNew, IteratePanelOp } from '../../../../workbench.js';
import type { FilesPanelExpect } from '../../../../workbench.js';
import { fakeIteratePanel } from '../../../iterate.test-helpers.js';
import { Emitter } from '../../base/event.js';
import type { OfflineMachine } from '../../components/agentpicker/index.js';
import type { TopicInfo } from '../../plugins/api.js';
import { PluginManager } from '../../plugins/host.js';
import { ContributionRegistry, WebuiEventBus } from '../../plugins/registry.js';
import { ApiError, type ApiClient } from '../../services/api.js';
import type { OverlayManager } from '../../services/overlays.js';
import { StorageService } from '../../services/storage.js';
import { READER_OPEN_COMMAND, READER_OPEN_IMAGE_COMMAND } from '../reader/plugin.js';
import { createIteratePlugin } from './plugin.js';
import type { IteratePanelComponent, IteratePanelInitContext } from './types.js';

export const NOW = 1_700_000_000_000;
export const MIN = 60_000;

export const settle = async (): Promise<void> => {
  for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0));
};

export const text = (el: Element | null | undefined): string => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();

/** The sheets of settings, the one that was opened last at the end: with two pages in one document there can be two. */
export const sheets = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('.it-set')];
/** What is in one sheet, whatever else is on the page. */
const sheetOf = (el: HTMLElement) => {
  const $ = <T extends HTMLElement>(sel: string): T | null => el.querySelector<T>(sel);
  const press = async (sel: string): Promise<void> => {
    const at = $(sel);
    if (!at) throw new Error(`nothing at ${sel} in ${el.innerHTML.slice(0, 1500)}`);
    at.click();
    await settle();
  };
  return {
    el,
    $,
    press,
    there: () => el.isConnected,
    field: (name: string): string => $<HTMLInputElement>(`[id$="-${name}"]`)!.value,
    type: (name: string, to: string): void => {
      const at = $<HTMLInputElement>(`[id$="-${name}"]`)!;
      at.value = to;
      at.dispatchEvent(new Event('input', { bubbles: true }));
    },
    take: (choice: string) => press(`[data-radio-value="${choice}"]`),
    taken: () => $('[role="radio"][aria-checked="true"]')?.dataset.radioValue,
    hint: (choice: string) => text($(`[data-radio-value="${choice}"] .fh-mgroup-sub`)),
    /** Of a role's sheet, as a person does it: the cards, and the one on them. */
    chooseAgent: async (role: string, agent: string) => {
      await press(`[id$="-${role}"]`);
      await press(`[data-agent="${agent}"]`);
    },
    save: () => press('[data-it-act="save"]'),
    bad: () => text($('.it-set-bad')),
    notice: () => text($('.fh-notice')),
  };
};
export type Sheet = ReturnType<typeof sheetOf>;
/** A tap on the row of a setting, and the sheet that comes of it. */
export const openSetting = async (p: { tap(sel: string): Promise<void> }, id: string): Promise<Sheet> => {
  await p.tap(`[data-group-item="${id}"]`);
  return sheetOf(sheets().at(-1)!);
};

/** The plugin over the fake daemon panel, with the routes' answers: a refusal is a 400, a conflict a 409. */
export async function rig(opts: { form?: Partial<IteratePanelForm>; off?: boolean; offline?: OfflineMachine[]; recorded?: boolean; overlays?: OverlayManager } = {}) {
  const panel = fakeIteratePanel({ evidenceDir: '/evidence', now: () => NOW, ...(opts.form ? { form: opts.form } : {}) });
  let topics: Array<TopicInfo & { iterate?: unknown }> = [];
  let onScreen: string[] = [];
  let reachable = true;
  let broken: string | undefined;
  const answer = (r: { ok: boolean; conflict?: true; error?: string }): unknown => {
    if (r.ok) return r;
    throw new ApiError('refused', r.conflict ? 409 : 400, r);
  };
  const recordsOf = (id: string, at: URLSearchParams) => panel.records(id, at.get('before') ?? undefined, at.get('q') ?? undefined);
  const found = (what: object | undefined, error: string): unknown => (what ? { ok: true, ...structuredClone(what) } : answer({ ok: false, error }));
  const folder = (q: URLSearchParams): unknown => {
    const at = q.get('dir') ?? '/home/me/projects';
    if (at.includes('locked')) return answer({ ok: false, error: `${at}: permission denied` });
    const names = at === '/home/me/projects' ? ['listed', 'locked'] : ['src'];
    return {
      agentId: q.get('agent'),
      browsing: at,
      breadcrumbs: [{ name: 'projects', path: '/home/me/projects', buttonId: '' }],
      ...(at === '/home/me/projects' ? {} : { parent: { path: '/home/me/projects', buttonId: '' } }),
      selectCurrent: { path: at, buttonId: '' },
      entries: names.map((name) => ({ name, path: `${at}/${name}`, enterId: '', pickId: '' })),
      truncated: 0,
    };
  };
  const getJson = vi.fn(async (path: string): Promise<unknown> => {
    if (!reachable) throw new Error('offline');
    if (broken && path.startsWith(broken)) throw new ApiError('HTTP 500', 500, {});
    const url = new URL(path, 'http://page');
    const id = url.searchParams.get('id') ?? '';
    switch (url.pathname) {
      case '/api/iterate':
        return opts.off ? { enabled: false, rows: [], problems: [] } : { enabled: true, ...panel.list() };
      case '/api/iterate/form':
        return { ok: true, form: panel.form() };
      case '/api/iterate/one': {
        const detail = await panel.detail(id);
        return found(detail && { detail }, 'no such iteration');
      }
      case '/api/iterate/records':
        return { ok: true, ...recordsOf(id, url.searchParams) };
      case '/api/iterate/entry': {
        const entry = panel.entry(id, Number(url.searchParams.get('n')));
        return found(entry && { entry }, 'no such job');
      }
      case '/api/iterate/record': {
        const record = panel.record(id, url.searchParams.get('key') ?? '');
        return found(record && { record }, 'no such record');
      }
      case '/api/models':
        return { ok: true, options: [{ value: 'large', name: 'Large' }] };
      default:
        return folder(url.searchParams);
    }
  });
  const postJson = vi.fn(async (path: string, body: unknown): Promise<unknown> => {
    const { id, ...rest } = body as { id: string };
    if (path === '/api/iterate/new') return answer(await panel.create(body as IteratePanelNew));
    if (path === '/api/iterate/edit') return answer(await panel.edit(id, rest as IteratePanelEdit));
    if (path === '/api/iterate/op') {
      // As iterate-routes.ts has it: `id` is the iteration's there.
      const { routine, ...op } = rest as { routine?: string };
      return answer(await panel.op(id, { ...op, ...(routine !== undefined ? { id: routine } : {}) } as unknown as IteratePanelOp));
    }
    const page = body as { text: string; expect: FilesPanelExpect };
    return answer(await panel.writePage(id, page.text, page.expect));
  });
  const openEditor: Mock = vi.fn();
  const openTopic: Mock = vi.fn();
  const notify: Mock = vi.fn();
  const openTalk: Mock = vi.fn();
  const registry = new ContributionRegistry({ openEditor });
  const events = new WebuiEventBus();
  const manager = new PluginManager({
    registry,
    events,
    storage: new StorageService('', { getItem: () => null, setItem: () => {}, removeItem: () => {} }),
    api: { getJson, postJson } as unknown as ApiClient,
    topics: { list: () => topics, active: () => topics[0], open: openTopic, insertIntoComposer: vi.fn() },
  });
  manager.register(createIteratePlugin({ now: () => NOW, notify, overlays: opts.overlays, offline: () => opts.offline ?? [], getOnScreen: () => onScreen, talks: { recorded: opts.recorded ?? true, open: openTalk } }), { builtin: true });
  await manager.activateAll();
  const readers: Record<'image' | 'text', Mock> = { image: vi.fn(), text: vi.fn() };
  registry.commands.register(READER_OPEN_IMAGE_COMMAND, readers.image);
  registry.commands.register(READER_OPEN_COMMAND, readers.text);

  const mounted: IteratePanelComponent[] = [];
  const mount = async (component: IteratePanelComponent, params?: unknown) => {
    const close: Mock = vi.fn();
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
    /** Readings of these paths fail from now on; of none, with nothing given. */
    breaks: (paths?: string) => (broken = paths),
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
export type Rig = Awaited<ReturnType<typeof rig>>;
