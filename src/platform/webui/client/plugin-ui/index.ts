import { ICON_NAMES, icon as renderSvgIcon, type IconName } from '../../icons.js';
import { html, nothing, render } from '../base/html.js';
import {
  COMBOBOX_TAG,
  DROPDOWN_TAG,
  EmptyState,
  compareIndexLabels,
  computeMenuPosition,
  createActionBar,
  createEmptyState,
  createFilterBar,
  createIndexBar,
  createList,
  createMenu,
  createNotice,
  createSegmented,
  createSplitter,
  createTabs,
  createTree,
  defineDropdownElements,
  filterSuggestions,
  formatBadgeCount,
  fuzzyMatch,
  indexKeyOf,
  isDialogOpen,
  listboxPopup,
  mountBadge,
  mountStatusDot,
  mountTag,
  openBottomSheet,
  openConfirmDialog,
  openDialog,
  openQuickPick,
  placeListbox,
  renderActionBar,
  renderBadge,
  renderEmptyState,
  renderFieldRow,
  renderGroupedList,
  renderNotice,
  renderRadioGroup,
  renderSegmented,
  renderSegmentedField,
  renderSelect,
  renderStatusDot,
  renderSwitch,
  renderTabs,
  renderTag,
  renderTextInput,
  scrollToIndexTarget,
  showToast,
  type BottomSheetOptions,
  type DialogOptions,
  type FilterBarOptions,
  type MenuOptions,
  type QuickPickOptions,
  type ToastOptions,
} from '../components/index.js';
import { getLocale, matchLocale, onLocaleChange, setLocale as setI18nLocale, type Locale } from '../i18n/index.js';
import { OverlayManager } from '../services/overlays.js';

export const PLUGIN_UI_VERSION = 1 as const;

const ICON_SET = new Set<string>(ICON_NAMES);

function safeIcon(name: string, extra?: string): string {
  if (!ICON_SET.has(name)) return '';
  return renderSvgIcon(name as IconName, extra);
}

export interface PluginUiRuntime {
  readonly version: typeof PLUGIN_UI_VERSION;
  readonly html: typeof html;
  readonly nothing: typeof nothing;
  readonly render: typeof render;
  readonly overlays: OverlayManager;
  readonly icon: (name: string, extra?: string) => string;
  readonly iconNames: readonly IconName[];
  readonly getLocale: () => Locale;
  readonly setLocale: (locale: string) => Locale;
  readonly onLocaleChange: typeof onLocaleChange;

  readonly createActionBar: typeof createActionBar;
  readonly renderActionBar: typeof renderActionBar;
  readonly formatBadgeCount: typeof formatBadgeCount;
  readonly mountBadge: typeof mountBadge;
  readonly mountStatusDot: typeof mountStatusDot;
  readonly mountTag: typeof mountTag;
  readonly renderBadge: typeof renderBadge;
  readonly renderStatusDot: typeof renderStatusDot;
  readonly renderTag: typeof renderTag;

  readonly isDialogOpen: typeof isDialogOpen;
  readonly openDialog: (opts: DialogOptions) => ReturnType<typeof openDialog>;
  readonly openConfirmDialog: (opts: Parameters<typeof openConfirmDialog>[0]) => ReturnType<typeof openConfirmDialog>;

  readonly COMBOBOX_TAG: typeof COMBOBOX_TAG;
  readonly DROPDOWN_TAG: typeof DROPDOWN_TAG;
  readonly defineDropdownElements: typeof defineDropdownElements;
  readonly filterSuggestions: typeof filterSuggestions;
  readonly listboxPopup: typeof listboxPopup;
  readonly placeListbox: typeof placeListbox;

  readonly createFilterBar: (opts: FilterBarOptions) => ReturnType<typeof createFilterBar>;
  readonly renderFieldRow: typeof renderFieldRow;
  readonly renderGroupedList: typeof renderGroupedList;
  readonly renderRadioGroup: typeof renderRadioGroup;
  readonly renderSegmentedField: typeof renderSegmentedField;
  readonly renderSelect: typeof renderSelect;
  readonly renderSwitch: typeof renderSwitch;
  readonly renderTextInput: typeof renderTextInput;

