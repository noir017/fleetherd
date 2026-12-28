import { unsafeHTML } from 'lit-html/directives/unsafe-html.js';
import { icon } from '../../../icons.js';
import type { GatewayPluginLogEntry } from '../../../../workbench.js';
import { html, nothing, type TemplateResult } from '../../base/html.js';
import { renderNotice, renderTag } from '../../components/index.js';
import { t as tr } from '../../i18n/index.js';

export const GATEWAY_PLUGIN_LOG_LIMIT = 200;

export interface LogsSectionOptions {
  readonly entries: readonly GatewayPluginLogEntry[];
  readonly loading: boolean;
  readonly error: string | null;
  readonly onRefresh: () => void;
}

function formatLogTime(ts: number): string {
  try {
    const d = new Date(ts);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    return `${hh}:${mm}:${ss}`;
  } catch {
    return '';
  }
}

export function renderLogsSection(opts: LogsSectionOptions): TemplateResult {
  const hasTruncated = opts.entries.some((e) => e.truncated);
  const mayHaveOmitted = opts.entries.length >= GATEWAY_PLUGIN_LOG_LIMIT;

  return html`<section class="fh-gwp-block fh-gwp-logs-block" data-gwp-section="logs">
    <div class="fh-gwp-block-head">
      <h3 class="fh-gwp-block-title">${tr('gwPlugins.logsTitle')}</h3>
      <button
        type="button"
        class="fh-btn fh-btn--ghost fh-gwp-logs-refresh"
        data-gwp-logs-refresh
        ?disabled=${opts.loading}
        title=${tr('gwPlugins.logsRefresh')}
        aria-label=${tr('gwPlugins.logsRefresh')}
        @click=${opts.onRefresh}
      >
        <span class="fh-icon" aria-hidden="true">${unsafeHTML(icon('refresh'))}</span>
        <span>${tr('gwPlugins.refresh')}</span>
      </button>
    </div>

    ${opts.error
      ? html`<div class="fh-gwp-banner">${renderNotice({ tone: 'err', message: opts.error })}</div>`
      : nothing}

    <div class="fh-gwp-logs-meta">
      <span>${tr('gwPlugins.logsRedactedHint', { count: opts.entries.length })}</span>
      ${mayHaveOmitted ? html`<span class="fh-gwp-logs-omitted" data-gwp-logs-omitted>${tr('gwPlugins.logsOmittedHint')}</span>` : nothing}
      ${hasTruncated ? renderTag({ label: tr('gwPlugins.logsTruncated'), tone: 'warn' }) : nothing}
    </div>

    ${opts.entries.length === 0
      ? html`<div class="fh-gwp-muted fh-gwp-logs-empty">${tr('gwPlugins.logsEmpty')}</div>`
      : html`<div class="fh-gwp-logs-list" role="log" aria-live="off">
          ${opts.entries.map(
            (entry) => html`<div class=${`fh-gwp-log-row${entry.truncated ? ' is-truncated' : ''}`}>
              <span class="fh-gwp-log-ts">${formatLogTime(entry.ts)}</span>
              <span class="fh-gwp-log-line">${entry.line}</span>
              ${entry.truncated
                ? html`<span class="fh-gwp-log-trunc" data-gwp-log-truncated>[${tr('gwPlugins.logsTruncated')}]</span>`
                : nothing}
            </div>`,
          )}
        </div>`}
  </section>`;
}
