import { z } from 'zod';
import { PLUGIN_ID_RE } from '../../platform/webui/plugins/manifest.js';

export { PLUGIN_ID_RE };

/** Wire protocol API major version for v1. */
export const GATEWAY_PLUGIN_API_VERSION = 1 as const;

/** Maximum UTF-8 byte length of a single NDJSON frame, excluding the trailing newline. */
export const MAX_FRAME_BYTES = 1 << 20; // 1 MiB (1,048,576 bytes)

/** Request ID bounds shared across all implementations. */
export const REQUEST_ID_BOUNDS = {
  maxStringBytes: 128,
  minInt: 0,
  maxInt: Number.MAX_SAFE_INTEGER,
} as const;

/** Protocol timeouts in milliseconds. */
export const PROTOCOL_TIMEOUTS_MS = {
  handshake: 10_000,
  defaultRequest: 30_000,
  shutdown: 5_000,
  exitGrace: 2_000,
} as const;

/** Lowercase dot-separated capability name (single or multi-segment). */
export const CAPABILITY_RE = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/;

/** Lowercase dot-separated RPC method or notification name (at least two segments). */
export const METHOD_NAME_RE = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/;

/** Built-in v1 wire-control methods and notifications. */
export const PROTOCOL_METHODS = {
  initialize: 'protocol.initialize',
  initialized: 'protocol.initialized',
  ping: 'protocol.ping',
  cancel: 'protocol.cancel',
  shutdown: 'protocol.shutdown',
  exit: 'protocol.exit',
} as const;

export type ErrorRetryability = 'no' | 'yes' | 'idempotent_only' | 'reconcile_first';

export interface ProtocolErrorSpec {
  readonly code: number;
  readonly retryable: ErrorRetryability;
}

/** Standard JSON-RPC 2.0 and Gateway Plugin v1 error codes. */
export const PROTOCOL_ERROR_SPECS = {
  PARSE_ERROR: { code: -32700, retryable: 'no' },
  INVALID_REQUEST: { code: -32600, retryable: 'no' },
  METHOD_NOT_FOUND: { code: -32601, retryable: 'no' },
  INVALID_PARAMS: { code: -32602, retryable: 'no' },
  INTERNAL_ERROR: { code: -32603, retryable: 'idempotent_only' },
  REQUEST_CANCELLED: { code: -32800, retryable: 'no' },
  NOT_INITIALIZED: { code: -32001, retryable: 'yes' },
  REQUEST_TIMEOUT: { code: -32002, retryable: 'idempotent_only' },
  OUTCOME_UNKNOWN: { code: -32003, retryable: 'reconcile_first' },
  CONNECTION_CLOSED: { code: -32004, retryable: 'reconcile_first' },
  CAPABILITY_UNAVAILABLE: { code: -32005, retryable: 'no' },
  UNSUPPORTED_API_VERSION: { code: -32006, retryable: 'no' },
  IDENTITY_MISMATCH: { code: -32007, retryable: 'no' },
  PERMISSION_DENIED: { code: -32008, retryable: 'no' },
  RATE_LIMITED: { code: -32009, retryable: 'yes' },
} as const satisfies Record<string, ProtocolErrorSpec>;

export type ProtocolErrorName = keyof typeof PROTOCOL_ERROR_SPECS;

export const PROTOCOL_ERROR_CODES = {
  PARSE_ERROR: PROTOCOL_ERROR_SPECS.PARSE_ERROR.code,
  INVALID_REQUEST: PROTOCOL_ERROR_SPECS.INVALID_REQUEST.code,
  METHOD_NOT_FOUND: PROTOCOL_ERROR_SPECS.METHOD_NOT_FOUND.code,
  INVALID_PARAMS: PROTOCOL_ERROR_SPECS.INVALID_PARAMS.code,
  INTERNAL_ERROR: PROTOCOL_ERROR_SPECS.INTERNAL_ERROR.code,
  REQUEST_CANCELLED: PROTOCOL_ERROR_SPECS.REQUEST_CANCELLED.code,
  NOT_INITIALIZED: PROTOCOL_ERROR_SPECS.NOT_INITIALIZED.code,
  REQUEST_TIMEOUT: PROTOCOL_ERROR_SPECS.REQUEST_TIMEOUT.code,
  OUTCOME_UNKNOWN: PROTOCOL_ERROR_SPECS.OUTCOME_UNKNOWN.code,
  CONNECTION_CLOSED: PROTOCOL_ERROR_SPECS.CONNECTION_CLOSED.code,
  CAPABILITY_UNAVAILABLE: PROTOCOL_ERROR_SPECS.CAPABILITY_UNAVAILABLE.code,
  UNSUPPORTED_API_VERSION: PROTOCOL_ERROR_SPECS.UNSUPPORTED_API_VERSION.code,
  IDENTITY_MISMATCH: PROTOCOL_ERROR_SPECS.IDENTITY_MISMATCH.code,
  PERMISSION_DENIED: PROTOCOL_ERROR_SPECS.PERMISSION_DENIED.code,
  RATE_LIMITED: PROTOCOL_ERROR_SPECS.RATE_LIMITED.code,
} as const;

