import { unsafeHTML } from 'lit-html/directives/unsafe-html.js';
import { resolveLocalizedText, type LocalizedText } from '../../../../../core/localized-text.js';
import type {
  GatewayPluginCliView,
  GatewayPluginDetail,
  GatewayPluginEntrySummary,
  GatewayPluginListFieldView,
  GatewayPluginListItem,
  GatewayPluginLogEntry,
  GatewayPluginServicesView,
  GatewayPluginViewSummary,
} from '../../../../workbench.js';
import { icon, isKnownIconName } from '../../../icons.js';
import { html, nothing, render, type TemplateResult } from '../../base/html.js';
import { DisposableStore, toDisposable } from '../../base/lifecycle.js';
import type { OfflineMarks } from '../../components/agentpicker/index.js';
import {
  openConfirmDialog,
  renderEmptyState,
  renderNotice,
  renderStatusDot,
  renderTag,
  type FhComboboxElement,
} from '../../components/index.js';
import type { IconSet } from '../../components/shared.js';
import { getLocale, onLocaleChange, t as tr, tOptional } from '../../i18n/index.js';
import { AgentModels, type AgentModelChoices } from '../../services/agent-models.js';
import { GATEWAY_PLUGIN_LOG_LIMIT, renderLogsSection } from './logs-section.js';
import {
  renderSaveBar,
  renderSettingsSection,
  resolveModelTargetAgent,
  SettingsDraftModel,
  type SettingDraftValue,
  type SettingsFormRuntime,
} from './settings-form.js';
import type { GatewayPluginSaveOutcome, GatewayPluginsStore } from './store.js';
import {
  GATEWAY_PLUGIN_VIEW_EDITOR_KIND,
  parseGatewayPluginEditorInput,
  type GatewayPluginPageSection,
  type GatewayPluginPanelComponent,
  type GatewayPluginPanelInitContext,
  type GatewayPluginsPluginDeps,
} from './types.js';
import { pluginViewPanelId } from './view-placement.js';
import type { PluginContext } from '../../plugins/api.js';
import { stateLabel, stateTone } from './view.js';

const EMPTY_OFFLINE_MARKS: OfflineMarks = {
  offSince: () => 0,
  offWhen: () => '',
  offTitle: () => '',
};

const EMPTY_ICONS: IconSet = { icon: {} };

function formatRetryText(nextRetryAt: number | undefined, nowMs: number): string | null {
  if (nextRetryAt === undefined) return null;
  const remaining = Math.ceil((nextRetryAt - nowMs) / 1000);
  if (remaining > 0) return tr('gwPlugins.retryingIn', { seconds: remaining });
  return tr('gwPlugins.retryingSoon');
}

interface MergedCapability {
  readonly id: string;
  readonly granted: boolean;
  readonly required: boolean;
}

function capabilityDescription(cap: string): string | null {
  return tOptional(`gwPlugins.cap.${cap}`);
}

function missingRequiredCapabilities(plugin: GatewayPluginListItem): string[] {
  const granted = new Set(plugin.capabilities.granted);
  return plugin.capabilities.declared.required.filter((cap) => !granted.has(cap));
}

function mergeCapabilities(plugin: GatewayPluginListItem): MergedCapability[] {
  const grantedSet = new Set(plugin.capabilities.granted);
  const requiredSet = new Set(plugin.capabilities.declared.required);
  const seen = new Set<string>();
  const merged: MergedCapability[] = [];
  const push = (id: string): void => {
    if (seen.has(id)) return;
    seen.add(id);
    merged.push({ id, granted: grantedSet.has(id), required: requiredSet.has(id) });
  };
  for (const id of plugin.capabilities.declared.required) push(id);
  for (const id of plugin.capabilities.granted) push(id);
  for (const id of plugin.capabilities.declared.optional) push(id);
  return merged;
}

function renderCapabilitiesSection(plugin: GatewayPluginListItem): TemplateResult {
  const caps = mergeCapabilities(plugin);
  return html`<div class="fh-gwp-caps" data-gwp-section="capabilities">
    <div class="fh-gwp-caps-title">${tr('gwPlugins.capabilitiesTitle')}</div>
    ${caps.length === 0
      ? html`<div class="fh-gwp-muted">${tr('gwPlugins.capabilitiesNone')}</div>`
      : html`<ul class="fh-gwp-cap-list">
          ${caps.map((cap) => {
            const desc = capabilityDescription(cap.id);
            return html`<li
              class=${`fh-gwp-cap-item${cap.granted ? '' : ' is-ungranted'}`}
              data-gwp-cap=${cap.id}
              data-gwp-cap-granted=${cap.granted ? 'true' : 'false'}
            >
              <div class="fh-gwp-cap-item-main">
                ${desc ? html`<span class="fh-gwp-cap-desc">${desc}</span>` : nothing}
                <code class="fh-gwp-cap-id">${cap.id}</code>
              </div>
              ${cap.granted
                ? nothing
                : renderTag({
                    label: tr('gwPlugins.capabilityNotGranted'),
                    tone: cap.required ? 'err' : 'neutral',
                  })}
            </li>`;
          })}
        </ul>`}
  </div>`;
}

