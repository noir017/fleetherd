import type { DetailActionDef, ListActionDef, PageDef, TabDef } from './types.js';

const pages = new Map<string, PageDef>();
const tabs = new Map<string, TabDef>();
const listActions = new Map<string, ListActionDef>();
const detailActions = new Map<string, DetailActionDef>();

function sortOrdered<T extends { readonly id: string; readonly order: number }>(items: Iterable<T>): T[] {
  return [...items].sort((a, b) => (a.order !== b.order ? a.order - b.order : a.id.localeCompare(b.id)));
}

export function registerPage(def: PageDef): void {
  if (!def.id) throw new Error('iteration web: page id is required');
  if (pages.has(def.id)) throw new Error(`iteration web: duplicate page registration "${def.id}"`);
  pages.set(def.id, def);
}

export function getPage(id: string): PageDef | undefined {
  return pages.get(id);
}

export function listPages(): PageDef[] {
  return sortOrdered(pages.values());
}

export function registerTab(def: TabDef): void {
  if (!def.id) throw new Error('iteration web: tab id is required');
  if (tabs.has(def.id)) throw new Error(`iteration web: duplicate tab registration "${def.id}"`);
  tabs.set(def.id, def);
}

export function listTabs(): TabDef[] {
  return sortOrdered(tabs.values());
}

export function registerListAction(def: ListActionDef): void {
  if (!def.id) throw new Error('iteration web: list action id is required');
  if (listActions.has(def.id)) throw new Error(`iteration web: duplicate list action "${def.id}"`);
  listActions.set(def.id, def);
}

export function listListActions(): ListActionDef[] {
  return sortOrdered(listActions.values());
}

export function registerDetailAction(def: DetailActionDef): void {
  if (!def.id) throw new Error('iteration web: detail action id is required');
  if (detailActions.has(def.id)) throw new Error(`iteration web: duplicate detail action "${def.id}"`);
  detailActions.set(def.id, def);
}

export function listDetailActions(): DetailActionDef[] {
  return sortOrdered(detailActions.values());
}

/** Test-only helper to reset registries between isolated unit test cases. */
export function _resetRegistriesForTest(): void {
  pages.clear();
  tabs.clear();
  listActions.clear();
  detailActions.clear();
}
