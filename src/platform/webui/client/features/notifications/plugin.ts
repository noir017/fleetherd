import { addDisposableListener } from '../../base/dom.js';
import { toDisposable } from '../../base/lifecycle.js';
import { onLocaleChange, t as tr } from '../../i18n/index.js';
import { definePlugin, type WebuiPlugin } from '../../plugins/api.js';
import { NotificationsStore } from './store.js';
import type { NotificationsPluginDeps } from './types.js';
import { NotificationsView } from './view.js';

export const NOTIFICATIONS_VIEW_ID = 'notifications';
export const CMD_NOTIFICATIONS_REFRESH = 'notifications.refresh';
export const DEFAULT_POLL_MS = 5 * 60_000;
/** Coming back to the page reads the sources again, but not more often than this. */
const REFOCUS_MIN_MS = 30_000;

export function compactAgo(at: number, now = Date.now()): string {
  if (!at || !Number.isFinite(at)) return '';
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
}

/**
 * The notifications view on the right side: what the features hand it as sources, grouped by
 * source, with a count of what this device has not seen yet on its own button only — never on the
 * button that opens the hidden bar, which is kept for what is waiting on the person.
 */
export function createNotificationsPlugin(deps: NotificationsPluginDeps = {}): WebuiPlugin {
  const sources = deps.sources ?? [];
  const views = new Set<NotificationsView>();

  return definePlugin({
    id: 'notifications',
    activate(ctx) {
      if (sources.length === 0) return;
      const doc = deps.doc ?? document;
      const pollMs = deps.pollMs ?? DEFAULT_POLL_MS;
      const active = new NotificationsStore(ctx, sources);
      ctx.subscriptions.add(active);
      ctx.subscriptions.add(active.onDidChange(() => deps.onBadgeChange?.()));

      ctx.views.register({
        id: NOTIFICATIONS_VIEW_ID,
        title: () => tr('notifications.title'),
        icon: 'bell',
        part: 'secondary',
        component: () => {
          const view = new NotificationsView(active, {
            doc,
            formatAgo: deps.formatAgo ?? ((at) => compactAgo(at)),
            onRefresh: () => void ctx.commands.execute(CMD_NOTIFICATIONS_REFRESH),
          });
          views.add(view);
          const dispose = view.dispose.bind(view);
          view.dispose = () => {
            views.delete(view);
            dispose();
          };
          return view;
        },
      });
      ctx.activity.register({
        id: NOTIFICATIONS_VIEW_ID,
        title: () => tr('notifications.title'),
        icon: 'bell',
        view: NOTIFICATIONS_VIEW_ID,
        order: 25,
        quietBadge: true,
        badge: () => active.unseenCount() || null,
      });
      ctx.commands.register(CMD_NOTIFICATIONS_REFRESH, () => active.load(), { title: tr('notifications.refresh') });

      let timer: ReturnType<typeof setInterval> | undefined = setInterval(() => {
        if (doc.visibilityState !== 'hidden') void active.load();
      }, pollMs);
      ctx.subscriptions.add(
        toDisposable(() => {
          if (timer !== undefined) clearInterval(timer);
          timer = undefined;
        }),
      );
      ctx.subscriptions.add(
        addDisposableListener(doc, 'visibilitychange', () => {
          if (doc.visibilityState !== 'hidden' && active.age(Date.now()) >= REFOCUS_MIN_MS) void active.load();
        }),
      );
      ctx.events.on('stream.state', ({ state }) => {
        if (state === 'open') void active.load();
      });
      ctx.events.on('gatewayPlugins.notificationsChanged', () => {
        void active.load();
      });
      ctx.subscriptions.add(
        toDisposable(
          onLocaleChange(() => {
            for (const view of views) view.refreshLocale();
            // Group titles come from the sources, in the language of their last load.
            void active.load();
          }),
        ),
      );
      void active.load();
    },
    deactivate() {
      views.clear();
    },
  });
}
