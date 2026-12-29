import { icon } from '../../../icons.js';
import { addDisposableListener } from '../../base/dom.js';
import { type Disposable, DisposableStore } from '../../base/lifecycle.js';
import { createMenu, type MenuController, type MenuEntry } from '../../components/index.js';
import { escapeAttrValue } from '../../components/shared.js';
import { t as tr } from '../../i18n/index.js';
import type { MenuLocation } from '../../plugins/api.js';
import type { ResolvedMenuItem } from '../../plugins/registry.js';
import type { OverlayManager } from '../../services/overlays.js';
import { createAgeTicker } from './age.js';
import { createTopicGestures, type TopicGesturesController } from './gestures.js';
import { topicDotHtml, wbTopicRowHtml, type TreeRowRenderContext } from './row-render.js';
import { createTopicRowSheet, type TopicRowSheetController } from './row-sheet.js';
import { agentOf, rowRunning, subtreeOf } from './tree.js';
import type { Topic, TopicIcons, TreeRow, TreeRowOpts } from './types.js';

export const DEFAULT_TOPIC_ICONS: TopicIcons = {
  more: icon('more'),
  star: icon('star'),
  chevronRight: icon('chevronRight'),
  chevronDown: icon('chevronDown'),
  fork: icon('fork'),
  offline: icon('offline'),
  search: icon('search'),
  cross: icon('cross'),
  filter: icon('filter'),
  sort: icon('sort'),
  arrowUp: icon('arrowUp'),
  arrowDown: icon('arrowDown'),
  copy: icon('copy'),
  power: icon('power'),
  trash: icon('trash'),
  pause: icon('pause'),
  play: icon('play'),
  clock: icon('clock'),
  pencil: icon('pencil'),
  plus: icon('plus'),
  check: icon('check'),
  bell: icon('bell'),
  dot: icon('dot'),
  globe: icon('globe'),
  expand: icon('expand'),
  popOut: icon('popOut'),
  activity: icon('activity'),
  pin: icon('pin'),
};

export function resolveTopicIcons(custom?: Partial<TopicIcons>): TopicIcons {
  return custom ? { ...DEFAULT_TOPIC_ICONS, ...custom } : DEFAULT_TOPIC_ICONS;
}

export function resolveTopicIconSvg(icons: TopicIcons, name: string | undefined): string | undefined {
  if (!name) return undefined;
  return icons[name] ?? (name.startsWith('<svg') ? name : undefined);
}

export function topicSheetSubtitle(t: Topic, topics: readonly Topic[]): string {
  const parts: string[] = [];
  const agent = agentOf(t);
  if (agent) parts.push(agent.label);
  if (t.dir) parts.push(t.dir.host ? `${t.dir.host} · ${t.dir.name}` : t.dir.name);
  const running = rowRunning(t, topics);
  const state = t.asking
    ? tr('topic.awaitingYou')
    : running
      ? tr('topic.running')
      : t.stage === 'failed'
        ? tr('topic.failed')
        : tr('topics.statusIdle');
  parts.push(state);
  return parts.join(' · ');
}

export function toTopicMenuEntries(
  groups: readonly (readonly ResolvedMenuItem[])[],
  target: Topic,
  icons: TopicIcons,
  topics: readonly Topic[],
): MenuEntry[] {
  const entries: MenuEntry[] = [];
  let aliveSub = 0;
  for (const child of subtreeOf(target.id, topics).slice(1)) {
    if (child.live) aliveSub++;
  }
  for (let i = 0; i < groups.length; i++) {
    const group = groups[i];
    if (!group || group.length === 0) continue;
    if (entries.length > 0) entries.push({ kind: 'separator' });
    for (const resolved of group) {
      const item = resolved.item;
      let label = item.label;
      let title = resolved.disabledReason ?? item.title;
      if (item.id === 'topics.endAgent' && aliveSub > 0 && !resolved.disabled) {
        label = tr(aliveSub === 1 ? 'topic.endAgentSub' : 'topic.endAgentSubs', { count: aliveSub });
        title = tr(aliveSub === 1 ? 'topic.endAgentSubTitle' : 'topic.endAgentSubsTitle', { count: aliveSub });
      }
      entries.push({
        kind: 'item',
        id: item.id,
        label,
        icon: resolveTopicIconSvg(icons, item.icon),
        shortcut: item.id === 'topics.openInNewTab' ? 'Ctrl' : undefined,
        title,
        disabled: resolved.disabled,
        danger: item.danger,
        onSelect: () => {
          void item.run(target);
        },
      });
    }
  }
  return entries;
}

