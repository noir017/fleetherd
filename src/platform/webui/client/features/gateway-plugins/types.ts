import type { TemplateResult } from '../../base/html.js';
import type { Disposable } from '../../base/lifecycle.js';
import type { LaunchGroup, OfflineMarks } from '../../components/agentpicker/index.js';
import type { IconSet } from '../../components/shared.js';
import type { ViewContribution } from '../../plugins/api.js';
import type { OverlayManager } from '../../services/overlays.js';
import { isLocalizedText, type LocalizedText } from '../../../../../core/localized-text.js';
import type { GatewayPluginDetail, GatewayPluginListItem } from '../../../../workbench.js';
import type { GatewayPluginsShellState } from './shell-state.js';
import type { PluginViewDockAdapter, PluginViewPlacementController } from './view-placement.js';
import type { PluginViewRuntime } from './view-runtime.js';

export type GatewayPluginPanelComponent = ReturnType<ViewContribution['component']>;
export type GatewayPluginPanelInitContext = Parameters<GatewayPluginPanelComponent['init']>[1];

export const GATEWAY_PLUGINS_PLUGIN_ID = 'gateway-plugins';
export const GATEWAY_PLUGINS_VIEW_ID = 'gateway-plugins';
export const GATEWAY_PLUGINS_ACTIVITY_ID = 'gateway-plugins';
export const GATEWAY_PLUGIN_EDITOR_KIND = 'gateway-plugin';
export const GATEWAY_PLUGIN_VIEW_EDITOR_KIND = 'gateway-plugin-view';
export const CMD_GATEWAY_PLUGINS_REFRESH = 'gateway-plugins.refresh';
/** Answers a factory for a plugin's side view panel: how the light shell gets one from the lazily loaded plugin. */
export const CMD_GATEWAY_PLUGINS_SIDE_VIEW = 'gateway-plugins.sideView';

/** The workbench view a plugin's `side` view is registered as. */
export function pluginSideViewId(plugin: string, view: string): string {
  return `gw-plugin-view:${plugin}:${view}`;
}

export interface GatewayPluginEditorInput {
  readonly id: string;
  readonly name?: LocalizedText;
}

export interface GatewayPluginViewEditorInput {
  readonly plugin: string;
  readonly view: string;
  readonly title?: LocalizedText;
  readonly topic?: string;
  readonly params?: Record<string, unknown>;
  /** Names the panel in place of the params: an open one with the same key takes new params where it is. */
  readonly key?: string;
}

export interface GatewayPluginPageSection {
  readonly id: string;
  readonly order?: number;
  readonly matches?: (plugin: GatewayPluginListItem) => boolean;
  readonly render: (detail: GatewayPluginDetail) => TemplateResult;
}

export interface GatewayPluginAgentCatalog {
  readonly current: string;
  readonly groups: readonly LaunchGroup[];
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
  readonly viewRuntime?: PluginViewRuntime;
  readonly notify?: (message: string) => void;
  /** A plugin's side view as a panel: the lazy shell's comes from the plugin once it is loaded. */
  readonly sideView?: (input: GatewayPluginViewEditorInput) => GatewayPluginPanelComponent;
  /** Close the right side bar, for a side view that asks to close. */
  readonly closeSide?: () => void;
  /** Redraws titles given as functions, as after a language change: a side view's entry was renamed. */
  readonly refreshViewTitles?: () => void;
  /** Configured agents for `kind: "agent" | "agents" | "model"` settings, from the page's launch cache. */
  readonly getAgentCatalog?: () => GatewayPluginAgentCatalog | null;
  /** Fetches the launch snapshot when no agent catalog is loaded yet. */
  readonly loadAgentCatalog?: () => Promise<boolean>;
  /** Offline machines for agent picker cards. */
  readonly getOfflineMarks?: () => OfflineMarks;
  /** Icon set for agent picker cards. */
  readonly getIcons?: () => IconSet;
}

export interface GatewayPluginsListResponse {
  readonly ok: boolean;
  readonly plugins?: readonly GatewayPluginListItem[];
}

function localizedTextField(rec: Record<string, unknown>, key: string): LocalizedText | undefined {
  const value = rec[key];
  if (typeof value === 'string') return value.trim() || undefined;
  if (isLocalizedText(value)) return value;
  return undefined;
}

export function parseGatewayPluginEditorInput(input: unknown): GatewayPluginEditorInput | null {
  if (!input || typeof input !== 'object') return null;
  const rec = input as Record<string, unknown>;
  if (typeof rec.id !== 'string' || !rec.id.trim()) return null;
  const name = localizedTextField(rec, 'name');
  return { id: rec.id.trim(), ...(name ? { name } : {}) };
}

function trimmedField(rec: Record<string, unknown>, key: string): string | undefined {
  const value = rec[key];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export function parseGatewayPluginViewEditorInput(input: unknown): GatewayPluginViewEditorInput | null {
  if (!input || typeof input !== 'object') return null;
  const rec = input as Record<string, unknown>;
  const plugin = trimmedField(rec, 'plugin');
  const view = trimmedField(rec, 'view');
  if (!plugin || !view) return null;
  const title = localizedTextField(rec, 'title');
  const topic = trimmedField(rec, 'topic');
  const key = trimmedField(rec, 'key')?.slice(0, 200);
  const params =
    rec.params && typeof rec.params === 'object' && !Array.isArray(rec.params)
      ? (rec.params as Record<string, unknown>)
      : undefined;
  return {
    plugin,
    view,
    ...(title ? { title } : {}),
    ...(topic ? { topic } : {}),
    ...(params ? { params } : {}),
    ...(key ? { key } : {}),
  };
}

export interface GatewayPluginSectionRegistry {
  register(section: GatewayPluginPageSection): Disposable;
  list(plugin: GatewayPluginListItem): readonly GatewayPluginPageSection[];
}
