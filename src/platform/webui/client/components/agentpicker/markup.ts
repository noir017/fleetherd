import { t as tr } from '../../i18n/index.js';
import { text } from '../../services/api.js';
import type { IconSet } from '../shared.js';
import type { OfflineMarks } from './offline.js';
import type { LaunchAgent, LaunchGroup } from './types.js';

export interface AgentCardsOptions {
  readonly groups: readonly LaunchGroup[];
  /** The chosen agent's id, or a set of chosen agent ids for multi-select pickers. */
  readonly current: string | ReadonlySet<string>;
  readonly icons: IconSet;
  readonly offline: OfflineMarks;
  /** What the chosen card says it is. */
  readonly tag: string;
  /** What comes before an agent's id in its card's title. */
  readonly titlePrefix?: string;
}

/** An agent's id under its machine's heading: `cc@uniagent` reads `cc` beneath "uniagent". Only
 *  where that heading is drawn; a lone machine has none, and the suffix is all that names it. */
export function launchAgentLabel(id: string, group: LaunchGroup): string {
  const suffix = `@${group.name}`;
  if (!group.name || !id.endsWith(suffix) || id.length === suffix.length) return id;
  const short = id.slice(0, -suffix.length);
  return group.agents.some((a) => a.id === short) ? id : short;
}

export function harnessBadge(harness: string | undefined): string {
  return harness && harness !== 'custom' ? `<span class="ac-hc h-${text(harness)}">${text(harness)}</span>` : '';
}

/** The tag and the tick of the chosen card, at the end of its `.ac-top`. */
export function chosenMarks(tag: string, icons: IconSet): string {
  const check = icons.icon.check ? `<span class="ac-check" aria-hidden="true">${icons.icon.check}</span>` : '';
  return `<span class="ac-tag">${text(tag)}</span>${check}`;
}

function agentCardHtml(a: LaunchAgent, label: string, offSuffix: string, o: AgentCardsOptions): string {
  const multi = typeof o.current !== 'string';
  const on = multi ? o.current.has(a.id) : a.id === o.current;
  // A custom agent with no command has its id for a kind (agentKindOf); saying it twice says nothing.
  const kind = a.kind && a.kind !== a.id ? a.kind : '';
  const model = a.model ? `<span class="ac-model" title="${text(a.model)}">${text(a.model)}</span>` : '';
  const kindLine =
    kind || model
      ? '<span class="ac-kind">' +
        (kind ? `<span class="ac-k">${text(kind)}</span>` : '') +
        (kind && model ? '<span class="ac-sep" aria-hidden="true"> \u00b7 </span>' : '') +
        model +
        '</span>'
      : '';
  return (
    `<button type="button" class="agent-card${on ? ' def' : ''}" data-agent="${text(a.id)}"${multi ? ` aria-pressed="${on}"` : ''} title="${o.titlePrefix ?? ''}${text(a.id)}${kind ? ` \u00b7 ${text(kind)}` : ''}${offSuffix}">` +
    `<span class="ac-top">${harnessBadge(a.harness)}<span class="ac-id">${text(label)}</span>${on ? chosenMarks(o.tag, o.icons) : ''}</span>` +
    kindLine +
    '</button>'
  );
}

/** Every agent as a card, by machine. A lone machine that can be reached needs no heading. */
export function agentCardsHtml(o: AgentCardsOptions): string {
  const { groups, icons, offline } = o;
  let h = '';
  for (const g of groups) {
    const off = offline.offSince(g.name);
    const headed = groups.length > 1 || Boolean(off);
    h += `<section class="launch-group${off ? ' off' : ''}">`;
    if (headed) {
      h +=
        `<h3 class="launch-host">${text(g.name)} <span class="n">${g.agents.length}</span>` +
        (off
          ? `<span class="off" title="${text(offline.offTitle(g.name))}">${icons.icon.offline ?? ''}${text(tr('chat.offlineSince', { when: offline.offWhen(off) }))}</span>`
          : '') +
        '</h3>';
    }
    const offSuffix = off ? text(tr('chat.agentOffline', { name: g.name })) : '';
    const cards = g.agents.map((a) => agentCardHtml(a, headed ? launchAgentLabel(a.id, g) : a.id, offSuffix, o));
    h += `<div class="launch-grid">${cards.join('')}</div></section>`;
  }
  return h;
}

export interface AgentPickerActions {
  readonly pick: (id: string) => void;
  readonly unfold: () => void;
  readonly refresh?: () => void;
}

/** True when the press was the picker's to handle. */
export function handleAgentPickerClick(target: Element, actions: AgentPickerActions): boolean {
  if (target.closest('button[data-launch-unfold="agents"]')) {
    actions.unfold();
    return true;
  }
  if (target.closest('button[data-launch-refresh]')) {
    actions.refresh?.();
    return true;
  }
  const id = target.closest('button[data-agent]')?.getAttribute('data-agent');
  if (id === null || id === undefined) return false;
  actions.pick(id);
  return true;
}
