export { createGatewayPluginsPlugin } from './plugin.js';
export { GatewayPluginEntriesController, truncateEntryText } from './entries-controller.js';
export { GatewayPluginsShellState } from './shell-state.js';
export { GatewayPluginsStore } from './store.js';
export {
  DEFAULT_PLUGIN_VIEW_HEARTBEAT_MS,
  GatewayPluginViewEditor,
  PluginViewHost,
  createGatewayPluginViewEditor,
  type PluginViewHostOptions,
  type PluginViewHostState,
} from './view-host.js';
export {
  CMD_GATEWAY_PLUGINS_REFRESH,
  GATEWAY_PLUGIN_EDITOR_KIND,
  GATEWAY_PLUGIN_VIEW_EDITOR_KIND,
  GATEWAY_PLUGINS_ACTIVITY_ID,
  GATEWAY_PLUGINS_PLUGIN_ID,
  GATEWAY_PLUGINS_VIEW_ID,
  type GatewayPluginEditorInput,
  type GatewayPluginViewEditorInput,
  type GatewayPluginPageSection,
  type GatewayPluginsPluginDeps,
} from './types.js';
export {
  CMD_GATEWAY_PLUGINS_OPEN_VIEW,
  MIN_PLUGIN_VIEW_SPLIT_WIDTH,
  PluginViewPlacementController,
  canonicalPluginViewParams,
  openPluginView,
  pluginViewPanelId,
  resolvePluginViewPosition,
  type DockGroupLike,
  type LivePluginViewHostHandle,
  type OpenPluginViewRequest,
  type PluginViewDockAdapter,
  type PluginViewPlacementMode,
} from './view-placement.js';
export {
  PluginViewPortalLayer,
  getPluginViewPortalLayer,
  type PortalAttachment,
} from './view-portal.js';
export {
  PLUGIN_VIEW_SOLO_PARAMS_PARAM,
  PLUGIN_VIEW_SOLO_PLUGIN_PARAM,
  PLUGIN_VIEW_SOLO_TITLE_PARAM,
  PLUGIN_VIEW_SOLO_TOPIC_PARAM,
  PLUGIN_VIEW_SOLO_VIEW_PARAM,
  openPluginViewNewTab,
  parsePluginViewSoloQuery,
  pluginViewSoloUrl,
} from './view-solo.js';
