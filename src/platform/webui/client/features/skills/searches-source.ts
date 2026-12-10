import type { SkillPanelSearch, SkillPanelSearches } from '../../../../workbench.js';
import { t as tr } from '../../i18n/index.js';
import type { NotificationGroup, NotificationItem, NotificationSource } from '../notifications/types.js';

interface SkillSearchesResponse {
  readonly enabled?: boolean;
  readonly searches?: SkillPanelSearches | null;
}

function itemsOf(kind: string, entries: unknown, withHits: boolean): NotificationItem[] {
  if (!Array.isArray(entries)) return [];
  const out: NotificationItem[] = [];
  for (const raw of entries as SkillPanelSearch[]) {
    const at = typeof raw?.at === 'string' ? Date.parse(raw.at) : NaN;
    if (!Number.isFinite(at) || typeof raw.query !== 'string' || !raw.query) continue;
    const agent = typeof raw.agent === 'string' ? raw.agent : '';
    const hits = withHits && Array.isArray(raw.hits) ? raw.hits.filter((h) => typeof h === 'string').join(', ') : '';
    const meta = [agent, hits].filter(Boolean).join(' · ');
    out.push({ id: `${kind}:${raw.at}:${agent}:${raw.query}`, at, title: raw.query, ...(meta ? { meta } : {}) });
  }
  return out;
}

/**
 * The skill library's two shortfalls for the notifications view: searches that found nothing, and
 * searches whose hits nobody opened (`daemon/skill-queries.ts` decides which is which).
 */
export function createSkillSearchesSource(): NotificationSource {
  return {
    id: 'skills.searches',
    async load(api): Promise<NotificationGroup[]> {
      const res = await api.get<SkillSearchesResponse>('/api/skills/searches');
      const searches = res?.enabled === false ? null : res?.searches;
      if (!searches) return [];
      return [
        { id: 'skills.misses', title: tr('skills.searchesEmpty'), items: itemsOf('miss', searches.misses, false) },
        { id: 'skills.unread', title: tr('skills.searchesUnread'), items: itemsOf('unread', searches.unread, true) },
      ];
    },
  };
}