export { topicDotHtml, wbTopicRowHtml, type TreeRowRenderContext, type TreeRow, type TreeRowOpts };

export interface BuildTopicRowRenderContextOptions {
  readonly activeTopicId: string;
  readonly topics: readonly Topic[];
  readonly rowMenuKey: string | null;
  readonly icons: TopicIcons;
  readonly unreadOf?: (t: Topic) => number;
  readonly offSince?: (host: string) => number;
  readonly offTitle?: (host: string) => string;
  readonly now?: number;
}

export function buildTopicRowRenderContext(
  opts: BuildTopicRowRenderContextOptions,
): TreeRowRenderContext {
  const byId = new Map<string, Topic>();
  for (const item of opts.topics) byId.set(item.id, item);
  return {
    activeTopicId: opts.activeTopicId,
    topics: opts.topics,
    rowMenuKey: opts.rowMenuKey,
    icons: opts.icons,
    unreadOf: opts.unreadOf ?? (() => 0),
    topicById: (id) => byId.get(id) ?? null,
    offSince: opts.offSince ?? (() => 0),
    offTitle: opts.offTitle ?? ((host: string) => host),
    now: opts.now,
  };
}

function asElement(target: EventTarget | null): Element | null {
  return target && typeof (target as Element).closest === 'function' ? (target as Element) : null;
}

export interface TopicRowInteractionOptions {
  readonly container: HTMLElement;
  readonly menuPrefix: string;
  readonly doc?: Document;
  readonly win?: Window;
  readonly overlays?: OverlayManager;
  readonly nowFn?: () => number;
  readonly getTopics: () => readonly Topic[];
  readonly topicById?: (id: string) => Topic | null;
  readonly getIcons: () => TopicIcons;
  readonly getMenuGroups: (where: MenuLocation, target: unknown) => readonly (readonly ResolvedMenuItem[])[];
  readonly onActivate?: (id: string) => void;
  readonly activateOnClick?: boolean;
  readonly canOpenInNewTab?: () => boolean;
  readonly isBatchMode?: () => boolean;
  readonly onOpenInNewTab?: (id: string) => void;
  readonly onToggleFold?: (id: string) => void;
  readonly onStarTopic: (id: string, nextStarred: boolean) => void | Promise<void>;
  readonly onEndTopic: (id: string) => void | Promise<void>;
}

export interface TopicRowInteractionController extends Disposable {
  getOpenMenuKey(): string | null;
  syncOpenMenu(): void;
  consumeSuppressedClick(): boolean;
  closeGesturesIfOpen(): boolean;
  armAgeTick(): void;
  paintAges(): void;
}

class TopicRowInteraction implements TopicRowInteractionController {
  private readonly listeners = new DisposableStore();
  private readonly ageTicker: ReturnType<typeof createAgeTicker>;
  private readonly menu: MenuController;
  private readonly rowSheet: TopicRowSheetController;
  private readonly gestures: TopicGesturesController;
  private readonly doc: Document;
  private readonly win: Window;
  private menuKey: string | null = null;
  private menuPointAnchor = false;
  private disposed = false;

