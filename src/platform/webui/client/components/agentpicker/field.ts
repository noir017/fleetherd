import { addDisposableListener, focusSafely } from '../../base/dom.js';
import { type Disposable, DisposableStore } from '../../base/lifecycle.js';
import { t as tr } from '../../i18n/index.js';
import { text } from '../../services/api.js';
import { escapeAttrValue, type IconSet } from '../shared.js';
import { agentCardsHtml, chosenMarks, handleAgentPickerClick, harnessBadge } from './markup.js';
import type { OfflineMarks } from './offline.js';
import type { LaunchGroup } from './types.js';

export interface AgentFieldState {
  /** Its button's, for the form's `<label for>`; a field drawn under another id starts closed. */
  readonly id: string;
  readonly label: string;
  readonly groups: readonly LaunchGroup[];
  readonly offline: OfflineMarks;
  /** `''` for `none`, the choice of no agent in particular. */
  readonly current: string;
  readonly none: { readonly text: string; readonly harness?: string; readonly disabled: boolean };
}

/**
 * The launcher's agent cards as a form's field: one line saying who is chosen, which opens into the
 * cards and closes on a choice. Its element is its own, so a form drawn around it any number of
 * times leaves it open where it was open.
 */
export interface AgentFieldController extends Disposable {
  readonly el: HTMLElement;
  update(state: AgentFieldState): HTMLElement;
  reset(): void;
}

class AgentField implements AgentFieldController {
  readonly el: HTMLElement;
  private readonly _subs = new DisposableStore();
  private _state: AgentFieldState | null = null;
  private _open = false;
  private _markup = '';

  constructor(
    private readonly _doc: Document,
    private readonly _icons: IconSet,
    onPick: (id: string) => void,
  ) {
    this.el = _doc.createElement('div');
    this.el.className = 'fh-pick';
    this._subs.add(
      addDisposableListener(this.el, 'click', (ev) => {
        const target = ev.target instanceof Element ? ev.target : null;
        if (!target) return;
        const pick = (id: string): void => {
          this._open = false;
          // Choosing the same one again only closes it: the form would drop what was set for it.
          if (id !== this._state?.current) onPick(id);
          this._draw();
        };
        const flip = (): void => this._show(!this._open);
        if (!handleAgentPickerClick(target, { pick, unfold: flip }) && target.closest('.ap-head')) flip();
      }),
    );
    this._subs.add(
      addDisposableListener(this.el, 'keydown', (ev) => {
        if (ev.key !== 'Escape' || !this._open) return;
        ev.preventDefault();
        ev.stopPropagation();
        this._show(false);
      }),
    );
  }

  update(state: AgentFieldState): HTMLElement {
    if (state.id !== this._state?.id) this._open = false;
    this._state = state;
    this._draw();
    return this.el;
  }

  reset(): void {
    this._open = false;
  }

  dispose(): void {
    this._subs.dispose();
  }

  private _show(open: boolean): void {
    this._open = open;
    this._draw();
  }

  private _html(s: AgentFieldState): string {
    const { current, none, groups } = s;
    const harness = current ? groups.flatMap((g) => g.agents).find((a) => a.id === current)?.harness : none.harness;
    const missing = !current && none.disabled;
    const chosen = current || none.text;
    const act = tr(this._open ? 'msg.collapse' : missing ? 'workdir.choose' : 'chat.launchChange');
    const head =
      `<div class="ap-head"><div class="ap-title-row"><span class="ap-title">${harnessBadge(harness) || (this._icons.icon.bot ?? '')}` +
      `<span class="ap-chosen${missing ? ' is-missing' : ''}">${text(chosen)}</span></span>` +
      `<button type="button" id="${text(s.id)}" class="launch-choice-change" data-launch-unfold="agents" aria-expanded="${this._open}" aria-label="${text(`${s.label}: ${chosen}. ${act}`)}">${text(act)}</button></div></div>`;
    return `<div class="agent-picker${this._open ? '' : ' folded'}">${head}${this._open ? `<div class="launch-agents">${this._cards(s)}</div>` : ''}</div>`;
  }

  private _cards({ current, none, groups, offline }: AgentFieldState): string {
    const icons = this._icons;
    const tag = tr('workdir.currentTag');
    const on = !current && !none.disabled;
    return (
      `<div class="launch-grid ap-none"><button type="button" class="agent-card${on ? ' def' : ''}" data-agent=""${none.disabled ? ' disabled' : ''}>` +
      `<span class="ac-top">${harnessBadge(none.harness)}<span class="ac-id">${text(none.text)}</span>${on ? chosenMarks(tag, icons) : ''}</span></button></div>` +
      agentCardsHtml({ groups, current, icons, offline, tag })
    );
  }

  private _draw(): void {
    if (!this._state) return;
    const markup = this._html(this._state);
    if (markup === this._markup) return;
    const active = this.el.contains(this._doc.activeElement) ? this._doc.activeElement : null;
    this._markup = markup;
    this.el.innerHTML = markup;
    if (!active) return;
    // The button it was on has been replaced: on with the same card, or with the line's own button.
    const card = active.getAttribute('data-agent');
    focusSafely(
      (card !== null && this.el.querySelector<HTMLElement>(`[data-agent="${escapeAttrValue(card)}"]`)) ||
        this.el.querySelector<HTMLElement>('[data-launch-unfold]'),
    );
  }
}

export function createAgentField(opts: {
  readonly doc: Document;
  readonly icons: IconSet;
  readonly onPick: (id: string) => void;
}): AgentFieldController {
  return new AgentField(opts.doc, opts.icons, opts.onPick);
}
