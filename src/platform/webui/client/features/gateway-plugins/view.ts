import { unsafeHTML } from 'lit-html/directives/unsafe-html.js';
import type { GatewayPluginListItem, GatewayPluginPanelState } from '../../../../workbench.js';
import { icon } from '../../../icons.js';
import { resolveLocalizedText } from '../../../../../core/localized-text.js';
import { html, nothing, render, type TemplateResult } from '../../base/html.js';
import { DisposableStore, toDisposable } from '../../base/lifecycle.js';
import {
  renderEmptyState,
  renderNotice,
  renderStatusDot,
  type BadgeTone,
  type StatusTone,
} from '../../components/index.js';
import { getLocale, onLocaleChange, t as tr } from '../../i18n/index.js';
import type { PluginContext } from '../../plugins/api.js';
import type { GatewayPluginsStore } from './store.js';
import {
  GATEWAY_PLUGIN_EDITOR_KIND,
  type GatewayPluginPanelComponent,
  type GatewayPluginPanelInitContext,
  type GatewayPluginsPluginDeps,
} from './types.js';

export function stateLabel(state: GatewayPluginPanelState): string {
  switch (state) {
    case 'starting':
      return tr('gwPlugins.state.starting');
    case 'running':
      return tr('gwPlugins.state.running');
    case 'stopping':
      return tr('gwPlugins.state.stopping');
    case 'stopped':
      return tr('gwPlugins.state.stopped');
    case 'failed':
      return tr('gwPlugins.state.failed');
    case 'rejected':
      return tr('gwPlugins.state.rejected');
    case 'disabled':
      return tr('gwPlugins.state.disabled');
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
}

export function stateTone(state: GatewayPluginPanelState, needsAttention: boolean): { dot: StatusTone; tag: BadgeTone } {
  switch (state) {
    case 'running':
      return { dot: 'ok', tag: 'ok' };
    case 'starting':
      return { dot: 'live', tag: 'accent' };
    case 'failed':
    case 'rejected':
      return { dot: 'err', tag: 'err' };
    case 'disabled':
      return needsAttention ? { dot: 'warn', tag: 'warn' } : { dot: 'idle', tag: 'neutral' };
    case 'stopping':
    case 'stopped':
      return { dot: 'idle', tag: 'neutral' };
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
}

export function isAttentionPlugin(plugin: GatewayPluginListItem): boolean {
  return plugin.needsAttention || plugin.state === 'failed' || plugin.state === 'rejected';
}

export function sortPluginsForList(plugins: readonly GatewayPluginListItem[]): GatewayPluginListItem[] {
  const attention: GatewayPluginListItem[] = [];
  const normal: GatewayPluginListItem[] = [];
  for (const p of plugins) {
    if (isAttentionPlugin(p)) attention.push(p);
    else normal.push(p);
  }
  return [...attention, ...normal];
}

export function createGatewayPluginsView(
  ctx: PluginContext,
  store: GatewayPluginsStore,
  deps: GatewayPluginsPluginDeps = {},
): GatewayPluginPanelComponent {
  const doc = deps.doc ?? document;
  const root = doc.createElement('div');
  root.className = 'fh-gwp-view';

  const disposables = new DisposableStore();
  let selectedId: string | null = null;
  let autoOpened = false;
  let disposed = false;

  const openPlugin = (plugin: GatewayPluginListItem): void => {
    selectedId = plugin.id;
    paint();
    ctx.editors.open(
      GATEWAY_PLUGIN_EDITOR_KIND,
      { id: plugin.id, name: plugin.name },
      { id: `${GATEWAY_PLUGIN_EDITOR_KIND}:${plugin.id}` },
    );
  };

  const maybeAutoOpen = (): void => {
    if (autoOpened || disposed) return;
    if (deps.isDesktop && !deps.isDesktop()) return;
    const first = sortPluginsForList(store.plugins())[0];
    if (!first) return;
    autoOpened = true;
    openPlugin(first);
  };

  const renderRow = (plugin: GatewayPluginListItem): TemplateResult => {
    const tone = stateTone(plugin.state, plugin.needsAttention);
    const active = selectedId === plugin.id;
    const attention = isAttentionPlugin(plugin);
    const desc = plugin.description ? resolveLocalizedText(plugin.description, getLocale()) : '';
    const showState = plugin.state !== 'running';
    const showSub = showState || Boolean(desc);
    return html`<button
      type="button"
      class=${`fh-gwp-list-item${active ? ' is-selected' : ''}${attention ? ' is-attention' : ''}`}
      data-gwp-id=${plugin.id}
      aria-current=${active ? 'true' : nothing}
      @click=${() => openPlugin(plugin)}
    >
      <div class="fh-gwp-list-row-top">
        <span class="fh-gwp-list-name">
          ${renderStatusDot({ status: tone.dot, pulsing: plugin.state === 'starting' })}
          <span class="fh-gwp-list-name-text">${resolveLocalizedText(plugin.name, getLocale())}</span>
        </span>
      </div>
      ${showSub
        ? html`<div class="fh-gwp-list-row-sub">
            ${showState
              ? html`<span class=${`fh-gwp-list-state${attention ? ' is-error' : ''}`} data-gwp-list-state>${stateLabel(plugin.state)}</span>`
              : nothing}
            ${showState && desc ? html`<span class="fh-gwp-list-sep" aria-hidden="true">·</span>` : nothing}
            ${desc ? html`<span class="fh-gwp-list-desc" data-gwp-list-desc>${desc}</span>` : nothing}
          </div>`
        : nothing}
    </button>`;
  };

  const paint = (): void => {
    if (disposed) return;
    const plugins = sortPluginsForList(store.plugins());
    const loading = store.loading();
    const hasError = store.hasError();

    render(
      html`
        <div class="fh-gwp-view-head">
          <div class="fh-gwp-view-titles">
            <h2 class="fh-gwp-view-title">${tr('gwPlugins.title')}</h2>
          </div>
          <button
            type="button"
            class="fh-btn fh-btn--ghost fh-btn--icon fh-gwp-refresh"
            data-gwp-refresh
            ?disabled=${loading}
            title=${tr('gwPlugins.refresh')}
            aria-label=${tr('gwPlugins.refresh')}
            @click=${() => void store.refreshList()}
          >${unsafeHTML(icon('refresh'))}</button>
        </div>

        ${hasError
          ? html`<div class="fh-gwp-view-notice">${renderNotice({ tone: 'err', message: tr('gwPlugins.loadFailed') })}</div>`
          : nothing}

        <div class="fh-gwp-list" role="list">
          ${plugins.length === 0
            ? renderEmptyState({ title: tr('gwPlugins.empty') })
            : plugins.map((p) => renderRow(p))}
        </div>
      `,
      root,
    );
  };

  disposables.add(
    store.onDidChange(() => {
      paint();
      maybeAutoOpen();
    }),
  );
  disposables.add(toDisposable(onLocaleChange(() => paint())));

  return {
    element: root,
    init(_params: unknown, _initCtx: GatewayPluginPanelInitContext): void {
      paint();
      if (!store.loaded()) {
        void store.refreshList();
      } else {
        maybeAutoOpen();
      }
    },
    focus(): void {
      root.querySelector<HTMLElement>('.fh-gwp-list-item, .fh-gwp-refresh')?.focus();
    },
    dispose(): void {
      disposed = true;
      disposables.dispose();
      render(nothing, root);
      root.remove();
    },
  };
}
