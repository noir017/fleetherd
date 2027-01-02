export const WEBVIEW_UI_VERSION = 1 as const;
export const WEBVIEW_UI_GLOBAL = '__FLEETHERD_UI__' as const;

export interface UiDisposable {
  dispose(): void;
}

/** Opaque template value returned by `ui.html\`...\`` or `ui.nothing`. */
export type UiTemplate = unknown;
export type UiIconInput = string | UiTemplate;

export type UiActionVariant = 'primary' | 'secondary' | 'ghost' | 'danger';

export interface UiActionItem {
  readonly id: string;
  readonly label?: string;
  readonly icon?: UiIconInput;
  readonly variant?: UiActionVariant;
  readonly title?: string;
  readonly ariaLabel?: string;
  readonly badge?: number | string | null;
  readonly active?: boolean;
  readonly disabled?: boolean;
  readonly onClick?: (ev: MouseEvent) => void;
}

export interface UiActionBarOptions {
  readonly items: readonly UiActionItem[];
  readonly compact?: boolean;
  readonly ariaLabel?: string;
  readonly className?: string;
  readonly onAction?: (id: string, ev: MouseEvent) => void;
}

export interface UiActionBarController extends UiDisposable {
  readonly el: HTMLElement;
  update(items: readonly UiActionItem[]): void;
  setDisabled(id: string, disabled: boolean): void;
  setActive(id: string, active: boolean): void;
}

export type UiBadgeTone = 'accent' | 'neutral' | 'ok' | 'warn' | 'err';
export type UiStatusTone = 'ok' | 'live' | 'warn' | 'err' | 'idle';

export interface UiBadgeOptions {
  readonly count?: number | string | null;
  readonly tone?: UiBadgeTone;
  readonly max?: number;
  readonly dot?: boolean;
  readonly title?: string;
  readonly ariaLabel?: string;
  readonly className?: string;
}

export interface UiTagOptions {
  readonly label: string;
  readonly tone?: UiBadgeTone;
  readonly icon?: UiIconInput;
  readonly title?: string;
  readonly className?: string;
}

export interface UiStatusDotOptions {
  readonly status: UiStatusTone;
  readonly label?: string;
  readonly pulsing?: boolean;
  readonly className?: string;
}

export interface UiDialogOptions {
  readonly title: string;
  readonly body: UiTemplate | string;
  readonly confirmLabel?: string;
  readonly cancelLabel?: string;
  readonly loadingLabel?: string;
  readonly showCancel?: boolean;
  readonly showFoot?: boolean;
  readonly danger?: boolean;
  readonly closeOnBackdrop?: boolean;
  readonly closeOnEscape?: boolean;
  readonly closeIcon?: UiIconInput;
  readonly className?: string;
  readonly mayClose?: () => boolean;
  readonly onConfirm?: () => void | boolean | Promise<void | boolean>;
  readonly onCancel?: () => void;
  readonly onClose?: (confirmed: boolean) => void;
}

export type UiConfirmDialogOptions = Omit<UiDialogOptions, 'onClose'>;

export interface UiDialogController extends UiDisposable {
  readonly el: HTMLElement;
  isOpen(): boolean;
  setLoading(loading: boolean): void;
  setError(msg: string | null): void;
  close(confirmed?: boolean): void;
}

export interface UiDropdownItem {
  readonly value: string;
  readonly label: string;
  readonly detail?: string;
  readonly title?: string;
  readonly disabled?: boolean;
}

export interface UiFilterBarOption {
  readonly value: string;
  readonly label: string;
  readonly short?: string;
  readonly icon?: UiIconInput;
  readonly count?: number;
}

export interface UiFilterBarGroup {
  readonly id: string;
  readonly label: string;
  readonly pinned?: boolean;
  readonly options: readonly UiFilterBarOption[];
}

export interface UiFilterBarSortOption {
  readonly value: string;
  readonly label: string;
}

export interface UiFilterBarState {
  readonly q: string;
  readonly sel: Readonly<Record<string, readonly string[] | undefined>>;
  readonly sort: string;
  readonly dir: 'asc' | 'desc' | '';
  readonly groupBy?: string;
  readonly open: boolean;
}

