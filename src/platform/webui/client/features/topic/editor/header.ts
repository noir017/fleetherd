import { addDisposableListener, setCountBadge } from '../../../base/dom.js';
import { html, nothing, render } from '../../../base/html.js';
import { type Disposable, DisposableStore } from '../../../base/lifecycle.js';
import {
  createMenu,
  mountStatusDot,
  renderBadge,
  type MenuController,
  type MenuEntry,
  type StatusTone,
} from '../../../components/index.js';
import { renderIcon } from '../../../components/shared.js';
import { t as tr } from '../../../i18n/index.js';
import type { TopicInfo } from '../../../plugins/api.js';
import { topicTitleHtml } from '../../topics/title.js';
import type { OverlayManager } from '../../../services/overlays.js';
import type {
  TopicEditorElements,
  TopicEditorMenuEntry,
  TopicEditorToolDescriptor,
  TopicSecondaryToggle,
  TopicStreamState,
} from './types.js';

export interface TopicHeaderDeps {
  readonly els: TopicEditorElements;
  readonly doc: Document;
  readonly win: Window;
  readonly overlays?: OverlayManager;
  readonly resolveIcon?: (name: string) => string;
  readonly getTopicTools?: (topic: TopicInfo) => readonly TopicEditorToolDescriptor[];
  readonly onToggleTopicTool?: (toolId: string, topicId: string) => void;
  readonly getQuickTools?: (topic: TopicInfo) => readonly TopicEditorToolDescriptor[];
  readonly onQuickTool?: (toolId: string, topicId: string) => void;
  readonly getTitleMenuGroups?: (topic: TopicInfo) => readonly (readonly TopicEditorMenuEntry[])[];
  readonly onBack?: () => void;
  readonly onToggleSidebar?: () => void;
  readonly getWaitingCount?: () => number;
  readonly getSideViews?: () => readonly TopicEditorToolDescriptor[];
  readonly onToggleSideView?: (viewId: string) => void;
  readonly getSecondaryToggle?: () => TopicSecondaryToggle | undefined;
  readonly onToggleSecondary?: () => void;
  readonly isNarrow?: () => boolean;
}

export interface TopicHeaderController extends Disposable {
  refresh(topic: TopicInfo | undefined, streamState: TopicStreamState): void;
  openMenu(): void;
  closeMenu(): void;
  isMenuOpen(): boolean;
}

function resolveStatusDot(topic: TopicInfo | undefined): {
  readonly status: StatusTone;
  readonly pulsing: boolean;
  readonly label: string;
} {
  if (!topic) return { status: 'idle', pulsing: false, label: '' };
  if (topic.asking) return { status: 'warn', pulsing: false, label: tr('topic.awaitingYou') };
  if (topic.running) return { status: 'ok', pulsing: true, label: tr('topic.running') };
  if (topic.live) return { status: 'live', pulsing: false, label: '' };
  return { status: 'idle', pulsing: false, label: '' };
}

function resolveStatePill(topic: TopicInfo | undefined): { readonly text: string; readonly tone: string } | null {
  if (!topic) return null;
  if (topic.asking) return { text: tr('topic.awaitingYou'), tone: 'warn' };
  if (topic.running) return { text: tr('topic.running'), tone: 'ok' };
  return null;
}

function resolveConnectionLabel(state: TopicStreamState): string {
  if (state === 'reconnecting' || state === 'connecting') return tr('chat.reconnecting');
  if (state === 'closed') return tr('common.reachDaemonError');
  return '';
}

function buildMenuEntries(
  groups: readonly (readonly TopicEditorMenuEntry[])[],
  target: TopicInfo,
  resolveIcon?: (name: string) => string,
): MenuEntry[] {
  const entries: MenuEntry[] = [];
  for (let gi = 0; gi < groups.length; gi++) {
    const group = groups[gi];
    if (!group || group.length === 0) continue;
    if (entries.length > 0) entries.push({ kind: 'separator' });
    for (const resolved of group) {
      const iconSvg = resolved.item.icon
        ? resolveIcon
          ? resolveIcon(resolved.item.icon)
          : resolved.item.icon
        : undefined;
      entries.push({
        id: resolved.item.id,
        label: resolved.item.label,
        icon: iconSvg,
        title: resolved.disabledReason ?? resolved.item.title,
        disabled: resolved.disabled,
        danger: resolved.item.danger,
        onSelect: () => {
          void resolved.item.run(target);
        },
      });
    }
  }
  return entries;
}