export type ProtocolErrorCode = (typeof PROTOCOL_ERROR_CODES)[ProtocolErrorName];

export const PluginIdSchema = z
  .string()
  .regex(PLUGIN_ID_RE, 'pluginId must match /^[a-z][a-z0-9-]{1,40}$/');

export const CapabilityNameSchema = z
  .string()
  .regex(CAPABILITY_RE, 'capability must be lowercase dot-separated segments');

export const MethodNameSchema = z
  .string()
  .regex(METHOD_NAME_RE, 'method must be lowercase dot-separated <namespace>.<action>');

export const ApiVersionSchema = z.number().int().positive();

export const RequestIdSchema = z.union([
  z
    .string()
    .min(1)
    .refine(
      (s) => Buffer.byteLength(s, 'utf8') <= REQUEST_ID_BOUNDS.maxStringBytes,
      `string request id must be at most ${REQUEST_ID_BOUNDS.maxStringBytes} UTF-8 bytes`
    ),
  z
    .number()
    .int()
    .min(REQUEST_ID_BOUNDS.minInt)
    .max(REQUEST_ID_BOUNDS.maxInt),
]);

export type RequestId = z.infer<typeof RequestIdSchema>;

export const JsonRpcErrorObjectSchema = z
  .object({
    code: z.number().int(),
    message: z.string(),
    data: z.unknown().optional(),
  })
  .passthrough();

export type JsonRpcErrorObject = z.infer<typeof JsonRpcErrorObjectSchema>;

const ParamsObjectSchema = z.record(z.string(), z.unknown());

export const JsonRpcRequestSchema = z
  .object({
    jsonrpc: z.literal('2.0'),
    id: RequestIdSchema,
    method: MethodNameSchema,
    params: ParamsObjectSchema.optional(),
  })
  .strict();

export type JsonRpcRequest = z.infer<typeof JsonRpcRequestSchema>;

export const JsonRpcNotificationSchema = z
  .object({
    jsonrpc: z.literal('2.0'),
    method: MethodNameSchema,
    params: ParamsObjectSchema.optional(),
  })
  .strict();

export type JsonRpcNotification = z.infer<typeof JsonRpcNotificationSchema>;

export const JsonRpcSuccessResponseSchema = z
  .object({
    jsonrpc: z.literal('2.0'),
    id: RequestIdSchema,
    result: z.unknown().refine((v) => v !== undefined, 'result must be present'),
  })
  .strict();

export type JsonRpcSuccessResponse = z.infer<typeof JsonRpcSuccessResponseSchema>;

export const JsonRpcErrorResponseSchema = z
  .object({
    jsonrpc: z.literal('2.0'),
    id: z.union([RequestIdSchema, z.null()]),
    error: JsonRpcErrorObjectSchema,
  })
  .strict();

export type JsonRpcErrorResponse = z.infer<typeof JsonRpcErrorResponseSchema>;

export type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse;

export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

export type ParsedProtocolMessage =
  | { readonly kind: 'request'; readonly message: JsonRpcRequest }
  | { readonly kind: 'notification'; readonly message: JsonRpcNotification }
  | { readonly kind: 'success'; readonly message: JsonRpcSuccessResponse }
  | { readonly kind: 'error'; readonly message: JsonRpcErrorResponse }
  | { readonly kind: 'invalid'; readonly id: RequestId | null; readonly reason: string };

function parseMethodMessage(
  record: Record<string, unknown>,
  echoId: RequestId | null
): ParsedProtocolMessage {
  if ('result' in record || 'error' in record) {
    return { kind: 'invalid', id: echoId, reason: 'message cannot have both method and result/error' };
  }
  if ('id' in record) {
    const parsed = JsonRpcRequestSchema.safeParse(record);
    return parsed.success
      ? { kind: 'request', message: parsed.data }
      : { kind: 'invalid', id: echoId, reason: parsed.error.issues[0]?.message ?? 'invalid request' };
  }
  const parsed = JsonRpcNotificationSchema.safeParse(record);
  return parsed.success
    ? { kind: 'notification', message: parsed.data }
    : { kind: 'invalid', id: null, reason: parsed.error.issues[0]?.message ?? 'invalid notification' };
}

