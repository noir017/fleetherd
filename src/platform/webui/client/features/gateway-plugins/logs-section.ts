import { unsafeHTML } from 'lit-html/directives/unsafe-html.js';
import { icon } from '../../../icons.js';
import type { GatewayPluginLogEntry } from '../../../../workbench.js';
import { html, nothing, type TemplateResult } from '../../base/html.js';
import { renderNotice, renderTag } from '../../components/index.js';
import { t as tr } from '../../i18n/index.js';

export const GATEWAY_PLUGIN_LOG_LIMIT = 200;

const ERROR_LOG_LINE_RE =
  /(?:^|[\s[\]({,;])(?:level\s*=\s*["']?(?:error|fatal|panic)|"level"\s*:\s*"(?:error|fatal|panic)"|(?:ERROR|FATAL|PANIC)\b|err(?:or)?\s*:|fatal\s*:|panic\s*:)/i;

export function isErrorLogLine(line: string): boolean {
  return ERROR_LOG_LINE_RE.test(line);
}

export function countLogErrors(entries: readonly GatewayPluginLogEntry[]): number {
  let count = 0;
  for (const entry of entries) {
    if (isErrorLogLine(entry.line)) count += 1;
  }
  return count;
}

function formatLogsSummaryStatus(errorCount: number): string {
  if (errorCount === 0) return tr('gwPlugins.logsNoErrors');
  if (errorCount === 1) return tr('gwPlugins.logsErrorCountOne');
  return tr('gwPlugins.logsErrorCount', { count: errorCount });
}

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
  const errorCount = countLogErrors(opts.entries);

  return html`<details class="fh-gwp-block fh-gwp-collapsible fh-gwp-logs-block" data-gwp-section="logs">
    <summary class="fh-gwp-dev-summary">
      <span class="fh-gwp-dev-summary-left">
        <span class="fh-gwp-chevron fh-gwp-dev-chevron" aria-hidden="true">${unsafeHTML(icon('chevronRight'))}</span>
        <span class="fh-gwp-dev-summary-title">${tr('gwPlugins.logsTitle')}</span>
      </span>
      <span
        class=${`fh-gwp-logs-summary-status${errorCount > 0 ? ' is-error' : ''}`}
        data-gwp-logs-summary
      >${formatLogsSummaryStatus(errorCount)}</span>
    </summary>
    <div class="fh-gwp-dev-body fh-gwp-logs-body">
      <div class="fh-gwp-logs-toolbar">
        <div class="fh-gwp-logs-meta">
          <span>${tr('gwPlugins.logsRedactedHint', { count: opts.entries.length })}</span>
          ${mayHaveOmitted ? html`<span class="fh-gwp-logs-omitted" data-gwp-logs-omitted>${tr('gwPlugins.logsOmittedHint')}</span>` : nothing}
          ${hasTruncated ? renderTag({ label: tr('gwPlugins.logsTruncated'), tone: 'warn' }) : nothing}
        </div>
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

      ${opts.entries.length === 0
        ? html`<div class="fh-gwp-muted fh-gwp-logs-empty">${tr('gwPlugins.logsEmpty')}</div>`
        : html`<div class="fh-gwp-logs-list" role="log" aria-live="off">
            ${opts.entries.map((entry) => {
              const err = isErrorLogLine(entry.line);
              return html`<div class=${`fh-gwp-log-row${entry.truncated ? ' is-truncated' : ''}${err ? ' is-error' : ''}`}>
                <span class="fh-gwp-log-ts">${formatLogTime(entry.ts)}</span>
                <span class="fh-gwp-log-line">${entry.line}</span>
                ${entry.truncated
                  ? html`<span class="fh-gwp-log-trunc" data-gwp-log-truncated>[${tr('gwPlugins.logsTruncated')}]</span>`
                  : nothing}
              </div>`;
            })}
          </div>`}
    </div>
  </details>`;
}