// The phone's one way to the right side, as the desktop's corner toggle (workbench/shell.ts) is.
function renderSecondaryToggle(deps: TopicHeaderDeps, state: TopicSecondaryToggle) {
  const label = tr(state.open ? 'wb.secondarySide.close' : 'wb.secondarySide.open');
  const iconMarkup = deps.resolveIcon ? deps.resolveIcon('sideBarRight') : '';
  return html`<button
    type="button"
    class=${`wb-icon-btn wb-topic-side-btn wb-topic-secondary-btn${state.open ? ' is-active' : ''}`}
    title=${label}
    aria-label=${label}
    aria-pressed=${state.open ? 'true' : 'false'}
    @click=${() => deps.onToggleSecondary?.()}
  >
    ${renderIcon(iconMarkup, 'wb-topic-side-icon')}
    ${state.badge ? renderBadge({ dot: true }) : nothing}
  </button>`;
}

// The badge the phone's list button carries, as the activity bar's Topics does on a desktop.
function renderWaiting(menuBtn: HTMLElement, n: number): void {
  setCountBadge(menuBtn, n);
  menuBtn.setAttribute('aria-label', n > 0 ? tr('sidebar.showTopicsWaiting', { count: n }) : tr('sidebar.showTopics'));
}

function renderToolBadge(badge: number | string | null | undefined) {
  if (badge === 'dot') return renderBadge({ dot: true });
  if (typeof badge === 'number') return badge > 0 ? renderBadge({ count: badge, max: 99 }) : nothing;
  if (typeof badge === 'string' && badge !== '') return renderBadge({ count: badge });
  return nothing;
}

function formatOverflowToolLabel(tool: TopicEditorToolDescriptor): string {
  if (typeof tool.badge === 'number' && tool.badge > 0) {
    return `${tool.title} (${tool.badge > 99 ? '99+' : tool.badge})`;
  }
  if (tool.badge === 'dot') return `${tool.title} •`;
  // A phone shows no tooltip.
  if (tool.disabledReason) return `${tool.title} · ${tool.disabledReason}`;
  return tool.title;
}

function openQuickToolsMenu(
  deps: TopicHeaderDeps,
  quickMenu: MenuController,
  topic: TopicInfo | undefined,
): void {
  if (!topic || !deps.getQuickTools) return;
  if (quickMenu.isOpen()) {
    quickMenu.close(true);
    return;
  }
  const tools = deps.getQuickTools(topic);
  if (tools.length === 0) return;
  const topicId = topic.id;
  quickMenu.open(
    deps.els.quickBtn,
    tools.map((tool) => ({
      id: tool.id,
      label: formatOverflowToolLabel(tool),
      icon: deps.resolveIcon ? deps.resolveIcon(tool.icon) : tool.icon,
      title: tool.disabledReason ?? tool.hint ?? tool.title,
      danger: tool.danger,
      disabled: Boolean(tool.disabledReason),
      checked: Boolean(tool.active),
      onSelect: () => deps.onQuickTool?.(tool.id, topicId),
    })),
  );
}

function syncQuickButton(
  deps: TopicHeaderDeps,
  quickMenu: MenuController,
  topic: TopicInfo | undefined,
): void {
  const mobile = deps.els.root.closest('[data-wb-mode="mobile"]') !== null;
  const tools = mobile && topic && deps.getQuickTools ? deps.getQuickTools(topic) : [];
  const show = tools.length > 0;
  deps.els.quickBtn.hidden = !show;
  deps.els.quickBtn.classList.toggle('is-active', tools.some((t) => Boolean(t.active)));
  const label = tr('quick.aria');
  deps.els.quickBtn.title = label;
  deps.els.quickBtn.setAttribute('aria-label', label);
  if (!show) quickMenu.close(false);
}

