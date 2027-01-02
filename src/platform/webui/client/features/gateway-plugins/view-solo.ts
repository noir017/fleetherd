import { resolveLocalizedText } from '../../../../../core/localized-text.js';
import { getLocale } from '../../i18n/index.js';
import type { GatewayPluginViewEditorInput } from './types.js';

const SOLO_PARAM = 'solo';
export const PLUGIN_VIEW_SOLO_PLUGIN_PARAM = 'pv_plugin';
export const PLUGIN_VIEW_SOLO_VIEW_PARAM = 'pv_view';
export const PLUGIN_VIEW_SOLO_KEY_PARAM = 'pv_key';
export const PLUGIN_VIEW_SOLO_TOPIC_PARAM = 'pv_topic';
export const PLUGIN_VIEW_SOLO_TITLE_PARAM = 'pv_title';
export const PLUGIN_VIEW_SOLO_MODE_PARAM = 'pv_mode';
export const PLUGIN_VIEW_SOLO_PARAMS_PARAM = 'pv_params';

const MAX_SOLO_PARAMS_LEN = 16_384;

function parseSoloParams(raw: string | null): Record<string, unknown> | undefined {
  if (!raw || raw.length > MAX_SOLO_PARAMS_LEN) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Ignore malformed query params instead of breaking page boot.
  }
  return undefined;
}

function nonEmptyParam(sp: URLSearchParams, name: string): string | undefined {
  const val = sp.get(name)?.trim();
  return val || undefined;
}

export function parsePluginViewQuery(
  search: string
): (GatewayPluginViewEditorInput & { readonly title?: string; readonly mode?: 'tab' | 'fullscreen' }) | null {
  const sp = new URLSearchParams(search);
  const plugin = nonEmptyParam(sp, PLUGIN_VIEW_SOLO_PLUGIN_PARAM);
  const view = nonEmptyParam(sp, PLUGIN_VIEW_SOLO_VIEW_PARAM);
  if (!plugin || !view) return null;
  const key = nonEmptyParam(sp, PLUGIN_VIEW_SOLO_KEY_PARAM);
  const topic = nonEmptyParam(sp, PLUGIN_VIEW_SOLO_TOPIC_PARAM);
  const title = nonEmptyParam(sp, PLUGIN_VIEW_SOLO_TITLE_PARAM);
  const rawMode = nonEmptyParam(sp, PLUGIN_VIEW_SOLO_MODE_PARAM);
  const mode = rawMode === 'tab' || rawMode === 'fullscreen' ? rawMode : undefined;
  const params = parseSoloParams(sp.get(PLUGIN_VIEW_SOLO_PARAMS_PARAM));
  const out: {
    plugin: string;
    view: string;
    title?: string;
    key?: string;
    topic?: string;
    mode?: 'tab' | 'fullscreen';
    params?: Record<string, unknown>;
  } = { plugin, view };
  if (title) out.title = title;
  if (key) out.key = key;
  if (topic) out.topic = topic;
  if (mode) out.mode = mode;
  if (params) out.params = params;
  return out;
}

export function parsePluginViewSoloQuery(
  search: string
): (GatewayPluginViewEditorInput & { readonly title?: string }) | null {
  const sp = new URLSearchParams(search);
  if (sp.get(SOLO_PARAM) !== '1') return null;
  return parsePluginViewQuery(search);
}

export function pluginViewSoloUrl(href: string, input: GatewayPluginViewEditorInput): string {
  const url = new URL(href);
  url.search = '';
  url.hash = '';
  url.searchParams.set(SOLO_PARAM, '1');
  url.searchParams.set(PLUGIN_VIEW_SOLO_PLUGIN_PARAM, input.plugin);
  url.searchParams.set(PLUGIN_VIEW_SOLO_VIEW_PARAM, input.view);
  if (input.topic) url.searchParams.set(PLUGIN_VIEW_SOLO_TOPIC_PARAM, input.topic);
  if (input.title) url.searchParams.set(PLUGIN_VIEW_SOLO_TITLE_PARAM, resolveLocalizedText(input.title, getLocale()));
  if (input.params && Object.keys(input.params).length > 0) {
    try {
      const encoded = JSON.stringify(input.params);
      if (encoded.length <= MAX_SOLO_PARAMS_LEN) {
        url.searchParams.set(PLUGIN_VIEW_SOLO_PARAMS_PARAM, encoded);
      }
    } catch {
      // Omit non-serializable params.
    }
  }
  return url.toString();
}

export function openPluginViewNewTab(win: Window, input: GatewayPluginViewEditorInput): boolean {
  const url = pluginViewSoloUrl(win.location.href, input);
  const opened = win.open(url, '_blank', 'noopener');
  if (!opened) return false;
  try {
    opened.focus();
  } catch {
    // Some browsers return an opaque window handle for noopener tabs.
  }
  return true;
}
