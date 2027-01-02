import { resolveLocalizedText } from '../../../../../core/localized-text.js';
import type { GatewayPluginNotificationItem } from '../../../../workbench.js';
import { getLocale } from '../../i18n/index.js';
import type { NotificationGroup, NotificationItem, NotificationSource } from '../notifications/types.js';
import type { OpenPluginViewRequest } from './view-placement.js';

interface PluginNotificationsResponse {
  readonly ok?: boolean;
  readonly notifications?: readonly GatewayPluginNotificationItem[];
}

export interface GatewayPluginNotificationsSourceOptions {
  readonly onOpenView: (request: OpenPluginViewRequest) => void;
  readonly onGotoTopic?: (topicId: string) => void;
}

function buildOnClick(
  item: GatewayPluginNotificationItem,
  locale: string,
  opts: GatewayPluginNotificationsSourceOptions
): (() => void) | undefined {
  if (item.openView) {
    const ov = item.openView;
    const title = ov.title !== undefined ? resolveLocalizedText(ov.title, locale) : undefined;
    return () => {
      opts.onOpenView({
        plugin: item.pluginId,
        view: ov.view,
        ...(title ? { title } : {}),
        ...(ov.key ? { key: ov.key } : {}),
        ...(ov.topic ? { topic: ov.topic } : {}),
        ...(ov.params ? { params: ov.params } : {}),
        ...(ov.mode ? { mode: ov.mode } : {}),
      });
    };
  }
  if (item.topic && opts.onGotoTopic) {
    const topicId = item.topic;
    return () => opts.onGotoTopic?.(topicId);
  }
  return undefined;
}

/**
 * Feeds persisted gateway plugin notifications (`GET /api/gateway-plugins/notifications`) into the
 * right-side Notifications view, grouped by plugin and group id.
 */
export function createGatewayPluginNotificationsSource(
  opts: GatewayPluginNotificationsSourceOptions
): NotificationSource {
  return {
    id: 'gateway-plugins',
    async load(api): Promise<readonly NotificationGroup[]> {
      const data = await api.get<PluginNotificationsResponse>('/api/gateway-plugins/notifications');
      const rows = data.notifications ?? [];
      if (rows.length === 0) return [];
      const locale = getLocale();
      const grouped = new Map<string, { title: string; items: NotificationItem[] }>();
      for (const row of rows) {
        const groupKey = `${row.pluginId}:${row.groupId}`;
        let group = grouped.get(groupKey);
        if (!group) {
          group = {
            title: resolveLocalizedText(row.groupTitle, locale),
            items: [],
          };
          grouped.set(groupKey, group);
        }
        const meta = row.body !== undefined ? resolveLocalizedText(row.body, locale) : undefined;
        const onClick = buildOnClick(row, locale, opts);
        group.items.push({
          id: `plugin:${row.pluginId}:${row.id}`,
          at: row.at,
          title: resolveLocalizedText(row.title, locale),
          ...(meta ? { meta } : {}),
          ...(onClick ? { onClick } : {}),
        });
      }
      return [...grouped.entries()].map(([id, group]) => ({
        id,
        title: group.title,
        items: group.items,
      }));
    },
  };
}