function renderToolsList(
  deps: TopicHeaderDeps,
  toolsOverflowMenu: MenuController,
  topic: TopicInfo | undefined,
): void {
  const tools = topic && deps.getTopicTools ? deps.getTopicTools(topic) : [];
  if (!topic || tools.length === 0) {
    deps.els.toolsHost.hidden = true;
    render(nothing, deps.els.toolsHost);
    return;
  }
  deps.els.toolsHost.hidden = false;
  const topicId = topic.id;
  const narrow = Boolean(deps.isNarrow?.());
  const visibleTools = narrow && tools.length > 2 ? tools.slice(0, 1) : tools;
  const overflowTools = narrow && tools.length > 2 ? tools.slice(1) : [];
  const overflowHasBadge = overflowTools.some(
    (t) => t.badge === 'dot' || (typeof t.badge === 'number' && t.badge > 0) || (typeof t.badge === 'string' && t.badge !== ''),
  );
  render(
    html`${visibleTools.map((tool) => {
      const iconMarkup = deps.resolveIcon ? deps.resolveIcon(tool.icon) : tool.icon;
      return html`<button
        type="button"
        class=${`wb-topic-tool-btn${tool.active ? ' on is-active' : ''}${tool.danger ? ' is-danger' : ''}${tool.disabledReason ? ' is-disabled' : ''}`}
        data-tool-id=${tool.id}
        title=${tool.disabledReason ?? tool.hint ?? tool.title}
        aria-label=${tool.title}
        aria-disabled=${tool.disabledReason ? 'true' : 'false'}
        aria-pressed=${tool.active ? 'true' : 'false'}
        @click=${() => deps.onToggleTopicTool?.(tool.id, topicId)}
      >
        ${renderIcon(iconMarkup, 'wb-topic-tool-icon')}
        <span class="wb-topic-tool-label">${tool.title}</span>
        ${renderToolBadge(tool.badge)}
      </button>`;
    })}${overflowTools.length > 0
      ? html`<button
          type="button"
          class="wb-topic-tool-btn wb-topic-tool-overflow"
          data-tool-overflow
          title=${tr('mobile.more')}
          aria-label=${tr('mobile.more')}
          aria-haspopup="menu"
          @click=${(ev: Event) => {
            const anchor = ev.currentTarget as HTMLElement;
            if (toolsOverflowMenu.isOpen()) {
              toolsOverflowMenu.close(true);
              return;
            }
            toolsOverflowMenu.open(
              anchor,
              overflowTools.map((tool) => ({
                id: tool.id,
                label: formatOverflowToolLabel(tool),
                icon: deps.resolveIcon ? deps.resolveIcon(tool.icon) : tool.icon,
                title: tool.disabledReason ?? tool.hint ?? tool.title,
                danger: tool.danger,
                disabled: Boolean(tool.disabledReason),
                onSelect: () => deps.onToggleTopicTool?.(tool.id, topicId),
              })),
            );
          }}
        >
          ${renderIcon(deps.resolveIcon ? deps.resolveIcon('more') : '', 'wb-topic-tool-icon')}
          ${overflowHasBadge ? renderBadge({ dot: true }) : nothing}
        </button>`
      : nothing}`,
    deps.els.toolsHost,
  );
}

