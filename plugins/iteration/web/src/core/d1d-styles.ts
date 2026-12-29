const STYLE_ID = 'iter-d1d-styles';

const CSS = `
.d1d-stack {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
}

.d1d-banner {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 12px 14px;
  border-radius: 10px;
  border: 1px solid var(--fh-line);
  background: var(--fh-surface, var(--fh-bg-2));
}

.d1d-banner--warn {
  border-color: var(--fh-warn, var(--fh-accent));
  background: color-mix(in srgb, var(--fh-warn, var(--fh-accent)) 8%, var(--fh-bg));
}

.d1d-banner--ok {
  border-color: var(--fh-ok, var(--fh-line));
}

.d1d-banner-main {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  flex: 1 1 220px;
}

.d1d-banner-title {
  font-weight: 600;
  color: var(--fh-fg-hi);
  font-size: 15px;
  word-break: break-word;
}

.d1d-banner-sub {
  font-size: 13px;
  color: var(--fh-fg-dim);
  word-break: break-word;
}

.d1d-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.d1d-toolbar-group {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.d1d-toolbar-group .fh-seg-item {
  min-height: 36px;
}

.d1d-btn-touch {
  min-height: 40px;
  padding-inline: 12px;
}

.d1d-dag-workspace {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 310px;
  gap: 12px;
  align-items: start;
}

.d1d-dag-viewport {
  position: relative;
  width: 100%;
  height: 460px;
  border: 1px solid var(--fh-line);
  border-radius: 10px;
  background: var(--fh-bg-2, var(--fh-bg));
  overflow: hidden;
  touch-action: none;
  user-select: none;
  cursor: grab;
}

.d1d-dag-viewport.is-panning {
  cursor: grabbing;
}

.d1d-dag-svg {
  width: 100%;
  height: 100%;
  display: block;
}

.d1d-dag-controls {
  position: absolute;
  right: 10px;
  bottom: 10px;
  display: flex;
  gap: 6px;
  z-index: 2;
}

.d1d-dag-controls .fh-btn {
  min-height: 36px;
  min-width: 36px;
  padding: 6px 10px;
}

.d1d-dag-legend {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  font-size: 12px;
  color: var(--fh-fg-dim);
}

.d1d-legend-item {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.d1d-node {
  cursor: pointer;
}

.d1d-node-rect {
  fill: var(--fh-bg);
  stroke: var(--fh-line);
  stroke-width: 1.5;
  transition: stroke 0.15s ease, stroke-width 0.15s ease;
}

.d1d-node--accepted .d1d-node-rect { stroke: var(--fh-ok); }
.d1d-node--running .d1d-node-rect,
.d1d-node--verifying .d1d-node-rect { stroke: var(--fh-accent); stroke-width: 2; }
.d1d-node--failed .d1d-node-rect { stroke: var(--fh-err); stroke-width: 2; }
.d1d-node--blocked .d1d-node-rect,
.d1d-node--reopened .d1d-node-rect,
.d1d-node--pending_accept .d1d-node-rect { stroke: var(--fh-warn); stroke-width: 2; }

.d1d-node--selected .d1d-node-rect {
  stroke: var(--fh-accent);
  stroke-width: 3;
}

.d1d-node--dim {
  opacity: 0.3;
}

.d1d-node-title {
  fill: var(--fh-fg-hi);
  font-size: 13px;
  font-weight: 600;
}

.d1d-node-status {
  fill: var(--fh-fg-dim);
  font-size: 11px;
}

.d1d-edge {
  fill: none;
  stroke: var(--fh-line);
  stroke-width: 1.6;
}

.d1d-edge--satisfied {
  stroke: var(--fh-ok);
  stroke-opacity: 0.65;
}

.d1d-edge--blocking {
  stroke: var(--fh-err);
  stroke-width: 2.6;
  stroke-dasharray: 6 3;
}

.d1d-edge--downstream {
  stroke: var(--fh-accent);
  stroke-width: 2.2;
}

.d1d-edge--dim {
  stroke-opacity: 0.15;
}

.d1d-inspector {
  border: 1px solid var(--fh-line);
  border-radius: 10px;
  padding: 14px;
  background: var(--fh-bg);
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}

.d1d-inspector-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.d1d-inspector-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--fh-fg-hi);
  word-break: break-word;
}

.d1d-section-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--fh-fg-dim);
  margin: 0 0 6px;
}

.d1d-chain {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  padding: 8px 10px;
  border-radius: 8px;
  background: color-mix(in srgb, var(--fh-err) 8%, var(--fh-bg-2, var(--fh-bg)));
  border: 1px solid color-mix(in srgb, var(--fh-err) 30%, var(--fh-line));
  font-size: 12px;
}

.d1d-chain-chip {
  border: 1px solid var(--fh-line);
  background: var(--fh-bg);
  color: var(--fh-fg-hi);
  border-radius: 6px;
  padding: 4px 8px;
  font-size: 12px;
  cursor: pointer;
  min-height: 30px;
}

.d1d-chain-chip:hover {
  border-color: var(--fh-accent);
}

.d1d-ref-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.d1d-ref-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 8px;
  border-radius: 8px;
  border: 1px solid var(--fh-line);
  background: var(--fh-bg-2, var(--fh-bg));
  min-width: 0;
}

.d1d-ref-btn {
  display: flex;
  align-items: center;
  gap: 6px;
  background: none;
  border: none;
  padding: 4px 0;
  color: var(--fh-fg-hi);
  font-size: 13px;
  text-align: left;
  cursor: pointer;
  min-width: 0;
  flex: 1 1 auto;
  word-break: break-word;
}

.d1d-layer-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}

.d1d-layer-group {
  border: 1px solid var(--fh-line);
  border-radius: 10px;
  overflow: hidden;
  background: var(--fh-bg);
}

.d1d-layer-header {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 12px;
  min-height: 44px;
  border: none;
  background: var(--fh-bg-2, var(--fh-bg));
  color: var(--fh-fg-hi);
  font-weight: 600;
  font-size: 13px;
  cursor: pointer;
  text-align: left;
}

.d1d-layer-items {
  display: flex;
  flex-direction: column;
  border-top: 1px solid var(--fh-line);
}

.d1d-layer-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 12px;
  min-height: 46px;
  border: none;
  border-bottom: 1px solid var(--fh-line);
  background: transparent;
  color: var(--fh-fg-hi);
  cursor: pointer;
  text-align: left;
  width: 100%;
}

.d1d-layer-row:last-child {
  border-bottom: none;
}

.d1d-layer-row.is-selected {
  background: color-mix(in srgb, var(--fh-accent) 10%, var(--fh-bg));
}

.d1d-layer-row-main {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1 1 auto;
}

.d1d-layer-row-title {
  font-weight: 500;
  word-break: break-word;
}

.d1d-layer-row-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  flex-shrink: 0;
}

.d1d-plan-versions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

.d1d-version-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 38px;
  padding: 6px 12px;
  border-radius: 999px;
  border: 1px solid var(--fh-line);
  background: var(--fh-bg);
  color: var(--fh-fg);
  font-size: 13px;
  cursor: pointer;
}

.d1d-version-pill.is-selected {
  border-color: var(--fh-accent);
  color: var(--fh-fg-hi);
  font-weight: 600;
  background: color-mix(in srgb, var(--fh-accent) 10%, var(--fh-bg));
}

.d1d-meta-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 10px;
}

.d1d-meta-box {
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--fh-line);
  background: var(--fh-bg-2, var(--fh-bg));
  min-width: 0;
}

.d1d-diff-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  border-radius: 10px;
  border: 1px solid var(--fh-line);
  background: var(--fh-bg);
}

.d1d-diff-item {
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--fh-line);
  background: var(--fh-bg-2, var(--fh-bg));
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.d1d-diff-item--add { border-left: 3px solid var(--fh-ok); }
.d1d-diff-item--mod { border-left: 3px solid var(--fh-accent); }
.d1d-diff-item--del { border-left: 3px solid var(--fh-err); }

.d1d-diff-pair {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
  font-size: 12px;
}

.d1d-diff-before,
.d1d-diff-after {
  padding: 6px 8px;
  border-radius: 6px;
  word-break: break-word;
  white-space: pre-wrap;
}

.d1d-diff-before {
  background: color-mix(in srgb, var(--fh-err) 8%, var(--fh-bg));
  border: 1px solid color-mix(in srgb, var(--fh-err) 25%, var(--fh-line));
}

.d1d-diff-after {
  background: color-mix(in srgb, var(--fh-ok) 8%, var(--fh-bg));
  border: 1px solid color-mix(in srgb, var(--fh-ok) 25%, var(--fh-line));
}

.d1d-review-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.d1d-dialog-form {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}

.d1d-edit-task-card {
  padding: 10px;
  border: 1px solid var(--fh-line);
  border-radius: 8px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.d1d-textarea {
  width: 100%;
  min-height: 70px;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--fh-line);
  background: var(--fh-bg);
  color: var(--fh-fg-hi);
  font: inherit;
  resize: vertical;
}

.d1d-input {
  width: 100%;
  min-height: 38px;
  padding: 6px 10px;
  border-radius: 8px;
  border: 1px solid var(--fh-line);
  background: var(--fh-bg);
  color: var(--fh-fg-hi);
  font: inherit;
}

@media (max-width: 820px) {
  .d1d-dag-workspace {
    grid-template-columns: 1fr;
  }

  .d1d-dag-viewport {
    height: 360px;
  }
}

@media (max-width: 520px) {
  .d1d-diff-pair {
    grid-template-columns: 1fr;
  }

  .d1d-review-actions {
    width: 100%;
  }

  .d1d-review-actions .fh-btn {
    flex: 1 1 auto;
  }
}
`;

export function ensureD1dStyles(): void {
  if (typeof document === 'undefined') return;
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = CSS;
  document.head.appendChild(style);
}
