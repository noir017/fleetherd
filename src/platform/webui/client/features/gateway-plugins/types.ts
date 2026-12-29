import type { TemplateResult } from '../../base/html.js';
import type { Disposable } from '../../base/lifecycle.js';
import type { ViewContribution } from '../../plugins/api.js';
import type { OverlayManager } from '../../services/overlays.js';
import type { GatewayPluginDetail, GatewayPluginListItem } from '../../../../workbench.js';
import type { GatewayPluginsShellState } from './shell-state.js';
import type { PluginViewDockAdapter, PluginViewPlacementController } from './view-placement.js';

export type GatewayPluginPanelComponent = ReturnType<ViewContribution['component']>;
export type GatewayPluginPanelInitContext = Parameters<GatewayPluginPanelComponent['init']>[1];

export const GATEWAY_PLUGINS_PLUGIN_ID = 'gateway-plugins';
export const GATEWAY_PLUGINS_VIEW_ID = 'gateway-plugins';
export const GATEWAY_PLUGINS_ACTIVITY_ID = 'gateway-plugins';
export const GATEWAY_PLUGIN_EDITOR_KIND = 'gateway-plugin';
export const GATEWAY_PLUGIN_VIEW_EDITOR_KIND = 'gateway-plugin-view';
export const CMD_GATEWAY_PLUGINS_REFRESH = 'gateway-plugins.refresh';

export interface GatewayPluginEditorInput {
  readonly id: string;
  readonly name?: string;
}

export interface GatewayPluginViewEditorInput {
  readonly plugin: string;
  readonly view: string;
  readonly title?: string;
  readonly topic?: string;
  readonly params?: Record<string, unknown>;
}

export interface GatewayPluginPageSection {
  readonly id: string;
  readonly order?: number;
  readonly matches?: (plugin: GatewayPluginListItem) => boolean;
  readonly render: (detail: GatewayPluginDetail) => TemplateResult;
}

export interface GatewayPluginsPluginDeps {
  readonly doc?: Document;
  readonly win?: Window;
  readonly fetchFn?: typeof fetch;
  readonly onBadgeChange?: () => void;
  readonly shellState?: GatewayPluginsShellState;
  readonly now?: () => number;
  readonly overlays?: OverlayManager;
  readonly isDesktop?: () => boolean;
  readonly sections?: readonly GatewayPluginPageSection[];
  readonly heartbeatMs?: number;
  readonly dock?: PluginViewDockAdapter;
  readonly placement?: PluginViewPlacementController;
  readonly notify?: (message: string) => void;
}

export interface GatewayPluginsListResponse {
  readonly ok: boolean;
  readonly plugins?: readonly GatewayPluginListItem[];
}

export function parseGatewayPluginEditorInput(input: unknown): GatewayPluginEditorInput | null {
  if (!input || typeof input !== 'object') return null;
  const rec = input as Record<string, unknown>;
  if (typeof rec.id !== 'string' || !rec.id.trim()) return null;
  const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : undefined;
  return { id: rec.id.trim(), ...(name ? { name } : {}) };
}

export function parseGatewayPluginViewEditorInput(input: unknown): GatewayPluginViewEditorInput | null {
  if (!input || typeof input !== 'object') return null;
  const rec = input as Record<string, unknown>;
  if (typeof rec.plugin !== 'string' || !rec.plugin.trim()) return null;
  if (typeof rec.view !== 'string' || !rec.view.trim()) return null;
  const title = typeof rec.title === 'string' && rec.title.trim() ? rec.title.trim() : undefined;
  const topic = typeof rec.topic === 'string' && rec.topic.trim() ? rec.topic.trim() : undefined;
  const params =
    rec.params && typeof rec.params === 'object' && !Array.isArray(rec.params)
      ? (rec.params as Record<string, unknown>)
      : undefined;
  return {
    plugin: rec.plugin.trim(),
    view: rec.view.trim(),
    ...(title ? { title } : {}),
    ...(topic ? { topic } : {}),
    ...(params ? { params } : {}),
  };
}

export interface GatewayPluginSectionRegistry {
  register(section: GatewayPluginPageSection): Disposable;
  list(plugin: GatewayPluginListItem): readonly GatewayPluginPageSection[];
}
