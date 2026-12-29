import { t as tr } from '../../i18n/index.js';
import { definePlugin, type PluginContext, type WebuiPlugin } from '../../plugins/api.js';
import { createGatewayPluginEditor } from './editor.js';
import { GatewayPluginEntriesController } from './entries-controller.js';
import { GatewayPluginsShellState } from './shell-state.js';
import { GatewayPluginsStore } from './store.js';
import {
  CMD_GATEWAY_PLUGINS_REFRESH,
  GATEWAY_PLUGIN_EDITOR_KIND,
  GATEWAY_PLUGIN_VIEW_EDITOR_KIND,
  GATEWAY_PLUGINS_ACTIVITY_ID,
  GATEWAY_PLUGINS_PLUGIN_ID,
  GATEWAY_PLUGINS_VIEW_ID,
  parseGatewayPluginEditorInput,
  parseGatewayPluginViewEditorInput,
  type GatewayPluginsPluginDeps,
} from './types.js';
import { createGatewayPluginsView } from './view.js';
import { createGatewayPluginViewEditor } from './view-host.js';

export function createGatewayPluginsPlugin(deps: GatewayPluginsPluginDeps = {}): WebuiPlugin {
  return definePlugin({
    id: GATEWAY_PLUGINS_PLUGIN_ID,
    activate(ctx: PluginContext): void {
      const store = new GatewayPluginsStore(ctx, deps);
      ctx.subscriptions.add(store);

      ctx.views.register({
        id: GATEWAY_PLUGINS_VIEW_ID,
        title: () => tr('gwPlugins.title'),
        icon: 'plug',
        part: 'sidebar',
        component: () => createGatewayPluginsView(ctx, store, deps),
      });

      if (!deps.shellState) {
        let activityHandle: { dispose(): void } | null = null;
        const localShellState = new GatewayPluginsShellState();
        ctx.subscriptions.add(localShellState);
        ctx.subscriptions.add(new GatewayPluginEntriesController(ctx, localShellState, deps));
        const syncActivity = (): void => {
          localShellState.setPlugins(store.plugins());
          const has = store.plugins().length > 0;
          if (has && !activityHandle) {
            activityHandle = ctx.activity.register({
              id: GATEWAY_PLUGINS_ACTIVITY_ID,
              title: () => tr('gwPlugins.activityTitle'),
              icon: 'plug',
              view: GATEWAY_PLUGINS_VIEW_ID,
              order: 45,
              badge: () => store.attentionCount(),
            });
          } else if (!has && activityHandle) {
            activityHandle.dispose();
            activityHandle = null;
          }
          deps.onBadgeChange?.();
        };
        ctx.subscriptions.add(store.onDidChange(syncActivity));
        ctx.subscriptions.add({
          dispose: () => {
            activityHandle?.dispose();
            activityHandle = null;
          },
        });
        syncActivity();
      }

      ctx.editors.register({
        kind: GATEWAY_PLUGIN_EDITOR_KIND,
        title: (input) => {
          const parsed = parseGatewayPluginEditorInput(input);
          return parsed?.name ?? parsed?.id ?? tr('gwPlugins.title');
        },
        component: () => createGatewayPluginEditor(store, deps, ctx),
      });

      ctx.editors.register({
        kind: GATEWAY_PLUGIN_VIEW_EDITOR_KIND,
        title: (input) => {
          const parsed = parseGatewayPluginViewEditorInput(input);
          return parsed?.title ?? parsed?.view ?? tr('gwPlugins.title');
        },
        component: () => createGatewayPluginViewEditor(ctx, store, deps),
      });

      ctx.commands.register(
        CMD_GATEWAY_PLUGINS_REFRESH,
        () => store.refreshList(),
        { title: tr('gwPlugins.refresh') },
      );
    },
  });
}