export interface UiFilterBarOptions {
  readonly key: string;
  readonly placeholder?: string;
  readonly groups?: readonly UiFilterBarGroup[];
  readonly sort?: {
    readonly value?: string;
    readonly dir?: 'asc' | 'desc';
    readonly options: readonly UiFilterBarSortOption[];
  } | null;
  readonly groupBy?: {
    readonly label: string;
    readonly value?: string;
    readonly options: readonly UiFilterBarSortOption[];
  } | null;
  readonly storage?: { getItem(key: string): string | null; setItem(key: string, value: string): void } | null;
  readonly onChange?: (state: UiFilterBarState) => void;
  readonly onPersist?: (state: UiFilterBarState) => void;
  readonly className?: string;
}

export interface UiFilterBarController extends UiDisposable {
  readonly el: HTMLElement;
  state(): UiFilterBarState;
  active(): boolean;
  setGroups(groups: readonly UiFilterBarGroup[] | null): void;
  setCounts(shown: number, total: number): void;
  clear(): void;
  refreshI18n(
    placeholder?: string,
    sortOptions?: readonly UiFilterBarSortOption[] | Readonly<Record<string, string>>,
    groupBy?: { label?: string; options?: readonly UiFilterBarSortOption[] | Readonly<Record<string, string>> },
  ): void;
}

export interface UiFieldRowOptions {
  readonly id?: string;
  readonly label: string;
  readonly hint?: string;
  readonly error?: string | null;
  readonly warning?: string | null;
  readonly inline?: boolean;
  readonly control: UiTemplate;
  readonly required?: boolean;
  readonly className?: string;
}

export interface UiTextInputOptions {
  readonly id?: string;
  readonly name?: string;
  readonly value: string;
  readonly type?: 'text' | 'password' | 'search' | 'url' | 'number';
  readonly placeholder?: string;
  readonly disabled?: boolean;
  readonly readonly?: boolean;
  readonly required?: boolean;
  readonly mono?: boolean;
  readonly ariaLabel?: string;
  readonly className?: string;
  readonly onInput?: (value: string, ev: Event) => void;
  readonly onChange?: (value: string, ev: Event) => void;
}

export interface UiSelectOption {
  readonly value: string;
  readonly label: string;
  readonly detail?: string;
  readonly disabled?: boolean;
}

export interface UiSelectOptions {
  readonly id?: string;
  readonly name?: string;
  readonly value: string;
  readonly options: readonly UiSelectOption[];
  readonly disabled?: boolean;
  readonly ariaLabel?: string;
  readonly className?: string;
  readonly onChange: (value: string, ev: Event) => void;
}

export interface UiSwitchOptions {
  readonly id?: string;
  readonly checked: boolean;
  readonly label?: string;
  readonly disabled?: boolean;
  readonly ariaLabel?: string;
  readonly className?: string;
  readonly onChange: (checked: boolean) => void;
}

export interface UiRadioOption {
  readonly value: string;
  readonly label: string;
  readonly hint?: string;
  readonly description?: string;
  readonly tone?: 'warn' | 'err';
  readonly disabled?: boolean;
}

export interface UiRadioGroupOptions {
  readonly name?: string;
  readonly ariaLabel?: string;
  readonly className?: string;
  readonly value: string;
  readonly options: readonly UiRadioOption[];
  readonly disabled?: boolean;
  readonly onChange: (value: string) => void;
}

export interface UiSegmentedOption {
  readonly value: string;
  readonly label: string;
  readonly icon?: UiIconInput;
  readonly badge?: number | string | null;
  readonly title?: string;
  readonly disabled?: boolean;
}

export interface UiSegmentedFieldOptions {
  readonly value: string;
  readonly options: readonly UiSegmentedOption[];
  readonly ariaLabel?: string;
  readonly className?: string;
  readonly onChange: (value: string) => void;
}

export interface UiGroupedListItem {
  readonly id: string;
  readonly label: string;
  readonly subtitle?: string;
  readonly detail?: string;
  readonly value?: string;
  readonly icon?: UiIconInput;
  readonly trailing?: UiTemplate;
  readonly chevron?: boolean;
  readonly dialog?: boolean;
  readonly note?: { readonly tone: 'warn' | 'err' | 'info' | 'ok'; readonly text: string };
  readonly disabled?: boolean;
  readonly danger?: boolean;
  readonly link?: boolean;
  readonly className?: string;
  readonly onClick?: () => void;
}

export interface UiGroupedListOptions {
  readonly header?: string;
  readonly footer?: string;
  readonly className?: string;
  readonly items: readonly UiGroupedListItem[];
}

