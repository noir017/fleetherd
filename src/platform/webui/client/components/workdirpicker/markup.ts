import { t as tr } from '../../i18n/index.js';
import { text } from '../../services/api.js';
import { compareIndexLabels, indexKeyOf } from '../indexbar/index.js';
import type { IconSet } from '../shared.js';
import type { WorkdirCrumb, WorkdirEntry, WorkdirScreen } from './types.js';

/**
 * Where the picker is: in a message, whose buttons the daemon answers (`/cd`); in a new topic's
 * launcher; or as a form's field, which has a name of its own and nothing to make a folder for.
 */
export type WorkdirPickerMode =
  | { readonly kind: 'msg'; readonly msg: string }
  | { readonly kind: 'launch'; readonly folded?: boolean; readonly selectedPath?: string }
  | { readonly kind: 'field' };

function wdBrowseAttr(mode: WorkdirPickerMode, buttonId: string, path: string): string {
  return mode.kind === 'msg'
    ? `data-msg="${mode.msg}" data-btn="${text(buttonId)}"`
    : `data-wd-browse="${text(path)}"`;
}

function wdPickAttr(mode: WorkdirPickerMode, buttonId: string, path: string): string {
  return mode.kind === 'msg'
    ? `data-msg="${mode.msg}" data-btn="${text(buttonId)}"`
    : `data-wd-pick="${text(path)}"`;
}

function workdirBreadcrumbs(list: readonly WorkdirCrumb[], mode: WorkdirPickerMode): string {
  let crumbs = '';
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    if (!c) continue;
    const prev = i > 0 ? list[i - 1] : undefined;
    if (prev && prev.name !== '/' && !/\\$/.test(prev.name)) {
      crumbs += '<span class="wd-sep" aria-hidden="true">/</span>';
    }
    if (i === list.length - 1) {
      crumbs += `<span class="wd-crumb cur" title="${text(c.path)}">${text(c.name)}</span>`;
    } else {
      crumbs += `<button type="button" class="wd-crumb" ${wdBrowseAttr(mode, c.buttonId, c.path)} title="${text(c.path)}">${text(c.name)}</button>`;
    }
  }
  return crumbs;
}

function workdirEntryRow(e: WorkdirEntry, mode: WorkdirPickerMode, icons: IconSet): string {
  const rowTag = e.current
    ? `<span class="wd-tag on">${text(tr('workdir.currentTag'))}</span>`
    : e.root
      ? `<span class="wd-tag">${text(tr('workdir.rootTag'))}</span>`
      : '';
  return (
    `<div class="wd-row${e.current ? ' on' : ''}" data-wd-name="${text(String(e.name).toLowerCase())}" data-index-key="${text(indexKeyOf(e.name))}">` +
    `<button type="button" class="wd-open" ${wdBrowseAttr(mode, e.enterId, e.path)} title="${text(tr('workdir.openTitle', { name: e.name }))}">` +
    `<span class="wd-ic">${e.root ? (icons.icon.home ?? '') : (icons.icon.folder ?? '')}</span>` +
    `<span class="wd-name">${text(e.name)}</span>` +
    rowTag +
    `<span class="wd-go" aria-hidden="true">${icons.icon.chevronRight ?? ''}</span>` +
    '</button>' +
    `<button type="button" class="wd-choose${e.current ? ' on' : ''}" ${wdPickAttr(mode, e.pickId, e.path)} title="${text(tr('workdir.chooseTitle', { path: e.path }))}">` +
    `${icons.icon.check ?? ''}<span>${text(tr('workdir.choose'))}</span>` +
    '</button></div>'
  );
}