function parseResponseMessage(
  record: Record<string, unknown>,
  echoId: RequestId | null
): ParsedProtocolMessage {
  const hasResult = 'result' in record;
  const hasError = 'error' in record;
  if (hasResult && hasError) {
    return { kind: 'invalid', id: echoId, reason: 'response cannot have both result and error' };
  }
  if (hasResult) {
    const parsed = JsonRpcSuccessResponseSchema.safeParse(record);
    return parsed.success
      ? { kind: 'success', message: parsed.data }
      : { kind: 'invalid', id: echoId, reason: parsed.error.issues[0]?.message ?? 'invalid success response' };
  }
  if (hasError) {
    const parsed = JsonRpcErrorResponseSchema.safeParse(record);
    return parsed.success
      ? { kind: 'error', message: parsed.data }
      : { kind: 'invalid', id: echoId, reason: parsed.error.issues[0]?.message ?? 'invalid error response' };
  }
  return { kind: 'invalid', id: echoId, reason: 'message must contain method, result, or error' };
}

/**
 * Classifies and validates an already-parsed JSON value against the v1 JSON-RPC 2.0 envelope.
 * Pure validation: does not perform stream I/O or JSON parsing.
 */
export function parseProtocolMessage(raw: unknown): ParsedProtocolMessage {
  if (Array.isArray(raw)) {
    return { kind: 'invalid', id: null, reason: 'batch requests are not supported' };
  }
  if (typeof raw !== 'object' || raw === null) {
    return { kind: 'invalid', id: null, reason: 'message must be a JSON object' };
  }

  const record = raw as Record<string, unknown>;
  const idParsed = RequestIdSchema.safeParse(record.id);
  const echoId: RequestId | null = idParsed.success ? idParsed.data : null;

  if (record.jsonrpc !== '2.0') {
    return { kind: 'invalid', id: echoId, reason: 'jsonrpc must be "2.0"' };
  }

  return 'method' in record
    ? parseMethodMessage(record, echoId)
    : parseResponseMessage(record, echoId);
}

// --- Built-in protocol.* method payload schemas (passthrough for forward compatibility) ---

export const InitializeParamsSchema = z
  .object({
    apiVersion: ApiVersionSchema,
    pluginId: PluginIdSchema,
    gatewayVersion: z.string().min(1),
    capabilities: z
      .object({
        available: z.array(CapabilityNameSchema),
      })
      .passthrough(),
    config: z.record(z.string(), z.unknown()).optional(),
    dataDir: z.string().min(1).optional(),
    dataSocket: z.string().min(1).optional(),
  })
  .passthrough();

export type InitializeParams = z.infer<typeof InitializeParamsSchema>;

export const InitializeResultSchema = z
  .object({
    apiVersion: ApiVersionSchema,
    pluginId: PluginIdSchema,
    pluginVersion: z.string().min(1),
    capabilities: z
      .object({
        required: z.array(CapabilityNameSchema),
        optional: z.array(CapabilityNameSchema),
      })
      .passthrough(),
  })
  .passthrough();

export type InitializeResult = z.infer<typeof InitializeResultSchema>;

export const InitializedParamsSchema = z
  .object({
    grantedCapabilities: z.array(CapabilityNameSchema),
  })
  .passthrough();

export type InitializedParams = z.infer<typeof InitializedParamsSchema>;

export const PingParamsSchema = z
  .object({
    payload: z.string().optional(),
  })
  .passthrough();

export type PingParams = z.infer<typeof PingParamsSchema>;

export const PingResultSchema = z
  .object({
    ok: z.literal(true),
    echo: z.string().optional(),
  })
  .passthrough();

export type PingResult = z.infer<typeof PingResultSchema>;

export const CancelParamsSchema = z
  .object({
    id: RequestIdSchema,
    reason: z.string().optional(),
  })
  .passthrough();

export type CancelParams = z.infer<typeof CancelParamsSchema>;

export const ShutdownParamsSchema = z
  .object({
    reason: z.string().optional(),
  })
  .passthrough();

export type ShutdownParams = z.infer<typeof ShutdownParamsSchema>;

export const ShutdownResultSchema = z.object({}).passthrough();

export type ShutdownResult = z.infer<typeof ShutdownResultSchema>;

export const ExitParamsSchema = z.object({}).passthrough();

export type ExitParams = z.infer<typeof ExitParamsSchema>;