export interface UiListItem<T = unknown> {
  readonly id: string;
  readonly label: string;
  readonly meta?: string | UiTemplate;
  readonly leading?: UiTemplate;
  readonly trailing?: string | UiTemplate;
  readonly indent?: number;
  readonly disabled?: boolean;
  readonly hasMenu?: boolean;
  readonly menuTitle?: string;
  readonly className?: string;
  readonly data?: T;
}

export interface UiListGroup<T = unknown> {
  readonly id: string;
  readonly label?: string;
  readonly items: readonly UiListItem<T>[];
}

export interface UiListOptions<T = unknown> {
  readonly groups: readonly UiListGroup<T>[];
  readonly selectedId?: string | null;
  readonly multiSelect?: boolean;
  readonly selectedIds?: ReadonlySet<string>;
  readonly ariaLabel?: string;
  readonly menuIcon?: UiIconInput;
  readonly empty?: UiEmptyStateOptions | UiTemplate;
  readonly className?: string;
  readonly framed?: boolean;
  readonly renderItem?: (item: UiListItem<T>, selected: boolean) => UiTemplate;
  readonly onSelect?: (item: UiListItem<T>, ev?: Event) => void;
  readonly onActivate?: (item: UiListItem<T>, ev?: Event) => void;
  readonly onItemMenu?: (item: UiListItem<T>, anchor: HTMLElement, ev: Event) => void;
}

export interface UiListController<T = unknown> extends UiDisposable {
  readonly el: HTMLElement;
  setGroups(groups: readonly UiListGroup<T>[]): void;
  setSelected(id: string | null): void;
}

export type UiMenuEntry =
  | {
      readonly kind?: 'item';
      readonly id: string;
      readonly label: string;
      readonly icon?: UiIconInput;
      readonly shortcut?: string;
      readonly title?: string;
      readonly disabled?: boolean;
      readonly danger?: boolean;
      readonly checked?: boolean;
      readonly onSelect?: () => void;
    }
  | { readonly kind: 'separator' }
  | { readonly kind: 'header'; readonly label: string };

export type UiMenuAnchor = HTMLElement | { readonly x: number; readonly y: number };

export interface UiMenuOptions {
  readonly align?: 'start' | 'end';
  readonly className?: string;
  readonly onClose?: () => void;
}

export interface UiMenuController extends UiDisposable {
  readonly el: HTMLElement;
  isOpen(): boolean;
  open(anchor: UiMenuAnchor, items: readonly UiMenuEntry[], onSelect?: (id: string) => void): void;
  close(focusBack?: boolean): void;
}

export type UiNoticeTone = 'info' | 'ok' | 'warn' | 'err';

export interface UiNoticeOptions {
  readonly tone?: UiNoticeTone;
  readonly title?: string;
  readonly message: string | UiTemplate;
  readonly icon?: UiIconInput;
  readonly dismissible?: boolean;
  readonly dismissLabel?: string;
  readonly onDismiss?: () => void;
  readonly actions?: UiTemplate;
  readonly role?: 'status' | 'alert';
  readonly className?: string;
}

export interface UiNoticeController extends UiDisposable {
  readonly el: HTMLElement;
  update(opts: UiNoticeOptions): void;
  dismiss(): void;
}

export interface UiEmptyStateOptions {
  readonly icon?: UiIconInput;
  readonly title: string;
  readonly description?: string;
  readonly action?: {
    readonly label: string;
    readonly variant?: 'primary' | 'secondary';
    readonly onClick: () => void;
  };
  readonly className?: string;
}

export interface UiEmptyStateController extends UiDisposable {
  readonly el: HTMLElement;
  update(opts: UiEmptyStateOptions): void;
}

export interface UiToastOptions {
  readonly tone?: UiNoticeTone;
  readonly durationMs?: number;
  readonly className?: string;
  readonly container?: HTMLElement;
}

export interface UiToastController extends UiDisposable {
  readonly el: HTMLElement;
  dismiss(): void;
}

export interface UiQuickPickItem<T = unknown> {
  readonly id: string;
  readonly label: string;
  readonly detail?: string;
  readonly icon?: UiIconInput;
  readonly data?: T;
}

export interface UiQuickPickOptions<T = unknown> {
  readonly placeholder?: string;
  readonly items: readonly UiQuickPickItem<T>[];
  readonly onSelect: (item: UiQuickPickItem<T>) => void;
  readonly onClose?: () => void;
}

