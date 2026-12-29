import {
  connect,
  requireUI,
  type FleetherdUI,
  type UiListItem,
  type UiTreeNode,
  type WebviewClient,
} from 'fleetherd-webview-sdk';

interface BoardItem {
  readonly id: string;
  readonly title: string;
  readonly done: boolean;
}

type BoardMethods = {
  'board.state': { result: { items: BoardItem[]; tick: number } };
  'items.add': { params: { title: string }; result: { item: BoardItem; items: BoardItem[] } };
  'items.toggle': { params: { id: string }; result: { item: BoardItem; items: BoardItem[] } };
};

type BoardEvents = {
  'ticks.updated': { tick: number; at: string };
  'items.changed': { items: BoardItem[] };
};

const COPY = {
  en: {
    title: 'Live Task Board',
    subtitle: 'Isolated plugin view powered by gateway WebUI components',
    newItem: 'New item',
    more: 'Actions',
    settings: 'Settings',
    connectedBanner: 'Gateway UI v1 active — zero component code bundled in this plugin.',
    tickLabel: 'Backend push counter',
    tickWaiting: 'Waiting for push…',
    tickAt: (at: string) => `Last push: ${at}`,
    progressLabel: 'Completed',
    visible: 'Visible',
    hidden: 'Hidden',
    tabTasks: 'Tasks',
    tabTree: 'Tree',
    tabForm: 'Form',
    searchPlaceholder: 'Filter tasks…',
    statusGroup: 'Status',
    sortTitle: 'Title',
    sortId: 'Order',
    segAll: 'All',
    segOpen: 'Open',
    segDone: 'Done',
    done: 'Done',
    open: 'Open',
    emptyTitle: 'No matching tasks',
    emptyDesc: 'Try clearing the filter or adding a new task.',
    resetFilter: 'Reset filters',
    dialogAddTitle: 'Add task',
    dialogTitleLabel: 'Task title',
    dialogTitlePlaceholder: 'e.g. Verify mobile layout…',
    dialogConfirm: 'Add',
    dialogEmptyErr: 'Please enter a task title.',
    confirmResetTitle: 'Reset all filters?',
    confirmResetMsg: 'This clears search text and status filters.',
    sheetTitle: 'Quick actions',
    sheetSubtitle: 'Gateway bottom sheet',
    sheetAdd: 'Add sample task',
    sheetToast: 'Show toast notification',
    sheetSettings: 'Open plugin settings',
    menuSheet: 'Open bottom sheet',
    menuConfirm: 'Confirm reset filters',
    menuToggle: 'Toggle status',
    menuDetails: 'Inspect in bottom sheet',
    treeOpen: 'Open tasks',
    treeDone: 'Completed tasks',
    formTitle: 'Quick add title',
    formPriority: 'Priority',
    formPriorityLow: 'Low',
    formPriorityNormal: 'Normal',
    formPriorityHigh: 'High',
    formNotify: 'Toast on backend push',
    formNotifyHint: 'Show a toast whenever ticks.updated arrives',
    formDensity: 'List density',
    formDensityCompact: 'Compact',
    formDensityComfortable: 'Comfortable',
    formViewMode: 'Default tab',
    formSubmit: 'Create task',
    formOpenSheet: 'Open sheet',
    toastAdded: (t: string) => `Added "${t}"`,
    toastToggled: (t: string, d: boolean) => `${t}: ${d ? 'Done' : 'Open'}`,
    toastTick: (n: number) => `Push #${n} received`,
    toastReset: 'Filters cleared',
    closed: 'Connection closed.',
  },
  'zh-CN': {
    title: '实时任务看板',
    subtitle: '由网关内置 WebUI 组件驱动的隔离插件视图',
    newItem: '新建条目',
    more: '更多操作',
    settings: '插件设置',
    connectedBanner: '网关组件库 v1 已注入——本插件零打包组件代码。',
    tickLabel: '后端推送计数',
    tickWaiting: '等待后端推送…',
    tickAt: (at: string) => `最近推送：${at}`,
    progressLabel: '已完成',
    visible: '当前可见',
    hidden: '已隐藏',
    tabTasks: '任务列表',
    tabTree: '层级树',
    tabForm: '表单控件',
    searchPlaceholder: '搜索任务…',
    statusGroup: '状态',
    sortTitle: '标题',
    sortId: '序号',
    segAll: '全部',
    segOpen: '待处理',
    segDone: '已完成',
    done: '已完成',
    open: '待处理',
    emptyTitle: '没有匹配的任务',
    emptyDesc: '可以清空筛选条件，或新建一条任务。',
    resetFilter: '重置筛选',
    dialogAddTitle: '新建任务',
    dialogTitleLabel: '任务标题',
    dialogTitlePlaceholder: '例如：验证移动端布局…',
    dialogConfirm: '添加',
    dialogEmptyErr: '请输入任务标题。',
    confirmResetTitle: '确认重置筛选？',
    confirmResetMsg: '将清空搜索词与状态筛选。',
    sheetTitle: '快捷操作',
    sheetSubtitle: '网关底部弹层',
    sheetAdd: '添加示例任务',
    sheetToast: '触发轻提示 Toast',
    sheetSettings: '打开插件设置',
    menuSheet: '打开底部弹层',
    menuConfirm: '确认重置筛选',
    menuToggle: '切换完成状态',
    menuDetails: '在底部弹层查看',
    treeOpen: '待处理任务',
    treeDone: '已完成任务',
    formTitle: '快速新建标题',
    formPriority: '优先级',
    formPriorityLow: '低',
    formPriorityNormal: '普通',
    formPriorityHigh: '高',
    formNotify: '收到推送时弹出 Toast',
    formNotifyHint: '每次收到 ticks.updated 事件时提示',
    formDensity: '列表密度',
    formDensityCompact: '紧凑',
    formDensityComfortable: '舒适',
    formViewMode: '默认标签页',
    formSubmit: '创建任务',
    formOpenSheet: '打开弹层',
    toastAdded: (t: string) => `已添加「${t}」`,
    toastToggled: (t: string, d: boolean) => `${t}：${d ? '已完成' : '待处理'}`,
    toastTick: (n: number) => `收到第 #${n} 次推送`,
    toastReset: '已重置筛选',
    closed: '连接已关闭。',
  },
} as const;