function serviceStatusTone(
  status: 'available' | 'unavailable' | 'version_mismatch' | 'missing' | 'conflict'
): 'ok' | 'warn' | 'err' | 'neutral' {
  if (status === 'available') return 'ok';
  if (status === 'unavailable') return 'warn';
  return 'err';
}

function cliStatusTone(status: 'active' | 'inactive' | 'shadowed'): 'ok' | 'warn' | 'err' {
  if (status === 'active') return 'ok';
  if (status === 'inactive') return 'warn';
  return 'err';
}

function renderCliSection(cli: GatewayPluginCliView | undefined): TemplateResult | typeof nothing {
  if (!cli) return nothing;
  const statusLabel = tr(`gwPlugins.cliStatus.${cli.status}`);
  return html`<section class="fh-gwp-dev-subsection" data-gwp-section="cli">
    <h4 class="fh-gwp-caps-title">${tr('gwPlugins.cliTitle')}</h4>
    <div class="fh-gwp-cap-row">
      <span class="fh-gwp-cap-label"><code>${cli.name}</code></span>
      <span class="fh-gwp-cap-tags">
        ${renderTag({ label: statusLabel, tone: cliStatusTone(cli.status) })}
        ${cli.subcommands.map((sub) => renderTag({ label: sub.name, tone: 'neutral' }))}
      </span>
    </div>
  </section>`;
}

function renderServicesSection(services: GatewayPluginServicesView | undefined): TemplateResult | typeof nothing {
  if (!services) return nothing;
  const { provides, uses } = services;
  if (provides.length === 0 && uses.length === 0) return nothing;

  return html`<section class="fh-gwp-dev-subsection" data-gwp-section="services">
    <h4 class="fh-gwp-caps-title">${tr('gwPlugins.servicesTitle')}</h4>
    ${provides.length > 0
      ? html`<div class="fh-gwp-caps" data-gwp-services-provides>
          <div class="fh-gwp-caps-title">${tr('gwPlugins.servicesProvides')}</div>
          ${provides.map(
            (s) => html`<div class="fh-gwp-cap-row" data-gwp-service-provide=${s.id}>
              <span class="fh-gwp-cap-label">${s.id}</span>
              <span class="fh-gwp-cap-tags">
                ${renderTag({ label: s.version, tone: 'neutral' })}
                ${renderTag({ label: tr(`gwPlugins.serviceStatus.${s.status}`), tone: serviceStatusTone(s.status) })}
                ${s.reason ? html`<span class="fh-gwp-muted">${s.reason}</span>` : nothing}
              </span>
            </div>`,
          )}
        </div>`
      : nothing}
    ${uses.length > 0
      ? html`<div class="fh-gwp-caps" data-gwp-services-uses>
          <div class="fh-gwp-caps-title">${tr('gwPlugins.servicesUses')}</div>
          ${uses.map(
            (s) => html`<div class="fh-gwp-cap-row" data-gwp-service-use=${s.id}>
              <span class="fh-gwp-cap-label">${s.id}</span>
              <span class="fh-gwp-cap-tags">
                ${renderTag({ label: s.requiredVersion, tone: 'neutral' })}
                ${renderTag({ label: tr(`gwPlugins.serviceStatus.${s.status}`), tone: serviceStatusTone(s.status) })}
                ${s.providerId ? renderTag({ label: `${s.providerId}@${s.version ?? ''}`, tone: 'accent' }) : nothing}
                ${s.reason ? html`<span class="fh-gwp-muted">${s.reason}</span>` : nothing}
              </span>
            </div>`,
          )}
        </div>`
      : nothing}
  </section>`;
}

function renderPageViewsStrip(
  plugin: GatewayPluginListItem,
  onOpenView: (view: GatewayPluginViewSummary) => void,
): TemplateResult | typeof nothing {
  const pageViews = (plugin.views ?? []).filter((v) => v.place === 'page');
  if (pageViews.length === 0) return nothing;
  const canOpen = plugin.state === 'running' && plugin.capabilities.granted.includes('ui.views');
  const missingCap = !plugin.capabilities.granted.includes('ui.views');

  return html`<section class="fh-gwp-block fh-gwp-page-views-strip" data-gwp-section="page-views">
    ${missingCap ? html`<p class="fh-gwp-muted">${tr('gwPlugins.viewMissingCapability')}</p>` : nothing}
    <div class="fh-gwp-page-views-actions">
      ${pageViews.map(
        (v) => html`<div class="fh-gwp-page-view-action" data-gwp-page-view=${v.id}>
          <span class="fh-gwp-view-row-title">${resolveLocalizedText(v.title, getLocale())}</span>
          <button
            type="button"
            class="fh-btn fh-btn--secondary"
            data-gwp-view-open=${v.id}
            ?disabled=${!canOpen}
            @click=${() => onOpenView(v)}
          >${tr('gwPlugins.viewOpen')}</button>
        </div>`,
      )}
    </div>
  </section>`;
}

