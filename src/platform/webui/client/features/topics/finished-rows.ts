import { t as tr } from '../../i18n/index.js';
import { text } from '../../services/api.js';
import { ageText } from './age.js';

export const FINISHED_PAGE_SIZE = 20;

export interface CompactFinishedRowOpts {
  readonly badgeLabel: string;
  readonly badgeTone?: string;
  readonly title: string;
  readonly finishedAt?: number | undefined;
  readonly depth: number;
  readonly now: number;
  readonly hint: string;
  readonly attrs: string;
  readonly active?: boolean;
}

export function managedFinishedBadge(badge: string | undefined): { readonly label: string; readonly tone: string } {
  const key = badge?.trim().toLowerCase() ?? '';
  if (!key) return { label: '', tone: '' };
  if (key === 'work' || key === 'worker') return { label: tr('topics.roleWork'), tone: 'worker' };
  if (key === 'review' || key === 'reviewer') return { label: tr('topics.roleCheck'), tone: 'reviewer' };
  if (key === 'pick') return { label: tr('topics.rolePick'), tone: 'pick' };
  if (key === 'manager') return { label: tr('topics.managedRoleManager'), tone: 'manager' };
  if (key === 'landing') return { label: tr('topics.managedRoleLanding'), tone: 'pick' };
  return { label: badge!.trim(), tone: '' };
}

export function renderCompactFinishedRowHtml(opts: CompactFinishedRowOpts): string {
  const when = opts.finishedAt ? ageText(Math.max(0, opts.now - opts.finishedAt), true) : '';
  const badgeClass = opts.badgeTone ? `wb-finished-role is-${text(opts.badgeTone)}` : 'wb-finished-role';
  const badgeHtml = opts.badgeLabel ? `<span class="${badgeClass}">${text(opts.badgeLabel)}</span>` : '';
  const activeCls = opts.active ? ' on' : '';
  return (
    `<button type="button" class="wb-finished-row${activeCls}" ${opts.attrs}` +
    ` style="--depth:${opts.depth}" title="${text(opts.hint)}">` +
    `${badgeHtml}` +
    `<span class="wb-finished-title">${text(opts.title)}</span>` +
    `${when ? `<span class="wb-finished-age">${text(when)}</span>` : ''}` +
    `</button>`
  );
}