function workdirActionsBar(w: WorkdirScreen, mode: WorkdirPickerMode, icons: IconSet): string {
  const crumbs = workdirBreadcrumbs(w.breadcrumbs ?? [], mode);
  const upIcon = icons.icon.arrowUp ?? '';
  const upBtn = w.parent
    ? `<button type="button" class="wd-act wd-up" ${wdBrowseAttr(mode, w.parent.buttonId, w.parent.path)} title="${text(tr('workdir.upTitle', { path: w.parent.path }))}">${upIcon}<span>${text(tr('workdir.up'))}</span></button>`
    : `<button type="button" class="wd-act wd-up" disabled>${upIcon}<span>${text(tr('workdir.up'))}</span></button>`;
  const homeBtn = w.home
    ? `<button type="button" class="wd-act wd-home" ${wdBrowseAttr(mode, w.home.buttonId, w.home.path)} title="${text(tr('workdir.rootTitle', { path: w.home.path }))}">${icons.icon.home ?? ''}<span>${text(tr('workdir.root'))}</span></button>`
    : '';
  const refreshLabel = tr('common.refresh');
  const refreshBtn =
    mode.kind === 'msg'
      ? w.refreshId
        ? `<button type="button" class="wd-act wd-refresh" data-msg="${mode.msg}" data-btn="${text(w.refreshId)}" title="${text(refreshLabel)}" aria-label="${text(refreshLabel)}">${icons.icon.refresh ?? ''}</button>`
        : ''
      : `<button type="button" class="wd-act wd-refresh" data-wd-refresh="${text(w.browsing)}" title="${text(refreshLabel)}" aria-label="${text(refreshLabel)}">${icons.icon.refresh ?? ''}</button>`;
  const mkdirBtn = mode.kind === 'field' ? '' : mkdirButton(icons);
  const sc = w.selectCurrent;
  const pickBtn =
    `<button type="button" class="wd-choose wd-pick-bar${sc.current ? ' on' : ''}" ${wdPickAttr(mode, sc.buttonId, sc.path)} title="${text(tr('workdir.chooseTitle', { path: sc.path }))}">` +
    `${icons.icon.check ?? ''}<span>${text(tr('workdir.choose'))}</span></button>`;
  return `<div class="wd-bar"><div class="wd-acts">${upBtn}${homeBtn}${refreshBtn}${mkdirBtn}</div><nav class="wd-crumbs" aria-label="Path">${crumbs}</nav>${pickBtn}</div>`;
}

function mkdirButton(icons: IconSet): string {
  const label = text(tr('workdir.newFolder'));
  return `<button type="button" class="wd-act wd-mkdir-toggle" data-wd-mkdir-toggle="1" title="${label}" aria-label="${label}" aria-expanded="false">${icons.icon.folderPlus ?? icons.icon.plus ?? ''}</button>`;
}

function workdirMkdirBar(icons: IconSet): string {
  const ph = tr('workdir.newFolderPlaceholder');
  return (
    '<div class="wd-mkdir" hidden>' +
    '<div class="wd-mkdir-row">' +
    `<span class="wd-mkdir-ic" aria-hidden="true">${icons.icon.folderPlus ?? icons.icon.folder ?? ''}</span>` +
    `<input type="text" class="wd-mkdir-input" placeholder="${text(ph)}" aria-label="${text(ph)}" autocomplete="off" spellcheck="false" maxlength="255">` +
    `<button type="button" class="wd-act wd-mkdir-submit" data-wd-mkdir-submit="1">${text(tr('workdir.create'))}</button>` +
    `<button type="button" class="wd-act wd-mkdir-cancel" data-wd-mkdir-cancel="1">${text(tr('common.cancel'))}</button>` +
    '</div>' +
    '<div class="wd-mkdir-err" role="alert" hidden></div>' +
    '</div>'
  );
}

function workdirEntriesBody(
  entries: readonly WorkdirEntry[],
  mode: WorkdirPickerMode,
  icons: IconSet,
  byUse: boolean,
): string {
  const filterHtml =
    entries.length >= 6
      ? `<div class="wd-filter">${icons.icon.search ?? ''}<input type="search" class="wd-q" placeholder="${text(tr('workdir.filterPlaceholder'))}" aria-label="${text(tr('workdir.filterPlaceholder'))}" autocomplete="off" spellcheck="false"></div>`
      : '';
  if (!entries.length) return filterHtml + `<div class="wd-empty">${text(tr('workdir.empty'))}</div>`;
  // By name, re-sorted here rather than by the daemon (whose order IM menus keep): the index bar
  // (index-bars.ts, mounted on .wd-list-wrap) files a Han name under its pinyin initial, and its
  // keys follow list order. A most-used order is kept as ranked, and gets no bar.
  const ordered = byUse ? entries : [...entries].sort((a, b) => compareIndexLabels(a.name, b.name));
  let rows = '';
  for (const entry of ordered) rows += workdirEntryRow(entry, mode, icons);
  const list = `<div class="wd-list">${rows}<div class="wd-empty wd-filter-empty" hidden>${text(tr('workdir.noMatch'))}</div></div>`;
  return filterHtml + (byUse ? list : `<div class="wd-list-wrap">${list}</div>`);
}

