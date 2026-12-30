import type { FleetherdUI, WebviewClient } from 'fleetherd-webview-sdk';
import type { Api } from './api.js';
import type { T } from './i18n.js';

/** What every part of the page is handed. */
export interface Ctx {
  readonly client: WebviewClient;
  readonly ui: FleetherdUI;
  readonly api: Api;
  readonly t: T;
  readonly locale: string;
  openIteration(id: string, title: string): void;
  openCreate(): void;
  openDecisions(): void;
}

export const PAGE_VIEW = 'iterations';
export const SIDE_VIEW = 'iterations-side';

/**
 * Put `nodes` in `container` in this order, moving only what is out of place and dropping what is not listed:
 * a row that stays keeps its focus, its caret and what is typed in it.
 */
export function place(container: Element, nodes: readonly Node[]): void {
  let cursor = container.firstChild;
  for (const node of nodes) {
    if (node === cursor) {
      cursor = cursor.nextSibling;
      continue;
    }
    container.insertBefore(node, cursor);
  }
  while (cursor) {
    const next = cursor.nextSibling;
    container.removeChild(cursor);
    cursor = next;
  }
}

/** One element per id, kept across redraws. */
export class Keyed {
  private readonly els = new Map<string, HTMLElement>();
  constructor(private readonly make: (id: string) => HTMLElement) {}

  get(id: string): HTMLElement {
    let el = this.els.get(id);
    if (!el) {
      el = this.make(id);
      this.els.set(id, el);
    }
    return el;
  }

  keep(ids: Iterable<string>): void {
    const live = new Set(ids);
    for (const id of this.els.keys()) if (!live.has(id)) this.els.delete(id);
  }
}

export function div(className: string): HTMLElement {
  const el = document.createElement('div');
  el.className = className;
  return el;
}

/** An icon from the page's own set (inline SVG), as a template part. */
export function ic(ui: FleetherdUI, name: string): unknown {
  return ui.html`<span class="itp-ic" aria-hidden="true" .innerHTML=${ui.icon(name)}></span>`;
}
