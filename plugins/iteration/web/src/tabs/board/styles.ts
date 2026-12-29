const STYLE_ID = 'iter-d1c-board-styles';

const BOARD_CSS = `
.iter-board-wrap {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
}

.iter-board-banners {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.iter-limit-banner {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 10px 12px;
  border-radius: var(--fh-r-md, 10px);
  border: 1px solid var(--fh-warn, #d97706);
  background: color-mix(in srgb, var(--fh-warn, #d97706) 10%, var(--fh-surface, transparent));
  color: var(--fh-fg, inherit);
}

.iter-limit-banner--err {
  border-color: var(--fh-err, #dc2626);
  background: color-mix(in srgb, var(--fh-err, #dc2626) 10%, var(--fh-surface, transparent));
}

.iter-limit-banner--info {
  border-color: var(--fh-accent, #2563eb);
  background: color-mix(in srgb, var(--fh-accent, #2563eb) 10%, var(--fh-surface, transparent));
}

.iter-limit-main {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1 1 220px;
}

.iter-limit-title {
  font-weight: 600;
  font-size: var(--fh-fs-sm, 13px);
  color: var(--fh-fg-hi, inherit);
}

.iter-limit-desc {
  font-size: var(--fh-fs-xs, 12px);
  color: var(--fh-fg-dim, inherit);
  word-break: break-word;
}

.iter-limit-resume {
  font-size: var(--fh-fs-xs, 12px);
  font-weight: 500;
  color: var(--fh-fg-hi, inherit);
  margin-top: 2px;
}

.iter-board-controls {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.iter-board-search-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.iter-board-search-input {
  flex: 1 1 220px;
  min-width: 0;
  min-height: 36px;
}

.iter-chip-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  max-width: 100%;
  min-width: 0;
}

.iter-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 36px;
  padding: 6px 11px;
  border-radius: 999px;
  border: 1px solid var(--fh-line, rgba(128, 128, 128, 0.25));
  background: var(--fh-surface, transparent);
  color: var(--fh-fg, inherit);
  font-size: var(--fh-fs-xs, 12px);
  font-weight: 500;
  cursor: pointer;
  transition: border-color 0.15s ease, background-color 0.15s ease;
}

.iter-chip:hover,
.iter-chip:focus-visible {
  border-color: var(--fh-accent, #2563eb);
  outline: none;
}

.iter-chip--active {
  border-color: var(--fh-accent, #2563eb);
  background: color-mix(in srgb, var(--fh-accent, #2563eb) 16%, var(--fh-surface, transparent));
  color: var(--fh-fg-hi, inherit);
}

.iter-chip--waiting {
  border-color: var(--fh-warn, #d97706);
}

.iter-chip-count {
  font-variant-numeric: tabular-nums;
  opacity: 0.85;
}

.iter-board-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
  align-items: start;
  min-width: 0;
}

.iter-board-grid--single {
  grid-template-columns: minmax(0, 1fr);
}

.iter-col {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  padding: 10px;
  border-radius: var(--fh-r-md, 10px);
  border: 1px solid var(--fh-line, rgba(128, 128, 128, 0.2));
  background: var(--fh-bg-elev, var(--fh-surface, transparent));
}

.iter-col--waiting {
  border-color: color-mix(in srgb, var(--fh-warn, #d97706) 55%, var(--fh-line, transparent));
  background: color-mix(in srgb, var(--fh-warn, #d97706) 5%, var(--fh-bg-elev, transparent));
}

.iter-col-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-bottom: 6px;
  border-bottom: 1px solid var(--fh-line, rgba(128, 128, 128, 0.16));
}

.iter-col-title {
  margin: 0;
  font-size: var(--fh-fs-sm, 13px);
  font-weight: 600;
  color: var(--fh-fg-hi, inherit);
}

.iter-col-cards {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.iter-col-empty {
  padding: 14px 8px;
  text-align: center;
  font-size: var(--fh-fs-xs, 12px);
  color: var(--fh-fg-dim, inherit);
}

.iter-task-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  border-radius: var(--fh-r-sm, 8px);
  border: 1px solid var(--fh-line, rgba(128, 128, 128, 0.22));
  background: var(--fh-bg, transparent);
  min-width: 0;
  transition: border-color 0.15s ease;
}

.iter-task-card:hover {
  border-color: var(--fh-accent, #2563eb);
}

.iter-task-card--waiting {
  border-left: 3px solid var(--fh-warn, #d97706);
}

.iter-task-open-btn {
  display: flex;
  flex-direction: column;
  gap: 4px;
  width: 100%;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  text-align: left;
  cursor: pointer;
  min-width: 0;
}

.iter-task-open-btn:focus-visible {
  outline: 2px solid var(--fh-accent, #2563eb);
  outline-offset: 2px;
  border-radius: 4px;
}

.iter-task-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 6px;
  width: 100%;
  min-width: 0;
}

.iter-task-id {
  font-family: var(--fh-font-mono, ui-monospace, monospace);
  font-size: 11px;
  color: var(--fh-fg-dim, inherit);
  flex-shrink: 0;
}

.iter-task-title {
  font-size: var(--fh-fs-sm, 13px);
  font-weight: 600;
  color: var(--fh-fg-hi, inherit);
  word-break: break-word;
  line-height: 1.35;
}

.iter-task-waiting-box {
  padding: 6px 8px;
  border-radius: 6px;
  background: color-mix(in srgb, var(--fh-warn, #d97706) 12%, transparent);
  font-size: var(--fh-fs-xs, 12px);
  color: var(--fh-fg-hi, inherit);
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
  word-break: break-word;
}

.iter-task-card .fh-tag,
.iter-chip-row .fh-tag,
.iter-task-waiting-box .fh-tag,
.iter-detail-body .fh-tag {
  max-width: 100%;
  height: auto;
  white-space: normal;
  overflow-wrap: anywhere;
  word-break: break-word;
  text-align: left;
}

.iter-task-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  font-size: 11px;
  color: var(--fh-fg-dim, inherit);
}

.iter-task-inline-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  padding-top: 4px;
  border-top: 1px dashed var(--fh-line, rgba(128, 128, 128, 0.2));
}

.iter-task-inline-actions .fh-btn,
.iter-col-more .fh-btn {
  min-height: 36px;
}

.iter-reject-inline {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-top: 4px;
}

.iter-reject-inline textarea {
  width: 100%;
  min-height: 60px;
  resize: vertical;
  padding: 6px 8px;
  border-radius: 6px;
  border: 1px solid var(--fh-line, rgba(128, 128, 128, 0.3));
  background: var(--fh-surface, transparent);
  color: var(--fh-fg, inherit);
  font: inherit;
  font-size: var(--fh-fs-xs, 12px);
}

.iter-col-more {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  flex-wrap: wrap;
  padding-top: 4px;
}

/* Task detail & lifecycle modal bodies */
.iter-detail-body,
.iter-life-body {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
  max-width: 100%;
}

.iter-detail-section {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-top: 10px;
  border-top: 1px solid var(--fh-line, rgba(128, 128, 128, 0.18));
}

.iter-detail-section:first-child {
  padding-top: 0;
  border-top: 0;
}

.iter-detail-sec-title {
  margin: 0;
  font-size: var(--fh-fs-sm, 13px);
  font-weight: 600;
  color: var(--fh-fg-hi, inherit);
}

.iter-detail-text {
  margin: 0;
  font-size: var(--fh-fs-sm, 13px);
  color: var(--fh-fg, inherit);
  white-space: pre-wrap;
  word-break: break-word;
}

.iter-detail-muted {
  margin: 0;
  font-size: var(--fh-fs-xs, 12px);
  color: var(--fh-fg-dim, inherit);
}

.iter-detail-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--fh-line, rgba(128, 128, 128, 0.2));
  background: var(--fh-bg-elev, var(--fh-surface, transparent));
}

.iter-detail-item-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.iter-detail-file-list {
  margin: 0;
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 3px;
  font-family: var(--fh-font-mono, ui-monospace, monospace);
  font-size: 12px;
  word-break: break-all;
}

.iter-detail-action-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.iter-detail-action-row .fh-btn {
  min-height: 36px;
}

.iter-pause-option {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 10px;
  border-radius: 8px;
  border: 1px solid var(--fh-line, rgba(128, 128, 128, 0.25));
  cursor: pointer;
}

.iter-pause-option--selected {
  border-color: var(--fh-accent, #2563eb);
  background: color-mix(in srgb, var(--fh-accent, #2563eb) 10%, transparent);
}

.iter-life-list {
  margin: 0;
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: var(--fh-fs-sm, 13px);
}

.iter-error-inline {
  margin: 0;
  font-size: var(--fh-fs-xs, 12px);
  color: var(--fh-err, #dc2626);
}

@media (max-width: 960px) {
  .iter-board-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (max-width: 640px) {
  .iter-board-grid {
    grid-template-columns: minmax(0, 1fr);
  }
  .iter-chip,
  .iter-task-inline-actions .fh-btn,
  .iter-detail-action-row .fh-btn,
  .iter-col-more .fh-btn,
  .iter-board-wrap button,
  .iter-board-wrap .fh-btn,
  .iter-detail-body button,
  .iter-detail-body .fh-btn,
  .iter-detail-body label,
  .iter-life-body button,
  .iter-life-body .fh-btn,
  .iter-header-actions .fh-btn,
  .iter-tabs-shell .fh-tab,
  .fh-dialog-foot button,
  .fh-dialog-foot .fh-btn,
  .fh-dialog-close {
    min-height: 40px;
  }
  .fh-dialog-close {
    min-width: 40px;
  }
}
`;

export function ensureBoardStyles(): void {
  if (typeof document === 'undefined') return;
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = BOARD_CSS;
  document.head.appendChild(style);
}