function renderEntryTarget(entry: GatewayPluginEntrySummary): TemplateResult | typeof nothing {
  if (entry.view) {
    return renderTag({ label: tr('gwPlugins.entryTargetView', { target: entry.view }), tone: 'neutral' });
  }
  if (entry.action) {
    return renderTag({ label: tr('gwPlugins.entryTargetAction', { target: entry.action }), tone: 'neutral' });
  }
  return nothing;
}

function entryLocationLabel(
  entry: GatewayPluginEntrySummary,
  viewsById: ReadonlyMap<string, GatewayPluginViewSummary>,
): string {
  if (entry.where === 'activity' && entry.view && viewsById.get(entry.view)?.place === 'side') {
    return tr('gwPlugins.entryWhere.right-sidebar');
  }
  return tr(`gwPlugins.entryWhere.${entry.where}`);
}

function renderUiSection(plugin: GatewayPluginListItem): TemplateResult | typeof nothing {
  const views = plugin.views ?? [];
  const entries = plugin.entries ?? [];
  if (views.length === 0 && entries.length === 0) return nothing;

  const locale = getLocale();
  const viewsById = new Map(views.map((v) => [v.id, v]));
  const referencedViews = new Set<string>();
  for (const entry of entries) {
    if (entry.view) referencedViews.add(entry.view);
  }
  const standaloneViews = views.filter((v) => !referencedViews.has(v.id));

  return html`<section class="fh-gwp-dev-subsection" data-gwp-section="ui">
    <h4 class="fh-gwp-caps-title">${tr('gwPlugins.uiTitle')}</h4>
    <div class="fh-gwp-views-list">
      ${entries.map((entry) => {
        const svg = isKnownIconName(entry.resolvedIcon) ? icon(entry.resolvedIcon) : icon('plug');
        const location = entryLocationLabel(entry, viewsById);
        const title = resolveLocalizedText(entry.title, locale);
        return html`<div class="fh-gwp-view-row" data-gwp-entry-item=${entry.id}>
          <div class="fh-gwp-view-row-info">
            <span class="fh-gwp-entry-icon" aria-hidden="true">${unsafeHTML(svg)}</span>
            <span class="fh-gwp-view-row-title">${tr('gwPlugins.uiLocationItem', { location, title })}</span>
            <span class="fh-gwp-meta-id">${entry.id}</span>
            ${renderTag({ label: tr(`gwPlugins.entryShow.${entry.show}`), tone: 'neutral' })}
            ${renderEntryTarget(entry)}
            ${entry.iconFallback
              ? renderTag({
                  label: tr('gwPlugins.entryIconFallback', {
                    declared: entry.icon,
                    fallback: entry.resolvedIcon,
                  }),
                  tone: 'warn',
                })
              : nothing}
          </div>
        </div>`;
      })}
      ${standaloneViews.map((v) => {
        const location = tr(`gwPlugins.viewPlace.${v.place}`);
        const title = resolveLocalizedText(v.title, locale);
        return html`<div class="fh-gwp-view-row" data-gwp-view-item=${v.id}>
          <div class="fh-gwp-view-row-info">
            <span class="fh-gwp-view-row-title">${tr('gwPlugins.uiLocationItem', { location, title })}</span>
            <span class="fh-gwp-meta-id">${v.id}</span>
          </div>
        </div>`;
      })}
    </div>
  </section>`;
}

function renderPluginHeader(plugin: GatewayPluginListItem, nowMs: number, onRefresh: () => void): TemplateResult {
  const tone = stateTone(plugin.state, plugin.needsAttention);
  const retryText = formatRetryText(plugin.nextRetryAt, nowMs);
  const locale = getLocale();
  const desc = plugin.description ? resolveLocalizedText(plugin.description, locale) : '';

  return html`<section class="fh-gwp-block fh-gwp-header-block" data-gwp-section="header">
    <div class="fh-gwp-header-top">
      <div class="fh-gwp-header-main">
        <div class="fh-gwp-header-title-row">
          ${renderStatusDot({ status: tone.dot, pulsing: plugin.state === 'starting' })}
          <h2 class="fh-gwp-plugin-name">${resolveLocalizedText(plugin.name, locale)}</h2>
          ${plugin.state === 'running' ? nothing : renderTag({ label: stateLabel(plugin.state), tone: tone.tag })}
          ${plugin.failureCount > 0
            ? renderTag({ label: tr('gwPlugins.failureCount', { count: plugin.failureCount }), tone: 'warn' })
            : nothing}
        </div>
        ${desc ? html`<p class="fh-gwp-plugin-desc" data-gwp-description>${desc}</p>` : nothing}
        ${retryText
          ? html`<div class="fh-gwp-header-meta"><span class="fh-gwp-retry" data-gwp-retry>${retryText}</span></div>`
          : nothing}
      </div>
      <button
        type="button"
        class="fh-btn fh-btn--ghost fh-btn--icon"
        data-gwp-detail-refresh
        title=${tr('gwPlugins.refresh')}
        aria-label=${tr('gwPlugins.refresh')}
        @click=${onRefresh}
      >${unsafeHTML(icon('refresh'))}</button>
    </div>
  </section>`;
}

