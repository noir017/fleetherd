import type { TabContext } from '../../core/types.js';
import {
  base64ToBlobUrl,
  formatBytes,
  isSafeHttpUrl,
  parseMarkdownBlocks,
  shortHash,
  type SafeInlineSpan,
  type SafeMarkdownBlock,
} from './safe-render.js';
import type { OutcomesArtifactItem, OutcomesPreviewResponse } from './types.js';

export async function downloadArtifactFile(
  ctx: TabContext,
  refId: string,
  expectedDigest?: string,
  subPath?: string,
): Promise<void> {
  try {
    await ctx.sdk.downloadFile('artifact-download', {
      params: {
        iterationId: ctx.iterationId,
        refId,
        ...(expectedDigest ? { expectedDigest } : {}),
        ...(subPath ? { subPath } : {}),
      },
    });
    ctx.ui.showToast(ctx.t('outcomes.downloadStarted'), { tone: 'ok' });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('artifact_stale') || msg.includes('artifact_missing')) {
      ctx.ui.showToast(ctx.t('outcomes.downloadStaleError'), { tone: 'err' });
    } else {
      ctx.ui.showToast(ctx.t('outcomes.downloadError', { msg }), { tone: 'err' });
    }
  }
}

function renderInlineSpans(ctx: TabContext, spans: readonly SafeInlineSpan[]): unknown {
  return spans.map((sp) => {
    switch (sp.kind) {
      case 'code':
        return ctx.ui.html`<code class="iter-out-mono">${sp.text}</code>`;
      case 'strong':
        return ctx.ui.html`<strong>${sp.text}</strong>`;
      case 'link':
        return ctx.ui.html`<a
          href=${sp.href ?? ''}
          target="_blank"
          rel="noopener noreferrer"
        >${sp.text}</a>`;
      default:
        return sp.text;
    }
  });
}

function renderMarkdownBlock(ctx: TabContext, block: SafeMarkdownBlock): unknown {
  switch (block.kind) {
    case 'heading':
      if (block.level === 1) return ctx.ui.html`<h1>${renderInlineSpans(ctx, block.spans)}</h1>`;
      if (block.level === 2) return ctx.ui.html`<h2>${renderInlineSpans(ctx, block.spans)}</h2>`;
      if (block.level === 3) return ctx.ui.html`<h3>${renderInlineSpans(ctx, block.spans)}</h3>`;
      return ctx.ui.html`<h4>${renderInlineSpans(ctx, block.spans)}</h4>`;
    case 'code':
      return ctx.ui.html`<pre class="iter-out-pre"><code>${block.text}</code></pre>`;
    case 'quote':
      return ctx.ui.html`<blockquote>${renderInlineSpans(ctx, block.spans)}</blockquote>`;
    case 'list':
      return ctx.ui.html`<ul>${block.items.map((it) => ctx.ui.html`<li>${renderInlineSpans(ctx, it)}</li>`)}</ul>`;
    case 'table':
      return ctx.ui.html`<div class="iter-out-table-wrap">
        <table class="iter-out-md-table">
          <thead>
            <tr>${block.headers.map((cell) => ctx.ui.html`<th>${renderInlineSpans(ctx, cell)}</th>`)}</tr>
          </thead>
          <tbody>
            ${block.rows.map(
              (row) => ctx.ui.html`<tr>${row.map((cell) => ctx.ui.html`<td>${renderInlineSpans(ctx, cell)}</td>`)}</tr>`,
            )}
          </tbody>
        </table>
      </div>`;
    default:
      return ctx.ui.html`<p>${renderInlineSpans(ctx, block.spans)}</p>`;
  }
}

function parentSubPath(sub: string): string {
  const idx = sub.lastIndexOf('/');
  return idx <= 0 ? '' : sub.slice(0, idx);
}

