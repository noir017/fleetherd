import { createIndexBar, type IndexBarController } from '../../../components/indexbar/index.js';

// Keyed by the list element, so a picker removed by a path that never unmounts it is still collected.
const bars = new WeakMap<HTMLElement, IndexBarController>();

function rowsOf(list: HTMLElement): HTMLElement[] {
  return Array.from(list.querySelectorAll<HTMLElement>('.wd-row[data-index-key]')).filter((row) => !row.hidden);
}

function listsUnder(root: ParentNode): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>('.wd-list-wrap > .wd-list'));
}

/** Puts an A–Z bar beside every directory list under `root` that has none yet. */
export function mountWorkdirIndexes(root: ParentNode): void {
  for (const list of listsUnder(root)) {
    if (bars.has(list)) continue;
    const bar = createIndexBar(
      {
        scroller: list,
        resolveTarget: (key) => rowsOf(list).find((row) => row.dataset.indexKey === key) ?? null,
      },
      list.ownerDocument,
    );
    list.after(bar.el);
    bars.set(list, bar);
    bar.setKeys(rowsOf(list).map((row) => row.dataset.indexKey ?? ''));
  }
}

/** Call before replacing or removing markup that may hold a directory list. */
export function unmountWorkdirIndexes(root: ParentNode): void {
  for (const list of listsUnder(root)) {
    bars.get(list)?.dispose();
    bars.delete(list);
  }
}

/** Replaces `el`'s markup, taking down the bars of the lists it held and putting up bars for the new ones. */
export function setWorkdirMarkup(el: HTMLElement, markup: string): void {
  if (el.querySelector('.wd-list-wrap')) unmountWorkdirIndexes(el);
  el.innerHTML = markup;
  if (markup.includes('wd-list-wrap')) mountWorkdirIndexes(el);
}

/** The filter hid or showed rows: offer only the initials still listed. */
export function syncWorkdirIndex(picker: ParentNode): void {
  const list = picker.querySelector<HTMLElement>('.wd-list-wrap > .wd-list');
  const bar = list ? bars.get(list) : undefined;
  if (list && bar) bar.setKeys(rowsOf(list).map((row) => row.dataset.indexKey ?? ''));
}
