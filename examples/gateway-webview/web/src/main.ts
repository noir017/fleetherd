import { connect, type WebviewClient } from 'fleetherd-webview-sdk';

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
    subtitle: 'Isolated plugin view synced with host theme & locale',
    settings: 'Settings',
    tickLabel: 'Backend push counter',
    tickWaiting: 'Waiting for push…',
    tickAt: (at: string) => `Last push: ${at}`,
    progressLabel: 'Completed',
    visible: 'Visible',
    hidden: 'Hidden',
    placeholder: 'Add a new item…',
    add: 'Add item',
    done: 'Done',
    open: 'Open',
    closed: 'Connection closed.',
  },
  'zh-CN': {
    title: '实时任务看板',
    subtitle: '隔离插件视图，自动跟随宿主主题与语言',
    settings: '插件设置',
    tickLabel: '后端推送计数',
    tickWaiting: '等待后端推送…',
    tickAt: (at: string) => `最近推送：${at}`,
    progressLabel: '已完成',
    visible: '当前可见',
    hidden: '已隐藏',
    placeholder: '输入新条目…',
    add: '添加条目',
    done: '已完成',
    open: '待处理',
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
  const titleEl = el<HTMLElement>('title');
  const subtitleEl = el<HTMLElement>('subtitle');
  const metaPillEl = el<HTMLElement>('meta-pill');
  const settingsBtn = el<HTMLButtonElement>('settings-btn');
  const tickLabelEl = el<HTMLElement>('tick-label');
  const tickValueEl = el<HTMLElement>('tick-value');
  const tickHintEl = el<HTMLElement>('tick-hint');
  const progressLabelEl = el<HTMLElement>('progress-label');
  const progressValueEl = el<HTMLElement>('progress-value');
  const visHintEl = el<HTMLElement>('vis-hint');
  const errorBannerEl = el<HTMLElement>('error-banner');
  const addForm = el<HTMLFormElement>('add-form');
  const itemInput = el<HTMLInputElement>('item-input');
  const addBtn = el<HTMLButtonElement>('add-btn');
  const itemListEl = el<HTMLUListElement>('item-list');

  let sdk: WebviewClient<BoardMethods, BoardEvents>;
  try {
    sdk = await connect<BoardMethods, BoardEvents>();
  } catch (err) {
    errorBannerEl.hidden = false;
    errorBannerEl.textContent = err instanceof Error ? err.message : String(err);
    return;
  }

  let items: BoardItem[] = [];
  let tick = 0;
  let lastTickAt = '';
  let locale: SupportedLocale = sdk.locale.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en';
  let themeName = sdk.theme.resolved;
  let visible = sdk.visible;

  const showError = (message: string): void => {
    errorBannerEl.hidden = !message;
    errorBannerEl.textContent = message;
  };

  const renderChrome = (): void => {
    const c = pickCopy(locale);
    titleEl.textContent = c.title;
    subtitleEl.textContent = c.subtitle;
    settingsBtn.textContent = c.settings;
    tickLabelEl.textContent = c.tickLabel;
    tickValueEl.textContent = String(tick);
    tickHintEl.textContent = lastTickAt ? c.tickAt(lastTickAt) : c.tickWaiting;
    progressLabelEl.textContent = c.progressLabel;
    visHintEl.textContent = visible ? c.visible : c.hidden;
    itemInput.placeholder = c.placeholder;
    addBtn.textContent = c.add;
    metaPillEl.textContent = `${themeName} · ${locale}`;
  };

  const renderItems = (): void => {
    const c = pickCopy(locale);
    const doneCount = items.filter((item) => item.done).length;
    progressValueEl.textContent = `${doneCount} / ${items.length}`;
    itemListEl.textContent = '';

    for (const item of items) {
      const li = document.createElement('li');
      li.className = item.done ? 'board-item board-item--done' : 'board-item';
      li.dataset.itemId = item.id;

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'board-item-btn';
      btn.addEventListener('click', () => {
        void toggleItem(item.id);
      });

      const check = document.createElement('span');
      check.className = 'board-item-check';
      check.textContent = item.done ? '✓' : '';

      const text = document.createElement('span');
      text.className = 'board-item-text';
      text.textContent = item.title;

      btn.appendChild(check);
      btn.appendChild(text);

      const tag = document.createElement('span');
      tag.className = 'board-item-tag';
      tag.textContent = item.done ? c.done : c.open;

      li.appendChild(btn);
      li.appendChild(tag);
      itemListEl.appendChild(li);
    }
  };

  const loadState = async (): Promise<void> => {
    try {
      const state = await sdk.call('board.state');
      items = state.items;
      tick = state.tick;
      showError('');
      renderChrome();
      renderItems();
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err));
    }
  };

  const toggleItem = async (id: string): Promise<void> => {
    try {
      const res = await sdk.call('items.toggle', { id });
      items = res.items;
      showError('');
      renderItems();
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err));
    }
  };

  addForm.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const title = itemInput.value.trim();
    if (!title) return;
    addBtn.disabled = true;
    void sdk
      .call('items.add', { title })
      .then((res) => {
        itemInput.value = '';
        items = res.items;
        showError('');
        renderItems();
      })
      .catch((err: unknown) => {
        showError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        addBtn.disabled = false;
      });
  });

  settingsBtn.addEventListener('click', () => {
    sdk.openSettings();
  });

  sdk.on('ticks.updated', (ev) => {
    tick = ev.tick;
    lastTickAt = ev.at;
    renderChrome();
  });

  sdk.on('items.changed', (ev) => {
    items = ev.items;
    renderItems();
  });

  sdk.onThemeChange((next) => {
    themeName = next.resolved;
    renderChrome();
  });

  sdk.onLocaleChange((next) => {
    locale = next.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en';
    renderChrome();
    renderItems();
  });

  sdk.onVisibilityChange((next) => {
    visible = next;
    renderChrome();
  });

  sdk.onMissedEvents(() => {
    void loadState();
  });

  sdk.onClose(() => {
    showError(pickCopy(locale).closed);
  });

  renderChrome();
  await loadState();
}

void main();