export function openArtifactPreviewDialog(ctx: TabContext, artifact: OutcomesArtifactItem): void {
  const hostEl = document.createElement('div');
  hostEl.className = 'iter-out-dialog-body';
  let currentSubPath = '';
  let activeBlobUrl: string | null = null;
  let closed = false;

  const revokeBlob = (): void => {
    if (activeBlobUrl) {
      URL.revokeObjectURL(activeBlobUrl);
      activeBlobUrl = null;
    }
  };

  const renderLoading = (): void => {
    ctx.ui.render(ctx.ui.html`<p class="iter-out-muted">${ctx.t('outcomes.previewLoading')}</p>`, hostEl);
  };

  const renderPreview = (data: OutcomesPreviewResponse): void => {
    revokeBlob();
    if (data.previewKind === 'image' && data.content && data.encoding === 'base64') {
      activeBlobUrl = base64ToBlobUrl(data.content, data.mimeType ?? 'image/png');
    }

    const canDownload = Boolean(data.canDownload) && !data.missing && !data.stale && !data.tooLarge;
    const isFileView = data.kind === 'file';
    const isDirView = data.previewKind === 'directory';
    const showBack = currentSubPath !== '' && artifact.kind === 'directory';

    ctx.ui.render(
      ctx.ui.html`
        <div class="iter-out-kv-row">
          ${data.relPath ? ctx.ui.html`<span class="iter-out-mono">${data.relPath}</span>` : ctx.ui.nothing}
          ${data.commitSha ? ctx.ui.html`<span class="iter-out-mono">${shortHash(data.commitSha)}</span>` : ctx.ui.nothing}
          ${data.host && data.host !== 'local'
            ? ctx.ui.html`<span class="iter-out-pill iter-out-pill--info">${ctx.t('outcomes.remoteHost', { host: data.host })}</span>`
            : ctx.ui.nothing}
          ${typeof data.sizeBytes === 'number' && data.sizeBytes > 0
            ? ctx.ui.html`<span class="iter-out-muted">${formatBytes(data.sizeBytes)}</span>`
            : ctx.ui.nothing}
        </div>
        <p class="iter-out-muted">${ctx.t('outcomes.previewUntrusted')}</p>

        ${data.stale
          ? ctx.ui.html`<div class="iter-out-stale-banner">
              <span class="iter-out-stale-title">${ctx.t('outcomes.artifactStale')}</span>
              <span class="iter-out-muted">${ctx.t('outcomes.previewStale')}</span>
            </div>`
          : ctx.ui.nothing}

        ${showBack
          ? ctx.ui.html`<div class="iter-out-btn-row">
              <button type="button" class="fh-btn fh-btn--secondary" @click=${() => void load(parentSubPath(currentSubPath))}>
                ${ctx.t('outcomes.previewBackDir')}
              </button>
            </div>`
          : ctx.ui.nothing}

        ${renderPreviewBody(ctx, data, activeBlobUrl, (nextSub) => void load(nextSub))}

        ${isFileView && !isDirView
          ? ctx.ui.html`<div class="iter-out-btn-row">
              <button
                type="button"
                class="fh-btn fh-btn--primary"
                ?disabled=${!canDownload}
                @click=${() => void downloadArtifactFile(ctx, artifact.refId, artifact.digest, currentSubPath)}
              >
                ${ctx.t('outcomes.actionDownload')}
              </button>
            </div>`
          : ctx.ui.nothing}
      `,
      hostEl,
    );
  };

  const load = async (subPath: string): Promise<void> => {
    currentSubPath = subPath;
    renderLoading();
    try {
      const res = (await ctx.sdk.call('ui.iteration.outcomes.preview', {
        iterationId: ctx.iterationId,
        refId: artifact.refId,
        ...(subPath ? { subPath } : {}),
      })) as OutcomesPreviewResponse;
      if (!closed) renderPreview(res);
    } catch (err) {
      if (closed) return;
      const msg = err instanceof Error ? err.message : String(err);
      ctx.ui.render(ctx.ui.html`<p class="iter-error-inline">${msg}</p>`, hostEl);
    }
  };

  ctx.ui.openDialog({
    title: artifact.title || artifact.relPath || ctx.t('outcomes.previewTitle'),
    body: hostEl,
    showCancel: false,
    confirmLabel: ctx.t('outcomes.close'),
    onConfirm: () => true,
    onClose: () => {
      closed = true;
      revokeBlob();
    },
  });

  void load('');
}

