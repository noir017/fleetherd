import { addDisposableListener, observeResize } from '../../../base/dom.js';
import { html, nothing, render } from '../../../base/html.js';
import { type Disposable, DisposableStore } from '../../../base/lifecycle.js';
import { renderBadge } from '../../../components/index.js';
import { renderIcon } from '../../../components/shared.js';
import type { TopicInfo } from '../../../plugins/api.js';
import type { TopicEditorElements, TopicEditorToolDescriptor } from './types.js';

/** The transcript's column and the room the named list needs beside it (workbench.css .wb-topic-quick). */
const COLUMN_PX = 760;
const LIST_PX = 180;
const ICONS_PX = 64;
/** How far a finger's scroll goes before it counts as a direction. */
const SCROLL_PX = 8;

export type QuickLayout = 'list' | 'icons' | 'inset' | 'float';

/**
 * How the tools fit beside the transcript: named where the margin holds the names, icons where it
 * holds only those, icons with the transcript giving way (`inset`) where it holds neither, and on a
 * phone, where no width can be spared, icons over it.
 */
export function quickLayout(width: number, phone: boolean): QuickLayout {
  if (phone) return 'float';
  if (width <= 0) return 'list';
  const margin = (width - COLUMN_PX) / 2;
  if (margin >= LIST_PX) return 'list';
  return margin >= ICONS_PX ? 'icons' : 'inset';
}

export interface QuickToolsDeps {
  readonly els: Pick<TopicEditorElements, 'root' | 'quickEl' | 'log'>;
  readonly getTools?: (topic: TopicInfo) => readonly TopicEditorToolDescriptor[];
  readonly onTool?: (toolId: string, topicId: string) => void;
  readonly resolveIcon: (name: string) => string;
}

export interface QuickToolsController extends Disposable {
  refresh(topic: TopicInfo | undefined): void;
}

/** The project's tools beside the transcript: what belongs to this topic's agent and directory, one press away. */
export function createQuickTools(deps: QuickToolsDeps): QuickToolsController {
  const { root, quickEl, log } = deps.els;
  const subs = new DisposableStore();
  let lastTop = 0;

  const setLayout = (width: number): void => {
    // The shell's word for a phone: an editor beside two side bars can be as narrow as one in a wide window.
    root.dataset.quick = quickLayout(width, root.closest('[data-wb-mode="mobile"]') !== null);
    if (root.dataset.quick !== 'float') quickEl.classList.remove('is-away');
  };
  setLayout(root.clientWidth);
  subs.add(observeResize(root, ({ width }) => setLayout(width)));

  // Over the text on a phone: out of the way while reading on, back when turning back or at the end.
  subs.add(
    addDisposableListener(
      log,
      'scroll',
      () => {
        const top = log.scrollTop;
        const moved = top - lastTop;
        const atEnd = log.scrollHeight - log.clientHeight - top <= SCROLL_PX;
        if (!atEnd && Math.abs(moved) < SCROLL_PX) return;
        lastTop = top;
        if (root.dataset.quick === 'float') quickEl.classList.toggle('is-away', moved > 0 && !atEnd);
      },
      { passive: true },
    ),
  );

  return {
    refresh(topic) {
      const tools = topic && deps.getTools ? deps.getTools(topic) : [];
      quickEl.hidden = tools.length === 0;
      if (!topic || tools.length === 0) {
        render(nothing, quickEl);
        return;
      }
      const folder = topic.dir?.name || topic.dir?.path?.split(/[\\/]/).filter(Boolean).at(-1) || '';
      const topicId = topic.id;
      render(
        html`<div class="wb-quick-box">
          ${folder ? html`<div class="wb-quick-head" title=${topic.dir?.path ?? folder}>${folder}</div>` : nothing}
          ${tools.map(
            (tool) => html`<button
              type="button"
              class=${`wb-quick-btn${tool.active ? ' is-active' : ''}`}
              data-tool-id=${tool.id}
              title=${tool.title}
              aria-label=${tool.title}
              aria-pressed=${tool.active ? 'true' : 'false'}
              @click=${() => deps.onTool?.(tool.id, topicId)}
            >
              ${renderIcon(deps.resolveIcon(tool.icon), 'wb-quick-icon')}
              <span class="wb-quick-label">${tool.title}</span>
              ${typeof tool.badge === 'number' && tool.badge > 0 ? renderBadge({ count: tool.badge, max: 99 }) : nothing}
            </button>`,
          )}
        </div>`,
        quickEl,
      );
    },
    dispose() {
      subs.dispose();
      render(nothing, quickEl);
    },
  };
}