type SupportedLocale = keyof typeof COPY;

function pickCopy(locale: string) {
  return locale.toLowerCase().startsWith('zh') ? COPY['zh-CN'] : COPY.en;
}

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing #${id}`);
  return node as T;
}

async function main(): Promise<void> {
  const ui: FleetherdUI = requireUI();
  const titleEl = el<HTMLElement>('title');
  const subtitleEl = el<HTMLElement>('subtitle');
  const statusDotSlot = el<HTMLElement>('status-dot-slot');
  const openBadgeSlot = el<HTMLElement>('open-badge-slot');
  const metaTagSlot = el<HTMLElement>('meta-tag-slot');
  const actionBarSlot = el<HTMLElement>('action-bar-slot');
  const noticeSlot = el<HTMLElement>('notice-slot');
  const tickLabelEl = el<HTMLElement>('tick-label');
  const tickValueEl = el<HTMLElement>('tick-value');
  const tickHintEl = el<HTMLElement>('tick-hint');
  const progressLabelEl = el<HTMLElement>('progress-label');
  const progressValueEl = el<HTMLElement>('progress-value');
  const visHintEl = el<HTMLElement>('vis-hint');
  const tabsSlot = el<HTMLElement>('tabs-slot');
  const panelTasks = el<HTMLElement>('panel-tasks');
  const panelTree = el<HTMLElement>('panel-tree');
  const panelForm = el<HTMLElement>('panel-form');
  const filterBarSlot = el<HTMLElement>('filter-bar-slot');
  const segmentedSlot = el<HTMLElement>('segmented-slot');
  const listSlot = el<HTMLElement>('list-slot');
  const treeSlot = el<HTMLElement>('tree-slot');
  const formSlot = el<HTMLElement>('form-slot');

  const notice = ui.createNotice({
    tone: 'info',
    message: COPY.en.connectedBanner,
    dismissible: true,
  });
  noticeSlot.appendChild(notice.el);

  let sdk: WebviewClient<BoardMethods, BoardEvents>;
  try {
    sdk = await connect<BoardMethods, BoardEvents>();
  } catch (err) {
    notice.update({
      tone: 'err',
      message: err instanceof Error ? err.message : String(err),
      role: 'alert',
    });
    return;
  }

  let items: BoardItem[] = [];
  let tick = 0;
  let lastTickAt = '';
  let locale: SupportedLocale = sdk.locale.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en';
  let themeName = sdk.theme.resolved;
  let visible = sdk.visible;
  let activeTab = 'tasks';
  let quickFilter: 'all' | 'open' | 'done' = 'all';

  // Form tab state
  let formTitle = '';
  let formPriority = 'normal';
  let toastOnPush = false;
  let formDensity = 'comfortable';

  ui.mountStatusDot(statusDotSlot, { status: 'live', pulsing: true, label: 'live' });
  ui.mountBadge(openBadgeSlot, { count: 0, tone: 'accent' });
  ui.mountTag(metaTagSlot, { label: `${themeName} · ${locale}`, tone: 'neutral' });

  const menu = ui.createMenu({ align: 'end' });

  const openAddDialog = (): void => {
    const c = pickCopy(locale);
    let draftTitle = '';
    const dlg = ui.openDialog({
      title: c.dialogAddTitle,
      confirmLabel: c.dialogConfirm,
      body: ui.renderFieldRow({
        id: 'dlg-task-title',
        label: c.dialogTitleLabel,
        required: true,
        control: ui.renderTextInput({
          id: 'dlg-task-title',
          value: '',
          placeholder: c.dialogTitlePlaceholder,
          onInput: (val) => {
            draftTitle = val;
          },
        }),
      }),
      onConfirm: async () => {
        const inputEl = document.getElementById('dlg-task-title') as HTMLInputElement | null;
        const trimmed = (inputEl ? inputEl.value : draftTitle).trim();
        if (!trimmed) {
          dlg.setError(c.dialogEmptyErr);
          return false;
        }
        const res = await sdk.call('items.add', { title: trimmed });
        items = res.items;
        renderAll();
        ui.showToast(c.toastAdded(trimmed), { tone: 'ok' });
        return true;
      },
    });
  };

  const openQuickSheet = (focusItem?: BoardItem): void => {
    const c = pickCopy(locale);
    ui.openBottomSheet({
      title: focusItem ? focusItem.title : c.sheetTitle,
      subtitle: focusItem ? `${focusItem.id} · ${focusItem.done ? c.done : c.open}` : c.sheetSubtitle,
      actions: focusItem
        ? [
            {
              id: 'toggle',
              label: c.menuToggle,
              icon: ui.icon(focusItem.done ? 'circle' : 'check'),
              onSelect: () => {
                void toggleItem(focusItem.id);
              },
            },
            {
              id: 'toast',
              label: c.sheetToast,
              icon: ui.icon('star'),
              onSelect: () => {
                ui.showToast(`${focusItem.title} (${focusItem.id})`, { tone: 'info' });
              },
            },
          ]
        : [
            {
              id: 'add-sample',
              label: c.sheetAdd,
              icon: ui.icon('pencil'),
              onSelect: () => {
                void sdk.call('items.add', { title: `Task #${items.length + 1}` }).then((res) => {
                  items = res.items;
                  renderAll();
                  ui.showToast(c.toastAdded(res.item.title), { tone: 'ok' });
                });
              },
            },
            {
              id: 'toast',
              label: c.sheetToast,
              icon: ui.icon('star'),
              onSelect: () => {
                ui.showToast(c.connectedBanner, { tone: 'ok' });
              },
            },
            {
              id: 'settings',
              label: c.sheetSettings,
              icon: ui.icon('gear'),
              onSelect: () => {
                sdk.openSettings();
              },
            },
          ],
    });
  };

  const resetFiltersWithConfirm = async (): Promise<void> => {
    const c = pickCopy(locale);
    const ok = await ui.openConfirmDialog({
      title: c.confirmResetTitle,
      body: c.confirmResetMsg,
    });
    if (!ok) return;
    quickFilter = 'all';
    filterBar.clear();
    renderQuickFilter();
    renderListAndTree();
    ui.showToast(c.toastReset, { tone: 'info' });
  };

  const buildActionItems = () => {
    const c = pickCopy(locale);
    return [
      {
        id: 'new',
        label: c.newItem,
        icon: ui.icon('pencil'),
        variant: 'primary' as const,
        onClick: () => openAddDialog(),
      },
      {
        id: 'more',
        label: c.more,
        icon: ui.icon('menu'),
        variant: 'secondary' as const,
        onClick: (ev: MouseEvent) => {
          const target = ev.currentTarget as HTMLElement;
          menu.open(target, [
            {
              id: 'sheet',
              label: c.menuSheet,
              icon: ui.icon('note'),
              onSelect: () => openQuickSheet(),
            },
            {
              id: 'reset',
              label: c.menuConfirm,
              icon: ui.icon('search'),
              onSelect: () => {
                void resetFiltersWithConfirm();
              },
            },
            { kind: 'separator' },
            {
              id: 'settings',
              label: c.settings,
              icon: ui.icon('gear'),
              onSelect: () => sdk.openSettings(),
            },
          ]);
        },
      },
      {
        id: 'settings',
        icon: ui.icon('gear'),
        ariaLabel: c.settings,
        title: c.settings,
        variant: 'ghost' as const,
        onClick: () => sdk.openSettings(),
      },
    ];
  };

  const actionBar = ui.createActionBar({ items: buildActionItems() });
  actionBarSlot.appendChild(actionBar.el);

  const filterBar = ui.createFilterBar({
    key: 'demo-board-filter',
    placeholder: pickCopy(locale).searchPlaceholder,
    groups: [
      {
        id: 'status',
        label: pickCopy(locale).statusGroup,
        options: [
          { value: 'open', label: pickCopy(locale).open },
          { value: 'done', label: pickCopy(locale).done },
        ],
      },
    ],
    sort: {
      value: 'id',
      options: [
        { value: 'id', label: pickCopy(locale).sortId },
        { value: 'title', label: pickCopy(locale).sortTitle },
      ],
    },
    onChange: () => {
      renderListAndTree();
    },
  });
  filterBarSlot.appendChild(filterBar.el);

  const renderQuickFilter = (): void => {
    const c = pickCopy(locale);
    ui.render(
      ui.renderSegmented({
        value: quickFilter,
        options: [
          { value: 'all', label: c.segAll },
          { value: 'open', label: c.segOpen },
          { value: 'done', label: c.segDone },
        ],
        onChange: (val) => {
          quickFilter = val as 'all' | 'open' | 'done';
          renderQuickFilter();
          renderListAndTree();
        },
      }),
      segmentedSlot,
    );
  };
  renderQuickFilter();

  const list = ui.createList<BoardItem>({
    groups: [],
    menuIcon: ui.icon('menu'),
    onActivate: (item) => {
      if (item.data) void toggleItem(item.data.id);
    },
    onItemMenu: (item, anchor) => {
      if (!item.data) return;
      const target = item.data;
      const c = pickCopy(locale);
      menu.open(anchor, [
        {
          id: 'toggle',
          label: c.menuToggle,
          icon: ui.icon(target.done ? 'circle' : 'check'),
          onSelect: () => {
            void toggleItem(target.id);
          },
        },
        {
          id: 'details',
          label: c.menuDetails,
          icon: ui.icon('eye'),
          onSelect: () => openQuickSheet(target),
        },
      ]);
    },
  });
  listSlot.appendChild(list.el);

  const tree = ui.createTree<BoardItem>({
    nodes: [],
    expandedIds: ['group-open', 'group-done'],
    onActivate: (node) => {
      if (node.data) void toggleItem(node.data.id);
    },
  });
  treeSlot.appendChild(tree.el);

  const tabs = ui.createTabs({
    activeId: activeTab,
    items: [
      { id: 'tasks', label: pickCopy(locale).tabTasks, icon: ui.icon('note') },
      { id: 'tree', label: pickCopy(locale).tabTree, icon: ui.icon('git') },
      { id: 'form', label: pickCopy(locale).tabForm, icon: ui.icon('pencil') },
    ],
    onSelect: (id) => {
      activeTab = id;
      panelTasks.hidden = id !== 'tasks';
      panelTree.hidden = id !== 'tree';
      panelForm.hidden = id !== 'form';
      renderFormPanel();
    },
  });
  tabsSlot.appendChild(tabs.el);

  const getFilteredItems = (): BoardItem[] => {
    const st = filterBar.state();
    const q = st.q.trim().toLowerCase();
    const statusSet = new Set(st.sel.status ?? []);
    const out = items.filter((item) => {
      if (quickFilter === 'open' && item.done) return false;
      if (quickFilter === 'done' && !item.done) return false;
      if (statusSet.size > 0) {
        const key = item.done ? 'done' : 'open';
        if (!statusSet.has(key)) return false;
      }
      if (q && !item.title.toLowerCase().includes(q) && !item.id.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
    const dir = st.dir === 'desc' ? -1 : 1;
    out.sort((a, b) => {
      const cmp = st.sort === 'title' ? a.title.localeCompare(b.title) : a.id.localeCompare(b.id);
      return cmp * dir;
    });
    return out;
  };

  const renderFormPanel = (): void => {
    const c = pickCopy(locale);
    const tpl = ui.html`
      <form
        class="board-form-stack"
        @submit=${(ev: Event) => {
          ev.preventDefault();
          const trimmed = formTitle.trim();
          if (!trimmed) {
            ui.showToast(c.dialogEmptyErr, { tone: 'warn' });
            return;
          }
          const tagged = formPriority === 'normal' ? trimmed : `[${formPriority}] ${trimmed}`;
          void sdk.call('items.add', { title: tagged }).then((res) => {
            formTitle = '';
            items = res.items;
            renderAll();
            ui.showToast(c.toastAdded(tagged), { tone: 'ok' });
          });
        }}
      >
        ${ui.renderFieldRow({
          id: 'form-title-input',
          label: c.formTitle,
          required: true,
          control: ui.renderTextInput({
            id: 'form-title-input',
            value: formTitle,
            placeholder: c.dialogTitlePlaceholder,
            onInput: (val) => {
              formTitle = val;
            },
          }),
        })}
        ${ui.renderFieldRow({
          id: 'form-priority-select',
          label: c.formPriority,
          control: ui.renderSelect({
            id: 'form-priority-select',
            value: formPriority,
            options: [
              { value: 'low', label: c.formPriorityLow },
              { value: 'normal', label: c.formPriorityNormal },
              { value: 'high', label: c.formPriorityHigh },
            ],
            onChange: (val) => {
              formPriority = val;
              renderFormPanel();
            },
          }),
        })}
        ${ui.renderFieldRow({
          id: 'form-notify-switch',
          label: c.formNotify,
          hint: c.formNotifyHint,
          inline: true,
          control: ui.renderSwitch({
            id: 'form-notify-switch',
            checked: toastOnPush,
            onChange: (checked) => {
              toastOnPush = checked;
              renderFormPanel();
            },
          }),
        })}
        ${ui.renderFieldRow({
          label: c.formDensity,
          control: ui.renderRadioGroup({
            name: 'density',
            value: formDensity,
            options: [
              { value: 'compact', label: c.formDensityCompact },
              { value: 'comfortable', label: c.formDensityComfortable },
            ],
            onChange: (val) => {
              formDensity = val;
              renderFormPanel();
            },
          }),
        })}
        ${ui.renderFieldRow({
          label: c.formViewMode,
          control: ui.renderSegmentedField({
            value: activeTab,
            options: [
              { value: 'tasks', label: c.tabTasks },
              { value: 'tree', label: c.tabTree },
              { value: 'form', label: c.tabForm },
            ],
            onChange: (val) => {
              tabs.setActive(val);
              activeTab = val;
              panelTasks.hidden = val !== 'tasks';
              panelTree.hidden = val !== 'tree';
              panelForm.hidden = val !== 'form';
            },
          }),
        })}
        <div class="board-form-actions">
          <button type="submit" class="fh-btn fh-btn--primary">${c.formSubmit}</button>
          <button type="button" class="fh-btn fh-btn--secondary" @click=${() => openQuickSheet()}>
            ${c.formOpenSheet}
          </button>
        </div>
      </form>
    `;
    ui.render(tpl, formSlot);
  };

  const renderListAndTree = (): void => {
    const c = pickCopy(locale);
    const doneCount = items.filter((item) => item.done).length;
    const openCount = items.length - doneCount;
    progressValueEl.textContent = `${doneCount} / ${items.length}`;
    ui.mountBadge(openBadgeSlot, { count: openCount, tone: openCount > 0 ? 'accent' : 'ok' });

    const filtered = getFilteredItems();
    filterBar.setCounts(filtered.length, items.length);

    const listItems: UiListItem<BoardItem>[] = filtered.map((item) => ({
      id: item.id,
      label: item.title,
      meta: item.id,
      leading: ui.html`<span class="fh-icon">${ui.renderStatusDot({ status: item.done ? 'ok' : 'idle' })}</span>`,
      trailing: ui.renderTag({
        label: item.done ? c.done : c.open,
        tone: item.done ? 'ok' : 'neutral',
      }),
      hasMenu: true,
      data: item,
    }));

    list.setGroups(listItems.length > 0 ? [{ id: 'all', items: listItems }] : []);
    if (listItems.length === 0) {
      const empty = ui.createEmptyState({
        icon: ui.icon('search'),
        title: c.emptyTitle,
        description: c.emptyDesc,
        action: {
          label: c.resetFilter,
          variant: 'secondary',
          onClick: () => {
            quickFilter = 'all';
            filterBar.clear();
            renderQuickFilter();
            renderListAndTree();
          },
        },
      });
      listSlot.textContent = '';
      listSlot.appendChild(empty.el);
    } else if (!listSlot.contains(list.el)) {
      listSlot.textContent = '';
      listSlot.appendChild(list.el);
    }

    const openNodes: UiTreeNode<BoardItem>[] = items
      .filter((i) => !i.done)
      .map((i) => ({ id: i.id, label: i.title, icon: ui.icon('circle'), data: i }));
    const doneNodes: UiTreeNode<BoardItem>[] = items
      .filter((i) => i.done)
      .map((i) => ({ id: i.id, label: i.title, icon: ui.icon('done'), data: i }));
    tree.setNodes([
      { id: 'group-open', label: `${c.treeOpen} (${openNodes.length})`, icon: ui.icon('git'), children: openNodes },
      { id: 'group-done', label: `${c.treeDone} (${doneNodes.length})`, icon: ui.icon('check'), children: doneNodes },
    ]);
  };

  const renderChrome = (): void => {
    const c = pickCopy(locale);
    titleEl.textContent = c.title;
    subtitleEl.textContent = c.subtitle;
    tickLabelEl.textContent = c.tickLabel;
    tickValueEl.textContent = String(tick);
    tickHintEl.textContent = lastTickAt ? c.tickAt(lastTickAt) : c.tickWaiting;
    progressLabelEl.textContent = c.progressLabel;
    visHintEl.textContent = visible ? c.visible : c.hidden;
    ui.mountTag(metaTagSlot, { label: `${themeName} · ${locale}`, tone: 'neutral' });
    actionBar.update(buildActionItems());
    tabs.update({
      items: [
        { id: 'tasks', label: c.tabTasks, icon: ui.icon('note'), badge: items.length },
        { id: 'tree', label: c.tabTree, icon: ui.icon('git') },
        { id: 'form', label: c.tabForm, icon: ui.icon('pencil') },
      ],
      activeId: activeTab,
    });
    filterBar.setGroups([
      {
        id: 'status',
        label: c.statusGroup,
        options: [
          { value: 'open', label: c.open },
          { value: 'done', label: c.done },
        ],
      },
    ]);
    filterBar.refreshI18n(c.searchPlaceholder, { id: c.sortId, title: c.sortTitle });
    renderQuickFilter();
  };

  const renderAll = (): void => {
    renderChrome();
    renderListAndTree();
    renderFormPanel();
  };

  const loadState = async (): Promise<void> => {
    try {
      const state = await sdk.call('board.state');
      items = state.items;
      tick = state.tick;
      renderAll();
    } catch (err) {
      notice.update({
        tone: 'err',
        message: err instanceof Error ? err.message : String(err),
        role: 'alert',
      });
    }
  };

  const toggleItem = async (id: string): Promise<void> => {
    try {
      const res = await sdk.call('items.toggle', { id });
      items = res.items;
      renderAll();
      ui.showToast(pickCopy(locale).toastToggled(res.item.title, res.item.done), { tone: 'ok' });
    } catch (err) {
      ui.showToast(err instanceof Error ? err.message : String(err), { tone: 'err' });
    }
  };

  sdk.on('ticks.updated', (ev) => {
    tick = ev.tick;
    lastTickAt = ev.at;
    renderChrome();
    if (toastOnPush) {
      ui.showToast(pickCopy(locale).toastTick(ev.tick), { tone: 'info', durationMs: 2000 });
    }
  });

  sdk.on('items.changed', (ev) => {
    items = ev.items;
    renderAll();
  });

  sdk.onThemeChange((next) => {
    themeName = next.resolved;
    renderChrome();
  });

  sdk.onLocaleChange((next) => {
    locale = next.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en';
    notice.update({ tone: 'info', message: pickCopy(locale).connectedBanner, dismissible: true });
    renderAll();
  });

  sdk.onVisibilityChange((next) => {
    visible = next;
    renderChrome();
  });

  sdk.onMissedEvents(() => {
    void loadState();
  });

  sdk.onClose(() => {
    ui.mountStatusDot(statusDotSlot, { status: 'err', pulsing: false, label: 'closed' });
    notice.update({ tone: 'err', message: pickCopy(locale).closed, role: 'alert' });
  });

  renderAll();
  await loadState();
}

void main();