function renderTopDiagnostics(detail: GatewayPluginDetail): TemplateResult | typeof nothing {
  const { plugin, services, cli } = detail;
  const showReason =
    Boolean(plugin.reason) &&
    (plugin.state === 'disabled' || plugin.state === 'rejected' || plugin.state === 'failed');
  const missingCaps = missingRequiredCapabilities(plugin);
  const svcDiags = services?.diagnostics ?? [];
  const cliNotices = cli?.notices ?? [];
  if (!showReason && missingCaps.length === 0 && svcDiags.length === 0 && cliNotices.length === 0) return nothing;

  return html`<div class="fh-gwp-diagnostics-stack" data-gwp-section="diagnostics">
    ${showReason
      ? html`<div class="fh-gwp-banner" data-gwp-reason-banner>
          ${renderNotice({
            tone: plugin.state === 'rejected' || plugin.state === 'failed' ? 'err' : 'warn',
            title: tr('gwPlugins.reasonTitle'),
            message: html`<div class="fh-gwp-reason-body">
              <div class="fh-gwp-reason-text">${plugin.reason}</div>
              <div class="fh-gwp-recovery-hint">${tr('gwPlugins.recoveryHint')}</div>
            </div>`,
          })}
        </div>`
      : nothing}
    ${missingCaps.length > 0
      ? html`<div class="fh-gwp-banner" data-gwp-missing-capabilities>
          ${renderNotice({
            tone: 'err',
            title: tr('gwPlugins.capabilityMissingRequiredTitle'),
            message: html`<ul class="fh-gwp-service-diag-list">
              ${missingCaps.map((cap) => {
                const desc = capabilityDescription(cap);
                return html`<li data-gwp-missing-cap=${cap}>
                  ${desc ? html`${desc} <code class="fh-gwp-cap-id">${cap}</code>` : html`<code>${cap}</code>`}
                </li>`;
              })}
            </ul>`,
          })}
        </div>`
      : nothing}
    ${svcDiags.length > 0
      ? html`<div class="fh-gwp-banner" data-gwp-service-diagnostics>
          ${renderNotice({
            tone: 'warn',
            title: tr('gwPlugins.servicesDiagnostics'),
            message: html`<ul class="fh-gwp-service-diag-list">
              ${svcDiags.map((d) => html`<li data-gwp-service-diag=${d.kind}>${d.message}</li>`)}
            </ul>`,
          })}
        </div>`
      : nothing}
    ${cliNotices.length > 0
      ? html`<div class="fh-gwp-banner" data-gwp-cli-diagnostics>
          ${renderNotice({
            tone: 'warn',
            title: tr('gwPlugins.cliDiagnostics'),
            message: html`<ul class="fh-gwp-service-diag-list">
              ${cliNotices.map((n) => html`<li>${n}</li>`)}
            </ul>`,
          })}
        </div>`
      : nothing}
  </div>`;
}

function renderDevInfoSection(detail: GatewayPluginDetail): TemplateResult {
  const { plugin, services, cli } = detail;
  return html`<details class="fh-gwp-block fh-gwp-collapsible fh-gwp-dev-info" data-gwp-section="dev-info">
    <summary class="fh-gwp-dev-summary">
      <span class="fh-gwp-dev-summary-left">
        <span class="fh-gwp-chevron fh-gwp-dev-chevron" aria-hidden="true">${unsafeHTML(icon('chevronRight'))}</span>
        <span class="fh-gwp-dev-summary-title">${tr('gwPlugins.devInfoSummary')}</span>
      </span>
      <span class="fh-gwp-dev-summary-meta">
        <span class="fh-gwp-meta-id">${plugin.id}</span>
        ${plugin.version ? html`<span class="fh-gwp-list-ver">${tr('gwPlugins.version', { version: plugin.version })}</span>` : nothing}
      </span>
    </summary>
    <div class="fh-gwp-dev-body">
      <div class="fh-gwp-header-meta">
        <span class="fh-gwp-meta-id">${plugin.id}</span>
        ${plugin.version ? renderTag({ label: tr('gwPlugins.version', { version: plugin.version }), tone: 'neutral' }) : nothing}
        ${plugin.dirName ? html`<span class="fh-gwp-meta-dir">${tr('gwPlugins.directory', { dir: plugin.dirName })}</span>` : nothing}
      </div>
      <p class="fh-gwp-config-note">${tr('gwPlugins.configOnlyNote')}</p>

      ${renderCapabilitiesSection(plugin)}
      ${renderUiSection(plugin)}
      ${renderServicesSection(services)}
      ${renderCliSection(cli)}
    </div>
  </details>`;
}

