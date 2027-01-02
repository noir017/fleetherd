import { observeResize } from '../../../base/dom.js';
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

export type QuickLayout = 'list' | 'icons' | 'inset';

/**
 * How the tools fit beside the transcript: named where the margin holds the names, icons where it
 * holds only those, and icons with the transcript giving way (`inset`) where it holds neither.
 */
export function quickLayout(width: number): QuickLayout {
  if (width <= 0) return 'list';
  const margin = (width - COLUMN_PX) / 2;
  if (margin >= LIST_PX) return 'list';
  return margin >= ICONS_PX ? 'icons' : 'inset';
}

export interface QuickToolsDeps {
  readonly els: Pick<TopicEditorElements, 'root' | 'quickEl'>;
  readonly getTools?: (topic: TopicInfo) => readonly TopicEditorToolDescriptor[];
  readonly onTool?: (toolId: string, topicId: string) => void;
  readonly resolveIcon: (name: string) => string;
}

export interface QuickToolsController extends Disposable {
  refresh(topic: TopicInfo | undefined): void;
}

/** The project's tools beside the transcript: what belongs to this topic's agent and directory, one press away. */
export function createQuickTools(deps: QuickToolsDeps): QuickToolsController {
  const { root, quickEl } = deps.els;
  const subs = new DisposableStore();
  let currentTopic: TopicInfo | undefined;

  // The shell's word for a phone: an editor beside two side bars can be as narrow as one in a wide window.
  const isMobile = (): boolean => root.closest('[data-wb-mode="mobile"]') !== null;

  const renderTools = (): void => {
    const topic = currentTopic;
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
  };

  let lastMobile = isMobile();
  const setLayout = (width: number): void => {
    const mobile = isMobile();
    if (mobile) {
      delete root.dataset.quick;
      quickEl.hidden = true;
      if (!lastMobile) render(nothing, quickEl);
      lastMobile = true;
      return;
    }
    root.dataset.quick = quickLayout(width);
    if (lastMobile) {
      lastMobile = false;
      renderTools();
    }
  };
  setLayout(root.clientWidth);
  subs.add(observeResize(root, ({ width }) => setLayout(width)));

  return {
    refresh(topic) {
      currentTopic = topic;
      const mobile = isMobile();
      lastMobile = mobile;
      if (mobile) {
        delete root.dataset.quick;
        quickEl.hidden = true;
        render(nothing, quickEl);
        return;
      }
      root.dataset.quick = quickLayout(root.clientWidth);
      renderTools();
    },
    dispose() {
      subs.dispose();
      render(nothing, quickEl);
    },
  };
}