function workdirHead(w: WorkdirScreen, icons: IconSet, mode: WorkdirPickerMode): string {
  if (mode.kind === 'field') return '';
  const hostPill = w.host ? `<span class="wd-meta">${text(w.host)}</span>` : '';
  const isLaunch = mode.kind === 'launch';
  const folded = Boolean(isLaunch && mode.folded);
  const selectedPath = (isLaunch && mode.selectedPath) || w.current || w.browsing;
  const changeBtn = isLaunch ? changeButton(!folded) : '';
  const selectedRow = isLaunch
    ? `<div class="wd-selected"${folded ? '' : ' hidden'}><code class="wd-path" title="${text(selectedPath)}">${text(selectedPath)}</code></div>`
    : '';
  return (
    `<div class="wd-head"><div class="wd-title-row"><span class="wd-title">${icons.icon.folder ?? ''}<span>${text(tr('workdir.title'))}</span></span>` +
    `<span class="wd-head-right"><span class="wd-badges"><span class="wd-meta">${text(w.agentId)}</span>${hostPill}</span>${changeBtn}</span></div>` +
    `<div class="wd-hint"${folded ? ' hidden' : ''}>${text(tr('workdir.hint'))}</div>${selectedRow}</div>`
  );
}

function changeButton(hidden: boolean): string {
  return `<button type="button" class="launch-choice-change wd-change" data-launch-unfold="workdir"${hidden ? ' hidden' : ''}>${text(tr('chat.launchChange'))}</button>`;
}

export function workdirPickerHtml(w: WorkdirScreen, icons: IconSet, mode: WorkdirPickerMode): string {
  const folded = Boolean(mode.kind === 'launch' && mode.folded);
  return (
    `<div class="wd-picker${folded ? ' folded' : ''}" data-browsing="${text(w.browsing)}" data-wd-agent="${text(w.agentId)}" data-wd-mode="${mode.kind}">` +
    workdirHead(w, icons, mode) +
    `<div class="wd-body"${folded ? ' hidden' : ''}>` +
    workdirActionsBar(w, mode, icons) +
    (mode.kind === 'field' ? '' : workdirMkdirBar(icons)) +
    (w.error ? `<div class="wd-err" role="alert">${text(w.error)}</div>` : '') +
    workdirEntriesBody(w.entries ?? [], mode, icons, w.order === 'frecency') +
    (w.truncated > 0 ? `<div class="wd-more">${text(tr('workdir.truncated', { count: w.truncated }))}</div>` : '') +
    '</div></div>'
  );
}

/** A field whose folder is chosen: one line, and the way back to the folders. */
export function workdirChosenHtml(path: string, icons: IconSet): string {
  return (
    '<div class="wd-picker folded" data-wd-mode="field"><div class="wd-head"><div class="wd-title-row">' +
    `<span class="wd-title">${icons.icon.folder ?? ''}<code class="wd-path">${text(path)}</code></span>${changeButton(false)}` +
    '</div></div></div>'
  );
}

/** A field with no folder to show yet: on its way, or why there is none and a way to ask again. */
export function workdirPendingHtml(error: string | undefined, icons: IconSet): string {
  const label = text(tr('common.refresh'));
  return (
    '<div class="wd-picker" data-wd-mode="field"><div class="wd-body">' +
    (error === undefined
      ? `<div class="wd-empty" role="status">${text(tr('common.loading'))}</div>`
      : `<div class="wd-bar"><button type="button" class="wd-act wd-refresh" data-wd-refresh="" title="${label}" aria-label="${label}">${icons.icon.refresh ?? ''}</button></div>` +
        `<div class="wd-err" role="alert">${text(error)}</div>`) +
    '</div></div>'
  );
}

/** A listing says which folder is current for whom it was listed; this is the same one with `cwd` current. */
export function withCurrentWorkdir(screen: WorkdirScreen, cwd: string): WorkdirScreen {
  return {
    ...screen,
    current: cwd,
    selectCurrent: { ...screen.selectCurrent, current: screen.selectCurrent.path === cwd },
    entries: (screen.entries ?? []).map((e) => ({ ...e, current: e.path === cwd })),
  };
}