export class GatewayPluginEditor implements GatewayPluginPanelComponent {
  readonly element: HTMLElement;
  private readonly _doc: Document;
  private readonly _win: Window;
  private readonly _store: GatewayPluginsStore;
  private readonly _deps: GatewayPluginsPluginDeps;
  private readonly _ctx: PluginContext | null;
  private readonly _agentModels: AgentModels | null;
  private readonly _modelLists = new Map<string, AgentModelChoices | 'loading'>();
  private _catalogLoading = false;
  private readonly _extraSections: readonly GatewayPluginPageSection[];
  private readonly _disposables = new DisposableStore();
  private _panelCtx: GatewayPluginPanelInitContext | null = null;
  private _pluginId = '';
  private _fallbackName: LocalizedText = '';
  private _detail: GatewayPluginDetail | null = null;
  private _model: SettingsDraftModel | null = null;
  private _detailError: string | null = null;
  private _loadingDetail = false;
  private _saving = false;
  private _logs: readonly GatewayPluginLogEntry[] = [];
  private _loadingLogs = false;
  private _logsError: string | null = null;
  private _loadSeq = 0;
  private _logsSeq = 0;
  private _retryTimer: ReturnType<typeof setInterval> | null = null;
  private _disposed = false;

  constructor(store: GatewayPluginsStore, deps: GatewayPluginsPluginDeps = {}, ctx?: PluginContext) {
    this._store = store;
    this._deps = deps;
    this._ctx = ctx ?? null;
    this._agentModels = ctx ? new AgentModels(ctx.api) : null;
    this._doc = deps.doc ?? document;
    this._win = deps.win ?? (this._doc.defaultView ?? window);
    this._extraSections = deps.sections ?? [];
    this.element = this._doc.createElement('div');
    this.element.className = 'fh-gwp-editor';

    this._disposables.add(
      store.onDidRemoteUpdate(() => {
        if (!this._pluginId || this._disposed) return;
        void this._refreshLive();
      }),
    );
    this._disposables.add(
      toDisposable(
        onLocaleChange(() => {
          this._paint();
          this._updateTitle();
        }),
      ),
    );
    this._bindKeyboardInset();
  }

  init(params: unknown, initCtx: GatewayPluginPanelInitContext): void {
    this._panelCtx = initCtx;
    const parsed = parseGatewayPluginEditorInput(params);
    if (!parsed) {
      this._paint();
      return;
    }
    this._pluginId = parsed.id;
    this._fallbackName = parsed.name ?? parsed.id;
    this._updateTitle();
    void this._loadAll(parsed.id, true);
  }

  update(params: unknown): void {
    const parsed = parseGatewayPluginEditorInput(params);
    if (!parsed) return;
    if (parsed.id === this._pluginId) {
      void this._refreshLive();
      return;
    }
    void this._confirmSwitch(parsed.id, parsed.name ?? parsed.id);
  }

  focus(): void {
    this.element.querySelector<HTMLElement>('input, button, fh-dropdown')?.focus();
  }

