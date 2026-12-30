import { defineView, requireUI } from 'fleetherd-webview-sdk';
import type { FleetherdUI } from 'fleetherd-webview-sdk';
import { translate } from './core/i18n.js';
import { createPushHub } from './core/push.js';
import { getPage, listPages } from './core/registry.js';
import type {
  IterationSDK,
  IterationViewEvents,
  IterationViewMethods,
  PageContext,
  PageHandle,
  Route,
} from './core/types.js';

/** The page view in the editor area; the side bar's list is `SIDE_VIEW`. Both run this bundle. */
export const PAGE_VIEW = 'iterations';
export const SIDE_VIEW = 'iterations-side';
const SIDE_PAGE = 'side-list';

export function routeFromParams(params: Readonly<Record<string, unknown>> | undefined): Route {
  if (params && typeof params.iterationId === 'string' && params.iterationId.trim() !== '') {
    return {
      page: 'detail',
      iterationId: params.iterationId.trim(),
      tab: typeof params.tab === 'string' ? params.tab.trim() : undefined,
    };
  }
  if (params && typeof params.page === 'string' && getPage(params.page)) {
    return { page: params.page };
  }
  return { page: 'list' };
}

/** The params and panel key a route opens the page view with: one tab per iteration, one per other page. */
export function pageViewTarget(route: Route): { readonly key: string; readonly params: Record<string, unknown> } {
  if (route.iterationId) {
    return {
      key: `detail:${route.iterationId}`,
      params: { iterationId: route.iterationId, ...(route.tab ? { tab: route.tab } : {}) },
    };
  }
  return { key: `page:${route.page}`, params: { page: route.page, ...(route.params ?? {}) } };
}

function initialRoute(sdk: IterationSDK): Route {
  if (sdk.context.view === SIDE_VIEW) return { page: getPage(SIDE_PAGE) ? SIDE_PAGE : 'list' };
  return routeFromParams(sdk.context.params);
}

export interface ShellMountOptions {
  readonly sdk: IterationSDK;
  readonly ui: FleetherdUI;
  readonly pageHost: HTMLElement;
  readonly globalNoticeSlot: HTMLElement;
}

/** Draw the current route into `pageHost`; returns what ends it. */
export async function mountShell(opts: ShellMountOptions): Promise<() => void> {
  const { sdk, ui, pageHost, globalNoticeSlot } = opts;
  const inSide = sdk.context.view === SIDE_VIEW;
  let locale = sdk.locale;
  let route: Route = initialRoute(sdk);
  let activePageId: string | null = null;
  let activeHandle: PageHandle | null = null;
  let syncErrorVisible = false;
  let ended = false;

  const t = (key: string, vars?: Record<string, string | number>): string => translate(locale, key, vars);

  const showSyncError = (): void => {
    syncErrorVisible = true;
    const notice = ui.createNotice({
      tone: 'warn',
      message: t('shell.syncError'),
      dismissible: true,
      actions: ui.html`
        <button class="fh-btn fh-btn--secondary" @click=${() => {
          syncErrorVisible = false;
          globalNoticeSlot.replaceChildren();
          void pushHub.catchUpNow();
        }}>${t('shell.retry')}</button>
      `,
    });
    globalNoticeSlot.replaceChildren(notice.el);
  };

  const pushHub = createPushHub(sdk, () => {
    showSyncError();
  });

  const makeCtx = (): PageContext => ({
    sdk,
    ui,
    container: pageHost,
    route,
    get locale() {
      return locale;
    },
    t,
    navigate(nextRoute) {
      route = nextRoute;
      void renderRoute();
    },
    ...(inSide
      ? {
          openPage(target: Route) {
            const { key, params } = pageViewTarget(target);
            sdk.openView(PAGE_VIEW, { key, params });
          },
        }
      : {}),
    onPush(handler) {
      return pushHub.subscribe(handler);
    },
    recordCursor(revision, latestSeq) {
      pushHub.recordCursor(revision, latestSeq);
    },
  });

  const renderRoute = async (): Promise<void> => {
    if (ended) return;
    const target = getPage(route.page) ?? listPages()[0];
    if (!target) return;
    const ctx = makeCtx();
    if (activePageId === target.id && activeHandle?.update) {
      await activeHandle.update(ctx);
      return;
    }
    activeHandle?.dispose();
    activeHandle = null;
    activePageId = target.id;
    const localeAtMount = locale;
    const handle = await target.mount(ctx);
    if (ended) {
      handle.dispose();
      return;
    }
    activeHandle = handle;
    if (locale !== localeAtMount) {
      activeHandle.onLocaleChange?.(locale);
    }
  };

  const syncLocaleToBackend = (nextLocale: string): void => {
    void sdk.call('ui.sync', { locale: nextLocale }).catch(() => {});
  };

  const offLocale = sdk.onLocaleChange((nextLocale) => {
    locale = nextLocale;
    syncLocaleToBackend(nextLocale);
    if (syncErrorVisible) {
      showSyncError();
    }
    activeHandle?.onLocaleChange?.(nextLocale);
  });

  // The page view was brought forward for another route (the side bar's list opened it again).
  const offParams = sdk.onParamsChange((params) => {
    route = routeFromParams(params);
    void renderRoute();
  });

  syncLocaleToBackend(locale);
  await renderRoute();

  return () => {
    ended = true;
    offLocale();
    offParams();
    activeHandle?.dispose();
    activeHandle = null;
    pushHub.dispose();
  };
}

export default defineView<IterationViewMethods, IterationViewEvents>((sdk, root) => {
  const ui = requireUI();
  const pageHost = root.querySelector<HTMLElement>('.iter-page-host');
  const globalNoticeSlot = root.querySelector<HTMLElement>('.iter-global-notice');
  if (!pageHost || !globalNoticeSlot) {
    throw new Error('iteration web: missing mount containers');
  }
  return mountShell({ sdk, ui, pageHost, globalNoticeSlot });
});
