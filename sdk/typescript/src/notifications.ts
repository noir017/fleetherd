import type { LocalizedText } from './localized-text.js';
import type { Plugin, RequestOptions } from './plugin.js';

/** Capability name required for sending WebUI panel and browser push notifications. */
export const UI_NOTIFICATIONS_CAPABILITY = 'ui.notifications' as const;

/** Side-effecting JSON-RPC method name sent by a plugin to record and optionally push a notification. */
export const UI_NOTIFY_METHOD = 'ui.notify' as const;

export interface NotificationGroup {
  readonly id?: string;
  readonly title?: LocalizedText;
}

export interface NotificationOpenView {
  readonly view: string;
  readonly title?: LocalizedText;
  readonly key?: string;
  readonly topic?: string;
  readonly params?: Record<string, unknown>;
  readonly mode?: 'tab' | 'fullscreen';
}

export interface NotifyParams {
  readonly operationId: string;
  readonly id?: string;
  readonly group?: NotificationGroup;
  readonly title: LocalizedText;
  readonly body?: LocalizedText;
  readonly push?: boolean;
  readonly tag?: string;
  readonly topic?: string;
  readonly openView?: NotificationOpenView;
  readonly at?: number;
}

export interface NotifyResult {
  readonly ok: boolean;
  readonly id: string;
  readonly pushed: boolean;
}

export async function notify(
  plugin: Plugin,
  params: NotifyParams,
  options?: RequestOptions,
): Promise<NotifyResult> {
  return (await plugin.request(UI_NOTIFY_METHOD, { ...params }, options)) as NotifyResult;
}
