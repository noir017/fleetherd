import { ERROR_CODES } from './constants.js';
import { ProtocolError } from './error.js';

/** Capability name required to call services.list. */
export const SERVICES_DISCOVER_CAPABILITY = 'services.discover' as const;

/** Capability name required to call services.call. */
export const SERVICES_CALL_CAPABILITY = 'services.call' as const;

/** JSON-RPC method name for discovering declared services. */
export const SERVICES_LIST_METHOD = 'services.list' as const;

/** JSON-RPC method name for calling a service action via the gateway. */
export const SERVICES_CALL_METHOD = 'services.call' as const;

/** JSON-RPC method name sent by the gateway to invoke a provider's service action. */
export const SERVICES_INVOKE_METHOD = 'services.invoke' as const;

/** Event source name registered by the gateway for service catalog changes. */
export const SERVICES_EVENT_SOURCE = 'gateway.services' as const;

/** Availability status of a service declared in the caller's manifest `services.uses`. */
export type ServiceStatus = 'available' | 'unavailable' | 'version_mismatch' | 'missing';

/** Action descriptor mutually declared by both provider and consumer. */
export interface ServiceActionInfo {
  readonly id: string;
  readonly title: string;
  readonly effect: boolean;
}

/** Event descriptor mutually declared by both provider and consumer. */
export interface ServiceEventInfo {
  readonly id: string;
  readonly title: string;
}

/** Discovery entry returned by `services.list`. */
export interface DiscoveredService {
  readonly id: string;
  readonly optional: boolean;
  readonly requiredVersion: string;
  readonly status: ServiceStatus;
  readonly providerId?: string;
  readonly version?: string;
  readonly title?: string;
  readonly reason?: string;
  readonly actions: readonly ServiceActionInfo[];
  readonly events: readonly ServiceEventInfo[];
}

/** Optional filter parameters for `services.list`. */
export interface ServicesListParams {
  readonly id?: string;
}

/** Result returned by `services.list`. */
export interface ServicesListResult {
  readonly services: readonly DiscoveredService[];
}

/** Request parameters for `services.call`. */
export interface ServiceCallParams {
  readonly service: string;
  readonly action: string;
  readonly params?: Record<string, unknown>;
  readonly operationId?: string;
  readonly timeoutMs?: number;
  readonly parent?: string;
}

/** Wire-level context supplied by the gateway on `services.invoke`. */
export interface ServiceCallContext {
  readonly caller: string;
  readonly chain: readonly string[];
  readonly deadlineMs: number;
  readonly callToken: string;
  readonly operationId?: string;
}

/** Decoded `services.invoke` request payload sent by the gateway to a provider. */
export interface ServiceInvokeRequest {
  readonly service: string;
  readonly action: string;
  readonly params: Record<string, unknown>;
  readonly context: ServiceCallContext;
}

/** Context passed to a provider's service action handler. */
export interface ServiceInvokeContext extends ServiceCallContext {
  readonly service: string;
  readonly action: string;
  readonly signal: AbortSignal;
  readonly callService: (
    params: ServiceCallParams,
    options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal }
  ) => Promise<unknown>;
  readonly grantedCapabilities: readonly string[];
  readonly config: Readonly<Record<string, unknown>>;
  readonly dataDir?: string;
}

/** Handler function registered on a provider for a `(service, action)` pair. */
export type ServiceActionHandler = (
  params: Record<string, unknown>,
  context: ServiceInvokeContext
) => unknown | Promise<unknown>;