  constructor(private readonly opts: TopicRowInteractionOptions) {
    this.doc = opts.doc ?? document;
    this.win = opts.win ?? window;
    this.ageTicker = createAgeTicker(this.doc, opts.nowFn ?? (() => Date.now()));
    this.menu = createMenu({
      doc: this.doc,
      win: this.win,
      overlays: opts.overlays,
      align: 'end',
      className: 'wb-topic-row-menu',
      onClose: () => {
        this.menuKey = null;
        this.menuPointAnchor = false;
      },
    });
    this.rowSheet = createTopicRowSheet({
      doc: this.doc,
      overlays: opts.overlays,
    });
    this.gestures = createTopicGestures({
      container: opts.container,
      doc: this.doc,
      win: this.win,
      isMobile: () => this.isMobileMode(),
      onLongPress: (topicId) => this.openRowSheet(topicId),
    });
    this.listeners.add(this.ageTicker.attach());
    this.listeners.add(addDisposableListener(opts.container, 'click', (e) => this.handleClick(e)));
    this.listeners.add(addDisposableListener(opts.container, 'contextmenu', (e) => this.handleContextMenu(e)));
    if (opts.activateOnClick) {
      this.listeners.add(addDisposableListener(opts.container, 'keydown', (e) => this.handleKeyDown(e)));
    }
  }

  private isMobileMode(): boolean {
    if (this.opts.container.closest('[data-wb-mode="mobile"]')) return true;
    return this.win.innerWidth > 0 && this.win.innerWidth < 640;
  }

  private findTopic(id: string): Topic | null {
    if (this.opts.topicById) return this.opts.topicById(id);
    for (const item of this.opts.getTopics()) {
      if (item.id === id) return item;
    }
    return null;
  }

  private handleClick(e: MouseEvent): void {
    const el = asElement(e.target);
    if (!el) return;
    if (this.handleSwipeClick(e, el)) return;
    if (this.handleMoreClick(e, el)) return;
    if (this.handleFoldClick(e, el)) return;
    if (this.handleNewTabClick(e, el)) return;
    if (this.opts.activateOnClick) {
      this.handleRowActivateClick(el);
    }
  }

  private handleSwipeClick(e: MouseEvent, el: Element): boolean {
    const swipeBtn = el.closest<HTMLButtonElement>('[data-swipe-act]');
    if (!swipeBtn) return false;
    e.stopPropagation();
    if (swipeBtn.disabled) return true;
    const act = swipeBtn.getAttribute('data-swipe-act');
    const id = swipeBtn.getAttribute('data-swipe-id');
    this.gestures.closeAll();
    if (id && act) this.runSwipeAction(id, act);
    return true;
  }

  private handleMoreClick(e: MouseEvent, el: Element): boolean {
    const more = el.closest<HTMLElement>('[data-rm]');
    if (!more) return false;
    e.stopPropagation();
    const raw = more.getAttribute('data-rm') ?? '';
    const prefix = `${this.opts.menuPrefix}:`;
    const id = raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
    if (id) {
      if (this.isMobileMode()) this.openRowSheet(id);
      else this.openContextMenu(id, more);
    }
    return true;
  }

  private handleFoldClick(e: MouseEvent, el: Element): boolean {
    const fold = el.closest('[data-fold]');
    if (!fold) return false;
    e.stopPropagation();
    const foldId = fold.getAttribute('data-fold');
    if (foldId) this.opts.onToggleFold?.(foldId);
    return true;
  }

  private handleNewTabClick(e: MouseEvent, el: Element): boolean {
    if (!(e.ctrlKey || e.metaKey) || e.shiftKey || this.opts.isBatchMode?.()) return false;
    if (this.opts.canOpenInNewTab && !this.opts.canOpenInNewTab()) return false;
    if (!this.opts.onOpenInNewTab) return false;
    const id = el.closest<HTMLElement>('[data-topic]')?.getAttribute('data-topic');
    if (!id) return false;
    e.stopPropagation();
    this.opts.onOpenInNewTab(id);
    return true;
  }

  private handleRowActivateClick(el: Element): void {
    const id = el.closest<HTMLElement>('[data-topic]')?.getAttribute('data-topic');
    if (!id) return;
    if (this.gestures.consumeSuppressedClick()) return;
    if (this.gestures.getOpenId()) {
      this.gestures.closeAll();
      return;
    }
    this.opts.onActivate?.(id);
  }

