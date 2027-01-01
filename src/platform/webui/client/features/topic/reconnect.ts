import { t as tr } from '../../i18n/index.js';
import type { PluginContext, TopicInfo } from '../../plugins/api.js';

export const RECONNECT_TOOL_ID = 'topic-reconnect';

/** Always in the toolbar where the gateway says a turn can be followed again; the click is `/reconnect`. */
export function registerReconnect(ctx: PluginContext, notify?: (message: string) => void): void {
  const asking = new Set<string>();
  const busy = (topic: TopicInfo): string | undefined =>
    topic.running || topic.asking ? tr('topic.reconnectBusyTitle') : undefined;

  const ask = async (topic: TopicInfo): Promise<void> => {
    const why = busy(topic);
    if (why) return notify?.(why);
    if (asking.has(topic.id)) return;
    asking.add(topic.id);
    try {
      const nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
      await ctx.api.post('/api/send', { topic: topic.id, text: '/reconnect', nonce });
    } catch {
      notify?.(tr('common.reachDaemonError'));
    } finally {
      asking.delete(topic.id);
    }
  };

  ctx.topicTools.register({
    id: RECONNECT_TOOL_ID,
    title: () => tr('topic.reconnect'),
    icon: 'refresh',
    defaultPart: 'panel',
    available: (topic) => topic.agent?.reconnect === true,
    disabled: busy,
    hint: () => tr('topic.reconnectTitle'),
    component: () => ({ element: document.createElement('div'), init: () => {}, dispose: () => {} }),
    onClick: (topic) => void ask(topic),
  });
}