export interface UiQuickPickController extends UiDisposable {
  readonly el: HTMLElement;
  close(): void;
}

export interface UiBottomSheetAction {
  readonly id: string;
  readonly label: string;
  readonly detail?: string;
  readonly icon?: UiIconInput;
  readonly selected?: boolean;
  readonly danger?: boolean;
  readonly disabled?: boolean;
  readonly onSelect?: () => void;
}

export interface UiBottomSheetOptions {
  readonly title?: string;
  readonly subtitle?: string;
  readonly body?: UiTemplate;
  readonly actions?: readonly UiBottomSheetAction[];
  readonly cancelLabel?: string;
  readonly showCancel?: boolean;
  readonly closeOnBackdrop?: boolean;
  readonly closeOnEscape?: boolean;
  readonly className?: string;
  readonly onSelect?: (id: string, action: UiBottomSheetAction) => void;
  readonly mayClose?: () => boolean;
  readonly onClose?: () => void;
}

export interface UiBottomSheetController extends UiDisposable {
  readonly el: HTMLElement;
  close(): void;
}

export interface UiTabItem {
  readonly id: string;
  readonly label: string;
  readonly icon?: UiIconInput;
  readonly badge?: number;
  readonly closable?: boolean;
  readonly disabled?: boolean;
}

export interface UiTabsOptions {
  readonly items: readonly UiTabItem[];
  readonly activeId: string;
  readonly ariaLabel?: string;
  readonly onSelect: (id: string) => void;
  readonly onClose?: (id: string) => void;
}

export interface UiTabsController extends UiDisposable {
  readonly el: HTMLElement;
  setActive(id: string): void;
  getActive(): string;
  update(next: Partial<Pick<UiTabsOptions, 'items' | 'activeId'>>): void;
}

export interface UiSegmentedOptions {
  readonly options: readonly UiSegmentedOption[];
  readonly value: string;
  readonly kind?: 'nav' | 'value';
  readonly ariaLabel?: string;
  readonly className?: string;
  readonly onChange: (value: string) => void;
}

export interface UiSegmentedController extends UiDisposable {
  readonly el: HTMLElement;
  setValue(id: string): void;
}

export interface UiTreeNode<T = unknown> {
  readonly id: string;
  readonly label: string;
  readonly icon?: UiIconInput;
  readonly children?: readonly UiTreeNode<T>[];
  readonly hasChildren?: boolean;
  readonly disabled?: boolean;
  readonly className?: string;
  readonly data?: T;
}

export interface UiTreeOptions<T = unknown> {
  readonly nodes: readonly UiTreeNode<T>[];
  readonly expandedIds?: Iterable<string>;
  readonly selectedId?: string | null;
  readonly indentPx?: number;
  readonly ariaLabel?: string;
  readonly onSelect?: (node: UiTreeNode<T>) => void;
  readonly onActivate?: (node: UiTreeNode<T>) => void;
  readonly onToggle?: (node: UiTreeNode<T>, expanded: boolean) => void;
}

export interface UiTreeController<T = unknown> extends UiDisposable {
  readonly el: HTMLElement;
  setNodes(nodes: readonly UiTreeNode<T>[]): void;
  setExpanded(id: string, expanded: boolean): void;
  toggle(id: string): void;
  expandAll(): void;
  collapseAll(): void;
  setSelected(id: string | null): void;
}

export interface UiSplitterOptions {
  readonly orientation?: 'horizontal' | 'vertical';
  readonly ariaLabel?: string;
  readonly onDrag?: (deltaPx: number, totalDeltaPx: number) => void;
  readonly onReset?: () => void;
}

export interface UiSplitterController extends UiDisposable {
  readonly el: HTMLElement;
  setAriaValue(now: number, min?: number, max?: number): void;
}

export interface FleetherdUI {
  readonly version: number;
  readonly html: (strings: TemplateStringsArray, ...values: unknown[]) => UiTemplate;
  readonly nothing: UiTemplate;
  readonly render: (value: UiTemplate, container: HTMLElement | DocumentFragment) => unknown;
  readonly icon: (name: string, extra?: string) => string;
  readonly iconNames: readonly string[];
  readonly getLocale: () => string;
  /** The page owns its language: this answers the language in effect and changes nothing. */
  readonly setLocale: (locale: string) => string;
  readonly onLocaleChange: (cb: (locale: string) => void) => () => void;

