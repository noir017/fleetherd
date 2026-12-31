import { defineView, requireUI, type WebviewClient } from 'fleetherd-webview-sdk';
import { Api, failure } from './api.js';
import { PAGE_VIEW, SIDE_VIEW, type Ctx } from './dom.js';
import { translator } from './i18n.js';
import type { Tab } from './iteration.js';
import { mountList } from './side.js';

type Route = { readonly page: 'list' } | { readonly page: 'create' } | { readonly page: 'decisions' } | { readonly page: 'iteration'; readonly id: string; readonly tab: Tab };

const TABS: readonly Tab[] = ['tasks', 'plan', 'records', 'settings'];
const asTab = (v: unknown): Tab => (TABS.includes(v as Tab) ? (v as Tab) : 'tasks');
/** The iteration page is its own chunk: the side bar loads without it and fetches it once it has drawn. */
const iterationPart = (): Promise<typeof import('./iteration.js')> => import('./iteration.js');

export function routeOf(view: string, params: Readonly<Record<string, unknown>> | undefined): Route {
  if (view === SIDE_VIEW) return { page: 'list' };
  if (typeof params?.iteration === 'string' && params.iteration) return { page: 'iteration', id: params.iteration, tab: asTab(params.tab) };
  if (params?.page === 'create') return { page: 'create' };
  if (params?.page === 'decisions') return { page: 'decisions' };
  return { page: 'list' };
}

/** What a mounted page answers to: a push naming iterations, a gap in pushes, coming back on screen. */
interface Mounted {
  readonly route: Route;
  refresh(): Promise<void> | void;
  pushed(ids: readonly string[]): void;
  setTab?(tab: Tab): void;
  dispose?(): void;
}

function makeCtx(client: WebviewClient, locale: string): Ctx {
  const t = translator(locale);
  return {
    client,
    ui: requireUI(),
    api: new Api(client),
    t,
    locale,
    openIteration: (id, title) => client.openView(PAGE_VIEW, { params: { iteration: id }, key: `iteration:${id}`, title: title || id, mode: 'fullscreen' }),
    openCreate: () => client.openView(PAGE_VIEW, { params: { page: 'create' }, key: 'create', title: t('new'), mode: 'fullscreen' }),
    openDecisions: () => client.openView(PAGE_VIEW, { params: { page: 'decisions' }, key: 'decisions', title: t('decide'), mode: 'fullscreen' }),
  };
}

function mountRoute(ctx: Ctx, host: HTMLElement, route: Route): Mounted {
  switch (route.page) {
    case 'list': {
      if (ctx.client.context.view !== SIDE_VIEW) ctx.client.setTitle(ctx.t('iterations'));
      const list = mountList(ctx, host);
      void list.refresh().then(() => setTimeout(() => void iterationPart().catch(() => undefined), 300));
      return { route, refresh: list.refresh, pushed: () => void list.refresh(), dispose: list.dispose };
    }
    case 'iteration': {
      let page: import('./iteration.js').IterationPage | undefined;
      let tab = route.tab;
      iterationPart().then(
        (mod) => {
          page = new mod.IterationPage(ctx, host, route.id, tab);
          void page.refresh();
        },
        (err: unknown) => ctx.ui.render(ctx.ui.renderNotice({ tone: 'err', message: failure(err, ctx.t).message }), host),
      );
      return {
        route,
        refresh: () => page?.refresh(),
        pushed: (ids) => {
          if (!ids.length || ids.includes(route.id)) void page?.refresh();
        },
        setTab: (next) => {
          tab = next;
          page?.setTab(next);
        },
      };
    }
    case 'create':
    case 'decisions': {
      let part: { refresh(): Promise<void>; pushed?(ids: readonly string[]): void } | undefined;
      const load = route.page === 'create' ? import('./create.js') : import('./decisions.js');
      load.then(
        (mod) => {
          part = mod.mount(ctx, host);
        },
        (err: unknown) => ctx.ui.render(ctx.ui.renderNotice({ tone: 'err', message: failure(err, ctx.t).message }), host),
      );
      return {
        route,
        refresh: () => part?.refresh(),
        pushed: (ids) => part?.pushed?.(ids),
      };
    }
    default: {
      const _exhaustive: never = route;
      return _exhaustive;
    }
  }
}

export default defineView((client, root) => {
  const host = (root.querySelector('.itp-app') as HTMLElement | null) ?? root;
  let ctx = makeCtx(client, client.locale);
  let mounted = mountRoute(ctx, host, routeOf(client.context.view, client.context.params));

  const remount = (route: Route): void => {
    mounted.dispose?.();
    mounted = mountRoute(ctx, host, route);
  };
  const offs = [
    client.on('changed', (data) => {
      const ids = data && typeof data === 'object' && Array.isArray((data as { iterations?: unknown }).iterations) ? ((data as { iterations: unknown[] }).iterations.filter((x) => typeof x === 'string') as string[]) : [];
      mounted.pushed(ids);
    }),
    client.onMissedEvents(() => void mounted.refresh()),
    client.onVisibilityChange((visible) => {
      if (visible) void mounted.refresh();
    }),
    client.onParamsChange((params) => {
      const next = routeOf(client.context.view, params);
      const cur = mounted.route;
      if (next.page === 'iteration' && cur.page === 'iteration' && next.id === cur.id) mounted.setTab?.(next.tab);
      else if (next.page !== cur.page || next.page === 'iteration') remount(next);
      else void mounted.refresh();
    }),
    client.onLocaleChange((locale) => {
      ctx = makeCtx(client, locale);
      remount(mounted.route);
    }),
  ];
  return () => {
    offs.forEach((off) => off());
    mounted.dispose?.();
  };
});
