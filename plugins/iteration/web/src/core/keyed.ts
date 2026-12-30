import type { FleetherdUI, UiTemplate } from 'fleetherd-webview-sdk';

const rowsOf = new WeakMap<HTMLElement, Map<string, HTMLElement>>();

/**
 * Draws one element per key and keeps it: a row that stays is redrawn in place, so what is typed, open or
 * focused in it survives news. Gone rows leave before any move, so rows below a removed one are not moved.
 */
export function renderKeyed<T>(
  ui: Pick<FleetherdUI, 'render'>,
  host: HTMLElement,
  items: readonly T[],
  key: (item: T) => string,
  draw: (item: T) => UiTemplate,
  doc: Document = host.ownerDocument,
): void {
  let rows = rowsOf.get(host);
  if (!rows) {
    rows = new Map();
    rowsOf.set(host, rows);
  }
  const wanted = new Set(items.map(key));
  for (const [k, el] of rows) {
    if (!wanted.has(k)) {
      el.remove();
      rows.delete(k);
    }
  }
  let prev: Element | null = null;
  for (const item of items) {
    const k = key(item);
    let el = rows.get(k);
    if (!el) {
      el = doc.createElement('div');
      el.className = 'iter-row-slot';
      el.dataset.key = k;
      rows.set(k, el);
    }
    ui.render(draw(item), el);
    const at: ChildNode | null = prev ? prev.nextSibling : host.firstChild;
    if (at !== el) host.insertBefore(el, at);
    prev = el;
  }
}
