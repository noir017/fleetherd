const D2C_STYLE_ID = 'iter-d2c-styles';

const D2C_CSS = `
.d2c-stack {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
}

.d2c-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.d2c-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.d2c-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: 999px;
  border: 1px solid var(--fh-border);
  background: var(--fh-surface);
  color: var(--fh-text);
  font-size: 13px;
  cursor: pointer;
  transition: background 120ms ease, border-color 120ms ease;
}

.d2c-chip[aria-pressed='true'] {
  border-color: var(--fh-accent);
  background: var(--fh-accent-soft, color-mix(in srgb, var(--fh-accent) 14%, transparent));
  color: var(--fh-accent);
  font-weight: 600;
}

.d2c-chip-count {
  font-size: 11px;
  opacity: 0.8;
}

.d2c-filters {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}

.d2c-input,
.d2c-select,
.d2c-textarea {
  border: 1px solid var(--fh-border);
  background: var(--fh-surface);
  color: var(--fh-text);
  border-radius: 8px;
  padding: 8px 10px;
  font-size: 13px;
  font-family: inherit;
  min-width: 0;
}

.d2c-input {
  flex: 1 1 180px;
}

.d2c-textarea {
  width: 100%;
  box-sizing: border-box;
  min-height: 110px;
  resize: vertical;
}

.d2c-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.d2c-card {
  padding: 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
  word-break: break-word;
}

.d2c-card-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.d2c-card-title-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.d2c-card-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--fh-text);
}

.d2c-card-body {
  margin: 0;
  font-size: 13.5px;
  line-height: 1.55;
  color: var(--fh-text);
  white-space: pre-wrap;
}

.d2c-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 14px;
  font-size: 12px;
  color: var(--fh-text-muted);
}

.d2c-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}

.d2c-section-title {
  margin: 0 0 4px;
  font-size: 16px;
  font-weight: 600;
}

.d2c-section-sub {
  margin: 0 0 10px;
  font-size: 13px;
  color: var(--fh-text-muted);
}

.d2c-kv-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: 10px;
}

.d2c-kv-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 10px;
  border-radius: 8px;
  background: var(--fh-surface-2, var(--fh-surface));
  border: 1px solid var(--fh-border);
  min-width: 0;
}

.d2c-kv-label {
  font-size: 12px;
  color: var(--fh-text-muted);
}

.d2c-kv-val {
  font-size: 13px;
  color: var(--fh-text);
  word-break: break-all;
}

.d2c-tag-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.d2c-conflict-box {
  border: 1px solid var(--fh-warn, #d97706);
  border-radius: 8px;
  padding: 12px;
  background: color-mix(in srgb, var(--fh-warn, #d97706) 10%, transparent);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.d2c-diff-pane {
  padding: 8px 10px;
  border-radius: 6px;
  background: var(--fh-surface);
  border: 1px solid var(--fh-border);
  font-size: 12.5px;
  white-space: pre-wrap;
  max-height: 140px;
  overflow: auto;
}

.d2c-form {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.d2c-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.d2c-field label {
  font-size: 12.5px;
  font-weight: 500;
  color: var(--fh-text-muted);
}

.d2c-checkbox {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  cursor: pointer;
}

.d2c-level-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.d2c-markdown {
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--fh-surface-2, var(--fh-surface));
  border: 1px solid var(--fh-border);
  font-size: 13px;
  line-height: 1.55;
  white-space: pre-wrap;
  overflow-x: auto;
}

@media (max-width: 768px) {
  .fh-btn,
  .fh-tab-btn,
  .d2c-chip,
  .d2c-input,
  .d2c-select,
  .d2c-checkbox,
  .d2c-stack button.fh-btn,
  .d2c-actions button.fh-btn,
  .d2c-level-row button.fh-btn {
    min-height: 40px;
  }

  .d2c-toolbar,
  .d2c-filters,
  .d2c-card-head {
    flex-direction: column;
    align-items: stretch;
  }

  .d2c-actions {
    width: 100%;
  }

  .d2c-actions > button {
    flex: 1 1 auto;
  }
}
`;

export function ensureD2cStyles(): void {
  if (typeof document === 'undefined') return;
  if (document.getElementById(D2C_STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = D2C_STYLE_ID;
  style.textContent = D2C_CSS;
  document.head.append(style);
}