function renderPreviewBody(
  ctx: TabContext,
  data: OutcomesPreviewResponse,
  blobUrl: string | null,
  onOpenSub: (sub: string) => void,
): unknown {
  if (data.missing) {
    return ctx.ui.html`<p class="iter-error-inline">${ctx.t('outcomes.previewMissing')}</p>`;
  }
  if (data.previewKind === 'link') {
    if (!data.safe || !isSafeHttpUrl(data.linkUrl)) {
      return ctx.ui.html`<p class="iter-error-inline">${ctx.t('outcomes.previewUnsafeLink')}</p>`;
    }
    return ctx.ui.html`<div class="iter-out-btn-row">
      <a class="fh-btn fh-btn--primary iter-out-link" href=${data.linkUrl ?? ''} target="_blank" rel="noopener noreferrer">
        ${ctx.t('outcomes.actionOpenLink')}
      </a>
      <span class="iter-out-mono">${data.linkUrl}</span>
    </div>`;
  }
  if (data.previewKind === 'directory') {
    const entries = data.entries ?? [];
    if (entries.length === 0) {
      return ctx.ui.html`<p class="iter-out-muted">${ctx.t('outcomes.previewEmptyDir')}</p>`;
    }
    return ctx.ui.html`<div class="iter-out-dir-list">
      ${entries.map(
        (e) => ctx.ui.html`<button type="button" class="iter-out-dir-entry" @click=${() => onOpenSub(e.subPath)}>
          <span class="iter-out-mono">${e.dir ? `${e.name}/` : e.name}</span>
          <span class="iter-out-muted">${e.dir ? ctx.t('outcomes.kind.directory') : ctx.t('outcomes.kind.file')}</span>
        </button>`,
      )}
    </div>`;
  }
  if (data.tooLarge) {
    if (data.maxDownloadBytes && (data.sizeBytes ?? 0) > data.maxDownloadBytes) {
      const isRemote = Boolean(data.host && data.host !== 'local');
      return ctx.ui.html`<p class="iter-out-muted">${ctx.t(
        isRemote ? 'outcomes.previewDownloadTooLargeRemote' : 'outcomes.previewDownloadTooLarge',
        {
          size: formatBytes(data.sizeBytes),
          limit: formatBytes(data.maxDownloadBytes),
          dir: data.workspaceRoot || data.relPath || '-',
          host: data.host || '',
        },
      )}</p>`;
    }
    return ctx.ui.html`<p class="iter-out-muted">${ctx.t('outcomes.previewTooLarge', {
      size: formatBytes(data.sizeBytes),
      limit: formatBytes(data.maxPreviewBytes || data.maxDownloadBytes),
    })}</p>`;
  }
  if (data.previewKind === 'download_only') {
    return ctx.ui.html`<p class="iter-out-muted">${ctx.t('outcomes.previewDownloadOnly')}</p>`;
  }
  if (data.previewKind === 'image' && blobUrl) {
    return ctx.ui.html`<img class="iter-out-img" src=${blobUrl} alt=${data.filename ?? ''} />`;
  }
  if (data.previewKind === 'markdown' && typeof data.content === 'string') {
    const blocks = parseMarkdownBlocks(data.content);
    return ctx.ui.html`<div class="iter-out-md">${blocks.map((b) => renderMarkdownBlock(ctx, b))}</div>`;
  }
  return ctx.ui.html`<pre class="iter-out-pre"><code>${data.content ?? ''}</code></pre>`;
}