  private handleKeyDown(e: KeyboardEvent): void {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const el = asElement(e.target);
    if (!el || el.closest('[data-rm],[data-fold],[data-swipe-act]')) return;
    const id = el.closest<HTMLElement>('[data-topic]')?.getAttribute('data-topic');
    if (!id) return;
    e.preventDefault();
    this.opts.onActivate?.(id);
  }

  private runSwipeAction(topicId: string, action: string): void {
    const topic = this.findTopic(topicId);
    if (!topic) return;
    if (action === 'star') {
      void this.opts.onStarTopic(topicId, !topic.starred);
      return;
    }
    if (action === 'more') {
      this.openRowSheet(topicId);
      return;
    }
    if (action === 'stop') {
      const hasLive = subtreeOf(topicId, this.opts.getTopics()).some((t) => Boolean(t.live));
      if (!hasLive) return;
      void this.opts.onEndTopic(topicId);
    }
  }

  private openRowSheet(topicId: string): void {
    const topic = this.findTopic(topicId);
    if (!topic) return;
    const topics = this.opts.getTopics();
    const entries = toTopicMenuEntries(
      this.opts.getMenuGroups('topic.row', topic),
      topic,
      this.opts.getIcons(),
      topics,
    );
    if (entries.length === 0) return;
    const title = topic.title || tr('topics.newPlaceholderTitle');
    const subtitle = topicSheetSubtitle(topic, topics);
    this.rowSheet.open({ title, subtitle }, entries);
  }

  private handleContextMenu(e: MouseEvent): void {
    const id = asElement(e.target)?.closest('[data-topic]')?.getAttribute('data-topic');
    if (!id) return;
    e.preventDefault();
    if (this.isMobileMode()) {
      this.gestures.endPress();
      this.openRowSheet(id);
      return;
    }
    this.openContextMenu(id, { x: e.clientX, y: e.clientY });
  }

  private openContextMenu(
    topicId: string,
    anchor: HTMLElement | { readonly x: number; readonly y: number },
  ): void {
    const topic = this.findTopic(topicId);
    if (!topic) return;
    const key = `${this.opts.menuPrefix}:${topicId}`;
    if (this.menu.isOpen() && this.menuKey === key && !('x' in anchor)) {
      this.menu.close(true);
      return;
    }
    const entries = toTopicMenuEntries(
      this.opts.getMenuGroups('topic.row', topic),
      topic,
      this.opts.getIcons(),
      this.opts.getTopics(),
    );
    if (entries.length === 0) return;
    this.menuKey = key;
    this.menuPointAnchor = 'x' in anchor;
    this.menu.open(anchor, entries);
  }

  getOpenMenuKey(): string | null {
    return this.menu.isOpen() ? this.menuKey : null;
  }

  syncOpenMenu(): void {
    if (!this.menu.isOpen() || !this.menuKey) return;
    const prefix = `${this.opts.menuPrefix}:`;
    const id = this.menuKey.startsWith(prefix) ? this.menuKey.slice(prefix.length) : this.menuKey;
    if (this.menuPointAnchor) {
      if (!this.opts.container.querySelector(`[data-topic="${escapeAttrValue(id)}"]`)) {
        this.menu.close(false);
      }
      return;
    }
    const anchor = this.opts.container.querySelector<HTMLElement>(
      `[data-rm="${escapeAttrValue(this.menuKey)}"]`,
    );
    if (!anchor) {
      this.menu.close(false);
      return;
    }
    this.menu.setAnchor(anchor);
  }

  consumeSuppressedClick(): boolean {
    return this.gestures.consumeSuppressedClick();
  }

  closeGesturesIfOpen(): boolean {
    if (!this.gestures.getOpenId()) return false;
    this.gestures.closeAll();
    return true;
  }

  armAgeTick(): void {
    this.ageTicker.armAgeTick();
  }

  paintAges(): void {
    this.ageTicker.paintAges();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.gestures.dispose();
    this.rowSheet.dispose();
    this.menu.dispose();
    this.ageTicker.dispose();
    this.listeners.dispose();
  }
}

export function createTopicRowInteraction(
  opts: TopicRowInteractionOptions,
): TopicRowInteractionController {
  return new TopicRowInteraction(opts);
}