  readonly compareIndexLabels: typeof compareIndexLabels;
  readonly createIndexBar: typeof createIndexBar;
  readonly indexKeyOf: typeof indexKeyOf;
  readonly scrollToIndexTarget: typeof scrollToIndexTarget;

  readonly createList: typeof createList;
  readonly computeMenuPosition: typeof computeMenuPosition;
  readonly createMenu: (opts?: MenuOptions) => ReturnType<typeof createMenu>;

  readonly createEmptyState: typeof createEmptyState;
  readonly createNotice: typeof createNotice;
  readonly EmptyState: typeof EmptyState;
  readonly renderEmptyState: typeof renderEmptyState;
  readonly renderNotice: typeof renderNotice;
  readonly showToast: (message: string, opts?: ToastOptions) => ReturnType<typeof showToast>;

  readonly fuzzyMatch: typeof fuzzyMatch;
  readonly openQuickPick: <T = unknown>(opts: QuickPickOptions<T>) => ReturnType<typeof openQuickPick<T>>;
  readonly openBottomSheet: (opts: BottomSheetOptions) => ReturnType<typeof openBottomSheet>;
  readonly createSplitter: typeof createSplitter;
  readonly createSegmented: typeof createSegmented;
  readonly createTabs: typeof createTabs;
  readonly renderSegmented: typeof renderSegmented;
  readonly renderTabs: typeof renderTabs;
  readonly createTree: typeof createTree;
}

export function createPluginUiRuntime(
  win: Window & typeof globalThis = window,
  doc: Document = document,
): PluginUiRuntime {
  defineDropdownElements(win);
  const overlays = new OverlayManager();
  overlays.attach(doc);

  const initialLang = doc.documentElement?.lang;
  const matched = matchLocale(initialLang);
  if (matched) setI18nLocale(matched);

  const setLocale = (locale: string): Locale => {
    const resolved = matchLocale(locale) ?? 'en';
    setI18nLocale(resolved);
    return resolved;
  };

  return Object.freeze({
    version: PLUGIN_UI_VERSION,
    html,
    nothing,
    render,
    overlays,
    icon: safeIcon,
    iconNames: Object.freeze([...ICON_NAMES]),
    getLocale,
    setLocale,
    onLocaleChange,

    createActionBar,
    renderActionBar,
    formatBadgeCount,
    mountBadge,
    mountStatusDot,
    mountTag,
    renderBadge,
    renderStatusDot,
    renderTag,

    isDialogOpen: (d?: Document) => isDialogOpen(d ?? doc),
    openDialog: (opts: DialogOptions) => openDialog({ overlays, doc, ...opts }),
    openConfirmDialog: (opts: Parameters<typeof openConfirmDialog>[0]) =>
      openConfirmDialog({ overlays, doc, ...opts }),

    COMBOBOX_TAG,
    DROPDOWN_TAG,
    defineDropdownElements,
    filterSuggestions,
    listboxPopup,
    placeListbox,

    createFilterBar: (opts: FilterBarOptions) =>
      createFilterBar({ overlays, storage: null, ...opts }, doc),

    renderFieldRow,
    renderGroupedList,
    renderRadioGroup,
    renderSegmentedField,
    renderSelect,
    renderSwitch,
    renderTextInput,

    compareIndexLabels,
    createIndexBar,
    indexKeyOf,
    scrollToIndexTarget,

    createList,
    computeMenuPosition,
    createMenu: (opts: MenuOptions = {}) => createMenu({ overlays, doc, win, ...opts }),

    createEmptyState,
    createNotice,
    EmptyState,
    renderEmptyState,
    renderNotice,
    showToast: (message: string, opts?: ToastOptions) => showToast(message, opts, doc),

    fuzzyMatch,
    openQuickPick: <T = unknown>(opts: QuickPickOptions<T>) => openQuickPick<T>({ overlays, doc, ...opts }),
    openBottomSheet: (opts: BottomSheetOptions) => openBottomSheet({ overlays, doc, ...opts }),
    createSplitter,
    createSegmented,
    createTabs,
    renderSegmented,
    renderTabs,
    createTree,
  });
}

declare global {
  interface Window {
    __FLEETHERD_UI__?: PluginUiRuntime;
  }
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  window.__FLEETHERD_UI__ = createPluginUiRuntime(window, document);
}
