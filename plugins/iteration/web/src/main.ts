import { connect, requireUI } from 'fleetherd-webview-sdk';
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

function initialRouteFromParams(params: Readonly<Record<string, unknown>> | undefined): Route {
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

export interface ShellMountOptions {
  readonly sdk: IterationSDK;
  readonly ui: FleetherdUI;
  readonly pageHost: HTMLElement;
  readonly globalNoticeSlot: HTMLElement;
}

export async function mountShell(opts: ShellMountOptions): Promise<void> {
  const { sdk, ui, pageHost, globalNoticeSlot } = opts;
  let locale = sdk.locale;
  let route: Route = initialRouteFromParams(sdk.context.params);
  let activePageId: string | null = null;
  let activeHandle: PageHandle | null = null;
  let syncErrorVisible = false;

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
    onPush(handler) {
      return pushHub.subscribe(handler);
    },
    recordCursor(revision, latestSeq) {
      pushHub.recordCursor(revision, latestSeq);
    },
  });

  const renderRoute = async (): Promise<void> => {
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
    activeHandle = await target.mount(ctx);
    if (locale !== localeAtMount) {
      activeHandle.onLocaleChange?.(locale);
    }
  };

  const syncLocaleToBackend = (nextLocale: string): void => {
    void sdk.call('ui.sync', { locale: nextLocale }).catch(() => {});
  };

  sdk.onLocaleChange((nextLocale) => {
    locale = nextLocale;
    syncLocaleToBackend(nextLocale);
    if (syncErrorVisible) {
      showSyncError();
    }
    activeHandle?.onLocaleChange?.(nextLocale);
  });

  sdk.onClose(() => {
    activeHandle?.dispose();
    pushHub.dispose();
  });

  syncLocaleToBackend(locale);
  await renderRoute();
}

async function bootstrap(): Promise<void> {
  const ui = requireUI();
  const sdk: IterationSDK = await connect<IterationViewMethods, IterationViewEvents>();

  const pageHost = document.getElementById('page-host');
  const globalNoticeSlot = document.getElementById('global-notice-slot');
  if (!pageHost || !globalNoticeSlot) {
    throw new Error('iteration web: missing mount containers');
  }
  await mountShell({ sdk, ui, pageHost, globalNoticeSlot });
}

if (typeof document !== 'undefined' && document.getElementById('page-host')) {
  void bootstrap();
}
