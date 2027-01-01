import { ERROR_CODES } from './constants.js';
import { ProtocolError } from './error.js';
import type { LocalizedText } from './localized-text.js';
import type { Plugin, RequestContext, RequestOptions } from './plugin.js';

/** Capability name required for declarative WebUI entries and actions. */
export const UI_ENTRIES_CAPABILITY = 'ui.entries' as const;

/** JSON-RPC method name sent by a plugin to replace dynamic entry states for a scope. */
export const UI_SET_ENTRIES_METHOD = 'ui.set-entries' as const;

/** JSON-RPC method name sent by the gateway when the operator triggers an action entry. */
export const UI_ACTION_METHOD = 'ui.action' as const;

export type EntryBadge = number | 'dot' | null;

export interface DynamicEntryItem {
  readonly id: string;
  readonly visible: boolean;
  readonly title?: LocalizedText;
  readonly badge?: EntryBadge;
}

export interface SetEntriesParams {
  readonly conversation?: string;
  readonly items: readonly DynamicEntryItem[];
}

export interface SetEntriesResult {
  readonly ok: boolean;
  readonly scope: string;
  readonly count: number;
}

export interface UIActionContext {
  readonly operator: string;
  readonly actor?: string;
  readonly pluginId?: string;
  readonly conversation?: string;
  readonly topic?: string;
  readonly message?: string;
}

export interface UIActionRequest {
  readonly entry: string;
  readonly action?: string;
  readonly context: UIActionContext;
}

export interface UIActionOpenView {
  readonly view: string;
  readonly topic?: string;
  readonly params?: Record<string, unknown>;
}

export interface UIActionResponse {
  readonly message?: string;
  readonly openView?: UIActionOpenView;
}

export type UIActionHandler = (
  req: UIActionRequest,
  ctx: RequestContext,
) => Promise<UIActionResponse | void> | UIActionResponse | void;

export function parseUIActionRequest(raw: unknown): UIActionRequest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ProtocolError(ERROR_CODES.INVALID_PARAMS, 'ui.action params must be an object');
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.entry !== 'string' || !obj.entry) {
    throw new ProtocolError(ERROR_CODES.INVALID_PARAMS, 'entry must be a non-empty string');
  }
  if (!obj.context || typeof obj.context !== 'object' || Array.isArray(obj.context)) {
    throw new ProtocolError(ERROR_CODES.INVALID_PARAMS, 'context must be an object');
  }
  const ctxObj = obj.context as Record<string, unknown>;
  if (typeof ctxObj.operator !== 'string' || !ctxObj.operator) {
    throw new ProtocolError(ERROR_CODES.INVALID_PARAMS, 'context.operator must be a non-empty string');
  }
  return {
    entry: obj.entry,
    ...(typeof obj.action === 'string' && obj.action ? { action: obj.action } : {}),
    context: {
      operator: ctxObj.operator,
      ...(typeof ctxObj.actor === 'string' ? { actor: ctxObj.actor } : {}),
      ...(typeof ctxObj.pluginId === 'string' ? { pluginId: ctxObj.pluginId } : {}),
      ...(typeof ctxObj.conversation === 'string' ? { conversation: ctxObj.conversation } : {}),
      ...(typeof ctxObj.topic === 'string' ? { topic: ctxObj.topic } : {}),
      ...(typeof ctxObj.message === 'string' ? { message: ctxObj.message } : {}),
    },
  };
}

export async function setEntries(
  plugin: Plugin,
  params: SetEntriesParams,
  options?: RequestOptions,
): Promise<SetEntriesResult> {
  const payload: Record<string, unknown> = {
    ...(params.conversation !== undefined ? { conversation: params.conversation } : {}),
    items: params.items,
  };
  return (await plugin.request(UI_SET_ENTRIES_METHOD, payload, options)) as SetEntriesResult;
}

export function handleUIAction(plugin: Plugin, handler: UIActionHandler): void {
  plugin.handle(UI_ACTION_METHOD, async (params, ctx) => {
    const req = parseUIActionRequest(params);
    const res = await handler(req, ctx);
    return res ?? {};
  });
}