  readonly createActionBar: (opts: UiActionBarOptions, doc?: Document) => UiActionBarController;
  readonly renderActionBar: (opts: UiActionBarOptions) => UiTemplate;
  readonly formatBadgeCount: (count: number, max?: number) => string;
  readonly mountBadge: (container: HTMLElement, opts: UiBadgeOptions) => void;
  readonly mountStatusDot: (container: HTMLElement, opts: UiStatusDotOptions) => void;
  readonly mountTag: (container: HTMLElement, opts: UiTagOptions) => void;
  readonly renderBadge: (opts: UiBadgeOptions) => UiTemplate;
  readonly renderStatusDot: (opts: UiStatusDotOptions) => UiTemplate;
  readonly renderTag: (opts: UiTagOptions) => UiTemplate;

  readonly isDialogOpen: (doc?: Document) => boolean;
  readonly openDialog: (opts: UiDialogOptions) => UiDialogController;
  readonly openConfirmDialog: (opts: UiConfirmDialogOptions) => Promise<boolean>;

  readonly COMBOBOX_TAG: string;
  readonly DROPDOWN_TAG: string;

  readonly createFilterBar: (opts: UiFilterBarOptions) => UiFilterBarController;
  readonly renderFieldRow: (opts: UiFieldRowOptions) => UiTemplate;
  readonly renderGroupedList: (opts: UiGroupedListOptions) => UiTemplate;
  readonly renderRadioGroup: (opts: UiRadioGroupOptions) => UiTemplate;
  readonly renderSegmentedField: (opts: UiSegmentedFieldOptions) => UiTemplate;
  readonly renderSelect: (opts: UiSelectOptions) => UiTemplate;
  readonly renderSwitch: (opts: UiSwitchOptions) => UiTemplate;
  readonly renderTextInput: (opts: UiTextInputOptions) => UiTemplate;

  readonly createList: <T = unknown>(opts: UiListOptions<T>, doc?: Document) => UiListController<T>;
  readonly createMenu: (opts?: UiMenuOptions) => UiMenuController;
  readonly createEmptyState: (opts: UiEmptyStateOptions, doc?: Document) => UiEmptyStateController;
  readonly createNotice: (opts: UiNoticeOptions, doc?: Document) => UiNoticeController;
  readonly renderEmptyState: (opts: UiEmptyStateOptions) => UiTemplate;
  readonly renderNotice: (opts: UiNoticeOptions) => UiTemplate;
  readonly showToast: (message: string, opts?: UiToastOptions) => UiToastController;

  readonly openQuickPick: <T = unknown>(opts: UiQuickPickOptions<T>) => UiQuickPickController;
  readonly openBottomSheet: (opts: UiBottomSheetOptions) => UiBottomSheetController;
  readonly createSplitter: (opts?: UiSplitterOptions, doc?: Document) => UiSplitterController;
  readonly createSegmented: (opts: UiSegmentedOptions, doc?: Document) => UiSegmentedController;
  readonly createTabs: (opts: UiTabsOptions, doc?: Document) => UiTabsController;
  readonly renderSegmented: (opts: UiSegmentedOptions) => UiTemplate;
  readonly renderTabs: (opts: UiTabsOptions) => UiTemplate;
  readonly createTree: <T = unknown>(opts: UiTreeOptions<T>, doc?: Document) => UiTreeController<T>;
}

/** The page's WebUI component runtime, which the gateway puts on the page before it loads a view, or `null`. */
export function getUI(scope?: object): FleetherdUI | null {
  const host = (scope ?? globalThis) as Record<string, unknown>;
  const candidate = host[WEBVIEW_UI_GLOBAL];
  if (!candidate || typeof candidate !== 'object') return null;
  const version = (candidate as { version?: unknown }).version;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) return null;
  return candidate as FleetherdUI;
}

/** The page's WebUI component runtime, or throw if it is missing or older than `minVersion`. */
export function requireUI(minVersion: number = WEBVIEW_UI_VERSION, scope?: object): FleetherdUI {
  const ui = getUI(scope);
  if (!ui) {
    throw new Error('Gateway WebUI components are not on this page: views run inside the fleetherd web UI.');
  }
  if (ui.version < minVersion) {
    throw new Error(
      `Gateway WebUI component version v${ui.version} is older than required v${minVersion}. Please upgrade the gateway.`
    );
  }
  return ui;
}
