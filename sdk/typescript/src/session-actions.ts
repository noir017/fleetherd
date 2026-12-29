import { ERROR_CODES } from './constants.js';
import { ProtocolError } from './error.js';

/** Capability declared by plugins handling session-authenticated calls (`sessions.call`). */
export const SESSIONS_ACTIONS_CAPABILITY = 'sessions.actions' as const;

/** JSON-RPC method sent by the gateway to invoke a plugin's session action. */
export const SESSIONS_CALL_METHOD = 'sessions.call' as const;

/** Event source emitting conversation end/deletion notifications to interacted plugins. */
export const CONVERSATIONS_EVENT_SOURCE = 'gateway.conversations' as const;

/** Gateway-verified session identity attached to every `sessions.call` request. */
export interface SessionActionContext {
  readonly conversation: string;
  readonly platform: string;
  readonly topic?: string;
  readonly agent: string;
  readonly host?: string;
  readonly cwd?: string;
  readonly session?: string;
  readonly turn?: number;
}

/** Parsed `sessions.call` request payload delivered by the gateway. */
export interface SessionCallRequest {
  readonly action: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly context: SessionActionContext;
}

/** Handler context passed to `Plugin.handleSessionAction` callbacks. */
export interface SessionActionHandlerContext extends SessionActionContext {
  readonly action: string;
  readonly signal: AbortSignal;
}

/** Callback handling one declared session action on `sessions.call`. */
export type SessionActionHandler = (
  params: Readonly<Record<string, unknown>>,
  ctx: SessionActionHandlerContext
) => unknown | Promise<unknown>;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireNonEmptyString(
  obj: Record<string, unknown>,
  key: string,
  label: string
): string {
  const value = obj[key];
  if (typeof value !== 'string' || value.length === 0) {
    throw new ProtocolError(ERROR_CODES.INVALID_PARAMS, `${label} must be a non-empty string`);
  }
  return value;
}

function optionalString(
  obj: Record<string, unknown>,
  key: string,
  label: string
): string | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length === 0) {
    throw new ProtocolError(ERROR_CODES.INVALID_PARAMS, `${label} must be a non-empty string`);
  }
  return value;
}

function optionalPositiveInt(
  obj: Record<string, unknown>,
  key: string,
  label: string
): number | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new ProtocolError(ERROR_CODES.INVALID_PARAMS, `${label} must be a positive integer`);
  }
  return value;
}

/** Parses and validates a raw `sessions.call` JSON-RPC params object from the gateway. */
export function parseSessionCallRequest(raw: unknown): SessionCallRequest {
  if (!isPlainRecord(raw)) {
    throw new ProtocolError(ERROR_CODES.INVALID_PARAMS, 'sessions.call params must be an object');
  }
  const action = requireNonEmptyString(raw, 'action', 'action');
  const rawParams = raw.params;
  if (rawParams !== undefined && !isPlainRecord(rawParams)) {
    throw new ProtocolError(ERROR_CODES.INVALID_PARAMS, 'params must be an object');
  }
  const rawCtx = raw.context;
  if (!isPlainRecord(rawCtx)) {
    throw new ProtocolError(ERROR_CODES.INVALID_PARAMS, 'context must be an object');
  }
  const conversation = requireNonEmptyString(rawCtx, 'conversation', 'context.conversation');
  const platform = requireNonEmptyString(rawCtx, 'platform', 'context.platform');
  const agent = requireNonEmptyString(rawCtx, 'agent', 'context.agent');
  const topic = optionalString(rawCtx, 'topic', 'context.topic');
  const host = optionalString(rawCtx, 'host', 'context.host');
  const cwd = optionalString(rawCtx, 'cwd', 'context.cwd');
  const session = optionalString(rawCtx, 'session', 'context.session');
  const turn = optionalPositiveInt(rawCtx, 'turn', 'context.turn');
  return {
    action,
    params: rawParams ?? {},
    context: {
      conversation,
      platform,
      agent,
      ...(topic !== undefined ? { topic } : {}),
      ...(host !== undefined ? { host } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      ...(session !== undefined ? { session } : {}),
      ...(turn !== undefined ? { turn } : {}),
    },
  };
}