const VALID_SERVICE_STATUSES = new Set<string>([
  'available',
  'unavailable',
  'version_mismatch',
  'missing',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseAction(raw: unknown): ServiceActionInfo {
  if (!isPlainObject(raw)) {
    throw new TypeError('invalid services.list action entry');
  }
  if (typeof raw.id !== 'string' || typeof raw.title !== 'string' || typeof raw.effect !== 'boolean') {
    throw new TypeError('invalid services.list action fields');
  }
  return { id: raw.id, title: raw.title, effect: raw.effect };
}

function parseEvent(raw: unknown): ServiceEventInfo {
  if (!isPlainObject(raw)) {
    throw new TypeError('invalid services.list event entry');
  }
  if (typeof raw.id !== 'string' || typeof raw.title !== 'string') {
    throw new TypeError('invalid services.list event fields');
  }
  return { id: raw.id, title: raw.title };
}

function parseOptionalString(raw: Record<string, unknown>, key: string): string | undefined {
  if (!Object.hasOwn(raw, key) || raw[key] === undefined) return undefined;
  const val = raw[key];
  if (typeof val !== 'string') {
    throw new TypeError(`invalid services.list field "${key}"`);
  }
  return val;
}

function parseDiscoveredService(raw: unknown): DiscoveredService {
  if (!isPlainObject(raw)) {
    throw new TypeError('invalid services.list item');
  }
  if (
    typeof raw.id !== 'string' ||
    typeof raw.optional !== 'boolean' ||
    typeof raw.requiredVersion !== 'string' ||
    typeof raw.status !== 'string' ||
    !VALID_SERVICE_STATUSES.has(raw.status) ||
    !Array.isArray(raw.actions) ||
    !Array.isArray(raw.events)
  ) {
    throw new TypeError('invalid services.list item fields');
  }

  const providerId = parseOptionalString(raw, 'providerId');
  const version = parseOptionalString(raw, 'version');
  const title = parseOptionalString(raw, 'title');
  const reason = parseOptionalString(raw, 'reason');

  return {
    id: raw.id,
    optional: raw.optional,
    requiredVersion: raw.requiredVersion,
    status: raw.status as ServiceStatus,
    ...(providerId !== undefined ? { providerId } : {}),
    ...(version !== undefined ? { version } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(reason !== undefined ? { reason } : {}),
    actions: raw.actions.map(parseAction),
    events: raw.events.map(parseEvent),
  };
}

/** Validates and parses a `services.list` JSON-RPC result while ignoring unknown extra fields. */
export function parseServicesListResult(raw: unknown): ServicesListResult {
  if (!isPlainObject(raw) || !Array.isArray(raw.services)) {
    throw new TypeError('invalid services.list result');
  }
  return {
    services: raw.services.map(parseDiscoveredService),
  };
}

/** Builds the JSON-RPC params object for `services.call`. */
export function buildServiceCallRequestParams(
  params: ServiceCallParams
): Record<string, unknown> {
  if (typeof params.service !== 'string' || params.service.length === 0) {
    throw new TypeError('service must be a non-empty string');
  }
  if (typeof params.action !== 'string' || params.action.length === 0) {
    throw new TypeError('action must be a non-empty string');
  }
  const out: Record<string, unknown> = {
    service: params.service,
    action: params.action,
  };
  if (params.params !== undefined) out.params = params.params;
  if (params.operationId !== undefined) out.operationId = params.operationId;
  if (params.timeoutMs !== undefined) out.timeoutMs = params.timeoutMs;
  if (params.parent !== undefined) out.parent = params.parent;
  return out;
}

/** Validates and parses a `services.invoke` request payload while ignoring unknown extra fields. */
export function parseServiceInvokeRequest(raw: unknown): ServiceInvokeRequest {
  if (!isPlainObject(raw)) {
    throw new ProtocolError(ERROR_CODES.INVALID_PARAMS, 'invalid services.invoke params');
  }
  if (
    typeof raw.service !== 'string' ||
    raw.service.length === 0 ||
    typeof raw.action !== 'string' ||
    raw.action.length === 0 ||
    !isPlainObject(raw.context)
  ) {
    throw new ProtocolError(ERROR_CODES.INVALID_PARAMS, 'invalid services.invoke fields');
  }
  const paramsObj = raw.params === undefined ? {} : raw.params;
  if (!isPlainObject(paramsObj)) {
    throw new ProtocolError(ERROR_CODES.INVALID_PARAMS, 'services.invoke params must be an object');
  }
  const ctx = raw.context;
  if (
    typeof ctx.caller !== 'string' ||
    ctx.caller.length === 0 ||
    !Array.isArray(ctx.chain) ||
    !ctx.chain.every((item): item is string => typeof item === 'string' && item.length > 0) ||
    typeof ctx.deadlineMs !== 'number' ||
    !Number.isFinite(ctx.deadlineMs) ||
    ctx.deadlineMs <= 0 ||
    typeof ctx.callToken !== 'string' ||
    ctx.callToken.length === 0
  ) {
    throw new ProtocolError(ERROR_CODES.INVALID_PARAMS, 'invalid services.invoke context');
  }
  const operationId = parseOptionalString(ctx, 'operationId');
  return {
    service: raw.service,
    action: raw.action,
    params: paramsObj,
    context: {
      caller: ctx.caller,
      chain: [...ctx.chain],
      deadlineMs: ctx.deadlineMs,
      callToken: ctx.callToken,
      ...(operationId !== undefined ? { operationId } : {}),
    },
  };
}

/** Creates a `-32008` (`PERMISSION_DENIED`) ProtocolError for provider-side authorization checks. */
export function permissionDeniedError(message: string, data?: unknown): ProtocolError {
  return new ProtocolError(ERROR_CODES.PERMISSION_DENIED, message, data);
}
