import type { FleetherdUI, UiStatusTone } from 'fleetherd-webview-sdk';
import type { IterationStatus } from './types.js';

/** A gateway icon as a node: `ui.icon` gives the gateway's own markup for a known name, nothing else. */
export function iconNode(ui: Pick<FleetherdUI, 'icon'>, name: string): HTMLElement {
  const span = document.createElement('span');
  span.className = 'iter-ic';
  span.setAttribute('aria-hidden', 'true');
  span.innerHTML = ui.icon(name);
  return span;
}

export function statusKey(status: IterationStatus | string): string {
  return `it.status.${status}`;
}

export function statusDot(status: IterationStatus | string): { readonly status: UiStatusTone; readonly pulsing?: boolean } {
  switch (status) {
    case 'running':
      return { status: 'ok', pulsing: true };
    case 'paused_scheduling':
    case 'paused_immediate':
      return { status: 'warn' };
    case 'terminated':
      return { status: 'err' };
    case 'completed':
      return { status: 'idle' };
    default:
      return { status: 'live' };
  }
}