export function createTopicHeaderController(deps: TopicHeaderDeps): TopicHeaderController {
  const listeners = new DisposableStore();
  const menu: MenuController = createMenu({
    doc: deps.doc,
    win: deps.win,
    overlays: deps.overlays,
    align: 'end',
    className: 'wb-topic-title-menu',
  });
  const toolsOverflowMenu: MenuController = createMenu({
    doc: deps.doc,
    win: deps.win,
    overlays: deps.overlays,
    align: 'end',
    className: 'wb-topic-tools-overflow-menu',
  });
  const quickMenu: MenuController = createMenu({
    doc: deps.doc,
    win: deps.win,
    overlays: deps.overlays,
    align: 'end',
    className: 'wb-topic-quick-menu',
  });

  let currentTopic: TopicInfo | undefined;

  const openMenu = (): void => {
    if (!currentTopic || !deps.getTitleMenuGroups) return;
    if (menu.isOpen()) {
      menu.close(true);
      return;
    }
    const groups = deps.getTitleMenuGroups(currentTopic);
    const entries = buildMenuEntries(groups, currentTopic, deps.resolveIcon);
    if (entries.length === 0) return;
    menu.open(deps.els.moreBtn, entries);
  };

  if (deps.onBack) {
    deps.els.backBtn.hidden = false;
    listeners.add(addDisposableListener(deps.els.backBtn, 'click', () => deps.onBack?.()));
  }

  if (deps.onToggleSidebar) {
    listeners.add(addDisposableListener(deps.els.menuBtn, 'click', () => deps.onToggleSidebar?.()));
  }

  listeners.add(addDisposableListener(deps.els.moreBtn, 'click', () => openMenu()));
  listeners.add(addDisposableListener(deps.els.quickBtn, 'click', () => openQuickToolsMenu(deps, quickMenu, currentTopic)));

  const renderSideViews = (): void => {
    const views = deps.getSideViews?.() ?? [];
    const toggle = deps.getSecondaryToggle?.();
    deps.els.sideHost.hidden = views.length === 0 && !toggle;
    render(
      html`${views.map((view) => {
        const iconMarkup = deps.resolveIcon ? deps.resolveIcon(view.icon) : view.icon;
        const badge = view.badge;
        return html`<button
          type="button"
          class=${`wb-icon-btn wb-topic-side-btn${view.active ? ' is-active' : ''}`}
          data-view-id=${view.id}
          title=${view.title}
          aria-label=${view.title}
          aria-pressed=${view.active ? 'true' : 'false'}
          @click=${() => deps.onToggleSideView?.(view.id)}
        >
          ${renderIcon(iconMarkup, 'wb-topic-side-icon')}
          ${badge === 'dot' ? renderBadge({ dot: true }) : badge != null && badge !== '' && badge !== 0 ? renderBadge({ count: badge }) : nothing}
        </button>`;
      })}${toggle ? renderSecondaryToggle(deps, toggle) : nothing}`,
      deps.els.sideHost,
    );
  };

  const refresh = (topic: TopicInfo | undefined, streamState: TopicStreamState): void => {
    currentTopic = topic;
    renderWaiting(deps.els.menuBtn, deps.getWaitingCount?.() ?? 0);
    deps.els.titleEl.innerHTML = topicTitleHtml(topic?.title || tr('common.untitled'));
    deps.els.titleEl.title = topic?.title || '';

    const dot = resolveStatusDot(topic);
    mountStatusDot(deps.els.statusDotHost, {
      status: dot.status,
      pulsing: dot.pulsing,
      label: dot.label || undefined,
    });

    const pill = resolveStatePill(topic);
    if (pill) {
      deps.els.statePillEl.hidden = false;
      deps.els.statePillEl.textContent = pill.text;
      deps.els.statePillEl.dataset.tone = pill.tone;
    } else {
      deps.els.statePillEl.hidden = true;
      deps.els.statePillEl.textContent = '';
      delete deps.els.statePillEl.dataset.tone;
    }

    const connLabel = resolveConnectionLabel(streamState);
    if (connLabel) {
      deps.els.connPillEl.hidden = false;
      deps.els.connPillEl.textContent = connLabel;
      deps.els.connPillEl.dataset.streamState = streamState;
    } else {
      deps.els.connPillEl.hidden = true;
      deps.els.connPillEl.textContent = '';
      delete deps.els.connPillEl.dataset.streamState;
    }

    renderToolsList(deps, toolsOverflowMenu, topic);
    syncQuickButton(deps, quickMenu, topic);
    renderSideViews();

    const hasMenu = Boolean(topic && deps.getTitleMenuGroups);
    deps.els.moreBtn.hidden = !hasMenu;
    deps.els.moreBtn.title = tr('topic.topicActions');
    deps.els.moreBtn.setAttribute('aria-label', tr('topic.topicActions'));
  };

  return {
    refresh,
    openMenu,
    closeMenu: () => {
      menu.close(false);
      toolsOverflowMenu.close(false);
      quickMenu.close(false);
    },
    isMenuOpen: () => menu.isOpen(),
    dispose(): void {
      menu.dispose();
      toolsOverflowMenu.dispose();
      quickMenu.dispose();
      listeners.dispose();
      render(nothing, deps.els.toolsHost);
      render(nothing, deps.els.sideHost);
    },
  };
}
