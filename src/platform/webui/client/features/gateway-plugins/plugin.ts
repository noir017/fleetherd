import { resolveLocalizedText } from '../../../../../core/localized-text.js';
import { getLocale, t as tr } from '../../i18n/index.js';
import { definePlugin, type PluginContext, type WebuiPlugin } from '../../plugins/api.js';
import { createGatewayPluginEditor } from './editor.js';
import { GatewayPluginEntriesController } from './entries-controller.js';
import { GatewayPluginsShellState } from './shell-state.js';
import { GatewayPluginsStore } from './store.js';
import {
  CMD_GATEWAY_PLUGINS_REFRESH,
  CMD_GATEWAY_PLUGINS_SIDE_VIEW,
  GATEWAY_PLUGIN_EDITOR_KIND,
  GATEWAY_PLUGIN_VIEW_EDITOR_KIND,
  GATEWAY_PLUGINS_ACTIVITY_ID,
  GATEWAY_PLUGINS_PLUGIN_ID,
  GATEWAY_PLUGINS_VIEW_ID,
  parseGatewayPluginEditorInput,
  parseGatewayPluginViewEditorInput,
  type GatewayPluginViewEditorInput,
  type GatewayPluginsPluginDeps,
} from './types.js';
import { createGatewayPluginsView } from './view.js';
import { createGatewayPluginViewEditor, GatewayPluginSideView } from './view-host.js';
import {
  CMD_GATEWAY_PLUGINS_OPEN_VIEW,
  parsePluginViewPlacementMode,
  PluginViewPlacementController,
  pluginViewPanelId,
  type OpenPluginViewRequest,
} from './view-placement.js';
import { PluginViewRuntime } from './view-runtime.js';

export function createGatewayPluginsPlugin(deps: GatewayPluginsPluginDeps = {}): WebuiPlugin {
  return definePlugin({
    id: GATEWAY_PLUGINS_PLUGIN_ID,
    activate(ctx: PluginContext): void {
      const store = new GatewayPluginsStore(ctx, deps);
      ctx.subscriptions.add(store);
      const doc = deps.doc ?? document;
      const win = deps.win ?? window;
      const placeOf = (plugin: string, view: string) =>
        store.plugins().find((p) => p.id === plugin)?.views?.find((v) => v.id === view)?.place;
      const ownedPlacement =
        !deps.placement && deps.dock ? new PluginViewPlacementController(deps.dock, doc, win, { placeOf }) : null;
      const placement = deps.placement ?? ownedPlacement ?? undefined;
      if (ownedPlacement) ctx.subscriptions.add(ownedPlacement);
      if (placement && deps.overlays) {
        ctx.subscriptions.add(deps.overlays.registerFallback(() => placement.exitFullscreen()));
      }
      const runtime = deps.viewRuntime ?? new PluginViewRuntime({ doc, win, ...(deps.overlays ? { overlays: deps.overlays } : {}) });
      if (placement) {
        ctx.subscriptions.add(
          ctx.events.on('topic.active', ({ id }) => {
            if (id) placement.syncActiveTopic(id);
          }),
        );
      }
      const baseDeps: GatewayPluginsPluginDeps = { ...deps, viewRuntime: runtime, ...(placement ? { placement } : {}) };
      const sideView = (input: GatewayPluginViewEditorInput) => new GatewayPluginSideView(input, ctx, store, runtime, baseDeps);
      const effectiveDeps: GatewayPluginsPluginDeps = { ...baseDeps, sideView };

      ctx.views.register({
        id: GATEWAY_PLUGINS_VIEW_ID,
        title: () => tr('gwPlugins.title'),
        icon: 'plug',
        part: 'sidebar',
        component: () => createGatewayPluginsView(ctx, store, effectiveDeps),
      });

      if (!deps.shellState) {
        let activityHandle: { dispose(): void } | null = null;
        const localShellState = new GatewayPluginsShellState();
        ctx.subscriptions.add(localShellState);
        ctx.subscriptions.add(new GatewayPluginEntriesController(ctx, localShellState, effectiveDeps));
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
          return parsed?.name ? resolveLocalizedText(parsed.name, getLocale()) : parsed?.id ?? tr('gwPlugins.title');
        },
        component: () => createGatewayPluginEditor(store, effectiveDeps, ctx),
      });

      ctx.editors.register({
        kind: GATEWAY_PLUGIN_VIEW_EDITOR_KIND,
        title: (input) => {
          const parsed = parseGatewayPluginViewEditorInput(input);
          return parsed?.title ? resolveLocalizedText(parsed.title, getLocale()) : parsed?.view ?? tr('gwPlugins.title');
        },
        component: () => createGatewayPluginViewEditor(ctx, store, runtime, effectiveDeps),
      });

      ctx.commands.register(CMD_GATEWAY_PLUGINS_SIDE_VIEW, (raw: unknown) => {
        const parsed = parseGatewayPluginViewEditorInput(raw);
        return parsed ? () => sideView(parsed) : undefined;
      });

      ctx.commands.register(
        CMD_GATEWAY_PLUGINS_REFRESH,
        () => store.refreshList(),
        { title: tr('gwPlugins.refresh') },
      );

      ctx.commands.register(
        CMD_GATEWAY_PLUGINS_OPEN_VIEW,
        (raw: unknown) => {
          const parsed = parseGatewayPluginViewEditorInput(raw);
          if (!parsed) return undefined;
          const mode =
            raw && typeof raw === 'object'
              ? parsePluginViewPlacementMode((raw as { mode?: unknown }).mode)
              : undefined;
          const req: OpenPluginViewRequest = { ...parsed, ...(mode ? { mode } : {}) };
          if (placement) return placement.openView(req);
          ctx.editors.open(GATEWAY_PLUGIN_VIEW_EDITOR_KIND, parsed, { id: pluginViewPanelId(parsed) });
          return undefined;
        },
        { title: tr('gwPlugins.viewOpen') },
      );
    },
  });
}
