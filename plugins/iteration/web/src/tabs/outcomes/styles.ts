const STYLE_ID = 'iter-d2b-outcomes-styles';

const OUTCOMES_CSS = `
.iter-out-wrap {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
}

.iter-out-summary-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px;
  border-radius: var(--fh-r-md, 10px);
  border: 1px solid var(--fh-accent, #2563eb);
  background: color-mix(in srgb, var(--fh-accent, #2563eb) 7%, var(--fh-bg-elev, transparent));
}

.iter-out-summary-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.iter-out-summary-title {
  margin: 0;
  font-size: var(--fh-fs-md, 15px);
  font-weight: 600;
  color: var(--fh-fg-hi, inherit);
}

.iter-out-summary-grid {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 8px;
}

.iter-out-stat {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 8px 10px;
  border-radius: var(--fh-r-sm, 8px);
  border: 1px solid var(--fh-line, rgba(128, 128, 128, 0.2));
  background: var(--fh-bg, transparent);
  min-width: 0;
}

.iter-out-stat-label {
  font-size: 11px;
  color: var(--fh-fg-dim, inherit);
}

.iter-out-stat-val {
  font-family: var(--fh-font-mono, ui-monospace, monospace);
  font-size: 15px;
  font-weight: 600;
  color: var(--fh-fg-hi, inherit);
}

.iter-out-waiting-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 4px;
}

.iter-out-waiting-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 9px 11px;
  border-radius: var(--fh-r-sm, 8px);
  border: 1px solid color-mix(in srgb, var(--fh-warn, #d97706) 45%, var(--fh-line, rgba(128, 128, 128, 0.25)));
  background: var(--fh-bg, transparent);
}

.iter-out-waiting-info {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1 1 200px;
}

.iter-out-waiting-name {
  font-size: var(--fh-fs-sm, 13px);
  font-weight: 600;
  color: var(--fh-fg-hi, inherit);
  overflow-wrap: anywhere;
}

.iter-out-waiting-reason {
  font-size: var(--fh-fs-xs, 12px);
  color: var(--fh-fg-dim, inherit);
  overflow-wrap: anywhere;
}

.iter-out-waiting-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.iter-out-next-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.iter-out-wait-box {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-radius: var(--fh-r-sm, 8px);
  border: 1px solid color-mix(in srgb, var(--fh-warn, #d97706) 45%, var(--fh-line, rgba(128, 128, 128, 0.25)));
  background: color-mix(in srgb, var(--fh-warn, #d97706) 8%, var(--fh-bg, transparent));
}

.iter-out-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.iter-out-chips {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.iter-out-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 34px;
  padding: 5px 11px;
  border-radius: 999px;
  border: 1px solid var(--fh-line, rgba(128, 128, 128, 0.25));
  background: var(--fh-surface, transparent);
  color: var(--fh-fg, inherit);
  font-size: var(--fh-fs-xs, 12px);
  font-weight: 500;
  cursor: pointer;
}

.iter-out-chip--active {
  border-color: var(--fh-accent, #2563eb);
  background: color-mix(in srgb, var(--fh-accent, #2563eb) 16%, var(--fh-surface, transparent));
  color: var(--fh-fg-hi, inherit);
}

.iter-out-chip--warn {
  border-color: var(--fh-warn, #d97706);
}

.iter-out-list {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}

.iter-out-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px;
  border-radius: var(--fh-r-md, 10px);
  border: 1px solid var(--fh-line, rgba(128, 128, 128, 0.24));
  background: var(--fh-bg-elev, var(--fh-surface, transparent));
  min-width: 0;
}

.iter-out-card--pending {
  border-left: 3px solid var(--fh-warn, #d97706);
}

.iter-out-card--stale {
  border-left: 3px solid var(--fh-err, #dc2626);
}

.iter-out-card-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.iter-out-card-title {
  margin: 0;
  font-size: var(--fh-fs-md, 15px);
  font-weight: 600;
  color: var(--fh-fg-hi, inherit);
  word-break: break-word;
}

.iter-out-badges {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.iter-out-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  border: 1px solid var(--fh-line, rgba(128, 128, 128, 0.25));
  background: var(--fh-bg, transparent);
  color: var(--fh-fg, inherit);
  max-width: 100%;
  white-space: normal;
  overflow-wrap: anywhere;
  word-break: break-word;
}

.iter-out-pill--ok {
  border-color: var(--fh-ok, #16a34a);
  color: var(--fh-ok, #16a34a);
}

.iter-out-pill--warn {
  border-color: var(--fh-warn, #d97706);
  color: var(--fh-warn, #d97706);
}

.iter-out-pill--err {
  border-color: var(--fh-err, #dc2626);
  color: var(--fh-err, #dc2626);
}

.iter-out-pill--info {
  border-color: var(--fh-accent, #2563eb);
  color: var(--fh-accent, #2563eb);
}

.iter-out-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 10px;
  border-top: 1px solid var(--fh-line, rgba(128, 128, 128, 0.16));
  min-width: 0;
}

.iter-out-sec-title {
  margin: 0;
  font-size: var(--fh-fs-xs, 12px);
  font-weight: 600;
  color: var(--fh-fg-dim, inherit);
}

.iter-out-text {
  margin: 0;
  font-size: var(--fh-fs-sm, 13px);
  color: var(--fh-fg, inherit);
  white-space: pre-wrap;
  word-break: break-word;
}

.iter-out-muted {
  margin: 0;
  font-size: var(--fh-fs-xs, 12px);
  color: var(--fh-fg-dim, inherit);
  word-break: break-word;
}

.iter-out-art-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.iter-out-art-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 9px 10px;
  border-radius: var(--fh-r-sm, 8px);
  border: 1px solid var(--fh-line, rgba(128, 128, 128, 0.2));
  background: var(--fh-bg, transparent);
  min-width: 0;
}

.iter-out-art-info {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  flex: 1 1 200px;
}

.iter-out-art-name {
  font-size: var(--fh-fs-sm, 13px);
  font-weight: 600;
  color: var(--fh-fg-hi, inherit);
  word-break: break-word;
}

.iter-out-art-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  font-size: 11px;
  color: var(--fh-fg-dim, inherit);
  word-break: break-all;
}

.iter-out-art-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.iter-out-stale-banner {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 10px 12px;
  border-radius: var(--fh-r-sm, 8px);
  border: 1px solid var(--fh-err, #dc2626);
  background: color-mix(in srgb, var(--fh-err, #dc2626) 10%, var(--fh-bg, transparent));
}

.iter-out-stale-title {
  font-size: var(--fh-fs-sm, 13px);
  font-weight: 700;
  color: var(--fh-err, #dc2626);
}

.iter-out-code-box {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  border-radius: var(--fh-r-sm, 8px);
  border: 1px solid var(--fh-line, rgba(128, 128, 128, 0.2));
  background: var(--fh-bg, transparent);
  min-width: 0;
}

.iter-out-kv-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: var(--fh-fs-xs, 12px);
}

.iter-out-mono {
  font-family: var(--fh-font-mono, ui-monospace, monospace);
  font-size: 12px;
  word-break: break-all;
}

.iter-out-pre {
  margin: 0;
  padding: 10px;
  border-radius: var(--fh-r-sm, 8px);
  border: 1px solid var(--fh-line, rgba(128, 128, 128, 0.2));
  background: var(--fh-bg, transparent);
  font-family: var(--fh-font-mono, ui-monospace, monospace);
  font-size: 12px;
  line-height: 1.45;
  overflow-x: auto;
  max-height: 420px;
  white-space: pre;
}

.iter-out-diff-line {
  display: block;
  padding: 0 4px;
}

.iter-out-diff-line--add {
  background: color-mix(in srgb, var(--fh-ok, #16a34a) 16%, transparent);
}

.iter-out-diff-line--del {
  background: color-mix(in srgb, var(--fh-err, #dc2626) 16%, transparent);
}

.iter-out-diff-line--hunk {
  color: var(--fh-accent, #2563eb);
  font-weight: 600;
}

.iter-out-diff-line--meta {
  color: var(--fh-fg-dim, inherit);
}

.iter-out-evidence-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.iter-out-evidence-item {
  padding: 8px 10px;
  border-radius: var(--fh-r-sm, 8px);
  border: 1px solid var(--fh-line, rgba(128, 128, 128, 0.18));
  background: var(--fh-bg, transparent);
  font-size: var(--fh-fs-xs, 12px);
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.iter-out-decision-bar {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 10px;
  border-top: 1px dashed var(--fh-line, rgba(128, 128, 128, 0.25));
}

.iter-out-btn-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.iter-out-textarea {
  width: 100%;
  min-height: 68px;
  padding: 8px 10px;
  border-radius: var(--fh-r-sm, 8px);
  border: 1px solid var(--fh-line, rgba(128, 128, 128, 0.3));
  background: var(--fh-surface, transparent);
  color: var(--fh-fg, inherit);
  font: inherit;
  font-size: var(--fh-fs-sm, 13px);
  resize: vertical;
}

.iter-out-md {
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-size: var(--fh-fs-sm, 13px);
  line-height: 1.55;
  word-break: break-word;
}

.iter-out-md h1,
.iter-out-md h2,
.iter-out-md h3,
.iter-out-md h4 {
  margin: 4px 0 0;
  color: var(--fh-fg-hi, inherit);
}

.iter-out-md p {
  margin: 0;
  white-space: pre-wrap;
}

.iter-out-md blockquote {
  margin: 0;
  padding: 6px 10px;
  border-left: 3px solid var(--fh-accent, #2563eb);
  color: var(--fh-fg-dim, inherit);
}

.iter-out-md ul {
  margin: 0;
  padding-left: 20px;
}

.iter-out-table-wrap {
  overflow-x: auto;
  max-width: 100%;
}

.iter-out-md-table {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--fh-fs-sm, 13px);
}

.iter-out-md-table th,
.iter-out-md-table td {
  padding: 6px 10px;
  border: 1px solid var(--fh-line, rgba(128, 128, 128, 0.28));
  text-align: left;
  vertical-align: top;
}

.iter-out-md-table th {
  background: var(--fh-bg-2, rgba(128, 128, 128, 0.1));
  color: var(--fh-fg-hi, inherit);
  font-weight: 600;
}

.iter-out-img {
  max-width: 100%;
  max-height: 460px;
  object-fit: contain;
  border-radius: var(--fh-r-sm, 8px);
  border: 1px solid var(--fh-line, rgba(128, 128, 128, 0.2));
}

.iter-out-dir-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.iter-out-dir-entry {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  padding: 8px 10px;
  border-radius: var(--fh-r-sm, 8px);
  border: 1px solid var(--fh-line, rgba(128, 128, 128, 0.22));
  background: var(--fh-bg, transparent);
  color: var(--fh-fg, inherit);
  text-align: left;
  cursor: pointer;
  font-size: var(--fh-fs-sm, 13px);
}

.iter-out-dir-entry:hover {
  border-color: var(--fh-accent, #2563eb);
}

.iter-out-batch-item {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 10px;
  border-radius: var(--fh-r-sm, 8px);
  border: 1px solid var(--fh-line, rgba(128, 128, 128, 0.24));
  background: var(--fh-bg, transparent);
  cursor: pointer;
}

.iter-out-batch-item input[type='checkbox'] {
  margin-top: 3px;
  width: 18px;
  height: 18px;
  flex-shrink: 0;
}

.iter-out-dialog-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
  max-width: 100%;
}

.iter-out-link {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  text-decoration: none;
}

@media (max-width: 760px) {
  .iter-out-summary-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (max-width: 640px) {
  .iter-out-wrap button,
  .iter-out-wrap .fh-btn,
  .iter-out-wrap a.fh-btn,
  .iter-out-chip,
  .iter-out-dir-entry,
  .iter-out-dialog-body button,
  .iter-out-dialog-body .fh-btn,
  .iter-out-dialog-body a.fh-btn,
  .iter-out-batch-item,
  .fh-dialog-close,
  .fh-dialog-foot button {
    min-height: 40px;
  }
  .fh-dialog-close {
    min-width: 40px;
  }
}
`;

export function ensureOutcomesStyles(): void {
  if (typeof document === 'undefined') return;
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = OUTCOMES_CSS;
  document.head.appendChild(style);
}
