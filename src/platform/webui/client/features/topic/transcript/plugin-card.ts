import { resolveLocalizedText } from '../../../../../../core/localized-text.js';
import type { LocalizedText, PluginCard, PluginCardAction, PluginCardState } from '../../../../../../types.js';
import { getLocale, t as tr, type MessageKey } from '../../../i18n/index.js';
import { text } from '../../../services/api.js';
import { renderFormFieldsHtml, renderSettledFormHtml } from './ask-form-markup.js';
import type { ButtonSpec, TranscriptIcons, TranscriptMessage } from './types.js';

const STATE_LABEL: Readonly<Partial<Record<PluginCardState, MessageKey>>> = {
  resolved: 'msg.pluginCardResolved',
  dismissed: 'msg.pluginCardDismissed',
  expired: 'msg.pluginCardExpired',
  unavailable: 'msg.pluginCardUnavailable',
};

const shown = (value: LocalizedText): string => resolveLocalizedText(value, getLocale());

function findButton(buttons: readonly ButtonSpec[] | undefined, id: string): ButtonSpec | undefined {
  return buttons?.find((b) => b.id === id);
}

function actionStyleClass(style: PluginCardAction['style']): string {
  if (style === 'primary') return ' primary';
  if (style === 'danger') return ' danger';
  return '';
}

function renderHeader(card: PluginCard, icons: TranscriptIcons): string {
  const svg = card.icon ? icons.icon[card.icon] ?? '' : '';
  const iconHtml = svg ? `<span class="pcard-ic" aria-hidden="true">${svg}</span>` : '';
  const titleHtml = `<span class="pcard-title">${text(shown(card.title))}</span>`;
  const subHtml = card.subtitle ? `<span class="pcard-sub">${text(card.subtitle)}</span>` : '';
  const srcLabel = card.pluginName || card.pluginId;
  const srcHtml = `<span class="pcard-src">${text(srcLabel)}</span>`;
  const badgeHtml = card.badge ? `<span class="pcard-badge">${text(card.badge)}</span>` : '';
  const stateKey = STATE_LABEL[card.state];
  const stateHtml = stateKey ? `<span class="pcard-st">${text(tr(stateKey))}</span>` : '';
  return (
    `<div class="pcard-h">` +
    `<div class="pcard-ht">${iconHtml}<div class="pcard-titles">${titleHtml}${subHtml}</div></div>` +
    `<div class="pcard-meta">${srcHtml}${badgeHtml}${stateHtml}</div>` +
    `</div>`
  );
}

function renderRows(card: PluginCard): string {
  if (!card.rows?.length) return '';
  const items = card.rows
    .map((r) => `<div class="pcard-row"><span class="pcard-rk">${text(r.label)}</span><span class="pcard-rv">${text(r.value)}</span></div>`)
    .join('');
  return `<div class="pcard-rows">${items}</div>`;
}

function renderForm(m: TranscriptMessage, card: PluginCard, live: boolean): string {
  const form = card.form;
  if (!form) return '';
  const submitId = `pcd:${card.cardId}:submit`;
  const cancelId = `pcd:${card.cardId}:cancel`;
  const submitBtn = findButton(m.buttons, submitId);
  const cancelBtn = findButton(m.buttons, cancelId);
  const problemHtml = form.problem ? `<div class="pcard-prob" role="alert">${text(form.problem)}</div>` : '';
  if (live && submitBtn && cancelBtn) {
    return (
      problemHtml +
      renderFormFieldsHtml(
        form.fields,
        submitBtn.label || form.submitLabel || tr('msg.pluginCardSubmit'),
        cancelBtn.label || form.cancelLabel || tr('msg.pluginCardCancel'),
        { submitBtnId: submitBtn.id, cancelBtnId: cancelBtn.id },
      )
    );
  }
  const answered = card.state === 'resolved' && Boolean(form.submitted);
  return `${problemHtml}${renderSettledFormHtml(form.fields, form.submitted, answered)}`;
}

function renderActions(m: TranscriptMessage, card: PluginCard, live: boolean): string {
  const actions = card.actions?.filter((a) => (a.openView ? card.state === 'open' : live));
  if (!actions?.length) return '';
  const buttons = actions
    .map((action) => {
      if (action.openView) {
        const attrs = action.disabled
          ? ' disabled'
          : ` data-msg="${text(m.id)}" data-card-view="${text(action.id)}"`;
        return `<button type="button" class="pcard-btn${actionStyleClass(action.style)}"${attrs}>${text(shown(action.label))}</button>`;
      }
      const btnId = `pcd:${card.cardId}:btn:${action.id}`;
      const match = findButton(m.buttons, btnId);
      const disabled = Boolean(action.disabled || !match);
      const attrs = disabled
        ? ' disabled'
        : ` data-msg="${text(m.id)}" data-btn="${text(btnId)}"`;
      return `<button type="button" class="pcard-btn${actionStyleClass(action.style)}"${attrs}>${text(shown(action.label))}</button>`;
    })
    .join('');
  return `<div class="pcard-acts">${buttons}</div>`;
}

function renderFooter(card: PluginCard, live: boolean): string {
  if (card.statusText) return `<div class="pcard-foot">${text(shown(card.statusText))}</div>`;
  if (card.state === 'unavailable') {
    return `<div class="pcard-foot">${text(tr('msg.pluginCardUnavailableHint'))}</div>`;
  }
  if (card.state === 'open' && !live && (card.actions?.some((a) => !a.openView && !a.disabled) || card.form)) {
    return `<div class="pcard-foot">${text(tr('msg.pluginCardInactive'))}</div>`;
  }
  return '';
}

/**
 * Renders a declarative gateway-plugin card inside the topic transcript.
 * Liveness is governed by `card.state === 'open' && m.buttons?.length` (independent of `hist`)
 * so persistent cards whose buttons were restored after a gateway restart stay clickable.
 */
export function pluginCardHtml(m: TranscriptMessage, card: PluginCard, icons: TranscriptIcons): string {
  const live = card.state === 'open' && Boolean(m.buttons?.length);
  const tone = card.tone ?? 'default';
  let h = `<div class="pcard" data-card-id="${text(card.cardId)}" data-plugin-id="${text(card.pluginId)}" data-st="${text(card.state)}" data-tone="${text(tone)}">`;
  h += renderHeader(card, icons);
  if (card.body && m.html) h += `<div class="pcard-body">${m.html}</div>`;
  h += renderRows(card);
  h += renderForm(m, card, live);
  h += renderActions(m, card, live);
  h += renderFooter(card, live);
  h += '</div>';
  return h;
}