  unsaved(): string | null {
    if (!this._model?.isDirty()) return null;
    const rawName = this._detail?.plugin.name ?? this._fallbackName ?? this._pluginId;
    const name = resolveLocalizedText(rawName, getLocale());
    return tr('gwPlugins.confirmDiscard', { name });
  }

  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    this._clearRetryTimer();
    this._disposables.dispose();
    render(nothing, this.element);
    this.element.remove();
  }

  private _now(): number {
    return this._deps.now ? this._deps.now() : Date.now();
  }

  private _updateTitle(): void {
    if (!this._panelCtx) return;
    const rawBase = this._detail?.plugin.name ?? this._fallbackName;
    const base = rawBase ? resolveLocalizedText(rawBase, getLocale()) : tr('gwPlugins.title');
    this._panelCtx.api.setTitle(this._model?.isDirty() ? `${base} *` : base);
  }

  private _syncRetryTimer(): void {
    const nextRetryAt = this._detail?.plugin.nextRetryAt;
    const needsTick = nextRetryAt !== undefined && nextRetryAt > this._now();
    if (!needsTick) {
      this._clearRetryTimer();
      return;
    }
    if (this._retryTimer !== null) return;
    this._retryTimer = setInterval(() => {
      if (this._disposed) {
        this._clearRetryTimer();
        return;
      }
      this._paint();
      const target = this._detail?.plugin.nextRetryAt;
      if (target === undefined || target <= this._now()) {
        this._clearRetryTimer();
      }
    }, 1000);
  }

  private _clearRetryTimer(): void {
    if (this._retryTimer !== null) {
      clearInterval(this._retryTimer);
      this._retryTimer = null;
    }
  }

  private _bindKeyboardInset(): void {
    const view = this._win.visualViewport;
    if (!view) return;
    const update = (): void => {
      const covered = view.scale > 1.01 ? 0 : Math.max(0, Math.round(this._win.innerHeight - view.height - view.offsetTop));
      this.element.style.setProperty('--fh-gwp-kb-inset', `${covered}px`);
    };
    view.addEventListener('resize', update);
    view.addEventListener('scroll', update);
    update();
    this._disposables.add(
      toDisposable(() => {
        view.removeEventListener('resize', update);
        view.removeEventListener('scroll', update);
        this.element.style.removeProperty('--fh-gwp-kb-inset');
      }),
    );
  }

  private async _confirmSwitch(nextId: string, nextName: LocalizedText): Promise<void> {
    const question = this.unsaved();
    if (question) {
      const ok = this._deps.overlays
        ? await openConfirmDialog({
            title: tr('gwPlugins.discard'),
            body: question,
            confirmLabel: tr('gwPlugins.discard'),
            danger: true,
            overlays: this._deps.overlays,
            doc: this._doc,
          })
        : this._win.confirm(question);
      if (!ok || this._disposed) return;
    }
    this._pluginId = nextId;
    this._fallbackName = nextName;
    this._detail = null;
    this._model = null;
    this._logs = [];
    this._updateTitle();
    await this._loadAll(nextId, true);
  }

  private async _loadAll(id: string, resetModel: boolean): Promise<void> {
    await Promise.all([this._loadDetail(id, resetModel), this._loadLogs(id)]);
  }

  private async _refreshLive(): Promise<void> {
    if (!this._pluginId) return;
    const preserveDrafts = Boolean(this._model?.isDirty() || this._saving);
    await Promise.all([this._loadDetail(this._pluginId, !preserveDrafts), this._loadLogs(this._pluginId)]);
  }

  private async _loadDetail(id: string, replaceModel: boolean): Promise<void> {
    const seq = ++this._loadSeq;
    this._loadingDetail = true;
    this._detailError = null;
    this._paint();
    try {
      const detail = await this._store.fetchDetail(id);
      if (this._disposed || seq !== this._loadSeq || id !== this._pluginId) return;
      this._loadingDetail = false;
      this._detail = detail;
      if (detail.settings) {
        if (!this._model) {
          this._model = new SettingsDraftModel(detail.settings);
        } else if (replaceModel && !this._model.isDirty() && !this._saving) {
          this._model.replaceBaseline(detail.settings, true);
        }
      } else if (replaceModel) {
        this._model = null;
      }
      this._maybeLoadAgentCatalog();
      this._syncRetryTimer();
      this._updateTitle();
      this._paint();
    } catch {
      if (this._disposed || seq !== this._loadSeq || id !== this._pluginId) return;
      this._loadingDetail = false;
      this._detailError = tr('gwPlugins.detailLoadFailed');
      this._paint();
    }
  }

  private async _loadLogs(id: string): Promise<void> {
    const seq = ++this._logsSeq;
    this._loadingLogs = true;
    this._logsError = null;
    this._paint();
    try {
      const res = await this._store.fetchLogs(id, GATEWAY_PLUGIN_LOG_LIMIT);
      if (this._disposed || seq !== this._logsSeq || id !== this._pluginId) return;
      this._loadingLogs = false;
      this._logs = res.entries;
      this._paint();
    } catch {
      if (this._disposed || seq !== this._logsSeq || id !== this._pluginId) return;
      this._loadingLogs = false;
      this._logsError = tr('gwPlugins.logsLoadFailed');
      this._paint();
    }
  }

  private _handleInput(item: Parameters<SettingsDraftModel['setValue']>[0], val: SettingDraftValue): void {
    if (!this._model) return;
    this._model.setValue(item, val);
    if (item.kind === 'agent') this._refreshLinkedOpenModels(item.key);
    this._updateTitle();
    this._paint();
  }

  private _handleRestoreDefault(item: Parameters<SettingsDraftModel['restoreDefault']>[0]): void {
    if (!this._model) return;
    this._model.restoreDefault(item);
    this._updateTitle();
    this._paint();
  }

  private _handleListAdd(item: Parameters<SettingsDraftModel['addListRow']>[0]): void {
    if (!this._model) return;
    this._model.addListRow(item);
    this._updateTitle();
    this._paint();
  }

  private _handleListRemove(item: Parameters<SettingsDraftModel['removeListRow']>[0], rowId: string): void {
    if (!this._model) return;
    this._model.removeListRow(item, rowId);
    this._updateTitle();
    this._paint();
  }

  private _handleListToggle(item: Parameters<SettingsDraftModel['toggleListRow']>[0], rowId: string): void {
    if (!this._model) return;
    this._model.toggleListRow(item, rowId);
    this._paint();
  }

  private _handleToggleGroup(groupKey: string): void {
    if (!this._model) return;
    this._model.toggleGroup(groupKey);
    this._paint();
  }

  private _handleToggleItem(settingKey: string): void {
    if (!this._model) return;
    this._model.toggleItem(settingKey);
    if (this._model.isItemOpen(settingKey)) {
      const item = this._model.findItem(settingKey);
      if (item?.kind === 'model') {
        const agent = resolveModelTargetAgent(item, this._model, this._deps.getAgentCatalog?.() ?? null);
        if (agent) this._wantModels(agent);
      }
    }
    this._paint();
  }

  private _maybeLoadAgentCatalog(): void {
    if (!this._model || this._catalogLoading || !this._deps.loadAgentCatalog) return;
    if (this._deps.getAgentCatalog?.()) return;
    const needsCatalog = this._model
      .baseline()
      .groups.some((g) => g.items.some((i) => i.kind === 'agent' || i.kind === 'agents' || i.kind === 'model'));
    if (!needsCatalog) return;
    this._catalogLoading = true;
    void this._deps.loadAgentCatalog().finally(() => {
      this._catalogLoading = false;
      if (!this._disposed) this._paint();
    });
  }

  private _refreshLinkedOpenModels(agentSettingKey: string): void {
    if (!this._model) return;
    const catalog = this._deps.getAgentCatalog?.() ?? null;
    for (const group of this._model.baseline().groups) {
      for (const candidate of group.items) {
        if (candidate.kind !== 'model' || !this._model.isItemOpen(candidate.key)) continue;
        const refs =
          typeof candidate.agentSetting === 'string'
            ? [candidate.agentSetting]
            : (candidate.agentSetting ?? []);
        if (!refs.includes(agentSettingKey)) continue;
        const agent = resolveModelTargetAgent(candidate, this._model, catalog);
        if (agent) this._wantModels(agent);
      }
    }
  }

  private _wantModels(agent: string): void {
    if (!agent || !this._agentModels) return;
    const known = this._modelLists.get(agent);
    if (known === 'loading' || known?.ok) return;
    this._modelLists.set(agent, 'loading');
    this._paint();
    void this._agentModels.choices(agent).then((list) => {
      if (this._disposed) return;
      this._modelLists.set(agent, list);
      this._paint();
      const active = this._doc.activeElement;
      if (list.ok && active?.classList.contains('fh-gwp-model-input')) {
        active.closest<FhComboboxElement>('fh-combobox')?.open();
      }
    });
  }

  private _settingsRuntime(): SettingsFormRuntime {
    return {
      agentCatalog: this._deps.getAgentCatalog?.() ?? null,
      offline: this._deps.getOfflineMarks?.() ?? EMPTY_OFFLINE_MARKS,
      icons: this._deps.getIcons?.() ?? EMPTY_ICONS,
      modelChoices: (agent) => this._modelLists.get(agent),
      wantModels: (agent) => this._wantModels(agent),
    };
  }

  private _handleListFieldInput(
    item: Parameters<SettingsDraftModel['updateListRowField']>[0],
    rowId: string,
    field: GatewayPluginListFieldView,
    val: SettingDraftValue,
  ): void {
    if (!this._model) return;
    this._model.updateListRowField(item, rowId, field, val);
    this._updateTitle();
    this._paint();
  }

  private _handleDiscard(): void {
    if (!this._model) return;
    this._model.discard();
    this._updateTitle();
    this._paint();
  }

  private async _handleSave(): Promise<void> {
    if (!this._model || !this._pluginId || this._saving) return;
    this._model.clearFieldErrors();
    const built = this._model.buildPayload(this._pluginId);
    if (!built.ok) {
      this._paint();
      return;
    }
    this._saving = true;
    this._model.setBanner(null);
    this._paint();
    const outcome = await this._store.saveSettings(built.payload);
    if (this._disposed) return;
    this._saving = false;
    await this._applySaveOutcome(outcome);
    this._updateTitle();
    this._paint();
  }

  private async _applySaveOutcome(outcome: GatewayPluginSaveOutcome): Promise<void> {
    const model = this._model;
    if (!model) return;
    if (outcome.ok) {
      if (outcome.settings) {
        model.replaceBaseline(outcome.settings, true);
      } else {
        model.discard();
      }
      const tone = outcome.status === 'applied' ? 'ok' : 'warn';
      model.setBanner({ tone, message: outcome.message });
      return;
    }
    if (outcome.code === 'validation_failed') {
      model.setFieldErrors(outcome.errors);
      model.setBanner({ tone: 'err', message: outcome.error });
      return;
    }
    if (outcome.code === 'plugin_rejected') {
      model.expandDirtyGroups();
      model.setBanner({ tone: 'err', message: outcome.error });
      return;
    }
    if (outcome.code === 'revision_mismatch') {
      try {
        const latest = await this._store.fetchDetail(this._pluginId);
        if (this._disposed) return;
        this._detail = latest;
        if (latest.settings) {
          model.markConflict(latest.settings);
          return;
        }
      } catch {
        // Fall back to showing the server conflict message.
      }
      model.setBanner({ tone: 'warn', message: outcome.error });
      return;
    }
    model.setBanner({
      tone: 'err',
      message: outcome.code === 'network_error' ? tr('gwPlugins.saveErrorNetwork') : outcome.error,
      retryable: outcome.code === 'network_error',
    });
  }

  private _handleUseCurrent(): void {
    if (!this._model) return;
    this._model.adoptConflictServer();
    this._updateTitle();
    this._paint();
  }

  private _handleKeepMine(): void {
    if (!this._model) return;
    this._model.rebaseConflictRevision();
    void this._handleSave();
  }

  private _handleOpenView(view: GatewayPluginViewSummary): void {
    if (!this._ctx || !this._pluginId) return;
    const req = { plugin: this._pluginId, view: view.id, title: view.title };
    if (this._deps.placement) {
      this._deps.placement.openView(req);
      return;
    }
    this._ctx.editors.open(
      GATEWAY_PLUGIN_VIEW_EDITOR_KIND,
      req,
      { id: pluginViewPanelId(req) },
    );
  }

  private _renderExtraSections(detail: GatewayPluginDetail): TemplateResult[] {
    return this._extraSections
      .filter((s) => !s.matches || s.matches(detail.plugin))
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
      .map((s) => html`<section class="fh-gwp-block" data-gwp-section=${s.id}>${s.render(detail)}</section>`);
  }

  private _paint(): void {
    if (this._disposed) return;
    if (!this._detail) {
      render(
        html`<div class="fh-gwp-editor-scroll">
          <div class="fh-gwp-editor-inner">
            ${this._detailError
              ? renderNotice({ tone: 'err', message: this._detailError })
              : this._loadingDetail
                ? html`<div class="fh-gwp-muted">${tr('common.loading')}</div>`
                : renderEmptyState({ title: tr('gwPlugins.empty') })}
          </div>
        </div>`,
        this.element,
      );
      return;
    }

    const detail = this._detail;
    render(
      html`<div class="fh-gwp-editor-scroll">
          <div class="fh-gwp-editor-inner">
            ${renderPluginHeader(detail.plugin, this._now(), () => void this._refreshLive())}
            ${renderTopDiagnostics(detail)}
            ${renderPageViewsStrip(detail.plugin, (v) => this._handleOpenView(v))}
            ${renderSettingsSection(this._pluginId, this._model, this._saving, {
              onInput: (item, val) => this._handleInput(item, val),
              onRestoreDefault: (item) => this._handleRestoreDefault(item),
              onListAdd: (item) => this._handleListAdd(item),
              onListRemove: (item, rowId) => this._handleListRemove(item, rowId),
              onListToggle: (item, rowId) => this._handleListToggle(item, rowId),
              onListFieldInput: (item, rowId, field, val) => this._handleListFieldInput(item, rowId, field, val),
              onToggleGroup: (groupKey) => this._handleToggleGroup(groupKey),
              onToggleItem: (settingKey) => this._handleToggleItem(settingKey),
              onSave: () => void this._handleSave(),
              onDiscard: () => this._handleDiscard(),
              onUseCurrent: () => this._handleUseCurrent(),
              onKeepMine: () => this._handleKeepMine(),
            }, this._settingsRuntime())}
            ${this._renderExtraSections(detail)}
            ${renderLogsSection({
              entries: this._logs,
              loading: this._loadingLogs,
              error: this._logsError,
              onRefresh: () => void this._loadLogs(this._pluginId),
            })}
            ${renderDevInfoSection(detail)}
          </div>
        </div>
        ${renderSaveBar(
          this._model,
          this._saving,
          () => this._handleDiscard(),
          () => void this._handleSave(),
        )}`,
      this.element,
    );
  }
}

export function createGatewayPluginEditor(
  store: GatewayPluginsStore,
  deps: GatewayPluginsPluginDeps = {},
  ctx?: PluginContext,
): GatewayPluginPanelComponent {
  return new GatewayPluginEditor(store, deps, ctx);
}
